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

  constructor(options: SimulatorNativeControllerOptions) {
    this.backend = readIosSimulatorBackend(options.env);
    this.transport = resolveEffectiveIdbTransport(readIdbTransportMode(options.env));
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
   * Stops every recording (so each `.mp4` is finalized), every stream, terminates every companion,
   * and drops every lease this controller holds.
   */
  async shutdown(): Promise<void> {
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
  const existing = sharedControllers.get(fingerprint);
  if (existing !== undefined) return existing;
  const created = createSimulatorNativeController({ env });
  sharedControllers.set(fingerprint, created);
  return created;
}

/**
 * Registers one owner of the shared controllers, such as a platform runtime. It creates no
 * controller; it only keeps the shared ones alive until {@link releaseSimulatorNativeRuntimeOwner}.
 */
export function registerSimulatorNativeRuntimeOwner(): symbol {
  const owner = Symbol('simulator-native-runtime-owner');
  runtimeOwners.add(owner);
  return owner;
}

/**
 * Releases one owner. Only the last live owner stops the shared controllers, so a short-lived
 * runtime that shuts down beside a live one never kills its companions or recordings.
 */
export async function releaseSimulatorNativeRuntimeOwner(owner: symbol): Promise<void> {
  if (!runtimeOwners.delete(owner)) return;
  if (runtimeOwners.size > 0 || sharedControllers.size === 0) return;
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
  const transport = resolveEffectiveIdbTransport(readIdbTransportMode(env));
  const binary = env[IDB_COMPANION_BIN_ENV]?.trim() ?? '';
  const developerDir = env.DEVELOPER_DIR?.trim() ?? '';
  return [backend, transport, binary, developerDir].join('\0');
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
