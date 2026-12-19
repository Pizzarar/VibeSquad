// idea-2910: a lead past the flag whose own provider is capped hands off to a successor (trigger=capped) instead of trying a
// /compact or a wrap-up nudge it can never run; idle-lane-kick leaves a lead stamped handoff-capped alone.
// Literals ("handoff-capped", 10 min) on purpose, not the new exports: this file must load (and fail) on the pre-fix base.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { LEAD_AUTO_HANDOFF_DEFAULT, LEAD_FLAG_DEFAULT, LEAD_HARD_CAP_DEFAULT, createLeadHandoffCoordinator, seedDefaultPack } from "../server/vibesquad-api.mjs";
import { createIdleLaneKick, kickText } from "../server/idle-lane-kick.mjs";

process.env.VS_DEFAULT_BACKEND = "paseo";
delete process.env.VS_BACKEND;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";

const STAMP = "handoff-capped";
const RETRY_MS = 10 * 60 * 1000;
const AT_FLAG = LEAD_FLAG_DEFAULT + 5;

/** The runner's labels-if over the in-memory roster (same as test/lead-handoff.test.mjs casLabelsOn). */
const casLabelsOn = (agentOf) => async (id, { labels, ifLabels }) => {
  const a = agentOf(id);
  if (!a) throw new Error(`no such agent ${id}`);
  for (const [k, allowed] of Object.entries(ifLabels)) {
    if (!allowed.includes(String(a.labels?.[k] ?? "").trim())) return { applied: false };
  }
  a.labels = { ...(a.labels ?? {}), ...labels };
  return { applied: true };
};

function harness(t, extraDeps = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vs-capped-2910-"));
  const vsHome = join(dir, ".vibesquad");
  const profilesPath = join(vsHome, "profiles.json");
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  writeFileSync(join(dir, "docs", "PLAN_LEAD_HANDOFF.md"), "# Plan Lead Handoff\n", "utf8");
  writeFileSync(join(dir, "teams.json"), JSON.stringify({
    teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", name: "VibeSquad" }], paths: ["VibeSquad"] }],
  }), "utf8");
  seedDefaultPack(profilesPath);
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = vsHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  });
  const agents = new Map();
  const messages = [];
  const created = [];
  const compactCalls = [];
  const state = { createFails: false };
  const coordinator = createLeadHandoffCoordinator({
    rootDir: dir,
    baseHome: vsHome,
    profilesPath,
    usageProviders: () => [],
    cappedProvidersPath: join(vsHome, "capped-providers.json"),
    compactStep: async (lead, opts) => { compactCalls.push({ id: lead.id, opts }); return { outcome: "ok", before: AT_FLAG, after: 40_000 }; },
    getThresholds: () => ({ flagTokens: LEAD_FLAG_DEFAULT, autoHandoffTokens: LEAD_AUTO_HANDOFF_DEFAULT, hardCapTokens: LEAD_HARD_CAP_DEFAULT }),
    setLabels: async (id, labels) => { const a = agents.get(id); if (a) a.labels = { ...a.labels, ...labels }; },
    clearLabelsIf: casLabelsOn((id) => agents.get(id)),
    sendMessage: async (id, text) => { messages.push({ id, text }); },
    createAgent: async (p) => {
      if (state.createFails) throw new Error("no lead provider available");
      const id = `succ-${created.length}`;
      created.push({ id, ...p });
      return { id, labels: p.labels, status: "idle" };
    },
    listAgents: async () => [...agents.values()],
    getAgent: async (id) => agents.get(id) ?? null,
    deleteHeartbeat: async () => {},
    ...extraDeps,
  });
  const addLead = (id, provider = "claude") => {
    const a = { id, provider, title: "★ VIBESQUAD ord1", status: "idle", cwd: dir, labels: { role: "lead", team: "vibesquad", lane: "vibesquad", ord: "1" } };
    agents.set(id, a);
    return a;
  };
  return { coordinator, agents, messages, created, compactCalls, state, addLead };
}

test("idea-2910: a capped lead on the flag hands off once (trigger=capped), with no /compact and no repeat", async (t) => {
  const h = harness(t, { cappedProviders: ["claude"] });
  const lead = h.addLead("lead-capped");
  const res = await h.coordinator.evaluateLead(lead, { usedTokens: AT_FLAG });
  assert.equal(res.stage, "capped");
  assert.equal(res.triggered, true);
  assert.equal(h.created.length, 1, "exactly one successor");
  assert.equal(h.created[0].labels["vs.handoff-trigger"], "capped");
  assert.notEqual(h.created[0].provider, "claude", "the successor starts on an uncapped provider");
  assert.deepEqual(h.compactCalls, [], "no /compact on a capped provider");
  assert.equal(h.agents.get("lead-capped").labels[STAMP], "1");
  for (const used of [AT_FLAG + 10, AT_FLAG + 1000]) {
    const again = await h.coordinator.evaluateLead(h.agents.get("lead-capped"), { usedTokens: used });
    assert.equal(again.triggered, false);
  }
  assert.equal(h.created.length, 1, "no second successor");
  assert.deepEqual(h.compactCalls, []);
});

test("idea-2910: the stamp alone (server restart: in-memory set lost) keeps a capped lead from handing off again", async (t) => {
  const h = harness(t, { cappedProviders: ["claude"] });
  const lead = h.addLead("lead-restamped");
  lead.labels[STAMP] = "1";
  const res = await h.coordinator.evaluateLead(lead, { usedTokens: AT_FLAG });
  assert.equal(res.triggered, false);
  assert.equal(h.created.length, 0);
  assert.deepEqual(h.compactCalls, []);
});

test("idea-2910: an uncapped lead on the flag keeps the compact-first path", async (t) => {
  for (const capped of [[], ["gemini"]]) {
    await t.test(`caps=${JSON.stringify(capped)}`, async (st) => {
      const h = harness(st, { cappedProviders: capped });
      const lead = h.addLead("lead-free");
      const res = await h.coordinator.evaluateLead(lead, { usedTokens: AT_FLAG });
      assert.equal(res.stage, "compact");
      assert.equal(h.compactCalls.length, 1);
      assert.equal(h.created.length, 0, "no successor");
      assert.equal(h.agents.get("lead-free").labels[STAMP], undefined);
    });
  }
});

test("idea-2910: a capped lead below the flag or at the hard cap is not a capped handoff", async (t) => {
  const h = harness(t, { cappedProviders: ["claude"] });
  const below = await h.coordinator.evaluateLead(h.addLead("lead-low"), { usedTokens: LEAD_FLAG_DEFAULT - 1 });
  assert.equal(below.stage, "none");
  const hard = await h.coordinator.evaluateLead(h.addLead("lead-hard"), { usedTokens: LEAD_HARD_CAP_DEFAULT });
  assert.notEqual(hard.stage, "capped");
  assert.equal(h.agents.get("lead-low").labels[STAMP], undefined);
  assert.equal(h.agents.get("lead-hard").labels[STAMP], undefined);
});

test("idea-2910: a failed capped spawn un-stamps, falls through to the ladder, and retries only after 10 min", async (t) => {
  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + skew;
  t.after(() => { Date.now = realNow; });
  let capChecks = 0;
  const h = harness(t, { leadCapped: () => { capChecks += 1; return { capped: true, reason: "claude is marked capped" }; } });
  h.state.createFails = true;
  const lead = h.addLead("lead-retry");
  const first = await h.coordinator.evaluateLead(lead, { usedTokens: AT_FLAG });
  assert.equal(capChecks, 1);
  assert.equal(h.created.length, 0);
  assert.equal(h.agents.get("lead-retry").labels[STAMP], "", "the stamp is removed after the failed spawn");
  assert.notEqual(first.stage, "capped", "it falls through to the normal ladder");
  assert.equal(h.compactCalls.length, 1, "the ladder's compact gate ran in the same evaluation");

  h.state.createFails = false;
  skew = RETRY_MS - 60_000;
  await h.coordinator.evaluateLead(h.agents.get("lead-retry"), { usedTokens: AT_FLAG + 1 });
  assert.equal(capChecks, 1, "no capped retry inside the 10 min window");
  assert.equal(h.created.length, 0);

  skew = RETRY_MS + 1000;
  const retried = await h.coordinator.evaluateLead(h.agents.get("lead-retry"), { usedTokens: AT_FLAG + 2 });
  assert.equal(capChecks, 2, "retried after the window");
  assert.equal(retried.stage, "capped");
  assert.equal(retried.triggered, true);
  assert.equal(h.created.length, 1);
  assert.equal(h.created[0].labels["vs.handoff-trigger"], "capped");
  assert.equal(h.agents.get("lead-retry").labels[STAMP], "1");
});

test("idea-2910: idle-lane-kick skips a lead stamped handoff-capped and kicks it again once un-stamped", async () => {
  const MIN = 60_000;
  let now = 1_000_000;
  const sent = [];
  const lead = { id: "L", status: "idle", labels: { role: "lead", team: "vs", lane: "bug", [STAMP]: "1" } };
  const agents = [lead, { id: "OV", status: "idle", labels: { role: "lead", team: "vs", lane: "vs" } }];
  const kick = createIdleLaneKick({
    teams: () => [{ id: "vs", name: "VS", lanes: [{ id: "vs", hub: true }, { id: "bug" }] }],
    listAgents: async () => agents,
    send: async (id, text) => sent.push({ id, text }),
    log: () => {},
    now: () => now,
    armedOwners: async () => new Set(),
    openNeedsYou: () => false,
    openWork: () => ["unit-x: do thing"],
  });
  await kick.tick();
  now += 11 * MIN;
  assert.deepEqual(await kick.tick(), []);
  now += 20 * MIN;
  assert.deepEqual(await kick.tick(), [], "no kick and no Overlord escalation while the lead waits on its failover");
  assert.deepEqual(sent, []);

  lead.labels[STAMP] = "";
  const r = await kick.tick();
  assert.deepEqual(r.map((x) => x.action), ["kick"]);
  assert.deepEqual(sent, [{ id: "L", text: kickText("unit-x: do thing") }]);
});

// Hermetic (idea-2910 r1): the capped check's DEFAULT cap source is the vs home's capped-providers.json. Under a test runner the
// developer's real ~/.vibesquad file is never read (VS_TEST_REAL_HOME declares a temp dir as "the real home"); a temp home's is.
for (const [name, real] of [["the real home (ignored under a test runner)", true], ["a temp home (read)", false]]) {
  test(`idea-2910: a claude cap on disk in ${name}`, async (t) => {
    const fakeHome = mkdtempSync(join(tmpdir(), "vs-capped-2910-home-"));
    const vsHome = join(fakeHome, ".vibesquad");
    mkdirSync(vsHome, { recursive: true });
    writeFileSync(join(vsHome, "capped-providers.json"), JSON.stringify({ capped: { claude: { reason: "cli cap", updatedAt: new Date().toISOString() } } }));
    const prevReal = process.env.VS_TEST_REAL_HOME;
    t.after(() => {
      if (prevReal === undefined) delete process.env.VS_TEST_REAL_HOME; else process.env.VS_TEST_REAL_HOME = prevReal;
      rmSync(fakeHome, { recursive: true, force: true });
    });
    if (real) process.env.VS_TEST_REAL_HOME = vsHome; else delete process.env.VS_TEST_REAL_HOME;
    const h = harness(t, { cappedProvidersPath: undefined });
    process.env.VIBESQUAD_HOME = vsHome; // the default cap file is <VIBESQUAD_HOME>/capped-providers.json (restored by harness)
    const res = await h.coordinator.evaluateLead(h.addLead("lead-disk"), { usedTokens: AT_FLAG });
    if (real) {
      assert.equal(res.stage, "compact", "the host's real cap file does not steer the test");
      assert.equal(h.created.length, 0);
    } else {
      assert.equal(res.stage, "capped");
      assert.equal(h.created.length, 1);
    }
  });
}
