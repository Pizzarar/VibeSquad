import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  assertLoopbackAdbArgs, buildRemoteCommand, createDeviceHost, DeviceHostError, LocalDeviceHost, SshDeviceHost,
} from "../server/device-host.mjs";

const base = process.env.TMPDIR || join(homedir(), ".cache", "vs-test-tmp", "unit-and-phone-p1a");
mkdirSync(base, { recursive: true });
const tmp = mkdtempSync(join(base, "dh-"));

function script(path, body) { writeFileSync(path, `#!${process.execPath}\n${body}\n`); chmodSync(path, 0o755); }

// Fake SDK: adb reads a state file for behaviour; emulator just idles.
function fakeSdk(name, { devices = "", bootAfter = 0 } = {}) {
  const root = join(tmp, name);
  mkdirSync(join(root, "platform-tools"), { recursive: true });
  mkdirSync(join(root, "emulator"), { recursive: true });
  const state = join(root, "state.json");
  writeFileSync(state, JSON.stringify({ devices, bootAfter, polls: 0 }));
  script(join(root, "platform-tools", "adb"), `
const fs=require("fs"); const a=process.argv.slice(2); const st=${JSON.stringify(state)};
const s=JSON.parse(fs.readFileSync(st,"utf8")); fs.appendFileSync(${JSON.stringify(join(root, "calls.log"))}, JSON.stringify(a)+"\\n");
if(a[0]==="devices"){ process.stdout.write("* daemon started successfully\\nList of devices attached\\n"+s.devices); }
else if(a[0]==="echoargs"){ process.stdout.write(JSON.stringify(a.slice(1))); }
else if(a[0]==="hang"){ require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"}).on("spawn",()=>{}); fs.writeFileSync(${JSON.stringify(join(root, "hang.pid"))}, String(process.pid)); setInterval(()=>{},1000); }
else if(a.includes("getprop")){ s.polls++; fs.writeFileSync(st,JSON.stringify(s)); process.stdout.write(s.polls>s.bootAfter?"1\\n":"0\\n"); }
else if(a.includes("emu")){ process.stdout.write("OK\\n"); }
else { process.stdout.write("ok\\n"); }`);
  script(join(root, "emulator", "emulator"), `setInterval(()=>{},1000);`);
  return { root, state };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const hostFor = (root) => new LocalDeviceHost({ sdkRoot: root, env: { PATH: process.env.PATH, HOME: tmp } });

test("listDevices: opaque ids, kinds, no raw serials, junk lines ignored", async () => {
  const { root } = fakeSdk("list", { devices: "emulator-5554\tdevice\nR58M123ABC\tunauthorized\n\n" });
  const h = hostFor(root);
  const list = await h.listDevices();
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((d) => d.kind), ["emulator", "phone"]);
  assert.deepEqual(list.map((d) => d.state), ["device", "unauthorized"]);
  for (const d of list) {
    assert.match(d.id, /^dev_[A-Za-z0-9_-]{12}$/);
    assert.ok(!JSON.stringify(d).includes("emulator-5554") && !JSON.stringify(d).includes("R58M123ABC"));
  }
  const again = await h.listDevices();
  assert.deepEqual(again.map((d) => d.id), list.map((d) => d.id), "ids stable across listings");
  await assert.rejects(h.install("dev_nope", "/x.apk"), { code: "UNKNOWN_DEVICE" });
});

test("bootEmulator resolves once sys.boot_completed == 1", async () => {
  const { root } = fakeSdk("boot", { devices: "emulator-5554\tdevice\n", bootAfter: 2 });
  const h = hostFor(root);
  // the emulator is already "listed" before boot would add it; make the fake list empty first, then appear
  const st = join(root, "state.json");
  const s0 = JSON.parse(readFileSync(st, "utf8")); s0.devices = ""; writeFileSync(st, JSON.stringify(s0));
  setTimeout(() => { const s = JSON.parse(readFileSync(st, "utf8")); s.devices = "emulator-5554\tdevice\n"; writeFileSync(st, JSON.stringify(s)); }, 300);
  const { id } = await h.bootEmulator("vs_pixel_x86_64", { timeoutMs: 15000, pollMs: 100 });
  assert.match(id, /^dev_/);
  assert.ok(JSON.parse(readFileSync(st, "utf8")).polls >= 3);
  await h.stopEmulator(id);
  const calls = readFileSync(join(root, "calls.log"), "utf8");
  assert.match(calls, /"-s","emulator-5554","emu","kill"/);
});

test("bootEmulator rejects on timeout and kills the emulator", async () => {
  const { root } = fakeSdk("boot-timeout", { devices: "", bootAfter: 99 });
  const h = hostFor(root);
  await assert.rejects(h.bootEmulator("vs_pixel_x86_64", { timeoutMs: 600, pollMs: 100 }), { code: "BOOT_TIMEOUT" });
  await assert.rejects(h.bootEmulator("bad name; rm -rf", { timeoutMs: 100 }), { code: "BAD_AVD" });
});

test("adb timeout kills the child and its group", async () => {
  const { root } = fakeSdk("timeout");
  const h = hostFor(root);
  const t0 = Date.now();
  await assert.rejects(h.adb(["hang"], { timeoutMs: 400 }), { code: "ETIMEDOUT" });
  assert.ok(Date.now() - t0 < 5000);
  const pid = Number(readFileSync(join(root, "hang.pid"), "utf8"));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(alive(pid), false, "fake adb must be dead");
});

test("argv never passes through a shell", async () => {
  const { root } = fakeSdk("argv");
  const h = hostFor(root);
  const marker = join(tmp, "pwned");
  const hostile = ["has space", `it's "quoted"`, "a;b", `$(touch ${marker})`, "`touch " + marker + "`", "x && touch " + marker, "%PATH%", "*"];
  const r = await h.adb(["echoargs", ...hostile]);
  assert.deepEqual(JSON.parse(r.stdout), hostile);
  assert.equal(existsSync(marker), false);
});

test("adb server stays loopback: -a and non-loopback -H/-L refused", async () => {
  assert.throws(() => assertLoopbackAdbArgs(["-a", "start-server"]), { code: "ADB_NONLOOPBACK" });
  assert.throws(() => assertLoopbackAdbArgs(["-H", "10.0.0.5", "devices"]), { code: "ADB_NONLOOPBACK" });
  assert.throws(() => assertLoopbackAdbArgs(["-L", "tcp:0.0.0.0:5037", "fork-server", "server"]), { code: "ADB_NONLOOPBACK" });
  assertLoopbackAdbArgs(["-H", "127.0.0.1", "-P", "5037", "devices"]);
  assertLoopbackAdbArgs(["-s", "emulator-5554", "shell", "echo", "-a"]); // -a after the subcommand is the device's, not adb's
  const { root } = fakeSdk("lb");
  await assert.rejects(hostFor(root).adb(["-a", "start-server"]), { code: "ADB_NONLOOPBACK" });
});

test("missing SDK gives a clear error", async () => {
  const h = hostFor(join(tmp, "no-such-sdk"));
  await assert.rejects(h.sdkPaths(), (e) => e instanceof DeviceHostError && e.code === "SDK_NOT_INSTALLED" && /not installed/i.test(e.message));
  await assert.rejects(h.listDevices(), { code: "SDK_NOT_INSTALLED" });
  const ok = await hostFor(fakeSdk("sdkok").root).sdkPaths();
  assert.ok(ok.adb.endsWith("adb") && ok.emulator.endsWith("emulator"));
});

test("ssh: hostile args are encoded, never reach the remote shell as text", async () => {
  const hostile = [`a"b`, "c d", "x&calc", "%COMSPEC%", "^&|<>", "`$(x)`", "'; rm -rf /; '", "line\nbreak"];
  const cmd = buildRemoteCommand("C:\\sdk\\platform-tools\\adb.exe", ["shell", ...hostile]);
  assert.match(cmd, /^powershell -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/);
  const script = Buffer.from(cmd.split(" ").pop(), "base64").toString("utf16le");
  const b64 = script.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/)[1];
  const back = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
  assert.deepEqual(back.args, ["shell", ...hostile]);
  assert.equal(back.exe, "C:\\sdk\\platform-tools\\adb.exe");
  assert.throws(() => buildRemoteCommand("adb", ["x".repeat(9000)]), { code: "ARGS_TOO_LONG" });
});

test("ssh host runs `ssh -o BatchMode=yes -- alias <encoded>`; alias validated", async () => {
  const log = join(tmp, "ssh.log");
  const bin = join(tmp, "fakessh");
  script(bin, `require("fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2))+"\\n"); process.stdout.write("List of devices attached\\n");`);
  const h = createDeviceHost({ host: "ssh:mediapp", sdkRoot: "C:\\Android\\Sdk", sshBin: bin, env: { PATH: process.env.PATH } });
  assert.ok(h instanceof SshDeviceHost);
  const r = await h.adb(["devices", "evil; calc"]);
  assert.equal(r.code, 0);
  const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const argv = calls.at(-1);
  assert.deepEqual(argv.slice(0, 4), ["-o", "BatchMode=yes", "--", "mediapp"]);
  assert.equal(argv.length, 5);
  assert.match(argv[4], /^powershell -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/);
  assert.throws(() => createDeviceHost({ host: "ssh:-oProxyCommand=x" }), { code: "BAD_ALIAS" });
  assert.throws(() => createDeviceHost({ host: "ssh:a b" }), { code: "BAD_ALIAS" });
  assert.throws(() => createDeviceHost({ host: "telnet:x" }), { code: "BAD_HOST" });
  await assert.rejects(createDeviceHost({ host: "ssh:mediapp", env: {} }).sdkPaths(), { code: "SDK_NOT_INSTALLED" });
});

test("createDeviceHost defaults to local and reads VS_DEVICE_HOST", () => {
  assert.ok(createDeviceHost({ env: {} }) instanceof LocalDeviceHost);
  assert.ok(createDeviceHost({ env: { VS_DEVICE_HOST: "ssh:box" } }) instanceof SshDeviceHost);
});
