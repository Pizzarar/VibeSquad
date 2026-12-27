// Rework hub-worker-no-wrap: workers compact in place on demand, never wrapped up or messaged about size.
// Drives the real Runner + HTTP server + RunnerClient + RunnerBackend + startRunnerLifecycle + startTokenWatcher
// with a controllable fake adapter (no direct hook calls).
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
const { hasWorkerContextMark, workerGuardMarksPath } = await import("../server/worker-context-guard.mjs");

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

const mkWorker = (runner, leadId, provider, model, title, prompt = "work", extra = {}) =>
  runner.create({
    provider,
    model,
    cwd: CWD,
    prompt,
    meta: {
      title,
      labels: { role: "worker", team: "vibesquad", lane: "hub", "vs.parent": leadId, profile: "Implement - Test", ...(extra.labels ?? {}) },
      ...extra,
    },
  });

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
    const leadId = mkLead(h.runner);
    const gemId = mkWorker(h.runner, leadId, "antigravity-cli", "gemini-4-neon", "W-gem");
    const codexId = mkWorker(h.runner, leadId, "codex", "gpt-5.4", "W-codex");
    const grokId = mkWorker(h.runner, leadId, "grok", "grok-4", "W-grok");
    const ocId = mkWorker(h.runner, leadId, "opencode", "opencode/qwen", "W-oc");

    await until(() => held[gemId] && held[codexId] && held[grokId] && held[ocId], 6000, "workers running");
    await settle(100);

    // Cross WIP (120k), soft (150k), hard (250k), and beyond mid-turn while foreground tool is open.
    for (const tokens of [125_000, 160_000, 260_000, 410_000]) {
      for (const id of [gemId, codexId, grokId, ocId]) {
        held[id].emit("usage", { contextTokens: tokens });
      }
      await settle(80);
    }

    // End turns cleanly (tool finishes, turn_done, idle).
    for (const id of [gemId, codexId, grokId, ocId]) {
      held[id].emit("tool", { phase: "result", id: "t1", isError: false });
      held[id].emit("output", { text: "PASS: all done" });
      held[id].emit("turn_done", {});
      held[id].emit("status", { status: "idle" });
    }
    await settle(250);

    // Zero extra messages to any worker (no WIP nudge, no wrap-up, no CONTINUE, no /compact at turn end).
    assert.deepEqual(h.adapters["antigravity-cli"].textsOf(gemId), ["work"]);
    assert.deepEqual(h.adapters.codex.textsOf(codexId), ["work"]);
    assert.deepEqual(h.adapters.grok.textsOf(grokId), ["work"]);
    assert.deepEqual(h.adapters.opencode.textsOf(ocId), ["work"]);

    // Zero messages to lead about size / wrapping / respawn.
    const leadTexts = h.adapters.claude.textsOf(leadId);
    assert.deepEqual(leadTexts, ["standby"]);

    // Size metrics ARE written to the team log.
    const metrics = readTeamLog().filter((e) => e.type === "metric" && String(e.text ?? "").startsWith("worker-context "));
    for (const id of [gemId, codexId, grokId, ocId]) {
      const own = metrics.filter((m) => m.agent === id).map((m) => m.text);
      assert.ok(own.some((t) => t.startsWith(`worker-context wip ${id} `)), `${id} logged wip metric`);
      assert.ok(own.some((t) => t.startsWith(`worker-context soft ${id} `)), `${id} logged soft metric`);
      assert.ok(own.some((t) => t.startsWith(`worker-context hard ${id} `)), `${id} logged hard metric`);
    }
  } finally {
    await h.close();
  }
});

test("item 4: idle compactable worker above soft compacts first then delivers message; second crossing compacts again; non-compactable skips", async () => {
  const h = await bootHarness({
    onSend({ text, emit, provider }) {
      if (text === "/compact") {
        emit("compacted", { before: 165_000, after: 40_000, trigger: "manual" });
        emit("usage", { contextTokens: 40_000, ...(provider === "antigravity-cli" ? { estimated: true, compacted: true } : {}) });
        emit("turn_done", {});
        emit("status", { status: "idle" });
        return;
      }
      if (text === "grow1" || text === "grow2" || text === "msg1") {
        emit("usage", { contextTokens: 165_000 });
      }
      emit("output", { text: `done:${text}` });
      emit("turn_done", {});
      emit("status", { status: "idle" });
    },
  });
  try {
    const leadId = mkLead(h.runner, "★ Hub4");
    const claudeId = mkWorker(h.runner, leadId, "claude", "claude-sonnet-5-5", "W-c4", "grow1");
    const gemId = mkWorker(h.runner, leadId, "antigravity-cli", "gemini-4-neon", "W-g4", "grow1");
    const codexId = mkWorker(h.runner, leadId, "codex", "gpt-5.4", "W-x4", "grow1");
    await until(
      () => h.runner.status(claudeId).status === "idle" && h.runner.status(gemId).status === "idle" && h.runner.status(codexId).status === "idle",
      6000,
      "workers idle at 165k",
    );

    // First follow-up message above soft (165k).
    await h.side.backend.sendAgentPrompt(claudeId, "msg1");
    await h.side.backend.sendAgentPrompt(gemId, "msg1");
    await h.side.backend.sendAgentPrompt(codexId, "msg1");
    await until(
      () => h.adapters.claude.textsOf(claudeId).length === 3 && h.adapters["antigravity-cli"].textsOf(gemId).length === 3 && h.adapters.codex.textsOf(codexId).length === 2,
      6000,
      "first follow-up delivered",
    );
    await until(
      () => h.runner.status(claudeId).status === "idle" && h.runner.status(gemId).status === "idle" && h.runner.status(codexId).status === "idle",
      6000,
      "workers idle after msg1",
    );

    assert.deepEqual(h.adapters.claude.textsOf(claudeId), ["grow1", "/compact", "msg1"]);
    assert.deepEqual(h.adapters["antigravity-cli"].textsOf(gemId), ["grow1", "/compact", "msg1"]);
    assert.deepEqual(h.adapters.codex.textsOf(codexId), ["grow1", "msg1"]);

    // Second crossing: msg1 grew context back to 165k (real reading, not compacted estimate).
    await h.side.backend.sendAgentPrompt(claudeId, "msg2");
    await h.side.backend.sendAgentPrompt(gemId, "msg2");
    await until(
      () => h.adapters.claude.textsOf(claudeId).length === 5 && h.adapters["antigravity-cli"].textsOf(gemId).length === 5,
      6000,
      "second crossing compacted and delivered",
    );
    assert.deepEqual(h.adapters.claude.textsOf(claudeId), ["grow1", "/compact", "msg1", "/compact", "msg2"]);
    assert.deepEqual(h.adapters["antigravity-cli"].textsOf(gemId), ["grow1", "/compact", "msg1", "/compact", "msg2"]);
  } finally {
    await h.close();
  }
});

test("item 4: server restart between compaction and delivery gives exactly one delivery", async () => {
  let heldCompact = null;
  const h = await bootHarness({
    onSend({ text, emit }) {
      if (text === "grow") {
        emit("usage", { contextTokens: 170_000 });
        emit("output", { text: "grown" });
        emit("turn_done", {});
        emit("status", { status: "idle" });
        return;
      }
      if (text === "/compact") {
        heldCompact = emit;
        return;
      }
      emit("output", { text: `ok:${text}` });
      emit("turn_done", {});
      emit("status", { status: "idle" });
    },
  });
  let side2 = null;
  try {
    const leadId = mkLead(h.runner, "★ HubR");
    const wId = mkWorker(h.runner, leadId, "claude", "claude-sonnet-5-5", "W-restart", "grow");
    await until(() => h.runner.status(wId).status === "idle", 6000, "worker idle at 170k");

    await h.side.backend.sendAgentPrompt(wId, "deliver-once");
    await until(() => Boolean(heldCompact), 6000, "compact started and held");

    // Restart the server side while /compact is running and "deliver-once" sits in the runner's queue.
    await h.side.stop();
    side2 = await h.startServerSide();
    await settle(100);

    // Finish /compact.
    heldCompact("compacted", { before: 170_000, after: 35_000, trigger: "manual" });
    heldCompact("usage", { contextTokens: 35_000 });
    heldCompact("turn_done", {});
    heldCompact("status", { status: "idle" });

    await until(() => h.adapters.claude.textsOf(wId).filter((t) => t === "deliver-once").length === 1 && h.runner.status(wId).status === "idle", 6000, "message delivered once");
    await settle(150);
    assert.deepEqual(h.adapters.claude.textsOf(wId), ["grow", "/compact", "deliver-once"]);
  } finally {
    if (side2) await side2.stop().catch(() => {});
    await h.close();
  }
});

test("item 4: compaction failure and compaction timeout each still deliver the message exactly once", async () => {
  const h = await bootHarness({
    onSend({ id, text, emit }) {
      if (text === "grow") {
        emit("usage", { contextTokens: 170_000 });
        emit("output", { text: "grown" });
        emit("turn_done", {});
        emit("status", { status: "idle" });
        return;
      }
      if (text === "/compact") {
        if (id.endsWith("-fail") || modeById.get(id) === "fail") {
          emit("error", { message: "compaction failed" });
          emit("turn_done", {});
          emit("status", { status: "idle" });
        } else {
          emit("turn_done", { stopReason: "compact_timeout" });
          emit("status", { status: "idle" });
        }
        return;
      }
      emit("output", { text: `ok:${text}` });
      emit("turn_done", {});
      emit("status", { status: "idle" });
    },
  });
  const modeById = new Map();
  try {
    const leadId = mkLead(h.runner, "★ HubF");
    const wFail = mkWorker(h.runner, leadId, "claude", "claude-sonnet-5-5", "W-cfail", "grow");
    const wTimeout = mkWorker(h.runner, leadId, "claude", "claude-sonnet-5-5", "W-ctimeout", "grow");
    modeById.set(wFail, "fail");
    modeById.set(wTimeout, "timeout");
    await until(() => h.runner.status(wFail).status === "idle" && h.runner.status(wTimeout).status === "idle", 6000, "workers idle");

    await h.side.backend.sendAgentPrompt(wFail, "after-fail");
    await h.side.backend.sendAgentPrompt(wTimeout, "after-timeout");

    await until(
      () => h.adapters.claude.textsOf(wFail).includes("after-fail") && h.adapters.claude.textsOf(wTimeout).includes("after-timeout"),
      6000,
      "both messages delivered",
    );
    await settle(150);
    assert.deepEqual(h.adapters.claude.textsOf(wFail), ["grow", "/compact", "after-fail"]);
    assert.deepEqual(h.adapters.claude.textsOf(wTimeout), ["grow", "/compact", "after-timeout"]);
  } finally {
    await h.close();
  }
});

test("item 5: context-full error reaches lead recovery exactly once across all providers", async () => {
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

test("item 6: legacy worker-context-guard.json rows still load via hasWorkerContextMark", () => {
  const f = workerGuardMarksPath(VS_HOME);
  writeFileSync(f, JSON.stringify({ "rn-old-nudged": { soft: new Date().toISOString() } }));
  assert.equal(hasWorkerContextMark("rn-old-nudged", VS_HOME), true);
  assert.equal(hasWorkerContextMark("rn-never-marked", VS_HOME), false);
});
