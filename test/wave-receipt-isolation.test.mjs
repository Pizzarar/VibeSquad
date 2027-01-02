// W1: Fail-closed isolation of target-scoped review stamps and verdict records.
// Verifies that full and partial target-only evidence is reserved as hook-only/protected
// and rejected across mainline, pair, direct, alias, recorded, and runner-fallback code
// approval paths at all stakes, while ordinary mainline and plan reviews remain intact.
import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  HOOK_ONLY_SPAWN_LABELS,
  PROTECTED_LABEL_KEYS,
  REVIEW_STAMPS,
  protectedMetaIn,
} from "../runner/runner.mjs";
import { finishFold, feedFoldLine, newFoldState, toAgent } from "../server/backend/runner-backend.mjs";
import {
  attestedVerdict,
  entryVerdict,
  evaluateMergeVerdicts,
  evaluateVerdictGate,
  GATE_EXIT,
  incompletePairCoverage,
  isTargetStamp,
  isTargetVerdictRecord,
  latestRecordedVerdict,
  recordedVerdictsForTip,
  resolveTipVerdict,
  runnerRecordVerdict,
  verifyReviewerChainScope,
} from "../server/verdict.mjs";
import { readRecordedVerdicts, readRunnerVerdicts } from "../server/push-guard.mjs";
import { verifyPairReview, verifyReview } from "../server/review-risk.mjs";
import { CLAUDE_CROSS_LABEL, claudeCrossLabelText } from "../server/review-writer.mjs";

const dirs = [];
after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});
const tmp = (prefix) => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(d);
  return d;
};

const git = (cwd, args, ts) => {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
    ...(ts
      ? {
          GIT_AUTHOR_DATE: new Date(ts).toISOString(),
          GIT_COMMITTER_DATE: new Date(ts).toISOString(),
        }
      : {}),
  };
  return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
};

const TIP = "a".repeat(40);
const ALIAS_TIP = "b".repeat(40);
const BASE = "1".repeat(40);
const PLAN_SHA = createHash("sha256").update("# Ordinary Plan\n").digest("hex");

const TARGET_LABEL_VARIANTS = [
  { name: "full target stamps", labels: { "vs.review-evidence": "target", "vs.review-target": "refs/heads/integration/w1", "vs.review-git-common-dir": "/repo/.git" } },
  { name: "partial: vs.review-evidence=target only", labels: { "vs.review-evidence": "target" } },
  { name: "partial: vs.review-target only", labels: { "vs.review-target": "refs/heads/integration/w1" } },
  { name: "partial: vs.review-git-common-dir only", labels: { "vs.review-git-common-dir": "/repo/.git" } },
  { name: "partial: usage evidence + vs.review-target", labels: { "vs.review-evidence": "usage", "vs.review-target": "refs/heads/integration/w1" } },
  { name: "partial: usage evidence + vs.review-git-common-dir", labels: { "vs.review-evidence": "usage", "vs.review-git-common-dir": "/repo/.git" } },
];

const TARGET_RECORD_VARIANTS = [
  { name: "target_only=true", extra: { target_only: true } },
  { name: "targetOnly=true", extra: { targetOnly: true } },
  { name: "review_target", extra: { review_target: "refs/heads/integration/w1" } },
  { name: "reviewTarget", extra: { reviewTarget: "refs/heads/integration/w1" } },
  { name: "review_evidence=target", extra: { review_evidence: "target" } },
  { name: "reviewEvidence=target", extra: { reviewEvidence: "target" } },
  { name: "review_git_common_dir", extra: { review_git_common_dir: "/repo/.git" } },
  { name: "reviewGitCommonDir", extra: { reviewGitCommonDir: "/repo/.git" } },
];

function cleanChainProvenance(labels = {}) {
  const respawnOf = typeof labels?.respawnOf === "string" && labels.respawnOf.trim() ? labels.respawnOf.trim() : null;
  const targetStampSeen = Boolean(
    String(labels?.["vs.review-evidence"] ?? "").trim().toLowerCase() === "target" ||
    String(labels?.["vs.review-target"] ?? "").trim() !== "" ||
    String(labels?.["vs.review-git-common-dir"] ?? "").trim() !== "",
  );
  return {
    createdRespawnOf: respawnOf,
    respawnOfMalformed: false,
    respawnOfMutated: false,
    createdRespawnedAs: false,
    respawnedAsMutated: false,
    targetStampSeen,
  };
}

function makeReviewer(extraLabels = {}, overrides = {}) {
  const labels = {
    role: "worker",
    profile: "Review - Gemini",
    team: "sq",
    lane: "vibesquad",
    "vs.review-branch": "unit-w1",
    "vs.review-base": BASE,
    "vs.review-tip": TIP,
    ...extraLabels,
  };
  return {
    id: "rn-rev1",
    provider: "gemini",
    model: "gemini-2.5-pro",
    title: "Review - Gemini",
    profile: "Review - Gemini",
    role: "worker",
    labels,
    chainProvenance: cleanChainProvenance(labels),
    ...overrides,
  };
}

test("W1 runner key reservation: target stamps are in REVIEW_STAMPS, PROTECTED_LABEL_KEYS, HOOK_ONLY_SPAWN_LABELS and blocked from meta patch", () => {
  for (const key of ["vs.review-target", "vs.review-git-common-dir"]) {
    assert.ok(REVIEW_STAMPS.includes(key), `${key} must be in REVIEW_STAMPS`);
    assert.ok(PROTECTED_LABEL_KEYS.includes(key), `${key} must be in PROTECTED_LABEL_KEYS`);
    assert.ok(HOOK_ONLY_SPAWN_LABELS.includes(key), `${key} must be in HOOK_ONLY_SPAWN_LABELS`);
    assert.deepEqual(protectedMetaIn({ labels: { [key]: "forged" } }), [`labels.${key}`]);
  }
});

test("W1 toAgent preserves partial target stamps even on normal usage records, while stripping ordinary normal usage stamps", () => {
  const ordinary = toAgent({
    id: "rn-ord",
    provider: "gemini",
    cwd: "/tmp/work",
    status: "idle",
    meta: {
      labels: {
        stakes: "normal",
        "vs.review-evidence": "usage",
        "vs.review-base": BASE,
        "vs.review-tip": TIP,
      },
    },
  });
  assert.equal(ordinary.labels["vs.review-base"], undefined);
  assert.equal(ordinary.labels["vs.review-tip"], undefined);
  assert.equal(isTargetStamp(ordinary), false);

  for (const partial of [
    { "vs.review-target": "refs/heads/integration/w1" },
    { "vs.review-git-common-dir": "/repo/.git" },
  ]) {
    const folded = toAgent({
      id: "rn-partial",
      provider: "gemini",
      cwd: "/tmp/work",
      status: "idle",
      meta: {
        labels: {
          stakes: "normal",
          "vs.review-evidence": "usage",
          "vs.review-base": BASE,
          "vs.review-tip": TIP,
          ...partial,
        },
      },
    });
    assert.equal(isTargetStamp(folded), true, `toAgent must preserve partial target evidence ${JSON.stringify(partial)}`);
  }
});

test("W1 evaluateVerdictGate: rejects full and partial target stamps (direct and covers) at all stakes, while ordinary mainline and plan pass", () => {
  const codeMsg = `PASS 0/0/0 ${BASE}..${TIP}`;
  const planMsg = `PASS 0/0/0 plan:${PLAN_SHA}`;

  for (const stakes of ["mechanical", "normal", "tierA-invariant", "tierA-security"]) {
    for (const variant of TARGET_LABEL_VARIANTS) {
      const agent = makeReviewer({ stakes, ...variant.labels });
      const direct = evaluateVerdictGate({ agent, lastMessage: codeMsg, tip: TIP, branch: "unit-w1" });
      assert.equal(direct.ok, false, `direct must reject ${variant.name} at ${stakes}`);
      assert.equal(direct.code, GATE_EXIT.staleHash);

      const viaCovers = evaluateVerdictGate({
        agent,
        lastMessage: `PASS 0/0/0 ${BASE}..${ALIAS_TIP}`,
        tip: TIP,
        branch: "unit-w1",
        covers: () => ({ ok: true, path: "fast-forward" }),
      });
      assert.equal(viaCovers.ok, false, `covers must reject ${variant.name} at ${stakes}`);
      assert.equal(viaCovers.code, GATE_EXIT.staleHash);
    }

    // Positive control: ordinary mainline review passes.
    const ordinary = makeReviewer({ stakes, "vs.review-evidence": "usage" });
    const okCode = evaluateVerdictGate({ agent: ordinary, lastMessage: codeMsg, tip: TIP, branch: "unit-w1" });
    assert.equal(okCode.ok, true, `ordinary mainline must pass at ${stakes}: ${okCode.reason}`);
    assert.equal(okCode.code, GATE_EXIT.pass);
  }

  // Positive control: ordinary plan review passes (including non-code stamp).
  for (const extraLabels of [{}, { "vs.review-evidence": "non-code" }]) {
    const planReviewer = makeReviewer({}, { labels: { role: "worker", profile: "Review - Gemini", ...extraLabels } });
    const okPlan = evaluateVerdictGate({ agent: planReviewer, lastMessage: planMsg, planSha: PLAN_SHA });
    assert.equal(okPlan.ok, true, `ordinary plan must pass: ${okPlan.reason}`);
    assert.equal(okPlan.code, GATE_EXIT.pass);
  }

  // M2: target-stamped reviewers (full or partial) cannot pass or attest typed plan-hash verdicts either.
  for (const variant of TARGET_LABEL_VARIANTS) {
    const targetPlanReviewer = makeReviewer({}, { labels: { role: "worker", profile: "Review - Gemini", ...variant.labels } });
    const badPlanPass = evaluateVerdictGate({ agent: targetPlanReviewer, lastMessage: planMsg, planSha: PLAN_SHA });
    assert.equal(badPlanPass.ok, false, `evaluateVerdictGate must reject plan PASS for ${variant.name}`);
    assert.equal(badPlanPass.code, GATE_EXIT.staleHash);
    const badPlanFail = evaluateVerdictGate({ agent: targetPlanReviewer, lastMessage: `FAIL 1/0/0 plan:${PLAN_SHA}`, planSha: PLAN_SHA });
    assert.equal(badPlanFail.ok, false, `evaluateVerdictGate must reject plan FAIL for ${variant.name}`);
    assert.equal(badPlanFail.code, GATE_EXIT.staleHash);
    assert.equal(attestedVerdict({ worker: targetPlanReviewer, workerText: planMsg }), null, `attestedVerdict must reject plan PASS for ${variant.name}`);
  }
});

test("W1 attestedVerdict, entryVerdict, recordedVerdictsForTip, resolveTipVerdict & incompletePairCoverage isolate target-only records", () => {
  const codeMsg = `PASS 0/0/0 ${BASE}..${TIP}`;
  const failMsg = `FAIL 1/0/0 ${BASE}..${TIP}`;

  // attestedVerdict returns null for all target-stamped workers (PASS or FAIL).
  for (const variant of TARGET_LABEL_VARIANTS) {
    const worker = makeReviewer(variant.labels);
    assert.equal(attestedVerdict({ worker, workerText: codeMsg }), null, `attestedVerdict PASS must be null for ${variant.name}`);
    assert.equal(attestedVerdict({ worker, workerText: failMsg }), null, `attestedVerdict FAIL must be null for ${variant.name}`);
  }

  // Positive control: ordinary mainline and plan attestations still work.
  const ordAtt = attestedVerdict({ worker: makeReviewer(), workerText: codeMsg });
  assert.ok(ordAtt && ordAtt.reviewer === "rn-rev1");
  const planAtt = attestedVerdict({
    worker: makeReviewer({}, { labels: { role: "worker", profile: "Review - Gemini" } }),
    workerText: `PASS 0/0/0 plan:${PLAN_SHA}`,
  });
  assert.ok(planAtt && planAtt.line.includes(`plan:${PLAN_SHA}`));

  // Synthetic recorded entries: entryVerdict tags targetOnly, recordedVerdictsForTip & latestRecordedVerdict drop them.
  for (const variant of TARGET_RECORD_VARIANTS) {
    const entry = {
      type: "done",
      ts: "2026-12-28T12:00:00Z",
      agent: "rn-dig1",
      verdict: {
        reviewer: "rn-rev1",
        line: codeMsg,
        branch: "unit-w1",
        review_base: BASE,
        ...variant.extra,
      },
    };
    const parsed = entryVerdict(entry);
    assert.ok(parsed, `entryVerdict should parse ${variant.name}`);
    assert.equal(parsed.targetOnly, true, `entryVerdict must mark targetOnly for ${variant.name}`);
    assert.equal(isTargetVerdictRecord(parsed), true);
    assert.deepEqual(recordedVerdictsForTip([entry], TIP), [], `recordedVerdictsForTip must drop ${variant.name}`);
    assert.equal(latestRecordedVerdict([entry], TIP), null, `latestRecordedVerdict must drop ${variant.name}`);
  }

  // resolveTipVerdict drops direct target records and prevents them from clearing an older ordinary FAIL.
  const olderFail = { verdict: "FAIL", line: failMsg, ts: "2026-12-28T12:00:00Z", reviewer: "rn-rev0" };
  const newerTargetPass = { verdict: "PASS", line: codeMsg, ts: "2026-12-28T12:05:00Z", reviewer: "rn-rev1", targetOnly: true, reviewTarget: "refs/heads/integration/w1" };
  assert.equal(resolveTipVerdict([newerTargetPass], TIP), null);
  assert.equal(resolveTipVerdict([olderFail, newerTargetPass], TIP)?.verdict, "FAIL");

  // Pair resolution: a target-scoped member cannot complete a pair group.
  const pairOrd = {
    verdict: "PASS",
    line: codeMsg,
    ts: "2026-12-28T12:01:00Z",
    reviewer: "rn-revA",
    mode: "pair",
    reviewerFamily: "gemini",
    writers: ["claude", "gemini"],
    reviewBase: BASE,
    reviewTip: TIP,
  };
  const pairTarget = {
    verdict: "PASS",
    line: codeMsg,
    ts: "2026-12-28T12:02:00Z",
    reviewer: "rn-revB",
    mode: "pair",
    reviewerFamily: "claude",
    writers: ["claude", "gemini"],
    reviewBase: BASE,
    reviewTip: TIP,
    reviewTarget: "refs/heads/integration/w1",
  };
  assert.equal(resolveTipVerdict([pairOrd, pairTarget], TIP), null);
  const inc = incompletePairCoverage([pairOrd, pairTarget], TIP);
  assert.deepEqual(inc?.covered, ["gemini"]);
  assert.deepEqual(inc?.missing, ["claude"]);

  // Positive control: two ordinary pair members complete the pair.
  const pairOrd2 = { ...pairTarget };
  delete pairOrd2.reviewTarget;
  const resolvedPair = resolveTipVerdict([pairOrd, pairOrd2], TIP);
  assert.equal(resolvedPair?.verdict, "PASS");
  assert.equal(resolvedPair?.mode, "pair");
});

test("W1 runner-fallback & push-guard: runnerRecordVerdict, readRunnerVerdicts, readRecordedVerdicts & evaluateMergeVerdicts reject target evidence on direct and alias tips", async () => {
  const codeMsg = `PASS 0/0/0 ${BASE}..${TIP}`;
  const aliasMsg = `PASS 0/0/0 ${BASE}..${ALIAS_TIP}`;

  // Direct runnerRecordVerdict rejects all target variants.
  for (const variant of TARGET_LABEL_VARIANTS) {
    const agent = makeReviewer(variant.labels);
    assert.equal(
      runnerRecordVerdict({ agent, lastMessage: codeMsg, tip: TIP, ts: "2026-12-28T12:00:00Z" }),
      null,
      `runnerRecordVerdict must reject ${variant.name}`,
    );
  }
  // Positive control: ordinary runnerRecordVerdict succeeds.
  const ordRunner = runnerRecordVerdict({ agent: makeReviewer(), lastMessage: codeMsg, tip: TIP, ts: "2026-12-28T12:00:00Z" });
  assert.equal(ordRunner?.verdict, "PASS");

  // Hermetic on-disk runner logs read by readRunnerVerdicts (including normal+usage+partial target!).
  const home = tmp("vs-w1-runner-");
  const agentsDir = path.join(home, "runner", "agents");
  mkdirSync(agentsDir, { recursive: true });
  const nowMs = Date.now();
  const writeRunnerLog = (id, labels, text) => {
    const events = [
      {
        type: "created",
        ts: nowMs - 10_000,
        provider: "gemini",
        model: "gemini-2.5-pro",
        cwd: home,
        meta: { team: "sq", lane: "vibesquad", role: "worker", profile: "Review - Gemini", title: "Review - Gemini", labels },
      },
      { type: "output", ts: nowMs - 5_000, text },
      { type: "status", ts: nowMs - 4_000, status: "idle" },
    ];
    writeFileSync(path.join(agentsDir, `${id}.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  };

  writeRunnerLog("rn-target-full", { stakes: "tierA-security", "vs.review-evidence": "target", "vs.review-target": "refs/heads/integration/w1", "vs.review-git-common-dir": "/repo/.git", "vs.review-base": BASE, "vs.review-tip": TIP }, codeMsg);
  writeRunnerLog("rn-target-partial-usage", { stakes: "normal", "vs.review-evidence": "usage", "vs.review-target": "refs/heads/integration/w1", "vs.review-base": BASE, "vs.review-tip": TIP }, codeMsg);
  writeRunnerLog("rn-target-alias", { stakes: "normal", "vs.review-git-common-dir": "/repo/.git", "vs.review-base": BASE, "vs.review-tip": ALIAS_TIP }, aliasMsg);

  // Verify fold itself kept the partial target stamp on rn-target-partial-usage.
  const fold = newFoldState();
  for (const line of [
    JSON.stringify({ type: "created", ts: nowMs, provider: "gemini", model: "gemini-2.5-pro", cwd: home, meta: { team: "sq", role: "worker", profile: "Review - Gemini", labels: { stakes: "normal", "vs.review-evidence": "usage", "vs.review-target": "refs/heads/integration/w1" } } }),
  ]) feedFoldLine(fold, line);
  assert.equal(isTargetStamp(finishFold("rn-target-partial-usage", fold, path.join(home, "runner"), {}, null)), true);

  const fromTargetLogs = await readRunnerVerdicts({
    tips: [TIP, ALIAS_TIP],
    home,
    squads: ["sq"],
    tipTime: () => nowMs - 60_000,
  });
  assert.equal(fromTargetLogs.get(TIP), undefined, "readRunnerVerdicts must ignore target-stamped runner logs");
  assert.equal(fromTargetLogs.get(ALIAS_TIP), undefined, "readRunnerVerdicts must ignore target-stamped alias runner logs");

  // readRecordedVerdicts + evaluateMergeVerdicts: target-only log + runner + runnerAll on direct & alias tips all refused.
  const byTip = new Map([
    [TIP, [{ type: "done", ts: "2026-12-28T12:00:00Z", agent: "rn-d", verdict: { reviewer: "rn-r1", line: codeMsg, review_target: "refs/heads/integration/w1" } }]],
    [ALIAS_TIP, [{ type: "done", ts: "2026-12-28T12:00:00Z", agent: "rn-d", verdict: { reviewer: "rn-r2", line: aliasMsg, target_only: true } }]],
  ]);
  const syntheticRunner = new Map([
    [TIP, { verdict: "PASS", line: codeMsg, ts: "2026-12-28T12:01:00Z", reviewer: "rn-r3", source: "runner", targetOnly: true }],
    [ALIAS_TIP, { verdict: "PASS", line: aliasMsg, ts: "2026-12-28T12:01:00Z", reviewer: "rn-r4", source: "runner", reviewTarget: "refs/heads/integration/w1" }],
  ]);
  const aliases = new Map([[TIP, [{ alias: ALIAS_TIP, covers: () => true }]]]);
  const recordedTargetOnly = readRecordedVerdicts({
    tips: [TIP],
    byTip,
    runner: syntheticRunner,
    aliases,
  });
  assert.equal(recordedTargetOnly(TIP), null);
  const mergeRefused = evaluateMergeVerdicts({
    merges: [{ sha: "c".repeat(40), subject: "Merge unit-w1: test", tip: TIP }],
    recorded: recordedTargetOnly,
  });
  assert.equal(mergeRefused.ok, false);
  assert.equal(mergeRefused.refused[0]?.reason, "no-verdict");

  // Positive control: adding an ordinary mainline runner log passes readRunnerVerdicts & evaluateMergeVerdicts.
  writeRunnerLog("rn-ordinary-ok", { stakes: "normal", "vs.review-evidence": "usage", "vs.review-base": BASE, "vs.review-tip": TIP }, codeMsg);
  const fromMixedLogs = await readRunnerVerdicts({
    tips: [TIP],
    home,
    squads: ["sq"],
    tipTime: () => nowMs - 60_000,
  });
  assert.equal(fromMixedLogs.get(TIP)?.verdict, "PASS");
  const recordedOk = readRecordedVerdicts({ tips: [TIP], byTip, runner: fromMixedLogs, aliases });
  const mergePassed = evaluateMergeVerdicts({
    merges: [{ sha: "c".repeat(40), subject: "Merge unit-w1: test", tip: TIP }],
    recorded: recordedOk,
  });
  assert.equal(mergePassed.ok, true);
});

test("W1 verifyReview & verifyPairReview: reject full and partial target stamps at all stakes while ordinary mainline and pair pass", async () => {
  const dir = tmp("vs-w1-repo-");
  const repo = path.join(dir, "worktrees", "unit-w1");
  mkdirSync(repo, { recursive: true });
  const T0 = Date.parse("2026-12-28T10:00:00Z");
  const MIN = 60_000;

  git(repo, ["init", "-q", "-b", "master"]);
  writeFileSync(path.join(repo, "root.txt"), "root\n");
  git(repo, ["add", "root.txt"]);
  git(repo, ["commit", "-q", "-m", "root"], T0 - 60 * MIN);
  const base = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["checkout", "-q", "-b", "unit-w1"]);
  writeFileSync(path.join(repo, "a.txt"), "claude\n");
  git(repo, ["add", "a.txt"]);
  git(repo, ["commit", "-q", "-m", "claude commit"], T0 + 5 * MIN);
  const mid = git(repo, ["rev-parse", "HEAD"]);
  writeFileSync(path.join(repo, "b.txt"), "gemini\n");
  git(repo, ["add", "b.txt"]);
  git(repo, ["commit", "-q", "-m", "gemini commit"], T0 + 15 * MIN);
  const tip = git(repo, ["rev-parse", "HEAD"]);

  // Single-writer branch (claude only) for positive Tier A independent review control.
  git(repo, ["checkout", "-q", "-b", "unit-single", mid]);

  const claudeWriter = {
    id: "rn-w-claude",
    provider: "claude",
    model: "claude-opus-4-6",
    cwd: repo,
    createdAt: T0,
    updatedAt: T0 + 10 * MIN,
    labels: { role: "worker", profile: "Implement - Claude", branch: "unit-single", unit: "unit-single" },
  };
  const pairWriters = [
    { ...claudeWriter, labels: { role: "worker", profile: "Implement - Claude", branch: "unit-w1", unit: "unit-w1" } },
    {
      id: "rn-w-gemini",
      provider: "gemini",
      model: "gemini-2.5-pro",
      cwd: repo,
      createdAt: T0 + 10 * MIN,
      updatedAt: T0 + 20 * MIN,
      labels: { role: "worker", profile: "Implement - Gemini", branch: "unit-w1", unit: "unit-w1" },
    },
  ];

  // verifyReview must reject every target variant at ALL stakes (including mechanical & normal before elevated return!).
  for (const stakes of ["mechanical", "normal", "tierA-invariant", "tierA-security"]) {
    for (const variant of TARGET_LABEL_VARIANTS) {
      const agent = {
        id: "rn-rev-target",
        provider: "codex",
        model: "gpt-5.4",
        cwd: repo,
        labels: {
          role: "worker",
          profile: "Review - Codex",
          stakes,
          "vs.review-branch": "unit-single",
          "vs.review-base": base,
          "vs.review-tip": mid,
          "vs.review-writers": "claude",
          ...variant.labels,
        },
      };
      await assert.rejects(
        () => verifyReview(repo, mid, agent, async () => [claudeWriter]),
        /Target-scoped review cannot attest master\/main/,
        `verifyReview must reject ${variant.name} at ${stakes}`,
      );
    }
  }

  const okProv = (createdRespawnOf = null) => ({
    createdRespawnOf,
    respawnOfMalformed: false,
    respawnOfMutated: false,
    createdRespawnedAs: false,
    respawnedAsMutated: false,
    targetStampSeen: false,
  });

  // Positive controls for verifyReview: ordinary mechanical, normal, and tierA-security (independent reviewer) pass.
  for (const stakes of ["mechanical", "normal", "tierA-security"]) {
    const agent = {
      id: "rn-rev-ok",
      provider: "codex",
      model: "gpt-5.4",
      cwd: repo,
      chainProvenance: okProv(),
      labels: {
        role: "worker",
        profile: "Review - Codex",
        stakes,
        "vs.review-branch": "unit-single",
        "vs.review-base": base,
        "vs.review-tip": mid,
        "vs.review-writers": "claude",
      },
    };
    await verifyReview(repo, mid, agent, async () => [claudeWriter]);
  }

  // verifyPairReview: valid pair control vs target-stamped member rejection.
  const pairMember = (id, provider, model, family, extraLabels = {}, extraAgent = {}) => ({
    id,
    reviewed: tip,
    agent: {
      id,
      provider,
      model,
      cwd: repo,
      chainProvenance: okProv(),
      ...extraAgent,
      labels: {
        role: "worker",
        profile: `Review - ${family}`,
        stakes: "normal",
        "vs.review-branch": "unit-w1",
        "vs.review-base": base,
        "vs.review-tip": tip,
        "vs.review-writers": "claude+gemini",
        [CLAUDE_CROSS_LABEL]: claudeCrossLabelText({
          family,
          reviewer: id,
          mode: "pair",
          model,
          writers: ["claude", "gemini"],
          scope: "pair",
          branch: "unit-w1",
          tip,
        }),
        ...extraLabels,
      },
    },
  });

  const okA = pairMember("rn-pair-a", "claude", "claude-sonnet-4-6", "claude");
  const okB = pairMember("rn-pair-b", "antigravity-cli", "gemini-4-neon-high", "gemini");
  const pairRes = await verifyPairReview(repo, tip, [okA, okB], async () => pairWriters);
  assert.equal(pairRes.ok, true);

  for (const variant of TARGET_LABEL_VARIANTS) {
    const badB = pairMember("rn-pair-b", "antigravity-cli", "gemini-4-neon-high", "gemini", variant.labels);
    await assert.rejects(
      () => verifyPairReview(repo, tip, [okA, badB], async () => pairWriters),
      /Target-scoped review cannot attest pair review/,
      `verifyPairReview must reject ${variant.name}`,
    );
  }
});

test("W1 H1 failover E2E: target-stamped reviews decline automatic replacement (0-turn and mid-run quota) while ordinary Review failover still works", async () => {
  const home = tmp("vs-w1-h1-home-");
  const root = tmp("vs-w1-h1-root-");
  const repo = path.join(root, "DemoRepo");
  const wtRoot = path.join(home, "worktrees", "DemoRepo");
  const wt = path.join(wtRoot, "unit-h1");
  mkdirSync(repo, { recursive: true });
  mkdirSync(wtRoot, { recursive: true });
  git(repo, ["init", "-q", "-b", "master"]);
  writeFileSync(path.join(repo, "app.js"), "export const x = 1;\n");
  git(repo, ["add", "app.js"]);
  git(repo, ["commit", "-q", "-m", "init"]);
  git(repo, ["worktree", "add", "-q", "-b", "unit-h1", wt, "master"]);

  writeFileSync(
    path.join(home, "teams.json"),
    JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", paths: ["DemoRepo"] }], paths: ["DemoRepo"] }] }),
  );
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevRoot = process.env.VIBESQUAD_ROOT;
  const prevCap = process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH;
  process.env.VIBESQUAD_HOME = home;
  process.env.VIBESQUAD_ROOT = root;
  process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = path.join(home, "capped-providers.json");

  try {
    const { createRunnerHookHost } = await import("../server/backend/runner-hooks.mjs");
    const { isMidRunQuotaSkip, RESPAWNED_AS_LABEL, upstreamRespawnPlan } = await import("../server/hooks/agent-duties.ts");

    const prompt = "Review unit-h1 in this worktree.";
    const zeroTurnTl = [
      { item: { type: "user_message", text: prompt } },
      { item: { type: "error", message: "Internal service failure" } },
    ];
    const midRunTl = [
      { item: { type: "user_message", text: prompt } },
      { item: { type: "tool_call", name: "Bash", detail: { kind: "execute", input: { command: "git diff" } } } },
      { item: { type: "assistant_message", text: "You have reached your quota limit." }, turnEnd: true },
    ];

    // Pure plan check: all target variants skip with target-scoped-review (never eligible for mid-run quota resume).
    assert.equal(isMidRunQuotaSkip("target-scoped-review"), false);
    for (const variant of TARGET_LABEL_VARIANTS) {
      const plan = upstreamRespawnPlan(zeroTurnTl, { role: "worker", profile: "Review - Gemini", ...variant.labels }, { ageMs: 1000, role: "worker" });
      assert.deepEqual(plan, { skip: "target-scoped-review" }, `upstreamRespawnPlan must skip ${variant.name}`);
    }
    const ordPlan = upstreamRespawnPlan(zeroTurnTl, { role: "worker", profile: "Review - Gemini" }, { ageMs: 1000, role: "worker" });
    assert.equal("prompt" in ordPlan && ordPlan.prompt, prompt);

    const makeFakeRunner = (id, extraLabels, timeline) => {
      const agents = new Map();
      const timelines = new Map();
      const created = [];
      const labelWrites = [];
      const baseLabels = {
        team: "vibesquad",
        lane: "vibesquad",
        role: "worker",
        profile: "Review - Gemini",
        stakes: "normal",
        writer: "codex",
        "vs.parent": "rn-lead1",
        ...extraLabels,
      };
      agents.set(id, {
        id,
        title: "Review - Gemini",
        cwd: wt,
        provider: "antigravity-cli",
        model: "gemini-4-neon-high",
        status: "closed",
        labels: { ...baseLabels },
        archivedAt: null,
      });
      timelines.set(id, timeline.map((row, idx) => ({ ...row, seqStart: idx + 1, seqEnd: idx + 1 })));
      const backend = {
        async getAgent(aid) {
          const a = agents.get(aid);
          if (!a) throw new Error(`no agent ${aid}`);
          return { ...a, labels: { ...a.labels } };
        },
        async fetchAgentTimeline(aid, opts = {}) {
          const all = timelines.get(aid) ?? [];
          return { entries: Number(opts.limit) > 0 ? all.slice(-Number(opts.limit)) : all.slice() };
        },
        async listAgents(opts) {
          return [...agents.values()].filter((a) => opts?.filter?.includeArchived || !a.archivedAt).map((a) => ({ ...a, labels: { ...a.labels } }));
        },
        async createAgent({ config, prompt: p, labels: l, env }) {
          const nid = `rn-succ-${created.length + 1}`;
          const a = { id: nid, title: config.title, cwd: config.cwd, provider: config.provider, model: config.model, status: "running", labels: { ...l }, archivedAt: null };
          agents.set(nid, a);
          timelines.set(nid, [{ item: { type: "user_message", text: p }, seqStart: 1, seqEnd: 1 }]);
          created.push({ ...a, prompt: p, env });
          return { ...a };
        },
        async sendAgentPrompt() { return { queued: false }; },
        async archiveAgent(aid) { const a = agents.get(aid); if (a) a.archivedAt = new Date().toISOString(); },
        async updateAgent(aid, { labels: l } = {}) {
          labelWrites.push({ id: aid, labels: l });
          const a = agents.get(aid);
          if (a && l) a.labels = { ...a.labels, ...l };
        },
        async cancelAgent() {},
        async deleteHeartbeat() {},
      };
      return { backend, agents, created, labelWrites };
    };

    // Target-stamped reviews (full and partial) decline both 0-turn upstream respawn and mid-run quota resume before creation.
    for (const [idx, variant] of [TARGET_LABEL_VARIANTS[0], TARGET_LABEL_VARIANTS[2], TARGET_LABEL_VARIANTS[3]].entries()) {
      for (const quota of [false, true]) {
        const id = `rn-target-failover-${idx}-${quota ? "q" : "u"}`;
        const f = makeFakeRunner(id, variant.labels, quota ? midRunTl : zeroTurnTl);
        const host = await createRunnerHookHost(f.backend, { startWatcher: false, deps: { cappedProviders: quota ? ["gemini"] : [], retryBaseMs: 30 }, pollMs: 20 });
        try {
          await host.emit("agent.upstream_exit", { agent: await f.backend.getAgent(id), error: quota ? "quota limit" : "upstream 500", ts: Date.now(), ...(quota ? { quota: true } : {}) });
        } finally {
          host.dispose();
        }
        assert.equal(f.created.length, 0, `must not spawn replacement for ${variant.name} (quota=${quota})`);
        assert.equal(f.agents.get(id).labels[RESPAWNED_AS_LABEL], undefined, `must not stamp respawnedAs for ${variant.name}`);
      }
    }

    const logFile = path.join(home, "teams", "vibesquad", "log.jsonl");
    assert.equal(existsSync(logFile), true);
    const skipMetrics = readFileSync(logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l))
      .filter((e) => e.type === "metric" && e.text.includes("reason=target-scoped-review"));
    assert.equal(skipMetrics.length, 6, "all 6 target-stamped failover attempts must log reason=target-scoped-review");

    // Positive control: ordinary Review still fails over on both 0-turn upstream exit and mid-run quota wall.
    for (const quota of [false, true]) {
      const id = `rn-ord-failover-${quota ? "q" : "u"}`;
      const f = makeFakeRunner(id, {}, quota ? midRunTl : zeroTurnTl);
      const host = await createRunnerHookHost(f.backend, { startWatcher: false, deps: { cappedProviders: quota ? ["gemini"] : [], retryBaseMs: 30 }, pollMs: 20 });
      try {
        await host.emit("agent.upstream_exit", { agent: await f.backend.getAgent(id), error: quota ? "quota limit" : "upstream 500", ts: Date.now(), ...(quota ? { quota: true } : {}) });
      } finally {
        host.dispose();
      }
      assert.equal(f.created.length, 1, `ordinary Review must still fail over (quota=${quota})`);
      assert.equal(f.agents.get(id).labels[RESPAWNED_AS_LABEL], f.created[0].id);
    }
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevRoot === undefined) delete process.env.VIBESQUAD_ROOT; else process.env.VIBESQUAD_ROOT = prevRoot;
    if (prevCap === undefined) delete process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH; else process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH = prevCap;
  }
});

test("W1 H1 & M2 CLI E2E: vs verdict refuses target-stamped respawnedAs/respawnOf chains and target-stamped plan reviews while ordinary failover and ordinary plans pass", async () => {
  const dir = tmp("vs-w1-cli-");
  const repo = path.join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "master"]);
  writeFileSync(path.join(repo, "file.txt"), "v1\n");
  git(repo, ["add", "file.txt"]);
  git(repo, ["commit", "-q", "-m", "root"]);
  git(repo, ["checkout", "-q", "-b", "unit-cli"]);
  writeFileSync(path.join(repo, "file.txt"), "v2\n");
  git(repo, ["add", "file.txt"]);
  git(repo, ["commit", "-q", "-m", "change"]);
  const tip = git(repo, ["rev-parse", "HEAD"]);
  const planFile = path.join(repo, "PLAN.md");
  writeFileSync(planFile, "# Ordinary Plan\n", "utf8");
  const planSha = createHash("sha256").update("# Ordinary Plan\n").digest("hex");

  const { commandVerdict } = await import("../cli/vs.mjs");
  const agents = new Map();
  const timelines = new Map();
  const add = (id, labels, text, extra = {}) => {
    const fullLabels = { role: "worker", profile: "Review - Gemini", stakes: "normal", ...labels };
    agents.set(id, {
      id,
      provider: "gemini",
      model: "gemini-2.5-pro",
      title: "Review - Gemini",
      profile: "Review - Gemini",
      cwd: repo,
      labels: fullLabels,
      chainProvenance: cleanChainProvenance(fullLabels),
      ...extra,
    });
    timelines.set(id, {
      entries: text
        ? [{ item: { type: "user_message", text: "review" } }, { item: { type: "assistant_message", text }, turnEnd: true }]
        : [{ item: { type: "user_message", text: "review" } }],
    });
  };

  // Chain 1: target-stamped dead reviewer -> respawnedAs -> unstamped successor with PASS.
  add("rn-t1-dead", { "vs.review-target": "refs/heads/integration/w1", respawnedAs: "rn-t1-succ" }, "");
  add("rn-t1-succ", { respawnOf: "rn-t1-dead" }, `PASS 0/0/0 ${tip.slice(0, 12)}`);

  // Chain 2: 2-hop chain where middle hop is target-stamped -> unstamped successor with PASS.
  add("rn-t2-start", { respawnedAs: "rn-t2-mid" }, "");
  add("rn-t2-mid", { "vs.review-git-common-dir": "/repo/.git", respawnedAs: "rn-t2-succ" }, "");
  add("rn-t2-succ", { respawnOf: "rn-t2-mid" }, `PASS 0/0/0 ${tip.slice(0, 12)}`);

  // Positive control: ordinary failover chain.
  add("rn-ord-dead", { respawnedAs: "rn-ord-succ" }, "");
  add("rn-ord-succ", { respawnOf: "rn-ord-dead" }, `PASS 0/0/0 ${tip.slice(0, 12)}`);

  // Pair peer (ordinary).
  add("rn-peer-ok", {}, `PASS 0/0/0 ${tip.slice(0, 12)}`, { provider: "claude", model: "claude-sonnet-4-6" });

  // M2 plan reviewers: target-stamped vs ordinary.
  add("rn-plan-target", { "vs.review-evidence": "target" }, `PASS 0/0/0 plan:${planSha}`);
  add("rn-plan-ord", {}, `PASS 0/0/0 plan:${planSha}`);

  const backend = {
    fetchAgent: async (aid) => ({ agent: agents.get(aid) }),
    fetchAgentTimeline: async (aid) => timelines.get(aid),
    listAgents: async () => [...agents.values()],
  };
  const runVerdict = async (flags) => {
    let out = "";
    let err = "";
    const code = await commandVerdict(flags, () => ({ withBackend: (_o, fn) => fn(backend) }), {
      out: (s) => (out += s),
      err: (s) => (err += s),
    });
    return { code, out, err };
  };

  // Single verdict on target-stamped root -> refused (cannot silently downgrade through respawnedAs).
  const r1 = await runVerdict({ _: ["rn-t1-dead"], branch: "HEAD", cwd: repo });
  assert.equal(r1.code, GATE_EXIT.staleHash, r1.err);
  assert.match(r1.err, /target-scoped review/);

  // Direct verdict on successor carrying respawnOf -> target-stamped ancestor -> refused.
  const r1Direct = await runVerdict({ _: ["rn-t1-succ"], branch: "HEAD", cwd: repo });
  assert.equal(r1Direct.code, GATE_EXIT.staleHash, r1Direct.err);
  assert.match(r1Direct.err, /target-scoped review/);

  // Multi-hop chain with target-stamped middle hop -> refused.
  const r2 = await runVerdict({ _: ["rn-t2-start"], branch: "HEAD", cwd: repo });
  assert.equal(r2.code, GATE_EXIT.staleHash, r2.err);
  assert.match(r2.err, /target-scoped review/);

  // Pair verdict where one reviewer follows respawnedAs from a target-stamped root -> refused.
  const rPair = await runVerdict({ _: ["rn-t1-dead", "rn-peer-ok"], branch: "HEAD", cwd: repo });
  assert.equal(rPair.code, GATE_EXIT.staleHash, rPair.err);
  assert.match(rPair.err, /target-scoped review/);

  // Positive control: ordinary Review failover chain passes.
  const rOrd = await runVerdict({ _: ["rn-ord-dead"], branch: "HEAD", cwd: repo });
  assert.equal(rOrd.code, GATE_EXIT.pass, rOrd.err);
  assert.match(rOrd.out, /PASS 0\/0\/0/);

  // M2 CLI: target-stamped plan review refused; ordinary plan review passes.
  const rPlanTarget = await runVerdict({ _: ["rn-plan-target"], plan: planFile, cwd: repo });
  assert.equal(rPlanTarget.code, GATE_EXIT.staleHash, rPlanTarget.err);
  assert.match(rPlanTarget.err, /target-scoped review/);

  const rPlanOrd = await runVerdict({ _: ["rn-plan-ord"], plan: planFile, cwd: repo });
  assert.equal(rPlanOrd.code, GATE_EXIT.pass, rPlanOrd.err);
  assert.match(rPlanOrd.out, new RegExp(`PASS 0/0/0 plan:${planSha}`));
});

test("W1 M1 E2E: studio-scheduler excludes target-scoped verdict records from ordinary reviewVerdicts and floor readiness, while ordinary PASS still flows", async () => {
  const home = tmp("vs-w1-m1-home-");
  const sqDir = path.join(home, "teams", "sq");
  mkdirSync(sqDir, { recursive: true });
  writeFileSync(
    path.join(home, "teams.json"),
    JSON.stringify({ teams: [{ id: "sq", name: "Sq", lanes: [{ id: "vibesquad" }] }] }),
  );
  const logFile = path.join(sqDir, "log.jsonl");
  const codeMsg = `PASS 0/0/0 ${BASE}..${TIP}`;

  const targetLines = TARGET_RECORD_VARIANTS.map((variant, i) => JSON.stringify({
    type: "done",
    ts: `2026-12-28T12:0${i}:00Z`,
    agent: `rn-dig-t${i}`,
    verdict: {
      reviewer: `rn-target-rev-${i}`,
      profile: "Review - Gemini",
      line: codeMsg,
      branch: "unit-w1",
      unit: "w1-unit",
      assigned_tip: TIP,
      ...variant.extra,
    },
  }));
  writeFileSync(logFile, targetLines.join("\n") + "\n", "utf8");

  const { schedulerStatus } = await import("../server/studio-scheduler.mjs");
  const { indexReviewEvidence } = await import("../src/floorLogic.ts");

  const statusTargetOnly = schedulerStatus({ homeDir: home, project: "sq", verdictsRev: "" });
  assert.deepEqual(statusTargetOnly.reviewVerdicts, {}, "schedulerStatus must exclude all target-scoped verdict variants");
  const floorTargetOnly = indexReviewEvidence({ matchedWorks: [], allMembers: [], reviewVerdicts: statusTargetOnly.reviewVerdicts });
  assert.equal(floorTargetOnly.byBranch.get("unit-w1"), undefined, "floor readiness must not see target-scoped PASS");

  // Positive control: appending an ordinary mainline verdict surfaces ONLY the ordinary PASS.
  const ordLine = JSON.stringify({
    type: "done",
    ts: "2026-12-28T12:30:00Z",
    agent: "rn-dig-ord",
    verdict: {
      reviewer: "rn-ord-rev",
      profile: "Review - Gemini",
      line: codeMsg,
      branch: "unit-w1",
      unit: "w1-unit",
      assigned_tip: TIP,
    },
  });
  writeFileSync(logFile, [...targetLines, ordLine].join("\n") + "\n", "utf8");

  const statusMixed = schedulerStatus({ homeDir: home, project: "sq", verdictsRev: "" });
  assert.deepEqual(Object.keys(statusMixed.reviewVerdicts ?? {}), ["rn-ord-rev"]);
  assert.equal(statusMixed.reviewVerdicts["rn-ord-rev"].line, codeMsg);
  const ordMember = {
    agentType: "review",
    agent: {
      id: "rn-ord-rev",
      title: "Review - Gemini",
      status: "idle",
      labels: { role: "worker", profile: "Review - Gemini", unit: "w1-unit", "vs.review-branch": "unit-w1", "vs.review-tip": TIP },
    },
  };
  const floorMixed = indexReviewEvidence({ matchedWorks: [], allMembers: [ordMember], reviewVerdicts: statusMixed.reviewVerdicts });
  const branchEntries = floorMixed.byBranch.get("unit-w1") ?? [];
  assert.equal(branchEntries.length, 1);
  assert.equal(branchEntries[0].verdict, "pass");
  assert.equal(branchEntries[0].key, "rn-ord-rev");
});

test("W1 Hub1321 H1 parity: reviewer-chain scope verification across CLI single, CLI paired, server digest, and push-guard runner fallback", async () => {
  const dir = tmp("vs-w1-h1-parity-");
  const home = path.join(dir, "home");
  const repo = path.join(dir, "repo");
  const agentsDir = path.join(home, "runner", "agents");
  const archiveDir = path.join(home, "runner", "agents-archive");
  mkdirSync(repo, { recursive: true });
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(archiveDir, { recursive: true });

  const t0 = Date.parse("2026-12-28T10:00:00Z");
  git(repo, ["init", "-q", "-b", "master"]);
  writeFileSync(path.join(repo, "app.js"), "export const v = 1;\n");
  git(repo, ["add", "app.js"]);
  git(repo, ["commit", "-q", "-m", "root"], t0);
  const base = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["checkout", "-q", "-b", "unit-h1-parity"]);
  writeFileSync(path.join(repo, "app.js"), "export const v = 2;\n");
  git(repo, ["add", "app.js"]);
  git(repo, ["commit", "-q", "-m", "feat"], t0 + 20_000);
  const tip = git(repo, ["rev-parse", "HEAD"]);

  const { commandVerdict } = await import("../cli/vs.mjs");
  const { digestLogRecord } = await import("../server/vibesquad-api.mjs");

  const passLine = `PASS 0/0/0 ${base}..${tip}`;
  const agents = new Map();
  const timelines = new Map();
  const writeRunnerLog = (id, labels, text, { archived = false, provider = "gemini", model = "gemini-2.5-pro", corrupt = false } = {}) => {
    const dest = path.join(archived ? archiveDir : agentsDir, `${id}.jsonl`);
    const now = Date.now();
    const { respawnedAs, ...createdLabels } = labels ?? {};
    const rows = [
      JSON.stringify({
        type: "created",
        ts: now - 5000,
        provider,
        model,
        cwd: repo,
        meta: {
          title: "Review - Gemini",
          profile: "Review - Gemini",
          role: "worker",
          team: "sq",
          lane: "vibesquad",
          labels: {
            role: "worker",
            profile: "Review - Gemini",
            team: "sq",
            lane: "vibesquad",
            stakes: "normal",
            "vs.review-branch": "unit-h1-parity",
            "vs.review-base": base,
            "vs.review-tip": tip,
            ...createdLabels,
          },
        },
      }),
      ...(respawnedAs !== undefined ? [JSON.stringify({ type: "meta", ts: now - 4500, patch: { labels: { respawnedAs } } })] : []),
      JSON.stringify({ type: "input", ts: now - 4000, text: "review" }),
      ...(text ? [JSON.stringify({ type: "output", ts: now - 1000, text })] : []),
      JSON.stringify({ type: "turn_done", ts: now - 500, stopReason: "end_turn" }),
    ];
    if (corrupt) rows.push("{broken-json");
    writeFileSync(dest, rows.join("\n") + "\n", "utf8");
  };
  const add = (id, labels, text, opts = {}) => {
    const provider = opts.provider ?? "gemini";
    const model = opts.model ?? "gemini-2.5-pro";
    const fullLabels = {
      role: "worker",
      profile: opts.profile ?? "Review - Gemini",
      team: "sq",
      lane: "vibesquad",
      stakes: "normal",
      "vs.review-branch": "unit-h1-parity",
      "vs.review-base": base,
      "vs.review-tip": tip,
      ...labels,
    };
    agents.set(id, {
      id,
      provider,
      model,
      title: opts.title ?? "Review - Gemini",
      profile: opts.profile ?? "Review - Gemini",
      cwd: repo,
      labels: fullLabels,
      chainProvenance: cleanChainProvenance(fullLabels),
    });
    timelines.set(id, {
      entries: text
        ? [{ item: { type: "user_message", text: "review" } }, { item: { type: "assistant_message", text }, turnEnd: true }]
        : [{ item: { type: "user_message", text: "review" } }],
    });
    if (opts.disk !== false) writeRunnerLog(id, labels, text, opts);
  };

  // 1. Target-stamped ancestor behind a forward-visited node: A(target) -> B -> C.
  // Starting at B previously stopped at B in seenAnc without checking A!
  add("rn-vis-a", { "vs.review-target": "refs/heads/integration/w1", respawnedAs: "rn-vis-b" }, "", { archived: true });
  add("rn-vis-b", { respawnOf: "rn-vis-a", respawnedAs: "rn-vis-c" }, "", { archived: true });
  add("rn-vis-c", { respawnOf: "rn-vis-b" }, passLine);

  // 2. Unreadable / missing ancestor.
  add("rn-miss-leaf", { respawnOf: "rn-does-not-exist" }, passLine);

  // 3. Corrupt ancestor log on disk (and unreadable via backend).
  add("rn-corrupt-anc", { respawnedAs: "rn-corrupt-leaf" }, "", { archived: true, corrupt: true });
  agents.delete("rn-corrupt-anc"); // simulate fetch failure on backend too
  add("rn-corrupt-leaf", { respawnOf: "rn-corrupt-anc" }, passLine);

  // 4. Cyclic respawnOf history: cyc1 <-> cyc2.
  add("rn-cyc-1", { respawnOf: "rn-cyc-2" }, "");
  add("rn-cyc-2", { respawnOf: "rn-cyc-1" }, passLine);

  // 5. Hop-limit overflow (10 hops > default maxHops=8).
  for (let i = 0; i <= 10; i++) {
    const id = `rn-deep-${i}`;
    const labels = i === 0 ? {} : { respawnOf: `rn-deep-${i - 1}` };
    add(id, labels, i === 10 ? passLine : "", { archived: i < 10 });
  }

  // 6. Conflicting fork: parent's respawnedAs points to rn-fork-other, not rn-fork-leaf.
  add("rn-fork-root", { respawnedAs: "rn-fork-other" }, "", { archived: true });
  add("rn-fork-leaf", { respawnOf: "rn-fork-root" }, passLine);

  // 7. Positive control: legitimate ordinary replacement (R1 archived -> R2 live).
  const pairStamp = (family, reviewer) => claudeCrossLabelText({
    family,
    reviewer,
    mode: "pair",
    model: family === "claude" ? "claude-sonnet-4-6" : "gemini-4-neon-high",
    writers: ["claude", "gemini"],
    scope: "pair",
    branch: "unit-h1-parity",
    tip,
  });
  add("rn-ord-r1", { respawnedAs: "rn-ord-r2" }, "", { archived: true });
  add("rn-ord-r2", { respawnOf: "rn-ord-r1" }, passLine);

  // Pair peer (ordinary claude reviewer).
  add("rn-pair-peer", { "vs.review-writers": "claude+gemini", [CLAUDE_CROSS_LABEL]: pairStamp("claude", "Review - Claude") }, passLine, {
    provider: "claude",
    model: "claude-sonnet-4-6",
    title: "Review - Claude",
    profile: "Review - Claude",
    disk: false,
  });
  // Ordinary pair replacement (gemini).
  add("rn-pair-ord-1", { "vs.review-writers": "claude+gemini", respawnedAs: "rn-pair-ord-2", [CLAUDE_CROSS_LABEL]: pairStamp("gemini", "Review - Gemini") }, "", {
    provider: "antigravity-cli",
    model: "gemini-4-neon-high",
    disk: false,
  });
  add("rn-pair-ord-2", { "vs.review-writers": "claude+gemini", respawnOf: "rn-pair-ord-1", [CLAUDE_CROSS_LABEL]: pairStamp("gemini", "Review - Gemini") }, passLine, {
    provider: "antigravity-cli",
    model: "gemini-4-neon-high",
    disk: false,
  });

  // Writers for verifyPairReview positive control (with timestamps bracketing the commit).
  const writerRoster = [
    { id: "rn-w-c", provider: "claude", model: "claude-sonnet-4-6", cwd: repo, createdAt: t0 + 5_000, updatedAt: t0 + 30_000, labels: { role: "worker", profile: "Implement", branch: "unit-h1-parity" } },
    { id: "rn-w-g", provider: "gemini", model: "gemini-2.5-pro", cwd: repo, createdAt: t0 + 5_000, updatedAt: t0 + 30_000, labels: { role: "worker", profile: "Implement", branch: "unit-h1-parity" } },
  ];

  const backend = {
    fetchAgent: async (aid) => {
      if (!agents.has(aid)) throw Object.assign(new Error(`missing ${aid}`), { status: 404 });
      return { agent: agents.get(aid) };
    },
    fetchAgentTimeline: async (aid) => timelines.get(aid),
    listAgents: async () => [...agents.values(), ...writerRoster],
  };

  const runCli = async (ids) => {
    let out = "";
    let err = "";
    const code = await commandVerdict({ _: ids, branch: "HEAD", cwd: repo }, () => ({ withBackend: (_o, fn) => fn(backend) }), {
      out: (s) => (out += s),
      err: (s) => (err += s),
    });
    return { code, out, err };
  };

  const resolve = (sha) => (tip.startsWith(sha) ? tip : null);
  const readFallbackFor = async (id) => {
    const map = await readRunnerVerdicts({ tips: [tip], home, squads: ["sq"], resolve, ids: [id] });
    return map.get(tip) ?? null;
  };

  // Every invalid/scoped chain must be refused across ALL FOUR paths (CLI single, CLI paired, digest, push-guard fallback).
  const badCases = [
    { name: "target ancestor behind forward-visited node (from B)", cliId: "rn-vis-b", leafId: "rn-vis-c", reasonRe: /target-scoped/, digestRe: /^TARGET-SCOPED/ },
    { name: "target ancestor behind forward-visited node (from C)", cliId: "rn-vis-c", leafId: "rn-vis-c", reasonRe: /target-scoped/, digestRe: /^TARGET-SCOPED/ },
    { name: "missing ancestor", cliId: "rn-miss-leaf", leafId: "rn-miss-leaf", reasonRe: /unverified reviewer chain \(incomplete\)/, digestRe: /^UNVERIFIED/ },
    { name: "corrupt/unreadable ancestor", cliId: "rn-corrupt-leaf", leafId: "rn-corrupt-leaf", reasonRe: /unverified reviewer chain \(incomplete\)/, digestRe: /^UNVERIFIED/ },
    { name: "cyclic respawnOf", cliId: "rn-cyc-2", leafId: "rn-cyc-2", reasonRe: /unverified reviewer chain \(ambiguous\)/, digestRe: /^UNVERIFIED/ },
    { name: "hop-limit overflow", cliId: "rn-deep-10", leafId: "rn-deep-10", reasonRe: /unverified reviewer chain \(incomplete\)/, digestRe: /^UNVERIFIED/ },
    { name: "conflicting respawnedAs fork", cliId: "rn-fork-leaf", leafId: "rn-fork-leaf", reasonRe: /unverified reviewer chain \(ambiguous\)/, digestRe: /^UNVERIFIED/ },
  ];

  for (const tc of badCases) {
    // 1. CLI single
    const single = await runCli([tc.cliId]);
    assert.equal(single.code, GATE_EXIT.staleHash, `CLI single must refuse ${tc.name}: ${single.err}`);
    assert.match(single.err, tc.reasonRe, `CLI single reason mismatch for ${tc.name}`);

    // 2. CLI paired
    const paired = await runCli([tc.cliId, "rn-pair-peer"]);
    assert.equal(paired.code, GATE_EXIT.staleHash, `CLI paired must refuse ${tc.name}: ${paired.err}`);
    assert.match(paired.err, tc.reasonRe, `CLI paired reason mismatch for ${tc.name}`);

    // 3. Server digest
    const dig = await digestLogRecord({ digest: true, digestFor: tc.leafId }, "done", `PASS: ${tc.name}`, backend);
    assert.equal(dig.verdict, null, `digestLogRecord must not attest ${tc.name}`);
    assert.equal(dig.isolated, true, `digestLogRecord must mark isolated for ${tc.name}`);
    assert.match(dig.text, tc.digestRe, `digestLogRecord text must align for ${tc.name}`);

    // 4. Push-guard runner fallback
    const fb = await readFallbackFor(tc.leafId);
    assert.equal(fb, null, `readRunnerVerdicts must reject ${tc.name}`);
  }

  // Positive control: legitimate ordinary replacement passes across ALL FOUR paths.
  const okSingleFromRoot = await runCli(["rn-ord-r1"]);
  assert.equal(okSingleFromRoot.code, GATE_EXIT.pass, okSingleFromRoot.err);
  const okSingleFromLeaf = await runCli(["rn-ord-r2"]);
  assert.equal(okSingleFromLeaf.code, GATE_EXIT.pass, okSingleFromLeaf.err);

  const okPaired = await runCli(["rn-pair-ord-1", "rn-pair-peer"]);
  assert.equal(okPaired.code, GATE_EXIT.pass, okPaired.err);

  const okDigest = await digestLogRecord({ digest: true, digestFor: "rn-ord-r2" }, "done", "PASS: ordinary replacement", backend);
  assert.ok(okDigest.verdict, "digestLogRecord must attest legitimate ordinary replacement");
  assert.equal(okDigest.verdict.line, passLine);
  assert.notEqual(okDigest.isolated, true);

  const okFallback = await readFallbackFor("rn-ord-r2");
  assert.ok(okFallback, "readRunnerVerdicts must accept legitimate ordinary replacement");
  assert.equal(okFallback.verdict, "PASS");
  assert.equal(okFallback.reviewer, "rn-ord-r2");

  // Direct unit check on verifyReviewerChainScope for ordinary root without respawnOf.
  const directOk = await verifyReviewerChainScope({ id: "rn-ord-r1", agent: agents.get("rn-ord-r1") });
  assert.deepEqual(directOk, { ok: true, reason: "ordinary" });
});

test("W1 Hub1321 M1: Floor roster fallback excludes target-scoped reviewers (nonempty roster) so unknown/fail cannot displace valid ordinary PASS", async () => {
  const { evaluateUnitTruth, indexReviewEvidence } = await import("../src/floorLogic.ts");
  const codeMsg = `PASS 0/0/0 ${BASE}..${TIP}`;
  const reviewVerdicts = {
    "rn-ord-pass": {
      line: codeMsg,
      branch: "unit-m1",
      unit: "m1-unit",
      assignedTip: TIP,
      profile: "Review - Gemini",
      startedAt: 1000,
      doneAt: 1500,
    },
  };

  // Nonempty roster with newer target-scoped reviewers (running/unknown + errored/fail) across full & partial stamps.
  const targetMembers = TARGET_LABEL_VARIANTS.map((variant, i) => ({
    agentType: "review",
    agent: {
      id: `rn-target-roster-${i}`,
      title: "Review - Gemini",
      status: i % 2 === 0 ? "running" : "error",
      createdAt: new Date(2000 + i * 100).toISOString(),
      updatedAt: new Date(3000 + i * 100).toISOString(),
      labels: {
        role: "worker",
        profile: "Review - Gemini",
        unit: "m1-unit",
        "vs.review-branch": "unit-m1",
        "vs.review-tip": TIP,
        ...variant.labels,
      },
    },
  }));

  const ordMember = {
    agentType: "review",
    agent: {
      id: "rn-ord-pass",
      title: "Review - Gemini",
      status: "idle",
      createdAt: new Date(1000).toISOString(),
      updatedAt: new Date(1500).toISOString(),
      labels: { role: "worker", profile: "Review - Gemini", unit: "m1-unit", "vs.review-branch": "unit-m1", "vs.review-tip": TIP },
    },
  };
  const allMembers = [ordMember, ...targetMembers];
  const evidenceIndex = indexReviewEvidence({ matchedWorks: [], allMembers, reviewVerdicts });
  const entries = evidenceIndex.byBranch.get("unit-m1") ?? [];
  assert.equal(entries.length, 1, "target-scoped roster members must be excluded from Floor review evidence");
  assert.equal(entries[0].key, "rn-ord-pass");
  assert.equal(entries[0].verdict, "pass");

  const truth = evaluateUnitTruth({
    pieceKey: "m1-unit",
    pieceState: "built",
    planUnit: { id: "m1-unit", branch: "unit-m1", status: "done" },
    matchedWorks: [{ workId: "m1-unit", state: "done", dispatch: { branch: "unit-m1", attempts: [{ profile: "implement", tip: TIP, ts: new Date(500).toISOString() }] } }],
    historyUnits: [],
    runningVersionState: "not-applicable",
    workRunning: new Map(),
    workRunningByKey: new Map(),
    allMembers,
    worksById: new Map(),
    branchUnitCount: 1,
    reviewVerdicts,
    evidenceIndex,
  });
  assert.equal(truth.verdict, "pass", "valid ordinary PASS must not be displaced by target-scoped roster members");
  assert.equal(truth.state, "ready");

  // Positive control: a newer ordinary (non-target) errored reviewer still displaces the older PASS.
  const ordErrMember = {
    agentType: "review",
    agent: {
      id: "rn-ord-err",
      title: "Review - Gemini",
      status: "error",
      createdAt: new Date(4000).toISOString(),
      updatedAt: new Date(4500).toISOString(),
      labels: {
        role: "worker",
        profile: "Review - Gemini",
        unit: "m1-unit",
        "vs.review-branch": "unit-m1",
        "vs.review-tip": TIP,
      },
    },
  };
  const idxWithOrdErr = indexReviewEvidence({ matchedWorks: [], allMembers: [...targetMembers, ordErrMember], reviewVerdicts });
  const truthWithOrdErr = evaluateUnitTruth({
    pieceKey: "m1-unit",
    pieceState: "built",
    planUnit: { id: "m1-unit", branch: "unit-m1", status: "done" },
    matchedWorks: [{ workId: "m1-unit", state: "done", dispatch: { branch: "unit-m1", attempts: [{ profile: "implement", tip: TIP, ts: new Date(500).toISOString() }] } }],
    historyUnits: [],
    runningVersionState: "not-applicable",
    workRunning: new Map(),
    workRunningByKey: new Map(),
    allMembers: [...targetMembers, ordErrMember],
    worksById: new Map(),
    branchUnitCount: 1,
    reviewVerdicts,
    evidenceIndex: idxWithOrdErr,
  });
  assert.equal(truthWithOrdErr.verdict, "fail", "ordinary errored reviewer must still displace older PASS");
  assert.equal(truthWithOrdErr.state, "review-failed");
});

test("W1 Hub1321 M2: return-digest excludes target-scoped plan text and structured records while preserving ordinary plan PASS", async () => {
  const home = tmp("vs-w1-m2-home-");
  const sqDir = path.join(home, "teams", "sq");
  mkdirSync(sqDir, { recursive: true });
  writeFileSync(
    path.join(home, "teams.json"),
    JSON.stringify({ teams: [{ id: "sq", name: "Sq", lanes: [{ id: "vibesquad" }] }] }),
  );

  const { digestLogRecord } = await import("../server/vibesquad-api.mjs");
  const { buildReturnDigest } = await import("../server/return-digest.mjs");

  const planPass = `PASS 0/0/0 plan:${PLAN_SHA}`;
  const targetBackend = {
    fetchAgent: async () => ({
      agent: makeReviewer({ "vs.review-target": "refs/heads/integration/w1" }, { id: "rn-plan-t" }),
    }),
    fetchAgentTimeline: async () => ({
      entries: [{ item: { type: "user_message", text: "review plan" } }, { item: { type: "assistant_message", text: planPass } }],
    }),
  };
  const digestedTarget = await digestLogRecord(
    { digest: true, digestFor: "rn-plan-t" },
    "done",
    `PASS 0/0/0 plan:${PLAN_SHA} docs/PLAN_SCOPED.md`,
    targetBackend,
  );
  assert.equal(digestedTarget.verdict, null);
  assert.equal(digestedTarget.isolated, true);
  assert.match(digestedTarget.text, /^TARGET-SCOPED/);

  const now = Date.parse("2026-12-28T15:00:00Z");
  const since = "2026-12-28T14:00:00Z";
  const logEntries = [
    // Digested target-scoped plan review (text + structured evidence aligned).
    {
      type: "done",
      ts: "2026-12-28T14:10:00Z",
      agent: "rn-dig-1",
      text: digestedTarget.text,
      verdict: digestedTarget.verdict,
      pass: digestedTarget.isolated ? false : true,
      plan: "docs/PLAN_SCOPED.md",
    },
    // Raw legacy/tampered log entry with PASS text + target-scoped verdict metadata.
    {
      type: "done",
      ts: "2026-12-28T14:15:00Z",
      agent: "rn-dig-2",
      text: `PASS 0/0/0 plan:${PLAN_SHA} docs/PLAN_RAW_TARGET.md`,
      verdict: { reviewer: "rn-plan-raw", line: planPass, review_target: "refs/heads/integration/w1" },
      plan: "docs/PLAN_RAW_TARGET.md",
    },
    // Positive control: ordinary plan review PASS.
    {
      type: "done",
      ts: "2026-12-28T14:20:00Z",
      agent: "rn-dig-3",
      text: `PASS 0/0/0 plan:${PLAN_SHA} reviewer=Review - Gemini — docs/PLAN_ORDINARY.md`,
      verdict: { reviewer: "rn-plan-ord", profile: "Review - Gemini", line: planPass },
      plan: "docs/PLAN_ORDINARY.md",
    },
  ];
  writeFileSync(path.join(sqDir, "log.jsonl"), logEntries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");

  const prevHome = process.env.VIBESQUAD_HOME;
  const prevTeams = process.env.VIBESQUAD_TEAMS_PATH;
  process.env.VIBESQUAD_HOME = home;
  process.env.VIBESQUAD_TEAMS_PATH = path.join(home, "teams.json");
  try {
    const digest = await buildReturnDigest({
      since,
      project: "sq",
      rootDir: home,
      homeDir: home,
      backend: { listAgents: async () => [] },
      now,
    });
    const plans = digest.projects[0].changes.map((c) => c.plan);
    assert.deepEqual(plans, ["docs/PLAN_ORDINARY.md"], "return-digest must exclude target-scoped plan entries and preserve ordinary plan PASS");
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevTeams === undefined) delete process.env.VIBESQUAD_TEAMS_PATH; else process.env.VIBESQUAD_TEAMS_PATH = prevTeams;
  }
});

test("W1 Hub1321 M3: earned-trust, shadow-trials, and shadow-review exclude target-scoped results while preserving ordinary trust", async () => {
  const dir = tmp("vs-w1-m3-");
  const home = path.join(dir, "home");
  const repo = path.join(dir, "DemoRepo");
  const agentsDir = path.join(home, "runner", "agents");
  mkdirSync(repo, { recursive: true });
  mkdirSync(agentsDir, { recursive: true });

  git(repo, ["init", "-q", "-b", "master"]);
  writeFileSync(path.join(repo, "server"), "placeholder");
  rmSync(path.join(repo, "server"));
  mkdirSync(path.join(repo, "server"), { recursive: true });
  writeFileSync(path.join(repo, "server", "mod.mjs"), "export const a = 1;\n");
  git(repo, ["add", "server/mod.mjs"]);
  git(repo, ["commit", "-q", "-m", "init"]);
  const base = git(repo, ["rev-parse", "HEAD"]);

  // Ordinary unit branch
  git(repo, ["checkout", "-q", "-b", "unit-m3-ord"]);
  writeFileSync(path.join(repo, "server", "mod.mjs"), "export const a = 2;\n");
  git(repo, ["add", "server/mod.mjs"]);
  git(repo, ["commit", "-q", "-m", "ord change"]);
  const ordTip = git(repo, ["rev-parse", "HEAD"]);

  // Target-only unit branch
  git(repo, ["checkout", "-q", "-b", "unit-m3-target", "master"]);
  writeFileSync(path.join(repo, "server", "mod.mjs"), "export const a = 3;\n");
  git(repo, ["add", "server/mod.mjs"]);
  git(repo, ["commit", "-q", "-m", "target change"]);
  const targetTip = git(repo, ["rev-parse", "HEAD"]);

  writeFileSync(
    path.join(home, "teams.json"),
    JSON.stringify({ teams: [{ id: "sq", name: "Sq", paths: [repo], lanes: [{ id: "vibesquad", paths: [repo] }] }] }),
  );

  const now = Date.now() - 10_000;
  const writeRun = (id, { ts, provider, model, profile, branch, labels = {}, output = "" }) => {
    const wtCwd = path.join(home, "worktrees", "DemoRepo", branch);
    const rows = [
      JSON.stringify({
        type: "created",
        ts,
        provider,
        model,
        cwd: wtCwd,
        meta: {
          title: profile,
          profile,
          role: "worker",
          team: "sq",
          lane: "vibesquad",
          labels: { role: "worker", profile, team: "sq", lane: "vibesquad", stakes: "normal", branch, ...labels },
        },
      }),
      ...(output ? [JSON.stringify({ type: "output", ts: ts + 100, text: output }), JSON.stringify({ type: "turn_done", ts: ts + 200, stopReason: "end_turn" })] : []),
    ];
    writeFileSync(path.join(agentsDir, `${id}.jsonl`), rows.join("\n") + "\n", "utf8");
  };

  // Ordinary writer + ordinary review + a target-scoped review on the same ordinary branch (must not pollute ordinary unit).
  writeRun("rn-m3-w-ord", { ts: now - 5000, provider: "claude", model: "claude-sonnet-4-6", profile: "Implement", branch: "unit-m3-ord" });
  writeRun("rn-m3-r-ord", {
    ts: now - 3000,
    provider: "gemini",
    model: "gemini-2.5-pro",
    profile: "Review - Gemini",
    branch: "unit-m3-ord",
    labels: { "vs.review-branch": "unit-m3-ord", "vs.review-base": base, "vs.review-tip": ordTip, "vs.review-writers": "claude" },
    output: `PASS 0/0/0 ${base}..${ordTip}`,
  });
  writeRun("rn-m3-r-ord-target", {
    ts: now - 2000,
    provider: "gemini",
    model: "gemini-2.5-pro",
    profile: "Review - Gemini",
    branch: "unit-m3-ord",
    labels: {
      "vs.review-branch": "unit-m3-ord",
      "vs.review-base": base,
      "vs.review-tip": ordTip,
      "vs.review-writers": "claude",
      "vs.review-target": "refs/heads/integration/w1",
    },
    output: `FAIL 1/0/0 ${base}..${ordTip}`,
  });

  // Target-only unit: writer + target-scoped review only (must never become eligible/clean).
  writeRun("rn-m3-w-t", { ts: now - 5000, provider: "claude", model: "claude-sonnet-4-6", profile: "Implement", branch: "unit-m3-target" });
  writeRun("rn-m3-r-t", {
    ts: now - 3000,
    provider: "gemini",
    model: "gemini-2.5-pro",
    profile: "Review - Gemini",
    branch: "unit-m3-target",
    labels: {
      "vs.review-branch": "unit-m3-target",
      "vs.review-base": base,
      "vs.review-tip": targetTip,
      "vs.review-writers": "claude",
      "vs.review-evidence": "target",
    },
    output: `PASS 0/0/0 ${base}..${targetTip}`,
  });

  const { readEarnedTrust } = await import("../server/earned-trust.mjs");
  const { readShadowTrials, scanShadowTrials } = await import("../server/shadow-trials.mjs");
  const { prepareShadow } = await import("../server/shadow-review.mjs");

  const snap = await readEarnedTrust(home, { fresh: true });
  const ordRec = snap.records.find((r) => r.branch === "unit-m3-ord");
  const targetRec = snap.records.find((r) => r.branch === "unit-m3-target");
  assert.ok(ordRec, "ordinary unit must be present in earned-trust");
  assert.equal(ordRec.eligible, true, `ordinary unit must stay eligible despite target-scoped review on branch: ${JSON.stringify(ordRec)}`);
  assert.equal(ordRec.clean, true);
  assert.ok(targetRec, "target-only writer unit may appear as unreviewed");
  assert.equal(targetRec.eligible, false, "target-scoped review must never earn trust eligibility");
  assert.equal(targetRec.clean, false);
  assert.equal(targetRec.reviewerId, null);

  // shadow-review prepareShadow must refuse a target-scoped runner log directly.
  const prepTarget = await prepareShadow(home, {
    repo,
    tip: targetTip,
    reviewerId: "rn-m3-r-t",
    reviewerFamily: "gemini",
    writerFamilies: ["claude"],
    stakes: "normal",
    verdict: "PASS",
    high: 0,
  });
  assert.deepEqual(prepTarget, { reason: "review-evidence" }, "prepareShadow must reject target-scoped runner logs");

  // shadow-trials scanShadowTrials must fail closed if an injected snapshot marks a target-scoped record eligible.
  let preparedCount = 0;
  const groupId = "grp-m3";
  const baseTs = Date.parse("2026-12-28T10:00:00Z");
  const mkEligibleRow = (i, extra = {}) => ({
    unitId: `u-${i}`,
    groupId,
    repo: "DemoRepo",
    area: "server",
    stakes: "normal",
    writerLine: "claude:sonnet-4-6",
    writerFamilies: ["claude"],
    branch: `unit-${i}`,
    tip: `${i.toString(16).padStart(40, "a")}`,
    reviewerId: `rn-rev-${i}`,
    reviewerFamily: "gemini",
    firstAt: new Date(baseTs + i * 60_000).toISOString(),
    verdict: "PASS",
    high: 0,
    eligible: true,
    clean: true,
    excludedReasons: [],
    bugIds: [],
    ...extra,
  });
  const poisonedSnapshot = {
    version: 1,
    asOf: new Date(baseTs + 20 * 60_000).toISOString(),
    threshold: 10,
    groups: [{
      groupId,
      repo: "DemoRepo",
      area: "server",
      stakes: "normal",
      writerLine: "claude:sonnet-4-6",
      eligible: true,
      qualified: true,
      streak: 10,
      blockedReasons: [],
      triggerUnitId: "u-9",
      qualifiedAt: new Date(baseTs + 9 * 60_000).toISOString(),
    }],
    records: Array.from({ length: 10 }, (_, i) => mkEligibleRow(i, i === 9 ? { reviewTarget: "refs/heads/integration/w1" } : {})),
  };
  await scanShadowTrials(home, {
    read: async () => poisonedSnapshot,
    prepare: async () => { preparedCount++; return { reason: "no-candidate" }; },
  });
  assert.equal(preparedCount, 0, "scanShadowTrials must not prepare trials from target-scoped records");
  assert.deepEqual(readShadowTrials(home).trials, {}, "scanShadowTrials must not start a trial when snapshot contains eligible target-scoped record");
});

// ---- 15. Hub-wave-3795-scope H1/H2/M1/M2/M3 hermetic regression controls ----

test("3795-scope H1: inline completion and recovery sweep verify replacement ancestry before attesting to Squad log, while ordinary failover chains attest", async () => {
  const dir = tmp("vs-3795-h1-");
  const home = path.join(dir, "home");
  const repo = path.join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  mkdirSync(path.join(home, "teams", "sq"), { recursive: true });
  writeFileSync(
    path.join(home, "teams.json"),
    JSON.stringify({ teams: [{ id: "sq", name: "Sq", paths: [repo], lanes: [{ id: "vibesquad" }] }] }),
  );
  const { createPlugin } = await import("../server/hooks/agent-duties.ts");
  const { readRecordedVerdicts } = await import("../server/push-guard.mjs");

  const tipScoped = "a1".repeat(20);
  const tipMissing = "b2".repeat(20);
  const tipOrd = "c3".repeat(20);
  const tipRecScoped = "d4".repeat(20);
  const tipRecOrd = "e5".repeat(20);
  const now = Date.now();
  const recentIso = new Date(now - 10 * 60_000).toISOString();

  const agents = new Map();
  const timelines = new Map();
  const add = (id, labels, text, opts = {}) => {
    const fullLabels = {
      role: opts.role ?? "worker",
      team: "sq",
      lane: "vibesquad",
      profile: opts.profile ?? "Review - Gemini",
      stakes: "normal",
      ...labels,
    };
    agents.set(id, {
      id,
      title: opts.title ?? "Review - Gemini",
      profile: opts.profile ?? "Review - Gemini",
      role: opts.role ?? "worker",
      provider: opts.provider ?? "gemini",
      model: opts.model ?? "gemini-2.5-pro",
      status: opts.status ?? "idle",
      cwd: repo,
      createdAt: opts.createdAt ?? recentIso,
      updatedAt: opts.updatedAt ?? recentIso,
      lastProgressAt: opts.lastProgressAt ?? recentIso,
      archivedAt: opts.archived ? recentIso : null,
      labels: fullLabels,
      chainProvenance: cleanChainProvenance(fullLabels),
    });
    timelines.set(id, {
      entries: text
        ? [{ item: { type: "user_message", text: "review" } }, { item: { type: "assistant_message", text }, turnEnd: true }]
        : [{ item: { type: "user_message", text: "review" } }],
    });
  };

  // Live lead so recovery sweep delivers/logs completed workers.
  add("rn-lead", { role: "lead", profile: "Lead" }, "", { title: "Lead", profile: "Lead", role: "lead", status: "idle" });

  // Inline completion cases:
  add("rn-h1-in-sc-anc", { "vs.review-target": "refs/heads/integration/w1", respawnedAs: "rn-h1-in-sc-succ" }, "", { archived: true });
  add("rn-h1-in-sc-succ", { respawnOf: "rn-h1-in-sc-anc" }, `PASS 0/0/0 ${tipScoped.slice(0, 12)}\nScoped successor.`);
  add("rn-h1-in-miss", { respawnOf: "rn-h1-does-not-exist" }, `PASS 0/0/0 ${tipMissing.slice(0, 12)}\nMissing ancestor.`);
  add("rn-h1-in-ord-anc", { respawnedAs: "rn-h1-in-ord-succ" }, "", { archived: true });
  add("rn-h1-in-ord-succ", { respawnOf: "rn-h1-in-ord-anc" }, `PASS 0/0/0 ${tipOrd.slice(0, 12)}\nOrdinary failover.`);

  // Recovery sweep cases (finished workers with no [done] entry yet):
  add("rn-h1-rec-sc-anc", { "vs.review-target": "refs/heads/integration/w1", respawnedAs: "rn-h1-rec-sc-succ" }, "", { archived: true });
  add("rn-h1-rec-sc-succ", { respawnOf: "rn-h1-rec-sc-anc" }, `PASS 0/0/0 ${tipRecScoped.slice(0, 12)}\nRecovered scoped.`);
  add("rn-h1-rec-ord-anc", { respawnedAs: "rn-h1-rec-ord-succ" }, "", { archived: true });
  add("rn-h1-rec-ord-succ", { respawnOf: "rn-h1-rec-ord-anc" }, `PASS 0/0/0 ${tipRecOrd.slice(0, 12)}\nRecovered ordinary.`);

  const handlers = new Map();
  const paseo = {
    before() {},
    after() {},
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(fn);
    },
    agents: {
      list: async () => ({ entries: [...agents.values()].filter((a) => !a.archivedAt).map((agent) => ({ agent })) }),
      ref: (id) => ({
        refresh: async () => ({ agent: agents.get(id) ?? null }),
        send: async () => {},
        archive: async () => {},
        timeline: { refetch: async () => timelines.get(id) ?? { entries: [] } },
      }),
    },
  };

  const prevHome = process.env.VIBESQUAD_HOME;
  const prevTeams = process.env.VIBESQUAD_TEAMS_PATH;
  process.env.VIBESQUAD_HOME = home;
  process.env.VIBESQUAD_TEAMS_PATH = path.join(home, "teams.json");
  let dispose;
  try {
    const plugin = createPlugin({
      startWatcher: false,
      startIdleSweep: false,
      homeDir: () => home,
      readTeams: () => [{ id: "sq", name: "Sq", paths: [repo], lanes: [{ id: "vibesquad" }] }],
      spawnDigest: async () => {},
      send: async () => {},
      archive: async () => {},
      setLabels: async () => {},
    });
    dispose = plugin(paseo);

    // 1. Trigger inline completion (agent.turn_ended) for the three inline reviewers.
    for (const id of ["rn-h1-in-sc-succ", "rn-h1-in-miss", "rn-h1-in-ord-succ"]) {
      const a = agents.get(id);
      for (const fn of handlers.get("agent.turn_ended") ?? []) {
        await fn({ agent: a, turnId: `t-${id}`, outcome: { kind: "completed" } }, { paseo });
      }
    }
    await new Promise((r) => setTimeout(r, 50));

    // 2. Trigger recovery sweep for the two recovered reviewers.
    await dispose.sweepDoneWorkersReport({ apply: true, now });

    const logLines = readFileSync(path.join(home, "teams", "sq", "log.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const doneFor = (id) => logLines.find((e) => e.type === "done" && e.agent === id);

    // Inline scoped successor: isolated text, NO structured verdict.
    const inSc = doneFor("rn-h1-in-sc-succ");
    assert.ok(inSc, "inline scoped successor logs a done entry");
    assert.equal(inSc.verdict, undefined, "inline scoped successor must not write structured verdict");
    assert.match(inSc.text, /^TARGET-SCOPED \(isolated review\):/, "inline scoped successor must emit TARGET-SCOPED text");

    // Inline missing ancestor: UNVERIFIED text, NO structured verdict.
    const inMiss = doneFor("rn-h1-in-miss");
    assert.ok(inMiss, "inline missing-ancestor successor logs a done entry");
    assert.equal(inMiss.verdict, undefined, "inline unverified-chain successor must not write structured verdict");
    assert.match(inMiss.text, /^UNVERIFIED \(unverified reviewer chain - incomplete\):/);

    // Inline ordinary failover successor: structured verdict written!
    const inOrd = doneFor("rn-h1-in-ord-succ");
    assert.ok(inOrd, "inline ordinary failover successor logs a done entry");
    assert.equal(inOrd.verdict?.reviewer, "rn-h1-in-ord-succ", "ordinary failover successor must write structured verdict");

    // Recovery scoped successor: isolated text, NO structured verdict.
    const recSc = doneFor("rn-h1-rec-sc-succ");
    assert.ok(recSc, "recovery scoped successor logs a done entry");
    assert.equal(recSc.verdict, undefined, "recovery scoped successor must not write structured verdict");
    assert.match(recSc.text, /^TARGET-SCOPED \(isolated review\):/);

    // Recovery ordinary failover successor: structured verdict written!
    const recOrd = doneFor("rn-h1-rec-ord-succ");
    assert.ok(recOrd, "recovery ordinary failover successor logs a done entry");
    assert.equal(recOrd.verdict?.reviewer, "rn-h1-rec-ord-succ", "recovery ordinary failover successor must write structured verdict");

    // Ordinary push guard (readRecordedVerdicts over Squad log) sees ONLY the two ordinary tips.
    const allTips = [tipScoped, tipMissing, tipOrd, tipRecScoped, tipRecOrd];
    const resolve = (h) => allTips.find((t) => t.startsWith(h)) ?? null;
    const recorded = readRecordedVerdicts({ tips: allTips, home, squads: ["sq"], resolve });
    assert.equal(recorded(tipScoped), null, "push guard must not attest inline scoped successor");
    assert.equal(recorded(tipMissing), null, "push guard must not attest inline missing-ancestor successor");
    assert.equal(recorded(tipRecScoped), null, "push guard must not attest recovery scoped successor");
    assert.equal(recorded(tipOrd)?.verdict, "PASS", "push guard must attest inline ordinary failover successor");
    assert.equal(recorded(tipRecOrd)?.verdict, "PASS", "push guard must attest recovery ordinary failover successor");
  } finally {
    try { dispose?.(); } catch {}
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevTeams === undefined) delete process.env.VIBESQUAD_TEAMS_PATH; else process.env.VIBESQUAD_TEAMS_PATH = prevTeams;
  }
});

test("3795-scope H2: respawn link protection, runner-owned provenance verification, and bidirectional corroboration", async () => {
  const { protectedMetaIn } = await import("../runner/runner.mjs");
  const { foldEvent, newFold } = await import("../runner/fold-index.mjs");
  const { feedFoldLine, finishFold, newFoldState } = await import("../server/backend/runner-backend.mjs");
  const { readRunnerVerdicts } = await import("../server/push-guard.mjs");
  const { commandVerdict } = await import("../cli/vs.mjs");

  // 1. 3795 r3 protection: agent metadata updates to respawnOf / respawnedAs are refused.
  assert.deepEqual(protectedMetaIn({ labels: { respawnOf: "" } }), ["labels.respawnOf"]);
  assert.deepEqual(protectedMetaIn({ labels: { respawnedAs: "rn-other" } }), ["labels.respawnedAs"]);

  // 2. Runner-owned fold provenance detects cleared/mutated respawnOf, mutated respawnedAs, and cleared target stamps.
  const dir = tmp("vs-3795-h2-");
  const home = path.join(dir, "home");
  const repo = path.join(dir, "repo");
  const agentsDir = path.join(home, "runner", "agents");
  const archiveDir = path.join(home, "runner", "agents-archive");
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(archiveDir, { recursive: true });
  mkdirSync(repo, { recursive: true });
  const tip = "f6".repeat(20);
  const now = Date.now();
  const mkEvents = (labels, text, extraEvents = []) => [
    {
      type: "created",
      ts: now - 5000,
      provider: "gemini",
      model: "gemini-2.5-pro",
      cwd: repo,
      meta: {
        title: "Review - Gemini",
        profile: "Review - Gemini",
        role: "worker",
        team: labels.team ?? "sq",
        lane: labels.lane ?? "vibesquad",
        labels: { role: "worker", profile: "Review - Gemini", team: "sq", lane: "vibesquad", stakes: "normal", ...labels },
      },
    },
    ...extraEvents,
    { type: "input", ts: now - 4000, text: "review" },
    ...(text ? [{ type: "output", ts: now - 1000, text }] : []),
    { type: "turn_done", ts: now - 500, stopReason: "end_turn" },
  ];
  const writeLog = (subDir, id, events) => {
    writeFileSync(path.join(subDir, `${id}.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  };

  // Case A: scoped successor whose respawnOf was cleared by a later meta event.
  const clearedEvents = mkEvents(
    { respawnOf: "rn-h2-scoped-anc" },
    `PASS 0/0/0 ${tip.slice(0, 12)}`,
    [{ type: "meta", ts: now - 4500, patch: { labels: { respawnOf: "" } } }],
  );
  writeLog(archiveDir, "rn-h2-scoped-anc", mkEvents({ "vs.review-target": "refs/heads/integration/w1" }, ""));
  writeLog(agentsDir, "rn-h2-cleared", clearedEvents);

  // Verify both runner foldEvent and runner-backend feedFoldLine track respawnOfMutated.
  const runnerFold = newFold();
  for (const e of clearedEvents) foldEvent(runnerFold, e);
  assert.equal(runnerFold.chainProvenance.respawnOfMutated, true, "runner foldEvent must flag mutated respawnOf");
  assert.equal(runnerFold.chainProvenance.createdRespawnOf, "rn-h2-scoped-anc");

  const rbFold = newFoldState();
  for (const e of clearedEvents) feedFoldLine(rbFold, JSON.stringify(e));
  const rbAgent = finishFold("rn-h2-cleared", rbFold, path.join(home, "runner"), process.env, null);
  assert.equal(rbAgent.chainProvenance.respawnOfMutated, true, "runner-backend fold must flag mutated respawnOf");
  const scCleared = await verifyReviewerChainScope({ id: "rn-h2-cleared", agent: rbAgent });
  assert.equal(scCleared.ok, false);
  assert.equal(scCleared.reason, "ambiguous");

  // Case B: target stamp cleared by a later meta event -> sticky targetStampSeen still flags target-scoped.
  const clearedTargetEvents = mkEvents(
    { "vs.review-target": "refs/heads/integration/w1" },
    `PASS 0/0/0 ${tip.slice(0, 12)}`,
    [{ type: "meta", ts: now - 4500, patch: { labels: { "vs.review-target": "" } } }],
  );
  writeLog(agentsDir, "rn-h2-cleared-target", clearedTargetEvents);

  // Case C: cross-team respawnOf link fails closed.
  writeLog(archiveDir, "rn-h2-other-team", mkEvents({ team: "other-sq", lane: "vibesquad" }, ""));
  writeLog(agentsDir, "rn-h2-cross-team", mkEvents({ respawnOf: "rn-h2-other-team" }, `PASS 0/0/0 ${tip.slice(0, 12)}`));

  // Case D: mutated respawnedAs (repointed from one successor to another).
  writeLog(archiveDir, "rn-h2-mut-anc", mkEvents({}, "", [
    { type: "meta", ts: now - 4800, patch: { labels: { respawnedAs: "rn-h2-first" } } },
    { type: "meta", ts: now - 4700, patch: { labels: { respawnedAs: "rn-h2-mut-leaf" } } },
  ]));
  writeLog(agentsDir, "rn-h2-mut-leaf", mkEvents({ respawnOf: "rn-h2-mut-anc" }, `PASS 0/0/0 ${tip.slice(0, 12)}`));

  const resolve = (h) => (tip.startsWith(h) ? tip : null);
  const badVerdicts = await readRunnerVerdicts({
    tips: [tip],
    home,
    squads: ["sq"],
    resolve,
    tipTime: () => now - 10_000,
  });
  assert.equal(badVerdicts.get(tip), undefined, "mutated respawnOf, cleared target stamp, cross-team link, and mutated respawnedAs must not attest");

  // Case E: uncorroborated respawnedAs in `vs verdict` fails closed (A.respawnedAs = B, but B has no respawnOf = A).
  const cliRepo = path.join(dir, "cli-repo");
  mkdirSync(cliRepo, { recursive: true });
  git(cliRepo, ["init", "-q", "-b", "master"]);
  git(cliRepo, ["config", "user.email", "t@example.com"]);
  git(cliRepo, ["config", "user.name", "T"]);
  writeFileSync(path.join(cliRepo, "a.txt"), "one\n");
  git(cliRepo, ["add", "a.txt"]);
  git(cliRepo, ["commit", "-q", "-m", "init"]);
  const cliTip = git(cliRepo, ["rev-parse", "HEAD"]);
  const cliAgents = new Map([
    ["rn-h2-uncorr-a", makeReviewer({ respawnedAs: "rn-h2-uncorr-b" }, { id: "rn-h2-uncorr-a" })],
    ["rn-h2-uncorr-b", makeReviewer({}, { id: "rn-h2-uncorr-b" })],
  ]);
  const cliTimelines = new Map([
    ["rn-h2-uncorr-a", { entries: [{ item: { type: "user_message", text: "review" } }] }],
    ["rn-h2-uncorr-b", { entries: [{ item: { type: "user_message", text: "review" } }, { item: { type: "assistant_message", text: `PASS 0/0/0 ${cliTip.slice(0, 12)}` } }] }],
  ]);
  const cliBackend = {
    fetchAgent: async (id) => ({ agent: cliAgents.get(id) ?? null }),
    fetchAgentTimeline: async (id) => cliTimelines.get(id) ?? { entries: [] },
  };
  let cliErr = "";
  const cliCode = await commandVerdict(
    { _: ["rn-h2-uncorr-a"], branch: "master", cwd: cliRepo },
    () => ({ withBackend: (_o, fn) => fn(cliBackend) }),
    { out: () => {}, err: (s) => { cliErr += s; } },
  );
  assert.equal(cliCode, 3, "uncorroborated respawnedAs must be refused by vs verdict");
  assert.match(cliErr, /unverified reviewer chain \(ambiguous\)/);

  // Positive control: legitimate ordinary failover (created with respawnOf, single meta setting respawnedAs, same team/lane) attests PASS.
  const tipOk = "19".repeat(20);
  writeLog(archiveDir, "rn-h2-ok-anc", mkEvents({}, "", [
    { type: "meta", ts: now - 4800, patch: { labels: { respawnedAs: "rn-h2-ok-leaf" } } },
  ]));
  writeLog(agentsDir, "rn-h2-ok-leaf", mkEvents({ respawnOf: "rn-h2-ok-anc" }, `PASS 0/0/0 ${tipOk.slice(0, 12)}`));
  const okVerdicts = await readRunnerVerdicts({
    tips: [tipOk],
    home,
    squads: ["sq"],
    resolve: (h) => (tipOk.startsWith(h) ? tipOk : null),
    tipTime: () => now - 10_000,
  });
  assert.equal(okVerdicts.get(tipOk)?.verdict, "PASS", "ordinary failover chain with valid provenance must still attest PASS");
});

test("3795-scope M1: directly stamped inline digest emits TARGET-SCOPED and Return Digest rejects unattested reviewer PASS text", async () => {
  const { formatInlineDigest } = await import("../server/hooks/agent-duties.ts");
  const { buildReturnDigest } = await import("../server/return-digest.mjs");

  const tip = "77".repeat(20);
  const directTargetWorker = makeReviewer({ "vs.review-target": "refs/heads/integration/w1" }, { id: "rn-m1-direct" });
  const ordWorker = makeReviewer({}, { id: "rn-m1-ord" });

  const directText = formatInlineDigest(`PASS 0/0/0 ${tip.slice(0, 12)}\nAll checks clean.`, directTargetWorker, { includeFindings: true });
  assert.match(directText, /^TARGET-SCOPED \(isolated review\):/, "directly target-stamped reviewer must not get plain PASS text");
  assert.doesNotMatch(directText, /^PASS\b/, "directly target-stamped reviewer digest must not start with PASS");

  const unverifiedText = formatInlineDigest(`PASS 0/0/0 ${tip.slice(0, 12)}`, ordWorker, {
    includeFindings: true,
    chainScope: { ok: false, reason: "incomplete", detail: "missing ancestor" },
  });
  assert.match(unverifiedText, /^UNVERIFIED \(unverified reviewer chain - incomplete\):/);

  const ordText = formatInlineDigest(`PASS 0/0/0 ${tip.slice(0, 12)}`, ordWorker, {
    includeFindings: true,
    chainScope: { ok: true, reason: "ordinary" },
  });
  assert.match(ordText, /^PASS 0\/0\/0 /, "ordinary reviewer inline digest must preserve PASS format");

  // Return Digest must reject unattested reviewer PASS text while preserving non-reviewer PASS and attested reviewer PASS.
  const dir = tmp("vs-3795-m1-");
  const home = path.join(dir, "home");
  const sqDir = path.join(home, "teams", "sq");
  mkdirSync(sqDir, { recursive: true });
  writeFileSync(path.join(home, "teams.json"), JSON.stringify({ teams: [{ id: "sq", name: "Sq", lanes: [{ id: "vibesquad" }] }] }));
  const now = Date.parse("2026-12-28T15:00:00Z");
  const since = "2026-12-28T14:00:00Z";
  const entries = [
    // Unattested reviewer PASS text (no verdict field) -> MUST BE EXCLUDED.
    {
      type: "done",
      ts: "2026-12-28T14:05:00Z",
      agent: "rn-m1-unattested",
      text: `PASS 0/0/0 ${tip.slice(0, 12)} (reviewer=Review - Gemini) — docs/PLAN_UNATTESTED.md`,
      plan: "docs/PLAN_UNATTESTED.md",
    },
    // Non-reviewer worker PASS text (no verdict field) -> MUST BE INCLUDED.
    {
      type: "done",
      ts: "2026-12-28T14:10:00Z",
      agent: "rn-m1-worker",
      text: "PASS: implemented feature for docs/PLAN_WORKER.md",
      plan: "docs/PLAN_WORKER.md",
    },
    // Ordinary attested reviewer PASS -> MUST BE INCLUDED.
    {
      type: "done",
      ts: "2026-12-28T14:15:00Z",
      agent: "rn-m1-attested",
      text: `PASS 0/0/0 ${tip.slice(0, 12)} (reviewer=Review - Gemini) — docs/PLAN_ATTESTED.md`,
      verdict: { reviewer: "rn-m1-attested", profile: "Review - Gemini", line: `PASS 0/0/0 ${tip.slice(0, 12)}` },
      plan: "docs/PLAN_ATTESTED.md",
    },
  ];
  writeFileSync(path.join(sqDir, "log.jsonl"), entries.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevTeams = process.env.VIBESQUAD_TEAMS_PATH;
  process.env.VIBESQUAD_HOME = home;
  process.env.VIBESQUAD_TEAMS_PATH = path.join(home, "teams.json");
  try {
    const digest = await buildReturnDigest({ since, project: "sq", rootDir: home, homeDir: home, backend: { listAgents: async () => [] }, now });
    const plans = digest.projects[0].changes.map((c) => c.plan).sort();
    assert.deepEqual(plans, ["docs/PLAN_ATTESTED.md", "docs/PLAN_WORKER.md"]);
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevTeams === undefined) delete process.env.VIBESQUAD_TEAMS_PATH; else process.env.VIBESQUAD_TEAMS_PATH = prevTeams;
  }
});

test("3795-scope M2: offline readRunnerVerdicts rejects malformed reviewer logs and refuses archive fallback after live ancestor read error", async () => {
  const { readRunnerVerdicts } = await import("../server/push-guard.mjs");
  const dir = tmp("vs-3795-m2-");
  const home = path.join(dir, "home");
  const repo = path.join(dir, "repo");
  const agentsDir = path.join(home, "runner", "agents");
  const archiveDir = path.join(home, "runner", "agents-archive");
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(archiveDir, { recursive: true });
  mkdirSync(repo, { recursive: true });

  const tipBadLeaf = "88".repeat(20);
  const tipReadErr = "99".repeat(20);
  const tipArchOk = "aa".repeat(20);
  const now = Date.now();
  const mkLog = (labels, text, corrupt = false) => {
    const { respawnedAs, ...createdLabels } = labels ?? {};
    return [
      JSON.stringify({
        type: "created",
        ts: now - 5000,
        provider: "gemini",
        model: "gemini-2.5-pro",
        cwd: repo,
        meta: {
          title: "Review - Gemini",
          profile: "Review - Gemini",
          role: "worker",
          team: labels.team ?? "sq",
          lane: labels.lane ?? "vibesquad",
          labels: { role: "worker", profile: "Review - Gemini", team: "sq", lane: "vibesquad", stakes: "normal", ...createdLabels },
        },
      }),
      ...(respawnedAs !== undefined ? [JSON.stringify({ type: "meta", ts: now - 4500, patch: { labels: { respawnedAs } } })] : []),
      JSON.stringify({ type: "input", ts: now - 4000, text: "review" }),
      ...(text ? [JSON.stringify({ type: "output", ts: now - 1000, text })] : []),
      JSON.stringify({ type: "turn_done", ts: now - 500, stopReason: "end_turn" }),
      ...(corrupt ? ["{malformed-json-line"] : []),
    ].join("\n") + "\n";
  };

  // 1. Malformed reviewer leaf log -> must NOT attest.
  writeFileSync(path.join(agentsDir, "rn-m2-bad-leaf.jsonl"), mkLog({}, `PASS 0/0/0 ${tipBadLeaf.slice(0, 12)}`, true));

  // 2. Live ancestor read error (EISDIR on live path) with clean archived copy -> must NOT fall back to archive.
  mkdirSync(path.join(agentsDir, "rn-m2-eisdir-anc.jsonl"));
  writeFileSync(path.join(archiveDir, "rn-m2-eisdir-anc.jsonl"), mkLog({ respawnedAs: "rn-m2-eisdir-leaf" }, ""));
  writeFileSync(path.join(agentsDir, "rn-m2-eisdir-leaf.jsonl"), mkLog({ respawnOf: "rn-m2-eisdir-anc" }, `PASS 0/0/0 ${tipReadErr.slice(0, 12)}`));

  // 3. Positive control: live ancestor absent (ENOENT) and archived copy clean -> DOES fall back to archive and attest PASS.
  writeFileSync(path.join(archiveDir, "rn-m2-ok-anc.jsonl"), mkLog({ respawnedAs: "rn-m2-ok-leaf" }, ""));
  writeFileSync(path.join(agentsDir, "rn-m2-ok-leaf.jsonl"), mkLog({ respawnOf: "rn-m2-ok-anc" }, `PASS 0/0/0 ${tipArchOk.slice(0, 12)}`));

  const allTips = [tipBadLeaf, tipReadErr, tipArchOk];
  const res = await readRunnerVerdicts({
    tips: allTips,
    home,
    squads: ["sq"],
    resolve: (h) => allTips.find((t) => t.startsWith(h)) ?? null,
    tipTime: () => now - 10_000,
  });
  assert.equal(res.get(tipBadLeaf), undefined, "malformed reviewer log must not attest");
  assert.equal(res.get(tipReadErr), undefined, "live ancestor non-ENOENT read error must not fall back to archive");
  assert.equal(res.get(tipArchOk)?.verdict, "PASS", "ordinary ENOENT archive fallback must still attest PASS");
});

test("3795-scope M3: Floor, earned-trust, and shadow-review enforce ancestor chain scope while preserving ordinary failover chains", async () => {
  // 1. Floor: indexReviewEvidence excludes scoped successors while keeping ordinary failover successors.
  const { indexReviewEvidence } = await import("../src/floorLogic.ts");
  const tip = "bb".repeat(20);
  const mkMember = (id, labels, status = "idle") => ({
    agentType: "review",
    agent: {
      id,
      title: "Review - Gemini",
      status,
      createdAt: "2026-12-28T14:00:00Z",
      labels: { role: "worker", profile: "Review - Gemini", team: "sq", lane: "vibesquad", ...labels },
    },
  });
  const scopedAnc = mkMember("rn-fl-sc-anc", { "vs.review-target": "refs/heads/integration/w1", "vs.review-branch": "unit-fl-a", respawnedAs: "rn-fl-sc-succ" });
  const scopedSucc = mkMember("rn-fl-sc-succ", { respawnOf: "rn-fl-sc-anc", "vs.review-branch": "unit-fl-a" }, "error");
  const ordAnc = mkMember("rn-fl-ord-anc", { "vs.review-branch": "unit-fl-b", respawnedAs: "rn-fl-ord-succ" });
  const ordSucc = mkMember("rn-fl-ord-succ", { respawnOf: "rn-fl-ord-anc", "vs.review-branch": "unit-fl-b" }, "idle");

  const idx = indexReviewEvidence({
    matchedWorks: [],
    allMembers: [scopedAnc, scopedSucc, ordAnc, ordSucc],
    reviewVerdicts: {
      "rn-fl-sc-succ": { line: `PASS 0/0/0 ${tip.slice(0, 12)}`, branch: "unit-fl-a", profile: "Review - Gemini", at: 100 },
      "rn-fl-ord-succ": { line: `PASS 0/0/0 ${tip.slice(0, 12)}`, branch: "unit-fl-b", profile: "Review - Gemini", at: 100 },
    },
  });
  assert.equal(idx.byBranch.get("unit-fl-a"), undefined, "Floor must exclude scoped successor from branch evidence");
  assert.equal(idx.byBranch.get("unit-fl-b")?.[0]?.verdict, "pass", "Floor must preserve ordinary failover successor PASS");

  // 2. Earned-trust + shadow-review: scoped successor excluded, ordinary failover successor preserved.
  const dir = tmp("vs-3795-m3-");
  const home = path.join(dir, "home");
  const repo = path.join(dir, "DemoRepo");
  const agentsDir = path.join(home, "runner", "agents");
  const archiveDir = path.join(home, "runner", "agents-archive");
  mkdirSync(repo, { recursive: true });
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(archiveDir, { recursive: true });
  git(repo, ["init", "-q", "-b", "master"]);
  git(repo, ["config", "user.email", "t@example.com"]);
  git(repo, ["config", "user.name", "T"]);
  writeFileSync(path.join(repo, "server.mjs"), "export const x = 1;\n");
  git(repo, ["add", "server.mjs"]);
  git(repo, ["commit", "-q", "-m", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "-q", "-b", "unit-m3-ord-chain"]);
  writeFileSync(path.join(repo, "server.mjs"), "export const x = 2;\n");
  git(repo, ["add", "server.mjs"]);
  git(repo, ["commit", "-q", "-m", "ord change"]);
  const ordTip = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "-q", "master"]);
  git(repo, ["checkout", "-q", "-b", "unit-m3-sc-chain"]);
  writeFileSync(path.join(repo, "server.mjs"), "export const x = 3;\n");
  git(repo, ["add", "server.mjs"]);
  git(repo, ["commit", "-q", "-m", "scoped change"]);
  const scTip = git(repo, ["rev-parse", "HEAD"]);

  writeFileSync(path.join(home, "teams.json"), JSON.stringify({ teams: [{ id: "sq", name: "Sq", paths: [repo], lanes: [{ id: "vibesquad" }] }] }));
  const t0 = Date.parse("2026-12-28T10:00:00Z");
  const writeRun = (destDir, id, provider, model, labels, reply, tsOffset) => {
    const { respawnedAs, ...createdLabels } = labels ?? {};
    const rows = [
      JSON.stringify({
        type: "created",
        ts: t0 + tsOffset,
        provider,
        model,
        cwd: repo,
        meta: {
          title: labels.profile ?? "Implement",
          profile: labels.profile ?? "Implement",
          role: "worker",
          team: "sq",
          lane: "vibesquad",
          labels: { role: "worker", team: "sq", lane: "vibesquad", stakes: "normal", ...createdLabels },
        },
      }),
      ...(respawnedAs !== undefined ? [JSON.stringify({ type: "meta", ts: t0 + tsOffset + 50, patch: { labels: { respawnedAs } } })] : []),
      JSON.stringify({ type: "input", ts: t0 + tsOffset + 100, text: "work" }),
      ...(reply ? [JSON.stringify({ type: "output", ts: t0 + tsOffset + 200, text: reply })] : []),
      JSON.stringify({ type: "turn_done", ts: t0 + tsOffset + 300, stopReason: "end_turn" }),
    ];
    writeFileSync(path.join(destDir, `${id}.jsonl`), rows.join("\n") + "\n", "utf8");
  };

  // Ordinary failover review chain on unit-m3-ord-chain (predecessor had no branch stamp, successor carries the branch stamp):
  writeRun(agentsDir, "rn-m3c-w-ord", "claude", "claude-sonnet-4-6", { profile: "Implement", branch: "unit-m3-ord-chain" }, "done", 0);
  writeRun(archiveDir, "rn-m3c-r-ord-anc", "gemini", "gemini-2.5-pro", {
    profile: "Review - Gemini",
    respawnedAs: "rn-m3c-r-ord-succ",
  }, "", 1000);
  writeRun(agentsDir, "rn-m3c-r-ord-succ", "gemini", "gemini-2.5-pro", {
    profile: "Review - Gemini",
    "vs.review-branch": "unit-m3-ord-chain",
    "vs.review-base": base,
    "vs.review-tip": ordTip,
    "vs.review-writers": "claude",
    respawnOf: "rn-m3c-r-ord-anc",
  }, `PASS 0/0/0 ${base.slice(0, 12)}..${ordTip.slice(0, 12)}`, 2000);

  // Target-scoped failover review chain on unit-m3-sc-chain (ancestor is target-stamped, successor is unstamped):
  writeRun(agentsDir, "rn-m3c-w-sc", "claude", "claude-sonnet-4-6", { profile: "Implement", branch: "unit-m3-sc-chain" }, "done", 3000);
  writeRun(archiveDir, "rn-m3c-r-sc-anc", "gemini", "gemini-2.5-pro", {
    profile: "Review - Gemini",
    "vs.review-branch": "unit-m3-sc-chain",
    "vs.review-base": base,
    "vs.review-tip": scTip,
    "vs.review-writers": "claude",
    "vs.review-target": "refs/heads/integration/w1",
    respawnedAs: "rn-m3c-r-sc-succ",
  }, "", 4000);
  writeRun(agentsDir, "rn-m3c-r-sc-succ", "gemini", "gemini-2.5-pro", {
    profile: "Review - Gemini",
    "vs.review-branch": "unit-m3-sc-chain",
    "vs.review-base": base,
    "vs.review-tip": scTip,
    "vs.review-writers": "claude",
    respawnOf: "rn-m3c-r-sc-anc",
  }, `PASS 0/0/0 ${base.slice(0, 12)}..${scTip.slice(0, 12)}`, 5000);

  const { readEarnedTrust } = await import("../server/earned-trust.mjs");
  const { prepareShadow } = await import("../server/shadow-review.mjs");

  const snap = await readEarnedTrust(home, { fresh: true });
  const ordRec = snap.records.find((r) => r.branch === "unit-m3-ord-chain");
  const scRec = snap.records.find((r) => r.branch === "unit-m3-sc-chain");
  assert.ok(ordRec, "earned-trust must include ordinary failover review chain");
  assert.equal(ordRec.clean, true, `ordinary failover review chain must stay clean: ${JSON.stringify(ordRec)}`);
  assert.equal(ordRec.reviewerId, "rn-m3c-r-ord-succ");
  assert.ok(scRec, "scoped writer unit may appear as unreviewed");
  assert.equal(scRec.eligible, false, "scoped ancestor successor must never earn trust eligibility");
  assert.equal(scRec.clean, false);
  assert.equal(scRec.reviewerId, null, "scoped ancestor successor must not be counted as reviewer");

  const prepSc = await prepareShadow(home, {
    repo,
    tip: scTip,
    reviewerId: "rn-m3c-r-sc-succ",
    reviewerFamily: "gemini",
    writerFamilies: ["claude"],
    stakes: "normal",
    verdict: "PASS",
    high: 0,
  });
  assert.deepEqual(prepSc, { reason: "review-evidence" }, "prepareShadow must reject unstamped successor of target-scoped ancestor");
});

// ---- 16. Hub1356 M1 / L1 / L2 / L3 forward-repair regression controls ----

test("3795-scope Hub1356 M1: incomplete/ambiguous chains preserve FAIL (displacing earlier PASS) while blocking PASS and keeping confirmed target-scoped isolated", async () => {
  const { digestLogRecord } = await import("../server/vibesquad-api.mjs");
  const { formatInlineDigest } = await import("../server/hooks/agent-duties.ts");

  const passLine = `PASS 0/0/0 ${BASE}..${TIP}`;
  const failLine = `FAIL 1/0/0 ${BASE}..${TIP}`;
  const ordReviewer = makeReviewer({}, { id: "rn-m1-a" });
  const succReviewer = makeReviewer({ respawnOf: "rn-m1-missing" }, { id: "rn-m1-b" });
  const targetReviewer = makeReviewer({ "vs.review-target": "refs/heads/integration/w1" }, { id: "rn-m1-t" });

  // 1. Direct unit checks: incomplete & ambiguous record FAIL, block PASS; target-scoped blocks both.
  for (const reason of ["incomplete", "ambiguous"]) {
    const scope = { ok: false, reason, detail: `${reason} chain` };
    const attFail = attestedVerdict({ worker: succReviewer, workerText: failLine, chainScope: scope });
    assert.ok(attFail && attFail.line === failLine, `attestedVerdict must preserve FAIL on ${reason} chain`);
    assert.equal(attestedVerdict({ worker: succReviewer, workerText: passLine, chainScope: scope }), null, `attestedVerdict must block PASS on ${reason} chain`);

    const runFail = runnerRecordVerdict({ agent: succReviewer, lastMessage: failLine, tip: TIP, ts: "2026-12-28T12:05:00Z", chainScope: scope });
    assert.equal(runFail?.verdict, "FAIL", `runnerRecordVerdict must preserve FAIL on ${reason} chain`);
    assert.equal(runnerRecordVerdict({ agent: succReviewer, lastMessage: passLine, tip: TIP, ts: "2026-12-28T12:05:00Z", chainScope: scope }), null, `runnerRecordVerdict must block PASS on ${reason} chain`);

    const gateFail = evaluateVerdictGate({ agent: succReviewer, lastMessage: failLine, tip: TIP, branch: "unit-w1", chainScope: scope });
    assert.equal(gateFail.ok, false);
    assert.equal(gateFail.code, GATE_EXIT.fail, `evaluateVerdictGate must report FAIL on ${reason} chain`);
    const gatePass = evaluateVerdictGate({ agent: succReviewer, lastMessage: passLine, tip: TIP, branch: "unit-w1", chainScope: scope });
    assert.equal(gatePass.ok, false);
    assert.equal(gatePass.code, GATE_EXIT.staleHash, `evaluateVerdictGate must refuse PASS on ${reason} chain`);

    // Inline digest keeps FAIL line visible under UNVERIFIED prefix, and still blocks PASS.
    const inlineFail = formatInlineDigest(`Summary prose\n${failLine}`, succReviewer, { chainScope: scope });
    assert.match(inlineFail, new RegExp(`^UNVERIFIED \\(unverified reviewer chain - ${reason}\\): FAIL 1/0/0 `));
    const inlinePass = formatInlineDigest(passLine, succReviewer, { chainScope: scope });
    assert.match(inlinePass, new RegExp(`^UNVERIFIED \\(unverified reviewer chain - ${reason}\\): `));
  }

  // Confirmed target-scoped chain: both PASS and FAIL stay isolated (null).
  const targetScope = { ok: false, reason: "target-scoped", detail: "target-scoped ancestor" };
  assert.equal(attestedVerdict({ worker: succReviewer, workerText: failLine, chainScope: targetScope }), null);
  assert.equal(attestedVerdict({ worker: targetReviewer, workerText: failLine }), null);
  assert.equal(runnerRecordVerdict({ agent: succReviewer, lastMessage: failLine, tip: TIP, ts: "2026-12-28T12:05:00Z", chainScope: targetScope }), null);
  assert.equal(runnerRecordVerdict({ agent: targetReviewer, lastMessage: failLine, tip: TIP, ts: "2026-12-28T12:05:00Z" }), null);
  assert.equal(evaluateVerdictGate({ agent: succReviewer, lastMessage: failLine, tip: TIP, branch: "unit-w1", chainScope: targetScope }).code, GATE_EXIT.staleHash);

  // 2. digestLogRecord + resolveTipVerdict + evaluateMergeVerdicts:
  //    Earlier ordinary PASS by A, later FAIL by B with missing ancestor -> B's FAIL is attested and beats A's PASS.
  //    Earlier ordinary PASS by A, later FAIL by confirmed target-scoped C -> C is isolated and A's PASS stands.
  const backendAgents = new Map([
    ["rn-m1-a", ordReviewer],
    ["rn-m1-b", succReviewer],
    ["rn-m1-b-pass", makeReviewer({ respawnOf: "rn-m1-missing" }, { id: "rn-m1-b-pass" })],
    ["rn-m1-c-anc", makeReviewer({ "vs.review-target": "refs/heads/integration/w1", respawnedAs: "rn-m1-c" }, { id: "rn-m1-c-anc" })],
    ["rn-m1-c", makeReviewer({ respawnOf: "rn-m1-c-anc" }, { id: "rn-m1-c" })],
  ]);
  const backendTimelines = new Map([
    ["rn-m1-a", { entries: [{ item: { type: "user_message", text: "review" } }, { item: { type: "assistant_message", text: passLine }, turnEnd: true }] }],
    ["rn-m1-b", { entries: [{ item: { type: "user_message", text: "review" } }, { item: { type: "assistant_message", text: failLine }, turnEnd: true }] }],
    ["rn-m1-b-pass", { entries: [{ item: { type: "user_message", text: "review" } }, { item: { type: "assistant_message", text: passLine }, turnEnd: true }] }],
    ["rn-m1-c", { entries: [{ item: { type: "user_message", text: "review" } }, { item: { type: "assistant_message", text: failLine }, turnEnd: true }] }],
  ]);
  const fakeBackend = {
    fetchAgent: async (aid) => {
      if (!backendAgents.has(aid)) throw Object.assign(new Error(`missing ${aid}`), { status: 404 });
      return { agent: backendAgents.get(aid) };
    },
    fetchAgentTimeline: async (aid) => backendTimelines.get(aid) ?? { entries: [] },
  };

  const digA = await digestLogRecord({ digest: true, digestFor: "rn-m1-a" }, "done", "PASS: ordinary", fakeBackend);
  const digBFail = await digestLogRecord({ digest: true, digestFor: "rn-m1-b" }, "done", "FAIL: found bug", fakeBackend);
  const digBPass = await digestLogRecord({ digest: true, digestFor: "rn-m1-b-pass" }, "done", "PASS: unverified", fakeBackend);
  const digCFail = await digestLogRecord({ digest: true, digestFor: "rn-m1-c" }, "done", "FAIL: target-scoped", fakeBackend);

  assert.ok(digA.verdict && digA.verdict.line === passLine);
  assert.ok(digBFail.verdict && digBFail.verdict.line === failLine, "digestLogRecord must attest FAIL on incomplete chain");
  assert.match(digBFail.text, /^UNVERIFIED \(unverified reviewer chain - incomplete\): FAIL 1\/0\/0 /);
  assert.equal(digBPass.verdict, null, "digestLogRecord must not attest PASS on incomplete chain");
  assert.equal(digBPass.isolated, true);
  assert.equal(digCFail.verdict, null, "digestLogRecord must isolate confirmed target-scoped FAIL");
  assert.equal(digCFail.isolated, true);
  assert.match(digCFail.text, /^TARGET-SCOPED \(isolated review\):/);

  const entryA = { type: "done", ts: "2026-12-28T12:00:00Z", agent: "rn-d", text: digA.text, verdict: digA.verdict };
  const entryBFail = { type: "done", ts: "2026-12-28T12:05:00Z", agent: "rn-d", text: digBFail.text, verdict: digBFail.verdict };
  const entryCFail = { type: "done", ts: "2026-12-28T12:06:00Z", agent: "rn-d", text: digCFail.text, verdict: digCFail.verdict };

  // Earlier PASS + later incomplete-chain FAIL -> merge REFUSED (reason: "fail").
  const recPassThenUnvFail = readRecordedVerdicts({ tips: [TIP], byTip: new Map([[TIP, [entryA, entryBFail]]]) });
  assert.equal(recPassThenUnvFail(TIP)?.verdict, "FAIL", "later incomplete-chain FAIL must displace earlier ordinary PASS");
  const mergeRefused = evaluateMergeVerdicts({
    merges: [{ sha: "c".repeat(40), subject: "Merge unit-w1: test", tip: TIP }],
    recorded: recPassThenUnvFail,
  });
  assert.equal(mergeRefused.ok, false);
  assert.equal(mergeRefused.refused[0]?.reason, "fail");

  // Earlier PASS + later confirmed target-scoped FAIL -> target-scoped FAIL isolated, ordinary PASS stands.
  const recPassThenTargetFail = readRecordedVerdicts({ tips: [TIP], byTip: new Map([[TIP, [entryA, entryCFail]]]) });
  assert.equal(recPassThenTargetFail(TIP)?.verdict, "PASS", "confirmed target-scoped FAIL must not displace ordinary PASS");

  // 3. Push-guard on-disk runner logs: earlier ordinary PASS + later incomplete-chain FAIL -> FAIL wins.
  const home = tmp("vs-m1-disk-");
  const agentsDir = path.join(home, "runner", "agents");
  mkdirSync(agentsDir, { recursive: true });
  const nowMs = Date.now();
  const writeDisk = (id, labels, text, tsOffset) => {
    const rows = [
      {
        type: "created",
        ts: nowMs + tsOffset,
        provider: "gemini",
        model: "gemini-2.5-pro",
        cwd: home,
        meta: { team: "sq", lane: "vibesquad", role: "worker", profile: "Review - Gemini", title: "Review - Gemini", labels: { role: "worker", team: "sq", lane: "vibesquad", profile: "Review - Gemini", stakes: "normal", "vs.review-branch": "unit-w1", "vs.review-base": BASE, "vs.review-tip": TIP, ...labels } },
      },
      { type: "input", ts: nowMs + tsOffset + 100, text: "review" },
      { type: "output", ts: nowMs + tsOffset + 200, text },
      { type: "turn_done", ts: nowMs + tsOffset + 300, stopReason: "end_turn" },
    ];
    writeFileSync(path.join(agentsDir, `${id}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  };
  writeDisk("rn-disk-a", {}, passLine, -4000);
  writeDisk("rn-disk-b-fail", { respawnOf: "rn-disk-missing-anc" }, failLine, -2000);
  const diskVerdicts = await readRunnerVerdicts({
    tips: [TIP],
    home,
    squads: ["sq"],
    tipTime: () => nowMs - 60_000,
  });
  assert.equal(diskVerdicts.get(TIP)?.verdict, "FAIL", "readRunnerVerdicts must let later incomplete-chain FAIL beat earlier ordinary PASS");
});

test("3795-scope Hub1356 L1: Floor preserves incomplete-chain FAIL and error/check counts while blocking unverified PASS and isolating confirmed target-scoped chains", async () => {
  const { indexReviewEvidence } = await import("../src/floorLogic.ts");
  const tip = "cc".repeat(20);
  const mkMember = (id, labels, status = "idle") => ({
    agentType: "review",
    agent: {
      id,
      title: "Review - Gemini",
      status,
      createdAt: "2026-12-28T14:00:00Z",
      labels: { role: "worker", profile: "Review - Gemini", team: "sq", lane: "vibesquad", ...labels },
    },
  });

  // 1. Ordinary respawned reviewer whose archived predecessor is NOT in live allMembers (incomplete):
  //    - Earlier ordinary PASS + later incomplete-chain FAIL -> FAIL is preserved!
  const ordPass = mkMember("rn-fl-l1-a", { "vs.review-branch": "unit-fl-l1-fail" }, "idle");
  const incFail = mkMember("rn-fl-l1-b", { respawnOf: "rn-fl-l1-archived-anc", "vs.review-branch": "unit-fl-l1-fail" }, "idle");
  //    - Incomplete-chain PASS -> still blocked (no unverified positive credit).
  const incPass = mkMember("rn-fl-l1-pass", { respawnOf: "rn-fl-l1-archived-anc2", "vs.review-branch": "unit-fl-l1-pass" }, "idle");
  //    - Incomplete-chain error member (no reviewVerdicts entry) -> preserved as fail.
  const incErr = mkMember("rn-fl-l1-err", { respawnOf: "rn-fl-l1-archived-anc3", "vs.review-branch": "unit-fl-l1-err" }, "error");
  // 2. Confirmed target-scoped chain (ancestor present in roster): FAIL and error both isolated.
  const scAnc = mkMember("rn-fl-l1-sc-anc", { "vs.review-target": "refs/heads/integration/w1", "vs.review-branch": "unit-fl-l1-sc", respawnedAs: "rn-fl-l1-sc-succ" }, "idle");
  const scFail = mkMember("rn-fl-l1-sc-succ", { respawnOf: "rn-fl-l1-sc-anc", "vs.review-branch": "unit-fl-l1-sc" }, "error");

  const idx = indexReviewEvidence({
    matchedWorks: [],
    allMembers: [ordPass, incFail, incPass, incErr, scAnc, scFail],
    reviewVerdicts: {
      "rn-fl-l1-a": { line: `PASS 0/0/0 ${tip.slice(0, 12)}`, branch: "unit-fl-l1-fail", profile: "Review - Gemini", at: 100 },
      "rn-fl-l1-b": { line: `FAIL 1/0/0 ${tip.slice(0, 12)}`, branch: "unit-fl-l1-fail", profile: "Review - Gemini", at: 200 },
      "rn-fl-l1-pass": { line: `PASS 0/0/0 ${tip.slice(0, 12)}`, branch: "unit-fl-l1-pass", profile: "Review - Gemini", at: 100 },
      "rn-fl-l1-sc-succ": { line: `FAIL 1/0/0 ${tip.slice(0, 12)}`, branch: "unit-fl-l1-sc", profile: "Review - Gemini", at: 200 },
    },
  });

  const failEntries = idx.byBranch.get("unit-fl-l1-fail") ?? [];
  assert.equal(failEntries.length, 2, "Floor must keep both earlier ordinary PASS and later incomplete-chain FAIL");
  assert.equal(failEntries.find((e) => e.key === "rn-fl-l1-b")?.verdict, "fail");
  assert.equal(idx.byBranch.get("unit-fl-l1-pass")?.[0]?.verdict, "unknown", "Floor must not grant positive PASS credit to incomplete chain");
  assert.equal(idx.byBranch.get("unit-fl-l1-err")?.[0]?.verdict, "fail", "Floor must preserve incomplete-chain error status");
  assert.equal(idx.byBranch.get("unit-fl-l1-sc"), undefined, "Floor must isolate confirmed target-scoped FAIL and error");
});

test("3795-scope Hub1356 L2 & L3: earned-trust flags corrupt reviewer logs as unverified-chain (and still isolates target-scoped ancestors), and created respawnedAs fires createdRespawnedAs", async () => {
  const { foldEvent, newFold } = await import("../runner/fold-index.mjs");
  const { readEarnedTrust } = await import("../server/earned-trust.mjs");

  // L3: respawnedAs present at creation sets createdRespawnedAs=true in both fold-index and runner-backend.
  const dir = tmp("vs-l2-l3-");
  const home = path.join(dir, "home");
  const repo = path.join(dir, "DemoRepo");
  const agentsDir = path.join(home, "runner", "agents");
  const archiveDir = path.join(home, "runner", "agents-archive");
  mkdirSync(repo, { recursive: true });
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(archiveDir, { recursive: true });

  const now = Date.now();
  const createdWithRespawnedAs = {
    type: "created",
    ts: now - 5000,
    provider: "gemini",
    model: "gemini-2.5-pro",
    cwd: repo,
    meta: {
      title: "Review - Gemini",
      profile: "Review - Gemini",
      role: "worker",
      team: "sq",
      lane: "vibesquad",
      labels: { role: "worker", profile: "Review - Gemini", team: "sq", lane: "vibesquad", respawnedAs: "rn-forged-next" },
    },
  };
  const rFold = newFold();
  foldEvent(rFold, createdWithRespawnedAs);
  assert.equal(rFold.chainProvenance.createdRespawnedAs, true, "runner fold-index must set createdRespawnedAs when respawnedAs is in created labels");

  const rbFold = newFoldState();
  feedFoldLine(rbFold, JSON.stringify(createdWithRespawnedAs));
  const rbAgent = finishFold("rn-l3-created", rbFold, path.join(home, "runner"), process.env, null);
  assert.equal(rbAgent.chainProvenance.createdRespawnedAs, true, "runner-backend fold must set createdRespawnedAs when respawnedAs is in created labels");
  const l3Scope = await verifyReviewerChainScope({ id: "rn-l3-created", agent: rbAgent });
  assert.equal(l3Scope.ok, false);
  assert.equal(l3Scope.reason, "ambiguous");

  // L2: earned-trust with a reviewer whose own log has a corrupt trailing JSON line.
  git(repo, ["init", "-q", "-b", "master"]);
  git(repo, ["config", "user.email", "t@example.com"]);
  git(repo, ["config", "user.name", "T"]);
  writeFileSync(path.join(repo, "server.mjs"), "export const x = 1;\n");
  git(repo, ["add", "server.mjs"]);
  git(repo, ["commit", "-q", "-m", "base"]);
  const base = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "-q", "-b", "unit-l2-corrupt"]);
  writeFileSync(path.join(repo, "server.mjs"), "export const x = 2;\n");
  git(repo, ["add", "server.mjs"]);
  git(repo, ["commit", "-q", "-m", "corrupt leaf"]);
  const tipCorrupt = git(repo, ["rev-parse", "HEAD"]);

  git(repo, ["checkout", "-q", "master"]);
  git(repo, ["checkout", "-q", "-b", "unit-l2-corrupt-sc"]);
  writeFileSync(path.join(repo, "server.mjs"), "export const x = 3;\n");
  git(repo, ["add", "server.mjs"]);
  git(repo, ["commit", "-q", "-m", "corrupt leaf with scoped anc"]);
  const tipCorruptSc = git(repo, ["rev-parse", "HEAD"]);

  writeFileSync(path.join(home, "teams.json"), JSON.stringify({ teams: [{ id: "sq", name: "Sq", paths: [repo], lanes: [{ id: "vibesquad" }] }] }));
  const t0 = Date.parse("2026-12-28T10:00:00Z");
  const writeLog = (destDir, id, provider, model, labels, reply, tsOffset, { corrupt = false, respawnedAs = null } = {}) => {
    const rows = [
      JSON.stringify({
        type: "created",
        ts: t0 + tsOffset,
        provider,
        model,
        cwd: repo,
        meta: {
          title: labels.profile ?? "Implement",
          profile: labels.profile ?? "Implement",
          role: "worker",
          team: "sq",
          lane: "vibesquad",
          labels: { role: "worker", team: "sq", lane: "vibesquad", stakes: "normal", ...labels },
        },
      }),
      ...(respawnedAs ? [JSON.stringify({ type: "meta", ts: t0 + tsOffset + 50, patch: { labels: { respawnedAs } } })] : []),
      JSON.stringify({ type: "input", ts: t0 + tsOffset + 100, text: "work" }),
      ...(reply ? [JSON.stringify({ type: "output", ts: t0 + tsOffset + 200, text: reply })] : []),
      JSON.stringify({ type: "turn_done", ts: t0 + tsOffset + 300, stopReason: "end_turn" }),
      ...(corrupt ? ["{bad-json-line"] : []),
    ];
    writeFileSync(path.join(destDir, `${id}.jsonl`), rows.join("\n") + "\n", "utf8");
  };

  // Branch 1: ordinary reviewer with corrupt trailing line -> must be marked unverified-chain and ineligible.
  writeLog(agentsDir, "rn-l2-w1", "claude", "claude-sonnet-4-6", { profile: "Implement", branch: "unit-l2-corrupt" }, "done", 0);
  writeLog(agentsDir, "rn-l2-r1", "gemini", "gemini-2.5-pro", {
    profile: "Review - Gemini",
    "vs.review-branch": "unit-l2-corrupt",
    "vs.review-base": base,
    "vs.review-tip": tipCorrupt,
    "vs.review-writers": "claude",
  }, `PASS 0/0/0 ${base.slice(0, 12)}..${tipCorrupt.slice(0, 12)}`, 1000, { corrupt: true });

  // Branch 2: corrupt reviewer whose respawnOf points to a target-scoped ancestor -> still isolated as target-scoped (reviewerId: null).
  writeLog(agentsDir, "rn-l2-w2", "claude", "claude-sonnet-4-6", { profile: "Implement", branch: "unit-l2-corrupt-sc" }, "done", 2000);
  writeLog(archiveDir, "rn-l2-r2-anc", "gemini", "gemini-2.5-pro", {
    profile: "Review - Gemini",
    "vs.review-target": "refs/heads/integration/w1",
  }, "", 2500, { respawnedAs: "rn-l2-r2" });
  writeLog(agentsDir, "rn-l2-r2", "gemini", "gemini-2.5-pro", {
    profile: "Review - Gemini",
    "vs.review-branch": "unit-l2-corrupt-sc",
    "vs.review-base": base,
    "vs.review-tip": tipCorruptSc,
    "vs.review-writers": "claude",
    respawnOf: "rn-l2-r2-anc",
  }, `PASS 0/0/0 ${base.slice(0, 12)}..${tipCorruptSc.slice(0, 12)}`, 3000, { corrupt: true });

  const snap = await readEarnedTrust(home, { fresh: true });
  const recCorrupt = snap.records.find((r) => r.branch === "unit-l2-corrupt");
  const recCorruptSc = snap.records.find((r) => r.branch === "unit-l2-corrupt-sc");
  assert.ok(recCorrupt, "unit with corrupt reviewer log must be present");
  assert.equal(recCorrupt.eligible, false, "corrupt reviewer log must not be eligible");
  assert.ok(recCorrupt.excludedReasons.includes("unverified-chain"), `corrupt reviewer log must record unverified-chain: ${JSON.stringify(recCorrupt.excludedReasons)}`);
  assert.ok(recCorruptSc, "unit with corrupt target-scoped successor may appear as unreviewed");
  assert.equal(recCorruptSc.reviewerId, null, "corrupt reviewer with target-scoped ancestor must still be isolated");
  assert.equal(recCorruptSc.eligible, false);
});

// ---- 17. Hub1374 M1 / L1 / L2 forward-repair regression controls ----

test("3795-scope Hub1374 M1: torn reviewer log preserves FAIL (beating earlier PASS), drops PASS, and keeps target-scoped runs isolated in push-guard fallback", async () => {
  const { readRunnerVerdicts, readRecordedVerdicts } = await import("../server/push-guard.mjs");
  const home = tmp("vs-hub1374-m1-");
  const agentsDir = path.join(home, "runner", "agents");
  const archiveDir = path.join(home, "runner", "agents-archive");
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(archiveDir, { recursive: true });

  const tipFailWins = "d1".repeat(20);
  const tipTornPass = "d2".repeat(20);
  const tipTargetTorn = "d3".repeat(20);
  const tipOrdPass = "d4".repeat(20);
  const allTips = [tipFailWins, tipTornPass, tipTargetTorn, tipOrdPass];
  const resolve = (h) => allTips.find((t) => t.startsWith(h)) ?? null;
  const nowMs = Date.now();

  const writeDisk = (destDir, id, labels, text, tsOffset, { trailing = null, midTorn = false, respawnedAs = null } = {}) => {
    const rows = [
      JSON.stringify({
        type: "created",
        ts: nowMs + tsOffset,
        provider: "gemini",
        model: "gemini-2.5-pro",
        cwd: home,
        meta: {
          team: "sq",
          lane: "vibesquad",
          role: "worker",
          profile: "Review - Gemini",
          title: "Review - Gemini",
          labels: {
            role: "worker",
            team: "sq",
            lane: "vibesquad",
            profile: "Review - Gemini",
            stakes: "normal",
            "vs.review-branch": "unit-m1-torn",
            ...labels,
          },
        },
      }),
      ...(respawnedAs ? [JSON.stringify({ type: "meta", ts: nowMs + tsOffset + 20, patch: { labels: { respawnedAs } } })] : []),
      JSON.stringify({ type: "input", ts: nowMs + tsOffset + 50, text: "review" }),
      ...(midTorn ? ['{"type":"status","half_written'] : []),
      ...(text ? [JSON.stringify({ type: "output", ts: nowMs + tsOffset + 100, text })] : []),
      JSON.stringify({ type: "turn_done", ts: nowMs + tsOffset + 150, stopReason: "end_turn" }),
      ...(trailing ? [trailing] : []),
    ];
    writeFileSync(path.join(destDir, `${id}.jsonl`), rows.join("\n") + "\n", "utf8");
  };

  // Case 1: Earlier ordinary PASS + later torn FAIL -> torn FAIL must be recorded and beat the earlier PASS.
  writeDisk(agentsDir, "rn-m1-pass-early", { "vs.review-tip": tipFailWins }, `PASS 0/0/0 ${tipFailWins.slice(0, 12)}`, -6000);
  writeDisk(agentsDir, "rn-m1-fail-torn", { "vs.review-tip": tipFailWins }, `FAIL 1/0/0 ${tipFailWins.slice(0, 12)}`, -2000, {
    trailing: '{"type":"status","status":"id',
  });

  // Case 2: Torn PASS (both trailing torn JSON and mid-file torn line) -> PASS must be dropped (no positive credit).
  writeDisk(agentsDir, "rn-m1-pass-torn", { "vs.review-tip": tipTornPass }, `PASS 0/0/0 ${tipTornPass.slice(0, 12)}`, -3000, {
    trailing: '{"type":"status","status":"id',
  });
  writeDisk(agentsDir, "rn-m1-pass-midtorn", { "vs.review-tip": tipTornPass }, `PASS 0/0/0 ${tipTornPass.slice(0, 12)}`, -2500, {
    midTorn: true,
  });

  // Case 3: Earlier ordinary PASS + later torn FAIL from confirmed target-scoped reviewer (direct & via torn target ancestor)
  //         -> target-scoped runs stay isolated and ordinary PASS stands.
  writeDisk(agentsDir, "rn-m1-ord-stands", { "vs.review-tip": tipTargetTorn }, `PASS 0/0/0 ${tipTargetTorn.slice(0, 12)}`, -6000);
  writeDisk(agentsDir, "rn-m1-target-direct-torn", {
    "vs.review-tip": tipTargetTorn,
    "vs.review-target": "refs/heads/integration/w1",
  }, `FAIL 1/0/0 ${tipTargetTorn.slice(0, 12)}`, -3000, {
    trailing: '{"type":"status","truncated',
  });
  writeDisk(archiveDir, "rn-m1-target-anc-torn", {
    "vs.review-target": "refs/heads/integration/w1",
  }, "", -5000, { respawnedAs: "rn-m1-target-child-torn", trailing: '{"type":"exit","cut' });
  writeDisk(agentsDir, "rn-m1-target-child-torn", {
    "vs.review-tip": tipTargetTorn,
    respawnOf: "rn-m1-target-anc-torn",
  }, `FAIL 1/0/0 ${tipTargetTorn.slice(0, 12)}`, -2000, {
    trailing: '{"type":"status","truncated',
  });

  // Case 4: Positive control — untorn ordinary PASS is recorded.
  writeDisk(agentsDir, "rn-m1-ord-clean", { "vs.review-tip": tipOrdPass }, `PASS 0/0/0 ${tipOrdPass.slice(0, 12)}`, -2000);

  const runnerAll = new Map();
  const runner = await readRunnerVerdicts({
    tips: allTips,
    home,
    squads: ["sq"],
    resolve,
    tipTime: () => nowMs - 10_000,
    allOut: runnerAll,
  });

  assert.equal(runner.get(tipFailWins)?.verdict, "FAIL", "torn reviewer log FAIL must be preserved");
  assert.equal(runner.get(tipFailWins)?.reviewer, "rn-m1-fail-torn");
  assert.equal(runner.get(tipTornPass), undefined, "torn reviewer log PASS must be dropped");
  assert.equal(runner.get(tipTargetTorn)?.verdict, "PASS", "torn target-scoped FAILs must stay isolated");
  assert.equal(runner.get(tipTargetTorn)?.reviewer, "rn-m1-ord-stands");
  assert.equal(runner.get(tipOrdPass)?.verdict, "PASS", "untorn ordinary PASS positive control");

  const recorded = readRecordedVerdicts({ tips: allTips, home, squads: ["sq"], resolve, runner, runnerAll, byTip: new Map() });
  assert.equal(recorded(tipFailWins)?.verdict, "FAIL", "push-guard recorded verdict must fail closed on torn FAIL");
  assert.equal(recorded(tipTornPass), null, "push-guard recorded verdict must refuse torn PASS");
  assert.equal(recorded(tipTargetTorn)?.verdict, "PASS", "push-guard must keep ordinary PASS when only target-scoped torn FAILs exist");
  assert.equal(recorded(tipOrdPass)?.verdict, "PASS");
});

test("3795-scope Hub1374 L1: missing or malformed chainProvenance never grants ordinary credit, keeps target-scoped isolated, and fails closed when inline fresh snapshot is null", async () => {
  const { createPlugin } = await import("../server/hooks/agent-duties.ts");

  // 1. Direct unit checks: label-only link (no chainProvenance) must NOT return ordinary.
  const labelOnlyAnc = { id: "rn-l1-anc", labels: { profile: "Review - Gemini", team: "sq", lane: "vibesquad", respawnedAs: "rn-l1-leaf" } };
  const labelOnlyLeaf = { id: "rn-l1-leaf", labels: { profile: "Review - Gemini", team: "sq", lane: "vibesquad", respawnOf: "rn-l1-anc" } };
  const labelOnlyScope = await verifyReviewerChainScope({
    id: "rn-l1-leaf",
    agent: labelOnlyLeaf,
    loadAgent: async (aid) => (aid === "rn-l1-anc" ? labelOnlyAnc : null),
  });
  assert.equal(labelOnlyScope.ok, false, "label-only link without chainProvenance must not return ordinary");
  assert.equal(labelOnlyScope.reason, "incomplete");

  // 2. Label-only link whose ancestor is target-scoped must still resolve as target-scoped (not merely incomplete).
  const labelOnlyTargetAnc = {
    id: "rn-l1-t-anc",
    labels: { profile: "Review - Gemini", team: "sq", lane: "vibesquad", "vs.review-target": "refs/heads/integration/w1", respawnedAs: "rn-l1-t-leaf" },
  };
  const labelOnlyTargetLeaf = {
    id: "rn-l1-t-leaf",
    labels: { profile: "Review - Gemini", team: "sq", lane: "vibesquad", respawnOf: "rn-l1-t-anc" },
  };
  const labelOnlyTargetScope = await verifyReviewerChainScope({
    id: "rn-l1-t-leaf",
    agent: labelOnlyTargetLeaf,
    loadAgent: async (aid) => (aid === "rn-l1-t-anc" ? labelOnlyTargetAnc : null),
  });
  assert.equal(labelOnlyTargetScope.ok, false);
  assert.equal(labelOnlyTargetScope.reason, "target-scoped", "target-scoped ancestor must still isolate label-only link");

  // 3. Malformed chainProvenance and malformed labels must never be treated as positive identity evidence.
  const malformedProvenances = [
    null,
    false,
    "ok",
    123,
    [],
    {},
    { createdRespawnOf: "   ", respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false },
    { createdRespawnOf: 42, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false },
    { createdRespawnOf: null, respawnOfMalformed: "false", respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false },
  ];
  for (const badProv of malformedProvenances) {
    const res = await verifyReviewerChainScope({
      id: "rn-l1-bad",
      agent: makeReviewer({}, { id: "rn-l1-bad", chainProvenance: badProv }),
    });
    assert.equal(res.ok, false, `malformed chainProvenance ${JSON.stringify(badProv)} must fail closed`);
    assert.equal(res.reason, "ambiguous", `malformed chainProvenance ${JSON.stringify(badProv)} must be ambiguous`);
  }
  const badLabels = await verifyReviewerChainScope({
    id: "rn-l1-bad-labels",
    agent: { id: "rn-l1-bad-labels", labels: ["not-an-object"], chainProvenance: cleanChainProvenance({}) },
  });
  assert.equal(badLabels.ok, false);
  assert.equal(badLabels.reason, "ambiguous");

  const badFwd = await verifyReviewerChainScope({
    id: "rn-l1-bad-fwd",
    agent: makeReviewer({ respawnedAs: 123 }, { id: "rn-l1-bad-fwd" }),
  });
  assert.equal(badFwd.ok, false);
  assert.equal(badFwd.reason, "ambiguous");

  // 4. Positive control: valid chainProvenance on ordinary standalone reviewer and ordinary replacement chain.
  const okStandalone = await verifyReviewerChainScope({ id: "rn-l1-ok", agent: makeReviewer({}, { id: "rn-l1-ok" }) });
  assert.deepEqual(okStandalone, { ok: true, reason: "ordinary" });

  // 5. Inline digest when fresh snapshot is null (agent-duties.ts:8156):
  //    PASS is unattested + UNVERIFIED, FAIL is attested + UNVERIFIED, target-scoped stays TARGET-SCOPED + unattested,
  //    and positive control with fresh snapshot + valid chainProvenance attests PASS.
  const dir = tmp("vs-hub1374-l1-inline-");
  const home = path.join(dir, "home");
  const repo = path.join(dir, "repo");
  mkdirSync(repo, { recursive: true });
  mkdirSync(path.join(home, "teams", "sq"), { recursive: true });
  writeFileSync(path.join(home, "teams.json"), JSON.stringify({ teams: [{ id: "sq", name: "Sq", paths: [repo], lanes: [{ id: "vibesquad" }] }] }));

  const tipNullPass = "e1".repeat(20);
  const tipNullFail = "e2".repeat(20);
  const tipNullTarget = "e3".repeat(20);
  const tipFreshPass = "e4".repeat(20);
  const nowIso = new Date().toISOString();

  const payloadWorkers = new Map([
    ["rn-l1-null-pass", { id: "rn-l1-null-pass", title: "Review - Gemini", profile: "Review - Gemini", role: "worker", status: "idle", cwd: repo, createdAt: nowIso, labels: { role: "worker", job: "review", team: "sq", lane: "vibesquad", profile: "Review - Gemini" } }],
    ["rn-l1-null-fail", { id: "rn-l1-null-fail", title: "Review - Gemini", profile: "Review - Gemini", role: "worker", status: "idle", cwd: repo, createdAt: nowIso, labels: { role: "worker", job: "review", team: "sq", lane: "vibesquad", profile: "Review - Gemini" } }],
    ["rn-l1-null-target", { id: "rn-l1-null-target", title: "Review - Gemini", profile: "Review - Gemini", role: "worker", status: "idle", cwd: repo, createdAt: nowIso, labels: { role: "worker", job: "review", team: "sq", lane: "vibesquad", profile: "Review - Gemini", "vs.review-target": "refs/heads/integration/w1" } }],
    ["rn-l1-fresh-pass", { id: "rn-l1-fresh-pass", title: "Review - Gemini", profile: "Review - Gemini", role: "worker", status: "idle", cwd: repo, createdAt: nowIso, labels: { role: "worker", job: "review", team: "sq", lane: "vibesquad", profile: "Review - Gemini" }, chainProvenance: cleanChainProvenance({}) }],
  ]);
  const timelines = new Map([
    ["rn-l1-null-pass", { entries: [{ item: { type: "user_message", text: "review" } }, { item: { type: "assistant_message", text: `PASS 0/0/0 ${tipNullPass.slice(0, 12)}\nLooks good.` }, turnEnd: true }] }],
    ["rn-l1-null-fail", { entries: [{ item: { type: "user_message", text: "review" } }, { item: { type: "assistant_message", text: `FAIL 1/0/0 ${tipNullFail.slice(0, 12)}\nFound H1.` }, turnEnd: true }] }],
    ["rn-l1-null-target", { entries: [{ item: { type: "user_message", text: "review" } }, { item: { type: "assistant_message", text: `FAIL 1/0/0 ${tipNullTarget.slice(0, 12)}\nTarget FAIL.` }, turnEnd: true }] }],
    ["rn-l1-fresh-pass", { entries: [{ item: { type: "user_message", text: "review" } }, { item: { type: "assistant_message", text: `PASS 0/0/0 ${tipFreshPass.slice(0, 12)}\nClean.` }, turnEnd: true }] }],
  ]);

  const handlers = new Map();
  const paseo = {
    before() {},
    after() {},
    on(ev, fn) { if (!handlers.has(ev)) handlers.set(ev, []); handlers.get(ev).push(fn); },
    agents: {
      list: async () => ({ entries: [] }),
      ref: (id) => ({
        refresh: async () => ({ agent: id === "rn-l1-fresh-pass" ? payloadWorkers.get(id) : null }),
        send: async () => {},
        archive: async () => {},
        timeline: { refetch: async () => timelines.get(id) ?? { entries: [] } },
      }),
    },
  };

  const prevHome = process.env.VIBESQUAD_HOME;
  const prevTeams = process.env.VIBESQUAD_TEAMS_PATH;
  process.env.VIBESQUAD_HOME = home;
  process.env.VIBESQUAD_TEAMS_PATH = path.join(home, "teams.json");
  let dispose;
  try {
    const plugin = createPlugin({
      startWatcher: false,
      startIdleSweep: false,
      homeDir: () => home,
      readTeams: () => [{ id: "sq", name: "Sq", paths: [repo], lanes: [{ id: "vibesquad" }] }],
      spawnDigest: async () => {},
      send: async () => {},
      archive: async () => {},
      setLabels: async () => {},
    });
    dispose = plugin(paseo);

    for (const [id, worker] of payloadWorkers.entries()) {
      for (const fn of handlers.get("agent.turn_ended") ?? []) {
        await fn({ agent: worker, turnId: `t-${id}`, outcome: { kind: "completed" } }, { paseo });
      }
    }
    await new Promise((r) => setTimeout(r, 50));

    const logLines = readFileSync(path.join(home, "teams", "sq", "log.jsonl"), "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const doneFor = (id) => logLines.find((e) => e.type === "done" && e.agent === id);

    const nullPass = doneFor("rn-l1-null-pass");
    assert.ok(nullPass, "null-snapshot PASS still logs an isolated done entry");
    assert.equal(nullPass.verdict, undefined, "null-snapshot PASS must not be attested");
    assert.match(nullPass.text, /^UNVERIFIED \(unverified reviewer chain - incomplete\):/);

    const nullFail = doneFor("rn-l1-null-fail");
    assert.ok(nullFail, "null-snapshot FAIL logs a done entry");
    assert.equal(nullFail.verdict?.line, `FAIL 1/0/0 ${tipNullFail.slice(0, 12)}`, "null-snapshot FAIL must preserve negative evidence");
    assert.match(nullFail.text, /^UNVERIFIED \(unverified reviewer chain - incomplete\): FAIL 1\/0\/0 /);

    const nullTarget = doneFor("rn-l1-null-target");
    assert.ok(nullTarget, "null-snapshot target-scoped FAIL logs an isolated done entry");
    assert.equal(nullTarget.verdict, undefined, "null-snapshot target-scoped FAIL must stay isolated");
    assert.match(nullTarget.text, /^TARGET-SCOPED \(isolated review\):/);

    const freshPass = doneFor("rn-l1-fresh-pass");
    assert.ok(freshPass, "fresh-snapshot ordinary PASS logs a done entry");
    assert.equal(freshPass.verdict?.line, `PASS 0/0/0 ${tipFreshPass.slice(0, 12)}`, "fresh-snapshot ordinary PASS positive control");
  } finally {
    try { dispose?.(); } catch {}
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevTeams === undefined) delete process.env.VIBESQUAD_TEAMS_PATH; else process.env.VIBESQUAD_TEAMS_PATH = prevTeams;
  }
});

test("3795-scope Hub1374 L2: watch display refuses to show PASS for unverified-chain or target-scoped items while preserving unverified-chain FAIL and ordinary PASS", async () => {
  const { itemVerdict, verdictBlock } = await import("../server/watch-sets.mjs");
  const sha = TIP.slice(0, 12);
  const mkItem = (ref, report, final) => ({
    kind: "agent",
    ref,
    state: "done",
    agentRole: "review",
    report,
    ...(final !== undefined ? { final } : {}),
  });

  // Unverified-chain PASS (both incomplete and ambiguous, with and without item.final) -> null / NO VERDICT.
  const unvPassInc = mkItem("rn-w-unv-inc", `UNVERIFIED (unverified reviewer chain - incomplete): PASS 0/0/0 ${sha}`);
  const unvPassIncFinal = mkItem("rn-w-unv-inc-f", `UNVERIFIED (unverified reviewer chain - incomplete): PASS 0/0/0 ${sha}`, `PASS 0/0/0 ${sha}`);
  const unvPassAmb = mkItem("rn-w-unv-amb", `UNVERIFIED (unverified reviewer chain - ambiguous): PASS 0/0/0 ${sha}`);
  const unreadablePass = mkItem("rn-w-unreadable", `UNVERIFIED (worker report unreadable - timeout): PASS 0/0/0 ${sha}`);
  assert.equal(itemVerdict(unvPassInc), null, "unverified-chain (incomplete) PASS must not display as PASS");
  assert.equal(itemVerdict(unvPassIncFinal), null, "unverified-chain PASS with final must not display as PASS");
  assert.equal(itemVerdict(unvPassAmb), null, "unverified-chain (ambiguous) PASS must not display as PASS");
  assert.equal(itemVerdict(unreadablePass), null, "unreadable-report PASS must not display as PASS");

  // Target-scoped PASS stays isolated (null / NO VERDICT); target-scoped FAIL stays visible to the lead (Hub1395 L2).
  const targetPass = mkItem("rn-w-tgt-pass", `TARGET-SCOPED (isolated review): PASS 0/0/0 ${sha}`, `PASS 0/0/0 ${sha}`);
  const targetPassNoFinal = mkItem("rn-w-tgt-pass-nf", `TARGET-SCOPED (isolated review): PASS 0/0/0 ${sha}`);
  const targetFail = mkItem("rn-w-tgt-fail", `TARGET-SCOPED (isolated review): FAIL 1/0/0 ${sha}`, `FAIL 1/0/0 ${sha}`);
  const targetFailNoFinal = mkItem("rn-w-tgt-fail-nf", `TARGET-SCOPED (isolated review): FAIL 1/0/0 ${sha}`);
  const targetUntypedFail = mkItem("rn-w-tgt-ufail", "TARGET-SCOPED (isolated review): VERDICT: FAIL 2/0/0");
  assert.equal(itemVerdict(targetPass), null, "target-scoped PASS must stay isolated in watch display");
  assert.equal(itemVerdict(targetPassNoFinal), null, "target-scoped PASS without final must stay isolated in watch display");
  assert.equal(itemVerdict(targetFail), `FAIL 1/0/0 ${sha}`, "target-scoped FAIL with final must remain visible as FAIL");
  assert.equal(itemVerdict(targetFailNoFinal), `FAIL 1/0/0 ${sha}`, "target-scoped FAIL without final must remain visible as FAIL");
  assert.equal(itemVerdict(targetUntypedFail), "FAIL (untyped) VERDICT: FAIL 2/0/0", "target-scoped untyped FAIL must remain visible");

  // Unverified-chain FAIL -> negative evidence preserved in watch display.
  const unvFail = mkItem("rn-w-unv-fail", `UNVERIFIED (unverified reviewer chain - incomplete): FAIL 1/0/0 ${sha}`);
  const unvFailFinal = mkItem("rn-w-unv-fail-f", `UNVERIFIED (unverified reviewer chain - incomplete): FAIL 1/0/0 ${sha}`, `FAIL 1/0/0 ${sha}`);
  assert.equal(itemVerdict(unvFail), `FAIL 1/0/0 ${sha}`, "unverified-chain FAIL must remain visible as FAIL");
  assert.equal(itemVerdict(unvFailFinal), `FAIL 1/0/0 ${sha}`);

  // Ordinary PASS positive control -> displays as PASS.
  const ordPass = mkItem("rn-w-ord-pass", `PASS 0/0/0 ${sha} reviewer=Review - Gemini — ok`, `PASS 0/0/0 ${sha}`);
  assert.equal(itemVerdict(ordPass), `PASS 0/0/0 ${sha}`);

  // Verdict block assertions: unverified-chain/target-scoped PASS shows NO VERDICT, FAILs show FAIL, ordinary PASS shows PASS.
  const block = verdictBlock({ items: [unvPassInc, unvPassIncFinal, targetPass, targetFail, targetFailNoFinal, unvFail, ordPass] });
  assert.match(block, /- agent rn-w-unv-inc: NO VERDICT/);
  assert.match(block, /- agent rn-w-unv-inc-f: NO VERDICT/);
  assert.match(block, /- agent rn-w-tgt-pass: NO VERDICT/);
  assert.match(block, new RegExp(`- agent rn-w-tgt-fail: FAIL 1/0/0 ${sha}`));
  assert.match(block, new RegExp(`- agent rn-w-tgt-fail-nf: FAIL 1/0/0 ${sha}`));
  assert.match(block, new RegExp(`- agent rn-w-unv-fail: FAIL 1/0/0 ${sha}`));
  assert.match(block, new RegExp(`- agent rn-w-ord-pass: PASS 0/0/0 ${sha}`));
});

test("3795-scope Hub1395 L1/L2: pre-digest raw item.final PASS from unverified or target-scoped reviewer is suppressed while FAIL and verified ordinary PASS display", async () => {
  const { addWatch, createWatchEngine } = await import("../server/watch-sets.mjs");
  const dir = mkdtempSync(path.join(os.tmpdir(), "vs-3795-watch-l1-"));
  const home = path.join(dir, "home");
  const tmp = path.join(dir, "tmp");
  mkdirSync(home, { recursive: true });
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  const sha = TIP.slice(0, 12);
  const T0 = Date.parse("2026-12-28T12:00:00.000Z");
  const okProv = (respawnOf = null) => ({
    createdRespawnOf: respawnOf,
    respawnOfMalformed: false,
    respawnOfMutated: false,
    createdRespawnedAs: false,
    respawnedAsMutated: false,
    targetStampSeen: false,
  });

  const agentMap = new Map([
    // 1. Unverified reviewer (missing chainProvenance) with raw PASS final (no digest entry).
    ["rv-noprov-pass", { id: "rv-noprov-pass", status: "idle", labels: { role: "worker", profile: "Review - Gemini" } }],
    // 2. Unverified reviewer (mutated chainProvenance) with raw PASS final.
    ["rv-mut-pass", { id: "rv-mut-pass", status: "idle", labels: { role: "worker", profile: "Review - Gemini" }, chainProvenance: { ...okProv(), respawnOfMutated: true } }],
    // 3. Unverified reviewer (missing respawnOf ancestor) with raw PASS final.
    ["rv-missanc-pass", { id: "rv-missanc-pass", status: "idle", labels: { role: "worker", profile: "Review - Gemini", respawnOf: "rv-gone" }, chainProvenance: okProv("rv-gone") }],
    // 4. Unverified reviewer (missing chainProvenance) with raw FAIL final -> FAIL preserved.
    ["rv-noprov-fail", { id: "rv-noprov-fail", status: "idle", labels: { role: "worker", profile: "Review - Gemini" } }],
    // 5. Target-scoped ancestor behind a respawned reviewer -> PASS suppressed, FAIL preserved.
    ["rv-tgt-anc", { id: "rv-tgt-anc", status: "idle", labels: { role: "worker", profile: "Review - Gemini", "vs.review-target": "pr:42" }, targetOnly: true, chainProvenance: { ...okProv(), targetStampSeen: true } }],
    ["rv-tgt-pass", { id: "rv-tgt-pass", status: "idle", labels: { role: "worker", profile: "Review - Gemini", respawnOf: "rv-tgt-anc" }, chainProvenance: okProv("rv-tgt-anc") }],
    ["rv-tgt-fail", { id: "rv-tgt-fail", status: "idle", labels: { role: "worker", profile: "Review - Gemini", respawnOf: "rv-tgt-anc" }, chainProvenance: okProv("rv-tgt-anc") }],
    // 6. Ordinary verified reviewer with runner-shaped chainProvenance -> raw PASS positive control.
    ["rv-ord-pass", { id: "rv-ord-pass", status: "idle", labels: { role: "worker", profile: "Review - Gemini" }, chainProvenance: okProv() }],
  ]);

  const finals = new Map([
    ["rv-noprov-pass", `PASS 0/0/0 ${sha}`],
    ["rv-mut-pass", `PASS 0/0/0 ${sha}`],
    ["rv-missanc-pass", `PASS 0/0/0 ${sha}`],
    ["rv-noprov-fail", `FAIL 1/0/0 ${sha}`],
    ["rv-tgt-pass", `PASS 0/0/0 ${sha}`],
    ["rv-tgt-fail", `FAIL 1/0/0 ${sha}`],
    ["rv-ord-pass", `PASS 0/0/0 ${sha}`],
  ]);

  try {
    let nowMs = T0;
    const delivered = [];
    const engine = createWatchEngine({
      home,
      tmpdir: tmp,
      now: () => nowMs,
      alive: () => false,
      getAgent: async (id) => agentMap.get(id) ?? null,
      lastMessage: async (id) => finals.get(id) ?? "",
      deliver: (d) => {
        delivered.push(d);
        engine.markAttempted([d.key], d.owner);
      },
      retryMs: 0,
    });
    engine.start();

    const watched = ["rv-noprov-pass", "rv-mut-pass", "rv-missanc-pass", "rv-noprov-fail", "rv-tgt-pass", "rv-tgt-fail", "rv-ord-pass"];
    addWatch({ owner: "lead-1", items: watched.map((ref) => ({ kind: "agent", ref })) }, { home, now: T0 });
    for (const ref of watched) {
      const a = agentMap.get(ref);
      engine.onRunnerEvent({ kind: "status", agentId: ref, agent: { ...a, status: "running" } });
    }
    nowMs += 1000;
    for (const ref of watched) {
      const a = agentMap.get(ref);
      engine.onRunnerEvent({ kind: "status", agentId: ref, agent: { ...a, status: "idle" } });
      engine.onRunnerEvent({ kind: "turn_ended", agentId: ref });
    }
    await engine.tick();

    assert.equal(delivered.length, 1, "watch set should fire once with raw finals");
    const text = delivered[0].text;
    assert.match(text, /Verdicts: 2 FAIL, 1 PASS, 4 NO VERDICT\./, `unexpected verdict tally:\n${text}`);
    assert.match(text, /- agent rv-noprov-pass: done — NO VERDICT — PASS 0\/0\/0 /);
    assert.match(text, /- agent rv-mut-pass: done — NO VERDICT — PASS 0\/0\/0 /);
    assert.match(text, /- agent rv-missanc-pass: done — NO VERDICT — PASS 0\/0\/0 /);
    assert.match(text, /- agent rv-tgt-pass: done — NO VERDICT — PASS 0\/0\/0 /);
    assert.match(text, new RegExp(`- agent rv-noprov-fail: done — FAIL 1/0/0 ${sha}`));
    assert.match(text, new RegExp(`- agent rv-tgt-fail: done — FAIL 1/0/0 ${sha}`));
    assert.match(text, new RegExp(`- agent rv-ord-pass: done — PASS 0/0/0 ${sha}`));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rn-91ecc56c4f24 H1: studio unitReview (dispatchUnit), verifyReview, and verifyPairReview refuse unverified or target-scoped ancestor chains while ordinary chains pass", async () => {
  const { allocateSlots, checkStudioSpawnGate } = await import("../server/studio-allocator.mjs");
  const { createWork, dispatchUnit, getWork } = await import("../server/studio-scheduler.mjs");
  const { upsertProposal, authorizeProposalBuild } = await import("../server/proposals.mjs");
  const { verifyPairReview, verifyReview } = await import("../server/review-risk.mjs");
  const { CLAUDE_CROSS_LABEL, claudeCrossLabelText } = await import("../server/review-writer.mjs");

  const okProv = (createdRespawnOf = null) => ({
    createdRespawnOf,
    respawnOfMalformed: false,
    respawnOfMutated: false,
    createdRespawnedAs: false,
    respawnedAsMutated: false,
    targetStampSeen: false,
  });

  // 1. Direct verifyReview & verifyPairReview checks (missing/mutated chainProvenance, target-scoped ancestor, ordinary successor).
  const repoDir = tmp("vs-rn91-verify-");
  const git = (cwd, ...args) => execFileSync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false",
    ...args,
  ], { cwd, encoding: "utf8" }).trim();
  git(repoDir, "init", "-q", "-b", "master");
  writeFileSync(path.join(repoDir, "app.txt"), "base\n");
  git(repoDir, "add", "app.txt");
  git(repoDir, "commit", "-qm", "base");
  const base = git(repoDir, "rev-parse", "HEAD");
  git(repoDir, "update-ref", "refs/remotes/origin/master", base);
  git(repoDir, "checkout", "-q", "-b", "unit-rn91");
  writeFileSync(path.join(repoDir, "app.txt"), "c1\n");
  git(repoDir, "add", "app.txt");
  git(repoDir, "commit", "-qm", "c1");
  const mid = git(repoDir, "rev-parse", "HEAD");
  writeFileSync(path.join(repoDir, "app.txt"), "c2\n");
  git(repoDir, "add", "app.txt");
  git(repoDir, "commit", "-qm", "c2");
  const tip = git(repoDir, "rev-parse", "HEAD");

  const nowIso = new Date().toISOString();
  const writerA = { id: "rn-w-cl", provider: "claude", model: "claude-sonnet-4-6", cwd: repoDir, status: "idle", createdAt: new Date(Date.now() - 60_000).toISOString(), updatedAt: nowIso, labels: { role: "worker", profile: "Implement", branch: "unit-rn91" } };
  const writerB = { id: "rn-w-ge", provider: "antigravity-cli", model: "gemini-4-neon-high", cwd: repoDir, status: "idle", createdAt: new Date(Date.now() - 60_000).toISOString(), updatedAt: nowIso, labels: { role: "worker", profile: "Implement", branch: "unit-rn91" } };

  const targetAnc = {
    id: "rn-tgt-anc",
    provider: "codex",
    model: "gpt-5.4",
    cwd: repoDir,
    status: "idle",
    chainProvenance: { ...okProv(), targetStampSeen: true },
    labels: { role: "worker", profile: "Review - Codex", "vs.review-target": "pr:99", respawnedAs: "rn-succ-tgt" },
  };
  const ordAnc = {
    id: "rn-ord-anc",
    provider: "codex",
    model: "gpt-5.4",
    cwd: repoDir,
    status: "idle",
    chainProvenance: okProv(),
    labels: { role: "worker", profile: "Review - Codex", respawnedAs: "rn-succ-ord" },
  };
  const singleBaseLabels = {
    role: "worker",
    profile: "Review - Codex",
    stakes: "normal",
    "vs.review-branch": "unit-rn91",
    "vs.review-base": base,
    "vs.review-tip": mid,
    "vs.review-writers": "claude",
  };
  const roster = [writerA, writerB, targetAnc, ordAnc];

  await assert.rejects(
    () => verifyReview(repoDir, mid, { id: "rn-no-prov", provider: "codex", model: "gpt-5.4", cwd: repoDir, labels: singleBaseLabels }, async () => roster),
    /Unverified reviewer chain \(incomplete\): missing chainProvenance on rn-no-prov/,
  );
  await assert.rejects(
    () => verifyReview(repoDir, mid, { id: "rn-mut-prov", provider: "codex", model: "gpt-5.4", cwd: repoDir, chainProvenance: { ...okProv(), respawnOfMutated: true }, labels: singleBaseLabels }, async () => roster),
    /Unverified reviewer chain \(ambiguous\): mutated respawnOf metadata on rn-mut-prov/,
  );
  await assert.rejects(
    () => verifyReview(repoDir, mid, { id: "rn-succ-tgt", provider: "codex", model: "gpt-5.4", cwd: repoDir, chainProvenance: okProv("rn-tgt-anc"), labels: { ...singleBaseLabels, respawnOf: "rn-tgt-anc" } }, async () => roster),
    /Target-scoped review cannot attest master\/main/,
  );
  // Positive control: verified ordinary successor chain passes verifyReview.
  await verifyReview(repoDir, mid, { id: "rn-succ-ord", provider: "codex", model: "gpt-5.4", cwd: repoDir, chainProvenance: okProv("rn-ord-anc"), labels: { ...singleBaseLabels, respawnOf: "rn-ord-anc" } }, async () => roster);

  // Pair review checks (missing/mutated provenance, target-scoped ancestor, ordinary successor).
  const mkPair = (id, provider, model, family, extraLabels = {}, extraAgent = {}) => ({
    id,
    reviewed: tip,
    agent: {
      id,
      provider,
      model,
      cwd: repoDir,
      chainProvenance: okProv(),
      ...extraAgent,
      labels: {
        role: "worker",
        profile: `Review - ${family}`,
        stakes: "normal",
        "vs.review-branch": "unit-rn91",
        "vs.review-base": base,
        "vs.review-tip": tip,
        "vs.review-writers": "claude+gemini",
        [CLAUDE_CROSS_LABEL]: claudeCrossLabelText({
          family,
          reviewer: id,
          mode: "pair",
          model,
          writers: ["claude", "gemini"],
          scope: "pair",
          branch: "unit-rn91",
          tip,
        }),
        ...extraLabels,
      },
    },
  });
  const pairA = mkPair("rn-pa-ok", "claude", "claude-sonnet-4-6", "claude");
  const pairBMissingProv = mkPair("rn-pb-noprov", "antigravity-cli", "gemini-4-neon-high", "gemini", {}, { chainProvenance: undefined });
  delete pairBMissingProv.agent.chainProvenance;
  const pairBMutProv = mkPair("rn-pb-mut", "antigravity-cli", "gemini-4-neon-high", "gemini", {}, { chainProvenance: { ...okProv(), respawnOfMutated: true } });
  const pairBTgtSucc = mkPair("rn-succ-tgt", "antigravity-cli", "gemini-4-neon-high", "gemini", { respawnOf: "rn-tgt-anc" }, { chainProvenance: okProv("rn-tgt-anc") });
  const pairBOrdSucc = mkPair("rn-succ-ord", "antigravity-cli", "gemini-4-neon-high", "gemini", { respawnOf: "rn-ord-anc" }, { chainProvenance: okProv("rn-ord-anc") });

  await assert.rejects(() => verifyPairReview(repoDir, tip, [pairA, pairBMissingProv], async () => roster), /Unverified reviewer chain \(incomplete\)/);
  await assert.rejects(() => verifyPairReview(repoDir, tip, [pairA, pairBMutProv], async () => roster), /Unverified reviewer chain \(ambiguous\)/);
  await assert.rejects(() => verifyPairReview(repoDir, tip, [pairA, pairBTgtSucc], async () => roster), /Target-scoped review cannot attest pair review/);
  const pairOk = await verifyPairReview(repoDir, tip, [pairA, pairBOrdSucc], async () => roster);
  assert.equal(pairOk.ok, true);

  // 2. End-to-end studio-scheduler dispatchUnit / unitReview checks.
  const runScenario = async (mode) => {
    const homeDir = tmp(`vs-rn91-home-${mode}-`);
    const cwd = tmp(`vs-rn91-cwd-${mode}-`);
    git(cwd, "init", "-q", "-b", "feature");
    writeFileSync(path.join(cwd, ".git/info/exclude"), "/docs/lanes/\n");
    git(cwd, "commit", "-qm", "init", "--allow-empty");
    const sBase = git(cwd, "rev-parse", "HEAD");
    git(cwd, "switch", "-qc", "unit-draw");
    writeFileSync(path.join(homeDir, "teams.json"), JSON.stringify({
      teams: [{ id: "studio", paths: [cwd], lanes: [{ id: "draw", controller: "one-chat" }] }],
    }));
    const opts = { homeDir, rootDir: cwd, appendLog() {}, releaseWorkersFn() {} };
    const owner = { kind: "owner", id: "owner" };
    const promise = { kind: "deliver", direction: "Draw", accountableLead: "lead", acceptanceScene: "Open", completionCondition: "Renders", spendingLimit: { maxTokens: 10 } };
    upsertProposal("studio", "draw", { id: "menu", title: "Menu", promise }, owner, cwd);
    authorizeProposalBuild("studio", "draw", { proposalId: "menu", revision: 1, targetSha: sBase }, owner, cwd);
    const { workId } = await createWork({ project: "studio", lane: "draw", kind: "deliver", promiseRef: "proposal:menu", nextAction: "Add menu", directionRef: "decision-1" }, opts);
    await allocateSlots(opts);

    const agents = new Map();
    if (mode === "target-ancestor") {
      agents.set("rn-anc-tgt", {
        id: "rn-anc-tgt",
        status: "idle",
        provider: "claude",
        model: "claude-sonnet-5-5",
        chainProvenance: { ...okProv(), targetStampSeen: true },
        labels: { profile: "Review", role: "worker", team: "studio", lane: "draw", "vs.review-target": "pr:77" },
      });
    } else if (mode === "ordinary-successor") {
      agents.set("rn-anc-ord", {
        id: "rn-anc-ord",
        status: "idle",
        provider: "claude",
        model: "claude-sonnet-5-5",
        chainProvenance: okProv(),
        labels: { profile: "Review", role: "worker", team: "studio", lane: "draw" },
      });
    }

    let seq = 0;
    opts.spawnWorker = async (args) => {
      seq += 1;
      const { profile, labels } = args;
      const gate = checkStudioSpawnGate({ ...opts, role: "worker", team: "studio", lane: "draw", profile, workId, dispatchAttempt: labels["vs.scheduler-attempt"] });
      assert.equal(gate.allowed, true, gate.code);
      const id = `rn-s-${seq}`;
      const writer = profile === "Implement";
      if (writer) git(cwd, "commit", "-qm", "work", "--allow-empty");
      const agent = {
        id,
        status: "idle",
        provider: writer ? "codex" : "claude",
        model: writer ? "gpt-5.4" : "claude-sonnet-5-5",
        labels: { ...labels, profile, role: "worker" },
      };
      if (!writer) {
        if (mode === "missing-prov") {
          // Intentionally omit chainProvenance.
        } else if (mode === "mutated-prov") {
          agent.chainProvenance = { ...okProv(), respawnOfMutated: true };
        } else if (mode === "target-ancestor") {
          agent.labels.respawnOf = "rn-anc-tgt";
          agent.chainProvenance = okProv("rn-anc-tgt");
        } else if (mode === "ordinary-successor") {
          agent.labels.respawnOf = "rn-anc-ord";
          agent.chainProvenance = okProv("rn-anc-ord");
        }
      } else {
        agent.chainProvenance = okProv();
      }
      agents.set(id, agent);
      return { id };
    };
    opts.backend = {
      getAgent: async (id) => agents.get(id) ?? null,
      listAgents: async () => [...agents.values()],
      waitForFinish: async (id) => ({ status: "idle", agent: agents.get(id) }),
      fetchAgentTimeline: async () => ({
        entries: [{ item: { type: "assistant_message", text: `PASS 0/0/0 ${sBase}..${git(cwd, "rev-parse", "HEAD")}` } }],
      }),
    };

    const run = () => dispatchUnit(workId, { cwd, targetBranch: "feature" }, opts);
    if (mode === "ordinary-successor") {
      const receipt = await run();
      assert.equal(receipt.ok, true, "verified ordinary successor chain must pass dispatchUnit");
      assert.equal(getWork(workId, opts).dispatch.attempts.at(-1).outcome, "passed");
    } else {
      await assert.rejects(run, { code: "STALE_VERDICT" }, `dispatchUnit must refuse ${mode}`);
      const w = getWork(workId, opts);
      assert.notEqual(w.dispatch.attempts.at(-1).outcome, "passed", `${mode} must never mark review attempt passed`);
      assert.equal(w.verificationSha ?? null, null, `${mode} must not set verificationSha`);
    }
  };

  for (const mode of ["missing-prov", "mutated-prov", "target-ancestor", "ordinary-successor"]) {
    await runScenario(mode);
  }
});

test("rn-91ecc56c4f24 L1: Floor indexReviewEvidence denies PASS credit to off-roster reviewVerdicts without verified ordinary chainScope while preserving FAIL visibility", async () => {
  const { evaluateUnitTruth, indexReviewEvidence } = await import("../src/floorLogic.ts");
  const passLine = `PASS 0/0/0 ${BASE}..${TIP}`;
  const failLine = `FAIL 1/0/0 ${BASE}..${TIP}`;

  // 1. Off-roster PASS without chainScope -> refused (no PASS credit, unit not Ready).
  const offPassOnly = indexReviewEvidence({
    matchedWorks: [],
    allMembers: [],
    reviewVerdicts: {
      "rn-off-pass": { line: passLine, branch: "unit-l1", unit: "u-l1", assignedTip: TIP, profile: "Review - Gemini", doneAt: 2000 },
    },
  });
  assert.equal(offPassOnly.byBranch.get("unit-l1"), undefined, "off-roster PASS without verified chainScope must not be indexed");

  const truthOffPass = evaluateUnitTruth({
    pieceKey: "u-l1",
    pieceState: "built",
    planUnit: { id: "u-l1", branch: "unit-l1", status: "done" },
    matchedWorks: [{ workId: "u-l1", state: "done", writerProvenance: [{ sha: TIP }], dispatch: { branch: "unit-l1", attempts: [{ profile: "implement", tip: TIP, ts: new Date(500).toISOString() }] } }],
    historyUnits: [],
    runningVersionState: "not-applicable",
    workRunning: new Map(),
    workRunningByKey: new Map(),
    allMembers: [],
    worksById: new Map(),
    branchUnitCount: 1,
    pieceAgentIds: new Set(),
    reviewVerdicts: {
      "rn-off-pass": { line: passLine, branch: "unit-l1", unit: "u-l1", assignedTip: TIP, profile: "Review - Gemini", doneAt: 2000 },
    },
    evidenceIndex: offPassOnly,
  });
  assert.equal(truthOffPass.isReady, false, "off-roster PASS must not mark unit Ready");

  // 2. Off-roster PASS with non-ordinary chainScope -> refused.
  const offUnverifiedScope = indexReviewEvidence({
    matchedWorks: [],
    allMembers: [],
    reviewVerdicts: {
      "rn-off-inc": { line: passLine, branch: "unit-l1", unit: "u-l1", doneAt: 2000, chainScope: { ok: false, reason: "incomplete" } },
      "rn-off-tgt": { line: passLine, branch: "unit-l1", unit: "u-l1", doneAt: 2100, chainScope: "target-scoped" },
    },
  });
  assert.equal(offUnverifiedScope.byBranch.get("unit-l1"), undefined, "off-roster PASS with non-ordinary chainScope must not be indexed");

  // 3. Off-roster FAIL without chainScope -> preserved for FAIL visibility!
  const offFail = indexReviewEvidence({
    matchedWorks: [],
    allMembers: [],
    reviewVerdicts: {
      "rn-off-fail": { line: failLine, branch: "unit-l1", unit: "u-l1", assignedTip: TIP, profile: "Review - Gemini", doneAt: 2200 },
    },
  });
  const failEntries = offFail.byBranch.get("unit-l1") ?? [];
  assert.equal(failEntries.length, 1, "off-roster FAIL must remain visible");
  assert.equal(failEntries[0].verdict, "fail");
  assert.equal(failEntries[0].key, "rn-off-fail");

  // 4. Positive controls: off-roster PASS with verified ordinary chainScope OR on-roster ordinary reviewer -> indexed as pass.
  const offVerifiedPass = indexReviewEvidence({
    matchedWorks: [],
    allMembers: [],
    reviewVerdicts: {
      "rn-off-ord-str": { line: passLine, branch: "unit-l1-a", unit: "u-l1-a", doneAt: 2300, chainScope: "ordinary" },
      "rn-off-ord-obj": { line: passLine, branch: "unit-l1-b", unit: "u-l1-b", doneAt: 2400, chainScope: { ok: true, reason: "ordinary" } },
    },
  });
  assert.equal(offVerifiedPass.byBranch.get("unit-l1-a")?.[0]?.verdict, "pass");
  assert.equal(offVerifiedPass.byBranch.get("unit-l1-b")?.[0]?.verdict, "pass");
});

test("rn-10edfc60aaae M1: appendVsLogEntry persists chain_scope and attested Floor fields so an off-roster reviewer keeps Floor PASS credit", async () => {
  const { appendVsLogEntry } = await import("../server/brainstorm.mjs");
  const { schedulerStatus } = await import("../server/studio-scheduler.mjs");
  const { indexReviewEvidence } = await import("../src/floorLogic.ts");

  const home = tmp("vs-m1-log-");
  const passLine = `PASS 0/0/0 ${BASE}..${TIP}`;
  const worker = {
    id: "rn-m1-archived-rev",
    provider: "gemini",
    model: "gemini-2.5-pro",
    createdAt: "2026-12-28T11:00:00.000Z",
    labels: {
      role: "worker",
      profile: "Review - Gemini",
      unit: "u-m1",
      "vs.review-branch": "unit-m1",
      "vs.review-base": BASE,
      "vs.review-tip": TIP,
      "vs.review-writers": "claude",
    },
  };
  const verdict = attestedVerdict({ worker, workerText: passLine, chainScope: { ok: true, reason: "ordinary" } });
  assert.equal(verdict?.chain_scope, "ordinary");

  const { entry } = appendVsLogEntry(
    {
      teamId: "sq-m1",
      laneId: "lane-m1",
      agent: "rn-digest-m1",
      type: "done",
      text: `${passLine} reviewer=Review - Gemini`,
      refs: [worker.id],
      verdict,
    },
    { homeDir: home },
  );
  assert.equal(entry.verdict?.chain_scope, "ordinary");
  assert.equal(entry.verdict?.unit, "u-m1");
  assert.equal(entry.verdict?.assigned_tip, TIP);
  assert.equal(entry.verdict?.review_base, BASE);
  assert.equal(entry.verdict?.started_at, "2026-12-28T11:00:00.000Z");

  const status = schedulerStatus({ project: "sq-m1", homeDir: home, home, verdictsRev: "" });
  const rec = status.reviewVerdicts?.[worker.id];
  assert.ok(rec, "studio status must surface persisted /vs-log reviewVerdict");
  assert.equal(rec.chainScope, "ordinary");
  assert.equal(rec.unit, "u-m1");
  assert.equal(rec.assignedTip, TIP);

  // Reviewer has left the roster (allMembers: []): Floor indexReviewEvidence must still grant PASS credit.
  const idx = indexReviewEvidence({
    matchedWorks: [],
    allMembers: [],
    reviewVerdicts: status.reviewVerdicts,
  });
  const entries = idx.byBranch.get("unit-m1") ?? [];
  assert.equal(entries.length, 1);
  assert.equal(entries[0].verdict, "pass");
  assert.equal(entries[0].unit, "u-m1");
  assert.equal(entries[0].assignedTip, TIP);
});
