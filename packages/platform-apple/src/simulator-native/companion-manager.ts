import { Buffer } from 'node:buffer';
import path from 'node:path';

import { runCmdBackground } from '@agent-device/host-kit/command';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import {
  hostTemporaryDirectory,
  makeHostTemporaryDirectory,
  readHostDirectory,
  removeHostPath,
} from '@agent-device/host-kit/host-file';
import { hostProcessId, isProcessAlive } from '@agent-device/host-kit/process';
import { settleWithin } from '@agent-device/host-kit/settle-within';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  AppError,
  createRequestCanceledError,
  errorMessage,
  isRequestCanceledError,
  type AppErrorDetails,
} from '@agent-device/kernel/errors';
import type { EnvMap } from '@agent-device/kernel/source-value';

import { simulatorAddressFor } from '../core/simctl.ts';
import { resolveEffectiveIdbTransport } from './backend-config.ts';
import { SIMULATOR_NATIVE_REASONS, simulatorNativeError } from './errors.ts';
import { GrpcHttp2Client, type GrpcEndpoint } from './grpc-http2.ts';
import { resolveIdbCompanionBinary, type ResolvedIdbCompanionBinary } from './idb-binary.ts';
import {
  IDB_METHODS,
  decodeIdbConnectResponse,
  encodeIdbConnectRequest,
  type IdbCompanionInfo,
} from './idb-proto.ts';

/** The default budget for one companion start: spawn, endpoint ready line, and connect RPC. */
const DEFAULT_STARTUP_TIMEOUT_MS = 10_000;

/** The companion's own idle shutdown, so a forgotten simulator never pins a sidecar forever. */
const DEFAULT_IDLE_SHUTDOWN_SECONDS = 300;

/** How long a stopped companion may take to exit after `SIGTERM` before it gets `SIGKILL`. */
const TERMINATION_GRACE_MS = 500;

/** The most stdout a companion may buffer without a newline before the buffer is trimmed. */
const MAX_READY_LINE_BYTES = 64 * 1024;

/** The stderr tail a failed start reports, so a blocked or crashing companion says why. */
const MAX_STDERR_TAIL_BYTES = 8 * 1024;

/** The macOS `sun_path` ceiling one Unix domain socket path must fit, in bytes. */
const MAX_UDS_SOCKET_PATH_BYTES = 100;

/** How long a failed start refuses a new spawn for the same session, by default. */
const DEFAULT_FAILED_START_COOLDOWN_MS = 30_000;

/** How long an absent companion binary is remembered before the host is searched again. */
const DEFAULT_BINARY_NOT_FOUND_CACHE_TTL_MS = 5_000;

/** The host the companion's TCP gRPC endpoint listens on. */
const COMPANION_TCP_HOST = '127.0.0.1';

/** The only gRPC bind addresses that cannot expose the companion beyond this host. */
const LOOPBACK_BIND_ADDRESSES = new Set(['127.0.0.1', '::1', '[::1]']);

/** One companion process exit: its code, its signal, and the spawn failure when it never started. */
export type IdbCompanionExit = Readonly<{
  code: number | null;
  signal: string | null;
  /** Why the process could not start, set when the spawn itself failed. */
  message?: string;
}>;

/** One live `idb_companion` child. A test supplies its own handle, so no real spawn is needed. */
export type IdbCompanionProcessHandle = Readonly<{
  pid: number;
  /** Receives each stdout line the companion writes during startup; returns an unsubscribe. */
  onStdoutLine: (listener: (line: string) => void) => () => void;
  /** Settles once when the process ends; it never rejects. */
  exited: Promise<IdbCompanionExit>;
  /** Sends one signal to the process itself. */
  signal: (signal: NodeJS.Signals) => void;
  isAlive: () => boolean;
  /** The tail of what the process wrote to stderr, for a start failure's details. */
  stderrTail?: () => string;
}>;

/** Everything the default spawner needs to start one companion for one simulator. */
export type IdbCompanionSpawnRequest = Readonly<{
  binaryPath: string;
  args: readonly string[];
  env: Readonly<EnvMap>;
  transport: 'tcp' | 'uds';
  socketPath: string;
}>;

/** Host seams a caller may replace in tests: binary lookup, spawner, client, socket dir, budget. */
export type IdbCompanionSpawnDeps = Readonly<{
  resolveBinary?: (env: Readonly<EnvMap>) => Promise<ResolvedIdbCompanionBinary | undefined>;
  spawnCompanion?: (
    request: IdbCompanionSpawnRequest,
  ) => IdbCompanionProcessHandle | Promise<IdbCompanionProcessHandle>;
  connectClient?: (endpoint: GrpcEndpoint) => GrpcHttp2Client;
  createSocketDirectory?: (udid: string) => Promise<string>;
  removeSocketDirectory?: (directory: string) => Promise<void>;
  startupTimeoutMs?: number;
}>;

/** One live companion: its gRPC endpoint, its cached companion info, and the binary behind it. */
export type IdbCompanionSession = Readonly<{
  /** Identifies the `(udid, simulatorSetPath)` pair this session serves. */
  key: string;
  udid: string;
  simulatorSetPath?: string;
  endpoint: GrpcEndpoint;
  client: GrpcHttp2Client;
  info: IdbCompanionInfo;
  binaryPath: string;
}>;

/** Per-call startup budget and cancellation for {@link IdbCompanionManager.ensureSession}. */
export type IdbCompanionSessionOptions = Readonly<{ signal?: AbortSignal; timeoutMs?: number }>;

/** Construction options for {@link IdbCompanionManager}. */
export type IdbCompanionManagerOptions = Readonly<{
  env: Readonly<EnvMap>;
  /** The resolved gRPC transport; the default re-resolves `auto` for this runtime. */
  transport?: 'tcp' | 'uds';
  deps?: IdbCompanionSpawnDeps;
  idleShutdownSeconds?: number;
  startupTimeoutMs?: number;
  /**
   * How long one failed start refuses a new spawn for the same session, so a broken companion
   * cannot be respawned once per request. Omit for 30 s; `0` disables the cooldown.
   */
  failedStartCooldownMs?: number;
  /** How long an absent binary is remembered before searching again. Omit for 5 s; `0` disables. */
  binaryNotFoundCacheTtlMs?: number;
}>;

/** One failed start, kept until its cooldown ends or the session is evicted. */
type FailedStart = Readonly<{
  failedAtMs: number;
  binaryPath: string;
  error: AppError;
}>;

type CompanionEntry = {
  session: IdbCompanionSession;
  handle: IdbCompanionProcessHandle;
  socketDirectory: string | undefined;
  unsubscribeClose: () => void;
};

/**
 * Owns one persistent `idb_companion` process and gRPC client per `(udid, simulatorSetPath)`.
 * Concurrent callers join one startup, a process exit or closed client evicts the session, and
 * shutdown terminates every process it started, including one still starting.
 */
export class IdbCompanionManager {
  private readonly env: Readonly<EnvMap>;
  private readonly transport: 'tcp' | 'uds';
  private readonly idleShutdownSeconds: number;
  private readonly startupTimeoutMs: number;
  private readonly resolveBinary: (
    env: Readonly<EnvMap>,
  ) => Promise<ResolvedIdbCompanionBinary | undefined>;
  private readonly spawnCompanion: (
    request: IdbCompanionSpawnRequest,
  ) => IdbCompanionProcessHandle | Promise<IdbCompanionProcessHandle>;
  private readonly connectClient: (endpoint: GrpcEndpoint) => GrpcHttp2Client;
  private readonly createSocketDirectory: (udid: string) => Promise<string>;
  private readonly removeSocketDirectory: (directory: string) => Promise<void>;
  private readonly sessions = new Map<string, CompanionEntry>();
  private readonly startups = new Map<string, Promise<IdbCompanionSession>>();
  private readonly processes = new Set<IdbCompanionProcessHandle>();
  private readonly failedStarts = new Map<string, FailedStart>();
  private readonly rejectedTcpBinaries = new Map<string, AppError>();
  private readonly failedStartCooldownMs: number;
  private readonly binaryNotFoundCacheTtlMs: number;
  private binaryNotFoundAtMs: number | undefined;
  private staleSocketDirectoriesSwept = false;
  private closed = false;
  private shutdownPromise: Promise<void> | undefined;

  constructor(options: IdbCompanionManagerOptions) {
    const deps = options.deps;
    this.env = options.env;
    this.transport = options.transport ?? resolveEffectiveIdbTransport('auto');
    this.idleShutdownSeconds = options.idleShutdownSeconds ?? DEFAULT_IDLE_SHUTDOWN_SECONDS;
    this.startupTimeoutMs =
      deps?.startupTimeoutMs ?? options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.failedStartCooldownMs = options.failedStartCooldownMs ?? DEFAULT_FAILED_START_COOLDOWN_MS;
    this.binaryNotFoundCacheTtlMs =
      options.binaryNotFoundCacheTtlMs ?? DEFAULT_BINARY_NOT_FOUND_CACHE_TTL_MS;
    this.resolveBinary = deps?.resolveBinary ?? resolveIdbCompanionBinary;
    this.spawnCompanion = deps?.spawnCompanion ?? spawnCompanionProcess;
    this.connectClient = deps?.connectClient ?? ((endpoint) => new GrpcHttp2Client(endpoint));
    this.createSocketDirectory = deps?.createSocketDirectory ?? defaultSocketDirectory;
    this.removeSocketDirectory = deps?.removeSocketDirectory ?? removeHostPath;
  }

  /**
   * Returns the live session for `device`, starting one when none is live. Concurrent callers for
   * the same simulator join one startup; a caller's own abort or budget only stops waiting.
   */
  async ensureSession(
    device: DeviceInfo,
    options: IdbCompanionSessionOptions = {},
  ): Promise<IdbCompanionSession> {
    return await this.ensureSessionFor(device, options, true);
  }

  /**
   * Best-effort pre-warm for `device`: a missing binary or a failed start is a debug diagnostic,
   * never a failure. A speculative warm never records the failed-start cooldown.
   */
  async warm(device: DeviceInfo): Promise<IdbCompanionSession | undefined> {
    if (this.closed) return undefined;
    try {
      return await this.ensureSessionFor(device, {}, false);
    } catch (error) {
      emitDiagnostic({
        level: 'debug',
        phase: 'ios_simulator_companion_prewarm_failed',
        data: { deviceId: device.id, error: errorMessage(error) },
      });
      return undefined;
    }
  }

  private async ensureSessionFor(
    device: DeviceInfo,
    options: IdbCompanionSessionOptions,
    recordFailedStart: boolean,
  ): Promise<IdbCompanionSession> {
    options.signal?.throwIfAborted();
    if (this.closed) {
      throw companionUnavailableError('The idb_companion manager is shut down.', {
        udid: device.id,
      });
    }
    const address = simulatorAddressFor(device);
    const key = this.sessionKey(address.udid, address.simulatorSetPath);
    const failedStart = this.readFailedStart(key);
    if (failedStart !== undefined) throw failedStart;
    const live = this.sessions.get(key);
    if (live !== undefined && !live.session.client.isClosed()) return live.session;
    if (live !== undefined) await this.evictKey(key);

    const inFlight = this.startups.get(key);
    if (inFlight !== undefined) return await awaitStartupWithin(inFlight, options);

    if (this.hasFreshBinaryNotFound()) throw binaryNotFoundError(address.udid);

    const startup = this.startSession(key, address.udid, address.simulatorSetPath, {
      recordFailedStart,
    });
    this.startups.set(key, startup);
    void startup.then(
      () => this.forgetStartup(key, startup),
      () => this.forgetStartup(key, startup),
    );
    return await awaitStartupWithin(startup, options);
  }

  /** The session already running for `device`, or `undefined` when none is live. */
  getLiveSession(device: DeviceInfo): IdbCompanionSession | undefined {
    const address = simulatorAddressFor(device);
    const entry = this.sessions.get(this.sessionKey(address.udid, address.simulatorSetPath));
    if (entry === undefined || entry.session.client.isClosed()) return undefined;
    return entry.session;
  }

  /** Stops `device`'s companion and forgets it; the next request starts a fresh one. */
  async evictSession(device: DeviceInfo): Promise<void> {
    const address = simulatorAddressFor(device);
    await this.evictKey(this.sessionKey(address.udid, address.simulatorSetPath));
  }

  /**
   * Closes every gRPC client, terminates every process this manager started with `SIGTERM` then
   * `SIGKILL` after a short grace, and removes the UDS scratch directories it created.
   */
  async shutdown(): Promise<void> {
    this.closed = true;
    this.shutdownPromise ??= this.performShutdown();
    await this.shutdownPromise;
  }

  private async performShutdown(): Promise<void> {
    this.closed = true;
    this.binaryNotFoundAtMs = undefined;
    this.rejectedTcpBinaries.clear();
    const startups = [...this.startups.values()];
    this.startups.clear();
    // Await in-flight startups inside the termination grace, so a child they spawn is tracked
    // before the process sweep and no spawn can outlive shutdown().
    await Promise.all(
      startups.map((startup) =>
        settleWithin(async () => {
          await startup.catch(ignoreError);
        }, TERMINATION_GRACE_MS),
      ),
    );
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    for (const entry of entries) {
      entry.unsubscribeClose();
      entry.session.client.close();
    }
    // Two sweeps: a startup that finished during the wait may have added a process to stop.
    for (let sweep = 0; sweep < 2; sweep += 1) {
      const handles = [...this.processes];
      this.processes.clear();
      if (handles.length === 0) break;
      await Promise.all(handles.map((handle) => this.stopProcess(handle)));
    }
    await Promise.all(
      entries.map(async (entry) => {
        if (entry.socketDirectory === undefined) return;
        await this.removeSocketDirectory(entry.socketDirectory).catch(ignoreError);
      }),
    );
    this.failedStarts.clear();
  }

  private forgetStartup(key: string, startup: Promise<IdbCompanionSession>): void {
    if (this.startups.get(key) === startup) this.startups.delete(key);
  }

  private async startSession(
    key: string,
    udid: string,
    simulatorSetPath: string | undefined,
    options: Readonly<{ recordFailedStart: boolean }>,
  ): Promise<IdbCompanionSession> {
    const binary = await this.resolveBinary(this.env);
    if (binary === undefined) {
      this.rememberBinaryNotFound();
      throw binaryNotFoundError(udid);
    }
    this.binaryNotFoundAtMs = undefined;

    if (this.transport === 'tcp') {
      const rejected = this.rejectedTcpBinaries.get(binary.path);
      if (rejected !== undefined) throw rejected;
    }

    const cached = this.failedStarts.get(key);
    if (cached !== undefined && cached.binaryPath !== binary.path) this.failedStarts.delete(key);

    // One shared deadline covers endpoint discovery and connect; caller budgets wait separately.
    const totalTimeoutMs = this.startupTimeoutMs;
    const deadline = Date.now() + totalTimeoutMs;

    let socketDirectory: string | undefined;
    if (this.transport === 'uds') {
      await this.sweepStaleSocketDirectoriesOnce();
      socketDirectory = await this.createSocketDirectory(udid);
    }
    const socketPath = socketDirectory === undefined ? '' : path.join(socketDirectory, 'grpc.sock');
    const transport = this.resolveTransportFor(socketPath);
    const args = buildCompanionArgs({
      udid,
      simulatorSetPath,
      transport,
      socketPath,
      idleShutdownSeconds: this.idleShutdownSeconds,
    });

    let client: GrpcHttp2Client | undefined;
    let handle: IdbCompanionProcessHandle | undefined;
    try {
      const spawned = await this.spawnCompanion({
        binaryPath: binary.path,
        args,
        env: this.env,
        transport,
        socketPath,
      });
      handle = spawned;
      this.trackProcess(spawned);
      const endpoint = await this.awaitEndpoint(spawned, udid, totalTimeoutMs, deadline);
      client = this.connectClient(endpoint);
      const info = await this.connectCompanion(client, udid, deadline);
      if (this.closed) {
        throw companionUnavailableError('The idb_companion manager is shut down.', { udid });
      }
      const session: IdbCompanionSession = Object.freeze({
        key,
        udid,
        simulatorSetPath,
        endpoint,
        client,
        info,
        binaryPath: binary.path,
      });
      this.observeSessionDeath(key, session, spawned, socketDirectory);
      this.failedStarts.delete(key);
      emitDiagnostic({
        level: 'debug',
        phase: 'ios_simulator_companion_ready',
        data: {
          udid,
          transport,
          endpoint: describeEndpoint(endpoint),
          binaryPath: binary.path,
          hidText: info.hidText === true,
        },
      });
      return session;
    } catch (error) {
      client?.destroy();
      if (handle !== undefined) {
        this.processes.delete(handle);
        await this.stopProcess(handle);
      }
      if (socketDirectory !== undefined) {
        await this.removeSocketDirectory(socketDirectory).catch(ignoreError);
      }
      // A first connect failure reached no device, so `auto` may fall back instead of surfacing it.
      const failure = classifyStartFailure(error, udid, binary.path);
      if (isUnsafeTcpBindError(failure)) {
        this.rejectedTcpBinaries.set(binary.path, failure);
      } else if (options.recordFailedStart && !isStartCancellation(failure)) {
        this.recordFailedStart(key, binary.path, failure, udid);
      }
      throw failure;
    }
  }

  /** Records one failed start so the next request inside the cooldown fails at once. */
  private recordFailedStart(key: string, binaryPath: string, error: unknown, udid: string): void {
    if (this.failedStartCooldownMs <= 0) return;
    if (this.closed || isRequestCanceledError(error)) return;
    const failure =
      error instanceof AppError &&
      error.details?.reason === SIMULATOR_NATIVE_REASONS.companionStartFailed.reason
        ? error
        : companionStartFailedError(errorMessage(error), error, { udid, binaryPath });
    this.failedStarts.set(
      key,
      Object.freeze({ failedAtMs: Date.now(), binaryPath, error: failure }),
    );
  }

  /** Remembers an absent binary for a short window to avoid rescanning PATH on every call. */
  private rememberBinaryNotFound(): void {
    if (this.binaryNotFoundCacheTtlMs <= 0) return;
    this.binaryNotFoundAtMs = Date.now();
  }

  private hasFreshBinaryNotFound(): boolean {
    if (this.binaryNotFoundCacheTtlMs <= 0 || this.binaryNotFoundAtMs === undefined) return false;
    if (Date.now() - this.binaryNotFoundAtMs >= this.binaryNotFoundCacheTtlMs) {
      this.binaryNotFoundAtMs = undefined;
      return false;
    }
    return true;
  }

  /** The cached failure while its cooldown runs; an expired entry is dropped on the way out. */
  private readFailedStart(key: string): AppError | undefined {
    if (this.failedStartCooldownMs <= 0) return undefined;
    const entry = this.failedStarts.get(key);
    if (entry === undefined) return undefined;
    if (Date.now() - entry.failedAtMs < this.failedStartCooldownMs) return entry.error;
    this.failedStarts.delete(key);
    return undefined;
  }

  /** The transport this start uses: a `sun_path` that is too long falls back to loopback TCP. */
  private resolveTransportFor(socketPath: string): 'tcp' | 'uds' {
    if (this.transport !== 'uds') return this.transport;
    if (Buffer.byteLength(socketPath, 'utf8') <= MAX_UDS_SOCKET_PATH_BYTES) return 'uds';
    return 'tcp';
  }

  /** The session key for one simulator, including the Xcode that provides its companion. */
  private sessionKey(udid: string, simulatorSetPath: string | undefined): string {
    return idbCompanionSessionKey(udid, simulatorSetPath, this.env['DEVELOPER_DIR'] ?? '');
  }

  private trackProcess(handle: IdbCompanionProcessHandle): void {
    this.processes.add(handle);
    const forget = () => this.processes.delete(handle);
    void handle.exited.then(forget, forget);
    if (this.closed) void this.stopProcess(handle);
  }

  private observeSessionDeath(
    key: string,
    session: IdbCompanionSession,
    handle: IdbCompanionProcessHandle,
    socketDirectory: string | undefined,
  ): void {
    const entry: CompanionEntry = {
      session,
      handle,
      socketDirectory,
      unsubscribeClose: () => undefined,
    };
    this.sessions.set(key, entry);
    const evict = () => {
      if (this.sessions.get(key) !== entry) return;
      void this.evictKey(key);
    };
    entry.unsubscribeClose = session.client.onClose(evict);
    void handle.exited.then(evict, evict);
  }

  private async evictKey(key: string): Promise<void> {
    this.failedStarts.delete(key);
    const entry = this.sessions.get(key);
    if (entry === undefined) return;
    this.sessions.delete(key);
    entry.unsubscribeClose();
    entry.session.client.close();
    await this.stopProcess(entry.handle);
    if (entry.socketDirectory === undefined) return;
    await this.removeSocketDirectory(entry.socketDirectory).catch(ignoreError);
  }

  private async awaitEndpoint(
    handle: IdbCompanionProcessHandle,
    udid: string,
    totalTimeoutMs: number,
    deadline: number,
  ): Promise<GrpcEndpoint> {
    const readiness = readReadyEndpoint(handle, udid);
    const remaining = remainingBudgetMs(deadline);
    const outcome = await settleWithin(() => readiness, remaining);
    if (outcome.kind === 'deadline') {
      throw companionStartFailedError(
        `idb_companion did not report a gRPC endpoint within ${totalTimeoutMs}ms`,
        undefined,
        { udid, timeoutMs: totalTimeoutMs, ...readStderrTail(handle) },
      );
    }
    return outcome.value;
  }

  private async connectCompanion(
    client: GrpcHttp2Client,
    udid: string,
    deadline: number,
  ): Promise<IdbCompanionInfo> {
    const response = await client.unary(
      IDB_METHODS.connect,
      encodeIdbConnectRequest({ metadata: {} }),
      { timeoutMs: remainingBudgetMs(deadline) },
    );
    const info = decodeIdbConnectResponse(response).companion;
    if (info === undefined) {
      emitDiagnostic({
        level: 'debug',
        phase: 'ios_simulator_companion_info_missing',
        data: { udid },
      });
      return Object.freeze({});
    }
    return info;
  }

  /** Removes socket directories a dead earlier process left behind, once per manager, best-effort. */
  private async sweepStaleSocketDirectoriesOnce(): Promise<void> {
    if (this.staleSocketDirectoriesSwept) return;
    this.staleSocketDirectoriesSwept = true;
    const directory = hostTemporaryDirectory();
    const entries = await readHostDirectory(directory).catch(() => []);
    const currentPid = hostProcessId();
    await Promise.all(
      entries.map(async (entry) => {
        const match = /^agent-device-idb-(\d+)-/.exec(entry);
        const pid = match === null ? 0 : Number(match[1]);
        if (pid <= 0 || pid === currentPid || isProcessAlive(pid)) return;
        await this.removeSocketDirectory(path.join(directory, entry)).catch(ignoreError);
      }),
    );
  }

  private async stopProcess(handle: IdbCompanionProcessHandle): Promise<void> {
    if (!handle.isAlive()) return;
    handle.signal('SIGTERM');
    const stopped = await settleWithin(() => handle.exited, TERMINATION_GRACE_MS);
    if (stopped.kind === 'settled') return;
    handle.signal('SIGKILL');
    await settleWithin(() => handle.exited, TERMINATION_GRACE_MS);
  }
}

/** Creates one companion manager for `options`. */
export function createIdbCompanionManager(
  options: IdbCompanionManagerOptions,
): IdbCompanionManager {
  return new IdbCompanionManager(options);
}

/**
 * The identity of one companion session: the udid, the simulator set that holds it, and the Xcode
 * that provides its companion. Two Xcodes never share a companion for one simulator.
 */
export function idbCompanionSessionKey(
  udid: string,
  simulatorSetPath?: string,
  developerDir?: string,
): string {
  const base = `${udid}\u0000${simulatorSetPath ?? ''}`;
  return developerDir === undefined ? base : `${base}\u0000${developerDir}`;
}

/**
 * Reads one companion ready line: a JSON object that names `grpc_port` (a positive integer, so the
 * endpoint is TCP) or `grpc_path` (a non-empty socket path). Any other line yields `undefined`.
 */
export function parseCompanionReadyLine(line: string): GrpcEndpoint | undefined {
  return readCompanionReadyLine(line)?.endpoint;
}

/** The companion argv for one simulator and transport, in the order idb_companion expects. */
export function buildCompanionArgs(
  input: Readonly<{
    udid: string;
    simulatorSetPath: string | undefined;
    transport: 'tcp' | 'uds';
    socketPath: string;
    idleShutdownSeconds: number;
  }>,
): readonly string[] {
  return [
    '--udid',
    input.udid,
    ...(input.simulatorSetPath === undefined ? [] : ['--device-set-path', input.simulatorSetPath]),
    '--only',
    'simulator',
    '--terminate-offline',
    '1',
    '--idle-shutdown-time',
    String(input.idleShutdownSeconds),
    '--log-level',
    'info',
    ...(input.transport === 'tcp'
      ? ['--grpc-bind-address', COMPANION_TCP_HOST, '--grpc-port', '0']
      : ['--grpc-domain-sock', input.socketPath]),
  ];
}

/** One parsed ready line: the endpoint plus, in TCP mode, the addresses the companion bound. */
function readCompanionReadyLine(
  line: string,
): Readonly<{ endpoint: GrpcEndpoint; bindAddresses: readonly string[] | undefined }> | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined;
  let payload: unknown;
  try {
    payload = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (payload === null || typeof payload !== 'object') return undefined;
  const record = payload as Record<string, unknown>;
  const port = record['grpc_port'];
  if (typeof port === 'number' && Number.isInteger(port) && port > 0 && port <= 65535) {
    return Object.freeze({
      endpoint: Object.freeze({ kind: 'tcp', host: COMPANION_TCP_HOST, port }),
      bindAddresses: readStringList(record['grpc_bind_addresses']),
    });
  }
  const socketPath = record['grpc_path'];
  if (typeof socketPath === 'string' && socketPath.trim().length > 0) {
    return Object.freeze({
      endpoint: Object.freeze({ kind: 'uds', socketPath }),
      bindAddresses: undefined,
    });
  }
  return undefined;
}

function readStringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return Object.freeze(value.filter((entry): entry is string => typeof entry === 'string'));
}

/** Whether every address in the list is loopback, and the list is non-empty. */
function isLoopbackBindList(addresses: readonly string[] | undefined): boolean {
  if (addresses === undefined || addresses.length === 0) return false;
  return addresses.every((address) => LOOPBACK_BIND_ADDRESSES.has(address.toLowerCase()));
}

/**
 * Spawns one companion in this process's group, so a parent group kill reaches it, and unrefs it
 * once its ready line arrives so an idle companion never keeps the Node/CLI process alive.
 */
function spawnCompanionProcess(request: IdbCompanionSpawnRequest): IdbCompanionProcessHandle {
  const started = runCmdBackground(request.binaryPath, request.args, {
    allowFailure: true,
    captureOutput: false,
    detached: false,
    env: { ...request.env },
  });
  const child = started.child;
  const pid = child.pid ?? 0;
  const listeners = new Set<(line: string) => void>();
  let buffered = '';
  let stderrTail = '';
  let released = false;

  const releaseForExit = (): void => {
    if (released) return;
    released = true;
    unrefQuietly(child.stdout as { unref?: () => void } | null);
    unrefQuietly(child.stderr as { unref?: () => void } | null);
    try {
      child.unref?.();
    } catch {
      // A child that already exited has nothing to unref.
    }
  };

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string | Buffer) => {
    buffered += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let newlineIndex = buffered.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = buffered.slice(0, newlineIndex);
      buffered = buffered.slice(newlineIndex + 1);
      for (const listener of Array.from(listeners)) notifyLine(listener, line);
      if (parseCompanionReadyLine(line) !== undefined) releaseForExit();
      newlineIndex = buffered.indexOf('\n');
    }
    if (buffered.length > MAX_READY_LINE_BYTES) {
      // Keep the trailing partial line, never the whole oversized buffer: the ready JSON may still
      // arrive in the next chunk, and a noisy companion must not disable its own readiness.
      const lastNewline = buffered.lastIndexOf('\n');
      const partial = lastNewline === -1 ? buffered : buffered.slice(lastNewline + 1);
      buffered = partial.slice(-MAX_READY_LINE_BYTES);
    }
  });

  // idb_companion writes ordinary logs to stderr. Leaving that pipe unread blocks the child in
  // write(2) once the pipe buffer fills, so drain it at once into a bounded tail for diagnostics.
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk: string | Buffer) => {
    stderrTail += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (stderrTail.length > MAX_STDERR_TAIL_BYTES) {
      stderrTail = stderrTail.slice(-MAX_STDERR_TAIL_BYTES);
    }
  });

  const exited = started.wait.then<IdbCompanionExit, IdbCompanionExit>(
    (result) => Object.freeze({ code: result.exitCode, signal: child.signalCode ?? null }),
    (error: unknown) =>
      Object.freeze({
        code: child.exitCode ?? null,
        signal: child.signalCode ?? null,
        message: errorMessage(error),
      }),
  );

  return Object.freeze({
    pid,
    onStdoutLine: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    exited,
    signal: (signal) => {
      try {
        child.kill(signal);
      } catch {
        // The child is already gone; its exit settles the session either way.
      }
    },
    isAlive: () => child.exitCode === null && child.signalCode === null,
    stderrTail: () => stderrTail,
  });
}

/** Resolves the endpoint a starting companion reported, or fails when the child exits first. */
function readReadyEndpoint(handle: IdbCompanionProcessHandle, udid: string): Promise<GrpcEndpoint> {
  const { promise, resolve, reject } = Promise.withResolvers<GrpcEndpoint>();
  let settled = false;
  let unsubscribe: () => void = () => undefined;
  const finish = (endpoint: GrpcEndpoint): void => {
    if (settled) return;
    settled = true;
    unsubscribe();
    resolve(endpoint);
  };
  const rejectWith = (error: AppError): void => {
    if (settled) return;
    settled = true;
    unsubscribe();
    reject(error);
  };
  const fail = (message: string, cause?: unknown): void => {
    rejectWith(
      companionStartFailedError(message, cause, {
        udid,
        pid: handle.pid,
        ...readStderrTail(handle),
      }),
    );
  };
  unsubscribe = handle.onStdoutLine((line) => {
    const ready = readCompanionReadyLine(line);
    if (ready === undefined) return;
    if (ready.endpoint.kind === 'tcp' && !isLoopbackBindList(ready.bindAddresses)) {
      // Homebrew idb_companion 1.1.8 ignores --grpc-bind-address and binds every interface while
      // reporting no address list. Serving that endpoint would expose the simulator to the LAN.
      rejectWith(
        companionStartFailedError(
          'idb_companion exposed its gRPC endpoint beyond this host',
          undefined,
          {
            udid,
            pid: handle.pid,
            grpcBindAddresses: ready.bindAddresses ?? [],
            ...readStderrTail(handle),
          },
          'Use the UDS transport, or install a bundled idb_companion that honors --grpc-bind-address. Homebrew idb_companion 1.1.8 ignores it and binds every interface.',
        ),
      );
      return;
    }
    finish(ready.endpoint);
  });
  void handle.exited.then(
    (exit) => {
      const detail = exit.message === undefined ? '' : `: ${exit.message}`;
      fail(
        `idb_companion exited before it reported a gRPC endpoint (code ${exit.code ?? 'none'}, signal ${exit.signal ?? 'none'})${detail}`,
      );
    },
    (error: unknown) =>
      fail(`idb_companion exited before it reported a gRPC endpoint: ${errorMessage(error)}`),
  );
  return promise;
}

/** The stderr tail of one starting companion, as error detail entries; empty when absent. */
function readStderrTail(handle: IdbCompanionProcessHandle): Readonly<Record<string, string>> {
  const tail = handle.stderrTail?.();
  return tail === undefined || tail.length === 0 ? {} : { stderr: tail };
}

/**
 * Waits on one shared startup with the caller's own budget and cancellation. The startup itself
 * keeps running, because another caller may still need it; only this wait ends.
 */
function awaitStartupWithin(
  startup: Promise<IdbCompanionSession>,
  options: IdbCompanionSessionOptions,
): Promise<IdbCompanionSession> {
  const { signal, timeoutMs } = options;
  if (signal === undefined && timeoutMs === undefined) return startup;
  if (signal?.aborted === true) {
    return Promise.reject(signal.reason ?? createRequestCanceledError());
  }
  const gate = Promise.withResolvers<IdbCompanionSession>();
  const timer =
    timeoutMs === undefined
      ? undefined
      : setTimeout(
          () => {
            gate.reject(
              companionStartFailedError(
                `idb_companion did not become ready within ${timeoutMs}ms`,
                undefined,
                { timeoutMs },
              ),
            );
          },
          Math.max(1, Math.floor(timeoutMs)),
        );
  const onAbort = (): void => {
    gate.reject(signal?.reason ?? createRequestCanceledError());
  };
  signal?.addEventListener('abort', onAbort, { once: true });
  void startup.then(gate.resolve, gate.reject);
  return gate.promise.finally(() => {
    if (timer !== undefined) clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  });
}

async function defaultSocketDirectory(_udid: string): Promise<string> {
  return await makeHostTemporaryDirectory(`agent-device-idb-${hostProcessId()}-`);
}

/** The budget left before `deadline`, at least 1 ms so a spent budget still yields a timeout. */
const remainingBudgetMs = (deadline: number): number => Math.max(1, deadline - Date.now());

/** Whether `error` rejected a TCP companion whose bind addresses were missing or non-loopback. */
function isUnsafeTcpBindError(error: unknown): error is AppError {
  return error instanceof AppError && Array.isArray(error.details?.grpcBindAddresses);
}

/**
 * Classifies a pre-session failure: a cancellation keeps its identity, a typed start or shutdown
 * refusal keeps its hint, and every other failure becomes a start failure so `auto` can fall back.
 */
function classifyStartFailure(error: unknown, udid: string, binaryPath: string): unknown {
  if (isStartCancellation(error)) return error;
  if (error instanceof AppError) {
    const reason = error.details?.reason;
    if (
      reason === SIMULATOR_NATIVE_REASONS.companionStartFailed.reason ||
      reason === SIMULATOR_NATIVE_REASONS.companionUnavailable.reason
    ) {
      return error;
    }
  }
  return companionStartFailedError(errorMessage(error), error, { udid, binaryPath });
}

/** Whether a failure is a caller abort or cancellation, whichever layer raised it. */
function isStartCancellation(error: unknown): boolean {
  if (isRequestCanceledError(error)) return true;
  return error instanceof Error && error.name === 'AbortError';
}

function unrefQuietly(handle: { unref?: () => void } | null | undefined): void {
  try {
    handle?.unref?.();
  } catch {
    // A stream without an unref, or one already released, needs no release.
  }
}

function notifyLine(listener: (line: string) => void, line: string): void {
  try {
    listener(line);
  } catch {
    // A readiness observer failure must not break the stdout reader.
  }
}

const describeEndpoint = (endpoint: GrpcEndpoint): string =>
  endpoint.kind === 'tcp'
    ? `tcp://${endpoint.host}:${endpoint.port}`
    : `unix://${endpoint.socketPath}`;

function binaryNotFoundError(udid: string): AppError {
  return simulatorNativeError(
    'TOOL_MISSING',
    'No idb_companion executable was found for this host.',
    {
      reason: SIMULATOR_NATIVE_REASONS.binaryNotFound.reason,
      dispatched: 'no',
      details: { udid },
      hint: 'Install idb_companion, or set AGENT_DEVICE_IDB_COMPANION_BIN to its path.',
    },
  );
}

function companionUnavailableError(message: string, details: AppErrorDetails): AppError {
  return simulatorNativeError('COMMAND_FAILED', message, {
    reason: SIMULATOR_NATIVE_REASONS.companionUnavailable.reason,
    dispatched: 'no',
    details,
    hint: 'Check that the simulator is booted and idb_companion can start, then retry.',
  });
}

function companionStartFailedError(
  message: string,
  cause?: unknown,
  details?: AppErrorDetails,
  hint?: string,
): AppError {
  return simulatorNativeError('COMMAND_FAILED', message, {
    reason: SIMULATOR_NATIVE_REASONS.companionStartFailed.reason,
    dispatched: 'no',
    cause,
    details,
    hint:
      hint ??
      'Check the companion log line for this simulator, then retry or use the XCTest backend.',
  });
}

function ignoreError(): void {}
