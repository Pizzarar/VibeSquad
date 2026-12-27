// R19 gate (idea-2040 C, refusing since model-agnostic-ops B4) for dirs created outside the managed roots (runner/dir-guard.mjs).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirsCreatedBy, isManagedDir, isVibesquadInternalPath, writeGuardRefusal } from "../runner/dir-guard.mjs";
import { argvRuleRefusal, hookRuleRefusal, shellCommandRefusal } from "../runner/rule-gates.mjs";
import { agyHookDecision } from "../runner/agy-hook.mjs";

const root = mkdtempSync(join(tmpdir(), "vs-dirguard-"));
after(() => rmSync(root, { recursive: true, force: true }));
// The fixture's own temp dir is <root>/tmp, so <root>/home and <root>/loose count as ordinary disk.
const home = join(root, "home");
const tmp = join(root, "tmp");
const repo = join(home, "repo");
mkdirSync(join(repo, ".git"), { recursive: true });
mkdirSync(join(repo, "src"), { recursive: true });
mkdirSync(tmp);
const env = { HOME: home, TMPDIR: tmp, VIBESQUAD_WORKTREES_DIR: join(root, "base", "worktrees") };
// win32: temp paths are C:\Users\..., and these commands are bash text. Unquoted, bash eats the backslashes, so spell them as a Git Bash
// user does (C:/Users/...), same trap as test/git-guard.test.mjs:34. fw() forward-slashes a path for use inside a command string.
const fw = (p) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);
const made = (command, cwd = repo) => dirsCreatedBy(command, { cwd, env });
const call = (command, agent, cwd = repo, tool_name = "Bash") => hookRuleRefusal({ tool_name, cwd, tool_input: { command } }, { env: { ...env, VS_AGENT_ID: agent } });

test("mkdir / git clone / cp -r targets are found, following cd", () => {
  assert.deepEqual(made("mkdir -p -m 755 a b/c"), [join(repo, "a"), join(repo, "b/c")]);
  assert.deepEqual(made(`cd ${fw(home)} && git clone --depth 1 https://x.test/o/proj.git`), [join(home, "proj")]);
  assert.deepEqual(made(`git -C ${fw(home)} clone -b main url dest`), [join(home, "dest")]);
  assert.deepEqual(made(`cp -r src ${fw(home)}/copy`), [join(home, "copy")]);
  assert.deepEqual(made(`cp -a src ${fw(home)}`), [join(home, "src")], "into an existing dir creates <dir>/<src>");
  assert.deepEqual(made(`bash -c 'mkdir ${fw(home)}/in-sh'`), [join(home, "in-sh")]);
  assert.deepEqual(made(`mkdir -p src; cp src/f ${fw(home)}/f; mkdir "$(x)"; echo mkdir ${fw(home)}/no; cat <<E\nmkdir ${fw(home)}/no\nE`), []);
});

test("allowed: managed roots, tmpdir vs-*, inside a checkout; loose and tmp dirs are not", () => {
  for (const p of [join(root, "base", "worktrees", "P", "u"), join(root, "base", "scratch", "P", "u"), join(root, "base", "cache", "P"), join(tmp, "vs-x-AbC123", "d"), join(repo, "new", "deep")]) {
    assert.equal(isManagedDir(p, { env }), true, p);
  }
  for (const p of [join(tmp, "scratch"), join(home, "clone2"), join(root, "loose")]) assert.equal(isManagedDir(p, { env }), false, p);
});

test("R19 test temp: ~/.cache/vs-test-tmp is allowed, and so is a $TMPDIR that resolves under it", () => {
  const testTmp = join(home, ".cache", "vs-test-tmp");
  for (const p of [testTmp, join(testTmp, "unit", "d")]) assert.equal(isManagedDir(p, { env }), true, p);
  assert.equal(isManagedDir(join(home, ".cache", "sb-foo"), { env }), false, "only vs-test-tmp inside ~/.cache (idea-2040 C M1)");
  assert.equal(isManagedDir(join(home, ".sb-foo"), { env }), false);
  const mine = join(testTmp, "u1");
  mkdirSync(mine, { recursive: true });
  const warn = (command, TMPDIR, agent) => hookRuleRefusal({ tool_name: "Bash", cwd: repo, tool_input: { command } }, { env: { ...env, TMPDIR, VS_AGENT_ID: agent } });
  assert.equal(warn('mkdir "$TMPDIR/abc"', mine, "rn-tt1"), null);
  const link = join(root, "tmplink");
  symlinkSync(mine, link, "junction");
  assert.equal(warn('mkdir "$TMPDIR/abc"', link, "rn-tt2"), null, "a symlinked TMPDIR resolving under the test temp root");
  assert.match(warn('mkdir "$TMPDIR/abc"', tmp, "rn-tt3"), /vs dir-guard: refused/, "any other TMPDIR still refuses");
});

test("a symlink inside a managed root is judged by where it points", () => {
  for (const [i, base] of [join(home, ".cache", "vs-test-tmp"), join(root, "base", "worktrees"), join(root, "base", "scratch"), join(root, "base", "cache"), join(repo, "src")].entries()) {
    mkdirSync(base, { recursive: true });
    const link = join(base, "lnk");
    symlinkSync(process.platform === "win32" ? tmp : "/tmp", link, "junction");
    assert.equal(isManagedDir(join(link, "escaped", "deep"), { env }), false, base);
    assert.match(call(`mkdir ${fw(link)}/escaped`, `rn-lnk${i}`), /vs dir-guard: refused/, base);
    rmSync(link);
  }
  const into = join(root, "into-scratch");
  symlinkSync(join(root, "base", "scratch"), into, "junction");
  assert.equal(isManagedDir(join(into, "x"), { env }), true, "a link that points into a managed root is fine");
});

test("refuses only unmanaged dirs (no warn-once marker any more)", () => {
  assert.equal(call("mkdir -p newdir", "rn-a"), null);
  for (let i = 0; i < 2; i++) assert.match(call(`mkdir ${fw(tmp)}/loose`, "rn-a"), /refused.*vs scratch create/s, "every time, not once");
  assert.match(call(`git clone url ${fw(home)}/c`, "rn-b"), /vs dir-guard: refused/);
  assert.equal(call(`mkdir ${fw(tmp)}/z`, "rn-a", repo, "Read"), null);
});

test("hook: a worker is refused (exit 2); without --git-guard nothing is said", () => {
  const hook = fileURLToPath(new URL("../runner/drain-hook.mjs", import.meta.url));
  const input = JSON.stringify({ tool_name: "Bash", cwd: repo, tool_input: { command: `mkdir ${fw(tmp)}/hooked` } });
  const run = (...flags) => spawnSync(process.execPath, [hook, "-", ...flags], { input, env: { ...env, PATH: process.env.PATH, VS_AGENT_ID: "rn-hook" }, encoding: "utf8" });
  const quiet = run();
  assert.equal(quiet.status, 0);
  assert.equal(quiet.stdout, "");
  for (let i = 0; i < 2; i++) {
    const r = run("--git-guard");
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /hooked.*outside the managed roots/s);
  }
});

test("idea-2949 M4: `..` after a symlink is resolved through the link, not collapsed first; XDG roots must sit under $HOME", { skip: process.platform === "win32" }, () => {
  const wt = join(root, "base", "worktrees", "P");
  mkdirSync(wt, { recursive: true });
  const link = join(wt, "lnk-up");
  symlinkSync(join(root, "loose-target", "sub"), link);
  mkdirSync(join(root, "loose-target", "sub"), { recursive: true });
  // lexically `<wt>/lnk-up/../x` is `<wt>/x` (managed); through the link it is `<root>/loose-target/x` (loose).
  assert.equal(isManagedDir(`${wt}/lnk-up/../x`, { env }), false);
  assert.equal(isManagedDir(`${wt}/plain/../x`, { env }), true);
  assert.deepEqual(made(`cd ${fw(wt)}/lnk-up/.. && mkdir x`).length, 1);
  assert.equal(isManagedDir(made(`cd ${fw(wt)}/lnk-up/.. && mkdir x`)[0], { env }), false);
});

test("idea-2185: TMPDIR symlinked to / never re-admits / after realpath", { skip: process.platform === "win32" }, () => {
  const rootLink = join(root, "tmp-to-root");
  symlinkSync("/", rootLink);
  assert.equal(isManagedDir("/vs-escape", { env: { ...env, TMPDIR: rootLink } }), false);
});

test("idea-2049: mktemp -d in /tmp or outside managed roots is refused; bare mktemp and managed/test-tmp allowed", () => {
  const testTmp = join(home, ".cache", "vs-test-tmp", "u2049");
  const scratchUnit = join(root, "base", "scratch", "P", "u2049");
  const worktreeUnit = join(root, "base", "worktrees", "P", "u2049");
  const mkEnv = (extra = {}) => ({ ...env, VS_TEST_TMPDIR: testTmp, VS_AGENT_ID: "rn-mkt", ...extra });
  const check = (command, extra = {}, cwd = repo) => hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command } }, { env: mkEnv(extra) });
  const badTmp = process.platform === "win32" ? tmp : "/tmp";

  // Refused forms: mktemp -d / --directory creating dirs outside managed roots
  for (const cmd of [
    "mktemp -d",
    "mktemp --directory",
    "mktemp -d /tmp/foo.XXXXXX",
    "mktemp --directory /tmp/foo.XXXXXX",
    "mktemp -d -p /tmp",
    "mktemp -p /tmp -d",
    "mktemp -d -p /tmp foo.XXXXXX",
    "mktemp -d -p/tmp foo.XXXXXX",
    "mktemp -dp /tmp foo.XXXXXX",
    "mktemp -d --tmpdir=/tmp",
    "mktemp -d --tmpdir=/tmp foo.XXXXXX",
    "mktemp -d --tmpdir foo.XXXXXX",
    "mktemp -d --suffix=.log /tmp/foo.XXXXXX",
    "mktemp -d -t foo.XXXXXX",
    "mktemp -dt foo.XXXXXX",
    "d=$(mktemp -d)",
    "d=$(mktemp -d -p /tmp)",
    "bash -c 'mktemp -d /tmp/nested.XXXXXX'",
    `mktemp -d ${fw(home)}/loose.XXXXXX`,
    `mktemp -d -p ${fw(tmp)} foo.XXXXXX`,
  ]) {
    assert.match(check(cmd, { TMPDIR: badTmp }) ?? "", /vs dir-guard: refused/, cmd);
  }
  // TMPDIR=/tmp prefix overrides a managed outer TMPDIR (direct and nested subshells)
  if (process.platform !== "win32") {
    assert.match(check("TMPDIR=/tmp mktemp -d", { TMPDIR: testTmp }) ?? "", /vs dir-guard: refused/);
    assert.match(check("env TMPDIR=/tmp mktemp -d", { TMPDIR: testTmp }) ?? "", /vs dir-guard: refused/);
    assert.match(check("TMPDIR=/tmp bash -c 'mktemp -d'", { TMPDIR: testTmp }) ?? "", /vs dir-guard: refused/);
    assert.match(check("env TMPDIR=/tmp sh -c 'mktemp -d'", { TMPDIR: testTmp }) ?? "", /vs dir-guard: refused/);
    assert.match(check("TMPDIR=$(mktemp -d) echo ok", { TMPDIR: badTmp }) ?? "", /vs dir-guard: refused/);
  }
  // Unmanaged VS_TEST_TMPDIR still refuses (R19: only under ~/.cache/vs-test-tmp)
  assert.match(check('mktemp -d "$VS_TEST_TMPDIR/foo.XXXXXX"', { VS_TEST_TMPDIR: tmp }) ?? "", /vs dir-guard: refused/);
  // Relative mktemp -d outside a git checkout refuses
  assert.match(check("mktemp -d rel.XXXXXX", {}, home) ?? "", /vs dir-guard: refused/);
  // Bare mktemp -d with TMPDIR unset falls back to /tmp on POSIX
  if (process.platform !== "win32") {
    assert.match(check("mktemp -d", { TMPDIR: "" }) ?? "", /vs dir-guard: refused/);
  }
  // shellCommandRefusal and argvRuleRefusal enforce mktemp -d parity
  assert.match(shellCommandRefusal("mktemp -d /tmp/sh-gate.XXXXXX", { worker: true, cwd: repo, env: mkEnv({ TMPDIR: badTmp }) }) ?? "", /vs dir-guard: refused/);
  assert.equal(shellCommandRefusal("mktemp /tmp/sh-gate-file.XXXXXX", { worker: true, cwd: repo, env: mkEnv({ TMPDIR: badTmp }) }), null);
  assert.match(argvRuleRefusal("mktemp", ["-d", "/tmp/argv.XXXXXX"], { cwd: repo, env: mkEnv({ TMPDIR: badTmp, VS_ROLE: "worker" }) }) ?? "", /vs dir-guard: refused/);
  assert.equal(argvRuleRefusal("mktemp", ["/tmp/argv-file.XXXXXX"], { cwd: repo, env: mkEnv({ TMPDIR: badTmp, VS_ROLE: "worker" }) }), null);
  assert.equal(argvRuleRefusal("mktemp", ["-d", "/tmp/argv-lead.XXXXXX"], { cwd: repo, env: mkEnv({ TMPDIR: badTmp, VS_ROLE: "lead" }) }), null);

  // R0: non-`-d` mktemp single temp files are NOT hard-refused even in /tmp
  for (const cmd of [
    "mktemp",
    "mktemp /tmp/file.XXXXXX",
    "mktemp -p /tmp file.XXXXXX",
    "mktemp -t file.XXXXXX",
    "mktemp -pd",
    "d=$(mktemp)",
    "bash -c 'mktemp /tmp/file.XXXXXX'",
  ]) {
    assert.equal(check(cmd, { TMPDIR: badTmp }), null, cmd);
  }

  // Allowed forms: $VS_TEST_TMPDIR, $HOME/.cache/vs-test-tmp, managed scratch/worktree, dry-run, quoted text, TMPDIR under test-tmp, in repo
  for (const cmd of [
    'mktemp -d "$VS_TEST_TMPDIR/foo.XXXXXX"',
    'mktemp "$VS_TEST_TMPDIR/file.XXXXXX"',
    'mktemp -d -p "$VS_TEST_TMPDIR" foo.XXXXXX',
    'mktemp -d "$HOME/.cache/vs-test-tmp/foo.XXXXXX"',
    `mktemp -d ${fw(scratchUnit)}/sub.XXXXXX`,
    `mktemp -d ${fw(worktreeUnit)}/sub.XXXXXX`,
    "mktemp -d -u /tmp/dry.XXXXXX",
    "mktemp -du",
    "mktemp -d --dry-run /tmp/dry.XXXXXX",
    "mktemp -d --help",
    "mktemp -d rel.XXXXXX",
    "mktemp -d",
    'd=$(mktemp -d "$VS_TEST_TMPDIR/sub.XXXXXX")',
    "echo 'mktemp -d /tmp/no'",
    "cat <<EOF\nmktemp -d /tmp/no\nEOF",
  ]) {
    assert.equal(check(cmd, { TMPDIR: testTmp }), null, cmd);
  }
  // M1: managed inline TMPDIR= / env TMPDIR= overrides an unmanaged outer TMPDIR (direct, nested shells, and w.subs)
  for (const cmd of [
    `TMPDIR="${fw(testTmp)}" mktemp -d`,
    `TMPDIR="${fw(testTmp)}" bash -c 'mktemp -d'`,
    `TMPDIR="${fw(testTmp)}" sh -c 'mktemp -d'`,
    `env TMPDIR="${fw(testTmp)}" bash -c 'mktemp -d'`,
    `env TMPDIR="${fw(testTmp)}" sh -c 'd=$(mktemp -d)'`,
    `TMPDIR="${fw(testTmp)}" d=$(mktemp -d)`,
  ]) {
    assert.equal(check(cmd, { TMPDIR: badTmp }), null, cmd);
  }
  // Dynamic TMPDIR= / dynamic template is ignored (matches dir-guard contract)
  assert.equal(check('TMPDIR="$(other)" mktemp -d', { TMPDIR: badTmp }), null);
  assert.equal(check('mktemp -d "$(other)/x"', { TMPDIR: badTmp }), null);
});

test("idea-2049: Write/Edit refuses ~/.vibesquad internal state; ordinary /tmp and loose paths are NOT hard-refused (R0)", () => {
  const testTmp = join(home, ".cache", "vs-test-tmp", "w2049");
  const scratchUnit = join(root, "base", "scratch", "P", "w2049");
  const worktreeUnit = join(root, "base", "worktrees", "P", "w2049");
  const wEnv = { ...env, VS_TEST_TMPDIR: testTmp, VS_AGENT_ID: "rn-wrt" };
  const hookWrite = (tool_name, tool_input, cwd = repo) => hookRuleRefusal({ tool_name, cwd, tool_input }, { env: wEnv });

  const existingLoose = join(tmp, "already-there.txt");
  writeFileSync(existingLoose, "x");
  const vsDir = join(home, ".vibesquad");
  mkdirSync(join(vsDir, "runner"), { recursive: true });
  const vsServerJson = join(vsDir, "server.json");
  writeFileSync(vsServerJson, "{}");

  // Refused: ~/.vibesquad internal state (outside worktrees/, scratch/, cache/)
  assert.match(hookWrite("Write", { file_path: vsServerJson, content: "{}" }) ?? "", /VibeSquad internal state/);
  assert.match(hookWrite("Edit", { file_path: "~/.vibesquad/server.json", old_string: "{", new_string: "{" }) ?? "", /VibeSquad internal state/);
  assert.match(hookWrite("MultiEdit", { file_path: join(vsDir, "runner", "runner.json"), edits: [] }) ?? "", /VibeSquad internal state/);
  assert.match(hookWrite("NotebookEdit", { notebook_path: join(vsDir, "state.ipynb") }) ?? "", /VibeSquad internal state/);
  assert.match(hookWrite("Edit", { file_path: join(vsDir, "runner", "runner.json"), old_string: "{", new_string: "{" }) ?? "", /VibeSquad internal state/);
  // Generic ACP kind-based write/edit tools
  assert.match(writeGuardRefusal({ kind: "edit", name: "custom_edit", rawInput: { path: vsServerJson } }, { cwd: repo, env: wEnv }) ?? "", /VibeSquad internal state/);
  assert.match(writeGuardRefusal({ kind: "write", locations: [{ path: "~/.vibesquad/server.json" }] }, { cwd: repo, env: wEnv }) ?? "", /VibeSquad internal state/);
  assert.equal(writeGuardRefusal({ kind: "read", name: "edit_file", rawInput: { path: vsServerJson } }, { cwd: repo, env: wEnv }), null);
  assert.equal(isVibesquadInternalPath(vsServerJson, { env: wEnv }), true);
  assert.equal(isVibesquadInternalPath(worktreeUnit, { env: wEnv }), false);
  assert.equal(isVibesquadInternalPath(scratchUnit, { env: wEnv }), false);
  assert.equal(isVibesquadInternalPath(join(vsDir, "worktrees", "P", "u", "a.ts"), { env: { HOME: home } }), false);
  assert.equal(isVibesquadInternalPath(join(vsDir, "scratch", "P", "u", "a.md"), { env: { HOME: home } }), false);
  assert.equal(isVibesquadInternalPath(join(vsDir, "cache", "P", "a"), { env: { HOME: home } }), false);
  assert.equal(isVibesquadInternalPath(vsServerJson, { env: { HOME: home } }), true);
  // Even if XDG_DATA_HOME were set to ~/.vibesquad, internal state stays refused
  assert.match(writeGuardRefusal({ tool_name: "Write", tool_input: { file_path: vsServerJson } }, { cwd: repo, env: { ...wEnv, XDG_DATA_HOME: vsDir } }) ?? "", /VibeSquad internal state/);

  // R0: ordinary Write/Edit paths outside ~/.vibesquad are NOT hard-refused
  for (const p of [
    process.platform === "win32" ? join(tmp, "foo.txt") : "/tmp/foo.txt",
    join(home, "loose-sibling", "foo.txt"),
    existingLoose,
    "../../loose.txt",
    join(repo, "src", "ok.ts"),
    "src/rel.ts",
    join(worktreeUnit, "src", "ok.ts"),
    join(scratchUnit, "notes.md"),
    join(home, ".cache", "vs-test-tmp", "ok.json"),
    join(testTmp, "fixture.json"),
  ]) {
    assert.equal(hookWrite("Write", { file_path: p, content: "ok" }), null, p);
  }
  assert.equal(hookWrite("Read", { file_path: join(tmp, "foo.txt") }), null);
  assert.equal(hookWrite("Read", { file_path: vsServerJson }), null);
  // agy worker edit + command parity
  const agyWorkerEnv = { ...wEnv, VS_ROLE: "worker" };
  assert.equal(agyHookDecision({ cwd: repo, toolCall: { name: "write_file", args: { Path: join(tmp, "agy-ok.txt") } } }, { env: agyWorkerEnv }), null);
  assert.equal(agyHookDecision({ cwd: repo, toolCall: { name: "write_file", args: { Path: vsServerJson } } }, { env: agyWorkerEnv })?.decision, "deny");
  assert.equal(agyHookDecision({ cwd: repo, toolCall: { name: "write_file", args: { Path: join(scratchUnit, "agy-ok.md") } } }, { env: agyWorkerEnv }), null);
  assert.equal(agyHookDecision({ cwd: repo, toolCall: { name: "run_command", args: { CommandLine: "mktemp -d /tmp/agy-dir.XXXXXX" } } }, { env: agyWorkerEnv })?.decision, "deny");
  assert.equal(agyHookDecision({ cwd: repo, toolCall: { name: "run_command", args: { CommandLine: "mktemp /tmp/agy-file.XXXXXX" } } }, { env: agyWorkerEnv }), null);
  // End-to-end Claude hook subprocess for Write
  const hook = fileURLToPath(new URL("../runner/drain-hook.mjs", import.meta.url));
  const rState = spawnSync(process.execPath, [hook, "-", "--git-guard"], {
    input: JSON.stringify({ tool_name: "Write", cwd: repo, tool_input: { file_path: vsServerJson, content: "{}" } }),
    env: { ...wEnv, PATH: process.env.PATH },
    encoding: "utf8",
  });
  assert.equal(rState.status, 2, rState.stderr);
  assert.match(rState.stderr, /VibeSquad internal state/);
  const rTmp = spawnSync(process.execPath, [hook, "-", "--git-guard"], {
    input: JSON.stringify({ tool_name: "Write", cwd: repo, tool_input: { file_path: join(tmp, "hook-write.txt"), content: "x" } }),
    env: { ...wEnv, PATH: process.env.PATH },
    encoding: "utf8",
  });
  assert.equal(rTmp.status, 0, rTmp.stderr);
});
