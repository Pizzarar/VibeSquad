// Model-agnostic rule gates (docs/lanes/model-agnostic-ops/SPEC.md, block B4): R19 scratch dirs, R6 sleep-waits, R10 release scripts.
// Each rule is refused for BOTH agent kinds:
//   claude agent   = the PreToolUse hook (runner/drain-hook.mjs --git-guard), fed the tool call as JSON on stdin;
//   fake ACP agent = a worker child whose env comes from agentEnv (runner PATH gate) and which just runs the command: ACP
//                    providers have no hook, so only the PATH shims and the scripts' own checks stand between it and the rule.
import "./helpers/clean-env.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { agentEnv } from "../runner/runner.mjs";
import { releaseRefusal, sleepSeconds } from "../runner/rule-gates.mjs";

const posix = process.platform !== "win32";
const testTmp = join(process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp"), "mod-b4");
mkdirSync(testTmp, { recursive: true });
const root = realpathSync(mkdtempSync(join(testTmp, "rg-")));
after(() => rmSync(root, { recursive: true, force: true }));
const home = join(root, "home");
const tmp = join(root, "tmp");
const systemTmp = join(root, "system-tmp");
const repo = join(home, "repo");
mkdirSync(join(repo, ".git"), { recursive: true });
writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
mkdirSync(tmp);
mkdirSync(join(systemTmp, ".git"), { recursive: true });

const base = { ...process.env, HOME: home, TMPDIR: tmp, VIBESQUAD_WORKTREES_DIR: join(root, "base", "worktrees") };
for (const k of ["VS_AGENT_ID", "VS_ROLE", "VS_LANE", "VS_TEAM"]) delete base[k];
const workerEnv = agentEnv("rn-b4-acp", { team: "sq", lane: "model-agnostic-ops", role: "worker" }, base);
const leadEnv = agentEnv("rn-b4-lead", { team: "sq", lane: "model-agnostic-ops", role: "lead" }, base);
const hook = fileURLToPath(new URL("../runner/drain-hook.mjs", import.meta.url));
const releaseScript = fileURLToPath(new URL("../server/release.mjs", import.meta.url));
const signScript = fileURLToPath(new URL("../scripts/sign-windows.mjs", import.meta.url));

/** The claude agent: the hook sees the Bash call before it runs. 2 = refused, 0 = allowed. */
const claude = (command) => spawnSync(process.execPath, [hook, "-", "--git-guard"], {
  input: JSON.stringify({ tool_name: "Bash", cwd: repo, tool_input: { command } }), env: workerEnv, encoding: "utf8",
});
/** The fake ACP agent: runs the command in a shell on its own PATH (the shims), no hook anywhere. */
const acp = (command, env = workerEnv) => spawnSync("sh", ["-c", command], { cwd: repo, env, encoding: "utf8" });
const claudeRefuses = (command, re) => { const r = claude(command); assert.equal(r.status, 2, `${command}: ${r.stdout}${r.stderr}`); assert.match(r.stderr, re); };
const claudeAllows = (command) => { const r = claude(command); assert.equal(r.status, 0, `${command}: ${r.stderr}`); };
const acpRefuses = (command, re, env) => { const r = acp(command, env); assert.notEqual(r.status, 0, `${command} ran`); assert.match(r.stderr, re); };
const acpAllows = (command, env) => { const r = acp(command, env); assert.equal(r.status, 0, `${command}: ${r.stderr}`); };

test("R19 scratch: a loose dir is refused for the claude hook and the ACP PATH gate; managed dirs pass", { skip: !posix }, () => {
  const loose = join(tmp, "scratch1");
  claudeRefuses(`mkdir -p ${loose}`, /outside the managed roots/);
  acpRefuses(`mkdir -p ${loose}`, /outside the managed roots/);
  assert.equal(acp(`test -e ${loose}`).status, 1, "the refused mkdir created nothing");
  const loose2 = join(home, "loose2");
  claudeRefuses(`cd ${home} && mkdir loose2`, /outside the managed roots/);
  acpRefuses(`cd ${home} && mkdir loose2`, /outside the managed roots/);
  // allowed: a dir inside the checkout, the VS temp area, R19 test temp.
  const ok = [join(repo, "src", "deep"), join(tmp, "vs-x-AbC123"), join(home, ".cache", "vs-test-tmp", "u1")];
  for (const d of ok) { claudeAllows(`mkdir -p ${d}`); acpAllows(`mkdir -p ${d}`); }
  acpAllows("mkdir -p rel/dir");
  acpAllows("mkdir -p ."); // an existing dir creates nothing
  // tool state dirs: XDG roots (defaults and overrides) and node_modules pass; a loose dir beside them still refuses.
  for (const d of [".config/tool", ".cache/tool/x", ".local/share/tool", ".local/state/tool"]) acpAllows(`mkdir -p ${join(home, d)}`);
  acpAllows(`mkdir -p ${join(repo, "pkg", "node_modules", ".cache", "x")}`);
  const xdgEnv = { ...workerEnv, XDG_CACHE_HOME: join(home, "xdgcache") };
  acpAllows(`mkdir -p ${join(home, "xdgcache", "tool")}`, xdgEnv);
  acpRefuses(`mkdir -p ${join(home, ".localx", "y")}`, /outside the managed roots/);
  // XDG overrides that would open everything are ignored; node_modules counts only beside a package.json.
  for (const [k, v] of [["XDG_CACHE_HOME", home], ["XDG_CACHE_HOME", "/"], ["XDG_DATA_HOME", "/tmp"], ["XDG_CONFIG_HOME", "rel"]]) {
    acpRefuses(`mkdir -p ${join(home, "scratchx")}`, /outside the managed roots/, { ...workerEnv, [k]: v });
  }
  acpRefuses(`mkdir -p ${join(tmp, "node_modules", "x")}`, /outside the managed roots/);
  mkdirSync(join(home, "app"), { recursive: true });
  writeFileSync(join(home, "app", "package.json"), "{}");
  acpAllows(`mkdir -p ${join(home, "app", "node_modules", "x")}`);
  // idea-2949: ONE root decision for every handler: the Claude hook now takes the same tool-state dirs as the ACP shim.
  claudeAllows(`mkdir -p ${join(home, ".cache", "myclone")}`);
  claudeAllows(`mkdir -p ${join(home, ".config", "tool2")}`);
  claudeRefuses(`mkdir -p ${join(home, ".localx", "y")}`, /outside the managed roots/);
  claudeRefuses(`cp -r src ${join(tmp, "node_modules", "copy")}`, /outside the managed roots/); // no package.json beside it
  // lane scratch root and test temp need no prior `vs scratch create`, for either handler; /tmp-style loose dirs stay refused.
  const scratchUnit = join(root, "base", "scratch", "proj", "unit-new", "deep");
  const tt = join(home, ".cache", "vs-test-tmp", "bug-2949", "x");
  for (const d of [scratchUnit, tt]) { claudeAllows(`mkdir -p ${d}`); acpAllows(`mkdir -p ${d}`); }
  claudeRefuses(`mkdir -p ${join(systemTmp, "vs-gate-2949-loose")}`, /outside the managed roots/);
  acpRefuses(`mkdir -p ${join(systemTmp, "vs-gate-2949-loose2")}`, /outside the managed roots/);
  assert.equal(acp(`test -e ${loose2}`).status, 1);
});

test("R19 scratch: leads and Buddies are not gated (workers only)", { skip: !posix }, () => {
  const d = join(tmp, "lead-made");
  acpAllows(`mkdir ${d}`, leadEnv);
});

test("R6 waiting: a long sleep or a poll loop is refused for the claude hook; the ACP PATH has no sleep gate", { skip: !posix }, () => {
  claudeRefuses("sleep 45", /R6.*limit 30s/);
  claudeRefuses("sleep 2m", /R6/);
  claudeRefuses("while ! curl -s localhost:1; do sleep 5; done", /poll loop/);
  claudeRefuses("until [ -f done ]; do sleep 10; done", /poll loop/);
  claudeRefuses("bash -c 'sleep 600'", /R6/);
  // sleep 45 / 2m would stall the suite: only prove the worker PATH has no sleep shim.
  assert.equal(acp("command -v sleep").stdout.includes("git-shim"), false, "no sleep shim on the worker PATH");
  claudeAllows("for i in 1 2 3; do echo $i; done; sleep 5");
  claudeAllows("while read l; do echo $l; done < f; sleep 10");
  claudeRefuses("for i in $(cat list); do sleep 5; done; echo ok", /poll loop/);
  claudeRefuses("while true; do sleep 5; done", /poll loop/);
  claudeRefuses("for i in {1..100}; do sleep 5; done", /poll loop/);
  claudeRefuses("for i in 1 2; do sleep 5; done; echo ok", /poll loop/); // idea-2949 round 2: no loop arithmetic, a loop poll stays a poll
  claudeRefuses("timeout 900 bash -c 'sleep 600'", /R6/); // wrapper bound over 300s
  // idea-2949: a command that STARTS with timeout<=300 or a test run passes (command position only).
  claudeAllows("timeout 120 bash -c 'until curl -s localhost:1; do sleep 5; done'");
  claudeAllows("cd x && timeout 60 sleep 45");
  claudeAllows("FOO=1 timeout 60 sleep 45");
  claudeAllows("npm test -- --queue; sleep 20");
  // M1/M2: the exemption does not leak to the rest of the line.
  claudeRefuses("echo timeout 60; sleep 120", /R6/);
  claudeRefuses("timeout 60 true; sleep 120", /R6/);
  claudeRefuses("npm test -- --queue; sleep 120", /R6/);
  claudeRefuses("echo npm test; while true; do sleep 5; done", /poll loop/);
  claudeRefuses("npx playwright test e2e/x.spec.ts; until [ -f out ]; do sleep 10; done", /poll loop/);
  claudeRefuses("npm test; while true; do sleep 10; done", /poll loop/);
  // nested loops opened after do/then/else
  claudeRefuses("while true; do for i in 1 2; do echo; done; sleep 5; done", /poll loop/);
  claudeRefuses("while x; do while y; do echo; done; sleep 5; done", /poll loop/);
  claudeRefuses("if true; then while ! curl x; do sleep 5; done; fi", /poll loop/);
  // short pauses and quoted text pass for both.
  for (const cmd of ["sleep 0.1", "sleep 1s", "echo 'sleep 600'", "ls # sleep 99"]) { claudeAllows(cmd); acpAllows(cmd); }
  for (const cmd of ["sleep 29", "sleep 5", "for i in 1 2; do sleep 1; done"]) claudeAllows(cmd); // judged, never run (a real 29s sleep would stall the suite)
});

test("R6 waiting: sleepSeconds parses GNU durations", () => {
  assert.equal(sleepSeconds("1h"), 3600);
  assert.equal(sleepSeconds("$N"), null);
});

test("R10 releases: release and signing scripts refuse an agent outside the release-desk lane, whatever its provider", () => {
  for (const [kind, env] of [["claude", workerEnv], ["fake acp", { ...workerEnv, VS_PROFILE: "Fake ACP" }], ["buddy", agentEnv("rn-b4-buddy", { lane: "model-agnostic-ops", role: "brainstorm" }, base)]]) {
    for (const [script, args] of [[releaseScript, ["--help"]], [signScript, ["x.exe"]]]) {
      const r = spawnSync(process.execPath, [script, ...args], { env, encoding: "utf8" });
      assert.equal(r.status, 3, `${kind} ${script}: ${r.stdout}${r.stderr}`);
      assert.match(r.stderr, /R10.*Release Desk/s);
    }
  }
  const owner = spawnSync(process.execPath, [releaseScript, "--help"], { env: base, encoding: "utf8" });
  assert.equal(owner.status, 0, "the owner's shell (no VS_AGENT_ID) is not gated");
  const desk = spawnSync(process.execPath, [releaseScript, "--help"], { env: agentEnv("rn-b4-desk", { lane: "release-desk", role: "brainstorm" }, base), encoding: "utf8" });
  assert.equal(desk.status, 0, desk.stderr);
  assert.equal(releaseRefusal({ VS_AGENT_ID: "x", VS_LANE: "Release-Desk" }), null);
  assert.match(releaseRefusal({ VS_AGENT_ID: "x" }, "s.mjs"), /s\.mjs/);
});
