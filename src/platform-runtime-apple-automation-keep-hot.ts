import type { DeviceReadinessRuntimeHost } from '@agent-device/contracts/device-readiness-runtime';
import type { DeviceInfo } from '@agent-device/kernel/device';
import type { EnvMap } from '@agent-device/kernel/source-value';

/**
 * `env` is the host environment the entry point captured; it lets keep-hot start the bundled
 * `idb_companion` with the operator's overrides. A caller that has none warms the runner only.
 *
 * The companion warms only for a simulator known to be booted: a companion started against a
 * simulator that is still shut down fails, and its failed-start cooldown would then refuse the
 * first real request after the boot. `keepHot` warms when the simulator was recently observed
 * booted, and `markBooted` warms right after a boot.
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
      void import('@agent-device/platform-apple/simulator')
        .then(({ wasSimulatorRecentlyObservedBooted }) =>
          wasSimulatorRecentlyObservedBooted(device),
        )
        .then((booted) => (booted ? warmCompanion(device, env) : undefined))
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
        .then(() => (env === undefined ? undefined : warmCompanion(device, env)))
        .catch(() => {});
    },
  });
}

/** Starts the shared companion in the background; it never fails the caller. */
async function warmCompanion(device: DeviceInfo, env: Readonly<EnvMap>): Promise<void> {
  const { warmSimulatorNativeCompanion } =
    await import('@agent-device/platform-apple/simulator-native');
  await warmSimulatorNativeCompanion(device, env);
}
