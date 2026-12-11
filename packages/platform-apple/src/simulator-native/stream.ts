import type { Buffer } from 'node:buffer';

import { settleWithin } from '@agent-device/host-kit/settle-within';

import type { IdbCompanionSession } from './companion-manager.ts';
import {
  IDB_METHODS,
  IDB_VIDEO_FORMATS,
  decodeIdbVideoStreamResponse,
  encodeIdbVideoStreamRequest,
  type IdbVideoFormat,
  type IdbVideoStreamResponse,
} from './idb-proto.ts';

/** How long a stop waits for the companion to end the stream before it cancels the call. */
const STOP_GRACE_MS = 500;

/** One pixel encoding the companion can send over `video_stream`. */
export type SimulatorScreenStreamFormat = IdbVideoFormat;

/** One decoded screen frame, in the order the companion sent it. */
export type SimulatorScreenFrame = Readonly<{
  streamId: string;
  udid: string;
  seq: number;
  receivedAtMs: number;
  format: SimulatorScreenStreamFormat;
  data: Buffer;
}>;

/** How a caller starts, feeds, and stops one live screen stream. */
export type SimulatorScreenStreamOptions = Readonly<{
  format?: SimulatorScreenStreamFormat;
  fps?: number;
  scaleFactor?: number;
  compressionQuality?: number;
  avgBitrate?: number;
  keyFrameRate?: number;
  /** Guards only this startup; the live stream ignores it after the start request is written. */
  signal?: AbortSignal;
  onFrame?: (frame: SimulatorScreenFrame) => void;
  onEnd?: (reason: string) => void;
  onError?: (error: Error) => void;
}>;

/** The running stream: frame delivery control, counters, and an idempotent stop. */
export type SimulatorScreenStreamHandle = Readonly<{
  streamId: string;
  udid: string;
  format: SimulatorScreenStreamFormat;
  /**
   * Marks whether the caller consumes frames; a paused stream drops new frames instead.
   *
   * `MJPEG` sends whole independent frames, so dropping is lossless. `H264` sends an Annex-B byte
   * chunk stream, where a dropped chunk corrupts decode until the next keyframe. For a true 0%
   * idle-CPU pause on `H264`, use `stop()` and start a new stream instead of pausing: dropping
   * chunks only saves the consumer's work, not the encoder's.
   */
  setFramesWanted: (wanted: boolean) => void;
  stats: () => Readonly<{
    deliveredFrames: number;
    droppedFrames: number;
    active: boolean;
  }>;
  stop: () => Promise<void>;
}>;

type ActiveStream = Readonly<{ stop: () => Promise<void> }>;

/**
 * Owns the live `video_stream` calls of one process. A paused handle keeps the call open but drops
 * arriving frames, so the companion never queues frames no one reads, and `stop` always ends the
 * call, which returns the simulator to its idle CPU cost.
 */
export class SimulatorScreenStreamController {
  private readonly streams = new Map<string, ActiveStream>();
  private nextStreamId = 1;

  /**
   * Opens one live screen stream on `session` and returns the handle that drives it.
   *
   * `options.signal` guards only this startup. The stream is detached from it once the start
   * request is written, so a request signal aborting later never kills a stream the caller asked
   * to keep; only {@link SimulatorScreenStreamHandle.stop} ends it.
   */
  start(
    session: IdbCompanionSession,
    options: SimulatorScreenStreamOptions = {},
  ): SimulatorScreenStreamHandle {
    options.signal?.throwIfAborted();
    const format = options.format ?? IDB_VIDEO_FORMATS.H264;
    const streamId = `screen-${session.udid}-${this.nextStreamId}`;
    this.nextStreamId += 1;
    // The signal is deliberately not passed on: it would stay attached for the stream's lifetime.
    const stream = session.client.bidiStream(IDB_METHODS.videoStream, {});
    const ended = Promise.withResolvers<void>();
    let active = true;
    let framesWanted = true;
    let requestingStop = false;
    let seq = 0;
    let deliveredFrames = 0;
    let droppedFrames = 0;
    let stopping: Promise<void> | undefined;

    const finish = (reason: string): void => {
      if (!active) return;
      active = false;
      this.streams.delete(streamId);
      ended.resolve();
      notify(options.onEnd, reason);
    };
    const fail = (error: unknown): void => {
      if (requestingStop) return;
      notify(options.onError, toError(error));
    };

    stream.onMessage((message) => {
      if (!active) return;
      let response: IdbVideoStreamResponse;
      try {
        response = decodeIdbVideoStreamResponse(message);
      } catch (error) {
        fail(error);
        stream.cancel();
        finish('protocol-error');
        return;
      }
      if (response.kind !== 'payload' || response.payload.kind !== 'data') return;
      if (!framesWanted) {
        droppedFrames += 1;
        return;
      }
      seq += 1;
      deliveredFrames += 1;
      const frame: SimulatorScreenFrame = Object.freeze({
        streamId,
        udid: session.udid,
        seq,
        receivedAtMs: Date.now(),
        format,
        data: response.payload.data,
      });
      notify(options.onFrame, frame);
    });
    stream.onEnd(() => finish('ended'));
    stream.onError((error) => {
      fail(error);
      finish('failed');
    });

    stream.write(
      encodeIdbVideoStreamRequest({
        kind: 'start',
        start: {
          format,
          fps: options.fps,
          compressionQuality: options.compressionQuality,
          scaleFactor: options.scaleFactor,
          avgBitrate: options.avgBitrate,
          keyFrameRate: options.keyFrameRate,
        },
      }),
    );

    const stopStream = async (): Promise<void> => {
      if (!active) return;
      requestingStop = true;
      try {
        stream.write(encodeIdbVideoStreamRequest({ kind: 'stop', stop: {} }));
      } catch {
        // A stream that already closed has nothing left to stop; it settles below.
      }
      stream.end();
      const outcome = await settleWithin(() => ended.promise, STOP_GRACE_MS);
      if (outcome.kind === 'deadline') stream.cancel();
      finish('stopped');
    };

    const handle: SimulatorScreenStreamHandle = Object.freeze({
      streamId,
      udid: session.udid,
      format,
      setFramesWanted: (wanted: boolean) => {
        framesWanted = wanted;
      },
      stats: () =>
        Object.freeze({
          deliveredFrames,
          droppedFrames,
          active,
        }),
      stop: () => {
        stopping ??= stopStream();
        return stopping;
      },
    });
    this.streams.set(streamId, {
      stop: handle.stop,
    });
    return handle;
  }

  /** Stops every live stream; one failing stop never blocks the rest. */
  async stopAll(): Promise<void> {
    const active = [...this.streams.values()];
    await Promise.all(
      active.map(async (entry) => {
        await entry.stop().catch(ignoreError);
      }),
    );
  }

  /** The number of streams that have not stopped yet. */
  activeStreamCount(): number {
    return this.streams.size;
  }
}

/** Creates one screen-stream controller for a process. */
export function createSimulatorScreenStreamController(): SimulatorScreenStreamController {
  return new SimulatorScreenStreamController();
}

function toError(error: unknown): Error {
  if (error instanceof Error) return error;
  return new Error(typeof error === 'string' ? error : 'The screen stream failed.');
}

function notify<T>(listener: ((value: T) => void) | undefined, value: T): void {
  if (listener === undefined) return;
  try {
    listener(value);
  } catch {
    // A consumer failure must not stop the stream it reads.
  }
}

function ignoreError(): void {
  return undefined;
}
