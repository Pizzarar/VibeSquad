// hub-worker-no-wrap: worker-context-guard is metric-only. It never messages workers or leads about size,
// never cancels/archives/spawns, and never compacts at the end of a turn. It records once-per-life size marks
// in <VIBESQUAD_HOME>/worker-context-guard.json and writes metric lines to the team log.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startTokenWatcher } from "../server/token-watch.mjs";
import { LEAD_AUTO_HANDOFF_DEFAULT, LEAD_FLAG_DEFAULT } from "../server/lead-handoff.mjs";
import {
  WORKER_HARD_DEFAULT,
  WORKER_SOFT_DEFAULT,
  WORKER_WIP_DEFAULT,
  createWorkerContextGuard,
  loadWorkerThresholds,
  workerGuardMarksPath,
} from "../server/worker-context-guard.mjs";

process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";

const tick = () => new Promise((r) => setTimeout(r, 15));

const tmpDirs = [];
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });

function makeRunner() {
  const agents = new Map();
  const sent = [];
  const cancelled = [];
  const listeners = new Set();
  return {
    agents,
    sent,
    cancelled,
    subscribeEvents(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    emit(ev) {
      for (const l of listeners) l(ev);
    },
    async updateAgent(id, { name, labels }) {
      const a = agents.get(id);
      if (!a) return;
      if (labels) a.labels = { ...a.labels, ...labels };
      if (name) a.title = name;
    },
    async sendAgentPrompt(id, text, opts = {}) {
      sent.push({ id, text, ...(opts.steerOnly ? { steerOnly: true } : {}) });
      return opts.steerOnly ? { queued: false, delivered: true, steer: true } : undefined;
    },
    async createAgent() {
      throw new Error("the worker guard must never spawn");
    },
    async cancelAgent(id) { cancelled.push(id); },
    async archiveAgent(id) { cancelled.push(`archive:${id}`); },
    async fetchAgent(id) { return { agent: agents.get(id) }; },
    async fetchAgentTimeline() { return { entries: [] }; },
    async deleteHeartbeat() {},
    usage(id, tokens, patch = {}) {
      const a = agents.get(id);
      Object.assign(a, patch);
      a.lastUsage = { contextWindowUsedTokens: tokens, inputTokens: tokens };
      this.emit({ kind: "agent", agent: { ...a, labels: { ...a.labels } } });
    },
    roster() {
      this.emit({ kind: "roster", agents: [...agents.values()].map((a) => ({ ...a, labels: { ...a.labels } })) });
    },
    emitAgent(snapshot) {
      this.emit({ kind: "agent", agent: snapshot });
    },
  };
}

function makeEnv(teamsExtra = {}) {
  const rootDir = mkdtempSync(join(tmpdir(), "vs-wcg-root-")); tmpDirs.push(rootDir);
  mkdirSync(join(rootDir, "docs", "brainstorm"), { recursive: true });
  writeFileSync(
    join(rootDir, "teams.json"),
    JSON.stringify({ teams: [{ id: "t", name: "T", lanes: [{ id: "l", name: "L" }] }], ...teamsExtra }),
  );
  process.env.VIBESQUAD_ROOT = rootDir;
  const home = mkdtempSync(join(tmpdir(), "vs-wcg-home-")); tmpDirs.push(home);
  process.env.VIBESQUAD_HOME = home;
  return { rootDir, home };
}

const lead = (id) => ({ wakeVersion: 1, wakeOrigins: [], id, title: "★ L1", status: "idle", cwd: "/x", createdAt: "2026-11-11T00:00:00Z", labels: { role: "lead", team: "t", lane: "l", ord: "1" } });
const buddy = (id) => ({ wakeVersion: 1, wakeOrigins: [], id, title: "Buddy", status: "idle", labels: { role: "brainstorm", team: "t", lane: "l" } });
const worker = (id, labels = {}, extra = {}) => ({ wakeVersion: 1, wakeOrigins: [], id, title: `W-${id}`, status: "running", labels: { role: "worker", team: "t", lane: "l", "vs.parent": "rn-lead", ...labels }, ...extra });
const idleOver = (id, tokens, extra = {}) => worker(id, {}, { status: "idle", lastUsage: { contextWindowUsedTokens: tokens }, ...extra });
const metrics = (home) => {
  const f = join(home, "teams", "t", "log.jsonl");
  return existsSync(f) ? readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === "metric") : [];
};

test("thresholds: worker wip 120k / soft 150k / hard 250k, team and top-level overridable", () => {
  assert.equal(WORKER_WIP_DEFAULT, 120_000);
  assert.equal(WORKER_SOFT_DEFAULT, 150_000);
  assert.equal(WORKER_HARD_DEFAULT, LEAD_AUTO_HANDOFF_DEFAULT);
  const { rootDir } = makeEnv({ workerWipTokens: 100_000, workerSoftTokens: 120_000 });
  assert.deepEqual(loadWorkerThresholds(worker("w"), rootDir), { wipTokens: 100_000, softTokens: 120_000, hardTokens: 250_000 });
  writeFileSync(join(rootDir, "teams.json"), JSON.stringify({ workerWipTokens: 100_000, workerSoftTokens: 120_000, teams: [{ id: "t", workerWipTokens: 80_000, workerHardTokens: 200_000, workerSoftTokens: 90_000, lanes: [{ id: "l" }] }] }));
  assert.deepEqual(loadWorkerThresholds(worker("w"), rootDir), { wipTokens: 80_000, softTokens: 90_000, hardTokens: 200_000 });
});

test("roster seed, idle, queued, errored, closed, archived and stale upserts send 0 messages and log 0 metrics", async () => {
  const { rootDir, home } = makeEnv();
  const r = makeRunner();
  r.agents.set("rn-lead", lead("rn-lead"));
  for (const [i, tokens] of [158_000, 210_000, 300_000].entries()) r.agents.set(`rn-idle${i}`, idleOver(`rn-idle${i}`, tokens));
  r.agents.set("rn-queued", idleOver("rn-queued", 400_000, { status: "initializing", queued: { ahead: 1 } }));
  r.agents.set("rn-err", idleOver("rn-err", 400_000, { status: "error" }));
  r.agents.set("rn-closed", idleOver("rn-closed", 400_000, { status: "closed" }));
  r.agents.set("rn-arch", idleOver("rn-arch", 400_000, { archivedAt: "2026-11-11T00:00:00Z" }));
  r.agents.set("rn-running-old", idleOver("rn-running-old", 500_000, { status: "running" }));
  const w = startTokenWatcher({ runner: r, rootDir });
  r.roster();
  await tick();
  r.roster();
  await tick();
  for (const a of r.agents.values()) r.emitAgent({ ...a, labels: { ...a.labels, job: "x" } });
  await tick();
  w.stop();
  assert.equal(r.sent.length, 0);
  assert.equal(metrics(home).length, 0);
});

test("running worker crossing wip, soft, hard sends zero messages to worker and lead, logs each metric once, persists across restart", async () => {
  const { rootDir, home } = makeEnv();
  const r = makeRunner();
  r.agents.set("rn-lead", lead("rn-lead"));
  r.agents.set("rn-w", worker("rn-w"));
  r.agents.set("rn-dig", worker("rn-dig", { role: "digest", digestFor: "rn-other" }));
  r.agents.set("rn-rev", worker("rn-rev", { profile: "Review - Gemini" }));
  const w1 = startTokenWatcher({ runner: r, rootDir, baseHome: home });
  for (const tokens of [125_000, 155_000, 260_000, 380_000]) {
    for (const id of ["rn-w", "rn-dig", "rn-rev"]) r.usage(id, tokens);
    await tick();
  }
  w1.stop();

  assert.deepEqual(r.sent, [], "zero messages to workers or lead");
  assert.deepEqual(r.cancelled, [], "zero cancels or archives");
  const m1 = metrics(home);
  assert.equal(m1.length, 9, "3 metrics (wip, soft, hard) per worker");
  for (const id of ["rn-w", "rn-dig", "rn-rev"]) {
    assert.equal(m1.filter((e) => e.agent === id && e.text.startsWith(`worker-context wip ${id} `)).length, 1);
    assert.equal(m1.filter((e) => e.agent === id && e.text.startsWith(`worker-context soft ${id} `)).length, 1);
    assert.equal(m1.filter((e) => e.agent === id && e.text.startsWith(`worker-context hard ${id} `)).length, 1);
  }

  // Restart: same worker growing further logs no duplicate metrics and sends no messages.
  const w2 = startTokenWatcher({ runner: r, rootDir, baseHome: home });
  for (const id of ["rn-w", "rn-dig", "rn-rev"]) r.usage(id, 420_000);
  await tick();
  w2.stop();
  assert.deepEqual(r.sent, []);
  assert.equal(metrics(home).length, 9);
});

test("jump directly past hard logs wip, soft, hard once each with zero messages", async () => {
  const { rootDir, home } = makeEnv();
  const r = makeRunner();
  r.agents.set("rn-w", worker("rn-w"));
  const w = startTokenWatcher({ runner: r, rootDir, baseHome: home });
  r.usage("rn-w", 300_000);
  await tick();
  w.stop();
  assert.deepEqual(r.sent, []);
  const m = metrics(home).map((e) => e.text.split(" ")[1]);
  assert.deepEqual(m, ["wip", "soft", "hard"]);
});

test("leads and Buddies keep their own token-watch paths unchanged", async () => {
  const { rootDir, home } = makeEnv();
  const r = makeRunner();
  r.agents.set("rn-lead", lead("rn-lead"));
  r.agents.set("rn-bud", buddy("rn-bud"));
  const w = startTokenWatcher({ runner: r, rootDir, baseHome: home });
  r.usage("rn-lead", LEAD_FLAG_DEFAULT + 5_000);
  r.usage("rn-bud", 85_000);
  await tick();
  w.stop();
  assert.ok(!r.sent.some((s) => s.id === "rn-lead"), "lead gets no wrap-up nudge (removed by hub-false-hold)");
  assert.ok(!r.sent.some((s) => s.id === "rn-bud"), "buddy gets no 80k warning (removed by r5 H3)");
});

test("old worker-context-guard.json rows and old teams.json workerAutoResume load without error and do nothing", async () => {
  const { rootDir, home } = makeEnv({ workerAutoResume: true });
  const f = workerGuardMarksPath(home);
  writeFileSync(f, JSON.stringify({ "rn-old-soft": { soft: "2026-12-27T00:00:00.000Z" }, "rn-old-hard": { hard: "2026-12-27T00:00:00.000Z" }, "rn-old-wip": { wip: "2026-12-27T00:00:00.000Z" } }));
  const g = createWorkerContextGuard({ rootDir, baseHome: home, log: () => {} });
  assert.ok(g.marks["rn-old-soft"]?.soft);
  assert.equal(g.marks["rn-missing"], undefined);
  assert.equal((await g.evaluateWorker(worker("rn-old-soft", {}, { lastUsage: { contextWindowUsedTokens: 160_000 } }))).triggered, false);
  assert.equal((await g.evaluateWorker(worker("rn-old-hard", {}, { lastUsage: { contextWindowUsedTokens: 300_000 } }))).triggered, true); // soft mark absent -> records soft once, not hard
  assert.equal(g.marks["rn-old-hard"]?.hard, "2026-12-27T00:00:00.000Z");
  assert.deepEqual(loadWorkerThresholds(worker("w"), rootDir), { wipTokens: WORKER_WIP_DEFAULT, softTokens: WORKER_SOFT_DEFAULT, hardTokens: WORKER_HARD_DEFAULT });
});
