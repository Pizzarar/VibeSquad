// R19 gate (idea-2040 C, refusing since model-agnostic-ops B4) for dirs created outside the managed roots (runner/dir-guard.mjs).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { dirsCreatedBy, isManagedDir } from "../runner/dir-guard.mjs";
import { hookRuleRefusal } from "../runner/rule-gates.mjs";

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
