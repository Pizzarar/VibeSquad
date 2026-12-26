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
import { isProviderOverQuota } from "../server/provider-failover.mjs";
import { listDaemonAgents, performLeadHandoffHttp, resetLeadHandoffState } from "../server/lead-handoff.mjs";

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
  // idea-2915 L2: sharedCappedClaims / sharedCappedSettled (and the shared HTTP slots) are process-wide: no test inherits another's.
  resetLeadHandoffState();
  t.after(() => resetLeadHandoffState());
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
  const state = { createFails: false, listFails: false };
  const makeCoordinator = (more = {}) => createLeadHandoffCoordinator({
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
      // r2: the successor joins the roster as the runner would (the stamped lead's live-successor check reads it).
      agents.set(id, { id, provider: p.config?.provider, title: p.title, status: "idle", cwd: dir, labels: { ...p.labels } });
      return { id, labels: p.labels, status: "idle" };
    },
    listAgents: async () => { if (state.listFails) throw new Error("runner unreachable"); return [...agents.values()]; },
    getAgent: async (id) => agents.get(id) ?? null,
    deleteHeartbeat: async () => {},
    ...extraDeps,
    ...more,
  });
  const coordinator = makeCoordinator();
  const addLead = (id, provider = "claude") => {
    const a = { id, provider, title: "★ VIBESQUAD ord1", status: "idle", cwd: dir, labels: { role: "lead", team: "vibesquad", lane: "vibesquad", ord: "1" } };
    agents.set(id, a);
    return a;
  };
  return { coordinator, makeCoordinator, agents, messages, created, compactCalls, state, addLead, dir };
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

// r2 L3: a stamp with a LIVE successor (server restart: in-memory set lost) is a finished handoff: no second successor.
test("idea-2910: stamp + live successor (server restart: in-memory set lost) -> no second spawn", async (t) => {
  const h = harness(t, { cappedProviders: ["claude"] });
  const lead = h.addLead("lead-restamped");
  lead.labels[STAMP] = "1";
  h.agents.set("succ-live", { id: "succ-live", provider: "codex", status: "idle", cwd: h.dir,
    labels: { role: "lead", team: "vibesquad", lane: "vibesquad", ord: "2", "vs.handoff-from": "lead-restamped" } });
  const res = await h.coordinator.evaluateLead(lead, { usedTokens: AT_FLAG });
  assert.equal(res.stage, "capped");
  assert.equal(res.triggered, false);
  assert.equal(res.successorId, "succ-live");
  assert.equal(h.created.length, 0);
  assert.deepEqual(h.compactCalls, []);
  assert.equal(h.agents.get("lead-restamped").labels[STAMP], "1");
});

// r2 H1 / L3: a stamp with NO successor (server restart between the stamp and createAgent) must recover, not strand the lead.
test("idea-2910 r2: stamp + no successor (restart before createAgent) -> recovers with one capped successor", async (t) => {
  const h = harness(t, { cappedProviders: ["claude"] });
  const lead = h.addLead("lead-orphan");
  lead.labels[STAMP] = "1";
  lead.labels["handoff-flagged"] = "1";
  const res = await h.coordinator.evaluateLead(lead, { usedTokens: AT_FLAG });
  assert.equal(res.stage, "capped");
  assert.equal(res.triggered, true, "the orphaned stamp is recovered by a fresh capped spawn");
  assert.equal(h.created.length, 1);
  assert.equal(h.created[0].labels["vs.handoff-trigger"], "capped");
  assert.equal(h.created[0].labels["vs.handoff-from"], "lead-orphan");
  assert.equal(h.agents.get("lead-orphan").labels[STAMP], "1", "re-stamped by the recovered handoff");
  assert.deepEqual(h.compactCalls, []);
  const again = await h.coordinator.evaluateLead(h.agents.get("lead-orphan"), { usedTokens: AT_FLAG + 5 });
  assert.equal(again.triggered, false);
  assert.equal(h.created.length, 1, "the recovered successor is live: no third spawn");
});

test("idea-2910 r2: a capped successor archived before confirmTakeover -> the stamped lead hands off again", async (t) => {
  const h = harness(t, { cappedProviders: ["claude"] });
  const lead = h.addLead("lead-lost-succ");
  const first = await h.coordinator.evaluateLead(lead, { usedTokens: AT_FLAG });
  assert.equal(first.triggered, true);
  assert.equal(h.created.length, 1);
  h.agents.get("succ-0").archivedAt = new Date().toISOString();
  const res = await h.coordinator.evaluateLead(h.agents.get("lead-lost-succ"), { usedTokens: AT_FLAG + 5 });
  assert.equal(res.stage, "capped");
  assert.equal(res.triggered, true);
  assert.equal(h.created.length, 2, "a new successor, not the archived one adopted");
  assert.equal(res.successorId, "succ-1");
  assert.equal(h.agents.get("lead-lost-succ").labels[STAMP], "1");
});

test("idea-2910 r2: a stamped lead whose roster cannot be read keeps the stamp and spawns nothing (no guess)", async (t) => {
  const h = harness(t, { cappedProviders: ["claude"] });
  const lead = h.addLead("lead-blind");
  lead.labels[STAMP] = "1";
  h.state.listFails = true;
  const res = await h.coordinator.evaluateLead(lead, { usedTokens: AT_FLAG });
  assert.equal(res.stage, "capped");
  assert.equal(res.triggered, false);
  assert.equal(h.created.length, 0);
  assert.equal(h.agents.get("lead-blind").labels[STAMP], "1");
});

// r2 H2: "asked to write a packet" is not "a successor exists". A lead prompted at 250k whose provider then capped can never
// write the packet, so it never reaches the auto-250 spawn: the capped path takes it, with a synthesized packet.
test("idea-2910 r2: write-prompted + capped + no successor -> capped spawn with a synthesized packet", async (t) => {
  for (const [what, used] of [["at 250k+", LEAD_AUTO_HANDOFF_DEFAULT + 5_000], ["between flag and 250k", AT_FLAG]]) {
    await t.test(what, async (st) => {
      const h = harness(st, { cappedProviders: ["claude"] });
      const lead = h.addLead("lead-prompted");
      lead.labels["handoff-flagged"] = "1";
      lead.labels["handoff-write-prompted"] = "1";
      const res = await h.coordinator.evaluateLead(lead, { usedTokens: used });
      assert.equal(res.stage, "capped");
      assert.equal(res.triggered, true);
      assert.equal(res.synthesizedPacket, true, "forceSynthesize: the capped lead cannot write its packet");
      assert.equal(h.created.length, 1);
      assert.equal(h.created[0].labels["vs.handoff-trigger"], "capped");
      assert.equal(h.agents.get("lead-prompted").labels[STAMP], "1");
    });
  }
});

test("idea-2910 r2: write-prompted + capped + a live successor -> no capped spawn (that handoff stands)", async (t) => {
  const h = harness(t, { cappedProviders: ["claude"] });
  const lead = h.addLead("lead-prompted-succ");
  lead.labels["handoff-flagged"] = "1";
  lead.labels["handoff-write-prompted"] = "1";
  h.agents.set("succ-live", { id: "succ-live", provider: "codex", status: "idle", cwd: h.dir,
    labels: { role: "lead", team: "vibesquad", lane: "vibesquad", ord: "2", "vs.handoff-from": "lead-prompted-succ" } });
  const res = await h.coordinator.evaluateLead(lead, { usedTokens: LEAD_AUTO_HANDOFF_DEFAULT + 5_000 });
  assert.notEqual(res.stage, "capped");
  assert.equal(h.created.length, 0);
  assert.equal(h.agents.get("lead-prompted-succ").labels[STAMP], undefined);
});

// r2 L1: the soft quota line is not a cap (a pool at 70-94% keeps running interruptible work): compact-first stays.
test("idea-2910 r2: a soft-line pool (softOverQuota, not overQuota) stays on compact-first", async (t) => {
  const row = { id: "claude", status: "ok", usedPct: 85 };
  const q = isProviderOverQuota("claude", [row], undefined, { ignoreDiskCaps: true, role: "lead" });
  assert.equal(q.softOverQuota, true, "the row is past the soft line");
  assert.equal(q.overQuota, false, "and under the hard line");
  const h = harness(t, { cappedProviders: [], usageProviders: () => [row] });
  const lead = h.addLead("lead-soft");
  const res = await h.coordinator.evaluateLead(lead, { usedTokens: AT_FLAG });
  assert.equal(res.stage, "compact");
  assert.equal(h.compactCalls.length, 1);
  assert.equal(h.created.length, 0);
  assert.equal(h.agents.get("lead-soft").labels[STAMP], undefined);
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

// r2 M1: the un-stamp after a failed capped spawn can lose its compare or fail outright. The stamp then sticks with no successor:
// the next evaluation must see "stamp without successor", clear it, and still retry once the 10 min window is up.
for (const mode of ["loses its compare", "throws"]) {
  test(`idea-2910 r2: a failed capped spawn whose un-stamp ${mode} still retries after 10 min`, async (t) => {
    const realNow = Date.now;
    let skew = 0;
    Date.now = () => realNow() + skew;
    t.after(() => { Date.now = realNow; });
    let breakUnstamp = true;
    let h;
    const cas = casLabelsOn((id) => h.agents.get(id));
    h = harness(t, {
      leadCapped: () => ({ capped: true, reason: "claude is marked capped" }),
      clearLabelsIf: async (id, op) => {
        if (breakUnstamp && op.labels?.[STAMP] === "") {
          breakUnstamp = false;
          if (mode === "throws") throw new Error("runner 503");
          h.agents.get(id).labels["vs.other"] = "x"; // a concurrent write; this coordinator's compare reads it as lost
          return { applied: false };
        }
        return cas(id, op);
      },
    });
    h.state.createFails = true;
    const lead = h.addLead("lead-stuck");
    await h.coordinator.evaluateLead(lead, { usedTokens: AT_FLAG });
    assert.equal(h.created.length, 0);
    assert.equal(h.agents.get("lead-stuck").labels[STAMP], "1", "the un-stamp did not land: the stamp sticks");

    h.state.createFails = false;
    skew = RETRY_MS - 60_000;
    const inWindow = await h.coordinator.evaluateLead(h.agents.get("lead-stuck"), { usedTokens: AT_FLAG + 1 });
    assert.equal(h.created.length, 0, "inside the window: no retry yet");
    assert.notEqual(inWindow.stage, "capped");
    assert.equal(h.agents.get("lead-stuck").labels[STAMP], "", "the orphaned stamp is cleared (compare-and-set)");

    skew = RETRY_MS + 1000;
    const retried = await h.coordinator.evaluateLead(h.agents.get("lead-stuck"), { usedTokens: AT_FLAG + 2 });
    assert.equal(retried.stage, "capped");
    assert.equal(retried.triggered, true, "the 10 min retry runs");
    assert.equal(h.created.length, 1);
    assert.equal(h.agents.get("lead-stuck").labels[STAMP], "1");
  });
}

test("idea-2910: idle-lane-kick skips a stamped lead only while its successor is live (r2: a stranded stamp is kicked)", async () => {
  const MIN = 60_000;
  let now = 1_000_000;
  const sent = [];
  const lead = { id: "L", status: "idle", labels: { role: "lead", team: "vs", lane: "bug", ord: "1", [STAMP]: "1" } };
  const succ = { id: "S", status: "idle", labels: { role: "lead", team: "vs", lane: "bug", ord: "2", "vs.handoff-from": "L" } };
  const agents = [lead, succ, { id: "OV", status: "idle", labels: { role: "lead", team: "vs", lane: "vs" } }];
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
  assert.deepEqual(await kick.tick(), [], "no kick and no Overlord escalation while the lead waits on its live successor");
  assert.deepEqual(sent, []);

  // The successor is archived before it took over; the stamp is still "1": the lead is stranded, so it is kicked like any idle lead.
  agents.splice(agents.indexOf(succ), 1);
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

// ---- r3 (Grok Tier A on 691c1412) ----

// r3 H1: token-watch's coordinator and an HTTP route coordinator (both sharedSlots, same process) evaluate the same capped lead.
// A stamps and is inside spawnSuccessor (its roster read not back yet, so no slot is held); B reads the stamp. B must see the
// spawn in flight: exactly one successor, and the stamp is never cleared under A.
for (const sharedSlots of [true, false]) test(`idea-2910 r3: two coordinators (sharedSlots=${sharedSlots}) evaluating one stamped lead during its capped spawn -> exactly one successor`, async (t) => {
  const h = harness(t, { cappedProviders: ["claude"], sharedSlots });
  let release;
  const gate = new Promise((r) => { release = r; });
  let gated = false;
  const a = h.makeCoordinator({
    listAgents: async () => {
      if (!gated && h.agents.get("lead-race")?.labels?.[STAMP] === "1") { gated = true; await gate; }
      return [...h.agents.values()];
    },
  });
  const b = h.makeCoordinator();
  const lead = h.addLead("lead-race");
  const first = a.evaluateLead(lead, { usedTokens: AT_FLAG });
  for (let i = 0; i < 50 && !gated; i++) await new Promise((r) => setTimeout(r, 2));
  assert.equal(gated, true, "A is inside spawnSuccessor with the stamp written");
  const stampsSeen = [];
  const second = await b.evaluateLead({ ...h.agents.get("lead-race") }, { usedTokens: AT_FLAG + 5 });
  stampsSeen.push(h.agents.get("lead-race").labels[STAMP]);
  release();
  const res = await first;
  assert.deepEqual({ b: second.triggered, stampAfterB: stampsSeen[0], created: h.created.length },
    { b: false, stampAfterB: "1", created: 1 }, "B stands down (no un-stamp, no spawn) while A's spawn is in flight");
  assert.equal(res.triggered, true, "A's spawn is the one that created the successor");
  assert.equal(h.created.length, 1, "still one successor once A's spawn is done");
  // After A settles, B still finds A's successor (no third spawn).
  const later = await b.evaluateLead({ ...h.agents.get("lead-race") }, { usedTokens: AT_FLAG + 9 });
  assert.equal(later.triggered, false);
  assert.equal(h.created.length, 1);
});

// r3 H1 (another process / a restart): a FRESH stamp (claimed seconds ago) with no successor yet and no spawn in this process may
// still be creating elsewhere: kept (claimPending, a re-check time), never un-stamped. Once the claim window is up it is
// orphaned and recovered with one successor.
test("idea-2910 r3: a fresh stamp claimed elsewhere is kept until its claim window ends, then recovered", async (t) => {
  const realNow = Date.now;
  let skew = 0;
  Date.now = () => realNow() + skew;
  t.after(() => { Date.now = realNow; });
  const h = harness(t, { cappedProviders: ["claude"] });
  const lead = h.addLead("lead-elsewhere");
  lead.labels[STAMP] = "1";
  lead.labels["handoff-capped-at"] = new Date(Date.now() - 30_000).toISOString();
  const kept = await h.coordinator.evaluateLead(lead, { usedTokens: AT_FLAG });
  assert.equal(kept.stage, "capped");
  assert.equal(kept.triggered, false);
  assert.equal(kept.claimPending, true);
  assert.ok(kept.recheckInMs > 0 && kept.recheckInMs <= RETRY_MS + 1000, `recheckInMs=${kept.recheckInMs}`);
  assert.equal(h.created.length, 0, "no second successor while the other spawn may still create");
  assert.equal(h.agents.get("lead-elsewhere").labels[STAMP], "1");
  skew = RETRY_MS;
  const recovered = await h.coordinator.evaluateLead(h.agents.get("lead-elsewhere"), { usedTokens: AT_FLAG + 5 });
  assert.equal(recovered.triggered, true, "past the claim window the stamp is orphaned and recovered");
  assert.equal(h.created.length, 1);
});

// r3 M1: the caller's roster is a cache (token-watch's `live`) that does not hold the successor yet; the runner roster does.
for (const [what, stamped] of [["a stamped lead keeps its stamp", true], ["a fresh capped spawn adopts it", false]]) {
  test(`idea-2910 r3: a successor only in the runner roster (not the cache): ${what}, no second successor`, async (t) => {
    const runnerRoster = [];
    const h = harness(t, { cappedProviders: ["claude"] });
    const cacheIds = new Set(["lead-m1"]);
    const c = h.makeCoordinator({
      listAgents: async () => [...h.agents.values()].filter((a) => cacheIds.has(a.id)),
      getAgent: async (id) => (cacheIds.has(id) ? h.agents.get(id) : null),
      listRosterAgents: async () => runnerRoster,
    });
    const lead = h.addLead("lead-m1");
    if (stamped) lead.labels[STAMP] = "1";
    const succ = { id: "succ-runner", provider: "codex", status: "idle", cwd: h.dir,
      labels: { role: "lead", team: "vibesquad", lane: "vibesquad", ord: "2", "vs.handoff-from": "lead-m1" } };
    h.agents.set(succ.id, succ);
    runnerRoster.push(...h.agents.values());
    const res = await c.evaluateLead(lead, { usedTokens: AT_FLAG });
    assert.equal(res.stage, "capped");
    assert.equal(h.created.length, 0, "the runner's successor is found, never minted twice");
    assert.equal(res.successorId, "succ-runner");
    assert.equal(h.agents.get("lead-m1").labels[STAMP], "1");
  });
}

// ---- idea-2915 (Grok rn-afde3e6f2ec2 on 527926ce) ----

// L1: the HTTP route's listAgents (listDaemonAgents) reads a failed daemon read as []. An HTTP evaluateLead on an untimed (legacy)
// stamp must not read that as "no successor": the successor exists, the roster just could not be read. Kept stamp, no spawn,
// as token-watch does when its runner roster throws. The control (roster reads, no successor) proves the HTTP path does recover.
for (const [what, rosterFails, withSucc, expectCreated] of [
  ["a roster read that fails keeps the stamp and spawns nothing", true, true, 0],
  ["control: a roster that reads with no successor recovers with one capped successor", false, false, 1],
]) {
  test(`idea-2915 L1: HTTP evaluateLead on a stamped capped lead: ${what}`, async (t) => {
    const h = harness(t);
    const vsHome = join(h.dir, ".vibesquad");
    writeFileSync(join(vsHome, "capped-providers.json"), JSON.stringify({ capped: { claude: { reason: "test cap", updatedAt: new Date().toISOString() } } }));
    const lead = h.addLead("rn-http-lead");
    lead.labels[STAMP] = "1"; // legacy stamp: no handoff-capped-at, so it reads as old (no open claim window)
    if (withSucc) {
      h.agents.set("rn-http-succ", { id: "rn-http-succ", provider: "codex", status: "idle", cwd: h.dir,
        labels: { role: "lead", team: "vibesquad", lane: "vibesquad", ord: "2", "vs.handoff-from": "rn-http-lead" } });
    }
    const created = [];
    const backend = {
      async fetchAgents() {
        if (rosterFails) throw new Error("daemon roster read failed");
        return { entries: [...h.agents.values()].map((agent) => ({ agent })), pageInfo: { hasMore: false } };
      },
      async fetchAgent(id) { return { agent: h.agents.get(id) ?? null }; },
      async updateAgent(id, { labels }) { const a = h.agents.get(id); if (a) a.labels = { ...a.labels, ...labels }; },
      async updateLabelsIf(id, op) { return casLabelsOn((x) => h.agents.get(x))(id, op); },
      async sendAgentPrompt() {},
      async createAgent(p) {
        const id = `rn-http-new-${created.length}`;
        const a = { id, title: p.config?.title, status: "running", cwd: h.dir, labels: { ...p.labels } };
        created.push(a);
        h.agents.set(id, a);
        return a;
      },
      async deleteHeartbeat() {},
    };
    const res = await performLeadHandoffHttp({ trigger: "auto", agentId: "rn-http-lead", usedTokens: AT_FLAG, agentClient: backend,
      profilesPath: join(vsHome, "profiles.json") }, h.dir, { baseHome: vsHome });
    assert.equal(res.stage, "capped");
    assert.equal(created.length, expectCreated, rosterFails ? "an unread roster is unknown, never 'no successor'" : "orphaned stamp recovered");
    assert.equal(h.agents.get("rn-http-lead").labels[STAMP], "1");
    if (rosterFails) assert.equal(res.triggered, false);
  });
}

// L1 contract: listDaemonAgents keeps "unreadable = []" (or the pages read so far) for its janitor/Buddy/handoff callers; only
// opts.strict throws, on a failed page or a client it cannot list.
test("idea-2915 L1: listDaemonAgents strict throws on a failed page; the default keeps the pages read", async () => {
  const pages = [{ entries: [{ agent: { id: "a1" } }], pageInfo: { hasMore: true, nextCursor: "c2" } }];
  const client = { async fetchAgents({ page }) { if (page.cursor === "c2") throw new Error("page 2 failed"); return pages[0]; } };
  assert.deepEqual((await listDaemonAgents(client)).map((a) => a.id), ["a1"]);
  await assert.rejects(listDaemonAgents(client, { strict: true }), /page 2 failed/);
  assert.deepEqual(await listDaemonAgents({}), []);
  await assert.rejects(listDaemonAgents({}, { strict: true }), /no fetchAgents/);
  const ok = { async fetchAgents() { return { entries: [{ agent: { id: "b1" } }], pageInfo: { hasMore: false } }; } };
  assert.deepEqual((await listDaemonAgents(ok, { strict: true })).map((a) => a.id), ["b1"]);
});
