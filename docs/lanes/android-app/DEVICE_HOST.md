# DeviceHost (`server/device-host.mjs`) — @and phone pane, P1a

One async interface for "where adb / the emulator / scrcpy run", so P3 (stream), P5 (deploy) and P6 (pairing) never care whether the device is on this machine or over ssh. Plan: `docs/PLAN_ANDROID_PHONE_PANE_1219.md` (P1). The SDK installer is P1b (waits on the host choice).

## Config
| Env / option | Meaning |
|---|---|
| `VS_DEVICE_HOST` | `local` (default) or `ssh:<alias>` (alias must match `[A-Za-z0-9_.-]`, not start with `-`) |
| `VS_DEVICE_SDK_ROOT` / `sdkRoot` | SDK root. Local default: `ANDROID_SDK_ROOT`, `ANDROID_HOME`, then `~/.vibesquad/android-sdk`. ssh: required, a Windows path |
| `VS_DEVICE_REMOTE_STAGE` / `remoteStage` | ssh only: remote dir that `pushFile`/`install` scp files into first |

`createDeviceHost(config)` returns a `LocalDeviceHost` or `SshDeviceHost`.

## Interface (all async)
- `adb(args, {timeoutMs}) -> {code, stdout, stderr}` (rejects `ETIMEDOUT`; the whole process tree is killed)
- `listDevices() -> [{id, serial, state, kind:'emulator'|'phone'}]`. `id` is a server-minted `dev_…` id; `serial` is the same opaque id. Raw adb serials live only in the host's id<->serial map.
- `bootEmulator(avdName, {timeoutMs, pollMs, gpu}) -> {id}`: resolves when `getprop sys.boot_completed` is `1`, rejects `BOOT_TIMEOUT` (and kills the emulator).
- `stopEmulator(id)`, `pushFile(id, localPath, remotePath)`, `install(id, apkPath)`
- `spawnScrcpyServer(id, opts)`: stub, throws `NOT_IMPLEMENTED` until P3.
- `sdkPaths() -> {adb, emulator, sdkRoot}`; throws `SDK_NOT_INSTALLED` with a plain message when adb is missing.
Errors are `DeviceHostError` with a stable `.code`.

## Security rules (enforced in code, tested)
1. **Loopback only.** adb is never started with `-a`; `-H`/`-L` with a non-loopback address is refused (`assertLoopbackAdbArgs`). Children get an allowlisted env with `ADB_SERVER_SOCKET` etc. stripped. No listener is opened by this module; ssh adds no port.
2. **No shell.** Local: `spawn(file, argv, {shell:false})`, argv arrays only. Children run in their own process group; timeout kills the tree via `server/proc-tree.mjs` `killTree`.
3. **Opaque ids.** Callers and URLs only ever see `dev_…`; unknown ids are rejected. Serials, AVD names and aliases are validated against strict patterns (no leading `-`).
4. **Install/push only local, existing, absolute files**; `install` needs a `.apk`.

## ssh quoting choice
The remote shell is Windows (cmd or PowerShell, unknown), and their quoting rules are both hostile. So nothing is quoted: argv is JSON, base64'd, and sent as `powershell -NoProfile -NonInteractive -EncodedCommand <base64 UTF-16LE>`; the script decodes it and runs `& $exe @args`. The remote command line only contains `[A-Za-z0-9+/=]` plus fixed literals. Invocation: `ssh -o BatchMode=yes -- <alias> <cmd>` (`--` stops option parsing). Limit: command line under ~7500 chars (`ARGS_TOO_LONG`). Known residue: Windows PowerShell 5.1 re-splits native-exe args containing embedded `"`; avoid such args for adb shell commands (ids, paths, and fixed subcommands are fine).
