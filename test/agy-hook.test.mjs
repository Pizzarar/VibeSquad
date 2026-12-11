// acp-shell-gate-agy-verify (docs/lanes/model-agnostic-ops/SPEC.md): agy runs run_command in a PTY terminal, never `$SHELL -c`
// (live probe 12-11: `echo gate=$VS_SHELL_GATE shell0=$0; sleep 45` printed `gate= shell0=bash` and slept 45s), so the ACP $SHELL
// gate misses it. The same checks reach agy through its native PreToolUse hook: the ACP adapter adds `--add-dir runner/agy-gate`,
// whose .agents/hooks.json runs runner/agy-hook.mjs (rule-gates.mjs acpGateRefusal, the shell gate's own reader). Here: the pure
// decision, the shipped hooks.json command run the way agy runs it (`sh -c` in the hooks.json dir, agy's payload on stdin, the env
// the runner builds), and the adapter wiring. No provider is called live.
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { AGY_GATE_DIR, agyGateArgs, agyHookDecision } from "../runner/agy-hook.mjs";
import { createAcpAdapter } from "../runner/adapters/acp.mjs";
import { agentEnv } from "../runner/runner.mjs";
import { applyShellGate } from "../runner/shell-gate.mjs";

const posix = process.platform !== "win32";
const testTmp = join(process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp"), "mod-agy-verify");
mkdirSync(testTmp, { recursive: true });
const root = realpathSync(mkdtempSync(join(testTmp, "agy-")));
after(() => rmSync(root, { recursive: true, force: true }));
const drainFile = join(root, "runner", "drain.json");
mkdirSync(join(root, "runner"), { recursive: true });
const openDrain = () => writeFileSync(drainFile, JSON.stringify({ kind: "restart", reason: "vs restart (test)", until: Date.now() + 120_000 }));
const closeDrain = () => rmSync(drainFile, { force: true });

const base = { ...process.env, HOME: join(root, "home"), SHELL: "/bin/bash" };
for (const k of ["VS_AGENT_ID", "VS_ROLE", "VS_LANE", "VS_TEAM", "VS_SHELL_GATE", "VS_SHELL_REAL", "VS_SHELL_GATE_DRAIN", "VS_SHELL_GATE_NODE"]) delete base[k];
/** The env agy (and so its hooks) gets: agentEnv, then the adapter's applyShellGate. */
const envFor = (role, { withDrain = true } = {}) =>
  applyShellGate(agentEnv(`rn-agy-${role}`, { team: "sq", lane: "model-agnostic-ops", role }, base), { gate: true, drainFile: withDrain ? drainFile : null });
/** agy's PreToolUse payload for a run_command (shape from agy 1.5.29's live hook stdin). */
const payload = (CommandLine, name = "run_command") => ({
  conversationId: "c-1", hookEventName: "PreToolUse", cwd: root, stepIdx: 2, workspacePaths: [root, AGY_GATE_DIR],
  toolCall: { id: "toolu_1", name, args: { CommandLine, WaitMsBeforeAsync: 3000, toolSummary: "x" } },
});
const decide = (cmd, role = "worker", opts) => agyHookDecision(payload(cmd), { env: envFor(role, opts) });

test("refuse: a worker's sleep 45 and while/until sleep poll loops; a bg command during a drain (every role)", () => {
  closeDrain();
  for (const [cmd, re] of [["sleep 45", /R6.*limit 30s/], ["while ! test -f never; do sleep 5; done", /R6.*poll loop/], ["until false; do sleep 10; done", /poll loop/]]) {
    const d = decide(cmd);
    assert.equal(d?.decision, "deny", cmd);
    assert.match(d.reason, re);
  }
  openDrain();
  try {
    assert.match(decide("nohup npm test > log 2>&1 &")?.reason ?? "", /draining for a runtime restart.*backgrounds itself/s);
    assert.match(decide("setsid true", "lead")?.reason ?? "", /backgrounds itself/);
  } finally { closeDrain(); }
});

test("allow: short sleep, short loop sleep, bg with no drain, sleep as text, a lead's sleep 45, foreground during a drain, other tools", () => {
  closeDrain();
  for (const cmd of ["sleep 2", "for i in 1 2; do sleep 1; done", "npm test &", "echo 'sleep 600 is only text'", "npm test"]) assert.equal(decide(cmd), null, cmd);
  assert.equal(decide("sleep 45", "lead"), null); // R6 is worker-only, like the shell gate and the Claude hook
  assert.equal(agyHookDecision(payload("sleep 45", "view_file"), { env: envFor("worker") }), null);
  assert.equal(agyHookDecision({}, { env: envFor("worker") }), null);
  openDrain();
  try { assert.equal(decide("npm test", "lead"), null); } finally { closeDrain(); }
  assert.equal(decide("npm test &", "lead", { withDrain: false }), null);
});

test("the shipped hooks.json, run as agy runs it (sh -c in its dir, payload on stdin), denies / passes with decision ask under the runner env", { skip: !posix }, () => {
  const agents = join(AGY_GATE_DIR, ".agents");
  const spec = JSON.parse(readFileSync(join(agents, "hooks.json"), "utf8"));
  const [group] = spec["vibesquad-gate"].PreToolUse;
  assert.equal(group.matcher, "run_command");
  const run = (cmd, role, opts) => {
    const r = spawnSync("/bin/sh", ["-c", group.hooks[0].command], { cwd: agents, env: envFor(role, opts), input: JSON.stringify(payload(cmd)), encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  closeDrain();
  const deny = run("sleep 45", "worker");
  assert.equal(deny.decision, "deny");
  assert.match(deny.reason, /R6/);
  assert.deepEqual(Object.keys(deny).sort(), ["decision", "reason"]); // agy parses hook output strictly (protojson)
  assert.deepEqual(run("sleep 1; echo ok", "worker"), { decision: "ask" }); // never {}: live, agy reads no decision as deny
  openDrain();
  try { assert.equal(run("true &", "lead").decision, "deny"); } finally { closeDrain(); }
  // A payload the hook cannot parse fails open with a warning, like the shell gate.
  const bad = spawnSync("/bin/sh", ["-c", group.hooks[0].command], { cwd: agents, env: envFor("worker"), input: "not json", encoding: "utf8" });
  assert.equal(bad.status, 0);
  assert.deepEqual(JSON.parse(bad.stdout), { decision: "ask" });
  assert.match(bad.stderr, /could not run.*allowed/);
});

function fakeSpawn() {
  const impl = (file, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    impl.calls.push({ file, args, opts });
    return child;
  };
  impl.calls = [];
  return impl;
}
const launch = (provider, role, { withDrain = false } = {}) => {
  const spawnImpl = fakeSpawn();
  const a = createAcpAdapter({ spawnImpl, provider, mcp: false, resolved: { file: "/bin/fake", args: [] }, drainFile: withDrain ? drainFile : null });
  const h = a.start({ cwd: root, meta: { role }, systemPrompt: "", env: agentEnv(`rn-l-${role}`, { role }, base), emit: () => {}, onExit: () => {} });
  h.kill?.();
  return spawnImpl.calls[0];
};

test("adapter: agy gets --add-dir runner/agy-gate exactly when the shell gate is on (worker, or any role with a drain file)", { skip: !posix }, () => {
  const added = (c) => c.args.join(" ").includes(`--add-dir ${AGY_GATE_DIR}`);
  const w = launch("antigravity-cli", "worker");
  assert.ok(added(w), w.args.join(" "));
  assert.equal(w.args[0], "acp");
  assert.ok(added(launch("agy", "lead", { withDrain: true })));
  assert.ok(!added(launch("antigravity-cli", "lead")));
  assert.ok(!added(launch("opencode", "worker"))); // opencode runs `$SHELL -c`: the shell gate reaches it
  assert.deepEqual(agyGateArgs(["acp", "--add-dir", AGY_GATE_DIR], { gate: true, platform: "linux" }), ["acp", "--add-dir", AGY_GATE_DIR]);
  assert.deepEqual(agyGateArgs(["acp"], { gate: true, platform: "win32" }), ["acp"]);
});
