import "./setup/hermetic.mjs";
import { inspectSpawn, routingFixture } from "./fixtures/inspect-spawn.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";

import { commandVerdict } from "../cli/vs.mjs";
import { HOOK_ONLY_SPAWN_LABELS } from "../runner/runner.mjs";
import { toAgent } from "../server/backend/runner-backend.mjs";
import { createDispatchSlots } from "../server/dispatch-slots.mjs";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import { GROK_SUB_POOL, OPENCODE_GO_POOL } from "../server/provider-registry.mjs";
import { readRecordedVerdicts, recordedVerdicts, resolveInRepo } from "../server/push-guard.mjs";
import { verifyPairReview, verifyReview } from "../server/review-risk.mjs";
import { pairReviewWriters, reviewRuleFor } from "../server/review-rule.mjs";
import { CLAUDE_CROSS_LABEL, claudeCrossLabelText, pairReviewVerdict, parseClaudeCrossLabel } from "../server/review-writer.mjs";
import { roleSpawnProfile } from "../server/spawn-route.mjs";
import { CROSS_LABEL, attestedVerdict, entryVerdict, evaluateMergeVerdicts, GATE_EXIT, latestRecordedVerdict, parseCrossStamp, resolveTipVerdict } from "../server/verdict.mjs";

const git = (cwd, args, ts) => {
  const env = ts
    ? {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
        GIT_AUTHOR_DATE: new Date(ts).toISOString(),
        GIT_COMMITTER_DATE: new Date(ts).toISOString(),
      }
    : {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      };
  return execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
};

const T0 = Date.parse("2026-12-24T12:00:00Z");
const MIN = 60_000;

function makeMixedFixture({ stakes = "normal", fileA = "notes-a.txt", fileB = "notes-b.txt", withGeminiCommit = true, extraCapped = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vs-pair-"));
  const vsHome = join(dir, ".vibesquad");
  mkdirSync(join(vsHome, "teams", "vibesquad"), { recursive: true });
  mkdirSync(join(vsHome, "runner", "agents"), { recursive: true });
  const teamsFile = join(vsHome, "teams.json");
  writeFileSync(
    teamsFile,
    JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", paths: [dir], lanes: [{ id: "vibesquad", paths: [dir] }] }] }),
    "utf8",
  );
  const profilesPath = join(vsHome, "profiles.json");
  writeFileSync(profilesPath, JSON.stringify({ profiles: DEFAULT_PACK_PROFILES }), "utf8");

  const repo = join(dir, "worktrees", "unit-pair");
  mkdirSync(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "master"]);
  writeFileSync(join(repo, "root.txt"), "root\n");
  git(repo, ["add", "root.txt"]);
  git(repo, ["commit", "-q", "-m", "root"], T0 - 60 * MIN);
  const base = git(repo, ["rev-parse", "HEAD"]);
  git(repo, ["checkout", "-q", "-b", "unit-pair"]);

  if (withGeminiCommit) {
    mkdirSync(dirname(join(repo, fileA)), { recursive: true });
    writeFileSync(join(repo, fileA), "gemini\n");
    git(repo, ["add", fileA]);
    git(repo, ["commit", "-q", "-m", "gemini change"], T0 + 5 * MIN);
  }
  const mid = git(repo, ["rev-parse", "HEAD"]);
  writeFileSync(join(repo, fileB), "claude\n");
  git(repo, ["add", fileB]);
  git(repo, ["commit", "-q", "-m", "claude change"], T0 + 30 * MIN);
  const tip = git(repo, ["rev-parse", "HEAD"]);

  const writeLog = (id, events) => {
    writeFileSync(join(vsHome, "runner", "agents", `${id}.jsonl`), events.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
  };
  const agents = [];
  if (withGeminiCommit) {
    writeLog("rn-gem-w", [
      { ts: T0, type: "created", cwd: repo },
      { ts: T0 + 4 * MIN, type: "tool", phase: "call", kind: "edit", name: `File ${fileA}` },
      { ts: T0 + 5 * MIN, type: "tool", phase: "call", kind: "execute", name: "git commit", command: "git commit -am g" },
      { ts: T0 + 6 * MIN, type: "turn_done" },
    ]);
    agents.push({
      id: "rn-gem-w",
      provider: "antigravity-cli",
      model: "gemini-4-neon-high",
      cwd: repo,
      status: "closed",
      title: "Implement",
      labels: { team: "vibesquad", lane: "vibesquad", role: "worker", profile: "Implement", branch: "unit-pair", stakes },
    });
  }
  writeLog("rn-cla-w", [
    { ts: T0 + 20 * MIN, type: "created", cwd: repo },
    { ts: T0 + 25 * MIN, type: "tool", phase: "call", name: "Edit", input: { file_path: join(repo, fileB) } },
    { ts: T0 + 30 * MIN, type: "tool", phase: "call", name: "Bash", input: { command: "git commit -am c" } },
    { ts: T0 + 31 * MIN, type: "turn_done" },
  ]);
  agents.push({
    id: "rn-cla-w",
    provider: "claude",
    model: "claude-sonnet-5-5",
    cwd: repo,
    status: "idle",
    title: "Implement",
    labels: { team: "vibesquad", lane: "vibesquad", role: "worker", profile: "Implement", branch: "unit-pair", stakes },
  });

  const savedEnv = {
    VIBESQUAD_HOME: process.env.VIBESQUAD_HOME,
    VIBESQUAD_TEAMS_FILE: process.env.VIBESQUAD_TEAMS_FILE,
    VIBESQUAD_PROFILES_PATH: process.env.VIBESQUAD_PROFILES_PATH,
    VS_AGENT_ID: process.env.VS_AGENT_ID,
    VS_AGENT_TOKEN: process.env.VS_AGENT_TOKEN,
    VS_TEAM: process.env.VS_TEAM,
    VS_LANE: process.env.VS_LANE,
    VS_ROLE: process.env.VS_ROLE,
  };
  process.env.VIBESQUAD_HOME = vsHome;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  process.env.VIBESQUAD_PROFILES_PATH = profilesPath;

  const capMap = Object.fromEntries(extraCapped.map((c) => [c, { capped: true }]));
  const queuedCards = [];
  const before = new Map();
  const on = new Map();
  const server = {
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    before: (name, fn) => { before.set(name, fn); return () => before.delete(name); },
    on: (name, fn) => { on.set(name, fn); return () => on.delete(name); },
  };
  const stop = createPlugin({
    dispatchSlots: createDispatchSlots({}),
    usageProviders: () => extraCapped.map((id) => ({ id, status: "exhausted", usedPct: 100 })),
    cappedProviders: capMap,
    log: () => {},
    queueInboxCard: async (body, scope) => { queuedCards.push({ body, scope }); },
  })(server);
  const paseo = {
    agents: {
      list: async () => ({ entries: agents.map((agent) => ({ agent })) }),
      ref: () => ({ send: async () => {}, setLabels: async () => {}, archive: async () => {} }),
      get: async () => null,
      setLabels: async () => {},
    },
  };
  let attached = false;
  const spawn = async ({ provider, model, cwd = repo, title = "Review" }, labels = {}) => {
    if (!attached) {
      attached = true;
      try { await on.get("agent.created")?.({ agent: { id: "rn-attach", labels: {}, cwd: "/tmp/none" } }, { paseo }); } catch {}
    }
    const req = {
      config: { title, cwd, provider, ...(model ? { model } : {}) },
      prompt: "review this diff",
      labels: { team: "vibesquad", lane: "vibesquad", role: "worker", profile: "Review", branch: "unit-pair", stakes, ...labels },
    };
    const next = await inspectSpawn(routingFixture(before.get("agent.create")), req);
    return { next, labels: next?.labels ?? req.labels, config: next?.config ?? req.config };
  };

  const cleanup = () => {
    stop?.();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  };

  return { dir, vsHome, repo, base, mid, tip, agents, spawn, queuedCards, cleanup };
}

function runnerChainProvenance(labels = {}) {
  const raw = typeof labels?.respawnOf === "string" ? labels.respawnOf.trim() : "";
  return {
    createdRespawnOf: raw || null,
    respawnOfMalformed: false,
    respawnOfMutated: false,
    createdRespawnedAs: false,
    respawnedAsMutated: false,
    targetStampSeen: false,
  };
}

function pairAgent({ id, provider, model, family, reviewer, base, tip, branch = "unit-pair", writers = ["claude", "gemini"], stakes = "normal", cwd, mode = "pair", omitProvenance = false }) {
  const stamp = claudeCrossLabelText({ family, reviewer, mode, model, writers, scope: "range", branch, tip });
  const labels = {
    team: "vibesquad",
    lane: "vibesquad",
    role: "worker",
    profile: "Review",
    stakes,
    branch,
    "vs.review-base": base,
    "vs.review-tip": tip,
    "vs.review-branch": branch,
    "vs.review-writers": writers.join("+"),
    [CLAUDE_CROSS_LABEL]: stamp,
  };
  return {
    id,
    provider,
    model,
    cwd,
    title: `Review - ${family}`,
    labels,
    ...(!omitProvenance ? { chainProvenance: runnerChainProvenance(labels) } : {}),
  };
}

test("pairReviewWriters, parseCrossStamp and reviewRuleFor enforce fail-closed eligibility", () => {
  assert.deepEqual(pairReviewWriters(["claude", "gemini"], { stakes: "normal" }), ["claude", "gemini"]);
  assert.deepEqual(pairReviewWriters("claude+gemini", { stakes: "tierA-invariant" }), ["claude", "gemini"]);
  assert.deepEqual(pairReviewWriters(["claude", "gemini", "codex"], { stakes: "mechanical" }), ["claude", "gemini", "codex"]);
  assert.equal(pairReviewWriters(["claude", "gemini"], { stakes: "tierA-security" }), null);
  assert.equal(pairReviewWriters(["claude"], { stakes: "normal" }), null);
  assert.equal(pairReviewWriters(["claude", "unknown-fam"], { stakes: "normal" }), null);
  assert.equal(pairReviewWriters("claude+", { stakes: "normal" }), null);
  assert.equal(pairReviewWriters(["claude", "gemini"], { stakes: "normal", writersUnresolved: true }), null);

  assert.equal(CROSS_LABEL, CLAUDE_CROSS_LABEL);
  assert.ok(HOOK_ONLY_SPAWN_LABELS.includes(CROSS_LABEL), "vs.claude-cross must stay hook-only");
  const text = claudeCrossLabelText({ family: "gemini", reviewer: "neon", mode: "pair", model: "gemini-4-neon-high", writers: ["claude", "gemini"], scope: "range", branch: "unit-pair", tip: "a".repeat(40) });
  assert.match(text, /\bmode=pair\b/);
  assert.deepEqual(parseCrossStamp(text), parseClaudeCrossLabel(text));
  assert.equal(parseCrossStamp(text)?.mode, "pair");

  // Default reviewRuleFor stays unchanged (no pair field).
  const def = reviewRuleFor(["claude", "gemini"]);
  assert.equal("pair" in def, false);
  // allowPair at normal / tierA-invariant adds pair while keeping independent routes in order.
  const paired = reviewRuleFor(["claude", "gemini"], { stakes: "tierA-invariant", allowPair: true });
  assert.ok(paired.order.includes("codex"));
  assert.deepEqual(paired.pair.map((p) => p.family), ["claude", "gemini"]);
  // allowPair at tierA-security never grants pair.
  const sec = reviewRuleFor(["claude", "gemini"], { stakes: "tierA-security", allowPair: true });
  assert.equal("pair" in sec, false);
  // Unknown writer fails closed.
  const unk = reviewRuleFor(["claude", "bogus"], { stakes: "normal", allowPair: true });
  assert.equal(unk.ok, false);
  assert.equal(unk.reason, "writer-family-unknown");
});

test("pairReviewVerdict validates model lines and stakes", () => {
  assert.equal(pairReviewVerdict({ family: "claude", reviewerModel: "claude-opus-5-5", writers: ["claude", "gemini"], stakes: "tierA-invariant" }).mode, "pair");
  assert.equal(pairReviewVerdict({ family: "gemini", reviewerModel: "gemini-4-neon-high", writers: ["claude", "gemini"], stakes: "tierA-invariant" }).mode, "pair");
  assert.equal(pairReviewVerdict({ family: "claude", reviewerModel: "claude-haiku-5-5", writers: ["claude", "gemini"], stakes: "tierA-invariant" }).ok, false);
  assert.match(pairReviewVerdict({ family: "claude", reviewerModel: "claude-haiku-5-5", writers: ["claude", "gemini"], stakes: "tierA-invariant" }).reason, /tierA-no-haiku/);
  assert.equal(pairReviewVerdict({ family: "claude", reviewerModel: "claude-opus-5-5", writers: ["claude", "gemini"], stakes: "tierA-security" }).ok, false);
  assert.equal(pairReviewVerdict({ family: "codex", reviewerModel: "gpt-6.2-sol", writers: ["claude", "gemini"], stakes: "normal" }).ok, false);
  assert.equal(pairReviewVerdict({ family: "claude", reviewerModel: "claude-opus-5-5", writers: ["claude", "gemini"], stakes: "normal", writersUnresolved: true }).ok, false);
});

test("roleSpawnProfile: allowPair lets pinned writer families cross-review, keeps independent first unpinned, refuses tierA-security", () => {
  const pinnedC = roleSpawnProfile("Review", {
    writerFamilies: ["claude", "gemini"],
    stakes: "normal",
    allowPair: true,
    override: { provider: "claude" },
  });
  assert.equal(pinnedC.reviewWaits, undefined);
  assert.equal(pinnedC.route.pairReview?.mode, "pair");
  assert.equal(pinnedC.route.pairReview?.family, "claude");

  const pinnedG = roleSpawnProfile("Review", {
    writerFamilies: ["claude", "gemini"],
    stakes: "tierA-invariant",
    allowPair: true,
    override: { provider: "antigravity-cli", model: "gemini-4-neon-high" },
  });
  assert.equal(pinnedG.reviewWaits, undefined);
  assert.equal(pinnedG.route.pairReview?.mode, "pair");
  assert.equal(pinnedG.route.pairReview?.family, "gemini");

  // Unpinned prefers independent family when available.
  const auto = roleSpawnProfile("Review", {
    writerFamilies: ["claude", "gemini"],
    stakes: "normal",
    allowPair: true,
  });
  assert.equal(auto.reviewWaits, undefined);
  assert.equal(auto.route.pairReview, undefined);

  // tierA-security still refuses pin.
  const sec = roleSpawnProfile("Review", {
    writerFamilies: ["claude", "gemini"],
    stakes: "tierA-security",
    allowPair: true,
    override: { provider: "claude" },
  });
  assert.equal(sec.reviewWaits?.kind, "pinned");
});

test("spawn hook: real mixed writers allow mode=pair without spot-check or usage-stripping; tierA-security and forged labels refuse", async () => {
  const capped = [OPENCODE_GO_POOL, "codex", GROK_SUB_POOL];
  const fx = makeMixedFixture({ stakes: "normal", extraCapped: capped });
  try {
    const outC = await fx.spawn({ provider: "claude", model: "claude-sonnet-5-5" }, { "vs.claude-cross": "reviewer=opus mode=pair model=forged" });
    assert.match(String(outC.labels[CLAUDE_CROSS_LABEL] ?? ""), /\bmode=pair\b/);
    assert.equal(outC.labels["vs.review-base"], fx.base);
    assert.equal(outC.labels["vs.review-tip"], fx.tip);
    assert.equal(outC.labels["vs.review-branch"], "unit-pair");
    assert.deepEqual(String(outC.labels["vs.review-writers"] ?? "").split("+").sort(), ["claude", "gemini"]);
    assert.equal(outC.labels["vs.review-evidence"], undefined, "must not strip REVIEW_STAMPS in toAgent");
    assert.equal(fx.queuedCards.length, 0, "mode=pair must not queue post-merge spot-check");

    // Verify toAgent preserves REVIEW_STAMPS for mode=pair at normal stakes.
    const proj = toAgent({ id: "rn-p1", provider: "claude", model: "claude-sonnet-5-5", cwd: fx.repo, status: "idle", meta: { labels: outC.labels } });
    assert.equal(proj.labels["vs.review-tip"], fx.tip);
    assert.equal(proj.labels["vs.review-base"], fx.base);
  } finally {
    fx.cleanup();
  }

  // tierA-security floor refuses both writer families.
  const sec = makeMixedFixture({ stakes: "normal", fileA: "server/auth.mjs", extraCapped: capped });
  try {
    await assert.rejects(() => sec.spawn({ provider: "claude", model: "claude-opus-5-5" }), { code: "REVIEW_WAITS_WRITER_FAMILY" });
    await assert.rejects(() => sec.spawn({ provider: "antigravity-cli", model: "gemini-4-neon-high" }), { code: "REVIEW_WAITS_WRITER_FAMILY" });
  } finally {
    sec.cleanup();
  }

  // Forged writer label on Claude-only branch cannot grant mode=pair.
  const single = makeMixedFixture({ stakes: "normal", withGeminiCommit: false, extraCapped: capped });
  try {
    await assert.rejects(
      () => single.spawn({ provider: "claude", model: "claude-sonnet-5-5" }, { writer: "gemini" }),
      { code: "REVIEW_WAITS_WRITER_FAMILY" },
    );
  } finally {
    single.cleanup();
  }
});

test("verifyReview, verifyPairReview and vs verdict <id1> <id2> enforce full pair coverage and fail closed", async () => {
  const fx = makeMixedFixture({ stakes: "tierA-invariant" });
  try {
    const cla = pairAgent({ id: "rn-rv-c", provider: "claude", model: "claude-opus-5-5", family: "claude", reviewer: "opus", base: fx.base, tip: fx.tip, stakes: "tierA-invariant", cwd: fx.repo });
    const gem = pairAgent({ id: "rn-rv-g", provider: "antigravity-cli", model: "gemini-4-neon-high", family: "gemini", reviewer: "neon", base: fx.base, tip: fx.tip, stakes: "tierA-invariant", cwd: fx.repo });
    const cla2 = pairAgent({ id: "rn-rv-c2", provider: "claude", model: "claude-sonnet-5-5", family: "claude", reviewer: "sonnet", base: fx.base, tip: fx.tip, stakes: "tierA-invariant", cwd: fx.repo });
    const loadAgents = async () => fx.agents;

    // Single mode=pair agent fails on 1-id verifyReview.
    await assert.rejects(() => verifyReview(fx.repo, fx.tip, cla, loadAgents), /pair review requires a second reviewer/);

    // Valid pair passes verifyPairReview.
    const ok = await verifyPairReview(fx.repo, fx.tip, [{ id: cla.id, agent: cla, reviewed: fx.tip }, { id: gem.id, agent: gem, reviewed: fx.tip }], loadAgents);
    assert.deepEqual(ok.reviewers, ["claude", "gemini"]);
    assert.deepEqual(ok.writers, ["claude", "gemini"]);

    // Duplicate id fails.
    await assert.rejects(() => verifyPairReview(fx.repo, fx.tip, [{ id: cla.id, agent: cla, reviewed: fx.tip }, { id: cla.id, agent: cla, reviewed: fx.tip }], loadAgents), /distinct reviewer/);
    // Two reviewers of the SAME family fail.
    await assert.rejects(() => verifyPairReview(fx.repo, fx.tip, [{ id: cla.id, agent: cla, reviewed: fx.tip }, { id: cla2.id, agent: cla2, reviewed: fx.tip }], loadAgents), /missing reviewer family for gemini/);
    // Stale reviewed tip fails.
    await assert.rejects(() => verifyPairReview(fx.repo, fx.tip, [{ id: cla.id, agent: cla, reviewed: fx.mid }, { id: gem.id, agent: gem, reviewed: fx.tip }], loadAgents), /exact tip/);
    // Delta base label fails.
    const deltaCla = { ...cla, labels: { ...cla.labels, "review-base": fx.mid } };
    await assert.rejects(() => verifyPairReview(fx.repo, fx.tip, [{ id: deltaCla.id, agent: deltaCla, reviewed: fx.tip }, { id: gem.id, agent: gem, reviewed: fx.tip }], loadAgents), /full-range/);
    // Solid62 M2: the hook-only delta evidence stamp alone (no range label left) also fails.
    const stampedDelta = { ...cla, labels: { ...cla.labels, "vs.review-evidence": "delta" } };
    await assert.rejects(() => verifyPairReview(fx.repo, fx.tip, [{ id: stampedDelta.id, agent: stampedDelta, reviewed: fx.tip }, { id: gem.id, agent: gem, reviewed: fx.tip }], loadAgents), /full-range/);

    // CLI `vs verdict <id1> <id2> --branch unit-pair --cwd <repo>`
    const runCli = async (ids, msgs) => {
      const map = new Map([
        [cla.id, { agent: cla, msg: msgs[cla.id] ?? `PASS 0/0/0 ${fx.tip}` }],
        [gem.id, { agent: gem, msg: msgs[gem.id] ?? `PASS 0/0/0 ${fx.tip}` }],
        [cla2.id, { agent: cla2, msg: msgs[cla2.id] ?? `PASS 0/0/0 ${fx.tip}` }],
      ]);
      const stdout = [];
      const stderr = [];
      const fakeBackend = {
        fetchAgent: async (id) => map.get(id)?.agent,
        fetchAgentTimeline: async (id) => [{ type: "assistant_message", text: map.get(id)?.msg ?? "" }],
        listAgents: async () => ({ entries: fx.agents.map((agent) => ({ agent })) }),
      };
      const fakeCtx = { withBackend: async (_o, fn) => fn(fakeBackend) };
      process.env.VS_AGENT_ID = "lead-1";
      process.env.VS_AGENT_TOKEN = "tok";
      process.env.VS_TEAM = "vibesquad";
      process.env.VS_LANE = "vibesquad";
      process.env.VS_ROLE = "lead";
      const code = await commandVerdict(
        { _: ids, branch: "unit-pair", cwd: fx.repo, json: true },
        () => fakeCtx,
        { out: (s) => stdout.push(s), err: (s) => stderr.push(s), revParse: () => fx.tip },
      );
      return { code, json: stdout.length ? JSON.parse(stdout.join("")) : null, err: stderr.join("") };
    };

    const p = await runCli([cla.id, gem.id], {});
    assert.equal(p.code, GATE_EXIT.pass, p.json?.reason);
    assert.equal(p.json.ok, true);
    assert.deepEqual(p.json.pair.reviewers, ["claude", "gemini"]);

    const f = await runCli([cla.id, gem.id], { [gem.id]: `FAIL 1/0/0 ${fx.tip}` });
    assert.equal(f.code, GATE_EXIT.fail);

    const s = await runCli([cla.id, gem.id], { [gem.id]: `PASS 0/0/0 ${fx.mid}` });
    assert.equal(s.code, GATE_EXIT.staleHash);

    const singleRes = await runCli([cla.id], {});
    assert.equal(singleRes.code, GATE_EXIT.notReviewer);
  } finally {
    fx.cleanup();
  }

  // verifyPairReview refuses tierA-security.
  const sec = makeMixedFixture({ stakes: "tierA-security", fileA: "server/auth.mjs" });
  try {
    const cla = pairAgent({ id: "rn-rv-sc", provider: "claude", model: "claude-opus-5-5", family: "claude", reviewer: "opus", base: sec.base, tip: sec.tip, stakes: "tierA-security", cwd: sec.repo });
    const gem = pairAgent({ id: "rn-rv-sg", provider: "antigravity-cli", model: "gemini-4-neon-high", family: "gemini", reviewer: "neon", base: sec.base, tip: sec.tip, stakes: "tierA-security", cwd: sec.repo });
    await assert.rejects(() => verifyPairReview(sec.repo, sec.tip, [{ id: cla.id, agent: cla, reviewed: sec.tip }, { id: gem.id, agent: gem, reviewed: sec.tip }], async () => sec.agents), /tierA-security/);
  } finally {
    sec.cleanup();
  }
});

for (const stakes of ["normal", "mechanical"]) {
  test(`verifyReview and single-id vs verdict refuse mode=pair at ${stakes} stakes`, async () => {
    const fx = makeMixedFixture({ stakes });
    try {
      const cla = pairAgent({ id: `rn-rv-c-${stakes}`, provider: "claude", model: "claude-sonnet-5-5", family: "claude", reviewer: "sonnet", base: fx.base, tip: fx.tip, stakes, cwd: fx.repo });
      const gem = pairAgent({ id: `rn-rv-g-${stakes}`, provider: "antigravity-cli", model: "gemini-4-neon-high", family: "gemini", reviewer: "neon", base: fx.base, tip: fx.tip, stakes, cwd: fx.repo });
      const loadAgents = async () => fx.agents;

      await assert.rejects(() => verifyReview(fx.repo, fx.tip, cla, loadAgents), /pair review requires a second reviewer/);

      const runCli = async (ids, msgs) => {
        const map = new Map([
          [cla.id, { agent: cla, msg: msgs[cla.id] ?? `PASS 0/0/0 ${fx.tip}` }],
          [gem.id, { agent: gem, msg: msgs[gem.id] ?? `PASS 0/0/0 ${fx.tip}` }],
        ]);
        const stdout = [];
        const stderr = [];
        const fakeBackend = {
          fetchAgent: async (id) => map.get(id)?.agent,
          fetchAgentTimeline: async (id) => [{ type: "assistant_message", text: map.get(id)?.msg ?? "" }],
          listAgents: async () => ({ entries: fx.agents.map((agent) => ({ agent })) }),
        };
        const fakeCtx = { withBackend: async (_o, fn) => fn(fakeBackend) };
        process.env.VS_AGENT_ID = "lead-1";
        process.env.VS_AGENT_TOKEN = "tok";
        process.env.VS_TEAM = "vibesquad";
        process.env.VS_LANE = "vibesquad";
        process.env.VS_ROLE = "lead";
        const code = await commandVerdict(
          { _: ids, branch: "unit-pair", cwd: fx.repo, json: true },
          () => fakeCtx,
          { out: (s) => stdout.push(s), err: (s) => stderr.push(s), revParse: () => fx.tip },
        );
        return { code, json: stdout.length ? JSON.parse(stdout.join("")) : null, err: stderr.join("") };
      };

      const singlePass = await runCli([cla.id], {});
      assert.equal(singlePass.code, GATE_EXIT.notReviewer, `single mode=pair PASS must be refused at ${stakes}`);
      assert.match(singlePass.json?.reason ?? "", /pair review requires a second reviewer/);

      const singleFail = await runCli([cla.id], { [cla.id]: `FAIL 1/0/0 ${fx.tip}` });
      assert.equal(singleFail.code, GATE_EXIT.fail, `single mode=pair FAIL must stay FAIL at ${stakes}`);

      const pairPass = await runCli([cla.id, gem.id], {});
      assert.equal(pairPass.code, GATE_EXIT.pass, pairPass.json?.reason);
      assert.deepEqual(pairPass.json.pair.reviewers, ["claude", "gemini"]);
    } finally {
      fx.cleanup();
    }
  });
}

test("attestedVerdict, resolveTipVerdict and push-guard: single mode=pair PASS is no-verdict; full pair passes; any FAIL fails", async () => {
  const fx = makeMixedFixture({ stakes: "normal" });
  try {
    const cla = pairAgent({ id: "rn-pg-c", provider: "claude", model: "claude-sonnet-5-5", family: "claude", reviewer: "sonnet", base: fx.base, tip: fx.tip, cwd: fx.repo });
    const gem = pairAgent({ id: "rn-pg-g", provider: "antigravity-cli", model: "gemini-4-neon-high", family: "gemini", reviewer: "neon", base: fx.base, tip: fx.tip, cwd: fx.repo });
    const cla2 = pairAgent({ id: "rn-pg-c2", provider: "claude", model: "claude-opus-5-5", family: "claude", reviewer: "opus", base: fx.base, tip: fx.tip, cwd: fx.repo });
    const gemWrongBase = pairAgent({ id: "rn-pg-gb", provider: "antigravity-cli", model: "gemini-4-neon-high", family: "gemini", reviewer: "neon", base: fx.mid, tip: fx.tip, cwd: fx.repo });

    const done = (worker, text, ts) => ({ type: "done", ts, agent: "digest", text: "done", refs: [worker.id], verdict: attestedVerdict({ worker, workerText: text }) });
    const cPass = done(cla, `PASS 0/0/0 ${fx.tip}`, "2026-12-24T13:00:00Z");
    const gPass = done(gem, `PASS 0/0/0 ${fx.tip}`, "2026-12-24T13:05:00Z");
    const c2Pass = done(cla2, `PASS 0/0/0 ${fx.tip}`, "2026-12-24T13:06:00Z");
    const gFail = done(gem, `FAIL 1/0/0 ${fx.tip}`, "2026-12-24T13:10:00Z");
    const cFail = done(cla, `FAIL 1/0/0 ${fx.tip}`, "2026-12-24T13:12:00Z");
    const gPassLate = done(gem, `PASS 0/0/0 ${fx.tip}`, "2026-12-24T13:15:00Z");
    const gWrongBase = done(gemWrongBase, `PASS 0/0/0 ${fx.tip}`, "2026-12-24T13:05:00Z");

    assert.equal(cPass.verdict.mode, "pair");
    assert.equal(cPass.verdict.reviewer_family, "claude");
    assert.equal(cPass.verdict.review_base, fx.base);
    assert.equal(cPass.verdict.review_tip, fx.tip);
    assert.equal(entryVerdict(cPass).mode, "pair");

    const merge = [{ sha: "a".repeat(40), subject: "Merge unit-pair: test (@bug)", tip: fx.tip }];
    const resolve = resolveInRepo({ cwd: fx.repo });

    // Single mode=pair PASS alone is no-verdict.
    assert.equal(latestRecordedVerdict([cPass], fx.tip, { resolve }), null);
    assert.equal(evaluateMergeVerdicts({ merges: merge, recorded: () => latestRecordedVerdict([cPass], fx.tip, { resolve }) }).refused[0]?.reason, "no-verdict");

    // Two PASSes from SAME family -> still no-verdict.
    assert.equal(latestRecordedVerdict([cPass, c2Pass], fx.tip, { resolve }), null);

    // Mismatched base -> still no-verdict.
    assert.equal(latestRecordedVerdict([cPass, gWrongBase], fx.tip, { resolve }), null);

    // Complete pair PASS -> passes.
    const pass = latestRecordedVerdict([cPass, gPass], fx.tip, { resolve });
    assert.equal(pass?.verdict, "PASS");
    assert.equal(pass?.mode, "pair");
    assert.equal(evaluateMergeVerdicts({ merges: merge, recorded: () => pass }).ok, true);

    // Later FAIL breaks the pair.
    assert.equal(latestRecordedVerdict([cPass, gPass, gFail], fx.tip, { resolve })?.verdict, "FAIL");

    // Malformed pair FAIL from claude cannot be cleared by a gemini PASS.
    const cMalformedFail = { type: "done", ts: "2026-12-24T13:11:00Z", agent: "digest", text: "done", refs: [cla.id], verdict: { reviewer: cla.id, line: `FAIL 1/0/0 ${fx.tip}`, mode: "pair", reviewer_family: "claude" } };
    assert.equal(latestRecordedVerdict([cPass, cMalformedFail, gPassLate], fx.tip, { resolve })?.verdict, "FAIL");

    // Both FAIL then re-PASS -> passes.
    assert.equal(latestRecordedVerdict([cPass, gFail, cFail, gPassLate, done(cla, `PASS 0/0/0 ${fx.tip}`, "2026-12-24T13:16:00Z")], fx.tip, { resolve })?.verdict, "PASS");

    // Offline runner-record fallback combines multiple mode=pair runner logs.
    const writeRvLog = (w, msg, ts) => {
      writeFileSync(
        join(fx.vsHome, "runner", "agents", `${w.id}.jsonl`),
        [
          { ts, type: "created", cwd: fx.repo, provider: w.provider, model: w.model, meta: { title: w.title, labels: w.labels } },
          { ts, type: "output", text: msg },
          { ts, type: "turn_done" },
        ].map((e) => JSON.stringify(e)).join("\n") + "\n",
        "utf8",
      );
    };
    writeRvLog(cla, `PASS 0/0/0 ${fx.tip}`, T0 + 60 * MIN);
    const recOne = await recordedVerdicts({ tips: [fx.tip], home: fx.vsHome, squads: ["vibesquad"], resolve, tipTime: () => T0 + 30 * MIN });
    assert.equal(recOne(fx.tip), null, "single runner mode=pair PASS must be no-verdict");

    writeRvLog(gem, `PASS 0/0/0 ${fx.tip}`, T0 + 65 * MIN);
    const recTwo = await recordedVerdicts({ tips: [fx.tip], home: fx.vsHome, squads: ["vibesquad"], resolve, tipTime: () => T0 + 30 * MIN });
    assert.equal(recTwo(fx.tip)?.verdict, "PASS");
    assert.equal(recTwo(fx.tip)?.mode, "pair");

    // readRecordedVerdicts also combines attested log entries cleanly.
    writeFileSync(join(fx.vsHome, "teams", "vibesquad", "log.jsonl"), `${JSON.stringify(cPass)}\n`, "utf8");
    const logOne = readRecordedVerdicts({ tips: [fx.tip], home: fx.vsHome, squads: ["vibesquad"], resolve });
    assert.equal(logOne(fx.tip), null);
    writeFileSync(join(fx.vsHome, "teams", "vibesquad", "log.jsonl"), `${JSON.stringify(cPass)}\n${JSON.stringify(gPass)}\n`, "utf8");
    const logTwo = readRecordedVerdicts({ tips: [fx.tip], home: fx.vsHome, squads: ["vibesquad"], resolve });
    assert.equal(logTwo(fx.tip)?.verdict, "PASS");
    assert.equal(resolveTipVerdict([], fx.tip), null);
  } finally {
    fx.cleanup();
  }
});

test("Hub1395 M1 negative control: pair vs verdict refuses when a reviewer is missing chainProvenance", async () => {
  const fx = makeMixedFixture({ stakes: "normal" });
  try {
    const cla = pairAgent({ id: "rn-np-c", provider: "claude", model: "claude-sonnet-5-5", family: "claude", reviewer: "sonnet", base: fx.base, tip: fx.tip, cwd: fx.repo });
    const gemNoProv = pairAgent({ id: "rn-np-g", provider: "antigravity-cli", model: "gemini-4-neon-high", family: "gemini", reviewer: "neon", base: fx.base, tip: fx.tip, cwd: fx.repo, omitProvenance: true });
    const map = new Map([
      [cla.id, { agent: cla, msg: `PASS 0/0/0 ${fx.tip}` }],
      [gemNoProv.id, { agent: gemNoProv, msg: `PASS 0/0/0 ${fx.tip}` }],
    ]);
    let err = "";
    const code = await commandVerdict(
      { _: [cla.id, gemNoProv.id], branch: "unit-pair", cwd: fx.repo },
      () => ({
        withBackend: (_o, fn) => fn({
          fetchAgent: async (id) => map.get(id)?.agent,
          fetchAgentTimeline: async (id) => ({ entries: [{ item: { type: "assistant_message", text: map.get(id)?.msg ?? "" } }] }),
          listAgents: async () => ({ entries: fx.agents.map((agent) => ({ agent })) }),
        }),
      }),
      { out: () => {}, err: (s) => { err += s; } },
    );
    assert.equal(code, 3, err);
    assert.match(err, /REFUSED: unverified reviewer chain \(incomplete\): missing chainProvenance on rn-np-g/);
  } finally {
    fx.cleanup();
  }
});
