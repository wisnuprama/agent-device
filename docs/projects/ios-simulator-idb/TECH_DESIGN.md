# Technical Design: Bundled `idb_companion` Accelerator for iOS Simulators

**Companion PRD:** [PRD.md](./PRD.md)  
**Tracking Board:** [MESSAGE_BOARD.md](./MESSAGE_BOARD.md)  
**ADR:** [0042-ios-simulator-idb-companion.md](../../adr/0042-ios-simulator-idb-companion.md)

## 1. Architecture Overview

```text
Shopeenator (Tauri / Rust + Bun compiled executable) / agent-device CLI / MCP / SDK
        |
        v
Daemon + Sessions + Selectors + Refs + ADR 0011 Pre-Dispatch Guards
        |
        v
@agent-device/platform-apple/simulator-native
  |-- backend-config.ts       (AGENT_DEVICE_IOS_SIMULATOR_BACKEND, AGENT_DEVICE_IDB_TRANSPORT)
  |-- idb-binary.ts           (Bun-safe executable-adjacent + project + Homebrew + PATH lookup)
  |-- protobuf.ts             (zero-dependency Protobuf v3 wire reader/writer)
  |-- grpc-http2.ts           (node:http2 gRPC unary, clientStream, bidiStream over TCP or UDS)
  |-- idb-proto.ts            (exact Meta facebook/idb/main proto/idb.proto codecs)
  |-- companion-manager.ts    (per-simulator persistent idb_companion process + HTTP/2 pool + prewarm)
  |-- idb-client.ts           (typed high-level CompanionService RPC methods)
  |-- stream.ts               (VideoStream controller with setFramesWanted backpressure & idle stop)
  |-- arbitration.ts          (per-UDID agent / human / handoff lease state machine)
  |-- recording.ts            (native /idb.CompanionService/record .mp4 controller)
  |-- interactor.ts           (accelerated Interactor wrapper with strict ADR 0005/0011 fallback)
  +-- index.ts                (unified SimulatorNativeController singleton/factory)
        |
        +---> Bundled idb_companion (persistent per-simulator macOS sidecar)
        +---> Existing apple/snapshot-bridge (unchanged local Simulator AX bridge)
        +---> Existing simctl + XCTest runner (typed fallback + physical/tvOS/macOS)
```

## 2. Bun Single-File Executable (`bun build --compile`) Requirements

1. **Pure TypeScript, zero native addons:** Uses only Node.js built-ins (`node:http2`, `node:net`, `node:buffer`, `node:fs/promises`, `node:path`, `node:crypto`) and existing workspace packages. No `@grpc/grpc-js` native bindings and no runtime `.proto` file loading.
2. **Transport selection (`AGENT_DEVICE_IDB_TRANSPORT`):**
   - `tcp`: spawns `idb_companion --grpc-bind-address 127.0.0.1 --grpc-port 0`, parses `{"grpc_port": N}` from stdout, and connects via `http2.connect('http://127.0.0.1:' + port)`. Works identically in Bun and Node.js.
   - `uds`: spawns `idb_companion --grpc-domain-sock <socketPath>`, waits for stdout readiness JSON (`grpc_path`) or socket connectability, and connects via `http2.connect('http://localhost', { createConnection: () => net.createConnection({ path: socketPath }) })`.
   - `auto` (default): picks `tcp` when running under Bun (`globalThis.Bun !== undefined`) and `uds` under Node.js.
3. **Bun `$bunfs`-safe binary discovery (`idb-binary.ts`):**
   - Order: `AGENT_DEVICE_IDB_COMPANION_BIN` -> executable-adjacent Tauri/Bun bundle paths (`<execDir>/idb_companion`, `<execDir>/idb/bin/idb_companion`, `<execDir>/../Helpers/idb_companion`, `<execDir>/../Resources/idb/bin/idb_companion`, `<execDir>/../Resources/idb_companion`) -> `findProjectRoot()` (guarded with `try/catch` for `$bunfs`) -> `/opt/homebrew/bin/idb_companion`, `/usr/local/bin/idb_companion` -> `PATH`.

## 3. `idb_companion` Process Lifecycle

Startup flags per `(udid, simulatorSetPath)`:
```text
idb_companion \
  --udid <udid> \
  [--device-set-path <simulatorSetPath>] \
  --only simulator \
  --terminate-offline 1 \
  --idle-shutdown-time 300 \
  --log-level info \
  (--grpc-bind-address 127.0.0.1 --grpc-port 0 | --grpc-domain-sock <path>)
```

- **Readiness:** Parse newline-delimited JSON from stdout (`grpc_port` or `grpc_path`), open persistent `GrpcHttp2Client`, call `/idb.CompanionService/connect`, and cache `CompanionInfo` (including `hidText`, `screenshotAppContext`).
- **Pre-warming:** Triggered asynchronously in `keepHot` (`src/platform-runtime-apple-automation-keep-hot.ts`) and `open` (`packages/platform-apple/src/lifecycle.ts`). Never blocks `open` if unavailable.
- **Crash recovery:** Process exit or HTTP/2 session close removes the cached session; the next request lazily restarts it.
- **Shutdown:** `createApplePlatformRuntime().shutdown()` closes all HTTP/2 clients, sends `SIGTERM` (then `SIGKILL` after grace) to managed companion processes, and removes created Unix socket files.

## 4. Exact `proto/idb.proto` RPC Mapping

Pinned to Meta `facebook/idb` (`main`, 2026):

| Operation | gRPC Path | Request / Response Notes |
| --- | --- | --- |
| Connect | `/idb.CompanionService/connect` | `ConnectRequest` -> `ConnectResponse { companion: CompanionInfo }` (field 13 `hid_text`) |
| Describe | `/idb.CompanionService/describe` | `TargetDescriptionRequest` -> `TargetDescriptionResponse` (field 11 `repeated Display displays`) |
| Screenshot | `/idb.CompanionService/screenshot` | `ScreenshotRequest` (`format`, `compression_quality`, `crop`, `scale_factor`/`fit`, `unit`) -> `ScreenshotResponse` (`image_data`, `image_format`, `destination`, `source`, `screen_scale`) |
| Live Stream | `/idb.CompanionService/video_stream` | Bidi stream: `VideoStreamRequest.Start` (`fps`, `format: H264|MJPEG|RBGA|MINICAP|I420`, `compression_quality`, `scale_factor`, `avg_bitrate`, `key_frame_rate`) -> `VideoStreamResponse { payload.data }`; stops via `VideoStreamRequest.Stop` + half-close |
| Recording | `/idb.CompanionService/record` | Bidi stream: `RecordRequest.Start` (`file_path`, `fps`, `scale_factor`, `avg_bitrate`, `key_frame_rate`) -> stops via `RecordRequest.Stop` + awaits final response |
| HID Input | `/idb.CompanionService/hid` | Client stream of `HIDEvent` (`press` touch/button/key DOWN/UP, `swipe`, `delay`, `pinch`, `orientation`, `shake`, `hinge` field 8, `text` field 9) -> `HIDResponse` |
| Orientation | `/idb.CompanionService/set_orientation` | `SetOrientationRequest { orientation, confirm: true }` -> `SetOrientationResponse { confirmation }` |
| Lock Screen | `/idb.CompanionService/lock_screen` | `LockScreenRequest { action: STATE|LOCK|UNLOCK }` -> `LockScreenResponse { locked }` |

## 5. Routing and Strict Fallback Safety Contract

| Action | Native `idb_companion` Path | Fallback to `simctl` / XCTest |
| --- | --- | --- |
| `screenshot` | `/idb.CompanionService/screenshot` (PNG written to `outPath`) when `screenMask === undefined` | `screenMask: 'black'`, unavailable companion, or any companion capture error -> `simctl io screenshot` -> XCTest runner |
| `tap` / `focus` | `HIDPress(touch, DOWN)` + `HIDDelay(0.05)` + `HIDPress(touch, UP)` | Only when `dispatched === 'no'` (unavailable / pre-write failure) |
| `pressPoint` (doubleTap / series / holdMs) | Single HID stream with exact hold and 50 ms series gap (or `intervalMs`) | Only when `dispatched === 'no'` |
| `longPress` | `HIDPress(touch, DOWN)` + `HIDDelay(durationMs/1000)` + `HIDPress(touch, UP)` | Only when `dispatched === 'no'` |
| `performGesture` (single-pointer) | `HIDSwipe` (linear) or timed `HIDPress` sequence | Only when `dispatched === 'no'` |
| `performGesture` (2-finger pinch) | `HIDPinch(center, scale, duration, radius)` | Non-pinch multi-finger gestures -> immediate XCTest (`dispatched: 'no'`) |
| `home` / `appSwitcher` | `HIDButton(HOME)` (1x or 2x with 150 ms gap) | Only when `dispatched === 'no'` |
| `lockScreen` / `unlockScreen` | `/idb.CompanionService/lock_screen` (`LOCK` / `UNLOCK`) | Only when `dispatched === 'no'` |
| `shake` | `HIDShake` | Only when `dispatched === 'no'` |
| `setOrientation` | `/idb.CompanionService/set_orientation` (`confirm: true`) | Foldable simulator keeps fold-helper; errors with `dispatched === 'no'` fall back |
| `type` / `fill`, alerts, `tapElementSelector`, `findText`, `scroll` | Stays on XCTest runner (preserves `TextEntryFocusNotConfirmed`, `textEntryRoute`, live keyboard occlusion, and semantic field clearing; `IdbSimulatorClient.typeText` remains available for direct callers) | N/A |
| Physical iOS, tvOS, visionOS, watchOS, macOS | Bypassed (`isLocalIdbEligibleSimulator === false`) | Existing paths untouched |

**Critical invariant (ADR 0005 & ADR 0011):**
- Never fall back to XCTest after a mutation error with `dispatched: 'unknown'` or `dispatched: 'yes'`.
- Never fall back on `human_has_control` or `human_handoff_observation_required` or `REQUEST_CANCELED`.

## 6. Control Arbitration State Machine

- States per UDID: `agent` | `human` | `handoff`.
- `requestHumanControl(udid)`: transitions `agent` -> `human` (or `handoff` if an agent mutation is in flight, transitioning to `human` when the in-flight count reaches 0). Sets `requiresFreshObservation = true`.
- `releaseHumanControl(udid)`: transitions back to `agent`, keeping `requiresFreshObservation = true`.
- `recordFreshObservation(udid)`: increments `observationEpoch` and clears `requiresFreshObservation` when in `agent` state.
- Every agent mutation runs inside `arbitrator.runAgentMutation(udid, ...)` which rejects with typed `DEVICE_IN_USE` (`reason: 'human_has_control'`, `dispatched: 'no'`) or `COMMAND_FAILED` (`reason: 'human_handoff_observation_required'`, `dispatched: 'no'`).

## 7. Layering and Repo Guard Compliance

- Zero direct `process.env` / `process.platform` / `process.execPath` inside `packages/platform-apple/src/` (use `EnvMap` and `@agent-device/host-kit/process`).
- Zero `Promise.race` calls (obeys `promise-race-ratchet`).
- Zero hand-built `['simctl', ...]` arrays (obeys Rule R79 `apple-simulator-scope`).
- All error reasons declared in `as const satisfies ReasonTable<...>` (obeys `untyped-reason-ratchet`).
- Exported facade at `packages/platform-apple/src/simulator-native-facade.ts` wired into `packages/platform-apple/package.json` under `./simulator-native`.
- Stage new files with `git add` before trusting `pnpm check:layering` (`AGENTS.md` requirement).
