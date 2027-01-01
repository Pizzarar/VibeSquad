import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { OWNER_STOPPED_LABEL } from "../runner/runner.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { startTokenWatcher } from "../server/token-watch.mjs";
import {
  CAPPED_RETRY_AT_LABEL,
  CAPPED_RETRY_COUNT_LABEL,
  CAPPED_RETRY_NEXT_LABEL,
  LEAD_HARD_CAP_DEFAULT,
  resetLeadHandoffState,
} from "../server/lead-handoff.mjs";
import { requireWake } from "../server/wake-origin.mjs";

process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";

beforeEach(() => resetLeadHandoffState());
afterEach(() => resetLeadHandoffState());

const tick = () => new Promise((r) => setTimeout(r, 25));

const tmpDirs = [];
const prevVsHome = process.env.VIBESQUAD_HOME;
const prevVsRoot = process.env.VIBESQUAD_ROOT;
test.after(() => {
  if (prevVsHome === undefined) delete process.env.VIBESQUAD_HOME;
  else process.env.VIBESQUAD_HOME = prevVsHome;
  if (prevVsRoot === undefined) delete process.env.VIBESQUAD_ROOT;
  else process.env.VIBESQUAD_ROOT = prevVsRoot;
  for (const d of tmpDirs) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  }
});

const mkTmp = () => {
  const d = mkdtempSync(join(tmpdir(), "vs-tw-stop-running-"));
  tmpDirs.push(d);
  return d;
};
process.env.VIBESQUAD_HOME = mkTmp();

function makeRoot(teamsOverride) {
  const dir = mkTmp();
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  writeFileSync(
    join(dir, "teams.json"),
    JSON.stringify(teamsOverride ?? { teams: [{ id: "t", name: "T", lanes: [{ id: "l", name: "L" }] }] }),
  );
  process.env.VIBESQUAD_ROOT = dir;
  return dir;
}

function makeRunner({ enforceWakeOnCancel = true } = {}) {
  const snapshot = (a) => ({ wakeVersion: 1, wakeOrigins: [], ...a });
  const agents = new Map();
  const sent = [];
  const created = [];
  const cancelled = [];
  const listeners = new Set();
  const runner = {
    agents,
    sent,
    created,
    cancelled,
    subscribeEvents(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    emit(ev) {
      if (ev.agent) ev = { ...ev, agent: snapshot(ev.agent) };
      if (ev.agents) ev = { ...ev, agents: ev.agents.map(snapshot) };
      for (const l of listeners) l(ev);
    },
    async updateAgent(id, { name, labels }) {
      const a = agents.get(id);
      if (!a) return;
      if (labels) a.labels = { ...a.labels, ...labels };
      if (name) a.title = name;
    },
    async updateLabelsIf(id, { labels, ifLabels }) {
      const a = agents.get(id);
      if (!a) throw new Error(`no such agent ${id}`);
      for (const [k, allowed] of Object.entries(ifLabels)) {
        if (!allowed.includes(String(a.labels?.[k] ?? "").trim())) return { applied: false };
      }
      a.labels = { ...a.labels, ...labels };
      return { applied: true };
    },
    async sendAgentPrompt(id, text, opts) {
      sent.push({ id, text, ...opts });
    },
    async createAgent(p) {
      const id = `rn-new${created.length}`;
      created.push({ id, ...p });
      agents.set(id, { id, title: p.config?.title ?? id, labels: p.labels, status: "idle" });
      return { id, labels: p.labels, status: "idle" };
    },
    async cancelAgent(id, opts = {}) {
      // Mirrors runner-backend.mjs: no caller -> requireWake(opts), and never allow elevated owner authority from watcher.
      if (enforceWakeOnCancel && !opts?.caller) requireWake(opts);
      cancelled.push({ id, opts });
    },
    async fetchAgent(id) {
      const a = agents.get(id);
      if (a && !Object.hasOwn(a, "wakeVersion")) return { agent: snapshot(a) };
      return { agent: a };
    },
    async listAgents() {
      return [...agents.values()].map(snapshot);
    },
    async deleteHeartbeat() {},
    usage(id, tokens) {
      const a = agents.get(id);
      a.lastUsage = { contextWindowUsedTokens: tokens, inputTokens: tokens };
      this.emit({ kind: "agent", agent: { ...a, labels: { ...a.labels } } });
    },
  };
  return runner;
}

const stoppedRunningLead = (id, extra = {}) => ({
  id,
  title: "★ L1",
  provider: "claude",
  status: "running",
  cwd: "/x",
  wakeVersion: 1,
  wakeOrigins: [],
  ...extra,
  labels: {
    role: "lead",
    team: "t",
    lane: "l",
    ord: "1",
    [OWNER_STOPPED_LABEL]: "2027-01-01T06:00:00.000Z",
    ...(extra.labels ?? {}),
  },
});

test("H1 running side: owner-stopped lead still running past hard cap is cancelled without spawning, waking, resuming, or clearing Stop", async (t) => {
  const rootDir = makeRoot();
  const baseHome = join(rootDir, "home");
  const r = makeRunner();
  const lead = stoppedRunningLead("rn-stop-hardcap");
  r.agents.set(lead.id, lead);

  const w = startTokenWatcher({ runner: r, rootDir, baseHome, watchCapSignals: false });
  t.after(() => w.stop());

  // Below hard cap and not over quota: no spurious cancel.
  r.usage(lead.id, LEAD_HARD_CAP_DEFAULT - 1_000);
  await tick();
  assert.equal(r.cancelled.length, 0, "below hard cap and not over quota does not cancel");

  // Crosses hard cap while still running (e.g. initial owner cancel failed or turn stayed in-flight).
  r.usage(lead.id, LEAD_HARD_CAP_DEFAULT + 5_000);
  await tick();

  assert.equal(r.cancelled.length, 1, "running stopped lead past hard cap must be cancelled");
  assert.equal(r.cancelled[0].id, lead.id);
  assert.equal(r.cancelled[0].opts?.owner, undefined, "must not pass owner authority");
  assert.equal(r.cancelled[0].opts?.caller, undefined, "must not fabricate owner caller");
  assert.equal(r.created.length, 0, "must not spawn a successor");
  assert.equal(r.sent.length, 0, "must not wake or message the lead");
  assert.equal(
    r.agents.get(lead.id).labels[OWNER_STOPPED_LABEL],
    "2027-01-01T06:00:00.000Z",
    "vs.owner-stopped label must be preserved",
  );
});

test("H1 running side: owner-stopped lead still running when provider is capped/over quota is cancelled while preserving Stop and clearing stale retry", async (t) => {
  const rootDir = makeRoot();
  const baseHome = join(rootDir, "home");
  mkdirSync(baseHome, { recursive: true });
  const capsPath = join(baseHome, "capped-providers.json");
  writeFileSync(
    capsPath,
    JSON.stringify({ capped: { claude: { reason: "quota hit", updatedAt: new Date().toISOString() } } }),
  );
  const prevCaps = process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH;
  process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = capsPath;
  t.after(() => {
    if (prevCaps === undefined) delete process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH;
    else process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = prevCaps;
  });

  const r = makeRunner();
  const lead = stoppedRunningLead("rn-stop-quota", {
    labels: {
      [CAPPED_RETRY_AT_LABEL]: "2027-01-01T05:55:00.000Z",
      [CAPPED_RETRY_COUNT_LABEL]: "1",
      [CAPPED_RETRY_NEXT_LABEL]: "2027-01-01T06:05:00.000Z",
    },
  });
  r.agents.set(lead.id, lead);

  const w = startTokenWatcher({ runner: r, rootDir, baseHome, watchCapSignals: false });
  t.after(() => w.stop());

  r.usage(lead.id, 40_000);
  await tick();

  assert.equal(r.cancelled.length, 1, "running stopped lead on capped provider must be cancelled");
  assert.equal(r.cancelled[0].id, lead.id);
  assert.equal(r.cancelled[0].opts?.owner, undefined, "no owner authority");
  assert.equal(r.cancelled[0].opts?.caller, undefined, "no fabricated caller");
  assert.equal(r.created.length, 0, "no successor spawned");
  assert.equal(r.sent.length, 0, "no wake/message sent");
  assert.equal(
    r.agents.get(lead.id).labels[OWNER_STOPPED_LABEL],
    "2027-01-01T06:00:00.000Z",
    "vs.owner-stopped preserved",
  );
  assert.equal(r.agents.get(lead.id).labels[CAPPED_RETRY_AT_LABEL], "", "stale capped-retry cleared");
});

test("H1 running side: concurrent race where event predates Stop but fresh runner record is owner-stopped and still running over hard cap cancels instead of spawning or ignoring", async (t) => {
  const rootDir = makeRoot();
  const baseHome = join(rootDir, "home");
  const r = makeRunner();
  const freshLead = stoppedRunningLead("rn-stop-race", {
    lastUsage: { contextWindowUsedTokens: LEAD_HARD_CAP_DEFAULT + 10_000, inputTokens: LEAD_HARD_CAP_DEFAULT + 10_000 },
  });
  r.agents.set(freshLead.id, freshLead);

  const w = startTokenWatcher({ runner: r, rootDir, baseHome, watchCapSignals: false });
  t.after(() => w.stop());

  // Stale event snapshot without vs.owner-stopped arrives concurrently with owner Stop + failed cancel.
  const staleSnap = {
    ...freshLead,
    labels: { role: "lead", team: "t", lane: "l", ord: "1" },
  };
  r.emit({ kind: "agent", agent: staleSnap });
  await tick();

  assert.equal(r.cancelled.length, 1, "fresh owner-stopped running lead over hard cap must be cancelled");
  assert.equal(r.created.length, 0, "must not spawn successor");
  assert.equal(r.sent.length, 0, "must not wake or send");
  assert.equal(r.agents.get(freshLead.id).labels[OWNER_STOPPED_LABEL], "2027-01-01T06:00:00.000Z");
});

test("H1 running side: transient cancelAgent failure retries on subsequent usage upsert while still running over hard cap", async (t) => {
  const rootDir = makeRoot();
  const baseHome = join(rootDir, "home");
  const r = makeRunner();
  let attempts = 0;
  r.cancelAgent = async (id, opts = {}) => {
    requireWake(opts);
    attempts += 1;
    if (attempts === 1) throw new Error("socket hang up");
    r.cancelled.push({ id, opts });
  };
  const lead = stoppedRunningLead("rn-stop-retry");
  r.agents.set(lead.id, lead);

  const w = startTokenWatcher({ runner: r, rootDir, baseHome, watchCapSignals: false });
  t.after(() => w.stop());

  r.usage(lead.id, LEAD_HARD_CAP_DEFAULT + 1_000);
  await tick();
  assert.equal(attempts, 1);
  assert.equal(r.cancelled.length, 0);

  r.usage(lead.id, LEAD_HARD_CAP_DEFAULT + 2_000);
  await tick();
  assert.equal(attempts, 2, "must retry cancel on subsequent usage while still running over hard cap");
  assert.equal(r.cancelled.length, 1);
  assert.equal(r.created.length, 0);
  assert.equal(r.agents.get(lead.id).labels[OWNER_STOPPED_LABEL], "2027-01-01T06:00:00.000Z");
});

test("H1 running side: idle/closed owner-stopped leads, resumed leads, and restricted-wake leads are never cancelled", async (t) => {
  const rootDir = makeRoot();
  const baseHome = join(rootDir, "home");

  // 1) Idle and closed owner-stopped leads over hard cap -> no cancel, no spawn, Stop preserved.
  for (const status of ["idle", "closed"]) {
    const r = makeRunner();
    const lead = stoppedRunningLead(`rn-stop-${status}`, { status });
    r.agents.set(lead.id, lead);
    const w = startTokenWatcher({ runner: r, rootDir, baseHome, watchCapSignals: false });
    t.after(() => w.stop());
    r.usage(lead.id, LEAD_HARD_CAP_DEFAULT + 20_000);
    await tick();
    assert.equal(r.cancelled.length, 0, `${status} stopped lead must not be cancelled`);
    assert.equal(r.created.length, 0, `${status} stopped lead must not spawn`);
    assert.equal(r.agents.get(lead.id).labels[OWNER_STOPPED_LABEL], "2027-01-01T06:00:00.000Z");
  }

  // 2) Explicit owner resume race: stale event had vs.owner-stopped, fresh runner record cleared it -> never cancelled.
  {
    const r = makeRunner();
    const resumedFresh = {
      ...stoppedRunningLead("rn-stop-resumed", {
        lastUsage: { contextWindowUsedTokens: LEAD_HARD_CAP_DEFAULT + 5_000, inputTokens: LEAD_HARD_CAP_DEFAULT + 5_000 },
      }),
      labels: { role: "lead", team: "t", lane: "l", ord: "1", [OWNER_STOPPED_LABEL]: "" },
    };
    r.agents.set(resumedFresh.id, resumedFresh);
    const w = startTokenWatcher({ runner: r, rootDir, baseHome, watchCapSignals: false });
    t.after(() => w.stop());
    await w.evaluate(stoppedRunningLead("rn-stop-resumed", {
      lastUsage: { contextWindowUsedTokens: LEAD_HARD_CAP_DEFAULT + 5_000, inputTokens: LEAD_HARD_CAP_DEFAULT + 5_000 },
    }));
    assert.equal(r.cancelled.length, 0, "explicitly resumed lead must not be cancelled");
  }

  // 3) Restricted wake origin (Review steer / plan mode) -> refuses cancelAgent (no authority bypass).
  for (const restricted of [
    { wakeOrigins: [{ id: "rn-review", role: "worker", profile: "Review", readOnlySpawn: true }] },
    { permissionMode: "plan" },
    { wakeVersion: undefined },
  ]) {
    const r = makeRunner();
    const lead = stoppedRunningLead("rn-stop-restricted", {
      ...restricted,
      lastUsage: { contextWindowUsedTokens: LEAD_HARD_CAP_DEFAULT + 5_000, inputTokens: LEAD_HARD_CAP_DEFAULT + 5_000 },
    });
    r.agents.set(lead.id, lead);
    const w = startTokenWatcher({ runner: r, rootDir, baseHome, watchCapSignals: false });
    t.after(() => w.stop());
    await w.evaluate(lead);
    assert.equal(r.cancelled.length, 0, "restricted running stopped lead must not bypass wake/automation gate");
    assert.equal(r.created.length, 0);
  }
});

test("H1 running side: real RunnerBackend owner Stop with failed cancel then hard-cap breach cancels via existing non-owner path and preserves Stop", async (t) => {
  const rootDir = makeRoot({
    teams: [{ id: "t", name: "T", leadHardCapTokens: 120_000, lanes: [{ id: "l", name: "L" }] }],
  });
  const baseHome = join(rootDir, "home");

  const lead = {
    id: "rn-stop-backend",
    title: "★ L1",
    provider: "antigravity-cli",
    status: "running",
    cwd: "/x",
    wakeVersion: 1,
    wakeOrigins: [],
    labels: { role: "lead", team: "t", lane: "l", ord: "1" },
  };
  const agents = new Map([[lead.id, lead]]);
  const listeners = new Set();
  const rcCalls = [];
  let failFirstCancel = true;

  const backend = Object.create(RunnerBackend.prototype);
  backend.subscribeEvents = (l) => {
    listeners.add(l);
    return () => listeners.delete(l);
  };
  backend.fetchAgent = async (id) => ({ agent: agents.get(id) ? { ...agents.get(id), labels: { ...agents.get(id).labels } } : null });
  backend.listAgents = async () => [...agents.values()].map((a) => ({ ...a, labels: { ...a.labels } }));
  backend.updateLabelsIf = async (id, { labels, ifLabels }) => {
    const a = agents.get(id);
    if (!a) throw new Error(`no such agent ${id}`);
    for (const [k, allowed] of Object.entries(ifLabels)) {
      if (!allowed.includes(String(a.labels?.[k] ?? "").trim())) return { applied: false };
    }
    a.labels = { ...a.labels, ...labels };
    return { applied: true };
  };
  backend.updateAgent = async (id, { labels }) => {
    const a = agents.get(id);
    if (a && labels) a.labels = { ...a.labels, ...labels };
  };
  const created = [];
  const sent = [];
  backend.createAgent = async (p) => { created.push(p); return { id: "rn-unexpected" }; };
  backend.sendAgentPrompt = async (id, text) => { sent.push({ id, text }); };
  backend.deleteHeartbeat = async () => {};
  backend.rc = {
    async request(method, path, body, opts) {
      rcCalls.push({ method, path, opts });
      if (path.endsWith("/cancel") && failFirstCancel) {
        failFirstCancel = false;
        throw new Error("runner cancel timeout");
      }
      return { ok: true };
    },
  };

  const w = startTokenWatcher({ runner: backend, rootDir, baseHome, watchCapSignals: false });
  t.after(() => w.stop());

  // 1) Owner clicks Stop while lead is running; vs.owner-stopped lands durably, but runner cancel fails.
  await assert.rejects(() => backend.cancelAgent(lead.id, { caller: { kind: "owner" } }), /runner cancel timeout/);
  const stampedAt = agents.get(lead.id).labels[OWNER_STOPPED_LABEL];
  assert.ok(stampedAt, "owner Stop stamped vs.owner-stopped before cancel failed");
  assert.equal(rcCalls.length, 1);
  assert.equal(rcCalls[0].opts?.caller?.kind, "owner");

  // 2) Turn keeps running and crosses team's 120k hard cap (raw meter, no preamble delay).
  agents.get(lead.id).lastUsage = { contextWindowUsedTokens: 125_000, inputTokens: 125_000 };
  for (const l of listeners) l({ kind: "agent", agent: { ...agents.get(lead.id), labels: { ...agents.get(lead.id).labels } } });
  await tick();

  assert.equal(rcCalls.length, 2, "token-watch must issue a non-owner cancel when running stopped lead breaches hard cap");
  assert.equal(rcCalls[1].method, "POST");
  assert.equal(rcCalls[1].path, `/agents/${lead.id}/cancel`);
  assert.equal(rcCalls[1].opts?.caller, null, "token-watch cancel must not use owner authority");
  assert.equal(agents.get(lead.id).labels[OWNER_STOPPED_LABEL], stampedAt, "vs.owner-stopped timestamp must remain untouched");
  assert.equal(created.length, 0, "no successor spawned");
  assert.equal(sent.length, 0, "no wake or message sent");
});

test("H1 running side: queued owner-stopped lead on quotaExhausted event is cancelled, while idle/closed stopped lead on quotaExhausted is skipped", async (t) => {
  const rootDir = makeRoot();
  const baseHome = join(rootDir, "home");

  // Queued (still active/mid-turn) stopped lead receiving quotaExhausted -> cancelled.
  {
    const r = makeRunner();
    const lead = stoppedRunningLead("rn-stop-queued-quota", { status: "queued" });
    r.agents.set(lead.id, lead);
    const w = startTokenWatcher({ runner: r, rootDir, baseHome, watchCapSignals: false });
    t.after(() => w.stop());
    r.emit({
      kind: "turn_ended",
      agentId: lead.id,
      agent: lead,
      outcome: { kind: "failed", error: { message: "limit hit", quota: true, quotaExhausted: { agentId: lead.id, pool: "claude" } } },
    });
    await tick();
    assert.equal(r.cancelled.length, 1, "queued stopped lead on quota exhaustion must be cancelled");
    assert.equal(r.created.length, 0);
    assert.equal(r.agents.get(lead.id).labels[OWNER_STOPPED_LABEL], "2027-01-01T06:00:00.000Z");
  }

  // Idle/closed stopped lead receiving quotaExhausted -> neither cancelled nor respawned.
  for (const status of ["idle", "closed"]) {
    const r = makeRunner();
    const lead = stoppedRunningLead(`rn-stop-${status}-quota`, { status });
    r.agents.set(lead.id, lead);
    const w = startTokenWatcher({ runner: r, rootDir, baseHome, watchCapSignals: false });
    t.after(() => w.stop());
    r.emit({
      kind: "turn_ended",
      agentId: lead.id,
      agent: lead,
      outcome: { kind: "failed", error: { message: "limit hit", quota: true, quotaExhausted: { agentId: lead.id, pool: "claude" } } },
    });
    await tick();
    assert.equal(r.cancelled.length, 0, `${status} stopped lead must not be cancelled`);
    assert.equal(r.created.length, 0, `${status} stopped lead must not respawn`);
    assert.equal(r.agents.get(lead.id).labels[OWNER_STOPPED_LABEL], "2027-01-01T06:00:00.000Z");
  }
});
