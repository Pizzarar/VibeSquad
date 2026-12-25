// DeviceHost (@and phone pane, P1a): where adb / the emulator / scrcpy run, behind one async interface.
// Later blocks (P3 stream, P5 deploy, P6 pairing) call this and never care whether the device is local or over ssh.
// Pick with VS_DEVICE_HOST=local|ssh:<alias> (default local). See docs/lanes/android-app/DEVICE_HOST.md.
//
// Security rules enforced here (not just documented):
//  - argv arrays only, never a shell string (local); the ssh impl encodes args so no shell ever parses them.
//  - NO generic adb(args) is exposed. Raw adb is private to this module; the public surface is typed methods only, and
//    each builds its own fixed adb argv (adb's own dispatch, e.g. `wait-for-device <cmd>`, never sees caller-chosen tokens
//    before `shell`). The adb server is never started with -a or a non-loopback -H/-L; VS owns its own adb server (own port, never -a) and every forward is verified loopback-only.
//  - callers get opaque ids; raw serials stay inside the host's id<->serial map and are redacted from all output.
import { spawn } from "node:child_process";
import net from "node:net";
import { Duplex } from "node:stream";
import { createHmac, randomBytes, randomInt } from "node:crypto";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { endianness, homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve as resolvePath, sep } from "node:path";
import { resolveDefaultAndroidSdkRoot } from "./build-caches.mjs";
import { killTree } from "./proc-tree.mjs"; // process-group (POSIX) / taskkill /T (win32) tree kill, reused

const OUT_CAP = 4 * 1024 * 1024;
const DEFAULT_ADB_TIMEOUT_MS = 30_000;
const DEFAULT_BOOT_TIMEOUT_MS = 180_000;
const SERIAL_RE = /^[A-Za-z0-9._:-]+$/; // adb serials / ip:port; never starts with '-' (checked below)
export const AVD_RE = /^[A-Za-z0-9_.-]+$/;
export const DEFAULT_LOCAL_PRACTICE_AVD = "vs_pixel_x86_64";
const ALIAS_RE = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;

export class DeviceHostError extends Error {
  constructor(code, message) { super(message); this.name = "DeviceHostError"; this.code = code; }
}

export const DEVICE_KEY_RE = /^dk_[0-9a-f]{64}$/;
const DEVICE_KEY_SALT_RE = /^[0-9a-f]{64}$/i;

export function deviceKeySaltFile(home) {
  const base = resolvePath(home ?? process.env.VIBESQUAD_HOME ?? join(homedir(), ".vibesquad"));
  return join(base, "device-deploys", "device-key.salt");
}

/**
 * Loads or atomically creates the shared 32-byte random salt (mode 0600) used to derive stable cross-process device keys.
 * Uses temp file + linkSync (O_EXCL semantics, never exposes a partial file) so concurrent startups converge on one salt.
 */
export function loadOrCreateDeviceKeySalt(home) {
  const file = deviceKeySaltFile(home);
  const readValid = () => {
    try {
      const raw = readFileSync(file, "utf8").trim();
      if (DEVICE_KEY_SALT_RE.test(raw)) return raw.toLowerCase();
    } catch { /* absent or unreadable */ }
    return null;
  };
  const existing = readValid();
  if (existing) return existing;

  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const salt = randomBytes(32).toString("hex");
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, `${salt}\n`, { flag: "wx", mode: 0o600 });
  try {
    try { chmodSync(tmp, 0o600); } catch {}
    try {
      linkSync(tmp, file);
      return salt;
    } catch (e) {
      if (e?.code !== "EEXIST") {
        // Fallback for filesystems where hard links are unavailable.
        try {
          writeFileSync(file, `${salt}\n`, { flag: "wx", mode: 0o600 });
          try { chmodSync(file, 0o600); } catch {}
          return salt;
        } catch (e2) {
          if (e2?.code !== "EEXIST") throw e2;
        }
      }
    }
  } finally {
    try { rmSync(tmp, { force: true }); } catch {}
  }
  const raced = readValid();
  if (raced) return raced;
  throw new DeviceHostError("DEVICE_KEY_SALT_ERROR", "could not load or create device key salt");
}

/** Computes a stable, opaque device key from the shared salt, adb host identity, and raw device serial. */
export function computeDeviceKey(saltHex, targetKey, serial) {
  if (typeof saltHex !== "string" || !DEVICE_KEY_SALT_RE.test(saltHex)) {
    throw new DeviceHostError("DEVICE_KEY_SALT_ERROR", "invalid device key salt");
  }
  if (typeof targetKey !== "string" || !targetKey || typeof serial !== "string" || !serial) {
    throw new DeviceHostError("DEVICE_KEY_ERROR", "cannot compute device key without host identity and serial");
  }
  const digest = createHmac("sha256", Buffer.from(saltHex, "hex"))
    .update(`${targetKey}\0${serial}`)
    .digest("hex");
  return `dk_${digest}`;
}


/** Private: the only adb argv shapes this module ever runs. Defence in depth behind the typed methods. */
function assertAdbArgs(args) {
  const ok = Array.isArray(args) && args.every((a) => typeof a === "string" && a && !a.includes("\0"));
  if (!ok) throw new DeviceHostError("BAD_ARGS", "bad adb argv");
  const [a0, a1, a2] = args;
  if (args.length === 1 && (a0 === "devices" || a0 === "version" || a0 === "start-server" || a0 === "kill-server")) return;
  if (a0 !== "-s") throw new DeviceHostError("ADB_SUBCOMMAND", "adb is only run as `-s <serial> <subcommand>` (or devices/version)");
  assertSerial(a1);
  const rest = args.slice(3);
  const kind = a2;
  if (kind === "shell" && rest.length >= 1) return;
  if (kind === "install" && rest.length === 2 && rest[0] === "-r") return;
  if (kind === "push" && rest.length === 2) return;
  if (kind === "emu" && rest.length === 1 && rest[0] === "kill") return;
  if (kind === "forward") {
    if (rest.length === 3 && rest[0] === "--no-rebind" && /^tcp:\d{1,5}$/.test(rest[1]) && /^localabstract:[A-Za-z0-9_.-]+$/.test(rest[2])) return;
    if (rest.length === 2 && rest[0] === "--remove" && /^tcp:\d{1,5}$/.test(rest[1])) return;
    if (rest.length === 1 && rest[0] === "--list") return; // read-only: forward removal is reconciled against it
  }
  throw new DeviceHostError("ADB_SUBCOMMAND", "adb command shape not allowed");
}

function assertSerial(s) {
  if (typeof s !== "string" || !SERIAL_RE.test(s) || s.startsWith("-")) throw new DeviceHostError("BAD_SERIAL", "unsafe device serial");
}

/** Env the child gets: a small allowlist, with any adb redirection stripped (the server is always the loopback default). */
const DEFAULT_ADB_SERVER_PORT = 5137; // VS-specific: never the stock 5037, so we never share a server with Android Studio etc.
function resolveServerPort(config) {
  const raw = config.adbServerPort ?? (config.env ?? process.env).VS_ADB_SERVER_PORT ?? DEFAULT_ADB_SERVER_PORT;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1024 || n > 65535 || n === 5037) throw new DeviceHostError("BAD_ADB_PORT", "VS_ADB_SERVER_PORT must be an integer 1024-65535 and not 5037");
  return n;
}
/**
 * The ONE AVD environment for the VS-managed (forge) layout, shared by the SDK installer, the probe and the local DeviceHost:
 * AVDs and emulator user state live under <home>/.vibesquad/android-user, never wherever an inherited ANDROID_* points.
 */
export function vsAvdEnv(home = homedir()) {
  const userHome = join(home, ".vibesquad", "android-user");
  return { ANDROID_USER_HOME: userHome, ANDROID_AVD_HOME: join(userHome, "avd") };
}
/** Real path of `p`: realpath of its longest existing ancestor plus the not-yet-existing tail. A dangling link is refused (a write would go through it). */
export function realpathThroughMissing(p) {
  let cur = resolvePath(p); const rest = [];
  for (;;) {
    try { const r = realpathSync(cur); return rest.length ? join(r, ...rest.reverse()) : r; }
    catch (e) {
      if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") throw new DeviceHostError("PATH_UNRESOLVABLE", `cannot resolve ${cur}: ${e?.code ?? e?.message}`);
      let isLink = false; try { isLink = lstatSync(cur).isSymbolicLink(); } catch { /* absent */ }
      if (isLink) throw new DeviceHostError("PATH_OUTSIDE_VSHOME", `${cur} is a dangling symlink; refusing to write through it`);
      const par = dirname(cur);
      if (par === cur) return cur;
      rest.push(basename(cur)); cur = par;
    }
  }
}
/** The canonical trusted root: the real <home>/.vibesquad, which must be a STRICT child of the real profile directory. Shared by the installer and isVsLayout. */
export function resolveVsRoot(home = homedir()) {
  const profile = realpathThroughMissing(home);
  const root = realpathThroughMissing(join(home, ".vibesquad"));
  if (!root.startsWith(profile + sep)) throw new DeviceHostError("PATH_OUTSIDE_VSHOME", `${join(home, ".vibesquad")} resolves to ${root}, not a strict child of the profile ${profile}; refusing to treat it as the install root`);
  return { profile, root };
}
export const isUnderVsRoot = (real, root) => real === root || real.startsWith(root + sep);
/** True when `sdkRoot` really lives inside the VS-managed ~/.vibesquad: the same canonical (realpath) comparison the installer enforces, so a `.vibesquad` link to a strict child of the profile is recognized and an sdkRoot symlinked out of it is not. */
export function isVsLayout(sdkRoot, home = homedir()) {
  if (typeof sdkRoot !== "string") return false;
  try { return isUnderVsRoot(realpathThroughMissing(sdkRoot), resolveVsRoot(home).root); } catch { return false; }
}
function scrubbedDeviceEnv(base = process.env, extra = {}) {
  const keep = ["PATH", "HOME", "USER", "LANG", "TMPDIR", "TEMP", "TMP", "SystemRoot", "USERPROFILE", "ANDROID_SDK_ROOT", "ANDROID_HOME", "ANDROID_AVD_HOME", "ANDROID_USER_HOME", "JAVA_HOME", "DISPLAY"];
  const env = {};
  for (const k of keep) if (base[k] !== undefined) env[k] = base[k];
  return { ...env, ...extra };
}

/**
 * Run argv (no shell) with a hard timeout. Output capped. POSIX children start detached (own group) so the timeout kill
 * reaches grandchildren via killTree(); win32 uses taskkill /T. Resolves {code, stdout, stderr}; rejects ETIMEDOUT / ESPAWN.
 */
function runArgv(file, args, { timeoutMs = DEFAULT_ADB_TIMEOUT_MS, env = scrubbedDeviceEnv(), cwd, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new DeviceHostError("ABORTED", `${file} aborted`));
    let child;
    try {
      child = spawn(file, args, { shell: false, detached: process.platform !== "win32", windowsHide: true, env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) { return reject(new DeviceHostError("ESPAWN", `cannot start ${file}: ${e.message}`)); }
    let stdout = "", stderr = "", timedOut = false, aborted = false, done = false;
    const cap = (s, d) => (s.length < OUT_CAP ? s + d : s);
    child.stdout.on("data", (d) => { stdout = cap(stdout, d); });
    child.stderr.on("data", (d) => { stderr = cap(stderr, d); });
    const onAbort = () => { aborted = true; if (child.pid) killTree(child.pid, { sync: true }); };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid, { sync: true }); }, timeoutMs);
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); signal?.removeEventListener("abort", onAbort); fn(v); };
    child.on("error", (e) => finish(reject, new DeviceHostError("ESPAWN", `cannot start ${file}: ${e.message}`)));
    child.on("close", (code, signalName) => {
      if (aborted) finish(reject, new DeviceHostError("ABORTED", `${file} aborted (process tree killed)`));
      else if (timedOut) finish(reject, new DeviceHostError("ETIMEDOUT", `${file} timed out after ${timeoutMs}ms (process tree killed)`));
      else finish(resolve, { code: code ?? 1, signal: signalName ?? null, stdout, stderr });
    });
  });
}

/** Long-lived child (emulator, scrcpy server): same argv-only, own-group rules, no timeout. */
function spawnArgv(file, args, { env = scrubbedDeviceEnv(), stdio = ["ignore", "ignore", "ignore"] } = {}) {
  const child = spawn(file, args, { shell: false, detached: process.platform !== "win32", windowsHide: true, env, stdio });
  child.on("error", () => {});
  return child;
}

// ssh arg charset (M1). Windows PowerShell 5.1 re-splits native-exe args on embedded `"` and mangles trailing `\`, so over
// ssh every arg must fit this set: letters, digits and . _ : / \ @ = , + -   (no spaces, quotes, shell metachars, %, newlines),
// be non-empty, and not end in a backslash. Android paths, package names, activity names, ports and host:port all fit.
const SSH_ARG_RE = /^[A-Za-z0-9._:/\\@=,+-]+$/;
const ENV_CLEAR = "Remove-Item -ErrorAction SilentlyContinue Env:ADB_SERVER_SOCKET,Env:ANDROID_ADB_SERVER_ADDRESS,Env:ANDROID_ADB_SERVER_PORT;";

/**
 * ssh quoting choice. The remote shell is Windows (cmd or PowerShell, unknown), and their quoting rules are both hostile. So
 * nothing is quoted: argv is JSON, base64-encoded, sent inside `powershell -EncodedCommand <base64 UTF-16LE script>`; the
 * script decodes it and runs `& $exe @args`. The remote command line holds only [A-Za-z0-9+/=] plus fixed literals. The
 * script first clears the adb server redirection env vars (M2) so the remote adb is always the loopback default.
 * Args outside SSH_ARG_RE are refused (M1). Exported for tests.
 */
function encodeScript(script) {
  const enc = Buffer.from(script, "utf16le").toString("base64");
  const cmd = `powershell -NoProfile -NonInteractive -EncodedCommand ${enc}`;
  if (cmd.length > 7500) throw new DeviceHostError("ARGS_TOO_LONG", "remote command would exceed the Windows command-line limit");
  return cmd;
}
const envSet = (port) => (port ? ` $env:ANDROID_ADB_SERVER_PORT='${Number(port)}';` : "");
export function buildRemoteCommand(exe, args, { adbServerPort } = {}) {
  for (const a of args) {
    if (typeof a !== "string" || !SSH_ARG_RE.test(a) || a.endsWith("\\")) throw new DeviceHostError("ARGS_UNSAFE", `arg not allowed over ssh (allowed: A-Za-z0-9 . _ : / \\ @ = , + -, no trailing backslash): "${String(a).slice(0, 40)}"`);
  }
  const payload = Buffer.from(JSON.stringify({ exe, args }), "utf8").toString("base64");
  // Clear every adb redirection var, then pin OUR server port (so adb and the emulator both talk to the VS-owned server).
  return encodeScript(`${ENV_CLEAR}${envSet(adbServerPort)} $p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json; $a = @($p.args); & $p.exe @a; exit $LASTEXITCODE`);
}
/**
 * Windows sshd kills every child of an ssh session when it ends, including the adb server `start-server` forks, so a server
 * started over ssh would be gone before the next call. The one fixed argv `"<adb>" -P <port> start-server` is therefore
 * launched through WMI (Win32_Process.Create), whose process is parented to WmiPrvSE, not to the session. Nothing is quoted by
 * hand: exe and port travel base64'd in the same JSON payload as every other call; the exe must fit SSH_ARG_RE (so it holds
 * no quote or space) and the port is a validated integer. The command line is built remotely as `"<exe>" -P <port> start-server`
 * and never carries -a, -H or -L. Exported for tests.
 */
export function buildDetachedStartCommand(exe, port) {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new DeviceHostError("BAD_ARGS", "bad adb server port");
  if (typeof exe !== "string" || !SSH_ARG_RE.test(exe) || exe.endsWith("\\")) throw new DeviceHostError("ARGS_UNSAFE", `arg not allowed over ssh: "${String(exe).slice(0, 40)}"`);
  const payload = Buffer.from(JSON.stringify({ exe, args: ["-P", String(n), "start-server"] }), "utf8").toString("base64");
  return encodeScript(`${ENV_CLEAR}${envSet(n)} $p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json; $c = '"' + $p.exe + '" ' + (@($p.args) -join ' '); $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $c }; if ($r.ReturnValue -ne 0) { [Console]::Error.WriteLine("Win32_Process.Create returned " + $r.ReturnValue); exit 1 }; exit 0`);
}
/** Fixed script (the only interpolated value is a validated integer): local addresses of listeners on <port>, one per line. */
function listenerScript(port) {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new DeviceHostError("BAD_ARGS", "bad port");
  // Fail closed: any query error is a nonzero exit. Only the "no matching connection" error (live mediapp id is `CmdletizationQuery_NotFound,Get-NetTCPConnection`; the `_LocalPort` suffix assumed in P1a does not exist) (ObjectNotFound AND FullyQualifiedErrorId CmdletizationQuery_NotFound*) is an empty, successful answer; every other error, ObjectNotFound included, exits 1.
  return `try { Get-NetTCPConnection -State Listen -LocalPort ${n} -ErrorAction Stop | ForEach-Object { $_.LocalAddress } } catch { if ($_.CategoryInfo.Category -eq 'ObjectNotFound' -and $_.FullyQualifiedErrorId -like 'CmdletizationQuery_NotFound*') { exit 0 } else { [Console]::Error.WriteLine($_.Exception.Message); exit 1 } }`;
}
/** Fixed script: PIDs of adb.exe processes tied to <port> (`-P <port> start-server` launch, or the `-L tcp:<port>` server), one per line. Any error is a nonzero exit (fail closed). */
export function buildAdbProcessCommand(port) {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1024 || n > 65535) throw new DeviceHostError("BAD_ARGS", "bad port");
  return encodeScript(`$ErrorActionPreference='Stop'; try { Get-CimInstance Win32_Process -Filter "Name='adb.exe'" | Where-Object { $_.CommandLine -match '(-P\\s+|tcp:)${n}(\\s|$)' } | ForEach-Object { $_.ProcessId } } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`);
}
export function buildListenerCommand(port) { return encodeScript(listenerScript(port)); }

const isLoopbackAddr = (a) => /^127\./.test(a) || a === "::1" || /^::ffff:127\./i.test(a);

/** /proc/net/tcp{,6} text -> local addresses of LISTEN sockets on `port`. Exported-free; tested through the host. */
function parseProcNetListeners(text, port, v6) {
  const out = [];
  for (const line of String(text).split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 4 || f[3] !== "0A") continue;
    const [addrHex, portHex] = f[1].split(":");
    if (!addrHex || Number.parseInt(portHex, 16) !== port) continue;
    if (!v6 && addrHex.length === 8) out.push([3, 2, 1, 0].map((i) => Number.parseInt(addrHex.slice(i * 2, i * 2 + 2), 16)).join("."));
    else if (v6 && addrHex.length === 32) {
      const bytes = [];
      for (let w = 0; w < 4; w++) for (let i = 3; i >= 0; i--) bytes.push(Number.parseInt(addrHex.slice(w * 8 + i * 2, w * 8 + i * 2 + 2), 16));
      if (bytes.every((x) => x === 0)) out.push("::");
      else if (bytes.slice(0, 15).every((x) => x === 0) && bytes[15] === 1) out.push("::1");
      else if (bytes.slice(0, 10).every((x) => x === 0) && bytes[10] === 255 && bytes[11] === 255) out.push(`::ffff:${bytes.slice(12).join(".")}`);
      else out.push(bytes.map((x) => x.toString(16).padStart(2, "0")).join(""));
    }
  }
  return out;
}

// A child killed by a signal has exitCode null but signalCode set: both mean "gone".
const alive = (c) => c.exitCode === null && c.signalCode === null;
/**
 * A command whose outcome we cannot know is thrown (TRANSPORT_LOST), exactly like a timeout, so callers that must roll back
 * treat it as ambiguous instead of as a plain nonzero status: OpenSSH exits 255 when the connection drops, and a signal/killed
 * exit means the process was cut off. (A remote command that itself exits 255 is indistinguishable and treated the same.)
 */
function lostCheck(r, viaSsh, what) {
  if (r.signal || (viaSsh && r.code === 255)) throw new DeviceHostError("TRANSPORT_LOST", `connection to ${what} lost (${r.signal ? `signal ${r.signal}` : "exit 255"}); the command's outcome is unknown`);
  return r;
}
const EMU_EXIT_POLL_MS = 500, EMU_EXIT_BUDGET_MS = 10_000; // after `emu kill` exits 0, the emulator must actually leave `adb devices` within this long
const UNREGISTERED_SETTLE_MS = 15_000; // minimum time after ssh emulator spawn before an empty console port + adb devices can count as exited
const STOP_POLL_MS = 300, STOP_STABLE = 3, STOP_BUDGET_MS = 14_000; // failed-start / shutdown: port + launch must stay empty this long
const FORWARD_SETTLE_MS = 300; // a forward whose answer we never saw may still land; re-check after this long
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sleepAbortable = (ms, signal) => new Promise((r) => {
  if (signal?.aborted || ms <= 0) return r();
  const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); r(); }, ms);
  const onAbort = () => { clearTimeout(t); r(); };
  signal?.addEventListener("abort", onAbort, { once: true });
});
const EMU_PORT_MIN = 5554, EMU_PORT_MAX = 5680; // even console ports; adb serial is emulator-<port>
const FORWARD_PORT_MIN = 20000, FORWARD_PORT_MAX = 60000;
const DEVICE_SPEC_RE = /^localabstract:[A-Za-z0-9_.-]+$/;
// Stream lease (idea-2868 L1, docs/PLAN_PHONE_STREAM_LEASE_1224.md): a stop pass retries exactly 3 times with this backoff,
// each try waiting up to scrcpyStopTimeoutMs for the killed child to settle; then the lease is `stuck` (no infinite timer).
const SCRCPY_STOP_TIMEOUT_MS = 5000;
const LEASE_RETRY_MS = [250, 1000, 3000];
/** Fixed on-device path for the pushed scrcpy server jar. */
const SCRCPY_DEVICE_JAR = "/data/local/tmp/vs-scrcpy-server.jar";
const SCRCPY_OPTION_KEYS = new Set(["log_level", "control", "max_size", "video_bit_rate", "max_fps", "cleanup", "power_on", "stay_awake",
  "show_touches", "send_device_meta", "send_frame_meta", "send_dummy_byte", "send_codec_meta", "display_id", "video", "power_off_on_close"]);
/** `adb forward --list` text ("<serial> tcp:<port> <remote>" per line) -> whether local spec tcp:<port> is listed. */
const listHasPort = (text, port) => String(text).split(/\r?\n/).some((line) => line.trim().split(/\s+/)[1] === `tcp:${port}`);
/** Read exactly one byte (the scrcpy dummy byte) or fail: EOF/error/close/timeout -> null. Leaves the rest unread. */
function readFirstByte(sock, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(t); sock.off("readable", onReadable); sock.off("end", onEnd); sock.off("error", onEnd); sock.off("close", onEnd); resolve(v); };
    const onReadable = () => { const b = sock.read(1); if (b) finish(b[0]); };
    const onEnd = () => finish(null);
    const t = setTimeout(onEnd, timeoutMs);
    sock.on("readable", onReadable); sock.once("end", onEnd); sock.once("error", onEnd); sock.once("close", onEnd);
    if (sock.destroyed || sock.readableEnded) onEnd(); else onReadable();
  });
}
/** Resolve true once `sock` has at least one unread byte (peeked and put back), false on EOF/error/close/timeout. */
function waitReadable(sock, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(t); sock.off("readable", onReadable); sock.off("end", onEnd); sock.off("error", onEnd); sock.off("close", onEnd); resolve(v); };
    const onReadable = () => { const b = sock.read(); if (b?.length) { sock.unshift(b); finish(true); } };
    const onEnd = () => finish(false);
    const t = setTimeout(onEnd, timeoutMs);
    sock.on("readable", onReadable); sock.once("end", onEnd); sock.once("error", onEnd); sock.once("close", onEnd);
    if (sock.destroyed || sock.readableEnded) onEnd(); else onReadable();
  });
}
/** Validated scrcpy server argv (after `-P <port>`): fixed shape, tunnel_forward/no audio/h264 forced, never adb reverse. */
function scrcpyServerArgs(serial, scid, version, kv) {
  const args = ["-s", serial, "shell", `CLASSPATH=${SCRCPY_DEVICE_JAR}`, "app_process", "/", "com.genymobile.scrcpy.Server", version, `scid=${scid}`,
    ...kv, "tunnel_forward=true", "audio=false", "video_codec=h264"];
  assertAdbArgs(args);
  return args;
}
function validateLeaseOpts(o) {
  if (!o || typeof o !== "object") throw new DeviceHostError("BAD_ARGS", "stream lease options must be an object");
  if (typeof o.version !== "string" || !/^\d{1,3}\.\d{1,3}(?:\.\d{1,3})?$/.test(o.version)) throw new DeviceHostError("BAD_ARGS", "bad scrcpy version");
  if (!o.skipPush && (typeof o.serverPath !== "string" || !o.serverPath)) throw new DeviceHostError("BAD_ARGS", "serverPath (the scrcpy server jar) is required unless skipPush");
  const kv = [];
  for (const [k, v] of Object.entries(o.options ?? {})) {
    if (!SCRCPY_OPTION_KEYS.has(k)) throw new DeviceHostError("BAD_ARGS", `scrcpy option not allowed: ${String(k).slice(0, 40)}`);
    const val = String(v);
    if (!/^[A-Za-z0-9._-]{1,32}$/.test(val)) throw new DeviceHostError("BAD_ARGS", `bad value for scrcpy option ${k}`);
    kv.push(`${k}=${val}`);
  }
  const ms = (v, d) => (Number.isInteger(v) && v > 0 && v <= 600_000 ? v : d);
  return { version: o.version, serverPath: o.serverPath, skipPush: !!o.skipPush, kv,
    connectTimeoutMs: ms(o.connectTimeoutMs, 15_000), attemptTimeoutMs: ms(o.attemptTimeoutMs, 3000), retryMs: ms(o.retryMs, 150) };
}

/**
 * Internal per-device record (never handed out: callers get the handle from acquireStreamLease). State machine and rules:
 * docs/PLAN_PHONE_STREAM_LEASE_1224.md. `stopP` holds ONLY an in-flight stop pass and is cleared when that pass settles.
 */
class StreamLease {
  state = "starting"; // starting | active | stopping | stuck | closed
  scrcpyChild = null; childSettled = false; childGone = null;
  forwardPorts = new Set(); // ports this lease created and has not yet confirmed gone
  streams = new Set();      // every socket / ssh bridge opened to the forward (attempts, video, control)
  inflight = new Set();     // raw adb exec promises that may still create or remove a forward (stop passes wait for them)
  stopP = null; startP = null;
  constructor(deviceId, serial, opts) { this.deviceId = deviceId; this.serial = serial; this.opts = opts; }
  get held() {
    const h = [];
    if (this.scrcpyChild && !this.childSettled) h.push("server");
    if (this.forwardPorts.size) h.push("forward");
    return h;
  }
}

// Per-machine state shared by every host object for the same target ("local" / "ssh:<alias>"): the boot queue and the
// console ports we handed out, plus `unresolved` (the adb server PORTS whose detached launch outcome was lost: a port stays in the set until a host verifying THAT port succeeds in verifyRecovery). A second object for the same machine therefore cannot race the first.
const targetStates = new Map();
function stateFor(key) {
  let st = targetStates.get(key);
  if (!st) { st = { chain: Promise.resolve(), ports: new Set(), unresolved: new Set() }; targetStates.set(key, st); }
  return st;
}
const hostRegistry = new Map();
/** Test seam: forget shared hosts and per-target state. */
export function resetDeviceHostRegistry() { hostRegistry.clear(); targetStates.clear(); }

class BaseHost {
  #t; #state; #home;
  #byId = new Map();     // id -> serial (never leaves this object)
  #bySerial = new Map(); // serial -> id
  #children = new Map(); // id -> emulator child we started
  #forwards = new Map(); // id -> Set of local ports we created
  /** `t` is the private transport: { run(file,args,opts), spawn(file,args), connect(port), kill?(child), stage(localPath, fn), sdkPaths({timeoutMs}), portFree(p) }. */
  constructor(targetKey, t, serverPort = DEFAULT_ADB_SERVER_PORT, { forwardTimeoutMs = DEFAULT_ADB_TIMEOUT_MS, emuExitBudgetMs = EMU_EXIT_BUDGET_MS, unregisteredSettleMs = UNREGISTERED_SETTLE_MS, scrcpyStopTimeoutMs = SCRCPY_STOP_TIMEOUT_MS, leaseRetryMs = LEASE_RETRY_MS, home = undefined } = {}) {
    this.targetKey = targetKey; this.#t = t; this.#state = stateFor(targetKey); this.#serverPort = serverPort; this.#fwdTimeout = forwardTimeoutMs ?? DEFAULT_ADB_TIMEOUT_MS; this.#emuExitBudget = emuExitBudgetMs ?? EMU_EXIT_BUDGET_MS;
    this.#unregisteredSettleMs = Number.isFinite(unregisteredSettleMs) && unregisteredSettleMs >= 0 ? unregisteredSettleMs : UNREGISTERED_SETTLE_MS;
    this.#scrcpyStopTimeoutMs = scrcpyStopTimeoutMs ?? SCRCPY_STOP_TIMEOUT_MS;
    this.#leaseRetryMs = Array.isArray(leaseRetryMs) && leaseRetryMs.length === 3 && leaseRetryMs.every((n) => Number.isInteger(n) && n >= 0) ? [...leaseRetryMs] : [...LEASE_RETRY_MS]; // always exactly 3 bounded retries
    this.#home = home;
  }
  #fwdTimeout; #emuExitBudget; #unregisteredSettleMs; #scrcpyStopTimeoutMs; #leaseRetryMs;
  #leases = new Map(); // id -> StreamLease: the ONE owner of a device's scrcpy child, its forwards and its sockets
  #unconfirmedEmus = new Set(); // registered ids whose remote stop could not be confirmed after a failed boot: ownership is kept
  #unconfirmedLaunches = new Map(); // unregistered ssh launch handle (dev_...) -> { port, serial, spawnedAt } (never send emu kill)
  #serverPort; #running = false; #stopping = 0; #startP = null; #chain = Promise.resolve(); #ops = 0; #poisonOther = false;
  /** Poisoned, or a lost detached launch is still unresolved for this target: both need verifyRecovery() (or, when ONLY an unconfirmed emulator/launch caused it, exit-evidence clearing via stopEmulator). */
  get poisoned() { return this.#poisonOther || this.#unconfirmedEmus.size > 0 || this.#unconfirmedLaunches.size > 0 || this.#state.unresolved.has(this.#serverPort); }
  #guard() { if (this.poisoned) throw new DeviceHostError("HOST_POISONED", `device host ${this.targetKey} was poisoned after a failed loopback rollback; recreate it`); }

  #idFor(serial) {
    let id = this.#bySerial.get(serial);
    if (!id) { id = `dev_${randomBytes(9).toString("base64url")}`; this.#bySerial.set(serial, id); this.#byId.set(id, serial); }
    return id;
  }
  #serialOf(id) {
    const s = this.#byId.get(id);
    if (!s) throw new DeviceHostError("UNKNOWN_DEVICE", "unknown device id");
    return s;
  }
  /**
   * Computes a stable cross-process lock key inside DeviceHost so raw serials never leave it.
   * Synchronous and never starts or boots adb.
   */
  deviceKey(id, { home } = {}) {
    const serial = this.#serialOf(id);
    const salt = loadOrCreateDeviceKeySalt(home ?? this.#home);
    return computeDeviceKey(salt, this.targetKey, serial);
  }
  /** Raw serials and derived device keys never leave the host in text: known serials -> opaque ids, plus generic patterns. */
  #redact(text) {
    let t = String(text ?? "");
    // Whole tokens only: a serial like "1234" must not corrupt a port or number that merely contains it.
    const tok = "[A-Za-z0-9._:-]";
    for (const [serial, id] of [...this.#bySerial].sort((a, b) => b[0].length - a[0].length)) {
      t = t.replace(new RegExp(`(?<!${tok})${serial.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!${tok})`, "g"), id);
    }
    return t
      .replace(/\bdk_[0-9a-f]{64}\b/gi, "<device-key>")
      .replace(/emulator-\d+/g, "emulator-<redacted>")
      .replace(/\b\d{1,3}(?:\.\d{1,3}){3}:\d{2,5}\b/g, "<addr>");
  }
  /** The ONE place adb runs. Private; unredacted. `serial` is added here, never by callers. */
  async #adb(args, { timeoutMs = DEFAULT_ADB_TIMEOUT_MS, sdkTimeoutMs, signal = null } = {}) {
    assertAdbArgs(args);
    if (signal?.aborted) throw new DeviceHostError("ABORTED", "adb command aborted");
    const needsServer = args[0] !== "version" && args[0] !== "kill-server" && args[0] !== "start-server";
    if (needsServer) this.#fence(); // fail fast: no adb command is accepted while a shutdown is pending (a stray client would auto-start a daemon)
    const { adb } = await this.#t.sdkPaths({ timeoutMs: sdkTimeoutMs ?? timeoutMs });
    if (signal?.aborted) throw new DeviceHostError("ABORTED", "adb command aborted");
    if (needsServer) { await this.#ensureServer(adb, timeoutMs); this.#fence(); } // re-checked right before exec: the wait may have outlived a shutdown request or a poisoning
    if (signal?.aborted) throw new DeviceHostError("ABORTED", "adb command aborted");
    return this.#t.run(adb, ["-P", String(this.#serverPort), ...args], { timeoutMs, ...(signal ? { signal } : {}) });
  }
  /** Refuse while poisoned or while a shutdown is queued/running. */
  #fence() {
    this.#guard();
    if (this.#stopping > 0) throw new DeviceHostError("HOST_SHUTTING_DOWN", `device host ${this.targetKey} is shutting down its adb server; no adb commands are accepted until it finishes`);
  }
  /** Lifecycle ops (server start, shutdown) run one at a time, in arrival order; nothing is ever dropped from the queue. */
  #enqueue(fn) {
    this.#ops++;
    const run = this.#chain.then(fn);
    this.#chain = run.catch(() => {}).finally(() => { this.#ops--; });
    return run;
  }
  /** Start OUR adb server (own port, never -a) once, and verify its listener is loopback-only. A foreign wildcard server on our port is refused (and stopped), not reused. */
  #ensureServer(adb, timeoutMs) {
    if (this.#running && this.#ops === 0) return Promise.resolve();
    if (this.#startP) return this.#startP; // callers queued behind the same pending start share it
    const p = this.#enqueue(() => this.#startOp(adb, timeoutMs));
    this.#startP = p;
    const clear = () => { if (this.#startP === p) this.#startP = null; };
    p.then(clear, clear);
    return p;
  }
  async #startOp(adb, timeoutMs) {
    this.#guard(); // re-checked after any wait: a shutdown ahead of us may have poisoned the host
    if (this.#running) return;
    let launchUnknown = false;
    try {
      if (this.#t.startServer) {
        // The transport starts the server detached from the session (ssh); it appears asynchronously, so wait for a listener
        // (bounded by timeoutMs), then run the same fail-closed loopback verify. A wildcard listener is refused at once.
        try { await this.#t.startServer(adb, this.#serverPort, { timeoutMs }); }
        catch (e) { if (e?.code === "TRANSPORT_LOST" || e?.code === "ETIMEDOUT") launchUnknown = true; throw e; } // the remote launch may or may not have happened
        const until = Date.now() + timeoutMs;
        for (;;) {
          if ((await this.#t.listeners(this.#serverPort, { timeoutMs })).length > 0) break;
          if (Date.now() >= until) break; // the assert below throws VERIFY_FAILED
          await sleep(250);
        }
      } else {
        const r = await this.#t.run(adb, ["-P", String(this.#serverPort), "start-server"], { timeoutMs });
        if (r.code !== 0) throw new DeviceHostError("ADB_FAILED", `adb start-server failed: ${this.#redact(r.stderr).trim().slice(0, 200) || r.code}`);
      }
      await this.#assertLoopbackListener(this.#serverPort, "adb server", timeoutMs);
      this.#running = true;
    } catch (e) {
      // A failed or aborted startup may still have launched (or may yet launch) a server that outlives us: stop it and
      // prove the port stably empty BEFORE this op finishes, else poison. Port 5137 is VS-reserved, so a wildcard server found there is stopped too.
      if (launchUnknown) this.#state.unresolved.add(this.#serverPort); // persisted on the host (per target): survives this op, shutdown() and createDeviceHost()
      const confirmed = await this.#stopAndConfirm(adb, "failed adb server startup");
      if (launchUnknown && confirmed) {
        // We never learned whether the detached launch happened (ssh dropped / timed out mid-request); an empty port now proves
        // nothing about a launch that may still land, so the outcome is UNPROVEN: poison until the owner verifies the box.
        this.#poisonOther = true;
        console.error(`[device-host] POISONED ${this.targetKey}: the detached adb launch's outcome is unknown (connection lost mid-request); run adb -P ${this.#serverPort} kill-server on the device host, then call verifyRecovery()`);
      }
      throw e;
    }
  }
  /**
   * kill-server on OUR port, then prove it STAYS gone: kill-server can exit 0 before a just-launched server binds, so the
   * port must be empty AND (ssh) no adb process for our port (the pending `start-server` launch or the server) may exist, for
   * STOP_STABLE consecutive checks. A listener or process that shows up resets the count and kills again. Bounded by STOP_BUDGET_MS;
   * unproven means poisoned. Returns whether it was confirmed.
   */
  async #stopAndConfirm(adb, why, deadlineMs = null) {
    const port = this.#serverPort;
    const until = deadlineMs !== null
      ? Math.min(deadlineMs, Date.now() + STOP_BUDGET_MS)
      : Date.now() + STOP_BUDGET_MS;
    const left = (cap) => Math.max(1, Math.min(cap, until - Date.now()));
    const kill = async () => {
      if (Date.now() >= until) return false;
      try { return (await this.#t.run(adb, ["-P", String(port), "kill-server"], { timeoutMs: left(10_000) })).code === 0; } catch { return false; }
    };
    let killed = await kill(), stable = 0;
    while (Date.now() < until) {
      await sleep(Math.min(STOP_POLL_MS, Math.max(0, until - Date.now())));
      if (Date.now() >= until) break;
      let clean = false;
      try {
        const l = await this.#t.listeners(port, { timeoutMs: left(4_000) });
        if (Date.now() >= until) break;
        const pend = this.#t.adbProcesses ? await this.#t.adbProcesses(port, { timeoutMs: left(6_000) }) : [];
        clean = l.length === 0 && pend.length === 0;
      } catch { /* unknown counts as not clean */ }
      if (clean && killed) { if (++stable >= STOP_STABLE) return true; continue; }
      stable = 0;
      if (Date.now() >= until) break;
      killed = await kill(); // still (or again) listening / launching, or the first kill failed
    }
    this.#poisonOther = true;
    console.error(`[device-host] POISONED ${this.targetKey}: after ${why} cannot confirm port ${port} stays empty; run adb -P ${port} kill-server on the device host`);
    return false;
  }
  /**
   * Stop OUR adb server (a detached ssh server outlives every session, so VS shutdown must call this). Serialized with
   * startup through one queue: a start queued during the stop survives it and a later shutdown stops that start too; poisons
   * the host and throws if not provable. Optional `{timeoutMs}` bounds every step under one deadline.
   */
  shutdown({ timeoutMs } = {}) {
    const deadlineMs = Number.isFinite(timeoutMs) ? Date.now() + Math.max(0, timeoutMs) : null;
    this.#stopping++;
    return this.#enqueue(async () => {
      try { return await this.#shutdownOp(deadlineMs); } finally { this.#stopping--; }
    });
  }
  async #shutdownOp(deadlineMs = null) {
    const left = (cap) => (deadlineMs !== null ? Math.max(1, Math.min(cap, deadlineMs - Date.now())) : cap);
    // One final stop pass per stream lease FIRST (joining an in-flight pass, fresh from stuck). A lease that stays stuck keeps
    // its child and forwards: kill-server is skipped (the forwards stay pinned for /reset or a later shutdown) and we throw.
    const stuck = await this.#stopAllLeases(null, deadlineMs);
    if (stuck.length) {
      const e = new DeviceHostError("SHUTDOWN_UNCONFIRMED", `stream teardown unconfirmed for ${stuck.join(", ")}; adb kill-server skipped and their forwards kept, retry /reset or shutdown()`);
      e.stuck = stuck;
      throw e;
    }
    if (deadlineMs !== null && Date.now() >= deadlineMs) {
      this.#poisonOther = true;
      throw new DeviceHostError("SHUTDOWN_UNCONFIRMED", `no time left before shutdown deadline to confirm adb server on port ${this.#serverPort} stopped`);
    }
    const adb = (await this.#t.sdkPaths({ timeoutMs: left(20_000) })).adb;
    if (deadlineMs !== null && Date.now() >= deadlineMs) {
      this.#poisonOther = true;
      throw new DeviceHostError("SHUTDOWN_UNCONFIRMED", `no time left before shutdown deadline to confirm adb server on port ${this.#serverPort} stopped`);
    }
    if (await this.#stopAndConfirm(adb, "shutdown", deadlineMs)) {
      this.#running = false; this.#clearUnpinnedForwards();
      // An empty port right after a lost launch proves nothing (the launch may still land): same snapshots, same non-answer.
      if (this.#state.unresolved.has(this.#serverPort)) throw new DeviceHostError("SHUTDOWN_UNCONFIRMED", `a detached adb launch on ${this.targetKey} has an unknown outcome; the port is empty now but that does not prove it stays stopped. Verify/kill on the device host, then call verifyRecovery()`);
      return { stopped: true };
    }
    throw new DeviceHostError("SHUTDOWN_UNCONFIRMED", `could not confirm the adb server on port ${this.#serverPort} stopped`);
  }
  /**
   * The only way out of poisoned / unresolved-launch (except stopEmulator clearing ONLY an unconfirmed emulator/launch once exit evidence passes):
   * a fresh kill-server + stable-empty proof (same as shutdown) AND every unconfirmed emulator / unregistered launch is proven gone.
   * Success clears all poison and the persisted unresolved flag on this host; failure keeps them.
   */
  verifyRecovery() {
    this.#stopping++;
    return this.#enqueue(async () => {
      try {
        const stuck = await this.#stopAllLeases(); // stream leases first; a stuck one keeps its forwards pinned (never cleared below)
        // Unlike shutdown(), kill-server still runs with a stuck lease: (1) it is the recovery proof itself (a poisoned host may
        // hold a non-loopback listener, the bigger risk), and (2) it orphans nothing. The lease stays in #leases holding its
        // scrcpyChild handle and its pinned ports (#clearUnpinnedForwards keeps them); that child is an `adb shell` client of
        // the server we kill, so it loses its session and exits, and the next /reset pass sees it settled and the forwards gone
        // from `forward --list`. shutdown() skips kill-server only because the process exits right after and the handle is lost.
        const adb = (await this.#t.sdkPaths({ timeoutMs: 20_000 })).adb;
        for (const id of [...this.#unconfirmedEmus]) {
          const serial = this.#byId.get(id);
          if (!serial || !(await this.#emuGone(adb, serial))) throw new DeviceHostError("RECOVERY_UNCONFIRMED", `emulator ${id} (booted by this host) is still present or cannot be queried; stop it on the device host first`);
        }
        for (const [id, launch] of [...this.#unconfirmedLaunches]) {
          if (!(await this.#unregisteredLaunchGone(adb, launch))) throw new DeviceHostError("RECOVERY_UNCONFIRMED", `unregistered launch ${id} cannot be confirmed gone yet; close it on the device host if it opened, wait a moment, and retry`);
        }
        if (!(await this.#stopAndConfirm(adb, "recovery verify"))) throw new DeviceHostError("RECOVERY_UNCONFIRMED", `could not confirm the adb server on port ${this.#serverPort} stopped; host stays poisoned`);
        for (const id of this.#unconfirmedEmus) { const c = this.#children.get(id); if (c && alive(c)) killTree(c.pid, { sync: true }); this.#children.delete(id); const sr = this.#byId.get(id); if (sr) this.#state.ports.delete(Number(sr.slice("emulator-".length))); }
        this.#unconfirmedEmus.clear();
        for (const launch of this.#unconfirmedLaunches.values()) this.#state.ports.delete(launch.port);
        this.#unconfirmedLaunches.clear();
        this.#poisonOther = false; this.#state.unresolved.delete(this.#serverPort); this.#running = false; this.#clearUnpinnedForwards();
        return stuck.length ? { recovered: true, stuck } : { recovered: true };
      } finally { this.#stopping--; }
    });
  }
  /**
   * Unregistered ssh launch exit evidence (never sends emu kill): requires a minimum settle window since spawn
   * (so a just-launched emulator that has not bound its console port yet cannot pass an early empty check),
   * followed by #emuGone (2 consecutive clean reads of both `adb devices` absent and empty console-port listeners).
   */
  async #unregisteredLaunchGone(adb, launch, budgetMs = this.#emuExitBudget) {
    if (!adb || !launch || budgetMs <= 0) return false;
    const deadline = Date.now() + Math.max(1, Math.min(this.#emuExitBudget, budgetMs));
    const settleAt = launch.spawnedAt + this.#unregisteredSettleMs;
    if (Date.now() < settleAt) {
      if (settleAt > deadline) return false;
      await sleep(settleAt - Date.now());
    }
    return this.#emuGone(adb, launch.serial, deadline - Date.now());
  }
  /**
   * True once `serial` has stayed out of `adb devices` AND its console port has had no listener on the device host, for two
   * consecutive reads within the exit budget (raw reads on OUR port; never throws). An empty `adb devices` alone proves nothing: a
   * restarted adb server's default scan stops at port 5585 while we allocate console ports up to 5680, so a running emulator can be invisible.
   */
  async #emuGone(adb, serial, budgetMs = this.#emuExitBudget) {
    if (!adb || budgetMs <= 0) return false;
    const cport = Number(/^emulator-(\d+)$/.exec(serial)?.[1]);
    if (!cport) return false;
    const until = Date.now() + Math.max(1, Math.min(this.#emuExitBudget, budgetMs));
    let absent = 0;
    for (;;) {
      if (Date.now() >= until) return false;
      const rem = Math.max(1, Math.min(10_000, until - Date.now()));
      try {
        const r = await this.#t.run(adb, ["-P", String(this.#serverPort), "devices"], { timeoutMs: rem });
        if (Date.now() >= until) return false;
        const rem2 = Math.max(1, Math.min(10_000, until - Date.now()));
        const gone = r.code === 0 && !r.stdout.split(/\r?\n/).some((l) => l.trim().split(/\s+/)[0] === serial)
          && (await this.#t.listeners(cport, { timeoutMs: rem2 })).length === 0; // exit evidence from the device host itself
        if (gone) { if (++absent >= 2) return true; }
        else absent = 0;
      } catch { absent = 0; }
      if (Date.now() >= until) return false;
      await sleep(Math.min(EMU_EXIT_POLL_MS, Math.max(1, until - Date.now())));
    }
  }
  /** Ask the remote emulator on `serial` to exit and CONFIRM it left `adb devices` (the console can exit 0 while rejecting the command). -> {ok, cause} */
  async #remoteStop(serial, timeoutMs, exitBudgetMs = this.#emuExitBudget, deadlineMs = null) {
    let r = null, cause = "";
    const left = (cap) => (deadlineMs !== null ? Math.min(cap, deadlineMs - Date.now()) : cap);
    try {
      if (deadlineMs !== null && Date.now() >= deadlineMs) return { ok: false, cause: "stop deadline reached" };
      // A poisoned host must not start/ensure a server: talk straight to whatever is on our port.
      const adb = (await this.#t.sdkPaths({ timeoutMs: Math.max(1, left(Math.min(15_000, timeoutMs))) })).adb;
      if (deadlineMs !== null && Date.now() >= deadlineMs) return { ok: false, cause: "stop deadline reached" };
      if (this.#stopping > 0) throw new DeviceHostError("HOST_SHUTTING_DOWN", "a shutdown is pending");
      const killTimeout = Math.max(1, left(timeoutMs));
      if (this.poisoned) r = await this.#t.run(adb, ["-P", String(this.#serverPort), "-s", serial, "emu", "kill"], { timeoutMs: killTimeout });
      else r = await this.#adb(["-s", serial, "emu", "kill"], { timeoutMs: killTimeout });
      const goneBudget = Math.max(0, left(exitBudgetMs));
      if (r.code === 0 && !(await this.#emuGone(adb, serial, goneBudget))) cause = "the emulator is still listed after emu kill exited 0 (the console may have rejected it)";
      else if (r.code !== 0) cause = `exit ${r.code}`;
    } catch (e) { cause = `${e?.code ?? "ERROR"}: ${this.#redact(e?.message)}`; }
    return { ok: !cause, cause };
  }
  /** Fail closed: every listener on `port` must be loopback; no visible listener is also a refusal (cannot confirm). */
  async #assertLoopbackListener(port, what, timeoutMs) {
    const addrs = await this.#t.listeners(port, { timeoutMs });
    if (addrs.length === 0) throw new DeviceHostError("VERIFY_FAILED", `cannot confirm ${what} on port ${port} is listening on loopback`);
    const bad = addrs.filter((a) => !isLoopbackAddr(a));
    if (bad.length) throw new DeviceHostError("ADB_NONLOOPBACK", `${what} on port ${port} is bound to a non-loopback address (${bad.join(", ")})`);
  }
  async #adbRedacted(args, opts) {
    try {
      const r = await this.#adb(args, opts);
      return { code: r.code, stdout: this.#redact(r.stdout), stderr: this.#redact(r.stderr) };
    } catch (e) { if (e instanceof DeviceHostError) e.message = this.#redact(e.message); throw e; }
  }

  async sdkPaths() { this.#guard(); return this.#t.sdkPaths({}); }

  async listDevices({ timeoutMs, signal = null } = {}) {
    this.#guard();
    const r = await this.#adb(["devices"], { timeoutMs, signal });
    if (r.code !== 0) throw new DeviceHostError("ADB_FAILED", `adb devices failed: ${this.#redact(r.stderr).trim() || r.code}`);
    const out = [], seen = new Set();
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = line.match(/^(\S+)\s+(device|offline|unauthorized|authorizing|connecting|no permissions)\b/);
      if (!m || !SERIAL_RE.test(m[1]) || m[1].startsWith("-")) continue; // header, "* daemon started", junk
      seen.add(m[1]);
      const id = this.#idFor(m[1]);
      out.push({ id, serial: id, state: m[2], kind: m[1].startsWith("emulator-") ? "emulator" : "phone" }); // serial = opaque id
    }
    for (const [s, id] of [...this.#bySerial]) if (!seen.has(s) && !this.#children.has(id) && !this.#leases.has(id)) { this.#bySerial.delete(s); this.#byId.delete(id); }
    return out;
  }

  /** argv goes to the DEVICE's shell parser (after `adb -s <serial> shell`). Output is serial-redacted. */
  async shell(id, argv, { timeoutMs = DEFAULT_ADB_TIMEOUT_MS, signal = null } = {}) {
    this.#guard();
    if (!Array.isArray(argv) || argv.length === 0) throw new DeviceHostError("BAD_ARGS", "shell needs a non-empty argv");
    return this.#adbRedacted(["-s", this.#serialOf(id), "shell", ...argv], { timeoutMs, signal });
  }

  /**
   * `adb -P <vs port> forward --no-rebind tcp:<port> localabstract:<name>` on OUR adb server. Stock platform-tools rejects
   * host-qualified forward specs (tcp:localhost:<p>), so the spec is hostless and the loopback guarantee comes from (1) the
   * server being ours and started without -a, and (2) verifying, after every forward, that the listener on <port> is bound
   * to 127.0.0.1/::1 only. On a wildcard bind the forward is removed, logged, and refused with ADB_NONLOOPBACK.
   * The port is a random 20000-59999 pick (adb forward tcp:0 is not used: its result is only as safe as the server);
   * --no-rebind makes a collision an error. Retries happen only for address-in-use / existing-forward errors.
   */
  async forward(id, deviceSpec) {
    this.#guard();
    if (typeof deviceSpec !== "string" || !DEVICE_SPEC_RE.test(deviceSpec)) throw new DeviceHostError("BAD_ARGS", "forward device spec must be localabstract:<name>");
    const serial = this.#serialOf(id);
    let last = "";
    for (let attempt = 0; attempt < 8; attempt++) {
      // Never cached, and inside EVERY attempt: our server's bind is re-verified right before each forward command (it may have
      // been restarted with -a since start, or between a collision and its retry).
      await this.#assertLoopbackListener(this.#serverPort, "adb server");
      const port = FORWARD_PORT_MIN + randomInt(FORWARD_PORT_MAX - FORWARD_PORT_MIN);
      let r;
      try {
        r = await this.#adbRedacted(["-s", serial, "forward", "--no-rebind", `tcp:${port}`, deviceSpec], { timeoutMs: this.#fwdTimeout });
      } catch (e) {
        // Timeout / transport loss: adb may have applied the forward even though we never saw the answer.
        await this.#rollbackForward(serial, port, e, { ambiguous: true });
        throw e;
      }
      if (r.code !== 0) {
        last = r.stderr.trim();
        if (/already in use|cannot rebind existing socket|EADDRINUSE/i.test(last)) continue; // collision only
        throw new DeviceHostError("FORWARD_FAILED", last || "adb forward failed");
      }
      try {
        await this.#assertLoopbackListener(port, "forward listener");
      } catch (e) {
        await this.#rollbackForward(serial, port, e);
        throw e;
      }
      if (!this.#forwards.has(id)) this.#forwards.set(id, new Set());
      this.#forwards.get(id).add(port);
      return { localPort: port };
    }
    throw new DeviceHostError("FORWARD_FAILED", last || "adb forward collided 8 times");
  }
  /**
   * Must not fail open. Remove the forward; if that fails, kill OUR adb server (drops every forward) and confirm BOTH that
   * kill-server exited 0 AND that the port is no longer listening. Anything else poisons the host and keeps all handles.
   * `ambiguous` = we never saw adb's answer (timeout, ssh drop): first look at the port; no listener means nothing to undo.
   */
  async #rollbackForward(serial, port, cause, { ambiguous = false, except = null } = {}) {
    console.error(`[device-host] REFUSED forward on port ${port}: ${cause.message}`);
    let removed = false;
    try { removed = (await this.#adbRedacted(["-s", serial, "forward", "--remove", `tcp:${port}`], { timeoutMs: 15_000 })).code === 0; } catch { /* below */ }
    if (ambiguous) {
      // Settle, then re-check; a listener, a check that cannot tell, or a remove that did not succeed goes on to kill-server and then poison.
      await sleep(FORWARD_SETTLE_MS);
      let listening = true; // unknown counts as listening
      try { listening = (await this.#t.listeners(port, { timeoutMs: 10_000 })).length > 0; } catch { /* unknown */ }
      // Only a SUCCESSFUL remove plus an empty port ends the rollback usable; an empty snapshot after a failed/errored remove
      // proves nothing (the forward may land later, and any fixed delay can be outlasted), so go on to kill-server.
      if (removed && !listening) return true;
    } else if (removed) return true;
    console.error(`[device-host] forward --remove failed for port ${port}; killing our adb server to drop all its forwards`);
    // kill-server ends every stream's adb session underneath it: stop the stream leases (other than the caller's own, which
    // tears itself down when its start throws) first. A lease that stays stuck keeps its forwards pinned below.
    await this.#stopAllLeases(except);
    let safe = false;
    try {
      const k = await this.#adb(["kill-server"], { timeoutMs: 15_000 });
      if (k.code === 0 && (await this.#t.listeners(port, { timeoutMs: 10_000 })).length === 0) {
        safe = true;
        this.#running = false; this.#clearUnpinnedForwards(); // only now: the next call restarts and re-verifies the server
      }
    } catch { /* safe stays false */ }
    if (!safe) {
      this.#poisonOther = true; // handles are kept
      console.error(`[device-host] POISONED ${this.targetKey}: port ${port} may still be listening on a non-loopback address; all further calls refuse until the host is recreated`);
    }
    return safe;
  }
  /** Drop host forward records, except ports a live stream lease still pins (its own teardown must still confirm them). */
  #clearUnpinnedForwards() {
    for (const [id, set] of [...this.#forwards]) {
      const lease = this.#leases.get(id);
      if (!lease) { this.#forwards.delete(id); continue; }
      for (const p of [...set]) if (!lease.forwardPorts.has(p)) set.delete(p);
    }
  }
  async removeForward(id, localPort) {
    this.#guard();
    const set = this.#forwards.get(id);
    if (!Number.isInteger(localPort) || !set?.has(localPort)) throw new DeviceHostError("BAD_ARGS", "not a forward this host created for that device");
    if (this.#leases.get(id)?.forwardPorts.has(localPort)) throw new DeviceHostError("LEASE_OWNED", "that forward belongs to a stream lease; stop the lease instead");
    const serial = this.#serialOf(id);
    let r = null, removeErr = null;
    try { r = await this.#adbRedacted(["-s", serial, "forward", "--remove", `tcp:${localPort}`], {}); } // the same plain name adb stored
    catch (e) { removeErr = e; }
    // The exit code alone is not the truth: reconcile with OUR server's `forward --list`. A remove that "failed" because the
    // forward is already gone is a confirmed release; a remove that exited 0 while it is still listed is NOT. An unreadable
    // list leaves the remove's own answer (fail closed).
    const listed = await this.#forwardListed(serial, localPort);
    if (listed === false || (listed === null && r?.code === 0)) { set.delete(localPort); return { ok: true }; }
    if (removeErr && listed === null) throw removeErr; // stays tracked: retry works
    const why = listed ? `forward tcp:${localPort} is still listed by adb forward --list` : (r?.stderr.trim() || "adb forward --remove failed");
    throw new DeviceHostError("FORWARD_REMOVE_FAILED", why); // stays tracked: retry works
  }
  /** true = `tcp:<port>` is a local spec in our server's `forward --list`; false = it is not; null = the list could not be read. */
  async #forwardListed(serial, port) {
    try {
      const l = await this.#adbRedacted(["-s", serial, "forward", "--list"], { timeoutMs: 15_000 });
      return l.code === 0 ? listHasPort(l.stdout, port) : null;
    } catch { return null; }
  }

  bootEmulator(avdName, opts = {}) {
    try { this.#guard(); } catch (e) { return Promise.reject(e); } // always async
    const run = this.#state.chain.then(() => this.#boot(avdName, opts));
    this.#state.chain = run.catch(() => {});
    return run;
  }
  async #boot(avdName, { timeoutMs = DEFAULT_BOOT_TIMEOUT_MS, pollMs = 1000, gpu = "swiftshader_indirect", signal = null, cleanupTimeoutMs = undefined, cleanupExitBudgetMs = undefined, getCleanupDeadlineMs = null } = {}) {
    if (typeof avdName !== "string" || !AVD_RE.test(avdName)) throw new DeviceHostError("BAD_AVD", "unsafe AVD name");
    if (!["swiftshader_indirect", "host", "auto", "angle_indirect"].includes(gpu)) throw new DeviceHostError("BAD_ARGS", "unsupported gpu mode");
    const deadline = Date.now() + timeoutMs;
    const left = () => deadline - Date.now();
    const slice = (cap = 10_000) => Math.max(1, Math.min(cap, left()));
    const timeout = () => new DeviceHostError("BOOT_TIMEOUT", `emulator ${avdName} did not finish booting within ${timeoutMs}ms`);
    const abortErr = () => new DeviceHostError("ABORTED", `emulator ${avdName} boot aborted`);
    const checkAbort = () => { if (signal?.aborted) throw abortErr(); };
    let port = null, child = null, id = null, registered = false, spawnedAt = 0;
    const serialFor = () => `emulator-${port}`;
    try {
      // Everything, SDK probe and first listing included, runs under the boot deadline.
      checkAbort();
      if (left() <= 0) throw timeout();
      const { emulator } = await this.#t.sdkPaths({ timeoutMs: slice(20_000) });
      checkAbort();
      if (!emulator) throw new DeviceHostError("SDK_NOT_INSTALLED", "Android SDK emulator is not installed");
      this.#fence();
      await this.#ensureServer((await this.#t.sdkPaths({ timeoutMs: slice(20_000) })).adb, slice()); // start-server + bind probe, under the deadline
      checkAbort();
      await this.listDevices({ timeoutMs: slice(), signal }); // refreshes the serial map
      checkAbort();
      const taken = new Set([...this.#bySerial.keys()].map((x) => Number(/^emulator-(\d+)$/.exec(x)?.[1])).filter(Boolean));
      for (let p = EMU_PORT_MIN; p <= EMU_PORT_MAX && port === null; p += 2) {
        if (!this.#state.ports.has(p) && !taken.has(p) && (await this.#t.portFree(p))) port = p;
      }
      checkAbort();
      if (port === null) throw new DeviceHostError("NO_FREE_PORT", "no free emulator console port");
      this.#state.ports.add(port);
      if (left() <= 0) throw timeout(); // re-check after the (possibly slow) port probe, before spawning anything
      checkAbort();
      // Fixed -port makes the serial deterministic; -no-snapshot-save avoids shared-snapshot writes.
      spawnedAt = Date.now();
      child = this.#t.spawn(emulator, ["-avd", avdName, "-port", String(port), "-no-window", "-no-audio", "-no-boot-anim", "-no-snapshot-save", "-gpu", gpu]);
      while (true) {
        checkAbort();
        if (left() <= 0) throw timeout();
        if (!alive(child)) throw new DeviceHostError("EMULATOR_EXITED", `emulator exited (${child.exitCode ?? child.signalCode}) before boot`);
        try {
          if (!id) {
            const fresh = (await this.listDevices({ timeoutMs: slice(), signal })).find((d) => this.#byId.get(d.id) === serialFor() && d.state === "device");
            if (fresh && alive(child)) { id = fresh.id; registered = true; this.#children.set(id, child); }
          }
          checkAbort();
          if (id) {
            const r = await this.#adb(["-s", serialFor(), "shell", "getprop", "sys.boot_completed"], { timeoutMs: slice(), signal });
            checkAbort();
            if (left() <= 0) throw timeout(); // a result that lands after the deadline is a timeout
            if (r.code === 0 && r.stdout.trim() === "1") return { id };
          }
        } catch (e) {
          if (e?.code === "ABORTED" || signal?.aborted) throw abortErr();
          if (e?.code !== "ETIMEDOUT" || left() <= 0) throw e; // a poll cut by its own 10s cap just retries; the deadline is checked above
        }
        await sleepAbortable(Math.max(0, Math.min(pollMs, left())), signal);
      }
    } catch (e) {
      // Cleanup may run past the deadline by at most its own bounded steps (or under the caller's shared shutdown deadline if supplied).
      const extDeadline = typeof getCleanupDeadlineMs === "function" ? getCleanupDeadlineMs() : null;
      const cleanupDeadline = Number.isFinite(extDeadline) ? extDeadline : null;
      const stopTimeout = cleanupDeadline !== null
        ? Math.max(1, Math.min(5_000, cleanupDeadline - Date.now()))
        : Math.max(1, Math.min(5_000, Number.isFinite(cleanupTimeoutMs) && cleanupTimeoutMs > 0 ? Math.floor(cleanupTimeoutMs) : 5_000));
      const stopBudget = cleanupDeadline !== null
        ? Math.max(1, Math.min(this.#emuExitBudget, cleanupDeadline - Date.now()))
        : Math.max(1, Math.min(this.#emuExitBudget, Number.isFinite(cleanupExitBudgetMs) && cleanupExitBudgetMs > 0 ? Math.floor(cleanupExitBudgetMs) : this.#emuExitBudget));
      const cleanupLeft = (cap) => (cleanupDeadline !== null ? Math.max(0, Math.min(cap, cleanupDeadline - Date.now())) : cap);
      let keepOwnership = false;
      let killChild = Boolean(child);
      if (child) {
        const stillOurs = alive(child);
        // Local: killing our own child process is the stop. Over ssh the local child is only the ssh client, so ownership starts at spawn:
        // - If registered while our child was alive, send `emu kill` and confirm exit.
        // - If unregistered (ANY ending: abort, BOOT_TIMEOUT, ssh client exit, or other error), NEVER send `emu kill`; mint a retryable
        //   unconfirmed launch handle, keep the console port reserved, and poison the host until exit evidence clears it.
        if (this.#t.remote && registered) {
          let stop;
          if (stillOurs) {
            stop = await this.#remoteStop(serialFor(), stopTimeout, stopBudget, cleanupDeadline);
          } else if (cleanupDeadline !== null && Date.now() >= cleanupDeadline) {
            stop = { ok: false, cause: "cleanup deadline reached after ssh client exited" };
          } else {
            const sdkAdb = (await this.#t.sdkPaths({ timeoutMs: Math.max(1, cleanupLeft(stopTimeout)) }).catch(() => ({}))).adb;
            stop = (await this.#emuGone(sdkAdb, serialFor(), cleanupLeft(stopBudget)))
              ? { ok: true }
              : { ok: false, cause: "the ssh client exited and the emulator's console port is still present (or cannot be checked) on the device host" };
          }
          if (!stop.ok) {
            keepOwnership = true;
            killChild = false;
            this.#unconfirmedEmus.add(id);
            console.error(`[device-host] POISONED ${this.targetKey}: boot failed and the remote emulator stop is unconfirmed (${stop.cause}); stop it on the device host, then call verifyRecovery()`);
            if (e && typeof e === "object") { e.ownedEmulatorId = id; e.unconfirmed = true; } // stopEmulator(id) can retry
          }
        } else if (this.#t.remote && !registered) {
          const launchId = `dev_${randomBytes(9).toString("base64url")}`;
          this.#unconfirmedLaunches.set(launchId, { port, serial: serialFor(), spawnedAt });
          keepOwnership = true;
          console.error(`[device-host] POISONED ${this.targetKey}: boot ended (${e?.code ?? "ERROR"}) over ssh before emulator registered (${launchId}); killing the ssh client does not prove the remote emulator is gone, verify on the device host then retry stopEmulator or call verifyRecovery()`);
          if (e && typeof e === "object") { e.ownedEmulatorId = launchId; e.unconfirmed = true; e.unregistered = true; }
        }
        if (killChild) killTree(child.pid, { sync: true }); // only OUR child handle
      }
      if (!keepOwnership) {
        if (id) this.#children.delete(id);
        if (port !== null) this.#state.ports.delete(port);
      }
      if (e instanceof DeviceHostError && e.code === "ETIMEDOUT") {
        const t = timeout();
        if (e.ownedEmulatorId) t.ownedEmulatorId = e.ownedEmulatorId;
        if (e.unconfirmed) t.unconfirmed = true;
        if (e.unregistered) t.unregistered = true;
        throw t;
      } // any inner timeout is a boot timeout (keeps the owned id)
      throw e;
    }
  }
  async stopEmulator(id, { timeoutMs = undefined, exitBudgetMs = undefined, deadlineMs = null } = {}) {
    // No poison guard: cleaning up an emulator (or checking an unregistered launch) WE started must stay reachable after the host is poisoned.
    const hasExplicitBudget = deadlineMs !== null || exitBudgetMs !== undefined || timeoutMs !== undefined;
    const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(15_000, Math.floor(timeoutMs)) : 15_000;
    const safeExitBudget = Number.isFinite(exitBudgetMs) && exitBudgetMs > 0 ? Math.min(this.#emuExitBudget, Math.floor(exitBudgetMs)) : this.#emuExitBudget;
    const leftDeadline = (cap) => (deadlineMs !== null && Number.isFinite(deadlineMs) ? Math.max(0, Math.min(cap, deadlineMs - Date.now())) : cap);
    if (this.#unconfirmedLaunches.has(id)) {
      const launch = this.#unconfirmedLaunches.get(id);
      const settleAt = launch.spawnedAt + this.#unregisteredSettleMs;
      let budgetDeadline;
      if (hasExplicitBudget) {
        budgetDeadline = deadlineMs !== null && Number.isFinite(deadlineMs)
          ? Math.min(deadlineMs, Date.now() + safeExitBudget)
          : Date.now() + safeExitBudget;
        if (settleAt > budgetDeadline) {
          throw new DeviceHostError("EMU_STOP_FAILED", "the practice phone launch may still be starting on the device host; close it there if it opened, wait a moment, and retry");
        }
        if (Date.now() < settleAt) await sleep(settleAt - Date.now());
      } else {
        // Default user Stop: wait out the remaining settle window since spawn, then give #emuGone its exit budget,
        // so the first Stop after a failed ssh start succeeds when the phone really is gone.
        if (Date.now() < settleAt) await sleep(settleAt - Date.now());
        budgetDeadline = Date.now() + safeExitBudget;
      }
      let adb;
      try {
        adb = (await this.#t.sdkPaths({ timeoutMs: Math.max(1, Math.min(safeTimeout, budgetDeadline - Date.now())) })).adb;
      } catch (e) {
        throw new DeviceHostError("EMU_STOP_FAILED", `cannot check unconfirmed launch on the device host (${e?.code ?? "ERROR"}): close it there and retry`);
      }
      if (!(await this.#emuGone(adb, launch.serial, budgetDeadline - Date.now()))) {
        throw new DeviceHostError("EMU_STOP_FAILED", "the unconfirmed practice phone launch cannot be confirmed gone on the device host; close it there and retry");
      }
      this.#unconfirmedLaunches.delete(id);
      this.#state.ports.delete(launch.port);
      return;
    }
    const serial = this.#serialOf(id);
    if (!serial.startsWith("emulator-")) throw new DeviceHostError("NOT_EMULATOR", "device is not an emulator");
    const child = this.#children.get(id);
    if (!child) throw new DeviceHostError("NOT_OURS", "this host did not boot that emulator");
    const port = Number(serial.slice("emulator-".length));
    if (!alive(child)) {
      // Our child is gone: the port may now belong to someone else's emulator. Drop the record and send nothing.
      // Remote + a failed boot left it unconfirmed: dropping the record releases the port, so only once the device host shows it gone.
      if (this.#t.remote && this.#unconfirmedEmus.has(id)) {
        const sdkTimeout = Math.max(1, leftDeadline(safeTimeout));
        const goneBudget = leftDeadline(safeExitBudget);
        if (goneBudget <= 0) throw new DeviceHostError("EMU_STOP_FAILED", "no time left to confirm the emulator exited on the device host; ownership kept");
        const adb = (await this.#t.sdkPaths({ timeoutMs: sdkTimeout })).adb;
        if (!(await this.#emuGone(adb, serial, goneBudget))) throw new DeviceHostError("EMU_STOP_FAILED", "the emulator's console port is still present on the device host; ownership kept, stop it there and retry");
        this.#unconfirmedEmus.delete(id);
      }
      this.#children.delete(id); this.#state.ports.delete(port);
      return;
    }
    if (this.#t.remote) {
      // Residual race (documented in DEVICE_HOST.md): between the liveness check above and this call the remote emulator could
      // have exited and another emulator could have taken the port; the window is a few ms and only the owner's own emulators
      // run on that box. A failed console kill is NOT success: the ownership record and our ssh client are kept (killing the
      // ssh client would not stop the remote emulator and would orphan it) and the error is surfaced; a retry can still work.
      const stop = await this.#remoteStop(serial, safeTimeout, safeExitBudget, deadlineMs);
      if (!stop.ok) throw new DeviceHostError("EMU_STOP_FAILED", `remote emulator stop not confirmed (${stop.cause}); ownership kept, retry stopEmulator or stop it on the device host`);
    }
    if (alive(child)) killTree(child.pid, { sync: true });
    this.#children.delete(id); this.#unconfirmedEmus.delete(id);
    this.#state.ports.delete(Number(serial.slice("emulator-".length)));
  }

  /** -> {ok:true, stageCleanup:'ok'|'failed'}; throws INSTALL_FAILED (with .stageCleanup) or ABORTED. */
  async install(id, apkPath, { signal = null } = {}) {
    this.#guard();
    const serial = this.#serialOf(id);
    if (typeof apkPath !== "string" || !/\.apk$/i.test(apkPath)) throw new DeviceHostError("BAD_ARGS", "install needs a .apk path");
    if (signal?.aborted) throw new DeviceHostError("ABORTED", "install aborted");
    return this.#transfer(apkPath, (p) => this.#adbRedacted(["-s", serial, "install", "-r", p], { timeoutMs: 300_000, signal }), "INSTALL_FAILED", { signal });
  }
  async pushFile(id, localPath, remotePath) {
    this.#guard();
    const serial = this.#serialOf(id);
    if (typeof remotePath !== "string" || !remotePath.startsWith("/") || /[\0\r\n]/.test(remotePath)) throw new DeviceHostError("BAD_ARGS", "remotePath must be an absolute device path");
    return this.#transfer(localPath, (p) => this.#adbRedacted(["-s", serial, "push", p, remotePath], { timeoutMs: 300_000 }), "PUSH_FAILED");
  }
  async #transfer(localPath, fn, failCode, { signal = null } = {}) {
    const onCleanup = (c) => { if (c !== "ok") console.warn(`[device-host] staged file cleanup failed on ${this.targetKey}`); };
    const { value, cleanup } = signal
      ? await this.#t.stage(localPath, fn, onCleanup, { signal })
      : await this.#t.stage(localPath, fn, onCleanup);
    if (value.code !== 0) { const e = new DeviceHostError(failCode, value.stderr.trim() || value.stdout.trim()); e.stageCleanup = cleanup; throw e; }
    return { ok: true, stageCleanup: cleanup };
  }
  // ---- stream lease (idea-2868 L1) ----------------------------------------------------------------------------------
  /**
   * The ONE owner of a device's scrcpy stream: its server child, its forwards and its sockets (docs/PLAN_PHONE_STREAM_LEASE_1224.md).
   * Synchronous: fences, refuses LEASE_BUSY while this device already has a lease, resolves the serial (UNKNOWN_DEVICE before
   * any pin), validates the options, then pins the device in `starting`. Returns the caller's handle:
   * { deviceId, state, held, start() -> {video, control}, stop() }. While a lease exists listDevices() never reaps the device.
   */
  acquireStreamLease(id, opts = {}) {
    this.#fence();
    if (this.#leases.has(id)) throw new DeviceHostError("LEASE_BUSY", "that device already has a stream lease");
    const serial = this.#serialOf(id);
    const lease = new StreamLease(id, serial, validateLeaseOpts(opts));
    this.#leases.set(id, lease);
    return Object.freeze({
      deviceId: id,
      get state() { return lease.state; },
      get held() { return lease.held; },
      start: () => { lease.startP ??= this.#leaseStart(lease); return lease.startP; },
      stop: () => this.#stopLease(lease),
    });
  }
  /** none | starting | active | stopping | stuck (a closed lease is deleted, so it reads `none`). */
  leaseState(id) { return this.#leases.get(id)?.state ?? "none"; }
  /**
   * /reset: from `stuck` start ONE fresh stop pass (concurrent callers share it); while `stopping` join the in-flight pass.
   * Any other state rejects LEASE_NOT_STUCK with `.state`. Resolves {state:"closed"} or rejects TEARDOWN_FAILED.
   */
  retryLeaseStop(id) {
    const lease = this.#leases.get(id);
    const state = lease?.state ?? "none";
    if (state !== "stuck" && state !== "stopping") {
      const e = new DeviceHostError("LEASE_NOT_STUCK", `no stuck stream teardown for that device (state ${state})`);
      e.state = state;
      return Promise.reject(e);
    }
    return this.#stopLease(lease);
  }
  /**
   * Single-flight stop: join an in-flight pass; otherwise (starting, active, or stuck) start ONE new pass and store it in
   * `stopP` until it settles. A settled (rejected) pass is never replayed: the next call from `stuck` runs a fresh one.
   */
  #stopLease(lease, deadlineMs = null) {
    if (lease.stopP) return lease.stopP;
    if (lease.state === "closed") return Promise.resolve({ state: "closed" });
    const p = this.#stopPass(lease, deadlineMs).finally(() => { if (lease.stopP === p) lease.stopP = null; });
    lease.stopP = p;
    p.catch(() => {}); // internal callers do not always await it; callers that do still see the rejection
    return p;
  }
  /** Stop every lease (except `except`), one pass each; resolves the ids of the leases left stuck. Never throws. */
  async #stopAllLeases(except = null, deadlineMs = null) {
    const ls = [...this.#leases.values()].filter((l) => l !== except);
    if (!ls.length) return [];
    const work = Promise.allSettled(ls.map((l) => this.#stopLease(l, deadlineMs)));
    if (deadlineMs !== null) {
      const left = deadlineMs - Date.now();
      if (left > 0) {
        let timer;
        await Promise.race([work, new Promise((r) => { timer = setTimeout(r, left); })]);
        clearTimeout(timer);
      }
    } else {
      await work;
    }
    return ls.filter((l) => l.state !== "closed").map((l) => l.deviceId);
  }
  #kill(child) { if (this.#t.kill) this.#t.kill(child); else killTree(child.pid, { sync: true }); }
  /** Teardown adb: direct on our port with the lease's own serial, bypassing #guard()/#stopping (a stop must work while shutting down or poisoned). */
  async #rawAdb(args, timeoutMs = 15_000) {
    assertAdbArgs(args);
    const { adb } = await this.#t.sdkPaths({ timeoutMs });
    // L1 review L2: after verifyRecovery() (or a rollback) stopped our server, a plain adb client would auto-start an
    // UNVERIFIED daemon. Outside a shutdown/recovery (which own the server and must not wait on its queue), restart it
    // through #ensureServer, whose loopback verify must pass first; a poisoned host refuses here, so the lease stays stuck.
    if (!this.#running && this.#stopping === 0) await this.#ensureServer(adb, timeoutMs);
    return this.#t.run(adb, ["-P", String(this.#serverPort), ...args], { timeoutMs });
  }
  #pinPort(lease, port) {
    lease.forwardPorts.add(port);
    if (!this.#forwards.has(lease.deviceId)) this.#forwards.set(lease.deviceId, new Set());
    this.#forwards.get(lease.deviceId).add(port);
  }
  #unpinPort(lease, port) { lease.forwardPorts.delete(port); this.#forwards.get(lease.deviceId)?.delete(port); }
  /** Remove one lease forward by lease.serial and reconcile with `forward --list`. True = confirmed gone (and unpinned). */
  #leaseRemovePort(lease, port, deadlineMs = null) {
    const run = (async () => {
      const left = () => (deadlineMs !== null ? Math.max(0, Math.min(15_000, deadlineMs - Date.now())) : 15_000);
      if (deadlineMs !== null && Date.now() >= deadlineMs) return false;
      let r = null;
      try { r = await this.#rawAdb(["-s", lease.serial, "forward", "--remove", `tcp:${port}`], left()); } catch { /* reconciled below */ }
      if (deadlineMs !== null && Date.now() >= deadlineMs) return false;
      let listed = null;
      try { const l = await this.#rawAdb(["-s", lease.serial, "forward", "--list"], left()); if (l.code === 0) listed = listHasPort(l.stdout, port); } catch { /* unknown */ }
      const gone = listed === false || (listed === null && r?.code === 0);
      if (gone) this.#unpinPort(lease, port);
      return gone;
    })();
    lease.inflight.add(run);
    run.finally(() => lease.inflight.delete(run)).catch(() => {});
    return run;
  }
  /** Fence for stream start: host fence (poison / shutdown pending) plus this lease still `starting`. */
  #leaseFence(lease) {
    this.#fence();
    if (lease.state !== "starting") throw new DeviceHostError("LEASE_STOPPED", "stream lease was stopped while starting");
  }
  /** Fenced spawn of the device-side scrcpy server; the child is owned by the lease and settles on `exit` OR `error`. */
  #spawnScrcpyServer(lease, adb, scid) {
    const args = scrcpyServerArgs(lease.serial, scid, lease.opts.version, lease.opts.kv);
    this.#leaseFence(lease); // (i) right before spawn
    const child = this.#t.spawn(adb, ["-P", String(this.#serverPort), ...args]);
    lease.scrcpyChild = child;
    lease.childGone = new Promise((res) => {
      const settle = () => { lease.childSettled = true; res(); };
      if (!alive(child)) return settle();
      child.once("exit", settle);
      child.once("error", settle); // a child that never started has no exit code but is gone (L1: no 5 s stall)
    });
  }
  /** Fenced `adb forward --no-rebind` for the lease; the port is pinned the moment adb may have created it. */
  async #leaseForward(lease, spec) {
    const fence = () => this.#leaseFence(lease);
    let last = "";
    for (let attempt = 0; attempt < 8; attempt++) {
      await this.#assertLoopbackListener(this.#serverPort, "adb server"); fence(); // (d)
      const { adb } = await this.#t.sdkPaths({}); fence();
      await this.#ensureServer(adb, DEFAULT_ADB_TIMEOUT_MS); fence();
      const port = FORWARD_PORT_MIN + randomInt(FORWARD_PORT_MAX - FORWARD_PORT_MIN);
      const args = ["-s", lease.serial, "forward", "--no-rebind", `tcp:${port}`, spec];
      assertAdbArgs(args);
      fence(); // (ii) right before forward
      // Pinned in the FIRST reaction to the exec, so a stop pass awaiting `inflight` always sees the port.
      const exec = this.#t.run(adb, ["-P", String(this.#serverPort), ...args], { timeoutMs: this.#fwdTimeout })
        .then((r) => { if (r.code === 0) this.#pinPort(lease, port); return r; }, (e) => { this.#pinPort(lease, port); throw e; });
      lease.inflight.add(exec);
      exec.finally(() => lease.inflight.delete(exec)).catch(() => {});
      let r;
      try { r = await exec; }
      catch (e) {
        // Timeout / transport loss: the forward may exist. Same rollback as forward(), never stopping this lease from inside its own start.
        if (await this.#rollbackForward(lease.serial, port, e, { ambiguous: true, except: lease })) this.#unpinPort(lease, port);
        throw e;
      }
      fence(); // (e)
      if (r.code !== 0) {
        last = this.#redact(r.stderr).trim();
        if (/already in use|cannot rebind existing socket|EADDRINUSE/i.test(last)) continue;
        throw new DeviceHostError("FORWARD_FAILED", last || "adb forward failed");
      }
      try { await this.#assertLoopbackListener(port, "forward listener"); }
      catch (e) {
        if (await this.#rollbackForward(lease.serial, port, e, { except: lease })) this.#unpinPort(lease, port);
        throw e;
      }
      fence(); // (f)
      return port;
    }
    throw new DeviceHostError("FORWARD_FAILED", last || "adb forward collided 8 times");
  }
  /** Fenced connect to the lease's own verified-loopback forward: local TCP 127.0.0.1 or an `ssh -W` stdio bridge. */
  #openForwardStream(lease, port) {
    this.#leaseFence(lease); // (iii) right before connect
    if (!lease.forwardPorts.has(port)) throw new DeviceHostError("BAD_ARGS", "not a forward this lease created");
    const s = this.#t.connect(port);
    s.on("error", () => {});
    lease.streams.add(s);
    return s;
  }
  /**
   * push -> spawn -> verified forward -> connect video (dummy byte) + control (device meta readable) -> R2 forward drop.
   * #leaseFence() at entry, after every await and right before every side effect. Any failure or trip stops the lease
   * (kills the child, removes forwards by lease.serial) before rethrowing.
   */
  async #leaseStart(lease) {
    const o = lease.opts;
    const fence = () => this.#leaseFence(lease);
    try {
      fence();
      if (!o.skipPush) {
        await this.#transfer(o.serverPath, (p) => this.#adbRedacted(["-s", lease.serial, "push", p, SCRCPY_DEVICE_JAR], { timeoutMs: 300_000 }), "PUSH_FAILED");
        fence(); // (a)
      }
      const { adb } = await this.#t.sdkPaths({}); fence(); // (b)
      await this.#ensureServer(adb, DEFAULT_ADB_TIMEOUT_MS); fence(); // (c)
      await this.#assertLoopbackListener(this.#serverPort, "adb server"); fence(); // (d)
      const scid = randomInt(0, 0x7fffffff).toString(16).padStart(8, "0");
      this.#spawnScrcpyServer(lease, adb, scid);
      const port = await this.#leaseForward(lease, `localabstract:scrcpy_${scid}`);
      const deadline = Date.now() + o.connectTimeoutMs;
      const left = () => Math.min(o.attemptTimeoutMs, Math.max(1, deadline - Date.now()));
      // adb accepts our TCP connection before the device socket exists, then drops it: the dummy byte proves we reached the server.
      let video = null;
      while (!video) {
        fence();
        if (Date.now() > deadline) throw new DeviceHostError("CONNECT_TIMEOUT", "scrcpy server did not answer in time");
        const s = this.#openForwardStream(lease, port);
        const b = await readFirstByte(s, left());
        fence(); // (g)
        if (b === 0) video = s;
        else { s.destroy(); lease.streams.delete(s); await sleep(o.retryMs); fence(); }
      }
      const control = this.#openForwardStream(lease, port);
      // scrcpy writes the device meta on video only after it accepted the control socket.
      const ready = await waitReadable(video, Math.max(1, deadline - Date.now()));
      fence(); // (h)
      if (!ready) throw new DeviceHostError("CONNECT_TIMEOUT", "scrcpy server did not accept the control socket in time");
      if (control.destroyed || control.readableEnded) throw new DeviceHostError("CONTROL_CLOSED", "control socket closed while connecting");
      // R2: both connections are established; drop the host listener. A failed drop keeps the port for stop().
      if (!(await this.#leaseRemovePort(lease, port))) console.warn(`[device-host] forward drop after connect not confirmed on ${this.targetKey}; retried on stop`);
      fence(); // (i)
      lease.state = "active";
      return { video, control };
    } catch (e) {
      if (e instanceof DeviceHostError) e.message = this.#redact(e.message);
      let stopErr = null;
      if (lease.state === "starting") await this.#stopLease(lease).catch((x) => { stopErr = x; });
      else if (lease.stopP) await lease.stopP.catch((x) => { stopErr = x; });
      // L1 review M1: never swallow a failed teardown. A caller that only retries start() must learn the device is stuck
      // (and needs /reset), so a stuck stop surfaces as TEARDOWN_FAILED carrying the start error as `cause`.
      if (lease.state === "stuck" || stopErr?.code === "TEARDOWN_FAILED") {
        const t = new DeviceHostError("TEARDOWN_FAILED", `stream start failed (${e?.code ?? "error"}) and its teardown for ${lease.deviceId} was not confirmed: ${lease.held.join(", ") || "in-flight adb"} still held; POST /reset retries`);
        t.deviceId = lease.deviceId; t.held = lease.held; t.leaseState = lease.state; t.startCode = e?.code; t.cause = e;
        throw t;
      }
      throw e;
    }
  }
  /**
   * One stop pass: destroy sockets, wait for in-flight forward execs, then up to 1 + 3 tries ([250, 1000, 3000] ms apart): kill
   * the child if still alive and wait <= scrcpyStopTimeoutMs for it to settle (exit OR error), remove every pinned forward by
   * lease.serial with a `forward --list` reconcile. All clear -> `closed` (deleted from #leases); else `stuck` + TEARDOWN_FAILED.
   */
  async #stopPass(lease, deadlineMs = null) {
    lease.state = "stopping";
    for (const s of lease.streams) { try { s.destroy(); } catch { /* already gone */ } }
    lease.streams.clear();
    for (const wait of [0, ...this.#leaseRetryMs]) {
      if (deadlineMs !== null && Date.now() >= deadlineMs) break;
      if (wait) {
        if (deadlineMs !== null && Date.now() + wait >= deadlineMs) break;
        await sleep(wait);
      }
      if (lease.inflight.size) {
        const inf = Promise.allSettled([...lease.inflight]);
        if (deadlineMs !== null) {
          const left = deadlineMs - Date.now();
          if (left <= 0) break;
          let infTimer;
          await Promise.race([inf, new Promise((r) => { infTimer = setTimeout(r, left); })]);
          clearTimeout(infTimer);
        } else {
          await inf;
        }
      }
      const child = lease.scrcpyChild;
      if (child && !lease.childSettled) {
        if (alive(child)) this.#kill(child); // (iv) liveness re-checked right after the last await
        const waitMs = deadlineMs !== null ? Math.max(0, Math.min(this.#scrcpyStopTimeoutMs, deadlineMs - Date.now())) : this.#scrcpyStopTimeoutMs;
        if (waitMs > 0) {
          let timer;
          await Promise.race([lease.childGone, new Promise((r) => { timer = setTimeout(r, waitMs); })]);
          clearTimeout(timer);
        }
      }
      for (const port of [...lease.forwardPorts]) await this.#leaseRemovePort(lease, port, deadlineMs);
      if (lease.inflight.size) continue; // a late exec may still pin a port: check again
      if ((!child || lease.childSettled) && lease.forwardPorts.size === 0) {
        lease.state = "closed";
        if (this.#leases.get(lease.deviceId) === lease) this.#leases.delete(lease.deviceId);
        return { state: "closed" };
      }
    }
    lease.state = "stuck";
    const e = new DeviceHostError("TEARDOWN_FAILED", `stream teardown for ${lease.deviceId} not confirmed: ${lease.held.join(", ") || "in-flight adb"} still held; POST /reset retries`);
    e.deviceId = lease.deviceId; e.held = lease.held;
    console.error(`[device-host] ${e.message}`);
    throw e;
  }
}

/**
 * ssh argv for the stdio bridge to a remote loopback port. Our hardening options come FIRST (ssh keeps the first value),
 * ClearAllForwardings drops any -L/-R/-D from the user's ssh config or caller sshArgs, and -W only ever names 127.0.0.1.
 */
export function buildStdioForwardArgs(alias, port, sshArgs = []) {
  if (typeof alias !== "string" || !ALIAS_RE.test(alias)) throw new DeviceHostError("BAD_ALIAS", "unsafe ssh alias");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new DeviceHostError("BAD_ARGS", "bad port");
  return ["-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "ForwardX11=no", "-o", "ExitOnForwardFailure=yes",
    ...sshArgs, "-W", `127.0.0.1:${port}`, "--", alias];
}

/** A Duplex over a child's stdin/stdout (the ssh -W bridge). Destroying it kills the child's process tree; the child exiting ends it. */
class ChildDuplex extends Duplex {
  #child;
  constructor(child) {
    super();
    this.#child = child;
    child.stdin.on("error", () => {});
    child.stdout.on("data", (c) => { if (!this.push(c)) child.stdout.pause(); });
    child.stdout.on("end", () => this.push(null));
    child.on("error", (e) => this.destroy(new DeviceHostError("ESPAWN", `stream bridge failed: ${e.message}`)));
    child.on("exit", () => setImmediate(() => { if (!this.destroyed) { this.push(null); this.destroy(); } }));
  }
  _read() { this.#child.stdout.resume(); }
  _write(chunk, _enc, cb) { if (this.#child.stdin.destroyed) return cb(new Error("bridge closed")); this.#child.stdin.write(chunk, cb); }
  _final(cb) { this.#child.stdin.end(); cb(); }
  _destroy(err, cb) { if (alive(this.#child)) killTree(this.#child.pid, { sync: true }); cb(err); }
}

/**
 * Test seam (like resetDeviceHostRegistry): a host over a caller-supplied transport, never registered in createDeviceHost's
 * registry. Transport shape: { remote, run, listeners, spawn, connect, kill?, portFree, stage, sdkPaths, startServer?, adbProcesses? }.
 * Every adb argv still goes through assertAdbArgs; the transport only replaces how processes run.
 */
export function createHostWithTransport(transport, { targetKey = "test", serverPort = DEFAULT_ADB_SERVER_PORT, home = undefined, ...opts } = {}) {
  return new BaseHost(targetKey, transport, serverPort, { ...opts, home });
}

function localTransport(config, serverPort) {
  const home = config.home ?? homedir();
  const sdkRootOf = () => { const env = config.env ?? process.env; return config.sdkRoot ?? env.VS_DEVICE_SDK_ROOT ?? env.ANDROID_SDK_ROOT ?? env.ANDROID_HOME ?? resolveDefaultAndroidSdkRoot(env, home); };
  // The VS-managed layout gets the shared AVD env (same as the installer and probe); other SDKs keep their own AVD location.
  const envOf = () => scrubbedDeviceEnv(config.env ?? process.env, { ANDROID_ADB_SERVER_PORT: String(serverPort), ...(isVsLayout(sdkRootOf(), home) ? vsAvdEnv(home) : {}) });
  return {
    remote: false,
    async listeners(port, { timeoutMs = 15_000 } = {}) {
      if (process.platform === "linux") {
        // Little-endian hex decoding below; refuse rather than mis-decode on a big-endian host.
        if ((config.endianness ?? endianness()) !== "LE") throw new DeviceHostError("UNSUPPORTED_ENDIANNESS", "listener verification decodes /proc/net/tcp as little-endian; refusing on this host");
        const dir = config.procNetDir ?? "/proc/net";
        const read = (f, optional) => {
          try { return readFileSync(join(dir, f), "utf8"); } catch (e) {
            if (optional && e?.code === "ENOENT") return ""; // no IPv6 stack at all => no v6 listeners
            throw new DeviceHostError("VERIFY_FAILED", `cannot read ${dir}/${f}: ${e?.code ?? e?.message}; refusing (fail closed)`);
          }
        };
        return [...parseProcNetListeners(read("tcp", false), port, false), ...parseProcNetListeners(read("tcp6", true), port, true)];
      }
      if (process.platform === "win32") {
        const r = await runArgv("powershell", ["-NoProfile", "-NonInteractive", "-Command", listenerScript(port)], { timeoutMs, env: envOf() });
        if (r.code !== 0) throw new DeviceHostError("VERIFY_FAILED", `listener query failed: ${r.stderr.trim().slice(0, 160)}`);
        return r.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
      }
      throw new DeviceHostError("VERIFY_UNAVAILABLE", `cannot verify adb listener binds on ${process.platform}; refusing`);
    },
    run: async (file, args, opts) => lostCheck(await runArgv(file, args, { ...opts, env: envOf() }), false, file),
    spawn: (file, args) => spawnArgv(file, args, { env: envOf() }),
    connect: (port) => net.connect({ host: "127.0.0.1", port }), // the forward is verified loopback; never a hostname lookup
    portFree: (p) => {
      // The console port and the adb port (p+1) must both be bindable on loopback.
      const probe = (port) => new Promise((res) => { const sv = net.createServer(); sv.once("error", () => res(false)); sv.listen(port, "127.0.0.1", () => sv.close(() => res(true))); });
      return Promise.all([probe(p), probe(p + 1)]).then(([a, b]) => a && b);
    },
    async stage(localPath, fn) {
      if (typeof localPath !== "string" || !isAbsolute(localPath) || !existsSync(localPath)) throw new DeviceHostError("BAD_ARGS", "localPath must be an existing absolute file");
      return { value: await fn(localPath), cleanup: "ok" }; // nothing is staged locally
    },
    async sdkPaths() {
      const env = config.env ?? process.env;
      const sdkRoot = sdkRootOf();
      const exe = process.platform === "win32" ? ".exe" : "";
      const adb = join(sdkRoot, "platform-tools", `adb${exe}`);
      const emulator = join(sdkRoot, "emulator", `emulator${exe}`);
      const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };
      if (!isFile(adb)) throw new DeviceHostError("SDK_NOT_INSTALLED", `Android SDK not installed: no adb at ${adb}. Set VS_DEVICE_SDK_ROOT / ANDROID_SDK_ROOT or run the SDK installer (P1b).`);
      return { adb, emulator: isFile(emulator) ? emulator : null, sdkRoot };
    },
  };
}

// M6: the ssh staging root is OWNER-configured and trusted (VS_DEVICE_REMOTE_STAGE), never agent- or user-supplied: an
// absolute Windows path, letters/digits . _ - only, no `..`. Each upload gets a random subdir, removed afterwards (L1).
// A junction/symlink planted at the root by someone with write access to that machine is out of scope (owner-trusted).
const STAGE_RE = /^[A-Za-z]:\\(?:[A-Za-z0-9._-]+\\)*[A-Za-z0-9._-]+$/;

function sshTransport(alias, config, stageRoot, serverPort) {
  const envOf = () => scrubbedDeviceEnv(config.env ?? process.env);
  // Our options come FIRST: ssh takes the first value for an option, so caller sshArgs cannot turn forwarding back on.
  const sshArgv = (file, args) => ["-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes", ...(config.sshArgs ?? []), "--", alias, buildRemoteCommand(file, args, { adbServerPort: serverPort })];
  const run = async (file, args, opts) => lostCheck(await runArgv(config.sshBin ?? "ssh", sshArgv(file, args), { ...opts, env: envOf() }), true, alias);
  let sdkChecked = false;
  return {
    remote: true,
    run,
    async listeners(port, { timeoutMs = 20_000 } = {}) {
      const r = await runArgv(config.sshBin ?? "ssh", ["-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes", ...(config.sshArgs ?? []), "--", alias, buildListenerCommand(port)], { timeoutMs, env: envOf() });
      if (r.code !== 0) throw new DeviceHostError("VERIFY_FAILED", `cannot list listeners on ${alias}: ${r.stderr.trim().slice(0, 160)}`);
      return r.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    },
    async startServer(adb, port, { timeoutMs }) {
      const r = lostCheck(await runArgv(config.sshBin ?? "ssh", ["-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes", ...(config.sshArgs ?? []), "--", alias, buildDetachedStartCommand(adb, port)], { timeoutMs, env: envOf() }), true, alias);
      if (r.code !== 0) throw new DeviceHostError("ADB_FAILED", `detached adb start-server failed on ${alias}: ${String(r.stderr).trim().slice(0, 200) || r.code}`);
    },
    async adbProcesses(port, { timeoutMs = 20_000 } = {}) {
      const r = await runArgv(config.sshBin ?? "ssh", ["-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes", ...(config.sshArgs ?? []), "--", alias, buildAdbProcessCommand(port)], { timeoutMs, env: envOf() });
      if (r.code !== 0) throw new DeviceHostError("VERIFY_FAILED", `cannot list adb processes on ${alias}: ${r.stderr.trim().slice(0, 160)}`);
      return r.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
    },
    spawn: (file, args) => spawnArgv(config.sshBin ?? "ssh", sshArgv(file, args), { env: envOf() }),
    // The forward lives on the remote loopback: an `ssh -W 127.0.0.1:<port>` stdio channel, no listener opened anywhere.
    connect: (port) => new ChildDuplex(spawnArgv(config.sshBin ?? "ssh", buildStdioForwardArgs(alias, port, config.sshArgs ?? []), { env: envOf(), stdio: ["pipe", "pipe", "ignore"] })),
    portFree: async () => true, // remote hosts: adb's own device list is the only signal
    async stage(localPath, fn, onCleanup = () => {}, { signal = null } = {}) {
      // scp over the same ssh alias (no new port) into a random per-upload subdir; run adb on it; remove it, success or failure.
      if (!stageRoot) throw new DeviceHostError("NO_REMOTE_STAGE", "set VS_DEVICE_REMOTE_STAGE (an absolute Windows dir, e.g. C:\\VsStage, created by the owner) to push or install over ssh");
      if (typeof localPath !== "string" || !isAbsolute(localPath) || !existsSync(localPath)) throw new DeviceHostError("BAD_ARGS", "localPath must be an existing absolute file");
      if (signal?.aborted) throw new DeviceHostError("ABORTED", "stage aborted");
      const name = localPath.split(/[\\/]/).pop().replace(/[^A-Za-z0-9._-]/g, "_") || "file";
      const dir = `${stageRoot}\\vs-${randomBytes(8).toString("hex")}`;
      const remote = `${dir}\\${name}`;
      const cleanup = async () => {
        try { const r = await run("cmd.exe", ["/c", "rmdir", "/s", "/q", dir], { timeoutMs: 20_000 }); return r.code === 0 ? "ok" : "failed"; } catch { return "failed"; }
      };
      let value;
      try {
        const mk = await run("cmd.exe", ["/c", "mkdir", dir], { timeoutMs: 20_000, ...(signal ? { signal } : {}) });
        if (mk.code !== 0) throw new DeviceHostError("STAGE_FAILED", `cannot create staging dir on ${alias}: ${mk.stderr.trim().slice(0, 200)}`);
        const r = await runArgv(config.scpBin ?? "scp", ["-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes", "--", localPath, `${alias}:${remote.replace(/\\/g, "/")}`], { timeoutMs: 300_000, env: envOf(), ...(signal ? { signal } : {}) });
        if (r.code !== 0) throw new DeviceHostError("SCP_FAILED", r.stderr.trim());
        value = await fn(remote);
      } catch (e) { e.stageCleanup = await cleanup(); onCleanup(e.stageCleanup); throw e; }
      const done = await cleanup();
      onCleanup(done);
      return { value, cleanup: done };
    },
    async sdkPaths({ timeoutMs = 20_000 } = {}) {
      const root = config.sdkRoot ?? (config.env ?? process.env).VS_DEVICE_SDK_ROOT;
      if (!root) throw new DeviceHostError("SDK_NOT_INSTALLED", `Android SDK root for ssh host "${alias}" is not configured (VS_DEVICE_SDK_ROOT).`);
      const base = root.replace(/[\\/]+$/, "");
      const adb = `${base}\\platform-tools\\adb.exe`, emulator = `${base}\\emulator\\emulator.exe`;
      if (!sdkChecked) {
        const r = await run(adb, ["version"], { timeoutMs });  // ETIMEDOUT propagates (boot maps it to BOOT_TIMEOUT)
        if (r.code !== 0) throw new DeviceHostError("SDK_NOT_INSTALLED", `Android SDK not usable on ssh host "${alias}" at ${adb}: ${String(r.stderr).trim().slice(0, 200)}`);
        sdkChecked = true;
      }
      return { adb, emulator, sdkRoot: base };
    },
  };
}

export class LocalDeviceHost extends BaseHost {
  kind = "local";
  constructor(config = {}) { const port = resolveServerPort(config); super("local", localTransport(config, port), port, { forwardTimeoutMs: config.forwardTimeoutMs, emuExitBudgetMs: config.emuExitBudgetMs, unregisteredSettleMs: config.unregisteredSettleMs, scrcpyStopTimeoutMs: config.scrcpyStopTimeoutMs, leaseRetryMs: config.leaseRetryMs, home: config.home ?? config.env?.VIBESQUAD_HOME ?? undefined }); }
}

export class SshDeviceHost extends BaseHost {
  kind = "ssh";
  constructor(alias, config = {}) {
    if (typeof alias !== "string" || !ALIAS_RE.test(alias)) throw new DeviceHostError("BAD_ALIAS", "unsafe ssh alias");
    let stage = null;
    if (config.remoteStage) {
      stage = String(config.remoteStage).replace(/[\\/]+$/, "").replace(/\//g, "\\");
      if (!STAGE_RE.test(stage) || stage.split("\\").includes("..")) throw new DeviceHostError("BAD_STAGE", "VS_DEVICE_REMOTE_STAGE must be an absolute Windows path like C:\\VsStage (letters, digits, . _ - only, no spaces)");
    }
    const port = resolveServerPort(config);
    super(`ssh:${alias}`, sshTransport(alias, config, stage, port), port, { forwardTimeoutMs: config.forwardTimeoutMs, emuExitBudgetMs: config.emuExitBudgetMs, unregisteredSettleMs: config.unregisteredSettleMs, scrcpyStopTimeoutMs: config.scrcpyStopTimeoutMs, leaseRetryMs: config.leaseRetryMs, home: config.home ?? config.env?.VIBESQUAD_HOME ?? undefined });
    this.alias = alias;
  }
}

/**
 * config: { host?: "local"|"ssh:<alias>", sdkRoot?, remoteStage?, env?, sshBin?, scpBin? }; unset fields read VS_DEVICE_* env.
 * One shared host object per resolved target: later calls for the same target return the first object (their config is
 * ignored), so the boot queue and port bookkeeping are really per machine.
 */
export function createDeviceHost(config = {}) {
  const env = config.env ?? process.env;
  const spec = String(config.host ?? env.VS_DEVICE_HOST ?? "local").trim() || "local";
  const cfg = { ...config, sdkRoot: config.sdkRoot ?? env.VS_DEVICE_SDK_ROOT ?? undefined, remoteStage: config.remoteStage ?? env.VS_DEVICE_REMOTE_STAGE ?? undefined };
  let host = hostRegistry.get(spec);
  if (host) return host; // a poisoned / unresolved host is NOT replaced: only a successful host.verifyRecovery() makes it trusted again
  if (spec === "local") host = new LocalDeviceHost(cfg);
  else if (spec.startsWith("ssh:")) host = new SshDeviceHost(spec.slice(4), cfg);
  else throw new DeviceHostError("BAD_HOST", `VS_DEVICE_HOST must be local or ssh:<alias>, got "${spec}"`);
  hostRegistry.set(spec, host);
  return host;
}
