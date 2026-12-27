// acp-mid-turn-drain-gate (docs/lanes/model-agnostic-ops/SPEC.md R6 + "ACP mid-turn drain veto"): ACP agents have no PreToolUse
// hook, so the ACP adapter points $SHELL at runner/shell-shim/bash, which judges the one command the agent hands its shell
// (rule-gates.mjs shellCommandRefusal: the Claude hook's own drain + R6 checks) and passes every descendant through.
// The agent here is test/fixtures/fake-shell-acp.mjs, a real child over stdio that runs each prompt as `$SHELL -c <prompt>`,
// launched by the real createAcpAdapter with the env the runner builds (agentEnv). No provider is called live.
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this); drops an inherited VS_SHELL_GATE
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";
import { createAcpAdapter } from "../runner/adapters/acp.mjs";
import { agentEnv } from "../runner/runner.mjs";
import { acpGateRefusal, pollCommandRefusal, shellCommandRefusal } from "../runner/rule-gates.mjs";
import { applyShellGate, SHELL_SHIM } from "../runner/shell-gate.mjs";

const posix = process.platform !== "win32";
const FAKE = resolve(import.meta.dirname, "fixtures", "fake-shell-acp.mjs");
const testTmp = join(process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp"), "mod-acp-drain");
mkdirSync(testTmp, { recursive: true });
const root = realpathSync(mkdtempSync(join(testTmp, "sg-")));
after(() => rmSync(root, { recursive: true, force: true }));
const drainFile = join(root, "runner", "drain.json");
mkdirSync(join(root, "runner"), { recursive: true });
const openDrain = () => writeFileSync(drainFile, JSON.stringify({ kind: "restart", reason: "vs restart (test)", until: Date.now() + 120_000 }));
const closeDrain = () => rmSync(drainFile, { force: true });

const base = { ...process.env, HOME: join(root, "home"), SHELL: "/bin/bash" };
for (const k of ["VS_AGENT_ID", "VS_ROLE", "VS_LANE", "VS_TEAM", "VS_SHELL_GATE", "VS_SHELL_REAL", "VS_SHELL_GATE_DRAIN"]) delete base[k];
const envFor = (role) => agentEnv(`rn-sg-${role}`, { team: "sq", lane: "model-agnostic-ops", role }, base);

/** One turn of the fake ACP agent: `command` is the prompt; resolves with { rc, text } from its reply. */
function turn(command, { role = "worker", withDrain = true } = {}) {
  const adapter = createAcpAdapter({ provider: "fake-shell", name: "fake-shell", command: process.execPath, args: [FAKE], mcp: false, drainFile: withDrain ? drainFile : null });
  return new Promise((done, fail) => {
    let text = "";
    let handle;
    const timer = setTimeout(() => { handle?.kill(); fail(new Error(`no turn_done for ${command}`)); }, 25_000);
    handle = adapter.start({
      cwd: root, model: undefined, meta: { role }, systemPrompt: "", env: envFor(role), onExit: () => {},
      emit: (type, data) => {
        if (type === "output") text += data.text;
        if (type === "turn_done") { clearTimeout(timer); handle.kill(); done({ rc: Number(/^rc=(-?\d+|null)/.exec(text)?.[1]), text }); }
      },
    });
    handle.send(command);
  });
}
const refused = async (command, re, opts) => { const r = await turn(command, opts); assert.equal(r.rc, 2, `${command} was not refused: ${r.text}`); assert.match(r.text, re); };
const allowed = async (command, opts) => { const r = await turn(command, opts); assert.equal(r.rc, 0, `${command} was refused: ${r.text}`); return r.text; };

test("doneCheck R6: a fake ACP worker's `sleep 45` and `while ...; do sleep 5; done` are refused mid-turn", { skip: !posix }, async () => {
  closeDrain();
  await refused("sleep 45", /R6.*limit 30s/);
  await refused("while ! test -f never; do sleep 5; done", /R6.*poll loop/);
  await refused("until false; do sleep 10; done", /poll loop/);
  await refused("while true; do sleep 5; done", /poll loop/);
  await refused("timeout 900 sleep 600", /R6/);
});

test("idea-2949 R6: bounded foreground waits (timeout <=300, finite for, test runs) pass the ACP shell gate", { skip: !posix }, async () => {
  closeDrain();
  await allowed("timeout 60 sleep 0.1; echo bounded-ok");
  await allowed("npm --version >/dev/null; npm test --help >/dev/null 2>&1 || true; echo t-ok");
});

test("doneCheck drain: a background shell started during a restart drain is refused mid-turn; foreground runs", { skip: !posix }, async () => {
  openDrain();
  try {
    await refused("nohup true > /dev/null 2>&1 &", /draining for a runtime restart.*backgrounds itself/s);
    await refused("true &", /backgrounds itself/);
    await refused("setsid true", /backgrounds itself/, { role: "lead" }); // the drain veto is every role's, like the Claude hook
    assert.match(await allowed("echo foreground ok"), /foreground ok/);
  } finally { closeDrain(); }
});

test("allowed: a short sleep, a background shell with no drain, a lead's long sleep text, a command without sleep", { skip: !posix }, async () => {
  closeDrain();
  assert.match(await allowed("sleep 0.2; echo short"), /short/);
  assert.match(await allowed("for i in 1 2; do sleep 0.1; done; echo loop-ok"), /loop-ok/);
  assert.match(await allowed("true & wait; echo bg-ok"), /bg-ok/);
  assert.match(await allowed("echo 'sleep 600 is only text'"), /only text/);
  // R6 is worker-only (the Claude hook runs it with --git-guard, workers only): a lead's command is not judged for it.
  assert.equal(shellCommandRefusal("sleep 45", { worker: false }), null);
  assert.match(await allowed("echo lead", { role: "lead", withDrain: false }), /lead/);
});

test("allowed: a test suite whose CHILD runs `$SHELL -c 'sleep 45'` passes (only the agent's top-level command is judged)", { skip: !posix }, async () => {
  closeDrain();
  const suite = join(root, "suite.cjs");
  // The child would sleep 45 s: `timeout 1` kills it (exit 124) once it has really started, i.e. the gate let it through.
  writeFileSync(suite, "const r = require('child_process').spawnSync('timeout', ['1', process.env.SHELL, '-c', 'sleep 45'], { encoding: 'utf8' });\n" +
    "console.log('child-rc=' + r.status + ' gate=' + process.env.VS_SHELL_GATE + ' ' + r.stderr.trim());\n");
  const text = await allowed(`node ${suite}`);
  assert.match(text, /child-rc=124 gate=1/);
  assert.doesNotMatch(text, /R6/);
  // and while draining, the suite's own children may background themselves: only the top-level command is judged.
  openDrain();
  try {
    writeFileSync(suite, "const r = require('child_process').spawnSync(process.env.SHELL, ['-c', 'true & wait; echo child-bg-ok'], { encoding: 'utf8' });\nprocess.stdout.write(r.stdout + r.stderr);\n");
    assert.match(await allowed(`node ${suite}`), /child-bg-ok/);
  } finally { closeDrain(); }
});

test("env: ACP workers (and any ACP agent on a drain-aware runner) get the shell gate; others and Claude do not; inherited state is dropped", { skip: !posix }, () => {
  const w = applyShellGate(envFor("worker"), { gate: true, drainFile });
  assert.equal(w.SHELL, SHELL_SHIM);
  assert.equal(w.VS_SHELL_REAL, "/bin/bash");
  assert.equal(w.VS_SHELL_GATE_DRAIN, drainFile);
  assert.equal(w.VS_SHELL_GATE, undefined);
  // agentEnv (every provider, Claude included) drops an inherited gate: a runner started from a gated agent's shell.
  const inherited = { ...base, SHELL: SHELL_SHIM, VS_SHELL_REAL: "/bin/zsh", VS_SHELL_GATE: "1", VS_SHELL_GATE_DRAIN: drainFile };
  const lead = agentEnv("rn-sg-claude", { role: "lead" }, inherited);
  assert.equal(lead.SHELL, "/bin/zsh");
  for (const k of ["VS_SHELL_GATE", "VS_SHELL_REAL", "VS_SHELL_GATE_DRAIN"]) assert.equal(lead[k], undefined, k);
  // a non-POSIX login shell (fish) is not handed `-c <bash>`: the shim runs bash instead.
  assert.equal(applyShellGate({ SHELL: "/usr/bin/fish" }, { gate: true }).VS_SHELL_REAL, "/bin/bash");
  assert.equal(applyShellGate({ SHELL: "/bin/bash" }, { gate: true, platform: "win32" }).SHELL, "/bin/bash", "win32: no-op, like the git shim");
});

test("parity: the shell gate and the Claude hook share one check (rule-gates.mjs)", () => {
  for (const c of ["sleep 45", "while x; do sleep 5; done", "sleep 2", "echo hi"]) {
    assert.equal(shellCommandRefusal(c, { worker: true }), pollCommandRefusal(c), c);
  }
  const drain = { until: Date.now() + 60_000, reason: "t" };
  assert.match(shellCommandRefusal("x &", { drain }), /backgrounds itself/);
  assert.equal(shellCommandRefusal("x &", { drain: { ...drain, until: Date.now() - 1 } }), null, "an expired drain allows");
});

test("idea-2049: ACP shell gate does not add hard refusal for worker mkdir / mktemp -d (R0)", { skip: !posix }, async () => {
  closeDrain();
  const safeTmp = join(base.HOME, ".cache", "vs-test-tmp", "acp-2049");
  await allowed("mktemp -d -u /tmp/vs-acp-dir.XXXXXX >/dev/null");
  assert.equal(shellCommandRefusal("mktemp -d /tmp/vs-acp-dir.XXXXXX", { worker: true, cwd: root, env: { ...base, TMPDIR: "/tmp" } }), null);
  assert.equal(shellCommandRefusal("mkdir /tmp/vs-acp-dir", { worker: true, cwd: root, env: { ...base, TMPDIR: "/tmp" } }), null);
  assert.equal(shellCommandRefusal("mktemp /tmp/vs-acp-file.XXXXXX", { worker: true, cwd: root, env: { ...base, TMPDIR: "/tmp" } }), null);
  assert.equal(shellCommandRefusal(`TMPDIR="${safeTmp}" bash -c 'mktemp -d'`, { worker: true, cwd: root, env: { ...base, TMPDIR: "/tmp" } }), null);
});

test("Solid602 H1: acpGateRefusal enforces state-only mktemp -d check for workers", { skip: !posix }, async () => {
  closeDrain();
  const vsDir = join(base.HOME, ".vibesquad");
  const vsHome = join(root, "vs-home-h1");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(vsHome, { recursive: true });
  const workerEnv = { ...envFor("worker"), TMPDIR: "/tmp", VIBESQUAD_HOME: vsHome };
  const leadEnv = { ...envFor("lead"), TMPDIR: "/tmp", VIBESQUAD_HOME: vsHome };

  // Protected ~/.vibesquad and $VIBESQUAD_HOME internal-state targets are refused through acpGateRefusal
  for (const cmd of [
    "mktemp -d ~/.vibesquad/state.XXXXXX",
    `mktemp -d ${vsDir}/state.XXXXXX`,
    `mktemp -d ${vsHome}/state.XXXXXX`,
    "TMPDIR=~/.vibesquad mktemp -d",
    "TMPDIR=~/.vibesquad bash -c 'mktemp -d'",
  ]) {
    assert.match(acpGateRefusal(cmd, { cwd: root, env: workerEnv }) ?? "", /VibeSquad internal state/, cmd);
  }
  assert.match(acpGateRefusal("mktemp -d", { cwd: root, env: { ...workerEnv, TMPDIR: vsDir } }) ?? "", /VibeSquad internal state/);

  // Ordinary /tmp targets, managed subroots, bare mktemp, and non-worker roles are allowed
  for (const cmd of [
    "mktemp -d /tmp/vs-acp-ok.XXXXXX",
    "mktemp -d",
    "mktemp /tmp/vs-acp-file.XXXXXX",
    `mktemp -d ${join(vsDir, "scratch", "P", "u")}/sub.XXXXXX`,
    `mktemp -d ${join(vsDir, "worktrees", "P", "u")}/sub.XXXXXX`,
    `mktemp -d ${join(vsDir, "cache", "P")}/sub.XXXXXX`,
    "TMPDIR=/tmp mktemp -d",
  ]) {
    assert.equal(acpGateRefusal(cmd, { cwd: root, env: workerEnv }), null, cmd);
  }
  assert.equal(acpGateRefusal("mktemp -d ~/.vibesquad/lead-ok.XXXXXX", { cwd: root, env: leadEnv }), null);
});
