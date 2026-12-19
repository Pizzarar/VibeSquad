// DeviceHost (@and phone pane, P1a): where adb / the emulator / scrcpy run, behind one async interface.
// Later blocks (P3 stream, P5 deploy, P6 pairing) call this and never care whether the device is local or over ssh.
// Pick with VS_DEVICE_HOST=local|ssh:<alias> (default local). See docs/lanes/android-app/DEVICE_HOST.md.
//
// Security rules enforced here (not just documented):
//  - argv arrays only, never a shell string (local); the ssh impl encodes args so no shell ever parses them.
//  - the adb server is never started with -a and never bound off loopback: -a / non-loopback -H / -L are refused.
//  - callers get opaque ids; raw serials stay inside the host's id<->serial map.
import { spawn } from "node:child_process";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { killTree } from "./proc-tree.mjs"; // process-group (POSIX) / taskkill /T (win32) tree kill, reused

const OUT_CAP = 4 * 1024 * 1024;
const DEFAULT_ADB_TIMEOUT_MS = 30_000;
const DEFAULT_BOOT_TIMEOUT_MS = 180_000;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const SERIAL_RE = /^[A-Za-z0-9._:-]+$/; // adb serials / ip:port; never starts with '-' (checked below)
const AVD_RE = /^[A-Za-z0-9_.-]+$/;
const ALIAS_RE = /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/;

export class DeviceHostError extends Error {
  constructor(code, message) { super(message); this.name = "DeviceHostError"; this.code = code; }
}

const ADB_SUBCOMMANDS = new Set(["devices", "shell", "install", "push", "pull", "emu", "forward", "reverse", "connect", "disconnect", "pair", "wait-for-device", "get-state", "start-server", "kill-server", "version"]);
const FWD_SPEC_RE = /^(?:tcp:\d{1,5}|localabstract:[A-Za-z0-9_.-]+)$/;
const FWD_FLAGS = new Set(["--list", "--remove", "--remove-all", "--no-rebind"]);

/**
 * Allowlist, not blocklist: adb(args) must START with a known subcommand. Every adb global option (-s -t -H -P -L -a -d -e,
 * attached forms like -H10.0.0.5, and the `server`/`nodaemon` modifiers that adb skips while scanning) is therefore refused
 * at position 0; the host injects `-s <serial>` itself via {id}. After the subcommand, host-side option letters that would
 * re-bind the server (-a -H -L -P, attached or not) are refused for everything except `shell` (whose args run on the device).
 * forward/reverse accept only tcp:<port> (adb binds it on loopback) and localabstract:<name>; emu accepts only `kill`.
 * Exported for tests.
 */
export function assertLoopbackAdbArgs(args) {
  if (!Array.isArray(args) || args.length === 0 || args.some((a) => typeof a !== "string" || a.includes("\0"))) {
    throw new DeviceHostError("BAD_ARGS", "adb args must be a non-empty array of strings");
  }
  const sub = args[0];
  if (!ADB_SUBCOMMANDS.has(sub)) {
    throw new DeviceHostError(sub.startsWith("-") || sub === "server" || sub === "nodaemon" ? "ADB_NONLOOPBACK" : "ADB_SUBCOMMAND", `adb subcommand "${sub.slice(0, 40)}" is not allowed (global options and unknown subcommands are refused)`);
  }
  const rest = args.slice(1);
  if (sub !== "shell") {
    for (const a of rest) {
      if (/^-[aHLP]/.test(a)) throw new DeviceHostError("ADB_NONLOOPBACK", `adb option "${a.slice(0, 40)}" is never allowed (server must stay loopback)`);
    }
  }
  if (sub === "emu" && (rest.length !== 1 || rest[0] !== "kill")) throw new DeviceHostError("ADB_SUBCOMMAND", "adb emu only allows `kill`");
  if (sub === "forward" || sub === "reverse") {
    for (const a of rest) {
      if (FWD_FLAGS.has(a)) continue;
      if (!FWD_SPEC_RE.test(a)) throw new DeviceHostError("ADB_NONLOOPBACK", `adb ${sub} spec "${a.slice(0, 40)}" not allowed (only tcp:<port> and localabstract:<name>)`);
    }
  }
}

function assertSerial(s) {
  if (typeof s !== "string" || !SERIAL_RE.test(s) || s.startsWith("-")) throw new DeviceHostError("BAD_SERIAL", "unsafe device serial");
}

/** Env the child gets: a small allowlist, with any adb redirection stripped (the server is always the loopback default). */
export function scrubbedDeviceEnv(base = process.env, extra = {}) {
  const keep = ["PATH", "HOME", "USER", "LANG", "TMPDIR", "TEMP", "TMP", "SystemRoot", "USERPROFILE", "ANDROID_SDK_ROOT", "ANDROID_HOME", "ANDROID_AVD_HOME", "ANDROID_USER_HOME", "JAVA_HOME", "DISPLAY"];
  const env = {};
  for (const k of keep) if (base[k] !== undefined) env[k] = base[k];
  return { ...env, ...extra };
}

/**
 * Run argv (no shell) with a hard timeout. Output capped. POSIX children start detached (own group) so the timeout kill
 * reaches grandchildren via killTree(); win32 uses taskkill /T. Resolves {code, stdout, stderr}; rejects ETIMEDOUT / ESPAWN.
 */
export function runArgv(file, args, { timeoutMs = DEFAULT_ADB_TIMEOUT_MS, env = scrubbedDeviceEnv(), cwd } = {}) {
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
    child.on("close", (code) => {
      if (timedOut) finish(reject, new DeviceHostError("ETIMEDOUT", `${file} timed out after ${timeoutMs}ms (process tree killed)`));
      else finish(resolve, { code: code ?? 1, stdout, stderr });
    });
  });
}

/** Long-lived child (emulator, scrcpy server): same argv-only, own-group rules, no timeout. */
export function spawnArgv(file, args, { env = scrubbedDeviceEnv(), stdio = ["ignore", "ignore", "ignore"] } = {}) {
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
export function buildRemoteCommand(exe, args) {
  for (const a of args) {
    if (typeof a !== "string" || !SSH_ARG_RE.test(a) || a.endsWith("\\")) throw new DeviceHostError("ARGS_UNSAFE", `arg not allowed over ssh (allowed: A-Za-z0-9 . _ : / \\ @ = , + -, no trailing backslash): "${String(a).slice(0, 40)}"`);
  }
  const payload = Buffer.from(JSON.stringify({ exe, args }), "utf8").toString("base64");
  const script = `${ENV_CLEAR} $p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json; $a = @($p.args); & $p.exe @a; exit $LASTEXITCODE`;
  const enc = Buffer.from(script, "utf16le").toString("base64");
  const cmd = `powershell -NoProfile -NonInteractive -EncodedCommand ${enc}`;
  if (cmd.length > 7500) throw new DeviceHostError("ARGS_TOO_LONG", "remote command would exceed the Windows command-line limit");
  return cmd;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const EMU_PORT_MIN = 5554, EMU_PORT_MAX = 5680; // even console ports; adb serial is emulator-<port>

class BaseHost {
  constructor(config = {}) {
    this.config = config;
    this._byId = new Map();     // id -> serial (never leaves this object)
    this._bySerial = new Map(); // serial -> id
    this._children = new Map(); // id -> emulator child we started
    this._ports = new Set();    // console ports we handed out and still own
    this._bootChain = Promise.resolve(); // boots are serialized per host
  }
  _idFor(serial) {
    let id = this._bySerial.get(serial);
    if (!id) { id = `dev_${randomBytes(9).toString("base64url")}`; this._bySerial.set(serial, id); this._byId.set(id, serial); }
    return id;
  }
  _serialOf(id) {
    const s = this._byId.get(id);
    if (!s) throw new DeviceHostError("UNKNOWN_DEVICE", "unknown device id");
    return s;
  }
  /** M3: raw serials never leave the host in text: known serials -> opaque ids, plus generic emulator-NNNN and IP:port patterns. */
  _redact(text) {
    let t = String(text ?? "");
    for (const [serial, id] of [...this._bySerial].sort((a, b) => b[0].length - a[0].length)) t = t.split(serial).join(id);
    return t.replace(/emulator-\d+/g, "emulator-<redacted>").replace(/\b\d{1,3}(?:\.\d{1,3}){3}:\d{2,5}\b/g, "<addr>");
  }
  /** Unredacted adb run for the host's own parsing. `id` makes the host inject `-s <serial>` itself. */
  async _raw(args, { timeoutMs = DEFAULT_ADB_TIMEOUT_MS, id } = {}) {
    assertLoopbackAdbArgs(args);
    const full = id ? ["-s", this._serialOf(id), ...args] : args;
    if (id) assertSerial(full[1]);
    const { adb } = await this.sdkPaths();
    return this._run(adb, full, { timeoutMs });
  }
  /** Public: args start with an allowlisted subcommand; pass {id} to target a device. Output is serial-redacted. */
  async adb(args, { timeoutMs = DEFAULT_ADB_TIMEOUT_MS, id } = {}) {
    let r;
    try { r = await this._raw(args, { timeoutMs, id }); } catch (e) { if (e instanceof DeviceHostError) e.message = this._redact(e.message); throw e; }
    return { code: r.code, stdout: this._redact(r.stdout), stderr: this._redact(r.stderr) };
  }
  async listDevices({ timeoutMs } = {}) {
    const r = await this._raw(["devices"], { timeoutMs });
    if (r.code !== 0) throw new DeviceHostError("ADB_FAILED", `adb devices failed: ${this._redact(r.stderr).trim() || r.code}`);
    const out = [], seen = new Set();
    for (const line of r.stdout.split(/\r?\n/)) {
      const m = line.match(/^(\S+)\s+(device|offline|unauthorized|authorizing|connecting|no permissions)\b/);
      if (!m || !SERIAL_RE.test(m[1]) || m[1].startsWith("-")) continue; // header, "* daemon started", junk
      seen.add(m[1]);
      // `serial` in the entry is the opaque id again (never the raw adb serial).
      out.push({ id: this._idFor(m[1]), serial: this._idFor(m[1]), state: m[2], kind: m[1].startsWith("emulator-") ? "emulator" : "phone" });
    }
    for (const [s, id] of [...this._bySerial]) if (!seen.has(s) && !this._children.has(id)) { this._bySerial.delete(s); this._byId.delete(id); }
    return out;
  }
  async _freePort(taken) {
    for (let p = EMU_PORT_MIN; p <= EMU_PORT_MAX; p += 2) {
      if (this._ports.has(p) || taken.has(p)) continue;
      if (await this._portFree(p)) return p;
    }
    throw new DeviceHostError("NO_FREE_PORT", "no free emulator console port");
  }
  async _portFree() { return true; } // remote hosts: adb's own device list is the only signal
  bootEmulator(avdName, opts = {}) {
    const run = this._bootChain.then(() => this._boot(avdName, opts));
    this._bootChain = run.catch(() => {});
    return run;
  }
  async _boot(avdName, { timeoutMs = DEFAULT_BOOT_TIMEOUT_MS, pollMs = 1000, gpu = "swiftshader_indirect" } = {}) {
    if (typeof avdName !== "string" || !AVD_RE.test(avdName)) throw new DeviceHostError("BAD_AVD", "unsafe AVD name");
    if (!["swiftshader_indirect", "host", "auto", "angle_indirect"].includes(gpu)) throw new DeviceHostError("BAD_ARGS", "unsupported gpu mode");
    const deadline = Date.now() + timeoutMs;
    const left = () => deadline - Date.now();
    const timeout = () => new DeviceHostError("BOOT_TIMEOUT", `emulator ${avdName} did not finish booting within ${timeoutMs}ms`);
    const { emulator } = await this.sdkPaths();
    if (!emulator) throw new DeviceHostError("SDK_NOT_INSTALLED", "Android SDK emulator is not installed");
    await this.listDevices({ timeoutMs: Math.max(1, Math.min(10_000, left())) }); // refreshes the serial map
    const taken = new Set([...this._bySerial.keys()].map((x) => Number(/^emulator-(\d+)$/.exec(x)?.[1])).filter(Boolean));
    const port = await this._freePort(taken);
    this._ports.add(port);
    const serial = `emulator-${port}`;
    // Fixed -port makes the serial deterministic (no guessing "the new emulator"); -no-snapshot-save avoids shared-snapshot writes.
    const child = this._spawn(emulator, ["-avd", avdName, "-port", String(port), "-no-window", "-no-audio", "-no-boot-anim", "-no-snapshot-save", "-gpu", gpu]);
    let id = null;
    try {
      while (true) {
        if (left() <= 0) throw timeout();
        if (child.exitCode !== null) throw new DeviceHostError("EMULATOR_EXITED", `emulator exited with code ${child.exitCode} before boot`);
        try {
          if (!id) {
            const fresh = (await this.listDevices({ timeoutMs: Math.max(1, Math.min(10_000, left())) })).find((d) => this._byId.get(d.id) === serial && d.state === "device");
            if (fresh) { id = fresh.id; this._children.set(id, child); }
          }
          if (id) {
            const r = await this._raw(["shell", "getprop", "sys.boot_completed"], { id, timeoutMs: Math.max(1, Math.min(10_000, left())) });
            if (left() <= 0) throw timeout(); // a result that lands after the deadline is a timeout
            if (r.code === 0 && r.stdout.trim() === "1") return { id };
          }
        } catch (e) {
          if (e?.code === "ETIMEDOUT" && left() <= 0) throw timeout(); // the poll was cut by the deadline
          if (e?.code !== "ETIMEDOUT") throw e;
        }
        await sleep(Math.max(0, Math.min(pollMs, left())));
      }
    } catch (e) {
      killTree(child.pid, { sync: true });
      // Remote emulators survive losing the ssh client: ask this port's emulator to exit too (best effort, short).
      try { await this._run((await this.sdkPaths()).adb, ["-s", serial, "emu", "kill"], { timeoutMs: 5000 }); } catch {}
      if (id) this._children.delete(id);
      this._ports.delete(port);
      throw e;
    }
  }
  async stopEmulator(id) {
    const serial = this._serialOf(id);
    if (!serial.startsWith("emulator-")) throw new DeviceHostError("NOT_EMULATOR", "device is not an emulator");
    try { await this._raw(["emu", "kill"], { id, timeoutMs: 15_000 }); } catch { /* fall through to the tree kill */ }
    const child = this._children.get(id);
    if (child) { await sleep(500); if (child.exitCode === null) killTree(child.pid, { sync: true }); this._children.delete(id); }
    this._ports.delete(Number(serial.slice("emulator-".length)));
  }
  async install(id, apkPath) {
    this._serialOf(id);
    if (typeof apkPath !== "string" || !/\.apk$/i.test(apkPath)) throw new DeviceHostError("BAD_ARGS", "install needs a .apk path");
    const r = await this._stageLocal(apkPath, (p) => this.adb(["install", "-r", p], { id, timeoutMs: 300_000 }));
    if (r.code !== 0) throw new DeviceHostError("INSTALL_FAILED", r.stderr.trim() || r.stdout.trim());
    return r;
  }
  async pushFile(id, localPath, remotePath) {
    this._serialOf(id);
    if (typeof remotePath !== "string" || !remotePath.startsWith("/") || /[\0\r\n]/.test(remotePath)) throw new DeviceHostError("BAD_ARGS", "remotePath must be an absolute device path");
    const r = await this._stageLocal(localPath, (p) => this.adb(["push", p, remotePath], { id, timeoutMs: 300_000 }));
    if (r.code !== 0) throw new DeviceHostError("PUSH_FAILED", r.stderr.trim() || r.stdout.trim());
    return r;
  }
  /** P3 fills this in. Signature fixed now: returns the child handle of the device-side scrcpy server. */
  async spawnScrcpyServer(id, _opts = {}) {
    this._serialOf(id);
    throw new DeviceHostError("NOT_IMPLEMENTED", "spawnScrcpyServer lands in P3");
  }
}

export class LocalDeviceHost extends BaseHost {
  kind = "local";
  _run(file, args, opts) { return runArgv(file, args, { ...opts, env: scrubbedDeviceEnv(this.config.env ?? process.env) }); }
  _spawn(file, args) { return spawnArgv(file, args, { env: scrubbedDeviceEnv(this.config.env ?? process.env) }); }
  _portFree(p) {
    // The console port and the adb port (p+1) must both be bindable on loopback.
    const probe = (port) => new Promise((res) => { const sv = net.createServer(); sv.once("error", () => res(false)); sv.listen(port, "127.0.0.1", () => sv.close(() => res(true))); });
    return Promise.all([probe(p), probe(p + 1)]).then(([a, b]) => a && b);
  }
  async _stageLocal(localPath, fn) {
    if (typeof localPath !== "string" || !isAbsolute(localPath) || !existsSync(localPath)) throw new DeviceHostError("BAD_ARGS", "localPath must be an existing absolute file");
    return fn(localPath);
  }
  async sdkPaths() {
    const env = this.config.env ?? process.env;
    const sdkRoot = this.config.sdkRoot ?? env.ANDROID_SDK_ROOT ?? env.ANDROID_HOME ?? join(homedir(), ".vibesquad", "android-sdk");
    const exe = process.platform === "win32" ? ".exe" : "";
    const adb = join(sdkRoot, "platform-tools", `adb${exe}`);
    const emulator = join(sdkRoot, "emulator", `emulator${exe}`);
    const isFile = (p) => { try { return statSync(p).isFile(); } catch { return false; } };
    if (!isFile(adb)) throw new DeviceHostError("SDK_NOT_INSTALLED", `Android SDK not installed: no adb at ${adb}. Set ANDROID_SDK_ROOT or run the SDK installer (P1b).`);
    return { adb, emulator: isFile(emulator) ? emulator : null, sdkRoot };
  }
}

// M6: the ssh staging dir the OWNER configures (VS_DEVICE_REMOTE_STAGE): absolute Windows path, letters/digits . _ - only
// (no spaces, no shell metachars), no `..`. Each upload gets its own random subdir, removed afterwards (L1).
const STAGE_RE = /^[A-Za-z]:\\(?:[A-Za-z0-9._-]+\\)*[A-Za-z0-9._-]+$/;

export class SshDeviceHost extends BaseHost {
  kind = "ssh";
  constructor(alias, config = {}) {
    super(config);
    if (typeof alias !== "string" || !ALIAS_RE.test(alias)) throw new DeviceHostError("BAD_ALIAS", "unsafe ssh alias");
    this.alias = alias;
    if (config.remoteStage) {
      const st = String(config.remoteStage).replace(/[\\/]+$/, "").replace(/\//g, "\\");
      if (!STAGE_RE.test(st) || st.split("\\").includes("..")) throw new DeviceHostError("BAD_STAGE", "VS_DEVICE_REMOTE_STAGE must be an absolute Windows path like C:\\VsStage (letters, digits, . _ - only, no spaces)");
      this._stage = st;
    }
  }
  _ssh(file, args) {
    // `--` ends ssh option parsing, so the alias can never be read as an option. BatchMode: never prompt, never hang.
    return [...(this.config.sshArgs ?? []), "-o", "BatchMode=yes", "--", this.alias, buildRemoteCommand(file, args)];
  }
  _run(file, args, opts) { return runArgv(this.config.sshBin ?? "ssh", this._ssh(file, args), { ...opts, env: scrubbedDeviceEnv(this.config.env ?? process.env) }); }
  _spawn(file, args) { return spawnArgv(this.config.sshBin ?? "ssh", this._ssh(file, args), { env: scrubbedDeviceEnv(this.config.env ?? process.env) }); }
  async _stageLocal(localPath, fn) {
    // Files must exist on the remote box: scp over the same ssh alias (no new port) into a random per-upload subdir, run adb
    // on the staged copy, then remove the subdir whether adb succeeded or not.
    if (!this._stage) throw new DeviceHostError("NO_REMOTE_STAGE", "set VS_DEVICE_REMOTE_STAGE (an absolute Windows dir, e.g. C:\\VsStage, created by the owner) to push or install over ssh");
    if (typeof localPath !== "string" || !isAbsolute(localPath) || !existsSync(localPath)) throw new DeviceHostError("BAD_ARGS", "localPath must be an existing absolute file");
    const name = localPath.split(/[\\/]/).pop().replace(/[^A-Za-z0-9._-]/g, "_") || "file";
    const dir = `${this._stage}\\vs-${randomBytes(8).toString("hex")}`;
    const remote = `${dir}\\${name}`;
    const cleanup = () => this._run("cmd.exe", ["/c", "rmdir", "/s", "/q", dir], { timeoutMs: 20_000 }).catch(() => {});
    try {
      const mk = await this._run("cmd.exe", ["/c", "mkdir", dir], { timeoutMs: 20_000 });
      if (mk.code !== 0) throw new DeviceHostError("STAGE_FAILED", `cannot create staging dir on ${this.alias}: ${mk.stderr.trim().slice(0, 200)}`);
      const r = await runArgv(this.config.scpBin ?? "scp", ["-o", "BatchMode=yes", "--", localPath, `${this.alias}:${remote.replace(/\\/g, "/")}`], { timeoutMs: 300_000, env: scrubbedDeviceEnv(this.config.env ?? process.env) });
      if (r.code !== 0) throw new DeviceHostError("SCP_FAILED", r.stderr.trim());
      return await fn(remote);
    } finally { await cleanup(); }
  }
  async sdkPaths() {
    const root = this.config.sdkRoot;
    if (!root) throw new DeviceHostError("SDK_NOT_INSTALLED", `Android SDK root for ssh host "${this.alias}" is not configured (VS_DEVICE_SDK_ROOT).`);
    const base = root.replace(/[\\/]+$/, "");
    const adb = `${base}\\platform-tools\\adb.exe`, emulator = `${base}\\emulator\\emulator.exe`;
    if (!this._sdkChecked) {
      const r = await this._run(adb, ["version"], { timeoutMs: 20_000 }).catch((e) => ({ code: 1, stderr: e.message, stdout: "" }));
      if (r.code !== 0) throw new DeviceHostError("SDK_NOT_INSTALLED", `Android SDK not usable on ssh host "${this.alias}" at ${adb}: ${String(r.stderr).trim().slice(0, 200)}`);
      this._sdkChecked = true;
    }
    return { adb, emulator, sdkRoot: base };
  }
}

/** config: { host?: "local"|"ssh:<alias>", sdkRoot?, remoteStage?, env?, sshBin?, scpBin? }; unset fields read VS_DEVICE_* env. */
export function createDeviceHost(config = {}) {
  const env = config.env ?? process.env;
  const spec = String(config.host ?? env.VS_DEVICE_HOST ?? "local").trim() || "local";
  const cfg = { ...config, sdkRoot: config.sdkRoot ?? env.VS_DEVICE_SDK_ROOT ?? undefined, remoteStage: config.remoteStage ?? env.VS_DEVICE_REMOTE_STAGE ?? undefined };
  if (spec === "local") return new LocalDeviceHost(cfg);
  if (spec.startsWith("ssh:")) return new SshDeviceHost(spec.slice(4), cfg);
  throw new DeviceHostError("BAD_HOST", `VS_DEVICE_HOST must be local or ssh:<alias>, got "${spec}"`);
}
