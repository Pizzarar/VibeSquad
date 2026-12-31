import "./helpers/clean-env.mjs";
import { writeGrokLogin } from "./helpers/grok-login.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Runner, validateCompactGuard } from "../runner/runner.mjs";
import { createServer, writeDiscovery } from "../runner/server.mjs";
import { createAcpAdapter, isCodexCompactAgentInfo, READ_ONLY_DENY_NOTE } from "../runner/adapters/acp.mjs";
import { loadFold, newFold, foldEvent, saveFold } from "../runner/fold-index.mjs";
import { RunnerBackend, feedFoldLine, finishFold, newFoldState, readRunnerAgentSync, reduceTurn, toAgent } from "../server/backend/runner-backend.mjs";
import { RunnerClient } from "../server/backend/runner-client.mjs";
import { canCompact, createCompactor } from "../server/compact-step.mjs";

const tmpDirs = [];
test.after(() => {
  for (const d of tmpDirs) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  }
});
const tmp = () => {
  const d = mkdtempSync(path.join(os.tmpdir(), "vs-acp-compact-rules-"));
  tmpDirs.push(d);
  return d;
};
const settle = async (n = 6) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 15));
};

function upd(child, update, sessionId = "S") {
  child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}

function makeHarness(provider, handlers, { resumeCaps = true, adapterOpts = {}, grokModes } = {}) {
  const prompts = [];
  let turnIdx = 0;
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
    child.stdin.on("data", (d) => {
      for (const l of String(d).split("\n").filter(Boolean)) {
        const m = JSON.parse(l);
        if (m.method === "initialize") {
          child.push({
            jsonrpc: "2.0",
            id: m.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: resumeCaps ? { sessionCapabilities: { resume: {} } } : {},
            },
          });
        } else if (m.method === "_codex/hooks/list") {
          child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } });
        } else if (m.method === "session/new") {
          child.push({
            jsonrpc: "2.0",
            id: m.id,
            result: {
              sessionId: "S",
              ...(provider === "grok" ? { models: { currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7" }] } } : {}),
              ...(grokModes ? { modes: grokModes } : {}),
            },
          });
        } else if (m.method === "session/resume") {
          child.push({
            jsonrpc: "2.0",
            id: m.id,
            result: {
              ...(provider === "grok" ? { models: { currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7" }] } } : {}),
              ...(grokModes ? { modes: grokModes } : {}),
            },
          });
        } else if (m.method === "session/prompt") {
          const text = m.params.prompt.map((p) => p.text ?? "").join("");
          prompts.push(text);
          const h = handlers[turnIdx++];
          if (h) h(child, m, text);
          else child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
        } else if (m.method === "session/set_mode") {
          child.push({ jsonrpc: "2.0", id: m.id, result: {} });
        }
      }
    });
    return child;
  };
  const baseAdapter = createAcpAdapter({ spawnImpl, provider, mcp: false, resolved: { file: "/bin/fake", args: [] }, ...adapterOpts });
  const home = provider === "grok" ? tmp() : null;
  if (home) writeGrokLogin(home);
  const adapter = provider === "grok"
    ? { ...baseAdapter, start: (o) => baseAdapter.start({ ...o, env: { PATH: process.env.PATH, ...o.env, HOME: home, USERPROFILE: home } }) }
    : baseAdapter;
  const runner = new Runner({ dir: tmp(), adapters: { [provider]: adapter } });
  return { runner, prompts, adapter };
}

const RULES = "TEAM_RULES_V1\n- Never break invariants.";

test("reported compaction (opencode) re-leads next real turn with original rules once", async () => {
  const { runner, prompts } = makeHarness("opencode", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => {
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "started" } } });
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", reason: "manual" } } });
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ]);
  const id = runner.create({ provider: "opencode", cwd: ".", prompt: "turn 1", systemPrompt: RULES });
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.send(id, "turn 2");
  await settle();
  runner.send(id, "turn 3");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\nturn 1`);
  assert.equal(prompts[1], "/compact");
  assert.equal(prompts[2], `${RULES}\n\nturn 2`);
  assert.equal(prompts[3], "turn 3");
});

test("synthesized compaction (antigravity-cli) re-leads next real turn with original rules once", async () => {
  const { runner, prompts } = makeHarness("antigravity-cli", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ]);
  const id = runner.create({ provider: "antigravity-cli", cwd: ".", prompt: "turn 1", systemPrompt: RULES });
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.send(id, "turn 2");
  await settle();
  runner.send(id, "turn 3");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\nturn 1`);
  assert.equal(prompts[1], "/compact");
  assert.equal(prompts[2], `${RULES}\n\nturn 2`);
  assert.equal(prompts[3], "turn 3");
});

test("several compactions in a row re-send original rules once after each", async () => {
  const { runner, prompts } = makeHarness("antigravity-cli", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ]);
  const id = runner.create({ provider: "antigravity-cli", cwd: ".", prompt: "t1", systemPrompt: RULES });
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.send(id, "t2");
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.send(id, "t3");
  await settle();
  runner.send(id, "t4");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\nt1`);
  assert.equal(prompts[1], "/compact");
  assert.equal(prompts[2], `${RULES}\n\nt2`);
  assert.equal(prompts[3], "/compact");
  assert.equal(prompts[4], `${RULES}\n\nt3`);
  assert.equal(prompts[5], "t4");
});

test("automatic compaction in the middle of a normal turn re-sends rules on the next real turn", async () => {
  const { runner, prompts } = makeHarness("opencode", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => {
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", reason: "auto" } } });
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ]);
  const id = runner.create({ provider: "opencode", cwd: ".", prompt: "t1", systemPrompt: RULES });
  await settle();
  runner.send(id, "normal turn that auto-compacts");
  await settle();
  runner.send(id, "after auto");
  await settle();
  runner.send(id, "later turn");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\nt1`);
  assert.equal(prompts[1], "normal turn that auto-compacts");
  assert.equal(prompts[2], `${RULES}\n\nafter auto`);
  assert.equal(prompts[3], "later turn");
  const compEvents = runner.timeline(id).filter((e) => e.type === "compacted");
  assert.equal(compEvents.length, 1);
  assert.equal(compEvents[0].trigger, "auto");
});

test("failed or cancelled compaction re-sends nothing (and keeps already-pending rules pending)", async () => {
  const { runner, prompts } = makeHarness("antigravity-cli", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "cancelled" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "boom" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    // Successful compact followed by a cancelled compact: rules stay pending for the real turn.
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "cancelled" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ]);
  const id = runner.create({ provider: "antigravity-cli", cwd: ".", prompt: "t1", systemPrompt: RULES });
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.send(id, "t2");
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.send(id, "t3");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\nt1`);
  assert.equal(prompts[1], "/compact");
  assert.equal(prompts[2], "/compact");
  assert.equal(prompts[3], "t2");
  assert.equal(prompts[4], "/compact");
  assert.equal(prompts[5], "/compact");
  assert.equal(prompts[6], `${RULES}\n\nt3`);
});

test("a prompt that fails keeps pending rules for the next real turn", async () => {
  const { runner, prompts } = makeHarness("antigravity-cli", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "transient failure" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ]);
  const id = runner.create({ provider: "antigravity-cli", cwd: ".", prompt: "first try", systemPrompt: RULES });
  await settle();
  runner.send(id, "second try");
  await settle();
  runner.send(id, "third try");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\nfirst try`);
  assert.equal(prompts[1], `${RULES}\n\nsecond try`);
  assert.equal(prompts[2], "third try");
});

test("resumed session starts with empty pendingSystem but still re-sends original rules after compaction", async () => {
  const { adapter, prompts } = makeHarness("antigravity-cli", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ]);
  const handle = adapter.start({
    id: "rn-resumed",
    cwd: ".",
    resume: "S",
    systemPrompt: RULES,
    env: {},
    emit() {},
    onExit() {},
  });
  await handle.ready;
  handle.send("resumed turn");
  await settle();
  handle.send("/compact");
  await settle();
  handle.send("after compact");
  await settle();
  handle.send("next turn");
  await settle();
  handle.kill();

  assert.equal(prompts[0], "resumed turn");
  assert.equal(prompts[1], "/compact");
  assert.equal(prompts[2], `${RULES}\n\nafter compact`);
  assert.equal(prompts[3], "next turn");
});

test("read-only note is included in initial rules and re-sent after compaction", async () => {
  const { runner, prompts } = makeHarness("grok", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => {
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", reason: "manual" } } });
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ], { grokModes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "ask" }] } });
  const id = runner.create({
    provider: "grok",
    cwd: ".",
    model: "grok-4.7",
    prompt: "review turn 1",
    systemPrompt: RULES,
    meta: { role: "worker", profile: "Review", labels: { role: "worker", profile: "Review" } },
  });
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.send(id, "review turn 2");
  await settle();
  runner.send(id, "review turn 3");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\n${READ_ONLY_DENY_NOTE}\n\nreview turn 1`);
  assert.equal(prompts[1], "/compact");
  assert.equal(prompts[2], `${RULES}\n\n${READ_ONLY_DENY_NOTE}\n\nreview turn 2`);
  assert.equal(prompts[3], "review turn 3");
});

test("a prompt that fails before it is sent (grok login missing) keeps pending rules for the next real turn", async () => {
  const prompts = [];
  // Build a fresh grok adapter whose login file appears only before the second prompt.
  const grokHome = tmp();
  writeGrokLogin(grokHome);
  const baseAdapter = createAcpAdapter({
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => child.emit("exit", null, "SIGTERM");
      child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
      child.stdin.on("data", (d) => {
        for (const l of String(d).split("\n").filter(Boolean)) {
          const m = JSON.parse(l);
          if (m.method === "initialize") child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
          else if (m.method === "session/new") child.push({ jsonrpc: "2.0", id: m.id, result: { sessionId: "S", models: { currentModelId: "grok-4.7", availableModels: [{ modelId: "grok-4.7" }] }, modes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "ask" }] } } });
          else if (m.method === "session/set_mode") child.push({ jsonrpc: "2.0", id: m.id, result: {} });
          else if (m.method === "session/prompt") {
            const text = m.params.prompt.map((p) => p.text ?? "").join("");
            prompts.push(text);
            child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
          }
        }
      });
      return child;
    },
    provider: "grok",
    mcp: false,
    resolved: { file: "/bin/fake", args: [] },
  });
  const errors = [];
  const handle = baseAdapter.start({
    id: "rn-grok-before-send",
    cwd: ".",
    model: "grok-4.7",
    meta: { role: "worker", profile: "Review", labels: { role: "worker", profile: "Review" } },
    systemPrompt: RULES,
    env: { PATH: process.env.PATH, HOME: grokHome, USERPROFILE: grokHome },
    emit: (t, e) => { if (t === "error") errors.push(e); },
    onExit() {},
  });
  await handle.ready;
  rmSync(path.join(grokHome, ".grok", "auth.json"));
  handle.send("blocked turn");
  await settle();
  assert.equal(prompts.length, 0, "prompt must fail before reaching session/prompt");
  assert.ok(errors.length >= 1);

  writeGrokLogin(grokHome);
  handle.send("retry turn");
  await settle();
  handle.send("later turn");
  await settle();
  handle.kill();

  assert.equal(prompts[0], `${RULES}\n\n${READ_ONLY_DENY_NOTE}\n\nretry turn`);
  assert.equal(prompts[1], "later turn");
});

test("second /compact queued right behind the first stays bare /compact; rules lead the next real turn", async () => {
  const { runner, prompts } = makeHarness("antigravity-cli", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => {
      // Delay slightly so the second /compact is queued while the first is in flight.
      setTimeout(() => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }), 25);
    },
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ]);
  const id = runner.create({ provider: "antigravity-cli", cwd: ".", prompt: "t1", systemPrompt: RULES });
  await settle();
  runner.send(id, "/compact");
  runner.send(id, "/compact");
  await settle(10);
  runner.send(id, "after double compact");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\nt1`);
  assert.equal(prompts[1], "/compact");
  assert.equal(prompts[2], "/compact");
  assert.equal(prompts[3], `${RULES}\n\nafter double compact`);
});

test("M1: failed resume followed by /compact keeps history recap primer on synthesized and marker compaction", async () => {
  const PRIMER = "HISTORY_RECAP_PRIMER\n- Did step A earlier.";
  for (const [provider, compactHandler] of [
    ["antigravity-cli", (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } })],
    [
      "opencode",
      (c, m) => {
        upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "started" } } });
        upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", reason: "manual" } } });
        c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      },
    ],
  ]) {
    const prompts = [];
    let turnIdx = 0;
    const handlers = [compactHandler, (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } })];
    const adapter = createAcpAdapter({
      provider,
      mcp: false,
      resolved: { file: "/bin/fake", args: [] },
      spawnImpl: () => {
        const child = new EventEmitter();
        child.stdin = new PassThrough();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.kill = () => child.emit("exit", null, "SIGTERM");
        child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
        child.stdin.on("data", (d) => {
          for (const l of String(d).split("\n").filter(Boolean)) {
            const m = JSON.parse(l);
            if (m.method === "initialize") {
              child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
            } else if (m.method === "session/resume") {
              child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "session gone" } });
            } else if (m.method === "_codex/hooks/list") {
          child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } });
        } else if (m.method === "session/new") {
              child.push({ jsonrpc: "2.0", id: m.id, result: { sessionId: "S-new" } });
            } else if (m.method === "session/prompt") {
              prompts.push(m.params.prompt.map((p) => p.text ?? "").join(""));
              handlers[turnIdx++](child, m);
            }
          }
        });
        return child;
      },
    });
    const handle = adapter.start({
      id: `rn-m1-${provider}`,
      cwd: ".",
      resume: "S-old",
      history: async () => PRIMER,
      systemPrompt: RULES,
      env: {},
      emit() {},
      onExit() {},
    });
    await handle.ready;
    handle.send("/compact");
    await settle();
    handle.send("continue work");
    await settle();
    handle.kill();

    assert.equal(prompts[0], "/compact", provider);
    assert.equal(prompts[1], `${RULES}\n\n${PRIMER}\n\ncontinue work`, provider);
  }
});

test("L2: late or repeated completed marker in a normal turn suppresses the second compacted event; only no-start auto re-arms rules", async () => {
  const { runner, prompts } = makeHarness("opencode", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    // Manual /compact turn with completed marker.
    (c, m) => {
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "started" } } });
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", reason: "manual" } } });
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    // Next normal turn gets a stale manual marker and a second auto completed marker (no started).
    (c, m) => {
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", reason: "manual" } } });
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", reason: "auto" } } });
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    // Follow-up turn gets re-armed rules from the auto marker, and receives only a stale manual marker.
    (c, m) => {
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", reason: "manual" } } });
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    // No rules re-armed from the stale manual marker; real automatic compaction (no started, reason: auto) still works.
    (c, m) => {
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", reason: "auto" } } });
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    // Follow-up turn gets re-armed rules, and an immediate real auto compaction with started+completed still works.
    (c, m) => {
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "started" } } });
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", reason: "auto" } } });
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ]);
  const id = runner.create({ provider: "opencode", cwd: ".", prompt: "t1", systemPrompt: RULES });
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.send(id, "after compact");
  await settle();
  runner.send(id, "normal clean");
  await settle();
  runner.send(id, "real auto 1");
  await settle();
  runner.send(id, "after auto 1 + real auto 2");
  await settle();
  runner.send(id, "after auto 2");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\nt1`);
  assert.equal(prompts[1], "/compact");
  assert.equal(prompts[2], `${RULES}\n\nafter compact`);
  assert.equal(prompts[3], `${RULES}\n\nnormal clean`);
  assert.equal(prompts[4], "real auto 1");
  assert.equal(prompts[5], `${RULES}\n\nafter auto 1 + real auto 2`);
  assert.equal(prompts[6], `${RULES}\n\nafter auto 2`);
  const compEvents = runner.timeline(id).filter((e) => e.type === "compacted");
  assert.deepEqual(compEvents.map((e) => e.trigger), ["manual", "auto", "auto"]);
});

test("M1: stale manual marker right after /compact (while compactReArmed is true) does not re-arm rules", async () => {
  const { runner, prompts } = makeHarness("opencode", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => {
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "started" } } });
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", reason: "manual" } } });
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    // Stale manual marker only, right after /compact while compactReArmed is true.
    (c, m) => {
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", reason: "manual" } } });
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ]);
  const id = runner.create({ provider: "opencode", cwd: ".", prompt: "t1", systemPrompt: RULES });
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.send(id, "after compact");
  await settle();
  runner.send(id, "bare turn");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\nt1`);
  assert.equal(prompts[1], "/compact");
  assert.equal(prompts[2], `${RULES}\n\nafter compact`);
  assert.equal(prompts[3], "bare turn");
  const compEvents = runner.timeline(id).filter((e) => e.type === "compacted");
  assert.deepEqual(compEvents.map((e) => e.trigger), ["manual"]);
});

test("compact -> park -> resume (antigravity-cli) sends original rules once on first real turn after resume", async () => {
  const { runner, prompts } = makeHarness("antigravity-cli", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 20 } } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 30 } } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 150, outputTokens: 25 } } }),
  ]);
  const id = runner.create({ provider: "antigravity-cli", cwd: ".", prompt: "turn 1", systemPrompt: RULES });
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.park(id);
  await settle();
  runner.send(id, "after resume");
  await settle();
  runner.send(id, "turn after that");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\nturn 1`);
  assert.equal(prompts[1], "/compact");
  assert.equal(prompts[2], `${RULES}\n\nafter resume`);
  assert.equal(prompts[3], "turn after that");
});

test("plain park -> resume sends no rules", async () => {
  const { runner, prompts } = makeHarness("antigravity-cli", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 20 } } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 220, outputTokens: 20 } } }),
  ]);
  const id = runner.create({ provider: "antigravity-cli", cwd: ".", prompt: "turn 1", systemPrompt: RULES });
  await settle();
  runner.park(id);
  await settle();
  runner.send(id, "after plain park");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\nturn 1`);
  assert.equal(prompts[1], "after plain park");
});

test("compact -> real turn (with or without usage) -> park -> resume sends no rules", async () => {
  for (const [label, realTurnUsage] of [
    ["with usage", { inputTokens: 120, outputTokens: 30 }],
    ["without usage", undefined],
  ]) {
    const { runner, prompts } = makeHarness("antigravity-cli", [
      (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 20 } } }),
      (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } } }),
      (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", ...(realTurnUsage ? { usage: realTurnUsage } : {}) } }),
      (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    ]);
    const id = runner.create({ provider: "antigravity-cli", cwd: ".", prompt: "turn 1", systemPrompt: RULES });
    await settle();
    runner.send(id, "/compact");
    await settle();
    runner.send(id, "real turn after compact");
    await settle();
    runner.park(id);
    await settle();
    runner.send(id, "after park");
    await settle();

    assert.equal(prompts[0], `${RULES}\n\nturn 1`, label);
    assert.equal(prompts[1], "/compact", label);
    assert.equal(prompts[2], `${RULES}\n\nreal turn after compact`, label);
    assert.equal(prompts[3], "after park", label);
  }
});

test("unmeasured compact -> park -> resume (antigravity-cli) still sends rules once", async () => {
  const { runner, prompts } = makeHarness("antigravity-cli", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ]);
  const id = runner.create({ provider: "antigravity-cli", cwd: ".", prompt: "turn 1", systemPrompt: RULES });
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.park(id);
  await settle();
  runner.send(id, "after resume");
  await settle();
  runner.send(id, "next turn");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\nturn 1`);
  assert.equal(prompts[1], "/compact");
  assert.equal(prompts[2], `${RULES}\n\nafter resume`);
  assert.equal(prompts[3], "next turn");
});

test("opencode automatic compaction -> park -> resume sends rules once on next real turn", async () => {
  const { runner, prompts } = makeHarness("opencode", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => {
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", reason: "auto" } } });
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 20 } } });
    },
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ]);
  const id = runner.create({ provider: "opencode", cwd: ".", prompt: "turn 1", systemPrompt: RULES });
  await settle();
  runner.send(id, "turn that auto-compacts");
  await settle();
  runner.park(id);
  await settle();
  runner.send(id, "after resume");
  await settle();
  runner.send(id, "later turn");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\nturn 1`);
  assert.equal(prompts[1], "turn that auto-compacts");
  assert.equal(prompts[2], `${RULES}\n\nafter resume`);
  assert.equal(prompts[3], "later turn");
});

test("compact -> park -> resume followed by /compact keeps /compact bare and sends rules on next real turn", async () => {
  const { runner, prompts } = makeHarness("antigravity-cli", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 200, outputTokens: 20 } } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } } }),
    // Cancelled so this second /compact cannot re-arm rules itself: only the first resume preserving pendingSystem keeps them.
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "cancelled" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ]);
  const id = runner.create({ provider: "antigravity-cli", cwd: ".", prompt: "turn 1", systemPrompt: RULES });
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.park(id);
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.send(id, "real turn");
  await settle();
  runner.send(id, "later turn");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\nturn 1`);
  assert.equal(prompts[1], "/compact");
  assert.equal(prompts[2], "/compact");
  assert.equal(prompts[3], `${RULES}\n\nreal turn`);
  assert.equal(prompts[4], "later turn");
});

test("legacy parked event without resendRules falls back to afterCompact (usage.compacted)", async () => {
  const { adapter, prompts } = makeHarness("antigravity-cli", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ]);
  const handle = adapter.start({
    id: "rn-legacy-after-compact",
    cwd: ".",
    resume: "S",
    afterCompact: true,
    systemPrompt: RULES,
    env: {},
    emit() {},
    onExit() {},
  });
  await handle.ready;
  handle.send("after legacy resume");
  await settle();
  handle.send("second turn");
  await settle();
  handle.kill();

  assert.equal(prompts[0], `${RULES}\n\nafter legacy resume`);
  assert.equal(prompts[1], "second turn");
});

test("compact -> park -> failed resume (primer path) sends rules plus primer once", async () => {
  const PRIMER = "HISTORY_RECAP_PRIMER\n- Prior context.";
  const prompts = [];
  const adapter = createAcpAdapter({
    provider: "antigravity-cli",
    mcp: false,
    resolved: { file: "/bin/fake", args: [] },
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => child.emit("exit", null, "SIGTERM");
      child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
      child.stdin.on("data", (d) => {
        for (const l of String(d).split("\n").filter(Boolean)) {
          const m = JSON.parse(l);
          if (m.method === "initialize") child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
          else if (m.method === "session/resume") child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "session gone" } });
          else if (m.method === "session/new") child.push({ jsonrpc: "2.0", id: m.id, result: { sessionId: "S-new" } });
          else if (m.method === "session/prompt") {
            prompts.push(m.params.prompt.map((p) => p.text ?? "").join(""));
            child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
          }
        }
      });
      return child;
    },
  });
  const handle = adapter.start({
    id: "rn-primer-after-compact",
    cwd: ".",
    resume: "S-old",
    afterCompact: true,
    resendRules: true,
    history: async () => PRIMER,
    systemPrompt: RULES,
    env: {},
    emit() {},
    onExit() {},
  });
  await handle.ready;
  handle.send("continue");
  await settle();
  handle.send("later");
  await settle();
  handle.kill();

  assert.equal(prompts[0], `${RULES}\n\n${PRIMER}\n\ncontinue`);
  assert.equal(prompts[1], "later");
});

test("repeated auto compaction without start marker -> park -> resume sends rules once", async () => {
  const { runner, prompts } = makeHarness("opencode", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    // First compaction with started + completed (sets compactReArmed = true).
    (c, m) => {
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "started" } } });
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", reason: "manual" } } });
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    // Second automatic compaction with no started marker while compactReArmed is true.
    (c, m) => {
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", reason: "auto" } } });
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ]);
  const id = runner.create({ provider: "opencode", cwd: ".", prompt: "t1", systemPrompt: RULES });
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.send(id, "after first compact");
  await settle();
  runner.park(id);
  await settle();
  runner.send(id, "after resume");
  await settle();
  runner.send(id, "later turn");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\nt1`);
  assert.equal(prompts[1], "/compact");
  assert.equal(prompts[2], `${RULES}\n\nafter first compact`);
  assert.equal(prompts[3], `${RULES}\n\nafter resume`);
  assert.equal(prompts[4], "later turn");
  const timeline = runner.timeline(id);
  const compEvents = timeline.filter((e) => e.type === "compacted");
  assert.deepEqual(compEvents.map((e) => e.trigger), ["manual"]);
  const parked = timeline.filter((e) => e.type === "parked");
  assert.equal(parked.at(-1)?.resendRules, true);
});

test("M1: rate-limit during resume handshake after compact-park keeps resendRules:true and sends rules once", async () => {
  const prompts = [];
  let spawnCount = 0;
  const adapter = createAcpAdapter({
    provider: "antigravity-cli",
    mcp: false,
    resolved: { file: "/bin/fake", args: [] },
    spawnImpl: () => {
      const n = ++spawnCount;
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => child.emit("exit", 1, null);
      child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
      child.stdin.on("data", (d) => {
        for (const l of String(d).split("\n").filter(Boolean)) {
          const m = JSON.parse(l);
          if (m.method === "initialize") {
            if (n === 2) {
              child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "429 rate limit exceeded" } });
              continue;
            }
            child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
          } else if (m.method === "_codex/hooks/list") {
          child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } });
        } else if (m.method === "session/new") {
            child.push({ jsonrpc: "2.0", id: m.id, result: { sessionId: "S" } });
          } else if (m.method === "session/resume") {
            child.push({ jsonrpc: "2.0", id: m.id, result: {} });
          } else if (m.method === "session/prompt") {
            const text = m.params.prompt.map((p) => p.text ?? "").join("");
            prompts.push(text);
            if (text === "/compact") {
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } } });
            } else {
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
            }
          }
        }
      });
      return child;
    },
  });
  const runner = new Runner({ dir: tmp(), adapters: { "antigravity-cli": adapter } });
  const id = runner.create({ provider: "antigravity-cli", cwd: ".", prompt: "turn 1", systemPrompt: RULES });
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.park(id);
  await settle();
  assert.equal(runner.timeline(id).filter((e) => e.type === "parked").at(-1)?.resendRules, true);

  // Resume hits 429 during initialize handshake before sessionReady.
  runner.send(id, "during rl");
  await settle();
  assert.equal(spawnCount, 2);
  assert.equal(runner.status(id).status, "parked");
  const parkedAfterRl = runner.timeline(id).filter((e) => e.type === "parked").at(-1);
  assert.equal(parkedAfterRl?.resendRules, true, "rate-limit park during handshake must keep resendRules:true");

  // Next resume succeeds: rules go out once.
  runner.send(id, "after recovery");
  await settle();
  runner.send(id, "later turn");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\nturn 1`);
  assert.equal(prompts[1], "/compact");
  assert.equal(prompts[2], `${RULES}\n\nafter recovery`);
  assert.equal(prompts[3], "later turn");
});

test("M1: stop during resume handshake after compact-park keeps resendRules:true and sends rules once", async () => {
  const prompts = [];
  let spawnCount = 0;
  const adapter = createAcpAdapter({
    provider: "antigravity-cli",
    mcp: false,
    resolved: { file: "/bin/fake", args: [] },
    spawnImpl: () => {
      const n = ++spawnCount;
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => child.emit("exit", null, "SIGTERM");
      child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
      child.stdin.on("data", (d) => {
        for (const l of String(d).split("\n").filter(Boolean)) {
          const m = JSON.parse(l);
          if (m.method === "initialize") {
            if (n === 2) continue; // stall handshake while stop runs
            child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
          } else if (m.method === "_codex/hooks/list") {
          child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } });
        } else if (m.method === "session/new") {
            child.push({ jsonrpc: "2.0", id: m.id, result: { sessionId: "S" } });
          } else if (m.method === "session/resume") {
            child.push({ jsonrpc: "2.0", id: m.id, result: {} });
          } else if (m.method === "session/prompt") {
            const text = m.params.prompt.map((p) => p.text ?? "").join("");
            prompts.push(text);
            if (text === "/compact") {
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 20 } } });
            } else {
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
            }
          }
        }
      });
      return child;
    },
  });
  const runner = new Runner({ dir: tmp(), adapters: { "antigravity-cli": adapter } });
  const id = runner.create({ provider: "antigravity-cli", cwd: ".", prompt: "turn 1", systemPrompt: RULES });
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.park(id);
  await settle();

  // Promptless resume stays in handshake (inflight=0), then archive stops it via _stopKeepingSession.
  runner.resume(id);
  await settle(2);
  assert.equal(spawnCount, 2);
  assert.equal(runner.status(id).status, "starting");
  runner.archive(id);
  await settle();
  const parkedAfterStop = runner.timeline(id).filter((e) => e.type === "parked").at(-1);
  assert.equal(parkedAfterStop?.resendRules, true, "stop during handshake must keep resendRules:true");

  runner.unarchive(id);
  runner.send(id, "after stop");
  await settle();
  runner.send(id, "later turn");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\nturn 1`);
  assert.equal(prompts[1], "/compact");
  assert.equal(prompts[2], `${RULES}\n\nafter stop`);
  assert.equal(prompts[3], "later turn");
});

test("M1: rulesPending before sessionReady reports given flag, undefined when unknown or on first start", async () => {
  const mkStalled = () => createAcpAdapter({
    provider: "antigravity-cli",
    mcp: false,
    resolved: { file: "/bin/fake", args: [] },
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => child.emit("exit", null, "SIGTERM");
      return child;
    },
  });
  const adapter = mkStalled();
  const hUnknown = adapter.start({ id: "rn-u", cwd: ".", resume: "S", systemPrompt: RULES, env: {}, emit() {}, onExit() {} });
  assert.equal(hUnknown.rulesPending, undefined, "resume with no flags must not default to false");
  hUnknown.kill();

  const hCompact = adapter.start({ id: "rn-c", cwd: ".", resume: "S", afterCompact: true, systemPrompt: RULES, env: {}, emit() {}, onExit() {} });
  assert.equal(hCompact.rulesPending, true, "resume with afterCompact:true must report true during handshake");
  hCompact.kill();

  const hExplicitFalse = adapter.start({ id: "rn-ef", cwd: ".", resume: "S", afterCompact: true, resendRules: false, systemPrompt: RULES, env: {}, emit() {}, onExit() {} });
  assert.equal(hExplicitFalse.rulesPending, false, "explicit resendRules overrides afterCompact during handshake");
  hExplicitFalse.kill();

  const hFirst = adapter.start({ id: "rn-f", cwd: ".", systemPrompt: RULES, env: {}, emit() {}, onExit() {} });
  assert.equal(hFirst.rulesPending, undefined, "first start during handshake must report undefined");
  hFirst.kill();

  // First start rate-limit parked during handshake must not write a resendRules flag.
  let firstSpawn = 0;
  const rlAdapter = createAcpAdapter({
    provider: "antigravity-cli",
    mcp: false,
    resolved: { file: "/bin/fake", args: [] },
    spawnImpl: () => {
      firstSpawn++;
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => child.emit("exit", 1, null);
      child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
      child.stdin.on("data", (d) => {
        for (const l of String(d).split("\n").filter(Boolean)) {
          const m = JSON.parse(l);
          if (m.method === "initialize") {
            child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "429 rate limit exceeded" } });
          }
        }
      });
      return child;
    },
  });
  const runner = new Runner({ dir: tmp(), adapters: { "antigravity-cli": rlAdapter } });
  const id = runner.create({ provider: "antigravity-cli", cwd: ".", prompt: "hi", systemPrompt: RULES });
  await settle();
  assert.equal(firstSpawn, 1);
  const parked = runner.timeline(id).filter((e) => e.type === "parked").at(-1);
  assert.equal(parked?.sessionId, null);
  assert.equal("resendRules" in parked, false, "first-start handshake park must omit resendRules");
});

test("L1: parked resendRules flag is honoured when systemPrompt is null", async () => {
  const { runner, prompts } = makeHarness("grok", [
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => {
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", reason: "manual" } } });
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ], { grokModes: { currentModeId: "default", availableModes: [{ id: "default" }, { id: "ask" }] } });
  const id = runner.create({
    provider: "grok",
    cwd: ".",
    model: "grok-4.7",
    prompt: "review 1",
    meta: { role: "worker", profile: "Review", labels: { role: "worker", profile: "Review" } },
  });
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.park(id);
  await settle();
  const parked = runner.timeline(id).filter((e) => e.type === "parked").at(-1);
  assert.equal(parked?.systemPrompt, null);
  assert.equal(parked?.resendRules, true);
  runner._fold(id); // warm the incremental fold so we measure _parkedSpec's own reads only
  const origRead = runner.store.read.bind(runner.store);
  const origReadFrom = runner.store.readFrom.bind(runner.store);
  let reads = 0;
  runner.store.read = (...a) => { reads++; return origRead(...a); };
  runner.store.readFrom = (...a) => { reads++; return origReadFrom(...a); };
  assert.equal(runner._parkedSpec(id)?.resendRules, true, "_parkedSpec must honour resendRules even when systemPrompt is null");
  assert.equal(reads, 0, "_parkedSpec must read resendRules from the fold with no extra log read when systemPrompt is null");
  runner.store.read = origRead;
  runner.store.readFrom = origReadFrom;

  runner.send(id, "review 2");
  await settle();
  runner.send(id, "review 3");
  await settle();

  assert.equal(prompts[0], `${READ_ONLY_DENY_NOTE}\n\nreview 1`);
  assert.equal(prompts[1], "/compact");
  assert.equal(prompts[2], `${READ_ONLY_DENY_NOTE}\n\nreview 2`);
  assert.equal(prompts[3], "review 3");

  // Also verify explicit resendRules:false with systemPrompt:null overrides usage.compacted:true.
  const id2 = runner.create({
    provider: "grok",
    cwd: ".",
    model: "grok-4.7",
    prompt: "first",
    meta: { role: "worker", profile: "Review", labels: { role: "worker", profile: "Review" } },
  });
  await settle();
  runner.store.append(id2, "usage", { contextTokens: 50, compacted: true });
  runner.store.append(id2, "parked", { sessionId: "S", systemPrompt: null, resendRules: false });
  runner.store.append(id2, "status", { status: "parked" });
  runner.live.get(id2).parked = true;
  runner.kill(id2);
  runner.live.delete(id2);
  assert.equal(runner._parkedSpec(id2)?.resendRules, false);
});

async function checkFallbackResend({ failBeforeReady }) {
  const prompts = [];
  const resumedSessions = [];
  let spawnCount = 0;
  const adapter = createAcpAdapter({
    provider: "antigravity-cli",
    mcp: false,
    resolved: { file: "/bin/fake", args: [] },
    spawnImpl: () => {
      const n = ++spawnCount;
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => child.emit("exit", failBeforeReady && n === 2 ? 1 : null, "SIGTERM");
      child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
      child.stdin.on("data", (d) => {
        for (const l of String(d).split("\n").filter(Boolean)) {
          const m = JSON.parse(l);
          if (m.method === "initialize") {
            child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
          } else if (m.method === "_codex/hooks/list") {
            child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } });
          } else if (m.method === "session/new") {
            if (failBeforeReady && n === 2) {
              child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "429 rate limit exceeded" } });
            } else {
              child.push({ jsonrpc: "2.0", id: m.id, result: { sessionId: n === 1 ? "S-old" : "S-new" } });
            }
          } else if (m.method === "session/resume") {
            resumedSessions.push(m.params.sessionId);
            if (n === 2) {
              child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "session gone" } });
            } else {
              child.push({ jsonrpc: "2.0", id: m.id, result: {} });
            }
          } else if (m.method === "session/prompt") {
            const text = m.params.prompt.map((p) => p.text ?? "").join("");
            prompts.push(text);
            if (n === 1) {
              child.push({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "S-old", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "assistant reply 1" } } } });
            }
            child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
          }
        }
      });
      return child;
    },
  });
  const runner = new Runner({ dir: tmp(), adapters: { "antigravity-cli": adapter } });
  const id = runner.create({ provider: "antigravity-cli", cwd: ".", prompt: "turn 1", systemPrompt: RULES });
  await settle();
  runner.park(id);
  await settle();

  // Promptless resume falls back to session/new. No turn runs before the next park.
  runner.resume(id);
  await settle();
  assert.equal(spawnCount, 2);
  if (!failBeforeReady) {
    assert.equal(runner.status(id).status, "idle");
    runner.park(id);
    await settle();
  }
  const timeline = runner.timeline(id);
  const fallback = timeline.findLastIndex((e) => e.type === "resume_fallback");
  assert.ok(fallback >= 0);
  const afterFallback = timeline.slice(fallback + 1);
  assert.equal(runner.status(id).status, "parked");
  if (failBeforeReady) {
    assert.ok(afterFallback.some((e) => e.type === "error" && /429/.test(e.message)));
    assert.ok(afterFallback.every((e) => e.type !== "session"));
  }
  const parkedAfterFallback = afterFallback.findLast((e) => e.type === "parked");
  assert.equal(parkedAfterFallback?.sessionId, failBeforeReady ? "S-old" : "S-new");
  assert.equal(parkedAfterFallback?.resendRules, true);
  assert.equal(parkedAfterFallback?.resendPrimer, true);

  // The next resume succeeds and sends rules and primer once.
  runner.send(id, "continue after fallback park");
  await settle();
  runner.send(id, "later turn");
  await settle();

  assert.deepEqual(resumedSessions, ["S-old", failBeforeReady ? "S-old" : "S-new"]);
  assert.equal(prompts[0], `${RULES}\n\nturn 1`);
  assert.ok(prompts[1].startsWith(`${RULES}\n\n`), "rules must lead first turn after resuming empty fallback session");
  assert.match(prompts[1], /User: turn 1/, "primer must include prior user turn");
  assert.match(prompts[1], /Assistant: assistant reply 1/, "primer must include prior assistant reply");
  assert.ok(prompts[1].endsWith("\n\ncontinue after fallback park"));
  assert.equal(prompts[2], "later turn", "rules and primer must not repeat on later turns");

  runner.park(id);
  await settle();
  const parkedAfterTurn = runner.timeline(id).filter((e) => e.type === "parked").at(-1);
  assert.equal(parkedAfterTurn?.resendRules, false);
  assert.equal(parkedAfterTurn?.resendPrimer, undefined);
}

test("L2: fallback to session/new, park before first turn, then resume sends rules and primer once", () =>
  checkFallbackResend({ failBeforeReady: false }));

test("idea-4115: fallback rate-limited before sessionReady preserves rules and primer for recovery", () =>
  checkFallbackResend({ failBeforeReady: true }));

// --- idea-4285: Codex ACP 2.18.0 in-place compaction & capability propagation ---

function makeCodexHarness(handlers, { agentInfo = { name: "@agentclientprotocol/codex-acp", title: "Codex", version: "2.18.0" }, sendCommands = true, commands = [{ name: "compact", input: null }], sessionId = "S-codex" } = {}) {
  const prompts = [];
  const initRequests = [];
  let turnIdx = 0;
  let lastChild = null;
  const spawnImpl = () => {
    const child = new EventEmitter();
    lastChild = child;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
    child.stdin.on("data", (d) => {
      for (const l of String(d).split("\n").filter(Boolean)) {
        const m = JSON.parse(l);
        if (m.method === "initialize") {
          initRequests.push(m.params);
          child.push({
            jsonrpc: "2.0",
            id: m.id,
            result: {
              protocolVersion: 1,
              ...(agentInfo ? { agentInfo } : {}),
              agentCapabilities: { sessionCapabilities: { resume: {} } },
            },
          });
        } else if (m.method === "_codex/hooks/list") {
          child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } });
        } else if (m.method === "session/new") {
          child.push({
            jsonrpc: "2.0",
            id: m.id,
            result: {
              sessionId,
              configOptions: [{ id: "model", category: "model", currentValue: "gpt-6.2-sol", options: [{ value: "gpt-6.2-sol" }] }],
            },
          });
          if (sendCommands) {
            setImmediate(() => {
              upd(child, { sessionUpdate: "available_commands_update", availableCommands: commands }, sessionId);
            });
          }
        } else if (m.method === "session/prompt") {
          const text = m.params.prompt.map((p) => p.text ?? "").join("");
          prompts.push(text);
          const h = handlers[turnIdx++];
          if (h) h(child, m, text);
          else child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
        }
      }
    });
    return child;
  };
  const home = tmp();
  const agentsDir = path.join(home, "agents");
  const adapter = createAcpAdapter({ spawnImpl, provider: "codex", mcp: false, resolved: { file: "/bin/fake", args: [] } });
  const runner = new Runner({ dir: agentsDir, adapters: { codex: adapter } });
  return { runner, prompts, initRequests, home, getChild: () => lastChild };
}

test("idea-4285: Codex ACP 2.18.0 negotiates compaction capability, propagates through fold/snapshot/canCompact, and compacts with correlated completion + real post-compact usage", async () => {
  assert.equal(isCodexCompactAgentInfo({ name: "@agentclientprotocol/codex-acp", version: "2.18.0" }), true);
  assert.equal(isCodexCompactAgentInfo({ name: "@agentclientprotocol/codex-acp", version: "2.19.1" }), true);
  assert.equal(isCodexCompactAgentInfo({ name: "@agentclientprotocol/codex-acp", version: "2.14.1" }), false);
  assert.equal(isCodexCompactAgentInfo({ name: "@zed-industries/codex-acp", version: "0.16.0" }), false);
  assert.equal(isCodexCompactAgentInfo(undefined), false);

  const { runner, prompts, initRequests, home } = makeCodexHarness([
    (c, m) => {
      upd(c, { sessionUpdate: "usage_update", used: 220_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    (c, m) => {
      // Summarizer usage before completion must be held and never emitted as new context.
      upd(c, { sessionUpdate: "usage_update", used: 238_000, size: 258_400 }, "S-codex");
      // Foreign session & mismatched compactionId must be ignored.
      upd(c, { sessionUpdate: "compaction_update", compactionId: "foreign-op", status: "in_progress" }, "S-other");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-1", status: "in_progress" }, "S-codex");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "wrong-id", status: "completed" }, "S-codex");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-1", status: "completed" }, "S-codex");
      // Duplicate completion for the same compactionId must be ignored.
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-1", status: "completed" }, "S-codex");
      // Foreign post-compact usage must be ignored; real session post-compact usage is accepted.
      upd(c, { sessionUpdate: "usage_update", used: 1000, size: 258_400 }, "S-other");
      upd(c, { sessionUpdate: "usage_update", used: 42_000, size: 258_400 }, "S-codex");
      // PromptResponse.usage (summarizer output) must NOT overwrite the real post-compact usage_update.
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 238_000, outputTokens: 9_500 } } });
    },
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ]);

  const id = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "turn 1", systemPrompt: RULES });
  await settle();

  assert.deepEqual(initRequests[0]?.clientCapabilities, { session: { compaction: {} } });
  const rec = runner.status(id);
  assert.equal(rec.compactSupported, true);
  assert.equal(canCompact(toAgent(rec)), true);
  const syncSnap = readRunnerAgentSync(id, { home, liveness: null });
  assert.equal(syncSnap?.compactSupported, true);
  assert.equal(canCompact(syncSnap), true);

  // Verify fold-index save/load round-trip preserves compactSupported.
  const f = newFold();
  for (const e of runner.timeline(id)) foldEvent(f, e);
  f.offset = 100;
  assert.equal(loadFold(saveFold(f)).compactSupported, true);

  runner.send(id, "/compact");
  await settle();
  runner.send(id, "turn 2");
  await settle();
  runner.send(id, "turn 3");
  await settle();

  assert.equal(prompts[0], `${RULES}\n\nturn 1`);
  assert.equal(prompts[1], "/compact");
  assert.equal(prompts[2], `${RULES}\n\nturn 2`);
  assert.equal(prompts[3], "turn 3");

  const tl = runner.timeline(id);
  const compacted = tl.filter((e) => e.type === "compacted");
  assert.equal(compacted.length, 1, "exactly one compacted boundary despite duplicate and foreign events");
  assert.equal(compacted[0].before, 220_000);
  assert.equal(compacted[0].trigger, "manual");
  assert.equal(compacted[0].unmeasured, true);

  const usages = tl.filter((e) => e.type === "usage");
  assert.equal(usages.some((u) => u.contextTokens === 238_000), false, "summarizer usage_update must never leak");
  assert.equal(usages.some((u) => u.contextTokens === 1000), false, "foreign session usage_update must be ignored");
  assert.equal(usages.some((u) => u.contextTokens === 9_500 && u.estimated === true), false, "PromptResponse.usage estimate must never overwrite real post-compact usage");
  const postCompactUsage = usages.find((u) => u.contextTokens === 42_000);
  assert.ok(postCompactUsage, "real post-compact usage_update recorded");
  assert.equal(postCompactUsage.compacted, undefined);
  assert.equal(postCompactUsage.estimated, undefined);
});

test("idea-4285: Codex legacy 0.16.0 / missing compact command stays fail-closed on snapshot/fold and never manufactures compaction", async () => {
  const { runner, home } = makeCodexHarness(
    [
      (c, m) => {
        upd(c, { sessionUpdate: "usage_update", used: 200_000, size: 258_400 }, "S-codex");
        c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      },
      (c, m) => {
        // Legacy adapter has no compaction_update; even with outputTokens it must never manufacture compacted or fake drop.
        c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 200_000, outputTokens: 5_000 } } });
      },
    ],
    { agentInfo: { name: "@zed-industries/codex-acp", version: "0.16.0" }, sendCommands: false },
  );

  const id = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "turn 1", systemPrompt: RULES });
  await settle();
  const rec = runner.status(id);
  assert.equal(rec.compactSupported, false);
  assert.equal(canCompact(toAgent(rec)), false);
  const syncSnap = readRunnerAgentSync(id, { home, liveness: null });
  assert.equal(syncSnap?.compactSupported, false);
  assert.equal(canCompact(syncSnap), false);

  runner.send(id, "/compact");
  await settle();
  const tl = runner.timeline(id);
  assert.equal(tl.filter((e) => e.type === "compacted").length, 0, "legacy codex must never manufacture compacted");
  assert.equal(runner.status(id).usage?.contextTokens, 200_000, "summarizer output must not drop context meter");
});

test("idea-4285: Codex compaction_update completed without post-compact usage_update emits no estimate from PromptResponse.usage", async () => {
  const { runner } = makeCodexHarness([
    (c, m) => {
      upd(c, { sessionUpdate: "usage_update", used: 210_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    (c, m) => {
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-nometer", status: "in_progress" }, "S-codex");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-nometer", status: "completed" }, "S-codex");
      // No post-compact usage_update arrives; only summarizer PromptResponse.usage.
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 210_000, outputTokens: 8_000 } } });
    },
  ]);

  const id = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "turn 1", systemPrompt: RULES });
  await settle();
  runner.send(id, "/compact");
  await settle();

  const tl = runner.timeline(id);
  const compacted = tl.filter((e) => e.type === "compacted");
  assert.equal(compacted.length, 1);
  assert.equal(compacted[0].unmeasured, true);
  assert.equal(runner.status(id).usage?.contextTokens, 210_000, "meter must stay at pre-compact 210k without real post-compact usage_update");
});

test("idea-4285: Codex compaction_update failed/cancelled never logs raw provider error text, emits no compacted, and discards held summarizer usage", async () => {
  const RAW_SECRET = "RAW_PROVIDER_ERROR_sk-secret-9999";
  const { runner, prompts } = makeCodexHarness([
    (c, m) => {
      upd(c, { sessionUpdate: "usage_update", used: 205_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    (c, m) => {
      upd(c, { sessionUpdate: "usage_update", used: 215_000, size: 258_400 }, "S-codex");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-fail", status: "in_progress" }, "S-codex");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-fail", status: "failed", error: RAW_SECRET }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 215_000, outputTokens: 1_200 } } });
    },
    (c, m) => {
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-cancel", status: "in_progress" }, "S-codex");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-cancel", status: "cancelled" }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "cancelled" } });
    },
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
  ]);

  const id = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "t1", systemPrompt: RULES });
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.send(id, "/compact");
  await settle();
  runner.send(id, "t2");
  await settle();

  const tl = runner.timeline(id);
  assert.equal(tl.filter((e) => e.type === "compacted").length, 0);
  const compacting = tl.filter((e) => e.type === "compacting");
  assert.ok(compacting.some((e) => e.active === false && e.result === "failed" && e.error === undefined));
  assert.ok(compacting.some((e) => e.active === false && e.result === "cancelled"));
  assert.equal(JSON.stringify(tl).includes(RAW_SECRET), false, "raw provider error text must never be logged");
  assert.equal(runner.status(id).usage?.contextTokens, 205_000, "held summarizer usage must be discarded on failure/cancel");
  assert.equal(prompts[3], "t2", "failed/cancelled compaction must not re-arm rules");
});

test("idea-4285 H1: replacement session omitting compactSupported resets capability in both folds and ignores foreign compactSessionId", () => {
  const lines = [
    { seq: 0, ts: 1, type: "created", provider: "codex", model: "gpt-6.2-sol", cwd: ".", meta: {} },
    { seq: 1, ts: 2, type: "session", sessionId: "S1", compactSupported: false, modes: [], models: [] },
    { seq: 2, ts: 3, type: "session", compactSupported: true, compactSessionId: "S1" },
  ];
  const f1 = newFold();
  const b1 = newFoldState();
  for (const e of lines) { foldEvent(f1, e); feedFoldLine(b1, JSON.stringify(e)); }
  assert.equal(f1.sessionId, "S1");
  assert.equal(f1.compactSupported, true);
  assert.equal(canCompact(finishFold("rn-h1", b1, null, process.env, null)), true);

  // Replacement session S2 omits compactSupported (e.g. legacy 0.16.0): must reset to undefined (fail-closed).
  const replace = { seq: 3, ts: 4, type: "session", sessionId: "S2", modes: [], models: [] };
  foldEvent(f1, replace);
  feedFoldLine(b1, JSON.stringify(replace));
  assert.equal(f1.sessionId, "S2");
  assert.equal(f1.compactSupported, undefined);
  f1.offset = 123;
  assert.equal(loadFold(saveFold(f1)).compactSupported, undefined);
  const snap2 = finishFold("rn-h1", b1, null, process.env, null);
  assert.equal(snap2.sessionId, "S2");
  assert.equal(snap2.compactSupported, undefined);
  assert.equal(canCompact(snap2), false);

  // Late partial session update tagged with old compactSessionId S1 must be ignored once on S2.
  const stalePartial = { seq: 4, ts: 5, type: "session", compactSupported: true, compactSessionId: "S1" };
  foldEvent(f1, stalePartial);
  feedFoldLine(b1, JSON.stringify(stalePartial));
  assert.equal(f1.compactSupported, undefined);
  assert.equal(canCompact(finishFold("rn-h1", b1, null, process.env, null)), false);
});

test("idea-4285 M1: same-chunk setup response + available_commands_update and reversed ordering work for own session while rejecting foreign session", async () => {
  for (const mode of ["same-chunk", "reversed", "foreign"]) {
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => child.emit("exit", null, "SIGTERM");
      child.stdin.on("data", (d) => {
        for (const l of String(d).split("\n").filter(Boolean)) {
          const m = JSON.parse(l);
          if (m.method === "initialize") {
            child.stdout.write(JSON.stringify({
              jsonrpc: "2.0",
              id: m.id,
              result: { protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" }, agentCapabilities: {} },
            }) + "\n");
          } else if (m.method === "_codex/hooks/list") {
            child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not found" } }) + "\n");
          } else if (m.method === "session/new") {
            const resp = JSON.stringify({
              jsonrpc: "2.0",
              id: m.id,
              result: {
                sessionId: "S-own",
                configOptions: [{ id: "model", category: "model", currentValue: "gpt-6.2-sol", options: [{ value: "gpt-6.2-sol" }] }],
              },
            });
            const offerSid = mode === "foreign" ? "S-foreign" : "S-own";
            const offer = JSON.stringify({
              jsonrpc: "2.0",
              method: "session/update",
              params: { sessionId: offerSid, update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", input: null }] } },
            });
            if (mode === "same-chunk") child.stdout.write(resp + "\n" + offer + "\n");
            else if (mode === "reversed") child.stdout.write(offer + "\n" + resp + "\n");
            else child.stdout.write(offer + "\n" + resp + "\n");
          } else if (m.method === "session/prompt") {
            child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }) + "\n");
          }
        }
      });
      return child;
    };
    const home = tmp();
    const adapter = createAcpAdapter({ spawnImpl, provider: "codex", mcp: false, resolved: { file: "/bin/fake", args: [] } });
    const runner = new Runner({ dir: path.join(home, "agents"), adapters: { codex: adapter } });
    const id = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "hi" });
    await settle();
    const snap = toAgent(runner.status(id));
    assert.equal(snap.sessionId, "S-own", mode);
    assert.equal(snap.compactSupported, mode !== "foreign", mode);
    assert.equal(canCompact(snap), mode !== "foreign", mode);
  }
});

test("idea-4285 M2: normal-turn auto-compaction holds and discards summarizer usage (on both completed and failed) while retaining valid ordinary usage", async () => {
  const { runner } = makeCodexHarness([
    // Turn 1: ordinary usage -> auto-compact in_progress -> summarizer usage (held/discarded) -> completed -> post-compact ordinary usage (retained).
    (c, m) => {
      upd(c, { sessionUpdate: "usage_update", used: 180_000, size: 258_400 }, "S-codex");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "auto-ok", status: "in_progress" }, "S-codex");
      upd(c, { sessionUpdate: "usage_update", used: 245_000, size: 258_400 }, "S-codex");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "auto-ok", status: "completed" }, "S-codex");
      upd(c, { sessionUpdate: "usage_update", used: 52_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    // Turn 2: ordinary usage -> auto-compact in_progress -> summarizer usage (held/discarded) -> failed -> subsequent ordinary usage (retained).
    (c, m) => {
      upd(c, { sessionUpdate: "usage_update", used: 190_000, size: 258_400 }, "S-codex");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "auto-fail", status: "in_progress" }, "S-codex");
      upd(c, { sessionUpdate: "usage_update", used: 250_000, size: 258_400 }, "S-codex");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "auto-fail", status: "failed", error: "SECRET_AUTO_ERR" }, "S-codex");
      upd(c, { sessionUpdate: "usage_update", used: 195_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
  ]);

  const id = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "normal 1", systemPrompt: RULES });
  await settle();
  runner.send(id, "normal 2");
  await settle();

  const tl = runner.timeline(id);
  const usages = tl.filter((e) => e.type === "usage").map((e) => e.contextTokens);
  assert.equal(usages.includes(245_000), false, "auto-compact summarizer usage (completed) must be discarded");
  assert.equal(usages.includes(250_000), false, "auto-compact summarizer usage (failed) must be discarded");
  assert.equal(usages.includes(180_000), true, "ordinary usage before auto-compact retained");
  assert.equal(usages.includes(52_000), true, "ordinary usage after auto-compact retained");
  assert.equal(usages.includes(195_000), true, "ordinary usage after failed auto-compact retained");
  assert.equal(JSON.stringify(tl).includes("SECRET_AUTO_ERR"), false, "raw error text never logged");
  const compacted = tl.filter((e) => e.type === "compacted");
  assert.equal(compacted.length, 1);
  assert.equal(compacted[0].trigger, "auto");
});

test("idea-4285 M3: bounded per-session replay retention still ignores stale completed/failed events after >128 compactions", async () => {
  const { runner } = makeCodexHarness([
    (c, m) => {
      for (let i = 0; i < 135; i++) {
        upd(c, { sessionUpdate: "compaction_update", compactionId: `c-${i}`, status: "in_progress" }, "S-codex");
        upd(c, { sessionUpdate: "compaction_update", compactionId: `c-${i}`, status: "completed" }, "S-codex");
      }
      // Replay evicted c-0 completed and recent c-134 completed without a new active in_progress: both must be ignored.
      upd(c, { sessionUpdate: "compaction_update", compactionId: "c-0", status: "completed" }, "S-codex");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "c-134", status: "completed" }, "S-codex");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "c-0", status: "failed" }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
  ]);

  const id = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "many auto" });
  await settle();
  const compacted = runner.timeline(id).filter((e) => e.type === "compacted");
  assert.equal(compacted.length, 135, "replayed evicted and recent completed events must both be ignored");
});

test("idea-4285 M1 (r2): latest same-session command offer wins across setup and withdrawal invalidates cached offers", async () => {
  const spawnImpl = () => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    child.stdin.on("data", (d) => {
      for (const l of String(d).split("\n").filter(Boolean)) {
        const m = JSON.parse(l);
        if (m.method === "initialize") {
          child.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: m.id,
            result: { protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" }, agentCapabilities: {} },
          }) + "\n");
        } else if (m.method === "_codex/hooks/list") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not found" } }) + "\n");
        } else if (m.method === "session/new") {
          // Pre-bind offer advertising compact arrives in same chunk as session/new response (which triggers set_config_option).
          const offer = JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "S-withdraw", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", input: null }] } },
          });
          const resp = JSON.stringify({
            jsonrpc: "2.0",
            id: m.id,
            result: {
              sessionId: "S-withdraw",
              configOptions: [{ id: "model", category: "model", currentValue: "other-model", options: [{ value: "other-model" }, { value: "gpt-6.2-sol" }] }],
            },
          });
          child.stdout.write(offer + "\n" + resp + "\n");
        } else if (m.method === "session/set_config_option") {
          // Mid-setup withdrawal for the same session must override the earlier cached offer.
          child.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: { sessionId: "S-withdraw", update: { sessionUpdate: "available_commands_update", availableCommands: [{ name: "review", input: null }] } },
          }) + "\n");
          child.stdout.write(JSON.stringify({
            jsonrpc: "2.0",
            id: m.id,
            result: { configOptions: [{ id: "model", category: "model", currentValue: "gpt-6.2-sol", options: [{ value: "gpt-6.2-sol" }] }] },
          }) + "\n");
        } else if (m.method === "session/prompt") {
          child.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }) + "\n");
        }
      }
    });
    return child;
  };
  const home = tmp();
  const adapter = createAcpAdapter({ spawnImpl, provider: "codex", mcp: false, resolved: { file: "/bin/fake", args: [] } });
  const runner = new Runner({ dir: path.join(home, "agents"), adapters: { codex: adapter } });
  const id = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "hi" });
  await settle();
  const snap = toAgent(runner.status(id));
  assert.equal(snap.sessionId, "S-withdraw");
  assert.equal(snap.compactSupported, false, "mid-setup withdrawal must invalidate cached pre-bind offer");
  assert.equal(canCompact(snap), false);
});

test("idea-4285 H1 (r2): runner-side compactGuard enforces idle/session/capability at admission and drops stale queued work across session replacement", async () => {
  let holdResolve = null;
  const { runner, prompts, getChild } = makeCodexHarness([
    (c, m) => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }),
    (c, m) => { holdResolve = () => c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } }); },
  ]);
  const id = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "t1" });
  await settle();
  assert.equal(runner.status(id).compactSupported, true);

  // Wrong expectedSessionId refused synchronously before logging input.
  const beforeInputs = runner.timeline(id).filter((e) => e.type === "input").length;
  const badSid = runner.send(id, "/compact", { serverPing: true, compactGuard: { requireIdle: true, requireCompactSupported: true, expectedSessionId: "S-stale", expectedRole: null, expectedTeam: null, expectedLane: null, expectedArchived: false } });
  assert.deepEqual(badSid, { queued: false, rejected: true, reason: "session-changed" });
  assert.equal(runner.timeline(id).filter((e) => e.type === "input").length, beforeInputs);

  // Busy turn refused synchronously before logging input.
  runner.send(id, "long turn");
  await settle(2);
  const busyRes = runner.send(id, "/compact", { serverPing: true, compactGuard: { requireIdle: true, requireCompactSupported: true, expectedSessionId: "S-codex", expectedRole: null, expectedTeam: null, expectedLane: null, expectedArchived: false } });
  assert.deepEqual(busyRes, { queued: false, rejected: true, reason: "busy" });
  assert.equal(runner.timeline(id).filter((e) => e.type === "input").length, beforeInputs + 1);
  holdResolve?.();
  await settle();

  // Capability withdrawn -> refused synchronously before logging input.
  upd(getChild(), { sessionUpdate: "available_commands_update", availableCommands: [] }, "S-codex");
  await settle(2);
  assert.equal(runner.status(id).compactSupported, false);
  const noCapRes = runner.send(id, "/compact", { serverPing: true, compactGuard: { requireIdle: true, requireCompactSupported: true, expectedSessionId: "S-codex", expectedRole: null, expectedTeam: null, expectedLane: null, expectedArchived: false } });
  assert.deepEqual(noCapRes, { queued: false, rejected: true, reason: "no-compact" });

  // Re-offer compact, then simulate a queued compact job crossing session replacement in _deliverJob.
  upd(getChild(), { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", input: null }] }, "S-codex");
  await settle(2);
  assert.equal(runner.status(id).compactSupported, true);
  const promptsBefore = prompts.length;
  const liveEntry = runner.live.get(id);
  liveEntry.sessionId = "S-replaced";
  runner._deliverJob({
    id,
    family: "codex",
    text: "/compact",
    images: [],
    compactGuard: { requireIdle: true, requireCompactSupported: true, expectedSessionId: "S-codex" },
  });
  await settle(2);
  assert.equal(prompts.length, promptsBefore, "stale queued /compact must never be delivered after session replacement");
  const cancelledEv = runner.timeline(id).filter((e) => e.type === "compacting" && e.result === "cancelled" && e.trigger === "manual");
  assert.ok(cancelledEv.length >= 1, "dropped queued compact emits explicit manual cancelled compacting event");
});

test("idea-4285 H1 (r3): runner recovery drops transient server-managed /compact with explicit settlement while replaying ordinary queued work", async () => {
  const prompts1 = [];
  const prompts2 = [];
  const makeAdapter = (prompts) => createAcpAdapter({
    provider: "codex",
    mcp: false,
    resolved: { file: "/bin/fake", args: [] },
    spawnImpl: () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => child.emit("exit", null, "SIGTERM");
      child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
      child.stdin.on("data", (d) => {
        for (const l of String(d).split("\n").filter(Boolean)) {
          const m = JSON.parse(l);
          if (m.method === "initialize") {
            child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" }, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
          } else if (m.method === "_codex/hooks/list") {
            child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not found" } });
          } else if (m.method === "session/new") {
            child.push({ jsonrpc: "2.0", id: m.id, result: { sessionId: "S-rec", configOptions: [{ id: "model", category: "model", currentValue: "gpt-6.2-sol", options: [{ value: "gpt-6.2-sol" }] }] } });
            setImmediate(() => upd(child, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", input: null }] }, "S-rec"));
          } else if (m.method === "session/resume") {
            child.push({ jsonrpc: "2.0", id: m.id, result: { configOptions: [{ id: "model", category: "model", currentValue: "gpt-6.2-sol", options: [{ value: "gpt-6.2-sol" }] }] } });
          } else if (m.method === "session/prompt") {
            const text = m.params.prompt.map((p) => p.text ?? "").join("");
            prompts.push(text);
            child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
          }
        }
      });
      return child;
    },
  });

  const dir = path.join(tmp(), "agents");
  const runner1 = new Runner({ dir, adapters: { codex: makeAdapter(prompts1) }, turnCaps: { codex: 1, other: 1 } });
  const id = runner1.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "initial" });
  await settle();
  assert.equal(runner1.status(id).compactSupported, true);

  // Simulate a queued managed /compact + an ordinary queued follow-up sitting in the log when the runner restarts.
  const cEv = runner1.store.append(id, "input", { text: "/compact", serverPing: true, ownTurn: true, compactManaged: true, compactSessionId: "S-rec" });
  runner1.store.append(id, "status", { status: "queued", ahead: 1 });
  runner1.store.append(id, "input", { text: "ordinary follow-up after restart", ownTurn: true });
  runner1.store.append(id, "status", { status: "queued", ahead: 2 });
  runner1.kill(id);

  // Fresh runner boots on the same log dir and recovers queued work.
  const runner2 = new Runner({ dir, adapters: { codex: makeAdapter(prompts2) } });
  const recovered = runner2.recoverQueued();
  await settle(10);

  assert.ok(recovered.includes(id), "ordinary queued follow-up must still be recovered");
  assert.equal(prompts2.some((p) => p.includes("/compact")), false, "transient managed /compact must never replay unguarded on recovery");
  assert.equal(prompts2.some((p) => p.includes("ordinary follow-up after restart")), true, "ordinary queued work must replay unchanged");
  const tl = runner2.timeline(id);
  const settled = tl.find((e) => e.type === "compacting" && e.preDelivery === true && e.result === "cancelled" && e.reason === "runner-recovery" && e.compactInputSeq === cEv.seq);
  assert.ok(settled, "H2: dropped managed compaction emits single atomic durable preDelivery event");
  assert.equal(runner2._fold(id).pending.some((p) => p.seq === cEv.seq), false, "H2: single durable event atomically consumes managed input seq from fold pending");
});

test("idea-4285 H2+H3+cancel (r3): real Runner + ACP + reduceTurn + createCompactor survives ordinary input queued during compaction and handles normal cancellation", async () => {
  let releaseCompact = null;
  const { runner, prompts } = makeCodexHarness([
    // Turn 1: initial usage at 220k
    (c, m) => {
      upd(c, { sessionUpdate: "usage_update", used: 220_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    // Turn 2: /compact holds briefly so an ordinary follow-up input is queued mid-compaction
    (c, m) => {
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-live-1", status: "in_progress" }, "S-codex");
      releaseCompact = () => {
        upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-live-1", status: "completed" }, "S-codex");
        upd(c, { sessionUpdate: "usage_update", used: 44_000, size: 258_400 }, "S-codex");
        c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      };
    },
    // Turn 3: ordinary queued follow-up runs after /compact
    (c, m) => {
      upd(c, { sessionUpdate: "usage_update", used: 210_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    // Turn 4: second /compact gets cancelled normally
    (c, m) => {
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-cancel-2", status: "in_progress" }, "S-codex");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-cancel-2", status: "cancelled" }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "cancelled" } });
    },
  ]);

  const listeners = new Set();
  const turns = new Map();
  const emit = (ev) => { for (const l of listeners) l(ev); };
  runner.subscribe((agentId, e) => {
    if (e.type === "compacted" || e.type === "compacting") {
      emit({
        kind: "timeline",
        agentId,
        seq: e.seq,
        type: e.type,
        ...(typeof e.active === "boolean" ? { active: e.active } : {}),
        ...(typeof e.result === "string" ? { result: e.result } : {}),
        ...(typeof e.trigger === "string" ? { trigger: e.trigger } : {}),
        ...(typeof e.sessionId === "string" ? { sessionId: e.sessionId } : {}),
        ...(Number.isSafeInteger(e.compactInputSeq) ? { compactInputSeq: e.compactInputSeq } : {}),
      });
    }
    const t = turns.get(agentId) ?? turns.set(agentId, { status: "idle" }).get(agentId);
    const lc = reduceTurn(t, e);
    if (lc) {
      emit({
        ...lc,
        agentId,
        ...(Number.isSafeInteger(e.seq) ? { seq: e.seq } : {}),
        ...(Number.isSafeInteger(e.compactInputSeq) ? { compactInputSeq: e.compactInputSeq } : {}),
      });
    }
  });
  const backend = {
    subscribeEvents(l) { listeners.add(l); return () => listeners.delete(l); },
    async fetchAgent(agentId) { return { agent: toAgent(runner.status(agentId)) }; },
    async updateAgent(agentId, body) { runner.updateMeta(agentId, { labels: body.labels }); },
    async updateLabelsIf(agentId, body) { return runner.updateLabelsIf(agentId, body); },
    async sendAgentPrompt(agentId, text, opts) { return { ok: true, ...runner.send(agentId, text, opts) }; },
  };
  const compactor = createCompactor({ runner: backend, timeoutMs: 800, settleMs: 120, idlePollMs: 20, readEvents: (agentId) => runner.timeline(agentId) });

  const id = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "turn 1", systemPrompt: RULES });
  await settle();
  const snap1 = toAgent(runner.status(id));
  assert.equal(canCompact(snap1), true);

  // Start managed /compact; while it is running, queue an ordinary follow-up input (H3: must NOT break same-turn measurement).
  const runP = compactor.run(snap1, { focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" } });
  await settle(3);
  runner.send(id, "ordinary follow-up queued during compact");
  await settle(2);
  releaseCompact?.();
  const res1 = await runP;
  assert.equal(res1.outcome, "ok");
  assert.equal(res1.after, 44_000);
  await settle();
  assert.ok(prompts.some((p) => p.includes("ordinary follow-up queued during compact")), "queued ordinary input runs on next turn");

  // Normal cancellation on real Runner + ACP + compactor fails closed promptly as counted owned + attemptPin.
  const snap2 = toAgent(runner.status(id));
  assert.equal(snap2.tokenUsage?.contextWindowUsedTokens, 210_000);
  const res2 = await compactor.run(snap2, { focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "2" } });
  assert.equal(res2.outcome, "failed");
  assert.equal(res2.reason, "compact-failed");
  assert.equal(res2.uncounted, undefined);
  assert.equal(res2.labelOwnership, "owned");
  assert.ok(res2.attemptPin?.ifLabels?.["vs.compact-attempt-id"]?.[0]);
});

test("idea-4285 H1 (r4): guarded queued /compact rejected at delivery consumes exact input, restores idle when empty, preserves ordinary queued work, and allows new /compact after reoffer", async () => {
  for (const withOrdinaryJob of [false, true]) {
    let releaseBlocker = null;
    const promptsByAgent = { blocker: [], target: [] };
    let targetChild = null;
    let spawnCount = 0;
    const spawnImpl = () => {
      const role = spawnCount++ === 0 ? "blocker" : "target";
      const sid = role === "blocker" ? "S-blocker" : "S-target";
      const child = new EventEmitter();
      if (role === "target") targetChild = child;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => child.emit("exit", null, "SIGTERM");
      child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
      child.stdin.on("data", (d) => {
        for (const l of String(d).split("\n").filter(Boolean)) {
          const m = JSON.parse(l);
          if (m.method === "initialize") {
            child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" }, agentCapabilities: {} } });
          } else if (m.method === "_codex/hooks/list") {
            child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not found" } });
          } else if (m.method === "session/new") {
            child.push({ jsonrpc: "2.0", id: m.id, result: { sessionId: sid, configOptions: [{ id: "model", category: "model", currentValue: "gpt-6.2-sol", options: [{ value: "gpt-6.2-sol" }] }] } });
            setImmediate(() => upd(child, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", input: null }] }, sid));
          } else if (m.method === "session/prompt") {
            const text = m.params.prompt.map((p) => p.text ?? "").join("");
            promptsByAgent[role].push(text);
            if (role === "blocker" && text === "hold slot") {
              releaseBlocker = () => child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
            } else if (role === "target" && text === "/compact") {
              upd(child, { sessionUpdate: "compaction_update", compactionId: `c-${promptsByAgent.target.length}`, status: "in_progress" }, sid);
              upd(child, { sessionUpdate: "compaction_update", compactionId: `c-${promptsByAgent.target.length}`, status: "completed" }, sid);
              upd(child, { sessionUpdate: "usage_update", used: 40_000, size: 258_400 }, sid);
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
            } else {
              child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
            }
          }
        }
      });
      return child;
    };

    const dir = path.join(tmp(), "agents");
    const adapter = createAcpAdapter({ spawnImpl, provider: "codex", mcp: false, resolved: { file: "/bin/fake", args: [] } });
    // turnCaps codex=1 so blocker holding a turn forces target's guarded /compact to queue behind the family cap.
    const runner = new Runner({ dir, adapters: { codex: adapter }, turnCaps: { codex: 1, other: 1 } });
    const blockerId = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "b0" });
    await settle();
    const targetId = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "t0" });
    await settle();
    assert.equal(runner.status(targetId).compactSupported, true);

    // Hold the single codex turn slot with blocker.
    const ordReceipt = runner.send(blockerId, "hold slot");
    assert.equal("inputSeq" in ordReceipt, false, "M3: ordinary receipt must omit inputSeq");
    await settle(3);

    // Queue guarded /compact on idle target (queued behind family cap).
    const compactReceipt = runner.send(targetId, "/compact", {
      serverPing: true,
      compactGuard: { requireIdle: true, requireCompactSupported: true, expectedSessionId: "S-target", expectedRole: null, expectedTeam: null, expectedLane: null, expectedArchived: false },
    });
    assert.equal(compactReceipt.queued, true);
    assert.ok(Number.isSafeInteger(compactReceipt.inputSeq), "guarded receipt returns inputSeq");

    if (withOrdinaryJob) {
      const followReceipt = runner.send(targetId, "ordinary queued work");
      assert.equal("inputSeq" in followReceipt, false, "M3: ordinary follow-up receipt omits inputSeq");
    }

    // Withdraw compact capability BEFORE the slot opens.
    upd(targetChild, { sessionUpdate: "available_commands_update", availableCommands: [] }, "S-target");
    await settle(2);
    assert.equal(runner.status(targetId).compactSupported, false);

    // Release blocker slot -> target's queued /compact is rejected at delivery.
    releaseBlocker?.();
    await settle(6);

    assert.equal(promptsByAgent.target.includes("/compact"), false, "withdrawn /compact must not be delivered");
    const tl = runner.timeline(targetId);
    assert.ok(
      tl.some((e) => e.type === "compacting" && e.preDelivery === true && e.result === "cancelled" && e.compactInputSeq === compactReceipt.inputSeq),
      "H2: delivery rejection emits single atomic durable preDelivery cancelled event",
    );
    assert.equal(
      runner._fold(targetId).pending.some((p) => p.seq === compactReceipt.inputSeq),
      false,
      `H2: exact inputSeq ${compactReceipt.inputSeq} atomically consumed from fold pending`,
    );
    assert.equal(runner.status(targetId).status, "idle", "visible status must be restored to idle (never stuck queued)");
    if (withOrdinaryJob) {
      assert.equal(promptsByAgent.target.includes("ordinary queued work"), true, "ordinary queued job runs cleanly in order");
    }

    // Reoffer compact capability -> a fresh /compact now succeeds cleanly.
    upd(targetChild, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", input: null }] }, "S-target");
    await settle(2);
    assert.equal(runner.status(targetId).compactSupported, true);
    const retryReceipt = runner.send(targetId, "/compact", {
      serverPing: true,
      compactGuard: { requireIdle: true, requireCompactSupported: true, expectedSessionId: "S-target", expectedRole: null, expectedTeam: null, expectedLane: null, expectedArchived: false },
    });
    assert.equal(retryReceipt.rejected, undefined);
    await settle(6);
    assert.equal(promptsByAgent.target.filter((p) => p === "/compact").length, 1, "new /compact after reoffer succeeds");
  }
});

test("idea-4285 H2+M2 (r4): actual HTTP -> RunnerBackend -> Runner ignores interleaved untagged background failure and settles correlated managed /compact", async () => {
  let releaseCompact = null;
  const { runner, home } = makeCodexHarness([
    (c, m) => {
      upd(c, { sessionUpdate: "usage_update", used: 220_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    (c, m) => {
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-http-1", status: "in_progress" }, "S-codex");
      releaseCompact = () => {
        upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-http-1", status: "completed" }, "S-codex");
        upd(c, { sessionUpdate: "usage_update", used: 41_000, size: 258_400 }, "S-codex");
        c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      };
    },
  ]);
  const token = "test-tok-h2m2";
  const server = createServer(runner, { token });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  writeDiscovery(home, { port, token });
  const client = new RunnerClient({ home, env: {} });
  const backend = new RunnerBackend({ client });
  const compactor = createCompactor({
    runner: backend,
    timeoutMs: 1000,
    settleMs: 150,
    idlePollMs: 20,
    readEvents: (agentId) => runner.timeline(agentId),
  });
  try {
    const id = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "t1", systemPrompt: RULES });
    await settle(6);
    const snap = (await backend.fetchAgent(id)).agent;
    assert.equal(canCompact(snap), true);

    const runP = compactor.run(snap, {
      focus: "keep",
      cap: 150_000,
      armed: true,
      labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" },
    });
    await settle(4);
    // Inject an interleaved UNTAGGED background failure into backend listeners: strictManaged must ignore it.
    backend.emitEvent({ kind: "turn_ended", agentId: id, outcome: { kind: "failed" }, seq: 9999 });
    backend.emitEvent({ kind: "timeline", agentId: id, type: "compacting", active: false, result: "failed", trigger: "manual", sessionId: "S-codex", seq: 9999 });
    await settle(2);
    releaseCompact?.();
    const res = await runP;
    assert.equal(res.outcome, "ok");
    assert.equal(res.after, 41_000);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("idea-4285 H2 (r5): actual HTTP -> RunnerBackend -> Runner revalidates role/lane authority at admission and queued delivery with unchanged session", async () => {
  let releaseBlocker = null;
  const promptsByRole = { blocker: [], lead: [] };
  let spawnCount = 0;
  const spawnImpl = () => {
    const which = spawnCount++ === 0 ? "blocker" : "lead";
    const sid = which === "blocker" ? "S-blk-h2" : "S-lead-h2";
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
    child.stdin.on("data", (d) => {
      for (const l of String(d).split("\n").filter(Boolean)) {
        const m = JSON.parse(l);
        if (m.method === "initialize") {
          child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" }, agentCapabilities: {} } });
        } else if (m.method === "_codex/hooks/list") {
          child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not found" } });
        } else if (m.method === "session/new") {
          child.push({ jsonrpc: "2.0", id: m.id, result: { sessionId: sid, configOptions: [{ id: "model", category: "model", currentValue: "gpt-6.2-sol", options: [{ value: "gpt-6.2-sol" }] }] } });
          setImmediate(() => upd(child, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", input: null }] }, sid));
        } else if (m.method === "session/prompt") {
          const text = m.params.prompt.map((p) => p.text ?? "").join("");
          promptsByRole[which].push(text);
          if (which === "blocker" && text === "hold") {
            releaseBlocker = () => child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
          } else {
            child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
          }
        }
      }
    });
    return child;
  };

  const home = tmp();
  const dir = path.join(home, "agents");
  const adapter = createAcpAdapter({ spawnImpl, provider: "codex", mcp: false, resolved: { file: "/bin/fake", args: [] } });
  const runner = new Runner({ dir, adapters: { codex: adapter }, turnCaps: { codex: 1, other: 1 } });
  const token = "test-tok-h2-auth";
  const server = createServer(runner, { token });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  writeDiscovery(home, { port, token });
  const client = new RunnerClient({ home, env: {} });
  const backend = new RunnerBackend({ client });
  try {
    const blockerId = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "b0" });
    await settle();
    const leadId = runner.create({
      provider: "codex",
      cwd: ".",
      model: "gpt-6.2-sol",
      prompt: "l0",
      meta: { role: "lead", team: "vibesquad", lane: "solid", labels: { role: "lead", team: "vibesquad", lane: "solid" } },
    });
    await settle();
    assert.equal(runner.status(leadId).compactSupported, true);

    // 1. Admission check via HTTP: lane reassigned while sessionId is unchanged -> rejected synchronously.
    runner.updateMeta(leadId, { lane: "other", labels: { lane: "other" } });
    const rejLane = await backend.sendAgentPrompt(leadId, "/compact", {
      serverPing: true,
      compactGuard: { requireIdle: true, requireCompactSupported: true, expectedSessionId: "S-lead-h2", expectedRole: "lead", expectedTeam: "vibesquad", expectedLane: "solid", expectedArchived: false },
    });
    assert.equal(rejLane.rejected, true);
    assert.equal(rejLane.reason, "role-changed");
    assert.equal(promptsByRole.lead.includes("/compact"), false);

    // Restore lane, hold family turn slot, queue guarded /compact, then retire lead with unchanged sessionId.
    runner.updateMeta(leadId, { lane: "solid", labels: { lane: "solid" } });
    runner.send(blockerId, "hold");
    await settle(3);
    const queued = await backend.sendAgentPrompt(leadId, "/compact", {
      serverPing: true,
      compactGuard: { requireIdle: true, requireCompactSupported: true, expectedSessionId: "S-lead-h2", expectedRole: "lead", expectedTeam: "vibesquad", expectedLane: "solid", expectedArchived: false },
    });
    assert.equal(queued.queued, true);
    assert.ok(Number.isSafeInteger(queued.inputSeq));

    // Retire lead while queued (same live sessionId S-lead-h2).
    runner.updateMeta(leadId, { role: "former-lead", labels: { role: "former-lead" } });
    releaseBlocker?.();
    await settle(6);

    assert.equal(promptsByRole.lead.includes("/compact"), false, "retired lead must never receive queued /compact even with unchanged session");
    assert.equal(runner.status(leadId).status, "idle", "visible status restored to idle after queued drop");
    const tl = runner.timeline(leadId);
    assert.ok(tl.some((e) => e.type === "compacting" && e.preDelivery === true && e.result === "cancelled" && e.compactInputSeq === queued.inputSeq));
    assert.equal(runner._fold(leadId).pending.some((p) => p.seq === queued.inputSeq), false);

    // Ordinary input (no compactGuard) still works without any new gate (owner input is gated separately for retired leads).
    const ord = await backend.sendAgentPrompt(leadId, "ordinary question", { serverPing: true });
    assert.equal(ord.rejected, undefined);
    assert.equal("inputSeq" in ord, false);
    await settle(4);
    assert.equal(promptsByRole.lead.includes("ordinary question"), true);

    // H2 (r6): explicit absent role/team/lane ("") is preserved over HTTP and rejects later assignment,
    // distinct from omitted legacy precondition (undefined).
    const plainId = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "p0" });
    await settle();
    runner.updateMeta(plainId, { role: "lead", labels: { role: "lead" } });
    const rejAbsent = await backend.sendAgentPrompt(plainId, "/compact", {
      serverPing: true,
      compactGuard: { requireIdle: true, requireCompactSupported: true, expectedSessionId: "S-lead-h2", expectedRole: null, expectedTeam: null, expectedLane: null, expectedArchived: false },
    });
    assert.equal(rejAbsent.rejected, true);
    assert.equal(rejAbsent.reason, "role-changed");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("idea-4285 H3+M2+M3 (r6): Codex ignores session_info_update markers and foreign output deltas, and captures PromptResponse.usage separately on turn_done", async () => {
  const { runner, home } = makeCodexHarness([
    (c, m) => {
      upd(c, { sessionUpdate: "usage_update", used: 220_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    (c, m) => {
      // H3: generic/legacy opencode session_info_update marker must NEVER trigger Codex compaction.
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "started" } } }, "S-codex");
      upd(c, { sessionUpdate: "session_info_update", _meta: { "opencode/compaction": { status: "completed", reason: "manual" } } }, "S-codex");
      // M2: foreign session output/tool deltas must be filtered out before stamping.
      upd(c, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "FOREIGN_SESSION_TEXT" } }, "S-other");
      upd(c, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Own compact summary." } }, "S-codex");
      // Real Codex compaction_update + real post-compact usage_update + real PromptResponse.usage spend.
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-m3", status: "in_progress" }, "S-codex");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-m3", status: "completed" }, "S-codex");
      upd(c, { sessionUpdate: "usage_update", used: 42_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn", usage: { inputTokens: 12_000, outputTokens: 1_500 } } });
    },
  ]);

  const token = "test-tok-r6";
  const server = createServer(runner, { token });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  writeDiscovery(home, { port, token });
  const client = new RunnerClient({ home, env: {} });
  const backend = new RunnerBackend({ client });
  const compactor = createCompactor({
    runner: backend,
    timeoutMs: 1000,
    settleMs: 150,
    idlePollMs: 20,
    readEvents: (agentId) => runner.timeline(agentId),
  });
  try {
    const id = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "t1", systemPrompt: RULES });
    await settle(6);
    const snap = (await backend.fetchAgent(id)).agent;
    const res = await compactor.run(snap, {
      focus: "keep",
      cap: 150_000,
      armed: true,
      labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" },
    });
    assert.equal(res.outcome, "ok");
    assert.equal(res.after, 42_000, "context drop comes strictly from real post-compact usage_update");
    assert.equal(res.tokens, 13_500, "M3: real PromptResponse.usage input+output captured separately from context-window sample");
    assert.equal(res.summary, "Own compact summary.", "M2: foreign session output filtered out");
    assert.equal(res.labelOwnership, "owned");
    assert.ok(res.attemptPin?.ifLabels, "owned result exposes CAS attemptPin");
    const tl = runner.timeline(id);
    assert.equal(tl.filter((e) => e.type === "compacted").length, 1, "H3: session_info_update did not emit duplicate/spurious compacted");
    assert.equal(JSON.stringify(tl).includes("FOREIGN_SESSION_TEXT"), false, "M2: foreign output never logged");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("idea-4285 H1+H2 (r7): real HTTP lost POST response reconciles exact managed input without duplicate dispatch; unreconcilable transport and missing identity fail closed keeping owned + pin", async () => {
  const { home, runner, prompts } = makeCodexHarness([
    // Turn 1: initial usage at 220k
    (c, m) => {
      upd(c, { sessionUpdate: "usage_update", used: 220_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    // Turn 2: /compact admitted by runner even though HTTP POST response is dropped on the wire!
    (c, m) => {
      setTimeout(() => {
        upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-lost-resp", status: "in_progress" }, "S-codex");
        upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-lost-resp", status: "completed" }, "S-codex");
        upd(c, { sessionUpdate: "usage_update", used: 45_000, size: 258_400 }, "S-codex");
        c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
      }, 25);
    },
    // Turn 3: raise usage back to 220k for unreconcilable / missing-identity checks
    (c, m) => {
      upd(c, { sessionUpdate: "usage_update", used: 220_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    // Turn 4: /compact admitted but HTTP response dropped AND log unreadable
    (c, m) => {
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-unrec", status: "in_progress" }, "S-codex");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-unrec", status: "completed" }, "S-codex");
      upd(c, { sessionUpdate: "usage_update", used: 44_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    // Turn 5: raise usage back to 220k for step 3 (missing-identity)
    (c, m) => {
      upd(c, { sessionUpdate: "usage_update", used: 220_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    // Turn 6: /compact whose HTTP response is stripped of inputSeq
    (c, m) => {
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-noid", status: "in_progress" }, "S-codex");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-noid", status: "completed" }, "S-codex");
      upd(c, { sessionUpdate: "usage_update", used: 43_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
  ]);

  const token = "test-tok-r7-h1";
  const server = createServer(runner, { token });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  writeDiscovery(home, { port, token });

  let mode = "drop-after-admit"; // "drop-after-admit" | "strip-input-seq" | "normal"
  const fetchImpl = async (url, init) => {
    const res = await fetch(url, init);
    if (init?.method === "POST" && /\/agents\/[^/]+\/input$/.test(String(url))) {
      if (mode === "drop-after-admit") {
        // Runner already admitted and persisted the input; simulate lost HTTP response on wire.
        const err = new Error("other side closed");
        err.cause = { code: "UND_ERR_SOCKET" };
        throw err;
      }
      if (mode === "strip-input-seq") {
        const data = await res.json();
        delete data.inputSeq;
        return new Response(JSON.stringify(data), { status: res.status, headers: { "content-type": "application/json" } });
      }
    }
    return res;
  };
  const client = new RunnerClient({ home, env: {}, fetchImpl });
  const backend = new RunnerBackend({ client });
  let allowLogRead = true;
  const compactor = createCompactor({
    runner: backend,
    timeoutMs: 1200,
    settleMs: 120,
    idlePollMs: 20,
    readEvents: (agentId) => (allowLogRead ? runner.timeline(agentId) : []),
  });

  try {
    const id = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "t1", systemPrompt: RULES, meta: { role: "lead", team: "t1", lane: "l1" } });
    await settle(6);

    // 1. H1: Lost HTTP POST response after runner admission -> reconciles exact managed input via clientMsgId, settles ok, zero duplicate dispatch.
    const snap1 = (await backend.fetchAgent(id)).agent;
    const res1 = await compactor.run(snap1, {
      focus: "keep",
      cap: 150_000,
      armed: true,
      labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" },
    });
    assert.equal(res1.outcome, "ok", "reconciled lost-response managed compaction must settle ok");
    assert.equal(res1.after, 45_000);
    assert.equal(res1.labelOwnership, "owned");
    assert.ok(res1.attemptPin?.ifLabels?.["vs.compact-attempt-id"]?.[0]);
    assert.equal(prompts.filter((p) => p.includes("/compact")).length, 1, "zero duplicate dispatch on lost response");

    // Raise context back to 220k.
    mode = "normal";
    runner.send(id, "raise again");
    await settle(6);

    // 2. H1: Lost HTTP POST response when durable log is unreadable -> NEVER rolls back, keeps owned + pin, fails closed.
    mode = "drop-after-admit";
    allowLogRead = false;
    const snap2 = (await backend.fetchAgent(id)).agent;
    const res2 = await compactor.run(snap2, {
      focus: "keep",
      cap: 150_000,
      armed: true,
      labels: { "vs.compact-stage": "150000", "vs.compact-count": "2" },
    });
    assert.equal(res2.outcome, "failed");
    assert.equal(res2.reason, "send");
    assert.equal(res2.uncounted, undefined, "uncertain transport must never mark uncounted");
    assert.equal(res2.labelOwnership, "owned", "uncertain transport keeps ownership");
    assert.ok(res2.attemptPin?.ifLabels?.["vs.compact-attempt-id"]?.[0]);
    const afterUncertain = (await backend.fetchAgent(id)).agent;
    assert.equal(afterUncertain.labels["vs.compact-count"], "2", "stamped labels preserved without rollback");

    // 3. H2: Real HTTP 2xx response missing inputSeq (and unreadable log) -> fails closed as missing-identity, keeps owned + pin.
    mode = "normal";
    runner.send(id, "raise for missing-id");
    await settle(6);
    mode = "strip-input-seq";
    const snap3 = (await backend.fetchAgent(id)).agent;
    const res3 = await compactor.run(snap3, {
      focus: "keep",
      cap: 150_000,
      armed: true,
      labels: { "vs.compact-stage": "150000", "vs.compact-count": "3" },
    });
    assert.equal(res3.outcome, "failed");
    assert.equal(res3.reason, "missing-identity");
    assert.equal(res3.labelOwnership, "owned");
    assert.ok(res3.attemptPin?.ifLabels?.["vs.compact-attempt-id"]?.[0]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("idea-4285 M1+M3 (r7): real HTTP Buddy alias + squad fallback admitted/pinned cleanly and pre-delivery queue drop triggers full atomic CAS rollback", async () => {
  let releaseBlocker = null;
  let targetChild = null;
  let spawnCount = 0;
  const spawnImpl = () => {
    const role = spawnCount++ === 0 ? "blocker" : "target";
    const sid = role === "blocker" ? "S-blocker" : "S-buddy";
    const child = new EventEmitter();
    if (role === "target") targetChild = child;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
    child.stdin.on("data", (d) => {
      for (const l of String(d).split("\n").filter(Boolean)) {
        const m = JSON.parse(l);
        if (m.method === "initialize") {
          child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" }, agentCapabilities: {} } });
        } else if (m.method === "_codex/hooks/list") {
          child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not found" } });
        } else if (m.method === "session/new") {
          child.push({ jsonrpc: "2.0", id: m.id, result: { sessionId: sid, configOptions: [{ id: "model", category: "model", currentValue: "gpt-6.2-sol", options: [{ value: "gpt-6.2-sol" }] }] } });
          setImmediate(() => upd(child, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", input: null }] }, sid));
        } else if (m.method === "session/prompt") {
          const text = m.params.prompt.map((p) => p.text ?? "").join("");
          if (role === "blocker" && text === "hold slot") {
            releaseBlocker = () => child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
          } else {
            upd(child, { sessionUpdate: "usage_update", used: 220_000, size: 258_400 }, sid);
            child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
          }
        }
      }
    });
    return child;
  };

  const home = tmp();
  const runner = new Runner({
    dir: path.join(home, "runner"),
    adapters: { codex: createAcpAdapter({ spawnImpl, provider: "codex", mcp: false, resolved: { file: "/bin/fake", args: [] } }) },
    turnCaps: { codex: 1, other: 1 },
  });
  const token = "test-tok-r7-m1m3";
  const server = createServer(runner, { token });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  writeDiscovery(home, { port, token });
  const client = new RunnerClient({ home, env: {} });
  const backend = new RunnerBackend({ client });
  const compactor = createCompactor({
    runner: backend,
    timeoutMs: 1200,
    queueTimeoutMs: 1200,
    settleMs: 120,
    idlePollMs: 20,
    readEvents: (agentId) => runner.timeline(agentId),
  });

  try {
    const blockerId = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "init" });
    await settle(6);
    // M3: Buddy alias role="buddy" + squad="sq-alpha" (team absent) + lane="l1".
    const buddyId = runner.create({
      provider: "codex",
      cwd: ".",
      model: "gpt-6.2-sol",
      prompt: "init buddy",
      meta: { role: "buddy", squad: "sq-alpha", lane: "l1" },
    });
    await settle(6);

    // Hold the single codex turn slot so Buddy's /compact is admitted into the runner queue.
    runner.send(blockerId, "hold slot");
    await settle(4);
    assert.ok(releaseBlocker);

    const snap = (await backend.fetchAgent(buddyId)).agent;
    const runP = compactor.run(snap, {
      focus: "keep",
      cap: 150_000,
      armed: true,
      labels: { "vs.compact-stage": "150000", "vs.compact-count": "1", "vs.compact-attempt-at": "2026-12-29T03:00:00.000Z" },
    });
    await settle(6);

    // Withdraw capability while queued -> pre-delivery drop emits durable preDelivery: true event!
    upd(targetChild, { sessionUpdate: "available_commands_update", availableCommands: [] }, "S-buddy");
    await settle(4);
    releaseBlocker();
    const res = await runP;

    assert.deepEqual(res, { outcome: "skipped", reason: "no-compact", labelOwnership: "rolled-back" });
    const after = (await backend.fetchAgent(buddyId)).agent;
    assert.equal(after.labels["vs.compact-stage"] ?? "", "", "stage restored to absence on pre-delivery drop");
    assert.equal(after.labels["vs.compact-count"] ?? "", "", "count restored to absence on pre-delivery drop");
    assert.equal(after.labels["vs.compact-attempt-at"] ?? "", "", "attempt-at restored to absence on pre-delivery drop");
    assert.equal(after.labels["vs.compact-attempt-id"] ?? "", "", "unique attempt-id restored to absence on pre-delivery drop");
    assert.equal(after.labels["vs.compacted-at"] ?? "", "", "compacted-at restored to absence on pre-delivery drop");
    const dropEv = runner.timeline(buddyId).find((e) => e.type === "compacting" && e.preDelivery === true && e.reason === "no-compact");
    assert.ok(dropEv, "M1: durable distinct preDelivery: true event recorded in runner timeline");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("idea-4285 H1+H2+H3+M1+M2+L1 (r8): true HTTP loopback transaction permutations (lost stamp ack + whitespace L1, 4xx/5xx ambiguity, stale inputSeq, pre-delivery drop after replacement session, malformed compactGuard)", async () => {
  const { home, runner, prompts } = makeCodexHarness([
    // Turn 1: initial usage at 220k
    (c, m) => {
      upd(c, { sessionUpdate: "usage_update", used: 220_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    // Turn 2: /compact admitted even though HTTP proxy rewrites response to 409 (H1)
    (c, m) => {
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-409", status: "in_progress" }, "S-codex");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-409", status: "completed" }, "S-codex");
      upd(c, { sessionUpdate: "usage_update", used: 42_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    // Turn 3: raise back to 220k for M1 stale inputSeq test
    (c, m) => {
      upd(c, { sessionUpdate: "usage_update", used: 220_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
    // Turn 4: /compact with stale inputSeq in HTTP response (M1 reconciles by clientMsgId)
    (c, m) => {
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-stale-seq", status: "in_progress" }, "S-codex");
      upd(c, { sessionUpdate: "compaction_update", compactionId: "cmp-stale-seq", status: "completed" }, "S-codex");
      upd(c, { sessionUpdate: "usage_update", used: 41_000, size: 258_400 }, "S-codex");
      c.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
    },
  ]);

  const token = "test-tok-r8";
  const server = createServer(runner, { token });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  writeDiscovery(home, { port, token });

  let intercept = "none";
  let onStampAfterApply = null;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (init?.method === "POST" && /\/labels-if$/.test(u)) {
      if (intercept === "stamp-drop-before-apply") {
        intercept = "none";
        const err = new Error("socket closed before apply");
        err.cause = { code: "UND_ERR_SOCKET" };
        throw err;
      }
      const res = await fetch(url, init);
      if (intercept === "stamp-drop-after-apply") {
        intercept = "none";
        if (onStampAfterApply) onStampAfterApply();
        const err = new Error("socket closed after apply");
        err.cause = { code: "UND_ERR_SOCKET" };
        throw err;
      }
      return res;
    }
    if (init?.method === "POST" && /\/input$/.test(u)) {
      const res = await fetch(url, init);
      if (intercept === "input-409-after-admit") {
        return new Response(JSON.stringify({ error: "proxy conflict" }), { status: 409, headers: { "content-type": "application/json" } });
      }
      if (intercept === "input-stale-seq") {
        const data = await res.json();
        data.inputSeq = 1; // <= preDispatchSeq
        return new Response(JSON.stringify(data), { status: res.status, headers: { "content-type": "application/json" } });
      }
      return res;
    }
    return fetch(url, init);
  };

  const client = new RunnerClient({ home, env: {}, fetchImpl });
  const backend = new RunnerBackend({ client });
  const compactor = createCompactor({
    runner: backend,
    timeoutMs: 1200,
    settleMs: 150,
    idlePollMs: 20,
    readEvents: (agentId) => runner.timeline(agentId),
  });

  try {
    const id = runner.create({
      provider: "codex",
      cwd: ".",
      model: "gpt-6.2-sol",
      prompt: "t1",
      systemPrompt: RULES,
      meta: { role: "lead", team: "t1", lane: "l1", labels: { "vs.compact-count": "  1  " } },
    });
    await settle(6);

    // 1. M2: malformed or incomplete explicitly supplied compactGuard is rejected with 400/403 before dispatch;
    // ordinary unguarded sends preserve exact legacy receipts (no inputSeq).
    for (const badGuard of [
      "not-an-object",
      [],
      {},
      { requireCompactSupported: true, expectedSessionId: "S-codex" },
      { requireCompactSupported: true, expectedSessionId: "", expectedRole: "lead", expectedTeam: "t1", expectedLane: "l1", expectedArchived: false },
      { requireCompactSupported: true, expectedSessionId: "S-codex", expectedRole: "lead", expectedTeam: "t1", expectedLane: "l1", expectedArchived: false, extraKey: true },
    ]) {
      const rBad = await fetch(`http://127.0.0.1:${port}/agents/${encodeURIComponent(id)}/input`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ text: "/compact", compactGuard: badGuard }),
      });
      assert.equal(rBad.status, 400, `malformed compactGuard must be 400: ${JSON.stringify(badGuard)}`);
    }
    const agentTok = runner.tokensById.get(id);
    const rAgentGuard = await fetch(`http://127.0.0.1:${port}/agents/${encodeURIComponent(id)}/input`, {
      method: "POST",
      headers: { "x-vs-agent-id": id, "x-vs-agent-token": agentTok, "content-type": "application/json" },
      body: JSON.stringify({ text: "/compact", compactGuard: { requireCompactSupported: true, expectedSessionId: "S-codex", expectedRole: "lead", expectedTeam: "t1", expectedLane: "l1", expectedArchived: false } }),
    });
    assert.equal(rAgentGuard.status, 403, "agent caller must not supply compactGuard");
    assert.equal(prompts.filter((p) => p.includes("/compact")).length, 0, "rejected malformed guards dispatched zero /compact");

    // 2. H2 + L1: lost stamp ack AFTER apply -> NEVER sends /compact, reconciles unique durable stamp, rolls back own stamp restoring exact raw whitespace "  1  "!
    intercept = "stamp-drop-after-apply";
    const snapStamp1 = (await backend.fetchAgent(id)).agent;
    const resStamp1 = await compactor.run(snapStamp1, {
      focus: "keep",
      cap: 150_000,
      armed: true,
      labels: { "vs.compact-stage": "150000", "vs.compact-count": "2" },
    });
    intercept = "none";
    assert.equal(resStamp1.outcome, "failed");
    assert.equal(resStamp1.reason, "label-write");
    assert.equal(resStamp1.labelOwnership, "rolled-back", "H2: lost stamp ack after apply rolls back own stamp");
    assert.equal(prompts.filter((p) => p.includes("/compact")).length, 0, "H2: lost stamp ack must NEVER send /compact");
    const afterStamp1 = (await backend.fetchAgent(id)).agent;
    assert.equal(afterStamp1.labels["vs.compact-count"], "  1  ", "L1: lost-ack recovery restores exact raw whitespace value");
    assert.equal(afterStamp1.labels["vs.compact-stage"] ?? "", "", "H2: stage rolled back to absence");
    assert.equal(afterStamp1.labels["vs.compact-attempt-id"] ?? "", "", "H2: unique attempt-id rolled back to absence");

    // 3. H2: lost stamp ack AFTER apply when a newer writer overwrites before recovery -> labelOwnership: "lost", newer state untouched!
    intercept = "stamp-drop-after-apply";
    onStampAfterApply = () => {
      runner.updateMeta(id, { labels: { "vs.compact-count": "99", "vs.compact-attempt-id": "newer-winner-id" } });
    };
    const snapStamp2 = (await backend.fetchAgent(id)).agent;
    const resStamp2 = await compactor.run(snapStamp2, {
      focus: "keep",
      cap: 150_000,
      armed: true,
      labels: { "vs.compact-stage": "150000", "vs.compact-count": "2" },
    });
    intercept = "none";
    onStampAfterApply = null;
    assert.equal(resStamp2.outcome, "failed");
    assert.equal(resStamp2.reason, "label-write");
    assert.equal(resStamp2.labelOwnership, "lost", "H2: overwritten lost stamp ack must report lost");
    assert.equal(prompts.filter((p) => p.includes("/compact")).length, 0);
    const afterStamp2 = (await backend.fetchAgent(id)).agent;
    assert.equal(afterStamp2.labels["vs.compact-count"], "99", "H2: must never erase newer writer state");
    assert.equal(afterStamp2.labels["vs.compact-attempt-id"], "newer-winner-id");

    // 4. H2: lost stamp ack BEFORE apply (nothing landed) -> reconciles as labelOwnership: "none"!
    intercept = "stamp-drop-before-apply";
    const snapStamp3 = (await backend.fetchAgent(id)).agent;
    const resStamp3 = await compactor.run(snapStamp3, {
      focus: "keep",
      cap: 150_000,
      armed: true,
      labels: { "vs.compact-stage": "150000", "vs.compact-count": "100" },
    });
    intercept = "none";
    assert.equal(resStamp3.outcome, "failed");
    assert.equal(resStamp3.reason, "label-write");
    assert.equal(resStamp3.labelOwnership, "none", "H2: unapplied stamp error reconciles to none");
    assert.equal(prompts.filter((p) => p.includes("/compact")).length, 0);

    // 5. H1: generic HTTP 409 after runner admission is treated as ambiguous (NOT rolled back), reconciles exact durable clientMsgId -> ok!
    intercept = "input-409-after-admit";
    const snap409 = (await backend.fetchAgent(id)).agent;
    const res409 = await compactor.run(snap409, {
      focus: "keep",
      cap: 150_000,
      armed: true,
      labels: { "vs.compact-stage": "150000", "vs.compact-count": "100" },
    });
    intercept = "none";
    assert.equal(res409.outcome, "ok", "H1: 409 after admission reconciles durable input and settles ok");
    assert.equal(res409.after, 42_000);
    assert.equal(res409.labelOwnership, "owned");
    assert.equal(prompts.filter((p) => p.includes("/compact")).length, 1);

    // 6. M1: stale inputSeq (<= preDispatchSeq) in 2xx HTTP ack reconciles by durable clientMsgId -> ok!
    runner.send(id, "raise again");
    await settle(6);
    intercept = "input-stale-seq";
    const snapStale = (await backend.fetchAgent(id)).agent;
    const resStale = await compactor.run(snapStale, {
      focus: "keep",
      cap: 150_000,
      armed: true,
      labels: { "vs.compact-stage": "150000", "vs.compact-count": "101" },
    });
    intercept = "none";
    assert.equal(resStale.outcome, "ok", "M1: stale inputSeq ack reconciles by durable clientMsgId");
    assert.equal(resStale.after, 41_000);
    assert.equal(resStale.labelOwnership, "owned");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("idea-4285 H1-H3+M1-M3 (r9): durable compactReplaced & truncated-history fail-closed, archive single-event drop, exact tagged process exit (with/without stream), wrong-but-newer inputSeq, backend/runner guard validation, session/load command offer preservation", async () => {
  // 1. M3: session/load replay preserves current-session available_commands_update while suppressing replayed transcript & foreign updates.
  {
    const emitted = [];
    const spawnImpl = () => {
      const child = new EventEmitter();
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => child.emit("exit", null, "SIGTERM");
      child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
      child.stdin.on("data", (d) => {
        for (const l of String(d).split("\n").filter(Boolean)) {
          const m = JSON.parse(l);
          if (m.method === "initialize") {
            child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" }, agentCapabilities: { loadSession: true } } });
          } else if (m.method === "_codex/hooks/list") {
            child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not found" } });
          } else if (m.method === "session/load") {
            // While replaying === true: emit replayed transcript (must be suppressed), foreign command withdrawal (suppressed),
            // and current-session command offer (must be preserved!).
            upd(child, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "REPLAYED_OLD_TRANSCRIPT" } }, "S-loaded");
            upd(child, { sessionUpdate: "available_commands_update", availableCommands: [] }, "S-foreign");
            upd(child, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", input: null }] }, "S-loaded");
            setImmediate(() => child.push({ jsonrpc: "2.0", id: m.id, result: { configOptions: [{ id: "model", category: "model", currentValue: "gpt-6.2-sol", options: [{ value: "gpt-6.2-sol" }] }] } }));
          }
        }
      });
      return child;
    };
    const adapter = createAcpAdapter({ spawnImpl, provider: "codex", mcp: false, resolved: { file: "/bin/fake", args: [] } });
    const h = adapter.start({ cwd: ".", model: "gpt-6.2-sol", resume: "S-loaded", emit: (type, data) => emitted.push({ type, data }) });
    await h.ready;
    h.kill();
    assert.equal(emitted.some((e) => e.type === "output" && e.data?.text?.includes("REPLAYED_OLD_TRANSCRIPT")), false, "M3: replayed transcript must stay suppressed");
    const sessEv = emitted.findLast((e) => e.type === "session" && e.data?.sessionId === "S-loaded");
    assert.equal(sessEv?.data?.compactSupported, true, "M3: current-session command offer preserved during session/load replay");
  }

  // 2. H1 (truncated history + exact compactReplaced), H2 (archive single-event drop), H3 (exact tagged process exit with & without stream),
  // M1 (wrong-but-newer inputSeq), M2 (backend/runner guard validation before steer/send).
  let childToCrash = null;
  let releaseBlocker = null;
  let spawnIdx = 0;
  const spawnImpl = () => {
    const role = spawnIdx++ === 0 ? "main" : spawnIdx === 2 ? "blocker" : "archTarget";
    const sid = role === "main" ? "S-main" : role === "blocker" ? "S-block" : "S-arch";
    const child = new EventEmitter();
    if (role === "main") childToCrash = child;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
    child.stdin.on("data", (d) => {
      for (const l of String(d).split("\n").filter(Boolean)) {
        const m = JSON.parse(l);
        if (m.method === "initialize") {
          child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" }, agentCapabilities: {} } });
        } else if (m.method === "_codex/hooks/list") {
          child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not found" } });
        } else if (m.method === "session/new") {
          child.push({ jsonrpc: "2.0", id: m.id, result: { sessionId: sid, configOptions: [{ id: "model", category: "model", currentValue: "gpt-6.2-sol", options: [{ value: "gpt-6.2-sol" }] }] } });
          setImmediate(() => upd(child, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", input: null }] }, sid));
        } else if (m.method === "session/prompt") {
          const text = m.params.prompt.map((p) => p.text ?? "").join("");
          if (role === "blocker" && text === "hold slot") {
            releaseBlocker = () => child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
          } else if (role === "main" && text === "/compact") {
            // H3: crash process mid-managed-compaction!
            setTimeout(() => child.emit("exit", 1, null), 20);
          } else {
            upd(child, { sessionUpdate: "usage_update", used: 220_000, size: 258_400 }, sid);
            child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
          }
        }
      }
    });
    return child;
  };

  const home = tmp();
  const runner = new Runner({
    dir: path.join(home, "runner"),
    adapters: { codex: createAcpAdapter({ spawnImpl, provider: "codex", mcp: false, resolved: { file: "/bin/fake", args: [] } }) },
    turnCaps: { codex: 1, other: 1 },
  });
  const token = "test-tok-r9";
  const server = createServer(runner, { token });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  writeDiscovery(home, { port, token });

  let intercept = "none";
  let wrongSeqValue = null;
  const fetchImpl = async (url, init) => {
    const u = String(url);
    if (init?.method === "POST" && /\/labels-if$/.test(u) && intercept === "drop-stamp-ack") {
      intercept = "none";
      await fetch(url, init);
      const err = new Error("socket closed after stamp");
      err.cause = { code: "UND_ERR_SOCKET" };
      throw err;
    }
    if (init?.method === "POST" && /\/input$/.test(u) && intercept === "wrong-newer-seq") {
      intercept = "none";
      const res = await fetch(url, init);
      const data = await res.json();
      data.inputSeq = wrongSeqValue;
      return new Response(JSON.stringify(data), { status: res.status, headers: { "content-type": "application/json" } });
    }
    return fetch(url, init);
  };
  const client = new RunnerClient({ home, env: {}, fetchImpl });
  const backend = new RunnerBackend({ client });
  let truncateLog = false;
  const compactor = createCompactor({
    runner: backend,
    timeoutMs: 800,
    queueTimeoutMs: 800,
    settleMs: 120,
    idlePollMs: 20,
    readEvents: (agentId) => (truncateLog ? [] : runner.timeline(agentId)),
  });

  try {
    const mainId = runner.create({
      provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "init main",
      meta: { role: "lead", team: "t1", lane: "l1", labels: { "vs.compact-count": "  1  ", "custom.secret": "keep-private" } },
    });
    await settle(6);

    // M2: RunnerBackend.sendAgentPrompt & Runner.send reject malformed / falsy / steerOnly compactGuard before dispatch.
    for (const bad of [false, null, "", "bad", [], {}]) {
      await assert.rejects(() => backend.sendAgentPrompt(mainId, "/compact", { compactGuard: bad }), /compactGuard/);
    }
    await assert.rejects(() => backend.sendAgentPrompt(mainId, "/compact", { steerOnly: true, compactGuard: { requireCompactSupported: true, expectedSessionId: "S-main", expectedRole: "lead", expectedTeam: "t1", expectedLane: "l1", expectedArchived: false } }), /steerOnly/);
    assert.throws(() => runner.send(mainId, "/compact", { steerOnly: true, compactGuard: { requireCompactSupported: true, expectedSessionId: "S-main", expectedRole: "lead", expectedTeam: "t1", expectedLane: "l1", expectedArchived: false } }), /steerOnly/);

    // H1: lost stamp ack with TRUNCATED log history fails closed as "lost" without restoring guessed values;
    // durable meta event persists compactReplaced ONLY for compact-owned keys (never custom.secret).
    intercept = "drop-stamp-ack";
    truncateLog = true;
    const snapTrunc = (await backend.fetchAgent(mainId)).agent;
    const resTrunc = await compactor.run(snapTrunc, {
      focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "2" },
    });
    truncateLog = false;
    assert.equal(resTrunc.outcome, "failed");
    assert.equal(resTrunc.reason, "label-write");
    assert.equal(resTrunc.labelOwnership, "lost", "H1: truncated history on lost stamp ack must fail closed without guessed rollback");
    const stampMeta = runner.timeline(mainId).findLast((e) => e.type === "meta" && e.patch?.labels?.["vs.compact-attempt-id"]);
    assert.equal(stampMeta?.compactReplaced?.["vs.compact-count"], "  1  ", "H1: durable compactReplaced stores exact raw prior whitespace");
    assert.equal("custom.secret" in (stampMeta?.compactReplaced ?? {}), false, "H1: compactReplaced never leaks non-compact metadata");

    // H3 + M1: wrong-but-newer inputSeq cannot bind (reconciles by exact clientMsgId+session+managed) AND exact tagged process exit settles promptly!
    const ord = runner.send(mainId, "ordinary ping");
    await settle(6);
    const ordEv = runner.timeline(mainId).findLast((e) => e.type === "input" && e.text === "ordinary ping");
    wrongSeqValue = ordEv.seq; // newer than pre-existing, but NOT our managed input!
    intercept = "wrong-newer-seq";
    const snapCrash = (await backend.fetchAgent(mainId)).agent;
    const t0 = Date.now();
    const resCrash = await compactor.run(snapCrash, {
      focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "3" },
    });
    const elapsed = Date.now() - t0;
    assert.equal(resCrash.outcome, "failed", "H3: exact tagged process exit settles managed compaction as failed");
    assert.equal(resCrash.labelOwnership, "owned");
    assert.ok(elapsed < 500, `H3: tagged process exit must settle promptly without waiting for timeoutMs (got ${elapsed}ms)`);
    assert.ok(runner.timeline(mainId).some((e) => e.type === "exit" && Number.isSafeInteger(e.compactInputSeq)), "H3: durable exit carries exact compactInputSeq");

    // H2: archive() drops queued managed /compact via ONE atomic durable preDelivery event without leaving it pending.
    const blockerId = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "init block" });
    await settle(6);
    const archId = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "init arch", meta: { role: "lead", team: "t1", lane: "l1" } });
    await settle(6);
    runner.send(blockerId, "hold slot");
    await settle(4);
    assert.ok(releaseBlocker);
    const snapArch = (await backend.fetchAgent(archId)).agent;
    const archRunP = compactor.run(snapArch, {
      focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" },
    });
    await settle(6);
    runner.archive(archId);
    const resArch = await archRunP;
    releaseBlocker();
    const archDropEv = runner.timeline(archId).find((e) => e.type === "compacting" && e.preDelivery === true && e.reason === "archived");
    assert.ok(archDropEv, "H2: archive emits single atomic durable preDelivery drop event");
    assert.equal(runner._fold(archId).pending.length, 0, "H2: durable preDelivery event atomically consumes managed input on archive");
    assert.equal(resArch.outcome, "skipped");
    assert.equal(resArch.labelOwnership, "lost", "H2: archive changes ifArchived so CAS rollback fails closed as lost without mutating archived agent");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test("idea-4285 H2+H3+M1+M3 (r10): fold preserves pending managed inputs across status transitions, rate-limit park emits tagged active failure without conflating queued jobs, guard validation runs before redirect/receipt reuse and round-trips optional booleans, primer excludes dropped managed inputs", async () => {
  // 1. H2: foldEvent preserves pending managed inputs (even without ownTurn) across rate-limit park / idle / running / lost;
  // ordinary non-own inputs keep legacy consumption semantics; only inputs-consumed or preDelivery drop consumes managed inputs.
  {
    const st = newFold();
    foldEvent(st, { seq: 1, ts: 1, type: "created", provider: "codex", cwd: ".", model: "gpt-6.2-sol", meta: {} });
    foldEvent(st, { seq: 2, ts: 2, type: "input", text: "ordinary work" });
    foldEvent(st, { seq: 3, ts: 3, type: "input", text: "/compact", compactManaged: true, compactSessionId: "S1" }); // no ownTurn!
    foldEvent(st, { seq: 4, ts: 4, type: "status", status: "parked" }); // e.g. rate-limit park (queued !== true)
    assert.equal(st.pending.some((p) => p.seq === 2), false, "H2: ordinary non-own input keeps legacy status consumption");
    assert.equal(st.pending.some((p) => p.seq === 3), true, "H2: pending managed input survives rate-limit park status transition");
    foldEvent(st, { seq: 5, ts: 5, type: "status", status: "idle" });
    assert.equal(st.pending.some((p) => p.seq === 3), true, "H2: pending managed input survives idle status transition");
    foldEvent(st, { seq: 6, ts: 6, type: "compacting", active: false, result: "cancelled", trigger: "manual", preDelivery: true, reason: "runner-recovery", compactInputSeq: 3 });
    assert.equal(st.pending.some((p) => p.seq === 3), false, "H2: single durable preDelivery event consumes managed input");
  }

  // 2. M1: validateCompactGuard preserves optional booleans (never serializes valid guard into invalid {}) and round-trips.
  {
    const v = validateCompactGuard({ requireIdle: false });
    assert.equal(v.ok, true);
    assert.deepEqual(v.guard, { requireIdle: false });
    const roundTrip = validateCompactGuard(v.guard);
    assert.equal(roundTrip.ok, true, "M1: canonical guard must round-trip without producing invalid empty object");
    assert.deepEqual(roundTrip.guard, { requireIdle: false });
  }

  // 3. H3 (rate-limit park exit with active managed compaction vs queued managed job) + M1 (guard before redirect/receipt reuse) + M3 (primer excludes dropped managed input).
  let releaseBlocker = null;
  let spawnNum = 0;
  const spawnImpl = () => {
    const role = spawnNum++ === 0 ? "active" : spawnNum === 2 ? "queuedTarget" : "successor";
    const sid = `S-${role}`;
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    child.push = (o) => child.stdout.write(JSON.stringify(o) + "\n");
    child.stdin.on("data", (d) => {
      for (const l of String(d).split("\n").filter(Boolean)) {
        const m = JSON.parse(l);
        if (m.method === "initialize") {
          child.push({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentInfo: { name: "@agentclientprotocol/codex-acp", version: "2.18.0" }, agentCapabilities: {} } });
        } else if (m.method === "_codex/hooks/list") {
          child.push({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "not found" } });
        } else if (m.method === "session/new") {
          child.push({ jsonrpc: "2.0", id: m.id, result: { sessionId: sid, configOptions: [{ id: "model", category: "model", currentValue: "gpt-6.2-sol", options: [{ value: "gpt-6.2-sol" }] }] } });
          setImmediate(() => upd(child, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact", input: null }] }, sid));
        } else if (m.method === "session/prompt") {
          const text = m.params.prompt.map((p) => p.text ?? "").join("");
          if (role === "active" && text === "/compact") {
            // H3: child writes 429 to stderr and exits directly (without ending the turn) while managed compaction is actively running!
            setTimeout(() => {
              child.stderr.write("429 Too Many Requests: rate limit exceeded\n");
              setTimeout(() => child.emit("exit", 1, null), 15);
            }, 20);
          } else if (role === "queuedTarget" && text === "hold turn") {
            releaseBlocker = () => {
              child.stderr.write("429 Too Many Requests: rate limit exceeded\n");
              setTimeout(() => child.emit("exit", 1, null), 15);
            };
          } else {
            upd(child, { sessionUpdate: "usage_update", used: 220_000, size: 258_400 }, sid);
            child.push({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
          }
        }
      }
    });
    return child;
  };

  const home = tmp();
  const baseAdapter = createAcpAdapter({ spawnImpl, provider: "codex", mcp: false, resolved: { file: "/bin/fake", args: [] } });
  const rateLimitAdapter = {
    ...baseAdapter,
    start(opts) {
      return baseAdapter.start({
        ...opts,
        onExit: (info) => opts.onExit(info?.code === 1 ? { ...info, error: "429 Too Many Requests" } : info),
      });
    },
  };
  const runner = new Runner({
    dir: path.join(home, "runner"),
    adapters: { codex: rateLimitAdapter },
  });
  const token = "test-tok-r10";
  const server = createServer(runner, { token });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  writeDiscovery(home, { port, token });
  const client = new RunnerClient({ home, env: {} });
  const backend = new RunnerBackend({ client });
  const compactor = createCompactor({
    runner: backend,
    timeoutMs: 1000,
    queueTimeoutMs: 1000,
    settleMs: 120,
    idlePollMs: 50,
    readEvents: (agentId) => runner.timeline(agentId),
  });

  try {
    // H3 positive: active managed compaction exits on transient rate limit -> parks session AND emits tagged failure -> settles promptly!
    const activeId = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "init active", meta: { role: "lead", team: "t1", lane: "l1" } });
    await settle(6);
    const snapActive = (await backend.fetchAgent(activeId)).agent;
    const t0 = Date.now();
    const resRL = await compactor.run(snapActive, {
      focus: "keep", cap: 150_000, armed: true, labels: { "vs.compact-stage": "150000", "vs.compact-count": "1" },
    });
    const elapsed = Date.now() - t0;
    assert.equal(resRL.outcome, "failed", "H3: rate-limit park exit during active managed compaction settles as failed");
    assert.equal(resRL.reason, "compact-failed");
    assert.equal(resRL.labelOwnership, "owned");
    assert.ok(elapsed < 500, `H3: settled promptly without waiting for timeout (got ${elapsed}ms)`);
    const tlActive = runner.timeline(activeId);
    assert.ok(tlActive.some((e) => e.type === "parked"), "H3: session still parked cleanly on rate limit");
    assert.ok(tlActive.some((e) => e.type === "compacting" && e.result === "failed" && e.reason === "rate-limit-exit" && Number.isSafeInteger(e.compactInputSeq)), "H3: tagged terminal failure emitted for active managed attempt");

    // H3 negative: queued managed job behind a running turn is NOT conflated with the running turn's rate-limit exit!
    const qId = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "ordinary prompt before drop", meta: { role: "lead", team: "t1", lane: "l2" } });
    await settle(6);
    runner.send(qId, "hold turn");
    await settle(4);
    const qCompact = runner.send(qId, "/compact", {
      serverPing: true,
      compactGuard: { requireIdle: false, requireCompactSupported: true, expectedSessionId: "S-queuedTarget", expectedRole: "lead", expectedTeam: "t1", expectedLane: "l2", expectedArchived: false },
    });
    assert.equal(qCompact.queued, true);
    releaseBlocker();
    await settle(6);
    const tlQ = runner.timeline(qId);
    assert.equal(
      tlQ.some((e) => e.type === "compacting" && e.reason === "rate-limit-exit" && e.compactInputSeq === qCompact.inputSeq),
      false,
      "H3: queued managed job must NOT be conflated with running turn's rate-limit exit",
    );

    // M3: _primer excludes dropped managed input sequences while preserving ordinary prompt history!
    const primerText = await runner._primer(qId);
    assert.equal(primerText.includes("ordinary prompt before drop"), true, "M3: ordinary prompt history preserved in primer");
    assert.equal(primerText.includes("/compact"), false, "M3: dropped managed /compact excluded from primer");

    // M1: malformed compactGuard rejected BEFORE clientMsgId receipt reuse and BEFORE retired-lead redirect!
    const succId = runner.create({ provider: "codex", cwd: ".", model: "gpt-6.2-sol", prompt: "init succ", meta: { role: "lead", team: "t1", lane: "l3" } });
    await settle(6);
    const firstOrd = runner.send(succId, "cached ordinary", { clientMsgId: "reuse-key-1" });
    assert.equal("inputSeq" in firstOrd, false, "M1: legacy ordinary receipt omits inputSeq");
    assert.throws(
      () => runner.send(succId, "/compact", { clientMsgId: "reuse-key-1", compactGuard: "malformed" }),
      /compactGuard/,
      "M1: malformed compactGuard rejected BEFORE clientMsgId receipt reuse",
    );
    // Ordinary retry with same clientMsgId still reuses cached receipt unchanged.
    const secondOrd = runner.send(succId, "cached ordinary", { clientMsgId: "reuse-key-1" });
    assert.deepEqual(secondOrd, firstOrd, "M1: ordinary clientMsgId receipt reuse preserved");
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
