// idea-3958 (@bug): offline/sandboxed Reviews receive server-resolved local refs in prompt + env
// (never need git ls-remote / fetch / gh), and a STEP 0 offline/network/env stop with no real verdict
// line or findings is recorded as NO-VERDICT: blocked (offline/STEP 0) / BLOCKED, never FAIL.
import "./setup/hermetic.mjs";
import { inspectSpawn, routingFixture } from "./fixtures/inspect-spawn.mjs";
import { recordVerdict } from "./helpers/recorded-verdict.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BLOCKED_ENV_TAG,
  GATE_EXIT,
  UNTYPED_FAIL_TAG,
  digestVerdictText,
  evaluateVerdictGate,
  reportsFailure,
  reviewEnvStopReason,
  reviewVerdict,
  untypedFailLine,
} from "../server/verdict.mjs";
import { itemVerdict, verdictBlock } from "../server/watch-sets.mjs";
import {
  createPlugin,
  formatInlineDigest,
  formatOfflineReviewRefsNote,
  unverifiedDigestText,
} from "../server/hooks/agent-duties.ts";

const TIP = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const BASE = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const reviewer = (extra = {}) => ({
  kind: "agent",
  ref: "rn-rev",
  state: "done",
  labels: { role: "worker", profile: "Review" },
  ...extra,
});
const reviewerWorker = { title: "Review - Codex", labels: { role: "worker", profile: "Review" } };

test("idea-3958: STEP 0 / offline network stops -> blocked/no-verdict, never FAIL (verdict, digest, inline, unverified, watch)", () => {
  const cases = [
    // rn-e3d69fd3f7ec shape
    "STEP 0 stopped: git ls-remote origin master: fatal: unable to access 'https://github.com/org/repo.git/': Could not resolve host: github.com",
    // rn-c187a0b7d65e shape
    "STOPPED at STEP 0: gh pr view failed — could not reach api.github.com",
    // Leading FAIL: word on an offline STEP 0 stop (no typed verdict, no findings)
    "FAIL: STEP 0 blocked — git ls-remote: could not resolve host github.com",
    "FAIL: gh could not reach api.github.com",
    // Multi-line STEP 0 + network failure
    "STEP 0\nfatal: unable to access 'https://github.com/org/repo.git/': Could not resolve host: github.com",
    // Missing ref at STEP 0
    "STEP 0 aborted: missing origin/master ref in sandbox",
  ];

  for (const text of cases) {
    const reason = reviewEnvStopReason(text);
    assert.ok(reason, `expected env stop reason for: ${text}`);
    assert.equal(reviewVerdict(text), null, `no typed verdict for: ${text}`);
    assert.equal(untypedFailLine(text), null, `must not read as untyped FAIL: ${text}`);

    const d = digestVerdictText({ workerText: text, digestText: "FAIL: blocked", reviewer: true });
    assert.equal(d.noVerdict, true, text);
    assert.equal(d.blocked, true, text);
    assert.ok(d.text.startsWith(`NO-VERDICT: ${BLOCKED_ENV_TAG}`), `digest: ${d.text}`);
    assert.ok(!d.text.includes(UNTYPED_FAIL_TAG), `digest must not emit untyped FAIL tag: ${d.text}`);
    assert.equal(reportsFailure(d.text), true, "NO-VERDICT stays non-coverable in watch/sweep");

    const inline = formatInlineDigest(text, reviewerWorker);
    assert.ok(inline && inline.startsWith(`NO-VERDICT: ${BLOCKED_ENV_TAG}`), `inline: ${inline}`);
    assert.ok(!inline.includes(UNTYPED_FAIL_TAG), `inline must not emit untyped FAIL tag: ${inline}`);

    const unv = unverifiedDigestText("failed", text, reviewerWorker);
    assert.ok(unv && unv.startsWith(`UNVERIFIED (digest failed): NO-VERDICT: ${BLOCKED_ENV_TAG}`), `unverified: ${unv}`);

    const gate = evaluateVerdictGate({ agent: reviewerWorker, lastMessage: text, tip: TIP, branch: "unit-x" });
    assert.equal(gate.code, GATE_EXIT.noVerdict, `gate exit for: ${text}`);
    assert.equal(gate.ok, false);
    assert.match(gate.reason, /^blocked \(offline\/STEP 0\):/);

    // Watch reads blocked/no-verdict from both the raw final and the digest text (and behind UNVERIFIED)
    for (const item of [
      reviewer({ final: text }),
      reviewer({ report: d.text }),
      reviewer({ report: `UNVERIFIED (digest failed): ${d.text}` }),
    ]) {
      assert.equal(itemVerdict(item), null, `watch itemVerdict must be null for: ${text}`);
      const block = verdictBlock({ items: [item] });
      assert.match(block, /- agent rn-rev: BLOCKED \(NO VERDICT\)$/, `watch verdictBlock: ${block}`);
      const itemLineText = block.split("\n").slice(1).join("\n");
      assert.doesNotMatch(itemLineText, /FAIL/, `watch verdictBlock item must not say FAIL: ${itemLineText}`);
    }
  }
});

test("idea-3958 fail-closed: real typed verdicts, findings, ordinary untyped FAILs, and implementers stay unchanged", () => {
  // Real typed FAIL mentioning STEP 0 and api.github.com stays FAIL.
  const typedFail = `FAIL 1/0/0 ${TIP}\nH1 [security] server/x.mjs:10 STEP 0 check hits api.github.com without offline fallback`;
  assert.equal(reviewEnvStopReason(typedFail), null);
  assert.equal(itemVerdict(reviewer({ final: typedFail })), `FAIL 1/0/0 ${TIP}`);
  assert.equal(evaluateVerdictGate({ agent: reviewerWorker, lastMessage: typedFail, tip: TIP, branch: "unit-x" }).code, GATE_EXIT.fail);

  // Real typed PASS mentioning github.com stays PASS.
  const typedPass = `PASS 0/0/1 ${TIP}\nL1: doc link to github.com could not resolve host offline`;
  assert.equal(reviewEnvStopReason(typedPass), null);
  assert.equal(itemVerdict(reviewer({ final: typedPass })), `PASS 0/0/1 ${TIP}`);
  assert.equal(evaluateVerdictGate({ agent: reviewerWorker, lastMessage: typedPass, tip: TIP, branch: "unit-x" }).code, GATE_EXIT.pass);

  // Real untyped FAIL with findings (even mentioning network errors) stays untyped FAIL.
  const untypedFailCases = [
    ["VERDICT: FAIL 1/0/0\nH1 [security] server/relay.mjs:10 does not handle ECONNREFUSED or could not resolve host", "VERDICT: FAIL 1/0/0"],
    // Stricter rule: any VERDICT: FAIL line (even 0/0/0 + STEP 0) is FAIL, never blocked.
    ["VERDICT: FAIL 0/0/0\nStopped at STEP 0 because network is disabled in sandbox.", "VERDICT: FAIL 0/0/0"],
    ["VERDICT: FAIL\nCould not resolve host: github.com", "VERDICT: FAIL"],
    ["VERDICT: FAIL\nH1 [validation] missing check\nCould not resolve host: github.com", "VERDICT: FAIL"],
    ["VERDICT: FAIL\nH1 server/foo.mjs:10 missing check\nCould not resolve host: github.com", "VERDICT: FAIL"],
    ["FAIL: STEP 0 blocked — could not resolve host github.com\nH1 server/foo.mjs:10 missing check", "FAIL: STEP 0 blocked — could not resolve host github.com"],
    ["FAIL: STEP 0 blocked — could not resolve host github.com\nVERDICT: FAIL", "FAIL: STEP 0 blocked — could not resolve host github.com"],
    ["FAIL: missing auth check\nCould not resolve host: github.com", "FAIL: missing auth check"],
    ["FAIL: H1 server/foo.mjs:10 missing check; could not resolve host github.com", "FAIL: H1 server/foo.mjs:10 missing check; could not resolve host github.com"],
    ["FAIL: tests are still red.", "FAIL: tests are still red."],
  ];
  for (const [text, expectedLine] of untypedFailCases) {
    assert.equal(reviewEnvStopReason(text), null, text);
    assert.equal(untypedFailLine(text), expectedLine, text);
    const d = digestVerdictText({ workerText: text, digestText: "blocked", reviewer: true });
    assert.ok(d.text.startsWith(`NO-VERDICT: ${UNTYPED_FAIL_TAG}`), `digest: ${d.text}`);
    assert.ok(!d.text.includes(BLOCKED_ENV_TAG), `digest must not emit blocked tag: ${d.text}`);
    assert.equal(d.blocked, undefined, text);
    const inline = formatInlineDigest(text, reviewerWorker);
    assert.ok(inline && inline.startsWith(`NO-VERDICT: ${UNTYPED_FAIL_TAG}`), `inline: ${inline}`);
    assert.ok(!inline.includes(BLOCKED_ENV_TAG), `inline must not emit blocked tag: ${inline}`);
    assert.equal(itemVerdict(reviewer({ final: text })), `FAIL (untyped) ${expectedLine}`, text);
    assert.equal(itemVerdict(reviewer({ report: d.text })), `FAIL (untyped) ${expectedLine.split(" — ")[0]}`, text);
    const block = verdictBlock({ items: [reviewer({ final: text })] });
    assert.match(block, /- agent rn-rev: FAIL \(untyped\) /, block);
    assert.doesNotMatch(block, /BLOCKED/, block);
    const digestBlock = verdictBlock({ items: [reviewer({ report: d.text })] });
    assert.match(digestBlock, /- agent rn-rev: FAIL \(untyped\) /, digestBlock);
    assert.doesNotMatch(digestBlock, /BLOCKED/, digestBlock);
  }

  // Finding-only messages alongside offline text (no FAIL line) must not be classified as BLOCKED.
  for (const text of [
    "H1 server/foo.mjs:10 missing check\nCould not resolve host: github.com",
    "1. H1 server/foo.mjs:10 missing check\nCould not resolve host: github.com",
    "H1 `server/foo.mjs:10` missing check\nCould not resolve host: github.com",
    "- **High** — auth bypass\nCould not resolve host: github.com",
    "- Medium [validation]: missing check\nCould not resolve host: github.com",
  ]) {
    assert.equal(reviewEnvStopReason(text), null, text);
    const block = verdictBlock({ items: [reviewer({ final: text })] });
    assert.match(block, /agent rn-rev: NO VERDICT$/m, block);
    assert.doesNotMatch(block, /BLOCKED/, block);
  }

  // Ordinary missing verdict stays plain NO VERDICT (not BLOCKED).
  const plainNoVerdict = "looked fine, nothing to flag";
  assert.equal(reviewEnvStopReason(plainNoVerdict), null);
  assert.match(verdictBlock({ items: [reviewer({ final: plainNoVerdict })] }), /agent rn-rev: NO VERDICT$/m);
  assert.doesNotMatch(verdictBlock({ items: [reviewer({ final: plainNoVerdict })] }), /BLOCKED/);

  // Non-reviewer implementer keeps done (impl) / FAIL: semantics.
  const impl = { kind: "agent", ref: "w-1", state: "done", labels: { role: "worker", profile: "Implement" }, final: "FAIL: git fetch failed: could not resolve host github.com" };
  assert.equal(itemVerdict(impl), null);
  assert.match(verdictBlock({ items: [impl] }), /done \(impl\)/);
  assert.doesNotMatch(verdictBlock({ items: [impl] }), /BLOCKED/);
});

test("idea-3958: formatOfflineReviewRefsNote includes verified tip/base/range/branch and forbids remote commands", () => {
  const note = formatOfflineReviewRefsNote({ tip: TIP, base: BASE, range: [`${BASE}..${TIP}`], branch: "unit-abc" });
  assert.match(note, /do NOT run git ls-remote, git fetch, or gh/i);
  assert.ok(note.includes(`tip=${TIP}`));
  assert.ok(note.includes(`base=${BASE}`));
  assert.ok(note.includes(`range=${BASE}..${TIP}`));
  assert.ok(note.includes("branch=unit-abc"));
  assert.equal(formatOfflineReviewRefsNote({ tip: "" }), "");
});

test("idea-3958: Review spawn injects verified local refs into prompt and VS_REVIEW_* env (normal, reviewRange, non-code)", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "vs-3958-"));
  const vsHome = path.join(dir, "home");
  const repo = path.join(dir, "repo");
  mkdirSync(vsHome, { recursive: true });
  mkdirSync(repo, { recursive: true });
  const prevHome = process.env.VIBESQUAD_HOME;
  const prevRoot = process.env.VIBESQUAD_ROOT;
  process.env.VIBESQUAD_HOME = vsHome;
  process.env.VIBESQUAD_ROOT = repo;
  writeFileSync(
    path.join(vsHome, "teams.json"),
    JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", paths: [repo], lanes: [{ id: "vibesquad", hub: true, paths: [repo] }] }] }),
  );
  const git = (...args) => execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
  git("init", "-q", "-b", "master");
  writeFileSync(path.join(repo, "a.txt"), "base\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "base");
  const masterTip = git("rev-parse", "HEAD");
  // Simulate local origin/master ref with zero network calls.
  git("update-ref", "refs/remotes/origin/master", masterTip);

  git("checkout", "-q", "-b", "unit-3958", "master");
  writeFileSync(path.join(repo, "b.txt"), "c1\n");
  git("add", "b.txt");
  git("commit", "-q", "-m", "c1");
  const c1 = git("rev-parse", "HEAD");
  writeFileSync(path.join(repo, "c.txt"), "c2\n");
  git("add", "c.txt");
  git("commit", "-q", "-m", "c2");
  const c2 = git("rev-parse", "HEAD");

  const before = new Map();
  const server = {
    before: (name, fn) => { before.set(name, fn); return () => before.delete(name); },
    on: () => () => {},
  };
  const stop = createPlugin({
    usageProviders: () => [],
    cappedProviders: {},
    log: () => {},
  })(server);

  try {
    const hook = routingFixture(before.get("agent.create"));
    const baseReq = {
      config: { title: "Review", cwd: repo, provider: "antigravity-cli" },
      prompt: "review this diff",
      labels: { team: "vibesquad", lane: "vibesquad", role: "worker", profile: "Review", branch: "unit-3958", stakes: "normal", writer: "claude" },
      env: { VS_REVIEW_BASE: "stale-base-should-not-survive" },
    };
    const normal = await inspectSpawn(hook, baseReq);
    assert.equal(normal.env?.VS_REVIEW_OFFLINE, "1");
    assert.equal(normal.env?.VS_REVIEW_TIP, c2);
    assert.equal(normal.env?.VS_REVIEW_BASE, masterTip);
    assert.equal(normal.env?.VS_REVIEW_RANGE, `${masterTip}..${c2}`);
    assert.equal(normal.env?.VS_REVIEW_BRANCH, "unit-3958");
    assert.match(normal.config.systemPrompt ?? "", /do NOT run git ls-remote, git fetch, or gh/i);
    assert.ok((normal.config.systemPrompt ?? "").includes(`tip=${c2}`));
    assert.ok((normal.config.systemPrompt ?? "").includes(`base=${masterTip}`));

    // Caller supplies reviewRange with NO covering PASS on c1 -> stays full-branch (masterTip..c2).
    const ranged = await inspectSpawn(hook, {
      ...baseReq,
      labels: { ...baseReq.labels, reviewRange: `${c1}..HEAD` },
    });
    assert.equal(ranged.env?.VS_REVIEW_OFFLINE, "1");
    assert.equal(ranged.env?.VS_REVIEW_TIP, c2);
    assert.equal(ranged.env?.VS_REVIEW_BASE, masterTip);
    assert.equal(ranged.env?.VS_REVIEW_RANGE, `${masterTip}..${c2}`);
    assert.equal(ranged.env?.VS_REVIEW_BRANCH, "unit-3958");
    assert.ok((ranged.config.systemPrompt ?? "").includes(`tip=${c2}`));

    // Caller supplies reviewRange WITH a covering PASS on c1 -> narrows to c1..c2.
    recordVerdict(repo, { tip: c1, branch: "unit-3958", base: masterTip });
    const covered = await inspectSpawn(hook, {
      ...baseReq,
      labels: { ...baseReq.labels, reviewRange: `${c1}..HEAD` },
    });
    assert.equal(covered.env?.VS_REVIEW_OFFLINE, "1");
    assert.equal(covered.env?.VS_REVIEW_TIP, c2);
    assert.equal(covered.env?.VS_REVIEW_BASE, c1);
    assert.equal(covered.env?.VS_REVIEW_RANGE, `${c1}..${c2}`);
    assert.equal(covered.env?.VS_REVIEW_BRANCH, "unit-3958");
    assert.ok((covered.config.systemPrompt ?? "").includes(`tip=${c2}`));
    assert.ok((covered.config.systemPrompt ?? "").includes(`base=${c1}`));

    // Non-code atUpstream tip (0 commits ahead of local origin/master) -> clears all caller VS_REVIEW_* env keys and injects none.
    git("checkout", "-q", "master");
    const nonCode = await inspectSpawn(hook, {
      ...baseReq,
      labels: { ...baseReq.labels, branch: "master" },
      env: {
        VS_REVIEW_OFFLINE: "1",
        VS_REVIEW_TIP: c2,
        VS_REVIEW_BASE: "stale",
        VS_REVIEW_RANGE: `${masterTip}..${c2}`,
        VS_REVIEW_BRANCH: "unit-3958",
      },
    });
    for (const k of ["VS_REVIEW_OFFLINE", "VS_REVIEW_TIP", "VS_REVIEW_BASE", "VS_REVIEW_RANGE", "VS_REVIEW_BRANCH"]) {
      assert.equal(nonCode.env?.[k], undefined, `expected ${k} to be cleared on non-code Review spawn`);
    }
    assert.equal(nonCode.labels?.["vs.review-evidence"], "non-code");
  } finally {
    stop?.();
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    if (prevRoot === undefined) delete process.env.VIBESQUAD_ROOT; else process.env.VIBESQUAD_ROOT = prevRoot;
    rmSync(dir, { recursive: true, force: true });
  }
});
