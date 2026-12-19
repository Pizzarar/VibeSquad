import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { openScratchCardFromLog, createDiskAlarm, startDiskAlarm, driveOf, defaultVolumeKey, biggestDirs, formatTop, managedRoots, remoteDiskScript, parseRemoteDiskProbe, probeRemoteDisk, diskAlarmHosts, remoteProbeWiring, NEEDS_YOU_MAX, scratchCardMatches } from "../server/disk-alarm.mjs";
import { buildPsWrapper, encodePowerShell, makeStartMarker, MAX_WIN_CMD_LEN } from "../cli/remote.mjs";

const MIN = 60_000;
// Volume labels: win32 keys a volume by drive letter; elsewhere by device id (dev:<id>), so the fixture maps C:/D: to two fake devices.
const WIN = process.platform === "win32";
const LBL = { c: WIN ? "C:" : "dev:1", d: WIN ? "D:" : "dev:2" };
const fakeVolumeKey = async (p) => (driveOf(p) === "C:" ? "dev:1" : "dev:2");
function setup(pctRef) {
  let t = 1_000_000;
  const logs = [];
  const alarm = createDiskAlarm({
    targets: ["C:\\data\\sanctuary", "D:\\projects"],
    stat: async (p) => ({ total: 1000 * 1024 ** 3, free: (driveOf(p) === "C:" ? pctRef.c : pctRef.d) * 10 * 1024 ** 3 }),
    now: () => t,
    ...(WIN ? {} : { volumeKey: fakeVolumeKey }),
    log: async (type, text) => logs.push({ type, text }),
  });
  return { alarm, logs, advance: (m) => (t += m * MIN) };
}

test("driveOf normalizes to uppercase X: for backslash, forward-slash and mixed-case roots", () => {
  assert.equal(driveOf("C:\\a\\b"), "C:");
  assert.equal(driveOf("c:\\a\\b"), "C:");
  assert.equal(driveOf("c:/a/b"), "C:");
  assert.equal(driveOf("D:\\"), "D:");
  assert.equal(driveOf("D:"), "D:");
});

test("logs a metric per drive, then at most hourly unless pct moves >2", async () => {
  const p = { c: 50, d: 50 };
  const { alarm, logs, advance } = setup(p);
  await alarm.tick();
  assert.deepEqual(logs.map((l) => l.text), [`disk-free drive=${LBL.c} free=500.0 pct=50`, `disk-free drive=${LBL.d} free=500.0 pct=50`]);
  advance(10); await alarm.tick();
  assert.equal(logs.length, 2);
  p.c = 48; advance(10); await alarm.tick(); // 2 points: not >2
  assert.equal(logs.length, 2);
  p.c = 46; advance(10); await alarm.tick(); // 4 from logged 50
  assert.equal(logs.length, 3);
  advance(61); await alarm.tick(); // hourly
  assert.equal(logs.length, 5);
});

test("crossing below 20% raises one needs-you; none repeat in the episode; re-arms above 25%", async () => {
  const p = { c: 30, d: 50 };
  const { alarm, logs, advance } = setup(p);
  const needs = () => logs.filter((l) => l.type === "needs-you");
  await alarm.tick();
  assert.equal(needs().length, 0);
  p.c = 19; advance(10); await alarm.tick();
  assert.equal(needs().length, 1);
  assert.ok(needs()[0].text.includes(LBL.c), needs()[0].text);
  p.c = 10; advance(10); await alarm.tick();
  p.c = 22; advance(10); await alarm.tick(); // recovered but not above 25
  p.c = 19; advance(10); await alarm.tick();
  assert.equal(needs().length, 1);
  p.c = 27; advance(10); await alarm.tick(); // re-arm
  p.c = 15; advance(10); await alarm.tick();
  assert.equal(needs().length, 2);
});

test("exactly 20% is not low", async () => {
  const { alarm, logs } = setup({ c: 20, d: 20 });
  await alarm.tick();
  assert.equal(logs.filter((l) => l.type === "needs-you").length, 0);
});

test("VS_DISK_ALARM=0 opts out", async () => {
  let called = 0;
  const h = startDiskAlarm({ env: { VS_DISK_ALARM: "0" }, stat: async () => { called++; return { free: 1, total: 10 }; }, targets: ["C:\\data"] });
  assert.equal(h.disabled, true);
  assert.deepEqual(await h.tick(), []);
  h.stop();
  assert.equal(called, 0);
});

test("a failing stat is skipped, not thrown", async () => {
  const alarm = createDiskAlarm({ targets: ["C:\\data"], stat: async () => { throw new Error("boom"); }, log: async () => {} });
  assert.deepEqual(await alarm.tick(), []);
});

test("paths on one drive (any case/slash) give one reading", async () => {
  const logs = [];
  let stats = 0;
  const alarm = createDiskAlarm({
    targets: ["C:\\data\\sanctuary", "c:\\work\\projects", "C:/other"],
    stat: async () => { stats++; return { total: 1000, free: 500 }; },
    log: async (type, text) => logs.push({ type, text }),
  });
  const r = await alarm.tick();
  assert.equal(stats, 1);
  assert.equal(r.length, 1);
  assert.equal(logs.length, 1);
});

test("a failed needs-you write is retried next tick (alarmed only set after success)", async () => {
  let fail = true;
  const logs = [];
  const alarm = createDiskAlarm({
    targets: ["C:\\data"],
    stat: async () => ({ total: 1000, free: 100 }),
    now: () => 1,
    log: async (type, text) => {
      if (type === "needs-you" && fail) throw new Error("disk full");
      logs.push({ type, text });
    },
  });
  await assert.rejects(alarm.tick(), /disk full/);
  fail = false;
  await alarm.tick();
  assert.equal(logs.filter((l) => l.type === "needs-you").length, 1);
});

test("enabled startDiskAlarm ticks at start and stop() clears the interval", async () => {
  let called = 0;
  const h = startDiskAlarm({ env: {}, tickMs: 5, targets: ["C:\\data"], stat: async () => { called++; return { free: 900, total: 1000 }; }, log: async () => {} });
  assert.notEqual(h.disabled, true);
  await new Promise((r) => setTimeout(r, 40));
  h.stop();
  const n = called;
  assert.ok(n >= 1);
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(called, n);
});

test("stop() makes an in-flight tick a no-op before it calls stat", async () => {
  let openGate;
  const gate = new Promise((resolve) => { openGate = resolve; });
  let stats = 0;
  const h = startDiskAlarm({
    env: {}, tickMs: 60_000, platform: "linux",
    targets: ["/data"],
    // The start tick parks here after stop() has a chance to land: it must not go on to stat.
    volumeKey: async () => { await gate; return "dev:1"; },
    stat: async () => { stats++; return { free: 900, total: 1000 }; },
    log: async () => {},
  });
  h.stop(); // the start tick is already in flight, waiting on the gate
  openGate();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(stats, 0);
});

test("tick() after stop() is a no-op", async () => {
  let stats = 0;
  const h = startDiskAlarm({
    env: {}, tickMs: 60_000, platform: "linux", targets: ["/data"],
    volumeKey: async () => "dev:1",
    stat: async () => { stats++; return { free: 900, total: 1000 }; },
    log: async () => {},
  });
  await new Promise((r) => setTimeout(r, 0));
  const before = stats;
  h.stop();
  assert.deepEqual(await h.tick(), []);
  assert.equal(stats, before);
});

test("off win32 a volume is its device id: dev:<id>, shared by paths on one device, from the nearest existing ancestor", async () => {
  const probe = async (p) => {
    if (p === "/mnt/a" || p === "/mnt/a/sub") return { dev: 7 };
    if (p === "/") return { dev: 1 };
    throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
  };
  assert.equal(await defaultVolumeKey("/mnt/a/sub", "linux", probe), "dev:7");
  assert.equal(await defaultVolumeKey("/mnt/a/not/yet/created", "linux", probe), "dev:7");
  assert.equal(await defaultVolumeKey("/home/u", "linux", probe), "dev:1");
  assert.equal(await defaultVolumeKey("D:/x", "win32", probe), "D:");
});

test("inodes below 20% alarm with blocks healthy; re-arm needs both above 25%", async () => {
  const p = { blocks: 80, inodes: 50 };
  const logs = [];
  let t = 1_000_000;
  const alarm = createDiskAlarm({
    platform: "linux",
    targets: ["/tmp"],
    volumeKey: async () => "dev:9",
    stat: async () => ({ total: 1000 * 1024 ** 3, free: p.blocks * 10 * 1024 ** 3, inodes: 1000, inodesFree: p.inodes * 10 }),
    now: () => t,
    log: async (type, text) => logs.push({ type, text }),
  });
  const needs = () => logs.filter((l) => l.type === "needs-you");
  const tick = async () => { t += 10 * MIN; await alarm.tick(); };
  await tick();
  assert.equal(logs[0].text, "disk-free drive=dev:9 free=800.0 pct=80 inodes=50");
  p.inodes = 5; await tick();
  assert.equal(needs().length, 1);
  assert.match(needs()[0].text, /^Disk low on dev:9: 800\.0 GB free \(80%\), 5% inodes\./);
  assert.equal(logs.filter((l) => l.type === "metric").length, 2); // the inode drop alone logs a new metric
  p.inodes = 22; await tick(); p.inodes = 19; await tick();
  assert.equal(needs().length, 1); // not re-armed at 22
  p.inodes = 60; await tick(); p.blocks = 10; await tick();
  assert.equal(needs().length, 2); // re-armed, then blocks cross
});

test("a volume with no inode table (files=0) is judged on blocks only", async () => {
  const logs = [];
  const alarm = createDiskAlarm({
    targets: ["C:\\data"],
    stat: async () => ({ total: 1000, free: 500, inodes: 0, inodesFree: 0 }),
    log: async (type, text) => logs.push({ type, text }),
  });
  const [r] = await alarm.tick();
  assert.equal(r.ipct, null);
  assert.equal(r.raised, false);
  assert.ok(!logs[0].text.includes("inodes"), logs[0].text);
});

const G = 1024 ** 3;

test("formatTop keeps five long names within 240 chars, marks partial sizes, drops dirs only when out of room", () => {
  const dirs = [300, 40, 12.5, 2, 0.5].map((g, i) => ({ name: `unit-${i}-${"x".repeat(60)}`, bytes: g * G, partial: i === 0 }));
  const prefix = "Disk low on dev:66306: 1234.5 GB free (19%), 100% inodes. Biggest:";
  const text = formatTop(prefix, dirs);
  assert.ok(text.length <= 240, `${text.length}`);
  for (const size of ["300G+", "40G", "13G", "2.0G", "512M"]) assert.ok(text.includes(` ${size}`), `${size}: ${text}`);
  const short = formatTop(prefix, [{ name: "a", bytes: G }, { name: "y".repeat(80), bytes: G }]);
  assert.ok(short.length === 240 || short.includes(` a 1.0G, ${"y".repeat(80)} 1.0G`), short);
  assert.equal(formatTop("p".repeat(215), dirs).split(", ").length, 1);
  assert.equal(formatTop(prefix, []), null);
});

test("the needs-you names the biggest dirs; a failing walk still alarms", async () => {
  for (const [top, want] of [
    [async () => [{ name: "drat-build", bytes: 300 * G }], /\(10%\)\. Biggest: drat-build 300G$/],
    [async () => { throw new Error("EACCES"); }, /\(10%\)\. Free space or move/],
  ]) {
    const logs = [];
    const alarm = createDiskAlarm({ targets: ["C:\\data"], top, stat: async () => ({ total: 1000 * G, free: 100 * G }), log: async (type, text) => logs.push({ type, text }) });
    await alarm.tick();
    assert.match(logs.find((l) => l.type === "needs-you").text, want);
  }
});

test("biggestDirs ranks <project>/<unit> dirs across roots, ignoring symlinks and missing roots", async () => {
  const base = await mkdtemp(join(tmpdir(), "vs-diskalarm-"));
  try {
    const put = async (rel, kb) => { await mkdir(join(base, dirname(rel)), { recursive: true }); await writeFile(join(base, rel), Buffer.alloc(kb * 1024, 1)); };
    await put("worktrees/proj/small/a", 8);
    await put("worktrees/proj/big/deep/b", 256);
    await put("scratch/proj/mid/c", 64);
    await put("outside/huge", 512);
    await symlink(join(base, "outside"), join(base, "worktrees/proj/small/link"), "junction");
    const roots = managedRoots({ VIBESQUAD_WORKTREES_DIR: join(base, "worktrees") });
    const top = await biggestDirs([...roots, join(base, "nope")]);
    assert.deepEqual(top.map((d) => [d.name, d.partial]), [["big", false], ["mid", false], ["small", false]]);
    assert.ok(top[2].bytes < 64 * 1024, `${top[2].bytes}`);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("biggestDirs stops at its time cap and marks what it did not finish", async () => {
  let t = 0, ops = 0;
  const dirent = (name, dir) => ({ name, isDirectory: () => dir, isFile: () => !dir });
  const fs = { // two projects of one endless unit each: every listing yields a file and another dir
    readdir: async (p) => { t++; ops++; const base = p.split(/[\\/]/).at(-1); return base === "root" ? [dirent("p1", true), dirent("p2", true)] : /^p\d$/.test(base) ? [dirent(`u-${base}`, true)] : [dirent("f", false), dirent("d", true)]; },
    lstat: async () => { t++; ops++; return { size: 1024, nlink: 1 }; },
  };
  const top = await biggestDirs(["root"], { capMs: 100, clock: () => t, fs });
  assert.ok(ops < 130, `${ops}`);
  assert.deepEqual(top.map((d) => [d.name, d.partial]).sort(), [["u-p1", true], ["u-p2", true]]);
});

test("parseRemoteDiskProbe reads the disk and dir lines; noise or no disk line is null", () => {
  const out = `banner\r\nVSDISK|C:|${50 * G}|${1000 * G}\r\nVSDIR|${G}|0|small\r\nVSDIR|0|0|empty\r\nVSDIR|${300 * G}|1|drat build\r\n`;
  assert.deepEqual(parseRemoteDiskProbe(out), { drive: "C:", free: 50 * G, total: 1000 * G, dirs: [{ name: "drat build", bytes: 300 * G, partial: true }, { name: "small", bytes: G, partial: false }] });
  for (const bad of ["", "vs remote: winbox is busy", "VSDISK|C:|0|0", null]) assert.equal(parseRemoteDiskProbe(bad), null);
});

test("probeRemoteDisk goes through vs remote <host>; a busy or offline host is null; no host spawns nothing", async () => {
  const calls = [];
  const exec = (r) => async (file, args) => { calls.push(args); return r; };
  assert.equal((await probeRemoteDisk("winbox", { exec: exec({ ok: true, out: "VSDISK|C:|5|10" }) })).free, 5);
  assert.deepEqual(calls[0].slice(1, 3), ["remote", "winbox"]);
  for (const code of [75, 255, 124]) assert.equal(await probeRemoteDisk("winbox", { exec: exec({ ok: false, code, out: "VSDISK|C:|5|10" }) }), null);
  const n = calls.length;
  for (const h of [undefined, null, ""]) assert.equal(await probeRemoteDisk(h, { exec: exec({ ok: true, out: "VSDISK|C:|5|10" }) }), null);
  assert.equal(calls.length, n);
});

test("the remote disk script fits the remote command limit", () => {
  const wrapped = buildPsWrapper(remoteDiskScript(), { pidFileName: "vs-remote-0123456789abcdef.pid", startMarker: makeStartMarker() });
  const len = `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShell(wrapped)}`.length;
  assert.ok(len < MAX_WIN_CMD_LEN, `${len}`);
  assert.ok(remoteDiskScript({ want: false }).includes("if($false)"));
});

test("a flagged remote host is probed at most every 30 min, alarms once with its dirs, and skips never alarm", async () => {
  let t = 1_000_000, free = null;
  const wants = [], logs = [];
  const alarm = createDiskAlarm({
    targets: [], now: () => t, log: async (type, text) => logs.push({ type, text }),
    remoteHosts: () => ["winbox"],
    remote: async ({ host, want }) => {
      assert.equal(host, "winbox");
      wants.push(want);
      if (free === "throw") throw new Error("ssh");
      return free === null ? null : { drive: "C:", free: free * G, total: 1000 * G, dirs: [{ name: "drat-build", bytes: 300 * G, partial: false }] };
    },
  });
  const tick = async () => { await alarm.tick(); t += 10 * MIN; };
  for (let i = 0; i < 4; i++) await tick(); // t+0 and t+30 probe
  assert.equal(wants.length, 2);
  assert.equal(logs.length, 0);
  free = "throw"; t += 30 * MIN; await tick();
  assert.equal(logs.length, 0);
  free = 100; t += 30 * MIN; await tick();
  t += 30 * MIN; await tick();
  const needs = logs.filter((l) => l.type === "needs-you");
  assert.equal(needs.length, 1);
  assert.equal(needs[0].text, "Disk low on winbox C: 100.0 GB free (10%). Biggest: drat-build 300G");
  assert.deepEqual(wants.slice(-2), [true, false]); // no walk while the episode is already raised
});

test("two volumes crossing in one tick walk the dirs once", async () => {
  let walks = 0;
  const logs = [];
  const alarm = createDiskAlarm({
    platform: "linux",
    targets: ["/a", "/b"],
    volumeKey: async (p) => `dev:${p}`,
    stat: async () => ({ total: 1000 * G, free: 100 * G }),
    top: async () => { walks++; return [{ name: "drat-build", bytes: 300 * G }]; },
    log: async (type, text) => logs.push({ type, text }),
  });
  await alarm.tick();
  assert.equal(logs.filter((l) => l.type === "needs-you" && l.text.endsWith("Biggest: drat-build 300G")).length, 2);
  assert.equal(walks, 1);
});

// 0.4.1-beta.1 H1 (rn-234f57b14a48): no built-in remote host. Empty config = no remote probe and no ssh/vs-remote spawn.
async function hostsHome(json) {
  const home = await mkdtemp(join(tmpdir(), "vs-h1-"));
  if (json !== undefined) await writeFile(join(home, "remote-hosts.json"), typeof json === "string" ? json : JSON.stringify(json));
  return home;
}

test("H1: no remote-hosts.json, no flag or a broken config = no remote probe host, and a tick spawns nothing", async () => {
  const homes = [await hostsHome(), await hostsHome({}), await hostsHome({ winbox: { sshHost: "winbox-ssh" } }), await hostsHome({ winbox: "winbox-ssh" }), await hostsHome("{nope")];
  try {
    for (const home of homes) {
      const env = { VIBESQUAD_HOME: home };
      assert.deepEqual(diskAlarmHosts({ env }), [], home);
      const spawns = [];
      const wiring = remoteProbeWiring({ env, exec: async (file, args) => { spawns.push(args); return { ok: true, out: "VSDISK|C:|1|10" }; } });
      const logs = [];
      const alarm = createDiskAlarm({ targets: [], now: () => 1_000_000, log: async (type, text) => logs.push({ type, text }), ...wiring });
      assert.deepEqual(await alarm.tick(), []);
      assert.equal(spawns.length, 0, "no vs remote / ssh child without a configured host");
      assert.equal(logs.length, 0);
    }
  } finally {
    for (const h of homes) await rm(h, { recursive: true, force: true });
  }
});

test("H1: a host with \"diskAlarm\": true in remote-hosts.json is still probed through vs remote <host>", async () => {
  const home = await hostsHome({ winbox: { sshHost: "winbox-ssh", max: 1, diskAlarm: true }, other: { sshHost: "other-ssh" } });
  try {
    const env = { VIBESQUAD_HOME: home };
    assert.deepEqual(diskAlarmHosts({ env }), ["winbox"]);
    const spawns = [];
    const wiring = remoteProbeWiring({ env, exec: async (file, args) => { spawns.push(args); return { ok: true, out: `VSDISK|C:|${100 * G}|${1000 * G}` }; } });
    const logs = [];
    const alarm = createDiskAlarm({ targets: [], now: () => 1_000_000, log: async (type, text) => logs.push({ type, text }), ...wiring });
    const res = await alarm.tick();
    assert.equal(spawns.length, 1);
    assert.deepEqual(spawns[0].slice(1, 4), ["remote", "winbox", "--ps"]);
    assert.equal(res[0].drive, "winbox C:");
    assert.ok(logs.some((l) => l.type === "needs-you" && l.text.startsWith("Disk low on winbox C: 100.0 GB free (10%)")), JSON.stringify(logs));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("scratch budgets sum all units, warn with ample disk free, and re-arm below the hysteresis band", async () => {
  const logs = [];
  const unit = (project, name, gib, partial = false) => ({ project, name, unit: true, bytes: gib * G, partial });
  let dirs = Array.from({ length: 6 }, (_, i) => unit("Alpha", `unit-${i}`, 4));
  dirs.push(unit("Beta", "large", 6));
  let scans = 0;
  const alarm = createDiskAlarm({
    targets: ["C:\\data"], platform: "win32",
    stat: async () => ({ total: 100 * G, free: 29 * G }),
    scanScratch: async () => { scans++; return dirs; },
    env: { VS_SCRATCH_PROJECT_WARN_GB: "23", VS_SCRATCH_UNIT_WARN_GB: "5" }, realertMs: 0,
    log: (type, text, fields) => logs.push({ type, text, ...fields }),
  });
  const warnings = () => logs.filter((l) => l.type === "needs-you");
  await alarm.tick();
  assert.equal(scans, 1);
  assert.ok(logs.some((l) => l.text === `scratch-size project=Alpha bytes=${24 * G}`));
  assert.deepEqual(warnings().map(({ kind, action }) => [kind, action]), [
    ["action", { verb: "sweep-apply", args: { project: "Alpha" } }],
    ["action", { verb: "sweep-apply", args: { project: "Beta" } }],
  ]);
  assert.match(warnings()[0].text, /project=Alpha 24G/);
  assert.match(warnings()[1].text, /unit=Beta\/large 6\.0G/);
  dirs = [unit("Beta", "large", 4.5)];
  await alarm.tick();
  dirs = [unit("Beta", "large", 1, true)];
  await alarm.tick();
  dirs = [unit("Beta", "large", 6)];
  await alarm.tick();
  assert.equal(warnings().length, 2);
  dirs = [unit("Beta", "large", 3)];
  await alarm.tick();
  dirs = [unit("Beta", "large", 6)];
  await alarm.tick();
  assert.equal(warnings().length, 3);
});

test("scratch budget episodes are independent and vanished keys re-arm after a complete scan", async () => {
  const unit = (project, gib) => ({ project, name: "large", unit: true, bytes: gib * G, partial: false });
  const logs = [];
  let dirs = [unit("Alpha", 12)];
  const alarm = createDiskAlarm({
    targets: [], scanScratch: async () => dirs, projectWarnBytes: 10 * G, unitWarnBytes: 5 * G, realertMs: 0,
    log: (type, text) => { if (type === "needs-you") logs.push(text); },
  });
  await alarm.tick();
  assert.match(logs[0], /project=Alpha .*unit=Alpha\/large/);
  dirs = [unit("Alpha", 9), unit("Beta", 6)];
  await alarm.tick();
  assert.match(logs[1], /unit=Beta\/large/);
  assert.doesNotMatch(logs[1], /Alpha|project=Beta/);
  dirs = [unit("Alpha", 9), unit("Beta", 11)];
  await alarm.tick();
  assert.match(logs[2], /project=Beta/);
  assert.doesNotMatch(logs[2], /Alpha|unit=Beta/);
  dirs = [];
  await alarm.tick();
  dirs = [unit("Alpha", 12)];
  await alarm.tick();
  assert.equal(logs.length, 4);
  assert.match(logs[3], /project=Alpha .*unit=Alpha\/large/);
});

test("scratch budget alarms for projects without a sweep action keep manual guidance", async () => {
  const warnings = [];
  const alarm = createDiskAlarm({
    targets: [], projectWarnBytes: 10 * G, unitWarnBytes: 5 * G,
    scanScratch: async () => [{ project: "Alpha.", name: "long".repeat(90), unit: true, bytes: 12 * G }],
    log: (type, text, fields) => { if (type === "needs-you") warnings.push({ text, fields }); },
  });
  await alarm.tick();
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].fields, undefined);
  assert.match(warnings[0].text, /vs scratch list.*\.vs-keep/);
  assert.ok(warnings[0].text.length <= NEEDS_YOU_MAX);
});

test("scratch size metrics are throttled per project unless size changes significantly", async () => {
  const MiB = 1024 ** 2;
  let minutes = 0;
  let alpha = 1000;
  let beta = 3000;
  const logs = [];
  const alarm = createDiskAlarm({
    targets: [], now: () => minutes * MIN,
    scanScratch: async () => [
      { project: "Alpha", bytes: alpha * MiB },
      { project: "Beta", bytes: beta * MiB },
    ],
    log: (type, text) => { if (type === "metric") logs.push(text); },
  });
  const metric = (project, mib) => `scratch-size project=${project} bytes=${mib * MiB}`;
  await alarm.tick();
  minutes = 10;
  alpha = 1050;
  beta = 3099;
  await alarm.tick();
  assert.deepEqual(logs, [metric("Alpha", 1000), metric("Beta", 3000)]);
  minutes = 20;
  alpha = 1051;
  await alarm.tick();
  minutes = 30;
  beta = 3100;
  await alarm.tick();
  minutes = 79;
  await alarm.tick();
  assert.deepEqual(logs.slice(2), [metric("Alpha", 1051), metric("Beta", 3100)]);
  minutes = 80;
  await alarm.tick();
  assert.deepEqual(logs.slice(4), [metric("Alpha", 1051)]);
  minutes = 90;
  await alarm.tick();
  assert.deepEqual(logs.slice(5), [metric("Beta", 3100)]);
});

test("scratch scan uses the configured root and includes empty units but excludes internal directories", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vs-diskalarm-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const path of ["Alpha/empty", ".registry/forge", ".trash/old"]) {
    await mkdir(join(root, path), { recursive: true });
  }
  const [, scratch] = managedRoots({ VIBESQUAD_SCRATCH_DIR: root });
  assert.equal(scratch, root);
  assert.deepEqual(await biggestDirs([scratch], { scratch: true, limit: Infinity }), [
    { name: "empty", bytes: 0, partial: false, project: "Alpha", unit: true },
  ]);
});

// idea-2844: one scratch-budget card per project; growth updates, a close plus the floor refiles.
test("scratch budget upserts: an open card is updated by a metric, never duplicated, even as the numbers grow", async () => {
  const logs = [];
  let gib = 23;
  let open = false;
  const alarm = createDiskAlarm({
    targets: [], projectWarnBytes: 20 * G, unitWarnBytes: 50 * G, realertMs: 0,
    scanScratch: async () => [{ project: "Alpha", name: "u", unit: true, bytes: gib * G, partial: false }],
    openScratchCard: async (p) => { assert.equal(p, "Alpha"); return open; },
    log: (type, text, fields) => logs.push({ type, text, ...fields }),
  });
  const cards = () => logs.filter((l) => l.type === "needs-you");
  await alarm.tick();
  assert.equal(cards().length, 1);
  open = true; // owner has not answered; a restart-like state loss must not matter
  for (gib of [24, 25]) {
    const fresh = createDiskAlarm({
      targets: [], projectWarnBytes: 20 * G, unitWarnBytes: 50 * G, realertMs: 0,
      scanScratch: async () => [{ project: "Alpha", name: "u", unit: true, bytes: gib * G, partial: false }],
      openScratchCard: async () => open, log: (type, text, fields) => logs.push({ type, text, ...fields }),
    });
    await fresh.tick();
  }
  assert.equal(cards().length, 1);
  const updates = logs.filter((l) => l.type === "metric" && /scratch-budget card open, updated/.test(l.text));
  assert.equal(updates.length, 2);
  assert.match(updates[1].text, new RegExp(`project=Alpha bytes=${25 * G}`));
});

test("scratch budget refiles after the card closes only past the re-alert floor, and fails closed on a lookup error", async () => {
  const logs = [];
  let t = 1_000_000;
  let gib = 12;
  let fail = false;
  const alarm = createDiskAlarm({
    targets: [], projectWarnBytes: 10 * G, unitWarnBytes: 50 * G, now: () => t,
    scanScratch: async () => [{ project: "Alpha", name: "u", unit: true, bytes: gib * G, partial: false }],
    openScratchCard: async () => { if (fail) throw new Error("log unreadable"); return false; }, // owner closed it
    log: (type, text) => logs.push({ type, text }),
  });
  const cards = () => logs.filter((l) => l.type === "needs-you").length;
  await alarm.tick();
  assert.equal(cards(), 1);
  gib = 5; await alarm.tick(); // re-arms
  t += 60 * 60_000; gib = 12; await alarm.tick();
  assert.equal(cards(), 1, "inside the 24h floor: no new card");
  assert.ok(logs.some((l) => l.type === "metric" && /card recent, updated/.test(l.text)));
  t += 24 * 60 * 60_000; fail = true; gib = 5; await alarm.tick(); gib = 12; await alarm.tick();
  assert.equal(cards(), 1, "a lookup failure files nothing");
  fail = false; await alarm.tick();
  assert.equal(cards(), 2, "closed + still over + past the floor = refile");
});

test("scratchCardMatches pairs a card with its project from the action or the text", () => {
  assert.equal(scratchCardMatches({ action: { verb: "sweep-apply", args: { project: "A" } } }, "A"), true);
  assert.equal(scratchCardMatches({ action: { verb: "sweep-apply", args: { project: "B" } } }, "A"), false);
  assert.equal(scratchCardMatches({ ask: "Scratch budget exceeded: project=A 25G" }, "A"), true);
  assert.equal(scratchCardMatches({ ask: "Scratch budget exceeded: project=AB 25G" }, "A"), false);
  assert.equal(scratchCardMatches({ ask: "Disk low" }, "A"), false);
});

// idea-2844 review: real Squad log, a restart (fresh alarm) must still see the open card, including unit-only and non-sweep projects.
test("restart safety: a fresh alarm finds the open card in a real log for sweep, non-sweep unit-only and long-name projects", async () => {
  const home = join(process.env.TMPDIR ?? tmpdir(), `da-2844-${process.pid}-${Date.now()}`);
  await mkdir(home, { recursive: true });
  try {
    const { appendVsLogEntry } = await import("../server/brainstorm.mjs");
    const mk = () => createDiskAlarm({
      targets: [], projectWarnBytes: 100 * G, unitWarnBytes: 5 * G, realertMs: 0,
      scanScratch: async () => [
        { project: "Alpha.", name: "Alpha./a-very-long-unit-name-that-gets-truncated-in-the-card", unit: true, bytes: 9 * G, partial: false },
        { project: "Alpha.x", name: "Alpha.x/u", unit: true, bytes: 9 * G, partial: false },
      ],
      openScratchCard: (p) => openScratchCardFromLog(p, { homeDir: home }),
      log: (type, text, fields) => appendVsLogEntry({ teamId: "vibesquad", laneId: "desk", agent: "vibesquad-server", type, text, ...fields }, { homeDir: home }),
    });
    const count = async () => (await (await import("../server/decisions.mjs")).collectOpenDecisions({ teams: [{ id: "vibesquad" }], agents: [], maxItems: Infinity, homeDir: home })).length;
    await mk().tick();
    assert.equal(await count(), 2);
    await mk().tick(); // "restart"
    await mk().tick();
    assert.equal(await count(), 2, "no duplicate cards after restarts");
    assert.equal(await openScratchCardFromLog("Alpha", { homeDir: home }), false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("scratch lookup: a hung lookup times out, fails closed, then files after repeated failures (never silent)", async () => {
  const logs = [];
  const alarm = createDiskAlarm({
    targets: [], projectWarnBytes: 10 * G, unitWarnBytes: 50 * G, realertMs: 0, lookupTimeoutMs: 5,
    scanScratch: async () => [{ project: "Alpha", name: "u", unit: true, bytes: 12 * G, partial: false }],
    openScratchCard: () => new Promise(() => {}),
    log: (type, text) => logs.push({ type, text }),
  });
  const cards = () => logs.filter((l) => l.type === "needs-you").length;
  await alarm.tick(); await alarm.tick();
  assert.equal(cards(), 0, "fails closed for the first failures");
  await alarm.tick();
  assert.equal(cards(), 1, "third consecutive failure files the card");
});

test("scratchCardMatches: leading (project) tag is exact and survives truncated rows", () => {
  assert.equal(scratchCardMatches({ ask: "Scratch budget exceeded (A): Alp 9G" }, "A"), true);
  assert.equal(scratchCardMatches({ ask: "Scratch budget exceeded (AB): A 9G" }, "A"), false);
  assert.equal(scratchCardMatches({ ask: "Scratch budget exceeded (A)" }, "A"), true);
  assert.equal(scratchCardMatches({ ask: "Scratch budget exceeded: unit=A/u 9G" }, "A"), true);
});
