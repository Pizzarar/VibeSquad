// Tests for Hub993: compactable workers never told to wrap up; VS compacts in place on CONTINUE,
// neutral automatic soft-limit messages, read-only reviewers keep reviewing to one verdict,
// silent leads when VS handles compaction/continuation, neutral non-compactable path, and loop cap + fallback.
import "./setup/hermetic.mjs";
import "./helpers/clean-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const tmpDirs = [];
test.after(() => {
  for (const d of tmpDirs) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  }
});
const tmp = (prefix = "vs-nowr-") => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};

const VS_HOME = tmp("vs-nowr-home-");
const VS_ROOT = tmp("vs-nowr-root-");
process.env.VIBESQUAD_HOME = VS_HOME;
process.env.VIBESQUAD_ROOT = VS_ROOT;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
process.env.VIBESQUAD_PROFILES_PATH = path.join(VS_HOME, "profiles.json");
writeFileSync(process.env.VIBESQUAD_PROFILES_PATH, JSON.stringify({ schemaVersion: 2, roles: {} }));

// Real temp git repo + linked worktree for fallback fresh-worker continuation tests.
const REPO_PARENT = tmp("vs-nowr-repo-");
const MAIN_REPO = path.join(REPO_PARENT, "DemoRepo");
mkdirSync(MAIN_REPO, { recursive: true });
const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
git(["init", "-b", "master"], MAIN_REPO);
git(["config", "user.name", "Test Bot"], MAIN_REPO);
git(["config", "user.email", "test@example.com"], MAIN_REPO);
writeFileSync(path.join(MAIN_REPO, "app.js"), "export const x = 1;\n");
git(["add", "app.js"], MAIN_REPO);
git(["commit", "-m", "initial"], MAIN_REPO);

const WORKTREE_ROOT = path.join(VS_HOME, "worktrees", "DemoRepo");
mkdirSync(WORKTREE_ROOT, { recursive: true });
const LINKED_WT = path.join(WORKTREE_ROOT, "unit-nowr");
git(["worktree", "add", "-b", "unit-nowr", LINKED_WT, "master"], MAIN_REPO);

function writeTeams(extra = {}) {
  const doc = {
    ...extra,
    teams: [{
      id: "vibesquad",
      name: "VibeSquad",
      paths: ["DemoRepo", "unit-nowr"],
      lanes: [{ id: "bug-chaser", paths: ["DemoRepo", "unit-nowr"] }],
    }],
  };
  writeFileSync(path.join(VS_HOME, "teams.json"), JSON.stringify(doc));
  writeFileSync(path.join(VS_ROOT, "teams.json"), JSON.stringify(doc));
}
writeTeams();

const wcg = await import("../server/worker-context-guard.mjs");
const { createRunnerHookHost } = await import("../server/backend/runner-hooks.mjs");
const { startTokenWatcher } = await import("../server/token-watch.mjs");
const { compactPending, autoCompactPending, COMPACTED_AT, COMPACT_STAGE_LABEL, COMPACT_COUNT_LABEL, COMPACT_OUTCOME_LABEL } = await import("../server/compact-crossing.mjs");
const { reviewVerdict } = await import("../server/verdict.mjs");

const FORBIDDEN_WRAP_RE = /\b(wrap\s*up|start\s+no\s+new\s+work|stop\b|hand\s*off|handoff)\b/i;

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const setMarks = (obj) => writeFileSync(wcg.workerGuardMarksPath(VS_HOME), JSON.stringify(obj));

function makeLead(id = "rn-lead") {
  return {
    id,
    title: "★ Hub1",
    status: "idle",
    cwd: MAIN_REPO,
    createdAt: "2026-12-27T00:00:00Z",
    labels: { role: "lead", team: "vibesquad", lane: "bug-chaser", ord: "1" },
  };
}

function makeWorker(id, opts = {}) {
  return {
    id,
    title: opts.title ?? `W-${id}`,
    status: opts.status ?? "running",
    provider: opts.provider ?? "antigravity-cli",
    model: opts.model ?? "gemini-4-neon",
    cwd: opts.cwd ?? LINKED_WT,
    createdAt: "2026-12-27T00:00:00Z",
    labels: {
      role: "worker",
      team: "vibesquad",
      lane: "bug-chaser",
      "vs.parent": "rn-lead",
      ...(opts.labels ?? {}),
    },
    ...(opts.lastUsage ? { lastUsage: opts.lastUsage } : {}),
  };
}

function makeRunnerBackend({ agents = [], timelines = {}, compactMode = "ok", compactAfter = 40_000 } = {}) {
  const map = new Map(agents.map((a) => [a.id, structuredClone(a)]));
  const sent = [];
  const created = [];
  const archived = [];
  const labelUpdates = [];
  const listeners = new Set();
  const emit = (ev) => { for (const l of listeners) l(ev); };
  const tlMap = new Map(Object.entries(timelines).map(([k, v]) => [k, structuredClone(v)]));

  return {
    map,
    sent,
    created,
    archived,
    labelUpdates,
    tlMap,
    emit,
    subscribeEvents(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    async listAgents() { return [...map.values()].map((a) => structuredClone(a)); },
    async getAgent(id) {
      const a = map.get(id);
      if (!a) { const err = new Error(`not found: ${id}`); err.status = 404; throw err; }
      return structuredClone(a);
    },
    async fetchAgent(id) { return { agent: map.get(id) ? structuredClone(map.get(id)) : null }; },
    async fetchAgentTimeline(id) { return { entries: structuredClone(tlMap.get(id) ?? []) }; },
    async updateAgent(id, patch = {}) {
      const a = map.get(id);
      if (!a) return;
      if (patch.labels) {
        a.labels = { ...a.labels, ...patch.labels };
        labelUpdates.push({ id, labels: { ...patch.labels } });
      }
      if (patch.name) a.title = patch.name;
    },
    async updateLabelsIf(id, { labels }) {
      const a = map.get(id);
      if (!a) return { applied: false };
      a.labels = { ...a.labels, ...labels };
      labelUpdates.push({ id, labels: { ...labels } });
      return { applied: true };
    },
    async archiveAgent(id) {
      archived.push(id);
      const a = map.get(id);
      if (a) a.archivedAt = new Date().toISOString();
    },
    async cancelAgent() {},
    async deleteHeartbeat() {},
    async createAgent({ config, prompt, labels }) {
      const id = `rn-succ-${created.length + 1}`;
      const a = { id, title: config?.title ?? id, status: "running", provider: config?.provider, model: config?.model, cwd: config?.cwd, labels: { ...labels } };
      created.push({ id, config, prompt, labels });
      map.set(id, a);
      return structuredClone(a);
    },
    async sendAgentPrompt(id, text, opts = {}) {
      sent.push({ id, text, opts });
      if (/^\/compact\b/i.test(String(text ?? "").trim())) {
        const a = map.get(id);
        setTimeout(() => {
          if (compactMode === "ok") {
            if (a) a.lastUsage = { contextWindowUsedTokens: compactAfter, inputTokens: compactAfter };
            emit({ kind: "timeline", type: "compacted", agentId: id, before: 155_000, after: compactAfter, trigger: "manual" });
            emit({ kind: "turn_ended", agentId: id, outcome: { kind: "completed" } });
          } else if (compactMode === "still-over") {
            if (a) a.lastUsage = { contextWindowUsedTokens: 160_000, inputTokens: 160_000 };
            emit({ kind: "timeline", type: "compacted", agentId: id, before: 155_000, after: 160_000, trigger: "manual" });
            emit({ kind: "turn_ended", agentId: id, outcome: { kind: "completed" } });
          } else if (compactMode === "fail") {
            emit({ kind: "turn_ended", agentId: id, outcome: { kind: "failed" } });
          }
        }, 10);
        return { queued: false, delivered: true };
      }
      return opts.steerOnly ? { queued: false, delivered: true, steer: true } : { queued: false, delivered: true };
    },
    usage(id, tokens, patch = {}) {
      const a = map.get(id);
      Object.assign(a, patch);
      a.lastUsage = { contextWindowUsedTokens: tokens, inputTokens: tokens };
      emit({ kind: "agent", agent: structuredClone(a) });
    },
  };
}

const tlEntries = (origPrompt, lastReply) => [
  { seqStart: 1, seqEnd: 1, item: { type: "user_message", text: origPrompt } },
  { seqStart: 2, seqEnd: 2, item: { type: "assistant_message", text: lastReply } },
];

test("Rule 1 & 2: compactable workers (Gemini/Claude) get short neutral automatic soft message, never wrap up / stop / hand off, and no lead ping", async () => {
  setMarks({});
  const lead = makeLead();
  const gem = makeWorker("rn-gem", { provider: "antigravity-cli", model: "gemini-4-neon" });
  const claude = makeWorker("rn-cld", { provider: "claude", model: "claude-sonnet-5-5" });
  const backend = makeRunnerBackend({ agents: [lead, gem, claude] });
  const tw = startTokenWatcher({ runner: backend, rootDir: VS_ROOT, baseHome: VS_HOME });
  try {
    backend.usage("rn-gem", 155_000);
    backend.usage("rn-cld", 155_000);
    await tick(40);
  } finally {
    tw.stop();
  }
  for (const id of ["rn-gem", "rn-cld"]) {
    const msgs = backend.sent.filter((s) => s.id === id);
    assert.equal(msgs.length, 1, `${id} gets one soft message`);
    assert.match(msgs[0].text, /\[Automatic/i, `${id} marked automatic`);
    assert.match(msgs[0].text, /CONTINUE: <next step>/, `${id} asks to end with CONTINUE:`);
    assert.match(msgs[0].text, /compact/i, `${id} explains VS compacts and carries on`);
    assert.doesNotMatch(msgs[0].text, FORBIDDEN_WRAP_RE, `${id} must not say wrap up / stop / start no new work / hand off`);
    assert.equal(msgs[0].opts?.steerOnly, true, `${id} sent steer-only`);
  }
  assert.equal(backend.sent.filter((s) => s.id === "rn-lead").length, 0, "lead gets NO ping for compactable workers");
});

test("Rule 1: actively compacting worker (autoCompactPending / compactPending) gets NO nudge and NO lead ping", async () => {
  setMarks({});
  const lead = makeLead();
  const wAuto = makeWorker("rn-autocompact", { provider: "claude", model: "claude-sonnet-5-5" });
  const wManual = makeWorker("rn-manualcompact", { provider: "antigravity-cli", model: "gemini-4-neon" });
  const backend = makeRunnerBackend({ agents: [lead, wAuto, wManual] });
  autoCompactPending.set("rn-autocompact", Date.now());
  compactPending.add("rn-manualcompact");
  const tw = startTokenWatcher({ runner: backend, rootDir: VS_ROOT, baseHome: VS_HOME });
  try {
    backend.usage("rn-autocompact", 155_000);
    backend.usage("rn-manualcompact", 260_000);
    await tick(40);
  } finally {
    tw.stop();
    autoCompactPending.delete("rn-autocompact");
    compactPending.delete("rn-manualcompact");
  }
  assert.equal(backend.sent.length, 0, "zero nudges and zero lead pings while compacting");
});

test("Rule 1: compactable worker ending turn past soft with CONTINUE is compacted in place (same id, no archive, no spawn, brief kept, no lead ping)", async () => {
  setMarks({ "rn-cc-1": { soft: new Date().toISOString() } });
  const lead = makeLead();
  const orig = "Implement widget X in app.js with tests and keep strict invariants.";
  const last = "Committed step 1 in unit-nowr.\nCONTINUE: add widget X unit tests and run typecheck";
  const w = makeWorker("rn-cc-1", {
    status: "idle",
    provider: "antigravity-cli",
    model: "gemini-4-neon",
    lastUsage: { contextWindowUsedTokens: 158_000, inputTokens: 158_000 },
  });
  const backend = makeRunnerBackend({
    agents: [lead, w],
    timelines: { "rn-cc-1": tlEntries(orig, last) },
    compactMode: "ok",
    compactAfter: 42_000,
  });
  const host = await createRunnerHookHost(backend, { startWatcher: false });
  await host.emit("agent.turn_ended", {
    agent: w,
    turnId: "t1",
    outcome: { kind: "completed" },
  });

  assert.equal(backend.archived.length, 0, "must NOT archive compactable worker");
  assert.equal(backend.created.length, 0, "must NOT spawn a replacement worker");
  const wSends = backend.sent.filter((s) => s.id === "rn-cc-1");
  assert.equal(wSends.length, 2, "sends /compact then automatic continuation in same chat");
  assert.match(wSends[0].text, /^\/compact\b/);
  assert.match(wSends[1].text, /\[Automatic continuation after compaction\]/i);
  assert.match(wSends[1].text, /add widget X unit tests and run typecheck/);
  assert.match(wSends[1].text, /Implement widget X in app\.js/, "brief is preserved in continuation");
  assert.equal(backend.sent.filter((s) => s.id === "rn-lead").length, 0, "lead gets NO ping on successful compact-and-continue");
  const after = backend.map.get("rn-cc-1");
  assert.equal(after.labels[COMPACT_COUNT_LABEL], "1");
  assert.equal(after.labels[COMPACT_OUTCOME_LABEL], "ok");
  assert.ok(after.labels[COMPACTED_AT]);
});

test("Rule 3: read-only reviewer on compactable provider gets neutral review continue message, compacts in place, never counts unfinished CONTINUE as PASS", async () => {
  setMarks({});
  const lead = makeLead();
  const rev = makeWorker("rn-rev-c", {
    title: "Review - Gemini",
    provider: "antigravity-cli",
    model: "gemini-4-neon",
    labels: { profile: "Review - Gemini" },
  });
  const backend = makeRunnerBackend({
    agents: [lead, rev],
    timelines: {
      "rn-rev-c": tlEntries(
        "Review branch unit-nowr thoroughly and emit one verdict.",
        "Checked files A-C; no issues so far.\nVERDICT: PASS 0/0/0 abcdef12\nCONTINUE: check files D-F",
      ),
    },
    compactMode: "ok",
    compactAfter: 38_000,
  });
  // Unfinished review ending with CONTINUE: must never count as PASS.
  assert.equal(reviewVerdict("Checked A-C.\nVERDICT: PASS 0/0/0 abcdef12\nCONTINUE: check D-F"), null);

  const tw = startTokenWatcher({ runner: backend, rootDir: VS_ROOT, baseHome: VS_HOME });
  try {
    backend.usage("rn-rev-c", 156_000);
    await tick(40);
  } finally {
    tw.stop();
  }
  const softMsgs = backend.sent.filter((s) => s.id === "rn-rev-c");
  assert.equal(softMsgs.length, 1);
  assert.match(softMsgs[0].text, /NO commits/i);
  assert.match(softMsgs[0].text, /CONTINUE: <next step>/);
  assert.match(softMsgs[0].text, /one verdict/i);
  assert.doesNotMatch(softMsgs[0].text, FORBIDDEN_WRAP_RE);
  assert.equal(backend.sent.filter((s) => s.id === "rn-lead").length, 0, "lead gets NO ping for compactable reviewer");

  // Turn ends with CONTINUE -> compacts in place, does NOT archive, does NOT ping lead.
  backend.sent.length = 0;
  backend.map.get("rn-rev-c").status = "idle";
  backend.map.get("rn-rev-c").lastUsage = { contextWindowUsedTokens: 156_000, inputTokens: 156_000 };
  const host = await createRunnerHookHost(backend, { startWatcher: false });
  await host.emit("agent.turn_ended", {
    agent: backend.map.get("rn-rev-c"),
    turnId: "t1",
    outcome: { kind: "completed" },
  });
  assert.equal(backend.archived.length, 0, "reviewer must stay in same chat");
  assert.equal(backend.created.length, 0, "reviewer must not respawn");
  const contMsgs = backend.sent.filter((s) => s.id === "rn-rev-c");
  assert.equal(contMsgs.length, 2);
  assert.match(contMsgs[0].text, /^\/compact\b/);
  assert.match(contMsgs[1].text, /NO commits/i);
  assert.match(contMsgs[1].text, /check files D-F/);
  assert.match(contMsgs[1].text, /one verdict/i);
  assert.equal(backend.sent.filter((s) => s.id === "rn-lead").length, 0, "lead not pinged");
});

test("Rule 4 & 5: non-compactable providers (codex/grok/opencode) keep fresh-worker path worded neutrally; lead silent when auto-continue runs, pinged when nobody continues", async () => {
  setMarks({});
  const lead = makeLead();
  const codex = makeWorker("rn-cdx", { provider: "codex", model: "gpt-6.2-sol" });
  const grok = makeWorker("rn-grk", { provider: "grok", model: "grok-4" });
  const oc = makeWorker("rn-oc", { provider: "opencode", model: "glm-5" });
  const dig = makeWorker("rn-dig-nc", { provider: "codex", model: "gpt-6.2-sol", labels: { role: "digest", digestFor: "rn-other" } });
  const backend = makeRunnerBackend({ agents: [lead, codex, grok, oc, dig] });
  const tw = startTokenWatcher({ runner: backend, rootDir: VS_ROOT, baseHome: VS_HOME });
  try {
    for (const id of ["rn-cdx", "rn-grk", "rn-oc", "rn-dig-nc"]) backend.usage(id, 155_000);
    await tick(40);
  } finally {
    tw.stop();
  }
  for (const id of ["rn-cdx", "rn-grk", "rn-oc"]) {
    const msgs = backend.sent.filter((s) => s.id === id);
    assert.equal(msgs.length, 1);
    assert.match(msgs[0].text, /\[Automatic/i);
    assert.match(msgs[0].text, /CONTINUE: <next step>/);
    assert.match(msgs[0].text, /fresh worker/i);
    assert.doesNotMatch(msgs[0].text, FORBIDDEN_WRAP_RE, `${id} must be worded neutrally`);
  }
  const digMsgs = backend.sent.filter((s) => s.id === "rn-dig-nc");
  assert.equal(digMsgs.length, 1);
  assert.doesNotMatch(digMsgs[0].text, FORBIDDEN_WRAP_RE);
  // Only rn-dig-nc (cannot auto-continue) pings the lead; codex/grok/opencode auto-continue themselves.
  const leadMsgs = backend.sent.filter((s) => s.id === "rn-lead");
  assert.equal(leadMsgs.length, 1, `expected only digest ping, got: ${leadMsgs.map((m) => m.text).join(" | ")}`);
  assert.match(leadMsgs[0].text, /rn-dig-nc/);
});

test("Rule 4: hard limit passed while still running with no compaction pings the lead once", async () => {
  setMarks({});
  const lead = makeLead();
  const gem = makeWorker("rn-hard-gem", { provider: "antigravity-cli", model: "gemini-4-neon" });
  const backend = makeRunnerBackend({
    agents: [lead, gem],
    timelines: { "rn-hard-gem": [{ seqStart: 1, item: { type: "assistant_message", text: "still editing" } }] },
  });
  const tw = startTokenWatcher({ runner: backend, rootDir: VS_ROOT, baseHome: VS_HOME });
  try {
    backend.usage("rn-hard-gem", 155_000);
    await tick(30);
    assert.equal(backend.sent.filter((s) => s.id === "rn-lead").length, 0, "no ping at soft");
    backend.usage("rn-hard-gem", 260_000);
    await tick(30);
  } finally {
    tw.stop();
  }
  const leadMsgs = backend.sent.filter((s) => s.id === "rn-lead");
  assert.equal(leadMsgs.length, 1, "one lead ping when hard limit passed with no progress");
  assert.match(leadMsgs[0].text, /260k/);
});

test("Rule 6: compaction cap bounds compactions per worker and failed compaction falls back to fresh-worker path (or lead ping for reviewers)", async () => {
  // 6a: failed compaction on implementer falls back to fresh-worker auto-resume.
  setMarks({ "rn-fail-impl": { soft: new Date().toISOString() } });
  const lead = makeLead();
  const impl = makeWorker("rn-fail-impl", {
    status: "idle",
    provider: "antigravity-cli",
    model: "gemini-4-neon",
    lastUsage: { contextWindowUsedTokens: 158_000, inputTokens: 158_000 },
  });
  const bFail = makeRunnerBackend({
    agents: [lead, impl],
    timelines: { "rn-fail-impl": tlEntries("Build feature Y", "Done part 1.\nCONTINUE: finish part 2") },
    compactMode: "fail",
  });
  const hFail = await createRunnerHookHost(bFail, { startWatcher: false });
  await hFail.emit("agent.turn_ended", { agent: impl, turnId: "t1", outcome: { kind: "completed" } });
  assert.equal(bFail.archived.length, 1, "falls back to archiving on failed compaction");
  assert.equal(bFail.created.length, 1, "falls back to spawning fresh worker on failed compaction");

  // 6b: life cap reached on reviewer stops compacting and pings the lead (never records PASS).
  setMarks({ "rn-cap-rev": { soft: new Date().toISOString() } });
  const rev = makeWorker("rn-cap-rev", {
    title: "Review - Gemini",
    status: "idle",
    provider: "antigravity-cli",
    model: "gemini-4-neon",
    labels: {
      profile: "Review - Gemini",
      [COMPACT_COUNT_LABEL]: String(wcg.WORKER_COMPACT_MAX),
    },
    lastUsage: { contextWindowUsedTokens: 158_000, inputTokens: 158_000 },
  });
  const bCap = makeRunnerBackend({
    agents: [lead, rev],
    timelines: { "rn-cap-rev": tlEntries("Review Z", "Checked half.\nCONTINUE: check other half") },
    compactMode: "ok",
  });
  const hCap = await createRunnerHookHost(bCap, { startWatcher: false });
  await hCap.emit("agent.turn_ended", { agent: rev, turnId: "t1", outcome: { kind: "completed" } });
  assert.equal(bCap.sent.filter((s) => s.id === "rn-cap-rev" && /^\/compact\b/.test(s.text)).length, 0, "must not compact past cap");
  assert.equal(bCap.created.length, 0, "reviewer never respawns");
  const leadPings = bCap.sent.filter((s) => s.id === "rn-lead");
  assert.equal(leadPings.length, 1, "lead pinged when reviewer hits compaction cap");
  assert.match(leadPings[0].text, /life-cap|compact/i);
  assert.equal(bCap.map.get("rn-cap-rev").labels[COMPACT_STAGE_LABEL], "150000");
});
