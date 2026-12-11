# ADR 0042: Bundled idb_companion for Local iOS Simulators

## Status

Accepted (bundled `idb_companion` for local iPhone and iPad Simulators; Mac latency and stream verification pending).
Mac host benchmarking and differential tests are open gaps.

## Rules at a glance

1. `AGENT_DEVICE_IOS_SIMULATOR_BACKEND` selects `auto` (default), `idb`, or `xctest`; unknown values fail with `INVALID_ARGS`; `auto` prefers `idb` when a companion is available.
2. `AGENT_DEVICE_IDB_COMPANION_BIN` names an explicit companion; discovery also checks executable-adjacent bundles, Homebrew paths, and `PATH`; a scoped simulator set adds `--device-set-path`.
3. `AGENT_DEVICE_IDB_TRANSPORT` selects `auto` (default), `tcp`, or `uds`; under `auto`, Bun uses loopback TCP (`--grpc-bind-address 127.0.0.1 --grpc-port 0`) and Node.js uses `--grpc-domain-sock`.
4. A TCP endpoint must prove a loopback bind: the startup ready line must carry `grpc_bind_addresses`, with only `127.0.0.1` or `::1`. A companion that does not report it is unverified. Legacy v1.1.8 binds `::`; under `auto` it falls back to XCTest, and an explicit `idb` fails typed.
5. A pure TypeScript `node:http2` client and a zero-dependency protobuf codec talk to the companion; `bun build --compile` needs no Python or a gRPC addon.
6. The companion starts on demand and pre-warms during `keepHot` and `open`. Controllers are keyed by backend, transport, binary, and `DEVELOPER_DIR`. The last live runtime stops the pool after active recordings; a short-lived runtime beside a live one stops nothing. A local Simulator `open` also prepares the runner only when the plan needs it: a plan whose operations are all `simulator` or `native` operations keeps no runner when a companion executable exists, while a plan with a runner operation does, and so does any plan when no companion exists.
7. Screenshots, H.264 and MJPEG streams, and coordinate HID route through the companion: tap, double-tap, press series, long press (800 ms default), swipe, pinch, home, lock, shake, orientation. A tap or press event stream gets a 3 s budget, and a long gesture adds its own duration plus 2 s; the old 15 s budget hid a stuck companion.
8. `type` routes to the companion only when the AX tree (the bridge) confirms exactly one focused, non-secure text input, the text is printable ASCII, and no keystroke delay was asked. The companion sends `HIDText`, then the bridge reads the field back; a value that does not show the text fails with `idb_text_entry_unverified` (`dispatched: 'unknown'`) and is never replayed. Every other entry stays on the XCTest runner, and `fill` and `focus` stay on the runner.
9. A foldable simulator keeps pointer routing and orientation on XCTest; the fold helper owns the hinge.
10. `setOrientation` accepts `APPLIED`, `UNOBSERVABLE`, and `UNSPECIFIED`; only a refusal or a transport failure raises an error.
11. `apple/snapshot-bridge` stays the primary AX reader ([ADR 0004](0004-ios-snapshot-backend-strategy.md), [ADR 0038](0038-snapshot-capture-source-routing.md)).
12. `simctl` and XCTest stay the typed fallback: unavailable companion, `screenshot --mask=black`, text entry the AX tree cannot confirm, `endpoint-hold` drags, non-pinch gestures, alerts, system modals, custom snapshots, physical devices, tvOS, and foldables.
13. Fallback runs only on `dispatched === 'no'` with a reason that proves the companion was not reached (`idb_companion_not_found`, `idb_companion_unavailable`, `idb_companion_start_failed`, `idb_operation_unsupported`). An ambiguous failure, gRPC error, timeout, cancellation, or human-control refusal never falls back; only `auto` falls back.
14. Under `auto`, a breaker counts consecutive companion failures per simulator and operation family: HID, screenshot, and orientation. Three consecutive gRPC errors, timeouts, or protocol breaks degrade that family. Later calls use the XCTest or `simctl` path until the pool restarts. A success resets the count, and the breaker never re-dispatches.
15. Simulator recording stays on `simctl recordVideo` until a native recorder gets a durable identity that does not claim the shared pool; the native controller is ready on the facade.
16. Daemon HTTP holds use `LeaseRegistry` and refuse with `human_control_active`; embedded hosts use `SimulatorControlArbitrator` (`agent`, `human`, `handoff`), refuse with `human_has_control`, and need a fresh observation (`human_handoff_observation_required`) after the latest request or release.
17. The bundle holds the companion at `Contents/Helpers/idb_companion` and frameworks at `Contents/Frameworks`; a Mach-O file under `Contents/Resources` fails signing; the helper needs `com.apple.security.cs.disable-library-validation`.

## Context

Local automation has used `simctl` for capture and XCTest for interaction.
XCTest needs a build, a bundle boot, and Automation Mode, and it changes the surface a capture sees.
`simctl` has no typed coordinate HID path.

Meta `idb` ships `idb_companion`, a native process that speaks gRPC over a loopback socket and drives the Simulator through stable interfaces.
It supplies fast screenshots, H.264 and MJPEG streams, coordinated HID, and MP4 recording without Python, a test bundle, or Automation Mode.

The repository must stay portable: a compiled Bun file cannot load a native gRPC addon, and Python cannot be assumed.
A second host process must share one companion per simulator without duplicate HID injectors.

## Decision

Ship a bundled `idb_companion` and a pure TypeScript client.
Keep Simulator capture and XCTest as typed fallbacks.

Discovery prefers an explicit binary, then a path beside the executable, so a bundled companion wins over a host copy.
A scoped device set passes `--device-set-path`.

The transport is loopback TCP on Bun and a Unix domain socket on Node.js.
A TCP listener is trusted only after its ready line reports loopback addresses, so the legacy v1.1.8 `::` bind cannot reach the wire.

The companion starts on first use and pre-warms on `keepHot` and `open`.
The last live runtime stops the pool and finalizes active recordings first.

Capture and interaction route through the companion.
Text entry and `focus` stay on the runner, which alone confirms the focused input.
A foldable keeps pointer input on XCTest.
Orientation treats `UNOBSERVABLE` and `UNSPECIFIED` as answers because older companions cannot confirm a pose.
AX snapshots stay on `apple/snapshot-bridge`.

A mutation falls back only after a decisive `dispatched === 'no'` that proves the companion was not reached, and only under `auto`.
An ambiguous failure, gRPC error, timeout, cancellation, or human-control refusal stops the request.
A per-simulator, per-family breaker selects the route before dispatch, so no action lands twice.

Recording stays on `simctl recordVideo`: the Apple runtime needs `markers` (process identity plus crash recovery), and a native recording names the shared companion, so orphan recovery would kill the pool.
That seam, the unified lease, the Rust stream route, and durable companion ownership are deferred; [the integration guide](../projects/ios-simulator-idb/SHOPEENATOR_INTEGRATION.md) holds the plans.

## Rejected alternatives

- **Custom private-API Objective-C helpers instead of Meta `idb`.** They need maintenance against each Simulator release and duplicate streams and HID.
- **Python `fb-idb` CLI subprocesses.** They add a Python dependency and a process per call, and break single-file bundling.
- **Native C++ gRPC addons.** `@grpc/grpc-js` and its native peer cannot load from a compiled Bun file.
- **Replace XCTest completely.** The companion cannot serve alerts, modals, custom snapshots, text entry the AX tree cannot confirm, non-pinch gestures, `screenshot --mask=black`, physical devices, or tvOS.
- **Trust any TCP bind.** A loopback port request does not prove a loopback listener, as legacy v1.1.8 shows.

## Consequences

Capture and interaction become faster and need no test bundle; one process replaces several slow paths.

The repository gains a bundled binary, a discovery order, a loopback check, and a bundle layout.
A missing companion degrades to `xctest`; an explicit `idb` fails loudly.

Open gaps. The deferred items and their acceptance tests are in [the integration guide](../projects/ios-simulator-idb/SHOPEENATOR_INTEGRATION.md).

- Mac host latency is not benchmarked against `simctl` or XCTest.
- Live H.264 and MJPEG delivery is not verified on a Mac host.
- Differential HID and capture tests against XCTest are pending.
- Companion ownership is not durable across a daemon crash, and two daemons can duplicate a companion.
- `LeaseRegistry` and the embedded arbitrator are not one source of truth; the stream is not reachable from Rust; native recording has no durable identity seam.
- Discovery, the loopback check, and the layout need a CI check.
