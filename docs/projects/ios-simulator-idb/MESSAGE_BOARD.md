# Message Board: iOS Simulator Bundled `idb_companion` Accelerator

**Tech Lead:** Antigravity (Gemini 4 Neon)  
**Worker Pool:** DeepSeek V4.1 Flash (`opencode` / `openrouter/deepseek/deepseek-v4.1-flash-1017`, `variant: high`), Claude Sonnet 5.5 (`claudeAgent`), Claude Opus 5.5 (`claudeAgent`)  
**Owner:** Wisnu  
**Branch:** `perf/ios-simulator-control` on `origin` (`git@github.com:wisnuprama/agent-device.git`)  
**PR:** [PR #1](https://github.com/wisnuprama/agent-device/pull/1) (base `main` at `fb315197c`, head: see the PR; validated at `9c941836d`)  
**References:** [PRD.md](./PRD.md) | [TECH_DESIGN.md](./TECH_DESIGN.md) | [SHOPEENATOR_INTEGRATION.md](./SHOPEENATOR_INTEGRATION.md) | [VALIDATION.md](./VALIDATION.md) | [ADR 0042](../../adr/0042-ios-simulator-idb-companion.md)

---

## Tech Lead Charter (Read First After Compaction)

### Goal
- Deliver a fast, smooth, Bun-compatible iOS Simulator control layer in `agent-device` using bundled Meta `idb_companion` for Wisnu's **Shopeenator** app (Tauri + Rust + Bun `bun build --compile` single-file executable).
- Current phase: implementation, Linux verification, and [PR #1](https://github.com/wisnuprama/agent-device/pull/1) are complete. Next phases are PR #1 CI/review follow-ups, macOS host verification (checklist below), and Shopeenator bundling integration.

### Role
- Act as **Tech Lead / Orchestrator**. Own architecture, task breakdown, contract alignment, integration review, verification, and final git/PR actions.
- Delegate bulk coding, test writing, and independent reviews to specialized workers with clear file boundaries. Fix small review findings directly without spawning a new delegate.

### Operating Rules
1. **Git and remotes:** Push only to `origin` (`wisnuprama/agent-device`). Never push or open PRs against upstream `callstack/agent-device` unless Wisnu asks.
2. **Model routing policy:**
   - **DeepSeek V4.1 Flash (`opencode`, `variant: high`):** Greenfield modules, unit and integration tests, mock servers, docs, and low-level protocol/wire audits.
   - **Claude Sonnet 5.5 (`claudeAgent`):** Wiring into complex existing codebase files and implementing targeted review fixes.
   - **Claude Opus 5.5 (`claudeAgent`):** Hard architecture design, cross-cutting invariants, and final adversarial safety review.
   - **Claude Haiku:** Available for lightweight/fast subtasks if needed.
3. **Engineering invariants (from ADR 0042 and `AGENTS.md`):**
   - Pure TypeScript `node:http2` gRPC + zero-dependency Protobuf v3 codec. No Python `fb-idb`, no native C++ `@grpc/grpc-js`, no runtime `.proto` reads. Must compile cleanly under `bun build --compile`.
   - `AGENT_DEVICE_IOS_SIMULATOR_BACKEND` defaults to `auto` (`idb` / `xctest` / `auto`); `AGENT_DEVICE_IDB_TRANSPORT` defaults to `auto` (`tcp` on Bun, `uds` on Node.js).
   - Keep `apple/snapshot-bridge` as primary AX reader. Keep `simctl` + XCTest as typed fallback only when `dispatched === 'no'` and the operation was not canceled or revoked by human control (`human_has_control`).
   - Use typed error reasons and details. Never match error text. Keep `packages/platform-apple/src/simulator-native/` isolated behind the `./simulator-native` facade and registered in layering policy.
   - Do not run `git stash` (shared across worktrees). Stage new tracked files before running layering scans.
4. **Communication and workflow:**
   - Reply to Wisnu in Simplified Technical English (`~/household/rules/simple-english.md`).
   - Do not wait for CI unless Wisnu asks to babysit a PR.
   - Before major development starts on a new phase, present the plan for Wisnu to review when architecture or scope changes.
   - Keep `PRD.md`, `TECH_DESIGN.md`, and this `MESSAGE_BOARD.md` updated as the source of truth across compactions.

---

## Key Decisions Log

| # | Date | Decision | Rationale |
| --- | --- | --- | --- |
| D1 | 2026-12-10 | Use bundled Meta `idb_companion` instead of custom Objective-C CoreSimulator/Indigo helpers | Shopeenator (Tauri/Rust) distributes a signed macOS app bundle and can bundle `idb_companion`. Upstream 2026 `facebook/idb` already supports CoreSimulator, DTUHID/Indigo, IOSurface screenshots, H.264/MJPEG streams, native `.mp4` recording, and iPhone Duo displays. |
| D2 | 2026-12-10 | Pure TypeScript `node:http2` gRPC + zero-dependency Protobuf v3 codec | Zero Python runtime, zero native C++ gRPC addons, zero runtime `.proto` file reads. Bundles cleanly in `bun build --compile`. |
| D3 | 2026-12-10 | Dual transport (`tcp` loopback `127.0.0.1:0` and `uds` `--grpc-domain-sock`) with `auto` choosing `tcp` on Bun and `uds` on Node.js | Guarantees full `node:http2` compatibility in Bun single-file executables while supporting UDS on Node.js. |
| D4 | 2026-12-10 | Keep `apple/snapshot-bridge` unchanged for AX snapshots and keep `simctl` + XCTest as typed fallback | Preserves ADR 0004 / ADR 0038 presentation parity and ADR 0005 / ADR 0011 interaction safety. |
| D5 | 2026-12-10 | Default `AGENT_DEVICE_IOS_SIMULATOR_BACKEND=auto` | Activates automatically when `idb_companion` is bundled/installed on macOS; zero regression when absent or on Linux. |

---

## Wave Status & Task Board

### Wave 1 — Foundation Modules & ADR (Done)
| Task | Owner | Files | Status | Thread Link |
| --- | --- | --- | --- | --- |
| Wave 1A: Config, errors, protobuf v3, HTTP/2 gRPC, `idb.proto` codecs | DeepSeek V4.1 Flash | `packages/platform-apple/src/simulator-native/{backend-config,errors,protobuf,grpc-http2,idb-proto}.ts` | Done | [Wave 1A](t3-thread://v2/30d1a160-f834-4b09-928c-ed1aa09fc899/thread:delegated-task:command%3Amcp%3A65acbe80-fa10-4313-927c-0e3a04b4d4f2%3Adelegate-task%3A9c9708d3-6eb5-4e7b-83d8-d98ef923b4e9) |
| Wave 1B: Control arbitration, Bun-safe IDB binary discovery, bundle script | DeepSeek V4.1 Flash | `packages/platform-apple/src/simulator-native/{arbitration,idb-binary}.ts`, `scripts/bundle-idb-companion.sh` | Done | [Wave 1B](t3-thread://v2/30d1a160-f834-4b09-928c-ed1aa09fc899/thread:delegated-task:command%3Amcp%3A65acbe80-fa10-4313-927c-0e3a04b4d4f2%3Adelegate-task%3Ab830156f-f6e6-4658-90b3-f3975f87b2af) |
| Wave 1C: Architecture Decision Record 0042 | DeepSeek V4.1 Flash | `docs/adr/0042-ios-simulator-idb-companion.md`, `docs/adr/README.md` | Done | [Wave 1C](t3-thread://v2/30d1a160-f834-4b09-928c-ed1aa09fc899/thread:delegated-task:command%3Amcp%3A65acbe80-fa10-4313-927c-0e3a04b4d4f2%3Adelegate-task%3A9e0ecb2e-3edd-415d-985b-6d86b410aacc) |

### Wave 2 — Companion Manager, Client, Stream, Recording & Wave 1 Unit Tests (Done)
| Task | Owner | Planned Files | Status |
| --- | --- | --- | --- |
| Wave 2A: Companion manager, IDB client, live stream, recording, controller index | DeepSeek V4.1 Flash | `packages/platform-apple/src/simulator-native/{companion-manager,idb-client,stream,recording,index}.ts` | Done |
| Wave 2B: Wave 1 unit tests | DeepSeek V4.1 Flash | `packages/platform-apple/src/simulator-native/{backend-config,protobuf,grpc-http2,idb-proto,arbitration,idb-binary}.test.ts` | Done (188/188 passed) |

### Wave 3 — Runtime Integration & End-to-End HTTP/2 Mock Tests (Done)
| Task | Owner | Planned Files | Status |
| --- | --- | --- | --- |
| Wave 3A: Interactor adapter, screenshot fast path, recording host, pre-warm, runtime shutdown, facade export | Claude Sonnet 5.5 + Tech Lead | `packages/platform-apple/src/simulator-native/interactor.ts`, `packages/platform-apple/src/simulator-native-facade.ts`, `packages/platform-apple/package.json`, `packages/platform-apple/src/{interactor,runtime,lifecycle}.ts`, `packages/platform-apple/src/core/screenshot.ts`, `src/platform-runtime-apple-automation-keep-hot.ts`, `src/platform-runtime-operation-host.ts`, `src/platform-runtime-screen-recording-apple-{host,simulator-host}.ts` | Done |
| Wave 3B: Real HTTP/2 mock `idb_companion` integration test suite (TCP + UDS) | DeepSeek V4.1 Flash | `packages/platform-apple/src/simulator-native/{mock-idb-server.fixtures,companion-manager,idb-client,stream,recording}.test.ts` | Done (64/64 passed) |
| Wave 3C: Interactor & screenshot IDB integration tests | DeepSeek V4.1 Flash | `packages/platform-apple/src/simulator-native/{interactor,screenshot-idb}.test.ts` | Done (37/37 passed) |

### Wave 4 — Linux Validation & Independent Code Review (Done)
| Task | Owner | Scope | Status |
| --- | --- | --- | --- |
| Linux verification suite | Tech Lead | 12/12 Vitest files (289/289 passed), `oxlint` (0/0), `oxfmt --check` (clean), `tsdown` build (clean), layering & repo guards (all passed), `tsc -b` (0 errors in our files) | Done |
| Independent wire & Bun review | DeepSeek V4.1 Flash (`role: review`) | Found 1 CRITICAL (undrained stderr deadlock), 1 HIGH (strict proto3 enum decode), 4 MEDIUM (`grpc-http2` trailers/end & truncated frame, recording `onMessage`, `bundle-idb-companion.sh` re-signing, Bun CI), 6 LOW | Done |
| Independent safety & integration review | Claude Opus 5.5 (`role: review`) | Found 1 CRITICAL (C1 canceled mutation falling back to XCTest), 5 HIGH (shared singleton/shutdown, failed-start cooldown, `longPress` 800ms default, unverified `type`, human-control ownership doc), 10 MEDIUM, 6 LOW | Done |

### Wave 5 — Review Fixes & Final Verification (Done)
| Task | Owner | Scope | Status |
| --- | --- | --- | --- |
| Wave 5A: Wire, gRPC, stderr drain, cooldown, DEVELOPER_DIR key, recording, bundle script | DeepSeek V4.1 Flash | `protobuf.ts`, `idb-proto.ts`, `grpc-http2.ts`, `companion-manager.ts`, `idb-client.ts`, `recording.ts`, `bundle-idb-companion.sh`, and their tests | Done (194/194 passed) |
| Wave 5B: C1 abort safety, H1/H3/H4, arbitration stale-observation race, interactor/screenshot/runtime, ADR 0042 | Claude Sonnet 5.5 | `errors.ts`, `arbitration.ts`, `index.ts`, `interactor.ts`, `simulator-native-facade.ts`, `core/screenshot.ts`, `runtime.ts`, ADR 0042, and their tests | Done (132/132 passed) |
| Final Linux verification sweep | Tech Lead | 42/42 Vitest files (716/716 passed: 344 simulator-native + Apple runtime + repo guards), 108/108 layering tests, `oxlint` (0/0), `oxfmt --check` (clean), `tsc -b` (0 errors in our files), `bash -n` (clean), `tsdown` build (clean) | Done |

### Wave 6 — Pre-Mac Adversarial Audit (3x Claude Opus 5.5 Medium) (Done)
| Task | Owner | Findings Summary | Status | Thread Link |
| --- | --- | --- | --- | --- |
| Hunter 1: Architecture & System Design | Claude Opus 5.5 (`medium`) | 2 CRITICAL (broken recording `markers` seam, orphaned companions/multi-daemon collision), 5 HIGH (unwired Shopeenator seams & duplicate human-control hold, `snapshot-bridge` misses `recordFreshObservation`, unauthenticated Bun TCP, no steady-state Xcode circuit breaker, notarization bundle layout), 7 MEDIUM, 4 LOW | Done | [Hunter 1](t3-thread://v2/30d1a160-f834-4b09-928c-ed1aa09fc899/thread:delegated-task:command%3Amcp%3A430dd0d7-8c34-4277-8831-1e849234e2dc%3Adelegate-task%3A1cd4bca7-0c0c-46d6-827f-2a2898015d57) |
| Hunter 2: Deep Bug & Protocol Audit | Claude Opus 5.5 (`medium`) | Verified CLI flags, ready JSON, all 12 gRPC paths & protobuf layout match real Meta `idb` `main`. Found 3 HIGH (`setOrientation` fails on `UNOBSERVABLE`/`UNSPECIFIED`, first `connect` failure fails hard instead of falling back, `pinch`/`shake` fail hard on Homebrew v1.1.8), 4 MEDIUM (v1.1.8 TCP binds `::` LAN-wide on Bun, recording start window / `simctl` overlap, fixed 15 s HID timeout), 5 LOW | Done | [Hunter 2](t3-thread://v2/30d1a160-f834-4b09-928c-ed1aa09fc899/thread:delegated-task:command%3Amcp%3A430dd0d7-8c34-4277-8831-1e849234e2dc%3Adelegate-task%3A6ec5c8de-5403-4ad1-829e-8bc799f4e9a9) |
| Hunter 3: Regression Audit | Claude Opus 5.5 (`medium`) | 1 CRITICAL (native recording breaks every `record start`), 5 HIGH (first `connect` failure, native taps skip foreground/liveness/stabilization guards, `tap`→`type` stale witness types into wrong field, Homebrew v1.1.8 `pinch`/`shake`, cold-boot warm trips 30 s cooldown), 6 MEDIUM (55 s screenshot worst case, remote simulator screenshot local spawn, `pressSeries` parity, foldable taps, env-dependent tests, post-shutdown warm), 5 LOW. Confirmed 3 `tsc` errors are pre-existing on `main`. | Done | [Hunter 3](t3-thread://v2/30d1a160-f834-4b09-928c-ed1aa09fc899/thread:delegated-task:command%3Amcp%3A430dd0d7-8c34-4277-8831-1e849234e2dc%3Adelegate-task%3A53fd1e8a-5043-4131-8589-5a0af2df7533) |

### Wave 7 & Wave 8 — Option #1 Audit Fixes, Shopeenator Handoff Doc & Final Opus Review (Done)
| Task | Owner | Scope | Status | Thread Link |
| --- | --- | --- | --- | --- |
| Track 7A: Core protocol, companion manager, client, stream, recording, binary & bundle script | DeepSeek V4.1 Flash (`high`) | `detached: false` + unref, `closed` guard, stale UDS dir sweep, TCP loopback `grpc_bind_addresses` enforcement, first `connect` failure wrap, no-cooldown `warm()`, shared startup deadline, 5 s `binaryNotFound` cache, v1.1.8 `pinch`/`shake` fallback, dynamic HID timeout, default `fps: 30`, stream signal detach, Node binary guard, notarization `Helpers/` + `Frameworks/` + `--entitlements` bundle script | Done | [Track 7A](t3-thread://v2/30d1a160-f834-4b09-928c-ed1aa09fc899/thread:delegated-task:command%3Amcp%3Aed309114-cc4c-4800-b294-c503e133317c%3Adelegate-task%3A5bb0b1aa-a101-48ce-8915-ed1b10aa557b) |
| Track 7B: Runtime, interactor parity, screenshot, recording host, lifecycle & circuit breaker | Claude Sonnet 5.5 (`medium`) | Restored `simctl recordVideo` on simulator recording host (`markers` regression test), `isSafeToFallbackToXctest` guard on facade recording, `xctest` ignores bad transport, pool-close warm guard, 3-failure per-family degradation circuit breaker, `setOrientation` accepts `APPLIED`/`UNOBSERVABLE`/`UNSPECIFIED`, `focus` on runner, foldable pointer routing, `pressPoint` jitter/interval gate, exhaustive `Interactor` map, `runtime-snapshot.ts` observation epoch, post-boot/post-launch warm timing, `auto` screenshot 2.5 s/5 s budget + remote skip + consistent cancellation | Done | [Track 7B](t3-thread://v2/30d1a160-f834-4b09-928c-ed1aa09fc899/thread:delegated-task:command%3Amcp%3Aed309114-cc4c-4800-b294-c503e133317c%3Adelegate-task%3A9d1d11c3-62f4-4c29-b242-88cb15291e5c) |
| Track 7C: Shopeenator & standalone integration handoff docs | DeepSeek V4.1 Flash (`high`) | Created `SHOPEENATOR_INTEGRATION.md` covering deferred item #2 (`LeaseRegistry` unification, Rust stream route, durable process ownership, native recording seam) + macOS notarization playbook; updated `TECH_DESIGN.md` and `ADR 0042` | Done | [Track 7C](t3-thread://v2/30d1a160-f834-4b09-928c-ed1aa09fc899/thread:delegated-task:command%3Amcp%3Aed309114-cc4c-4800-b294-c503e133317c%3Adelegate-task%3Ad8a67e12-1497-4b24-a8ed-96152415aad5) |
| Wave 8: Independent review & Tech Lead polish | Claude Opus 5.5 (`medium`) + Tech Lead | Zero blockers; caught 4 SHOULD_FIX items (caller timeout must not kill shared startup, `Helpers/idb_companion` discovery paths + Bun bundle text, sticky rejected-TCP-binary cache, decouple initiator signal from shared error classification) + empty screenshot breaker NIT. All fixed and re-verified by Tech Lead. | Done | [Wave 8 Review](t3-thread://v2/30d1a160-f834-4b09-928c-ed1aa09fc899/thread:delegated-task:command%3Amcp%3Afe0cd6cb-b4c0-446b-bf3e-a5e87c09b46f%3Adelegate-task%3Adac64552-437f-4278-a3e4-735727a80887) |

---

## Mac Host Verification Checklist (For Later on macOS)

- [ ] Run `./scripts/bundle-idb-companion.sh --dest vendor/idb` on macOS with `idb_companion` installed (verify ad-hoc re-sign and `--version` smoke check).
- [ ] Compile Shopeenator / `agent-device` with `bun build --compile` and verify `resolveIdbCompanionBinary` locates bundled `idb_companion` and Bun `node:http2` works cleanly over loopback TCP (`--grpc-bind-address 127.0.0.1 --grpc-port 0`).
- [ ] Verify `AGENT_DEVICE_IOS_SIMULATOR_BACKEND=idb` with a booted iOS Simulator (both default set and `--ios-simulator-device-set`).
- [ ] Benchmark `screenshot` latency (`idb` vs `xctest`/`simctl`).
- [ ] Verify `video_stream` (`H264` and `MJPEG`) first-frame time (< 2 s), sustained 45–60 fps during scroll animation, `setFramesWanted` backpressure, and 0% idle CPU after `stop`.
- [ ] Verify `record` `.mp4` output and non-contention with CoreSimulator.
- [ ] Run differential interaction tests (`tap`, `doubleTap`, `press --count 3`, `longpress`, `swipe`, `pinch`, `home`, `appSwitcher`, `rotate`) comparing `idb` vs `xctest` outcomes. Specifically confirm `landscape-left` vs `landscape-right` orientation mapping parity between `idb` and XCTest!
- [ ] Verify foldable iPhone Duo display inventory and orientation behavior.

---

## Handoff Notes

- 2026-12-10 18:03: Created PRD, Tech Design, and Message Board docs in `docs/projects/ios-simulator-idb/`. Wave 1A, 1B, and 1C DeepSeek V4.1 Flash agents started in parallel.
- 2026-12-10 21:40: Completed Waves 1–5 (13 agents total, $0.6139 exact OpenRouter spend on DeepSeek V4.1 Flash; Antigravity and Claude on subscription). Passed 716/716 Vitest tests (344 new `simulator-native`), 108/108 layering tests, `oxlint`, `oxfmt`, and `tsdown`. Committed `a2f5998ad` and `ebed4fd46`, pushed `perf/ios-simulator-control` to `wisnuprama/agent-device`, and opened + linked [PR #1](https://github.com/wisnuprama/agent-device/pull/1).
- 2026-12-10 21:57: Added Tech Lead Charter (Goal, Role, Operating Rules, Model Routing) to this file ahead of `/compact`.
- 2026-12-10 22:12: Completed Wave 6 audit (3x Claude Opus 5.5 `medium`: Architecture, Bug/Protocol, Regression). Protocol wire layout verified clean against real Meta `idb` `main`; triaged 3 P0 blockers, 8 P1 high findings, and 5 P2 medium findings.
- 2026-12-10 22:50: Completed Wave 7 fixes (Option #1: all P0/P1/P2 bugs & regressions fixed; deferred item #2 documented in `SHOPEENATOR_INTEGRATION.md`) and Wave 8 independent Claude Opus 5.5 review (resolved all 4 SHOULD_FIX items + NITs). Ready for macOS host verification and Shopeenator integration.
