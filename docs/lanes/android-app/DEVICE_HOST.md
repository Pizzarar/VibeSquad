# DeviceHost (`server/device-host.mjs`) — @and phone pane, P1a

One async interface for "where adb / the emulator / scrcpy run", so P3 (stream), P5 (deploy) and P6 (pairing) never care whether the device is on this machine or over ssh. Plan: `docs/PLAN_ANDROID_PHONE_PANE_1219.md` (P1). The SDK installer/prober is `server/device-sdk-setup.mjs` (P1b; host = mediapp, decided by the owner).

## Config
| Env / option | Meaning |
|---|---|
| `VS_DEVICE_HOST` | `local` (default) or `ssh:<alias>` (alias `[A-Za-z0-9_.-]`, not starting with `-`) |
| `VS_DEVICE_SDK_ROOT` / `sdkRoot` | SDK root. Local default: `ANDROID_SDK_ROOT`, `ANDROID_HOME`, then `~/.vibesquad/android-sdk`. ssh: required, a Windows path |
| `VS_ADB_SERVER_PORT` / `adbServerPort` | The VS-owned adb server port, default `5137` (1024–65535, never `5037`). Passed as `-P` on every adb call and as `ANDROID_ADB_SERVER_PORT` to adb/emulator children (locally and in the ssh script) |
| `VS_DEVICE_REMOTE_STAGE` / `remoteStage` | ssh only. **Owner-configured and trusted; never agent- or user-supplied.** The owner creates it on the Windows box. Absolute path like `C:\VsStage`, `A-Za-z0-9._-` and `\` only, no spaces, no `..`. Each upload goes to a random `vs-<hex>` subdir, removed afterwards. A junction/symlink planted at that root by someone with write access to the machine is out of scope (the root is trusted) |
| `VS_DEVICE_PRACTICE_AVD` / `practiceAvd` | **Server-configured only; never client-supplied.** AVD name checked against `AVD_RE` (`[A-Za-z0-9_.-]+`, no leading `-`, no `..`). On a `local` (or `fake`) host it defaults to `vs_pixel_x86_64`. On an `ssh:<alias>` host there is **no default**: unset means the practice phone is not set up, and the pane hides the Start button |

`createDeviceHost(config)` returns **one shared object per resolved target** (module-level registry keyed on `local` / `ssh:<alias>`); later calls for the same target return the first object and ignore their config. Boot queue and console-port bookkeeping are also keyed per target, so even two directly constructed objects for one machine share one queue. `resetDeviceHostRegistry()` is a test seam.

## Interface (typed methods only — there is NO generic `adb(args)`)
Raw adb is private to the module and only runs fixed argv shapes (`devices`, `version`, and `-s <serial> shell|install -r|push|emu kill|forward --no-rebind tcp:<p> localabstract:<n>|forward --remove tcp:<p>`, plus `start-server`). adb's own dispatch (`wait-for-device <cmd>`, `-a`, `-H`, `server`…) therefore never sees caller-chosen tokens.
- `listDevices() -> [{id, serial, state, kind:'emulator'|'phone'}]`. `id` is a server-minted `dev_…`; `serial` is that same opaque id.
- `shell(id, argv, {timeoutMs}) -> {code, stdout, stderr}`: `argv` is what follows `adb -s <serial> shell`, parsed by the **device's** shell. Output is serial-redacted.
- `install(id, apk) -> {ok:true, stageCleanup:'ok'|'failed'}` (`stopEmulator` of an emulator whose child already died only drops the record and sends no `emu kill`) / `pushFile(id, local, remote)` same shape. Throws `INSTALL_FAILED`/`PUSH_FAILED` (error carries `.stageCleanup`). A failed staged-file cleanup logs a `console.warn`.
- `forward(id, deviceSpec) -> {localPort}`: runs `adb -P <vs port> forward --no-rebind tcp:<port> localabstract:<name>` on OUR server, then **verifies the listener** (see "VS owns its adb server"). `deviceSpec` must be `localabstract:<name>`; the port is a random 20000–59999 pick, retried only on address-in-use / existing-forward errors (any other adb error is `FORWARD_FAILED` at once; 8 collisions also fail). A listener that is not 127.0.0.1/::1 only: the forward is removed (`forward --remove tcp:<port>`, the same plain name adb stored), a warning is logged, and `ADB_NONLOOPBACK` is thrown; no visible listener is `VERIFY_FAILED`. `removeForward(id, localPort)` only removes forwards this host created and keeps the port tracked if adb fails (retry works).
- `shutdown()` (P1b): `kill-server` on OUR adb port, confirmed exit 0 + empty port, else poisons and throws `SHUTDOWN_UNCONFIRMED`. Over ssh the server is detached (see P1b section), so VS shutdown must call it.
- `bootEmulator(avdName, {timeoutMs, pollMs, gpu}) -> {id}`, `stopEmulator(id)` (only emulators this host booted), `sdkPaths() -> {adb, emulator, sdkRoot}` (throws `SDK_NOT_INSTALLED`), scrcpy spawning is private to `StreamLease` (see "Stream lease"); there is no public `spawnScrcpyServer`.
- Dropped on purpose: `reverse`, `wait-for-device`, `tcpip`, `connect`/`pair`/`disconnect`, raw `devices` output. P6 adds typed pair/connect later.
Errors are `DeviceHostError` with a stable `.code`.

### P3 note: scrcpy must use `tunnel_forward=true`
`reverse` is gone (adb's `reverse tcp:` binds all interfaces on the phone). P3 runs the scrcpy server with `tunnel_forward=true` and connects through `forward(id, "localabstract:scrcpy_<scid>")`, which gives a verified-loopback host port (`tcp:<port>`).

## Security rules (enforced in code, tested)
1. **Loopback only.** No `-a`, no `-H`/`-L`, no adb server redirection env; the ONLY port flag is VS's own fixed `-P <VS_ADB_SERVER_PORT>` (default 5137), never a caller-chosen one; VS starts and uses its own adb server (never `-a`), and every server and forward listener is verified loopback-only after it appears.
2. **No shell.** `spawn(file, argv, {shell:false})`; children get their own process group; timeouts kill the tree via `server/proc-tree.mjs` `killTree`.
3. **Opaque ids.** Callers and URLs only see `dev_…`; adb output and errors are redacted (known serials -> ids; `emulator-NNNN`, `IP:port` generically).
4. Install/push take only existing absolute local files; `install` needs a `.apk`.

## Threat model
**In scope** (the code defends against these):
- *Accidental exposure*: an adb server on our port started with `-a` by a misconfigured tool or a Studio/IDE setting; ssh-config `LocalForward`/`DynamicForward` entries (we put `ClearAllForwardings=yes` first); a forward that ends up on a wildcard address.
- *Failure paths that leave a listener live or untracked*: a refused forward is removed; if removal fails we `kill-server` and re-check the port; if that also fails (or cannot be checked) the host is **poisoned** (`HOST_POISONED` on every public call except `shutdown()` and `stopEmulator` of an emulator this host booted (both stay reachable so cleanup can still run), `createDeviceHost` keeps returning the SAME poisoned instance: a poisoned host is recovered with `verifyRecovery()`, never recreated). All of it is logged loudly (`console.error`).
- *Fail-open checks*: every listener check fails closed. An unreadable `/proc/net/tcp` or `tcp6` (only an absent `tcp6`, meaning no IPv6 stack, is treated as "no v6 listeners"), a nonzero PowerShell exit, a query error, or no visible listener all mean verification failed. The server-port check is **not cached**: it runs at start and again before every forward. `start-server` and its bind probe count against the boot deadline.
**Out of scope** (documented, not defended):
- A hostile process running as the same OS user: it already has every privilege adb would give it and can race ports or impersonate an adb server.
- Big-endian hosts: listener decoding refuses (`UNSUPPORTED_ENDIANNESS`) rather than mis-decode.
- A remote adb client that outlives its lost ssh connection: after a dropped link (exit 255) a delayed `adb forward` could still run on the remote box *after* our `kill-server` and recreate a forward. That is a remote process outliving its transport; confirmed real by the P1b live smoke and left as a documented residual (see Known gaps and the live smoke section).
- *Adopting a pre-existing loopback adb server on port 5137* is intended (the detached server survives VS restarts, so the next start finds it). Accepted residual: 5137 is VS-reserved, and a foreign adb that is already listening on loopback there counts as the hostile same-user case (it is verified loopback-only, never trusted for more). A foreign WILDCARD server there is refused and stopped (see failed-startup cleanup below).
- Residuals owned by later blocks: the USB-claim conflict between two adb servers (P6, below) and the ssh `emu kill` port-reuse race (Boot section).

## VS owns its adb server (Option B)
Why not a host-qualified forward spec? AOSP `socket_spec.cpp` (`socket_spec_listen`, packages/modules/adb, `main` at `1cf2f017`) does bind `tcp:localhost:<port>` on loopback regardless of `-a` (`hostname.empty() && gListenAll` is the only any-address branch), **but** stock platform-tools (33.0.3 / 34.0.5 / 35.0.2) rejects such forward specs in `adb_utils.cpp` before they reach it (Sol's finding), and `ParseNetAddress` rejects port 0 anyway. So hostless `tcp:<port>` is the only usable form, and a hostless spec follows the *running server's* bind policy (a foreign server started with `-a` binds every interface). Therefore:
1. VS runs **its own** adb server on `VS_ADB_SERVER_PORT` (default 5137): `adb -P <port> start-server` (no `-a`) before the first adb call, `-P <port>` on every call, `ANDROID_ADB_SERVER_PORT=<port>` for adb/emulator children. Ownership rules, reconciled with the detached server: port 5137 is VS-reserved. A server already listening there on **loopback** is ADOPTED (that is how a detached server survives a VS restart; a foreign loopback adb counts as the hostile same-user case, out of scope). A server on a **wildcard/non-loopback** address is never used: startup refuses (`ADB_NONLOOPBACK`) AND stops it (kill-server, then proves the port stays empty; poisons if it cannot). Any failed or aborted startup gets the same stop-and-prove cleanup.
2. **Verify the effect**, don't trust flags. Right after `start-server`, and after every `forward`, the listener on that port must be loopback only. Local Linux: parse `/proc/net/tcp` and `/proc/net/tcp6` (state `0A`; `127.x`, `::1`, `::ffff:127.x` are loopback; `0.0.0.0` / `::` / anything else is not). Local Windows and over ssh to Windows: `Get-NetTCPConnection -State Listen -LocalPort <p>` and check `LocalAddress`. Other local OSes fail closed (`VERIFY_UNAVAILABLE`). A wildcard server is refused (`ADB_NONLOOPBACK`) and stopped by the failed-startup cleanup (the port is VS-reserved); if the stop cannot be proven the host is poisoned and the owner runs `adb -P <port> kill-server`. An outcome we cannot know (timeout, OpenSSH exit 255, a signal/killed exit) is thrown as `ETIMEDOUT`/`TRANSPORT_LOST` and treated as ambiguous: the forward is always `--remove`d, then after a 300 ms settle the port is re-checked, and a listener (or an unreadable check) goes on to `kill-server` and poison. A wildcard *forward* listener is rolled back: `forward --remove`, else `kill-server` of our own server plus a re-check, else the host is poisoned.
3. Over ssh the listener is on the **remote** machine's loopback; P3 must reach it through its own authenticated channel, not by opening a port.

**P6 item: USB-claim conflict.** Two adb servers fight over a USB phone: only one server can claim the device. VS's server on 5137 and another (Android Studio, or a shell's `adb` on 5037) cannot both hold a USB phone, so a plugged-in phone can show up in one and not the other, or flap. P6 must handle this explicitly (tell the owner to stop the other server or `adb -P 5037 kill-server`, or pair over wireless debugging, which is per-server and has no claim conflict) before the pairing card is built. Emulators are unaffected (they register over TCP).

## Boot
Serialized per target; free even console port; emulator started with `-port <n>` so the serial is exactly `emulator-<n>`. The SDK probe, the first listing and every poll run under the boot deadline (remaining time); any timeout inside surfaces as `BOOT_TIMEOUT`, and a result landing after the deadline counts as a timeout. On failure only **our own child handle** is killed. Locally that is the whole stop (process tree; no `emu kill`, no port is ever signalled). Over ssh the local child is just the ssh client, so `emu kill` is sent to the port, and only if we saw our emulator register there while our child was alive. **Documented residual (ssh only):** between our liveness check and that `emu kill`, the remote emulator could exit and another emulator could take the same console port; the window is up to one ssh round trip plus the command timeout (the `emu kill` is bounded at 15 s, 5 s on the boot-failure path), on a box where only the owner's emulators run; we accept it as an out-of-scope residual. `stopEmulator` follows the same rule. Cleanup may overrun the deadline by at most its own bounded step (`killTree` is synchronous, `emu kill` ≤ 5 s).

## ssh quoting choice
The remote shell is Windows (cmd or PowerShell, unknown), and their quoting rules are both hostile. Nothing is quoted: argv is JSON, base64'd, and sent as `powershell -NoProfile -NonInteractive -EncodedCommand <base64 UTF-16LE>`; the script clears `ADB_SERVER_SOCKET`, `ANDROID_ADB_SERVER_ADDRESS`, `ANDROID_ADB_SERVER_PORT`, then runs `& $exe @args`. Invocation: `ssh -o BatchMode=yes -o ClearAllForwardings=yes [caller sshArgs] -- <alias> <cmd>`: our options come **first** because ssh keeps the first value for an option, so caller `sshArgs` cannot re-enable forwarding. The script also sets `$env:ANDROID_ADB_SERVER_PORT` to the VS port after clearing the adb env vars. Because Windows PowerShell 5.1 re-splits native-exe args, every ssh arg must match `[A-Za-z0-9._:/\\@=,+-]+`, be non-empty and not end in `\` (else `ARGS_UNSAFE`). Limit: command line under ~7500 chars (`ARGS_TOO_LONG`).

## Known gaps
- **Shared timeout budget (still open, not done in P1b):** several multi-step paths (e.g. boot's SDK probe + `start-server` + bind probe, or a forward's preflight + command + verify) give each step its own timeout instead of drawing from one shared budget, so a call can exceed its nominal bound by the sum of the steps. The boot deadline already caps the boot path's polls; a single shared budget for the rest is P1b work.
- **Remote adb client outliving a lost ssh connection (confirmed live, P1b):** sshd does NOT tear down a remote adb client when the ssh client is killed abruptly (the `shell sleep 90` client kept running). A delayed `adb forward` could therefore land after our `kill-server`. Bounded: it talks only to our loopback-only server, rollback re-checks after a settle, and the next call re-verifies loopback before any forward is used. No remote guard yet; a candidate is a remote-side `timeout`/Job Object wrapper, deferred.

## P1b: SDK setup + live results (mediapp, 2026-12-19)
`VS_DEVICE_HOST=ssh:mediapp node server/device-sdk-setup.mjs probe|install`. mediapp REUSES Android Studio's SDK (`C:\Users\alice\AppData\Local\Android\Sdk`) and its AVDs; install adds only scrcpy v5.1 (sha256 `c605b06a...78d4`, matches upstream SHA256SUMS.txt, verified on the remote before Expand-Archive) under `%USERPROFILE%\.vibesquad\tools\scrcpy`. Local/forge layout (JDK 17, cmdline-tools, platform-tools, emulator, one system image, AVD `vs_pixel_x86_64`, scrcpy) is implemented but NOT live-run. Re-running install is a no-op (`changed:false`, verified).

Live probe (raw): adb 1.0.41, emulator 37.3.10.0, scrcpy 5.1 (matchesPin), AVDs `Pixel_10_Pro_XL, Pixel_10a, Wear_OS_Large_Round, drat_test`, `accel: {usable:true, kind:"WHPX", code:0, detail:"WHPX(10.0.26300) is installed and usable."}` (WHPX is already usable, so boot is NOT pending WHPX).

### FIXED: Windows sshd kills the adb server when the ssh session ends (detached start)
Evidence (before the fix): `ssh mediapp "adb.exe -P 5137 start-server"` started a server, and a second ssh session saw `Get-NetTCPConnection ... :5137` empty (server gone); the first smoke died with `VERIFY_FAILED` at the listener check.
Fix (option 1, in `SshDeviceHost` only): `buildDetachedStartCommand(exe, port)` launches the one fixed argv `"<adb>" -P <port> start-server` through `Invoke-CimMethod -ClassName Win32_Process -MethodName Create`, so the server is parented to WmiPrvSE, not the ssh session. Option 2 (start + verify in one session) cannot work: the server would still die at session end before the next call. Quoting: exe and port go base64'd in the same JSON payload as every call; exe must match `SSH_ARG_RE` (no quote, space, trailing `\`), port is an integer 1024-65535; the remote script builds `"<exe>" -P <port> start-server` and nothing else. After the start the host polls the loopback verify (the server appears asynchronously; bounded by the call timeout), then runs the unchanged fail-closed `#assertLoopbackListener`: wildcard -> `ADB_NONLOOPBACK`, never appears/unreadable -> `VERIFY_FAILED`. Local host is unchanged (plain `start-server`).
Second live bug found and fixed: with no listener, `Get-NetTCPConnection` fails with `FullyQualifiedErrorId = CmdletizationQuery_NotFound,Get-NetTCPConnection` on mediapp (Windows 11 26300), not the `CmdletizationQuery_NotFound_LocalPort` P1a assumed, so the listener query exited 1 whenever the port was empty (the real root of the earlier `VERIFY_FAILED`, and it would also have broken every "port is empty" check after `kill-server`). The script now accepts `ObjectNotFound` + `CmdletizationQuery_NotFound*` as the empty answer; every other error still exits 1.

### Stopping a detached server
Startup and shutdown are serialized: `shutdown()` first waits for any in-flight start to settle (so a listener that appears late is seen), and a start that fails or is aborted (wildcard bind, no listener, ssh lost, timeout) runs kill-server + a port-empty check BEFORE its cached promise is cleared, retrying once; if the port cannot be confirmed empty the host is poisoned. Tests: `P1b/M1 ...`.
A server that outlives the ssh session needs a stop path. It is plain `adb -P 5137 kill-server` (a normal ssh call; adb talks to the server by port, so session boundaries do not matter). Reachable from: (a) `#rollbackForward` (remove fails -> kill-server, confirm exit 0 AND empty port, else `HOST_POISONED`), (b) the new public `shutdown()` (same confirm; poisons and throws `SHUTDOWN_UNCONFIRMED` if not provable). VS shutdown paths must call `host.shutdown()`; if the box is unreachable the owner runs `adb -P 5137 kill-server` there (or kills the single `adb ... fork-server` process). Tests: `P1b: a started detached server is reachable by the rollback path...`, `... non-loopback forward on a detached server...`.
Why a detached process is acceptable: it is exactly the adb server VS already owned for the session, with the same fixed argv, loopback-only (verified after start and before every forward, fail closed), one per port (a second start finds the first), unauthenticated only on 127.0.0.1 of a box the owner already ssh-trusts; it holds no secret and runs as the same OS user. What bounds it: fixed port 5137, never `-a`/`-H`/`-L` in our argv, loopback is verified at startup and before each forward (not on every adb call), `kill-server`/poison/`shutdown()` can always reach it by port, and a hostile same-user process is already out of scope.

### Live smoke (mediapp, 2026-12-19)
Boot target: **Pixel_10a could not boot**: its AVD points at `system-images\android-37.2\google_apis_playstore_ps16k\x86_64\`, which is not installed on mediapp (`emulator: FATAL | Cannot find AVD system path`; only `android-35/google_apis/x86_64` exists, used by AVD `drat_test`; `Pixel_10_Pro_XL` has the same missing image). The boot smoke therefore ran with `VS_SMOKE_AVD=drat_test`. Booting Pixel_10a needs `sdkmanager "system-images;android-37.2;google_apis_playstore_ps16k;x86_64"` on mediapp (~1.5 GB, owner call).
Results: boot `drat_test` headless to `sys.boot_completed=1` in **18.7 s** (WHPX, swiftshader_indirect). Forward `127.0.0.1` only, removed cleanly. Mid-forward ssh kill: no listener 4 s later (the forward either never landed or the client was cut first; inconclusive for a landed-late client, the settle+recheck rollback still covers it). **Correction of the earlier note:** an abruptly killed local ssh client does NOT take its remote adb client with it: the remote `adb -s emulator-5554 shell sleep 90` was still running 15 s after the SIGKILL (only a clean session end tears children down). So the "remote adb client outliving a lost ssh connection" residual in Known gaps is REAL; it stays documented/out of scope because a late client can only (a) re-issue a `forward` on OUR loopback-only server (the settle+recheck rollback, kill-server and poison still run and a stray forward is loopback by the server's bind) or (b) restart a server on 5137 without `-a` (loopback). No remote-side guard is added in this unit.
Cleanup verified after the run: no `adb`/`qemu`/`emulator` process and no listener on 5137, 5554-5600 or any adb/qemu-owned port 20000+ (`Get-NetTCPConnection`).
Raw output (`VS_SMOKE_AVD=drat_test VS_DEVICE_HOST=ssh:mediapp node scripts/device-live-smoke.mjs`, the probe line is truncated to 400 chars):
```
[   0.0s] host=ssh:mediapp adbPort=5137
[   2.4s] probe: {"host":"ssh:mediapp","sdkRoot":"C:\\Users\\alice\\AppData\\Local\\Android\\Sdk","sdkPresent":true,"adb":{"path":"C:\\Users\\alice\\AppData\\Local\\Android\\Sdk\\platform-tools\\adb.exe","found":true,"version":"1.0.41"},"emulator":{"path":"C:\\Users\\alice\\AppData\\Local\\Android\\Sdk\\emulator\\emulator.exe","found":true,"version":"37.3.10.0"},"scrcpy":{"path":"C:\\Users\\alice\
[   2.4s] PASS probe: sdk present
[   2.4s] PASS probe: scrcpy at pin -- version=5.1
[   8.0s] host.listDevices(): []
[   8.0s] PASS adb devices through DeviceHost
[   9.0s] remote listeners on :5137: {"code":0,"addrs":["127.0.0.1"]}
[   9.0s] PASS adb start-server on 5137 binds loopback only -- 127.0.0.1
[   9.5s] remote adb.exe processes:
18620 adb -L tcp:5137 fork-server server --reply-fd 256
[  28.9s] BOOT drat_test: sys.boot_completed=1 boot_seconds=18.7
[  28.9s] PASS boot drat_test headless (-no-window -no-audio) to sys.boot_completed=1 -- 18.7s
[  35.2s] DeviceHost.forward -> localPort 27680; remote listeners: {"code":0,"addrs":["127.0.0.1"]}
[  35.2s] PASS forward listener is loopback only -- 127.0.0.1
[  37.5s] PASS forward removed
[  41.8s] adb.exe processes while the ssh client is alive:
18620 adb -L tcp:5137 fork-server server --reply-fd 256
30340 "C:\Users\alice\AppData\Local\Android\Sdk\platform-tools\adb.exe" -P 5137 -s emulator-5554 shell sleep 90
[  41.8s] SIGKILLed the local ssh client of the long-lived remote adb shell
[  58.7s] adb.exe processes ~2s after the kill:
18620 adb -L tcp:5137 fork-server server --reply-fd 256
30340 "C:\Users\alice\AppData\Local\Android\Sdk\platform-tools\adb.exe" -P 5137 -s emulator-5554 shell sleep 90
[  58.7s] adb.exe processes ~8s after the kill:
18620 adb -L tcp:5137 fork-server server --reply-fd 256
30340 "C:\Users\alice\AppData\Local\Android\Sdk\platform-tools\adb.exe" -P 5137 -s emulator-5554 shell sleep 90
[  58.7s] adb.exe processes ~15s after the kill:
18620 adb -L tcp:5137 fork-server server --reply-fd 256
30340 "C:\Users\alice\AppData\Local\Android\Sdk\platform-tools\adb.exe" -P 5137 -s emulator-5554 shell sleep 90
[  58.7s] FAIL sshd tears down the remote adb client after the ssh client dies (no lingering `adb -s .. shell sleep` client) -- LINGERING: 30340 "C:\Users\alice\AppData\Local\Android\Sdk\platform-tools\adb.exe" -P 5137 -s emulator-5554 shell sleep 90
[  64.0s] listener on :41257 4s after killing the ssh client mid-forward: {"code":0,"addrs":[]}
[  64.0s] (a forward the adb SERVER holds is expected to survive a killed client if it completed; it must be loopback-only and removable)
[  64.0s] PASS mid-forward ssh kill leaves no non-loopback listener -- no listener
[  65.0s] stopEmulator ok
[  68.7s] remote emulator/qemu processes after stop:
(none)
[  68.7s] PASS emulator stopped (no qemu/emulator process left)
[  71.7s] after kill-server, listeners on :5137: {"code":0,"addrs":[]}
[  71.7s] PASS no listener left on 5137
[  71.7s] SUMMARY 10/11 passed; FAILED: sshd tears down the remote adb client after the ssh client dies (no lingering `adb -s .. shell sleep` client)
```
(The `FAIL sshd tears down...` line in this raw output was a gate in the first script version; it is now an informational `FINDING` line, per the correction above. Earlier run with the default AVD: `FAIL boot Pixel_10a -- EMULATOR_EXITED: emulator exited (1) before boot`.)

### P1b review round 1 fixes (Sol rn-972d49f5e795)
M3: the live smoke's teardown (emulator stop, kill-server, listener and process queries) is in `finally`, checks every result, and a failed query is a FAIL, not an empty (clean) answer. M4: `device-sdk-setup` realpaths every existing ancestor of a write target and requires it under the real `~/.vibesquad` (local; refuses symlinks/dangling links that leave it and SDK-root env overrides outside it, `PATH_OUTSIDE_VSHOME`); over ssh the install script requires the scrcpy root under `$env:USERPROFILE\.vibesquad` and throws if any existing path from it up to `.vibesquad` (and the final target) is a reparse point. L1: scrcpy `--version` must exit 0 both for the idempotence skip and the post-install check.

### P1b review round 2 fixes (Sol)
- **One lifecycle queue.** Server start and `shutdown()` run through a single FIFO queue; a start queued during a shutdown keeps its place (it is never dropped by it), a later shutdown stops it, and every start re-checks poison after waiting (a queued start after a poisoning shutdown throws `HOST_POISONED` without launching).
- **Stop = stable-empty, not one empty check.** `kill-server` can exit 0 before a just-launched detached server binds. The stop path (failed startup and `shutdown()`) now requires, for 3 consecutive checks 300 ms apart, an empty listener list AND (ssh) no `adb.exe` process whose command line is `-P <port>` / `tcp:<port>` (`buildAdbProcessCommand`: the pending `start-server` launch or the server); anything that shows up resets the count and kills again. Budget 14 s checked between iterations; each subprocess has its own timeout (kill-server 10 s, listener query 4 s, process query 6 s), so one iteration can run past the budget and the worst case is the budget plus one iteration, not a hard 14 s; unproven = poisoned. Cost: a failed start over ssh holds the call ~1-3 s longer (up to 14 s when the box is unreachable).
- **Owned-emulator cleanup survives poison.** `stopEmulator` has no poison guard (it only ever acts on a child this host booted); on a poisoned host the ssh `emu kill` talks to the port directly without ensuring a server, then the local tree kill runs.
- **SDK setup.** A `~/.vibesquad` that resolves outside the real profile directory is not a trusted root. `installLocalSdk` runs sdkmanager/avdmanager/emulator with `ANDROID_USER_HOME=~/.vibesquad/android-user` and `ANDROID_AVD_HOME=~/.vibesquad/android-user/avd` and drops inherited `ANDROID_SDK_HOME`/`ANDROID_EMULATOR_HOME`/`ANDROID_HOME`. P3 note: a local DeviceHost that boots the forge AVD must pass the same two env vars (they are on the env allowlist). `probe().scrcpy.matchesPin` is false when the binary exits nonzero.
- **Live smoke.** The mid-forward check requires a successful listener query.

### P1b review round 3 fixes (Sol)
- **Shutdown fence.** While a `shutdown()` is queued or running, every adb command (and a caller that reused an in-flight start) is refused with `HOST_SHUTTING_DOWN`, and the fence is re-checked right before exec after any wait, so a stray adb client can never auto-start a daemon behind a `kill-server`. Calls work again once the shutdown finishes (fresh start).
- **Unknown launch = unproven.** If the detached CIM launch request is lost mid-flight (ssh exit 255, signal, timeout) we cannot know whether the server will still appear, so an empty port proves nothing: after the best-effort stop the host is POISONED and the error is surfaced; the owner verifies/kills on the box and calls `verifyRecovery()` (the host is not recreated). The unresolved flag is bound to the adb server PORT that launched it: another port on the same ssh alias neither inherits nor clears it. A launch that was definitely refused or definitely created keeps the stable-empty proof.
- **Remote emulator stop.** A nonzero exit or transport error from the remote `emu kill` is `EMU_STOP_FAILED`: the ownership record and our ssh client are kept (killing the ssh client would orphan the remote emulator) so a retry works.
- **One AVD env.** `vsAvdEnv(home)` (`ANDROID_USER_HOME=~/.vibesquad/android-user`, `ANDROID_AVD_HOME=.../avd`) is used by the installer, by `probe()` (local VS layout) and by the local DeviceHost whenever its SDK root is under `~/.vibesquad` (e.g. the default). Other SDK roots keep their own AVD location.
- **Paths.** `~/.vibesquad` must resolve to a STRICT child of the real profile; `<sdkRoot>/licenses` is realpath-checked before `sdkmanager --licenses`.
- **Package pins: documented residual.** `sdkmanager` cannot pin a `platform-tools` / `emulator` revision and offers no digest check: those are trust-on-first-use via Google's repository over TLS (the system image id is exact; scrcpy, JDK and cmdline-tools keep their sha256 pins). The installer verifies each package landed after install and returns the revision from `source.properties` in `installLocalSdk().revisions` so drift is visible. The plan's "revision/SHA-256 pins" claim for these three packages is therefore NOT met and should be read as TOFU.

### P1b final round (owner option A)
- **M2 persisted unresolved launch.** A lost detached CIM launch sets a per-target `unresolved` flag (not just a local in the start op). `shutdown()` still kills and proves the port empty but throws `SHUTDOWN_UNCONFIRMED` while it is set (same empty snapshots prove nothing). `createDeviceHost()` no longer replaces a poisoned/unresolved instance. New `host.verifyRecovery()` (kill-server + stable-empty proof, plus every unconfirmed owned emulator gone from `adb devices`) is the only way to clear poison + `unresolved`; call it after verifying/killing on the device host. Failure -> `RECOVERY_UNCONFIRMED`, host stays poisoned.
- **M3 confirmed emulator exit.** After a remote `emu kill` exits 0 the emulator must be absent from `adb devices` for 2 consecutive reads within `emuExitBudgetMs` (default 10 s), else `EMU_STOP_FAILED` (ownership and ssh client kept). A failed boot whose remote stop is unconfirmed keeps the record, reserves the console port, poisons the host and sets `e.ownedEmulatorId` so `stopEmulator(id)` can retry.
- **M4** `<sdkRoot>/licenses` and every existing entry: no symlinks, realpath under the real `~/.vibesquad`, else `PATH_OUTSIDE_VSHOME` before `sdkmanager --licenses`. This includes the `licenses` directory ITSELF: an in-tree symlink there is refused too (lstat).
- **M5** `isVsLayout` uses the installer's canonical comparison (`resolveVsRoot` / `realpathThroughMissing` / `isUnderVsRoot`, now exported from device-host and used by the installer).
- **L1** live smoke boot check requires the query to exit 0; teardown goes through `host.shutdown()`.
- **M1 ACCEPTED RESIDUAL (not fixed): shutdown fence admits stale work.** Scenario: a call passes the first `#fence()`, waits on the SDK lookup (`sdkPaths`), then queues `#ensureServer` behind a pending `shutdown()`; when the shutdown finishes and lowers the fence, that queued start runs and starts adb again after `shutdown()` returned. Also, adb clients already dispatched run outside the lifecycle queue and are not stopped by it. Bounded: the server it starts is the same loopback-only, verified one, and the next `shutdown()` stops it.

### P1b round 6 fixes (Sol r5)
- **Emulator exit needs host-side evidence.** `adb devices` alone proves nothing (a restarted adb server's default scan stops at 5585, console ports go to 5680). `stopEmulator`, a failed-boot cleanup and `verifyRecovery()` now require the serial absent from `adb devices` AND no listener on the emulator's console port on the device host (the same ssh), on two consecutive reads.
- **No release without exit proof.** A failed boot whose ssh client already exited no longer frees the console port: ownership + poison are kept until the console port is gone; `stopEmulator` of such an id refuses (`EMU_STOP_FAILED`) until then. `BOOT_TIMEOUT` carries `ownedEmulatorId` (also when remapped from an inner timeout).
- **Poisoned hosts are recovered, not recreated.** The "stale work can never restart the server" wording is withdrawn; see the accepted M1 residual above. Recovery is `verifyRecovery()`.

## Stream lease (idea-2868 L2; plan: `docs/PLAN_PHONE_STREAM_LEASE_1224.md`)
The lease is the ONE owner of a device's scrcpy server child, its adb forwards and its sockets.
- `acquireStreamLease(id, opts) -> {deviceId, state, held, start() -> {video, control}, stop()}`: synchronous; pins the device (listDevices never reaps it) in `starting`.
- `leaseState(id)`: `none | starting | active | stopping | stuck | closed`. A closed lease is deleted, so it reads `none`.
- `retryLeaseStop(id)`: from `stuck` runs ONE fresh stop pass (concurrent callers share it); while `stopping` joins the in-flight pass. Resolves `{state:"closed"}`.
- A stop pass retries exactly 3 times with backoff (250 ms, 1 s, 3 s) and reconciles with `forward --list`.
- Error codes:
  - `LEASE_BUSY`: that device already has a lease.
  - `LEASE_STOPPED`: the lease was stopped while `starting`.
  - `LEASE_NOT_STUCK`: `retryLeaseStop` on a lease that is neither stuck nor stopping (`.state` says which).
  - `LEASE_OWNED`: `removeForward` on a forward the lease owns; stop the lease instead.
  - `TEARDOWN_FAILED`: a stop pass could not confirm every child/forward/socket is gone (lease goes `stuck`; `POST /reset` retries). A failed start whose teardown also fails carries the start error as `cause`.
  - `SHUTDOWN_UNCONFIRMED`: `shutdown()` with a stuck lease, or an unconfirmed adb exit.
- **Next server start** adopts the loopback-verified adb server on `VS_ADB_SERVER_PORT`. A leftover adb/scrcpy child (orphan) is a documented residual: clear it with `adb -P <port> kill-server` on the device host, then call `verifyRecovery()`.
- `SHUTDOWN_UNCONFIRMED` is logged and never blocks exit or restart. Shutdown with a stuck lease skips `kill-server` and keeps its forwards.
- `/reset` after `verifyRecovery()` restarts the adb server through `#ensureServer` with the loopback check.

## Practice phone lifecycle (`server/device-routes.mjs`)
Routes under `/__vibesquad/device/` (same `deviceGate` and E5 relay denylist as all other device routes):
- `GET /__vibesquad/device/practice`: returns practice phone status (`configured`, `state`, `deviceId`, `startedAt`, `elapsedMs`, `canStart`, `canStop`, `stopUnavailableReason`, `error`, `errorCode`, `unconfirmed`, `lastEvent`, `notSetUpReason`). **Never calls `getHost()`** and never starts or boots a device host. Never exposes AVD names, serials, ssh aliases, paths, or raw command output.
- `POST /__vibesquad/device/practice/start`: bounded JSON body (4 KiB / 10 s); rejects any non-empty body keys (`400 BAD_ARGS`) so clients can never supply an AVD, serial, port, path, or gpu mode. Returns `202` promptly while `host.bootEmulator(configuredAvd)` runs in the background. At most one practice phone per server; a repeat start while `starting` joins the in-flight boot (`202`, `joined: true`), while `running`/`stopping`/`stop_failed` returns `409`. On an `ssh` host with `VS_DEVICE_PRACTICE_AVD` unset (or any host with an invalid value), returns `409` without calling `bootEmulator`.
- `POST /__vibesquad/device/practice/stop`: bounded JSON body; rejects any non-empty body keys (`400 BAD_ARGS`). Acts **only** on the emulator this server process started (tracked in memory by `ownedId` + `ownedHost`, never by a request id). Refuses with `409 BOOT_IN_PROGRESS` while starting (boot has no cancel), refuses with `409 DEPLOY_BUSY` if a branch build is active/busy on that device, ends any active stream session and awaits its lease cleanly first (if the lease is stuck or teardown fails, refuses with `503 TEARDOWN_FAILED` and keeps ownership), then calls `stopEmulator(ownedId)`. An unconfirmed stop (`EMU_STOP_FAILED`) or a failed boot carrying `ownedEmulatorId` keeps ownership in `stop_failed` (`canStop: true`, `unconfirmed: true`) so Stop stays retryable and the UI never claims "stopped".
- **Emulator exiting by itself**: when `GET /list` no longer sees the owned `deviceId`, status sets `lastEvent: "exited"` with a plain message while keeping ownership (`canStop: true`) until the owner clears it with Stop (on `local`, `stopEmulator` sees the dead child and drops the record without sending a signal; on `ssh`, it verifies the console port is gone before releasing ownership, avoiding blind `emu kill` on a reused port).

### What shutdown actually does to an emulator we booted
- **`BaseHost.shutdown()` (`server/device-host.mjs`)** stops stream leases and kills the VS adb server (`kill-server`), and **does not** itself stop emulators in `#children`.
- **Graceful server shutdown (`deviceRoutes.closeAll()` via `installDeviceShutdown`)**:
  1. Sets `closing = true` and increments `shutdownSeq` (refuses new starts; if an in-flight boot finishes later it stops that emulator instead of leaving it running).
  2. Runs `deploy.closeAll()` and ends all stream sessions (`SERVER_CLOSING`).
  3. If this server owns a practice emulator whose lease is not stuck, calls `stopEmulator(ownedId, { timeoutMs: 4000, exitBudgetMs: 4000 })` **before** `host.shutdown()` kills the adb server:
     - **Local**: synchronous `killTree(child.pid, { sync: true })` stops our emulator child immediately inside `DEVICE_SHUTDOWN_TIMEOUT_MS` (10 s).
     - **SSH**: sends `emu kill` (bounded at 4 s) and polls exit confirmation (bounded at 4 s). If unconfirmed, `closeAll()` returns `{ id, ok: false, error }` so `installDeviceShutdown` logs `SHUTDOWN_UNCONFIRMED` and still re-raises the signal without blocking exit/restart (the `DEVICE_SHUTDOWN_TIMEOUT_MS` 10 s cap applies overall).
  4. Runs `host.shutdown()` for each used host.
- **Crash / SIGKILL / Windows `taskkill /F`**: `closeAll()` does not run. The next server process has empty in-memory ownership (`ownedId = null`, `#children` empty), so it **does not own** the surviving emulator, **does not offer Stop** for it, and will never attempt to stop it. The pane simply treats it as an ordinary online device (if adb sees it).
