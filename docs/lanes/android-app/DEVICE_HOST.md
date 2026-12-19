# DeviceHost (`server/device-host.mjs`) — @and phone pane, P1a

One async interface for "where adb / the emulator / scrcpy run", so P3 (stream), P5 (deploy) and P6 (pairing) never care whether the device is on this machine or over ssh. Plan: `docs/PLAN_ANDROID_PHONE_PANE_1219.md` (P1). The SDK installer is P1b (waits on the host choice).

## Config
| Env / option | Meaning |
|---|---|
| `VS_DEVICE_HOST` | `local` (default) or `ssh:<alias>` (alias `[A-Za-z0-9_.-]`, not starting with `-`) |
| `VS_DEVICE_SDK_ROOT` / `sdkRoot` | SDK root. Local default: `ANDROID_SDK_ROOT`, `ANDROID_HOME`, then `~/.vibesquad/android-sdk`. ssh: required, a Windows path |
| `VS_DEVICE_REMOTE_STAGE` / `remoteStage` | ssh only. **Owner-configured and trusted; never agent- or user-supplied.** The owner creates it on the Windows box. Absolute path like `C:\VsStage`, `A-Za-z0-9._-` and `\` only, no spaces, no `..`. Each upload goes to a random `vs-<hex>` subdir, removed afterwards. A junction/symlink planted at that root by someone with write access to the machine is out of scope (the root is trusted) |

`createDeviceHost(config)` returns **one shared object per resolved target** (module-level registry keyed on `local` / `ssh:<alias>`); later calls for the same target return the first object and ignore their config. Boot queue and console-port bookkeeping are also keyed per target, so even two directly constructed objects for one machine share one queue. `resetDeviceHostRegistry()` is a test seam.

## Interface (typed methods only — there is NO generic `adb(args)`)
Raw adb is private to the module and only runs fixed argv shapes (`devices`, `version`, and `-s <serial> shell|install -r|push|emu kill|forward --no-rebind tcp:localhost:<p> localabstract:<n>|forward --remove tcp:localhost:<p>`). adb's own dispatch (`wait-for-device <cmd>`, `-a`, `-H`, `server`…) therefore never sees caller-chosen tokens.
- `listDevices() -> [{id, serial, state, kind:'emulator'|'phone'}]`. `id` is a server-minted `dev_…`; `serial` is that same opaque id.
- `shell(id, argv, {timeoutMs}) -> {code, stdout, stderr}`: `argv` is what follows `adb -s <serial> shell`, parsed by the **device's** shell. Output is serial-redacted.
- `install(id, apk) -> {ok:true, stageCleanup:'ok'|'failed'}` (`stopEmulator` of an emulator whose child already died only drops the record and sends no `emu kill`) / `pushFile(id, local, remote)` same shape. Throws `INSTALL_FAILED`/`PUSH_FAILED` (error carries `.stageCleanup`). A failed staged-file cleanup logs a `console.warn`.
- `forward(id, deviceSpec) -> {localPort}`: runs `adb forward --no-rebind tcp:localhost:<port> localabstract:<name>` (see "Why a host-qualified forward"). `deviceSpec` must be `localabstract:<name>`; the port is a random 20000–59999 pick, retried on collision (`FORWARD_FAILED` after 8). `removeForward(id, localPort)` only removes forwards this host created and keeps the port tracked if adb fails (retry works).
- `bootEmulator(avdName, {timeoutMs, pollMs, gpu}) -> {id}`, `stopEmulator(id)` (only emulators this host booted), `sdkPaths() -> {adb, emulator, sdkRoot}` (throws `SDK_NOT_INSTALLED`), `spawnScrcpyServer(id, opts)` (stub, `NOT_IMPLEMENTED` until P3).
- Dropped on purpose: `reverse`, `wait-for-device`, `tcpip`, `connect`/`pair`/`disconnect`, raw `devices` output. P6 adds typed pair/connect later.
Errors are `DeviceHostError` with a stable `.code`.

### P3 note: scrcpy must use `tunnel_forward=true`
`reverse` is gone (adb's `reverse tcp:` binds all interfaces on the phone). P3 runs the scrcpy server with `tunnel_forward=true` and connects through `forward(id, "localabstract:scrcpy_<scid>")`, which gives a loopback-only host port.

## Security rules (enforced in code, tested)
1. **Loopback only.** No `-a`, no `-H`/`-L`/`-P`, no adb server redirection env; forwards use a host-qualified `tcp:localhost:<port>` spec that adb binds on loopback regardless of how the running adb server was started.
2. **No shell.** `spawn(file, argv, {shell:false})`; children get their own process group; timeouts kill the tree via `server/proc-tree.mjs` `killTree`.
3. **Opaque ids.** Callers and URLs only see `dev_…`; adb output and errors are redacted (known serials -> ids; `emulator-NNNN`, `IP:port` generically).
4. Install/push take only existing absolute local files; `install` needs a `.apk`.

## Why a host-qualified forward (Option A, not a VS-owned adb server)
A hostless `tcp:<port>`/`tcp:0` forward uses the *running* adb server's bind policy: if some other tool started the server with `-a`, it binds every interface. AOSP `packages/modules/adb/socket_spec.cpp` (read from android.googlesource.com `main`, 2026-12-19, tip `1cf2f017`):
```
socket_spec_listen():                                   // ~line 340
    if (hostname.empty() && gListenAll) {               // line 349: hostless + server -a  -> all interfaces
        result = network_inaddr_any_server(port, SOCK_STREAM, error);
    } else if (tcp_host_is_local(hostname)) {           // hostname.empty() || hostname == "localhost"
        result = network_loopback_server(port, SOCK_STREAM, error, true);   // loopback, never any-address
    } else if (hostname == "::1") { ... network_loopback_server(..., false)
    } else { *error = "listening on specified hostname currently unsupported"; }
```
(`gListenAll` is declared line 59; `tcp_host_is_local` is lines ~155–158.) With `hostname == "localhost"` the spec always reaches `network_loopback_server`, independent of `-a`. Caveat in the same file (parse_tcp_socket_spec, ~line 102): `ParseNetAddress` rejects port 0, so `tcp:localhost:0` cannot auto-allocate; we pick the port ourselves and use `--no-rebind` so a collision is an error, retried with a new random port. Not verified against a live adb here (no SDK on this host); P1b's live smoke should assert `ss -ltn` shows the forward on `127.0.0.1` only.
Option B (VS-owned adb server on its own `-P` port) was rejected: it would also have to claim the USB devices, which another adb server (Android Studio, a second VS) already holds, and the two servers fight over them.

## Boot
Serialized per target; free even console port; emulator started with `-port <n>` so the serial is exactly `emulator-<n>`. The SDK probe, the first listing and every poll run under the boot deadline (remaining time); any timeout inside surfaces as `BOOT_TIMEOUT`, and a result landing after the deadline counts as a timeout. On failure only **our own child handle** is killed, and `emu kill` is sent to the port only if we saw our emulator register there while our child was still alive (never a stranger's emulator). Cleanup may overrun the deadline by at most its own bounded step (`killTree` is synchronous, `emu kill` ≤ 5 s).

## ssh quoting choice
The remote shell is Windows (cmd or PowerShell, unknown), and their quoting rules are both hostile. Nothing is quoted: argv is JSON, base64'd, and sent as `powershell -NoProfile -NonInteractive -EncodedCommand <base64 UTF-16LE>`; the script clears `ADB_SERVER_SOCKET`, `ANDROID_ADB_SERVER_ADDRESS`, `ANDROID_ADB_SERVER_PORT`, then runs `& $exe @args`. Invocation: `ssh -o BatchMode=yes -o ClearAllForwardings=yes -- <alias> <cmd>` (no port forwards from ssh config, same for scp). Because Windows PowerShell 5.1 re-splits native-exe args, every ssh arg must match `[A-Za-z0-9._:/\\@=,+-]+`, be non-empty and not end in `\` (else `ARGS_UNSAFE`). Limit: command line under ~7500 chars (`ARGS_TOO_LONG`).
