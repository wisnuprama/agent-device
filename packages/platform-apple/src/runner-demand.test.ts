import { expect, test } from 'vitest';
import { resolveAppleSimulatorRunnerDemand } from './runner-demand.ts';

test('an unknown plan keeps the speculative prewarm', () => {
  expect(resolveAppleSimulatorRunnerDemand(undefined)).toBe('possible');
});

test('a plan served entirely by simctl and the AX bridge needs no runner', () => {
  expect(
    resolveAppleSimulatorRunnerDemand([
      'captureSnapshot',
      'captureSnapshotWithoutActiveApp',
      'captureScreenshot',
      'closeApplication',
      'finalizeApplicationClose',
      // Every Apple leaf refuses this at admission, so its plan never reaches a runner.
      'unlockOrientation',
    ]),
  ).toBe('none');
});

test.each([
  ['a fill', 'fillPoint'],
  ['a ref fill', 'fillRef'],
  ['a text read', 'readTextAtPoint'],
  ['a native text observation', 'findText'],
  ['custom actions', 'captureSnapshotWithCustomActions'],
  ['an alert', 'readAlert'],
  ['runner preparation', 'prepareAppleRunner'],
  ['a clipboard write', 'writeClipboard'],
  ['a free-form gesture', 'performGesturePlan'],
  ['a focus tap', 'focusPoint'],
] as const)('a plan containing %s requires the runner', (_name, operation) => {
  expect(resolveAppleSimulatorRunnerDemand(['captureSnapshot', operation])).toBe('required');
  expect(
    resolveAppleSimulatorRunnerDemand(['captureSnapshot', operation], {
      nativeInputAvailable: true,
    }),
  ).toBe('required');
});

test.each([
  ['a touch', 'tapPoint'],
  ['a ref touch', 'tapRef'],
  ['an element-selector touch', 'tapElementSelector'],
  ['a long press', 'longPressPoint'],
  ['native text entry', 'typeText'],
  ['home', 'home'],
  ['rotation', 'setOrientation'],
  ['the app switcher', 'appSwitcher'],
  ['lock', 'lockScreen'],
  ['unlock', 'unlockScreen'],
] as const)('%s needs no runner while the companion is available', (_name, operation) => {
  expect(
    resolveAppleSimulatorRunnerDemand(['captureSnapshot', operation], {
      nativeInputAvailable: true,
    }),
  ).toBe('none');
});

test('a native operation still requires the runner when no companion is available', () => {
  expect(resolveAppleSimulatorRunnerDemand(['captureSnapshot', 'tapPoint'])).toBe('required');
  expect(
    resolveAppleSimulatorRunnerDemand(['captureSnapshot', 'tapPoint'], {
      nativeInputAvailable: false,
    }),
  ).toBe('required');
});

test('an empty plan is proven observation-only', () => {
  expect(resolveAppleSimulatorRunnerDemand([])).toBe('none');
});
