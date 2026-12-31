// R19 gate (idea-2040 C, refusing since model-agnostic-ops B4) for dirs created outside the managed roots (runner/dir-guard.mjs).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { analyzeDirsCreatedBy, dirGuardSharedTempRootsOf, dirsCreatedBy, isManagedDir, isVibesquadInternalPath, vibesquadBoundaryRoots, writeGuardRefusal } from "../runner/dir-guard.mjs";
import { POSIX_SHARED_TEMP_ROOTS, sharedTempRootsOf } from "../runner/git-guard.mjs";
import { acpGateRefusal, hookRuleRefusal, mktempStateRefusal } from "../runner/rule-gates.mjs";
import { agyHookDecision } from "../runner/agy-hook.mjs";

const root = mkdtempSync(join(tmpdir(), "vs-dirguard-"));
after(() => rmSync(root, { recursive: true, force: true }));
// The fixture's own temp dir is <root>/tmp, so <root>/home and <root>/loose count as ordinary disk.
const home = join(root, "home");
const tmp = join(root, "tmp");
const systemTmp = join(root, "system-tmp");
const repo = join(home, "repo");
mkdirSync(join(repo, ".git"), { recursive: true });
writeFileSync(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
mkdirSync(join(repo, "src"), { recursive: true });
mkdirSync(tmp);
mkdirSync(join(systemTmp, ".git"), { recursive: true });
const env = { HOME: home, TMPDIR: tmp, VIBESQUAD_WORKTREES_DIR: join(root, "base", "worktrees") };
// Inject the fixture's own shared temp root so ordinary checkout allow assertions stay independent of the host tmpdir() (e.g. /tmp).
const fixtureSharedTempRoots = [systemTmp];
const isFixtureManagedDir = (p, opts = {}) => isManagedDir(p, { env, sharedTempRoots: fixtureSharedTempRoots, ...opts });
// win32: temp paths are C:\Users\..., and these commands are bash text. Unquoted, bash eats the backslashes, so spell them as a Git Bash
// user does (C:/Users/...), same trap as test/git-guard.test.mjs:34. fw() forward-slashes a path for use inside a command string.
const fw = (p) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p);
const made = (command, cwd = repo) => dirsCreatedBy(command, { cwd, env });
const call = (command, agent, cwd = repo, tool_name = "Bash") =>
  hookRuleRefusal({ tool_name, cwd, tool_input: { command } }, { env: { ...env, VS_AGENT_ID: agent }, sharedTempRoots: fixtureSharedTempRoots });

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
    assert.equal(isFixtureManagedDir(p), true, p);
  }
  for (const p of [join(tmp, "scratch"), join(home, "clone2"), join(root, "loose")]) assert.equal(isFixtureManagedDir(p), false, p);
});

test("idea-4340: TMPDIR can be a checkout, but an empty .git does not make it one", () => {
  const checkout = join(root, "checkout-tmp");
  mkdirSync(join(checkout, ".git"), { recursive: true });
  const checkoutEnv = { ...env, TMPDIR: checkout };
  const target = join(checkout, "ordinary", "deep");
  assert.equal(isFixtureManagedDir(target, { env: checkoutEnv }), false);
  assert.equal(isFixtureManagedDir(join(checkout, "vs-unit", "deep"), { env: checkoutEnv }), true);

  const init = spawnSync("git", ["init", checkout], { encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  assert.equal(isFixtureManagedDir(target, { env: checkoutEnv }), true);

  const gitfileCheckout = join(root, "gitfile-tmp");
  const separate = spawnSync("git", ["init", "--separate-git-dir", join(root, "git-metadata"), gitfileCheckout], { encoding: "utf8" });
  assert.equal(separate.status, 0, separate.stderr);
  assert.equal(isFixtureManagedDir(join(gitfileCheckout, "ordinary"), { env: { ...env, TMPDIR: gitfileCheckout } }), true);
});

test("idea-4135 L1: injected sharedTempRoots excludes checkouts at, under, or enclosing a shared temp root without touching real /tmp", () => {
  const sharedTmp = join(root, "shared-tmp");
  mkdirSync(sharedTmp, { recursive: true });
  const initAt = spawnSync("git", ["init", "-q", sharedTmp], { encoding: "utf8" });
  assert.equal(initAt.status, 0, initAt.stderr);

  const nestedCheckout = join(sharedTmp, "nested-repo");
  mkdirSync(nestedCheckout, { recursive: true });
  const initNested = spawnSync("git", ["init", "-q", nestedCheckout], { encoding: "utf8" });
  assert.equal(initNested.status, 0, initNested.stderr);

  const enclosingCheckout = join(root, "enclosing-shared");
  const nestedSharedTmp = join(enclosingCheckout, "tmp");
  mkdirSync(nestedSharedTmp, { recursive: true });
  const initEnclosing = spawnSync("git", ["init", "-q", enclosingCheckout], { encoding: "utf8" });
  assert.equal(initEnclosing.status, 0, initEnclosing.stderr);

  const sharedRoots = [sharedTmp, nestedSharedTmp, "/"];
  // Even with TMPDIR pointing elsewhere (env.TMPDIR = tmp), the injected shared temp roots block checkout exemption.
  assert.equal(isManagedDir(join(sharedTmp, "loose", "deep"), { env, sharedTempRoots: sharedRoots }), false);
  assert.equal(isManagedDir(join(nestedCheckout, "loose"), { env, sharedTempRoots: sharedRoots }), false);
  assert.equal(isManagedDir(join(nestedSharedTmp, "loose", "deep"), { env, sharedTempRoots: sharedRoots }), false);
  // Outside the shared temp roots, normal checkouts and TMPDIR/vs-* remain allowed (and "/" in sharedTempRoots is ignored).
  assert.equal(isManagedDir(join(repo, "new", "deep"), { env, sharedTempRoots: sharedRoots }), true);
  assert.equal(isManagedDir(join(tmp, "vs-unit", "deep"), { env, sharedTempRoots: sharedRoots }), true);

  if (process.platform !== "win32") {
    const alias = join(root, "shared-tmp-alias");
    symlinkSync(sharedTmp, alias, "dir");
    assert.equal(isManagedDir(join(sharedTmp, "via-alias"), { env, sharedTempRoots: [alias] }), false);
  }
});

test("idea-4135 L2: dir-guard reuses git-guard shared temp roots and adds /dev/shm for checkout exclusions only", () => {
  const gitPosixRoots = sharedTempRootsOf({ platform: "linux" });
  assert.deepEqual(gitPosixRoots, [...POSIX_SHARED_TEMP_ROOTS]);
  assert.ok(gitPosixRoots.includes("/tmp"));
  assert.ok(gitPosixRoots.includes("/var/tmp"));
  assert.equal(gitPosixRoots.includes("/dev/shm"), false, "git-guard must not exempt /dev/shm");

  const dirPosixRoots = dirGuardSharedTempRootsOf({ platform: "linux" });
  for (const required of [...POSIX_SHARED_TEMP_ROOTS, "/dev/shm"]) {
    assert.ok(dirPosixRoots.includes(required), `missing ${required} in dirGuardSharedTempRootsOf`);
  }

  // Hermetic stand-ins for /tmp, /var/tmp, and /dev/shm with real git checkouts.
  const fakeVarTmp = join(root, "fake-var-tmp");
  const fakeDevShm = join(root, "fake-dev-shm");
  for (const dir of [fakeVarTmp, fakeDevShm]) {
    mkdirSync(dir, { recursive: true });
    const init = spawnSync("git", ["init", "-q", dir], { encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr);
  }
  const injected = [fakeVarTmp, fakeDevShm];
  assert.equal(isManagedDir(join(fakeVarTmp, "loose", "new"), { env, sharedTempRoots: injected }), false);
  assert.equal(isManagedDir(join(fakeDevShm, "loose", "new"), { env, sharedTempRoots: injected }), false);
  assert.equal(isManagedDir(join(repo, "still-ok"), { env, sharedTempRoots: injected }), true);

  if (process.platform !== "win32") {
    // Default sharedTempRoots path (no injection) denies loose dirs under /var/tmp and /dev/shm.
    assert.equal(isManagedDir("/var/tmp/vs-4135-nonexistent/loose", { env }), false);
    assert.equal(isManagedDir("/dev/shm/vs-4135-nonexistent/loose", { env }), false);
  }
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
    symlinkSync(systemTmp, link, "junction");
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
  // Default logical `cd` (-L) collapses `lnk-up/..` lexically to `<wt>`, while `cd -P` and kernel-resolved operands follow the symlink first.
  assert.equal(isManagedDir(made(`cd ${fw(wt)}/lnk-up/.. && mkdir x`)[0], { env }), true);
  assert.equal(isManagedDir(made(`cd -P ${fw(wt)}/lnk-up/.. && mkdir x`)[0], { env }), false);
  assert.equal(isManagedDir(made(`cd ${fw(wt)}/lnk-up && mkdir ../x`)[0], { env }), false);
  assert.equal(isManagedDir(made(`mkdir ${fw(wt)}/lnk-up/../x`)[0], { env }), false);
});

test("idea-2185: TMPDIR symlinked to / never re-admits / after realpath", { skip: process.platform === "win32" }, () => {
  const rootLink = join(root, "tmp-to-root");
  symlinkSync("/", rootLink);
  assert.equal(isManagedDir("/vs-escape", { env: { ...env, TMPDIR: rootLink } }), false);
});

test("idea-2049: mktemp -d refuses only ~/.vibesquad internal state (R0); ordinary /tmp and loose dirs allowed", () => {
  const testTmp = join(home, ".cache", "vs-test-tmp", "u2049");
  const scratchUnit = join(root, "base", "scratch", "P", "u2049");
  const worktreeUnit = join(root, "base", "worktrees", "P", "u2049");
  const vsDir = join(home, ".vibesquad");
  const vsHome = join(root, "vs-home");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(vsHome, { recursive: true });
  const mkEnv = (extra = {}) => ({ ...env, VS_TEST_TMPDIR: testTmp, VS_AGENT_ID: "rn-mkt", ...extra });
  const check = (command, extra = {}, cwd = repo) => hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command } }, { env: mkEnv(extra) });
  const badTmp = process.platform === "win32" ? tmp : "/tmp";

  // Refused forms: mktemp -d / --directory targeting ~/.vibesquad or $VIBESQUAD_HOME internal state
  for (const cmd of [
    "mktemp -d ~/.vibesquad/foo.XXXXXX",
    `mktemp -d ${fw(vsDir)}/foo.XXXXXX`,
    `mktemp --directory ${fw(vsDir)}/foo.XXXXXX`,
    "mktemp -d -p ~/.vibesquad",
    "mktemp -d -p ~/.vibesquad foo.XXXXXX",
    "mktemp -d -p~/.vibesquad foo.XXXXXX",
    "mktemp -d --tmpdir=~/.vibesquad",
    "mktemp -d --tmpdir=~/.vibesquad foo.XXXXXX",
    "mktemp -d --suffix=.log ~/.vibesquad/foo.XXXXXX",
    "mktemp -d -t foo.XXXXXX",
    "mktemp -dt foo.XXXXXX",
    "d=$(mktemp -d ~/.vibesquad/sub.XXXXXX)",
    `bash -c 'mktemp -d ${fw(vsDir)}/nested.XXXXXX'`,
    "TMPDIR=~/.vibesquad mktemp -d",
    "env TMPDIR=~/.vibesquad mktemp -d",
    "TMPDIR=~/.vibesquad bash -c 'mktemp -d'",
    "env TMPDIR=~/.vibesquad sh -c 'mktemp -d'",
    `TMPDIR=${fw(vsDir)} mktemp -d`,
    `TMPDIR=${fw(vsDir)} bash -c 'mktemp -d'`,
    "TMPDIR=$(mktemp -d ~/.vibesquad/x.XXXXXX) echo ok",
  ]) {
    assert.match(check(cmd, { TMPDIR: vsDir }) ?? "", /VibeSquad internal state/, cmd);
  }
  // Inline TMPDIR=~/.vibesquad overrides an allowed outer TMPDIR (direct, nested, and with redirections)
  for (const cmd of [
    "TMPDIR=~/.vibesquad mktemp -d",
    "TMPDIR=~/.vibesquad bash -c 'mktemp -d'",
    "env TMPDIR=~/.vibesquad sh -c 'mktemp -d'",
    "TMPDIR=~/.vibesquad mktemp -d >/dev/null",
    "TMPDIR=~/.vibesquad mktemp -d > /dev/null 2>&1",
    `TMPDIR=${fw(vsHome)} mktemp -d`,
    `TMPDIR=${fw(vsHome)} mktemp -d >/dev/null`,
  ]) {
    assert.match(check(cmd, { TMPDIR: testTmp, VIBESQUAD_HOME: vsHome }) ?? "", /VibeSquad internal state/, cmd);
  }
  // M2: inline TMPDIR= scopes to the command/nested shell, NOT command substitutions in arguments (evaluated with outer env).
  if (process.platform !== "win32") {
    assert.equal(check("TMPDIR=~/.vibesquad echo $(mktemp -d)", { TMPDIR: testTmp }), null);
    assert.match(check('TMPDIR="$VS_TEST_TMPDIR" echo $(mktemp -d)', { TMPDIR: vsDir }) ?? "", /VibeSquad internal state/);
    assert.equal(check('TMPDIR="$VS_TEST_TMPDIR" bash -c \'mktemp -d\'', { TMPDIR: vsDir }), null);
    assert.match(check("TMPDIR=~/.vibesquad bash -c 'mktemp -d'", { TMPDIR: testTmp }) ?? "", /VibeSquad internal state/);
  }
  // M1: relative TMPDIR resolves against the command's tracked cwd, NOT process.cwd().
  assert.deepEqual(
    dirsCreatedBy("TMPDIR=./sub mktemp -d", { cwd: vsDir, env: mkEnv({ TMPDIR: testTmp }) }),
    [`${vsDir}${sep}./sub${sep}tmp.XXXXXX`],
  );
  assert.deepEqual(
    dirsCreatedBy("TMPDIR=./sub mktemp -d -t foo.XXXXXX", { cwd: vsDir, env: mkEnv({ TMPDIR: testTmp }) }),
    [`${vsDir}${sep}./sub${sep}foo.XXXXXX`],
  );
  assert.match(check("TMPDIR=./sub mktemp -d", { TMPDIR: testTmp }, vsDir) ?? "", /VibeSquad internal state/);
  assert.match(check(`cd ${fw(vsDir)} && TMPDIR=./sub mktemp -d`, { TMPDIR: testTmp }, repo) ?? "", /VibeSquad internal state/);
  assert.equal(check("TMPDIR=./sub mktemp -d", { TMPDIR: testTmp }, repo), null);

  // M2: redirection tokens are ignored in mktempTargets (not treated as template operands)
  assert.deepEqual(dirsCreatedBy("mktemp -d >/dev/null", { cwd: repo, env: mkEnv({ TMPDIR: testTmp }) }), [join(testTmp, "tmp.XXXXXX")]);
  assert.deepEqual(dirsCreatedBy("mktemp -d > /dev/null", { cwd: repo, env: mkEnv({ TMPDIR: testTmp }) }), [join(testTmp, "tmp.XXXXXX")]);
  assert.deepEqual(dirsCreatedBy("mktemp -d >> /dev/null", { cwd: repo, env: mkEnv({ TMPDIR: testTmp }) }), [join(testTmp, "tmp.XXXXXX")]);
  assert.deepEqual(dirsCreatedBy("mktemp -d 2>/dev/null 1>&2", { cwd: repo, env: mkEnv({ TMPDIR: testTmp }) }), [join(testTmp, "tmp.XXXXXX")]);
  assert.deepEqual(dirsCreatedBy("mktemp -d &>/dev/null < /dev/null", { cwd: repo, env: mkEnv({ TMPDIR: testTmp }) }), [join(testTmp, "tmp.XXXXXX")]);
  assert.deepEqual(
    dirsCreatedBy("TMPDIR=~/.vibesquad mktemp -d >/dev/null", { cwd: repo, env: mkEnv({ TMPDIR: testTmp }) }),
    [join(vsDir, "tmp.XXXXXX")],
  );

  // H2: R0 — ordinary mktemp (with or without -d) in /tmp or loose paths is NOT hard-refused
  for (const cmd of [
    "mktemp",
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
    "mktemp -d >/dev/null",
    "d=$(mktemp -d)",
    "d=$(mktemp -d -p /tmp)",
    "bash -c 'mktemp -d /tmp/nested.XXXXXX'",
    `mktemp -d ${fw(home)}/loose.XXXXXX`,
    `mktemp -d -p ${fw(tmp)} foo.XXXXXX`,
    'mktemp -d "$VS_TEST_TMPDIR/foo.XXXXXX"',
    "mktemp /tmp/file.XXXXXX",
    "mktemp -p /tmp file.XXXXXX",
    "mktemp -t file.XXXXXX",
    "mktemp -pd",
    "d=$(mktemp)",
    "bash -c 'mktemp /tmp/file.XXXXXX'",
    "TMPDIR=/tmp mktemp -d",
    "env TMPDIR=/tmp mktemp -d",
    "TMPDIR=/tmp bash -c 'mktemp -d'",
    "TMPDIR=$(mktemp -d) echo ok",
  ]) {
    assert.equal(check(cmd, { TMPDIR: badTmp }), null, cmd);
  }
  assert.equal(check("mktemp -d rel.XXXXXX", { TMPDIR: badTmp }, home), null);
  assert.equal(check("mktemp -d", { TMPDIR: "" }), null);
  assert.equal(check('mktemp -d "$VS_TEST_TMPDIR/foo.XXXXXX"', { VS_TEST_TMPDIR: tmp }), null);

  // mkdir / git clone / cp -r behavior remains unchanged from 0dbdd0bab even alongside an allowed mktemp -d
  assert.match(check(`mktemp -d /tmp/ok.XXXXXX && mkdir ${fw(tmp)}/loose`, { TMPDIR: badTmp }) ?? "", /outside the managed roots/);

  // Allowed forms: managed roots under ~/.vibesquad, dry-run, quoted text, dynamic
  for (const cmd of [
    'mktemp -d "$VS_TEST_TMPDIR/foo.XXXXXX"',
    'mktemp "$VS_TEST_TMPDIR/file.XXXXXX"',
    'mktemp -d -p "$VS_TEST_TMPDIR" foo.XXXXXX',
    'mktemp -d "$HOME/.cache/vs-test-tmp/foo.XXXXXX"',
    `mktemp -d ${fw(scratchUnit)}/sub.XXXXXX`,
    `mktemp -d ${fw(worktreeUnit)}/sub.XXXXXX`,
    `mktemp -d ${fw(join(root, "base", "cache", "P"))}/sub.XXXXXX`,
    "mktemp -d -u ~/.vibesquad/dry.XXXXXX",
    "mktemp -du",
    "mktemp -d --dry-run ~/.vibesquad/dry.XXXXXX",
    "mktemp -d --help",
    "mktemp -d rel.XXXXXX",
    "echo 'mktemp -d ~/.vibesquad/no'",
    "cat <<EOF\nmktemp -d ~/.vibesquad/no\nEOF",
  ]) {
    assert.equal(check(cmd, { TMPDIR: vsDir }), null, cmd);
  }
  // Default layout (no VIBESQUAD_WORKTREES_DIR override): ~/.vibesquad/{worktrees,scratch,cache} are allowed
  for (const sub of ["worktrees/P/u", "scratch/P/u", "cache/P"]) {
    assert.equal(
      hookRuleRefusal({ tool_name: "Bash", cwd: repo, tool_input: { command: `mktemp -d ${fw(join(vsDir, sub))}/sub.XXXXXX` } }, { env: { HOME: home, TMPDIR: vsDir } }),
      null,
      sub,
    );
  }
  // Managed inline TMPDIR= overrides an internal-state outer TMPDIR
  for (const cmd of [
    `TMPDIR="${fw(testTmp)}" mktemp -d`,
    `TMPDIR="${fw(testTmp)}" bash -c 'mktemp -d'`,
    `TMPDIR="${fw(testTmp)}" sh -c 'mktemp -d'`,
    `env TMPDIR="${fw(testTmp)}" bash -c 'mktemp -d'`,
    `env TMPDIR="${fw(testTmp)}" sh -c 'd=$(mktemp -d)'`,
    `TMPDIR="${fw(testTmp)}" d=$(mktemp -d)`,
  ]) {
    assert.equal(check(cmd, { TMPDIR: vsDir }), null, cmd);
  }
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
  const stateRefusal = hookWrite("Write", { file_path: vsServerJson, content: "{}" }) ?? "";
  assert.match(stateRefusal, /VibeSquad internal state/);
  assert.match(stateRefusal, /R0 hard gates/);
  assert.match(stateRefusal, /secrets/);
  assert.match(stateRefusal, /Tier A security review independence/);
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
  // H1: dangling symlink inside a worktree pointing to a non-existent file in synthetic $VIBESQUAD_HOME is refused
  if (process.platform !== "win32") {
    const vsHome = join(root, "dangling-vs-home");
    mkdirSync(vsHome, { recursive: true });
    mkdirSync(worktreeUnit, { recursive: true });
    const danglingAbs = join(worktreeUnit, "dangling-state.json");
    symlinkSync(join(vsHome, "new-state.json"), danglingAbs);
    const danglingEnv = { ...wEnv, VIBESQUAD_HOME: vsHome };
    assert.equal(isVibesquadInternalPath(danglingAbs, { env: danglingEnv }), true);
    assert.match(
      writeGuardRefusal({ tool_name: "Write", tool_input: { file_path: danglingAbs, content: "{}" } }, { cwd: worktreeUnit, env: danglingEnv }) ?? "",
      /VibeSquad internal state/,
    );
    // Relative dangling symlink and symlink loop (must not hang)
    const danglingRel = join(worktreeUnit, "dangling-rel.json");
    symlinkSync(join("..", "..", "..", "..", "dangling-vs-home", "rel-new.json"), danglingRel);
    assert.equal(isVibesquadInternalPath(danglingRel, { env: danglingEnv }), true);
    assert.match(
      writeGuardRefusal({ tool_name: "Write", tool_input: { file_path: danglingRel, content: "{}" } }, { cwd: worktreeUnit, env: danglingEnv }) ?? "",
      /VibeSquad internal state/,
    );
    const loopA = join(worktreeUnit, "loop-a");
    const loopB = join(worktreeUnit, "loop-b");
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    assert.equal(isVibesquadInternalPath(loopA, { env: danglingEnv }), false);
  }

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
  assert.equal(agyHookDecision({ cwd: repo, toolCall: { name: "run_command", args: { CommandLine: "mktemp -d /tmp/agy-dir.XXXXXX" } } }, { env: agyWorkerEnv }), null);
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

test("Solid602 M1: root symlink chains > 2 hops resolve completely in isManagedDir and isVibesquadInternalPath", { skip: process.platform === "win32" }, () => {
  const makeChain = (label, target, hops = 4) => {
    let prev = target;
    for (let i = hops; i >= 1; i--) {
      const link = join(root, `${label}-hop-${i}`);
      symlinkSync(prev, link);
      prev = link;
    }
    return prev;
  };

  const realBase = join(root, "m1-real-base");
  const realVs = join(root, "m1-real-vs");
  const realTmp = join(root, "m1-real-tmp");
  const realHome = join(root, "m1-real-home");
  mkdirSync(join(realBase, "worktrees", "P", "u"), { recursive: true });
  mkdirSync(join(realBase, "scratch", "P", "u"), { recursive: true });
  mkdirSync(join(realBase, "cache", "P"), { recursive: true });
  mkdirSync(join(realVs, "runner"), { recursive: true });
  mkdirSync(realTmp, { recursive: true });
  mkdirSync(join(realHome, ".vibesquad"), { recursive: true });

  const baseLink = makeChain("base", realBase, 4);
  const vsLink = makeChain("vs", realVs, 4);
  const tmpLink = makeChain("tmp", realTmp, 4);
  const homeLink = makeChain("home", realHome, 4);

  const chainEnv = {
    HOME: homeLink,
    TMPDIR: tmpLink,
    VIBESQUAD_HOME: vsLink,
    VIBESQUAD_WORKTREES_DIR: join(baseLink, "worktrees"),
    VIBESQUAD_SCRATCH_DIR: join(baseLink, "scratch"),
  };

  // All 3 managed roots (indices 0, 1, 2) stay allowed through a 4-hop symlink chain
  assert.equal(isVibesquadInternalPath(join(realBase, "worktrees", "P", "u", "a.ts"), { env: chainEnv }), false);
  assert.equal(isVibesquadInternalPath(join(realBase, "scratch", "P", "u", "a.md"), { env: chainEnv }), false);
  assert.equal(isVibesquadInternalPath(join(realBase, "cache", "P", "a"), { env: chainEnv }), false);
  assert.equal(isVibesquadInternalPath(join(baseLink, "worktrees", "P", "u", "a.ts"), { env: chainEnv }), false);
  assert.equal(isVibesquadInternalPath(join(baseLink, "scratch", "P", "u", "a.md"), { env: chainEnv }), false);
  assert.equal(isVibesquadInternalPath(join(baseLink, "cache", "P", "a"), { env: chainEnv }), false);

  // Both VIBESQUAD_HOME (index 0) and HOME/.vibesquad (index 1) remain detected as internal state through 4-hop chains
  assert.equal(isVibesquadInternalPath(join(realVs, "runner", "runner.json"), { env: chainEnv }), true);
  assert.equal(isVibesquadInternalPath(join(vsLink, "runner", "runner.json"), { env: chainEnv }), true);
  assert.equal(isVibesquadInternalPath(join(realHome, ".vibesquad", "server.json"), { env: chainEnv }), true);
  assert.equal(isVibesquadInternalPath(join(homeLink, ".vibesquad", "server.json"), { env: chainEnv }), true);

  // scratchRootsOf(env) (index 0) resolves a 4-hop symlinked TMPDIR in isManagedDir
  assert.equal(isManagedDir(join(realTmp, "vs-chain", "d"), { env: chainEnv }), true);
  assert.equal(isManagedDir(join(tmpLink, "vs-chain", "d"), { env: chainEnv }), true);
});

test("Solid612 H2: static TMPDIR/TEMP/TMP/VIBESQUAD_HOME assignments carry across segments and clear on unset", () => {
  const testTmp = join(home, ".cache", "vs-test-tmp", "u612");
  const vsDir = join(home, ".vibesquad");
  const vsHome = join(root, "vs-home-612");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(vsHome, { recursive: true });
  const check = (command, extra = {}, cwd = repo) =>
    hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command } }, { env: { ...env, VS_TEST_TMPDIR: testTmp, VS_AGENT_ID: "rn-612", TMPDIR: testTmp, ...extra } });

  // Carried forward across segments via export and bare assignment
  assert.match(check("export TMPDIR=~/.vibesquad && mktemp -d") ?? "", /VibeSquad internal state/);
  assert.match(check("TMPDIR=~/.vibesquad; mktemp -d") ?? "", /VibeSquad internal state/);
  assert.match(check(`export TMPDIR=${fw(vsHome)} && mktemp -d`, { VIBESQUAD_HOME: vsHome }) ?? "", /VibeSquad internal state/);
  assert.match(check("export TMPDIR=~/.vibesquad && bash -c 'mktemp -d'") ?? "", /VibeSquad internal state/);
  assert.match(check("export TMPDIR=~/.vibesquad && echo $(mktemp -d)") ?? "", /VibeSquad internal state/);
  assert.match(check("export TMPDIR=~/.vibesquad && unset -f TMPDIR && mktemp -d") ?? "", /VibeSquad internal state/);
  // Inline prefix override stays scoped to its single command and does not leak to later segments
  assert.match(check("export TMPDIR=~/.vibesquad && TMPDIR=/tmp echo ok && mktemp -d") ?? "", /VibeSquad internal state/);

  // Cleared on unset, overridden inline on mktemp itself, or isolated in a subshell
  assert.equal(check("export TMPDIR=~/.vibesquad && unset TMPDIR && mktemp -d"), null);
  assert.equal(check("export TMPDIR=~/.vibesquad && TMPDIR=/tmp mktemp -d"), null);
  assert.equal(check("(export TMPDIR=~/.vibesquad) && mktemp -d"), null);

  // Nested subshell / windows-style TEMP/TMP/VIBESQUAD_HOME vars are carried in dirsCreatedBy
  assert.deepEqual(
    dirsCreatedBy("export TMPDIR=~/.vibesquad && mktemp -d", { cwd: repo, env: { ...env, TMPDIR: testTmp } }),
    [join(vsDir, "tmp.XXXXXX")],
  );
  assert.deepEqual(
    dirsCreatedBy("export TMPDIR=~/.vibesquad && TMPDIR=/tmp mktemp -d", { cwd: repo, env: { ...env, TMPDIR: testTmp } }),
    [join("/tmp", "tmp.XXXXXX")],
  );
});

test("Solid616 H1: dirsCreatedBy expands operands and assignment RHS against the active segment environment", () => {
  const testTmp = join(home, ".cache", "vs-test-tmp", "u616");
  const vsDir = join(home, ".vibesquad");
  mkdirSync(vsDir, { recursive: true });
  const check = (command, extra = {}, cwd = repo) =>
    hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command } }, { env: { ...env, VS_TEST_TMPDIR: testTmp, VS_AGENT_ID: "rn-616", TMPDIR: testTmp, ...extra } });

  // Operand "$TMPDIR/..." resolves against the segment-updated TMPDIR, not the stale initial TMPDIR
  assert.deepEqual(
    dirsCreatedBy('TMPDIR=/fixture/new && mktemp -d "$TMPDIR/example.XXXXXX"', { cwd: repo, env: { ...env, TMPDIR: "/fixture/old" } }),
    ["/fixture/new/example.XXXXXX"],
  );
  // RHS expansion uses the active environment before updating curEnv
  assert.deepEqual(
    dirsCreatedBy('export TMPDIR=/fixture/base && export TMPDIR="$TMPDIR/sub" && mktemp -d "$TMPDIR/example.XXXXXX"', { cwd: repo, env: { ...env, TMPDIR: "/fixture/old" } }),
    ["/fixture/base/sub/example.XXXXXX"],
  );
  // Single export expands all operands against the pre-command environment before applying assignments (matches Bash)
  assert.deepEqual(
    dirsCreatedBy('export TMPDIR=/fixture/a TMPDIR="$TMPDIR/b" && mktemp -d "$TMPDIR/x.XXXXXX"', { cwd: repo, env: { ...env, TMPDIR: "/fixture/old" } }),
    ["/fixture/old/b/x.XXXXXX"],
  );
  assert.deepEqual(
    dirsCreatedBy('export TMPDIR=/fixture/new TEMP="$TMPDIR" && mktemp -d "$TMPDIR/x.XXXXXX" && mktemp -d "$TEMP/y.XXXXXX"', { cwd: repo, env: { ...env, TMPDIR: "/fixture/old" } }),
    ["/fixture/new/x.XXXXXX", "/fixture/old/y.XXXXXX"],
  );
  // Command substitutions in export operands also expand against the pre-command environment
  assert.deepEqual(
    dirsCreatedBy('export TMPDIR=/fixture/new IGNORE="$(mktemp -d "$TMPDIR/sub.XXXXXX")"', { cwd: repo, env: { ...env, TMPDIR: "/fixture/old" } }),
    ["/fixture/old/sub.XXXXXX"],
  );
  // Unset TMPDIR stops resolving to the initial TMPDIR
  assert.deepEqual(
    dirsCreatedBy('unset TMPDIR && mktemp -d "$TMPDIR/example.XXXXXX"', { cwd: repo, env: { ...env, TMPDIR: "/fixture/old" } }),
    [],
  );
  // Dynamic assignment clears prior TMPDIR so later "$TMPDIR/..." is dynamic instead of stringifying "null"
  assert.deepEqual(
    dirsCreatedBy('TMPDIR="$(other)" && mktemp -d "$TMPDIR/example.XXXXXX"', { cwd: repo, env: { ...env, TMPDIR: "/fixture/old" } }),
    [],
  );
  // Security regression: export TMPDIR=~/.vibesquad && mktemp -d "$TMPDIR/x.XXXXXX" is refused as VibeSquad internal state
  assert.match(check('export TMPDIR=~/.vibesquad && mktemp -d "$TMPDIR/x.XXXXXX"') ?? "", /VibeSquad internal state/);
  assert.match(check('TMPDIR=~/.vibesquad && mktemp -d "$TMPDIR/x.XXXXXX"') ?? "", /VibeSquad internal state/);
  assert.equal(check('(export TMPDIR=~/.vibesquad) && mktemp -d "$TMPDIR/x.XXXXXX"'), null);
  assert.equal(check('export TMPDIR=~/.vibesquad && TMPDIR=/tmp mktemp -d'), null);
  // Inline prefix assignment on mktemp does not rewrite "$TMPDIR/..." operand expansion (matches POSIX/bash)
  assert.deepEqual(
    dirsCreatedBy('TMPDIR=/fixture/new mktemp -d "$TMPDIR/example.XXXXXX"', { cwd: repo, env: { ...env, TMPDIR: "/fixture/old" } }),
    ["/fixture/old/example.XXXXXX"],
  );
});

test("Solid619 H2: native apply_patch Delete File targets are checked against the VibeSquad internal-state guard", () => {
  const vsDir = join(home, ".vibesquad");
  const worktreeFile = join(root, "base", "worktrees", "P", "u", "ok.txt");
  mkdirSync(vsDir, { recursive: true });
  writeFileSync(join(vsDir, "profiles.json"), "{}");
  const wEnv = { ...env, VS_AGENT_ID: "rn-619" };

  const patchDeleteVs = "*** Begin Patch\n*** Delete File: ~/.vibesquad/profiles.json\n*** End Patch";
  const patchDeleteWorktree = `*** Begin Patch\n*** Delete File: ${fw(worktreeFile)}\n*** End Patch`;

  assert.match(
    writeGuardRefusal({ tool_name: "apply_patch", cwd: repo, tool_input: { patch: patchDeleteVs } }, { env: wEnv }) ?? "",
    /VibeSquad internal state.*R0 hard gates/s,
  );
  assert.match(
    hookRuleRefusal({ tool_name: "apply_patch", cwd: repo, tool_input: patchDeleteVs }, { env: wEnv }) ?? "",
    /VibeSquad internal state.*R0 hard gates/s,
  );
  assert.equal(
    writeGuardRefusal({ tool_name: "apply_patch", cwd: repo, tool_input: { patch: patchDeleteWorktree } }, { env: wEnv }),
    null,
  );
  assert.equal(
    hookRuleRefusal({ tool_name: "apply_patch", cwd: repo, tool_input: patchDeleteWorktree }, { env: wEnv }),
    null,
  );
});

test("Solid621 H1: mktemp -d checks the resolved parent dir and does not skip existing literal template paths", () => {
  const sHome = join(root, "h621");
  const vsDir = join(sHome, ".vibesquad");
  const managedSub = join(vsDir, "scratch", "unit");
  const safeTmp = join(root, "safe-621");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(managedSub, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const hEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-621" };
  const check = (command) => hookRuleRefusal({ tool_name: "Bash", cwd: repo, tool_input: { command } }, { env: hEnv });

  // 1. Existing file or dir at literal ~/.vibesquad/foo.XXXXXX -> STILL refused
  const existingFile = join(vsDir, "file.XXXXXX");
  const existingDir = join(vsDir, "dir.XXXXXX");
  writeFileSync(existingFile, "x");
  mkdirSync(existingDir, { recursive: true });
  assert.deepEqual(dirsCreatedBy("mktemp -d ~/.vibesquad/file.XXXXXX", { cwd: repo, env: hEnv }), [existingFile]);
  assert.deepEqual(dirsCreatedBy("mktemp -d ~/.vibesquad/dir.XXXXXX", { cwd: repo, env: hEnv }), [existingDir]);
  assert.match(check("mktemp -d ~/.vibesquad/file.XXXXXX") ?? "", /VibeSquad internal state/);
  assert.match(check("mktemp -d ~/.vibesquad/dir.XXXXXX") ?? "", /VibeSquad internal state/);

  // 4. Managed subroot ~/.vibesquad/scratch/unit/foo.XXXXXX (even if literal exists) -> allowed
  const existingManaged = join(managedSub, "ok.XXXXXX");
  mkdirSync(existingManaged, { recursive: true });
  assert.deepEqual(dirsCreatedBy("mktemp -d ~/.vibesquad/scratch/unit/ok.XXXXXX", { cwd: repo, env: hEnv }), [existingManaged]);
  assert.equal(check("mktemp -d ~/.vibesquad/scratch/unit/ok.XXXXXX"), null);

  if (process.platform !== "win32") {
    // 2. Symlink at literal ~/.vibesquad/foo.XXXXXX -> <safeTmp> -> STILL refused
    const symLiteral = join(vsDir, "sym.XXXXXX");
    symlinkSync(safeTmp, symLiteral);
    assert.deepEqual(dirsCreatedBy("mktemp -d ~/.vibesquad/sym.XXXXXX", { cwd: repo, env: hEnv }), [symLiteral]);
    assert.match(check("mktemp -d ~/.vibesquad/sym.XXXXXX") ?? "", /VibeSquad internal state/);

    // 3. Symlink parent <safeTmp>/link -> ~/.vibesquad -> STILL refused
    const symParent = join(safeTmp, "link");
    symlinkSync(vsDir, symParent);
    assert.match(check(`mktemp -d ${fw(symParent)}/foo.XXXXXX`) ?? "", /VibeSquad internal state/);
  }
});

test("Solid624 H1: unquoted redirection operators attached to -d split cleanly", () => {
  const sHome = join(root, "h624");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-624");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const vsEnv = { HOME: sHome, TMPDIR: vsDir, VS_AGENT_ID: "rn-624-h1" };
  const safeEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-624-h1" };
  const checkVs = (command) => hookRuleRefusal({ tool_name: "Bash", cwd: repo, tool_input: { command } }, { env: vsEnv });
  const checkSafe = (command) => hookRuleRefusal({ tool_name: "Bash", cwd: repo, tool_input: { command } }, { env: safeEnv });

  // Attached and separated redirections targeting default $TMPDIR
  for (const cmd of [
    "mktemp -d>/dev/null",
    "mktemp -d >/dev/null",
    "mktemp -d2>/dev/null",
    "mktemp -d 2>/dev/null",
    "mktemp -d2>&1",
    "mktemp -d 2>&1",
    "mktemp -d</dev/null",
    "mktemp -d>>/dev/null",
    "mktemp -d&>/dev/null",
    "mktemp -d&>>/dev/null",
    "mktemp -d>|/dev/null",
    "mktemp -d<>/dev/null",
    "mktemp -d<<<foo",
    "TMPDIR=~/.vibesquad>/dev/null mktemp -d",
    ">/dev/null mktemp -d",
  ]) {
    assert.deepEqual(dirsCreatedBy(cmd, { cwd: repo, env: vsEnv }), [join(vsDir, "tmp.XXXXXX")], cmd);
    assert.match(checkVs(cmd) ?? "", /VibeSquad internal state/, cmd);
  }

  // Attached redirection followed by an explicit ~/.vibesquad template operand
  assert.deepEqual(
    dirsCreatedBy("mktemp -d>/dev/null ~/.vibesquad/x.XXXXXX", { cwd: repo, env: safeEnv }),
    [join(vsDir, "x.XXXXXX")],
  );
  assert.match(checkSafe("mktemp -d>/dev/null ~/.vibesquad/x.XXXXXX") ?? "", /VibeSquad internal state/);
  assert.match(checkSafe("mktemp -d >/dev/null ~/.vibesquad/x.XXXXXX") ?? "", /VibeSquad internal state/);
  assert.match(checkSafe("mktemp -d</dev/null ~/.vibesquad/x.XXXXXX") ?? "", /VibeSquad internal state/);
  assert.match(checkSafe("mktemp -d&>/dev/null ~/.vibesquad/x.XXXXXX") ?? "", /VibeSquad internal state/);

  // Quoted '>' stays literal (not treated as a redirection operator)
  assert.deepEqual(
    dirsCreatedBy('mktemp -d ">/dev/null"', { cwd: repo, env: safeEnv }),
    [join(repo, ">/dev/null")],
  );
  assert.equal(checkSafe("mktemp -d>/dev/null"), null);
  assert.equal(checkSafe("mktemp -d >/dev/null"), null);
});

test("Solid624 H2: short-circuited export/unset/bare assignments keep reachable environments", () => {
  const sHome = join(root, "h624-env");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-624-env");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const vsEnv = { HOME: sHome, TMPDIR: vsDir, VS_AGENT_ID: "rn-624-h2" };
  const safeEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-624-h2" };
  const check = (command, curEnv) => hookRuleRefusal({ tool_name: "Bash", cwd: repo, tool_input: { command } }, { env: curEnv });

  // Short-circuited && after non-env command keeps initial env alongside assigned env
  assert.deepEqual(
    dirsCreatedBy("false && export TMPDIR=/fixture/unused; mktemp -d", { cwd: repo, env: { HOME: sHome, TMPDIR: "/fixture/initial" } }),
    ["/fixture/initial/tmp.XXXXXX", "/fixture/unused/tmp.XXXXXX"],
  );
  assert.match(check("false && export TMPDIR=/fixture/unused; mktemp -d", vsEnv) ?? "", /VibeSquad internal state/);
  assert.match(check("false && unset TMPDIR; mktemp -d", vsEnv) ?? "", /VibeSquad internal state/);
  assert.match(check("false && TMPDIR=/fixture/unused; mktemp -d", vsEnv) ?? "", /VibeSquad internal state/);
  assert.match(check("false && export TMPDIR=/fixture/a && export TMPDIR=/fixture/b; mktemp -d", vsEnv) ?? "", /VibeSquad internal state/);
  assert.match(check('false && export TMPDIR=/fixture/unused; mktemp -d "$TMPDIR/x.XXXXXX"', vsEnv) ?? "", /VibeSquad internal state/);
  // Also catches newline continuation after &&
  assert.match(check("false &&\n  export TMPDIR=/fixture/unused; mktemp -d", vsEnv) ?? "", /VibeSquad internal state/);

  // Short-circuited || keeps both initial env and fallback env
  assert.match(check("true || export TMPDIR=/safe; mktemp -d", vsEnv) ?? "", /VibeSquad internal state/);
  assert.match(check("cmd || export TMPDIR=~/.vibesquad; mktemp -d", safeEnv) ?? "", /VibeSquad internal state/);
  assert.match(check("cmd || unset TMPDIR; mktemp -d", vsEnv) ?? "", /VibeSquad internal state/);
  assert.match(check("cmd || TMPDIR=~/.vibesquad; mktemp -d", safeEnv) ?? "", /VibeSquad internal state/);

  // Pure env-op followed by && runs unconditionally (existing behavior stays exact)
  assert.deepEqual(
    dirsCreatedBy("export TMPDIR=~/.vibesquad && unset TMPDIR && mktemp -d", { cwd: repo, env: safeEnv }),
    [join("/tmp", "tmp.XXXXXX")],
  );
  assert.equal(check("export TMPDIR=~/.vibesquad && unset TMPDIR && mktemp -d", safeEnv), null);

  // Pure env-op with a command substitution may fail, so a subsequent && export stays conditional
  assert.match(check('export X="$(false)" && export TMPDIR=/safe; mktemp -d', vsEnv) ?? "", /VibeSquad internal state/);
  // Subshell exit code is unknown, so subsequent && export stays conditional
  assert.match(check("(false) && export TMPDIR=/safe; mktemp -d", vsEnv) ?? "", /VibeSquad internal state/);

  // Unreachable-env cap stays bounded and preserves the initial env
  const many = Array.from({ length: 20 }, (_, i) => `false && export TMPDIR=/unused/${i}`).join("; ") + "; mktemp -d";
  const manyDirs = dirsCreatedBy(many, { cwd: repo, env: vsEnv });
  assert.ok(manyDirs.length <= 16, `expected <= 16 dirs, got ${manyDirs.length}`);
  assert.ok(manyDirs.includes(join(vsDir, "tmp.XXXXXX")), "initial TMPDIR must be preserved");
  assert.match(check(many, vsEnv) ?? "", /VibeSquad internal state/);
});

test("Solid627 H1: redirections are stripped before mktemp and other option-parsing loops consume operands", () => {
  const sHome = join(root, "h627-h1");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-627-h1");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const safeEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-627-h1" };
  const checkSafe = (command, cwd = repo) => hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command } }, { env: safeEnv });

  // -p and --suffix with intervening redirections must still consume the real operand, not '>' or '/dev/null'
  assert.deepEqual(
    dirsCreatedBy('mktemp -d -p >/dev/null "$HOME/.vibesquad/x"', { cwd: repo, env: safeEnv }),
    [join(vsDir, "x", "tmp.XXXXXX")],
  );
  assert.match(checkSafe('mktemp -d -p >/dev/null "$HOME/.vibesquad/x"') ?? "", /VibeSquad internal state/);

  assert.deepEqual(
    dirsCreatedBy('mktemp -d -p 2>/dev/null "$HOME/.vibesquad" foo.XXXXXX', { cwd: repo, env: safeEnv }),
    [join(vsDir, "foo.XXXXXX")],
  );
  assert.match(checkSafe('mktemp -d -p 2>/dev/null "$HOME/.vibesquad" foo.XXXXXX') ?? "", /VibeSquad internal state/);

  assert.deepEqual(
    dirsCreatedBy('mktemp -d --suffix >/dev/null .tmp "$HOME/.vibesquad/x"', { cwd: repo, env: safeEnv }),
    [join(vsDir, "x.tmp")],
  );
  assert.match(checkSafe('mktemp -d --suffix >/dev/null .tmp "$HOME/.vibesquad/x"') ?? "", /VibeSquad internal state/);

  assert.deepEqual(
    dirsCreatedBy('mktemp -d --suffix >/dev/null .tmp -p "$HOME/.vibesquad" foo', { cwd: repo, env: safeEnv }),
    [join(vsDir, "foo.tmp")],
  );
  assert.match(checkSafe('mktemp -d --suffix >/dev/null .tmp -p "$HOME/.vibesquad" foo') ?? "", /VibeSquad internal state/);

  // Other option-parsing loops (mkdir -m, git -C, git clone -b, cp -r -t, bash -c) also ignore intervening redirections
  assert.deepEqual(
    dirsCreatedBy(`mkdir -m >/dev/null 755 ${fw(safeTmp)}/m1`, { cwd: repo, env: safeEnv }),
    [join(safeTmp, "m1")],
  );
  assert.deepEqual(
    dirsCreatedBy(`git -C >/dev/null ${fw(safeTmp)} clone -b >/dev/null main https://x.test/o/proj.git dest`, { cwd: repo, env: safeEnv }),
    [join(safeTmp, "dest")],
  );
  assert.deepEqual(
    dirsCreatedBy(`cp -r -t >/dev/null ${fw(safeTmp)}/dest src`, { cwd: repo, env: safeEnv }),
    [join(safeTmp, "dest")],
  );
  assert.deepEqual(
    dirsCreatedBy('bash -c >/dev/null \'mktemp -d "$HOME/.vibesquad/in-sh"\'', { cwd: repo, env: safeEnv }),
    [join(vsDir, "in-sh")],
  );
  assert.match(checkSafe('bash -c >/dev/null \'mktemp -d "$HOME/.vibesquad/in-sh"\'') ?? "", /VibeSquad internal state/);

  // Safe targets with intervening redirections remain allowed
  assert.equal(checkSafe(`mktemp -d -p >/dev/null ${fw(safeTmp)} foo.XXXXXX`), null);
  assert.equal(checkSafe(`mktemp -d --suffix >/dev/null .tmp ${fw(safeTmp)}/ok`), null);
  // Quoted '>' stays literal (not treated as redirection)
  assert.deepEqual(
    dirsCreatedBy(`mktemp -d --suffix ">.tmp" ${fw(safeTmp)}/ok`, { cwd: repo, env: safeEnv }),
    [join(safeTmp, "ok>.tmp")],
  );
});

test("Solid627 H2: cwd is tracked per reachable state across conditional and subshell cd branches", () => {
  const sHome = join(root, "h627-h2");
  const vsDir = join(sHome, ".vibesquad");
  const safeDir = join(root, "safe-627-h2");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeDir, { recursive: true });
  const hEnv = { HOME: sHome, TMPDIR: safeDir, VS_AGENT_ID: "rn-627-h2" };
  const check = (command, cwd = repo) => hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command } }, { env: hEnv });

  // Subshell containing skipped cd must not overwrite outer cwd
  assert.match(check(`cd "$HOME/.vibesquad" && (false && cd ${fw(safeDir)}); mktemp -d foo`, repo) ?? "", /VibeSquad internal state/);
  assert.ok(dirsCreatedBy(`cd "$HOME/.vibesquad" && (false && cd ${fw(safeDir)}); mktemp -d foo`, { cwd: repo, env: hEnv }).includes(join(vsDir, "foo")));

  // Failed subshell cd with || fallback keeps starting cwd (~/.vibesquad)
  assert.match(check(`(cd ${fw(safeDir)} && false) || mktemp -d foo`, vsDir) ?? "", /VibeSquad internal state/);
  assert.deepEqual(
    dirsCreatedBy(`(cd ${fw(safeDir)} && false) || mktemp -d foo`, { cwd: vsDir, env: hEnv }),
    [join(vsDir, "foo")],
  );

  // Short-circuited cd keeps both starting cwd and proposed cwd
  assert.match(check(`false && cd ${fw(safeDir)}; mktemp -d foo`, vsDir) ?? "", /VibeSquad internal state/);
  const branched = dirsCreatedBy(`false && cd ${fw(safeDir)}; mktemp -d foo`, { cwd: vsDir, env: hEnv });
  assert.ok(branched.includes(join(vsDir, "foo")), `expected ${vsDir}/foo in ${JSON.stringify(branched)}`);
  assert.ok(branched.includes(join(safeDir, "foo")), `expected ${safeDir}/foo in ${JSON.stringify(branched)}`);

  // Failed cd in an && chain feeds || fallback with the pre-cd cwd
  assert.match(check(`cd ${fw(safeDir)} && false || mktemp -d foo`, vsDir) ?? "", /VibeSquad internal state/);
  assert.match(check(`cd ${fw(safeDir)} && export TMPDIR=${fw(safeDir)} || mktemp -d foo`, vsDir) ?? "", /VibeSquad internal state/);

  // Non-&& cd may fail, keeping the previous cwd alongside the proposed cwd
  assert.match(check(`cd ${fw(safeDir)}; mktemp -d foo`, vsDir) ?? "", /VibeSquad internal state/);
  assert.match(check(`cd ${fw(safeDir)} || cd ${fw(repo)}; mktemp -d foo`, vsDir) ?? "", /VibeSquad internal state/);

  // Successful cd followed by && still evaluates only the new cwd (no false positive on starting cwd)
  assert.equal(check(`cd ${fw(safeDir)} && mktemp -d foo`, vsDir), null);
  assert.deepEqual(dirsCreatedBy(`cd ${fw(safeDir)} && mktemp -d foo`, { cwd: vsDir, env: hEnv }), [join(safeDir, "foo")]);
  assert.deepEqual(dirsCreatedBy(`cd ${fw(safeDir)} && cd ${fw(repo)} && mktemp -d foo`, { cwd: vsDir, env: hEnv }), [join(repo, "foo")]);
});

test("Solid627 H3: state overflow fails closed on subsequent mktemp -d and dir creations", () => {
  const sHome = join(root, "h627-h3");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-627-h3");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const safeEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-627-h3" };
  const checkSafe = (command, cwd = repo) =>
    hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command } }, { env: safeEnv, sharedTempRoots: fixtureSharedTempRoots });

  // 17th branch carries protected TMPDIR=~/.vibesquad and gets dropped by the 16-state cap -> MUST fail closed
  const envOverflow = Array.from({ length: 16 }, (_, i) => `false && export TMPDIR=/unused/${i}`).join("; ")
    + "; false && export TMPDIR=~/.vibesquad; mktemp -d";
  assert.match(checkSafe(envOverflow) ?? "", /VibeSquad internal state/);

  // 17th branch carries protected cwd=~/.vibesquad and gets dropped -> MUST fail closed
  const cwdOverflow = Array.from({ length: 16 }, (_, i) => `false && cd /unused/${i}`).join("; ")
    + "; false && cd ~/.vibesquad; mktemp -d foo";
  assert.match(checkSafe(cwdOverflow) ?? "", /VibeSquad internal state/);

  // Overflow propagating into nested bash -c and command substitution
  const prefixOverflow = Array.from({ length: 17 }, (_, i) => `false && export TMPDIR=/unused/${i}`).join("; ");
  assert.match(checkSafe(`${prefixOverflow}; bash -c 'mktemp -d'`) ?? "", /VibeSquad internal state/);
  assert.match(checkSafe(`${prefixOverflow}; echo $(mktemp -d)`) ?? "", /VibeSquad internal state/);

  // VIBESQUAD_HOME overflow followed by mkdir inside repo fails closed (cannot prove VIBESQUAD_HOME wasn't dropped)
  const vsHomeOverflow = Array.from({ length: 17 }, (_, i) => `false && export VIBESQUAD_HOME=/unused/${i}`).join("; ");
  assert.match(checkSafe(`${vsHomeOverflow}; mkdir sub`) ?? "", /VibeSquad internal state/);
  // TMPDIR-only overflow does not affect cwd-relative mkdir sub (M2 per-field overflow tracking)
  assert.equal(checkSafe(`${prefixOverflow}; mkdir sub`), null);

  // Ordinary commands after overflow that do NOT create dirs (echo, non-d mktemp, dry-run, help) remain allowed
  assert.equal(checkSafe(`${prefixOverflow}; echo ok`), null);
  assert.equal(checkSafe(`${prefixOverflow}; mktemp`), null);
  assert.equal(checkSafe(`${prefixOverflow}; mktemp -du`), null);
  assert.equal(checkSafe(`${prefixOverflow}; mktemp -d --help`), null);

  // Subshell overflow does not poison the outer shell when no dir is created inside the subshell
  assert.equal(checkSafe(`(${prefixOverflow}; echo ok); mktemp -d ${fw(safeTmp)}/ok`), null);
  // But an overflow-sensitive mktemp -d inside the overflowed subshell IS refused
  assert.match(checkSafe(`(${prefixOverflow}; mktemp -d); echo done`) ?? "", /VibeSquad internal state/);

  // Exactly 16 reachable states (no overflow!) stays allowed when none target internal state
  const exact16 = Array.from({ length: 15 }, (_, i) => `false && export TMPDIR=${fw(safeTmp)}/u${i}`).join("; ") + "; mktemp -d";
  assert.equal(checkSafe(exact16), null);
});

test("Solid630 M1: overflow allows fixed literal absolute destinations while still failing closed on state-dependent ones", () => {
  const sHome = join(root, "h630-m1");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-630-m1");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const safeEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-630-m1" };
  const checkSafe = (command, cwd = repo) => hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command } }, { env: safeEnv });
  const checkMktemp = (command, cwd = repo) => mktempStateRefusal(command, { cwd, env: safeEnv });

  const tmpOverflow = Array.from({ length: 17 }, (_, i) => `false && export TMPDIR=/unused/${i}`).join("; ");
  const cwdOverflow = Array.from({ length: 17 }, (_, i) => `false && cd /unused/${i}`).join("; ");

  // Exact Solid630 M1 repro: fixed literal absolute mktemp -d after 17 conditional TMPDIR assignments
  assert.equal(checkMktemp("mktemp -d /tmp/vs-guard-review.XXXXXX"), null);
  assert.equal(checkMktemp(`${tmpOverflow}; mktemp -d /tmp/vs-guard-review.XXXXXX`), null);
  assert.equal(checkSafe(`${tmpOverflow}; mktemp -d /tmp/vs-guard-review.XXXXXX`), null);
  assert.equal(checkMktemp(`${tmpOverflow}; mktemp -d '/tmp/vs-guard-review.XXXXXX'`), null);
  assert.equal(checkMktemp(`${tmpOverflow}; mktemp -d "/tmp/vs-guard-review.XXXXXX"`), null);
  assert.equal(checkMktemp(`${cwdOverflow}; mktemp -d /tmp/vs-guard-review.XXXXXX`), null);
  assert.equal(checkMktemp(`${tmpOverflow}; mktemp -d -- /tmp/vs-guard-review.XXXXXX`), null);
  assert.equal(checkMktemp(`${tmpOverflow}; mktemp -d -p ${fw(safeTmp)} foo.XXXXXX`), null);
  assert.equal(checkMktemp(`${tmpOverflow}; mktemp -d --tmpdir=${fw(safeTmp)} foo.XXXXXX`), null);
  assert.equal(checkMktemp(`${tmpOverflow}; mktemp -d -p ${fw(safeTmp)}`), null);
  assert.equal(checkMktemp(`${tmpOverflow}; TMPDIR=${fw(safeTmp)} mktemp -d`), null);
  assert.equal(checkMktemp(`${tmpOverflow}; bash -c 'mktemp -d /tmp/vs-guard-review.XXXXXX'`), null);
  assert.equal(checkMktemp(`${tmpOverflow}; echo $(mktemp -d /tmp/vs-guard-review.XXXXXX)`), null);

  // Fixed literal absolute mktemp -d inside an overflowed subshell is also allowed
  assert.equal(checkSafe(`(${tmpOverflow}; mktemp -d ${fw(safeTmp)}/ok); echo done`), null);

  // Fixed literal absolute targets targeting ~/.vibesquad are STILL refused as internal state
  assert.match(checkMktemp(`${tmpOverflow}; mktemp -d ~/.vibesquad/x.XXXXXX`) ?? "", /VibeSquad internal state/);
  assert.match(checkMktemp(`${tmpOverflow}; mktemp -d ${fw(vsDir)}/x.XXXXXX`) ?? "", /VibeSquad internal state/);

  // State-dependent mktemp -d calls after overflow MUST still fail closed
  for (const cmd of [
    `${tmpOverflow}; mktemp -d`,
    `${tmpOverflow}; mktemp -d "$TMPDIR/x.XXXXXX"`,
    `${tmpOverflow}; mktemp -d "\${TMPDIR}/x.XXXXXX"`,
    `${tmpOverflow}; mktemp -d -t foo.XXXXXX`,
    `${tmpOverflow}; mktemp -d -t -p ${fw(safeTmp)} foo.XXXXXX`,
    `${tmpOverflow}; mktemp -d --tmpdir foo.XXXXXX`,
    `${tmpOverflow}; mktemp -d --tmpdir= foo.XXXXXX`,
    `${tmpOverflow}; mktemp -d -p '' foo.XXXXXX`,
    `${tmpOverflow}; mktemp -d -p "$TMPDIR" foo.XXXXXX`,
    `${cwdOverflow}; mktemp -d -p rel foo.XXXXXX`,
    `${cwdOverflow}; mktemp -d foo.XXXXXX`,
    `${cwdOverflow}; mktemp -d sub/foo.XXXXXX`,
    `${tmpOverflow}; mktemp -d /tmp/$(echo x).XXXXXX`,
    `${tmpOverflow}; TMPDIR="$TMPDIR" mktemp -d`,
    `${tmpOverflow}; bash -c "mktemp -d $TMPDIR/x.XXXXXX"`,
  ]) {
    assert.match(checkMktemp(cmd) ?? "", /could not be checked safely/, cmd);
  }
  assert.equal(analyzeDirsCreatedBy(`${tmpOverflow}; bash -c "$CMD"`, { cwd: repo, env: safeEnv, mktemp: "only" }).uncertain, "bash");

  const managedOk = join(sHome, ".cache", "vs-test-tmp", "ok-630");
  mkdirSync(managedOk, { recursive: true });
  // Other dir-creating commands: fixed literal absolute targets are not flagged as state-overflow
  assert.equal(checkSafe(`${tmpOverflow}; mkdir ${fw(managedOk)}/m-ok`), null);
  assert.equal(checkSafe(`${cwdOverflow}; mkdir -p ${fw(managedOk)}/m-ok2`), null);
  assert.equal(checkSafe(`${tmpOverflow}; git clone https://example.test/o/r.git ${fw(managedOk)}/clone-ok`), null);
  assert.equal(checkSafe(`${tmpOverflow}; git -C ${fw(managedOk)} clone https://example.test/o/r.git clone-ok2`), null);
  assert.equal(checkSafe(`${tmpOverflow}; cp -r src ${fw(managedOk)}/cp-new-ok`), null);
  assert.equal(checkSafe(`${tmpOverflow}; cp -r ${fw(repo)}/src ${fw(managedOk)}`), null);
  assert.equal(checkSafe(`${tmpOverflow}; new-item -ItemType Directory -Path ${fw(managedOk)}/ni-ok`), null);
  // Fixed literal target outside managed roots still gets ordinary R19 refusal, NOT state-overflow
  assert.match(checkSafe(`${tmpOverflow}; mkdir ${fw(systemTmp)}/vs-guard-loose-630`) ?? "", /outside the managed roots/);

  // Other dir-creating commands with env/cwd dependence after overflow MUST still fail closed
  // (use managed TMPDIR/cwd branches so all kept branches pass R19 and only state-overflow refuses it)
  const managedEnv = { ...safeEnv, TMPDIR: managedOk };
  const managedTmpOverflow = Array.from({ length: 17 }, (_, i) => `false && export TMPDIR=${fw(managedOk)}/u${i}`).join("; ");
  const managedCwdOverflow = Array.from({ length: 17 }, (_, i) => `false && cd ${fw(managedOk)}/u${i}`).join("; ");
  const checkManaged = (command, cwd = repo) => hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command } }, { env: managedEnv });
  for (const cmd of [
    `${managedTmpOverflow}; mkdir "$TMPDIR/sub"`,
    `${managedCwdOverflow}; mkdir sub`,
    `${managedCwdOverflow}; git clone https://example.test/o/r.git`,
    `${managedCwdOverflow}; git clone https://example.test/o/r.git dest`,
    `${managedCwdOverflow}; git -C rel clone https://example.test/o/r.git dest`,
    `${managedTmpOverflow}; git -C "$TMPDIR" clone https://example.test/o/r.git dest`,
    `${managedCwdOverflow}; cp -r src ${fw(managedOk)}`,
    `${managedCwdOverflow}; cp -r src dest`,
    `${managedCwdOverflow}; new-item -ItemType Directory -Path rel`,
    `${managedTmpOverflow}; new-item -ItemType Directory -Path "$TMPDIR/ni"`,
  ]) {
    assert.match(checkManaged(cmd) ?? "", /could not be checked safely/, cmd);
  }
});

test("Solid632 M1/M2: safe --suffix after overflow and per-field overflow tracking", () => {
  const sHome = join(root, "h632-m1-m2");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-632");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const safeEnv = { HOME: sHome, TMPDIR: safeTmp, SFX: ".log", VS_AGENT_ID: "rn-632" };
  const unsetEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-632" };
  const checkMktemp = (command, { cwd = repo, env = safeEnv } = {}) => mktempStateRefusal(command, { cwd, env });
  const checkSafe = (command, { cwd = repo, env = safeEnv } = {}) => hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command } }, { env });

  const tmpOverflow = Array.from({ length: 17 }, (_, i) => `false && export TMPDIR=/unused/${i}`).join("; ");
  const cwdOverflow = Array.from({ length: 17 }, (_, i) => `false && cd /unused/${i}`).join("; ");
  const vsHomeOverflow = Array.from({ length: 17 }, (_, i) => `false && export VIBESQUAD_HOME=/unused/${i}`).join("; ");

  // M1: --suffix="$SFX" with a fixed absolute template is allowed after overflow (SFX set or unset)
  for (const cmd of [
    `${tmpOverflow}; mktemp -d /tmp/vs-guard-review.XXXXXX --suffix="$SFX"`,
    `${tmpOverflow}; mktemp -d --suffix="$SFX" /tmp/vs-guard-review.XXXXXX`,
    `${tmpOverflow}; mktemp -d --suffix "$SFX" /tmp/vs-guard-review.XXXXXX`,
    `${cwdOverflow}; mktemp -d /tmp/vs-guard-review.XXXXXX --suffix="$SFX"`,
  ]) {
    assert.equal(checkMktemp(cmd, { env: safeEnv }), null, cmd);
    assert.equal(checkMktemp(cmd, { env: unsetEnv }), null, cmd);
  }
  // M1: --suffix="$SFX" does NOT weaken refusal when template or -p/--tmpdir is dynamic, relative, or implicit TMPDIR
  for (const cmd of [
    `${tmpOverflow}; mktemp -d --suffix="$SFX"`,
    `${tmpOverflow}; mktemp -d --suffix="$SFX" "$TMPDIR/x.XXXXXX"`,
    `${tmpOverflow}; mktemp -d --suffix="$SFX" -p "$TMPDIR" foo.XXXXXX`,
    `${tmpOverflow}; mktemp -d --suffix="$SFX" --tmpdir="$TMPDIR" foo.XXXXXX`,
    `${tmpOverflow}; mktemp -d --suffix="$SFX" -t foo.XXXXXX`,
    `${cwdOverflow}; mktemp -d --suffix="$SFX" foo.XXXXXX`,
    `${tmpOverflow}; mktemp -d --suffix $SFX /tmp/vs-guard-review.XXXXXX`,
  ]) {
    assert.match(checkMktemp(cmd, { env: unsetEnv }) ?? "", /could not be checked safely/, cmd);
  }
  // M1: inner command substitution in --suffix is still checked
  assert.match(checkMktemp(`${tmpOverflow}; mktemp -d --suffix="$(mktemp -d)" /tmp/vs-guard-review.XXXXXX`) ?? "", /could not be checked safely/);
  // M1: fixed absolute template inside ~/.vibesquad with --suffix="$SFX" is still refused as internal state
  assert.match(checkMktemp(`${tmpOverflow}; mktemp -d ~/.vibesquad/x.XXXXXX --suffix="$SFX"`) ?? "", /VibeSquad internal state/);

  // M2: unconditional TMPDIR assignment clears TMPDIR overflow
  assert.equal(checkMktemp(`${tmpOverflow}; export TMPDIR=/tmp; mktemp -d`), null);
  assert.equal(checkMktemp(`${tmpOverflow}; TMPDIR=/tmp; mktemp -d`), null);
  assert.equal(checkMktemp(`${tmpOverflow}; export TMPDIR=${fw(safeTmp)}; mktemp -d`), null);
  assert.equal(checkMktemp(`${tmpOverflow}; unset TMPDIR; mktemp -d`), null);
  assert.equal(checkMktemp(`${tmpOverflow}; export TMPDIR=/tmp; echo $(mktemp -d)`), null);
  assert.equal(checkMktemp(`${tmpOverflow}; bash -c 'export TMPDIR=/tmp; mktemp -d'`), null);
  assert.equal(checkMktemp(`${tmpOverflow}; export TMPDIR=/tmp && mktemp -d`), null);
  // M2: without clearing TMPDIR, or if clearing is conditional, TMPDIR overflow still refuses
  assert.match(checkMktemp(`${tmpOverflow}; mktemp -d`) ?? "", /could not be checked safely/);
  assert.match(checkMktemp(`${tmpOverflow}; false && export TMPDIR=/tmp; mktemp -d`) ?? "", /could not be checked safely/);
  assert.match(checkMktemp(`${tmpOverflow}; export TMPDIR="$TMPDIR"; mktemp -d`) ?? "", /could not be checked safely/);
  // M2: unconditional TMPDIR assignment pointing at ~/.vibesquad still refuses as internal state
  assert.match(checkMktemp(`${tmpOverflow}; export TMPDIR=${fw(vsDir)}; mktemp -d`) ?? "", /VibeSquad internal state/);

  // M2: unconditional literal cd clears cwd overflow
  assert.equal(checkMktemp(`${cwdOverflow}; cd /tmp; mktemp -d foo.XXXXXX`), null);
  assert.equal(checkMktemp(`${cwdOverflow}; cd /tmp && mktemp -d foo.XXXXXX`), null);
  // M2: without cd /tmp, or if cd is conditional or nonexistent, cwd overflow still refuses
  assert.match(checkMktemp(`${cwdOverflow}; mktemp -d foo.XXXXXX`) ?? "", /could not be checked safely/);
  assert.match(checkMktemp(`${cwdOverflow}; false && cd /tmp; mktemp -d foo.XXXXXX`) ?? "", /could not be checked safely/);
  assert.match(checkMktemp(`${cwdOverflow}; cd /nonexistent-dir-vs-guard-632; mktemp -d foo.XXXXXX`) ?? "", /could not be checked safely/);

  // M2: orthogonal overflow dimensions do not interfere or mask each other
  assert.equal(checkMktemp(`${tmpOverflow}; mktemp -d foo.XXXXXX`), null);
  assert.match(checkMktemp(`${cwdOverflow}; export TMPDIR=/tmp; mktemp -d foo.XXXXXX`) ?? "", /could not be checked safely/);
  assert.match(checkMktemp(`${tmpOverflow}; cd /tmp; mktemp -d`) ?? "", /could not be checked safely/);
  assert.match(checkMktemp(`${vsHomeOverflow}; export TMPDIR=/tmp; mktemp -d`) ?? "", /could not be checked safely/);
  assert.match(checkSafe(`${vsHomeOverflow}; export TMPDIR=/tmp; mktemp -d /tmp/vs-guard-632.XXXXXX`) ?? "", /could not be checked safely/);
});

test("Solid635 H1: mktempStateRefusal catches shell word-assembly obfuscations without raw regex pre-check", () => {
  const sHome = join(root, "h635-h1");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-635-h1");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const hEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-635-h1", VS_ROLE: "worker" };
  const checkMktemp = (command, cwd = repo) => mktempStateRefusal(command, { cwd, env: hEnv });
  const checkHook = (command, cwd = repo) => hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command } }, { env: hEnv });
  const checkAcp = (command, cwd = repo) => acpGateRefusal(command, { cwd, env: hEnv });

  for (const cmd of [
    'mk""temp -d "$HOME/.vibesquad/x.XXXXXX"',
    'mk\\temp -d "$HOME/.vibesquad/x.XXXXXX"',
    "'mk'temp -d \"$HOME/.vibesquad/x.XXXXXX\"",
    "m''k\"\"\\temp -d \"$HOME/.vibesquad/x.XXXXXX\"",
    `bash -c 'mk""temp -d "$HOME/.vibesquad/x.XXXXXX"'`,
    `ba""sh -c 'mk\\temp -d "$HOME/.vibesquad/x.XXXXXX"'`,
    'echo $(mk""temp -d "$HOME/.vibesquad/x.XXXXXX")',
    `mk""temp -d ${fw(vsDir)}/x.XXXXXX`,
  ]) {
    assert.match(checkMktemp(cmd) ?? "", /VibeSquad internal state/, `mktempStateRefusal: ${cmd}`);
    assert.match(checkHook(cmd) ?? "", /VibeSquad internal state/, `hookRuleRefusal: ${cmd}`);
    assert.match(checkAcp(cmd) ?? "", /VibeSquad internal state/, `acpGateRefusal: ${cmd}`);
  }

  // Obfuscated mktemp outside internal state and non-mktemp commands remain allowed
  assert.equal(checkMktemp('mk""temp -d /tmp/vs-guard-635-ok.XXXXXX'), null);
  assert.equal(checkHook('mk""temp -d /tmp/vs-guard-635-ok.XXXXXX'), null);
  assert.equal(checkAcp('mk""temp -d /tmp/vs-guard-635-ok.XXXXXX'), null);
  assert.equal(checkMktemp('echo "mktemp"'), null);
  const tmpOverflow = Array.from({ length: 17 }, (_, i) => `false && export TMPDIR=/unused/${i}`).join("; ");
  assert.equal(checkMktemp(`${tmpOverflow}; echo ok`), null);
  assert.equal(checkMktemp(`${tmpOverflow}; mkdir sub`), null);
});

test("Solid635 H2: cd distinguishes logical pwd (default/-L) from physical cwd (operands and -P)", { skip: process.platform === "win32" }, () => {
  const sHome = join(root, "h635-h2");
  const vsDir = join(sHome, ".vibesquad");
  const vsSub = join(vsDir, "sub");
  const vsDeep = join(vsSub, "deep");
  const vsSibling = join(vsDir, "sibling");
  const safeDir = join(root, "safe-635-h2");
  mkdirSync(vsDeep, { recursive: true });
  mkdirSync(vsSibling, { recursive: true });
  mkdirSync(safeDir, { recursive: true });
  const lnkDeep = join(safeDir, "lnk-deep");
  const lnkSub = join(safeDir, "lnk-sub");
  symlinkSync(vsDeep, lnkDeep);
  symlinkSync(vsSub, lnkSub);
  const hEnv = { HOME: sHome, TMPDIR: safeDir, VS_AGENT_ID: "rn-635-h2" };
  const check = (command, cwd = repo) => mktempStateRefusal(command, { cwd, env: hEnv });

  // (a) Default logical cd (-L) collapses symlink/.. lexically to parent of symlink (<safeDir>), NOT parent of target (<vsSub>)
  assert.equal(check(`cd ${fw(lnkDeep)}/.. && mktemp -d x.XXXXXX`), null);
  assert.equal(check(`cd -L ${fw(lnkDeep)}/.. && mktemp -d x.XXXXXX`), null);
  assert.equal(check(`cd -PL ${fw(lnkDeep)}/.. && mktemp -d x.XXXXXX`), null);
  assert.deepEqual(dirsCreatedBy(`cd ${fw(lnkDeep)}/.. && mktemp -d x.XXXXXX`, { cwd: repo, env: hEnv }), [join(safeDir, "x.XXXXXX")]);
  assert.equal(check(`cd ${fw(lnkDeep)} && cd .. && mktemp -d x.XXXXXX`), null);
  assert.equal(check(`cd ${fw(lnkDeep)} && bash -c 'cd .. && mktemp -d x.XXXXXX'`), null);

  // Explicit cd -P resolves symlink before .. (enters <vsSub>) -> MUST refuse
  assert.match(check(`cd -P ${fw(lnkDeep)}/.. && mktemp -d x.XXXXXX`) ?? "", /VibeSquad internal state/);
  assert.match(check(`cd -LP ${fw(lnkDeep)}/.. && mktemp -d x.XXXXXX`) ?? "", /VibeSquad internal state/);
  assert.match(check(`cd ${fw(lnkDeep)} && cd -P .. && mktemp -d x.XXXXXX`) ?? "", /VibeSquad internal state/);

  // (b) Relative operands (mktemp/mkdir) resolve .. against physical cwd (kernel semantics)
  assert.match(check(`cd ${fw(lnkSub)} && mktemp -d ../x.XXXXXX`) ?? "", /VibeSquad internal state/);
  assert.match(check(`cd ${fw(lnkSub)} && mktemp -d ../sibling/x.XXXXXX`) ?? "", /VibeSquad internal state/);
  assert.match(check(`cd ${fw(lnkSub)} && bash -c 'mktemp -d ../x.XXXXXX'`) ?? "", /VibeSquad internal state/);
  assert.deepEqual(
    dirsCreatedBy(`cd ${fw(lnkSub)} && mktemp -d ../x.XXXXXX`, { cwd: repo, env: hEnv }),
    [`${vsSub}/../x.XXXXXX`],
  );
  assert.deepEqual(
    dirsCreatedBy(`cd ${fw(lnkSub)} && mkdir ../x`, { cwd: repo, env: hEnv }),
    [`${vsSub}/../x`],
  );
});

test("Solid635 M1: mktemp --suffix containing a path separator is rejected by mktemp and not falsely refused", () => {
  const sHome = join(root, "h635-m1");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-635-m1");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const badSfx = `/../../${vsDir}/x`;
  const hEnv = { HOME: sHome, TMPDIR: safeTmp, BAD_SFX: badSfx, VS_AGENT_ID: "rn-635-m1" };
  const check = (command, envObj = hEnv) => mktempStateRefusal(command, { cwd: repo, env: envObj });

  for (const cmd of [
    `mktemp -d /tmp/vs-guard-review.XXXXXX --suffix=${badSfx}`,
    `mktemp -d /tmp/vs-guard-review.XXXXXX --suffix ${badSfx}`,
    `mktemp -d --suffix=${badSfx} /tmp/vs-guard-review.XXXXXX`,
    'mktemp -d /tmp/vs-guard-review.XXXXXX --suffix="$BAD_SFX"',
    "mktemp -d /tmp/vs-guard-review.XXXXXX --suffix=/a",
  ]) {
    assert.equal(check(cmd), null, cmd);
    assert.deepEqual(dirsCreatedBy(cmd, { cwd: repo, env: hEnv }), [], cmd);
  }

  // Valid suffixes without path separators still behave normally
  assert.deepEqual(
    dirsCreatedBy("mktemp -d /tmp/vs-guard-review.XXXXXX --suffix=.log", { cwd: repo, env: hEnv }),
    ["/tmp/vs-guard-review.XXXXXX.log"],
  );
  assert.match(check("mktemp -d ~/.vibesquad/x.XXXXXX --suffix=.log") ?? "", /VibeSquad internal state/);
});

test("Solid638 H1: analyzeDirsCreatedBy fails closed when recursion depth limit is exceeded", () => {
  const sHome = join(root, "h638-h1");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-638-h1");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const hEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-638-h1", VS_ROLE: "worker" };
  const checkMktemp = (command, cwd = repo) => mktempStateRefusal(command, { cwd, env: hEnv });
  const checkHook = (command, cwd = repo) => hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command } }, { env: hEnv });
  const checkAcp = (command, cwd = repo) => acpGateRefusal(command, { cwd, env: hEnv });

  // Build 4-level nested bash -c (hits depth > 3 limit)
  const nestBash = (inner, levels) => {
    let cmd = inner;
    for (let i = 0; i < levels; i++) {
      cmd = `bash -c '${cmd.replace(/'/g, `'\\''`)}'`;
    }
    return cmd;
  };
  const deepMktemp = nestBash(`mktemp -d ${fw(vsDir)}/deep.XXXXXX`, 4);
  const deepEcho = nestBash("echo ok", 4);
  const shallowMktempOk = nestBash("mktemp -d /tmp/vs-guard-638-ok.XXXXXX", 3);
  const shallowMktempBad = nestBash(`mktemp -d ${fw(vsDir)}/shallow.XXXXXX`, 3);
  const deepSub = "echo $(echo $(echo $(echo $(echo ok))))";

  // Beyond depth 3: analyzer returns uncertain, and guards fail closed
  const deepRes = analyzeDirsCreatedBy(deepMktemp, { cwd: repo, env: hEnv, mktemp: "only" });
  assert.ok(deepRes.uncertain, "depth > 3 must set uncertain");
  assert.match(checkMktemp(deepMktemp) ?? "", /could not be checked safely/);
  assert.match(checkHook(deepMktemp) ?? "", /could not be checked safely/);
  assert.match(checkAcp(deepMktemp) ?? "", /could not be checked safely/);
  assert.match(checkMktemp(deepEcho) ?? "", /could not be checked safely/);
  assert.equal(checkMktemp(deepSub), null);
  assert.equal(checkHook(deepSub), null);

  // Depth 3 and ordinary non-nested commands remain analyzed normally
  assert.equal(checkMktemp(shallowMktempOk), null);
  assert.equal(checkHook(shallowMktempOk), null);
  assert.match(checkMktemp(shallowMktempBad) ?? "", /VibeSquad internal state/);
  assert.equal(checkMktemp("echo ok"), null);
  assert.equal(checkMktemp("bash -c 'echo ok'"), null);
});

test("Solid638 H2: writeGuardRefusal shares source-guard write/edit tool aliases and path fields", () => {
  const sHome = join(root, "h638-h2");
  const vsDir = join(sHome, ".vibesquad");
  const vsTarget = join(vsDir, "server.json");
  const safeFile = join(repo, "safe.txt");
  mkdirSync(vsDir, { recursive: true });
  const wEnv = { HOME: sHome, TMPDIR: tmp, VS_AGENT_ID: "rn-638-h2", VS_ROLE: "worker" };

  // Recognized edit/delete/move aliases must be checked against internal state
  for (const [label, tool] of [
    ["search_replace path", { tool_name: "search_replace", tool_input: { path: vsTarget } }],
    ["str_replace file_path", { tool_name: "str_replace", tool_input: { file_path: vsTarget } }],
    ["create_file target_file", { tool_name: "create_file", tool_input: { target_file: vsTarget } }],
    ["create_file filename", { tool_name: "create_file", tool_input: { filename: vsTarget } }],
    ["create_file rawInput fileName", { name: "create_file", rawInput: { fileName: vsTarget } }],
    ["title-only str_replace", { title: "str_replace", rawInput: { path: vsTarget } }],
    ["delete_file path", { tool_name: "delete_file", tool_input: { path: vsTarget } }],
    ["remove_file path", { tool_name: "remove_file", tool_input: { path: vsTarget } }],
    ["move new_path into vs", { tool_name: "move", tool_input: { old_path: safeFile, new_path: vsTarget } }],
    ["move source from vs", { tool_name: "move", tool_input: { source: vsTarget, destination: safeFile } }],
    ["apply_patch with command patch text", { tool_name: "apply_patch", tool_input: { command: `*** Update File: ${vsTarget}\n` } }],
    ["explicit kind search_replace", { kind: "search_replace", rawInput: { path: vsTarget } }],
  ]) {
    assert.match(writeGuardRefusal(tool, { cwd: repo, env: wEnv }) ?? "", /VibeSquad internal state/, label);
  }

  // Allowed: same aliases outside internal state, or explicit read kind
  assert.equal(writeGuardRefusal({ tool_name: "search_replace", tool_input: { path: safeFile } }, { cwd: repo, env: wEnv }), null);
  assert.equal(writeGuardRefusal({ tool_name: "str_replace", tool_input: { target_file: safeFile } }, { cwd: repo, env: wEnv }), null);
  assert.equal(writeGuardRefusal({ tool_name: "create_file", tool_input: { filename: safeFile } }, { cwd: repo, env: wEnv }), null);
  assert.equal(writeGuardRefusal({ tool_name: "move", tool_input: { old_path: safeFile, new_path: join(repo, "moved.txt") } }, { cwd: repo, env: wEnv }), null);
  assert.equal(writeGuardRefusal({ kind: "read", name: "search_replace", rawInput: { path: vsTarget } }, { cwd: repo, env: wEnv }), null);
  assert.equal(writeGuardRefusal({ kind: "read", name: "str_replace", rawInput: { path: vsTarget } }, { cwd: repo, env: wEnv }), null);
});

test("Solid638 M1: literal --suffix with path separator does not trigger state-overflow refusal", () => {
  const sHome = join(root, "h638-m1");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-638-m1");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const hEnv = { HOME: sHome, TMPDIR: safeTmp, BAD_SFX: "/a", VS_AGENT_ID: "rn-638-m1" };
  const check = (command, envObj = hEnv) => mktempStateRefusal(command, { cwd: repo, env: envObj });
  const tmpOverflow = Array.from({ length: 17 }, (_, i) => `false && export TMPDIR=/unused/${i}`).join("; ");
  const cwdOverflow = Array.from({ length: 17 }, (_, i) => `false && cd /unused/${i}`).join("; ");
  const vsHomeOverflow = Array.from({ length: 17 }, (_, i) => `false && export VIBESQUAD_HOME=/unused/${i}`).join("; ");

  // Literal --suffix containing '/' is rejected by GNU mktemp before creating anything
  for (const cmd of [
    `${tmpOverflow}; mktemp -d --suffix=/a`,
    `${tmpOverflow}; mktemp -d --suffix /a`,
    `${tmpOverflow}; mktemp -d --suffix="a/b"`,
    `${tmpOverflow}; mktemp -d --suffix='a/b'`,
    `${cwdOverflow}; mktemp -d --suffix=/a rel.XXXXXX`,
    `${vsHomeOverflow}; mktemp -d --suffix=/a`,
    `${tmpOverflow}; mktemp -d --suffix="$BAD_SFX" --suffix=/a`,
  ]) {
    assert.equal(check(cmd), null, cmd);
    assert.deepEqual(dirsCreatedBy(cmd, { cwd: repo, env: hEnv }), [], cmd);
  }

  // On win32, literal backslash is also a path separator
  if (process.platform === "win32") {
    assert.equal(check(`${tmpOverflow}; mktemp -d --suffix="a\\b"`), null);
    assert.equal(check(`${tmpOverflow}; mktemp -d --suffix "a\\b"`), null);
  }

  // Dynamic --suffix (with expansion) or overridden valid last --suffix still refuses after overflow
  for (const cmd of [
    `${tmpOverflow}; mktemp -d --suffix="$BAD_SFX"`,
    `${tmpOverflow}; mktemp -d --suffix="$BAD_SFX/x"`,
    `${tmpOverflow}; mktemp -d --suffix=/a --suffix=.log`,
  ]) {
    assert.match(check(cmd) ?? "", /could not be checked safely/, cmd);
  }
});

test("Solid641 H1: parseMktempArgs supports GNU getopt_long unambiguous abbreviated long options", () => {
  const sHome = join(root, "h641-h1");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-641-h1");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const hEnv = { HOME: sHome, TMPDIR: safeTmp, SFX: ".log", VS_AGENT_ID: "rn-641-h1" };
  const checkMktemp = (command, cwd = repo) => mktempStateRefusal(command, { cwd, env: hEnv });
  const checkHook = (command, cwd = repo) => hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command } }, { env: hEnv });
  const tmpOverflow = Array.from({ length: 17 }, (_, i) => `false && export TMPDIR=/unused/${i}`).join("; ");

  // Unambiguous prefixes targeting ~/.vibesquad internal state must be refused
  for (const cmd of [
    'mktemp --dir "$HOME/.vibesquad/x.XXXXXX"',
    'mktemp --di "$HOME/.vibesquad/x.XXXXXX"',
    'mktemp -d --tm="$HOME/.vibesquad"',
    'mktemp -d --t="$HOME/.vibesquad"',
    'mktemp -d --tmp "$HOME/.vibesquad"',
    'mktemp -d --tmp "$HOME/.vibesquad" foo.XXXXXX',
    'mktemp -d --q "$HOME/.vibesquad/x.XXXXXX"',
    'mktemp -d --s=.log "$HOME/.vibesquad/x.XXXXXX"',
    'mktemp -d --su .log "$HOME/.vibesquad/x.XXXXXX"',
    'mktemp -d --d "$HOME/.vibesquad/x.XXXXXX"', // ambiguous --d is not --dry-run
  ]) {
    assert.match(checkMktemp(cmd) ?? "", /VibeSquad internal state/, `mktempStateRefusal: ${cmd}`);
    assert.match(checkHook(cmd) ?? "", /VibeSquad internal state/, `hookRuleRefusal: ${cmd}`);
  }

  // Dry-run, help, and version unambiguous prefixes are allowed
  for (const cmd of [
    'mktemp --dr -d "$HOME/.vibesquad/x.XXXXXX"',
    'mktemp --dry -d "$HOME/.vibesquad/x.XXXXXX"',
    'mktemp -d --h "$HOME/.vibesquad/x.XXXXXX"',
    'mktemp -d --v "$HOME/.vibesquad/x.XXXXXX"',
  ]) {
    assert.equal(checkMktemp(cmd), null, `mktempStateRefusal: ${cmd}`);
    assert.equal(checkHook(cmd), null, `hookRuleRefusal: ${cmd}`);
  }

  // Ambiguous --d without -d matches neither --directory nor --dry-run
  assert.deepEqual(dirsCreatedBy('mktemp --d "$HOME/.vibesquad/x.XXXXXX"', { cwd: repo, env: hEnv }), []);
  assert.equal(checkMktemp('mktemp --d "$HOME/.vibesquad/x.XXXXXX"'), null);

  // Abbreviated --suffix works with safe-$SFX and literal separator after overflow
  assert.equal(checkMktemp(`${tmpOverflow}; mktemp -d --suf="$SFX" /tmp/ok-641.XXXXXX`), null);
  assert.equal(checkMktemp(`${tmpOverflow}; mktemp -d --suf=/a`), null);
  assert.deepEqual(dirsCreatedBy(`${tmpOverflow}; mktemp -d --suf=/a`, { cwd: repo, env: hEnv }), []);

  // Safe targets with abbreviated options remain allowed
  assert.equal(checkMktemp(`mktemp --dir ${fw(safeTmp)}/x.XXXXXX`), null);
  assert.equal(checkMktemp(`mktemp -d --tm="${fw(safeTmp)}"`), null);
  assert.equal(checkMktemp(`mktemp -d --tmp "${fw(safeTmp)}"`), null);
});

test("Solid641 M1: harmless nested echo/true substitutions past depth 3 pass while dir-creators/wrappers/dynamic fail closed", () => {
  const sHome = join(root, "h641-m1");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-641-m1");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const hEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-641-m1", VS_ROLE: "worker" };
  const checkMktemp = (command, cwd = repo) => mktempStateRefusal(command, { cwd, env: hEnv });
  const checkHook = (command, cwd = repo) => hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command } }, { env: hEnv });

  // Harmless 4+ nested substitutions containing only benign commands return null / uncertain: null
  for (const cmd of [
    "echo $(echo $(echo $(echo $(true))))",
    "echo $(echo $(echo $(echo $(echo $(true)))))",
    "echo $(echo $(echo $(echo $(echo ok))))",
    'echo $(echo $(echo $(echo $(printf "%s" ok; true; false))))',
    "echo $(echo $(echo $(echo $(echo ok >/dev/null))))",
  ]) {
    assert.deepEqual(analyzeDirsCreatedBy(cmd, { cwd: repo, env: hEnv, mktemp: "only" }), { dirs: [], uncertain: null }, cmd);
    assert.equal(checkMktemp(cmd), null, `mktempStateRefusal: ${cmd}`);
    assert.equal(checkHook(cmd), null, `hookRuleRefusal: ${cmd}`);
  }

  // Dangerous, obfuscated, wrapper, or dynamic snippets past depth 3 still fail closed with depth-limit
  for (const cmd of [
    `echo $(echo $(echo $(echo $(mktemp -d ${fw(vsDir)}/x.XXXXXX))))`,
    `echo $(echo $(echo $(echo $(mk""temp -d ${fw(vsDir)}/x.XXXXXX))))`,
    "echo $(echo $(echo $(echo $(ba\\sh -c 'echo ok'))))",
    "echo $(echo $(echo $(echo $(bash -c 'echo ok'))))",
    "echo $(echo $(echo $(echo $($CMD))))",
    "echo $(echo $(echo $(echo $(echo $X))))",
    "echo $(echo $(echo $(echo $(`true`))))",
    "echo $(echo $(echo $(echo $(echo ok; mktemp -d /tmp/x))))",
    "echo $(echo $(echo $(echo $(echo $((1+1))))))",
    "echo $(echo $(echo $(echo $(printf -v TMPDIR ~/.vibesquad))))",
  ]) {
    const res = analyzeDirsCreatedBy(cmd, { cwd: repo, env: hEnv, mktemp: "only" });
    assert.equal(res.uncertain, "depth-limit", `expected depth-limit for: ${cmd}`);
    assert.match(checkMktemp(cmd) ?? "", /could not be checked safely/, `mktempStateRefusal: ${cmd}`);
    assert.match(checkHook(cmd) ?? "", /could not be checked safely/, `hookRuleRefusal: ${cmd}`);
  }
});

test("Solid644 H1: mktemp -d fails closed when destination cannot be resolved against curEnv", () => {
  const sHome = join(root, "h644-h1");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-644-h1");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const hEnv = { HOME: sHome, TMPDIR: safeTmp, SFX: ".log", VS_AGENT_ID: "rn-644-h1", VS_ROLE: "worker" };
  const checkMktemp = (command, envObj = hEnv, cwd = repo) => mktempStateRefusal(command, { cwd, env: envObj });
  const checkHook = (command, envObj = hEnv, cwd = repo) => hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command } }, { env: envObj });
  const checkAcp = (command, envObj = hEnv, cwd = repo) => acpGateRefusal(command, { cwd, env: envObj });

  // Unresolved mktemp -d destinations must fail closed with uncertain: 'unresolved-target'
  for (const cmd of [
    'mktemp -d "$UNKNOWN_VAR/x.XXXXXX"',
    'mktemp -d "$(other)/x"',
    'mktemp -d "$(echo /tmp)/x.XXXXXX"',
    'mktemp -d -p "$UNKNOWN_VAR"',
    'mktemp -d -p "$UNKNOWN_VAR" foo.XXXXXX',
    'mktemp -d -p"$UNKNOWN_VAR" foo.XXXXXX',
    'mktemp -d --tmpdir="$UNKNOWN_VAR"',
    'mktemp -d --tmpdir="$UNKNOWN_VAR" foo.XXXXXX',
    'mktemp -d --tmpdir "$UNKNOWN_VAR"',
    'mktemp -d -p "$UNKNOWN_VAR" /tmp/foo.XXXXXX',
    'TMPDIR="$UNKNOWN_VAR" mktemp -d',
    'TMPDIR="$(other)" mktemp -d',
    'export TMPDIR="$UNKNOWN_VAR"; mktemp -d',
    'TMPDIR="$UNKNOWN_VAR" mktemp -d -t foo.XXXXXX',
    'cd "$UNKNOWN_VAR" && mktemp -d foo.XXXXXX',
    `bash -c 'mktemp -d "$UNKNOWN_VAR/x.XXXXXX"'`,
    'echo $(mktemp -d "$UNKNOWN_VAR/x.XXXXXX")',
    'mktemp -d /tmp/ok-644.XXXXXX; mktemp -d "$UNKNOWN_VAR/x.XXXXXX"',
  ]) {
    const res = analyzeDirsCreatedBy(cmd, { cwd: repo, env: hEnv, mktemp: "only" });
    assert.equal(res.uncertain, "unresolved-target", `expected unresolved-target for: ${cmd}`);
    const refusal = checkMktemp(cmd) ?? "";
    assert.match(refusal, /could not be checked safely/, `mktempStateRefusal: ${cmd}`);
    assert.match(refusal, /R0 hard gates/, `mktempStateRefusal R0: ${cmd}`);
    assert.match(refusal, /secrets/, `mktempStateRefusal secrets: ${cmd}`);
    assert.match(refusal, /Tier A security review independence/, `mktempStateRefusal Tier A: ${cmd}`);
    assert.match(checkHook(cmd) ?? "", /could not be checked safely/, `hookRuleRefusal: ${cmd}`);
    assert.match(checkAcp(cmd) ?? "", /could not be checked safely/, `acpGateRefusal: ${cmd}`);
  }

  // $HOME/work/foo.XXXXXX is refused when HOME is unset, allowed when HOME is set in curEnv
  const noHomeEnv = { TMPDIR: safeTmp, VS_AGENT_ID: "rn-644-h1", VS_ROLE: "worker" };
  assert.equal(analyzeDirsCreatedBy('mktemp -d "$HOME/work/foo.XXXXXX"', { cwd: repo, env: noHomeEnv, mktemp: "only" }).uncertain, "unresolved-target");
  assert.match(checkMktemp('mktemp -d "$HOME/work/foo.XXXXXX"', noHomeEnv) ?? "", /could not be checked safely/);
  assert.equal(checkMktemp('mktemp -d "$HOME/work/foo.XXXXXX"', hEnv), null);

  // Ordinary resolved mktemp -d calls, dry-run/help/version, and rejected literal --suffix=/a remain allowed
  const unsetSfxEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-644-h1", VS_ROLE: "worker" };
  for (const cmd of [
    "mktemp -d",
    "mktemp -d /tmp/foo.XXXXXX",
    "mktemp -d -p /tmp",
    'mktemp -d "$HOME/work/foo.XXXXXX"',
    'mktemp -d --suffix="$SFX" /tmp/foo.XXXXXX',
    'mktemp -d --suffix="$UNKNOWN_SFX" /tmp/foo.XXXXXX',
    'export TMPDIR="$HOME/tmp"; mktemp -d',
    'export TMPDIR="$UNKNOWN_VAR"; export TMPDIR=/tmp; mktemp -d',
    'TMPDIR="$UNKNOWN_VAR" mktemp -d /tmp/foo.XXXXXX',
    'TMPDIR="$UNKNOWN_VAR" echo ok',
    'mktemp -d -u "$UNKNOWN_VAR/x.XXXXXX"',
    'mktemp -d --dry-run "$UNKNOWN_VAR/x.XXXXXX"',
    "mktemp -d --help",
    "mktemp -d --version",
    'mktemp -d --suffix=/a "$UNKNOWN_VAR/x.XXXXXX"',
  ]) {
    assert.equal(checkMktemp(cmd, unsetSfxEnv), null, `mktempStateRefusal: ${cmd}`);
    assert.equal(checkHook(cmd, unsetSfxEnv), null, `hookRuleRefusal: ${cmd}`);
    assert.equal(checkAcp(cmd, unsetSfxEnv), null, `acpGateRefusal: ${cmd}`);
  }
  assert.equal(checkMktemp('mktemp -d --suffix="$SFX" /tmp/foo.XXXXXX', hEnv), null);
});

test("Solid644 H2: writeGuardRefusal fails closed when write/edit/delete/move tool has no usable target path", () => {
  const sHome = join(root, "h644-h2");
  const wEnv = { HOME: sHome, TMPDIR: tmp, VS_AGENT_ID: "rn-644-h2", VS_ROLE: "worker" };
  for (const [label, tool] of [
    ["kind edit no rawInput", { kind: "edit" }],
    ["kind write content only", { kind: "write", rawInput: { content: "hello" } }],
    ["kind delete blank path", { kind: "delete", rawInput: { path: "   " } }],
    ["kind move empty", { kind: "move", rawInput: {} }],
    ["name edit_file empty", { name: "edit_file", rawInput: {} }],
    ["tool_name Write empty file_path", { tool_name: "Write", tool_input: { file_path: "" } }],
    ["tool_name apply_patch no headers", { tool_name: "apply_patch", tool_input: { patch: "not a patch" } }],
    ["tool_name search_replace empty", { tool_name: "search_replace", tool_input: {} }],
  ]) {
    const refusal = writeGuardRefusal(tool, { cwd: repo, env: wEnv }) ?? "";
    assert.match(refusal, /no target path could be verified/, label);
    assert.match(refusal, /R0 hard gates/, label);
    assert.match(refusal, /secrets/, label);
    assert.match(refusal, /Tier A security review independence/, label);
  }
  // Non-write tools and writes with a valid ordinary path remain allowed
  assert.equal(writeGuardRefusal({ kind: "read", rawInput: {} }, { cwd: repo, env: wEnv }), null);
  assert.equal(writeGuardRefusal({ kind: "edit", rawInput: { path: join(repo, "ok.txt") } }, { cwd: repo, env: wEnv }), null);
});

test("Solid647 H1: unknown cwd after cd does not skip command substitutions or nested shells", () => {
  const sHome = join(root, "h647-h1");
  const wEnv = { HOME: sHome, TMPDIR: tmp, VS_AGENT_ID: "rn-647-h1", VS_ROLE: "worker" };
  const vsTarget = fw(join(sHome, ".vibesquad", "x.XXXXXX"));
  const checkMktemp = (cmd) => mktempStateRefusal(cmd, { cwd: repo, env: wEnv });
  const checkHook = (cmd) => hookRuleRefusal({ tool_name: "Bash", cwd: repo, tool_input: { command: cmd } }, { env: wEnv });
  const checkAcp = (cmd) => acpGateRefusal(cmd, { cwd: repo, env: wEnv });

  // Relative mktemp -d directly, inside $(...), inside nested shells, or via prefix assignment must fail closed
  for (const cmd of [
    'cd "$UNKNOWN"; mktemp -d foo.XXXXXX',
    'cd "$UNKNOWN"; $(mktemp -d foo.XXXXXX)',
    'cd "$UNKNOWN"; bash -c \'mktemp -d foo.XXXXXX\'',
    'cd "$UNKNOWN" && sh -c \'mktemp -d foo.XXXXXX\'',
    'cd "$UNKNOWN"; foo=$(mktemp -d foo.XXXXXX)',
    'cd "$(echo /somewhere)"; $(mktemp -d foo.XXXXXX)',
    'cd "$UNKNOWN"; bash -c \'echo "$(mktemp -d foo.XXXXXX)"\'',
  ]) {
    const res = analyzeDirsCreatedBy(cmd, { cwd: repo, env: wEnv, mktemp: "only" });
    assert.ok(res.uncertain, `expected uncertain for: ${cmd}`);
    assert.match(checkMktemp(cmd) ?? "", /could not be checked safely/, `mktempStateRefusal: ${cmd}`);
    assert.match(checkHook(cmd) ?? "", /could not be checked safely/, `hookRuleRefusal: ${cmd}`);
    assert.match(checkAcp(cmd) ?? "", /could not be checked safely/, `acpGateRefusal: ${cmd}`);
  }

  // Dynamic nested shell command under unknown cwd must fail closed
  const dynShell = 'cd "$UNKNOWN"; bash -c "$DYN_CMD"';
  assert.ok(analyzeDirsCreatedBy(dynShell, { cwd: repo, env: wEnv, mktemp: "only" }).uncertain);
  assert.match(checkMktemp(dynShell) ?? "", /could not be checked safely/, dynShell);

  // Absolute protected mktemp -d inside $(...) or bash -c under unknown cwd must be caught as vibesquad-state
  for (const cmd of [
    'cd "$UNKNOWN"; $(mktemp -d "$HOME/.vibesquad/x.XXXXXX")',
    'cd "$UNKNOWN"; bash -c \'mktemp -d "$HOME/.vibesquad/x.XXXXXX"\'',
    `cd "$UNKNOWN"; $(mktemp -d ${vsTarget})`,
    `cd "$UNKNOWN"; bash -c 'mktemp -d ${vsTarget}'`,
  ]) {
    const res = analyzeDirsCreatedBy(cmd, { cwd: repo, env: wEnv, mktemp: "only" });
    assert.ok(res.dirs.some((p) => isVibesquadInternalPath(p, { env: wEnv })), `expected protected dir in ${cmd}: ${JSON.stringify(res)}`);
    assert.match(checkMktemp(cmd) ?? "", /internal state/, `mktempStateRefusal: ${cmd}`);
    assert.match(checkHook(cmd) ?? "", /internal state/, `hookRuleRefusal: ${cmd}`);
    assert.match(checkAcp(cmd) ?? "", /internal state/, `acpGateRefusal: ${cmd}`);
  }

  // Non-mktemp relative dir creation inside $(...) or bash -c under unknown cwd also reports uncertain
  for (const cmd of [
    'cd "$UNKNOWN"; $(mkdir foo)',
    'cd "$UNKNOWN"; bash -c \'mkdir foo\'',
  ]) {
    assert.ok(analyzeDirsCreatedBy(cmd, { cwd: repo, env: wEnv }).uncertain, `expected uncertain for: ${cmd}`);
  }

  // Fixed literal safe absolute mktemp -d and harmless commands under unknown cwd remain allowed
  const safeDir = fw(join(repo, "foo"));
  for (const cmd of [
    'cd "$UNKNOWN"; $(mktemp -d /tmp/foo.XXXXXX)',
    'cd "$UNKNOWN"; bash -c \'mktemp -d /tmp/foo.XXXXXX\'',
    'cd "$UNKNOWN"; $(echo hi)',
    'cd "$UNKNOWN"; bash -c \'echo hi\'',
    'cd "$UNKNOWN"; bash -c \'cd /tmp && mktemp -d foo.XXXXXX\'',
    `cd "$UNKNOWN"; $(mkdir ${safeDir})`,
  ]) {
    assert.equal(checkMktemp(cmd), null, `mktempStateRefusal should allow: ${cmd}`);
    assert.equal(checkHook(cmd), null, `hookRuleRefusal should allow: ${cmd}`);
    assert.equal(checkAcp(cmd), null, `acpGateRefusal should allow: ${cmd}`);
  }
  assert.equal(analyzeDirsCreatedBy(`cd "$UNKNOWN"; $(mkdir ${safeDir})`, { cwd: repo, env: wEnv }).uncertain, null);
});

test("Solid647 H2: writeGuardRefusal requires both usable source and destination endpoints for move tools", () => {
  const sHome = join(root, "h647-h2");
  const wEnv = { HOME: sHome, TMPDIR: tmp, VS_AGENT_ID: "rn-647-h2", VS_ROLE: "worker" };
  const safeA = join(repo, "a.txt");
  const safeB = join(repo, "b.txt");
  const vsTarget = join(sHome, ".vibesquad", "profiles.json");

  // Single-endpoint, duplicate-side, blank-side, or single-location moves must fail closed with missing-target
  for (const [label, tool] of [
    ["only source", { kind: "move", rawInput: { source: safeA } }],
    ["only from", { kind: "move", rawInput: { from: safeA } }],
    ["only old_path", { kind: "move", rawInput: { old_path: safeA } }],
    ["only src", { kind: "move", rawInput: { src: safeA } }],
    ["only destination", { kind: "move", rawInput: { destination: safeB } }],
    ["only dest", { kind: "move", rawInput: { dest: safeB } }],
    ["only to", { kind: "move", rawInput: { to: safeB } }],
    ["only new_path", { kind: "move", rawInput: { new_path: safeB } }],
    ["only dest_path", { kind: "move", rawInput: { dest_path: safeB } }],
    ["only destPath", { kind: "move", rawInput: { destPath: safeB } }],
    ["only target", { kind: "move", rawInput: { target: safeB } }],
    ["two source aliases only", { kind: "move", rawInput: { source: safeA, from: safeB } }],
    ["two dest aliases only", { kind: "move", rawInput: { destination: safeA, to: safeB } }],
    ["blank destination", { kind: "move", rawInput: { source: safeA, destination: "   " } }],
    ["blank source", { kind: "move", rawInput: { source: "", destination: safeB } }],
    ["single generic path", { kind: "move", rawInput: { path: safeA } }],
    ["single location", { kind: "move", rawInput: {}, locations: [{ path: safeA }] }],
    ["duplicate locations", { kind: "move", rawInput: {}, locations: [{ path: safeA }, { path: safeA }] }],
    ["name alias only source", { name: "move", rawInput: { source: safeA } }],
    ["tool_name alias only dest", { tool_name: "move", tool_input: { destination: safeB } }],
  ]) {
    const refusal = writeGuardRefusal(tool, { cwd: repo, env: wEnv }) ?? "";
    assert.match(refusal, /no target path could be verified/, label);
  }

  // Both safe endpoints remain allowed
  for (const [label, tool] of [
    ["source + destination", { kind: "move", rawInput: { source: safeA, destination: safeB } }],
    ["from + to", { kind: "move", rawInput: { from: safeA, to: safeB } }],
    ["old_path + new_path", { kind: "move", rawInput: { old_path: safeA, new_path: safeB } }],
    ["src + dest_path", { kind: "move", rawInput: { src: safeA, dest_path: safeB } }],
    ["sourcePath + destPath", { kind: "move", rawInput: { sourcePath: safeA, destPath: safeB } }],
    ["two distinct locations", { kind: "move", rawInput: {}, locations: [{ path: safeA }, { path: safeB }] }],
  ]) {
    assert.equal(writeGuardRefusal(tool, { cwd: repo, env: wEnv }), null, label);
  }

  // Either endpoint protected -> refused with vibesquad-state
  for (const [label, tool] of [
    ["protected source + safe dest", { kind: "move", rawInput: { source: vsTarget, destination: safeB } }],
    ["safe source + protected dest", { kind: "move", rawInput: { source: safeA, destination: vsTarget } }],
    ["protected source only", { kind: "move", rawInput: { source: vsTarget } }],
    ["protected dest only", { kind: "move", rawInput: { destination: vsTarget } }],
    ["protected in locations", { kind: "move", rawInput: {}, locations: [{ path: safeA }, { path: vsTarget }] }],
  ]) {
    const refusal = writeGuardRefusal(tool, { cwd: repo, env: wEnv }) ?? "";
    assert.match(refusal, /internal state/, label);
  }
});

test("Solid649 H1: writeGuardRefusal preserves leading and trailing whitespace in path names", () => {
  if (process.platform === "win32") return;
  const sHome = join(root, "h649-h1");
  const wEnv = { HOME: sHome, TMPDIR: tmp, VS_AGENT_ID: "rn-649-h1", VS_ROLE: "worker" };
  const wt = join(sHome, ".vibesquad", "worktrees", "wt");
  const vsSecret = join(sHome, ".vibesquad", "profiles.json");
  mkdirSync(wt, { recursive: true });
  writeFileSync(vsSecret, "{}");
  const safeFile = join(wt, "note.txt");
  const trickyTrailingLink = join(wt, "note.txt ");
  const leadSafe = join(wt, "lead.txt");
  const trickyLeadingLink = join(wt, " lead.txt");
  writeFileSync(safeFile, "ok");
  writeFileSync(leadSafe, "ok");
  symlinkSync(vsSecret, trickyTrailingLink);
  symlinkSync(vsSecret, trickyLeadingLink);

  const worktreesTrailingSpace = join(sHome, ".vibesquad", "worktrees ");
  const safeA = join(repo, "a.txt");

  // Exact untrimmed paths that resolve into ~/.vibesquad internal state MUST be refused,
  // even when their trimmed forms point to a managed root or harmless file.
  for (const [label, tool, cwd] of [
    ["write trailing space on managed worktrees root", { kind: "write", rawInput: { path: worktreesTrailingSpace } }, repo],
    ["edit trailing space symlink to internal state", { kind: "edit", rawInput: { path: trickyTrailingLink } }, repo],
    ["delete leading space relative symlink to internal state", { kind: "delete", rawInput: { path: " lead.txt" } }, wt],
    ["move dest trailing space on managed worktrees root", { kind: "move", rawInput: { source: safeA, destination: worktreesTrailingSpace } }, repo],
    ["move source trailing space symlink to internal state", { kind: "move", rawInput: { source: trickyTrailingLink, destination: safeA } }, repo],
    ["move location trailing space on managed worktrees root", { kind: "move", rawInput: {}, locations: [{ path: safeA }, { path: worktreesTrailingSpace }] }, repo],
    ["apply_patch trailing space on managed worktrees root", { tool_name: "apply_patch", tool_input: { patch: `*** Begin Patch\n*** Update File: ${worktreesTrailingSpace}\n*** End Patch` } }, repo],
    ["apply_patch trailing space symlink to internal state", { tool_name: "apply_patch", tool_input: { patch: `*** Begin Patch\n*** Update File: ${trickyTrailingLink}\n*** End Patch` } }, repo],
    ["apply_patch leading space relative symlink", { tool_name: "apply_patch", tool_input: { patch: "*** Begin Patch\n*** Update File:  lead.txt\n*** End Patch" } }, wt],
  ]) {
    const refusal = writeGuardRefusal(tool, { cwd, env: wEnv }) ?? "";
    assert.match(refusal, /internal state/, label);
  }

  // Ordinary trimmed counterparts remain allowed.
  assert.equal(writeGuardRefusal({ kind: "write", rawInput: { path: safeFile } }, { cwd: repo, env: wEnv }), null);
  assert.equal(writeGuardRefusal({ kind: "delete", rawInput: { path: "lead.txt" } }, { cwd: wt, env: wEnv }), null);
  assert.equal(writeGuardRefusal({ kind: "write", rawInput: { path: join(sHome, ".vibesquad", "worktrees", "wt", "ok.txt") } }, { cwd: repo, env: wEnv }), null);
  assert.equal(writeGuardRefusal({ tool_name: "apply_patch", tool_input: { patch: `*** Begin Patch\n*** Update File: ${safeFile}\n*** End Patch` } }, { cwd: repo, env: wEnv }), null);
});

test("Solid652 H1: overlapping or symlinked managed roots never expose ~/.vibesquad internal state", () => {
  const sHome = join(root, "h652-h1");
  const vsDir = join(sHome, ".vibesquad");
  const vsTeams = join(vsDir, "teams", "t1");
  const vsWorktrees = join(vsDir, "worktrees", "P", "u");
  const vsScratch = join(vsDir, "scratch", "P", "u");
  const vsCache = join(vsDir, "cache", "P");
  const vsServer = join(vsDir, "server.json");
  mkdirSync(vsTeams, { recursive: true });
  mkdirSync(vsWorktrees, { recursive: true });
  mkdirSync(vsScratch, { recursive: true });
  mkdirSync(vsCache, { recursive: true });
  writeFileSync(vsServer, "{}");
  const vsTeamFile = join(vsTeams, "roster.json");
  writeFileSync(vsTeamFile, "{}");
  const wtFile = join(vsWorktrees, "a.ts");
  const scratchFile = join(vsScratch, "note.md");
  const cacheFile = join(vsCache, "c.bin");

  // Normal non-overlapping default config: canonical subdirs allowed, internal state denied
  const defaultEnv = { HOME: sHome, TMPDIR: tmp, VS_AGENT_ID: "rn-652-h1", VS_ROLE: "worker" };
  assert.equal(isVibesquadInternalPath(vsServer, { env: defaultEnv }), true);
  assert.equal(isVibesquadInternalPath(vsTeamFile, { env: defaultEnv }), true);
  assert.equal(isVibesquadInternalPath(wtFile, { env: defaultEnv }), false);
  assert.equal(isVibesquadInternalPath(scratchFile, { env: defaultEnv }), false);
  assert.equal(isVibesquadInternalPath(cacheFile, { env: defaultEnv }), false);

  // VIBESQUAD_SCRATCH_DIR=~/.vibesquad: overlapping root rejected, internal state stays denied
  const scratchEqVsEnv = { ...defaultEnv, VIBESQUAD_SCRATCH_DIR: vsDir };
  const bScratchEq = vibesquadBoundaryRoots(scratchEqVsEnv);
  assert.ok(bScratchEq.deniedVs.includes(vsDir), `deniedVs should include ${vsDir}: ${JSON.stringify(bScratchEq)}`);
  assert.equal(bScratchEq.allowedSubroots.includes(vsDir), false);
  assert.equal(isVibesquadInternalPath(vsServer, { env: scratchEqVsEnv }), true);
  assert.equal(isVibesquadInternalPath(vsTeamFile, { env: scratchEqVsEnv }), true);
  assert.equal(isVibesquadInternalPath(scratchFile, { env: scratchEqVsEnv }), true);
  assert.equal(isVibesquadInternalPath(wtFile, { env: scratchEqVsEnv }), false);
  assert.equal(isVibesquadInternalPath(cacheFile, { env: scratchEqVsEnv }), false);
  assert.match(writeGuardRefusal({ tool_name: "Write", tool_input: { file_path: vsServer } }, { cwd: repo, env: scratchEqVsEnv }) ?? "", /internal state/);
  assert.match(mktempStateRefusal('mktemp -d "$HOME/.vibesquad/x.XXXXXX"', { cwd: repo, env: scratchEqVsEnv }) ?? "", /internal state/);

  // VIBESQUAD_WORKTREES_DIR=~/.vibesquad/.. (home): containing root rejected, internal state stays denied
  const wtParentEnv = { ...defaultEnv, VIBESQUAD_WORKTREES_DIR: join(vsDir, "..") };
  const bWtParent = vibesquadBoundaryRoots(wtParentEnv);
  assert.ok(bWtParent.deniedVs.includes(vsDir), `deniedVs should include ${vsDir}: ${JSON.stringify(bWtParent)}`);
  assert.equal(bWtParent.allowedSubroots.length, 0, `expected no allowedSubroots: ${JSON.stringify(bWtParent)}`);
  assert.equal(isVibesquadInternalPath(vsServer, { env: wtParentEnv }), true);
  assert.equal(isVibesquadInternalPath(vsTeamFile, { env: wtParentEnv }), true);
  assert.equal(isVibesquadInternalPath(wtFile, { env: wtParentEnv }), true);
  assert.match(writeGuardRefusal({ tool_name: "Write", tool_input: { file_path: vsServer } }, { cwd: repo, env: wtParentEnv }) ?? "", /internal state/);
  assert.match(mktempStateRefusal('mktemp -d "$HOME/.vibesquad/x.XXXXXX"', { cwd: repo, env: wtParentEnv }) ?? "", /internal state/);

  // Direct non-canonical managed root inside ~/.vibesquad (teams) is rejected
  const scratchTeamsEnv = { ...defaultEnv, VIBESQUAD_SCRATCH_DIR: vsTeams };
  const bScratchTeams = vibesquadBoundaryRoots(scratchTeamsEnv);
  assert.equal(bScratchTeams.allowedSubroots.includes(vsTeams), false);
  assert.equal(isVibesquadInternalPath(vsTeamFile, { env: scratchTeamsEnv }), true);
  assert.equal(isVibesquadInternalPath(wtFile, { env: scratchTeamsEnv }), false);
  assert.equal(isVibesquadInternalPath(cacheFile, { env: scratchTeamsEnv }), false);

  if (process.platform !== "win32") {
    // Symlinked managed root pointing to ~/.vibesquad/teams is rejected
    const symTeams = join(root, "sym-managed-teams-652");
    symlinkSync(vsTeams, symTeams);
    const symEnv = { ...defaultEnv, VIBESQUAD_SCRATCH_DIR: symTeams };
    const bSym = vibesquadBoundaryRoots(symEnv);
    assert.ok(bSym.deniedVs.includes(vsDir));
    assert.equal(bSym.allowedSubroots.includes(vsTeams), false);
    assert.equal(bSym.allowedSubroots.includes(symTeams), false);
    assert.equal(isVibesquadInternalPath(join(symTeams, "roster.json"), { env: symEnv }), true);
    assert.equal(isVibesquadInternalPath(vsTeamFile, { env: symEnv }), true);
    assert.equal(isVibesquadInternalPath(wtFile, { env: symEnv }), false);
    assert.equal(isVibesquadInternalPath(cacheFile, { env: symEnv }), false);
    assert.match(writeGuardRefusal({ tool_name: "Write", tool_input: { file_path: join(symTeams, "roster.json") } }, { cwd: repo, env: symEnv }) ?? "", /internal state/);

    // Symlink inside a normal managed root pointing into ~/.vibesquad/teams is denied
    const innerSym = join(vsWorktrees, "teams-link");
    symlinkSync(vsTeams, innerSym);
    assert.equal(isVibesquadInternalPath(join(innerSym, "roster.json"), { env: defaultEnv }), true);
  }
});

test("Solid655 H2: shell scanner parses wrapper options and env/cwd effects before mktemp -d", () => {
  const sHome = join(root, "h655-h2");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-655-h2");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const hEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-655-h2", VS_ROLE: "worker" };
  const badTmpEnv = { ...hEnv, TMPDIR: vsDir };
  const check = (cmd, envObj = hEnv, cwd = repo) => mktempStateRefusal(cmd, { cwd, env: envObj });

  // Wrapped mktemp -d targeting protected ~/.vibesquad MUST be refused with exact internal-state verdict
  for (const [label, cmd, envObj] of [
    ["env -C", 'env -C "$HOME/.vibesquad" mktemp -d x.XXXXXX', hEnv],
    ["env --chdir=", 'env --chdir="$HOME/.vibesquad" mktemp -d x.XXXXXX', hEnv],
    ["env --chdir space", 'env --chdir "$HOME/.vibesquad" mktemp -d x.XXXXXX', hEnv],
    ["env -i TMPDIR=", 'env -i TMPDIR="$HOME/.vibesquad" mktemp -d', hEnv],
    ["env -i with explicit target", 'env -i mktemp -d "$HOME/.vibesquad/x.XXXXXX"', hEnv],
    ["env -u TMPDIR with explicit target", 'env -u TMPDIR mktemp -d "$HOME/.vibesquad/x.XXXXXX"', hEnv],
    ["env --unset=TMPDIR with explicit target", 'env --unset=TMPDIR mktemp -d "$HOME/.vibesquad/x.XXXXXX"', hEnv],
    ["env -S split string", `env -S 'mktemp -d "${vsDir}/x.XXXXXX"'`, hEnv],
    ["env -S split string + trailing arg", `env -S 'mktemp -d' "${vsDir}/x.XXXXXX"`, hEnv],
    ["env -C after timeout", 'timeout 5 env -C "$HOME/.vibesquad" mktemp -d x.XXXXXX', hEnv],
    ["timeout duration", 'timeout 5 mktemp -d "$HOME/.vibesquad/x.XXXXXX"', hEnv],
    ["timeout -s KILL duration", 'timeout -s KILL 10 mktemp -d "$HOME/.vibesquad/x.XXXXXX"', hEnv],
    ["timeout --kill-after=2 duration", 'timeout --kill-after=2 10 mktemp -d "$HOME/.vibesquad/x.XXXXXX"', hEnv],
    ["nice -n 5", 'nice -n 5 mktemp -d "$HOME/.vibesquad/x.XXXXXX"', hEnv],
    ["nice --adjustment=5", 'nice --adjustment=5 mktemp -d "$HOME/.vibesquad/x.XXXXXX"', hEnv],
    ["nice -5", 'nice -5 mktemp -d "$HOME/.vibesquad/x.XXXXXX"', hEnv],
    ["command -p", 'command -p mktemp -d "$HOME/.vibesquad/x.XXXXXX"', hEnv],
    ["exec -a foo", 'exec -a foo mktemp -d "$HOME/.vibesquad/x.XXXXXX"', hEnv],
    ["stdbuf -oL", 'stdbuf -oL mktemp -d "$HOME/.vibesquad/x.XXXXXX"', hEnv],
    ["setsid -w", 'setsid -w mktemp -d "$HOME/.vibesquad/x.XXXXXX"', hEnv],
    ["time -p", 'time -p mktemp -d "$HOME/.vibesquad/x.XXXXXX"', hEnv],
    ["/usr/bin/env -C", '/usr/bin/env -C "$HOME/.vibesquad" mktemp -d x.XXXXXX', hEnv],
    ["env -C does not leak branch cwd", 'env -C "$HOME/.vibesquad" true; mktemp -d "$HOME/.vibesquad/x.XXXXXX"', hEnv],
  ]) {
    assert.match(check(cmd, envObj) ?? "", /VibeSquad internal state/, `${label}: ${cmd}`);
  }
  assert.match(check('env -C "$UNKNOWN_DIR" mktemp -d x.XXXXXX', hEnv) ?? "", /could not be checked safely/, "env -C dynamic dir");

  // Wrapper env/cwd semantics that make the command safe MUST pass
  for (const [label, cmd, envObj] of [
    ["env -u TMPDIR clears protected TMPDIR", "env -u TMPDIR mktemp -d", badTmpEnv],
    ["env -u TMPDIR clears for -t", "env -u TMPDIR mktemp -d -t foo.XXXXXX", badTmpEnv],
    ["env -i clears protected TMPDIR", "env -i mktemp -d", badTmpEnv],
    ["exec -c clears protected TMPDIR", "exec -c mktemp -d", badTmpEnv],
    ["env -C does not persist to next command", 'env -C "$HOME/.vibesquad" true; mktemp -d x.XXXXXX', hEnv],
    ["env -C resolved safe env var", 'env -C "$SAFE_TMP" mktemp -d x.XXXXXX', { ...hEnv, SAFE_TMP: safeTmp }],
    ["env --chdir= resolved safe env var", 'env --chdir="$SAFE_TMP" mktemp -d x.XXXXXX', { ...hEnv, SAFE_TMP: safeTmp }],
    ["command -v is query-only", 'command -v mktemp -d "$HOME/.vibesquad/x.XXXXXX"', hEnv],
    ["command -pv is query-only", 'command -pv mktemp -d "$HOME/.vibesquad/x.XXXXXX"', hEnv],
    ["timeout 5 safe target", `timeout 5 mktemp -d "${safeTmp}/x.XXXXXX"`, hEnv],
    ["nice -n 5 safe target", `nice -n 5 mktemp -d "${safeTmp}/x.XXXXXX"`, hEnv],
    ["env -C safe dir", `env -C "${safeTmp}" mktemp -d x.XXXXXX`, hEnv],
  ]) {
    assert.equal(check(cmd, envObj), null, `${label}: ${cmd}`);
  }
});

test("Solid655 H3: delete and move on a symlink inside ~/.vibesquad pointing outside are refused", { skip: process.platform === "win32" }, () => {
  const sHome = join(root, "h655-h3");
  const vsDir = join(sHome, ".vibesquad");
  const vsWorktrees = join(vsDir, "worktrees", "P", "u");
  const safeTarget = join(root, "safe-655-h3");
  mkdirSync(vsWorktrees, { recursive: true });
  writeFileSync(safeTarget, "safe");
  const linkInVs = join(vsDir, "link-to-tmp");
  symlinkSync(safeTarget, linkInVs);
  const linkInWt = join(vsWorktrees, "link-to-tmp");
  symlinkSync(safeTarget, linkInWt);
  const parentLink = join(root, "parent-link-655-h3");
  symlinkSync(vsDir, parentLink);
  const wEnv = { HOME: sHome, TMPDIR: tmp, VS_AGENT_ID: "rn-655-h3", VS_ROLE: "worker" };

  assert.equal(isVibesquadInternalPath(linkInVs, { env: wEnv }), true);
  assert.equal(isVibesquadInternalPath(join(parentLink, "link-to-tmp"), { env: wEnv }), true);
  assert.equal(isVibesquadInternalPath(`${linkInVs}/`, { env: wEnv }), true);
  assert.equal(isVibesquadInternalPath(linkInWt, { env: wEnv }), false);
  assert.equal(isVibesquadInternalPath(safeTarget, { env: wEnv }), false);

  assert.match(writeGuardRefusal({ kind: "delete", rawInput: { path: linkInVs } }, { cwd: repo, env: wEnv }) ?? "", /internal state/);
  assert.match(writeGuardRefusal({ tool_name: "delete_file", tool_input: { path: linkInVs } }, { cwd: repo, env: wEnv }) ?? "", /internal state/);
  assert.match(writeGuardRefusal({ kind: "move", rawInput: { source: linkInVs, destination: join(root, "moved-655-h3") } }, { cwd: repo, env: wEnv }) ?? "", /internal state/);
  assert.match(writeGuardRefusal({ kind: "move", rawInput: { source: safeTarget, destination: linkInVs } }, { cwd: repo, env: wEnv }) ?? "", /internal state/);
  assert.match(writeGuardRefusal({ kind: "delete", rawInput: { path: join(parentLink, "link-to-tmp") } }, { cwd: repo, env: wEnv }) ?? "", /internal state/);

  // Allowed: delete/move symlink inside managed worktree pointing to safe target
  assert.equal(writeGuardRefusal({ kind: "delete", rawInput: { path: linkInWt } }, { cwd: repo, env: wEnv }), null);
  assert.equal(writeGuardRefusal({ kind: "move", rawInput: { source: linkInWt, destination: join(vsWorktrees, "moved-link") } }, { cwd: repo, env: wEnv }), null);
});

test("Solid659 H1/M1: sudo context-changing flags fail closed and benign unknown wrapper opts pass", () => {
  const sHome = join(root, "h659");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-659");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const hEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-659", VS_ROLE: "worker" };
  const check = (cmd, envObj = hEnv, cwd = repo) => mktempStateRefusal(cmd, { cwd, env: envObj });

  // H1: sudo flags that alter execution context (-i/--login, -s/--shell, -H/--set-home, -u/--user)
  // must fail closed when mktemp -d or dir creation depends on env or cwd.
  for (const cmd of [
    "sudo -i mktemp -d",
    "sudo --login mktemp -d",
    "sudo -i mktemp -d foo.XXXXXX",
    "sudo --login mktemp -d foo.XXXXXX",
    "sudo -i -D /tmp mktemp -d foo.XXXXXX",
    "sudo -D /tmp -i mktemp -d foo.XXXXXX",
    "sudo -i TMPDIR=/tmp mktemp -d",
    "TMPDIR=/tmp sudo -i mktemp -d",
    "sudo -i mktemp -d -t foo.XXXXXX",
    "sudo -s mktemp -d",
    "sudo --shell mktemp -d",
    "sudo -H mktemp -d",
    "sudo --set-home mktemp -d",
    "sudo -u alice mktemp -d",
    "sudo --user alice mktemp -d",
    "sudo --user=alice mktemp -d",
    "sudo -iu alice mktemp -d foo.XXXXXX",
    "sudo -i bash -c 'mktemp -d \"~/foo.XXXXXX\"'",
    "sudo -i bash -c 'mktemp -d ~/foo.XXXXXX'",
    "sudo -i bash -c 'mktemp -d \"$HOME/.vibesquad/x.XXXXXX\"'",
    "sudo -u alice bash -c 'mktemp -d ~/foo.XXXXXX'",
  ]) {
    assert.match(check(cmd) ?? "", /could not be checked safely/, `H1 refuse: ${cmd}`);
  }
  assert.match(check('sudo -i mktemp -d "$HOME/.vibesquad/x.XXXXXX"') ?? "", /VibeSquad internal state/, "H1 explicit protected target");

  // H1: non-dir-creating commands and fixed literal safe absolute targets still pass.
  for (const cmd of [
    "sudo -i true",
    "sudo --login true",
    "sudo -u alice echo hi",
    "sudo -s true",
    "sudo -H true",
    `sudo -i mktemp -d /tmp/foo.XXXXXX`,
    `sudo -u alice mktemp -d /tmp/foo.XXXXXX`,
    `sudo -i mktemp -d "${safeTmp}/foo.XXXXXX"`,
    "sudo -i bash -c 'mktemp -d /tmp/foo.XXXXXX'",
  ]) {
    assert.equal(check(cmd), null, `H1 allow: ${cmd}`);
  }

  // M1: GNU env signal options and benign commands with unrecognized wrapper options pass;
  // unrecognized wrapper options wrapping dir-creating/shell/wrapper/dynamic commands fail closed.
  for (const cmd of [
    "env --default-signal=PIPE true",
    "env --default-signal true",
    "env --ignore-signal=PIPE true",
    "env --block-signal=INT true",
    "env --list-signal-handling true",
    "env --future-opt echo hi",
    "env --future-opt=val echo hi",
    "env -Z echo hi",
    "env --future-opt",
  ]) {
    assert.equal(check(cmd), null, `M1 allow: ${cmd}`);
  }
  for (const cmd of [
    "env --future-opt mktemp -d foo.XXXXXX",
    "env --future-opt /usr/bin/mktemp -d foo.XXXXXX",
    "env --future-opt mkdir foo",
    "env --future-opt bash -c 'true'",
    "env --future-opt sudo true",
    'env --future-opt "$CMD"',
    "env --future-opt $(echo hi)",
    "env -Z mktemp -d foo.XXXXXX",
  ]) {
    assert.match(check(cmd) ?? "", /could not be checked safely/, `M1 refuse: ${cmd}`);
  }
  assert.match(check('env --default-signal=PIPE mktemp -d "$HOME/.vibesquad/x.XXXXXX"') ?? "", /VibeSquad internal state/, "M1 signal opt + protected mktemp");
  assert.match(check('env --default-signal mktemp -d "$HOME/.vibesquad/x.XXXXXX"') ?? "", /VibeSquad internal state/, "M1 bare signal opt + protected mktemp");
});

test("Solid662 H1: sudo -R / --chroot treats filesystem root as unresolved for dir creation", () => {
  const sHome = join(root, "h662-h1");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(sHome, ".cache", "vs-test-tmp", "safe-662-h1");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const hEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-662-h1", VS_ROLE: "worker" };
  const checkMktemp = (cmd, cwd = repo) => mktempStateRefusal(cmd, { cwd, env: hEnv });
  const checkHook = (cmd, cwd = repo) => hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command: cmd } }, { env: hEnv });

  // Literal absolute paths under sudo -R / --chroot do NOT resolve against the host root.
  for (const cmd of [
    "sudo -R /some/root mktemp -d /tmp/foo.XXXXXX",
    "sudo --chroot=/some/root mktemp -d /tmp/foo.XXXXXX",
    "sudo --chroot /some/root mktemp -d /tmp/foo.XXXXXX",
    "sudo -R/some/root mktemp -d /tmp/foo.XXXXXX",
    "sudo -R /some/root -D /tmp mktemp -d /tmp/foo.XXXXXX",
    "sudo -D /tmp -R /some/root mktemp -d /tmp/foo.XXXXXX",
    "sudo -R /some/root env -C /tmp mktemp -d /tmp/foo.XXXXXX",
    `sudo -R /some/root mktemp -d "${safeTmp}/foo.XXXXXX"`,
    "sudo -R /some/root sh -c 'mktemp -d /tmp/foo.XXXXXX'",
    "sudo -R /some/root env -S 'mktemp -d /tmp/foo.XXXXXX'",
  ]) {
    const res = analyzeDirsCreatedBy(cmd, { cwd: repo, env: hEnv, mktemp: "only" });
    assert.ok(res.uncertain, `H1 uncertain expected: ${cmd}`);
    const refusal = checkMktemp(cmd) ?? "";
    assert.match(refusal, /could not be checked safely/, `H1 refuse: ${cmd}`);
    assert.doesNotMatch(refusal, /exceeded the state limit/, `H1 must not report state limit: ${cmd}`);
  }

  for (const cmd of [
    "sudo -R /some/root mkdir /tmp/foo",
    "sudo --chroot=/some/root mkdir /tmp/foo",
    `sudo -R /some/root mkdir "${safeTmp}/foo"`,
    "sudo -R /some/root sh -c 'mkdir /tmp/foo'",
    `sudo -R /some/root git clone https://example.com/repo.git "${safeTmp}/repo"`,
    `sudo -R /some/root cp -r /a "${safeTmp}/b"`,
  ]) {
    const res = analyzeDirsCreatedBy(cmd, { cwd: repo, env: hEnv });
    assert.ok(res.uncertain, `H1 dir-create uncertain expected: ${cmd}`);
    assert.match(checkHook(cmd) ?? "", /vs dir-guard: refused:/, `H1 hook refuse: ${cmd}`);
  }

  assert.match(checkHook(`sudo -R /some/root mkdir "${safeTmp}/foo"`) ?? "", /could not be checked safely/, "H1 host-managed mkdir still refused under chroot");
  // Non-dir-creating commands under sudo -R / --chroot still pass, and chroot does not leak to later commands.
  for (const cmd of [
    "sudo -R /some/root true",
    "sudo --chroot=/some/root true",
    "sudo -R /some/root echo hi",
    "sudo -R /some/root mktemp /tmp/foo.XXXXXX",
    "sudo -R /some/root mktemp -u -d /tmp/foo.XXXXXX",
    "sudo -R /some/root sh -c 'true'",
    "sudo -R /some/root true; mktemp -d /tmp/foo.XXXXXX",
    `sudo -R /some/root true; mkdir "${safeTmp}/after-chroot"`,
  ]) {
    assert.equal(checkMktemp(cmd), null, `H1 mktemp allow: ${cmd}`);
    assert.equal(checkHook(cmd), null, `H1 hook allow: ${cmd}`);
  }
});

test("Solid662 M1: unknown wrapper option only checks candidate command positions and avoids bogus state-limit refusals", () => {
  const sHome = join(root, "h662-m1");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-662-m1");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const hEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-662-m1", VS_ROLE: "worker" };
  const checkMktemp = (cmd, cwd = repo) => mktempStateRefusal(cmd, { cwd, env: hEnv });
  const checkHook = (cmd, cwd = repo) => hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command: cmd } }, { env: hEnv });

  // Plain data arguments naming dir-creating commands must NOT trigger false refusals.
  for (const cmd of [
    "timeout --unknown-opt 1 printf '%s' git",
    "timeout --unknown-opt=1 printf '%s' git",
    "timeout --unknown-opt --signal KILL 1 printf '%s' git",
    "timeout --unknown-opt 1 >/dev/null printf '%s' git",
    "env --unknown-opt printf '%s' mktemp",
    "env --unknown-opt=val printf '%s' mktemp",
    "env --unknown-opt=val echo mkdir",
    "env --unknown-opt FOO=bar printf '%s' mktemp",
    "env -Z printf '%s' mktemp",
    "env --unknown-opt -- printf '%s' mktemp",
  ]) {
    assert.equal(checkMktemp(cmd), null, `M1 mktemp allow: ${cmd}`);
    assert.equal(checkHook(cmd), null, `M1 hook allow: ${cmd}`);
  }

  // Real candidate dir-creating / shell / wrapper commands after an unknown option MUST fail closed
  // with an accurate context refusal (NOT a state-limit refusal).
  for (const cmd of [
    "timeout --unknown-opt 1 mktemp -d",
    "timeout --unknown-opt 1 sh -c 'mktemp -d'",
    "timeout --unknown-opt 1 env mktemp -d",
    "timeout --verb=1 1 mktemp -d",
    "timeout --unknown-opt=1 1 mktemp -d",
    "timeout --unknown-opt --signal=KILL 1 mktemp -d",
    "env --unknown-opt -S 'mktemp -d'",
    "env --unknown-opt --split-string='mktemp -d'",
    "env --unknown-opt -- mktemp -d",
    "env --unknown-opt FOO=bar mktemp -d",
    "env --unknown-opt sh -c 'mktemp -d'",
    "env --unknown-opt echo mkdir",
    "sudo -i mktemp -d",
    "env --future-opt mktemp -d foo.XXXXXX",
  ]) {
    const refusal = checkMktemp(cmd) ?? "";
    assert.match(refusal, /could not be checked safely/, `M1 refuse: ${cmd}`);
    assert.doesNotMatch(refusal, /exceeded the state limit/, `M1 must not report state limit: ${cmd}`);
  }

  // Command substitution in a trailing arg after an unknown option is still scanned for internal state.
  assert.match(
    checkMktemp('timeout --unknown-opt 1 printf "%s" "$(mktemp -d "$HOME/.vibesquad/x.XXXXXX")"') ?? "",
    /VibeSquad internal state/,
    "M1 trailing subshell targeting protected dir"
  );
});

test("Solid665 M1: unknown wrapper options inspect git, mktemp, and cp args before refusing", () => {
  const sHome = join(root, "h665-m1");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-665-m1");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const hEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-665-m1", VS_ROLE: "worker" };
  const checkMktemp = (cmd, cwd = repo) => mktempStateRefusal(cmd, { cwd, env: hEnv });
  const checkHook = (cmd, cwd = repo) => hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command: cmd } }, { env: hEnv });

  // Read-only git, non-directory mktemp, and non-recursive cp must NOT be refused.
  for (const cmd of [
    "timeout --unknown-opt 1 git --version",
    "timeout --unknown-opt 1 git -v",
    "timeout --unknown-opt 1 git status",
    "timeout --unknown-opt 1 git log -n 1",
    "timeout --unknown-opt 1 git diff",
    "timeout --unknown-opt 1 git worktree list",
    "env --unknown-opt=1 git rev-parse HEAD",
    "timeout --unknown-opt 1 git -C /some/repo status",
    "timeout --unknown-opt 1 git -c color.ui=false diff",
    "timeout --unknown-opt 1 git --git-dir=/tmp/x --work-tree=/tmp/y --no-pager status",
    "timeout --unknown-opt 1 git --git-dir /tmp/x --work-tree /tmp/y status",
    "timeout --unknown-opt 1 git --exec-path",
    "timeout --unknown-opt 1 git -pC /some/repo status",
    "timeout --unknown-opt 1 mktemp /tmp/foo.XXXXXX",
    "timeout --unknown-opt 1 mktemp -u -d",
    "timeout --unknown-opt 1 mktemp --suffix=-d",
    "timeout --unknown-opt 1 cp a b",
    "timeout --unknown-opt 1 cp -- -r b",
  ]) {
    assert.equal(checkMktemp(cmd), null, `Solid665 M1 mktemp allow: ${cmd}`);
    assert.equal(checkHook(cmd), null, `Solid665 M1 hook allow: ${cmd}`);
  }

  // Genuine dir-creating, dynamic, or ambiguous invocations MUST fail closed.
  for (const cmd of [
    "timeout --unknown-opt 1 git clone https://example.com/repo dest",
    "timeout --unknown-opt 1 git worktree add /tmp/wt",
    "timeout --unknown-opt 1 git -C /some/repo worktree add /tmp/wt",
    "timeout --unknown-opt 1 git init /tmp/new",
    "timeout --unknown-opt 1 git submodule add https://example.com/sub",
    'timeout --unknown-opt 1 git "$SUBCMD"',
    "timeout --unknown-opt 1 git $(echo status)",
    'timeout --unknown-opt 1 git worktree "$ACT"',
    "timeout --unknown-opt 1 git --unknown-flag status",
    'timeout --unknown-opt 1 git --git-dir $DIR status',
    "timeout --unknown-opt 1 git >/dev/null clone https://example.com/repo dest",
    "timeout --unknown-opt 1 mktemp -d",
    "timeout --unknown-opt 1 mktemp --directory",
    'timeout --unknown-opt 1 mktemp "$FLAG" foo.XXXXXX',
    "timeout --unknown-opt 1 cp -r src dst",
    "timeout --unknown-opt 1 cp --parents a/b dst",
    'timeout --unknown-opt 1 cp "$FLAG" a b',
    "timeout --unknown-opt 1 sh -c 'mktemp -d'",
  ]) {
    const refusal = checkMktemp(cmd) ?? "";
    assert.match(refusal, /could not be checked safely/, `Solid665 M1 refuse: ${cmd}`);
    assert.doesNotMatch(refusal, /exceeded the state limit/, `Solid665 M1 must not report state limit: ${cmd}`);
  }
});

test("Solid668 M1: quoted git global option values and read-only submodule subcommands are allowed", () => {
  const sHome = join(root, "h668-m1");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-668-m1");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const hEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-668-m1", VS_ROLE: "worker" };
  const checkMktemp = (cmd, cwd = repo) => mktempStateRefusal(cmd, { cwd, env: hEnv });
  const checkHook = (cmd, cwd = repo) => hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command: cmd } }, { env: hEnv });

  // Allowed: quoted non-config git global option values and read-only submodule actions.
  for (const cmd of [
    'timeout --unknown-opt 1 git -C "$PWD" rev-parse --show-toplevel',
    'timeout --unknown-opt 1 git -C"$PWD" rev-parse --show-toplevel',
    'timeout --unknown-opt 1 git -pC "$PWD" status',
    'timeout --unknown-opt 1 git -pC"$PWD" status',
    'timeout --unknown-opt 1 git --git-dir "$DIR" status',
    'timeout --unknown-opt 1 git --git-dir="$DIR" status',
    'timeout --unknown-opt 1 git "--git-dir=$DIR" status',
    'timeout --unknown-opt 1 git --work-tree="$WT" --git-dir="$DIR" diff',
    'timeout --unknown-opt 1 git --namespace="$NS" log -n 1',
    'timeout --unknown-opt 1 git submodule status',
    'timeout --unknown-opt 1 git submodule summary',
    'timeout --unknown-opt 1 git submodule --quiet status',
    'timeout --unknown-opt 1 git submodule -q status',
    'timeout --unknown-opt 1 git submodule --cached status',
    'timeout --unknown-opt 1 git submodule',
    'timeout --unknown-opt 1 git submodule --quiet',
    'timeout --unknown-opt 1 git submodule -h',
    'timeout --unknown-opt 1 git submodule --help',
  ]) {
    assert.equal(checkMktemp(cmd), null, `Solid668 M1 mktemp allow: ${cmd}`);
    assert.equal(checkHook(cmd), null, `Solid668 M1 hook allow: ${cmd}`);
  }

  // Refused (fail-closed): unsafe option value expansions, config-injecting expansions,
  // and mutating/arbitrary-exec/unknown submodule actions.
  for (const cmd of [
    'timeout --unknown-opt 1 git -C $PWD rev-parse --show-toplevel',
    'timeout --unknown-opt 1 git -C "$PWD" clone https://example.com/r dest',
    'timeout --unknown-opt 1 git -C "$PWD" worktree add /tmp/wt',
    'timeout --unknown-opt 1 git -C "$PWD" submodule add https://example.com/r sub',
    'timeout --unknown-opt 1 git -C "$(echo /tmp)" rev-parse --show-toplevel',
    'timeout --unknown-opt 1 git -C "`echo /tmp`" rev-parse --show-toplevel',
    'timeout --unknown-opt 1 git -C "${PWD:-$(echo /tmp)}" status',
    'timeout --unknown-opt 1 git -C "$((1+1))" status',
    'timeout --unknown-opt 1 git -C {a,b} status',
    'timeout --unknown-opt 1 git -C * status',
    'timeout --unknown-opt 1 git --git-dir=$DIR status',
    'timeout --unknown-opt 1 git --git-dir="$(echo /tmp)" status',
    'timeout --unknown-opt 1 git --exec-path="$DIR" status',
    'timeout --unknown-opt 1 git -c "$CFG" status',
    'timeout --unknown-opt 1 git -c"$CFG" status',
    'timeout --unknown-opt 1 git --config-env "$CFG" status',
    'timeout --unknown-opt 1 git --config-env="$CFG" status',
    'timeout --unknown-opt 1 git "$OPT=$DIR" status',
    'timeout --unknown-opt 1 git submodule add https://example.com/r sub',
    'timeout --unknown-opt 1 git submodule init',
    'timeout --unknown-opt 1 git submodule update --init',
    "timeout --unknown-opt 1 git submodule foreach 'mktemp -d'",
    'timeout --unknown-opt 1 git submodule sync',
    'timeout --unknown-opt 1 git submodule deinit sub',
    'timeout --unknown-opt 1 git submodule --unknown status',
    'timeout --unknown-opt 1 git submodule "$ACT"',
    'timeout --unknown-opt 1 git submodule -- status',
  ]) {
    const refusal = checkMktemp(cmd) ?? "";
    assert.match(refusal, /could not be checked safely/, `Solid668 M1 refuse: ${cmd}`);
    assert.doesNotMatch(refusal, /exceeded the state limit/, `Solid668 M1 must not report state limit: ${cmd}`);
  }
});

test("Solid670 M1: timeout resolves unambiguous GNU long-option prefixes and quoted duration", () => {
  const sHome = join(root, "h670-m1");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-670-m1");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const hEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-670-m1", VS_ROLE: "worker" };
  const checkMktemp = (cmd, cwd = repo) => mktempStateRefusal(cmd, { cwd, env: hEnv });
  const checkHook = (cmd, cwd = repo) => hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command: cmd } }, { env: hEnv });
  const checkAcp = (cmd, cwd = repo) => acpGateRefusal(cmd, { cwd, env: hEnv });

  // Allowed: unambiguous GNU timeout long-option prefixes with literal or quoted duration and read-only git.
  for (const cmd of [
    'DURATION=1; timeout --verb "$DURATION" git --no-optional-locks status --porcelain',
    'timeout --fore --pres 1 git --no-optional-locks status --porcelain',
    'timeout --fore --pres --sig=TERM "$DURATION" git --no-optional-locks status --porcelain',
    'timeout --kill=2 "$DURATION" git --no-optional-locks status --porcelain',
    'timeout --verb "$DURATION" 1 git --no-optional-locks status --porcelain',
    'timeout "$DURATION" git --no-optional-locks status --porcelain',
  ]) {
    assert.equal(checkMktemp(cmd), null, `Solid670 M1 mktemp allow: ${cmd}`);
    assert.equal(checkHook(cmd), null, `Solid670 M1 hook allow: ${cmd}`);
    assert.equal(checkAcp(cmd), null, `Solid670 M1 acp allow: ${cmd}`);
  }

  // Refused: protected internal-state target under abbreviated timeout options and quoted duration.
  for (const cmd of [
    'timeout --verb "$DURATION" mktemp -d ~/.vibesquad/x.XXXXXX',
    'timeout --kill=2 1 mktemp -d ~/.vibesquad/x.XXXXXX',
    'timeout --fore --pres "$DURATION" mktemp -d ~/.vibesquad/x.XXXXXX',
  ]) {
    assert.match(checkMktemp(cmd) ?? "", /VibeSquad internal state/, `Solid670 M1 mktemp refuse: ${cmd}`);
    assert.match(checkHook(cmd) ?? "", /VibeSquad internal state/, `Solid670 M1 hook refuse: ${cmd}`);
    assert.match(checkAcp(cmd) ?? "", /VibeSquad internal state/, `Solid670 M1 acp refuse: ${cmd}`);
  }

  // Refused (fail-closed): ambiguous prefix (--v matches --verbose and --version),
  // invalid value on no-arg flag (--verb=1), unquoted expansion ($DURATION),
  // command substitution in duration, and option-injection shift into protected mktemp.
  for (const cmd of [
    'timeout --v 1 mktemp -d ~/.vibesquad/x.XXXXXX',
    'timeout --verb=1 1 mktemp -d ~/.vibesquad/x.XXXXXX',
    'timeout --verb $DURATION git --no-optional-locks status --porcelain',
    'timeout --verb "$(echo 1)" git --no-optional-locks status --porcelain',
    'timeout --verb "$DURATION" 1 mktemp -d ~/.vibesquad/x.XXXXXX',
  ]) {
    assert.match(checkMktemp(cmd) ?? "", /could not be checked safely|VibeSquad internal state/, `Solid670 M1 fail-closed: ${cmd}`);
  }
});

test("Solid673 M1: shifted timeout fallback treats invalid timeout options as unreachable", () => {
  const sHome = join(root, "h673-m1");
  const vsDir = join(sHome, ".vibesquad");
  const safeTmp = join(root, "safe-673-m1");
  mkdirSync(vsDir, { recursive: true });
  mkdirSync(safeTmp, { recursive: true });
  const hEnv = { HOME: sHome, TMPDIR: safeTmp, VS_AGENT_ID: "rn-673-m1", VS_ROLE: "worker" };
  const checkMktemp = (cmd, cwd = repo) => mktempStateRefusal(cmd, { cwd, env: hEnv });
  const checkHook = (cmd, cwd = repo) => hookRuleRefusal({ tool_name: "Bash", cwd, tool_input: { command: cmd } }, { env: hEnv });
  const checkAcp = (cmd, cwd = repo) => acpGateRefusal(cmd, { cwd, env: hEnv });

  // Allowed: quoted dynamic timeout duration with read-only git and quoted option values.
  for (const cmd of [
    'timeout --verb "$DURATION" git -C "$REPO" status --porcelain',
    'timeout --verb "$DURATION" git -C "$REPO" diff --stat',
    'timeout --verb "$DURATION" git -s "$ARG" status --porcelain',
    'timeout --verb "$DURATION" git --unknown-flag "$REPO" status --porcelain',
  ]) {
    assert.equal(checkMktemp(cmd), null, `Solid673 M1 mktemp allow: ${cmd}`);
    assert.equal(checkHook(cmd), null, `Solid673 M1 hook allow: ${cmd}`);
    assert.equal(checkAcp(cmd), null, `Solid673 M1 acp allow: ${cmd}`);
  }

  // Refused (fail-closed): shifted attacks and unknown wrapper options must still fail closed.
  for (const cmd of [
    'timeout --verb "$DURATION" TERM 1 mktemp -d ~/.vibesquad/x.XXXXXX',
    'timeout --verb "$DURATION" 1 mktemp -d ~/.vibesquad/x.XXXXXX',
    'timeout --verb "$DURATION" -v 1 mktemp -d ~/.vibesquad/x.XXXXXX',
    'timeout --verb "$DURATION" -p 1 mktemp -d ~/.vibesquad/x.XXXXXX',
    'timeout --verb "$DURATION" -f 1 mktemp -d ~/.vibesquad/x.XXXXXX',
    'timeout --verb "$DURATION" -s TERM 1 mktemp -d ~/.vibesquad/x.XXXXXX',
    'timeout --verb "$DURATION" git --signal=TERM 1 mktemp -d ~/.vibesquad/x.XXXXXX',
    'timeout --verb "$DURATION" git -s "$ARG" 1 mktemp -d ~/.vibesquad/x.XXXXXX',
    'timeout --unknown-opt 1 git -C "$REPO" clone https://example.com/r dest',
  ]) {
    assert.match(checkMktemp(cmd) ?? "", /could not be checked safely|VibeSquad internal state/, `Solid673 M1 mktemp fail-closed: ${cmd}`);
    assert.match(checkHook(cmd) ?? "", /could not be checked safely|VibeSquad internal state/, `Solid673 M1 hook fail-closed: ${cmd}`);
    assert.match(checkAcp(cmd) ?? "", /could not be checked safely|VibeSquad internal state/, `Solid673 M1 acp fail-closed: ${cmd}`);
  }

  // Unshifted git clone with a resolvable target outside managed roots is still refused by hookRuleRefusal.
  // (With an unresolved dynamic -C "$REPO" and relative dest, dir-guard ignores the dynamic path just like bare `git -C "$REPO" clone ...`.)
  for (const cmd of [
    `timeout --verb "$DURATION" git -C "${fw(join(sHome, "other-repo"))}" clone https://example.com/r dest`,
    'timeout --verb "$DURATION" git -C "$REPO" clone https://example.com/r ~/.vibesquad/dest',
    'timeout --verb "$DURATION" git clone https://example.com/r ~/.vibesquad/dest',
  ]) {
    assert.match(checkHook(cmd) ?? "", /outside the managed roots|VibeSquad internal state/, `Solid673 M1 hook clone refuse: ${cmd}`);
  }
  assert.equal(checkMktemp('timeout --verb "$DURATION" git -C "$REPO" clone https://example.com/r dest'), checkMktemp('git -C "$REPO" clone https://example.com/r dest'));
});

test("idea-4120b H1: ~/.vs-codex-tmp is not a worker-writable managed root; only strict subdirs inside a provisioned 0700 VS_TEST_TMPDIR leaf are allowed", () => {
  if (process.platform === "win32") return;
  const parent = join(home, ".vs-codex-tmp");
  const leafA = join(parent, "rn-codex-a");
  const leafB = join(parent, "rn-codex-b");
  mkdirSync(parent, { mode: 0o700 });
  mkdirSync(leafA, { mode: 0o700 });
  mkdirSync(leafB, { mode: 0o700 });

  // Without matching VS_TEST_TMPDIR, neither parent nor leaves nor subdirs are allowed.
  assert.equal(isManagedDir(parent, { env }), false, "runner-owned parent must not be a managed root");
  assert.equal(isManagedDir(leafA, { env }), false, "writer leaf must not be a managed root");
  assert.equal(isManagedDir(join(leafA, "sub"), { env }), false, "subdir without matching VS_TEST_TMPDIR must be refused");

  // With VS_TEST_TMPDIR pointing at leafA, only strict subdirs under leafA are allowed.
  const writerEnv = { ...env, VS_TEST_TMPDIR: leafA };
  assert.equal(isManagedDir(parent, { env: writerEnv }), false, "parent remains refused even with VS_TEST_TMPDIR");
  assert.equal(isManagedDir(leafA, { env: writerEnv }), false, "leaf itself cannot be created/replaced");
  assert.equal(isManagedDir(join(leafA, "sub"), { env: writerEnv }), true, "strict subdir inside own 0700 leaf is allowed");
  assert.equal(isManagedDir(join(leafB, "sub"), { env: writerEnv }), false, "sibling writer leaf remains refused");

  // Symlinked leaf is refused.
  const symLeaf = join(parent, "rn-codex-sym");
  symlinkSync(join(home, ".vibesquad"), symLeaf);
  assert.equal(isManagedDir(join(symLeaf, "sub"), { env: { ...env, VS_TEST_TMPDIR: symLeaf } }), false, "symlinked leaf must be refused");
});
