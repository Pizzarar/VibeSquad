// Rework hub-worker-no-wrap: VS never messages workers about context size, never compacts workers,
// and has no CONTINUE: auto-resume handler. Drives the real Runner + HTTP server + RunnerClient +
// RunnerBackend + startRunnerLifecycle + startTokenWatcher with a controllable fake adapter.
import "./setup/hermetic.mjs";
import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { poolIds } from "../server/headroom-spill.mjs";
import { budget } from "./helpers/load-budget.mjs";

const tmpDirs = [];
const runners = [];
const servers = [];
const track = (r) => { runners.push(r); return r; };
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), "vs-wnw-")); tmpDirs.push(d); return d; };

const VS_HOME = tmp();
const ROOT = tmp();
const CWD = path.join(tmp(), "VibeSquad");
mkdirSync(CWD, { recursive: true });
mkdirSync(path.join(VS_HOME, "teams", "vibesquad"), { recursive: true });
process.env.VIBESQUAD_HOME = VS_HOME;
process.env.VIBESQUAD_ROOT = ROOT;

writeFileSync(
  path.join(VS_HOME, "teams.json"),
  JSON.stringify({
    teams: [{ id: "vibesquad", name: "VibeSquad", studioEnabled: true, paths: ["VibeSquad"], lanes: [{ id: "hub", name: "Hub", paths: ["VibeSquad"] }] }],
  }),
);
writeFileSync(
  path.join(ROOT, "teams.json"),
  JSON.stringify({
    teams: [{ id: "vibesquad", name: "VibeSquad", studioEnabled: true, paths: ["VibeSquad"], lanes: [{ id: "hub", name: "Hub", paths: ["VibeSquad"] }] }],
  }),
);

const { Runner } = await import("../runner/runner.mjs");
const { createServer, writeDiscovery } = await import("../runner/server.mjs");
const { RunnerClient } = await import("../server/backend/runner-client.mjs");
const { RunnerBackend } = await import("../server/backend/runner-backend.mjs");
const { startRunnerLifecycle, stopRunnerLifecycle } = await import("../server/backend/runner-lifecycle.mjs");
const { startTokenWatcher } = await import("../server/token-watch.mjs");
const { createWorkerContextGuard, workerGuardMarksPath } = await import("../server/worker-context-guard.mjs");

test.after(() => {
  for (const s of servers) { try { s.close(); s.closeAllConnections?.(); } catch {} }
  for (const r of runners) { try { r.closeRosterWatch?.(); r.shutdown?.(); } catch {} }
  for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} }
});

const settle = (ms = 120) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 6000, what = "condition") => {
  const end = Date.now() + budget(ms);
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
};

function readTeamLog() {
  const f = path.join(VS_HOME, "teams", "vibesquad", "log.jsonl");
  if (!existsSync(f)) return [];
  return readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

function fakeProvider({ onSend } = {}) {
  const procs = new Map();
  const textsById = new Map();
  const adapter = {
    canPark: true,
    procs,
    textsById,
    textsOf: (id) => textsById.get(id) ?? [],
    start({ id, emit, onExit }) {
      const rec = { id, emit, onExit, texts: [], killed: false };
      procs.set(id, rec);
      emit("session", { sessionId: `S-${id}` });
      return {
        send(text, opts) {
          if (opts?.steerOnly) {
            rec.texts.push({ steerOnly: true, text });
            const list = textsById.get(id) ?? [];
            list.push({ steerOnly: true, text });
            textsById.set(id, list);
            return true;
          }
          rec.texts.push(text);
          const list = textsById.get(id) ?? [];
          list.push(text);
          textsById.set(id, list);
          emit("status", { status: "running" });
          if (onSend) {
            onSend({ id, text, emit, rec });
            return;
          }
          emit("output", { text: `ok:${text}` });
          emit("turn_done", {});
          emit("status", { status: "idle" });
        },
        steerable: () => true,
        cancel() {},
        kill() { rec.killed = true; },
      };
    },
  };
  return adapter;
}

async function bootHarness({ onSend } = {}) {
  const adapters = {
    claude: fakeProvider({ onSend: onSend ? (ctx) => onSend({ ...ctx, provider: "claude" }) : undefined }),
    "antigravity-cli": fakeProvider({ onSend: onSend ? (ctx) => onSend({ ...ctx, provider: "antigravity-cli" }) : undefined }),
    codex: fakeProvider({ onSend: onSend ? (ctx) => onSend({ ...ctx, provider: "codex" }) : undefined }),
    grok: fakeProvider({ onSend: onSend ? (ctx) => onSend({ ...ctx, provider: "grok" }) : undefined }),
    opencode: fakeProvider({ onSend: onSend ? (ctx) => onSend({ ...ctx, provider: "opencode" }) : undefined }),
  };
  const runner = track(new Runner({ dir: tmp(), adapters, parkGraceMs: 60_000, maxLive: 32 }));
  const server = createServer(runner, { token: "t" });
  servers.push(server);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const discHome = tmp();
  writeDiscovery(discHome, { port: server.address().port, token: "t" });

  async function startServerSide() {
    const backend = new RunnerBackend({ client: new RunnerClient({ home: discHome }), rootDir: ROOT, lanes: () => new Set(["hub"]) });
    const lifecycle = await startRunnerLifecycle({
      runner: backend,
      startWatcher: false,
      deps: { usageProviders: poolIds().map((id) => ({ id, usedPct: 0 })) },
    });
    const tw = startTokenWatcher({
      runner: backend,
      rootDir: ROOT,
      baseHome: VS_HOME,
      isAsleep: () => false,
    });
    // Wait for the initial SSE stream + roster seed before tests create workers,
    // so a late seedRoster cannot observe a mid-test usage count as a pre-existing baseline.
    await new Promise((resolve) => {
      const unsub = backend.subscribeEvents((ev) => {
        if (ev.kind === "connected") {
          unsub();
          resolve();
        }
      });
    });
    return {
      backend,
      lifecycle,
      tw,
      async stop() {
        tw.stop();
        await stopRunnerLifecycle();
      },
    };
  }

  const side = await startServerSide();
  return {
    runner,
    server,
    adapters,
    discHome,
    side,
    startServerSide,
    async close() {
      await side.stop().catch(() => {});
      server.close();
      server.closeAllConnections?.();
    },
  };
}

const mkLead = (runner, title = "★ Hub1") =>
  runner.create({
    provider: "claude",
    model: "claude-opus-5-5",
    cwd: CWD,
    prompt: "standby",
    meta: { title, labels: { role: "lead", team: "vibesquad", lane: "hub", ord: "1" } },
  });

const mkWorker = (runner, leadId, provider, model, title, prompt = "work", extra = {}) => {
  const { labels: extraLabels, ...rest } = extra;
  return runner.create({
    provider,
    model,
    cwd: CWD,
    prompt,
    meta: {
      title,
      labels: { role: "worker", team: "vibesquad", lane: "hub", "vs.parent": leadId, profile: "Implement - Test", ...(extraLabels ?? {}) },
      ...rest,
    },
  });
};

test("items 1-3: crossing soft and hard mid-turn with a long foreground tool sends zero messages to worker or lead and never compacts at turn end", async () => {
  let held = {};
  const h = await bootHarness({
    onSend({ id, text, emit, rec }) {
      if (text === "standby") {
        emit("output", { text: "ready" });
        emit("turn_done", {});
        emit("status", { status: "idle" });
        return;
      }
      held[id] = { emit, rec };
      emit("tool", { phase: "call", id: "t1", name: "bash", kind: "execute", input: { command: "npm test" } });
    },
  });
  try {
    const runningSeen = new Set();
    const unsubRunning = h.side.backend.subscribeEvents((ev) => {
      if (ev.kind === "agent" && ev.agent?.status === "running") runningSeen.add(ev.agent.id);
    });
    const leadId = mkLead(h.runner);
    const claudeId = mkWorker(h.runner, leadId, "claude", "claude-sonnet-5-5", "W-claude");
    const gemId = mkWorker(h.runner, leadId, "antigravity-cli", "gemini-4-neon", "W-gem");
    const codexId = mkWorker(h.runner, leadId, "codex", "gpt-5.4", "W-codex");
    const grokId = mkWorker(h.runner, leadId, "grok", "grok-4", "W-grok");
    const ocId = mkWorker(h.runner, leadId, "opencode", "opencode/qwen", "W-oc");
    const revId = mkWorker(h.runner, leadId, "antigravity-cli", "gemini-4-neon", "W-rev", "work", { labels: { profile: "Review - Gemini" } });
    const digId = mkWorker(h.runner, leadId, "antigravity-cli", "gemini-4-neon", "W-dig", "work", { labels: { role: "digest", digestFor: "rn-other" } });
    const workerIds = [claudeId, gemId, codexId, grokId, ocId, revId, digId];

    await until(() => workerIds.every((id) => held[id]), 6000, "workers running in adapter");
    await until(() => workerIds.every((id) => runningSeen.has(id)), 6000, "workers seen running by backend");
    unsubRunning();
    await settle(50);

    // Cross WIP (120k), soft (150k), hard (250k), and beyond mid-turn while foreground tool is open.
    // Wait for each threshold's metric line so consecutive emissions are not coalesced while busy.
    const stages = [
      [125_000, "wip"],
      [160_000, "soft"],
      [260_000, "hard"],
    ];
    for (const [tokens, stage] of stages) {
      for (const id of workerIds) {
        held[id].emit("usage", { contextTokens: tokens });
      }
      await until(() => {
        const metrics = readTeamLog().filter((e) => e.type === "metric" && String(e.text ?? "").startsWith(`worker-context ${stage} `));
        return workerIds.every((id) => metrics.some((m) => m.agent === id));
      }, 6000, `all workers logged ${stage} metric`);
    }
    for (const id of workerIds) {
      held[id].emit("usage", { contextTokens: 410_000 });
    }
    await settle(80);

    // End turns cleanly (tool finishes, turn_done, idle).
    for (const id of workerIds) {
      held[id].emit("tool", { phase: "result", id: "t1", isError: false });
      held[id].emit("output", { text: "PASS: all done" });
      held[id].emit("turn_done", {});
      held[id].emit("status", { status: "idle" });
    }
    await settle(250);

    // Zero extra messages to any worker (no WIP nudge, no wrap-up, no CONTINUE, no /compact at turn end).
    assert.deepEqual(h.adapters.claude.textsOf(claudeId), ["work"]);
    assert.deepEqual(h.adapters["antigravity-cli"].textsOf(gemId), ["work"]);
    assert.deepEqual(h.adapters.codex.textsOf(codexId), ["work"]);
    assert.deepEqual(h.adapters.grok.textsOf(grokId), ["work"]);
    assert.deepEqual(h.adapters.opencode.textsOf(ocId), ["work"]);
    assert.deepEqual(h.adapters["antigravity-cli"].textsOf(revId), ["work"]);
    assert.deepEqual(h.adapters["antigravity-cli"].textsOf(digId), ["work"]);

    // Zero messages to lead about size / wrapping / respawn.
    const leadTexts = h.adapters.claude.textsOf(leadId);
    assert.deepEqual(leadTexts, ["standby"]);

    // Size metrics ARE written to the team log.
    const metrics = readTeamLog().filter((e) => e.type === "metric" && String(e.text ?? "").startsWith("worker-context "));
    for (const id of workerIds) {
      const own = metrics.filter((m) => m.agent === id).map((m) => m.text);
      assert.ok(own.some((t) => t.startsWith(`worker-context wip ${id} `)), `${id} logged wip metric`);
      assert.ok(own.some((t) => t.startsWith(`worker-context soft ${id} `)), `${id} logged soft metric`);
      assert.ok(own.some((t) => t.startsWith(`worker-context hard ${id} `)), `${id} logged hard metric`);
    }
  } finally {
    await h.close();
  }
});

test("context-full error reaches lead recovery exactly once across all providers", async () => {
  const cases = [
    ["claude", "claude-sonnet-5-5", "Prompt is too long", "error_during_execution"],
    ["codex", "gpt-5.4", "Your input exceeds the context window of this model", undefined],
    ["opencode", "opencode/qwen", "context_length_exceeded: maximum context length is 200000 tokens", undefined],
    ["antigravity-cli", "gemini-4-neon", "The input token count exceeds the maximum number of tokens allowed", undefined],
    ["grok", "grok-4", "maximum context length exceeded", undefined],
  ];
  const errByProvider = new Map(cases.map(([provider, _m, message, subtype]) => [provider, { message, subtype }]));
  const h = await bootHarness({
    onSend({ provider, text, emit }) {
      const spec = errByProvider.get(provider);
      if (spec && text === "overflow") {
        emit("error", { message: spec.message, ...(spec.subtype ? { subtype: spec.subtype } : {}) });
        emit("turn_done", {});
        emit("status", { status: "idle" });
        return;
      }
      emit("output", { text: "ok" });
      emit("turn_done", {});
      emit("status", { status: "idle" });
    },
  });
  try {
    const leadId = mkLead(h.runner, "★ Hub5");
    const ids = [];
    for (const [provider, model, message] of cases) {
      const id = mkWorker(h.runner, leadId, provider, model, `W-ovf-${provider}`, "overflow");
      ids.push({ id, provider, message });
    }

    await until(() => {
      const blockers = readTeamLog().filter((e) => e.type === "blocker");
      return ids.every((c) => blockers.some((b) => b.agent === c.id));
    }, 6000, "all context-full blockers logged");
    await settle(250);

    const blockers = readTeamLog().filter((e) => e.type === "blocker");
    for (const c of ids) {
      const mine = blockers.filter((b) => b.agent === c.id);
      assert.equal(mine.length, 1, `${c.provider}: expected exactly 1 blocker, got ${mine.length}`);
      assert.match(mine[0].text, /FAIL worker turn failed:/);
      assert.ok(mine[0].text.includes(c.message.slice(0, 40)), `${c.provider}: blocker includes error text`);
      const fetched = (await h.side.backend.fetchAgent(c.id)).agent;
      assert.ok(fetched.labels?.["vs.err-relayed"], `${c.provider}: vs.err-relayed stamped`);
      assert.deepEqual(h.adapters[c.provider].textsOf(c.id), ["overflow"], `${c.provider}: no spurious retry`);
    }
  } finally {
    await h.close();
  }
});

test("old worker-context-guard.json rows, old resume labels, and CONTINUE: message do nothing", async () => {
  const f = workerGuardMarksPath(VS_HOME);
  const h = await bootHarness({
    onSend({ text, emit }) {
      if (text === "finish-continue") {
        emit("output", { text: "Done step 1.\nCONTINUE: finish step 2" });
        emit("turn_done", {});
        emit("status", { status: "idle" });
        return;
      }
      emit("output", { text: "ready" });
      emit("turn_done", {});
      emit("status", { status: "idle" });
    },
  });
  try {
    const leadId = mkLead(h.runner, "★ HubLegacy");
    const wId = mkWorker(h.runner, leadId, "claude", "claude-sonnet-5-5", "W-legacy", "ready", {
      labels: { "vs.resume": "context", "vs.resume-depth": "1" },
    });
    await until(() => h.runner.status(wId).status === "idle", 6000, "worker ready");
    await settle(100);

    // Mark the actual worker id in worker-context-guard.json and really restart the server side.
    writeFileSync(f, JSON.stringify({ [wId]: { soft: new Date().toISOString() } }));
    await h.side.stop();
    const restarted = await h.startServerSide();
    h.side = restarted;
    const g = createWorkerContextGuard({ baseHome: VS_HOME, log: () => {} });
    assert.ok(g.marks[wId]?.soft, "legacy soft mark persisted for the right worker");

    const before = (await restarted.backend.fetchAgent(wId)).agent;
    assert.equal(before.labels?.role, "worker", "worker role label preserved");
    assert.equal(before.labels?.team, "vibesquad", "worker team label preserved");
    assert.equal(before.labels?.["vs.resume"], "context", "legacy vs.resume label preserved");
    assert.equal(before.labels?.["vs.resume-depth"], "1", "legacy vs.resume-depth label preserved");

    await restarted.backend.sendAgentPrompt(wId, "finish-continue");
    await until(() => h.runner.status(wId).status === "idle", 6000, "worker finished after restart");
    await settle(200);
    // Worker is NOT respawned or sent any extra message; check archived agents too for any successor.
    const allAgents = await restarted.backend.listAgents({ filter: { includeArchived: true } });
    assert.equal(allAgents.filter((a) => a.labels?.respawnOf === wId).length, 0, "no successor spawned for CONTINUE:");
    assert.deepEqual(h.adapters.claude.textsOf(wId), ["ready", "finish-continue"]);
  } finally {
    await h.close();
  }
});

test("H1: runner recovery drops legacy queued/owed worker size notices (never drops owner or unrelated messages)", async () => {
  const notices = [
    "W-a (rn-wa) at 151k: wrapping; VS will continue the work itself if it ends with CONTINUE:.",
    "W-b (rn-wb) at 151k: wrapping; spawn a fresh worker from its final note.",
    "W-c (rn-wc) at 151k: wrap-up nudge not delivered (idle); spawn a fresh worker from its final note.",
    "W-d (rn-wd) at 251k and still running: respawn fresh now. VS will not cancel it; you decide.\n\nIts last message:\nworking",
  ];
  const unrelatedServer = "W-e (rn-we) at 251k: note from coordinator about test count.";
  const agentsDir = tmp();
  const delivered = new Map();
  const runner = track(new Runner({
    dir: agentsDir,
    maxLive: 8,
    adapters: {
      fake: {
        canPark: false,
        start({ id }) {
          return {
            send(text) {
              const list = delivered.get(id) ?? [];
              list.push(text);
              delivered.set(id, list);
            },
            kill() {},
          };
        },
      },
    },
  }));
  const now = Date.now();
  const writeLog = (id, rows) => {
    writeFileSync(
      path.join(agentsDir, `${id}.jsonl`),
      rows.map((r) => JSON.stringify(r)).join("\n") + "\n",
    );
  };

  // Queued legacy notices alone: none should be recovered.
  notices.forEach((text, i) => {
    writeLog(`rn-h1-q-${i}`, [
      { seq: 1, ts: now - 3000, type: "created", provider: "fake", model: "m", cwd: CWD, meta: {} },
      { seq: 2, ts: now - 2000, type: "input", serverPing: true, owner: false, text },
      { seq: 3, ts: now - 1000, type: "status", status: "queued" },
    ]);
  });

  // Queued mix: legacy hard notice + unrelated server message -> only unrelated survives.
  writeLog("rn-h1-q-mix", [
    { seq: 1, ts: now - 4000, type: "created", provider: "fake", model: "m", cwd: CWD, meta: {} },
    { seq: 2, ts: now - 3000, type: "input", serverPing: true, text: notices[3] },
    { seq: 3, ts: now - 2000, type: "input", serverPing: true, text: unrelatedServer },
    { seq: 4, ts: now - 1000, type: "status", status: "queued" },
  ]);

  // Queued owner message quoting the exact 251k notice with NO sender mark -> MUST survive.
  writeLog("rn-h1-q-owner", [
    { seq: 1, ts: now - 3000, type: "created", provider: "fake", model: "m", cwd: CWD, meta: {} },
    { seq: 2, ts: now - 2000, type: "input", owner: true, text: notices[3] },
    { seq: 3, ts: now - 1000, type: "status", status: "queued" },
  ]);

  // Owed legacy notices (behind an open turn): dropped.
  notices.forEach((text, i) => {
    writeLog(`rn-h1-o-${i}`, [
      { seq: 1, ts: now - 3000, type: "created", provider: "fake", model: "m", cwd: CWD, meta: {} },
      { seq: 2, ts: now - 2000, type: "status", status: "running" },
      { seq: 3, ts: now - 1000, type: "input", owner: false, ownTurn: true, text },
    ]);
  });

  // Owed owner row quoting the exact 151k notice -> MUST survive.
  writeLog("rn-h1-o-owner", [
    { seq: 1, ts: now - 3000, type: "created", provider: "fake", model: "m", cwd: CWD, meta: {} },
    { seq: 2, ts: now - 2000, type: "status", status: "running" },
    { seq: 3, ts: now - 1000, type: "input", owner: true, ownTurn: true, text: notices[0] },
  ]);

  const recovered = runner.recoverQueued();
  for (let i = 0; i < notices.length; i++) {
    assert.ok(!recovered.includes(`rn-h1-q-${i}`), `queued legacy notice ${i} must be dropped`);
  }
  assert.ok(recovered.includes("rn-h1-q-mix"), "mixed queue with unrelated message must recover");
  assert.ok(recovered.includes("rn-h1-q-owner"), "owner row quoting legacy notice must recover");
  const mixTexts = (delivered.get("rn-h1-q-mix") ?? []).join("\n");
  assert.ok(!mixTexts.includes("respawn fresh now"), "legacy 251k notice must be stripped from mixed queue");
  assert.ok(mixTexts.includes(unrelatedServer), "unrelated server message must stay");
  const ownerTexts = (delivered.get("rn-h1-q-owner") ?? []).join("\n");
  assert.ok(ownerTexts.includes("respawn fresh now"), "owner quoting 251k notice must be delivered");

  for (let i = 0; i < notices.length; i++) {
    const owed = runner._owedOwn(`rn-h1-o-${i}`);
    assert.equal(owed.items.length, 0, `owed legacy notice ${i} must be dropped`);
    assert.equal(owed.deliverable, false, `owed legacy-only notice ${i} must not be deliverable`);
  }
  const owedOwner = runner._owedOwn("rn-h1-o-owner");
  assert.equal(owedOwner.items.length, 1, "owed owner row quoting 151k notice must survive");
  assert.equal(owedOwner.deliverable, true, "owed owner row must stay deliverable");
});

test("H2: startup releases archived stranded worker from legacy context-resume-pending.json so normal send wakes it", async () => {
  const h = await bootHarness();
  try {
    const leadId = mkLead(h.runner, "★ HubH2");
    const strandedId = mkWorker(h.runner, leadId, "claude", "claude-sonnet-5-5", "W-stranded", "work");
    const replacedId = mkWorker(h.runner, leadId, "claude", "claude-sonnet-5-5", "W-replaced", "work");
    const successorId = mkWorker(h.runner, leadId, "claude", "claude-sonnet-5-5", "W-successor", "work");
    await until(
      () => [leadId, strandedId, replacedId, successorId].every((id) => h.runner.status(id).status === "idle"),
      6000,
      "agents idle",
    );
    // Stamp respawnOf on successorId so replacedId has a successor.
    await h.side.backend.updateAgent(successorId, { labels: { respawnOf: replacedId } });
    // Archive both workers WITHOUT vs.auto-archived (simulating crash between archive and successor spawn).
    await h.side.backend.archiveAgent(strandedId);
    const liveWorkerId = (await h.side.backend.createAgent({
      config: { provider: "claude", model: "claude-sonnet-4-6", cwd: CWD, title: "W-live" },
      initialPrompt: "keep working",
      labels: { role: "worker", team: "vibesquad", lane: "hub", "vs.parent": leadId },
    })).id;
    const longFollowUp = "FULL_FOLLOW_UP_START " + "x".repeat(1900) + " FULL_FOLLOW_UP_END";
    const hugeFollowUp = "HUGE_START " + "y".repeat(17_000) + " HUGE_END";
    await h.side.backend.archiveAgent(replacedId);
    await h.side.stop();

    const pendingFile = path.join(VS_HOME, "context-resume-pending.json");
    writeFileSync(
      pendingFile,
      JSON.stringify({
        [strandedId]: {
          deadId: strandedId,
          where: { team: "vibesquad", lane: "hub" },
          title: "W-stranded",
          cwd: CWD,
          labels: { role: "worker", team: "vibesquad", lane: "hub", "vs.parent": leadId },
          nextStep: "finish step 2",
          droppedInputs: [longFollowUp, hugeFollowUp],
          createdAt: Date.now(),
        },
        [liveWorkerId]: {
          deadId: liveWorkerId,
          where: { team: "vibesquad", lane: "hub" },
          title: "W-live",
          cwd: CWD,
          labels: { role: "worker", team: "vibesquad", lane: "hub", "vs.parent": leadId },
          nextStep: "still running",
          droppedInputs: ["live worker owed message"],
          createdAt: Date.now(),
        },
        [replacedId]: {
          deadId: replacedId,
          where: { team: "vibesquad", lane: "hub" },
          title: "W-replaced",
          cwd: CWD,
          labels: { role: "worker", team: "vibesquad", lane: "hub", "vs.parent": leadId },
          nextStep: "already replaced",
          createdAt: Date.now(),
        },
      }),
    );

    // Real restart: starts lifecycle + plugin -> setPaseo runs startup recovery once.
    const restarted = await h.startServerSide();
    h.side = restarted;

    await until(() => !existsSync(pendingFile), 6000, "context-resume-pending.json cleared");
    const stranded = (await restarted.backend.fetchAgent(strandedId)).agent;
    assert.ok(stranded.archivedAt, "already-archived worker stays archived");
    assert.notEqual(stranded.labels?.["vs.auto-archived"], "1", "migration must not mark stranded worker wakeable");
    const replaced = (await restarted.backend.fetchAgent(replacedId)).agent;
    assert.notEqual(replaced.labels?.["vs.auto-archived"], "1", "replaced worker must not be marked wakeable");
    const liveWorker = (await restarted.backend.fetchAgent(liveWorkerId)).agent;
    assert.ok(!liveWorker.archivedAt, "live worker must NEVER be archived by migration");

    // Coordinator told once with the worker name, never-delivered wording, and full follow-up (saved to file when over inline limit).
    await until(
      () => h.adapters.claude.textsOf(leadId).some((t) => typeof t === "string" && t.includes(strandedId)),
      6000,
      "coordinator notified about stranded worker",
    );
    const leadMsgs = h.adapters.claude.textsOf(leadId).filter((t) => typeof t === "string" && t.includes(strandedId));
    assert.equal(leadMsgs.length, 1, "coordinator told exactly once");
    assert.match(leadMsgs[0], /W-stranded/, "notice names the worker");
    assert.match(leadMsgs[0], /never delivered/i, "notice states the follow-up was never delivered");
    const savedMatch = leadMsgs[0].match(/saved in full\): ([^\n]+)/);
    assert.ok(savedMatch, "over-limit follow-up must be saved in full with its path");
    const savedBody = readFileSync(savedMatch[1].trim(), "utf8");
    assert.ok(savedBody.includes(longFollowUp), "1900-char follow-up preserved in full");
    assert.ok(savedBody.includes(hugeFollowUp), "17k-char follow-up preserved in full");
    assert.ok(!h.adapters.claude.textsOf(leadId).some((t) => typeof t === "string" && t.includes(liveWorkerId)), "live worker must not trigger recovery notice");
  } finally {
    await h.close();
  }
});
