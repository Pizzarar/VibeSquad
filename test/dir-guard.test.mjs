// idea-2040 C: the warn-once, never-block guard for dirs created outside the managed roots (runner/dir-guard.mjs).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, existsSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirGuardWarning, dirsCreatedBy, isManagedDir } from "../runner/dir-guard.mjs";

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
const made = (command, cwd = repo) => dirsCreatedBy(command, { cwd, env });
const call = (command, agent, cwd = repo) => dirGuardWarning({ tool_name: "Bash", cwd, tool_input: { command } }, { env: { ...env, VS_AGENT_ID: agent } });

test("mkdir / git clone / cp -r targets are found, following cd", () => {
  assert.deepEqual(made("mkdir -p -m 755 a b/c"), [join(repo, "a"), join(repo, "b/c")]);
  assert.deepEqual(made(`cd ${home} && git clone --depth 1 https://x.test/o/proj.git`), [join(home, "proj")]);
  assert.deepEqual(made(`git -C ${home} clone -b main url dest`), [join(home, "dest")]);
  assert.deepEqual(made(`cp -r src ${home}/copy`), [join(home, "copy")]);
  assert.deepEqual(made(`cp -a src ${home}`), [join(home, "src")], "into an existing dir creates <dir>/<src>");
  assert.deepEqual(made(`bash -c 'mkdir ${home}/in-sh'`), [join(home, "in-sh")]);
  assert.deepEqual(made(`mkdir -p src; cp src/f ${home}/f; mkdir "$(x)"; echo mkdir ${home}/no; cat <<E\nmkdir ${home}/no\nE`), []);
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
  assert.equal(isManagedDir(join(home, ".cache", "sb-foo"), { env }), false);
  const mine = join(testTmp, "u1");
  mkdirSync(mine, { recursive: true });
  const warn = (command, TMPDIR, agent) => dirGuardWarning({ tool_name: "Bash", cwd: repo, tool_input: { command } }, { env: { ...env, TMPDIR, VS_AGENT_ID: agent } });
  assert.equal(warn('mkdir "$TMPDIR/abc"', mine, "rn-tt1"), null);
  const link = join(root, "tmplink");
  symlinkSync(mine, link, "junction");
  assert.equal(warn('mkdir "$TMPDIR/abc"', link, "rn-tt2"), null, "a symlinked TMPDIR resolving under the test temp root");
  assert.match(warn('mkdir "$TMPDIR/abc"', tmp, "rn-tt3"), /vs dir-guard/, "any other TMPDIR still warns");
});

test("a symlink inside a managed root is judged by where it points", () => {
  for (const [i, base] of [join(home, ".cache", "vs-test-tmp"), join(root, "base", "worktrees"), join(root, "base", "scratch"), join(root, "base", "cache"), join(repo, "src")].entries()) {
    mkdirSync(base, { recursive: true });
    const link = join(base, "lnk");
    symlinkSync(process.platform === "win32" ? tmp : "/tmp", link, "junction");
    assert.equal(isManagedDir(join(link, "escaped", "deep"), { env }), false, base);
    assert.match(call(`mkdir ${link}/escaped`, `rn-lnk${i}`), /vs dir-guard/, base);
    rmSync(link);
  }
  const into = join(root, "into-scratch");
  symlinkSync(join(root, "base", "scratch"), into, "junction");
  assert.equal(isManagedDir(join(into, "x"), { env }), true, "a link that points into a managed root is fine");
});

test("warns once per agent, and only about unmanaged dirs", () => {
  assert.equal(call("mkdir -p newdir", "rn-a"), null);
  assert.match(call(`mkdir ${tmp}/loose`, "rn-a"), /warning only.*vs scratch create/s);
  assert.equal(call(`mkdir ${tmp}/loose2`, "rn-a"), null, "second time silent");
  assert.match(call(`git clone url ${home}/c`, "rn-b"), /vs dir-guard/);
  assert.equal(dirGuardWarning({ tool_name: "Read", tool_input: { command: `mkdir ${tmp}/z` } }, { env }), null);
});

test("markers: older than 7 days are pruned when a new one is written", () => {
  const dir = join(root, "base", "dir-guard");
  mkdirSync(dir, { recursive: true });
  const age = (name, days) => {
    const file = join(dir, name);
    writeFileSync(file, "");
    const at = new Date(Date.now() - days * 86_400_000);
    utimesSync(file, at, at);
    return file;
  };
  const old = age("rn-old", 8);
  const recent = age("rn-recent", 6);
  assert.match(call(`mkdir ${tmp}/p`, "rn-prune"), /vs dir-guard/);
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(recent), true);
  assert.equal(existsSync(join(dir, "rn-prune")), true);
});

test("markers: when one cannot be written, say nothing rather than warn on every call", () => {
  // The marker dir's parent is a file, so mkdir fails with an error other than EEXIST on the marker.
  const blocked = join(root, "blocked");
  writeFileSync(blocked, "");
  const bad = { ...env, VIBESQUAD_WORKTREES_DIR: join(blocked, "worktrees"), VS_AGENT_ID: "rn-blocked" };
  for (let i = 0; i < 2; i++) {
    assert.equal(dirGuardWarning({ tool_name: "Bash", cwd: repo, tool_input: { command: `mkdir ${tmp}/q` } }, { env: bad }), null);
  }
});

test("hook: a worker gets context and exit 0 (never blocked); without --git-guard nothing is said", () => {
  const hook = fileURLToPath(new URL("../runner/drain-hook.mjs", import.meta.url));
  const input = JSON.stringify({ tool_name: "Bash", cwd: repo, tool_input: { command: `mkdir ${tmp}/hooked` } });
  const run = (...flags) => spawnSync(process.execPath, [hook, "-", ...flags], { input, env: { ...env, PATH: process.env.PATH, VS_AGENT_ID: "rn-hook" }, encoding: "utf8" });
  const quiet = run();
  assert.equal(quiet.status, 0);
  assert.equal(quiet.stdout, "");
  const first = run("--git-guard");
  assert.equal(first.status, 0, first.stderr);
  const out = JSON.parse(first.stdout).hookSpecificOutput;
  assert.equal(out.hookEventName, "PreToolUse");
  assert.match(out.additionalContext, /hooked/);
  assert.equal(out.permissionDecision, undefined);
  assert.equal(run("--git-guard").stdout, "");
});
