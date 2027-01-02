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
    // idea-2840: the worktrees live in the managed sanctuary namespace, so a gone writer worktree fails closed.
    const prevRoot = process.env.VIBESQUAD_WORKTREES_DIR;
    process.env.VIBESQUAD_WORKTREES_DIR = join(dir, "worktrees");
    const writerWt = join(dir, "worktrees", "VibeSquad", "unit-lost-verdict");
    const mergeWt = join(dir, "worktrees", "VibeSquad", "unit-merge");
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
        chainProvenance: {
          createdRespawnOf: null,
          respawnOfMalformed: false,
          respawnOfMutated: false,
          createdRespawnedAs: false,
          respawnedAsMutated: false,
          targetStampSeen: false,
        },
      };
      const message = `PASS 0/0/0 ${tip}`;

      for (const cwd of [writerWt, mergeWt, main]) {
        const res = await verdict(cwd, reviewer, [writer], message);
        assert.equal(res.code, GATE_EXIT.pass, `${cwd}\n${res.err}`);
        assert.ok(res.out.includes(`vs verdict: PASS on unit-r2 tip ${tip.slice(0, 12)}`), res.out);
      }

      // Negative control (Hub1395 M1): missing chainProvenance fails closed even when writer history is complete.
      const { chainProvenance: _omitProv, ...unverifiedReviewer } = reviewer;
      const unvRes = await verdict(writerWt, unverifiedReviewer, [writer], message);
      assert.equal(unvRes.code, GATE_EXIT.staleHash, unvRes.err);
      assert.match(unvRes.err, /REFUSED: unverified reviewer chain \(incomplete\): missing chainProvenance on rn-review1/);

      // Missing writer history still refuses from every checkout.
      for (const cwd of [writerWt, mergeWt, main]) {
        const res = await verdict(cwd, reviewer, [], message);
        assert.equal(res.code, GATE_EXIT.notReviewer, res.err);
        assert.match(res.err, /REFUSED: Unexplained Tier A commit or missing writer history[\s\S]*no writer history at all/);
      }
      // idea-2840: a review run whose own cwd is the merge worktree still finds the writer, by the writer worktree's git
      // branch (unit-r2), from every caller checkout.
      for (const cwd of [writerWt, mergeWt, main]) {
        const res = await verdict(cwd, { ...reviewer, cwd: mergeWt }, [writer], message);
        assert.equal(res.code, GATE_EXIT.pass, `${cwd}\n${res.err}`);
      }
      // C1: the caller's cwd never steers the lookup. Once the writer worktree is gone (swept) and its run left no runner
      // log, only the review run's own recorded cwd decides: the writer's former worktree still names the unit (a swept run
      // explains its commits by its record), while the merge worktree names nothing and the commits stay unexplained (the
      // gone run is an extra writer that never explains a commit), whichever checkout the caller runs from.
      git(main, ["worktree", "remove", "--force", writerWt]);
      for (const cwd of [mergeWt, main]) {
        const named = await verdict(cwd, reviewer, [writer], message);
        assert.equal(named.code, GATE_EXIT.pass, `${cwd}\n${named.err}`);
        const res = await verdict(cwd, { ...reviewer, cwd: mergeWt }, [writer], message);
        assert.equal(res.code, GATE_EXIT.notReviewer, `${cwd}\n${res.err}`);
        assert.match(res.err, /REFUSED: Unexplained Tier A commit or missing writer history/);
        assert.ok(res.err.includes(tip.slice(0, 8)), res.err);
      }
    } finally {
      if (prevRoot === undefined) delete process.env.VIBESQUAD_WORKTREES_DIR;
      else process.env.VIBESQUAD_WORKTREES_DIR = prevRoot;
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
