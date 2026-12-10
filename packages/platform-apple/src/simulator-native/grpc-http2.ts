import { Buffer } from 'node:buffer';
import {
  connect as connectHttp2,
  constants as http2Constants,
  type ClientHttp2Session,
  type ClientHttp2Stream,
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
} from 'node:http2';
import { createConnection } from 'node:net';

import { settleWithin } from '@agent-device/host-kit/settle-within';
import {
  AppError,
  createRequestCanceledError,
  errorMessage,
  type AppErrorDetails,
} from '@agent-device/kernel/errors';

import {
  SIMULATOR_NATIVE_REASONS,
  simulatorNativeError,
  type SimulatorNativeDispatchState,
} from './errors.ts';

/** The canonical gRPC status codes. */
export const GRPC_STATUS = {
  OK: 0,
  CANCELLED: 1,
  UNKNOWN: 2,
  INVALID_ARGUMENT: 3,
  DEADLINE_EXCEEDED: 4,
  NOT_FOUND: 5,
  ALREADY_EXISTS: 6,
  PERMISSION_DENIED: 7,
  RESOURCE_EXHAUSTED: 8,
  FAILED_PRECONDITION: 9,
  ABORTED: 10,
  OUT_OF_RANGE: 11,
  UNIMPLEMENTED: 12,
  INTERNAL: 13,
  UNAVAILABLE: 14,
  DATA_LOSS: 15,
  UNAUTHENTICATED: 16,
} as const;

/** One gRPC status code. */
export type GrpcStatusCode = (typeof GRPC_STATUS)[keyof typeof GRPC_STATUS];

/** One parsed `grpc-status`/`grpc-message` trailer pair. */
export type GrpcStatus = Readonly<{ code: number; message: string }>;

/** Where one companion gRPC endpoint listens. */
export type GrpcEndpoint =
  | Readonly<{ kind: 'tcp'; host: string; port: number }>
  | Readonly<{ kind: 'uds'; socketPath: string }>;

/** Options for {@link GrpcHttp2Client}. */
export type GrpcHttp2ClientOptions = Readonly<{ maxMessageBytes?: number }>;

/** Options shared by the three call shapes. */
export type GrpcCallOptions = Readonly<{ timeoutMs?: number; signal?: AbortSignal }>;

/** A client-streaming call: many request messages, one response message. */
export type GrpcClientStream = Readonly<{
  write(message: Buffer): boolean;
  end(): void;
  cancel(): void;
  response: Promise<Buffer>;
}>;

/** A bidirectional call whose response messages arrive through callbacks. */
export type GrpcBidiStream = Readonly<{
  write(message: Buffer): boolean;
  end(): void;
  cancel(): void;
  onMessage(callback: (message: Buffer) => void): void;
  onEnd(callback: () => void): void;
  onError(callback: (error: unknown) => void): void;
}>;

/** The gRPC length-prefix header: one compression flag byte and a big-endian uint32 length. */
export const GRPC_MESSAGE_HEADER_BYTES = 5;

/** The default ceiling on one gRPC message, matching the idb_companion image budget. */
export const GRPC_DEFAULT_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;

/**
 * Frames one gRPC message: `[compression flag = 0][big-endian uint32 length][payload]`.
 */
export function encodeGrpcMessage(payload: Buffer): Buffer {
  const frame = Buffer.allocUnsafe(GRPC_MESSAGE_HEADER_BYTES + payload.length);
  frame.writeUInt8(0, 0);
  frame.writeUInt32BE(payload.length, 1);
  payload.copy(frame, GRPC_MESSAGE_HEADER_BYTES);
  return frame;
}

/**
 * Reassembles gRPC messages from arbitrary HTTP/2 data chunks. A chunk may split a header or a
 * payload, or carry several messages. A compressed frame, a message above the ceiling, or a
 * malformed length is a typed protocol error.
 */
export class GrpcFrameDecoder {
  private readonly maxMessageBytes: number;
  private chunks: Buffer[] = [];
  private buffered = 0;
  private failed = false;

  constructor(maxMessageBytes: number = GRPC_DEFAULT_MAX_MESSAGE_BYTES) {
    if (!Number.isSafeInteger(maxMessageBytes) || maxMessageBytes <= 0) {
      throw invalidInput(
        'maxMessageBytes must be a positive safe integer',
        'Omit it to use 64 MiB, or pass the largest response frame the companion may send.',
      );
    }
    this.maxMessageBytes = maxMessageBytes;
  }

  /** Bytes buffered but not yet decoded into a complete message. */
  remainingBytes(): number {
    return this.buffered;
  }

  /** Adds one chunk and emits every message it completes. */
  push(chunk: Buffer, onMessage: (message: Buffer) => void): void {
    if (this.failed) throw protocolFailure('The gRPC frame decoder already failed');
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.buffered += chunk.length;
    while (this.hasHeader()) {
      const header = this.peek(GRPC_MESSAGE_HEADER_BYTES);
      if (header === undefined) return;
      const compressed = header.readUInt8(0);
      if (compressed !== 0) {
        throw this.fail(`Compressed gRPC frames are unsupported (flag ${compressed})`);
      }
      const length = header.readUInt32BE(1);
      if (length > this.maxMessageBytes) {
        throw this.fail(
          `gRPC message of ${length} bytes exceeds the ${this.maxMessageBytes} limit`,
        );
      }
      if (this.buffered < GRPC_MESSAGE_HEADER_BYTES + length) return;
      this.consume(GRPC_MESSAGE_HEADER_BYTES);
      onMessage(this.take(length));
    }
  }

  private hasHeader(): boolean {
    return this.buffered >= GRPC_MESSAGE_HEADER_BYTES;
  }

  private peek(count: number): Buffer | undefined {
    if (this.buffered < count) return undefined;
    const first = this.chunks[0];
    if (first === undefined) return undefined;
    if (first.length >= count) return first.subarray(0, count);
    const header = Buffer.allocUnsafe(count);
    this.copyFromStart(header, count);
    return header;
  }

  private take(count: number): Buffer {
    if (count === 0) return Buffer.alloc(0);
    const first = this.chunks[0];
    if (first !== undefined && first.length === count) {
      this.chunks.shift();
      this.buffered -= count;
      return first;
    }
    const message = Buffer.allocUnsafe(count);
    this.copyFromStart(message, count);
    this.consume(count);
    return message;
  }

  private copyFromStart(target: Buffer, count: number): void {
    let copied = 0;
    let index = 0;
    while (copied < count) {
      const chunk = this.chunks[index];
      if (chunk === undefined) throw protocolFailure('The gRPC frame buffer ran out early');
      const size = Math.min(chunk.length, count - copied);
      chunk.copy(target, copied, 0, size);
      copied += size;
      index += 1;
    }
  }

  private consume(count: number): void {
    let remaining = count;
    while (remaining > 0) {
      const first = this.chunks[0];
      if (first === undefined) {
        this.buffered = 0;
        return;
      }
      if (first.length <= remaining) {
        remaining -= first.length;
        this.chunks.shift();
      } else {
        this.chunks[0] = first.subarray(remaining);
        remaining = 0;
      }
    }
    this.buffered -= count;
  }

  private fail(message: string): AppError {
    this.failed = true;
    return protocolFailure(message);
  }
}

/**
 * A pure `node:http2` gRPC client for one companion endpoint, over TCP or a Unix domain socket.
 * Every call inspects both the initial response headers (a trailers-only response carries its
 * status there) and the trailing headers, and reports a typed failure with the dispatch state the
 * call proved.
 */
export class GrpcHttp2Client {
  private readonly session: ClientHttp2Session;
  private readonly maxMessageBytes: number;
  private readonly calls = new Set<GrpcCall>();
  private readonly closeCallbacks = new Set<() => void>();
  private closed = false;

  constructor(endpoint: GrpcEndpoint, options: GrpcHttp2ClientOptions = {}) {
    this.maxMessageBytes = options.maxMessageBytes ?? GRPC_DEFAULT_MAX_MESSAGE_BYTES;
    if (!Number.isSafeInteger(this.maxMessageBytes) || this.maxMessageBytes <= 0) {
      throw invalidInput(
        'maxMessageBytes must be a positive safe integer',
        'Omit it to use 64 MiB, or pass the largest response frame the companion may send.',
      );
    }
    this.session = openSession(endpoint);
    this.session.on('error', this.handleSessionError);
    this.session.on('close', this.handleSessionClose);
    this.session.on('goaway', this.handleGoaway);
  }

  /** Sends one request message and returns the single response message. */
  async unary(
    methodPath: string,
    requestBytes: Buffer,
    options: GrpcCallOptions = {},
  ): Promise<Buffer> {
    options.signal?.throwIfAborted();
    const { handlers, response } = singleMessageHandlers();
    const call = this.startCall(methodPath, handlers, {
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      singleResponse: true,
    });
    try {
      call.write(requestBytes);
      call.end();
    } catch (error) {
      call.fail(error);
    }
    return await response;
  }

  /** Opens a client-streaming call whose single response settles on its own promise. */
  clientStream(methodPath: string, options: GrpcCallOptions = {}): GrpcClientStream {
    options.signal?.throwIfAborted();
    const { handlers, response } = singleMessageHandlers();
    const call = this.startCall(methodPath, handlers, {
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      singleResponse: true,
    });
    void response.catch(ignoreError);
    return {
      write: (message) => call.write(message),
      end: () => call.end(),
      cancel: () => call.cancel(),
      response,
    };
  }

  /** Opens a bidirectional call whose response messages arrive through callbacks. */
  bidiStream(methodPath: string, options: GrpcCallOptions = {}): GrpcBidiStream {
    options.signal?.throwIfAborted();
    const events = createBidiEvents();
    const call = this.startCall(methodPath, events.handlers, {
      signal: options.signal,
      singleResponse: false,
    });
    return {
      write: (message) => call.write(message),
      end: () => call.end(),
      cancel: () => call.cancel(),
      onMessage: events.onMessage,
      onEnd: events.onEnd,
      onError: events.onError,
    };
  }

  /** Whether this client refuses new calls, because it was closed or its session ended. */
  isClosed(): boolean {
    return this.closed || this.session.closed || this.session.destroyed;
  }

  /** Stops accepting new calls and closes the session once its active streams finish. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.session.close();
  }

  /** Fails every active call and destroys the session immediately. */
  destroy(): void {
    if (this.session.destroyed) return;
    this.closed = true;
    for (const call of this.calls) call.failClosed();
    this.session.destroy();
  }

  /** Observes the session's final close; returns an unsubscribe function. */
  onClose(callback: () => void): () => void {
    if (this.isClosed()) {
      invoke(callback);
      return () => undefined;
    }
    this.closeCallbacks.add(callback);
    return () => {
      this.closeCallbacks.delete(callback);
    };
  }

  private startCall(
    methodPath: string,
    handlers: GrpcCallHandlers,
    options: Readonly<{ timeoutMs?: number; signal?: AbortSignal; singleResponse: boolean }>,
  ): GrpcCall {
    if (this.isClosed()) throw closedFailure('The idb_companion gRPC session is closed', 'no');
    if (!methodPath.startsWith('/')) {
      throw invalidInput(
        `A gRPC method path must start with "/": ${methodPath}`,
        'Pass an absolute path such as /idb.CompanionService/connect.',
      );
    }
    try {
      return new GrpcCall({
        session: this.session,
        headers: requestHeaders(methodPath),
        maxMessageBytes: this.maxMessageBytes,
        registry: this.calls,
        handlers,
        ...options,
      });
    } catch (error) {
      throw transportFailure(error, 'no');
    }
  }

  private readonly handleSessionError = (error: Error): void => {
    this.closed = true;
    for (const call of this.calls) call.failSession(errorMessage(error));
  };

  private readonly handleSessionClose = (): void => {
    this.closed = true;
    for (const call of this.calls) call.failClosed();
    for (const callback of this.closeCallbacks) {
      this.closeCallbacks.delete(callback);
      invoke(callback);
    }
  };

  private readonly handleGoaway = (): void => {
    this.closed = true;
  };
}

/** Creates a client for one companion endpoint. */
export function createGrpcHttp2Client(
  endpoint: GrpcEndpoint,
  options: GrpcHttp2ClientOptions = {},
): GrpcHttp2Client {
  return new GrpcHttp2Client(endpoint, options);
}

type GrpcCallHandlers = Readonly<{
  onMessage: (message: Buffer) => void;
  onStatus: (status: GrpcStatus) => void;
  onError: (error: unknown) => void;
}>;

type GrpcCallStart = Readonly<{
  session: ClientHttp2Session;
  headers: OutgoingHttpHeaders;
  maxMessageBytes: number;
  registry: Set<GrpcCall>;
  handlers: GrpcCallHandlers;
  timeoutMs?: number;
  signal?: AbortSignal;
  singleResponse: boolean;
}>;

/** One open gRPC stream and everything that settles it exactly once. */
class GrpcCall {
  private readonly stream: ClientHttp2Stream;
  private readonly handlers: GrpcCallHandlers;
  private readonly decoder: GrpcFrameDecoder;
  private readonly registry: Set<GrpcCall>;
  private readonly singleResponse: boolean;
  private readonly signal: AbortSignal | undefined;
  private readonly settledSignal = Promise.withResolvers<void>();
  private status: GrpcStatus | undefined;
  private wrote = false;
  private settled = false;
  private responseCount = 0;

  constructor(start: GrpcCallStart) {
    this.handlers = start.handlers;
    this.registry = start.registry;
    this.singleResponse = start.singleResponse;
    this.signal = start.signal;
    this.decoder = new GrpcFrameDecoder(start.maxMessageBytes);
    this.stream = start.session.request(start.headers);
    this.registry.add(this);
    this.stream.on('response', this.handleResponse);
    this.stream.on('trailers', this.handleTrailers);
    this.stream.on('data', this.handleData);
    this.stream.on('end', this.handleEnd);
    this.stream.on('error', this.handleStreamError);
    this.stream.on('close', this.handleClose);
    if (start.signal?.aborted === true) this.onAbort();
    else start.signal?.addEventListener('abort', this.onAbort, { once: true });
    if (start.timeoutMs !== undefined) this.watchDeadline(start.timeoutMs);
  }

  /** Sends one request message, framed for gRPC. */
  write(message: Buffer): boolean {
    if (this.settled) {
      throw this.closedFailure('The gRPC call is closed; the request was not written');
    }
    try {
      const accepted = this.stream.write(encodeGrpcMessage(message));
      this.wrote = true;
      return accepted;
    } catch (error) {
      const failure = transportFailure(error, this.dispatchState());
      this.fail(failure);
      throw failure;
    }
  }

  /** Half-closes the request side. */
  end(): void {
    if (this.settled || this.stream.writableEnded) return;
    try {
      this.stream.end();
    } catch (error) {
      this.fail(transportFailure(error, this.dispatchState()));
    }
  }

  /** Cancels the call; the response promise rejects with a typed close error. */
  cancel(): void {
    this.fail(this.closedFailure('The gRPC call was canceled by its caller'));
  }

  /** Fails the call because its session closed; the dispatch state is the call's own. */
  failClosed(): void {
    this.fail(this.closedFailure('The gRPC session closed before the call completed'));
  }

  /** Fails the call because its session reported a transport error. */
  failSession(message: string): void {
    this.fail(transportFailure(message, this.dispatchState()));
  }

  private dispatchState(): SimulatorNativeDispatchState {
    return this.wrote ? 'unknown' : 'no';
  }

  private watchDeadline(timeoutMs: number): void {
    void settleWithin(() => this.settledSignal.promise, timeoutMs).then((outcome) => {
      if (outcome.kind === 'deadline') {
        this.fail(timeoutFailure(timeoutMs, this.dispatchState()));
      }
    });
  }

  private readonly onAbort = (): void => {
    this.fail(this.signal?.reason ?? createRequestCanceledError());
  };

  private readonly handleResponse = (headers: IncomingHttpHeaders, flags: number): void => {
    if (this.settled) return;
    try {
      const encoding = headerValue(headers, 'grpc-encoding');
      if (encoding !== undefined && encoding !== 'identity') {
        throw new Error(`Unsupported gRPC response encoding "${encoding}"`);
      }
      const status = readGrpcStatus(headers);
      if (status !== undefined) this.status = status;
      if ((flags & http2Constants.NGHTTP2_FLAG_END_STREAM) !== 0) this.settle();
    } catch (error) {
      this.fail(this.protocolFailure(errorMessage(error), error));
    }
  };

  private readonly handleTrailers = (headers: IncomingHttpHeaders): void => {
    if (this.settled) return;
    try {
      const status = readGrpcStatus(headers);
      if (status !== undefined) this.status = status;
    } catch (error) {
      this.fail(this.protocolFailure(errorMessage(error), error));
    }
  };

  private readonly handleData = (chunk: Buffer | string): void => {
    if (this.settled) return;
    try {
      this.decoder.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8'), (message) =>
        this.deliverMessage(message),
      );
    } catch (error) {
      this.fail(this.protocolFailure(errorMessage(error), error));
    }
  };

  private deliverMessage(message: Buffer): void {
    if (this.settled) return;
    this.responseCount += 1;
    if (this.singleResponse && this.responseCount > 1) {
      this.fail(this.protocolFailure('The gRPC call returned more than one response message'));
      return;
    }
    invoke(() => this.handlers.onMessage(message));
  }

  /**
   * Ends the readable side. A status already collected settles now; a missing status waits for
   * `close`, so an ordinary stream that ends before its trailers is never failed early.
   */
  private readonly handleEnd = (): void => {
    if (this.settled || this.status === undefined) return;
    this.settle();
  };

  /**
   * Settles only once the stream's `close` proves no more frames or trailers can arrive. A
   * response or trailer that arrived earlier already recorded the status.
   */
  private readonly handleClose = (): void => {
    if (this.settled) return;
    if (this.status !== undefined) {
      this.settle();
      return;
    }
    this.fail(this.closedFailure('The gRPC stream closed before the response completed'));
  };

  private readonly handleStreamError = (error: Error): void => {
    this.fail(transportFailure(error, this.dispatchState()));
  };

  private settle(): void {
    if (this.settled) return;
    const status = this.status;
    if (status === undefined) {
      this.fail(this.protocolFailure('The gRPC response ended without a grpc-status trailer'));
      return;
    }
    if (status.code === GRPC_STATUS.OK) {
      const remaining = this.decoder.remainingBytes();
      if (remaining > 0) {
        this.fail(
          this.protocolFailure(`The gRPC response ended with ${remaining} undecoded frame bytes`),
        );
        return;
      }
      this.finish();
      invoke(() => this.handlers.onStatus(status));
      return;
    }
    this.fail(grpcStatusFailure(status, this.dispatchState()));
  }

  fail(error: unknown): void {
    if (this.settled) return;
    this.finish();
    invoke(() => this.handlers.onError(error));
    this.cancelTransport();
  }

  private finish(): void {
    this.settled = true;
    this.settledSignal.resolve();
    this.signal?.removeEventListener('abort', this.onAbort);
    this.stream.removeListener('response', this.handleResponse);
    this.stream.removeListener('trailers', this.handleTrailers);
    this.stream.removeListener('data', this.handleData);
    this.stream.removeListener('end', this.handleEnd);
    this.stream.removeListener('close', this.handleClose);
    this.registry.delete(this);
  }

  private cancelTransport(): void {
    if (this.stream.closed || this.stream.destroyed) return;
    try {
      this.stream.close(http2Constants.NGHTTP2_CANCEL);
    } catch {
      // The stream may already be gone; the call is settled either way.
    }
  }

  private closedFailure(message: string): AppError {
    return closedFailure(message, this.dispatchState());
  }

  private protocolFailure(message: string, cause?: unknown): AppError {
    return simulatorNativeError('COMMAND_FAILED', message, {
      reason: SIMULATOR_NATIVE_REASONS.protocolError.reason,
      dispatched: this.dispatchState(),
      cause,
    });
  }
}

function singleMessageHandlers(): {
  handlers: GrpcCallHandlers;
  response: Promise<Buffer>;
} {
  const { promise, resolve, reject } = Promise.withResolvers<Buffer>();
  let received: Buffer | undefined;
  return {
    response: promise,
    handlers: {
      onMessage: (message) => {
        received = message;
      },
      onStatus: () => {
        resolve(received ?? Buffer.alloc(0));
      },
      onError: (error) => {
        reject(error);
      },
    },
  };
}

type GrpcBidiEvents = Readonly<{
  handlers: GrpcCallHandlers;
  onMessage: (callback: (message: Buffer) => void) => void;
  onEnd: (callback: () => void) => void;
  onError: (callback: (error: unknown) => void) => void;
}>;

function createBidiEvents(): GrpcBidiEvents {
  const messageListeners: Array<(message: Buffer) => void> = [];
  const endListeners: Array<() => void> = [];
  const errorListeners: Array<(error: unknown) => void> = [];
  let pendingMessages: Buffer[] = [];
  let pendingEnd = false;
  let pendingError: unknown = undefined;
  let hasPendingError = false;

  const emitMessage = (message: Buffer): void => {
    if (messageListeners.length === 0) {
      pendingMessages.push(message);
      return;
    }
    for (const listener of messageListeners) invoke(() => listener(message));
  };
  const emitEnd = (): void => {
    if (endListeners.length === 0) {
      pendingEnd = true;
      return;
    }
    for (const listener of endListeners) invoke(listener);
  };
  const emitError = (error: unknown): void => {
    if (errorListeners.length === 0) {
      pendingError = error;
      hasPendingError = true;
      return;
    }
    for (const listener of errorListeners) invoke(() => listener(error));
  };

  return {
    handlers: { onMessage: emitMessage, onStatus: emitEnd, onError: emitError },
    onMessage: (callback) => {
      messageListeners.push(callback);
      const backlog = pendingMessages;
      pendingMessages = [];
      for (const message of backlog) invoke(() => callback(message));
    },
    onEnd: (callback) => {
      endListeners.push(callback);
      if (pendingEnd) {
        pendingEnd = false;
        invoke(callback);
      }
    },
    onError: (callback) => {
      errorListeners.push(callback);
      if (hasPendingError) {
        hasPendingError = false;
        invoke(() => callback(pendingError));
      }
    },
  };
}

function openSession(endpoint: GrpcEndpoint): ClientHttp2Session {
  if (endpoint.kind === 'tcp') {
    validateTcpEndpoint(endpoint);
    return connectHttp2(`http://${formatHost(endpoint.host)}:${endpoint.port}`);
  }
  if (endpoint.socketPath.trim().length === 0) {
    throw invalidInput(
      'A Unix domain socket endpoint must name a socket path',
      'Pass the path idb_companion reported with --grpc-domain-sock.',
    );
  }
  return connectHttp2('http://localhost', {
    createConnection: () => createConnection({ path: endpoint.socketPath }),
  });
}

function validateTcpEndpoint(endpoint: Readonly<{ host: string; port: number }>): void {
  if (endpoint.host.trim().length === 0) {
    throw invalidInput(
      'A TCP gRPC endpoint must name a host',
      'Pass the loopback address idb_companion reported in its ready line.',
    );
  }
  if (!Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) {
    throw invalidInput(
      `A TCP gRPC endpoint port must be an integer in [1, 65535]; got ${endpoint.port}`,
      'Pass the port idb_companion reported in its ready line.',
    );
  }
}

function formatHost(host: string): string {
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
}

function requestHeaders(methodPath: string): OutgoingHttpHeaders {
  return {
    ':method': 'POST',
    ':path': methodPath,
    ':scheme': 'http',
    'content-type': 'application/grpc',
    te: 'trailers',
    'grpc-accept-encoding': 'identity',
    'user-agent': 'agent-device-idb-companion/1',
  };
}

function headerValue(headers: IncomingHttpHeaders, name: string): string | undefined {
  const value = headers[name];
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value[0];
  return undefined;
}

function readGrpcStatus(headers: IncomingHttpHeaders): GrpcStatus | undefined {
  const raw = headerValue(headers, 'grpc-status');
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Malformed grpc-status header: ${raw}`);
  }
  const code = Number(trimmed);
  if (!Number.isSafeInteger(code)) {
    throw new Error(`grpc-status header is outside the safe integer range: ${raw}`);
  }
  return {
    code,
    message: percentDecode(headerValue(headers, 'grpc-message') ?? ''),
  };
}

function percentDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function protocolFailure(message: string): AppError {
  return simulatorNativeError('COMMAND_FAILED', message, {
    reason: SIMULATOR_NATIVE_REASONS.protocolError.reason,
    dispatched: 'no',
  });
}

function closedFailure(message: string, dispatched: SimulatorNativeDispatchState): AppError {
  return simulatorNativeError('COMMAND_FAILED', message, {
    reason: SIMULATOR_NATIVE_REASONS.streamClosed.reason,
    dispatched,
    hint: 'Check that the idb_companion process for this simulator is still running, then retry.',
  });
}

function timeoutFailure(timeoutMs: number, dispatched: SimulatorNativeDispatchState): AppError {
  return simulatorNativeError(
    'COMMAND_FAILED',
    `The idb_companion gRPC request did not finish within ${timeoutMs}ms`,
    {
      reason: SIMULATOR_NATIVE_REASONS.timeout.reason,
      dispatched,
      details: { timeoutMs },
      hint: 'Check that the simulator is booted and the companion is responsive, then retry.',
    },
  );
}

function grpcStatusFailure(status: GrpcStatus, dispatched: SimulatorNativeDispatchState): AppError {
  const detail = status.message.length === 0 ? '' : `: ${status.message}`;
  const details: AppErrorDetails = {
    grpcStatus: status.code,
    grpcMessage: status.message,
  };
  return simulatorNativeError(
    'COMMAND_FAILED',
    `idb_companion answered with gRPC status ${status.code}${detail}`,
    {
      reason: SIMULATOR_NATIVE_REASONS.grpcError.reason,
      dispatched,
      details,
      hint: grpcStatusHint(status),
    },
  );
}

function grpcStatusHint(status: GrpcStatus): string {
  switch (status.code) {
    case GRPC_STATUS.UNAVAILABLE:
      return 'The companion is unreachable; check that its process is running for this simulator.';
    case GRPC_STATUS.UNIMPLEMENTED:
      return 'This companion does not implement the operation; update idb_companion.';
    case GRPC_STATUS.DEADLINE_EXCEEDED:
      return 'The companion ran out of time; observe the device before retrying.';
    default:
      return 'The companion refused the request; read grpcMessage in the details.';
  }
}

function transportFailure(error: unknown, dispatched: SimulatorNativeDispatchState): AppError {
  return simulatorNativeError(
    'COMMAND_FAILED',
    `The idb_companion gRPC transport failed: ${errorMessage(error)}`,
    {
      reason: SIMULATOR_NATIVE_REASONS.grpcError.reason,
      dispatched,
      cause: error,
      hint: 'Check that the idb_companion process for this simulator is still running.',
    },
  );
}

function invalidInput(message: string, hint: string): AppError {
  return new AppError('INVALID_ARGS', message, { hint });
}

function invoke(action: () => void): void {
  try {
    action();
  } catch {
    // An observer failure must not corrupt the call state machine.
  }
}

function ignoreError(): void {
  return undefined;
}
