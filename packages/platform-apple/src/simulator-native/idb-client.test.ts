import { Buffer } from 'node:buffer';

import { afterEach, describe, expect, it } from 'vitest';

import {
  AppError,
  createRequestCanceledError,
  isRequestCanceledError,
} from '@agent-device/kernel/errors';

import type { IdbCompanionSession } from './companion-manager.ts';
import { GRPC_STATUS, type GrpcHttp2Client } from './grpc-http2.ts';
import { IdbSimulatorClient } from './idb-client.ts';
import {
  IDB_HID_BUTTON_TYPES,
  IDB_HID_DIRECTIONS,
  IDB_HID_ORIENTATIONS,
  IDB_METHODS,
  IDB_ORIENTATIONS,
  IDB_POSTURE_CONFIRMATIONS,
  IDB_SCREENSHOT_FORMATS,
} from './idb-proto.ts';
import {
  connectMockIdbSession,
  expectAppErrorRejection,
  startMockIdbServer,
  type MockIdbServerHandle,
  type MockIdbServerOptions,
  type MockIdbServerTransport,
} from './mock-idb-server.fixtures.ts';

type ClientHarness = Readonly<{
  server: MockIdbServerHandle;
  session: IdbCompanionSession;
  client: IdbSimulatorClient;
}>;

const servers: MockIdbServerHandle[] = [];
const sessions: IdbCompanionSession[] = [];

afterEach(async () => {
  for (const session of sessions.splice(0)) session.client.destroy();
  await Promise.all(servers.splice(0).map(async (server) => await server.close()));
});

async function setup(options: MockIdbServerOptions = {}): Promise<ClientHarness> {
  const server = await startMockIdbServer(options);
  servers.push(server);
  const session = await connectMockIdbSession(server);
  sessions.push(session);
  return { server, session, client: new IdbSimulatorClient(session) };
}

describe.each(['tcp', 'uds'] as const)(
  'IdbSimulatorClient wire round-trips over %s',
  (transport) => {
    it('describes a foldable target with two displays', async () => {
      const { client } = await setup({
        transport,
        describe: {
          udid: 'DUO-UDID',
          name: 'iPhone Duo',
          state: 'Booted',
          targetType: 'simulator',
          displays: [
            {
              uniqueId: 'primary',
              name: 'Main',
              active: true,
              integrated: true,
              width: 2796,
              height: 1290,
              density: 3,
            },
            {
              uniqueId: 'cover',
              name: 'Cover',
              active: false,
              integrated: true,
              width: 1179,
              height: 2556,
              density: 3,
            },
          ],
        },
      });

      const response = await client.describe({ fetchDiagnostics: true });

      expect(response.targetDescription).toMatchObject({
        udid: 'DUO-UDID',
        name: 'iPhone Duo',
        state: 'Booted',
      });
      expect(response.targetDescription?.displays).toHaveLength(2);
      expect(response.targetDescription?.displays?.[0]).toMatchObject({
        uniqueId: 'primary',
        name: 'Main',
        active: true,
      });
      expect(response.targetDescription?.displays?.[1]).toMatchObject({
        uniqueId: 'cover',
      });
      expect(response.targetDescription?.displays?.[1]?.active).toBeUndefined();
    });

    it('captures PNG and JPEG screenshots with crop, scale and screen scale', async () => {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x01, 0x02, 0x03]);
      const { client, server } = await setup({ transport, screenshotPng: png, screenScale: 2.5 });
      const crop = { x: 10, y: 20, width: 300, height: 400 };

      const pngResponse = await client.screenshot({
        format: IDB_SCREENSHOT_FORMATS.PNG,
        crop,
        scale: { kind: 'factor', factor: 2 },
        compressionQuality: 0.9,
        includeAppContext: true,
      });
      const jpegResponse = await client.screenshot({
        format: IDB_SCREENSHOT_FORMATS.JPEG,
        scale: { kind: 'fit', fit: { maxWidth: 120, maxHeight: 240 } },
      });

      expect(pngResponse.imageData?.equals(png)).toBe(true);
      expect(pngResponse.imageFormat).toBe('png');
      expect(pngResponse.screenScale).toBe(2.5);
      expect(jpegResponse.imageData?.equals(png)).toBe(true);
      expect(jpegResponse.imageFormat).toBe('jpeg');
      expect(server.recordedScreenshots).toHaveLength(2);
      expect(server.recordedScreenshots[0]).toMatchObject({
        format: IDB_SCREENSHOT_FORMATS.PNG,
        crop,
        scale: { kind: 'factor', factor: 2 },
        compressionQuality: 0.9,
        includeAppContext: true,
      });
      expect(server.recordedScreenshots[1]).toMatchObject({
        format: IDB_SCREENSHOT_FORMATS.JPEG,
        scale: { kind: 'fit', fit: { maxWidth: 120, maxHeight: 240 } },
      });
    });

    it('taps with DOWN, a 50 ms hold, then UP', async () => {
      const { client, server } = await setup({ transport });

      await client.tap(120, 340);

      expect(server.recordedHidEvents).toEqual([
        {
          kind: 'press',
          press: {
            action: { kind: 'touch', touch: { point: { x: 120, y: 340 } } },
            direction: IDB_HID_DIRECTIONS.DOWN,
          },
        },
        { kind: 'delay', delay: { duration: 0.05 } },
        {
          kind: 'press',
          press: {
            action: { kind: 'touch', touch: { point: { x: 120, y: 340 } } },
            direction: IDB_HID_DIRECTIONS.UP,
          },
        },
      ]);
    });

    it('presses a three-tap double-tap series with the requested timing', async () => {
      const { client, server } = await setup({ transport });

      await client.pressSeries(10, 20, { count: 3, intervalMs: 120, doubleTap: true });

      const events = server.recordedHidEvents;
      expect(events).toHaveLength(23);
      expect(events.filter((event) => event.kind === 'press')).toHaveLength(12);
      expect(
        events.flatMap((event) => (event.kind === 'delay' ? [event.delay.duration] : [])),
      ).toEqual([0.05, 0.08, 0.05, 0.12, 0.05, 0.08, 0.05, 0.12, 0.05, 0.08, 0.05]);
      expect(events[0]).toMatchObject({
        kind: 'press',
        press: { direction: IDB_HID_DIRECTIONS.DOWN, action: { kind: 'touch' } },
      });
    });

    it('holds a long press for the requested seconds', async () => {
      const { client, server } = await setup({ transport });

      await client.longPress(50, 60, 750);

      expect(server.recordedHidEvents).toEqual([
        {
          kind: 'press',
          press: {
            action: { kind: 'touch', touch: { point: { x: 50, y: 60 } } },
            direction: IDB_HID_DIRECTIONS.DOWN,
          },
        },
        { kind: 'delay', delay: { duration: 0.75 } },
        {
          kind: 'press',
          press: {
            action: { kind: 'touch', touch: { point: { x: 50, y: 60 } } },
            direction: IDB_HID_DIRECTIONS.UP,
          },
        },
      ]);
    });

    it('swipes with start, end, duration and delta', async () => {
      const { client, server } = await setup({ transport });

      await client.swipe({ x: 10, y: 20 }, { x: 30, y: 40 }, { durationMs: 400, delta: 12 });

      expect(server.recordedHidEvents).toEqual([
        {
          kind: 'swipe',
          swipe: {
            start: { x: 10, y: 20 },
            end: { x: 30, y: 40 },
            delta: 12,
            duration: 0.4,
          },
        },
      ]);
    });

    it('pinches around a center with scale, duration and radius', async () => {
      const { client, server } = await setup({ transport });

      await client.pinch({ x: 100, y: 200 }, 1.5, { durationMs: 600, radius: 35 });

      expect(server.recordedHidEvents).toEqual([
        {
          kind: 'pinch',
          pinch: {
            center: { x: 100, y: 200 },
            scale: 1.5,
            duration: 0.6,
            radius: 35,
          },
        },
      ]);
    });

    it('presses HOME once for home and twice 150 ms apart for the app switcher', async () => {
      const { client, server } = await setup({ transport });

      await client.home();
      const homeEvents = [...server.recordedHidEvents];
      server.recordedHidEvents.length = 0;
      await client.appSwitcher();
      const switcherEvents = server.recordedHidEvents;

      expect(homeEvents).toEqual([
        {
          kind: 'press',
          press: {
            action: { kind: 'button', button: { button: IDB_HID_BUTTON_TYPES.HOME } },
            direction: IDB_HID_DIRECTIONS.DOWN,
          },
        },
        { kind: 'delay', delay: { duration: 0.05 } },
        {
          kind: 'press',
          press: {
            action: { kind: 'button', button: { button: IDB_HID_BUTTON_TYPES.HOME } },
            direction: IDB_HID_DIRECTIONS.UP,
          },
        },
      ]);
      expect(switcherEvents).toHaveLength(7);
      expect(
        switcherEvents.flatMap((event) => (event.kind === 'delay' ? [event.delay.duration] : [])),
      ).toEqual([0.05, 0.15, 0.05]);
    });

    it('locks, unlocks and reads the lock state', async () => {
      const { client, server } = await setup({ transport, lockScreenState: true });

      await expect(client.lockScreen()).resolves.toEqual({ locked: true });
      await expect(client.unlockScreen()).resolves.toEqual({ locked: false });
      await expect(client.lockScreenState()).resolves.toEqual({ locked: true });
      expect(server.recordedLockScreenActions.map((request) => request.action)).toEqual([1, 2, 0]);
    });

    it('shakes the device through one HID event', async () => {
      const { client, server } = await setup({ transport });

      await client.shake();

      expect(server.recordedHidEvents).toEqual([{ kind: 'shake', shake: {} }]);
    });

    it('types text through HID when the companion supports it', async () => {
      const { client, server } = await setup({ transport, companionInfo: { hidText: true } });

      await client.typeText('hello', { layout: 'us' });

      expect(server.recordedHidEvents).toEqual([
        { kind: 'text', text: { text: 'hello', layout: 'us' } },
      ]);
    });

    it('refuses text when the companion reports no HID text support', async () => {
      const { client, server } = await setup({ transport, companionInfo: { hidText: false } });

      const error = await expectAppErrorRejection(client.typeText('hello'));

      expect(error.code).toBe('UNSUPPORTED_OPERATION');
      expect(error.details).toMatchObject({
        reason: 'idb_operation_unsupported',
        dispatched: 'no',
      });
      expect(server.recordedHidEvents).toHaveLength(0);
    });

    it('sets and reads orientation, hinge and focus', async () => {
      const { client, server } = await setup({
        transport,
        orientation: IDB_ORIENTATIONS.LANDSCAPE_RIGHT,
        hingeAngle: 32.5,
      });

      await expect(client.setOrientation(IDB_HID_ORIENTATIONS.LANDSCAPE_LEFT)).resolves.toEqual({
        confirmation: IDB_POSTURE_CONFIRMATIONS.APPLIED,
      });
      await expect(client.getOrientation()).resolves.toEqual({
        orientation: IDB_ORIENTATIONS.LANDSCAPE_RIGHT,
      });
      await expect(client.hingeAngle()).resolves.toEqual({ angle: 32.5 });
      await expect(client.setHingeAngle(30, { confirm: false })).resolves.toEqual({
        confirmation: IDB_POSTURE_CONFIRMATIONS.APPLIED,
      });
      await expect(client.focus()).resolves.toBeUndefined();

      expect(server.recordedSetOrientations).toEqual([
        { orientation: IDB_HID_ORIENTATIONS.LANDSCAPE_LEFT, confirm: true },
      ]);
      expect(server.recordedSetHingeAngles).toHaveLength(1);
      expect(server.recordedSetHingeAngles[0]?.angle).toBe(30);
      expect(server.recordedSetHingeAngles[0]?.confirm).toBeUndefined();
    });

    it('marks a closed client before any write as provably undispatched', async () => {
      const { client, session } = await setup({ transport });
      session.client.close();

      const error = await expectAppErrorRejection(client.tap(10, 20));

      expect(error.code).toBe('COMMAND_FAILED');
      expect(error.details).toMatchObject({
        reason: 'idb_stream_closed',
        dispatched: 'no',
      });
    });

    it('marks a gRPC failure after a HID write as dispatched-unknown', async () => {
      const { client, server } = await setup({
        transport,
        failMethod: IDB_METHODS.hid,
        failStatus: GRPC_STATUS.INTERNAL,
        failMessage: 'hid exploded',
        failAfterMessages: 1,
      });

      const error = await expectAppErrorRejection(client.tap(10, 20));

      expect(error.details).toMatchObject({
        reason: 'idb_grpc_error',
        dispatched: 'unknown',
        grpcStatus: GRPC_STATUS.INTERNAL,
        grpcMessage: 'hid exploded',
      });
      expect(server.recordedHidEvents.length).toBeGreaterThan(0);
    });
  },
);

describe('IdbSimulatorClient failure classification', () => {
  it('reclassifies UNIMPLEMENTED as a capability gap with dispatched no', async () => {
    const { client } = await setup({
      failMethod: IDB_METHODS.setOrientation,
      failStatus: GRPC_STATUS.UNIMPLEMENTED,
      failMessage: 'unimplemented',
      failAfterMessages: 0,
    });

    const error = await expectAppErrorRejection(
      client.setOrientation(IDB_HID_ORIENTATIONS.LANDSCAPE_LEFT),
    );

    expect(error.code).toBe('UNSUPPORTED_OPERATION');
    expect(error.details).toMatchObject({
      reason: 'idb_operation_unsupported',
      dispatched: 'no',
    });
  });

  it('refuses a non-finite or non-positive press count before any write', async () => {
    const { client, server } = await setup();

    for (const count of [Number.NaN, Number.POSITIVE_INFINITY, 0, -2]) {
      const error = await expectAppErrorRejection(client.pressSeries(1, 2, { count }));
      expect(error.code).toBe('INVALID_ARGS');
    }
    const error = await expectAppErrorRejection(
      client.pressButton(IDB_HID_BUTTON_TYPES.HOME, { count: 0 }),
    );
    expect(error.code).toBe('INVALID_ARGS');
    expect(server.recordedHidEvents).toHaveLength(0);
  });

  it('preserves an abort reason that is already a typed AppError', async () => {
    const { client } = await setup();
    const humanHasControl = new AppError('COMMAND_FAILED', 'A human holds the simulator lease', {
      reason: 'human_has_control',
    });
    const controller = new AbortController();
    controller.abort(humanHasControl);

    const error = await expectAppErrorRejection(client.describe({ signal: controller.signal }));

    expect(error).toBe(humanHasControl);
    expect(error.details?.dispatched).toBeUndefined();
  });

  it('answers an aborted call with a cancellation and never a dispatch claim', async () => {
    const { client } = await setup();
    const controller = new AbortController();
    controller.abort(createRequestCanceledError());

    const error = await expectAppErrorRejection(
      client.getOrientation({ signal: controller.signal }),
    );

    expect(isRequestCanceledError(error)).toBe(true);
    expect(error.details?.dispatched).toBeUndefined();
  });
});

describe('IdbSimulatorClient transport selection', () => {
  it('drives a UDS companion whose session set path differs from the default', async () => {
    const transport: MockIdbServerTransport = 'uds';
    const server = await startMockIdbServer({ transport });
    servers.push(server);
    const session = await connectMockIdbSession(server, {
      simulatorSetPath: '/tmp/Foldable.simulatorset',
    });
    sessions.push(session);
    const client = new IdbSimulatorClient(session);

    await expect(client.tap(1, 2)).resolves.toBeUndefined();
    expect(session.key).toBe('MOCK-IDB-UDID\u0000/tmp/Foldable.simulatorset');
  });
});

describe('IdbSimulatorClient Homebrew v1.1.8 HID refusals', () => {
  it.each([
    ['pinch', (client: IdbSimulatorClient) => client.pinch({ x: 10, y: 20 }, 1.5)],
    ['shake', (client: IdbSimulatorClient) => client.shake()],
  ])('classifies an INVALID_ARGUMENT refusal of %s as unsupported', async (_label, call) => {
    const { client } = await setup({
      failMethod: IDB_METHODS.hid,
      failStatus: GRPC_STATUS.INVALID_ARGUMENT,
      failMessage: 'Unrecognized request.event',
      failAfterMessages: 1,
    });

    const error = await expectAppErrorRejection(call(client));

    expect(error.code).toBe('UNSUPPORTED_OPERATION');
    expect(error.details).toMatchObject({
      reason: 'idb_operation_unsupported',
      dispatched: 'no',
      grpcStatus: GRPC_STATUS.INVALID_ARGUMENT,
    });
  });

  it('does not reclassify a generic multi-event INVALID_ARGUMENT as undispatched', async () => {
    const { client } = await setup({
      failMethod: IDB_METHODS.hid,
      failStatus: GRPC_STATUS.INVALID_ARGUMENT,
      failMessage: 'Unrecognized request.event',
      failAfterMessages: 2,
    });

    const error = await expectAppErrorRejection(client.tap(10, 20));

    expect(error.details?.reason).toBe('idb_grpc_error');
    expect(error.details?.dispatched).toBe('unknown');
  });
});

describe('IdbSimulatorClient HID stream budget', () => {
  it('keeps a tap under the short default budget instead of the old 15 s', async () => {
    const timeouts: number[] = [];
    const client = new IdbSimulatorClient(
      createTimeoutCapturingSession((timeoutMs) => timeouts.push(timeoutMs)),
    );

    await client.tap(10, 20);

    expect(timeouts[0]).toBe(3_000);
  });

  it('derives a budget above the 3 s default from the events it sends', async () => {
    const timeouts: number[] = [];
    const client = new IdbSimulatorClient(
      createTimeoutCapturingSession((timeoutMs) => timeouts.push(timeoutMs)),
    );

    await client.longPress(10, 20, 8_000);
    await client.pressSeries(10, 20, { count: 10, intervalMs: 2_000 });

    expect(timeouts[0]).toBe(10_000);
    expect(timeouts[1]).toBeGreaterThan(18_000);
  });

  it('keeps an explicit timeout over the derived one', async () => {
    const timeouts: number[] = [];
    const client = new IdbSimulatorClient(
      createTimeoutCapturingSession((timeoutMs) => timeouts.push(timeoutMs)),
    );

    await client.longPress(10, 20, 30_000, { timeoutMs: 4_000 });

    expect(timeouts[0]).toBe(4_000);
  });
});

/** A session whose `hid` stream records the timeout the client computed. */
function createTimeoutCapturingSession(record: (timeoutMs: number) => void): IdbCompanionSession {
  const stream = {
    write: () => true,
    end: () => undefined,
    cancel: () => undefined,
    response: Promise.resolve(Buffer.alloc(0)),
  };
  const client = {
    clientStream: (_method: string, options: { timeoutMs?: number }) => {
      record(options.timeoutMs ?? 0);
      return stream;
    },
  } as unknown as GrpcHttp2Client;
  return {
    key: 'FAKE-UDID',
    udid: 'FAKE-UDID',
    endpoint: { kind: 'tcp', host: '127.0.0.1', port: 1 },
    client,
    info: {},
    binaryPath: '/mock/idb_companion',
  };
}
