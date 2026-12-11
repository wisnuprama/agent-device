import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Interactor, RunnerContext } from '@agent-device/contracts/interactor-types';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { EnvMap } from '@agent-device/kernel/source-value';

import {
  IdbCompanionManager,
  type IdbCompanionExit,
  type IdbCompanionProcessHandle,
} from './companion-manager.ts';
import { SimulatorNativeController } from './index.ts';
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

const servers: MockIdbServerHandle[] = [];
const managers: IdbCompanionManager[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.shutdown().catch(ignoreError);
  await Promise.all(servers.splice(0).map(async (server) => await server.close()));
});

async function createHarness(
  options: Readonly<{
    serverOptions?: MockIdbServerOptions;
    env?: Readonly<EnvMap>;
  }> = {},
): Promise<
  Readonly<{
    base: Interactor;
    controller: SimulatorNativeController;
    server: MockIdbServerHandle;
    interactor: Interactor;
  }>
> {
  const server = await startMockIdbServer({ transport: 'tcp', ...options.serverOptions });
  servers.push(server);
  const manager = new IdbCompanionManager({
    env: options.env ?? {},
    transport: 'tcp',
    deps: {
      resolveBinary: async () => ({ path: '/mock/idb_companion', source: 'env' }),
      spawnCompanion: () => fakeCompanion(server).handle,
      createSocketDirectory: async () => '/mock-sockets',
      removeSocketDirectory: async () => {},
    },
  });
  managers.push(manager);
  const controller = new SimulatorNativeController({ env: options.env ?? {}, manager });
  const base = {
    tap: vi.fn(async () => undefined),
    type: vi.fn(async () => undefined),
    snapshot: vi.fn(async () => ({}) as Awaited<ReturnType<Interactor['snapshot']>>),
  } as unknown as Interactor;
  const interactor = iosSimulatorNativeInteractor(
    base,
    DEVICE,
    {} as RunnerContext,
    {},
    { controller },
  );
  return { base, controller, server, interactor };
}

function fakeCompanion(
  server: MockIdbServerHandle,
): Readonly<{ handle: IdbCompanionProcessHandle }> {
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

function focusedField(value: string): Awaited<ReturnType<Interactor['snapshot']>> {
  return {
    nodes: [{ index: 0, type: 'TextField', focused: true, editable: true, value }],
  } as unknown as Awaited<ReturnType<Interactor['snapshot']>>;
}

describe('native text entry', () => {
  it('types printable ASCII through HID when the AX tree confirms one focused field', async () => {
    const { interactor, base, server } = await createHarness();
    const snapshot = vi.mocked(base.snapshot);
    snapshot.mockResolvedValueOnce(focusedField(''));
    snapshot.mockResolvedValueOnce(focusedField('hello'));

    await interactor.type('hello');

    expect(base.type).not.toHaveBeenCalled();
    expect(server.recordedHidEvents).toEqual([{ kind: 'text', text: { text: 'hello' } }]);
  });

  it('accepts a formatted field whose value changed by the entry', async () => {
    const { interactor, base, server } = await createHarness();
    const snapshot = vi.mocked(base.snapshot);
    snapshot.mockResolvedValueOnce(focusedField(''));
    snapshot.mockResolvedValueOnce(focusedField('1 234'));

    await interactor.type('1234');

    expect(base.type).not.toHaveBeenCalled();
    expect(server.recordedHidEvents).toEqual([{ kind: 'text', text: { text: '1234' } }]);
  });

  it('fails as unverified, without replay, when the field does not show the text', async () => {
    const { interactor, base, server } = await createHarness();
    const snapshot = vi.mocked(base.snapshot);
    snapshot.mockResolvedValueOnce(focusedField('before'));
    snapshot.mockResolvedValueOnce(focusedField('before'));

    const error = await expectAppErrorRejection(interactor.type('hello'));

    expect(error.details?.reason).toBe('idb_text_entry_unverified');
    expect(error.details?.dispatched).toBe('unknown');
    expect(base.type).not.toHaveBeenCalled();
    expect(server.recordedHidEvents).toEqual([{ kind: 'text', text: { text: 'hello' } }]);
  });

  it('keeps a secure field on base even when it holds focus', async () => {
    const { interactor, base, server } = await createHarness();
    vi.mocked(base.snapshot).mockResolvedValueOnce({
      nodes: [{ index: 0, type: 'SecureTextField', focused: true, editable: true, password: true }],
    } as unknown as Awaited<ReturnType<Interactor['snapshot']>>);

    await interactor.type('hello');

    expect(base.type).toHaveBeenCalledWith('hello');
    expect(server.recordedHidEvents).toHaveLength(0);
  });

  it('falls back on an old companion without HID text and keeps HID healthy', async () => {
    const { interactor, base, controller, server } = await createHarness({
      serverOptions: { companionInfo: { hidText: false } },
    });
    const snapshot = vi.mocked(base.snapshot);
    snapshot.mockResolvedValueOnce(focusedField(''));
    snapshot.mockResolvedValueOnce(focusedField('hello'));

    await interactor.type('hello');

    expect(base.type).toHaveBeenCalledWith('hello');
    expect(server.recordedHidEvents).toHaveLength(0);
    expect(controller.isOperationFamilyDegraded(DEVICE.id, 'hid')).toBe(false);
  });
});

function ignoreError(): void {
  return undefined;
}
