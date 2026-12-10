/**
 * The native `idb_companion` accelerator for local iPhone and iPad simulators. Hosts reach it
 * through this facet only: it starts, shares, and stops the process-lived companion pool, exposes
 * the human/agent control lease and the live screen stream, and offers the pre-warm and native
 * recording entry points that never fail a caller that can fall back to `simctl`.
 */
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { errorMessage, isRequestCanceledError } from '@agent-device/kernel/errors';
import type { EnvMap } from '@agent-device/kernel/source-value';

import { isAppleFoldableSimulator } from './foldable/orientation.ts';
import { getSharedSimulatorNativeController } from './simulator-native/index.ts';
import type { IdbRecordingHandle } from './simulator-native/recording.ts';

export {
  createSimulatorNativeController,
  getSharedSimulatorNativeController,
  registerSimulatorNativeRuntimeOwner,
  releaseSimulatorNativeRuntimeOwner,
  shutdownSharedSimulatorNativeController,
} from './simulator-native/index.ts';
export type {
  SimulatorNativeController,
  SimulatorNativeControllerOptions,
} from './simulator-native/index.ts';
export type { IdbTransportMode, IosSimulatorBackend } from './simulator-native/backend-config.ts';
export type {
  SimulatorControlArbitrator,
  SimulatorControlHandoffEvent,
  SimulatorControlLeaseSnapshot,
  SimulatorControlLeaseState,
} from './simulator-native/arbitration.ts';
export type { IdbRecordingHandle, IdbRecordingOptions } from './simulator-native/recording.ts';
export type {
  SimulatorScreenFrame,
  SimulatorScreenStreamHandle,
  SimulatorScreenStreamOptions,
} from './simulator-native/stream.ts';

/**
 * Starts the shared companion for `device` in the background's favor. A device the native backend
 * cannot serve, a missing binary, or a failed start answers `false`, never an error, so an open or
 * a keep-hot may call it without guarding.
 */
export async function warmSimulatorNativeCompanion(
  device: DeviceInfo,
  env: Readonly<EnvMap>,
): Promise<boolean> {
  try {
    return await getSharedSimulatorNativeController(env).warm(device);
  } catch (error) {
    emitDiagnostic({
      level: 'debug',
      phase: 'ios_simulator_companion_warm_failed',
      data: { deviceId: device.id, error: errorMessage(error) },
    });
    return false;
  }
}

/**
 * Starts one native `.mp4` recording of a single-panel local simulator, or answers `undefined`
 * when the native backend cannot serve it and `simctl recordVideo` is the intended path. Under
 * `auto`, only a failure before the recording started answers `undefined`. An explicit `idb`
 * selection surfaces its typed failure instead (ADR 0042), and a cancellation always throws. The
 * shared controller tracks the recording, so its shutdown stops and finalizes the file.
 */
export async function tryStartSimulatorNativeRecording(
  device: DeviceInfo,
  outputPath: string,
  env: Readonly<EnvMap>,
  signal?: AbortSignal,
): Promise<IdbRecordingHandle | undefined> {
  const controller = getSharedSimulatorNativeController(env);
  if (!controller.isEligible(device)) return undefined;
  try {
    // A multi-panel simulator records one named panel through simctl; the companion cannot choose.
    if (await isAppleFoldableSimulator(device, signal)) return undefined;
    const client = await controller.tryGetClient(device, { signal });
    if (client === undefined) return undefined;
    return await controller.startRecording(device, outputPath, { signal });
  } catch (error) {
    if (isRequestCanceledError(error) || signal?.aborted) throw error;
    if (controller.backend === 'idb') throw error;
    emitDiagnostic({
      level: 'debug',
      phase: 'ios_simulator_native_recording_fallback',
      data: { deviceId: device.id, error: errorMessage(error) },
    });
    return undefined;
  }
}
