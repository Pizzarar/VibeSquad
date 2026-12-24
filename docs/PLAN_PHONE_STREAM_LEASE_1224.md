# PLAN · Phone Stream Lease (`@and` / `android-app`, idea-2868)
Base: `origin/master` `9a4c9e58c`. P3 reference (read-only): `unit-and-phone-p3@e1be713a6`.
Goal: replace P3's split `DeviceHost`/`DeviceStream` ownership (r6 FAIL H1/M1/L1) with one `DeviceHost`-owned per-device `StreamLease` `{deviceId, serial, scrcpyChild, forwardPorts, state}`.

## Decided (existing primitives checked)
- `DeviceHost` poison & `verifyRecovery()` (`server/device-host.mjs:262,404`): keep for adb-server/rollback/emulator-stop poison; a stuck stream teardown is per-device `stuck`, NOT host poison.
- `#fence()` (`server/device-host.mjs:295`): reuse for shutdown/poison gating on every `await` resume and before every start side effect.
- P1b per-port `unresolved` flags (`server/device-host.mjs:243`): unchanged; `shutdown()` (`:383`) awaits all `#leases` before `#stopAndConfirm`.
- `listDevices()` reap (`server/device-host.mjs:485`): add `&& !this.#leases.has(id)` so `#byId`/`#bySerial` stay pinned until the lease closes (fixes H1).
- `killTree` (`server/proc-tree.mjs`, `:17`) + P3 `adb forward --list` reconcile: reused inside `StreamLease.stop()`.

## Lease contract & state table
`BaseHost.#leases` (`Map<id, StreamLease>`) is the single owner. `host.acquireStreamLease(id, opts)` checks `#fence()`, resolves `serial` via `#serialOf(id)` (`:270`), rejects `LEASE_BUSY`/`TEARDOWN_FAILED` if `#leases.has(id)`, atomically inserts `starting`, and returns `{start(), stop(), openForwardStream(p), releaseForward(p), state, held}`. `DeviceStream` becomes a client of `lease.start()`/`stop()`.

| From | To | Trigger & invariant |
|---|---|---|
| `none` | `starting` | `acquireStreamLease(id)`: `#fence()`, pin `id`/`serial` in `#leases` |
| `starting` | `active` | `lease.start()` finishes: jar pushed (if `!skipPush`), scrcpy spawned, forward verified loopback |
| `starting` | `stopping` | Error, `#fence()` trip mid-start, or concurrent `stop()`/`shutdown()` |
| `active` | `stopping` | `lease.stop()` or `host.shutdown()` (idempotent: returns same in-flight promise) |
| `stopping` | `closed` | Child settled (`exit` OR `error`) AND all `forwardPorts` removed/absent from `forward --list` via `lease.serial`; delete from `#leases` |
| `stopping` | `stuck` | After 3 bounded retries (`[250, 1000, 3000]ms`), child still alive past `scrcpyStopTimeoutMs` (5 s) or forward still listed; reject `TEARDOWN_FAILED` |
| `stuck` | `stopping` | Explicit owner `POST /__vibesquad/device/<id>/reset` → `host.retryLeaseStop(id)`, or `host.shutdown()` (1 final pass) |
| `closed` | `none` | Entry gone from `#leases`; next `listDevices()` (`:485`) may reap vanished `id`/`serial` |

## Settled rules (1–4)
1. **Fence (every `await` and side effect in stream start)**:
   - Awaits: (a) `pushFile` (if `!skipPush`), (b) `#t.sdkPaths()`, (c) `#ensureServer(adb)`, (d) `#assertLoopbackListener(serverPort)`, (e) `adb forward --no-rebind`, (f) `#assertLoopbackListener(port)`.
   - Side effects: (i) `spawn` (`#t.spawn` scrcpy), (ii) `forward` (`adb forward --no-rebind`), (iii) `connect` (`openForwardStream`), (iv) `kill` (`killTree` in `stop()`).
   - `#fence()` runs at entry, after EVERY await (a–f), and immediately before (i–iii) (fixes M1). A `#fence()` trip transitions `starting -> stopping` and tears down via `lease.serial`. Before `kill` (iv), check `child && alive(child)` right after any await; teardown bypasses `#guard()`/`#stopping` via direct `#t.run(adb, ["-P", serverPort, "-s", lease.serial, ...])` so `shutdown()` and poisoned hosts can still clean up.
2. **Blast radius & recovery without restart**:
   - `stuck` locks ONLY `deviceId` (`503 TEARDOWN_FAILED` on `/session` and `/stream` for `deviceId`); stuck leases do not consume `maxStreams` for other devices.
   - Owner recovery: `POST /__vibesquad/device/<id>/reset` (behind `deviceGate`) → `host.retryLeaseStop(id)`. Success moves `stuck -> stopping -> closed` and deletes the lease (usable immediately, no server restart); failure keeps `stuck` (`503`, naming remaining `child`/`forward`). Host-level `host.poisoned` still recovers via `host.verifyRecovery()` (`:404`).
3. **Child that never exits after kill**:
   - `stop()` settles on `exit` OR `error` (fixes L1: spawn error never stalls 5 s). If `killTree` + 5 s wait times out, `stop()` runs at most 3 retries (`[250, 1000, 3000]ms`), then ends `stuck` and rejects `TEARDOWN_FAILED` (no infinite timer). Only explicit `retryLeaseStop(id)` (`/reset`) or `shutdown()` (1 final pass) retries.
4. **P3 carry-over vs rewritten boundary**:
   - **Unchanged from `unit-and-phone-p3@e1be713a6`** (outside new Tier A diff): `server/device-ws.mjs`, `server/relay-tunnel.mjs`, `server/serve.mjs`, `CREDITS.md`, `public/THIRD-PARTY-LICENSES.txt`, `docs/lanes/android-app/E5_THREAT_MODEL.md`, `test/device-routes-meshnet.test.mjs`, `test/fixtures/device-shutdown-child.mjs`; inside `device-routes.mjs`: `deviceGate`, token mint/bind, per-controller input scoping/rate-limit/`dropInput`; inside `device-stream.mjs`: `ScrcpyDemuxer`, SPS/PPS bounds (`parseSps`/`parsePps`/`validateParamSets`), control encoders.
   - **Changed (Tier A review scope)**: `server/device-host.mjs` (`#leases`, `StreamLease`, `acquireStreamLease`/`retryLeaseStop`/`leaseState`, `listDevices:485` reap guard, `removeForward` by `lease.serial` + `--list`, fenced `spawnScrcpyServer` + `exit|error`, `openForwardStream`/`buildStdioForwardArgs`, `shutdown:383` walks `#leases`); `server/device-stream.mjs` (drop `#server`/`#fwdPort`/`#release*`/`retryTeardown`, delegate to `lease`); `server/device-routes.mjs` (drop global `poisoned()`/`retryTimer`, per-device `stuck` 503, add `POST /__vibesquad/device/<id>/reset`); `server/device-fake.mjs` (add lease methods); `docs/lanes/android-app/{DEVICE_HOST,PHONE_THREAT_MODEL}.md`.

## Units & parallel table
| Block | Touches | Clashes with |
|---|---|---|
| L1 · Host lease (`tierA`) | `server/device-host.mjs`, `test/device-host-lease.test.mjs`, `test/device-host.test.mjs` | none (base on `9a4c9e58c`) |
| L2 · Stream + routes + fake (`tierA`) | `server/device-stream.mjs`, `server/device-routes.mjs`, `server/device-fake.mjs`, P3 unchanged files above, `docs/lanes/android-app/{DEVICE_HOST,PHONE_THREAT_MODEL,E5_THREAT_MODEL}.md`, `test/device-stream.test.mjs`, `test/device-routes.test.mjs`, `test/device-routes-meshnet.test.mjs` | L1 (`device-host.mjs` lease API; serialize after L1) |

## Tests (one per transition, controllable fake child + fake adb)
File: `test/device-host-lease.test.mjs` (plus updated `test/device-stream.test.mjs`, `test/device-routes.test.mjs`, unchanged `test/device-host.test.mjs`, `test/device-routes-meshnet.test.mjs`).
1. `none -> starting -> active`: acquire pins `id`/`serial`; `listDevices()` dropping device does NOT reap while leased.
2. `starting -> stopping` (fence): shutdown or poison during `sdkPaths`/`#ensureServer`/`forward` await aborts before `spawn`/`forward` and cleans up.
3. `starting -> stopping` (concurrent `stop()`): `stop()` mid-start disposes late-arriving child/forward.
4. `active -> stopping -> closed` (vanished device): `listDevices()` drops device, `stop()` removes forward by `lease.serial` (no `UNKNOWN_DEVICE`), next `listDevices()` reaps `id`.
5. `active -> stopping -> closed` (spawn `error`): fake child emits `error` (no `exit`); `stop()` settles immediately without 5 s stall.
6. `stopping -> stuck`: fake child ignores kill past timeout + 3 retries → `stuck`, `TEARDOWN_FAILED`, blocks only `deviceId`; second device streams normally.
7. `stuck -> stopping -> closed`: `retryLeaseStop(id)` / `POST /__vibesquad/device/<id>/reset` succeeds once fake child exits → lease cleared, device streams again without restart.
8. `shutdown()`: walks active + stuck leases (1 final pass), awaits each, then stops adb server.

Verify: `node --test test/device-host.test.mjs test/device-host-lease.test.mjs test/device-stream.test.mjs test/device-routes.test.mjs test/device-routes-meshnet.test.mjs` → expect all pass, 0 failures, 0 skipped.
