# DeviceHost (`server/device-host.mjs`) — @and phone pane, P1a

One async interface for "where adb / the emulator / scrcpy run", so P3 (stream), P5 (deploy) and P6 (pairing) never care whether the device is on this machine or over ssh. Plan: `docs/PLAN_ANDROID_PHONE_PANE_1219.md` (P1). The SDK installer is P1b (waits on the host choice).

## Config
| Env / option | Meaning |
|---|---|
| `VS_DEVICE_HOST` | `local` (default) or `ssh:<alias>` (alias must match `[A-Za-z0-9_.-]`, not start with `-`) |
| `VS_DEVICE_SDK_ROOT` / `sdkRoot` | SDK root. Local default: `ANDROID_SDK_ROOT`, `ANDROID_HOME`, then `~/.vibesquad/android-sdk`. ssh: required, a Windows path |
| `VS_DEVICE_REMOTE_STAGE` / `remoteStage` | ssh only, **set by the owner** (create the dir on the Windows box): absolute path like `C:\VsStage`, chars `A-Za-z0-9._-` and `\` only, no spaces. Each upload goes to a random `vs-<hex>` subdir that is deleted after adb runs, success or failure |

`createDeviceHost(config)` returns a `LocalDeviceHost` or `SshDeviceHost`.

## Interface (all async)
- `adb(args, {timeoutMs, id}) -> {code, stdout, stderr}` (rejects `ETIMEDOUT`; the whole process tree is killed)
- `listDevices() -> [{id, serial, state, kind:'emulator'|'phone'}]`. `id` is a server-minted `dev_…` id; `serial` is the same opaque id. Raw adb serials live only in the host's id<->serial map.
- `bootEmulator(avdName, {timeoutMs, pollMs, gpu}) -> {id}`: resolves when `getprop sys.boot_completed` is `1`, rejects `BOOT_TIMEOUT` (and kills the emulator).
- `stopEmulator(id)`, `pushFile(id, localPath, remotePath)`, `install(id, apkPath)`
- `spawnScrcpyServer(id, opts)`: stub, throws `NOT_IMPLEMENTED` until P3.
- `sdkPaths() -> {adb, emulator, sdkRoot}`; throws `SDK_NOT_INSTALLED` with a plain message when adb is missing.
Errors are `DeviceHostError` with a stable `.code`.

## Security rules (enforced in code, tested)
1. **Loopback only, allowlist.** `adb(args)` must start with a known subcommand (`devices shell install push pull emu(kill only) forward reverse connect disconnect pair wait-for-device get-state start-server kill-server version`). Every global option (`-a -H -L -P -s -t`, attached forms, `server`/`nodaemon`) is refused; the host injects `-s <serial>` itself when you pass `{id}`. `-a/-H/-L/-P` after a non-shell subcommand are refused too. `forward`/`reverse` allow only `tcp:<port>` and `localabstract:<name>`. Children get an allowlisted env with `ADB_SERVER_SOCKET` etc. stripped. No listener is opened by this module; ssh adds no port.
2. **No shell.** Local: `spawn(file, argv, {shell:false})`, argv arrays only. Children run in their own process group; timeout kills the tree via `server/proc-tree.mjs` `killTree`.
3. **Opaque ids.** Callers and URLs only ever see `dev_…`; adb output/errors are redacted (known serials -> ids, `emulator-NNNN` and `IP:port` generically); unknown ids are rejected. Serials, AVD names and aliases are validated against strict patterns (no leading `-`).
4. **Install/push only local, existing, absolute files**; `install` needs a `.apk`.

## Boot
`bootEmulator` is serialized per host, picks a free even console port and starts the emulator with `-port <n>` (serial is exactly `emulator-<n>`, no guessing). The timeout bounds every in-flight poll; a result after the deadline counts as a timeout. On any failure the process tree is killed and `adb -s emulator-<n> emu kill` is sent (this is what stops a remote emulator over ssh).

## ssh quoting choice
The remote shell is Windows (cmd or PowerShell, unknown), and their quoting rules are both hostile. Nothing is quoted: argv is JSON, base64'd, and sent as `powershell -NoProfile -NonInteractive -EncodedCommand <base64 UTF-16LE>`; the script clears `ADB_SERVER_SOCKET`, `ANDROID_ADB_SERVER_ADDRESS`, `ANDROID_ADB_SERVER_PORT`, then runs `& $exe @args`. Invocation: `ssh -o BatchMode=yes -- <alias> <cmd>`. Because Windows PowerShell 5.1 re-splits native-exe args, every ssh arg must match `[A-Za-z0-9._:/\\@=,+-]+`, be non-empty and not end in `\` (else `ARGS_UNSAFE`). Android paths, package/activity names, ports and host:port fit. Limit: command line under ~7500 chars (`ARGS_TOO_LONG`).
