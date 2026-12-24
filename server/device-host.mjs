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
import { randomBytes, randomInt } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { endianness, homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve as resolvePath, sep } from "node:path";
import { killTree } from "./proc-tree.mjs"; // process-group (POSIX) / taskkill /T (win32) tree kill, reused

const OUT_CAP = 4 * 1024 * 1024;
const DEFAULT_ADB_TIMEOUT_MS = 30_000;
const DEFAULT_BOOT_TIMEOUT_MS = 180_000;
const SERIAL_RE = /^[A-Za-z0-9._:-]+$/; // adb serials / ip:port; never starts with '-' (checked below)
const AVD_RE = /^[A-Za-z0-9_.-]+$/;
const ALIAS_RE = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;

export class DeviceHostError extends Error {
  constructor(code, message) { super(message); this.name = "DeviceHostError"; this.code = code; }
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
function runArgv(file, args, { timeoutMs = DEFAULT_ADB_TIMEOUT_MS, env = scrubbedDeviceEnv(), cwd } = {}) {
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(file, args, { shell: false, detached: process.platform !== "win32", windowsHide: true, env, cwd, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) { return reject(new DeviceHostError("ESPAWN", `cannot start ${file}: ${e.message}`)); }
    let stdout = "", stderr = "", timedOut = false, done = false;
    const cap = (s, d) => (s.length < OUT_CAP ? s + d : s);
    child.stdout.on("data", (d) => { stdout = cap(stdout, d); });
    child.stderr.on("data", (d) => { stderr = cap(stderr, d); });
    const timer = setTimeout(() => { timedOut = true; killTree(child.pid, { sync: true }); }, timeoutMs);
    const finish = (fn, v) => { if (done) return; done = true; clearTimeout(timer); fn(v); };
    child.on("error", (e) => finish(reject, new DeviceHostError("ESPAWN", `cannot start ${file}: ${e.message}`)));
    child.on("close", (code, signal) => {
      if (timedOut) finish(reject, new DeviceHostError("ETIMEDOUT", `${file} timed out after ${timeoutMs}ms (process tree killed)`));
      else finish(resolve, { code: code ?? 1, signal: signal ?? null, stdout, stderr });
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
const STOP_POLL_MS = 300, STOP_STABLE = 3, STOP_BUDGET_MS = 14_000; // failed-start / shutdown: port + launch must stay empty this long
const FORWARD_SETTLE_MS = 300; // a forward whose answer we never saw may still land; re-check after this long
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EMU_PORT_MIN = 5554, EMU_PORT_MAX = 5680; // even console ports; adb serial is emulator-<port>
const FORWARD_PORT_MIN = 20000, FORWARD_PORT_MAX = 60000;
const DEVICE_SPEC_RE = /^localabstract:[A-Za-z0-9_.-]+$/;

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
  #t; #state;
  #byId = new Map();     // id -> serial (never leaves this object)
  #bySerial = new Map(); // serial -> id
  #children = new Map(); // id -> emulator child we started
  #forwards = new Map(); // id -> Set of local ports we created
  /** `t` is the private transport: { run(file,args,opts), spawn(file,args), stage(localPath, fn), sdkPaths({timeoutMs}), portFree(p) }. */
  constructor(targetKey, t, serverPort = DEFAULT_ADB_SERVER_PORT, { forwardTimeoutMs = DEFAULT_ADB_TIMEOUT_MS, emuExitBudgetMs = EMU_EXIT_BUDGET_MS } = {}) { this.targetKey = targetKey; this.#t = t; this.#state = stateFor(targetKey); this.#serverPort = serverPort; this.#fwdTimeout = forwardTimeoutMs; this.#emuExitBudget = emuExitBudgetMs; }
  #fwdTimeout; #emuExitBudget;
  #unconfirmedEmus = new Set(); // ids whose remote stop could not be confirmed after a failed boot: ownership is kept
  #serverPort; #running = false; #stopping = 0; #startP = null; #chain = Promise.resolve(); #ops = 0; #poisoned = false;
  /** Poisoned, or a lost detached launch is still unresolved for this target: both need verifyRecovery() before the host is trusted (or replaced) again. */
  get poisoned() { return this.#poisoned || this.#state.unresolved.has(this.#serverPort); }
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
  /** Raw serials never leave the host in text: known serials -> opaque ids, plus generic emulator-NNNN and IP:port patterns. */
  #redact(text) {
    let t = String(text ?? "");
    // Whole tokens only: a serial like "1234" must not corrupt a port or number that merely contains it.
    const tok = "[A-Za-z0-9._:-]";
    for (const [serial, id] of [...this.#bySerial].sort((a, b) => b[0].length - a[0].length)) {
      t = t.replace(new RegExp(`(?<!${tok})${serial.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!${tok})`, "g"), id);
    }
    return t.replace(/emulator-\d+/g, "emulator-<redacted>").replace(/\b\d{1,3}(?:\.\d{1,3}){3}:\d{2,5}\b/g, "<addr>");
  }
  /** The ONE place adb runs. Private; unredacted. `serial` is added here, never by callers. */
  async #adb(args, { timeoutMs = DEFAULT_ADB_TIMEOUT_MS, sdkTimeoutMs } = {}) {
    assertAdbArgs(args);
    const needsServer = args[0] !== "version" && args[0] !== "kill-server" && args[0] !== "start-server";
    if (needsServer) this.#fence(); // fail fast: no adb command is accepted while a shutdown is pending (a stray client would auto-start a daemon)
    const { adb } = await this.#t.sdkPaths({ timeoutMs: sdkTimeoutMs ?? timeoutMs });
    if (needsServer) { await this.#ensureServer(adb, timeoutMs); this.#fence(); } // re-checked right before exec: the wait may have outlived a shutdown request or a poisoning
    return this.#t.run(adb, ["-P", String(this.#serverPort), ...args], { timeoutMs });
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
        this.#poisoned = true;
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
  async #stopAndConfirm(adb, why) {
    const port = this.#serverPort, until = Date.now() + STOP_BUDGET_MS;
    const kill = async () => { try { return (await this.#t.run(adb, ["-P", String(port), "kill-server"], { timeoutMs: 10_000 })).code === 0; } catch { return false; } };
    let killed = await kill(), stable = 0;
    while (Date.now() < until) {
      await sleep(STOP_POLL_MS);
      let clean = false;
      try {
        const l = await this.#t.listeners(port, { timeoutMs: 4_000 });
        const pend = this.#t.adbProcesses ? await this.#t.adbProcesses(port, { timeoutMs: 6_000 }) : [];
        clean = l.length === 0 && pend.length === 0;
      } catch { /* unknown counts as not clean */ }
      if (clean && killed) { if (++stable >= STOP_STABLE) return true; continue; }
      stable = 0;
      killed = await kill(); // still (or again) listening / launching, or the first kill failed
    }
    this.#poisoned = true;
    console.error(`[device-host] POISONED ${this.targetKey}: after ${why} cannot confirm port ${port} stays empty; run adb -P ${port} kill-server on the device host`);
    return false;
  }
  /**
   * Stop OUR adb server (a detached ssh server outlives every session, so VS shutdown must call this). Serialized with
   * startup through one queue: a start queued during the stop survives it and a later shutdown stops that start too; poisons
   * the host and throws if not provable.
   */
  shutdown() {
    this.#stopping++;
    return this.#enqueue(async () => {
      try { return await this.#shutdownOp(); } finally { this.#stopping--; }
    });
  }
  async #shutdownOp() {
    const adb = (await this.#t.sdkPaths({ timeoutMs: 20_000 })).adb;
    if (await this.#stopAndConfirm(adb, "shutdown")) {
      this.#running = false; this.#forwards.clear();
      // An empty port right after a lost launch proves nothing (the launch may still land): same snapshots, same non-answer.
      if (this.#state.unresolved.has(this.#serverPort)) throw new DeviceHostError("SHUTDOWN_UNCONFIRMED", `a detached adb launch on ${this.targetKey} has an unknown outcome; the port is empty now but that does not prove it stays stopped. Verify/kill on the device host, then call verifyRecovery()`);
      return { stopped: true };
    }
    throw new DeviceHostError("SHUTDOWN_UNCONFIRMED", `could not confirm the adb server on port ${this.#serverPort} stopped`);
  }
  /**
   * The only way out of poisoned / unresolved-launch: a fresh kill-server + stable-empty proof (same as shutdown) AND every
   * emulator whose remote stop was unconfirmed is gone from `adb devices`. Meant to be called AFTER the owner has verified or killed
   * on the device host; success clears the poison and the persisted unresolved flag on this host, failure keeps both.
   */
  verifyRecovery() {
    this.#stopping++;
    return this.#enqueue(async () => {
      try {
        const adb = (await this.#t.sdkPaths({ timeoutMs: 20_000 })).adb;
        for (const id of [...this.#unconfirmedEmus]) {
          const serial = this.#byId.get(id);
          if (!serial || !(await this.#emuGone(adb, serial))) throw new DeviceHostError("RECOVERY_UNCONFIRMED", `emulator ${id} (booted by this host) is still present or cannot be queried; stop it on the device host first`);
        }
        if (!(await this.#stopAndConfirm(adb, "recovery verify"))) throw new DeviceHostError("RECOVERY_UNCONFIRMED", `could not confirm the adb server on port ${this.#serverPort} stopped; host stays poisoned`);
        for (const id of this.#unconfirmedEmus) { const c = this.#children.get(id); if (c && alive(c)) killTree(c.pid, { sync: true }); this.#children.delete(id); const sr = this.#byId.get(id); if (sr) this.#state.ports.delete(Number(sr.slice("emulator-".length))); }
        this.#unconfirmedEmus.clear();
        this.#poisoned = false; this.#state.unresolved.delete(this.#serverPort); this.#running = false; this.#forwards.clear();
        return { recovered: true };
      } finally { this.#stopping--; }
    });
  }
  /**
   * True once `serial` has stayed out of `adb devices` AND its console port has had no listener on the device host, for two
   * consecutive reads within the exit budget (raw reads on OUR port; never throws). An empty `adb devices` alone proves nothing: a
   * restarted adb server's default scan stops at port 5585 while we allocate console ports up to 5680, so a running emulator can be invisible.
   */
  async #emuGone(adb, serial) {
    const cport = Number(/^emulator-(\d+)$/.exec(serial)?.[1]);
    if (!cport) return false;
    const until = Date.now() + this.#emuExitBudget;
    let absent = 0;
    for (;;) {
      try {
        const r = await this.#t.run(adb, ["-P", String(this.#serverPort), "devices"], { timeoutMs: 10_000 });
        const gone = r.code === 0 && !r.stdout.split(/\r?\n/).some((l) => l.trim().split(/\s+/)[0] === serial)
          && (await this.#t.listeners(cport, { timeoutMs: 10_000 })).length === 0; // exit evidence from the device host itself
        if (gone) { if (++absent >= 2) return true; }
        else absent = 0;
      } catch { absent = 0; }
      if (Date.now() >= until) return false;
      await sleep(Math.min(EMU_EXIT_POLL_MS, Math.max(1, until - Date.now())));
    }
  }
  /** Ask the remote emulator on `serial` to exit and CONFIRM it left `adb devices` (the console can exit 0 while rejecting the command). -> {ok, cause} */
  async #remoteStop(serial, timeoutMs) {
    let r = null, cause = "";
    try {
      // A poisoned host must not start/ensure a server: talk straight to whatever is on our port.
      const adb = (await this.#t.sdkPaths({ timeoutMs: 15_000 })).adb;
      if (this.#stopping > 0) throw new DeviceHostError("HOST_SHUTTING_DOWN", "a shutdown is pending");
      if (this.poisoned) r = await this.#t.run(adb, ["-P", String(this.#serverPort), "-s", serial, "emu", "kill"], { timeoutMs });
      else r = await this.#adb(["-s", serial, "emu", "kill"], { timeoutMs });
      if (r.code === 0 && !(await this.#emuGone(adb, serial))) cause = "the emulator is still listed after emu kill exited 0 (the console may have rejected it)";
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

  async listDevices({ timeoutMs } = {}) {
    this.#guard();
    const r = await this.#adb(["devices"], { timeoutMs });
    if (r.code !== 0) throw new DeviceHostError("ADB_FAILED", `adb devices failed: ${this.#redact(r.stderr).trim() || r.code}`);
    const out = [], seen = new Set();
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = line.match(/^(\S+)\s+(device|offline|unauthorized|authorizing|connecting|no permissions)\b/);
      if (!m || !SERIAL_RE.test(m[1]) || m[1].startsWith("-")) continue; // header, "* daemon started", junk
      seen.add(m[1]);
      const id = this.#idFor(m[1]);
      out.push({ id, serial: id, state: m[2], kind: m[1].startsWith("emulator-") ? "emulator" : "phone" }); // serial = opaque id
    }
    for (const [s, id] of [...this.#bySerial]) if (!seen.has(s) && !this.#children.has(id)) { this.#bySerial.delete(s); this.#byId.delete(id); }
    return out;
  }

  /** argv goes to the DEVICE's shell parser (after `adb -s <serial> shell`). Output is serial-redacted. */
  async shell(id, argv, { timeoutMs = DEFAULT_ADB_TIMEOUT_MS } = {}) {
    this.#guard();
    if (!Array.isArray(argv) || argv.length === 0) throw new DeviceHostError("BAD_ARGS", "shell needs a non-empty argv");
    return this.#adbRedacted(["-s", this.#serialOf(id), "shell", ...argv], { timeoutMs });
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
  async #rollbackForward(serial, port, cause, { ambiguous = false } = {}) {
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
      if (removed && !listening) return;
    } else if (removed) return;
    console.error(`[device-host] forward --remove failed for port ${port}; killing our adb server to drop all its forwards`);
    let safe = false;
    try {
      const k = await this.#adb(["kill-server"], { timeoutMs: 15_000 });
      if (k.code === 0 && (await this.#t.listeners(port, { timeoutMs: 10_000 })).length === 0) {
        safe = true;
        this.#running = false; this.#forwards.clear(); // only now: the next call restarts and re-verifies the server
      }
    } catch { /* safe stays false */ }
    if (!safe) {
      this.#poisoned = true; // handles are kept
      console.error(`[device-host] POISONED ${this.targetKey}: port ${port} may still be listening on a non-loopback address; all further calls refuse until the host is recreated`);
    }
  }
  async removeForward(id, localPort) {
    this.#guard();
    const set = this.#forwards.get(id);
    if (!Number.isInteger(localPort) || !set?.has(localPort)) throw new DeviceHostError("BAD_ARGS", "not a forward this host created for that device");
    const r = await this.#adbRedacted(["-s", this.#serialOf(id), "forward", "--remove", `tcp:${localPort}`], {}); // the same plain name adb stored
    if (r.code !== 0) throw new DeviceHostError("FORWARD_REMOVE_FAILED", r.stderr.trim() || "adb forward --remove failed"); // stays tracked: retry works
    set.delete(localPort);
    return { ok: true };
  }

  bootEmulator(avdName, opts = {}) {
    try { this.#guard(); } catch (e) { return Promise.reject(e); } // always async
    const run = this.#state.chain.then(() => this.#boot(avdName, opts));
    this.#state.chain = run.catch(() => {});
    return run;
  }
  async #boot(avdName, { timeoutMs = DEFAULT_BOOT_TIMEOUT_MS, pollMs = 1000, gpu = "swiftshader_indirect" } = {}) {
    if (typeof avdName !== "string" || !AVD_RE.test(avdName)) throw new DeviceHostError("BAD_AVD", "unsafe AVD name");
    if (!["swiftshader_indirect", "host", "auto", "angle_indirect"].includes(gpu)) throw new DeviceHostError("BAD_ARGS", "unsupported gpu mode");
    const deadline = Date.now() + timeoutMs;
    const left = () => deadline - Date.now();
    const slice = (cap = 10_000) => Math.max(1, Math.min(cap, left()));
    const timeout = () => new DeviceHostError("BOOT_TIMEOUT", `emulator ${avdName} did not finish booting within ${timeoutMs}ms`);
    let port = null, child = null, id = null, registered = false;
    const serialFor = () => `emulator-${port}`;
    try {
      // Everything, SDK probe and first listing included, runs under the boot deadline.
      if (left() <= 0) throw timeout();
      const { emulator } = await this.#t.sdkPaths({ timeoutMs: slice(20_000) });
      if (!emulator) throw new DeviceHostError("SDK_NOT_INSTALLED", "Android SDK emulator is not installed");
      this.#fence();
      await this.#ensureServer((await this.#t.sdkPaths({ timeoutMs: slice(20_000) })).adb, slice()); // start-server + bind probe, under the deadline
      await this.listDevices({ timeoutMs: slice() }); // refreshes the serial map
      const taken = new Set([...this.#bySerial.keys()].map((x) => Number(/^emulator-(\d+)$/.exec(x)?.[1])).filter(Boolean));
      for (let p = EMU_PORT_MIN; p <= EMU_PORT_MAX && port === null; p += 2) {
        if (!this.#state.ports.has(p) && !taken.has(p) && (await this.#t.portFree(p))) port = p;
      }
      if (port === null) throw new DeviceHostError("NO_FREE_PORT", "no free emulator console port");
      this.#state.ports.add(port);
      if (left() <= 0) throw timeout(); // re-check after the (possibly slow) port probe, before spawning anything
      // Fixed -port makes the serial deterministic; -no-snapshot-save avoids shared-snapshot writes.
      child = this.#t.spawn(emulator, ["-avd", avdName, "-port", String(port), "-no-window", "-no-audio", "-no-boot-anim", "-no-snapshot-save", "-gpu", gpu]);
      while (true) {
        if (left() <= 0) throw timeout();
        if (!alive(child)) throw new DeviceHostError("EMULATOR_EXITED", `emulator exited (${child.exitCode ?? child.signalCode}) before boot`);
        try {
          if (!id) {
            const fresh = (await this.listDevices({ timeoutMs: slice() })).find((d) => this.#byId.get(d.id) === serialFor() && d.state === "device");
            if (fresh && alive(child)) { id = fresh.id; registered = true; this.#children.set(id, child); }
          }
          if (id) {
            const r = await this.#adb(["-s", serialFor(), "shell", "getprop", "sys.boot_completed"], { timeoutMs: slice() });
            if (left() <= 0) throw timeout(); // a result that lands after the deadline is a timeout
            if (r.code === 0 && r.stdout.trim() === "1") return { id };
          }
        } catch (e) {
          if (e?.code !== "ETIMEDOUT" || left() <= 0) throw e; // a poll cut by its own 10s cap just retries; the deadline is checked above
        }
        await sleep(Math.max(0, Math.min(pollMs, left())));
      }
    } catch (e) {
      // Cleanup may run past the deadline by at most its own bounded steps (killTree is sync; emu kill <= 5s, plus the bounded exit poll).
      let keepOwnership = false;
      if (child) {
        const stillOurs = alive(child);
        // Local: killing our own child process is the stop. Over ssh the local child is only the ssh client, so ask the remote
        // emulator on our port to exit, but only if we saw OUR emulator register there while OUR child was alive, and CONFIRM it
        // left `adb devices`. An unconfirmed stop keeps the ssh client, the ownership record and the console port reserved, and poisons the host.
        if (this.#t.remote && registered) {
          // Our ssh client already exited: that proves nothing about the remote emulator. Never ask a port that may now be someone else's
          // to exit, but never release it either until the device host shows the console port gone.
          const stop = stillOurs ? await this.#remoteStop(serialFor(), 5000)
            : (await this.#emuGone((await this.#t.sdkPaths({ timeoutMs: 15_000 }).catch(() => ({}))).adb, serialFor())) ? { ok: true } : { ok: false, cause: "the ssh client exited and the emulator's console port is still present (or cannot be checked) on the device host" };
          if (!stop.ok) {
            keepOwnership = true;
            this.#poisoned = true; this.#unconfirmedEmus.add(id);
            console.error(`[device-host] POISONED ${this.targetKey}: boot failed and the remote emulator stop is unconfirmed (${stop.cause}); stop it on the device host, then call verifyRecovery()`);
            if (e && typeof e === "object") e.ownedEmulatorId = id; // stopEmulator(id) can retry
          }
        }
        if (!keepOwnership) killTree(child.pid, { sync: true }); // only OUR child handle
      }
      if (!keepOwnership) {
        if (id) this.#children.delete(id);
        if (port !== null) this.#state.ports.delete(port);
      }
      if (e instanceof DeviceHostError && e.code === "ETIMEDOUT") { const t = timeout(); if (e.ownedEmulatorId) t.ownedEmulatorId = e.ownedEmulatorId; throw t; } // any inner timeout is a boot timeout (keeps the owned id)
      throw e;
    }
  }
  async stopEmulator(id) {
    // No poison guard: cleaning up an emulator WE booted must stay reachable after the host is poisoned.
    const serial = this.#serialOf(id);
    if (!serial.startsWith("emulator-")) throw new DeviceHostError("NOT_EMULATOR", "device is not an emulator");
    const child = this.#children.get(id);
    if (!child) throw new DeviceHostError("NOT_OURS", "this host did not boot that emulator");
    const port = Number(serial.slice("emulator-".length));
    if (!alive(child)) {
      // Our child is gone: the port may now belong to someone else's emulator. Drop the record and send nothing.
      // Remote + a failed boot left it unconfirmed: dropping the record releases the port, so only once the device host shows it gone.
      if (this.#t.remote && this.#unconfirmedEmus.has(id)) {
        const adb = (await this.#t.sdkPaths({ timeoutMs: 15_000 })).adb;
        if (!(await this.#emuGone(adb, serial))) throw new DeviceHostError("EMU_STOP_FAILED", "the emulator's console port is still present on the device host; ownership kept, stop it there and retry");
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
      const stop = await this.#remoteStop(serial, 15_000);
      if (!stop.ok) throw new DeviceHostError("EMU_STOP_FAILED", `remote emulator stop not confirmed (${stop.cause}); ownership kept, retry stopEmulator or stop it on the device host`);
    }
    if (alive(child)) killTree(child.pid, { sync: true });
    this.#children.delete(id); this.#unconfirmedEmus.delete(id);
    this.#state.ports.delete(Number(serial.slice("emulator-".length)));
  }

  /** -> {ok:true, stageCleanup:'ok'|'failed'}; throws INSTALL_FAILED (with .stageCleanup). */
  async install(id, apkPath) {
    this.#guard();
    const serial = this.#serialOf(id);
    if (typeof apkPath !== "string" || !/\.apk$/i.test(apkPath)) throw new DeviceHostError("BAD_ARGS", "install needs a .apk path");
    return this.#transfer(apkPath, (p) => this.#adbRedacted(["-s", serial, "install", "-r", p], { timeoutMs: 300_000 }), "INSTALL_FAILED");
  }
  async pushFile(id, localPath, remotePath) {
    this.#guard();
    const serial = this.#serialOf(id);
    if (typeof remotePath !== "string" || !remotePath.startsWith("/") || /[\0\r\n]/.test(remotePath)) throw new DeviceHostError("BAD_ARGS", "remotePath must be an absolute device path");
    return this.#transfer(localPath, (p) => this.#adbRedacted(["-s", serial, "push", p, remotePath], { timeoutMs: 300_000 }), "PUSH_FAILED");
  }
  async #transfer(localPath, fn, failCode) {
    const onCleanup = (c) => { if (c !== "ok") console.warn(`[device-host] staged file cleanup failed on ${this.targetKey}`); };
    const { value, cleanup } = await this.#t.stage(localPath, fn, onCleanup);
    if (value.code !== 0) { const e = new DeviceHostError(failCode, value.stderr.trim() || value.stdout.trim()); e.stageCleanup = cleanup; throw e; }
    return { ok: true, stageCleanup: cleanup };
  }
  /** P3 fills this in. Signature fixed now: returns the child handle of the device-side scrcpy server (tunnel_forward=true). */
  async spawnScrcpyServer(id, _opts = {}) {
    this.#guard();
    this.#serialOf(id);
    throw new DeviceHostError("NOT_IMPLEMENTED", "spawnScrcpyServer lands in P3");
  }
}

function localTransport(config, serverPort) {
  const home = config.home ?? homedir();
  const sdkRootOf = () => { const env = config.env ?? process.env; return config.sdkRoot ?? env.ANDROID_SDK_ROOT ?? env.ANDROID_HOME ?? join(home, ".vibesquad", "android-sdk"); };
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
      if (!isFile(adb)) throw new DeviceHostError("SDK_NOT_INSTALLED", `Android SDK not installed: no adb at ${adb}. Set ANDROID_SDK_ROOT or run the SDK installer (P1b).`);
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
    portFree: async () => true, // remote hosts: adb's own device list is the only signal
    async stage(localPath, fn, onCleanup = () => {}) {
      // scp over the same ssh alias (no new port) into a random per-upload subdir; run adb on it; remove it, success or failure.
      if (!stageRoot) throw new DeviceHostError("NO_REMOTE_STAGE", "set VS_DEVICE_REMOTE_STAGE (an absolute Windows dir, e.g. C:\\VsStage, created by the owner) to push or install over ssh");
      if (typeof localPath !== "string" || !isAbsolute(localPath) || !existsSync(localPath)) throw new DeviceHostError("BAD_ARGS", "localPath must be an existing absolute file");
      const name = localPath.split(/[\\/]/).pop().replace(/[^A-Za-z0-9._-]/g, "_") || "file";
      const dir = `${stageRoot}\\vs-${randomBytes(8).toString("hex")}`;
      const remote = `${dir}\\${name}`;
      const cleanup = async () => {
        try { const r = await run("cmd.exe", ["/c", "rmdir", "/s", "/q", dir], { timeoutMs: 20_000 }); return r.code === 0 ? "ok" : "failed"; } catch { return "failed"; }
      };
      let value;
      try {
        const mk = await run("cmd.exe", ["/c", "mkdir", dir], { timeoutMs: 20_000 });
        if (mk.code !== 0) throw new DeviceHostError("STAGE_FAILED", `cannot create staging dir on ${alias}: ${mk.stderr.trim().slice(0, 200)}`);
        const r = await runArgv(config.scpBin ?? "scp", ["-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes", "--", localPath, `${alias}:${remote.replace(/\\/g, "/")}`], { timeoutMs: 300_000, env: envOf() });
        if (r.code !== 0) throw new DeviceHostError("SCP_FAILED", r.stderr.trim());
        value = await fn(remote);
      } catch (e) { e.stageCleanup = await cleanup(); onCleanup(e.stageCleanup); throw e; }
      const done = await cleanup();
      onCleanup(done);
      return { value, cleanup: done };
    },
    async sdkPaths({ timeoutMs = 20_000 } = {}) {
      const root = config.sdkRoot;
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
  constructor(config = {}) { const port = resolveServerPort(config); super("local", localTransport(config, port), port, { forwardTimeoutMs: config.forwardTimeoutMs, emuExitBudgetMs: config.emuExitBudgetMs }); }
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
    super(`ssh:${alias}`, sshTransport(alias, config, stage, port), port, { forwardTimeoutMs: config.forwardTimeoutMs, emuExitBudgetMs: config.emuExitBudgetMs });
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
