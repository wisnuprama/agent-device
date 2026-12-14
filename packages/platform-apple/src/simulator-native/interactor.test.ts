import { afterEach, describe, expect, it, vi } from 'vitest';

import type { GesturePlan } from '@agent-device/contracts/gesture-plan-types';
import type {
  Interactor,
  PressPointOptions,
  RunnerContext,
} from '@agent-device/contracts/interactor-types';
import type { DeviceInfo } from '@agent-device/kernel/device';
import { createRequestCanceledError, isRequestCanceledError } from '@agent-device/kernel/errors';
import type { EnvMap } from '@agent-device/kernel/source-value';

import { isAppleFoldableSimulator } from '../foldable/orientation.ts';
import {
  IdbCompanionManager,
  type IdbCompanionExit,
  type IdbCompanionProcessHandle,
} from './companion-manager.ts';
import { SIMULATOR_NATIVE_REASONS, simulatorNativeError } from './errors.ts';
import type { IdbSimulatorClient } from './idb-client.ts';
import {
  IDB_HID_BUTTON_TYPES,
  IDB_HID_DIRECTIONS,
  IDB_HID_ORIENTATIONS,
  IDB_LOCK_SCREEN_ACTIONS,
  IDB_METHODS,
  IDB_POSTURE_CONFIRMATIONS,
} from './idb-proto.ts';
import { DEGRADATION_FAILURE_THRESHOLD, SimulatorNativeController } from './index.ts';
import { iosSimulatorNativeInteractor } from './interactor.ts';
import {
  expectAppErrorRejection,
  startMockIdbServer,
  type MockIdbServerHandle,
  type MockIdbServerOptions,
} from './mock-idb-server.fixtures.ts';

vi.mock('../foldable/orientation.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../foldable/orientation.ts')>();
  return { ...actual, isAppleFoldableSimulator: vi.fn(async () => false) };
});

const DEVICE: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'SIM-UDID-1',
  name: 'iPhone 16',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
};

const VIEWPORT = { x: 0, y: 0, width: 400, height: 800 };

const servers: MockIdbServerHandle[] = [];
const managers: IdbCompanionManager[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.shutdown().catch(ignoreError);
  await Promise.all(servers.splice(0).map(async (server) => await server.close()));
});

type FakeCompanion = Readonly<{ handle: IdbCompanionProcessHandle }>;

function createFakeCompanion(server: MockIdbServerHandle): FakeCompanion {
  const listeners = new Set<(line: string) => void>();
  const pendingLines: string[] = [];
  const exitGate = Promise.withResolvers<IdbCompanionExit>();
  let alive = true;

  const emit = (line: string): void => {
    if (listeners.size === 0) {
      pendingLines.push(line);
      return;
    }
    for (const listener of listeners) listener(line);
  };
  const finish = (exit: IdbCompanionExit): void => {
    if (!alive) return;
    alive = false;
    exitGate.resolve(Object.freeze(exit));
  };

  const handle: IdbCompanionProcessHandle = Object.freeze({
    pid: 4_242,
    onStdoutLine: (listener) => {
      listeners.add(listener);
      const queued = pendingLines.splice(0);
      for (const line of queued) listener(line);
      return () => {
        listeners.delete(listener);
      };
    },
    exited: exitGate.promise,
    signal: (signal) => finish({ code: null, signal }),
    isAlive: () => alive,
  });

  emit(
    JSON.stringify(
      server.endpoint.kind === 'tcp'
        ? { grpc_port: server.endpoint.port, grpc_bind_addresses: ['127.0.0.1'] }
        : { grpc_path: server.endpoint.socketPath },
    ),
  );
  return { handle };
}

function createBaseInteractor(): Interactor {
  return {
    open: vi.fn(async () => undefined),
    openDevice: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    tap: vi.fn(async () => undefined),
    pressPoint: vi.fn(async () => undefined),
    tapElementSelector: vi.fn(async () => undefined),
    doubleTap: vi.fn(async () => undefined),
    longPress: vi.fn(async () => undefined),
    focus: vi.fn(async () => undefined),
    type: vi.fn(async () => undefined),
    fill: vi.fn(async () => undefined),
    scroll: vi.fn(async () => undefined),
    screenshot: vi.fn(async () => undefined),
    snapshot: vi.fn(async () => ({}) as Awaited<ReturnType<Interactor['snapshot']>>),
    back: vi.fn(async () => undefined),
    setOrientation: vi.fn(async () => undefined),
    performGesture: vi.fn(async () => undefined),
    home: vi.fn(async () => undefined),
    appSwitcher: vi.fn(async () => undefined),
    lockScreen: vi.fn(async () => undefined),
    unlockScreen: vi.fn(async () => undefined),
    shake: vi.fn(async () => undefined),
    keyboardDismiss: vi.fn(async () => ({ kind: 'mechanism' as const, dismissed: true })),
    keyboardEnter: vi.fn(async () => ({ kind: 'visibility-echo' as const, visible: false })),
    setSetting: vi.fn(async () => undefined),
    writeClipboard: vi.fn(async () => undefined),
    readAlert: vi.fn(async () => ({})),
    awaitAlert: vi.fn(async () => ({})),
    acceptAlert: vi.fn(async () => ({})),
    dismissAlert: vi.fn(async () => ({})),
  };
}

type Harness = Readonly<{
  server: MockIdbServerHandle;
  manager: IdbCompanionManager;
  controller: SimulatorNativeController;
  base: Interactor;
  interactor: Interactor;
}>;

async function createHarness(
  options: Readonly<{
    serverOptions?: MockIdbServerOptions;
    env?: Readonly<EnvMap>;
  }> = {},
): Promise<Harness> {
  const server = await startMockIdbServer({ transport: 'tcp', ...options.serverOptions });
  servers.push(server);
  const fake = createFakeCompanion(server);
  const manager = new IdbCompanionManager({
    env: options.env ?? {},
    transport: 'tcp',
    deps: {
      resolveBinary: async () => ({ path: '/mock/idb_companion', source: 'env' }),
      spawnCompanion: () => fake.handle,
      createSocketDirectory: async () => '/mock-sockets',
      removeSocketDirectory: async () => {},
    },
  });
  managers.push(manager);
  const controller = new SimulatorNativeController({ env: options.env ?? {}, manager });
  const base = createBaseInteractor();
  const interactor = iosSimulatorNativeInteractor(
    base,
    DEVICE,
    {} as RunnerContext,
    {},
    { controller },
  );
  return { server, manager, controller, base, interactor };
}

function pressOptions(overrides: Partial<PressPointOptions> = {}): PressPointOptions {
  return {
    button: 'primary',
    count: 1,
    intervalMs: 0,
    holdMs: 0,
    jitterPx: 0,
    doubleTap: false,
    ...overrides,
  };
}

function swipePlan(executionProfile: 'timed-pan' | 'endpoint-hold' = 'timed-pan'): GesturePlan {
  return {
    topology: 'single',
    intent: 'pan',
    executionProfile,
    durationMs: 400,
    viewport: VIEWPORT,
    pointers: [
      {
        pointerId: 0,
        samples: [
          { offsetMs: 0, point: { x: 100, y: 400 } },
          { offsetMs: 200, point: { x: 100, y: 300 } },
          { offsetMs: 400, point: { x: 100, y: 200 } },
        ],
      },
    ],
  };
}

function pinchPlan(): GesturePlan {
  return {
    topology: 'multi',
    intent: 'pinch',
    durationMs: 600,
    viewport: VIEWPORT,
    pointers: [
      {
        pointerId: 0,
        samples: [
          { offsetMs: 0, point: { x: 80, y: 200 } },
          { offsetMs: 600, point: { x: 60, y: 200 } },
        ],
      },
      {
        pointerId: 1,
        samples: [
          { offsetMs: 0, point: { x: 120, y: 200 } },
          { offsetMs: 600, point: { x: 140, y: 200 } },
        ],
      },
    ],
  };
}

describe('eligible local iOS simulator routes mutations through idb_companion', () => {
  it('routes tap through the companion', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.tap(120, 340);

    expect(base.tap).not.toHaveBeenCalled();
    expect(server.recordedHidEvents).toHaveLength(3);
    expect(server.recordedHidEvents[0]).toMatchObject({
      kind: 'press',
      press: { direction: IDB_HID_DIRECTIONS.DOWN },
    });
    expect(server.recordedHidEvents[2]).toMatchObject({
      kind: 'press',
      press: { direction: IDB_HID_DIRECTIONS.UP },
    });
  });

  it('routes focus to base under the lease so the runner books its text-entry tap', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.focus(10, 20);

    expect(base.focus).toHaveBeenCalledWith(10, 20);
    expect(server.recordedCalls).toHaveLength(0);
  });

  it('routes a single pressPoint tap through the companion', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.pressPoint!({ x: 11, y: 22 }, pressOptions());

    expect(base.pressPoint).not.toHaveBeenCalled();
    expect(server.recordedHidEvents).toHaveLength(3);
  });

  it('routes a single pressPoint long hold through the companion', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.pressPoint!({ x: 11, y: 22 }, pressOptions({ holdMs: 750 }));

    expect(base.pressPoint).not.toHaveBeenCalled();
    expect(server.recordedHidEvents[1]).toMatchObject({ kind: 'delay', delay: { duration: 0.75 } });
  });

  it('routes a three-press pressPoint series through the companion', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.pressPoint!({ x: 5, y: 6 }, pressOptions({ count: 3, intervalMs: 120 }));

    expect(base.pressPoint).not.toHaveBeenCalled();
    expect(server.recordedHidEvents).toHaveLength(11);
  });

  it('routes a doubleTap pressPoint through the companion', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.pressPoint!({ x: 5, y: 6 }, pressOptions({ doubleTap: true }));

    expect(base.pressPoint).not.toHaveBeenCalled();
    expect(server.recordedHidEvents).toHaveLength(7);
  });

  it('routes doubleTap through the companion', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.doubleTap!(7, 8);

    expect(base.doubleTap).not.toHaveBeenCalled();
    expect(server.recordedHidEvents).toHaveLength(7);
  });

  it('routes longPress through the companion', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.longPress(50, 60, 750);

    expect(base.longPress).not.toHaveBeenCalled();
    expect(server.recordedHidEvents[1]).toMatchObject({ kind: 'delay', delay: { duration: 0.75 } });
  });

  it('routes home through the companion', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.home!();

    expect(base.home).not.toHaveBeenCalled();
    expect(server.recordedHidEvents).toHaveLength(3);
    expect(server.recordedHidEvents[0]).toMatchObject({
      kind: 'press',
      press: { action: { kind: 'button', button: { button: IDB_HID_BUTTON_TYPES.HOME } } },
    });
  });

  it('routes appSwitcher through the companion', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.appSwitcher!();

    expect(base.appSwitcher).not.toHaveBeenCalled();
    expect(server.recordedHidEvents).toHaveLength(7);
  });

  it('routes lockScreen through the companion', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.lockScreen!();

    expect(base.lockScreen).not.toHaveBeenCalled();
    expect(server.recordedLockScreenActions).toEqual([{ action: IDB_LOCK_SCREEN_ACTIONS.LOCK }]);
  });

  it('routes unlockScreen through the companion', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.unlockScreen!();

    expect(base.unlockScreen).not.toHaveBeenCalled();
    expect(server.recordedLockScreenActions).toEqual([{ action: IDB_LOCK_SCREEN_ACTIONS.UNLOCK }]);
  });

  it('routes shake through the companion', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.shake!();

    expect(base.shake).not.toHaveBeenCalled();
    expect(server.recordedHidEvents).toEqual([{ kind: 'shake', shake: {} }]);
  });

  it('routes setOrientation through the companion', async () => {
    const { interactor, base, server } = await createHarness();

    await expect(interactor.setOrientation('landscape-left')).resolves.toEqual({
      orientation: 'landscape-left',
    });

    expect(base.setOrientation).not.toHaveBeenCalled();
    expect(server.recordedSetOrientations).toEqual([
      { orientation: IDB_HID_ORIENTATIONS.LANDSCAPE_LEFT, confirm: true },
    ]);
  });

  it('routes longPress without a duration through the companion with the 800ms default', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.longPress(50, 60);

    expect(base.longPress).not.toHaveBeenCalled();
    expect(server.recordedHidEvents[1]).toMatchObject({ kind: 'delay', delay: { duration: 0.8 } });
  });

  it('routes a linear single-pointer swipe through the companion', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.performGesture!(swipePlan());

    expect(base.performGesture).not.toHaveBeenCalled();
    expect(server.recordedHidEvents).toEqual([
      {
        kind: 'swipe',
        swipe: {
          start: { x: 100, y: 400 },
          end: { x: 100, y: 200 },
          duration: 0.4,
        },
      },
    ]);
  });

  it('routes a two-finger pinch through the companion', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.performGesture!(pinchPlan());

    expect(base.performGesture).not.toHaveBeenCalled();
    expect(server.recordedHidEvents).toEqual([
      {
        kind: 'pinch',
        pinch: {
          center: { x: 100, y: 200 },
          scale: 2,
          duration: 0.6,
          radius: 20,
        },
      },
    ]);
  });
});

describe('ineligible targets keep the base interactor unchanged', () => {
  const cases: [string, DeviceInfo][] = [
    ['physical iOS device', { ...DEVICE, id: 'PHYSICAL-1', kind: 'device' }],
    ['tvOS simulator', { ...DEVICE, id: 'TVOS-1', appleOs: 'tvos', target: 'tv' }],
    [
      'macOS host',
      {
        platform: 'apple',
        appleOs: 'macos',
        id: 'MAC-HOST',
        name: 'Mac',
        kind: 'device',
        target: 'desktop',
      },
    ],
  ];

  it.each(cases)('%s returns base and dispatches nothing', async (_label, device) => {
    const { controller, base, server } = await createHarness();
    const interactor = iosSimulatorNativeInteractor(base, device, {}, {}, { controller });

    expect(interactor).toBe(base);
    await interactor.tap(1, 2);

    expect(base.tap).toHaveBeenCalledWith(1, 2);
    expect(server.recordedCalls).toHaveLength(0);
  });

  it('backend xctest returns base and dispatches nothing', async () => {
    const { controller, base, server } = await createHarness({
      env: { AGENT_DEVICE_IOS_SIMULATOR_BACKEND: 'xctest' },
    });
    const interactor = iosSimulatorNativeInteractor(base, DEVICE, {}, {}, { controller });

    expect(interactor).toBe(base);
    await interactor.tap(1, 2);

    expect(base.tap).toHaveBeenCalledWith(1, 2);
    expect(server.recordedCalls).toHaveLength(0);
  });
});

describe('operations the companion cannot serve stay on base', () => {
  it('keeps simple ASCII type on base when the AX tree confirms no focused field', async () => {
    const { interactor, base, server } = await createHarness({
      serverOptions: { companionInfo: { hidText: true } },
    });

    await interactor.type('hello');

    expect(base.type).toHaveBeenCalledWith('hello');
    expect(server.recordedHidEvents).toHaveLength(0);
  });

  it('routes an endpoint-hold drag to base so the runner keeps its hold timing', async () => {
    const { interactor, base, server } = await createHarness();
    const plan = swipePlan('endpoint-hold');

    await interactor.performGesture!(plan);

    expect(base.performGesture).toHaveBeenCalledWith(plan);
    expect(server.recordedCalls).toHaveLength(0);
  });

  it('routes non-ASCII type to base', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.type('héllo');

    expect(base.type).toHaveBeenCalledWith('héllo');
    expect(server.recordedCalls).toHaveLength(0);
  });

  it('routes paced type to base', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.type('hello', 25);

    expect(base.type).toHaveBeenCalledWith('hello', 25);
    expect(server.recordedCalls).toHaveLength(0);
  });

  it('routes type to base when the companion reports no HID text support', async () => {
    const { interactor, base, server } = await createHarness({
      serverOptions: { companionInfo: { hidText: false } },
    });

    await interactor.type('hello');

    expect(base.type).toHaveBeenCalledWith('hello');
    expect(server.recordedHidEvents).toHaveLength(0);
  });

  it('routes secondary and middle pressPoint to base', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.pressPoint!({ x: 1, y: 2 }, pressOptions({ button: 'secondary' }));
    await interactor.pressPoint!({ x: 3, y: 4 }, pressOptions({ button: 'middle' }));

    expect(base.pressPoint).toHaveBeenCalledTimes(2);
    expect(server.recordedCalls).toHaveLength(0);
  });

  it('routes a non-pinch multi-finger gesture to base', async () => {
    const { interactor, base, server } = await createHarness();
    const plan: GesturePlan = {
      topology: 'multi',
      intent: 'pan',
      durationMs: 300,
      viewport: VIEWPORT,
      pointers: [
        {
          pointerId: 0,
          samples: [
            { offsetMs: 0, point: { x: 100, y: 300 } },
            { offsetMs: 300, point: { x: 100, y: 200 } },
          ],
        },
        {
          pointerId: 1,
          samples: [
            { offsetMs: 0, point: { x: 200, y: 300 } },
            { offsetMs: 300, point: { x: 200, y: 200 } },
          ],
        },
      ],
    };

    await interactor.performGesture!(plan);

    expect(base.performGesture).toHaveBeenCalledWith(plan);
    expect(server.recordedCalls).toHaveLength(0);
  });

  it('routes fill, scroll, back, tapElementSelector and alerts to base', async () => {
    const { interactor, base, server } = await createHarness();

    await interactor.fill(1, 2, 'abc');
    await interactor.scroll('down');
    await interactor.back();
    await interactor.tapElementSelector!({ key: 'id', value: 'field' });
    await interactor.acceptAlert!();
    await interactor.dismissAlert!();

    expect(base.fill).toHaveBeenCalledWith(1, 2, 'abc');
    expect(base.scroll).toHaveBeenCalledWith('down');
    expect(base.back).toHaveBeenCalled();
    expect(base.tapElementSelector).toHaveBeenCalledWith({ key: 'id', value: 'field' });
    expect(base.acceptAlert).toHaveBeenCalledTimes(1);
    expect(base.dismissAlert).toHaveBeenCalledTimes(1);
    expect(server.recordedCalls).toHaveLength(0);
  });
});

describe('ADR 0005 / ADR 0011 fallback safety', () => {
  it('falls back to base when the companion is unavailable before any write', async () => {
    const manager = new IdbCompanionManager({
      env: {},
      transport: 'tcp',
      deps: { resolveBinary: async () => undefined },
    });
    managers.push(manager);
    const controller = new SimulatorNativeController({ env: {}, manager });
    const base = createBaseInteractor();
    const interactor = iosSimulatorNativeInteractor(base, DEVICE, {}, {}, { controller });

    await interactor.tap(3, 4);

    expect(base.tap).toHaveBeenCalledWith(3, 4);
  });

  it('throws and never calls base when a HID write may have landed', async () => {
    const { interactor, base, server } = await createHarness({
      serverOptions: {
        failMethod: IDB_METHODS.hid,
        failStatus: 13,
        failMessage: 'hid exploded',
        failAfterMessages: 1,
      },
    });

    const error = await expectAppErrorRejection(interactor.tap(10, 20));

    expect(error.details).toMatchObject({
      reason: 'idb_grpc_error',
      dispatched: 'unknown',
    });
    expect(base.tap).not.toHaveBeenCalled();
    expect(server.recordedHidEvents.length).toBeGreaterThan(0);
  });
});

type ColdStartHarness = Readonly<{
  controller: SimulatorNativeController;
  base: Interactor;
  interactor: Interactor;
  abort: AbortController;
  spawned: Promise<void>;
  /** Ends the companion process, so the pending startup settles before teardown. */
  exit: () => void;
}>;

/** A companion whose process never reports a gRPC endpoint, so every call waits in cold start. */
function createColdStartHarness(): ColdStartHarness {
  const spawned = Promise.withResolvers<void>();
  const exitGate = Promise.withResolvers<IdbCompanionExit>();
  let alive = true;
  const handle: IdbCompanionProcessHandle = Object.freeze({
    pid: 4_343,
    onStdoutLine: () => () => {},
    exited: exitGate.promise,
    signal: (signal) => {
      if (!alive) return;
      alive = false;
      exitGate.resolve(Object.freeze({ code: null, signal }));
    },
    isAlive: () => alive,
  });
  const manager = new IdbCompanionManager({
    env: {},
    transport: 'tcp',
    deps: {
      resolveBinary: async () => ({ path: '/mock/idb_companion', source: 'env' }),
      spawnCompanion: () => {
        spawned.resolve();
        return handle;
      },
      createSocketDirectory: async () => '/mock-sockets',
      removeSocketDirectory: async () => {},
      startupTimeoutMs: 60_000,
    },
  });
  managers.push(manager);
  const controller = new SimulatorNativeController({ env: {}, manager });
  const base = createBaseInteractor();
  const abort = new AbortController();
  const interactor = iosSimulatorNativeInteractor(
    base,
    DEVICE,
    { signal: abort.signal } as RunnerContext,
    {},
    { controller },
  );
  return {
    controller,
    base,
    interactor,
    abort,
    spawned: spawned.promise,
    exit: () => handle.signal('SIGTERM'),
  };
}

describe('cancellation during companion cold start never reaches XCTest', () => {
  it('rejects a request canceled while the companion starts and never calls base', async () => {
    const { base, interactor, abort, spawned, exit } = createColdStartHarness();

    const tap = interactor.tap(10, 20);
    await spawned;
    abort.abort(createRequestCanceledError());

    const error = await expectAppErrorRejection(tap);
    expect(isRequestCanceledError(error)).toBe(true);
    expect(base.tap).not.toHaveBeenCalled();
    exit();
  });

  it('rejects with human_has_control when a human cancels in flight during cold start', async () => {
    const { controller, base, interactor, spawned, exit } = createColdStartHarness();

    const tap = interactor.tap(10, 20);
    await spawned;
    controller.arbitrator.requestHumanControl(DEVICE.id, { cancelInFlight: true });

    const error = await expectAppErrorRejection(tap);
    expect(error.code).toBe('DEVICE_IN_USE');
    expect(error.details).toMatchObject({ reason: 'human_has_control', dispatched: 'no' });
    expect(base.tap).not.toHaveBeenCalled();
    expect(controller.arbitrator.getLease(DEVICE.id).state).toBe('human');
    exit();
  });
});

describe('control arbitration integration', () => {
  it('refuses base-only mutations while a human holds control', async () => {
    const { controller, interactor, base } = await createHarness();
    controller.arbitrator.requestHumanControl(DEVICE.id);

    const mutations = [
      async () => await interactor.type('hello'),
      async () => await interactor.focus(1, 2),
      async () => await interactor.keyboardDismiss!(),
      async () => await interactor.open('com.example.app'),
      async () => await interactor.close('com.example.app'),
      async () => await interactor.writeClipboard!('secret'),
      async () => await interactor.setSetting('wifi', 'off'),
      async () => await interactor.acceptAlert!(),
      async () => await interactor.dismissAlert!(),
    ];
    for (const mutate of mutations) {
      const error = await expectAppErrorRejection(mutate());
      expect(error.code).toBe('DEVICE_IN_USE');
      expect(error.details).toMatchObject({ reason: 'human_has_control', dispatched: 'no' });
    }

    expect(base.type).not.toHaveBeenCalled();
    expect(base.focus).not.toHaveBeenCalled();
    expect(base.keyboardDismiss).not.toHaveBeenCalled();
    expect(base.open).not.toHaveBeenCalled();
    expect(base.close).not.toHaveBeenCalled();
    expect(base.writeClipboard).not.toHaveBeenCalled();
    expect(base.setSetting).not.toHaveBeenCalled();
    expect(base.acceptAlert).not.toHaveBeenCalled();
    expect(base.dismissAlert).not.toHaveBeenCalled();
  });

  it('keeps read-only operations available while a human holds control', async () => {
    const { controller, interactor, base } = await createHarness();
    controller.arbitrator.requestHumanControl(DEVICE.id);

    await interactor.readAlert!();

    expect(base.readAlert).toHaveBeenCalledTimes(1);
  });

  it('does not count a snapshot that started under human control as fresh', async () => {
    const { controller, interactor, base } = await createHarness();
    const gate = Promise.withResolvers<Awaited<ReturnType<Interactor['snapshot']>>>();
    vi.mocked(base.snapshot).mockImplementationOnce(async () => await gate.promise);
    controller.arbitrator.requestHumanControl(DEVICE.id);

    const snapshot = interactor.snapshot();
    controller.arbitrator.releaseHumanControl(DEVICE.id);
    gate.resolve({} as Awaited<ReturnType<Interactor['snapshot']>>);
    await snapshot;

    const stale = await expectAppErrorRejection(interactor.tap(1, 2));
    expect(stale.details).toMatchObject({ reason: 'human_handoff_observation_required' });
    expect(base.tap).not.toHaveBeenCalled();
  });

  it('refuses every mutation while a human holds control', async () => {
    const { controller, interactor, base, server } = await createHarness();
    controller.arbitrator.requestHumanControl(DEVICE.id);

    const mutations = [
      async () => await interactor.tap(1, 2),
      async () => await interactor.fill(1, 2, 'abc'),
      async () => await interactor.scroll('down'),
      async () => await interactor.pressPoint!({ x: 3, y: 4 }, pressOptions()),
    ];
    for (const mutate of mutations) {
      const error = await expectAppErrorRejection(mutate());
      expect(error.code).toBe('DEVICE_IN_USE');
      expect(error.details).toMatchObject({
        reason: 'human_has_control',
        dispatched: 'no',
      });
    }

    expect(base.tap).not.toHaveBeenCalled();
    expect(base.fill).not.toHaveBeenCalled();
    expect(base.scroll).not.toHaveBeenCalled();
    expect(base.pressPoint).not.toHaveBeenCalled();
    expect(server.recordedCalls).toHaveLength(0);
  });

  it('requires a snapshot after a human release before the next mutation', async () => {
    const { controller, interactor, base, server } = await createHarness();
    controller.arbitrator.requestHumanControl(DEVICE.id);
    controller.arbitrator.releaseHumanControl(DEVICE.id);

    const stale = await expectAppErrorRejection(interactor.tap(1, 2));
    expect(stale.code).toBe('COMMAND_FAILED');
    expect(stale.details).toMatchObject({
      reason: 'human_handoff_observation_required',
      dispatched: 'no',
    });

    await interactor.snapshot();
    await interactor.tap(1, 2);

    expect(base.snapshot).toHaveBeenCalledTimes(1);
    expect(base.tap).not.toHaveBeenCalled();
    expect(server.recordedHidEvents.length).toBeGreaterThan(0);
  });

  it('requires a screenshot after a human release before the next mutation', async () => {
    const { controller, interactor, base, server } = await createHarness();
    controller.arbitrator.requestHumanControl(DEVICE.id);
    controller.arbitrator.releaseHumanControl(DEVICE.id);

    const stale = await expectAppErrorRejection(interactor.tap(1, 2));
    expect(stale.details).toMatchObject({ reason: 'human_handoff_observation_required' });

    await interactor.screenshot('/tmp/handoff.png');
    await interactor.tap(1, 2);

    expect(base.screenshot).toHaveBeenCalledTimes(1);
    expect(base.tap).not.toHaveBeenCalled();
    expect(server.recordedHidEvents.length).toBeGreaterThan(0);
  });
});

describe('setOrientation confirmations', () => {
  // The client is a stub, so the controller starts no companion and needs no shutdown.
  function orientationHarness(confirmation: number) {
    const controller = new SimulatorNativeController({ env: {} });
    const setOrientation = vi.fn(async () => ({ confirmation }));
    const client = { setOrientation } as unknown as IdbSimulatorClient;
    vi.spyOn(controller, 'tryGetClient').mockResolvedValue(client);
    const base = createBaseInteractor();
    const interactor = iosSimulatorNativeInteractor(base, DEVICE, {}, {}, { controller });
    return { base, interactor, setOrientation };
  }

  it.each([
    ['APPLIED', IDB_POSTURE_CONFIRMATIONS.APPLIED],
    ['UNOBSERVABLE', IDB_POSTURE_CONFIRMATIONS.UNOBSERVABLE],
    ['UNSPECIFIED', IDB_POSTURE_CONFIRMATIONS.UNSPECIFIED],
  ])('accepts a %s confirmation as applied', async (_label, confirmation) => {
    const { base, interactor, setOrientation } = orientationHarness(confirmation);

    await expect(interactor.setOrientation('landscape-right')).resolves.toEqual({
      orientation: 'landscape-right',
    });

    expect(setOrientation).toHaveBeenCalledTimes(1);
    expect(base.setOrientation).not.toHaveBeenCalled();
  });

  it('refuses an unknown confirmation without a second dispatch', async () => {
    const { base, interactor } = orientationHarness(7);

    const error = await expectAppErrorRejection(interactor.setOrientation('portrait'));

    expect(error.details).toMatchObject({ reason: 'idb_grpc_error', dispatched: 'unknown' });
    expect(base.setOrientation).not.toHaveBeenCalled();
  });
});

describe('foldable simulators keep pointer and hardware input on base', () => {
  afterEach(() => {
    vi.mocked(isAppleFoldableSimulator).mockResolvedValue(false);
  });

  it('routes tap, longPress, doubleTap, pressPoint, lock and shake to base', async () => {
    vi.mocked(isAppleFoldableSimulator).mockResolvedValue(true);
    const { interactor, base, server } = await createHarness();

    await interactor.tap(1, 2);
    await interactor.longPress(3, 4, 500);
    await interactor.doubleTap!(5, 6);
    await interactor.pressPoint!({ x: 7, y: 8 }, pressOptions());
    await interactor.lockScreen!();
    await interactor.unlockScreen!();
    await interactor.shake!();

    expect(base.tap).toHaveBeenCalledWith(1, 2);
    expect(base.longPress).toHaveBeenCalledWith(3, 4, 500);
    expect(base.doubleTap).toHaveBeenCalledWith(5, 6);
    expect(base.pressPoint).toHaveBeenCalledWith({ x: 7, y: 8 }, pressOptions());
    expect(base.lockScreen).toHaveBeenCalledTimes(1);
    expect(base.unlockScreen).toHaveBeenCalledTimes(1);
    expect(base.shake).toHaveBeenCalledTimes(1);
    expect(server.recordedCalls).toHaveLength(0);
  });
});

describe('pressPoint keeps runner timing and jitter on base', () => {
  it.each([
    ['jitter', pressOptions({ jitterPx: 3 })],
    ['a zero-interval series', pressOptions({ count: 3, intervalMs: 0 })],
    ['a fast series', pressOptions({ count: 2, intervalMs: 49 })],
  ])('routes %s to base', async (_label, options) => {
    const { interactor, base, server } = await createHarness();

    await interactor.pressPoint!({ x: 9, y: 10 }, options);

    expect(base.pressPoint).toHaveBeenCalledWith({ x: 9, y: 10 }, options);
    expect(server.recordedCalls).toHaveLength(0);
  });
});

describe('steady-state degradation circuit breaker', () => {
  const failingHid: MockIdbServerOptions = {
    failMethod: IDB_METHODS.hid,
    failStatus: 13,
    failMessage: 'hid exploded',
    failAfterMessages: 0,
  };

  it('routes later HID calls to base after three companion failures under auto', async () => {
    const { interactor, controller, base, server } = await createHarness({
      serverOptions: failingHid,
    });

    for (let attempt = 0; attempt < DEGRADATION_FAILURE_THRESHOLD; attempt += 1) {
      const error = await expectAppErrorRejection(interactor.tap(1, 2));
      expect(error.details).toMatchObject({ reason: 'idb_grpc_error' });
    }
    // The failing calls themselves never replayed on base.
    expect(base.tap).not.toHaveBeenCalled();
    expect(controller.isOperationFamilyDegraded(DEVICE.id, 'hid')).toBe(true);
    expect(controller.isOperationFamilyDegraded(DEVICE.id, 'orientation')).toBe(false);
    const callsBeforeDegradedTap = server.recordedCalls.length;

    await interactor.tap(3, 4);

    expect(base.tap).toHaveBeenCalledWith(3, 4);
    expect(server.recordedCalls).toHaveLength(callsBeforeDegradedTap);
  });

  it('never degrades under an explicit idb selection', async () => {
    const { interactor, controller, base } = await createHarness({
      env: { AGENT_DEVICE_IOS_SIMULATOR_BACKEND: 'idb' },
      serverOptions: failingHid,
    });

    for (let attempt = 0; attempt <= DEGRADATION_FAILURE_THRESHOLD; attempt += 1) {
      const error = await expectAppErrorRejection(interactor.tap(1, 2));
      expect(error.details).toMatchObject({ reason: 'idb_grpc_error' });
    }

    expect(controller.isOperationFamilyDegraded(DEVICE.id, 'hid')).toBe(false);
    expect(base.tap).not.toHaveBeenCalled();
  });

  it('counts consecutive gRPC failures only, resets on success, and clears on shutdown', async () => {
    const controller = new SimulatorNativeController({ env: {} });
    const fail = (error: unknown) => controller.recordOperationFailure(DEVICE.id, 'hid', error);
    const grpc = simulatorNativeError('COMMAND_FAILED', 'boom', {
      reason: SIMULATOR_NATIVE_REASONS.grpcError.reason,
      dispatched: 'unknown',
    });
    const human = simulatorNativeError('DEVICE_IN_USE', 'human', {
      reason: SIMULATOR_NATIVE_REASONS.humanHasControl.reason,
      dispatched: 'no',
    });
    const stale = simulatorNativeError('COMMAND_FAILED', 'stale', {
      reason: SIMULATOR_NATIVE_REASONS.staleObservationRequired.reason,
      dispatched: 'no',
    });
    for (let round = 0; round < DEGRADATION_FAILURE_THRESHOLD; round += 1) {
      [createRequestCanceledError(), human, stale].forEach(fail);
    }
    fail(grpc);
    fail(grpc);
    controller.recordOperationSuccess(DEVICE.id, 'hid');
    fail(grpc);
    fail(grpc);
    expect(controller.isOperationFamilyDegraded(DEVICE.id, 'hid')).toBe(false);

    fail(grpc);
    expect(controller.isOperationFamilyDegraded(DEVICE.id, 'hid')).toBe(true);
    expect(controller.isOperationFamilyDegraded('OTHER-SIM', 'hid')).toBe(false);

    await controller.shutdown();
    expect(controller.isOperationFamilyDegraded(DEVICE.id, 'hid')).toBe(false);
  });
});

function ignoreError(): void {
  return undefined;
}
