# PLAN · Phone Stream Lease (`@and` / `android-app`, idea-2868, r3)
Base: `origin/master` `9a4c9e58c`. P3 reference (read-only): `unit-and-phone-p3@e1be713a6`.
Goal: replace P3's split `DeviceHost`/`DeviceStream` ownership (r6 FAIL H1/M1/L1) with one `DeviceHost`-owned per-device `StreamLease` `{deviceId, serial, scrcpyChild, forwardPorts, state, #stopP}`.

## Decided (existing primitives checked)
- `DeviceHost` poison & `verifyRecovery()` (`server/device-host.mjs:262,404`) + `#rollbackForward` `kill-server` (`:560`): stay host-wide for adb-server/rollback/emulator-stop failures; stuck stream teardown is per-device `stuck`, NOT host poison. `verifyRecovery()` stops `#leases` first and never clears `#forwards` pinned by any lease in `#leases`.
- `#fence()` (`server/device-host.mjs:295`): reuse after every `await` and before every start/connect side effect.
- P1b per-port `unresolved` flags (`server/device-host.mjs:243`): unchanged; `shutdown()` (`:383`) awaits `#leases` before `#stopAndConfirm`.
- `listDevices()` reap (`server/device-host.mjs:485`): add `&& !this.#leases.has(id)` so `#byId`/`#bySerial` stay pinned until the lease closes (H1).
- `killTree` (`server/proc-tree.mjs:7`, imported `server/device-host.mjs:17`) + P3 `adb forward --list` reconcile: reused in `StreamLease.stop()`.

## Lease contract & state table
`BaseHost.#leases` (`Map<id, StreamLease>`) is the single owner. `host.acquireStreamLease(id, opts)` checks `#fence()`, rejects `LEASE_BUSY` if `#leases.has(id)`, resolves `serial` via `#serialOf(id)` (`:270`, `UNKNOWN_DEVICE` before any pin), atomically inserts `starting`, and returns `{start(), stop(), state, held}`. `lease.start()` owns push, spawn, forward, connect (`openForwardStream` video/control + `readFirstByte` + `waitReadable`), and R2 post-connect forward drop, returning `{video, control}`; `DeviceStream` becomes a thin client of `lease.start()`/`stop()`. Per-lease mutex: `#stopP` holds only an IN-FLIGHT stop pass and clears in `.finally()`. `stop()`, `retryLeaseStop(id)`, and `shutdown()` join `#stopP` while in flight; from `stuck`, they atomically transition `stuck -> stopping` and store ONE new pass in `#stopP` (concurrent callers share it).

| From | To | Trigger & invariant |
|---|---|---|
| `none` (vanished) | `none` | `acquireStreamLease(id)` with unknown `id` → `UNKNOWN_DEVICE` before any pin |
| `starting\|active\|stopping\|stuck` | same | `acquireStreamLease(id)` while `#leases.has(id)` → `LEASE_BUSY` |
| `none` | `starting` | `acquireStreamLease(id)`: `#fence()`, pin `id`/`serial` in `#leases` |
| `starting` | `active` | `lease.start()` finishes: push, spawn, verified forward, video dummy byte + control meta ready, R2 `releaseForward` (confirmed drop removes port from `forwardPorts`; failed drop keeps port for `stop()`) |
| `starting` | `stopping` | Error after spawn (`forward`/`connect` throws), `#fence()` trip, or concurrent `stop()`/`shutdown()`: kills child + cleans `forward --list` via `lease.serial` |
| `active` | `stopping` | `lease.stop()` or `host.shutdown()` (stores `#stopP`; concurrent callers join `#stopP`) |
| `stopping` | `closed` | Child settled (`exit` OR `error`) AND all `forwardPorts` removed/absent from `forward --list` via `lease.serial`; clear `#stopP`, delete from `#leases` |
| `stopping` | `stuck` | After 3 retries (`[250, 1000, 3000]ms`), child alive past `scrcpyStopTimeoutMs` (5 s) or forward still listed; clear `#stopP`, reject `TEARDOWN_FAILED` |
| `stuck` | `stopping` | `POST /__vibesquad/device/<id>/reset` → `host.retryLeaseStop(id)`, or `host.shutdown()` (1 final pass); starts ONE fresh `#stopP` (concurrent `/reset` or `shutdown()` joins it) |
| `closed` | `none` | Entry deleted from `#leases`; next `listDevices()` (`:485`) may reap vanished `id`/`serial` |

## Settled rules (1–4)
1. **Fence (every `await` and side effect in stream start)**:
   - Awaits: (a) `pushFile`, (b) `#t.sdkPaths()`, (c) `#ensureServer(adb)`, (d) `#assertLoopbackListener(serverPort)`, (e) `adb forward --no-rebind`, (f) `#assertLoopbackListener(port)`, (g) connect `readFirstByte` + `sleep(retryMs)`, (h) `waitReadable`, (i) R2 `removeForward`/`forward --list`.
   - Side effects: (i) `spawn` (`#t.spawn` scrcpy), (ii) `forward` (`adb forward --no-rebind`), (iii) `connect` (`openForwardStream` video + control), (iv) `kill` (`killTree` in `stop()`).
   - `#fence()` runs at entry, after EVERY await (a–i), and right before (i–iii) (M1). Any trip transitions `starting -> stopping` and cleans up spawned child + `forward --list` via `lease.serial`. Before `kill` (iv), check `child && alive(child)` right after any await; teardown uses direct `#t.run(adb, ["-P", serverPort, "-s", lease.serial, ...])` bypassing `#guard()`/`#stopping`.
2. **Blast radius & `/reset` without restart**:
   - `stuck` locks ONLY `deviceId` (`503 TEARDOWN_FAILED` on `/session` and `/stream` for `deviceId`); `maxStreams` excludes stuck sessions so other devices stream normally.
   - `POST /__vibesquad/device/<id>/reset`: `POST` only (`405`), `ID_RE` (`404`), `deviceGate` (owner-role paired device on meshnet HTTPS ok; relay/agent/non-owner `403`; unauth `401`). Returns `409` for `none`/`starting`/`active`/`closed`; while `stopping` joins `#stopP` and returns that pass's `200` (`closed`) or `503` (`stuck`); from `stuck` starts a fresh `#stopP` (`stuck -> stopping`) and returns `200` or `503`.
3. **Unresponsive child, `shutdown()`, and next server start**:
   - `stop()` settles on `exit` OR `error` (L1), retries 3× (`[250, 1000, 3000]ms`), then ends `stuck` (no infinite timer).
   - `shutdown()` runs 1 final pass per lease (joining `#stopP` if already `stopping`, starting fresh if `stuck`). If any lease remains `stuck`, `shutdown()` **skips `adb kill-server`**, keeps `#forwards` pinned, and throws `SHUTDOWN_UNCONFIRMED` naming stuck `deviceId`(s) so `/reset` or a later `shutdown()` can retry.
   - `installDeviceShutdown` (`serve.mjs`) logs `SHUTDOWN_UNCONFIRMED` per device and **never blocks exit or restart** (re-raises the signal). On next server start: `DeviceHost` adopts the existing loopback-verified adb server on `VS_ADB_SERVER_PORT` (`DEVICE_HOST.md` Option B; loopback re-checked on start and every forward); any orphaned scrcpy child/forward from the dead process is a documented R6 residual cleared by `adb -P <port> kill-server` + `verifyRecovery()` (scrcpy ignores new connects after its first two).
4. **Master-relative Tier A scope (all diffs vs `9a4c9e58c` are reviewed)**:
   - **Rewritten boundary**: `server/device-host.mjs` (`#leases`, `StreamLease`, `acquireStreamLease`/`retryLeaseStop`/`leaseState`, `listDevices:485`, `removeForward` by `lease.serial` + `--list`, fenced `spawnScrcpyServer` + `exit|error`, `openForwardStream`/`buildStdioForwardArgs`, `shutdown:383` + `verifyRecovery:404`); `server/device-stream.mjs` (thin client of `lease`; demuxer/SPS-PPS/control encoders ported verbatim from P3); `server/device-routes.mjs` (drop global `poisoned()`/`retryTimer`, exclude stuck from `maxStreams`, per-device `stuck` 503, add `POST /reset`; `deviceGate`/tokens/input ported verbatim from P3); `server/device-fake.mjs` (lease API); `docs/lanes/android-app/{DEVICE_HOST,PHONE_THREAT_MODEL}.md`.
   - **Added/changed vs master (Tier A scope; note: ported verbatim from `unit-and-phone-p3@e1be713a6`)**: `server/device-ws.mjs`, `server/relay-tunnel.mjs` (+1 denylist `/__vibesquad/device/`), `server/serve.mjs` (+16 mount + shutdown), `docs/lanes/android-app/E5_THREAT_MODEL.md` (+7), `CREDITS.md`, `public/THIRD-PARTY-LICENSES.txt`, `test/fixtures/device-shutdown-child.mjs`.

## Units & parallel table
| Block | Touches | Clashes with |
|---|---|---|
| L1 · Host lease (`tierA`) | `server/device-host.mjs`, `test/device-host-lease.test.mjs`, `test/device-host.test.mjs` | none (base `9a4c9e58c`) |
| L2 · Stream + routes + fake (`tierA`) | `server/device-stream.mjs`, `server/device-routes.mjs`, `server/device-fake.mjs`, `server/device-ws.mjs`, `server/relay-tunnel.mjs`, `server/serve.mjs`, `CREDITS.md`, `public/THIRD-PARTY-LICENSES.txt`, `docs/lanes/android-app/{DEVICE_HOST,PHONE_THREAT_MODEL,E5_THREAT_MODEL}.md`, `test/device-{stream,routes,routes-meshnet}.test.mjs`, `test/fixtures/device-shutdown-child.mjs` | L1 (`device-host.mjs` lease API; serialize after L1) |

## Review points (named tests, controllable fake child + fake adb)
1. **RP1 (H1 · fresh stop from `stuck`)** [`device-host-lease.test.mjs`]: `#stopP` clears on settle; `retryLeaseStop`/`shutdown` from `stuck` runs a fresh stop pass (does not replay old rejected promise).
2. **RP2 (Hub67a · single-flight double `/reset` from `stuck`)** [`device-host-lease.test.mjs` + `device-routes.test.mjs`]: two concurrent `/reset` calls from `stuck` move `stuck -> stopping` once, share ONE new `#stopP`, both get its `200`/`503`.
3. **RP3 (M1 · `/reset` state & auth matrix)** [`device-routes.test.mjs` + `device-routes-meshnet.test.mjs`]: `409` for `none`/`starting`/`active`/`closed`; while `stopping` joins `#stopP` → `200`/`503`; `GET` → `405`; bad id → `404`; relay/agent/non-owner → `403`; meshnet HTTPS owner → `200`.
4. **RP4 (M2 · `shutdown()` with leftover `stuck` lease)** [`device-host-lease.test.mjs`]: skips `adb kill-server`, keeps `#forwards` pinned, throws `SHUTDOWN_UNCONFIRMED` naming `deviceId`; subsequent `/reset` or `shutdown()` retries and succeeds.
5. **RP5 (Hub67b · non-blocking exit + next-start recovery)** [`device-routes.test.mjs` + `device-shutdown-child.mjs`]: `SHUTDOWN_UNCONFIRMED` is logged and process still exits by signal (never blocks restart); next start re-verifies loopback on `VS_ADB_SERVER_PORT` and `verifyRecovery()` clears leftover state.
6. **RP6 (L1 · `#rollbackForward` `:560` & `verifyRecovery` pin)** [`device-host-lease.test.mjs`]: host-wide rollback (`:560`) and `verifyRecovery` stop `#leases` first and never drop `#forwards` pinned by a lease in `#leases`.
7. **RP7 (L2 · fence mid-connect post-spawn cleanup)** [`device-host-lease.test.mjs`]: `shutdown()` during `readFirstByte` trips `#fence()`, kills the spawned child, and cleans `adb forward --list` via `lease.serial`.

## Additional transition tests
- `none -> starting -> active` + R2 `releaseForward` (confirmed drop updates `forwardPorts`, failed drop keeps port for `stop()`).
- `acquire` guards: vanished `id` → `UNKNOWN_DEVICE` (no pin); `acquire` during `starting`/`stopping`/`stuck` → `LEASE_BUSY`.
- Start failure after spawn (`forward`/`connect` throws → kills child + cleans `forward --list`); concurrent `stop()` mid-start disposes late arrivals.
- Vanished-device `stop()` removes forward by `lease.serial` then next `listDevices()` reaps `id`; spawn `error` settles immediately (no 5 s stall); `stuck` excluded from `maxStreams` (second device streams).

Verify: `node --test test/device-host.test.mjs test/device-host-lease.test.mjs test/device-stream.test.mjs test/device-routes.test.mjs test/device-routes-meshnet.test.mjs` → expect all pass, 0 failures, 0 skipped.
