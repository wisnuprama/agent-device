# Upstream Maintenance: Keep the `idb_companion` Accelerator on a Current agent-device

**Status:** Analysis and plan. No code in this document is implemented.  
**Last Updated:** 2026-12-11  
**Branch analyzed:** `perf/ios-simulator-control` at `9b09b7c34` (fork PR #1), merge-base with `main` `fb315197c`  
**Related:** [PRD.md](./PRD.md) | [TECH_DESIGN.md](./TECH_DESIGN.md) | [GAP_ANALYSIS.md](./GAP_ANALYSIS.md) | [SHOPEENATOR_INTEGRATION.md](./SHOPEENATOR_INTEGRATION.md)

## 0. Owner Decisions (2026-12-11)

Wisnu made these decisions after reading this analysis. They override the recommendations below where they conflict.

1. **No upstream submission.** This is an internal project for our own use. Do not open issues or PRs in `callstack/agent-device`. Options A and B and Phase 2 (Section 5.2) are cancelled.
2. **Fork ADRs use a prefix.** Fork-owned ADRs keep living with the ADRs, but their file names and titles use a fork prefix, so a reader knows at once that the decision is ours and the number never collides with upstream. Adjust the ADR guideline (README and the citation guard) to accept the prefix.
3. **Use the layering only where it is doable and reasonable.** Prefer the thin seam layer (Option C). Where a clean seam is not reasonable, an inline edit without a hook is acceptable.
4. **Make fork code easy to find during a merge.** Every fork-owned file and every fork edit inside an upstream file must be clearly marked as ours, so a person who resolves a conflict can see at once what to keep.
5. **Do not overengineer.** No plugin system, no external package, no new abstraction only for the fork. Choose the smallest change that keeps the merge cost low.

The implementation plan for these decisions is in [FORK_PATCH_PLAN.md](./FORK_PATCH_PLAN.md).

## 1. Summary

**Verdict.** The patch is easy to maintain today. It will become expensive at the next upstream release, and every future item in `GAP_ANALYSIS.md` adds more cost.

The facts:

1. Most of the patch is new code that only the fork owns. 38 new files hold 16,256 lines (7,759 production, 5,890 test, 2,607 docs) at `9c941836d`. New files never conflict. The row counts below were measured at `78c194718`, before five documents and the Mac handoff existed.
2. The patch edits 17 upstream files with +389 / -46 lines. 11 of these are production files (+304 / -28).
3. Fork `main` is 6 commits behind upstream `main` (2026-12-11). A trial rebase onto upstream `main` has 0 conflicts.
4. Upstream released `v0.22.0` on 2026-12-10. The tag is 4 commits after the fork base `fb315197c`: three fixes and one squashed release commit. A trial merge at `9c941836d` has 3 conflicted files, one block each: `docs/adr/README.md` (2 lines), `scripts/layering/platform-package-policy.test.ts` (90 lines) and `src/platform-runtime-operation-host.ts` (4 lines). The release branch held 233 commits before upstream squashed them into that one commit.
5. 0.22.0 adds `docs/adr/0042-cloud-sessions-through-installed-plugins.md`. The fork ADR uses the same number 0042.
6. Upstream is fast. Fork `main` has 590 upstream commits in the last 30 days. Upstream shipped 5 stable releases from 2026-11-26 to 2026-12-09.
7. Five edited files are hot upstream: `packages/platform-apple/src/interactor.ts` (42 commits in 3 months), the three `scripts/layering/*` files (62, 15, 13), and the generated `website/docs/docs/error-reasons.md` (52).
8. 0.22.0 adds a pattern that fits the accelerator: a bundled owner asks a process-wide port for an optional leaf (`packages/platform-apple/src/macos-leaf.ts`, `bindMacOsLeaf`). This is the best extension point.

**Recommendation.** Do two things:

1. Now: cut the fork patch to a thin seam layer (Option C). This moves logic out of hot upstream files, drops three no-op edits, and moves the ADR out of the upstream number range. The goal is 7 upstream files and about 30 edited lines.
2. ~~Next: propose a small "iOS Simulator accelerator port" to upstream (Option B).~~ **Cancelled by owner decision 1 (Section 0).**

Option A is also cancelled by owner decision 1. The text below is kept as analysis. Do not try to upstream the full accelerator first (Option A). It is 15,000 lines with a vendored Meta binary and a new transport. The acceptance is not known.

## 2. Patch Inventory

### 2.1 Method

- Diff: `git diff --stat main..HEAD` and `git diff --numstat main..HEAD`.
- "3-month churn": `git log --oneline --since=3.months main -- <file>` on fork `main` (`fb315197c`, which is upstream `main` minus 3 commits).
- "0.22 commits" and "0.22 diff": commits and line changes for the file on upstream `origin/0.22` and `release/0.22.0` after `fb315197c`. Source: a read-only clone of `callstack/agent-device` in the scratchpad.
- "Trial rebase": the 9 PR #1 commits rebased in a throwaway worktree of that clone, onto upstream `main` (`9f163aea5`) and onto `release/0.22.0` (`25d5c7b3f`). The throwaway worktree was deleted after the test. `git merge-tree` gave the same conflict list.

### 2.2 New files (fork-owned, 0 conflict risk)

| Path | Files | Lines |
| --- | --- | --- |
| `packages/platform-apple/src/simulator-native/*.ts` (production) | 12 | 6,457 |
| `packages/platform-apple/src/simulator-native/*.test.ts` and `mock-idb-server.fixtures.ts` | 14 | 7,076 |
| `packages/platform-apple/src/simulator-native-facade.ts` | 1 | 144 |
| `scripts/bundle-idb-companion.sh` | 1 | 415 |
| `docs/adr/0042-ios-simulator-idb-companion.md` | 1 | 89 |
| `docs/projects/ios-simulator-idb/*.md` | 5 | 899 |

The new production code imports only two internal Apple modules: `../core/simctl.ts` (`simulatorAddressFor`) in `companion-manager.ts` and `../foldable/orientation.ts` (`isAppleFoldableSimulator`) in `interactor.ts`. All other imports are workspace packages (`@agent-device/kernel`, `host-kit`, `contracts`, `gestures`) and `node:*`. The code is portable.

The ADR file is new, but its number collides with upstream 0.22.0. See row 1 in 2.3.

### 2.3 Edits to upstream files

| # | File | Kind | Lines (+/-) | 3-month churn | 0.22 commits / diff | Trial rebase on 0.22.0 | Conflict risk | Seam or woven |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `docs/adr/README.md` | edit | +1 / 0 | 39 | 3 / +3 -1 | **Conflict**, 1 block, 5 lines (row 0042 vs upstream row 0042) | High | Seam (one table row) |
| 2 | `packages/platform-apple/package.json` | edit | +4 / 0 | 8 | 3 / +13 -5 | Clean | Medium | Seam (one `exports` entry) |
| 3 | `packages/platform-apple/src/core/__tests__/screenshot-boot-state-recovery.test.ts` | edit (test) | +28 / -18 | 2 | 0 | Clean | Low | Woven (pins backend, splits a test into `test.each`) |
| 4 | `packages/platform-apple/src/core/screenshot.ts` | edit | +132 / -3 | 18 | 1 / +8 | Clean | Medium | Mostly movable: 90-line new function, 5 imports, 1 deps field, 1 branch of 12 lines |
| 5 | `packages/platform-apple/src/interactor.ts` | edit | +9 / -1 | 42 (16 in 30 days) | 1 / +49 -9 | Clean, but 0.22 rewrites the macOS line next to the seam | High | Seam (one decorator call) |
| 6 | `packages/platform-apple/src/lifecycle.ts` | edit | +36 / -14 | 11 | 1 / +3 | Clean | Medium | Mixed: type widening reformats 14 lines, 16-line helper, 1 call |
| 7 | `packages/platform-apple/src/runtime-snapshot.ts` | edit | +31 / -4 | 4 | 1 / +12 | Clean | Low | Mixed: wraps `route.capture`, 20-line helper |
| 8 | `packages/platform-apple/src/runtime.ts` | edit | +50 / -1 | 16 | 1 / +14 -5 | Clean | Medium | Mostly movable: 44 lines of holder logic, 2 call sites |
| 9 | `scripts/layering/package-boundaries.test.ts` | edit (test) | +1 / 0 | 62 | 16 / +44 -61 | Clean | High | Seam (one list entry) |
| 10 | `scripts/layering/platform-package-policy.test.ts` | edit (test) | +1 / 0 | 15 | 8 / +318 -150 | **Conflict**, 1 block, 93 lines | High | Seam (one list entry) |
| 11 | `scripts/layering/platform-package-policy.ts` | edit | +1 / 0 | 13 | 7 / +223 -9 | Clean | High | Seam (one list entry) |
| 12 | `src/platform-runtime-apple-automation-keep-hot.ts` | edit | +29 / -1 | 0 | 0 | Clean | Low | Mixed: new `env` parameter, 2 warm calls |
| 13 | `src/platform-runtime-operation-host.ts` | edit | +1 / -1 | 10 | 3 / +17 -6 | **Conflict**, 1 block, 7 lines | High | Seam, but it changes a call signature |
| 14 | `src/platform-runtime-screen-recording-apple-host.ts` | edit | +1 / -1 | 3 | 0 | Clean | Low | Seam. **No effect:** `env` is passed but not read |
| 15 | `src/platform-runtime-screen-recording-apple-simulator-host.ts` | edit | +10 / -2 | 7 | 0 | Clean | Low | **No effect:** `_env` is unused |
| 16 | `src/platform-runtime-screen-recording-apple-simulator-host.test.ts` | edit (test) | +38 / 0 | 6 | 0 | Clean | Low | Tests that the no-op stays a no-op |
| 17 | `website/docs/docs/error-reasons.md` | edit (generated) | +16 / 0 | 52 | 35 / +230 -17 | Clean | High, but zero effort | Generated by `pnpm generate:reasons`. Never merge it by hand |

Totals:

- 17 upstream files, +389 / -46.
- Hot files (row 1, 5, 9, 10, 11, 13, 17): 7.
- Against upstream `main` today: 0 conflicts.
- Against `release/0.22.0`: 3 conflicting files (rows 1, 10, 13), 105 conflict lines in total. The conflicts come from commit `a2f5998ad` (rows 1 and 13) and commit `ebed4fd46` (row 10).

### 2.4 Upstream commits that touch the same files

- Upstream `main` after `fb315197c` (3 commits): only `c9f4d4855` (#5502) touches a PR #1 file. It adds 2 rows to the generated `error-reasons.md`. The merge is clean.
- `origin/0.22` after `fb315197c`: 60 commits touch PR #1 files. Most are in `error-reasons.md` (35) and `scripts/layering/*` (16, 8, 7). The commits that touch the Apple runtime files are:
  - `8335db460` feat(open)!: return the first interactive snapshot by default; remove `--foreground` (#5505).
  - `59e9d758b` feat(snapshot): attach a first iOS simulator snapshot to the proven on-screen app (#5507).
  - The macOS split into the managed `@agent-device/macos` package (new `packages/platform-macos`, `macos-leaf.ts`, `core/macos-desktop.ts`). It rewrites the `macOsNativeAppInteractor` line next to the seam in `interactor.ts`.
- Semantic risk that a textual merge does not show: #5505 and #5507 add a snapshot during `open`. The fork records a fresh observation for the human handoff only in `runtime-snapshot.ts`. Check that the new `open` snapshot also counts. **Not verified.**

## 3. Existing Extension Points

| Extension point | Where | Can it host the accelerator? |
| --- | --- | --- |
| Provider plugin registry (ADR 0034) | `docs/adr/0034-provider-plugin-registry.md`, `packages/plugins`, `agent-device/plugins` (type-only) | No. A provider plugin supplies a whole `runtime` and `platformModule` for its own devices. The accelerator must decorate the bundled Apple owner for local simulators. A provider plugin also must not depend on the core at runtime (`CONTRIBUTING.md`). |
| Platform plugin registry | `src/core/platform-plugin-registry.ts` (`registerPlatformPlugin`), `src/core/interactors/register-builtins.ts` | No. It throws on a second registration for `apple`. It holds one `createInteractor` per platform and has no decorator. |
| `PlatformRuntimeHost.localInteractors` | `packages/contracts/src/application-lifecycle-runtime.ts`, `src/platform-runtime-local-application-interactors.ts` | Partly. A host wrapper can decorate the interactor that lifecycle bindings resolve. It does not cover screenshot internals, snapshot routing, keep-hot, or runtime shutdown. |
| `createAppleInteractor` decoration | `packages/platform-apple/src/interactor.ts` (`served`, `macOsNativeAppInteractor`) | Yes, for input. Upstream already decorates here for macOS. The fork uses the same spot. It is the hottest file. |
| Scoped Apple tool provider | `packages/platform-apple/src/core/tool-provider.ts` (`AppleToolProvider`, `simulatorScreenshotBackend`, `hasScopedAppleToolProvider`) | No. It selects tools for one request scope (remote hosts). It has no screenshot or HID hook. The accelerator correctly stays off when a scoped provider is present. |
| Screenshot flow deps | `SimulatorScreenshotFlowDeps` in `core/screenshot.ts` | Yes, internally. The fork adds `captureWithIdb` as one optional deps field. The default deps object is still an upstream edit. |
| Snapshot source router (ADR 0038) | `packages/platform-apple/src/snapshot-route.ts`, `packages/capture-kit` | Not needed today. It will be needed for G3 in `GAP_ANALYSIS.md`. `snapshot-route.ts` has 23 commits in 3 months. |
| Runner demand table | `packages/platform-apple/src/runner-demand.ts` | Not used today. G7 will need it. 15 commits in 3 months. |
| **macOS leaf port (0.22.0)** | `packages/contracts/src/macos-platform-leaf.ts`, `packages/platform-apple/src/macos-leaf.ts` (`bindMacOsLeaf`, `isMacOsLeafInstalled`, `requireMacOsLeaf`), `src/platform-runtime/platform-plugins.ts` (`bindPlatformLeaves`) | **Yes, as a pattern.** The bundled Apple owner keeps its routes. At each macOS branch it asks a process-wide port for an optional package. The composition root binds the port once. The same shape fits "if a local iOS Simulator accelerator is bound, ask it first". This port exists only on `release/0.22.0`, not on `main` yet. |

Conclusion: no current upstream extension point covers all six fork seams (interactor, screenshot, snapshot observation, `open` warm, keep-hot warm, runtime shutdown). The 0.22 leaf port is the closest model.

## 4. Decoupling Options, Ranked

### Option B (rank 1, long term): Upstream a small accelerator port, keep the accelerator in the fork

**Cancelled by owner decision 1 (Section 0).** The analysis below is kept for reference only.

**What.** Propose one upstream contract, for example `@agent-device/contracts/apple-simulator-accelerator`, and one port in `platform-apple`, in the shape of `macos-leaf.ts`. The port has these calls. Names are examples.

| Port call | Replaces fork edit in |
| --- | --- |
| `decorateInteractor(served, device, runnerContext, env)` | `interactor.ts` |
| `captureScreenshot(device, outPath, { env, signal })` returning `undefined` to fall back | `core/screenshot.ts` |
| `observeSnapshot(device, env, capture)` | `runtime-snapshot.ts` |
| `warm(device, env)` | `lifecycle.ts`, `platform-runtime-apple-automation-keep-hot.ts` |
| `hold()` and `release(holder)` | `runtime.ts` |

Upstream calls the port only when a binding exists. With no binding, upstream behavior and upstream tests do not change. Then the fork test edit in row 3 is no longer needed.

- **Upstream files touched in the fork after this:** 0 if Shopeenator or an entry point binds the port. 1 file with about 1 line if the fork binds it in the composition root.
- **Effort:** Medium. Write an issue as an implementation contract (`docs/agents/issue-tracker.md`), write a short ADR (`docs/adr/FORMAT.md`), and open a PR with the port and tests. Then move fork code behind the port.
- **Risks:**
  - Upstream acceptance is not known. `AGENTS.md` says: "Add compatibility or fallback behavior only on explicit request or approval." A maintainer must approve the port first.
  - Upstream can ask for a different shape. The fork then adapts once.
  - The layering guards (`pnpm check:layering`) must accept a new contract subpath. Upstream owns that list, so the fork no longer edits it.
- **Shopeenator:** The sidecar shape (`SHOPEENATOR_INTEGRATION.md` 1.4, item 1) builds the fork binary. No change. The embedded Bun shape binds the port at startup.

### Option C (rank 2, do now): Thin seam layer in the fork

The owner chose this option (decision 3). [FORK_PATCH_PLAN.md](./FORK_PATCH_PLAN.md) replaces the table below where they differ. Two rows are superseded: the ADR row (decision 2 keeps the ADR in `docs/adr/` with a `FORK-` prefix) and the `./simulator` re-export row (the plan re-exports only 2 named warm calls).

**What.** Keep the code in `packages/platform-apple/src/simulator-native/`. Move logic out of upstream files. Make each upstream edit one call to a fork-owned module. Keep the seams in one commit.

| Change | Effect |
| --- | --- |
| Move `captureSimulatorScreenshotWithIdb` and its 2 helpers to `simulator-native/screenshot.ts`. Keep 1 deps field and the 12-line branch in `core/screenshot.ts`. | Row 4 goes from +132 to about +15. |
| Move the holder logic (`holdSimulatorNativeCompanions`, `releaseSimulatorNativeCompanions`, 2 module variables) to `simulator-native/runtime-hold.ts`. | Row 8 goes from +50 to about +4. |
| Move `withSimulatorNativeObservation` to `simulator-native/observation.ts`. | Row 7 goes from +31 to about +8. |
| Move `warmSimulatorNativeCompanionInBackground` to `simulator-native/warm.ts`. Add `hostEnvironment` to the existing `Pick` instead of a new intersection, so the formatter does not re-indent 14 lines. | Row 6 goes from +36 / -14 to about +4. |
| Let `createApplePlatformRuntime` record `host.hostEnvironment.env` for the shared controller. Let keep-hot call `warmSimulatorNativeCompanion(device)` without `env`. | Row 13 is dropped. This removes 1 of the 3 0.22 conflicts. |
| Re-export the facade calls from the existing `@agent-device/platform-apple/simulator` subpath (`src/simulator-facade.ts`, 0 commits in 3 months, 0 in 0.22). Remove the `./simulator-native` export. | Rows 2, 9, 10, 11 are dropped. This removes the 93-line conflict. Run `pnpm check:layering` to confirm the guard accepts it. **Not verified.** |
| Revert rows 14, 15, 16. They pass `env` that no code reads. | 3 files dropped. |
| Move the ADR to `docs/projects/ios-simulator-idb/DECISION.md`. Remove the README row. Change the 2 code comments "ADR 0042" to the new path. | Rows 1 and the number collision are dropped. Trade-off: `pnpm check:adr-citations` scans only `docs/adr/NNNN-*.md`, so it no longer checks this file. |
| Keep `error-reasons.md`, but always regenerate it with `pnpm generate:reasons`. | Row 17 costs 0 manual work. |

- **Upstream files touched after this:** 7 production files (`interactor.ts`, `core/screenshot.ts`, `runtime-snapshot.ts`, `lifecycle.ts`, `runtime.ts`, `platform-runtime-apple-automation-keep-hot.ts`, `simulator-facade.ts`), 1 test file (row 3), and 1 generated file. About 30 hand-written lines. Only `interactor.ts` stays hot.
- **Effort:** Small, about 1 day plus a macOS smoke run.
- **Risks:** You must re-run the full `simulator-native` test set after the move. The `di-seams` guard (`pnpm check:di-seams`) can flag new module-level state. **Not verified.**
- **Shopeenator:** Sidecar: no change. Embedded Bun: the import path changes from `@agent-device/platform-apple/simulator-native` to `@agent-device/platform-apple/simulator`. Update `SHOPEENATOR_INTEGRATION.md` 1.4 at the same time.

### Option A (rank 3): Upstream the full accelerator

**Cancelled by owner decision 1 (Section 0).**

- **What.** Contribute all of PR #1 to `callstack/agent-device`.
- **Upstream files touched in the fork after this:** 0.
- **Effort:** Large. 15,026 lines, a new ADR, a vendored Meta binary and its license notice (`THIRD_PARTY_NOTICES.md`), notarization steps, and macOS device verification (`docs/agents/device-verification.md`).
- **Risks:** Acceptance is not known. Upstream already has its own native simulator paths: the Simulator AX bridge (#2277, #4182) and fold-helper HID (#5079). Upstream can choose those paths over `idb_companion`. Review can take weeks. The fork must still carry the patch during review.
- **Shopeenator:** It uses a stock upstream release.

### Option D (rank 4): Separate npm package outside the repository

**Cancelled by owner decisions 1 and 5 (Section 0).** It needs Option B, and it is an external package.

- **What.** Publish `@<scope>/agent-device-idb` from its own repository.
- **Blocker:** The workspace packages the code imports (`@agent-device/kernel`, `@agent-device/host-kit`, `@agent-device/contracts`, `@agent-device/gestures`, `@agent-device/platform-apple`) are all `"private": true`. They are bundled into `agent-device` and are not on npm. The public `agent-device` exports do not include them. The package must copy those helpers, and it still needs an upstream hook to plug in.
- **Use:** Only after Option B exists, and only if a second consumer needs the accelerator without the fork.

### Option E (rank 5): Keep the patch as is and merge upstream into the fork branch

- **Effort per sync:** 3 conflicts and 105 lines at 0.22.0. It grows with each item in `GAP_ANALYSIS.md`. G3 needs `snapshot-route.ts` (23 commits in 3 months), and G7 needs `runner-demand.ts` (15 commits in 3 months).
- **Risk:** Merge commits mix fork and upstream history. (The later-upstreaming concern no longer applies: Options A and B are cancelled.)

### 4.1 Comparison

| Option | Upstream files in fork patch | Hand-written upstream lines | Effort | Depends on upstream |
| --- | --- | --- | --- | --- |
| E (as is) | 17 | 435 | None now, grows | No |
| C (thin seams) | 7 + 1 test + 1 generated | about 30 | Small | No |
| B (port upstream) | 0 to 1 | 0 to 1 | Medium | Yes, maintainer approval |
| A (full upstream) | 0 | 0 | Large | Yes, full review |
| D (external package) | needs B first | needs B first | Large | Yes |

## 5. Recommendation and Migration Plan

**Superseded by owner decisions (Section 0).** Follow [FORK_PATCH_PLAN.md](./FORK_PATCH_PLAN.md) Section 5. Do Option C only. Options A and B are cancelled. The text below is kept as analysis.

### 5.1 Phase 1: Thin seam layer (Option C)

1. Wait for callstack/agent-device#5509 (0.22.0) to merge, or base the work on `release/0.22.0`. If you do the work before 0.22.0, you do the seam work two times.
2. Make a new branch from upstream `main` after 0.22.0. Name it `fork/idb-accelerator`.
3. Add commit 1: all new fork-owned files (`simulator-native/`, facade code, `scripts/bundle-idb-companion.sh`, docs). This commit touches no upstream file.
4. Add commit 2: the seams only. Use the changes in the Option C table.
5. Add commit 3: regenerate `website/docs/docs/error-reasons.md` with `pnpm generate:reasons`. Keep it as its own commit, so you can drop and regenerate it at each sync.
6. Run the gates in Section 6.3.
7. Run the macOS smoke from `SHOPEENATOR_INTEGRATION.md` Section 4.
8. Replace PR #1 with the new branch. Keep `perf/ios-simulator-control` as an archive tag.

### 5.2 Phase 2: Upstream port (Option B)

**Cancelled by owner decision 1 (Section 0).** Do not open issues or PRs in `callstack/agent-device`.

1. Open an issue in `callstack/agent-device`. Write it as an implementation contract: purpose, required behavior, completion conditions, and the API shape from Option B.
2. Get a `Decision:` comment from a maintainer before you write the PR.
3. If the maintainer approves, open a PR with the contract, the port, an "unbound port changes nothing" test, and an ADR. Follow `docs/agents/pull-requests.md`.
4. After the merge, change commit 2 of the fork to bind the port. Delete the other seams.
5. If the maintainer refuses, keep Phase 1. Record the decision in this document.

### 5.3 Rule for future work

For each item in `GAP_ANALYSIS.md` (G1 to G8):

1. Put new logic in `simulator-native/`.
2. If it needs a new upstream call site, add one line that calls a fork module. Add it to commit 2.
3. ~~If it needs more than one call site, add a port call first (Option B).~~ Cancelled. Use the rule in [FORK_PATCH_PLAN.md](./FORK_PATCH_PLAN.md) Section 5.4. Do not weave logic into `snapshot-route.ts` or `runner-demand.ts`.

## 6. Sync Playbook

**Superseded.** Use [FORK_PATCH_PLAN.md](./FORK_PATCH_PLAN.md) Section 6 (playbook) and Section 7 (gates). The text below is kept as analysis.

### 6.1 Cadence

- Sync after each upstream stable tag (`vX.Y.Z`). Upstream shipped 5 tags from 2026-11-26 to 2026-12-09.
- If no tag comes in 7 days, sync with upstream `main` anyway.
- Keep fork `main` equal to upstream `main`. Put fork work only on the fork branch.
- Tag each verified fork build as `vX.Y.Z-idb.N`. Shopeenator pins this tag.

### 6.2 Commands

Do not add a shared `upstream` remote in a checkout that other worktrees share. Fetch by URL into a ref.

```bash
# 1. Get upstream.
git fetch --no-tags https://github.com/callstack/agent-device.git \
  main:refs/remotes/callstack/main

# 2. Count the gap.
git rev-list --count main..callstack/main

# 3. Preview conflicts without touching the worktree.
git merge-tree --write-tree --name-only HEAD callstack/main

# 4. Move fork main to upstream main (fast-forward only).
git switch main && git merge --ff-only callstack/main && git push origin main

# 5. Rebase the fork stack (do not merge).
git switch fork/idb-accelerator
git config rerere.enabled true
git rebase main

# 6. If error-reasons.md conflicts, regenerate it. The generator rewrites the whole file.
pnpm generate:reasons
git add website/docs/docs/error-reasons.md
git rebase --continue
```

If a conflict is in a file that Option C keeps (for example `interactor.ts`), keep the upstream text and add the one fork call again.

### 6.3 Gates that prove the sync is good

The fork has no CI. `gh pr checks 1 -R wisnuprama/agent-device` reports "no checks". Turn on GitHub Actions in the fork, or run these gates on your machine.

| Gate | Command |
| --- | --- |
| Install | `pnpm install --frozen-lockfile` |
| Type check | `pnpm typecheck` |
| Lint | `pnpm lint` |
| Format | `pnpm format:check` |
| Layering | `pnpm check:layering` |
| ADR citations | `pnpm check:adr-citations` |
| Reasons page is current | `pnpm generate:reasons && git diff --exit-code website/docs/docs/error-reasons.md` |
| Accelerator tests | `pnpm vitest run --project unit-core packages/platform-apple/src/simulator-native packages/platform-apple/src/core/__tests__/screenshot-boot-state-recovery.test.ts test/repo-guards/reason-tables.test.ts` |
| Full unit tests (before a tag) | `pnpm test:unit` |
| Build (`tsdown`) | `pnpm build` |
| Device smoke (macOS, before a tag) | `SHOPEENATOR_INTEGRATION.md` Section 4 |

`pnpm check:layering` reads only tracked files. Stage new modules before you run it (`AGENTS.md`).

### 6.4 Measured numbers for the next sync

| Target | Commits ahead of fork `main` | Conflicting files | Conflict lines |
| --- | --- | --- | --- |
| Upstream `main` `9f163aea5` | 3 | 0 | 0 |
| `release/0.22.0` `25d5c7b3f` (PR #5509) | 233 | 3 (`docs/adr/README.md`, `src/platform-runtime-operation-host.ts`, `scripts/layering/platform-package-policy.test.ts`) | 5 + 7 + 93 = 105 |

After Option C, all three conflicts go away, because those three edits are removed. This is a prediction. **Not verified** by a trial rebase.

## 7. Open Questions

1. Which shape does Shopeenator use today: the sidecar binary or the embedded Bun import? No Shopeenator checkout is on this machine. **Not verified.** The answer decides if the import path change in Option C matters.
2. ~~Will upstream maintainers accept an accelerator port (Option B)?~~ Cancelled by owner decision 1.
3. ~~When will callstack/agent-device#5509 merge into `main`?~~ Answered: upstream released `v0.22.0` (`2978c592c`) on 2026-12-10.
4. Does the new `open` snapshot from #5505 and #5507 need to record a fresh observation for the human handoff? **Not verified.**
5. Does keep-hot need its own companion warm if `open` already warms? If not, drop row 12 too.
6. Does `pnpm check:layering` accept the facade calls through `@agent-device/platform-apple/simulator`? **Not verified.**
7. Which fork tag scheme does Shopeenator pin? Section 6.1 proposes `vX.Y.Z-idb.N`.
