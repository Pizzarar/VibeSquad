import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Runner } from "../runner/runner.mjs";
import { createClaudeAdapter } from "../runner/adapters/claude.mjs";
import { createAcpAdapter } from "../runner/adapters/acp.mjs";
import { newFold, foldEvent, saveFold, loadFold } from "../runner/fold-index.mjs";
import { newFoldState, feedFoldLine, saveFoldState, loadFoldState, toAgent } from "../server/backend/runner-backend.mjs";
import { modelContextWindow, validateModelRegistry } from "../server/provider-registry.mjs";
import { compactSpendFromLog } from "../server/compact-step.mjs";
import { createCrossingTracker } from "../server/compact-crossing.mjs";

const tmpDirs = [];
test.after(() => {
  for (const d of tmpDirs) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  }
});
const tmp = () => {
  const d = mkdtempSync(path.join(os.tmpdir(), "vs-cw3937-"));
  tmpDirs.push(d);
  return d;
};
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

function makeChild() {
  const child = new EventEmitter();
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.written = [];
  child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
  child.kill = () => { setImmediate(() => child.emit("exit", null, "SIGTERM")); };
  return child;
}

function replayRosterLog(file) {
  const st = newFoldState();
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean);
  for (const line of lines) feedFoldLine(st, line);
  return st;
}

function rosterAgent(id, recModel, st, provider = "claude") {
  return toAgent({
    id,
    provider,
    model: recModel,
    cwd: ".",
    meta: st.meta,
    status: "idle",
    usage: st.usage,
    lastSeq: st.lastSeq,
  });
}

test("provider-registry seeds verified contextWindow values and validates positive integers", () => {
  assert.equal(modelContextWindow("claude-sonnet-5-5"), 1_000_000);
  assert.equal(modelContextWindow("claude-haiku-5-5"), 1_000_000);
  assert.equal(modelContextWindow("gpt-6.2-sol"), 475_000);
  assert.equal(modelContextWindow("gpt-6.3-astra"), 258_400);
  assert.equal(modelContextWindow("gemini-4-neon"), 1_048_576);
  assert.equal(modelContextWindow("gemini-4-carbon"), 1_048_576);
  assert.equal(modelContextWindow("gemini-helium"), 1_048_576);
  assert.equal(modelContextWindow("gemini-helium-medium"), 1_048_576);
  assert.equal(modelContextWindow("gemini-helium-high"), 1_048_576);
  assert.equal(modelContextWindow("gemini-4-hydrogen"), 1_048_576);
  assert.equal(modelContextWindow("gemini-4-hydrogen-medium"), 1_048_576);
  assert.equal(modelContextWindow("claude-opus-5-5-high"), 1_000_000);
  assert.equal(modelContextWindow("claude-sonnet-5-5-medium"), 1_000_000);
  assert.equal(modelContextWindow("opencode-go/deepseek-v4.1-flash"), 1_000_000);
  assert.equal(modelContextWindow("opencode-go/kimi-k3.1-pro"), 1_048_576);
  // Unseeded and unknown models stay null.
  assert.equal(modelContextWindow("claude-opus-5-6"), null);
  assert.equal(modelContextWindow("no-such-model"), null);

  assert.deepEqual(validateModelRegistry({ warn: () => {} }).filter((s) => s.includes("contextWindow")), []);
  const badZero = validateModelRegistry({
    warn: () => {},
    rows: [{ id: "m1", provider: "claude", family: "claude", pool: "claude", priceRef: "plan", status: "active", retireDate: null, bestRoles: [], source: "t", contextWindow: 0 }],
  });
  assert.ok(badZero.some((s) => s.includes("contextWindow must be a positive integer")), JSON.stringify(badZero));
  const badFloat = validateModelRegistry({
    warn: () => {},
    rows: [{ id: "m1", provider: "claude", family: "claude", pool: "claude", priceRef: "plan", status: "active", retireDate: null, bestRoles: [], source: "t", contextWindow: 12.5 }],
  });
  assert.ok(badFloat.some((s) => s.includes("contextWindow must be a positive integer")), JSON.stringify(badFloat));
});

test("Bug885 H1: park/resume Opus->Sonnet publishes Sonnet 1M window and 2040 used in both folds", async () => {
  const home = tmp();
  let spawnCount = 0;
  const spawnImpl = () => {
    spawnCount += 1;
    const child = makeChild();
    const run = spawnCount;
    child.stdin.on("data", () => {
      if (run === 1) {
        child.push({ type: "system", subtype: "init", session_id: "sess-1", model: "claude-opus-5-6" });
        child.push({ type: "assistant", message: { usage: { input_tokens: 1000, output_tokens: 40 }, content: [{ type: "text", text: "ok1" }] } });
        child.push({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.01, modelUsage: { "claude-opus-5-6": { contextWindow: 200_000 } } });
      } else {
        child.push({ type: "system", subtype: "init", session_id: "sess-1", model: "claude-sonnet-5-5" });
        child.push({ type: "assistant", message: { usage: { input_tokens: 2000, output_tokens: 40 }, content: [{ type: "text", text: "ok2" }] } });
        child.push({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.02, modelUsage: { "claude-sonnet-5-5": { contextWindow: 1_000_000 } } });
      }
    });
    return child;
  };
  const dir = path.join(home, "agents");
  const runner = new Runner({
    dir,
    adapters: { claude: createClaudeAdapter({ spawnImpl, mcp: false }) },
    parkGraceMs: 60_000,
  });
  const id = runner.create({ provider: "claude", model: "claude-opus-5-6", cwd: home, meta: { role: "worker" } });
  runner.send(id, "first turn");
  await tick(60);

  assert.equal(runner.status(id).usage.model, "claude-opus-5-6");
  assert.equal(runner.status(id).usage.contextTokens, 1040);
  assert.equal(runner.status(id).usage.contextMax, 200_000);

  runner.park(id);
  await tick(40);
  runner.send(id, "second turn after resume");
  await tick(60);

  const stRunner = runner.status(id);
  assert.equal(stRunner.usage.model, "claude-sonnet-5-5");
  assert.equal(stRunner.usage.contextTokens, 2040);
  assert.equal(stRunner.usage.contextMax, 1_000_000);
  assert.equal(stRunner.usage.inputTokens, 2000);
  assert.equal(stRunner.usage.outputTokens, 40);

  const logFile = path.join(home, "agents", `${id}.jsonl`);
  const stRoster = replayRosterLog(logFile);
  assert.equal(stRoster.usage.model, "claude-sonnet-5-5");
  assert.equal(stRoster.usage.contextTokens, 2040);
  assert.equal(stRoster.usage.contextMax, 1_000_000);
  const agent = rosterAgent(id, stRoster.meta.model ?? stRoster.created.model, stRoster, "claude");
  assert.equal(agent.lastUsage.model, "claude-sonnet-5-5");
  assert.equal(agent.lastUsage.contextWindowUsedTokens, 2040);
  assert.equal(agent.lastUsage.contextWindowMaxTokens, 1_000_000);
  assert.equal(agent.lastUsage.inputTokens, 2000);
  assert.equal(agent.lastUsage.outputTokens, 40);
  runner.shutdown?.();
});

test("Bug882 H1: idle admin model update keeps old reading tagged to old model and next unseeded model reading has no max", () => {
  const rFold = newFold();
  const sFold = newFoldState();
  const feed = (ev) => {
    foldEvent(rFold, ev);
    feedFoldLine(sFold, JSON.stringify(ev));
  };
  feed({ type: "created", provider: "claude", model: "claude-sonnet-5-5", cwd: ".", ts: 1 });
  feed({ type: "usage", model: "claude-sonnet-5-5", contextTokens: 2000, contextMax: 1_000_000, inputTokens: 1900, outputTokens: 100, ts: 2 });
  // Idle admin changes configured model to unseeded Opus 5.6.
  feed({ type: "meta", patch: { model: "claude-opus-5-6" }, ts: 3 });
  // Old Sonnet child emits one more reading tagged with its actual serving model.
  feed({ type: "usage", model: "claude-sonnet-5-5", contextTokens: 2500, contextMax: 1_000_000, inputTokens: 2400, outputTokens: 100, ts: 4 });

  assert.equal(rFold.usage.model, "claude-sonnet-5-5");
  assert.equal(sFold.usage.model, "claude-sonnet-5-5");
  const afterOld = rosterAgent("rn-1", sFold.meta.model, sFold, "claude");
  assert.equal(afterOld.model, "claude-opus-5-6");
  assert.equal(afterOld.lastUsage.model, "claude-sonnet-5-5");
  assert.equal(afterOld.lastUsage.contextWindowMaxTokens, 1_000_000);

  // New Opus 5.6 child emits usage with no max: takes latest wholesale, never inherits Sonnet's 1M.
  feed({ type: "usage", model: "claude-opus-5-6", contextTokens: 1000, inputTokens: 900, outputTokens: 100, ts: 5 });
  assert.equal(rFold.usage.model, "claude-opus-5-6");
  assert.equal(rFold.usage.contextMax, undefined);
  assert.equal(sFold.usage.model, "claude-opus-5-6");
  assert.equal(sFold.usage.contextMax, undefined);
  const afterNew = rosterAgent("rn-1", sFold.meta.model, sFold, "claude");
  assert.equal(afterNew.lastUsage.model, "claude-opus-5-6");
  assert.equal(afterNew.lastUsage.contextWindowUsedTokens, 1000);
  assert.equal(afterNew.lastUsage.contextWindowMaxTokens, undefined);
});

test("Bug882 M1: same-model session change never keys on sessionId and replaces wholesale", () => {
  const rFold = newFold();
  const sFold = newFoldState();
  const feed = (ev) => {
    foldEvent(rFold, ev);
    feedFoldLine(sFold, JSON.stringify(ev));
  };
  feed({ type: "created", provider: "claude", model: "claude-opus-5-6", cwd: ".", ts: 1 });
  feed({ type: "session", sessionId: "sess-a", model: "claude-opus-5-6", ts: 2 });
  feed({ type: "usage", model: "claude-opus-5-6", contextTokens: 5000, contextMax: 200_000, inputTokens: 5000, outputTokens: 0, ts: 3 });

  // Save/load round-trip preserves exact wholesale state (no hidden contextWindow or sessionId map).
  rFold.offset = 100;
  const rLoaded = loadFold(saveFold(rFold));
  const sLoaded = loadFoldState(saveFoldState(sFold));
  assert.equal(rLoaded.usage.contextMax, 200_000);
  assert.equal(sLoaded.usage.contextMax, 200_000);

  // Same model, new sessionId, reading with no max: never inherits 200k.
  foldEvent(rLoaded, { type: "session", sessionId: "sess-b", model: "claude-opus-5-6", ts: 4 });
  feedFoldLine(sLoaded, JSON.stringify({ type: "session", sessionId: "sess-b", model: "claude-opus-5-6", ts: 4 }));
  foldEvent(rLoaded, { type: "usage", model: "claude-opus-5-6", contextTokens: 1200, inputTokens: 1200, outputTokens: 0, ts: 5 });
  feedFoldLine(sLoaded, JSON.stringify({ type: "usage", model: "claude-opus-5-6", contextTokens: 1200, inputTokens: 1200, outputTokens: 0, ts: 5 }));

  assert.equal(rLoaded.usage.contextMax, undefined);
  assert.equal(sLoaded.usage.contextMax, undefined);
  const agent = rosterAgent("rn-2", sLoaded.meta.model ?? sLoaded.created.model, sLoaded, "claude");
  assert.equal(agent.lastUsage.contextWindowUsedTokens, 1200);
  assert.equal(agent.lastUsage.contextWindowMaxTokens, undefined);
});

test("Bug885 M1: ACP alias resolution gemini-helium-medium -> gemini-helium keeps reported 500000 window", async () => {
  const spawnImpl = () => {
    const child = makeChild();
    child.stdin.on("data", (buf) => {
      for (const line of String(buf).split("\n").filter(Boolean)) {
        const m = JSON.parse(line);
        if (m.method === "initialize") {
          child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (m.method === "session/new") {
          child.push({
            jsonrpc: "2.0",
            id: m.id,
            result: {
              sessionId: "acp-alias",
              models: { currentModelId: "gemini-helium", availableModels: [{ modelId: "gemini-helium" }] },
            },
          });
        } else if (m.method === "session/set_model") {
          child.push({ jsonrpc: "2.0", id: m.id, result: {} });
        } else if (m.method === "session/prompt") {
          child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-alias", update: { sessionUpdate: "usage_update", used: 12_000, size: 500_000 } } });
          child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 1000, outputTokens: 200 } } });
        }
      }
    });
    return child;
  };
  const home = tmp();
  const dir = path.join(home, "agents");
  const runner = new Runner({
    dir,
    adapters: { "antigravity-cli": createAcpAdapter({ spawnImpl, provider: "antigravity-cli", name: "agy", command: "agy", args: [] }) },
    parkGraceMs: 60_000,
  });
  const id = runner.create({ provider: "antigravity-cli", model: "gemini-helium-medium", cwd: home, meta: { role: "worker" } });
  runner.send(id, "hello");
  await tick(80);

  const stRunner = runner.status(id);
  assert.equal(stRunner.usage.model, "gemini-helium");
  assert.equal(stRunner.usage.contextTokens, 12_000);
  assert.equal(stRunner.usage.contextMax, 500_000);

  const stRoster = replayRosterLog(path.join(home, "agents", `${id}.jsonl`));
  assert.equal(stRoster.usage.model, "gemini-helium");
  assert.equal(stRoster.usage.contextMax, 500_000);
  const agent = rosterAgent(id, stRoster.meta.model ?? stRoster.created.model, stRoster, "antigravity-cli");
  assert.equal(agent.lastUsage.model, "gemini-helium");
  assert.equal(agent.lastUsage.contextWindowMaxTokens, 500_000);
  runner.shutdown?.();
});

test("Bug882 M2: Gemini Neon usage event without contextMax projects registry default 1048576 in toAgent", () => {
  const st = newFoldState();
  feedFoldLine(st, JSON.stringify({ type: "created", provider: "antigravity-cli", model: "gemini-4-neon", cwd: ".", ts: 1 }));
  feedFoldLine(st, JSON.stringify({ type: "usage", model: "gemini-4-neon", contextTokens: 50_000, inputTokens: 49_000, outputTokens: 1_000, ts: 2 }));
  const agent = rosterAgent("rn-neon", st.created.model, st, "antigravity-cli");
  assert.equal(agent.lastUsage.model, "gemini-4-neon");
  assert.equal(agent.lastUsage.contextWindowUsedTokens, 50_000);
  assert.equal(agent.lastUsage.contextWindowMaxTokens, 1_048_576);

  // Explicit non-positive max suppresses registry fallback.
  feedFoldLine(st, JSON.stringify({ type: "usage", model: "gemini-4-neon", contextTokens: 50_000, contextMax: 0, ts: 3 }));
  const suppressed = rosterAgent("rn-neon", st.created.model, st, "antigravity-cli");
  assert.equal(suppressed.lastUsage.contextWindowMaxTokens, undefined);
});

test("Bug887 H1: runner and roster folds share resolveUsageContextMax for Gemini Neon without contextMax and when suppressed", () => {
  const home = tmp();
  const dir = path.join(home, "agents");
  const runner = new Runner({ dir, adapters: { "antigravity-cli": {} }, parkGraceMs: 60_000 });
  const id = runner.create({ provider: "antigravity-cli", model: "gemini-4-neon", cwd: home, meta: { role: "worker" } });

  runner.store.append(id, "usage", { model: "gemini-4-neon", contextTokens: 50_000, inputTokens: 49_000, outputTokens: 1_000 });
  const stRunner = runner.status(id, { scan: true });
  const stRoster = replayRosterLog(path.join(dir, `${id}.jsonl`));
  const fromRoster = rosterAgent(id, stRoster.created.model, stRoster, "antigravity-cli");
  const fromRunnerHttp = toAgent(stRunner);

  assert.equal(stRunner.usage.model, "gemini-4-neon");
  assert.equal(stRunner.usage.contextTokens, 50_000);
  assert.equal(stRunner.usage.contextMax, 1_048_576);
  assert.equal(fromRoster.lastUsage.contextWindowMaxTokens, 1_048_576);
  assert.equal(fromRunnerHttp.lastUsage.contextWindowMaxTokens, 1_048_576);

  // Explicit non-positive max suppresses registry fallback across runner HTTP and roster projections alike.
  runner.store.append(id, "usage", { model: "gemini-4-neon", contextTokens: 50_000, contextMax: 0 });
  const supRunner = runner.status(id, { scan: true });
  const supRoster = replayRosterLog(path.join(dir, `${id}.jsonl`));
  assert.equal(supRunner.usage.contextMax, 0);
  assert.equal(toAgent(supRunner).lastUsage.contextWindowMaxTokens, undefined);
  assert.equal(rosterAgent(id, supRoster.created.model, supRoster, "antigravity-cli").lastUsage.contextWindowMaxTokens, undefined);
  runner.shutdown?.();
});

test("Bug882 M3: ACP busy model change keeps live used token readings", async () => {
  let releasePrompt = null;
  let promptChild = null;
  const spawnImpl = () => {
    const child = makeChild();
    promptChild = child;
    child.stdin.on("data", (buf) => {
      for (const line of String(buf).split("\n").filter(Boolean)) {
        const m = JSON.parse(line);
        if (m.method === "initialize") {
          child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (m.method === "session/new") {
          child.push({
            jsonrpc: "2.0",
            id: m.id,
            result: {
              sessionId: "acp-busy",
              models: { currentModelId: "gemini-4-neon", availableModels: [{ modelId: "gemini-4-neon" }, { modelId: "gemini-4-carbon" }] },
            },
          });
        } else if (m.method === "session/prompt") {
          child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-busy", update: { sessionUpdate: "usage_update", used: 20_000, size: 200_000 } } });
          releasePrompt = () => child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
        }
      }
    });
    return child;
  };
  const home = tmp();
  const dir = path.join(home, "agents");
  const runner = new Runner({
    dir,
    adapters: { "antigravity-cli": createAcpAdapter({ spawnImpl, provider: "antigravity-cli", name: "agy", command: "agy", args: [] }) },
    parkGraceMs: 60_000,
  });
  const id = runner.create({ provider: "antigravity-cli", model: "gemini-4-neon", cwd: home, meta: { role: "worker" } });
  runner.send(id, "work");
  await tick(50);

  // Busy model change while turn is running.
  runner.setConfig(id, { model: "gemini-4-carbon" });
  promptChild.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-busy", update: { sessionUpdate: "usage_update", used: 60_000, size: 200_000 } } });
  await tick(30);
  releasePrompt();
  await tick(40);

  assert.equal(runner.status(id).usage.contextTokens, 60_000);
  assert.equal(runner.status(id).usage.model, "gemini-4-neon");
  assert.equal(runner.status(id).usage.contextMax, 200_000);

  const stRoster = replayRosterLog(path.join(home, "agents", `${id}.jsonl`));
  assert.equal(stRoster.usage.contextTokens, 60_000);
  assert.equal(stRoster.usage.model, "gemini-4-neon");
  assert.equal(stRoster.usage.contextMax, 200_000);
  runner.shutdown?.();
});

test("Bug885 M2: legacy replay usage event with no model tag keeps its own contextMax", () => {
  const home = tmp();
  const rFold = newFold();
  const sFold = newFoldState();
  const created = { type: "created", provider: "opencode", model: "custom/unlisted-model", cwd: home, ts: 1 };
  const legacy = { type: "usage", contextTokens: 60_000, contextMax: 200_000, ts: 2 };
  foldEvent(rFold, created);
  foldEvent(rFold, legacy);
  feedFoldLine(sFold, JSON.stringify(created));
  feedFoldLine(sFold, JSON.stringify(legacy));

  assert.equal(rFold.usage.contextTokens, 60_000);
  assert.equal(rFold.usage.contextMax, 200_000);
  assert.equal(rFold.usage.model, undefined);
  assert.equal(sFold.usage.contextTokens, 60_000);
  assert.equal(sFold.usage.contextMax, 200_000);
  const agent = rosterAgent("rn-legacy", "custom/unlisted-model", sFold, "opencode");
  assert.equal(agent.lastUsage.contextWindowUsedTokens, 60_000);
  assert.equal(agent.lastUsage.contextWindowMaxTokens, 200_000);
  assert.equal(agent.lastUsage.model, undefined);
});

test("Bug885 M3: real reading equal to prior compact estimate is not marked compactEstimate and re-arms crossing", () => {
  const rFold = newFold();
  const sFold = newFoldState();
  const feed = (ev) => {
    foldEvent(rFold, ev);
    feedFoldLine(sFold, JSON.stringify(ev));
  };
  feed({ type: "created", provider: "antigravity-cli", model: "gemini-4-neon", cwd: ".", ts: 1 });
  feed({ type: "usage", model: "gemini-4-neon", contextTokens: 60_000, estimated: true, compacted: true, ts: 2 });

  assert.equal(rFold.usage.compacted, true);
  assert.equal(rosterAgent("rn-c", "gemini-4-neon", sFold, "antigravity-cli").lastUsage.compactEstimate, true);

  // Real reading at the exact same 60,000 tokens without compacted flag.
  feed({ type: "usage", model: "gemini-4-neon", contextTokens: 60_000, contextMax: 500_000, ts: 3 });

  assert.equal(rFold.usage.compacted, undefined);
  assert.equal(sFold.usage.compacted, undefined);
  const realAgent = rosterAgent("rn-c", "gemini-4-neon", sFold, "antigravity-cli");
  assert.equal(realAgent.lastUsage.compactEstimate, undefined);
  assert.equal(realAgent.lastUsage.contextWindowMaxTokens, 500_000);

  const tracker = createCrossingTracker();
  const cap = 150_000;
  const est = { id: "rn-c", labels: {}, lastUsage: { contextWindowUsedTokens: 60_000, compactEstimate: true } };
  const p = tracker.decide(est, cap + 1, [cap]);
  tracker.record("rn-c", p.cap, p.count);
  assert.equal(tracker.decide(est, 60_000, [cap]).action, "none");
  assert.equal(tracker.decide({ id: "rn-c", labels: {}, lastUsage: realAgent.lastUsage }, 60_000, [cap]).action, "rearm");
});

test("Claude adapter: ignores mismatched Haiku result on Opus, supports untagged native Claude, preserves breakdown without double-counting", async () => {
  // Case 1: configured Opus must not adopt Haiku-only modelUsage.
  {
    const child = makeChild();
    const events = [];
    const adapter = createClaudeAdapter({ spawnImpl: () => child, mcp: false });
    const handle = adapter.start({ id: "a1", model: "claude-opus-5-6", cwd: tmp(), emit: (t, d) => events.push({ type: t, ...d }), onExit: () => {} });
    handle.send("hi");
    child.push({ type: "assistant", message: { usage: { input_tokens: 1200, output_tokens: 50 }, content: [{ type: "text", text: "hi" }] } });
    child.push({ type: "result", subtype: "success", is_error: false, modelUsage: { "claude-haiku-5-5": { contextWindow: 200_000 } } });
    await tick(30);
    assert.ok(events.filter((e) => e.type === "usage").every((e) => e.contextMax === undefined));
    handle.kill();
  }

  // Case 2: native Claude with no explicit model keeps reported model and contextMax, preserving input/output without double-count.
  {
    const child = makeChild();
    const events = [];
    const adapter = createClaudeAdapter({ spawnImpl: () => child, mcp: false });
    const handle = adapter.start({ id: "a2", model: undefined, cwd: tmp(), emit: (t, d) => events.push({ type: t, ...d }), onExit: () => {} });
    handle.send("hi");
    child.push({ type: "assistant", message: { usage: { input_tokens: 1200, output_tokens: 50 }, content: [{ type: "text", text: "hi" }] } });
    child.push({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.01, modelUsage: { "claude-sonnet-5-5": { contextWindow: 1_000_000 } } });
    await tick(30);
    const usages = events.filter((e) => e.type === "usage");
    const last = usages.at(-1);
    assert.equal(last.model, "claude-sonnet-5-5");
    assert.equal(last.contextMax, 1_000_000);
    assert.equal(last.inputTokens, 1200);
    assert.equal(last.outputTokens, 50);
    assert.equal(last.windowOnly, true);

    const log = [
      { type: "input", text: "/compact", ts: 1 },
      ...usages.map((u, i) => ({ ...u, ts: i + 2 })),
      { type: "compacted", before: 1250, after: 500, ts: 10 },
      { type: "turn_done", costUsd: 0.01, ts: 11 },
    ];
    assert.equal(compactSpendFromLog(log).tokens, 1250, "windowOnly usage re-emission must not double-count tokens");

    const sFold = newFoldState();
    feedFoldLine(sFold, JSON.stringify({ type: "created", provider: "claude", cwd: ".", ts: 1 }));
    for (const u of usages) feedFoldLine(sFold, JSON.stringify(u));
    const a = rosterAgent("a2", undefined, sFold, "claude");
    assert.equal(a.lastUsage.model, "claude-sonnet-5-5");
    assert.equal(a.lastUsage.contextWindowMaxTokens, 1_000_000);
    assert.equal(a.lastUsage.inputTokens, 1200);
    assert.equal(a.lastUsage.outputTokens, 50);
    handle.kill();
  }
});

test("Bug887 M1: Claude keeps reported window on second turn when modelUsage matches via canonicalModel", async () => {
  const home = tmp();
  let turn = 0;
  const spawnImpl = () => {
    const child = makeChild();
    child.stdin.on("data", () => {
      turn += 1;
      if (turn === 1) {
        child.push({ type: "system", subtype: "init", session_id: "sess-canon", model: "claude-opus-5-6" });
        child.push({ type: "assistant", message: { usage: { input_tokens: 20_000, output_tokens: 1_000 }, content: [{ type: "text", text: "t1" }] } });
        child.push({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.01, modelUsage: { "claude-opus-alias": { canonicalModel: "claude-opus-5-6", contextWindow: 200_000 } } });
      } else {
        child.push({ type: "assistant", message: { usage: { input_tokens: 40_000, output_tokens: 1_000 }, content: [{ type: "text", text: "t2" }] } });
        child.push({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.02, modelUsage: { "claude-opus-alias": { canonicalModel: "claude-opus-5-6", contextWindow: 200_000 } } });
      }
    });
    return child;
  };
  const dir = path.join(home, "agents");
  const runner = new Runner({
    dir,
    adapters: { claude: createClaudeAdapter({ spawnImpl, mcp: false }) },
    parkGraceMs: 60_000,
  });
  const id = runner.create({ provider: "claude", model: "claude-opus-5-6", cwd: home, meta: { role: "worker" } });

  runner.send(id, "turn 1");
  await tick(60);
  const t1Runner = runner.status(id);
  const t1Roster = replayRosterLog(path.join(dir, `${id}.jsonl`));
  assert.equal(t1Runner.usage.contextTokens, 21_000);
  assert.equal(t1Runner.usage.contextMax, 200_000);
  assert.equal(t1Runner.usage.model, "claude-opus-5-6");
  assert.equal(rosterAgent(id, t1Roster.created.model, t1Roster, "claude").lastUsage.contextWindowMaxTokens, 200_000);

  runner.send(id, "turn 2");
  await tick(60);
  const t2Runner = runner.status(id);
  const t2Roster = replayRosterLog(path.join(dir, `${id}.jsonl`));
  const t2Agent = rosterAgent(id, t2Roster.created.model, t2Roster, "claude");
  assert.equal(t2Runner.usage.contextTokens, 41_000);
  assert.equal(t2Runner.usage.contextMax, 200_000);
  assert.equal(t2Runner.usage.model, "claude-opus-5-6");
  assert.equal(t2Agent.lastUsage.contextWindowUsedTokens, 41_000);
  assert.equal(t2Agent.lastUsage.contextWindowMaxTokens, 200_000);
  assert.equal(toAgent(t2Runner).lastUsage.contextWindowMaxTokens, 200_000);

  // Confirm turn 2 did not emit a redundant windowOnly usage event and token accounting stays 21000 + 41000.
  const logEvents = readFileSync(path.join(dir, `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const nonWindowUsages = logEvents.filter((e) => e.type === "usage" && e.windowOnly !== true);
  assert.equal(nonWindowUsages.length, 2);
  assert.equal(nonWindowUsages[1].contextMax, 200_000);
  assert.equal(logEvents.filter((e) => e.type === "usage" && e.windowOnly === true).length, 1);

  runner.shutdown?.();
  await tick(20);
});

test("Bug890 H1: native Claude never relabels previous turn tokens on a later error result with a new model", async () => {
  const home = tmp();
  let turn = 0;
  const spawnImpl = () => {
    const child = makeChild();
    child.stdin.on("data", () => {
      turn += 1;
      if (turn === 1) {
        child.push({ type: "assistant", message: { usage: { input_tokens: 21_000, output_tokens: 1_000 }, content: [{ type: "text", text: "opus" }] } });
        child.push({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.01, modelUsage: { "claude-opus-5-6": { contextWindow: 200_000 } } });
      } else {
        child.push({ type: "result", subtype: "error_during_execution", is_error: true, errors: ["boom"], modelUsage: { "claude-sonnet-5-5": { contextWindow: 1_000_000 } } });
      }
    });
    return child;
  };
  const dir = path.join(home, "agents");
  const runner = new Runner({
    dir,
    adapters: { claude: createClaudeAdapter({ spawnImpl, mcp: false }) },
    parkGraceMs: 60_000,
  });
  const id = runner.create({ provider: "claude", cwd: home, meta: { role: "worker" } });

  runner.send(id, "turn 1");
  await tick(60);
  assert.equal(runner.status(id).usage.model, "claude-opus-5-6");
  assert.equal(runner.status(id).usage.contextTokens, 22_000);
  assert.equal(runner.status(id).usage.contextMax, 200_000);

  runner.send(id, "turn 2");
  await tick(60);

  const stRunner = runner.status(id);
  const stRoster = replayRosterLog(path.join(dir, `${id}.jsonl`));
  assert.equal(stRunner.usage.model, "claude-opus-5-6");
  assert.equal(stRunner.usage.contextTokens, 22_000);
  assert.equal(stRunner.usage.contextMax, 200_000);
  assert.equal(stRoster.usage.model, "claude-opus-5-6");
  assert.equal(stRoster.usage.contextTokens, 22_000);
  assert.equal(stRoster.usage.contextMax, 200_000);
  const agent = rosterAgent(id, stRoster.created.model, stRoster, "claude");
  assert.equal(agent.lastUsage.model, "claude-opus-5-6");
  assert.equal(agent.lastUsage.contextWindowUsedTokens, 22_000);
  assert.equal(agent.lastUsage.contextWindowMaxTokens, 200_000);

  const logEvents = readFileSync(path.join(dir, `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(logEvents.filter((e) => e.type === "usage" && e.model === "claude-sonnet-5-5").length, 0);

  runner.shutdown?.();
  await tick(20);
});

test("Bug890 M1: ACP clears ctxNow across an in-place effort change and at turn start", async () => {
  // Case 1: session/set_model variant effort switch (gemini-4-neon[medium] -> gemini-4-neon[high]).
  {
    let promptTurn = 0;
    const spawnImpl = () => {
      const child = makeChild();
      child.stdin.on("data", (buf) => {
        for (const line of String(buf).split("\n").filter(Boolean)) {
          const m = JSON.parse(line);
          if (m.method === "initialize") {
            child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (m.method === "session/new") {
            child.push({
              jsonrpc: "2.0",
              id: m.id,
              result: {
                sessionId: "acp-effort-m1",
                models: {
                  currentModelId: "gemini-4-neon[medium]",
                  availableModels: [
                    { modelId: "gemini-4-neon[medium]" },
                    { modelId: "gemini-4-neon[high]" },
                  ],
                },
              },
            });
          } else if (m.method === "session/set_model") {
            child.push({ jsonrpc: "2.0", id: m.id, result: {} });
          } else if (m.method === "session/prompt") {
            promptTurn += 1;
            if (promptTurn === 1) {
              child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-effort-m1", update: { sessionUpdate: "usage_update", used: 125_000, size: 1_048_576 } } });
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 100_000, outputTokens: 25_000 } } });
            } else {
              // No usage_update on the new effort route; only prompt-response tokens (11,000).
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 10_000, outputTokens: 1_000 } } });
            }
          }
        }
      });
      return child;
    };
    const home = tmp();
    const dir = path.join(home, "agents");
    const runner = new Runner({
      dir,
      adapters: { "antigravity-cli": createAcpAdapter({ spawnImpl, provider: "antigravity-cli", name: "agy", command: "agy", args: [] }) },
      parkGraceMs: 60_000,
    });
    const id = runner.create({ provider: "antigravity-cli", model: "gemini-4-neon[medium]", cwd: home, meta: { role: "worker" } });

    runner.send(id, "turn 1");
    await tick(80);
    assert.equal(runner.status(id).usage.contextTokens, 125_000);
    assert.equal(runner.status(id).usage.model, "gemini-4-neon[medium]");
    assert.equal(runner.status(id).usage.contextMax, 1_048_576);

    runner.setConfig(id, { thinkingOptionId: "high" });
    await tick(30);
    runner.send(id, "turn 2");
    await tick(80);

    const stRunner = runner.status(id);
    const stRoster = replayRosterLog(path.join(dir, `${id}.jsonl`));
    assert.equal(stRunner.usage.model, "gemini-4-neon[high]");
    assert.equal(stRunner.usage.contextTokens, 11_000);
    assert.equal(stRunner.usage.contextMax, 1_048_576);
    assert.equal(stRoster.usage.model, "gemini-4-neon[high]");
    assert.equal(stRoster.usage.contextTokens, 11_000);
    const agent = rosterAgent(id, stRoster.created.model, stRoster, "antigravity-cli");
    assert.equal(agent.lastUsage.model, "gemini-4-neon[high]");
    assert.equal(agent.lastUsage.contextWindowUsedTokens, 11_000);
    assert.equal(agent.lastUsage.contextWindowMaxTokens, 1_048_576);
    runner.shutdown?.();
    await tick(20);
  }

  // Case 2: session/set_config_option effort change clears ctxNow/ctxMax even when model id string is unchanged.
  {
    let promptTurn = 0;
    const spawnImpl = () => {
      const child = makeChild();
      child.stdin.on("data", (buf) => {
        for (const line of String(buf).split("\n").filter(Boolean)) {
          const m = JSON.parse(line);
          if (m.method === "initialize") {
            child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (m.method === "session/new") {
            child.push({
              jsonrpc: "2.0",
              id: m.id,
              result: {
                sessionId: "acp-effort-cfg",
                models: { currentModelId: "custom/unlisted", availableModels: [{ modelId: "custom/unlisted" }] },
                configOptions: [{ id: "reasoning_effort", category: "thought_level", currentValue: "medium", options: [{ value: "medium" }, { value: "high" }] }],
              },
            });
          } else if (m.method === "session/set_config_option") {
            child.push({
              jsonrpc: "2.0",
              id: m.id,
              result: {
                configOptions: [{ id: "reasoning_effort", category: "thought_level", currentValue: m.params.value, options: [{ value: "medium" }, { value: "high" }] }],
              },
            });
          } else if (m.method === "session/prompt") {
            promptTurn += 1;
            if (promptTurn === 1) {
              child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-effort-cfg", update: { sessionUpdate: "usage_update", used: 90_000, size: 200_000 } } });
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 80_000, outputTokens: 10_000 } } });
            } else {
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 7_000, outputTokens: 500 } } });
            }
          }
        }
      });
      return child;
    };
    const home = tmp();
    const dir = path.join(home, "agents");
    const runner = new Runner({
      dir,
      adapters: { opencode: createAcpAdapter({ spawnImpl, provider: "opencode", name: "opencode", command: "opencode", args: [] }) },
      parkGraceMs: 60_000,
    });
    const id = runner.create({ provider: "opencode", model: "custom/unlisted", cwd: home, meta: { role: "worker" } });

    runner.send(id, "turn 1");
    await tick(80);
    assert.equal(runner.status(id).usage.contextTokens, 90_000);
    assert.equal(runner.status(id).usage.contextMax, 200_000);

    runner.setConfig(id, { thinkingOptionId: "high" });
    await tick(30);
    runner.send(id, "turn 2");
    await tick(80);

    const stRunner = runner.status(id);
    assert.equal(stRunner.usage.contextTokens, 7_500);
    assert.equal(stRunner.usage.contextMax, undefined);
    runner.shutdown?.();
    await tick(20);
  }
});

test("Bug890 M2: ACP passes explicit size:0 through to suppress previous and registry max", async () => {
  const spawnImpl = () => {
    const child = makeChild();
    child.stdin.on("data", (buf) => {
      for (const line of String(buf).split("\n").filter(Boolean)) {
        const m = JSON.parse(line);
        if (m.method === "initialize") {
          child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (m.method === "session/new") {
          child.push({
            jsonrpc: "2.0",
            id: m.id,
            result: {
              sessionId: "acp-size-zero",
              models: { currentModelId: "gemini-4-neon", availableModels: [{ modelId: "gemini-4-neon" }] },
            },
          });
        } else if (m.method === "session/prompt") {
          child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-size-zero", update: { sessionUpdate: "usage_update", used: 125_000, size: 200_000 } } });
          child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-size-zero", update: { sessionUpdate: "usage_update", used: 125_000, size: 0 } } });
          child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
        }
      }
    });
    return child;
  };
  const home = tmp();
  const dir = path.join(home, "agents");
  const runner = new Runner({
    dir,
    adapters: { "antigravity-cli": createAcpAdapter({ spawnImpl, provider: "antigravity-cli", name: "agy", command: "agy", args: [] }) },
    parkGraceMs: 60_000,
  });
  const id = runner.create({ provider: "antigravity-cli", model: "gemini-4-neon", cwd: home, meta: { role: "worker" } });

  runner.send(id, "check size zero");
  await tick(80);

  const stRunner = runner.status(id);
  const stRoster = replayRosterLog(path.join(dir, `${id}.jsonl`));
  assert.equal(stRunner.usage.contextTokens, 125_000);
  assert.equal(stRunner.usage.contextMax, 0);
  assert.equal(stRoster.usage.contextTokens, 125_000);
  assert.equal(stRoster.usage.contextMax, 0);
  assert.equal(toAgent(stRunner).lastUsage.contextWindowMaxTokens, undefined);
  assert.equal(rosterAgent(id, stRoster.created.model, stRoster, "antigravity-cli").lastUsage.contextWindowMaxTokens, undefined);

  runner.shutdown?.();
  await tick(20);
});

test("Bug894 H1: Claude tags assistant usage with message.model and matches result.modelUsage to that model", async () => {
  const home = tmp();
  let turn = 0;
  const spawnImpl = () => {
    const child = makeChild();
    child.stdin.on("data", () => {
      turn += 1;
      if (turn === 1) {
        child.push({ type: "system", subtype: "init", session_id: "sess-h1", model: "claude-opus-5-6" });
        child.push({ type: "assistant", message: { model: "claude-opus-5-6", usage: { input_tokens: 20_000, output_tokens: 1_000 }, content: [{ type: "text", text: "opus" }] } });
        child.push({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.01, modelUsage: { "claude-opus-5-6": { contextWindow: 200_000 } } });
      } else {
        child.push({ type: "assistant", message: { model: "claude-sonnet-5-5", usage: { input_tokens: 40_000, output_tokens: 2_000 }, content: [{ type: "text", text: "sonnet" }] } });
        child.push({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.02, modelUsage: { "claude-sonnet-5-5": { contextWindow: 1_000_000 } } });
      }
    });
    return child;
  };
  const dir = path.join(home, "agents");
  const runner = new Runner({
    dir,
    adapters: { claude: createClaudeAdapter({ spawnImpl, mcp: false }) },
    parkGraceMs: 60_000,
  });
  const id = runner.create({ provider: "claude", model: "claude-opus-5-6", cwd: home, meta: { role: "worker" } });

  runner.send(id, "turn 1");
  await tick(60);
  assert.equal(runner.status(id).usage.model, "claude-opus-5-6");
  assert.equal(runner.status(id).usage.contextTokens, 21_000);
  assert.equal(runner.status(id).usage.contextMax, 200_000);

  runner.send(id, "turn 2");
  await tick(60);

  const stRunner = runner.status(id);
  const stRoster = replayRosterLog(path.join(dir, `${id}.jsonl`));
  assert.equal(stRunner.usage.model, "claude-sonnet-5-5");
  assert.equal(stRunner.usage.contextTokens, 42_000);
  assert.equal(stRunner.usage.contextMax, 1_000_000);
  assert.equal(stRoster.usage.model, "claude-sonnet-5-5");
  assert.equal(stRoster.usage.contextTokens, 42_000);
  assert.equal(stRoster.usage.contextMax, 1_000_000);
  const agent = rosterAgent(id, stRoster.created.model, stRoster, "claude");
  assert.equal(agent.lastUsage.model, "claude-sonnet-5-5");
  assert.equal(agent.lastUsage.contextWindowUsedTokens, 42_000);
  assert.equal(agent.lastUsage.contextWindowMaxTokens, 1_000_000);

  const logEvents = readFileSync(path.join(dir, `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const t2Usages = logEvents.filter((e) => e.type === "usage" && e.contextTokens === 42_000);
  assert.equal(t2Usages.length, 2, "assistant usage + windowOnly result update");
  assert.equal(t2Usages[0].model, "claude-sonnet-5-5");
  assert.equal(t2Usages[0].contextMax, undefined, "live assistant event must not carry Opus 200k");
  assert.equal(t2Usages[1].model, "claude-sonnet-5-5");
  assert.equal(t2Usages[1].contextMax, 1_000_000);
  assert.equal(t2Usages[1].windowOnly, true);

  runner.shutdown?.();
  await tick(20);
});

test("Bug894 H2: Antigravity transcript fallback ignores prior turn entries after effort change", async () => {
  const home = tmp();
  const agyHome = tmp();
  const sessionId = "acp-h2-transcript";
  const trDir = path.join(agyHome, ".gemini", "antigravity-cli", "brain", sessionId, ".system_generated", "logs");
  mkdirSync(trDir, { recursive: true });
  const trFile = path.join(trDir, "transcript.jsonl");
  const prevAgyHome = process.env.VS_AGY_HOME;
  process.env.VS_AGY_HOME = agyHome;
  let promptTurn = 0;
  try {
    const spawnImpl = () => {
      const child = makeChild();
      child.stdin.on("data", (buf) => {
        for (const line of String(buf).split("\n").filter(Boolean)) {
          const m = JSON.parse(line);
          if (m.method === "initialize") {
            child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (m.method === "session/new") {
            child.push({
              jsonrpc: "2.0",
              id: m.id,
              result: {
                sessionId,
                models: {
                  currentModelId: "gemini-4-neon[medium]",
                  availableModels: [
                    { modelId: "gemini-4-neon[medium]" },
                    { modelId: "gemini-4-neon[high]" },
                  ],
                },
              },
            });
          } else if (m.method === "session/set_model") {
            child.push({ jsonrpc: "2.0", id: m.id, result: {} });
          } else if (m.method === "session/prompt") {
            promptTurn += 1;
            if (promptTurn === 1) {
              writeFileSync(trFile, JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 100_000, cache_read_tokens: 20_000, output_tokens: 5_000 }) + "\n");
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 120_000, outputTokens: 5_000 } } });
            } else {
              // No new transcript entry written on Neon high; must not reuse Neon medium's 125,000 entry.
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 10_000, outputTokens: 1_000 } } });
            }
          }
        }
      });
      return child;
    };
    const dir = path.join(home, "agents");
    const runner = new Runner({
      dir,
      adapters: { "antigravity-cli": createAcpAdapter({ spawnImpl, provider: "antigravity-cli", name: "agy", command: "agy", args: [] }) },
      parkGraceMs: 60_000,
    });
    const id = runner.create({ provider: "antigravity-cli", model: "gemini-4-neon[medium]", cwd: home, meta: { role: "worker" } });

    runner.send(id, "turn 1");
    await tick(80);
    assert.equal(runner.status(id).usage.model, "gemini-4-neon[medium]");
    assert.equal(runner.status(id).usage.contextTokens, 125_000);

    runner.setConfig(id, { thinkingOptionId: "high" });
    await tick(30);
    runner.send(id, "turn 2");
    await tick(80);

    const stRunner = runner.status(id);
    const stRoster = replayRosterLog(path.join(dir, `${id}.jsonl`));
    assert.equal(stRunner.usage.model, "gemini-4-neon[high]");
    assert.equal(stRunner.usage.contextTokens, 11_000, "must use turn 2 response usage, not stale 125k transcript entry");
    assert.equal(stRoster.usage.model, "gemini-4-neon[high]");
    assert.equal(stRoster.usage.contextTokens, 11_000);

    const logEvents = readFileSync(path.join(dir, `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(logEvents.filter((e) => e.type === "usage" && e.model === "gemini-4-neon[high]" && e.contextTokens === 125_000).length, 0);

    runner.shutdown?.();
    await tick(20);
  } finally {
    if (prevAgyHome === undefined) delete process.env.VS_AGY_HOME;
    else process.env.VS_AGY_HOME = prevAgyHome;
  }
});

test("Bug894 M1: ACP config_option_update model switch updates activeModel for live and final usage events", async () => {
  let promptChild = null;
  let promptTurn = 0;
  const spawnImpl = () => {
    const child = makeChild();
    promptChild = child;
    child.stdin.on("data", (buf) => {
      for (const line of String(buf).split("\n").filter(Boolean)) {
        const m = JSON.parse(line);
        if (m.method === "initialize") {
          child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (m.method === "session/new") {
          child.push({
            jsonrpc: "2.0",
            id: m.id,
            result: {
              sessionId: "acp-m1-cfg",
              configOptions: [{ id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }] }],
            },
          });
        } else if (m.method === "session/prompt") {
          promptTurn += 1;
          if (promptTurn === 1) {
            child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-m1-cfg", update: { sessionUpdate: "usage_update", used: 50_000, size: 1_048_576 } } });
            child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 45_000, outputTokens: 5_000 } } });
          } else {
            // Provider notifies switch from Neon to Carbon via config_option_update, then reports Carbon usage.
            promptChild.push({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "acp-m1-cfg",
                update: {
                  sessionUpdate: "config_option_update",
                  configOptions: [{ id: "model", category: "model", currentValue: "gemini-4-carbon", options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }] }],
                },
              },
            });
            child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-m1-cfg", update: { sessionUpdate: "usage_update", used: 33_000, size: 500_000 } } });
            child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 30_000, outputTokens: 3_000 } } });
          }
        }
      }
    });
    return child;
  };
  const home = tmp();
  const dir = path.join(home, "agents");
  const runner = new Runner({
    dir,
    adapters: { "antigravity-cli": createAcpAdapter({ spawnImpl, provider: "antigravity-cli", name: "agy", command: "agy", args: [] }) },
    parkGraceMs: 60_000,
  });
  const id = runner.create({ provider: "antigravity-cli", model: "gemini-4-neon", cwd: home, meta: { role: "worker" } });

  runner.send(id, "turn 1");
  await tick(80);
  assert.equal(runner.status(id).usage.model, "gemini-4-neon");
  assert.equal(runner.status(id).usage.contextTokens, 50_000);
  assert.equal(runner.status(id).usage.contextMax, 1_048_576);

  runner.send(id, "turn 2");
  await tick(80);

  const stRunner = runner.status(id);
  const stRoster = replayRosterLog(path.join(dir, `${id}.jsonl`));
  assert.equal(stRunner.usage.model, "gemini-4-carbon");
  assert.equal(stRunner.usage.contextTokens, 33_000);
  assert.equal(stRunner.usage.contextMax, 500_000);
  assert.equal(stRoster.usage.model, "gemini-4-carbon");
  assert.equal(stRoster.usage.contextTokens, 33_000);
  assert.equal(stRoster.usage.contextMax, 500_000);

  const logEvents = readFileSync(path.join(dir, `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const carbonUsages = logEvents.filter((e) => e.type === "usage" && e.contextTokens === 33_000);
  assert.equal(carbonUsages.length, 2, "live usage_update + final turn usage");
  assert.ok(carbonUsages.every((e) => e.model === "gemini-4-carbon" && e.contextMax === 500_000));

  runner.shutdown?.();
  await tick(20);
});

test("Bug894 M2: ACP unmeasured turn leaves ctxPrev baseline untouched for delta estimate and /compact before", async () => {
  // Case 1: unmeasured turn followed by 126,000 usage_update (no PromptResponse.usage) must not compute outputTokens: 125999.
  {
    let promptTurn = 0;
    const spawnImpl = () => {
      const child = makeChild();
      child.stdin.on("data", (buf) => {
        for (const line of String(buf).split("\n").filter(Boolean)) {
          const m = JSON.parse(line);
          if (m.method === "initialize") {
            child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (m.method === "session/new") {
            child.push({
              jsonrpc: "2.0",
              id: m.id,
              result: {
                sessionId: "acp-m2-delta",
                models: { currentModelId: "custom/unlisted", availableModels: [{ modelId: "custom/unlisted" }] },
              },
            });
          } else if (m.method === "session/prompt") {
            promptTurn += 1;
            if (promptTurn === 1) {
              child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-m2-delta", update: { sessionUpdate: "usage_update", used: 125_000, size: 200_000 } } });
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
            } else if (promptTurn === 2) {
              // Unmeasured turn: no usage_update, no PromptResponse.usage.
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
            } else {
              child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-m2-delta", update: { sessionUpdate: "usage_update", used: 126_000, size: 200_000 } } });
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
            }
          }
        }
      });
      return child;
    };
    const home = tmp();
    const dir = path.join(home, "agents");
    const runner = new Runner({
      dir,
      adapters: { opencode: createAcpAdapter({ spawnImpl, provider: "opencode", name: "opencode", command: "opencode", args: [] }) },
      parkGraceMs: 60_000,
    });
    const id = runner.create({ provider: "opencode", model: "custom/unlisted", cwd: home, meta: { role: "worker" } });

    runner.send(id, "turn 1");
    await tick(80);
    assert.equal(runner.status(id).usage.contextTokens, 125_000);

    const logCountBefore = readFileSync(path.join(dir, `${id}.jsonl`), "utf8").trim().split("\n").filter((l) => JSON.parse(l).type === "usage").length;
    runner.send(id, "turn 2");
    await tick(80);
    const logCountAfter = readFileSync(path.join(dir, `${id}.jsonl`), "utf8").trim().split("\n").filter((l) => JSON.parse(l).type === "usage").length;
    assert.equal(logCountAfter, logCountBefore, "unmeasured turn emits no usage event");
    assert.equal(runner.status(id).usage.contextTokens, 125_000);

    runner.send(id, "hi"); // promptTokens = ceil(2/4) = 1
    await tick(80);
    const st = runner.status(id);
    assert.equal(st.usage.contextTokens, 126_000);
    assert.equal(st.usage.outputTokens, 999, "delta from preserved 125k baseline, not 125999 from reset 0");
    const usageEvents = readFileSync(path.join(dir, `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.type === "usage");
    assert.equal(usageEvents.at(-1).estimated, true);
    assert.equal(usageEvents.at(-1).outputTokens, 999);
    runner.shutdown?.();
    await tick(20);
  }

  // Case 2: unmeasured turn followed by /compact keeps before: 125000.
  {
    let promptTurn = 0;
    const spawnImpl = () => {
      const child = makeChild();
      child.stdin.on("data", (buf) => {
        for (const line of String(buf).split("\n").filter(Boolean)) {
          const m = JSON.parse(line);
          if (m.method === "initialize") {
            child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (m.method === "session/new") {
            child.push({
              jsonrpc: "2.0",
              id: m.id,
              result: {
                sessionId: "acp-m2-compact",
                models: { currentModelId: "custom/unlisted", availableModels: [{ modelId: "custom/unlisted" }] },
              },
            });
          } else if (m.method === "session/prompt") {
            promptTurn += 1;
            if (promptTurn === 1) {
              child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-m2-compact", update: { sessionUpdate: "usage_update", used: 125_000, size: 200_000 } } });
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
            } else if (promptTurn === 2) {
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
            } else {
              child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-m2-compact", update: { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "started" } } } } });
              child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-m2-compact", update: { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", reason: "manual" } } } } });
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
            }
          }
        }
      });
      return child;
    };
    const home = tmp();
    const dir = path.join(home, "agents");
    const runner = new Runner({
      dir,
      adapters: { opencode: createAcpAdapter({ spawnImpl, provider: "opencode", name: "opencode", command: "opencode", args: [] }) },
      parkGraceMs: 60_000,
    });
    const id = runner.create({ provider: "opencode", model: "custom/unlisted", cwd: home, meta: { role: "worker" } });

    runner.send(id, "turn 1");
    await tick(80);
    runner.send(id, "turn 2");
    await tick(80);
    runner.send(id, "/compact");
    await tick(80);

    const logEvents = readFileSync(path.join(dir, `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const compacted = logEvents.find((e) => e.type === "compacted");
    assert.ok(compacted, "compacted event emitted");
    assert.equal(compacted.before, 125_000, "/compact before preserves last measured 125k across unmeasured turn");
    runner.shutdown?.();
    await tick(20);
  }
});

test("Bug898 H1: ACP model switch drops buffered usage instead of relabeling it with the new model", async () => {
  // Case 1: compactHeld buffered under Neon (90,000 / 100,000), switched mid-turn to Carbon, turn ends without compacting.
  {
    const spawnImpl = () => {
      const child = makeChild();
      child.stdin.on("data", (buf) => {
        for (const line of String(buf).split("\n").filter(Boolean)) {
          const m = JSON.parse(line);
          if (m.method === "initialize") {
            child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (m.method === "session/new") {
            child.push({
              jsonrpc: "2.0",
              id: m.id,
              result: {
                sessionId: "acp-h1-compact-held",
                configOptions: [{ id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }] }],
              },
            });
          } else if (m.method === "session/prompt") {
            child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-h1-compact-held", update: { sessionUpdate: "usage_update", used: 90_000, size: 100_000 } } });
            child.push({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "acp-h1-compact-held",
                update: {
                  sessionUpdate: "config_option_update",
                  configOptions: [{ id: "model", category: "model", currentValue: "gemini-4-carbon", options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }] }],
                },
              },
            });
            child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
          }
        }
      });
      return child;
    };
    const home = tmp();
    const dir = path.join(home, "agents");
    const runner = new Runner({
      dir,
      adapters: { opencode: createAcpAdapter({ spawnImpl, provider: "opencode", name: "opencode", command: "opencode", args: [] }) },
      parkGraceMs: 60_000,
    });
    const id = runner.create({ provider: "opencode", model: "gemini-4-neon", cwd: home, meta: { role: "worker" } });

    runner.send(id, "/compact");
    await tick(80);

    const logEvents = readFileSync(path.join(dir, `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const usages = logEvents.filter((e) => e.type === "usage");
    assert.equal(usages.length, 0, "pre-switch Neon compactHeld reading must be dropped on switch to Carbon");
    assert.equal(runner.status(id).usage?.contextTokens ?? undefined, undefined);
    runner.shutdown?.();
    await tick(20);
  }

  // Case 2: compactHeld buffered under Neon, switched mid-turn to Carbon, then Carbon reports its own reading.
  {
    const spawnImpl = () => {
      const child = makeChild();
      child.stdin.on("data", (buf) => {
        for (const line of String(buf).split("\n").filter(Boolean)) {
          const m = JSON.parse(line);
          if (m.method === "initialize") {
            child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (m.method === "session/new") {
            child.push({
              jsonrpc: "2.0",
              id: m.id,
              result: {
                sessionId: "acp-h1-compact-held-replace",
                configOptions: [{ id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }] }],
              },
            });
          } else if (m.method === "session/prompt") {
            child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-h1-compact-held-replace", update: { sessionUpdate: "usage_update", used: 90_000, size: 100_000 } } });
            child.push({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "acp-h1-compact-held-replace",
                update: {
                  sessionUpdate: "config_option_update",
                  configOptions: [{ id: "model", category: "model", currentValue: "gemini-4-carbon", options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }] }],
                },
              },
            });
            child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-h1-compact-held-replace", update: { sessionUpdate: "usage_update", used: 20_000, size: 200_000 } } });
            child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
          }
        }
      });
      return child;
    };
    const home = tmp();
    const dir = path.join(home, "agents");
    const runner = new Runner({
      dir,
      adapters: { opencode: createAcpAdapter({ spawnImpl, provider: "opencode", name: "opencode", command: "opencode", args: [] }) },
      parkGraceMs: 60_000,
    });
    const id = runner.create({ provider: "opencode", model: "gemini-4-neon", cwd: home, meta: { role: "worker" } });

    runner.send(id, "/compact");
    await tick(80);

    const logEvents = readFileSync(path.join(dir, `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const usages = logEvents.filter((e) => e.type === "usage");
    assert.equal(usages.length, 1, "only Carbon compactHeld reading is emitted; no pre-switch delta estimate");
    assert.equal(usages[0].model, "gemini-4-carbon");
    assert.equal(usages[0].contextTokens, 20_000);
    assert.equal(usages[0].contextMax, 200_000);
    runner.shutdown?.();
    await tick(20);
  }

  // Case 3: postCompactHeld buffered under Neon (90,000 / 100,000), switched mid-turn to Carbon, followed by tool_call and end_turn.
  {
    let promptTurn = 0;
    const spawnImpl = () => {
      const child = makeChild();
      child.stdin.on("data", (buf) => {
        for (const line of String(buf).split("\n").filter(Boolean)) {
          const m = JSON.parse(line);
          if (m.method === "initialize") {
            child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
          } else if (m.method === "session/new") {
            child.push({
              jsonrpc: "2.0",
              id: m.id,
              result: {
                sessionId: "acp-h1-post-compact-held",
                configOptions: [{ id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }] }],
              },
            });
          } else if (m.method === "session/prompt") {
            promptTurn += 1;
            if (promptTurn === 1) {
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 1_000, outputTokens: 200 } } });
            } else {
              child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-h1-post-compact-held", update: { sessionUpdate: "usage_update", used: 90_000, size: 100_000 } } });
              child.push({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  sessionId: "acp-h1-post-compact-held",
                  update: {
                    sessionUpdate: "config_option_update",
                    configOptions: [{ id: "model", category: "model", currentValue: "gemini-4-carbon", options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }] }],
                  },
                },
              });
              child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-h1-post-compact-held", update: { sessionUpdate: "tool_call", toolCallId: "tc-1", kind: "read", title: "read" } } });
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
            }
          }
        }
      });
      return child;
    };
    const home = tmp();
    const dir = path.join(home, "agents");
    const runner = new Runner({
      dir,
      adapters: { "antigravity-cli": createAcpAdapter({ spawnImpl, provider: "antigravity-cli", name: "agy", command: "agy", args: [] }) },
      parkGraceMs: 60_000,
    });
    const id = runner.create({ provider: "antigravity-cli", model: "gemini-4-neon", cwd: home, meta: { role: "worker" } });

    runner.send(id, "/compact");
    await tick(80);
    runner.send(id, "after compact");
    await tick(80);

    const logEvents = readFileSync(path.join(dir, `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(logEvents.filter((e) => e.type === "usage" && e.model === "gemini-4-carbon" && e.contextTokens === 90_000).length, 0);
    assert.equal(logEvents.filter((e) => e.type === "usage" && e.contextMax === 100_000).length, 0);
    runner.shutdown?.();
    await tick(20);
  }
});

test("Bug898 L1: mid-turn ACP model switch resets delta baseline instead of reusing prior model context", async () => {
  let promptTurn = 0;
  const spawnImpl = () => {
    const child = makeChild();
    child.stdin.on("data", (buf) => {
      for (const line of String(buf).split("\n").filter(Boolean)) {
        const m = JSON.parse(line);
        if (m.method === "initialize") {
          child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } });
        } else if (m.method === "session/new") {
          child.push({
            jsonrpc: "2.0",
            id: m.id,
            result: {
              sessionId: "acp-l1-baseline",
              configOptions: [{ id: "model", category: "model", currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }] }],
            },
          });
        } else if (m.method === "session/prompt") {
          promptTurn += 1;
          if (promptTurn === 1) {
            child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-l1-baseline", update: { sessionUpdate: "usage_update", used: 90_000, size: 100_000 } } });
            child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
          } else if (promptTurn === 2) {
            child.push({
              jsonrpc: "2.0",
              method: "session/update",
              params: {
                sessionId: "acp-l1-baseline",
                update: {
                  sessionUpdate: "config_option_update",
                  configOptions: [{ id: "model", category: "model", currentValue: "gemini-4-carbon", options: [{ value: "gemini-4-neon" }, { value: "gemini-4-carbon" }] }],
                },
              },
            });
            child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-l1-baseline", update: { sessionUpdate: "usage_update", used: 15_000, size: 500_000 } } });
            child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
          } else {
            child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "acp-l1-baseline", update: { sessionUpdate: "usage_update", used: 16_000, size: 500_000 } } });
            child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
          }
        }
      }
    });
    return child;
  };
  const home = tmp();
  const dir = path.join(home, "agents");
  const runner = new Runner({
    dir,
    adapters: { opencode: createAcpAdapter({ spawnImpl, provider: "opencode", name: "opencode", command: "opencode", args: [] }) },
    parkGraceMs: 60_000,
  });
  const id = runner.create({ provider: "opencode", model: "gemini-4-neon", cwd: home, meta: { role: "worker" } });

  runner.send(id, "turn 1");
  await tick(80);
  assert.equal(runner.status(id).usage.model, "gemini-4-neon");
  assert.equal(runner.status(id).usage.contextTokens, 90_000);

  runner.send(id, "hi"); // promptTokens = 1
  await tick(80);
  const logAfterTurn2 = readFileSync(path.join(dir, `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const carbonTurn2 = logAfterTurn2.filter((e) => e.type === "usage" && e.model === "gemini-4-carbon");
  assert.equal(carbonTurn2.length, 1, "only live Carbon 15k reading, no estimated delta using Neon 90k baseline");
  assert.equal(carbonTurn2[0].contextTokens, 15_000);
  assert.equal(carbonTurn2[0].contextMax, 500_000);
  assert.equal(carbonTurn2[0].inputTokens, undefined);

  runner.send(id, "hi"); // promptTokens = 1
  await tick(80);
  const logAfterTurn3 = readFileSync(path.join(dir, `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const lastUsage = logAfterTurn3.filter((e) => e.type === "usage").at(-1);
  assert.equal(lastUsage.model, "gemini-4-carbon");
  assert.equal(lastUsage.estimated, true);
  assert.equal(lastUsage.inputTokens, 15_001, "uses Carbon's own 15k baseline on turn 3");
  assert.equal(lastUsage.outputTokens, 999);

  runner.shutdown?.();
  await tick(20);
});
