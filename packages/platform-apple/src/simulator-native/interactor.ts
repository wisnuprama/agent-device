import type { DeviceRotation } from '@agent-device/contracts/device';
import type { GesturePlan } from '@agent-device/contracts/gesture-plan-types';
import type {
  Interactor,
  PressPointOptions,
  RunnerContext,
  TypeTextBackendResult,
} from '@agent-device/contracts/interactor-types';
import { singlePointerPlanEndpoints } from '@agent-device/gestures/gesture-plan';
import { emitDiagnostic } from '@agent-device/host-kit/diagnostics';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, createRequestCanceledError } from '@agent-device/kernel/errors';
import type { Point, RawSnapshotNode } from '@agent-device/kernel/snapshot';
import type { EnvMap } from '@agent-device/kernel/source-value';

import { isAppleFoldableSimulator } from '../foldable/orientation.ts';
import {
  getSharedSimulatorNativeController,
  type SimulatorNativeController,
  type SimulatorNativeOperationFamily,
} from './index.ts';
import {
  SIMULATOR_NATIVE_REASONS,
  isSafeToFallbackToXctest,
  simulatorNativeError,
} from './errors.ts';
import type { IdbSimulatorClient } from './idb-client.ts';
import {
  IDB_HID_ORIENTATIONS,
  IDB_POSTURE_CONFIRMATIONS,
  type IdbHidOrientationType,
} from './idb-proto.ts';

/** The pointer may drift this far (px) from the straight line before a swipe stops being linear. */
const LINEAR_PATH_TOLERANCE_PX = 2;

/** A gesture whose end time differs from its last sample by more than this holds at its end. */
const TIMELINE_TOLERANCE_MS = 1;

/** A pinch whose center moves further than this (px) is a two-finger pan, not a pinch. */
const PINCH_CENTER_DRIFT_PX = 2;

/** The smallest span (px) a swipe direction or a pinch ratio can be read from. */
const MIN_SPAN_PX = 1;

/** The hold a long press without its own duration uses, matching the XCTest runner's default. */
const DEFAULT_IOS_LONG_PRESS_MS = 800;

/**
 * How the native interactor serves each {@link Interactor} method:
 *
 * - `native`: an explicit handler below tries the companion under the control lease and falls back
 *   to `base` only when that is safe.
 * - `arbitrated`: runs on `base` under the control lease, so a human holding the simulator refuses
 *   it before anything is dispatched.
 * - `observation`: runs on `base` and counts as a fresh observation for the lease.
 * - `readonly`: reads the device and passes through to `base` unchanged.
 *
 * The map names every key of `Interactor`, so a method added there fails to compile until it is
 * routed here; no new mutation can reach `base` without the lease by accident.
 */
type InteractorMethodRoute = 'native' | 'arbitrated' | 'observation' | 'readonly';

const INTERACTOR_METHOD_ROUTES = {
  open: 'arbitrated',
  openDevice: 'arbitrated',
  close: 'arbitrated',
  tap: 'native',
  pressPoint: 'native',
  alternateClick: 'arbitrated',
  tapRef: 'arbitrated',
  tapElementSelector: 'arbitrated',
  doubleTap: 'native',
  longPress: 'native',
  appState: 'readonly',
  hover: 'arbitrated',
  hoverRef: 'arbitrated',
  // The runner books its text-entry tap witness on focus, which the next `type` confirms.
  focus: 'arbitrated',
  // The runner confirms the focused text input (`TextEntryFocusNotConfirmed`, `textEntryRoute`);
  // the native path confirms it from the AX tree before it sends the first key, and verifies the
  // value after it. A field it cannot confirm stays on the runner.
  type: 'native',
  fill: 'arbitrated',
  fillRef: 'arbitrated',
  scroll: 'arbitrated',
  screenshot: 'observation',
  setViewport: 'arbitrated',
  snapshot: 'observation',
  readTextAtPoint: 'readonly',
  findText: 'readonly',
  gestureViewport: 'readonly',
  readDisplayDensity: 'readonly',
  back: 'arbitrated',
  home: 'native',
  setOrientation: 'native',
  unlockOrientation: 'arbitrated',
  performGesture: 'native',
  appSwitcher: 'native',
  tvRemote: 'arbitrated',
  actionButton: 'arbitrated',
  shake: 'native',
  lockScreen: 'native',
  unlockScreen: 'native',
  lockScreenStatus: 'readonly',
  volumeUp: 'arbitrated',
  volumeDown: 'arbitrated',
  power: 'arbitrated',
  mute: 'arbitrated',
  sleep: 'arbitrated',
  wake: 'arbitrated',
  mediaPlayPause: 'arbitrated',
  mediaNext: 'arbitrated',
  mediaPrevious: 'arbitrated',
  mediaRewind: 'arbitrated',
  mediaFastForward: 'arbitrated',
  keyboardStatus: 'readonly',
  keyboardDismiss: 'arbitrated',
  keyboardEnter: 'arbitrated',
  readClipboard: 'readonly',
  writeClipboard: 'arbitrated',
  setSetting: 'arbitrated',
  readSetting: 'readonly',
  readAlert: 'readonly',
  awaitAlert: 'readonly',
  acceptAlert: 'arbitrated',
  dismissAlert: 'arbitrated',
} as const satisfies Record<keyof Interactor, InteractorMethodRoute>;

type InteractorMethodsRoutedAs<Route extends InteractorMethodRoute> = {
  [
    Method in keyof typeof INTERACTOR_METHOD_ROUTES
  ]: (typeof INTERACTOR_METHOD_ROUTES)[Method] extends Route ? Method : never;
}[keyof typeof INTERACTOR_METHOD_ROUTES];

/** The methods with an explicit native handler; each names the operation family it degrades. */
type NativeMethod = InteractorMethodsRoutedAs<'native'>;

/** Interactor methods that change the device and have no native route. */
const ARBITRATED_BASE_METHODS = (
  Object.keys(INTERACTOR_METHOD_ROUTES) as (keyof typeof INTERACTOR_METHOD_ROUTES)[]
).filter(
  (method): method is InteractorMethodsRoutedAs<'arbitrated'> =>
    INTERACTOR_METHOD_ROUTES[method] === 'arbitrated',
);

/** A press series spaced closer than this (ms) keeps the runner's own timing. */
const MIN_NATIVE_PRESS_INTERVAL_MS = 50;

/**
 * The confirmations that mean the requested orientation was applied. A companion answers
 * `UNOBSERVABLE` whenever the foreground app controls its interface orientation, and an older one
 * answers `UNSPECIFIED`; both still applied the device orientation.
 */
const APPLIED_ORIENTATION_CONFIRMATIONS: ReadonlySet<number> = new Set<number>([
  IDB_POSTURE_CONFIRMATIONS.APPLIED,
  IDB_POSTURE_CONFIRMATIONS.UNOBSERVABLE,
  IDB_POSTURE_CONFIRMATIONS.UNSPECIFIED,
]);

const NATIVE_ORIENTATIONS: Readonly<Record<DeviceRotation, IdbHidOrientationType>> = {
  portrait: IDB_HID_ORIENTATIONS.PORTRAIT,
  'portrait-upside-down': IDB_HID_ORIENTATIONS.PORTRAIT_UPSIDE_DOWN,
  'landscape-left': IDB_HID_ORIENTATIONS.LANDSCAPE_LEFT,
  'landscape-right': IDB_HID_ORIENTATIONS.LANDSCAPE_RIGHT,
};

type PointerResult = Record<string, unknown> | void;

type NativeMutationOptions = Readonly<{
  /** Answers true when this call must stay on the base path; it runs inside the lease. */
  skipNative?: () => Promise<boolean>;
}>;

/**
 * Wraps `base` so a local iPhone or iPad simulator serves taps, presses, swipes, pinches,
 * hardware buttons, lock, shake, rotation, and confirmed text entry through the bundled
 * `idb_companion`. Text entry reaches the companion only when the AX tree confirms one focused,
 * non-secure text input and the text is printable ASCII; every other entry, `fill`, and `focus`
 * stay on `base`, which books the runner's text-entry witness and clears the field. A foldable
 * simulator stays on `base`, which maps the lit panel. Every mutation runs under the control
 * lease, so a human holding the simulator refuses the call before anything is dispatched. A native
 * attempt falls back to `base` only when it proved it reached nothing and the companion was
 * unavailable (see `isSafeToFallbackToXctest`); an attempt that may have landed, a canceled one, or
 * one a human interrupted is never replayed (ADR 0005, ADR 0011). Under `auto`, a family of native
 * calls that failed repeatedly on one simulator is degraded, and later calls of it go to `base`
 * directly. Any device the controller cannot serve gets `base` itself.
 */
export function iosSimulatorNativeInteractor(
  base: Interactor,
  device: DeviceInfo,
  ctx: RunnerContext,
  env: Readonly<EnvMap>,
  options: { controller?: SimulatorNativeController } = {},
): Interactor {
  const controller = options.controller ?? getSharedSimulatorNativeController(env);
  if (!controller.isEligible(device)) return base;
  const { arbitrator } = controller;

  /** Runs `task` on `base` under the control lease, with no native dispatch. */
  const withArbitratedBase = async <T>(task: () => Promise<T>): Promise<T> =>
    await arbitrator.runAgentMutation(device.id, async () => await task(), {
      signal: ctx.signal,
    });

  /**
   * Refuses the XCTest fallback when the request was canceled or a human took or held control
   * while the native attempt ran, so neither ever falls through to a second dispatch path.
   */
  const assertFallbackAllowed = (leaseSignal: AbortSignal): void => {
    if (leaseSignal.aborted) throw abortError(leaseSignal);
    const lease = arbitrator.getLease(device.id);
    if (lease.state !== 'agent' || lease.requiresFreshObservation) {
      arbitrator.assertAgentCanMutate(device.id);
    }
  };

  const withNativeMutation = async <T>(
    action: NativeMethod,
    nativeFn: (client: IdbSimulatorClient, signal: AbortSignal) => Promise<T>,
    fallbackFn: () => Promise<T>,
    mutationOptions: NativeMutationOptions = {},
  ): Promise<T> =>
    await arbitrator.runAgentMutation(
      device.id,
      async (leaseSignal) => {
        const fallback = async (): Promise<T> => {
          assertFallbackAllowed(leaseSignal);
          return await fallbackFn();
        };
        if (mutationOptions.skipNative && (await mutationOptions.skipNative())) {
          return await fallback();
        }
        const family = operationFamilyOf(action);
        if (controller.isOperationFamilyDegraded(device.id, family)) {
          emitDiagnostic({
            level: 'debug',
            phase: 'ios_simulator_native_fallback',
            data: { action, deviceId: device.id, reason: 'family_degraded', family },
          });
          return await fallback();
        }
        let client: IdbSimulatorClient | undefined;
        try {
          client = await controller.tryGetClient(device, { signal: leaseSignal });
        } catch (error) {
          if (!leaseSignal.aborted) controller.recordOperationFailure(device.id, family, error);
          throw error;
        }
        if (client === undefined) return await fallback();
        try {
          const result = await nativeFn(client, leaseSignal);
          controller.recordOperationSuccess(device.id, family);
          return result;
        } catch (error) {
          if (leaseSignal.aborted) throw interruptedWrite(error, leaseSignal);
          // The failing call itself never replays; only later calls skip a degraded family. An
          // operation the companion cannot perform at all is not a channel failure, so it does
          // not count toward degrading the family.
          if (!isUnsupportedCapability(error)) {
            controller.recordOperationFailure(device.id, family, error);
          }
          if (!isSafeToFallbackToXctest(error)) throw error;
          emitDiagnostic({
            level: 'debug',
            phase: 'ios_simulator_native_fallback',
            data: { action, deviceId: device.id, reason: describeReason(error) },
          });
          return await fallback();
        }
      },
      { signal: ctx.signal },
    );

  const isFoldable = async () => await isAppleFoldableSimulator(device, ctx.signal);
  const unlessFoldable: NativeMutationOptions = { skipNative: isFoldable };

  const nativePress = async (point: Point, pressOptions: PressPointOptions) =>
    await withNativeMutation<PointerResult>(
      'pressPoint',
      async (client, signal) => {
        if (pressOptions.count === 1 && !pressOptions.doubleTap) {
          if (pressOptions.holdMs > 0) {
            await client.longPress(point.x, point.y, pressOptions.holdMs, { signal });
          } else {
            await client.tap(point.x, point.y, { signal });
          }
          return {};
        }
        await client.pressSeries(point.x, point.y, {
          count: pressOptions.count,
          holdMs: pressOptions.holdMs,
          intervalMs: pressOptions.intervalMs,
          doubleTap: pressOptions.doubleTap,
          signal,
        });
        return {};
      },
      async () => await base.pressPoint!(point, pressOptions),
      unlessFoldable,
    );

  const nativeGesture = async (plan: GesturePlan) => {
    const route = planNativeGesture(plan);
    if (route === undefined) {
      return await withArbitratedBase(async () => await base.performGesture!(plan));
    }
    return await withNativeMutation<PointerResult>(
      'performGesture',
      async (client, signal) => {
        if (route.kind === 'swipe') {
          await client.swipe(route.from, route.to, { durationMs: plan.durationMs, signal });
        } else {
          await client.pinch(route.center, route.scale, {
            durationMs: plan.durationMs,
            radius: route.radius,
            signal,
          });
        }
        return {};
      },
      async () => await base.performGesture!(plan),
      unlessFoldable,
    );
  };

  const interactor: Interactor = {
    ...base,
    tap: async (x, y) =>
      await withNativeMutation<PointerResult>(
        'tap',
        async (client, signal) => {
          await client.tap(x, y, { signal });
          return {};
        },
        async () => await base.tap(x, y),
        unlessFoldable,
      ),
    setOrientation: async (orientation) =>
      await withNativeMutation(
        'setOrientation',
        async (client, signal) => {
          const response = await client.setOrientation(NATIVE_ORIENTATIONS[orientation], {
            confirm: true,
            signal,
          });
          if (!APPLIED_ORIENTATION_CONFIRMATIONS.has(response.confirmation)) {
            throw unconfirmedError(device, 'orientation', orientation);
          }
          return { orientation };
        },
        async () => await base.setOrientation(orientation),
        unlessFoldable,
      ),
    snapshot: async (snapshotOptions) => {
      const startedGeneration = arbitrator.beginObservation(device.id);
      const result = await base.snapshot(snapshotOptions);
      arbitrator.recordFreshObservation(device.id, startedGeneration);
      return result;
    },
    screenshot: async (outPath, screenshotOptions) => {
      const startedGeneration = arbitrator.beginObservation(device.id);
      const result = await base.screenshot(outPath, screenshotOptions);
      arbitrator.recordFreshObservation(device.id, startedGeneration);
      return result;
    },
  };

  for (const method of ARBITRATED_BASE_METHODS) {
    const baseMethod = base[method] as ((...args: unknown[]) => Promise<unknown>) | undefined;
    if (typeof baseMethod !== 'function') continue;
    const bound = baseMethod.bind(base);
    (interactor as Record<string, unknown>)[method] = async (...args: unknown[]) =>
      await withArbitratedBase(async () => await bound(...args));
  }

  if (base.pressPoint) {
    const basePressPoint = base.pressPoint.bind(base);
    interactor.pressPoint = async (point, pressOptions) => {
      if (!isNativePress(pressOptions)) {
        return await withArbitratedBase(async () => await basePressPoint(point, pressOptions));
      }
      return await nativePress(point, pressOptions);
    };
  }
  if (base.doubleTap) {
    const baseDoubleTap = base.doubleTap.bind(base);
    interactor.doubleTap = async (x, y) =>
      await withNativeMutation<PointerResult>(
        'doubleTap',
        async (client, signal) => {
          await client.pressSeries(x, y, { count: 1, doubleTap: true, signal });
          return {};
        },
        async () => await baseDoubleTap(x, y),
        unlessFoldable,
      );
  }
  interactor.longPress = async (x, y, durationMs) =>
    await withNativeMutation<PointerResult>(
      'longPress',
      async (client, signal) => {
        await client.longPress(x, y, durationMs ?? DEFAULT_IOS_LONG_PRESS_MS, { signal });
        return {};
      },
      async () => await base.longPress(x, y, durationMs),
      unlessFoldable,
    );
  if (base.performGesture) interactor.performGesture = nativeGesture;
  if (base.home) {
    const baseHome = base.home.bind(base);
    interactor.home = async () =>
      await withNativeMutation(
        'home',
        async (client, signal) => await client.home({ signal }),
        async () => await baseHome(),
        unlessFoldable,
      );
  }
  if (base.appSwitcher) {
    const baseAppSwitcher = base.appSwitcher.bind(base);
    interactor.appSwitcher = async () =>
      await withNativeMutation(
        'appSwitcher',
        async (client, signal) => await client.appSwitcher({ signal }),
        async () => await baseAppSwitcher(),
        unlessFoldable,
      );
  }
  if (base.lockScreen) {
    const baseLockScreen = base.lockScreen.bind(base);
    interactor.lockScreen = async () =>
      await withNativeMutation(
        'lockScreen',
        async (client, signal) => {
          const response = await client.lockScreen({ signal });
          if (!response.locked) throw unconfirmedError(device, 'lock state', 'locked');
        },
        async () => await baseLockScreen(),
        unlessFoldable,
      );
  }
  if (base.unlockScreen) {
    const baseUnlockScreen = base.unlockScreen.bind(base);
    interactor.unlockScreen = async () =>
      await withNativeMutation(
        'unlockScreen',
        async (client, signal) => {
          const response = await client.unlockScreen({ signal });
          if (response.locked) throw unconfirmedError(device, 'lock state', 'unlocked');
        },
        async () => await baseUnlockScreen(),
        unlessFoldable,
      );
  }
  if (base.shake) {
    const baseShake = base.shake.bind(base);
    interactor.shake = async () =>
      await withNativeMutation(
        'shake',
        async (client, signal) => await client.shake({ signal }),
        async () => await baseShake(),
        unlessFoldable,
      );
  }
  // Text entry chooses its route before the first key: the AX tree must confirm one focused,
  // non-secure text input, and the text must be plain printable ASCII. A route that cannot be
  // confirmed stays on `base`, so the runner books the same witness it always did. Once a key is
  // sent the attempt is never replayed; the read-back in `nativeFn` fails the call as unverified.
  interactor.type = async (text, delayMs) => {
    let beforeValue: string | undefined;
    return await withNativeMutation<TypeTextBackendResult | void>(
      'type',
      async (client, signal) => {
        await client.typeText(text, { signal });
        const after = await readFocusedTextEntry(base, ctx).catch(() => undefined);
        if (
          beforeValue === undefined ||
          after === undefined ||
          !textShowsEntry(beforeValue, after.value, text)
        ) {
          throw textEntryUnverifiedError(device, text, after?.value.length ?? 0);
        }
        return undefined;
      },
      async () => (delayMs === undefined ? await base.type(text) : await base.type(text, delayMs)),
      {
        skipNative: async () => {
          beforeValue = undefined;
          if ((delayMs ?? 0) > 0 || !isHidPlainAscii(text)) return true;
          if (await isFoldable()) return true;
          const focused = await readFocusedTextEntry(base, ctx).catch(() => undefined);
          if (focused === undefined) return true;
          beforeValue = focused.value;
          return false;
        },
      },
    );
  };
  return interactor;
}

/**
 * A press the companion can serve whole: a primary-button press with no runner-side admission, no
 * jitter, and, for a series, presses spaced far enough apart. The runner keeps jitter, a fast or
 * zero-interval series, and the step results it reports for them.
 */
function isNativePress(options: PressPointOptions): boolean {
  if (options.button !== 'primary' || options.coordinateTapTextInputEvidence !== undefined) {
    return false;
  }
  if (options.jitterPx > 0) return false;
  return options.count <= 1 || options.intervalMs >= MIN_NATIVE_PRESS_INTERVAL_MS;
}

/** The circuit-breaker family a native method counts toward. */
function operationFamilyOf(action: NativeMethod): SimulatorNativeOperationFamily {
  return action === 'setOrientation' ? 'orientation' : 'hid';
}

type NativeGestureRoute =
  | Readonly<{ kind: 'swipe'; from: Point; to: Point }>
  | Readonly<{ kind: 'pinch'; center: Point; scale: number; radius: number }>;

/**
 * Maps a portable plan onto one companion HID event, or answers `undefined` when the plan needs
 * what only the runner reproduces: an edge or Split View origin, a curved or paced path, a hold at
 * the end (`endpoint-hold` keeps the runner's exact hold and release timing), or a two-finger move
 * that is not a pinch.
 */
function planNativeGesture(plan: GesturePlan): NativeGestureRoute | undefined {
  if (plan.topology === 'single') {
    if (plan.executionProfile !== 'timed-pan') return undefined;
    if (plan.contactOrigin !== undefined) return undefined;
    const [{ samples }] = plan.pointers;
    if (!isUniformLinearPath(samples, plan.durationMs)) return undefined;
    const { start, end } = singlePointerPlanEndpoints(plan);
    return { kind: 'swipe', from: start, to: end };
  }
  if (plan.intent !== 'pinch') return undefined;
  const [first, second] = plan.pointers;
  const startA = first.samples[0]?.point;
  const startB = second.samples[0]?.point;
  const endA = first.samples.at(-1)?.point;
  const endB = second.samples.at(-1)?.point;
  if (!startA || !startB || !endA || !endB) return undefined;
  const startSpan = distance(startA, startB);
  const endSpan = distance(endA, endB);
  if (startSpan < MIN_SPAN_PX || endSpan < MIN_SPAN_PX) return undefined;
  const startCenter = midpoint(startA, startB);
  const endCenter = midpoint(endA, endB);
  if (distance(startCenter, endCenter) > PINCH_CENTER_DRIFT_PX) return undefined;
  return { kind: 'pinch', center: startCenter, scale: endSpan / startSpan, radius: startSpan / 2 };
}

/** Whether every sample sits where a constant-speed straight swipe over `durationMs` would put it. */
function isUniformLinearPath(
  samples: readonly Readonly<{ offsetMs: number; point: Point }>[],
  durationMs: number,
): boolean {
  const first = samples[0];
  const last = samples.at(-1);
  if (!first || !last || samples.length < 2) return false;
  if (Math.abs(first.offsetMs) > TIMELINE_TOLERANCE_MS) return false;
  if (Math.abs(last.offsetMs - durationMs) > TIMELINE_TOLERANCE_MS) return false;
  const length = distance(first.point, last.point);
  if (length < MIN_SPAN_PX) return false;
  return samples.every((sample) => {
    const progress = durationMs <= 0 ? 1 : sample.offsetMs / durationMs;
    const expected = {
      x: first.point.x + (last.point.x - first.point.x) * progress,
      y: first.point.y + (last.point.y - first.point.y) * progress,
    };
    return distance(expected, sample.point) <= LINEAR_PATH_TOLERANCE_PX;
  });
}

function distance(a: Point, b: Point): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function midpoint(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

/** The native text-entry facts the AX tree must show: one field, focused, editable, not secure. */
const TEXT_ENTRY_NODE_TYPES: ReadonlySet<string> = new Set<string>([
  'TextField',
  'TextView',
  'SearchField',
]);

/**
 * Reads the text entry the AX tree reports as focused. Answers `undefined` when the tree is
 * unavailable, no field or more than one field has focus, or the focused field is secure: each of
 * those keeps the command on the runner rather than guessing.
 */
async function readFocusedTextEntry(
  base: Interactor,
  ctx: RunnerContext,
): Promise<Readonly<{ value: string }> | undefined> {
  const result = await base.snapshot({
    ...(ctx.appBundleId === undefined ? {} : { appBundleId: ctx.appBundleId }),
    ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
  });
  if (!('nodes' in result) || !Array.isArray(result.nodes)) return undefined;
  const focused = result.nodes.filter((node) => node.focused === true && isTextEntryNode(node));
  if (focused.length !== 1) return undefined;
  return { value: focused[0]?.value ?? '' };
}

function isTextEntryNode(node: RawSnapshotNode): boolean {
  if (node.password === true || node.type === 'SecureTextField') return false;
  return (
    node.editable === true || (node.type !== undefined && TEXT_ENTRY_NODE_TYPES.has(node.type))
  );
}

/**
 * Whether HID text can carry this entry as typed keys. Printable ASCII has one key per character
 * on every layout; a newline is a key press with different semantics, and any other code point
 * needs the layout or the pasteboard, so those stay on the runner.
 */
function isHidPlainAscii(text: string): boolean {
  if (text.length === 0) return false;
  for (const character of text) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint < 0x20 || codePoint > 0x7e) return false;
  }
  return true;
}

/**
 * Whether the field now shows the entry. The value may carry a formatter, autocapitalization, or
 * inserted spaces, so letters and digits are compared without them; the value must also have
 * changed, so a no-op entry never passes. A punctuation-only entry can only be checked by the
 * change itself.
 */
function textShowsEntry(before: string, after: string, text: string): boolean {
  if (after === before) return false;
  const wanted = comparableEntryText(text);
  if (wanted.length === 0) return true;
  return comparableEntryText(after).includes(wanted);
}

function comparableEntryText(value: string): string {
  return value.toLowerCase().replaceAll(/[^\p{L}\p{N}]+/gu, '');
}

function textEntryUnverifiedError(
  device: DeviceInfo,
  entered: string,
  observedValueLength: number,
): AppError {
  return simulatorNativeError(
    'COMMAND_FAILED',
    'The native text entry could not be verified on the focused field.',
    {
      reason: SIMULATOR_NATIVE_REASONS.textEntryUnverified.reason,
      dispatched: 'unknown',
      details: {
        deviceId: device.id,
        enteredLength: Array.from(entered).length,
        observedValueLength,
      },
      hint: 'The text may have landed. Read the focused field before you type again.',
    },
  );
}

/** Whether a typed failure says the companion build cannot perform the operation at all. */
function isUnsupportedCapability(error: unknown): boolean {
  return (
    error instanceof AppError &&
    error.details?.reason === SIMULATOR_NATIVE_REASONS.unsupportedOperation.reason &&
    error.details.dispatched === 'no'
  );
}

function describeReason(error: unknown): string | undefined {
  if (!(error instanceof AppError)) return undefined;
  const reason = error.details?.reason;
  return typeof reason === 'string' ? reason : undefined;
}

/** The reason a lease signal aborted, as the error a caller sees. */
function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : createRequestCanceledError();
}

/**
 * The failure of a native write the lease signal interrupted. The write may already have reached
 * the device, so a typed refusal that claims `dispatched: 'no'` is widened to `unknown`.
 */
function interruptedWrite(error: unknown, signal: AbortSignal): unknown {
  const reason = abortError(signal);
  const failure = error === signal.reason ? reason : error;
  if (!(failure instanceof AppError) || failure.details?.dispatched !== 'no') return failure;
  return new AppError(
    failure.code,
    failure.message,
    { ...failure.details, dispatched: 'unknown' },
    failure,
  );
}

/**
 * The companion answered, but not with the state that was asked for. It may have landed, so this
 * never falls back: a second dispatch would act on a device the first already changed.
 */
function unconfirmedError(device: DeviceInfo, what: string, wanted: string): AppError {
  return simulatorNativeError(
    'COMMAND_FAILED',
    `idb_companion did not confirm the requested ${what} (${wanted}).`,
    {
      reason: SIMULATOR_NATIVE_REASONS.grpcError.reason,
      dispatched: 'unknown',
      details: { deviceId: device.id, requested: wanted },
      hint: 'Take a snapshot or screenshot to see the device, then retry.',
    },
  );
}
