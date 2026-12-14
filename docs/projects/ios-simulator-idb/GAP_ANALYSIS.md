# Gap Analysis: agent-device iOS Simulator Hot Path vs Claude Desktop

**Status:** Analysis for future work. Nothing in this document is implemented in PR #1.  
**Last Updated:** 2026-12-11  
**Related:** [GAP_DEEP_DIVE.md](./GAP_DEEP_DIVE.md) (detailed design for G1, G3, G4, G5, G7) | [PRD.md](./PRD.md) | [TECH_DESIGN.md](./TECH_DESIGN.md) | [SHOPEENATOR_INTEGRATION.md](./SHOPEENATOR_INTEGRATION.md) | [ADR 0042](../../adr/0042-ios-simulator-idb-companion.md) | [ADR 0004](../../adr/0004-ios-snapshot-backend-strategy.md) | [ADR 0038](../../adr/0038-snapshot-capture-source-routing.md)

## 1. Scope and evidence

This document compares the agent-device hot path on branch `perf/ios-simulator-control` with the iOS Simulator control in Claude Desktop 18.35363.2.

The Claude Desktop facts come from an internal reverse-engineering report, "How Claude Desktop Controls the iOS Simulator". That report used static inspection of the installed app (`Contents/Helpers/Claude iOS Sim.app`), symbol inspection, and comparison with Meta's open-source idb. Two limits apply:

- The report compared an older vendored agent-device revision. That revision still captured screenshots with `simctl` and sent most interactions through XCTest. PR #1 changes both.
- Nobody has benchmarked either system. All speed statements in this document are architecture estimates until the Mac host run (see [PRD section 5](./PRD.md#5-acceptance-criteria)).

## 2. Summary

PR #1 follows the same base design as Claude Desktop: a persistent, idb-derived native accelerator under the existing API, with a safe fallback. Claude's helper is a trimmed idb fork, and its in-guest accessibility bridge is the same kind as `apple/snapshot-bridge`.

The remaining gaps are in depth, not in direction:

- The live display is not a native surface yet.
- Text entry, reads such as `findText`, and some gestures still use the XCTest runner.
- Three native processes do the work of Claude's one helper.
- Recovery after a companion failure is a permanent "off" state, not a reconnect.

agent-device is ahead in control arbitration, semantics (selectors, refs, replay), and portability (physical devices, Android, remote providers).

## 3. Comparison

The table is sorted by gap size, largest first. The "Slower side" column says which system is slower in that area. Every speed statement is an architecture estimate, not a measurement.

| Area | Claude Desktop | agent-device (PR #1) | Gap | Slower side |
| --- | --- | --- | --- | --- |
| Live display | IOSurface shared into a native macOS view; H.264 (VideoToolbox) as fallback | H.264 / MJPEG stream controller; no route to the UI yet | Large (G2) | **agent-device.** Shopeenator still polls a PNG every 700 ms (about 1.4 fps). Even after 2.B, H.264 adds encode, copy, and decode steps that a shared surface does not have. |
| Text entry | HID `text`, AX set value, `set_clipboard` | XCTest runner only | Medium (G4) | **agent-device.** Each `type` or `fill` crosses the runner (estimate: a few hundred ms more for each call). |
| Reads (`findText`, `readTextAtPoint`) | AX bridge | XCTest runner | Medium (G3) | **agent-device.** Each read crosses the runner instead of the already-running bridge. |
| Free-form gestures | `touch_path`, `touch2_path` with per-sample timing | Native only for uniform linear paths and pinch; others use XCTest | Medium (G5) | **agent-device** for curved, timed, and multi-finger paths. Same speed for straight swipes and pinch. |
| Recovery | Helper health events; HID reset and reconnect | Circuit breaker disables the family until daemon restart | Medium (G6) | **agent-device** after a failure. A stuck companion can stall a call for up to 15 s, and a degraded family stays on the slower XCTest path until the daemon restarts. No difference while healthy. |
| Native processes | One helper (`claude-ios-sim`) owns HID, display, and accessibility | Three: `idb_companion`, AX bridge, XCTest runner | Medium (G7) | **agent-device** at `open` and on recovery: three processes to start and check, including an `xcodebuild` runner. About the same for each action once all are warm. |
| Ref actions | AX activation and semantic find in the bridge | `click @ref` becomes a HID point tap; bridge is read-only | Small to medium (G3) | **About the same** for normal `click @ref` (both native). **agent-device** is slower only when a ref action falls back to the runner. |
| Warm-up | `warmIosHelper`, `warmHid`, `inputReady` before first use | Companion warmed on `open` and `keepHot`. AX bridge stops after 60 s idle | Small (G1) | **agent-device** on the first snapshot after more than 60 s idle (bridge restart). Same otherwise. |
| AX fallback | Host-side CoreSimulator accessibility | XCTest | Small | **agent-device**, but only when the bridge refuses a capture. |
| Basic HID | DTUHID (XPC) or Indigo, chosen at runtime | Indigo through the companion | Small (G8) | **Unknown.** Probably the same. Check on the newest Xcode. |
| Screenshots | Framebuffer | Framebuffer through the companion | None | **About the same.** Both read the framebuffer on a warm connection. |
| Host protocol | Length-prefixed JSON and binary frames over stdin/stdout | gRPC over HTTP/2 (TCP loopback or UDS) | None | **About the same.** Both keep one open channel. The protocol cost is small next to the device work. |
| Control sharing | Not described | `agent` / `human` / `handoff` lease | agent-device ahead in features (2.A open) | **About the same.** The lease check is an in-memory check. |
| Semantics and portability | One Simulator pane | Selectors, refs, replay, physical devices, Android, remote | agent-device ahead in features | **agent-device may be slightly slower for each step**, because it runs more checks (ref resolution, occlusion and offscreen guards). Not measured. |

**Result.** Where the two systems differ in speed, agent-device is the slower one. The largest difference a person will see is the live display (G2). In an agent loop, the largest differences are text entry (G4) and reads (G3), because those steps still cross the XCTest runner. Screenshots, normal taps, and `click @ref` should be about the same speed as Claude Desktop after PR #1.

## 4. Gaps and proposed work

Each gap has an ID for later plans. The order in Section 6 is the recommended order.

### G1. AX bridge warm-up and lifetime

**Current state.** The bridge starts with `simctl spawn` and stops after 60 s idle (`BRIDGE_IDLE_TIMEOUT_SECONDS` in `packages/platform-apple/src/snapshot-source/host.ts`). An agent often thinks for more than 60 s between steps, so the next snapshot pays a bridge restart. `open` pre-warms the runner and the companion, not the bridge.

**Proposal.**

1. Keep the bridge alive for the device session, or raise the idle limit to about 10 minutes.
2. Pre-warm the bridge on `open` and `keepHot`.
3. Run a snapshot and a screenshot at the same time when a command needs both. They use separate channels now.

**Risk.** Low. **Effort.** Small.

### G2. Live display

**Current state.** The stream controller produces H.264 or MJPEG frames in the daemon. There is no route to the Shopeenator UI ([Integration Guide 2.B](./SHOPEENATOR_INTEGRATION.md#2b-expose-the-live-video-stream-to-the-shopeenator-rust-and-tauri-ui)).

**Proposal.**

1. First, ship the H.264 route from 2.B. It works with the companion now.
2. Later, evaluate a native surface view for Shopeenator: share the Simulator IOSurface into a native macOS view behind the Tauri web view, as Claude Desktop does. This removes encoding and copying. `idb_companion` cannot share a surface, so this needs a separate native helper.

**Risk.** Medium (native view work, private framework). **Effort.** Large.

### G3. Use the AX bridge in place of XCTest

The bridge has one request today: `describe` (`apple/snapshot-bridge/SnapshotBridgeRequest.m`). It reads the tree. It cannot change the app.

**Group A: reads (TypeScript only, no bridge change).** These operations use the runner in `packages/platform-apple/src/runner-demand.ts`. The bridge can answer them from a fresh tree:

| Operation | Bridge answer |
| --- | --- |
| `findText`, `querySelector` | Search the `describe` tree |
| `readTextAtPoint` | Hit-test the tree, read label and value |
| `gestureViewport` | Window frame from the tree root |
| Focus check before text entry | Focused element from the tree |
| `keyboardStatus` | Keyboard elements in the tree. Not verified: the keyboard may run in a process the bridge cannot read |

**Group B: actions (new bridge requests).**

> **Correction (see [GAP_DEEP_DIVE.md](./GAP_DEEP_DIVE.md)).** ADR 0011 already rejects two of these requests. Accessibility activation (`AXElement press`) reports success on a React Native `Pressable` without running its press handler. Setting the value through accessibility (#5351) skips UIKit's edit pipeline, so formatters, refusals, and the delivery budget do not run. Do not build `set_value` or `activate` unless a new ADR reverses those decisions. The table below is kept for the record.

| New request | Replaces | Risk |
| --- | --- | --- |
| `set_value` | `fill`, and `type` with any Unicode text | High. An AX value change may not fire app text events. React Native `onChangeText` may not run. Test first |
| `activate` (AX press) | `click @ref` when the element has no reliable frame | Medium. Some controls ignore AX press |
| `focus` | Runner focus step before `type` | Medium |
| `scroll_to_visible` | Some `scroll` uses | Medium |

**Group C: keep XCTest.** System alerts and system surfaces (the bridge refuses them with `system-surface-host-present`), secure text fields, custom-action snapshots, performance capture, physical devices, and tvOS.

**Routing rules.**

- One fallback at most for each operation. ADR 0038 sets this rule for snapshot sources ("a capture tries one alternate source at most", "a source never routes to another source"). Apply the same rule to actions:

  | Operation | Primary | Fallback |
  | --- | --- | --- |
  | `tap`, gestures | Companion HID | XCTest |
  | `findText`, `readTextAtPoint` | AX bridge | XCTest |
  | `fill` | AX `set_value` + read-back | XCTest |

- The dispatch rule from [TECH_DESIGN section 5](./TECH_DESIGN.md#5-routing-and-strict-fallback-safety-contract) applies to the bridge. A failure before the write is `dispatched: 'no'` and may fall back. A failure after the write is `dispatched: 'unknown'` and surfaces as an error.

### G4. Text entry

**Current state.** `type`, `fill`, and `focus` use the runner. The runner confirms focus, types, reads the value back, and reports `textEntryRoute`. Companion `HIDText` cannot confirm focus or read back, and it sends US key codes only (no CJK, no emoji, no accented text, no other keyboard layouts).

> **Correction (see [GAP_DEEP_DIVE.md](./GAP_DEEP_DIVE.md) section 1).** Item 1 conflicts with ADR 0011 (#5351), and a HID Command-A is also rejected there, so a runner-free clear is not possible. The deep dive keeps XCTest as the only writer for `fill`, adds a read-only bridge verb for focus, read-back, and hit-test, and adds a native `type` tier that chooses its route before the first key.

**Original proposal (superseded).**

1. `fill`: AX `set_value` through the bridge (G3 Group B), then read back. Use XCTest as the fallback when the read-back does not match before any write, or for secure fields.
2. Non-ASCII `type`: set the Simulator clipboard, then paste.
3. `HIDText` only for short ASCII text in a field whose focus the bridge confirmed.
4. Never retry text through HID after a write. A retry can type twice.

**Risk.** Medium to high (depends on the `set_value` test). **Effort.** Medium.

### G5. Free-form gestures

**Current state.** The interactor sends a gesture natively only when the path is uniform and linear, or a valid pinch (`packages/platform-apple/src/simulator-native/interactor.ts`). Curved, timed, or multi-finger paths use XCTest.

**Proposal.** Send any sampled path as HID touch-down, timed move events (`delay` events between samples), and touch-up. Add a second-finger path where the companion supports it. Keep the runner for paths the companion cannot express.

**Risk.** Medium. **Effort.** Medium.

### G6. Recovery and timeouts

**Current state.** After 3 consecutive gRPC, timeout, or protocol failures, an operation family stays on the fallback until the daemon restarts (`DEGRADATION_FAILURE_THRESHOLD` in `simulator-native/index.ts`). The HID timeout is at least 15 s (`hidStreamTimeoutMs` in `idb-client.ts`). A HID timeout after a write is `dispatched: 'unknown'`, so the agent gets an error and no fallback.

**Proposal.**

1. Send an HTTP/2 PING with a 300 to 500 ms deadline before each dispatch. A failed PING means nothing was sent (`dispatched: 'no'`), so a fallback is safe. `grpc-http2.ts` has no PING yet. Verify Bun `node:http2` PING support.
2. Use about 3 s plus the gesture duration as the HID limit, not a 15 s floor.
3. Replace the permanent degraded state with a restart: stop the companion, start a new one, and probe again after a cool-down.

**Risk.** Low to medium. **Effort.** Small to medium.

### G7. Runner demand and process count

**Current state.** `open` pre-warms the XCTest runner on every local Simulator. `runner-demand.ts` still marks `tapPoint`, `home`, `setOrientation`, and `appSwitcher` as runner operations, but the companion now serves them.

**Proposal.**

1. Update the runner demand table when the companion is healthy, so that companion-served operations do not count as runner demand.
2. With G3 Group A and G4, a normal agent loop (`snapshot`, `click`, `fill`, `findText`, swipe, `screenshot`) may need no runner. Start the runner only on first demand (alerts, secure fields, fallback), or start it late at low priority.
3. Long term, evaluate one combined native helper for HID, display, and accessibility, as Claude Desktop uses. Decide only after Mac measurements.

**Risk.** Medium (cold runner on a rare call). **Effort.** Small for item 1, large for item 3.

### G8. DTUHID or Indigo

**Current state.** `idb_companion` uses Indigo HID. Claude Desktop selects DTUHID (XPC digitizer) or Indigo at runtime.

**Proposal.** Add a Mac check on the newest Xcode: tap reliability and latency with the companion. If Indigo degrades on new Xcode releases, track DTUHID support in the pinned companion or a separate helper.

**Risk.** Unknown until the Mac run. **Effort.** Check only for now.

## 5. Mac checks that decide this work

Add these to the [Mac Host Bring-Up Verification Sequence](./SHOPEENATOR_INTEGRATION.md#4-mac-host-bring-up-verification-sequence):

1. AX `set_value` on a UIKit `UITextField` and on a React Native `TextInput`: do the app's change events fire? (Decides G3 Group B and G4.)
2. Can the bridge tree show the software keyboard? (Decides `keyboardStatus` in G3 Group A.)
3. Bridge `findText` time vs runner `findText` time on the same screen.
4. Bridge restart cost after 60 s idle. (Sizes G1.)
5. Tap reliability on the newest Xcode with Indigo HID. (G8.)
6. An agent task run 20 times with `idb` and 20 times with `xctest`: total time, time for each step, and steps that failed because the screen was still changing after a HID action.

## 6. Recommended order

1. G1: keep the AX bridge warm, pre-warm it, and run snapshot and screenshot at the same time.
2. G6: PING before dispatch, tighter HID limit, and restart in place of a permanent degraded state.
3. G3 Group A: serve reads from the AX bridge.
4. G7 item 1: correct the runner demand table.
5. Mac checks in Section 5.
6. Based on the Mac results: G4 and G3 Group B, then G5, then G2 native surface, then G7 item 3 and G8.
