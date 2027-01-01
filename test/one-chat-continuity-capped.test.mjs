// Scoped repair tests for rn-e82ee6c60028 M3 (server/one-chat-continuity.mjs:90-95, 1740):
// - Do not wake One Chat leads with capped providers or pending capped-retry intent.
// - Reuse existing cap handling (hasCappedRetryIntent, leadProviderCapped / capped-providers.json / liveQuotaUsage).
// - Preserve pending work and pending restart replies without false one-chat-stalled blockers or Web Push alerts.
// - Recover automatically after cap reset / retry intent clearance, and protect capped escalation recipients.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  CAPPED_RETRY_AT_LABEL,
  CAPPED_RETRY_COUNT_LABEL,
  CAPPED_RETRY_NEXT_LABEL,
} from "../server/lead-handoff.mjs";
import {
  createOneChatContinuity,
  isCappedLead,
  ONE_CHAT_MAX_WAKE_ATTEMPTS,
} from "../server/one-chat-continuity.mjs";
import { readReplyReceipt, withReplyLane } from "../server/owner-replies.mjs";
import { setProviderCapped } from "../server/provider-failover.mjs";
import { createWork, getWork } from "../server/studio-scheduler.mjs";

const TEST_TMP_ROOT = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || tmpdir();

function mkLead(
  id,
  {
    team = "site",
    lane = "site",
    status = "idle",
    resumable,
    provider,
    model,
    extraLabels = {},
    config,
  } = {},
) {
  return {
    id,
    title: `★ ${id}`,
    status,
    ...(resumable !== undefined ? { resumable } : {}),
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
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
  const homeDir = mkdtempSync(join(TEST_TMP_ROOT, "one-chat-capped-"));
  const oldHome = process.env.VIBESQUAD_HOME;
  const oldTeamsFile = process.env.VIBESQUAD_TEAMS_FILE;
  const oldCapsPath = process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH;
  const teamsFile = join(homeDir, "teams.json");
  const cappedProvidersPath = join(homeDir, "capped-providers.json");
  process.env.VIBESQUAD_HOME = homeDir;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  delete process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH;

  t.after(() => {
    if (oldHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = oldHome;
    if (oldTeamsFile === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
    else process.env.VIBESQUAD_TEAMS_FILE = oldTeamsFile;
    if (oldCapsPath === undefined) delete process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH;
    else process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = oldCapsPath;
    rmSync(homeDir, { recursive: true, force: true });
  });

  const defaultTeams = teams ?? [
    {
      id: "site",
      name: "Site",
      controller: "one-chat",
      lanes: [],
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
  const pushes = [];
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
      notifyOwner: async (payload) => {
        pushes.push(payload);
        return { delivered: true, sent: 1 };
      },
      ...overrides,
    });

  return {
    homeDir,
    cappedProvidersPath,
    opts,
    sent,
    logs,
    pushes,
    setAgents: (next) => {
      agents = next;
    },
    getAgents: () => agents,
    makeLoop,
  };
}

test("M3: project-only lead with hasCappedRetryIntent gets 0 wakes, 0 stall blockers, 0 owner pushes, preserves work, and resumes after clearance", async (t) => {
  const { opts, sent, logs, pushes, setAgents, makeLoop } = setup(t);
  let nowMs = Date.parse("2027-01-01T12:00:00.000Z");

  const activeJob = await createWork(
    { project: "site", lane: "site", kind: "deliver", state: "active", nextAction: "finish work A" },
    opts,
  );
  const queuedJob = await createWork(
    { project: "site", lane: "site", kind: "explore", state: "queued", nextAction: "follow-on B" },
    opts,
  );

  setAgents([
    mkLead("lead-site", {
      provider: "claude",
      model: "claude-opus-4-6",
      extraLabels: {
        [CAPPED_RETRY_AT_LABEL]: new Date(nowMs - 60_000).toISOString(),
        [CAPPED_RETRY_COUNT_LABEL]: "2",
        [CAPPED_RETRY_NEXT_LABEL]: new Date(nowMs + 30 * 60_000).toISOString(),
      },
    }),
  ]);

  const loop = makeLoop({ now: () => nowMs });

  // Advance across multiple re-arm windows (would normally hit ONE_CHAT_MAX_WAKE_ATTEMPTS=3 and trigger stall push).
  for (let i = 0; i < ONE_CHAT_MAX_WAKE_ATTEMPTS + 4; i++) {
    const res = await loop.tick();
    assert.deepEqual(res, [], `expected no continuity action on tick ${i} while capped-retry intent is active`);
    nowMs += 35 * 60_000;
  }

  assert.equal(sent.length, 0, "capped-retry lead must never be woken");
  assert.equal(pushes.length, 0, "capped-retry lead must never trigger a One Chat Stall Web Push");
  assert.equal(
    logs.filter((l) => l.type === "blocker" && String(l.text).includes("one-chat-stalled")).length,
    0,
    "capped-retry lead must never emit a false one-chat-stalled blocker",
  );
  assert.equal(getWork(activeJob.workId, opts)?.state, "active", "active work must be preserved");
  assert.equal(getWork(queuedJob.workId, opts)?.state, "queued", "queued work must be preserved");

  // Cap resets and token-watch clears capped-retry labels -> continuity wakes cleanly on next tick.
  setAgents([
    mkLead("lead-site", {
      provider: "claude",
      model: "claude-opus-4-6",
    }),
  ]);

  const recovered = await loop.tick();
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].action, "continue");
  assert.equal(recovered[0].leadId, "lead-site");
  assert.equal(recovered[0].attempt, 1, "recovery wake must start at attempt 1 with full budget intact");
  assert.equal(sent.length, 1);
  assert.ok(sent[0].text.includes(activeJob.workId));
  assert.equal(getWork(queuedJob.workId, opts)?.state, "active", "queued work should promote once lead recovers");
});

test("M3: provider cap on disk (with resetsAt) blocks wakes and restart replies without losing pending work/reply, and recovers after reset", async (t) => {
  const { homeDir, cappedProvidersPath, opts, sent, logs, pushes, setAgents, makeLoop } = setup(t);
  let nowMs = Date.parse("2027-01-01T12:00:00.000Z");

  const activeJob = await createWork(
    { project: "site", lane: "site", kind: "deliver", state: "active", nextAction: "ship feature" },
    opts,
  );
  const queuedJob = await createWork(
    { project: "site", lane: "site", kind: "explore", state: "queued", nextAction: "audit follow-up" },
    opts,
  );

  const lead = mkLead("lead-site", {
    provider: "claude",
    model: "claude-opus-4-6",
    extraLabels: { "vs.handoff-from": "lead-prev" },
  });

  // Seed a pending restart owner reply for lead-site.
  await withReplyLane({ teamId: "site", laneId: "site", baseHome: homeDir }, async (lane) => {
    const r = await lane.deliver({
      kind: "adopt",
      agent: lead,
      chips: "# Context chips (site/site)\n- pending owner instruction",
      send: async () => ({ delivered: false }),
    });
    assert.equal(r.ok, false);
  });
  assert.ok(
    readReplyReceipt({ teamId: "site", laneId: "site", baseHome: homeDir })?.targets?.find((x) => x.id === "lead-site")?.block,
  );

  // Cap claude for 60 minutes via the real provider-failover cap file.
  setProviderCapped("claude", true, {
    cappedProvidersPath,
    reason: "quota wall",
    ttlMs: 60 * 60_000,
    now: nowMs,
  });

  setAgents([lead]);

  const loop = makeLoop({ now: () => nowMs });

  // While cap is active (t=0, +15m, +30m, +45m): 0 wakes, 0 restart-reply sends, 0 stalls, 0 pushes.
  for (const offsetMin of [0, 15, 30, 45]) {
    nowMs = Date.parse("2027-01-01T12:00:00.000Z") + offsetMin * 60_000;
    const res = await loop.tick();
    assert.deepEqual(res, [], `expected no wakes at +${offsetMin}m while provider is capped`);
  }
  assert.equal(sent.length, 0);
  assert.equal(pushes.length, 0);
  assert.equal(logs.filter((l) => l.type === "blocker").length, 0);
  assert.ok(
    readReplyReceipt({ teamId: "site", laneId: "site", baseHome: homeDir })?.targets?.find((x) => x.id === "lead-site")?.block,
    "pending restart reply must not be lost while capped",
  );
  assert.equal(getWork(activeJob.workId, opts)?.state, "active");
  assert.equal(getWork(queuedJob.workId, opts)?.state, "queued");

  // Advance past resetsAt (+61m): cap has expired -> first tick delivers pending restart reply, next tick wakes for work.
  nowMs = Date.parse("2027-01-01T12:00:00.000Z") + 61 * 60_000;
  const r1 = await loop.tick();
  assert.equal(r1.length, 1);
  assert.equal(r1[0].action, "restart-reply");
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Runtime restarted/);

  nowMs += 15_000;
  const r2 = await loop.tick();
  assert.equal(r2.length, 1);
  assert.equal(r2[0].action, "continue");
  assert.equal(r2[0].attempt, 1);
  assert.equal(sent.length, 2);
  assert.ok(sent[1].text.includes(activeJob.workId));
  assert.equal(getWork(queuedJob.workId, opts)?.state, "active");
});

test("M3: live quota usage >= 95% blocks wakes and recovers when quota drops below threshold", async (t) => {
  const { homeDir, opts, sent, setAgents, makeLoop } = setup(t);
  let nowMs = Date.parse("2027-01-01T12:00:00.000Z");

  const activeJob = await createWork(
    { project: "site", lane: "site", kind: "deliver", state: "active", nextAction: "quota test" },
    opts,
  );

  const runnerDir = join(homeDir, "runner");
  mkdirSync(runnerDir, { recursive: true });
  const limitsPath = join(runnerDir, "limits.jsonl");
  writeFileSync(
    limitsPath,
    JSON.stringify({
      provider: "claude",
      window: "5h",
      usedPct: 98,
      at: new Date(nowMs).toISOString(),
      resetsAt: new Date(nowMs + 2 * 60 * 60_000).toISOString(),
    }) + "\n",
    "utf8",
  );

  setAgents([mkLead("lead-site", { provider: "claude", model: "claude-opus-4-6" })]);
  const loop = makeLoop({ now: () => nowMs });

  assert.deepEqual(await loop.tick(), []);
  assert.equal(sent.length, 0);
  assert.equal(getWork(activeJob.workId, opts)?.state, "active");

  // Quota resets to 15% -> continuity wakes on next tick.
  nowMs += 60_000;
  writeFileSync(
    limitsPath,
    JSON.stringify({
      provider: "claude",
      window: "5h",
      usedPct: 15,
      at: new Date(nowMs).toISOString(),
      resetsAt: new Date(nowMs + 5 * 60 * 60_000).toISOString(),
    }) + "\n",
    "utf8",
  );

  const recovered = await loop.tick();
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].action, "continue");
  assert.equal(sent.length, 1);
});

test("M3: mid-tick race when lead becomes capped between listAgents and freshAgent aborts both continuation wake and restart reply", async (t) => {
  const { homeDir, cappedProvidersPath, opts, sent, logs, setAgents, makeLoop } = setup(t);
  let nowMs = Date.parse("2027-01-01T12:00:00.000Z");

  await createWork(
    { project: "site", lane: "site", kind: "deliver", state: "active", nextAction: "race job" },
    opts,
  );
  const baseLead = mkLead("lead-site", {
    provider: "claude",
    model: "claude-opus-4-6",
    extraLabels: { "vs.handoff-from": "lead-prev" },
  });
  await withReplyLane({ teamId: "site", laneId: "site", baseHome: homeDir }, async (lane) => {
    await lane.deliver({
      kind: "adopt",
      agent: baseLead,
      chips: "# Context chips (site/site)\n- pending race",
      send: async () => ({ delivered: false }),
    });
  });

  setAgents([baseLead]);

  // Race A: freshAgent returns lead with newly stamped hasCappedRetryIntent during restart-reply check.
  const loopA = makeLoop({
    now: () => nowMs,
    freshAgent: async () => ({
      ...baseLead,
      labels: {
        ...baseLead.labels,
        [CAPPED_RETRY_AT_LABEL]: new Date(nowMs).toISOString(),
      },
    }),
  });
  assert.deepEqual(await loopA.tick(), []);
  assert.equal(sent.length, 0);
  assert.ok(
    readReplyReceipt({ teamId: "site", laneId: "site", baseHome: homeDir })?.targets?.find((x) => x.id === "lead-site")?.block,
  );

  // Clear pending reply so we hit the continuation wake path (line 1740) with a disk cap written mid-tick.
  await withReplyLane({ teamId: "site", laneId: "site", baseHome: homeDir }, async (lane) => {
    await lane.deliver({
      kind: "restart",
      agent: baseLead,
      chips: "# Context chips (site/site)\n- cleared",
      send: async () => ({ delivered: true }),
      text: "clear\n",
    });
  });

  let cappedMidTick = false;
  const loopB = makeLoop({
    now: () => nowMs,
    freshAgent: async (id) => {
      if (!cappedMidTick) {
        cappedMidTick = true;
        setProviderCapped("claude", true, {
          cappedProvidersPath,
          reason: "mid-tick quota hit",
          ttlMs: 30 * 60_000,
          now: nowMs,
        });
      }
      return id === "lead-site" ? baseLead : null;
    },
  });
  assert.deepEqual(await loopB.tick(), []);
  assert.equal(sent.length, 0);
  assert.equal(logs.filter((l) => l.type === "blocker").length, 0);
});

test("M3: capped escalation recipient (hub lead) is deferred without waking it, while uncapped sibling lane still wakes; escalation delivers after reset", async (t) => {
  const { cappedProvidersPath, opts, sent, setAgents, makeLoop } = setup(t, {
    teams: [
      {
        id: "site",
        name: "Site",
        lanes: [
          { id: "site", isHub: true, controller: "one-chat" },
          { id: "art", controller: "one-chat" },
          { id: "code", controller: "one-chat" },
        ],
      },
    ],
  });
  let nowMs = Date.parse("2027-01-01T12:00:00.000Z");

  const artJob = await createWork(
    { project: "site", lane: "art", kind: "deliver", state: "active", nextAction: "art task" },
    opts,
  );
  const codeJob = await createWork(
    { project: "site", lane: "code", kind: "explore", state: "active", nextAction: "code task" },
    opts,
  );

  // Cap claude (hub lead) for 3 hours; leave codex (art) and gemini (code) uncapped.
  setProviderCapped("claude", true, {
    cappedProvidersPath,
    reason: "hub cap",
    ttlMs: 3 * 60 * 60_000,
    now: nowMs,
  });

  setAgents([
    mkLead("lead-hub", { lane: "site", provider: "claude", model: "claude-opus-4-6" }),
    mkLead("lead-art", { lane: "art", provider: "codex", model: "gpt-5.4" }),
    mkLead("lead-code", { lane: "code", provider: "gemini", model: "gemini-2.5-pro" }),
  ]);

  const loop = makeLoop({ now: () => nowMs });

  // First tick wakes both uncapped feature leads (art + code), never touches capped hub lead.
  const first = await loop.tick();
  assert.deepEqual(
    first.map((r) => `${r.leadId}:${r.action}`).sort(),
    ["lead-art:continue", "lead-code:continue"],
  );
  assert.equal(sent.filter((s) => s.id === "lead-hub").length, 0);

  // Exhaust art's wake budget (attempts 2 and 3) while hub is still capped.
  nowMs += 10 * 60_000;
  await loop.tick();
  nowMs += 20 * 60_000;
  await loop.tick();

  // Attempt 4 -> art is ready to escalate to lead-hub, which is capped -> must defer, NOT send to lead-hub.
  nowMs += 35 * 60_000;
  const escTick = await loop.tick();
  const artEsc = escTick.find((r) => r.laneId === "art");
  assert.ok(artEsc, "expected escalation result for stalled art lane");
  assert.equal(artEsc.action, "escalate-deferred");
  assert.equal(artEsc.reason, "recipient-capped");
  assert.equal(sent.filter((s) => s.id === "lead-hub").length, 0, "capped hub lead must not be woken by escalation");
  assert.equal(getWork(artJob.workId, opts)?.state, "active");
  assert.equal(getWork(codeJob.workId, opts)?.state, "active");

  // Advance past hub cap reset (+3h + 5m): escalation delivers to lead-hub cleanly.
  nowMs = Date.parse("2027-01-01T12:00:00.000Z") + 3 * 60 * 60_000 + 5 * 60_000;
  const recovered = await loop.tick();
  const deliveredArt = recovered.find((r) => r.laneId === "art" && r.action === "escalate");
  assert.ok(deliveredArt, "expected deferred escalation to deliver once hub cap resets");
  assert.equal(deliveredArt.delivered, true);
  assert.equal(deliveredArt.recipientId, "lead-hub");
  assert.ok(sent.some((s) => s.id === "lead-hub" && s.text.includes(artJob.workId)));
});

test("M3 unit: isCappedLead honors config.labels and config.provider/model fallback", () => {
  const nowMs = Date.parse("2027-01-01T12:00:00.000Z");
  assert.equal(
    isCappedLead({
      id: "lead-cfg-retry",
      labels: {},
      config: { labels: { [CAPPED_RETRY_AT_LABEL]: new Date(nowMs).toISOString() } },
    }),
    true,
  );
  assert.equal(
    isCappedLead(
      {
        id: "lead-cfg-provider",
        labels: {},
        config: { provider: "claude", model: "claude-opus-4-6" },
      },
      { capOpts: { now: nowMs, ignoreDiskCaps: true, cappedProviders: { claude: { reason: "cap" } } } },
    ),
    true,
  );
  assert.equal(
    isCappedLead(
      {
        id: "lead-uncapped",
        provider: "codex",
        model: "gpt-5.4",
        labels: {},
      },
      { capOpts: { now: nowMs, ignoreDiskCaps: true, cappedProviders: { claude: { reason: "cap" } } } },
    ),
    false,
  );
});

test("rn-f439358d9cea M1 unit: isCappedLead fails closed on missing provider/model, unresolvable pool, or lookup exception/malformed result", () => {
  const nowMs = Date.parse("2027-01-01T12:00:00.000Z");
  const uncappedOpts = { now: nowMs, ignoreDiskCaps: true, cappedProviders: {} };

  // Missing both, missing provider, missing model, whitespace-only, and non-string values all fail closed.
  assert.equal(isCappedLead({ id: "lead-none", labels: {} }, { capOpts: uncappedOpts }), true);
  assert.equal(isCappedLead({ id: "lead-no-provider", model: "claude-opus-4-6", labels: {} }, { capOpts: uncappedOpts }), true);
  assert.equal(isCappedLead({ id: "lead-no-model", provider: "claude", labels: {} }, { capOpts: uncappedOpts }), true);
  assert.equal(isCappedLead({ id: "lead-blank-provider", provider: "   ", model: "claude-opus-4-6", labels: {} }, { capOpts: uncappedOpts }), true);
  assert.equal(isCappedLead({ id: "lead-blank-model", provider: "claude", model: "  ", labels: {} }, { capOpts: uncappedOpts }), true);
  assert.equal(isCappedLead({ id: "lead-nonstring", provider: 42, model: "claude-opus-4-6", labels: {} }, { capOpts: uncappedOpts }), true);
  assert.equal(isCappedLead({ id: "lead-unresolvable-pool", provider: "/", model: "foo", labels: {} }, { capOpts: uncappedOpts }), true);

  // Cap-state lookup exception or malformed non-boolean result fails closed.
  assert.equal(
    isCappedLead(
      { id: "lead-throw", provider: "claude", model: "claude-opus-4-6", labels: {} },
      {
        capOpts: uncappedOpts,
        capLookup: () => {
          throw new Error("cap store unreadable");
        },
      },
    ),
    true,
  );
  assert.equal(
    isCappedLead(
      { id: "lead-null-res", provider: "claude", model: "claude-opus-4-6", labels: {} },
      { capOpts: uncappedOpts, capLookup: () => null },
    ),
    true,
  );
  assert.equal(
    isCappedLead(
      { id: "lead-bad-res", provider: "claude", model: "claude-opus-4-6", labels: {} },
      { capOpts: uncappedOpts, capLookup: () => ({ capped: "no" }) },
    ),
    true,
  );

  // Empty top-level provider/model falls back cleanly to populated config.provider/model.
  assert.equal(
    isCappedLead(
      {
        id: "lead-empty-top-fallback",
        provider: "",
        model: " ",
        labels: {},
        config: { provider: "codex", model: "gpt-5.4" },
      },
      { capOpts: uncappedOpts },
    ),
    false,
  );
});

test("rn-f439358d9cea M1: missing provider/model blocks continuity wakes and restart replies, preserves explicit owner actions, and recovers when populated", async (t) => {
  const { homeDir, opts, sent, logs, pushes, setAgents, makeLoop } = setup(t);
  let nowMs = Date.parse("2027-01-01T12:00:00.000Z");

  const activeJob = await createWork(
    { project: "site", lane: "site", kind: "deliver", state: "active", nextAction: "ship slice" },
    opts,
  );
  const queuedJob = await createWork(
    { project: "site", lane: "site", kind: "explore", state: "queued", nextAction: "follow-on" },
    opts,
  );

  const variants = [
    mkLead("lead-site", { extraLabels: { "vs.handoff-from": "lead-prev" } }),
    mkLead("lead-site", { provider: "claude", extraLabels: { "vs.handoff-from": "lead-prev" } }),
    mkLead("lead-site", { model: "claude-opus-4-6", extraLabels: { "vs.handoff-from": "lead-prev" } }),
  ];

  // Explicit owner action (recording/delivering via reply lane) still works while provider/model is missing.
  const ownerDirectDelivered = [];
  await withReplyLane({ teamId: "site", laneId: "site", baseHome: homeDir }, async (lane) => {
    const direct = await lane.deliver({
      kind: "owner",
      agent: variants[0],
      chips: "# Context chips (site/site)\n- explicit owner action",
      send: async (msg) => {
        ownerDirectDelivered.push(msg);
        return { delivered: true };
      },
      text: "owner explicit prompt\n",
    });
    assert.equal(direct.ok, true, "explicit owner action must succeed even when provider/model is missing");

    // Seed a pending restart reply that automated continuity must preserve while provider/model is missing.
    const pending = await lane.deliver({
      kind: "adopt",
      agent: variants[0],
      chips: "# Context chips (site/site)\n- pending owner reply",
      send: async () => ({ delivered: false }),
    });
    assert.equal(pending.ok, false);
  });
  assert.equal(ownerDirectDelivered.length, 1);

  const loop = makeLoop({ now: () => nowMs });

  for (const variant of variants) {
    setAgents([variant]);
    for (let i = 0; i < 3; i++) {
      const res = await loop.tick();
      assert.deepEqual(res, [], "missing provider/model must block all automated continuity wakes");
      nowMs += 35 * 60_000;
    }
  }

  assert.equal(sent.length, 0);
  assert.equal(pushes.length, 0);
  assert.equal(logs.filter((l) => l.type === "blocker").length, 0);
  assert.ok(
    readReplyReceipt({ teamId: "site", laneId: "site", baseHome: homeDir })?.targets?.find((x) => x.id === "lead-site")?.block,
    "pending restart reply must be preserved while provider/model is missing",
  );
  assert.equal(getWork(activeJob.workId, opts)?.state, "active");
  assert.equal(getWork(queuedJob.workId, opts)?.state, "queued");

  // Once provider and model are populated on the lead, continuity recovers cleanly.
  setAgents([
    mkLead("lead-site", {
      provider: "claude",
      model: "claude-opus-4-6",
      extraLabels: { "vs.handoff-from": "lead-prev" },
    }),
  ]);

  const r1 = await loop.tick();
  assert.equal(r1.length, 1);
  assert.equal(r1[0].action, "restart-reply");
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /Runtime restarted/);

  nowMs += 15_000;
  const r2 = await loop.tick();
  assert.equal(r2.length, 1);
  assert.equal(r2[0].action, "continue");
  assert.equal(r2[0].attempt, 1);
  assert.equal(sent.length, 2);
  assert.ok(sent[1].text.includes(activeJob.workId));
  assert.equal(getWork(queuedJob.workId, opts)?.state, "active");
});

test("rn-f439358d9cea M1: cap-state lookup exception and mid-tick missing provider/model abort all wake paths and recover cleanly", async (t) => {
  const { homeDir, opts, sent, logs, pushes, setAgents, makeLoop } = setup(t);
  let nowMs = Date.parse("2027-01-01T12:00:00.000Z");

  const activeJob = await createWork(
    { project: "site", lane: "site", kind: "deliver", state: "active", nextAction: "exception test" },
    opts,
  );
  const validLead = mkLead("lead-site", {
    provider: "claude",
    model: "claude-opus-4-6",
    extraLabels: { "vs.handoff-from": "lead-prev" },
  });

  await withReplyLane({ teamId: "site", laneId: "site", baseHome: homeDir }, async (lane) => {
    await lane.deliver({
      kind: "adopt",
      agent: validLead,
      chips: "# Context chips (site/site)\n- pending reply",
      send: async () => ({ delivered: false }),
    });
  });

  setAgents([validLead]);

  // 1) Initial capLookup exception blocks restart reply and continuation wake without stall blockers/pushes.
  let throwOnLookup = true;
  const loopThrow = makeLoop({
    now: () => nowMs,
    capLookup: () => {
      if (throwOnLookup) throw new Error("cap lookup IO failure");
      return { capped: false, reason: null };
    },
  });

  for (let i = 0; i < ONE_CHAT_MAX_WAKE_ATTEMPTS + 2; i++) {
    assert.deepEqual(await loopThrow.tick(), []);
    nowMs += 35 * 60_000;
  }
  assert.equal(sent.length, 0);
  assert.equal(pushes.length, 0);
  assert.equal(logs.filter((l) => l.type === "blocker").length, 0);

  // 2) Mid-tick race on restart-reply: initial check succeeds, refreshLead sees missing model -> aborts.
  const loopMidRestart = makeLoop({
    now: () => nowMs,
    freshAgent: async () => mkLead("lead-site", { provider: "claude", extraLabels: { "vs.handoff-from": "lead-prev" } }),
  });
  assert.deepEqual(await loopMidRestart.tick(), []);
  assert.equal(sent.length, 0);

  // 3) Mid-tick race on restart-reply: initial check succeeds, second lookup during refreshLead throws -> aborts.
  let restartCalls = 0;
  const loopMidRestartThrow = makeLoop({
    now: () => nowMs,
    capLookup: () => {
      restartCalls += 1;
      if (restartCalls > 1) throw new Error("mid-tick cap lookup failure");
      return { capped: false, reason: null };
    },
  });
  assert.deepEqual(await loopMidRestartThrow.tick(), []);
  assert.equal(sent.length, 0);

  // 4) Recovery when capLookup stops throwing: delivers pending restart reply first, then continuation wake.
  throwOnLookup = false;
  const rec1 = await loopThrow.tick();
  assert.equal(rec1.length, 1);
  assert.equal(rec1[0].action, "restart-reply");
  assert.equal(sent.length, 1);

  // 5) Mid-tick race on continuation wake: freshAgent drops provider OR second lookup throws -> aborts cleanly.
  const loopMidWakeMissing = makeLoop({
    now: () => nowMs,
    freshAgent: async () => mkLead("lead-site", { model: "claude-opus-4-6" }),
  });
  assert.deepEqual(await loopMidWakeMissing.tick(), []);
  assert.equal(sent.length, 1);

  let wakeCalls = 0;
  const loopMidWakeThrow = makeLoop({
    now: () => nowMs,
    capLookup: () => {
      wakeCalls += 1;
      if (wakeCalls > 1) throw new Error("mid-tick wake cap lookup failure");
      return { capped: false, reason: null };
    },
  });
  assert.deepEqual(await loopMidWakeThrow.tick(), []);
  assert.equal(sent.length, 1);

  // Final recovery on continuation wake starts at attempt 1.
  nowMs += 15_000;
  const rec2 = await loopThrow.tick();
  assert.equal(rec2.length, 1);
  assert.equal(rec2[0].action, "continue");
  assert.equal(rec2[0].attempt, 1);
  assert.equal(sent.length, 2);
  assert.ok(sent[1].text.includes(activeJob.workId));
});

test("rn-f439358d9cea M1: hub escalation recipient with missing provider/model or lookup exception defers without waking hub, isolates sibling lane, and delivers on recovery", async (t) => {
  const { opts, sent, setAgents, makeLoop } = setup(t, {
    teams: [
      {
        id: "site",
        name: "Site",
        lanes: [
          { id: "site", isHub: true, controller: "one-chat" },
          { id: "art", controller: "one-chat" },
          { id: "code", controller: "one-chat" },
        ],
      },
    ],
  });
  let nowMs = Date.parse("2027-01-01T12:00:00.000Z");

  const artJob = await createWork(
    { project: "site", lane: "art", kind: "deliver", state: "active", nextAction: "art task" },
    opts,
  );
  await createWork(
    { project: "site", lane: "code", kind: "explore", state: "active", nextAction: "code task" },
    opts,
  );

  // Hub lead is missing provider/model; art and code leads are valid and uncapped.
  setAgents([
    mkLead("lead-hub", { lane: "site" }),
    mkLead("lead-art", { lane: "art", provider: "codex", model: "gpt-5.4" }),
    mkLead("lead-code", { lane: "code", provider: "gemini", model: "gemini-2.5-pro" }),
  ]);

  let throwForHub = false;
  const loop = makeLoop({
    now: () => nowMs,
    capLookup: ({ provider }) => {
      if (throwForHub && provider === "claude") {
        throw new Error("hub cap lookup boom");
      }
      return { capped: false, reason: null };
    },
  });

  // First 3 ticks exhaust art's wake budget while hub is missing provider/model; code also wakes cleanly.
  const first = await loop.tick();
  assert.deepEqual(
    first.map((r) => `${r.leadId}:${r.action}`).sort(),
    ["lead-art:continue", "lead-code:continue"],
  );
  assert.equal(sent.filter((s) => s.id === "lead-hub").length, 0);

  nowMs += 10 * 60_000;
  await loop.tick();
  nowMs += 20 * 60_000;
  await loop.tick();

  // Attempt 4: art escalates to hub, which is missing provider/model -> must defer without waking lead-hub.
  nowMs += 35 * 60_000;
  const escMissing = await loop.tick();
  const artEscMissing = escMissing.find((r) => r.laneId === "art");
  assert.ok(artEscMissing);
  assert.equal(artEscMissing.action, "escalate-deferred");
  assert.equal(artEscMissing.reason, "recipient-capped");
  assert.equal(sent.filter((s) => s.id === "lead-hub").length, 0);

  // Populate hub provider/model, but make capLookup throw for hub's provider -> still defers cleanly!
  throwForHub = true;
  setAgents([
    mkLead("lead-hub", { lane: "site", provider: "claude", model: "claude-opus-4-6" }),
    mkLead("lead-art", { lane: "art", provider: "codex", model: "gpt-5.4" }),
    mkLead("lead-code", { lane: "code", provider: "gemini", model: "gemini-2.5-pro" }),
  ]);
  nowMs += 35 * 60_000;
  const escThrow = await loop.tick();
  const artEscThrow = escThrow.find((r) => r.laneId === "art");
  assert.ok(artEscThrow);
  assert.equal(artEscThrow.action, "escalate-deferred");
  assert.equal(artEscThrow.reason, "recipient-capped");
  assert.equal(sent.filter((s) => s.id === "lead-hub").length, 0);

  // Clear exception -> deferred escalation delivers cleanly to lead-hub.
  throwForHub = false;
  nowMs += 35 * 60_000;
  const recovered = await loop.tick();
  const deliveredArt = recovered.find((r) => r.laneId === "art" && r.action === "escalate");
  assert.ok(deliveredArt);
  assert.equal(deliveredArt.delivered, true);
  assert.equal(deliveredArt.recipientId, "lead-hub");
  assert.ok(sent.some((s) => s.id === "lead-hub" && s.text.includes(artJob.workId)));
});

test("rn-f439358d9cea M1: throwing isLeadCapped callback fails closed for that lead without blocking healthy sibling lane, and recovers", async (t) => {
  const { opts, sent, setAgents, makeLoop } = setup(t, {
    teams: [
      {
        id: "site",
        name: "Site",
        lanes: [
          { id: "art", controller: "one-chat" },
          { id: "code", controller: "one-chat" },
        ],
      },
    ],
  });
  let nowMs = Date.parse("2027-01-01T12:00:00.000Z");

  await createWork({ project: "site", lane: "art", kind: "deliver", state: "active", nextAction: "art" }, opts);
  await createWork({ project: "site", lane: "code", kind: "explore", state: "active", nextAction: "code" }, opts);

  setAgents([
    mkLead("lead-art", { lane: "art", provider: "codex", model: "gpt-5.4" }),
    mkLead("lead-code", { lane: "code", provider: "gemini", model: "gemini-2.5-pro" }),
  ]);

  let failArt = true;
  const loop = makeLoop({
    now: () => nowMs,
    isLeadCapped: (agent) => {
      if (failArt && agent.id === "lead-art") throw new Error("custom cap check threw");
      return false;
    },
  });

  const r1 = await loop.tick();
  assert.deepEqual(
    r1.map((r) => `${r.leadId}:${r.action}`),
    ["lead-code:continue"],
    "throwing isLeadCapped must fail closed for lead-art without breaking lead-code",
  );
  assert.equal(sent.filter((s) => s.id === "lead-art").length, 0);

  failArt = false;
  nowMs += 15_000;
  const r2 = await loop.tick();
  assert.deepEqual(
    r2.map((r) => `${r.leadId}:${r.action}`),
    ["lead-art:continue"],
    "lead-art must recover once isLeadCapped stops throwing",
  );
});
