import "./setup/hermetic.mjs";
import "./setup/worktree-runner.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listRunnerAgentsSync } from "../server/backend/runner-backend.mjs";
import { sweepLiveAgentCwds, sweepMergedWorktrees } from "../server/team-worktrees.mjs";

const git = (cwd, ...args) => execFileSync("git", [
  "-c", "user.name=Test", "-c", "user.email=t@example.invalid", ...args,
], { cwd, stdio: "pipe" });

for (const [i, { status, archived, expected }] of [
  { status: "parked", expected: "idle" },
  { status: "queued", expected: "initializing" },
  { status: "running", expected: "running" },
  { status: "parked", archived: true, expected: "idle" },
].entries()) {
  test(`idea-4137 sweep with a ${archived ? "manually archived" : status} Review`, (t) => {
    const repo = mkdtempSync(join(tmpdir(), "vs-4137-"));
    git(repo, "init", "-q", "-b", "main");
    git(repo, "commit", "-qm", "base", "--allow-empty");
    const wt = join(repo, "review-worktree");
    git(repo, "worktree", "add", "-q", "-b", "review-unit", wt);
    const cwd = join(wt, "src");
    mkdirSync(cwd);
    writeFileSync(join(cwd, "reviewed.txt"), "reviewed change\n");
    git(wt, "add", "src/reviewed.txt");
    git(wt, "commit", "-qm", "reviewed change");
    git(repo, "merge", "--ff-only", "review-unit");

    const ts = Date.now() - 10 * 60 * 60_000;
    const file = join(process.env.VIBESQUAD_HOME, "runner", "agents", `rn-41370000000${i}.jsonl`);
    const events = [
      { type: "created", provider: "claude", cwd, meta: { labels: { role: "worker", profile: "Review" } } },
      { type: "status", status, ...(status === "queued" ? { ahead: 1 } : {}) },
      ...(archived ? [{ type: "archive" }] : []),
    ];
    writeFileSync(file, events.map((event, seq) => JSON.stringify({ seq, ts, ...event })).join("\n") + "\n");
    t.after(() => unlinkSync(file));

    const agents = listRunnerAgentsSync({ requireComplete: true });
    assert.equal(agents.length, 1);
    assert.equal(agents[0].status, expected);
    const options = { targetRefs: ["refs/heads/main"], freshGraceMs: 0 };
    const [preview] = sweepMergedWorktrees(repo, { ...options, liveCwds: sweepLiveAgentCwds(agents) }).results;
    // Use a stale snapshot so apply must independently detect the Review under the runner lock.
    const [apply] = sweepMergedWorktrees(repo, { ...options, liveCwds: [], apply: true }).results;
    assert.equal(apply.action, archived ? "removed" : "kept", JSON.stringify(apply));
    assert.equal(preview.action, archived ? "would-remove" : "kept", JSON.stringify(preview));
    if (!archived) {
      assert.equal(apply.reason, "live-cwd");
      assert.equal(preview.reason, "live-cwd");
    }
    assert.equal(existsSync(wt), !archived);
  });
}
