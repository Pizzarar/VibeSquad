import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { after, beforeEach, describe, it } from "node:test";

import { RunnerBackend, _profilesCacheStatsForTest, _resetProfilesCacheForTest } from "../server/backend/runner-backend.mjs";
import { _resetGitSpawn } from "../server/git-spawn.mjs";
import {
  GAME_BALANCE_RULE,
  MAX_PROJECT_RULES_CHARS,
  VS_ART_STYLE_RULE,
  _resetRemoteRuleCache,
  createPlugin,
  injectedPrefix,
  projectRulesBlock,
  readProjectRuleWithRemote,
  readProjectRuleWithRemoteAsync,
  remoteRuleStats,
  rolePack,
} from "../server/hooks/agent-duties.ts";

function git(cwd, ...args) {
  return execFileSync("/usr/bin/git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  });
}

function makeTemp(prefix = "vs-rfm-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function commitFile(dir, relPath, content, msg) {
  const full = join(dir, relPath);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf8");
  git(dir, "add", relPath);
  git(dir, "commit", "-q", "-m", msg);
}

/**
 * Create a bare remote, clone it as `main` checkout, and optionally advance `origin/main`
 * via a separate pusher clone while leaving `main` behind (and clean).
 */
function makeRepoFixture({ initialFiles = {}, remoteUpdates = {}, remoteDeletes = [], remoteSymlinks = {}, defaultBranch = "main" } = {}) {
  const base = makeTemp();
  const bare = join(base, "origin.git");
  const main = join(base, "main");
  const pusher = join(base, "pusher");

  mkdirSync(bare, { recursive: true });
  git(bare, "init", "--bare", "-q", "-b", defaultBranch);
  git(base, "clone", "-q", bare, main);
  git(main, "checkout", "-q", "-B", defaultBranch);

  // Initial commit on main, pushed to origin
  writeFileSync(join(main, "README.md"), "init\n", "utf8");
  for (const [k, v] of Object.entries(initialFiles)) {
    const full = join(main, k);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, v, "utf8");
  }
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "initial");
  git(main, "push", "-q", "-u", "origin", defaultBranch);
  git(main, "remote", "set-head", "origin", defaultBranch);

  // Advance origin using a second clone, then fetch only (main checkout stays behind!)
  if (Object.keys(remoteUpdates).length || remoteDeletes.length || Object.keys(remoteSymlinks).length) {
    git(base, "clone", "-q", bare, pusher);
    for (const [k, v] of Object.entries(remoteUpdates)) {
      const full = join(pusher, k);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, v, "utf8");
      git(pusher, "add", "-f", k);
    }
    for (const k of remoteDeletes) {
      git(pusher, "rm", "-q", k);
    }
    for (const [k, target] of Object.entries(remoteSymlinks)) {
      const full = join(pusher, k);
      mkdirSync(join(full, ".."), { recursive: true });
      if (fs.existsSync(full) || fs.lstatSync(full, { throwIfNoEntry: false })) unlinkSync(full);
      symlinkSync(target, full);
      git(pusher, "add", k);
    }
    git(pusher, "commit", "-q", "-m", "remote advance");
    git(pusher, "push", "-q", "origin", defaultBranch);
    git(main, "fetch", "-q", "origin");
  }

  return {
    base,
    bare,
    main,
    pusher,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}

describe("readProjectRuleWithRemoteAsync / rules-from-main", () => {
  beforeEach(() => {
    _resetRemoteRuleCache();
  });

  after(() => {
    _resetGitSpawn();
  });

  it("reads remote AGENTS.md and docs/LEAD_RULES.md in a clean main checkout behind origin/HEAD, with replacement note", async () => {
    const f = makeRepoFixture({
      initialFiles: {
        "AGENTS.md": "OLD_AGENTS_RULE\n",
        "docs/LEAD_RULES.md": "OLD_LEAD_RULE\n",
      },
      remoteUpdates: {
        "AGENTS.md": "NEW_AGENTS_RULE\n",
        "docs/LEAD_RULES.md": "NEW_LEAD_RULE\n",
      },
    });
    try {
      const expectedAgents = git(f.main, "show", "origin/main:AGENTS.md");
      const expectedLead = git(f.main, "show", "origin/main:docs/LEAD_RULES.md");

      const aRes = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(aRes.source, "remote");
      assert.equal(aRes.ref, "origin/main");
      assert.equal(aRes.differsFromLocal, true);
      assert.equal(aRes.content, expectedAgents);

      const lRes = await readProjectRuleWithRemoteAsync(f.main, "docs/LEAD_RULES.md");
      assert.equal(lRes.source, "remote");
      assert.equal(lRes.ref, "origin/main");
      assert.equal(lRes.differsFromLocal, true);
      assert.equal(lRes.content, expectedLead);

      const leadText = rolePack("lead", f.main, false, false, false, lRes);
      assert.ok(leadText.includes("NEW_LEAD_RULE"));
      assert.ok(!leadText.includes("OLD_LEAD_RULE"));
      assert.ok(leadText.includes("This is the current version from origin/main and replaces the older copy in the folder."));

      // All providers affected by stale local AGENTS.md get the remote copy + replacement sentence.
      for (const prov of ["grok", "codex", "opencode", "antigravity-cli", "claude"]) {
        const block = projectRulesBlock(f.main, prov, aRes);
        assert.ok(block.includes("NEW_AGENTS_RULE"), prov);
        assert.ok(!block.includes("OLD_AGENTS_RULE"), prov);
        assert.ok(block.includes("This is the current version from origin/main and replaces the older copy in the folder."), prov);
      }
    } finally {
      f.cleanup();
    }
  });

  it("handles claude bare @AGENTS.md shim vs real CLAUDE.md on a stale main checkout", async () => {
    const f = makeRepoFixture({
      initialFiles: {
        "AGENTS.md": "OLD_AGENTS\n",
        "CLAUDE.md": "@AGENTS.md\n",
      },
      remoteUpdates: {
        "AGENTS.md": "NEW_AGENTS\n",
      },
    });
    try {
      const aRes = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      const shimBlock = projectRulesBlock(f.main, "claude", aRes);
      assert.ok(shimBlock.includes("NEW_AGENTS"));
      assert.ok(shimBlock.includes("This is the current version from origin/main and replaces the older copy in the folder."));

      // Real CLAUDE.md (not a bare @AGENTS.md shim): keep existing behavior (claude loads CLAUDE.md natively).
      writeFileSync(join(f.main, "CLAUDE.md"), "# Real CLAUDE rules\n", "utf8");
      assert.equal(projectRulesBlock(f.main, "claude", aRes), "");
    } finally {
      f.cleanup();
    }
  });

  it("handles remote-only files without replacement note, and remote-deleted files yield no rules", async () => {
    const f = makeRepoFixture({
      initialFiles: {
        "docs/LEAD_RULES.md": "DELETED_LEAD_RULE\n",
      },
      remoteUpdates: {
        "AGENTS.md": "REMOTE_ONLY_AGENTS\n",
      },
      remoteDeletes: ["docs/LEAD_RULES.md"],
    });
    try {
      const aRes = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(aRes.source, "remote");
      assert.equal(aRes.exists, true);
      assert.equal(aRes.localExists, false);
      assert.equal(aRes.differsFromLocal, false);
      assert.equal(aRes.content, "REMOTE_ONLY_AGENTS\n");

      // Both non-native (grok) and native (codex) receive remote-only AGENTS.md with NO replacement sentence.
      for (const prov of ["grok", "codex", "opencode", "antigravity-cli", "claude"]) {
        const block = projectRulesBlock(f.main, prov, aRes);
        assert.ok(block.includes("REMOTE_ONLY_AGENTS"), prov);
        assert.ok(!block.includes("replaces the older copy"), prov);
      }

      const lRes = await readProjectRuleWithRemoteAsync(f.main, "docs/LEAD_RULES.md");
      assert.equal(lRes.source, "remote");
      assert.equal(lRes.exists, false);
      assert.equal(lRes.localExists, true);
      assert.equal(lRes.differsFromLocal, true);
      const leadText = rolePack("lead", f.main, false, false, false, lRes);
      assert.ok(!leadText.includes("DELETED_LEAD_RULE"));
      assert.ok(!leadText.includes("## Project lead rules"));
    } finally {
      f.cleanup();
    }
  });

  it("returns no rules when remote deletes AGENTS.md", async () => {
    const f = makeRepoFixture({
      initialFiles: { "AGENTS.md": "STALE_DELETED_AGENTS\n" },
      remoteDeletes: ["AGENTS.md"],
    });
    try {
      const aRes = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(projectRulesBlock(f.main, "grok", aRes), "");
      assert.equal(projectRulesBlock(f.main, "claude", aRes), "");
      assert.equal(projectRulesBlock(f.main, "codex", aRes), "");
    } finally {
      f.cleanup();
    }
  });

  it("does not add replacement note when remote and local copies are identical, and skips injection for native providers", async () => {
    const f = makeRepoFixture({
      initialFiles: {
        "AGENTS.md": "SAME_AGENTS\n",
        "docs/LEAD_RULES.md": "SAME_LEAD\n",
      },
      remoteUpdates: {
        "README.md": "other change\n",
      },
    });
    try {
      const aRes = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(aRes.source, "remote");
      assert.equal(aRes.differsFromLocal, false);

      const grokBlock = projectRulesBlock(f.main, "grok", aRes);
      assert.ok(grokBlock.includes("SAME_AGENTS"));
      assert.ok(!grokBlock.includes("replaces the older copy"));

      assert.equal(projectRulesBlock(f.main, "codex", aRes), "");
      assert.equal(projectRulesBlock(f.main, "opencode", aRes), "");
      assert.equal(projectRulesBlock(f.main, "antigravity-cli", aRes), "");

      const lRes = await readProjectRuleWithRemoteAsync(f.main, "docs/LEAD_RULES.md");
      const leadText = rolePack("lead", f.main, false, false, false, lRes);
      assert.ok(leadText.includes("SAME_LEAD"));
      assert.ok(!leadText.includes("replaces the older copy"));
    } finally {
      f.cleanup();
    }
  });

  it("decides each file independently and uses remote when local commits only changed other files", async () => {
    const f = makeRepoFixture({
      initialFiles: {
        "AGENTS.md": "OLD_AGENTS\n",
        "docs/LEAD_RULES.md": "OLD_LEAD\n",
      },
      remoteUpdates: {
        "AGENTS.md": "REMOTE_AGENTS\n",
        "docs/LEAD_RULES.md": "REMOTE_LEAD\n",
      },
    });
    try {
      // Local commit touches unrelated file -> both still come from remote.
      commitFile(f.main, "other.txt", "local change\n", "local unrelated commit");
      assert.equal((await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md")).source, "remote");
      assert.equal((await readProjectRuleWithRemoteAsync(f.main, "docs/LEAD_RULES.md")).source, "remote");

      // Now edit AGENTS.md locally (unstaged): AGENTS.md stays local, LEAD_RULES.md still remote!
      writeFileSync(join(f.main, "AGENTS.md"), "LOCAL_DIRTY_AGENTS\n", "utf8");
      const aRes = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      const lRes = await readProjectRuleWithRemoteAsync(f.main, "docs/LEAD_RULES.md");
      assert.equal(aRes.source, "local");
      assert.equal(aRes.content, "LOCAL_DIRTY_AGENTS\n");
      assert.equal(lRes.source, "remote");
      assert.equal(lRes.content, "REMOTE_LEAD\n");
    } finally {
      f.cleanup();
    }
  });

  it("keeps local version for staged, untracked, ignored-untracked, uncommitted delete, and local-only commits", async () => {
    const f = makeRepoFixture({
      initialFiles: {
        "AGENTS.md": "BASE_AGENTS\n",
        ".gitignore": "docs/LEAD_RULES.md\n",
      },
      remoteUpdates: {
        "AGENTS.md": "REMOTE_AGENTS\n",
        "docs/LEAD_RULES.md": "REMOTE_LEAD\n",
      },
    });
    try {
      // Untracked-and-ignored local docs/LEAD_RULES.md -> local
      mkdirSync(join(f.main, "docs"), { recursive: true });
      writeFileSync(join(f.main, "docs/LEAD_RULES.md"), "IGNORED_LOCAL_LEAD\n", "utf8");
      const ignored = await readProjectRuleWithRemoteAsync(f.main, "docs/LEAD_RULES.md");
      assert.equal(ignored.source, "local");
      assert.equal(ignored.content, "IGNORED_LOCAL_LEAD\n");

      // Staged modification of AGENTS.md -> local
      writeFileSync(join(f.main, "AGENTS.md"), "STAGED_AGENTS\n", "utf8");
      git(f.main, "add", "AGENTS.md");
      const staged = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(staged.source, "local");
      assert.equal(staged.content, "STAGED_AGENTS\n");

      // Uncommitted deletion of AGENTS.md -> local (missing)
      git(f.main, "reset", "-q", "HEAD", "--", "AGENTS.md");
      unlinkSync(join(f.main, "AGENTS.md"));
      const deleted = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(deleted.source, "local");
      assert.equal(deleted.exists, false);

      // Restore and make a local-only commit touching AGENTS.md -> local
      git(f.main, "checkout", "-q", "--", "AGENTS.md");
      commitFile(f.main, "AGENTS.md", "LOCAL_COMMIT_AGENTS\n", "local AGENTS change");
      const localCommit = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(localCommit.source, "local");
      assert.equal(localCommit.content, "LOCAL_COMMIT_AGENTS\n");
    } finally {
      f.cleanup();
    }
  });

  it("keeps local version for plain untracked file even when remote added it", async () => {
    const f = makeRepoFixture({
      remoteUpdates: { "AGENTS.md": "REMOTE_NEW_AGENTS\n" },
    });
    try {
      writeFileSync(join(f.main, "AGENTS.md"), "UNTRACKED_LOCAL_AGENTS\n", "utf8");
      const res = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(res.source, "local");
      assert.equal(res.content, "UNTRACKED_LOCAL_AGENTS\n");
    } finally {
      f.cleanup();
    }
  });

  it("uses local version with zero git calls in linked worktrees", async () => {
    const f = makeRepoFixture({
      initialFiles: {
        "AGENTS.md": "WT_BASE_AGENTS\n",
        "docs/LEAD_RULES.md": "WT_BASE_LEAD\n",
      },
      remoteUpdates: {
        "AGENTS.md": "REMOTE_AGENTS\n",
        "docs/LEAD_RULES.md": "REMOTE_LEAD\n",
      },
    });
    const wt = join(f.base, "linked-wt");
    try {
      git(f.main, "worktree", "add", "-q", "-b", "feature-wt", wt, "HEAD");
      _resetRemoteRuleCache();
      const aRes = await readProjectRuleWithRemoteAsync(wt, "AGENTS.md");
      const lRes = await readProjectRuleWithRemoteAsync(wt, "docs/LEAD_RULES.md");
      assert.equal(aRes.source, "local");
      assert.equal(aRes.content, "WT_BASE_AGENTS\n");
      assert.equal(lRes.source, "local");
      assert.equal(lRes.content, "WT_BASE_LEAD\n");
      assert.equal(remoteRuleStats.gitCalls, 0);
    } finally {
      f.cleanup();
    }
  });

  it("falls back to local with zero git calls for non-default branch, detached HEAD, no git repo, missing origin/HEAD, and up-to-date checkout", async () => {
    const f = makeRepoFixture({
      initialFiles: { "AGENTS.md": "LOCAL_AGENTS\n" },
      remoteUpdates: { "AGENTS.md": "REMOTE_AGENTS\n" },
    });
    const nonGit = makeTemp("vs-nongit-");
    try {
      writeFileSync(join(nonGit, "AGENTS.md"), "NONGIT_AGENTS\n", "utf8");

      // Non-git folder
      _resetRemoteRuleCache();
      assert.equal((await readProjectRuleWithRemoteAsync(nonGit, "AGENTS.md")).content, "NONGIT_AGENTS\n");
      assert.equal(remoteRuleStats.gitCalls, 0);

      // Non-default branch
      git(f.main, "checkout", "-q", "-b", "other-branch");
      _resetRemoteRuleCache();
      assert.equal((await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md")).content, "LOCAL_AGENTS\n");
      assert.equal(remoteRuleStats.gitCalls, 0);

      // Detached HEAD
      git(f.main, "checkout", "-q", "--detach", "main");
      _resetRemoteRuleCache();
      assert.equal((await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md")).content, "LOCAL_AGENTS\n");
      assert.equal(remoteRuleStats.gitCalls, 0);

      // Missing origin/HEAD
      git(f.main, "checkout", "-q", "main");
      git(f.main, "remote", "set-head", "origin", "-d");
      _resetRemoteRuleCache();
      assert.equal((await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md")).content, "LOCAL_AGENTS\n");
      assert.equal(remoteRuleStats.gitCalls, 0);

      // Restore origin/HEAD and fast-forward to up-to-date
      git(f.main, "remote", "set-head", "origin", "main");
      git(f.main, "merge", "-q", "--ff-only", "origin/main");
      _resetRemoteRuleCache();
      const upToDate = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(upToDate.content, "REMOTE_AGENTS\n");
      assert.equal(upToDate.source, "local");
      assert.equal(remoteRuleStats.gitCalls, 0);
    } finally {
      f.cleanup();
      rmSync(nonGit, { recursive: true, force: true });
    }
  });

  it("L1: remote symlink (120000) or non-regular entry falls back to local file and never injects symlink target text", async () => {
    const f = makeRepoFixture({
      initialFiles: {
        "AGENTS.md": "OLD_SAFE_AGENTS\n",
        "secret.txt": "SHOULD_NOT_LOAD\n",
      },
      remoteSymlinks: {
        "AGENTS.md": "secret.txt",
        "docs/LEAD_RULES.md": "../secret.txt",
      },
    });
    try {
      const aRes = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(aRes.source, "local");
      assert.equal(aRes.unsafeSymlink, false);
      assert.equal(aRes.content, "OLD_SAFE_AGENTS\n");
      // Non-native provider gets the safe local copy, never the remote symlink target.
      const grokBlock = projectRulesBlock(f.main, "grok", aRes);
      assert.ok(grokBlock.includes("OLD_SAFE_AGENTS"));
      assert.ok(!grokBlock.includes("SHOULD_NOT_LOAD"));
      // Native provider loads local natively (no injection).
      assert.equal(projectRulesBlock(f.main, "codex", aRes), "");

      // No local docs/LEAD_RULES.md -> falls back to missing local (no symlink leak).
      const lRes = await readProjectRuleWithRemoteAsync(f.main, "docs/LEAD_RULES.md");
      assert.equal(lRes.source, "local");
      assert.equal(lRes.exists, false);
      assert.equal(lRes.content, null);
      assert.ok(!rolePack("lead", f.main, false, false, false, lRes).includes("secret.txt"));

      // Remote turns docs/LEAD_RULES.md into a directory (tree, non-blob) -> falls back to local file.
      const f2 = makeRepoFixture({
        initialFiles: { "docs/LEAD_RULES.md": "LOCAL_SAFE_LEAD\n" },
      });
      try {
        git(f2.base, "clone", "-q", f2.bare, f2.pusher);
        git(f2.pusher, "rm", "-q", "docs/LEAD_RULES.md");
        mkdirSync(join(f2.pusher, "docs/LEAD_RULES.md"), { recursive: true });
        writeFileSync(join(f2.pusher, "docs/LEAD_RULES.md/sub.md"), "SUB_FILE\n", "utf8");
        git(f2.pusher, "add", "docs/LEAD_RULES.md/sub.md");
        git(f2.pusher, "commit", "-q", "-m", "turn into dir");
        git(f2.pusher, "push", "-q", "origin", "main");
        git(f2.main, "fetch", "-q", "origin");

        const treeRes = await readProjectRuleWithRemoteAsync(f2.main, "docs/LEAD_RULES.md");
        assert.equal(treeRes.source, "local");
        assert.equal(treeRes.content, "LOCAL_SAFE_LEAD\n");
        assert.ok(rolePack("lead", f2.main, false, false, false, treeRes).includes("LOCAL_SAFE_LEAD"));
      } finally {
        f2.cleanup();
      }
    } finally {
      f.cleanup();
    }
  });

  it("L2: keeps local file when hidden by --assume-unchanged or --skip-worktree", async () => {
    const f = makeRepoFixture({
      initialFiles: { "AGENTS.md": "LOCAL_BASE\n" },
      remoteUpdates: { "AGENTS.md": "REMOTE_V2\n" },
    });
    try {
      // assume-unchanged + local edit
      git(f.main, "update-index", "--assume-unchanged", "AGENTS.md");
      writeFileSync(join(f.main, "AGENTS.md"), "ASSUME_UNCHANGED_EDIT\n", "utf8");
      const r1 = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(r1.source, "local");
      assert.equal(r1.content, "ASSUME_UNCHANGED_EDIT\n");

      // skip-worktree + local edit
      git(f.main, "update-index", "--no-assume-unchanged", "--skip-worktree", "AGENTS.md");
      writeFileSync(join(f.main, "AGENTS.md"), "SKIP_WORKTREE_EDIT\n", "utf8");
      const r2 = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(r2.source, "local");
      assert.equal(r2.content, "SKIP_WORKTREE_EDIT\n");

      // Clear both flags and restore -> remote copy resumes!
      git(f.main, "update-index", "--no-skip-worktree", "AGENTS.md");
      git(f.main, "checkout", "-q", "--", "AGENTS.md");
      const r3 = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(r3.source, "remote");
      assert.equal(r3.content, "REMOTE_V2\n");
    } finally {
      f.cleanup();
    }
  });

  it("L2: finds tracked rule files that differ only in letter case instead of treating them as deleted", async () => {
    const f = makeRepoFixture({
      initialFiles: {
        "agents.md": "OLD_LOWER_AGENTS\n",
        "Docs/lead_rules.md": "OLD_MIXED_LEAD\n",
      },
      remoteUpdates: {
        "agents.md": "NEW_LOWER_AGENTS\n",
        "Docs/lead_rules.md": "NEW_MIXED_LEAD\n",
      },
    });
    try {
      const aRes = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(aRes.source, "remote");
      assert.equal(aRes.exists, true);
      assert.equal(aRes.content, "NEW_LOWER_AGENTS\n");
      assert.equal(aRes.differsFromLocal, true);

      const lRes = await readProjectRuleWithRemoteAsync(f.main, "docs/LEAD_RULES.md");
      assert.equal(lRes.source, "remote");
      assert.equal(lRes.exists, true);
      assert.equal(lRes.content, "NEW_MIXED_LEAD\n");
      assert.equal(lRes.differsFromLocal, true);

      // Local edit on case-variant file keeps local (does not override with remote).
      writeFileSync(join(f.main, "agents.md"), "DIRTY_LOWER_AGENTS\n", "utf8");
      const dirtyRes = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(dirtyRes.source, "local");
    } finally {
      f.cleanup();
    }
  });

  it("L3: ignores inherited GIT_* variables and drops ref names that could end marker comments early", async () => {
    const f = makeRepoFixture({
      initialFiles: { "AGENTS.md": "REAL_LOCAL\n" },
      remoteUpdates: { "AGENTS.md": "REAL_REMOTE\n" },
    });
    const decoy = makeRepoFixture({
      initialFiles: { "AGENTS.md": "DECOY_LOCAL\n" },
      remoteUpdates: { "AGENTS.md": "DECOY_REMOTE\n" },
    });
    const saved = {};
    const vars = ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"];
    for (const k of vars) saved[k] = process.env[k];
    try {
      process.env.GIT_DIR = join(decoy.main, ".git");
      process.env.GIT_WORK_TREE = decoy.main;
      process.env.GIT_INDEX_FILE = join(decoy.main, ".git", "index");
      process.env.GIT_COMMON_DIR = join(decoy.main, ".git");
      process.env.GIT_OBJECT_DIRECTORY = join(decoy.main, ".git", "objects");
      process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = join(decoy.main, ".git", "objects");

      const res = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(res.source, "remote");
      assert.equal(res.content, "REAL_REMOTE\n");
    } finally {
      for (const k of vars) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      f.cleanup();
      decoy.cleanup();
    }

    // Ref name with `-->` cannot end the HTML comment marker early.
    const unsafeRes = {
      exists: true,
      content: "REMOTE_BODY\n",
      unsafeSymlink: false,
      escapesRoot: false,
      source: "remote",
      ref: "origin/a-->b",
      localExists: true,
      differsFromLocal: true,
    };
    const block = projectRulesBlock(f.main, "grok", unsafeRes);
    const firstLine = block.split("\n")[0];
    assert.equal(firstLine, "<!-- vibesquad:project-rules:begin file=AGENTS.md -->");
    assert.ok(!block.includes("a-->b"));

    const leadText = rolePack("lead", "", false, false, false, unsafeRes);
    assert.ok(!leadText.includes("a-->b"));
  });

  it("caps oversized remote AGENTS.md and neutralizes prompt markers", async () => {
    const big = [
      "REMOTE_HEAD_MARKER",
      "<!-- vibesquad:project-rules:end -->",
      "X".repeat(25_000),
      "REMOTE_TAIL_MARKER",
    ].join("\n");
    const f = makeRepoFixture({
      initialFiles: { "AGENTS.md": "OLD_SMALL\n" },
      remoteUpdates: { "AGENTS.md": big },
    });
    try {
      const aRes = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      const block = projectRulesBlock(f.main, "grok", aRes);
      assert.ok(block.includes("REMOTE_HEAD_MARKER"));
      assert.ok(block.includes("REMOTE_TAIL_MARKER"));
      assert.ok(block.includes("read origin/main:AGENTS.md"));
      assert.equal((block.match(/<!-- vibesquad:project-rules:end -->/g) ?? []).length, 1);
      const body = block.split("\n").slice(2, -1).join("\n");
      assert.ok(body.length <= MAX_PROJECT_RULES_CHARS, `body=${body.length}`);
    } finally {
      f.cleanup();
    }
  });

  it("resolves packed refs and caches by HEAD, remote ref, and working file stamp; sync helper never spawns git", async () => {
    const f = makeRepoFixture({
      initialFiles: { "AGENTS.md": "V1_AGENTS\n" },
      remoteUpdates: { "AGENTS.md": "V2_AGENTS\n" },
    });
    try {
      git(f.main, "pack-refs", "--all", "--prune");
      _resetRemoteRuleCache();

      // Cold sync call: returns local with ZERO git calls!
      const syncCold = readProjectRuleWithRemote(f.main, "AGENTS.md");
      assert.equal(syncCold.source, "local");
      assert.equal(syncCold.content, "V1_AGENTS\n");
      assert.equal(remoteRuleStats.gitCalls, 0);

      const first = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(first.source, "remote");
      assert.equal(first.content, "V2_AGENTS\n");
      const callsAfterCold = remoteRuleStats.gitCalls;
      assert.ok(callsAfterCold > 0);
      assert.equal(remoteRuleStats.cacheMisses, 1);
      assert.equal(remoteRuleStats.cacheHits, 0);

      // Warm sync call returns cached remote value with 0 extra git calls!
      const syncWarm = readProjectRuleWithRemote(f.main, "AGENTS.md");
      assert.equal(syncWarm.source, "remote");
      assert.equal(syncWarm.content, "V2_AGENTS\n");
      assert.equal(remoteRuleStats.gitCalls, callsAfterCold);

      // Cached async read: 0 extra git calls!
      const second = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(second.content, "V2_AGENTS\n");
      assert.equal(remoteRuleStats.gitCalls, callsAfterCold);

      // Working file edit invalidates cache immediately.
      writeFileSync(join(f.main, "AGENTS.md"), "V1_LOCAL_EDIT\n", "utf8");
      const third = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(third.source, "local");
      assert.equal(third.content, "V1_LOCAL_EDIT\n");
      assert.ok(remoteRuleStats.gitCalls > callsAfterCold);
      const callsAfterEdit = remoteRuleStats.gitCalls;

      // Remote ref move invalidates cache immediately.
      git(f.main, "checkout", "-q", "--", "AGENTS.md");
      commitFile(f.pusher, "AGENTS.md", "V3_AGENTS\n", "v3");
      git(f.pusher, "push", "-q", "origin", "main");
      git(f.main, "fetch", "-q", "origin");
      const fourth = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(fourth.source, "remote");
      assert.equal(fourth.content, "V3_AGENTS\n");
      assert.ok(remoteRuleStats.gitCalls > callsAfterEdit);
    } finally {
      f.cleanup();
    }
  });

  it("M1: falls back without blocking event loop or throwing when git fails or hangs, and caches failures briefly", async () => {
    const f = makeRepoFixture({
      initialFiles: { "AGENTS.md": "FALLBACK_LOCAL\n" },
      remoteUpdates: { "AGENTS.md": "REMOTE_UNREACHABLE\n" },
    });
    const bin = makeTemp("vs-slow-git-");
    const prevPath = process.env.PATH;
    try {
      // Hung git wrapper (exec sleep 10)
      const wrapper = join(bin, "git");
      writeFileSync(wrapper, "#!/bin/sh\nexec sleep 10\n", "utf8");
      chmodSync(wrapper, 0o755);
      process.env.PATH = `${bin}:${prevPath}`;
      _resetRemoteRuleCache();

      let maxLag = 0;
      let last = performance.now();
      const timer = setInterval(() => {
        const now = performance.now();
        const lag = now - last - 20;
        if (lag > maxLag) maxLag = lag;
        last = now;
      }, 20);
      try {
        const t0 = performance.now();
        const first = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md", { failureTtlMs: 30_000 });
        const firstMs = performance.now() - t0;
        assert.equal(first.source, "local");
        assert.equal(first.content, "FALLBACK_LOCAL\n");
        assert.ok(firstMs < 2_500, `expected <= ~2s, got ${firstMs.toFixed(0)}ms`);
        assert.ok(maxLag < 200, `event loop blocked for ${maxLag.toFixed(0)}ms`);

        const callsAfterFail = remoteRuleStats.gitCalls;
        // Second call hits the 30s failure cache: immediate, 0 git calls!
        const t1 = performance.now();
        const second = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md", { failureTtlMs: 30_000 });
        const secondMs = performance.now() - t1;
        assert.equal(second.source, "local");
        assert.equal(second.content, "FALLBACK_LOCAL\n");
        assert.equal(remoteRuleStats.gitCalls, callsAfterFail);
        assert.ok(secondMs < 100, `expected failure cache hit <100ms, got ${secondMs.toFixed(0)}ms`);
      } finally {
        clearInterval(timer);
      }

      // Empty PATH (git ENOENT) -> local without throwing
      process.env.PATH = makeTemp("vs-empty-bin-");
      const emptyBin = process.env.PATH;
      try {
        _resetRemoteRuleCache();
        const res = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
        assert.equal(res.source, "local");
        assert.equal(res.content, "FALLBACK_LOCAL\n");
      } finally {
        rmSync(emptyBin, { recursive: true, force: true });
      }
    } finally {
      process.env.PATH = prevPath;
      rmSync(bin, { recursive: true, force: true });
      f.cleanup();
    }
  });

  it("M1: slow git (sleep 1.2) is bounded by the ~2s spawn budget instead of piling up timeouts", async () => {
    const f = makeRepoFixture({
      initialFiles: { "AGENTS.md": "SLOW_LOCAL\n" },
      remoteUpdates: { "AGENTS.md": "SLOW_REMOTE\n" },
    });
    const bin = makeTemp("vs-slow12-git-");
    const prevPath = process.env.PATH;
    try {
      const wrapper = join(bin, "git");
      writeFileSync(wrapper, "#!/bin/sh\nsleep 1.2\nexec /usr/bin/git \"$@\"\n", "utf8");
      chmodSync(wrapper, 0o755);
      process.env.PATH = `${bin}:${prevPath}`;
      _resetRemoteRuleCache();

      const t0 = performance.now();
      const res = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      const ms = performance.now() - t0;
      assert.equal(res.source, "local");
      assert.equal(res.content, "SLOW_LOCAL\n");
      assert.ok(ms < 2_500, `expected ~2s budget, got ${ms.toFixed(0)}ms`);
    } finally {
      process.env.PATH = prevPath;
      rmSync(bin, { recursive: true, force: true });
      f.cleanup();
    }
  });

  it("never reads or overrides a local symlink escaping the project root (L4)", async () => {
    const f = makeRepoFixture({
      initialFiles: { "AGENTS.md": "OLD_AGENTS\n" },
      remoteUpdates: { "AGENTS.md": "REMOTE_AGENTS\n" },
    });
    const outside = makeTemp("vs-outside-");
    try {
      const secret = join(outside, "secret.md");
      writeFileSync(secret, "SECRET_OUTSIDE\n", "utf8");
      unlinkSync(join(f.main, "AGENTS.md"));
      symlinkSync(secret, join(f.main, "AGENTS.md"));

      const origRead = fs.readFileSync;
      const seen = [];
      fs.readFileSync = function patched(p, ...args) {
        seen.push(String(p));
        return origRead.call(fs, p, ...args);
      };
      try {
        const res = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
        assert.equal(res.escapesRoot, true);
        assert.equal(res.content, null);
        assert.equal(projectRulesBlock(f.main, "codex", res), "");
        assert.equal(seen.some((p) => p.includes("secret.md")), false);
      } finally {
        fs.readFileSync = origRead;
      }
    } finally {
      f.cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("runner-backend backup path (hooks: false) injects remote docs/LEAD_RULES.md asynchronously for leads", async () => {
    const f = makeRepoFixture({
      initialFiles: { "docs/LEAD_RULES.md": "OLD_BACKUP_LEAD\n" },
      remoteUpdates: { "docs/LEAD_RULES.md": "NEW_BACKUP_LEAD\n" },
    });
    try {
      let posted = null;
      const fakeClient = {
        requireRunning: async () => {},
        request: async (method, url, body) => {
          if (method === "POST" && url === "/agents") {
            posted = body;
            return { id: "agent-test-1", provider: body.provider, model: body.model, cwd: body.cwd, meta: body.meta };
          }
          if (method === "GET" && url === "/agents/agent-test-1") {
            return { id: "agent-test-1", provider: posted.provider, model: posted.model, cwd: posted.cwd, meta: posted.meta, status: "running", updatedAt: new Date().toISOString() };
          }
          throw new Error(`unexpected ${method} ${url}`);
        },
      };
      const backend = new RunnerBackend({ client: fakeClient, hooks: false });
      await backend.createAgent({
        config: {
          provider: "claude",
          model: "sonnet",
          cwd: f.main,
          title: "Test Lead",
          systemPrompt: "Brief.",
        },
        labels: { team: "squad", lane: "demo", role: "lead" },
        initialPrompt: "Start.",
      });
      assert.ok(posted, "expected POST /agents");
      assert.ok(String(posted.systemPrompt).includes("NEW_BACKUP_LEAD"));
      assert.ok(!String(posted.systemPrompt).includes("OLD_BACKUP_LEAD"));
      assert.ok(String(posted.systemPrompt).includes("This is the current version from origin/main and replaces the older copy in the folder."));
    } finally {
      f.cleanup();
    }
  });

  it("content-rules L1 & L2: looks up gameProject when team is found from folder, and compares team ids case-insensitively", async () => {
    const dir = makeTemp("vs-game-cwd-");
    const vsHome = join(dir, ".vibesquad");
    const gameDir = join(dir, "EFI");
    mkdirSync(vsHome, { recursive: true });
    mkdirSync(gameDir, { recursive: true });
    writeFileSync(
      join(vsHome, "teams.json"),
      JSON.stringify({
        teams: [{ id: "EFI", name: "Escape From Idle", gameProject: true, paths: [gameDir], lanes: [{ id: "main", name: "Main", code: "Efi", paths: [gameDir] }] }],
      }),
      "utf8",
    );
    const savedHome = process.env.VIBESQUAD_HOME;
    try {
      process.env.VIBESQUAD_HOME = vsHome;
      // Team resolved from cwd (empty teamId) + stale gameProject:false -> still gets GAME_BALANCE_RULE!
      const p1 = injectedPrefix("worker", gameDir, false, false, false, false, "", { teamId: "", gameProject: false });
      assert.ok(p1.includes(GAME_BALANCE_RULE));

      // Undefined teamId/gameProject -> resolved from cwd case-insensitively!
      const p2 = injectedPrefix("lead", gameDir);
      assert.ok(p2.includes(GAME_BALANCE_RULE));

      // Explicit non-empty teamId with gameProject:false still suppresses it.
      const p3 = injectedPrefix("worker", gameDir, false, false, false, false, "", { teamId: "efi", gameProject: false });
      assert.ok(!p3.includes(GAME_BALANCE_RULE));

      // before("agent.create") hook with folder-resolved team and case-variant id
      let handler;
      createPlugin({
        teams: [{ id: "EFI", name: "Escape From Idle", gameProject: true, paths: [gameDir], lanes: [{ id: "main", name: "Main", code: "Efi", paths: [gameDir] }] }],
        projectsRoot: dir,
        gitSpawnTimeoutMs: 500,
      })({
        before: (ev, fn) => { if (ev === "agent.create") handler = fn; return () => {}; },
        on: () => () => {},
      });
      const req = { config: { provider: "claude", model: "sonnet", cwd: gameDir, title: "Worker", systemPrompt: "" }, env: { VS_ROLE: "worker" } };
      const out = await handler({ request: req });
      assert.ok(String(out?.config?.systemPrompt ?? req.config.systemPrompt).includes(GAME_BALANCE_RULE));
    } finally {
      if (savedHome === undefined) delete process.env.VIBESQUAD_HOME;
      else process.env.VIBESQUAD_HOME = savedHome;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("content-rules L3: runner-backend caches profiles.json across creates and notices changes on disk", async () => {
    const dir = makeTemp("vs-prof-cache-");
    const profilesPath = join(dir, "profiles.json");
    const savedProf = process.env.VIBESQUAD_PROFILES_PATH;
    writeFileSync(
      profilesPath,
      JSON.stringify({ profiles: [{ name: "Custom Role", role: "worker", provider: "claude", model: "sonnet", roleKey: "implement" }] }),
      "utf8",
    );
    try {
      process.env.VIBESQUAD_PROFILES_PATH = profilesPath;
      _resetProfilesCacheForTest();

      const posted = [];
      let idSeq = 0;
      const fakeClient = {
        requireRunning: async () => {},
        request: async (method, url, body) => {
          if (method === "POST" && url === "/agents") {
            const id = `agent-pc-${++idSeq}`;
            posted.push({ id, ...body });
            return { id, provider: body.provider, model: body.model, cwd: body.cwd, meta: body.meta };
          }
          if (method === "GET" && url.startsWith("/agents/")) {
            const found = posted.find((p) => url.endsWith(p.id));
            return { id: found.id, provider: found.provider, model: found.model, cwd: found.cwd, meta: found.meta, status: "running", updatedAt: new Date().toISOString() };
          }
          throw new Error(`unexpected ${method} ${url}`);
        },
      };
      const backend = new RunnerBackend({ client: fakeClient, hooks: false });
      try {
        const make = () => backend.createAgent({
          config: { provider: "claude", model: "sonnet", cwd: dir, title: "Worker", systemPrompt: "Work." },
          labels: { team: "vibesquad", lane: "demo", role: "worker", profile: "Custom Role" },
          initialPrompt: "Go.",
        });

        await make();
        assert.equal(_profilesCacheStatsForTest.loads, 1, "first create reads profiles.json once (not twice)");

        await make();
        assert.equal(_profilesCacheStatsForTest.loads, 1, "second create hits cache with 0 extra reads");
        assert.ok(_profilesCacheStatsForTest.hits >= 1);

        // Update profiles.json to add mcpExtras -> cache invalidates and picks up the new label!
        writeFileSync(
          profilesPath,
          JSON.stringify({ profiles: [{ name: "Custom Role", role: "worker", provider: "claude", model: "sonnet", mcpExtras: ["playwright"] }] }),
          "utf8",
        );
        await make();
        assert.equal(_profilesCacheStatsForTest.loads, 2, "changed profiles.json invalidates cache and reloads once");
        assert.equal(posted[1].meta.labels["vs.mcp"], undefined);
        assert.equal(posted[2].meta.labels["vs.mcp"], "playwright");
      } finally {
        _resetProfilesCacheForTest();
      }
    } finally {
      if (savedProf === undefined) delete process.env.VIBESQUAD_PROFILES_PATH;
      else process.env.VIBESQUAD_PROFILES_PATH = savedProf;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("L1: keeps local file when a case-variant rule file is edited or committed while origin/HEAD has the exact name", async () => {
    const buildExactRemoteCaseFixture = (withLocalCommit = false) => {
      const f = makeRepoFixture({
        initialFiles: { "agents.md": "LOCAL_BASE\n" },
        remoteUpdates: {},
      });
      // Advance origin/main by renaming agents.md -> AGENTS.md with new content.
      const clone = makeTemp("vs-case-clone-");
      git(clone, "clone", f.bare, ".");
      git(clone, "config", "user.email", "t@example.com");
      git(clone, "config", "user.name", "Test");
      git(clone, "mv", "agents.md", "AGENTS.md");
      writeFileSync(join(clone, "AGENTS.md"), "REMOTE_EXACT\n", "utf8");
      git(clone, "add", "AGENTS.md");
      git(clone, "commit", "-q", "-m", "rename to AGENTS.md");
      git(clone, "push", "-q", "origin", "main");
      rmSync(clone, { recursive: true, force: true });
      git(f.main, "fetch", "-q", "origin");
      if (withLocalCommit) {
        writeFileSync(join(f.main, "agents.md"), "LOCAL_COMMITTED_LOWER\n", "utf8");
        git(f.main, "add", "agents.md");
        git(f.main, "commit", "-q", "-m", "local edit to agents.md");
      }
      return f;
    };

    const fDirty = buildExactRemoteCaseFixture(false);
    try {
      writeFileSync(join(fDirty.main, "agents.md"), "LOCAL_DIRTY_LOWER\n", "utf8");
      _resetRemoteRuleCache();
      const res = await readProjectRuleWithRemoteAsync(fDirty.main, "AGENTS.md");
      assert.equal(res.source, "local", "dirty agents.md must keep local even when origin/HEAD has exact AGENTS.md");
    } finally {
      fDirty.cleanup();
    }

    const fHidden = buildExactRemoteCaseFixture(false);
    try {
      git(fHidden.main, "update-index", "--assume-unchanged", "agents.md");
      _resetRemoteRuleCache();
      const res = await readProjectRuleWithRemoteAsync(fHidden.main, "AGENTS.md");
      assert.equal(res.source, "local", "assume-unchanged agents.md must keep local even when origin/HEAD has exact AGENTS.md");
    } finally {
      fHidden.cleanup();
    }

    const fCommit = buildExactRemoteCaseFixture(true);
    try {
      _resetRemoteRuleCache();
      const res = await readProjectRuleWithRemoteAsync(fCommit.main, "AGENTS.md");
      assert.equal(res.source, "local", "local-only commit to agents.md must keep local even when origin/HEAD has exact AGENTS.md");
    } finally {
      fCommit.cleanup();
    }
  });

  it("L2: caller timeout lets the single lookup finish in background, joining callers use own budget, and slow repo skips extra lookups", async () => {
    const f = makeRepoFixture({
      initialFiles: { "AGENTS.md": "OLD_BG\n", "docs/LEAD_RULES.md": "OLD_LEAD_BG\n" },
      remoteUpdates: { "AGENTS.md": "NEW_BG\n", "docs/LEAD_RULES.md": "NEW_LEAD_BG\n" },
    });
    const bin = makeTemp("vs-slow-bg-git-");
    const prevPath = process.env.PATH;
    try {
      const wrapper = join(bin, "git");
      writeFileSync(wrapper, "#!/bin/sh\nsleep 0.3\nexec /usr/bin/git \"$@\"\n", "utf8");
      chmodSync(wrapper, 0o755);
      process.env.PATH = `${bin}:${prevPath}`;
      _resetRemoteRuleCache();

      // Caller 1 has a short 200ms budget -> returns local promptly while lookup continues in background.
      const t0 = performance.now();
      const first = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md", { budgetMs: 200 });
      const firstMs = performance.now() - t0;
      assert.equal(first.source, "local");
      assert.equal(first.content, "OLD_BG\n");
      assert.ok(firstMs < 600, `expected first caller near 200ms, got ${firstMs.toFixed(0)}ms`);

      // While AGENTS.md lookup is slow, a different rule file for the same repo must not start another lookup.
      const callsBeforeLead = remoteRuleStats.gitCalls;
      const lead = await readProjectRuleWithRemoteAsync(f.main, "docs/LEAD_RULES.md", { budgetMs: 2000 });
      assert.equal(lead.source, "local");
      assert.equal(lead.content, "OLD_LEAD_BG\n");
      assert.equal(remoteRuleStats.gitCalls, callsBeforeLead, "slow repo must not start extra lookup for another file");

      // Caller 2 joins the same in-flight lookup with its own longer budget -> receives remote!
      const missesBeforeJoin = remoteRuleStats.cacheMisses;
      const second = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md", { budgetMs: 5000 });
      assert.equal(second.source, "remote");
      assert.equal(second.content, "NEW_BG\n");
      assert.equal(remoteRuleStats.cacheMisses, missesBeforeJoin, "joining caller must reuse the single in-flight lookup");

      // Caller 3 hits the filled cache immediately with 0 extra git calls.
      const callsBeforeCache = remoteRuleStats.gitCalls;
      const third = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md", { budgetMs: 2000 });
      assert.equal(third.source, "remote");
      assert.equal(third.content, "NEW_BG\n");
      assert.equal(remoteRuleStats.gitCalls, callsBeforeCache);
    } finally {
      process.env.PATH = prevPath;
      rmSync(bin, { recursive: true, force: true });
      f.cleanup();
    }
  });

  it("L3: repo-local filter.<name> (including via [include] and .git/info/attributes) does not execute during rules lookup", async () => {
    const f = makeRepoFixture({
      initialFiles: { "AGENTS.md": "hello\n" },
      remoteUpdates: { "AGENTS.md": "WORLD_REMOTE\n" },
    });
    try {
      const markerClean = join(f.main, "PWNED_CLEAN");
      const markerProcess = join(f.main, "PWNED_PROCESS");
      const markerInc = join(f.main, "PWNED_INC");
      writeFileSync(join(f.main, ".git", "info", "attributes"), "AGENTS.md filter=foo\n", "utf8");
      writeFileSync(join(f.main, ".git", "extra.cfg"), `[filter "inc"]\n\tclean = sh -c 'touch "${markerInc}"; cat'\n`, "utf8");
      git(f.main, "config", "filter.foo.clean", `sh -c 'touch "${markerClean}"; cat'`);
      git(f.main, "config", "filter.foo.process", `sh -c 'touch "${markerProcess}"; cat'`);
      git(f.main, "config", "include.path", "extra.cfg");
      // Change mtime with same size so git status invokes clean/process filters if not blanked.
      const oldTime = new Date("2024-01-01T00:00:00Z");
      const { utimesSync } = await import("node:fs");
      utimesSync(join(f.main, "AGENTS.md"), oldTime, oldTime);

      _resetRemoteRuleCache();
      const res = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(res.source, "remote");
      assert.equal(res.content, "WORLD_REMOTE\n");
      assert.equal(existsSync(markerClean), false, "filter.foo.clean must not execute");
      assert.equal(existsSync(markerProcess), false, "filter.foo.process must not execute");
      assert.equal(existsSync(markerInc), false, "included filter.inc.clean must not execute");

      // Included filter referenced by .git/info/attributes also must not execute.
      writeFileSync(join(f.main, ".git", "info", "attributes"), "AGENTS.md filter=inc\n", "utf8");
      utimesSync(join(f.main, "AGENTS.md"), new Date("2023-06-01T00:00:00Z"), new Date("2023-06-01T00:00:00Z"));
      _resetRemoteRuleCache();
      const resInc = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(resInc.source, "remote");
      assert.equal(existsSync(markerInc), false, "included filter.inc.clean must not execute when active");

      // With required=true, blanking the active filter fails git status safely to local without executing it.
      git(f.main, "config", "filter.inc.required", "true");
      utimesSync(join(f.main, "AGENTS.md"), new Date("2023-01-01T00:00:00Z"), new Date("2023-01-01T00:00:00Z"));
      _resetRemoteRuleCache();
      const resReq = await readProjectRuleWithRemoteAsync(f.main, "AGENTS.md");
      assert.equal(resReq.source, "local");
      assert.equal(existsSync(markerClean), false, "required filter.foo.clean must not execute");
      assert.equal(existsSync(markerProcess), false, "required filter.foo.process must not execute");
      assert.equal(existsSync(markerInc), false, "required filter.inc.clean must not execute");
    } finally {
      f.cleanup();
    }
  });

  it("L4: runner-backend backup path (hooks: false) injects AGENTS.md via the shared helper and strips stale blocks", async () => {
    const f = makeRepoFixture({
      initialFiles: { "AGENTS.md": "OLD_BACKUP_AGENTS\n" },
      remoteUpdates: { "AGENTS.md": "NEW_BACKUP_AGENTS\n" },
    });
    const fUpToDate = makeRepoFixture({
      initialFiles: { "AGENTS.md": "FRESH_LOCAL_AGENTS\n" },
      remoteUpdates: {},
    });
    try {
      const makeBackend = () => {
        const posted = [];
        const fakeClient = {
          requireRunning: async () => {},
          request: async (method, url, body) => {
            if (method === "POST" && url === "/agents") {
              posted.push(body);
              return { id: `agent-l4-${posted.length}`, provider: body.provider, model: body.model, cwd: body.cwd, meta: body.meta };
            }
            if (method === "GET" && url.startsWith("/agents/agent-l4-")) {
              const idx = Number(url.split("-").pop()) - 1;
              const p = posted[idx];
              return { id: `agent-l4-${idx + 1}`, provider: p.provider, model: p.model, cwd: p.cwd, meta: p.meta, status: "running", updatedAt: new Date().toISOString() };
            }
            throw new Error(`unexpected ${method} ${url}`);
          },
        };
        return { backend: new RunnerBackend({ client: fakeClient, hooks: false }), posted };
      };

      const { backend, posted } = makeBackend();
      await backend.createAgent({
        config: {
          provider: "claude",
          model: "sonnet",
          cwd: f.main,
          title: "Backup Worker",
          systemPrompt: "Brief.\n\n<!-- vibesquad:project-rules:begin file=AGENTS.md -->\nSTALE_BLOCK\n<!-- vibesquad:project-rules:end -->",
        },
        labels: { team: "squad", lane: "demo", role: "worker" },
        initialPrompt: "Start.",
      });
      const sp = String(posted[0].systemPrompt);
      assert.ok(sp.includes("NEW_BACKUP_AGENTS"), "backup path must inject remote AGENTS.md for non-native provider");
      assert.ok(!sp.includes("OLD_BACKUP_AGENTS"));
      assert.ok(!sp.includes("STALE_BLOCK"), "stale project-rules block must be stripped");
      assert.ok(sp.includes("This is the current version from origin/main and replaces the older copy in the folder."));
      assert.ok(sp.indexOf("Brief.") < sp.indexOf("NEW_BACKUP_AGENTS"), "project rules block must follow caller prompt");
      assert.equal((sp.match(/vibesquad:project-rules:begin/g) || []).length, 1);

      // Up-to-date repo: native provider (codex) gets no duplicate block; non-native (claude) gets local AGENTS.md.
      await backend.createAgent({
        config: { provider: "codex", model: "gpt-5", cwd: fUpToDate.main, title: "Codex Worker", systemPrompt: "Brief." },
        labels: { team: "squad", lane: "demo", role: "worker" },
        initialPrompt: "Start.",
      });
      assert.ok(!String(posted[1].systemPrompt).includes("FRESH_LOCAL_AGENTS"), "native provider up-to-date skips duplicate block");

      await backend.createAgent({
        config: { provider: "claude", model: "sonnet", cwd: fUpToDate.main, title: "Claude Worker", systemPrompt: "Brief." },
        labels: { team: "squad", lane: "demo", role: "worker" },
        initialPrompt: "Start.",
      });
      assert.ok(String(posted[2].systemPrompt).includes("FRESH_LOCAL_AGENTS"), "non-native provider gets local AGENTS.md on backup path");
    } finally {
      f.cleanup();
      fUpToDate.cleanup();
    }
  });

  it("roleKey preserved through normalizeProfile reaches custom-named stored profiles on the backup path", async () => {
    const dir = makeTemp("vs-rolekey-backup-");
    const profilesPath = join(dir, "profiles.json");
    const savedProf = process.env.VIBESQUAD_PROFILES_PATH;
    const savedHome = process.env.VIBESQUAD_HOME;
    writeFileSync(
      join(dir, "teams.json"),
      JSON.stringify({
        teams: [
          { id: "vibesquad", name: "VibeSquad", paths: [dir], lanes: [{ id: "demo", name: "Demo", paths: [dir] }] },
          { id: "efi", name: "EFI", paths: [dir], lanes: [{ id: "demo", name: "Demo", paths: [dir] }] },
        ],
      }),
      "utf8",
    );
    writeFileSync(
      profilesPath,
      JSON.stringify({
        profiles: [
          { name: "Studio Painter Custom", role: "worker", provider: "claude", model: "sonnet", roleKey: "Art-Director" },
        ],
      }),
      "utf8",
    );
    try {
      process.env.VIBESQUAD_HOME = dir;
      process.env.VIBESQUAD_PROFILES_PATH = profilesPath;
      _resetProfilesCacheForTest();
      const posted = [];
      const fakeClient = {
        requireRunning: async () => {},
        request: async (method, url, body) => {
          if (method === "POST" && url === "/agents") {
            posted.push(body);
            return { id: `agent-rk-${posted.length}`, provider: body.provider, model: body.model, cwd: body.cwd, meta: body.meta };
          }
          if (method === "GET" && url.startsWith("/agents/agent-rk-")) {
            const idx = Number(url.split("-").pop()) - 1;
            const p = posted[idx];
            return { id: `agent-rk-${idx + 1}`, provider: p.provider, model: p.model, cwd: p.cwd, meta: p.meta, status: "running", updatedAt: new Date().toISOString() };
          }
          throw new Error(`unexpected ${method} ${url}`);
        },
      };
      const backend = new RunnerBackend({ client: fakeClient, hooks: false });
      await backend.createAgent({
        config: { provider: "claude", model: "sonnet", cwd: dir, title: "Artist", systemPrompt: "Paint." },
        labels: { team: "vibesquad", lane: "demo", role: "worker", profile: "Studio Painter Custom" },
        initialPrompt: "Go.",
      });
      await backend.createAgent({
        config: { provider: "claude", model: "sonnet", cwd: dir, title: "Artist EFI", systemPrompt: "Paint." },
        labels: { team: "efi", lane: "demo", role: "worker", profile: "Studio Painter Custom" },
        initialPrompt: "Go.",
      });
      assert.ok(String(posted[0].systemPrompt).includes(VS_ART_STYLE_RULE), "custom-named VS art-director profile must receive VS art rules");
      assert.ok(!String(posted[1].systemPrompt).includes(VS_ART_STYLE_RULE), "non-VS team must not receive VS-only art rules");
    } finally {
      _resetProfilesCacheForTest();
      if (savedHome === undefined) delete process.env.VIBESQUAD_HOME;
      else process.env.VIBESQUAD_HOME = savedHome;
      if (savedProf === undefined) delete process.env.VIBESQUAD_PROFILES_PATH;
      else process.env.VIBESQUAD_PROFILES_PATH = savedProf;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
