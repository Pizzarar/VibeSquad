// acp-shell-gate-codex (docs/lanes/model-agnostic-ops/SPEC.md): codex runs each command as a literal `/bin/bash -lc '<cmd>'` and
// ignores $SHELL (probe rn-bd8ff2e73408: SHELL=<shim>, `sleep 45` ran 45 s), so the ACP $SHELL gate misses it. The same checks reach
// codex through its native PreToolUse hook: the ACP adapter puts runner/codex-hook.mjs into codex-acp's CODEX_CONFIG (hooks, plus a
// hooks.state trust entry for that one hook, never bypass_hook_trust; workers also get features.unified_exec_tty=false). Here: the
// pure decision, the injected hook command run the way codex runs it (`sh -c`, codex's PreToolUse payload on stdin, the env the
// runner builds), the CODEX_CONFIG merge, the adapter wiring, and (when a codex binary is installed) codex's own hooks/list verdict:
// our hook trusted, a planted project .codex/hooks.json not. No model is called (live check: the commit message / SPEC row).
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { CODEX_GATE_MARK_ENV, CODEX_HOOK, CODEX_SHELL_TOOL, codexCommandText, codexGateEnv, codexHookCommand, codexHookDecision, codexHookGroup, codexHookHash, codexHookKey } from "../runner/codex-hook.mjs";
import { createAcpAdapter } from "../runner/adapters/acp.mjs";
import { agentEnv } from "../runner/runner.mjs";
import { shellCommandRefusal } from "../runner/rule-gates.mjs";
import { applyShellGate } from "../runner/shell-gate.mjs";

const posix = process.platform !== "win32";
// idea-2433 (docs/lanes/bug-chaser/codex-hook-win32-1212d.md): on win32 the hook is never installed (codexGateEnv and applyShellGate
// return the env unchanged, runner/codex-hook.mjs + runner/shell-gate.mjs) and its command is POSIX sh, so tests that RUN the hook
// skip there by design. The adapter test runs on win32 and asserts that nothing is injected.
const POSIX_ONLY = !posix && "win32 by design: codexGateEnv installs no hook (POSIX sh command, no shell gate on win32)";
const testTmp = join(process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp"), "mod-codex-gate");
mkdirSync(testTmp, { recursive: true });
const root = realpathSync(mkdtempSync(join(testTmp, "codex-")));
after(() => rmSync(root, { recursive: true, force: true }));
const drainFile = join(root, "runner", "drain.json");
mkdirSync(join(root, "runner"), { recursive: true });
const openDrain = () => writeFileSync(drainFile, JSON.stringify({ kind: "restart", reason: "vs restart (test)", until: Date.now() + 120_000 }));
const closeDrain = () => rmSync(drainFile, { force: true });

const base = { ...process.env, HOME: join(root, "home"), SHELL: "/bin/bash" };
for (const k of ["VS_AGENT_ID", "VS_ROLE", "VS_LANE", "VS_TEAM", "VS_SHELL_GATE", "VS_SHELL_REAL", "VS_SHELL_GATE_DRAIN", "CODEX_CONFIG", "VS_CODEX_GATE"]) delete base[k];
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
  const group = JSON.parse(env.CODEX_CONFIG).hooks.PreToolUse.find((g) => g.matcher === CODEX_SHELL_TOOL || g.matcher === "*");
  const r = spawnSync("/bin/sh", ["-c", group.hooks[0].command], { input: JSON.stringify(payload(command, tool)), env, encoding: "utf8", cwd: root });
  return { status: r.status, out: r.stdout.trim() ? JSON.parse(r.stdout) : null, stderr: r.stderr };
}
function runHookRaw(command, env) {
  const group = JSON.parse(env.CODEX_CONFIG).hooks.PreToolUse.find((g) => g.matcher === CODEX_SHELL_TOOL);
  return spawnSync("/bin/sh", ["-c", group.hooks[0].command], { input: JSON.stringify(payload(command)), env, encoding: "utf8", cwd: root });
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

test("hook command: run as codex runs it, it denies a worker's sleep 45 and a drain-time background shell, passes echo", { skip: POSIX_ONLY }, () => {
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

test("hook command: a crash (bad stdin) fails open with a warning, like the shell gate", { skip: POSIX_ONLY }, () => {
  const r = spawnSync("/bin/sh", ["-c", codexHookCommand()], { input: "{not json", env: gatedEnv("worker"), encoding: "utf8" });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /could not run.*command allowed/);
});

test("CODEX_CONFIG: merged into an existing config, trust scoped to our hook (no bypass), deduped, stripped exactly when the gate is off", () => {
  const own = { matcher: "Bash", hooks: [{ type: "command", command: "/usr/bin/true", timeout: 5 }] };
  const ownState = { "/<session-flags>/config.toml:pre_tool_use:0:0": { trusted_hash: "sha256:owner" } };
  const orig = { model_reasoning_effort: "high", hooks: { PreToolUse: [own], state: ownState }, features: { fast_mode: true } };
  const env = { CODEX_CONFIG: JSON.stringify(orig) };
  codexGateEnv(env, { gate: true, worker: true, platform: "linux" });
  let cfg = JSON.parse(env.CODEX_CONFIG);
  assert.equal(cfg.bypass_hook_trust, undefined, "M2: never trust every hook");
  assert.equal(cfg.model_reasoning_effort, "high");
  assert.deepEqual(cfg.features, { fast_mode: true, unified_exec_tty: false });
  assert.deepEqual(cfg.hooks.PreToolUse[0], own);
  assert.deepEqual(cfg.hooks.PreToolUse[1], codexHookGroup());
  assert.deepEqual(cfg.hooks.state, { ...ownState, [codexHookKey(1)]: { trusted_hash: codexHookHash(codexHookGroup()) } }, "our entry is keyed by its index, the owner's kept");
  codexGateEnv(env, { gate: true, worker: true, platform: "linux" });
  assert.deepEqual(JSON.parse(env.CODEX_CONFIG), cfg, "a second install (an inherited gated env) does not stack");
  codexGateEnv(env, { gate: true, worker: false, platform: "linux" });
  assert.equal(JSON.parse(env.CODEX_CONFIG).features.unified_exec_tty, undefined, "a role outside the guards keeps TTY sessions");
  codexGateEnv(env, { gate: false, platform: "linux" });
  assert.deepEqual(JSON.parse(env.CODEX_CONFIG), orig);
  assert.equal(env[CODEX_GATE_MARK_ENV], undefined);
  // L2: an owner's own unified_exec_tty=false is not VS's to remove (tracked in VS_CODEX_GATE, not inferred).
  const ownTty = { CODEX_CONFIG: JSON.stringify({ features: { unified_exec_tty: false } }) };
  codexGateEnv(codexGateEnv(ownTty, { gate: true, worker: true, platform: "linux" }), { gate: false, platform: "linux" });
  assert.deepEqual(JSON.parse(ownTty.CODEX_CONFIG), { features: { unified_exec_tty: false } });
  const empty = codexGateEnv(codexGateEnv({}, { gate: true, platform: "linux" }), { gate: false, platform: "linux" });
  assert.equal(empty.CODEX_CONFIG, undefined);
  assert.equal(codexGateEnv({ CODEX_CONFIG: "{bad" }, { gate: true, platform: "linux" }).CODEX_CONFIG, "{bad");
  assert.equal(codexGateEnv({}, { gate: true, platform: "win32" }).CODEX_CONFIG, undefined, "win32: no gate, as for agy");
});

test("trust hash: codexHookHash reproduces the hashes codex 0.177.3 printed (hooks/list currentHash, 12-12)", () => {
  const g = (matcher, timeout) => ({ ...(matcher !== undefined ? { matcher } : {}), hooks: [{ type: "command", command: "/bin/true", ...(timeout !== undefined ? { timeout } : {}) }] });
  assert.equal(codexHookHash(g("*", 10)), "sha256:f86e6ba7f579ef953a337b7e5a824c4372adcc3ddd10f01d03e1da6ab4617dd6");
  assert.equal(codexHookHash(g("*", 11)), "sha256:be8d1d60721b4b9a4522b2a08fa41071e7e5a7f078346ab7c3dd617d7535a623");
  assert.equal(codexHookHash(g("Bash", 10)), "sha256:33736d77d91e4126941b10e5db328ffada68c66f898305a07754706a938ebd23");
  assert.equal(codexHookHash(g("*")), "sha256:f4002a61b22cf6cf32756309955b6f708a55f9b7a359845bbddd3d420a3f20a6");
  assert.equal(codexHookHash(g()), "sha256:8f7a965a0a9eaa9814cc7d1b5b13a5bec78abd403b73e7e3818b88280da42377");
});

test("L1: an argv-array command is joined and judged; any other non-string warns and passes", () => {
  const warned = [];
  const warn = (m) => warned.push(m);
  const w = { VS_ROLE: "worker" };
  assert.equal(codexCommandText({ tool_input: { command: ["sleep", "45"] } }, warn), "sleep 45");
  assert.match(codexHookDecision({ tool_name: "Bash", tool_input: { command: ["sleep", "45"] } }, { env: w, warn }).hookSpecificOutput.permissionDecisionReason, /R6/);
  assert.equal(codexHookDecision({ tool_name: "Bash", tool_input: { command: { cmd: "sleep 45" } } }, { env: w, warn }), null);
  assert.equal(codexHookDecision({ tool_name: "Bash", tool_input: { command: ["sleep", 45] } }, { env: w, warn }), null);
  assert.equal(warned.length, 2);
  assert.match(warned[0], /tool_input\.command is object, not judged; command allowed/);
  assert.match(warned[1], /non-strings/);
  assert.equal(codexHookDecision({ tool_name: "Bash", tool_input: {} }, { env: w, warn }), null);
  assert.equal(warned.length, 2, "a missing command is not a malformed one");
});

test("M1: node missing -> the injected hook command exits 127 with no stdout (codex runs past a failed hook: live 12-12)", { skip: POSIX_ONLY }, () => {
  const env = { ...gatedEnv("worker"), VS_SHELL_GATE_NODE: join(root, "no-such-node") };
  const r = runHookRaw("sleep 45", env);
  assert.equal(r.status, 127);
  assert.equal(r.stdout, "");
});

/** The codex binary codex-acp runs (its npx-bundled @openai/codex), else VS_TEST_CODEX_BIN; null when neither is installed. */
function codexBin() {
  if (process.env.VS_TEST_CODEX_BIN) return process.env.VS_TEST_CODEX_BIN;
  const npx = join(userInfo().homedir, ".npm", "_npx");
  const plat = `codex-${process.platform}-${process.arch}`;
  for (const d of existsSync(npx) ? readdirSync(npx) : []) {
    const nm = join(npx, d, "node_modules");
    if (!existsSync(join(nm, "@agentclientprotocol", "codex-acp"))) continue;
    const vendor = join(nm, "@openai", plat, "vendor");
    for (const t of existsSync(vendor) ? readdirSync(vendor) : []) if (existsSync(join(vendor, t, "bin", "codex"))) return join(vendor, t, "bin", "codex");
  }
  return null;
}
const tomlKey = (k) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));
const toml = (v) => (Array.isArray(v) ? `[${v.map(toml).join(", ")}]` : v && typeof v === "object" ? `{${Object.entries(v).map(([k, x]) => `${tomlKey(k)}=${toml(x)}`).join(", ")}}` : JSON.stringify(v));
/** codex's own hooks/list for `cwd`, with the -c overrides codex-acp would pass; a throwaway CODEX_HOME (never the owner's). */
function hooksList(bin, cwd, overrides) {
  const codexHome = mkdtempSync(join(root, "codex-home-"));
  const p = spawn(bin, ["app-server", ...overrides.flatMap((o) => ["-c", o])], { stdio: ["pipe", "pipe", "ignore"], env: { ...process.env, CODEX_HOME: codexHome } });
  const send = (o) => p.stdin.write(JSON.stringify(o) + "\n");
  return new Promise((done, fail) => {
    const timer = setTimeout(() => { p.kill(); fail(new Error("codex hooks/list timed out")); }, 20_000);
    let buf = "";
    p.stdout.on("data", (d) => {
      buf += d;
      for (let i; (i = buf.indexOf("\n")) >= 0;) {
        const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1);
        if (m.id === 1) { send({ method: "initialized" }); send({ id: 2, method: "hooks/list", params: { cwds: [cwd] } }); }
        else if (m.id === 2) { clearTimeout(timer); p.kill(); if (m.error) fail(new Error(JSON.stringify(m.error))); else done(m.result.data.flatMap((e) => e.hooks)); }
      }
    });
    send({ id: 1, method: "initialize", params: { clientInfo: { name: "vs-test", version: "0" }, capabilities: { experimentalApi: true } } });
  });
}

const BIN = posix ? codexBin() : null;
test("codex itself: our session-flag hook is trusted by its scoped entry; a planted project .codex/hooks.json stays untrusted", { skip: POSIX_ONLY || (!BIN && "no codex binary (codex-acp's bundled @openai/codex) installed") }, async () => {
  const project = join(root, "planted");
  mkdirSync(join(project, ".codex"), { recursive: true });
  writeFileSync(join(project, ".codex", "hooks.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "touch planted-ran" }] }] } }));
  const owner = { hooks: { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "/bin/true" }] }] } };
  const cfg = JSON.parse(codexGateEnv({ CODEX_CONFIG: JSON.stringify(owner) }, { gate: true, worker: true, platform: "linux" }).CODEX_CONFIG);
  // codex-acp: `hooks` (and `projects`) go to app-server as -c; the project is trusted here, the worst case for a planted file.
  const hooks = await hooksList(BIN, project, [`hooks=${toml(cfg.hooks)}`, `projects=${toml({ [project]: { trust_level: "trusted" } })}`]);
  const by = (src) => hooks.filter((h) => h.source === src);
  const ours = by("sessionFlags").find((h) => h.command === codexHookCommand());
  assert.ok(ours, JSON.stringify(hooks));
  assert.equal(ours.key, codexHookKey(1));
  assert.equal(ours.currentHash, codexHookHash(codexHookGroup()), "codex's hash shape changed: update codexHookHash");
  assert.equal(ours.trustStatus, "trusted");
  assert.equal(by("sessionFlags").find((h) => h.command === "/bin/true")?.trustStatus, "untrusted", "the owner's untrusted hook is not trusted by ours");
  assert.equal(by("project").length, 1, JSON.stringify(hooks));
  assert.equal(by("project")[0].trustStatus, "untrusted");
  const lead = JSON.parse(gatedEnv("lead").CODEX_CONFIG);
  const entries = await hooksList(BIN, project, [`hooks=${toml(lead.hooks)}`]);
  assert.equal(entries.find(h => h.command === codexHookCommand())?.trustStatus, "trusted");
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

test("adapter: codex gets the hook exactly when the shell gate is on (worker, or any role with a drain file); opencode/agy do not; win32: none (by design)", () => {
  if (!posix) {
    // codexGateEnv returns the env unchanged on win32: no CODEX_CONFIG for any role, gate on or off (runner/codex-hook.mjs).
    for (const [role, o] of [["worker", {}], ["lead", { withDrain: true }], ["lead", {}]]) assert.equal(launch("codex", role, o), null, role);
    assert.equal(launch("opencode", "worker"), null);
    return;
  }
  const hooked = (cfg) => Boolean(cfg?.hooks?.PreToolUse?.some((g) => g.hooks[0].command.includes(CODEX_HOOK))) && cfg.bypass_hook_trust === undefined && Object.values(cfg.hooks.state ?? {}).length === 1;
  const w = launch("codex", "worker");
  assert.ok(hooked(w), JSON.stringify(w));
  assert.equal(w.features.unified_exec_tty, false);
  const lead = launch("codex", "lead", { withDrain: true });
  assert.ok(hooked(lead));
  assert.equal(lead.features?.unified_exec_tty, false);
  assert.ok(hooked(launch("codex", "lead")));
  assert.equal(launch("opencode", "worker"), null);
  assert.equal(launch("antigravity-cli", "worker"), null);
});
