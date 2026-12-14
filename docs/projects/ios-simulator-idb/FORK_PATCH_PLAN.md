# Fork Patch Plan: Restructure the `idb_companion` Accelerator for Low Merge Cost

**Status:** Superseded (2026-12-11). Do not implement this plan. The fork redesign moves the fork into the Shopeenator repo as a patch set on the pinned tag `v0.21.46`: see `docs/projects/agent-device-fork/README.md` in the Shopeenator repo (branch `docs/agent-device-fork`). The marker convention (section 3) and the thin-seam method carry over to that design. The ADR prefix scheme (section 2) does not apply: the patch set has no ADR in `docs/adr/`.  
**Last Updated:** 2026-12-11  
**Branch analyzed:** `perf/ios-simulator-control` at `78c194718`, fork `main` at `fb315197c`  
**Re-measured:** 2026-12-11 at `9c941836d` (see [VALIDATION.md](./VALIDATION.md))  
**Upstream checked:** tag `v0.22.0` (`2978c592c`, released 2026-12-10) and upstream `main` (`9f854ac08`)  
**Related:** [UPSTREAM_MAINTENANCE.md](./UPSTREAM_MAINTENANCE.md) | [VALIDATION.md](./VALIDATION.md) | [PRD.md](./PRD.md) | [TECH_DESIGN.md](./TECH_DESIGN.md)

## 1. Goal and Owner Decisions

The goal is a fork patch that a person can carry across each upstream release with little work.

The owner decisions in [UPSTREAM_MAINTENANCE.md Section 0](./UPSTREAM_MAINTENANCE.md#0-owner-decisions-2026-12-11) are binding:

1. No upstream submission. Options A, B, D and Phase 2 are cancelled.
2. Fork ADRs use a prefix in the file name and the title.
3. Use thin seams where they are reasonable. An inline edit is acceptable in other places.
4. Mark every fork-owned file and every fork edit in an upstream file.
5. Do not overengineer. Make the smallest change that keeps the merge cost low.

[VALIDATION.md](./VALIDATION.md) section 6 gives three simplifications to this plan. In short:
do not edit the ADR citation guard, let the ADR leave `docs/adr/` if that is acceptable, and
rebase the current branch instead of rebuilding it. Each one removes an upstream edit.

Result of this plan:

| Measure | Today | After this plan |
| --- | --- | --- |
| Upstream files with fork edits | 17 (16 hand-written, 1 generated) | 11 (10 hand-written, 1 generated) |
| Hand-written lines in upstream files | +373 / -46 | about +62 / -8, plus about 44 marker lines |
| Conflicts on a rebase onto `v0.22.0` | 3 files, 96 content lines (one block each, verified by a trial merge at `9c941836d`) | 0 expected (**not verified** by a trial rebase) |
| Hot upstream files (more than 15 commits in 3 months) | 7 | 4 (`interactor.ts`, `core/screenshot.ts`, `runtime.ts`, and `docs/adr/README.md` with one block at the end of the file) |
| Edits that cannot carry a marker (JSON) | 1 (`packages/platform-apple/package.json`) | 0 |

## 2. ADR Prefix Scheme and Guideline Change

### 2.1 Scheme

- File name: `docs/adr/FORK-NNNN-slug.md`. The first fork ADR is `docs/adr/FORK-0001-ios-simulator-idb-companion.md`.
- Title: `# FORK-0001: Bundled idb_companion for Local iOS Simulators`.
- Citation in prose and code comments: `ADR FORK-0001`.
- Fork numbers start at `FORK-0001` and count up on their own. They never use the next upstream number.

Reasons:

1. Upstream names every ADR `NNNN-slug.md` (`docs/adr/FORMAT.md` line 70). Upstream will never make a `FORK-` file. The names cannot collide.
2. `ls docs/adr` sorts digits before capital letters. The `FORK-` files list after all upstream ADRs and before `FORMAT.md`. A reader sees them as one group.
3. The guard needs one optional group in one regular expression (2.2).

### 2.2 Guard change

The guard is `test/repo-guards/adr-citations.test.ts` (`pnpm check:adr-citations`). Line 67 reads only names that match `^\d{4}-.*\.md$`. Today a `FORK-` file is skipped without an error. Change one line:

```ts
// FORK(idb): begin - fork ADRs. Replaces `.filter((name) => /^\d{4}-.*\.md$/.test(name))`
    .filter((name) => /^(?:FORK-)?\d{4}-.*\.md$/.test(name))
// FORK(idb): end
```

The file is cold upstream (1 commit in 3 months, 0 changes in `v0.22.0`).

Do not change `scripts/check-affected/model.ts` line 625 (`ADR_RECORD`). That file is hot (25 commits in 3 months). The only effect: `pnpm check:affected` does not select the citation check for a changed fork ADR. The fork gates in Section 7 run `pnpm check:adr-citations` every time, so nothing is lost.

Do not change `docs/adr/FORMAT.md`. It has a context budget in `scripts/__tests__/agent-guidance-contract.test.ts` (4,000), and the fork rule fits in the README.

### 2.3 README change

Remove the fork row from the upstream table in `docs/adr/README.md`. That row caused the `v0.22.0` conflict, because upstream adds each new ADR at the same place. Add one fenced block at the end of the file instead:

```markdown
<!-- FORK(idb): begin - fork ADRs. Keep this block on every sync. -->
## Fork ADRs

This fork keeps its own ADRs in this folder. Upstream does not have them.

- Name a fork ADR `FORK-NNNN-slug.md`. Title it `# FORK-NNNN: Title`. Cite it as "ADR FORK-NNNN".
- Number fork ADRs from `FORK-0001` in their own sequence. Never use the next upstream number.
- All other rules in `FORMAT.md` apply. `pnpm check:adr-citations` checks fork ADRs too.

| ADR | Read when you touch… |
| --- | --- |
| [FORK-0001 Bundled idb_companion for Local iOS Simulators](FORK-0001-ios-simulator-idb-companion.md) | (keep the text of the current 0042 row) |
<!-- FORK(idb): end -->
```

### 2.4 Every place that cites ADR 0042 today

| Place | Today | Change to |
| --- | --- | --- |
| `docs/adr/0042-ios-simulator-idb-companion.md` line 1 | file name and `# ADR 0042: …` | `git mv` to `docs/adr/FORK-0001-ios-simulator-idb-companion.md`, title `# FORK-0001: …` |
| `docs/adr/README.md` line 45 | upstream table row | remove, see 2.3 |
| `packages/platform-apple/src/core/screenshot.ts` line 390 | doc comment "(ADR 0042)" | the comment moves with the function to `simulator-native/screenshot-idb.ts`. Write "(ADR FORK-0001)" |
| `packages/platform-apple/src/simulator-native-facade.ts` line 109 | doc comment "(ADR 0042)" | "(ADR FORK-0001)" |
| `docs/projects/ios-simulator-idb/TECH_DESIGN.md` line 5 | ADR link | new path and name |
| `docs/projects/ios-simulator-idb/PRD.md` line 7 | ADR link | new path and name |
| `docs/projects/ios-simulator-idb/GAP_ANALYSIS.md` line 5 | ADR link | new path and name |
| `docs/projects/ios-simulator-idb/GAP_DEEP_DIVE.md` lines 5, 51, 358, 391 | link, path with line `:17`, "ADR 0042 rule 15", path | new path and name. Check that line `:17` still points at the same rule |
| `docs/projects/ios-simulator-idb/SHOPEENATOR_INTEGRATION.md` line 6 | ADR link | new path and name |
| `docs/projects/ios-simulator-idb/MESSAGE_BOARD.md` line 8 | ADR link in the header | new path and name |
| `docs/projects/ios-simulator-idb/MESSAGE_BOARD.md` lines 29, 62, 88, 103 | history rows | keep. They record what happened at that time |
| `docs/projects/ios-simulator-idb/UPSTREAM_MAINTENANCE.md` lines 59, 157 | analysis text | keep. It is the analysis that this plan replaces |

No test, script or generated file cites ADR 0042. The ADR cites no repository path in backticks, so the guard has nothing to check in it today. `packages/platform-apple/dist-types/` also contains the comment, but it is build output and not tracked.

After the change, run `git grep -n "ADR 0042\|0042-ios"`. Only the history rows and `UPSTREAM_MAINTENANCE.md` can remain.

## 3. Fork Code Marker Convention

One tag: `FORK(idb)`. One grep finds everything.

### 3.1 Fork-owned files

Put one header line at the top of each fork-owned file. Put it after a shebang if the file has one.

| File type | Header line |
| --- | --- |
| `.ts` | `// FORK(idb): fork-owned file. Upstream does not have it. Keep it on every sync.` |
| `.sh` | `# FORK(idb): fork-owned file. Upstream does not have it. Keep it on every sync.` |
| `.md` in `docs/projects/ios-simulator-idb/` | `<!-- FORK(idb): fork-owned file. Upstream does not have it. Keep it on every sync. -->` |
| Fork ADR | no header. The `FORK-` file name and title are the marker |

### 3.2 Fork edits in upstream files

Fence each edit with a begin line and an end line.

```ts
// FORK(idb): begin - <short reason>
...fork lines...
// FORK(idb): end
```

Rules:

1. If the fork changes or removes an upstream line, write the upstream text on the begin line: `// FORK(idb): begin - replaces \`<upstream line>\``. The person who resolves a conflict can then restore upstream at once.
2. Keep the fenced block as small as possible. Do not fence unchanged upstream lines.
3. In Markdown, use `<!-- FORK(idb): begin - … -->` and `<!-- FORK(idb): end -->`.
4. Do not put markers in generated files. `website/docs/docs/error-reasons.md` comes from `pnpm generate:reasons`, and the generator rewrites the whole file. Regenerate it after each sync.
5. Do not edit JSON files that upstream owns. JSON has no comments, so an edit there cannot carry a marker. This is why the plan removes the `packages/platform-apple/package.json` edit.
6. The repository rule "comments only for … tool directives, or constraints that code cannot show" (`AGENTS.md` line 45) allows these markers. They are merge directives.

### 3.3 Commands

```bash
# Every fork edit and every fork-owned file header.
git grep -n "FORK(idb)"

# Only the fenced edits in upstream files.
git grep -n "FORK(idb): begin"

# Every changed upstream file that has no marker. The output must be only error-reasons.md.
git diff --name-only --diff-filter=M v0.22.0..HEAD \
  | while read -r f; do git grep -q "FORK(idb)" HEAD -- "$f" || echo "UNMARKED: $f"; done

# Every new file that has no header. The output must be empty.
git diff --name-only --diff-filter=A v0.22.0..HEAD \
  | grep -v '^docs/adr/FORK-' \
  | while read -r f; do git grep -q "FORK(idb): fork-owned file" HEAD -- "$f" || echo "NO HEADER: $f"; done

# Begin and end lines must pair up.
test "$(git grep -c 'FORK(idb): begin' | awk -F: '{s+=$2} END {print s}')" = \
     "$(git grep -c 'FORK(idb): end' | awk -F: '{s+=$2} END {print s}')"
```

Replace `v0.22.0` with the upstream tag that the fork branch sits on.

## 4. Per-File Plan

"Lines" are estimates of hand-written lines in the upstream file after the plan, without marker lines. "Churn" is upstream commits in the 3 months up to `v0.22.0`.

### 4.1 The 17 edited upstream files from UPSTREAM_MAINTENANCE.md 2.3

| # | File | Today | Churn | Decision | Lines after | Reason |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `docs/adr/README.md` | +1 | 40 | Inline with markers (moved) | +12 | Owner decision 2 needs a README rule. A block at the end of the file does not touch the table rows that upstream appends. |
| 2 | `packages/platform-apple/package.json` | +4 | 8 | Revert | 0 | JSON cannot carry a marker. Keep-hot reaches the fork through the existing `./simulator` subpath (row 18). |
| 3 | `packages/platform-apple/src/core/__tests__/screenshot-boot-state-recovery.test.ts` | +28 / -18 | 2 | Inline with markers (owner refused note A) | +28 / -18 | Keep the current test edit unchanged inside one `FORK(idb)` fence. The cancel check stays before the backend check. See note A. |
| 4 | `packages/platform-apple/src/core/screenshot.ts` | +132 / -3 | 19 | Seam: move logic to fork file | about +16 | Move `captureSimulatorScreenshotWithIdb`, `canceledCaptureError`, `emptyIdbScreenshotError` and the two `AUTO_IDB_*` budgets to `simulator-native/screenshot-idb.ts`. Keep 1 import, the optional `captureWithIdb?: typeof captureSimulatorScreenshotWithIdb` deps field, 1 default deps entry and the 12-line branch in `captureWithFallback`. The original import lists stay unchanged. |
| 5 | `packages/platform-apple/src/interactor.ts` | +9 / -1 | 42 | Seam | +2 / -1 | Add `withLocalSimulatorAccelerator(served, device, runnerContext, env)` to `simulator-native/interactor.ts`. It holds the `isLocalIdbEligibleSimulator` check. The upstream edit is 1 import and 1 replaced line: `if (!runnerProvider) return withLocalSimulatorAccelerator(served, device, runnerContext, env);`. |
| 6 | `packages/platform-apple/src/lifecycle.ts` | +36 / -14 | 12 | Seam, plus a small inline type edit | about +5 / -1 | Move `warmSimulatorNativeCompanionInBackground` to `simulator-native/warm.ts` with the signature `(env, device)`. Keep `Partial<Pick<PlatformRuntimeHost, 'hostEnvironment'>>` on `AppleLifecycleHost`. On `AppleLifecycleServices`, add one optional field `hostEnvironment?: PlatformRuntimeHost['hostEnvironment'];` inside the existing object type, so the formatter does not re-indent 14 lines. Keep 1 import and the 1 call after `dispatchAppleOpen`. See note B. |
| 7 | `packages/platform-apple/src/runtime-snapshot.ts` | +31 / -4 | 5 | Seam | about +8 / -4 | Move `withSimulatorNativeObservation` to `simulator-native/observation.ts`. Keep 1 import and the wrapper around `route.capture`, in one fenced block. |
| 8 | `packages/platform-apple/src/runtime.ts` | +50 / -1 | 17 | Seam | +3 | Move the holder set, `simulatorNativePoolReleased`, `holdSimulatorNativeCompanions` and `releaseSimulatorNativeCompanions` to `simulator-native/runtime-hold.ts`. Keep 1 import, the hold call (now `holdSimulatorNativeCompanions(host.hostEnvironment.env)`) and one new line `await releaseSimulatorNativeCompanions(simulatorNativeOwner);` after the upstream `Promise.all` line. The upstream `Promise.all` line stays unchanged. See note C. |
| 9 | `scripts/layering/package-boundaries.test.ts` | +1 | 62 | Revert | 0 | No new subpath after row 2. |
| 10 | `scripts/layering/platform-package-policy.test.ts` | +1 | 15 | Revert | 0 | No new subpath. This removes the 93-line `v0.22.0` conflict. |
| 11 | `scripts/layering/platform-package-policy.ts` | +1 | 13 | Revert | 0 | No new subpath. |
| 12 | `src/platform-runtime-apple-automation-keep-hot.ts` | +29 / -1 | 0 | Inline with markers (smaller) | about +10 | Revert the `env` parameter. Add 2 fenced calls: `keepHot` calls `warmHeldSimulatorCompanionIfBooted(device)`, and `markBooted` adds one `.then` that calls `warmHeldSimulatorCompanion(device)`. Both come from `@agent-device/platform-apple/simulator`. A seam is not worth it here: the file is 21 lines and has 0 upstream commits in 3 months. |
| 13 | `src/platform-runtime-operation-host.ts` | +1 / -1 | 10 | Revert | 0 | Keep-hot reads the environment that the Apple runtime holds (note C). This removes the 7-line `v0.22.0` conflict. |
| 14 | `src/platform-runtime-screen-recording-apple-host.ts` | +1 / -1 | 3 | Revert | 0 | No effect. No code reads the `env` that it passes. |
| 15 | `src/platform-runtime-screen-recording-apple-simulator-host.ts` | +10 / -2 | 7 | Revert | 0 | No effect. `_env` is unused. The hoisted `transport` constant changes nothing. |
| 16 | `src/platform-runtime-screen-recording-apple-simulator-host.test.ts` | +38 | 6 | Revert | 0 | It tests the no-op of rows 14 and 15. ADR rule 15 (recording stays on `simctl`) stays true without it. |
| 17 | `website/docs/docs/error-reasons.md` | +16 | 52 | Regenerate, no markers | generated | `pnpm generate:reasons` reads tracked production sources, so it picks up `SIMULATOR_NATIVE_REASONS` from the fork files. |

### 4.2 New edits that this plan adds

| # | File | Churn | Decision | Lines | Reason |
| --- | --- | --- | --- | --- | --- |
| 18 | `packages/platform-apple/src/simulator-facade.ts` | 0 | Inline with markers | +1 statement (about 4 lines) | Named re-export `export { warmHeldSimulatorCompanion, warmHeldSimulatorCompanionIfBooted } from './simulator-native/warm.ts';`. The layering gates forbid `export *` (`scripts/layering/package-entry-surface.ts`, `scripts/layering/facade-exports.ts`). The file has 5 lines and 0 commits in 3 months. |
| 19 | `test/repo-guards/adr-citations.test.ts` | 1 | Inline with markers | +1 / -1 | Owner decision 2 (Section 2.2). |

### 4.3 New fork-owned files

| File | Content | Estimated lines |
| --- | --- | --- |
| `packages/platform-apple/src/simulator-native/screenshot-idb.ts` | code moved from `core/screenshot.ts` | about 110 |
| `packages/platform-apple/src/simulator-native/runtime-hold.ts` | code moved from `runtime.ts`, plus the held environment (note C) | about 70 |
| `packages/platform-apple/src/simulator-native/observation.ts` | code moved from `runtime-snapshot.ts` | about 25 |
| `packages/platform-apple/src/simulator-native/warm.ts` | the open warm (moved from `lifecycle.ts`) and the 2 keep-hot warms (moved from the root keep-hot file). Only light static imports. It loads `../simulator-native-facade.ts` with a dynamic `import()` | about 60 |
| `packages/platform-apple/src/simulator-native/runtime-hold.test.ts` and `warm.test.ts` | hold, release, reopen and held-environment cases | about 120 |

`withLocalSimulatorAccelerator` goes into the existing fork file `simulator-native/interactor.ts`.

### 4.4 Notes

**Note A (screenshot cancel order).** Today `captureSimulatorScreenshotWithIdb` throws a canceled request before it reads the backend. So under `xctest` the `simctl` capture never starts, and the upstream test expects 1 capture attempt. The plan moves the cancel check after the `xctest` and eligibility returns. Then `xctest` behaves exactly like upstream, and the upstream test passes with only the backend pin. Under `auto` and `idb`, a canceled request still throws before any capture. This is a small behavior change for `xctest` only. If the owner refuses it, keep the current test edit (+28 / -18) inside one fence.

**Decision (2026-12-11): Wisnu refused note A.** Keep the current order: a pre-canceled request throws before any capture under every backend, `xctest` included. Do not move the cancel check. Keep the current test edit (+28 / -18) in `screenshot-boot-state-recovery.test.ts` inside one `FORK(idb)` fence. Do not move the `auto` cancel case to the fork test.

**Note B (why lifecycle keeps the host environment).** A forwarded provider runner (`runner-runtime.ts`) also binds the lifecycle. Its simulator is not on this host, but `isLocalIdbEligibleSimulator` still answers `true`. The presence of `hostEnvironment` is the only signal that the simulator is local. A warm against a remote UDID fails and leaves a failed-start cooldown. So the open warm must not use the held environment from note C.

**Note C (one held environment for keep-hot).** `createPlatformRuntimeHost` uses one object for `env` and `hostEnvironment` (`src/platform-runtime-operation-host.ts` lines 65 and 82). The plan records that environment in `runtime-hold.ts` when `createApplePlatformRuntime` holds the pool. Keep-hot then warms with the environment of the newest live holder. If no runtime holds the pool, keep-hot warms nothing. This removes the keep-hot signature change and the edit in `src/platform-runtime-operation-host.ts`. Keep-hot is never a forwarded runner, so note B does not apply. **Not verified:** that every daemon path that builds keep-hot also builds an Apple runtime from the same host.

**Note D (Shopeenator import path).** `SHOPEENATOR_INTEGRATION.md` lines 64 and 94 name the `@agent-device/platform-apple/simulator-native` subpath for the embedded Bun shape. After row 2 the subpath is gone. If Shopeenator uses the embedded shape, restore rows 2, 9, 10 and 11 (fence the 3 layering lines, list the JSON edit in this document). Then 14 upstream files remain. Update `SHOPEENATOR_INTEGRATION.md` in the same commit either way.

## 5. Commit Structure and Order of Work

### 5.1 Base

- Upstream released `v0.22.0` on 2026-12-10 (`2978c592c`, squash-merged as PR #5509). Upstream `main` is `9f854ac08`, 2 commits later. Fork `main` (`fb315197c`) is an ancestor of upstream `main`, so a fast-forward is possible.
- Do not wait any longer. Base the new branch on the `v0.22.0` tag. The fork syncs from upstream releases (Section 6), so a tag is the right base.
- A `git merge-tree` of `78c194718` against `v0.22.0` and against upstream `main` gives the same 3 conflicts as the analysis: `docs/adr/README.md`, `scripts/layering/platform-package-policy.test.ts`, `src/platform-runtime-operation-host.ts`. The plan removes all 3 edits in that form.

### 5.2 Commits on the new branch

| Commit | Message | Content | Touches upstream files |
| --- | --- | --- | --- |
| 1 | `feat(ios): add idb_companion accelerator fork-owned files` | `simulator-native/` (old and new files), `simulator-native-facade.ts`, `scripts/bundle-idb-companion.sh`, `docs/adr/FORK-0001-ios-simulator-idb-companion.md`, `docs/projects/ios-simulator-idb/`, all with headers | No |
| 2 | `chore(adr): accept FORK-prefixed fork ADRs` | Section 2.2 guard line, Section 2.3 README block | 2 files |
| 3 | `feat(ios): wire idb_companion accelerator seams` | rows 3 to 8, 12, 18 | 8 files |
| 4 | `chore(docs): regenerate error reasons` | `website/docs/docs/error-reasons.md` only | 1 generated file |

Commit 4 stays alone. At each sync, drop it, rebase, and make it again.

### 5.3 Steps for the implementation agent

1. Ask the owner about note D. Use the default (drop the subpath) if the owner does not answer. Note A is decided: refused (keep the current order and test edit).
2. Fetch upstream by URL. Do not add a remote:
   `git fetch --no-tags https://github.com/callstack/agent-device.git refs/tags/v0.22.0:refs/tags/v0.22.0 main:refs/remotes/callstack/main`.
3. Make a new worktree and branch: `git worktree add -b fork/idb-accelerator <path> v0.22.0`. Do not touch `perf/ios-simulator-control`.
4. Copy the fork-owned files from the old branch: `git checkout perf/ios-simulator-control -- packages/platform-apple/src/simulator-native packages/platform-apple/src/simulator-native-facade.ts scripts/bundle-idb-companion.sh docs/projects/ios-simulator-idb docs/adr/0042-ios-simulator-idb-companion.md`.
5. Rename the ADR: `git mv docs/adr/0042-ios-simulator-idb-companion.md docs/adr/FORK-0001-ios-simulator-idb-companion.md`. Change its title to `# FORK-0001: …`.
6. Make the 4 new fork files from Section 4.3. Move the code out of the old versions of `core/screenshot.ts`, `runtime.ts`, `runtime-snapshot.ts` and `lifecycle.ts` (read them with `git show perf/ios-simulator-control:<path>`). Add the held environment to `runtime-hold.ts`. Add `withLocalSimulatorAccelerator` to `simulator-native/interactor.ts`.
7. Change the "(ADR 0042)" comments and the doc links from Section 2.4.
8. Change the import in `simulator-native/screenshot-idb.test.ts` from `../core/screenshot.ts` to `./screenshot-idb.ts` for `captureSimulatorScreenshotWithIdb`. Do not add a cancel case: note A was refused, so the case stays in the upstream test inside the fence.
9. Add the header line from Section 3.1 to each fork-owned file.
10. Run the gates for commit 1 (Section 7). Stage the new files before `pnpm check:layering`, because it reads only tracked files. Commit.
11. Make the guard and README change from Sections 2.2 and 2.3. Run the gates for commit 2. Commit.
12. Make the seams for rows 3 to 8, 12 and 18 on top of the `v0.22.0` text. Fence each edit (Section 3.2). Run the gates for commit 3. Commit.
13. Run `pnpm generate:reasons`. Commit only `website/docs/docs/error-reasons.md`.
14. Run the marker commands from Section 3.3. Run all gates from Section 7 on the head commit.
15. Update `SHOPEENATOR_INTEGRATION.md` (note D), `TECH_DESIGN.md` (seam list) and the PRD status in commit 1 with `git commit --fixup` and `git rebase --autosquash`, or in a fifth `docs(ios):` commit before commit 4.
16. Run the macOS smoke from `SHOPEENATOR_INTEGRATION.md` Section 4 on a Mac.
17. Ask the owner before you push. Push `fork/idb-accelerator`. Open it as a new fork PR or replace PR #1, as the owner chooses. Tag the old head as `archive/perf-ios-simulator-control`.

### 5.4 Rule for future work (G1 to G8 in GAP_ANALYSIS.md)

1. Put new logic in `packages/platform-apple/src/simulator-native/`.
2. If it needs an upstream call site, add one fenced call to a fork function.
3. If a fenced block in an upstream file grows past about 10 lines, move the logic to a fork file.
4. Do not add a port, a plugin registry or a new package.

## 6. Sync Playbook

This section replaces UPSTREAM_MAINTENANCE.md Section 6.

### 6.1 Cadence

- Sync after each upstream stable tag (`vX.Y.Z`). Upstream shipped 5 tags from 2026-11-26 to 2026-12-09, and `v0.22.0` on 2026-12-10.
- Do not sync to an untagged upstream `main`, except for a fix that the fork needs.
- Keep fork `main` equal to upstream `main`. Put fork work only on `fork/idb-accelerator`.
- Tag each verified fork build as `vX.Y.Z-idb.N`. Shopeenator pins this tag. **Not verified** that Shopeenator accepts this scheme.

### 6.2 Commands

```bash
# 1. Get the new upstream tag and main. Do not add a remote in a shared checkout.
TAG=v0.22.1   # the new upstream tag
git fetch --no-tags https://github.com/callstack/agent-device.git \
  "refs/tags/$TAG:refs/tags/$TAG" main:refs/remotes/callstack/main

# 2. Preview conflicts without a change to the worktree.
git merge-tree --write-tree --name-only fork/idb-accelerator "$TAG"

# 3. Move fork main (fast-forward only).
git switch main && git merge --ff-only callstack/main && git push origin main

# 4. Drop the generated commit, then rebase the fork stack onto the tag (do not merge).
git switch fork/idb-accelerator
git config rerere.enabled true
git reset --hard HEAD~1            # only if HEAD is the "regenerate error reasons" commit
git rebase "$TAG"

# 5. Make the generated commit again.
pnpm generate:reasons
git add website/docs/docs/error-reasons.md
git commit -m "chore(docs): regenerate error reasons"
```

### 6.3 How to resolve a conflict

1. Take the upstream side of the conflict.
2. Find the fork fence in the other side (`FORK(idb): begin`). Put the fenced block back at the same logical place.
3. If the begin line says `replaces \`…\``, check that the upstream line still has that form. If upstream changed it, change the fork line in the same way and update the begin line.
4. If upstream moved or deleted the code around a seam, put the call in the new place. Do not copy upstream logic into the fork file.
5. If upstream adds an ADR with a number that a fork ADR uses, do nothing. Fork ADRs have their own `FORK-` numbers.
6. Run the Section 3.3 commands. Every begin needs an end, and no changed upstream file may lack a marker.

### 6.4 Gates after a sync

Run all gates in Section 7.2. Run the macOS smoke before you make a `vX.Y.Z-idb.N` tag. The fork has no CI (`gh pr checks 1 -R wisnuprama/agent-device` reports no checks), so you run the gates on your machine.

## 7. Verification Gates

### 7.1 Commands

| Name | Command |
| --- | --- |
| Install | `pnpm install --frozen-lockfile` |
| Fork tests | `pnpm vitest run --project unit-core packages/platform-apple/src/simulator-native` |
| Apple runtime tests | `pnpm vitest run --project unit-core packages/platform-apple/src/core/__tests__/screenshot-boot-state-recovery.test.ts packages/platform-apple/src/core/__tests__/screenshot.test.ts packages/platform-apple/src/core/__tests__/screenshot-simulator-capture.test.ts packages/platform-apple/src/runtime.test.ts packages/platform-apple/src/runtime-snapshot.test.ts packages/platform-apple/src/lifecycle.test.ts packages/platform-apple/src/lifecycle-open-prewarm.test.ts packages/platform-apple/src/lifecycle-readied-device.test.ts packages/platform-apple/src/index.test.ts` |
| Root host tests | `pnpm vitest run --project unit-core src/platform-runtime-operation-host.test.ts src/platform-runtime-screen-recording-apple-simulator-host.test.ts src/platform-runtime-device-ready.test.ts` |
| Reason tables | `pnpm vitest run --project unit-core test/repo-guards/reason-tables.test.ts` |
| ADR citations | `pnpm check:adr-citations` |
| Layering | `pnpm check:layering` (stage new files first) |
| Lint | `pnpm lint` (`oxlint . --deny-warnings`) |
| Format | `pnpm format:check` (`oxfmt --check`) |
| Type check | `pnpm typecheck` (`tsc -b tsconfig.typecheck.json examples/sdk/tsconfig.json`) |
| Build | `pnpm build` (`tsdown`) |
| Reasons page is current | `pnpm generate:reasons && git diff --exit-code website/docs/docs/error-reasons.md` |
| Markers | the Section 3.3 commands |
| Production exports | `pnpm check:production-exports` (see risk 2) |
| Full unit tests | `pnpm test:unit` (before a tag) |
| Device smoke | `SHOPEENATOR_INTEGRATION.md` Section 4, on macOS (before a tag) |

### 7.2 Gates per step

| Step (Section 5.3) | Gates |
| --- | --- |
| 10 (commit 1) | Fork tests, Lint, Format, Type check, Layering |
| 11 (commit 2) | ADR citations. Also add a backticked path that does not exist (for example `packages/none.ts`) to the fork ADR, run the guard, and confirm that it fails. Then remove the path. This proves that the guard reads the `FORK-` file |
| 12 (commit 3) | Fork tests, Apple runtime tests, Root host tests, Lint, Format, Type check, Layering |
| 13 (commit 4) | Reasons page is current, Reason tables |
| 14 (head) | All gates except Device smoke |
| 16 | Device smoke |

### 7.3 Effort

| Work | Estimate |
| --- | --- |
| Steps 1 to 10: new branch, file moves, new fork files, headers | 3 hours |
| Steps 11 to 13: guard, README, seams, regenerate | 2 hours |
| Steps 14 and 15: all gates, fixes, doc updates | 2 hours |
| Step 16: macOS smoke | 2 hours on a Mac |
| Total | about 1 working day plus the Mac smoke |
| Each later sync with no conflict | 15 to 30 minutes plus gates |

## 8. Risks and Open Questions

### 8.1 Risks

1. **Trial rebase not done.** The claim "0 conflicts on `v0.22.0`" comes from the reverted edits. Nobody rebased the new stack yet. **Not verified.**
2. **Unused exports.** After the `./simulator-native` subpath is gone, the facade exports that only Shopeenator uses (for example `createSimulatorNativeController` and the stream types) have no in-repo consumer. `pnpm check:production-exports` (fallow) can report them. If it does, remove those exports or keep the subpath (note D). **Not verified.**
3. **Module state in the bundle.** `runtime-hold.ts` is loaded from `runtime.ts` and through `@agent-device/platform-apple/simulator`. The two paths must share one module instance in the `tsdown` output. Today `simulator-native/index.ts` already has this shape and works, but check the bundle once. **Not verified.**
4. **Formatter and fences.** `oxfmt` does not sort imports (`.oxfmtrc.json`), so fences around imports stay. A fence inside a method chain (rows 12 and 19) is a comment line. **Not verified** that `oxfmt` keeps it in place.
5. **Layering of the new re-export.** `pnpm check:layering` must accept 2 new names on `@agent-device/platform-apple/simulator`. No exact-export pin for this facade was found. **Not verified.**
6. **Note A (refused).** The fork keeps its cancel order, so the upstream test `screenshot-boot-state-recovery.test.ts` stays edited (+28 / -18) inside one fence. Expect a conflict there when upstream changes that test.
7. **Semantic merge risk from `v0.22.0`.** #5505 and #5507 add a snapshot during `open`. The fork records a fresh observation for the human handoff only in `runtime-snapshot.ts`. Check that the new `open` snapshot also counts. **Not verified.** This risk exists with or without this plan.

### 8.2 Open questions

1. Does Shopeenator use the sidecar binary or the embedded Bun import (note D)? No Shopeenator checkout is on this machine.
2. ~~Does the owner accept note A?~~ Decided 2026-12-11: refused.
3. Does keep-hot need its own companion warm if `open` already warms? If not, revert row 12 and row 18 too. Then 9 upstream files remain.
4. Must the fork PR #1 be replaced, or must a new fork PR be opened (step 17)?
