# ADR 0042: Bundled idb_companion for Local iOS Simulators

## Status

Accepted (bundled `idb_companion` transport for local iPhone and iPad Simulators; Mac host latency and stream verification pending).
Mac host benchmarking and differential tests against XCTest are open gaps.

## Rules at a glance

1. `AGENT_DEVICE_IOS_SIMULATOR_BACKEND` selects `auto` (default), `idb`, or `xctest`.
   Unknown values fail with `INVALID_ARGS`.
   `auto` prefers `idb` when a companion is available.
2. `AGENT_DEVICE_IDB_COMPANION_BIN` names an explicit bundled `idb_companion` binary.
   Discovery also checks executable-adjacent bundle paths (for Bun single-file executables and Tauri app bundles), project bundle paths, Homebrew paths, and `PATH`.
3. `AGENT_DEVICE_IDB_TRANSPORT` selects `auto` (default), `tcp`, or `uds`.
   Under `auto`, Bun uses loopback TCP (`--grpc-bind-address 127.0.0.1 --grpc-port 0`) and Node.js uses a Unix domain socket (`--grpc-domain-sock`).
   The transport varies because only the Bun runtime packages a loopback TCP listener cleanly into one executable.
4. A pure TypeScript `node:http2` gRPC client and a zero-dependency protobuf wire codec talk directly to `idb_companion`.
   There is no Python runtime and no native gRPC addon, so `bun build --compile` bundles cleanly.
5. Scoped simulator sets pass `--device-set-path`.
6. `idb_companion` starts on demand.
   It pre-warms during `keepHot` and `open`.
   It stops cleanly when the last live Apple platform runtime shuts down.
   Shared controllers are keyed by backend, transport, companion binary, and Xcode selection (`DEVELOPER_DIR`).
   A short-lived runtime that shuts down beside a live one does not stop the shared companions or their recordings.
7. Screenshots, live video streams (`H264` and `MJPEG`), native MP4 recording, and coordinate HID interactions route through `idb_companion` when it is available.
   The HID interactions include tap, double-tap, press series, long press (800 ms when no duration is given), timed-pan swipe, pinch, home, lock, shake, and orientation.
   `type`, like `fill`, stays on the XCTest runner, which confirms the focused text input (`TextEntryFocusNotConfirmed`, `textEntryRoute`).
   `IdbSimulatorClient` still exposes `HIDText` for direct callers.
8. Existing `apple/snapshot-bridge` stays the primary local Simulator AX snapshot reader ([ADR 0004](0004-ios-snapshot-backend-strategy.md), [ADR 0038](0038-snapshot-capture-source-routing.md)).
9. `simctl` and the XCTest runner stay the typed fallback.
   The fallback covers an unavailable companion, `screenshot --mask=black`, `type` and `fill` text entry, `endpoint-hold` drags, non-pinch multi-finger gestures, alerts, system modals, custom-action snapshots, physical devices, and tvOS.
10. Mutation fallback to XCTest runs only when `dispatched === 'no'` and the reason proves the companion was not reached: `idb_companion_not_found`, `idb_companion_unavailable`, `idb_companion_start_failed`, or `idb_operation_unsupported`.
    An ambiguous failure (`dispatched === 'unknown'`), a gRPC error, a timeout, a canceled request, and a human-control refusal never fall back, so one action never double-dispatches.
    Only `auto` falls back; an explicit `idb` selection surfaces the typed failure.
11. Two separate human-control mechanisms exist.
    Daemon HTTP takeover holds use the daemon `LeaseRegistry` and refuse with `human_control_active`.
    Embedded hosts (the Shopeenator Live Device UI) use the `SimulatorNativeController.arbitrator` per-UDID lease states (`agent`, `human`, `handoff`).
    That arbitrator refuses with `human_has_control`, and requires a fresh observation (`human_handoff_observation_required`) before an agent resumes.
    An observation that started before the latest human request or release does not count as fresh.

## Context

Local iPhone and iPad Simulator automation has used `simctl` for capture and the XCTest runner for interaction.
Both paths carry avoidable cost.
XCTest needs a build, a boot of the test bundle, and Automation Mode setup.
XCTest also changes the device surface that a capture observes.
`simctl` covers capture well but has no typed coordinate HID path.

Meta `idb` ships a native `idb_companion` process.
The companion speaks gRPC over a loopback socket and drives the Simulator through stable interfaces.
It supplies fast screenshots, live H.264 and MJPEG streams, coordinated HID input, and native MP4 recording from one local process.
It does not need a Python client, a test bundle, or Automation Mode.

The repository must stay portable and cheap to ship.
A `bun build --compile` single file cannot load a native gRPC C++ addon.
A Python runtime cannot be assumed on a user machine.

## Decision

Ship a bundled `idb_companion` binary and a pure TypeScript client for it.
Keep the existing Simulator capture and XCTest paths as typed fallbacks.

The backend selector is `AGENT_DEVICE_IOS_SIMULATOR_BACKEND` with values `auto`, `idb`, and `xctest`.
`auto` resolves to `idb` when discovery finds a companion, and to `xctest` otherwise.
An explicit `idb` with no companion fails with a typed error; it does not fall back silently.
That rule covers interactions, screenshots, and recordings.

Discovery reads `AGENT_DEVICE_IDB_COMPANION_BIN` first.
It then checks the executable-adjacent bundle paths, the project bundle paths, the Homebrew paths, and `PATH`.
This order finds a bundled companion in a Bun single-file executable or a Tauri app bundle before a host copy.

The transport selector is `AGENT_DEVICE_IDB_TRANSPORT` with values `auto`, `tcp`, and `uds`.
Under `auto`, Bun uses loopback TCP with an ephemeral port, and Node.js uses a Unix domain socket.
The client uses `node:http2` and a small protobuf codec, so it has no native dependency.
A scoped simulator set adds `--device-set-path` so the companion addresses the same device set as the rest of the runtime.

The companion lifecycle is a request-bound resource.
It starts on first use.
It pre-warms during `keepHot` and `open` to remove first-action latency.
Each Apple platform runtime holds the process-lived companion pool while it is live.
The last live runtime stops the pool during its shutdown, alongside the XCTest runner; the pool stops every active native recording first, so each MP4 is finalized.

Capture and interaction route through the companion when it is available.
That covers screenshots, H.264 and MJPEG streams, MP4 recording, and the coordinate HID set: tap, double-tap, press series, long press, timed-pan swipe, pinch, home, lock, shake, and orientation.
`type` stays on the XCTest runner, like `fill`.
The runner confirms the focused text input (`TextEntryFocusNotConfirmed`, `textEntryRoute`); companion `HIDText` cannot, so it could succeed with no field focused.
`IdbSimulatorClient` keeps `HIDText` for direct callers that own that check.

The AX snapshot path does not change.
`apple/snapshot-bridge` remains the primary reader for a local Simulator, under [ADR 0004](0004-ios-snapshot-backend-strategy.md) and [ADR 0038](0038-snapshot-capture-source-routing.md).

A mutation uses the XCTest fallback only after a decisive `dispatched === 'no'` with a companion-availability or unsupported-operation reason, and only under `auto`.
An ambiguous `dispatched === 'unknown'`, a gRPC error, a timeout, a cancellation, or a human-control refusal stops the request, so one gesture never lands twice.
A request canceled, or taken over by a human, while the companion starts never falls through to XCTest.

Daemon HTTP takeover holds stay in the daemon `LeaseRegistry` and refuse with `human_control_active`.
Embedded hosts arbitrate through `SimulatorNativeController.arbitrator`, which keeps per-UDID lease states `agent`, `human`, and `handoff`.
Every agent mutation on a covered simulator runs under that lease, on the companion or on XCTest.
A human claim refuses agent actions with `human_has_control`, and with `cancelInFlight` aborts in-flight ones with the same reason.
When an agent resumes, it must take a fresh observation (`human_handoff_observation_required`) before the next mutation.

## Rejected alternatives

- **Custom private-API Objective-C helpers instead of Meta `idb`.**
  They would need maintenance against each Simulator release, and they would re-implement streams and HID that `idb_companion` already provides.
- **Python `fb-idb` CLI subprocesses.**
  They add a Python runtime dependency and a process-per-call cost, and they break single-file bundling.
- **Native C++ gRPC addons.**
  `@grpc/grpc-js` and its native peer cannot load from a `bun build --compile` executable without shipping side binaries and platform variants.
- **Replace XCTest completely.**
  The companion cannot serve alerts, system modals, custom-action snapshots, focus-confirmed `type` and `fill` text entry, non-pinch multi-finger gestures, `screenshot --mask=black`, physical devices, or tvOS.

## Consequences

Simulator capture and interaction become faster and need no test bundle.
One local native process replaces several slow paths.
The app under test no longer needs Automation Mode for the companion-covered operations.

The repository gains one bundled native binary and a binary-discovery order that must stay documented.
A missing or stale companion degrades to `xctest`, and an explicit `idb` request fails loudly.

Open gaps:

- Mac host latency is not yet benchmarked against `simctl` and XCTest.
- Live H.264 and MJPEG stream delivery is not yet verified end to end on a Mac host.
- Differential tests against XCTest for the covered HID and capture operations are pending.
- The binary discovery order and the packaged bundle layout need a CI check on each release.
