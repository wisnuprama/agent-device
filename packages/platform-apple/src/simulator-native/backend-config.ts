import { isHandheldAppleSimulator, type DeviceInfo } from '@agent-device/kernel/device';
import { AppError } from '@agent-device/kernel/errors';
import type { EnvMap } from '@agent-device/kernel/source-value';

/** The backends that may drive a local iOS simulator. */
export const IOS_SIMULATOR_BACKENDS = ['auto', 'idb', 'xctest'] as const;

/** One selected iOS simulator backend. `auto` prefers the native companion when it is available. */
export type IosSimulatorBackend = (typeof IOS_SIMULATOR_BACKENDS)[number];

/** Names the backend for local iOS simulators. */
export const IOS_SIMULATOR_BACKEND_ENV = 'AGENT_DEVICE_IOS_SIMULATOR_BACKEND';

/** Names an explicit `idb_companion` executable, which wins over every discovery path. */
export const IDB_COMPANION_BIN_ENV = 'AGENT_DEVICE_IDB_COMPANION_BIN';

/** The transports the companion's gRPC endpoint may use. */
export const IDB_TRANSPORT_MODES = ['auto', 'tcp', 'uds'] as const;

/** One selected gRPC transport. `auto` picks TCP on Bun and UDS on Node.js. */
export type IdbTransportMode = (typeof IDB_TRANSPORT_MODES)[number];

/** Names the gRPC transport for `idb_companion`. */
export const IDB_TRANSPORT_ENV = 'AGENT_DEVICE_IDB_TRANSPORT';

/**
 * Reads the selected iOS simulator backend. An unset or empty value is `auto`; the trimmed value is
 * matched without regard to case. Any other value is an invalid argument that names the variable.
 */
export function readIosSimulatorBackend(env: Readonly<EnvMap>): IosSimulatorBackend {
  const value = readEnvChoice(env, IOS_SIMULATOR_BACKEND_ENV);
  if (value === undefined) return 'auto';
  const backend = matchValue(IOS_SIMULATOR_BACKENDS, value);
  if (backend !== undefined) return backend;
  throw invalidChoice(IOS_SIMULATOR_BACKEND_ENV, value, IOS_SIMULATOR_BACKENDS);
}

/**
 * Reads the selected gRPC transport. An unset or empty value is `auto`; the trimmed value is matched
 * without regard to case. Any other value is an invalid argument that names the variable.
 */
export function readIdbTransportMode(env: Readonly<EnvMap>): IdbTransportMode {
  const value = readEnvChoice(env, IDB_TRANSPORT_ENV);
  if (value === undefined) return 'auto';
  const mode = matchValue(IDB_TRANSPORT_MODES, value);
  if (mode !== undefined) return mode;
  throw invalidChoice(IDB_TRANSPORT_ENV, value, IDB_TRANSPORT_MODES);
}

/**
 * The transport an `auto` selection resolves to. Bun answers TCP because its `node:http2` loopback
 * support is guaranteed, while Node.js prefers a Unix domain socket beside the companion.
 */
export function resolveEffectiveIdbTransport(
  mode: IdbTransportMode,
  runtimeIsBun?: boolean,
): 'tcp' | 'uds' {
  if (mode === 'tcp' || mode === 'uds') return mode;
  const bun = runtimeIsBun ?? isBunRuntime();
  return bun ? 'tcp' : 'uds';
}

/**
 * Whether `device` is a phone or tablet simulator this host may drive through a local companion.
 * Physical devices, the macOS host, tvOS, watchOS, visionOS, and every non-Apple platform fail.
 */
export function isLocalIdbEligibleSimulator(device: DeviceInfo): boolean {
  return device.platform === 'apple' && isHandheldAppleSimulator(device);
}

function readEnvChoice(env: Readonly<EnvMap>, name: string): string | undefined {
  const value = env[name]?.trim().toLowerCase();
  return value === undefined || value.length === 0 ? undefined : value;
}

function matchValue<T extends string>(options: readonly T[], value: string): T | undefined {
  return options.find((option) => option === value);
}

function invalidChoice(envName: string, value: string, allowed: readonly string[]): AppError {
  const choices = allowed.join(', ');
  return new AppError('INVALID_ARGS', `${envName} must be one of ${choices}; got "${value}"`, {
    hint: `Unset ${envName} to use auto, or set it to one of: ${choices}.`,
    envVar: envName,
    value,
    allowed: [...allowed],
  });
}

function isBunRuntime(): boolean {
  return (globalThis as { Bun?: unknown }).Bun !== undefined;
}
