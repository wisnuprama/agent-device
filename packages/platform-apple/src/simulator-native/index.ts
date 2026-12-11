import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import type { DeviceInfo } from '@agent-device/kernel/device';
import {
  AppError,
  createRequestCanceledError,
  errorMessage,
  isRequestCanceledError,
} from '@agent-device/kernel/errors';
import type { EnvMap } from '@agent-device/kernel/source-value';

import { createSimulatorControlArbitrator, SimulatorControlArbitrator } from './arbitration.ts';
import {
  IDB_COMPANION_BIN_ENV,
  IOS_SIMULATOR_BACKEND_ENV,
  isLocalIdbEligibleSimulator,
  readIdbTransportMode,
  readIosSimulatorBackend,
  resolveEffectiveIdbTransport,
  type IosSimulatorBackend,
} from './backend-config.ts';
import { IdbCompanionManager, type IdbCompanionSessionOptions } from './companion-manager.ts';
import {
  SIMULATOR_NATIVE_REASONS,
  isSafeToFallbackToXctest,
  simulatorNativeError,
} from './errors.ts';
import { IdbSimulatorClient } from './idb-client.ts';
import {
  startIdbScreenRecording,
  type IdbRecordingHandle,
  type IdbRecordingOptions,
} from './recording.ts';
import {
  createSimulatorScreenStreamController,
  SimulatorScreenStreamController,
  type SimulatorScreenStreamHandle,
  type SimulatorScreenStreamOptions,
} from './stream.ts';

/** The native operation families the steady-state circuit breaker tracks per simulator. */
export type SimulatorNativeOperationFamily = 'hid' | 'screenshot' | 'orientation';

/**
 * How many consecutive companion failures of one operation family on one simulator mark that family
 * degraded under `auto`. Later calls of the family then skip the companion for the XCTest or
 * `simctl` path until the controller shuts down.
 */
export const DEGRADATION_FAILURE_THRESHOLD = 3;

/** The failure reasons that count toward a degraded operation family. */
const DEGRADING_REASONS: ReadonlySet<string> = new Set<string>([
  SIMULATOR_NATIVE_REASONS.grpcError.reason,
  SIMULATOR_NATIVE_REASONS.timeout.reason,
  SIMULATOR_NATIVE_REASONS.protocolError.reason,
]);

type DegradationEntry = { consecutiveFailures: number; degraded: boolean };

/** Everything one controller needs; a manager, arbitrator, or stream pool may be shared in tests. */
export type SimulatorNativeControllerOptions = Readonly<{
  env: Readonly<EnvMap>;
  manager?: IdbCompanionManager;
  arbitrator?: SimulatorControlArbitrator;
  streams?: SimulatorScreenStreamController;
}>;

/**
 * The one entry point of the native `idb_companion` backend: it selects the backend and transport,
 * owns the companion pool, the control arbitrator, and the live screen streams of a process, and
 * answers a typed client for one simulator.
 */
export class SimulatorNativeController {
  readonly backend: IosSimulatorBackend;
  readonly transport: 'tcp' | 'uds';
  readonly manager: IdbCompanionManager;
  readonly arbitrator: SimulatorControlArbitrator;
  readonly streams: SimulatorScreenStreamController;
  /** Native recordings that have not finished; {@link shutdown} stops each one before it closes. */
  private readonly activeRecordings = new Set<IdbRecordingHandle>();
  /** Consecutive failures and the degraded verdict, per simulator and operation family. */
  private readonly degradation = new Map<string, DegradationEntry>();

  constructor(options: SimulatorNativeControllerOptions) {
    this.backend = readIosSimulatorBackend(options.env);
    // The XCTest escape hatch never reads the transport, so a bad transport value cannot break it.
    this.transport =
      this.backend === 'xctest'
        ? 'uds'
        : resolveEffectiveIdbTransport(readIdbTransportMode(options.env));
    this.manager =
      options.manager ?? new IdbCompanionManager({ env: options.env, transport: this.transport });
    this.arbitrator = options.arbitrator ?? createSimulatorControlArbitrator();
    this.streams = options.streams ?? createSimulatorScreenStreamController();
  }

  /** Whether this controller may drive `device` through the native companion at all. */
  isEligible(device: DeviceInfo): boolean {
    return this.backend !== 'xctest' && isLocalIdbEligibleSimulator(device);
  }

  /**
   * Pre-warms the companion for `device`. An ineligible device, a missing binary, or a failed start
   * answers `false`, never an error, so a caller may warm on open.
   */
  async warm(device: DeviceInfo): Promise<boolean> {
    if (!this.isEligible(device)) return false;
    const session = await this.manager.warm(device);
    return session !== undefined;
  }

  /**
   * Returns a typed client for `device`. An ineligible device, a disabled backend, or an
   * unavailable companion fails with a typed `dispatched: 'no'` error, so the caller may fall back
   * to the XCTest path safely.
   */
  async getClient(
    device: DeviceInfo,
    options: IdbCompanionSessionOptions = {},
  ): Promise<IdbSimulatorClient> {
    if (this.backend === 'xctest') throw unsupportedBackendError(device);
    if (!isLocalIdbEligibleSimulator(device)) throw ineligibleDeviceError(device);
    const session = await this.manager.ensureSession(device, options);
    return new IdbSimulatorClient(session);
  }

  /**
   * Returns a typed client when the native backend can serve `device`, and `undefined` when it
   * cannot and a fallback is intended. Only `auto` falls back, and only on a failure that provably
   * reached nothing (see {@link isSafeToFallbackToXctest}); an explicit `idb` selection surfaces the
   * typed failure. A canceled request always throws. A caller that must not fall back uses
   * {@link getClient}.
   */
  async tryGetClient(
    device: DeviceInfo,
    options: IdbCompanionSessionOptions = {},
  ): Promise<IdbSimulatorClient | undefined> {
    if (this.backend === 'xctest' || !isLocalIdbEligibleSimulator(device)) return undefined;
    if (options.signal?.aborted) throw abortReason(options.signal);
    try {
      return await this.getClient(device, options);
    } catch (error) {
      if (isAbortFailure(error)) throw error;
      if (options.signal?.aborted) throw abortReason(options.signal);
      if (this.backend === 'idb' || !isSafeToFallbackToXctest(error)) throw error;
      emitDiagnostic({
        level: 'debug',
        phase: 'ios_simulator_companion_unavailable',
        data: { deviceId: device.id, backend: this.backend, error: errorMessage(error) },
      });
      return undefined;
    }
  }

  /** Opens one live screen stream on `device`. */
  async startStream(
    device: DeviceInfo,
    options: SimulatorScreenStreamOptions = {},
  ): Promise<SimulatorScreenStreamHandle> {
    const client = await this.getClient(device, { signal: options.signal });
    return this.streams.start(client.session, options);
  }

  /** Starts one native `.mp4` recording of `device` into `outputPath`. */
  async startRecording(
    device: DeviceInfo,
    outputPath: string,
    options: IdbRecordingOptions = {},
  ): Promise<IdbRecordingHandle> {
    const client = await this.getClient(device, { signal: options.signal });
    return this.trackRecording(await startIdbScreenRecording(client.session, outputPath, options));
  }

  /**
   * Whether `family` on `deviceId` failed often enough in a row that later calls should skip the
   * companion. Only `auto` degrades; an explicit `idb` selection always tries the companion and
   * surfaces its failure.
   */
  isOperationFamilyDegraded(deviceId: string, family: SimulatorNativeOperationFamily): boolean {
    if (this.backend !== 'auto') return false;
    return this.degradation.get(degradationKey(deviceId, family))?.degraded === true;
  }

  /** Records one native success of `family` on `deviceId`; it resets the failure count. */
  recordOperationSuccess(deviceId: string, family: SimulatorNativeOperationFamily): void {
    const entry = this.degradation.get(degradationKey(deviceId, family));
    if (entry !== undefined) entry.consecutiveFailures = 0;
  }

  /**
   * Records one native failure of `family` on `deviceId`. Only a gRPC error, a timeout, or a protocol
   * break counts under `auto`; a cancellation, a human-control refusal, and an availability failure
   * leave the count as it is. The call that fails is never replayed: only later calls skip the
   * companion once the family is degraded.
   */
  recordOperationFailure(
    deviceId: string,
    family: SimulatorNativeOperationFamily,
    error: unknown,
  ): void {
    if (this.backend !== 'auto' || !isDegradingFailure(error)) return;
    const key = degradationKey(deviceId, family);
    const entry = this.degradation.get(key) ?? { consecutiveFailures: 0, degraded: false };
    this.degradation.set(key, entry);
    entry.consecutiveFailures += 1;
    if (entry.degraded || entry.consecutiveFailures < DEGRADATION_FAILURE_THRESHOLD) return;
    entry.degraded = true;
    emitDiagnostic({
      level: 'warn',
      phase: 'ios_simulator_native_family_degraded',
      data: {
        deviceId,
        family,
        consecutiveFailures: entry.consecutiveFailures,
        error: errorMessage(error),
        hint: 'Later calls of this kind use the XCTest or simctl path until the companion pool restarts.',
      },
    });
  }

  /**
   * Stops every recording (so each `.mp4` is finalized), every stream, terminates every companion,
   * and drops every lease and every degraded verdict this controller holds.
   */
  async shutdown(): Promise<void> {
    this.degradation.clear();
    const recordings = [...this.activeRecordings];
    this.activeRecordings.clear();
    await Promise.allSettled(recordings.map(async (recording) => await recording.stop()));
    await this.streams.stopAll();
    await this.manager.shutdown();
    this.arbitrator.clear();
  }

  private trackRecording(handle: IdbRecordingHandle): IdbRecordingHandle {
    this.activeRecordings.add(handle);
    const forget = (): void => {
      this.activeRecordings.delete(handle);
    };
    handle.finished.then(forget, forget);
    return handle;
  }
}

/** Creates one native controller for this process from `options`. */
export function createSimulatorNativeController(
  options: SimulatorNativeControllerOptions,
): SimulatorNativeController {
  return new SimulatorNativeController(options);
}

/** Process-lived controllers, one per backend configuration (see {@link controllerFingerprint}). */
const sharedControllers = new Map<string, SimulatorNativeController>();

/** Live owners of the shared controllers; the last one to release stops them. */
const runtimeOwners = new Set<symbol>();

/**
 * True after the last live owner released the pool, until a new owner registers or an active
 * operation asks for a controller. A late fire-and-forget warm reads it, so it never starts a
 * companion that no owner will stop.
 */
let sharedPoolClosed = false;

/**
 * The process-lived controller for `env`. Every caller with the same backend configuration shares
 * one pre-warmed companion pool, one arbitrator, and one stream pool (ADR 0002, ADR 0019), so two
 * requests for one simulator never start two companions. A caller with a different backend,
 * transport, companion binary, or Xcode gets its own controller, never one built for another
 * configuration.
 */
export function getSharedSimulatorNativeController(
  env: Readonly<EnvMap>,
): SimulatorNativeController {
  const fingerprint = controllerFingerprint(env);
  // An active operation needs the pool, so it opens it again.
  sharedPoolClosed = false;
  const existing = sharedControllers.get(fingerprint);
  if (existing !== undefined) return existing;
  const created = createSimulatorNativeController({ env });
  sharedControllers.set(fingerprint, created);
  return created;
}

/**
 * The process-lived controller for `env` when one already exists, and `undefined` otherwise. It
 * never creates a controller and never opens a closed pool, so an observation hook may call it at
 * no cost when the native backend is not in use. A bad backend value answers `undefined`.
 */
export function peekSharedSimulatorNativeController(
  env: Readonly<EnvMap>,
): SimulatorNativeController | undefined {
  try {
    return sharedControllers.get(controllerFingerprint(env));
  } catch {
    return undefined;
  }
}

/**
 * Whether a background warm may start a companion now. It answers `false` after the last owner
 * released the pool, so a warm that fires late never leaves an orphan companion behind.
 */
export function canWarmSharedSimulatorNativeController(): boolean {
  return !sharedPoolClosed;
}

/**
 * Opens the shared pool again after the last owner released it, for a new owner that holds the pool
 * without a registration of its own (the Apple platform runtime). It creates no controller.
 */
export function reopenSharedSimulatorNativePool(): void {
  sharedPoolClosed = false;
}

/**
 * Registers one owner of the shared controllers, such as a platform runtime. It creates no
 * controller; it only keeps the shared ones alive until {@link releaseSimulatorNativeRuntimeOwner}.
 */
export function registerSimulatorNativeRuntimeOwner(): symbol {
  const owner = Symbol('simulator-native-runtime-owner');
  runtimeOwners.add(owner);
  sharedPoolClosed = false;
  return owner;
}

/**
 * Releases one owner. Only the last live owner stops the shared controllers, so a short-lived
 * runtime that shuts down beside a live one never kills its companions or recordings.
 */
export async function releaseSimulatorNativeRuntimeOwner(owner: symbol): Promise<void> {
  if (!runtimeOwners.delete(owner)) return;
  if (runtimeOwners.size > 0) return;
  // Closed before the shutdown awaits, so a warm that fires while the pool stops spawns nothing.
  sharedPoolClosed = true;
  if (sharedControllers.size === 0) return;
  await shutdownSharedSimulatorNativeController();
}

/** Stops every process-lived controller, whoever owns it, and forgets them. */
export async function shutdownSharedSimulatorNativeController(): Promise<void> {
  const controllers = [...sharedControllers.values()];
  sharedControllers.clear();
  await Promise.all(controllers.map(async (controller) => await controller.shutdown()));
}

/** The configuration a shared controller is built from; equal fingerprints share one controller. */
function controllerFingerprint(env: Readonly<EnvMap>): string {
  const backend = readIosSimulatorBackend(env);
  // The XCTest escape hatch never reads the transport, so a bad transport value cannot break it.
  const transport =
    backend === 'xctest' ? '' : resolveEffectiveIdbTransport(readIdbTransportMode(env));
  const binary = env[IDB_COMPANION_BIN_ENV]?.trim() ?? '';
  const developerDir = env.DEVELOPER_DIR?.trim() ?? '';
  return [backend, transport, binary, developerDir].join('\0');
}

function degradationKey(deviceId: string, family: SimulatorNativeOperationFamily): string {
  return `${family}\0${deviceId}`;
}

/** A gRPC error, a timeout, or a protocol break that is not a cancellation. */
function isDegradingFailure(error: unknown): boolean {
  if (isAbortFailure(error) || !(error instanceof AppError)) return false;
  const reason = error.details?.reason;
  return typeof reason === 'string' && DEGRADING_REASONS.has(reason);
}

/** A cancellation in any of its shapes: the typed canceled error or a DOM `AbortError`. */
function isAbortFailure(error: unknown): boolean {
  return isRequestCanceledError(error) || (error instanceof Error && error.name === 'AbortError');
}

function abortReason(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : createRequestCanceledError();
}

function unsupportedBackendError(device: DeviceInfo): AppError {
  return simulatorNativeError(
    'UNSUPPORTED_OPERATION',
    'The XCTest backend is selected for local iOS simulators.',
    {
      reason: SIMULATOR_NATIVE_REASONS.unsupportedOperation.reason,
      dispatched: 'no',
      details: { deviceId: device.id, envVar: IOS_SIMULATOR_BACKEND_ENV },
      hint: `Unset ${IOS_SIMULATOR_BACKEND_ENV} or set it to auto to use idb_companion.`,
    },
  );
}

function ineligibleDeviceError(device: DeviceInfo): AppError {
  return simulatorNativeError(
    'UNSUPPORTED_OPERATION',
    'The native idb_companion backend drives local iPhone and iPad simulators only.',
    {
      reason: SIMULATOR_NATIVE_REASONS.unsupportedOperation.reason,
      dispatched: 'no',
      details: { deviceId: device.id, platform: device.platform, kind: device.kind },
      hint: 'Use the XCTest or simctl path for this device.',
    },
  );
}
