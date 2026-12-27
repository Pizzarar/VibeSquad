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
import { AGY_EDIT_TOOLS, AGY_COMMAND_TOOLS, AGY_GATE_DIR, agyCommandText, agyGateArgs, agyHookDecision, agyPassOutput } from "../runner/agy-hook.mjs";
import { createAcpAdapter } from "../runner/adapters/acp.mjs";
import { agentEnv } from "../runner/runner.mjs";
import { applyShellGate } from "../runner/shell-gate.mjs";
import { ANTIGRAVITY_PROVIDER_ID, PROVIDERS } from "../server/provider-registry.mjs";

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
const payload = (CommandLine, name = "run_command", args = { CommandLine, WaitMsBeforeAsync: 3000, toolSummary: "x" }) => ({
  conversationId: "c-1", hookEventName: "PreToolUse", cwd: root, stepIdx: 2, workspacePaths: [root, AGY_GATE_DIR],
  toolCall: { id: "toolu_1", name, args },
});
/** agy 1.5.29's manage_task payload args (live hook stdin, agy-gate-gaps probe S1). */
const task = (Action, Input) => payload(null, "manage_task", { Action, ...(Input === undefined ? {} : { Input }), TaskId: "c-1/task-6" });
const decide = (cmd, role = "worker", opts) => agyHookDecision(payload(cmd), { env: envFor(role, opts) });

test("refuse: a worker's sleep 45 and while/until sleep poll loops; a bg command during a drain (every role)", () => {
  closeDrain();
  for (const [cmd, re] of [["sleep 45", /R6.*limit 30s/], ["while ! test -f never; do sleep 5; done", /R6.*poll loop/], ["until false; do sleep 10; done", /poll loop/]]) {
    const d = decide(cmd);
    assert.equal(d?.decision, "deny", cmd);
    assert.match(d.reason, re);
  }
  // idea-2949: bounded foreground waits pass, unbounded heartbeats still refuse.
  for (const cmd of ["timeout 120 bash -c 'until test -f x; do sleep 5; done'", "npm test; sleep 5"]) assert.equal(decide(cmd), null, cmd);
  assert.equal(decide("npm test; while true; do sleep 10; done")?.decision, "deny");
  // The drain env (VS_SHELL_GATE_DRAIN) comes from applyShellGate, which returns early on win32 by design (runner/shell-gate.mjs:53: the
  // shell gate is POSIX-only, and so is the agy hook, runner/agy-hook.mjs:65), so these drain asserts only make sense off win32.
  if (posix) {
    openDrain();
    try {
      assert.match(decide("nohup npm test > log 2>&1 &")?.reason ?? "", /draining for a runtime restart.*backgrounds itself/s);
      assert.match(decide("setsid true", "lead")?.reason ?? "", /backgrounds itself/);
    } finally { closeDrain(); }
  }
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

test("agy hook contract canary: shipped matchers, exact deny and pass output, and fail-open behavior", { skip: !posix }, () => {
  const agents = join(AGY_GATE_DIR, ".agents");
  const spec = JSON.parse(readFileSync(join(agents, "hooks.json"), "utf8"));
  const groups = spec["vibesquad-gate"].PreToolUse;
  assert.deepEqual(Object.keys(spec), ["vibesquad-gate"]);
  assert.deepEqual(Object.keys(spec["vibesquad-gate"]), ["PreToolUse"]);
  const commandNames = ["run_command", "manage_task", "send_command_input", "shell_exec"];
  assert.deepEqual([...AGY_COMMAND_TOOLS].sort(), [...commandNames].sort());
  assert.deepEqual(groups.map((g) => g.matcher).sort(), [...commandNames, ...AGY_EDIT_TOOLS, "schedule"].sort());
  const [group] = groups;
  const hook = {
    type: "command",
    command: 'NODE_OPTIONS= "${VS_SHELL_GATE_NODE:-node}" ../../agy-hook.mjs',
    timeout: 10,
  };
  for (const g of groups) assert.deepEqual(g, { matcher: g.matcher, hooks: [hook] });
  const exec = (input, role, opts, env = envFor(role, opts)) =>
    spawnSync("/bin/sh", ["-c", group.hooks[0].command], { cwd: agents, env, input: typeof input === "string" ? input : JSON.stringify(input), encoding: "utf8" });
  const run = (cmd, role, opts) => {
    const r = exec(payload(cmd), role, opts);
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  closeDrain();
  const assertDeny = (deny, reason) => {
    assert.deepEqual(deny, { decision: "deny", reason: deny.reason });
    assert.match(deny.reason, reason);
  };
  assertDeny(run("sleep 45", "worker"), /R6/);
  assert.deepEqual(run("sleep 1; echo ok", "worker"), { decision: "ask" }); // never {}: live, agy reads no decision as deny
  openDrain();
  try { assert.equal(run("true &", "lead").decision, "deny"); } finally { closeDrain(); }
  // Task tools: a refused send_input is a deny; a passing one prints NOTHING (agy fails open = no hook; `ask` would add a
  // permission request the baseline never sends: live probes S1/S2/S4).
  const cases = [
    [task("send_input", "sleep 45\n"), task("send_input", "echo ok\n")],
    [payload(null, "send_command_input", { Input: "sleep 45\n" }), payload(null, "send_command_input", { Input: "echo ok\n" })],
    [payload(null, "shell_exec", { Command: "sleep 45" }), payload(null, "shell_exec", { Command: "echo ok" })],
  ];
  for (const [blocked, ok] of cases) {
    const fed = exec(blocked, "worker");
    assert.equal(fed.status, 0, fed.stderr);
    assertDeny(JSON.parse(fed.stdout), /R6/);
    const r = exec(ok, "worker");
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "", JSON.stringify(ok.toolCall.args));
  }
  for (const args of [{ DurationSeconds: 45 }, { CronExpression: "*/5 * * * *" }]) {
    const schedule = payload(null, "schedule", { ...args, Prompt: "summarize the run" });
    const worker = exec(schedule, "worker", { withDrain: true });
    assert.equal(worker.status, 0, worker.stderr);
    assertDeny(JSON.parse(worker.stdout), /R6/);
    const lead = exec(schedule, "lead", { withDrain: true });
    assert.equal(lead.status, 0, lead.stderr);
    assert.equal(lead.stdout, "");
    openDrain();
    try {
      const draining = exec(schedule, "lead", { withDrain: true });
      assert.equal(draining.status, 0, draining.stderr);
      assertDeny(JSON.parse(draining.stdout), /restart drain.*schedule/);
    } finally { closeDrain(); }
  }
  // A payload the hook cannot parse fails open with a warning and no output (agy: no decision printed = fail open, live S3).
  for (const [input, role] of [["not json", "worker"], [payload("cd .", "run_command", { CommandLine: "cd .", Cwd: {} }), "lead"]]) {
    const bad = exec(input, role);
    assert.equal(bad.status, 0);
    assert.equal(bad.stdout, "");
    assert.match(bad.stderr, /could not run.*allowed/);
  }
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
  const w = launch(ANTIGRAVITY_PROVIDER_ID, "worker");
  assert.ok(added(w), w.args.join(" "));
  assert.equal(w.args[0], "acp");
  assert.ok(added(launch(PROVIDERS[ANTIGRAVITY_PROVIDER_ID].usageWorkflow.aliases[0], "lead", { withDrain: true })));
  assert.ok(added(launch(ANTIGRAVITY_PROVIDER_ID, "lead")));
  assert.ok(!added(launch(PROVIDERS.opencode.id, "worker"))); // opencode runs `$SHELL -c`: the shell gate reaches it
  assert.deepEqual(agyGateArgs(["acp", "--add-dir", AGY_GATE_DIR], { gate: true, platform: "linux" }), ["acp", "--add-dir", AGY_GATE_DIR]);
  assert.deepEqual(agyGateArgs(["acp"], { gate: true, platform: "win32" }), ["acp"]);
});

test("task-input tools: manage_task send_input / send_command_input / shell_exec text is judged like a command line; other actions pass", () => {
  closeDrain();
  const w = (p, role = "worker", opts) => agyHookDecision(p, { env: envFor(role, opts) });
  const deny = w(task("send_input", "sleep 60\n"));
  assert.equal(deny?.decision, "deny");
  assert.match(deny.reason, /^input sent to a running command \(manage_task\): vs rule-gate R6/);
  assert.equal(w(task("SEND_INPUT", "while true; do sleep 5; done\n"))?.decision, "deny"); // Action compared case-insensitively
  assert.equal(w(payload(null, "send_command_input", { CommandId: "c1", Input: "sleep 45\n", WaitMs: 500 }))?.decision, "deny");
  assert.equal(w(payload(null, "shell_exec", { Command: "sleep 45" }))?.decision, "deny");
  for (const p of [task("send_input", "y\n"), task("send_input", "sleep 45\n"), task("status"), task("kill"), task("list"), task("send_input")]) {
    if (p.toolCall.args.Input === "sleep 45\n") assert.equal(w(p, "lead"), null, "R6 is worker-only");
    else assert.equal(w(p), null, JSON.stringify(p.toolCall.args));
  }
  assert.equal(agyCommandText({ name: "manage_task", args: { Action: "kill", Input: "sleep 99" } }), null); // only send_input carries input
  assert.equal(agyCommandText({ name: "view_file", args: { CommandLine: "sleep 99" } }), null);
  // Drain env is never set on win32 (applyShellGate returns early there by design, runner/shell-gate.mjs:53); POSIX-only assert.
  if (posix) {
    openDrain();
    try {
      assert.match(w(task("send_input", "npm test &\n"), "lead")?.reason ?? "", /^input sent to a running command \(manage_task\): VibeSquad is draining.*backgrounds itself/s);
      assert.equal(w(task("send_input", "npm test\n"), "lead"), null);
    } finally { closeDrain(); }
  }
  // Pass output: run_command keeps agy's own permission request (it asks with or without the hook), task tools print nothing.
  assert.deepEqual(agyPassOutput(payload("echo ok")), { decision: "ask" });
  for (const n of ["manage_task", "send_command_input", "shell_exec", undefined]) assert.equal(agyPassOutput({ toolCall: { name: n } }), null);
});

test("agy checks controls throughout commands and multi-line task input under R6", () => {
  const env = envFor("worker", { withDrain: false });
  for (const command of [
    "\x00\x1fsleep 45",
    " \x7fwhile true; do sleep 5; done",
    "echo ok; \x00sleep 45",
    "while true; do \x1fsleep 5; done",
    "true; \x7fwhile true; do sleep 5; done",
  ]) {
    for (const call of [payload(command), payload(null, "shell_exec", { Command: command })]) {
      assert.match(agyHookDecision(call, { env })?.reason ?? "", /R6/, JSON.stringify(call.toolCall.args));
    }
  }
  for (const input of [
    "echo ok\r\x00sleep 45\r\n",
    "echo ok\n\x7fwhile true\rdo sleep 5\rdone\r",
    ["echo ok\r\nsl", "eep ", "45\r"],
  ]) {
    for (const call of [task("send_input", input), payload(null, "send_command_input", { Input: input })]) {
      assert.match(agyHookDecision(call, { env })?.reason ?? "", /R6/);
    }
  }
  assert.equal(agyHookDecision(task("send_input", ["echo 'sleep ", "45'\r\n", "vs wait run-id --timeout 45\r"]), { env }), null);
});

test("agy hook contract: missing Node exits 127 with no decision on stdout", { skip: !posix }, () => {
  const agents = join(AGY_GATE_DIR, ".agents");
  const { command } = JSON.parse(readFileSync(join(agents, "hooks.json"), "utf8"))["vibesquad-gate"].PreToolUse[0].hooks[0];
  const env = { ...envFor("worker"), VS_SHELL_GATE_NODE: join(root, "no-such-dir", "node") };
  const r = spawnSync("/bin/sh", ["-c", command], { cwd: agents, env, input: JSON.stringify(payload("sleep 45")), encoding: "utf8" });
  assert.equal(r.status, 127, r.stderr);
  assert.equal(r.stdout, ""); // no decision at all: agy treats a failed hook as fail-open (documented + live), never as `{}` (deny)
  assert.match(r.stderr, /not found|No such file/);
});

test("idea-2049: agy command hook does not hard-refuse mktemp -d (R0); edit hook enforces ~/.vibesquad state boundary", { skip: !posix }, () => {
  closeDrain();
  const vsDir = join(base.HOME, ".vibesquad");
  mkdirSync(vsDir, { recursive: true });
  const vsState = join(vsDir, "server.json");
  writeFileSync(vsState, "{}");
  const safeTmp = join(base.HOME, ".cache", "vs-test-tmp", "agy-2049");
  const workerEnv = { ...envFor("worker", { withDrain: false }), TMPDIR: "/tmp", VS_TEST_TMPDIR: safeTmp };

  assert.equal(agyHookDecision(payload("mktemp -d /tmp/agy-bad.XXXXXX"), { env: workerEnv }), null);
  assert.equal(agyHookDecision(task("send_input", "mktemp -d /tmp/agy-in.XXXXXX\n"), { env: workerEnv }), null);
  assert.equal(agyHookDecision(payload("mktemp /tmp/agy-file.XXXXXX"), { env: workerEnv }), null);
  assert.equal(agyHookDecision(payload(`TMPDIR="${safeTmp}" bash -c 'mktemp -d'`), { env: workerEnv }), null);
  assert.equal(agyHookDecision(payload("mktemp -d /tmp/agy-lead.XXXXXX"), { env: envFor("lead", { withDrain: false }) }), null);

  assert.match(agyHookDecision(payload("mktemp -d ~/.vibesquad/agy-state.XXXXXX"), { env: workerEnv })?.reason ?? "", /VibeSquad internal state/);
  assert.match(agyHookDecision(task("send_input", "mktemp -d ~/.vibesquad/agy-in.XXXXXX\n"), { env: workerEnv })?.reason ?? "", /VibeSquad internal state/);
  assert.equal(agyHookDecision(payload("mktemp -d ~/.vibesquad/agy-lead.XXXXXX"), { env: envFor("lead", { withDrain: false }) }), null);

  assert.match(agyHookDecision(payload(null, "write_file", { Path: vsState }), { env: workerEnv })?.reason ?? "", /VibeSquad internal state/);
  assert.equal(agyHookDecision(payload(null, "write_file", { Path: "/tmp/agy-ordinary.txt" }), { env: workerEnv }), null);
});
