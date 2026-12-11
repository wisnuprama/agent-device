import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  createServer as createHttp2Server,
  type Http2Server,
  type IncomingHttpHeaders,
  type ServerHttp2Session,
  type ServerHttp2Stream,
} from 'node:http2';
// oxlint-disable-next-line no-restricted-imports -- A real Unix-domain socket must sit under the host tmpdir, which is what this fixture verifies.
import os from 'node:os';
import path from 'node:path';

import { AppError } from '@agent-device/kernel/errors';

import { idbCompanionSessionKey, type IdbCompanionSession } from './companion-manager.ts';
import {
  createGrpcHttp2Client,
  encodeGrpcMessage,
  GrpcFrameDecoder,
  GRPC_STATUS,
  type GrpcEndpoint,
  type GrpcStatusCode,
} from './grpc-http2.ts';
import {
  IDB_HID_ORIENTATIONS,
  IDB_LOCK_SCREEN_ACTIONS,
  IDB_METHODS,
  IDB_ORIENTATIONS,
  IDB_POSTURE_CONFIRMATIONS,
  IDB_SCREENSHOT_FORMATS,
  decodeIdbConnectResponse,
  decodeIdbHidEvent,
  decodeIdbLockScreenRequest,
  decodeIdbRecordRequest,
  decodeIdbScreenshotRequest,
  decodeIdbSetHingeAngleRequest,
  decodeIdbSetOrientationRequest,
  decodeIdbTargetDescriptionRequest,
  decodeIdbVideoStreamRequest,
  encodeIdbConnectRequest,
  encodeIdbConnectResponse,
  encodeIdbGetOrientationResponse,
  encodeIdbHidResponse,
  encodeIdbHingeAngleResponse,
  encodeIdbLockScreenResponse,
  encodeIdbScreenshotResponse,
  encodeIdbSetHingeAngleResponse,
  encodeIdbSetOrientationResponse,
  encodeIdbTargetDescriptionResponse,
  encodeIdbVideoStreamResponse,
  type IdbCompanionInfo,
  type IdbHidEvent,
  type IdbLockScreenRequest,
  type IdbOrientation,
  type IdbRecordStart,
  type IdbScreenshotRequest,
  type IdbSetHingeAngleRequest,
  type IdbSetOrientationRequest,
  type IdbTargetDescription,
  type IdbTargetDescriptionRequest,
  type IdbVideoStreamStart,
} from './idb-proto.ts';

/** The UDID the mock companion reports when the caller names none. */
const DEFAULT_UDID = 'MOCK-IDB-UDID';

/** The smallest valid PNG header, so a screenshot assertion compares real bytes. */
const DEFAULT_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const GRPC_RESPONSE_HEADERS = { ':status': 200, 'content-type': 'application/grpc' } as const;

/** How a mock companion exposes its gRPC endpoint. */
export type MockIdbServerTransport = 'tcp' | 'uds';

/**
 * The `grpc_bind_addresses` a TCP mock companion reports in its ready line. The default is the
 * loopback list a safe companion reports; `null` omits the field, as Homebrew idb_companion 1.1.8
 * does, and any other list is reproduced verbatim.
 */
export type MockIdbBindAddresses = readonly string[] | null;

/** The bind list a compliant TCP mock companion reports. */
export const MOCK_LOOPBACK_BIND_ADDRESSES: readonly string[] = Object.freeze(['127.0.0.1']);

/**
 * Builds the ready line one mock companion writes on startup. A TCP endpoint carries
 * `grpc_bind_addresses` unless the caller passes `null`, so a regression test can reproduce a
 * Homebrew v1.1.8 companion that omits it.
 */
export function mockCompanionReadyLine(
  endpoint: GrpcEndpoint,
  grpcBindAddresses: MockIdbBindAddresses = MOCK_LOOPBACK_BIND_ADDRESSES,
): string {
  if (endpoint.kind === 'uds') {
    return JSON.stringify({ grpc_path: endpoint.socketPath });
  }
  return JSON.stringify({
    grpc_port: endpoint.port,
    ...(grpcBindAddresses === null ? {} : { grpc_bind_addresses: grpcBindAddresses }),
  });
}

/** One RPC the mock received: its path, the request headers, and the raw request messages. */
export type MockIdbRpcCall = {
  method: string;
  headers: IncomingHttpHeaders;
  messages: Buffer[];
};

/** Everything the mock companion answers, plus the failures it can inject. */
export type MockIdbServerOptions = Readonly<{
  /** Where the server listens; TCP is `127.0.0.1:0`, UDS is a fresh socket under `os.tmpdir()`. */
  transport?: MockIdbServerTransport;
  /** The `CompanionInfo` the `connect` RPC answers; merged over a working default. */
  companionInfo?: IdbCompanionInfo;
  /** The `TargetDescription` the `describe` RPC answers; merged over a working default. */
  describe?: IdbTargetDescription;
  /** The raw image bytes the `screenshot` RPC answers for every format. */
  screenshotPng?: Buffer;
  /** The `screenScale` the `screenshot` RPC reports. */
  screenScale?: number;
  /** The orientation the `get_orientation` RPC reports. */
  orientation?: IdbOrientation;
  /** The angle the `hinge_angle` RPC reports. */
  hingeAngle?: number;
  /** The lock state the `lock_screen` RPC reports for its `STATE` action. */
  lockScreenState?: boolean;
  /** Frames the `video_stream` RPC emits, one response message each, after `Start`. */
  videoFrames?: readonly Buffer[];
  /** The gap between two emitted `video_stream` frames. */
  videoFrameDelayMs?: number;
  /** Emits this many `video_stream` frames, then fails the stream mid-flight. */
  failVideoAfterFrames?: number;
  /** How long the `record` RPC keeps the stream open after `Stop` before it ends. */
  recordDelayMs?: number;
  /** The method path that fails: a named method gets an injected gRPC error. */
  failMethod?: string;
  /** The gRPC status code the injected failure carries; `INTERNAL` by default. */
  failStatus?: GrpcStatusCode;
  /** The gRPC message the injected failure carries. */
  failMessage?: string;
  /** Fails after this many request messages; `0` answers trailers-only at once. */
  failAfterMessages?: number;
  /** The `grpc_bind_addresses` a TCP ready line reports; `null` omits the field. */
  grpcBindAddresses?: MockIdbBindAddresses;
}>;

/** One running mock companion and every call it recorded. */
export type MockIdbServerHandle = Readonly<{
  endpoint: GrpcEndpoint;
  transport: MockIdbServerTransport;
  socketPath: string | undefined;
  /** Every RPC the server received, in arrival order. */
  recordedCalls: MockIdbRpcCall[];
  /** Every `HIDEvent` the `hid` RPC decoded. */
  recordedHidEvents: IdbHidEvent[];
  /** Every `VideoStreamRequest.Start` the `video_stream` RPC decoded. */
  recordedVideoStarts: IdbVideoStreamStart[];
  /** How many `VideoStreamRequest.Stop` messages the server received. */
  readonly recordedVideoStops: number;
  /** Every `RecordRequest.Start` the `record` RPC decoded. */
  recordedRecordStarts: IdbRecordStart[];
  /** How many `RecordRequest.Stop` messages the server received. */
  readonly recordedRecordStops: number;
  /** Every `ScreenshotRequest` the `screenshot` RPC decoded. */
  recordedScreenshots: IdbScreenshotRequest[];
  /** Every `TargetDescriptionRequest` the `describe` RPC decoded. */
  recordedDescriptions: IdbTargetDescriptionRequest[];
  /** Every `LockScreenRequest` the `lock_screen` RPC decoded. */
  recordedLockScreenActions: IdbLockScreenRequest[];
  /** Every `SetOrientationRequest` the `set_orientation` RPC decoded. */
  recordedSetOrientations: IdbSetOrientationRequest[];
  /** Every `SetHingeAngleRequest` the `set_hinge_angle` RPC decoded. */
  recordedSetHingeAngles: IdbSetHingeAngleRequest[];
  /** Stops the server, every session and stream it owns, and removes its socket file. */
  close: () => Promise<void>;
  /** The ready line a TCP/UDS companion writes, including its default loopback bind list. */
  companionReadyLine: string;
}>;

type StreamResponder = Readonly<{
  start: () => void;
  write: (messages: readonly Buffer[]) => void;
  end: (status?: number, message?: string) => void;
  isEnded: () => boolean;
}>;

/**
 * Starts a real `node:http2` gRPC `idb_companion` mock. It decodes the same 5-byte gRPC frames and
 * `idb.proto` messages the production transport uses, records every request, and answers from the
 * configured capabilities. `close` settles every open session and removes the UDS socket file.
 */
export async function startMockIdbServer(
  options: MockIdbServerOptions = {},
): Promise<MockIdbServerHandle> {
  const transport = options.transport ?? 'tcp';
  const companionInfo: IdbCompanionInfo = Object.freeze({
    udid: DEFAULT_UDID,
    isLocal: true,
    hidText: true,
    screenshotAppContext: true,
    ...options.companionInfo,
  });
  const describe: IdbTargetDescription = Object.freeze({
    udid: DEFAULT_UDID,
    name: 'iPhone 16',
    state: 'Booted',
    targetType: 'simulator',
    osVersion: '18.0',
    architecture: 'arm64',
    screenDimensions: {
      width: 1179,
      height: 2556,
      density: 3,
      widthPoints: 393,
      heightPoints: 852,
    },
    ...options.describe,
  });
  const screenshotPng = options.screenshotPng ?? DEFAULT_PNG;
  const screenScale = options.screenScale ?? 3;
  const orientation = options.orientation ?? IDB_ORIENTATIONS.PORTRAIT;
  const hingeAngle = options.hingeAngle ?? 45.5;
  const lockScreenState = options.lockScreenState ?? false;
  const videoFrames = options.videoFrames ?? [];
  const videoFrameDelayMs = options.videoFrameDelayMs ?? 5;
  const recordDelayMs = options.recordDelayMs ?? 0;
  const failAfterMessages = options.failAfterMessages ?? 0;
  const failStatus = options.failStatus ?? GRPC_STATUS.INTERNAL;
  const failMessage = options.failMessage ?? 'mock idb_companion injected failure';

  const recordedCalls: MockIdbRpcCall[] = [];
  const recordedHidEvents: IdbHidEvent[] = [];
  const recordedVideoStarts: IdbVideoStreamStart[] = [];
  const recordedRecordStarts: IdbRecordStart[] = [];
  const recordedScreenshots: IdbScreenshotRequest[] = [];
  const recordedDescriptions: IdbTargetDescriptionRequest[] = [];
  const recordedLockScreenActions: IdbLockScreenRequest[] = [];
  const recordedSetOrientations: IdbSetOrientationRequest[] = [];
  const recordedSetHingeAngles: IdbSetHingeAngleRequest[] = [];
  const stops = { video: 0, record: 0 };

  const sessions = new Set<ServerHttp2Session>();
  const streams = new Set<ServerHttp2Stream>();
  const timers = new Set<NodeJS.Timeout>();
  let closed = false;

  const server = createHttp2Server();
  server.on('session', (session) => {
    sessions.add(session);
    session.on('error', ignoreError);
    session.on('close', () => sessions.delete(session));
  });
  server.on('error', ignoreError);
  server.on('stream', (stream, headers) => {
    streams.add(stream);
    stream.on('error', ignoreError);
    stream.on('close', () => streams.delete(stream));
    handleStream(stream, headers);
  });

  function handleStream(stream: ServerHttp2Stream, headers: IncomingHttpHeaders): void {
    const method = typeof headers[':path'] === 'string' ? headers[':path'] : '';
    const call: MockIdbRpcCall = { method, headers, messages: [] };
    recordedCalls.push(call);
    const responder = createStreamResponder(stream);
    const decoder = new GrpcFrameDecoder();
    let videoTimer: NodeJS.Timeout | undefined;
    let videoIndex = 0;
    let videoRunning = false;
    let recordTimer: NodeJS.Timeout | undefined;

    const clearTimer = (timer: NodeJS.Timeout | undefined): void => {
      if (timer === undefined) return;
      clearTimeout(timer);
      timers.delete(timer);
    };

    const stopVideo = (): void => {
      videoRunning = false;
      clearTimer(videoTimer);
      videoTimer = undefined;
    };

    const failNow = (): void => {
      if (responder.isEnded()) return;
      stopVideo();
      responder.end(failStatus, failMessage);
    };

    const scheduleVideoFrame = (): void => {
      if (!videoRunning || videoIndex >= videoFrames.length) return;
      const delay = videoIndex === 0 ? 0 : videoFrameDelayMs;
      videoTimer = setTimeout(() => {
        clearTimer(videoTimer);
        videoTimer = undefined;
        if (!videoRunning || responder.isEnded()) return;
        const frame = videoFrames[videoIndex];
        videoIndex += 1;
        if (frame === undefined) return;
        responder.write([
          encodeIdbVideoStreamResponse({
            kind: 'payload',
            payload: { kind: 'data', data: frame },
          }),
        ]);
        if (
          options.failVideoAfterFrames !== undefined &&
          videoIndex >= options.failVideoAfterFrames
        ) {
          failNow();
          return;
        }
        scheduleVideoFrame();
      }, delay);
      timers.add(videoTimer);
    };

    const beginVideo = (): void => {
      if (videoRunning || responder.isEnded()) return;
      videoRunning = true;
      responder.start();
      scheduleVideoFrame();
    };

    const handleRecordStop = (): void => {
      stops.record += 1;
      if (recordTimer !== undefined || responder.isEnded()) return;
      recordTimer = setTimeout(
        () => {
          clearTimer(recordTimer);
          recordTimer = undefined;
          responder.end(GRPC_STATUS.OK);
        },
        Math.max(0, recordDelayMs),
      );
      timers.add(recordTimer);
    };

    const handleMessage = (message: Buffer): void => {
      call.messages.push(message);
      if (method === IDB_METHODS.hid) {
        try {
          recordedHidEvents.push(decodeIdbHidEvent(message));
        } catch {
          // Keep the raw message; the failure below still answers the caller.
        }
      } else if (method === IDB_METHODS.videoStream) {
        const request = decodeIdbVideoStreamRequest(message);
        if (request.kind === 'start') {
          recordedVideoStarts.push(request.start);
          beginVideo();
        } else {
          stops.video += 1;
          stopVideo();
          responder.end(GRPC_STATUS.OK);
        }
      } else if (method === IDB_METHODS.record) {
        const request = decodeIdbRecordRequest(message);
        if (request.kind === 'start') {
          recordedRecordStarts.push(request.start);
          responder.start();
        } else {
          handleRecordStop();
        }
      }
      if (
        options.failMethod === method &&
        failAfterMessages > 0 &&
        call.messages.length >= failAfterMessages &&
        !responder.isEnded()
      ) {
        failNow();
      }
    };

    const handleEnd = (): void => {
      if (responder.isEnded()) return;
      switch (method) {
        case IDB_METHODS.videoStream:
        case IDB_METHODS.record:
          stopVideo();
          if (recordTimer === undefined) responder.end(GRPC_STATUS.OK);
          return;
        case IDB_METHODS.connect:
          responder.write([encodeIdbConnectResponse({ companion: companionInfo })]);
          break;
        case IDB_METHODS.describe: {
          const request =
            call.messages[0] === undefined
              ? {}
              : decodeIdbTargetDescriptionRequest(call.messages[0]);
          recordedDescriptions.push(request);
          responder.write([
            encodeIdbTargetDescriptionResponse({
              targetDescription: describe,
              companion: companionInfo,
            }),
          ]);
          break;
        }
        case IDB_METHODS.screenshot: {
          const request =
            call.messages[0] === undefined ? {} : decodeIdbScreenshotRequest(call.messages[0]);
          recordedScreenshots.push(request);
          responder.write([
            encodeIdbScreenshotResponse({
              imageData: screenshotPng,
              imageFormat: request.format === IDB_SCREENSHOT_FORMATS.JPEG ? 'jpeg' : 'png',
              screenScale,
            }),
          ]);
          break;
        }
        case IDB_METHODS.lockScreen: {
          const request =
            call.messages[0] === undefined
              ? { action: IDB_LOCK_SCREEN_ACTIONS.STATE }
              : decodeIdbLockScreenRequest(call.messages[0]);
          recordedLockScreenActions.push(request);
          const action = request.action ?? IDB_LOCK_SCREEN_ACTIONS.STATE;
          const locked =
            action === IDB_LOCK_SCREEN_ACTIONS.LOCK
              ? true
              : action === IDB_LOCK_SCREEN_ACTIONS.UNLOCK
                ? false
                : lockScreenState;
          responder.write([encodeIdbLockScreenResponse({ locked })]);
          break;
        }
        case IDB_METHODS.setOrientation: {
          const request =
            call.messages[0] === undefined
              ? { orientation: IDB_HID_ORIENTATIONS.PORTRAIT }
              : decodeIdbSetOrientationRequest(call.messages[0]);
          recordedSetOrientations.push(request);
          responder.write([
            encodeIdbSetOrientationResponse({
              confirmation: IDB_POSTURE_CONFIRMATIONS.APPLIED,
            }),
          ]);
          break;
        }
        case IDB_METHODS.getOrientation:
          responder.write([encodeIdbGetOrientationResponse({ orientation })]);
          break;
        case IDB_METHODS.hingeAngle:
          responder.write([encodeIdbHingeAngleResponse({ angle: hingeAngle })]);
          break;
        case IDB_METHODS.setHingeAngle: {
          const request =
            call.messages[0] === undefined
              ? { angle: 0 }
              : decodeIdbSetHingeAngleRequest(call.messages[0]);
          recordedSetHingeAngles.push(request);
          responder.write([
            encodeIdbSetHingeAngleResponse({
              confirmation: IDB_POSTURE_CONFIRMATIONS.APPLIED,
            }),
          ]);
          break;
        }
        case IDB_METHODS.hid:
          responder.write([encodeIdbHidResponse({})]);
          break;
        case IDB_METHODS.focus:
          break;
        default:
          break;
      }
      responder.end(GRPC_STATUS.OK);
    };

    stream.on('data', (chunk: Buffer | string) => {
      try {
        decoder.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'), handleMessage);
      } catch {
        failNow();
      }
    });
    stream.on('end', handleEnd);
    stream.on('close', () => {
      stopVideo();
      clearTimer(recordTimer);
      recordTimer = undefined;
    });

    if (options.failMethod === method && failAfterMessages === 0) {
      failNow();
      stream.resume();
    }
  }

  let endpoint: GrpcEndpoint;
  let socketPath: string | undefined;
  if (transport === 'tcp') {
    await listenOnTcp(server);
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('The mock idb_companion did not report a TCP address');
    }
    endpoint = Object.freeze({ kind: 'tcp', host: '127.0.0.1', port: address.port });
    socketPath = undefined;
  } else {
    socketPath = path.join(os.tmpdir(), `agent-device-idb-mock-${randomUUID()}.sock`);
    await listenOnSocket(server, socketPath);
    endpoint = Object.freeze({ kind: 'uds', socketPath });
  }

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    for (const stream of streams) {
      try {
        stream.close();
      } catch {
        // A stream that already ended needs no close.
      }
    }
    for (const session of sessions) {
      try {
        session.destroy();
      } catch {
        // A session that already closed needs no destroy.
      }
    }
    await closeServer(server);
    if (socketPath !== undefined) await rm(socketPath, { force: true });
  };

  return Object.freeze({
    endpoint,
    transport,
    socketPath,
    companionReadyLine: mockCompanionReadyLine(
      endpoint,
      options.grpcBindAddresses === undefined
        ? MOCK_LOOPBACK_BIND_ADDRESSES
        : options.grpcBindAddresses,
    ),
    recordedCalls,
    recordedHidEvents,
    recordedVideoStarts,
    recordedRecordStarts,
    recordedScreenshots,
    recordedDescriptions,
    recordedLockScreenActions,
    recordedSetOrientations,
    recordedSetHingeAngles,
    get recordedVideoStops() {
      return stops.video;
    },
    get recordedRecordStops() {
      return stops.record;
    },
    close,
  });
}

/** Options for {@link connectMockIdbSession}. */
export type MockIdbSessionOptions = Readonly<{
  udid?: string;
  simulatorSetPath?: string;
  binaryPath?: string;
}>;

/**
 * Connects one real `GrpcHttp2Client` to a mock server and returns the live session exactly as the
 * companion manager would, so a client or stream test needs no process spawn.
 */
export async function connectMockIdbSession(
  server: MockIdbServerHandle,
  options: MockIdbSessionOptions = {},
): Promise<IdbCompanionSession> {
  const client = createGrpcHttp2Client(server.endpoint);
  try {
    const response = await client.unary(
      IDB_METHODS.connect,
      encodeIdbConnectRequest({ metadata: {} }),
      { timeoutMs: 2_000 },
    );
    const info = decodeIdbConnectResponse(response).companion ?? Object.freeze({});
    const udid = options.udid ?? DEFAULT_UDID;
    const simulatorSetPath = options.simulatorSetPath;
    return Object.freeze({
      key: idbCompanionSessionKey(udid, simulatorSetPath),
      udid,
      simulatorSetPath,
      endpoint: server.endpoint,
      client,
      info,
      binaryPath: options.binaryPath ?? '/mock/idb_companion',
    });
  } catch (error) {
    client.destroy();
    throw error;
  }
}

/** Reads one rejection and insists it is a typed {@link AppError}. */
export async function expectAppErrorRejection(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error('Expected the promise to reject');
}

/** Resolves after `ms`, so a test can observe an interval the mock produced. */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** Waits until `predicate` is true, or fails with `label` after `timeoutMs`. */
export async function waitForCondition(
  predicate: () => boolean,
  options: Readonly<{ timeoutMs?: number; intervalMs?: number; label?: string }> = {},
): Promise<void> {
  const deadline = Date.now() + (options.timeoutMs ?? 4_000);
  const interval = options.intervalMs ?? 5;
  const check = async (): Promise<void> => {
    if (predicate()) return;
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for ${options.label ?? 'the expected condition'}`);
    }
    await delay(interval);
    await check();
  };
  await check();
}

function createStreamResponder(stream: ServerHttp2Stream): StreamResponder {
  let started = false;
  let ended = false;
  let finalStatus: number = GRPC_STATUS.OK;
  let finalMessage: string | undefined;

  const sendTrailers = (): void => {
    if (stream.destroyed) return;
    try {
      stream.sendTrailers({
        'grpc-status': String(finalStatus),
        ...(finalMessage === undefined ? {} : { 'grpc-message': encodeURIComponent(finalMessage) }),
      });
    } catch {
      // The peer may have reset the stream before its trailers.
    }
  };

  const start = (): void => {
    if (started || ended || stream.destroyed) return;
    started = true;
    stream.respond(GRPC_RESPONSE_HEADERS, { waitForTrailers: true });
    stream.on('wantTrailers', sendTrailers);
  };

  const write = (messages: readonly Buffer[]): void => {
    start();
    if (ended || stream.writableEnded || stream.destroyed) return;
    for (const message of messages) {
      try {
        stream.write(encodeGrpcMessage(message));
      } catch {
        return;
      }
    }
  };

  const end = (status: number = GRPC_STATUS.OK, message?: string): void => {
    if (ended) return;
    finalStatus = status;
    finalMessage = message;
    ended = true;
    if (!started) {
      started = true;
      try {
        stream.respond({
          ...GRPC_RESPONSE_HEADERS,
          'grpc-status': String(status),
          ...(message === undefined ? {} : { 'grpc-message': encodeURIComponent(message) }),
        });
        stream.end();
      } catch {
        // The peer is already gone.
      }
      return;
    }
    try {
      stream.end();
    } catch {
      // The peer is already gone.
    }
  };

  return Object.freeze({ start, write, end, isEnded: () => ended });
}

function listenOnTcp(server: Http2Server): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = (error: Error): void => {
      server.off('error', fail);
      reject(error);
    };
    server.once('error', fail);
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      server.off('error', fail);
      resolve();
    });
  });
}

function listenOnSocket(server: Http2Server, socketPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const fail = (error: Error): void => {
      server.off('error', fail);
      reject(error);
    };
    server.once('error', fail);
    server.listen(socketPath, () => {
      server.off('error', fail);
      resolve();
    });
  });
}

function closeServer(server: Http2Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    (server as Http2Server & { closeAllConnections?: () => void }).closeAllConnections?.();
  });
}

function ignoreError(): void {
  return undefined;
}
