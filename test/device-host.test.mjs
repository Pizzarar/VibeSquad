import assert from "node:assert/strict";
import test from "node:test";
import { rmSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import net from "node:net";
import * as mod from "../server/device-host.mjs";
const { buildRemoteCommand, createDeviceHost, DeviceHostError, LocalDeviceHost, SshDeviceHost, resetDeviceHostRegistry } = mod;

const base = process.env.TMPDIR || join(homedir(), ".cache", "vs-test-tmp", "unit-and-phone-p1a");
mkdirSync(base, { recursive: true });
const tmp = mkdtempSync(join(base, "dh-"));

function script(path, body) { writeFileSync(path, `#!${process.execPath}\n${body}\n`); chmodSync(path, 0o755); }

// Fake SDK: adb reads state.json; the fake emulator registers itself as emulator-<port> (from -port) like the real one.
function fakeSdk(name, { devices = "", bootAfter = 0, slowPollMs = 0 } = {}) {
  const root = join(tmp, name);
  mkdirSync(join(root, "platform-tools"), { recursive: true });
  mkdirSync(join(root, "emulator"), { recursive: true });
  const state = join(root, "state.json");
  writeFileSync(state, JSON.stringify({ devices, bootAfter, slowPollMs, polls: {} }));
  script(join(root, "platform-tools", "adb"), `
const fs=require("fs"); let a=process.argv.slice(2); const st=${JSON.stringify(state)};
fs.appendFileSync(${JSON.stringify(join(root, "calls.log"))}, JSON.stringify(a)+"\\n");
let serial=null; if(a[0]==="-s"){ serial=a[1]; a=a.slice(2); }
const s=JSON.parse(fs.readFileSync(st,"utf8"));
if(a[0]==="devices"){ process.stdout.write("* daemon started successfully\\nList of devices attached\\n"+s.devices); }
else if(a[0]==="shell"&&a[1]==="echoargs"){ process.stdout.write(JSON.stringify(a.slice(2))); }
else if(a[0]==="shell"&&a[1]==="hang"){ fs.writeFileSync(${JSON.stringify(join(root, "hang.pid"))}, String(process.pid)); setInterval(()=>{},1000); }
else if(a[0]==="shell"&&a[1]==="getprop"){
  s.polls[serial]=(s.polls[serial]||0)+1; fs.writeFileSync(st,JSON.stringify(s));
  const out=s.polls[serial]>s.bootAfter?"1\\n":"0\\n";
  if(s.slowPollMs) setTimeout(()=>process.stdout.write(out), s.slowPollMs); else process.stdout.write(out);
}
else if(a[0]==="forward"){
  const flag=${JSON.stringify(join(root, "fwdfail"))}, rm=${JSON.stringify(join(root, "rmfail"))};
  if(a[1]==="--remove"){ if(fs.existsSync(rm)){process.stderr.write("cannot remove\\n");process.exit(1);} }
  else if(fs.existsSync(flag)){ const n=Number(fs.readFileSync(flag,"utf8")); if(n>0){ fs.writeFileSync(flag,String(n-1)); process.stderr.write("cannot bind listener: Address already in use\\n"); process.exit(1);} }
}
else if(a[0]==="install"){ process.stderr.write("Failure to install on "+serial+" 10.1.2.3:5555\\n"); process.exit(1); }
else if(a[0]==="emu"){ process.stdout.write("OK\\n"); }
else { process.stdout.write("ok\\n"); }`);
  script(join(root, "emulator", "emulator"), `
const fs=require("fs"); const a=process.argv.slice(2); const port=a[a.indexOf("-port")+1];
const st=${JSON.stringify(state)}; const s=JSON.parse(fs.readFileSync(st,"utf8"));
setTimeout(()=>{ const s=JSON.parse(fs.readFileSync(st,"utf8")); s.devices+="emulator-"+port+"\\tdevice\\n"; fs.writeFileSync(st,JSON.stringify(s)); }, 100);
fs.writeFileSync(${JSON.stringify(join(root, "emu-"))}+port+".pid", String(process.pid));
fs.appendFileSync(${JSON.stringify(join(root, "emu-starts.log"))}, Date.now()+" "+port+"\\n");
setInterval(()=>{},1000);`);
  return { root, state, calls: () => readFileSync(join(root, "calls.log"), "utf8") };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const hostFor = (root, extra = {}) => new LocalDeviceHost({ sdkRoot: root, env: { PATH: process.env.PATH, HOME: tmp }, ...extra });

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

test("M3: raw serials and addresses are redacted from adb output and errors", async () => {
  const { root } = fakeSdk("redact", { devices: "R58M123ABC\tdevice\n" });
  const h = hostFor(root);
  const [d] = await h.listDevices();
  const apk = join(tmp, "a.apk"); writeFileSync(apk, "x");
  const raw = await h.shell(d.id, ["echoargs", "R58M123ABC", "emulator-5556", "192.168.1.20:5555"]);
  assert.ok(!/R58M123ABC|emulator-5556|192\.168/.test(raw.stdout) && raw.stdout.includes(d.id));
  await assert.rejects(h.install(d.id, apk), (e) => e.code === "INSTALL_FAILED" && !/R58M123ABC|10\.1\.2\.3|emulator-\d/.test(e.message) && e.message.includes(d.id));
});

test("bootEmulator resolves once sys.boot_completed == 1 on a deterministic emulator-<port>", async () => {
  const { root, state, calls } = fakeSdk("boot", { bootAfter: 2 });
  const h = hostFor(root);
  const { id } = await h.bootEmulator("vs_pixel_x86_64", { timeoutMs: 15000, pollMs: 100 });
  assert.match(id, /^dev_/);
  const polls = Object.values(JSON.parse(readFileSync(state, "utf8")).polls)[0];
  assert.ok(polls >= 3);
  assert.match(calls(), /"-s","emulator-\d+","shell","getprop","sys.boot_completed"/);
  await h.stopEmulator(id);
  assert.match(calls(), /"-s","emulator-\d+","emu","kill"/);
});

test("M4: two parallel boots are serialized and get distinct ids and ports", async () => {
  const { root, state } = fakeSdk("boot2", { bootAfter: 0 });
  const h = hostFor(root);
  const [a, b] = await Promise.all([h.bootEmulator("avd_a", { timeoutMs: 15000, pollMs: 50 }), h.bootEmulator("avd_b", { timeoutMs: 15000, pollMs: 50 })]);
  assert.notEqual(a.id, b.id);
  const devs = JSON.parse(readFileSync(state, "utf8")).devices.trim().split("\n");
  assert.equal(new Set(devs).size, 2);
  for (const d of devs) assert.match(d, /^emulator-\d*[02468]\tdevice$/, "even console port");
  await h.stopEmulator(a.id); await h.stopEmulator(b.id);
});

test("bootEmulator rejects on timeout and kills the emulator", async () => {
  const { root, calls } = fakeSdk("boot-timeout", { bootAfter: 99 });
  const h = hostFor(root);
  await assert.rejects(h.bootEmulator("vs_pixel_x86_64", { timeoutMs: 1200, pollMs: 100 }), { code: "BOOT_TIMEOUT" });
  const pidFile = readdirSync(root).find((f) => f.startsWith("emu-"));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(alive(Number(readFileSync(join(root, pidFile), "utf8"))), false);
  assert.match(calls(), /"emu","kill"/);
  await assert.rejects(h.bootEmulator("bad name; rm -rf", { timeoutMs: 100 }), { code: "BAD_AVD" });
});

test("M5: deadline bounds an in-flight poll; emulator killed mid-poll", async () => {
  const { root, calls } = fakeSdk("boot-midpoll", { bootAfter: 0, slowPollMs: 6000 });
  const h = hostFor(root);
  const t0 = Date.now();
  await assert.rejects(h.bootEmulator("vs_pixel_x86_64", { timeoutMs: 1500, pollMs: 50 }), { code: "BOOT_TIMEOUT" });
  assert.ok(Date.now() - t0 < 5000, `took ${Date.now() - t0}ms`);
  const pidFile = readdirSync(root).find((f) => f.startsWith("emu-"));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(alive(Number(readFileSync(join(root, pidFile), "utf8"))), false);
  assert.match(calls(), /"emu","kill"/);
});

test("adb timeout kills the child and its group", async () => {
  const { root } = fakeSdk("timeout", { devices: "R1\tdevice\n" });
  const h = hostFor(root);
  const [d] = await h.listDevices();
  const t0 = Date.now();
  await assert.rejects(h.shell(d.id, ["hang"], { timeoutMs: 400 }), { code: "ETIMEDOUT" });
  assert.ok(Date.now() - t0 < 5000);
  const pid = Number(readFileSync(join(root, "hang.pid"), "utf8"));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(alive(pid), false, "fake adb must be dead");
});

test("argv never passes through a shell", async () => {
  const { root } = fakeSdk("argv", { devices: "R1\tdevice\n" });
  const h = hostFor(root);
  const [d] = await h.listDevices();
  const marker = join(tmp, "pwned");
  const hostile = ["has space", `it's "quoted"`, "a;b", `$(touch ${marker})`, "`touch " + marker + "`", "x && touch " + marker, "%PATH%", "*"];
  const r = await h.shell(d.id, ["echoargs", ...hostile]);
  assert.deepEqual(JSON.parse(r.stdout), hostile);
  assert.equal(existsSync(marker), false);
});

test("H1: raw adb is private; public surface is typed methods only", async () => {
  const { root } = fakeSdk("surface", { devices: "R1\tdevice\n" });
  const h = hostFor(root);
  const names = new Set();
  for (let o = h; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) for (const n of Object.getOwnPropertyNames(o)) names.add(n);
  const pub = [...names].filter((n) => !n.startsWith("_") && n !== "constructor").sort();
  assert.deepEqual(pub, ["alias", "bootEmulator", "forward", "install", "kind", "listDevices", "pushFile", "removeForward", "sdkPaths", "shell", "spawnScrcpyServer", "stopEmulator", "targetKey"].filter((n) => n !== "alias").sort());
  for (const n of ["adb", "_raw", "run", "reverse", "waitForDevice", "connect", "pair", "tcpip"]) assert.equal(h[n], undefined, n);
  assert.deepEqual(Object.keys(mod).sort(), ["DeviceHostError", "LocalDeviceHost", "SshDeviceHost", "buildRemoteCommand", "createDeviceHost", "resetDeviceHostRegistry"]);
  // wait-for-device <cmd> style smuggling has no entry point: shell argv always follows `-s <serial> shell`
  const [d] = await h.listDevices();
  await h.shell(d.id, ["wait-for-device", "-a", "-H10.0.0.5"]);
  const last = JSON.parse(readFileSync(join(root, "calls.log"), "utf8").trim().split("\n").at(-1));
  assert.deepEqual(last.slice(0, 3), ["-s", "R1", "shell"]);
});

test("H2: forward is host-qualified loopback tcp:localhost:<port> + localabstract; retries collisions; removeForward only own ports", async () => {
  const { root, calls } = fakeSdk("fwd", { devices: "R1\tdevice\n" });
  const h = hostFor(root);
  const [d] = await h.listDevices();
  for (const bad of ["tcp:1234", "localabstract:a b", "localfilesystem:/x", "jdwp:1", "tcp:0", "", "localabstract:x;y"]) {
    await assert.rejects(h.forward(d.id, bad), { code: "BAD_ARGS" }, bad);
  }
  const last = () => JSON.parse(calls().trim().split("\n").at(-1));
  const { localPort } = await h.forward(d.id, "localabstract:scrcpy_abc");
  assert.ok(localPort >= 20000 && localPort < 60000);
  assert.deepEqual(last(), ["-s", "R1", "forward", "--no-rebind", `tcp:localhost:${localPort}`, "localabstract:scrcpy_abc"]);
  assert.ok(!calls().includes('"tcp:0"') && !/"tcp:\d+"/.test(calls()), "never a hostless tcp spec");
  // collision: first two attempts fail, third works
  writeFileSync(join(root, "fwdfail"), "2");
  const again = await h.forward(d.id, "localabstract:scrcpy_abc");
  assert.equal(calls().trim().split("\n").filter((l) => l.includes('"forward","--no-rebind"')).length, 1 + 3);
  writeFileSync(join(root, "fwdfail"), "99");
  await assert.rejects(h.forward(d.id, "localabstract:scrcpy_abc"), { code: "FORWARD_FAILED" });
  writeFileSync(join(root, "fwdfail"), "0");
  await assert.rejects(h.removeForward(d.id, 5037), { code: "BAD_ARGS" });
  // failed remove keeps the port tracked so a retry works
  writeFileSync(join(root, "rmfail"), "1");
  await assert.rejects(h.removeForward(d.id, localPort), { code: "FORWARD_REMOVE_FAILED" });
  writeFileSync(join(root, "rmfail"), "");
  rmSync(join(root, "rmfail"));
  assert.deepEqual(await h.removeForward(d.id, localPort), { ok: true });
  assert.deepEqual(last(), ["-s", "R1", "forward", "--remove", `tcp:localhost:${localPort}`]);
  await assert.rejects(h.removeForward(d.id, localPort), { code: "BAD_ARGS" });
  await assert.rejects(h.forward("dev_nope", "localabstract:x"), { code: "UNKNOWN_DEVICE" });
  assert.ok(again.localPort >= 20000);
});

test("M: redaction replaces whole tokens only (numeric serial does not corrupt ports)", async () => {
  const { root } = fakeSdk("tok", { devices: "1234\tdevice\n" });
  const h = hostFor(root);
  const [d] = await h.listDevices();
  const r = await h.shell(d.id, ["echoargs", "1234", "40123", "x1234", "1234.5", "127.0.0.1:12345"]);
  assert.deepEqual(JSON.parse(r.stdout), [d.id, "40123", "x1234", "1234.5", "<addr>"]);
});

test("M: stopEmulator with a dead child drops the record and sends no emu kill", async () => {
  const { root, calls } = fakeSdk("stopdead", { bootAfter: 0 });
  const h = hostFor(root);
  const { id } = await h.bootEmulator("avd_a", { timeoutMs: 15000, pollMs: 50 });
  const pidFile = readdirSync(root).find((f) => /^emu-\d+\.pid$/.test(f));
  process.kill(Number(readFileSync(join(root, pidFile), "utf8")), "SIGKILL");
  await new Promise((r) => setTimeout(r, 400));
  const before = calls();
  await h.stopEmulator(id);
  assert.equal(calls(), before, "no adb call at all");
  await assert.rejects(h.stopEmulator(id), { code: "NOT_OURS" });
});

test("L: deadline re-checked after port selection, before spawning the emulator", async () => {
  const { root } = fakeSdk("preport", { bootAfter: 0 });
  const h = hostFor(root);
  const orig = net.createServer;
  net.createServer = (...a) => { const sv = orig(...a); const l = sv.listen.bind(sv); sv.listen = (port, host, cb) => l(port, host, () => setTimeout(cb, 700)); return sv; };
  try { await assert.rejects(h.bootEmulator("avd_a", { timeoutMs: 500, pollMs: 50 }), { code: "BOOT_TIMEOUT" }); } finally { net.createServer = orig; }
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(existsSync(join(root, "emu-starts.log")), false, "emulator must not have been spawned");
});

test("M4: two host objects for one target share the boot queue; createDeviceHost shares one instance", async () => {
  resetDeviceHostRegistry();
  const { root } = fakeSdk("shared", { bootAfter: 3 });
  const a = hostFor(root), b = hostFor(root);
  const [x, y] = await Promise.all([a.bootEmulator("avd_a", { timeoutMs: 15000, pollMs: 100 }), b.bootEmulator("avd_b", { timeoutMs: 15000, pollMs: 100 })]);
  const starts = readFileSync(join(root, "emu-starts.log"), "utf8").trim().split("\n").map((l) => l.split(" ").map(Number));
  assert.equal(starts.length, 2);
  assert.notEqual(starts[0][1], starts[1][1], "distinct ports");
  assert.ok(starts[1][0] - starts[0][0] >= 250, `second boot started ${starts[1][0] - starts[0][0]}ms after the first (queued)`);
  await a.stopEmulator(x.id); await b.stopEmulator(y.id);
  resetDeviceHostRegistry();
  const c1 = createDeviceHost({ host: "local", sdkRoot: root, env: { PATH: process.env.PATH } });
  assert.equal(createDeviceHost({ host: "local", sdkRoot: "/elsewhere", env: {} }), c1);
  resetDeviceHostRegistry();
});

test("M4: failed boot sends emu kill only after our emulator registered; never to a stranger's port", async () => {
  const { root, calls } = fakeSdk("nokill", { bootAfter: 0 });
  writeFileSync(join(root, "emulator", "emulator"), `#!${process.execPath}\nprocess.exit(3);\n`); // dies before registering
  const h = hostFor(root);
  await assert.rejects(h.bootEmulator("vs_x", { timeoutMs: 5000, pollMs: 50 }), { code: "EMULATOR_EXITED" });
  assert.doesNotMatch(calls(), /"emu"/);
});

test("missing SDK gives a clear error", async () => {
  const h = hostFor(join(tmp, "no-such-sdk"));
  await assert.rejects(h.sdkPaths(), (e) => e instanceof DeviceHostError && e.code === "SDK_NOT_INSTALLED" && /not installed/i.test(e.message));
  await assert.rejects(h.listDevices(), { code: "SDK_NOT_INSTALLED" });
  const ok = await hostFor(fakeSdk("sdkok").root).sdkPaths();
  assert.ok(ok.adb.endsWith("adb") && ok.emulator.endsWith("emulator"));
});

test("M1: ssh refuses args outside the safe set; safe args round-trip", async () => {
  const hostile = [`a"b`, "c d", "x&calc", "%COMSPEC%", "^&|<>", "`$(x)`", "'; rm -rf /; '", "line\nbreak", "trail\\", "", "C:\\dir\\"];
  for (const h of hostile) assert.throws(() => buildRemoteCommand("C:\\sdk\\adb.exe", ["shell", h]), { code: "ARGS_UNSAFE" }, JSON.stringify(h));
  const good = ["shell", "am", "start", "-n", "com.vibesquad.app/.MainActivity", "/sdcard/a_b-c.apk", "C:\\VsStage\\vs-ab\\x.apk", "127.0.0.1:5555", "tcp:8000"];
  const cmd = buildRemoteCommand("C:\\sdk\\platform-tools\\adb.exe", good);
  assert.match(cmd, /^powershell -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/);
  const script = Buffer.from(cmd.split(" ").pop(), "base64").toString("utf16le");
  const back = JSON.parse(Buffer.from(script.match(/FromBase64String\('([A-Za-z0-9+/=]+)'\)/)[1], "base64").toString("utf8"));
  assert.deepEqual(back.args, good);
  assert.equal(back.exe, "C:\\sdk\\platform-tools\\adb.exe");
  assert.throws(() => buildRemoteCommand("adb", ["x".repeat(9000)]), { code: "ARGS_TOO_LONG" });
});

test("M2: remote script clears adb server env vars before running adb", () => {
  const cmd = buildRemoteCommand("adb.exe", ["devices"]);
  const script = Buffer.from(cmd.split(" ").pop(), "base64").toString("utf16le");
  const clear = script.indexOf("Remove-Item");
  assert.ok(clear >= 0 && clear < script.indexOf("& $p.exe"));
  for (const v of ["ADB_SERVER_SOCKET", "ANDROID_ADB_SERVER_ADDRESS", "ANDROID_ADB_SERVER_PORT"]) assert.ok(script.includes(`Env:${v}`) || script.includes(`,Env:${v}`), v);
});

test("ssh host runs `ssh -o BatchMode=yes -- alias <encoded>`; alias validated", async () => {
  resetDeviceHostRegistry();
  const log = join(tmp, "ssh.log");
  const bin = join(tmp, "fakessh");
  script(bin, `require("fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2))+"\\n"); process.stdout.write("List of devices attached\\n");`);
  const h = createDeviceHost({ host: "ssh:mediapp", sdkRoot: "C:\\Android\\Sdk", sshBin: bin, env: { PATH: process.env.PATH } });
  assert.ok(h instanceof SshDeviceHost);
  const r = await h.listDevices();
  assert.deepEqual(r, []);
  const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const argv = calls.at(-1);
  assert.deepEqual(argv.slice(0, 6), ["-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes", "--", "mediapp"]);
  assert.equal(argv.length, 7);
  assert.match(argv[6], /^powershell -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/);
  assert.throws(() => createDeviceHost({ host: "ssh:-oProxyCommand=x" }), { code: "BAD_ALIAS" });
  assert.throws(() => createDeviceHost({ host: "ssh:a b" }), { code: "BAD_ALIAS" });
  assert.throws(() => createDeviceHost({ host: "telnet:x" }), { code: "BAD_HOST" });
  resetDeviceHostRegistry();
  await assert.rejects(createDeviceHost({ host: "ssh:mediapp", env: {} }).sdkPaths(), { code: "SDK_NOT_INSTALLED" });
});

test("M6/L1: ssh stage dir validated; install uses a random subdir and removes it, success or failure", async () => {
  resetDeviceHostRegistry();
  for (const bad of ["C:\\Stage Dir", "C:\\a;b", "relative\\x", "C:\\a\\..\\b", "C:\\a&b", "\\\\srv\\share"]) {
    assert.throws(() => createDeviceHost({ host: "ssh:mediapp", remoteStage: bad, env: {} }), { code: "BAD_STAGE" }, bad);
  }
  const log = join(tmp, "ssh2.log"), scpLog = join(tmp, "scp2.log");
  const bin = join(tmp, "fakessh2"), scp = join(tmp, "fakescp2");
  script(bin, `require("fs").appendFileSync(${JSON.stringify(log)}, process.argv.slice(-1)[0]+"\\n"); const c=process.argv.slice(-1)[0]; const sc=Buffer.from(c.split(" ").pop(),"base64").toString("utf16le"); const j=JSON.parse(Buffer.from(sc.match(/FromBase64String\\('([^']+)'\\)/)[1],"base64").toString()); if(j.args.includes("install")){process.stderr.write("fail");process.exit(1);} process.stdout.write("List of devices attached\\nR1\\tdevice\\n");`);
  script(scp, `require("fs").appendFileSync(${JSON.stringify(scpLog)}, JSON.stringify(process.argv.slice(2))+"\\n");`);
  const h = createDeviceHost({ host: "ssh:mediapp", sdkRoot: "C:\\Sdk", remoteStage: "C:\\VsStage\\", sshBin: bin, scpBin: scp, env: { PATH: process.env.PATH } });
  const [d] = await h.listDevices();
  const apk = join(tmp, "app.apk"); writeFileSync(apk, "x");
  await assert.rejects(h.install(d.id, apk), { code: "INSTALL_FAILED" });
  const dec = (c) => { const sc = Buffer.from(c.split(" ").pop(), "base64").toString("utf16le"); return JSON.parse(Buffer.from(sc.match(/FromBase64String\('([^']+)'\)/)[1], "base64").toString()); };
  const cmds = readFileSync(log, "utf8").trim().split("\n").map(dec);
  const mk = cmds.find((c) => c.args.includes("mkdir")), rm = cmds.find((c) => c.args.includes("rmdir"));
  assert.ok(mk && rm && mk.args.at(-1) === rm.args.at(-1));
  assert.match(mk.args.at(-1), /^C:\\VsStage\\vs-[0-9a-f]{16}$/);
  assert.match(readFileSync(scpLog, "utf8"), /mediapp:C:\/VsStage\/vs-[0-9a-f]{16}\/app\.apk/);
});

test("M5: boot timeout during the SDK probe is BOOT_TIMEOUT", async () => {
  resetDeviceHostRegistry();
  const bin = join(tmp, "slowssh");
  script(bin, `setInterval(()=>{},1000);`);
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: bin, env: { PATH: process.env.PATH } });
  const t0 = Date.now();
  await assert.rejects(h.bootEmulator("vs_x", { timeoutMs: 700, pollMs: 50 }), { code: "BOOT_TIMEOUT" });
  assert.ok(Date.now() - t0 < 5000);
});

test("L1: install returns stageCleanup ok/failed and warns on failure", async () => {
  resetDeviceHostRegistry();
  const bin = join(tmp, "fakessh3"), scp = join(tmp, "fakescp3");
  script(bin, `const c=process.argv.slice(-1)[0]; const sc=Buffer.from(c.split(" ").pop(),"base64").toString("utf16le"); const j=JSON.parse(Buffer.from(sc.match(/FromBase64String\\('([^']+)'\\)/)[1],"base64").toString()); if(j.args.includes("rmdir")&&require("fs").existsSync(${JSON.stringify(join(tmp, "rmfail"))})) process.exit(1); process.stdout.write("List of devices attached\\nR1\\tdevice\\n");`);
  script(scp, `process.exit(0);`);
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", remoteStage: "C:\\VsStage", sshBin: bin, scpBin: scp, env: { PATH: process.env.PATH } });
  const [d] = await h.listDevices();
  const apk = join(tmp, "l1.apk"); writeFileSync(apk, "x");
  assert.deepEqual(await h.install(d.id, apk), { ok: true, stageCleanup: "ok" });
  writeFileSync(join(tmp, "rmfail"), "1");
  const warns = []; const orig = console.warn; console.warn = (...a) => warns.push(a.join(" "));
  try { assert.deepEqual(await h.install(d.id, apk), { ok: true, stageCleanup: "failed" }); } finally { console.warn = orig; }
  assert.equal(warns.length, 1);
});

test("L: cleanup warning is logged on the thrown (install failed) path too", async () => {
  resetDeviceHostRegistry();
  const bin = join(tmp, "fakessh4"), scp = join(tmp, "fakescp4");
  script(bin, `const c=process.argv.slice(-1)[0]; const sc=Buffer.from(c.split(" ").pop(),"base64").toString("utf16le"); const j=JSON.parse(Buffer.from(sc.match(/FromBase64String\\('([^']+)'\\)/)[1],"base64").toString()); if(j.args.includes("rmdir")) process.exit(1); if(j.args.includes("install")){process.stderr.write("INSTALL_FAILED_X");process.exit(1);} process.stdout.write("List of devices attached\\nR1\\tdevice\\n");`);
  script(scp, `process.exit(0);`);
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", remoteStage: "C:\\VsStage", sshBin: bin, scpBin: scp, env: { PATH: process.env.PATH } });
  const [d] = await h.listDevices();
  const apk = join(tmp, "l2.apk"); writeFileSync(apk, "x");
  const warns = []; const orig = console.warn; console.warn = (...a) => warns.push(a.join(" "));
  try { await assert.rejects(h.install(d.id, apk), (e) => e.code === "INSTALL_FAILED" && e.stageCleanup === "failed"); } finally { console.warn = orig; }
  assert.equal(warns.length, 1);
});

test("createDeviceHost defaults to local and reads VS_DEVICE_HOST", () => {
  assert.ok(createDeviceHost({ env: {} }) instanceof LocalDeviceHost);
  assert.ok(createDeviceHost({ env: { VS_DEVICE_HOST: "ssh:box" } }) instanceof SshDeviceHost);
});
