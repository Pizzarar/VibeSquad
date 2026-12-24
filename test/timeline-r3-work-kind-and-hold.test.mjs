// Hub114 items 2 & 3:
// - server/timeline-history.mjs carries labels["vs.work-id"] and labels["vs.work-kind"];
//   vs.work-kind wins when present; labels.kind is fallback only for deliver/explore.
// - holdTargets disabled card hint names the Timeline chart when the final-mock look is on.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resetTimelineHistoryCache, scanTimelineHistory } from "../server/timeline-history.mjs";
import { schedulerStatus } from "../server/studio-scheduler.mjs";
import { holdTargets, parseSchedulerStatus } from "../src/shellV2Logic.ts";
import { SKIN_KEY, SKIN_OFF_VALUE } from "../src/skin.ts";

const TMP_BASE = join(homedir(), ".cache", "vs-test-tmp", "hub114");

function mkSandbox(t, work = {}) {
  mkdirSync(TMP_BASE, { recursive: true });
  const root = mkdtempSync(join(TMP_BASE, "wk-"));
  const agentsDir = join(root, "runner", "agents");
  const repoDir = join(root, "VibeSquad");
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(join(root, "studio-scheduler"), { recursive: true });
  writeFileSync(
    join(root, "studio-scheduler", "state.json"),
    JSON.stringify({ projects: {}, work, events: [], opLog: {}, opOrder: [], pending: {} }),
  );
  const teamsConfig = {
    teams: [{ id: "studio", name: "Studio", paths: [repoDir], lanes: [{ id: "draw" }] }],
  };
  writeFileSync(join(root, "teams.json"), JSON.stringify(teamsConfig));
  t.after(() => {
    resetTimelineHistoryCache();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, agentsDir, repoDir, teamsConfig };
}

function initRepoWithMerge(repoDir, branchName, mergeSubject) {
  const git = (args, extraEnv = {}) => execFileSync("git", args, {
    cwd: repoDir,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      ...extraEnv,
    },
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
  const baseDate = new Date(Date.now() - 180_000).toISOString();
  const tipDate = new Date(Date.now() - 120_000).toISOString();
  const mergeDate = new Date(Date.now() - 60_000).toISOString();
  git(["init", "-b", "master"]);
  writeFileSync(join(repoDir, "file.txt"), "base\n");
  git(["add", "file.txt"]);
  git(["commit", "-m", "base"], { GIT_AUTHOR_DATE: baseDate, GIT_COMMITTER_DATE: baseDate });
  git(["checkout", "-b", branchName]);
  writeFileSync(join(repoDir, "file.txt"), "change\n");
  git(["add", "file.txt"]);
  git(["commit", "-m", "feat"], { GIT_AUTHOR_DATE: tipDate, GIT_COMMITTER_DATE: tipDate });
  const branchTipSha = git(["rev-parse", "HEAD"]);
  git(["checkout", "master"]);
  git(["merge", "--no-ff", branchName, "-m", mergeSubject], { GIT_AUTHOR_DATE: mergeDate, GIT_COMMITTER_DATE: mergeDate });
  const mergeSha = git(["rev-parse", "HEAD"]);
  assert.notEqual(mergeSha, branchTipSha, "test setup requires merge SHA distinct from branch tip SHA");
  return { branchTipSha, mergeSha, mergeTs: Math.floor(Date.parse(mergeDate) / 1000) * 1000 };
}

function writeAgent(agentsDir, id, lines, mtimeMs) {
  const file = join(agentsDir, `${id}.jsonl`);
  writeFileSync(file, lines.map(l => JSON.stringify(l)).join("\n") + "\n");
  if (typeof mtimeMs === "number") utimesSync(file, mtimeMs / 1000, mtimeMs / 1000);
}

test("timeline-history carries vs.work-id and vs.work-kind; vs.work-kind wins; labels.kind fallback only deliver|explore", async t => {
  const { root, agentsDir, teamsConfig } = mkSandbox(t);
  const now = 1_800_000_000_000;
  const wt = unit => `/home/u/.vibesquad/worktrees/VibeSquad/${unit}`;
  const created = (unit, profile, labels, tsOffset = 400_000) => ({
    seq: 0, ts: now - tsOffset, type: "created", cwd: wt(unit),
    meta: { team: "studio", role: "worker", profile, labels },
  });

  // 1) vs.work-kind beats labels.kind (explore beats deliver; deliver beats audit).
  writeAgent(agentsDir, "rn-1", [created("folder-explore", "Implement", { "vs.work-id": "wrk_exp1", "vs.work-kind": "EXPLORE", kind: "deliver" })], now - 10_000);
  writeAgent(agentsDir, "rn-2", [created("folder-deliver", "Implement", { "vs.work-id": "wrk_del1", "vs.work-kind": "deliver", kind: "audit" })], now - 10_000);
  // 2) Invalid vs.work-kind is present -> does NOT fall back to labels.kind="deliver".
  writeAgent(agentsDir, "rn-3", [created("folder-bad-wk", "Implement", { "vs.work-id": "wrk_bad", "vs.work-kind": "normal", kind: "deliver" })], now - 10_000);
  // 3) No vs.work-kind -> labels.kind fallback works ONLY for deliver/explore.
  writeAgent(agentsDir, "rn-4", [created("folder-fb-del", "Implement", { "vs.work-id": "wrk_fb_d", kind: "DELIVER" })], now - 10_000);
  writeAgent(agentsDir, "rn-5", [created("folder-fb-exp", "Implement", { "vs.work-id": "wrk_fb_e", kind: "explore" })], now - 10_000);
  for (const [idx, kind] of ["docs", "audit", "spike", "pre-check", "normal"].entries()) {
    writeAgent(agentsDir, `rn-rej-${idx}`, [created(`folder-rej-${kind}`, "Implement", { kind })], now - 10_000);
  }
  // 4) Reviewer labels never leak onto writerless unit kind/workId.
  writeAgent(agentsDir, "rn-rev-only", [created("folder-rev", "Review", { "vs.work-id": "wrk_rev", "vs.work-kind": "explore" }, 500_000)], now - 10_000);
  writeAgent(agentsDir, "rn-w-bare", [created("folder-rev", "Implement", {})], now - 10_000);
  // 5) Conflicting writer workIds or work kinds stay null/omitted.
  writeAgent(agentsDir, "rn-cf-1", [created("folder-conflict", "Implement", { "vs.work-id": "wrk_a", "vs.work-kind": "deliver" }, 400_000)], now - 10_000);
  writeAgent(agentsDir, "rn-cf-2", [created("folder-conflict", "Implement", { "vs.work-id": "wrk_b", "vs.work-kind": "explore" }, 300_000)], now - 10_000);

  const snap = await scanTimelineHistory({
    homeDir: root, rootDir: root, teamsConfig, project: "studio",
    nowFn: () => now, gitLogFn: async () => "",
  });
  const byUnit = new Map(snap.units.map(u => [u.unit, u]));

  assert.equal(byUnit.get("folder-explore").workId, "wrk_exp1");
  assert.equal(byUnit.get("folder-explore").kind, "explore");
  assert.equal(byUnit.get("folder-deliver").workId, "wrk_del1");
  assert.equal(byUnit.get("folder-deliver").kind, "deliver");
  assert.equal(byUnit.get("folder-bad-wk").workId, "wrk_bad");
  assert.equal(byUnit.get("folder-bad-wk").kind, null);
  assert.equal(byUnit.get("folder-fb-del").workId, "wrk_fb_d");
  assert.equal(byUnit.get("folder-fb-del").kind, "deliver");
  assert.equal(byUnit.get("folder-fb-exp").workId, "wrk_fb_e");
  assert.equal(byUnit.get("folder-fb-exp").kind, "explore");
  for (const kind of ["docs", "audit", "spike", "pre-check", "normal"]) {
    assert.equal(byUnit.get(`folder-rej-${kind}`).kind, null, `labels.kind=${kind} must not be treated as work kind`);
    assert.equal("workId" in byUnit.get(`folder-rej-${kind}`), false, "workId omitted when absent");
  }
  assert.equal(byUnit.get("folder-rev").kind, null);
  assert.equal("workId" in byUnit.get("folder-rev"), false);
  // Distinct writer workIds in the same worktree stay as separate runs (hub122 H4), never collapsed.
  const conflicts = snap.units.filter(u => u.unit === "folder-conflict");
  assert.equal(conflicts.length, 2, "distinct workIds in one worktree must emit separate units");
  const cfA = conflicts.find(u => u.workId === "wrk_a");
  const cfB = conflicts.find(u => u.workId === "wrk_b");
  assert.ok(cfA && cfB);
  assert.equal(cfA.kind, "deliver");
  assert.equal(cfA.agentId, "rn-cf-1");
  assert.equal(cfB.kind, "explore");
  assert.equal(cfB.agentId, "rn-cf-2");
});

test("timeline-history emits runId, attemptId, agentId, promiseId and revision only when recorded and unambiguous", async t => {
  const { root, agentsDir, teamsConfig } = mkSandbox(t);
  const now = 1_800_000_000_000;
  const wt = unit => `/home/u/.vibesquad/worktrees/VibeSquad/${unit}`;
  const created = (unit, profile, labels, tsOffset = 400_000, extra = {}) => ({
    seq: 0, ts: now - tsOffset, type: "created", cwd: wt(unit), ...extra,
    meta: { team: "studio", role: "worker", profile, labels },
  });

  // Full recorded link set on a single writer.
  writeAgent(agentsDir, "rn-full-agent", [
    created("u-full", "Implement", {
      "vs.work-id": "wrk_full",
      "vs.work-kind": "deliver",
      "vs.controller-run": "run-42",
      "vs.scheduler-attempt": "att-7",
      "vs.promise-ref": "proposal:prop-99",
      "vs.promise-revision": "3",
    }),
  ], now - 10_000);

  // Bare writer with reviewer carrying link labels: reviewer labels must not leak; only writer agentId from filename is recorded.
  writeAgent(agentsDir, "rn-rev-links", [
    created("u-bare", "Review", {
      "vs.work-id": "wrk_rev",
      "vs.controller-run": "run-rev",
      "vs.scheduler-attempt": "att-rev",
      "vs.promise-ref": "proposal:prop-rev",
      "vs.promise-revision": "9",
    }, 500_000),
  ], now - 10_000);
  writeAgent(agentsDir, "rn-bare-writer", [
    created("u-bare", "Implement", {}),
  ], now - 10_000);

  // Conflicting promiseIds across two writers must omit both promiseId and revision.
  writeAgent(agentsDir, "rn-p1", [
    created("u-pconflict", "Implement", { "vs.promise-ref": "proposal:p-a", "vs.promise-revision": 2 }, 400_000),
  ], now - 10_000);
  writeAgent(agentsDir, "rn-p2", [
    created("u-pconflict", "Implement", { "vs.promise-ref": "proposal:p-b" }, 300_000),
  ], now - 10_000);

  // Explicit auth-revision numeric string + bare promise id (no prefix) + explicit obj.agentId.
  writeAgent(agentsDir, "rn-alt-file", [
    created("u-alt", "Implement", {
      "vs.promise-ref": "prop-alt",
      "vs.auth-revision": "5",
    }, 350_000, { agentId: "rn-explicit-id" }),
  ], now - 10_000);

  // Non-numeric revision label must be ignored.
  writeAgent(agentsDir, "rn-badrev", [
    created("u-badrev", "Implement", { "vs.promise-revision": "not-a-rev" }),
  ], now - 10_000);

  const snap = await scanTimelineHistory({
    homeDir: root, rootDir: root, teamsConfig, project: "studio",
    nowFn: () => now, gitLogFn: async () => "",
  });
  const byUnit = new Map(snap.units.map(u => [u.unit, u]));

  const full = byUnit.get("u-full");
  assert.equal(full.workId, "wrk_full");
  assert.equal(full.runId, "run-42");
  assert.equal(full.attemptId, "att-7");
  assert.equal(full.agentId, "rn-full-agent");
  assert.equal(full.promiseId, "prop-99");
  assert.equal(full.revision, 3);

  const bare = byUnit.get("u-bare");
  assert.equal(bare.agentId, "rn-bare-writer");
  for (const k of ["workId", "runId", "attemptId", "promiseId", "revision"]) {
    assert.equal(k in bare, false, `missing/reviewer ${k} must be omitted`);
  }

  // Distinct promiseIds in the same worktree stay as separate runs (hub122 H4), never collapsed.
  const pconfs = snap.units.filter(u => u.unit === "u-pconflict");
  assert.equal(pconfs.length, 2, "distinct promiseIds in one worktree must emit separate units");
  const pA = pconfs.find(u => u.promiseId === "p-a");
  const pB = pconfs.find(u => u.promiseId === "p-b");
  assert.ok(pA && pB);
  assert.equal(pA.revision, 2);
  assert.equal("revision" in pB, false);

  const alt = byUnit.get("u-alt");
  assert.equal(alt.agentId, "rn-explicit-id");
  assert.equal(alt.promiseId, "prop-alt");
  assert.equal(alt.revision, 5);

  assert.equal("revision" in byUnit.get("u-badrev"), false);

  // Verify parseSchedulerStatus preserves the exact optional fields and omits absent ones.
  const parsed = parseSchedulerStatus({ projects: {}, work: [], history: snap });
  const pFull = parsed?.history?.units.find(u => u.unit === "u-full");
  const pBare = parsed?.history?.units.find(u => u.unit === "u-bare");
  assert.deepEqual(
    { workId: pFull?.workId, runId: pFull?.runId, attemptId: pFull?.attemptId, agentId: pFull?.agentId, promiseId: pFull?.promiseId, revision: pFull?.revision },
    { workId: "wrk_full", runId: "run-42", attemptId: "att-7", agentId: "rn-full-agent", promiseId: "prop-99", revision: 3 },
  );
  for (const k of ["workId", "runId", "attemptId", "promiseId", "revision"]) {
    assert.equal(k in (pBare ?? {}), false, `parseSchedulerStatus must omit absent ${k}`);
  }
});

test("end-to-end schedulerStatus resolves work kind with distinct worktree folder and merge SHA != branch tip", async t => {
  const workId = "wrk_e2e_99";
  const folderUnit = "custom-wt-folder";
  const work = {
    [workId]: {
      workId,
      project: "studio",
      lane: "draw",
      kind: "explore",
      state: "done",
      dispatch: { attempts: [{ outcome: "passed", tip: "deadbeef1234" }] },
    },
  };
  const { root, agentsDir, repoDir } = mkSandbox(t, work);
  const { branchTipSha, mergeSha, mergeTs } = initRepoWithMerge(
    repoDir,
    folderUnit,
    `Merge ${folderUnit}: landed (@draw)`,
  );
  // Record the branch tip SHA on the work item (NOT the merge SHA).
  work[workId].dispatch.attempts[0].tip = branchTipSha;
  writeFileSync(
    join(root, "studio-scheduler", "state.json"),
    JSON.stringify({ projects: {}, work, events: [], opLog: {}, opOrder: [], pending: {} }),
  );

  const now = Date.now();
  // Real-shaped created line WITHOUT vs.work-kind or labels.kind: only vs.work-id joins it to scheduler work.
  writeAgent(agentsDir, "rn-e2e-idonly", [
    {
      seq: 0, ts: now - 300_000, type: "created",
      cwd: `/home/u/.vibesquad/worktrees/VibeSquad/${folderUnit}`,
      meta: {
        team: "studio", role: "worker", profile: "Implement",
        labels: { team: "studio", lane: "draw", branch: folderUnit, "vs.work-id": workId },
      },
    },
    { seq: 1, ts: now - 10_000, type: "exit" },
  ]);

  // Also a second unit with BOTH vs.work-id and vs.work-kind (and interruptible labels.kind="docs").
  const folderUnit2 = "second-wt-folder";
  writeAgent(agentsDir, "rn-e2e-both", [
    {
      seq: 0, ts: now - 300_000, type: "created",
      cwd: `/home/u/.vibesquad/worktrees/VibeSquad/${folderUnit2}`,
      meta: {
        team: "studio", role: "worker", profile: "Implement",
        labels: { team: "studio", lane: "draw", branch: folderUnit2, "vs.work-id": "wrk_other_kind", "vs.work-kind": "deliver", kind: "docs" },
      },
    },
    { seq: 1, ts: now - 10_000, type: "exit" },
  ]);

  const opts = { homeDir: root, rootDir: root, project: "studio" };
  const deadline = Date.now() + 5000;
  let status = null;
  while (Date.now() < deadline) {
    status = schedulerStatus(opts);
    if (status.history?.units?.some(u => u.unit === folderUnit)) break;
    await new Promise(r => setTimeout(r, 25));
  }
  const u1 = status.history?.units?.find(u => u.unit === folderUnit);
  const u2 = status.history?.units?.find(u => u.unit === folderUnit2);
  assert.ok(u1, "expected history unit for custom worktree folder");
  assert.equal(u1.workId, workId, "history unit must carry recorded vs.work-id");
  assert.equal(u1.landedSha, mergeSha, "history unit must record git merge SHA");
  assert.notEqual(u1.landedSha, branchTipSha, "merge SHA must differ from branch tip");
  assert.equal(u1.landedAt, mergeTs);
  assert.equal(u1.kind, "explore", "schedulerStatus must resolve kind via carried workId even when folder != workId and merge SHA != tip");

  assert.ok(u2, "expected second history unit");
  assert.equal(u2.workId, "wrk_other_kind");
  assert.equal(u2.kind, "deliver", "vs.work-kind must win over labels.kind=docs");
});

test("holdTargets disabled card hint names Timeline chart when final-mock skin is on", () => {
  const status = { projects: { studio: { waveNumber: 1 } }, work: [], promises: [] };
  const off = holdTargets(status, { projectId: "studio", laneId: "draw", workId: null, finalMock: false });
  assert.equal(off.card.disabled, "Pick a card first: open the project's Timeline and pick a Features row or a card in the Board view");

  const on = holdTargets(status, { projectId: "studio", laneId: "draw", workId: null, finalMock: true });
  assert.match(on.card.disabled ?? "", /Timeline chart/);
  assert.doesNotMatch(on.card.disabled ?? "", /Features row|Board view/);

  // When finalMock is omitted, the saved look decides (skin.ts): on unless vs.skin is "off".
  const prev = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  let saved = null;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k) => (k === SKIN_KEY ? saved : null) } });
  try {
    const byDefault = holdTargets(status, { projectId: "studio", laneId: "draw", workId: null });
    assert.match(byDefault.card.disabled ?? "", /Timeline chart/);
    assert.doesNotMatch(byDefault.card.disabled ?? "", /Features row|Board view/);
    saved = SKIN_OFF_VALUE;
    const turnedOff = holdTargets(status, { projectId: "studio", laneId: "draw", workId: null });
    assert.equal(turnedOff.card.disabled, off.card.disabled);
  } finally {
    if (prev) Object.defineProperty(globalThis, "localStorage", prev);
    else delete globalThis.localStorage;
  }
});
