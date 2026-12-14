import { Buffer } from 'node:buffer';

import { afterEach, describe, expect, it } from 'vitest';

import {
  AppError,
  createRequestCanceledError,
  isRequestCanceledError,
} from '@agent-device/kernel/errors';

import type { IdbCompanionSession } from './companion-manager.ts';
import { GRPC_STATUS, type GrpcHttp2Client } from './grpc-http2.ts';
import { IDB_METHODS, encodeIdbRecordResponse, type IdbRecordResponse } from './idb-proto.ts';
import {
  connectMockIdbSession,
  delay,
  expectAppErrorRejection,
  startMockIdbServer,
  waitForCondition,
  type MockIdbServerHandle,
  type MockIdbServerOptions,
} from './mock-idb-server.fixtures.ts';
import { startIdbScreenRecording } from './recording.ts';

type RecordingHarness = Readonly<{
  server: MockIdbServerHandle;
  session: IdbCompanionSession;
}>;

const servers: MockIdbServerHandle[] = [];
const sessions: IdbCompanionSession[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) session.client.destroy();
  await Promise.all(servers.splice(0).map(async (server) => await server.close()));
});

async function setup(options: MockIdbServerOptions = {}): Promise<RecordingHarness> {
  const server = await startMockIdbServer(options);
  servers.push(server);
  const session = await connectMockIdbSession(server);
  sessions.push(session);
  return { server, session };
}

type FakeRecording = Readonly<{
  session: IdbCompanionSession;
  emitMessage: (response: IdbRecordResponse) => void;
  emitError: (error: unknown) => void;
  writeCount: () => number;
}>;

/** A recording session whose bidi stream this test drives frame by frame. */
function createFakeRecording(): FakeRecording {
  const messageListeners: Array<(message: Buffer) => void> = [];
  let errorListener: ((error: unknown) => void) | undefined;
  let writes = 0;
  const stream = {
    write: () => {
      writes += 1;
      return true;
    },
    end: () => undefined,
    cancel: () => undefined,
    onMessage: (listener: (message: Buffer) => void) => {
      messageListeners.push(listener);
    },
    onEnd: () => undefined,
    onError: (listener: (error: unknown) => void) => {
      errorListener = listener;
    },
  };
  const session = {
    key: 'FAKE-UDID',
    udid: 'FAKE-UDID',
    endpoint: { kind: 'tcp', host: '127.0.0.1', port: 1 },
    client: { bidiStream: () => stream } as unknown as GrpcHttp2Client,
    info: {},
    binaryPath: '/mock/idb_companion',
  } as IdbCompanionSession;
  return {
    session,
    emitMessage: (response) => {
      const bytes = encodeIdbRecordResponse(response);
      for (const listener of messageListeners) listener(bytes);
    },
    emitError: (error) => errorListener?.(error),
    writeCount: () => writes,
  };
}

describe('startIdbScreenRecording', () => {
  it('sends Start with the requested capture shape and Stop before it resolves', async () => {
    const { server, session } = await setup({ recordDelayMs: 40 });
    const outputPath = '/tmp/mock-recording.mp4';

    const handle = await startIdbScreenRecording(session, outputPath, {
      fps: 30,
      scaleFactor: 2,
      keyFrameRate: 60,
      audio: true,
    });

    expect(handle.udid).toBe(session.udid);
    expect(handle.outputPath).toBe(outputPath);
    await waitForCondition(() => server.recordedRecordStarts.length === 1, {
      label: 'the record Start request',
    });
    expect(server.recordedRecordStarts[0]).toMatchObject({
      filePath: outputPath,
      fps: 30,
      scaleFactor: 2,
      keyFrameRate: 60,
      audio: true,
    });

    const stopStartedAt = Date.now();
    await handle.stop();

    expect(Date.now() - stopStartedAt).toBeGreaterThanOrEqual(25);
    expect(server.recordedRecordStops).toBe(1);
    await expect(handle.finished).resolves.toBeUndefined();

    await handle.stop();
    expect(server.recordedRecordStops).toBe(1);
  });

  it('names the default 30 fps when the caller gives no encode option', async () => {
    const { server, session } = await setup();

    const handle = await startIdbScreenRecording(session, '/tmp/default-fps-recording.mp4');
    await handle.stop();

    expect(server.recordedRecordStarts[0]).toMatchObject({
      filePath: '/tmp/default-fps-recording.mp4',
      fps: 30,
    });
  });

  it('leaves fps unset when the caller names another encode option', async () => {
    const { server, session } = await setup();

    const handle = await startIdbScreenRecording(session, '/tmp/scaled-recording.mp4', {
      scaleFactor: 2,
    });
    await handle.stop();

    expect(server.recordedRecordStarts[0]).toMatchObject({ scaleFactor: 2 });
    expect(server.recordedRecordStarts[0]?.fps).toBeUndefined();
  });

  it('records over a Unix domain socket', async () => {
    const { server, session } = await setup({ transport: 'uds' });

    const handle = await startIdbScreenRecording(session, '/tmp/uds-recording.mp4', {
      fps: 24,
    });
    await handle.stop();

    expect(server.recordedRecordStarts[0]).toMatchObject({
      filePath: '/tmp/uds-recording.mp4',
      fps: 24,
    });
    expect(server.recordedRecordStops).toBe(1);
  });

  it('aborts a recording and settles finished with a cancellation', async () => {
    const { session } = await setup();

    const handle = await startIdbScreenRecording(session, '/tmp/abort-recording.mp4');
    handle.abort();

    const error = await expectAppErrorRejection(handle.finished);

    expect(isRequestCanceledError(error)).toBe(true);
  });

  it('keeps the recording alive when the start signal aborts after it resolved', async () => {
    const { server, session } = await setup({ recordDelayMs: 10 });
    const controller = new AbortController();

    const handle = await startIdbScreenRecording(session, '/tmp/signal-recording.mp4', {
      signal: controller.signal,
    });
    controller.abort(createRequestCanceledError());
    await delay(20);

    await expect(handle.stop()).resolves.toBeUndefined();
    expect(server.recordedRecordStops).toBe(1);
  });

  it('rejects the start directly when the companion refuses Start at once', async () => {
    const { server, session } = await setup({
      failMethod: IDB_METHODS.record,
      failStatus: GRPC_STATUS.UNIMPLEMENTED,
      failMessage: 'record unimplemented',
      failAfterMessages: 0,
    });

    const error = await expectAppErrorRejection(
      startIdbScreenRecording(session, '/tmp/refused-recording.mp4'),
    );

    expect(error).toBeInstanceOf(AppError);
    expect(error.details).toMatchObject({
      reason: 'idb_grpc_error',
      grpcStatus: GRPC_STATUS.UNIMPLEMENTED,
    });
    expect(server.recordedRecordStops).toBe(0);
  });

  it('decodes and drains every RecordResponse frame the companion sends', async () => {
    const fake = createFakeRecording();

    const handle = await startIdbScreenRecording(fake.session, '/tmp/fake-recording.mp4');
    expect(handle.applied).toBeUndefined();
    expect(handle.audio).toBeUndefined();

    fake.emitMessage({ kind: 'applied', applied: { fps: 60, audio: true } });
    fake.emitMessage({ kind: 'logOutput', logOutput: Buffer.from('recording') });
    fake.emitMessage({
      kind: 'audio',
      audio: { offset: 1.5, frames: 480, sampleRate: 48_000 },
    });

    expect(handle.applied).toMatchObject({ fps: 60, audio: true });
    expect(handle.audio).toMatchObject({ sampleRate: 48_000 });
  });

  it('fails finished and stop when the recording fails after it started', async () => {
    const fake = createFakeRecording();
    const handle = await startIdbScreenRecording(fake.session, '/tmp/fake-error.mp4');
    const failure = new AppError('COMMAND_FAILED', 'record failed', {
      reason: 'idb_grpc_error',
      dispatched: 'unknown',
      grpcStatus: GRPC_STATUS.INTERNAL,
      grpcMessage: 'record failed',
    });

    fake.emitError(failure);

    await expect(handle.finished).rejects.toBe(failure);
    await expect(handle.stop()).rejects.toBe(failure);
    expect(fake.writeCount()).toBe(1);
  });
});
