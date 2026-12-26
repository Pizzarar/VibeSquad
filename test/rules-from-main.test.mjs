import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, it } from "node:test";

import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import {
  MAX_PROJECT_RULES_CHARS,
  _resetRemoteRuleCache,
  projectRulesBlock,
  readProjectRuleWithRemote,
  remoteRuleStats,
  rolePack,
} from "../server/hooks/agent-duties.ts";

function git(cwd, ...args) {
  return execFileSync("git", args, {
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

describe("readProjectRuleWithRemote / rules-from-main", () => {
  beforeEach(() => {
    _resetRemoteRuleCache();
  });

  it("reads remote AGENTS.md and docs/LEAD_RULES.md in a clean main checkout behind origin/HEAD, with replacement note", () => {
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

      const aRes = readProjectRuleWithRemote(f.main, "AGENTS.md");
      assert.equal(aRes.source, "remote");
      assert.equal(aRes.ref, "origin/main");
      assert.equal(aRes.differsFromLocal, true);
      assert.equal(aRes.content, expectedAgents);

      const lRes = readProjectRuleWithRemote(f.main, "docs/LEAD_RULES.md");
      assert.equal(lRes.source, "remote");
      assert.equal(lRes.ref, "origin/main");
      assert.equal(lRes.differsFromLocal, true);
      assert.equal(lRes.content, expectedLead);

      const leadText = rolePack("lead", f.main);
      assert.ok(leadText.includes("NEW_LEAD_RULE"));
      assert.ok(!leadText.includes("OLD_LEAD_RULE"));
      assert.ok(leadText.includes("This is the current version from origin/main and replaces the older copy in the folder."));

      // All providers affected by stale local AGENTS.md get the remote copy + replacement sentence.
      for (const prov of ["grok", "codex", "opencode", "antigravity-cli", "claude"]) {
        const block = projectRulesBlock(f.main, prov);
        assert.ok(block.includes("NEW_AGENTS_RULE"), prov);
        assert.ok(!block.includes("OLD_AGENTS_RULE"), prov);
        assert.ok(block.includes("This is the current version from origin/main and replaces the older copy in the folder."), prov);
      }
    } finally {
      f.cleanup();
    }
  });

  it("handles claude bare @AGENTS.md shim vs real CLAUDE.md on a stale main checkout", () => {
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
      const shimBlock = projectRulesBlock(f.main, "claude");
      assert.ok(shimBlock.includes("NEW_AGENTS"));
      assert.ok(shimBlock.includes("This is the current version from origin/main and replaces the older copy in the folder."));

      // Real CLAUDE.md (not a bare @AGENTS.md shim): keep existing behavior (claude loads CLAUDE.md natively).
      writeFileSync(join(f.main, "CLAUDE.md"), "# Real CLAUDE rules\n", "utf8");
      assert.equal(projectRulesBlock(f.main, "claude"), "");
    } finally {
      f.cleanup();
    }
  });

  it("handles remote-only files without replacement note, and remote-deleted files yield no rules", () => {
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
      const aRes = readProjectRuleWithRemote(f.main, "AGENTS.md");
      assert.equal(aRes.source, "remote");
      assert.equal(aRes.exists, true);
      assert.equal(aRes.localExists, false);
      assert.equal(aRes.differsFromLocal, false);
      assert.equal(aRes.content, "REMOTE_ONLY_AGENTS\n");

      // Both non-native (grok) and native (codex) receive remote-only AGENTS.md with NO replacement sentence.
      for (const prov of ["grok", "codex", "opencode", "antigravity-cli", "claude"]) {
        const block = projectRulesBlock(f.main, prov);
        assert.ok(block.includes("REMOTE_ONLY_AGENTS"), prov);
        assert.ok(!block.includes("replaces the older copy"), prov);
      }

      const lRes = readProjectRuleWithRemote(f.main, "docs/LEAD_RULES.md");
      assert.equal(lRes.source, "remote");
      assert.equal(lRes.exists, false);
      assert.equal(lRes.localExists, true);
      assert.equal(lRes.differsFromLocal, true);
      const leadText = rolePack("lead", f.main);
      assert.ok(!leadText.includes("DELETED_LEAD_RULE"));
      assert.ok(!leadText.includes("## Project lead rules"));
    } finally {
      f.cleanup();
    }
  });

  it("returns no rules when remote deletes AGENTS.md", () => {
    const f = makeRepoFixture({
      initialFiles: { "AGENTS.md": "STALE_DELETED_AGENTS\n" },
      remoteDeletes: ["AGENTS.md"],
    });
    try {
      assert.equal(projectRulesBlock(f.main, "grok"), "");
      assert.equal(projectRulesBlock(f.main, "claude"), "");
      assert.equal(projectRulesBlock(f.main, "codex"), "");
    } finally {
      f.cleanup();
    }
  });

  it("does not add replacement note when remote and local copies are identical, and skips injection for native providers", () => {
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
      const aRes = readProjectRuleWithRemote(f.main, "AGENTS.md");
      assert.equal(aRes.source, "remote");
      assert.equal(aRes.differsFromLocal, false);

      const grokBlock = projectRulesBlock(f.main, "grok");
      assert.ok(grokBlock.includes("SAME_AGENTS"));
      assert.ok(!grokBlock.includes("replaces the older copy"));

      assert.equal(projectRulesBlock(f.main, "codex"), "");
      assert.equal(projectRulesBlock(f.main, "opencode"), "");
      assert.equal(projectRulesBlock(f.main, "antigravity-cli"), "");

      const leadText = rolePack("lead", f.main);
      assert.ok(leadText.includes("SAME_LEAD"));
      assert.ok(!leadText.includes("replaces the older copy"));
    } finally {
      f.cleanup();
    }
  });

  it("decides each file independently and uses remote when local commits only changed other files", () => {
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
      assert.equal(readProjectRuleWithRemote(f.main, "AGENTS.md").source, "remote");
      assert.equal(readProjectRuleWithRemote(f.main, "docs/LEAD_RULES.md").source, "remote");

      // Now edit AGENTS.md locally (unstaged): AGENTS.md stays local, LEAD_RULES.md still remote!
      writeFileSync(join(f.main, "AGENTS.md"), "LOCAL_DIRTY_AGENTS\n", "utf8");
      const aRes = readProjectRuleWithRemote(f.main, "AGENTS.md");
      const lRes = readProjectRuleWithRemote(f.main, "docs/LEAD_RULES.md");
      assert.equal(aRes.source, "local");
      assert.equal(aRes.content, "LOCAL_DIRTY_AGENTS\n");
      assert.equal(lRes.source, "remote");
      assert.equal(lRes.content, "REMOTE_LEAD\n");
    } finally {
      f.cleanup();
    }
  });

  it("keeps local version for staged, untracked, ignored-untracked, uncommitted delete, and local-only commits", () => {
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
      const ignored = readProjectRuleWithRemote(f.main, "docs/LEAD_RULES.md");
      assert.equal(ignored.source, "local");
      assert.equal(ignored.content, "IGNORED_LOCAL_LEAD\n");

      // Staged modification of AGENTS.md -> local
      writeFileSync(join(f.main, "AGENTS.md"), "STAGED_AGENTS\n", "utf8");
      git(f.main, "add", "AGENTS.md");
      assert.equal(readProjectRuleWithRemote(f.main, "AGENTS.md").source, "local");
      assert.equal(readProjectRuleWithRemote(f.main, "AGENTS.md").content, "STAGED_AGENTS\n");

      // Uncommitted deletion of AGENTS.md -> local (missing)
      git(f.main, "reset", "-q", "HEAD", "--", "AGENTS.md");
      unlinkSync(join(f.main, "AGENTS.md"));
      const deleted = readProjectRuleWithRemote(f.main, "AGENTS.md");
      assert.equal(deleted.source, "local");
      assert.equal(deleted.exists, false);

      // Restore and make a local-only commit touching AGENTS.md -> local
      git(f.main, "checkout", "-q", "--", "AGENTS.md");
      commitFile(f.main, "AGENTS.md", "LOCAL_COMMIT_AGENTS\n", "local AGENTS change");
      const localCommit = readProjectRuleWithRemote(f.main, "AGENTS.md");
      assert.equal(localCommit.source, "local");
      assert.equal(localCommit.content, "LOCAL_COMMIT_AGENTS\n");
    } finally {
      f.cleanup();
    }
  });

  it("keeps local version for plain untracked file even when remote added it", () => {
    const f = makeRepoFixture({
      remoteUpdates: { "AGENTS.md": "REMOTE_NEW_AGENTS\n" },
    });
    try {
      writeFileSync(join(f.main, "AGENTS.md"), "UNTRACKED_LOCAL_AGENTS\n", "utf8");
      const res = readProjectRuleWithRemote(f.main, "AGENTS.md");
      assert.equal(res.source, "local");
      assert.equal(res.content, "UNTRACKED_LOCAL_AGENTS\n");
    } finally {
      f.cleanup();
    }
  });

  it("uses local version with zero git calls in linked worktrees", () => {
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
      const aRes = readProjectRuleWithRemote(wt, "AGENTS.md");
      const lRes = readProjectRuleWithRemote(wt, "docs/LEAD_RULES.md");
      assert.equal(aRes.source, "local");
      assert.equal(aRes.content, "WT_BASE_AGENTS\n");
      assert.equal(lRes.source, "local");
      assert.equal(lRes.content, "WT_BASE_LEAD\n");
      assert.equal(remoteRuleStats.gitCalls, 0);
    } finally {
      f.cleanup();
    }
  });

  it("falls back to local with zero git calls for non-default branch, detached HEAD, no git repo, missing origin/HEAD, and up-to-date checkout", () => {
    const f = makeRepoFixture({
      initialFiles: { "AGENTS.md": "LOCAL_AGENTS\n" },
      remoteUpdates: { "AGENTS.md": "REMOTE_AGENTS\n" },
    });
    const nonGit = makeTemp("vs-nongit-");
    try {
      writeFileSync(join(nonGit, "AGENTS.md"), "NONGIT_AGENTS\n", "utf8");

      // Non-git folder
      _resetRemoteRuleCache();
      assert.equal(readProjectRuleWithRemote(nonGit, "AGENTS.md").content, "NONGIT_AGENTS\n");
      assert.equal(remoteRuleStats.gitCalls, 0);

      // Non-default branch
      git(f.main, "checkout", "-q", "-b", "other-branch");
      _resetRemoteRuleCache();
      assert.equal(readProjectRuleWithRemote(f.main, "AGENTS.md").content, "LOCAL_AGENTS\n");
      assert.equal(remoteRuleStats.gitCalls, 0);

      // Detached HEAD
      git(f.main, "checkout", "-q", "--detach", "main");
      _resetRemoteRuleCache();
      assert.equal(readProjectRuleWithRemote(f.main, "AGENTS.md").content, "LOCAL_AGENTS\n");
      assert.equal(remoteRuleStats.gitCalls, 0);

      // Missing origin/HEAD
      git(f.main, "checkout", "-q", "main");
      git(f.main, "remote", "set-head", "origin", "-d");
      _resetRemoteRuleCache();
      assert.equal(readProjectRuleWithRemote(f.main, "AGENTS.md").content, "LOCAL_AGENTS\n");
      assert.equal(remoteRuleStats.gitCalls, 0);

      // Restore origin/HEAD and fast-forward to up-to-date
      git(f.main, "remote", "set-head", "origin", "main");
      git(f.main, "merge", "-q", "--ff-only", "origin/main");
      _resetRemoteRuleCache();
      assert.equal(readProjectRuleWithRemote(f.main, "AGENTS.md").content, "REMOTE_AGENTS\n");
      assert.equal(readProjectRuleWithRemote(f.main, "AGENTS.md").source, "local");
      assert.equal(remoteRuleStats.gitCalls, 0);
    } finally {
      f.cleanup();
      rmSync(nonGit, { recursive: true, force: true });
    }
  });

  it("refuses remote symlinks (120000) and never injects symlink target text", () => {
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
      const aRes = readProjectRuleWithRemote(f.main, "AGENTS.md");
      assert.equal(aRes.source, "remote");
      assert.equal(aRes.unsafeSymlink, true);
      assert.equal(aRes.content, null);
      assert.equal(projectRulesBlock(f.main, "grok"), "");
      assert.equal(projectRulesBlock(f.main, "codex"), "");

      const lRes = readProjectRuleWithRemote(f.main, "docs/LEAD_RULES.md");
      assert.equal(lRes.source, "remote");
      assert.equal(lRes.unsafeSymlink, true);
      assert.equal(lRes.content, null);
      assert.ok(!rolePack("lead", f.main).includes("secret.txt"));
    } finally {
      f.cleanup();
    }
  });

  it("caps oversized remote AGENTS.md and neutralizes prompt markers", () => {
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
      const block = projectRulesBlock(f.main, "grok");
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

  it("resolves packed refs and caches by HEAD, remote ref, and working file stamp", () => {
    const f = makeRepoFixture({
      initialFiles: { "AGENTS.md": "V1_AGENTS\n" },
      remoteUpdates: { "AGENTS.md": "V2_AGENTS\n" },
    });
    try {
      git(f.main, "pack-refs", "--all", "--prune");
      _resetRemoteRuleCache();

      const first = readProjectRuleWithRemote(f.main, "AGENTS.md");
      assert.equal(first.source, "remote");
      assert.equal(first.content, "V2_AGENTS\n");
      const callsAfterCold = remoteRuleStats.gitCalls;
      assert.ok(callsAfterCold > 0);
      assert.equal(remoteRuleStats.cacheMisses, 1);
      assert.equal(remoteRuleStats.cacheHits, 0);

      // Cached read: 0 extra git calls!
      const second = readProjectRuleWithRemote(f.main, "AGENTS.md");
      assert.equal(second.content, "V2_AGENTS\n");
      assert.equal(remoteRuleStats.gitCalls, callsAfterCold);
      assert.equal(remoteRuleStats.cacheHits, 1);

      // Working file edit invalidates cache immediately.
      writeFileSync(join(f.main, "AGENTS.md"), "V1_LOCAL_EDIT\n", "utf8");
      const third = readProjectRuleWithRemote(f.main, "AGENTS.md");
      assert.equal(third.source, "local");
      assert.equal(third.content, "V1_LOCAL_EDIT\n");
      assert.ok(remoteRuleStats.gitCalls > callsAfterCold);
      const callsAfterEdit = remoteRuleStats.gitCalls;

      // Remote ref move invalidates cache immediately.
      git(f.main, "checkout", "-q", "--", "AGENTS.md");
      commitFile(f.pusher, "AGENTS.md", "V3_AGENTS\n", "v3");
      git(f.pusher, "push", "-q", "origin", "main");
      git(f.main, "fetch", "-q", "origin");
      const fourth = readProjectRuleWithRemote(f.main, "AGENTS.md");
      assert.equal(fourth.source, "remote");
      assert.equal(fourth.content, "V3_AGENTS\n");
      assert.ok(remoteRuleStats.gitCalls > callsAfterEdit);
    } finally {
      f.cleanup();
    }
  });

  it("falls back to local without throwing when git fails", () => {
    const f = makeRepoFixture({
      initialFiles: { "AGENTS.md": "FALLBACK_LOCAL\n" },
      remoteUpdates: { "AGENTS.md": "REMOTE_UNREACHABLE\n" },
    });
    const prevPath = process.env.PATH;
    try {
      process.env.PATH = makeTemp("vs-empty-bin-");
      _resetRemoteRuleCache();
      const res = readProjectRuleWithRemote(f.main, "AGENTS.md");
      assert.equal(res.source, "local");
      assert.equal(res.content, "FALLBACK_LOCAL\n");
    } finally {
      const emptyBin = process.env.PATH;
      process.env.PATH = prevPath;
      rmSync(emptyBin, { recursive: true, force: true });
      f.cleanup();
    }
  });

  it("never reads or overrides a local symlink escaping the project root (L4)", () => {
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
        const res = readProjectRuleWithRemote(f.main, "AGENTS.md");
        assert.equal(res.escapesRoot, true);
        assert.equal(res.content, null);
        assert.equal(projectRulesBlock(f.main, "codex"), "");
        assert.equal(seen.some((p) => p.includes("secret.md")), false);
      } finally {
        fs.readFileSync = origRead;
      }
    } finally {
      f.cleanup();
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("runner-backend backup path (hooks: false) injects remote docs/LEAD_RULES.md for leads", async () => {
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
});
