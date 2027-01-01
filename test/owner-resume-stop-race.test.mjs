import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { afterEach, beforeEach } from "node:test";
import { OWNER_STOPPED_LABEL } from "../runner/runner.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import { startTokenWatcher } from "../server/token-watch.mjs";
import { LEAD_HARD_CAP_DEFAULT, resetLeadHandoffState } from "../server/lead-handoff.mjs";

process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";

beforeEach(() => resetLeadHandoffState());
afterEach(() => resetLeadHandoffState());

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
  const d = mkdtempSync(join(tmpdir(), "vs-owner-resume-race-"));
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

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHarness({
  leadExtra = {},
  onInput,
  onLabelsIf,
  enableRulesRefresh = false,
} = {}) {
  const lead = {
    id: "rn-resume-lead",
    title: "★ L1",
    provider: "claude",
    status: "idle",
    cwd: "/x",
    wakeVersion: 1,
    wakeOrigins: [],
    lastUsage: { contextWindowUsedTokens: LEAD_HARD_CAP_DEFAULT + 5_000, inputTokens: LEAD_HARD_CAP_DEFAULT + 5_000 },
    ...leadExtra,
    labels: {
      role: "lead",
      team: "t",
      lane: "l",
      ord: "1",
      [OWNER_STOPPED_LABEL]: "2027-01-01T06:00:00.000Z",
      ...(leadExtra.labels ?? {}),
    },
  };
  const agents = new Map([[lead.id, lead]]);
  const listeners = new Set();
  const calls = [];
  const created = [];
  const cancelled = [];

  const snap = (a) => (a ? { ...a, labels: { ...(a.labels ?? {}) } } : null);
  const emitAgent = (id) => {
    const a = agents.get(id);
    if (!a) return;
    const ev = { kind: "agent", agent: snap(a) };
    for (const l of listeners) l(ev);
  };

  const backend = Object.create(RunnerBackend.prototype);
  backend.hooksState = { off: !enableRulesRefresh };
  backend.rulesRenderer = enableRulesRefresh ? async () => ({ hash: "h-new", text: "rules" }) : undefined;
  backend._rulesRefreshLocks = new Map();
  backend._rulesCompactSeenSeq = new Map();
  backend._rulesCompactInvalidatedSeq = new Map();
  backend._rulesHashFallback = new Map();
  backend._ownerStoppedIds = new Set([lead.id]);
  backend.busyRetryMs = 5;
  backend.selfAgentCaller = () => null;
  backend.subscribeEvents = (l) => {
    listeners.add(l);
    return () => listeners.delete(l);
  };
  backend.fetchAgent = async (id) => ({ agent: snap(agents.get(id)) });
  backend.listAgents = async () => [...agents.values()].map(snap);
  backend.updateAgent = async (id, { name, labels }) => {
    const a = agents.get(id);
    if (!a) return;
    if (labels) a.labels = { ...a.labels, ...labels };
    if (name) a.title = name;
  };
  backend.updateLabelsIf = async (id, op) => {
    calls.push({ kind: "labels-if", id, op });
    if (onLabelsIf) {
      const override = await onLabelsIf({ id, op, agents, emitAgent });
      if (override !== undefined) return override;
    }
    const a = agents.get(id);
    if (!a) throw new Error(`no such agent ${id}`);
    for (const [k, allowed] of Object.entries(op.ifLabels ?? {})) {
      if (!allowed.map(String).includes(String(a.labels?.[k] ?? "").trim())) {
        return { applied: false };
      }
    }
    a.labels = { ...a.labels, ...(op.labels ?? {}) };
    emitAgent(id);
    return { applied: true };
  };
  backend.createAgent = async (p) => {
    created.push(p);
    return { id: `rn-succ-${created.length}` };
  };
  backend.deleteHeartbeat = async () => {};
  backend.rc = {
    async request(method, path, body, opts) {
      calls.push({ kind: "rc", method, path, body, opts });
      if (method === "POST" && path.endsWith("/cancel")) {
        const id = decodeURIComponent(path.slice("/agents/".length, -"/cancel".length));
        cancelled.push({ id, opts });
        const a = agents.get(id);
        if (a) a.status = "idle";
        return { ok: true };
      }
      if (method === "POST" && path.endsWith("/input")) {
        const id = decodeURIComponent(path.slice("/agents/".length, -"/input".length));
        if (onInput) return await onInput({ id, body, opts, agents, emitAgent });
        const a = agents.get(id);
        if (a) {
          a.status = "running";
          emitAgent(id);
        }
        return { ok: true };
      }
      return { ok: true };
    },
  };

  return { lead, agents, calls, created, cancelled, backend, emitAgent };
}

test("M1 (rn-c5faebe1b932): owner resume under hard-cap pressure is not cancelled between delivery and clearing Stop", async (t) => {
  for (const enableRulesRefresh of [false, true]) {
    const rootDir = makeRoot();
    const baseHome = join(rootDir, "home");
    let midDeliveryEval = null;
    let w;
    const h = makeHarness({
      enableRulesRefresh,
      onInput: async ({ id, agents }) => {
        const a = agents.get(id);
        // Simulate runner accepting input and starting the turn BEFORE /input HTTP response returns.
        a.status = "running";
        // Deterministically fire token-watch right inside the delivery window.
        midDeliveryEval = w.evaluate({ ...a, labels: { ...a.labels } });
        await new Promise((r) => setImmediate(r));
        return { ok: true };
      },
    });
    const coordCalls = [];
    w = startTokenWatcher({
      runner: h.backend,
      rootDir,
      baseHome,
      watchCapSignals: false,
      coordinator: {
        async evaluateLead(agent) {
          coordCalls.push(agent);
          return { stage: "ok", triggered: false };
        },
      },
    });
    t.after(() => w.stop());

    const res = await h.backend.sendAgentPrompt(h.lead.id, "please continue", { owner: true });
    await midDeliveryEval;

    assert.equal(res?.ok, true);
    assert.equal(h.cancelled.length, 0, `owner resume must not be cancelled (rulesRefresh=${enableRulesRefresh})`);
    assert.equal(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], "", "vs.owner-stopped must be cleared");
    assert.equal(h.agents.get(h.lead.id).status, "running", "resumed turn must remain running");

    const labelsIdx = h.calls.findIndex((c) => c.kind === "labels-if" && c.op?.labels?.[OWNER_STOPPED_LABEL] === "");
    const inputIdx = h.calls.findIndex((c) => c.kind === "rc" && c.path.endsWith("/input"));
    assert.ok(labelsIdx >= 0 && inputIdx >= 0 && labelsIdx < inputIdx, "Stop must be CAS-cleared before /input delivery");
  }

  // Also verify cross-process case: watcher uses a separate runner client without waitOwnerResumePending.
  {
    const rootDir = makeRoot();
    const baseHome = join(rootDir, "home");
    let midDeliveryEval = null;
    let w;
    const h = makeHarness({
      onInput: async ({ id, agents }) => {
        const a = agents.get(id);
        a.status = "running";
        midDeliveryEval = w.evaluate({ ...a, labels: { ...a.labels } });
        await new Promise((r) => setImmediate(r));
        return { ok: true };
      },
    });
    const separateWatcherRunner = {
      subscribeEvents: h.backend.subscribeEvents,
      fetchAgent: h.backend.fetchAgent,
      listAgents: h.backend.listAgents,
      updateAgent: h.backend.updateAgent,
      updateLabelsIf: h.backend.updateLabelsIf,
      createAgent: h.backend.createAgent,
      deleteHeartbeat: h.backend.deleteHeartbeat,
      cancelAgent: (id, opts) => h.backend.cancelAgent(id, opts),
    };
    w = startTokenWatcher({
      runner: separateWatcherRunner,
      rootDir,
      baseHome,
      watchCapSignals: false,
      coordinator: {
        async evaluateLead() {
          return { stage: "ok", triggered: false };
        },
      },
    });
    t.after(() => w.stop());

    const res = await h.backend.sendAgentPrompt(h.lead.id, "cross-process resume", { owner: true });
    await midDeliveryEval;

    assert.equal(res?.ok, true);
    assert.equal(h.cancelled.length, 0, "cross-process watcher must not cancel owner resume");
    assert.equal(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], "");
  }
});

test("M1 (rn-c5faebe1b932): owner resume under quota/cap pressure is not cancelled and does not bypass normal quota evaluation", async (t) => {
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

  let w;
  let midDeliveryEval = null;
  const h = makeHarness({
    leadExtra: {
      lastUsage: { contextWindowUsedTokens: 30_000, inputTokens: 30_000 },
    },
    onInput: async ({ id, agents }) => {
      const a = agents.get(id);
      a.status = "running";
      // Fire token-watch during the delivery window (starts while /input is in flight).
      midDeliveryEval = w.evaluate({ ...a, labels: { ...a.labels } });
      await new Promise((r) => setImmediate(r));
      return { ok: true };
    },
  });
  const coordCalls = [];
  w = startTokenWatcher({
    runner: h.backend,
    rootDir,
    baseHome,
    watchCapSignals: false,
    coordinator: {
      async evaluateLead(agent) {
        coordCalls.push(agent);
        return { stage: "quota-check", triggered: false };
      },
    },
  });
  t.after(() => w.stop());

  const res = await h.backend.sendAgentPrompt(h.lead.id, "continue on capped provider", { owner: true });
  await midDeliveryEval;

  assert.equal(res?.ok, true);
  assert.equal(h.cancelled.length, 0, "owner resume under quota pressure must not be cancelled");
  assert.equal(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], "", "vs.owner-stopped cleared");
  assert.ok(coordCalls.length >= 1, "normal lead coordinator evaluation must still run after resume (no quota bypass)");
});

test("M1 (rn-c5faebe1b932): failed or undelivered owner input restores Stop and prevents concurrent automation/serverPing from resuming", async (t) => {
  // 1) /input throws while in flight; concurrent serverPing and token-watch event arrive mid-flight.
  {
    const rootDir = makeRoot();
    const baseHome = join(rootDir, "home");
    const inputStarted = deferred();
    const releaseInput = deferred();
    const h = makeHarness({
      onInput: async () => {
        inputStarted.resolve();
        await releaseInput.promise;
        throw new Error("runner rejected input");
      },
    });
    const coordCalls = [];
    const w = startTokenWatcher({
      runner: h.backend,
      rootDir,
      baseHome,
      watchCapSignals: false,
      coordinator: {
        async evaluateLead(agent) {
          coordCalls.push(agent);
          return { stage: "handoff", triggered: true };
        },
      },
    });
    t.after(() => w.stop());

    const sendPromise = h.backend.sendAgentPrompt(h.lead.id, "resume attempt", { owner: true });
    await inputStarted.promise;

    // While /input is in flight (Stop temporarily cleared), trigger both serverPing (fast path, no rules-refresh lock) and token-watch.
    const pingPromise = h.backend.sendAgentPrompt(h.lead.id, "/compact", { serverPing: true });
    const evalPromise = w.evaluate({ ...h.agents.get(h.lead.id), labels: { ...h.agents.get(h.lead.id).labels } });

    await assert.rejects(
      () => pingPromise,
      (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
      "concurrent serverPing must be refused while owner resume is unconfirmed",
    );

    // Fail the owner /input now.
    releaseInput.resolve();
    await assert.rejects(() => sendPromise, /runner rejected input/);
    await evalPromise;

    assert.equal(
      h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL],
      "2027-01-01T06:00:00.000Z",
      "failed owner input must restore vs.owner-stopped",
    );
    assert.equal(coordCalls.length, 0, "token-watch must not run automation when owner input fails");
    assert.equal(h.cancelled.length, 0, "idle stopped lead must not be cancelled");
    assert.equal(h.created.length, 0, "no successor spawned");
  }

  // 2) /input returns delivered: false -> restores Stop.
  {
    const h = makeHarness({
      onInput: async () => ({ ok: true, delivered: false }),
    });
    const res = await h.backend.sendAgentPrompt(h.lead.id, "undelivered attempt", { owner: true });
    assert.equal(res?.delivered, false);
    assert.equal(
      h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL],
      "2027-01-01T06:00:00.000Z",
      "undelivered owner input must restore vs.owner-stopped",
    );
  }
});

test("M1 (rn-c5faebe1b932): concurrent newer Stop (T2) is preserved across both clear and failure rollback", async () => {
  const T2 = "2027-01-01T06:05:00.000Z";

  // 1) Newer Stop T2 lands before pre-delivery CAS clear runs.
  {
    let stampedT2 = false;
    const h = makeHarness({
      onLabelsIf: async ({ id, agents }) => {
        if (!stampedT2) {
          stampedT2 = true;
          agents.get(id).labels[OWNER_STOPPED_LABEL] = T2;
        }
        return undefined; // fall through to CAS check
      },
    });
    await h.backend.sendAgentPrompt(h.lead.id, "stale resume", { owner: true });
    assert.equal(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], T2, "newer Stop T2 before CAS-clear must be preserved");
  }

  // 2) Newer Stop T2 lands during /input and /input succeeds -> T2 preserved.
  {
    const h = makeHarness({
      onInput: async ({ id, agents }) => {
        agents.get(id).labels[OWNER_STOPPED_LABEL] = T2;
        return { ok: true };
      },
    });
    await h.backend.sendAgentPrompt(h.lead.id, "resume racing stop", { owner: true });
    assert.equal(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], T2, "newer Stop T2 during successful /input must be preserved");
  }

  // 3) Newer Stop T2 lands during /input and /input fails -> rollback CAS must NOT overwrite T2 with older T1.
  {
    const h = makeHarness({
      onInput: async ({ id, agents }) => {
        agents.get(id).labels[OWNER_STOPPED_LABEL] = T2;
        throw new Error("cancelled by newer Stop");
      },
    });
    await assert.rejects(() => h.backend.sendAgentPrompt(h.lead.id, "resume failing after T2", { owner: true }), /cancelled by newer Stop/);
    assert.equal(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], T2, "rollback must preserve newer Stop T2 instead of overwriting with T1");
  }
});

test("M1 (rn-c5faebe1b932): automation never resumes stopped lead and running stopped lead still enforces cap/quota", async (t) => {
  const rootDir = makeRoot();
  const baseHome = join(rootDir, "home");
  const h = makeHarness({
    leadExtra: { status: "running" },
  });

  // 1) Automated serverPing (even with owner: true) is refused and never clears Stop.
  await assert.rejects(
    () => h.backend.sendAgentPrompt(h.lead.id, "auto ping", { owner: true, serverPing: true }),
    (err) => err?.code === "OWNER_STOPPED" && err?.status === 409,
  );
  assert.equal(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], "2027-01-01T06:00:00.000Z");

  // 2) Non-owner send never clears Stop.
  await h.backend.sendAgentPrompt(h.lead.id, "non-owner msg", { owner: false });
  assert.equal(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], "2027-01-01T06:00:00.000Z");

  // 3) Running owner-stopped lead over hard cap with NO owner resume is still cancelled (no quota/cap bypass).
  const w = startTokenWatcher({ runner: h.backend, rootDir, baseHome, watchCapSignals: false });
  t.after(() => w.stop());
  await w.evaluate({ ...h.agents.get(h.lead.id), labels: { ...h.agents.get(h.lead.id).labels } });
  assert.equal(h.cancelled.length, 1, "running stopped lead over hard cap must still be cancelled");
  assert.equal(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], "2027-01-01T06:00:00.000Z");
});

test("M1 (rn-4c70ffef2a08): cancelAgent preserves durable Stop across concurrent handoff-capped-retry label churn and CAS contention", async () => {
  // 1) Concurrent handoff-capped-retry-* churn between fetchAgent and updateLabelsIf.
  {
    let churned = false;
    const h = makeHarness({
      leadExtra: {
        status: "running",
        labels: {
          [OWNER_STOPPED_LABEL]: "",
          "handoff-capped-retry-at": "2027-01-01T06:00:00.000Z",
          "handoff-capped-retry-count": "2",
          "handoff-capped-retry-next": "2027-01-01T06:05:00.000Z",
        },
      },
      onLabelsIf: async ({ id, agents }) => {
        if (!churned) {
          churned = true;
          const a = agents.get(id);
          a.labels["handoff-capped-retry-count"] = "3";
          a.labels["handoff-capped-retry-next"] = "2027-01-01T06:10:00.000Z";
        }
        return undefined;
      },
    });
    h.backend._ownerStoppedIds.clear();

    await h.backend.cancelAgent(h.lead.id, { owner: true });

    const finalLabels = h.agents.get(h.lead.id).labels;
    assert.ok(finalLabels[OWNER_STOPPED_LABEL], "vs.owner-stopped must be durably stamped despite retry label churn");
    assert.equal(finalLabels["handoff-capped-retry-at"], "", "handoff-capped-retry-at cleared");
    assert.equal(finalLabels["handoff-capped-retry-count"], "", "handoff-capped-retry-count cleared");
    assert.equal(finalLabels["handoff-capped-retry-next"], "", "handoff-capped-retry-next cleared");
    assert.equal(h.cancelled.length, 1, "immediate /cancel executed");
  }

  // 2) Transient CAS contention ({ applied: false } once) retries within bounded pre-cancel attempts before /cancel.
  {
    let casCalls = 0;
    const h = makeHarness({
      leadExtra: { status: "running", labels: { [OWNER_STOPPED_LABEL]: "" } },
      onLabelsIf: async () => {
        casCalls += 1;
        if (casCalls === 1) return { applied: false };
        return undefined;
      },
    });
    h.backend._ownerStoppedIds.clear();

    await h.backend.cancelAgent(h.lead.id, { owner: true });

    assert.equal(casCalls, 2);
    assert.ok(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], "vs.owner-stopped persisted on bounded CAS retry");
    assert.equal(h.cancelled.length, 1);
    const lastLabelsIdx = h.calls.map((c) => c.kind).lastIndexOf("labels-if");
    const cancelIdx = h.calls.findIndex((c) => c.kind === "rc" && c.path.endsWith("/cancel"));
    assert.ok(lastLabelsIdx >= 0 && cancelIdx >= 0 && lastLabelsIdx < cancelIdx, "CAS retry completed before /cancel");
  }
});

test("M1 (rn-4c70ffef2a08): cancelAgent recovers from initial fetch failure and transient update failures while preserving immediate cancel", async () => {
  // 1) Initial fetchAgent fails transiently -> /cancel still runs immediately -> post-cancel recovery persists Stop.
  {
    const h = makeHarness({
      leadExtra: {
        status: "running",
        labels: {
          [OWNER_STOPPED_LABEL]: "",
          "handoff-capped-retry-at": "2027-01-01T06:00:00.000Z",
          "handoff-capped-retry-count": "1",
          "handoff-capped-retry-next": "2027-01-01T06:05:00.000Z",
        },
      },
    });
    h.backend._ownerStoppedIds.clear();
    h.backend.ownerStopRetryDelayMs = 1;
    let fetchCount = 0;
    const origFetch = h.backend.fetchAgent;
    h.backend.fetchAgent = async (id) => {
      fetchCount += 1;
      if (fetchCount === 1) throw Object.assign(new Error("runner ECONNRESET"), { code: "ECONNRESET" });
      return origFetch(id);
    };

    await h.backend.cancelAgent(h.lead.id, { owner: true });

    assert.equal(h.cancelled.length, 1, "/cancel ran immediately despite initial fetch failure");
    assert.ok(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], "post-cancel recovery stamped vs.owner-stopped");
    assert.equal(h.agents.get(h.lead.id).labels["handoff-capped-retry-at"], "");
    const cancelIdx = h.calls.findIndex((c) => c.kind === "rc" && c.path.endsWith("/cancel"));
    const labelsIdx = h.calls.findIndex((c) => c.kind === "labels-if");
    assert.ok(cancelIdx >= 0 && labelsIdx > cancelIdx, "/cancel ran before post-cancel recovery");
  }

  // 2) Initial fetch failure + runner reports 'is not running' -> post-cancel recovery persists Stop and resolves cleanly.
  {
    const h = makeHarness({
      leadExtra: { status: "idle", labels: { [OWNER_STOPPED_LABEL]: "" } },
    });
    h.backend._ownerStoppedIds.clear();
    h.backend.ownerStopRetryDelayMs = 1;
    let fetchCount = 0;
    const origFetch = h.backend.fetchAgent;
    h.backend.fetchAgent = async (id) => {
      fetchCount += 1;
      if (fetchCount === 1) throw new Error("transient 503");
      return origFetch(id);
    };
    const origReq = h.backend.rc.request.bind(h.backend.rc);
    h.backend.rc.request = async (method, path, body, opts) => {
      if (method === "POST" && path.endsWith("/cancel")) {
        h.cancelled.push({ id: h.lead.id, opts });
        throw new Error(`agent ${h.lead.id} is not running`);
      }
      return origReq(method, path, body, opts);
    };

    await h.backend.cancelAgent(h.lead.id, { owner: true });
    assert.equal(h.cancelled.length, 1);
    assert.ok(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL]);
  }

  // 3) Transient updateLabelsIf failures across pre-cancel and post-cancel retry #1, then succeeds on retry #2.
  {
    let updateAttempts = 0;
    const h = makeHarness({
      leadExtra: { status: "running", labels: { [OWNER_STOPPED_LABEL]: "" } },
      onLabelsIf: async () => {
        updateAttempts += 1;
        if (updateAttempts <= 2) throw Object.assign(new Error("transient 503"), { status: 503 });
        return undefined;
      },
    });
    h.backend._ownerStoppedIds.clear();
    h.backend.ownerStopRetryDelayMs = 1;

    await h.backend.cancelAgent(h.lead.id, { owner: true });

    assert.equal(h.cancelled.length, 1, "immediate /cancel preserved");
    assert.equal(updateAttempts, 3, "1 pre-cancel attempt + 2 post-cancel bounded attempts");
    assert.ok(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], "vs.owner-stopped persisted after transient failures");
  }

  // 4) Initial fetch failure on a worker (non-lead) -> post-cancel recovery sees worker and does not stamp Stop or error.
  {
    const h = makeHarness({
      leadExtra: { status: "running", labels: { role: "worker", [OWNER_STOPPED_LABEL]: "" } },
    });
    h.backend._ownerStoppedIds.clear();
    h.backend.ownerStopRetryDelayMs = 1;
    let fetchCount = 0;
    const origFetch = h.backend.fetchAgent;
    h.backend.fetchAgent = async (id) => {
      fetchCount += 1;
      if (fetchCount === 1) throw new Error("transient fetch blip");
      return origFetch(id);
    };

    await h.backend.cancelAgent(h.lead.id, { owner: true });
    assert.equal(h.cancelled.length, 1);
    assert.equal(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], "");
  }
});

test("M1 (rn-4c70ffef2a08): cancelAgent surfaces unresolved Stop persistence explicitly after bounded retries while preserving immediate cancel", async () => {
  // 1) Persistent transport error on updateLabelsIf.
  {
    let updateAttempts = 0;
    const h = makeHarness({
      leadExtra: { status: "running", labels: { [OWNER_STOPPED_LABEL]: "" } },
      onLabelsIf: async () => {
        updateAttempts += 1;
        throw Object.assign(new Error("runner storage unavailable"), { status: 503 });
      },
    });
    h.backend._ownerStoppedIds.clear();
    h.backend.ownerStopRetryDelayMs = 1;
    h.backend.ownerStopPostCancelAttempts = 3;

    await assert.rejects(
      () => h.backend.cancelAgent(h.lead.id, { owner: true }),
      (err) =>
        err?.code === "OWNER_STOP_PERSIST_FAILED" &&
        err?.status === 503 &&
        err?.cancelled === true &&
        /failed to persist vs\.owner-stopped/i.test(err.message),
    );
    assert.equal(h.cancelled.length, 1, "immediate /cancel must still execute even when persistence fails");
    assert.equal(updateAttempts, 4, "bounded attempts: 1 pre-cancel + 3 post-cancel");
  }

  // 2) Persistent CAS rejection ({ applied: false }) across bounded retries.
  {
    let updateAttempts = 0;
    const h = makeHarness({
      leadExtra: { status: "running", labels: { [OWNER_STOPPED_LABEL]: "" } },
      onLabelsIf: async () => {
        updateAttempts += 1;
        return { applied: false };
      },
    });
    h.backend._ownerStoppedIds.clear();
    h.backend.ownerStopRetryDelayMs = 1;
    h.backend.ownerStopPreCancelAttempts = 2;
    h.backend.ownerStopPostCancelAttempts = 2;

    await assert.rejects(
      () => h.backend.cancelAgent(h.lead.id, { owner: true }),
      (err) => err?.code === "OWNER_STOP_PERSIST_FAILED" && err?.status === 503 && err?.cancelled === true,
    );
    assert.equal(h.cancelled.length, 1);
    assert.equal(updateAttempts, 4, "bounded attempts: 2 pre-cancel + 2 post-cancel");
  }
});

test("M1 (rn-4c70ffef2a08): cancelAgent post-cancel recovery does not clobber later owner send, resume, or newer Stop", async () => {
  // 1) Later owner send starts right after /cancel (while cancelAgent is entering post-cancel recovery) -> must not be clobbered.
  {
    const h = makeHarness({
      leadExtra: { status: "running", labels: { [OWNER_STOPPED_LABEL]: "" } },
    });
    h.backend._ownerStoppedIds.clear();
    h.backend.ownerStopRetryDelayMs = 1;
    let fetchCount = 0;
    const origFetch = h.backend.fetchAgent;
    h.backend.fetchAgent = async (id) => {
      fetchCount += 1;
      if (fetchCount === 1) throw new Error("initial fetch failed");
      return origFetch(id);
    };
    const origReq = h.backend.rc.request.bind(h.backend.rc);
    let laterSendPromise = null;
    h.backend.rc.request = async (method, path, body, opts) => {
      const res = await origReq(method, path, body, opts);
      if (method === "POST" && path.endsWith("/cancel")) {
        // Owner immediately sends a new message after cancel completes.
        laterSendPromise = h.backend.sendAgentPrompt(h.lead.id, "continue now", { owner: true });
        await laterSendPromise;
      }
      return res;
    };

    await h.backend.cancelAgent(h.lead.id, { owner: true });
    await laterSendPromise;

    assert.equal(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], "", "later owner send must not be clobbered by stale Stop retry");
    assert.equal(h.agents.get(h.lead.id).status, "running");
  }

  // 2) Cross-process owner resume clears previously observed Stop T0 before retry -> must not re-stamp Stop.
  {
    let clearedByExternalResume = false;
    const h = makeHarness({
      leadExtra: { status: "running", labels: { [OWNER_STOPPED_LABEL]: "2027-01-01T06:00:00.000Z" } },
      onLabelsIf: async ({ id, agents }) => {
        if (!clearedByExternalResume) {
          clearedByExternalResume = true;
          agents.get(id).labels[OWNER_STOPPED_LABEL] = "";
          return { applied: false };
        }
        return undefined;
      },
    });
    h.backend.ownerStopRetryDelayMs = 1;

    await h.backend.cancelAgent(h.lead.id, { owner: true });
    assert.equal(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], "", "externally cleared Stop must not be clobbered");
  }

  // 3) Newer concurrent Stop T2 lands -> preserved without overwriting T2, while retry labels are cleared.
  {
    const T2 = "2027-01-01T06:59:59.000Z";
    let stampedNewer = false;
    const h = makeHarness({
      leadExtra: {
        status: "running",
        labels: {
          [OWNER_STOPPED_LABEL]: "",
          "handoff-capped-retry-at": "2027-01-01T06:00:00.000Z",
        },
      },
      onLabelsIf: async ({ id, agents }) => {
        if (!stampedNewer) {
          stampedNewer = true;
          agents.get(id).labels[OWNER_STOPPED_LABEL] = T2;
          return { applied: false };
        }
        return undefined;
      },
    });
    h.backend._ownerStoppedIds.clear();

    await h.backend.cancelAgent(h.lead.id, { owner: true });
    assert.equal(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], T2, "newer Stop T2 preserved");
    assert.equal(h.agents.get(h.lead.id).labels["handoff-capped-retry-at"], "", "retry label cleared");
  }
});

test("L2 (rn-4c70ffef2a08): overlapping failed and successful owner sends never restore stale Stop", async () => {
  // 1) Send A (normal path) clears Stop and is in-flight; overlapping Send B (fast path: resendOwnerInput)
  // succeeds before Send A fails -> stale Stop NOT restored.
  {
    const sendAStarted = deferred();
    const releaseSendA = deferred();
    let inputCount = 0;
    const h = makeHarness({
      onInput: async ({ id, body, agents, emitAgent }) => {
        inputCount += 1;
        if (inputCount === 1) {
          sendAStarted.resolve();
          await releaseSendA.promise;
          throw new Error("send A failed");
        }
        const a = agents.get(id);
        a.status = "running";
        emitAgent(id);
        return { ok: true, text: body.text };
      },
    });

    const sendA = h.backend.sendAgentPrompt(h.lead.id, "first (will fail)", { owner: true });
    await sendAStarted.promise;

    const sendBRes = await h.backend.sendAgentPrompt(h.lead.id, "second (succeeds)", { owner: true, resendOwnerInput: true });
    assert.equal(sendBRes?.ok, true);

    releaseSendA.resolve();
    await assert.rejects(() => sendA, /send A failed/);

    assert.equal(
      h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL],
      "",
      "failed Send A must not restore stale Stop after overlapping Send B succeeded",
    );
  }

  // 2) Send A (fast path) fails BEFORE overlapping Send B (normal path) finishes, then Send B succeeds -> stale Stop NOT restored.
  {
    const sendAStarted = deferred();
    const sendBStarted = deferred();
    const releaseSendA = deferred();
    const releaseSendB = deferred();
    let inputCount = 0;
    const h = makeHarness({
      onInput: async ({ id, agents, emitAgent }) => {
        inputCount += 1;
        if (inputCount === 1) {
          sendAStarted.resolve();
          await releaseSendA.promise;
          return { ok: true, delivered: false };
        }
        sendBStarted.resolve();
        await releaseSendB.promise;
        const a = agents.get(id);
        a.status = "running";
        emitAgent(id);
        return { ok: true };
      },
    });

    const sendA = h.backend.sendAgentPrompt(h.lead.id, "first (undelivered)", { owner: true, resendOwnerInput: true });
    await sendAStarted.promise;

    const sendB = h.backend.sendAgentPrompt(h.lead.id, "second (succeeds later)", { owner: true });
    await sendBStarted.promise;

    releaseSendA.resolve();
    const resA = await sendA;
    assert.equal(resA?.delivered, false);
    assert.equal(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], "", "Stop must not be restored while Send B is still in-flight");

    releaseSendB.resolve();
    const resB = await sendB;
    assert.equal(resB?.ok, true);
    assert.equal(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], "", "Stop remains cleared after Send B succeeds");
  }

  // 3) Both overlapping Send A and Send B fail -> Stop IS restored once the last overlapping send finishes.
  {
    const sendAStarted = deferred();
    const sendBStarted = deferred();
    const releaseSendA = deferred();
    const releaseSendB = deferred();
    let inputCount = 0;
    const h = makeHarness({
      onInput: async () => {
        inputCount += 1;
        if (inputCount === 1) {
          sendAStarted.resolve();
          await releaseSendA.promise;
          throw new Error("send A failed");
        }
        sendBStarted.resolve();
        await releaseSendB.promise;
        throw new Error("send B failed");
      },
    });

    const sendA = h.backend.sendAgentPrompt(h.lead.id, "first (fails)", { owner: true });
    await sendAStarted.promise;
    const sendB = h.backend.sendAgentPrompt(h.lead.id, "second (also fails)", { owner: true, resendOwnerInput: true });
    await sendBStarted.promise;

    releaseSendA.resolve();
    await assert.rejects(() => sendA, /send A failed/);
    assert.equal(h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL], "", "not restored until last overlapping send settles");

    releaseSendB.resolve();
    await assert.rejects(() => sendB, /send B failed/);
    assert.equal(
      h.agents.get(h.lead.id).labels[OWNER_STOPPED_LABEL],
      "2027-01-01T06:00:00.000Z",
      "Stop restored once all overlapping owner sends fail",
    );
  }
});
