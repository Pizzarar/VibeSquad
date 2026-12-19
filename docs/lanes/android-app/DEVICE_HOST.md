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
Raw adb is private to the module and only runs fixed argv shapes (`devices`, `version`, and `-s <serial> shell|install -r|push|emu kill|forward tcp:0 localabstract:<n>|forward --remove tcp:<n>`). adb's own dispatch (`wait-for-device <cmd>`, `-a`, `-H`, `server`…) therefore never sees caller-chosen tokens.
- `listDevices() -> [{id, serial, state, kind:'emulator'|'phone'}]`. `id` is a server-minted `dev_…`; `serial` is that same opaque id.
- `shell(id, argv, {timeoutMs}) -> {code, stdout, stderr}`: `argv` is what follows `adb -s <serial> shell`, parsed by the **device's** shell. Output is serial-redacted.
- `install(id, apk) -> {ok:true, stageCleanup:'ok'|'failed'}` / `pushFile(id, local, remote)` same shape. Throws `INSTALL_FAILED`/`PUSH_FAILED` (error carries `.stageCleanup`). A failed staged-file cleanup logs a `console.warn`.
- `forward(id, deviceSpec) -> {localPort}`: host side is always `tcp:0` (adb binds loopback and picks the port); `deviceSpec` must be `localabstract:<name>`. `removeForward(id, localPort)` only removes forwards this host created.
- `bootEmulator(avdName, {timeoutMs, pollMs, gpu}) -> {id}`, `stopEmulator(id)` (only emulators this host booted), `sdkPaths() -> {adb, emulator, sdkRoot}` (throws `SDK_NOT_INSTALLED`), `spawnScrcpyServer(id, opts)` (stub, `NOT_IMPLEMENTED` until P3).
- Dropped on purpose: `reverse`, `wait-for-device`, `tcpip`, `connect`/`pair`/`disconnect`, raw `devices` output. P6 adds typed pair/connect later.
Errors are `DeviceHostError` with a stable `.code`.

### P3 note: scrcpy must use `tunnel_forward=true`
`reverse` is gone (adb's `reverse tcp:` binds all interfaces on the phone). P3 runs the scrcpy server with `tunnel_forward=true` and connects through `forward(id, "localabstract:scrcpy_<scid>")`, which gives a loopback-only host port.

## Security rules (enforced in code, tested)
1. **Loopback only.** No `-a`, no `-H`/`-L`/`-P`, no adb server redirection env; forwards bind loopback via `tcp:0`.
2. **No shell.** `spawn(file, argv, {shell:false})`; children get their own process group; timeouts kill the tree via `server/proc-tree.mjs` `killTree`.
3. **Opaque ids.** Callers and URLs only see `dev_…`; adb output and errors are redacted (known serials -> ids; `emulator-NNNN`, `IP:port` generically).
4. Install/push take only existing absolute local files; `install` needs a `.apk`.

## Boot
Serialized per target; free even console port; emulator started with `-port <n>` so the serial is exactly `emulator-<n>`. The SDK probe, the first listing and every poll run under the boot deadline (remaining time); any timeout inside surfaces as `BOOT_TIMEOUT`, and a result landing after the deadline counts as a timeout. On failure only **our own child handle** is killed, and `emu kill` is sent to the port only if we saw our emulator register there while our child was still alive (never a stranger's emulator). Cleanup may overrun the deadline by at most its own bounded step (`killTree` is synchronous, `emu kill` ≤ 5 s).

## ssh quoting choice
The remote shell is Windows (cmd or PowerShell, unknown), and their quoting rules are both hostile. Nothing is quoted: argv is JSON, base64'd, and sent as `powershell -NoProfile -NonInteractive -EncodedCommand <base64 UTF-16LE>`; the script clears `ADB_SERVER_SOCKET`, `ANDROID_ADB_SERVER_ADDRESS`, `ANDROID_ADB_SERVER_PORT`, then runs `& $exe @args`. Invocation: `ssh -o BatchMode=yes -- <alias> <cmd>`. Because Windows PowerShell 5.1 re-splits native-exe args, every ssh arg must match `[A-Za-z0-9._:/\\@=,+-]+`, be non-empty and not end in `\` (else `ARGS_UNSAFE`). Limit: command line under ~7500 chars (`ARGS_TOO_LONG`).
