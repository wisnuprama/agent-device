# Mac Results: First Run of the Mac Follow-Up

**Status:** Partial. Done: Phase A (partly), B1 to B3, B5/B6, D8, E4, Shopee runs, Claude Desktop comparison, H2, H3, H5 to H7, H11. Blocked: D5 to D7 (companion has no `hidText`). Not run: H1, H4, H8 to H10, H11.4, and the rest of D, E, F.
**Date:** 2026-12-11
**Branch:** `perf/ios-simulator-control` at `31b4309d2` (no code changed)
**Plan:** [MAC_FOLLOWUP.md](./MAC_FOLLOWUP.md)

## Summary

- **Reading the screen: our AX bridge is the best tool.** It reads Shopee in about 100 ms with the identifiers an agent needs. The companion host read (`AX_CORESIMULATOR`) is faster but flat and misses half the identifiers (H11: NO-GO). The companion `AXBRIDGE` read has the same data but is slower. Claude Desktop has no UI tree.
- **The bridge is not the problem; the breaker is.** One bridge error sends every later snapshot of that app process to the XCTest runner. Shopeenator logs show this 94 times. On Shopee the runner is slow (6 to 12 s) and times out.
- **Acting on the screen: the companion (HID) beats XCTest.** On Shopee a tap is 242 ms against 694 ms, with 0 against 11 timeouts in 20 runs. A screenshot is 295 ms against 676 ms.
- **Claude Desktop is ahead on text entry, swipe and back.** It types by HID (144 ms for 4 letters, against 1.4 to 2.1 s through our runner) and treats an edge swipe as the iOS back gesture. Our companion has no `hidText`, and a plain HID edge swipe does not go back (H7).
- **No tool finished the full Shopee task.** `back` and `snapshot` after a breaker trip still need the runner, and the runner times out on Shopee.
- **Shopeenator today (agent-device 0.21.46) already uses the bridge** for snapshots. It still uses XCTest or `simctl` for every action.

### Best method at a glance

| Best method | Scenarios |
| --- | --- |
| Claude native helper | screenshot, home, swipe, type text, back |
| Claude native helper or idb_companion (tie) | tap |
| Simulator AX bridge | reading the UI tree, provided the breaker is fixed |
| XCTest runner | `fill` only, because nothing else can clear and replace a value today |
| idb_companion | first action after `open`, with no runner start |
| idb_companion + Simulator AX bridge | concurrent reads and taps |
| None yet | the full Shopee task |

### Best method per scenario

The columns are the four methods that can serve an action, not the products. **Claude native helper** is Claude Desktop's persistent `claude-ios-sim` process (HID input, screen capture; per the reverse-engineering notes it also reads AX through the simulator, but it exposes no UI tree tool). **idb_companion** is the companion on this fork branch. **XCTest runner** is the agent-device runner (`xcodebuild`), plus `simctl` for screenshots. **Simulator AX bridge** is agent-device's host AX bridge.

Times are medians. agent-device times are whole CLI calls and include about 100 to 150 ms of Node start; Claude Desktop times do not. "n/a" means the method does not serve that action.

| Scenario | Claude native helper | idb_companion | XCTest runner | Simulator AX bridge | Best method | Why |
| --- | --- | --- | --- | --- | --- | --- |
| Screenshot | 145 ms | 209 ms (Settings), 295 ms (Shopee) | 617 ms, 676 ms (`simctl`) | n/a | **Claude native helper**, idb_companion close | idb_companion is about 90 to 150 ms with the CLI start removed. XCTest and `simctl` are 3 to 4 times slower |
| Tap | 253 ms (100 ms hold) | 254 ms; **242 ms on Shopee, 0 failures** | 325 ms; **694 ms on Shopee, timeouts** | n/a | **Claude native helper or idb_companion** (tie) | Both send HID. XCTest waits for the app's main thread |
| Home button | 203 ms | 249 ms | 602 ms | n/a | **Claude native helper**, idb_companion close | Both send HID |
| Swipe or scroll | 447 ms | 790 ms (Settings), 1298 ms (Shopee) | 795 ms, 1411 ms | n/a | **Claude native helper** | Our gesture time and post-gesture wait dominate. Default durations not compared |
| Type text | **144 ms** (HID keys) | blocked: companion 1.7.8 has no `hidText` | about 1.4 s | n/a | **Claude native helper** | idb_companion can match it only with a `hidText` build |
| Fill (replace a value) | n/a (no clear or fill) | n/a | about 2.1 s | n/a | **XCTest runner** (only option today) | Native fill needs HID key combos (H8, not run) |
| Back navigation | edge swipe as a gesture (not timed) | plain HID edge swipe does not go back (H7, 0 of 11) | times out on Shopee | n/a | **Claude native helper** | Its edge gesture is not a plain HID swipe. We need the same method |
| Read the UI tree | not exposed | `AXBRIDGE` about 125 ms (595 raw nodes); `AX_CORESIMULATOR` about 70 ms, flat, 49 to 76 % of our ids | 6 to 12 s on Shopee, times out | **101 ms**, 121 nodes, all ids (Opus check: 97 ms) | **Simulator AX bridge** | Keep it on: fix the single-failure breaker |
| Open an app | fails for system apps (tries to install) | n/a | runner prepared on `open` | n/a | `simctl` launch (agent-device `open`, 1.8 s) | Claude `launch` installs the bundle |
| Full task on a heavy app (Shopee) | not tested | taps pass; task fails on `back` and `snapshot` (runner) | 0 of 20; fails on taps and `back` | reads pass until the breaker trips | **none yet** | Target: Claude native helper method for input and `back`, AX bridge for reads, no runner |
| Concurrent reads and taps | not tested | 60 calls with the AX bridge, 0 errors (H11.5) | not tested | same run | **idb_companion + Simulator AX bridge** | No conflict seen |
| First action after `open` | not measured | no runner start for a taps-only plan (E4) | runner prepared (cold start up to 17.6 s) | n/a | **idb_companion** | Removes the runner start |

**Direction this table points to:** follow the Claude method for input (one persistent native helper: HID taps, keys, gestures, edge `back`, screen capture), keep the Simulator AX bridge for reads, and use the XCTest runner only for what has no native route yet (`fill`, alerts).

## 1. Environment (rule 5)

| Item | Value |
| --- | --- |
| Mac | arm64, macOS 27.2.1 (build 26B131) |
| Xcode | 27.2 (27B52), used through `DEVELOPER_DIR` (`xcode-select` points to Command Line Tools) |
| Simulator runtime | iOS 18.6 (22G86) |
| Device | iPhone 15 Pro (Settings runs, H section); iPhone 16 Pro (Shopee runs, section 3d) |
| App under test | Apple Settings (`com.apple.Preferences`); Shopee ID enterprise build (`com.beeasy.shopee.id.enterprise`, logged in) |
| Companion | Homebrew `facebook/fb/idb-companion` **1.7.8**, `--version` build date `Nov 1 2026 15:33:23`. The "bundled" build was staged from this install with `scripts/bundle-idb-companion.sh --sign -` (ad-hoc signature) |
| Node / Bun | Node 24.23.0, Bun 1.4.4 |
| pnpm | 11.17.0 (through `npx`; the default shim is pnpm 8 and cannot read the lockfile) |

**Host load.** The Mac was also running the installed Shopeenator app, with two agent-device 0.21.46 daemons and one XCTest runner on a different simulator (iPhone 16 Pro). The test simulator was kept separate and the other one was not touched. Absolute numbers may include some background load.

**Method.** `scratchpad/bench.py` stops and restarts a private daemon with the backend set in its environment, opens Settings, runs two warm-up calls, and times 10 CLI calls. Times are wall-clock for the whole CLI call, so each one includes about 100 to 150 ms of Node start. The offset is the same for both backends, so the difference is valid but the absolute values are high.

## 2. Findings that change the plan

1. **The Homebrew companion is 1.7.8, not 1.1.8.** The docs, the error hint, and phase F all assume 1.1.8. The tests that depend on old behavior (F2 to F5) must be redone against 1.7.8.
2. **Companion 1.7.8 still ignores `--grpc-bind-address` and binds every interface.** The start log says `Swift server started on [ipv6]:::60913`. The safety check in agent-device correctly rejects it. This is the same trap that the code assumes only for 1.1.8, so a newer Homebrew build does not fix it, and the "bundled build honors it" assumption is not met by this binary.
3. **Bun works with the fast path when the transport is forced to `uds`.** With `AGENT_DEVICE_IDB_TRANSPORT=uds` under Bun 1.4.4, the daemon uses the companion for taps (about 250 ms) and screenshots (about 210 ms). With the default transport under Bun, the TCP path is rejected (finding 2). So A1 "Bun `node:http2` works" is true over a Unix socket. **Shopeenator can set `AGENT_DEVICE_IDB_TRANSPORT=uds` and get the fast path with no code change.** The default `auto` under Bun should probably choose `uds` too (code change, not made).
4. **Explicit `idb` mode does not fall back when the companion cannot start.** Under Bun with the default transport, `AGENT_DEVICE_IOS_SIMULATOR_BACKEND=idb` made `press` and `screenshot` fail with `idb_companion_start_failed` and `dispatched: "no"`. `auto` fell back to XCTest cleanly with correct results. The PRD says `idb` has "semantic XCTest fallback", so this needs a decision: strict by design, or a gap.
5. **Daemon environment is not inherited from the CLI.** `AGENT_DEVICE_IOS_SIMULATOR_BACKEND` and `AGENT_DEVICE_IDB_COMPANION_BIN` set in the shell that runs the CLI did not reach the auto-started daemon. The daemon used the Homebrew companion from `PATH` and the default backend. The variables only work when the daemon itself is started with them. Shopeenator must set them when it starts its daemon. Worth a line in `SHOPEENATOR_INTEGRATION.md`.
6. **A swipe is no faster on `idb`.** Both backends took about 790 to 800 ms, with or without `--no-post-gesture-stabilization`. The gesture duration appears to dominate, so this is not a speed gain. Needs a route check (see 4.2).
7. **This companion build cannot do native text entry, so D5 to D7 are blocked.** The companion `connect` capability `hidText` (field 13) is missing from `idb_companion` 1.7.8: the binary has no `hid_text` or `screenshot_app_context` string, while it has older ones such as `install_connect_to`. `type` on a focused Settings search field (the snapshot showed `[focused] [editable]`) used the runner in 4 of 4 runs (`textEntryRoute: synthesized-first-responder`, about 1.4 s). The native route needs a companion with the fork's `hidText` capability (see `FORK_PATCH_PLAN.md`). Tap, screenshot, home and orientation do not need it.
8. **Runner demand holds for the plan the docs name, but a selector press or a `type` still starts the runner.** See E4.

## 3. Results

Status key: PASS, FAIL, BLOCKED, NOT RUN, INCONCLUSIVE.

### Phase A. Bring-up

| ID | Result | Evidence |
| --- | --- | --- |
| Step 1 stage companion | PASS | Script staged and ad-hoc signed; `codesign --verify --deep --strict` passed; `idb_companion --version` ran from the staged directory. **Not tested:** a real signing identity, entitlements, notarization |
| Step 3 discovery | PASS (with caveat) | With `AGENT_DEVICE_IDB_COMPANION_BIN` in the daemon environment, the staged binary was used. Without it, the Homebrew binary from `PATH` was used (finding 5) |
| Step 4 endpoint private | PASS under UDS, FAIL under TCP | UDS: no TCP listener (`lsof -iTCP` empty), socket in a private temp dir. TCP: companion bound `:::port`, agent-device refused it |
| A1 Bun `node:http2` | PASS over UDS; FAIL over TCP (finding 2) | Bun 1.4.4, 5 taps and 3 screenshots succeeded over UDS |
| A2 UDS under Node | PASS | Default `auto` under Node started the companion with `--grpc-domain-sock` and all actions worked |
| A3 landscape parity | INCONCLUSIVE | Settings on an iPhone stays portrait on both backends (all screenshots 393x852, `displayRotation: portrait`). Both backends answered the same. Needs an app that rotates |
| Steps 2, 5 (partly), 7 (partly), 8 to 15 | NOT RUN | No app bundle build, no stream, no recording, no lease test, no device-set test, no clean-Mac install |

### Phase B. Speed (10 runs, median and worst, whole CLI call in ms)

| ID | Action | `idb` median / worst | `xctest` median / worst | Change |
| --- | --- | --- | --- | --- |
| B1 | `screenshot` | **209** / 233 | 617 / 672 | 66% lower (about 408 ms) |
| B2 | `press` (tap) | **254** / 273 | 325 / 341 | 22% lower (about 71 ms) |
| B3 | `home` | **249** / 263 | 602 / 630 | 59% lower (about 353 ms) |
| B3 | `swipe 200 600 200 400` | 790 / 813 | 795 / 824 | none |
| B3 | `swipe` with `--no-post-gesture-stabilization` | 804 / 841 | 794 / 821 | none |
| B3 | `pinch`, `orientation` | NOT RUN | NOT RUN | `orientation` ran but was not measured (A3) |
| B3 | `scroll up` (in B5, step 6) | 584 | 587 | none (gesture time dominates) |
| B2 | touch-to-pixel (target under 150 ms) | NOT RUN | NOT RUN | CLI wall time is not touch-to-pixel; needs a video or a frame probe |
| B4 | live stream | NOT RUN | NOT RUN | The HTTP route is deferred; the client API needs a driver script |
| B5 | full task in one `batch`: `open --relaunch`, `press` by selector, `fill`, `snapshot`, `press` by coordinates, `scroll`, `screenshot` (20 runs after 1 warm-up) | **5437** (min 5319, max 6289) | 5976 (min 5848, max 6133) | 9% lower (about 540 ms) |
| B5 | per step median (ms), `idb` / `xctest` | open 1798 / 1792; press (selector) 296 / 338; fill 2107 / 2070; snapshot 66 / 67; press (xy) 144 / 276; scroll 584 / 587; screenshot 130 / 533 | | the gain is in the xy tap and the screenshot only |
| B6 | steps that failed because the screen was still changing | `idb`: 0 of 20 runs failed | `xctest`: 1 of 20 failed (`fill`: "no text input found at the provided coordinates to clear") | no `idb`-specific idle failure seen in this task. Only one screen was used |

Read against the estimates in `GAP_ANALYSIS.md`: screenshot (assumption 1, "50 to 150 ms") measures about 209 ms wall, which includes about 100 to 150 ms of CLI start, so the companion part is plausibly in range but not proven. A tap (assumption 2, "20 to 60 ms plus 50 ms hold") is consistent. Assumption 3 ("about as fast as Claude Desktop") is not tested because there is no Claude Desktop number on this Mac.

Under Bun with the default TCP transport, `auto` fell back to XCTest: tap about 320 ms, screenshot about 600 to 800 ms. Over UDS under Bun: tap about 250 ms, screenshot about 210 ms.

### Phases C to F

| Phase | Result |
| --- | --- |
| C (H1 to H10), C2 (H11) | Partly run. See section 3e |
| D5 native `type` | BLOCKED. This companion has no `hidText` (finding 7). `type` ran on the runner every time |
| D6 read-back, D7 non-ASCII | BLOCKED / NOT RUN. The native route is never taken, so the read-back path cannot be exercised |
| D8 3 s HID budget | PASS. With the companion stopped (`SIGSTOP`), 3 taps failed in 3.11 to 3.16 s with `COMMAND_FAILED` / `idb_request_timeout`, not 15 s. After `SIGCONT` the next taps worked (649 ms, then 311 ms). The failure is not retried and `auto` mode does not fall back. p99 under a loaded host: NOT RUN |
| D1 to D4 | NOT RUN. Need a Shopee debug build (RN `TextInput`, formatter field, secure field) |
| E4 runner demand | PASS for the plan the docs name, with limits. A `batch` of `open` (no snapshot), `snapshot`, `press <x> <y>` reports `runnerDemand: none` on `idb` and starts **no** `xcodebuild` (batch 2.6 s). The same plan on `xctest` reports `required` and starts one (3.5 s). **Limits:** the same plan with `press` by selector (`role=search`) starts a runner while `open` still reports `none`, and so does `type` (finding 7). Only `open` reports the demand, so it reads as wrong when a later step prepares the runner |
| E1 to E3, tests 11 to 32 | NOT RUN |
| F | PARTLY ANSWERED by finding 1 to 3: F2 (domain socket accepted) PASS on 1.7.8, F3 (`::` bind rejected, clean fallback in `auto`) confirmed on 1.7.8, F6 version output recorded in section 1. F1, F4, F5 NOT RUN, and all of F must be repeated if a 1.1.8 build can be found |

## 3b. Claude Desktop comparison

Source: `agent-device-mac-bench/CLAUDE_DESKTOP_RESULTS.md` (a separate agent run on the same Mac, Claude Desktop 19.9903.0, iPhone 15 Pro, iOS 18.6, Settings). It was measured with timestamps around each tool call, so its numbers do **not** include a CLI start. Ours do (about 100 to 150 ms). Both runs shared the Mac with Shopeenator and with each other, and its B5 has 4 runs and no `open` or UI-tree step. Read the table as indicative.

| Action | Claude Desktop (ms) | agent-device `idb` (ms, CLI wall) | agent-device `xctest` | Read | Best method |
| --- | --- | --- | --- | --- | --- |
| screenshot, standalone | 145 | 209 | 617 | Not comparable until the CLI start is removed (about 90 ms left) | Claude native helper, idb_companion close |
| tap (includes its 100 ms hold) | 253 | 254 | 325 | Same on the face; with the offset removed `idb` may be faster. The hold times differ | Claude native helper or idb_companion (tie) |
| home | 203 | 249 | 602 | As above | Claude native helper, idb_companion close |
| swipe | 447 | 790 | 795 | Real gap or a different default gesture time. Not checked | Claude native helper |
| text "wifi" | **144** | 2107 (`fill`, runner) | 2070 | **Real gap.** They send HID key events; our companion has no `hidText` | Claude native helper |
| screenshot after an input | 671 (waits for the screen to settle) | 130 (no wait) | 533 | Not the same operation | not comparable |
| UI tree | none | 66 | 67 | We have it, they do not | Simulator AX bridge |
| `fill`, open a system app | none, fails | 2107, 1798 | | We have it, they do not | XCTest runner (`fill`), `simctl` (open) |

What their helper is: one persistent native process, `claude-ios-sim` (about 85 MB, started on first `attach`), for HID input, screen share and H.264. Their log calls the touch path "idb", but there is no `idb_companion` process, so the code is linked in. There is no XCTest runner and no `simctl` per input call.

Two items need a retest:
- **Wrong-device screenshot.** Their agent got 12 screenshots in a row from the iPhone 16 Pro while it asked for the 15 Pro. This Mac had another tool (this run) driving the 16 Pro at the time. Not reproduced in the next 25 calls.
- **Hold and gesture defaults.** Compare tap hold and swipe duration before calling a speed gap real.

The gap that is clearly real: native text entry (needs a companion with `hidText`), and a runner-free path for every step.

## 3c. Why a session still uses XCTest

Question: agent-device has a native helper (`idb_companion`) like Claude Desktop's `claude-ios-sim`, so why does a session still reach XCTest? Some of these are fallbacks and some are by design. "Verified" means seen in the runs above. "Inferred" means read from the code or docs, not traced per step.

| # | Reason | Kind | Evidence |
| --- | --- | --- | --- |
| 1 | **Bun with the default transport.** Companion 1.7.8 binds `:::port` on every interface and agent-device refuses it. In `auto` mode all actions went back to XCTest (tap about 320 ms, screenshot about 600 to 800 ms). `AGENT_DEVICE_IDB_TRANSPORT=uds` fixed it. Shopeenator runs under Bun, so this is the likely main cause for its users. Whether Shopeenator's daemon runs Bun with `auto` is inferred from its process list, not read from its code | Real fallback | Verified (finding 2, finding 3) |
| 2 | **Text entry.** This companion has no `hidText`, so `type` always uses the runner (about 1.4 s). Claude Desktop sends HID key events (144 ms for 4 characters) | Missing capability | Verified (finding 7) |
| 3 | **The runner resolves what is not HID.** `fill` and press by selector use the runner to find or clear the target. They cost the same on both backends (`fill` about 2.1 s on both). Focus, alerts and keyboard state are likely the same | By design | Verified for `fill` and selector press; inferred for focus, alerts, keyboard |
| 4 | **`open` prepares a runner when no plan is known.** A plain CLI `open` has no plan, so it starts `xcodebuild`. Only `batch` passes a plan, and only a taps-only plan skipped it (E4) | By design | Verified |
| 5 | **A cold first snapshot used the runner.** One first snapshot took 17.7 s (`apple-runner`), while later ones used the AX bridge (about 66 ms) | Cold start | Verified once |

On Shopee the runner is also the part that breaks: tap through XCTest took 694 ms vs 242 ms, and runner steps failed with "main thread execution timed out" and `RUNNER_BUSY` (see the Shopee section).

Not known yet: which backend served each individual step. The CLI result does not say, so reasons 3 and 4 are partly inferred. Adding a route field to every result, or reading it from the daemon request records, would settle it.

## 3d. Shopee app (real app) and the backend trace

**Setup.** `com.beeasy.shopee.id.enterprise`, logged in, iPhone 16 Pro, iOS 18.6. The device was held by a live Shopeenator session ("Shopeenator Showcase"). With Wisnu's OK I closed only that session through Shopeenator's own vendored CLI (0.21.46) and left its daemon running. Only safe actions were used: tab taps, opening search, scroll, screenshot. Same method as section 1 (private daemon, own backend env, whole CLI wall time).

**Primitives (10 runs, median / worst, ms)**

| Action | `idb` | `xctest` |
| --- | --- | --- |
| screenshot | 295 / 438 | 676 / 708 |
| tap, Beranda tab at (33, 815) | **242** / 250 | **694** / 747 |
| swipe (200,600) to (200,400) | 1298 / 1489 | 1411 / 1534 |
| `snapshot -i` | 245 / 271 | 233 / 265 |

On Settings a tap was 254 vs 325 ms. On Shopee it is 242 vs 694 ms: the runner waits for the busy app, `idb` does not. Swipe is slow on both here because the post-gesture wait dominates.

**Navigation task** (one `batch`: `open --relaunch`, tap Deals tab, tap Beranda tab, tap search bar, wait 1.5 s, `snapshot -i`, `back`, `scroll down`, `screenshot`; taps by coordinate with `--settle`). `idb`: **0 of 20 runs completed.** Steps 1 to 5 passed in every run. The failures were all on runner steps:

| Failure | Runs |
| --- | --- |
| step 7 `back`: "main thread execution timed out" | 12 |
| step 7 `back`: "The back swipe changed nothing." | 4 |
| step 6 `snapshot`: runner still finishing a previous command (`RUNNER_BUSY`) | 4 |

`xctest` on the same task: **0 of 20 runs completed.** Here the taps themselves go through the runner and fail earlier:

| Failure | Runs |
| --- | --- |
| step 4 `press` (Beranda tab): "main thread execution timed out" | 9 |
| step 7 `back`: "main thread execution timed out" | 7 |
| step 3 `press` (Deals tab): "main thread execution timed out" | 2 |
| step 3 `press`: runner still finishing a previous command | 1 |
| daemon request deadline exceeded | 1 |

Read together: on `xctest` 12 of 20 runs failed on a tap; on `idb` 0 taps failed. Both backends fail on the runner-only steps (`back`, `snapshot`). The task cannot finish on Shopee with either backend until `back` and `snapshot` leave the runner.

**Backend trace for the `idb` run.** The CLI result does not name the backend, so this is rebuilt from three sources: the runner log (`sessions/<s>/runner.log`, one XCUITest action per line), the daemon request records (only failed requests keep their detail, so counts are lower bounds), and the companion process. It is evidence by presence or absence, not a per-call field.

| Step | Served by | Evidence |
| --- | --- | --- |
| `open --relaunch` | Runner prepared on every run | 23 `Start Test` entries in `runner.log` for about 22 sessions. A batch with `snapshot` and `back` after it needs the runner |
| tap by coordinate, three times | Companion (HID) | No runner `Tap` or `Synthesize` lines for these steps in `runner.log`; the tap times match `idb` (about 240 ms) |
| `wait` | Daemon | no device call |
| `snapshot -i` | **Runner, not the bridge** | `ios_snapshot_route_fallback` with reason `circuit-disabled` logged 4 times for this app (also at `generation ... UIKitApplication:com.beeasy.shopee.id.enterprise`), then runner `snapshot` commands (32 `ios_runner_command_send`) |
| `back` | **Runner always** | 21 `backInApp` sends; `runner.log` shows `Find the Button` lookups. No companion route exists for `back` |
| `scroll`, `screenshot` | not reached | every run stopped earlier |

What this shows: on Shopee the companion carries taps well, but two steps an agent needs (`snapshot`, `back`) end up on the XCTest runner, and that runner is what times out. The AX bridge snapshot route is disabled by a circuit breaker for this app (`circuit-disabled`).

**Why the breaker opens** (code read by a separate agent; detail in `agent-device-mac-bench/CIRCUIT_DISABLED_FINDINGS.md`):
- VERIFIED: **one** bridge failure that is not scoped to a single capture disables the bridge for a key of device + bundle + app process generation. There is no failure count, no cooldown, no half-open probe, and no state on disk. Only a daemon restart or a new app process (a new generation) clears it.
- VERIFIED: earlier Shopee bridge reads worked (18 to 833 ms, 129 levels requested, 65 accepted, not truncated). After a daemon restart the breaker opened again at 03:54 for a new generation, after successful bridge reads.
- INFERRED: the exact error that opened it is not in the request records (only failed requests keep detail), so its name is not known.
- The breaker is generic, not Shopee code. Shopee makes it costly: once it opens, every snapshot goes to a runner that is slow (6 to 12 s, first start 17.6 s) or busy on this app.

Read: a single transient bridge error moves the whole app session to the runner until the app or the daemon restarts. That is a likely cause of "snapshots get slow and stay slow" on heavy apps.

## 3e. Phase C and C2: hypotheses (H section)

**Setup.** iPhone 15 Pro, iOS 18.6, Shopee ID enterprise home screen, same device as the Opus Shopeenator check. The companion was driven with Meta's Python client `fb-idb` 1.7.7 (scratch virtualenv) over a Unix socket. Its `ui describe-all --api` selects the route. Companion times are whole client calls; a no-op `describe` call (client start + connect) took 117 to 125 ms, so the read itself is about the call time minus that floor. The bridge baseline is the Opus worker number (Shopeenator, agent-device 0.21.46: in-daemon p50 97 ms, 98 nodes, `snapshot -i`), confirmed here on the fork: in-daemon p50 101 ms, p95 130 ms, 121 nodes (full) and 98 (interactive), all `simulator-ax-bridge`.

**Packaging bug found.** `scripts/bundle-idb-companion.sh` did not copy `libexec/Resources/SimulatorFrameworkBridge-iOS` (and the tvOS and watchOS ones) from the Homebrew 1.7.8 layout. The bundled companion refuses the `axbridge` route: "The SimulatorFrameworkBridge guest binary was not found in the companion Resources directory". The AXBRIDGE numbers below use the Homebrew binary directly.

### H11. Companion AX read against our bridge (Shopee home, 10 runs after 2 warm-ups)

| Route | Call median / p95 (ms) | Read, floor removed (ms) | Nodes | Depth | Our ids and labels present |
| --- | --- | --- | --- | --- | --- |
| Our guest bridge (`snapshot`) | 208 CLI | **101** in-daemon | 121 (98 with `-i`) | 5 (normalized) | baseline |
| Companion `axbridge` (`AXBRIDGE`, nested) | 251 / 260 | about 125 | 595 raw (498 on a second read) | 35 | **99%** (home), **100%** (search) |
| Companion `ax-coresimulator` (host read) | 196 / 204 | about 70 | 60 | **2 (flat)** | **49%** (home), **76%** (search) |
| Companion `ax` (default) | 190 / 230 | about 65 | 60 | 2 | same as `ax-coresimulator` |

Coverage detail (H11.2, H11.3):
- The host read misses the identifiers an agent uses most: `inputSearchBar`, `buttonSearchBarImageSearch`, product card images on home; `preSearchInput`, `preSearchBackButton`, `preSearchSubmitButton` on search. It reports no keyboard and no text value.
- Companion `axbridge` has the keyboard (32 key nodes with the search field focused) and the field value. It is about 5 times larger than our tree, so it needs our pruning. It is about 25 ms slower than our bridge for the same data.
- Alerts, `SafariViewService` sheets, iPad windows, WebKit: NOT RUN.

**H11 verdict: NO-GO** for companion `AX_CORESIMULATOR` as the single snapshot alternate in place of XCTest. It is fast (about 70 ms) but flat, and it misses half the identifiers and all keyboard and value data. This agrees with the upstream #2192 result (flat, depth 1 to 2). Companion `AXBRIDGE` has the right data, but it is the same guest-bridge method as ours and slightly slower, so it adds nothing over our bridge. The real gap is not the reader; it is the breaker that sends snapshots to the runner after one bridge error (section 3d, finding in `agent-device-mac-bench/CIRCUIT_DISABLED_FINDINGS.md`).

### Other hypotheses

| ID | Result | Evidence |
| --- | --- | --- |
| H1 runner causes freezes | NOT RUN | Needs two 30 minute sessions. Indirect evidence on Shopee: runner taps time out (11 of 20 runs), HID taps do not (0 of 20) |
| H2 HID taps with no runner | PASS | E4: taps ran on `idb` with no `xcodebuild` started. HID text not testable (no `hidText`) |
| H3 companion AX maps to our facts | PASS for `axbridge`, FAIL for `ax-coresimulator` | H11 table |
| H4 companion reads system alerts | NOT RUN | |
| H5 companion sees the software keyboard | PASS for `axbridge` (32 keys), FAIL for `ax-coresimulator` (0) | Shopee search, field focused |
| H6 bridge reports the focused field | PASS | Our snapshot showed the focused `TextView` after the tap; none focused on home |
| H7 HID edge swipe triggers iOS back | **FAIL** | Companion `ui swipe` from x = 0, 1, 5 or 10 to 300+, 0.3 to 1.0 s, with and without `--delta`: 0 of 11 went back (6 on Shopee search, 5 on Settings > General). Claude Desktop's tool treats an edge swipe as an edge gesture, so its helper sends something the companion does not. Native `back` cannot use a plain HID swipe |
| H8 to H10 HID key combos, pasteboard | NOT RUN | |
| H11.4 main-thread load | NOT RUN | |
| H11.5 concurrency | PASS | 20 companion `axbridge` reads, 20 of our bridge snapshots and 20 HID taps at the same time: 0 errors, companion alive. Medians: companion read 184 ms, our snapshot 183 ms (max 591), tap 223 ms |

## 3f. Architecture: Claude native helper against our stack (input for the fork redesign)

Sources: the reverse-engineering report "How Claude Desktop Controls the iOS Simulator" (Claude Desktop 18.35363.2, static analysis, not measured), the Claude Desktop run in section 3b (19.9903.0, measured), and the H11 results in section 3e. Each claim says which source it rests on.

### The AX read is the same design

- Both run a reader **inside** the simulator that calls Apple's private XCTest accessibility API (`XCTAccessibilityFramework`, `userTestingSnapshotForElement:options:error:`). The host drives it over a socket, and the process stays alive between reads. (Report.)
- Claude ships Meta's `SimulatorFrameworkBridge-iOS`, the same guest binary that `idb_companion` ships. agent-device has its own bridge. (Report; Homebrew 1.7.8 layout.)
- Measured on the Shopee home screen (section 3e): Meta's bridge through the companion `axbridge` route took about 125 ms and returned 595 raw nodes. Our bridge took 101 ms and returned 121 normalized nodes with the same identifiers. **For reads we are equal or a little faster. The bridge does not need to be replaced.**

### Everything else is laid out differently

```
Claude Desktop                          agent-device (this fork)
--------------                          ------------------------
claude-ios-sim (one host process)       idb_companion (separate process, gRPC)
 +- CoreSimulator private framework      +- HID input (Indigo)
 +- HID: DTUHID or Indigo                +- screenshot over gRPC
 +- display: IOSurface + H.264          our AX bridge (guest process)
 +- HID text                            XCTest runner (xcodebuild)
 +- SimulatorFrameworkBridge (guest)     +- fill, back, alerts, AX fallback
     +- AX fallback: host CoreSimulator
```

| Concern | Claude native helper | agent-device fork | Source | Effect seen on this Mac |
| --- | --- | --- | --- | --- |
| AX read fails | Falls back to the host CoreSimulator read (fast, flat) | Falls back to the XCTest runner; the single-failure breaker keeps it there until the app or daemon restarts | Report; section 3d | Our fallback costs 6 to 12 s on Shopee and times out. **Largest practical gap** |
| Process ownership | One helper owns input, display and AX | Three processes; only the runner can do `fill`, `back` and alerts | Report; section 3c | Runner-only steps fail the Shopee task |
| HID transport | DTUHID (newer XPC digitizer) or legacy Indigo; its log chose `dtuhid` | Companion 1.7.8 (Indigo); no `hidText` | Report; Claude log; section 2 finding 7 | Claude types (144 ms) and does edge `back`; we cannot (D5 blocked, H7 failed). That DTUHID is the reason is **inferred** |
| Display | IOSurface framebuffer callbacks, H.264 through VideoToolbox | Screenshot over gRPC; stream API not wired to a route | Report; PRD | Claude screenshot 145 ms against our 209 ms (CLI start included) |
| Warm-up | Helper warmed before first use | Companion warmed on `open` or `keepHot`; runner prepared unless the plan says otherwise | Report; E4 | First action after `open` skips the runner only for a taps-only plan |

### What the redesign should take from this

1. **Keep our AX bridge.** Replace its fallback: a read failure must not move the app session to the runner. Retry the bridge with a count and a cooldown, or fall back to a fast read (the host CoreSimulator read is flat, so use it only for coarse checks), never straight to the runner.
2. **One owned native helper for input and display.** It owns HID taps, keys, gestures, the edge `back` gesture, and capture. That removes the runner from the hot path.
3. **Prove DTUHID first.** Check whether DTUHID gives text entry and the iOS edge-back gesture where the companion's Indigo path does not. This decides whether we patch `idb_companion` or build our own helper.
4. **Keep the XCTest runner only for what has no native route** (`fill` until HID key combos are proven, system alerts), off the hot path.

## 4. Open items and next steps

**Decisions (Wisnu, 2026-12-11):**
- **Breaker fix.** Fix the single-failure bridge breaker in our own fork, kept under the Shopeenator repo, not upstream. The fork design and architecture will be redone from these results and recommendations.
- **Companion path for actions.** Accepted: taps, screenshots and other HID actions go through the companion. Ship it with the UDS transport under Bun and the bundle-script fix (copy `SimulatorFrameworkBridge-*`).
- **Native `back` and text entry.** Noted as the main gap to Claude Desktop. Both need design work: an edge-gesture method other than a plain HID swipe (H7 failed), and a companion with `hidText`.

**Redesign (2026-12-11).** The new fork design replaces the open items below. It lives in the Shopeenator repo: `docs/projects/agent-device-fork/README.md` (branch `docs/agent-device-fork`), with the probe results in `spike-results.md` next to it. Its decisions:
- The fork moves to the Shopeenator repo as a clean patch set on the pinned upstream tag `v0.21.46`. This repository becomes an archive, used only as reference for the previous MVP and its learning points.
- Actions use the stock idb companion **1.8.0** from the GitHub release (the Homebrew tap still has 1.7.8). 1.8.0 has `hid_text`. Text with `layout=US` takes 82 to 86 ms on the server.
- Finding 7 and H7 are explained: 1.7.8 already used DTUHID. The companion `HIDSwipe` has no edge field. FBSimulatorControl 1.8.0 `edgeSwipe` went back 11 of 11 times. `back` uses the tree back button with a HID tap first, then a small edge-back helper.
- The breaker gets a failure count, a cooldown, a half-open probe and a typed failure in place of a cold runner start.
- That design answers items 1 and 2 below (stock 1.8.0 over UDS only; a `route` field on each action). For item 3, the default transport becomes `uds` in all runtimes. The strict `idb` mode stays a test override, and Shopeenator does not set it.


1. **Pick the companion build.** Decide whether to patch the companion so it honors `--grpc-bind-address`, or to rely on UDS only. The second option works today (finding 3) and needs no patch.
2. **Prove the route for every action.** Add a check that shows which backend served each action (the CLI result does not say). Without it, "no speed change" on swipe cannot be told apart from "not routed". Evidence: the companion process and socket exist, and tap and screenshot times dropped.
3. **Decide the strict `idb` behavior** (finding 4) and the default transport under Bun (finding 3).
4. **Run next:** H1 and H11 (they decide the direction). H1 needs two 30-minute sessions and the Simulator hang tooling. D5 to D7 need a companion with `hidText` first.
5. **Use a Shopee debug build** for D1 to D4. Settings has no React Native field, no formatter field, and no secure field on the first screen.
6. **Phase A steps 8 to 15** need the Shopeenator app build and a notarization-capable setup.

## 5. Setup notes for the next run

- `xcode-select -p` returns Command Line Tools. Use `export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer`, or switch with `sudo xcode-select -s`.
- `pnpm install` needs pnpm 11 and Node 24: `mise exec node@24.23.0 -- npx -y pnpm@11.17.0 install --frozen-lockfile`, then the same for `build`.
- `brew install facebook/fb/idb-companion` needs `brew trust facebook/fb` first.
- To pick a backend, start the daemon yourself with the variables set (finding 5): `AGENT_DEVICE_IOS_SIMULATOR_BACKEND=idb AGENT_DEVICE_IDB_COMPANION_BIN=<path> node dist/src/internal/daemon.js`. The CLI then adopts it.
- Do not use a simulator that the installed Shopeenator app controls.
