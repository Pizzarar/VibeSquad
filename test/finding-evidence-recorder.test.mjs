import "./helpers/clean-env.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import {
  buildFindingEvidenceV1,
  extractFindingEvidenceBlock,
  FINDING_EVIDENCE_MAX_BYTES,
  resolveRegisteredReviewRepo,
  resolveReviewTargetBinding,
  REVIEW_FINDING_EVIDENCE_TEXT,
  validateFindingEvidenceV1,
} from "../server/finding-evidence.mjs";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { appendLog, createPlugin } from "../server/hooks/agent-duties.ts";
import { handleProvidersApi } from "../server/providers-catalog.mjs";
import { createVibesquadMiddleware, digestLogRecord } from "../server/vibesquad-api.mjs";
import { ownerHeaders } from "./helpers/local-owner.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function testTmpRoot() {
  const base = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || path.join(homedir(), ".cache", "vs-test-tmp") || tmpdir();
  mkdirSync(base, { recursive: true });
  return mkdtempSync(path.join(base, "vs-finding-ev-"));
}

function initGitRepoWithWorktree(rootDir, branch = "unit-demo") {
  const repoDir = path.join(rootDir, "demo-repo");
  const wtDir = path.join(rootDir, "worktrees", "demo-repo", branch);
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(path.dirname(wtDir), { recursive: true });
  const git = (cwd, args) => execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();

  git(repoDir, ["init", "-b", "master"]);
  writeFileSync(path.join(repoDir, "app.mjs"), "export const x = 1;\n");
  git(repoDir, ["add", "app.mjs"]);
  git(repoDir, ["commit", "-m", "base"]);
  const baseTip = git(repoDir, ["rev-parse", "HEAD"]);

  git(repoDir, ["worktree", "add", "-b", branch, wtDir, "master"]);
  writeFileSync(path.join(wtDir, "app.mjs"), "export const x = 2;\n");
  git(wtDir, ["add", "app.mjs"]);
  git(wtDir, ["commit", "-m", "first review target"]);
  const tip1 = git(wtDir, ["rev-parse", "HEAD"]);

  writeFileSync(path.join(wtDir, "app.mjs"), "export const x = 3;\n");
  git(wtDir, ["add", "app.mjs"]);
  git(wtDir, ["commit", "-m", "second review target"]);
  const tip2 = git(wtDir, ["rev-parse", "HEAD"]);

  return {
    repoDir: realpathSync(repoDir),
    wtDir: realpathSync(wtDir),
    branch,
    baseTip,
    tip1,
    tip2,
  };
}

function projectCompletedTurn(finalText, idleSeq, promptText = "Review branch unit-demo") {
  const events = [
    { seq: 0, ts: 999, type: "created", provider: "gemini" },
    { seq: 1, ts: 1000, type: "input", text: promptText },
    { seq: 2, ts: 1001, type: "status", status: "running" },
    { seq: 3, ts: 1002, type: "output", text: finalText },
    { seq: 4, ts: 1003, type: "turn_done", stopReason: "end_turn" },
    { seq: idleSeq, ts: 1004, type: "status", status: "idle" },
  ];
  return toTimeline(events);
}

function readSquadLog(vsHome, teamId = "vibesquad") {
  const file = path.join(vsHome, "teams", teamId, "log.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function withIsolatedEnv(fn) {
  return async (t) => {
    const root = testTmpRoot();
    const vsHome = path.join(root, "vs-home");
    mkdirSync(vsHome, { recursive: true });
    const prevHome = process.env.VIBESQUAD_HOME;
    const prevRoot = process.env.VIBESQUAD_ROOT;
    const prevTeams = process.env.VIBESQUAD_TEAMS_FILE;
    const prevIgnore = process.env.VIBESQUAD_IGNORE_HOME_TEAMS;
    process.env.VIBESQUAD_HOME = vsHome;
    delete process.env.VIBESQUAD_TEAMS_FILE;
    delete process.env.VIBESQUAD_IGNORE_HOME_TEAMS;
    try {
      await fn({ root, vsHome }, t);
    } finally {
      if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
      else process.env.VIBESQUAD_HOME = prevHome;
      if (prevRoot === undefined) delete process.env.VIBESQUAD_ROOT;
      else process.env.VIBESQUAD_ROOT = prevRoot;
      if (prevTeams === undefined) delete process.env.VIBESQUAD_TEAMS_FILE;
      else process.env.VIBESQUAD_TEAMS_FILE = prevTeams;
      if (prevIgnore === undefined) delete process.env.VIBESQUAD_IGNORE_HOME_TEAMS;
      else process.env.VIBESQUAD_IGNORE_HOME_TEAMS = prevIgnore;
      rmSync(root, { recursive: true, force: true });
    }
  };
}

function createHookHarness(agents, { timelineByAgent, deps = {} } = {}) {
  const listeners = new Map();
  const logs = [];
  const paseo = {
    agents: {
      async list() {
        return { entries: [...agents.values()].map((agent) => ({ agent })) };
      },
      ref(id) {
        return {
          async refresh() {
            const a = agents.get(id);
            return a ? { agent: a } : null;
          },
          timeline: {
            async refetch() {
              return { entries: timelineByAgent.get(id) ?? [] };
            },
          },
          async send() {},
        };
      },
      async create() {
        throw new Error("spawnDigest must not spawn a digest agent");
      },
    },
  };
  const server = {
    paseo,
    log(msg) { logs.push(msg); },
    before() { return () => {}; },
    on(event, cb) {
      const list = listeners.get(event) ?? [];
      list.push(cb);
      listeners.set(event, list);
      return () => {};
    },
  };
  const plugin = createPlugin({
    debounceMs: 10,
    retryBaseMs: 10,
    watchIntervalMs: 60_000,
    startWatcher: false,
    watchSets: false,
    setLabels: async () => {},
    archiveAgent: async () => {},
    queueInboxCard: async () => ({ ok: true }),
    ...deps,
  });
  const stop = plugin(server);
  return {
    stop,
    paseo,
    logs,
    async emit(event, payload) {
      for (const cb of listeners.get(event) ?? []) {
        await cb(payload, { paseo });
      }
    },
  };
}

test("extractFindingEvidenceBlock & validateFindingEvidenceV1 enforce exact V1 schema and bounds", () => {
  const validFinal = [
    "FAIL 0/2/0 abcdef1234567890abcdef1234567890abcdef12",
    "",
    "Findings:",
    "- [M] F1: missing guard",
    "",
    "````markdown",
    "Example ignored nested fence:",
    "```vs:finding-evidence",
    "{\"v\":999}",
    "```",
    "````",
    "",
    "```vs:finding-evidence",
    JSON.stringify({
      v: 1,
      findings: ["F1", "F2_alt-1"],
      dispositions: [
        {
          prior: { reviewer: "rn-prior-1", turnId: "42", findingId: "P1" },
          state: "fixed",
          evidence: { kind: "reviewed-tip-file-line", path: "server/app.mjs", line: 15 },
        },
        {
          prior: { reviewer: "rn-prior-1", turnId: "42", findingId: "P2" },
          state: "false",
          evidence: { kind: "reviewed-tip-file-line", path: "src/ui/card.tsx", line: 1000000 },
        },
      ],
    }),
    "```",
  ].join("\n");

  const ex = extractFindingEvidenceBlock(validFinal);
  assert.equal(ex.found, true);
  assert.equal(ex.valid, true);
  assert.deepEqual(ex.block?.findings, ["F1", "F2_alt-1"]);
  assert.equal(ex.block?.dispositions.length, 2);

  const built = buildFindingEvidenceV1({
    parsedBlock: ex.block,
    reviewer: "rn-rev-2",
    turnId: "99",
    repoId: "/repo/demo",
    branch: "unit-demo",
    tip: "a".repeat(40),
  });
  assert.ok(built);
  assert.equal(built.v, 1);
  assert.equal(built.reviewer, "rn-rev-2");
  assert.equal(built.turnId, "99");

  // Absent block
  assert.equal(extractFindingEvidenceBlock("PASS 0/0/0 " + "a".repeat(40)).found, false);

  // Multiple blocks rejected
  const dupBlocks = [
    "```vs:finding-evidence",
    '{"v":1,"findings":["F1"],"dispositions":[]}',
    "```",
    "```vs:finding-evidence",
    '{"v":1,"findings":["F2"],"dispositions":[]}',
    "```",
  ].join("\n");
  assert.equal(extractFindingEvidenceBlock(dupBlocks).valid, false);

  // Extra top-level key rejected
  const extraKey = "```vs:finding-evidence\n" + JSON.stringify({
    v: 1,
    findings: [],
    dispositions: [],
    reviewer: "spoofed",
  }) + "\n```";
  assert.equal(extractFindingEvidenceBlock(extraKey).valid, false);

  // Duplicate local finding IDs rejected
  const dupIds = "```vs:finding-evidence\n" + JSON.stringify({
    v: 1,
    findings: ["F1", "F1"],
    dispositions: [],
  }) + "\n```";
  assert.equal(extractFindingEvidenceBlock(dupIds).valid, false);

  // >32 findings rejected
  const tooMany = "```vs:finding-evidence\n" + JSON.stringify({
    v: 1,
    findings: Array.from({ length: 33 }, (_, i) => `F${i}`),
    dispositions: [],
  }) + "\n```";
  assert.equal(extractFindingEvidenceBlock(tooMany).valid, false);

  // Waived state rejected
  const waived = "```vs:finding-evidence\n" + JSON.stringify({
    v: 1,
    findings: [],
    dispositions: [{
      prior: { reviewer: "rn-1", turnId: "1", findingId: "F1" },
      state: "waived",
      evidence: { kind: "reviewed-tip-file-line", path: "a.js", line: 1 },
    }],
  }) + "\n```";
  assert.equal(extractFindingEvidenceBlock(waived).valid, false);

  // Bad paths / lines / turnIds rejected
  for (const badPath of ["/abs.js", "../up.js", "./dot.js", "a//b.js", "a\\b.js", "C:a.js", "a.js/", "x".repeat(241)]) {
    const raw = "```vs:finding-evidence\n" + JSON.stringify({
      v: 1,
      findings: [],
      dispositions: [{
        prior: { reviewer: "rn-1", turnId: "1", findingId: "F1" },
        state: "fixed",
        evidence: { kind: "reviewed-tip-file-line", path: badPath, line: 1 },
      }],
    }) + "\n```";
    assert.equal(extractFindingEvidenceBlock(raw).valid, false, `bad path should fail: ${badPath}`);
  }
  for (const badLine of [0, -5, 1.5, 1_000_001, "10"]) {
    const raw = "```vs:finding-evidence\n" + JSON.stringify({
      v: 1,
      findings: [],
      dispositions: [{
        prior: { reviewer: "rn-1", turnId: "1", findingId: "F1" },
        state: "fixed",
        evidence: { kind: "reviewed-tip-file-line", path: "a.js", line: badLine },
      }],
    }) + "\n```";
    assert.equal(extractFindingEvidenceBlock(raw).valid, false, `bad line should fail: ${badLine}`);
  }
  for (const badTurn of ["", "01", "-1", "12a", "1".repeat(21)]) {
    const raw = "```vs:finding-evidence\n" + JSON.stringify({
      v: 1,
      findings: [],
      dispositions: [{
        prior: { reviewer: "rn-1", turnId: badTurn, findingId: "F1" },
        state: "fixed",
        evidence: { kind: "reviewed-tip-file-line", path: "a.js", line: 1 },
      }],
    }) + "\n```";
    assert.equal(extractFindingEvidenceBlock(raw).valid, false, `bad turnId should fail: ${badTurn}`);
  }

  // Oversized > 16 KiB encoded record rejected
  const hugeDisps = Array.from({ length: 32 }, (_, i) => ({
    prior: { reviewer: "r".repeat(128), turnId: "1".repeat(20), findingId: `F${String(i).padStart(2, "0")}_${"x".repeat(20)}` },
    state: "fixed",
    evidence: { kind: "reviewed-tip-file-line", path: `dir/${"p".repeat(230)}.mjs`, line: i + 1 },
  }));
  const oversized = {
    v: 1,
    reviewer: "r".repeat(128),
    turnId: "1".repeat(20),
    repoId: "/repo/" + "z".repeat(100),
    branch: "b".repeat(256),
    tip: "a".repeat(64),
    findings: Array.from({ length: 32 }, (_, i) => `G${String(i).padStart(2, "0")}_${"y".repeat(20)}`),
    dispositions: hugeDisps,
  };
  assert.ok(Buffer.byteLength(JSON.stringify(oversized), "utf8") > FINDING_EVIDENCE_MAX_BYTES);
  assert.equal(validateFindingEvidenceV1(oversized), null);
});

test(
  "E2b recorder hook: records versioned metric + done reviewCompletionTurnId for prior FAIL and successor PASS, handles watch suppression, replay, multi-turn, failures, and guards",
  withIsolatedEnv(async ({ root, vsHome }, t) => {
    const git = initGitRepoWithWorktree(root, "unit-demo");
    const unregisteredRepo = initGitRepoWithWorktree(path.join(root, "unreg"), "unit-unreg");
    process.env.VIBESQUAD_ROOT = git.repoDir;

    writeFileSync(path.join(vsHome, "teams.json"), JSON.stringify({
      teams: [{
        id: "vibesquad",
        name: "VibeSquad",
        paths: [git.repoDir],
        lanes: [{ id: "usage", name: "Usage", code: "Usa", paths: [git.repoDir] }],
      }],
    }));

    const agents = new Map();
    const timelineByAgent = new Map();
    const h = createHookHarness(agents, { timelineByAgent });
    const exportDay = "2026-01-15";
    const reviewAt = Date.parse(exportDay);
    const usageRows = async (expected = 2) => {
      let response;
      await handleProvidersApi({
        method: "GET",
        url: `/__vibesquad/providers/usage-export?format=json&squad=vibesquad&since=${exportDay}&until=${exportDay}`,
      }, {}, {
        home: vsHome,
        git: () => "",
        sendJson: (_res, status, body) => { response = { status, json: JSON.parse(JSON.stringify(body)) }; },
      });
      assert.equal(response.status, 200, JSON.stringify(response.json));
      assert.equal(response.json.ok, true);
      const { total, rows } = response.json.reviewVerdictEvidence;
      assert.equal(total, expected);
      assert.equal(rows.length, expected);
      return rows;
    };

    try {
      t.mock.timers.enable({ apis: ["Date"], now: reviewAt });
      // 1. Prior Review (FAIL with two local findings F1, F2)
      const rev1Final = [
        `FAIL 0/2/0 ${git.tip1.slice(0, 10)}`,
        "- [M] F1: missing check in app.mjs",
        "- [M] F2: dead branch in app.mjs",
        "```vs:finding-evidence",
        JSON.stringify({ v: 1, findings: ["F1", "F2"], dispositions: [] }),
        "```",
      ].join("\n");
      const ordinaryChainProvenance = {
        createdRespawnOf: null,
        respawnOfMalformed: false,
        respawnOfMutated: false,
        createdRespawnedAs: false,
        respawnedAsMutated: false,
        targetStampSeen: false,
      };
      const rev1 = {
        id: "rn-rev-1",
        title: "Usa1 · Review - Gemini",
        profile: "Review - Gemini",
        role: "worker",
        cwd: git.wtDir,
        status: "idle",
        chainProvenance: { ...ordinaryChainProvenance },
        labels: {
          team: "vibesquad",
          lane: "usage",
          role: "worker",
          job: "review unit-demo",
          profile: "Review - Gemini",
          branch: git.branch,
          "vs.review-base": git.baseTip,
          "vs.review-tip": git.tip1,
          "vs.review-branch": git.branch,
        },
      };
      agents.set(rev1.id, rev1);
      timelineByAgent.set(rev1.id, projectCompletedTurn(rev1Final, 12));
      await h.emit("agent.turn_ended", { agent: rev1, outcome: { kind: "completed" }, turnId: "12" });

      // 2. Successor Review (PASS resolving F1 as fixed and F2 as false)
      const rev2Final = [
        `PASS 0/0/0 ${git.tip2}`,
        "Both prior findings verified.",
        "```vs:finding-evidence",
        JSON.stringify({
          v: 1,
          findings: [],
          dispositions: [
            {
              prior: { reviewer: "rn-rev-1", turnId: "12", findingId: "F1" },
              state: "fixed",
              evidence: { kind: "reviewed-tip-file-line", path: "app.mjs", line: 1 },
            },
            {
              prior: { reviewer: "rn-rev-1", turnId: "12", findingId: "F2" },
              state: "false",
              evidence: { kind: "reviewed-tip-file-line", path: "app.mjs", line: 1 },
            },
          ],
        }),
        "```",
      ].join("\n");
      const rev2 = {
        id: "rn-rev-2",
        title: "Usa2 · Review - Opus",
        profile: "Review - Opus",
        role: "worker",
        cwd: git.wtDir,
        status: "idle",
        chainProvenance: { ...ordinaryChainProvenance },
        labels: {
          team: "vibesquad",
          lane: "usage",
          role: "worker",
          job: "review unit-demo",
          profile: "Review - Opus",
          branch: git.branch,
          "vs.review-base": git.tip1,
          "vs.review-tip": git.tip2,
          "vs.review-branch": git.branch,
        },
      };
      agents.set(rev2.id, rev2);
      timelineByAgent.set(rev2.id, projectCompletedTurn(rev2Final, 27));
      t.mock.timers.setTime(reviewAt + 1000);
      await h.emit("agent.turn_ended", { agent: rev2, outcome: { kind: "completed" }, turnId: "27" });

      const entries1 = readSquadLog(vsHome);
      const metrics1 = entries1.filter((e) => e.type === "metric" && e.text === REVIEW_FINDING_EVIDENCE_TEXT);
      const dones1 = entries1.filter((e) => e.type === "done");
      assert.equal(metrics1.length, 2, `logs=${JSON.stringify(h.logs)} entries=${JSON.stringify(entries1)}`);
      assert.equal(dones1.length, 2);

      const expectedRepoId = process.platform === "win32" ? git.repoDir.toLowerCase() : git.repoDir;
      assert.equal(metrics1[0].agent, "rn-rev-1");
      assert.equal(metrics1[0].lane, "usage");
      assert.deepEqual(metrics1[0].findingEvidence, {
        v: 1,
        reviewer: "rn-rev-1",
        turnId: "12",
        repoId: expectedRepoId,
        branch: git.branch,
        tip: git.tip1,
        findings: ["F1", "F2"],
        dispositions: [],
      });
      assert.equal(dones1[0].reviewCompletionTurnId, "12");
      assert.equal(dones1[0].verdict?.reviewer, "rn-rev-1");

      assert.equal(metrics1[1].agent, "rn-rev-2");
      assert.deepEqual(metrics1[1].findingEvidence, {
        v: 1,
        reviewer: "rn-rev-2",
        turnId: "27",
        repoId: expectedRepoId,
        branch: git.branch,
        tip: git.tip2,
        findings: [],
        dispositions: [
          {
            prior: { reviewer: "rn-rev-1", turnId: "12", findingId: "F1" },
            state: "fixed",
            evidence: { kind: "reviewed-tip-file-line", path: "app.mjs", line: 1 },
          },
          {
            prior: { reviewer: "rn-rev-1", turnId: "12", findingId: "F2" },
            state: "false",
            evidence: { kind: "reviewed-tip-file-line", path: "app.mjs", line: 1 },
          },
        ],
      });
      assert.equal(dones1[1].reviewCompletionTurnId, "27");

      await t.test("E2b round trip exports fixed and false from persisted inline Review completions", async () => {
        // The reader uses the runner's creation records to resolve each actor's
        // checkout. The Review metric and verdict records come from the hook.
        const runnerDir = path.join(vsHome, "runner", "agents");
        mkdirSync(runnerDir, { recursive: true });
        for (const [agent, provider] of [[rev1, "antigravity-cli"], [rev2, "claude"]]) {
          writeFileSync(path.join(runnerDir, `${agent.id}.jsonl`), JSON.stringify({
            seq: 0, type: "created", ts: reviewAt, cwd: agent.cwd, provider, meta: agent.labels,
          }) + "\n");
        }

        const [successor, prior] = await usageRows();
        assert.equal(prior.verdict, "FAIL");
        assert.equal(successor.verdict, "PASS");
        assert.deepEqual(prior.successor, {
          provenance: "inferred", reviewer: rev2.id, tip: git.tip2, at: new Date(reviewAt + 1000).toISOString(),
        });
        const repo = path.basename(git.repoDir);
        assert.deepEqual(prior.findingEvidence, {
          v: 1, reviewer: rev1.id, turnId: "12", repo, branch: git.branch, tip: git.tip1,
          findings: ["F1", "F2"], dispositions: [],
        });
        assert.deepEqual(successor.findingEvidence, {
          v: 1, reviewer: rev2.id, turnId: "27", repo, branch: git.branch, tip: git.tip2, findings: [],
          dispositions: [
            {
              prior: { reviewer: rev1.id, turnId: "12", findingId: "F1" },
              state: "fixed", evidence: { kind: "reviewed-tip-file-line", path: "app.mjs", line: 1 },
            },
            {
              prior: { reviewer: rev1.id, turnId: "12", findingId: "F2" },
              state: "false", evidence: { kind: "reviewed-tip-file-line", path: "app.mjs", line: 1 },
            },
          ],
        });
      });

      // 3. Different turn on same reviewer at same tip and verdict
      await h.emit("agent.turn_started", { agent: rev2 });
      timelineByAgent.set(rev2.id, projectCompletedTurn(rev2Final, 39));
      t.mock.timers.setTime(reviewAt + 2000);
      await h.emit("agent.turn_ended", { agent: rev2, outcome: { kind: "completed" }, turnId: "39" });
      const rev2Metrics = readSquadLog(vsHome).filter((e) => e.type === "metric" && e.text === REVIEW_FINDING_EVIDENCE_TEXT && e.agent === "rn-rev-2");
      const rev2Dones = readSquadLog(vsHome).filter((e) => e.type === "done" && e.agent === "rn-rev-2");
      assert.deepEqual(rev2Metrics.map((m) => m.findingEvidence.turnId), ["27", "39"]);
      assert.deepEqual(rev2Dones.map((d) => d.reviewCompletionTurnId), ["27", "39"]);

      await t.test("E2b round trip preserves the verdict when competing completion turns block its evidence", async () => {
        const [successor, prior] = await usageRows();
        assert.equal(successor.reviewer, rev2.id);
        assert.equal(successor.tip, git.tip2);
        assert.equal(successor.verdict, "PASS");
        assert.equal(Object.hasOwn(successor, "findingEvidence"), false);
        assert.deepEqual(prior.findingEvidence.findings, ["F1", "F2"]);
      });

      await t.test("a competing done during inline delivery wins without retaining the losing metric", async () => {
        const reviewer = { ...rev2, id: "rn-rev-race" };
        const turnId = "47";
        const winner = {
          agent: reviewer.id,
          lane: "usage",
          type: "done",
          text: "Competing completion",
          refs: [reviewer.id],
          verdict: { ...dones1[1].verdict, reviewer: reviewer.id },
        };
        agents.set(reviewer.id, reviewer);
        timelineByAgent.set(reviewer.id, projectCompletedTurn([
          `PASS 0/1/0 ${git.tip2}`,
          "- [M] F3: missing check in app.mjs",
          "```vs:finding-evidence",
          JSON.stringify({ v: 1, findings: ["F3"], dispositions: [] }),
          "```",
        ].join("\n"), Number(turnId)));
        writeFileSync(path.join(vsHome, "runner", "agents", `${reviewer.id}.jsonl`), JSON.stringify({
          seq: 0, type: "created", ts: reviewAt, cwd: reviewer.cwd, provider: "claude", meta: reviewer.labels,
        }) + "\n");
        t.mock.timers.setTime(reviewAt + 3000);
        const race = createHookHarness(agents, {
          timelineByAgent,
          deps: {
            async queueInboxCard() {
              appendLog("vibesquad", winner);
              return { ok: true };
            },
          },
        });
        try {
          await race.emit("agent.turn_ended", { agent: reviewer, outcome: { kind: "completed" }, turnId });
        } finally {
          race.stop?.();
        }
        const entries = readSquadLog(vsHome).filter((e) => e.agent === reviewer.id);
        assert.deepEqual(entries.filter((e) => e.type === "done"), [{ ts: new Date().toISOString(), ...winner }]);
        const row = (await usageRows(3)).find((e) => e.reviewer === reviewer.id);
        assert.equal(row.verdict, "PASS");
        assert.equal(row.tip, git.tip2);
        assert.equal(Object.hasOwn(row, "findingEvidence"), false);
        assert.equal(entries.filter((e) => e.text === REVIEW_FINDING_EVIDENCE_TEXT).length, 0);
      });
      t.mock.timers.reset();

      // 4. Watch / lead-delivery suppression (laneLeadHasFinal = true) retains evidence
      const revWatch = {
        ...rev1,
        id: "rn-rev-watch",
        wakeVersion: 1,
        wakeOrigins: [],
      };
      const lead = {
        id: "rn-lead-usage",
        title: "Usage Lead",
        role: "lead",
        cwd: git.repoDir,
        status: "idle",
        wakeVersion: 1,
        wakeOrigins: [],
        labels: { team: "vibesquad", lane: "usage", role: "lead" },
      };
      agents.set(revWatch.id, revWatch);
      agents.set(lead.id, lead);
      timelineByAgent.set(revWatch.id, projectCompletedTurn(rev1Final, 51));
      const hWatch = createHookHarness(agents, {
        timelineByAgent,
        deps: { startWatcher: true, watchIntervalMs: 15, leadWakeCooldownMs: 0, doneSweepIntervalMs: 0, doneSweepOnStart: false },
      });
      try {
        // Seed paseoApi + lead state, then append an older relayed done entry so the log watcher delivers revWatch's final to lead -> laneLeadHasFinal=true.
        await hWatch.emit("agent.turn_ended", { agent: lead, outcome: { kind: "completed" }, turnId: "1" });
        const squadLogFile = path.join(vsHome, "teams", "vibesquad", "log.jsonl");
        const relayedEntry = {
          ts: new Date(Date.now() - 10_000).toISOString(),
          agent: "watch-relay",
          lane: "usage",
          type: "done",
          text: "FAIL: relayed summary",
          refs: [revWatch.id],
        };
        writeFileSync(squadLogFile, readFileSync(squadLogFile, "utf8") + JSON.stringify(relayedEntry) + "\n", "utf8");
        await wait(80);
        const donesBeforeWatch = readSquadLog(vsHome).filter((e) => e.type === "done" && (e.refs ?? []).includes("rn-rev-watch")).length;
        await hWatch.emit("agent.turn_ended", { agent: revWatch, outcome: { kind: "completed" }, turnId: "51" });
        const watchMetrics = readSquadLog(vsHome).filter((e) => e.type === "metric" && e.text === REVIEW_FINDING_EVIDENCE_TEXT && e.agent === "rn-rev-watch");
        const donesAfterWatch = readSquadLog(vsHome).filter((e) => e.type === "done" && (e.refs ?? []).includes("rn-rev-watch")).length;
        assert.equal(watchMetrics.length, 1, "metric retained after laneLeadHasFinal suppression");
        assert.equal(donesAfterWatch, donesBeforeWatch, "done suppressed by laneLeadHasFinal");
      } finally {
        hWatch.stop?.();
      }

      // Same-turn replay (fresh plugin instance simulating restart after watch suppression) appends identical copy
      const hReplay = createHookHarness(agents, { timelineByAgent });
      try {
        await hReplay.emit("agent.turn_ended", { agent: revWatch, outcome: { kind: "completed" }, turnId: "51" });
      } finally {
        hReplay.stop?.();
      }
      const watchMetricsAfterReplay = readSquadLog(vsHome).filter((e) => e.type === "metric" && e.text === REVIEW_FINDING_EVIDENCE_TEXT && e.agent === "rn-rev-watch");
      assert.equal(watchMetricsAfterReplay.length, 2);
      assert.deepEqual(watchMetricsAfterReplay[0].findingEvidence, watchMetricsAfterReplay[1].findingEvidence);

      // 5. Missing/mismatched completedIdleSeq, cancelled/failed outcome -> no metric, no reviewCompletionTurnId
      const revMismatch = { ...rev1, id: "rn-rev-mismatch" };
      agents.set(revMismatch.id, revMismatch);
      timelineByAgent.set(revMismatch.id, projectCompletedTurn(rev1Final, 60));
      await h.emit("agent.turn_ended", { agent: revMismatch, outcome: { kind: "completed" }, turnId: "61" });
      assert.equal(readSquadLog(vsHome).filter((e) => e.type === "metric" && e.agent === "rn-rev-mismatch").length, 0);
      const mismatchDone = readSquadLog(vsHome).find((e) => e.type === "done" && e.agent === "rn-rev-mismatch");
      assert.ok(mismatchDone?.verdict, "verdict done still written when completedIdleSeq mismatches");
      assert.equal("reviewCompletionTurnId" in mismatchDone, false, "reviewCompletionTurnId omitted without exact binding");

      const revCancelled = { ...rev1, id: "rn-rev-cancel" };
      agents.set(revCancelled.id, revCancelled);
      timelineByAgent.set(revCancelled.id, projectCompletedTurn(rev1Final, 70));
      await h.emit("agent.turn_ended", { agent: revCancelled, outcome: { kind: "cancelled" }, turnId: "70" });
      assert.equal(readSquadLog(vsHome).filter((e) => e.agent === "rn-rev-cancel").length, 0);

      // 6. Unregistered repo, missing stamp (HEAD-only), conflicting branch, malformed block -> metric unavailable, done preserved
      const guardCases = [
        {
          id: "rn-rev-unreg",
          cwd: unregisteredRepo.wtDir,
          labels: { ...rev1.labels, "vs.review-tip": unregisteredRepo.tip1, "vs.review-branch": unregisteredRepo.branch, branch: unregisteredRepo.branch },
          text: `FAIL 0/1/0 ${unregisteredRepo.tip1}\n\`\`\`vs:finding-evidence\n{"v":1,"findings":["F1"],"dispositions":[]}\n\`\`\``,
        },
        {
          id: "rn-rev-nostamp",
          cwd: git.wtDir,
          labels: { team: "vibesquad", lane: "usage", role: "worker", job: "review unit-demo", profile: "Review - Gemini", branch: git.branch },
          text: rev1Final,
        },
        {
          id: "rn-rev-badbranch",
          cwd: git.wtDir,
          labels: { ...rev1.labels, branch: "other-branch" },
          text: rev1Final,
        },
        {
          id: "rn-rev-malformed",
          cwd: git.wtDir,
          labels: { ...rev1.labels },
          text: `FAIL 0/1/0 ${git.tip1}\n\`\`\`vs:finding-evidence\n{not-json\n\`\`\``,
        },
      ];
      for (let i = 0; i < guardCases.length; i++) {
        const gc = guardCases[i];
        const a = { ...rev1, id: gc.id, cwd: gc.cwd, labels: gc.labels };
        agents.set(a.id, a);
        const seq = 80 + i;
        timelineByAgent.set(a.id, projectCompletedTurn(gc.text, seq));
        await h.emit("agent.turn_ended", { agent: a, outcome: { kind: "completed" }, turnId: String(seq) });
        assert.equal(
          readSquadLog(vsHome).filter((e) => e.type === "metric" && e.text === REVIEW_FINDING_EVIDENCE_TEXT && e.agent === a.id).length,
          0,
          `${gc.id} must not record findingEvidence`,
        );
        assert.ok(
          readSquadLog(vsHome).find((e) => e.type === "done" && e.agent === a.id)?.verdict,
          `${gc.id} must preserve done verdict`,
        );
      }

      // 7. Recording persistence failure preserves original verdict and done delivery
      const revFailPersist = { ...rev1, id: "rn-rev-persist-fail" };
      agents.set(revFailPersist.id, revFailPersist);
      timelineByAgent.set(revFailPersist.id, projectCompletedTurn(rev1Final, 95));
      const hFail = createHookHarness(agents, {
        timelineByAgent,
        deps: {
          appendFindingEvidenceLog() {
            throw new Error("simulated metric disk failure");
          },
        },
      });
      try {
        await hFail.emit("agent.turn_ended", { agent: revFailPersist, outcome: { kind: "completed" }, turnId: "95" });
      } finally {
        hFail.stop?.();
      }
      assert.equal(readSquadLog(vsHome).filter((e) => e.type === "metric" && e.agent === "rn-rev-persist-fail").length, 0);
      const failDone = readSquadLog(vsHome).find((e) => e.type === "done" && e.agent === "rn-rev-persist-fail");
      assert.ok(failDone?.verdict, "done verdict preserved when metric persistence throws");
      assert.equal(failDone.reviewCompletionTurnId, "95");
    } finally {
      h.stop?.();
    }
  }),
);

test(
  "resolveReviewTargetBinding fails closed on ambiguous abbreviated hash and unregistered repo",
  withIsolatedEnv(async ({ root }) => {
    const git = initGitRepoWithWorktree(root, "unit-ambig");
    const repo = resolveRegisteredReviewRepo({
      cwd: git.wtDir,
      teams: [{ paths: [git.repoDir] }],
      primaryRoot: git.repoDir,
    });
    assert.ok(repo);
    // Simulate git failing on ambiguous abbreviated hash (returns null from defaultGit)
    const ambig = await resolveReviewTargetBinding({
      labels: { "vs.review-tip": git.tip1, "vs.review-branch": git.branch },
      verdict: { line: `PASS 0/0/0 ${git.tip1.slice(0, 7)}` },
      repoRoot: repo.repoRoot,
      git: async () => null,
    });
    assert.equal(ambig, null);

    // Unregistered repo returns null
    const unreg = resolveRegisteredReviewRepo({
      cwd: git.wtDir,
      teams: [],
      primaryRoot: "",
    });
    assert.equal(unreg, null);
  }),
);

test(
  "post-Git epoch change preserves the completed review's Medium card and suppresses stale evidence and done",
  withIsolatedEnv(async ({ root, vsHome }, t) => {
    const git = initGitRepoWithWorktree(root);
    process.env.VIBESQUAD_ROOT = git.repoDir;
    writeFileSync(path.join(vsHome, "teams.json"), JSON.stringify({
      teams: [{
        id: "vibesquad",
        name: "VibeSquad",
        paths: [git.repoDir],
        lanes: [{ id: "usage", name: "Usage", code: "Usa", paths: [git.repoDir] }],
      }],
    }));
    const reviewer = {
      id: "rn-rev-race",
      title: "Usa1 · Review - Gemini",
      profile: "Review - Gemini",
      role: "worker",
      cwd: git.wtDir,
      status: "idle",
      chainProvenance: {
        createdRespawnOf: null,
        respawnOfMalformed: false,
        respawnOfMutated: false,
        createdRespawnedAs: false,
        respawnedAsMutated: false,
        targetStampSeen: false,
      },
      labels: {
        team: "vibesquad",
        lane: "usage",
        role: "worker",
        job: "review unit-demo",
        profile: "Review - Gemini",
        branch: git.branch,
        "vs.review-base": git.baseTip,
        "vs.review-tip": git.tip1,
        "vs.review-branch": git.branch,
      },
    };
    const final = [
      `PASS 0/1/0 ${git.tip1}`,
      "- M1 [state] app.mjs:1 missing check",
      "```vs:finding-evidence",
      JSON.stringify({ v: 1, findings: ["M1"], dispositions: [] }),
      "```",
    ].join("\n");
    const cards = [];
    const h = createHookHarness(new Map([[reviewer.id, reviewer]]), {
      timelineByAgent: new Map([[reviewer.id, projectCompletedTurn(final, 12)]]),
      deps: {
        async queueInboxCard(body, scope) {
          cards.push({ body, scope });
          return { ok: true };
        },
      },
    });
    let nextTurn;
    const postMessage = Worker.prototype.postMessage;
    // Advance the epoch after dispatching the real Git lookup, before its reply reaches the hook.
    const dispatch = t.mock.method(Worker.prototype, "postMessage", function (message, ...rest) {
      const result = postMessage.call(this, message, ...rest);
      if (message?.cwd === git.repoDir && message.args?.includes(`${git.tip1}^{commit}`)) {
        nextTurn = h.emit("agent.turn_started", { agent: reviewer });
      }
      return result;
    });
    try {
      await h.emit("agent.turn_ended", { agent: reviewer, outcome: { kind: "completed" }, turnId: "12" });
      assert.ok(nextTurn, "the next turn started during the evidence Git lookup");
      await nextTurn;
      const entries = readSquadLog(vsHome).filter((entry) => entry.agent === reviewer.id);
      assert.equal(entries.some((entry) => entry.type === "done" || entry.text === REVIEW_FINDING_EVIDENCE_TEXT), false);
      assert.equal(cards.length, 1, "one Medium follow-up survives the epoch change");
      assert.equal(cards[0].body.source, "review-mediums");
      assert.equal(cards[0].scope.meta.reviewMediums.tip, git.tip1);
      assert.match(cards[0].body.ideas[0], /app\.mjs:1 missing check/);
    } finally {
      dispatch.mock.restore();
      h.stop();
    }
  }),
);

test(
  "fallback digestLogRecord and both API endpoints (/api/log, /api/vs-log) remain verdict-only and ignore spoofed findingEvidence",
  withIsolatedEnv(async ({ root, vsHome }) => {
    const tip = "a".repeat(40);
    const workerText = [
      `PASS 0/0/0 ${tip}`,
      "```vs:finding-evidence",
      JSON.stringify({ v: 1, findings: ["F1"], dispositions: [] }),
      "```",
    ].join("\n");

    // 1. digestLogRecord stays verdict-only
    const fakeBackend = {
      async fetchAgent() {
        return {
          agent: {
            id: "rn-rev-api",
            profile: "Review - Gemini",
            labels: { profile: "Review - Gemini" },
            chainProvenance: {
              createdRespawnOf: null,
              respawnOfMalformed: false,
              respawnOfMutated: false,
              createdRespawnedAs: false,
              respawnedAsMutated: false,
              targetStampSeen: false,
            },
          },
        };
      },
      async fetchAgentTimeline() {
        return { entries: projectCompletedTurn(workerText, 15) };
      },
    };
    const rec = await digestLogRecord({ digest: true, digestFor: "rn-rev-api" }, "done", "PASS: ok", fakeBackend);
    assert.ok(rec.verdict);
    assert.equal("findingEvidence" in rec, false);
    assert.equal("reviewCompletionTurnId" in rec, false);

    // 2. /api/log and /api/vs-log ignore spoofed findingEvidence and reviewCompletionTurnId
    writeFileSync(path.join(vsHome, "teams.json"), JSON.stringify({
      teams: [{
        id: "vibesquad",
        name: "VibeSquad",
        lanes: [{ id: "usage", name: "Usage", code: "Usa" }],
      }],
    }));
    const middleware = createVibesquadMiddleware(root, { homeDir: vsHome, backend: fakeBackend });
    const server = http.createServer((req, res) => {
      middleware(req, res, () => {
        res.statusCode = 404;
        res.end("not found");
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    try {
      const spoofedFindingEvidence = {
        v: 1,
        reviewer: "rn-spoof",
        turnId: "99",
        repoId: "/spoof",
        branch: "main",
        tip,
        findings: ["F1"],
        dispositions: [],
      };
      const post = async (urlPath, body) => {
        const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
          method: "POST",
          headers: { "content-type": "application/json", ...ownerHeaders() },
          body: JSON.stringify(body),
        });
        return { status: res.status, json: await res.json() };
      };

      const r1 = await post("/__vibesquad/log", {
        team: "vibesquad",
        lane: "usage",
        agent: "rn-spoof",
        type: "metric",
        text: REVIEW_FINDING_EVIDENCE_TEXT,
        findingEvidence: spoofedFindingEvidence,
        reviewCompletionTurnId: "99",
      });
      assert.equal(r1.status, 200);
      assert.equal("findingEvidence" in r1.json, false);
      assert.equal("reviewCompletionTurnId" in r1.json, false);

      const r2 = await post("/__vibesquad/vs-log", {
        team: "vibesquad",
        lane: "usage",
        agent: "rn-spoof",
        type: "metric",
        text: REVIEW_FINDING_EVIDENCE_TEXT,
        findingEvidence: spoofedFindingEvidence,
        reviewCompletionTurnId: "99",
      });
      assert.equal(r2.status, 200);
      assert.equal("findingEvidence" in r2.json.entry, false);
      assert.equal("reviewCompletionTurnId" in r2.json.entry, false);

      const logged = readSquadLog(vsHome);
      assert.equal(logged.length, 2);
      for (const row of logged) {
        assert.equal("findingEvidence" in row, false, "posted log bodies must not persist findingEvidence");
        assert.equal("reviewCompletionTurnId" in row, false, "posted log bodies must not persist reviewCompletionTurnId");
      }
    } finally {
      await new Promise((resolve) => server.close(resolve));
      await wait(5);
    }
  }),
);
