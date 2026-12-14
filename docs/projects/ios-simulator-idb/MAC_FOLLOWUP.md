# Mac Follow-Up: Verification Handoff for the Next Agent

**Status:** Open. Nothing in this file has run on a Mac yet.  
**Last Updated:** 2026-12-11  
**Branch:** `perf/ios-simulator-control` (fork PR #1, `wisnuprama/agent-device`)  
**Related:** [PRD.md](./PRD.md) | [TECH_DESIGN.md](./TECH_DESIGN.md) | [SHOPEENATOR_INTEGRATION.md](./SHOPEENATOR_INTEGRATION.md) | [GAP_ANALYSIS.md](./GAP_ANALYSIS.md) | [GAP_DEEP_DIVE.md](./GAP_DEEP_DIVE.md) | [FORK_PATCH_PLAN.md](./FORK_PATCH_PLAN.md) | [MESSAGE_BOARD.md](./MESSAGE_BOARD.md)

## 1. Your job

You are the Mac verification agent. All code on this branch was written and tested on Linux with a mock companion. Your job is to run it on a real Mac and a real iOS Simulator, and to confirm or reject the assumptions below.

You do not design new features. You measure, you record, and you report. If a test fails, record the failure with evidence. Fix a bug only when the fix is small and obvious. Otherwise report it.

## 2. Rules

1. Push only to `origin` (`wisnuprama/agent-device`). Never push to `callstack/agent-device`. This is an internal project.
2. Never run a bare `git stash`. Use a WIP commit.
3. Use Conventional Commits.
4. Write reports to Wisnu in Simplified Technical English.
5. For every result, record: the companion SHA or version, the macOS version, the Xcode version, the Simulator runtime, the device type, and the app under test. A result without these values cannot be reproduced.
6. Mark each item `PASS`, `FAIL`, or `BLOCKED`, with the evidence (numbers, log lines, a screenshot path).
7. Numbers are medians of at least 10 runs, plus the worst case, unless the item says otherwise.

## 3. Setup

1. One arm64 Mac, one Xcode, one booted iPhone Simulator (an iPhone, not a foldable, unless the item says so).
2. One app under test that has: a UIKit text field, a React Native `TextInput`, a React Native `Pressable`, a scroll view, a navigation stack with a back button, a field with a formatter or a max length, and a secure field. A Shopee app debug build is best.
3. Two companion builds:
   - the bundled build from `scripts/bundle-idb-companion.sh` (pinned SHA)
   - Homebrew `idb-companion` 1.1.8 (`brew install facebook/fb/idb-companion`)
4. Build the repo: `pnpm install`, `pnpm build`.
5. Keep Activity Monitor or `top -pid` ready to record CPU and memory of the Simulator app, `idb_companion`, the AX bridge, and `xcodebuild`.

## 4. Order of work

Do the phases in order. Stop and report after Phase A if the companion does not start.

### Phase A. Bring-up (blocks everything)

Run [SHOPEENATOR_INTEGRATION.md section 4](./SHOPEENATOR_INTEGRATION.md#4-mac-host-bring-up-verification-sequence), steps 1 to 15, with the bundled build. Record each step in the [MESSAGE_BOARD checklist](./MESSAGE_BOARD.md#mac-host-verification-checklist-for-later-on-macos).

Then confirm:

| ID | Check | Pass condition |
| --- | --- | --- |
| A1 | Bun `node:http2` over loopback TCP to the companion | `connect` answers under Bun and under Node |
| A2 | Unix socket transport under Node | Default `auto` uses UDS and works |
| A3 | `landscape-left` and `landscape-right` | Same physical pose as the `xctest` backend |

### Phase B. Speed: old path against new path

These numbers answer "how much faster". See [GAP_ANALYSIS.md section 3](./GAP_ANALYSIS.md#3-comparison) for the estimates they confirm or reject.

| ID | Measure | Compare | Target |
| --- | --- | --- | --- |
| B1 | Screenshot latency | `idb` against `xctest` (simctl) | `idb` median lower |
| B2 | Tap dispatch latency and touch-to-pixel latency | `idb` against `xctest` | touch-to-pixel median under 150 ms |
| B3 | Swipe, pinch, home, rotate latency | `idb` against `xctest` | `idb` lower |
| B4 | Live stream: first frame, frame rate while scrolling, CPU after stop | — | under 2 s, 45 to 60 fps, idle CPU after 10 s |
| B5 | A full agent task (open, snapshot, click, fill, findText, swipe, screenshot), 20 runs each | `idb` against `xctest` | Record total time and the time of each step |
| B6 | Steps that failed because the screen was still changing after a HID action | from B5 | Record the count. This checks the "HID does not wait for idle" risk |

### Phase C. Minimize-XCTest hypotheses (decide the new direction)

These decide [GAP_DEEP_DIVE.md section 9](./GAP_DEEP_DIVE.md#9-owner-direction-minimize-xctest-2026-12-11). H1 is the most important.

| ID | Hypothesis | How to test | Decides |
| --- | --- | --- | --- |
| H1 | The XCTest runner causes the reported Simulator freezes | Run a long agent session (30 min) with `xctest`, then with `idb` and no runner process. Record main-thread hangs (Instruments "Hangs", or the Simulator's responsiveness to manual input), Simulator CPU, and `xcodebuild` CPU | The whole direction |
| H2 | HID taps and `HIDText` work with no runner process running | Kill the runner. Tap and type through the companion | Lazy runner start |
| H3 | The companion `accessibility_info` (`NESTED`, `AX_CORESIMULATOR` and `AXBRIDGE`) returns a tree that can map to our snapshot facts | Capture the same screen with the bridge and the companion. Compare roles, labels, values, frames, and the focused element | Companion AX as the snapshot alternate |
| H4 | The companion AX can read a system alert and a system sheet, which the bridge refuses | Trigger a permission alert. Read it through the companion | Alerts with no XCTest |
| H5 | The companion AX can see the software keyboard | Focus a field. Read the tree | `keyboardStatus` with no XCTest |
| H6 | Bridge `describe` reports the focused text field correctly | Focus, then unfocus, a field | Native `type` focus check |
| H7 | A HID swipe that starts at x = 0 triggers the iOS back gesture | Swipe from the left edge on a navigation stack | Native `back` and edge swipes |
| H8 | A raw HID key sequence `DOWN 0xE3`, `DOWN a`, `UP a`, `UP 0xE3` selects all text, and the same with `v` pastes | Send it through the companion `hid` stream | Native `fill` and Unicode paste |
| H9 | `xcrun simctl pbcopy <udid>` sets the Simulator clipboard on the current Xcode | Copy, then paste with H8 | Native CJK and emoji `type` |
| H10 | In a session with no XCTest key records, HID Command-A keeps working in apps launched later (the ADR 0011 rejection does not apply) | Boot clean, never start the runner, launch two apps, run H8 in each | Native `fill` (needs a fork ADR) |

### Phase C2. Host-side CoreSimulator AX read (H11)

**Hypothesis H11.** The companion `accessibility_info` read on the host (`AX_CORESIMULATOR`) can be the single snapshot alternate in place of XCTest.

**Background.** Upstream chose the guest AX bridge in issue #2192 (PRs #2209 and #2237). Upstream rejected the public macOS AX read, because a list took 1.3 to 2.5 s and the tree was flat (depth 1 against 4 for XCTest). The private host-side CoreSimulator read never ran in that spike: it got no `--private-tool` and produced 0 cells. PR #2209 calls this "missing test setup, not bridge viability". So the host read was skipped, not rejected because of a measurement. Evidence: [docs/evidence/ios-simulator-ax-bridge-2026-09-02-corrected.md](../../evidence/ios-simulator-ax-bridge-2026-09-02-corrected.md). The Claude Desktop facts about its `coresimulator` transport come from a static reverse-engineering report, not from measurements.

Compare three routes on the same screen: (a) companion `accessibility_info` with `AX_CORESIMULATOR`, `NESTED` format; (b) companion `accessibility_info` with `AXBRIDGE`, `NESTED` format; (c) our guest bridge `describe`; (d) the XCTest runner snapshot as the baseline.

Use the six screens of the #2192 corpus: quiet, list, nested-scroll, alert, system-surface, xctest-stress.

| ID | Measure | Detail |
| --- | --- | --- |
| H11.1 | Speed | Warm p50 and p95, p95 after an app relaunch, and the first read with a cold companion. For each route and each screen |
| H11.2 | Fidelity | Depth, node count, roles, labels, values, identifiers, frames, traits, and the focused element, against the bridge tree on the same screen. State if a mapper to our snapshot facts (`snapshot-source/tree.ts`) is possible with no invented data |
| H11.3 | Coverage of what the bridge refuses | System alerts, the software keyboard, `SafariViewService` sheets, iPad windowed apps, WebKit and remote content |
| H11.4 | Main-thread load | During repeated reads, measure the app's main-thread busy time and the input latency (for example, a HID tap at the same time) for each route. This tells if the host read removes the "Simulator becomes unresponsive" problem, or only the XCTest overhead. Read together with H1 |
| H11.5 | Concurrency | Host reads and guest bridge reads at the same time, and with HID input. Pass: no crash and no wrong tree |

**Report.** Put the results in `MAC_RESULTS.md`. End the H11 section with a clear **GO** or **NO-GO** for "companion `AX_CORESIMULATOR` as the single snapshot alternate in place of XCTest", with the reason.

### Phase D. Text entry correctness

From [GAP_DEEP_DIVE.md section 7](./GAP_DEEP_DIVE.md#7-consolidated-mac-verification-list), tests 1 to 10. The AX value-set tests (1 to 3) are for the record only: ADR 0011 rejects AX value set. Focus on tests 4 to 10 and on these:

| ID | Check |
| --- | --- |
| D1 | Native `type` into a React Native `TextInput`: `onChangeText` runs and the JS value matches the screen |
| D2 | Native `fill` (H8 path) into a field with a formatter or max length: the app formats or refuses as with a real keyboard |
| D3 | Autocorrect and predictive text: the final value equals the input |
| D4 | A secure field: the route stays on the runner, or returns a typed refusal in `idb` strict mode |
| D5 | The implemented native `type` route (branch, 2026-12-11): with one focused ASCII field, no runner process starts and the text lands. Measure warm p50 and p95 against the runner path. |
| D6 | Read-back behavior: autocorrect that changes the text, a max length that refuses it, and a field that loses focus fail with `idb_text_entry_unverified` and `dispatched: 'unknown'`. Confirm the text is not typed twice and no runner fallback runs. |
| D7 | Non-ASCII, emoji, newline, and `delay-ms` entries stay on the runner and produce exactly one copy of the text. |
| D8 | The 3 s HID budget: a tap under a loaded host still succeeds. Record p99, and confirm that a hung companion returns in about 3 s rather than 15 s. |

### Phase E. Gestures, refs, processes, warm-up

Run [GAP_DEEP_DIVE.md section 7](./GAP_DEEP_DIVE.md#7-consolidated-mac-verification-list), tests 11 to 32.

Add these:

| ID | Check |
| --- | --- |
| E1 | The AX bridge restart cost after 60 s idle (sizes G1) |
| E2 | Resident memory of the companion, the bridge, and the runner on one idle Simulator |
| E3 | Tap reliability on the newest Xcode with the companion's Indigo HID (G8): 100 taps, count misses |
| E4 | Runner demand: `open` with a plan of `snapshot`, `tap`, and `type` must report `runnerDemand: 'none'` and start no `xcodebuild`. The same plan with `AGENT_DEVICE_IOS_SIMULATOR_BACKEND=xctest`, or with no companion, must report `required` and prepare the runner. |

### Phase F. User-installed companion and setup check

| ID | Check |
| --- | --- |
| F1 | Homebrew 1.1.8 under Node (UDS): the fast path works |
| F2 | Homebrew 1.1.8 accepts `--grpc-domain-sock` |
| F3 | Homebrew 1.1.8 under Bun (TCP): the start is rejected for the `::` bind, and the fallback is clean |
| F4 | Homebrew 1.1.8: `pinch` and `shake` refuse with `INVALID_ARGUMENT` and fall back |
| F5 | Homebrew 1.1.8: screenshot, tap, swipe, and stream message shapes match the current `idb.proto` |
| F6 | `idb_companion --version` output for both builds (input for [SHOPEENATOR_INTEGRATION.md 2.E](./SHOPEENATOR_INTEGRATION.md#2e-companion-compatibility-check-during-first-setup)) |

## 5. Assumptions to confirm or reject

These statements are in the docs today but nobody has verified them. Mark each one.

| # | Assumption | Source |
| --- | --- | --- |
| 1 | Screenshot through the companion takes about 50 to 150 ms | GAP_ANALYSIS section 3 |
| 2 | A companion tap dispatch takes about 20 to 60 ms plus the 50 ms hold | GAP_ANALYSIS section 3 |
| 3 | Screenshots, taps, and `click @ref` are about as fast as Claude Desktop | GAP_ANALYSIS section 3 |
| 4 | A text entry through the runner costs a few hundred ms more than a native path | GAP_ANALYSIS section 3 |
| 5 | Fewer than 5% of supported actions fall back with the bundled build | conversation estimate, PR #1 discussion |
| 6 | The bridge and the runner can read AX at the same time without a stall | GAP_DEEP_DIVE section 3.4 |
| 7 | The companion HID and the runner HID do not conflict | GAP_DEEP_DIVE section 3.4 |
| 8 | A 600 s bridge idle limit is a good value | GAP_DEEP_DIVE section 5 |

## 6. Report

1. Fill the MESSAGE_BOARD checklist as you go.
2. At the end, write `docs/projects/ios-simulator-idb/MAC_RESULTS.md` with one table for each phase (ID, result, numbers, evidence, environment) and a short summary in Simplified Technical English.
3. Update [PRD.md section 0](./PRD.md#0-current-status): change "macOS host verification" from "Not started" to the real state.
4. In the summary, say clearly which of these decisions the results support:
   - Keep the minimize-XCTest direction (H1).
   - Use the companion `AX_CORESIMULATOR` read as the snapshot alternate (H3, H4, H11): give GO or NO-GO.
   - Build native `fill` (H8, H10).
   - Raise the bridge idle limit (E1).
5. Commit and push to `origin` only.
