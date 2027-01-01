// Exact 1af200a08 review rn-4c70ffef2a08 repair tests:
// - M3: selectLiveLead fails closed on multiple live leads across continuation, restart reply, and hub escalation,
//       while preserving unique successor after retirement and independent lanes.
// - L3: freshAgent failure/null fails closed without falling back to stale roster lead.
// - L8: isOwnerStopped honors config.labels in addition to top-level labels.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CAPPED_HANDOFF_LABEL } from "../server/lead-handoff.mjs";
import {
  createOneChatContinuity,
  isOwnerStopped,
  OWNER_STOPPED_LABEL,
  selectLiveLead,
} from "../server/one-chat-continuity.mjs";
import { readReplyReceipt, withReplyLane } from "../server/owner-replies.mjs";
import { createWork } from "../server/studio-scheduler.mjs";

const TEST_TMP_ROOT = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || tmpdir();

function mkLead(
  id,
  { team = "site", lane = "art", status = "idle", resumable, archivedAt, createdAt, provider = "claude", model = "claude-opus-4-6", extraLabels = {}, config } = {},
) {
  return {
    id,
    title: `★ ${id}`,
    status,
    ...(resumable !== undefined ? { resumable } : {}),
    ...(archivedAt !== undefined ? { archivedAt } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    provider,
    model,
    labels: {
      team,
      lane,
      role: "lead",
      ord: "1",
      ...extraLabels,
    },
    ...(config !== undefined ? { config } : {}),
  };
}

function setup(t, { teams } = {}) {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  const homeDir = mkdtempSync(join(TEST_TMP_ROOT, "one-chat-lead-conflict-"));
  const oldHome = process.env.VIBESQUAD_HOME;
  const oldTeamsFile = process.env.VIBESQUAD_TEAMS_FILE;
  const teamsFile = join(homeDir, "teams.json");
  process.env.VIBESQUAD_HOME = homeDir;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;

  t.after(() => {
    if (oldHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = oldHome;
    if (oldTeamsFile === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = oldTeamsFile;
    rmSync(homeDir, { recursive: true, force: true });
  });

  const defaultTeams = teams ?? [
    {
      id: "site",
      name: "Site",
      lanes: [
        { id: "site", isHub: true, controller: "one-chat" },
        { id: "art", controller: "one-chat" },
        { id: "code", controller: "one-chat" },
      ],
    },
  ];
  writeFileSync(teamsFile, JSON.stringify({ folders: [], teams: defaultTeams }), "utf8");
  writeFileSync(
    join(homeDir, "settings.json"),
    JSON.stringify({ runner: { quietHours: { enabled: false } } }),
    "utf8",
  );

  const opts = { homeDir, rootDir: homeDir, appendLog() {} };
  const sent = [];
  const logs = [];
  let agents = [];

  const makeLoop = (overrides = {}) =>
    createOneChatContinuity({
      rootDir: homeDir,
      baseHome: homeDir,
      listAgents: async () => agents,
      freshAgent: async (id) => agents.find((a) => a.id === id) ?? null,
      openNeedsYou: async () => false,
      send: async (id, text, sendOpts) => {
        sent.push({ id, text, opts: sendOpts });
        return { delivered: true };
      },
      log: async (entry) => {
        logs.push(entry);
      },
      ...overrides,
    });

  return {
    homeDir,
    opts,
    sent,
    logs,
    getAgents: () => agents,
    setAgents: (next) => {
      agents = next;
    },
    makeLoop,
  };
}

test("M3 unit: selectLiveLead fails closed on multiple live leads and preserves unique successor after retirement or capped handoff", () => {
  const lead1 = mkLead("lead-1", {
    createdAt: "2027-01-01T00:00:00.000Z",
    extraLabels: { ord: "1" },
  });
  const lead2 = mkLead("lead-2", {
    createdAt: "2027-01-01T01:00:00.000Z",
    extraLabels: { ord: "2", "vs.handoff-from": "lead-1" },
  });

  // Two unretired live leads (even with higher ord, newer createdAt, and vs.handoff-from) -> fail closed.
  assert.equal(selectLiveLead([lead1, lead2], [lead1, lead2]), null);

  // Retired predecessor (former-lead, archivedAt, or closed non-resumable) -> unique live successor selected.
  const retiredRole = mkLead("lead-1", { extraLabels: { role: "former-lead", ord: "1" } });
  assert.equal(selectLiveLead([retiredRole, lead2], [retiredRole, lead2])?.id, "lead-2");

  const archived = mkLead("lead-1", { archivedAt: "2027-01-01T00:30:00.000Z" });
  assert.equal(selectLiveLead([archived, lead2], [archived, lead2])?.id, "lead-2");

  const closedDead = mkLead("lead-1", { status: "closed", resumable: false });
  assert.equal(selectLiveLead([closedDead, lead2], [closedDead, lead2])?.id, "lead-2");

  // Capped predecessor with single live successor -> successor selected.
  const capped = mkLead("lead-1", { extraLabels: { ord: "1", [CAPPED_HANDOFF_LABEL]: "1" } });
  assert.equal(selectLiveLead([capped, lead2], [capped, lead2])?.id, "lead-2");

  // Capped predecessor with TWO live successors -> fail closed.
  const lead3 = mkLead("lead-3", { extraLabels: { ord: "3", "vs.handoff-from": "lead-1" } });
  assert.equal(selectLiveLead([capped, lead2, lead3], [capped, lead2, lead3]), null);

  // Capped predecessor whose successor died (closed non-resumable) -> capped lead still selected.
  const deadSucc = mkLead("lead-2", { status: "closed", resumable: false, extraLabels: { "vs.handoff-from": "lead-1" } });
  assert.equal(selectLiveLead([capped, deadSucc], [capped, deadSucc])?.id, "lead-1");

  // Duplicate references to the same live lead ID do not look like a conflict.
  assert.equal(selectLiveLead([lead2, lead2], [lead2])?.id, "lead-2");
});

test("M3 continuation: fails closed on dual live leads, preserves independent lane, blocks mid-tick conflict race, and recovers after retirement", async (t) => {
  const { opts, sent, logs, setAgents, makeLoop } = setup(t);

  const artJob = await createWork(
    { project: "site", lane: "art", kind: "deliver", state: "active", nextAction: "art work" },
    opts,
  );
  const codeJob = await createWork(
    { project: "site", lane: "code", kind: "explore", state: "active", nextAction: "code work" },
    opts,
  );

  const art1 = mkLead("lead-art-1", { lane: "art", createdAt: "2027-01-01T00:00:00.000Z", extraLabels: { ord: "1" } });
  const art2 = mkLead("lead-art-2", {
    lane: "art",
    createdAt: "2027-01-01T01:00:00.000Z",
    extraLabels: { ord: "2", "vs.handoff-from": "lead-art-1" },
  });
  const code1 = mkLead("lead-code-1", { lane: "code", extraLabels: { ord: "1" } });

  setAgents([art1, art2, code1]);
  const loop = makeLoop();
  const res1 = await loop.tick();

  // Only independent lane `code` wakes; conflicted lane `art` gets 0 wakes.
  assert.equal(res1.length, 1);
  assert.equal(res1[0].laneId, "code");
  assert.equal(res1[0].leadId, "lead-code-1");
  assert.deepEqual(res1[0].workIds, [codeJob.workId]);
  assert.equal(sent.filter((s) => s.id.startsWith("lead-art")).length, 0);
  assert.ok(
    logs.some((l) => l.type === "metric" && l.text.includes("one-chat-unrouted") && l.text.includes("ambiguous")),
    "must log bounded unrouted metric noting ambiguous leads",
  );

  // Mid-tick conflict race: `art` starts with unique lead-art-2, then lead-art-1 appears before pre-send recheck.
  let listCalls = 0;
  const raceLoop = makeLoop({
    listAgents: async () => {
      listCalls += 1;
      return listCalls === 1 ? [art2] : [art1, art2];
    },
    freshAgent: async (id) => (id === art2.id ? art2 : null),
  });
  assert.deepEqual(await raceLoop.tick(), []);
  assert.equal(sent.filter((s) => s.id.startsWith("lead-art")).length, 0);

  // Recovery: retire lead-art-1 -> unique successor lead-art-2 wakes cleanly.
  const retiredArt1 = mkLead("lead-art-1", { lane: "art", extraLabels: { role: "former-lead", ord: "1" } });
  setAgents([retiredArt1, art2, code1]);
  const res2 = await loop.tick();
  assert.equal(res2.length, 1);
  assert.equal(res2[0].laneId, "art");
  assert.equal(res2[0].leadId, "lead-art-2");
  assert.deepEqual(res2[0].workIds, [artJob.workId]);
});

test("M3 restart reply: fails closed on dual live leads (initial and mid-tick refreshLead race) and recovers after retirement", async (t) => {
  const { homeDir, sent, setAgents, makeLoop } = setup(t);
  const scope = { teamId: "site", laneId: "art", baseHome: homeDir };

  const art1 = mkLead("lead-art-1", { lane: "art", extraLabels: { ord: "1" } });
  const art2 = mkLead("lead-art-2", { lane: "art", extraLabels: { ord: "2", "vs.handoff-from": "lead-art-1" } });

  // Seed pending restart reply block for lead-art-2.
  await withReplyLane(scope, async (lane) => {
    const r = await lane.deliver({
      kind: "adopt",
      agent: art2,
      chips: "# Context chips (site/art)\n- pending handoff",
      send: async () => ({ delivered: false }),
    });
    assert.equal(r.ok, false);
  });
  assert.ok(readReplyReceipt(scope)?.targets?.find((x) => x.id === art2.id)?.block);

  // 1) Initial dual-lead ambiguity: neither lead gets restart reply; pending block preserved.
  setAgents([art1, art2]);
  const loop = makeLoop();
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 0);
  assert.ok(readReplyReceipt(scope)?.targets?.find((x) => x.id === art2.id)?.block);

  // 2) Mid-tick conflict race inside refreshLead: starts unique, second live lead appears during refresh.
  let listCalls = 0;
  const raceLoop = makeLoop({
    listAgents: async () => {
      listCalls += 1;
      return listCalls === 1 ? [art2] : [art1, art2];
    },
    freshAgent: async (id) => (id === art2.id ? art2 : null),
  });
  assert.deepEqual(await raceLoop.tick(), []);
  assert.equal(sent.length, 0);
  assert.ok(readReplyReceipt(scope)?.targets?.find((x) => x.id === art2.id)?.block);

  // 3) Recovery: retire lead-art-1 -> unique successor lead-art-2 receives restart reply and clears block.
  const retiredArt1 = mkLead("lead-art-1", { lane: "art", extraLabels: { role: "former-lead", ord: "1" } });
  setAgents([retiredArt1, art2]);
  const res = await loop.tick();
  assert.equal(res.length, 1);
  assert.equal(res[0].action, "restart-reply");
  assert.equal(res[0].leadId, art2.id);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].id, art2.id);
  assert.match(sent[0].text, /Runtime restarted/);
  assert.equal(readReplyReceipt(scope)?.targets?.find((x) => x.id === art2.id)?.block, undefined);
});

test("M3 hub escalation: fails closed when hub or global Overlord has multiple live leads and delivers on recovery", async (t) => {
  // Case A: non-hub lane `site/art` escalates while `site/site` hub has 2 live leads.
  {
    const { opts, sent, setAgents, makeLoop } = setup(t);
    let clock = 1_700_000_000_000;
    await createWork({ project: "site", lane: "art", kind: "deliver", state: "active", nextAction: "stuck art" }, opts);

    const art = mkLead("lead-art", { lane: "art", extraLabels: { "vs.handoff-from": "lead-art-0" } });
    const hub1 = mkLead("lead-hub-1", { lane: "site", extraLabels: { ord: "1" } });
    const hub2 = mkLead("lead-hub-2", { lane: "site", extraLabels: { ord: "2", "vs.handoff-from": "lead-hub-1" } });
    setAgents([art, hub1, hub2]);

    const loop = makeLoop({
      now: () => clock,
      rearmBaseMs: 60_000,
      rearmMaxMs: 60_000,
      maxWakeAttempts: 1,
      sendFailBaseMs: 60_000,
    });

    // Wake 1 on art.
    const r1 = await loop.tick();
    assert.equal(r1.length, 1);
    assert.equal(r1[0].action, "continue");
    assert.equal(r1[0].leadId, "lead-art");

    // Exhausted wake -> attempts hub escalation, must defer with recipient-ambiguous (0 hub sends).
    clock += 60_000;
    const r2 = await loop.tick();
    assert.equal(r2.length, 1);
    assert.equal(r2[0].action, "escalate-deferred");
    assert.equal(r2[0].reason, "recipient-ambiguous");
    assert.equal(r2[0].delivered, false);
    assert.equal(sent.filter((s) => s.id.startsWith("lead-hub")).length, 0);

    // Retire hub1 and advance past backoff -> escalation delivers cleanly to unique lead-hub-2.
    const retiredHub1 = mkLead("lead-hub-1", { lane: "site", extraLabels: { role: "former-lead", ord: "1" } });
    setAgents([art, retiredHub1, hub2]);
    clock += 60_000;
    const r3 = await loop.tick();
    assert.equal(r3.length, 1);
    assert.equal(r3[0].action, "escalate");
    assert.equal(r3[0].delivered, true);
    assert.equal(r3[0].recipientId, "lead-hub-2");
    assert.equal(sent.filter((s) => s.id === "lead-hub-2").length, 1);
    assert.equal(sent.filter((s) => s.id === "lead-hub-1").length, 0);
  }

  // Case B: hub-is-target (`site/site`) escalates to global Overlord (`vibesquad`) when Overlord has 2 live leads.
  {
    const { opts, sent, setAgents, makeLoop } = setup(t, {
      teams: [
        { id: "site", name: "Site", lanes: [{ id: "site", isHub: true, controller: "one-chat" }] },
        { id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", isHub: true, controller: "classic" }] },
      ],
    });
    let clock = 1_700_000_000_000;
    await createWork({ project: "site", lane: "site", kind: "deliver", state: "active", nextAction: "stuck hub" }, opts);

    const siteHub = mkLead("lead-site", { team: "site", lane: "site" });
    const ov1 = mkLead("overlord-1", { team: "vibesquad", lane: "vibesquad", extraLabels: { ord: "1" } });
    const ov2 = mkLead("overlord-2", { team: "vibesquad", lane: "vibesquad", extraLabels: { ord: "2" } });
    setAgents([siteHub, ov1, ov2]);

    const loop = makeLoop({
      now: () => clock,
      rearmBaseMs: 60_000,
      rearmMaxMs: 60_000,
      maxWakeAttempts: 1,
      sendFailBaseMs: 60_000,
      notifyOwner: null,
    });

    await loop.tick(); // wake 1
    clock += 60_000;
    const r2 = await loop.tick();
    assert.equal(r2.length, 1);
    assert.equal(r2[0].action, "escalate-deferred");
    assert.equal(r2[0].reason, "recipient-ambiguous");
    assert.equal(sent.filter((s) => s.id.startsWith("overlord")).length, 0);

    // Resolve Overlord conflict -> delivers to surviving overlord-2.
    const retiredOv1 = mkLead("overlord-1", {
      team: "vibesquad",
      lane: "vibesquad",
      extraLabels: { role: "former-lead", ord: "1" },
    });
    setAgents([siteHub, retiredOv1, ov2]);
    clock += 60_000;
    const r3 = await loop.tick();
    assert.equal(r3.length, 1);
    assert.equal(r3[0].action, "escalate");
    assert.equal(r3[0].delivered, true);
    assert.equal(r3[0].recipientId, "overlord-2");
  }
});

test("L3: stale refresh fallback fails closed on freshAgent null/throw for continuation, restart reply, and hub escalation, and recovers", async (t) => {
  const { homeDir, opts, sent, setAgents, makeLoop } = setup(t);
  let clock = 1_700_000_000_000;
  const scope = { teamId: "site", laneId: "art", baseHome: homeDir };

  const art = mkLead("lead-art", { lane: "art", extraLabels: { "vs.handoff-from": "lead-art-0" } });
  const hub = mkLead("lead-hub", { lane: "site" });
  setAgents([art, hub]);

  await createWork({ project: "site", lane: "art", kind: "deliver", state: "active", nextAction: "refresh test" }, opts);
  await withReplyLane(scope, async (lane) => {
    await lane.deliver({
      kind: "adopt",
      agent: art,
      chips: "# Context chips (site/art)\n- pending",
      send: async () => ({ delivered: false }),
    });
  });

  // 1) freshAgent returns null -> neither restart reply nor continuation wake falls back to stale roster lead.
  let mode = "null";
  const loop = makeLoop({
    now: () => clock,
    rearmBaseMs: 60_000,
    rearmMaxMs: 60_000,
    maxWakeAttempts: 1,
    sendFailBaseMs: 60_000,
    freshAgent: async (id) => {
      if (mode === "null") return null;
      if (mode === "throw") throw new Error("runner fetch 503");
      if (mode === "hub-fail" && id === "lead-hub") return null;
      return [art, hub].find((a) => a.id === id) ?? null;
    },
  });

  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 0);
  assert.ok(readReplyReceipt(scope)?.targets?.find((x) => x.id === art.id)?.block);

  // 2) freshAgent throws -> still fails closed with 0 sends.
  mode = "throw";
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 0);

  // 3) freshAgent recovers for art -> delivers restart reply, then continuation wake on next tick.
  mode = "hub-fail";
  const rRestart = await loop.tick();
  assert.equal(rRestart.length, 1);
  assert.equal(rRestart[0].action, "restart-reply");
  assert.equal(sent.length, 1);

  const rWake = await loop.tick();
  assert.equal(rWake.length, 1);
  assert.equal(rWake[0].action, "continue");
  assert.equal(sent.length, 2);

  // 4) Hub escalation with freshAgent(lead-hub) returning null -> defers without sending to stale hub lead.
  clock += 60_000;
  const rEscDefer = await loop.tick();
  assert.equal(rEscDefer.length, 1);
  assert.equal(rEscDefer[0].action, "escalate-deferred");
  assert.equal(rEscDefer[0].reason, "recipient-unavailable");
  assert.equal(sent.filter((s) => s.id === "lead-hub").length, 0);

  // 5) Hub freshAgent recovers -> escalation delivers cleanly.
  mode = "ok";
  clock += 60_000;
  const rEscOk = await loop.tick();
  assert.equal(rEscOk.length, 1);
  assert.equal(rEscOk[0].action, "escalate");
  assert.equal(rEscOk[0].delivered, true);
  assert.equal(rEscOk[0].recipientId, "lead-hub");
});

test("L8: isOwnerStopped checks config.labels as well as top-level labels and blocks wakes, restart reply, and escalation", async (t) => {
  // Unit assertions
  assert.equal(isOwnerStopped({ id: "a", config: { labels: { [OWNER_STOPPED_LABEL]: "1" } } }), true);
  assert.equal(isOwnerStopped({ id: "a", labels: {}, config: { labels: { [OWNER_STOPPED_LABEL]: "2027-01-01T00:00:00Z" } } }), true);
  assert.equal(
    isOwnerStopped({ id: "a", labels: { [OWNER_STOPPED_LABEL]: "" }, config: { labels: { [OWNER_STOPPED_LABEL]: "1" } } }),
    false,
    "explicit empty string on top-level labels clears stop even if config.labels still had it",
  );
  assert.equal(isOwnerStopped({ id: "a", labels: {}, config: { labels: {} } }), false);

  // End-to-end: lead stopped via config.labels only is blocked from continuation wake and restart reply,
  // and hub stopped via config.labels only is not escalated to.
  const { homeDir, opts, sent, setAgents, makeLoop } = setup(t);
  let clock = 1_700_000_000_000;
  const scope = { teamId: "site", laneId: "art", baseHome: homeDir };

  await createWork({ project: "site", lane: "art", kind: "deliver", state: "active", nextAction: "stop check" }, opts);
  const artStopped = mkLead("lead-art", {
    lane: "art",
    extraLabels: { "vs.handoff-from": "lead-art-0" },
    config: { labels: { [OWNER_STOPPED_LABEL]: "2027-01-01T00:00:00.000Z" } },
  });
  const hubStopped = mkLead("lead-hub", {
    lane: "site",
    config: { labels: { [OWNER_STOPPED_LABEL]: "2027-01-01T00:00:00.000Z" } },
  });

  await withReplyLane(scope, async (lane) => {
    await lane.deliver({
      kind: "adopt",
      agent: artStopped,
      chips: "# Context chips (site/art)\n- pending",
      send: async () => ({ delivered: false }),
    });
  });

  setAgents([artStopped, hubStopped]);
  const loop = makeLoop({
    now: () => clock,
    rearmBaseMs: 60_000,
    rearmMaxMs: 60_000,
    maxWakeAttempts: 1,
    sendFailBaseMs: 60_000,
  });

  // Stopped via config.labels -> 0 wakes, 0 restart replies.
  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 0);

  // Clear stop on art (keep hub stopped via config.labels) -> art gets restart reply & wake,
  // then escalation to config.labels-stopped hub is deferred (0 sends to hub).
  const artLive = mkLead("lead-art", { lane: "art", extraLabels: { "vs.handoff-from": "lead-art-0" } });
  setAgents([artLive, hubStopped]);
  const r1 = await loop.tick();
  assert.equal(r1[0].action, "restart-reply");
  const r2 = await loop.tick();
  assert.equal(r2[0].action, "continue");
  clock += 60_000;
  const r3 = await loop.tick();
  assert.equal(r3[0].action, "escalate-deferred");
  assert.equal(r3[0].reason, "recipient-unavailable");
  assert.equal(sent.filter((s) => s.id === "lead-hub").length, 0);
});
