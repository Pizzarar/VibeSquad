# PLAN · Phone Stream Lease (`@and` / `android-app`, idea-2868, r2)
Base: `origin/master` `9a4c9e58c`. P3 reference (read-only): `unit-and-phone-p3@e1be713a6`.
Goal: replace P3's split `DeviceHost`/`DeviceStream` ownership (r6 FAIL H1/M1/L1) with one `DeviceHost`-owned per-device `StreamLease` `{deviceId, serial, scrcpyChild, forwardPorts, state, #stopP}`.

## Decided (existing primitives checked)
- `DeviceHost` poison & `verifyRecovery()` (`server/device-host.mjs:262,404`) + `#rollbackForward` `kill-server` (`:558`): stay host-wide for adb-server/rollback/emulator-stop failures; a stuck stream teardown is per-device `stuck`, NOT host poison. `verifyRecovery()` stops `#leases` first and never clears `#forwards` still pinned by any entry in `#leases`.
- `#fence()` (`server/device-host.mjs:295`): reuse for shutdown/poison gating after every `await` and before every start/connect side effect.
- P1b per-port `unresolved` flags (`server/device-host.mjs:243`): unchanged; `shutdown()` (`:383`) awaits all `#leases` before `#stopAndConfirm`.
- `listDevices()` reap (`server/device-host.mjs:485`): add `&& !this.#leases.has(id)` so `#byId`/`#bySerial` stay pinned until the lease closes (fixes H1).
- `killTree` (`server/proc-tree.mjs:7`, imported `server/device-host.mjs:17`) + P3 `adb forward --list` reconcile: reused inside `StreamLease.stop()`.

## Lease contract & state table
`BaseHost.#leases` (`Map<id, StreamLease>`) is the single owner. `host.acquireStreamLease(id, opts)` checks `#fence()`, checks `#leases.has(id)` (`LEASE_BUSY`), resolves `serial` via `#serialOf(id)` (`:270`, `UNKNOWN_DEVICE` before any pin), atomically inserts `starting`, and returns `{start(), stop(), state, held}`. `lease.start()` owns push, spawn, forward, connect (`openForwardStream` video/control + `readFirstByte` + `waitReadable`), and R2 post-connect forward drop, returning `{video, control}`; `DeviceStream` becomes a thin client of `lease.start()`/`stop()`. Per-lease mutex: one in-flight `#stopP` per lease; `stop()`, `retryLeaseStop(id)`, and `shutdown()` all join `#stopP` (double reset returns the same promise).

| From | To | Trigger & invariant |
|---|---|---|
| `none` (vanished) | `none` | `acquireStreamLease(id)` with unknown `id` → throws `UNKNOWN_DEVICE` before any pin |
| `starting\|active\|stopping\|stuck` | same | `acquireStreamLease(id)` while `#leases.has(id)` → throws `LEASE_BUSY` |
| `none` | `starting` | `acquireStreamLease(id)`: `#fence()`, pin `id`/`serial` in `#leases` |
| `starting` | `active` | `lease.start()` finishes: push, spawn, verified forward, video dummy byte + control meta ready, R2 `releaseForward` (confirmed drop removes port from `forwardPorts`; failed drop keeps port for `stop()`) |
| `starting` | `stopping` | Error after spawn (`forward`/`connect` throws), `#fence()` trip, or concurrent `stop()`/`shutdown()`: kills child + cleans `forward --list` via `lease.serial` |
| `active` | `stopping` | `lease.stop()` or `host.shutdown()` (idempotent: joins `#stopP`) |
| `stopping` | `closed` | Child settled (`exit` OR `error`) AND all `forwardPorts` removed/absent from `forward --list` via `lease.serial`; delete from `#leases` |
| `stopping` | `stuck` | After 3 retries (`[250, 1000, 3000]ms`), child alive past `scrcpyStopTimeoutMs` (5 s) or forward still listed; reject `TEARDOWN_FAILED` |
| `stuck` | `stopping` | Explicit `POST /__vibesquad/device/<id>/reset` → `host.retryLeaseStop(id)`, or `host.shutdown()` (1 final pass; both join `#stopP`) |
| `closed` | `none` | Entry deleted from `#leases`; next `listDevices()` (`:485`) may reap vanished `id`/`serial` |

## Settled rules (1–4)
1. **Fence (every `await` and side effect in stream start)**:
   - Awaits: (a) `pushFile` (if `!skipPush`), (b) `#t.sdkPaths()`, (c) `#ensureServer(adb)`, (d) `#assertLoopbackListener(serverPort)`, (e) `adb forward --no-rebind`, (f) `#assertLoopbackListener(port)`, (g) connect `readFirstByte` + `sleep(retryMs)` retry loop, (h) `waitReadable` (device meta), (i) R2 `removeForward`/`forward --list`.
   - Side effects: (i) `spawn` (`#t.spawn` scrcpy), (ii) `forward` (`adb forward --no-rebind`), (iii) `connect` (`openForwardStream` video + control), (iv) `kill` (`killTree` in `stop()`).
   - `#fence()` runs at entry, after EVERY await (a–i), and immediately before (i–iii) (fixes M1). Any trip transitions `starting -> stopping` and tears down via `lease.serial`. Before `kill` (iv), check `child && alive(child)` right after any await; teardown uses direct `#t.run(adb, ["-P", serverPort, "-s", lease.serial, ...])` bypassing `#guard()`/`#stopping` so `shutdown()` and poisoned hosts can still clean up.
2. **Blast radius & recovery without restart**:
   - `stuck` locks ONLY `deviceId` (`503 TEARDOWN_FAILED` on `/session` and `/stream` for `deviceId`); `maxStreams` in `device-routes.mjs` counts only non-stuck sessions so other devices stream normally.
   - Recovery route: `POST /__vibesquad/device/<id>/reset` (POST only → `405` otherwise; `ID_RE` → `404` otherwise; behind `deviceGate`: owner-role paired device on meshnet HTTPS allowed, relay/agent/non-owner `403`, unauth `401`; `409` unless `host.leaseState(id) === "stuck"`). Calls `host.retryLeaseStop(id)` (joins `#stopP`): success → `200` (`closed`, usable with no restart); failure → `503 TEARDOWN_FAILED` naming remaining `child`/`forward`.
3. **Child that never exits after kill & shutdown outcome**:
   - `stop()` settles on `exit` OR `error` (fixes L1: spawn error never stalls 5 s). After 3 retries (`[250, 1000, 3000]ms`), lease ends `stuck` and rejects `TEARDOWN_FAILED` (no infinite timer). Only `/reset` or `shutdown()` (1 final pass, joining `#stopP`) retries. If `shutdown()`'s final pass leaves any lease `stuck`, `shutdown()` throws `SHUTDOWN_UNCONFIRMED` naming the stuck `deviceId`(s) and never claims the child is gone.
4. **Master-relative Tier A scope (all diffs vs `9a4c9e58c` are reviewed)**:
   - **Rewritten boundary**: `server/device-host.mjs` (`#leases`, `StreamLease`, `acquireStreamLease`/`retryLeaseStop`/`leaseState`, `listDevices:485`, `removeForward` by `lease.serial` + `--list`, fenced `spawnScrcpyServer` + `exit|error`, `openForwardStream`/`buildStdioForwardArgs`, `shutdown:383` + `verifyRecovery:404` lease handling); `server/device-stream.mjs` (thin client of `lease.start()`/`stop()`; demuxer, SPS/PPS bounds, control encoders ported verbatim from P3); `server/device-routes.mjs` (drop global `poisoned()`/`retryTimer`, exclude stuck from `maxStreams`, per-device `stuck` 503, add `POST /reset`; `deviceGate`/tokens/input scoping ported verbatim from P3); `server/device-fake.mjs` (lease API); `docs/lanes/android-app/{DEVICE_HOST,PHONE_THREAT_MODEL}.md`.
   - **Added/changed vs master (Tier A scope; note: content ported verbatim from `unit-and-phone-p3@e1be713a6`)**: `server/device-ws.mjs` (new), `server/relay-tunnel.mjs` (+1 denylist `/__vibesquad/device/`), `server/serve.mjs` (+16 mount + shutdown), `docs/lanes/android-app/E5_THREAT_MODEL.md` (+7), `CREDITS.md`, `public/THIRD-PARTY-LICENSES.txt`, `test/fixtures/device-shutdown-child.mjs`.

## Units & parallel table
| Block | Touches | Clashes with |
|---|---|---|
| L1 · Host lease (`tierA`) | `server/device-host.mjs`, `test/device-host-lease.test.mjs`, `test/device-host.test.mjs` | none (base `9a4c9e58c`) |
| L2 · Stream + routes + fake (`tierA`) | `server/device-stream.mjs`, `server/device-routes.mjs`, `server/device-fake.mjs`, `server/device-ws.mjs`, `server/relay-tunnel.mjs`, `server/serve.mjs`, `CREDITS.md`, `public/THIRD-PARTY-LICENSES.txt`, `docs/lanes/android-app/{DEVICE_HOST,PHONE_THREAT_MODEL,E5_THREAT_MODEL}.md`, `test/device-{stream,routes,routes-meshnet}.test.mjs`, `test/fixtures/device-shutdown-child.mjs` | L1 (`device-host.mjs` lease API; serialize after L1) |

## Tests (one per transition + mutex/auth, controllable fake child + fake adb)
Files: `test/device-host-lease.test.mjs` (L1), `test/device-stream.test.mjs` + `test/device-routes.test.mjs` + `test/device-routes-meshnet.test.mjs` (L2), `test/device-host.test.mjs` (unchanged regression).
1. `none -> starting -> active` + R2 `releaseForward`: acquire pins `id`/`serial`, `listDevices()` drop does not reap; R2 confirm deletes port from `forwardPorts`, R2 failure keeps port for `stop()`.
2. `acquire` guards: vanished `id` → `UNKNOWN_DEVICE` (no pin); `acquire` during `starting`/`stopping`/`stuck` → `LEASE_BUSY`.
3. `starting -> stopping` (fence): shutdown/poison during `sdkPaths`, `#ensureServer`, `forward`, or right before `openForwardStream` / connect awaits aborts cleanly without side effects.
4. `starting -> stopping` (start failure after spawn): `forward` or `connect` throws → kills child + cleans `forward --list` via `lease.serial`.
5. `starting -> stopping` (concurrent `stop()`): `stop()` mid-start disposes late-arriving child/forward.
6. `active -> stopping -> closed` (vanished device): `listDevices()` drops device, `stop()` removes forward by `lease.serial` (no `UNKNOWN_DEVICE`), next `listDevices()` reaps `id`.
7. `active -> stopping -> closed` (spawn `error`): fake child emits `error` (no `exit`); `stop()` settles immediately without 5 s stall.
8. `stopping -> stuck`: fake child ignores kill past timeout + 3 retries → `stuck`, `TEARDOWN_FAILED`, blocks only `deviceId`; `maxStreams` excludes stuck lease so a second device streams normally.
9. `stuck -> stopping -> closed` + mutex: double `/reset` joins single `#stopP`; `/reset` vs `shutdown()` joins `#stopP`; retry succeeds once child exits → device usable without restart.
10. `shutdown()` final pass: walks active + stuck leases; failed final pass throws `SHUTDOWN_UNCONFIRMED` naming stuck `deviceId` (never claims child is gone).
11. `/reset` auth & HTTP (`test/device-routes.test.mjs` + `device-routes-meshnet.test.mjs`): `GET` → 405, bad id → 404, active lease → 409, relay/non-owner/agent → 403, owner on meshnet HTTPS → 200.

Verify: `node --test test/device-host.test.mjs test/device-host-lease.test.mjs test/device-stream.test.mjs test/device-routes.test.mjs test/device-routes-meshnet.test.mjs` → expect all pass, 0 failures, 0 skipped.
