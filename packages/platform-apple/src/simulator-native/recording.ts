import { settleWithin } from '@agent-device/host-kit/settle-within';
import { createRequestCanceledError } from '@agent-device/kernel/errors';

import type { IdbCompanionSession } from './companion-manager.ts';
import { SIMULATOR_NATIVE_REASONS, simulatorNativeError } from './errors.ts';
import {
  IDB_METHODS,
  decodeIdbRecordResponse,
  encodeIdbRecordRequest,
  type IdbRecordApplied,
  type IdbRecordAudio,
} from './idb-proto.ts';

/** How long a stop may wait for the companion to close the recording before it gives up. */
const DEFAULT_STOP_TIMEOUT_MS = 10_000;

/**
 * How long a start waits for the companion to prove the recording began. An `applied` or
 * `logOutput` frame ends the wait early; a companion that refuses `Start` at once fails here,
 * while one that answers nothing is assumed to be recording.
 */
const STARTUP_CHECK_WINDOW_MS = 150;

/** The fps a recording asks for when the caller names no encode option, so `applied` arrives. */
const DEFAULT_RECORDING_FPS = 30;

/** The capture shape of one native `.mp4` recording. */
export type IdbRecordingOptions = Readonly<{
  fps?: number;
  scaleFactor?: number;
  avgBitrate?: number;
  keyFrameRate?: number;
  audio?: boolean;
  signal?: AbortSignal;
}>;

/** The budget one {@link IdbRecordingHandle.stop} waits for the file to be complete. */
export type IdbRecordingStopOptions = Readonly<{ timeoutMs?: number }>;

/**
 * One running recording. `stop` flushes the file through the companion's own stop answer, `abort`
 * cancels the call, and `finished` settles when the recording call ends for any reason. `applied`
 * and `audio` report the latest frames the companion sent, decoded as they arrived.
 */
export type IdbRecordingHandle = Readonly<{
  udid: string;
  outputPath: string;
  stop: (options?: IdbRecordingStopOptions) => Promise<void>;
  abort: () => void;
  finished: Promise<void>;
  readonly applied: IdbRecordApplied | undefined;
  readonly audio: IdbRecordAudio | undefined;
}>;

/**
 * Starts one native `.mp4` recording on the companion. The companion writes the file itself, so
 * the stop request must complete before the file's trailing index (the moov atom) is on disk.
 *
 * The caller's `signal` guards only this startup: once the handle resolves, aborting it must not
 * kill the recording the caller asked to keep. The start call's signal is removed before return,
 * and `handle.abort()` is the way to cancel the recording itself.
 */
export async function startIdbScreenRecording(
  session: IdbCompanionSession,
  outputPath: string,
  options: IdbRecordingOptions = {},
): Promise<IdbRecordingHandle> {
  const stream = session.client.bidiStream(IDB_METHODS.record, {});
  const done = Promise.withResolvers<void>();
  const finished = done.promise;
  void finished.catch(ignoreError);

  let settled = false;
  let aborted = false;
  let applied: IdbRecordApplied | undefined;
  let audio: IdbRecordAudio | undefined;
  let startupSettled = false;
  const startup = Promise.withResolvers<void>();

  const settle = (error?: unknown): void => {
    if (settled) return;
    settled = true;
    if (error === undefined) done.resolve();
    else done.reject(error);
  };
  const finishStartup = (error?: unknown): void => {
    if (startupSettled) return;
    startupSettled = true;
    if (error === undefined) startup.resolve();
    else startup.reject(error);
  };

  // Every frame must be drained: an unread callback list would keep every media message in memory.
  stream.onMessage((message) => {
    let response;
    try {
      response = decodeIdbRecordResponse(message);
    } catch {
      return;
    }
    if (response.kind === 'applied') applied = response.applied;
    else if (response.kind === 'audio') audio = response.audio;
    if (response.kind === 'applied' || response.kind === 'logOutput') finishStartup();
  });
  stream.onEnd(() => {
    finishStartup(recordingEndedBeforeStartError(session.udid, outputPath));
    settle();
  });
  stream.onError((error) => {
    const failure =
      aborted && !(error instanceof Error && error.name === 'AbortError')
        ? createRequestCanceledError(undefined, error)
        : error;
    finishStartup(failure);
    settle(failure);
  });

  const startupTimer = setTimeout(finishStartup, STARTUP_CHECK_WINDOW_MS);
  const onAbort = (): void => {
    aborted = true;
    const reason = options.signal?.reason ?? createRequestCanceledError();
    finishStartup(reason);
    settle(reason);
    stream.cancel();
  };
  options.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    if (options.signal?.aborted === true) onAbort();
    stream.write(
      encodeIdbRecordRequest({
        kind: 'start',
        start: {
          filePath: outputPath,
          // A modern companion answers `applied` only when the start carries an encode option.
          // Without one the fallback window below waits passively, so name the documented default.
          fps: hasRecordingEncodeOption(options) ? options.fps : DEFAULT_RECORDING_FPS,
          scaleFactor: options.scaleFactor,
          avgBitrate: options.avgBitrate,
          keyFrameRate: options.keyFrameRate,
          audio: options.audio,
        },
      }),
    );
    await startup.promise;
  } catch (error) {
    stream.cancel();
    throw error;
  } finally {
    clearTimeout(startupTimer);
    options.signal?.removeEventListener('abort', onAbort);
  }

  const stopRecording = async (timeoutMs: number): Promise<void> => {
    if (!settled) {
      try {
        stream.write(encodeIdbRecordRequest({ kind: 'stop', stop: {} }));
      } catch {
        // A recording call that already closed settles through `finished` below.
      }
      stream.end();
    }
    const outcome = await settleWithin(() => finished, Math.max(1, Math.floor(timeoutMs)));
    if (outcome.kind !== 'deadline') return;
    stream.cancel();
    throw simulatorNativeError(
      'COMMAND_FAILED',
      `The idb_companion recording did not finish within ${timeoutMs}ms`,
      {
        reason: SIMULATOR_NATIVE_REASONS.timeout.reason,
        dispatched: 'unknown',
        details: { udid: session.udid, outputPath, timeoutMs },
        hint: 'Wait a moment, then check that the .mp4 file is complete.',
      },
    );
  };

  let stopping: Promise<void> | undefined;
  return Object.freeze({
    udid: session.udid,
    outputPath,
    stop: (stopOptions: IdbRecordingStopOptions = {}) => {
      stopping ??= stopRecording(stopOptions.timeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);
      return stopping;
    },
    abort: () => {
      aborted = true;
      stream.cancel();
    },
    finished,
    get applied(): IdbRecordApplied | undefined {
      return applied;
    },
    get audio(): IdbRecordAudio | undefined {
      return audio;
    },
  });
}

/** Whether the caller named any encode option; if not, the start names the default fps. */
function hasRecordingEncodeOption(options: IdbRecordingOptions): boolean {
  return (
    options.fps !== undefined ||
    options.scaleFactor !== undefined ||
    options.avgBitrate !== undefined ||
    options.keyFrameRate !== undefined
  );
}

function recordingEndedBeforeStartError(udid: string, outputPath: string): Error {
  return simulatorNativeError(
    'COMMAND_FAILED',
    'The idb_companion recording ended before it started.',
    {
      reason: SIMULATOR_NATIVE_REASONS.streamClosed.reason,
      dispatched: 'unknown',
      details: { udid, outputPath },
      hint: 'Check that the simulator is booted and retry, or use simctl recordVideo.',
    },
  );
}

function ignoreError(): void {
  return undefined;
}
