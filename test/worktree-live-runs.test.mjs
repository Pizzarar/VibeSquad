import "./setup/hermetic.mjs";
import "./setup/worktree-runner.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { registerWorktreeLogDir } from "../runner/lock.mjs";
import { Runner } from "../runner/runner.mjs";
import { createServer, writeDiscovery } from "../runner/server.mjs";
import { RunnerClient } from "../server/backend/runner-client.mjs";
import { RunnerBackend } from "../server/backend/runner-backend.mjs";
import {
  ARCHIVE_LEDGER_FILE,
  archiveWorktree,
  cancelDeferredScratchCleanup,
  cleanupProjectsFolder,
  defaultGit,
  flushDeferredScratchCleanups,
  guardScratchWorktreeRemoval,
  pendingDeferredScratchCleanups,
  removeSweptWorktree,
  removeTeamWorktrees,
  scheduleDeferredScratchCleanup,
  sweepAllRepos,
  ZERO_COMMIT_HOLD_MS,
} from "../server/team-worktrees.mjs";
import { pruneStaleTipWorktrees, removeTempWorktree } from "../server/sync-runtime.mjs";
import { runHeavyInWorker } from "../server/worktree-autosweep.mjs";

const git = (args, cwd) => execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", ...args], { cwd, encoding: "utf8", stdio: "pipe" }).trim();
const agentsDir = join(process.env.VIBESQUAD_HOME, "runner", "agents");
const agentId = "rn-268200000001";
const agentFile = join(agentsDir, agentId + ".jsonl");

function fixture(t, worktreePath = ["unit"]) {
  const root = mkdtempSync(join(tmpdir(), "vs-live-worktree-"));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(agentFile, { force: true });
  });
  const repo = join(root, "repo");
  const wt = join(root, ...worktreePath);
  git(["init", "-q", "-b", "master", repo], root);
  git(["commit", "-q", "--allow-empty", "-m", "base"], repo);
  git(["worktree", "add", "-q", "-b", "unit", wt], repo);
  return { root, repo, wt };
}

function recordAgent(cwd, status, { archived = false, autoArchived = false, archiveTime = Date.now(), file = agentFile } = {}) {
  const events = [
    { type: "created", provider: "claude", cwd, ...(autoArchived ? { meta: { role: "worker", labels: { "vs.auto-archived": "1" } } } : {}) },
    { type: "session", sessionId: "saved-session" },
    { type: "status", status },
  ];
  if (archived || autoArchived) events.push({ type: "archive", ts: archiveTime });
  writeFileSync(file, events.map((event, seq) => JSON.stringify({ ts: Date.now(), ...event, seq })).join("\n") + "\n");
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
  recordAgent(cwd, "parked", { autoArchived: true });
  assert.deepEqual(removeSweptWorktree(repo, wt, { buildOutput: ["dist"] }), { removed: false, reason: "live-cwd" });
  recordAgent(cwd, "parked", { autoArchived: true, archiveTime: Date.now() - ZERO_COMMIT_HOLD_MS });
  assert.deepEqual(removeSweptWorktree(repo, wt, { buildOutput: ["dist"] }), { removed: true });
  assert.equal(existsSync(wt), false);
});

test("a partially unreadable roster keeps the worktree", (t) => {
  const { root, repo, wt } = fixture(t);
  recordAgent(root, "idle");
  const unreadable = join(agentsDir, "rn-268200000002.jsonl");
  writeFileSync(unreadable, "truncated log");
  t.after(() => rmSync(unreadable, { recursive: true, force: true }));
  const warnings = t.mock.method(console, "warn", () => {});
  const reason = "live-cwd-unknown (incomplete runner log rn-268200000002.jsonl)";
  assert.deepEqual(removeSweptWorktree(repo, wt), { removed: false, reason });
  assert.match(warnings.mock.calls[0].arguments[0], /rn-268200000002\.jsonl/);
  rmSync(unreadable);
  mkdirSync(unreadable);
  assert.deepEqual(removeSweptWorktree(repo, wt), { removed: false, reason: "live-cwd-unknown (cannot read runner log rn-268200000002.jsonl)" });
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
  const env = { ...process.env, VIBESQUAD_HOME: join(root, "other-home"), VIBESQUAD_WORKTREES_DIR: join(root, "sanctuary") };
  const dir = join(env.VIBESQUAD_HOME, "runner", "agents");
  mkdirSync(dir, { recursive: true });
  recordAgent(wt, "parked", { file: join(dir, agentId + ".jsonl") });
  function check() {
    const row = cleanupProjectsFolder(root, { apply: true, env }).items.find((item) => item.path === wt);
    assert.deepEqual([row.action, row.reason], ["kept", "live-cwd"]);
    assert.ok(existsSync(wt));
    return row;
  }
  assert.equal(check().merged, true);
  git(["commit", "-q", "--allow-empty", "-m", "unmerged"], wt);
  assert.equal(check().merged, false);
});

test("runner create and unarchive cannot register a live run during removal, and unrelated spawns are not blocked by slow remove", (t) => {
  const { root, repo, wt } = fixture(t);
  const otherCwd = join(root, "other");
  mkdirSync(otherCwd, { recursive: true });
  recordAgent(wt, "parked", { archived: true });
  const runner = new Runner({ dir: agentsDir, adapters: { claude: {} }, bgProbe: null });
  t.after(() => runner.closeRosterWatch());
  let createdDuringRemove = null;
  const guardedGit = (args, cwd, options) => {
    if (args.includes("worktree") && args.includes("move")) {
      assert.throws(() => runner.create({ provider: "claude", cwd: wt }), { status: 409 });
      assert.throws(() => runner.unarchive(agentId), { status: 409 });
    }
    if (args.includes("worktree") && args.includes("remove")) {
      // idea-2785 M1: after the atomic move, the runner lock is released so spawns elsewhere proceed immediately.
      createdDuringRemove = runner.create({ provider: "claude", cwd: otherCwd });
    }
    return git(args, cwd, options);
  };
  assert.deepEqual(removeSweptWorktree(repo, wt, { git: guardedGit }), { removed: true });
  assert.equal(typeof createdDuringRemove, "string", "unrelated spawn succeeded while git worktree remove ran");
  assert.match(createdDuringRemove, /^rn-/);
  rmSync(join(agentsDir, `${createdDuringRemove}.jsonl`), { force: true });
  assert.throws(() => runner.unarchive(agentId), { status: 410, message: "worktree swept; spawn a fresh worker" });
});

test("incident replay: a merged worker checkout survives the follow-up window and a later send reports a swept checkout", async (t) => {
  const { root, repo, wt } = fixture(t, ["sanctuary", "repo", "unit"]);
  git(["commit", "-q", "--allow-empty", "-m", "worker commit"], wt);
  git(["merge", "-q", "--no-ff", "-m", "Merge branch 'unit'", "unit"], repo);
  const sweep = () => sweepAllRepos({ root: join(root, "sanctuary"), apply: true, liveCwds: [], freshGraceMs: 0 }).repos[0].results[0];
  recordAgent(wt, "parked", { autoArchived: true, archiveTime: Date.now() - 11 * 60_000 });
  assert.equal(sweep().reason, "live-cwd");
  assert.ok(existsSync(wt));
  recordAgent(wt, "parked", { autoArchived: true, archiveTime: Date.now() - ZERO_COMMIT_HOLD_MS });
  assert.equal(sweep().action, "removed");
  assert.equal(existsSync(wt), false);

  const runner = new Runner({ dir: agentsDir, adapters: { claude: { canPark: true } }, bgProbe: null });
  const server = createServer(runner, { token: "test-token" });
  t.after(() => {
    server.close();
    server.closeAllConnections();
    runner.shutdown();
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const home = join(process.env.VIBESQUAD_HOME, "runner");
  t.after(() => {
    rmSync(join(home, "runner.json"), { force: true });
    rmSync(join(home, "token"), { force: true });
  });
  writeDiscovery(home, { port: server.address().port, token: "test-token" });
  const backend = new RunnerBackend({ client: new RunnerClient({ home, env: {} }) });
  await assert.rejects(backend.sendAgentPrompt(agentId, "follow-up"), { status: 410, message: "worktree swept; spawn a fresh worker" });
  backend.live.archived.add(agentId);
  await assert.rejects(backend.sendAgentPrompt(agentId, "cached follow-up"), { status: 410, message: "worktree swept; spawn a fresh worker" });
  const { agent } = await backend.fetchAgent(agentId);
  assert.ok(agent.archivedAt);
  assert.equal(agent.labels["vs.auto-archived"], "1");
});

test("manual apply rechecks the real roster even with a stale live-CWD snapshot", (t) => {
  const { root, wt } = fixture(t, ["sanctuary", "repo", "unit"]);
  recordAgent(join(wt, "nested"), "running");
  const res = sweepAllRepos({ root: join(root, "sanctuary"), apply: true, liveCwds: [], freshGraceMs: 0 });
  const [row] = res.repos[0].results;
  assert.deepEqual([row.action, row.reason], ["kept", "live-cwd"]);
  assert.ok(existsSync(wt));
});

test("auto-sweep worker keeps a worktree that gained a run after the tick took its snapshot", async (t) => {
  const { root, repo, wt } = fixture(t, ["sanctuary", "repo", "unit"]);
  const prev = git(["rev-parse", "HEAD"], repo);
  git(["commit", "-q", "--allow-empty", "-m", "unit"], wt);
  git(["merge", "-q", "--no-ff", "-m", "Merge branch 'unit'", "unit"], repo);
  recordAgent(wt, "parked");
  const res = await runHeavyInWorker("sweep", {
    root: join(root, "sanctuary"),
    groups: [{
      repo: { name: "repo", repoRoot: repo },
      def: { name: "master", refs: ["refs/heads/master"] },
      moves: [{ prev, tip: git(["rev-parse", "HEAD"], repo), ref: "refs/heads/master" }],
    }],
    apply: true,
    now: Date.now(),
    liveCwds: [],
  });
  const [row] = res.results;
  assert.deepEqual([row.action, row.reason], ["kept", "live-cwd"]);
  assert.ok(existsSync(wt));
});

test("retention keeps the checkout and rolls back its archive ref when a run appears late", (t) => {
  const { root, repo, wt } = fixture(t);
  let checks = 0;
  const result = archiveWorktree(repo, wt, {
    branch: "unit",
    ledgerRoot: root,
    beforeRef: () => {
      if (++checks === 2) recordAgent(wt, "idle");
      return null;
    },
  });
  assert.deepEqual(result, { archived: false, reason: "live-cwd", ref: "refs/vs-archive/unit" });
  assert.equal(git(["for-each-ref", "refs/vs-archive/unit"], repo), "");
  assert.ok(existsSync(wt));
  const [archive, rollback] = readFileSync(join(root, ARCHIVE_LEDGER_FILE), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(archive.op, "archive");
  assert.equal(rollback.op, "archive-rollback");
  assert.equal(rollback.commit, archive.commit);
  assert.equal(rollback.rolledBack, true);
  assert.equal(rollback.reason, "live-cwd");
});

test("retention writes the archive ledger before the forced git removal", (t) => {
  const { root, repo, wt } = fixture(t);
  let refAtRemoval;
  const result = archiveWorktree(repo, wt, {
    branch: "unit",
    ledgerRoot: root,
    git: (args, cwd, opts) => {
      if (args.includes("--force") && args.includes("remove")) {
        refAtRemoval = JSON.parse(readFileSync(join(root, ARCHIVE_LEDGER_FILE), "utf8")).ref;
      }
      return defaultGit(args, cwd, opts);
    },
  });
  assert.equal(result.removed, true);
  assert.equal(refAtRemoval, result.ref);
});

test("retention keeps the checkout when it cannot write the archive ledger", (t) => {
  const { root, repo, wt } = fixture(t);
  writeFileSync(join(root, ARCHIVE_LEDGER_FILE), "");
  t.mock.method(console, "warn", () => {});
  const result = archiveWorktree(repo, wt, { branch: "unit", ledgerRoot: join(root, ARCHIVE_LEDGER_FILE) });
  assert.equal(result.reason, "archive-ledger-unwritable");
  assert.ok(existsSync(wt));
  assert.equal(git(["for-each-ref", result.ref], repo), "");
});

test("restart sync keeps a live tip worktree during stale-cache and current-build cleanup", (t) => {
  const { root, repo, wt } = fixture(t, ["cache", "tip-live"]);
  recordAgent(wt, "parked");
  const logs = [];
  const options = { log: (line) => logs.push(line), detach: () => assert.fail("live worktree must not be touched") };
  assert.deepEqual(pruneStaleTipWorktrees(repo, join(root, "cache"), undefined, options), []);
  assert.equal(removeTempWorktree(repo, wt, undefined, options), false);
  assert.equal(logs.filter((line) => line.endsWith("(live-cwd)")).length, 2);
  assert.ok(existsSync(wt));

  recordAgent(wt, "parked", { archived: true });
  assert.deepEqual(pruneStaleTipWorktrees(repo, join(root, "cache")), ["tip-live"]);
  assert.equal(existsSync(wt), false);
});

test("worktree removal honors a parked run in a runner's custom log directory", (t) => {
  const { root, repo, wt } = fixture(t);
  const env = { ...process.env, VIBESQUAD_HOME: join(root, "custom-home") };
  const standard = join(env.VIBESQUAD_HOME, "runner", "agents");
  const custom = join(root, "custom-agent-dir");
  mkdirSync(custom);
  registerWorktreeLogDir(standard, custom);
  const file = join(custom, agentId + ".jsonl");
  recordAgent(wt, "parked", { file });
  assert.deepEqual(removeSweptWorktree(repo, wt, { env }), { removed: false, reason: "live-cwd" });
  rmSync(custom, { recursive: true });
  assert.deepEqual(removeSweptWorktree(repo, wt, { env }), { removed: false, reason: "live-cwd-unknown (cannot read runner log directory custom-agent-dir)" });
  assert.ok(existsSync(wt));
});

test("idea-2785 L3: removeTeamWorktrees explains auto-archive follow-up hold expiry instead of generic live-cwd", (t) => {
  const { repo, wt } = fixture(t);
  const archiveTime = Date.now() - 10 * 60_000;
  recordAgent(wt, "parked", { autoArchived: true, archiveTime });
  const [row] = removeTeamWorktrees([{ path: wt, branch: "unit" }]);
  assert.equal(row.worktree, "kept");
  assert.match(row.reason, /^auto-archive follow-up hold until \d{4}-\d{2}-\d{2}T/);
  assert.ok(existsSync(wt));
  assert.ok(git(["branch", "--list", "unit"], repo));
});

test("idea-2785 M1: failed git worktree remove after atomic move restores the checkout to its original path", (t) => {
  const { repo, wt } = fixture(t);
  const failingGit = (args, cwd, opts) => {
    if (args.includes("worktree") && args.includes("remove")) {
      throw Object.assign(new Error("boom"), { stderr: "fatal: simulated dirty failure" });
    }
    return defaultGit(args, cwd, opts);
  };
  const res = removeSweptWorktree(repo, wt, { git: failingGit });
  assert.equal(res.removed, false);
  assert.match(res.reason, /simulated dirty failure/);
  assert.ok(existsSync(wt), "worktree restored after remove failure");
});

test("idea-3232: guardScratchWorktreeRemoval refuses removal while a live lead/agent holds the scratch worktree", (t) => {
  const { root, wt } = fixture(t);
  recordAgent(wt, "idle");
  const warnings = [];
  const kept = guardScratchWorktreeRemoval(wt, { warn: (line) => warnings.push(line) });
  assert.equal(kept.ok, false);
  assert.equal(kept.reason, "live-cwd");
  assert.deepEqual(kept.holdingAgentIds, [agentId]);
  assert.match(warnings[0], new RegExp(agentId));

  // No runner agents dir yet (isolated environment with no runner started): allowed.
  const emptyHome = join(root, "empty-home");
  const open = guardScratchWorktreeRemoval(wt, { env: { ...process.env, VIBESQUAD_HOME: emptyHome } });
  assert.equal(open.ok, true);
  open.release();
});

test("Solid411 L3: skipped busy scratch cleanup is re-queued and completes once the holding agent exits", (t) => {
  const { root, wt } = fixture(t);
  recordAgent(wt, "idle");
  t.after(() => cancelDeferredScratchCleanup(wt));

  let attempts = 0;
  const tryRemove = () => {
    attempts += 1;
    const guard = guardScratchWorktreeRemoval(wt, { warn: () => {} });
    if (!guard.ok) return { removed: false, reason: guard.reason };
    try {
      rmSync(wt, { recursive: true, force: true });
      return { removed: true };
    } finally {
      guard.release();
    }
  };

  assert.equal(tryRemove().removed, false);
  scheduleDeferredScratchCleanup(wt, tryRemove, { delayMs: 60_000 });
  assert.ok(pendingDeferredScratchCleanups().includes(wt));

  // Still held: flush retries once and keeps it queued.
  const r1 = flushDeferredScratchCleanups();
  assert.equal(r1.attempted, 1);
  assert.equal(r1.removed, 0);
  assert.equal(r1.remaining, 1);
  assert.equal(attempts, 2);
  assert.ok(existsSync(wt));

  // Agent exits: next flush removes the scratch worktree and drains the queue.
  recordAgent(wt, "exited");
  const r2 = flushDeferredScratchCleanups();
  assert.equal(r2.attempted, 1);
  assert.equal(r2.removed, 1);
  assert.equal(r2.remaining, 0);
  assert.equal(existsSync(wt), false);
  assert.deepEqual(pendingDeferredScratchCleanups(), []);

  // Re-scheduling and cancelling drops the pending entry cleanly (e.g. when a path is reused).
  const wt2 = join(root, "reused-scratch");
  mkdirSync(wt2, { recursive: true });
  scheduleDeferredScratchCleanup(wt2, () => ({ removed: false }), { delayMs: 60_000 });
  assert.ok(pendingDeferredScratchCleanups().includes(wt2));
  assert.equal(cancelDeferredScratchCleanup(wt2), true);
  assert.equal(pendingDeferredScratchCleanups().includes(wt2), false);
});
