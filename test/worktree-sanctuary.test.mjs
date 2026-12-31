// Managed worktree sanctuary: keep git worktrees out of the user's `projects` folder.
// Covers resolveManagedWorktreeRoot/Path, createManagedWorktree, sweepMergedWorktrees,
// cleanupProjectsFolder (server/team-worktrees.mjs), and the managed-path fallback in
// server/identity.mjs (extractManagedWorktreeRepoName + matchPathInRegistry).
import "./setup/hermetic.mjs";
import "./setup/worktree-runner.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import test from "node:test";
import {
  WORKTREE_CREATE_FETCH_TIMEOUT_MS,
  archiveWorktree,
  restoreArchivedWorktree,
  cleanupProjectsFolder,
  cloneNodeModulesTree,
  createManagedWorktree,
  createManagedWorktreeAsync,
  defaultGit,
  defaultGitAsync,
  detachDependencyLinks,
  linkNodeModules,
  linkNodeModulesAsync,
  linkVenv,
  listRepoWorktrees,
  pruneWorktreeEntry,
  removeTeamWorktrees,
  resolveWorktreeBase,
  unlinkNodeModulesLink,
  resolveManagedWorktreePath,
  resolveManagedWorktreeRoot,
  sweepMergedWorktrees,
} from "../server/team-worktrees.mjs";
import { extractManagedWorktreeRepoName, matchPathInRegistry } from "../server/identity.mjs";

const runGit = (args, cwd) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 30_000,
  }).trim();

function initRepo(dir, { branch = "master" } = {}) {
  execFileSync("git", ["init", "-q", "-b", branch, dir], { windowsHide: true });
  runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], dir);
}

// ── 1. Path resolution ─────────────────────────────────────────────────────────

test("resolveManagedWorktreeRoot honors VIBESQUAD_WORKTREES_DIR, LOCALAPPDATA, and the ~/.vibesquad fallback", () => {
  assert.equal(
    resolveManagedWorktreeRoot({ VIBESQUAD_WORKTREES_DIR: "/custom/worktrees" }),
    resolve("/custom/worktrees"),
  );
  // LOCALAPPDATA is a win32-only convention: POSIX ignores it and falls back to ~/.vibesquad/worktrees.
  assert.equal(
    resolveManagedWorktreeRoot({ LOCALAPPDATA: "C:\\Users\\me\\AppData\\Local" }),
    process.platform === "win32"
      ? resolve("C:\\Users\\me\\AppData\\Local", "VibeSquad", "worktrees")
      : resolve(homedir(), ".vibesquad", "worktrees"),
  );
  assert.equal(resolveManagedWorktreeRoot({}), resolve(homedir(), ".vibesquad", "worktrees"));
});

test("resolveManagedWorktreePath slugs the repo name and branch/unit", () => {
  const env = { VIBESQUAD_WORKTREES_DIR: "/wt" };
  assert.equal(
    // A drive-letter path is only a path on win32; on POSIX the same repo root is "/repos/main-project.git".
    resolveManagedWorktreePath(process.platform === "win32" ? "C:\\repos\\main-project.git" : "/repos/main-project.git", "bug-chaser/unit-1", env),
    resolve("/wt", "main-project", "bug-chaser-unit-1"),
  );
  assert.equal(
    resolveManagedWorktreePath("main-project", "unit-1", env),
    resolve("/wt", "main-project", "unit-1"),
  );
  assert.equal(
    resolveManagedWorktreePath("main-project", "branch with spaces//", env),
    resolve("/wt", "main-project", "branch-with-spaces"),
  );
});

// ── 2. createManagedWorktree + sweepMergedWorktrees ────────────────────────────

test("createManagedWorktree + sweepMergedWorktrees removes merged clean worktrees and keeps dirty/unmerged ones", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-sanctuary-"));
  const wtDir = resolve(root, "sanctuary");
  const env = { VIBESQUAD_WORKTREES_DIR: wtDir };
  try {
    const repo = join(root, "repo");
    initRepo(repo);

    const merged = createManagedWorktree(repo, "unit-merged", { env });
    assert.equal(merged.branch, "unit-merged");
    assert.equal(merged.path, resolve(wtDir, "repo", "unit-merged"));
    assert.ok(existsSync(merged.path));

    const dirty = createManagedWorktree(repo, "unit-dirty", { env });
    writeFileSync(join(dirty.path, "x.txt"), "x");

    const unmerged = createManagedWorktree(repo, "unit-unmerged", { env });
    runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "wip"], unmerged.path);

    const listed = listRepoWorktrees(repo);
    assert.ok(listed.length >= 4, "main + three linked worktrees");
    assert.equal(resolve(listed[0].path), resolve(repo), "main checkout is listed first");

    // Dry run: nothing is removed.
    const dry = sweepMergedWorktrees(repo, { targetBranch: "master", apply: false, freshGraceMs: 0 });
    const dryByBranch = Object.fromEntries(dry.results.map((r) => [r.branch, r]));
    assert.equal(dryByBranch["unit-merged"].action, "would-remove");
    assert.equal(dryByBranch["unit-dirty"].action, "kept");
    assert.equal(dryByBranch["unit-dirty"].reason, "dirty");
    assert.equal(dryByBranch["unit-unmerged"].action, "kept");
    assert.equal(dryByBranch["unit-unmerged"].reason, "unmerged");
    assert.ok(existsSync(merged.path), "dry run must not remove");

    // Apply: only the merged clean worktree goes away.
    const res = sweepMergedWorktrees(repo, { targetBranch: "master", apply: true, liveCwds: [], freshGraceMs: 0 });
    const byBranch = Object.fromEntries(res.results.map((r) => [r.branch, r]));
    assert.equal(byBranch["unit-merged"].action, "removed");
    assert.equal(byBranch["unit-dirty"].action, "kept");
    assert.equal(byBranch["unit-unmerged"].action, "kept");
    assert.ok(!existsSync(merged.path), "merged worktree removed from disk");
    assert.ok(existsSync(dirty.path));
    assert.ok(existsSync(unmerged.path));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── 3. cleanupProjectsFolder ───────────────────────────────────────────────────

test("cleanupProjectsFolder never touches products, removes merged spam, and moves unmerged spam to the sanctuary", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-projects-"));
  const sanctuary = join(root, "sanctuary");
  const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: sanctuary };
  try {
    const projects = join(root, "projects");
    mkdirSync(projects, { recursive: true });

    // A real top-level product.
    const product = join(projects, "MyProduct");
    initRepo(product);

    // The hub repo the spam worktrees link from (also a product sitting in projects/).
    const hub = join(projects, "HubRepo");
    initRepo(hub);

    // Merged linked worktree clutter.
    const mergedSpam = join(projects, "HubRepo-unit-merged");
    runGit(["worktree", "add", "-q", "-b", "unit-merged", mergedSpam], hub);

    // Unmerged linked worktree clutter (extra commit not in master).
    const unmergedSpam = join(projects, "HubRepo-unit-unmerged");
    runGit(["worktree", "add", "-q", "-b", "unit-unmerged", unmergedSpam], hub);
    runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "wip"], unmergedSpam);

    // Dry run.
    const dry = cleanupProjectsFolder(projects, { apply: false, env });
    const dryByName = Object.fromEntries(dry.items.map((i) => [basename(i.path), i]));
    assert.equal(dryByName["MyProduct"].kind, "product");
    assert.equal(dryByName["MyProduct"].action, "kept");
    assert.equal(dryByName["HubRepo"].kind, "product");
    assert.equal(dryByName["HubRepo"].action, "kept");
    assert.equal(dryByName["HubRepo-unit-merged"].action, "would-remove-merged");
    assert.equal(dryByName["HubRepo-unit-unmerged"].action, "would-move-to-sanctuary");
    assert.equal(
      dryByName["HubRepo-unit-unmerged"].targetPath,
      resolveManagedWorktreePath(hub, "HubRepo-unit-unmerged", env),
    );
    assert.ok(existsSync(mergedSpam), "dry run leaves merged spam in place");
    assert.ok(existsSync(unmergedSpam), "dry run leaves unmerged spam in place");

    // Apply.
    const applied = cleanupProjectsFolder(projects, { apply: true, env });
    const byName = Object.fromEntries(applied.items.map((i) => [basename(i.path), i]));
    assert.equal(byName["MyProduct"].action, "kept");
    assert.equal(byName["HubRepo"].action, "kept");
    assert.equal(byName["HubRepo-unit-merged"].action, "removed-merged");
    assert.equal(byName["HubRepo-unit-unmerged"].action, "moved-to-sanctuary");
    assert.ok(!existsSync(mergedSpam), "merged spam removed from projects/");
    assert.ok(!existsSync(unmergedSpam), "unmerged spam moved out of projects/");
    assert.ok(existsSync(byName["HubRepo-unit-unmerged"].targetPath), "unmerged spam now in the sanctuary");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("cleanupProjectsFolder leaves a dirty linked worktree in projects/", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-projects-dirty-"));
  const env = { VIBESQUAD_WORKTREES_DIR: join(root, "sanctuary") };
  try {
    const projects = join(root, "projects");
    mkdirSync(projects, { recursive: true });
    const hub = join(projects, "HubRepo");
    initRepo(hub);

    const dirtySpam = join(projects, "HubRepo-unit-dirty");
    runGit(["worktree", "add", "-q", "-b", "unit-dirty", dirtySpam], hub);
    writeFileSync(join(dirtySpam, "x.txt"), "x");

    const dry = cleanupProjectsFolder(projects, { apply: false, env });
    assert.equal(Object.fromEntries(dry.items.map((i) => [basename(i.path), i]))["HubRepo-unit-dirty"].action, "would-move-to-sanctuary");

    const applied = cleanupProjectsFolder(projects, { apply: true, env });
    const item = Object.fromEntries(applied.items.map((i) => [basename(i.path), i]))["HubRepo-unit-dirty"];
    assert.equal(item.action, "kept-dirty");
    assert.ok(existsSync(dirtySpam), "dirty worktree is not moved");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── 4. identity: managed sanctuary path → team ─────────────────────────────────

test("extractManagedWorktreeRepoName pulls the repo name out of a sanctuary path, else null", () => {
  assert.equal(
    extractManagedWorktreeRepoName("C:\\Users\\me\\AppData\\Local\\VibeSquad\\worktrees\\main-project\\unit-1"),
    "main-project",
  );
  assert.equal(
    extractManagedWorktreeRepoName("/home/me/.vibesquad/worktrees/main-project/unit-1"),
    "main-project",
  );
  assert.equal(extractManagedWorktreeRepoName("C:\\projects\\VibeSquad\\src"), null);
  assert.equal(extractManagedWorktreeRepoName(""), null);
  assert.equal(extractManagedWorktreeRepoName(null), null);
});

test("matchPathInRegistry resolves a managed sanctuary path to its team", () => {
  const teams = [
    { id: "efi", name: "Main Game", paths: ["main-project"], lanes: [{ id: "main-game", name: "Main Game" }] },
    { id: "vibesquad", name: "VibeSquad", paths: ["vibesquad"], lanes: [{ id: "vibesquad", name: "VibeSquad" }] },
  ];
  // The `.git` file does not exist on disk (a plain string path), so resolveWorktreeRootPath is null.
  const m = matchPathInRegistry("C:\\Users\\me\\AppData\\Local\\VibeSquad\\worktrees\\main-project\\unit-1", teams);
  assert.ok(m, "expected a match for the sanctuary path");
  assert.equal(m.team.id, "efi");
  assert.equal(m.lane.id, "main-game");
});

// ── idea-79: node_modules junction ──────────────────────────────────────────────

test("idea-2608: npm create and archive restore warn on sync failure and still link shared dependencies", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-npm-"));
  const repo = join(root, "repo");
  const sanctuary = join(root, "sanctuary");
  const env = { VIBESQUAD_WORKTREES_DIR: sanctuary };
  initRepo(repo);
  const lock = JSON.stringify({ packages: { "node_modules/foo": { version: "1" } } });
  writeFileSync(join(repo, "package-lock.json"), lock);
  runGit(["add", "package-lock.json"], repo);
  runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "npm"], repo);
  mkdirSync(join(repo, "node_modules/foo"), { recursive: true });
  writeFileSync(join(repo, "node_modules/foo/live"), "ok");
  const warnings = [];
  const calls = [];
  const opts = {
    env, warn: (line) => warnings.push(line),
    ensureDeps({ repoRoot, sourceDir }) {
      calls.push([repoRoot, sourceDir]);
      throw new Error("offline");
    },
  };
  const wt = createManagedWorktree(repo, "unit-npm", opts);
  assert.equal(wt.nodeModules, "hardlinked");
  writeFileSync(join(wt.path, "notes.txt"), "wip");
  const archive = archiveWorktree(repo, wt.path, { branch: wt.branch, ledgerRoot: sanctuary });
  assert.ok(archive.removed, JSON.stringify(archive));
  const back = restoreArchivedWorktree(wt.branch, { ...opts, root: sanctuary, repoRoot: repo });
  assert.ok(back.ok, JSON.stringify(back));
  assert.equal(readFileSync(join(wt.path, "node_modules/foo/live"), "utf8"), "ok");
  assert.deepEqual(calls, [[repo, wt.path], [repo, wt.path]]);
  assert.equal(warnings.filter((line) => /dependency sync failed.*offline/.test(line)).length, 2);

  writeFileSync(join(repo, "node_modules/.package-lock.json"), lock);
  const next = createManagedWorktree(repo, "unit-npm-current", opts);
  assert.equal(next.nodeModules, "hardlinked");
  assert.equal(calls.length, 2, "matching installed lock skips ensureDeps");
});

test("idea-2608: an old branch and its archive cannot downgrade shared dependencies", (t) => {
  const root = mkdtempSync(join(tmpdir(), "vs-npm-base-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const upstream = join(root, "upstream");
  const repo = join(root, "repo");
  const sanctuary = join(root, "sanctuary");
  const lock = (version) => JSON.stringify({ packages: { "node_modules/foo": { version } } }) + "\n";
  const commitLock = (version) => {
    writeFileSync(join(upstream, "package-lock.json"), lock(version));
    runGit(["add", "package-lock.json"], upstream);
    runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", `npm ${version}`], upstream);
  };
  initRepo(upstream);
  commitLock("1");
  runGit(["clone", "-q", upstream, repo], root);
  runGit(["branch", "unit-old"], repo);
  commitLock("2");

  const modules = join(repo, "node_modules");
  mkdirSync(join(modules, "foo"), { recursive: true });
  const writeInstalled = (version) => {
    writeFileSync(join(modules, ".package-lock.json"), lock(version));
    writeFileSync(join(modules, "foo/package.json"), JSON.stringify({ version }));
  };
  writeInstalled("1");
  const warnings = [];
  const calls = [];
  const opts = {
    env: { VIBESQUAD_WORKTREES_DIR: sanctuary },
    warn: (line) => warnings.push(line),
    ensureDeps({ sourceDir }) {
      calls.push(sourceDir);
      const text = readFileSync(join(sourceDir, "package-lock.json"), "utf8");
      writeInstalled(JSON.parse(text).packages["node_modules/foo"].version);
    },
  };
  const fresh = createManagedWorktree(repo, "unit-fresh", opts);
  assert.equal(fresh.nodeModules, "hardlinked");
  assert.deepEqual(calls, [fresh.path]);
  assert.equal(readFileSync(join(repo, "package-lock.json"), "utf8"), lock("1"));

  const old = createManagedWorktree(repo, "unit-old", opts);
  assert.equal(old.nodeModules, "hardlinked");
  assert.deepEqual(calls, [fresh.path]);
  assert.match(warnings[0], /unit-old.*differs from the default branch \(origin\/master\) and shared node_modules/);
  assert.equal(readFileSync(join(old.path, "node_modules/.package-lock.json"), "utf8"), lock("2"));
  writeFileSync(join(old.path, "notes.txt"), "wip");
  const archive = archiveWorktree(repo, old.path, { branch: old.branch, ledgerRoot: sanctuary });
  assert.ok(archive.removed, JSON.stringify(archive));
  const restored = restoreArchivedWorktree(old.branch, { ...opts, root: sanctuary, repoRoot: repo });
  assert.ok(restored.ok, JSON.stringify(restored));
  assert.deepEqual(calls, [fresh.path]);
  assert.equal(readFileSync(join(old.path, "package-lock.json"), "utf8"), lock("1"));
  assert.equal(readFileSync(join(old.path, "node_modules/.package-lock.json"), "utf8"), lock("2"));
  assert.equal(warnings.length, 2);
  assert.equal(warnings[1], warnings[0]);
});

test("idea-2066: createManagedWorktree hardlink-clones node_modules (not a writable symlink), isolates deletes/writes, and keeps main intact", async () => {
  const { lstatSync, readFileSync, readdirSync, symlinkSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "vs-nm-"));
  const env = { VIBESQUAD_WORKTREES_DIR: resolve(root, "sanctuary") };
  try {
    const repo = join(root, "repo");
    initRepo(repo);
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "x");
    writeFileSync(join(repo, "node_modules", ".package-lock.json"), '{"lockfileVersion":3}\n');
    symlinkSync(join("..", "pkg", "index.js"), join(repo, "node_modules", ".bin", "pkg"));
    // The real repo ignores `node_modules/` (directory-only pattern); mirror that.
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    runGit(["add", ".gitignore"], repo);
    runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "ignore"], repo);

    const wt = createManagedWorktree(repo, "unit-nm", { env });
    assert.equal(wt.nodeModules, "hardlinked");
    const wtNm = join(wt.path, "node_modules");
    assert.equal(lstatSync(wtNm).isSymbolicLink(), false, "node_modules must be a real dir, not a symlink to main");
    assert.equal(lstatSync(wtNm).isDirectory(), true);
    assert.equal(readFileSync(join(wtNm, "pkg", "index.js"), "utf8"), "x");
    // Hardlinked files share the same inode (no full data copy).
    assert.equal(lstatSync(join(wtNm, "pkg", "index.js")).ino, lstatSync(join(repo, "node_modules", "pkg", "index.js")).ino);
    // Root .package-lock.json is copied (distinct inode) so in-place npm writes never mutate main.
    assert.notEqual(lstatSync(join(wtNm, ".package-lock.json")).ino, lstatSync(join(repo, "node_modules", ".package-lock.json")).ino);
    writeFileSync(join(wtNm, ".package-lock.json"), '{"mutated":true}\n');
    assert.equal(readFileSync(join(repo, "node_modules", ".package-lock.json"), "utf8"), '{"lockfileVersion":3}\n');
    // Untracked: a fresh worktree stays clean.
    assert.equal(runGit(["status", "--porcelain"], wt.path), "");
    // Idempotent: second call leaves it alone.
    assert.equal(linkNodeModules(repo, wt.path), "exists");
    const excludeText = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
    assert.equal(excludeText.split(/\r?\n/).filter((l) => l === "/node_modules").length, 1);

    // Deleting node_modules (including with trailing slash) or replacing packages in the worktree never touches main.
    rmSync(wtNm, { recursive: true, force: true });
    assert.equal(readFileSync(join(repo, "node_modules", "pkg", "index.js"), "utf8"), "x");
    assert.ok(lstatSync(join(repo, "node_modules", ".bin", "pkg")).isSymbolicLink());

    // Recreate and verify sweep removes the worktree while main's node_modules survives.
    assert.equal(linkNodeModules(repo, wt.path), "hardlinked");
    const res = sweepMergedWorktrees(repo, { apply: true, liveCwds: [], freshGraceMs: 0 });
    assert.equal(res.results[0].action, "removed");
    assert.equal(existsSync(wt.path), false);
    assert.equal(readFileSync(join(repo, "node_modules", "pkg", "index.js"), "utf8"), "x");
    assert.deepEqual(readdirSync(join(repo, "node_modules")).sort(), [".bin", ".package-lock.json", "pkg"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("idea-2062: createManagedWorktree hardlink-clones sub-package node_modules when main checkout has them", async () => {
  const { lstatSync, readFileSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "vs-nm-sub-"));
  const env = { VIBESQUAD_WORKTREES_DIR: resolve(root, "sanctuary") };
  try {
    const repo = join(root, "repo");
    initRepo(repo);
    mkdirSync(join(repo, "web", "node_modules", "svelte"), { recursive: true });
    writeFileSync(join(repo, "web", "package.json"), '{"name":"web"}\n');
    writeFileSync(join(repo, "web", "node_modules", "svelte", "index.js"), "export const s = 1;\n");
    writeFileSync(join(repo, ".gitignore"), "node_modules/\n");
    runGit(["add", "web/package.json", ".gitignore"], repo);
    runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "subpkg"], repo);

    const wt = createManagedWorktree(repo, "unit-sub", { env });
    assert.equal(wt.nodeModules, "hardlinked");
    const subNm = join(wt.path, "web", "node_modules");
    assert.equal(lstatSync(subNm).isSymbolicLink(), false);
    assert.equal(readFileSync(join(subNm, "svelte", "index.js"), "utf8"), "export const s = 1;\n");
    rmSync(subNm, { recursive: true, force: true });
    assert.equal(readFileSync(join(repo, "web", "node_modules", "svelte", "index.js"), "utf8"), "export const s = 1;\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("idea-2066: cloneNodeModulesTree falls back to real copy on EXDEV without leaving partial temp dirs", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-nm-exdev-"));
  try {
    const src = join(root, "src", "node_modules");
    const dst = join(root, "dst", "node_modules");
    mkdirSync(join(src, "pkg"), { recursive: true });
    mkdirSync(join(root, "dst"), { recursive: true });
    writeFileSync(join(src, "pkg", "index.js"), "x");
    let copied = 0;
    const mode = cloneNodeModulesTree(src, dst, {
      linkFile: () => {
        throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
      },
      copyFile: (s, d) => {
        copied++;
        writeFileSync(d, readFileSync(s));
      },
    });
    assert.equal(mode, "copied");
    assert.equal(copied, 1);
    assert.equal(readFileSync(join(dst, "pkg", "index.js"), "utf8"), "x");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("w27-m2: linkNodeModules refuses incomplete main node_modules, bounds lock wait, and never deadlocks when lock is already held", async () => {
  const { withFileLockSync } = await import("../server/file-lock.mjs");
  const { createHash } = await import("node:crypto");
  const { realpathSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "vs-nm-m2-"));
  const lockDir = join(root, "deps-locks");
  try {
    const repo = join(root, "repo");
    initRepo(repo);
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "v1");

    // 1. .vs-deps-incomplete marker in main: must refuse to clone and warn clearly.
    writeFileSync(join(repo, "node_modules", ".vs-deps-incomplete"), "1");
    const destIncomplete = join(root, "wt-incomplete");
    mkdirSync(destIncomplete);
    const warnings1 = [];
    const r1 = linkNodeModules(repo, destIncomplete, defaultGit, { warn: (m) => warnings1.push(m), lockDir });
    assert.equal(r1, "incomplete");
    assert.equal(existsSync(join(destIncomplete, "node_modules")), false);
    assert.ok(warnings1.some((w) => /\.vs-deps-incomplete|incomplete/i.test(w)), JSON.stringify(warnings1));
    rmSync(join(repo, "node_modules", ".vs-deps-incomplete"), { force: true });

    // 2. Shared dependency lock held by another process/holder: bounded wait times out with clear warning.
    const lockTarget = join(lockDir, createHash("sha256").update(realpathSync(repo)).digest("hex"));
    mkdirSync(lockDir, { recursive: true });
    // Create a lock file owned by a live external PID (process.ppid) so this process sees it as held by another holder.
    writeFileSync(`${lockTarget}.lock`, JSON.stringify({ pid: process.ppid, startedAt: Date.now(), token: "other-holder" }));
    const destLocked = join(root, "wt-locked");
    mkdirSync(destLocked);
    const warnings2 = [];
    const t0 = Date.now();
    const r2 = linkNodeModules(repo, destLocked, defaultGit, { warn: (m) => warnings2.push(m), lockDir, lockTimeoutMs: 60 });
    const elapsed = Date.now() - t0;
    rmSync(`${lockTarget}.lock`, { force: true });
    assert.equal(r2, "lock-timeout");
    assert.equal(existsSync(join(destLocked, "node_modules")), false);
    assert.ok(elapsed < 5000, `lock wait should be bounded, took ${elapsed}ms`);
    assert.ok(warnings2.some((w) => /dependency lock|timed out/i.test(w)), JSON.stringify(warnings2));

    // 3. Re-entrant: caller already holds the same lock in this process -> must not deadlock and must succeed.
    const destReentrant = join(root, "wt-reentrant");
    mkdirSync(destReentrant);
    const r3 = withFileLockSync(lockTarget, () =>
      linkNodeModules(repo, destReentrant, defaultGit, { lockDir, lockTimeoutMs: 100 }),
    );
    assert.equal(r3, "hardlinked");
    assert.equal(readFileSync(join(destReentrant, "node_modules", "pkg", "index.js"), "utf8"), "v1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("w27-m1: cloneNodeModulesTree skips .cache and .vite tool caches so worktree cache writes never mutate main", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-nm-m1-"));
  try {
    const repo = join(root, "repo");
    initRepo(repo);
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(repo, "node_modules", ".vite", "vitest"), { recursive: true });
    mkdirSync(join(repo, "node_modules", ".cache", "babel"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "ok");
    writeFileSync(join(repo, "node_modules", ".vite", "vitest", "results.json"), "main-vite");
    writeFileSync(join(repo, "node_modules", ".cache", "babel", "entry.json"), "main-cache");

    const dest = join(root, "wt");
    mkdirSync(dest);
    assert.equal(linkNodeModules(repo, dest), "hardlinked");

    assert.equal(existsSync(join(dest, "node_modules", ".vite")), false, ".vite cache must not be linked into worktree");
    assert.equal(existsSync(join(dest, "node_modules", ".cache")), false, ".cache must not be linked into worktree");

    // Writing fresh caches in the worktree must never mutate main's caches.
    mkdirSync(join(dest, "node_modules", ".vite", "vitest"), { recursive: true });
    mkdirSync(join(dest, "node_modules", ".cache", "babel"), { recursive: true });
    writeFileSync(join(dest, "node_modules", ".vite", "vitest", "results.json"), "from-worktree");
    writeFileSync(join(dest, "node_modules", ".cache", "babel", "entry.json"), "from-worktree");
    assert.equal(readFileSync(join(repo, "node_modules", ".vite", "vitest", "results.json"), "utf8"), "main-vite");
    assert.equal(readFileSync(join(repo, "node_modules", ".cache", "babel", "entry.json"), "utf8"), "main-cache");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("w27-l3: dot-folders under node_modules (except .bin) are isolated from main while .bin and regular packages stay linked", async () => {
  const { lstatSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "vs-nm-l3-"));
  try {
    const repo = join(root, "repo");
    initRepo(repo);
    mkdirSync(join(repo, "node_modules", "pkg", "node_modules", ".tmp"), { recursive: true });
    mkdirSync(join(repo, "node_modules", ".tmp"), { recursive: true });
    mkdirSync(join(repo, "node_modules", ".prisma", "client"), { recursive: true });
    mkdirSync(join(repo, "node_modules", ".bin"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "pkg-v1");
    writeFileSync(join(repo, "node_modules", ".bin", "mycli"), "#!/bin/sh\necho ok\n");
    writeFileSync(join(repo, "node_modules", ".tmp", "app.tsbuildinfo"), "main-tsbuildinfo");
    writeFileSync(join(repo, "node_modules", ".prisma", "client", "index.js"), "main-prisma");
    writeFileSync(join(repo, "node_modules", "pkg", "node_modules", ".tmp", "nested.tsbuildinfo"), "main-nested");

    const dest = join(root, "wt");
    mkdirSync(dest);
    assert.equal(linkNodeModules(repo, dest), "hardlinked");

    // Regular package file and .bin are hardlinked.
    assert.equal(
      lstatSync(join(dest, "node_modules", "pkg", "index.js")).ino,
      lstatSync(join(repo, "node_modules", "pkg", "index.js")).ino,
    );
    assert.equal(
      lstatSync(join(dest, "node_modules", ".bin", "mycli")).ino,
      lstatSync(join(repo, "node_modules", ".bin", "mycli")).ino,
    );

    // .prisma and .tmp are copied (isolated inodes), so in-place writes in the worktree never mutate main.
    assert.equal(readFileSync(join(dest, "node_modules", ".prisma", "client", "index.js"), "utf8"), "main-prisma");
    assert.notEqual(
      lstatSync(join(dest, "node_modules", ".prisma", "client", "index.js")).ino,
      lstatSync(join(repo, "node_modules", ".prisma", "client", "index.js")).ino,
    );
    writeFileSync(join(dest, "node_modules", ".tmp", "app.tsbuildinfo"), "wt-tsbuildinfo");
    writeFileSync(join(dest, "node_modules", ".prisma", "client", "index.js"), "wt-prisma");
    writeFileSync(join(dest, "node_modules", "pkg", "node_modules", ".tmp", "nested.tsbuildinfo"), "wt-nested");

    assert.equal(readFileSync(join(repo, "node_modules", ".tmp", "app.tsbuildinfo"), "utf8"), "main-tsbuildinfo");
    assert.equal(readFileSync(join(repo, "node_modules", ".prisma", "client", "index.js"), "utf8"), "main-prisma");
    assert.equal(readFileSync(join(repo, "node_modules", "pkg", "node_modules", ".tmp", "nested.tsbuildinfo"), "utf8"), "main-nested");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("w27-l5: createManagedWorktree retries node_modules clone on an existing worktree after incomplete or lock-timeout", async () => {
  const { createHash } = await import("node:crypto");
  const { realpathSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "vs-nm-l5-"));
  const env = { VIBESQUAD_WORKTREES_DIR: resolve(root, "sanctuary") };
  const lockDir = join(root, "locks");
  try {
    const repo = join(root, "repo");
    initRepo(repo);
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "v1");

    // 1. First create while main is mid-sync (.vs-deps-incomplete) -> returns "incomplete" with retry hint.
    writeFileSync(join(repo, "node_modules", ".vs-deps-incomplete"), "1");
    const wt1 = createManagedWorktree(repo, "unit-l5-inc", { unit: "folder l5", env, lockDir, warn: () => {} });
    assert.equal(wt1.nodeModules, "incomplete");
    assert.ok(wt1.nodeModulesNote?.includes("vs worktree create 'folder l5' --branch unit-l5-inc"), wt1.nodeModulesNote);
    assert.equal(existsSync(join(wt1.path, "node_modules")), false);

    // Clear marker and re-run createManagedWorktree on the same branch: reuses worktree and clones node_modules.
    rmSync(join(repo, "node_modules", ".vs-deps-incomplete"), { force: true });
    const wt1Retry = createManagedWorktree(repo, "unit-l5-inc", { unit: "folder l5", env, lockDir, warn: () => {} });
    assert.equal(wt1Retry.path, wt1.path);
    assert.equal(wt1Retry.reused, true);
    assert.equal(wt1Retry.nodeModules, "hardlinked");
    assert.equal(readFileSync(join(wt1.path, "node_modules", "pkg", "index.js"), "utf8"), "v1");

    // 2. First create while dependency lock is held -> returns "lock-timeout" with retry hint.
    mkdirSync(lockDir, { recursive: true });
    const lockTarget = join(lockDir, createHash("sha256").update(realpathSync(repo)).digest("hex"));
    writeFileSync(`${lockTarget}.lock`, JSON.stringify({ pid: process.ppid, startedAt: Date.now(), token: "busy" }));
    const wt2 = createManagedWorktree(repo, "unit-l5-lock", { env, lockDir, lockTimeoutMs: 40, warn: () => {} });
    rmSync(`${lockTarget}.lock`, { force: true });
    assert.equal(wt2.nodeModules, "lock-timeout");
    assert.ok(wt2.nodeModulesNote?.includes("vs worktree create unit-l5-lock"), wt2.nodeModulesNote);
    assert.equal(existsSync(join(wt2.path, "node_modules")), false);

    // Lock released; re-run createManagedWorktree on the same branch -> clones node_modules.
    const wt2Retry = createManagedWorktree(repo, "unit-l5-lock", { env, lockDir, lockTimeoutMs: 40, warn: () => {} });
    assert.equal(wt2Retry.path, wt2.path);
    assert.equal(wt2Retry.reused, true);
    assert.equal(wt2Retry.nodeModules, "hardlinked");
    assert.equal(readFileSync(join(wt2.path, "node_modules", "pkg", "index.js"), "utf8"), "v1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("w27-l4: linkNodeModulesAsync and createManagedWorktreeAsync wait for the dependency lock without blocking the event loop", async () => {
  const { createHash } = await import("node:crypto");
  const { realpathSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "vs-nm-l4-"));
  const env = { VIBESQUAD_WORKTREES_DIR: resolve(root, "sanctuary") };
  const lockDir = join(root, "locks");
  try {
    const repo = join(root, "repo");
    initRepo(repo);
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "v1");

    mkdirSync(lockDir, { recursive: true });
    const lockTarget = join(lockDir, createHash("sha256").update(realpathSync(repo)).digest("hex"));
    writeFileSync(`${lockTarget}.lock`, JSON.stringify({ pid: process.ppid, startedAt: Date.now(), token: "busy" }));

    // 1. While waiting on a held lock for 200ms, timers must keep firing (no event-loop freeze).
    const dest = join(root, "wt-async");
    mkdirSync(dest);
    let ticks = 0;
    const iv = setInterval(() => { ticks++; }, 10);
    const warnings = [];
    const status = await linkNodeModulesAsync(repo, dest, defaultGit, { warn: (m) => warnings.push(m), lockDir, lockTimeoutMs: 200 });
    clearInterval(iv);
    assert.equal(status, "lock-timeout");
    assert.ok(ticks >= 5, `expected event loop to keep ticking during 200ms async lock wait, got ${ticks} ticks`);
    assert.ok(warnings.some((w) => /timed out|dependency lock/i.test(w)), JSON.stringify(warnings));

    // 2. createManagedWorktreeAsync runs prepareManagedWorktreeCheckoutAsync and waits asynchronously on the lock,
    // succeeding as soon as the lock is released mid-wait.
    // Guard both phases:
    // - prepare phase must yield to the event loop before `.git` is created (catches reverting prepare to sync
    //   without relying on wall-clock timing under CPU load).
    // - lock-wait phase releases only after the worktree checkout exists AND >= 5 separate 10ms timer turns have fired
    //   after it, so heavy CPU load cannot release the lock prematurely while a blocking lock wait still times out.
    const expectedWtGit = join(resolveManagedWorktreePath(repo, "unit-l4-async", env), ".git");
    let wtCreatedSeen = false;
    let preCreateImmediate = false;
    let postCreateTicks = 0;
    let released = false;
    const iv2 = setInterval(() => {
      if (!wtCreatedSeen) {
        if (existsSync(expectedWtGit)) wtCreatedSeen = true;
        return;
      }
      postCreateTicks++;
      if (postCreateTicks >= 5 && !released) {
        released = true;
        rmSync(`${lockTarget}.lock`, { force: true });
        clearInterval(iv2);
      }
    }, 10);
    let wt;
    let imm;
    try {
      const wtPromise = createManagedWorktreeAsync(repo, "unit-l4-async", { env, lockDir, lockTimeoutMs: 5000, warn: () => {} });
      assert.equal(existsSync(expectedWtGit), false, "expected createManagedWorktreeAsync prepare step not to create .git synchronously");
      imm = setImmediate(() => {
        if (!existsSync(expectedWtGit)) preCreateImmediate = true;
      });
      wt = await wtPromise;
    } finally {
      clearImmediate(imm);
      clearInterval(iv2);
    }
    assert.equal(preCreateImmediate, true, "expected event loop to turn before createManagedWorktreeAsync created .git");
    assert.equal(released, true, `expected lock to stay held until >= 5 post-checkout ticks fired, got ${postCreateTicks}`);
    assert.equal(wt.nodeModules, "hardlinked");
    assert.ok(postCreateTicks >= 5, `expected event loop to tick while createManagedWorktreeAsync waited for lock, got ${postCreateTicks} ticks`);
    assert.equal(readFileSync(join(wt.path, "node_modules", "pkg", "index.js"), "utf8"), "v1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("defaultGitAsync supports text, buffer, stdin input, error status, and timeout", async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-git-async-"));
  try {
    const repo = join(root, "repo");
    initRepo(repo);
    assert.equal(await defaultGitAsync(["rev-parse", "--abbrev-ref", "HEAD"], repo), "master");
    const raw = await defaultGitAsync(["rev-parse", "--abbrev-ref", "HEAD"], repo, { buffer: true });
    assert.ok(Buffer.isBuffer(raw));
    assert.equal(raw.toString("utf8"), "master\n");
    const oid = await defaultGitAsync(["hash-object", "--stdin"], repo, { input: "hello\n" });
    assert.match(oid, /^[0-9a-f]{40}$/);
    await assert.rejects(
      () => defaultGitAsync(["rev-parse", "--verify", "refs/heads/does-not-exist"], repo),
      (err) => err.status !== 0 && typeof err.stderr === "string",
    );
    const { EventEmitter } = await import("node:events");
    let killed = [];
    const fakeSpawn = () => {
      const child = new EventEmitter();
      child.pid = 424242;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      return child;
    };
    await assert.rejects(
      () => defaultGitAsync(["status"], repo, {
        platform: "linux",
        timeoutMs: 30,
        spawnImpl: fakeSpawn,
        kill: (pids) => { killed = pids; },
      }),
      (err) => err.code === "ETIMEDOUT" && err.killed === true,
    );
    assert.deepEqual(killed, [424242]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("w27-m3: cross-device EXDEV falls back to a real copy instead of leaving no node_modules or symlinking main", async () => {
  const { lstatSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "vs-nm-m3-"));
  try {
    const repo = join(root, "repo");
    initRepo(repo);
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "pkg", "a.js"), "a");
    writeFileSync(join(repo, "node_modules", "pkg", "b.js"), "b");

    const dest = join(root, "wt");
    mkdirSync(dest);
    const warnings = [];
    let linkCalls = 0;
    const status = linkNodeModules(repo, dest, defaultGit, {
      warn: (m) => warnings.push(m),
      linkFile: () => {
        linkCalls++;
        throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
      },
    });
    assert.equal(status, "copied");
    assert.equal(linkCalls, 1, "should stop trying linkFile after first EXDEV");
    const wtNm = join(dest, "node_modules");
    assert.equal(lstatSync(wtNm).isSymbolicLink(), false, "must never fall back to a writable symlink");
    assert.equal(lstatSync(wtNm).isDirectory(), true);
    assert.equal(readFileSync(join(wtNm, "pkg", "a.js"), "utf8"), "a");
    assert.equal(readFileSync(join(wtNm, "pkg", "b.js"), "utf8"), "b");
    assert.notEqual(lstatSync(join(wtNm, "pkg", "a.js")).ino, lstatSync(join(repo, "node_modules", "pkg", "a.js")).ino);
    assert.ok(warnings.some((w) => /different volume|full copy/i.test(w)), JSON.stringify(warnings));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("w27-l1: .vs-nm-clone-* is excluded from git and dead leftovers are cleared on next create", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-nm-l1-"));
  const env = { VIBESQUAD_WORKTREES_DIR: resolve(root, "sanctuary") };
  try {
    const repo = join(root, "repo");
    initRepo(repo);
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "x");

    const wt = createManagedWorktree(repo, "unit-l1", { env });
    // Even if a crash mid-clone leaves .vs-nm-clone-<uuid> in the worktree root, git must ignore it.
    const leftover = join(wt.path, ".vs-nm-clone-dead-1234");
    mkdirSync(join(leftover, "pkg"), { recursive: true });
    writeFileSync(join(leftover, "pkg", "index.js"), "partial");
    assert.equal(runGit(["status", "--porcelain"], wt.path), "", "leftover .vs-nm-clone-* must be git-excluded");

    // Next linkNodeModules run on that worktree clears the dead leftover.
    rmSync(join(wt.path, "node_modules"), { recursive: true, force: true });
    assert.equal(linkNodeModules(repo, wt.path), "hardlinked");
    assert.equal(existsSync(leftover), false, "dead .vs-nm-clone-* leftover must be removed on next create");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("linkNodeModules skips when the main checkout has no node_modules, and never replaces a real folder", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-nm2-"));
  try {
    const repo = join(root, "repo");
    initRepo(repo);
    const dest = join(root, "dest");
    mkdirSync(dest);
    assert.equal(linkNodeModules(repo, dest), "no-source");
    mkdirSync(join(repo, "node_modules"));
    mkdirSync(join(dest, "node_modules"));
    assert.equal(linkNodeModules(repo, dest), "exists");
    assert.equal(unlinkNodeModulesLink(dest), false);
    assert.ok(existsSync(join(dest, "node_modules")));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ── idea-1090: .venv junction (same primitive as node_modules; the delete path is Tier A) ─────────────────────

/** A repo whose main checkout has a real .venv with a sentinel, ignored the way Python projects do (`.venv/`). */
function initVenvRepo(root) {
  const repo = join(root, "repo");
  initRepo(repo);
  mkdirSync(join(repo, ".venv", "lib", "site-packages"), { recursive: true });
  writeFileSync(join(repo, ".venv", "pyvenv.cfg"), "home = /usr/bin\n");
  writeFileSync(join(repo, ".venv", "lib", "site-packages", "SENTINEL"), "keep-me");
  writeFileSync(join(repo, ".gitignore"), ".venv/\n");
  runGit(["add", ".gitignore"], repo);
  runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "ignore"], repo);
  return repo;
}

const assertMainVenvIntact = async (repo) => {
  const { lstatSync, readFileSync, readdirSync } = await import("node:fs");
  assert.ok(lstatSync(join(repo, ".venv")).isDirectory());
  assert.equal(lstatSync(join(repo, ".venv")).isSymbolicLink(), false);
  assert.equal(readFileSync(join(repo, ".venv", "lib", "site-packages", "SENTINEL"), "utf8"), "keep-me");
  assert.equal(readFileSync(join(repo, ".venv", "pyvenv.cfg"), "utf8"), "home = /usr/bin\n");
  assert.deepEqual(readdirSync(join(repo, ".venv")).sort(), ["lib", "pyvenv.cfg"]);
};

test("createManagedWorktree links .venv, keeps it untracked, adds /.venv to info/exclude once, and reports venv", async () => {
  const { lstatSync, readFileSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "vs-venv-"));
  const env = { VIBESQUAD_WORKTREES_DIR: resolve(root, "sanctuary") };
  try {
    const repo = initVenvRepo(root);
    const wt = createManagedWorktree(repo, "unit-venv", { env });
    assert.equal(wt.venv, "linked");
    assert.equal(wt.nodeModules, "no-source"); // node_modules result unchanged for a repo without one
    assert.ok(lstatSync(join(wt.path, ".venv")).isSymbolicLink());
    assert.equal(readFileSync(join(wt.path, ".venv", "lib", "site-packages", "SENTINEL"), "utf8"), "keep-me");
    // `.venv/` matches only a directory and git sees the link as a symlink: info/exclude keeps it untracked.
    assert.equal(runGit(["status", "--porcelain"], wt.path), "");
    assert.equal(linkVenv(repo, wt.path), "exists"); // idempotent
    const wt2 = createManagedWorktree(repo, "unit-venv-2", { env });
    assert.equal(wt2.venv, "linked");
    const excludeText = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
    assert.equal(excludeText.split(/\r?\n/).filter((l) => l === "/.venv").length, 1);
    assert.equal(excludeText.split(/\r?\n/).filter((l) => l === "/node_modules").length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("linkVenv skips when main has no .venv or only a .venv link, and never replaces a .venv (real or link) in the worktree", async () => {
  const { lstatSync, readFileSync, readlinkSync, symlinkSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "vs-venv2-"));
  const env = { VIBESQUAD_WORKTREES_DIR: resolve(root, "sanctuary") };
  try {
    const bare = join(root, "bare");
    initRepo(bare);
    const wt = createManagedWorktree(bare, "unit-novenv", { env });
    assert.equal(wt.venv, "no-source");
    assert.equal(existsSync(join(wt.path, ".venv")), false);
    // Main's .venv is itself a link (not a real dir): not linked.
    mkdirSync(join(root, "elsewhere"));
    symlinkSync(join(root, "elsewhere"), join(bare, ".venv"), "junction");
    assert.equal(linkVenv(bare, wt.path), "no-source");
    assert.equal(existsSync(join(wt.path, ".venv")), false);

    const repo = initVenvRepo(root);
    const dest = join(root, "dest");
    mkdirSync(join(dest, ".venv"), { recursive: true });
    writeFileSync(join(dest, ".venv", "own"), "worktree-venv");
    assert.equal(linkVenv(repo, dest), "exists");
    assert.equal(lstatSync(join(dest, ".venv")).isSymbolicLink(), false);
    assert.equal(readFileSync(join(dest, ".venv", "own"), "utf8"), "worktree-venv");
    // An existing .venv link elsewhere is left pointing where it was.
    const dest2 = join(root, "dest2");
    mkdirSync(dest2);
    symlinkSync(join(root, "elsewhere"), join(dest2, ".venv"), "junction");
    assert.equal(linkVenv(repo, dest2), "exists");
    assert.equal(resolve(readlinkSync(join(dest2, ".venv"))), resolve(root, "elsewhere"));
    // A real .venv is never detached (and never emptied) by the removal helper.
    assert.deepEqual(detachDependencyLinks(dest), []);
    assert.equal(readFileSync(join(dest, ".venv", "own"), "utf8"), "worktree-venv");
    await assertMainVenvIntact(repo);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sweep removes a worktree with a .venv link and leaves main's .venv and its sentinel intact", async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-venv3-"));
  const env = { VIBESQUAD_WORKTREES_DIR: resolve(root, "sanctuary") };
  try {
    const repo = initVenvRepo(root);
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "x");
    const wt = createManagedWorktree(repo, "unit-venv-sweep", { env });
    assert.equal(wt.venv, "linked");
    assert.equal(wt.nodeModules, "hardlinked");
    const res = sweepMergedWorktrees(repo, { apply: true, liveCwds: [], freshGraceMs: 0 });
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].action, "removed");
    assert.equal(existsSync(wt.path), false);
    await assertMainVenvIntact(repo);
    const { readFileSync } = await import("node:fs");
    assert.equal(readFileSync(join(repo, "node_modules", "pkg", "index.js"), "utf8"), "x");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("removeTeamWorktrees detaches the .venv link before git removes the worktree; main's .venv survives", async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-venv4-"));
  const env = { VIBESQUAD_WORKTREES_DIR: resolve(root, "sanctuary") };
  try {
    const repo = initVenvRepo(root);
    const wt = createManagedWorktree(repo, "unit-venv-rm", { env });
    assert.equal(wt.venv, "linked");
    const [r] = removeTeamWorktrees([{ path: wt.path, branch: "unit-venv-rm" }]);
    assert.equal(r.worktree, "removed", r.reason);
    assert.equal(existsSync(wt.path), false);
    await assertMainVenvIntact(repo);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a .venv link that will not detach fails closed: removeTeamWorktrees keeps the worktree, detachDependencyLinks throws", async () => {
  const { lstatSync } = await import("node:fs");
  const root = mkdtempSync(join(tmpdir(), "vs-venv5-"));
  const env = { VIBESQUAD_WORKTREES_DIR: resolve(root, "sanctuary") };
  try {
    const repo = initVenvRepo(root);
    const wt = createManagedWorktree(repo, "unit-venv-stuck", { env });
    // The unlink silently does nothing: must throw, never fall through to a removal; an unlink that throws propagates.
    assert.throws(() => detachDependencyLinks(wt.path, { unlinkLink: () => {} }), { code: "ELINK" });
    assert.throws(() => detachDependencyLinks(wt.path, { unlinkLink: () => { throw Object.assign(new Error("busy"), { code: "EBUSY" }); } }), { code: "EBUSY" });
    // idea-1090 review M: an lstat error other than ENOENT (EPERM here) aborts instead of reading as "no link".
    const eperm = (p) => {
      if (/[\\/]\.venv$/.test(p)) throw Object.assign(new Error("denied"), { code: "EPERM" });
      return lstatSync(p);
    };
    assert.throws(() => detachDependencyLinks(wt.path, { lstat: eperm }), { code: "EPERM" });
    const [rp] = removeTeamWorktrees([{ path: wt.path, branch: "unit-venv-stuck" }], { lstat: eperm });
    assert.equal(rp.worktree, "kept");
    assert.match(rp.reason, /dependency link not detached \(EPERM\)/);
    assert.ok(existsSync(wt.path));
    assert.ok(lstatSync(join(wt.path, ".venv")).isSymbolicLink(), "link left attached, worktree not removed");
    // git prints worktree paths with forward slashes on win32 (C:/Users/...): compare resolved paths, not raw text
    const listed = runGit(["worktree", "list", "--porcelain"], repo).split("\n").filter((l) => l.startsWith("worktree ")).map((l) => resolve(l.slice(9)));
    assert.equal(listed.includes(resolve(wt.path)), true, `${wt.path} not in ${JSON.stringify(listed)}`);
    await assertMainVenvIntact(repo);
    // ENOENT (no link at all) still reads as nothing to detach.
    assert.deepEqual(detachDependencyLinks(join(root, "repo")), []);
    // removeTeamWorktrees on a worktree whose .venv link cannot be removed (read-only parent) keeps it.
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const { chmodSync } = await import("node:fs");
      chmodSync(wt.path, 0o555);
      try {
        const [r] = removeTeamWorktrees([{ path: wt.path, branch: "unit-venv-stuck" }]);
        assert.equal(r.worktree, "kept");
        assert.match(r.reason, /dependency link not detached/);
        assert.ok(existsSync(join(wt.path, ".venv")));
      } finally {
        chmodSync(wt.path, 0o755);
      }
    }
    await assertMainVenvIntact(repo);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// idea-332: no master/main branch containing unrelated history; the worktree branches from the repo's current branch.
test("defaultBaseRef picks the main checkout's current branch when it is not master/main", async () => {
  const { defaultBaseRef } = await import("../cli/vs.mjs");
  const repo = mkdtempSync(join(tmpdir(), "vs-base-"));
  try {
    const g = (...a) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: repo, encoding: "utf8" });
    g("init", "-q", "-b", "dev");
    writeFileSync(join(repo, "a.txt"), "a");
    g("add", "."); g("commit", "-q", "-m", "init");
    assert.equal(defaultBaseRef(repo), "dev");
    g("branch", "master"); // a stray master must not win over the checked-out dev
    assert.equal(defaultBaseRef(repo), "dev");
    g("checkout", "-q", "--detach");
    assert.equal(defaultBaseRef(repo), "master");
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

// ── idea-1376: fetch origin + base new unit worktrees on origin/<default> ─────

const VS_CLI = resolve(import.meta.dirname, "..", "cli", "vs.mjs");

/** Set up a bare `origin`, an upstream `pusher` checkout, and a shared `clone` checkout on `branch`. */
function initOriginAndClone(root, { branch = "master" } = {}) {
  const origin = join(root, "origin.git");
  const pusher = join(root, "pusher");
  const clone = join(root, "clone");
  execFileSync("git", ["init", "-q", "--bare", `-b`, branch, origin], { windowsHide: true });
  execFileSync("git", ["init", "-q", `-b`, branch, pusher], { windowsHide: true });
  runGit(["config", "core.autocrlf", "false"], pusher); // Windows autocrlf would turn the fixtures' LF into CRLF
  runGit(["remote", "add", "origin", origin], pusher);
  writeFileSync(join(pusher, "file.txt"), "v1\n");
  runGit(["add", "file.txt"], pusher);
  runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "c1"], pusher);
  runGit(["push", "-q", "-u", "origin", branch], pusher);
  execFileSync("git", ["clone", "-q", "-c", "core.autocrlf=false", origin, clone], { windowsHide: true });
  return { origin, pusher, clone, baseSha: runGit(["rev-parse", "HEAD"], clone) };
}

test("idea-1376: vs worktree create fetches origin and bases new unit branches on origin/<default> without touching main checkout", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-wt-origin-"));
  const wtDir = join(root, "sanctuary");
  const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: wtDir };
  try {
    const { pusher, clone, baseSha } = initOriginAndClone(root, { branch: "master" });

    // Advance origin/master while clone's local master lags behind and has uncommitted edits in its working tree.
    writeFileSync(join(pusher, "file.txt"), "v2-from-origin\n");
    runGit(["add", "file.txt"], pusher);
    runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "c2-origin"], pusher);
    runGit(["push", "-q", "origin", "master"], pusher);
    const originTip = runGit(["rev-parse", "HEAD"], pusher);
    assert.notEqual(originTip, baseSha);

    writeFileSync(join(clone, "file.txt"), "local-dirty-edit\n");
    writeFileSync(join(clone, "untracked.tmp"), "keep-untracked\n");

    const r = spawnSync(process.execPath, [VS_CLI, "worktree", "create", "unit-1376-fresh"], {
      cwd: clone,
      env,
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, "");
    const wtPath = r.stdout.trim();
    assert.equal(wtPath, resolve(wtDir, "clone", "unit-1376-fresh"));

    // New branch sits at origin/master tip, with no upstream tracking origin/master.
    assert.equal(runGit(["rev-parse", "HEAD"], wtPath), originTip);
    assert.equal(runGit(["rev-parse", "refs/heads/unit-1376-fresh"], clone), originTip);
    assert.equal(readFileSync(join(wtPath, "file.txt"), "utf8"), "v2-from-origin\n");
    const up = spawnSync("git", ["config", "--get", "branch.unit-1376-fresh.merge"], { cwd: clone, encoding: "utf8" });
    assert.notEqual(up.status, 0, "new unit branch must not track origin/master as upstream");

    // Main checkout's local master and dirty working tree are untouched.
    assert.equal(runGit(["rev-parse", "refs/heads/master"], clone), baseSha);
    assert.equal(readFileSync(join(clone, "file.txt"), "utf8"), "local-dirty-edit\n");
    assert.equal(readFileSync(join(clone, "untracked.tmp"), "utf8"), "keep-untracked\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("idea-1376: createManagedWorktree also honors non-master default branch (origin/main) when local main lags", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-wt-main-"));
  const env = { VIBESQUAD_WORKTREES_DIR: join(root, "sanctuary") };
  try {
    const { pusher, clone, baseSha } = initOriginAndClone(root, { branch: "main" });
    writeFileSync(join(pusher, "main.txt"), "ahead\n");
    runGit(["add", "main.txt"], pusher);
    runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "main-c2"], pusher);
    runGit(["push", "-q", "origin", "main"], pusher);
    const originTip = runGit(["rev-parse", "HEAD"], pusher);

    const warnings = [];
    const wt = createManagedWorktree(clone, "unit-1376-main", { env, warn: (m) => warnings.push(m) });
    assert.deepEqual(warnings, []);
    assert.equal(runGit(["rev-parse", "HEAD"], wt.path), originTip);
    assert.equal(runGit(["rev-parse", "refs/heads/main"], clone), baseSha);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("idea-1376: fetch failure falls back to local default branch and prints a one-line warning naming both shas", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-wt-offline-"));
  const wtDir = join(root, "sanctuary");
  const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: wtDir };
  try {
    const { pusher, clone, baseSha } = initOriginAndClone(root, { branch: "master" });

    // Give cached origin/master a distinct sha from local master, then advance origin again and take it offline.
    writeFileSync(join(pusher, "file.txt"), "v2-cached\n");
    runGit(["add", "file.txt"], pusher);
    runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "c2-cached"], pusher);
    runGit(["push", "-q", "origin", "master"], pusher);
    const cachedOriginSha = runGit(["rev-parse", "HEAD"], pusher);
    runGit(["fetch", "-q", "origin"], clone);
    assert.equal(runGit(["rev-parse", "refs/heads/master"], clone), baseSha);
    assert.equal(runGit(["rev-parse", "refs/remotes/origin/master"], clone), cachedOriginSha);

    writeFileSync(join(pusher, "file.txt"), "v3-unreachable\n");
    runGit(["add", "file.txt"], pusher);
    runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "c3-offline"], pusher);
    runGit(["push", "-q", "origin", "master"], pusher);

    runGit(["remote", "set-url", "origin", join(root, "missing-origin.git")], clone);

    const r = spawnSync(process.execPath, [VS_CLI, "worktree", "create", "unit-1376-offline"], {
      cwd: clone,
      env,
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    const wtPath = r.stdout.trim();
    assert.equal(wtPath, resolve(wtDir, "clone", "unit-1376-offline"));
    assert.equal(runGit(["rev-parse", "HEAD"], wtPath), baseSha);

    const errLines = r.stderr.trim().split(/\r?\n/);
    assert.equal(errLines.length, 1, `expected a one-line warning, got: ${JSON.stringify(r.stderr)}`);
    assert.match(errLines[0], /^Warning: git fetch origin failed /);
    assert.ok(errLines[0].includes(baseSha.slice(0, 8)), `warning missing local sha ${baseSha.slice(0, 8)}: ${errLines[0]}`);
    assert.ok(
      errLines[0].includes(cachedOriginSha.slice(0, 8)),
      `warning missing cached origin sha ${cachedOriginSha.slice(0, 8)}: ${errLines[0]}`,
    );

    // Also verify bounded timeout + GIT_TERMINAL_PROMPT=0 on the git seam when fetch times out.
    const fetchCalls = [];
    const warnings = [];
    const timedOutGit = (args, cwd, opts) => {
      if (args[0] === "fetch") {
        fetchCalls.push({ args, opts });
        throw Object.assign(
          new Error("spawnSync git ETIMEDOUT"),
          { code: "ETIMEDOUT", stderr: "fatal: unable to access 'https://tok:ghp_secret123@example.com/r.git/': timed out\nsecond line" },
        );
      }
      return defaultGit(args, cwd, opts);
    };
    const base = resolveWorktreeBase(clone, { git: timedOutGit, warn: (m) => warnings.push(m), fetchTimeoutMs: 4321 });
    assert.equal(base.baseRef, "master");
    assert.equal(base.fetched, false);
    assert.equal(fetchCalls.length, 1);
    assert.deepEqual(fetchCalls[0].args, ["fetch", "--quiet", "--no-tags", "origin"]);
    assert.equal(fetchCalls[0].opts?.timeoutMs, 4321);
    assert.equal(fetchCalls[0].opts?.env?.GIT_TERMINAL_PROMPT, "0");
    assert.equal(WORKTREE_CREATE_FETCH_TIMEOUT_MS, 30_000);
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0].includes("\n"), false);
    assert.equal(warnings[0].includes("ghp_secret123"), false, "embedded URL credentials must be redacted");
    assert.ok(warnings[0].includes("https://<redacted>@example.com/r.git/"));
    assert.ok(warnings[0].includes(baseSha.slice(0, 8)));
    assert.ok(warnings[0].includes(cachedOriginSha.slice(0, 8)));

    // Option-injection guards on branch and baseRef.
    assert.throws(() => createManagedWorktree(clone, "-bad", { env }), /invalid worktree branch/);
    assert.throws(() => createManagedWorktree(clone, "unit-1376-opt", { env, baseRef: "--detach" }), /invalid worktree baseRef/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("idea-1376: an existing branch is untouched (never reset to origin/<default>)", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-wt-existing-"));
  const wtDir = join(root, "sanctuary");
  const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: wtDir };
  try {
    const { pusher, clone, baseSha } = initOriginAndClone(root, { branch: "master" });

    // Create an existing local unit branch with its own commit (worktree not yet in sanctuary).
    const tmpWt = join(root, "seed-wt");
    runGit(["worktree", "add", "-q", "-b", "unit-1376-existing", tmpWt, "master"], clone);
    writeFileSync(join(tmpWt, "unit.txt"), "mine\n");
    runGit(["add", "unit.txt"], tmpWt);
    runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "unit work"], tmpWt);
    const existingSha = runGit(["rev-parse", "HEAD"], tmpWt);
    runGit(["worktree", "remove", tmpWt], clone);

    // Advance origin/master past both baseSha and existingSha.
    writeFileSync(join(pusher, "file.txt"), "origin-ahead\n");
    runGit(["add", "file.txt"], pusher);
    runGit(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "origin-c2"], pusher);
    runGit(["push", "-q", "origin", "master"], pusher);
    const originTip = runGit(["rev-parse", "HEAD"], pusher);
    assert.notEqual(existingSha, originTip);
    assert.notEqual(existingSha, baseSha);

    // 1. Checking out the existing branch into the sanctuary preserves its commit (does not reset to origin/master).
    const r1 = spawnSync(process.execPath, [VS_CLI, "worktree", "create", "unit-1376-existing"], {
      cwd: clone,
      env,
      encoding: "utf8",
    });
    assert.equal(r1.status, 0, r1.stderr);
    const wtPath = r1.stdout.trim();
    assert.equal(runGit(["rev-parse", "HEAD"], wtPath), existingSha);
    assert.equal(runGit(["rev-parse", "refs/heads/unit-1376-existing"], clone), existingSha);
    assert.equal(readFileSync(join(wtPath, "unit.txt"), "utf8"), "mine\n");

    // 2. Re-running `vs worktree create` when the worktree folder already exists also leaves the branch and dirty tree untouched.
    writeFileSync(join(wtPath, "unit.txt"), "mine-dirty\n");
    const r2 = spawnSync(process.execPath, [VS_CLI, "worktree", "create", "unit-1376-existing"], {
      cwd: clone,
      env,
      encoding: "utf8",
    });
    assert.notEqual(r2.status, 0);
    assert.equal(runGit(["rev-parse", "HEAD"], wtPath), existingSha);
    assert.equal(runGit(["rev-parse", "refs/heads/unit-1376-existing"], clone), existingSha);
    assert.equal(readFileSync(join(wtPath, "unit.txt"), "utf8"), "mine-dirty\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("idea-1420 A3: createManagedWorktree errors when the branch is already checked out elsewhere", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-sanctuary-1420-a3-"));
  const wtDir = resolve(root, "sanctuary");
  const env = { VIBESQUAD_WORKTREES_DIR: wtDir };
  try {
    const repo = join(root, "repo");
    initRepo(repo, { branch: "master" });
    // Main checkout currently has `master` checked out; creating a managed worktree for `master` must error.
    assert.throws(
      () => createManagedWorktree(repo, "master", { env }),
      /already used by worktree|already checked out/i,
    );
    // Also error if a branch is checked out in another linked worktree outside the target path.
    const otherWt = join(root, "other-wt");
    runGit(["worktree", "add", "-b", "feat-1420", otherWt, "master"], repo);
    assert.throws(
      () => createManagedWorktree(repo, "feat-1420", { env }),
      /already used by worktree|already checked out/i,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("idea-3150: pruneWorktreeEntry and sweepMergedWorktrees remove only target metadata and spare moved or locked worktrees", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-sanctuary-3150-"));
  const wtDir = resolve(root, "sanctuary");
  const env = { VIBESQUAD_WORKTREES_DIR: wtDir };
  try {
    const repo = join(root, "repo");
    initRepo(repo, { branch: "master" });

    // 1. A merged worktree that will be swept.
    const merged = createManagedWorktree(repo, "unit-merged-3150", { env });
    // 2. An unrelated worktree that gets moved before `git worktree repair`.
    const otherWt = join(root, "other-3150");
    const movedWt = join(root, "other-3150-moved");
    runGit(["worktree", "add", "-b", "other-3150", otherWt, "master"], repo);
    writeFileSync(join(otherWt, "wip.txt"), "staged");
    runGit(["add", "wip.txt"], otherWt);
    rmSync(movedWt, { recursive: true, force: true });
    renameSync(otherWt, movedWt);
    const otherAdmin = join(repo, ".git", "worktrees", "other-3150");
    assert.ok(existsSync(otherAdmin));

    // Sweep removes `unit-merged-3150` without touching `other-3150`'s admin metadata.
    const res = sweepMergedWorktrees(repo, { targetBranch: "master", apply: true, liveCwds: [], freshGraceMs: 0 });
    const swept = res.results.find((r) => r.branch === "unit-merged-3150");
    assert.equal(swept?.action, "removed");
    assert.ok(!existsSync(merged.path));
    assert.ok(existsSync(otherAdmin), "sweepMergedWorktrees must not prune unrelated moved worktree metadata");

    // 3. pruneWorktreeEntry refuses to remove locked or still-existing entries, and removes unlocked missing entries matching target only.
    const lockedWt = join(root, "locked-3150");
    runGit(["worktree", "add", "--lock", "-b", "locked-3150", lockedWt, "master"], repo);
    rmSync(lockedWt, { recursive: true, force: true });
    const lockedAdmin = join(repo, ".git", "worktrees", "locked-3150");
    assert.equal(pruneWorktreeEntry(repo, lockedWt), false);
    assert.ok(existsSync(lockedAdmin), "locked worktree entry must never be pruned");

    const liveWt = join(root, "live-3150");
    runGit(["worktree", "add", "-b", "live-3150", liveWt, "master"], repo);
    const liveAdmin = join(repo, ".git", "worktrees", "live-3150");
    assert.equal(pruneWorktreeEntry(repo, liveWt), false);
    assert.ok(existsSync(liveAdmin), "existing worktree entry must never be pruned");

    // 4. u10-followups: pruneWorktreeEntry deletes ONLY the target missing unlocked entry, leaving another missing unlocked entry intact.
    const targetWt = join(root, "target-3150");
    const siblingWt = join(root, "sibling-3150");
    runGit(["worktree", "add", "-b", "target-3150", targetWt, "master"], repo);
    runGit(["worktree", "add", "-b", "sibling-3150", siblingWt, "master"], repo);
    rmSync(targetWt, { recursive: true, force: true });
    rmSync(siblingWt, { recursive: true, force: true });
    const targetAdmin = join(repo, ".git", "worktrees", "target-3150");
    const siblingAdmin = join(repo, ".git", "worktrees", "sibling-3150");
    assert.ok(existsSync(targetAdmin) && existsSync(siblingAdmin));
    assert.equal(pruneWorktreeEntry(repo, targetWt), true, "missing unlocked target entry is pruned");
    assert.equal(existsSync(targetAdmin), false, "target metadata removed");
    assert.equal(existsSync(siblingAdmin), true, "sibling missing unlocked metadata untouched");

    // Repairing the moved worktree still works.
    runGit(["worktree", "repair", movedWt], repo);
    assert.match(runGit(["status", "--short"], movedWt), /A\s+wip\.txt/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("w27-rework M2: colliding repo folder names never reuse another repo's worktree (sync & async)", async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-nm-m2-collide-"));
  const env = { VIBESQUAD_WORKTREES_DIR: resolve(root, "sanctuary") };
  const lockDir = join(root, "locks");
  try {
    const repoA = join(root, "a", "proj");
    const repoB = join(root, "b", "proj");
    initRepo(repoA);
    initRepo(repoB);
    mkdirSync(join(repoA, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repoA, "node_modules", "pkg", "index.js"), "from-A");
    mkdirSync(join(repoB, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repoB, "node_modules", "pkg", "index.js"), "from-B");

    // Repo A creates the managed worktree on `shared-branch`, then loses node_modules (simulating incomplete/timeout).
    const wtA = createManagedWorktree(repoA, "shared-branch", { env, lockDir, warn: () => {} });
    rmSync(join(wtA.path, "node_modules"), { recursive: true, force: true });
    assert.equal(existsSync(join(wtA.path, "node_modules")), false);
    const markerFile = join(wtA.path, "repo-a-marker.txt");
    writeFileSync(markerFile, "keep-A");

    // Repo B also has a branch named `shared-branch`.
    runGit(["branch", "shared-branch"], repoB);

    // Sync: must refuse instead of reusing A's worktree or cloning B's node_modules into it.
    assert.throws(
      () => createManagedWorktree(repoB, "shared-branch", { env, lockDir, warn: () => {} }),
      /already exists/i,
    );
    assert.equal(existsSync(join(wtA.path, "node_modules")), false, "sync must not clone B's node_modules into A's worktree");
    assert.equal(readFileSync(markerFile, "utf8"), "keep-A");

    // Async: must also refuse instead of reusing A's worktree or cloning B's node_modules into it.
    await assert.rejects(
      () => createManagedWorktreeAsync(repoB, "shared-branch", { env, lockDir, warn: () => {} }),
      /already exists/i,
    );
    assert.equal(existsSync(join(wtA.path, "node_modules")), false, "async must not clone B's node_modules into A's worktree");
    assert.equal(readFileSync(markerFile, "utf8"), "keep-A");

    // Fail closed when git cannot answer --git-common-dir even for the real owning repo A.
    const gitFailCommon = (args, cwd, opts) => {
      if (args[0] === "rev-parse" && args[1] === "--git-common-dir") {
        throw new Error("simulated git-common-dir failure");
      }
      return defaultGit(args, cwd, opts);
    };
    assert.throws(
      () => createManagedWorktree(repoA, "shared-branch", { env, lockDir, git: gitFailCommon, warn: () => {} }),
      /already exists/i,
    );
    assert.equal(existsSync(join(wtA.path, "node_modules")), false, "git-common-dir failure must not reuse");

    // Same repo with relative --git-common-dir output resolved against each cwd still reuses cleanly.
    const { relative } = await import("node:path");
    const gitRelCommon = (args, cwd, opts) => {
      if (args[0] === "rev-parse" && args[1] === "--git-common-dir") {
        const abs = resolve(cwd, defaultGit(args, cwd, opts).trim());
        return relative(cwd, abs);
      }
      return defaultGit(args, cwd, opts);
    };
    const retried = createManagedWorktree(repoA, "shared-branch", { env, lockDir, git: gitRelCommon, warn: () => {} });
    assert.equal(retried.reused, true);
    assert.equal(retried.nodeModules, "hardlinked");
    assert.equal(readFileSync(join(wtA.path, "node_modules", "pkg", "index.js"), "utf8"), "from-A");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("w27-rework M1: clone under main deps lock re-checks node_modules existence (sync & async)", async () => {
  const { createHash } = await import("node:crypto");
  const { realpathSync } = await import("node:fs");
  const { spawn } = await import("node:child_process");
  const root = mkdtempSync(join(tmpdir(), "vs-nm-m1-recheck-"));
  const lockDir = join(root, "locks");
  try {
    const repo = join(root, "repo");
    initRepo(repo);
    mkdirSync(join(repo, "node_modules", "pkg"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "pkg", "index.js"), "from-main");
    mkdirSync(lockDir, { recursive: true });
    const lockFile = `${join(lockDir, createHash("sha256").update(realpathSync(repo)).digest("hex"))}.lock`;

    // Helper: hold the lock in a child process and wait until `dest/node_modules` appears before releasing it.
    const runWithRacedClone = async (label, fn) => {
      const dest = join(root, label);
      mkdirSync(dest, { recursive: true });
      const nm = join(dest, "node_modules");
      writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, startedAt: Date.now(), token: `race-${label}` }));
      const releaser = spawn(process.execPath, [
        "-e",
        `const fs = require("node:fs");
         setTimeout(() => {
           fs.mkdirSync(${JSON.stringify(join(nm, "winner"))}, { recursive: true });
           fs.writeFileSync(${JSON.stringify(join(nm, "winner", "ok.txt"))}, "won");
           fs.rmSync(${JSON.stringify(lockFile)}, { force: true });
         }, 120);`,
      ], { stdio: "ignore" });
      try {
        const res = await fn(dest);
        assert.equal(res, "exists", `${label}: expected 'exists' after winner created node_modules while waiting for lock`);
        assert.equal(readFileSync(join(nm, "winner", "ok.txt"), "utf8"), "won");
      } finally {
        try { releaser.kill(); } catch {}
        rmSync(lockFile, { force: true });
      }
    };

    // Async path
    await runWithRacedClone("wt-async-race", (dest) =>
      linkNodeModulesAsync(repo, dest, defaultGit, { lockDir, lockTimeoutMs: 2000, warn: () => {} }),
    );

    // Sync path
    await runWithRacedClone("wt-sync-race", (dest) =>
      linkNodeModules(repo, dest, defaultGit, { lockDir, lockTimeoutMs: 2000, warn: () => {} }),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("w27-rework M3: linkNodeModules and linkNodeModulesAsync refuse pnpm repos with pnpm-manual", async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-nm-m3-pnpm-"));
  try {
    const repo = join(root, "repo");
    initRepo(repo);
    mkdirSync(join(repo, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(repo, "node_modules", "dep", "index.js"), "x");
    writeFileSync(join(repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");

    const destSync = join(root, "wt-sync");
    mkdirSync(destSync, { recursive: true });
    writeFileSync(join(destSync, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    assert.equal(linkNodeModules(repo, destSync), "pnpm-manual");
    assert.equal(existsSync(join(destSync, "node_modules")), false);

    const destAsync = join(root, "wt-async");
    mkdirSync(destAsync, { recursive: true });
    writeFileSync(join(destAsync, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    assert.equal(await linkNodeModulesAsync(repo, destAsync), "pnpm-manual");
    assert.equal(existsSync(join(destAsync, "node_modules")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("idea-561: createManagedWorktree supports unborn repos automatically and explicit --orphan", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-orphan-"));
  const wtDir = resolve(root, "sanctuary");
  const env = { VIBESQUAD_WORKTREES_DIR: wtDir };
  try {
    // 1. Unborn repo (no commits yet): auto-creates orphan worktree with warning and orphan:true.
    const unborn = join(root, "unborn-repo");
    execFileSync("git", ["init", "-q", "-b", "main", unborn], { windowsHide: true });
    const warns = [];
    const r1 = createManagedWorktree(unborn, "unit-first", { env, warn: (l) => warns.push(l) });
    assert.equal(r1.orphan, true);
    assert.equal(r1.branch, "unit-first");
    assert.ok(existsSync(r1.path));
    assert.equal(runGit(["symbolic-ref", "--short", "HEAD"], r1.path), "unit-first");
    assert.ok(warns.some((w) => /no commits yet.*orphan/i.test(w)), JSON.stringify(warns));

    // Explicit baseRef missing on unborn repo gives a hint mentioning --orphan.
    assert.throws(
      () => createManagedWorktree(unborn, "unit-bad-base", { env, baseRef: "origin/main" }),
      /--orphan/,
    );

    // 2. Repo with commits: explicit orphan:true creates an orphan branch; baseRef+orphan is rejected.
    const repo = join(root, "normal-repo");
    initRepo(repo);
    assert.throws(
      () => createManagedWorktree(repo, "unit-conflict", { env, orphan: true, baseRef: "master" }),
      /cannot pass both --orphan and a base ref/,
    );
    // L3: on a normal repo (born HEAD), a resolved base ref that fails to resolve throws instead of creating an orphan worktree.
    const flakyRefGit = (args, cwd, opts) => {
      if (args[0] === "rev-parse" && args[1] === "--verify" && args[2] === "--quiet" && args[3] === "master^{commit}") {
        return "";
      }
      return defaultGit(args, cwd, opts);
    };
    assert.throws(
      () => createManagedWorktree(repo, "unit-missing-resolved", { env, git: flakyRefGit }),
      /worktree baseRef not found/,
    );
    const r2 = createManagedWorktree(repo, "unit-orphan", { env, orphan: true });
    assert.equal(r2.orphan, true);
    assert.equal(runGit(["symbolic-ref", "--short", "HEAD"], r2.path), "unit-orphan");
    assert.equal(existsSync(r2.path), true);

    // CLI `--orphan --json` works cleanly on an unborn repo.
    const cli = resolve(import.meta.dirname, "..", "cli", "vs.mjs");
    const out = execFileSync(process.execPath, [cli, "worktree", "create", "unit-cli-orphan", "--orphan", "--json"], {
      cwd: unborn,
      env: { ...process.env, ...env },
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.orphan, true);
    assert.equal(parsed.branch, "unit-cli-orphan");
    assert.ok(existsSync(parsed.path));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
