import { execFailureDetails } from '@agent-device/host-kit/command';
import { AppError, errorMessage, type ReasonTable } from '@agent-device/kernel/errors';
import type { ScreenRecordingBackgroundProcess } from '@agent-device/contracts/screen-recording-runtime-host';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { EnvMap } from '@agent-device/kernel/source-value';
import {
  startAppleHostRecorder,
  type AppleHostRecorderExit,
} from './platform-runtime-screen-recording-apple-host-recorder.ts';

const READY_TIMEOUT_MS = 15_000;

export async function startAppleSimulatorRecording(
  device: DeviceInfo,
  outputPath: string,
  signal?: AbortSignal,
  env?: Readonly<EnvMap>,
): Promise<ScreenRecordingBackgroundProcess> {
  const { resolveAppleSimulatorScreenRecordingTransport } =
    await import('./platform-runtime-screen-recording-apple-transport.ts');
  const transport = resolveAppleSimulatorScreenRecordingTransport();
  if (transport.mode === 'local' && env !== undefined) {
    const { tryStartSimulatorNativeRecording } =
      await import('@agent-device/platform-apple/simulator-native');
    const nativeRecording = await tryStartSimulatorNativeRecording(device, outputPath, env, signal);
    if (nativeRecording !== undefined) {
      return Object.freeze({
        wait: nativeRecording.finished.then(
          () => ({ stdout: '', stderr: '', exitCode: 0 }),
          (error: unknown) => ({ stdout: '', stderr: errorMessage(error), exitCode: 1 }),
        ),
        terminate: async () => {
          await nativeRecording.stop();
        },
      });
    }
  }
  return await startAppleHostRecorder(
    {
      label: 'simctl recordVideo',
      readyTimeoutMs: READY_TIMEOUT_MS,
      start: () => transport.start({ device, outputPath, signal }),
      startError: simulatorStartError,
    },
    outputPath,
    signal,
  );
}

// Why an iOS simulator's host recording lock refuses a new `record start`.
const APPLE_SIMULATOR_RECORDING_REASONS = {
  // Another recorder holds the CoreSimulator host lock; `details.exitCode` is the `simctl` verdict.
  busy: { reason: 'apple_simulator_recording_busy' },
} as const satisfies ReasonTable<'record'>;

function simulatorStartError(outcome: AppleHostRecorderExit): Error {
  if (outcome.kind === 'failed') {
    return outcome.error instanceof Error ? outcome.error : new Error(String(outcome.error));
  }
  const { exitCode } = outcome.result;
  if (exitCode === 16) {
    return new AppError(
      'DEVICE_IN_USE',
      'CoreSimulator host recording is already in progress',
      execFailureDetails(
        { ...outcome.result, exitCode },
        {
          reason: APPLE_SIMULATOR_RECORDING_REASONS.busy.reason,
          retriable: false,
          hint: 'Stop the active recording with record stop in its owning session. If a previous recorder died and no recording is active, ask the host operator to restart the CoreSimulator stream service before retrying.',
        },
      ),
    );
  }
  return new Error(`simctl recordVideo exited with code ${exitCode}`);
}
