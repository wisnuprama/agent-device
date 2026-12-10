import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DeviceInfo } from '@agent-device/kernel/device';
import { AppError, createRequestCanceledError } from '@agent-device/kernel/errors';
import type { EnvMap } from '@agent-device/kernel/source-value';

import {
  IDB_TRANSPORT_ENV,
  IOS_SIMULATOR_BACKEND_ENV,
  isLocalIdbEligibleSimulator,
  readIdbTransportMode,
  readIosSimulatorBackend,
  resolveEffectiveIdbTransport,
} from './backend-config.ts';
import {
  SIMULATOR_NATIVE_REASONS,
  isSafeToFallbackToXctest,
  simulatorNativeError,
} from './errors.ts';
import { IdbCompanionManager } from './companion-manager.ts';
import {
  SimulatorNativeController,
  getSharedSimulatorNativeController,
  registerSimulatorNativeRuntimeOwner,
  releaseSimulatorNativeRuntimeOwner,
  shutdownSharedSimulatorNativeController,
} from './index.ts';

type DeviceOverrides = Partial<Pick<DeviceInfo, 'platform' | 'kind' | 'appleOs' | 'target'>>;

function simulator(overrides: DeviceOverrides = {}): DeviceInfo {
  return {
    platform: 'apple',
    id: 'SIM-UDID',
    name: 'iPhone 17',
    kind: 'simulator',
    appleOs: 'ios',
    ...overrides,
  } as DeviceInfo;
}

function captureAppError(action: () => unknown): AppError {
  try {
    action();
  } catch (error) {
    if (error instanceof AppError) return error;
    throw error;
  }
  throw new Error('Expected an AppError to be thrown');
}

describe('readIosSimulatorBackend', () => {
  it.each([
    ['an absent variable', {}],
    ['an empty value', { [IOS_SIMULATOR_BACKEND_ENV]: '' }],
    ['a blank value', { [IOS_SIMULATOR_BACKEND_ENV]: '   ' }],
  ])('returns auto for %s', (_label, env) => {
    expect(readIosSimulatorBackend(env)).toBe('auto');
  });

  it.each(['idb', 'xctest', 'auto', '  IDB  ', 'XCTest', '\tauto\n'])(
    'normalizes %j to its declared choice',
    (value) => {
      expect(readIosSimulatorBackend({ [IOS_SIMULATOR_BACKEND_ENV]: value })).toBe(
        value.trim().toLowerCase(),
      );
    },
  );

  it('rejects an unknown backend with INVALID_ARGS and names the variable', () => {
    const error = captureAppError(() =>
      readIosSimulatorBackend({ [IOS_SIMULATOR_BACKEND_ENV]: 'maestro' }),
    );
    expect(error.code).toBe('INVALID_ARGS');
    expect(error.details).toMatchObject({
      envVar: IOS_SIMULATOR_BACKEND_ENV,
      value: 'maestro',
      allowed: ['auto', 'idb', 'xctest'],
    });
  });
});

describe('readIdbTransportMode', () => {
  it.each([
    ['an absent variable', {}],
    ['an empty value', { [IDB_TRANSPORT_ENV]: '' }],
    ['a blank value', { [IDB_TRANSPORT_ENV]: ' ' }],
  ])('returns auto for %s', (_label, env) => {
    expect(readIdbTransportMode(env)).toBe('auto');
  });

  it.each(['tcp', 'uds', 'auto', '  TCP ', 'UDS'])(
    'normalizes %j to its declared choice',
    (value) => {
      expect(readIdbTransportMode({ [IDB_TRANSPORT_ENV]: value })).toBe(value.trim().toLowerCase());
    },
  );

  it('rejects an unknown transport with INVALID_ARGS and names the variable', () => {
    const error = captureAppError(() => readIdbTransportMode({ [IDB_TRANSPORT_ENV]: 'quic' }));
    expect(error.code).toBe('INVALID_ARGS');
    expect(error.details).toMatchObject({
      envVar: IDB_TRANSPORT_ENV,
      value: 'quic',
      allowed: ['auto', 'tcp', 'uds'],
    });
  });
});

describe('resolveEffectiveIdbTransport', () => {
  it.each([
    [true, 'tcp'],
    [false, 'uds'],
  ] as const)('resolves auto with runtimeIsBun=%s to %s', (runtimeIsBun, expected) => {
    expect(resolveEffectiveIdbTransport('auto', runtimeIsBun)).toBe(expected);
  });

  it.each(['tcp', 'uds'] as const)('honors an explicit %s selection', (mode) => {
    expect(resolveEffectiveIdbTransport(mode, true)).toBe(mode);
    expect(resolveEffectiveIdbTransport(mode, false)).toBe(mode);
  });
});

describe('isLocalIdbEligibleSimulator', () => {
  it.each([
    ['a modern iOS simulator', simulator()],
    ['an iPadOS simulator', simulator({ appleOs: 'ipados' })],
    ['a legacy record without appleOs', simulator({ appleOs: undefined })],
  ])('accepts %s', (_label, device) => {
    expect(isLocalIdbEligibleSimulator(device)).toBe(true);
  });

  it.each([
    ['a physical iOS device', simulator({ kind: 'device' })],
    ['an iPadOS hardware device', simulator({ kind: 'device', appleOs: 'ipados' })],
    ['a tvOS simulator', simulator({ appleOs: 'tvos', target: 'tv' })],
    ['a visionOS simulator', simulator({ appleOs: 'visionos' })],
    ['a watchOS simulator', simulator({ appleOs: 'watchos' })],
    ['the macOS host', simulator({ appleOs: 'macos', target: 'desktop' })],
    [
      'an Android emulator',
      { platform: 'android', id: 'emulator-5554', name: 'Pixel', kind: 'emulator' },
    ],
  ])('rejects %s', (_label, device) => {
    expect(isLocalIdbEligibleSimulator(device as DeviceInfo)).toBe(false);
  });
});

describe('simulatorNativeError', () => {
  it('carries the declared reason and dispatch disclosure in details', () => {
    const error = simulatorNativeError('COMMAND_FAILED', 'protocol broke', {
      reason: SIMULATOR_NATIVE_REASONS.protocolError.reason,
      dispatched: 'no',
    });
    expect(error).toBeInstanceOf(AppError);
    expect(error.code).toBe('COMMAND_FAILED');
    expect(error.details).toMatchObject({
      reason: 'idb_protocol_error',
      dispatched: 'no',
    });
  });

  it('widens yes to unknown on the wire', () => {
    const error = simulatorNativeError('COMMAND_FAILED', 'landed', {
      reason: SIMULATOR_NATIVE_REASONS.grpcError.reason,
      dispatched: 'yes',
    });
    expect(error.details?.dispatched).toBe('unknown');
  });

  it('keeps unknown as unknown on the wire', () => {
    const error = simulatorNativeError('COMMAND_FAILED', 'maybe landed', {
      reason: SIMULATOR_NATIVE_REASONS.grpcError.reason,
      dispatched: 'unknown',
    });
    expect(error.details?.dispatched).toBe('unknown');
  });

  it('omits dispatched when the caller did not classify the attempt', () => {
    const error = simulatorNativeError('COMMAND_FAILED', 'unclassified', {
      reason: SIMULATOR_NATIVE_REASONS.grpcError.reason,
    });
    expect(error.details).not.toHaveProperty('dispatched');
  });
});

describe('isSafeToFallbackToXctest', () => {
  it.each([
    SIMULATOR_NATIVE_REASONS.binaryNotFound.reason,
    SIMULATOR_NATIVE_REASONS.companionUnavailable.reason,
    SIMULATOR_NATIVE_REASONS.companionStartFailed.reason,
    SIMULATOR_NATIVE_REASONS.unsupportedOperation.reason,
  ])('accepts the allowlisted %s failure that provably reached nothing', (reason) => {
    const error = simulatorNativeError('COMMAND_FAILED', 'no device traffic', {
      reason,
      dispatched: 'no',
    });
    expect(isSafeToFallbackToXctest(error)).toBe(true);
  });

  it.each([
    SIMULATOR_NATIVE_REASONS.grpcError.reason,
    SIMULATOR_NATIVE_REASONS.timeout.reason,
    SIMULATOR_NATIVE_REASONS.protocolError.reason,
    SIMULATOR_NATIVE_REASONS.streamClosed.reason,
    SIMULATOR_NATIVE_REASONS.binaryOverrideMissing.reason,
  ])('refuses %s even when nothing dispatched', (reason) => {
    const error = simulatorNativeError('COMMAND_FAILED', 'not an availability failure', {
      reason,
      dispatched: 'no',
    });
    expect(isSafeToFallbackToXctest(error)).toBe(false);
  });

  it('refuses an allowlisted reason without a dispatch disclosure', () => {
    const error = simulatorNativeError('COMMAND_FAILED', 'unclassified', {
      reason: SIMULATOR_NATIVE_REASONS.companionUnavailable.reason,
    });
    expect(isSafeToFallbackToXctest(error)).toBe(false);
  });

  it('refuses a DOM AbortError', () => {
    expect(isSafeToFallbackToXctest(new DOMException('aborted', 'AbortError'))).toBe(false);
  });

  it.each(['unknown', 'yes'] as const)('refuses dispatched=%s', (dispatched) => {
    const error = simulatorNativeError('COMMAND_FAILED', 'may have landed', {
      reason: SIMULATOR_NATIVE_REASONS.grpcError.reason,
      dispatched,
    });
    expect(isSafeToFallbackToXctest(error)).toBe(false);
  });

  it.each([
    SIMULATOR_NATIVE_REASONS.humanHasControl.reason,
    SIMULATOR_NATIVE_REASONS.staleObservationRequired.reason,
  ])('refuses the %s refusal even when nothing dispatched', (reason) => {
    const error = simulatorNativeError('DEVICE_IN_USE', 'refused', {
      reason,
      dispatched: 'no',
    });
    expect(isSafeToFallbackToXctest(error)).toBe(false);
  });

  it('refuses a canceled request', () => {
    expect(isSafeToFallbackToXctest(createRequestCanceledError({ dispatched: 'no' }))).toBe(false);
  });

  it('refuses an untyped failure', () => {
    expect(isSafeToFallbackToXctest(new Error('plain failure'))).toBe(false);
    expect(isSafeToFallbackToXctest('not an error')).toBe(false);
    expect(isSafeToFallbackToXctest(undefined)).toBe(false);
  });
});

describe('tryGetClient backend selection', () => {
  const managers: IdbCompanionManager[] = [];
  afterEach(async () => {
    for (const manager of managers.splice(0)) await manager.shutdown();
  });

  function controllerWithoutBinary(env: Readonly<EnvMap>): SimulatorNativeController {
    const manager = new IdbCompanionManager({
      env,
      transport: 'tcp',
      deps: { resolveBinary: async () => undefined },
    });
    managers.push(manager);
    return new SimulatorNativeController({ env, manager });
  }

  it('answers undefined under auto when no companion binary exists', async () => {
    const controller = controllerWithoutBinary({});
    await expect(controller.tryGetClient(simulator())).resolves.toBeUndefined();
  });

  it('throws the typed failure under an explicit idb selection when no binary exists', async () => {
    const controller = controllerWithoutBinary({ [IOS_SIMULATOR_BACKEND_ENV]: 'idb' });
    const error = await controller.tryGetClient(simulator()).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).details).toMatchObject({
      reason: SIMULATOR_NATIVE_REASONS.binaryNotFound.reason,
      dispatched: 'no',
    });
  });

  it('throws the abort reason of a request that is already canceled', async () => {
    const controller = controllerWithoutBinary({});
    const abort = new AbortController();
    const reason = createRequestCanceledError();
    abort.abort(reason);
    await expect(controller.tryGetClient(simulator(), { signal: abort.signal })).rejects.toBe(
      reason,
    );
  });
});

describe('shared controller registry', () => {
  afterEach(async () => {
    await shutdownSharedSimulatorNativeController();
  });

  it('shares one controller per configuration fingerprint', () => {
    const first = getSharedSimulatorNativeController({ AGENT_DEVICE_IDB_TRANSPORT: 'tcp' });
    const second = getSharedSimulatorNativeController({ AGENT_DEVICE_IDB_TRANSPORT: ' tcp ' });
    expect(second).toBe(first);
  });

  it.each([
    ['backend', { [IOS_SIMULATOR_BACKEND_ENV]: 'idb' }],
    ['Xcode', { DEVELOPER_DIR: '/Applications/Xcode-beta.app/Contents/Developer' }],
    ['companion binary', { AGENT_DEVICE_IDB_COMPANION_BIN: '/opt/idb/idb_companion' }],
    ['transport', { [IDB_TRANSPORT_ENV]: 'uds' }],
  ])('isolates a different %s', (_label, overrides) => {
    const base = getSharedSimulatorNativeController({ [IDB_TRANSPORT_ENV]: 'tcp' });
    const other = getSharedSimulatorNativeController({ [IDB_TRANSPORT_ENV]: 'tcp', ...overrides });
    expect(other).not.toBe(base);
    expect(getSharedSimulatorNativeController({ [IDB_TRANSPORT_ENV]: 'tcp', ...overrides })).toBe(
      other,
    );
  });

  it('keeps the shared controllers while another runtime owner is live', async () => {
    const daemon = registerSimulatorNativeRuntimeOwner();
    const gateway = registerSimulatorNativeRuntimeOwner();
    const controller = getSharedSimulatorNativeController({});
    const shutdown = vi.spyOn(controller, 'shutdown');

    await releaseSimulatorNativeRuntimeOwner(gateway);
    expect(shutdown).not.toHaveBeenCalled();
    expect(getSharedSimulatorNativeController({})).toBe(controller);

    await releaseSimulatorNativeRuntimeOwner(daemon);
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(getSharedSimulatorNativeController({})).not.toBe(controller);
  });

  it('ignores a second release of the same owner', async () => {
    const owner = registerSimulatorNativeRuntimeOwner();
    const other = registerSimulatorNativeRuntimeOwner();
    const controller = getSharedSimulatorNativeController({});
    const shutdown = vi.spyOn(controller, 'shutdown');

    await releaseSimulatorNativeRuntimeOwner(owner);
    await releaseSimulatorNativeRuntimeOwner(owner);
    expect(shutdown).not.toHaveBeenCalled();

    await releaseSimulatorNativeRuntimeOwner(other);
    expect(shutdown).toHaveBeenCalledTimes(1);
  });
});
