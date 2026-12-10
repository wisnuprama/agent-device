import type { DeviceReadinessRuntimeHost } from '@agent-device/contracts/device-readiness-runtime';
import type { EnvMap } from '@agent-device/kernel/source-value';

/**
 * `env` is the host environment the entry point captured; it lets keep-hot start the bundled
 * `idb_companion` with the operator's overrides. A caller that has none warms the runner only.
 */
export function createAppleAutomationKeepHotHost(
  env?: Readonly<EnvMap>,
): DeviceReadinessRuntimeHost['appleAutomation'] {
  return Object.freeze({
    keepHot: (device) => {
      void import('@agent-device/platform-apple/runner/operations')
        .then(({ prewarmAppleRunnerCache }) => prewarmAppleRunnerCache(device, {}))
        .catch(() => {});
      if (env === undefined) return;
      void import('@agent-device/platform-apple/simulator-native')
        .then(({ warmSimulatorNativeCompanion }) => warmSimulatorNativeCompanion(device, env))
        .catch(() => {});
    },
    wasRecentlyObservedBooted: async (device) => {
      const { wasSimulatorRecentlyObservedBooted } =
        await import('@agent-device/platform-apple/simulator');
      return wasSimulatorRecentlyObservedBooted(device);
    },
    markBooted: (device) => {
      void import('@agent-device/platform-apple/simulator')
        .then(({ markSimulatorBooted }) => markSimulatorBooted(device))
        .catch(() => {});
    },
  });
}
