// idea-2067 (bug-solid-2-context-resume): Step 1 repro of what happens today when a worker's
// run hits its model's context limit across adapter families (claude, codex/ACP, opencode/ACP,
// antigravity-cli/ACP). Temp homes, temp git repos, and fake adapters only.
import "./setup/hermetic.mjs";
import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDirs = [];
test.after(() => {
  for (const d of tmpDirs) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  }
});
const tmp = (prefix = "vs-ctx-repro-") => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};
const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

const VS_HOME = tmp("vs-ctx-home-");
process.env.VIBESQUAD_HOME = VS_HOME;
process.env.VIBESQUAD_ROOT = tmp("vs-ctx-root-");
process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = path.join(VS_HOME, "capped-providers.json");

// Real temp git repo + linked worktree in temp sanctuary.
const REPO_PARENT = tmp("vs-ctx-repo-");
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
const LINKED_WT = path.join(WORKTREE_ROOT, "unit-ctx-demo");
git(["worktree", "add", "-b", "unit-ctx-demo", LINKED_WT, "master"], MAIN_REPO);
writeFileSync(path.join(LINKED_WT, "app.js"), "export const x = 2;\n");
git(["add", "app.js"], LINKED_WT);
git(["commit", "-m", "wip: step 1 done"], LINKED_WT);

writeFileSync(
  path.join(VS_HOME, "teams.json"),
  JSON.stringify({
    teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "bug-chaser", paths: ["DemoRepo", "unit-ctx-demo"] }], paths: ["DemoRepo", "unit-ctx-demo"] }],
  }),
);

const { Runner } = await import("../runner/runner.mjs");
const { createClaudeAdapter } = await import("../runner/adapters/claude.mjs");
const { createAcpAdapter } = await import("../runner/adapters/acp.mjs");
const { codexHookGroup, codexHookHash, codexHookKey } = await import("../runner/codex-hook.mjs");
const { RunnerBackend, providerFaultOf } = await import("../server/backend/runner-backend.mjs");
const { createRunnerHookHost } = await import("../server/backend/runner-hooks.mjs");

// Real error strings extracted from installed binaries:
// - claude v2.1.345: "Prompt is too long" / "prompt is too long: 210000 tokens > 200000 maximum"
// - codex: "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying."
// - opencode: "Context overflow: prompt is too long: 210000 tokens > 200000 maximum"
const CLAUDE_CTX_ERR = "Prompt is too long";
const CODEX_CTX_ERR = "Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.";
const OPENCODE_CTX_ERR = "Context overflow: prompt is too long: 210000 tokens > 200000 maximum";

function fakeSpawn(onStdin) {
  return (file, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
    child.stdin.on("data", (d) => {
      for (const l of String(d).split("\n").filter(Boolean)) {
        const m = JSON.parse(l);
        if (m.method === "_codex/hooks/list") {
          const { hooks } = JSON.parse(opts.env.CODEX_CONFIG);
          const listing = hooks.PreToolUse.map((group, index) => {
            const key = codexHookKey(index);
            const trusted = hooks.state[key]?.trusted_hash === codexHookHash(group);
            return { key, command: group.hooks[0].command, trustStatus: trusted ? "trusted" : "untrusted" };
          });
          child.push({ jsonrpc: "2.0", id: m.id, result: { hooks: listing } });
        } else {
          onStdin?.(m, child);
        }
      }
    });
    return child;
  };
}

async function runAdapterAndFold({ provider, model, adapter }) {
  const dir = tmp(`vs-ctx-runner-${provider}-`);
  const runner = new Runner({ dir, adapters: { [provider]: adapter } });
  const id = runner.create({
    provider,
    model,
    cwd: LINKED_WT,
    prompt: "Finish app.js step 2.",
    meta: { team: "vibesquad", lane: "bug-chaser", role: "worker", profile: "Implement" },
  });
  await tick(60);
  const logEvents = runner.timeline(id);
  const runnerStatus = runner.status(id);
  runner.cancel(id);

  // Feed the exact adapter-emitted runner events into RunnerBackend.
  const vs = tmp(`vs-ctx-be-${provider}-`);
  const rc = { vs, home: path.join(vs, "runner"), request: async () => { throw new Error("unused"); }, stream: () => ({ close() {} }) };
  const b = new RunnerBackend({ client: rc, buildPrefix: async () => "" });
  b.live.hwm = new Map();
  b.noteSeen = () => {};
  b.emitTimeline = () => {};
  b.refreshLaneWhosHere = async () => {};
  const agentSnap = {
    id,
    title: "Bug · ctx-test",
    cwd: LINKED_WT,
    provider,
    model,
    status: runnerStatus.status,
    labels: { team: "vibesquad", lane: "bug-chaser", role: "worker", profile: "Implement", "vs.parent": "rn-lead1" },
  };
  b.fetchAgent = async () => ({ agent: agentSnap });
  const beEvents = [];
  b.emitEvent = (e) => beEvents.push(e);
  for (const event of logEvents) await b.handleLogEvent({ id, event });
  return { id, logEvents, runnerStatus, beEvents };
}

test("Step 1 repro (claude): Prompt is too long -> error event, providerFaultOf=null, turn_ended failed, status=error, no auto-resume", async () => {
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.type === "user") {
      child.push({ type: "system", subtype: "init", session_id: "S-claude", model: "claude-sonnet-5-5" });
      child.push({ type: "assistant", message: { content: [{ type: "text", text: "Working on step 2." }], usage: { input_tokens: 199000, output_tokens: 100 } } });
      child.push({ type: "result", is_error: true, subtype: "success", result: CLAUDE_CTX_ERR, stop_reason: null, total_cost_usd: 0.5 });
    }
  });
  const adapter = createClaudeAdapter({ spawnImpl, mcp: false, promptsDir: tmp("vs-ctx-prompts-") });
  const { logEvents, beEvents } = await runAdapterAndFold({ provider: "claude", model: "claude-sonnet-5-5", adapter });

  const errEvent = logEvents.find((e) => e.type === "error");
  assert.ok(errEvent, "claude adapter emits structured error event");
  assert.equal(errEvent.message, CLAUDE_CTX_ERR);
  assert.equal(providerFaultOf(errEvent, { family: "claude" }), null, "not classified as a provider fault");

  const turnEnded = beEvents.find((e) => e.kind === "turn_ended");
  assert.ok(turnEnded);
  assert.equal(turnEnded.outcome.kind, "failed");
  assert.equal(turnEnded.outcome.error.message, CLAUDE_CTX_ERR);
  assert.equal(turnEnded.agent.status, "error");
  assert.equal(beEvents.find((e) => e.kind === "upstream_exit"), undefined, "does not emit upstream_exit");
});

test("Step 1 repro (codex/ACP): ContextWindowExceeded -> JSON-RPC error, providerFaultOf=null, turn_ended failed, status=error", async () => {
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === "initialize") child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    if (m.method === "session/new") child.push({ jsonrpc: "2.0", id: m.id, result: { sessionId: "S-codex", models: { currentModelId: "gpt-5.4", availableModels: [{ modelId: "gpt-5.4" }] } } });
    if (m.method === "session/set_model") child.push({ jsonrpc: "2.0", id: m.id, result: {} });
    if (m.method === "session/prompt") {
      child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Internal error", data: CODEX_CTX_ERR } });
    }
  });
  const adapter = createAcpAdapter({ spawnImpl, provider: "codex", mcp: false, resolved: { file: "/bin/fake", args: [] } });
  const { logEvents, beEvents } = await runAdapterAndFold({ provider: "codex", model: "gpt-5.4", adapter });

  const errEvent = logEvents.find((e) => e.type === "error");
  assert.ok(errEvent, "codex ACP adapter emits structured error event");
  assert.match(errEvent.message, /Codex ran out of room in the model's context window/);
  assert.equal(providerFaultOf(errEvent, { family: "codex" }), null, "not classified as a provider fault");

  const turnEnded = beEvents.find((e) => e.kind === "turn_ended");
  assert.ok(turnEnded);
  assert.equal(turnEnded.outcome.kind, "failed");
  assert.equal(turnEnded.agent.status, "error");
});

test("Step 1 repro (opencode/ACP): ContextOverflowError -> JSON-RPC error, providerFaultOf=null, turn_ended failed, status=error", async () => {
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === "initialize") child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    if (m.method === "session/new") child.push({ jsonrpc: "2.0", id: m.id, result: { sessionId: "S-oc", models: { currentModelId: "deepseek/deepseek-v4-pro", availableModels: [{ modelId: "deepseek/deepseek-v4-pro" }] } } });
    if (m.method === "session/set_model") child.push({ jsonrpc: "2.0", id: m.id, result: {} });
    if (m.method === "session/prompt") {
      child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Internal error", data: OPENCODE_CTX_ERR } });
    }
  });
  const adapter = createAcpAdapter({ spawnImpl, provider: "opencode", mcp: false, resolved: { file: "/bin/fake", args: [] } });
  const { logEvents, beEvents } = await runAdapterAndFold({ provider: "opencode", model: "deepseek/deepseek-v4-pro", adapter });

  const errEvent = logEvents.find((e) => e.type === "error");
  assert.ok(errEvent, "opencode ACP adapter emits structured error event");
  assert.match(errEvent.message, /Context overflow: prompt is too long/);
  assert.equal(providerFaultOf(errEvent, { family: "opencode" }), null, "not classified as a provider fault");

  const turnEnded = beEvents.find((e) => e.kind === "turn_ended");
  assert.ok(turnEnded);
  assert.equal(turnEnded.outcome.kind, "failed");
  assert.equal(turnEnded.agent.status, "error");
});

test("Step 1 repro (antigravity-cli/ACP): stopReason=max_tokens (only repo fixture) -> no error event, turn_ended completed, status=idle", async () => {
  const spawnImpl = fakeSpawn((m, child) => {
    if (m.method === "initialize") child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
    if (m.method === "session/new") child.push({ jsonrpc: "2.0", id: m.id, result: { sessionId: "S-agy", models: { currentModelId: "gemini-4-neon-medium", availableModels: [{ modelId: "gemini-4-neon-medium" }] } } });
    if (m.method === "session/set_model") child.push({ jsonrpc: "2.0", id: m.id, result: {} });
    if (m.method === "session/prompt") {
      child.push({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "partial reply" } } } });
      child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "max_tokens" } });
    }
  });
  const adapter = createAcpAdapter({ spawnImpl, provider: "antigravity-cli", mcp: false, resolved: { file: "/bin/fake", args: [] } });
  const { logEvents, beEvents } = await runAdapterAndFold({ provider: "antigravity-cli", model: "gemini-4-neon-medium", adapter });

  assert.equal(logEvents.find((e) => e.type === "error"), undefined, "stopReason=max_tokens emits no error event");
  const done = logEvents.find((e) => e.type === "turn_done");
  assert.equal(done?.stopReason, "max_tokens");
  const turnEnded = beEvents.find((e) => e.kind === "turn_ended");
  assert.equal(turnEnded.outcome.kind, "completed");
  assert.equal(turnEnded.agent.status, "idle");
});

test("Step 1 repro (hooks): failed turn with context-limit error today stops the run without spawning a successor", async () => {
  const created = [];
  const agents = new Map();
  const id = "rn-ctx-dead";
  const agent = {
    id,
    title: "Bug · ctx-test",
    cwd: LINKED_WT,
    provider: "claude",
    model: "claude-sonnet-5-5",
    status: "error",
    labels: { team: "vibesquad", lane: "bug-chaser", role: "worker", profile: "Implement", "vs.parent": "rn-lead1" },
    archivedAt: null,
  };
  agents.set(id, agent);
  const backend = {
    async getAgent(aid) { return { ...agents.get(aid), labels: { ...agents.get(aid).labels } }; },
    async fetchAgentTimeline() {
      return {
        entries: [
          { item: { type: "user_message", text: "Finish app.js step 2." }, seqStart: 1, seqEnd: 1 },
          { item: { type: "assistant_message", text: "Completed step 1." }, seqStart: 2, seqEnd: 2, turnEnd: true },
        ],
      };
    },
    async listAgents() { return [...agents.values()]; },
    async createAgent(spec) { created.push(spec); return { id: "rn-new", ...spec }; },
    async sendAgentPrompt() { return { queued: false }; },
    async archiveAgent() {},
    async updateAgent() {},
    async cancelAgent() {},
    async deleteHeartbeat() {},
  };
  const host = await createRunnerHookHost(backend, { startWatcher: false, deps: { retryBaseMs: 20 }, pollMs: 20 });
  try {
    await host.emit("agent.turn_ended", {
      agent,
      turnId: "9",
      outcome: { kind: "failed", error: { message: CLAUDE_CTX_ERR } },
    });
  } finally {
    host.dispose();
  }
  assert.equal(created.length, 0, "today: no successor worker is spawned on a context-limit failure");
});
