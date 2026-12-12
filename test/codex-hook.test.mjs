// acp-shell-gate-codex (docs/lanes/model-agnostic-ops/SPEC.md): codex runs each command as a literal `/bin/bash -lc '<cmd>'` and
// ignores $SHELL (probe rn-bd8ff2e73408: SHELL=<shim>, `sleep 45` ran 45 s), so the ACP $SHELL gate misses it. The same checks reach
// codex through its native PreToolUse hook: the ACP adapter puts runner/codex-hook.mjs into codex-acp's CODEX_CONFIG (hooks, plus
// bypass_hook_trust so the session-flag hook runs; workers also get features.unified_exec_tty=false). Here: the pure decision, the
// injected hook command run the way codex runs it (`sh -c`, codex's PreToolUse payload on stdin, the env the runner builds), the
// CODEX_CONFIG merge, and the adapter wiring. No provider is called live (live check: the commit message / SPEC row).
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { CODEX_HOOK, CODEX_SHELL_TOOL, codexGateEnv, codexHookCommand, codexHookDecision } from "../runner/codex-hook.mjs";
import { createAcpAdapter } from "../runner/adapters/acp.mjs";
import { agentEnv } from "../runner/runner.mjs";
import { shellCommandRefusal } from "../runner/rule-gates.mjs";
import { applyShellGate } from "../runner/shell-gate.mjs";

const posix = process.platform !== "win32";
const testTmp = join(process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp"), "mod-codex-gate");
mkdirSync(testTmp, { recursive: true });
const root = realpathSync(mkdtempSync(join(testTmp, "codex-")));
after(() => rmSync(root, { recursive: true, force: true }));
const drainFile = join(root, "runner", "drain.json");
mkdirSync(join(root, "runner"), { recursive: true });
const openDrain = () => writeFileSync(drainFile, JSON.stringify({ kind: "restart", reason: "vs restart (test)", until: Date.now() + 120_000 }));
const closeDrain = () => rmSync(drainFile, { force: true });

const base = { ...process.env, HOME: join(root, "home"), SHELL: "/bin/bash" };
for (const k of ["VS_AGENT_ID", "VS_ROLE", "VS_LANE", "VS_TEAM", "VS_SHELL_GATE", "VS_SHELL_REAL", "VS_SHELL_GATE_DRAIN", "CODEX_CONFIG"]) delete base[k];
/** The env the ACP adapter hands codex-acp: agentEnv + the shell gate + our CODEX_CONFIG. */
const gatedEnv = (role, { withDrain = true } = {}) => {
  const env = applyShellGate(agentEnv(`rn-cx-${role}`, { team: "sq", lane: "model-agnostic-ops", role }, base), { gate: true, drainFile: withDrain ? drainFile : null });
  return codexGateEnv(env, { gate: true, worker: role === "worker", platform: "linux" });
};
// codex's PreToolUse payload for a shell command (live capture 12-12, codex 0.177.3 via codex-acp 2.14.1).
const payload = (command, tool = CODEX_SHELL_TOOL) => ({ session_id: "s", turn_id: "t", transcript_path: null, cwd: root, hook_event_name: "PreToolUse",
  model: "m", permission_mode: "bypassPermissions", tool_name: tool, tool_input: { command }, tool_use_id: "exec-1" });

/** Run the hook command from CODEX_CONFIG the way codex does: through a POSIX shell, payload on stdin, the agent's env. */
function runHook(command, env, tool) {
  const group = JSON.parse(env.CODEX_CONFIG).hooks.PreToolUse.find((g) => g.matcher === CODEX_SHELL_TOOL);
  const r = spawnSync("/bin/sh", ["-c", group.hooks[0].command], { input: JSON.stringify(payload(command, tool)), env, encoding: "utf8", cwd: root });
  return { status: r.status, out: r.stdout.trim() ? JSON.parse(r.stdout) : null, stderr: r.stderr };
}
const denyReason = (r) => r.out?.hookSpecificOutput?.permissionDecision === "deny" ? r.out.hookSpecificOutput.permissionDecisionReason : null;

test("pure: a worker's sleep 45 / poll loop is denied with the R6 text; echo, other tools and a lead's sleep pass", () => {
  closeDrain();
  const w = { VS_ROLE: "worker" };
  const d = codexHookDecision(payload("sleep 45 && echo slept"), { env: w });
  assert.equal(d.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(d.hookSpecificOutput.permissionDecision, "deny");
  assert.match(d.hookSpecificOutput.permissionDecisionReason, /R6.*limit 30s/);
  assert.match(codexHookDecision(payload("while true; do sleep 5; done"), { env: w }).hookSpecificOutput.permissionDecisionReason, /poll loop/);
  assert.equal(codexHookDecision(payload("echo ok"), { env: w }), null);
  assert.equal(codexHookDecision(payload("sleep 45", "apply_patch"), { env: w }), null);
  assert.equal(codexHookDecision(payload("sleep 45"), { env: { VS_ROLE: "lead" } }), null);
  assert.equal(codexHookDecision({ tool_name: "Bash", tool_input: {} }, { env: w }), null);
});

test("parity: the codex hook and the $SHELL gate share one check (rule-gates.mjs acpGateRefusal)", () => {
  for (const c of ["sleep 45", "until false; do sleep 10; done", "sleep 2", "echo hi", "x &"]) {
    const why = codexHookDecision(payload(c), { env: { VS_ROLE: "worker" } })?.hookSpecificOutput.permissionDecisionReason ?? null;
    assert.equal(why, shellCommandRefusal(c, { worker: true }), c);
  }
});

test("hook command: run as codex runs it, it denies a worker's sleep 45 and a drain-time background shell, passes echo", { skip: !posix }, () => {
  closeDrain();
  const w = gatedEnv("worker");
  let r = runHook("sleep 45", w);
  assert.equal(r.status, 0, r.stderr);
  assert.match(denyReason(r), /R6.*limit 30s/);
  r = runHook("echo ok", w);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.out, null, "pass = no output");
  openDrain();
  try {
    assert.match(denyReason(runHook("nohup true > /dev/null 2>&1 &", gatedEnv("lead"))), /backgrounds itself/);
    assert.equal(runHook("echo foreground", gatedEnv("lead")).out, null);
  } finally { closeDrain(); }
  // a lead's sleep is not R6's business (worker-only, like the Claude hook and the shell gate)
  assert.equal(runHook("sleep 45", gatedEnv("lead")).out, null);
});

test("hook command: a crash (bad stdin) fails open with a warning, like the shell gate", { skip: !posix }, () => {
  const r = spawnSync("/bin/sh", ["-c", codexHookCommand()], { input: "{not json", env: gatedEnv("worker"), encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /could not run.*command allowed/);
});

test("CODEX_CONFIG: merged into an existing config, deduped, stripped when the gate is off; workers lose TTY exec sessions", () => {
  const hookCount = (env) => (JSON.parse(env.CODEX_CONFIG ?? "{}").hooks?.PreToolUse ?? []).length;
  const own = { matcher: "Bash", hooks: [{ type: "command", command: "/usr/bin/true", timeout: 5 }] };
  const env = { CODEX_CONFIG: JSON.stringify({ model_reasoning_effort: "high", hooks: { PreToolUse: [own] }, features: { fast_mode: true } }) };
  codexGateEnv(env, { gate: true, worker: true, platform: "linux" });
  let cfg = JSON.parse(env.CODEX_CONFIG);
  assert.equal(cfg.model_reasoning_effort, "high");
  assert.equal(cfg.bypass_hook_trust, true);
  assert.deepEqual(cfg.features, { fast_mode: true, unified_exec_tty: false });
  assert.deepEqual(cfg.hooks.PreToolUse[0], own);
  assert.equal(cfg.hooks.PreToolUse[1].matcher, CODEX_SHELL_TOOL);
  assert.ok(cfg.hooks.PreToolUse[1].hooks[0].command.includes(CODEX_HOOK));
  codexGateEnv(env, { gate: true, worker: true, platform: "linux" });
  assert.equal(hookCount(env), 2, "a second install (an inherited gated env) does not stack");
  codexGateEnv(env, { gate: true, worker: false, platform: "linux" });
  assert.equal(JSON.parse(env.CODEX_CONFIG).features.unified_exec_tty, undefined, "a lead keeps TTY sessions");
  codexGateEnv(env, { gate: false, platform: "linux" });
  cfg = JSON.parse(env.CODEX_CONFIG);
  assert.deepEqual(cfg, { model_reasoning_effort: "high", hooks: { PreToolUse: [own] }, features: { fast_mode: true } });
  const empty = codexGateEnv(codexGateEnv({}, { gate: true, platform: "linux" }), { gate: false, platform: "linux" });
  assert.equal(empty.CODEX_CONFIG, undefined);
  assert.equal(codexGateEnv({ CODEX_CONFIG: "{bad" }, { gate: true, platform: "linux" }).CODEX_CONFIG, "{bad");
  assert.equal(codexGateEnv({}, { gate: true, platform: "win32" }).CODEX_CONFIG, undefined, "win32: no gate, as for agy");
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
  return JSON.parse(spawnImpl.calls[0].opts.env.CODEX_CONFIG ?? "null");
};

test("adapter: codex gets the hook exactly when the shell gate is on (worker, or any role with a drain file); opencode/agy do not", { skip: !posix }, () => {
  const hooked = (cfg) => Boolean(cfg?.hooks?.PreToolUse?.some((g) => g.hooks[0].command.includes(CODEX_HOOK))) && cfg.bypass_hook_trust === true;
  const w = launch("codex", "worker");
  assert.ok(hooked(w), JSON.stringify(w));
  assert.equal(w.features.unified_exec_tty, false);
  const lead = launch("codex", "lead", { withDrain: true });
  assert.ok(hooked(lead));
  assert.equal(lead.features?.unified_exec_tty, undefined);
  assert.equal(launch("codex", "lead"), null);
  assert.equal(launch("opencode", "worker"), null);
  assert.equal(launch("antigravity-cli", "worker"), null);
});
