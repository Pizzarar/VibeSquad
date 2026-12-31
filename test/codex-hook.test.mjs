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
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { after, test } from "node:test";
import { CODEX_GATE_MARK_ENV, CODEX_HOOK, CODEX_SHELL_TOOL, codexCommandText, codexGateEnv, codexHookCommand, codexHookDecision, codexHookGroup, codexHookHash, codexHookKey, probeCodexHookTrust } from "../runner/codex-hook.mjs";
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
  const group = JSON.parse(env.CODEX_CONFIG).hooks.PreToolUse.find((g) => g.matcher === CODEX_SHELL_TOOL || g.matcher === "*");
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
  assert.equal(codexHookDecision(payload("*** Begin Patch\n*** Update File: /tmp/codex-note.txt\n+sleep 45\n*** End Patch", "apply_patch"), { env: w }), null);
  assert.match(codexHookDecision(payload("sleep 45", "apply_patch"), { env: w })?.hookSpecificOutput?.permissionDecisionReason ?? "", /no target path could be verified/);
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
  assert.deepEqual(cfg.features, { fast_mode: true, hooks: true, unified_exec_tty: false });
  assert.deepEqual(JSON.parse(env[CODEX_GATE_MARK_ENV]).hooksPin, {});
  assert.deepEqual(cfg.hooks.PreToolUse[0], own);
  assert.deepEqual(cfg.hooks.PreToolUse[1], { ...codexHookGroup(), matcher: "*" });
  assert.deepEqual(cfg.hooks.state, { ...ownState, [codexHookKey(1)]: { trusted_hash: codexHookHash({ ...codexHookGroup(), matcher: "*" }) } }, "our entry is keyed by its index, the owner's kept");
  codexGateEnv(env, { gate: true, worker: true, platform: "linux" });
  assert.deepEqual(JSON.parse(env.CODEX_CONFIG), cfg, "a second install (an inherited gated env) does not stack");
  codexGateEnv(env, { gate: true, worker: false, platform: "linux" });
  assert.equal(JSON.parse(env.CODEX_CONFIG).features.unified_exec_tty, undefined, "a role outside the guards keeps TTY sessions");
  codexGateEnv(env, { gate: false, platform: "linux" });
  assert.deepEqual(JSON.parse(env.CODEX_CONFIG), orig);
  assert.equal(env[CODEX_GATE_MARK_ENV], undefined);
  // L2: an owner's own unified_exec_tty=false is not VS's to remove (tracked in VS_CODEX_GATE, not inferred).
  for (const hooks of [true, false]) {
    const features = { hooks, unified_exec_tty: false };
    const ownFeatures = { CODEX_CONFIG: JSON.stringify({ features }) };
    codexGateEnv(ownFeatures, { gate: true, worker: true, platform: "linux" });
    assert.equal(JSON.parse(ownFeatures.CODEX_CONFIG).features.hooks, true);
    assert.deepEqual(JSON.parse(ownFeatures[CODEX_GATE_MARK_ENV]).hooksPin, hooks ? undefined : { previous: false });
    codexGateEnv(ownFeatures, { gate: false, platform: "linux" });
    assert.deepEqual(JSON.parse(ownFeatures.CODEX_CONFIG), { features });
  }
  const dotted = { CODEX_CONFIG: JSON.stringify({ "features.hooks": false }) };
  codexGateEnv(dotted, { gate: true, platform: "linux" });
  assert.equal(JSON.parse(dotted.CODEX_CONFIG)["features.hooks"], undefined);
  assert.equal(JSON.parse(dotted.CODEX_CONFIG).features.hooks, true);
  codexGateEnv(dotted, { gate: false, platform: "linux" });
  assert.deepEqual(JSON.parse(dotted.CODEX_CONFIG), { "features.hooks": false });
  const empty = codexGateEnv(codexGateEnv({}, { gate: true, platform: "linux" }), { gate: false, platform: "linux" });
  assert.equal(empty.CODEX_CONFIG, undefined);
  assert.equal(codexGateEnv({}, { gate: true, platform: "win32" }).CODEX_CONFIG, undefined, "win32: no gate, as for agy");
});

test("CODEX_CONFIG: malformed JSON and non-object values warn and still install the gate", () => {
  for (const CODEX_CONFIG of ["{bad", "", '""', "[]", "null", "42"]) {
    const warnings = [];
    const env = codexGateEnv({ CODEX_CONFIG }, { gate: true, platform: "linux", warn: (message) => warnings.push(message) });
    const cfg = JSON.parse(env.CODEX_CONFIG);
    assert.deepEqual(cfg.hooks.PreToolUse, [codexHookGroup()]);
    assert.equal(cfg.features.hooks, true);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /CODEX_CONFIG must be a JSON object/);
  }
});

test("CODEX_CONFIG: removes only the dedicated hook command for this runner", () => {
  const group = codexHookGroup();
  const similar = codexHookGroup(join(root, "codex-hook.mjs"));
  const prefixed = { ...group, hooks: [{ ...group.hooks[0], command: `echo ${codexHookCommand()}` }] };
  const config = { hooks: { PreToolUse: [similar, prefixed, group] } };
  const env = codexGateEnv({ CODEX_CONFIG: JSON.stringify(config) }, { gate: true, platform: "linux" });
  assert.deepEqual(JSON.parse(env.CODEX_CONFIG).hooks.PreToolUse, [similar, prefixed, group]);
  codexGateEnv(env, { gate: false, platform: "linux" });
  assert.deepEqual(JSON.parse(env.CODEX_CONFIG).hooks.PreToolUse, [similar, prefixed]);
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

test("Solid652 H2: argv-array command preserves shell -c script boundaries", () => {
  const vsDir = join(base.HOME, ".vibesquad");
  mkdirSync(vsDir, { recursive: true });
  const w = { ...base, VS_ROLE: "worker", TMPDIR: "/tmp" };
  const bashArgv = ["bash", "-c", 'mktemp -d "$HOME/.vibesquad/x.XXXXXX"'];
  const shArgv = ["sh", "-c", 'cd /tmp && mktemp -d "$HOME/.vibesquad/x.XXXXXX"'];
  const loginArgv = ["bash", "-lc", "mktemp -d ~/.vibesquad/x.XXXXXX"];
  const nestedQuoteArgv = ["bash", "-c", `mktemp -d '${join(vsDir, "x.XXXXXX")}'`];

  assert.equal(codexCommandText({ tool_input: { command: bashArgv } }), `bash -c 'mktemp -d "$HOME/.vibesquad/x.XXXXXX"'`);
  for (const cmd of [bashArgv, shArgv, loginArgv, nestedQuoteArgv]) {
    assert.match(
      codexHookDecision({ cwd: root, tool_name: "Bash", tool_input: { command: cmd } }, { env: w })?.hookSpecificOutput?.permissionDecisionReason ?? "",
      /VibeSquad internal state/,
      JSON.stringify(cmd),
    );
  }
  // Safe multiword -c scripts remain allowed, and R6 inside -c still fires
  assert.equal(codexHookDecision({ cwd: root, tool_name: "Bash", tool_input: { command: ["bash", "-c", "mktemp -d /tmp/codex-ok.XXXXXX"] } }, { env: w }), null);
  assert.equal(codexHookDecision({ cwd: root, tool_name: "Bash", tool_input: { command: ["bash", "-c", "cd /tmp && mktemp -d ok.XXXXXX"] } }, { env: w }), null);
  assert.match(
    codexHookDecision({ cwd: root, tool_name: "Bash", tool_input: { command: ["bash", "-c", "sleep 45"] } }, { env: w })?.hookSpecificOutput?.permissionDecisionReason ?? "",
    /R6/,
  );
});

test("M1: node missing -> the injected hook command exits 127 with no stdout (codex runs past a failed hook: live 12-12)", { skip: POSIX_ONLY }, () => {
  const env = { ...gatedEnv("worker"), VS_SHELL_GATE_NODE: join(root, "no-such-node") };
  const r = runHookRaw("sleep 45", env);
  assert.equal(r.status, 127);
  assert.equal(r.stdout, "");
});

/** The cached ACP bridge and its bundled binary. */
function codexInstall() {
  const npx = join(userInfo().homedir, ".npm", "_npx");
  const plat = `codex-${process.platform}-${process.arch}`;
  for (const d of existsSync(npx) ? readdirSync(npx) : []) {
    const nm = join(npx, d, "node_modules");
    if (!existsSync(join(nm, "@agentclientprotocol", "codex-acp"))) continue;
    const vendor = join(nm, "@openai", plat, "vendor");
    for (const t of existsSync(vendor) ? readdirSync(vendor) : []) {
      const bin = join(vendor, t, "bin", "codex");
      if (existsSync(bin)) return { bin, bridge: join(nm, "@agentclientprotocol", "codex-acp", "dist", "index.js") };
    }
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

const install = posix ? codexInstall() : null;
const BIN = posix ? process.env.VS_TEST_CODEX_BIN || install?.bin : null;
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
  assert.equal(ours.currentHash, codexHookHash({ ...codexHookGroup(), matcher: "*" }), "codex's hash shape changed: update codexHookHash");
  assert.equal(ours.trustStatus, "trusted");
  assert.equal(by("sessionFlags").find((h) => h.command === "/bin/true")?.trustStatus, "untrusted", "the owner's untrusted hook is not trusted by ours");
  assert.equal(by("project").length, 1, JSON.stringify(hooks));
  assert.equal(by("project")[0].trustStatus, "untrusted");
  const lead = JSON.parse(gatedEnv("lead").CODEX_CONFIG);
  const entries = await hooksList(BIN, project, [`hooks=${toml(lead.hooks)}`]);
  assert.equal(entries.find(h => h.command === codexHookCommand())?.trustStatus, "trusted");
});

function fakeSpawn(onRequest) {
  const impl = (file, args, opts) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    if (onRequest) child.stdin.on("data", (data) => {
      const request = JSON.parse(String(data));
      const response = onRequest(request, opts);
      if (response) child.stdout.write(JSON.stringify({ id: request.id, ...response }) + "\n");
    });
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
  assert.equal(w.features.hooks, true);
  assert.equal(w.features.unified_exec_tty, false);
  const lead = launch("codex", "lead", { withDrain: true });
  assert.ok(hooked(lead));
  assert.equal(lead.features?.unified_exec_tty, false);
  assert.ok(hooked(launch("codex", "lead")));
  assert.equal(launch("opencode", "worker"), null);
  assert.equal(launch("antigravity-cli", "worker"), null);
});

test("adapter startup canary queries the installed hook and refuses to open a session on trust drift", { skip: POSIX_ONLY }, async () => {
  for (const status of ["trusted", "untrusted", "missing", "unsupported"]) {
    const methods = [];
    const events = [];
    const spawnImpl = fakeSpawn(({ method, params }, { env }) => {
      methods.push(method);
      if (method === "initialize") return { result: {} };
      if (method === "session/new") return { result: { sessionId: "fake" } };
      if (method === "session/set_mode") {
        assert.deepEqual(params, { sessionId: "fake", modeId: "workspace-write" });
        return { result: { currentModeId: "workspace-write" } };
      }
      assert.equal(method, "_codex/hooks/list");
      assert.deepEqual(params, { cwd: root });
      if (status === "unsupported") return { error: { code: -32601, message: "Method not found" } };
      const { stateKey } = JSON.parse(env[CODEX_GATE_MARK_ENV]);
      const hook = { key: stateKey, command: codexHookCommand(), trustStatus: status };
      return { result: { hooks: status === "missing" ? [{ ...hook, key: codexHookKey(9), trustStatus: "trusted" }] : [hook] } };
    });
    const a = createAcpAdapter({ spawnImpl, provider: "codex", mcp: false, resolved: { file: "/bin/fake", args: [] } });
    const h = a.start({ cwd: root, meta: { role: "worker" }, env: { ...base }, emit: (kind, event) => events.push([kind, event]), onExit: () => {} });
    if (status === "trusted" || status === "unsupported") {
      await h.ready;
      assert.deepEqual(methods, ["initialize", "_codex/hooks/list", "session/new", "session/set_mode"]);
      const warnings = events.filter(([kind]) => kind === "warning");
      if (status === "unsupported") assert.match(warnings[0][1].message, /gate trust could not be verified/);
      else assert.deepEqual(warnings, []);
      h.kill();
    } else {
      const drift = new RegExp(`PreToolUse gate unavailable.*is ${status}.*drift`);
      await assert.rejects(h.ready, drift);
      assert.match(events.find(([kind]) => kind === "error")[1].message, drift);
      assert.deepEqual(methods, ["initialize", "_codex/hooks/list"]);
    }
  }
});

test("idea-2049: worker native write/edit hooks refuse ~/.vibesquad internal state and allow ordinary/managed paths", () => {
  const vsDir = join(base.HOME, ".vibesquad");
  mkdirSync(vsDir, { recursive: true });
  const vsState = join(vsDir, "server.json");
  const scratchNote = join(vsDir, "scratch", "P", "u", "note.md");
  const workerEnv = { ...base, VS_ROLE: "worker" };
  const leadEnv = { ...base, VS_ROLE: "lead" };
  const edit = (tool_name, tool_input, env = workerEnv) =>
    codexHookDecision({ cwd: root, tool_name, tool_input }, { env });

  assert.match(edit("Write", { file_path: vsState })?.hookSpecificOutput?.permissionDecisionReason ?? "", /VibeSquad internal state/);
  assert.match(edit("edit_file", { path: "~/.vibesquad/runner/runner.json" })?.hookSpecificOutput?.permissionDecisionReason ?? "", /VibeSquad internal state/);
  assert.match(edit("apply_patch", { patch: "*** Begin Patch\n*** Update File: ~/.vibesquad/server.json\n@@\n*** End Patch" })?.hookSpecificOutput?.permissionDecisionReason ?? "", /VibeSquad internal state/);

  assert.equal(edit("Write", { file_path: "/tmp/codex-ordinary.txt" }), null);
  assert.equal(edit("Write", { file_path: scratchNote }), null);
  assert.equal(edit("Write", { file_path: vsState }, leadEnv), null);

  // Solid602 H1: codex shell hook shares state-only mktemp -d check via acpGateRefusal
  const shell = (command, env = workerEnv) =>
    codexHookDecision({ cwd: root, tool_name: "Bash", tool_input: { command } }, { env: { ...env, TMPDIR: "/tmp" } });
  assert.match(shell("mktemp -d ~/.vibesquad/codex-state.XXXXXX")?.hookSpecificOutput?.permissionDecisionReason ?? "", /VibeSquad internal state/);
  assert.equal(shell("mktemp -d /tmp/codex-ok.XXXXXX"), null);
  assert.equal(shell("mktemp -d ~/.vibesquad/codex-lead.XXXXXX", leadEnv), null);
});

test("isolated trust probe rejects and cleans up when spawn emits error without close", { timeout: 2_000 }, async () => {
  const spawnError = new Error("spawn codex ENOENT");
  spawnError.code = "ENOENT";
  const spawnImpl = fakeSpawn();
  let probeHome;
  const spawnCli = (args, cwd, env) => {
    probeHome = cwd;
    const child = spawnImpl("codex", args, { cwd, env });
    queueMicrotask(() => child.emit("error", spawnError));
    return child;
  };
  await assert.rejects(probeCodexHookTrust(gatedEnv("worker"), spawnCli, new AbortController().signal), (error) => error === spawnError);
  assert.equal(existsSync(probeHome), false);
});

test("live ACP bridge: trust canary passes and thread/start pins hooks in a trusted project with hooks=false", {
  skip: POSIX_ONLY || (!install && "ACP bridge is unavailable"),
  timeout: 15_000,
}, async () => {
  const project = join(root, "hooks-disabled");
  mkdirSync(join(project, ".codex"), { recursive: true });
  writeFileSync(join(project, ".codex", "config.toml"), "[features]\nhooks = false\n");
  const home = mkdtempSync(join(root, "bridge-home-"));
  const logs = join(home, "logs");
  const events = [];
  const a = createAcpAdapter({
    provider: "codex", mcp: false, args: [], resolved: { file: process.execPath, args: [install.bridge] },
  });
  const { promise: exited, resolve: onExit } = Promise.withResolvers();
  const h = a.start({
    cwd: project, meta: { role: "worker" },
    env: {
      PATH: process.env.PATH, HOME: home, CODEX_HOME: home, APP_SERVER_LOGS: logs,
      CODEX_CONFIG: JSON.stringify({
        projects: { [project]: { trust_level: "trusted" } },
        model_provider: "offline_test",
        model_providers: { offline_test: { name: "Offline test", base_url: "http://127.0.0.1:1", requires_openai_auth: false } },
      }),
    },
    emit: (kind, event) => events.push([kind, event]), onExit,
  });
  try {
    await h.ready;
    assert.deepEqual(events.filter(([kind]) => kind === "warning" || kind === "error"), []);
    const log = readFileSync(join(logs, "app-server.log"), "utf8");
    assert.match(log, /"method":"thread\/start".*"features":\{[^}]*"hooks":true/);
    assert.equal(existsSync(join(home, "config.toml")), false);
  } finally {
    h.kill();
    await exited;
  }
});
