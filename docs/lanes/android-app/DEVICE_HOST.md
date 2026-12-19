# DeviceHost (`server/device-host.mjs`) — @and phone pane, P1a

One async interface for "where adb / the emulator / scrcpy run", so P3 (stream), P5 (deploy) and P6 (pairing) never care whether the device is on this machine or over ssh. Plan: `docs/PLAN_ANDROID_PHONE_PANE_1219.md` (P1). The SDK installer is P1b (waits on the host choice).

## Config
| Env / option | Meaning |
|---|---|
| `VS_DEVICE_HOST` | `local` (default) or `ssh:<alias>` (alias `[A-Za-z0-9_.-]`, not starting with `-`) |
| `VS_DEVICE_SDK_ROOT` / `sdkRoot` | SDK root. Local default: `ANDROID_SDK_ROOT`, `ANDROID_HOME`, then `~/.vibesquad/android-sdk`. ssh: required, a Windows path |
| `VS_ADB_SERVER_PORT` / `adbServerPort` | The VS-owned adb server port, default `5137` (1024–65535, never `5037`). Passed as `-P` on every adb call and as `ANDROID_ADB_SERVER_PORT` to adb/emulator children (locally and in the ssh script) |
| `VS_DEVICE_REMOTE_STAGE` / `remoteStage` | ssh only. **Owner-configured and trusted; never agent- or user-supplied.** The owner creates it on the Windows box. Absolute path like `C:\VsStage`, `A-Za-z0-9._-` and `\` only, no spaces, no `..`. Each upload goes to a random `vs-<hex>` subdir, removed afterwards. A junction/symlink planted at that root by someone with write access to the machine is out of scope (the root is trusted) |

`createDeviceHost(config)` returns **one shared object per resolved target** (module-level registry keyed on `local` / `ssh:<alias>`); later calls for the same target return the first object and ignore their config. Boot queue and console-port bookkeeping are also keyed per target, so even two directly constructed objects for one machine share one queue. `resetDeviceHostRegistry()` is a test seam.

## Interface (typed methods only — there is NO generic `adb(args)`)
Raw adb is private to the module and only runs fixed argv shapes (`devices`, `version`, and `-s <serial> shell|install -r|push|emu kill|forward --no-rebind tcp:<p> localabstract:<n>|forward --remove tcp:<p>`, plus `start-server`). adb's own dispatch (`wait-for-device <cmd>`, `-a`, `-H`, `server`…) therefore never sees caller-chosen tokens.
- `listDevices() -> [{id, serial, state, kind:'emulator'|'phone'}]`. `id` is a server-minted `dev_…`; `serial` is that same opaque id.
- `shell(id, argv, {timeoutMs}) -> {code, stdout, stderr}`: `argv` is what follows `adb -s <serial> shell`, parsed by the **device's** shell. Output is serial-redacted.
- `install(id, apk) -> {ok:true, stageCleanup:'ok'|'failed'}` (`stopEmulator` of an emulator whose child already died only drops the record and sends no `emu kill`) / `pushFile(id, local, remote)` same shape. Throws `INSTALL_FAILED`/`PUSH_FAILED` (error carries `.stageCleanup`). A failed staged-file cleanup logs a `console.warn`.
- `forward(id, deviceSpec) -> {localPort}`: runs `adb -P <vs port> forward --no-rebind tcp:<port> localabstract:<name>` on OUR server, then **verifies the listener** (see "VS owns its adb server"). `deviceSpec` must be `localabstract:<name>`; the port is a random 20000–59999 pick, retried only on address-in-use / existing-forward errors (any other adb error is `FORWARD_FAILED` at once; 8 collisions also fail). A listener that is not 127.0.0.1/::1 only: the forward is removed (`forward --remove tcp:<port>`, the same plain name adb stored), a warning is logged, and `ADB_NONLOOPBACK` is thrown; no visible listener is `VERIFY_FAILED`. `removeForward(id, localPort)` only removes forwards this host created and keeps the port tracked if adb fails (retry works).
- `bootEmulator(avdName, {timeoutMs, pollMs, gpu}) -> {id}`, `stopEmulator(id)` (only emulators this host booted), `sdkPaths() -> {adb, emulator, sdkRoot}` (throws `SDK_NOT_INSTALLED`), `spawnScrcpyServer(id, opts)` (stub, `NOT_IMPLEMENTED` until P3).
- Dropped on purpose: `reverse`, `wait-for-device`, `tcpip`, `connect`/`pair`/`disconnect`, raw `devices` output. P6 adds typed pair/connect later.
Errors are `DeviceHostError` with a stable `.code`.

### P3 note: scrcpy must use `tunnel_forward=true`
`reverse` is gone (adb's `reverse tcp:` binds all interfaces on the phone). P3 runs the scrcpy server with `tunnel_forward=true` and connects through `forward(id, "localabstract:scrcpy_<scid>")`, which gives a verified-loopback host port (`tcp:<port>`).

## Security rules (enforced in code, tested)
1. **Loopback only.** No `-a`, no `-H`/`-L`/`-P`, no adb server redirection env; VS starts and uses its own adb server (never `-a`), and every server and forward listener is verified loopback-only after it appears.
2. **No shell.** `spawn(file, argv, {shell:false})`; children get their own process group; timeouts kill the tree via `server/proc-tree.mjs` `killTree`.
3. **Opaque ids.** Callers and URLs only see `dev_…`; adb output and errors are redacted (known serials -> ids; `emulator-NNNN`, `IP:port` generically).
4. Install/push take only existing absolute local files; `install` needs a `.apk`.

## Threat model
**In scope** (the code defends against these):
- *Accidental exposure*: an adb server on our port started with `-a` by a misconfigured tool or a Studio/IDE setting; ssh-config `LocalForward`/`DynamicForward` entries (we put `ClearAllForwardings=yes` first); a forward that ends up on a wildcard address.
- *Failure paths that leave a listener live or untracked*: a refused forward is removed; if removal fails we `kill-server` and re-check the port; if that also fails (or cannot be checked) the host is **poisoned** (`HOST_POISONED` on every call, `createDeviceHost` returns a fresh instance). All of it is logged loudly (`console.error`).
- *Fail-open checks*: every listener check fails closed. An unreadable `/proc/net/tcp` or `tcp6` (only an absent `tcp6`, meaning no IPv6 stack, is treated as "no v6 listeners"), a nonzero PowerShell exit, a query error, or no visible listener all mean verification failed. The server-port check is **not cached**: it runs at start and again before every forward. `start-server` and its bind probe count against the boot deadline.
**Out of scope** (documented, not defended):
- A hostile process running as the same OS user: it already has every privilege adb would give it and can race ports or impersonate an adb server.
- Big-endian hosts: listener decoding refuses (`UNSUPPORTED_ENDIANNESS`) rather than mis-decode.
- Residuals owned by later blocks: the USB-claim conflict between two adb servers (P6, below) and the ssh `emu kill` port-reuse race (Boot section).

## VS owns its adb server (Option B)
Why not a host-qualified forward spec? AOSP `socket_spec.cpp` (`socket_spec_listen`, packages/modules/adb, `main` at `1cf2f017`) does bind `tcp:localhost:<port>` on loopback regardless of `-a` (`hostname.empty() && gListenAll` is the only any-address branch), **but** stock platform-tools (33.0.3 / 34.0.5 / 35.0.2) rejects such forward specs in `adb_utils.cpp` before they reach it (Sol's finding), and `ParseNetAddress` rejects port 0 anyway. So hostless `tcp:<port>` is the only usable form, and a hostless spec follows the *running server's* bind policy (a foreign server started with `-a` binds every interface). Therefore:
1. VS runs **its own** adb server on `VS_ADB_SERVER_PORT` (default 5137): `adb -P <port> start-server` (no `-a`) before the first adb call, `-P <port>` on every call, `ANDROID_ADB_SERVER_PORT=<port>` for adb/emulator children. A foreign server is never reused on that port.
2. **Verify the effect**, don't trust flags. Right after `start-server`, and after every `forward`, the listener on that port must be loopback only. Local Linux: parse `/proc/net/tcp` and `/proc/net/tcp6` (state `0A`; `127.x`, `::1`, `::ffff:127.x` are loopback; `0.0.0.0` / `::` / anything else is not). Local Windows and over ssh to Windows: `Get-NetTCPConnection -State Listen -LocalPort <p>` and check `LocalAddress`. Other local OSes fail closed (`VERIFY_UNAVAILABLE`). A wildcard server is refused (`ADB_NONLOOPBACK`; VS does not kill a foreign server, the owner runs `adb -P <port> kill-server`). An outcome we cannot know (timeout, OpenSSH exit 255, a signal/killed exit) is thrown as `ETIMEDOUT`/`TRANSPORT_LOST` and treated as ambiguous: the forward is always `--remove`d, then after a 300 ms settle the port is re-checked, and a listener (or an unreadable check) goes on to `kill-server` and poison. A wildcard *forward* listener is rolled back: `forward --remove`, else `kill-server` of our own server plus a re-check, else the host is poisoned.
3. Over ssh the listener is on the **remote** machine's loopback; P3 must reach it through its own authenticated channel, not by opening a port.

**P6 item: USB-claim conflict.** Two adb servers fight over a USB phone: only one server can claim the device. VS's server on 5137 and another (Android Studio, or a shell's `adb` on 5037) cannot both hold a USB phone, so a plugged-in phone can show up in one and not the other, or flap. P6 must handle this explicitly (tell the owner to stop the other server or `adb -P 5037 kill-server`, or pair over wireless debugging, which is per-server and has no claim conflict) before the pairing card is built. Emulators are unaffected (they register over TCP).

## Boot
Serialized per target; free even console port; emulator started with `-port <n>` so the serial is exactly `emulator-<n>`. The SDK probe, the first listing and every poll run under the boot deadline (remaining time); any timeout inside surfaces as `BOOT_TIMEOUT`, and a result landing after the deadline counts as a timeout. On failure only **our own child handle** is killed. Locally that is the whole stop (process tree; no `emu kill`, no port is ever signalled). Over ssh the local child is just the ssh client, so `emu kill` is sent to the port, and only if we saw our emulator register there while our child was alive. **Documented residual (ssh only):** between our liveness check and that `emu kill`, the remote emulator could exit and another emulator could take the same console port; the window is up to one ssh round trip plus the command timeout (the `emu kill` is bounded at 15 s, 5 s on the boot-failure path), on a box where only the owner's emulators run; we accept it as an out-of-scope residual. `stopEmulator` follows the same rule. Cleanup may overrun the deadline by at most its own bounded step (`killTree` is synchronous, `emu kill` ≤ 5 s).

## ssh quoting choice
The remote shell is Windows (cmd or PowerShell, unknown), and their quoting rules are both hostile. Nothing is quoted: argv is JSON, base64'd, and sent as `powershell -NoProfile -NonInteractive -EncodedCommand <base64 UTF-16LE>`; the script clears `ADB_SERVER_SOCKET`, `ANDROID_ADB_SERVER_ADDRESS`, `ANDROID_ADB_SERVER_PORT`, then runs `& $exe @args`. Invocation: `ssh -o BatchMode=yes -o ClearAllForwardings=yes [caller sshArgs] -- <alias> <cmd>`: our options come **first** because ssh keeps the first value for an option, so caller `sshArgs` cannot re-enable forwarding. The script also sets `$env:ANDROID_ADB_SERVER_PORT` to the VS port after clearing the adb env vars. Because Windows PowerShell 5.1 re-splits native-exe args, every ssh arg must match `[A-Za-z0-9._:/\\@=,+-]+`, be non-empty and not end in `\` (else `ARGS_UNSAFE`). Limit: command line under ~7500 chars (`ARGS_TOO_LONG`).

## Known gaps
- **Shared timeout budget (deferred to P1b):** several multi-step paths (e.g. boot's SDK probe + `start-server` + bind probe, or a forward's preflight + command + verify) give each step its own timeout instead of drawing from one shared budget, so a call can exceed its nominal bound by the sum of the steps. The boot deadline already caps the boot path's polls; a single shared budget for the rest is P1b work.
