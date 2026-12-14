import type { OpenApplicationRunnerDemand } from '@agent-device/contracts/application-lifecycle-runtime';
import type { RuntimeOperationName } from '@agent-device/contracts/runtime-operation-names';

/**
 * Which host the Apple runtime executes each declared runtime operation through on a local iOS
 * Simulator. `runner` operations need the XCTest runner; `simulator` operations are served by
 * simctl, the host AX bridge, or host-side tooling and never wait for runner readiness; `native`
 * operations are served by the bundled `idb_companion` when one is available, and keep the runner
 * as their typed fallback when it is not.
 *
 * Bridge-eligible snapshots keep their typed XCTest fallback, but a fallback is a recovery, not a
 * plan requirement, so they classify as `simulator`. A `native` operation follows the same rule
 * only while the companion is available: without a companion the plan still needs the runner, and
 * the caller must prepare it. The record is complete over the runtime operation vocabulary by
 * construction: a new operation refuses to compile until it is classified.
 */
type AppleSimulatorOperationHost = 'runner' | 'simulator' | 'native';

const APPLE_SIMULATOR_OPERATION_HOSTS: Readonly<
  Record<RuntimeOperationName, AppleSimulatorOperationHost>
> = Object.freeze({
  // Application lifecycle: simctl launch/terminate and host readiness.
  resolveOpenTarget: 'simulator',
  prepareApplicationOpen: 'simulator',
  openApplication: 'simulator',
  applyRuntimeHints: 'simulator',
  clearRuntimeHints: 'simulator',
  closeApplication: 'simulator',
  finalizeApplicationClose: 'simulator',
  prepareAppleRunner: 'runner',
  accessibilityAudit: 'runner',
  configureProviderPortReverse: 'simulator',
  ensureReady: 'simulator',
  bootTarget: 'simulator',
  bootTargetHeadless: 'simulator',
  shutdownTarget: 'simulator',
  // App inventory, deployment, state, logs, network, audio: simctl and host tooling.
  listApps: 'simulator',
  deployApp: 'simulator',
  materializeAppSource: 'simulator',
  deployMaterializedApp: 'simulator',
  sendPushNotification: 'simulator',
  uninstallApp: 'simulator',
  appState: 'simulator',
  appLogStart: 'simulator',
  appLogInspect: 'simulator',
  appLogDoctor: 'simulator',
  appLogReattach: 'simulator',
  appLogCleanup: 'simulator',
  networkDump: 'simulator',
  audioProbeStart: 'simulator',
  audioProbeQuery: 'simulator',
  audioProbeReattach: 'simulator',
  audioProbeCleanup: 'simulator',
  readClipboard: 'simulator',
  // The runner writes the pasteboard: `simctl pbcopy` leaves it empty under Xcode 27.
  writeClipboard: 'runner',
  setSetting: 'simulator',
  readSetting: 'simulator',
  setFoldPose: 'simulator',
  shake: 'simulator',
  // `simctl spawn notifyutil -g` reads SpringBoard's lock state; lock and unlock need the runner.
  lockScreenStatus: 'simulator',
  // Refused on every Apple leaf at admission, so nothing waits on the runner. The volume keys are
  // refused on the simulator leaf too (XCUIDevice exposes no volume press there), and power and
  // the mute/sleep/wake/media keys are refused on every kind and OS.
  sendTelephonyEvent: 'simulator',
  unlockOrientation: 'simulator',
  power: 'simulator',
  volumeDown: 'simulator',
  volumeUp: 'simulator',
  mute: 'simulator',
  sleep: 'simulator',
  wake: 'simulator',
  mediaPlayPause: 'simulator',
  mediaNext: 'simulator',
  mediaPrevious: 'simulator',
  mediaRewind: 'simulator',
  mediaFastForward: 'simulator',
  // Observation: the AX bridge presents regular and raw trees; custom actions need XCTest.
  captureSnapshot: 'simulator',
  captureSnapshotWithoutActiveApp: 'simulator',
  captureSnapshotWithCustomActions: 'runner',
  captureScreenshot: 'simulator',
  findText: 'runner',
  querySelector: 'runner',
  readTextAtPoint: 'runner',
  // Every interaction and runner-driven capture. A ref or element press resolves to coordinates
  // and then dispatches the same native HID touch a point press does, so it needs no runner while
  // the companion is available. `fill` still clears and types through the runner, and focus books
  // the runner's text-entry witness.
  tapPoint: 'native',
  tapRef: 'native',
  tapElementSelector: 'native',
  fillPoint: 'runner',
  fillRef: 'runner',
  longPressPoint: 'native',
  hoverPoint: 'runner',
  hoverRef: 'runner',
  focusPoint: 'runner',
  typeText: 'native',
  scrollDirection: 'runner',
  performGesturePlan: 'runner',
  performMultiTouchGesturePlan: 'runner',
  performTargetAuthoredDrag: 'runner',
  performDirectionalFlingPlan: 'runner',
  gestureViewport: 'runner',
  // Apple declares no density read: snapshots are already in points.
  readDisplayDensity: 'simulator',
  setViewport: 'runner',
  back: 'runner',
  home: 'native',
  setOrientation: 'native',
  appSwitcher: 'native',
  actionButton: 'runner',
  lockScreen: 'native',
  unlockScreen: 'native',
  tvRemote: 'runner',
  keyboardDismiss: 'runner',
  keyboardEnter: 'runner',
  keyboardStatus: 'runner',
  triggerAppEvent: 'runner',
  readAlert: 'runner',
  awaitAlert: 'runner',
  acceptAlert: 'runner',
  dismissAlert: 'runner',
  perfFrames: 'runner',
  perfMemorySample: 'runner',
  perfMemorySnapshot: 'runner',
  perfNativeCaptureStart: 'runner',
  perfNativeCaptureReattach: 'runner',
  perfNativeCaptureCleanup: 'runner',
  perfProfileReport: 'runner',
  screenRecordingStart: 'runner',
  screenRecordingReattach: 'runner',
  screenRecordingCleanup: 'runner',
});

/**
 * The runner demand of one local-Simulator open. An unknown plan keeps today's speculative
 * prewarm; a plan whose required operations are all served without the runner proves no runner is
 * needed; any runner-served operation makes readiness worth preparing now. `nativeInputAvailable`
 * is the caller's evidence that the bundled companion exists and can serve HID for this target;
 * without it a native operation is planned onto the runner, exactly as before the companion.
 */
export function resolveAppleSimulatorRunnerDemand(
  operations: readonly RuntimeOperationName[] | undefined,
  options: Readonly<{ nativeInputAvailable?: boolean }> = {},
): OpenApplicationRunnerDemand {
  if (operations === undefined) return 'possible';
  const nativeInputAvailable = options.nativeInputAvailable === true;
  return operations.some((operation) => {
    const host = APPLE_SIMULATOR_OPERATION_HOSTS[operation];
    return host === 'runner' || (host === 'native' && !nativeInputAvailable);
  })
    ? 'required'
    : 'none';
}
