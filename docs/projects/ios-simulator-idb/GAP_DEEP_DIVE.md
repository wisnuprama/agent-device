# Gap Deep Dive: Text Entry, Gestures, Processes, Refs, and Warm-Up

**Status:** Design analysis, not implemented.  
**Last Updated:** 2026-12-11  
**Related:** [GAP_ANALYSIS.md](./GAP_ANALYSIS.md) | [TECH_DESIGN.md](./TECH_DESIGN.md) | [PRD.md](./PRD.md) | [SHOPEENATOR_INTEGRATION.md](./SHOPEENATOR_INTEGRATION.md) | [ADR 0042](../../adr/0042-ios-simulator-idb-companion.md) | [ADR 0004](../../adr/0004-ios-snapshot-backend-strategy.md) | [ADR 0011](../../adr/0011-interaction-guarantee-contract.md) | [ADR 0038](../../adr/0038-snapshot-capture-source-routing.md)

This document goes deeper on gaps G1, G3, G4, G5, and G7 from [GAP_ANALYSIS.md](./GAP_ANALYSIS.md). It answers one question for each gap: what can this branch do without a slow XCTest round trip, and what must stay on XCTest? G2 (live display) and G8 (DTUHID or Indigo) are out of scope; G6 appears only where recovery changes a route.

## 0. Evidence rules

Three labels appear in this document.

- **Verified**: a file, a line, or an upstream source proves the claim. The line is named.
- **Estimate**: a number or a cost that nobody measured. The word "estimate" appears.
- **Unverified**: a claim that needs a Mac host test. Section 7 collects them.

The Claude Desktop facts come from [GAP_ANALYSIS.md](./GAP_ANALYSIS.md) section 1 and section 3. Do not read them as measurements.

The upstream `idb` facts come from `facebook/idb` `main`, read on 2026-12-11. The code in this branch follows the same proto. The branch does not pin an `idb` revision, so every upstream fact is a capability the bundled build must prove at runtime (see [SHOPEENATOR_INTEGRATION.md](./SHOPEENATOR_INTEGRATION.md#2e-companion-compatibility-check-during-first-setup)).

## 0.1 Summary of recommendations

| Topic | Recommendation | Effort (estimate) | Risk | Depends on a Mac check |
| --- | --- | --- | --- | --- |
| 1. Text entry (`type`, `fill`) | Keep XCTest as the writer for `fill`. Add a native `type` tier only after the focus and read-back probe exists. Do not use AX `set_value` until a Mac test proves that the app sees the change as an edit. | M | High | AX `set_value` event test; `HIDText` with no runner; hardware layout check |
| 2. Free-form gestures | Send any one-contact sampled path as `DOWN`, timed `DOWN` samples, `UP` on the companion HID stream. Keep edge gestures, `rotate`, `transform`, two-finger pan, and 2–5 contact `tap` on XCTest. | M | Medium | Achieved timing; edge-flag absence; no double dispatch |
| 3. Native processes | Keep both processes. The companion owns HID, display, recording, and orientation. The bridge owns AX read, plus one narrow probe verb. Never merge them. | S for the policy, L for a merge (rejected) | Medium | HID contention with both processes; AX client coexistence |
| 4. Ref actions | Keep the coordinate tap as the primary path. Add a bridge hit-test and read-back probe for stale refs and `--verify`. Do not use `AXPress`. | S to M | Medium | Probe cost; hit-test agreement with the tap point |
| 5. Warm-up | On `open`, warm the companion first, then the bridge. Start the runner only on demand. Raise the bridge idle limit to the session. Add a `ready` signal per channel. | S | Low | Bridge restart cost; idle CPU and memory |
| 6. Process model and routing | One dispatcher (the interactor), one alternate per operation, no route after a write. | S | Low | Covered by the topic checks |

Two recommendations disagree with [GAP_ANALYSIS.md](./GAP_ANALYSIS.md):

- G3 Group B and G4 item 1 propose AX `set_value` for `fill`. [ADR 0011](../../adr/0011-interaction-guarantee-contract.md) already rejected that route (#5351) for the `fill` clear, because it skips UIKit's edit pipeline. This document keeps that decision and asks for one measured test before anyone reopens it.
- G5 proposes "any sampled path as HID touch-down, timed move events, and touch-up". The proto has no move event, and none is needed: `idb` sends a repeated `DOWN` as a move. Section 2 states the exact shape.

## 1. Fast path for text entry

Gap: G4. Related: G3 Group B, G7.

### 1.1 Current state

Routing is fixed today:

- `type`, `fill`, `fillRef`, and `focus` run on the XCTest runner (`INTERACTOR_METHOD_ROUTES` in `packages/platform-apple/src/simulator-native/interactor.ts:77-83`). The map explains why: the runner confirms the focused input and reports `textEntryRoute`.
- The runner's `type` command carries `textEntryMode: 'append'`; `fill` carries `textEntryMode: 'replace'` (`packages/platform-apple/src/interactions.ts:143-175`).
- `TEXT_ENTRY_ROUTES` is a closed set of five runner routes (`packages/contracts/src/interactor-types.ts:123-131`). `readTypeTextBackendResult` drops a route it cannot name (`packages/platform-apple/src/interactions.ts:328-331`). A parity test asserts that the set equals the route literals in the Swift sources (`packages/platform-apple/src/interactions.test.ts:712-727`).
- A failed focus step throws `TextEntryFocusNotConfirmed` in Swift and answers `TEXT_INPUT_NOT_FOCUSED` (`apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+TextEntryFocus.swift:1-5`, `RunnerTests+TypeExecution.swift:5-14`).
- `fill` with an empty string is the clear primitive. On a Simulator, the clear selects all with the XCTest Command-A record, then presses Delete on the simulator keyboard HID service (`docs/adr/0011-interaction-guarantee-contract.md:450-461`).
- `fill` reports `verification: 'unconfirmed'` with `before` and `after` when the field changed but the value cannot echo the text (`packages/daemon/src/core/fill-backend-result.ts:12-43`).
- The companion client has `typeText` over `HIDText`, gated on the `hidText` capability (`packages/platform-apple/src/simulator-native/idb-client.ts:373-391`). No route uses it (`docs/adr/0042-ios-simulator-idb-companion.md:17`).

Two facts change the design space:

- **Verified.** The bridge tree already publishes a focus fact. `packages/platform-apple/src/snapshot-source/tree.ts:149` defines `KEYBOARD_FOCUS_TRAIT` (bit 21), and `tree.ts:294` publishes `focused: true` from it. `contracts/fixtures/ios-focus-witness.json` pins the rule: `hasKeyboardFocus` and `hasFocus` are the same witness, and an absent key reads as false.
- **Verified.** The bridge tree publishes the node `value`, `type`, `identifier`, `placeholder`, and `rect` (`tree.ts:298-322`). So the bridge can read text back without the runner.

So the runner's two unique duties are narrower than the code assumes: it is the *only writer* today, but it is not the only *witness*.

### 1.2 What the companion can type

- `HIDText` is a `HIDEvent` field (field 9) with `text` and `layout` (`packages/platform-apple/src/simulator-native/idb-proto.ts:227`, `idb-proto.ts:639-642`). The `connect` answer carries `hid_text` (field 13) and this client caches it as `info.hidText` (`idb-proto.ts:141`, `idb-client.ts:374`).
- **Verified.** `idb` types each character as the key strokes of a hardware layout. Its UCHR table inverts the layout data a simulator runtime ships, so accented text and dead-key sequences work, and a named `layout` selects another table (`FBSimulatorControl/HID/SimulatorUCHRKeyboardLayoutTable.swift`, `SimulatorUSKeyboardLayoutTable.swift`). This improves on the GAP_ANALYSIS claim that `HIDText` "sends US key codes only".
- **Unverified on the target build, and expected to fail.** A hardware layout has no key that produces a CJK ideograph or an emoji; those need an input method. `HIDText` should refuse or produce nothing. Test 6 decides.
- **Verified.** The proto key event carries only a keycode (`HIDEvent.HIDKey` in `proto/idb.proto`). The library has Shift and Option modifiers, but no Command (`FBSimulatorControl/HID/SimulatorKeyStroke.swift`). So the stream cannot send Command-A or Command-V.
- **Verified.** The proto has no clipboard RPC. The service list in `proto/idb.proto` has no pasteboard method.

### 1.3 Gap vs Claude Desktop

Claude Desktop has HID `text`, AX set value, and `set_clipboard`, and it does not cross an XCTest process for any of them. This branch crosses the runner for every text command. The gap is the runner round trip per command, plus the runner's own focus and read-back waits. This document does not put a number on the difference.

### 1.4 Does an AX value set reach the app?

This is the decisive question, and the repository already has an answer for one case.

**Verified.** [ADR 0011](../../adr/0011-interaction-guarantee-contract.md) records (line 461): "Rejected: setting the value through accessibility (#5351). It skips UIKit's edit pipeline, so formatters, refusals, and the delivery budget did not run." That test was on a `fill` clear.

So the known behaviour is: the value changes and the app's edit callbacks do not run as they do for a keystroke. The remaining question is narrower: does the app *observe* the change at all? Three things can happen.

- A `UITextField` delegate method (`textField:shouldChangeCharactersInRange:replacementString:`) does not run. The app cannot refuse or reformat the change.
- The control's `.editingChanged` event may still fire, because UIKit sends it from the text storage. A React Native `TextInput` sends its JS change event from the native text-change callbacks. Whether those callbacks run for an AX value write is **unverified**. A write that skips them likely leaves the JS value stale while the screen shows the new text.
- Autocorrect, predictive text, smart punctuation, and the input assistant are keyboard-and-delegate features. A value write skips all of them. A keystroke path keeps them, and they can rewrite what the agent typed.

Recommendation: treat AX `set_value` as **unsafe for `fill` and for `type` until a Mac test shows the app's own state changed**. A stale JS value is the worst failure, because the screen looks correct and the app behaves as if the field is empty.

### 1.5 Design options

| Option | What it needs | Strength | Weakness |
| --- | --- | --- | --- |
| A. Runner only (today) | Nothing | Correct. One witness, one writer. Handles clear, repair, secure fields, and Unicode | One runner round trip per command |
| B. AX `set_value` through the bridge, then a bridge read-back | A new bridge verb; element address | No runner. Exact final value | Skips the edit pipeline (#5351). App state may not change. `dispatched: unknown` covers the write, so no retry |
| C. Clipboard paste | A pasteboard writer and a paste key | Unicode, including CJK and emoji | No paste mechanism exists without the runner (1.6) |
| D. Companion `HIDText` | Bridge focus probe, then HID text, then bridge read-back | No runner for Latin text. Real keystrokes, so the edit pipeline and the app state change | US/one-layout only in practice. No focus proof on its own. A wrong layout writes wrong text and cannot be undone |
| E. Hybrid: D for `type`, A for `fill` | Bridge probe verb; a text-class predicate | Removes the runner from the common append case | Still one runner command for `fill` |

### 1.6 Clipboard paste is not available yet

- **Verified.** `simctl pbcopy` is unreliable: the repository routes `writeClipboard` to the runner because "`simctl pbcopy` leaves it empty under Xcode 27" (`packages/platform-apple/src/runner-demand.ts:52-53`). A simulator read still uses `simctl pbpaste` (`packages/platform-apple/src/system/runtime.ts:76-77`).
- **Unverified.** The bridge is an in-guest process, so it may be able to set `UIPasteboard.general.string` itself. A spawned process may be refused by the pasteboard daemon.
- **Verified.** Even with the pasteboard set, the paste key is not expressible. The stream has no Command modifier (1.2). So a paste needs the runner's `typeKey("v", modifiers: .command)`, or a UIKit `paste:` call inside the app's process, which no process outside the app can make.

Consequence: a clipboard design needs a companion proto change (a modifier field or a paste event) or a runner call. Neither is cheap. Keep clipboard paste for a later change.

### 1.7 Recommended design

Do this in three stages. Do not start a stage before its Mac checks pass (Section 7).

**Stage 1 (S): one bridge probe verb, no new writer.**

Add a bridge verb `inspect`. It answers a small document, not a tree:

- `focused`: the node that holds keyboard focus, if any (`type`, `identifier`, `label`, `value`, `rect`, `secure`).
- `node`: the same summary for a node the host names by `identifier` and `label`, or by `point` (a hit test).
- `pid` and `processStartTime`, so the answer is tied to one app process.

This verb is reusable by topic 4 and by `fill @ref`. It costs one AX request, not one tree walk (**estimate**: a small fraction of a full capture; measure).

Use it to replace the runner's *reads* first, not its writes. That is G3 Group A work and it is safe.

**Stage 2 (after the Mac check, M): a native `type` tier, behind a pre-dispatch probe.**

The rule is: **decide the route before the first key or the first touch-down.** A text command must not fall back after it wrote anything. That is the [ADR 0011](../../adr/0011-interaction-guarantee-contract.md) dispatch rule (lines 178-186), and it is also what stops double typing.

```text
type (append), with or without a target
  1. bridge inspect -> the focused text input, from one app generation
  2. refuse with TEXT_INPUT_NOT_FOCUSED (dispatched: no) when no text input holds focus
  3. classify the target and the text:
       secure or masked field          -> XCTest tier (unchanged command)
       typeable by a hardware layout   -> native tier
       otherwise                       -> XCTest tier (unchanged command)
  4. companion HIDText over one HID stream
  5. bridge inspect -> read the value back, and compare with before + text
       match    -> ok, textEntryRoute = 'native-hid-text'
       mismatch -> TEXT_ENTRY_MISMATCH, no retry, no fallback
```

Why this order is safe: steps 1 to 3 write nothing, so every refusal is `dispatched: no` and the XCTest command can run unchanged. Step 4 is the only write. Step 5 is a read.

`fill` stays on XCTest in stage 2, for one reason: a runner-free clear needs Command-A or a value write, and neither is safe (1.2, 1.4). A Delete burst from a mid-string caret leaves a prefix.

**Stage 3 (only if the Mac test passes, M): AX `set_value` for `fill`, with a read-back and an app-state test.**

Conditions, all required:

1. A Mac test shows that `onChangeText` and the field's own state change for the target app class.
2. The bridge supports a per-node write, and the write is addressed to the node the probe just read (same generation, same pid).
3. The implementation re-reads the value, and reports `verification: 'unconfirmed'` when the app owns the formatting.
4. A secure or masked field refuses the write and uses XCTest.
5. A failure after the write is `dispatched: 'unknown'` and never falls back.

If condition 1 fails, close the option in the ADR and keep `fill` on XCTest.

### 1.8 Contracts to preserve

- `TextEntryFocusNotConfirmed`. A native refusal must produce the same user-facing code. Reuse `TEXT_INPUT_NOT_FOCUSED` (`packages/apple-runner/src/runner-contract.ts` pass-through list) with `details.reason: 'ax_focus_not_confirmed'`, or add a new code behind the same response shape. Do not invent a silent success.
- `textEntryRoute`. The set is closed and Swift-produced. A TypeScript producer needs three changes: a new value in `TEXT_ENTRY_ROUTES`, a separate `RUNNER_TEXT_ENTRY_ROUTES` subset for the parity test, and an update to the comment at `packages/contracts/src/interactor-types.ts:113-122` that says the runner is the only producer.
- Secure fields. Today `textValueRead` reports `unreadable` for a `.secureTextField` and for a masked value (`apple/runner/AgentDeviceRunner/AgentDeviceRunnerUITests/RunnerTests+TextEntry.swift:884-910`). The native classifier must use the same rule to send a masked field to XCTest. A read-back that meets an unreadable value must report it as unverified, not as a mismatch.
- `fill` with empty text. Keep the runner's clear. Do not report a clear that the native tier did not perform (`RunnerTests+TextTyping.swift:20-40`).

### 1.9 Required code changes

| File or area | Change |
| --- | --- |
| `apple/snapshot-bridge/SnapshotBridgeRequest.m:100-106` | Accept the `inspect` verb. It refuses every verb except `describe` today |
| `apple/snapshot-bridge/SnapshotBridgeRuntime.m` | Add `inspect`: resolve the focused element, a node by marker, or a node by point; return the small summary. Reuse `AXUIElement` and the focus trait |
| `packages/platform-apple/src/snapshot-source/protocol.ts:6` | Bump `SNAPSHOT_SOURCE_VERSION`. Add the `inspect` request and response keys to the frozen key lists |
| `packages/platform-apple/src/snapshot-source/lifecycle.ts:508-555` | Add an `inspect` round trip beside `exchange` |
| New `packages/platform-apple/src/snapshot-source/inspect-source.ts` | Typed client for the verb, with its own refusals |
| `contracts/fixtures/ios-snapshot-bridge-refusals.json` | Add the new refusal codes with a scope |
| `packages/platform-apple/src/simulator-native/interactor.ts:77-83` | Move `type` to a new route when the native tier lands |
| `packages/contracts/src/interactor-types.ts:123-139` | Widen the route set, or split runner and native routes |
| `packages/platform-apple/src/runner-demand.ts:81-100` | Reclassify `typeText` and `findText` only when the native tier is on |
| `packages/platform-apple/src/simulator-native/idb-client.ts:373-391` | Keep `typeText`; add a `layout` decision and a per-call timeout |

### 1.10 Risks

| Risk | Effect | Control |
| --- | --- | --- |
| AX value write leaves app state stale | The screen lies. Agent retries or misses validation | Stage 3 only, with the Mac test. Refuse otherwise |
| Wrong hardware layout types wrong text | A partial, wrong value that cannot be undone | Gate on a text-class predicate and a layout check. Report `TEXT_ENTRY_MISMATCH`, never retry |
| Autocorrect rewrites typed text | Read-back mismatch on a correct command | Compare read-back with a tolerance rule, or disable autocorrect per field on the Simulator. Test first |
| Focus moves between probe and the first key | Text lands in another field | One generation, one pid, and a short probe budget. Refuse when the app is not the primary foreground owner |
| Route sets drift | A Swift route disappears from the wire | Keep the parity test, with an explicit runner subset |
| Double typing | A retry after a write | Pre-dispatch route decision only. No post-write fallback |

### 1.11 Effort

- Stage 1 (probe verb and reads): **M**. Estimate 3–5 days, including the Objective-C work and the fixtures.
- Stage 2 (native `type`): **M**. Estimate 4–6 days, including the text-class predicate and the read-back rules.
- Stage 3 (AX `set_value` for `fill`): **M**, and only after the Mac result.

### 1.12 Mac verification

Section 7 holds the whole text-entry list (tests 1–10). Tests 7–8 decide stage 1 (the probe). Tests 4–6 decide stage 2 (the native `type` tier). Tests 1–3 decide stage 3 (AX `set_value`). Tests 9–10 decide the clipboard and the focus refusal.

## 2. Free-form gestures

Gap: G5. Related: G7 (runner demand).

### 2.1 Current state

- `performGesture` is a native method, but `planNativeGesture` returns `undefined` for most plans (`packages/platform-apple/src/simulator-native/interactor.ts:489-512`). A plan reaches the companion only when all of these are true:
  - one pointer, `executionProfile === 'timed-pan'`, no `contactOrigin`;
  - every sample sits on the straight line a constant-speed swipe would draw, within `LINEAR_PATH_TOLERANCE_PX` (2 px), and the first and last samples sit at 0 ms and `durationMs` (`interactor.ts:515-534`);
  - or: two pointers, `intent === 'pinch'`, both spans at least 1 px, and the center moves at most `PINCH_CENTER_DRIFT_PX` (2 px).
- A plan that fails needs the runner (`interactor.ts:297-299`), and `performGesturePlan` is listed as runner demand (`packages/platform-apple/src/runner-demand.ts:96-97`).
- The native path sends one `HIDEvent`: `swipe` or `pinch` (`idb-client.ts:280-314`).
- Plan semantics are in [ADR 0013](../../adr/0013-unified-gesture-plans.md): one contact for pan, fling, and target-authored drag; two contacts for pinch, rotate, and transform; 2–5 stationary contacts for `gesture tap`.

### 2.2 What the HID stream can express

**Verified from `proto/idb.proto` and `FBSimulatorControl/HID`:**

| Capability | Wire support | Note |
| --- | --- | --- |
| Single contact down and up | `HIDPress` with `HIDTouch` and `DOWN`/`UP` | Only two directions |
| A move | **No move direction.** `idb` sends a repeated `DOWN` at the new point | `SimulatorHIDEvent.swipe` and `.drag` are built from repeated `.down` touches |
| A hold | `HIDDelay` | Runs inside the companion, so the timing is not the client's |
| A timed linear swipe | `HIDSwipe` with `delta` and `duration` | Interpolates; `delta` is the step in points |
| A two-finger scale | `HIDPinch` with `center`, `scale`, `duration`, `radius` | Fingers sit at `centerX ± radius`, so the axis is horizontal and the center is fixed |
| A two-finger move with a fixed span | **No** | `pinch` cannot translate two contacts |
| Rotation or transform | **No** | No per-finger path on the wire |
| 3–5 simultaneous contacts | **No** | The proto has one touch point per event and no contact id |
| A screen-edge contact | **No** | `HIDTouch` has no edge field. Only the library has `SimulatorHIDEdge` |
| Independent per-sample timing | `HIDDelay` between events | Exact for the companion, coarse for the client |

**Consequence:** the "move event" in G5 does not exist and is not needed. A sampled path becomes:

```text
DOWN(p0) + delay(dt1) + DOWN(p1) + delay(dt2) + ... + UP(pn)
```

This is exactly how `idb` builds a drag (`SimulatorHIDEvent.drag`: down, hold, interpolated downs, release hold, up). A single `hidEvents([...])` call already sends an arbitrary ordered list (`idb-client.ts:184-221`).

### 2.3 Why the current eligibility rejects what it rejects

| Rejection | Reason | Still correct? |
| --- | --- | --- |
| `executionProfile !== 'timed-pan'` | `endpoint-hold` needs a hold at the end, which one `HIDSwipe` cannot express | **No longer correct.** A hold is one `delay` event |
| `contactOrigin !== undefined` | An edge contact needs the edge flag | **Correct.** The wire has no edge field |
| Not a uniform linear path | One `HIDSwipe` interpolates on a straight line | **No longer correct.** Per-sample events express a curve |
| Multi-pointer that is not a pinch | Only `pinch` exists | **Correct** for rotate, transform, and two-finger pan |
| Pinch with center drift | `pinch` has a fixed center | **Correct** |

### 2.4 Design options

| Option | Timing source | Strength | Weakness |
| --- | --- | --- | --- |
| A. Client-paced writes | The gRPC write loop | No new events | Flow control, buffering, and scheduling add jitter. The plan and the device disagree about time |
| B. Companion-paced delay events | `HIDDelay` between samples | Deterministic, executed on the companion, and already how taps and holds work | One event per sample. A large plan is a large frame |
| C. One `HIDSwipe` per segment | Segments approximate a curve | Few frames | Each `swipe` lifts and re-presses, so the gesture breaks into separate contacts. Not a drag |
| D. Keep the runner | XCTest event arrays | Exact samples and two contacts | Runner round trip |

### 2.5 Recommended design

Use option B for one-contact plans, and keep the runner for the rest.

Routing for `performGesture`, in order:

| Plan shape | Route |
| --- | --- |
| one contact, uniform linear, `timed-pan` | `HIDSwipe` (today, unchanged, cheapest) |
| one contact, every other case (`endpoint-hold`, a curved or paced path) | `DOWN`, timed `DOWN` samples, `UP` |
| one contact, `contactOrigin` set | XCTest |
| two contacts, pinch with no center drift | `HIDPinch` (today) |
| two contacts, rotate, transform, or a pan | XCTest |
| 2–5 contacts, stationary `tap` | XCTest |
| viewport outside the active app | Refused before dispatch (`GESTURE_TRAJECTORY_OUT_OF_BOUNDS`) |

Sampling rules:

- Send every sample the plan carries, up to a cap (recommend 240; **estimate**, not measured). Above the cap, reduce with an even stride and keep the last sample.
- Convert `offsetMs` to a delay between events. A gap under 1 ms becomes 0.
- Keep the final `delay` before the `UP` when the plan's last sample is before `durationMs`. That is the existing `TIMELINE_TOLERANCE_MS` concern (`interactor.ts:36-37`).
- Merge consecutive samples closer than a floor (recommend 8 ms; **estimate**) to keep the frame small. Do not change the total duration.

Timeout: `hidStreamTimeoutMs` already sums the delays and keeps a 15 s floor (`idb-client.ts:599-607`). A 10 s plan plus a hold still fits, because the plan cap is 10 s and the hold cap is 120 s for a long press.

Dispatch safety: one stream call, so a failure before the first write is `dispatched: 'no'`, and any later failure is `dispatched: 'unknown'` (`idb-client.ts:193-221`). Do not split a curved path into several stream calls; a split would turn one gesture into several contacts and make the disclosure useless.

### 2.6 Required code changes

| File or area | Change |
| --- | --- |
| `packages/platform-apple/src/simulator-native/interactor.ts:489-512` | Replace `planNativeGesture` with a planner that returns a list of `IdbHidEvent` values |
| `packages/platform-apple/src/simulator-native/idb-client.ts:280-296` | Add `path(points, timing)` that sends `DOWN` samples and `UP`. Keep `swipe` for the linear case |
| `packages/platform-apple/src/simulator-native/idb-proto.ts:249-257` | No wire change. Confirm the encoder accepts repeated `press` events in one stream |
| `packages/platform-apple/src/runner-demand.ts:96-97` | `performGesturePlan` becomes `simulator` for the shapes the companion serves. `performMultiTouchGesturePlan` stays `runner` |
| `docs/adr/0013-unified-gesture-plans.md` | Record that a one-contact plan may run on either executor, and that the profile is reported by the backend that ran it |

### 2.7 Risks

| Risk | Effect | Control |
| --- | --- | --- |
| A repeated `DOWN` is read as a second contact | The app sees two fingers | **Unverified on this branch.** `idb` main relies on the repeated-down pattern, so the risk is low, but prove it with a drag on a scroll view and a slider |
| Timing is off by the transport's queue latency | A flick becomes a slow drag | Use delay events only. Measure the achieved duration with an app-observed postcondition ([ADR 0013](../../adr/0013-unified-gesture-plans.md) requires live evidence for iOS timing changes) |
| A long plan overflows the stream | A truncated gesture | Cap samples. Cap the frame. Keep the timeout sum |
| A path that ends inside the keyboard | A tap on the keyboard | Keep the existing keyboard guard and the viewport admission |
| One gesture becomes several contacts | A flick instead of a drag, with no error | Never chain `HIDSwipe` calls |

### 2.8 Mac verification

1. A curved drag on a scroll view: compare the resulting content offset with the XCTest baseline.
2. A timed path with 8 ms samples: record the app-observed duration, not the client's wall clock.
3. An `endpoint-hold` pan (Maestro shape): the hold must not lift the contact.
4. One `DOWN` stream with 100 samples: confirm the app sees one contact, for example by dragging a slider that would jump on a second finger.
5. A path close to the screen edge with `contactOrigin`: confirm the XCTest route runs and the companion sends nothing.
6. A two-finger pan and a rotate: confirm the runner runs and the companion stream is empty.
7. A mid-plan transport failure: confirm `dispatched: 'unknown'` and that nothing replays.

### 2.9 Effort

**M**. Estimate 3–5 days, plus the Mac measurement.

## 3. Native processes: is `idb_companion` still needed?

Gap: G7. Related: G2 (display), G1 (warm-up).

### 3.1 Current state

Three processes serve one simulator.

| Process | Owner | Responsibilities | Lifetime |
| --- | --- | --- | --- |
| `idb_companion` | `IdbCompanionManager` (`companion-manager.ts`) | HID, screenshots, video stream, recording, orientation, lock, shake | One per `(udid, simulatorSetPath)`. `--idle-shutdown-time 300` (`companion-manager.ts:40`, `:639-640`) |
| AX bridge | `SnapshotBridgeManager` (`snapshot-source/lifecycle.ts`) | `describe` only. AX read through `XCTAccessibilityFramework` | One per simulator per owner. `--idle-timeout 60` (`snapshot-source/host.ts:16`, `:60-64`) |
| XCTest runner | Apple runner | Text entry, alerts, system surfaces, custom actions, two-contact gestures, masked screenshots, reads that stay on XCTest | Per session, pre-warmed on `open` (`packages/platform-apple/src/lifecycle.ts:222`) |

Start order today: `open` warms the runner (awaited or scheduled) and fires the companion warm in the background (`lifecycle.ts:193-223`). Nothing warms the bridge; its first capture starts it (`snapshot-source/lifecycle.ts:324-394`).

### 3.2 Can the bridge do HID or the framebuffer?

- HID: no. The bridge is a guest process with the app's accessibility client. A Simulator HID contact needs the host-side CoreSimulator HID service (Indigo, DTUHID, or Purple), which `idb_companion` reaches through private host frameworks. The bridge has no host connection, and adding one would duplicate `idb_companion`'s main job.
- Framebuffer: no. The bridge has no display client. A screenshot would need `simctl` or the host frameworks. **Unverified** for a guest process, but no code path exists and the private API set is different.
- AX write: **plausible, unverified.** The bridge holds a raw `AXUIElement` (`SnapshotBridgeRuntime.m:82-84`, `:377`). `AXUIElementPerformAction` and `AXUIElementSetAttributeValue` are the public AX calls on that pointer. Whether the private framework's element accepts them is a Mac test. The repository already rejected both uses that matter: `AXPress` for a tap, and a value write for the `fill` clear ([ADR 0011](../../adr/0011-interaction-guarantee-contract.md), lines 448 and 461).

### 3.3 Can the companion's accessibility replace the bridge?

The proto has a full accessibility surface: `accessibility_info` with `AX`, `AXBRIDGE`, `AXBRIDGE_PERSISTENT`, and `AX_CORESIMULATOR` backends and `LEGACY`/`NESTED`/`COMPLETE` formats; `accessibility_action` with `tap`, `set_value`, `scroll`, `drag`, and `wait`; `accessibility_quiescence` for idle detection.

It still cannot replace the bridge:

1. **Different tree contract.** The bridge tree feeds the contracts producer `simulator-ax-bridge`, the presentation fold, and ref publication (ADR 0004, ADR 0038). `idb`'s document is its own schema, with its own keys and its own typing rules. Replacing it means porting every fact the platform derives (`tree.ts`), including the trait-derived `focused`, `selected`, and type rules (`tree.ts:142-171`), and re-proving the geometry contracts.
2. **Host client, not guest.** `AXBRIDGE` reaches the same service through the host, so it needs CoreSimulator XPC and a host process. That is a different failure and trust shape, not a simpler one.
3. **`accessibility_action.tap` is `AXPress`.** `idb`'s `UIAutomation.tap` calls `element.tap()` and refuses a hold, with the comment "AXPress is instantaneous with nowhere to put a hold" (`FBSimulatorAX/Translation/AccessibilityUIAutomation.swift`). [ADR 0011](../../adr/0011-interaction-guarantee-contract.md) already rejected that for taps (line 448).
4. **Version coupling.** The companion is a third-party binary. A tree contract that the repository owns must not move with Meta's release cycle.

Use the companion's accessibility as a *diagnostic* only, behind `AGENT_DEVICE_IOS_SIMULATOR_BACKEND=idb`, and never as a production route.

### 3.4 Conflicts when all three run

| Area | Conflict | Evidence | Control |
| --- | --- | --- | --- |
| AX clients | Two clients read the same AX server: the bridge's `XCTAccessibilityFramework` and the runner's XCTest client | They already coexist on this branch. **Unverified** under a stuck main thread | Keep both, and prove it on the Mac. The bridge ends itself on a read budget (`SnapshotBridgeRuntime.m:113-143`) |
| Global automation setting | Both set `AXSettings AutomationEnabled` | Bridge: `SnapshotBridgeRuntime.m:195-207`. Runner: XCTest does the same | Benign: both want it on. Note it as a shared global |
| HID injectors | The companion's Indigo/DTUHID connection and the runner's in-simulator HID contact and keyboard HID | `docs/adr/0011-interaction-guarantee-contract.md:426-448`, `:450-461` | One dispatcher (the interactor). One pointer plan per request. **Unverified** for concurrent processes |
| Recording lock | `simctl recordVideo` holds the CoreSimulator recorder lock | PRD section 1, TECH_DESIGN row `record` | Recording stays on `simctl` (ADR 0042 rule 15). Do not start a companion stream and a recording together without a test |
| Idle shutdown | Companion stops at 300 s, bridge at 60 s, runner on its own idle timer | `companion-manager.ts:40`, `host.ts:16` | Section 5 |
| Sockets | Companion UDS under `agent-device-idb-<pid>-*`, or a loopback port. Bridge UDS under `/tmp/agent-device-ax-<udid>-<pid>-<owner>` | `companion-manager.ts:890-892`, `host.ts:158-170` | Already per-process. No collision between daemons |
| Process count | Three helpers plus `xcodebuild` and the Simulator | — | Expected. Memory is **unmeasured** |

### 3.5 Recommended process model

Keep both processes. Do not merge. Assign one owner per capability:

| Capability | Owner | Why |
| --- | --- | --- |
| HID (touch, keys, buttons, orientation, lock, shake) | Companion | Only route to the host HID services |
| Screenshot, stream, recording | Companion (`simctl` for recording) | Framebuffer access, already implemented |
| AX read | Bridge | Repository-owned tree contract (ADR 0004, ADR 0038) |
| AX probe and (later) AX write | Bridge | Same AX client, same generation identity |
| Text entry writer, alerts, system surfaces, custom actions, masked screenshots, two-contact gestures | XCTest runner | The runner owns the XCTest-only witnesses and primitives |

Merge rule: revisit a single helper only after the Mac measurements in [GAP_ANALYSIS.md](./GAP_ANALYSIS.md) section 5, and only as a *new* helper that keeps the bridge protocol and the reply schema. Do not adopt `idb`'s accessibility tree.

### 3.6 Arbitration and failure handling

- **Arbitration.** The `SimulatorControlArbitrator` lease is the only gate for a mutation (`packages/platform-apple/src/simulator-native/arbitration.ts`). The interactor is the only place that chooses a process. Add one rule: a request that writes the device must not start a second process while the first write is in flight. Today the code is sequential, so this is a review rule, not a runtime lock. Say it in the code comment beside `withNativeMutation`.
- **Companion failure.** Keep the family breaker (`index.ts:178-218`), and replace the permanent degraded state with an eviction and a restart (G6): `manager.evictSession(device)` already exists (`companion-manager.ts:275-279`).
- **Bridge failure.** Keep the capture-scoped and generation-scoped refusals (ADR 0038, `contracts/fixtures/ios-snapshot-bridge-refusals.json`). A failed bridge *write* must never fall back after the write (3.7).
- **Cross-process failure.** A companion failure never invalidates the bridge, and the reverse. Each family keeps its own circuit. Do not share a counter.

### 3.7 Required code changes

| File or area | Change |
| --- | --- |
| `packages/platform-apple/src/simulator-native/interactor.ts:214-265` | Comment and keep the one-dispatcher rule |
| `packages/platform-apple/src/simulator-native/index.ts:178-218` | Restart in place of a permanent degrade (G6) |
| `packages/platform-apple/src/runner-demand.ts:15-130` | Correct the table for companion-served operations (`tapPoint`, `home`, `setOrientation`, `appSwitcher`, `lockScreen`, `shake`) |
| `docs/adr/0042-ios-simulator-idb-companion.md` | Add the capability ownership table from 3.5 |
| `docs/adr/0004-ios-snapshot-backend-strategy.md` | Note that the bridge may serve probe and (approved) write verbs without a new source mode |

### 3.8 Risks

| Risk | Effect | Control |
| --- | --- | --- |
| Two HID producers interleave | A dropped touch or a stuck contact | One dispatcher. Prove it with concurrent-process tests |
| AX client starvation | A bridge read stalls while XCTest holds the AX server | Read budget and self-kill in the bridge. Runner `MAIN_THREAD_TIMEOUT` already exists (ADR 0005) |
| Three processes on a small Mac | Memory pressure during a stream plus a runner plus a bridge | **Unmeasured.** Cap the runner to on-demand (Section 5) |
| Companion accessibility drifts | A diagnostic route changes shape between builds | Gate on the capability check (2.E), not a version string |

### 3.9 Effort

- Policy, capability table, and the runner demand fix: **S**. Estimate 1–2 days.
- A merged helper: **L** and rejected. Do not schedule it before the Mac measurements.

### 3.10 Mac verification

Section 7 holds the process list (tests 22–26). Tests 22–23 decide whether three processes can share one Simulator. Test 26 measures the memory cost that a merge would try to remove.

## 4. Ref actions

Gap: G3 ("Ref actions"), with small-to-medium size.

### 4.1 Current state

- `click @ref`, `fill @ref`, and `hover @ref` are not native-ref on mobile: no Apple backend defines `tapTarget` / `fillTarget` (`packages/contracts/src/interaction-guarantees.ts:402-409`). So `click @ref` resolves the stored snapshot node and dispatches a coordinate tap, which the interactor sends to the companion as a HID contact (`interactor.ts:321-330`).
- The ADR 0011 preflight runs the shared guards against the stored snapshot node before that tap: occlusion, offscreen, and the non-hittable annotation (`packages/command-runtime/src/commands/interaction/runtime/native-ref-interaction.ts:1-60`).
- `longpress` is a native method (`interactor.ts:73`, `:391-400`), so `longpress @ref` is already a HID hold after the same resolution.
- The bridge refuses a tree with out-of-process content (`remote-content-boundary`, `packages/platform-apple/src/snapshot-source/bridge-source.ts:236-240`), and the route then uses the runner, which resolves remote elements (#2484).

### 4.2 Gap vs Claude Desktop

Claude Desktop finds an element semantically in the bridge and can activate it. This branch reads a tree and taps a point. For a normal `click @ref` the speed is similar (both native). The difference is verification: Claude can re-find the element at dispatch time, and this branch relies on the capture that published the ref.

### 4.3 Options

| Option | Strength | Weakness |
| --- | --- | --- |
| A. Coordinate tap only (today) | Real touch. The app's recognizers run. ADR 0011 guarantees apply | A stale or drifted frame taps the wrong place |
| B. `AXPress` on the node | Semantic, exact | **Rejected by [ADR 0011](../../adr/0011-interaction-guarantee-contract.md) (line 448):** it reports success on a React Native `Pressable` without running its press handler. `idb`'s own AX tap is `AXPress` and refuses a hold |
| C. Coordinate tap plus a fresh bridge hit test and identity check | Keeps the real touch and adds proof | One extra AX request per `@ref` mutation |
| D. Semantic find in the bridge, then a coordinate tap | Works when the capture is old | A second tree read per action |

### 4.4 Recommended design

Keep option A as the dispatch, and add option C as a *conditional* guard. Do not ship B.

Rules:

1. **Primary path.** Resolve the ref, run the ADR 0011 preflight, tap the rect centre on the companion. No change.
2. **Freshness guard.** When the stored snapshot is older than a threshold (recommend 2 s; **estimate**), or when the command asks for `--verify`, run one bridge `inspect` at the tap point:
   - the hit-tested node must carry the same `identifier` or `label`, or the same `type` and a rect that contains the point;
   - a different app pid or generation makes the ref stale, and the command refuses with the existing `ref_not_found` and `STALE_REF_HINT`;
   - a system surface host or a remote element at the point refuses the action (ADR 0004, ADR 0038).
3. **No `AXPress` for controls.** If a semantic activation is ever wanted for a control class that has no frame, it must be opt-in, must not be the default, and must be recorded as a new dispatch path in the ADR 0011 matrix with its own guarantees. The known failure is a React Native `Pressable`.
4. **`fill @ref`.** It follows the text decision in Section 1. Until stage 3, it is the runner's `fill` at the ref's point.
5. **`longpress @ref`.** No change. It is already a native hold.
6. **Remote and scene-hosted content.** No change. The bridge refuses the capture, and refs from that screen come from the runner.

Why a conditional guard, not an unconditional one: the preflight is deliberately zero-round-trip on the accept path (`native-ref-interaction.ts:8-20`). A per-action AX request would pay a cost on every `click` to protect a case the capture usually covers. A time and `--verify` gate keeps the hot path fast.

### 4.5 Required code changes

| File or area | Change |
| --- | --- |
| `packages/command-runtime/src/commands/interaction/runtime/native-ref-interaction.ts` | Add the stale-guard branch and its refusal shapes |
| `packages/contracts/src/interaction-guarantees.ts:402-469` | Declare `targetStability` for the guarded case, with the same `via` symbol as the other paths |
| `packages/platform-apple/src/snapshot-source/inspect-source.ts` (new) | The `inspect` client from Section 1 |
| `contracts/fixtures/ios-snapshot-bridge-refusals.json` | Codes for a point that a system surface covers, if the new verb reports one |
| New contract scenario under `test/integration/interaction-contract/` | A stale ref whose point now holds another node must refuse, not tap |

### 4.6 Risks

| Risk | Effect | Control |
| --- | --- | --- |
| The hit test disagrees with the tap point | A false refusal on a good ref | Compare with a tolerance, and only refuse when the node is clearly different |
| Extra cost on a hot path | Slower clicks | Gate on snapshot age and `--verify` |
| A guarded action refuses a valid control | A regression for agents | The refusal keeps the stale-ref hint, so the agent retakes a snapshot |
| `AXPress` creeps back in | Silent no-op presses on React Native | Keep the ADR 0011 rejection in writing, and gate any future path in the matrix |

### 4.7 Effort

**S to M**. Estimate 2–4 days after the `inspect` verb exists.

### 4.8 Mac verification

Section 7 holds the ref list (tests 18–21). Test 19 confirms that the hit test agrees with the tap point on a button, a switch, and a cell. Test 18 confirms that a stale ref refuses instead of tapping the wrong node.

## 5. Warm-up

Gap: G1. Related: G7.

### 5.1 Current state

| Channel | Warm trigger | Idle end | Readiness proof |
| --- | --- | --- | --- |
| Companion | `open` fires a background warm (`packages/platform-apple/src/lifecycle.ts:222`, `:166-174`), and `keepHot` warms it again (`src/platform-runtime-apple-automation-keep-hot.ts:46-48`, reached from `packages/platform-apple/src/readiness/runtime.ts:47-62`) | `--idle-shutdown-time 300` (`companion-manager.ts:40`) | The ready line, then `connect` (`companion-manager.ts:384-386`) |
| Bridge | Nothing. The first capture starts it (`snapshot-source/lifecycle.ts:324-394`) | `--idle-timeout 60` (`host.ts:16`) | A connectable socket. The README says the runtime is ready before it binds |
| Runner | `open` pre-warm, awaited or scheduled (`lifecycle.ts:193-223`) | Runner idle timer | A first successful command (ADR 0005) |

A warm failure is a debug diagnostic, never an error (`companion-manager.ts:218-230`).

### 5.2 Gap vs Claude Desktop

Claude Desktop has `warmIosHelper`, `warmHid`, and an `inputReady` signal before first use. This branch warms two of three channels and has no readiness signal that a caller can wait on. After 60 s of agent thinking, the next snapshot pays a bridge start. **Estimate:** tens to a few hundred milliseconds per restart. Nobody measured it (GAP_ANALYSIS section 5, check 4).

### 5.3 Recommended design

**Warm order on `open`.** The order follows dependency, not speed:

1. Boot and readiness (existing).
2. Companion warm, in the background, as today. It must not block `open`.
3. Bridge warm, in the background, after the companion warm starts. It needs only the simulator and the bridge binary, not an app pid, so it can run before the app is known. Today `SnapshotBridgeManager.createSession` needs a target; add a warm entry point that starts the process and connects.
4. Runner: do not warm by default. Start it on demand, or late at low priority, once Section 1 and Section 2 move the common operations off the runner. Keep the current pre-warm behind the runner demand table (`runner-demand.ts:137-144`) so a plan that needs the runner still warms.

**Idle policy.**

- Bridge: raise the idle limit to the session. Recommend 600 s as the process flag, and stop the process in `SnapshotBridgeManager.close()` (already true, `lifecycle.ts:227-249`). A 600 s flag plus the manager's ownership means an idle session still frees the process.
- Companion: keep 300 s. Raise only if a measured agent think-time exceeds it and a restart costs more than the idle process.
- Runner: keep its own idle timer. It has the highest cost.

**Readiness signal.**

Expose a per-channel readiness state on the native controller, and a single `ready` for the plan:

| Channel | Proof | Cost |
| --- | --- | --- |
| Companion | `connect` succeeded, and an HTTP/2 `PING` with a short deadline (G6) | One round trip |
| Bridge | A `ping` verb answered, or a socket that connects **and** a trivial `inspect` on the frontmost app | One AX request, or none for `ping` |
| Runner | A first successful command | One round trip |

Add a new bridge verb `ping` that answers the protocol and source versions and the process's own readiness, and changes nothing. Do not use `describe` as a warm probe: it activates the automation setting and walks the tree.

**When to warm the bridge:** on `open` and on `keepHot`. Do not warm it for an observe-only or a `simctl`-only plan.

**Cost notes.**

- The bridge process is a small Objective-C binary. **Estimate:** a few MB of memory. Unmeasured.
- The bridge's first start may compile the binary. The build cache handles this once per toolchain and source hash (`snapshot-source/cache.ts`), so a warm on `open` can still pay the compile. Keep the compile off the `open` critical path.
- A warm bridge holds one AX client on an idle app. **Estimate:** negligible CPU. Unmeasured.

### 5.4 Required code changes

| File or area | Change |
| --- | --- |
| `packages/platform-apple/src/snapshot-source/host.ts:16` | Raise `BRIDGE_IDLE_TIMEOUT_SECONDS`, or pass it from the session |
| `packages/platform-apple/src/snapshot-source/lifecycle.ts` | Add `warm(simulator, bridge)` that starts and connects without a target, with the same single-owner rules |
| `packages/platform-apple/src/snapshot-source/adapter.ts:23-63` | Expose `warm` on the source |
| `packages/platform-apple/src/lifecycle.ts:166-174, 217-223` | Warm the bridge after the companion on `open` |
| `packages/platform-apple/src/readiness/runtime.ts:47-62` | Warm the bridge on `keepHot` when a snapshot plan is likely |
| `packages/platform-apple/src/simulator-native/index.ts:96-124` | A readiness surface: `companionReady`, `bridgeReady`, `runnerReady`, and one `ready` |
| `apple/snapshot-bridge/SnapshotBridgeRequest.m:100-106` | The `ping` verb |
| `docs/adr/0004-ios-snapshot-backend-strategy.md` | Record the warm trigger and the idle policy as part of the bridge lifecycle |

### 5.5 Risks

| Risk | Effect | Control |
| --- | --- | --- |
| A warm bridge on a Simulator that never runs a snapshot | One idle process per session | Stop on close. Cap the idle limit |
| A warm start fights a real start | Two processes for one socket | The manager already owns one session per simulator; the warm uses the same entry |
| A late warm after the pool closed | An orphan process | `canWarmSharedSimulatorNativeController()` already guards the companion (`index.ts:303-305`). Add the same guard to the bridge |
| A failed warm hides a real failure | The first command pays the failure | A warm failure is a diagnostic only, as today |

### 5.6 Mac verification

1. Cold `open`: record the time to companion-ready and bridge-ready. The first action must not pay either start.
2. Idle 90 s, then a snapshot: confirm no bridge start in the log, and record the capture time against a 60 s-idle control run.
3. Idle past the new limit: confirm one clean restart, with no orphan process (`pgrep -f snapshot-bridge`).
4. `keepHot` with a snapshot-only plan: confirm no runner start.
5. Warm on a Simulator that never gets a command: confirm the process exits at the idle limit.
6. A dead AX server: confirm the warm reports not-ready and the first command falls back as today.

### 5.7 Effort

**S**. Estimate 2–3 days.

## 6. Cross-cutting process model and routing table

### 6.1 One dispatcher, one alternate

Rules, from [ADR 0038](../../adr/0038-snapshot-capture-source-routing.md) (lines 35-39) and [ADR 0011](../../adr/0011-interaction-guarantee-contract.md) (lines 178-186):

1. A command has one primary path and at most one fallback.
2. A path never routes to a third path.
3. A mutation falls back only on `dispatched: 'no'` with a reason that proves nothing was sent.
4. A read that failed may be retried on the alternate, because it changed nothing.
5. Cancellation is terminal. It never falls back and it never changes a circuit.
6. The router decides the route *before* dispatch. It is not a post-failure retry.
7. A native text or gesture tier decides its route before its first write. Mid-command routing is forbidden, because a second writer can type or tap twice.

### 6.2 Routing table

"Primary" is the healthy path on a local iPhone or iPad Simulator. "Fallback" is the one alternate. "Stop" means the error reaches the caller. A cell that says "today" names the current path; a cell without it names the target path.

| Operation | Primary | Single fallback | Stop conditions |
| --- | --- | --- | --- |
| `snapshot` | Bridge `describe` | XCTest runner | System surface host, remote element, unresolved coordinate space, cancellation |
| `screenshot` | Companion | `simctl io screenshot`, then XCTest as [TECH_DESIGN §5](./TECH_DESIGN.md#5-routing-and-strict-fallback-safety-contract) states | `screenMask`, cancellation |
| `tap`, `pressPoint`, `doubleTap`, `longPress` | Companion HID | XCTest | A foldable Simulator, a non-primary button, press jitter, a series interval under 50 ms (`isNativePress`, `interactor.ts:466-472`), `dispatched: 'unknown'` |
| `performGesture` (one contact, linear) | `HIDSwipe` | XCTest | After the first write, `contactOrigin`, a viewport refusal |
| `performGesture` (one contact, sampled) | HID `DOWN`/`UP` path | XCTest | After the first write, `contactOrigin` |
| `performGesture` (pinch) | `HIDPinch` | XCTest | Center drift, a single-point span, after the first write |
| `performGesture` (rotate, transform, two-finger pan, 2–5 contact tap) | XCTest | none | Always the runner |
| `home`, `appSwitcher`, `lockScreen`, `shake` | Companion | XCTest | After the first write |
| `setOrientation` | Companion `set_orientation` with `confirm` | XCTest | A foldable Simulator, an unconfirmed posture |
| `focus` | Companion tap + bridge `inspect` (today: XCTest) | XCTest | Probe missing, the app is not the primary foreground owner |
| `click @ref` | Runtime ref resolution, then companion tap | XCTest | A stale guard refusal, occlusion, offscreen, a system surface |
| `type` | Bridge probe + `HIDText` (today: XCTest) | XCTest, before any key | No focused input (`dispatched: 'no'`), untypeable text, secure field (stays on XCTest) |
| `fill` | XCTest (clear plus type) | none until stage 3 | A native tier only after the AX `set_value` test |
| `fill @ref` | Same as `fill` at the ref point | none until stage 3 | Same |
| `findText`, `readTextAtPoint` | Bridge `inspect` or a tree search (today: XCTest) | XCTest | A capture-scoped bridge refusal |
| `keyboardStatus` | XCTest | none | The bridge cannot read the keyboard process |
| `record` | `simctl io recordVideo` | none | A recording already runs |
| Live stream | Companion `video_stream` | none | A recording lock conflict |
| Alerts, system modals, custom actions | XCTest | none | Always the runner |
| `writeClipboard` | XCTest runner | none | `simctl pbcopy` is unreliable under Xcode 27 |

Two table notes:

- A row whose primary is XCTest has no second alternate. It already is the alternate.
- `screenshot` is the one operation with two alternates. ADR 0038 owns capture *sources*, not screenshots, and [TECH_DESIGN §5](./TECH_DESIGN.md#5-routing-and-strict-fallback-safety-contract) states that chain. Do not copy it to a mutation.

Gap IDs differ from numbers only in wording: G3 covers the read and ref rows, G4 the text rows, G5 the gesture rows, G7 the process rows.

### 6.3 Failure ownership

| Failure | Owner | Effect |
| --- | --- | --- |
| Companion gRPC, timeout, protocol | `SimulatorNativeController` family breaker (`index.ts:40-56`) | Degrade the family, then restart (G6) |
| Bridge refusal | Snapshot router refusal scope (ADR 0038) | Capture or app-generation scope |
| Bridge write failure | The text or ref command | `dispatched: 'unknown'`, no fallback |
| Runner reply lost | Apple runner journal (ADR 0005) | `runner_reply_lost`, `dispatched: 'unknown'` |
| Human lease | `SimulatorControlArbitrator` | Refuse before dispatch |
| Cancellation | The request | Terminal |

## 7. Consolidated Mac verification list

Run these in one session on one arm64 Mac, one Xcode, one booted iPhone Simulator, and one app under test. Record the companion SHA, the macOS version, the Xcode version, and the runtime. Add the results to the [Mac Host Verification Checklist](./MESSAGE_BOARD.md#mac-host-verification-checklist-for-later-on-macos).

**Text entry (decides G3 Group B and G4).**

1. AX value set on a plain `UITextField`: does `.editingChanged` fire? Does the delegate's `shouldChangeCharactersInRange` run? (Expected: no.)
2. AX value set on a React Native `TextInput` (Fabric and Paper builds): does `onChangeText` run? Does the JS value match the screen?
3. AX value set on a field with a formatter, a mask, or a max length: does the app refuse or reformat?
4. `HIDText` with **no runner process running**: does it reach the focused field? Does the software keyboard appear or stay hidden?
5. `HIDText` with `layout: 'US'` on a Simulator set to a French hardware layout: which characters arrive?
6. `HIDText` with CJK and emoji: confirm the refusal or the wrong text, so the predicate has evidence.
7. Bridge `inspect` focus fact against a known focused field, and against a field that lost focus.
8. Bridge `inspect` read-back on a secure field: confirm the value is masked, and that the mask is detected as unreadable.
9. The bridge as the pasteboard writer: `UIPasteboard.general.string` from a `simctl spawn` process.
10. Focus probe then `HIDText` while the app is not the primary foreground owner: confirm the refusal.

**Gestures (G5).**

11. Curved drag: content offset against the XCTest baseline.
12. A sampled path at 8 ms: app-observed duration against the plan.
13. `endpoint-hold`: the contact must not lift during the hold.
14. One contact under a repeated `DOWN` stream, using a slider or a drawing canvas that would jump.
15. Edge swipe and Split View swipe: confirm the XCTest route.
16. Rotate, transform, and two-finger pan: confirm the XCTest route.
17. A transport failure mid-plan: `dispatched: 'unknown'`, no replay.

**Refs (G3).**

18. A ref whose point now holds another node: the stale guard must refuse with the stale-ref hint.
19. `inspect` hit test against the tap point on three control classes: a button, a switch, a cell.
20. A system sheet over a ref: the guard must refuse.
21. A web view on screen: the bridge must refuse the capture and the runner must serve the ref.

**Processes (G7).**

22. Concurrent-process HID: a companion tap while the runner presses the HID keyboard, repeated 20 times. Look for a dropped or stuck contact.
23. Two AX clients under load: a bridge capture repeated 20 times while the runner holds the main thread in a slow snapshot.
24. A stream plus a tap: the tap must not stall (already step 11 of the [Mac bring-up](./SHOPEENATOR_INTEGRATION.md#4-mac-host-bring-up-verification-sequence)).
25. Recording plus a stream: confirm the lock conflict and its error.
26. Resident memory of the three processes on one idle simulator.

**Warm-up (G1).**

27. Cold `open` time to companion-ready and bridge-ready.
28. Snapshot after 90 s idle against a 60 s-idle control run.
29. Restart cost after the idle limit.
30. `keepHot` with a snapshot-only plan: no runner start.
31. Idle process cleanup at the new limit.
32. A dead AX server during warm: not-ready, then a normal fallback.

## 8. Open questions

1. **Who owns the ref-to-element identity for an AX write?** A ref names a node in a capture. A write needs an element in the app now. Options: the node's `identifier` plus a rect, the view path, or a point hit test. The choice decides the stale-ref rules for stage 3.
2. **Does the runner's presence change `HIDText` behaviour?** With XCTest connected, the Simulator may keep a hardware keyboard state that differs from a bare session. Test 4 answers this.
3. **Should the native `type` tier report a route at all?** A route value that no runner produced may confuse a consumer that reads `textEntryRoute` as "which XCTest channel". A separate field may be cleaner.
4. **What is the correct snapshot age for the ref stale guard?** 2 s is a guess. The answer depends on how often an agent acts on a capture older than that, which nobody measured.
5. **Can the companion report a paste or a modifier?** Only with a proto change or a pinned fork. This decides whether Unicode text ever leaves the runner.
6. **Does an `endpoint-hold` plan need the release hold after the last sample, or only the press hold?** [ADR 0013](../../adr/0013-unified-gesture-plans.md) names the profile but not the exact release timing. The runner is the reference.
7. **Which idle number is right for the bridge?** 600 s is an estimate. It should follow the measured agent think-time distribution.
8. **Does a second daemon on one Simulator break the one-dispatcher rule?** Yes, today. [SHOPEENATOR_INTEGRATION.md](./SHOPEENATOR_INTEGRATION.md#2c-durable-process-ownership-and-multi-daemon-sharing) owns the fix, and it gates this design.
9. **Should the router expose a per-channel readiness to the CLI and MCP surfaces?** A `ready` field would let an agent wait instead of retry. It is a public contract change.
10. **Do we need `accessibility_quiescence` for `--settle`?** It exists on Simulator targets and could replace a tree poll, but it is a companion route that ADR 0038 does not cover.

## 9. Owner direction: minimize XCTest (2026-12-11)

**This section overrides sections 0.1 to 6 where they conflict.** Wisnu set this direction after reading the deep dive.

### 9.1 Why

- Users report that the Simulator becomes unresponsive while agent-device runs. The suspected cause is the XCTest runner: it keeps the app's main thread busy (quiescence waits, event synthesis through `testmanagerd`, XCTest key records) and adds an `xcodebuild` process.
- Claude Desktop sends input much faster with HID only, and it does not use XCTest for interactions.
- Goal: XCTest becomes a last resort, not the default fallback. A local Simulator session should run with no runner at all when every operation has a native path.

Note: an AX read (bridge or companion) is also answered on the app's main thread. A native path removes the XCTest overhead, not the cost of the AX read itself. Mac check H1 in [MAC_FOLLOWUP.md](./MAC_FOLLOWUP.md) must confirm that the runner is the cause of the reported freezes.

### 9.2 Use the companion accessibility as the alternate to the bridge

Section 3.3 rejects the companion's `accessibility_info` as a replacement for the bridge. That stays true for the primary tree. But it is a good **single alternate** in place of XCTest:

| Reason | Detail |
| --- | --- |
| No XCTest | It reads the AX tree through CoreSimulator on the host (`AX_CORESIMULATOR`) or through idb's own bridge. Claude Desktop has the same pair: an `axbridge` and a `coresimulator` transport. |
| It can see system surfaces | The bridge refuses system surfaces (`system-surface-host-present`). A host-side read can see SpringBoard alerts and sheets. Verify (H4). |
| Same companion | It is already running and warm. No new process. |
| ADR 0038 still holds | It is one alternate source, not a chain. |

Costs, from section 3.3:

1. **Tree contract.** Write one adapter that maps idb's `NESTED` format to the existing producer facts (`snapshot-source/tree.ts`). Register a new producer name, for example `simulator-ax-companion`. The adapter must fill only the facts it can prove. It must not guess `focused` or `selected`.
2. **Version coupling.** We pin the companion (SHOPEENATOR_INTEGRATION 3.5), so the format moves only when we move the pin. Add an adapter fixture test for each pin.
3. **ADR change.** ADR 0038 names the XCTest runner as the alternate for local iOS Simulators. Record the new alternate in a fork-prefixed ADR.
4. **Never use `accessibility_action.tap`.** It is `AXPress`, which ADR 0011 rejects. Act with HID taps only.

### 9.3 XCTest-free routing target

This table replaces section 6.2 for the target design. "Runner" means a last resort that starts lazily, or an `UNSUPPORTED_OPERATION` error in a strict native mode (9.4).

| Operation | Primary | Single alternate | Runner? | Mac check |
| --- | --- | --- | --- | --- |
| `snapshot` | Bridge `describe` | Companion `accessibility_info` (adapter) | Only for custom actions | H3, H4 |
| Alerts, system sheets | Companion AX read + HID tap | — | Last resort | H4 |
| `screenshot` | Companion | `simctl io screenshot` | No | — |
| `tap`, `click @ref`, presses, long press | Companion HID | — (error after write; runner only before write if allowed) | Last resort | H2 |
| Gestures, one contact (linear or sampled) | Companion HID (`DOWN` samples) | — | Last resort | section 7, tests 11 to 14 |
| Pinch | Companion `HIDPinch` | — | Last resort | — |
| Rotate, two-finger pan, multi-finger tap, edge swipe | Runner | — | Yes, until H7 | H7 |
| `scroll` | Companion HID swipe | — | No | — |
| `findText`, `readTextAtPoint`, `querySelector` | Bridge tree | Companion AX | No | H3 |
| `keyboardStatus` | Companion AX (host side can see the keyboard) | — | Last resort | H5 |
| `type` (typeable text) | Bridge focus probe + `HIDText` + bridge read-back | — | Before the first key only | H2, H6 |
| `type` (CJK, emoji) | `simctl pbcopy` + HID Command-V | — | Last resort | H8, H9 |
| `fill` | HID tap on field + HID Command-A + Delete + `HIDText` + read-back | — | Before the first key only | H8, H10 |
| `back` | Find the navigation back button in the AX tree + HID tap | HID edge swipe | Last resort | H7 |
| `home`, `appSwitcher`, `lockScreen`, `shake`, `setOrientation` | Companion | — | No | — |
| Snapshot with custom actions, perf capture, physical devices, tvOS | Runner | — | Yes | — |

### 9.4 Two corrections to earlier sections

1. **HID Command-A may be possible.** Section 1.2 says the stream cannot send Command-A, because `SimulatorKeyStroke.swift` has no Command modifier. But the proto `HIDPress` carries a raw `HIDKey` keycode with a `DOWN` or `UP` direction. Left Command is HID usage `0xE3`. So `DOWN 0xE3`, `DOWN a`, `UP a`, `UP 0xE3` may select all, and the same sequence with `v` may paste. Verify (H8).
2. **ADR 0011's HID Command-A rejection is about mixed sessions.** It says a HID Command-A stops working *after an XCTest key record with a modifier runs*. In a session with no XCTest key records, this cause does not apply. Verify (H10). If H8 and H10 pass, write a fork ADR (fork-prefixed, see [FORK_PATCH_PLAN.md](./FORK_PATCH_PLAN.md)) that allows a native `fill` for local Simulators only.

### 9.5 Backend modes

Keep the change small:

- `auto` (default): native first. Start the runner lazily, only when an operation has no native path. Do not pre-warm the runner on `open` when the companion and the bridge are healthy. `runner-demand.ts` now does this for a known plan (section 9.7); the companion AX adapter and the remaining native paths are still needed before every flow can avoid the runner.
- `idb`: same as `auto`, but the runner is never started. An operation with no native path returns a typed `UNSUPPORTED_OPERATION` error with a hint. Use this mode to prove that a flow runs with no XCTest.
- `xctest`: unchanged.

### 9.6 Order of work

1. Mac checks H1 to H10 in [MAC_FOLLOWUP.md](./MAC_FOLLOWUP.md). H1 decides if this direction fixes the reported freezes.
2. Lazy runner start and the `runner-demand.ts` correction (section 5).
3. Companion AX adapter as the snapshot alternate, and alerts through companion AX.
4. Native `type` (section 1.7 stage 2), then native `fill` if H8 and H10 pass.
5. Sampled one-contact gestures (section 2.5).

### 9.7 Implemented on 2026-12-11 (before the Mac checks)

Three items from this section exist in the branch. The Mac checks below still decide whether the behavior is correct on a real Simulator.

| Item | Where | Behavior |
| --- | --- | --- |
| Runner demand follows the companion | `packages/platform-apple/src/runner-demand.ts`, `open-policy.ts`, `lifecycle.ts` | A plan of `tap`, ref tap, long press, `type`, home, rotate, app switcher, lock, or unlock keeps no runner when the companion executable exists. A runner operation, a `fill`, a focus tap, an alert, or any plan without a companion still prepares it. |
| Short HID budget | `packages/platform-apple/src/simulator-native/idb-client.ts` | Tap, press, and button streams get 3 s; a long gesture gets its duration plus 2 s. |
| Native `type` | `packages/platform-apple/src/simulator-native/interactor.ts` | One focused, non-secure text field in the bridge tree, printable ASCII, no delay, not a foldable. Then `HIDText` and a read-back; a mismatch raises `idb_text_entry_unverified` and is not replayed. `fill`, `focus`, CJK, emoji, secure fields, and old companions stay on the runner. |
