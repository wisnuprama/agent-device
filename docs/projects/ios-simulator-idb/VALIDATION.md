# Validation of the iOS Simulator Accelerator Work

**Date:** 2026-12-11
**Validator:** Tech Lead (DeepSeek V4.1 Flash through OpenCode)
**Branch:** `perf/ios-simulator-control` at `9c941836d` (equals `origin` and PR #1 head)
**Scope:** Independent check of the code and the documents. No new design.

## 1. Verdict

1. The code is real, it is pushed, and it has tests that pass. 12 test files and 391 tests in
   `packages/platform-apple/src/simulator-native` pass on this Linux host.
2. The documents are mostly correct. The code references that I checked are accurate. The size
   and conflict numbers are stale. They were measured at `78c194718`, before five documents and
   the Mac handoff were added.
3. The fork patch plan is sound, but it is heavier than the problem needs. Section 6 gives three
   simplifications.
4. No speed number in any document is measured. All of them are estimates. Treat them as
   estimates until a Mac run fills `MAC_RESULTS.md`.

## 2. What I checked and how

| Check | Command |
| --- | --- |
| Branch and remote state | `git status -sb`, `git rev-list --left-right --count origin/perf/ios-simulator-control...HEAD` |
| PR head | `gh pr view 1 --json headRefOid,state,mergeable` |
| Worktree dirt | `git status --porcelain` in every worktree |
| Patch size | `git diff --numstat $(git merge-base origin/main HEAD)..HEAD` |
| Upstream distance | fresh clone + `git fetch up --tags`, then `git rev-list --left-right --count v0.22.0...HEAD` |
| Merge cost | `git merge --no-commit v0.22.0` in the throwaway clone, then count conflict blocks |
| Unit tests | `node_modules/.bin/vitest run packages/platform-apple/src/simulator-native` |
| ADR citations | `node_modules/.bin/vitest run --project unit-core test/repo-guards/adr-citations.test.ts` |
| Code claims | `grep` and `sed` on the named files |

The clone and the merge test are in `/tmp/opencode/val-repo`. They are not in the repository.

## 3. Code claims that are true

| Claim in the documents | Evidence |
| --- | --- |
| The snapshot bridge answers only `describe`. | `apple/snapshot-bridge/SnapshotBridgeRequest.m:104` rejects every other verb. |
| The bridge stops after 60 s of idle time. | `apple/snapshot-bridge/SnapshotBridge.m:22` sets 60. |
| The HID call has a 15 s time limit. | `packages/platform-apple/src/simulator-native/idb-client.ts:79` sets 15,000 ms. |
| ADR 0011 rejects an accessibility press and an accessibility value write. | `docs/adr/0011-...md:448` and `:461`. |
| ADR 0011 gives a measured reason. | A React Native `Pressable` reports success without running its handler. |
| `runner-demand.ts` still sends `tapPoint`, `home`, `setOrientation` and `appSwitcher` to the runner. | `packages/platform-apple/src/runner-demand.ts:85,105,106,107`. |
| The companion already serves those operations. | `packages/platform-apple/src/simulator-native/interactor.ts:67,93,94,97`. |
| A `tap`-only plan keeps the runner. | `resolveAppleSimulatorRunnerDemand` returns `required` if any planned operation is `runner` (`runner-demand.ts:137`). |
| `fill` and `type` still use the runner. | Both are `arbitrated` and pass to `base` (`interactor.ts:81-83`). |
| A HID `typeText` exists, but no operation uses it. | `idb-client.ts:373`. The comment at `interactor.ts:79-80` gives the reason: the runner confirms focus. |
| Native gestures cover only a straight swipe and a pinch. | `interactor.ts:296-311`; every other plan returns through `planNativeGesture` as `undefined`. |
| idb has no move event. | `/tmp/real-idb.proto` `HIDEvent.HIDDirection` has `DOWN` and `UP` only. |
| A canceled request stops before any capture under `xctest`. | `screenshot.ts` `captureSimulatorScreenshotWithIdb` checks `signal.aborted` before the backend. |
| The two screen-recording edits change no behavior. | `platform-runtime-screen-recording-apple-simulator-host.ts` takes `_env` and never reads it; its own comment says so. |

## 4. Document numbers that are wrong or stale

Measured at `9c941836d`, 2026-12-11:

| Item | Document says | Measured | Cause |
| --- | --- | --- | --- |
| New files and lines | 34 files, 14,637 lines (7,016 production, 6,633 test, 988 docs) | 38 files, 16,256 lines (7,759 production, 5,890 test, 2,607 docs) | Stale. The five new documents are not counted. |
| Upstream files edited | 17 files, +389 / -46 | 17 files, +389 / -46 (15 production, +372 / -46) | Correct. |
| Fork `main` distance | 3 commits behind upstream `main` | 6 commits behind `up/main` today | Normal drift. |
| Distance to v0.22.0 | 233 commits ahead | 4 commits between our base `fb315197c` and tag `v0.22.0` | Wrong measure. 233 is the count on the release branch, which upstream squashed into one commit. |
| Conflicts on v0.22.0 | 3 files, 105 conflict lines | 3 files, 96 content lines | Stale by four commits. The files are the same. |
| Upstream ADR 0042 | 0.22.0 adds ADR 0042 | True. `docs/adr/0042-cloud-sessions-through-installed-plugins.md` exists at `v0.22.0` | Correct. |

The conflicted files on a merge into `v0.22.0` are `docs/adr/README.md` (2 lines),
`scripts/layering/platform-package-policy.test.ts` (90 lines) and
`src/platform-runtime-operation-host.ts` (4 lines). Each file has one conflict block. This is a
small conflict set, not a large one.

## 5. Trust in each document

| Document | Trust | Reason |
| --- | --- | --- |
| `PRD.md` | High | Status and acceptance criteria. Two head SHAs are stale. |
| `TECH_DESIGN.md` | High | Design and code references. I spot-checked the bridge, HID and routing claims. |
| `GAP_ANALYSIS.md` | Medium | It says that its numbers are estimates. Keep that label. |
| `GAP_DEEP_DIVE.md` | High for code facts, medium for proposals | Every code fact that I checked is true. The proposals are untested. |
| `UPSTREAM_MAINTENANCE.md` | Medium | The structure and most facts are right. Four numbers are stale (Section 4). |
| `FORK_PATCH_PLAN.md` | Medium | It is executable. Section 6 gives three changes to make it smaller. |
| `MAC_FOLLOWUP.md` | Not yet validated | It is a test plan. It becomes valid when `MAC_RESULTS.md` exists. |
| `SHOPEENATOR_INTEGRATION.md` | Medium | The Shopeenator side is unverified. No Shopeenator checkout is on this machine. |

## 6. Where the fork plan is heavier than needed

The owner asked for the least work that keeps the merge cost low. These three changes do that.

1. **Do not edit `test/repo-guards/adr-citations.test.ts`.**
   The guard reads only names that match `^\d{4}-` (`adr-citations.test.ts:67`). A file named
   `FORK-0001-...md` is simply skipped. The guard edit is one line, but it is an upstream edit
   with no behavior benefit. Keep the prefixed name and accept that this guard does not read the
   fork ADR. If a check is wanted, put a fork-owned test beside it later.
2. **The ADR can leave `docs/adr/` entirely.**
   If the fork ADR lives in `docs/projects/ios-simulator-idb/`, then `docs/adr/README.md` is not
   edited at all. That removes one of the three conflicts. The cost is that the ADR is not in the
   upstream ADR index. For an internal fork, this is reasonable. Pick this or change 1, not both.
3. **Keep the current branch and rebase it.**
   The plan starts a new branch at `v0.22.0` and rebuilds the patch in 4 commits. A plain rebase
   of the 16 commits gives the same 3 small conflicts. Rebuild only the edits that the plan
   removes (the two screen-recording no-ops and their test). A full rebuild adds risk and time
   for no merge benefit.

Keep these parts of the plan: the `FORK(idb)` markers, one `git grep` command to list the fork
surface, and the decision row for each edited file.

## 7. Not verified

Nobody can check these on this Linux host:

1. All speed numbers in `GAP_ANALYSIS.md` and `GAP_DEEP_DIVE.md`.
2. HID text entry without a runner, focus confirmation, the keyboard layout, and CJK or emoji
   through the clipboard.
3. A free-form gesture sent as timed touch-down samples.
4. The companion `AX_CORESIMULATOR` read on the host, against the bridge and XCTest (H11).
5. Main-thread load and the reported simulator freezes (H1).
6. The memory cost of the companion and the bridge, and the restart time.
7. A user-installed Homebrew companion.
8. The Shopeenator bundling path.

`MAC_FOLLOWUP.md` already lists these. Do not move a design decision from "proposed" to
"decided" before that file has results.

## 8. Recommended order when work resumes

1. **Correct `runner-demand.ts` first.** It is pure TypeScript and needs no Mac to write. The
   demand table must ask the companion before it answers `runner`. This gives the largest
   runner-free benefit: `open, snapshot, tap, snapshot` no longer starts `xcodebuild`. Add the
   condition that the native controller is available, so a Mac without a companion keeps the old
   answer.
2. **Shorten the HID time limit.** Use 2 to 3 s for a tap and a press, and keep 15 s for a long
   gesture only. The change is in `idb-client.ts:79` and its callers.
3. **Add the focus-confirmed HID text path behind a route select.** Use the bridge tree to
   confirm focus and read the value back. Keep the runner path as the fallback, as ADR 0038
   requires. No double typing: choose the route before the first key.
4. **Rebase onto `v0.22.0`.** It is 4 upstream commits and 3 small conflicts. Do it once, before
   the code work above, so the work lands on current code.
5. **Do the Mac tests.** Use `MAC_FOLLOWUP.md`. Write `MAC_RESULTS.md`. Then confirm or reject
   H1 to H11.

## 9. Stale references to fix

1. `PRD.md` and `MESSAGE_BOARD.md` name old head SHAs.
2. `UPSTREAM_MAINTENANCE.md` Section 1 numbers (Section 4 of this file).
3. `FORK_PATCH_PLAN.md` "Branch analyzed" and its conflict row.
4. `GAP_ANALYSIS.md` links to `ADR 0042`. If the ADR is renamed, update them in one pass.
