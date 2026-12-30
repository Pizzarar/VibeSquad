// scripts/restart-runtime.mjs against stub runner/server processes (loopback http servers + a fake process table).
// Nothing here touches the real runner, server, desktop config dir or ~/.vibesquad: VIBESQUAD_HOME / config dir are temp dirs.
// Also covers the runner's POST /shutdown auth (same token gate as POST /agents).
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createServer as createRunnerServer } from "../runner/server.mjs";
import { Runner } from "../runner/runner.mjs";
import { parseArgs, bootDefault, restartRuntime, httpCall, drainTtlMs, procInfo, readLiveServerPid, detectSystemd, inUnitCgroup, systemdUnitName, systemctlUser, systemctlUserAsync, realSystemd, healthHeldTruth, spawnDetached } from "../scripts/restart-runtime.mjs";

// idea-471: the vs-rs- runner scratch dirs are created inline and never removed by the Runner. Collect and remove them
// after the file runs, even when a test fails (rmSync recursive+force with maxRetries covers Windows EBUSY).
const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });
const rsDir = () => { const d = mkdtempSync(path.join(os.tmpdir(), "vs-rs-")); tmpDirs.push(d); return d; };

const listen = (srv, port = 0) => new Promise((r) => srv.listen(port, "127.0.0.1", () => r(srv.address().port)));
const close = (srv) => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
const call = (port, method, route, headers = {}) => new Promise((resolve, reject) => {
  const req = http.request({ host: "127.0.0.1", port, method, path: route, headers }, (res) => {
    let s = ""; res.on("data", (c) => { s += c; }); res.on("end", () => resolve({ status: res.statusCode, body: s }));
  });
  req.on("error", reject); req.end(method === "POST" ? "{}" : undefined);
});

test("runner POST /shutdown: no token 401, wrong token 401, right token 202 + stop once; unconfigured token 403", async () => {
  let stops = 0;
  const runner = { live: new Map(), list: () => [] };
  const srv = createRunnerServer(runner, { token: "secret", hash: "h", onShutdown: () => { stops += 1; } });
  const port = await listen(srv);
  try {
    assert.equal((await call(port, "POST", "/shutdown")).status, 401);
    assert.equal((await call(port, "POST", "/shutdown", { authorization: "Bearer wrong" })).status, 401);
    assert.equal((await call(port, "POST", "/shutdown", { authorization: "secret" })).status, 401, "needs the Bearer scheme");
    assert.equal((await call(port, "GET", "/shutdown", { authorization: "Bearer secret" })).status, 404, "POST only");
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(stops, 0, "rejected calls never stop the runner");
    const ok = await call(port, "POST", "/shutdown", { authorization: "Bearer secret" });
    assert.equal(ok.status, 202);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(stops, 1);
  } finally { await close(srv); }
  const open = createRunnerServer(runner, { hash: "h", onShutdown: () => { stops += 1; } }); // no token configured: loopback alone is not enough
  const p2 = await listen(open);
  try {
    assert.equal((await call(p2, "POST", "/shutdown")).status, 403);
    assert.equal(stops, 1);
  } finally { await close(open); }
  const noHook = createRunnerServer(runner, { token: "secret", hash: "h" });
  const p3 = await listen(noHook);
  try { assert.equal((await call(p3, "POST", "/shutdown", { authorization: "Bearer secret" })).status, 403); } finally { await close(noHook); }
});

// Real Runner + real runner HTTP server (only the provider child is fake). Fail-first: with a plain runner.shutdown() every agent
// reads "exited" and cannot be resumed; the /shutdown path must leave a cut agent "lost" and an idle one "parked", both resumable.
test("runner POST /shutdown keeps agents resumable: cut agent reads lost, idle reads parked, both resume; the exit handler's second shutdown is a no-op", async () => {
  const starts = [];
  const adapter = {
    canPark: true,
    start({ id, emit, resume }) {
      const rec = { id, resume, emit, killed: 0 };
      starts.push(rec);
      setImmediate(() => emit("session", { sessionId: `sess-${id}` }));
      return { send() { emit("status", { status: "running" }); }, cancel() {}, kill() { rec.killed += 1; } };
    },
  };
  const runner = new Runner({ dir: rsDir(), adapters: { claude: adapter } });
  let shutdownDone;
  const stopped = new Promise((r) => { shutdownDone = r; });
  const srv = createRunnerServer(runner, { token: "t0k", hash: "h", onShutdown: () => { runner.shutdown({ keepResumable: true }); shutdownDone(); } });
  const port = await listen(srv);
  const auth = { authorization: "Bearer t0k" };
  const status = async (id) => JSON.parse((await call(port, "GET", `/agents/${id}`, auth)).body).status;
  try {
    const cut = runner.create({ provider: "claude", cwd: process.cwd(), prompt: "work", meta: {} }); // mid-turn
    const idle = runner.create({ provider: "claude", cwd: process.cwd(), meta: {} });
    await new Promise((r) => setTimeout(r, 30));
    starts.find((x) => x.id === idle).emit("status", { status: "idle" });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(await status(cut), "running");
    assert.equal(await status(idle), "idle");
    assert.equal((await call(port, "POST", "/shutdown")).status, 401);
    assert.equal((await call(port, "POST", "/shutdown", auth)).status, 202);
    await stopped;
    runner.shutdown(); // process.on('exit') runs this afterwards: must not write exit events now
    assert.equal(await status(cut), "lost", "cut agent is resumable, not exited");
    assert.equal(await status(idle), "parked");
    for (const id of [cut, idle]) assert.ok(runner.timeline(id).every((e) => e.type !== "exit"), `${id} has no exit event`);
    assert.ok(starts.every((x) => x.killed === 1), "every child stopped exactly once");
    const resumeFrom = starts.length;
    for (const id of [cut, idle]) assert.equal((await call(port, "POST", `/agents/${id}/resume`, auth)).status, 202, `resume ${id}`);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(starts.slice(resumeFrom).map((x) => x.resume).sort(), [`sess-${cut}`, `sess-${idle}`].sort(), "resumed from their saved sessions");
    assert.equal(await status(cut), "running", "the cut agent continues its turn (idea-126), never `starting` forever");
    assert.equal(await status(idle), "idle", "a prompt-less resume settles to idle once the adapter is up (never `starting` forever: idea-109)");
  } finally { await close(srv); }
  // Contrast (the old behaviour this replaces): a plain shutdown() exits every agent for good.
  const r2 = new Runner({ dir: rsDir(), adapters: { claude: adapter } });
  const id2 = r2.create({ provider: "claude", cwd: process.cwd(), prompt: "work", meta: {} });
  await new Promise((r) => setTimeout(r, 30));
  r2.shutdown();
  assert.equal(r2.status(id2).status, "exited");
  assert.equal(r2.resume(id2), false);
});

/** Fake machine: a stub runner + stub server, a fake process table, and deps for restartRuntime. */
async function world({ running = [0], held = null, liveAgents = null, supportsShutdown = true, serverBootsRunner = true, serveCmd = true, treeKill = false, strayAfterServerStop = false, swapRunnerOnFirstSleep = false, spoofAfterVerify = false, runnerRecycled = null, agentStatus = null, envExtra = {}, extraAgents = [], teams = null, supportsDrain = true, runnerInfo = null, oldRunnerHealthDown = false, heldWork = null } = {}) {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "vs-restart-"));
  const home = path.join(tmp, "runner");
  const configDir = path.join(tmp, "config");
  const outDir = path.join(tmp, "vs");
  mkdirSync(home, { recursive: true });
  const w = { tmp, home, configDir, outDir, calls: [], alive: new Set(), hardKills: [], spawned: [], markerSeenAtSpawn: [], pidSeq: 1000, shutdownAuth: [], serverInfoCalls: 0, allSrvs: [], runnerInfoCalls: 0, unwedgeBodies: [], spawnEnvs: [], vsCalls: [], drainCalls: [] };
  const agents = { current: [
    { id: "rn-old-lost", status: "lost" }, { id: "rn-busy", status: "running" }, { id: "rn-idle", status: "idle" }, ...extraAgents,
  ] };
  let runnerSrv = null;
  let runnerState = null;
  const startRunner = async (hash) => {
    const token = `tok-${w.pidSeq}`;
    const pid = ++w.pidSeq;
    const polls = [...running];
    const heldPolls = held ? [...held] : null; // each entry: the heldAgents ids /health reports on that poll
    const st = { pid, token, hash, srv: null, dead: false };
    st.srv = http.createServer((req, res) => {
      const json = (c, b) => { res.writeHead(c, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
      if (req.headers.authorization !== `Bearer ${token}`) return json(401, { error: "unauthorized" });
      const url = req.url.split("?")[0];
      if (url === "/health") {
        if (oldRunnerHealthDown && hash === "old-hash") return json(503, { error: "wedged" });
        // A held entry is an id list (heldWork from the world), or (idea-604) { ids, work } for that poll's own heldWork,
        // { fail: true } for a /health that errors, { bare: true } for a 200 that carries no held list at all.
        const e = heldPolls ? (heldPolls.length > 1 ? heldPolls.shift() : heldPolls[0]) : undefined;
        w.healthPolls = (w.healthPolls ?? 0) + 1;
        if (e?.fail) { res.destroy(); return; }
        const runNow = polls.length > 1 ? polls.shift() : polls[0];
        if (e?.bare) return json(200, { ok: true, running: runNow, pid, hash });
        const h = Array.isArray(e) ? e : e?.ids;
        const hw = Array.isArray(e) ? heldWork : e?.work;
        const la = typeof liveAgents === "function" ? liveAgents() : liveAgents;
        return json(200, { ok: true, running: runNow, ...(Array.isArray(la) ? { liveAgents: la } : {}), ...(h ? { held: h.length, heldAgents: h, ...(hw ? { heldWork: Object.fromEntries(h.filter((id) => hw[id]).map((id) => [id, hw[id]])) } : {}) } : {}), pid, hash });
      }
      const one = /^\/agents\/([^/]+)$/.exec(url);
      if (one && req.method === "GET" && agentStatus) { // agentStatus(id) -> the agent's status right now (per-id GET)
        const s = agentStatus(one[1]);
        return s ? json(200, { id: one[1], status: s }) : json(404, { error: "no such agent" });
      }
      const uw = /^\/agents\/([^/]+)\/unwedge$/.exec(url);
      if (uw && req.method === "POST") {
        let b = ""; req.on("data", (c) => { b += c; });
        req.on("end", () => { const body = JSON.parse(b || "{}"); w.calls.push(`unwedge ${uw[1]} ${body.retry ? "retry" : "fail"}`); w.unwedgeBodies.push(body); json(200, { ok: true, action: body.retry ? "retried" : "failed" }); });
        return;
      }
      if (url === "/agents") return json(200, { agents: agents.current });
      if (url === "/shutdown" && req.method === "POST") {
        w.shutdownAuth.push(req.headers.authorization);
        if (!supportsShutdown) return json(404, { error: "not found" });
        json(202, { ok: true });
        setImmediate(() => { st.dead = true; w.alive.delete(pid); rmSync(path.join(home, "runner.json"), { force: true }); close(st.srv); });
        return;
      }
      if (url === "/drain") { // restart drain (ideas 198 + 186): records { pid, method, body }; st.drain mirrors the runner's state
        let b = ""; req.on("data", (c) => { b += c; });
        req.on("end", () => {
          const body = b ? JSON.parse(b) : null;
          w.drainCalls.push({ pid, method: req.method, body });
          if (!supportsDrain) return json(404, { error: "not found" });
          if (req.method === "POST") { st.drain = { since: Date.now(), until: Date.now() + body.ttlMs, reason: body.reason }; return json(200, { ok: true, drain: st.drain }); }
          if (req.method === "DELETE") { const was = !!st.drain; st.drain = null; return json(200, { ok: true, cleared: was, drain: null }); }
          return json(404, {});
        });
        return;
      }
      const m = /^\/agents\/([^/]+)\/resume$/.exec(url);
      if (m && req.method === "POST") { w.calls.push(`resume ${m[1]}`); return json(202, { ok: true }); }
      return json(404, {});
    });
    const port = await listen(st.srv);
    writeFileSync(path.join(home, "token"), token);
    writeFileSync(path.join(home, "runner.json"), JSON.stringify({ port, pid, startedAt: Date.now() }));
    w.alive.add(pid);
    runnerState = st; runnerSrv = st.srv; w.allSrvs.push(st.srv);
    return st;
  };
  let serverSrv = null;
  let serverPid = null;
  const startServer = async (port) => {
    serverPid = ++w.pidSeq;
    serverSrv = http.createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true })); });
    await listen(serverSrv, port);
    w.alive.add(serverPid);
    return serverPid;
  };
  const sp = http.createServer(); const serverPort = await listen(sp); await close(sp);
  await startServer(serverPort);
  await startRunner("old-hash");
  agents.current[1].status = "running";

  w.lookups = [];
  const deps = {
    // coordinated drain: the real helpers over a test teams registry; `vs` calls are recorded, never run
    coord: async () => { const m = await import("../server/restart-coord.mjs"); return teams ? { ...m, holderLeads: (h, a) => m.holderLeads(h, a, teams) } : m; },
    runVs: (args) => { w.vsCalls.push(args); return { ok: true }; },
    // fakes only: no test may reach the real reg.exe / where.exe / filesystem for the shell-env repair (Bug19 M2)
    regQuery: (key, name = "Path") => { w.lookups.push(`reg ${key} ${name}`); if (name !== "Path") throw new Error("no such value"); return { type: "REG_SZ", value: String.raw`C:\Windows\system32` }; },
    exists: (p) => { w.lookups.push(`exists ${p}`); return false; },
    which: () => { w.lookups.push("which"); return ""; },
    serverStopMode: treeKill ? "tree-kill" : "graceful",
    sleep: async (ms) => {
      if (swapRunnerOnFirstSleep && !w.swapped) { // the runner restarted on its own while we waited: new pid, port and token
        w.swapped = true;
        const old = runnerState; w.alive.delete(old.pid); await close(old.srv);
        await startRunner("swapped-hash");
      }
      await new Promise((r) => setTimeout(r, Math.min(ms, 5)));
    },
    pidAlive: (pid) => w.alive.has(pid),
    procEnv: (pid) => (pid === serverPid ? { VIBESQUAD_HOME: outDir } : null),
    procInfo: (pid) => {
      if (!w.alive.has(pid)) return null;
      if (pid !== serverPid) {
        w.runnerInfoCalls += 1;
        if (runnerInfo) return runnerInfo(pid, w); // idea-328: the process query result for a runner pid (e.g. cmd unreadable)
        // runnerRecycled "detect": the pid in runner.json already belongs to something else; "late": it is recycled after detection
        const recycled = runnerRecycled === "detect" || (runnerRecycled === "late" && w.runnerInfoCalls > 2);
        return { pid, ppid: 1, cmd: recycled ? "notepad.exe" : "node runner/server.mjs" };
      }
      w.serverInfoCalls += 1;
      const spoof = spoofAfterVerify && w.serverInfoCalls > 3; // the pid was reused between the check and the kill
      return { pid, ppid: 1, cmd: spoof || !serveCmd ? "something-else.exe" : "\"C:\\rt\\node.exe\" server/serve.mjs" };
    },
    listenerPid: () => (serverSrv?.listening ? serverPid : null),
    termGracefully: (pid) => { w.calls.push(`term ${pid}`); if (pid === serverPid) { w.alive.delete(pid); close(serverSrv); if (strayAfterServerStop) startRunner("stray-hash"); } },
    killHard: (pid) => {
      w.hardKills.push(pid); w.alive.delete(pid);
      if (pid === serverPid) { close(serverSrv); if (strayAfterServerStop) startRunner("stray-hash"); }
      if (runnerState?.pid === pid) { runnerState.dead = true; close(runnerSrv); }
    },
    spawnDetached: (cmd, args, o) => {
      w.spawnEnvs.push(o?.env);
      w.markerSeenAtSpawn.push(existsSync(path.join(configDir, "server.restarting")));
      const isServer = args.some((a) => /serve\.mjs/.test(a));
      w.spawned.push(isServer ? "server" : "runner");
      const pid = isServer ? null : w.pidSeq + 1;
      if (isServer) {
        startServer(serverPort).then(async () => { agents.current[1].status = "lost"; if (serverBootsRunner) await startRunner("new-hash"); });
        return w.pidSeq + 1;
      }
      agents.current[1].status = "lost";
      startRunner("new-hash");
      return pid;
    },
  };
  w.deps = deps;
  w.agents = agents;
  w.envExtra = envExtra;
  const env = { ...process.env, VIBESQUAD_HOME: outDir, VIBESQUAD_DESKTOP_CONFIG_DIR: configDir, ...envExtra };
  w.opts = (extra = {}) => ({ ...parseArgs(["--stop-timeout", "2", "--wait-timeout", "5"]), home, port: serverPort, configDir, outDir, runtimeDir: tmp, node: process.execPath, ...extra });
  w.run = (extra, logs = [], depsOver = {}, envOver = null) => restartRuntime(w.opts(extra), { ...deps, ...depsOver }, envOver ?? env, (l) => logs.push(l));
  w.cleanup = async () => { for (const s of [...w.allSrvs, serverSrv]) if (s?.listening) await close(s); rmSync(tmp, { recursive: true, force: true }); };
  w.runner = () => runnerState;
  w.startRunner = startRunner;
  // forge-host R: a fake systemctl starts/stops the same stub server the detached spawn would
  w.serverPid = () => serverPid;
  w.bootServer = () => { w.booting = startServer(serverPort).then(async () => { agents.current[1].status = "lost"; if (serverBootsRunner) await startRunner("new-hash"); }); return serverPid; };
  w.stopServer = () => { w.alive.delete(serverPid); close(serverSrv); };
  return w;
}

test("full restart: marker held while working, graceful stops, server boots the runner, only restart-lost agents resumed, result file", async () => {
  const w = await world({ running: [2, 1, 0] });
  try {
    const logs = [];
    const r = await w.run({}, logs);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    const names = r.steps.map((s) => s.step);
    const order = ["marker touched", "waiting for runner idle", "runner idle", "snapshot before stop", "runner stopped gracefully", "server stopped gracefully", "server started", "server healthy", "verified", "resumed lost agents", "marker cleared"];
    let last = -1;
    for (const n of order) { const i = names.indexOf(n); assert.ok(i > last, `${n} after ${order[order.indexOf(n) - 1]} (got ${names.join(" | ")})`); last = i; }
    assert.ok(logs.every((l) => /^\[\d{4}-\d\d-\d\dT[\d:.]+Z\]|^result:/.test(l)), "every step line is timestamped");
    assert.deepEqual(w.hardKills, [], "no force kill on the graceful path");
    assert.deepEqual(w.shutdownAuth.length, 1);
    assert.match(w.shutdownAuth[0], /^Bearer tok-/, "shutdown sent with the runner token");
    assert.deepEqual(w.markerSeenAtSpawn, [true], "desktop marker present when the server is started");
    assert.equal(existsSync(path.join(w.configDir, "server.restarting")), false, "marker cleared at the end");
    assert.equal(existsSync(path.join(w.outDir, "restart-runtime.lock")), false, "lock released");
    assert.equal(r.oldHash, "old-hash");
    assert.equal(r.newHash, "new-hash");
    assert.deepEqual(r.resumedAgents.map((a) => a.id), ["rn-busy"], "the 238-style historic lost roster is not woken");
    assert.deepEqual(w.calls.filter((c) => c.startsWith("resume")), ["resume rn-busy"]);
    const file = readdirSync(w.outDir).find((f) => /^restart-.*\.json$/.test(f));
    const saved = JSON.parse(readFileSync(path.join(w.outDir, file), "utf8"));
    assert.equal(saved.ok, true);
    assert.ok(saved.steps.length >= order.length);
    assert.equal(readFileSync(path.join(w.configDir, "server.pid"), "utf8").length > 0, true, "server.pid written like the desktop launcher");
  } finally { await w.cleanup(); }
});

test("runner not booted by the server: started directly after the grace window; wait timeout proceeds and records cut agents", async () => {
  const w = await world({ running: [1], serverBootsRunner: false });
  try {
    const r = await w.run({ waitTimeoutSec: 0.02, runnerBootMs: 300 });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(r.cutAgents.map((a) => a.id), ["rn-busy"]);
    assert.deepEqual(w.spawned, ["server", "runner"]);
    assert.equal(r.steps.some((s) => s.step === "wait timed out, proceeding"), true);
  } finally { await w.cleanup(); }
});

test("runner without /shutdown: forced only because graceful is unavailable, recorded; --no-force refuses and kills nothing", async () => {
  const w = await world({ supportsShutdown: false });
  try {
    const r = await w.run({});
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(r.forced.map((f) => f.label), ["runner"]);
    assert.match(r.forced[0].reason, /no \/shutdown/);
  } finally { await w.cleanup(); }
  const w2 = await world({ supportsShutdown: false });
  try {
    const r = await w2.run({ force: false });
    assert.equal(r.ok, false);
    assert.deepEqual(w2.hardKills, []);
    assert.equal(existsSync(path.join(w2.configDir, "server.restarting")), false, "marker cleared even on failure");
    assert.ok(r.errors.some((e) => /--no-force/.test(e)));
  } finally { await w2.cleanup(); }
});

test("idempotent: a live holder makes a second run a no-op; a dead holder's lock is taken over", async () => {
  const w = await world();
  try {
    mkdirSync(w.outDir, { recursive: true });
    writeFileSync(path.join(w.outDir, "restart-runtime.lock"), JSON.stringify({ pid: w.runner().pid, at: Date.now() })); // alive in the fake table
    const r = await w.run({});
    assert.equal(r.alreadyRunning, true);
    assert.equal(r.ok, false);
    assert.deepEqual(w.calls, []);
    assert.deepEqual(w.shutdownAuth, [], "nothing was stopped");
    assert.equal(existsSync(path.join(w.outDir, "restart-runtime.lock")), true, "the holder's lock is left alone");
    writeFileSync(path.join(w.outDir, "restart-runtime.lock"), JSON.stringify({ pid: 424242, at: Date.now() })); // dead
    const r2 = await w.run({});
    assert.equal(r2.ok, true, JSON.stringify(r2.errors));
  } finally { await w.cleanup(); }
});

test("refuses to stop a process on the server port that is not serve.mjs", async () => {
  const w = await world({ serveCmd: false });
  try {
    const r = await w.run({});
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /not serve\.mjs/.test(e)));
    assert.deepEqual(w.hardKills, []);
    assert.deepEqual(w.shutdownAuth, [], "preflight refuses before the runner is stopped");
  } finally { await w.cleanup(); }
});

test("dry run: prints the plan with detections and changes nothing", async () => {
  const w = await world();
  try {
    const r = await w.run({ dryRun: true });
    assert.equal(r.ok, true);
    assert.equal(r.plan.detected.runner.alive, true);
    assert.equal(r.plan.detected.server.isServe, true);
    assert.deepEqual(r.plan.detected.runningAgents.map((a) => a.id), ["rn-busy"]);
    assert.deepEqual(r.plan.detected.lostAgents.map((a) => a.id), ["rn-old-lost"]);
    assert.ok(r.plan.steps.length >= 8);
    assert.equal(existsSync(path.join(w.configDir, "server.restarting")), false);
    assert.equal(existsSync(path.join(w.outDir, "restart-runtime.lock")), false);
    assert.deepEqual([w.calls, w.shutdownAuth, w.spawned, w.hardKills], [[], [], [], []]);
  } finally { await w.cleanup(); }
});

test("parseArgs: defaults and overrides; unknown flag throws", () => {
  const d = parseArgs([]);
  assert.deepEqual([d.waitTimeoutSec, d.force, d.resume, d.wait, d.dryRun], [600, true, true, true, false]);
  const o = parseArgs(["--dry-run", "--wait-timeout", "30", "--no-force", "--no-resume", "--no-wait", "--port", "9"]);
  assert.deepEqual([o.waitTimeoutSec, o.force, o.resume, o.wait, o.dryRun, o.port], [30, false, false, false, true, 9]);
  assert.throws(() => parseArgs(["--bogus"]));
});


test("Windows-style server stop: one tree kill (no graceful attempt, no 30s burn), --no-force does not make it fail; pid identity re-verified before the kill", async () => {
  const w = await world({ treeKill: true });
  try {
    const r = await w.run({ force: false, stopTimeoutSec: 2 });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.serverStop, "tree-kill");
    assert.equal(w.calls.some((c) => c.startsWith("term")), false, "no plain taskkill attempt");
    assert.equal(w.hardKills.length, 1);
    const names = r.steps.map((s) => s.step);
    assert.ok(names.indexOf("runner stopped gracefully") < names.indexOf("server tree-killed"), "runner first");
  } finally { await w.cleanup(); }
  const w2 = await world({ treeKill: true, spoofAfterVerify: true });
  try {
    const r = await w2.run({});
    assert.equal(r.ok, false);
    assert.deepEqual(w2.hardKills, [], "a pid that stopped being serve.mjs is never killed");
    assert.ok(r.errors.some((e) => /changed identity/.test(e)));
  } finally { await w2.cleanup(); }
});

test("a runner the old server respawned in the gap is swept before our start", async () => {
  const w = await world({ treeKill: true, strayAfterServerStop: true });
  try {
    const r = await w.run({ runnerBootMs: 300 });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.ok(r.steps.some((s) => s.step === "stray runner found after server stop"));
    assert.equal(w.shutdownAuth.length, 2, "original + stray both shut down");
  } finally { await w.cleanup(); }
});

test("runner pid/port/token re-detected right before /shutdown (it restarted during the wait)", async () => {
  const w = await world({ running: [3], swapRunnerOnFirstSleep: true });
  try {
    const first = w.runner().token;
    const r = await w.run({});
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(w.shutdownAuth.length, 1);
    assert.notEqual(w.shutdownAuth[0], `Bearer ${first}`, "the old token was not reused");
    assert.equal(r.steps.filter((s) => s.step === "runner stopped gracefully").length, 1);
  } finally { await w.cleanup(); }
});

test("detection runs under the lock: a refused second run never reads or touches anything", async () => {
  const w = await world();
  try {
    mkdirSync(w.outDir, { recursive: true });
    writeFileSync(path.join(w.outDir, "restart-runtime.lock"), JSON.stringify({ pid: w.runner().pid, at: Date.now() }));
    const before = w.serverInfoCalls;
    const r = await w.run({});
    assert.equal(r.alreadyRunning, true);
    assert.equal(w.serverInfoCalls, before, "no detection happened before the lock was won");
    assert.equal(existsSync(path.join(w.configDir, "server.restarting")), false);
  } finally { await w.cleanup(); }
});

// idea-355: `vs restart` started via PowerShell Start-Process never ran and left no restart-*.json. Every launch failure is
// now loud: non-zero (throw), a log line, and a failed restart-<ts>.json (launchFailed) that `vs watch --restart` reports.
test("idea-355: confirmRestartStarted: started once the log has the line; exited when the pid dies first; unconfirmed on timeout", async () => {
  const { confirmRestartStarted, RESTART_STARTED_LINE } = await import("../cli/vs.mjs");
  const { STARTED_LINE } = await import("../scripts/restart-runtime.mjs");
  assert.equal(RESTART_STARTED_LINE, STARTED_LINE, "the CLI mirror matches the script");
  const dir = mkdtempSync(path.join(os.tmpdir(), "vs-355-"));
  try {
    const log = path.join(dir, "r.log");
    let t = 0; const clock = { now: () => t, sleep: async (ms) => { t += ms; } };
    writeFileSync(log, `[x] ${STARTED_LINE} (pid 5)\n`);
    assert.equal(await confirmRestartStarted(log, 5, { alive: () => true, ...clock }), "started");
    writeFileSync(log, "[x] vs restart: launching\n");
    assert.equal(await confirmRestartStarted(log, 5, { alive: () => false, ...clock }), "exited");
    assert.equal(await confirmRestartStarted(log, null, { alive: () => true, ...clock }), "exited", "no pid is never 'started'");
    assert.equal(await confirmRestartStarted(log, 5, { alive: () => true, timeoutMs: 1000, ...clock }), "unconfirmed");
    let polls = 0;
    const late = await confirmRestartStarted(log, 5, { alive: () => true, now: clock.now, sleep: async (ms) => { t += ms; if (++polls === 3) writeFileSync(log, `${STARTED_LINE}\n`, { flag: "a" }); } });
    assert.equal(late, "started");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("idea-355: a detached launch that never runs (or returns no pid) fails loudly with a failed restart-<ts>.json", async () => {
  const { commandRestart } = await import("../cli/vs.mjs");
  const teams = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }] }];
  const home = mkdtempSync(path.join(os.tmpdir(), "vs-355-home-"));
  const results = () => readdirSync(home).filter((f) => /^restart-.*\.json$/.test(f)).map((f) => JSON.parse(readFileSync(path.join(home, f), "utf8")));
  const quiet = async (fn) => { const orig = process.stdout.write.bind(process.stdout); process.stdout.write = () => true; try { return await fn(); } finally { process.stdout.write = orig; } };
  const base = { env: { VIBESQUAD_HOME: home }, teams, hasOwnerProof: () => true, drainGuard: () => ({ pending: [] }) };
  try {
    await assert.rejects(quiet(() => commandRestart({}, { ...base, spawnFn: () => 4321, confirmStart: async () => "exited" })), /pid 4321 exited without starting[\s\S]*result: /);
    let recs = results();
    assert.equal(recs.length, 1);
    assert.equal(recs[0].ok, false);
    assert.equal(recs[0].launchFailed, true);
    assert.match(recs[0].errors[0], /^launch: restart script pid 4321 exited without starting/);
    assert.match(readFileSync(recs[0].log, "utf8"), /vs restart: restart script pid 4321 exited without starting/, "the log says so too");
    rmSync(path.join(home, readdirSync(home).find((f) => /^restart-.*\.json$/.test(f))));

    await assert.rejects(quiet(() => commandRestart({}, { ...base, spawnFn: () => undefined })), /returned no pid/);
    assert.equal(results().length, 1);
    for (const f of readdirSync(home).filter((f) => /^restart-.*\.json$/.test(f))) rmSync(path.join(home, f));

    // started (or alive but slow): success, no failure record
    assert.equal(await quiet(() => commandRestart({}, { ...base, spawnFn: () => 4321, confirmStart: async () => "started" })), 0);
    assert.equal(await quiet(() => commandRestart({}, { ...base, spawnFn: () => 4321, confirmStart: async () => "unconfirmed" })), 0);
    assert.equal(results().length, 0);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("vs restart: --timeout must be a positive integer; unsafe launch args rejected; caller gate; env passed as flags", async () => {
  const { commandRestart, assertRestartCaller } = await import("../cli/vs.mjs");
  const teams = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }, { id: "bug-chaser" }] }];
  const owner = { hasOwnerProof: () => true }; // the owner's shell: no agent id + a readable local token (X1b)
  const run = async (flags, opts = {}) => {
    const seen = [];
    const out = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = (c) => { out.push(String(c)); return true; };
    try { return { code: await commandRestart(flags, { spawnFn: (exe, args) => { seen.push(args); return 4321; }, env: {}, teams, ...owner, drainGuard: () => ({ pending: [] }), ...opts }), seen, out: out.join("") }; } finally { process.stdout.write = orig; }
  };
  const ok = await run({ timeout: "90", noForce: true });
  assert.equal(ok.code, 0);
  assert.ok(ok.seen[0][0].split(path.sep).join("/").endsWith("scripts/restart-runtime.mjs"));
  assert.deepEqual(ok.seen[0].slice(3), ["--no-force", "--wait-timeout", "90"]);
  assert.match(ok.out, /restart launched \(pid 4321\)/);
  assert.deepEqual((await run({ killBackground: true })).seen[0].slice(3), ["--kill-background"], "background work is only killed when asked (idea-88)");
  for (const bad of ["0", "-5", "1.5", "abc", "10 --no-wait", "1e3", ""]) await assert.rejects(run({ timeout: bad }), /positive integer/, bad);
  // WMI CommandLine: a quote or control char in any path (e.g. VIBESQUAD_HOME) is refused, never escaped into the string
  await assert.rejects(run({}, { env: { VIBESQUAD_HOME: 'C:\\x" --evil "' } }), /quote or control/);
  await assert.rejects(run({}, { env: { VIBESQUAD_HOME: "C:\\x\ny" } }), /quote or control/);
  // WMI drops our env, so the values travel as flags
  const home = mkdtempSync(path.join(os.tmpdir(), "vs-home-"));
  tmpDirs.push(home); // commandRestart creates <home>/logs; clean it up (idea-471)
  const env = await run({}, { env: { VIBESQUAD_HOME: home, VIBESQUAD_DESKTOP_CONFIG_DIR: path.join(os.tmpdir(), "cfg-x"), VIBESQUAD_PORT: "4999" } });
  const a = env.seen[0];
  for (const f of ["--vs-home", "--home", "--out-dir", "--config-dir", "--port"]) assert.ok(a.includes(f), f);
  assert.equal(a[a.indexOf("--port") + 1], "4999");
  assert.equal(a[a.indexOf("--home") + 1], path.join(home, "runner"));
  // caller gate (X1b guard): no agent id needs owner proof; an empty env has none (no home, no local token)
  const as = (role, lane) => ({ role, lane, team: { id: "vibesquad" } });
  const agentEnv = { VS_AGENT_ID: "rn-abcdef123456" };
  await assert.rejects(assertRestartCaller(null, teams, {}), /no owner proof/, "a scrubbed shell is not the owner");
  await assert.rejects(run({}, { hasOwnerProof: undefined, env: {} }), /no owner proof/);
  const ownerHome = mkdtempSync(path.join(os.tmpdir(), "vs-owner-"));
  tmpDirs.push(ownerHome); // cleaned by test.after even if an assert below throws
  writeFileSync(path.join(ownerHome, "local-token"), "a".repeat(64) + "\n");
  await assert.doesNotReject(assertRestartCaller(null, teams, { VIBESQUAD_HOME: ownerHome }), "owner shell: the local token is the proof");
  await assert.rejects(assertRestartCaller(null, teams, { VIBESQUAD_HOME: ownerHome, VS_AGENT_ID: "rn-abcdef123456" }), /403/, "an agent id is never the owner, whatever it can read; without a token it is refused outright (X1d)");
  await assert.rejects(assertRestartCaller(as("worker", "bug-chaser"), teams, agentEnv), /only the owner or the Overlord/);
  await assert.rejects(assertRestartCaller(as("lead", "bug-chaser"), teams, agentEnv), /only the owner or the Overlord/, "a non-hub lead");
  await assert.rejects(assertRestartCaller(as("brainstorm", "vibesquad"), teams, agentEnv), /only the owner/);
  await assert.doesNotReject(assertRestartCaller(as("lead", "vibesquad"), teams, agentEnv), "hub lead = Overlord");
  const multiple = [
    { id: "vibesquad", lanes: [{ id: "current", hub: true }, { id: "retired", hub: true, state: "removed" }] },
    { id: "other", lanes: [{ id: "foreign", hub: true, aliases: ["elsewhere"], code: "oth" }] },
  ];
  await assert.doesNotReject(assertRestartCaller(as("lead", "current"), multiple, agentEnv));
  for (const lane of ["retired", "foreign", "elsewhere", "@oth"]) {
    await assert.rejects(assertRestartCaller(as("lead", lane), multiple, agentEnv), /only the owner or the Overlord/, lane);
  }
  // X1d guard: an rn- id without a token is a 403 before the runner is asked, even if VS_ROLE/VS_LANE/VS_TEAM claim to be
  // the Overlord; the disk record is never consulted (the X1a-X1b rollout fallback and its flag are gone).
  const spoof = { VS_AGENT_ID: "rn-deadbeef0000", VS_ROLE: "lead", VS_LANE: "vibesquad", VS_TEAM: "vibesquad" };
  const verifyNever = async () => { throw new Error("verify must not be called without a token"); };
  await assert.rejects(assertRestartCaller(null, teams, spoof, { verify: verifyNever }), /403/, "no token: 403, no runner call");
  await assert.rejects(run({}, { env: spoof, verify: verifyNever }), /403/);
  await assert.rejects(assertRestartCaller(null, teams, { ...spoof, VS_AGENT_TOKEN_REQUIRED: "0" }, { verify: verifyNever }), /403/, "the old flag does not bring the record-based fallback back");
  await assert.rejects(run({}, { identity: as("worker", "bug-chaser"), env: agentEnv }), /only the owner/);
  assert.equal((await run({}, { identity: as("lead", "vibesquad"), env: agentEnv })).code, 0);
  // X1b: with a token the runner decides (GET /verify-agent). A wrong token is 403.
  const tokenEnv = { ...spoof, VS_AGENT_TOKEN: "t0k" };
  const verifyOk = async ({ id, token }) => { assert.deepEqual([id, token], ["rn-deadbeef0000", "t0k"]); return { id, role: "lead", lane: "vibesquad", team: "vibesquad", overlord: true }; };
  const verify403 = async () => { throw Object.assign(new Error("agent token invalid"), { status: 403 }); };
  await assert.doesNotReject(assertRestartCaller(null, teams, tokenEnv, { verify: verifyOk }), "verified Overlord");
  await assert.rejects(assertRestartCaller(null, teams, tokenEnv, { verify: verify403 }), /403/, "a wrong token is refused whatever the env claims");
  await assert.rejects(assertRestartCaller(null, teams, tokenEnv, { verify: async ({ id }) => ({ id, role: "worker", lane: "bug-chaser", team: "vibesquad" }) }), /only the owner/, "the runner's record decides the role");
  await assert.rejects(run({}, { env: tokenEnv, verify: verify403 }), /403/);
});

test("X1b: a restart launched from an env with an agent id/token starts the server and runner without them", async () => {
  const w = await world({ serverBootsRunner: false, envExtra: { VS_AGENT_ID: "rn-lead-shell", PASEO_AGENT_ID: "rn-lead-shell", VS_AGENT_TOKEN: "s3cret-agent-token" } });
  try {
    const r = await w.run({});
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.deepEqual(w.spawned, ["server", "runner"], "both children were launched by the restart");
    assert.equal(w.spawnEnvs.length, 2);
    for (const e of w.spawnEnvs) {
      assert.ok(e && typeof e === "object", "a launch env was passed");
      for (const k of ["VS_AGENT_ID", "PASEO_AGENT_ID", "VS_AGENT_TOKEN"]) assert.equal(k in e, false, `${k} must not reach the child`);
      assert.equal(e.VIBESQUAD_HOME, w.outDir, "the rest of the env still passes through");
    }
    assert.equal(JSON.stringify(w.spawnEnvs).includes("s3cret-agent-token"), false, "the token string never reaches a child");
  } finally {
    await w.cleanup();
  }
});

test("recycled runner pid: never killed (cmdline must be the runner) at detect time or right before the kill", async () => {
  // runner.json names a pid that is now an unrelated process, and /shutdown would 404 -> the force path
  const w = await world({ supportsShutdown: false, runnerRecycled: "detect" });
  try {
    const r = await w.run({ runnerBootMs: 300 });
    assert.equal(w.hardKills.includes(w.runner().pid), false, "the recycled pid was not killed");
    assert.equal(w.shutdownAuth.length, 0, "no shutdown sent to a non-runner");
    assert.ok(r.steps.some((s) => s.step === "runner not running" && /recycled/.test(s.note ?? "")));
    assert.equal(r.forced.some((f) => f.label === "runner"), false);
  } finally { await w.cleanup(); }
  // recycled between detection and the kill
  const w2 = await world({ supportsShutdown: false, runnerRecycled: "late" });
  try {
    const r = await w2.run({});
    assert.equal(r.ok, false);
    assert.deepEqual(w2.hardKills, [], "nothing killed");
    assert.ok(r.errors.some((e) => /no longer the runner/.test(e)));
  } finally { await w2.cleanup(); }
});

// idea-328 (11-18 13:01Z): procInfo came back empty under load right after the idle wait, the runner was called "recycled" and
// skipped, and the server tree-kill took it without /shutdown, parking or the fold-index save. An unreadable command line is
// UNKNOWN: the token-checked /health decides; only a readable command line that is something else counts as recycled.
const unreadable = (pid) => ({ pid, ppid: null, cmd: "", unknown: true });

test("idea-328: unreadable runner cmdline + healthy /health -> confirmed runner, graceful /shutdown path", async () => {
  const w = await world({ running: [0], runnerInfo: unreadable });
  try {
    const r = await w.run({});
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    const names = r.steps.map((s) => s.step);
    assert.ok(names.includes("runner idle"), "the idle wait ran against the confirmed runner");
    assert.ok(names.includes("snapshot before stop"));
    assert.ok(names.includes("runner stopped gracefully"), names.join(" | "));
    assert.equal(names.includes("runner not running"), false, "not skipped as recycled");
    assert.equal(w.shutdownAuth.length, 1, "graceful /shutdown sent once");
    assert.deepEqual(w.hardKills, [], "nothing force-killed");
    assert.equal(r.newHash, "new-hash");
  } finally { await w.cleanup(); }
});

// idea-344 supersedes the old "treated as gone": an alive pid with an unreadable cmdline whose /health stays non-200 is not
// skipped (the server tree-kill would take it down hard). It gets the token /shutdown; with none available the run aborts
// before anything is stopped, and the pid is never killed.
test("idea-344: alive pid, unreadable cmdline, /health non-200, no /shutdown -> loud abort, nothing stopped, never killed", async () => {
  const w = await world({ running: [0], runnerInfo: unreadable, oldRunnerHealthDown: true, supportsShutdown: false });
  try {
    const oldPid = w.runner().pid;
    const r = await w.run({ runnerBootMs: 300 });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /alive, command line unreadable, \/health did not confirm it \(status 503, status 503, status 503\).*token \/shutdown not accepted \(status 404\).*Nothing was stopped/.test(e)), JSON.stringify(r.errors));
    assert.equal(r.steps.some((s) => s.step === "runner not running"), false, "not treated as gone");
    assert.equal(w.shutdownAuth.length, 1, "one token-checked /shutdown attempt");
    assert.deepEqual(w.hardKills, [], "the unconfirmed pid (and the server) are never killed");
    assert.ok(w.alive.has(oldPid), "runner left running");
    assert.deepEqual(w.spawned, [], "server not restarted");
  } finally { await w.cleanup(); }
});

// A lag-tolerant /health wrapper: the old runner's /health times out `misses` times (or always), like a runner whose event
// loop is lagging; every timeoutMs it was given is recorded.
const laggyHealth = (w, misses) => {
  const oldPort = JSON.parse(readFileSync(path.join(w.home, "runner.json"), "utf8")).port;
  const seen = { timeouts: [], missed: 0 };
  seen.httpCall = async (url, o) => {
    if (url === `http://127.0.0.1:${oldPort}/health`) {
      seen.timeouts.push(o?.timeoutMs);
      if (seen.missed < misses) { seen.missed += 1; throw new Error("timeout"); }
    }
    return httpCall(url, o);
  };
  return seen;
};

test("idea-344: alive pid + unreadable cmdline + slow /health -> retried with growing timeouts, confirmed, graceful path", async () => {
  const w = await world({ running: [0], runnerInfo: unreadable });
  try {
    const lag = laggyHealth(w, 2);
    const r = await w.run({}, [], { httpCall: lag.httpCall });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    const names = r.steps.map((s) => s.step);
    assert.ok(names.includes("runner idle"), "the idle wait ran against the confirmed runner");
    assert.ok(names.includes("snapshot before stop"));
    assert.ok(names.includes("runner stopped gracefully"), names.join(" | "));
    assert.deepEqual(lag.timeouts.slice(0, 3), [3000, 5000, 5000], "lag-tolerant timeouts");
    assert.equal(w.shutdownAuth.length, 1);
    assert.deepEqual(w.hardKills, []);
  } finally { await w.cleanup(); }
});

test("idea-344: alive pid + unreadable cmdline + /health never answers -> token /shutdown, waits for exit, never killed", async () => {
  const w = await world({ running: [0], runnerInfo: unreadable });
  try {
    const oldPid = w.runner().pid;
    const lag = laggyHealth(w, Infinity);
    const r = await w.run({}, [], { httpCall: lag.httpCall });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    const stop = r.steps.find((s) => s.step === "runner stopped gracefully");
    assert.equal(stop?.pid, oldPid);
    assert.match(stop?.via ?? "", /identity unconfirmed/);
    assert.equal(w.shutdownAuth.length, 1, "graceful /shutdown with the token");
    assert.deepEqual(w.hardKills, [], "no hard kill");
    assert.equal(r.newHash, "new-hash");
  } finally { await w.cleanup(); }
});

test("idea-344: runner.json pid is dead -> gone: no /health probe, no /shutdown, no kill, restart completes", async () => {
  const w = await world({ running: [0], runnerInfo: unreadable });
  try {
    const old = w.runner();
    w.alive.delete(old.pid); await close(old.srv);
    const lag = laggyHealth(w, 0);
    const r = await w.run({ runnerBootMs: 300 }, [], { httpCall: lag.httpCall });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.ok(r.steps.some((s) => s.step === "runner not running"));
    assert.deepEqual(lag.timeouts, [], "a dead pid needs no /health probe");
    assert.equal(w.shutdownAuth.length, 0);
    assert.deepEqual(w.hardKills, []);
  } finally { await w.cleanup(); }
});

test("idea-344: pid dies while /health is retried -> gone, restart completes", async () => {
  const w = await world({ running: [0], runnerInfo: unreadable });
  try {
    const old = w.runner();
    const lag = laggyHealth(w, Infinity);
    const httpCallDying = async (url, o) => { try { return await lag.httpCall(url, o); } catch (e) { if (lag.missed >= 2 && w.alive.has(old.pid)) { w.alive.delete(old.pid); await close(old.srv); } throw e; } };
    const r = await w.run({ runnerBootMs: 300 }, [], { httpCall: httpCallDying });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.ok(r.steps.some((s) => s.step === "runner not running"), r.steps.map((s) => s.step).join(" | "));
    assert.equal(w.shutdownAuth.length, 0);
    assert.deepEqual(w.hardKills, []);
  } finally { await w.cleanup(); }
});

test("idea-344: recycled pid with an unreadable cmdline (runner port closed: refused) -> left alone, not killed, restart completes", async () => {
  const w = await world({ running: [0], runnerInfo: unreadable });
  try {
    const old = w.runner();
    await close(old.srv); // the runner died; its pid now belongs to a protected process (alive, cmdline hidden)
    const r = await w.run({ runnerBootMs: 300 });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    const skip = r.steps.find((s) => s.step === "runner not running");
    assert.match(skip?.note ?? "", /\(refused, refused, refused\); nothing listens on runner port \d+, so it is not serving as the runner; left alone \(not killed\)/);
    assert.equal(w.shutdownAuth.length, 0);
    assert.equal(w.hardKills.includes(old.pid), false);
  } finally { await w.cleanup(); }
});

test("idea-328: a readable cmdline that is not the runner is recycled even when /health answers (positive mismatch wins)", async () => {
  const w = await world({ running: [0], runnerInfo: (pid) => ({ pid, ppid: 1, cmd: "notepad.exe" }) });
  try {
    const oldPid = w.runner().pid;
    const r = await w.run({ runnerBootMs: 300 });
    const skip = r.steps.find((s) => s.step === "runner not running");
    assert.match(skip?.note ?? "", /which is not a runner \(recycled\); left alone/);
    assert.equal(w.shutdownAuth.length, 0);
    assert.equal(w.hardKills.includes(oldPid), false);
  } finally { await w.cleanup(); }
});

test("idea-328: unreadable cmdline + /health naming another pid is not confirmation: the force path refuses to kill", async () => {
  const w = await world({ supportsShutdown: false });
  try {
    const oldPid = w.runner().pid;
    let calls = 0;
    // readable at detect (so the run reaches the force path), unreadable right before the kill, /health names another pid
    const r = await w.run({}, [], {
      procInfo: (pid) => {
        if (!w.alive.has(pid)) return null;
        if (pid !== oldPid) return w.deps.procInfo(pid);
        calls += 1;
        return calls <= 3 ? { pid, ppid: 1, cmd: "node runner/server.mjs" } : unreadable(pid);
      },
      httpCall: async (url, o) => {
        const res = await httpCall(url, o);
        return calls > 3 && /\/health$/.test(url) && res.status === 200 ? { ...res, body: { ...res.body, pid: 999999 } } : res;
      },
    });
    assert.equal(r.ok, false);
    assert.equal(w.hardKills.includes(oldPid), false, "an unconfirmed pid is never killed");
    assert.ok(r.errors.some((e) => /could not be confirmed as the runner/.test(e)), JSON.stringify(r.errors));
  } finally { await w.cleanup(); }
});

// idea-220: RR1 self-restarted the runner ("runner code changed") while vs restart was about to stop it: /shutdown hit the gone
// runner and the stop refused ("no longer the runner"), so the server was never restarted. The new runner is adopted instead.
test("idea-220: a runner the supervisor swapped in right before the stop is adopted and stopped; the restart completes", async () => {
  const w = await world({ running: [0] });
  try {
    const oldPid = w.runner().pid;
    let swapped = false;
    const r = await w.run({}, [], {
      httpCall: async (url, o) => {
        if (!swapped && o?.method === "POST" && /\/shutdown$/.test(url)) {
          swapped = true;
          const old = w.runner(); w.alive.delete(old.pid); rmSync(path.join(w.home, "runner.json"), { force: true }); await close(old.srv);
          await w.startRunner("rr1-hash");
        }
        return httpCall(url, o);
      },
    });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    const adopt = r.steps.find((s) => s.step === "runner replaced during restart, adopting");
    assert.ok(adopt, r.steps.map((s) => s.step).join(" | "));
    assert.equal(adopt.oldPid, oldPid);
    assert.notEqual(adopt.pid, oldPid);
    assert.ok(r.steps.some((s) => s.step === "runner stopped gracefully" && s.pid === adopt.pid), "the adopted runner got the graceful stop");
    assert.deepEqual(w.hardKills, []);
    assert.deepEqual(w.spawned, ["server"], "the server was restarted");
    assert.equal(r.newHash, "new-hash");
  } finally { await w.cleanup(); }
});

test("idea-220: the old runner exited on its own before the stop (nothing new published): counted as stopped, restart continues", async () => {
  const w = await world({ running: [0], supportsShutdown: false });
  try {
    let gone = false;
    const r = await w.run({}, [], {
      httpCall: async (url, o) => {
        if (!gone && o?.method === "POST" && /\/shutdown$/.test(url)) { gone = true; const old = w.runner(); w.alive.delete(old.pid); await close(old.srv); }
        return httpCall(url, o);
      },
    });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.ok(r.steps.some((s) => s.step === "runner exited before stop"));
    assert.deepEqual(w.hardKills, []);
  } finally { await w.cleanup(); }
});

// idea-375 (restart 01:22Z 11-20): 'runner idle' at 01:22:33.819, the old server's RR1 supervisor hard-killed the idle runner
// at 01:22:33.821 (no shutdown fold-index save) and started a replacement; the re-detect found no runner.json and logged a bare
// 'runner not running', and the replacement was then tree-killed with the server. Model: the idle /health poll answers, then the
// runner is killed + runner.json removed; the replacement publishes only on a later sleep (after the re-detect).
async function rr1KillAfterIdle(w, { replace, keepAlive = false, clock = null, bootMs = 0 }) {
  const oldPid = w.runner().pid;
  let killed = false; let pendingReplace = false;
  const boot = { pid: null, lockAt: null, published: false };
  const depsOver = {
    httpCall: async (url, o) => {
      const res = await httpCall(url, o);
      if (!killed && (o?.method ?? "GET") === "GET" && /\/health$/.test(url) && res.body?.pid === oldPid && res.body?.running === 0 && w.runner().pid === oldPid) {
        killed = true;
        rmSync(path.join(w.home, "runner.json"), { force: true }); // restartRunnerNow removes the discovery file
        if (!keepAlive) { const old = w.runner(); old.dead = true; w.alive.delete(old.pid); await close(old.srv); } // the supervisor's killTree: no /shutdown
        pendingReplace = replace;
      }
      return res;
    },
    sleep: async (ms) => {
      if (clock) await clock.sleep(ms); else await w.deps.sleep(ms);
      if (pendingReplace && bootMs > 0 && boot.lockAt == null) { // R2 M: the replacement takes runner.lock now and folds for bootMs before publishing
        boot.pid = w.pidSeq + 1; boot.lockAt = clock.t; w.alive.add(boot.pid);
        writeFileSync(path.join(w.home, "runner.lock"), JSON.stringify({ pid: boot.pid, startedAt: boot.lockAt }));
        return;
      }
      if (pendingReplace && (bootMs === 0 || clock.t >= boot.lockAt + bootMs)) {
        pendingReplace = false; boot.published = true;
        const st = await w.startRunner("rr1-hash");
        if (bootMs > 0) { assert.equal(st.pid, boot.pid); writeFileSync(path.join(w.home, "runner.json"), JSON.stringify({ ...JSON.parse(readFileSync(path.join(w.home, "runner.json"), "utf8")), lockStartedAt: boot.lockAt })); }
      }
    },
  };
  return { oldPid, depsOver, boot };
}

test("idea-375: RR1 hard-kills the runner right after the idle poll; its replacement is awaited, adopted and stopped gracefully, the exit is logged with its reason", async () => {
  const w = await world({ running: [1, 0] });
  try {
    const { oldPid, depsOver } = await rr1KillAfterIdle(w, { replace: true });
    const r = await w.run({ replacementWaitMs: 2000 }, [], depsOver);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    const names = r.steps.map((s) => s.step);
    assert.ok(names.indexOf("runner idle") >= 0 && names.indexOf("runner idle") < names.indexOf("runner exited before stop"), names.join(" | "));
    const ex = r.steps.find((s) => s.step === "runner exited before stop");
    assert.equal(ex.pid, oldPid);
    assert.match(ex.reason, /before vs restart sent \/shutdown/);
    assert.match(ex.reason, /no shutdown fold-index save/);
    assert.ok(ex.replacement && ex.replacement !== oldPid, JSON.stringify(ex));
    const adopt = r.steps.find((s) => s.step === "runner replaced during restart, adopting");
    assert.equal(adopt.pid, ex.replacement);
    assert.ok(r.steps.some((s) => s.step === "runner stopped gracefully" && s.pid === ex.replacement), `the replacement got the graceful stop: ${names.join(" | ")}`);
    assert.ok(!names.includes("runner not running"), "never a bare 'runner not running' for a runner we waited on");
    assert.deepEqual(w.hardKills, [], "the replacement is not hard-killed");
    assert.equal(r.newHash, "new-hash");
  } finally { await w.cleanup(); }
});

test("idea-375: RR1 kill with no replacement: bounded wait, then 'runner not running' carries the truthful note; restart completes, nothing killed", async () => {
  const w = await world({ running: [1, 0] });
  try {
    const { oldPid, depsOver } = await rr1KillAfterIdle(w, { replace: false });
    let t = 0; // fake clock: each sleep advances it, so the 300 ms replacement wait ends after a few polls
    const sleep = depsOver.sleep;
    depsOver.now = () => t;
    depsOver.sleep = async (ms) => { t += ms; return sleep(ms); };
    const r = await w.run({ replacementWaitMs: 300 }, [], depsOver);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    const ex = r.steps.find((s) => s.step === "runner exited before stop");
    assert.ok(ex, r.steps.map((s) => s.step).join(" | "));
    assert.equal(ex.pid, oldPid);
    assert.equal(ex.replacement, null);
    const nr = r.steps.find((s) => s.step === "runner not running");
    assert.match(nr?.note ?? "", new RegExp(`pid ${oldPid}\\) exited on its own; no replacement published within 0.3s`));
    assert.ok(!r.steps.some((s) => s.step === "snapshot before stop"));
    assert.deepEqual(w.hardKills, []);
    assert.deepEqual(w.spawned, ["server"]);
  } finally { await w.cleanup(); }
});

test("idea-375: a /health poll that fails during the idle wait is logged as unreachable, never as 'runner idle'", async () => {
  const w = await world({ running: [1, 0] });
  try {
    let fails = 1;
    const r = await w.run({}, [], {
      httpCall: async (url, o) => {
        if (fails && (o?.method ?? "GET") === "GET" && /\/health$/.test(url) && w.startedWait) { fails--; throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }); }
        return httpCall(url, o);
      },
      sleep: async (ms) => { w.startedWait = true; return w.deps.sleep(ms); },
    });
    const names = r.steps.map((s) => s.step);
    assert.ok(names.includes("runner unreachable during idle wait"), names.join(" | "));
    assert.ok(!names.includes("runner idle"), names.join(" | "));
    assert.equal(r.ok, true, JSON.stringify(r.errors));
  } finally { await w.cleanup(); }
});

test("idea-375 R2 M: a replacement still folding (holds runner.lock, unpublished) past the publish window is waited on, adopted and stopped gracefully, never left to the tree-kill", async () => {
  const w = await world({ running: [1, 0] });
  try {
    const clock = fakeClock();
    const { oldPid, depsOver, boot } = await rr1KillAfterIdle(w, { replace: true, clock, bootMs: 60_000 }); // 60 s fold >> the 10 s window
    const r = await w.run({}, [], { ...depsOver, now: clock.now });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    const names = r.steps.map((s) => s.step);
    const bootStep = r.steps.find((s) => s.step === "replacement runner booting, waiting for it to publish");
    assert.equal(bootStep?.pid, boot.pid, names.join(" | "));
    assert.ok(boot.published, "the wait outlasted REPLACEMENT_WAIT_MS until the holder published");
    const ex = r.steps.find((s) => s.step === "runner exited before stop");
    assert.equal(ex.pid, oldPid);
    assert.equal(ex.replacement, boot.pid);
    assert.ok(r.steps.some((s) => s.step === "runner stopped gracefully" && s.pid === boot.pid), names.join(" | "));
    assert.ok(!w.hardKills.includes(boot.pid));
    assert.equal(r.newHash, "new-hash");
  } finally { await w.cleanup(); }
});

test("idea-375 R2 M: runner.json removed but the waited runner never exited: not reported as gone; stopped by token /shutdown on its port", async () => {
  const w = await world({ running: [1, 0] });
  try {
    const clock = fakeClock();
    const { oldPid, depsOver } = await rr1KillAfterIdle(w, { replace: false, keepAlive: true, clock });
    const r = await w.run({ replacementWaitMs: 1000 }, [], { ...depsOver, now: clock.now });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    const names = r.steps.map((s) => s.step);
    assert.ok(names.includes("waited runner unpublished but still alive, stopping it"), names.join(" | "));
    assert.ok(!names.includes("runner exited before stop"), names.join(" | "));
    assert.ok(r.steps.some((s) => s.step === "runner stopped gracefully" && s.pid === oldPid), names.join(" | "));
    assert.deepEqual(w.hardKills, []);
  } finally { await w.cleanup(); }
});

test("idea-375 R2 L: an adopted replacement gets the drain (drainOn moves), so a preflight abort clears it on the replacement, not on the dead runner", async () => {
  const w = await world({ running: [1, 0], serveCmd: false });
  try {
    const { oldPid, depsOver } = await rr1KillAfterIdle(w, { replace: true });
    const r = await w.run({ replacementWaitMs: 2000 }, [], depsOver);
    assert.equal(r.ok, false, "the preflight refuses the non-serve.mjs server");
    const newPid = w.runner().pid;
    assert.notEqual(newPid, oldPid);
    assert.ok(r.steps.some((s) => s.step === "drain moved to adopted runner" && s.pid === newPid), r.steps.map((s) => s.step).join(" | "));
    assert.deepEqual(w.drainCalls.map((c) => `${c.method} ${c.pid === oldPid ? "old" : c.pid === newPid ? "new" : c.pid}`), ["POST old", "POST new", "DELETE new"]);
    assert.equal(w.runner().drain, null, "the replacement is not left draining until the TTL");
    assert.ok(r.steps.some((s) => s.step === "drain cleared"));
  } finally { await w.cleanup(); }
});

test("idea-375 R2 L: stopRunner's idea-220 adoption also moves the drain to the adopted runner", async () => {
  const w = await world({ running: [0] });
  try {
    const oldPid = w.runner().pid;
    let swapped = false;
    const r = await w.run({}, [], {
      httpCall: async (url, o) => {
        if (!swapped && o?.method === "POST" && /\/shutdown$/.test(url)) {
          swapped = true;
          const old = w.runner(); w.alive.delete(old.pid); rmSync(path.join(w.home, "runner.json"), { force: true }); await close(old.srv);
          await w.startRunner("rr1-hash");
        }
        return httpCall(url, o);
      },
    });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    const adopt = r.steps.find((s) => s.step === "runner replaced during restart, adopting");
    assert.equal(adopt.oldPid, oldPid);
    assert.ok(r.steps.some((s) => s.step === "drain moved to adopted runner" && s.pid === adopt.pid));
    assert.ok(w.drainCalls.some((c) => c.method === "POST" && c.pid === adopt.pid));
  } finally { await w.cleanup(); }
});

// idea-148: Get-CimInstance came back empty / timed out under load and that was read as "not the runner". procInfo now retries
// an empty answer and reports `unknown` instead of an empty command line that looks like a mismatch.
test("procInfo: retries an empty or failed query, reports unknown (not a mismatch) after the attempts, null once the pid is gone", () => {
  const alive = () => true;
  const seq = (outs) => {
    const calls = [];
    return { calls, run: (cmd, args, o) => { calls.push(o.timeout); const x = outs.shift(); if (x instanceof Error) throw x; return { stdout: x ?? "" }; } };
  };
  let s = seq(["", "", "4321|\"C:\\node.exe\" runner\\server.mjs --home x"]);
  assert.deepEqual(procInfo(77, { run: s.run, alive, win: true }), { pid: 77, ppid: 4321, cmd: "\"C:\\node.exe\" runner\\server.mjs --home x" });
  assert.equal(s.calls.length, 3, "two empty answers retried");
  s = seq([new Error("ETIMEDOUT"), "", ""]);
  assert.deepEqual(procInfo(77, { run: s.run, alive, win: true }), { pid: 77, ppid: null, cmd: "", unknown: true });
  assert.equal(s.calls.length, 3);
  s = seq(["4321|"]); // the process answered but its command line is hidden: unknown, no pointless retry
  assert.deepEqual(procInfo(77, { run: s.run, alive, win: true }), { pid: 77, ppid: 4321, cmd: "", unknown: true });
  assert.equal(s.calls.length, 1);
  let n = 0; s = seq(["", ""]); // exits while we ask
  assert.equal(procInfo(77, { run: s.run, alive: () => (n++ === 0), win: true }), null);
  s = seq(["  1 node runner/server.mjs"]);
  assert.deepEqual(procInfo(77, { run: s.run, alive, win: false }), { pid: 77, ppid: 1, cmd: "node runner/server.mjs" });
  assert.equal(procInfo(77, { run: s.run, alive: () => false, win: false }), null);
});

// idea-88 (c): an idle agent whose park is held by background work (a suite it left running) never counts as running, so the
// old wait proceeded at once and the runner stop killed the suite. It must be waited for, and past the timeout the restart
// defers (nothing stopped) unless --kill-background.
test("held background work outlasting the wait defers the restart: nothing stopped, marker + lock cleared, holders named", async () => {
  const w = await world({ running: [0], held: [["rn-suite"]] });
  try {
    const r = await w.run({ waitTimeoutSec: 0.05 });
    assert.equal(r.ok, false);
    assert.deepEqual(r.deferred, { held: 1, heldAgents: ["rn-suite"], heldWork: {}, running: 0, leads: [], unresolved: [{ agentId: "rn-suite", reason: "not in the runner's agent list" }],
      owners: { "rn-suite": { agentId: "rn-suite", title: null, team: null, lane: null, role: null, state: "missing" } }, gone: [],
      blocking: ["rn-suite NO OWNER (not in the runner's agent list): no shell listed yet (held until its first probe)"] });
    assert.ok(r.errors.some((e) => /deferred: 1 agent\(s\) still hold background work .*Blocking: rn-suite NO OWNER .*No lead resolved for: rn-suite/.test(e)), JSON.stringify(r.errors));
    assert.ok(!r.errors.some((e) => /rerun later|pass --kill-background/.test(e)), "the deferral never suggests a timer retry or --kill-background");
    assert.equal(w.shutdownAuth.length, 0, "runner never told to stop");
    assert.deepEqual(w.hardKills, [], "nothing killed");
    assert.deepEqual(w.spawned, [], "nothing started");
    assert.equal(w.calls.some((c) => c.startsWith("term")), false, "server left alone");
    assert.equal(existsSync(path.join(w.configDir, "server.restarting")), false, "marker cleared");
    assert.equal(existsSync(path.join(w.outDir, "restart-runtime.lock")), false, "lock released");
    assert.ok(r.resultFile && existsSync(r.resultFile), "result file says why");
  } finally { await w.cleanup(); }
});

// idea-604 (rr-20261123012408-ac64): the deadline's last /health caught an agent listed held only until its first after-turn
// probe (heldWork []): the restart deferred on nothing. It settles and repolls first, reading the held list the restart
// request's way (restart-coord heldShells); only a consistent list that holds nothing lets it go on.
const unprobed = (ids) => ({ ids, work: Object.fromEntries(ids.map((id) => [id, []])) });
const SUITE_SHELL = [{ pid: 4242, name: "bash", cmd: "npm test" }];
const settled = (r) => r.steps.find((s) => s.step === "unprobed holders settled");

test("idea-604 (a): unprobed-only holders that settle empty do not defer the restart", async () => {
  const w = await world({ running: [0], held: [unprobed(["rn-riff"]), unprobed(["rn-riff"]), unprobed(["rn-riff"]), unprobed(["rn-riff"]), []] });
  try {
    const r = await w.run({ waitTimeoutSec: 0 });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.deferred, undefined);
    assert.ok(r.steps.some((s) => s.step === "settling unprobed holders"), JSON.stringify(r.steps.map((s) => s.step)));
    assert.equal(settled(r).outcome, "clean");
    assert.ok(r.steps.some((s) => s.step === "runner idle"));
    assert.equal(w.shutdownAuth.length, 1, "runner stopped once the holders settled clean");
  } finally { await w.cleanup(); }
});

test("idea-604 (b): unprobed holders whose probe finds work still defer, naming the shells", async () => {
  const w = await world({ running: [0], held: [unprobed(["rn-riff"]), unprobed(["rn-riff"]), unprobed(["rn-riff"]), unprobed(["rn-riff"]), { ids: ["rn-riff"], work: { "rn-riff": SUITE_SHELL } }] });
  try {
    const r = await w.run({ waitTimeoutSec: 0 });
    assert.equal(r.ok, false);
    assert.equal(settled(r).outcome, "shells");
    assert.deepEqual(r.deferred.heldAgents, ["rn-riff"]);
    assert.deepEqual(r.deferred.heldWork, { "rn-riff": SUITE_SHELL }, "the deferral names the shell the probe found");
    assert.equal(w.shutdownAuth.length, 0, "runner never told to stop");
  } finally { await w.cleanup(); }
  // Still unprobed after the whole settle (the runner never probed it): unknown is held, so it defers.
  const w2 = await world({ running: [0], held: [unprobed(["rn-riff"])] });
  try {
    const r = await w2.run({ waitTimeoutSec: 0 });
    assert.equal(r.ok, false);
    assert.equal(settled(r).outcome, "timeout");
    assert.deepEqual(r.deferred.heldAgents, ["rn-riff"]);
    assert.equal(w2.shutdownAuth.length, 0);
  } finally { await w2.cleanup(); }
  // A mixed list (one real shell, one unprobed) is held work: no settle at all, deferred at once.
  const w3 = await world({ running: [0], held: [{ ids: ["rn-suite", "rn-riff"], work: { "rn-suite": SUITE_SHELL, "rn-riff": [] } }] });
  try {
    const r = await w3.run({ waitTimeoutSec: 0 });
    assert.equal(r.ok, false);
    assert.equal(r.steps.some((s) => s.step === "settling unprobed holders"), false);
    assert.deepEqual(r.deferred.heldAgents, ["rn-suite", "rn-riff"]);
  } finally { await w3.cleanup(); }
});

test("idea-604 (c): a stale or missing held list never settles into a restart", async () => {
  // No heldWork map (a runner too old to report it): shells unknown, never read as unprobed: no settle, deferred.
  const w = await world({ running: [0], held: [["rn-riff"]] });
  try {
    const r = await w.run({ waitTimeoutSec: 0 });
    assert.equal(r.ok, false);
    assert.equal(r.steps.some((s) => s.step === "settling unprobed holders"), false);
    assert.deepEqual(r.deferred.heldAgents, ["rn-riff"]);
  } finally { await w.cleanup(); }
  // A settle poll that fails, or a 200 with no held list at all (a swapped or older runner): the last consistent held list
  // stands and the restart defers (an empty body must not read as held 0).
  for (const bad of [{ fail: true }, { bare: true }]) {
    const wb = await world({ running: [0], held: [unprobed(["rn-riff"]), unprobed(["rn-riff"]), unprobed(["rn-riff"]), unprobed(["rn-riff"]), bad] });
    try {
      const r = await wb.run({ waitTimeoutSec: 0 });
      assert.equal(r.ok, false, JSON.stringify(bad));
      assert.equal(settled(r).outcome, "unknown", JSON.stringify(bad));
      assert.deepEqual(r.deferred.heldAgents, ["rn-riff"], JSON.stringify(bad));
      assert.equal(wb.shutdownAuth.length, 0, `${JSON.stringify(bad)}: runner never told to stop`);
    } finally { await wb.cleanup(); }
  }
  // The reading itself: a count the ids do not match, no held list, no heldWork map, no coord helper: unknown (null).
  const coord = await import("../server/restart-coord.mjs");
  assert.equal(healthHeldTruth({ held: 2, heldAgents: ["rn-riff"], heldWork: { "rn-riff": [] } }, coord), null);
  assert.equal(healthHeldTruth({ running: 0 }, coord), null);
  assert.equal(healthHeldTruth({ held: 1, heldAgents: ["rn-riff"] }, coord), null);
  assert.equal(healthHeldTruth({ held: 1, heldAgents: ["rn-riff"], heldWork: { "rn-riff": [] } }, {}), null);
  assert.deepEqual(healthHeldTruth({ held: 0, heldAgents: [] }, coord), { clean: true });
  assert.deepEqual(healthHeldTruth({ held: 1, heldAgents: ["rn-riff"], heldWork: { "rn-riff": [] } }, coord), { shells: [], unprobed: ["rn-riff"], unprobedOnly: true });
});

test("held background work that finishes during the wait: the restart proceeds normally; --kill-background proceeds and records it", async () => {
  const w = await world({ running: [0], held: [["rn-suite"], ["rn-suite"], []] });
  try {
    const r = await w.run({});
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.deferred, undefined);
    assert.ok(r.steps.some((s) => s.step === "runner idle"));
    assert.equal(w.shutdownAuth.length, 1);
  } finally { await w.cleanup(); }
  const w2 = await world({ running: [0], held: [["rn-suite"]] });
  try {
    const r = await w2.run({ waitTimeoutSec: 0.05, killBackground: true });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(r.killedBackground, ["rn-suite"]);
    assert.equal(w2.shutdownAuth.length, 1);
  } finally { await w2.cleanup(); }
});

// idea-109: a 202 from /resume was the only check, so an agent stuck in `starting` stayed "initializing" for 40+ min.
test("resumed agent stuck in starting: retried once, then stopped and recorded as failed (ok=false), never left silently wedged", async () => {
  const w = await world({ running: [0], agentStatus: () => "starting" });
  try {
    const r = await w.run({ resumeVerifySec: 0.05 });
    assert.equal(r.ok, false);
    assert.deepEqual(r.resumeFailed, [{ id: "rn-busy", action: "failed" }]);
    assert.deepEqual(w.calls.filter((c) => /^(resume|unwedge)/.test(c)), ["resume rn-busy", "unwedge rn-busy retry", "unwedge rn-busy fail"]);
    assert.match(w.unwedgeBodies[1].reason, /still starting 0.05s after a restart resume and one retry/);
    assert.ok(r.errors.some((e) => /resume verify: 1 agent\(s\) never left 'starting': rn-busy/.test(e)), JSON.stringify(r.errors));
    assert.ok(r.steps.some((s) => s.step === "resume stuck in starting, retried once"));
    assert.equal(existsSync(path.join(w.configDir, "server.restarting")), false, "marker still cleared");
  } finally { await w.cleanup(); }
});

test("resumed agent that starts after the retry: ok, no failure; one that starts at once: no unwedge at all", async () => {
  let wref;
  const w = await world({ running: [0], agentStatus: (id) => (wref.calls.includes(`unwedge ${id} retry`) ? "idle" : "starting") });
  wref = w;
  try {
    const r = await w.run({ resumeVerifySec: 0.05 });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(r.resumeFailed, []);
    assert.deepEqual(w.calls.filter((c) => c.startsWith("unwedge")), ["unwedge rn-busy retry"]);
    assert.ok(r.steps.some((s) => s.step === "resumed agents started after retry"));
  } finally { await w.cleanup(); }
  const w2 = await world({ running: [0], agentStatus: () => "idle" });
  try {
    const r = await w2.run({ resumeVerifySec: 0.05 });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(w2.calls.some((c) => c.startsWith("unwedge")), false);
    assert.ok(r.steps.some((s) => s.step === "resumed agents started"));
  } finally { await w2.cleanup(); }
});

test("parseArgs: --kill-background and --resume-verify", () => {
  const d = parseArgs([]);
  assert.deepEqual([d.killBackground, d.resumeVerifySec], [false, 90]);
  const o = parseArgs(["--kill-background", "--resume-verify", "15"]);
  assert.deepEqual([o.killBackground, o.resumeVerifySec], [true, 15]);
  assert.throws(() => parseArgs(["--resume-verify", "-1"]));
});

test("X1b R1 M1/L1: a leftover VS_AGENT_TOKEN is never owner proof; owner verbs refuse it; both launch paths strip every VS_* identity key", async () => {
  const { assertRestartCaller, assertOwnerShell, AGENT_ENV_KEYS: CLI_KEYS, stripAgentEnv: cliStrip } = await import("../cli/vs.mjs");
  const { AGENT_ENV_KEYS } = await import("../scripts/restart-runtime.mjs");
  const teams = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }] }];
  const ownerHome = mkdtempSync(path.join(os.tmpdir(), "vs-owner-"));
  writeFileSync(path.join(ownerHome, "local-token"), "a".repeat(64) + "\n");
  try {
    await assert.doesNotReject(assertRestartCaller(null, teams, { VIBESQUAD_HOME: ownerHome }));
    await assert.rejects(assertRestartCaller(null, teams, { VIBESQUAD_HOME: ownerHome, VS_AGENT_TOKEN: "leftover" }), /no owner proof/, "a token with the id cleared is not the owner");
    await assert.rejects(assertRestartCaller(null, teams, { VIBESQUAD_HOME: ownerHome, VS_AGENT_ID: "", PASEO_AGENT_ID: "", VS_AGENT_TOKEN: "leftover" }), /no owner proof/);
    assert.throws(() => assertOwnerShell("vs pair", { VS_AGENT_TOKEN: "leftover" }), /owner verb/);
    assert.throws(() => assertOwnerShell("vs pair", { PASEO_AGENT_ID: "", VS_AGENT_ID: "rn-x" }), /owner verb/, "an empty PASEO_AGENT_ID does not mask VS_AGENT_ID");
    assert.doesNotThrow(() => assertOwnerShell("vs pair", { VIBESQUAD_HOME: ownerHome }));
  } finally {
    rmSync(ownerHome, { recursive: true, force: true });
  }
  const all = ["VS_AGENT_ID", "PASEO_AGENT_ID", "VS_AGENT_TOKEN", "VS_ROLE", "VS_LANE", "VS_TEAM", "VS_ORD", "VS_PROFILE"];
  for (const k of all) {
    assert.ok(AGENT_ENV_KEYS.includes(k), `restart-runtime strips ${k}`);
    assert.ok(CLI_KEYS.includes(k), `cli strips ${k}`);
  }
  const full = Object.fromEntries(all.map((k) => [k, "x"]));
  assert.deepEqual(Object.keys(cliStrip({ ...full, KEEP: "1" })), ["KEEP"]);
  const w = await world({ serverBootsRunner: false, envExtra: { ...full, VS_AGENT_TOKEN: "s3cret-agent-token" } });
  try {
    const r = await w.run({});
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(w.spawnEnvs.length, 2);
    for (const e of w.spawnEnvs) for (const k of all) assert.equal(k in e, false, `${k} must not reach the child`);
  } finally {
    await w.cleanup();
  }
});

// idea-178: a runtime relaunched from an agent tool shell must get a repaired shell env (registry PATH, no empty HOME).
test("repairShellEnv (win32): registry PATH first, inherited extras kept, dedupe, expansion, one Path key, empty HOME/SHELL dropped", async () => {
  const { repairShellEnv, stripAgentEnv } = await import("../scripts/restart-runtime.mjs");
  const BS = String.fromCharCode(92);
  const reg = { HKLM: { type: "REG_EXPAND_SZ", value: String.raw`%SystemRoot%\system32;C:\Program Files\Git\usr\bin;C:\Tools` + BS }, HKCU: { type: "REG_SZ", value: String.raw`C:\Users\u\bin` } };
  const regQuery = (key) => reg[key.startsWith("HKLM") ? "HKLM" : "HKCU"];
  const env = { PATH: String.raw`c:\tools;C:\Program Files\Git\cmd;C:\Users\u\bin` + BS, SystemRoot: String.raw`C:\Windows`, Path: "ignored", HOME: "", SHELL: "", FOO: "" };
  const out = repairShellEnv(env, { regQuery, platform: "win32" });
  assert.deepEqual(out.Path.split(";"), [String.raw`C:\Windows\system32`, String.raw`C:\Program Files\Git\usr\bin`, String.raw`C:\Tools` + BS, String.raw`C:\Users\u\bin`, String.raw`C:\Program Files\Git\cmd`]);
  assert.deepEqual(Object.keys(out).filter((k) => k.toLowerCase() === "path"), ["Path"]);
  assert.ok(!("HOME" in out) && !("SHELL" in out)); assert.equal(out.FOO, "");
  assert.equal(env.HOME, "", "input not mutated");
  const lines = [];
  const bad = repairShellEnv({ PATH: "C:/a", HOME: "" }, { regQuery: () => { throw new Error("boom"); }, platform: "win32", log: (l) => lines.push(l) });
  assert.equal(bad.PATH, "C:/a"); assert.ok(!("HOME" in bad)); assert.equal(lines.length, 1);
  const posix = { PATH: "/bin", HOME: "" };
  assert.equal(repairShellEnv(posix, { platform: "linux", regQuery, posixOpts: { home: "/nohome", exists: () => false, shellExec: () => "", npmExec: () => { throw new Error("x"); } } }), posix);
  assert.deepEqual(stripAgentEnv({ VS_AGENT_ID: "x", VS_AGENT_TOKEN: "t", KEEP: "1" }), { KEEP: "1" });
});

test("repairShellEnv git bin: ahead of System32; root from registry or git.exe path; none = no change; HKCU missing keeps HKLM; failure path one Path key", async () => {
  const { repairShellEnv } = await import("../scripts/restart-runtime.mjs");
  const root = String.raw`C:\Program Files\Git`;
  const sys = String.raw`C:\Windows\system32`;
  const tools = String.raw`C:\Tools`;
  const x = String.raw`C:\x`;
  const files = new Set([String.raw`C:\Program Files\Git\bin\bash.exe`.toLowerCase(), String.raw`C:\Program Files\Git\cmd\git.exe`.toLowerCase()]);
  const exists = (p) => files.has(String(p).toLowerCase());
  // one registry fake: Path values by hive, InstallPath by key (missing = throws, like reg.exe exit 1)
  const mkReg = ({ hklm = null, hkcu = null, install = {} } = {}) => (key, name = "Path") => {
    const hit = name === "InstallPath" ? install[key] : (key.startsWith("HKLM") ? hklm : hkcu);
    if (!hit) throw new Error(`no ${name} in ${key}`);
    return { type: "REG_SZ", value: hit };
  };
  const hklm = [sys, `${root}\\cmd`, tools].join(";");
  const base = { platform: "win32", exists, which: () => "" };
  const env = { PATH: x, HOME: "" };
  let out = repairShellEnv(env, { ...base, regQuery: mkReg({ hklm, install: { "HKLM\\SOFTWARE\\GitForWindows": root } }) });
  assert.deepEqual(out.Path.split(";"), [`${root}\\bin`, `${root}\\usr\\bin`, sys, `${root}\\cmd`, tools, x], "registry root; HKLM kept without HKCU");
  out = repairShellEnv(env, { ...base, regQuery: mkReg({ hklm }) });
  assert.deepEqual(out.Path.split(";").slice(0, 3), [`${root}\\bin`, `${root}\\usr\\bin`, sys], "root derived from git.exe on PATH");
  out = repairShellEnv({ PATH: "" }, { ...base, regQuery: mkReg({ hklm: sys }), which: () => `${root}\\cmd\\git.exe` });
  assert.deepEqual(out.Path.split(";"), [`${root}\\bin`, `${root}\\usr\\bin`, sys], "root from where git");
  out = repairShellEnv(env, { ...base, regQuery: mkReg({ hklm }), exists: () => false });
  assert.deepEqual(out.Path.split(";"), [sys, `${root}\\cmd`, tools, x], "no git: unchanged");
  const lines = [];
  out = repairShellEnv({ PATH: "C:/a", Path: "C:/b" }, { regQuery: () => { throw new Error("boom"); }, platform: "win32", log: (m) => lines.push(m) });
  assert.deepEqual(Object.keys(out).filter((k) => k.toLowerCase() === "path"), ["Path"]);
  assert.equal(out.Path, "C:/a"); assert.equal(lines.length, 1);

  // M1: quoted InstallPath / PATH entries / git.exe path / System32
  const q = (s) => `"${s}"`;
  out = repairShellEnv({ PATH: q(tools) }, { ...base, regQuery: mkReg({ hklm: [q(sys), tools].join(";"), install: { "HKLM\\SOFTWARE\\GitForWindows": q(root) } }) });
  assert.deepEqual(out.Path.split(";"), [`${root}\\bin`, `${root}\\usr\\bin`, sys, tools], "quoted InstallPath + quoted System32 handled, entries unquoted, deduped");
  out = repairShellEnv({ PATH: "" }, { ...base, regQuery: mkReg({ hklm: sys }), which: () => q(`${root}\\cmd\\git.exe`) });
  assert.deepEqual(out.Path.split(";").slice(0, 2), [`${root}\\bin`, `${root}\\usr\\bin`], "quoted where-git result");
  out = repairShellEnv({ PATH: q(`${root}\\cmd`) }, { ...base, regQuery: mkReg({ hklm: sys }), which: () => "" });
  assert.deepEqual(out.Path.split(";").slice(0, 2), [`${root}\\bin`, `${root}\\usr\\bin`], "quoted git\\cmd PATH entry");

  // L1: only known layouts; mingw64 ok; scoop shim gets no root even if something bash-like sits nearby
  const mg = String.raw`C:\Program Files\Git\mingw64\bin`;
  out = repairShellEnv({ PATH: "" }, { ...base, regQuery: mkReg({ hklm: sys }), which: () => `${mg}\\git.exe` });
  assert.deepEqual(out.Path.split(";"), [`${root}\\bin`, `${root}\\usr\\bin`, sys], "mingw64\\bin\\git.exe -> Git root");
  const scoop = String.raw`C:\Users\u\scoop\shims`;
  const sfiles = new Set([`${scoop}\\git.exe`, String.raw`C:\Users\u\scoop\bin\bash.exe`, String.raw`C:\Users\u\bash.exe`, String.raw`C:\Users\bin\bash.exe`].map((s) => s.toLowerCase()));
  out = repairShellEnv({ PATH: scoop }, { ...base, regQuery: mkReg({ hklm: sys }), exists: (p) => sfiles.has(String(p).toLowerCase()), which: () => `${scoop}\\git.exe` });
  assert.deepEqual(out.Path.split(";"), [sys, scoop], "scoop shim: no root, PATH unchanged");
});

test("shell-env repair: the restart only uses injected lookups; no deps means no lookups (Bug19 M2)", async () => {
  const { repairShellEnv } = await import("../scripts/restart-runtime.mjs");
  const w = await world({ serverBootsRunner: false });
  try {
    const r = await w.run({});
    assert.equal(r.ok, true, JSON.stringify(r));
    if (process.platform === "win32") {
      assert.ok(w.lookups.some((l) => l.startsWith("reg HKLM")), "the restart read the registry through the injected fake");
      assert.ok(w.spawnEnvs.every((e) => typeof (e.Path ?? e.PATH) === "string"));
    }
  } finally {
    await w.cleanup();
  }
  // a missing dep is "unavailable", never the real reg.exe / where.exe / fs
  const out = repairShellEnv({ PATH: "C:\\keep" }, { platform: "win32" });
  assert.equal(out.PATH ?? out.Path, "C:\\keep");
});

// ---- coordinated drain (docs/PLAN_COORDINATED_DRAIN.md D1-D3) -------------------------------------------------------
const EFI_TEAMS = [{ id: "efi", name: "EFI", lanes: [{ id: "godot" }, { id: "ui" }] }];
const holderAgents = [
  { id: "rn-suite", status: "idle", labels: { team: "efi", lane: "godot", role: "worker" } },
  { id: "rn-suite2", status: "idle", labels: { team: "efi", lane: "godot", role: "worker" } },
  { id: "rn-lead-godot", status: "idle", title: "★ God3 · Godot", labels: { team: "efi", lane: "godot", role: "lead", ord: "3" } },
  { id: "rn-ui-worker", status: "idle", labels: { team: "efi", lane: "ui", role: "worker" } }, // lane ui has no lead
];

test("D1 deferral names each holder's lane lead (vs who lead resolution) with a ready-to-send drain ask; no timer-retry or --kill-background advice", async () => {
  const w = await world({ running: [0], held: [["rn-suite", "rn-suite2", "rn-ui-worker", "rn-ghost"]], extraAgents: holderAgents, teams: EFI_TEAMS });
  try {
    const logs = [];
    const r = await w.run({ waitTimeoutSec: 0.05 }, logs);
    assert.equal(r.ok, false);
    assert.equal(r.deferred.leads.length, 1, JSON.stringify(r.deferred));
    const [l] = r.deferred.leads;
    assert.deepEqual({ team: l.team, lane: l.lane, leadId: l.leadId, leadTitle: l.leadTitle, heldAgents: l.heldAgents }, { team: "efi", lane: "godot", leadId: "rn-lead-godot", leadTitle: "★ God3", heldAgents: ["rn-suite", "rn-suite2"] });
    assert.match(l.ask, /drain/);
    assert.match(l.ask, /vs log restart-feedback 'drained restart'/);
    assert.match(l.ask, /restart-done/);
    assert.ok(!/["`]/.test(l.ask), "the ask pastes into vs send \"...\" in any shell");
    assert.deepEqual(r.deferred.unresolved, [{ agentId: "rn-ui-worker", reason: "no live lead in efi/ui" }, { agentId: "rn-ghost", reason: "not in the runner's agent list" }]);
    const err = r.errors.find((e) => e.startsWith("deferred:"));
    assert.match(err, /Ask these leads to drain and hold background suites: godot lead rn-lead-godot \(★ God3\) holds rn-suite, rn-suite2/);
    assert.match(err, /No lead resolved for: rn-ui-worker \(no live lead in efi\/ui\); rn-ghost/);
    assert.match(err, /Wait for each lead's vs log restart-feedback 'drained restart', then rerun vs restart/);
    assert.match(err, /No timer retries; --kill-background needs the owner's per-run OK/);
    assert.ok(!/rerun later|pass --kill-background/.test(err));
    assert.ok(logs.some((x) => x.startsWith('drain ask -> vs send rn-lead-godot "Restart pending')), "stdout carries the ready-to-send ask");
    assert.ok(logs.some((x) => /no lead resolved for rn-ui-worker/.test(x)));
    const saved = JSON.parse(readFileSync(r.resultFile, "utf8"));
    assert.deepEqual(saved.deferred.leads, r.deferred.leads, "restart-<ts>.json carries the leads + asks");
    assert.deepEqual(w.vsCalls, [], "a deferral sends nothing on its own");
    assert.equal(w.shutdownAuth.length, 0);
  } finally { await w.cleanup(); }
});

// idea-475 (11-21): four machine-wide restarts aborted on what read as "unowned" shells. The deferral must name, per held
// agent, its own id, title, Squad/lane and role, then each shell's pid, command (Claude's Bash wrapper stripped) and age.
const CLAUDE_WRAPPED = `/usr/bin/bash -c -l "source /c/Users/x/.claude/shell-snapshots/snap.sh && eval 'npm test > logs/p5_suite.log 2>&1; echo rc=$? >> logs/p5_suite.log' < /dev/null && pwd -P >| /c/Users/x/AppData/Local/Temp/claude-ccc6-cwd"`;
test("idea-475: a deferral names each blocking shell's owner (id, title, team/lane, role), pid, command and age; no owner says NO OWNER + pid", async () => {
  const t0 = Date.now();
  const agents = [...holderAgents.map((a) => (a.id === "rn-suite" ? { ...a, title: "ART-PHC1-P5 · ingest chrome slots (Sonnet)" } : a))];
  const heldWork = { "rn-suite": [{ pid: 19572, name: "bash", cmd: CLAUDE_WRAPPED, createdMs: t0 - 14 * 60000 }], "rn-ghost": [{ pid: 777, name: "powershell", cmd: String.raw`powershell -File C:\x\survey_part1.ps1` }] };
  const w = await world({ running: [0], held: [["rn-suite", "rn-ghost"]], extraAgents: agents, teams: EFI_TEAMS, heldWork });
  try {
    const logs = [];
    const r = await w.run({ waitTimeoutSec: 0.05 }, logs);
    assert.equal(r.ok, false);
    const [b1, b2] = r.deferred.blocking;
    assert.match(b1, /^rn-suite \[ART-PHC1-P5 ingest chrome slots \(Sonnet\)\] efi\/godot worker: pid 19572 bash, 1[45]m old: /);
    assert.match(b1, /echo rc=\$\? >> logs\/p5_suite\.log$/, "the command, not Claude's '< /dev/null && pwd -P >| cwd' wrapper");
    assert.ok(!/pwd -P|claude-ccc6-cwd/.test(b1));
    assert.equal(b2, "rn-ghost NO OWNER (not in the runner's agent list): pid 777 powershell, age unknown: powershell -File <host-path>", "R2 H1: host paths redacted");
    assert.deepEqual(r.deferred.owners["rn-suite"], { agentId: "rn-suite", title: "ART-PHC1-P5 · ingest chrome slots (Sonnet)", team: "efi", lane: "godot", role: "worker", state: "live" });
    const err = r.errors.find((e) => e.startsWith("deferred:"));
    assert.ok(err.indexOf("Blocking: rn-suite [ART-PHC1-P5") < err.indexOf("Ask these leads"), "owners come before the long tail");
    assert.match(err, /rn-ghost NO OWNER \(not in the runner's agent list\): pid 777/);
    assert.ok(logs.some((x) => /^blocking: rn-suite \[/.test(x)));
    // R2 H1: the deferral feeds the request's abort reason, the team log and the leads' sends: no host path anywhere in it
    for (const t of [err, ...r.deferred.blocking, ...r.deferred.leads.map((l) => l.ask), ...logs.filter((x) => /^(blocking|drain ask)/.test(x))]) {
      assert.ok(!/[A-Za-z]:[\\/]|\/c\/Users|survey_part1/.test(t), t);
    }
    assert.equal(w.shutdownAuth.length, 0, "a live owner's suite is never stopped");
  } finally { await w.cleanup(); }
});

test("idea-475: when every holder's owner is archived or exited, the shells count as drained (logged) and the restart proceeds", async () => {
  const dead = [
    { id: "rn-arch", status: "idle", title: "W1 · old worker", archivedAt: new Date().toISOString(), labels: { team: "efi", lane: "godot", role: "worker" } },
    { id: "rn-exit", status: "closed", resumable: false, title: "W2", labels: { team: "efi", lane: "godot", role: "worker" } },
  ];
  const w = await world({ running: [0], held: [["rn-arch", "rn-exit"]], extraAgents: [...holderAgents, ...dead], teams: EFI_TEAMS, heldWork: { "rn-arch": [{ pid: 55, name: "bash", cmd: "sleep 9999" }] } });
  try {
    const logs = [];
    const r = await w.run({ waitTimeoutSec: 0.05 }, logs);
    assert.equal(r.deferred, undefined, "no deferral on dead-owner shells");
    const st = r.steps.find((s) => s.step === "dead-owner background work counted as drained");
    assert.ok(st, JSON.stringify(r.steps.map((s) => s.step)));
    assert.deepEqual(st.gone, [{ agentId: "rn-arch", reason: "owner archived" }, { agentId: "rn-exit", reason: "owner exited" }]);
    assert.match(st.blocking[0], /^rn-arch \[W1 old worker\] efi\/godot worker, owner ARCHIVED: counted drainable: pid 55 bash/);
    assert.ok(logs.some((x) => /dead-owner background work counted as drained/.test(x)));
    assert.deepEqual(r.killedBackground, ["rn-arch", "rn-exit"], "recorded as cut, by id");
    assert.ok(r.steps.some((s) => s.step === "wait timed out, proceeding"));
    assert.equal(w.shutdownAuth.length, 1, "the restart went on");
  } finally { await w.cleanup(); }
});

test("idea-475: a dead-owner shell beside a live owner's suite still defers (never kills live work); the dead one is listed as gone", async () => {
  const dead = { id: "rn-arch", status: "idle", archivedAt: new Date().toISOString(), labels: { team: "efi", lane: "godot", role: "worker" } };
  const w = await world({ running: [0], held: [["rn-suite", "rn-arch"]], extraAgents: [...holderAgents, dead], teams: EFI_TEAMS });
  try {
    const r = await w.run({ waitTimeoutSec: 0.05 });
    assert.equal(r.ok, false);
    assert.deepEqual(r.deferred.leads.map((l) => [l.leadId, l.heldAgents]), [["rn-lead-godot", ["rn-suite"]]], "the dead owner's shell asks no lead");
    assert.deepEqual(r.deferred.gone, [{ agentId: "rn-arch", reason: "owner archived" }]);
    assert.match(r.errors.find((e) => e.startsWith("deferred:")), /Owner gone \(counted drainable, not waited on\): rn-arch \(owner archived\)/);
    assert.equal(w.shutdownAuth.length, 0);
    assert.equal(r.steps.some((s) => s.step === "dead-owner background work counted as drained"), false);
  } finally { await w.cleanup(); }
});

test("D1: a lead lookup that fails still defers cleanly and names every holder as unresolved", async () => {
  const w = await world({ running: [0], held: [["rn-suite"]], extraAgents: holderAgents, teams: EFI_TEAMS });
  try {
    const r = await w.run({ waitTimeoutSec: 0.05 }, [], { coord: async () => { throw new Error("boom"); } });
    assert.equal(r.ok, false);
    assert.deepEqual(r.deferred.unresolved, [{ agentId: "rn-suite", reason: "lead lookup failed: boom" }]);
    assert.ok(r.errors.some((e) => /ask the holders' leads to drain, wait for each 'drained', then rerun vs restart\. No timer retries; --kill-background needs the owner's per-run OK/.test(e)), JSON.stringify(r.errors));
    assert.equal(w.shutdownAuth.length, 0);
  } finally { await w.cleanup(); }
});

test("D2 guard: a rerun within 30 min of a deferral is refused by restartRuntime, listing the pending leads, until each logged restart-feedback 'drained restart'", async () => {
  const { drainGuard } = await import("../server/restart-coord.mjs");
  const home = mkdtempSync(path.join(os.tmpdir(), "vs-drain-"));
  const runnerHome = path.join(home, "runner");
  const cfgDir = path.join(home, "cfg");
  mkdirSync(runnerHome, { recursive: true });
  const now = Date.parse("2026-11-12T10:00:00.000Z");
  const iso = (msAgo) => new Date(now - msAgo).toISOString();
  const lead = (leadId, lane, heldAgents) => ({ team: "efi", lane, leadId, leadTitle: null, heldAgents, ask: "x" });
  const writeResult = (msAgo, body) => writeFileSync(path.join(home, `restart-${iso(msAgo).replace(/[:.]/g, "-")}.json`), JSON.stringify({ startedAt: iso(msAgo), finishedAt: iso(msAgo - 1000), dryRun: false, ok: false, errors: [], ...body }));
  const logDrain = (agent, msAgo, text = "restart-feedback: drained restart") => {
    mkdirSync(path.join(home, "teams", "efi"), { recursive: true });
    writeFileSync(path.join(home, "teams", "efi", "log.jsonl"), JSON.stringify({ ts: iso(msAgo), agent, lane: "godot", type: "metric", text, refs: [] }) + "\n", { flag: "a" });
  };
  const run = async (extra = {}) => {
    let curNow = now;
    return restartRuntime(
      { ...parseArgs(["--no-wait", "--no-resume", "--stop-timeout", "1", "--boot-timeout", "1"]), home: runnerHome, port: 49911, configDir: cfgDir, outDir: home, runtimeDir: path.resolve(import.meta.dirname, ".."), ...extra },
      { now: () => curNow, sleep: async (ms) => { curNow += ms; }, pidAlive: () => false, procInfo: () => null, listenerPid: () => null, spawnDetached: () => 7, httpCall: async () => { throw new Error("offline"); } },
      { ...process.env, VIBESQUAD_HOME: home },
      () => {},
    );
  };
  try {
    assert.deepEqual(drainGuard(home, { now }).pending, [], "no restart history: go");
    writeResult(10 * 60000, { deferred: { held: 2, heldAgents: ["rn-a", "rn-b"], running: 0, leads: [lead("rn-lead-godot", "godot", ["rn-a"]), lead("rn-lead-ui", "ui", ["rn-b"])], unresolved: [] } });
    let r = await run();
    assert.equal(r.ok, false);
    assert.ok(r.drainGuardRefused, "both leads pending");
    assert.match(r.errors[0], /refused: the last restart deferred 10 min ago/);
    assert.match(r.errors[0], /godot lead rn-lead-godot \[held at deferral: rn-a\]; ui lead rn-lead-ui \[held at deferral: rn-b\]/);
    assert.match(r.errors[0], /The runner is absent, so current background work could not be verified/);
    assert.doesNotMatch(r.errors[0], /runner still holds|POST \/agents/);
    assert.match(r.errors[0], /No timer retries/);
    logDrain("rn-lead-godot", 20 * 60000); // before the deferral: does not count
    logDrain("rn-lead-godot", 5 * 60000, "restart-feedback: restart-done"); // not a drain
    logDrain("rn-someone-else", 4 * 60000);
    r = await run();
    assert.ok(r.drainGuardRefused && /rn-lead-godot \[held at deferral: rn-a\]; ui lead rn-lead-ui/.test(r.errors[0]), "a stale drain, another text or another agent never counts");
    logDrain("rn-lead-godot", 3 * 60000);
    r = await run();
    assert.ok(r.drainGuardRefused && !/rn-lead-godot/.test(r.errors[0]) && /ui lead rn-lead-ui \[held at deferral: rn-b\]/.test(r.errors[0]), "only the still-pending lead is listed");
    logDrain("rn-lead-ui", 2 * 60000);
    r = await run();
    assert.equal(r.drainGuardRefused, undefined, "every named lead drained: passes drain guard");
    // the window: 30 min after the deferral the guard lapses (history, not a live ask)
    rmSync(path.join(home, "teams"), { recursive: true, force: true });
    assert.equal(drainGuard(home, { now }).pending.length, 2);
    assert.deepEqual(drainGuard(home, { now: now + 21 * 60000 }).pending, [], "older than 30 min");
    // a successful restart after the deferral settles it
    writeResult(60000, { ok: true });
    assert.deepEqual(drainGuard(home, { now }).pending, []);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("D2 guard R2 M1: a drain counts only after the LATEST deferral ended, not the chain's first start or mid-wait", async () => {
  const { drainGuard } = await import("../server/restart-coord.mjs");
  const home = mkdtempSync(path.join(os.tmpdir(), "vs-drain-m1-"));
  const at = (hhmm, s = 0) => `2026-11-12T${hhmm}:${String(s).padStart(2, "0")}.000Z`;
  const L = { team: "efi", lane: "godot", leadId: "rn-lead-godot", leadTitle: null, heldAgents: ["rn-a"], ask: "x" };
  const put = (start, end) => writeFileSync(path.join(home, `restart-${start.replace(/[:.]/g, "-")}.json`), JSON.stringify({ startedAt: start, finishedAt: end, dryRun: false, ok: false, errors: [], deferred: { held: 1, heldAgents: ["rn-a"], running: 0, leads: [L], unresolved: [] } }));
  const drain = (ts) => { mkdirSync(path.join(home, "teams", "efi"), { recursive: true }); writeFileSync(path.join(home, "teams", "efi", "log.jsonl"), JSON.stringify({ ts, agent: "rn-lead-godot", lane: "godot", type: "metric", text: "restart-feedback: drained restart", refs: [] }) + "\n", { flag: "a" }); };
  try {
    put(at("10:00"), at("10:10"));
    drain(at("10:02")); // logged while deferral #1 was still waiting
    assert.deepEqual(drainGuard(home, { now: Date.parse(at("10:11")) }).pending.map((l) => l.leadId), ["rn-lead-godot"], "a mid-wait drain does not satisfy a deferral that ended later");
    drain(at("10:12"));
    assert.deepEqual(drainGuard(home, { now: Date.parse(at("10:12", 30)) }).pending, [], "drained after #1 ended: go");
    put(at("10:13"), at("10:15")); // retry #2 defers again on the same lead
    const g = drainGuard(home, { now: Date.parse(at("10:16")) });
    assert.deepEqual(g.pending.map((l) => l.leadId), ["rn-lead-godot"], "the 10:12 drain predates deferral #2: retry #3 is refused");
    assert.equal(g.since, at("10:15"));
    drain(at("10:15", 30));
    assert.deepEqual(drainGuard(home, { now: Date.parse(at("10:16")) }).pending, [], "drained after #2 ended: go");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("D2 guard R2 M2: a drain by the lane's CURRENT live lead counts (named lead handed off); a lane with no live lead is skipped and listed; no agent list fails closed", async () => {
  const { commandRestart } = await import("../cli/vs.mjs");
  const { drainGuard, drainGuardMessage } = await import("../server/restart-coord.mjs");
  const home = mkdtempSync(path.join(os.tmpdir(), "vs-drain-m2-"));
  const now = Date.parse("2026-11-12T10:20:00.000Z");
  const iso = (min) => new Date(now - min * 60000).toISOString();
  const L = (leadId, lane, held) => ({ team: "efi", lane, leadId, leadTitle: null, heldAgents: held, ask: "x" });
  writeFileSync(path.join(home, `restart-${iso(10).replace(/[:.]/g, "-")}.json`), JSON.stringify({ startedAt: iso(10), finishedAt: iso(9), dryRun: false, ok: false, errors: [],
    deferred: { held: 2, heldAgents: ["rn-a", "rn-b"], running: 0, leads: [L("rn-lead-old", "godot", ["rn-a"]), L("rn-lead-ui", "ui", ["rn-b"])], unresolved: [] } }));
  const drain = (agent, min) => { mkdirSync(path.join(home, "teams", "efi"), { recursive: true }); writeFileSync(path.join(home, "teams", "efi", "log.jsonl"), JSON.stringify({ ts: iso(min), agent, lane: "godot", type: "metric", text: "restart-feedback: drained restart", refs: [] }) + "\n", { flag: "a" }); };
  const agents = [
    { id: "rn-lead-old", status: "idle", title: "★ God2 · Godot", labels: { team: "efi", lane: "godot", role: "former-lead" } }, // handed off
    { id: "rn-lead-new", status: "idle", title: "★ God3 · Godot", labels: { team: "efi", lane: "godot", role: "lead", ord: "3" } },
    { id: "rn-godot-worker", status: "idle", labels: { team: "efi", lane: "godot", role: "worker" } },
    // lane ui: its named lead retired, nobody took the seat
  ];
  const guard = (o = {}) => drainGuard(home, { now, teams: EFI_TEAMS, agents, ...o });
  try {
    let g = guard();
    assert.deepEqual(g.pending.map((l) => l.leadId), ["rn-lead-old"], "godot pending until its current lead drains");
    assert.deepEqual(g.skipped.map((l) => `${l.lane}:${l.leadId}`), ["ui:rn-lead-ui"], "ui has no live lead any more: skipped");
    const msg = drainGuardMessage(g, now);
    assert.match(msg, /godot lead rn-lead-old \(now rn-lead-new\) \[holds rn-a\]/);
    assert.match(msg, /Skipped \(no live lead in the lane any more\): efi\/ui \(named lead rn-lead-ui, held rn-b\)/);
    assert.ok(!/ui lead rn-lead-ui \[/.test(msg), "a skipped lane is not listed as pending");
    // fail closed: no agent list (or an empty one) -> only the named leads count, nothing is skipped
    for (const a of [null, [], () => [], () => { throw new Error("runner down"); }]) {
      const f = guard({ agents: a });
      assert.deepEqual(f.pending.map((l) => l.leadId), ["rn-lead-old", "rn-lead-ui"]);
      assert.deepEqual(f.skipped, []);
    }
    drain("rn-godot-worker", 5);
    assert.deepEqual(guard().pending.map((l) => l.leadId), ["rn-lead-old"], "a worker's drain never counts");
    drain("rn-lead-new", 4);
    g = guard();
    assert.deepEqual(g.pending, [], "the lane's current lead drained: go");
    assert.deepEqual(g.skipped.map((l) => l.lane), ["ui"]);
    assert.deepEqual(guard({ agents: null }).pending.map((l) => l.leadId), ["rn-lead-old", "rn-lead-ui"], "without the agent list the successor's drain is not provable");
    // through restartRuntime (S4): the runner agent list is read from the live runner; it proceeds and logs the skipped lane
    const runnerHome = path.join(home, "runner");
    mkdirSync(runnerHome, { recursive: true });
    const runnerPid = 5101;
    writeFileSync(path.join(runnerHome, "runner.json"), JSON.stringify({ pid: runnerPid, port: 49912, startedAt: now - 1000, lockStartedAt: now - 1000 }));
    writeFileSync(path.join(runnerHome, "runner.lock"), JSON.stringify({ pid: runnerPid, startedAt: now - 1000 }));
    writeFileSync(path.join(runnerHome, "token"), "tok-m2");
    const logs = [];
    let curNow = now;
    const rr = await restartRuntime(
      { ...parseArgs(["--no-wait", "--no-resume", "--stop-timeout", "1", "--boot-timeout", "1"]), home: runnerHome, port: 49913, configDir: path.join(home, "cfg"), outDir: home, runtimeDir: path.resolve(import.meta.dirname, ".."), teams: EFI_TEAMS },
      {
        now: () => curNow,
        sleep: async (ms) => { curNow += ms; },
        pidAlive: (p) => p === runnerPid,
        procInfo: (p) => (p === runnerPid ? { pid: p, ppid: 1, cmd: "node runner/server.mjs" } : null),
        listenerPid: () => null,
        spawnDetached: () => 7,
        httpCall: async (url) => {
          if (url.endsWith("/health")) return { status: 200, body: { ok: true, pid: runnerPid, running: 0 } };
          if (url.endsWith("/agents?full=1")) return { status: 200, body: { agents } };
          throw new Error("offline");
        },
      },
      { ...process.env, VIBESQUAD_HOME: home },
      (l) => logs.push(l),
    );
    assert.equal(rr.drainGuardRefused, undefined);
    assert.ok(logs.some((s) => /drain guard skipped \(no live lead in the lane any more\): efi\/ui/.test(s)), logs.join("\n"));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("R2 L1: a blank VS_AGENT_ID never masks PASEO_AGENT_ID or VS_AGENT_TOKEN (owner proof, owner shell, restart caller, --kill-background)", async () => {
  const { assertKillBackgroundOwner, assertOwnerShell, ownerProofFromEnv, assertRestartCaller } = await import("../cli/vs.mjs");
  const { ensureLocalToken, localTokenPath } = await import("../server/local-token.mjs");
  const home = mkdtempSync(path.join(os.tmpdir(), "vs-l1-"));
  try {
    ensureLocalToken(localTokenPath(home));
    assert.equal(ownerProofFromEnv({ VIBESQUAD_HOME: home }), true, "control: the owner's shell has proof");
    assert.equal(ownerProofFromEnv({ VIBESQUAD_HOME: home, VS_AGENT_ID: " ", PASEO_AGENT_ID: "rn-abcdef123456" }), false);
    assert.throws(() => assertKillBackgroundOwner({ VS_AGENT_ID: " ", VS_AGENT_TOKEN: "t" }, () => true), /owner's per-run OK/);
    assert.throws(() => assertKillBackgroundOwner({ VS_AGENT_ID: " ", PASEO_AGENT_ID: "rn-abcdef123456" }, () => true), /owner's per-run OK/);
    assert.doesNotThrow(() => assertKillBackgroundOwner({ VS_AGENT_ID: " ", PASEO_AGENT_ID: "  " }, () => true), "all blank: the owner's shell");
    assert.throws(() => assertOwnerShell("vs pair", { VS_AGENT_ID: " ", PASEO_AGENT_ID: "rn-abcdef123456" }), /never runs from an agent shell \(VS_AGENT_ID=rn-abcdef123456\)/);
    const teams = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }, { id: "bug-chaser" }] }];
    const verified = [];
    await assert.rejects(assertRestartCaller(null, teams, { VS_AGENT_ID: " ", PASEO_AGENT_ID: "rn-abcdef123456", VS_AGENT_TOKEN: "tok" }, {
      hasOwnerProof: () => true,
      verify: async (c) => { verified.push(c.id); return { id: "rn-abcdef123456", role: "worker", team: "vibesquad", lane: "bug-chaser" }; },
    }), /is a worker; restarting the runtime cuts every agent's turn/, "verified as the PASEO_AGENT_ID agent, not waved through as the owner");
    assert.deepEqual(verified, ["rn-abcdef123456"]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("R2 L2: the WMI child restores VIBESQUAD_PORT from --port, and D3's vs log/send run with restartRuntime's env", async () => {
  const { applyLaunchEnv } = await import("../scripts/restart-runtime.mjs");
  const env = {};
  applyLaunchEnv(parseArgs(["--vs-home", "C:\\vsh", "--port", "4290"]), env);
  assert.deepEqual(env, { VIBESQUAD_HOME: "C:\\vsh", VIBESQUAD_PORT: "4290" });
  const bare = { VIBESQUAD_PORT: "4180" };
  applyLaunchEnv(parseArgs([]), bare);
  assert.deepEqual(bare, { VIBESQUAD_PORT: "4180" }, "no flags: env untouched");
  const w = await world({ running: [0], envExtra: { VIBESQUAD_PORT: "4290" } });
  try {
    mkdirSync(w.outDir, { recursive: true });
    const at = new Date(Date.now() - 5 * 60000).toISOString();
    writeFileSync(path.join(w.outDir, `restart-${at.replace(/[:.]/g, "-")}.json`), JSON.stringify({ startedAt: at, finishedAt: at, ok: false, deferred: { held: 1, heldAgents: ["rn-a"], running: 0, leads: [{ team: "efi", lane: "godot", leadId: "rn-lead-godot", heldAgents: ["rn-a"] }], unresolved: [] } }));
    const envs = [];
    const r = await w.run({}, [], { runVs: (args, env) => { envs.push(env); return { ok: true }; } });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(envs.length, 2, "one log + one send");
    assert.ok(envs.every((e) => e && e.VIBESQUAD_HOME === w.outDir && e.VIBESQUAD_PORT === "4290"), JSON.stringify(envs.map((e) => e && { h: e.VIBESQUAD_HOME, p: e.VIBESQUAD_PORT })));
  } finally { await w.cleanup(); }
});

test("--kill-background needs the owner's per-run OK: an Overlord or any agent shell is refused; the owner's shell passes and overrides the drain guard in restartRuntime", async () => {
  const { commandRestart, assertKillBackgroundOwner } = await import("../cli/vs.mjs");
  const teams = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }, { id: "bug-chaser" }] }];
  const run = async (flags, opts) => {
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = () => true;
    try { return await commandRestart(flags, { spawnFn: () => 9, teams, ...opts }); } finally { process.stdout.write = orig; }
  };
  const overlord = { identity: { role: "lead", lane: "vibesquad", team: { id: "vibesquad" } }, env: { VS_AGENT_ID: "rn-abcdef123456" } };
  assert.equal(await run({}, { ...overlord, hasOwnerProof: () => false }), 0, "the Overlord may restart");
  await assert.rejects(run({ killBackground: true }, { ...overlord, hasOwnerProof: () => false }), /--kill-background: needs the owner's per-run OK; only the owner's shell may pass it \(an Overlord may not\)/);
  await assert.rejects(run({ killBackground: true }, { ...overlord, hasOwnerProof: () => true }), /owner's per-run OK/, "an agent shell is never the owner, whatever the proof says");
  assert.equal(await run({ killBackground: true }, { env: {}, hasOwnerProof: () => true }), 0, "owner's shell: allowed");
  assert.doesNotThrow(() => assertKillBackgroundOwner({}, () => true));
  assert.throws(() => assertKillBackgroundOwner({}, () => false), /owner's per-run OK/);
  assert.throws(() => assertKillBackgroundOwner({ VS_AGENT_TOKEN: "t" }, () => true), /owner's per-run OK/);
  // D2 drain guard in restartRuntime: refused without --kill-background, overridden with --kill-background
  const home = mkdtempSync(path.join(os.tmpdir(), "vs-kb-"));
  try {
    const now = Date.parse("2026-11-12T10:00:00.000Z");
    const defAt = new Date(now - 5 * 60000).toISOString();
    writeFileSync(path.join(home, `restart-${defAt.replace(/[:.]/g, "-")}.json`), JSON.stringify({
      startedAt: defAt, finishedAt: defAt, dryRun: false, ok: false, errors: [],
      deferred: { held: 1, heldAgents: ["rn-a"], running: 0, leads: [{ team: "efi", lane: "godot", leadId: "rn-l", leadTitle: null, heldAgents: ["rn-a"] }], unresolved: [] },
    }));
    const runRt = (extra) => {
      let curNow = now;
      return restartRuntime(
        { ...parseArgs(["--no-wait", "--no-resume", "--stop-timeout", "1", "--boot-timeout", "1"]), home: path.join(home, "runner"), port: 49914, configDir: path.join(home, "cfg"), outDir: home, runtimeDir: path.resolve(import.meta.dirname, ".."), ...extra },
        { now: () => curNow, sleep: async (ms) => { curNow += ms; }, pidAlive: () => false, procInfo: () => null, listenerPid: () => null, spawnDetached: () => 9, httpCall: async () => { throw new Error("offline"); } },
        { ...process.env, VIBESQUAD_HOME: home },
        () => {},
      );
    };
    const rRefused = await runRt({});
    assert.ok(rRefused.drainGuardRefused && /refused/.test(rRefused.errors[0]), "without --kill-background restartRuntime is guarded");
    const rOverride = await runRt({ killBackground: true });
    assert.equal(rOverride.drainGuardRefused, undefined, "--kill-background overrides a pending drain");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("D3 done broadcast: a successful restart after a deferral logs restart-feedback 'restart-done' per asked lane and sends each asked lead; then nothing more", async () => {
  const w = await world({ running: [0] });
  try {
    mkdirSync(w.outDir, { recursive: true });
    const old = (min) => new Date(Date.now() - min * 60000).toISOString();
    const put = (min, body) => writeFileSync(path.join(w.outDir, `restart-${old(min).replace(/[:.]/g, "-")}.json`), JSON.stringify({ startedAt: old(min), finishedAt: old(min), dryRun: false, ok: false, ...body }));
    const L = (leadId, lane, held) => ({ team: "efi", lane, leadId, leadTitle: null, heldAgents: held, ask: "x" });
    put(200, { ok: true });
    put(150, { deferred: { held: 1, heldAgents: ["rn-z"], running: 0, leads: [L("rn-lead-old", "old", ["rn-z"])], unresolved: [] } }); // before a success: settled
    put(100, { ok: true });
    put(40, { deferred: { held: 1, heldAgents: ["rn-a"], running: 0, leads: [L("rn-lead-godot", "godot", ["rn-a"])], unresolved: [] } });
    put(30, { errors: ["server start: not healthy"] }); // a failed non-deferred run keeps the asked leads holding
    put(20, { deferred: { held: 2, heldAgents: ["rn-a", "rn-b"], running: 0, leads: [L("rn-lead-godot", "godot", ["rn-a"]), L("rn-lead-ui", "ui", ["rn-b"])], unresolved: [] } });
    put(19, { dryRun: true, ok: true }); // a dry run is not a restart
    const r = await w.run({});
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(r.doneBroadcast.leads, ["rn-lead-godot", "rn-lead-ui"], "every lead asked since the last successful restart, once each");
    assert.deepEqual(w.vsCalls.filter((c) => c[0] === "log"), [["log", "restart-feedback", "restart-done", "--team", "efi", "--lane", "godot"], ["log", "restart-feedback", "restart-done", "--team", "efi", "--lane", "ui"]]);
    const sends = w.vsCalls.filter((c) => c[0] === "send");
    assert.deepEqual(sends.map((c) => c[1]), ["rn-lead-godot", "rn-lead-ui"]);
    assert.ok(sends.every((c) => /^restart-done: the VS restart finished .*Lift your background-suite hold\.$/.test(c[2])), JSON.stringify(sends));
    assert.ok(sends.every((c) => c[3] === "--server-ping"));
    assert.ok(r.steps.some((s) => s.step === "done broadcast"));
    assert.ok(r.doneBroadcast.sent.every((x) => x.ok) && r.doneBroadcast.logged.every((x) => x.ok));
    w.vsCalls.length = 0;
    const r2 = await w.run({});
    assert.equal(r2.ok, true);
    assert.equal(r2.doneBroadcast, undefined, "the next restart has nothing to announce");
    assert.deepEqual(w.vsCalls, []);
  } finally { await w.cleanup(); }
});

test("D3: a failed send is recorded, never turns a good restart into a failure", async () => {
  const w = await world({ running: [0] });
  try {
    mkdirSync(w.outDir, { recursive: true });
    const at = new Date(Date.now() - 5 * 60000).toISOString();
    writeFileSync(path.join(w.outDir, `restart-${at.replace(/[:.]/g, "-")}.json`), JSON.stringify({ startedAt: at, finishedAt: at, ok: false, deferred: { held: 1, heldAgents: ["rn-a"], running: 0, leads: [{ team: "efi", lane: "godot", leadId: "rn-lead-godot", heldAgents: ["rn-a"] }], unresolved: [] } }));
    const r = await w.run({}, [], { runVs: (args) => (args[0] === "send" ? { ok: false, error: "server busy" } : { ok: true }) });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(r.doneBroadcast.sent, [{ leadId: "rn-lead-godot", lane: "godot", ok: false, error: "server busy" }]);
  } finally { await w.cleanup(); }
});

// ideas 199/200: the post-start health wait outlasts a slow boot (runner resumes the cut agents) on a fake clock, no real sleeps.
function fakeClock() {
  const c = { t: 1_000_000, sleeps: [] };
  c.now = () => c.t;
  c.sleep = async (ms) => { c.sleeps.push(ms); c.t += ms; await new Promise((r) => setImmediate(r)); };
  return c;
}
/** httpCall that fails `matches` URLs until `delayMs` of fake time after the server was started (post-start window only). */
const gated = (w, clock, delayMs, matches) => { let armed = null; return (url, o) => { if (armed == null && w.spawned.length) armed = clock.t; return matches(url) && armed != null && clock.t < armed + delayMs ? Promise.reject(new Error("ECONNREFUSED")) : httpCall(url, o); }; };
const runnerHealth = (u) => u.endsWith("/health") && !u.includes("api/health");

test("slow runner start (/health up only ~80s after start): reports slow start (N s), then succeeds", async () => {
  const w = await world();
  try {
    const clock = fakeClock(); const t0 = clock.t;
    const r = await w.run({}, [], { now: clock.now, sleep: clock.sleep, httpCall: gated(w, clock, 80_000, runnerHealth) });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    const slow = r.steps.filter((s) => /^runner slow start \(\d+ s\)$/.test(s.step));
    assert.ok(slow.length >= 1, "reported slow start while waiting");
    assert.ok(Math.max(...clock.sleeps) <= 5000 && clock.sleeps.some((m) => m > 500), "polls with backoff, capped at 5s");
  } finally { await w.cleanup(); }
});

test("runner never healthy: fails only after the --boot-timeout deadline, with the deadline in the message", async () => {
  const w = await world();
  try {
    const clock = fakeClock(); const t0 = clock.t;
    const r = await w.run({ bootTimeoutSec: 120 }, [], { now: clock.now, sleep: clock.sleep, httpCall: gated(w, clock, Infinity, runnerHealth) });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /runner start: no healthy runner after start \(120s\)/.test(e)), JSON.stringify(r.errors));
    assert.ok(clock.t - t0 >= 120_000, "waited the full window before failing");
  } finally { await w.cleanup(); }
});

test("runner process died during start: fails immediately, not after the deadline", async () => {
  const w = await world();
  try {
    const clock = fakeClock(); const t0 = clock.t;
    const r = await w.run({ bootTimeoutSec: 120 }, [], {
      now: clock.now, sleep: async (ms) => { await clock.sleep(ms); if (clock.t > t0 + 5000 && w.runner()) w.alive.delete(w.runner().pid); },
      httpCall: gated(w, clock, Infinity, runnerHealth),
    });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /runner start: runner process \d+ died during start/.test(e)), JSON.stringify(r.errors));
    assert.ok(clock.t - t0 < 120_000, "did not wait out the deadline");
  } finally { await w.cleanup(); }
});

test("slow server start: server /api/health polled with the same window, slow start reported, no 90s cliff", async () => {
  const w = await world();
  try {
    const clock = fakeClock(); const t0 = clock.t;
    const r = await w.run({}, [], { now: clock.now, sleep: clock.sleep, httpCall: gated(w, clock, 100_000, (u) => u.includes("api/health")) });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.ok(r.steps.some((s) => /^server slow start \(\d+ s\)$/.test(s.step)));
  } finally { await w.cleanup(); }
});

test("--boot-timeout / VS_RESTART_BOOT_TIMEOUT configure the window", () => {
  assert.equal(parseArgs([]).bootTimeoutSec, 120);
  assert.equal(parseArgs(["--boot-timeout", "200"]).bootTimeoutSec, 200);
  assert.throws(() => parseArgs(["--boot-timeout", "-1"]), /bad bootTimeoutSec/);
});

// review fixes (H1/M1/M2)
test("restartRuntime without bootTimeoutSec/runnerBootMs defaults to 120s (never NaN / forever)", async () => {
  const w = await world();
  try {
    const clock = fakeClock(); const t0 = clock.t;
    const r = await w.run({ bootTimeoutSec: undefined }, [], { now: clock.now, sleep: clock.sleep, httpCall: gated(w, clock, Infinity, runnerHealth) });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => e.includes("no healthy runner after start (120s)")), JSON.stringify(r.errors));
    assert.ok(clock.t - t0 >= 120_000);
  } finally { await w.cleanup(); }
});

test("boot timeout parsing: blank/zero/negative/non-numeric env falls back to 120; flag must be a finite value > 0", () => {
  for (const v of [undefined, "", "  ", "0", "-5", "abc", "NaN"]) assert.equal(bootDefault(v), 120, JSON.stringify(v));
  assert.equal(bootDefault("45"), 45);
  const saved = process.env.VS_RESTART_BOOT_TIMEOUT;
  try {
    process.env.VS_RESTART_BOOT_TIMEOUT = "";
    assert.equal(parseArgs([]).bootTimeoutSec, 120);
    process.env.VS_RESTART_BOOT_TIMEOUT = "0";
    assert.equal(parseArgs([]).bootTimeoutSec, 120);
    process.env.VS_RESTART_BOOT_TIMEOUT = "30";
    assert.equal(parseArgs([]).bootTimeoutSec, 30);
  } finally { if (saved === undefined) delete process.env.VS_RESTART_BOOT_TIMEOUT; else process.env.VS_RESTART_BOOT_TIMEOUT = saved; }
  for (const v of ["0", "", "  ", "-1", "abc"]) assert.throws(() => parseArgs(["--boot-timeout", v]), /bad bootTimeoutSec/, JSON.stringify(v));
  assert.equal(parseArgs(["--boot-timeout", "0.5"]).bootTimeoutSec, 0.5);
});

for (const reuse of [false, true]) {
  test(`stale runner.json left by a tree-killed stray (${reuse ? "pid reused from the old runner" : "dead pid"}) is not adopted: the new runner is still found`, async () => {
    const w = await world({ treeKill: true });
    try {
      const oldPid = w.runner().pid;
      const clock = fakeClock();
      const killHard = (pid) => {
        w.deps.killHard(pid);
        if (pid !== oldPid) writeFileSync(path.join(w.home, "runner.json"), JSON.stringify({ port: 1, pid: reuse ? oldPid : 4242, startedAt: 1 })); // the server's kill leaves the stray's file behind
      };
      const r = await w.run({ bootTimeoutSec: 120 }, [], { now: clock.now, sleep: clock.sleep, killHard });
      assert.equal(r.ok, true, JSON.stringify(r.errors));
      assert.equal(r.newHash, "new-hash");
    } finally { await w.cleanup(); }
  });
}

test("direct-started runner that dies before writing runner.json fails fast (its pid is checked)", async () => {
  const w = await world({ serverBootsRunner: false });
  try {
    const clock = fakeClock(); const t0 = clock.t;
    const spawnDetached = (cmd, args, o) => (args.some((a) => /serve.mjs/.test(a)) ? w.deps.spawnDetached(cmd, args, o) : 987654); // runner "starts" but its pid is dead and no runner.json appears
    const r = await w.run({ bootTimeoutSec: 120 }, [], { now: clock.now, sleep: clock.sleep, spawnDetached });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /runner start: runner process 987654 died during start/.test(e)), JSON.stringify(r.errors));
    assert.ok(clock.t - t0 < 120_000, "did not wait out the deadline");
  } finally { await w.cleanup(); }
});

// ---- Bug24 (11-16): a runner.lock holder that is still folding its roster is waited on, never doubled ----
/**
 * Server start that (like serve.mjs's supervisor) launches a runner which takes runner.lock at once and publishes runner.json
 * only after `publishAfterMs` of fake time (Infinity: never). `holderAlive: false` leaves a dead holder's lock behind instead.
 */
function lockedBoot(w, clock, { publishAfterMs = Infinity, holderAlive = true, holderDiesAtMs = Infinity } = {}) {
  const b = { holderPid: null, lockAt: null, published: false };
  const spawnDetached = (cmd, args, o) => {
    if (!args.some((a) => /serve\.mjs/.test(a))) return w.deps.spawnDetached(cmd, args, o); // a direct runner start
    const pid = w.deps.spawnDetached(cmd, args, o); // serverBootsRunner:false, so this only starts the stub server
    b.holderPid = w.pidSeq + 1; b.lockAt = clock.t; // the next startRunner() gets this pid
    writeFileSync(path.join(w.home, "runner.lock"), JSON.stringify({ pid: b.holderPid, startedAt: b.lockAt }));
    if (holderAlive) w.alive.add(b.holderPid);
    return pid;
  };
  const sleep = async (ms) => {
    await clock.sleep(ms);
    if (b.lockAt == null) return;
    if (!b.published && w.alive.has(b.holderPid) && clock.t >= b.lockAt + holderDiesAtMs) { w.alive.delete(b.holderPid); rmSync(path.join(w.home, "runner.lock"), { force: true }); }
    if (!b.published && w.alive.has(b.holderPid) && clock.t >= b.lockAt + publishAfterMs) {
      b.published = true;
      const st = await w.startRunner("new-hash");
      assert.equal(st.pid, b.holderPid, "fake holder pid is the runner's");
      writeFileSync(path.join(w.home, "runner.json"), JSON.stringify({ ...JSON.parse(readFileSync(path.join(w.home, "runner.json"), "utf8")), lockStartedAt: b.lockAt }));
    }
  };
  return { b, spawnDetached, sleep };
}

test("Bug24: a booting runner.lock holder (120.7s fold) is waited on with progress, no second runner is started, and the slow boot is a success", async () => {
  const w = await world({ serverBootsRunner: false });
  try {
    const clock = fakeClock();
    const lb = lockedBoot(w, clock, { publishAfterMs: 120_700 });
    const r = await w.run({ bootTimeoutSec: 120 }, [], { now: clock.now, sleep: lb.sleep, spawnDetached: lb.spawnDetached });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(w.spawned, ["server"], "no direct runner start while the holder boots");
    assert.equal(r.newHash, "new-hash");
    const names = r.steps.map((s) => s.step);
    assert.ok(names.includes("runner booting, not starting another"), names.join(" | "));
    assert.ok(!names.includes("runner not booted by the server, started directly"));
    assert.ok(names.some((n) => new RegExp(`^runner booting \\(pid ${lb.b.holderPid}, \\d+s\\)$`).test(n)), "progress names the holder pid and its boot age");
    assert.ok(names.some((n) => /^runner booting \(pid \d+, 1[0-9]{2}s\)$/.test(n)), "progress kept past 100s");
  } finally { await w.cleanup(); }
});

test("Bug24: a dead runner.lock holder does not block: one direct runner start, success", async () => {
  const w = await world({ serverBootsRunner: false });
  try {
    const clock = fakeClock();
    const lb = lockedBoot(w, clock, { holderAlive: false });
    const r = await w.run({ bootTimeoutSec: 120 }, [], { now: clock.now, sleep: lb.sleep, spawnDetached: lb.spawnDetached });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(w.spawned, ["server", "runner"], "started directly exactly once");
    assert.ok(!r.steps.some((s) => s.step === "runner booting, not starting another"));
  } finally { await w.cleanup(); }
});

test("Bug24: a holder that exits mid-boot without publishing: then exactly one direct start, success", async () => {
  const w = await world({ serverBootsRunner: false });
  try {
    const clock = fakeClock();
    const lb = lockedBoot(w, clock, { holderDiesAtMs: 70_000 });
    const r = await w.run({ bootTimeoutSec: 120 }, [], { now: clock.now, sleep: lb.sleep, spawnDetached: lb.spawnDetached });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(w.spawned, ["server", "runner"]);
    const names = r.steps.map((s) => s.step);
    assert.ok(names.indexOf("runner boot holder exited before publishing") < names.indexOf("runner not booted by the server, started directly"), names.join(" | "));
  } finally { await w.cleanup(); }
});

test("Bug24: a holder that never publishes is never doubled; the failure names the holder and its state, after the boot max", async () => {
  const w = await world({ serverBootsRunner: false });
  try {
    const clock = fakeClock();
    const lb = lockedBoot(w, clock, { publishAfterMs: Infinity });
    const r = await w.run({ bootTimeoutSec: 120 }, [], { now: clock.now, sleep: lb.sleep, spawnDetached: lb.spawnDetached });
    assert.equal(r.ok, false);
    assert.deepEqual(w.spawned, ["server"], "never a second runner next to a live holder");
    assert.ok(clock.t - lb.b.lockAt >= 180_000, "waited the holder's full boot max");
    const err = r.errors.find((e) => e.startsWith("runner start:"));
    assert.match(err, new RegExp(`runner\\.lock holder pid ${lb.b.holderPid} is alive \\(\\d+s\\) but not healthy: has not published runner\\.json after 180s \\(wedged\\)`));
    assert.deepEqual({ pid: r.runnerHolder.pid, published: r.runnerHolder.published, healthy: r.runnerHolder.healthy }, { pid: lb.b.holderPid, published: false, healthy: false });
  } finally { await w.cleanup(); }
});

// ---- Restart drain (ideas 198 + 186): the restart flow sets the runner drain before the idle wait and clears it after ----

test("drain: a restart sets the runner drain (TTL = wait + stop + margin) before waiting; success ends it with the stopped runner", async () => {
  const w = await world({ running: [1, 0] });
  try {
    const oldPid = w.runner().pid;
    const r = await w.run({});
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    const names = r.steps.map((s) => s.step);
    assert.ok(names.indexOf("drain set") > names.indexOf("marker touched") && names.indexOf("drain set") < names.indexOf("waiting for runner idle"), names.join(" | "));
    const set = w.drainCalls.filter((c) => c.method === "POST");
    assert.deepEqual(set.map((c) => c.pid), [oldPid], "set once, on the runner being restarted");
    assert.equal(set[0].body.ttlMs, (5 + 2 + 120) * 1000, "wait-timeout 5 + stop-timeout 2 + 120 s margin");
    assert.match(set[0].body.reason, /^vs restart pid \d+$/);
    assert.ok(names.includes("drain clear skipped"), "the drained runner was stopped: nothing left to clear");
    assert.equal(w.drainCalls.filter((c) => c.method === "DELETE" && c.pid !== oldPid).length, 0, "never touches the new runner");
    assert.equal(w.runner().drain ?? null, null, "the new runner is not draining");
  } finally { await w.cleanup(); }
});

test("drain: a deferral (failure) clears the drain on the runner it left up; a preflight refusal does too", async () => {
  const w = await world({ running: [0], held: [["rn-suite"]] });
  try {
    const r = await w.run({ waitTimeoutSec: 0.05 });
    assert.equal(r.ok, false);
    assert.ok(r.deferred);
    assert.deepEqual(w.drainCalls.map((c) => c.method), ["POST", "DELETE"]);
    assert.equal(w.runner().drain, null, "drain cleared on the still-running runner");
    const names = r.steps.map((s) => s.step);
    assert.ok(names.indexOf("drain cleared") > names.indexOf("deferred: background work still running"));
    assert.equal(r.steps.find((s) => s.step === "drain cleared").wasActive, true);
  } finally { await w.cleanup(); }
  const w2 = await world({ serveCmd: false });
  try {
    const r = await w2.run({});
    assert.equal(r.ok, false);
    assert.deepEqual(w2.drainCalls.map((c) => c.method), ["POST", "DELETE"]);
    assert.equal(w2.runner().drain, null);
  } finally { await w2.cleanup(); }
});

test("drain: a runner without /drain (404) or --no-wait never fails the restart; dry run sets nothing", async () => {
  const w = await world({ running: [0], supportsDrain: false });
  try {
    const r = await w.run({});
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    const ns = r.steps.find((s) => s.step === "drain not set");
    assert.equal(ns.status, 404);
    assert.match(ns.error, /predates \/drain/);
    assert.deepEqual(w.drainCalls.map((c) => c.method), ["POST"], "no clear for a drain never set");
  } finally { await w.cleanup(); }
  const w2 = await world({ running: [0] });
  try {
    const r = await w2.run({ wait: false });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(w2.drainCalls, [], "nothing to drain without a wait");
    const d = await w2.run({ dryRun: true });
    assert.ok(d.plan.steps.some((x) => /^drain: runner POST \/drain/.test(x)));
    assert.deepEqual(w2.drainCalls, []);
  } finally { await w2.cleanup(); }
});

test("drainTtlMs: wait + stop + 120 s, floored at 1 s, capped at the runner's 2 h ceiling", () => {
  assert.equal(drainTtlMs({ waitTimeoutSec: 600, stopTimeoutSec: 30 }), 750_000);
  assert.equal(drainTtlMs({ waitTimeoutSec: 0, stopTimeoutSec: 0 }), 120_000);
  assert.equal(drainTtlMs({ waitTimeoutSec: 99_999, stopTimeoutSec: 30 }), 2 * 3600_000);
});

// Real Runner + real runner HTTP server + the real restart flow's /drain calls against it (only the provider is fake).
test("drain end to end: the restart's POST/DELETE against a real runner server set and clear Runner.drainState and /health", async () => {
  const runner = new Runner({ dir: rsDir(), adapters: { claude: { canPark: true, start() { return { send() {}, cancel() {}, kill() {} }; } } } });
  const srv = createRunnerServer(runner, { token: "t0k", hash: "h" });
  const port = await listen(srv);
  try {
    const auth = { authorization: "Bearer t0k" };
    const set = await httpCall(`http://127.0.0.1:${port}/drain`, { method: "POST", headers: auth, body: { ttlMs: 60_000, reason: "vs restart pid 1" } });
    assert.equal(set.status, 200);
    assert.equal(runner.drainState().reason, "vs restart pid 1");
    const h = await httpCall(`http://127.0.0.1:${port}/health`, { headers: auth });
    assert.equal(h.body.drain.reason, "vs restart pid 1");
    assert.ok(h.body.drain.until > Date.now());
    const del = await httpCall(`http://127.0.0.1:${port}/drain`, { method: "DELETE", headers: auth });
    assert.deepEqual([del.status, del.body.cleared], [200, true]);
    assert.equal(runner.drainState(), null);
    assert.equal((await httpCall(`http://127.0.0.1:${port}/health`, { headers: auth })).body.drain, null);
  } finally { runner.shutdown(); await close(srv); }
});

test("server launcher exits early (handoff), server healthy later: success, not 'died during start' (idea-212)", async () => {
  const w = await world();
  try {
    const clock = fakeClock();
    const spawn = (...a) => { w.deps.spawnDetached(...a); return 777001; }; // launcher pid: never alive in the fake table
    const r = await w.run({ bootTimeoutSec: 120 }, [], { now: clock.now, sleep: clock.sleep, spawnDetached: spawn, httpCall: gated(w, clock, 20_000, (u) => u.includes("api/health")) });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.ok(!r.errors.some((e) => /died during start/.test(e)), JSON.stringify(r.errors));
  } finally { await w.cleanup(); }
});

test("server launcher exited and nothing ever healthy: fails at the deadline, not after ~3s", async () => {
  const w = await world();
  try {
    const clock = fakeClock(); const t0 = clock.t;
    const spawn = (...a) => { w.deps.spawnDetached(...a); return 777002; };
    const r = await w.run({ bootTimeoutSec: 30, serverBootMs: 30_000 }, [], { now: clock.now, sleep: clock.sleep, spawnDetached: spawn, listenerPid: (p) => (w.spawned.length ? null : w.deps.listenerPid(p)), httpCall: gated(w, clock, Infinity, (u) => u.includes("api/health")) });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /server start: not healthy after 30s/.test(e)), JSON.stringify(r.errors));
    assert.ok(clock.t - t0 >= 30_000, "waited the full window before failing");
  } finally { await w.cleanup(); }
});

test("adopted listener crashes mid-boot: 'died during start' well before the deadline, server.pid rewritten (Bug20 H1/M1)", async () => {
  const w = await world();
  try {
    const clock = fakeClock(); const t0 = clock.t;
    const spawn = (...a) => { w.deps.spawnDetached(...a); return 777003; }; // launcher: dead from the start
    let adopted = null; let crashed = false;
    const lp = (p) => {
      if (!w.spawned.length) return w.deps.listenerPid(p);
      if (crashed) return null;
      adopted = adopted ?? 888001; w.alive.add(adopted); return adopted;
    };
    const r = await w.run({ bootTimeoutSec: 120 }, [], {
      now: clock.now, spawnDetached: spawn, listenerPid: lp,
      sleep: async (ms) => { await clock.sleep(ms); if (adopted && !crashed && clock.t > t0 + 15_000) { crashed = true; w.alive.delete(adopted); } },
      httpCall: gated(w, clock, Infinity, (u) => u.includes("api/health")),
    });
    assert.equal(r.ok, false);
    assert.ok(r.errors.some((e) => /server start: server process 888001 died during start/.test(e)), JSON.stringify(r.errors));
    assert.ok(clock.t - t0 < 120_000, "did not wait out the deadline");
    assert.equal(readFileSync(path.join(w.configDir, "server.pid"), "utf8"), "888001");
  } finally { await w.cleanup(); }
});

// idea-215: the restart script passes the runner's RAW /agents?full=1 records (identity under meta.labels). holderLeads must
// normalise them (they used to read as label-less workers: "no live lead in vibesquad/vibesquad") and prefer the spawner.
test("holderLeads: raw runner records resolve the lane lead; the holder's vs.parent lead wins; a dead parent falls back to team+lane", async () => {
  const { holderLeads } = await import("../server/restart-coord.mjs");
  const teams = [{ id: "vs", name: "VS", paths: ["vs"], lanes: [{ id: "vs", name: "VS", paths: ["vs"] }, { id: "bug", name: "Bug", paths: ["vs"] }] }];
  const raw = (id, labels, over = {}) => ({ id, provider: "claude", status: "idle", cwd: "C:/wt/vs/unit-x", meta: { title: id, labels }, ...over });
  const agents = [
    raw("rn-hub", { team: "vs", lane: "vs", role: "lead" }),
    raw("rn-bug", { team: "vs", lane: "bug", role: "lead" }),
    raw("rn-w", { team: "vs", lane: "bug", role: "worker", "vs.parent": "rn-bug" }),
    raw("rn-w2", { team: "vs", lane: "bug", role: "worker", "vs.parent": "rn-gone" }),
  ];
  const r = holderLeads(["rn-w", "rn-w2"], agents, teams);
  assert.deepEqual(r.unresolved, []);
  assert.deepEqual(r.leads.map((l) => [l.leadId, l.lane, l.heldAgents]), [["rn-bug", "bug", ["rn-w", "rn-w2"]]]);
  // parent is a live lead of the holder's lane even if another lead would sort first
  const two = [...agents, raw("rn-bug2", { team: "vs", lane: "bug", role: "lead" }, { createdAt: Date.now() + 1000 })];
  assert.equal(holderLeads(["rn-w"], two, teams).leads[0].leadId, "rn-bug");
  // a vs.parent that is an in-list former-lead (handed off) is not a lead: fall back to the live team+lane lead
  const old = [...agents, raw("rn-old", { team: "vs", lane: "bug", role: "former-lead" }), raw("rn-w3", { team: "vs", lane: "bug", role: "worker", "vs.parent": "rn-old" })];
  const rf = holderLeads(["rn-w3"], old, teams);
  assert.deepEqual(rf.unresolved, []);
  assert.deepEqual(rf.leads.map((l) => l.leadId), ["rn-bug"]);
});

test("launcher hands off and server is healthy within the 3s guard: server.pid still adopts the listener (idea-217)", async () => {
  const w = await world();
  try {
    const clock = fakeClock();
    const spawn = (...a) => { w.deps.spawnDetached(...a); return 777004; }; // launcher pid: not alive
    const lp = (p) => { if (!w.spawned.length) return w.deps.listenerPid(p); w.alive.add(888004); return 888004; };
    const r = await w.run({ bootTimeoutSec: 120 }, [], { now: clock.now, sleep: clock.sleep, spawnDetached: spawn, listenerPid: lp, httpCall: gated(w, clock, 0, (u) => u.includes("api/health")) });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(readFileSync(path.join(w.configDir, "server.pid"), "utf8"), "888004");
  } finally { await w.cleanup(); }
});

test("idea-367: dry run prints 'alive, identity unknown' (not 'not running') for a runner whose identity cannot be confirmed", async () => {
  const w = await world({ running: [0], runnerInfo: unreadable });
  try {
    const old = w.runner();
    await close(old.srv); // alive pid, cmdline hidden, /health refused: identity unknown
    const r = await w.run({ dryRun: true });
    assert.equal(r.plan.detected.runner.identity, "unknown");
    const text = r.plan.steps.join(" | ");
    assert.match(text, new RegExp(`runner pid ${old.pid} alive, identity unknown`));
    assert.doesNotMatch(text, /runner not running/);
  } finally { await w.cleanup(); }
});

test("readLiveServerPid: stale/foreign/garbage pid file is ignored and removed; live node pid kept (idea-373)", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "vs-pidfile-"));
  const f = path.join(dir, "server.pid");
  try {
    writeFileSync(f, "4242");
    assert.equal(readLiveServerPid(f, { info: () => null }), null, "dead pid ignored");
    assert.equal(existsSync(f), false, "dead pid file deleted");
    writeFileSync(f, "4242");
    assert.equal(readLiveServerPid(f, { info: (p) => ({ pid: p, ppid: 1, cmd: "C:/Windows/notepad.exe foo" }) }), null, "reused pid (not node) ignored");
    assert.equal(existsSync(f), false);
    writeFileSync(f, "not-a-pid");
    assert.equal(readLiveServerPid(f, { info: () => { throw new Error("must not query"); } }), null, "garbage ignored");
    assert.equal(existsSync(f), false);
    writeFileSync(f, "4242");
    assert.equal(readLiveServerPid(f, { info: (p) => ({ pid: p, ppid: 1, cmd: "C:/Program Files/nodejs/node.exe server/serve.mjs" }) }), 4242, "live node pid kept");
    assert.equal(existsSync(f), true, "live pid file kept");
    assert.equal(readLiveServerPid(f, { info: (p) => ({ pid: p, ppid: null, cmd: "", unknown: true }) }), 4242, "unknown identity kept");
    assert.equal(existsSync(f), true);
    assert.equal(readLiveServerPid(path.join(dir, "missing.pid")), null, "no file is fine");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---- forge-host R (idea-649): relaunch through the systemd user unit. A fake systemctl only: the real one is never called. ----
const CG = "/user.slice/user-1000.slice/user@1000.service/app.slice";
/**
 * Fake `systemctl --user` over a world(): show/start/stop on one unit. `inCgroup`: the live server's /proc cgroup names the unit.
 * `unitPort`: the unit's VIBESQUAD_PORT (default: the world's server port). start: boots the stub server as MainPID (unless startFails
 * or neverHealthy); stop: stops the MainPID server. Every call is recorded in sd.calls. KillMode defaults to process (the forge unit),
 * WorkingDirectory to the world's runtime dir (no mismatch warning), EnvironmentFiles to none.
 */
const FAKE_LIVE_HOME = "/fake/vibesquad-live-home";
function fakeSystemd(w, { unit = "vibesquad", active = false, enabled = true, mainIsServer = false, inCgroup = true, unitPort = null, startFails = false, neverHealthy = false, startRunnerEnv = "1", killMode = "process", workingDirectory = null, environmentFiles = "", unitHome = FAKE_LIVE_HOME } = {}) {
  const st = { active, mainPid: mainIsServer ? w.serverPid() : 0 };
  const port = unitPort ?? w.opts().port;
  const sd = {
    calls: [],
    cgroupCalls: [],
    st,
    ctl: (args) => {
      sd.calls.push(args.join(" "));
      const [verb, name] = args;
      if (name !== `${unit}.service`) return { status: 5, stdout: "", stderr: `Unit ${name} not found.` };
      if (verb === "show") {
        const homeEnv = unitHome ? ` VIBESQUAD_HOME=${unitHome}` : "";
        const lines = [`LoadState=loaded`, `ActiveState=${st.active ? "active" : "inactive"}`, `SubState=${st.active ? "running" : "dead"}`, `UnitFileState=${enabled ? "enabled" : "disabled"}`,
          `MainPID=${st.mainPid}`, `ControlGroup=${CG}/${unit}.service`, `Environment=PATH=/usr/bin VIBESQUAD_PORT=${port} VIBESQUAD_START_RUNNER=${startRunnerEnv}${homeEnv} GODOT_4_7=/opt/godot`,
          `EnvironmentFiles=${environmentFiles}`, `WorkingDirectory=${workingDirectory ?? w.tmp}`, `KillMode=${killMode}`];
        return { status: 0, stdout: lines.join("\n") + "\n", stderr: "" };
      }
      if (verb === "start") {
        if (startFails) return { status: 1, stdout: "", stderr: "Failed to start vibesquad.service: Unit is masked." };
        st.active = true;
        st.mainPid = neverHealthy ? 7777 : w.bootServer();
        if (neverHealthy) w.alive.add(7777);
        return { status: 0, stdout: "", stderr: "" };
      }
      if (verb === "stop") {
        if (st.mainPid === w.serverPid() && w.alive.has(st.mainPid)) w.stopServer();
        if (st.mainPid === 7777) w.alive.delete(7777);
        st.active = false; st.mainPid = 0;
        return { status: 0, stdout: "", stderr: "" };
      }
      return { status: 1, stdout: "", stderr: `unexpected verb ${verb}` };
    },
    cgroup: (pid) => { sd.cgroupCalls.push(pid); return inCgroup && pid === w.serverPid() ? `0::${CG}/${unit}.service\n` : `0::/user.slice/user-1000.slice/session-3.scope\n`; },
  };
  return sd;
}
const sysRun = (w, sd, extra = {}, logs = [], over = {}) => {
  const liveEnv = { PATH: process.env.PATH, VIBESQUAD_HOME: FAKE_LIVE_HOME, VIBESQUAD_DESKTOP_CONFIG_DIR: w.configDir, ...(w.envExtra ?? {}) };
  const procEnv = (pid) => (w.alive.has(pid) ? { VIBESQUAD_HOME: FAKE_LIVE_HOME } : null);
  return w.run({ vsHome: FAKE_LIVE_HOME, ...extra }, logs, { platform: "linux", systemd: sd, procEnv, ...over }, liveEnv);
};

test("systemd R: active unit owns the server -> systemctl stop + start (no SIGTERM, no detached spawn); relaunch recorded", async () => {
  const w = await world();
  try {
    const sd = fakeSystemd(w, { active: true, mainIsServer: true });
    const oldServer = w.serverPid();
    const logs = [];
    const r = await sysRun(w, sd, {}, logs);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(sd.calls.filter((c) => !c.startsWith("show")), ["stop vibesquad.service", "start vibesquad.service"]);
    assert.ok(!w.calls.includes(`term ${oldServer}`), "the unit's MainPID is not SIGTERMed (serve.mjs exits 128 -> Restart=on-failure)");
    assert.deepEqual(w.spawned, [], "no detached server or runner: the unit's server boots the runner");
    assert.equal(r.relaunch.mode, "systemd");
    assert.equal(r.relaunch.detection.use, true);
    assert.match(r.relaunch.detection.reason, /MainPID/);
    assert.deepEqual(r.relaunch.after, { activeState: "active", mainPid: w.serverPid(), listenerPid: w.serverPid(), mainIsListener: true });
    const names = r.steps.map((s) => s.step);
    for (const n of ["server stop via systemd", "server stopped gracefully", "server started via systemd", "server healthy", "systemd unit after start", "verified"]) assert.ok(names.includes(n), `${n} in ${names.join(" | ")}`);
    assert.equal(readFileSync(path.join(w.configDir, "server.pid"), "utf8"), String(w.serverPid()), "server.pid = the unit MainPID");
    const saved = JSON.parse(readFileSync(r.resultFile, "utf8"));
    assert.equal(saved.relaunch.mode, "systemd", "the result file records the relaunch mode");
    assert.deepEqual(r.resumedAgents.map((a) => a.id), ["rn-busy"]);
  } finally { await w.cleanup(); }
});

test("systemd R: orphaned state (unit inactive, not enabled, server detached in its cgroup) -> SIGTERM the orphan, systemctl start re-adopts", async () => {
  const w = await world();
  try {
    const sd = fakeSystemd(w, { active: false, enabled: false, inCgroup: true });
    const orphan = w.serverPid();
    const r = await sysRun(w, sd);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(r.relaunch.detection.evidence, ["server pid in unit cgroup (orphaned: not the MainPID)"], "the cgroup alone decides");
    assert.ok(w.calls.includes(`term ${orphan}`), "the orphan is not the MainPID: plain SIGTERM");
    assert.deepEqual(sd.calls.filter((c) => !c.startsWith("show")), ["start vibesquad.service"], "no systemctl stop of an inactive unit");
    assert.deepEqual(w.spawned, []);
    assert.equal(r.relaunch.mode, "systemd");
    assert.equal(r.relaunch.after.mainIsListener, true);
    assert.equal(sd.st.active, true);
  } finally { await w.cleanup(); }
});

test("systemd R: enabled unit with the server down -> systemctl start (the declared owner of the port)", async () => {
  const w = await world();
  try {
    w.stopServer();
    const sd = fakeSystemd(w, { active: false, enabled: true, inCgroup: false });
    const r = await sysRun(w, sd);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(r.relaunch.detection.evidence, ["unit enabled"]);
    assert.equal(r.relaunch.mode, "systemd");
    assert.deepEqual(w.spawned, []);
  } finally { await w.cleanup(); }
});

test("systemd R: not detected (unit inactive + disabled, server outside its cgroup; or another port; or VIBESQUAD_SYSTEMD_UNIT=off) -> detached launch, systemctl only queried", async () => {
  for (const [label, sdOpts, envExtra, reason] of [
    ["not the unit's", { active: false, enabled: false, inCgroup: false }, {}, /neither active nor enabled/],
    ["other port", { active: true, enabled: true, inCgroup: true, unitPort: 1 }, {}, /serves port 1, this restart is for port/],
  ]) {
    const w = await world({ envExtra });
    try {
      const sd = fakeSystemd(w, sdOpts);
      const r = await sysRun(w, sd);
      assert.equal(r.ok, true, `${label}: ${JSON.stringify(r.errors)}`);
      assert.deepEqual(sd.calls.filter((c) => !c.startsWith("show")), [], `${label}: no start/stop`);
      assert.deepEqual(w.spawned, ["server"], `${label}: the detached launch`);
      assert.equal(r.relaunch.mode, "detached", label);
      assert.equal(r.relaunch.detection.use, false, label);
      assert.match(r.relaunch.detection.reason, reason, label);
    } finally { await w.cleanup(); }
  }
  const w = await world({ envExtra: { VIBESQUAD_SYSTEMD_UNIT: "off" } });
  try {
    const sd = fakeSystemd(w, { active: true, mainIsServer: true });
    const r = await sysRun(w, sd);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(sd.calls, [], "disabled: systemctl never called");
    assert.deepEqual(w.spawned, ["server"]);
    assert.equal(r.relaunch.mode, "detached");
    assert.match(r.relaunch.detection.reason, /disabled by VIBESQUAD_SYSTEMD_UNIT=off/);
  } finally { await w.cleanup(); }
});

test("systemd R: VIBESQUAD_SYSTEMD_UNIT names another unit -> that unit is queried, stopped and started", async () => {
  const w = await world({ envExtra: { VIBESQUAD_SYSTEMD_UNIT: "vs-forge.service" } });
  try {
    const sd = fakeSystemd(w, { unit: "vs-forge", active: true, mainIsServer: true });
    const r = await sysRun(w, sd);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.relaunch.unit, "vs-forge");
    assert.deepEqual(sd.calls.filter((c) => !c.startsWith("show")), ["stop vs-forge.service", "start vs-forge.service"]);
    assert.ok(sd.calls.every((c) => c.includes("vs-forge.service")));
  } finally { await w.cleanup(); }
});

test("systemd R: systemctl start fails -> loud detached fallback, the server is not left down", async () => {
  const w = await world();
  try {
    const sd = fakeSystemd(w, { active: true, mainIsServer: true, startFails: true });
    const logs = [];
    const r = await sysRun(w, sd, {}, logs);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(w.spawned, ["server"], "fell back to the detached launch");
    assert.equal(r.relaunch.mode, "detached-fallback");
    assert.match(r.relaunch.fallback.what, /systemctl --user start vibesquad\.service failed/);
    assert.match(r.relaunch.fallback.error, /masked/);
    assert.ok(r.steps.some((s) => s.step === "SYSTEMD RELAUNCH FAILED, detached fallback"));
    assert.ok(logs.some((l) => /^WARNING: .*NOT supervised by vibesquad\.service.*Re-adopt vibesquad\.service/.test(l)), logs.join("\n"));
    assert.equal(r.warnings.length, 1);
    assert.ok(r.steps.some((s) => s.step === "server healthy"));
    assert.equal(JSON.parse(readFileSync(r.resultFile, "utf8")).relaunch.mode, "detached-fallback");
  } finally { await w.cleanup(); }
});

test("systemd R: unit started but its server never answers -> unit stopped, detached fallback, restart still succeeds", async () => {
  const w = await world();
  try {
    const sd = fakeSystemd(w, { active: false, enabled: true, inCgroup: true, neverHealthy: true });
    const logs = [];
    const r = await sysRun(w, sd, { serverBootMs: 200 }, logs);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(sd.calls.filter((c) => !c.startsWith("show")), ["start vibesquad.service", "stop vibesquad.service"]);
    assert.deepEqual(w.spawned, ["server"]);
    assert.equal(r.relaunch.mode, "detached-fallback");
    assert.match(r.relaunch.fallback.what, /not healthy after|died during start/);
    assert.equal(r.relaunch.fallback.unitStop, "ok");
    assert.ok(logs.some((l) => l.startsWith("WARNING: ")));
  } finally { await w.cleanup(); }
});

test("systemd 666 L1: systemctl stop fails while the unit still runs the server (or show fails too) -> abort: no SIGTERM/SIGKILL, no start, one server", async () => {
  for (const showFailsAtStop of [false, true]) {
    const w = await world();
    try {
      const sd = fakeSystemd(w, { active: true, mainIsServer: true });
      const ctl = sd.ctl;
      let shows = 0;
      sd.ctl = (args) => {
        if (args[0] === "stop") { sd.calls.push(args.join(" ")); return { status: 1, stdout: "", stderr: "Access denied" }; }
        if (args[0] === "show" && showFailsAtStop && ++shows > 1) { sd.calls.push(args.join(" ")); return { status: 1, stdout: "", stderr: "Failed to connect to bus" }; }
        return ctl(args);
      };
      const oldServer = w.serverPid();
      const r = await sysRun(w, sd);
      assert.equal(r.ok, false, `showFailsAtStop=${showFailsAtStop}`);
      assert.match(r.errors.join("\n"), /server stop: systemctl --user stop vibesquad\.service failed \(Access denied\).*MainPID.*Restart= would start it again.*nothing was signalled.*still up \(pid \d+, under vibesquad\.service\)/);
      assert.ok(r.steps.some((s) => s.step === "SYSTEMCTL STOP FAILED, not signalling the unit MainPID" && /Access denied/.test(s.error)), r.steps.map((s) => s.step).join(" | "));
      assert.ok(!w.calls.includes(`term ${oldServer}`), "no SIGTERM of the unit MainPID");
      assert.deepEqual(w.hardKills.filter((p) => p === oldServer), [], "no SIGKILL of the unit MainPID");
      assert.deepEqual(sd.calls.filter((c) => !c.startsWith("show")), ["stop vibesquad.service"], "no systemctl start");
      assert.ok(!w.spawned.includes("server"), "no detached server");
      assert.ok(w.alive.has(oldServer), "the unit's server is left running: one server");
      assert.equal(existsSync(path.join(w.configDir, "server.restarting")), false, "marker cleared");
    } finally { await w.cleanup(); }
  }
});

test("systemd 666 L1: systemctl stop exits nonzero but the stop took effect (unit inactive, pid gone) -> go on: systemctl start, no SIGTERM", async () => {
  const w = await world();
  try {
    const sd = fakeSystemd(w, { active: true, mainIsServer: true });
    const ctl = sd.ctl;
    sd.ctl = (args) => (args[0] === "stop" ? (ctl(args), { status: 1, stdout: "", stderr: "Job for vibesquad.service canceled." }) : ctl(args));
    const oldServer = w.serverPid();
    const r = await sysRun(w, sd);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.ok(r.steps.some((s) => s.step === "server stop via systemd (systemctl reported a failure, unit now inactive)" && /inactive\/dead, MainPID 0/.test(s.state)));
    assert.ok(!w.calls.includes(`term ${oldServer}`));
    assert.deepEqual(sd.calls.filter((c) => !c.startsWith("show")), ["stop vibesquad.service", "start vibesquad.service"]);
    assert.equal(r.relaunch.mode, "systemd");
  } finally { await w.cleanup(); }
});

test("systemd R: win32 is untouched (systemctl never called, detached launch, no relaunch record); no systemd deps = unchanged too", async () => {
  const w = await world();
  try {
    const sd = fakeSystemd(w, { active: true, mainIsServer: true });
    const r = await sysRun(w, sd, {}, [], { platform: "win32" });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(sd.calls, []);
    assert.deepEqual(sd.cgroupCalls, []);
    assert.deepEqual(w.spawned, ["server"]);
    assert.equal("relaunch" in r, false);
    assert.equal("warnings" in r, false);
  } finally { await w.cleanup(); }
  const w2 = await world();
  try {
    const r = await w2.run({}); // the default deps carry no systemctl: tests and importers never reach the real one
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal("relaunch" in r, false);
    assert.deepEqual(w2.spawned, ["server"]);
  } finally { await w2.cleanup(); }
});

test("systemd R: dry run shows the detection and the systemctl start plan", async () => {
  const w = await world();
  try {
    const sd = fakeSystemd(w, { active: false, enabled: true, inCgroup: true });
    const r = await sysRun(w, sd, { dryRun: true });
    assert.equal(r.ok, true);
    assert.equal(r.plan.detected.systemd.use, true);
    assert.equal(r.plan.detected.systemd.workingDirectory, w.tmp, "the unit WorkingDirectory, as systemctl show prints it");
    assert.equal(r.plan.detected.systemd.killMode, "process");
    assert.deepEqual(r.plan.detected.systemd.warnings, []);
    assert.ok(r.plan.steps.some((s) => /^start server: systemctl --user start vibesquad /.test(s)), r.plan.steps.join("\n"));
    assert.deepEqual(sd.calls.filter((c) => !c.startsWith("show")), [], "a dry run only queries");
  } finally { await w.cleanup(); }
});

test("systemd R helpers: unit name, cgroup match (v1/v2, Delegate sub-cgroup), start-runner flag, systemctlUser env", () => {
  assert.deepEqual(systemdUnitName({}), { unit: "vibesquad" });
  assert.deepEqual(systemdUnitName({ VIBESQUAD_SYSTEMD_UNIT: " vs-x.service " }), { unit: "vs-x" });
  assert.equal(systemdUnitName({ VIBESQUAD_SYSTEMD_UNIT: "none" }).unit, null);
  assert.equal(systemdUnitName({ VIBESQUAD_SYSTEMD_UNIT: "a b;rm" }).unit, null);
  assert.equal(systemdUnitName({ VIBESQUAD_SYSTEMD_UNIT: "--now" }).unit, null);
  assert.equal(inUnitCgroup(`0::${CG}/vibesquad.service\n`, "vibesquad"), true);
  assert.equal(inUnitCgroup(`0::${CG}/vibesquad.service/payload\n`, "vibesquad"), true, "Delegate=yes sub-cgroup");
  assert.equal(inUnitCgroup(`12:pids:/x\n1:name=systemd:${CG}/vibesquad.service\n`, "vibesquad"), true, "cgroup v1");
  assert.equal(inUnitCgroup(`0::${CG}/vibesquad-dev.service\n`, "vibesquad"), false);
  assert.equal(inUnitCgroup(`0::/user.slice/session-3.scope\n`, "vibesquad"), false);
  assert.equal(inUnitCgroup(null, "vibesquad"), false);
  const show = (envLine, extra = "") => ({ ctl: () => ({ status: 0, stdout: `LoadState=loaded\nActiveState=active\nUnitFileState=enabled\nMainPID=9\nControlGroup=${CG}/vibesquad.service\nEnvironment=${envLine}\nKillMode=process\n${extra}`, stderr: "" }), cgroup: () => "" });
  assert.equal(detectSystemd({ port: 4180, serverPid: 9, env: {}, platform: "linux", sd: show("A=1") }).use, true, "no VIBESQUAD_PORT in the unit -> 4180");
  assert.equal(detectSystemd({ port: 4180, serverPid: 9, env: {}, platform: "linux", sd: show("VIBESQUAD_START_RUNNER=0") }).serverStartsRunner, false);
  assert.equal(detectSystemd({ port: 4180, serverPid: 9, env: {}, platform: "linux", sd: show('"X=a b" VIBESQUAD_PORT=4181') }).use, false);
  assert.equal(detectSystemd({ port: 4180, serverPid: 9, env: {}, platform: "linux", sd: { ctl: () => ({ status: 1, stdout: "", stderr: "Failed to connect to bus" }), cgroup: () => "" } }).reason, "systemctl --user show vibesquad: Failed to connect to bus");
  assert.equal(detectSystemd({ port: 4180, serverPid: 9, env: {}, platform: "linux", sd: { ctl: () => ({ status: 0, stdout: "LoadState=not-found\n", stderr: "" }), cgroup: () => "" } }).use, false);
  assert.equal(detectSystemd({ port: 4180, serverPid: 9, env: {}, platform: "win32", sd: show("") }), null);
  assert.equal(detectSystemd({ port: 4180, serverPid: 9, env: {}, platform: "linux", sd: null }), null);
  let seen = null;
  const out = systemctlUser(["show", "vibesquad.service"], { env: { VS_AGENT_ID: "rn-x", VS_AGENT_TOKEN: "t", HOME: "/h" }, uid: 1000, run: (cmd, args, o) => { seen = { cmd, args, env: o.env }; return { status: 0, stdout: "ok\n", stderr: "" }; } });
  assert.deepEqual(out, { status: 0, stdout: "ok\n", stderr: "" });
  assert.equal(seen.cmd, "systemctl");
  assert.deepEqual(seen.args, ["--user", "show", "vibesquad.service"]);
  assert.equal(seen.env.XDG_RUNTIME_DIR, "/run/user/1000");
  assert.equal(seen.env.VS_AGENT_ID, undefined, "never as an agent (X1b)");
  assert.equal(seen.env.VS_AGENT_TOKEN, undefined);
  assert.equal(systemctlUser(["x"], { env: {}, run: () => { throw new Error("ENOENT"); } }).stderr, "ENOENT");
});

// ---- forge-host R1 review round (M1 KillMode, M2 port before fallback, lows). Fake systemctl only, as above. ----
test("systemd R1 M1: KillMode=control-group and the server is the unit MainPID -> refused before anything is touched", async () => {
  const w = await world();
  try {
    const sd = fakeSystemd(w, { active: true, mainIsServer: true, killMode: "control-group" });
    const server = w.serverPid();
    const runner = w.runner().pid;
    const r = await sysRun(w, sd);
    assert.equal(r.ok, false);
    assert.match(r.errors.join("\n"), /MainPID of vibesquad\.service, which has KillMode=control-group.*Nothing was stopped/);
    assert.deepEqual(sd.calls.filter((c) => !c.startsWith("show")), [], "no systemctl stop/start");
    assert.ok(!w.calls.includes(`term ${server}`), "the MainPID is not SIGTERMed either (that takes the cgroup down too)");
    assert.deepEqual(w.spawned, []);
    assert.equal(w.alive.has(server), true);
    assert.equal(w.alive.has(runner), true, "the runner is not stopped");
    assert.deepEqual(w.shutdownAuth, [], "no runner /shutdown");
    assert.deepEqual(w.drainCalls, [], "no drain set");
    assert.equal(r.relaunch.mode, "refused");
    assert.equal(r.relaunch.detection.use, false);
    assert.ok(!r.steps.some((s) => s.step === "marker touched"));
    // the dry run shows the refusal in the plan
    const dry = await sysRun(w, sd, { dryRun: true });
    assert.ok(dry.plan.steps.some((s) => /^REFUSE: server pid \d+ is the MainPID .*KillMode=control-group/.test(s)), dry.plan.steps.join("\n"));
  } finally { await w.cleanup(); }
});

test("systemd R1 M1: KillMode=control-group with an orphan server (not the MainPID) -> no systemctl stop/start, warned, detached launch", async () => {
  const w = await world();
  try {
    const sd = fakeSystemd(w, { active: false, enabled: true, inCgroup: true, killMode: "control-group" });
    const orphan = w.serverPid();
    const logs = [];
    const r = await sysRun(w, sd, {}, logs);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(sd.calls.filter((c) => !c.startsWith("show")), []);
    assert.ok(w.calls.includes(`term ${orphan}`));
    assert.deepEqual(w.spawned, ["server"]);
    assert.equal(r.relaunch.mode, "detached");
    assert.equal(r.relaunch.detection.use, false);
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /KillMode=control-group.*set KillMode=process.*Re-adopt vibesquad\.service/);
    assert.ok(logs.some((l) => /^WARNING: .*KillMode=control-group/.test(l)));
  } finally { await w.cleanup(); }
});

/** A serve.mjs-looking (or other) process 8888 that holds the port from the unit start on and never answers /api/health. */
function portSquatter(w, sd, { cmd = "node server/serve.mjs" } = {}) {
  const order = [];
  const ctl = sd.ctl;
  sd.ctl = (args) => {
    if (args[0] === "stop") { sd.calls.push(args.join(" ")); return { status: 1, stdout: "", stderr: "Failed to stop vibesquad.service: Connection timed out" }; }
    const out = ctl(args);
    if (args[0] === "start") w.alive.add(8888);
    return out;
  };
  const d = w.deps;
  const depsOver = {
    listenerPid: (port) => (w.alive.has(8888) ? 8888 : d.listenerPid(port)),
    procInfo: (pid) => (pid === 8888 ? (w.alive.has(8888) ? { pid, ppid: 1, cmd } : null) : d.procInfo(pid)),
    termGracefully: (pid) => { order.push(`term ${pid}`); if (pid === 8888) { w.calls.push("term 8888"); w.alive.delete(8888); } else d.termGracefully(pid); },
    spawnDetached: (cmd2, args, o) => { order.push(`spawn ${args.some((a) => /serve\.mjs/.test(a)) ? "server" : "runner"}`); return d.spawnDetached(cmd2, args, o); },
  };
  return { order, depsOver };
}

test("systemd R1 M2: unit never healthy and systemctl stop fails while its serve.mjs holds the port -> SIGTERM it, then the detached fallback", async () => {
  const w = await world();
  try {
    const sd = fakeSystemd(w, { active: false, enabled: true, inCgroup: true, neverHealthy: true });
    const { order, depsOver } = portSquatter(w, sd);
    const r = await sysRun(w, sd, { serverBootMs: 200 }, [], depsOver);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(sd.calls.filter((c) => !c.startsWith("show")), ["start vibesquad.service", "stop vibesquad.service"]);
    const t = order.indexOf("term 8888"); const sp = order.indexOf("spawn server");
    assert.ok(t >= 0 && sp > t, `the port holder is SIGTERMed before the detached spawn: ${order.join(" | ")}`);
    assert.equal(w.alive.has(8888), false);
    assert.equal(r.relaunch.mode, "detached-fallback");
    assert.match(r.relaunch.fallback.unitStop, /^failed \(.*Connection timed out\)$/);
    assert.ok(r.steps.some((s) => s.step === "stopping the unit server before the fallback" && s.pid === 8888 && s.listening === true));
    assert.equal(r.warnings.length, 2, r.warnings.join("\n"));
    assert.match(r.warnings[1], /systemctl --user stop vibesquad\.service failed.*retry its own start/);
  } finally { await w.cleanup(); }
});

test("systemd R1 M2: unit never healthy and a non-serve.mjs process holds the port -> abort, no second server", async () => {
  const w = await world();
  try {
    const sd = fakeSystemd(w, { active: false, enabled: true, inCgroup: true, neverHealthy: true });
    const { order, depsOver } = portSquatter(w, sd, { cmd: "python3 -m http.server" });
    const r = await sysRun(w, sd, { serverBootMs: 200 }, [], depsOver);
    assert.equal(r.ok, false);
    assert.match(r.errors.join("\n"), /pid 8888 on port \d+ is not serve\.mjs.*no fallback possible/);
    assert.ok(!order.includes("term 8888"), "never touched");
    assert.ok(!order.includes("spawn server"), order.join(" | "));
    assert.notEqual(r.relaunch.mode, "detached-fallback");
  } finally { await w.cleanup(); }
});

test("systemd R1 L: systemctl start ok but the MainPID is not the listener -> relaunch.mode systemd-unadopted + a warning", async () => {
  const w = await world();
  try {
    const sd = fakeSystemd(w, { active: true, mainIsServer: true });
    const ctl = sd.ctl;
    sd.ctl = (args) => { const out = ctl(args); if (args[0] === "start") { sd.st.mainPid = 4242; w.alive.add(4242); } return out; };
    const r = await sysRun(w, sd);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.relaunch.mode, "systemd-unadopted");
    assert.equal(r.relaunch.after.mainIsListener, false);
    assert.equal(r.relaunch.after.mainPid, 4242);
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /MainPID 4242 \(active\) is not the listener.*not supervised by the unit.*Re-adopt/);
    assert.equal(JSON.parse(readFileSync(r.resultFile, "utf8")).relaunch.mode, "systemd-unadopted");
  } finally { await w.cleanup(); }
});

test("systemd R1 L: systemctl show fails -> detached launch with a warning; no systemctl binary (ENOENT) -> no warning", async () => {
  for (const [label, stderr, warned] of [["bus", "Failed to connect to bus: No medium found", true], ["enoent", "spawnSync systemctl ENOENT", false]]) {
    const w = await world();
    try {
      const sd = { calls: [], ctl: (args) => { sd.calls.push(args.join(" ")); return { status: null, stdout: "", stderr }; }, cgroup: () => "" };
      const logs = [];
      const r = await sysRun(w, sd, {}, logs);
      assert.equal(r.ok, true, `${label}: ${JSON.stringify(r.errors)}`);
      assert.deepEqual(w.spawned, ["server"], label);
      assert.equal(r.relaunch.mode, "detached", label);
      assert.ok(sd.calls.every((c) => c.startsWith("show")), label);
      if (warned) {
        assert.equal(r.warnings.length, 1, label);
        assert.match(r.warnings[0], /systemctl --user show vibesquad: Failed to connect to bus.*relaunching detached.*Re-adopt vibesquad\.service/);
        assert.ok(logs.some((l) => l.startsWith("WARNING: systemctl --user show vibesquad")));
      } else assert.equal("warnings" in r, false, label);
    } finally { await w.cleanup(); }
  }
});

test("systemd R1 L: unit WorkingDirectory differs from the runtime dir and EnvironmentFiles is set -> warned, still the unit relaunch", async () => {
  const w = await world();
  try {
    const sd = fakeSystemd(w, { active: true, mainIsServer: true, workingDirectory: "/srv/vs", environmentFiles: "/etc/vs.env (ignore_errors=no)" });
    const r = await sysRun(w, sd);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.relaunch.mode, "systemd");
    assert.equal(r.warnings.length, 2, r.warnings.join("\n"));
    assert.match(r.warnings[0], /WorkingDirectory \/srv\/vs differs from the server's runtime dir .*run the code in \/srv\/vs/);
    assert.match(r.warnings[1], /EnvironmentFiles \(\/etc\/vs\.env \(ignore_errors=no\)\).*port \d+ assumed/);
  } finally { await w.cleanup(); }
});

test("systemd R1: the server is back on its own before the start (the unit started again by someone else after our stop) -> already-up, no systemctl start, unit checked", async () => {
  const w = await world({ serverBootsRunner: false });
  try {
    const sd = fakeSystemd(w, { active: true, mainIsServer: true });
    const ctl = sd.ctl;
    // idea-666 L1: a failed stop now aborts, so already-up comes from another start of the unit right after our stop
    sd.ctl = (args) => { const out = ctl(args); if (args[0] === "stop") { sd.st.mainPid = w.bootServer(); sd.st.active = true; } return out; };
    const depsOver = { httpCall: async (url, o) => { if (w.booting) await w.booting; return httpCall(url, o); } };
    const r = await sysRun(w, sd, { runnerBootMs: 300 }, [], depsOver);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.ok(r.steps.some((s) => s.step === "server already up, not starting another"));
    assert.deepEqual(sd.calls.filter((c) => !c.startsWith("show")), ["stop vibesquad.service"], "no systemctl start");
    assert.equal(r.relaunch.mode, "already-up");
    assert.deepEqual(r.relaunch.after, { activeState: "active", mainPid: w.serverPid(), listenerPid: w.serverPid(), mainIsListener: true });
    assert.ok(!w.spawned.includes("server"), "no detached server");
    assert.equal("warnings" in r, false);
  } finally { await w.cleanup(); }
});

test("systemd R1: systemctl start times out (status null) -> unit stopped (cancels the queued job), detached fallback", async () => {
  const w = await world();
  try {
    const sd = fakeSystemd(w, { active: true, mainIsServer: true });
    const ctl = sd.ctl;
    sd.ctl = (args) => (args[0] === "start" ? (sd.calls.push(args.join(" ")), { status: null, stdout: "", stderr: "killed by SIGTERM" }) : ctl(args));
    const r = await sysRun(w, sd);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(sd.calls.filter((c) => !c.startsWith("show")), ["stop vibesquad.service", "start vibesquad.service", "stop vibesquad.service"]);
    assert.deepEqual(w.spawned, ["server"]);
    assert.equal(r.relaunch.mode, "detached-fallback");
    assert.equal(r.relaunch.fallback.status, null);
    assert.equal(r.relaunch.fallback.error, "killed by SIGTERM");
    assert.equal(r.relaunch.fallback.unitStop, "ok");
    assert.equal(r.warnings.length, 1);
  } finally { await w.cleanup(); }
});

test("systemd 666 L2: systemctl start returns no status but the unit did start -> unit server kept (no stop, no detached fallback), warned", async () => {
  const w = await world();
  try {
    const sd = fakeSystemd(w, { active: true, mainIsServer: true });
    const ctl = sd.ctl;
    sd.ctl = (args) => (args[0] === "start" ? (ctl(args), { status: null, stdout: "", stderr: "timed out after 150s" }) : ctl(args));
    const r = await sysRun(w, sd);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(sd.calls.filter((c) => !c.startsWith("show")), ["stop vibesquad.service", "start vibesquad.service"], "the started unit is not stopped");
    assert.deepEqual(w.spawned, [], "no detached server");
    assert.equal(r.relaunch.mode, "systemd");
    assert.equal(r.relaunch.fallback, undefined);
    assert.match(r.relaunch.startNoStatus.kept, /^unit active, MainPID \d+$/);
    assert.equal(r.relaunch.after.mainIsListener, true);
    assert.equal(r.warnings.length, 1, r.warnings.join("\n"));
    assert.match(r.warnings[0], /systemctl --user start vibesquad\.service returned no status \(timed out after 150s\), but unit active.*kept the unit server, no detached fallback/);
    assert.ok(r.steps.some((s) => s.step === "server started via systemd" && s.startStatus === null));
  } finally { await w.cleanup(); }
});

test("systemd 666 L2: systemctl start returns no status, show fails, but a server answers /api/health -> kept as the unit start (listener adopted), no second server", async () => {
  const w = await world({ serverBootsRunner: false });
  try {
    const sd = fakeSystemd(w, { active: true, mainIsServer: true });
    const ctl = sd.ctl;
    let started = false;
    sd.ctl = (args) => {
      if (args[0] === "start") { sd.calls.push(args.join(" ")); w.bootServer(); started = true; return { status: null, stdout: "", stderr: "killed by SIGTERM" }; }
      if (args[0] === "show" && started) { sd.calls.push(args.join(" ")); return { status: 1, stdout: "", stderr: "Failed to connect to bus" }; }
      return ctl(args);
    };
    const depsOver = { httpCall: async (url, o) => { if (w.booting) await w.booting; return httpCall(url, o); } };
    const r = await sysRun(w, sd, { runnerBootMs: 300 }, [], depsOver);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(sd.calls.filter((c) => !c.startsWith("show")), ["stop vibesquad.service", "start vibesquad.service"]);
    assert.deepEqual(w.spawned.filter((x) => x === "server"), [], "no detached server");
    assert.equal(r.relaunch.mode, "systemd");
    assert.match(r.relaunch.startNoStatus.kept, /server answers \/api\/health on port \d+ \(systemctl --user show vibesquad: Failed to connect to bus\)/);
    assert.ok(r.steps.some((s) => s.step === "server started via systemd" && s.pid === w.serverPid()), "the listener is the tracked server pid");
    assert.equal(readFileSync(path.join(w.configDir, "server.pid"), "utf8"), String(w.serverPid()));
    assert.match(r.relaunch.after.error, /Failed to connect to bus/);
  } finally { await w.cleanup(); }
});

test("systemd 666 L2: systemctl start returns no status and a NON-serve.mjs process answers /api/health -> not adopted, warned; the fallback refuses the taken port: abort, no second server", async () => {
  const w = await world();
  try {
    const sd = fakeSystemd(w, { active: true, mainIsServer: true });
    const ctl = sd.ctl;
    let started = false;
    sd.ctl = (args) => {
      if (args[0] === "start") { sd.calls.push(args.join(" ")); started = true; w.alive.add(8888); return { status: null, stdout: "", stderr: "timed out after 150s" }; }
      if (args[0] === "show" && started) { sd.calls.push(args.join(" ")); return { status: 1, stdout: "", stderr: "Failed to connect to bus" }; }
      return ctl(args);
    };
    const d = w.deps;
    const depsOver = {
      // a foreign process (pid 8888, not serve.mjs) took the port and answers /api/health with 200
      httpCall: async (url, o) => (started && /\/api\/health$/.test(url) ? { status: 200, body: { ok: true } } : httpCall(url, o)),
      listenerPid: (port) => (w.alive.has(8888) ? 8888 : d.listenerPid(port)),
      procInfo: (pid) => (pid === 8888 ? (w.alive.has(8888) ? { pid, ppid: 1, cmd: "python3 -m http.server" } : null) : d.procInfo(pid)),
      termGracefully: (pid) => { if (pid === 8888) throw new Error("the foreign listener must never be signalled"); d.termGracefully(pid); },
    };
    const r = await sysRun(w, sd, {}, [], depsOver);
    assert.equal(r.ok, false);
    assert.ok(r.warnings.some((x) => /returned no status \(timed out after 150s\) and port \d+ answers \/api\/health, but .*8888.*not adopted as the unit server/.test(x)), r.warnings.join("\n"));
    assert.match(r.errors.join("\n"), /server start: systemctl --user start vibesquad\.service failed; .*8888.*port \d+ is taken, no fallback possible/);
    assert.notEqual(r.relaunch.mode, "systemd", "the foreign listener is not recorded as the unit start");
    assert.equal(r.relaunch.startNoStatus, undefined);
    assert.deepEqual(w.spawned.filter((x) => x === "server"), [], "no detached server");
    assert.ok(w.alive.has(8888), "the foreign listener is left alone");
    assert.ok(!existsSync(path.join(w.configDir, "server.pid")) || readFileSync(path.join(w.configDir, "server.pid"), "utf8") !== "8888", "8888 never written as server.pid");
  } finally { await w.cleanup(); }
});

test("systemd 666 nit: stop/start go through ctlAsync (off the event loop) with the marker refreshed right before and after each call", async () => {
  const w = await world();
  try {
    const sd = fakeSystemd(w, { active: true, mainIsServer: true });
    const ctl = sd.ctl;
    const marker = path.join(w.configDir, "server.restarting");
    const ageAt = () => (existsSync(marker) ? Date.now() - statSync(marker).mtimeMs : null);
    const syncLong = []; const asyncCalls = []; const agesIn = []; const agesAfter = [];
    // Age the marker by 200s (past the desktop's 120s window) before every show and at the end of every long call (it blocked
    // that long); the long call must start, and the next show must see, a fresh marker.
    const age = () => { if (existsSync(marker)) { const old = new Date(Date.now() - 200000); utimesSync(marker, old, old); } };
    let checkNext = false;
    sd.ctl = (args) => {
      if (args[0] !== "show") syncLong.push(args.join(" "));
      if (args[0] === "show") { if (checkNext) { agesAfter.push(ageAt()); checkNext = false; } age(); }
      return ctl(args);
    };
    sd.ctlAsync = async (args) => {
      asyncCalls.push(args.join(" "));
      agesIn.push(ageAt());
      await new Promise((res) => setTimeout(res, 5)); // the event loop keeps running while systemctl blocks
      const out = ctl(args);
      age(); checkNext = true;
      return out;
    };
    const r = await sysRun(w, sd);
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.deepEqual(asyncCalls, ["stop vibesquad.service", "start vibesquad.service"]);
    assert.deepEqual(syncLong, [], "no stop/start through the blocking ctl");
    assert.equal(agesIn.length, 2);
    for (const a of agesIn) assert.ok(a != null && a < 5000, `marker fresh when the call starts (age ${a} ms)`);
    assert.ok(agesAfter.length >= 1);
    for (const a of agesAfter) assert.ok(a != null && a < 5000, `marker fresh right after the call (age ${a} ms)`);
    assert.equal(r.relaunch.mode, "systemd");
    assert.equal(typeof realSystemd({}).ctlAsync, "function", "the CLI wiring has the async path");
  } finally { await w.cleanup(); }
});

test("systemd 666 nit: systemctlUserAsync: async, agent env stripped, user bus defaulted, timeout and spawn errors -> status null", async () => {
  const { EventEmitter } = await import("node:events");
  const fakeChild = () => { const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter(); c.killed = []; c.kill = (sig) => { c.killed.push(sig); }; return c; };
  let seen = null; let child = null;
  const p = systemctlUserAsync(["stop", "vibesquad.service"], { env: { VS_AGENT_ID: "rn-x", VS_AGENT_TOKEN: "t", HOME: "/h" }, uid: 1000, spawnFn: (cmd, args, o) => { seen = { cmd, args, env: o.env }; child = fakeChild(); return child; } });
  assert.ok(p instanceof Promise);
  let settled = false; p.then(() => { settled = true; });
  await new Promise((res) => setImmediate(res));
  assert.equal(settled, false, "pending until systemctl exits: the caller's event loop is free meanwhile");
  child.stdout.emit("data", "out\n"); child.stderr.emit("data", " warn \n"); child.emit("close", 0, null);
  assert.deepEqual(await p, { status: 0, stdout: "out\n", stderr: "warn" });
  assert.equal(seen.cmd, "systemctl");
  assert.deepEqual(seen.args, ["--user", "stop", "vibesquad.service"]);
  assert.equal(seen.env.VS_AGENT_ID, undefined);
  assert.equal(seen.env.VS_AGENT_TOKEN, undefined);
  assert.equal(seen.env.XDG_RUNTIME_DIR, "/run/user/1000");
  let hung = null;
  const t = await systemctlUserAsync(["start", "x.service"], { env: {}, uid: null, timeoutMs: 20, spawnFn: () => (hung = fakeChild()) });
  assert.equal(t.status, null);
  assert.match(t.stderr, /timed out after 0s/);
  assert.deepEqual(hung.killed, ["SIGTERM"]);
  const k = systemctlUserAsync(["start", "x.service"], { env: {}, spawnFn: () => (child = fakeChild()) });
  child.emit("close", null, "SIGKILL");
  assert.deepEqual(await k, { status: null, stdout: "", stderr: "killed by SIGKILL" });
  const e = systemctlUserAsync(["start", "x.service"], { env: {}, spawnFn: () => (child = fakeChild()) });
  child.emit("error", new Error("spawn systemctl ENOENT"));
  assert.deepEqual(await e, { status: null, stdout: "", stderr: "spawn systemctl ENOENT" });
  assert.deepEqual(await systemctlUserAsync(["x"], { env: {}, spawnFn: () => { throw new Error("EPERM"); } }), { status: null, stdout: "", stderr: "EPERM" });
});

test("systemd R1 helpers: KillMode gate (unset = control-group), refuse only for the MainPID, Linux only, ENOENT quiet", () => {
  const show = (extra, mainPid = 9) => ({ ctl: () => ({ status: 0, stdout: `LoadState=loaded\nActiveState=active\nUnitFileState=enabled\nMainPID=${mainPid}\nControlGroup=${CG}/vibesquad.service\nEnvironment=A=1\n${extra}`, stderr: "" }), cgroup: () => "" });
  const unset = detectSystemd({ port: 4180, serverPid: 9, env: {}, platform: "linux", sd: show("KillMode=") });
  assert.equal(unset.use, false);
  assert.match(unset.refuse, /KillMode=\(unset: control-group\)/);
  assert.deepEqual(unset.warnings, []);
  const mixed = detectSystemd({ port: 4180, serverPid: 5, env: {}, platform: "linux", sd: show("KillMode=mixed") });
  assert.equal(mixed.use, false);
  assert.equal(mixed.refuse, undefined, "the server is not the MainPID: no refusal");
  assert.match(mixed.warnings[0], /KillMode=mixed/);
  const ok = detectSystemd({ port: 4180, serverPid: 9, env: {}, platform: "linux", sd: show("KillMode=process\nWorkingDirectory=-~/rt"), launchCwd: path.join(os.homedir(), "rt") });
  assert.equal(ok.use, true);
  assert.deepEqual(ok.evidence, ["server is the unit MainPID", "unit active", "unit enabled"]);
  assert.equal(ok.workingDirectory, path.join(os.homedir(), "rt"), "'-' prefix dropped, '~' expanded");
  assert.deepEqual(ok.warnings, []);
  assert.equal(detectSystemd({ port: 4180, serverPid: 9, env: {}, platform: "darwin", sd: show("KillMode=process") }), null, "no systemd off Linux");
  const enoent = detectSystemd({ port: 4180, serverPid: 9, env: {}, platform: "linux", sd: { ctl: () => ({ status: null, stdout: "", stderr: "spawnSync systemctl ENOENT" }), cgroup: () => "" } });
  assert.deepEqual(enoent.warnings, []);
  const bus = detectSystemd({ port: 4180, serverPid: 9, env: {}, platform: "linux", sd: { ctl: () => ({ status: 1, stdout: "", stderr: "Failed to connect to bus" }), cgroup: () => "" } });
  assert.match(bus.warnings[0], /Failed to connect to bus.*Re-adopt/);
});

test("idea-653: the run writes vs-restart-progress.json: starting, waiting (deadline, running/held) on each poll, finished with its result", async () => {
  const w = await world({ running: [2, 1, 0] });
  try {
    const seen = [];
    const progressFile = path.join(w.outDir, "vs-restart-progress.json");
    const r = await w.run({}, [], { sleep: async (ms) => { try { seen.push(JSON.parse(readFileSync(progressFile, "utf8"))); } catch { /* not yet */ } await new Promise((res) => setTimeout(res, Math.min(ms, 5))); } });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    const waiting = seen.filter((p) => p.phase === "waiting");
    assert.ok(waiting.length >= 2, `waiting written on each poll: ${JSON.stringify(seen.map((p) => p.phase))}`);
    assert.equal(waiting[0].pid, process.pid);
    assert.equal(waiting[0].startedAt, r.startedAt);
    assert.equal(waiting[0].running, 2);
    assert.ok(Date.parse(waiting[0].waitDeadline) > Date.parse(r.startedAt));
    assert.equal(waiting[1].running, 1, "refreshed on the next poll");
    const last = JSON.parse(readFileSync(progressFile, "utf8"));
    assert.equal(last.phase, "finished");
    assert.equal(last.ok, true);
    assert.equal(last.resultFile, r.resultFile);
    assert.ok(!readdirSync(w.outDir).some((f) => /^restart-.*progress/.test(f)), "never named like a result file");
  } finally { await w.cleanup(); }
});

// idea-695: rr-20261123212542-a218 deferred only on the requester's own `vs restart status` poll loop. The requester's own
// held work is recorded, never waited on; any other agent's held work still holds and defers the restart.
test("idea-695: withoutRequester strips only the requester's held work", async () => {
  const { withoutRequester } = await import("../scripts/restart-runtime.mjs");
  const h = { running: 0, held: 2, heldAgents: ["rn-req", "rn-other"], heldWork: { "rn-req": [{ pid: 1, name: "bash" }], "rn-other": [{ pid: 2, name: "node" }] } };
  const r = withoutRequester(h, "rn-req");
  assert.deepEqual(r.health.heldAgents, ["rn-other"]);
  assert.equal(r.health.held, 1);
  assert.deepEqual(Object.keys(r.health.heldWork), ["rn-other"]);
  assert.deepEqual(r.excluded, { id: "rn-req", work: [{ pid: 1, name: "bash" }] });
  assert.deepEqual(h.heldAgents, ["rn-req", "rn-other"], "the input is not mutated");
  for (const [hh, req] of [[h, null], [h, "rn-nobody"], [{ running: 0 }, "rn-req"], [null, "rn-req"]]) {
    const n = withoutRequester(hh, req);
    assert.equal(n.health, hh);
    assert.equal(n.excluded, null);
  }
  assert.equal(parseArgs(["--requester", "rn-req"]).requester, "rn-req");
  for (const bad of ["", "-x", "a b", "x".repeat(65), "a;b"]) assert.throws(() => parseArgs(["--requester", bad]), /requester/, bad);
});

test("idea-695: the requester's own held work never defers its restart; another agent's still does", async () => {
  const w = await world({ running: [0], held: [["rn-req"]] });
  try {
    const r = await w.run({ waitTimeoutSec: 0.05, requester: "rn-req" });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.deferred, undefined);
    assert.equal(r.requesterExcluded?.id, "rn-req");
  } finally { await w.cleanup(); }
  const w2 = await world({ running: [0], held: [["rn-req", "rn-other"]] });
  try {
    const r = await w2.run({ waitTimeoutSec: 0.05, requester: "rn-req" });
    assert.equal(r.ok, false);
    assert.deepEqual(r.deferred?.heldAgents, ["rn-other"], JSON.stringify(r.deferred));
    assert.equal(r.requesterExcluded?.id, "rn-req");
    assert.equal(w2.shutdownAuth.length, 0, "runner never told to stop");
  } finally { await w2.cleanup(); }
  const w3 = await world({ running: [0], held: [["rn-req"]] });
  try {
    const r = await w3.run({ waitTimeoutSec: 0.05 });
    assert.equal(r.ok, false, "without --requester the same hold defers, as before");
    assert.deepEqual(r.deferred?.heldAgents, ["rn-req"]);
  } finally { await w3.cleanup(); }
});

test("idea-695: vs restart names its agent caller as --requester; the owner may name one; fireArgs", async () => {
  const { commandRestart } = await import("../cli/vs.mjs");
  const { fireArgs } = await import("../server/restart-request.mjs");
  const teams = [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "vibesquad" }, { id: "bug-chaser" }] }];
  const home = mkdtempSync(path.join(os.tmpdir(), "vs-home-"));
  const run = async (flags, opts) => {
    const seen = [];
    const orig = process.stdout.write.bind(process.stdout);
    process.stdout.write = () => true;
    try { await commandRestart(flags, { spawnFn: (exe, args) => { seen.push(args); return 4321; }, teams, drainGuard: () => ({ pending: [] }), ...opts }); return seen[0]; } finally { process.stdout.write = orig; }
  };
  try {
    const tokenEnv = { VS_AGENT_ID: "rn-deadbeef0000", VS_AGENT_TOKEN: "t0k", VIBESQUAD_HOME: home };
    const verify = async ({ id }) => ({ id, role: "lead", lane: "vibesquad", team: "vibesquad", overlord: true });
    const a = await run({}, { env: tokenEnv, verify });
    assert.equal(a[a.indexOf("--requester") + 1], "rn-deadbeef0000", "an agent caller is its own requester");
    assert.equal((await run({ requester: "rn-deadbeef0000" }, { env: tokenEnv, verify })).filter((x) => x === "--requester").length, 1);
    await assert.rejects(run({ requester: "rn-other" }, { env: tokenEnv, verify }), /--requester is your own id/);
    const owner = { env: { VIBESQUAD_HOME: home }, hasOwnerProof: () => true };
    assert.equal((await run({}, owner)).includes("--requester"), false, "the owner names none by default");
    const o = await run({ requester: "rn-req" }, owner);
    assert.equal(o[o.indexOf("--requester") + 1], "rn-req", "the owner (the server's fire) may name one");
    await assert.rejects(run({ requester: "a b" }, owner), /--requester must be an agent id/);
  } finally { rmSync(home, { recursive: true, force: true }); }
  assert.deepEqual(fireArgs({ requestedBy: "owner" }), []);
  assert.deepEqual(fireArgs({}), []);
  assert.deepEqual(fireArgs({ requestedBy: "rn-abc" }), ["--requester", "rn-abc"]);
  assert.deepEqual(fireArgs({ requestedBy: "bad id;x" }), []);
});

// idea-673: vs restart extend / abort reach a script still in its idle wait through vs-restart-control.json (this pid only).
test("idea-673: a control abort ends the idle wait at once: nothing stopped, no deferral, the reason recorded", async () => {
  const { CONTROL_FILE } = await import("../scripts/restart-runtime.mjs");
  const w = await world({ running: [0], held: [["rn-x"]] });
  try {
    mkdirSync(w.outDir, { recursive: true });
    writeFileSync(path.join(w.outDir, CONTROL_FILE), JSON.stringify({ pid: process.pid, nonce: "n1", by: "owner", abort: { reason: "wrong tip" } }));
    const t0 = Date.now();
    const r = await w.run({ waitTimeoutSec: 30 });
    assert.ok(Date.now() - t0 < 10_000, "did not wait out the 30 s timeout");
    assert.equal(r.ok, false);
    assert.equal(r.controlAbort?.by, "owner");
    assert.equal(r.controlAbort?.reason, "wrong tip");
    assert.equal(r.deferred, undefined);
    assert.match(r.errors[0], /^aborted by owner while waiting for runner idle: wrong tip; nothing was stopped/);
    assert.equal(w.shutdownAuth.length, 0, "runner never told to stop");
    assert.deepEqual(w.spawned, [], "nothing started");
    assert.equal(existsSync(path.join(w.outDir, CONTROL_FILE)), false, "consumed");
    assert.equal(existsSync(path.join(w.configDir, "server.restarting")), false, "marker cleared");
    // rn-01a55ab3f1bf minor: the 'finished' write in finally keeps the abort's nonce, so vs restart abort's ack poll (500 ms,
    // long after finally ran) still sees its own abort read instead of a false "left its idle wait" alarm.
    const { PROGRESS_FILE, CONTROL_ACK_FILE } = await import("../scripts/restart-runtime.mjs");
    const p = JSON.parse(readFileSync(path.join(w.outDir, PROGRESS_FILE), "utf8"));
    assert.equal(p.phase, "finished");
    assert.equal(p.control?.nonce, "n1");
    assert.equal(p.control?.kind, "abort");
    const ack = JSON.parse(readFileSync(path.join(w.outDir, CONTROL_ACK_FILE), "utf8"));
    assert.equal(ack.pid, process.pid);
    assert.equal(ack.nonce, "n1");
    assert.equal(ack.kind, "abort");
    assert.equal(ack.by, "owner");
  } finally { await w.cleanup(); }
});

test("idea-673 (rn-01a55ab3f1bf major): control extends are capped at EXTEND_MAX_MS after the run's start, not after now", async () => {
  const { CONTROL_FILE, EXTEND_MAX_MS } = await import("../scripts/restart-runtime.mjs");
  const w = await world({ running: [0], held: [["rn-x"]] });
  try {
    mkdirSync(w.outDir, { recursive: true });
    const T0 = Date.parse("2026-11-23T16:00:00.000Z");
    let t = T0;
    let wrote = false;
    const ctl = (rec) => writeFileSync(path.join(w.outDir, CONTROL_FILE), JSON.stringify({ pid: process.pid, by: "owner", ...rec }));
    ctl({ nonce: "e1", extendUntil: T0 + 3 * 3600_000 }); // asks past the cap at once
    const depsOver = {
      now: () => t,
      sleep: async (ms) => {
        t += ms;
        if (!wrote && t >= T0 + 90 * 60_000) { wrote = true; ctl({ nonce: "e2", extendUntil: t + 2 * 3600_000 }); } // a second +120 at t=90 min
        await new Promise((r) => setTimeout(r, 0));
      },
    };
    const r = await w.run({ waitTimeoutSec: 60 }, [], depsOver);
    const capIso = new Date(T0 + EXTEND_MAX_MS).toISOString();
    assert.equal(r.startedAt, new Date(T0).toISOString());
    assert.equal(r.waitExtended?.length, 2, JSON.stringify(r.waitExtended));
    assert.equal(r.waitExtended[0].waitDeadline, capIso, "first extend cut to the cap from the start");
    assert.equal(r.waitExtended[1].waitDeadline, capIso, "the second extend cannot slide it further");
    assert.ok(r.deferred, "still held at the cap: defers as before");
    assert.ok(t <= T0 + EXTEND_MAX_MS + 10 * 60_000, `the wait ended at the cap (+${(t - T0) / 60_000} min)`);
  } finally { await w.cleanup(); }
});

test("idea-673: a control extend pushes the wait deadline out and refreshes the drain; another pid's control is ignored", async () => {
  const { CONTROL_FILE } = await import("../scripts/restart-runtime.mjs");
  const w = await world({ running: [0], held: [["rn-x"]] });
  try {
    mkdirSync(w.outDir, { recursive: true });
    writeFileSync(path.join(w.outDir, CONTROL_FILE), JSON.stringify({ pid: process.pid, nonce: "n2", by: "rn-ove", extendUntil: Date.now() + 400 }));
    const t0 = Date.now();
    const r = await w.run({ waitTimeoutSec: 0.05 });
    assert.ok(Date.now() - t0 >= 350, `waited to the extended deadline (${Date.now() - t0} ms)`);
    assert.equal(r.waitExtended?.length, 1, JSON.stringify(r.waitExtended));
    assert.equal(r.waitExtended[0].by, "rn-ove");
    assert.equal(r.waitExtended[0].nonce, "n2");
    assert.ok(r.deferred, "still held past the extended deadline: defers as before");
    assert.ok(w.drainCalls.filter((c) => c.method === "POST").length >= 2, `drain refreshed: ${JSON.stringify(w.drainCalls)}`);
  } finally { await w.cleanup(); }
  const w2 = await world({ running: [0], held: [["rn-x"]] });
  try {
    mkdirSync(w2.outDir, { recursive: true });
    writeFileSync(path.join(w2.outDir, CONTROL_FILE), JSON.stringify({ pid: 1, nonce: "n3", abort: {} }));
    const r = await w2.run({ waitTimeoutSec: 0.05 });
    assert.equal(r.controlAbort, undefined);
    assert.ok(r.deferred);
    assert.equal(existsSync(path.join(w2.outDir, CONTROL_FILE)), true, "another run's control is left alone");
  } finally { await w2.cleanup(); }
});

test("idea-2626: a full suite acquired during the final snapshot defers before any stop", async () => {
  const dir = rsDir(), clock = fakeClock();
  const w = await world({ envExtra: { VIBESQUAD_TEST_LOCK_DIR: dir } });
  const { suitePaths, slotHolder, tryAcquireSlot } = await import("../scripts/suite-lock.mjs");
  const paths = suitePaths(dir);
  w.alive.add(555);
  try {
    const r = await w.run({ requester: "rn-self" }, [], {
      now: clock.now, sleep: clock.sleep,
      httpCall: async (url, o) => {
        const res = await httpCall(url, o);
        if (url.endsWith("/agents?full=1")) tryAcquireSlot(paths, { pid: 555, full: true, agentId: "rn-self" });
        return res;
      },
    });
    assert.equal(r.deferred?.suite.pid, 555);
    assert.match(r.errors.join(" "), /full suite.*555.*rn-self/i);
    assert.equal(slotHolder(paths).pid, 555);
    assert.deepEqual(w.shutdownAuth, []);
    assert.deepEqual(w.hardKills, []);
    assert.deepEqual(w.spawned, []);
    assert.deepEqual(w.drainCalls.map((c) => c.method), ["POST", "DELETE"]);
  } finally { await w.cleanup(); }
});

test("idea-2626: healthy idle runner waits on a foreground suite, resumes on release or defers at timeout", async () => {
  const { suitePaths, tryAcquireSlot, finishSlot } = await import("../scripts/suite-lock.mjs");
  const { readScriptProgress, progressLine } = await import("../server/restart-request.mjs");
  for (const mode of ["release", "timeout", "override", "no-wait"]) {
    const dir = rsDir(), clock = fakeClock();
    const w = await world({ envExtra: { VIBESQUAD_TEST_LOCK_DIR: dir } });
    const paths = suitePaths(dir);
    w.alive.add(555);
    const slot = tryAcquireSlot(paths, { pid: 555, full: true, agentId: "rn-suite" });
    let waits = 0;
    try {
      const r = await w.run({ waitTimeoutSec: 4, killBackground: mode === "override", wait: mode !== "no-wait" }, [], {
        now: clock.now, sleep: async (ms) => {
          if (ms === 2000 && !w.shutdownAuth.length) {
            waits++;
            assert.match(progressLine(readScriptProgress(w.outDir), clock.now()), /full suite.*555.*rn-suite/i);
            if (mode === "release") finishSlot(paths, slot);
          }
          await clock.sleep(ms);
        },
      });
      assert.equal(waits, mode === "timeout" ? 2 : mode === "release" ? 1 : 0, mode);
      if (mode === "timeout") {
        assert.equal(r.deferred?.suite.pid, 555);
        assert.deepEqual(w.shutdownAuth, []);
        assert.deepEqual(w.spawned, []);
      } else {
        assert.equal(r.ok, true, JSON.stringify(r.errors));
        assert.equal(w.shutdownAuth.length, 1);
      }
    } finally { await w.cleanup(); }
  }
});

test("idea-2961: restart wait only waits for turns running when the wait started, not turns spawned mid-wait", async () => {
  const clock = fakeClock();
  const w = await world({
    running: [1, 1, 1, 1, 1], // health.running stays 1 because rn-new starts mid-wait
    extraAgents: [
      { id: "rn-initial", status: "running", title: "Initial", provider: "claude", cwd: "/tmp", meta: { labels: { role: "worker" } } },
    ],
  });
  let polls = 0;
  try {
    const r = await w.run({ waitTimeoutSec: 60 }, [], {
      now: clock.now,
      sleep: async (ms) => {
        if (ms === 2000 && !w.shutdownAuth.length) {
          polls++;
          if (polls === 1) {
            // Both pre-existing running turns finish, while a newly spawned rn-new is now running
            w.agents.current = w.agents.current.map((a) => (a.status === "running" ? { ...a, status: "idle" } : a));
            w.agents.current.push({ id: "rn-new", status: "running", title: "New mid-wait", provider: "claude", cwd: "/tmp", meta: { labels: { role: "worker" } } });
          }
        }
        await clock.sleep(ms);
      },
    });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(polls, 1, "wait should end on the poll rn-initial finishes, not wait out 60s for rn-new");
  } finally { await w.cleanup(); }
});

test("idea-2961 L2: turn already in flight via /health liveAgents is waited on even if /agents status still lags at idle", async () => {
  const clock = fakeClock();
  // rn-lag has inflight>0 (reported as state:'running' in /health liveAgents) while /agents status still lags at 'idle'.
  // rn-busy also starts running and finishes on poll 1; rn-lag finishes on poll 2 while rn-new starts mid-wait.
  let healthLiveAgents = [
    { id: "rn-busy", provider: "claude", state: "running", procCount: 1 },
    { id: "rn-lag", provider: "claude", state: "running", procCount: 1 },
  ];
  const w = await world({
    running: [2, 1, 1, 1],
    liveAgents: () => healthLiveAgents,
    extraAgents: [
      { id: "rn-lag", status: "idle", title: "Lagging status", provider: "claude", cwd: "/tmp", meta: { labels: { role: "worker" } } },
    ],
  });
  let polls = 0;
  try {
    const r = await w.run({ waitTimeoutSec: 60 }, [], {
      now: clock.now,
      sleep: async (ms) => {
        if (ms === 2000 && !w.shutdownAuth.length) {
          polls++;
          if (polls === 1) {
            // rn-busy finishes, rn-lag is still in flight in /health liveAgents (still lagging 'idle' in /agents)
            w.agents.current = w.agents.current.map((a) => (a.id === "rn-busy" ? { ...a, status: "idle" } : a));
            healthLiveAgents = [
              { id: "rn-busy", provider: "claude", state: "idle-unparked", procCount: 1 },
              { id: "rn-lag", provider: "claude", state: "running", procCount: 1 },
            ];
          } else if (polls === 2) {
            // rn-lag finishes, while rn-new starts mid-wait
            healthLiveAgents = [
              { id: "rn-busy", provider: "claude", state: "idle-unparked", procCount: 1 },
              { id: "rn-lag", provider: "claude", state: "idle-unparked", procCount: 1 },
              { id: "rn-new", provider: "claude", state: "running", procCount: 1 },
            ];
          }
        }
        await clock.sleep(ms);
      },
    });
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(polls, 2, "must wait for rn-lag (poll 2) despite status:'idle' lag, then stop without waiting for rn-new");
  } finally { await w.cleanup(); }
});

test("idea-3651: replacement server exiting pre-listen (SERVER_LOCK_HELD / SERVER_LOCK_REAP_TIMEOUT) fails fast with exit code and stderr reason", async () => {
  // 1) Real detached child exits 1 pre-listen with SERVER_LOCK_HELD on stderr -> fails immediately, surfaces exit code + reason.
  {
    const clock = fakeClock();
    const w = await world({ running: [0] });
    try {
      const t0 = clock.now();
      const r = await w.run({ serverBootMs: 60_000 }, [], {
        now: clock.now,
        sleep: async (ms) => {
          await new Promise((res) => setTimeout(res, 15));
          await clock.sleep(ms);
        },
        pidAlive: (pid) => (w.alive.has(pid) ? true : (() => { try { process.kill(pid, 0); return true; } catch { return false; } })()),
        spawnDetached: (_cmd, _args, o) => {
          return spawnDetached(
            process.execPath,
            ["-e", "console.error('SERVER_LOCK_HELD: server lock /tmp/server.lock is held by live process pid=4242'); process.exit(1);"],
            { cwd: o.cwd, env: o.env, logFile: o.logFile, onExit: o.onExit },
          );
        },
      });
      assert.equal(r.ok, false);
      const elapsed = clock.now() - t0;
      assert.ok(elapsed < 10_000, `expected fail-fast well under 60s boot timeout, elapsed=${elapsed}ms`);
      assert.match(r.errors.join(" "), /exit code 1/i, JSON.stringify(r.errors));
      assert.match(r.errors.join(" "), /SERVER_LOCK_HELD/, JSON.stringify(r.errors));
      assert.doesNotMatch(r.errors.join(" "), /not healthy after 60s/);
    } finally { await w.cleanup(); }
  }

  // 2) Fake spawnDetached (no onExit) writes SERVER_LOCK_REAP_TIMEOUT to logFile and pid is dead -> still fails fast with reason.
  {
    const clock = fakeClock();
    const w = await world({ running: [0] });
    try {
      const t0 = clock.now();
      const r = await w.run({ serverBootMs: 60_000 }, [], {
        now: clock.now,
        sleep: clock.sleep,
        spawnDetached: (_cmd, _args, o) => {
          mkdirSync(path.dirname(o.logFile), { recursive: true });
          writeFileSync(o.logFile, "Failed to acquire server.lock: SERVER_LOCK_REAP_TIMEOUT: timed out reaping stale lock\n");
          return 777651; // not in w.alive -> dead
        },
      });
      assert.equal(r.ok, false);
      const elapsed = clock.now() - t0;
      assert.ok(elapsed < 10_000, `expected fail-fast well under 60s boot timeout, elapsed=${elapsed}ms`);
      assert.match(r.errors.join(" "), /SERVER_LOCK_REAP_TIMEOUT/, JSON.stringify(r.errors));
      assert.doesNotMatch(r.errors.join(" "), /not healthy after 60s/);
    } finally { await w.cleanup(); }
  }

  // 3) L5: a handoff launcher that exits cleanly (code 0) before its child listens still waits and succeeds when healthy.
  {
    const clock = fakeClock();
    const w = await world({ running: [0] });
    try {
      const r = await w.run({ serverBootMs: 60_000 }, [], {
        now: clock.now,
        sleep: async (ms) => {
          await new Promise((res) => setTimeout(res, 15));
          await clock.sleep(ms);
        },
        pidAlive: (pid) => (w.alive.has(pid) ? true : (() => { try { process.kill(pid, 0); return true; } catch { return false; } })()),
        httpCall: gated(w, clock, 10_000, (u) => u.includes("api/health")),
        spawnDetached: (cmd, args, o) => {
          w.deps.spawnDetached(cmd, args, o);
          return spawnDetached(process.execPath, ["-e", "process.exit(0);"], { cwd: o.cwd, env: o.env, logFile: o.logFile, onExit: o.onExit });
        },
      });
      assert.equal(r.ok, true, JSON.stringify(r.errors));
      assert.ok(!r.errors.some((e) => /died during start/.test(e)), JSON.stringify(r.errors));
    } finally { await w.cleanup(); }
  }
});

test("u11-followups M1: systemd pre-listen failure (failed/auto-restart unit or SERVER_LOCK_* in log) fails fast into detached fallback without waiting out boot timeout", async () => {
  // 1) Unit starts (status 0), MainPID exits pre-listen and unit transitions to failed/failed (Result=exit-code, ExecMainStatus=1).
  {
    const clock = fakeClock();
    const w = await world({ running: [0] });
    try {
      const sd = fakeSystemd(w, { active: false, enabled: true, inCgroup: true });
      const origCtl = sd.ctl;
      let started = false;
      sd.ctl = (args) => {
        const [verb] = args;
        if (verb === "start") {
          started = true;
          sd.st.active = false;
          sd.st.mainPid = 7778; // not in w.alive -> already exited pre-listen
          return { status: 0, stdout: "", stderr: "" };
        }
        if (verb === "show" && started && sd.st.mainPid === 7778) {
          const base = origCtl(args);
          const out = base.stdout
            .replace(/ActiveState=.*/, "ActiveState=failed")
            .replace(/SubState=.*/, "SubState=failed") + "Result=exit-code\nExecMainStatus=1\n";
          return { status: 0, stdout: out, stderr: "" };
        }
        return origCtl(args);
      };
      const t0 = clock.now();
      const r = await sysRun(w, sd, { serverBootMs: 60_000 }, [], { now: clock.now, sleep: clock.sleep });
      const elapsed = clock.now() - t0;
      assert.equal(r.ok, true, JSON.stringify(r.errors));
      assert.ok(elapsed < 10_000, `expected systemd fail-fast well under 60s boot timeout, elapsed=${elapsed}ms`);
      assert.equal(r.relaunch.mode, "detached-fallback");
      assert.match(r.relaunch.fallback.what, /died during start/);
      assert.match(r.relaunch.fallback.what, /exit code 1/);
      assert.doesNotMatch(r.relaunch.fallback.what, /not healthy after 60s/);
    } finally { await w.cleanup(); }
  }

  // 2) Unit starts (status 0), crashes before show (MainPID=0) and enters activating/auto-restart -> fails fast into detached fallback.
  {
    const clock = fakeClock();
    const w = await world({ running: [0] });
    try {
      const sd = fakeSystemd(w, { active: false, enabled: true, inCgroup: true });
      const origCtl = sd.ctl;
      let started = false;
      sd.ctl = (args) => {
        const [verb] = args;
        if (verb === "start") {
          started = true;
          sd.st.active = false;
          sd.st.mainPid = 0;
          return { status: 0, stdout: "", stderr: "" };
        }
        if (verb === "show" && started) {
          const base = origCtl(args);
          const out = base.stdout
            .replace(/ActiveState=.*/, "ActiveState=activating")
            .replace(/SubState=.*/, "SubState=auto-restart");
          return { status: 0, stdout: out, stderr: "" };
        }
        return origCtl(args);
      };
      const t0 = clock.now();
      const r = await sysRun(w, sd, { serverBootMs: 60_000 }, [], { now: clock.now, sleep: clock.sleep });
      const elapsed = clock.now() - t0;
      assert.equal(r.ok, true, JSON.stringify(r.errors));
      assert.ok(elapsed < 10_000, `expected auto-restart fail-fast well under 60s, elapsed=${elapsed}ms`);
      assert.equal(r.relaunch.mode, "detached-fallback");
      assert.match(r.relaunch.fallback.what, /died during start/);
      assert.match(r.relaunch.fallback.what, /auto-restart/);
    } finally { await w.cleanup(); }
  }

  // 3) Unit starts (status 0), MainPID dies pre-listen after writing SERVER_LOCK_HELD to server.log -> fails fast with log reason.
  {
    const clock = fakeClock();
    const w = await world({ running: [0] });
    try {
      const sd = fakeSystemd(w, { active: false, enabled: true, inCgroup: true });
      const origCtl = sd.ctl;
      sd.ctl = (args) => {
        if (args[0] === "start") {
          sd.st.active = true;
          sd.st.mainPid = 7779; // not in w.alive -> dead
          const logFile = path.join(w.outDir, `serve-${w.opts().port}.log`);
          mkdirSync(path.dirname(logFile), { recursive: true });
          writeFileSync(logFile, "SERVER_LOCK_HELD: server lock held by live process pid=4242\n");
          return { status: 0, stdout: "", stderr: "" };
        }
        return origCtl(args);
      };
      const t0 = clock.now();
      const r = await sysRun(w, sd, { serverBootMs: 60_000 }, [], { now: clock.now, sleep: clock.sleep });
      const elapsed = clock.now() - t0;
      assert.equal(r.ok, true, JSON.stringify(r.errors));
      assert.ok(elapsed < 10_000, `expected log-based systemd fail-fast well under 60s, elapsed=${elapsed}ms`);
      assert.equal(r.relaunch.mode, "detached-fallback");
      assert.match(r.relaunch.fallback.what, /died during start/);
      assert.match(r.relaunch.fallback.what, /SERVER_LOCK_HELD/);
    } finally { await w.cleanup(); }
  }
});
