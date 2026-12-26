// W2-1 tests: idea-1846 (auto-drain cap & stagger), idea-2270 L2 (requester successor lookup),
// idea-3018 (stop counting non-buddy/drained/failed events as buddyRestarts),
// idea-3231 + idea-3557 (buddy restart cause codes, repeat-restart dedupe, spike detection).
import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEFAULT_AUTO_DRAIN_CAP,
  DEFAULT_AUTO_DRAIN_STAGGER_MS,
  formatRequestStatus,
  stepRequest,
  parseAutoDrainCap,
  parseAutoDrainStaggerMs,
} from "../server/restart-request.mjs";
import {
  checkBuddyRestartSpike,
  lifecycleMetricOf,
  lifecyclePromptLines,
  buildLifecyclePerDay,
} from "../server/usage-lifecycle.mjs";
import {
  BUDDY_RESTART_DEDUPE_COOLDOWN_MS,
  appendVsLogEntry,
  classifyBuddyRestartCause,
  maybeWarnBuddyRestartSpike,
  performBrainstormRestart,
  resetBrainstormRestartState,
} from "../server/brainstorm.mjs";
import { seedDefaultPack } from "../server/profiles.mjs";

const base = process.env.VS_TEST_TMPDIR || path.join(os.homedir(), ".cache", "vs-test-tmp", "w21-restart-buddy");
mkdirSync(base, { recursive: true });
const dirs = [];
const tmp = () => {
  const d = mkdtempSync(path.join(base, "w21-"));
  dirs.push(d);
  return d;
};
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

const T0 = Date.parse("2026-12-26T06:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const TIP = "499a169b8";

function makeReq(over = {}) {
  return {
    id: "rr-w21-1",
    tip: TIP,
    requestedBy: "rn-ove",
    team: "vibesquad",
    lane: "vibesquad",
    needs: "server-restart",
    createdAt: iso(T0),
    requestedAt: iso(T0),
    deadline: iso(T0 + 30 * 60_000),
    state: "requested",
    asked: {},
    drained: {},
    gone: {},
    ...over,
  };
}

function makeLead(n) {
  return { leadId: `rn-l${n}`, team: "vibesquad", lane: `lane-${n}`, title: `Lane ${n}` };
}

function makeBuddyRoot(home) {
  const dir = tmp();
  mkdirSync(path.join(dir, "docs", "brainstorm"), { recursive: true });
  writeFileSync(path.join(dir, "docs", "brainstorm", "feat.md"), "# Feat\n\n## Open\n- item\n", "utf8");
  const profilesPath = path.join(dir, "profiles.json");
  seedDefaultPack(profilesPath);
  writeFileSync(
    path.join(dir, "teams.json"),
    JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", hub: "vibesquad", lanes: [{ id: "feat", name: "Feat" }] }] }),
    "utf8",
  );
  return { dir, profilesPath, home };
}

function makeFakeClient(agents, { failCreate = false } = {}) {
  let seq = 0;
  const creates = [];
  return {
    creates,
    async fetchAgents() { return [...agents.values()]; },
    async fetchAgent(id) { return agents.has(id) ? { agent: agents.get(id) } : null; },
    async createAgent(req) {
      creates.push(req);
      if (failCreate) throw new Error("runner draining");
      const created = {
        id: `bs-new-${++seq}`,
        title: req.config.title,
        provider: req.config.provider,
        model: req.config.model,
        cwd: req.config.cwd,
        status: "idle",
        labels: { ...req.labels },
        updatedAt: new Date().toISOString(),
      };
      agents.set(created.id, created);
      return created;
    },
    async cancelAgent() {},
    async detachAgent() {},
    async updateAgent(id, { name, labels }) {
      const a = agents.get(id);
      if (a) {
        if (name) a.title = name;
        if (labels) a.labels = { ...a.labels, ...labels };
      }
    },
    async archiveAgent(id) {
      const a = agents.get(id);
      if (a) a.archivedAt = new Date().toISOString();
    },
  };
}

function readLogEntries(vsHome, team = "vibesquad") {
  const f = path.join(vsHome, "teams", team, "log.jsonl");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

// ---- idea-1846: quiet auto-drains complete without capping; drain asks cap per wave and stagger the rest --------------

test("idea-1846 (M1): quiet auto-drains complete in one tick without capping or prompting", () => {
  assert.equal(DEFAULT_AUTO_DRAIN_CAP, 10);
  assert.ok(DEFAULT_AUTO_DRAIN_STAGGER_MS >= 10_000);
  assert.equal(parseAutoDrainCap("4"), 4);
  assert.equal(parseAutoDrainCap("0"), DEFAULT_AUTO_DRAIN_CAP);
  assert.equal(parseAutoDrainCap("bad"), DEFAULT_AUTO_DRAIN_CAP);
  assert.equal(parseAutoDrainStaggerMs("5000"), 5000);
  assert.equal(parseAutoDrainStaggerMs("-1"), DEFAULT_AUTO_DRAIN_STAGGER_MS);

  const leads = Array.from({ length: 25 }, (_, i) => makeLead(i + 1));
  const verdicts = Object.fromEntries(leads.map((l) => [l.leadId, { ok: true }]));
  const emptyHeld = { byLead: {}, unresolved: [], gone: [] };
  const req = makeReq();

  const actions = stepRequest(req, { now: T0, leads, held: emptyHeld, verdicts, autoDrainCap: 10, autoDrainStaggerMs: 15_000 });
  assert.equal(actions.filter((a) => a.kind === "ask").length, 0, "quiet auto-drains must never be prompted");
  assert.equal(Object.keys(req.drained).length, 25, "all quiet leads auto-drain immediately without capping");
  assert.equal(req.state, "firing");
  assert.ok(actions.some((a) => a.kind === "fire"));
});

test("idea-1846 (H1): missing/null verdict on tick 2 does not trigger an uncapped ask storm", () => {
  const leads = Array.from({ length: 15 }, (_, i) => makeLead(i + 1));
  const held = {
    byLead: Object.fromEntries(leads.map((l) => [l.leadId, [{ agentId: `w-${l.leadId}`, work: [{ pid: 100, cmd: "npm test" }] }]])),
    unresolved: [],
    gone: [],
  };
  const verdicts = Object.fromEntries(leads.map((l) => [l.leadId, { ok: false, ids: [`w-${l.leadId}`], unprobedOnly: false }]));
  const req = makeReq();

  // Tick 1: cap=5 asks go out, 10 leads deferred.
  const a1 = stepRequest(req, { now: T0, leads, held, verdicts, autoDrainCap: 5, autoDrainStaggerMs: 15_000 });
  assert.equal(a1.filter((a) => a.kind === "ask").length, 5);
  assert.equal(Object.values(req.asked).filter((a) => a.askDeferred).length, 10);

  // Tick 2 (inside stagger window) with null verdicts (e.g. health read failed / autoDrainVerdicts threw): 0 new asks.
  const a2 = stepRequest(req, { now: T0 + 5_000, leads, held: null, verdicts: null, autoDrainCap: 5, autoDrainStaggerMs: 15_000 });
  assert.equal(a2.filter((a) => a.kind === "ask").length, 0, "null verdict inside stagger window must not bypass cap");
  assert.equal(Object.values(req.asked).filter((a) => a.askDeferred).length, 10);

  // Tick 3 (wave open) with null verdicts: still capped at 5 asks, never all 10 at once.
  const a3 = stepRequest(req, { now: T0 + 15_000, leads, held: null, verdicts: null, autoDrainCap: 5, autoDrainStaggerMs: 15_000 });
  assert.equal(a3.filter((a) => a.kind === "ask").length, 5, "null verdict on open wave must respect cap");
  assert.equal(Object.values(req.asked).filter((a) => a.askDeferred).length, 5);
});

test("idea-1846: ask fan-out is also capped per wave when many leads hold work", () => {
  const leads = Array.from({ length: 15 }, (_, i) => makeLead(i + 1));
  const held = {
    byLead: Object.fromEntries(leads.map((l) => [l.leadId, [{ agentId: `w-${l.leadId}`, work: [{ pid: 100, cmd: "npm test" }] }]])),
    unresolved: [],
    gone: [],
  };
  const verdicts = Object.fromEntries(leads.map((l) => [l.leadId, { ok: false, ids: [`w-${l.leadId}`], unprobedOnly: false }]));
  const req = makeReq();
  const a1 = stepRequest(req, { now: T0, leads, held, verdicts, autoDrainCap: 5, autoDrainStaggerMs: 15_000 });
  assert.equal(a1.filter((a) => a.kind === "ask").length, 5);
  assert.equal(Object.values(req.asked).filter((a) => a.askDeferred).length, 10);
  const a2 = stepRequest(req, { now: T0 + 15_000, leads, held, verdicts, autoDrainCap: 5, autoDrainStaggerMs: 15_000 });
  assert.equal(a2.filter((a) => a.kind === "ask").length, 5);
  assert.equal(Object.values(req.asked).filter((a) => a.askDeferred).length, 5);
});

// ---- idea-2270 L2: requester notification resolves live lane successor -----------------------------------------------

test("idea-2270 L2: requester close notice routes to live lane successor when original requester handed off", () => {
  const req = makeReq({
    state: "done",
    requestedBy: "rn-ove-old",
    team: "vibesquad",
    lane: "vibesquad",
    doneAt: iso(T0 + 60_000),
  });
  const live = [
    { leadId: "rn-ove-new", team: "vibesquad", lane: "vibesquad" },
    { leadId: "rn-bug", team: "vibesquad", lane: "bug-chaser" },
  ];
  const actions = stepRequest(req, { now: T0 + 60_000, leads: live });
  const sends = actions.filter((a) => a.kind === "send");
  assert.deepEqual(sends.map((s) => s.leadId), ["rn-ove-new"]);
  assert.match(sends[0].text, /You requested it; there is no hold to lift/);
  assert.equal(req.wake.requester, "rn-ove-new");
  assert.equal(req.wake.requesterFrom, "rn-ove-old");
});

test("idea-2270 L2: dead requester with no unique live lane successor is skipped instead of sent to dead id", () => {
  const req = makeReq({
    state: "done",
    requestedBy: "rn-ove-old",
    team: "vibesquad",
    lane: "vibesquad",
    doneAt: iso(T0 + 60_000),
  });
  const live = [{ leadId: "rn-bug", team: "vibesquad", lane: "bug-chaser" }];
  const actions = stepRequest(req, { now: T0 + 60_000, leads: live });
  assert.deepEqual(actions.filter((a) => a.kind === "send"), []);
  assert.equal(req.wake.requester, undefined);
});

// ---- idea-3018: exclude drained / non-buddy / skipped events from buddyRestarts ---------------------------------------

test("idea-3018: lifecycleMetricOf excludes drained, lead, restart-request, and skipped/deduped events from buddyRestarts", () => {
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: "brainstorm-restart (auto-token-limit) cause=token_limit: 150000 tok" }), "buddyRestarts");
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: "brainstorm-restart (start-brainstorm): 0 tok" }), "buddyRestarts");
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: "brainstorm-restart-deduped (auto-token-limit)" }), null);
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: "brainstorm-restart-skipped: drain" }), null);
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: "brainstorm-restart (restart-request): 0 tok" }), null);
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: "brainstorm-restart (restart-request-drain): 0 tok" }), null);
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: "brainstorm-restart (drain): 0 tok" }), null);
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: "brainstorm-restart (manual) cause=manual role=lead: 0 tok" }), null);
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: "brainstorm-restart (manual) cause=restart_drain: 0 tok" }), null);
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: "brainstorm-restart (buddy-restart-verb: stuck after drain) cause=cli_restart: 0 tok" }), "buddyRestarts");
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: "brainstorm-restart (drain fix): 0 tok" }), "buddyRestarts");
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: "buddy-restart-deduped (auto-token-limit) cause=token_limit" }), null);
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: "restart-request rr-1 auto-drained 44 lead(s)" }), null);
});

test("idea-3018: failed createAgent does not log a brainstorm-restart metric", async () => {
  resetBrainstormRestartState();
  const vsHome = process.env.VIBESQUAD_HOME;
  const { dir, profilesPath } = makeBuddyRoot(vsHome);
  const agents = new Map([
    ["bs-fail", { id: "bs-fail", title: "Feat Buddy", provider: "claude", model: "sonnet", cwd: dir, status: "idle", labels: { team: "vibesquad", lane: "feat", role: "brainstorm" } }],
  ]);
  const client = makeFakeClient(agents, { failCreate: true });
  await assert.rejects(
    performBrainstormRestart({
      agentId: "bs-fail",
      teamId: "vibesquad",
      laneId: "feat",
      reason: "auto-token-limit",
      usedTokens: 160_000,
      oldAgent: agents.get("bs-fail"),
      agentClient: client,
      profilesPath,
      backstopDelayMs: 60_000,
    }, dir),
    /runner draining/,
  );
  const logs = readLogEntries(vsHome);
  assert.equal(logs.filter((e) => String(e.text ?? "").startsWith("brainstorm-restart")).length, 0, "failed spawn must not emit brainstorm-restart");
});

// ---- idea-3231 + idea-3557: cause codes, dedupe cooldown, spike check ------------------------------------------------

test("idea-3231 + idea-3557: classifyBuddyRestartCause maps reasons to structured cause codes", () => {
  assert.equal(classifyBuddyRestartCause("start-brainstorm"), "first_start");
  assert.equal(classifyBuddyRestartCause("auto-token-limit"), "token_limit");
  assert.equal(classifyBuddyRestartCause("auto-hard-limit"), "token_limit");
  assert.equal(classifyBuddyRestartCause("auto-150k"), "token_limit");
  assert.equal(classifyBuddyRestartCause("auto-crash"), "crash_recovery");
  assert.equal(classifyBuddyRestartCause("auto-something"), "auto_other");
  assert.equal(classifyBuddyRestartCause("handoff"), "handoff");
  assert.equal(classifyBuddyRestartCause("buddy-restart-verb: stale"), "cli_restart");
  assert.equal(classifyBuddyRestartCause("buddy-restart-verb: stuck after drain"), "cli_restart");
  assert.equal(classifyBuddyRestartCause("manual"), "manual");
  assert.equal(classifyBuddyRestartCause("restart-request-drain"), "restart_drain");
  assert.equal(classifyBuddyRestartCause("drain"), "restart_drain");
  assert.equal(classifyBuddyRestartCause("recovered-after-drain"), "other");
  assert.equal(classifyBuddyRestartCause("mystery"), "other");
});

test("idea-3231 + idea-3557: buddy restart records cause code, label, and dedupes repeat auto restarts across cooldown window", async () => {
  resetBrainstormRestartState();
  assert.ok(BUDDY_RESTART_DEDUPE_COOLDOWN_MS >= 5 * 60_000);
  const vsHome = process.env.VIBESQUAD_HOME;
  const { dir, profilesPath } = makeBuddyRoot(vsHome);
  const agents = new Map([
    ["bs-a", { id: "bs-a", title: "Feat Buddy", provider: "claude", model: "sonnet", cwd: dir, status: "idle", labels: { team: "vibesquad", lane: "feat", role: "brainstorm" } }],
  ]);
  const client = makeFakeClient(agents);
  const r1 = await performBrainstormRestart({
    agentId: "bs-a",
    teamId: "vibesquad",
    laneId: "feat",
    reason: "auto-token-limit",
    usedTokens: 155_000,
    oldAgent: agents.get("bs-a"),
    agentClient: client,
    profilesPath,
    backstopDelayMs: 60_000,
    baseHome: vsHome,
  }, dir);
  assert.equal(r1.ok, true);
  assert.equal(r1.cause, "token_limit");
  assert.equal(client.creates[0].labels["vs.restart-cause"], "token_limit");

  const logs1 = readLogEntries(vsHome);
  const m1 = logs1.find((e) => e.text.startsWith("brainstorm-restart"));
  assert.ok(m1, "expected brainstorm-restart metric");
  assert.match(m1.text, /cause=token_limit/);
  assert.match(m1.text, /reason=auto-token-limit/);

  // Simulate a new Buddy id in the same lane right after (e.g. crash loop or restart wiping restartedAgents).
  agents.set("bs-b", { id: "bs-b", title: "Feat Buddy", provider: "claude", model: "sonnet", cwd: dir, status: "idle", labels: { team: "vibesquad", lane: "feat", role: "brainstorm" } });
  const r2 = await performBrainstormRestart({
    agentId: "bs-b",
    teamId: "vibesquad",
    laneId: "feat",
    reason: "auto-token-limit",
    usedTokens: 155_000,
    oldAgent: agents.get("bs-b"),
    agentClient: client,
    profilesPath,
    backstopDelayMs: 60_000,
    baseHome: vsHome,
  }, dir);
  assert.equal(r2.ok, true);
  assert.equal(r2.skipped, true);
  assert.equal(r2.reason, "cooldown-active");
  assert.equal(r2.cause, "token_limit");
  assert.equal(client.creates.length, 1, "repeat auto restart must be deduped");
  const dedupedLog = readLogEntries(vsHome).find((e) => e.text.startsWith("buddy-restart-deduped"));
  assert.ok(dedupedLog, "dedupe skip should be logged without brainstorm-restart prefix");
  assert.equal(lifecycleMetricOf({ t: T0, ...dedupedLog }), null, "deduped event must not count as buddyRestarts");

  // Even after wiping in-memory state (simulating server restart), persisted dedupe still blocks repeat auto restart.
  resetBrainstormRestartState();
  agents.set("bs-c", { id: "bs-c", title: "Feat Buddy", provider: "claude", model: "sonnet", cwd: dir, status: "idle", labels: { team: "vibesquad", lane: "feat", role: "brainstorm" } });
  const r3 = await performBrainstormRestart({
    agentId: "bs-c",
    teamId: "vibesquad",
    laneId: "feat",
    reason: "auto-token-limit",
    usedTokens: 155_000,
    oldAgent: agents.get("bs-c"),
    agentClient: client,
    profilesPath,
    backstopDelayMs: 60_000,
    baseHome: vsHome,
  }, dir);
  assert.equal(r3.skipped, true);
  assert.equal(r3.reason, "cooldown-active");
  assert.equal(client.creates.length, 1, "persisted dedupe must survive reset/server restart");
});

test("idea-3231: checkBuddyRestartSpike detects >2x baseline and breaks down causes", () => {
  const day = 86_400_000;
  const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0);
  const recs = [];
  // Prior 7 days: 1/day (7 total)
  for (let d = 7; d <= 13; d++) {
    recs.push({ t: nowMs - d * day, type: "metric", text: "brainstorm-restart (auto-token-limit) cause=token_limit: 150000 tok" });
  }
  // Last 7 days: 3/day (21 total = 3x baseline)
  for (let d = 0; d <= 6; d++) {
    for (let i = 0; i < 3; i++) {
      const cause = i === 0 ? "crash_recovery" : "token_limit";
      recs.push({ t: nowMs - d * day - i * 1000, type: "metric", text: `brainstorm-restart (auto-${cause}) cause=${cause}: 150000 tok` });
    }
  }
  const spike = checkBuddyRestartSpike(recs, { nowMs });
  assert.equal(spike.spiked, true);
  assert.equal(spike.ratio, 3);
  assert.equal(spike.causes.token_limit, 14);
  assert.equal(spike.causes.crash_recovery, 7);

  const lc = buildLifecyclePerDay(recs, { nowMs });
  const lines = lifecyclePromptLines(lc).join("\n");
  assert.match(lines, /buddyRestarts.*SHIFT up/);
});

// ---- H2 + M2: real-home log write guard and non-blocking spike check -------------------------------------------------

test("H2: appendVsLogEntry skips writing to real home under test runner unless VS_ALLOW_REAL_HOME=1", () => {
  const fakeRealHome = tmp();
  const prevReal = process.env.VS_TEST_REAL_HOME;
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevAllow = process.env.VS_ALLOW_REAL_HOME;
  process.env.VS_TEST_REAL_HOME = fakeRealHome;
  process.env.VIBESQUAD_HOME = fakeRealHome;
  delete process.env.VS_ALLOW_REAL_HOME;
  try {
    const res = appendVsLogEntry({ teamId: "vibesquad", laneId: "feat", agent: "bs-1", type: "metric", text: "brainstorm-restart (manual): 0 tok" });
    assert.equal(res.skipped, true);
    assert.equal(existsSync(path.join(fakeRealHome, "teams", "vibesquad", "log.jsonl")), false);
    assert.equal(existsSync(path.join(fakeRealHome, "logs", "vibesquad--feat.jsonl")), false);

    // Explicitly passing homeDir pointing at real home is also blocked.
    const res2 = appendVsLogEntry({ teamId: "vibesquad", laneId: "feat", agent: "bs-1", type: "metric", text: "brainstorm-restart (manual): 0 tok" }, { homeDir: fakeRealHome });
    assert.equal(res2.skipped, true);
    assert.equal(existsSync(path.join(fakeRealHome, "teams", "vibesquad", "log.jsonl")), false);

    // VS_ALLOW_REAL_HOME=1 opts out.
    process.env.VS_ALLOW_REAL_HOME = "1";
    const res3 = appendVsLogEntry({ teamId: "vibesquad", laneId: "feat", agent: "bs-1", type: "metric", text: "brainstorm-restart (manual): 0 tok" });
    assert.equal(res3.skipped, undefined);
    assert.equal(existsSync(path.join(fakeRealHome, "teams", "vibesquad", "log.jsonl")), true);
  } finally {
    if (prevReal === undefined) delete process.env.VS_TEST_REAL_HOME; else process.env.VS_TEST_REAL_HOME = prevReal;
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevAllow === undefined) delete process.env.VS_ALLOW_REAL_HOME; else process.env.VS_ALLOW_REAL_HOME = prevAllow;
  }
});

test("M2: maybeWarnBuddyRestartSpike scans asynchronously without blocking the caller tick", async () => {
  resetBrainstormRestartState();
  const vsHome = tmp();
  const tDir = path.join(vsHome, "teams", "spike-team");
  mkdirSync(tDir, { recursive: true });
  const day = 86_400_000;
  const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0);
  const lines = [];
  for (let d = 7; d <= 13; d++) {
    lines.push(JSON.stringify({ ts: new Date(nowMs - d * day).toISOString(), type: "metric", text: "brainstorm-restart (auto-token-limit) cause=token_limit: 150000 tok" }));
  }
  for (let d = 0; d <= 6; d++) {
    for (let i = 0; i < 3; i++) {
      lines.push(JSON.stringify({ ts: new Date(nowMs - d * day - i * 1000).toISOString(), type: "metric", text: "brainstorm-restart (auto-token-limit) cause=token_limit: 150000 tok" }));
    }
  }
  writeFileSync(path.join(tDir, "log.jsonl"), lines.join("\n") + "\n", "utf8");

  const scheduled = maybeWarnBuddyRestartSpike({ teamId: "spike-team", laneId: "feat", agentId: "bs-1", baseHome: vsHome, nowMs });
  assert.equal(scheduled, true);
  // Must NOT have appended synchronously on the same tick.
  assert.equal(readLogEntries(vsHome, "spike-team").some((e) => String(e.text ?? "").startsWith("buddy-restart-spike:")), false);

  // After async scan completes, spike metric is recorded once.
  const deadline = Date.now() + 2000;
  let found = [];
  while (Date.now() < deadline) {
    found = readLogEntries(vsHome, "spike-team").filter((e) => String(e.text ?? "").startsWith("buddy-restart-spike:"));
    if (found.length) break;
    await new Promise((r) => setTimeout(r, 15));
  }
  assert.equal(found.length, 1);
  assert.match(found[0].text, /ratio=3/);
  assert.match(found[0].text, /token_limit=21/);
});

test("L1: free-text reason containing cause= or role=lead cannot spoof buddyRestarts counting or cause breakdown", async () => {
  // Old log-line format: free-text reason before cause=
  const oldSpoofCause = "brainstorm-restart (buddy-restart-verb: cause=restart_drain) cause=cli_restart reason=buddy-restart-verb:_cause=restart_drain: 0 tok -> spawning fresh Feat Buddy";
  const oldSpoofRole = "brainstorm-restart (buddy-restart-verb: role=lead) cause=cli_restart reason=buddy-restart-verb:_role=lead: 0 tok -> spawning fresh Feat Buddy";
  const oldSpoofBoth = "brainstorm-restart (manual: role=lead cause=restart_drain) cause=manual reason=manual:role=lead_cause=restart_drain: 0 tok -> spawning fresh Feat (x)";
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: oldSpoofCause }), "buddyRestarts");
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: oldSpoofRole }), "buddyRestarts");
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: oldSpoofBoth }), "buddyRestarts");

  const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0);
  const spikeOld = checkBuddyRestartSpike([
    { t: nowMs - 1000, type: "metric", text: oldSpoofCause },
    { t: nowMs - 2000, type: "metric", text: oldSpoofRole },
    { t: nowMs - 3000, type: "metric", text: oldSpoofBoth },
  ], { nowMs });
  assert.equal(spikeOld.last, 3);
  assert.equal(spikeOld.causes.cli_restart, 2);
  assert.equal(spikeOld.causes.manual, 1);
  assert.equal(spikeOld.causes.restart_drain, undefined);

  // New log-line format emitted by performBrainstormRestart puts cause= before free-text reason.
  resetBrainstormRestartState();
  const vsHome = process.env.VIBESQUAD_HOME;
  const { dir, profilesPath } = makeBuddyRoot(vsHome);
  const agents = new Map([
    ["bs-spoof", { id: "bs-spoof", title: "Feat Buddy", provider: "claude", model: "sonnet", cwd: dir, status: "idle", labels: { team: "vibesquad", lane: "feat", role: "brainstorm" } }],
  ]);
  const client = makeFakeClient(agents);
  const r = await performBrainstormRestart({
    agentId: "bs-spoof",
    teamId: "vibesquad",
    laneId: "feat",
    reason: "buddy-restart-verb: cause=restart_drain role=lead",
    usedTokens: 1000,
    oldAgent: agents.get("bs-spoof"),
    agentClient: client,
    profilesPath,
    backstopDelayMs: 60_000,
    baseHome: vsHome,
  }, dir);
  assert.equal(r.ok, true);
  const logs = readLogEntries(vsHome);
  const m = logs.findLast((e) => String(e.text ?? "").startsWith("brainstorm-restart"));
  assert.ok(m, "expected brainstorm-restart metric");
  assert.equal(lifecycleMetricOf({ t: nowMs, ...m }), "buddyRestarts");
  const spikeNew = checkBuddyRestartSpike([{ t: nowMs, ...m }], { nowMs, minCount: 1 });
  assert.equal(spikeNew.causes.cli_restart, 1);
  assert.equal(spikeNew.causes.restart_drain, undefined);
});

test("L3: holdoff leads and withdrawn auto-drains respect per-wave cap, update autoDrainWaveAt, and drain on later waves", () => {
  const leads = Array.from({ length: 12 }, (_, i) => makeLead(i + 1));
  const heldBusy = {
    byLead: Object.fromEntries(leads.map((l) => [l.leadId, [{ agentId: `w-${l.leadId}`, work: [{ pid: 200, cmd: "npm test" }] }]])),
    unresolved: [],
    gone: [],
  };
  const verdictsBusy = Object.fromEntries(leads.map((l) => [l.leadId, { ok: false, ids: [`w-${l.leadId}`], unprobedOnly: false }]));

  // Case A: 12 leads start in holdoff (unprobedOnly), then probe reports real work on tick 2.
  const reqHold = makeReq();
  const verdictsUnprobed = Object.fromEntries(leads.map((l) => [l.leadId, { ok: false, ids: [`w-${l.leadId}`], unprobedOnly: true }]));
  const h1 = stepRequest(reqHold, { now: T0, leads, held: heldBusy, verdicts: verdictsUnprobed, autoDrainCap: 5, autoDrainStaggerMs: 15_000 });
  assert.equal(h1.filter((a) => a.kind === "ask").length, 0);
  assert.equal(Object.values(reqHold.asked).filter((a) => a.holdoff).length, 12);
  assert.equal(reqHold.autoDrainWaveAt, undefined);

  const h2 = stepRequest(reqHold, { now: T0 + 1_000, leads, held: heldBusy, verdicts: verdictsBusy, autoDrainCap: 5, autoDrainStaggerMs: 15_000 });
  assert.equal(h2.filter((a) => a.kind === "ask").length, 5, "holdoff leads must respect wave cap");
  assert.equal(reqHold.autoDrainWaveAt, iso(T0 + 1_000), "holdoff asks must update autoDrainWaveAt");
  assert.equal(Object.values(reqHold.asked).filter((a) => a.askDeferred).length, 7);

  // Inside stagger window -> 0 asks.
  const h3 = stepRequest(reqHold, { now: T0 + 5_000, leads, held: heldBusy, verdicts: verdictsBusy, autoDrainCap: 5, autoDrainStaggerMs: 15_000 });
  assert.equal(h3.filter((a) => a.kind === "ask").length, 0);

  // Next two open waves ask the remaining 5 + 2 leads (no lead delayed for good).
  const h4 = stepRequest(reqHold, { now: T0 + 16_000, leads, held: heldBusy, verdicts: verdictsBusy, autoDrainCap: 5, autoDrainStaggerMs: 15_000 });
  assert.equal(h4.filter((a) => a.kind === "ask").length, 5);
  const h5 = stepRequest(reqHold, { now: T0 + 31_000, leads, held: heldBusy, verdicts: verdictsBusy, autoDrainCap: 5, autoDrainStaggerMs: 15_000 });
  assert.equal(h5.filter((a) => a.kind === "ask").length, 2);
  assert.equal(Object.values(reqHold.asked).filter((a) => a.askDeferred || a.holdoff).length, 0);

  // Case B: 12 quiet auto-drained leads withdraw when their lanes gain real work (while another lead kept the request draining).
  const reqWith = makeReq({
    state: "draining",
    drainingAt: iso(T0),
    asked: Object.fromEntries(leads.map((l) => [l.leadId, { team: l.team, lane: l.lane, title: l.title, askedAt: iso(T0), quiet: true, auto: iso(T0) }])),
    drained: Object.fromEntries(leads.map((l) => [l.leadId, iso(T0)])),
  });
  const w1 = stepRequest(reqWith, { now: T0 + 2_000, leads, held: heldBusy, verdicts: verdictsBusy, autoDrainCap: 5, autoDrainStaggerMs: 15_000 });
  assert.equal(w1.filter((a) => a.kind === "ask").length, 5, "withdrawn auto-drains must respect wave cap");
  assert.equal(reqWith.autoDrainWaveAt, iso(T0 + 2_000), "withdrawn auto-drain asks must update autoDrainWaveAt");
  assert.equal(Object.values(reqWith.asked).filter((a) => a.askDeferred).length, 7);

  // Subsequent waves ask all remaining withdrawn leads.
  const w2 = stepRequest(reqWith, { now: T0 + 17_000, leads, held: heldBusy, verdicts: verdictsBusy, autoDrainCap: 5, autoDrainStaggerMs: 15_000 });
  assert.equal(w2.filter((a) => a.kind === "ask").length, 5);
  const w3 = stepRequest(reqWith, { now: T0 + 32_000, leads, held: heldBusy, verdicts: verdictsBusy, autoDrainCap: 5, autoDrainStaggerMs: 15_000 });
  assert.equal(w3.filter((a) => a.kind === "ask").length, 2);
  assert.equal(Object.values(reqWith.asked).filter((a) => a.askDeferred).length, 0);
});

test("L4: dedupe ignores and prunes future or non-number ts entries and writes atomically", async () => {
  resetBrainstormRestartState();
  const vsHome = tmp();
  const { dir, profilesPath } = makeBuddyRoot(vsHome);
  const dedupeFile = path.join(vsHome, "buddy-restart-dedupe.json");
  writeFileSync(dedupeFile, JSON.stringify({
    "vibesquad:feat:": { newAgentId: "bs-future", ts: Date.now() + 3_600_000 },
    "vibesquad:other-future:": { newAgentId: "bs-of", ts: Date.now() + 3_600_000 },
    "vibesquad:str:": { newAgentId: "bs-str", ts: String(Date.now()) },
    "vibesquad:bad:": { newAgentId: "bs-bad", ts: null },
  }), "utf8");

  const agents = new Map([
    ["bs-fut-old", { id: "bs-fut-old", title: "Feat Buddy", provider: "claude", model: "sonnet", cwd: dir, status: "idle", labels: { team: "vibesquad", lane: "feat", role: "brainstorm" } }],
  ]);
  const client = makeFakeClient(agents);
  const r = await performBrainstormRestart({
    agentId: "bs-fut-old",
    teamId: "vibesquad",
    laneId: "feat",
    reason: "auto-token-limit",
    usedTokens: 160_000,
    oldAgent: agents.get("bs-fut-old"),
    agentClient: client,
    profilesPath,
    backstopDelayMs: 60_000,
    baseHome: vsHome,
  }, dir);
  assert.equal(r.ok, true);
  assert.equal(r.skipped, undefined, "future ts entry must not trigger cooldown skip");
  assert.equal(client.creates.length, 1);

  const saved = JSON.parse(readFileSync(dedupeFile, "utf8"));
  assert.equal(saved["vibesquad:other-future:"], undefined, "future ts entry on another lane must be pruned");
  assert.equal(saved["vibesquad:str:"], undefined, "non-number ts entry must be pruned");
  assert.equal(saved["vibesquad:bad:"], undefined, "null ts entry must be pruned");
  assert.equal(saved["vibesquad:feat:"]?.newAgentId, r.newAgentId);
  assert.ok(typeof saved["vibesquad:feat:"].ts === "number" && saved["vibesquad:feat:"].ts <= Date.now());
});

test("w21-restart-lows (2): deferred lead turning unprobedOnly keeps its held time instead of resetting holdoff", () => {
  const leads = [makeLead(1), makeLead(2)];
  const heldBusy = {
    byLead: Object.fromEntries(leads.map((l) => [l.leadId, [{ agentId: `w-${l.leadId}`, work: [{ pid: 200, cmd: "npm test" }] }]])),
    unresolved: [],
    gone: [],
  };
  const verdictsBusy = Object.fromEntries(leads.map((l) => [l.leadId, { ok: false, ids: [`w-${l.leadId}`], unprobedOnly: false }]));
  const req = makeReq();

  // Tick 1 (T0): cap=1 -> rn-l1 asked, rn-l2 deferred at T0.
  const a1 = stepRequest(req, { now: T0, leads, held: heldBusy, verdicts: verdictsBusy, autoDrainCap: 1, autoDrainStaggerMs: 60_000 });
  assert.equal(a1.filter((a) => a.kind === "ask").length, 1);
  assert.equal(req.asked["rn-l2"].askDeferred, iso(T0));

  // Tick 2 (T0 + 40s): rn-l2 turns unprobedOnly -> enters holdoff keeping T0 (NOT resetting to T0 + 40s).
  const verdictsUnprobed2 = {
    "rn-l1": { ok: false, ids: ["w-rn-l1"], unprobedOnly: false },
    "rn-l2": { ok: false, ids: ["w-rn-l2"], unprobedOnly: true },
  };
  stepRequest(req, { now: T0 + 40_000, leads, held: heldBusy, verdicts: verdictsUnprobed2, autoDrainCap: 1, autoDrainStaggerMs: 60_000 });
  assert.equal(req.asked["rn-l2"].holdoff, iso(T0), "holdoff must keep the time already held (T0), not reset to T0+40s");

  // Tick 3 (T0 + 60s): grace has elapsed since T0, wave is open -> rn-l2 is asked instead of waiting another 40s.
  const a3 = stepRequest(req, { now: T0 + 60_000, leads, held: heldBusy, verdicts: verdictsUnprobed2, autoDrainCap: 1, autoDrainStaggerMs: 60_000 });
  assert.deepEqual(a3.filter((a) => a.kind === "ask").map((a) => a.leadId), ["rn-l2"]);
  assert.equal(req.drained["rn-l2"], undefined, "keeping holdoff time must not skip draining or auto-drain the lead");
});

test("w21-restart-lows (3): old-format brainstorm-restart lines use the last cause= while new-format and free-text reason stay safe", () => {
  const nowMs = Date.UTC(2026, 11, 26, 12, 0, 0);
  // Old-format line with two cause= tokens: the LAST cause= must win.
  const oldTwoCauses = "brainstorm-restart (manual) cause=restart_drain cause=cli_restart: 0 tok -> spawning fresh Feat Buddy";
  assert.equal(lifecycleMetricOf({ t: nowMs - 1000, type: "metric", text: oldTwoCauses }), "buddyRestarts");
  const spike1 = checkBuddyRestartSpike([{ t: nowMs - 1000, type: "metric", text: oldTwoCauses }], { nowMs, minCount: 1 });
  assert.equal(spike1.causes.cli_restart, 1);
  assert.equal(spike1.causes.restart_drain, undefined);

  // Old-format line whose reason= token contains a closing paren (e.g. fix_(1)) must not lose cause=.
  const oldReasonParen = "brainstorm-restart (buddy-restart-verb: fix (1)) cause=cli_restart reason=buddy-restart-verb:_fix_(1): 0 tok -> spawning fresh Feat Buddy";
  const spike2 = checkBuddyRestartSpike([{ t: nowMs - 1000, type: "metric", text: oldReasonParen }], { nowMs, minCount: 1 });
  assert.equal(spike2.causes.cli_restart, 1);

  // New-format line keeps its behaviour and free text in reason cannot inject a cause.
  const newFormat = "brainstorm-restart cause=cli_restart reason=buddy-restart-verb:_cause=restart_drain (buddy-restart-verb: cause=restart_drain): 0 tok -> spawning fresh Feat Buddy";
  const spike3 = checkBuddyRestartSpike([{ t: nowMs - 1000, type: "metric", text: newFormat }], { nowMs, minCount: 1 });
  assert.equal(spike3.causes.cli_restart, 1);
  assert.equal(spike3.causes.restart_drain, undefined);
});

test("w21-restart-lows (4): dedupe allows ~1 minute of future clock skew and rejects entries beyond 1 minute", async () => {
  resetBrainstormRestartState();
  const vsHome = tmp();
  const { dir, profilesPath } = makeBuddyRoot(vsHome);
  const dedupeFile = path.join(vsHome, "buddy-restart-dedupe.json");
  const now = Date.now();
  writeFileSync(dedupeFile, JSON.stringify({
    "vibesquad:feat:": { newAgentId: "bs-skew-ok", ts: now + 30_000 },
    "vibesquad:too-far:": { newAgentId: "bs-skew-far", ts: now + 90_000 },
  }), "utf8");

  const agents = new Map([
    ["bs-skew-old", { id: "bs-skew-old", title: "Feat Buddy", provider: "claude", model: "sonnet", cwd: dir, status: "idle", labels: { team: "vibesquad", lane: "feat", role: "brainstorm" } }],
  ]);
  const client = makeFakeClient(agents);
  const r = await performBrainstormRestart({
    agentId: "bs-skew-old",
    teamId: "vibesquad",
    laneId: "feat",
    reason: "auto-token-limit",
    usedTokens: 160_000,
    oldAgent: agents.get("bs-skew-old"),
    agentClient: client,
    profilesPath,
    backstopDelayMs: 60_000,
    baseHome: vsHome,
  }, dir);
  assert.equal(r.ok, true);
  assert.equal(r.skipped, true, "entry 30s in the future must still enforce cooldown");
  assert.equal(r.reason, "cooldown-active");
  assert.equal(client.creates.length, 0);

  // Entry 90s in the future (> 1 min skew) must NOT enforce cooldown.
  writeFileSync(dedupeFile, JSON.stringify({
    "vibesquad:feat:": { newAgentId: "bs-skew-far", ts: Date.now() + 90_000 },
  }), "utf8");
  const r2 = await performBrainstormRestart({
    agentId: "bs-skew-old",
    teamId: "vibesquad",
    laneId: "feat",
    reason: "auto-token-limit",
    usedTokens: 160_000,
    oldAgent: agents.get("bs-skew-old"),
    agentClient: client,
    profilesPath,
    backstopDelayMs: 60_000,
    baseHome: vsHome,
  }, dir);
  assert.equal(r2.ok, true);
  assert.equal(r2.skipped, undefined, "entry 90s in the future must be dropped");
  assert.equal(client.creates.length, 1);
});
