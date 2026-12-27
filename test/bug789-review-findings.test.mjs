import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDirs = [];
test.after(() => {
  for (const d of tmpDirs) {
    try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
  }
});
const tmp = (prefix = "vs-bug789-") => {
  const d = mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
};

const VS_HOME = tmp("vs-bug789-home-");
const VS_ROOT = tmp("vs-bug789-root-");
const CWD = path.join(tmp("vs-bug789-wt-"), "VibeSquad");
mkdirSync(CWD, { recursive: true });
process.env.VIBESQUAD_HOME = VS_HOME;
process.env.VIBESQUAD_ROOT = VS_ROOT;

const teamsJson = JSON.stringify({
  teams: [
    {
      id: "vibesquad",
      name: "VibeSquad",
      lanes: [
        { id: "vibesquad", hub: true, paths: ["VibeSquad"] },
        { id: "bug-chaser", paths: ["VibeSquad"] },
      ],
      paths: ["VibeSquad"],
    },
  ],
});
writeFileSync(path.join(VS_HOME, "teams.json"), teamsJson, "utf8");
mkdirSync(path.join(VS_ROOT, "docs"), { recursive: true });
writeFileSync(path.join(VS_ROOT, "teams.json"), teamsJson, "utf8");

const { createRunnerHookHost } = await import("../server/backend/runner-hooks.mjs");
const { readInboxCards } = await import("../server/inbox.mjs");
const {
  CONTEXT_RESUME_PENDING_FILE,
  REVIEW_FINDINGS_MAX,
  appendLog,
  buildReviewMediumsCard,
  extractReviewFindings,
  formatFindingsWithinBudget,
  formatInlineDigest,
  reviewMediumCardRequestId,
} = await import("../server/hooks/agent-duties.ts");
const {
  attestedVerdict,
  classifyVerdict,
  digestVerdictText,
  entryVerdict,
  evaluateVerdictGate,
  latestRecordedVerdict,
  recordedVerdictsForTip,
  reviewVerdict,
  runnerRecordVerdict,
} = await import("../server/verdict.mjs");
const { clearUsageCache, getUsage } = await import("../server/providers-catalog.mjs");
const { buildReturnDigest } = await import("../server/return-digest.mjs");

const fixture = (name) => readFileSync(new URL(`./fixtures/review-audit/${name}.txt`, import.meta.url), "utf8");
const LOG = path.join(VS_HOME, "teams", "vibesquad", "log.jsonl");
const readTeamLog = () =>
  existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
const clearTeamLog = () => {
  if (existsSync(LOG)) rmSync(LOG, { force: true });
};

const REV_DESC = {
  id: "rn-rev-1",
  title: "Bug789 · review",
  profile: "Review",
  model: "gemini-4-pro",
  labels: { role: "worker", profile: "Review", "vs.model": "gemini-4-pro" },
};

function makeFakeBackend({ reviewerId, reviewerText, reviewerLabels = {}, leadId = "lead-1" } = {}) {
  const agents = new Map();
  const timelines = new Map();
  const sends = [];
  let seq = 0;

  const addAgent = (a) => {
    agents.set(a.id, a);
    timelines.set(a.id, []);
  };
  const push = (id, item, extra = {}) => {
    const s = ++seq;
    timelines.get(id).push({ item, seqStart: s, seqEnd: s, timestamp: new Date().toISOString(), ...extra });
  };

  addAgent({
    id: leadId,
    title: "Bug Lead",
    status: "idle",
    cwd: CWD,
    provider: "claude",
    model: "claude-opus-4-6",
    archivedAt: null,
    labels: { team: "vibesquad", lane: "bug-chaser", role: "lead", profile: "Lead" },
    createdAt: new Date(Date.now() - 60_000).toISOString(),
  });
  addAgent({
    id: reviewerId,
    title: "Bug789 · review changes",
    status: "idle",
    cwd: CWD,
    provider: "antigravity-cli",
    model: "gemini-4-pro",
    archivedAt: null,
    labels: {
      team: "vibesquad",
      lane: "bug-chaser",
      role: "worker",
      job: "review",
      profile: "Review",
      "vs.model": "gemini-4-pro",
      ...reviewerLabels,
    },
    createdAt: new Date(Date.now() - 30_000).toISOString(),
  });
  push(reviewerId, { type: "user_message", text: "Review the branch." });
  push(reviewerId, { type: "assistant_message", text: reviewerText }, { turnEnd: true });

  const backend = {
    async getAgent(id) {
      const a = agents.get(id);
      if (!a) throw new Error(`no agent ${id}`);
      return { ...a, labels: { ...a.labels } };
    },
    async listAgents() {
      return [...agents.values()].map((a) => ({ ...a, labels: { ...a.labels } }));
    },
    async fetchAgentTimeline(id, opts = {}) {
      const all = timelines.get(id) ?? [];
      return { entries: Number(opts.limit) > 0 ? all.slice(-Number(opts.limit)) : all.slice() };
    },
    async sendAgentPrompt(id, text, opts = {}) {
      sends.push({ id, text, opts });
      push(id, { type: "user_message", text });
      return { accepted: true };
    },
    async setAgentLabels(id, labels) {
      const a = agents.get(id);
      if (a) a.labels = { ...a.labels, ...labels };
    },
    async archiveAgent(id) {
      const a = agents.get(id);
      if (a) a.archivedAt = new Date().toISOString();
    },
    async updateAgent() {},
    async cancelAgent() {},
    async deleteHeartbeat() {},
    async createAgent() {
      throw new Error("should not create agents");
    },
    subscribeEvents() {
      return () => {};
    },
  };

  return { backend, agents, sends, push };
}

const waitFor = async (fn, ms = 3000, what = "condition") => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timed out waiting for ${what}`);
};

// --- Point 1: real review report fixtures preserve verdict + findings lines ---

test("Point 1: extracts exact findings from all 5 real review reports (including Where: file:line and ignoring What checked out)", () => {
  const r1 = extractReviewFindings(fixture("rn-bc369c440c56"));
  assert.deepEqual(
    r1.map((f) => f.severity),
    ["H", "M", "M", "M", "L", "L"],
    "rn-bc369c440c56 should yield 1H/3M/2L and skip - **L2 demotion:** under What checked out",
  );
  assert.match(r1[0].text, /server\/lead-handoff\.mjs:5419-5427/);
  assert.match(r1[1].text, /server\/lead-handoff\.mjs:5044-5056/);
  assert.match(r1[4].text, /server\/lead-handoff\.mjs:4112-4131/);
  assert.ok(r1.every((f) => !/L2 demotion/i.test(f.text)), "What checked out bullets must not be extracted");

  const r2 = extractReviewFindings(fixture("rn-864cb93995bd"));
  assert.deepEqual(r2.map((f) => f.severity), ["M", "L", "L", "L", "L"], "rn-864cb93995bd should yield 0H/1M/4L");
  assert.match(r2[0].text, /server\/hooks\/agent-duties\.ts:2794/);
  assert.match(r2[0].text, /RunnerHttpError\(504\)/, "path-only M1 heading should attach its first descriptive bullet");
  assert.match(r2[1].text, /agent-duties\.ts:9137/);

  const r3 = extractReviewFindings(fixture("rn-967653c2ecf7"));
  assert.deepEqual(r3.map((f) => f.severity), ["H", "H", "M", "L", "L", "L", "L"], "rn-967653c2ecf7 should yield 2H/1M/4L");
  assert.match(r3[0].text, /Where:.*server\/providers-catalog\.mjs:5029/, "H1 attaches Where: file:line sub-bullet");
  assert.match(r3[1].text, /Where:.*server\/backend\/runner-backend\.mjs:3211/, "H2 attaches Where: file:line sub-bullet");
  assert.match(r3[2].text, /server\/return-digest\.mjs:34/);

  const r4 = extractReviewFindings(fixture("rn-b40734cf9d9b"));
  assert.deepEqual(r4.map((f) => f.severity), ["L", "L"], "rn-b40734cf9d9b should yield 0H/0M/2L");
  assert.match(r4[0].text, /src\/floorLogic\.ts:328/);
  assert.match(r4[1].text, /src\/floorLogic\.ts:14/);

  const r5 = extractReviewFindings(fixture("rn-01dd88f58cf8"));
  assert.deepEqual(r5.map((f) => f.severity), ["M", "L", "L"], "rn-01dd88f58cf8 should yield 0H/1M/2L");
  assert.match(r5[0].text, /test\/liveness-gate-disconnect\.test\.mjs:14,43/);
  assert.match(r5[1].text, /test\/try-relay-ui-browser\.test\.mjs:291-293/);
});

test("Point 1: formatInlineDigest with includeFindings keeps verdict + findings for all 5 real reports and cuts lows first", () => {
  for (const [id, wantHead, wantMustContain] of [
    ["rn-bc369c440c56", /^FAIL 1\/3\/2 /, ["H1", "M1", "M2", "M3", "server/lead-handoff.mjs:5419-5427"]],
    ["rn-864cb93995bd", /^PASS 0\/1\/4 /, ["M1", "server/hooks/agent-duties.ts:2794", "L1"]],
    ["rn-967653c2ecf7", /^FAIL 2\/1\/4 /, ["H1", "server/providers-catalog.mjs:5029", "H2", "server/backend/runner-backend.mjs:3211", "M1"]],
    ["rn-b40734cf9d9b", /^PASS 0\/0\/2 /, ["src/floorLogic.ts:328", "src/floorLogic.ts:14"]],
    ["rn-01dd88f58cf8", /^PASS 0\/1\/2 /, ["M1", "test/liveness-gate-disconnect.test.mjs:14,43", "L1"]],
  ]) {
    const raw = fixture(id);
    const out = formatInlineDigest(raw, REV_DESC, { finalMessage: raw, includeFindings: true });
    assert.ok(out, id);
    assert.ok(out.length <= REVIEW_FINDINGS_MAX, `${id} length ${out.length} <= ${REVIEW_FINDINGS_MAX}`);
    assert.match(out.split("\n")[0], wantHead, `${id} header`);
    for (const needle of wantMustContain) {
      assert.ok(out.includes(needle), `${id} missing ${needle}:\n${out}`);
    }
    assert.ok(!out.split("\n")[0].includes("I'm wrapping up"), `${id} header must not carry filler`);
    assert.ok(!out.split("\n")[0].includes("I made no commits"), `${id} header must not carry filler`);
  }

  // Cutting drops lows first and reports exact cut count.
  const findings = [
    { severity: "H", text: "H1 [auth] server/auth.mjs:10 auth check skipped" },
    { severity: "M", text: "M1 [state] server/state.mjs:20 stale cache" },
    { severity: "L", text: "L1 [style] server/a.mjs:30 rename helper" },
    { severity: "L", text: "L2 [style] server/b.mjs:40 unused var" },
  ];
  const cut = formatFindingsWithinBudget(findings, 115);
  assert.ok(cut.includes("H1"), `should keep H1: ${cut}`);
  assert.ok(cut.includes("M1"), `should keep M1: ${cut}`);
  assert.ok(!cut.includes("L1"), `should drop L1: ${cut}`);
  assert.ok(!cut.includes("L2"), `should drop L2: ${cut}`);
  assert.match(cut, /\(\.\.\. 2 lows cut\)$/, `should report cut count: ${cut}`);
});

test("Point 1: implement reports keep their useful line instead of a filler first line", () => {
  const impl = { profile: "Implement", labels: { role: "worker", profile: "Implement" } };
  assert.equal(
    formatInlineDigest("I'll start by reading AGENTS.md and checking the tests.\nFixed the null guard in server/foo.mjs:42; 12/12 pass.", impl),
    "PASS: Fixed the null guard in server/foo.mjs:42; 12/12 pass.",
  );
  assert.equal(
    formatInlineDigest("Let me check how flushWake handles retries.\nCommitted 1234abcd: retry refused wake sends.", impl),
    "PASS: Committed 1234abcd: retry refused wake sends.",
  );
  assert.equal(
    formatInlineDigest("I'm wrapping up.\nUpdated src/bar.tsx to keep header badges visible.", impl),
    "PASS: Updated src/bar.tsx to keep header badges visible.",
  );
});

test("Point 1 (end-to-end): appendLog stores review findings past 240 chars via agent.turn_ended", async () => {
  clearTeamLog();
  const revId = "rn-rev-e2e-p1";
  const raw = fixture("rn-bc369c440c56");
  const f = makeFakeBackend({
    reviewerId: revId,
    reviewerText: raw,
    reviewerLabels: {
      "vs.review-branch": "bug-3849c-replaced-lead",
      "vs.review-base": "f0f0570c983d9cf8e892e334e94e18bc20dc90ee",
      "vs.review-tip": "47b195024da297679bed10e3424884d9bcd5c9ea",
    },
  });
  const host = await createRunnerHookHost(f.backend, { startWatcher: false, pollMs: 20 });
  try {
    await host.emit("agent.turn_ended", {
      agent: await f.backend.getAgent(revId),
      turnId: "t1",
      outcome: { kind: "completed" },
    });
    const entry = readTeamLog().find((e) => e.type === "done" && e.agent === revId);
    assert.ok(entry, "done entry written");
    assert.ok(entry.text.length > 240, `expected >240 chars kept in log.jsonl, got ${entry.text.length}`);
    assert.match(entry.text, /^FAIL 1\/3\/2 /);
    assert.ok(entry.text.includes("server/lead-handoff.mjs:5419-5427"), "H1 file:line preserved in log");
    assert.ok(entry.text.includes("src/leadSuccessor.ts:100-112"), "M2 file:line preserved in log");
    // Ordinary non-review entries still default to 240-char cap.
    appendLog("vibesquad", { agent: "plugin", lane: "bug-chaser", type: "metric", text: "x".repeat(400) });
    const metric = readTeamLog().find((e) => e.type === "metric");
    assert.equal(metric.text.length, 240);
  } finally {
    host.dispose();
  }
});

// --- Point 2: PASS with Mediums files ONE idempotent inbox card; no card for FAIL or lows only; errors shown ---

test("Point 2: buildReviewMediumsCard files for PASS M>0 only and builds deterministic requestId", () => {
  const mk = (id, name, extraLabels = {}) => {
    const text = fixture(name);
    const worker = { id, profile: "Review", labels: { role: "worker", profile: "Review", ...extraLabels } };
    const verdict = attestedVerdict({ worker, workerText: text });
    assert.ok(verdict, `attestedVerdict for ${name}`);
    assert.ok(entryVerdict({ type: "done", verdict }), `entryVerdict for ${name}`);
    return buildReviewMediumsCard({ verdict, workerText: text, workerLabels: worker.labels, reviewerId: id });
  };

  // FAIL -> no card
  assert.equal(mk("rn-bc369c440c56", "rn-bc369c440c56", { "vs.review-branch": "br-fail" }), null);
  assert.equal(mk("rn-967653c2ecf7", "rn-967653c2ecf7", { "vs.review-branch": "br-fail2" }), null);
  // PASS lows only -> no card
  assert.equal(mk("rn-b40734cf9d9b", "rn-b40734cf9d9b", { "vs.review-branch": "br-lows" }), null);
  // PASS with Medium -> ONE card with branch, tip, reviewer id, and Mediums (no Lows)
  const card = mk("rn-864cb93995bd", "rn-864cb93995bd", { "vs.review-branch": "bug-flush-retry" });
  assert.ok(card);
  assert.equal(card.meta.branch, "bug-flush-retry");
  assert.equal(card.meta.tip, "28397f2705c67710ea39b17fb95b4eafd7f69ab4");
  assert.equal(card.meta.reviewerId, "rn-864cb93995bd");
  assert.equal(card.meta.mediumCount, 1);
  assert.ok(card.text.includes("Branch: bug-flush-retry"));
  assert.ok(card.text.includes("Tip: 28397f2705c67710ea39b17fb95b4eafd7f69ab4"));
  assert.ok(card.text.includes("Reviewer: rn-864cb93995bd"));
  assert.ok(card.text.includes("server/hooks/agent-duties.ts:2794"));
  assert.ok(!card.text.includes("agent-duties.ts:9137"), "lows should not be listed in Mediums card");

  // Deterministic requestId per reviewer + range
  assert.equal(
    reviewMediumCardRequestId("rn-864cb93995bd", "aaa..bbb"),
    reviewMediumCardRequestId("rn-864cb93995bd", "aaa..bbb"),
  );
  assert.notEqual(
    reviewMediumCardRequestId("rn-864cb93995bd", "aaa..bbb"),
    reviewMediumCardRequestId("rn-864cb93995bd", "aaa..ccc"),
  );
  assert.match(card.requestId, /^[A-Za-z0-9._:-]{1,80}$/);
});

test("Point 2 (end-to-end): PASS M>0 writes ONE real temp inbox card, replay does nothing, and write failure is logged as blocker", async () => {
  clearTeamLog();
  const revId = "rn-01dd88f58cf8";
  const raw = fixture("rn-01dd88f58cf8");
  const f = makeFakeBackend({
    reviewerId: revId,
    reviewerText: raw,
    reviewerLabels: {
      "vs.review-branch": "bug-audit-test-isolation",
      "vs.review-base": "f0f0570c983d9cf8e892e334e94e18bc20dc90ee",
      "vs.review-tip": "bc5d0dc36633c24f9535d3a3e1e3c7c17f84a257",
    },
  });
  // First turn_ended writes the card into the temp VS_HOME inbox.
  const host1 = await createRunnerHookHost(f.backend, { startWatcher: false, pollMs: 20 });
  try {
    await host1.emit("agent.turn_ended", {
      agent: await f.backend.getAgent(revId),
      turnId: "t1",
      outcome: { kind: "completed" },
    });
  } finally {
    host1.dispose();
  }
  const after1 = readInboxCards(VS_HOME).filter((c) => c.source === "review-mediums");
  assert.equal(after1.length, 1, "exactly one inbox card filed");
  assert.equal(after1[0].teamId, "vibesquad");
  assert.equal(after1[0].laneId, "bug-chaser");
  assert.ok(after1[0].text.includes("bug-audit-test-isolation"));
  assert.ok(after1[0].text.includes("bc5d0dc36633c24f9535d3a3e1e3c7c17f84a257"));
  assert.ok(after1[0].text.includes(revId));
  assert.ok(after1[0].text.includes("test/liveness-gate-disconnect.test.mjs:14,43"));

  // Second host with a new turnId re-runs digest for the same reviewer + range -> requestId dedupe -> still 1 card!
  // (Notice: readInboxCards reads from VS_HOME/inbox.json; both calls pass baseHome: VS_HOME.)
  const host2 = await createRunnerHookHost(f.backend, { startWatcher: false, pollMs: 20 });
  try {
    await host2.emit("agent.turn_ended", {
      agent: await f.backend.getAgent(revId),
      turnId: "t2-replay",
      outcome: { kind: "completed" },
    });
  } finally {
    host2.dispose();
  }
  const after2 = readInboxCards(VS_HOME).filter((c) => c.source === "review-mediums");
  assert.equal(after2.length, 1, "re-filing same reviewer + range must not create a second card");

  // Different range from the same reviewer -> second card created.
  await new Promise((r) => setTimeout(r, 10));
  const fDiff = makeFakeBackend({
    reviewerId: revId,
    reviewerText: raw.replace("bc5d0dc36633c24f9535d3a3e1e3c7c17f84a257", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"),
    reviewerLabels: {
      "vs.review-branch": "bug-audit-test-isolation",
      "vs.review-base": "f0f0570c983d9cf8e892e334e94e18bc20dc90ee",
      "vs.review-tip": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    },
  });
  const hostDiff = await createRunnerHookHost(fDiff.backend, { startWatcher: false, pollMs: 20 });
  try {
    await hostDiff.emit("agent.turn_ended", {
      agent: await fDiff.backend.getAgent(revId),
      turnId: "t3-new-range",
      outcome: { kind: "completed" },
    });
  } finally {
    hostDiff.dispose();
  }
  const after3 = readInboxCards(VS_HOME).filter((c) => c.source === "review-mediums");
  assert.equal(after3.length, 2, "a different reviewed range should file its own card");

  // Failed card write is shown (blocker log entry), never swallowed.
  clearTeamLog();
  const failRevId = "rn-rev-card-fail";
  const fFail = makeFakeBackend({
    reviewerId: failRevId,
    reviewerText: raw,
    reviewerLabels: {
      "vs.review-branch": "bug-audit-fail-write",
      "vs.review-base": "f0f0570c983d9cf8e892e334e94e18bc20dc90ee",
      "vs.review-tip": "bc5d0dc36633c24f9535d3a3e1e3c7c17f84a257",
    },
  });
  const hostFail = await createRunnerHookHost(fFail.backend, {
    startWatcher: false,
    pollMs: 20,
    deps: {
      queueInboxCard: async () => {
        throw new Error("disk full");
      },
    },
  });
  try {
    await hostFail.emit("agent.turn_ended", {
      agent: await fFail.backend.getAgent(failRevId),
      turnId: "t-fail",
      outcome: { kind: "completed" },
    });
  } finally {
    hostFail.dispose();
  }
  const blocker = readTeamLog().find((e) => e.type === "blocker" && (e.refs ?? []).includes(failRevId));
  assert.ok(blocker, "failed card write must emit a visible blocker entry");
  assert.match(blocker.text, /disk full/);
  assert.ok(!/^FAIL:/i.test(blocker.text), `L3: card-failure blocker must not begin with FAIL:, got: ${blocker.text}`);
});

// --- Point 3: wake message to the lead stays short ---

test("Point 3: wake message to the lead stays short for a multi-line review done entry with recorded verdict", async () => {
  clearTeamLog();
  const revId = "rn-rev-wake-short";
  const raw = fixture("rn-bc369c440c56");
  const revDesc = { ...REV_DESC, id: revId };
  const digestText = formatInlineDigest(raw, revDesc, { finalMessage: raw, includeFindings: true });
  const verdict = attestedVerdict({ worker: revDesc, workerText: raw });
  assert.ok(verdict, "attested verdict for review fixture");
  assert.ok(digestText && digestText.split("\n").length >= 4, "digest has multiple finding lines");

  const f = makeFakeBackend({ reviewerId: revId, reviewerText: raw });
  const host = await createRunnerHookHost(f.backend, {
    startWatcher: false,
    deps: { debounceMs: 20, leadWakeCooldownMs: 0 },
    log: () => {},
  });
  try {
    host.scanLogs(true);
    appendLog(
      "vibesquad",
      {
        agent: revId,
        lane: "bug-chaser",
        type: "done",
        text: digestText,
        refs: [revId],
        verdict,
      },
      { maxText: REVIEW_FINDINGS_MAX },
    );
    host.scanLogs(false);
    await waitFor(() => f.sends.length > 0, 3000, "lead wake sent");
    const wake = f.sends[0].text;
    assert.ok(wake.length < 360, `wake should stay short (got ${wake.length}): ${wake}`);
    assert.match(wake, /FAIL 1\/3\/2 /);
    assert.match(wake, /\(\d+ findings in log\)/);
    assert.ok(!wake.includes("server/lead-handoff.mjs:5419-5427"), "wake must not inline full finding lines");
    assert.ok(!wake.includes("src/leadSuccessor.ts:100-112"), "wake must not inline full finding lines");
  } finally {
    host.dispose();
  }
});

// --- H1: writeArchivedContextDigest must never record PASS or file a Mediums card on CONTINUE wrap-up ---

test("H1: context-resume fallback never records PASS or files a Mediums card for PASS + CONTINUE, but still records FAIL", async () => {
  clearTeamLog();
  const pendingPath = path.join(VS_HOME, CONTEXT_RESUME_PENDING_FILE);
  const passTip = "1111111111111111111111111111111111111111";
  const failTip = "2222222222222222222222222222222222222222";
  const passRevId = "rn-rev-h1-pass";
  const failRevId = "rn-rev-h1-fail";

  const passWrap = [
    `PASS 0/1/0 ${passTip}`,
    "",
    "Findings:",
    "- M1 [state] server/foo.mjs:10 needs cleanup",
    "",
    "CONTINUE: run the tests",
  ].join("\n");
  const failWrap = [
    `FAIL 1/0/0 ${failTip}`,
    "",
    "Findings:",
    "- H1 [auth] server/auth.mjs:42 missing check",
    "",
    "CONTINUE: finish remaining files",
  ].join("\n");

  const mkPending = (deadId, rawLast, tip, branch) => ({
    deadId,
    title: `Bug805 · review ${branch}`,
    cwd: CWD,
    where: { team: "vibesquad", lane: "bug-chaser" },
    profileName: "Review",
    fromProvider: "antigravity-cli",
    fromModel: "gemini-4-pro",
    modeId: "bypassPermissions",
    thinkingOptionId: "medium",
    labels: {
      team: "vibesquad",
      lane: "bug-chaser",
      role: "worker",
      job: "review",
      profile: "Review",
      "vs.model": "gemini-4-pro",
      "vs.review-branch": branch,
      "vs.review-tip": tip,
      "vs.parent": "lead-1",
    },
    depth: 0,
    nextStep: "run the tests",
    rawLast,
    originalPrompt: "Review the branch.",
    createdAt: Date.now(),
  });

  const cardsBefore = readInboxCards(VS_HOME).filter((c) => c.source === "review-mediums").length;
  const f = makeFakeBackend({ reviewerId: passRevId, reviewerText: passWrap });
  f.agents.get(passRevId).archivedAt = new Date().toISOString();
  f.agents.set(failRevId, {
    ...f.agents.get(passRevId),
    id: failRevId,
    title: "Bug805 · review h1-fail",
    archivedAt: new Date().toISOString(),
    labels: {
      ...f.agents.get(passRevId).labels,
      "vs.review-branch": "bug-h1-fail",
      "vs.review-tip": failTip,
    },
  });

  writeFileSync(
    pendingPath,
    JSON.stringify({
      [passRevId]: mkPending(passRevId, passWrap, passTip, "bug-h1-pass"),
      [failRevId]: mkPending(failRevId, failWrap, failTip, "bug-h1-fail"),
    }),
    "utf8",
  );

  const host = await createRunnerHookHost(f.backend, { startWatcher: false, pollMs: 20, log: () => {} });
  try {
    await host.dispose.recoverPendingContextResumes();
  } finally {
    host.dispose();
  }

  const logEntries = readTeamLog();
  const passDone = logEntries.find((e) => e.type === "done" && e.agent === passRevId);
  assert.ok(passDone, "fallback still writes a done log entry for the PASS+CONTINUE wrap-up");
  assert.equal(passDone.verdict, undefined, "PASS+CONTINUE wrap-up must NOT record a verdict");
  assert.equal(entryVerdict(passDone), null, "entryVerdict must be null for PASS+CONTINUE fallback");
  assert.deepEqual(
    recordedVerdictsForTip(logEntries, passTip),
    [],
    "recordedVerdictsForTip must not count PASS+CONTINUE fallback",
  );
  assert.equal(
    latestRecordedVerdict(logEntries, passTip),
    null,
    "vs verdict (latestRecordedVerdict) must not count PASS+CONTINUE fallback",
  );

  const cardsAfter = readInboxCards(VS_HOME).filter((c) => c.source === "review-mediums").length;
  assert.equal(cardsAfter, cardsBefore, "PASS+CONTINUE fallback must NOT file a Mediums inbox card");

  const failDone = logEntries.find((e) => e.type === "done" && e.agent === failRevId);
  assert.ok(failDone, "fallback writes a done log entry for the FAIL+CONTINUE wrap-up");
  assert.equal(entryVerdict(failDone)?.verdict, "FAIL", "recording a FAIL on context-resume fallback is fine");
  assert.equal(recordedVerdictsForTip(logEntries, failTip).length, 1, "FAIL verdict is still counted");
});

test("round 16 M3: context-resume fallback stamps completedAt from entry.createdAt so earlier FAIL loses to later PASS", async () => {
  clearTeamLog();
  const { schedulerStatus } = await import("../server/studio-scheduler.mjs");
  const { evaluateUnitTruth, indexReviewEvidence } = await import("../src/floorLogic.ts");
  const { parseSchedulerStatus } = await import("../src/shellV2Logic.ts");
  const pendingPath = path.join(VS_HOME, CONTEXT_RESUME_PENDING_FILE);
  const tip = "6666aaaa7777bbbb8888cccc9999dddd0000eeee";
  const failRevId = "rn-rev-r16-m3-fail";
  const passRevId = "rn-rev-r16-m3-pass";
  const savedAt = Date.now() - 5 * 60_000; // 5m ago
  const passAt = Date.now() - 2 * 60_000; // 2m ago (after savedAt, before fallback write now)
  const savedIso = new Date(savedAt).toISOString();
  const passIso = new Date(passAt).toISOString();
  const failWrap = [
    `FAIL 1/0/0 ${tip}`,
    "",
    "Findings:",
    "- H1 [auth] server/auth.mjs:42 missing check",
    "",
    "CONTINUE: finish remaining files",
  ].join("\n");

  const teamLogPath = path.join(VS_HOME, "teams", "vibesquad", "log.jsonl");
  writeFileSync(teamLogPath, JSON.stringify({
    ts: passIso,
    agent: "dg-pass",
    lane: "bug-chaser",
    type: "done",
    text: "later pass",
    verdict: { reviewer: passRevId, profile: "Review", branch: "feat/r16-m3", line: `PASS 0/0/0 ${tip}` },
  }) + "\n", "utf8");

  const f = makeFakeBackend({ reviewerId: failRevId, reviewerText: failWrap });
  f.agents.get(failRevId).archivedAt = new Date().toISOString();
  writeFileSync(
    pendingPath,
    JSON.stringify({
      [failRevId]: {
        deadId: failRevId,
        title: "Floor · review feat/r16-m3",
        cwd: CWD,
        worktreePath: CWD,
        where: { team: "vibesquad", lane: "bug-chaser" },
        profileName: "Review",
        fromProvider: "antigravity-cli",
        fromModel: "gemini-4-pro",
        modeId: "bypassPermissions",
        thinkingOptionId: "medium",
        labels: {
          team: "vibesquad",
          lane: "bug-chaser",
          role: "worker",
          job: "review",
          profile: "Review",
          "vs.model": "gemini-4-pro",
          "vs.review-branch": "feat/r16-m3",
          "vs.review-tip": tip,
          unit: "  u-r16-m3  ",
          "vs.parent": "lead-1",
        },
        depth: 0,
        nextStep: "finish remaining files",
        rawLast: failWrap,
        originalPrompt: "Review the branch.",
        createdAt: savedAt,
      },
    }),
    "utf8",
  );

  const host = await createRunnerHookHost(f.backend, { startWatcher: false, pollMs: 20, log: () => {} });
  try {
    await host.dispose.recoverPendingContextResumes();
  } finally {
    host.dispose();
  }

  const failDone = readTeamLog().find((e) => e.type === "done" && e.agent === failRevId);
  assert.ok(failDone, "fallback writes a done log entry for the FAIL+CONTINUE wrap-up");
  assert.equal(failDone.completedAt, savedIso, "fallback FAIL must stamp completedAt from entry.createdAt");
  assert.equal(failDone.verdict?.unit, "u-r16-m3", "fallback FAIL verdict must carry trimmed unit");
  assert.ok(Date.parse(failDone.ts) > passAt, "log ts stays newer than the later PASS");

  const parsed = parseSchedulerStatus(schedulerStatus({ homeDir: VS_HOME, project: "vibesquad", verdictsRev: "" }));
  assert.equal(parsed?.reviewVerdicts?.[failRevId]?.unit, "u-r16-m3");
  const matchedWorks = [{
    workId: "u-r16-m3",
    project: "vibesquad",
    lane: "bug-chaser",
    state: "done",
    writerProvenance: [{ sha: tip }],
    dispatch: { branch: "feat/r16-m3", attempts: [{ profile: "Implement", outcome: "written", ts: new Date(savedAt - 5 * 60_000).toISOString() }] },
  }];
  const truth = evaluateUnitTruth({
    pieceKey: "next:bug-chaser:u-r16-m3",
    planUnit: { id: "u-r16-m3", status: "done", branch: "feat/r16-m3", inRunningVersion: false },
    matchedWorks,
    historyUnits: [{ unit: "u-r16-m3", builtAt: savedAt - 5 * 60_000, landedAt: null, inRunningVersion: false }],
    allMembers: [],
    branchUnitCount: 1,
    reviewVerdicts: parsed?.reviewVerdicts,
    evidenceIndex: indexReviewEvidence({ matchedWorks, allMembers: [], reviewVerdicts: parsed?.reviewVerdicts }),
  });
  assert.equal(truth.state, "ready", "earlier fallback FAIL logged after later PASS on a one-unit branch must stay ready");
  assert.equal(truth.isReady, true);
});

// --- M1: buildReviewMediumsCard caps the Mediums block (~1800 chars) and appends (+N more; vs status <reviewer>) ---

test("M1: buildReviewMediumsCard caps 300 Mediums to ~1800 chars and ends with (+N more; vs status <reviewer>)", () => {
  const tip = "3333333333333333333333333333333333333333";
  const revId = "rn-rev-m1-300";
  const mediumLines = Array.from(
    { length: 300 },
    (_, i) => `M${i + 1} [state] server/module-${i + 1}.mjs:${i + 10} stale cache entry causes mismatch on retry path`,
  );
  const workerText = [`PASS 0/300/0 ${tip}`, "", "Findings:", ...mediumLines].join("\n");
  const worker = {
    id: revId,
    profile: "Review",
    labels: { role: "worker", profile: "Review", "vs.review-branch": "bug-m1-cap", "vs.review-tip": tip },
  };
  const verdict = attestedVerdict({ worker, workerText });
  assert.ok(verdict);
  const card = buildReviewMediumsCard({ verdict, workerText, workerLabels: worker.labels, reviewerId: revId });
  assert.ok(card);
  const idx = card.text.indexOf("Mediums:\n");
  assert.ok(idx >= 0, "card has Mediums: header");
  const mediumsBlock = card.text.slice(idx + "Mediums:\n".length);
  assert.ok(
    mediumsBlock.length <= REVIEW_FINDINGS_MAX,
    `Mediums block must be <= ${REVIEW_FINDINGS_MAX} chars, got ${mediumsBlock.length}`,
  );
  const tailMatch = mediumsBlock.match(/\(\+(\d+) more; vs status rn-rev-m1-300\)$/);
  assert.ok(tailMatch, `Mediums block must end with (+N more; vs status ${revId}), got tail: ${mediumsBlock.slice(-120)}`);
  const dropped = Number(tailMatch[1]);
  const keptLines = mediumsBlock.split("\n").slice(0, -1);
  assert.equal(keptLines.length + dropped, 300, "kept + dropped must equal 300");
  assert.ok(dropped > 250, `expected >250 dropped out of 300, got ${dropped}`);
});

// --- L2: strip control/format chars and redact host paths in buildReviewMediumsCard ---

test("L2: buildReviewMediumsCard strips ANSI/control/format chars and redacts host paths", () => {
  const tip = "4444444444444444444444444444444444444444";
  const revId = "rn-rev-l2-clean";
  const worktreeFile = path.join(CWD, "server", "foo.mjs");
  const workerText = [
    `PASS 0/2/0 ${tip}`,
    "",
    "Findings:",
    `- M1 [sec] \x1b[31mred\x1b[0m\u0007\u200b\u202e leaked /home/alice/secrets/key.pem and C:\\Users\\bob\\private\\notes.txt`,
    `- M2 [path] check ${worktreeFile}:42 for cleanup`,
  ].join("\n");
  const worker = {
    id: revId,
    profile: "Review",
    labels: { role: "worker", profile: "Review", "vs.review-branch": "bug-l2-redact", "vs.review-tip": tip },
  };
  const verdict = attestedVerdict({ worker, workerText });
  assert.ok(verdict);
  const card = buildReviewMediumsCard({
    verdict,
    workerText,
    workerLabels: worker.labels,
    reviewerId: revId,
    repoRoots: [CWD],
  });
  assert.ok(card);
  assert.ok(!/(?!\n)[\p{Cc}\p{Cf}]/u.test(card.text), `card text must have no control/format chars: ${JSON.stringify(card.text)}`);
  assert.ok(!/[\p{Cc}\p{Cf}]/u.test(card.title), `card title must have no control/format chars: ${JSON.stringify(card.title)}`);
  assert.ok(!card.text.includes("\x1b"), "ANSI escape must be stripped");
  assert.ok(!card.text.includes("[31m"), "ANSI CSI payload must be stripped");
  assert.ok(!card.text.includes("/home/alice/secrets/key.pem"), "POSIX host path must be redacted");
  assert.ok(!card.text.includes("C:\\Users\\bob\\private\\notes.txt"), "Windows host path must be redacted");
  assert.ok(card.text.includes("<host-path>"), `external host paths should become <host-path>: ${card.text}`);
  assert.ok(!card.text.includes(CWD), `worktree root must not leak in card text: ${card.text}`);
  assert.ok(card.text.includes("server/foo.mjs:42"), `worktree path should become repo-relative: ${card.text}`);
});

// --- L4: wake first-line cut and "(N findings in log)" hint apply ONLY to done entries with a recorded review verdict ---

test("L4: multi-line decision and blocker wakes keep all lines without '(N findings in log)'", async () => {
  for (const [type, text] of [
    ["decision", "Ship option A for retry backoff.\nLine 2: keep 30s cap.\nLine 3: card follow-up."],
    ["blocker", "Blocked on missing migration.\nLine 2: schema v4 needs owner sign-off."],
  ]) {
    clearTeamLog();
    const f = makeFakeBackend({ reviewerId: "rn-rev-l4-unused", reviewerText: "ok" });
    const host = await createRunnerHookHost(f.backend, {
      startWatcher: false,
      deps: { debounceMs: 20, leadWakeCooldownMs: 0 },
      log: () => {},
    });
    try {
      host.scanLogs(true);
      appendLog("vibesquad", { agent: "plugin", lane: "bug-chaser", type, text });
      host.scanLogs(false);
      await waitFor(() => f.sends.length > 0, 3000, `${type} wake sent`);
      const wake = f.sends[0].text;
      assert.ok(wake.includes("Line 2:"), `${type} wake must keep second line: ${wake}`);
      assert.ok(!/finding[s]? in log/i.test(wake), `${type} wake must not say findings in log: ${wake}`);
    } finally {
      host.dispose();
    }
  }
});

// --- L3: providers-catalog autonomy stats and return-digest use entryVerdict first and keep away digest to one line ---

test("L3: providers-catalog autonomy uses entryVerdict first so PASS findings mentioning FAIL are not stalls", () => {
  const h = tmp("vs-bug805-l3-usage-");
  const teamDir = path.join(h, "teams", "vibesquad");
  mkdirSync(teamDir, { recursive: true });
  writeFileSync(path.join(h, "teams.json"), teamsJson, "utf8");
  const tipPass = "5555555555555555555555555555555555555555";
  const tipFail = "6666666666666666666666666666666666666666";
  const t0 = Date.now() - 120_000;
  const passVerdict = attestedVerdict({
    worker: { id: "rn-rev-l3-pass", profile: "Review", labels: { role: "worker", profile: "Review", "vs.review-tip": tipPass } },
    workerText: `PASS 0/1/0 ${tipPass}\n\nFindings:\n- M1 [retry] server/a.mjs:10 fail-open when cache fails`,
  });
  const failVerdict = attestedVerdict({
    worker: { id: "rn-rev-l3-fail", profile: "Review", labels: { role: "worker", profile: "Review", "vs.review-tip": tipFail } },
    workerText: `FAIL 1/0/0 ${tipFail}\n\nFindings:\n- H1 [auth] server/b.mjs:20 bypasses PASS check`,
  });
  const rows = [
    { ts: new Date(t0).toISOString(), agent: "plugin", lane: "bug-chaser", type: "blocker", text: "Waiting on review fix" },
    {
      ts: new Date(t0 + 30_000).toISOString(),
      agent: "rn-rev-l3-pass",
      lane: "bug-chaser",
      type: "done",
      text: `PASS 0/1/0 ${tipPass}\nM1 [retry] server/a.mjs:10 FAIL path can fail-open when cache fails`,
      verdict: passVerdict,
    },
    {
      ts: new Date(t0 + 60_000).toISOString(),
      agent: "rn-rev-l3-fail",
      lane: "bug-chaser",
      type: "done",
      text: `FAIL 1/0/0 ${tipFail}\nH1 [auth] server/b.mjs:20 bypasses PASS check`,
      verdict: failVerdict,
    },
  ];
  writeFileSync(path.join(teamDir, "log.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  clearUsageCache();
  const u = getUsage({ home: h, squad: "vibesquad", usageReview: { suppressSchedule: true } });
  assert.equal(u.autonomy.stalls.failRuns, 1, "only the recorded FAIL counts as failRuns, not the recorded PASS whose findings say FAIL");
  assert.equal(u.autonomy.stalls.medianUnblockMs, 30_000, "the recorded PASS with FAIL in findings must unblock the prior blocker");
});

test("L3: return-digest uses entryVerdict first and keeps away digest entries to one line", async () => {
  const h = tmp("vs-bug805-l3-return-");
  const root = tmp("vs-bug805-l3-root-");
  mkdirSync(path.join(h, "teams", "vibesquad"), { recursive: true });
  writeFileSync(path.join(h, "teams.json"), teamsJson, "utf8");
  writeFileSync(path.join(root, "teams.json"), teamsJson, "utf8");
  const tipPass = "7777777777777777777777777777777777777777";
  const tipFail = "8888888888888888888888888888888888888888";
  const now = Date.now();
  const since = new Date(now - 60_000).toISOString();
  const passVerdict = attestedVerdict({
    worker: { id: "rn-rev-ret-pass", profile: "Review", labels: { role: "worker", profile: "Review", "vs.review-tip": tipPass } },
    workerText: `PASS 0/1/0 ${tipPass}\n\nFindings:\n- M1 [ui] src/a.tsx:10 polish spacing`,
  });
  const failVerdict = attestedVerdict({
    worker: { id: "rn-rev-ret-fail", profile: "Review", labels: { role: "worker", profile: "Review", "vs.review-tip": tipFail } },
    workerText: `FAIL 1/0/0 ${tipFail}\n\nFindings:\n- H1 [auth] server/b.mjs:20 bypasses PASS check`,
  });
  const rows = [
    {
      ts: new Date(now - 20_000).toISOString(),
      agent: "rn-rev-ret-pass",
      lane: "bug-chaser",
      type: "done",
      text: `PASS 0/1/0 ${tipPass} reviewer=Review\nM1 [ui] src/a.tsx:10 polish spacing\nL1 [style] src/b.tsx:5 typo`,
      verdict: passVerdict,
    },
    {
      ts: new Date(now - 10_000).toISOString(),
      agent: "rn-rev-ret-fail",
      lane: "bug-chaser",
      type: "done",
      text: `FAIL 1/0/0 ${tipFail} reviewer=Review\nH1 [auth] server/b.mjs:20 bypasses PASS check`,
      verdict: failVerdict,
    },
  ];
  writeFileSync(path.join(h, "teams", "vibesquad", "log.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  const digest = await buildReturnDigest({ since, project: "vibesquad", rootDir: root, homeDir: h, now });
  const entries = digest.projects[0].changes.flatMap((g) => g.entries);
  assert.equal(entries.length, 1, `only recorded PASS should appear in changes (recorded FAIL mentioning PASS must not), got: ${JSON.stringify(entries)}`);
  assert.equal(entries[0].kind, "pass");
  assert.ok(!entries[0].text.includes("\n"), `away digest entry must stay one line, got: ${JSON.stringify(entries[0].text)}`);
  assert.match(entries[0].text, new RegExp(`^PASS 0/1/0 ${tipPass}`));
});

// --- L1: sweep-path replay tests for card filing (:10451 live sweep and :10485 silent/old-report sweep) ---

test("L1: sweep paths file one Mediums card and replay creates no duplicate (live and old/silent paths)", async () => {
  const now = Date.now();
  const recentIso = new Date(now - 60_000).toISOString();
  const oldIso = new Date(now - 6 * 60 * 60_000).toISOString();

  // Path 1 (:10451): recent completed review missed by turn_ended -> live sweep logs done + files 1 card; replay dedupes.
  clearTeamLog();
  const liveRevId = "rn-rev-l1-sweep-live";
  const liveTip = "9999999999999999999999999999999999999991";
  const liveText = `PASS 0/1/0 ${liveTip}\n\nFindings:\n- M1 [sweep] server/a.mjs:12 missed on live sweep`;
  const fLive = makeFakeBackend({
    reviewerId: liveRevId,
    reviewerText: liveText,
    reviewerLabels: {
      "vs.review-branch": "bug-l1-sweep-live",
      "vs.review-tip": liveTip,
    },
  });
  fLive.agents.get(liveRevId).createdAt = recentIso;
  fLive.agents.get(liveRevId).lastProgressAt = recentIso;

  const cardsBeforeLive = readInboxCards(VS_HOME).filter((c) => c.source === "review-mediums").length;
  const hostLive1 = await createRunnerHookHost(fLive.backend, { startWatcher: false, pollMs: 20, log: () => {} });
  try {
    await hostLive1.dispose.sweepDoneWorkers(now);
  } finally {
    hostLive1.dispose();
  }
  const liveDone = readTeamLog().find((e) => e.type === "done" && e.agent === liveRevId);
  assert.ok(liveDone && !liveDone.silent, "live sweep path (:10451) writes non-silent done entry");
  const afterLive1 = readInboxCards(VS_HOME).filter((c) => c.source === "review-mediums");
  assert.equal(afterLive1.length, cardsBeforeLive + 1, "live sweep path files exactly 1 Mediums card");

  // Replay on a fresh host (clearing log to force sweep recovery to run again) -> requestId dedupes!
  clearTeamLog();
  const hostLive2 = await createRunnerHookHost(fLive.backend, { startWatcher: false, pollMs: 20, log: () => {} });
  try {
    await hostLive2.dispose.sweepDoneWorkers(now);
  } finally {
    hostLive2.dispose();
  }
  const afterLive2 = readInboxCards(VS_HOME).filter((c) => c.source === "review-mediums");
  assert.equal(afterLive2.length, cardsBeforeLive + 1, "live sweep replay must not create a second card");

  // Path 2 (:10485): old (>4h) completed review -> silent sweep logs silent done + files 1 card; replay dedupes.
  clearTeamLog();
  const oldRevId = "rn-rev-l1-sweep-old";
  const oldTip = "9999999999999999999999999999999999999992";
  const oldText = `PASS 0/1/0 ${oldTip}\n\nFindings:\n- M1 [sweep] server/b.mjs:34 missed on old silent sweep`;
  const fOld = makeFakeBackend({
    reviewerId: oldRevId,
    reviewerText: oldText,
    reviewerLabels: {
      "vs.review-branch": "bug-l1-sweep-old",
      "vs.review-tip": oldTip,
    },
  });
  fOld.agents.get(oldRevId).createdAt = oldIso;
  fOld.agents.get(oldRevId).lastProgressAt = oldIso;

  const cardsBeforeOld = readInboxCards(VS_HOME).filter((c) => c.source === "review-mediums").length;
  const hostOld1 = await createRunnerHookHost(fOld.backend, { startWatcher: false, pollMs: 20, log: () => {} });
  try {
    await hostOld1.dispose.sweepDoneWorkers(now);
  } finally {
    hostOld1.dispose();
  }
  const oldDone = readTeamLog().find((e) => e.type === "done" && e.agent === oldRevId);
  assert.ok(oldDone && oldDone.silent === true, "old-report sweep path (:10485) writes silent done entry");
  const afterOld1 = readInboxCards(VS_HOME).filter((c) => c.source === "review-mediums");
  assert.equal(afterOld1.length, cardsBeforeOld + 1, "old/silent sweep path files exactly 1 Mediums card");

  // Replay on a fresh host -> requestId dedupes!
  clearTeamLog();
  fOld.agents.get(oldRevId).archivedAt = null;
  const hostOld2 = await createRunnerHookHost(fOld.backend, { startWatcher: false, pollMs: 20, log: () => {} });
  try {
    await hostOld2.dispose.sweepDoneWorkers(now);
  } finally {
    hostOld2.dispose();
  }
  const afterOld2 = readInboxCards(VS_HOME).filter((c) => c.source === "review-mediums");
  assert.equal(afterOld2.length, cardsBeforeOld + 1, "old/silent sweep replay must not create a second card");
});

// --- Bug815 P1/L1/L2: inline turn_ended must not record PASS or file a card on CONTINUE: ---

test("Bug815 P1/L1/L2: inline turn_ended refuses PASS+CONTINUE (wakes lead, no card), keeps normal PASS and FAIL+CONTINUE", async () => {
  const passContTip = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1";
  const passOkTip = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2";
  const failContTip = "ccccccccccccccccccccccccccccccccccccccc3";
  const multiMsgTip = "ddddddddddddddddddddddddddddddddddddddd4";

  // 1) PASS then CONTINUE: -> no PASS recorded, no Mediums card, log says unfinished, lead is woken.
  clearTeamLog();
  const cardsBefore1 = readInboxCards(VS_HOME).filter((c) => c.source === "review-mediums").length;
  const passContId = "rn-rev-inline-pass-cont";
  const passContText = [
    `PASS 0/1/0 ${passContTip}`,
    "",
    "Findings:",
    "- M1 [state] server/foo.mjs:10 needs cleanup",
    "",
    "CONTINUE: run the tests",
  ].join("\n");
  const f1 = makeFakeBackend({
    reviewerId: passContId,
    reviewerText: passContText,
    reviewerLabels: { "vs.review-branch": "bug-inline-pass-cont", "vs.review-tip": passContTip },
  });
  const host1 = await createRunnerHookHost(f1.backend, {
    startWatcher: false,
    pollMs: 20,
    deps: { debounceMs: 20, leadWakeCooldownMs: 0 },
    log: () => {},
  });
  try {
    host1.scanLogs(true);
    await host1.emit("agent.turn_ended", {
      agent: await f1.backend.getAgent(passContId),
      turnId: "t1",
      outcome: { kind: "completed" },
    });
    host1.scanLogs(false);
    await waitFor(() => f1.sends.length > 0, 3000, "lead wake for unfinished PASS+CONTINUE review");
  } finally {
    host1.dispose();
  }
  const log1 = readTeamLog();
  const done1 = log1.find((e) => e.type === "done" && e.agent === passContId);
  assert.ok(done1, "inline turn_ended still logs a done entry for PASS+CONTINUE");
  assert.match(done1.text, /^NO-VERDICT: unfinished review \(CONTINUE: run the tests\)/, `log must say unfinished: ${done1.text}`);
  assert.equal(done1.verdict, undefined, "PASS+CONTINUE must NOT record a verdict");
  assert.equal(entryVerdict(done1), null, "entryVerdict must be null for PASS+CONTINUE");
  assert.deepEqual(recordedVerdictsForTip(log1, passContTip), [], "recordedVerdictsForTip must not count PASS+CONTINUE");
  assert.equal(latestRecordedVerdict(log1, passContTip), null, "latestRecordedVerdict must not count PASS+CONTINUE");
  assert.equal(
    readInboxCards(VS_HOME).filter((c) => c.source === "review-mediums").length,
    cardsBefore1,
    "PASS+CONTINUE must NOT file a Mediums card",
  );
  assert.match(f1.sends[0].text, /unfinished review \(CONTINUE: run the tests\)/, `lead wake must report unfinished review: ${f1.sends[0].text}`);

  // 2) Normal PASS (no CONTINUE:) -> still recorded and still files 1 Mediums card.
  clearTeamLog();
  const cardsBefore2 = readInboxCards(VS_HOME).filter((c) => c.source === "review-mediums").length;
  const passOkId = "rn-rev-inline-pass-ok";
  const passOkText = [
    `PASS 0/1/0 ${passOkTip}`,
    "",
    "Findings:",
    "- M1 [state] server/bar.mjs:20 add regression test",
  ].join("\n");
  const f2 = makeFakeBackend({
    reviewerId: passOkId,
    reviewerText: passOkText,
    reviewerLabels: { "vs.review-branch": "bug-inline-pass-ok", "vs.review-tip": passOkTip },
  });
  const host2 = await createRunnerHookHost(f2.backend, { startWatcher: false, pollMs: 20, log: () => {} });
  try {
    await host2.emit("agent.turn_ended", {
      agent: await f2.backend.getAgent(passOkId),
      turnId: "t1",
      outcome: { kind: "completed" },
    });
  } finally {
    host2.dispose();
  }
  const log2 = readTeamLog();
  const done2 = log2.find((e) => e.type === "done" && e.agent === passOkId);
  assert.ok(done2, "normal PASS writes a done entry");
  assert.equal(entryVerdict(done2)?.verdict, "PASS", "normal PASS verdict is still recorded");
  assert.equal(recordedVerdictsForTip(log2, passOkTip).length, 1, "normal PASS is counted by recordedVerdictsForTip");
  assert.equal(
    readInboxCards(VS_HOME).filter((c) => c.source === "review-mediums").length,
    cardsBefore2 + 1,
    "normal PASS with Medium still files 1 card",
  );

  // 3) FAIL then CONTINUE: -> FAIL is still recorded, no Mediums card.
  clearTeamLog();
  const cardsBefore3 = readInboxCards(VS_HOME).filter((c) => c.source === "review-mediums").length;
  const failContId = "rn-rev-inline-fail-cont";
  const failContText = [
    `FAIL 1/1/0 ${failContTip}`,
    "",
    "Findings:",
    "- H1 [auth] server/auth.mjs:42 missing check",
    "- M1 [state] server/auth.mjs:60 stale cache",
    "",
    "CONTINUE: finish remaining files",
  ].join("\n");
  const f3 = makeFakeBackend({
    reviewerId: failContId,
    reviewerText: failContText,
    reviewerLabels: { "vs.review-branch": "bug-inline-fail-cont", "vs.review-tip": failContTip },
  });
  const host3 = await createRunnerHookHost(f3.backend, { startWatcher: false, pollMs: 20, log: () => {} });
  try {
    await host3.emit("agent.turn_ended", {
      agent: await f3.backend.getAgent(failContId),
      turnId: "t1",
      outcome: { kind: "completed" },
    });
  } finally {
    host3.dispose();
  }
  const log3 = readTeamLog();
  const done3 = log3.find((e) => e.type === "done" && e.agent === failContId);
  assert.ok(done3, "FAIL+CONTINUE writes a done entry");
  assert.equal(entryVerdict(done3)?.verdict, "FAIL", "FAIL+CONTINUE must still record FAIL");
  assert.equal(recordedVerdictsForTip(log3, failContTip).length, 1, "FAIL+CONTINUE is counted by recordedVerdictsForTip");
  assert.equal(
    readInboxCards(VS_HOME).filter((c) => c.source === "review-mediums").length,
    cardsBefore3,
    "FAIL+CONTINUE must not file a Mediums card",
  );

  // 4) Multi-message turn: PASS in message 1, CONTINUE: in message 2 -> no PASS recorded, no card.
  clearTeamLog();
  const multiId = "rn-rev-inline-multi-cont";
  const f4 = makeFakeBackend({
    reviewerId: multiId,
    reviewerText: `PASS 0/1/0 ${multiMsgTip}\n\nFindings:\n- M1 [ui] src/x.tsx:5 align badge`,
    reviewerLabels: { "vs.review-branch": "bug-inline-multi-cont", "vs.review-tip": multiMsgTip },
  });
  f4.push(multiId, { type: "assistant_message", text: "CONTINUE: check mobile viewport" }, { turnEnd: true });
  const host4 = await createRunnerHookHost(f4.backend, { startWatcher: false, pollMs: 20, log: () => {} });
  try {
    await host4.emit("agent.turn_ended", {
      agent: await f4.backend.getAgent(multiId),
      turnId: "t1",
      outcome: { kind: "completed" },
    });
  } finally {
    host4.dispose();
  }
  const log4 = readTeamLog();
  const done4 = log4.find((e) => e.type === "done" && e.agent === multiId);
  assert.ok(done4, "multi-message PASS+CONTINUE writes done entry");
  assert.match(done4.text, /^NO-VERDICT: unfinished review \(CONTINUE: check mobile viewport\)/);
  assert.deepEqual(recordedVerdictsForTip(log4, multiMsgTip), []);
  assert.equal(
    readInboxCards(VS_HOME).filter((c) => c.source === "review-mediums").length,
    cardsBefore3,
    "multi-message PASS+CONTINUE must NOT file a card",
  );
});

test("Bug815 P1: direct verdict readers (evaluateVerdictGate, runnerRecordVerdict, reviewVerdict, digestVerdictText, classifyVerdict) refuse PASS+CONTINUE and keep FAIL+CONTINUE", () => {
  const tip = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee5";
  const agent = {
    id: "rn-rev-direct",
    profile: "Review",
    labels: { role: "worker", profile: "Review", "vs.review-branch": "bug-direct", "vs.review-tip": tip },
  };
  const passCont = `PASS 0/1/0 ${tip}\n\nFindings:\n- M1 [state] server/a.mjs:10 issue\n\nCONTINUE: finish suite`;
  const failCont = `FAIL 1/0/0 ${tip}\n\nFindings:\n- H1 [auth] server/b.mjs:20 bug\n\nCONTINUE: check more`;

  assert.equal(reviewVerdict(passCont), null, "reviewVerdict rejects PASS+CONTINUE");
  assert.equal(attestedVerdict({ worker: agent, workerText: passCont }), null, "attestedVerdict rejects PASS+CONTINUE");
  const gatePass = evaluateVerdictGate({ agent, lastMessage: passCont, tip, branch: "bug-direct" });
  assert.equal(gatePass.ok, false, "vs verdict gate refuses PASS+CONTINUE");
  assert.match(gatePass.reason, /unfinished review/i);
  assert.equal(runnerRecordVerdict({ agent, lastMessage: passCont, tip }), null, "runnerRecordVerdict refuses PASS+CONTINUE");
  const digPass = digestVerdictText({ workerText: passCont, digestText: `PASS 0/1/0 ${tip} ok`, reviewer: true, profile: "Review" });
  assert.equal(digPass.noVerdict, true);
  assert.match(digPass.text, /^NO-VERDICT: unfinished review \(CONTINUE: finish suite\)/);
  const clsPass = classifyVerdict({
    text: passCont,
    reviewed: { commit: tip, artifactHash: "a".repeat(64) },
    current: { commit: tip, artifactHash: "a".repeat(64) },
    resolve: (s) => (tip.startsWith(s) ? tip : null),
  });
  assert.equal(clsPass.status, "unreadable");
  assert.match(clsPass.reason, /unfinished review/i);

  assert.equal(reviewVerdict(failCont)?.verdict, "FAIL", "reviewVerdict keeps FAIL+CONTINUE");
  assert.equal(evaluateVerdictGate({ agent, lastMessage: failCont, tip, branch: "bug-direct" }).code, 1, "gate returns FAIL for FAIL+CONTINUE");
  assert.equal(runnerRecordVerdict({ agent, lastMessage: failCont, tip })?.verdict, "FAIL", "runnerRecordVerdict keeps FAIL+CONTINUE");
});

test("Bug815 L3: wake cut applies to reviewer done entries without a recorded verdict, not non-reviewer done entries", async () => {
  // 1) NO-VERDICT untyped-FAIL review with multi-line findings (no verdict field).
  clearTeamLog();
  const revId = "rn-rev-l3-noverdict";
  const f1 = makeFakeBackend({ reviewerId: revId, reviewerText: "VERDICT: FAIL 1/1/0\nH1 server/x.mjs:10 bad" });
  const host1 = await createRunnerHookHost(f1.backend, {
    startWatcher: false,
    deps: { debounceMs: 20, leadWakeCooldownMs: 0 },
    log: () => {},
  });
  try {
    host1.scanLogs(true);
    appendLog(
      "vibesquad",
      {
        agent: revId,
        lane: "bug-chaser",
        type: "done",
        text: "NO-VERDICT: untyped FAIL (no PASS|FAIL H/M/L <target> line): VERDICT: FAIL 1/1/0\nH1 [auth] server/x.mjs:10 long finding detail\nM1 [state] server/y.mjs:20 second detail",
        refs: [revId],
      },
      { maxText: REVIEW_FINDINGS_MAX },
    );
    host1.scanLogs(false);
    await waitFor(() => f1.sends.length > 0, 3000, "NO-VERDICT reviewer wake");
    const wake = f1.sends[0].text;
    assert.match(wake, /\(2 findings in log\)/, `NO-VERDICT reviewer wake must collapse findings: ${wake}`);
    assert.ok(!wake.includes("server/x.mjs:10"), `wake must not inline findings: ${wake}`);
  } finally {
    host1.dispose();
  }

  // 2) Non-reviewer done entry with multi-line text keeps all lines and no findings hint.
  clearTeamLog();
  const implId = "rn-impl-l3-keep";
  const f2 = makeFakeBackend({ reviewerId: "rn-rev-l3-unused", reviewerText: "ok" });
  f2.agents.set(implId, {
    id: implId,
    title: "Implement feature",
    status: "idle",
    cwd: CWD,
    provider: "claude",
    model: "claude-sonnet-4-6",
    archivedAt: null,
    labels: { team: "vibesquad", lane: "bug-chaser", role: "worker", job: "impl", profile: "Implement" },
    createdAt: new Date(Date.now() - 30_000).toISOString(),
  });
  const host2 = await createRunnerHookHost(f2.backend, {
    startWatcher: false,
    deps: { debounceMs: 20, leadWakeCooldownMs: 0 },
    log: () => {},
  });
  try {
    host2.scanLogs(true);
    appendLog("vibesquad", {
      agent: implId,
      lane: "bug-chaser",
      type: "done",
      text: "PASS: Implemented foo\nLine 2: details kept for impl worker.",
      refs: [implId],
    });
    host2.scanLogs(false);
    await waitFor(() => f2.sends.length > 0, 3000, "non-reviewer done wake");
    const wake = f2.sends[0].text;
    assert.ok(wake.includes("Line 2: details kept"), `non-reviewer done wake must keep lines: ${wake}`);
    assert.ok(!/finding[s]? in log/i.test(wake), `non-reviewer done wake must not say findings in log: ${wake}`);
  } finally {
    host2.dispose();
  }

  // 3) Reviewer done entry with no verdict field and no NO-VERDICT prefix (identified via agent snapshot).
  clearTeamLog();
  const revId3 = "rn-rev-l3-snap";
  const f3 = makeFakeBackend({ reviewerId: revId3, reviewerText: "ok" });
  const host3 = await createRunnerHookHost(f3.backend, {
    startWatcher: false,
    deps: { debounceMs: 20, leadWakeCooldownMs: 0 },
    log: () => {},
  });
  try {
    host3.scanLogs(true);
    appendLog(
      "vibesquad",
      {
        agent: revId3,
        lane: "bug-chaser",
        type: "done",
        text: "FAIL: malformed summary\nH1 [bug] server/z.mjs:99 should stay in log only",
        refs: [revId3],
      },
      { maxText: REVIEW_FINDINGS_MAX },
    );
    host3.scanLogs(false);
    await waitFor(() => f3.sends.length > 0, 3000, "reviewer snap wake");
    const wake = f3.sends[0].text;
    assert.match(wake, /\(1 finding in log\)/, `reviewer done wake without verdict/NO-VERDICT must still cut: ${wake}`);
    assert.ok(!wake.includes("server/z.mjs:99"), `wake must not inline findings: ${wake}`);
  } finally {
    host3.dispose();
  }
});

test("Bug815 L4: extractReviewFindings strips ANSI escapes and control/format chars", () => {
  const raw = [
    "Findings:",
    "- M1 [sec] \x1b[31mred\x1b[0m\u0007\u200b\u202e server/foo.mjs:12 bad escape",
  ].join("\n");
  const out = extractReviewFindings(raw);
  assert.equal(out.length, 1);
  assert.ok(!out[0].text.includes("\x1b"), `ANSI escape leaked: ${JSON.stringify(out[0].text)}`);
  assert.ok(!out[0].text.includes("[31m"), `CSI payload leaked: ${JSON.stringify(out[0].text)}`);
  assert.ok(!/[\p{Cc}\p{Cf}]/u.test(out[0].text), `control/format chars leaked: ${JSON.stringify(out[0].text)}`);
  assert.ok(out[0].text.includes("red server/foo.mjs:12 bad escape"), `clean text preserved: ${out[0].text}`);
});
