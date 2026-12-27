// idea-2067 (vibesquad-solid/keeps-going): auto-resume workers that wrap up on VibeSquad's 150k context guard
// and end their final message with `CONTINUE: <next step>`.
// Temp homes, temp git repos, and fake runner only: never touches ~/.vibesquad, live runner, or port 4180.
import "./setup/hermetic.mjs";
import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDirs = [];
test.after(() => {
  for (const d of tmpDirs) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  }
});
const tmp = (prefix = "vs-2067-") => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};

const VS_HOME = tmp("vs-2067-home-");
const VS_ROOT = tmp("vs-2067-root-");
const CAPS_PATH = path.join(VS_HOME, "capped-providers.json");
process.env.VIBESQUAD_HOME = VS_HOME;
process.env.VIBESQUAD_ROOT = VS_ROOT;
process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = CAPS_PATH;
process.env.VIBESQUAD_PROFILES_PATH = path.join(VS_HOME, "profiles.json");
writeFileSync(process.env.VIBESQUAD_PROFILES_PATH, JSON.stringify({ schemaVersion: 2, roles: {} }));

// Real temp git repo + linked worktree in temp sanctuary.
const REPO_PARENT = tmp("vs-2067-repo-");
const MAIN_REPO = path.join(REPO_PARENT, "DemoRepo");
mkdirSync(MAIN_REPO, { recursive: true });
const git = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
git(["init", "-b", "master"], MAIN_REPO);
git(["config", "user.name", "Test Bot"], MAIN_REPO);
git(["config", "user.email", "test@example.com"], MAIN_REPO);
writeFileSync(path.join(MAIN_REPO, "app.js"), "export const x = 1;\n");
git(["add", "app.js"], MAIN_REPO);
git(["commit", "-m", "initial commit"], MAIN_REPO);

const WORKTREE_ROOT = path.join(VS_HOME, "worktrees", "DemoRepo");
mkdirSync(WORKTREE_ROOT, { recursive: true });
const LINKED_WT = path.join(WORKTREE_ROOT, "unit-2067-demo");
git(["worktree", "add", "-b", "unit-2067-demo", LINKED_WT, "master"], MAIN_REPO);
writeFileSync(path.join(LINKED_WT, "app.js"), "export const x = 2;\n");
git(["add", "app.js"], LINKED_WT);
git(["commit", "-m", "wip: step 1 done"], LINKED_WT);
writeFileSync(path.join(LINKED_WT, "app.js"), "export const x = 3;\n// uncommitted step 2\n");

function writeTeams(extra = {}, teamExtra = {}) {
  const doc = {
    ...extra,
    teams: [
      {
        id: "vibesquad",
        name: "VibeSquad",
        paths: ["DemoRepo", "unit-2067-demo"],
        lanes: [{ id: "bug-chaser", paths: ["DemoRepo", "unit-2067-demo"] }],
        ...teamExtra,
      },
    ],
  };
  writeFileSync(path.join(VS_HOME, "teams.json"), JSON.stringify(doc));
  writeFileSync(path.join(VS_ROOT, "teams.json"), JSON.stringify(doc));
}
writeTeams();

const {
  WORKER_WRAP_NUDGE,
  parseContinueSignal,
  hasWorkerContextMark,
  isWorkerAutoResumeEnabled,
  workerGuardMarksPath,
  createWorkerContextGuard,
} = await import("../server/worker-context-guard.mjs");
const { createRunnerHookHost } = await import("../server/backend/runner-hooks.mjs");
const {
  RESPAWN_OF_LABEL,
  RESPAWNED_AS_LABEL,
  RESUME_MODE_LABEL,
  RESUME_DEPTH_LABEL,
  CONTEXT_RESUME_MAX_DEPTH,
  CONTEXT_RESUME_PENDING_FILE,
  CONTEXT_RESUME_PENDING_MAX_AGE_MS,
  MIDRUN_BRIEF_MAX_CHARS,
  formatMidRunResumeBrief,
  unwrapOriginalPrompt,
} = await import("../server/hooks/agent-duties.ts");
const {
  ROUTE_OVERRIDE_LABEL,
  ROUTE_OVERRIDE_ENV,
  PROVIDER_PIN_LABEL,
  PROVIDER_PIN_ENV,
} = await import("../server/route-override.mjs");
const { addWatch, listWatches } = await import("../server/watch-sets.mjs");

function setGuardMarks(marksObj) {
  writeFileSync(workerGuardMarksPath(VS_HOME), JSON.stringify(marksObj));
}

const ORIG_PROMPT = "Implement feature X in app.js, add unit tests, and run typecheck.";
const HANDOFF_NOTE = "Done: updated app.js and committed wip.\nLeft: write unit tests.\nBranch: unit-2067-demo\nCONTINUE: write unit tests and run typecheck";

function makeFakeBackend({
  agents = [],
  timelines = {},
  failCreate = false,
  failArchive = false,
  onArchive = null,
  onList = null,
} = {}) {
  const map = new Map();
  const created = [];
  const sent = [];
  const archived = [];
  const eventsOrder = [];
  const listeners = new Set();
  let seq = 1;
  let hookHost = null;

  for (const a of agents) {
    map.set(a.id, { ...a, labels: { ...(a.labels ?? {}) } });
  }
  const tlMap = new Map(Object.entries(timelines));

  const backend = {
    agents: map,
    created,
    sent,
    archived,
    eventsOrder,
    attachHookHost(host) {
      hookHost = host;
    },
    subscribeEvents(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit(ev) {
      for (const fn of listeners) fn(ev);
    },
    async getAgent(id) {
      const a = map.get(id);
      if (!a) throw new Error(`unknown agent ${id}`);
      return { ...a, labels: { ...(a.labels ?? {}) } };
    },
    async listAgents(opts) {
      if (typeof onList === "function") await onList(backend, opts);
      const inc = opts?.filter?.includeArchived === true;
      return [...map.values()]
        .filter((a) => inc || !a.archivedAt)
        .map((a) => ({ ...a, labels: { ...(a.labels ?? {}) } }));
    },
    async createAgent({ config = {}, prompt = "", labels = {}, env = {} } = {}) {
      if (hookHost) {
        const request = {
          config: { ...config },
          env: { ...env },
          prompt: prompt || undefined,
          ...(Object.keys(labels).length ? { labels: { ...labels } } : {}),
        };
        const out = await hookHost.before("agent.create", {
          request,
          reviewCaller: async () => ({ kind: "owner" }),
        });
        const next = out ?? request;
        config = next.config ?? config;
        env = next.env ?? env;
        labels = next.labels ?? labels;
      }
      if (failCreate) throw new Error("runner capacity exhausted");
      const id = `rn-succ-${seq++}`;
      const rec = {
        id,
        title: config.title ?? `agent-${id}`,
        provider: config.provider,
        model: config.model,
        modeId: config.modeId,
        thinkingOptionId: config.thinkingOptionId,
        featureValues: config.featureValues,
        cwd: config.cwd,
        status: "running",
        labels: { ...labels },
        env,
        prompt,
      };
      map.set(id, rec);
      created.push(rec);
      eventsOrder.push(`create:${id}`);
      return rec;
    },
    async updateAgent(id, { labels, name } = {}) {
      const a = map.get(id);
      if (!a) return;
      if (labels) a.labels = { ...a.labels, ...labels };
      if (name) a.title = name;
    },
    async archiveAgent(id) {
      if (failArchive) throw new Error("archive failed");
      const a = map.get(id);
      if (a) a.archivedAt = new Date().toISOString();
      archived.push(id);
      eventsOrder.push(`archive:${id}`);
      if (typeof onArchive === "function") await onArchive(backend, id);
    },
    async cancelAgent() {},
    async deleteHeartbeat() {},
    async sendAgentPrompt(id, text, opts = {}) {
      sent.push({ id, text, opts });
      return { delivered: true };
    },
    async fetchAgentTimeline(id) {
      const raw = tlMap.get(id) ?? [];
      return { entries: raw };
    },
  };
  return backend;
}

function mkTimeline(userPrompt, assistantText) {
  return [
    { seqStart: 1, item: { type: "user_message", text: userPrompt } },
    { seqStart: 2, item: { type: "tool_call", name: "Bash", detail: { kind: "execute" } } },
    { seqStart: 3, item: { type: "assistant_message", text: assistantText }, turnEnd: true },
  ];
}

function makeWorker(id, patch = {}) {
  const { labels: patchLabels, ...rest } = patch;
  return {
    id,
    title: `Worker-${id}`,
    provider: "claude",
    model: "claude-opus-5-5",
    modeId: "bypassPermissions",
    thinkingOptionId: "medium",
    status: "idle",
    cwd: LINKED_WT,
    labels: {
      team: "vibesquad",
      lane: "bug-chaser",
      role: "worker",
      profile: "Implement",
      stakes: "normal",
      unit: "unit-2067-demo",
      "vs.parent": "rn-lead",
      ...(patchLabels ?? {}),
    },
    ...rest,
  };
}

function makeLead(id = "rn-lead") {
  return {
    id,
    title: "Bug Lead",
    provider: "claude",
    model: "claude-opus-5-5",
    status: "idle",
    cwd: MAIN_REPO,
    labels: { team: "vibesquad", lane: "bug-chaser", role: "lead" },
  };
}

// ---- 1. Pure helpers: CONTINUE parser, unwrapOriginalPrompt, nudge wording, off-switch ----

test("2067-1: parseContinueSignal matches only exact line-start CONTINUE: on the last non-empty line", () => {
  assert.match(WORKER_WRAP_NUDGE, /CONTINUE: <next step>/);
  assert.equal(parseContinueSignal("Done step 1.\nCONTINUE: finish tests"), "finish tests");
  assert.equal(parseContinueSignal("Done step 1.\nCONTINUE: finish tests\n\n  \n"), "finish tests");
  assert.equal(parseContinueSignal("CONTINUE: mid-text\nActually all done."), null);
  assert.equal(parseContinueSignal("  CONTINUE: indented"), null);
  assert.equal(parseContinueSignal("- CONTINUE: bulleted"), null);
  assert.equal(parseContinueSignal("**CONTINUE:** bold"), null);
  assert.equal(parseContinueSignal("continue: lowercase"), null);
  assert.equal(parseContinueSignal("CONTINUE:   "), null);
  assert.equal(parseContinueSignal("PASS: all done"), null);
  assert.equal(parseContinueSignal(""), null);
});

test("2067-2: unwrapOriginalPrompt strips nested resume briefs cleanly across chained resumes", () => {
  const wrapped1 = `[CONTEXT-LIMIT RESUME from rn-w1 (claude)]\n...\n## Previous worker's last message\nhi\n\n## Original task prompt\n${ORIG_PROMPT}`;
  const wrapped2 = `[CONTEXT-LIMIT RESUME from rn-w2 (claude)]\n...\n## Original task prompt\n${wrapped1}`;
  assert.equal(unwrapOriginalPrompt(ORIG_PROMPT), ORIG_PROMPT);
  assert.equal(unwrapOriginalPrompt(wrapped1), ORIG_PROMPT);
  assert.equal(unwrapOriginalPrompt(wrapped2), ORIG_PROMPT);
});

test("2067-3: teams.json workerAutoResume defaults on; top-level and team-level overrides work", async () => {
  const w = makeWorker("rn-cfg");
  writeTeams();
  assert.equal(isWorkerAutoResumeEnabled(w, VS_ROOT), true);

  writeTeams({ workerAutoResume: false });
  assert.equal(isWorkerAutoResumeEnabled(w, VS_ROOT), false);

  // Team overrides top-level
  writeTeams({ workerAutoResume: false }, { workerAutoResume: true });
  assert.equal(isWorkerAutoResumeEnabled(w, VS_ROOT), true);

  writeTeams({ workerAutoResume: true }, { workerAutoResume: false });
  assert.equal(isWorkerAutoResumeEnabled(w, VS_ROOT), false);

  // Guard soft-limit ping reflects off-switch vs on-switch
  const sent = [];
  const lead = makeLead();
  const guard = createWorkerContextGuard({
    rootDir: VS_ROOT,
    baseHome: VS_HOME,
    sendMessage: async (id, text) => { sent.push({ id, text }); return { delivered: true }; },
    listAgents: async () => [lead, w],
    getAgent: async (id) => (id === lead.id ? lead : w),
    currentWorker: async () => ({ status: "running" }),
  });
  setGuardMarks({});
  await guard.evaluateWorker({ ...w, status: "running" }, { usedTokens: 155_000 });
  const leadPingOff = sent.find((s) => s.id === lead.id);
  assert.match(leadPingOff.text, /spawn a fresh worker from its final note/);

  writeTeams(); // back to default on
  const w2 = makeWorker("rn-cfg-on");
  sent.length = 0;
  await guard.evaluateWorker({ ...w2, status: "running" }, { usedTokens: 155_000 });
  const leadPingOn = sent.find((s) => s.id === lead.id);
  assert.equal(leadPingOn, undefined, "no lead ping when VS compacts or continues the worker itself");
  assert.equal(hasWorkerContextMark("rn-cfg-on", VS_HOME), true);
  assert.equal(hasWorkerContextMark("rn-never-marked", VS_HOME), false);
});

// ---- 2. Success, archive-before-spawn, same settings, chained no-nesting, watch retarget ----

test("2067-4: success — archives old worker before spawning successor with same config/labels, retargets watch, pings lead, chains without nesting", async () => {
  writeTeams();
  const w1 = makeWorker("rn-w1");
  const lead = makeLead();
  setGuardMarks({ "rn-w1": { soft: new Date().toISOString() } });
  const backend = makeFakeBackend({
    agents: [lead, w1],
    timelines: { "rn-w1": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
  });
  addWatch({ owner: lead.id, team: "vibesquad", lane: "bug-chaser", items: [{ kind: "agent", ref: "rn-w1" }] }, { home: VS_HOME });

  const host = await createRunnerHookHost(backend, { startWatcher: true });
  try {
    await host.emit("agent.turn_ended", { agent: w1, turnId: "t1", outcome: { kind: "completed" } });

    assert.equal(backend.created.length, 1, "exactly one successor spawned");
    const s1 = backend.created[0];
    // Old worker archived BEFORE successor created
    const archIdx = backend.eventsOrder.indexOf("archive:rn-w1");
    const createIdx = backend.eventsOrder.indexOf(`create:${s1.id}`);
    assert.ok(archIdx >= 0 && createIdx > archIdx, `old worker must archive before spawn (${backend.eventsOrder.join(" -> ")})`);

    // Same worktree, profile, provider, model, stakes, labels + respawn links
    assert.equal(s1.cwd, LINKED_WT);
    assert.equal(s1.provider, "claude");
    assert.equal(s1.model, "claude-opus-5-5");
    assert.equal(s1.modeId, "bypassPermissions");
    assert.equal(s1.thinkingOptionId, "medium");
    assert.equal(s1.labels.profile, "Implement");
    assert.equal(s1.labels.stakes, "normal");
    assert.equal(s1.labels.unit, "unit-2067-demo");
    assert.equal(s1.labels[RESPAWN_OF_LABEL], "rn-w1");
    assert.equal(s1.labels[RESUME_MODE_LABEL], "context");
    assert.equal(s1.labels[RESUME_DEPTH_LABEL], "1");
    assert.equal(backend.agents.get("rn-w1").labels[RESPAWNED_AS_LABEL], s1.id);

    // Brief contains original task, git state, and full final note
    assert.match(s1.prompt, /\[CONTEXT-LIMIT RESUME from rn-w1/);
    assert.match(s1.prompt, /wip: step 1 done/);
    assert.match(s1.prompt, /write unit tests and run typecheck/);
    assert.match(s1.prompt, /## Original task prompt\nImplement feature X in app\.js/);

    // Watch retargeted from rn-w1 to s1.id
    const watches = listWatches({ home: VS_HOME, owner: lead.id });
    assert.ok(watches.some((ws) => ws.items.some((it) => it.kind === "agent" && it.ref === s1.id)), "watch retargeted to successor");

    // Lead received one short line with successor id
    const leadPings = backend.sent.filter((m) => m.id === lead.id);
    assert.equal(leadPings.length, 1);
    assert.ok(leadPings[0].text.includes(s1.id), `lead ping includes successor id: ${leadPings[0].text}`);

    // Chained resume (s1 -> s2): original prompt must NOT nest inside itself
    s1.status = "idle";
    setGuardMarks({ "rn-w1": { soft: new Date().toISOString() }, [s1.id]: { hard: new Date().toISOString() } });
    backend.fetchAgentTimeline = async (id) => ({
      entries: id === s1.id ? mkTimeline(s1.prompt, "Done: wrote tests.\nCONTINUE: run typecheck") : [],
    });
    await host.emit("agent.turn_ended", { agent: s1, turnId: "t2", outcome: { kind: "completed" } });

    assert.equal(backend.created.length, 2, "chained successor spawned on hard mark");
    const s2 = backend.created[1];
    assert.equal(s2.labels[RESUME_DEPTH_LABEL], "2");
    assert.equal(s2.labels[RESPAWN_OF_LABEL], s1.id);
    const origSections = s2.prompt.split("## Original task prompt").length - 1;
    assert.equal(origSections, 1, "original prompt header appears exactly once (no nesting)");
    assert.ok(!s2.prompt.includes("[CONTEXT-LIMIT RESUME from rn-w1"), "old resume wrapper stripped from original prompt");
  } finally {
    host.dispose();
  }
});

// ---- 3. Negative signal cases: no CONTINUE, middle CONTINUE, no guard mark ----

test("2067-5: no CONTINUE line, CONTINUE in middle of text, and no guard mark never resume", async () => {
  writeTeams();
  const cases = [
    { id: "rn-nocont", mark: true, text: "All tests pass.\nPASS: done" },
    { id: "rn-midcont", mark: true, text: "CONTINUE: step 2\nNever mind, I finished it.\nPASS: done" },
    { id: "rn-nomark", mark: false, text: HANDOFF_NOTE },
  ];
  for (const c of cases) {
    const w = makeWorker(c.id);
    const lead = makeLead();
    setGuardMarks(c.mark ? { [c.id]: { soft: new Date().toISOString() } } : {});
    const backend = makeFakeBackend({
      agents: [lead, w],
      timelines: { [c.id]: mkTimeline(ORIG_PROMPT, c.text) },
    });
    const host = await createRunnerHookHost(backend, { startWatcher: false });
    try {
      await host.emit("agent.turn_ended", { agent: w, turnId: "t1", outcome: { kind: "completed" } });
      assert.equal(backend.created.length, 0, `${c.id} must not spawn successor`);
      assert.equal(backend.sent.filter((m) => m.id === lead.id).length, 0, `${c.id} must not send fallback lead ping`);
    } finally {
      host.dispose();
    }
  }
});

// ---- 4. Exactly once: replay, restart between spawn & archive, two racing events ----

test("2067-6: replayed event (same host and fresh host after restart) spawns at most once", async () => {
  writeTeams();
  const w = makeWorker("rn-replay");
  const lead = makeLead();
  setGuardMarks({ "rn-replay": { soft: new Date().toISOString() } });
  const backend = makeFakeBackend({
    agents: [lead, w],
    timelines: { "rn-replay": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
  });
  const host1 = await createRunnerHookHost(backend, { startWatcher: false });
  try {
    await host1.emit("agent.turn_ended", { agent: w, turnId: "t1", outcome: { kind: "completed" } });
    await host1.emit("agent.turn_ended", { agent: w, turnId: "t1", outcome: { kind: "completed" } });
    assert.equal(backend.created.length, 1);
  } finally {
    host1.dispose();
  }
  // Simulate server restart: new hook host, same runner state, replayed turn_ended
  const host2 = await createRunnerHookHost(backend, { startWatcher: false });
  try {
    await host2.emit("agent.turn_ended", { agent: backend.agents.get("rn-replay"), turnId: "t1", outcome: { kind: "completed" } });
    assert.equal(backend.created.length, 1, "replayed event after restart must not spawn a second successor");
  } finally {
    host2.dispose();
  }
});

test("2067-7: restart between spawn and archive finds existing successor and does not spawn a second one", async () => {
  writeTeams();
  const w = makeWorker("rn-halfway"); // NOT archived, NO respawnedAs label
  const existingSucc = makeWorker("rn-existing-succ", {
    status: "running",
    labels: { [RESPAWN_OF_LABEL]: "rn-halfway", [RESUME_MODE_LABEL]: "context", [RESUME_DEPTH_LABEL]: "1" },
  });
  const lead = makeLead();
  setGuardMarks({ "rn-halfway": { soft: new Date().toISOString() } });
  const backend = makeFakeBackend({
    agents: [lead, w, existingSucc],
    timelines: { "rn-halfway": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
  });
  const host = await createRunnerHookHost(backend, { startWatcher: false });
  try {
    await host.emit("agent.turn_ended", { agent: w, turnId: "t1", outcome: { kind: "completed" } });
    assert.equal(backend.created.length, 0, "must not spawn duplicate when successor already exists");
    assert.equal(backend.agents.get("rn-halfway").labels[RESPAWNED_AS_LABEL], "rn-existing-succ", "repairs respawnedAs link");
    assert.ok(backend.archived.includes("rn-halfway"), "finishes archiving superseded worker");
  } finally {
    host.dispose();
  }
});

test("2067-8: two racing turn_ended events spawn at most one successor", async () => {
  writeTeams();
  const w = makeWorker("rn-race");
  const lead = makeLead();
  setGuardMarks({ "rn-race": { soft: new Date().toISOString() } });
  const backend = makeFakeBackend({
    agents: [lead, w],
    timelines: { "rn-race": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
  });
  const host = await createRunnerHookHost(backend, { startWatcher: false });
  try {
    await Promise.all([
      host.emit("agent.turn_ended", { agent: w, turnId: "t1", outcome: { kind: "completed" } }),
      host.emit("agent.turn_ended", { agent: w, turnId: "t1", outcome: { kind: "completed" } }),
    ]);
    assert.equal(backend.created.length, 1, "racing events must spawn exactly one successor");
  } finally {
    host.dispose();
  }
});

// ---- 5. Lifetime cap of 3 successors ----

test("2067-9: lifetime cap of 3 successors — 4th wrap-up does not spawn and pings lead with reason", async () => {
  writeTeams();
  const w = makeWorker("rn-cap3", {
    labels: { [RESPAWN_OF_LABEL]: "rn-cap2", [RESUME_DEPTH_LABEL]: String(CONTEXT_RESUME_MAX_DEPTH) },
  });
  const lead = makeLead();
  setGuardMarks({ "rn-cap3": { soft: new Date().toISOString() } });
  const backend = makeFakeBackend({
    agents: [lead, w],
    timelines: { "rn-cap3": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
  });
  const host = await createRunnerHookHost(backend, { startWatcher: false });
  try {
    await host.emit("agent.turn_ended", { agent: w, turnId: "t4", outcome: { kind: "completed" } });
    assert.equal(backend.created.length, 0, "must not exceed cap of 3 successors");
    const pings = backend.sent.filter((m) => m.id === lead.id);
    assert.equal(pings.length, 1);
    assert.match(pings[0].text, /resume-cap\(3\/3\).*spawn a fresh worker from its final note/);
  } finally {
    host.dispose();
  }
});

// ---- 6. Every "never" case ----

test("2067-10: never resumes leads, Buddies, digest workers, reviewers, conference seats, cancelled, archived, main checkout, or busy worktree", async () => {
  writeTeams();
  const lead = makeLead();

  const cases = [
    { name: "lead", agent: makeWorker("rn-n-lead", { labels: { role: "lead" } }), expectLeadFallback: false },
    { name: "buddy", agent: makeWorker("rn-n-buddy", { labels: { role: "brainstorm" } }), expectLeadFallback: false },
    { name: "digest", agent: makeWorker("rn-n-digest", { labels: { role: "digest", digestFor: "rn-other" } }), expectLeadFallback: false },
    { name: "reviewer", agent: makeWorker("rn-n-rev", { title: "Review - Gemini", labels: { profile: "Review - Gemini" } }), expectLeadFallback: true, reasonRe: /reviewer/ },
    { name: "mock-seat", agent: makeWorker("rn-n-seat", { labels: { mockSeat: "1" } }), expectLeadFallback: false },
    { name: "conference-guest", agent: makeWorker("rn-n-guest", { labels: { role: "guest" } }), expectLeadFallback: false },
    { name: "conference-label", agent: makeWorker("rn-n-conf", { labels: { conferenceRoom: "room-1" } }), expectLeadFallback: false },
    { name: "cancelled", agent: makeWorker("rn-n-cancel"), outcome: { kind: "cancelled" }, expectLeadFallback: false },
    { name: "archived", agent: makeWorker("rn-n-arch", { archivedAt: new Date().toISOString() }), expectLeadFallback: false },
    { name: "main-checkout", agent: makeWorker("rn-n-main", { cwd: MAIN_REPO }), expectLeadFallback: true, reasonRe: /main-checkout/ },
    {
      name: "busy-worktree",
      agent: makeWorker("rn-n-busywt"),
      extraAgents: [makeWorker("rn-manual-repl", { status: "running", cwd: LINKED_WT })],
      expectLeadFallback: true,
      reasonRe: /worktree-busy\(rn-manual-repl\)/,
    },
  ];

  for (const c of cases) {
    setGuardMarks({ [c.agent.id]: { soft: new Date().toISOString() } });
    const backend = makeFakeBackend({
      agents: [lead, c.agent, ...(c.extraAgents ?? [])],
      timelines: { [c.agent.id]: mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
    });
    const host = await createRunnerHookHost(backend, { startWatcher: false });
    try {
      await host.emit("agent.turn_ended", {
        agent: c.agent,
        turnId: "t1",
        outcome: c.outcome ?? { kind: "completed" },
      });
      assert.equal(backend.created.length, 0, `case ${c.name}: must never spawn successor`);
      const pings = backend.sent.filter((m) => m.id === lead.id);
      if (c.expectLeadFallback) {
        assert.equal(pings.length, 1, `case ${c.name}: lead must receive fallback ping`);
        assert.match(pings[0].text, c.reasonRe, `case ${c.name}: ping includes reason`);
        assert.match(pings[0].text, /spawn a fresh worker from its final note/);
      } else {
        assert.equal(pings.length, 0, `case ${c.name}: no fallback lead ping`);
      }
    } finally {
      host.dispose();
    }
  }
});

// ---- 7. Off switch & spawn failure fallback ----

test("2067-11: teams.json workerAutoResume: false turns off auto-resume and falls back to lead ping", async () => {
  writeTeams({ workerAutoResume: false });
  const w = makeWorker("rn-off");
  const lead = makeLead();
  setGuardMarks({ "rn-off": { soft: new Date().toISOString() } });
  const backend = makeFakeBackend({
    agents: [lead, w],
    timelines: { "rn-off": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
  });
  const host = await createRunnerHookHost(backend, { startWatcher: false });
  try {
    await host.emit("agent.turn_ended", { agent: w, turnId: "t1", outcome: { kind: "completed" } });
    assert.equal(backend.created.length, 0);
    const pings = backend.sent.filter((m) => m.id === lead.id);
    assert.equal(pings.length, 1);
    assert.match(pings[0].text, /disabled.*spawn a fresh worker from its final note/);
  } finally {
    host.dispose();
    writeTeams();
  }
});

test("2067-12: spawn failure falls back to lead ping with reason", async () => {
  writeTeams();
  const w = makeWorker("rn-failspawn");
  const lead = makeLead();
  setGuardMarks({ "rn-failspawn": { soft: new Date().toISOString() } });
  const backend = makeFakeBackend({
    agents: [lead, w],
    timelines: { "rn-failspawn": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
    failCreate: true,
  });
  const host = await createRunnerHookHost(backend, { startWatcher: false });
  try {
    await host.emit("agent.turn_ended", { agent: w, turnId: "t1", outcome: { kind: "completed" } });
    assert.equal(backend.created.length, 0);
    const pings = backend.sent.filter((m) => m.id === lead.id);
    assert.equal(pings.length, 1);
    assert.match(pings[0].text, /spawn-failed\(runner capacity exhausted\).*spawn a fresh worker from its final note/);
  } finally {
    host.dispose();
  }
});

// ---- 8. Fix round items ----

test("2067-13: scheduler-owned worker (vs.scheduler-attempt) skips auto-continue and falls back to lead ping", async () => {
  writeTeams();
  const w = makeWorker("rn-sched", { labels: { "vs.scheduler-attempt": "att-1" } });
  const lead = makeLead();
  setGuardMarks({ "rn-sched": { soft: new Date().toISOString() } });
  const backend = makeFakeBackend({
    agents: [lead, w],
    timelines: { "rn-sched": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
  });
  const host = await createRunnerHookHost(backend, { startWatcher: false });
  try {
    await host.emit("agent.turn_ended", { agent: w, turnId: "t1", outcome: { kind: "completed" } });
    assert.equal(backend.created.length, 0, "scheduler-owned worker must not spawn a successor");
    const pings = backend.sent.filter((m) => m.id === lead.id);
    assert.equal(pings.length, 1);
    assert.match(pings[0].text, /scheduler-owned.*spawn a fresh worker from its final note/);
  } finally {
    host.dispose();
  }

  // Soft-limit guard ping also uses the non-auto-resume wording for scheduler-owned workers.
  setGuardMarks({});
  const sent = [];
  const guard = createWorkerContextGuard({
    rootDir: VS_ROOT,
    baseHome: VS_HOME,
    sendMessage: async (id, text) => { sent.push({ id, text }); return { delivered: true }; },
    listAgents: async () => [lead, w],
    getAgent: async (id) => (id === lead.id ? lead : w),
    currentWorker: async () => ({ status: "running" }),
  });
  await guard.evaluateWorker({ ...w, status: "running" }, { usedTokens: 155_000 });
  const softPing = sent.find((s) => s.id === lead.id);
  assert.match(softPing.text, /spawn a fresh worker from its final note/);
});

function readTeamLog() {
  try {
    return readFileSync(path.join(VS_HOME, "teams", "vibesquad", "log.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

test("2067-14: revived worker with respawnedAs but no guard mark still gets its [done] digest and close", async () => {
  writeTeams();
  const w = makeWorker("rn-revived", { cwd: MAIN_REPO, labels: { job: "unit-2067-demo", [RESPAWNED_AS_LABEL]: "rn-old-succ" } });
  const lead = makeLead();
  setGuardMarks({});
  const backend = makeFakeBackend({
    agents: [lead, w],
    timelines: { "rn-revived": mkTimeline(ORIG_PROMPT, "PASS: revived worker finished cleanly.") },
  });
  const host = await createRunnerHookHost(backend, { startWatcher: false });
  try {
    await host.emit("agent.turn_ended", { agent: w, turnId: "t-rev-1", outcome: { kind: "completed" } });
    assert.equal(backend.created.length, 0);
    const doneEntries = readTeamLog().filter((e) => e.type === "done" && e.agent === "rn-revived");
    assert.equal(doneEntries.length, 1, "revived worker must still receive its [done] digest");
    assert.match(doneEntries[0].text, /revived worker finished cleanly/);
    // Once scanLogs sees the [done] entry, a turn_ended closes (auto-archives) the revived worker.
    host.scanLogs();
    await host.emit("agent.turn_ended", { agent: w, turnId: "t-rev-2", outcome: { kind: "completed" } });
    assert.ok(backend.archived.includes("rn-revived"), "revived worker must still be closed by closeFinishedWorker");
  } finally {
    host.dispose();
  }
});

test("2067-15: archive failure clears vs.auto-archived and string 'false' disables workerAutoResume", async () => {
  const wCfg = makeWorker("rn-str-false");
  writeTeams({ workerAutoResume: "false" });
  assert.equal(isWorkerAutoResumeEnabled(wCfg, VS_ROOT), false, "top-level string 'false' disables auto-resume");
  writeTeams({ workerAutoResume: true }, { workerAutoResume: "false" });
  assert.equal(isWorkerAutoResumeEnabled(wCfg, VS_ROOT), false, "team-level string 'false' disables auto-resume");
  writeTeams({ workerAutoResume: "false" }, { workerAutoResume: "true" });
  assert.equal(isWorkerAutoResumeEnabled(wCfg, VS_ROOT), true, "team-level string 'true' overrides top-level 'false'");
  writeTeams();

  const w = makeWorker("rn-archfail", { labels: { job: "unit-2067-demo" } });
  const lead = makeLead();
  setGuardMarks({ "rn-archfail": { soft: new Date().toISOString() } });
  const backend = makeFakeBackend({
    agents: [lead, w],
    timelines: { "rn-archfail": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
    failArchive: true,
  });
  const host = await createRunnerHookHost(backend, { startWatcher: false });
  try {
    await host.emit("agent.turn_ended", { agent: w, turnId: "t-af-1", outcome: { kind: "completed" } });
    assert.equal(backend.created.length, 0);
    assert.notEqual(backend.agents.get("rn-archfail").labels["vs.auto-archived"], "1", "vs.auto-archived must be cleared after archive failure");
    const pings = backend.sent.filter((m) => m.id === lead.id);
    assert.equal(pings.length, 1);
    assert.match(pings[0].text, /archive-failed/);
    const doneEntries = readTeamLog().filter((e) => e.type === "done" && e.agent === "rn-archfail");
    assert.equal(doneEntries.length, 1, "unarchived worker after archive failure still gets [done] digest");
  } finally {
    host.dispose();
  }
});

test("2067-16: long handoff note + big diff stay under 32k backstop and preserve original prompt across two chained resumes", () => {
  const sentinel = "END_OF_ORIGINAL_PROMPT_SENTINEL_2067";
  const longPrompt = `${"Task requirement line.\n".repeat(450)}${sentinel}`;
  assert.ok(longPrompt.length > 10_000 && longPrompt.length < 12_000);
  const bigCommits = Array.from({ length: 200 }, (_, i) => `abc${String(i).padStart(4, "0")} commit message ${i}`).join("\n");
  const bigStatus = Array.from({ length: 300 }, (_, i) => ` M src/file-${i}.ts`).join("\n");
  const bigDiffStat = Array.from({ length: 300 }, (_, i) => ` src/file-${i}.ts | 42 ++++++++++++++++++++++--------------------`).join("\n");
  const bigDiff = `+${"x".repeat(15_000)}\n`;
  const longNote1 = `${"Handoff detail 1.\n".repeat(1000)}\nCONTINUE: step 2`;

  const brief1 = formatMidRunResumeBrief({
    mode: "context",
    deadId: "rn-chain-1",
    fromFam: "claude",
    toFam: "claude",
    why: "step 2",
    worktreeCwd: LINKED_WT,
    branch: "unit-2067-demo",
    commits: bigCommits,
    status: bigStatus,
    diffStat: bigDiffStat,
    diff: bigDiff,
    lastReport: longNote1,
    originalPrompt: longPrompt,
  });
  assert.ok(brief1.length <= MIDRUN_BRIEF_MAX_CHARS, `brief1 length ${brief1.length} <= ${MIDRUN_BRIEF_MAX_CHARS}`);
  assert.ok(!brief1.endsWith("...(resume brief truncated)"), "brief1 must not hit 32k backstop");
  assert.ok(brief1.includes(sentinel), "brief1 must preserve the end of the original task prompt");

  // Chained resume 2: unwrap brief1 and format another context resume with another long note and big diff.
  const unwrapped = unwrapOriginalPrompt(brief1);
  assert.equal(unwrapped, longPrompt, "unwrapOriginalPrompt recovers the full original prompt intact");
  const longNote2 = `${"Handoff detail 2.\n".repeat(1000)}\nCONTINUE: step 3`;
  const brief2 = formatMidRunResumeBrief({
    mode: "context",
    deadId: "rn-chain-2",
    fromFam: "claude",
    toFam: "claude",
    why: "step 3",
    worktreeCwd: LINKED_WT,
    branch: "unit-2067-demo",
    commits: bigCommits,
    status: bigStatus,
    diffStat: bigDiffStat,
    diff: bigDiff,
    lastReport: longNote2,
    originalPrompt: unwrapped,
  });
  assert.ok(brief2.length <= MIDRUN_BRIEF_MAX_CHARS, `brief2 length ${brief2.length} <= ${MIDRUN_BRIEF_MAX_CHARS}`);
  assert.ok(!brief2.endsWith("...(resume brief truncated)"), "brief2 must not hit 32k backstop");
  assert.ok(brief2.includes(sentinel), "brief2 must preserve the end of the original task prompt");
  assert.equal(brief2.split("## Original task prompt").length - 1, 1, "no nested original prompt headers");
});

test("2067-17: post-archive spawn failure includes final note in lead ping and writes [done] digest (even with no lead)", async () => {
  writeTeams();
  const w1 = makeWorker("rn-lost-1", { labels: { job: "unit-2067-demo" } });
  const lead = makeLead();
  setGuardMarks({ "rn-lost-1": { soft: new Date().toISOString() } });
  const backend1 = makeFakeBackend({
    agents: [lead, w1],
    timelines: { "rn-lost-1": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
    failCreate: true,
  });
  const host1 = await createRunnerHookHost(backend1, { startWatcher: false });
  try {
    await host1.emit("agent.turn_ended", { agent: w1, turnId: "t-lost-1", outcome: { kind: "completed" } });
    assert.equal(backend1.created.length, 0);
    assert.ok(backend1.archived.includes("rn-lost-1"), "worker was archived before spawn attempt");
    const pings = backend1.sent.filter((m) => m.id === lead.id);
    assert.equal(pings.length, 1);
    assert.match(pings[0].text, /spawn-failed\(runner capacity exhausted\)/);
    assert.match(pings[0].text, /Done: updated app\.js and committed wip\./, "lead ping must include final note");
    assert.match(pings[0].text, /CONTINUE: write unit tests and run typecheck/);
    const done1 = readTeamLog().filter((e) => e.type === "done" && e.agent === "rn-lost-1");
    assert.equal(done1.length, 1, "[done] digest must still be written after post-archive spawn failure");
    const pendingAfter = JSON.parse(readFileSync(path.join(VS_HOME, CONTEXT_RESUME_PENDING_FILE), "utf8"));
    assert.equal(pendingAfter["rn-lost-1"], undefined, "pending mark cleared after fallback");
  } finally {
    host1.dispose();
  }

  // No lead resolves: [done] digest is still written.
  const w2 = makeWorker("rn-lost-nolead", { labels: { job: "unit-2067-demo", "vs.parent": "" } });
  setGuardMarks({ "rn-lost-nolead": { soft: new Date().toISOString() } });
  const backend2 = makeFakeBackend({
    agents: [w2], // no lead in roster
    timelines: { "rn-lost-nolead": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
    failCreate: true,
  });
  const host2 = await createRunnerHookHost(backend2, { startWatcher: false });
  try {
    await host2.emit("agent.turn_ended", { agent: w2, turnId: "t-lost-2", outcome: { kind: "completed" } });
    assert.equal(backend2.created.length, 0);
    const done2 = readTeamLog().filter((e) => e.type === "done" && e.agent === "rn-lost-nolead");
    assert.equal(done2.length, 1, "[done] digest must still be written when no lead resolves");
  } finally {
    host2.dispose();
  }
});

test("2067-18: restart between archive and create recovers pending resume (spawns once, falls back on error, never duplicates)", async () => {
  writeTeams();
  const pendingPath = path.join(VS_HOME, CONTEXT_RESUME_PENDING_FILE);
  const mkPending = (deadId) => ({
    deadId,
    turnId: `t-${deadId}`,
    where: { team: "vibesquad", lane: "bug-chaser" },
    title: `Worker-${deadId}`,
    cwd: LINKED_WT,
    worktreePath: LINKED_WT,
    profileName: "Implement",
    fromProvider: "claude",
    fromModel: "claude-opus-5-5",
    modeId: "bypassPermissions",
    thinkingOptionId: "medium",
    labels: {
      team: "vibesquad",
      lane: "bug-chaser",
      role: "worker",
      profile: "Implement",
      stakes: "normal",
      unit: "unit-2067-demo",
      job: "unit-2067-demo",
      "vs.parent": "rn-lead",
    },
    depth: 0,
    nextStep: "write unit tests and run typecheck",
    rawLast: HANDOFF_NOTE,
    originalPrompt: ORIG_PROMPT,
    createdAt: Date.now(),
  });

  // Case A: archived worker (without vs.auto-archived=1) + durable pending mark -> restart finishes the one spawn and clears mark.
  const wA = makeWorker("rn-crash-a", { archivedAt: new Date().toISOString() });
  const lead = makeLead();
  writeFileSync(pendingPath, JSON.stringify({ "rn-crash-a": mkPending("rn-crash-a") }));
  const backendA = makeFakeBackend({ agents: [lead, wA] });
  const hostA = await createRunnerHookHost(backendA, { startWatcher: false });
  try {
    await hostA.dispose.recoverPendingContextResumes();
    assert.equal(backendA.created.length, 1, "recovery spawns exactly one successor");
    assert.equal(backendA.created[0].labels[RESPAWN_OF_LABEL], "rn-crash-a");
    assert.equal(backendA.agents.get("rn-crash-a").labels[RESPAWNED_AS_LABEL], backendA.created[0].id);
    assert.equal(JSON.parse(readFileSync(pendingPath, "utf8"))["rn-crash-a"], undefined, "pending mark cleared");
    // Re-running recovery spawns nothing more.
    await hostA.dispose.recoverPendingContextResumes();
    assert.equal(backendA.created.length, 1);
  } finally {
    hostA.dispose();
  }

  // Case B: restart after archive when create fails -> falls back to [done] digest + lead ping with final note.
  const wB = makeWorker("rn-crash-b", { archivedAt: new Date().toISOString() });
  writeFileSync(pendingPath, JSON.stringify({ "rn-crash-b": mkPending("rn-crash-b") }));
  const backendB = makeFakeBackend({ agents: [lead, wB], failCreate: true });
  const hostB = await createRunnerHookHost(backendB, { startWatcher: false });
  try {
    await hostB.dispose.recoverPendingContextResumes();
    assert.equal(backendB.created.length, 0);
    const pings = backendB.sent.filter((m) => m.id === lead.id);
    assert.equal(pings.length, 1);
    assert.match(pings[0].text, /Done: updated app\.js and committed wip\./);
    const doneB = readTeamLog().filter((e) => e.type === "done" && e.agent === "rn-crash-b");
    assert.equal(doneB.length, 1, "recovery failure writes [done] digest");
    assert.equal(JSON.parse(readFileSync(pendingPath, "utf8"))["rn-crash-b"], undefined);
  } finally {
    hostB.dispose();
  }

  // Case C: restart after create succeeded (successor already exists) -> never spawns a second successor.
  const wC = makeWorker("rn-crash-c", { archivedAt: new Date().toISOString(), labels: { "vs.auto-archived": "1" } });
  const existingC = makeWorker("rn-crash-c-succ", {
    status: "running",
    labels: { [RESPAWN_OF_LABEL]: "rn-crash-c", [RESUME_MODE_LABEL]: "context", [RESUME_DEPTH_LABEL]: "1" },
  });
  writeFileSync(pendingPath, JSON.stringify({ "rn-crash-c": mkPending("rn-crash-c") }));
  const backendC = makeFakeBackend({ agents: [lead, wC, existingC] });
  const hostC = await createRunnerHookHost(backendC, { startWatcher: false });
  try {
    await hostC.dispose.recoverPendingContextResumes();
    assert.equal(backendC.created.length, 0, "must never spawn a second successor when one already exists");
    assert.equal(backendC.agents.get("rn-crash-c").labels[RESPAWNED_AS_LABEL], "rn-crash-c-succ");
    assert.equal(JSON.parse(readFileSync(pendingPath, "utf8"))["rn-crash-c"], undefined);
  } finally {
    hostC.dispose();
  }

  // Case D: restart when worker is not archived -> Bug707 M2: never archive or spawn a duplicate; falls back to lead ping once even with racing recovery calls.
  const wD = makeWorker("rn-crash-d", { labels: {} });
  writeFileSync(pendingPath, JSON.stringify({ "rn-crash-d": mkPending("rn-crash-d") }));
  const backendD = makeFakeBackend({ agents: [lead, wD] });
  const hostD = await createRunnerHookHost(backendD, { startWatcher: false });
  try {
    await Promise.all([
      hostD.dispose.recoverPendingContextResumes(),
      hostD.dispose.recoverPendingContextResumes(),
    ]);
    assert.equal(backendD.archived.length, 0, "recovery must not archive an unarchived worker");
    assert.equal(backendD.created.length, 0, "unarchived worker in recovery must not spawn a successor");
    assert.equal(backendD.sent.filter((m) => m.id === lead.id).length, 1, "falls back to one lead ping");
    assert.equal(JSON.parse(readFileSync(pendingPath, "utf8"))["rn-crash-d"], undefined);
  } finally {
    hostD.dispose();
  }

  // Case E: corrupt pending file (bad JSON and malformed entry) must not block startup or spawn anything.
  writeFileSync(pendingPath, "{not valid json!!!");
  const backendE1 = makeFakeBackend({ agents: [lead] });
  const hostE1 = await createRunnerHookHost(backendE1, { startWatcher: false });
  try {
    await hostE1.dispose.recoverPendingContextResumes();
    assert.equal(backendE1.created.length, 0, "corrupt JSON must not spawn anything");
  } finally {
    hostE1.dispose();
  }

  writeFileSync(pendingPath, JSON.stringify({
    "rn-bad-1": null,
    "rn-bad-2": { deadId: "rn-bad-2" }, // missing where/worktreePath/fromProvider/labels/createdAt
  }));
  const backendE2 = makeFakeBackend({ agents: [lead] });
  const hostE2 = await createRunnerHookHost(backendE2, { startWatcher: false });
  try {
    await hostE2.dispose.recoverPendingContextResumes();
    assert.equal(backendE2.created.length, 0, "malformed entries must not spawn anything");
    assert.deepEqual(JSON.parse(readFileSync(pendingPath, "utf8")), {}, "malformed entries dropped");
  } finally {
    hostE2.dispose();
  }

  // Case F: old/expired pending entry must not spawn, must run fallbackAfterArchive (digest + lead ping), and is cleared.
  const wF = makeWorker("rn-crash-f", { archivedAt: new Date().toISOString(), labels: { "vs.auto-archived": "1" } });
  const stale = { ...mkPending("rn-crash-f"), createdAt: Date.now() - CONTEXT_RESUME_PENDING_MAX_AGE_MS - 60_000 };
  writeFileSync(pendingPath, JSON.stringify({ "rn-crash-f": stale }));
  const backendF = makeFakeBackend({ agents: [lead, wF] });
  const hostF = await createRunnerHookHost(backendF, { startWatcher: false });
  try {
    await hostF.dispose.recoverPendingContextResumes();
    assert.equal(backendF.created.length, 0, "stale pending entry must not spawn anything");
    const pingsF = backendF.sent.filter((m) => m.id === lead.id);
    assert.equal(pingsF.length, 1, "stale pending entry must ping lead via fallbackAfterArchive");
    assert.match(pingsF[0].text, /stale-pending/);
    assert.match(pingsF[0].text, /Done: updated app\.js and committed wip\./);
    const doneF = readTeamLog().filter((e) => e.type === "done" && e.agent === "rn-crash-f");
    assert.equal(doneF.length, 1, "stale pending entry must write [done] digest");
    assert.equal(JSON.parse(readFileSync(pendingPath, "utf8"))["rn-crash-f"], undefined, "stale entry cleared");
    // Re-running recovery must not ping twice.
    await hostF.dispose.recoverPendingContextResumes();
    assert.equal(backendF.sent.filter((m) => m.id === lead.id).length, 1, "stale entry must never ping twice");
  } finally {
    hostF.dispose();
  }
});

test("2067-19: busy-worktree check counts subfolder cwds and rechecks right before create in normal and recovery paths", async () => {
  writeTeams();
  const subDir = path.join(LINKED_WT, "packages", "sub");
  mkdirSync(subDir, { recursive: true });
  const lead = makeLead();

  // Case 1: another live agent whose cwd is a subfolder of the worktree blocks auto-resume.
  const wSub = makeWorker("rn-sub-dead");
  const otherSub = makeWorker("rn-sub-live", { status: "running", cwd: subDir });
  setGuardMarks({ "rn-sub-dead": { soft: new Date().toISOString() } });
  const backend1 = makeFakeBackend({
    agents: [lead, wSub, otherSub],
    timelines: { "rn-sub-dead": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
  });
  const host1 = await createRunnerHookHost(backend1, { startWatcher: false });
  try {
    await host1.emit("agent.turn_ended", { agent: wSub, turnId: "t-sub-1", outcome: { kind: "completed" } });
    assert.equal(backend1.created.length, 0, "subfolder live agent must block context resume");
    assert.equal(backend1.archived.length, 0, "must not archive when subfolder agent is already busy");
    const ping = backend1.sent.find((m) => m.id === lead.id);
    assert.ok(ping && /worktree-busy\(rn-sub-live\)/.test(ping.text), `expected worktree-busy ping, got ${ping?.text}`);
  } finally {
    host1.dispose();
  }

  // Case 2: normal path race — a live agent appears in a subfolder AFTER archive, right before create -> fallbackAfterArchive.
  const wRace = makeWorker("rn-race-wt", { labels: { job: "unit-2067-demo" } });
  setGuardMarks({ "rn-race-wt": { soft: new Date().toISOString() } });
  const backend2 = makeFakeBackend({
    agents: [lead, wRace],
    timelines: { "rn-race-wt": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
    onArchive: (b) => {
      b.agents.set("rn-intruder-norm", makeWorker("rn-intruder-norm", { status: "running", cwd: subDir }));
    },
  });
  const host2 = await createRunnerHookHost(backend2, { startWatcher: false });
  try {
    await host2.emit("agent.turn_ended", { agent: wRace, turnId: "t-race-wt", outcome: { kind: "completed" } });
    assert.equal(backend2.created.length, 0, "pre-create recheck must block spawn when another live agent appeared");
    const ping = backend2.sent.find((m) => m.id === lead.id);
    assert.ok(ping && /worktree-busy\(rn-intruder-norm\)/.test(ping.text), "fallback ping must report intruder");
    assert.match(ping.text, /Done: updated app\.js and committed wip\./, "post-archive fallback must carry final note");
    const done = readTeamLog().filter((e) => e.type === "done" && e.agent === "rn-race-wt");
    assert.equal(done.length, 1, "post-archive fallback must write [done] digest");
  } finally {
    host2.dispose();
  }

  // Case 3: recovery path race — a live agent appears in a subfolder between initial recovery list and pre-create recheck -> fallbackAfterArchive.
  const pendingPath = path.join(VS_HOME, CONTEXT_RESUME_PENDING_FILE);
  const wRec = makeWorker("rn-race-rec", { archivedAt: new Date().toISOString() });
  writeFileSync(pendingPath, JSON.stringify({
    "rn-race-rec": {
      deadId: "rn-race-rec",
      turnId: "t-race-rec",
      where: { team: "vibesquad", lane: "bug-chaser" },
      title: "Worker-rn-race-rec",
      cwd: LINKED_WT,
      worktreePath: LINKED_WT,
      profileName: "Implement",
      fromProvider: "claude",
      fromModel: "claude-opus-5-5",
      labels: {
        team: "vibesquad",
        lane: "bug-chaser",
        role: "worker",
        profile: "Implement",
        stakes: "normal",
        unit: "unit-2067-demo",
        job: "unit-2067-demo",
        "vs.parent": "rn-lead",
      },
      depth: 0,
      nextStep: "write unit tests",
      rawLast: HANDOFF_NOTE,
      originalPrompt: ORIG_PROMPT,
      createdAt: Date.now(),
    },
  }));
  let listCalls = 0;
  const backend3 = makeFakeBackend({
    agents: [lead, wRec],
    onList: (b) => {
      listCalls++;
      // First list is the initial recovery check (empty); second list is the pre-create recheck (intruder present).
      if (listCalls === 2) {
        b.agents.set("rn-intruder-rec", makeWorker("rn-intruder-rec", { status: "running", cwd: subDir }));
      }
    },
  });
  const host3 = await createRunnerHookHost(backend3, { startWatcher: false });
  try {
    await host3.dispose.recoverPendingContextResumes();
    assert.equal(backend3.created.length, 0, "recovery pre-create recheck must block spawn when another live agent appeared");
    const ping = backend3.sent.find((m) => m.id === lead.id);
    assert.ok(ping && /worktree-busy\(rn-intruder-rec\)/.test(ping.text), "recovery fallback ping must report intruder");
    assert.match(ping.text, /Done: updated app\.js and committed wip\./, "recovery fallback must carry final note");
    const done = readTeamLog().filter((e) => e.type === "done" && e.agent === "rn-race-rec");
    assert.equal(done.length, 1, "recovery fallback must write [done] digest");
    assert.equal(JSON.parse(readFileSync(pendingPath, "utf8"))["rn-race-rec"], undefined, "pending mark cleared");
  } finally {
    host3.dispose();
  }
});

test("2067-20: real before(agent.create) hook pins same provider/model when healthy and refuses family hop when capped", async () => {
  writeTeams();
  const prevProfiles = readFileSync(process.env.VIBESQUAD_PROFILES_PATH, "utf8");
  // Role default prefers antigravity-cli first, then claude — so without the pin/override, Implement routes to antigravity-cli;
  // and when claude is capped, a normal non-review override would hop to antigravity-cli.
  writeFileSync(process.env.VIBESQUAD_PROFILES_PATH, JSON.stringify({
    schemaVersion: 2,
    roles: { implement: { providers: ["antigravity-cli", "claude"] } },
  }));
  const lead = makeLead();
  try {
    // 1. Healthy provider: stays pinned to claude/claude-sonnet-4-6 (does NOT drift to antigravity-cli).
    writeFileSync(CAPS_PATH, JSON.stringify({}));
    const wHealthy = makeWorker("rn-pin-ok", {
      provider: "claude",
      model: "claude-sonnet-4-6",
      labels: { profile: "Implement", stakes: "normal" },
    });
    setGuardMarks({ "rn-pin-ok": { soft: new Date().toISOString() } });
    const backendOk = makeFakeBackend({
      agents: [lead, wHealthy],
      timelines: { "rn-pin-ok": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
    });
    const hostOk = await createRunnerHookHost(backendOk, { startWatcher: false });
    backendOk.attachHookHost(hostOk);
    try {
      await hostOk.emit("agent.turn_ended", { agent: wHealthy, turnId: "t-pin-ok", outcome: { kind: "completed" } });
      assert.equal(backendOk.created.length, 1, "healthy pinned provider must spawn successor");
      const succ = backendOk.created[0];
      assert.equal(succ.provider, "claude", "successor must stay on claude");
      assert.equal(succ.model, "claude-sonnet-4-6", "successor must stay on claude-sonnet-4-6");
      assert.equal(succ.labels[ROUTE_OVERRIDE_LABEL], "provider=claude model=claude-sonnet-4-6");
      assert.equal(succ.labels[PROVIDER_PIN_LABEL], "1");
      assert.equal(succ.env[ROUTE_OVERRIDE_ENV], "provider=claude model=claude-sonnet-4-6");
      assert.equal(succ.env[PROVIDER_PIN_ENV], "1");
    } finally {
      hostOk.dispose();
    }

    // 2. Capped provider: refuses family hop to antigravity-cli and runs post-archive fallback instead.
    writeFileSync(CAPS_PATH, JSON.stringify({
      claude: {
        cappedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        reason: "test cap",
      },
    }));
    const wCapped = makeWorker("rn-pin-cap", {
      provider: "claude",
      model: "claude-sonnet-4-6",
      labels: { profile: "Implement", stakes: "normal", job: "unit-2067-demo" },
    });
    setGuardMarks({ "rn-pin-cap": { soft: new Date().toISOString() } });
    const backendCap = makeFakeBackend({
      agents: [lead, wCapped],
      timelines: { "rn-pin-cap": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
    });
    const hostCap = await createRunnerHookHost(backendCap, { startWatcher: false });
    backendCap.attachHookHost(hostCap);
    try {
      await hostCap.emit("agent.turn_ended", { agent: wCapped, turnId: "t-pin-cap", outcome: { kind: "completed" } });
      assert.equal(backendCap.created.length, 0, "capped pinned provider must NOT hop families or spawn");
      const ping = backendCap.sent.find((m) => m.id === lead.id);
      assert.ok(ping, "lead must receive fallback ping when pinned provider is capped");
      assert.match(ping.text, /spawn-failed.*capped|context resume stays on the same provider\/model/i);
      assert.match(ping.text, /Done: updated app\.js and committed wip\./, "fallback ping must include final note");
      const done = readTeamLog().filter((e) => e.type === "done" && e.agent === "rn-pin-cap");
      assert.equal(done.length, 1, "fallback must still write [done] digest");
    } finally {
      hostCap.dispose();
    }
  } finally {
    writeFileSync(CAPS_PATH, JSON.stringify({}));
    writeFileSync(process.env.VIBESQUAD_PROFILES_PATH, prevProfiles);
  }
});

test("2067-21: H1 — superseded worker has no vs.auto-archived=1 (normal, window, recovery), fallback keeps it reachable, and guarded respawnedAs worker still gets [done]", async () => {
  writeTeams();
  const lead = makeLead();

  // (a) Normal path: during the archive->create window and after create, vs.auto-archived must NOT be "1".
  let labelDuringWindow = null;
  const w1 = makeWorker("rn-h1-norm", { labels: { job: "unit-2067-demo" } });
  setGuardMarks({ "rn-h1-norm": { soft: new Date().toISOString() } });
  const backend1 = makeFakeBackend({
    agents: [lead, w1],
    timelines: { "rn-h1-norm": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
    onArchive: (b, id) => {
      labelDuringWindow = b.agents.get(id)?.labels?.["vs.auto-archived"];
    },
  });
  const host1 = await createRunnerHookHost(backend1, { startWatcher: false });
  try {
    await host1.emit("agent.turn_ended", { agent: w1, turnId: "t-h1-1", outcome: { kind: "completed" } });
    assert.equal(backend1.created.length, 1);
    assert.notEqual(labelDuringWindow, "1", "old worker must not carry vs.auto-archived=1 during archive->create window");
    assert.notEqual(backend1.agents.get("rn-h1-norm").labels["vs.auto-archived"], "1", "superseded worker must not carry vs.auto-archived=1 after create");
    assert.equal(backend1.agents.get("rn-h1-norm").labels[RESPAWNED_AS_LABEL], backend1.created[0].id);
  } finally {
    host1.dispose();
  }

  // (b) Recovery path when successor already exists AND old worker had vs.auto-archived=1 -> clears vs.auto-archived.
  const pendingPath = path.join(VS_HOME, CONTEXT_RESUME_PENDING_FILE);
  const wRec = makeWorker("rn-h1-rec", { archivedAt: new Date().toISOString(), labels: { "vs.auto-archived": "1" } });
  const succRec = makeWorker("rn-h1-rec-succ", { status: "running", labels: { [RESPAWN_OF_LABEL]: "rn-h1-rec" } });
  writeFileSync(pendingPath, JSON.stringify({
    "rn-h1-rec": {
      deadId: "rn-h1-rec",
      turnId: "t-h1-rec",
      where: { team: "vibesquad", lane: "bug-chaser" },
      title: "Worker-rn-h1-rec",
      cwd: LINKED_WT,
      worktreePath: LINKED_WT,
      profileName: "Implement",
      fromProvider: "claude",
      fromModel: "claude-opus-5-5",
      labels: { team: "vibesquad", lane: "bug-chaser", role: "worker", profile: "Implement", "vs.parent": "rn-lead" },
      depth: 0,
      nextStep: "finish",
      rawLast: HANDOFF_NOTE,
      originalPrompt: ORIG_PROMPT,
      createdAt: Date.now(),
    },
  }));
  const backend2 = makeFakeBackend({ agents: [lead, wRec, succRec] });
  const host2 = await createRunnerHookHost(backend2, { startWatcher: false });
  try {
    await host2.dispose.recoverPendingContextResumes();
    assert.equal(backend2.created.length, 0);
    assert.equal(backend2.agents.get("rn-h1-rec").labels[RESPAWNED_AS_LABEL], "rn-h1-rec-succ");
    assert.notEqual(backend2.agents.get("rn-h1-rec").labels["vs.auto-archived"], "1", "recovery must clear vs.auto-archived when successor exists");
  } finally {
    host2.dispose();
  }

  // (c) Fallback after archive (spawn failed): re-marks vs.auto-archived=1 so old worker remains reachable.
  const wFail = makeWorker("rn-h1-fail", { labels: { job: "unit-2067-demo" } });
  setGuardMarks({ "rn-h1-fail": { soft: new Date().toISOString() } });
  const backend3 = makeFakeBackend({
    agents: [lead, wFail],
    timelines: { "rn-h1-fail": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
    failCreate: true,
  });
  const host3 = await createRunnerHookHost(backend3, { startWatcher: false });
  try {
    await host3.emit("agent.turn_ended", { agent: wFail, turnId: "t-h1-fail", outcome: { kind: "completed" } });
    assert.equal(backend3.created.length, 0);
    assert.equal(backend3.agents.get("rn-h1-fail").labels["vs.auto-archived"], "1", "fallback after archive must leave old worker reachable via vs.auto-archived=1");
  } finally {
    host3.dispose();
  }

  // (d) Guarded worker with respawnedAs that somehow finishes a turn still gets its [done] digest.
  const wRev = makeWorker("rn-h1-revived-guarded", { labels: { job: "unit-2067-demo", [RESPAWNED_AS_LABEL]: "rn-h1-old-succ" } });
  setGuardMarks({ "rn-h1-revived-guarded": { soft: new Date().toISOString() } });
  const backend4 = makeFakeBackend({
    agents: [lead, wRev],
    timelines: { "rn-h1-revived-guarded": mkTimeline(ORIG_PROMPT, "PASS: guarded worker with respawnedAs finished.") },
  });
  const host4 = await createRunnerHookHost(backend4, { startWatcher: false });
  try {
    await host4.emit("agent.turn_ended", { agent: wRev, turnId: "t-h1-rev", outcome: { kind: "completed" } });
    assert.equal(backend4.created.length, 0);
    const doneEntries = readTeamLog().filter((e) => e.type === "done" && e.agent === "rn-h1-revived-guarded");
    assert.equal(doneEntries.length, 1, "worker with guard mark + respawnedAs must still receive [done] digest");
    assert.match(doneEntries[0].text, /guarded worker with respawnedAs finished/);
  } finally {
    host4.dispose();
  }
});

test("2067-22: H1 — RunnerBackend.sendAgentPrompt refuses to wake superseded worker and names successor id", async () => {
  const { RunnerBackend, isAutoArchivedAgent, isAutoArchivedWorker } = await import("../server/backend/runner-backend.mjs");
  const agents = new Map([
    ["rn-sup-1", { id: "rn-sup-1", archivedAt: "2026-12-26T00:00:00Z", status: "closed", labels: { role: "worker", "vs.auto-archived": "1", [RESPAWNED_AS_LABEL]: "rn-succ-99" } }],
    ["rn-sup-2", { id: "rn-sup-2", archivedAt: "2026-12-26T00:00:00Z", status: "closed", labels: { role: "worker", [RESPAWNED_AS_LABEL]: "rn-succ-100" } }],
    ["rn-sup-race", { id: "rn-sup-race", archivedAt: "2026-12-26T00:00:00Z", status: "closed", labels: { role: "worker", "vs.auto-archived": "1" } }],
    ["rn-succ-race", { id: "rn-succ-race", status: "running", labels: { role: "worker", [RESPAWN_OF_LABEL]: "rn-sup-race" } }],
    ["rn-window", { id: "rn-window", archivedAt: "2026-12-26T00:00:00Z", status: "closed", labels: { role: "worker" } }],
    ["rn-fallback", { id: "rn-fallback", archivedAt: "2026-12-26T00:00:00Z", status: "closed", labels: { role: "worker", "vs.auto-archived": "1" } }],
  ]);
  const toRec = (a) => ({
    ...a,
    archivedAt: a.archivedAt ? Date.parse(a.archivedAt) : null,
    provider: "claude",
    model: "claude-opus-5-5",
    meta: { labels: a.labels },
  });
  const unarchived = [];
  const rc = {
    async request(method, reqPath, body) {
      if (method === "GET" && reqPath.startsWith("/agents") && !reqPath.startsWith("/agents/")) {
        return { agents: [...agents.values()].map(toRec) };
      }
      const mGet = reqPath.match(/^\/agents\/([^/?]+)$/);
      if (method === "GET" && mGet) {
        return toRec(agents.get(decodeURIComponent(mGet[1])));
      }
      const mInput = reqPath.match(/^\/agents\/([^/?]+)\/input$/);
      if (method === "POST" && mInput) {
        const a = agents.get(decodeURIComponent(mInput[1]));
        if (a.archivedAt) throw new Error("agent is not running");
        return { ok: true, delivered: body?.text };
      }
      const mUnarch = reqPath.match(/^\/agents\/([^/?]+)\/unarchive$/);
      if (method === "POST" && mUnarch) {
        const id = decodeURIComponent(mUnarch[1]);
        unarchived.push(id);
        agents.get(id).archivedAt = null;
        agents.get(id).status = "idle";
        return { ok: true };
      }
      const mPatch = reqPath.match(/^\/agents\/([^/?]+)$/);
      if (method === "PATCH" && mPatch) {
        const a = agents.get(decodeURIComponent(mPatch[1]));
        if (body?.labels) a.labels = { ...a.labels, ...body.labels };
        return { agent: a };
      }
      throw new Error(`unexpected ${method} ${reqPath}`);
    },
  };
  const backend = new RunnerBackend({ client: rc, buildPrefix: async () => "" });

  assert.equal(isAutoArchivedAgent(agents.get("rn-sup-1")), false, "superseded worker is not auto-archived");
  assert.equal(isAutoArchivedWorker(agents.get("rn-sup-1")), false, "superseded worker is not auto-archived worker");

  // Superseded worker with vs.auto-archived=1 still present: refused with successor id, never unarchived.
  await assert.rejects(
    () => backend.sendAgentPrompt("rn-sup-1", "hello"),
    (err) => err?.code === "WORKER_SUPERSEDED" && err?.successorId === "rn-succ-99" && /rn-succ-99/.test(err.message),
  );
  // Superseded worker archived without vs.auto-archived=1: refused with successor id, never unarchived.
  await assert.rejects(
    () => backend.sendAgentPrompt("rn-sup-2", "hello"),
    (err) => err?.code === "WORKER_SUPERSEDED" && err?.successorId === "rn-succ-100" && /rn-succ-100/.test(err.message),
  );
  // Race where successor exists (respawnOf) before respawnedAs was written: refused with successor id.
  await assert.rejects(
    () => backend.sendAgentPrompt("rn-sup-race", "hello"),
    (err) => err?.code === "WORKER_SUPERSEDED" && err?.successorId === "rn-succ-race" && /rn-succ-race/.test(err.message),
  );
  // Short archive->create window (no vs.auto-archived=1, no successor yet): not unarchived.
  await assert.rejects(() => backend.sendAgentPrompt("rn-window", "hello"), /not running/);
  assert.deepEqual(unarchived, [], "none of the superseded or in-window workers may be unarchived");

  // Fallback worker (no successor, vs.auto-archived=1): still wakes and receives message.
  const res = await backend.sendAgentPrompt("rn-fallback", "still reachable");
  assert.equal(res.ok, true);
  assert.deepEqual(unarchived, ["rn-fallback"]);
});

test("2067-23: M1 — stale/malformed entries run fallbackAfterArchive (never twice, skipped if successor exists); corrupt file kept aside", async () => {
  writeTeams();
  const lead = makeLead();
  const pendingPath = path.join(VS_HOME, CONTEXT_RESUME_PENDING_FILE);

  // (a) Stale entry where successor ALREADY exists -> no ping, no spawn, repairs respawnedAs.
  const wStaleSucc = makeWorker("rn-m1-stale-succ", { archivedAt: new Date().toISOString(), labels: { "vs.auto-archived": "1" } });
  const succStale = makeWorker("rn-m1-stale-s1", { status: "running", labels: { [RESPAWN_OF_LABEL]: "rn-m1-stale-succ" } });
  writeFileSync(pendingPath, JSON.stringify({
    "rn-m1-stale-succ": {
      deadId: "rn-m1-stale-succ",
      turnId: "t-m1-ss",
      where: { team: "vibesquad", lane: "bug-chaser" },
      title: "Worker-rn-m1-stale-succ",
      cwd: LINKED_WT,
      worktreePath: LINKED_WT,
      profileName: "Implement",
      fromProvider: "claude",
      fromModel: "claude-opus-5-5",
      labels: { team: "vibesquad", lane: "bug-chaser", role: "worker", "vs.parent": "rn-lead" },
      depth: 0,
      nextStep: "finish",
      rawLast: HANDOFF_NOTE,
      originalPrompt: ORIG_PROMPT,
      createdAt: Date.now() - CONTEXT_RESUME_PENDING_MAX_AGE_MS - 120_000,
    },
  }));
  const backendA = makeFakeBackend({ agents: [lead, wStaleSucc, succStale] });
  const hostA = await createRunnerHookHost(backendA, { startWatcher: false });
  try {
    await hostA.dispose.recoverPendingContextResumes();
    assert.equal(backendA.created.length, 0);
    assert.equal(backendA.sent.filter((m) => m.id === lead.id).length, 0, "stale entry with existing successor must not ping lead");
    assert.equal(backendA.agents.get("rn-m1-stale-succ").labels[RESPAWNED_AS_LABEL], "rn-m1-stale-s1");
    assert.notEqual(backendA.agents.get("rn-m1-stale-succ").labels["vs.auto-archived"], "1");
  } finally {
    hostA.dispose();
  }

  // (b) Malformed entry that still names a worker -> fallbackAfterArchive writes digest + pings lead with final note (once).
  const wMal = makeWorker("rn-m1-mal", { archivedAt: new Date().toISOString(), labels: { job: "unit-2067-demo" } });
  writeFileSync(pendingPath, JSON.stringify({
    "rn-m1-mal": {
      deadId: "rn-m1-mal",
      // Missing worktreePath, fromProvider, createdAt, where (recovered from deadSnap)
      rawLast: HANDOFF_NOTE,
    },
  }));
  const backendB = makeFakeBackend({ agents: [lead, wMal] });
  const hostB = await createRunnerHookHost(backendB, { startWatcher: false });
  try {
    await hostB.dispose.recoverPendingContextResumes();
    assert.equal(backendB.created.length, 0);
    const pingsB = backendB.sent.filter((m) => m.id === lead.id);
    assert.equal(pingsB.length, 1, "malformed entry naming a worker must ping lead via fallbackAfterArchive");
    assert.match(pingsB[0].text, /malformed-pending/);
    assert.match(pingsB[0].text, /Done: updated app\.js and committed wip\./);
    const doneB = readTeamLog().filter((e) => e.type === "done" && e.agent === "rn-m1-mal");
    assert.equal(doneB.length, 1, "malformed entry naming a worker must write [done] digest");
    assert.equal(backendB.agents.get("rn-m1-mal").labels["vs.auto-archived"], "1");
    // Re-running recovery never pings twice.
    await hostB.dispose.recoverPendingContextResumes();
    assert.equal(backendB.sent.filter((m) => m.id === lead.id).length, 1);
  } finally {
    hostB.dispose();
  }

  // (c) Malformed entry naming a worker that ALREADY has a successor -> no ping.
  const wMalSucc = makeWorker("rn-m1-mal-succ", { archivedAt: new Date().toISOString() });
  const succMal = makeWorker("rn-m1-mal-s1", { status: "running", labels: { [RESPAWN_OF_LABEL]: "rn-m1-mal-succ" } });
  writeFileSync(pendingPath, JSON.stringify({
    "rn-m1-mal-succ": { deadId: "rn-m1-mal-succ", rawLast: HANDOFF_NOTE },
  }));
  const backendC = makeFakeBackend({ agents: [lead, wMalSucc, succMal] });
  const hostC = await createRunnerHookHost(backendC, { startWatcher: false });
  try {
    await hostC.dispose.recoverPendingContextResumes();
    assert.equal(backendC.sent.filter((m) => m.id === lead.id).length, 0, "malformed entry with existing successor must not ping lead");
    assert.equal(backendC.agents.get("rn-m1-mal-succ").labels[RESPAWNED_AS_LABEL], "rn-m1-mal-s1");
  } finally {
    hostC.dispose();
  }

  // (d) Corrupt pending file -> preserved as a backup copy aside instead of being overwritten.
  const corruptBody = "{corrupt-json-payload-m1!!!";
  writeFileSync(pendingPath, corruptBody);
  const beforeBackups = readdirSync(VS_HOME).filter((f) => f.startsWith(`${CONTEXT_RESUME_PENDING_FILE}.corrupt-`));
  const backendD = makeFakeBackend({ agents: [lead] });
  const hostD = await createRunnerHookHost(backendD, { startWatcher: false });
  try {
    await hostD.dispose.recoverPendingContextResumes();
    const afterBackups = readdirSync(VS_HOME).filter((f) => f.startsWith(`${CONTEXT_RESUME_PENDING_FILE}.corrupt-`));
    assert.ok(afterBackups.length > beforeBackups.length, "corrupt pending file must be preserved aside");
    const newest = afterBackups.find((f) => !beforeBackups.includes(f));
    assert.equal(readFileSync(path.join(VS_HOME, newest), "utf8"), corruptBody, "preserved corrupt copy must keep original contents");
  } finally {
    hostD.dispose();
  }
});

test("2067-24: L1 — startup recovery must not archive an old worker that is busy", async () => {
  writeTeams();
  const lead = makeLead();
  const pendingPath = path.join(VS_HOME, CONTEXT_RESUME_PENDING_FILE);
  const mkEntry = (deadId) => ({
    deadId,
    turnId: `t-${deadId}`,
    where: { team: "vibesquad", lane: "bug-chaser" },
    title: `Worker-${deadId}`,
    cwd: LINKED_WT,
    worktreePath: LINKED_WT,
    profileName: "Implement",
    fromProvider: "claude",
    fromModel: "claude-opus-5-5",
    labels: { team: "vibesquad", lane: "bug-chaser", role: "worker", profile: "Implement", "vs.parent": "rn-lead" },
    depth: 0,
    nextStep: "finish",
    rawLast: HANDOFF_NOTE,
    originalPrompt: ORIG_PROMPT,
    createdAt: Date.now(),
  });

  // (a) No successor yet, worker is running: must NOT archive or spawn.
  const wRun = makeWorker("rn-l1-run", { status: "running" });
  writeFileSync(pendingPath, JSON.stringify({ "rn-l1-run": mkEntry("rn-l1-run") }));
  const backend1 = makeFakeBackend({ agents: [lead, wRun] });
  const host1 = await createRunnerHookHost(backend1, { startWatcher: false });
  try {
    await host1.dispose.recoverPendingContextResumes();
    assert.equal(backend1.archived.length, 0, "recovery must not archive a running worker");
    assert.equal(backend1.created.length, 0, "recovery must not spawn a successor for a running worker");
    assert.equal(JSON.parse(readFileSync(pendingPath, "utf8"))["rn-l1-run"], undefined, "pending mark cleared");
  } finally {
    host1.dispose();
  }

  // (b) Successor already exists, old worker is busy: must NOT archive while busy.
  const wBusySucc = makeWorker("rn-l1-busy-succ", { status: "queued" });
  const succ = makeWorker("rn-l1-s1", { status: "running", labels: { [RESPAWN_OF_LABEL]: "rn-l1-busy-succ" } });
  writeFileSync(pendingPath, JSON.stringify({ "rn-l1-busy-succ": mkEntry("rn-l1-busy-succ") }));
  const backend2 = makeFakeBackend({ agents: [lead, wBusySucc, succ] });
  const host2 = await createRunnerHookHost(backend2, { startWatcher: false });
  try {
    await host2.dispose.recoverPendingContextResumes();
    assert.equal(backend2.archived.length, 0, "recovery must not archive a busy worker even if successor exists");
    assert.equal(backend2.created.length, 0);
  } finally {
    host2.dispose();
  }
});

test("2067-25: L3 — long final note preserves both beginning and end (next step + CONTINUE line)", () => {
  const startMarker = "START_MARKER_DONE_SUMMARY_2067";
  const endNextStep = "Next step: wire the remaining handler and verify edge cases.";
  const endContinue = "CONTINUE: wire remaining handler and run tests";
  const longNote = `${startMarker}\n${"Middle progress line.\n".repeat(400)}${endNextStep}\n${endContinue}`;
  assert.ok(longNote.length > 8000);
  const brief = formatMidRunResumeBrief({
    mode: "context",
    deadId: "rn-l3",
    fromFam: "claude",
    toFam: "claude",
    why: "wire remaining handler and run tests",
    worktreeCwd: LINKED_WT,
    branch: "unit-2067-demo",
    commits: "",
    status: "",
    diffStat: "",
    diff: "",
    lastReport: longNote,
    originalPrompt: ORIG_PROMPT,
  });
  assert.ok(brief.length <= MIDRUN_BRIEF_MAX_CHARS);
  assert.ok(brief.includes(startMarker), "beginning of long final note must survive");
  assert.ok(brief.includes(endNextStep), "next step near end of long final note must survive");
  assert.ok(brief.includes(endContinue), "CONTINUE line at end of long final note must survive");
});

test("2067-26: L4 — unwrapOriginalPrompt handles notes quoting the header and original prompts containing it", () => {
  // Case A: worker's handoff note quotes "## Original task prompt" (and even the sentinel comment).
  const quotedNote = [
    "Done: inspected brief parser.",
    "Quoted snippet:",
    "<!-- vs:orig-prompt -->",
    "## Original task prompt",
    "FAKE_QUOTED_PROMPT_FROM_NOTE",
    "CONTINUE: finish parser fix",
  ].join("\n");
  const briefA = formatMidRunResumeBrief({
    mode: "context",
    deadId: "rn-l4-a",
    fromFam: "claude",
    toFam: "claude",
    why: "finish parser fix",
    worktreeCwd: LINKED_WT,
    branch: "unit-2067-demo",
    commits: "",
    status: "",
    diffStat: "",
    diff: "",
    lastReport: quotedNote,
    originalPrompt: ORIG_PROMPT,
  });
  assert.equal(unwrapOriginalPrompt(briefA), ORIG_PROMPT, "quoted header in note must not hijack unwrapOriginalPrompt");

  // Case B: original task prompt itself contains "## Original task prompt".
  const promptWithHeader = [
    "Fix unwrapOriginalPrompt in agent-duties.ts.",
    "",
    "## Original task prompt",
    "This subsection is part of the real original prompt and must survive intact.",
  ].join("\n");
  const briefB1 = formatMidRunResumeBrief({
    mode: "context",
    deadId: "rn-l4-b1",
    fromFam: "claude",
    toFam: "claude",
    why: "step 2",
    worktreeCwd: LINKED_WT,
    branch: "unit-2067-demo",
    commits: "",
    status: "",
    diffStat: "",
    diff: "",
    lastReport: quotedNote,
    originalPrompt: promptWithHeader,
  });
  assert.equal(unwrapOriginalPrompt(briefB1), promptWithHeader, "original prompt containing the header must survive intact");

  // Chained resume on top of briefB1 with another quoting note.
  const briefB2 = formatMidRunResumeBrief({
    mode: "context",
    deadId: "rn-l4-b2",
    fromFam: "claude",
    toFam: "claude",
    why: "step 3",
    worktreeCwd: LINKED_WT,
    branch: "unit-2067-demo",
    commits: "",
    status: "",
    diffStat: "",
    diff: "",
    lastReport: quotedNote,
    originalPrompt: unwrapOriginalPrompt(briefB1),
  });
  assert.equal(unwrapOriginalPrompt(briefB2), promptWithHeader, "chained resume must still recover exact original prompt");
});

test("2067-27: L5 — soft-limit nudge only tells auto-resume-eligible workers to end with CONTINUE:", async () => {
  writeTeams();
  const lead = makeLead();
  const sent = [];
  const guard = createWorkerContextGuard({
    rootDir: VS_ROOT,
    baseHome: VS_HOME,
    sendMessage: async (id, text) => { sent.push({ id, text }); return { delivered: true }; },
    listAgents: async () => [lead],
    getAgent: async (id) => (id === lead.id ? lead : null),
    currentWorker: async () => ({ status: "running" }),
  });
  setGuardMarks({});

  const normalW = makeWorker("rn-l5-normal", { status: "running" });
  const reviewerW = makeWorker("rn-l5-rev", { status: "running", title: "Review - Gemini", labels: { profile: "Review - Gemini" } });
  const nonCompactRevW = makeWorker("rn-l5-rev-nc", { status: "running", provider: "codex", model: "gpt-6.2-sol", title: "Review - Codex", labels: { profile: "Review - Codex" } });
  const schedW = makeWorker("rn-l5-sched", { status: "running", labels: { "vs.scheduler-attempt": "att-9" } });
  const digestW = makeWorker("rn-l5-dig", { status: "running", labels: { role: "digest", digestFor: "rn-other" } });

  for (const w of [normalW, reviewerW, nonCompactRevW, schedW, digestW]) {
    await guard.evaluateWorker(w, { usedTokens: 155_000 });
  }
  const msgOf = (id) => sent.find((s) => s.id === id)?.text ?? "";
  assert.match(msgOf("rn-l5-normal"), /CONTINUE: <next step>/, "eligible worker gets CONTINUE: wording");
  assert.match(msgOf("rn-l5-rev"), /CONTINUE: <next step>/, "compactable reviewer gets CONTINUE: to carry on after compaction");
  assert.doesNotMatch(msgOf("rn-l5-rev-nc"), /CONTINUE:/, "non-compactable reviewer must not get CONTINUE:");
  assert.doesNotMatch(msgOf("rn-l5-sched"), /CONTINUE:/, "scheduler-owned worker must get earlier wording without CONTINUE:");
  assert.doesNotMatch(msgOf("rn-l5-dig"), /CONTINUE:/, "digest worker must get earlier wording without CONTINUE:");

  // When workerAutoResume is disabled in teams.json, even a normal worker gets the earlier wording.
  writeTeams({ workerAutoResume: false });
  try {
    const disabledW = makeWorker("rn-l5-disabled", { status: "running" });
    await guard.evaluateWorker(disabledW, { usedTokens: 155_000 });
    assert.doesNotMatch(msgOf("rn-l5-disabled"), /CONTINUE:/, "disabled auto-resume must use earlier wording without CONTINUE:");
  } finally {
    writeTeams();
  }
});

// ---- 9. Bug703 review gaps: L1, M1, M2 ----

test("2067-28: Bug703 L1 — failed pending mark write aborts before archive and falls back to manual path", async () => {
  writeTeams();
  const lead = makeLead();
  const w = makeWorker("rn-b703-l1", { labels: { job: "unit-2067-demo" } });
  setGuardMarks({ "rn-b703-l1": { soft: new Date().toISOString() } });
  const pendingPath = path.join(VS_HOME, CONTEXT_RESUME_PENDING_FILE);
  try { rmSync(pendingPath, { force: true }); } catch {}
  const blockerTmpDir = `${pendingPath}.${process.pid}.tmp`;
  mkdirSync(blockerTmpDir, { recursive: true });
  const backend = makeFakeBackend({
    agents: [lead, w],
    timelines: { "rn-b703-l1": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
  });
  const host = await createRunnerHookHost(backend, { startWatcher: false });
  try {
    await host.emit("agent.turn_ended", { agent: w, turnId: "t-b703-l1", outcome: { kind: "completed" } });
    assert.equal(backend.created.length, 0, "must not spawn successor when pending write fails");
    // Old manual path runs spawnDigest + closeFinishedWorker; closeFinishedWorker archives ONLY after setting vs.auto-archived=1
    // (or does not archive in the context-resume path). Most importantly, context-resume must NOT have archived before fallback.
    const ping = backend.sent.find((m) => m.id === lead.id);
    assert.ok(ping, "lead must receive fallback ping");
    assert.match(ping.text, /pending-write-failed/, `expected pending-write-failed reason, got: ${ping?.text}`);
    assert.match(ping.text, /spawn a fresh worker from its final note/);
    // Manual path (spawnDigest) wrote [done] digest for the worker.
    const done = readTeamLog().filter((e) => e.type === "done" && e.agent === "rn-b703-l1");
    assert.equal(done.length, 1, "manual path must still write [done] digest");
    // Worker must not be stranded archived without vs.auto-archived=1.
    const wAfter = backend.agents.get("rn-b703-l1");
    if (wAfter.archivedAt) {
      assert.equal(wAfter.labels["vs.auto-archived"], "1", "if closed by manual path, worker stays reachable via vs.auto-archived=1");
    }
  } finally {
    host.dispose();
    try { rmSync(blockerTmpDir, { recursive: true, force: true }); } catch {}
  }
});

test("2067-29: Bug703 M1 — late message arriving right before archive is carried to successor or lead ping, never lost silently", async () => {
  writeTeams();
  const lead = makeLead();
  const lateMsg = "Hold on — also include the retry header in app.js before finishing.";

  // (a) Late message arrives in the tiny window before archive -> handed to successor in its brief.
  const wA = makeWorker("rn-b703-m1-a");
  setGuardMarks({ "rn-b703-m1-a": { soft: new Date().toISOString() } });
  const tlA = mkTimeline(ORIG_PROMPT, HANDOFF_NOTE);
  const backendA = makeFakeBackend({
    agents: [lead, wA],
    timelines: { "rn-b703-m1-a": tlA },
    onArchive: () => {
      // Simulate a message accepted by the runner right before archive dropped/cancelled it.
      tlA.push({ seqStart: 4, seqEnd: 4, item: { type: "user_message", text: lateMsg, senderId: lead.id } });
    },
  });
  const hostA = await createRunnerHookHost(backendA, { startWatcher: false });
  try {
    await hostA.emit("agent.turn_ended", { agent: wA, turnId: "t-m1-a", outcome: { kind: "completed" } });
    assert.equal(backendA.created.length, 1, "successor must still be spawned");
    assert.ok(
      backendA.created[0].prompt.includes(lateMsg),
      `successor brief must carry the dropped late message, got:\n${backendA.created[0].prompt.slice(0, 600)}`,
    );
  } finally {
    hostA.dispose();
  }

  // (b) Same race when successor create fails -> fallback lead ping must include the dropped late message.
  const wB = makeWorker("rn-b703-m1-b", { labels: { job: "unit-2067-demo" } });
  setGuardMarks({ "rn-b703-m1-b": { soft: new Date().toISOString() } });
  const tlB = mkTimeline(ORIG_PROMPT, HANDOFF_NOTE);
  const backendB = makeFakeBackend({
    agents: [lead, wB],
    timelines: { "rn-b703-m1-b": tlB },
    failCreate: true,
    onArchive: () => {
      tlB.push({ seqStart: 4, seqEnd: 4, item: { type: "user_message", text: lateMsg, senderId: lead.id } });
    },
  });
  const hostB = await createRunnerHookHost(backendB, { startWatcher: false });
  try {
    await hostB.emit("agent.turn_ended", { agent: wB, turnId: "t-m1-b", outcome: { kind: "completed" } });
    assert.equal(backendB.created.length, 0);
    const ping = backendB.sent.find((m) => m.id === lead.id);
    assert.ok(ping, "lead must receive fallback ping");
    assert.ok(
      ping.text.includes(lateMsg),
      `fallback lead ping must carry the dropped late message, got:\n${ping.text}`,
    );
  } finally {
    hostB.dispose();
  }
});

test("2067-30: Bug703 M2 — startup recovery keeps entry on list outage and retries with backoff; stale fallback retries failed lead ping until delivered", async () => {
  writeTeams();
  const lead = makeLead();
  const pendingPath = path.join(VS_HOME, CONTEXT_RESUME_PENDING_FILE);
  const mkPending = (deadId, createdAt = Date.now()) => ({
    deadId,
    turnId: `t-${deadId}`,
    where: { team: "vibesquad", lane: "bug-chaser" },
    title: `Worker-${deadId}`,
    cwd: LINKED_WT,
    worktreePath: LINKED_WT,
    profileName: "Implement",
    fromProvider: "claude",
    fromModel: "claude-opus-5-5",
    labels: {
      team: "vibesquad",
      lane: "bug-chaser",
      role: "worker",
      profile: "Implement",
      stakes: "normal",
      unit: "unit-2067-demo",
      job: "unit-2067-demo",
      "vs.parent": "rn-lead",
    },
    depth: 0,
    nextStep: "write unit tests",
    rawLast: HANDOFF_NOTE,
    originalPrompt: ORIG_PROMPT,
    createdAt,
  });

  // (a) Fresh entry + transient list failure (2 failures then healthy) -> kept and resumed via automatic backoff retry.
  const wA = makeWorker("rn-b703-m2-a", { archivedAt: new Date().toISOString() });
  writeFileSync(pendingPath, JSON.stringify({ "rn-b703-m2-a": mkPending("rn-b703-m2-a") }));
  let listAttemptsA = 0;
  const backendA = makeFakeBackend({
    agents: [lead, wA],
    onList: () => {
      listAttemptsA++;
      if (listAttemptsA <= 2) throw new Error("runner starting up");
    },
  });
  const hostA = await createRunnerHookHost(backendA, {
    startWatcher: false,
    deps: { contextResumeRecoveryRetryMs: 15, contextResumeRecoveryMaxRetryMs: 40 },
  });
  try {
    // Wait up to 2s for automatic backoff retries to complete.
    const deadline = Date.now() + 2000;
    while (backendA.created.length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(backendA.created.length, 1, "fresh entry must be retried and resumed once list recovers");
    assert.ok(listAttemptsA >= 3, `expected at least 3 list attempts, got ${listAttemptsA}`);
    assert.equal(JSON.parse(readFileSync(pendingPath, "utf8"))["rn-b703-m2-a"], undefined, "pending entry cleared after resume");
    const pingsA = backendA.sent.filter((m) => m.id === lead.id);
    assert.equal(pingsA.length, 1, "lead gets exactly one continuation ping");
    assert.ok(pingsA[0].text.includes(backendA.created[0].id));
  } finally {
    hostA.dispose();
  }

  // (b) Stale (> 30 min) entry: list fails once, then list recovers but lead ping fails once, then succeeds.
  const wB = makeWorker("rn-b703-m2-b", { archivedAt: new Date().toISOString() });
  const staleAt = Date.now() - CONTEXT_RESUME_PENDING_MAX_AGE_MS - 60_000;
  writeFileSync(pendingPath, JSON.stringify({ "rn-b703-m2-b": mkPending("rn-b703-m2-b", staleAt) }));
  let listAttemptsB = 0;
  let sendAttemptsB = 0;
  const backendB = makeFakeBackend({
    agents: [lead, wB],
    onList: () => {
      listAttemptsB++;
      if (listAttemptsB === 1) throw new Error("runner down");
    },
  });
  const origSendB = backendB.sendAgentPrompt.bind(backendB);
  backendB.sendAgentPrompt = async (id, text, opts) => {
    if (id === lead.id) {
      sendAttemptsB++;
      if (sendAttemptsB === 1) throw new Error("lead send temporarily unavailable");
    }
    return origSendB(id, text, opts);
  };
  const hostB = await createRunnerHookHost(backendB, {
    startWatcher: false,
    deps: { contextResumeRecoveryRetryMs: 15, contextResumeRecoveryMaxRetryMs: 40 },
  });
  try {
    const deadline = Date.now() + 2000;
    while (backendB.sent.filter((m) => m.id === lead.id).length === 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(backendB.created.length, 0, "stale entry must not spawn a successor");
    assert.ok(listAttemptsB >= 2, `expected list retry, got ${listAttemptsB}`);
    assert.equal(sendAttemptsB, 2, "lead ping must be retried after transient send failure");
    const pingsB = backendB.sent.filter((m) => m.id === lead.id);
    assert.equal(pingsB.length, 1, "lead must receive exactly one stale-pending fallback ping");
    assert.match(pingsB[0].text, /stale-pending/);
    assert.match(pingsB[0].text, /Done: updated app\.js and committed wip\./);
    assert.equal(backendB.agents.get("rn-b703-m2-b").labels["vs.auto-archived"], "1", "stale fallback must mark worker auto-archived");
    const doneB = readTeamLog().filter((e) => e.type === "done" && e.agent === "rn-b703-m2-b");
    assert.equal(doneB.length, 1, "retried stale fallback must write [done] digest exactly once");
    assert.equal(JSON.parse(readFileSync(pendingPath, "utf8"))["rn-b703-m2-b"], undefined, "pending entry cleared once fallback ping succeeds");
  } finally {
    hostB.dispose();
  }
});

// ---- 10. Bug707 review fixes: M1, M2, M3, L1-L3, L5, L6 ----

test("2067-31: Bug707 M1 — all sections at cap plus 5000-char late message keeps brief <= 32k and preserves end of 12k original prompt", () => {
  const promptEndMarker = "PROMPT_END_MUST_SURVIVE_BUG707_M1";
  const prompt12k = `${"P".repeat(12_000 - promptEndMarker.length)}${promptEndMarker}`;
  assert.equal(prompt12k.length, 12_000);
  const late5k = `LATE_START ${"L".repeat(4980)} LATE_END`;
  const brief = formatMidRunResumeBrief({
    mode: "context",
    deadId: "rn-b707-m1",
    fromFam: "claude",
    toFam: "claude",
    why: "finish remaining tests",
    worktreeCwd: LINKED_WT,
    branch: "unit-2067-demo",
    commits: `${"abc1234 commit line\n".repeat(200)}`,
    status: `${" M src/file-status-line.ts\n".repeat(200)}`,
    diffStat: `${" src/file-stat-line.ts | 10 +++++-----\n".repeat(200)}`,
    diff: `${"+const diffLine = 'x';\n".repeat(400)}`,
    lastReport: `REPORT_START\n${"progress line\n".repeat(400)}CONTINUE: finish tests`,
    originalPrompt: prompt12k,
    droppedInputs: [late5k],
  });
  assert.ok(brief.length <= MIDRUN_BRIEF_MAX_CHARS, `brief length ${brief.length} must be <= ${MIDRUN_BRIEF_MAX_CHARS}`);
  assert.ok(brief.includes(promptEndMarker), "end of 12,000-char original prompt must survive in finished brief");
  assert.ok(brief.includes("LATE_START") && brief.includes("LATE_END"), "late message head and tail must survive");
  assert.ok(brief.includes("CONTINUE: finish tests"), "handoff CONTINUE line must survive");
});

test("2067-32: Bug707 M2 — crash after label or after ping reloads safely without spawning or double-pinging; unarchived/auto-archived worker blocks create; unwritable pending file never double-pings in-process", async () => {
  writeTeams();
  const lead = makeLead();
  const pendingPath = path.join(VS_HOME, CONTEXT_RESUME_PENDING_FILE);
  const mkPending = (deadId) => ({
    deadId,
    turnId: `t-${deadId}`,
    where: { team: "vibesquad", lane: "bug-chaser" },
    title: `Worker-${deadId}`,
    cwd: LINKED_WT,
    worktreePath: LINKED_WT,
    profileName: "Implement",
    fromProvider: "claude",
    fromModel: "claude-opus-5-5",
    labels: {
      team: "vibesquad",
      lane: "bug-chaser",
      role: "worker",
      profile: "Implement",
      stakes: "normal",
      unit: "unit-2067-demo",
      job: "unit-2067-demo",
      "vs.parent": "rn-lead",
    },
    depth: 0,
    nextStep: "finish tests",
    rawLast: HANDOFF_NOTE,
    originalPrompt: ORIG_PROMPT,
    createdAt: Date.now(),
  });

  // (a) Crash right after setLabels(vs.auto-archived=1) (before ping completes): pendingFallbackReason must already be on disk,
  // and reload from disk must NOT spawn a successor (and must complete the 1 lead ping).
  const wA = makeWorker("rn-b707-m2-a", { archivedAt: new Date().toISOString() });
  writeFileSync(pendingPath, JSON.stringify({ "rn-b707-m2-a": mkPending("rn-b707-m2-a") }));
  let diskAtLabelWrite = null;
  const backendA1 = makeFakeBackend({ agents: [lead, wA], failCreate: true });
  const origUpdateA1 = backendA1.updateAgent.bind(backendA1);
  backendA1.updateAgent = async (id, patch) => {
    if (id === "rn-b707-m2-a" && patch?.labels?.["vs.auto-archived"] === "1") {
      diskAtLabelWrite = JSON.parse(readFileSync(pendingPath, "utf8"))["rn-b707-m2-a"];
    }
    return origUpdateA1(id, patch);
  };
  backendA1.sendAgentPrompt = async () => { throw new Error("simulated crash before ping"); };
  const hostA1 = await createRunnerHookHost(backendA1, {
    startWatcher: false,
    deps: { contextResumeRecoveryRetryMs: 60_000, contextResumeRecoveryMaxRetryMs: 60_000 },
  });
  try {
    await hostA1.dispose.recoverPendingContextResumes();
    assert.ok(diskAtLabelWrite?.pendingFallbackReason, "pendingFallbackReason must be persisted BEFORE setLabels");
  } finally {
    hostA1.dispose();
  }
  // Reload a fresh plugin host from the file on disk (now create would succeed if it tried!).
  const backendA2 = makeFakeBackend({ agents: [lead, backendA1.agents.get("rn-b707-m2-a")] });
  const hostA2 = await createRunnerHookHost(backendA2, { startWatcher: false });
  try {
    await hostA2.dispose.recoverPendingContextResumes();
    assert.equal(backendA2.created.length, 0, "reloaded host must NOT spawn a successor after fallback label was set");
    assert.equal(backendA2.sent.filter((m) => m.id === lead.id).length, 1, "reloaded host delivers the one lead ping");
  } finally {
    hostA2.dispose();
  }

  // (b) Crash right after lead ping (before record cleared): fallbackPingSent must be persisted right after ping,
  // and reload from disk must NOT spawn and must NOT ping lead a second time.
  const wB = makeWorker("rn-b707-m2-b", { archivedAt: new Date().toISOString() });
  writeFileSync(pendingPath, JSON.stringify({ "rn-b707-m2-b": mkPending("rn-b707-m2-b") }));
  const backendB1 = makeFakeBackend({ agents: [lead, wB], failCreate: true });
  // Make setLabels fail so fallback keeps the record after ping succeeds (simulating post-ping crash state).
  backendB1.updateAgent = async () => { throw new Error("label write failed"); };
  const hostB1 = await createRunnerHookHost(backendB1, {
    startWatcher: false,
    deps: { contextResumeRecoveryRetryMs: 60_000, contextResumeRecoveryMaxRetryMs: 60_000 },
  });
  try {
    await hostB1.dispose.recoverPendingContextResumes();
    assert.equal(backendB1.sent.filter((m) => m.id === lead.id).length, 1, "first host sent 1 lead ping");
    const onDisk = JSON.parse(readFileSync(pendingPath, "utf8"))["rn-b707-m2-b"];
    assert.equal(onDisk?.fallbackPingSent, true, "fallbackPingSent must be persisted on disk after ping");
  } finally {
    hostB1.dispose();
  }
  // Reload from disk with healthy backend: must set label, clear record, NOT spawn, NOT ping lead again.
  const backendB2 = makeFakeBackend({ agents: [lead, wB] });
  const hostB2 = await createRunnerHookHost(backendB2, { startWatcher: false });
  try {
    await hostB2.dispose.recoverPendingContextResumes();
    assert.equal(backendB2.created.length, 0, "reloaded host must NOT spawn after ping");
    assert.equal(backendB2.sent.filter((m) => m.id === lead.id).length, 0, "reloaded host must NOT ping lead a second time");
    assert.equal(backendB2.agents.get("rn-b707-m2-b").labels["vs.auto-archived"], "1");
    assert.equal(JSON.parse(readFileSync(pendingPath, "utf8"))["rn-b707-m2-b"], undefined);
  } finally {
    hostB2.dispose();
  }

  // (c) Recovery when dead worker already carries vs.auto-archived=1 (even without pendingFallbackReason on disk) -> never spawns.
  const wC = makeWorker("rn-b707-m2-c", { archivedAt: new Date().toISOString(), labels: { "vs.auto-archived": "1" } });
  writeFileSync(pendingPath, JSON.stringify({ "rn-b707-m2-c": mkPending("rn-b707-m2-c") }));
  const backendC = makeFakeBackend({ agents: [lead, wC] });
  const hostC = await createRunnerHookHost(backendC, { startWatcher: false });
  try {
    await hostC.dispose.recoverPendingContextResumes();
    assert.equal(backendC.created.length, 0, "worker with vs.auto-archived=1 means fallback taken: never spawn");
  } finally {
    hostC.dispose();
  }

  // (d) Pre-create check in finishArchivedContextResume: dead worker unarchived right after archive -> never spawns.
  const wD = makeWorker("rn-b707-m2-d");
  setGuardMarks({ "rn-b707-m2-d": { soft: new Date().toISOString() } });
  const backendD = makeFakeBackend({
    agents: [lead, wD],
    timelines: { "rn-b707-m2-d": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
    onArchive: (b, id) => {
      // Simulate someone unarchiving the worker before pre-create list runs.
      b.agents.get(id).archivedAt = null;
    },
  });
  const hostD = await createRunnerHookHost(backendD, { startWatcher: false });
  try {
    await hostD.emit("agent.turn_ended", { agent: wD, turnId: "t-m2-d", outcome: { kind: "completed" } });
    assert.equal(backendD.created.length, 0, "pre-create check must refuse spawn when dead worker is no longer archived");
  } finally {
    hostD.dispose();
  }

  // (e) Pending file write fails during fallback: within the same process, retries must NOT ping lead again.
  const wE = makeWorker("rn-b707-m2-e", { archivedAt: new Date().toISOString() });
  writeFileSync(pendingPath, JSON.stringify({ "rn-b707-m2-e": mkPending("rn-b707-m2-e") }));
  const blockerTmpDir = `${pendingPath}.${process.pid}.tmp`;
  mkdirSync(blockerTmpDir, { recursive: true });
  const backendE = makeFakeBackend({ agents: [lead, wE], failCreate: true });
  backendE.updateAgent = async () => { throw new Error("label write still failing"); };
  const hostE = await createRunnerHookHost(backendE, {
    startWatcher: false,
    deps: { contextResumeRecoveryRetryMs: 60_000, contextResumeRecoveryMaxRetryMs: 60_000 },
  });
  try {
    await hostE.dispose.recoverPendingContextResumes();
    await hostE.dispose.recoverPendingContextResumes();
    assert.equal(backendE.sent.filter((m) => m.id === lead.id).length, 1, "unwritable pending file must not cause duplicate lead pings in-process");
  } finally {
    hostE.dispose();
    try { rmSync(blockerTmpDir, { recursive: true, force: true }); } catch {}
  }
});

test("2067-33: Bug707 M3 — missing agent or 404 label stops retrying; fallback retry cap removes entry; recovery reads agent list once per run", async () => {
  writeTeams();
  const lead = makeLead();
  const pendingPath = path.join(VS_HOME, CONTEXT_RESUME_PENDING_FILE);
  const mkPending = (deadId, extra = {}) => ({
    deadId,
    turnId: `t-${deadId}`,
    where: { team: "vibesquad", lane: "bug-chaser" },
    title: `Worker-${deadId}`,
    cwd: LINKED_WT,
    worktreePath: LINKED_WT,
    profileName: "Implement",
    fromProvider: "claude",
    fromModel: "claude-opus-5-5",
    labels: {
      team: "vibesquad",
      lane: "bug-chaser",
      role: "worker",
      profile: "Implement",
      stakes: "normal",
      unit: "unit-2067-demo",
      job: "unit-2067-demo",
      "vs.parent": "rn-lead",
    },
    depth: 0,
    nextStep: "finish tests",
    rawLast: HANDOFF_NOTE,
    originalPrompt: ORIG_PROMPT,
    createdAt: Date.now() - CONTEXT_RESUME_PENDING_MAX_AGE_MS - 60_000,
    ...extra,
  });

  // (a) Agent absent from successful list -> counts as label done, does not call updateAgent, clears entry immediately.
  writeFileSync(pendingPath, JSON.stringify({ "rn-b707-m3-gone": mkPending("rn-b707-m3-gone") }));
  let labelCallsA = 0;
  const backendA = makeFakeBackend({ agents: [lead] }); // dead worker is absent!
  backendA.updateAgent = async () => {
    labelCallsA++;
    throw Object.assign(new Error("no such agent"), { status: 404 });
  };
  const hostA = await createRunnerHookHost(backendA, {
    startWatcher: false,
    deps: { contextResumeRecoveryRetryMs: 15, contextResumeRecoveryMaxRetryMs: 30 },
  });
  try {
    await hostA.dispose.recoverPendingContextResumes();
    assert.equal(labelCallsA, 0, "missing agent absent from list must count as label done without calling setLabels");
    assert.equal(backendA.sent.filter((m) => m.id === lead.id).length, 1, "lead still gets 1 fallback ping");
    assert.equal(JSON.parse(readFileSync(pendingPath, "utf8"))["rn-b707-m3-gone"], undefined, "entry cleared immediately");
  } finally {
    hostA.dispose();
  }

  // (b) Agent present in list, but setLabels returns 404 -> counts as label done, clears entry.
  const wB = makeWorker("rn-b707-m3-404", { archivedAt: new Date().toISOString() });
  writeFileSync(pendingPath, JSON.stringify({ "rn-b707-m3-404": mkPending("rn-b707-m3-404") }));
  const backendB = makeFakeBackend({ agents: [lead, wB] });
  backendB.updateAgent = async () => {
    throw Object.assign(new Error("404 agent not found"), { status: 404 });
  };
  const hostB = await createRunnerHookHost(backendB, {
    startWatcher: false,
    deps: { contextResumeRecoveryRetryMs: 15, contextResumeRecoveryMaxRetryMs: 30 },
  });
  try {
    await hostB.dispose.recoverPendingContextResumes();
    assert.equal(backendB.sent.filter((m) => m.id === lead.id).length, 1);
    assert.equal(JSON.parse(readFileSync(pendingPath, "utf8"))["rn-b707-m3-404"], undefined, "404 on label write must count as label done and clear entry");
  } finally {
    hostB.dispose();
  }

  // (c) Persistent lead send failure hits fallback attempt cap -> removes entry and stops retrying.
  const wC = makeWorker("rn-b707-m3-cap", { archivedAt: new Date().toISOString() });
  writeFileSync(pendingPath, JSON.stringify({ "rn-b707-m3-cap": mkPending("rn-b707-m3-cap") }));
  let sendTriesC = 0;
  const backendC = makeFakeBackend({ agents: [lead, wC] });
  backendC.sendAgentPrompt = async () => {
    sendTriesC++;
    throw new Error("permanent send outage");
  };
  const hostC = await createRunnerHookHost(backendC, {
    startWatcher: false,
    deps: { contextResumeRecoveryRetryMs: 15, contextResumeRecoveryMaxRetryMs: 25, contextResumeFallbackMaxAttempts: 3 },
  });
  try {
    const deadline = Date.now() + 2000;
    while (JSON.parse(readFileSync(pendingPath, "utf8"))["rn-b707-m3-cap"] && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(JSON.parse(readFileSync(pendingPath, "utf8"))["rn-b707-m3-cap"], undefined, "fallback retry cap must remove pending entry");
    assert.equal(sendTriesC, 3, "must stop after exactly maxAttempts (3) retries");
  } finally {
    hostC.dispose();
  }

  // (d) Three stale entries in one recovery run -> listAgents called ONCE for the whole recovery loop (not 3 times).
  const wD1 = makeWorker("rn-b707-m3-d1", { archivedAt: new Date().toISOString() });
  const wD2 = makeWorker("rn-b707-m3-d2", { archivedAt: new Date().toISOString() });
  const wD3 = makeWorker("rn-b707-m3-d3", { archivedAt: new Date().toISOString() });
  writeFileSync(pendingPath, JSON.stringify({
    "rn-b707-m3-d1": mkPending("rn-b707-m3-d1"),
    "rn-b707-m3-d2": mkPending("rn-b707-m3-d2"),
    "rn-b707-m3-d3": mkPending("rn-b707-m3-d3"),
  }));
  let listCallsD = 0;
  const backendD = makeFakeBackend({
    agents: [lead, wD1, wD2, wD3],
    onList: () => { listCallsD++; },
  });
  const hostD = await createRunnerHookHost(backendD, { startWatcher: false });
  try {
    await hostD.dispose.recoverPendingContextResumes();
    assert.equal(listCallsD, 1, `expected 1 list call for 3 stale entries, got ${listCallsD}`);
    assert.equal(backendD.sent.filter((m) => m.id === lead.id).length, 3);
  } finally {
    hostD.dispose();
  }
});

test("2067-34: Bug707 L1/L2/L3/L5/L6 — no timer cancel, skip server pings/bg wakes, fresh tail check blocks, forward late msg to existing successor without serverPing (and lead fallback)", async () => {
  writeTeams();
  const lead = makeLead();
  const pendingPath = path.join(VS_HOME, CONTEXT_RESUME_PENDING_FILE);

  // (a) L2: serverPing and bg-wake user_messages after wrap-up are ignored (neither block resume nor leak into brief).
  const wL2 = makeWorker("rn-b707-l2");
  setGuardMarks({ "rn-b707-l2": { soft: new Date().toISOString() } });
  const tlL2 = [
    ...mkTimeline(ORIG_PROMPT, HANDOFF_NOTE),
    { seqStart: 4, seqEnd: 4, item: { type: "user_message", text: "SERVER_PING_IGNORE_ME", serverPing: true } },
    { seqStart: 5, seqEnd: 5, item: { type: "user_message", text: "BG_WAKE_IGNORE_ME", origin: "bg-wake" } },
  ];
  const backendL2 = makeFakeBackend({ agents: [lead, wL2], timelines: { "rn-b707-l2": tlL2 } });
  const hostL2 = await createRunnerHookHost(backendL2, { startWatcher: false });
  try {
    await hostL2.emit("agent.turn_ended", { agent: wL2, turnId: "t-l2", outcome: { kind: "completed" } });
    assert.equal(backendL2.created.length, 1, "server pings and bg wakes must not block auto-resume");
    assert.ok(!backendL2.created[0].prompt.includes("SERVER_PING_IGNORE_ME"), "server ping must not be carried as late message");
    assert.ok(!backendL2.created[0].prompt.includes("BG_WAKE_IGNORE_ME"), "bg wake must not be carried as late message");
  } finally {
    hostL2.dispose();
  }

  // (b) L6: real user_message already after wrap-up blocks resume.
  const wBlock = makeWorker("rn-b707-l6-block");
  setGuardMarks({ "rn-b707-l6-block": { soft: new Date().toISOString() } });
  const tlBlock = [
    ...mkTimeline(ORIG_PROMPT, HANDOFF_NOTE),
    { seqStart: 4, seqEnd: 4, item: { type: "user_message", text: "Wait, do one more thing", senderId: lead.id } },
  ];
  const backendBlock = makeFakeBackend({ agents: [lead, wBlock], timelines: { "rn-b707-l6-block": tlBlock } });
  const hostBlock = await createRunnerHookHost(backendBlock, { startWatcher: false });
  try {
    await hostBlock.emit("agent.turn_ended", { agent: wBlock, turnId: "t-l6-b", outcome: { kind: "completed" } });
    assert.equal(backendBlock.created.length, 0, "user_message after wrap-up must block resume");
    assert.equal(backendBlock.archived.length, 0, "must not archive when user_message after wrap-up exists");
  } finally {
    hostBlock.dispose();
  }

  // (c) L3: a newer assistant_message appears before the fresh check -> fresh tail re-read aborts resume.
  const wL3 = makeWorker("rn-b707-l3");
  setGuardMarks({ "rn-b707-l3": { soft: new Date().toISOString() } });
  const tlL3 = mkTimeline(ORIG_PROMPT, HANDOFF_NOTE);
  let getCallsL3 = 0;
  const backendL3 = makeFakeBackend({ agents: [lead, wL3], timelines: { "rn-b707-l3": tlL3 } });
  const origGetL3 = backendL3.getAgent.bind(backendL3);
  backendL3.getAgent = async (id) => {
    if (id === "rn-b707-l3") {
      getCallsL3++;
      // Second getAgent is the fresh check after gatherWorktreeResumeState: simulate a newer turn having completed.
      if (getCallsL3 === 2) {
        tlL3.push({ seqStart: 4, seqEnd: 4, item: { type: "assistant_message", text: "PASS: actually finished everything!" }, turnEnd: true });
      }
    }
    return origGetL3(id);
  };
  const hostL3 = await createRunnerHookHost(backendL3, { startWatcher: false });
  try {
    await hostL3.emit("agent.turn_ended", { agent: wL3, turnId: "t-l3", outcome: { kind: "completed" } });
    assert.equal(backendL3.created.length, 0, "newer assistant_message at fresh check must block resume");
    assert.equal(backendL3.archived.length, 0, "must not archive when last assistant message changed");
  } finally {
    hostL3.dispose();
  }

  // (d) L5 + L6: late message in real window between fresh check and archive + existing successor -> forwarded WITHOUT serverPing: true.
  const lateMsg = "Late follow-up for successor";
  const wFwd = makeWorker("rn-b707-l5-fwd");
  setGuardMarks({ "rn-b707-l5-fwd": { soft: new Date().toISOString() } });
  const tlFwd = mkTimeline(ORIG_PROMPT, HANDOFF_NOTE);
  const backendFwd = makeFakeBackend({
    agents: [lead, wFwd],
    timelines: { "rn-b707-l5-fwd": tlFwd },
    onArchive: (b) => {
      tlFwd.push({ seqStart: 4, seqEnd: 4, item: { type: "user_message", text: lateMsg, senderId: lead.id } });
      b.agents.set("rn-existing-l5", makeWorker("rn-existing-l5", { status: "running", labels: { [RESPAWN_OF_LABEL]: "rn-b707-l5-fwd" } }));
    },
  });
  const hostFwd = await createRunnerHookHost(backendFwd, { startWatcher: false });
  try {
    await hostFwd.emit("agent.turn_ended", { agent: wFwd, turnId: "t-l5-1", outcome: { kind: "completed" } });
    assert.equal(backendFwd.created.length, 0, "must not spawn duplicate when successor exists");
    const fwdCall = backendFwd.sent.find((m) => m.id === "rn-existing-l5");
    assert.ok(fwdCall && fwdCall.text.includes(lateMsg), "late message must be forwarded to existing successor");
    assert.notEqual(fwdCall.opts?.serverPing, true, "forwarded late message must NOT be marked as serverPing");
  } finally {
    hostFwd.dispose();
  }

  // (e) L6: forwarding to existing successor fails -> lead receives fallback ping with the late message.
  const wFwdFail = makeWorker("rn-b707-l5-fail");
  setGuardMarks({ "rn-b707-l5-fail": { soft: new Date().toISOString() } });
  const tlFwdFail = mkTimeline(ORIG_PROMPT, HANDOFF_NOTE);
  const backendFwdFail = makeFakeBackend({
    agents: [lead, wFwdFail],
    timelines: { "rn-b707-l5-fail": tlFwdFail },
    onArchive: (b) => {
      tlFwdFail.push({ seqStart: 4, seqEnd: 4, item: { type: "user_message", text: lateMsg, senderId: lead.id } });
      b.agents.set("rn-existing-fail", makeWorker("rn-existing-fail", { status: "running", labels: { [RESPAWN_OF_LABEL]: "rn-b707-l5-fail" } }));
    },
  });
  const origSendFail = backendFwdFail.sendAgentPrompt.bind(backendFwdFail);
  backendFwdFail.sendAgentPrompt = async (id, text, opts) => {
    if (id === "rn-existing-fail") throw new Error("successor unreachable");
    return origSendFail(id, text, opts);
  };
  const hostFwdFail = await createRunnerHookHost(backendFwdFail, { startWatcher: false });
  try {
    await hostFwdFail.emit("agent.turn_ended", { agent: wFwdFail, turnId: "t-l5-2", outcome: { kind: "completed" } });
    const leadPing = backendFwdFail.sent.find((m) => m.id === lead.id);
    assert.ok(leadPing && leadPing.text.includes(lateMsg), "lead must receive late message when forwarding to existing successor fails");
  } finally {
    hostFwdFail.dispose();
  }

  // (f) L1: recovery run that succeeds on entry A must NOT cancel retry timer scheduled by another path for entry B.
  const wL1A = makeWorker("rn-b707-l1-a", { archivedAt: new Date().toISOString() });
  const wL1B = makeWorker("rn-b707-l1-b");
  setGuardMarks({ "rn-b707-l1-b": { soft: new Date().toISOString() } });
  writeFileSync(pendingPath, JSON.stringify({
    "rn-b707-l1-a": {
      deadId: "rn-b707-l1-a",
      turnId: "t-l1-a",
      where: { team: "vibesquad", lane: "bug-chaser" },
      title: "Worker-rn-b707-l1-a",
      cwd: LINKED_WT,
      worktreePath: LINKED_WT,
      profileName: "Implement",
      fromProvider: "claude",
      fromModel: "claude-opus-5-5",
      labels: { team: "vibesquad", lane: "bug-chaser", role: "worker", profile: "Implement", "vs.parent": "rn-lead" },
      depth: 0,
      nextStep: "finish",
      rawLast: HANDOFF_NOTE,
      originalPrompt: ORIG_PROMPT,
      createdAt: Date.now() - CONTEXT_RESUME_PENDING_MAX_AGE_MS - 60_000,
    },
  }));
  let failLeadB = true;
  let triggeredB = false;
  let hostL1 = null;
  const backendL1 = makeFakeBackend({
    agents: [lead, wL1A, wL1B],
    timelines: { "rn-b707-l1-b": mkTimeline(ORIG_PROMPT, HANDOFF_NOTE) },
    failCreate: true,
  });
  const origSendL1 = backendL1.sendAgentPrompt.bind(backendL1);
  backendL1.sendAgentPrompt = async (id, text, opts) => {
    if (id === lead.id && text.includes("rn-b707-l1-a") && !triggeredB) {
      triggeredB = true;
      // While recovery of A is finishing, path B fails create + fails lead ping, writing B to pending file and scheduling retry timer.
      await hostL1.emit("agent.turn_ended", { agent: wL1B, turnId: "t-l1-b", outcome: { kind: "completed" } });
      failLeadB = false; // next retry should succeed!
    }
    if (id === lead.id && text.includes("rn-b707-l1-b") && failLeadB) {
      throw new Error("transient lead outage for B");
    }
    return origSendL1(id, text, opts);
  };
  hostL1 = await createRunnerHookHost(backendL1, {
    startWatcher: false,
    deps: { contextResumeRecoveryRetryMs: 20, contextResumeRecoveryMaxRetryMs: 40 },
  });
  try {
    const deadline = Date.now() + 2000;
    while (!backendL1.sent.some((m) => m.id === lead.id && m.text.includes("rn-b707-l1-b")) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.ok(
      backendL1.sent.some((m) => m.id === lead.id && m.text.includes("rn-b707-l1-b")),
      "recovery of A must NOT cancel retry timer scheduled by concurrent fallback for B",
    );
  } finally {
    hostL1.dispose();
  }
});
