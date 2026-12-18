import "./setup/worktree-runner.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Runner } from "../runner/runner.mjs";
import { cleanupProjectsFolder, removeSweptWorktree, removeTeamWorktrees } from "../server/team-worktrees.mjs";

const git = (args, cwd) => execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const agentsDir = join(process.env.VIBESQUAD_HOME, "runner", "agents");
const agentId = "rn-268200000001";
const agentFile = join(agentsDir, agentId + ".jsonl");

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "vs-live-worktree-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(agentFile, { force: true });
  });
  const repo = join(root, "repo");
  const wt = join(root, "unit");
  git(["init", "-q", "-b", "master", repo], root);
  git(["commit", "-q", "--allow-empty", "-m", "base"], repo);
  git(["worktree", "add", "-q", "-b", "unit", wt], repo);
  return { root, repo, wt };
}

function recordAgent(cwd, status, { archived = false } = {}) {
  const events = [
    { type: "created", provider: "claude", cwd },
    { type: "session", sessionId: "saved-session" },
    { type: "status", status },
  ];
  if (archived) events.push({ type: "archive" });
  writeFileSync(agentFile, events.map((event, seq) => JSON.stringify({ ...event, seq, ts: Date.now() })).join("\n") + "\n");
}

test("swept worktree keeps active and resumable runs before touching build output", (t) => {
  const { repo, wt } = fixture(t);
  const cwd = join(wt, "dist", "nested");
  mkdirSync(cwd, { recursive: true });
  const marker = join(cwd, "file");
  writeFileSync(marker, "build");
  for (const status of ["running", "idle", "parked"]) {
    recordAgent(cwd, status);
    assert.deepEqual(removeSweptWorktree(repo, wt, { buildOutput: ["dist"] }), { removed: false, reason: "live-cwd" });
    assert.ok(existsSync(marker));
  }
  recordAgent(cwd, "parked", { archived: true });
  assert.deepEqual(removeSweptWorktree(repo, wt, { buildOutput: ["dist"] }), { removed: true });
  assert.equal(existsSync(wt), false);
});

test("a partially unreadable roster keeps the worktree", (t) => {
  const { root, repo, wt } = fixture(t);
  recordAgent(root, "idle");
  const unreadable = join(agentsDir, "rn-268200000002.jsonl");
  writeFileSync(unreadable, "truncated log");
  t.after(() => rmSync(unreadable, { force: true }));
  assert.deepEqual(removeSweptWorktree(repo, wt), { removed: false, reason: "live-cwd-unknown" });
  assert.ok(existsSync(wt));
});

test("team deletion keeps the worktree and its branch", (t) => {
  const { repo, wt } = fixture(t);
  recordAgent(wt, "idle");
  const [row] = removeTeamWorktrees([{ path: wt, branch: "unit" }]);
  assert.deepEqual([row.worktree, row.branchResult, row.reason], ["kept", "kept", "live-cwd"]);
  assert.equal(git(["branch", "--list", "unit"], repo), "+ unit");
  assert.ok(existsSync(wt));
});

test("projects cleanup keeps a live linked checkout when merged or unmerged", (t) => {
  const { root, wt } = fixture(t);
  recordAgent(wt, "parked");
  function check() {
    const row = cleanupProjectsFolder(root, { apply: true }).items.find((item) => item.path === wt);
    assert.deepEqual([row.action, row.reason], ["kept", "live-cwd"]);
    assert.ok(existsSync(wt));
    return row;
  }
  assert.equal(check().merged, true);
  git(["commit", "-q", "--allow-empty", "-m", "unmerged"], wt);
  assert.equal(check().merged, false);
});

test("runner create and unarchive cannot register a live run during removal", (t) => {
  const { repo, wt } = fixture(t);
  recordAgent(wt, "parked", { archived: true });
  const runner = new Runner({ dir: agentsDir, adapters: { claude: {} }, bgProbe: null });
  t.after(() => runner.closeRosterWatch());
  const guardedGit = (args, cwd, options) => {
    if (args.includes("remove")) {
      assert.throws(() => runner.create({ provider: "claude", cwd: wt }), { status: 409 });
      assert.throws(() => runner.unarchive(agentId), { status: 409 });
    }
    return git(args, cwd, options);
  };
  assert.deepEqual(removeSweptWorktree(repo, wt, { git: guardedGit }), { removed: true });
  assert.doesNotThrow(() => runner.unarchive(agentId));
});
