// idea-2834 / idea-2817 (@bug): `vs verdict <reviewer> --branch <b>` resolves Tier A writer evidence from the reviewed unit
// (the review run's recorded cwd and stamps), never from the caller's --cwd. Replay of Hub34 12-18: a merge worktree refused
// a valid verdict ("no writer history") that passed from the writer worktree.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { inspectReview, promiseWriters, reviewStamp } from "../server/review-risk.mjs";
import { GATE_EXIT } from "../server/verdict.mjs";

const { commandVerdict } = await import("../cli/vs.mjs");

const T0 = Date.parse("2026-12-18T21:00:00Z");
const MIN = 60 * 1000;
const GIT_ENV = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" };

function git(cwd, args, ms) {
  const env = { ...process.env, ...GIT_ENV };
  if (ms !== undefined) env.GIT_AUTHOR_DATE = env.GIT_COMMITTER_DATE = `@${Math.floor(ms / 1000)} +0000`;
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false",
    "-c", "init.defaultBranch=master", ...args], { cwd, env, encoding: "utf8" }).trim();
}
function commitFile(cwd, name, ms) {
  writeFileSync(join(cwd, name), `${name} ${ms}\n`);
  git(cwd, ["add", name]);
  git(cwd, ["commit", "-q", "-m", name], ms);
  return git(cwd, ["rev-parse", "HEAD"]);
}

async function verdict(cwd, reviewer, agents, message) {
  const backend = {
    fetchAgent: async () => ({ agent: reviewer }),
    fetchAgentTimeline: async () => ({ entries: [{ item: { type: "assistant_message", text: message }, turnEnd: true }] }),
    listAgents: async () => ({ entries: agents.map(agent => ({ agent })) }),
  };
  let out = "";
  let err = "";
  const code = await commandVerdict({ _: [reviewer.id], branch: "unit-r2", cwd }, () => ({ withBackend: (_o, fn) => fn(backend) }),
    { out: s => { out += s; }, err: s => { err += s; } });
  return { code, out, err };
}

test("idea-2834/2817: vs verdict gives the same Tier A verdict from the writer worktree, a merge worktree and the primary checkout",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "vs-verdict-lookup-"));
    const main = join(dir, "VibeSquad");
    const writerWt = join(dir, "worktrees", "unit-lost-verdict");
    const mergeWt = join(dir, "worktrees", "unit-merge");
    mkdirSync(main, { recursive: true });
    try {
      git(main, ["init", "-q"]);
      commitFile(main, "root.txt", T0 - 60 * MIN);
      git(main, ["update-ref", "refs/remotes/origin/master", "HEAD"]);
      // The unit's branch name differs from its worktree name (bug-2812-r2 in bug-2812-lost-verdict).
      git(main, ["worktree", "add", "-q", "-b", "unit-r2", writerWt, "origin/master"]);
      commitFile(writerWt, "storage.ts", T0 + 5 * MIN);
      const tip = commitFile(writerWt, "storage.test.mjs", T0 + 6 * MIN);
      git(main, ["worktree", "add", "-q", "-b", "unit-merge", mergeWt, "origin/master"]);
      git(mergeWt, ["merge", "-q", "--no-ff", "--no-edit", "unit-r2"], T0 + 20 * MIN);

      const writer = {
        id: "rn-writer1", provider: "claude", model: "claude-opus-5-5", cwd: writerWt, status: "idle", title: "Bug · unit",
        labels: { role: "worker", profile: "Implement", team: "vibesquad", lane: "bug-chaser", stakes: "tierA-security" },
        createdAt: new Date(T0).toISOString(), updatedAt: new Date(T0 + 10 * MIN).toISOString(),
      };
      const review = await inspectReview(writerWt, { branch: "unit-r2" }); // admission ran in the writer worktree
      assert.equal(review.elevated, true);
      const writers = await promiseWriters(writerWt, { branch: "unit-r2" }, review, [writer]);
      const reviewer = {
        id: "rn-review1", provider: "antigravity-cli", model: "gemini-4-neon", cwd: writerWt, status: "idle", title: "Review unit",
        labels: { role: "worker", profile: "Review", team: "vibesquad", lane: "bug-chaser", ...reviewStamp(review, writers) },
      };
      const message = `PASS 0/0/0 ${tip}`;

      for (const cwd of [writerWt, mergeWt, main]) {
        const res = await verdict(cwd, reviewer, [writer], message);
        assert.equal(res.code, GATE_EXIT.pass, `${cwd}\n${res.err}`);
        assert.ok(res.out.includes(`vs verdict: PASS on unit-r2 tip ${tip.slice(0, 12)}`), res.out);
      }

      // Missing writer history still refuses from every checkout.
      for (const cwd of [writerWt, mergeWt, main]) {
        const res = await verdict(cwd, reviewer, [], message);
        assert.equal(res.code, GATE_EXIT.notReviewer, res.err);
        assert.match(res.err, /REFUSED: Unexplained Tier A commit or missing writer history[\s\S]*no writer history at all/);
      }
      // A review run whose own cwd does not name the unit gets no writer from the caller's worktree either.
      const res = await verdict(writerWt, { ...reviewer, cwd: mergeWt }, [writer], message);
      assert.equal(res.code, GATE_EXIT.notReviewer, res.err);
      assert.match(res.err, /no writer history at all/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
