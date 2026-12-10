import { Buffer } from 'node:buffer';
import { chmod, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindTestCommandHost } from '@agent-device/test-kit';

import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, isRequestCanceledError } from '@agent-device/kernel/errors';
import type { EnvMap } from '@agent-device/kernel/source-value';

import { mkdtempForTest } from '../__tests__/tmp-dir.ts';
import type { AppleDeviceDisplay } from '../core/display-inventory.ts';
import {
  captureSimulatorScreenshotWithFallback,
  captureSimulatorScreenshotWithIdb,
} from '../core/screenshot.ts';
import { IDB_SCREENSHOT_FORMATS } from './idb-proto.ts';
import { shutdownSharedSimulatorNativeController } from './index.ts';
import { startMockIdbServer, type MockIdbServerHandle } from './mock-idb-server.fixtures.ts';

bindTestCommandHost();

const DEVICE: DeviceInfo = {
  platform: 'apple',
  appleOs: 'ios',
  id: 'SIM-UDID-1',
  name: 'iPhone 16',
  kind: 'simulator',
  target: 'mobile',
  booted: true,
};

type StatusBarHold = <T>(
  device: DeviceInfo,
  capture: () => Promise<T>,
  signal?: AbortSignal,
) => Promise<T>;

function statusBarSpy() {
  const spy = vi.fn(
    async (_device: DeviceInfo, capture: () => Promise<unknown>) => await capture(),
  );
  const fn: StatusBarHold = async (device, capture) => (await spy(device, capture)) as never;
  return Object.assign(fn, { spy });
}

function displayWith(overrides: Partial<AppleDeviceDisplay> = {}): AppleDeviceDisplay {
  return {
    name: 'LCD',
    displayId: 1,
    power: 'lit',
    primary: true,
    widthPx: 1398,
    heightPx: 2034,
    pointScale: 3,
    currentOrientation: 'rot0',
    integrated: true,
    ...overrides,
  };
}

describe('captureSimulatorScreenshotWithFallback companion fast path', () => {
  it('uses the companion capture and normalizes with its screen scale', async () => {
    const tmpDir = await mkdtempForTest('agent-device-idb-screenshot-');
    const outPath = path.join(tmpDir, 'screen.png');
    const withStatusBarHeld = statusBarSpy();
    const withNormalizedStatusBar = statusBarSpy();
    const captureWithRetry = vi.fn(async () => {});
    const captureWithRunner = vi.fn(async () => undefined);
    const normalizeDensity = vi.fn(async () => {});
    const captureWithIdb = vi.fn(async () => ({ screenScale: 3 }));

    await captureSimulatorScreenshotWithFallback(DEVICE, outPath, {
      env: {},
      pixelDensity: 2,
      deps: {
        ensureBooted: async () => {},
        withNormalizedStatusBar,
        withStatusBarHeld,
        isKnownSinglePanel: () => true,
        resolveCaptureTarget: async () => ({}),
        captureWithRetry,
        normalizeDensity,
        captureWithIdb,
        captureWithRunner,
        shouldFallbackToRunner: () => false,
      },
    });

    expect(captureWithIdb).toHaveBeenCalledTimes(1);
    expect(captureWithRetry).not.toHaveBeenCalled();
    expect(captureWithRunner).not.toHaveBeenCalled();
    expect(normalizeDensity).toHaveBeenCalledWith(DEVICE, outPath, 2, 3);
    expect(withStatusBarHeld.spy).toHaveBeenCalledTimes(1);
    expect(withNormalizedStatusBar.spy).not.toHaveBeenCalled();
  });

  it('keeps a black-masked capture on simctl', async () => {
    const tmpDir = await mkdtempForTest('agent-device-idb-screenshot-mask-');
    const outPath = path.join(tmpDir, 'screen.png');
    const withStatusBarHeld = statusBarSpy();
    const captureWithRetry = vi.fn(async () => {});
    const normalizeDensity = vi.fn(async () => {});
    const captureWithIdb = vi.fn(async () => ({ screenScale: 3 }));

    await captureSimulatorScreenshotWithFallback(DEVICE, outPath, {
      env: {},
      screenMask: 'black',
      deps: {
        ensureBooted: async () => {},
        withStatusBarHeld,
        isKnownSinglePanel: () => true,
        resolveCaptureTarget: async () => ({}),
        captureWithRetry,
        normalizeDensity,
        captureWithIdb,
        captureWithRunner: async () => undefined,
        shouldFallbackToRunner: () => false,
      },
    });

    expect(captureWithIdb).not.toHaveBeenCalled();
    expect(captureWithRetry).toHaveBeenCalledWith(DEVICE, outPath, 'black', undefined);
    expect(normalizeDensity).toHaveBeenCalledWith(DEVICE, outPath, undefined, undefined);
    expect(withStatusBarHeld.spy).toHaveBeenCalledTimes(1);
  });

  it('keeps a named foldable panel on simctl and names the panel as the source scale', async () => {
    const tmpDir = await mkdtempForTest('agent-device-idb-screenshot-display-');
    const outPath = path.join(tmpDir, 'screen.png');
    const panel = displayWith({ pointScale: 2 });
    const withStatusBarHeld = statusBarSpy();
    const captureWithRetry = vi.fn(async () => {});
    const normalizeDensity = vi.fn(async () => {});
    const captureWithIdb = vi.fn(async () => ({ screenScale: 3 }));

    const facts = await captureSimulatorScreenshotWithFallback(DEVICE, outPath, {
      env: {},
      deps: {
        ensureBooted: async () => {},
        withStatusBarHeld,
        isKnownSinglePanel: () => false,
        resolveCaptureTarget: async () => ({
          display: panel,
        }),
        captureWithRetry,
        normalizeDensity,
        captureWithIdb,
        captureWithRunner: async () => undefined,
        shouldFallbackToRunner: () => false,
      },
    });

    expect(captureWithIdb).not.toHaveBeenCalled();
    expect(captureWithRetry).toHaveBeenCalledWith(DEVICE, outPath, undefined, panel);
    expect(normalizeDensity).toHaveBeenCalledWith(DEVICE, outPath, undefined, 2);
    expect(facts).toEqual({});
  });

  it('falls back to simctl and then the runner when the companion capture is unavailable', async () => {
    const tmpDir = await mkdtempForTest('agent-device-idb-screenshot-fallback-');
    const outPath = path.join(tmpDir, 'screen.png');
    const withStatusBarHeld = statusBarSpy();
    const captureWithRetry = vi.fn(async () => {
      throw new Error('simctl screenshot failed');
    });
    const captureWithRunner = vi.fn(async () => undefined);
    const normalizeDensity = vi.fn(async () => {});
    const captureWithIdb = vi.fn(async () => undefined);

    await captureSimulatorScreenshotWithFallback(DEVICE, outPath, {
      env: {},
      deps: {
        ensureBooted: async () => {},
        withStatusBarHeld,
        isKnownSinglePanel: () => true,
        resolveCaptureTarget: async () => ({}),
        captureWithRetry,
        normalizeDensity,
        captureWithIdb,
        captureWithRunner,
        shouldFallbackToRunner: () => true,
      },
    });

    expect(captureWithIdb).toHaveBeenCalledTimes(1);
    expect(captureWithRetry).toHaveBeenCalledTimes(1);
    expect(captureWithRunner).toHaveBeenCalledTimes(1);
    expect(normalizeDensity).toHaveBeenCalledWith(DEVICE, outPath, undefined, undefined);
    expect(withStatusBarHeld.spy).toHaveBeenCalledTimes(1);
  });
});

describe('captureSimulatorScreenshotWithIdb live companion', () => {
  const servers: MockIdbServerHandle[] = [];
  const directories: string[] = [];

  afterEach(async () => {
    await shutdownSharedSimulatorNativeController();
    await Promise.all(servers.splice(0).map(async (server) => await server.close()));
    for (const directory of directories.splice(0)) {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('writes the PNG bytes the companion encoded', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
    const server = await startMockIdbServer({
      transport: 'tcp',
      screenshotPng: png,
      screenScale: 3,
    });
    servers.push(server);
    if (server.endpoint.kind !== 'tcp') throw new Error('Expected a TCP mock endpoint');
    const port = server.endpoint.port;

    const binDir = await mkdtempForTest('agent-device-idb-companion-bin-');
    directories.push(binDir);
    const binPath = path.join(binDir, 'idb_companion');
    await writeFile(binPath, `#!/bin/sh\necho '{"grpc_port":${port}}'\nexec sleep 30\n`);
    await chmod(binPath, 0o755);

    const outDir = await mkdtempForTest('agent-device-idb-companion-shot-');
    directories.push(outDir);
    const outPath = path.join(outDir, 'screen.png');
    const env: Readonly<EnvMap> = {
      AGENT_DEVICE_IDB_COMPANION_BIN: binPath,
      AGENT_DEVICE_IDB_TRANSPORT: 'tcp',
    };

    const result = await captureSimulatorScreenshotWithIdb(DEVICE, outPath, { env });

    expect(result).toEqual({ screenScale: 3 });
    expect((await readFile(outPath)).equals(png)).toBe(true);
    expect(server.recordedScreenshots).toHaveLength(1);
    expect(server.recordedScreenshots[0]).toMatchObject({
      format: IDB_SCREENSHOT_FORMATS.PNG,
    });
  });
});

describe('captureSimulatorScreenshotWithIdb backend selection and cancellation', () => {
  afterEach(async () => {
    await shutdownSharedSimulatorNativeController();
  });

  async function missingCompanionPath(): Promise<string> {
    const dir = await mkdtempForTest('agent-device-idb-missing-bin-');
    return path.join(dir, 'idb_companion');
  }

  it('throws the typed failure under an explicit idb selection instead of using simctl', async () => {
    const env: Readonly<EnvMap> = {
      AGENT_DEVICE_IOS_SIMULATOR_BACKEND: 'idb',
      AGENT_DEVICE_IDB_COMPANION_BIN: await missingCompanionPath(),
      AGENT_DEVICE_IDB_TRANSPORT: 'tcp',
    };

    const error = await captureSimulatorScreenshotWithIdb(DEVICE, '/tmp/unused.png', { env }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).details).toMatchObject({
      reason: 'idb_companion_override_missing',
      dispatched: 'no',
    });
  });

  it('answers undefined under auto so the simctl capture follows', async () => {
    const env: Readonly<EnvMap> = {
      AGENT_DEVICE_IDB_COMPANION_BIN: await missingCompanionPath(),
      AGENT_DEVICE_IDB_TRANSPORT: 'tcp',
    };

    await expect(
      captureSimulatorScreenshotWithIdb(DEVICE, '/tmp/unused.png', { env }),
    ).resolves.toBeUndefined();
  });

  it('throws a canceled error for a request that is already canceled', async () => {
    const abort = new AbortController();
    abort.abort();

    const error = await captureSimulatorScreenshotWithIdb(DEVICE, '/tmp/unused.png', {
      env: {},
      signal: abort.signal,
    }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(isRequestCanceledError(error)).toBe(true);
  });
});
