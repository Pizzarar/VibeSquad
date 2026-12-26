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
  classifyBuddyRestartCause,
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

// ---- idea-1846: cap auto-drain at N leads per wave and stagger the rest -----------------------------------------------

test("idea-1846: auto-drain caps per wave and staggers the rest across waves without prompting them", () => {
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

  // Wave 1: capped at 10, 15 staggered, stays draining (does NOT jump to ready/firing on holders-drained).
  let actions = stepRequest(req, { now: T0, leads, held: emptyHeld, verdicts, autoDrainCap: 10, autoDrainStaggerMs: 15_000 });
  assert.equal(req.state, "draining", "must stay draining while staggered auto-drains remain");
  assert.equal(actions.filter((a) => a.kind === "ask").length, 0, "staggered leads must never be prompted");
  assert.equal(Object.keys(req.drained).length, 10);
  assert.equal(Object.values(req.asked).filter((a) => a.staggered).length, 15);
  assert.match(formatRequestStatus(req, T0), /staggered/i);

  // Inside stagger window: no extra leads auto-drained.
  actions = stepRequest(req, { now: T0 + 5_000, leads, held: emptyHeld, verdicts, autoDrainCap: 10, autoDrainStaggerMs: 15_000 });
  assert.equal(req.state, "draining");
  assert.equal(Object.keys(req.drained).length, 10);

  // Wave 2: next 10 auto-drained, 5 remain staggered.
  actions = stepRequest(req, { now: T0 + 15_000, leads, held: emptyHeld, verdicts, autoDrainCap: 10, autoDrainStaggerMs: 15_000 });
  assert.equal(req.state, "draining");
  assert.equal(Object.keys(req.drained).length, 20);
  assert.equal(Object.values(req.asked).filter((a) => a.staggered).length, 5);

  // Wave 3: final 5 auto-drained -> fires.
  actions = stepRequest(req, { now: T0 + 30_000, leads, held: emptyHeld, verdicts, autoDrainCap: 10, autoDrainStaggerMs: 15_000 });
  assert.equal(Object.keys(req.drained).length, 25);
  assert.equal(Object.values(req.asked).filter((a) => a.staggered).length, 0);
  assert.equal(req.state, "firing");
  assert.ok(actions.some((a) => a.kind === "fire"));
});

test("idea-1846: staggered lead that gains real work is immediately asked instead of waiting silently", () => {
  const leads = [makeLead(1), makeLead(2), makeLead(3)];
  const verdicts = Object.fromEntries(leads.map((l) => [l.leadId, { ok: true }]));
  const req = makeReq();
  stepRequest(req, { now: T0, leads, held: { byLead: {}, unresolved: [], gone: [] }, verdicts, autoDrainCap: 1, autoDrainStaggerMs: 60_000 });
  assert.equal(Object.keys(req.drained).length, 1);
  assert.ok(req.asked["rn-l2"].staggered);

  const actions = stepRequest(req, {
    now: T0 + 1_000,
    leads,
    held: { byLead: { "rn-l2": [{ agentId: "rn-w2", work: [{ pid: 99, cmd: "npm test" }] }] }, unresolved: [], gone: [] },
    verdicts: { "rn-l1": { ok: true }, "rn-l2": { ok: false, ids: ["rn-w2"], unprobedOnly: false }, "rn-l3": { ok: true } },
    autoDrainCap: 1,
    autoDrainStaggerMs: 60_000,
  });
  assert.deepEqual(actions.filter((a) => a.kind === "ask").map((a) => a.leadId), ["rn-l2"]);
  assert.equal(req.asked["rn-l2"].staggered, undefined);
  assert.equal(req.asked["rn-l2"].quiet, undefined);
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
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: "brainstorm-restart (drain): 0 tok" }), null);
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: "brainstorm-restart (manual) cause=manual role=lead: 0 tok" }), null);
  assert.equal(lifecycleMetricOf({ t: T0, type: "metric", text: "brainstorm-restart (manual) cause=restart_drain: 0 tok" }), null);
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
  assert.equal(classifyBuddyRestartCause("manual"), "manual");
  assert.equal(classifyBuddyRestartCause("restart-request-drain"), "restart_drain");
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
