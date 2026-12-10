import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempForTest } from '../__tests__/tmp-dir.ts';

import type { DeviceInfo } from '@agent-device/kernel/device';

import {
  IdbCompanionManager,
  buildCompanionArgs,
  idbCompanionSessionKey,
  parseCompanionReadyLine,
  type IdbCompanionExit,
  type IdbCompanionProcessHandle,
  type IdbCompanionSession,
  type IdbCompanionSpawnDeps,
  type IdbCompanionSpawnRequest,
} from './companion-manager.ts';
import type { GrpcEndpoint } from './grpc-http2.ts';
import {
  startMockIdbServer,
  waitForCondition,
  type MockIdbServerHandle,
  type MockIdbServerTransport,
} from './mock-idb-server.fixtures.ts';

const DEVICE: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'SIM-UDID-1',
  name: 'iPhone 16',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
};

const OTHER_SET_DEVICE: DeviceInfo = {
  ...DEVICE,
  simulatorSetPath: '/tmp/Foldable.simulatorset',
};

const BINARY_PATH = '/opt/mock/idb_companion';

const servers: MockIdbServerHandle[] = [];
const managers: IdbCompanionManager[] = [];

afterEach(async () => {
  for (const manager of managers.splice(0)) await manager.shutdown().catch(ignoreError);
  await Promise.all(servers.splice(0).map(async (server) => await server.close()));
});

type FakeCompanion = Readonly<{
  handle: IdbCompanionProcessHandle;
  signals: NodeJS.Signals[];
  ready: (endpoint: GrpcEndpoint) => void;
  exit: (code?: number | null, signal?: string | null) => void;
}>;

function createFakeCompanion(): FakeCompanion {
  const listeners = new Set<(line: string) => void>();
  const pendingLines: string[] = [];
  const signals: NodeJS.Signals[] = [];
  const exitGate = Promise.withResolvers<IdbCompanionExit>();
  let alive = true;

  const emit = (line: string): void => {
    if (listeners.size === 0) {
      pendingLines.push(line);
      return;
    }
    for (const listener of listeners) listener(line);
  };
  const finish = (value: IdbCompanionExit): void => {
    if (!alive) return;
    alive = false;
    exitGate.resolve(Object.freeze(value));
  };

  const handle: IdbCompanionProcessHandle = Object.freeze({
    pid: 4_321,
    onStdoutLine: (listener) => {
      listeners.add(listener);
      const queued = pendingLines.splice(0);
      for (const line of queued) listener(line);
      return () => {
        listeners.delete(listener);
      };
    },
    exited: exitGate.promise,
    signal: (signal) => {
      signals.push(signal);
      finish({ code: null, signal });
    },
    isAlive: () => alive,
  });

  return {
    handle,
    signals,
    ready: (endpoint) =>
      emit(
        JSON.stringify(
          endpoint.kind === 'tcp'
            ? { grpc_port: endpoint.port }
            : { grpc_path: endpoint.socketPath },
        ),
      ),
    exit: (code = null, signal = null) => finish({ code, signal }),
  };
}

type CompanionHarness = Readonly<{
  deps: IdbCompanionSpawnDeps;
  spawnRequests: IdbCompanionSpawnRequest[];
  fakes: FakeCompanion[];
  socketDirectories: string[];
  removedDirectories: string[];
}>;

function createHarness(server: MockIdbServerHandle): CompanionHarness {
  const spawnRequests: IdbCompanionSpawnRequest[] = [];
  const fakes: FakeCompanion[] = [];
  const socketDirectories: string[] = [];
  const removedDirectories: string[] = [];

  const deps: IdbCompanionSpawnDeps = {
    resolveBinary: async () => ({ path: BINARY_PATH, source: 'env' }),
    spawnCompanion: (request) => {
      spawnRequests.push(request);
      const fake = createFakeCompanion();
      fakes.push(fake);
      fake.ready(server.endpoint);
      return fake.handle;
    },
    createSocketDirectory: async (udid) => {
      const directory = `/mock-sockets/${udid}-${socketDirectories.length}`;
      socketDirectories.push(directory);
      return directory;
    },
    removeSocketDirectory: async (directory) => {
      removedDirectories.push(directory);
    },
  };

  return { deps, spawnRequests, fakes, socketDirectories, removedDirectories };
}

function createManager(
  harness: CompanionHarness,
  transport: MockIdbServerTransport,
): IdbCompanionManager {
  const manager = new IdbCompanionManager({
    env: {},
    transport,
    deps: harness.deps,
    idleShutdownSeconds: 42,
  });
  managers.push(manager);
  return manager;
}

async function startServer(options: {
  transport: MockIdbServerTransport;
}): Promise<MockIdbServerHandle> {
  const server = await startMockIdbServer(options);
  servers.push(server);
  return server;
}

describe('buildCompanionArgs', () => {
  it('binds a loopback TCP port and omits a device set path by default', () => {
    expect(
      buildCompanionArgs({
        udid: 'SIM-1',
        simulatorSetPath: undefined,
        transport: 'tcp',
        socketPath: '',
        idleShutdownSeconds: 300,
      }),
    ).toEqual([
      '--udid',
      'SIM-1',
      '--only',
      'simulator',
      '--terminate-offline',
      '1',
      '--idle-shutdown-time',
      '300',
      '--log-level',
      'info',
      '--grpc-bind-address',
      '127.0.0.1',
      '--grpc-port',
      '0',
    ]);
  });

  it('names the device set path when one is given', () => {
    const args = buildCompanionArgs({
      udid: 'SIM-1',
      simulatorSetPath: '/tmp/Foldable.simulatorset',
      transport: 'tcp',
      socketPath: '',
      idleShutdownSeconds: 42,
    });
    expect(args.slice(0, 4)).toEqual([
      '--udid',
      'SIM-1',
      '--device-set-path',
      '/tmp/Foldable.simulatorset',
    ]);
  });

  it('binds a Unix domain socket instead of a TCP port', () => {
    const args = buildCompanionArgs({
      udid: 'SIM-1',
      simulatorSetPath: undefined,
      transport: 'uds',
      socketPath: '/mock-sockets/sim/grpc.sock',
      idleShutdownSeconds: 300,
    });
    expect(args).toContain('--grpc-domain-sock');
    expect(args).toContain('/mock-sockets/sim/grpc.sock');
    expect(args).not.toContain('--grpc-port');
  });
});

describe('parseCompanionReadyLine', () => {
  it('reads a TCP ready line', () => {
    expect(parseCompanionReadyLine('{"grpc_port":54321}')).toEqual({
      kind: 'tcp',
      host: '127.0.0.1',
      port: 54321,
    });
  });

  it('reads a UDS ready line', () => {
    expect(parseCompanionReadyLine('{"grpc_path":"/tmp/idb.sock"}')).toEqual({
      kind: 'uds',
      socketPath: '/tmp/idb.sock',
    });
  });

  it('ignores ordinary log noise', () => {
    expect(parseCompanionReadyLine('INFO: idb_companion starting')).toBeUndefined();
    expect(parseCompanionReadyLine('')).toBeUndefined();
    expect(parseCompanionReadyLine('{"grpc_port":1')).toBeUndefined();
  });

  it('rejects ports outside the TCP range and non-integer ports', () => {
    expect(parseCompanionReadyLine('{"grpc_port":0}')).toBeUndefined();
    expect(parseCompanionReadyLine('{"grpc_port":70000}')).toBeUndefined();
    expect(parseCompanionReadyLine('{"grpc_port":1.5}')).toBeUndefined();
    expect(parseCompanionReadyLine('{"grpc_port":"123"}')).toBeUndefined();
    expect(parseCompanionReadyLine('{"grpc_path":"   "}')).toBeUndefined();
  });
});

describe.each(['tcp', 'uds'] as const)('IdbCompanionManager over %s', (transport) => {
  it('starts one companion, connects, and caches its companion info', async () => {
    const server = await startServer({ transport });
    const harness = createHarness(server);
    const manager = createManager(harness, transport);

    const session: IdbCompanionSession = await manager.ensureSession(DEVICE);

    expect(harness.spawnRequests).toHaveLength(1);
    expect(harness.spawnRequests[0]).toMatchObject({
      binaryPath: BINARY_PATH,
      transport,
    });
    expect(session.info).toMatchObject({ udid: 'MOCK-IDB-UDID', hidText: true });
    expect(session.endpoint).toEqual(server.endpoint);
    expect(manager.getLiveSession(DEVICE)).toBe(session);
    expect(server.recordedCalls.map((call) => call.method)).toContain(
      '/idb.CompanionService/connect',
    );

    if (transport === 'uds') {
      expect(harness.spawnRequests[0]?.args).toContain('--grpc-domain-sock');
      expect(harness.socketDirectories).toHaveLength(1);
    } else {
      expect(harness.spawnRequests[0]?.args).toEqual(
        expect.arrayContaining(['--grpc-bind-address', '127.0.0.1', '--grpc-port', '0']),
      );
    }
  });

  it('reuses one live session across repeated ensureSession calls', async () => {
    const server = await startServer({ transport });
    const harness = createHarness(server);
    const manager = createManager(harness, transport);

    const first = await manager.ensureSession(DEVICE);
    const second = await manager.ensureSession(DEVICE);

    expect(second).toBe(first);
    expect(harness.spawnRequests).toHaveLength(1);
  });

  it('deduplicates concurrent ensureSession calls into one startup', async () => {
    const server = await startServer({ transport });
    const harness = createHarness(server);
    const manager = createManager(harness, transport);

    const [first, second] = await Promise.all([
      manager.ensureSession(DEVICE),
      manager.ensureSession(DEVICE),
    ]);

    expect(second).toBe(first);
    expect(harness.spawnRequests).toHaveLength(1);
  });

  it('keeps one session per (udid, simulatorSetPath) key', async () => {
    const server = await startServer({ transport });
    const harness = createHarness(server);
    const manager = createManager(harness, transport);

    const defaultSet = await manager.ensureSession(DEVICE);
    const otherSet = await manager.ensureSession(OTHER_SET_DEVICE);

    expect(otherSet).not.toBe(defaultSet);
    expect(harness.spawnRequests).toHaveLength(2);
    expect(harness.spawnRequests[1]?.args).toEqual(
      expect.arrayContaining(['--device-set-path', '/tmp/Foldable.simulatorset']),
    );
  });

  it('warms silently and answers undefined when the binary is missing', async () => {
    const manager = new IdbCompanionManager({
      env: {},
      transport,
      deps: {
        resolveBinary: async () => undefined,
      },
    });
    managers.push(manager);

    await expect(manager.warm(DEVICE)).resolves.toBeUndefined();
    await expect(manager.ensureSession(DEVICE)).rejects.toMatchObject({
      code: 'TOOL_MISSING',
      details: { reason: 'idb_companion_not_found', dispatched: 'no' },
    });
  });

  it('warms silently and answers undefined when the process exits early', async () => {
    const manager = new IdbCompanionManager({
      env: {},
      transport,
      deps: {
        resolveBinary: async () => ({ path: BINARY_PATH, source: 'env' }),
        spawnCompanion: () => {
          const fake = createFakeCompanion();
          fake.exit(1);
          return fake.handle;
        },
      },
    });
    managers.push(manager);

    await expect(manager.warm(DEVICE)).resolves.toBeUndefined();
  });

  it('evicts a session whose HTTP/2 client closed and restarts cleanly', async () => {
    const server = await startServer({ transport });
    const harness = createHarness(server);
    const manager = createManager(harness, transport);

    const first = await manager.ensureSession(DEVICE);
    first.client.destroy();
    await waitForCondition(() => manager.getLiveSession(DEVICE) === undefined, {
      label: 'client close eviction',
    });

    const second = await manager.ensureSession(DEVICE);

    expect(second).not.toBe(first);
    expect(harness.spawnRequests).toHaveLength(2);
  });

  it('evicts a session whose process exited and restarts cleanly', async () => {
    const server = await startServer({ transport });
    const harness = createHarness(server);
    const manager = createManager(harness, transport);

    const first = await manager.ensureSession(DEVICE);
    harness.fakes[0]?.exit(0);
    await waitForCondition(() => manager.getLiveSession(DEVICE) === undefined, {
      label: 'process exit eviction',
    });

    const second = await manager.ensureSession(DEVICE);

    expect(second).not.toBe(first);
    expect(harness.spawnRequests).toHaveLength(2);
  });

  it('shuts down clients, signals processes, and forgets every session', async () => {
    const server = await startServer({ transport });
    const harness = createHarness(server);
    const manager = createManager(harness, transport);
    const session = await manager.ensureSession(DEVICE);

    await manager.shutdown();
    await manager.shutdown();

    expect(session.client.isClosed()).toBe(true);
    expect(harness.fakes[0]?.signals).toContain('SIGTERM');
    expect(manager.getLiveSession(DEVICE)).toBeUndefined();
    await expect(manager.ensureSession(DEVICE)).rejects.toMatchObject({
      details: { reason: 'idb_companion_unavailable', dispatched: 'no' },
    });
    if (transport === 'uds') {
      expect(harness.removedDirectories).toEqual(harness.socketDirectories);
    }
  });
});

describe('IdbCompanionManager lifecycle hardening', () => {
  it('drains 256 KiB of stderr so the companion still reports its ready line', async () => {
    const server = await startServer({ transport: 'tcp' });
    const endpoint = server.endpoint;
    if (endpoint.kind !== 'tcp') throw new Error('Expected a TCP mock companion');
    const directory = await mkdtempForTest('agent-device-noisy-companion-');
    const scriptPath = path.join(directory, 'noisy-companion.mjs');
    await writeFile(
      scriptPath,
      [
        '#!/usr/bin/env node',
        "const size = Number(process.env.STDERR_BYTES ?? '0');",
        "process.stderr.write('e'.repeat(size));",
        String.raw`process.stdout.write(JSON.stringify({ grpc_port: Number(process.env.MOCK_GRPC_PORT) }) + '\n');`,
        'setInterval(() => {}, 1000);',
        '',
      ].join('\n'),
      { mode: 0o755 },
    );
    const manager = new IdbCompanionManager({
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        STDERR_BYTES: '262144',
        MOCK_GRPC_PORT: String(endpoint.port),
      },
      transport: 'tcp',
      deps: { resolveBinary: async () => ({ path: scriptPath, source: 'env' }) },
      startupTimeoutMs: 4_000,
    });
    managers.push(manager);

    try {
      const session = await manager.ensureSession(DEVICE);
      expect(session.endpoint).toEqual(endpoint);
    } finally {
      await manager.shutdown().catch(ignoreError);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('refuses a new spawn inside the failed-start cooldown until eviction clears it', async () => {
    const spawnRequests: IdbCompanionSpawnRequest[] = [];
    const manager = new IdbCompanionManager({
      env: {},
      transport: 'tcp',
      failedStartCooldownMs: 60_000,
      deps: {
        resolveBinary: async () => ({ path: BINARY_PATH, source: 'env' }),
        spawnCompanion: (request) => {
          spawnRequests.push(request);
          const fake = createFakeCompanion();
          fake.exit(1);
          return fake.handle;
        },
      },
    });
    managers.push(manager);

    await expect(manager.ensureSession(DEVICE)).rejects.toMatchObject({
      details: { reason: 'idb_companion_start_failed', dispatched: 'no' },
    });
    await expect(manager.ensureSession(DEVICE)).rejects.toMatchObject({
      details: { reason: 'idb_companion_start_failed', dispatched: 'no' },
    });
    expect(spawnRequests).toHaveLength(1);

    await manager.evictSession(DEVICE);
    await expect(manager.ensureSession(DEVICE)).rejects.toMatchObject({
      details: { reason: 'idb_companion_start_failed', dispatched: 'no' },
    });
    expect(spawnRequests).toHaveLength(2);
  });

  it('keeps one session key per developer directory so two Xcodes never collide', () => {
    expect(idbCompanionSessionKey('SIM-1', '/set', '/Applications/Xcode-16.app')).not.toBe(
      idbCompanionSessionKey('SIM-1', '/set', '/Applications/Xcode-17.app'),
    );
    expect(idbCompanionSessionKey('SIM-1', '/set', '/Applications/Xcode-16.app')).toBe(
      'SIM-1\u0000/set\u0000/Applications/Xcode-16.app',
    );
  });

  it('falls back to loopback TCP when a UDS path exceeds the sun_path limit', async () => {
    const server = await startServer({ transport: 'tcp' });
    const base = createHarness(server);
    const harness: CompanionHarness = {
      ...base,
      deps: {
        ...base.deps,
        createSocketDirectory: async () => `/mock-sockets/${'d'.repeat(100)}`,
      },
    };
    const manager = createManager(harness, 'uds');

    const session = await manager.ensureSession(DEVICE);

    expect(harness.spawnRequests[0]?.transport).toBe('tcp');
    expect(harness.spawnRequests[0]?.args).toEqual(
      expect.arrayContaining(['--grpc-bind-address', '127.0.0.1', '--grpc-port', '0']),
    );
    expect(session.endpoint).toEqual(server.endpoint);
  });

  it('waits for an in-flight startup to terminate before shutdown resolves', async () => {
    const fakes: FakeCompanion[] = [];
    const manager = new IdbCompanionManager({
      env: {},
      transport: 'tcp',
      startupTimeoutMs: 5_000,
      deps: {
        resolveBinary: async () => ({ path: BINARY_PATH, source: 'env' }),
        spawnCompanion: () => {
          const fake = createFakeCompanion();
          fakes.push(fake);
          return fake.handle;
        },
      },
    });
    managers.push(manager);

    const startup = manager.ensureSession(DEVICE);
    await waitForCondition(() => fakes.length === 1, { label: 'the companion spawn' });

    await manager.shutdown();

    expect(fakes[0]?.signals).toContain('SIGTERM');
    await expect(startup).rejects.toBeInstanceOf(Error);
  });
});

function ignoreError(): void {
  return undefined;
}
