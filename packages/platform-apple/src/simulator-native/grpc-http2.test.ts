import { Buffer } from 'node:buffer';
import { rm } from 'node:fs/promises';
import {
  createServer as createHttp2Server,
  type Http2Server,
  type IncomingHttpHeaders,
  type ServerHttp2Stream,
} from 'node:http2';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempForTest } from '../__tests__/tmp-dir.ts';

import {
  AppError,
  createRequestCanceledError,
  isRequestCanceledError,
} from '@agent-device/kernel/errors';

import {
  GRPC_MESSAGE_HEADER_BYTES,
  GrpcFrameDecoder,
  createGrpcHttp2Client,
  encodeGrpcMessage,
  type GrpcEndpoint,
  type GrpcHttp2Client,
} from './grpc-http2.ts';

type Transport = 'tcp' | 'uds';
type RequestHandler = (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => void;

const clients: GrpcHttp2Client[] = [];
const servers: Http2Server[] = [];
const socketDirs: string[] = [];

const GRPC_RESPONSE_HEADERS = {
  ':status': 200,
  'content-type': 'application/grpc',
} as const;

afterEach(async () => {
  for (const client of clients.splice(0)) client.destroy();
  await Promise.all(servers.splice(0).map(closeServer));
  await Promise.all(socketDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function closeServer(server: Http2Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
  });
}

function listen(
  server: Http2Server,
  target: string | { host: string; port: number },
): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    const onListening = (): void => {
      server.off('error', reject);
      resolve();
    };
    if (typeof target === 'string') server.listen(target, onListening);
    else server.listen(target, onListening);
  });
}

async function startServer(transport: Transport, handler: RequestHandler): Promise<GrpcEndpoint> {
  const server = createHttp2Server();
  server.on('stream', (stream, headers) => {
    stream.on('error', () => undefined);
    try {
      handler(stream, headers);
    } catch {
      // A handler that loses its stream has nothing useful to report to the test.
    }
  });
  server.on('session', (session) => session.on('error', () => undefined));
  server.on('error', () => undefined);
  servers.push(server);

  if (transport === 'tcp') {
    await listen(server, { host: '127.0.0.1', port: 0 });
    const address = server.address();
    if (address === null || typeof address === 'string') {
      throw new Error('Expected the HTTP/2 server to report a TCP address');
    }
    return { kind: 'tcp', host: '127.0.0.1', port: address.port };
  }

  const socketDir = await mkdtempForTest('agent-device-grpc-');
  socketDirs.push(socketDir);
  const socketPath = path.join(socketDir, 'grpc.sock');
  await listen(server, socketPath);
  return { kind: 'uds', socketPath };
}

async function open(transport: Transport, handler: RequestHandler): Promise<GrpcHttp2Client> {
  const endpoint = await startServer(transport, handler);
  const client = createGrpcHttp2Client(endpoint);
  clients.push(client);
  return client;
}

function respondWithMessages(
  stream: ServerHttp2Stream,
  messages: readonly Buffer[],
  grpcStatus = '0',
  grpcMessage?: string,
): void {
  stream.respond(GRPC_RESPONSE_HEADERS, { waitForTrailers: true });
  stream.on('wantTrailers', () => {
    stream.sendTrailers({
      'grpc-status': grpcStatus,
      ...(grpcMessage === undefined ? {} : { 'grpc-message': grpcMessage }),
    });
  });
  for (const message of messages) stream.write(encodeGrpcMessage(message));
  stream.end();
}

function respondTrailersOnly(
  stream: ServerHttp2Stream,
  grpcStatus: string,
  grpcMessage?: string,
): void {
  stream.respond({
    ...GRPC_RESPONSE_HEADERS,
    'grpc-status': grpcStatus,
    ...(grpcMessage === undefined ? {} : { 'grpc-message': grpcMessage }),
  });
  stream.end();
}

function decodeFrames(bytes: Buffer): Readonly<{ messages: Buffer[]; rest: Buffer }> {
  const messages: Buffer[] = [];
  let rest = bytes;
  while (rest.length >= GRPC_MESSAGE_HEADER_BYTES) {
    if (rest.readUInt8(0) !== 0) break;
    const length = rest.readUInt32BE(1);
    if (rest.length < GRPC_MESSAGE_HEADER_BYTES + length) break;
    messages.push(
      Buffer.from(rest.subarray(GRPC_MESSAGE_HEADER_BYTES, GRPC_MESSAGE_HEADER_BYTES + length)),
    );
    rest = rest.subarray(GRPC_MESSAGE_HEADER_BYTES + length);
  }
  return { messages, rest };
}

function collectRequests(
  stream: ServerHttp2Stream,
  onMessage: (message: Buffer) => void,
  onEnd: () => void,
): void {
  let buffered: Buffer = Buffer.alloc(0);
  stream.on('data', (chunk: Buffer) => {
    buffered = Buffer.concat([buffered, chunk]);
    const { messages, rest } = decodeFrames(buffered);
    buffered = rest;
    for (const message of messages) onMessage(message);
  });
  stream.on('end', onEnd);
}

async function rejection(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AppError);
    return error as AppError;
  }
  throw new Error('Expected the promise to reject');
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('GrpcFrameDecoder', () => {
  it('frames one message as a compression flag, big-endian length and payload', () => {
    const frame = encodeGrpcMessage(Buffer.from('abc'));
    expect([...frame]).toEqual([0x00, 0x00, 0x00, 0x00, 0x03, 0x61, 0x62, 0x63]);
  });

  it('reassembles a frame split at every byte boundary, including its header', () => {
    const decoder = new GrpcFrameDecoder();
    const messages: Buffer[] = [];
    const frame = encodeGrpcMessage(Buffer.from('split payload'));
    for (const byte of frame) {
      decoder.push(Buffer.from([byte]), (message) => messages.push(message));
    }
    expect(messages).toEqual([Buffer.from('split payload')]);
    expect(decoder.remainingBytes()).toBe(0);
  });

  it('emits several messages carried by one chunk', () => {
    const decoder = new GrpcFrameDecoder();
    const messages: Buffer[] = [];
    const chunk = Buffer.concat([
      encodeGrpcMessage(Buffer.from('one')),
      encodeGrpcMessage(Buffer.from('two')),
      encodeGrpcMessage(Buffer.from('three')),
    ]);
    decoder.push(chunk, (message) => messages.push(message));
    expect(messages).toEqual([Buffer.from('one'), Buffer.from('two'), Buffer.from('three')]);
  });

  it('keeps an incomplete trailing frame buffered', () => {
    const decoder = new GrpcFrameDecoder();
    const messages: Buffer[] = [];
    const frame = encodeGrpcMessage(Buffer.from('partial'));
    decoder.push(frame.subarray(0, GRPC_MESSAGE_HEADER_BYTES + 2), (message) =>
      messages.push(message),
    );
    expect(messages).toEqual([]);
    expect(decoder.remainingBytes()).toBe(GRPC_MESSAGE_HEADER_BYTES + 2);
  });

  it('rejects a compressed frame', () => {
    const decoder = new GrpcFrameDecoder();
    const compressed = Buffer.concat([Buffer.from([1, 0, 0, 0, 1]), Buffer.from('x')]);
    expect(() => decoder.push(compressed, () => undefined)).toThrow(AppError);
  });

  it('rejects a frame above the configured ceiling', () => {
    const decoder = new GrpcFrameDecoder(4);
    expect(() => decoder.push(encodeGrpcMessage(Buffer.from('too long')), () => undefined)).toThrow(
      AppError,
    );
  });

  it('rejects a non-positive size ceiling', () => {
    expect(() => new GrpcFrameDecoder(0)).toThrow(AppError);
  });

  it('refuses to push after it failed', () => {
    const decoder = new GrpcFrameDecoder();
    const compressed = Buffer.concat([Buffer.from([1, 0, 0, 0, 0])]);
    expect(() => decoder.push(compressed, () => undefined)).toThrow(AppError);
    expect(() => decoder.push(encodeGrpcMessage(Buffer.from('again')), () => undefined)).toThrow(
      AppError,
    );
  });
});

describe.each(['tcp', 'uds'] as const)('GrpcHttp2Client over %s', (transport) => {
  it('returns the single response message of a unary call', async () => {
    const client = await open(transport, (stream) =>
      respondWithMessages(stream, [Buffer.from('response')]),
    );

    await expect(
      client.unary('/idb.CompanionService/connect', Buffer.from('request')),
    ).resolves.toEqual(Buffer.from('response'));
  });

  it('reports a trailers-only error carried by the initial headers', async () => {
    const client = await open(transport, (stream) =>
      respondTrailersOnly(stream, '5', 'no such target'),
    );

    const error = await rejection(client.unary('/idb.CompanionService/describe', Buffer.alloc(0)));
    expect(error.details).toMatchObject({
      reason: 'idb_grpc_error',
      dispatched: 'unknown',
      grpcStatus: 5,
      grpcMessage: 'no such target',
    });
  });

  it('percent-decodes a trailing grpc-message', async () => {
    const client = await open(transport, (stream) =>
      respondWithMessages(stream, [], '3', 'bad%20value%3A%20yes'),
    );

    const error = await rejection(
      client.unary('/idb.CompanionService/screenshot', Buffer.alloc(0)),
    );
    expect(error.details).toMatchObject({
      reason: 'idb_grpc_error',
      grpcStatus: 3,
      grpcMessage: 'bad value: yes',
    });
  });

  it('fails a unary call on its deadline', async () => {
    const client = await open(transport, () => undefined);

    const error = await rejection(
      client.unary('/idb.CompanionService/connect', Buffer.from('request'), { timeoutMs: 25 }),
    );
    expect(error.details).toMatchObject({
      reason: 'idb_request_timeout',
      dispatched: 'unknown',
      timeoutMs: 25,
    });
  });

  it('cancels a unary call through its AbortSignal', async () => {
    const client = await open(transport, () => undefined);
    const controller = new AbortController();
    const canceled = createRequestCanceledError();

    const call = client.unary('/idb.CompanionService/connect', Buffer.from('request'), {
      signal: controller.signal,
    });
    await delay(15);
    controller.abort(canceled);

    const error = await rejection(call);
    expect(error).toBe(canceled);
    expect(isRequestCanceledError(error)).toBe(true);
  });

  it('rejects a compressed response frame', async () => {
    const client = await open(transport, (stream) => {
      stream.respond(GRPC_RESPONSE_HEADERS);
      stream.write(Buffer.from([1, 0, 0, 0, 1, 0x41]));
      stream.end();
    });

    const error = await rejection(client.unary('/idb.CompanionService/connect', Buffer.alloc(0)));
    expect(error.details).toMatchObject({
      reason: 'idb_protocol_error',
      dispatched: 'unknown',
    });
  });

  it('rejects a truncated frame even when the trailer says OK', async () => {
    const client = await open(transport, (stream) => {
      stream.respond(GRPC_RESPONSE_HEADERS, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
      stream.write(Buffer.from([0, 0, 0, 0, 8, 0x41, 0x42]));
      stream.end();
    });

    const error = await rejection(client.unary('/idb.CompanionService/connect', Buffer.alloc(0)));
    expect(error.details).toMatchObject({
      reason: 'idb_protocol_error',
      dispatched: 'unknown',
    });
  });

  it('rejects more than one response message for a unary call', async () => {
    const client = await open(transport, (stream) =>
      respondWithMessages(stream, [Buffer.from('one'), Buffer.from('two')]),
    );

    const error = await rejection(client.unary('/idb.CompanionService/connect', Buffer.alloc(0)));
    expect(error.details).toMatchObject({
      reason: 'idb_protocol_error',
      dispatched: 'unknown',
    });
  });

  it('streams several requests and returns one response', async () => {
    let received = 0;
    const client = await open(transport, (stream) =>
      collectRequests(
        stream,
        () => {
          received += 1;
        },
        () => respondWithMessages(stream, [Buffer.from('answer')]),
      ),
    );

    const call = client.clientStream('/idb.CompanionService/hid');
    call.write(Buffer.from('first'));
    call.write(Buffer.from('second'));
    call.end();

    await expect(call.response).resolves.toEqual(Buffer.from('answer'));
    expect(received).toBe(2);
  });

  it('marks a client-stream error before any write as provably undispatched', async () => {
    const client = await open(transport, (stream) =>
      respondTrailersOnly(stream, '13', 'companion exploded'),
    );

    const call = client.clientStream('/idb.CompanionService/hid');
    const error = await rejection(call.response);
    expect(error.details).toMatchObject({
      reason: 'idb_grpc_error',
      dispatched: 'no',
      grpcStatus: 13,
    });
  });

  it('marks a client-stream error after a write as dispatched-unknown', async () => {
    let responded = false;
    const client = await open(transport, (stream) =>
      collectRequests(
        stream,
        () => {
          if (responded) return;
          responded = true;
          respondWithMessages(stream, [], '13', 'after write');
        },
        () => undefined,
      ),
    );

    const call = client.clientStream('/idb.CompanionService/hid');
    call.write(Buffer.from('touch'));
    const error = await rejection(call.response);
    expect(error.details).toMatchObject({
      reason: 'idb_grpc_error',
      dispatched: 'unknown',
      grpcStatus: 13,
    });
  });

  it('exchanges several messages in both directions on a bidi stream', async () => {
    const client = await open(transport, (stream) => {
      stream.respond(GRPC_RESPONSE_HEADERS, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
      collectRequests(
        stream,
        (message) => {
          stream.write(encodeGrpcMessage(Buffer.concat([Buffer.from('echo:'), message])));
        },
        () => stream.end(),
      );
    });

    const messages: Buffer[] = [];
    const call = client.bidiStream('/idb.CompanionService/video_stream');
    const ended = new Promise<void>((resolve, reject) => {
      call.onEnd(resolve);
      call.onError(reject);
    });
    call.onMessage((message) => messages.push(message));

    call.write(Buffer.from('one'));
    call.write(Buffer.from('two'));
    call.end();

    await ended;
    expect(messages.map((message) => message.toString())).toEqual(['echo:one', 'echo:two']);
  });

  it('cancels a bidi stream and reports a typed close', async () => {
    const client = await open(transport, (stream) => {
      stream.respond(GRPC_RESPONSE_HEADERS, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
      stream.resume();
    });

    const call = client.bidiStream('/idb.CompanionService/video_stream');
    const failed = new Promise<unknown>((resolve, reject) => {
      call.onError(resolve);
      call.onEnd(() => reject(new Error('Expected the canceled bidi stream to fail')));
    });
    call.write(Buffer.from('request'));
    call.cancel();

    const error = await failed;
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).details).toMatchObject({
      reason: 'idb_stream_closed',
      dispatched: 'unknown',
    });
  });

  it('closes the session, observes the close callback and refuses new calls', async () => {
    const client = await open(transport, (stream) => {
      stream.respond(GRPC_RESPONSE_HEADERS, { waitForTrailers: true });
      stream.on('wantTrailers', () => stream.sendTrailers({ 'grpc-status': '0' }));
      stream.resume();
    });
    const observed = vi.fn();
    const closed = new Promise<void>((resolve) => {
      client.onClose(() => {
        observed();
        resolve();
      });
    });

    expect(client.isClosed()).toBe(false);
    client.close();
    expect(client.isClosed()).toBe(true);

    await closed;
    expect(observed).toHaveBeenCalledTimes(1);

    const error = await rejection(client.unary('/idb.CompanionService/connect', Buffer.alloc(0)));
    expect(error.details).toMatchObject({
      reason: 'idb_stream_closed',
      dispatched: 'no',
    });

    const lateCallback = vi.fn();
    client.onClose(lateCallback);
    expect(lateCallback).toHaveBeenCalledTimes(1);
  });
});

describe('GrpcHttp2Client validation', () => {
  it('rejects a method path that is not absolute', async () => {
    const client = await open('tcp', () => undefined);
    await expect(
      client.unary('idb.CompanionService/connect', Buffer.alloc(0)),
    ).rejects.toMatchObject({ code: 'INVALID_ARGS' });
  });

  it('rejects a non-positive message ceiling', async () => {
    const endpoint = await startServer('tcp', () => undefined);
    expect(() => createGrpcHttp2Client(endpoint, { maxMessageBytes: 0 })).toThrow(AppError);
  });
});
