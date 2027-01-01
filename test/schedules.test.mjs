import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OPENCODE_GO_POOL, PROVIDER_IDS, ROUTE_POOLS } from "../server/provider-registry.mjs";
import { createSchedulesStore, nextCronRun, handleSchedulesApi } from "../server/schedules.mjs";

const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "vs-sch-")); tmpDirs.push(d); return d; };
const fakeBackend = () => {
  const calls = [];
  return {
    calls,
    async createAgent(a) { calls.push(["create", a]); return { id: "rn-new1" }; },
    async sendAgentPrompt(id, t, opts) { calls.push(["send", id, t, opts]); },
  };
};
const mk = (over = {}) => {
  const clock = { t: Date.UTC(2026, 0, 1, 0, 0, 0) };
  const backend = over.backend ?? fakeBackend();
  const home = over.home ?? tmp();
  const store = createSchedulesStore({ home, backend, now: () => clock.t });
  return { store, clock, backend, home };
};
const newAgent = { type: "new-agent", config: { provider: "claude", cwd: "/x" } };
const every = { type: "every", everyMs: 60_000 };

test("create/list/get/update/delete CRUD", () => {
  const { store } = mk();
  const s = store.create({ name: "n", prompt: "hi", cadence: every, target: newAgent });
  assert.match(s.id, /^sch-/);
  assert.equal(s.status, "active");
  assert.equal(store.list().length, 1);
  assert.equal(store.get(s.id).backend, "vs");
  const u = store.update({ id: s.id, name: null, prompt: "yo", maxRuns: 3 });
  assert.equal(u.name, undefined);
  assert.equal(u.prompt, "yo");
  assert.equal(u.maxRuns, 3);
  assert.deepEqual(store.delete(s.id), { ok: true });
  assert.equal(store.list().length, 0);
  assert.throws(() => store.get(s.id), /not found/);
});

test("validation rejects bad input", () => {
  const { store } = mk();
  assert.throws(() => store.create({ prompt: "", cadence: every, target: newAgent }), /prompt/);
  assert.throws(() => store.create({ prompt: "x", cadence: { type: "every", everyMs: 5 }, target: newAgent }), /10 seconds/);
  assert.throws(() => store.create({ prompt: "x", cadence: { type: "cron", expression: "61 * * * *" }, target: newAgent }), /outside/);
  assert.throws(() => store.create({ prompt: "x", cadence: every, target: { type: "agent" } }), /target/);
});

test("pause/resume recompute next run", () => {
  const { store, clock } = mk();
  const s = store.create({ prompt: "p", cadence: every, target: newAgent });
  assert.equal(store.pause(s.id).status, "paused");
  assert.equal(store.get(s.id).nextRunAt, null);
  clock.t += 3_600_000;
  const r = store.resume(s.id);
  assert.equal(r.status, "active");
  assert.equal(Date.parse(r.nextRunAt), clock.t + 60_000);
});

test("next-run computation: cron, timezone, dom/dow, impossible dates", () => {
  const base = Date.UTC(2026, 0, 1, 0, 0, 0); // Thu
  assert.equal(nextCronRun("*/15 * * * *", base), base + 15 * 60_000);
  assert.equal(nextCronRun("0 2 * * *", base), Date.UTC(2026, 0, 1, 2, 0));
  assert.equal(nextCronRun("0 9 * * 1", base), Date.UTC(2026, 0, 5, 9, 0)); // next Monday
  assert.equal(nextCronRun("30 4 1 3 *", base), Date.UTC(2026, 2, 1, 4, 30));
  assert.equal(nextCronRun("0 9 * * *", base, "America/New_York"), Date.UTC(2026, 0, 1, 14, 0));
  assert.equal(nextCronRun("0 0 30 2 *", base), null);
});

test("tick fires due schedules once, advances, honours maxRuns", async () => {
  const { store, clock, backend } = mk();
  const s = store.create({ prompt: "go", cadence: every, target: newAgent, maxRuns: 2 });
  assert.deepEqual(await store.tick(), []);
  clock.t += 60_000;
  assert.deepEqual(await store.tick(), [s.id]);
  assert.equal(backend.calls[0][0], "create");
  assert.equal(backend.calls[0][1].initialPrompt, "go");
  assert.equal(backend.calls[0][1].labels.schedule, s.id);
  assert.deepEqual(await store.tick(), []);
  clock.t += 60_000;
  await store.tick();
  const done = store.get(s.id);
  assert.equal(done.runCount, 2);
  assert.equal(done.status, "completed");
  clock.t += 600_000;
  assert.deepEqual(await store.tick(), []);
  assert.equal(backend.calls.length, 2);
});

test("agent and self targets send a message", async () => {
  const { store, backend } = mk();
  const a = store.create({ prompt: "ping", cadence: every, target: { type: "agent", agentId: "rn-a" } });
  const h = store.create({ prompt: "beat", cadence: every, target: { type: "self", agentId: "rn-b" } });
  await store.runOnce(a.id);
  await store.runOnce(h.id);
  assert.deepEqual(backend.calls, [
    ["send", "rn-a", "ping", { serverPing: true, skipRedirect: true }],
    ["send", "rn-b", "beat", { serverPing: true, skipRedirect: true }],
  ]);
});

test("run-once leaves cadence alone and writes a per-schedule log", async () => {
  const { store, clock } = mk();
  const s = store.create({ prompt: "x", cadence: every, target: newAgent });
  const before = store.get(s.id);
  clock.t += 5000;
  const r = await store.runOnce(s.id);
  assert.equal(r.schedule.nextRunAt, before.nextRunAt);
  assert.equal(r.schedule.runCount, 0);
  assert.ok(r.schedule.lastRunAt);
  const logs = store.logs(s.id);
  assert.equal(logs.length, 1);
  assert.equal(logs[0].ok, true);
  assert.match(logs[0].message, /rn-new1/);
  store.delete(s.id);
  assert.throws(() => store.logs(s.id), /not found/);
});

test("failed runs are logged, not thrown", async () => {
  const backend = { async createAgent() { throw new Error("boom"); }, async sendAgentPrompt() {} };
  const { store } = mk({ backend });
  const s = store.create({ prompt: "x", cadence: every, target: newAgent });
  await store.runOnce(s.id);
  const [l] = store.logs(s.id);
  assert.equal(l.ok, false);
  assert.match(l.error, /boom/);
  assert.equal(store.get(s.id).lastError, "boom");
});

test("failed one-shot schedule ends as failed with reason and does not run again", async () => {
  let calls = 0;
  const backend = { async createAgent() { calls += 1; throw new Error("provider down"); }, async sendAgentPrompt() {} };
  const { store, clock, home } = mk({ backend });

  // Via scheduled tick
  const s1 = store.create({ prompt: "once", cadence: every, target: newAgent, maxRuns: 1 });
  clock.t += 60_000;
  await store.tick();
  const after1 = store.get(s1.id);
  assert.equal(after1.status, "failed");
  assert.equal(after1.lastError, "provider down");
  assert.equal(after1.nextRunAt, null);
  assert.equal(after1.runCount, 1);

  // Listed view and HTTP API show failed + reason
  const listed = store.list().find((x) => x.id === s1.id);
  assert.equal(listed.status, "failed");
  assert.equal(listed.lastError, "provider down");
  let apiOut;
  await handleSchedulesApi(
    { method: "GET", url: "/__vibesquad/schedules" },
    {},
    { store, readBody: async () => ({}), sendJson: (_r, status, json) => (apiOut = { status, json }) },
  );
  assert.equal(apiOut.status, 200);
  const apiRow = apiOut.json.schedules.find((x) => x.id === s1.id);
  assert.equal(apiRow.status, "failed");
  assert.equal(apiRow.lastError, "provider down");

  // Does not run again on future ticks or after restart recovery
  clock.t += 600_000;
  assert.deepEqual(await store.tick(), []);
  assert.equal(calls, 1);
  const store2 = createSchedulesStore({ home, backend, now: () => clock.t });
  store2.recover();
  assert.equal(store2.get(s1.id).status, "failed");
  clock.t += 600_000;
  assert.deepEqual(await store2.tick(), []);
  assert.equal(calls, 1);

  // Via runOnCreate with maxRuns: 1
  const s2 = store.create({ prompt: "once-now", cadence: every, target: newAgent, maxRuns: 1, runOnCreate: true });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(store.get(s2.id).status, "failed");
  assert.equal(store.get(s2.id).lastError, "provider down");
  assert.equal(store.get(s2.id).nextRunAt, null);
  clock.t += 600_000;
  assert.deepEqual(await store.tick(), []);
  assert.equal(calls, 2);

  // Extending maxRuns reactivates a failed schedule; subsequent success clears lastError and completes
  const reactivated = store.update({ id: s1.id, maxRuns: 2 });
  assert.equal(reactivated.status, "active");
  assert.ok(reactivated.nextRunAt);
  const okStore = createSchedulesStore({ home, backend: fakeBackend(), now: () => clock.t });
  clock.t += 60_000;
  await okStore.tick();
  const done = okStore.get(s1.id);
  assert.equal(done.status, "completed");
  assert.equal(done.lastError, undefined);
});

test("restart recovery: next run recomputed from now, missed runs not replayed", async () => {
  const { store, clock, backend, home } = mk();
  const s = store.create({ prompt: "x", cadence: every, target: newAgent });
  const p = store.pause(store.create({ prompt: "p", cadence: every, target: newAgent }).id);
  clock.t += 10 * 3_600_000; // server "down" for 10h
  const store2 = createSchedulesStore({ home, backend, now: () => clock.t });
  store2.recover();
  assert.equal(Date.parse(store2.get(s.id).nextRunAt), clock.t + 60_000);
  assert.equal(store2.get(p.id).status, "paused");
  assert.deepEqual(await store2.tick(), []);
  clock.t += 60_000;
  assert.deepEqual(await store2.tick(), [s.id]);
  assert.equal(backend.calls.length, 1);
});

test("heartbeat cleanup removes only self-targets for that agent", () => {
  const { store } = mk();
  const hb = store.create({ prompt: "b", cadence: every, target: { type: "self", agentId: "rn-1" } });
  const other = store.create({ prompt: "b", cadence: every, target: { type: "self", agentId: "rn-2" } });
  const plain = store.create({ prompt: "b", cadence: every, target: { type: "agent", agentId: "rn-1" } });
  assert.deepEqual(store.deleteHeartbeat("rn-1"), [hb.id]);
  assert.deepEqual(store.list().map((s) => s.id).sort(), [other.id, plain.id].sort());
  assert.deepEqual(store.pruneHeartbeats(["rn-9"]), [other.id]);
  assert.deepEqual(store.list().map((s) => s.id), [plain.id]);
  assert.deepEqual(store.deleteHeartbeat("rn-none"), []);
});

test("atomic write: valid utf8 JSON, no temp files left, damaged file preserved and refuses writes", async () => {
  const { store, home } = mk();
  const schFile = path.join(home, "schedules.json");
  store.create({ prompt: "é✓", cadence: every, target: newAgent });
  assert.deepEqual(fs.readdirSync(home).filter((n) => n.endsWith(".tmp")), []);
  const data = JSON.parse(fs.readFileSync(schFile, "utf8"));
  assert.equal(data.schedules[0].prompt, "é✓");

  // Damaged JSON: never read as [], never overwritten, backup saved beside it once, API returns 500 error.
  fs.writeFileSync(schFile, "{not json", "utf8");
  assert.throws(() => store.list(), /schedules\.json cannot be read or parsed/);
  assert.throws(() => store.create({ prompt: "new", cadence: every, target: newAgent }), /refusing to overwrite/);
  assert.equal(fs.readFileSync(schFile, "utf8"), "{not json");

  const backups = () => fs.readdirSync(home).filter((n) => n.startsWith("schedules.json.corrupt-"));
  assert.equal(backups().length, 1);
  assert.equal(fs.readFileSync(path.join(home, backups()[0]), "utf8"), "{not json");

  let apiOut;
  await handleSchedulesApi(
    { method: "GET", url: "/__vibesquad/schedules" },
    {},
    { store, readBody: async () => ({}), sendJson: (_r, status, json) => (apiOut = { status, json }) },
  );
  assert.equal(apiOut.status, 500);
  assert.match(apiOut.json.error, /schedules\.json cannot be read or parsed/);
  assert.equal(apiOut.json.schedules, undefined);
  assert.equal(backups().length, 1, "repeated reads must not duplicate backup copies");
  assert.equal(fs.readFileSync(schFile, "utf8"), "{not json");

  // Valid JSON with wrong shape is also treated as damaged and never overwritten.
  fs.writeFileSync(schFile, JSON.stringify({ schedules: "bad" }), "utf8");
  assert.throws(() => store.list(), /schedules\.json cannot be read or parsed/);
  assert.throws(() => store.create({ prompt: "new", cadence: every, target: newAgent }), /refusing to overwrite/);
  assert.equal(fs.readFileSync(schFile, "utf8"), JSON.stringify({ schedules: "bad" }));
  assert.equal(backups().length, 2);

  // Unreadable path (directory where file should be -> EISDIR) refuses read and write without masking as [].
  const dirHome = tmp();
  const dirStore = createSchedulesStore({ home: dirHome, backend: fakeBackend() });
  fs.mkdirSync(path.join(dirHome, "schedules.json"));
  assert.throws(() => dirStore.list(), /schedules\.json cannot be read or parsed/);
  assert.throws(() => dirStore.create({ prompt: "new", cadence: every, target: newAgent }), /refusing to overwrite/);
});

test("missing schedules.json still lists as empty and allows create", () => {
  const { store, home } = mk();
  assert.equal(fs.existsSync(path.join(home, "schedules.json")), false);
  assert.deepEqual(store.list(), []);
  const s = store.create({ prompt: "first", cadence: every, target: newAgent });
  assert.equal(store.list().length, 1);
  assert.equal(store.get(s.id).prompt, "first");
});

test("HTTP routes", async () => {
  const { store } = mk();
  const call = async (method, url, body) => {
    let out;
    await handleSchedulesApi({ method, url }, {}, { store, readBody: async () => body, sendJson: (_r, status, json) => (out = { status, json }) });
    return out;
  };
  const c = await call("POST", "/__vibesquad/schedules", { prompt: "x", cadence: every, target: newAgent });
  assert.equal(c.status, 201);
  const id = c.json.schedule.id;
  assert.equal((await call("GET", "/__vibesquad/schedules")).json.schedules.length, 1);
  assert.equal((await call("POST", `/__vibesquad/schedules/${id}/pause`)).json.schedule.status, "paused");
  assert.equal((await call("POST", `/__vibesquad/schedules/${id}/resume`)).json.schedule.status, "active");
  assert.equal((await call("POST", `/__vibesquad/schedules/${id}/run-once`)).status, 200);
  assert.equal((await call("GET", `/__vibesquad/schedules/${id}/logs`)).json.logs.length, 1);
  assert.equal((await call("GET", "/__vibesquad/schedules/bad..id")).status, 400);
  assert.equal((await call("DELETE", `/__vibesquad/schedules/${id}`)).status, 200);
  assert.equal((await call("GET", `/__vibesquad/schedules/${id}`)).status, 404);
  assert.equal((await call("POST", "/__vibesquad/schedules", { prompt: "" })).status, 400);
});

test("cron DST: steps by local calendar day (America/New_York, 2026-03-08 spring forward / 2026-11-01 fall back)", () => {
  const ny = "America/New_York";
  // Sun Mar 8 00:00 EST (05:00Z) is a 23h day; Monday 00:30 EDT = 04:30Z must not be skipped.
  assert.equal(nextCronRun("30 0 * * 1", Date.UTC(2026, 2, 8, 5, 0), ny), Date.UTC(2026, 2, 9, 4, 30));
  assert.equal(nextCronRun("0 0 * * 1", Date.UTC(2026, 2, 7, 12, 0), ny), Date.UTC(2026, 2, 9, 4, 0));
  // Sun Nov 1 is a 25h day; Monday 00:30 EST = 05:30Z.
  assert.equal(nextCronRun("30 0 * * 1", Date.UTC(2026, 10, 1, 4, 0), ny), Date.UTC(2026, 10, 2, 5, 30));
  assert.equal(nextCronRun("0 0 * * 1", Date.UTC(2026, 9, 31, 12, 0), ny), Date.UTC(2026, 10, 2, 5, 0));
  // Daily 00:30 across the spring-forward day itself.
  assert.equal(nextCronRun("30 0 * * *", Date.UTC(2026, 2, 8, 6, 0), ny), Date.UTC(2026, 2, 9, 4, 30));
});

const agentsBackend = (agents) => ({ ...fakeBackend(), async listAgents() { return agents; } });

test("heartbeats for gone runner agents are pruned from tick; live ones and Paseo ids survive", async () => {
  const agents = [{ id: "rn-live", status: "idle" }, { id: "rn-closed", status: "closed" }, { id: "rn-arch", status: "idle", archivedAt: "x" }];
  const { store, clock } = mk({ backend: agentsBackend(agents) });
  const self = (agentId) => store.create({ prompt: "b", cadence: every, target: { type: "self", agentId } });
  const live = self("rn-live");
  self("rn-closed");
  self("rn-arch");
  self("rn-missing");
  const paseo = self("paseo-uuid");
  clock.t += 30_000;
  await store.tick();
  assert.deepEqual(store.list().map((s) => s.id).sort(), [live.id, paseo.id].sort());
});

test("pruneDead does nothing when the live list cannot be read", async () => {
  const backend = { ...fakeBackend(), async listAgents() { throw new Error("runner down"); } };
  const { store, clock } = mk({ backend });
  store.create({ prompt: "b", cadence: every, target: { type: "self", agentId: "rn-1" } });
  clock.t += 30_000;
  await store.tick();
  assert.equal(store.list().length, 1);
});

test("RunnerBackend.archiveAgent drops the agent self-heartbeats via the shared store", async () => {
  const home = tmp();
  const prev = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = home; // sharedSchedules() reads this on first use in this process
  try {
    const { RunnerBackend } = await import("../server/backend/runner-backend.mjs");
    const { sharedSchedules } = await import("../server/schedules.mjs");
    const st = await sharedSchedules();
    const hb = st.create({ prompt: "b", cadence: every, target: { type: "self", agentId: "rn-z" } });
    const keep = st.create({ prompt: "b", cadence: every, target: { type: "self", agentId: "rn-y" } });
    const b = new RunnerBackend({ client: { async request() { return {}; }, async startOwned() {}, async requireRunning() {} } });
    await b.archiveAgent("rn-z");
    const ids = st.list().map((s) => s.id);
    assert.ok(!ids.includes(hb.id));
    assert.ok(ids.includes(keep.id));
    await b.deleteHeartbeat("rn-y");
    assert.ok(!st.list().some((s) => s.id === keep.id));
  } finally {
    if (prev === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prev;
  }
});

test("new-agent schedules pass role worker plus team/lane from the identity resolver", async () => {
  const backend = fakeBackend();
  const withId = createSchedulesStore({ home: tmp(), backend, resolveIdentity: async (cwd) => (cwd === "/x" ? { team: "t1", lane: "l1" } : null) });
  const s = withId.create({ prompt: "p", cadence: every, target: newAgent });
  await withId.runOnce(s.id);
  const { role, team, lane } = backend.calls[0][1].labels;
  assert.deepEqual({ role, team, lane }, { role: "worker", team: "t1", lane: "l1" });
  const plain = createSchedulesStore({ home: tmp(), backend });
  const s2 = plain.create({ prompt: "p", cadence: every, target: newAgent });
  await plain.runOnce(s2.id);
  assert.equal(backend.calls[1][1].labels.role, "worker");
  assert.equal(backend.calls[1][1].labels.team, undefined);
});

const gate = () => {
  let release;
  const wait = new Promise((r) => (release = r));
  return { wait, release };
};

test("fire: deleting mid-run leaves no orphan log file", async () => {
  const g = gate();
  const backend = { async createAgent() { await g.wait; return { id: "rn-n" }; }, async sendAgentPrompt() {} };
  const { store, home } = mk({ backend });
  const s = store.create({ prompt: "x", cadence: every, target: newAgent });
  const p = store.runOnce(s.id);
  store.delete(s.id);
  g.release();
  await p.catch(() => {});
  assert.equal(fs.existsSync(path.join(home, "schedule-logs", `${s.id}.jsonl`)), false);
  assert.deepEqual(store.list(), []);
});

test("fire: a run-once in flight when the schedule is due is counted, not skipped then refired", async () => {
  const g = gate();
  let n = 0;
  const backend = { async createAgent() { n++; if (n === 1) await g.wait; return { id: `rn-${n}` }; }, async sendAgentPrompt() {} };
  const { store, clock } = mk({ backend });
  const s = store.create({ prompt: "x", cadence: every, target: newAgent });
  const manual = store.runOnce(s.id);
  clock.t += 60_000;
  assert.deepEqual(await store.tick(), [s.id]); // due, but skipped: the manual run is in flight
  g.release();
  await manual;
  const after = store.get(s.id);
  assert.equal(after.runCount, 1);
  assert.equal(Date.parse(after.nextRunAt), clock.t + 60_000);
  assert.equal(n, 1);
  assert.deepEqual(await store.tick(), []);
});

test("runOnCreate with maxRuns 1 runs exactly once and completes", async () => {
  const { store, clock, backend } = mk();
  const s = store.create({ prompt: "x", cadence: every, target: newAgent, maxRuns: 1, runOnCreate: true });
  await new Promise((r) => setTimeout(r, 30));
  clock.t += 600_000;
  await store.tick();
  assert.equal(backend.calls.length, 1);
  const done = store.get(s.id);
  assert.equal(done.runCount, 1);
  assert.equal(done.status, "completed");
});

test("validation: bad expiresAt / maxRuns / never-firing cron are 400s", async () => {
  const { store } = mk();
  const bad = (over) => assert.throws(() => store.create({ prompt: "x", cadence: every, target: newAgent, ...over }), (e) => e.status === 400);
  bad({ expiresAt: "bad" });
  bad({ maxRuns: "abc" });
  bad({ maxRuns: -1 });
  bad({ maxRuns: 1.5 });
  bad({ cadence: { type: "cron", expression: "0 0 30 2 *" } });
  const s = store.create({ prompt: "x", cadence: every, target: newAgent, maxRuns: null });
  assert.equal(s.maxRuns, undefined);
  assert.throws(() => store.update({ id: s.id, expiresAt: "nope" }), (e) => e.status === 400);
  assert.throws(() => store.update({ id: s.id, maxRuns: 0 }), (e) => e.status === 400);
  assert.throws(() => store.update({ id: s.id, cadence: { type: "cron", expression: "0 0 31 2 *" } }), (e) => e.status === 400);
  const http = [];
  await handleSchedulesApi({ method: "POST", url: "/__vibesquad/schedules" }, {}, { store, readBody: async () => ({ prompt: "x", cadence: every, target: newAgent, expiresAt: "bad" }), sendJson: (_r, st) => http.push(st) });
  assert.deepEqual(http, [400]);
});

test("update: extending a completed schedule reactivates it; shrinking an active one finishes it", async () => {
  const { store, clock } = mk();
  const s = store.create({ prompt: "x", cadence: every, target: newAgent, maxRuns: 1 });
  clock.t += 60_000;
  await store.tick();
  assert.equal(store.get(s.id).status, "completed");
  const r = store.update({ id: s.id, maxRuns: 3 });
  assert.equal(r.status, "active");
  assert.equal(Date.parse(r.nextRunAt), clock.t + 60_000);
  assert.equal(store.update({ id: s.id, maxRuns: null }).status, "active");
  const done = store.update({ id: s.id, maxRuns: 1 }); // runCount is already 1
  assert.equal(done.status, "completed");
  assert.equal(done.nextRunAt, null);
  const exp = store.update({ id: s.id, maxRuns: null, expiresAt: new Date(clock.t + 3_600_000).toISOString() });
  assert.equal(exp.status, "active");
  assert.equal(store.update({ id: s.id, expiresAt: new Date(clock.t - 1000).toISOString() }).status, "completed");
  assert.equal(store.update({ id: s.id, name: "renamed" }).status, "completed"); // untouched limits do not resurrect it
});

// Realistic shape: registry paths are folder names under the project roots, not absolute repo roots.
const auditRoot = tmp();
const repoDir = path.join(auditRoot, "VibeSquadX");
fs.mkdirSync(repoDir);
const auditTeams = [
  { id: "vs", name: "VibeSquad", paths: ["VibeSquadX"], lanes: [{ id: "hub" }, { id: "perfection", kind: "audit", hidden: true }] },
  { id: "plain", name: "Plain", paths: ["VibeSquadX"], lanes: [{ id: "plain", hub: true }] },
  { id: "ghost", name: "Ghost", paths: ["NoSuchFolderZz"], lanes: [{ id: "perfection", kind: "audit" }] },
];
const rootDir = path.join(auditRoot, "VibeSquadX");

test("seedAuditSchedules: one daily new-agent entry in the audit lane, resolved cwd, skips no-lane and unresolved-path Squads", () => {
  const { store } = mk();
  const ids = store.seedAuditSchedules(auditTeams, rootDir);
  assert.equal(ids.length, 1);
  const s = store.get(ids[0]);
  assert.equal(s.prompt, "Read docs/lanes/perfection/AUDIT_BRIEF.md and follow it.");
  assert.equal(s.target.type, "new-agent");
  assert.equal(path.resolve(s.target.config.cwd), path.resolve(repoDir));
  assert.equal(s.target.config.model, "gemini-helium-high");
  assert.equal(s.cadence.type, "cron");
  assert.equal(s.lane, "perfection");
  assert.equal(s.team, "vs");
});

test("audits seed with Claude disabled and re-resolve the mid-tier route on each run", async () => {
  const { home, backend } = mk();
  const disabledProviders = ["claude"];
  const store = createSchedulesStore({ home, backend, providerOptions: { disabledProviders } });
  const [id] = store.seedAuditSchedules(auditTeams, rootDir);
  const seeded = store.get(id).target.config;
  assert.equal(seeded.provider, "antigravity-cli");
  assert.equal(seeded.model, "gemini-helium-high");

  await store.runOnce(id);
  assert.equal(backend.calls[0][1].config.provider, "antigravity-cli");
  disabledProviders.push("antigravity-cli");
  await store.runOnce(id);
  const fallback = backend.calls[1][1].config;
  assert.equal(fallback.provider, ROUTE_POOLS[OPENCODE_GO_POOL].runner);
  assert.equal(fallback.model, "opencode-go/kimi-k3.1-pro");
  assert.equal(path.resolve(fallback.cwd), path.resolve(repoDir));
});

test("no audit seeds or spawns when all mid-tier providers are disabled", async () => {
  const { home, backend } = mk();
  const disabledProviders = [...PROVIDER_IDS];
  const store = createSchedulesStore({ home, backend, providerOptions: { disabledProviders } });
  assert.deepEqual(store.seedAuditSchedules(auditTeams, rootDir), []);
  disabledProviders.length = 0;
  const [id] = store.seedAuditSchedules(auditTeams, rootDir);
  assert.ok(id);
  disabledProviders.push(...PROVIDER_IDS);
  const run = await store.runOnce(id);
  assert.equal(run.result.error, "No enabled mid-tier Implement provider for audit");
  assert.deepEqual(backend.calls, []);
});

test("seedAuditSchedules is idempotent across calls and store restarts", async () => {
  const { store, home, backend } = mk();
  store.seedAuditSchedules(auditTeams, rootDir);
  assert.deepEqual(store.seedAuditSchedules(auditTeams, rootDir), []);
  const again = createSchedulesStore({ home, backend });
  assert.deepEqual(again.seedAuditSchedules(auditTeams, rootDir), []);
  assert.equal(again.list().length, 1);
  await again.runOnce(again.list()[0].id);
  assert.deepEqual(backend.calls[0][1].labels.lane, "perfection");
  assert.equal(backend.calls[0][1].labels.profile, "Implement");
});

test("seedAuditSchedules: a user-deleted seeded schedule stays deleted after restart", () => {
  const { store, home, backend } = mk();
  const [id] = store.seedAuditSchedules(auditTeams, rootDir);
  store.delete(id);
  assert.deepEqual(store.seedAuditSchedules(auditTeams, rootDir), []);
  const again = createSchedulesStore({ home, backend });
  assert.deepEqual(again.seedAuditSchedules(auditTeams, rootDir), []);
  assert.equal(again.list().length, 0);
  again.create({ prompt: "x", cadence: { type: "every", everyMs: 60_000 }, target: { type: "new-agent", config: { provider: "claude", cwd: "/x" } } });
  assert.equal(JSON.parse(fs.readFileSync(again.file, "utf8")).deletedSeeds.length, 1); // tombstone survives later saves
});

test("G0: a fresh audit seed is paused (no nextRunAt); an existing active seeded schedule is untouched; restarts flip neither", () => {
  const { store, home, backend } = mk();
  // A pre-G0 seeded schedule that is already active (VibeSquad's sch-6068645f1a10 shape).
  const [oldId] = store.seedAuditSchedules([auditTeams[0]], rootDir);
  store.resume(oldId);
  const old = store.get(oldId);
  assert.equal(old.status, "active");
  const second = { id: "vs2", name: "VS Two", paths: ["VibeSquadX"], lanes: [{ id: "perfection-2", kind: "audit", hidden: true }] };
  const [freshId] = store.seedAuditSchedules([auditTeams[0], second], rootDir);
  const fresh = store.get(freshId);
  assert.equal(fresh.status, "paused");
  assert.equal(fresh.nextRunAt, null);
  assert.deepEqual(store.get(oldId), old, "existing active schedule untouched, same id and seed");
  for (const s of [store, createSchedulesStore({ home, backend })]) {
    assert.deepEqual(s.seedAuditSchedules([auditTeams[0], second], rootDir), []);
    assert.equal(s.get(oldId).status, "active");
    assert.equal(s.get(freshId).status, "paused");
  }
  store.resume(freshId); // user un-pauses: a later start must not re-pause it
  assert.equal(createSchedulesStore({ home, backend }).seedAuditSchedules([auditTeams[0], second], rootDir).length, 0);
  assert.equal(createSchedulesStore({ home, backend }).get(freshId).status, "active");
});

test("scheduled runs recheck manual-only settings for stored targets and seeded audits", async () => {
  const { home, backend } = mk();
  const modes = {};
  const store = createSchedulesStore({ home, backend, providerOptions: { modes } });
  const [id] = store.seedAuditSchedules(auditTeams, rootDir);
  const config = store.get(id).target.config;
  const fixed = store.create({ prompt: "hi", cadence: every, target: { type: "new-agent", config } });
  modes[config.provider] = "manual-only";
  assert.match((await store.runOnce(fixed.id)).result.error, /disabled for automatic/);
  await store.runOnce(id);
  assert.equal(backend.calls.length, 1);
  assert.notEqual(backend.calls[0][1].config.provider, config.provider);
});
