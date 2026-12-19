// DeviceHost (@and phone pane, P1a): where adb / the emulator / scrcpy run, behind one async interface.
// Later blocks (P3 stream, P5 deploy, P6 pairing) call this and never care whether the device is local or over ssh.
// Pick with VS_DEVICE_HOST=local|ssh:<alias> (default local). See docs/lanes/android-app/DEVICE_HOST.md.
//
// Security rules enforced here (not just documented):
//  - argv arrays only, never a shell string (local); the ssh impl encodes args so no shell ever parses them.
//  - the adb server is never started with -a and never bound off loopback: -a / non-loopback -H / -L are refused.
//  - callers get opaque ids; raw serials stay inside the host's id<->serial map.
import { spawn } from "node:child_process";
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

/** Throws when adb args would start the server with -a or bind/talk to a non-loopback address. Exported for tests. */
export function assertLoopbackAdbArgs(args) {
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string" || a.includes("\0"))) {
    throw new DeviceHostError("BAD_ARGS", "adb args must be an array of strings");
  }
  // Global options come before the subcommand; scan until the first non-option token (or a -s/-t value pair).
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-a") throw new DeviceHostError("ADB_NONLOOPBACK", "adb -a (listen on all interfaces) is never allowed");
    if (a === "-H" || a === "-L") {
      const v = String(args[i + 1] ?? "");
      const host = a === "-H" ? v : (v.match(/^tcp:(\[[^\]]*\]|[^:]*)(?::\d+)?$/)?.[1] ?? "");
      if (!LOOPBACK.has(host.toLowerCase())) throw new DeviceHostError("ADB_NONLOOPBACK", `adb ${a} must be loopback, got "${v}"`);
      i++; continue;
    }
    if (a === "-s" || a === "-t" || a === "-P") { i++; continue; }
    if (a.startsWith("-")) continue;
    break;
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

/**
 * ssh quoting choice. The remote login shell is Windows (cmd.exe or PowerShell, we cannot know which), and their quoting
 * rules differ and are both hostile (%VAR%, ^, &, backtick, $, embedded quotes). So we never quote: the argv is JSON,
 * base64-encoded, and sent inside `powershell -EncodedCommand <base64 UTF-16LE script>`. The only characters on the remote
 * command line are [A-Za-z0-9+/=] plus fixed literals, which mean the same in cmd and PowerShell. The script decodes the
 * JSON array and calls the exe with it (`& $exe @args`), so every arg stays data. Exported for tests.
 */
export function buildRemoteCommand(exe, args) {
  const payload = Buffer.from(JSON.stringify({ exe, args }), "utf8").toString("base64");
  const script = `$p = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')) | ConvertFrom-Json; $a = @($p.args); & $p.exe @a; exit $LASTEXITCODE`;
  const enc = Buffer.from(script, "utf16le").toString("base64");
  const cmd = `powershell -NoProfile -NonInteractive -EncodedCommand ${enc}`;
  if (cmd.length > 7500) throw new DeviceHostError("ARGS_TOO_LONG", "remote command would exceed the Windows command-line limit");
  return cmd;
}

class BaseHost {
  constructor(config = {}) {
    this.config = config;
    this._byId = new Map();     // id -> serial (never leaves this object)
    this._bySerial = new Map(); // serial -> id
    this._children = new Map(); // id -> emulator child we started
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
  async adb(args, { timeoutMs = DEFAULT_ADB_TIMEOUT_MS } = {}) {
    assertLoopbackAdbArgs(args);
    const { adb } = await this.sdkPaths();
    return this._run(adb, args, { timeoutMs });
  }
  async listDevices() {
    const r = await this.adb(["devices"]);
    if (r.code !== 0) throw new DeviceHostError("ADB_FAILED", `adb devices failed: ${r.stderr.trim() || r.code}`);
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
  async _getprop(serial, prop) {
    const r = await this.adb(["-s", serial, "shell", "getprop", prop], { timeoutMs: 10_000 });
    return r.code === 0 ? r.stdout.trim() : "";
  }
  async bootEmulator(avdName, { timeoutMs = DEFAULT_BOOT_TIMEOUT_MS, pollMs = 1000, gpu = "swiftshader_indirect" } = {}) {
    if (typeof avdName !== "string" || !AVD_RE.test(avdName)) throw new DeviceHostError("BAD_AVD", "unsafe AVD name");
    if (!["swiftshader_indirect", "host", "auto", "angle_indirect"].includes(gpu)) throw new DeviceHostError("BAD_ARGS", "unsupported gpu mode");
    const { emulator } = await this.sdkPaths();
    if (!emulator) throw new DeviceHostError("SDK_NOT_INSTALLED", "Android SDK emulator is not installed");
    const before = new Set((await this.listDevices()).filter((d) => d.kind === "emulator").map((d) => d.id));
    const child = this._spawn(emulator, ["-avd", avdName, "-no-window", "-no-audio", "-no-boot-anim", "-gpu", gpu]);
    const deadline = Date.now() + timeoutMs;
    const stop = () => killTree(child.pid, { sync: true });
    let id = null;
    try {
      while (Date.now() < deadline) {
        if (child.exitCode !== null) throw new DeviceHostError("EMULATOR_EXITED", `emulator exited with code ${child.exitCode} before boot`);
        if (!id) {
          const fresh = (await this.listDevices()).find((d) => d.kind === "emulator" && !before.has(d.id) && d.state === "device");
          if (fresh) { id = fresh.id; this._children.set(id, child); }
        }
        if (id && (await this._getprop(this._serialOf(id), "sys.boot_completed")) === "1") return { id };
        await new Promise((r) => setTimeout(r, pollMs));
      }
      throw new DeviceHostError("BOOT_TIMEOUT", `emulator ${avdName} did not finish booting within ${timeoutMs}ms`);
    } catch (e) {
      stop(); if (id) this._children.delete(id);
      throw e;
    }
  }
  async stopEmulator(id) {
    const serial = this._serialOf(id);
    if (!serial.startsWith("emulator-")) throw new DeviceHostError("NOT_EMULATOR", "device is not an emulator");
    try { await this.adb(["-s", serial, "emu", "kill"], { timeoutMs: 15_000 }); } catch { /* fall through to the tree kill */ }
    const child = this._children.get(id);
    if (child) { await new Promise((r) => setTimeout(r, 500)); if (child.exitCode === null) killTree(child.pid, { sync: true }); this._children.delete(id); }
  }
  async install(id, apkPath) {
    const serial = this._serialOf(id);
    if (typeof apkPath !== "string" || !/\.apk$/i.test(apkPath)) throw new DeviceHostError("BAD_ARGS", "install needs a .apk path");
    const r = await this._stageLocal(apkPath, (p) => this.adb(["-s", serial, "install", "-r", p], { timeoutMs: 300_000 }));
    if (r.code !== 0) throw new DeviceHostError("INSTALL_FAILED", r.stderr.trim() || r.stdout.trim());
    return r;
  }
  async pushFile(id, localPath, remotePath) {
    const serial = this._serialOf(id);
    if (typeof remotePath !== "string" || !remotePath.startsWith("/") || /[\0\r\n]/.test(remotePath)) throw new DeviceHostError("BAD_ARGS", "remotePath must be an absolute device path");
    const r = await this._stageLocal(localPath, (p) => this.adb(["-s", serial, "push", p, remotePath], { timeoutMs: 300_000 }));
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

export class SshDeviceHost extends BaseHost {
  kind = "ssh";
  constructor(alias, config = {}) {
    super(config);
    if (typeof alias !== "string" || !ALIAS_RE.test(alias)) throw new DeviceHostError("BAD_ALIAS", "unsafe ssh alias");
    this.alias = alias;
  }
  _ssh(file, args) {
    // `--` ends ssh option parsing, so the alias can never be read as an option. BatchMode: never prompt, never hang.
    return [...(this.config.sshArgs ?? []), "-o", "BatchMode=yes", "--", this.alias, buildRemoteCommand(file, args)];
  }
  _run(file, args, opts) { return runArgv(this.config.sshBin ?? "ssh", this._ssh(file, args), { ...opts, env: scrubbedDeviceEnv(this.config.env ?? process.env) }); }
  _spawn(file, args) { return spawnArgv(this.config.sshBin ?? "ssh", this._ssh(file, args), { env: scrubbedDeviceEnv(this.config.env ?? process.env) }); }
  async _stageLocal(localPath, fn) {
    // Files must exist on the remote box: scp over the same ssh alias (no new port), then run adb on the staged copy.
    const stage = this.config.remoteStage;
    if (!stage) throw new DeviceHostError("NO_REMOTE_STAGE", "set VS_DEVICE_REMOTE_STAGE (a remote dir) to push or install over ssh");
    if (typeof localPath !== "string" || !isAbsolute(localPath) || !existsSync(localPath)) throw new DeviceHostError("BAD_ARGS", "localPath must be an existing absolute file");
    const name = `vs-${randomBytes(6).toString("hex")}-${localPath.split(/[\\/]/).pop().replace(/[^A-Za-z0-9._-]/g, "_")}`;
    const remote = `${stage.replace(/[\\/]+$/, "")}/${name}`;
    const r = await runArgv(this.config.scpBin ?? "scp", ["-o", "BatchMode=yes", "--", localPath, `${this.alias}:${remote}`], { timeoutMs: 300_000, env: scrubbedDeviceEnv(this.config.env ?? process.env) });
    if (r.code !== 0) throw new DeviceHostError("SCP_FAILED", r.stderr.trim());
    return fn(remote.replace(/\//g, "\\"));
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
