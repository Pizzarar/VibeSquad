// idea-3483, idea-3526: root-scoped non-cone sparse checkout for managed worktrees,
// opting out with --full / { full: true }, isolating per-worktree config from the main checkout,
// and leaving repos without heavy review/media dirs untouched.
import "./setup/hermetic.mjs";
import "./setup/worktree-runner.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import {
  SPARSE_EXCLUDE_PATTERNS,
  createManagedWorktree,
  defaultGit,
  planWip,
} from "../server/team-worktrees.mjs";

const VS_CLI = resolve(import.meta.dirname, "..", "cli", "vs.mjs");

function runGit(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 30_000,
  }).trim();
}

function tryGitConfig(args, cwd) {
  const r = spawnSync("git", ["config", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 30_000,
  });
  return r.status === 0 ? r.stdout.trim() : "";
}

function writeFiles(repo, files) {
  for (const rel of files) {
    const abs = join(repo, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, `content:${rel}\n`);
  }
}

const EXCLUDED_FIXTURES = [
  "docs/shots/a.png",
  "docs/shots/sub/nested.png",
  "docs/ux-review-r1/shot.png",
  "docs/ux-review-r1/drive/run.mjs",
  "docs/ux-usa83-r1/shot.png",
  "artifacts/e.png",
  "scratch/shots/f.png",
];

const KEPT_FIXTURES = [
  "docs/guide/b.png",
  "docs/art/sprite.png",
  "docs/lanes/solid/note.png",
  "docs/UX_REVIEW.md",
  "public/c.png",
  "src-tauri/icons/d.png",
  "test/fixtures/img.png",
  "assets/docs/shots/keep.png",
  "README.md",
];

function initRepo(root, files = [...EXCLUDED_FIXTURES, ...KEPT_FIXTURES]) {
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  runGit(["init", "-q", "-b", "master"], repo);
  runGit(["config", "user.email", "t@t"], repo);
  runGit(["config", "user.name", "t"], repo);
  writeFiles(repo, files);
  runGit(["add", "."], repo);
  runGit(["commit", "-q", "-m", "init"], repo);
  return repo;
}

function runVs(args, { cwd, env }) {
  return spawnSync(process.execPath, [VS_CLI, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 30_000,
    windowsHide: true,
  });
}

test("SPARSE_EXCLUDE_PATTERNS are all root-scoped non-cone globs", () => {
  assert.ok(SPARSE_EXCLUDE_PATTERNS.length > 0);
  for (const p of SPARSE_EXCLUDE_PATTERNS) {
    assert.ok(p.startsWith("/"), `expected root-anchored pattern: ${p}`);
    assert.ok(!p.startsWith("/*."), `must not exclude repo-wide extensions: ${p}`);
  }
  assert.ok(SPARSE_EXCLUDE_PATTERNS.includes("/docs/shots/**"));
  assert.ok(SPARSE_EXCLUDE_PATTERNS.includes("/docs/ux-*/**"));
  assert.ok(SPARSE_EXCLUDE_PATTERNS.includes("/artifacts/**"));
  assert.ok(SPARSE_EXCLUDE_PATTERNS.includes("/scratch/**"));
});

test("createManagedWorktree omits root review/media dirs, keeps runtime/guide/icon/test assets, and leaves main untouched", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-wt-sparse-"));
  const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: join(root, "sanctuary") };
  try {
    const repo = initRepo(root);
    const wt = createManagedWorktree(repo, "unit-sparse", { env, baseRef: "master", warn: () => {} });

    assert.equal(wt.sparse, true);
    assert.match(wt.sparseNote ?? "", /--full/);
    assert.equal(runGit(["status", "--porcelain"], wt.path), "");

    for (const rel of EXCLUDED_FIXTURES) {
      assert.equal(existsSync(join(wt.path, rel)), false, `expected omitted in sparse worktree: ${rel}`);
      assert.equal(existsSync(join(repo, rel)), true, `expected untouched in main checkout: ${rel}`);
    }
    for (const rel of KEPT_FIXTURES) {
      assert.equal(existsSync(join(wt.path, rel)), true, `expected kept in sparse worktree: ${rel}`);
      assert.equal(existsSync(join(repo, rel)), true, `expected kept in main checkout: ${rel}`);
    }

    // Per-worktree isolation: main checkout must never get core.sparseCheckout=true.
    assert.equal(tryGitConfig(["--local", "--get", "core.sparseCheckout"], repo), "");
    assert.equal(runGit(["status", "--porcelain"], repo), "");
    assert.equal(tryGitConfig(["--worktree", "--get", "core.sparseCheckout"], wt.path), "true");
    assert.equal(tryGitConfig(["--worktree", "--get", "core.sparseCheckoutCone"], wt.path), "false");

    // Retention helper planWip must recognize sparse skip-worktree files and stay clean.
    const plan = planWip(wt.path);
    assert.equal(plan.ok, true);
    assert.equal(plan.dirtyFiles, 0);
    for (const rel of EXCLUDED_FIXTURES) {
      assert.equal(plan.skipped.has(rel), true, `expected skip-worktree flag for ${rel}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("createManagedWorktree applies sparse checkout for an existing branch without affecting main", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-wt-sparse-existing-"));
  const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: join(root, "sanctuary") };
  try {
    const repo = initRepo(root);
    runGit(["branch", "existing-sparse"], repo);
    const wt = createManagedWorktree(repo, "existing-sparse", { env, warn: () => {} });

    assert.equal(wt.sparse, true);
    assert.equal(existsSync(join(wt.path, "docs/shots/a.png")), false);
    assert.equal(existsSync(join(wt.path, "artifacts/e.png")), false);
    assert.equal(existsSync(join(wt.path, "docs/guide/b.png")), true);
    assert.equal(existsSync(join(wt.path, "public/c.png")), true);
    assert.equal(tryGitConfig(["--local", "--get", "core.sparseCheckout"], repo), "");
    assert.equal(existsSync(join(repo, "docs/shots/a.png")), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("createManagedWorktree({ full: true }) keeps all review/media dirs in the worktree", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-wt-full-"));
  const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: join(root, "sanctuary") };
  try {
    const repo = initRepo(root);
    const wt = createManagedWorktree(repo, "unit-full", { env, baseRef: "master", full: true, warn: () => {} });

    assert.equal(wt.sparse, false);
    assert.equal(wt.sparseNote, undefined);
    for (const rel of [...EXCLUDED_FIXTURES, ...KEPT_FIXTURES]) {
      assert.equal(existsSync(join(wt.path, rel)), true, `expected present with full:true: ${rel}`);
    }
    assert.equal(tryGitConfig(["--local", "--get", "core.sparseCheckout"], repo), "");
    assert.equal(tryGitConfig(["--worktree", "--get", "core.sparseCheckout"], wt.path), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("repos without excluded review/media dirs stay non-sparse and never enable worktreeConfig", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-wt-nomedia-"));
  const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: join(root, "sanctuary") };
  try {
    const repo = initRepo(root, KEPT_FIXTURES);
    const wt = createManagedWorktree(repo, "unit-game", { env, baseRef: "master", warn: () => {} });

    assert.equal(wt.sparse, false);
    assert.equal(wt.sparseNote, undefined);
    assert.equal(tryGitConfig(["--local", "--get", "extensions.worktreeConfig"], repo), "");
    assert.equal(tryGitConfig(["--local", "--get", "core.sparseCheckout"], repo), "");
    for (const rel of KEPT_FIXTURES) {
      assert.equal(existsSync(join(wt.path, rel)), true, `expected kept: ${rel}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI `vs worktree create` uses sparse by default and opts out with --full", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-wt-sparse-cli-"));
  const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: join(root, "sanctuary") };
  try {
    const repo = initRepo(root);

    const rSparse = runVs(["worktree", "create", "cli-sparse", "master", "--json"], { cwd: repo, env });
    assert.equal(rSparse.status, 0, rSparse.stderr);
    const resSparse = JSON.parse(rSparse.stdout);
    assert.equal(resSparse.sparse, true);
    assert.equal(existsSync(join(resSparse.path, "docs/shots/a.png")), false);
    assert.equal(existsSync(join(resSparse.path, "docs/guide/b.png")), true);
    assert.equal(existsSync(join(resSparse.path, "public/c.png")), true);
    assert.equal(existsSync(join(resSparse.path, "src-tauri/icons/d.png")), true);
    assert.equal(existsSync(join(resSparse.path, "artifacts/e.png")), false);

    const rFull = runVs(["worktree", "create", "cli-full", "master", "--full", "--json"], { cwd: repo, env });
    assert.equal(rFull.status, 0, rFull.stderr);
    const resFull = JSON.parse(rFull.stdout);
    assert.equal(resFull.sparse, false);
    assert.equal(existsSync(join(resFull.path, "docs/shots/a.png")), true);
    assert.equal(existsSync(join(resFull.path, "artifacts/e.png")), true);
    assert.equal(tryGitConfig(["--local", "--get", "core.sparseCheckout"], repo), "");

    const rHelp = runVs(["worktree", "help"], { cwd: repo, env });
    assert.equal(rHelp.status, 0);
    assert.match(rHelp.stdout, /vs worktree create <unit> \[<base-ref> \| --base <ref>\] \[--branch <name>\] \[--orphan\] \[--full\] \[--json\]/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sparse fallback warns, never unsets core.sparseCheckout without --worktree, and restores a full tree", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-wt-sparse-fb-"));
  const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: join(root, "sanctuary") };
  try {
    const repo = initRepo(root);
    const calls = [];
    const warns = [];
    const git = (args, cwd, opts) => {
      calls.push(args);
      if (args[0] === "sparse-checkout" && args[1] === "set") {
        throw new Error("simulated sparse-checkout failure");
      }
      return defaultGit(args, cwd, opts);
    };

    const wt = createManagedWorktree(repo, "unit-fallback", {
      env,
      baseRef: "master",
      git,
      warn: (msg) => warns.push(msg),
    });

    assert.equal(wt.sparse, false);
    assert.ok(warns.some((w) => /sparse checkout failed/i.test(w)));
    for (const args of calls) {
      if (args[0] === "config" && args.includes("--unset") && args.includes("core.sparseCheckout")) {
        assert.ok(args.includes("--worktree"), `must never unset core.sparseCheckout without --worktree: ${args.join(" ")}`);
      }
    }
    for (const rel of [...EXCLUDED_FIXTURES, ...KEPT_FIXTURES]) {
      assert.equal(existsSync(join(wt.path, rel)), true, `expected present after fallback: ${rel}`);
    }
    assert.equal(tryGitConfig(["--local", "--get", "core.sparseCheckout"], repo), "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("sparse fallback cleans up worktree registration and new branch when fallback checkout also fails", () => {
  const root = mkdtempSync(join(tmpdir(), "vs-wt-sparse-fb-fail-"));
  const env = { ...process.env, VIBESQUAD_WORKTREES_DIR: join(root, "sanctuary") };
  try {
    const repo = initRepo(root);
    const git = (args, cwd, opts) => {
      if (args[0] === "sparse-checkout" && args[1] === "set") {
        throw new Error("sparse set failed");
      }
      if (args[0] === "checkout" && args[1] === "--force") {
        throw new Error("fallback checkout failed");
      }
      return defaultGit(args, cwd, opts);
    };

    assert.throws(
      () => createManagedWorktree(repo, "unit-fb-fail", { env, baseRef: "master", git, warn: () => {} }),
      /worktree registration removed/,
    );
    const wts = runGit(["worktree", "list", "--porcelain"], repo);
    assert.ok(!wts.includes("unit-fb-fail"), `expected failed worktree unregistered, got:\n${wts}`);
    const branchCheck = spawnSync("git", ["rev-parse", "--verify", "--quiet", "refs/heads/unit-fb-fail"], { cwd: repo });
    assert.notEqual(branchCheck.status, 0, "expected new branch deleted on failed sparse fallback");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
