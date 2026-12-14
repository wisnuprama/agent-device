# Shopeenator Integration and Standalone Handoff

**Status:** Handoff for the Shopeenator production cutover.  
**Branch:** `perf/ios-simulator-control`.  
**Applies to:** `agent-device` used standalone, and `agent-device` embedded in Shopeenator (Tauri + Rust + Bun `bun build --compile`).  
**Related:** [PRD.md](./PRD.md) (see [PRD section 0, Current Status](./PRD.md#0-current-status) for overall progress) | [TECH_DESIGN.md](./TECH_DESIGN.md) | [MESSAGE_BOARD.md](./MESSAGE_BOARD.md) | [GAP_ANALYSIS.md](./GAP_ANALYSIS.md) | [ADR 0042](../../adr/0042-ios-simulator-idb-companion.md)

This guide records the Wave 6 audit decisions and the Wave 7 fixes. It also lists the five architecture items that are deferred (2.A to 2.E). Do not start the Shopeenator production cutover before the five deferred items are done. The [PRD goals](./PRD.md#2-goals) define what each item must deliver.

---

## 1. Standalone and Shopeenator Modes

### 1.1 Configuration surface

The backend reads three environment variables. Read them once at process start. Do not change them after the first shared controller exists, because the controller fingerprint includes them.

| Variable | Values | Default | Effect |
| --- | --- | --- | --- |
| `AGENT_DEVICE_IOS_SIMULATOR_BACKEND` | `auto`, `idb`, `xctest` | `auto` | Selects the iOS Simulator backend. An unknown value fails with `INVALID_ARGS`. |
| `AGENT_DEVICE_IDB_TRANSPORT` | `auto`, `tcp`, `uds` | `auto` | Selects the companion gRPC transport. `auto` uses `tcp` on Bun and `uds` on Node.js. |
| `AGENT_DEVICE_IDB_COMPANION_BIN` | Absolute path | unset | Names the companion binary. This value wins over every discovery path. A missing file fails with `TOOL_MISSING`. |

`DEVELOPER_DIR` also selects the Xcode installation. The companion pool is keyed by backend, transport, companion binary, and `DEVELOPER_DIR`. Two processes with different values never share a companion.

### 1.2 Standalone behavior

Standalone use needs no extra setup on macOS when a usable companion exists. The runtime works in these cases:

1. A bundled companion sits in an executable-adjacent bundle path. This covers a Bun single-file executable and a Tauri app bundle.
2. A modern `idb_companion` is installed through Homebrew or built from a recent `facebook/idb` revision.
3. `AGENT_DEVICE_IDB_COMPANION_BIN` names an exact binary.

When no companion is available, `auto` uses the XCTest runner and `simctl`. The user sees no error.

Standalone also protects the host by default:

- **Legacy Homebrew v1.1.8 is rejected on TCP.** That build binds the gRPC listener to `::` (all interfaces) even when the client asks for a loopback port. Wave 7 adds a loopback check. The companion's startup ready line reports `grpc_bind_addresses` when the client passes `--grpc-bind-address`. The client accepts only `127.0.0.1` or `::1`. A companion that does not report the field predates the option, and the client treats that endpoint as unverified and never uses it.
- **`auto` degrades safely.** A rejected endpoint, an absent binary, or a failed start sends the request to the XCTest path. No request reaches the unverified listener.
- **A broken family degrades once, then skips the companion.** Under `auto`, three consecutive gRPC errors, timeouts, or protocol breaks of one operation family (`hid`, `screenshot`, `orientation`) on one simulator trip a breaker for that family. Later calls of that family use XCTest or `simctl` until the controller restarts. A success resets the count. An explicit `idb` selection never degrades; it surfaces the failure.
- **An explicit `idb` selection fails loudly.** A rejected endpoint or an absent binary raises a typed error. It does not fall back. Use `idb` in diagnostics and in CI when the result must prove that the companion answered.

Do not install the legacy v1.1.8 package for production work. It also lacks `pinch` and `shake` on the HID stream.

### 1.3 When to select each backend

| Selection | Use it when |
| --- | --- |
| `auto` (default) | Normal use. End users, Shopeenator defaults, and CI that must keep running when the companion is absent. |
| `idb` | A benchmark, a protocol diagnosis, or a release gate that must prove the companion served the request. A failure must stop the run. |
| `xctest` | An A/B baseline, a host without a companion, or a test that must not depend on the companion. |

The transport follows the same logic:

- `auto` is correct for both runtimes. Bun uses loopback TCP. Node.js uses a Unix domain socket.
- `uds` removes the TCP listener entirely. Use it in Shopeenator after the macOS Bun check in Section 3.4 passes.
- `tcp` is a diagnostic choice, or a fallback where UDS is not available. Keep the loopback check enabled.

### 1.4 Integration shapes for Shopeenator

Shopeenator can integrate in two ways. Both keep the same backend, transport, and companion rules.

1. **Sidecar process (recommended for the first cutover).** The Rust side starts the compiled `agent-device` binary and lets it own its daemon. The Rust side passes the three environment variables. The Rust side reads command results from the existing CLI or daemon protocol. This shape keeps the TypeScript runtime in its own process, so a runtime crash cannot stop the Tauri UI.
2. **Embedded Bun runtime.** The Bun entry point imports `@agent-device/platform-apple/simulator-native` and owns the controller directly. Set the environment variables before the first controller is created. Call `warm(device)` on `open`, then use `getClient`, `startStream`, and `startRecording`.

Rust must not call the gRPC wire directly in this release. The TypeScript client owns the protobuf codec and the fallback rules. Section 2.B defines the supported route for Rust video frames.

---

## 2. Deferred Architecture Items (Required Before Shopeenator Production Cutover)

The Wave 6 architecture audit found four seams (2.A to 2.D) that are correct inside `agent-device` but not complete for a second host process. Wave 7 does not implement them. Item 2.E (companion compatibility check) was added after the Wave 7 review, because many developers install their own `idb_companion`. Do not ship the Shopeenator cutover before they are done.

### 2.A Unify the human-control lease with the daemon `LeaseRegistry`

**Current split.** Two independent mechanisms decide whether a human owns a device:

- `packages/platform-apple/src/simulator-native/arbitration.ts` keeps `SimulatorControlArbitrator` state in the process. Each UDID has a lease state (`agent`, `human`, `handoff`), an observation epoch, and a set of in-flight mutation abort controllers. A human claim refuses agent mutations with `human_has_control`. A release keeps `requiresFreshObservation`, so the next mutation needs a fresh observation or the runtime refuses with `human_handoff_observation_required`. The state has no TTL. It dies with the process.
- The daemon `LeaseRegistry` serves the HTTP route `/admin/human-control/holds` through `packages/daemon/src/resources/human-control-contract.ts`. The route supports `GET` (list), `PUT /<holdId>` (upsert), and `DELETE /<holdId>` (release). A hold carries a scope (`backend`, `deviceKey`, optional `leaseProvider`), an optional reason, and an optional `ttlMs`. `ttlMs` must be an integer from 1000 to 86400000. An active hold refuses state-changing commands with `human_control_active`. The route requires the host admin token.

The split costs three things. Shopeenator can hold the device through one mechanism while `agent-device` refuses through the other. A hold has no expiry inside the arbitrator, so a crashed UI can pin the device. A second client cannot see an in-process lease.

**Required plan.**

1. Make the daemon `LeaseRegistry` the single source of truth for "a human holds this device".
2. Bridge hold events to the arbitrator for the matching simulator. Map `scope.deviceKey` to the UDID. On `PUT`, call `requestHumanControl(udid, { reason, cancelInFlight: true })`. On `DELETE` and on expiry, call `releaseHumanControl(udid)`.
3. Keep one owner for the state machine. Either keep `SimulatorControlArbitrator` as the per-UDID executor and make it a projection of the registry, or move `requiresFreshObservation` and the observation epoch into `LeaseRegistry` and let the arbitrator read them. Do not keep two writable copies.
4. Feed fresh observations from every capture path. The routed snapshot path (`runtime-snapshot.ts`) already does this through the facade observation seam, so a bridge-answered snapshot clears the handoff requirement. `core/screenshot.ts` and `stream.ts` must call `beginObservation` before the capture and `recordFreshObservation` after it. A first delivered stream frame counts as one observation. This closes the remaining gap where a direct screenshot or a live frame never cleared the handoff requirement.
5. Keep the abort contract. A hold that arrives during an in-flight agent mutation must abort that mutation with `human_has_control` and `dispatched: 'no'`. The hold must then list through HTTP with the same hold ID.
6. Add a test for each transition: acquire during an in-flight tap, release then mutate without an observation, release then snapshot then mutate, and hold expiry. The test must prove that no mutation runs between acquire and release.

### 2.B Expose the live video stream to the Shopeenator Rust and Tauri UI

**Current state.** `SimulatorScreenStreamController` is exported by the `./simulator-native` facade and owned by `SimulatorNativeController.streams`. It opens `/idb.CompanionService/video_stream`, decodes each `VideoStreamResponse` payload, and delivers `SimulatorScreenFrame` objects to a TypeScript callback. It supports `H264` and `MJPEG`, `setFramesWanted` backpressure, frame counters, and an idempotent `stop`. Frames never leave the TypeScript process. Rust cannot read them.

**Option 1 (recommended): a daemon stream endpoint.** Add an authenticated route that relays frames from `SimulatorScreenStreamController` to the Tauri WebView or to Rust.

- Use a WebSocket upgrade on the daemon listener. Authenticate with the daemon token. One subscriber owns one stream.
- Send one header message with the stream ID, UDID, format, pixel size, and frame rate. Then send binary frames with a small sequence header.
- Map `setFramesWanted(false)` to "the socket is not draining". Map a closed socket to `stop()`.
- Keep the relay zero-copy where the runtime permits it. If a copy is necessary, state the cost in the route help.

This option keeps one owner for the companion, one place for the fallback rules, and one place for authentication.

**Option 2: an endpoint broker for direct Rust access.** Publish the companion UDS path or loopback endpoint and a short-lived token to Rust. Rust connects to the companion directly.

- This saves one copy of every frame.
- It costs a second protocol client in Rust, a second capability check, and a reference-counted stream owner.
- It also exposes the companion endpoint to a process that does not run the backend rules.

Use Option 2 only if profiling proves that the relay copy is too expensive. Do not use it for the first cutover.

**Media stream rules. These rules are mandatory in both options.**

1. **Open a separate HTTP/2 connection for `video_stream` and `record`.** Do not multiplex high-bitrate media on the HID connection. A `GOAWAY` on the media connection must not tear down HID taps or other sessions. The companion manager must keep one connection per purpose, not one per simulator only.
2. **Keep one owner for `setFramesWanted`.** The stream controller, not the UI, decides the wanted state. A second consumer must attach to the same handle. Two controllers must never open two streams for one display.
3. **Stop the stream for true idle.** `setFramesWanted(false)` drops frames but keeps the encoder and the call open. To reach 0% idle CPU, call `stop()` and start a new stream on resume. For H.264 Annex-B, a resumed stream starts with a key frame, so no decoder state carries across the stop. A keyframe-aligned resume is acceptable only if a test proves it.
4. **Bound the frame queue.** Drop the oldest frame when a subscriber falls behind. Never grow memory without a limit.
5. **Report the stream state.** Expose first-frame time, delivered and dropped counts, and the stop reason. Shopeenator shows these values in its diagnostics panel.

### 2.C Durable process ownership and multi-daemon sharing

**Current state.** `IdbCompanionManager` owns each companion as a child process. It stops the process pool when the last live Apple runtime shuts down. A daemon crash or a `SIGKILL` leaves the companion running. On macOS the companion has `--idle-shutdown-time 300`, so a stray process can hold a simulator for five minutes. Two daemons with different `AGENT_DEVICE_STATE_DIR` values can also spawn two companions for one simulator. Two HID injectors on one simulator is a correctness fault, not only a cost.

The daemon already has the durable mechanism. `src/daemon-composition.ts` creates `OwnedProcessRecordStore` and passes it to the platform runtime gateway. The store writes `owned-processes.json` in the daemon state directory and in each session directory. Each record is `{pid, startTime, command, purpose}`. At startup, `cleanupManagedWebOrphans` (`createDaemonStartupWebOrphanCleanup`) reaps web-browser processes that outlived their owner and reports a failure as a diagnostic instead of blocking startup.

**Required plan.**

1. Register each spawned companion in `OwnedProcessRecordStore` under the daemon scope. Use a purpose such as `idb-companion`. Record the UDID, device set path, and `DEVELOPER_DIR` in the command or a bounded side field. Do not clear the record on session close, because the companion is shared.
2. Add a startup reaper that mirrors `cleanupManagedWebOrphans`. For each record, check the recorded start time and command. If the owner is gone and no live daemon holds the record, send `SIGTERM`. Send `SIGKILL` after the grace period. Log each action as a diagnostic.
3. Do not reap a companion that a live daemon still owns. Ownership must be provable, not inferred from a PID alone. A recycled PID must never be killed.
4. For multi-daemon use, add a machine-wide companion registry keyed by `(udid, deviceSetPath, DEVELOPER_DIR)`. Put the registry under a fixed state root, not under `AGENT_DEVICE_STATE_DIR`. Protect each entry with an advisory file lock.
5. Reference-count the users of one companion: live sessions, open streams, and active recordings. The first user starts the companion. The last user releases it. A second daemon attaches to the existing entry and never spawns a second HID injector.
6. Use a short idle TTL after the count reaches zero. The TTL absorbs an immediate reopen without a cold start. The TTL must be shorter than the companion's own `--idle-shutdown-time`.
7. Add tests for a crash with a live companion, a second daemon that attaches, a stale lock, and a recycled PID.

### 2.D Native recording needs a durable identity seam

**Why Wave 7 keeps `simctl recordVideo`.** The Apple recording runtime (`packages/platform-apple/src/recording/runtime.ts`) writes a durable descriptor for every host recorder. `HOST_RECORDERS` has two kinds today: `simctl` (simulator `recordVideo`) and `usb-capture` (physical device). `startAppleHostRecording` requires `nativeProcess.markers` and publishes them to `host.screenRecording.ownedProcesses` with the recorder purpose. When `markers` is empty, it stops the recorder and throws. The descriptor drives crash recovery and orphan cleanup (ADR 0024).

A native `/idb.CompanionService/record` stream runs inside the shared companion. If the runtime publishes the shared companion PID as a session-owned recorder, two faults follow:

- Orphan recovery would kill the whole companion pool, including live sessions and streams.
- `record stop` would terminate the shared process instead of ending one stream.

The native controller (`packages/platform-apple/src/simulator-native/recording.ts`) is correct and ready on the facade. `SimulatorNativeController.startRecording` stops each recording before it closes the pool. The missing piece is a durable identity that does not claim the pool.

**Required plan.**

1. Add a native recorder kind to `HOST_RECORDERS` with a label such as `idb_companion record` and its own purpose.
2. Give the descriptor a durable identity that names the recording, not the process: the companion identity (`pid`, `startTime`, `command`) plus the output path, the UDID, and a stream nonce.
3. Make recovery non-destructive. On reattach, inspect the companion. If it is alive, re-open the record stream or finalize the file. If it is gone, mark the descriptor lost. Never signal the companion from a recording cleanup path.
4. Prove the ownership boundary with seam tests through `startAppleHostRecording`: markers present, stop finalizes the MP4, a crash recovers the file, and orphan cleanup does not signal the companion.
5. Keep `simctl recordVideo` as the default until these tests pass on a Mac host. Set the native recorder only for a host that owns its companion exclusively.

### 2.E Companion compatibility check during first setup

**Why this is needed.** Many developers already have their own `idb_companion`, usually Homebrew v1.1.8 from 2022. The client follows `idb.proto` from `facebook/idb` `main`. Today the runtime finds an old or incompatible build only after calls fail:

- Under Bun (TCP), v1.1.8 binds `::`. The start is rejected and every call uses XCTest. The user sees no message.
- v1.1.8 refuses `pinch` and `shake` with `INVALID_ARGUMENT` (`idb-client.ts`, `unsupportedHidEventError`), and answers `set_orientation` without confirmation.
- A message shape that changed since 2022 gives protocol errors. After 3 errors in a row, the circuit breaker turns that operation family off until the daemon restarts (`DEGRADATION_FAILURE_THRESHOLD` in `simulator-native/index.ts`). The user pays 3 failed calls first.

Shopeenator must find these problems once, at first setup, and not during an agent run.

**Required plan.**

1. **Run the check in the first-run setup flow.** Also run it after an app update, after an Xcode change (`DEVELOPER_DIR`), and when the resolved binary path or its file hash changes. Cache the result with the binary path, the hash, the companion version, and the Xcode version. A cached pass skips the check on later launches.
2. **Resolve the binary the same way the runtime does.** Use the same order (`AGENT_DEVICE_IDB_COMPANION_BIN`, beside the executable, project, Homebrew, `PATH`). Show the user which path and which source were found. A Homebrew or `PATH` build must be labeled "user-installed".
3. **Read the version.** Run `idb_companion --version` with a short timeout (2 s). Compare it with the pinned `facebook/idb` SHA or version in the vendor directory (Section 3.5). Record the answer.
4. **Probe the capabilities on a real start.** Start the companion with the same transport that Shopeenator uses in production, against one booted simulator. Then check:
   - The endpoint is loopback or UDS. A `::` bind fails the check (same rule as `isUnsafeTcpBindError`).
   - `connect` answers, and the cached `IdbCompanionInfo` reports `hid_text` and `screenshot_app_context` (Section 3.5, step 4).
   - `describe` answers for the target UDID.
   - One screenshot decodes as an image.
   - Do not send HID events during setup. A tap on the user's simulator is a side effect. Read HID support from the version and the capability answer.
5. **Classify the result in three levels:**

   | Result | Meaning | Shopeenator action |
   | --- | --- | --- |
   | `supported` | Bundled build, or a build that matches the pin and passes every probe. | Use `AGENT_DEVICE_IOS_SIMULATOR_BACKEND=auto`. |
   | `limited` | Works on a safe transport, but has known gaps (for example v1.1.8 over UDS: no `pinch`, no `shake`). | Use the companion. Show which actions use XCTest. |
   | `unsupported` | Unsafe bind, start failure, protocol error, or no `connect` answer. | Set `AGENT_DEVICE_IOS_SIMULATOR_BACKEND=xctest` for this binary, or point `AGENT_DEVICE_IDB_COMPANION_BIN` at the bundled build. Tell the user why in one line. |

6. **Prefer the bundled build.** If a bundled build exists and a user-installed build fails, set `AGENT_DEVICE_IDB_COMPANION_BIN` to the bundled path. Do not ask the user to uninstall their own build, because other tools may use it.
7. **Expose the result.** Show the level, path, version, and reason in Shopeenator settings or diagnostics, with a "Run check again" button. Write the same data to the start diagnostic, so a bug report contains it.
8. **Keep the runtime safety rules.** The setup check does not replace the runtime checks (unsafe-bind rejection, the capability-gap fallback, the circuit breaker). It only stops a known-bad binary from reaching an agent run.

**Open question for the standalone CLI.** A standalone user has no setup flow. One option is an `agent-device doctor ios-companion` command that runs steps 2 to 5 and prints the level. A second option is to run the same probe once on the first `open` and cache it under the agent-device state directory. Decide this together with 2.C, because the probe cache and the durable process records may share one state file.

---

## 3. macOS Bundling, Bun Single-File Executable, and Notarization Playbook

### 3.1 Required app-bundle layout

Put native code in the two locations that codesign treats as code. Never put a Mach-O file under `Contents/Resources`.

```text
Shopeenator.app/
  Contents/
    Info.plist
    MacOS/
      Shopeenator
    Helpers/
      idb_companion
    Frameworks/
      FBSimulatorControl.framework
      FBControlCore.framework
      <every other .framework the script staged>
```

Why this layout:

- `Contents/Helpers` is the standard location for an auxiliary executable. `codesign --deep` and the notary service accept it as code.
- A Mach-O file under `Contents/Resources` is sealed as data. The signature is invalid, and notarization rejects the bundle.
- The script sets the runtime search path to `@executable_path/../Frameworks`. From `Contents/Helpers/idb_companion`, that path is `Contents/Frameworks`. The same binary under `Contents/Resources/idb/bin/` would resolve to `Contents/Resources/idb/Frameworks`, which is the wrong place, and the nested code would fail signing.
- Discovery still accepts an executable-adjacent path, `<execDir>/../Helpers/idb_companion`, and the legacy `<execDir>/../Resources/idb/bin/idb_companion` path. Use the legacy path only for development builds, never for a notarized release.
- The script stages exactly this layout under `--dest`: `Helpers/idb_companion`, `Frameworks/*.framework`, and the MIT attribution file. Copy `Helpers/` and `Frameworks/` into `MyApp.app/Contents`.

### 3.2 Run the bundle script

Run the script on a Mac host with Xcode installed.

```bash
scripts/bundle-idb-companion.sh \
  --dest build/idb \
  --source /opt/homebrew/opt/idb-companion \
  --sign "Developer ID Application: Your Team (TEAMID)" \
  --entitlements build/idb_companion.entitlements
```

What each option does:

- `--dest` stages `Helpers/idb_companion`, `Frameworks/*.framework`, and the MIT attribution file.
- `--source` accepts a binary, a Homebrew prefix, a Cellar directory, or an Xcode build output. Without it, discovery checks `PATH`, the Homebrew prefixes, and local `facebook/idb` build outputs.
- `--sign` signs inside-out: every nested Mach-O and dylib, then each framework and `SimulatorFrameworkBridge`, then `Helpers/idb_companion`. A real identity also adds the hardened runtime and a timestamp. `-` means an ad-hoc signature.
- `--entitlements` applies the entitlement plist to `Helpers/idb_companion` during signing. It requires `--sign`. Frameworks do not get the entitlement.

The script adds the `@executable_path/../Frameworks` rpath when it is absent, then re-signs ad-hoc if it changed the binary. On macOS it also reports `lipo -archs`, runs `codesign --verify --deep --strict`, and runs `idb_companion --version`.

The entitlement file for the companion must contain this key:

```xml
<key>com.apple.security.cs.disable-library-validation</key>
<true/>
```

The companion loads Xcode's private `CoreSimulator` and `SimulatorKit` frameworks. Those frameworks carry Apple's Team ID, not yours. Under the hardened runtime, library validation blocks them and the helper aborts at startup. Verify the key on the signed helper:

```bash
codesign -d --entitlements :- Shopeenator.app/Contents/Helpers/idb_companion
```

The command must print `disable-library-validation` as `true`. A missing key is a release blocker. Do not weaken the main app with this entitlement when only the helper needs it.

### 3.3 Universal binary and signature checks

1. Build the companion for both architectures. Use `ARCHS="arm64 x86_64"` in the Xcode build, or combine two thin builds with `lipo -create`.
2. Check the architecture list for the helper and for every framework:
   ```bash
   lipo -archs Shopeenator.app/Contents/Helpers/idb_companion
   ```
   The answer must contain both `arm64` and `x86_64` for a universal release.
3. Check the signature and the resource envelope:
   ```bash
   codesign --verify --deep --strict --verbose=2 Shopeenator.app
   ```
4. Check the Gatekeeper verdict:
   ```bash
   spctl -a -vv -t exec Shopeenator.app
   ```
   The answer must say `accepted` and name a notarized Developer ID.
5. Run the helper once from the bundle:
   ```bash
   Shopeenator.app/Contents/Helpers/idb_companion --version
   ```
   A loader error here means a missing framework, a wrong rpath, or a missing entitlement.

### 3.4 Bun single-file executable notes

`bun build --compile` embeds JavaScript, not a native Mach-O helper. Ship the companion beside the executable or in the app bundle, and name it with `AGENT_DEVICE_IDB_COMPANION_BIN`. Discovery checks the executable directory next, so a sibling layout also works:

```text
dist/
  agent-device
  idb/bin/idb_companion
  idb/Frameworks/*.framework
```

Bun resolves `node:http2` over loopback TCP, so `AGENT_DEVICE_IDB_TRANSPORT=tcp` works today. Before Shopeenator switches its default to UDS, verify the Bun UDS path on macOS:

1. Create a private temporary directory with mode `0700`.
2. Start the companion with `--grpc-domain-sock <dir>/idb.sock`. The full path must stay below the macOS `sun_path` limit of 100 bytes.
3. Connect from the compiled executable with `AGENT_DEVICE_IDB_TRANSPORT=uds` and `AGENT_DEVICE_IOS_SIMULATOR_BACKEND=idb`.
4. Run one screenshot, one tap, and one stream. All three must succeed.
5. Check that the process opens no TCP listener:
   ```bash
   lsof -nP -iTCP -sTCP:LISTEN -p <pid>
   ```
   The command must print nothing.

When all five steps pass, set `AGENT_DEVICE_IDB_TRANSPORT=uds` for Shopeenator. A UDS removes loopback port exposure, and the `0700` directory stops other local accounts from reaching the companion.

### 3.5 Companion version and capability pinning

Do not depend on an arbitrary `idb_companion` from `PATH` in a release. Pin the source:

1. Choose one `facebook/idb` commit. Record the full SHA in the vendor directory beside the binary.
2. Build the companion from that commit, or take the matching release artifact.
3. Keep the MIT license text in the bundle.
4. Require these capabilities at start: `hid_text`, `screenshot_app_context`, and a loopback or UDS endpoint. Record the capability answer in the start diagnostic.
5. Reject Homebrew v1.1.8 as the shipped build. It binds `::`, lacks `pinch` and `shake` on the HID stream, and answers `set_orientation` without confirmation.
6. Re-run the Section 4 checks for each new pinned revision. Do not update the pin without a Mac run.

### 3.6 Notarization

1. Sign inner code first: every framework, then `Contents/Helpers/idb_companion`, then the app.
2. Use the hardened runtime and a secure timestamp for every signature. Ad-hoc signatures cannot be notarized.
3. Create a ZIP or DMG of the signed app.
4. Submit it:
   ```bash
   xcrun notarytool submit Shopeenator.zip \
     --keychain-profile <profile> --wait
   ```
5. Staple the ticket to the app:
   ```bash
   xcrun stapler staple Shopeenator.app
   ```
6. Verify again with `codesign --verify --deep --strict` and `spctl -a -vv -t exec`.
7. Test on a clean Mac with no developer tools installed. Launch the app, open a simulator, and run one tap. Gatekeeper must accept the app, and the companion must load its frameworks.

A failure that names the helper is almost always one of three causes: nested code under `Contents/Resources`, a missing framework in `Contents/Frameworks`, or the missing `disable-library-validation` entitlement.

---

## 4. Mac Host Bring-Up Verification Sequence

Run the steps in order on one arm64 Mac with one Xcode version, one booted iPhone simulator, and the app under test installed. Do not change the pin or the environment between steps. Each step records a result in the [Mac Host Verification Checklist](./MESSAGE_BOARD.md#mac-host-verification-checklist-for-later-on-macos).

1. **Stage the companion.** Run the bundle script with `--sign` and `--entitlements`. Accept the result only when `idb_companion --version` succeeds from the staged directory.
2. **Build the host.** Build the app bundle and the Bun executable. Copy the staged companion to `Contents/Helpers` and the frameworks to `Contents/Frameworks`.
3. **Prove discovery.** Start with `AGENT_DEVICE_IOS_SIMULATOR_BACKEND=idb` and no `AGENT_DEVICE_IDB_COMPANION_BIN`. Confirm that discovery resolves the bundled path, not a Homebrew path.
4. **Prove the endpoint is private.** With the companion running, check the listener. The TCP bind must be loopback (`127.0.0.1` or `::1`), or no TCP listener must exist under `uds`. A `::` bind is a failure.
5. **Warm the simulator.** Open the simulator with `keepHot`. The first action after `open` must not pay a cold start. The log must show a successful `connect`.
6. **Benchmark screenshots.** Capture ten screenshots through `idb` and ten through `xctest` on the same screen. Record the median and the worst case. The `idb` median must be lower.
7. **Run the HID matrix.** Compare `tap`, `doubleTap`, `press --count 3`, `longpress`, `swipe`, `pinch`, `home`, `appSwitcher`, and `rotate` against `xctest`. Confirm that `landscape-left` and `landscape-right` map to the same physical pose in both backends.
8. **Prove text entry stays on the runner.** Run `type` and `fill` with `idb` selected. The result must report `textEntryRoute` and must not send companion `HIDText`. Confirm that `focus` also used the runner and that a tap then `type` types into the tapped field.
9. **Check the orientation answers.** Call `setOrientation` on a simulator whose interface follows the app. Confirm `APPLIED`, `UNOBSERVABLE`, and `UNSPECIFIED` are all accepted, and that a refusal still surfaces. Do not treat `UNOBSERVABLE` as a failure.
10. **Check the foldable path.** Open an iPhone Duo. Confirm the display inventory has both displays. Confirm that pointer taps and orientation stay on the XCTest path and that nothing double-dispatches.
11. **Verify the stream.** Start an H.264 stream. Record first-frame time (under 2 s), sustained frame rate during a scroll (45 to 60 fps), and the drop count during a pause. Call `stop()` and confirm 0% CPU for that stream after 10 s. Repeat with MJPEG and with a second stream while a tap runs; the tap must not stall.
12. **Verify the recording.** Record 10 s with `simctl recordVideo`. The file must play, the duration must match, and the process must exit on `stop`. Confirm that the descriptor records the recorder process (`markers`), and that a daemon restart reattaches to the recording.
13. **Verify human control.** Acquire control through the embedded arbitrator (`requestHumanControl`) during an in-flight tap. The tap must abort with `human_has_control`. Release control. A mutation before a fresh snapshot must fail with `human_handoff_observation_required`. A snapshot must clear it. The daemon hold route and the stream-frame observation are the deferred 2.A paths; test them after the unification.
14. **Verify a scoped device set.** Repeat steps 5, 7, and 11 with `--ios-simulator-device-set`. The companion must receive `--device-set-path`, and the inventory must match that set only.
15. **Verify the release artifact.** Install the notarized app on a clean Mac. Run steps 3, 5, 6, and 11 once. Gatekeeper must accept, and the companion must start without a loader error.

Record any deviation with the pinned companion SHA, the macOS version, the Xcode version, and the simulator runtime. A deviation without those four values cannot be reproduced.

---

## 5. Known limits after Wave 7

- The live stream is not reachable from Rust yet (Section 2.B).
- Human control is not unified with the daemon `LeaseRegistry` yet (Section 2.A).
- Companion ownership is not durable across a daemon crash, and two daemons can still duplicate a companion (Section 2.C).
- Apple Simulator recording still uses `simctl recordVideo` (Section 2.D).
- An old or user-installed companion is found only when calls fail. There is no setup-time compatibility check yet (Section 2.E).
- Hot-path gaps against Claude Desktop (AX bridge reads and writes, text entry, free-form gestures, recovery, native surface display) are listed in [GAP_ANALYSIS.md](./GAP_ANALYSIS.md).
- `type`, `fill`, `focus`, alerts, system modals, custom-action snapshots, non-pinch multi-finger gestures, `screenshot --mask=black`, physical devices, and tvOS stay on the XCTest or `simctl` path by design.
