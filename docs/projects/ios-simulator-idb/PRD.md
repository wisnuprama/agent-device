# PRD: Fast iOS Simulator Control via Bundled `idb_companion`

**Status:** Implementation complete on Linux. Waiting for macOS host verification.  
**Last Updated:** 2026-12-11  
**Pull Request:** [wisnuprama/agent-device#1](https://github.com/wisnuprama/agent-device/pull/1) (head: see the PR; the branch was validated at `9c941836d`)  
**Branch:** `perf/ios-simulator-control`  
**Related:** [Shopeenator Integration Guide](./SHOPEENATOR_INTEGRATION.md) | [TECH_DESIGN.md](./TECH_DESIGN.md) | [MESSAGE_BOARD.md](./MESSAGE_BOARD.md) | [Gap Analysis vs Claude Desktop](./GAP_ANALYSIS.md) | [Validation of the work](./VALIDATION.md) | [ADR 0042](../../adr/0042-ios-simulator-idb-companion.md)  
**Distribution Target:** Shopeenator desktop app (Tauri + Rust + Bun single-file executable) and standard `agent-device` CLI / MCP / SDK.

## 0. Current Status

| Area | State |
| --- | --- |
| Implementation (Waves 1 to 8) | Done. Merged into PR #1. |
| Linux verification | Done. 542/542 Vitest tests, 48/48 layering tests, `oxlint`, `oxfmt`, `tsc -b`, `tsdown`. |
| Independent reviews | Done. DeepSeek V4.1 Flash wire review, Opus 5.5 safety review, three Opus 5.5 audits (architecture, bugs, regressions), Opus 5.5 final review. All P0, P1, and P2 findings are fixed. |
| macOS host verification | Not started. The next agent follows [MAC_FOLLOWUP.md](./MAC_FOLLOWUP.md), which includes the checklist in [section 5](#5-acceptance-criteria) and the [Mac host bring-up sequence](./SHOPEENATOR_INTEGRATION.md#4-mac-host-bring-up-verification-sequence). |
| Shopeenator integration | Deferred. Follow the [Shopeenator Integration Guide](./SHOPEENATOR_INTEGRATION.md). |
| Further hot-path work | Partly started on 2026-12-11: runner demand follows the companion, the HID budget is 3 s, and `type` has a confirmed native path with a read-back. The Mac checks in [MAC_FOLLOWUP.md](./MAC_FOLLOWUP.md) come first. See the [Gap Analysis vs Claude Desktop](./GAP_ANALYSIS.md) (G1 to G8). |

**Goals that are only partly done (deferred to Shopeenator integration):**

- **Goal 3 (live display feed):** The stream controller works in the daemon. There is no HTTP or WebSocket route for the Shopeenator Rust host yet. See [Integration Guide 2.B](./SHOPEENATOR_INTEGRATION.md#2b-expose-the-live-video-stream-to-the-shopeenator-rust-and-tauri-ui).
- **Goal 5 (native recording):** The recording helper exists. The `record start` host still uses `simctl recordVideo` because it gives durable markers. See [Integration Guide 2.D](./SHOPEENATOR_INTEGRATION.md#2d-native-recording-needs-a-durable-identity-seam).
- **Goal 6 (arbitration):** The arbitrator works in the daemon. It is not yet unified with the daemon hold API (`/admin/human-control/holds`) in one `LeaseRegistry`. See [Integration Guide 2.A](./SHOPEENATOR_INTEGRATION.md#2a-unify-the-human-control-lease-with-the-daemon-leaseregistry).
- **Goal 1 (persistent companion):** Companions are owned by one daemon process. Durable process records and sharing across daemons are not done. See [Integration Guide 2.C](./SHOPEENATOR_INTEGRATION.md#2c-durable-process-ownership-and-multi-daemon-sharing).
- **Goal 7 (Bun and Tauri compatibility):** The runtime finds an old or user-installed `idb_companion` (for example Homebrew v1.1.8) only when calls fail. Shopeenator must check the companion version and capabilities during first setup. See [Integration Guide 2.E](./SHOPEENATOR_INTEGRATION.md#2e-companion-compatibility-check-during-first-setup).

## 1. Problem Statement

Current local iOS Simulator control in `agent-device` has high per-action and display overhead compared to Claude Desktop's `claude-ios-sim` native sidecar:

- **Screenshots** spawn `xcrun simctl io <udid> screenshot` per capture (~250 to 600 ms). Shopeenator's Live Device preview polls PNG screenshots every 700 ms (~1.4 fps ceiling).
- **Interactions** (tap, double-tap, press series, long press, swipe, drag, pinch, home, rotate) route through the XCTest runner (`xcodebuild`), paying 3 to 10 s cold start, `uptime` preflights, and XCTest main-thread dispatch overhead.
- **Screen recording** spawns `xcrun simctl io <udid> recordVideo`, which contends with CoreSimulator's exclusive recorder lock.
- **Human and agent sharing** lacks a transport-level lease state machine to prevent overlapping pointer or keyboard mutations.

## 2. Goals

1. **Pre-warmed persistent native control:** Keep one `idb_companion` sidecar warm per local iOS Simulator across commands, pre-warmed during `keepHot` and `open`.
2. **Fast screenshots:** Capture simulator screenshots directly via `idb_companion` framebuffer with zero `simctl` subprocess on the hot path.
3. **Smooth live display feed:** Provide a continuous `H264` / `MJPEG` video stream API with `setFramesWanted` backpressure and clean stop/idle cleanup (target 45 to 60 fps in Shopeenator Live Device UI).
4. **Low-latency HID interactions:** Route coordinate taps, press series, long press, swipe, drag, pinch, home, app switcher, lock screen, shake, orientation, and ASCII `HIDText` through persistent `idb_companion` HID.
5. **Native video recording:** Support `.mp4` recording through `idb_companion` `/idb.CompanionService/record` without holding `simctl recordVideo`'s lock.
6. **Human and agent control arbitration:** Enforce explicit `agent` / `human` / `handoff` lease states per UDID with typed `human_has_control` refusals and fresh-observation enforcement on resume.
7. **Bun single-file executable and Tauri compatibility:** Zero Python runtime, zero native C++ gRPC addons, zero runtime `.proto` file reads, and automatic binary lookup beside compiled executables.
8. **Zero semantic regressions:** Preserve `agent-device` selectors, refs, ADR 0011 guarantees, existing `apple/snapshot-bridge` AX snapshots (ADR 0004 / ADR 0038), physical devices, tvOS, macOS, and typed fallbacks to `simctl` and XCTest.

## 3. Non-Goals

- Do not maintain custom reverse-engineered Objective-C CoreSimulator or Indigo HID structs; delegate Apple private framework maintenance to Meta's MIT-licensed `idb_companion`.
- Do not replace `apple/snapshot-bridge` for regular or raw Simulator AX snapshots.
- Do not remove the XCTest runner or `simctl` fallback paths.
- Do not change public CLI command names, MCP tool contracts, or ADR 0011 pre-dispatch guards.

## 4. Configuration Surface

| Environment Variable | Values | Default | Behavior |
| --- | --- | --- | --- |
| `AGENT_DEVICE_IOS_SIMULATOR_BACKEND` | `auto`, `idb`, `xctest` | `auto` | `auto` uses `idb_companion` when present on local iPhone/iPad Simulators with transparent fallback. `idb` explicitly selects `idb_companion` (with semantic XCTest fallback). `xctest` disables `idb_companion`. |
| `AGENT_DEVICE_IDB_COMPANION_BIN` | Absolute path | Unset | Explicit path to bundled `idb_companion` executable (used by Shopeenator Tauri/Rust). Missing path fails with `TOOL_MISSING`. |
| `AGENT_DEVICE_IDB_TRANSPORT` | `auto`, `tcp`, `uds` | `auto` | `auto` selects loopback `tcp` (`127.0.0.1:0`) under Bun and `uds` (`--grpc-domain-sock`) under Node.js. |

## 5. Acceptance Criteria

### Linux Host (Done)
- Complete pure-TypeScript protobuf v3 + `node:http2` gRPC client matching Meta `facebook/idb/main/proto/idb.proto`.
- Complete companion manager, binary discovery (Bun `$bunfs`-safe), live stream controller, control arbitrator, native recording helper, interactor adapter, screenshot fast path, pre-warming, and shutdown wiring.
- Real `node:http2` mock `idb_companion` harness in Vitest testing both TCP and UDS transports, all RPCs, stream backpressure, crash recovery, arbitration refusals, and XCTest fallback safety (`dispatched: 'no'` vs `'unknown'`).
- TypeScript typecheck, `oxlint`, `oxfmt`, `check:layering`, `tsdown` build, and ADR citation guard all pass.
- Independent DeepSeek V4.1 Flash and Claude Opus 5.5 code reviews completed and all findings fixed.

### Mac Host (Not Started)
- Stage bundled `idb_companion` with `scripts/bundle-idb-companion.sh` (see [Integration Guide section 3](./SHOPEENATOR_INTEGRATION.md#3-macos-bundling-bun-single-file-executable-and-notarization-playbook)) and verify `bun build --compile` executable resolves it cleanly.
- Measure first-frame latency (< 2 s), sustained live stream rate (45 to 60 fps during animation), idle CPU restoration on stream stop, screenshot latency vs `simctl`, and median touch-to-pixel latency (< 150 ms).
- Run differential tests comparing `AGENT_DEVICE_IOS_SIMULATOR_BACKEND=idb` vs `xctest` on the same arm64 Mac, Xcode, app, and interaction trace (including foldable iPhone Duo display handling and scoped `--ios-simulator-device-set`).
