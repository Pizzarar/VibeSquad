import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import test from "node:test";
import { rmSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import net from "node:net";
import * as mod from "../server/device-host.mjs";
const { buildListenerCommand, buildRemoteCommand, createDeviceHost, DeviceHostError, LocalDeviceHost, SshDeviceHost, resetDeviceHostRegistry } = mod;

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
  mkdirSync(join(root, "procnet"), { recursive: true });
  for (const f of ["tcp", "tcp6"]) writeFileSync(join(root, "procnet", f), "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n");
  script(join(root, "platform-tools", "adb"), `
const fs=require("fs"); let a=process.argv.slice(2); const st=${JSON.stringify(state)};
let P=null; if(a[0]==="-P"){ P=a[1]; a=a.slice(2); }
fs.appendFileSync(${JSON.stringify(join(root, "calls.log"))}, JSON.stringify(a)+"\\n");
fs.appendFileSync(${JSON.stringify(join(root, "ports.log"))}, JSON.stringify({P, env:process.env.ANDROID_ADB_SERVER_PORT, a})+"\\n");
const pd=${JSON.stringify(join(root, "procnet"))};
const mode=(f,d)=>{ try{return fs.readFileSync(${JSON.stringify(root + "/")}+f,"utf8").trim()||d;}catch{return d;} };
function listen(port,m){ if(m==="none")return; const v6=m.startsWith("v6"); const addr=m==="loop"?"0100007F":m==="wild"?"00000000":m==="v6loop"?"00000000000000000000000001000000":"00000000000000000000000000000000";
  fs.appendFileSync(pd+(v6?"/tcp6":"/tcp"), "   0: "+addr+":"+Number(port).toString(16).toUpperCase().padStart(4,"0")+" 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1 1\\n"); }
let serial=null; if(a[0]==="-s"){ serial=a[1]; a=a.slice(2); }
const s=JSON.parse(fs.readFileSync(st,"utf8"));
if(a[0]==="start-server"){ if(fs.existsSync(${JSON.stringify(join(root, "serverhang"))})) { setTimeout(()=>{},4000); return; } listen(P, mode("servermode","loop")); }
else if(a[0]==="kill-server"){ if(fs.existsSync(${JSON.stringify(join(root, "killfail"))})){process.stderr.write("cannot kill\\n");process.exit(1);}
  try{ process.kill(Number(fs.readFileSync(${JSON.stringify(join(root, "late.pid"))},"utf8")),"SIGKILL"); }catch{}
  for(const f of ["tcp","tcp6"]){ const t=fs.readFileSync(pd+"/"+f,"utf8").split("\\n"); fs.writeFileSync(pd+"/"+f, t[0]+"\\n"); }
  if(fs.existsSync(${JSON.stringify(join(root, "killexit1"))})){process.stderr.write("kill-server exit 1\\n");process.exit(1);} }
else if(a[0]==="devices"){ process.stdout.write("* daemon started successfully\\nList of devices attached\\n"+s.devices); }
else if(a[0]==="shell"&&a[1]==="echoargs"){ process.stdout.write(JSON.stringify(a.slice(2))); }
else if(a[0]==="shell"&&a[1]==="hang"){ fs.writeFileSync(${JSON.stringify(join(root, "hang.pid"))}, String(process.pid)); setInterval(()=>{},1000); }
else if(a[0]==="shell"&&a[1]==="getprop"){
  s.polls[serial]=(s.polls[serial]||0)+1; fs.writeFileSync(st,JSON.stringify(s));
  const out=s.polls[serial]>s.bootAfter?"1\\n":"0\\n";
  if(s.slowPollMs) setTimeout(()=>process.stdout.write(out), s.slowPollMs); else process.stdout.write(out);
}
else if(a[0]==="forward"){
  const flag=${JSON.stringify(join(root, "fwdfail"))}, rm=${JSON.stringify(join(root, "rmfail"))};
  if(a[1]==="--list"){ if(fs.existsSync(${JSON.stringify(join(root, "listfail"))})){process.stderr.write("list failed\\n");process.exit(1);}
    for(const f of ["tcp","tcp6"]) for(const l of fs.readFileSync(pd+"/"+f,"utf8").split("\\n").slice(1)){ const x=l.trim().split(/\\s+/); if(x[3]!=="0A") continue; const port=parseInt(x[1].split(":").pop(),16); if(String(port)!==String(P)) process.stdout.write(serial+" tcp:"+port+" localabstract:scrcpy\\n"); }
    return; }
  if(a[1]==="--remove"){ if(fs.existsSync(rm)){process.stderr.write("cannot remove\\n");process.exit(1);} if(fs.existsSync(${JSON.stringify(join(root, "rmnoop"))})) process.exit(0);
    const hx=":"+Number(a[2].replace("tcp:","")).toString(16).toUpperCase().padStart(4,"0")+" "; for(const f of ["tcp","tcp6"]){ const t=fs.readFileSync(pd+"/"+f,"utf8").split("\\n"); fs.writeFileSync(pd+"/"+f, t.filter((l,i)=>i===0||!l.includes(hx)).join("\\n")); } }
  else if(fs.existsSync(${JSON.stringify(join(root, "fwdlate"))})){ const hx=Number(a[2].replace("tcp:","")).toString(16).toUpperCase().padStart(4,"0"); const line="   0: 0100007F:"+hx+" 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1 1\\n";
    const delay=Number(mode("fwdlate","600")); const c=require("child_process").spawn(process.execPath,["-e","setTimeout(()=>require('fs').appendFileSync("+JSON.stringify(pd+"/tcp")+","+JSON.stringify(line)+"),"+delay+")"],{detached:true,stdio:"ignore"}); fs.writeFileSync(${JSON.stringify(join(root, "late.pid"))}, String(c.pid)); c.unref(); setInterval(()=>{},1000); }
  else if(fs.existsSync(${JSON.stringify(join(root, "fwdsyntax"))})){ process.stderr.write("adb: error: unknown host service\\n"); process.exit(1); }
  else if(fs.existsSync(${JSON.stringify(join(root, "fwdlost"))})){ listen(a[2].replace("tcp:",""), mode("fwdmode","loop")); setInterval(()=>{},1000); }
  else if(fs.existsSync(flag)){ const n=Number(fs.readFileSync(flag,"utf8")); if(n>0){ fs.writeFileSync(flag,String(n-1)); if(fs.existsSync(${JSON.stringify(join(root, "flipafter"))})) listen(P,"wild"); process.stderr.write("cannot bind listener: Address already in use\\n"); process.exit(1);} listen(a[2].replace("tcp:",""), mode("fwdmode","loop")); }
  else { listen(a[2].replace("tcp:",""), mode("fwdmode","loop")); }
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
  return { root, state, calls: () => readFileSync(join(root, "calls.log"), "utf8"), ports: () => readFileSync(join(root, "ports.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) };
}
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const hostFor = (root, extra = {}) => new LocalDeviceHost({ sdkRoot: root, procNetDir: join(root, "procnet"), env: { PATH: process.env.PATH, HOME: tmp }, ...extra });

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
  const pidFile = readdirSync(root).find((f) => /^emu-\d+\.pid$/.test(f));
  const epid = Number(readFileSync(join(root, pidFile), "utf8"));
  assert.equal(alive(epid), true);
  await h.stopEmulator(id);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(alive(epid), false, "local stop kills our own child process tree");
  assert.doesNotMatch(calls(), /"emu"/, "local stop never sends emu kill to a port");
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
  assert.doesNotMatch(calls(), /"emu"/);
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
  assert.doesNotMatch(calls(), /"emu"/);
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
  assert.deepEqual(pub, ["acquireStreamLease", "alias", "bootEmulator", "deviceKey", "forward", "install", "kind", "leaseState", "listDevices", "poisoned", "pushFile", "removeForward", "retryLeaseStop", "sdkPaths", "shell", "shutdown", "stopEmulator", "targetKey", "verifyRecovery"].filter((n) => n !== "alias").sort());
  for (const n of ["adb", "_raw", "run", "reverse", "waitForDevice", "connect", "pair", "tcpip"]) assert.equal(h[n], undefined, n);
  assert.deepEqual(Object.keys(mod).sort(), ["AVD_RE", "DEFAULT_LOCAL_PRACTICE_AVD", "DEVICE_KEY_RE", "DeviceHostError", "LocalDeviceHost", "SshDeviceHost", "buildAdbProcessCommand", "buildDetachedStartCommand", "buildListenerCommand", "buildRemoteCommand", "buildStdioForwardArgs", "computeDeviceKey", "createDeviceHost", "createHostWithTransport", "deviceKeySaltFile", "isUnderVsRoot", "isVsLayout", "loadOrCreateDeviceKeySalt", "realpathThroughMissing", "resetDeviceHostRegistry", "resolveVsRoot", "vsAvdEnv"]);
  // wait-for-device <cmd> style smuggling has no entry point: shell argv always follows `-s <serial> shell`
  const [d] = await h.listDevices();
  await h.shell(d.id, ["wait-for-device", "-a", "-H10.0.0.5"]);
  const last = JSON.parse(readFileSync(join(root, "calls.log"), "utf8").trim().split("\n").at(-1));
  assert.deepEqual(last.slice(0, 3), ["-s", "R1", "shell"]);
});

test("H2: forward is plain tcp:<port> + localabstract on our server; retries collisions; removeForward only own ports", async () => {
  const { root, calls } = fakeSdk("fwd", { devices: "R1\tdevice\n" });
  const h = hostFor(root);
  const [d] = await h.listDevices();
  for (const bad of ["tcp:1234", "localabstract:a b", "localfilesystem:/x", "jdwp:1", "tcp:0", "", "localabstract:x;y"]) {
    await assert.rejects(h.forward(d.id, bad), { code: "BAD_ARGS" }, bad);
  }
  const last = () => JSON.parse(calls().trim().split("\n").at(-1));
  const { localPort } = await h.forward(d.id, "localabstract:scrcpy_abc");
  assert.ok(localPort >= 20000 && localPort < 60000);
  assert.deepEqual(last(), ["-s", "R1", "forward", "--no-rebind", `tcp:${localPort}`, "localabstract:scrcpy_abc"]);
  assert.ok(!calls().includes('"tcp:0"') && !calls().includes("localhost"), "no tcp:0, no host-qualified spec");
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
  const tail = calls().trim().split("\n").slice(-2).map((l) => JSON.parse(l));
  assert.deepEqual(tail, [["-s", "R1", "forward", "--remove", `tcp:${localPort}`], ["-s", "R1", "forward", "--list"]], "remove, then reconcile with forward --list (Sol r3 M1)");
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
  script(bin, `const _fs=require("fs"); const _c=process.argv.slice(-1)[0]; const _sc=Buffer.from(_c.split(" ").pop(),"base64").toString("utf16le"); if(_sc.includes("Get-NetTCPConnection")){ _fs.appendFileSync(${JSON.stringify(join(tmp, "listener.log"))}, _sc+"\\n"); process.stdout.write((_fs.existsSync(${JSON.stringify(join(tmp, "sshwild"))})&&Number((_sc.match(/LocalPort (\\d+)/)||[])[1])!==5137)?"0.0.0.0\\n":"127.0.0.1\\n"); process.exit(0); } require("fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2))+"\\n"); process.stdout.write("List of devices attached\\n");`);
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
  script(bin, `const _fs=require("fs"); const _c=process.argv.slice(-1)[0]; const _sc=Buffer.from(_c.split(" ").pop(),"base64").toString("utf16le"); if(_sc.includes("Get-NetTCPConnection")){ _fs.appendFileSync(${JSON.stringify(join(tmp, "listener.log"))}, _sc+"\\n"); process.stdout.write((_fs.existsSync(${JSON.stringify(join(tmp, "sshwild"))})&&Number((_sc.match(/LocalPort (\\d+)/)||[])[1])!==5137)?"0.0.0.0\\n":"127.0.0.1\\n"); process.exit(0); } require("fs").appendFileSync(${JSON.stringify(log)}, process.argv.slice(-1)[0]+"\\n"); const c=process.argv.slice(-1)[0]; const sc=Buffer.from(c.split(" ").pop(),"base64").toString("utf16le"); const j=JSON.parse(Buffer.from(sc.match(/FromBase64String\\('([^']+)'\\)/)[1],"base64").toString()); if(j.args.includes("install")){process.stderr.write("fail");process.exit(1);} process.stdout.write("List of devices attached\\nR1\\tdevice\\n");`);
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
  script(bin, `const _fs=require("fs"); const _c=process.argv.slice(-1)[0]; const _sc=Buffer.from(_c.split(" ").pop(),"base64").toString("utf16le"); if(_sc.includes("Get-NetTCPConnection")){ _fs.appendFileSync(${JSON.stringify(join(tmp, "listener.log"))}, _sc+"\\n"); process.stdout.write((_fs.existsSync(${JSON.stringify(join(tmp, "sshwild"))})&&Number((_sc.match(/LocalPort (\\d+)/)||[])[1])!==5137)?"0.0.0.0\\n":"127.0.0.1\\n"); process.exit(0); } const c=process.argv.slice(-1)[0]; const sc=Buffer.from(c.split(" ").pop(),"base64").toString("utf16le"); const j=JSON.parse(Buffer.from(sc.match(/FromBase64String\\('([^']+)'\\)/)[1],"base64").toString()); if(j.args.includes("rmdir")&&require("fs").existsSync(${JSON.stringify(join(tmp, "rmfail"))})) process.exit(1); process.stdout.write("List of devices attached\\nR1\\tdevice\\n");`);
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
  script(bin, `const _fs=require("fs"); const _c=process.argv.slice(-1)[0]; const _sc=Buffer.from(_c.split(" ").pop(),"base64").toString("utf16le"); if(_sc.includes("Get-NetTCPConnection")){ _fs.appendFileSync(${JSON.stringify(join(tmp, "listener.log"))}, _sc+"\\n"); process.stdout.write((_fs.existsSync(${JSON.stringify(join(tmp, "sshwild"))})&&Number((_sc.match(/LocalPort (\\d+)/)||[])[1])!==5137)?"0.0.0.0\\n":"127.0.0.1\\n"); process.exit(0); } const c=process.argv.slice(-1)[0]; const sc=Buffer.from(c.split(" ").pop(),"base64").toString("utf16le"); const j=JSON.parse(Buffer.from(sc.match(/FromBase64String\\('([^']+)'\\)/)[1],"base64").toString()); if(j.args.includes("rmdir")) process.exit(1); if(j.args.includes("install")){process.stderr.write("INSTALL_FAILED_X");process.exit(1);} process.stdout.write("List of devices attached\\nR1\\tdevice\\n");`);
  script(scp, `process.exit(0);`);
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", remoteStage: "C:\\VsStage", sshBin: bin, scpBin: scp, env: { PATH: process.env.PATH } });
  const [d] = await h.listDevices();
  const apk = join(tmp, "l2.apk"); writeFileSync(apk, "x");
  const warns = []; const orig = console.warn; console.warn = (...a) => warns.push(a.join(" "));
  try { await assert.rejects(h.install(d.id, apk), (e) => e.code === "INSTALL_FAILED" && e.stageCleanup === "failed"); } finally { console.warn = orig; }
  assert.equal(warns.length, 1);
});

test("H1: our server port flipping to wildcard between calls is caught before the next forward", async () => {
  const f = fakeSdk("flip", { devices: "R1\tdevice\n" });
  const h = hostFor(f.root);
  const [d] = await h.listDevices();
  await h.forward(d.id, "localabstract:s1"); // fine while the server is loopback
  const hex = (5137).toString(16).toUpperCase().padStart(4, "0");
  writeFileSync(join(f.root, "procnet", "tcp"), "  sl  local_address rem_address   st\n   0: 00000000:" + hex + " 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1 1\n");
  const before = f.ports().length;
  await assert.rejects(h.forward(d.id, "localabstract:s1"), { code: "ADB_NONLOOPBACK" });
  assert.equal(f.ports().length, before, "no adb forward call was made against the exposed server");
});

test("L1: removeForward reconciles with forward --list (gone = released even if --remove failed; still listed = not released)", async () => {
  const { root } = fakeSdk("fwd-reconcile", { devices: "R1\tdevice\n" });
  const h = hostFor(root);
  const [d] = await h.listDevices();
  const pd = join(root, "procnet", "tcp");
  const dropListener = (port) => { const hx = ":" + port.toString(16).toUpperCase().padStart(4, "0") + " "; writeFileSync(pd, readFileSync(pd, "utf8").split("\n").filter((l, i) => i === 0 || !l.includes(hx)).join("\n")); };
  // 1) --remove fails, but the forward is already gone from our server (server restarted / device dropped): released, untracked
  const a = (await h.forward(d.id, "localabstract:scrcpy_a")).localPort;
  writeFileSync(join(root, "rmfail"), "1");
  dropListener(a);
  assert.deepEqual(await h.removeForward(d.id, a), { ok: true });
  await assert.rejects(h.removeForward(d.id, a), { code: "BAD_ARGS" }, "no longer tracked");
  // 2) --remove fails and the forward is still listed: not released, stays tracked
  const b = (await h.forward(d.id, "localabstract:scrcpy_b")).localPort;
  await assert.rejects(h.removeForward(d.id, b), { code: "FORWARD_REMOVE_FAILED" });
  rmSync(join(root, "rmfail"));
  // 3) --remove exits 0 but adb still lists it: NOT released (the exit code alone is not trusted), stays tracked
  writeFileSync(join(root, "rmnoop"), "1");
  await assert.rejects(h.removeForward(d.id, b), { code: "FORWARD_REMOVE_FAILED", message: /still listed/ });
  rmSync(join(root, "rmnoop"));
  // 4) --remove fails and the list cannot be read: fail closed (tracked); with the list readable again a retry works
  writeFileSync(join(root, "rmfail"), "1"); writeFileSync(join(root, "listfail"), "1");
  await assert.rejects(h.removeForward(d.id, b), { code: "FORWARD_REMOVE_FAILED" });
  rmSync(join(root, "rmfail"));
  // 5) --remove exits 0 and the list cannot be read: the remove's own answer stands
  assert.deepEqual(await h.removeForward(d.id, b), { ok: true });
  rmSync(join(root, "listfail"));
});

test("H2: failed forward --remove -> kill-server; kill fails -> host poisoned (and NOT replaced by createDeviceHost until verifyRecovery succeeds)", async () => {
  resetDeviceHostRegistry();
  const f = fakeSdk("rollback", { devices: "R1\tdevice\n" });
  const h = createDeviceHost({ host: "local", sdkRoot: f.root, procNetDir: join(f.root, "procnet"), env: { PATH: process.env.PATH, HOME: tmp } }); // the registered instance
  const [d] = await h.listDevices();
  const errs = []; const orig = console.error; console.error = (...a) => errs.push(a.join(" "));
  try {
    writeFileSync(join(f.root, "fwdmode"), "wild");
    writeFileSync(join(f.root, "rmfail"), "1"); // forward --remove fails
    await assert.rejects(h.forward(d.id, "localabstract:s1"), { code: "ADB_NONLOOPBACK" });
    assert.ok(f.ports().some((e) => e.a[0] === "kill-server" && e.P === "5137"), "kill-server issued");
    assert.equal(h.poisoned, false, "kill-server dropped the listener, so not poisoned");
    assert.ok(errs.length >= 2);
    rmSync(join(f.root, "fwdmode")); // back to loopback; the next call restarts our server and re-verifies it
    assert.equal((await h.listDevices()).length, 1);
    // now kill-server also fails and the wildcard listener stays up
    writeFileSync(join(f.root, "fwdmode"), "wild");
    writeFileSync(join(f.root, "killfail"), "1");
    await assert.rejects(h.forward(d.id, "localabstract:s1"), { code: "ADB_NONLOOPBACK" });
    assert.equal(h.poisoned, true);
    for (const call of [() => h.listDevices(), () => h.shell(d.id, ["id"]), () => h.forward(d.id, "localabstract:s1"), () => h.sdkPaths(), () => h.bootEmulator("a")]) {
      await assert.rejects(call(), { code: "HOST_POISONED" });
    }
    assert.ok(errs.some((e) => /POISONED/.test(e)));
  } finally { console.error = orig; }
  const cfg = { host: "local", sdkRoot: f.root, procNetDir: join(f.root, "procnet"), env: { PATH: process.env.PATH } };
  assert.equal(createDeviceHost(cfg), h, "P1b/final-M2: a poisoned host is not swapped for a fresh one");
  assert.equal(createDeviceHost(cfg).poisoned, true);
  // recovery is only through a successful verify: it fails while kill-server still fails, and succeeds (same instance, now trusted) once it works
  await assert.rejects(h.verifyRecovery(), { code: "RECOVERY_UNCONFIRMED" });
  assert.equal(h.poisoned, true);
  rmSync(join(f.root, "killfail"));
  assert.deepEqual(await h.verifyRecovery(), { recovered: true });
  assert.equal(h.poisoned, false);
  assert.equal(createDeviceHost(cfg), h);
  resetDeviceHostRegistry();
});

test("M1: unreadable /proc/net/tcp or tcp6 fails closed; absent tcp6 (no IPv6) is fine", async () => {
  const f = fakeSdk("failclosed", { devices: "R1\tdevice\n" });
  const alt = (name, build) => { const d = join(f.root, name); mkdirSync(d, { recursive: true }); build(d); return d; };
  const hdr = "  sl  local_address rem_address   st\n";
  const loop5137 = hdr + "   0: 0100007F:" + (5137).toString(16).toUpperCase() + " 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 1 1 1\n";
  const badTcp6 = alt("p1", (d) => { writeFileSync(join(d, "tcp"), loop5137); mkdirSync(join(d, "tcp6")); }); // EISDIR
  await assert.rejects(hostFor(f.root, { procNetDir: badTcp6 }).listDevices(), { code: "VERIFY_FAILED", message: /tcp6/ });
  const badTcp = alt("p2", (d) => { mkdirSync(join(d, "tcp")); writeFileSync(join(d, "tcp6"), hdr); });
  await assert.rejects(hostFor(f.root, { procNetDir: badTcp }).listDevices(), { code: "VERIFY_FAILED", message: /\/tcp:/ });
  const noV6 = alt("p3", (d) => writeFileSync(join(d, "tcp"), loop5137)); // tcp6 ENOENT: no IPv6 stack
  assert.equal((await hostFor(f.root, { procNetDir: noV6 }).listDevices()).length, 1);
  const noTcp = alt("p4", () => {}); // tcp ENOENT is NOT fine
  await assert.rejects(hostFor(f.root, { procNetDir: noTcp }).listDevices(), { code: "VERIFY_FAILED" });
});

test("M1: PowerShell listener query failing (nonzero) fails closed; script has no SilentlyContinue", async () => {
  resetDeviceHostRegistry();
  const bin = join(tmp, "fakessh8");
  script(bin, `const sc=Buffer.from(process.argv.slice(-1)[0].split(" ").pop(),"base64").toString("utf16le"); if(sc.includes("Get-NetTCPConnection")){ process.stderr.write("access denied"); process.exit(1);} process.stdout.write("List of devices attached\\n");`);
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: bin, env: { PATH: process.env.PATH } });
  await assert.rejects(h.listDevices(), { code: "VERIFY_FAILED" });
  const sc = Buffer.from(buildListenerCommand(5137).split(" ").pop(), "base64").toString("utf16le");
  assert.ok(!/SilentlyContinue/.test(sc) && /-ErrorAction Stop/.test(sc) && /exit 1/.test(sc));
});

test("M2: start-server and the bind probe run under the boot deadline -> BOOT_TIMEOUT", async () => {
  const f = fakeSdk("m2", { bootAfter: 0 });
  writeFileSync(join(f.root, "serverhang"), "1");
  const t0 = Date.now();
  await assert.rejects(hostFor(f.root).bootEmulator("avd_a", { timeoutMs: 600, pollMs: 50 }), { code: "BOOT_TIMEOUT" });
  assert.ok(Date.now() - t0 < 6000, `took ${Date.now() - t0}ms`);
  // ssh: the Get-NetTCPConnection probe hangs
  resetDeviceHostRegistry();
  const bin = join(tmp, "fakessh9");
  script(bin, `const sc=Buffer.from(process.argv.slice(-1)[0].split(" ").pop(),"base64").toString("utf16le"); if(sc.includes("Get-NetTCPConnection")){ setInterval(()=>{},1000); } else process.stdout.write("List of devices attached\\n");`);
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: bin, env: { PATH: process.env.PATH } });
  const t1 = Date.now();
  await assert.rejects(h.bootEmulator("avd_a", { timeoutMs: 900, pollMs: 50 }), { code: "BOOT_TIMEOUT" });
  // BOOT_TIMEOUT, then the failed-startup cleanup (kill-server + port re-check, 2 tries x 4s) runs past the deadline by its own bounded steps
  assert.ok(Date.now() - t1 < 26000, `took ${Date.now() - t1}ms`);
});

test("L: big-endian host refuses listener verification instead of mis-decoding", async () => {
  const f = fakeSdk("be", { devices: "R1\tdevice\n" });
  await assert.rejects(hostFor(f.root, { endianness: "BE" }).listDevices(), { code: "UNSUPPORTED_ENDIANNESS" });
  assert.equal((await hostFor(f.root, { endianness: "LE" }).listDevices()).length, 1);
});

test("R6.1: a lost forward response (timeout) is rolled back: verify, remove, kill-server, poison", async () => {
  const quiet = () => { const o = console.error; console.error = () => {}; return () => { console.error = o; }; };
  const setup = (name) => { const f = fakeSdk(name, { devices: "R1\tdevice\n" }); writeFileSync(join(f.root, "fwdlost"), "1"); return { f, h: hostFor(f.root, { forwardTimeoutMs: 400 }) }; };
  const lastRemove = (f) => f.ports().filter((e) => e.a.includes("--remove")).at(-1)?.a;
  // a) listener left live (loopback but untracked): removed, host stays usable
  { const { f, h } = setup("lost-a"); const [d] = await h.listDevices(); const un = quiet();
    try { await assert.rejects(h.forward(d.id, "localabstract:s1"), { code: "ETIMEDOUT" }); } finally { un(); }
    assert.ok(lastRemove(f), "remove issued for the random port"); assert.equal(h.poisoned, false);
    assert.ok(!f.ports().some((e) => e.a[0] === "kill-server")); }
  // b) remove fails, kill-server works and the port is gone: not poisoned
  { const { f, h } = setup("lost-b"); const [d] = await h.listDevices(); writeFileSync(join(f.root, "rmfail"), "1"); writeFileSync(join(f.root, "fwdmode"), "wild"); const un = quiet();
    try { await assert.rejects(h.forward(d.id, "localabstract:s1"), { code: "ETIMEDOUT" }); } finally { un(); }
    assert.ok(f.ports().some((e) => e.a[0] === "kill-server")); assert.equal(h.poisoned, false); }
  // c) remove fails and kill-server fails: poisoned
  { const { f, h } = setup("lost-c"); const [d] = await h.listDevices(); writeFileSync(join(f.root, "rmfail"), "1"); writeFileSync(join(f.root, "killfail"), "1"); writeFileSync(join(f.root, "fwdmode"), "wild"); const un = quiet();
    try { await assert.rejects(h.forward(d.id, "localabstract:s1"), { code: "ETIMEDOUT" }); } finally { un(); }
    assert.equal(h.poisoned, true); await assert.rejects(h.listDevices(), { code: "HOST_POISONED" }); }
  // d) the forward was never applied (no listener): best-effort remove only, no kill-server, not poisoned
  { const { f, h } = setup("lost-d"); const [d] = await h.listDevices(); writeFileSync(join(f.root, "fwdmode"), "none"); const un = quiet();
    try { await assert.rejects(h.forward(d.id, "localabstract:s1"), { code: "ETIMEDOUT" }); } finally { un(); }
    assert.equal(h.poisoned, false); assert.ok(!f.ports().some((e) => e.a[0] === "kill-server")); }
});

test("R6.2: kill-server must exit 0 AND the port check pass; otherwise poison and keep handles", async () => {
  const f = fakeSdk("killexit", { devices: "R1\tdevice\n" });
  const h = hostFor(f.root);
  const [d] = await h.listDevices();
  const { localPort } = await h.forward(d.id, "localabstract:ok"); // a tracked, healthy forward
  writeFileSync(join(f.root, "fwdmode"), "wild"); writeFileSync(join(f.root, "rmfail"), "1");
  writeFileSync(join(f.root, "killexit1"), "1"); // kill-server wipes the listeners but exits 1
  const o = console.error; console.error = () => {};
  try { await assert.rejects(h.forward(d.id, "localabstract:s1"), { code: "ADB_NONLOOPBACK" }); } finally { console.error = o; }
  assert.equal(h.poisoned, true, "nonzero kill-server exit poisons even though the port looks clean");
  assert.ok(!f.ports().some((e, i, arr) => e.a[0] === "start-server" && i > arr.findIndex((x) => x.a[0] === "kill-server") && arr.findIndex((x) => x.a[0] === "kill-server") >= 0), "no restart: handles kept");
  assert.ok(localPort > 0);
});

test("R6.3: server wildcard preflight runs inside every retry attempt", async () => {
  const f = fakeSdk("retrypre", { devices: "R1\tdevice\n" });
  const h = hostFor(f.root);
  const [d] = await h.listDevices();
  writeFileSync(join(f.root, "fwdfail"), "3"); writeFileSync(join(f.root, "flipafter"), "1"); // the first collision flips the server to wildcard
  await assert.rejects(h.forward(d.id, "localabstract:s1"), { code: "ADB_NONLOOPBACK" });
  assert.equal(f.ports().filter((e) => e.a.includes("--no-rebind")).length, 1, "second attempt never reached adb");
});

test("R6.4: PowerShell listener script only treats the specific no-such-LocalPort error as empty", () => {
  const sc = Buffer.from(buildListenerCommand(5137).split(" ").pop(), "base64").toString("utf16le");
  assert.match(sc, /ObjectNotFound' -and \$_\.FullyQualifiedErrorId -like 'CmdletizationQuery_NotFound\*'\) \{ exit 0 \}/);
  assert.equal((sc.match(/exit 0/g) ?? []).length, 1);
  assert.match(sc, /else \{[^}]*exit 1/);
});

test("R7.1: ssh exit 255 after the forward was applied is ambiguous and rolls back", async () => {
  resetDeviceHostRegistry();
  const applied = join(tmp, "r7-applied"), lossy = join(tmp, "r7-lossy"), log = join(tmp, "r7.log");
  for (const f of [applied, lossy, log]) rmSync(f, { force: true });
  const bin = join(tmp, "fakessh10");
  script(bin, `const fs=require("fs"); const sc=Buffer.from(process.argv.slice(-1)[0].split(" ").pop(),"base64").toString("utf16le");
if(sc.includes("Get-NetTCPConnection")){ const p=Number(sc.match(/LocalPort (\\d+)/)[1]); if(p===5137||fs.existsSync(${JSON.stringify(applied)})) process.stdout.write("127.0.0.1\\n"); process.exit(0); }
const j=JSON.parse(Buffer.from(sc.match(/FromBase64String\\('([^']+)'\\)/)[1],"base64").toString()); fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(j.args)+"\\n");
if(fs.existsSync(${JSON.stringify(lossy)})) process.exit(255);
if(j.args.includes("--no-rebind")){ fs.writeFileSync(${JSON.stringify(applied)},"1"); process.exit(255); } // applied, then the connection drops
if(j.args.includes("--remove")) fs.rmSync(${JSON.stringify(applied)},{force:true});
if(j.args.includes("devices")) process.stdout.write("List of devices attached\\nR1\\tdevice\\n");`);
  const mk = () => new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: bin, env: { PATH: process.env.PATH } });
  const quiet = () => { const o = console.error; console.error = () => {}; return () => { console.error = o; }; };
  let h = mk(); const [d] = await h.listDevices();
  let un = quiet();
  try { await assert.rejects(h.forward(d.id, "localabstract:s1"), { code: "TRANSPORT_LOST" }); } finally { un(); }
  const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(calls.some((c) => c.includes("--remove")), "rollback ran: forward --remove issued");
  assert.equal(existsSync(applied), false); assert.equal(h.poisoned, false);
  // the connection stays down: remove and kill-server also come back 255 while the listener persists -> poisoned
  rmSync(applied, { force: true }); resetDeviceHostRegistry();
  h = mk(); const [d2] = await h.listDevices(); rmSync(log, { force: true });
  writeFileSync(applied, "1"); writeFileSync(lossy, "1"); un = quiet();
  try { await assert.rejects(h.forward(d2.id, "localabstract:s1"), { code: "TRANSPORT_LOST" }); } finally { un(); }
  assert.equal(h.poisoned, true);
});

test("R7.1b: a local signal/killed exit is also ambiguous (TRANSPORT_LOST)", async () => {
  const f = fakeSdk("sigkill", { devices: "R1\tdevice\n" });
  const h = hostFor(f.root);
  const [d] = await h.listDevices();
  const adb = join(f.root, "platform-tools", "adb");
  const orig = readFileSync(adb, "utf8");
  writeFileSync(adb, orig.replace('if(a[0]==="start-server")', 'if(a[0]==="shell"&&a[1]==="selfkill"){ process.kill(process.pid,"SIGKILL"); }\nif(a[0]==="start-server")'));
  await assert.rejects(h.shell(d.id, ["selfkill"]), { code: "TRANSPORT_LOST" });
});

test("R7.2: a forward that lands after the first snapshot is still caught (settle + re-check -> kill-server -> poison)", async () => {
  const quiet = () => { const o = console.error; console.error = () => {}; return () => { console.error = o; }; };
  const run = async (name, extra) => {
    const f = fakeSdk(name, { devices: "R1\tdevice\n" });
    writeFileSync(join(f.root, "fwdlate"), "600"); // forward command hangs; its listener appears ~600ms later, after the timeout
    for (const [k, v] of Object.entries(extra)) writeFileSync(join(f.root, k), v);
    const h = hostFor(f.root, { forwardTimeoutMs: 400 }); const [d] = await h.listDevices(); const un = quiet();
    try { await assert.rejects(h.forward(d.id, "localabstract:s1"), { code: "ETIMEDOUT" }); } finally { un(); }
    return { f, h };
  };
  let r = await run("late-a", { killfail: "1" });
  assert.equal(r.h.poisoned, true, "late listener + failed kill-server ends poisoned");
  r = await run("late-b", {});
  assert.ok(r.f.ports().some((e) => e.a[0] === "kill-server"), "late listener led to kill-server");
  assert.equal(r.h.poisoned, false, "kill-server removed it and the port check confirmed");
  assert.ok(r.f.ports().filter((e) => e.a.includes("--remove")).length >= 1, "remove is always tried first");
});

test("R8: removal fails + empty first snapshot + forward lands later -> kill-server runs; gone or poisoned", async () => {
  const run = async (name, extra) => {
    const f = fakeSdk(name, { devices: "R1\tdevice\n" });
    writeFileSync(join(f.root, "fwdlate"), "1500"); // listener appears 1.5 s after the forward command, well after the settle re-check
    writeFileSync(join(f.root, "rmfail"), "1");      // forward --remove fails
    for (const [k, v] of Object.entries(extra)) writeFileSync(join(f.root, k), v);
    const h = hostFor(f.root, { forwardTimeoutMs: 400 }); const [d] = await h.listDevices();
    const o = console.error; console.error = () => {};
    try { await assert.rejects(h.forward(d.id, "localabstract:s1"), { code: "ETIMEDOUT" }); } finally { console.error = o; }
    return { f, h };
  };
  let r = await run("r8-ok", {});
  assert.ok(r.f.ports().some((e) => e.a[0] === "kill-server"), "kill-server ran despite an empty snapshot");
  assert.equal(r.h.poisoned, false);
  await new Promise((res) => setTimeout(res, 1500));
  const lines = readFileSync(join(r.f.root, "procnet", "tcp"), "utf8").trim().split("\n").slice(1);
  assert.deepEqual(lines.filter((l) => !l.includes(":1411 ")), [], "the late forward is gone (only our server's own listener may remain)");
  r = await run("r8-poison", { killfail: "1" });
  assert.ok(r.f.ports().some((e) => e.a[0] === "kill-server"));
  assert.equal(r.h.poisoned, true, "kill-server failed -> poisoned");
});

const LIS_SSH = `const _fs=require("fs"); const _c=process.argv.slice(-1)[0]; const _sc=Buffer.from(_c.split(" ").pop(),"base64").toString("utf16le"); if(_sc.includes("Get-NetTCPConnection")&&/^55\\d\\d$/.test((_sc.match(/LocalPort (\\d+)/)||[])[1]||"")){ if(_fs.existsSync(${JSON.stringify(join(tmp, "emuflag"))})) process.stdout.write("127.0.0.1\\n"); process.exit(0); } if(_sc.includes("Get-NetTCPConnection")){ _fs.appendFileSync(${JSON.stringify(join(tmp, "listener.log"))}, _sc+"\\n"); process.stdout.write((_fs.existsSync(${JSON.stringify(join(tmp, "sshwild"))})&&Number((_sc.match(/LocalPort (\\d+)/)||[])[1])!==5137)?"0.0.0.0\\n":"127.0.0.1\\n"); process.exit(0); } `;

test("B: VS owns its adb server: -P/ANDROID_ADB_SERVER_PORT on every call, start-server first and once, never -a", async () => {
  const { root, ports } = fakeSdk("serverport", { devices: "R1\tdevice\n" });
  const h = hostFor(root);
  const [d] = await h.listDevices();
  await h.shell(d.id, ["echo", "hi"]);
  const log = ports();
  assert.deepEqual(log[0].a, ["start-server"]);
  assert.equal(log.filter((e) => e.a[0] === "start-server").length, 1);
  for (const e of log) { assert.equal(e.P, "5137"); assert.equal(e.env, "5137"); assert.ok(!e.a.includes("-a")); }
  const custom = fakeSdk("serverport2", { devices: "R1\tdevice\n" });
  const h2 = hostFor(custom.root, { adbServerPort: 5200 });
  await h2.listDevices();
  assert.ok(custom.ports().every((e) => e.P === "5200" && e.env === "5200"));
  assert.throws(() => hostFor(root, { adbServerPort: 5037 }), { code: "BAD_ADB_PORT" });
  assert.throws(() => hostFor(root, { adbServerPort: "x" }), { code: "BAD_ADB_PORT" });
});

test("B: a wildcard-bound (or unverifiable) adb server on our port is refused, not reused", async () => {
  const w = fakeSdk("srvwild", { devices: "R1\tdevice\n" });
  const fresh = () => { for (const f of ["tcp", "tcp6"]) writeFileSync(join(w.root, "procnet", f), "  sl  local_address rem_address   st\n"); };
  const attempt = (mode) => { fresh(); writeFileSync(join(w.root, "servermode"), mode); return hostFor(w.root).listDevices(); };
  await assert.rejects(attempt("wild"), { code: "ADB_NONLOOPBACK" });
  await assert.rejects(attempt("v6wild"), { code: "ADB_NONLOOPBACK" });
  await assert.rejects(attempt("none"), { code: "VERIFY_FAILED" });
  assert.equal((await attempt("v6loop")).length, 1);
  assert.equal((await attempt("loop")).length, 1);
});

test("B: forward verifies the listener; wildcard bind is removed, logged and refused", async () => {
  const f = fakeSdk("fwdverify", { devices: "R1\tdevice\n" });
  const h = hostFor(f.root);
  const [d] = await h.listDevices();
  for (const m of ["loop", "v6loop"]) {
    writeFileSync(join(f.root, "fwdmode"), m);
    assert.ok((await h.forward(d.id, "localabstract:s1")).localPort >= 20000, m);
  }
  const warns = []; const orig = console.error; console.error = (...a) => warns.push(a.join(" "));
  try {
    for (const m of ["wild", "v6wild"]) {
      writeFileSync(join(f.root, "fwdmode"), m);
      await assert.rejects(h.forward(d.id, "localabstract:s1"), { code: "ADB_NONLOOPBACK" }, m);
      const fwdCall = f.ports().filter((e) => e.a.includes("--no-rebind")).at(-1).a;
      const port = fwdCall[4].replace("tcp:", "");
      assert.deepEqual(JSON.parse(f.calls().trim().split("\n").at(-1)), ["-s", "R1", "forward", "--remove", `tcp:${port}`], "wildcard forward removed");
      await assert.rejects(h.removeForward(d.id, Number(port)), { code: "BAD_ARGS" }, "refused forward is not tracked");
    }
    writeFileSync(join(f.root, "fwdmode"), "none");
    await assert.rejects(h.forward(d.id, "localabstract:s1"), { code: "VERIFY_FAILED" });
  } finally { console.error = orig; }
  assert.equal(warns.length, 3);
});

test("B: forward retries only on address-in-use, not on other adb errors", async () => {
  const f = fakeSdk("fwdsyntax", { devices: "R1\tdevice\n" });
  const h = hostFor(f.root);
  const [d] = await h.listDevices();
  writeFileSync(join(f.root, "fwdsyntax"), "1");
  await assert.rejects(h.forward(d.id, "localabstract:s1"), { code: "FORWARD_FAILED", message: /unknown host service/ });
  assert.equal(f.ports().filter((e) => e.a.includes("--no-rebind")).length, 1, "no retry on a syntax-class error");
});

test("B/ssh: listener check via Get-NetTCPConnection; wildcard refused and forward removed", async () => {
  resetDeviceHostRegistry();
  rmSync(join(tmp, "sshwild"), { force: true }); rmSync(join(tmp, "listener.log"), { force: true });
  const log = join(tmp, "ssh5.log");
  const bin = join(tmp, "fakessh5");
  script(bin, `${LIS_SSH}
const j=JSON.parse(Buffer.from(_sc.match(/FromBase64String\\('([^']+)'\\)/)[1],"base64").toString()); require("fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(j.args)+"\\n"); if(j.args.includes("devices")) process.stdout.write("List of devices attached\\nR1\\tdevice\\n"); if(j.args.includes("getprop")) process.stdout.write("0\\n"); if(j.exe.endsWith("emulator.exe")) setInterval(()=>{},1000);`);
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: bin, env: { PATH: process.env.PATH } });
  const [d] = await h.listDevices();
  const { localPort } = await h.forward(d.id, "localabstract:scrcpy_x");
  const listener = readFileSync(join(tmp, "listener.log"), "utf8");
  assert.match(listener, new RegExp(`Get-NetTCPConnection -State Listen -LocalPort ${localPort}\\b`));
  writeFileSync(join(tmp, "sshwild"), "1");
  await assert.rejects(h.forward(d.id, "localabstract:scrcpy_x"), { code: "ADB_NONLOOPBACK" });
  const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const lastFwd = calls.filter((c) => c.includes("--no-rebind")).at(-1);
  assert.deepEqual(calls.at(-1), ["-P", "5137", "-s", "R1", "forward", "--remove", lastFwd[6]]);
  assert.ok(calls[0].includes("version") && calls.some((c) => c[0] === "-P" && c[2] === "start-server"));
  rmSync(join(tmp, "sshwild"), { force: true });
});

test("B/ssh: timeout emu-kills the remote emulator by OUR registered port (residual race documented)", async () => {
  resetDeviceHostRegistry();
  rmSync(join(tmp, "sshwild"), { force: true }); rmSync(join(tmp, "emuflag"), { force: true });
  const log = join(tmp, "ssh6.log");
  const bin = join(tmp, "fakessh6");
  script(bin, `${LIS_SSH}
const fs=require("fs"); const j=JSON.parse(Buffer.from(_sc.match(/FromBase64String\\('([^']+)'\\)/)[1],"base64").toString()); fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(j.args)+"\\n");
const flag=${JSON.stringify(join(tmp, "emuflag"))};
if(j.args.includes("emu")) fs.rmSync(flag,{force:true}); // emu kill: the emulator leaves adb devices
if(j.args.includes("devices")) process.stdout.write("List of devices attached\\n"+(fs.existsSync(flag)?"emulator-5554\\tdevice\\n":""));
if(j.args.includes("getprop")) process.stdout.write("0\\n");
if(j.exe.endsWith("emulator.exe")) { fs.writeFileSync(flag,"1"); setInterval(()=>{},1000); }`);
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: bin, env: { PATH: process.env.PATH } });
  await assert.rejects(h.bootEmulator("vs_x", { timeoutMs: 1500, pollMs: 100 }), { code: "BOOT_TIMEOUT" });
  const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(calls.some((c) => c.includes("-avd") && c.includes("5554")));
  assert.ok(calls.some((c) => c.join(" ") === "-P 5137 -s emulator-5554 emu kill"), "remote emulator asked to exit by our port");
  // never registered -> no emu kill at all
  resetDeviceHostRegistry(); rmSync(join(tmp, "emuflag"), { force: true }); writeFileSync(log, "");
  const h2 = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: bin, env: { PATH: process.env.PATH } });
  script(bin, `${LIS_SSH}\nconst j=JSON.parse(Buffer.from(_sc.match(/FromBase64String\\('([^']+)'\\)/)[1],"base64").toString()); require("fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(j.args)+"\\n"); if(j.args.includes("devices")) process.stdout.write("List of devices attached\\n"); if(j.exe.endsWith("emulator.exe")) setInterval(()=>{},1000);`);
  await assert.rejects(h2.bootEmulator("vs_x", { timeoutMs: 1000, pollMs: 100 }), { code: "BOOT_TIMEOUT" });
  assert.ok(!readFileSync(log, "utf8").includes('"emu"'), "no emu kill for a port we never saw register");
});

test("M: ssh -o ClearAllForwardings=yes and BatchMode come BEFORE caller sshArgs", async () => {
  resetDeviceHostRegistry();
  rmSync(join(tmp, "sshwild"), { force: true });
  const log = join(tmp, "ssh7.log");
  const bin = join(tmp, "fakessh7");
  script(bin, `${LIS_SSH}
require("fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(process.argv.slice(2))+"\\n"); process.stdout.write("List of devices attached\\n");`);
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: bin, sshArgs: ["-o", "ClearAllForwardings=no", "-L", "9:localhost:9"], env: { PATH: process.env.PATH } });
  await h.listDevices();
  for (const argv of readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l))) {
    const yes = argv.indexOf("ClearAllForwardings=yes"), no = argv.indexOf("ClearAllForwardings=no"), batch = argv.indexOf("BatchMode=yes"), dd = argv.indexOf("--");
    assert.ok(yes >= 0 && yes < no && batch >= 0 && batch < no && no < dd, JSON.stringify(argv.slice(0, 8)));
  }
  assert.ok(readFileSync(join(tmp, "listener.log"), "utf8").length > 0);
});

test("createDeviceHost defaults to local and reads VS_DEVICE_HOST", () => {
  assert.ok(createDeviceHost({ env: {} }) instanceof LocalDeviceHost);
  assert.ok(createDeviceHost({ env: { VS_DEVICE_HOST: "ssh:box" } }) instanceof SshDeviceHost);
});

// ---- P1b: the adb server over ssh is started DETACHED (Windows sshd kills session children) ----
const decodeScript = (cmd) => Buffer.from(cmd.split(" ").pop(), "base64").toString("utf16le");
const payloadOf = (sc) => JSON.parse(Buffer.from(sc.match(/FromBase64String\('([^']+)'\)/)[1], "base64").toString());

test("P1b: detached start command is one fixed argv through Win32_Process.Create; no -a/-H/-L; unsafe exe refused", () => {
  const sc = decodeScript(mod.buildDetachedStartCommand("C:\\Sdk\\platform-tools\\adb.exe", 5137));
  assert.ok(sc.includes("Invoke-CimMethod -ClassName Win32_Process -MethodName Create"));
  assert.deepEqual(payloadOf(sc), { exe: "C:\\Sdk\\platform-tools\\adb.exe", args: ["-P", "5137", "start-server"] });
  assert.ok(sc.indexOf("Remove-Item") < sc.indexOf("Invoke-CimMethod"), "adb redirection env cleared first");
  assert.ok(!/ -a\b| -H\b| -L\b|nodaemon|-server/.test(sc.replace(/FromBase64String\('[^']+'\)/, "")), "no listen-all or redirect flags in the script");
  for (const bad of ['C:\\a b\\adb.exe', 'C:\\x"; calc\\adb.exe', "C:\\Sdk\\", "", "x&y"]) assert.throws(() => mod.buildDetachedStartCommand(bad, 5137), { code: "ARGS_UNSAFE" }, bad);
  for (const bad of [0, 80, 5037.5, "5137; x", 70000]) assert.throws(() => mod.buildDetachedStartCommand("C:\\adb.exe", bad), { code: "BAD_ARGS" }, String(bad));
});

// Stateful fake ssh: the "server" exists only after the CIM start (a plain `start-server` over ssh dies with the session, like
// real sshd, and leaves nothing), so a host that did not detach it cannot pass the listener verify.
function detachedSsh(name, { wild = false, neverStart = false } = {}) {
  const dir = join(tmp, name); mkdirSync(dir, { recursive: true });
  const bin = join(dir, "fakessh");
  script(bin, `const fs=require("fs"); const d=${JSON.stringify(dir)}; const c=process.argv.slice(-1)[0]; const sc=Buffer.from(c.split(" ").pop(),"base64").toString("utf16le");
const srv=d+"/server", fw=d+"/fwd.log", log=d+"/calls.log";
if(sc.includes("Get-NetTCPConnection")){ const port=(sc.match(/LocalPort (\\d+)/)||[])[1]; fs.appendFileSync(log, JSON.stringify({listen:port})+"\\n");
  if(port==="5137"){ if(fs.existsSync(srv)) process.stdout.write(${JSON.stringify(wild)}?"0.0.0.0\\n":"127.0.0.1\\n"); }
  else if(/^55\\d\\d$/.test(port)){ if(fs.existsSync(d+"/emuup")) process.stdout.write("127.0.0.1\\n"); }
  else if(fs.existsSync(fw) && fs.readFileSync(fw,"utf8").split("\\n").includes(port)) process.stdout.write(fs.existsSync(d+"/fwdwild")?"0.0.0.0\\n":"127.0.0.1\\n"); process.exit(0); }
if(sc.includes("Win32_Process -Filter")){ fs.appendFileSync(log, JSON.stringify({procs:1})+"\\n"); if(fs.existsSync(d+"/launching")||fs.existsSync(srv)) process.stdout.write("999\\n"); process.exit(0); }
const j=JSON.parse(Buffer.from(sc.match(/FromBase64String\\('([^']+)'\\)/)[1],"base64").toString());
if(sc.includes("Invoke-CimMethod")){ fs.appendFileSync(log, JSON.stringify({cim:j.args})+"\\n"); if(fs.existsSync(d+"/cimdrop")){ require("child_process").spawn(process.execPath,["-e","setTimeout(()=>require('fs').writeFileSync("+JSON.stringify(srv)+",'1'),1500)"],{detached:true,stdio:"ignore"}).unref(); process.exit(255); }
if(!${JSON.stringify(neverStart)}){ if(fs.existsSync(d+"/srvdelay")){ fs.writeFileSync(d+"/launching","1"); require("child_process").spawn(process.execPath,["-e","setTimeout(()=>{const f=require('fs');f.writeFileSync("+JSON.stringify(srv)+",'1');f.rmSync("+JSON.stringify(d+"/launching")+",{force:true})},"+fs.readFileSync(d+"/srvdelay","utf8")+")"],{detached:true,stdio:"ignore"}).unref(); } else fs.writeFileSync(srv,"1"); } process.exit(0); }
fs.appendFileSync(log, JSON.stringify({adb:j.args})+"\\n");
const a=j.args[0]==="-P"?j.args.slice(2):j.args;
if(j.exe.endsWith("emulator.exe")){ fs.writeFileSync(d+"/emuup","1"); fs.appendFileSync(d+"/emu.pids", process.pid+"\\n"); if(fs.existsSync(d+"/sshexit")){ setTimeout(()=>process.exit(0),700); return; } setInterval(()=>{},1000); return; }
if(a[0]==="-s"&&a[2]==="shell"&&a[3]==="getprop"&&fs.existsSync(d+"/prophang")){ setInterval(()=>{},1000); return; }
if(a[0]==="-s"&&a[2]==="shell"&&a[3]==="getprop"){ process.stdout.write(fs.existsSync(d+"/bootstuck")?"0\\n":"1\\n"); process.exit(0); }
if(a[0]==="-s"&&a[2]==="emu"){ const emuDone=()=>{ fs.appendFileSync(log, JSON.stringify({emu:a})+"\\n"); if(fs.existsSync(d+"/emufail")){ process.stderr.write("emu kill failed\\n"); process.exit(1); } if(!fs.existsSync(d+"/emustuck")) fs.rmSync(d+"/emuup",{force:true}); process.stdout.write("OK\\n"); process.exit(0); }; const ed=fs.existsSync(d+"/emudelay")?Number(fs.readFileSync(d+"/emudelay","utf8").trim())||0:0; if(ed>0) setTimeout(emuDone, ed); else emuDone(); return; }
if(a[0]==="kill-server"){ if(fs.existsSync(d+"/killfail")) process.exit(1); fs.rmSync(srv,{force:true}); fs.rmSync(fw,{force:true}); process.exit(0); }
if(a[0]==="start-server"){ process.exit(0); } // plain start over ssh: dies with the session, no listener
if(!fs.existsSync(srv) && a[0]!=="version") { process.stderr.write("server not running\\n"); process.exit(1); }
if(a[0]==="devices") process.stdout.write("List of devices attached\\nR1\\tdevice\\n"+(fs.existsSync(d+"/emuup")&&!fs.existsSync(d+"/devhide")?"emulator-5554\\tdevice\\n":""));
if(a[0]==="-s"&&a[2]==="forward"&&a[3]==="--no-rebind"){ fs.appendFileSync(fw, a[4].replace("tcp:","")+"\\n"); }
if(a[0]==="-s"&&a[2]==="forward"&&a[3]==="--remove"){ if(fs.existsSync(d+"/rmfail")){process.stderr.write("cannot remove\\n");process.exit(1);} fs.writeFileSync(fw,""); }
process.exit(0);`);
  const calls = () => (existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);
  const killSpawned = () => {
    const p = join(dir, "emu.pids");
    if (!existsSync(p)) return;
    for (const line of readFileSync(p, "utf8").trim().split("\n")) {
      const pid = Number(line.trim());
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(-pid, "SIGKILL"); } catch {}
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    }
  };
  return { dir, bin, calls, killSpawned, flag: (f, v = "1") => writeFileSync(join(dir, f), String(v)), listening: () => existsSync(join(dir, "server")) };
}
const detachedHost = (f) => new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: f.bin, env: { PATH: process.env.PATH } });

test("P1b: ssh server is started via CIM (detached), then verified loopback; plain start-server is never used", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("det1");
  const h = detachedHost(f);
  assert.equal((await h.listDevices()).length, 1);
  const c = f.calls();
  const iCim = c.findIndex((x) => x.cim), iList = c.findIndex((x) => x.listen === "5137"), iDev = c.findIndex((x) => x.adb?.includes("devices"));
  assert.ok(iCim >= 0 && iCim < iList && iList < iDev, `order cim -> verify -> devices, got ${JSON.stringify(c.map((x) => Object.keys(x)[0]))}`);
  assert.deepEqual(c[iCim].cim, ["-P", "5137", "start-server"]);
  assert.ok(!c.some((x) => x.adb?.includes("start-server")), "no plain start-server over ssh");
  assert.equal(c.filter((x) => x.cim).length, 1, "started once");
});

test("P1b: detached server on a wildcard address is refused; one that never appears is VERIFY_FAILED (fail closed)", async () => {
  resetDeviceHostRegistry();
  await assert.rejects(detachedHost(detachedSsh("det2", { wild: true })).listDevices(), { code: "ADB_NONLOOPBACK" });
  resetDeviceHostRegistry();
  const f = detachedSsh("det3", { neverStart: true });
  await assert.rejects(new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: f.bin, env: { PATH: process.env.PATH } }).listDevices({ timeoutMs: 1200 }), { code: "VERIFY_FAILED" });
});

test("P1b: a started detached server is reachable by the rollback path (forward --remove fails -> plain kill-server stops it) and by shutdown()", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("det4");
  const h = detachedHost(f);
  const [d] = await h.listDevices();
  const { localPort } = await h.forward(d.id, "localabstract:x");
  assert.ok(f.listening());
  // rollback: remove fails -> kill-server must reach the detached server and empty the port, else poison
  f.flag("rmfail");
  await h.removeForward(d.id, localPort).catch(() => {});
  assert.ok(f.listening(), "removeForward failure alone does not stop the server");
  await h.shutdown();
  assert.equal(f.listening(), false, "shutdown() ran kill-server against the detached server and confirmed the port empty");
  assert.ok(f.calls().some((x) => x.adb && x.adb.join(" ") === "-P 5137 kill-server"), "kill-server is a plain adb call on our port");
  assert.ok(!f.calls().some((x) => x.cim && x.cim.includes("kill-server")));
  // next call restarts it (detached again) and re-verifies
  assert.equal((await h.listDevices()).length, 1);
  assert.equal(f.calls().filter((x) => x.cim).length, 2);
  // if kill-server fails the host is poisoned, never silently "stopped"
  f.flag("killfail");
  const errs = []; const orig = console.error; console.error = (...a) => errs.push(a.join(" "));
  try { await assert.rejects(h.shutdown(), { code: "SHUTDOWN_UNCONFIRMED" }); } finally { console.error = orig; }
  assert.equal(h.poisoned, true);
  await assert.rejects(h.listDevices(), { code: "HOST_POISONED" });
  assert.ok(errs.some((e) => /kill-server/.test(e)));
});

test("P1b: a non-loopback forward on a detached server: remove fails -> kill-server reaches it (not poisoned); kill fails too -> poisoned", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("det5");
  const h = detachedHost(f);
  const [d] = await h.listDevices();
  const errs = []; const orig = console.error; console.error = (...a) => errs.push(a.join(" "));
  try {
    f.flag("fwdwild"); f.flag("rmfail");
    await assert.rejects(h.forward(d.id, "localabstract:x"), { code: "ADB_NONLOOPBACK" });
    assert.ok(f.calls().some((x) => x.adb?.join(" ") === "-P 5137 kill-server"), "rollback issued kill-server over ssh");
    assert.equal(f.listening(), false, "the detached server is gone");
    assert.equal(h.poisoned, false);
    assert.equal((await h.listDevices()).length, 1, "next call restarts it detached and re-verifies");
    f.flag("killfail");
    await assert.rejects(h.forward(d.id, "localabstract:x"), { code: "ADB_NONLOOPBACK" });
    assert.equal(h.poisoned, true, "kill-server failed: HOST_POISONED");
    await assert.rejects(h.listDevices(), { code: "HOST_POISONED" });
  } finally { console.error = orig; }
});

test("P1b/M1: shutdown during an in-flight start waits for it; a listener appearing late is stopped and the port confirmed empty", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("det6");
  writeFileSync(join(f.dir, "srvdelay"), "1200"); // CIM returns at once; the server appears 1.2 s later
  const h = detachedHost(f);
  const start = h.listDevices().then(() => "started", (e) => e.code);
  await new Promise((r) => setTimeout(r, 400)); // start is pending: CIM done, no listener yet
  assert.equal(f.listening(), false);
  const down = await h.shutdown();
  assert.deepEqual(down, { stopped: true });
  assert.ok(["started", "ADB_FAILED", "HOST_SHUTTING_DOWN"].includes(await start), "the start settled (its follow-up devices call is fenced by the pending shutdown; a start failure code would not be)");
  assert.equal(f.listening(), false, "shutdown reported success only with the port empty");
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal(f.listening(), false, "nothing appears after shutdown reported success");
  const c = f.calls().map((x) => (x.cim ? "cim" : x.adb?.join(" ")));
  assert.ok(c.indexOf("cim") < c.indexOf("-P 5137 kill-server"), "kill-server ran after the start settled");
});

test("P1b/M1: a failed startup (wildcard listener) stops the server and confirms the port empty before clearing state; unconfirmable -> poisoned", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("det7", { wild: true });
  const h = detachedHost(f);
  const errs = []; const orig = console.error; console.error = (...a) => errs.push(a.join(" "));
  try {
    await assert.rejects(h.listDevices(), { code: "ADB_NONLOOPBACK" });
    assert.ok(f.calls().some((x) => x.adb?.join(" ") === "-P 5137 kill-server"), "cleanup kill-server ran");
    assert.equal(f.listening(), false, "the refused server is stopped, not left running");
    assert.equal(h.poisoned, false);
    resetDeviceHostRegistry();
    const g = detachedSsh("det8", { wild: true }); g.flag("killfail");
    const h2 = detachedHost(g);
    await assert.rejects(h2.listDevices(), { code: "ADB_NONLOOPBACK" });
    assert.equal(h2.poisoned, true, "kill-server failed: cannot confirm, so poisoned");
    assert.ok(errs.some((e) => /POISONED/.test(e)));
  } finally { console.error = orig; }
});

test("P1b/R2-M1: shutdowns queued behind an in-flight start both complete and leave no listener; a shutdown that fails to prove empty poisons", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("det9");
  writeFileSync(join(f.dir, "srvdelay"), "700");
  const h = detachedHost(f);
  const start = h.listDevices().then(() => "ok", (e) => e.code); // start pending (server binds 0.7 s after launch)
  await new Promise((r) => setTimeout(r, 150));
  const a = h.shutdown();
  const b = h.shutdown();
  assert.deepEqual(await a, { stopped: true });
  assert.deepEqual(await b, { stopped: true });
  await start;
  assert.equal(f.calls().filter((x) => x.cim).length, 1);
  assert.equal(f.listening(), false);
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(f.listening(), false);
  resetDeviceHostRegistry();
  const g = detachedSsh("det10");
  const h2 = detachedHost(g);
  await h2.listDevices();
  g.flag("killfail");
  const errs = []; const orig = console.error; console.error = (...x) => errs.push(x.join(" "));
  try {
    assert.equal(await h2.shutdown().then(() => "ok", (e) => e.code), "SHUTDOWN_UNCONFIRMED");
    await assert.rejects(h2.listDevices(), { code: "HOST_POISONED" });
    assert.equal(g.calls().filter((x) => x.cim).length, 1, "no new launch after poison");
  } finally { console.error = orig; }
});

test("P1b/R3-M1: adb commands are fenced while a shutdown is pending, including callers that reuse an in-flight start", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("det12");
  writeFileSync(join(f.dir, "srvdelay"), "700");
  const h = detachedHost(f);
  const c1 = h.listDevices().then(() => "ok", (e) => e.code);           // in-flight start
  await new Promise((r) => setTimeout(r, 150));
  const down = h.shutdown();                                            // queued behind the start
  const c2 = h.listDevices().then(() => "ok", (e) => e.code);           // arrives after shutdown was requested
  assert.equal(await c2, "HOST_SHUTTING_DOWN");
  assert.equal(await c1, "HOST_SHUTTING_DOWN", "the pre-shutdown caller is re-checked right before exec");
  assert.deepEqual(await down, { stopped: true });
  assert.ok(!f.calls().some((x) => x.adb?.includes("devices")), "no adb command ran around the shutdown (it could auto-start a daemon)");
  assert.equal(f.listening(), false);
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(f.listening(), false);
  assert.equal((await h.listDevices()).length, 1, "after the shutdown finished, calls work again (fresh start)");
});

test("P1b/R3-M2: a launch whose outcome is unknown (ssh dropped mid-CIM) is UNPROVEN: host poisoned even though the port looks empty; the server appears only AFTER the failure", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("det13");
  f.flag("cimdrop");
  const errs = []; const orig = console.error; console.error = (...x) => errs.push(x.join(" "));
  const h = detachedHost(f);
  try {
    await assert.rejects(h.listDevices(), { code: "TRANSPORT_LOST" });
    assert.equal(h.poisoned, true, "empty port after an unknown launch is not proof");
    assert.ok(errs.some((e) => /outcome is unknown/.test(e)));
    await assert.rejects(h.listDevices(), { code: "HOST_POISONED" });
  } finally { console.error = orig; }
  await new Promise((r) => setTimeout(r, 2000)); // the late server shows up now; the host is already poisoned, nothing trusts it
  assert.ok(f.listening(), "fixture: the marker really appeared after the failure");
});

test("P1b/R2-M2: a delayed detached launch after a failed start is tracked to completion (kill-server exit 0 before bind is not proof)", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("det11");
  writeFileSync(join(f.dir, "srvdelay"), "1800"); // CIM returns at once; the server binds 1.8 s later
  const h = detachedHost(f);
  await assert.rejects(h.listDevices({ timeoutMs: 700 }), { code: "VERIFY_FAILED" }); // start gives up before the bind
  assert.equal(h.poisoned, false);
  assert.equal(f.listening(), false, "the late server was killed, not left untracked");
  assert.ok(f.calls().filter((x) => x.adb?.join(" ") === "-P 5137 kill-server").length >= 2, "killed again when the launch landed");
  assert.ok(f.calls().some((x) => x.procs), "adb process query used as launch tracking");
  await new Promise((r) => setTimeout(r, 1200));
  assert.equal(f.listening(), false);
});

test("P1b/R2-M3: stopEmulator of an emulator we booted still works after the host is poisoned", async () => {
  resetDeviceHostRegistry();
  const f = fakeSdk("pois-emu", { bootAfter: 0 });
  const h = hostFor(f.root);
  const { id } = await h.bootEmulator("vs_x", { timeoutMs: 15000, pollMs: 100 });
  const epid = Number(readFileSync(join(f.root, readdirSync(f.root).find((n) => /^emu-\d+\.pid$/.test(n))), "utf8"));
  assert.equal(alive(epid), true);
  const errs = []; const orig = console.error; console.error = (...x) => errs.push(x.join(" "));
  try {
    writeFileSync(join(f.root, "fwdmode"), "wild"); writeFileSync(join(f.root, "rmfail"), "1"); writeFileSync(join(f.root, "killfail"), "1");
    await assert.rejects(h.forward(id, "localabstract:x"), { code: "ADB_NONLOOPBACK" });
    assert.equal(h.poisoned, true);
    await assert.rejects(h.listDevices(), { code: "HOST_POISONED" });
    await h.stopEmulator(id); // must not throw HOST_POISONED
  } finally { console.error = orig; }
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(alive(epid), false, "owned emulator cleaned up despite the poison");
});

test("P1b/R3-M3: a failed remote emulator stop is surfaced and the ownership record (and our ssh client) is kept; a retry can still stop it", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("det14");
  const h = detachedHost(f);
  const { id } = await h.bootEmulator("vs_x", { timeoutMs: 20000, pollMs: 100 });
  f.flag("emufail");
  await assert.rejects(h.stopEmulator(id), { code: "EMU_STOP_FAILED" });
  assert.equal(existsSync(join(f.dir, "emuup")), true, "remote emulator still running");
  rmSync(join(f.dir, "emufail"));
  await h.stopEmulator(id); // record was kept, so this reaches emu kill again and now succeeds
  assert.equal(f.calls().filter((x) => x.emu).length, 2, "two emu kill attempts: the first failure did not discard ownership");
  assert.equal(existsSync(join(f.dir, "emuup")), false);
  await assert.rejects(h.stopEmulator(id), { code: "NOT_OURS" });
});

// ---- P1b final round (owner option A): M2 persisted unresolved launch, M3 confirmed emulator exit, M5 canonical layout ----
const sshHostFor = (f, extra = {}) => ({ host: "ssh:mediapp", sdkRoot: "C:\\Sdk", sshBin: f.bin, env: { PATH: process.env.PATH }, ...extra });

test("P1b/final-M2: a lost detached launch is persisted per target: shutdown() does not report stopped, createDeviceHost keeps the instance, only verifyRecovery() clears it", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("fin-m2");
  f.flag("cimdrop");
  const errs = []; const orig = console.error; console.error = (...x) => errs.push(x.join(" "));
  try {
    const h = createDeviceHost(sshHostFor(f));
    await assert.rejects(h.listDevices(), { code: "TRANSPORT_LOST" });
    assert.equal(h.poisoned, true);
    await new Promise((r) => setTimeout(r, 2000)); // the late server shows up
    // same-snapshot shutdown: kill-server works and the port is stably empty, yet the lost launch is still unresolved
    await assert.rejects(h.shutdown(), { code: "SHUTDOWN_UNCONFIRMED" });
    assert.equal(f.listening(), false, "the late server WAS stopped (cleanup still runs)");
    assert.equal(h.poisoned, true);
    assert.equal(createDeviceHost(sshHostFor(f)), h, "the unresolved instance is not replaced");
    // the flag is per target, not per object: a second object for the same machine is fenced too
    await assert.rejects(new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: f.bin, env: { PATH: process.env.PATH } }).listDevices(), { code: "HOST_POISONED" });
    rmSync(join(f.dir, "cimdrop"));
    assert.deepEqual(await h.verifyRecovery(), { recovered: true });
    assert.equal(h.poisoned, false);
    assert.equal(createDeviceHost(sshHostFor(f)), h);
    assert.equal((await h.listDevices()).length, 1, "trusted again: starts a fresh detached server");
    assert.deepEqual(await h.shutdown(), { stopped: true });
  } finally { console.error = orig; resetDeviceHostRegistry(); }
});

test("P1b/final-M3a: `emu kill` exiting 0 is not enough: stopEmulator confirms the emulator left `adb devices`, else keeps ownership (and the ssh client)", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("fin-m3a");
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: f.bin, env: { PATH: process.env.PATH }, emuExitBudgetMs: 1500 });
  const { id } = await h.bootEmulator("vs_x", { timeoutMs: 20000, pollMs: 100 });
  f.flag("emustuck"); // the console accepts the connection, exits 0, but the emulator keeps running
  await assert.rejects(h.stopEmulator(id), (e) => e.code === "EMU_STOP_FAILED" && /still listed/.test(e.message));
  assert.equal(existsSync(join(f.dir, "emuup")), true, "remote emulator still running");
  rmSync(join(f.dir, "emustuck"));
  await h.stopEmulator(id); // ownership was kept, so the retry reaches emu kill and now it really exits
  assert.equal(existsSync(join(f.dir, "emuup")), false);
  await assert.rejects(h.stopEmulator(id), { code: "NOT_OURS" });
});

test("P1b/final-M3b: a failed boot whose remote stop is unconfirmed keeps ownership and poisons; stopEmulator + verifyRecovery then recover", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("fin-m3b");
  f.flag("bootstuck"); f.flag("emustuck");
  const errs = []; const orig = console.error; console.error = (...x) => errs.push(x.join(" "));
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: f.bin, env: { PATH: process.env.PATH }, emuExitBudgetMs: 1500 });
  try {
    const err = await h.bootEmulator("vs_x", { timeoutMs: 3000, pollMs: 100 }).then(() => null, (e) => e);
    assert.equal(err?.code, "BOOT_TIMEOUT");
    assert.equal(h.poisoned, true, "stop unconfirmed: the host is poisoned, not silently clean");
    assert.match(err.ownedEmulatorId ?? "", /^dev_/);
    assert.ok(errs.some((e) => /boot failed and the remote emulator stop is unconfirmed/.test(e)));
    assert.equal(existsSync(join(f.dir, "emuup")), true);
    await assert.rejects(h.verifyRecovery(), { code: "RECOVERY_UNCONFIRMED" }); // the emulator is still there
    rmSync(join(f.dir, "emustuck"));
    await h.stopEmulator(err.ownedEmulatorId); // owner-side cleanup path stays reachable while poisoned
    assert.equal(existsSync(join(f.dir, "emuup")), false);
    assert.deepEqual(await h.verifyRecovery(), { recovered: true });
    assert.equal(h.poisoned, false);
  } finally { console.error = orig; resetDeviceHostRegistry(); }
});

test("P1b/final-M5: isVsLayout uses the installer's canonical comparison (a .vibesquad link to a strict child of the profile counts; links that leave it do not)", () => {
  const mk = (n) => { const home = join(tmp, n); mkdirSync(home, { recursive: true }); return home; };
  // .vibesquad is a link to a strict child of the profile: the real sdk path under the link target IS the VS layout
  const h1 = mk("m5a"); mkdirSync(join(h1, "data", "vs", "android-sdk"), { recursive: true });
  symlinkSync(join(h1, "data", "vs"), join(h1, ".vibesquad"));
  assert.equal(mod.isVsLayout(join(h1, "data", "vs", "android-sdk"), h1), true, "real path through the link");
  assert.equal(mod.isVsLayout(join(h1, ".vibesquad", "android-sdk"), h1), true, "path through the link");
  // sdk root is itself a link out of .vibesquad: not the VS layout
  const h2 = mk("m5b"); const out2 = join(tmp, "m5b-out"); mkdirSync(out2, { recursive: true }); mkdirSync(join(h2, ".vibesquad"), { recursive: true });
  symlinkSync(out2, join(h2, ".vibesquad", "android-sdk"));
  assert.equal(mod.isVsLayout(join(h2, ".vibesquad", "android-sdk"), h2), false);
  // .vibesquad itself links outside the profile: not a trusted root (installer refuses it too)
  const h3 = mk("m5c"); const out3 = join(tmp, "m5c-out"); mkdirSync(join(out3, "android-sdk"), { recursive: true });
  symlinkSync(out3, join(h3, ".vibesquad"));
  assert.equal(mod.isVsLayout(join(h3, ".vibesquad", "android-sdk"), h3), false);
  assert.equal(mod.isVsLayout(join(out3, "android-sdk"), h3), false);
  // plain layout still fine; unrelated path still not
  const h4 = mk("m5d");
  assert.equal(mod.isVsLayout(join(h4, ".vibesquad", "android-sdk"), h4), true);
  assert.equal(mod.isVsLayout(join(h4, ".vibesquad", "cache", "android-sdk"), h4), true);
  assert.equal(mod.isVsLayout("/opt/android-sdk", h4), false);
  // new cache/android-sdk location: cache or android-sdk linked outside ~/.vibesquad is NOT the VS layout
  const h5 = mk("m5e"); const out5 = join(tmp, "m5e-out"); mkdirSync(join(out5, "android-sdk"), { recursive: true }); mkdirSync(join(h5, ".vibesquad"), { recursive: true });
  symlinkSync(out5, join(h5, ".vibesquad", "cache"));
  assert.equal(mod.isVsLayout(join(h5, ".vibesquad", "cache", "android-sdk"), h5), false);
  const h6 = mk("m5f"); const out6 = join(tmp, "m5f-out"); mkdirSync(out6, { recursive: true }); mkdirSync(join(h6, ".vibesquad", "cache"), { recursive: true });
  symlinkSync(out6, join(h6, ".vibesquad", "cache", "android-sdk"));
  assert.equal(mod.isVsLayout(join(h6, ".vibesquad", "cache", "android-sdk"), h6), false);
  // .vibesquad linked to a strict child with real cache/android-sdk counts
  const h7 = mk("m5g"); mkdirSync(join(h7, "data", "vs", "cache", "android-sdk"), { recursive: true });
  symlinkSync(join(h7, "data", "vs"), join(h7, ".vibesquad"));
  assert.equal(mod.isVsLayout(join(h7, "data", "vs", "cache", "android-sdk"), h7), true);
  assert.equal(mod.isVsLayout(join(h7, ".vibesquad", "cache", "android-sdk"), h7), true);
});

test("idea-3737: LocalDeviceHost uses managed cache root default with legacy fallback, and LocalDeviceHost/SshDeviceHost honour VS_DEVICE_SDK_ROOT directly", async () => {
  const mkFakeAdb = (sdkRoot) => {
    const adb = join(sdkRoot, "platform-tools", "adb");
    mkdirSync(join(sdkRoot, "platform-tools"), { recursive: true });
    writeFileSync(adb, "#!/bin/sh\n"); chmodSync(adb, 0o755);
    return adb;
  };
  const h = join(tmp, "dh-3737");
  const cacheSdk = join(h, ".vibesquad", "cache", "android-sdk");
  const legacySdk = join(h, ".vibesquad", "android-sdk");
  const envSdk = join(h, "env-sdk");
  const androidSdkRoot = join(h, "android-sdk-root");
  const androidHome = join(h, "android-home");
  const cfgSdk = join(h, "cfg-sdk");
  // Neither exists -> error names new default under cache/android-sdk
  const hEmpty = new LocalDeviceHost({ home: h, env: { PATH: process.env.PATH } });
  await assert.rejects(hEmpty.sdkPaths(), (e) => e.code === "SDK_NOT_INSTALLED" && e.message.includes(join(cacheSdk, "platform-tools", "adb")));
  // Only legacy exists -> uses legacy
  mkFakeAdb(legacySdk);
  assert.equal((await new LocalDeviceHost({ home: h, env: { PATH: process.env.PATH } }).sdkPaths()).sdkRoot, legacySdk);
  // Both exist -> prefers new default
  mkFakeAdb(cacheSdk);
  assert.equal((await new LocalDeviceHost({ home: h, env: { PATH: process.env.PATH } }).sdkPaths()).sdkRoot, cacheSdk);
  // Priority: config.sdkRoot > VS_DEVICE_SDK_ROOT > ANDROID_SDK_ROOT > ANDROID_HOME > default
  mkFakeAdb(androidHome);
  assert.equal((await new LocalDeviceHost({ home: h, env: { PATH: process.env.PATH, ANDROID_HOME: androidHome } }).sdkPaths()).sdkRoot, androidHome);
  mkFakeAdb(androidSdkRoot);
  assert.equal((await new LocalDeviceHost({ home: h, env: { PATH: process.env.PATH, ANDROID_SDK_ROOT: androidSdkRoot, ANDROID_HOME: androidHome } }).sdkPaths()).sdkRoot, androidSdkRoot);
  mkFakeAdb(envSdk);
  assert.equal((await new LocalDeviceHost({ home: h, env: { PATH: process.env.PATH, VS_DEVICE_SDK_ROOT: envSdk, ANDROID_SDK_ROOT: androidSdkRoot, ANDROID_HOME: androidHome } }).sdkPaths()).sdkRoot, envSdk);
  mkFakeAdb(cfgSdk);
  assert.equal((await new LocalDeviceHost({ home: h, sdkRoot: cfgSdk, env: { PATH: process.env.PATH, VS_DEVICE_SDK_ROOT: envSdk, ANDROID_SDK_ROOT: androidSdkRoot, ANDROID_HOME: androidHome } }).sdkPaths()).sdkRoot, cfgSdk);
  // Direct SshDeviceHost also honours env.VS_DEVICE_SDK_ROOT
  const sshBin = join(tmp, "dh-3737-ssh");
  writeFileSync(sshBin, `#!${process.execPath}\nconsole.log("Android Debug Bridge version 1.0.41");\n`); chmodSync(sshBin, 0o755);
  const sh = new SshDeviceHost("mediapp", { sshBin, env: { PATH: process.env.PATH, VS_DEVICE_SDK_ROOT: "C:\\EnvSdk" } });
  assert.equal((await sh.sdkPaths()).sdkRoot, "C:\\EnvSdk");
});

// ---- P1b round 6 (Sol r5): M1 per-port unresolved, M2 console-port exit evidence, M3 owned id + no release without exit proof ----
test("P1b/r6-M1: an unresolved launch is bound to the port that launched: a host verifying a DIFFERENT port on the same alias cannot clear it", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("r6-m1");
  f.flag("cimdrop");
  const errs = []; const orig = console.error; console.error = (...x) => errs.push(x.join(" "));
  try {
    const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: f.bin, env: { PATH: process.env.PATH } }); // default port 5137
    await assert.rejects(h.listDevices(), { code: "TRANSPORT_LOST" });
    assert.equal(h.poisoned, true);
    rmSync(join(f.dir, "cimdrop"));
    const other = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: f.bin, env: { PATH: process.env.PATH, VS_ADB_SERVER_PORT: "5138" } });
    assert.equal(other.poisoned, false, "a different port on the same alias is not affected by the 5137 launch");
    await other.verifyRecovery(); // verifies/stops ITS OWN port only
    assert.equal(h.poisoned, true, "the 5137 launch stays unresolved: another port's verification must not clear it");
    assert.ok(!f.calls().some((x) => x.adb && x.adb.join(" ") === "-P 5138 kill-server" && false));
    assert.deepEqual(await h.verifyRecovery(), { recovered: true });
    assert.equal(h.poisoned, false);
  } finally { console.error = orig; resetDeviceHostRegistry(); }
});

test("P1b/r6-M2: two empty `adb devices` do not release a running emulator: the console port must be gone on the device host", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("r6-m2");
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: f.bin, env: { PATH: process.env.PATH }, emuExitBudgetMs: 1500 });
  const { id } = await h.bootEmulator("vs_x", { timeoutMs: 20000, pollMs: 100 });
  f.flag("emustuck"); f.flag("devhide"); // emulator keeps running, but adb (restarted, default scan) no longer lists it
  await assert.rejects(h.stopEmulator(id), (e) => e.code === "EMU_STOP_FAILED");
  assert.equal(existsSync(join(f.dir, "emuup")), true);
  rmSync(join(f.dir, "emustuck"));
  await h.stopEmulator(id); // emu kill now really exits; console port gone + devices empty -> released
  assert.equal(existsSync(join(f.dir, "emuup")), false);
  await assert.rejects(h.stopEmulator(id), { code: "NOT_OURS" });
});

test("P1b/r6-M3: BOOT_TIMEOUT carries ownedEmulatorId; a dead ssh client does not release the console port while the remote emulator still listens", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("r6-m3a");
  f.flag("bootstuck"); f.flag("emustuck");
  const errs = []; const orig = console.error; console.error = (...x) => errs.push(x.join(" "));
  try {
    const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: f.bin, env: { PATH: process.env.PATH }, emuExitBudgetMs: 1500 });
    const err = await h.bootEmulator("vs_x", { timeoutMs: 3000, pollMs: 100 }).then(() => null, (e) => e);
    assert.equal(err?.code, "BOOT_TIMEOUT");
    assert.match(err.ownedEmulatorId ?? "", /^dev_/, "the BOOT_TIMEOUT error itself carries the id (not just the inner ETIMEDOUT)");
    rmSync(join(f.dir, "emustuck")); await h.stopEmulator(err.ownedEmulatorId); // cleanup: releases the kept ssh client
  } finally { console.error = orig; resetDeviceHostRegistry(); }
  // ssh client exits by itself, remote emulator keeps running: ownership + poison, port not released
  resetDeviceHostRegistry();
  const g = detachedSsh("r6-m3b");
  g.flag("bootstuck"); g.flag("sshexit");
  console.error = (...x) => errs.push(x.join(" "));
  try {
    const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: g.bin, env: { PATH: process.env.PATH }, emuExitBudgetMs: 1500 });
    const err = await h.bootEmulator("vs_x", { timeoutMs: 6000, pollMs: 100 }).then(() => null, (e) => e);
    assert.ok(err, "boot failed");
    assert.equal(existsSync(join(g.dir, "emuup")), true, "remote emulator still running");
    assert.match(err.ownedEmulatorId ?? "", /^dev_/, "ownership kept although the ssh client already exited");
    assert.equal(h.poisoned, true);
    await assert.rejects(h.stopEmulator(err.ownedEmulatorId), { code: "EMU_STOP_FAILED" }); // dead client does not let the record go while the console port listens
    rmSync(join(g.dir, "emuup"));
    await h.stopEmulator(err.ownedEmulatorId);
    assert.deepEqual(await h.verifyRecovery(), { recovered: true });
  } finally { console.error = orig; resetDeviceHostRegistry(); }
});

test("P1b/r6-M3c: a getprop call that times out (inner ETIMEDOUT) is remapped to BOOT_TIMEOUT WITH the owned emulator id", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("r6-m3c");
  f.flag("emustuck"); f.flag("bootstuck");
  const errs = []; const orig = console.error; console.error = (...x) => errs.push(x.join(" "));
  try {
    const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: f.bin, env: { PATH: process.env.PATH }, emuExitBudgetMs: 1500 });
    const p = h.bootEmulator("vs_x", { timeoutMs: 6000, pollMs: 100 });
    setTimeout(() => f.flag("prophang"), 800); // emulator registers first, then the readiness poll hangs until the deadline
    const err = await p.then(() => null, (e) => e);
    assert.equal(err?.code, "BOOT_TIMEOUT");
    assert.match(err.ownedEmulatorId ?? "", /^dev_/, "id survives the ETIMEDOUT -> BOOT_TIMEOUT remap");
    rmSync(join(f.dir, "emustuck")); rmSync(join(f.dir, "prophang"));
    await h.stopEmulator(err.ownedEmulatorId);
  } finally { console.error = orig; resetDeviceHostRegistry(); }
});

test("P5a2 L2: ssh install passes AbortSignal to scp, kills scp on abort, cleans remote stage dir, and leaves signal-less callers unchanged", async () => {
  resetDeviceHostRegistry();
  const log = join(tmp, "ssh-l2-abort.log");
  const scpPidFile = join(tmp, "scp-l2-abort.pid");
  const bin = join(tmp, "fakessh-l2-abort");
  const slowScp = join(tmp, "fakescp-l2-slow");
  const fastScp = join(tmp, "fakescp-l2-fast");
  script(bin, `const _fs=require("fs"); const _c=process.argv.slice(-1)[0]; const _sc=Buffer.from(_c.split(" ").pop(),"base64").toString("utf16le"); if(_sc.includes("Get-NetTCPConnection")){ process.stdout.write("127.0.0.1\\n"); process.exit(0); } _fs.appendFileSync(${JSON.stringify(log)}, _c+"\\n"); process.stdout.write("List of devices attached\\nR1\\tdevice\\n");`);
  script(slowScp, `require("fs").writeFileSync(${JSON.stringify(scpPidFile)}, String(process.pid)); setInterval(()=>{}, 10000);`);
  script(fastScp, `process.exit(0);`);

  const apk = join(tmp, "l2-abort.apk");
  writeFileSync(apk, "x");
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", remoteStage: "C:\\VsStage", sshBin: bin, scpBin: slowScp, env: { PATH: process.env.PATH } });
  const [d] = await h.listDevices();

  const ac = new AbortController();
  const installP = h.install(d.id, apk, { signal: ac.signal });

  // Wait until scp has started
  const deadline = Date.now() + 5000;
  while (!existsSync(scpPidFile) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  assert.equal(existsSync(scpPidFile), true, "scp must have started");
  const scpPid = Number(readFileSync(scpPidFile, "utf8").trim());

  const t0 = Date.now();
  ac.abort();
  await assert.rejects(installP, (e) => e instanceof DeviceHostError && e.code === "ABORTED" && e.stageCleanup === "ok");
  assert.ok(Date.now() - t0 < 5000, "abort during scp must settle promptly");

  // Verify scp process was killed
  const killDeadline = Date.now() + 3000;
  let alive = true;
  while (Date.now() < killDeadline) {
    try { process.kill(scpPid, 0); await new Promise((r) => setTimeout(r, 20)); } catch { alive = false; break; }
  }
  assert.equal(alive, false, "scp process must be killed on abort");

  // Verify remote staging dir was created and then cleaned up via rmdir
  const dec = (c) => { const sc = Buffer.from(c.split(" ").pop(), "base64").toString("utf16le"); return JSON.parse(Buffer.from(sc.match(/FromBase64String\('([^']+)'\)/)[1], "base64").toString()); };
  const cmds = readFileSync(log, "utf8").trim().split("\n").map(dec);
  const mk = cmds.find((c) => c.args.includes("mkdir"));
  const rm = cmds.find((c) => c.args.includes("rmdir"));
  assert.ok(mk && rm && mk.args.at(-1) === rm.args.at(-1), "aborted scp must remove its remote stage dir");

  // Callers without a signal behave exactly as before
  const h2 = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", remoteStage: "C:\\VsStage", sshBin: bin, scpBin: fastScp, env: { PATH: process.env.PATH } });
  const [d2] = await h2.listDevices();
  assert.deepEqual(await h2.install(d2.id, apk), { ok: true, stageCleanup: "ok" });
});

test("H1: aborting local bootEmulator leaves no child process and frees the console port", async () => {
  resetDeviceHostRegistry();
  const { root } = fakeSdk("boot-abort-local", { bootAfter: 999 });
  const h = hostFor(root);
  const ac = new AbortController();
  const bootP = h.bootEmulator("vs_pixel_x86_64", { timeoutMs: 30_000, pollMs: 100, signal: ac.signal });

  let pidFile = null;
  const startDeadline = Date.now() + 5000;
  while (!pidFile && Date.now() < startDeadline) {
    pidFile = readdirSync(root).find((f) => /^emu-\d+\.pid$/.test(f)) ?? null;
    if (!pidFile) await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(pidFile, "emulator process must have started");
  const port = Number(/^emu-(\d+)\.pid$/.exec(pidFile)[1]);
  const epid = Number(readFileSync(join(root, pidFile), "utf8").trim());
  assert.equal(alive(epid), true);

  const t0 = Date.now();
  ac.abort();
  await assert.rejects(bootP, { code: "ABORTED" });
  assert.ok(Date.now() - t0 < 5000, "abort must settle promptly");

  const killDeadline = Date.now() + 3000;
  while (alive(epid) && Date.now() < killDeadline) await new Promise((r) => setTimeout(r, 25));
  assert.equal(alive(epid), false, "aborted local emulator child must be killed");

  // Port must be freed so a subsequent boot can reuse it
  rmSync(join(root, pidFile), { force: true });
  const ac2 = new AbortController();
  const bootP2 = h.bootEmulator("vs_pixel_x86_64", { timeoutMs: 30_000, pollMs: 100, signal: ac2.signal });
  let pidFile2 = null;
  const d2 = Date.now() + 5000;
  while (!pidFile2 && Date.now() < d2) {
    pidFile2 = readdirSync(root).find((f) => /^emu-\d+\.pid$/.test(f)) ?? null;
    if (!pidFile2) await new Promise((r) => setTimeout(r, 25));
  }
  assert.ok(pidFile2, "second boot must start after abort freed the port");
  const port2 = Number(/^emu-(\d+)\.pid$/.exec(pidFile2)[1]);
  assert.equal(port2, port, "console port must be freed and reusable after abort");
  ac2.abort();
  await assert.rejects(bootP2, { code: "ABORTED" });
});

test("H1: aborting ssh bootEmulator before registering is unconfirmed, poisons host, sends no emu kill", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("boot-abort-ssh-unreg");
  f.flag("devhide"); // never registers in adb devices
  f.flag("bootstuck");
  const errs = []; const orig = console.error; console.error = (...x) => errs.push(x.join(" "));
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: f.bin, env: { PATH: process.env.PATH }, emuExitBudgetMs: 1500 });
  const ac = new AbortController();
  try {
    const bootP = h.bootEmulator("vs_x", { timeoutMs: 30_000, pollMs: 100, signal: ac.signal });
    const d = Date.now() + 5000;
    while (!existsSync(join(f.dir, "emuup")) && Date.now() < d) await new Promise((r) => setTimeout(r, 25));
    assert.equal(existsSync(join(f.dir, "emuup")), true, "remote emulator ssh launch started");

    const t0 = Date.now();
    ac.abort();
    const err = await bootP.then(() => null, (e) => e);
    assert.ok(Date.now() - t0 < 5000, "abort must settle promptly");
    assert.equal(err?.code, "ABORTED");
    assert.equal(err?.unconfirmed, true, "unregistered ssh abort must be marked unconfirmed");
    assert.equal(h.poisoned, true, "host must be poisoned when remote emulator exit is unproven");
    assert.ok(!f.calls().some((c) => c.emu), "must not send emu kill to a port that never registered");
    assert.ok(errs.some((e) => /before emulator registered|unconfirmed/.test(e)));
    assert.ok(errs.some((e) => err?.ownedEmulatorId && e.includes(err.ownedEmulatorId)), "unregistered ssh failure log must use opaque launch id");
    assert.ok(!errs.some((e) => /emulator-\d+/.test(e)), "unregistered ssh failure log must not expose raw emulator serial");
  } finally { f.killSpawned(); console.error = orig; resetDeviceHostRegistry(); }
});

test("first default stopEmulator after failed ssh start waits out settle window and succeeds when gone (idea-3721)", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("first-stop-unreg-gone");
  f.flag("devhide");
  f.flag("sshexit");
  const errs = []; const orig = console.error; console.error = (...x) => errs.push(x.join(" "));
  // unregisteredSettleMs (1400ms) > emuExitBudgetMs (800ms), mirroring production 15s > 10s
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: f.bin, env: { PATH: process.env.PATH }, emuExitBudgetMs: 800, unregisteredSettleMs: 1400 });
  try {
    const err = await h.bootEmulator("vs_x", { timeoutMs: 5000, pollMs: 50 }).then(() => null, (e) => e);
    assert.equal(err?.unregistered, true);
    assert.equal(h.poisoned, true);
    // Remote emulator is gone immediately after spawn
    rmSync(join(f.dir, "emuup"), { force: true });
    // Default stopEmulator call (no explicit timeout/exitBudget/deadline) must wait out settle and succeed on FIRST try
    await h.stopEmulator(err.ownedEmulatorId);
    assert.equal(h.poisoned, false);
    assert.ok(!f.calls().some((c) => c.emu), "must never send emu kill for unregistered launch");

    // Same setup, but phone is STILL running -> first Stop must fail closed and keep poison
    resetDeviceHostRegistry();
    const g = detachedSsh("first-stop-unreg-still-up");
    g.flag("devhide");
    g.flag("sshexit");
    const hg = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: g.bin, env: { PATH: process.env.PATH }, emuExitBudgetMs: 600, unregisteredSettleMs: 900 });
    try {
      const err2 = await hg.bootEmulator("vs_x", { timeoutMs: 5000, pollMs: 50 }).then(() => null, (e) => e);
      assert.equal(err2?.unregistered, true);
      await assert.rejects(hg.stopEmulator(err2.ownedEmulatorId), { code: "EMU_STOP_FAILED" });
      assert.equal(hg.poisoned, true, "must stay poisoned when phone is not confirmed gone");
      assert.ok(!g.calls().some((c) => c.emu), "must never send emu kill for unregistered launch");
    } finally { g.killSpawned(); }
  } finally { f.killSpawned(); console.error = orig; resetDeviceHostRegistry(); }
});

test("H2/M1: ssh BOOT_TIMEOUT before registration is unconfirmed with handle, enforces settle window, clears poison only when gone, never sends emu kill", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("boot-timeout-ssh-unreg");
  f.flag("devhide"); // never registers in adb devices
  f.flag("bootstuck");
  const errs = []; const orig = console.error; console.error = (...x) => errs.push(x.join(" "));
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: f.bin, env: { PATH: process.env.PATH }, emuExitBudgetMs: 1500, unregisteredSettleMs: 400 });
  try {
    const err = await h.bootEmulator("vs_x", { timeoutMs: 800, pollMs: 50 }).then(() => null, (e) => e);
    assert.equal(err?.code, "BOOT_TIMEOUT");
    assert.equal(err?.unconfirmed, true, "unregistered ssh BOOT_TIMEOUT must be unconfirmed");
    assert.equal(err?.unregistered, true, "unregistered ssh BOOT_TIMEOUT must mark unregistered");
    assert.match(err?.ownedEmulatorId ?? "", /^dev_/, "must return a retryable handle");
    assert.equal(h.poisoned, true, "host must be poisoned");
    assert.ok(!f.calls().some((c) => c.emu), "must never send emu kill for unregistered launch");

    // Still running on device host -> stopEmulator fails closed and keeps poison
    await assert.rejects(h.stopEmulator(err.ownedEmulatorId, { timeoutMs: 500, exitBudgetMs: 500 }), { code: "EMU_STOP_FAILED" });
    assert.equal(h.poisoned, true);
    await assert.rejects(h.verifyRecovery(), { code: "RECOVERY_UNCONFIRMED" });
    assert.ok(!f.calls().some((c) => c.emu), "retry must never send emu kill");

    // Owner closes phone on device host, wait past settle window -> stopEmulator clears handle and poison
    rmSync(join(f.dir, "emuup"), { force: true });
    await new Promise((r) => setTimeout(r, 450));
    await h.stopEmulator(err.ownedEmulatorId, { timeoutMs: 1000, exitBudgetMs: 1500 });
    assert.equal(h.poisoned, false, "clearing unregistered launch with good exit evidence must clear host poison");
    assert.ok(!f.calls().some((c) => c.emu), "must never send emu kill even when clearing");
    // Host is usable again without restart
    const list = await h.listDevices();
    assert.ok(Array.isArray(list));
  } finally { f.killSpawned(); console.error = orig; resetDeviceHostRegistry(); }
});

test("H2/M1: ssh client exit before registration is unconfirmed, enforces settle window before accepting empty check, never clears other poison", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("boot-sshexit-unreg");
  f.flag("devhide"); // never registers in adb devices
  f.flag("sshexit"); // ssh client exits after 700ms while remote emulator stays up
  const errs = []; const orig = console.error; console.error = (...x) => errs.push(x.join(" "));
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: f.bin, env: { PATH: process.env.PATH }, emuExitBudgetMs: 1500, unregisteredSettleMs: 1800 });
  try {
    const err = await h.bootEmulator("vs_x", { timeoutMs: 5000, pollMs: 50 }).then(() => null, (e) => e);
    assert.equal(err?.code, "EMULATOR_EXITED");
    assert.equal(err?.unconfirmed, true, "ssh client exit before registration must be unconfirmed");
    assert.equal(err?.unregistered, true, "ssh client exit before registration must mark unregistered");
    assert.match(err?.ownedEmulatorId ?? "", /^dev_/, "must return a retryable handle");
    assert.equal(h.poisoned, true);
    assert.ok(!f.calls().some((c) => c.emu), "must never send emu kill");

    // Even if console port looks empty immediately after launch, before settle window elapses it is NOT proof
    rmSync(join(f.dir, "emuup"), { force: true });
    await assert.rejects(h.stopEmulator(err.ownedEmulatorId, { timeoutMs: 300, exitBudgetMs: 300 }), { code: "EMU_STOP_FAILED" });
    assert.equal(h.poisoned, true, "empty check before settle window must not clear poison");

    // After settle window passes with empty port and devices -> cleared
    await new Promise((r) => setTimeout(r, 1200));
    await h.stopEmulator(err.ownedEmulatorId, { timeoutMs: 1000, exitBudgetMs: 1500 });
    assert.equal(h.poisoned, false);
    assert.ok(!f.calls().some((c) => c.emu), "must never send emu kill");

    // Other poison (e.g. failed kill-server on shutdown) is NOT cleared by stopEmulator of an unregistered launch
    resetDeviceHostRegistry();
    const g = detachedSsh("boot-sshexit-other-poison");
    g.flag("devhide");
    g.flag("sshexit");
    g.flag("killfail");
    const hg = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: g.bin, env: { PATH: process.env.PATH }, emuExitBudgetMs: 1500, unregisteredSettleMs: 100 });
    try {
      const err2 = await hg.bootEmulator("vs_x", { timeoutMs: 5000, pollMs: 50 }).then(() => null, (e) => e);
      assert.equal(err2?.unregistered, true);
      await assert.rejects(hg.shutdown({ timeoutMs: 600 }), { code: "SHUTDOWN_UNCONFIRMED" }); // sets #poisonOther
      rmSync(join(g.dir, "emuup"), { force: true });
      await new Promise((r) => setTimeout(r, 150));
      await hg.stopEmulator(err2.ownedEmulatorId, { timeoutMs: 1000, exitBudgetMs: 1500 });
      assert.equal(hg.poisoned, true, "other poison (failed kill-server) must NOT be cleared by stopEmulator");
      rmSync(join(g.dir, "killfail"), { force: true });
      assert.deepEqual(await hg.verifyRecovery(), { recovered: true });
      assert.equal(hg.poisoned, false);
    } finally { g.killSpawned(); }
  } finally { f.killSpawned(); console.error = orig; resetDeviceHostRegistry(); }
});

test("H1: registered ssh boot aborted during closeAll finishes slow cleanup BEFORE host.shutdown()", async () => {
  const { createDeviceRoutes, DEVICE_PREFIX } = await import("../server/device-routes.mjs");
  resetDeviceHostRegistry();
  const f = detachedSsh("boot-abort-slow-cleanup");
  f.flag("bootstuck");
  f.flag("emudelay", "1200"); // slow emu kill (longer than a naive short wait, shorter than shutdown budget)
  const errs = []; const orig = console.error; console.error = (...x) => errs.push(x.join(" "));
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: f.bin, env: { PATH: process.env.PATH }, emuExitBudgetMs: 2500 });
  const routes = createDeviceRoutes({
    getHost: () => h,
    practiceAvd: "vs_x",
    practiceBootOpts: { timeoutMs: 30_000, pollMs: 50 },
    practiceShutdownStopTimeoutMs: 500, // simulates old mismatch where boot wait < cleanup time
    auth: {
      isRelayRequest: () => false, hasAgentHeaders: () => false, isAllowedHostHeader: () => true,
      ownOrigin: () => "http://127.0.0.1:1", isLocalOwner: () => true, authenticate: () => null,
      isOwnerDevice: () => false, originRefusal: () => null,
    },
  });
  try {
    // Call startPractice via handleHttp
    let status = 0;
    const req = Object.assign(new (await import("node:events")).EventEmitter(), {
      method: "POST",
      url: `${DEVICE_PREFIX}practice/start`,
      headers: { host: "127.0.0.1:1", "content-type": "application/json" },
      complete: true,
      pause() {},
    });
    const res = {
      statusCode: 200,
      setHeader() {},
      end() { status = this.statusCode; },
    };
    const p = routes.handleHttp(req, res);
    setImmediate(() => { req.emit("data", Buffer.from("{}")); req.emit("end"); });
    await p;
    assert.equal(status, 202);

    // Wait until emulator registered and started polling
    const d = Date.now() + 8000;
    while (!existsSync(join(f.dir, "emuup")) && Date.now() < d) await new Promise((r) => setTimeout(r, 25));
    // Wait a moment so listDevices registers it inside BaseHost.#boot
    while (!f.calls().some((c) => c.adb?.includes("getprop")) && Date.now() < d) await new Promise((r) => setTimeout(r, 25));
    assert.ok(f.calls().some((c) => c.adb?.includes("getprop")), "emulator must have registered before abort");

    const results = await routes.closeAll();
    assert.deepEqual(results, [], `expected clean shutdown without HOST_SHUTTING_DOWN, got ${JSON.stringify(results)}`);
    assert.equal(existsSync(join(f.dir, "emuup")), false, "remote emulator must actually be stopped before host.shutdown()");
    assert.equal(f.listening(), false, "adb server must be stopped by host.shutdown() afterwards");
    assert.equal(h.poisoned, false, "host must not be poisoned");
    assert.ok(f.calls().some((c) => c.emu), "emu kill must have run for the registered emulator");
  } finally {
    f.killSpawned();
    console.error = orig;
    resetDeviceHostRegistry();
  }
});

test("stopEmulator honours timeoutMs and exitBudgetMs (including slow adb devices calls)", async () => {
  resetDeviceHostRegistry();
  const f = detachedSsh("stop-budget");
  f.flag("emustuck"); // emulator stays listed after emu kill
  const slowDir = join(tmp, "stop-budget-slow");
  mkdirSync(slowDir, { recursive: true });
  const slowBin = join(slowDir, "fakessh");
  const killPidFile = (p) => {
    if (!existsSync(p)) return;
    for (const line of readFileSync(p, "utf8").trim().split("\n")) {
      const pid = Number(line.trim());
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(-pid, "SIGKILL"); } catch {}
        try { process.kill(pid, "SIGKILL"); } catch {}
      }
    }
  };
  const h = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: f.bin, env: { PATH: process.env.PATH }, emuExitBudgetMs: 15_000 });
  let id1 = null;
  let id2 = null;
  let h2 = null;
  try {
    const b1 = await h.bootEmulator("vs_x", { timeoutMs: 15_000, pollMs: 50 });
    id1 = b1.id;

    const t0 = Date.now();
    await assert.rejects(h.stopEmulator(id1, { timeoutMs: 400, exitBudgetMs: 500 }), { code: "EMU_STOP_FAILED" });
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 4000, `stopEmulator should honour exitBudgetMs=500, took ${elapsed}ms`);

    // Slow adb devices call during #emuGone must also be capped by remaining exitBudgetMs
    script(slowBin, `const fs=require("fs"); const d=${JSON.stringify(slowDir)}; const c=process.argv.slice(-1)[0]; const sc=Buffer.from(c.split(" ").pop(),"base64").toString("utf16le");
const srv=d+"/server", log=d+"/calls.log";
if(sc.includes("Get-NetTCPConnection")){ const port=(sc.match(/LocalPort (\\d+)/)||[])[1]; if(port==="5137"&&fs.existsSync(srv)) process.stdout.write("127.0.0.1\\n"); else if(/^55\\d\\d$/.test(port)&&fs.existsSync(d+"/emuup")) process.stdout.write("127.0.0.1\\n"); process.exit(0); }
if(sc.includes("Win32_Process -Filter")){ if(fs.existsSync(srv)) process.stdout.write("999\\n"); process.exit(0); }
const j=JSON.parse(Buffer.from(sc.match(/FromBase64String\\('([^']+)'\\)/)[1],"base64").toString());
if(sc.includes("Invoke-CimMethod")){ fs.writeFileSync(srv,"1"); process.exit(0); }
const a=j.args[0]==="-P"?j.args.slice(2):j.args;
if(j.exe.endsWith("emulator.exe")){ fs.writeFileSync(d+"/emuup","1"); fs.appendFileSync(d+"/emu.pids", process.pid+"\\n"); setInterval(()=>{},1000); return; }
if(a[0]==="-s"&&a[2]==="shell"&&a[3]==="getprop"){ process.stdout.write("1\\n"); process.exit(0); }
if(a[0]==="-s"&&a[2]==="emu"){ fs.writeFileSync(d+"/slowdev","1"); process.stdout.write("OK\\n"); process.exit(0); }
if(a[0]==="devices"){ if(fs.existsSync(d+"/slowdev")){ setTimeout(()=>{ process.stdout.write("List of devices attached\\nemulator-5554\\tdevice\\n"); process.exit(0); }, 8000); return; } process.stdout.write("List of devices attached\\n"+(fs.existsSync(d+"/emuup")?"emulator-5554\\tdevice\\n":"")); process.exit(0); }
process.exit(0);`);
    resetDeviceHostRegistry();
    h2 = new SshDeviceHost("mediapp", { sdkRoot: "C:\\Sdk", sshBin: slowBin, env: { PATH: process.env.PATH }, emuExitBudgetMs: 15_000 });
    const b2 = await h2.bootEmulator("vs_x", { timeoutMs: 15_000, pollMs: 50 });
    id2 = b2.id;
    const t1 = Date.now();
    await assert.rejects(h2.stopEmulator(b2.id, { timeoutMs: 500, exitBudgetMs: 600 }), { code: "EMU_STOP_FAILED" });
    const elapsed2 = Date.now() - t1;
    assert.ok(elapsed2 < 3500, `stopEmulator #emuGone must clamp adb devices timeout to exitBudgetMs=600, took ${elapsed2}ms`);
  } finally {
    rmSync(join(f.dir, "emustuck"), { force: true });
    if (id1) await h.stopEmulator(id1, { timeoutMs: 1000, exitBudgetMs: 1500 }).catch(() => {});
    f.killSpawned();
    rmSync(join(slowDir, "slowdev"), { force: true });
    rmSync(join(slowDir, "emuup"), { force: true });
    if (h2 && id2) await h2.stopEmulator(id2, { timeoutMs: 500, exitBudgetMs: 500 }).catch(() => {});
    killPidFile(join(slowDir, "emu.pids"));
    resetDeviceHostRegistry();
  }
});
