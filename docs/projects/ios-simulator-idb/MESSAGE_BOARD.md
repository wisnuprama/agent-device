# Message Board: iOS Simulator Bundled `idb_companion` Accelerator

**Tech Lead:** Antigravity (Gemini 4 Neon)  
**Workers:** DeepSeek V4.1 Flash (`opencode` / `openrouter/deepseek/deepseek-v4.1-flash-1017`, `variant: high`)  
**Branch:** `perf/ios-simulator-control`  
**References:** [PRD.md](./PRD.md) | [TECH_DESIGN.md](./TECH_DESIGN.md)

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

### Wave 3 — Runtime Integration & End-to-End HTTP/2 Mock Tests (In Progress)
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

- 2026-12-10 18:03: Created PRD, Tech Design, and Message Board docs in `docs/projects/ios-simulator-idb/`. Wave 1A, 1B, and 1C DeepSeek V4.1 Flash agents are running in parallel.
