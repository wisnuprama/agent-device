import type { Buffer } from 'node:buffer';

import {
  AppError,
  createRequestCanceledError,
  errorMessage,
  isRequestCanceledError,
} from '@agent-device/kernel/errors';

import type { IdbCompanionSession } from './companion-manager.ts';
import {
  SIMULATOR_NATIVE_REASONS,
  simulatorNativeError,
  type SimulatorNativeDispatchState,
  type SimulatorNativeReason,
} from './errors.ts';
import type { GrpcHttp2Client } from './grpc-http2.ts';
import { GRPC_STATUS } from './grpc-http2.ts';
import {
  IDB_HID_BUTTON_TYPES,
  IDB_HID_DIRECTIONS,
  IDB_LOCK_SCREEN_ACTIONS,
  IDB_METHODS,
  decodeIdbGetOrientationResponse,
  decodeIdbHingeAngleResponse,
  decodeIdbLockScreenResponse,
  decodeIdbScreenshotResponse,
  decodeIdbSetHingeAngleResponse,
  decodeIdbSetOrientationResponse,
  decodeIdbTargetDescriptionResponse,
  encodeIdbFocusRequest,
  encodeIdbGetOrientationRequest,
  encodeIdbHidEvent,
  encodeIdbHingeAngleRequest,
  encodeIdbLockScreenRequest,
  encodeIdbScreenshotRequest,
  encodeIdbSetHingeAngleRequest,
  encodeIdbSetOrientationRequest,
  encodeIdbTargetDescriptionRequest,
  type IdbCompanionInfo,
  type IdbGetOrientationResponse,
  type IdbHidButtonType,
  type IdbHidDirection,
  type IdbHidEvent,
  type IdbHidOrientationType,
  type IdbHingeAngleResponse,
  type IdbLockScreenAction,
  type IdbLockScreenResponse,
  type IdbMethodPath,
  type IdbScreenshotRequest,
  type IdbScreenshotResponse,
  type IdbSetHingeAngleResponse,
  type IdbSetOrientationResponse,
  type IdbTargetDescriptionResponse,
} from './idb-proto.ts';

/** The default touch hold a tap and a button press keep between `DOWN` and `UP`. */
const DEFAULT_HOLD_MS = 50;

/** The smallest gap between two taps of one press series. */
const SERIES_GAP_MS = 50;

/** The gap between the two taps inside one double tap. */
const DOUBLE_TAP_GAP_MS = 80;

/** The gap between the two `HOME` presses that open the app switcher. */
const APP_SWITCHER_GAP_MS = 150;

/** The default swipe duration when the caller names none. */
const DEFAULT_SWIPE_DURATION_MS = 300;

/** The default pinch duration when the caller names none. */
const DEFAULT_PINCH_DURATION_MS = 500;

/** The budget one unary companion request gets when its caller names none. */
const DEFAULT_IDB_UNARY_TIMEOUT_MS = 10_000;

/**
 * The budget one HID event stream gets when its caller names none. A tap, a press, a button or a
 * short gesture answers in well under this, so a stuck companion leaves the request quickly; a
 * long gesture adds its own duration on top.
 */
const DEFAULT_IDB_HID_TIMEOUT_MS = 3_000;

/** How far past a HID event's own duration the stream budget reaches before it gives up. */
const IDB_HID_DURATION_MARGIN_MS = 2_000;

/** The budget one screenshot capture gets when its caller names none. */
const DEFAULT_IDB_SCREENSHOT_TIMEOUT_MS = 15_000;

/** Per-call budget and cancellation for one companion request. */
export type IdbCallOptions = Readonly<{ timeoutMs?: number; signal?: AbortSignal }>;

/** Options for {@link IdbSimulatorClient.describe}. */
export type IdbDescribeOptions = IdbCallOptions & Readonly<{ fetchDiagnostics?: boolean }>;

/** Options for {@link IdbSimulatorClient.tap}. */
export type IdbTapOptions = IdbCallOptions & Readonly<{ holdMs?: number }>;

/** Options for {@link IdbSimulatorClient.pressSeries}. */
export type IdbPressSeriesOptions = IdbCallOptions &
  Readonly<{
    count: number;
    holdMs?: number;
    intervalMs?: number;
    doubleTap?: boolean;
  }>;

/** Options for {@link IdbSimulatorClient.swipe}. */
export type IdbSwipeOptions = IdbCallOptions & Readonly<{ durationMs?: number; delta?: number }>;

/** Options for {@link IdbSimulatorClient.pinch}. */
export type IdbPinchOptions = IdbCallOptions & Readonly<{ durationMs?: number; radius?: number }>;

/** Options for {@link IdbSimulatorClient.pressButton}. */
export type IdbPressButtonOptions = IdbCallOptions &
  Readonly<{ holdMs?: number; count?: number; intervalMs?: number }>;

/** Options for {@link IdbSimulatorClient.typeText}. */
export type IdbTypeTextOptions = IdbCallOptions & Readonly<{ layout?: string }>;

/** Options for {@link IdbSimulatorClient.setOrientation}. */
export type IdbSetOrientationOptions = IdbCallOptions & Readonly<{ confirm?: boolean }>;

/** Options for {@link IdbSimulatorClient.setHingeAngle}. */
export type IdbSetHingeAngleOptions = IdbCallOptions & Readonly<{ confirm?: boolean }>;

const KNOWN_REASONS = new Set<string>(
  Object.values(SIMULATOR_NATIVE_REASONS).map((row) => row.reason),
);

/**
 * The typed `CompanionService` surface over one live companion session. Every method names the
 * RPC it uses, and every failure keeps the dispatch disclosure a caller needs to decide whether
 * the XCTest fallback is safe.
 */
export class IdbSimulatorClient {
  readonly session: IdbCompanionSession;

  constructor(session: IdbCompanionSession) {
    this.session = session;
  }

  /** The simulator this client drives. */
  get udid(): string {
    return this.session.udid;
  }

  /** The companion's own capabilities, cached from its `connect` answer. */
  get info(): IdbCompanionInfo {
    return this.session.info;
  }

  /** The persistent gRPC transport under this client. */
  get client(): GrpcHttp2Client {
    return this.session.client;
  }

  /** Reads the target's description, and optionally its diagnostics blob. */
  async describe(options: IdbDescribeOptions = {}): Promise<IdbTargetDescriptionResponse> {
    const request = encodeIdbTargetDescriptionRequest({
      fetchDiagnostics: options.fetchDiagnostics,
    });
    return await this.unary(
      IDB_METHODS.describe,
      request,
      decodeIdbTargetDescriptionResponse,
      options,
    );
  }

  /** Captures one screenshot as the companion encodes it, without giving it a destination. */
  async screenshot(
    request: IdbScreenshotRequest = {},
    options: IdbCallOptions = {},
  ): Promise<IdbScreenshotResponse> {
    return await this.unary(
      IDB_METHODS.screenshot,
      encodeIdbScreenshotRequest(request),
      decodeIdbScreenshotResponse,
      options,
      DEFAULT_IDB_SCREENSHOT_TIMEOUT_MS,
    );
  }

  /**
   * Sends one ordered HID event sequence over a single stream, so holds and gaps keep the timing
   * the caller asked for. A failure before the first write is `dispatched: 'no'`; any later
   * failure is `dispatched: 'unknown'`, because the companion may have delivered an early event.
   */
  async hidEvents(events: readonly IdbHidEvent[], options: IdbCallOptions = {}): Promise<void> {
    await this.dispatchHidEvents(events, options, false);
  }

  /**
   * Sends one HID sequence. `unsupportedOnInvalidArgument` marks the single-event `pinch` and
   * `shake` calls: Homebrew `idb_companion` 1.1.8 rejects those fields with `INVALID_ARGUMENT`
   * before it executes anything, so `auto` may fall back to XCTest with nothing sent.
   */
  private async dispatchHidEvents(
    events: readonly IdbHidEvent[],
    options: IdbCallOptions,
    unsupportedOnInvalidArgument: boolean,
  ): Promise<void> {
    let wrote = false;
    try {
      const stream = this.session.client.clientStream(IDB_METHODS.hid, {
        timeoutMs: options.timeoutMs ?? hidStreamTimeoutMs(events),
        signal: options.signal,
      });
      for (const event of events) {
        stream.write(encodeIdbHidEvent(event));
        wrote = true;
      }
      stream.end();
      await stream.response;
    } catch (error) {
      const classified = classifyNativeFailure(error, wrote ? 'unknown' : 'no', options.signal);
      if (
        unsupportedOnInvalidArgument &&
        classified instanceof AppError &&
        isInvalidArgumentFailure(classified)
      ) {
        throw unsupportedHidEventError(classified);
      }
      throw classified;
    }
  }

  /** Taps one point: `DOWN`, a hold, then `UP`. */
  async tap(x: number, y: number, options: IdbTapOptions = {}): Promise<void> {
    const hold = seconds(options.holdMs ?? DEFAULT_HOLD_MS);
    await this.hidEvents(
      [
        touchEvent(x, y, IDB_HID_DIRECTIONS.DOWN),
        delayEvent(hold),
        touchEvent(x, y, IDB_HID_DIRECTIONS.UP),
      ],
      options,
    );
  }

  /**
   * Presses one point `count` times over one stream. Consecutive presses are spaced by at least
   * 50 ms, or by `intervalMs` when it is larger. With `doubleTap`, each press is a pair of taps
   * 80 ms apart.
   */
  async pressSeries(x: number, y: number, options: IdbPressSeriesOptions): Promise<void> {
    const presses = requirePositiveCount(options.count, 'pressSeries');
    const hold = seconds(options.holdMs ?? DEFAULT_HOLD_MS);
    const between = seconds(Math.max(SERIES_GAP_MS, options.intervalMs ?? SERIES_GAP_MS));
    const doubleTapGap = seconds(DOUBLE_TAP_GAP_MS);
    const tapsPerPress = options.doubleTap === true ? 2 : 1;
    const events: IdbHidEvent[] = [];
    for (let press = 0; press < presses; press += 1) {
      if (press > 0) events.push(delayEvent(between));
      for (let tap = 0; tap < tapsPerPress; tap += 1) {
        if (tap > 0) events.push(delayEvent(doubleTapGap));
        events.push(
          touchEvent(x, y, IDB_HID_DIRECTIONS.DOWN),
          delayEvent(hold),
          touchEvent(x, y, IDB_HID_DIRECTIONS.UP),
        );
      }
    }
    await this.hidEvents(events, options);
  }

  /** Holds one point for `durationMs`, then releases it. */
  async longPress(
    x: number,
    y: number,
    durationMs: number,
    options: IdbCallOptions = {},
  ): Promise<void> {
    await this.hidEvents(
      [
        touchEvent(x, y, IDB_HID_DIRECTIONS.DOWN),
        delayEvent(seconds(Math.max(0, durationMs))),
        touchEvent(x, y, IDB_HID_DIRECTIONS.UP),
      ],
      options,
    );
  }

  /** Swipes from one point to another over `durationMs`. */
  async swipe(
    from: Readonly<{ x: number; y: number }>,
    to: Readonly<{ x: number; y: number }>,
    options: IdbSwipeOptions = {},
  ): Promise<void> {
    const duration = seconds(options.durationMs ?? DEFAULT_SWIPE_DURATION_MS);
    const swipe: IdbHidEvent = {
      kind: 'swipe',
      swipe: {
        start: { x: from.x, y: from.y },
        end: { x: to.x, y: to.y },
        duration,
        ...(options.delta === undefined ? {} : { delta: options.delta }),
      },
    };
    await this.hidEvents([swipe], options);
  }

  /** Pinches around one center point by `scale`. */
  async pinch(
    center: Readonly<{ x: number; y: number }>,
    scale: number,
    options: IdbPinchOptions = {},
  ): Promise<void> {
    const pinch: IdbHidEvent = {
      kind: 'pinch',
      pinch: {
        center: { x: center.x, y: center.y },
        scale,
        duration: seconds(options.durationMs ?? DEFAULT_PINCH_DURATION_MS),
        ...(options.radius === undefined ? {} : { radius: options.radius }),
      },
    };
    await this.dispatchHidEvents([pinch], options, true);
  }

  /** Presses one hardware button `count` times, with a hold and an inter-press gap. */
  async pressButton(button: IdbHidButtonType, options: IdbPressButtonOptions = {}): Promise<void> {
    const presses =
      options.count === undefined ? 1 : requirePositiveCount(options.count, 'pressButton');
    const hold = seconds(options.holdMs ?? DEFAULT_HOLD_MS);
    const between = seconds(Math.max(SERIES_GAP_MS, options.intervalMs ?? SERIES_GAP_MS));
    const events: IdbHidEvent[] = [];
    for (let press = 0; press < presses; press += 1) {
      if (press > 0) events.push(delayEvent(between));
      events.push(
        buttonEvent(button, IDB_HID_DIRECTIONS.DOWN),
        delayEvent(hold),
        buttonEvent(button, IDB_HID_DIRECTIONS.UP),
      );
    }
    await this.hidEvents(events, options);
  }

  /** Presses the hardware `HOME` button once. */
  async home(options: IdbCallOptions = {}): Promise<void> {
    await this.pressButton(IDB_HID_BUTTON_TYPES.HOME, options);
  }

  /** Opens the app switcher: two `HOME` presses 150 ms apart. */
  async appSwitcher(options: IdbCallOptions = {}): Promise<void> {
    await this.pressButton(IDB_HID_BUTTON_TYPES.HOME, {
      count: 2,
      intervalMs: APP_SWITCHER_GAP_MS,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
    });
  }

  /** Locks the screen and reports the resulting lock state. */
  async lockScreen(options: IdbCallOptions = {}): Promise<IdbLockScreenResponse> {
    return await this.lockScreenAction(IDB_LOCK_SCREEN_ACTIONS.LOCK, options);
  }

  /** Unlocks the screen and reports the resulting lock state. */
  async unlockScreen(options: IdbCallOptions = {}): Promise<IdbLockScreenResponse> {
    return await this.lockScreenAction(IDB_LOCK_SCREEN_ACTIONS.UNLOCK, options);
  }

  /** Reads the screen's lock state without changing it. */
  async lockScreenState(options: IdbCallOptions = {}): Promise<IdbLockScreenResponse> {
    return await this.lockScreenAction(IDB_LOCK_SCREEN_ACTIONS.STATE, options);
  }

  /** Shakes the device. */
  async shake(options: IdbCallOptions = {}): Promise<void> {
    await this.dispatchHidEvents([{ kind: 'shake', shake: {} }], options, true);
  }

  /**
   * Types `text` through HID. A companion whose `hidText` capability is not `true` refuses with
   * `dispatched: 'no'`, so the caller can fall back to the XCTest runner with nothing sent.
   */
  async typeText(text: string, options: IdbTypeTextOptions = {}): Promise<void> {
    if (this.session.info.hidText !== true) {
      throw simulatorNativeError(
        'UNSUPPORTED_OPERATION',
        'This idb_companion cannot send text through HID.',
        {
          reason: SIMULATOR_NATIVE_REASONS.unsupportedOperation.reason,
          dispatched: 'no',
          details: { udid: this.session.udid },
          hint: 'Use the XCTest runner for text input on this companion build.',
        },
      );
    }
    const layout = options.layout;
    await this.hidEvents(
      [{ kind: 'text', text: layout === undefined ? { text } : { text, layout } }],
      options,
    );
  }

  /** Rotates the device, confirming the posture the companion applied. */
  async setOrientation(
    orientation: IdbHidOrientationType,
    options: IdbSetOrientationOptions = {},
  ): Promise<IdbSetOrientationResponse> {
    return await this.unary(
      IDB_METHODS.setOrientation,
      encodeIdbSetOrientationRequest({
        orientation,
        confirm: options.confirm ?? true,
      }),
      decodeIdbSetOrientationResponse,
      options,
    );
  }

  /** Reads the device's current orientation. */
  async getOrientation(options: IdbCallOptions = {}): Promise<IdbGetOrientationResponse> {
    return await this.unary(
      IDB_METHODS.getOrientation,
      encodeIdbGetOrientationRequest({}),
      decodeIdbGetOrientationResponse,
      options,
    );
  }

  /** Reads a foldable device's hinge angle. */
  async hingeAngle(options: IdbCallOptions = {}): Promise<IdbHingeAngleResponse> {
    return await this.unary(
      IDB_METHODS.hingeAngle,
      encodeIdbHingeAngleRequest({}),
      decodeIdbHingeAngleResponse,
      options,
    );
  }

  /** Sets a foldable device's hinge angle, confirming the posture the companion applied. */
  async setHingeAngle(
    angle: number,
    options: IdbSetHingeAngleOptions = {},
  ): Promise<IdbSetHingeAngleResponse> {
    return await this.unary(
      IDB_METHODS.setHingeAngle,
      encodeIdbSetHingeAngleRequest({ angle, confirm: options.confirm ?? true }),
      decodeIdbSetHingeAngleResponse,
      options,
    );
  }

  /** Brings the simulator's window to the front. */
  async focus(options: IdbCallOptions = {}): Promise<void> {
    await this.unary(IDB_METHODS.focus, encodeIdbFocusRequest({}), () => undefined, options);
  }

  private async lockScreenAction(
    action: IdbLockScreenAction,
    options: IdbCallOptions,
  ): Promise<IdbLockScreenResponse> {
    return await this.unary(
      IDB_METHODS.lockScreen,
      encodeIdbLockScreenRequest({ action }),
      decodeIdbLockScreenResponse,
      options,
    );
  }

  private async unary<T>(
    method: IdbMethodPath,
    request: Buffer,
    decode: (bytes: Uint8Array) => T,
    options: IdbCallOptions,
    defaultTimeoutMs: number = DEFAULT_IDB_UNARY_TIMEOUT_MS,
  ): Promise<T> {
    try {
      const response = await this.session.client.unary(method, request, {
        timeoutMs: options.timeoutMs ?? defaultTimeoutMs,
        signal: options.signal,
      });
      return decode(response);
    } catch (error) {
      throw classifyUnaryFailure(error, method, options.signal);
    }
  }
}

/** Creates one typed client over an already-running companion session. */
export function createIdbSimulatorClient(session: IdbCompanionSession): IdbSimulatorClient {
  return new IdbSimulatorClient(session);
}

function seconds(milliseconds: number): number {
  return milliseconds / 1000;
}

function touchEvent(x: number, y: number, direction: IdbHidDirection): IdbHidEvent {
  return {
    kind: 'press',
    press: {
      action: { kind: 'touch', touch: { point: { x, y } } },
      direction,
    },
  };
}

function buttonEvent(button: IdbHidButtonType, direction: IdbHidDirection): IdbHidEvent {
  return {
    kind: 'press',
    press: { action: { kind: 'button', button: { button } }, direction },
  };
}

function delayEvent(durationSeconds: number): IdbHidEvent {
  return { kind: 'delay', delay: { duration: durationSeconds } };
}

/**
 * Keeps the dispatch state the transport proved, and adds the intended one only when the failure
 * arrived without any. A cancellation or abort is never given one: the XCTest fallback must not
 * replay work its caller stopped, and an abort reason that is already typed stays untouched.
 */
function classifyNativeFailure(
  error: unknown,
  dispatched: SimulatorNativeDispatchState,
  signal?: AbortSignal,
): unknown {
  if (isAbortOrCanceled(error, signal)) {
    const reason: unknown = signal?.reason;
    if (reason instanceof AppError) return reason;
    if (error instanceof AppError) return error;
    return createRequestCanceledError(undefined, error);
  }
  if (error instanceof AppError) {
    const disclosure = error.details?.dispatched;
    if (disclosure === 'no' || disclosure === 'unknown' || disclosure === 'yes') return error;
    return simulatorNativeError(error.code, error.message, {
      reason: readReason(error) ?? SIMULATOR_NATIVE_REASONS.grpcError.reason,
      dispatched,
      details: error.details,
      cause: error.cause ?? error,
    });
  }
  return simulatorNativeError(
    'COMMAND_FAILED',
    `The idb_companion request failed: ${errorMessage(error)}`,
    {
      reason: SIMULATOR_NATIVE_REASONS.grpcError.reason,
      dispatched,
      cause: error,
      hint: 'Check that the idb_companion process for this simulator is still running.',
    },
  );
}

/** Whether a failure is an abort or a cancellation, whichever layer raised it. */
function isAbortOrCanceled(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted === true) return true;
  if (isRequestCanceledError(error)) return true;
  return error instanceof Error && error.name === 'AbortError';
}

/**
 * Classifies one unary failure. An older companion that does not implement the RPC answers
 * `UNIMPLEMENTED`; that is a capability gap, not a dispatched attempt, so a caller may fall back.
 */
function classifyUnaryFailure(
  error: unknown,
  method: IdbMethodPath,
  signal?: AbortSignal,
): unknown {
  const classified = classifyNativeFailure(error, 'unknown', signal);
  if (
    !(classified instanceof AppError) ||
    classified.details?.reason !== SIMULATOR_NATIVE_REASONS.grpcError.reason ||
    classified.details?.grpcStatus !== GRPC_STATUS.UNIMPLEMENTED
  ) {
    return classified;
  }
  return simulatorNativeError(
    'UNSUPPORTED_OPERATION',
    `This idb_companion does not implement ${method}.`,
    {
      reason: SIMULATOR_NATIVE_REASONS.unsupportedOperation.reason,
      dispatched: 'no',
      details: classified.details,
      cause: classified.cause ?? classified,
      hint: 'Use the XCTest runner for this operation on this companion build.',
    },
  );
}

/** Requires one whole positive press count, so a NaN or a fraction never reaches the wire. */
function requirePositiveCount(count: number, label: string): number {
  if (!Number.isSafeInteger(count) || count <= 0) {
    throw new AppError('INVALID_ARGS', `${label} count must be a positive whole number`, {
      details: { count: Number.isFinite(count) ? count : String(count) },
      hint: 'Pass a whole number of presses above zero.',
    });
  }
  return count;
}

/**
 * The budget one HID stream needs: every delay, swipe, and pinch duration it sends, plus a 10 s
 * margin for the companion to execute them. A long press series therefore cannot time out while
 * it is still doing the work the caller asked for. Never below the 15 s default.
 */
function hidStreamTimeoutMs(events: readonly IdbHidEvent[]): number {
  let durationMs = 0;
  for (const event of events) {
    if (event.kind === 'delay') durationMs += event.delay.duration * 1000;
    else if (event.kind === 'swipe') durationMs += (event.swipe.duration ?? 0) * 1000;
    else if (event.kind === 'pinch') durationMs += (event.pinch.duration ?? 0) * 1000;
  }
  return Math.max(DEFAULT_IDB_HID_TIMEOUT_MS, Math.ceil(durationMs) + IDB_HID_DURATION_MARGIN_MS);
}

/** Whether a typed gRPC failure is the companion refusing the request's arguments. */
function isInvalidArgumentFailure(error: AppError): boolean {
  return (
    error.details?.reason === SIMULATOR_NATIVE_REASONS.grpcError.reason &&
    error.details?.grpcStatus === GRPC_STATUS.INVALID_ARGUMENT
  );
}

/**
 * Classifies a `pinch` or `shake` refusal as a capability gap. Homebrew `idb_companion` 1.1.8
 * answers `INVALID_ARGUMENT` for those single-event fields before executing anything, so the
 * operation provably reached nothing and `auto` may fall back to XCTest.
 */
function unsupportedHidEventError(failure: AppError): AppError {
  return simulatorNativeError('UNSUPPORTED_OPERATION', failure.message, {
    reason: SIMULATOR_NATIVE_REASONS.unsupportedOperation.reason,
    dispatched: 'no',
    details: failure.details,
    cause: failure.cause ?? failure,
    hint: 'Use the XCTest runner for pinch and shake on this companion build.',
  });
}

function readReason(error: AppError): SimulatorNativeReason | undefined {
  const reason = error.details?.reason;
  if (typeof reason !== 'string' || !KNOWN_REASONS.has(reason)) return undefined;
  return reason as SimulatorNativeReason;
}
