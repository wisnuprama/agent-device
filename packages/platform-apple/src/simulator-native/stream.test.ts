import { Buffer } from 'node:buffer';

import { afterEach, describe, expect, it } from 'vitest';

import type { IdbCompanionSession } from './companion-manager.ts';
import { IDB_VIDEO_FORMATS } from './idb-proto.ts';
import {
  connectMockIdbSession,
  startMockIdbServer,
  waitForCondition,
  type MockIdbServerHandle,
  type MockIdbServerOptions,
} from './mock-idb-server.fixtures.ts';
import {
  createSimulatorScreenStreamController,
  type SimulatorScreenFrame,
  type SimulatorScreenStreamController,
} from './stream.ts';

type StreamHarness = Readonly<{
  server: MockIdbServerHandle;
  session: IdbCompanionSession;
  controller: SimulatorScreenStreamController;
}>;

const servers: MockIdbServerHandle[] = [];
const sessions: IdbCompanionSession[] = [];
const controllers: SimulatorScreenStreamController[] = [];

afterEach(async () => {
  for (const controller of controllers.splice(0)) await controller.stopAll();
  for (const session of sessions.splice(0)) session.client.destroy();
  await Promise.all(servers.splice(0).map(async (server) => await server.close()));
});

async function setup(options: MockIdbServerOptions = {}): Promise<StreamHarness> {
  const server = await startMockIdbServer(options);
  servers.push(server);
  const session = await connectMockIdbSession(server);
  sessions.push(session);
  const controller = createSimulatorScreenStreamController();
  controllers.push(controller);
  return { server, session, controller };
}

describe('SimulatorScreenStreamController', () => {
  it('delivers sequential H264 frames with monotonic sequence numbers', async () => {
    const frames = [Buffer.from('h264-1'), Buffer.from('h264-2'), Buffer.from('h264-3')];
    const { server, session, controller } = await setup({
      videoFrames: frames,
      videoFrameDelayMs: 1,
    });
    const received: SimulatorScreenFrame[] = [];

    const handle = controller.start(session, {
      format: IDB_VIDEO_FORMATS.H264,
      fps: 30,
      scaleFactor: 2,
      onFrame: (frame) => received.push(frame),
    });
    await waitForCondition(() => received.length === 3, { label: 'three H264 frames' });

    expect(received.map((frame) => frame.seq)).toEqual([1, 2, 3]);
    expect(received.map((frame) => frame.format)).toEqual([
      IDB_VIDEO_FORMATS.H264,
      IDB_VIDEO_FORMATS.H264,
      IDB_VIDEO_FORMATS.H264,
    ]);
    expect(received.map((frame) => frame.data.toString())).toEqual(['h264-1', 'h264-2', 'h264-3']);
    expect(received.every((frame) => frame.streamId === handle.streamId)).toBe(true);
    expect(handle.stats()).toEqual({ deliveredFrames: 3, droppedFrames: 0, active: true });
    expect(server.recordedVideoStarts).toEqual([
      { format: IDB_VIDEO_FORMATS.H264, fps: 30, scaleFactor: 2 },
    ]);

    await handle.stop();
    await handle.stop();

    expect(server.recordedVideoStops).toBe(1);
    expect(handle.stats().active).toBe(false);
    expect(controller.activeStreamCount()).toBe(0);
  });

  it('delivers MJPEG frames over a Unix domain socket', async () => {
    const frames = [Buffer.from('mjpeg-1'), Buffer.from('mjpeg-2')];
    const { server, session, controller } = await setup({
      transport: 'uds',
      videoFrames: frames,
      videoFrameDelayMs: 1,
    });
    const received: SimulatorScreenFrame[] = [];

    const handle = controller.start(session, {
      format: IDB_VIDEO_FORMATS.MJPEG,
      onFrame: (frame) => received.push(frame),
    });
    await waitForCondition(() => received.length === 2, { label: 'two MJPEG frames' });

    expect(handle.format).toBe(IDB_VIDEO_FORMATS.MJPEG);
    expect(received.map((frame) => frame.format)).toEqual([
      IDB_VIDEO_FORMATS.MJPEG,
      IDB_VIDEO_FORMATS.MJPEG,
    ]);
    expect(received.map((frame) => frame.data.toString())).toEqual(['mjpeg-1', 'mjpeg-2']);
    expect(handle.stats().deliveredFrames).toBe(2);
    expect(server.recordedVideoStarts[0]?.format).toBe(IDB_VIDEO_FORMATS.MJPEG);

    await handle.stop();
    expect(server.recordedVideoStops).toBe(1);
  });

  it('drops frames while paused and resumes delivery', async () => {
    const frames = Array.from({ length: 12 }, (_, index) => Buffer.from(`frame-${index}`));
    const { session, controller } = await setup({ videoFrames: frames, videoFrameDelayMs: 15 });
    const received: SimulatorScreenFrame[] = [];

    const handle = controller.start(session, { onFrame: (frame) => received.push(frame) });
    await waitForCondition(() => received.length === 1, { label: 'the first frame' });

    handle.setFramesWanted(false);
    const droppedAtPause = handle.stats().droppedFrames;
    await waitForCondition(() => handle.stats().droppedFrames >= droppedAtPause + 2, {
      label: 'two dropped frames',
    });

    expect(received).toHaveLength(1);
    expect(handle.stats().deliveredFrames).toBe(1);

    handle.setFramesWanted(true);
    await waitForCondition(
      () => handle.stats().deliveredFrames + handle.stats().droppedFrames >= frames.length,
      { label: 'every queued frame accounted for', timeoutMs: 8_000 },
    );

    expect(handle.stats().deliveredFrames).toBeGreaterThan(1);
    expect(handle.stats().droppedFrames).toBeGreaterThan(0);
    await handle.stop();
  });

  it('stops every live stream cleanly', async () => {
    const { server, session, controller } = await setup({ transport: 'tcp' });

    const first = controller.start(session);
    const second = controller.start(session, { format: IDB_VIDEO_FORMATS.MJPEG });
    expect(controller.activeStreamCount()).toBe(2);

    await controller.stopAll();

    expect(controller.activeStreamCount()).toBe(0);
    expect(first.stats().active).toBe(false);
    expect(second.stats().active).toBe(false);
    expect(server.recordedVideoStops).toBe(2);
  });

  it('keeps the live stream running when the start signal aborts after it started', async () => {
    const frames = Array.from({ length: 8 }, (_, index) => Buffer.from(`frame-${index}`));
    const { server, session, controller } = await setup({
      videoFrames: frames,
      videoFrameDelayMs: 20,
    });
    const controllerAbort = new AbortController();
    const received: SimulatorScreenFrame[] = [];

    const handle = controller.start(session, {
      signal: controllerAbort.signal,
      onFrame: (frame) => received.push(frame),
    });
    await waitForCondition(() => received.length === 1, { label: 'the first frame' });

    controllerAbort.abort();

    await waitForCondition(() => received.length >= 3, { label: 'frames after the abort' });
    expect(handle.stats().active).toBe(true);
    expect(controller.activeStreamCount()).toBe(1);

    await handle.stop();
    expect(server.recordedVideoStops).toBe(1);
  });

  it('refuses to start from an already aborted signal', async () => {
    const { session, controller } = await setup();
    const aborted = new AbortController();
    aborted.abort();

    expect(() => controller.start(session, { signal: aborted.signal })).toThrow();
    expect(controller.activeStreamCount()).toBe(0);
  });
});
