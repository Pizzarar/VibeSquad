// EXP14 (@per idea-1518): worker context arm vs.ctx=120|160 for Opus/Sonnet WORKER spawns only. 120 = today's ladder,
// 160 = first context rung (WIP + wrap-up) at 160k. Alternation per lane by label counts; crossing fields on the metric lines.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { callTool, createContext } from "../server/mcp/tools.mjs";
import {
  CTX_ARMS, CTX_LABEL, CTX_REASON_LABEL, countCtx, ctxMetricSuffix, ctxOfAgent, ctxThresholds, decideCtx, isCtxModel, normalizeCtx, pickCtx,
} from "../server/exp14-ctx.mjs";
import { WORKER_HARD_DEFAULT, WORKER_SOFT_DEFAULT, WORKER_WIP_DEFAULT, createWorkerContextGuard } from "../server/worker-context-guard.mjs";
import { startTokenWatcher } from "../server/token-watch.mjs";
import { verifiedIdentity } from "./helpers/agent-token.mjs";
import { USER_PROFILES } from "./helpers/route-golden.mjs";

process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
const tmpDirs = [];
const mk = (p) => { const d = mkdtempSync(join(tmpdir(), p)); tmpDirs.push(d); return d; };
test.after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true }); } catch {} } });

const BASE = { wipTokens: WORKER_WIP_DEFAULT, softTokens: WORKER_SOFT_DEFAULT, hardTokens: WORKER_HARD_DEFAULT };
const w = (id, labels = {}, extra = {}) => ({ wakeVersion: 1, wakeOrigins: [], id, title: `W-${id}`, status: "running", model: "claude-sonnet-5-5", labels: { role: "worker", team: "mx", lane: "feat", ...labels }, ...extra });

// ---- pure helpers -----------------------------------------------------------------------------------------------------

test("arms + label values: 120 | 160 only; Opus/Sonnet models only", () => {
  assert.deepEqual(CTX_ARMS, ["120", "160"]);
  assert.deepEqual(["120", "160", " 160k ", 120, "140", "", undefined, "x"].map(normalizeCtx), ["120", "160", "160", "120", "", "", "", ""]);
  for (const m of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-sonnet-5-5-medium", "claude-opus-5-5-high", "sonnet", "opus", "sonnet[1m]"]) assert.equal(isCtxModel(m), true, m);
  for (const m of ["claude-haiku-5-5", "claude-fable-5-2", "gemini-4-neon", "gemini-4-carbon", "deepseek/deepseek-v4-pro", "", undefined]) assert.equal(isCtxModel(m), false, String(m));
});

test("countCtx + pickCtx: alternation 120 -> 160 -> 120 per lane; overrides, other lanes, leads, digests, other models never count", () => {
  const lane = [];
  const seen = [];
  for (let i = 0; i < 6; i++) {
    const ctx = pickCtx(countCtx(lane, { lane: "feat", team: "mx" }));
    seen.push(ctx);
    lane.push(w(`a${i}`, { [CTX_LABEL]: ctx, [CTX_REASON_LABEL]: "alternation" }));
  }
  assert.deepEqual(seen, ["120", "160", "120", "160", "120", "160"]);
  const noise = [
    w("o1", { [CTX_LABEL]: "160", [CTX_REASON_LABEL]: "override" }),
    w("x1", { [CTX_LABEL]: "160", lane: "other" }),
    w("t1", { [CTX_LABEL]: "160", team: "zz" }),
    w("g1", { [CTX_LABEL]: "160" }, { model: "gemini-4-neon" }),
    w("d1", { [CTX_LABEL]: "160", digestFor: "rn-x" }),
    w("l1", { [CTX_LABEL]: "160", role: "lead", lead: "feat" }),
    w("r1", { [CTX_LABEL]: "160", respawnedAs: "rn-y" }),
    { agent: w("e1", { [CTX_LABEL]: "120" }) }, // entries shape
  ];
  assert.deepEqual(countCtx([...lane, ...noise], { lane: "feat", team: "mx" }), { 120: 4, 160: 3 });
  assert.deepEqual(countCtx(noise, { lane: "" }), { 120: 0, 160: 0 }, "no lane: nothing counts");
});

test("decideCtx: only opus/sonnet workers in a lane get an arm; override kept; list failure fails open", async () => {
  const listAgents = async () => [w("a", { [CTX_LABEL]: "120" })];
  const base = { role: "worker", model: "claude-opus-5-5", lane: "feat", team: "mx", listAgents };
  assert.deepEqual(await decideCtx(base), { ctx: "160", reason: "alternation", counts: { 120: 1, 160: 0 } });
  assert.deepEqual(await decideCtx({ ...base, model: "claude-sonnet-5-5" }), { ctx: "160", reason: "alternation", counts: { 120: 1, 160: 0 } });
  for (const over of [{ asLead: true }, { role: "lead" }, { role: "brainstorm" }, { role: "digest" }, { lane: "" }, { model: "gemini-4-neon" }, { model: "claude-haiku-5-5" }, { model: "" }, { enabled: false }]) {
    assert.equal(await decideCtx({ ...base, ...over }), null, JSON.stringify(over));
  }
  assert.deepEqual(await decideCtx({ ...base, labels: { [CTX_LABEL]: "120" } }), { ctx: "120", reason: "override", counts: null });
  assert.deepEqual(await decideCtx({ ...base, labels: { [CTX_LABEL]: "999" } }), { ctx: "160", reason: "alternation", counts: { 120: 1, 160: 0 } }, "invalid override ignored");
  assert.deepEqual(await decideCtx({ ...base, listAgents: async () => { throw new Error("down"); } }), { ctx: null, reason: "fail-open", counts: null });
  assert.equal(await decideCtx({ ...base, model: "gemini-4-neon", labels: { [CTX_LABEL]: "160" } }), null, "an override never arms another model");
});

test("ctxThresholds: 120 = configured ladder unchanged; 160 = WIP + wrap-up at 160k, hard kept; unarmed / non-worker / other model untouched", () => {
  assert.deepEqual(ctxThresholds(BASE, w("a", { [CTX_LABEL]: "120" })), { ...BASE, ctx: "120" });
  assert.deepEqual(ctxThresholds(BASE, w("a", { [CTX_LABEL]: "160" })), { wipTokens: 160_000, softTokens: 160_000, hardTokens: WORKER_HARD_DEFAULT, ctx: "160" });
  const custom = { wipTokens: 100_000, softTokens: 180_000, hardTokens: 170_000 };
  assert.deepEqual(ctxThresholds(custom, w("a", { [CTX_LABEL]: "120" })), { ...custom, ctx: "120" }, "control keeps a team override as is");
  assert.deepEqual(ctxThresholds(custom, w("a", { [CTX_LABEL]: "160" })), { wipTokens: 160_000, softTokens: 180_000, hardTokens: 180_000, ctx: "160" }, "never lowers a rung; hard >= soft");
  for (const a of [
    w("a"),
    w("a", { [CTX_LABEL]: "160" }, { model: "gemini-4-neon" }),
    w("a", { [CTX_LABEL]: "160", "vs.model": "gemini-4-carbon" }, { model: "" }),
    w("a", { [CTX_LABEL]: "160", role: "lead", lead: "feat" }),
    w("a", { [CTX_LABEL]: "160", role: "brainstorm" }),
    w("a", { [CTX_LABEL]: "160", digestFor: "rn-x" }),
  ]) {
    assert.equal(ctxThresholds(BASE, a), BASE, JSON.stringify(a.labels));
    assert.equal(ctxOfAgent(a), "");
  }
  assert.equal(ctxOfAgent(w("a", { [CTX_LABEL]: "160", "vs.model": "claude-opus-5-5" }, { model: "" })), "160", "vs.model label names the model when the snapshot has none");
  assert.equal(ctxMetricSuffix(w("a"), "", "handoff"), "");
  assert.equal(ctxMetricSuffix(w("a"), "160", "handoff"), " ctx=160 model=claude-sonnet-5-5 outcome=handoff");
});

// ---- worker guard at runtime ------------------------------------------------------------------------------------------

function guard() {
  const sent = [];
  const logs = [];
  const g = createWorkerContextGuard({
    baseHome: mk("exp14-home-"),
    sendMessage: async (id, text, opts) => { sent.push({ id, text, steer: Boolean(opts?.steerOnly) }); return opts?.steerOnly ? { delivered: true } : undefined; },
    getAgent: async (id) => (id === "rn-lead" ? { id, labels: { role: "lead", team: "mx", lane: "feat" } } : null),
    currentStatus: async () => "running",
    getThresholds: () => ({ ...BASE }),
    log: ({ text }) => logs.push(text),
  });
  return { g, sent, logs };
}
const usageAt = (a, tokens) => ({ ...a, lastUsage: { contextWindowUsedTokens: tokens } });
const nudges = (sent, id) => sent.filter((s) => s.id === id);

test("guard: metric-only — vs.ctx=120 logs WIP 120k / soft 150k; vs.ctx=160 is silent until 160k, then logs soft 160k; zero messages sent", async () => {
  const { g, sent, logs } = guard();
  const ctl = w("rn-c", { "vs.parent": "rn-lead", [CTX_LABEL]: "120" });
  const arm = w("rn-t", { "vs.parent": "rn-lead", [CTX_LABEL]: "160" }, { model: "claude-opus-5-5" });
  for (const t of [125_000, 152_000, 159_000, 162_000]) {
    await g.evaluateWorker(usageAt(ctl, t));
    await g.evaluateWorker(usageAt(arm, t));
  }
  assert.deepEqual(nudges(sent, "rn-c"), []);
  assert.deepEqual(nudges(sent, "rn-t"), []);
  assert.deepEqual(sent, []);
  assert.deepEqual(logs, [
    "worker-context wip rn-c 125k (wip 120k) ctx=120 model=claude-sonnet-5-5 outcome=wip",
    "worker-context soft rn-c 152k (soft 150k) ctx=120 model=claude-sonnet-5-5 outcome=handoff",
    "worker-context wip rn-t 162k (wip 160k) ctx=160 model=claude-opus-5-5 outcome=wip",
    "worker-context soft rn-t 162k (soft 160k) ctx=160 model=claude-opus-5-5 outcome=handoff",
  ]);
});

test("guard: hard rung logs outcome=fail with the arm; unarmed / gemini workers keep metric-only lines without ctx suffix", async () => {
  const { g, logs, sent } = guard();
  const arm = w("rn-t", { "vs.parent": "rn-lead", [CTX_LABEL]: "160" });
  await g.evaluateWorker(usageAt(arm, 165_000));
  await g.evaluateWorker(usageAt(arm, 255_000));
  const plain = w("rn-p", { "vs.parent": "rn-lead" });
  const gem = w("rn-g", { "vs.parent": "rn-lead", [CTX_LABEL]: "160" }, { model: "gemini-4-neon" });
  for (const a of [plain, gem]) {
    await g.evaluateWorker(usageAt(a, 125_000));
    await g.evaluateWorker(usageAt(a, 152_000));
  }
  assert.deepEqual(sent, []);
  assert.deepEqual(logs, [
    "worker-context wip rn-t 165k (wip 160k) ctx=160 model=claude-sonnet-5-5 outcome=wip",
    "worker-context soft rn-t 165k (soft 160k) ctx=160 model=claude-sonnet-5-5 outcome=handoff",
    "worker-context hard rn-t 255k (hard 250k) running ctx=160 model=claude-sonnet-5-5 outcome=fail",
    "worker-context wip rn-p 125k (wip 120k)",
    "worker-context soft rn-p 152k (soft 150k)",
    "worker-context wip rn-g 125k (wip 120k)",
    "worker-context soft rn-g 152k (soft 150k)",
  ]);
});

test("token-watch: leads and Buddies never read vs.ctx; workers never reach the compactor (K2 order untouched)", async () => {
  const evaluated = [];
  const compacts = [];
  const lead = usageAt(w("rn-l", { role: "lead", lead: "feat", [CTX_LABEL]: "160" }), 170_000);
  const runner = { subscribeEvents: () => () => {}, updateAgent: async () => {}, sendAgentPrompt: async () => ({ delivered: true }), fetchAgent: async id => ({ agent: id === lead.id ? lead : null }) };
  const tw = startTokenWatcher({
    runner,
    rootDir: mk("exp14-root-"),
    isAsleep: () => false,
    compactor: { run: async (a) => { compacts.push(a.id); return { outcome: "ok" }; } },
    coordinator: { evaluateLead: async (a) => { evaluated.push(["lead", a.id, a.labels[CTX_LABEL]]); return null; } },
    workerGuard: { evaluateWorker: async (a) => { evaluated.push(["worker", a.id, ctxOfAgent(a)]); return null; }, observeWorker: () => null },
    getBuddyThresholds: () => ({ warnTokens: 900_000, restartTokens: 990_000 }),
  });
  await tw.evaluate(lead);
  await tw.evaluate(usageAt(w("rn-w", { [CTX_LABEL]: "160" }), 170_000));
  tw.stop();
  assert.deepEqual(evaluated, [["lead", "rn-l", "160"], ["worker", "rn-w", "160"]]);
  assert.deepEqual(ctxThresholds(BASE, w("rn-l", { role: "lead", lead: "feat", [CTX_LABEL]: "160" })), BASE, "a lead's thresholds never shift");
  assert.deepEqual(compacts, [], "the worker path never compacts");
});

// ---- spawn_worker stamps ----------------------------------------------------------------------------------------------

const OPUS_IMPL = { name: "Implement - Opus", role: "worker", provider: "claude", model: "claude-opus-5-5", modeId: "auto", thinkingOptionId: "medium" };
const HAIKU = { name: "Mechanical - Haiku", role: "worker", provider: "claude", model: "claude-haiku-5-5", modeId: "auto", thinkingOptionId: "low" };
const TEAMS = [{ id: "mx", name: "Matrix", paths: ["matrix"], lanes: [{ id: "feat", name: "Feat" }, { id: "hub", name: "Hub", hub: true }] }];

function spawnCtx({ over = {}, failList = false } = {}) {
  const agents = [];
  const creates = [];
  const logs = [];
  const backend = {
    createAgent: async (req) => { creates.push(req); agents.push({ id: `rn-${agents.length}`, model: req.config.model, labels: req.labels }); return { id: `rn-${agents.length - 1}`, title: req.config.title }; },
    sendAgentPrompt: async () => {},
    fetchAgents: async (q) => { if (failList && q?.filter?.includeArchived) throw new Error("runner down"); return { entries: agents.map((agent) => ({ agent })) }; },
  };
  const ctx = createContext({
    env: { VIBESQUAD_HOME: mk("exp14-sp-") },
    ...verifiedIdentity({ agentId: "rn-bud1", team: "mx", lane: "feat", role: "brainstorm" }, { backend, teams: TEAMS }),
    cwd: "/w", teams: TEAMS, loadProfiles: async () => [...USER_PROFILES, OPUS_IMPL, HAIKU], readCaps: async () => ({}),
    withBackend: async (_t, fn) => fn(backend), findLiveLeads: async () => [],
    writeLog: async (e) => { logs.push(e); },
    implementerArms: [], // keep the R0 implementer alternation out of these spawns
    ...over,
  });
  const go = (args) => callTool(ctx, "spawn_worker", { title: "t", prompt: "go", ...args });
  return { go, creates, logs };
}
const ctxLabels = (c) => [c.labels[CTX_LABEL], c.labels[CTX_REASON_LABEL]];

test("spawn_worker: Opus/Sonnet workers alternate vs.ctx 120 -> 160 -> 120 per lane, visibly (labels + result + metric with refs)", async () => {
  const { go, creates, logs } = spawnCtx();
  const want = [["Implement - Opus", "120"], ["Review - Sonnet", "160"], ["Implement - Sonnet", "120"], ["Implement - Opus", "160"]];
  for (const [i, [profile, arm]] of want.entries()) {
    const res = await go({ profile, stakes: "normal" });
    assert.deepEqual(ctxLabels(creates[i]), [arm, "alternation"], `spawn ${i}`);
    assert.deepEqual([res.ctx.arm, res.ctx.reason], [arm, "alternation"]);
    const m = logs.filter((e) => /^worker-ctx-arm:/.test(e.text)).at(-1);
    assert.match(m.text, new RegExp(`^worker-ctx-arm: ctx=${arm} reason=alternation model=claude-(opus|sonnet)-5-5 lane=feat counts=120:\\d,160:\\d$`));
    assert.deepEqual(m.refs, [res.id]);
  }
});

test("spawn_worker: other models, leads and a failed agent list get no vs.ctx; caller vs.ctx is an override or stripped", async () => {
  {
    const { go, creates, logs } = spawnCtx();
    await go({ profile: "Review - Gemini", stakes: "normal", labels: { [CTX_LABEL]: "160", [CTX_REASON_LABEL]: "alternation" } });
    await go({ profile: "Mechanical - Haiku", stakes: "normal" });
    await go({ profile: "Lead", labels: { role: "lead", [CTX_LABEL]: "160" } });
    for (const c of creates) assert.deepEqual(ctxLabels(c), [undefined, undefined], c.labels.profile);
    assert.equal(logs.filter((e) => /^worker-ctx-arm:/.test(e.text)).length, 0);
  }
  {
    const { go, creates } = spawnCtx();
    const res = await go({ profile: "Implement - Opus", labels: { [CTX_LABEL]: "160", [CTX_REASON_LABEL]: "alternation" } });
    assert.deepEqual(ctxLabels(creates[0]), ["160", "override"]);
    assert.deepEqual([res.ctx.arm, res.ctx.reason], ["160", "override"]);
    await go({ profile: "Implement - Opus" });
    assert.deepEqual(ctxLabels(creates[1]), ["120", "alternation"], "an override never counts: the next pick starts at 120");
  }
  {
    const { go, creates } = spawnCtx({ failList: true });
    const res = await go({ profile: "Implement - Opus" });
    assert.deepEqual(ctxLabels(creates[0]), [undefined, undefined]);
    assert.deepEqual([res.ctx.arm, res.ctx.reason], [null, "fail-open"]);
  }
  {
    const { go, creates } = spawnCtx({ over: { exp14: false } });
    const res = await go({ profile: "Implement - Opus", labels: { [CTX_LABEL]: "160" } });
    assert.deepEqual(ctxLabels(creates[0]), [undefined, undefined], "exp14 off: a caller vs.ctx is stripped too");
    assert.equal(res.ctx, undefined);
  }
});

test("spawn_worker: a hook failover off Opus/Sonnet (or a dropped vs.model) reports ctx=none reason=failover, never the pre-hook model", async () => {
  for (const [landed, shown] of [[{ model: "gemini-4-neon", provider: "antigravity-cli", why: "failover" }, "gemini-4-neon"], [{ model: "", why: "failover" }, "?"]]) {
    const { go, logs } = spawnCtx({
      over: {
        withBackend: async (_t, fn) => fn({
          createAgent: async (req) => ({ id: "rn-fo", title: req.config.title, agent: { id: "rn-fo", title: req.config.title, model: landed.model, provider: landed.provider, labels: { ...req.labels, "vs.route": `route why=${landed.why}`, ...(landed.model ? { "vs.model": landed.model } : { "vs.model": undefined }) } } }),
          sendAgentPrompt: async () => {},
          fetchAgents: async () => ({ entries: [] }),
        }),
      },
    });
    const res = await go({ profile: "Implement - Opus" });
    assert.deepEqual([res.ctx.arm, res.ctx.reason], [null, "failover"], shown);
    const m = logs.find((e) => /^worker-ctx-arm:/.test(e.text));
    assert.equal(m.text, `worker-ctx-arm: ctx=none reason=failover model=${shown} lane=feat counts=120:0,160:0`);
    assert.deepEqual(m.refs, ["rn-fo"]);
  }
});
