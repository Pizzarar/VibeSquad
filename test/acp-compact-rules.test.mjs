import "./helpers/clean-env.mjs";
import { writeGrokLogin } from "./helpers/grok-login.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Runner } from "../runner/runner.mjs";
import { createAcpAdapter, READ_ONLY_DENY_NOTE } from "../runner/adapters/acp.mjs";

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
