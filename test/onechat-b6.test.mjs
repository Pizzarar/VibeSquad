import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { allocateSlots, checkStudioSpawnGate, recordWorkSpend, setStudioCaps } from "../server/studio-allocator.mjs";
import { createWork, dispatchUnit, getWork, holdHere, resetDispatch, schedulerStatus } from "../server/studio-scheduler.mjs";
import { upsertProposal, authorizeProposalBuild, recordProposalChoice } from "../server/proposals.mjs";
import { commandScheduler, parseArgs } from "../cli/vs.mjs";
import { withDispatchSlot } from "../cli/slot-pool.mjs";
import { getLocalToken } from "../server/auth.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { createContext } from "../server/mcp/tools.mjs";
import { inspectSpawn } from "./fixtures/inspect-spawn.mjs";
import { blockAllFetch, makeNo4180Fetch } from "./fixtures/no-4180-fetch.mjs";
import { upstreamRespawnPlan } from "../server/hooks/agent-duties.ts";
import { AGY_CLAUDE_TOP_MODEL } from "../server/model-ids.mjs";
import { GROK_SUB_POOL } from "../server/provider-registry.mjs";

const project = "studio", lane = "draw";
const owner = { kind: "owner", id: "owner" };
const promise = { kind: "deliver", direction: "Draw menu", accountableLead: "lead",
  acceptanceScene: "Open", completionCondition: "Renders", spendingLimit: { maxTokens: 10 } };

async function startTestServer(t, { rootDir, homeDir, backend, spawnWorker, appendLog, releaseWorkersFn }) {
  const token = getLocalToken();
  writeFileSync(join(homeDir, "local-token"), token + "\n", { mode: 0o600 });
  const api = createVibesquadMiddleware(rootDir, {
    homeDir,
    backend,
    ...(spawnWorker ? { spawnWorker } : {}),
    appendLog: appendLog ?? (() => {}),
    releaseWorkersFn: releaseWorkersFn ?? (() => {}),
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  return { port, fetch: makeNo4180Fetch(port) };
}

async function fixture({ mainline = false, riskyPath = false } = {}) {
  const homeDir = mkdtempSync(join(tmpdir(), "unit-"));
  const cwd = mkdtempSync(join(tmpdir(), "repo-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Unit", "-c", "user.email=unit@example.org",
    "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "feature");
  writeFileSync(join(cwd, ".git/info/exclude"), "/docs/lanes/\n");
  const commit = () => git("commit", "-qm", "unit", "--allow-empty");
  if (mainline) {
    commit();
    git("update-ref", "refs/remotes/origin/master", "HEAD");
    if (riskyPath) {
      writeFileSync(join(cwd, "storage.mjs"), "export const version = 1;");
      git("add", "storage.mjs");
    }
  }
  commit();
  const base = git("rev-parse", "HEAD");
  git("switch", "-qc", "unit-draw");
  const controller = controller => writeFileSync(join(homeDir, "teams.json"),
    JSON.stringify({ teams: [{ id: project, paths: [cwd], lanes: [{ id: lane, controller }] }] }));
  controller("one-chat");
  const opts = { homeDir, rootDir: cwd, appendLog() {}, releaseWorkersFn() {} };
  upsertProposal(project, lane, { id: "menu", title: "Menu", promise }, owner, cwd);
  authorizeProposalBuild(project, lane, { proposalId: "menu", revision: 1, targetSha: base }, owner, cwd);
  recordProposalChoice(project, lane, "menu", { summary: "Compact controls", rationale: "Fits", category: "ui",
    reversible: true, withinBudget: true }, owner, cwd);
  const { workId } = await createWork({ project, lane, kind: "deliver", promiseRef: "proposal:menu",
    nextAction: "Add a menu", directionRef: "decision-123" }, opts);
  await allocateSlots(opts);
  const agents = new Map(), calls = [];
  const f = { workId, opts, calls, controller, git, base, commit, cwd, agents,
    reset: (attempt = f.work().dispatch.attempts.at(-1).id) => resetDispatch(workId, attempt, opts),
    work: () => getWork(workId, opts), answer: () => "PASS 0/0/0 " + f.range(),
    range: () => base + ".." + git("rev-parse", "HEAD"),
    dispatch: input => dispatchUnit(workId, { cwd, targetBranch: "feature", ...input }, opts) };
  opts.spawnWorker = async args => {
    calls.push(args);
    const { profile, labels } = args;
    const gate = checkStudioSpawnGate({ ...opts, role: "worker", team: project, lane, profile, workId,
      dispatchAttempt: labels["vs.scheduler-attempt"] });
    assert.equal(gate.allowed, true, gate.code);
    const id = "rn-" + calls.length;
    const writer = profile === "Implement";
    if (writer) commit();
    agents.set(id, { id, labels: { ...labels, profile, role: "worker" },
      provider: writer ? "codex" : "claude", model: writer ? "gpt-5.4" : "claude-sonnet-5-5",
      chainProvenance: { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false } });
    return { id };
  };
  opts.backend = {
    listAgents: async () => [...agents.values()].map(a => ({ status: "idle", ...a })),
    waitForFinish: async id => {
      const agent = agents.get(id);
      await f.finished?.(agent);
      return { status: "idle", agent };
    },
    fetchAgentTimeline: async id => ({ entries: [{ item: { type: "assistant_message", text: f.answer(id) } }] }),
  };
  return f;
}

test("unit dispatch passes only the live reviewed pair, injects parent decisions and revalidates replays", async () => {
  const f = await fixture();
  const receipt = await f.dispatch();
  assert.equal(receipt.base + ".." + receipt.tip, f.range());
  assert.equal(receipt.reviewer, "rn-2");
  assert.equal(f.git("rev-parse", "feature"), f.base);
  assert.deepEqual(f.calls.map(a => a.profile), ["Implement", "Review"]);
  assert.equal(f.calls[1].labels.writerFamily, "codex");
  assert.equal(f.calls[1].labels["vs.review-base"], receipt.base);
  assert.equal(f.calls[1].labels["vs.review-tip"], receipt.tip);
  assert.ok(f.calls[1].prompt.includes("numeric H/M/L and " + f.range()));
  for (const a of f.calls) {
    assert.match(a.prompt, /Compact controls/);
    assert.match(a.prompt, /decision-123/);
    assert.match(a.prompt, /Add a menu/);
  }
  assert.equal(f.work().verificationSha, receipt.tip);
  assert.deepEqual(await f.dispatch(), receipt);
  f.commit();
  await assert.rejects(f.dispatch(), { code: "STALE_BRANCH" });
  assert.equal(f.calls.length, 2);
});

test("unparseable verdict retries Review alone, with a durable shared cap", async () => {
  const f = await fixture();
  f.answer = () => "Looks good";
  await assert.rejects(f.dispatch(), { code: "RETRY_CAP" });
  await assert.rejects(f.dispatch(), { code: "RETRY_CAP" });
  await assert.rejects(f.dispatch({ retryCap: 2 }), { code: "DISPATCH_STALE" });
  assert.deepEqual(f.calls.map(a => a.profile), ["Implement", "Review", "Review"]);
  assert.equal(f.work().dispatch.attempts.at(-1).outcome, "unparseable");
  assert.equal(schedulerStatus(f.opts).work[0].dispatch.status, "needs-owner");
  assert.equal(f.work().dispatch.reason, "RETRY_CAP");
  assert.equal(f.work().verificationSha, null);
});

test("typed FAIL spawns a scoped fix with findings and re-reviews the full range", async () => {
  const f = await fixture();
  f.answer = id => (id === "rn-2" ? "FAIL 1/0/0 " + f.range() + "\nMissing menu" : "PASS 0/0/0 " + f.range());
  assert.equal((await f.dispatch()).reviewer, "rn-4");
  assert.match(f.calls[2].prompt, /Missing menu/);
  assert.ok(f.calls[3].prompt.includes(f.range()));
  assert.equal(f.work().writerProvenance.length, 2);
});

test("PASS with open findings retries Implement, SHA typos retry Review only", async () => {
  for (const issue of ["findings", "base", "tip"]) {
    const f = await fixture();
    f.answer = id => {
      if (id !== "rn-2") return "PASS 0/0/0 " + f.range();
      if (issue === "findings") return "PASS 0/0/1 " + f.range() + "\nFix spacing";
      const [base, tip] = f.range().split("..");
      return "PASS 0/0/0 " + (issue === "base" ? tip + ".." + tip : base + ".." + base);
    };
    const receipt = await f.dispatch();
    assert.equal(receipt.tip, f.git("rev-parse", "HEAD"));
    const findings = issue === "findings";
    assert.deepEqual(f.calls.map(a => a.profile), findings
      ? ["Implement", "Review", "Implement", "Review"] : ["Implement", "Review", "Review"]);
    if (findings) assert.match(f.calls[2].prompt, /Fix spacing/);
    assert.equal(f.work().dispatch.attempts[1].reason, findings ? "OPEN_FINDINGS" : "STALE_VERDICT");
  }
});

test("mixed findings and stale verdicts exhaust one budget, reset logs once and cannot mint retries", async () => {
  const f = await fixture();
  const logs = [];
  f.opts.appendLog = entry => logs.push(entry.text);
  f.answer = id => id === "rn-2" ? "PASS 0/0/1 " + f.range() : "PASS 0/0/0 " + f.base + ".." + f.base;
  await assert.rejects(f.dispatch(), { code: "RETRY_CAP" });
  await assert.rejects(f.dispatch(), { code: "RETRY_CAP" });
  const d = schedulerStatus(f.opts).work[0].dispatch;
  assert.equal(d.status, "needs-owner");
  assert.equal(d.reason, "RETRY_CAP");
  const attempt = d.attempts.at(-1).id;
  const show = async () => {
    const flags = parseArgs(["scheduler", "work", "show", f.workId]);
    flags._.shift();
    let output = "";
    await commandScheduler(flags, { env: { VIBESQUAD_HOME: f.opts.homeDir },
      fetch: async () => Response.json({ work: f.work() }) }, line => { output += line; });
    return output;
  };
  assert.ok((await show()).includes(`needs-owner RETRY_CAP  vs scheduler work reset-dispatch ${f.workId} --attempt ${attempt}`));
  assert.deepEqual(await f.reset(attempt), await f.reset(attempt));
  assert.equal(logs.filter(line => line.includes("event=dispatch-reset") && line.includes(attempt)).length, 1);
  assert.equal(f.work().dispatch, undefined);
  assert.equal(f.work().verificationSha, null);
  assert.match(await show(), /needs-owner RETRY_CAP .*Authorize a new revision/);
  await assert.rejects(f.dispatch(), { code: "RETRY_CAP" });
  assert.equal(f.calls.length, 4);
});

for (const issue of ["cancelled", "dirty"]) test(`${issue} worker stops until reset, then uses a bounded retry`, async () => {
  const f = await fixture();
  const wait = f.opts.backend.waitForFinish;
  const path = join(f.cwd, "unfinished");
  f.opts.backend.waitForFinish = async id => {
    const { agent } = await wait(id);
    if (issue === "dirty") writeFileSync(path, "owner edits");
    else agent.status = "cancelled";
    return { status: agent.status ?? "idle", agent };
  };
  const code = issue === "dirty" ? "DIRTY_CHECKOUT" : "INVALID_WORKER";
  await assert.rejects(f.dispatch(), { code });
  assert.equal(f.work().dispatch.status, "needs-owner");
  await assert.rejects(f.dispatch(), { code });
  assert.equal(f.calls.length, 1);
  await f.reset();
  assert.equal(f.work().dispatchReset.spent, 1);
  if (issue === "dirty") {
    await assert.rejects(f.dispatch(), { code });
    f.git("add", "unfinished");
    f.commit();
  }
  f.git("switch", "-qc", "unit-retry", f.base);
  f.opts.backend.waitForFinish = wait;
  assert.equal((await f.dispatch()).reviewer, "rn-3");
});

test("reauthorization fences the old attempt and permits a clean dispatch after reset", async () => {
  const f = await fixture();
  f.finished = () => upsertProposal(project, lane, { id: "menu", title: "Changed" }, owner, f.cwd);
  await assert.rejects(f.dispatch(), { code: "PROMISE_STALE" });
  await allocateSlots(f.opts);
  authorizeProposalBuild(project, lane, { proposalId: "menu", revision: 2, targetSha: f.base }, owner, f.cwd);
  await allocateSlots(f.opts);
  assert.equal(f.work().authRevision, 2);
  assert.equal(schedulerStatus(f.opts).work[0].dispatch.status, "needs-owner");
  await assert.rejects(f.dispatch(), { code: "DISPATCH_STALE" });
  assert.equal(f.calls.length, 1);
  await f.reset();
  f.finished = undefined;
  f.git("switch", "-qc", "unit-retry", f.base);
  assert.equal((await f.dispatch()).revision, 2);
  assert.equal(f.work().dispatch.priorRetries, 0);
});

test("an outside checkout with identical refs is refused even through a symlink", async () => {
  const f = await fixture();
  const outside = join(f.opts.homeDir, "outside");
  f.git("clone", "--quiet", "--local", f.cwd, outside);
  f.git("-C", outside, "branch", "feature", f.base);
  const link = join(f.cwd, ".git", "escape");
  symlinkSync(outside, link, "junction");
  for (const cwd of [outside, link]) await assert.rejects(f.dispatch({ cwd }), { code: "OUTSIDE_REPO" });
  assert.equal(f.calls.length, 0);
  assert.equal(f.work().dispatch, undefined);
});

test("reject invalid retry bounds, protected actions, classic lanes and exhausted caps before spawn", async () => {
  const f = await fixture();
  for (const retryCap of [-1, 1.2, 3]) await assert.rejects(f.dispatch({ retryCap }), /invalid retry cap/);
  for (const action of ["hold", "release", "delete", "merge-master"]) {
    await assert.rejects(f.dispatch({ action }), { code: "AUTHORITY_REQUIRED" });
  }
  for (const targetBranch of ["main", "refs/heads/master", "", "origin/main"]) {
    await assert.rejects(f.dispatch({ targetBranch }), { code: "AUTHORITY_REQUIRED" });
  }
  f.controller("classic");
  await assert.rejects(f.dispatch(), { code: "CONTROLLER_CHANGED" });
  f.controller("one-chat");
  await setStudioCaps({ spendingLimit: { maxTier: "cheap" } }, f.opts);
  await assert.rejects(f.dispatch({ stakes: "tierA-invariant", stakesReason: "state machine" }), { code: "TIER_CAP" });
  await setStudioCaps({ spendCapUsd: 0 }, f.opts);
  await assert.rejects(f.dispatch(), { code: "SPEND_CAP" });
  assert.equal(f.calls.length, 0);
});

test("controller flip, spent promise, stale assent and hold while writing block the review", async () => {
  for (const stop of ["flip", "spend", "hold", "edit"]) {
    const f = await fixture();
    f.finished = async () => {
      if (stop === "flip") f.controller("classic");
      if (stop === "spend") await recordWorkSpend(f.workId, { tokens: 10 }, f.opts);
      if (stop === "hold") await holdHere({ workId: f.workId }, f.opts);
      if (stop === "edit") upsertProposal(project, lane, { id: "menu", title: "Changed" }, owner, f.opts.rootDir);
    };
    await assert.rejects(f.dispatch(), { code: { flip: "CONTROLLER_CHANGED", spend: "SPEND_CAP",
      hold: "NO_STUDIO_SLOT", edit: "PROMISE_STALE" }[stop] });
    assert.equal(f.calls.length, 1);
    if (stop === "flip") {
      f.controller("one-chat");
      f.finished = undefined;
      assert.equal((await f.dispatch()).reviewer, "rn-2");
      assert.deepEqual(f.calls.map(a => a.profile), ["Implement", "Review"]);
    }
  }
});

test("no assent for same-family, tip-only verdict, missing or altered stamps, moved target or resumed reviewer", async () => {
  for (const reason of ["family", "tipOnly", "base", "tip", "altered", "target", "respawn"]) {
    const f = await fixture();
    f.finished = agent => {
      if (agent.labels.profile !== "Review") return;
      if (reason === "family") Object.assign(agent, { provider: "codex", model: "gpt-5.4" });
      if (reason === "base" || reason === "tip") delete agent.labels["vs.review-" + reason];
      if (reason === "altered") agent.labels["vs.review-tip"] = f.base;
      if (reason === "tipOnly") f.answer = () => "PASS 0/0/0 " + f.git("rev-parse", "HEAD");
      if (reason === "target") f.git("branch", "-f", "feature", "HEAD");
      if (reason === "respawn") agent.labels.respawnedAs = "rn-other";
    };
    await assert.rejects(f.dispatch(), { code: { family: "REVIEW_NOT_INDEPENDENT", target: "STALE_BRANCH",
      respawn: "INVALID_WORKER" }[reason] ?? "STALE_VERDICT" });
    assert.equal(f.calls.length, 2);
    assert.equal(f.work().verificationSha, null);
  }
});

test("uncertain launch never spawns twice and scheduler attempts disable upstream fallback", async () => {
  const f = await fixture();
  const spawn = f.opts.spawnWorker;
  f.opts.spawnWorker = async args => { f.calls.push(args); throw new Error("lost reply"); };
  await assert.rejects(f.dispatch(), /lost reply/);
  await assert.rejects(f.dispatch(), { code: "SPAWN_UNCONFIRMED" });
  assert.equal(f.calls.length, 1);
  assert.equal(f.work().dispatch.status, "needs-owner");
  const attempt = f.work().dispatch.attempts[0].id;
  assert.equal(checkStudioSpawnGate({ ...f.opts, role: "worker", team: project, lane, workId: f.workId,
    profile: "Implement", dispatchAttempt: attempt }).code, "DISPATCH_STALE");
  await f.reset();
  f.opts.spawnWorker = spawn;
  assert.equal((await f.dispatch()).reviewer, "rn-3");
  await assert.rejects(f.reset(attempt), { code: "DISPATCH_STALE" });
  assert.deepEqual(upstreamRespawnPlan([], f.calls[0].labels, { role: "worker" }), { skip: "scheduler-owned" });
});

test("concurrent dispatch cannot launch or retire another caller's reservation", async () => {
  const f = await fixture();
  const spawn = f.opts.spawnWorker;
  f.opts.spawnWorker = async args => {
    await assert.rejects(f.dispatch(), { code: "SPAWN_UNCONFIRMED" });
    assert.equal(f.work().dispatch.status, undefined);
    return spawn(args);
  };
  assert.equal((await f.dispatch()).reviewer, "rn-2");
  assert.deepEqual(f.calls.map(a => a.profile), ["Implement", "Review"]);
});

for (const stopped of ["closed", "error"]) test(`owner reset refuses running, accepts ${stopped} once and retains the grant's retry cap`, async t => {
  const f = await fixture();
  f.answer = () => "PASS 0/0/0 " + f.git("rev-parse", "HEAD");
  await assert.rejects(f.dispatch(), { code: "STALE_VERDICT" });
  const attempt = f.work().dispatch.attempts.at(-1).id;
  let status = "running";
  const { port, fetch: guardedFetch } = await startTestServer(t, {
    rootDir: f.opts.rootDir,
    homeDir: f.opts.homeDir,
    backend: { listAgents: async () => [{ id: "rn-2", status }] },
    appendLog: f.opts.appendLog,
    releaseWorkersFn: f.opts.releaseWorkersFn,
  });
  const env = { VIBESQUAD_HOME: f.opts.homeDir, VIBESQUAD_PORT: String(port), VIBESQUAD_TEST_LOCK_DIR: join(f.opts.homeDir, "locks") };
  const flags = parseArgs(["scheduler", "work", "reset-dispatch", f.workId, "--attempt", attempt]);
  flags._.shift();
  const reset = () => commandScheduler(flags, { env, rootDir: f.opts.rootDir, fetch: guardedFetch });
  await assert.rejects(commandScheduler(flags, { env: { ...env, VS_AGENT_ID: "rn-test" }, fetch: guardedFetch }), /owner verb/);
  await assert.rejects(reset(), { code: "DISPATCH_BUSY" });
  status = stopped;
  assert.equal(await reset(), 0);
  assert.equal(await reset(), 0);
  assert.equal(f.work().checkpoints.filter(c => c.summary.includes(attempt)).length, 1);
  assert.equal(f.work().dispatch, undefined);
  await assert.rejects(f.dispatch(), { code: "STALE_BRANCH" });
  f.git("switch", "-qc", "unit-retry", f.base);
  await assert.rejects(f.dispatch({ retryCap: 2 }), { code: "DISPATCH_STALE" });
  f.answer = () => "FAIL 1/0/0 " + f.range();
  await assert.rejects(f.dispatch(), { code: "RETRY_CAP" });
  assert.equal(f.calls.length, 4);
  assert.equal(f.work().verificationSha, null);
});

test("CLI dispatch requires owner, rejects parallel checkout use and runs the live gate on replay", async t => {
  const f = await fixture();
  const { port, fetch: guardedFetch } = await startTestServer(t, {
    rootDir: f.opts.rootDir,
    homeDir: f.opts.homeDir,
    backend: { ...f.opts.backend, hookHost: () => ({}) },
    spawnWorker: f.opts.spawnWorker,
    appendLog: f.opts.appendLog,
    releaseWorkersFn: f.opts.releaseWorkersFn,
  });
  const env = { VIBESQUAD_HOME: f.opts.homeDir, VIBESQUAD_PORT: String(port), VIBESQUAD_TEST_LOCK_DIR: join(f.opts.homeDir, "locks") };
  const flags = parseArgs(["scheduler", "work", "dispatch", f.workId, "--cwd", f.cwd, "--target-branch", "feature", "--json"]);
  flags._.shift();
  await assert.rejects(commandScheduler(flags, { env: { ...env, VS_AGENT_ID: "rn-test" }, fetch: guardedFetch }), /owner verb/);
  const receipt = await f.dispatch();
  let out = "";
  const cli = () => commandScheduler(flags, { env, rootDir: f.opts.rootDir, fetch: guardedFetch }, line => { out += line; });
  await withDispatchSlot(f.cwd, () => assert.rejects(cli(), { code: "DISPATCH_BUSY" }), env);
  assert.equal(await cli(), 0);
  assert.deepEqual(JSON.parse(out), receipt);
});

for (const mode of ["normal", "tierA", "riskyPath"]) test(`owner CLI binds the ${mode} verdict to the live spawn hook's range`, async t => {
  const f = await fixture({ mainline: true, riskyPath: mode === "riskyPath" });
  const fork = f.git("rev-parse", "origin/master");
  assert.notEqual(fork, f.base);
  const reviewBase = mode === "normal" ? f.base : fork;
  const range = () => reviewBase + ".." + f.git("rev-parse", "HEAD");
  f.answer = () => "PASS 0/0/0 " + range();
  const env = { VIBESQUAD_ROOT: f.opts.rootDir, VIBESQUAD_HOME: f.opts.homeDir, VIBESQUAD_TEST_LOCK_DIR: join(f.opts.homeDir, "locks"),
    VIBESQUAD_SCRATCH_DIR: dirname(f.cwd) };
  for (const [k, v] of Object.entries(env)) {
    const prior = process.env[k];
    process.env[k] = v;
    t.after(() => { if (prior == null) delete process.env[k]; else process.env[k] = prior; });
  }
  const before = new Map();
  const { createPlugin } = await import("../server/hooks/agent-duties.ts?b6-" + mode);
  // A fresh Grok reading keeps quota spill from reranking the independent Claude reviewer.
  const stop = createPlugin({ startWatcher: false,
    usageProviders: () => [{ id: GROK_SUB_POOL, usedPct: 10, checkedAt: Date.now() }],
  })({
    before: (name, fn) => { before.set(name, fn); return () => {}; }, on: () => () => {},
  });
  t.after(stop);
  stop.setPaseo({ agents: { list: async () => ({ entries: [...f.agents.values()].map(agent => ({ agent })) }) } });
  const backend = {
    ...f.opts.backend, hookHost: () => ({}), listAgents: () => [...f.agents.values()],
    async createAgent({ config, labels, env, initialPrompt }) {
      const routed = await inspectSpawn(before.get("agent.create"), { config, labels, env, prompt: initialPrompt });
      const { id } = await f.opts.spawnWorker({ profile: routed.labels.profile, labels: routed.labels });
      const a = f.agents.get(id);
      Object.assign(a, { provider: routed.config.provider, model: routed.config.model, cwd: f.cwd,
        createdAt: f.git("show", "-s", "--format=%cI", "feature"), updatedAt: new Date().toISOString() });
      if (a.labels.profile === "Review") {
        assert.equal(a.labels["vs.review-base"], reviewBase);
        assert.equal(a.labels["vs.review-tip"], f.git("rev-parse", "HEAD"));
        if (mode !== "normal") {
          assert.equal(a.labels.stakes, "tierA-invariant");
          assert.deepEqual([a.provider, a.model], ["antigravity-cli", AGY_CLAUDE_TOP_MODEL]);
          assert.ok(routed.config.systemPrompt.includes(range()));
        }
        assert.ok(initialPrompt.includes("numeric H/M/L and " + range()));
      }
      return a;
    },
  };
  const { port, fetch: guardedFetch } = await startTestServer(t, {
    rootDir: f.opts.rootDir,
    homeDir: f.opts.homeDir,
    backend,
    appendLog: f.opts.appendLog,
    releaseWorkersFn: f.opts.releaseWorkersFn,
  });
  const ctx = createContext({ env: { ...env, VIBESQUAD_PORT: String(port) }, rootDir: f.opts.rootDir, fetch: guardedFetch, writeLog() {} });
  const flags = parseArgs(["scheduler", "work", "dispatch", f.workId, "--cwd", f.cwd, "--target-branch", "feature",
    ...(mode === "tierA" ? ["--stakes", "tierA-invariant", "--stakes-reason", "state machine"] : [])]);
  flags._.shift();
  assert.equal(await commandScheduler(flags, ctx, () => assert.fail("success must be silent")), 0);
  assert.equal(f.work().verificationSha, f.git("rev-parse", "HEAD"));
  assert.equal(f.work().dispatch.base, f.base);
  assert.equal(f.work().dispatch.attempts.at(-1).review.base, reviewBase);
  assert.equal(await commandScheduler(flags, ctx), 0);
  f.answer = () => "PASS 0/0/0 " + reviewBase + ".." + f.base;
  await assert.rejects(commandScheduler(flags, ctx), { code: "STALE_VERDICT" });
  f.answer = () => "PASS 0/0/0 " + (mode === "normal" ? fork : f.base) + ".." + f.git("rev-parse", "HEAD");
  await assert.rejects(commandScheduler(flags, ctx), { code: "STALE_VERDICT" });
  assert.equal(f.calls.length, 2);
});

test("a confirmed refusal has no alternate launch and an interrupted wait resumes the same agent", async () => {
  const f = await fixture();
  const spawn = f.opts.spawnWorker;
  let refused = 0;
  f.opts.spawnWorker = async () => {
    refused++;
    throw Object.assign(new Error("refused"), { code: "TIER_CAP", spawnRefused: true });
  };
  await assert.rejects(f.dispatch(), { code: "TIER_CAP" });
  assert.equal(refused, 1);
  f.opts.spawnWorker = spawn;
  f.finished = () => { throw new Error("connection lost"); };
  await assert.rejects(f.dispatch(), /connection lost/);
  f.finished = undefined;
  assert.equal((await f.dispatch()).reviewer, "rn-2");
  assert.equal(f.calls.length, 2);
  const first = f.calls[0];
  assert.equal(checkStudioSpawnGate({ ...f.opts, role: "worker", team: project, lane, workId: f.workId,
    profile: first.profile, dispatchAttempt: first.labels["vs.scheduler-attempt"] }).code, "DISPATCH_STALE");
});

test("a spent cap during review stops both the merge gate and further retries", async () => {
  for (const verdict of ["PASS 0/0/0 ", "FAIL 1/0/0 "]) {
    const f = await fixture();
    f.answer = () => verdict + f.range();
    f.finished = async a => {
      if (a.labels.profile === "Review") await recordWorkSpend(f.workId, { tokens: 10 }, f.opts);
    };
    await assert.rejects(f.dispatch(), { code: "SPEND_CAP" });
    assert.equal(f.calls.length, 2);
    assert.equal(f.work().verificationSha, null);
  }
});

test("a capped route cannot silently substitute a provider on a scheduler attempt", async t => {
  const { createPlugin } = await import("../server/hooks/agent-duties.ts");
  const before = new Map();
  const stop = createPlugin({ startWatcher: false, cappedProviders: { claude: { capped: true } } })({
    before: (name, fn) => { before.set(name, fn); return () => {}; }, on: () => () => {},
  });
  t.after(stop);
  const labels = { team: project, lane, role: "worker", profile: "Implement",
    "vs.scheduler-attempt": "pending", "vs.route-override": "provider=claude model=claude-opus-5-5" };
  const config = { cwd: process.env.VIBESQUAD_HOME, provider: "claude", model: "claude-opus-5-5" };
  await assert.rejects(inspectSpawn(before.get("agent.create"), { config, labels }), { code: "DISPATCH_FAILOVER" });
});

test("4180 guard rejects port 4180 and missing VIBESQUAD_PORT before any request reaches the live server", async () => {
  assert.throws(() => makeNo4180Fetch(4180), /must be an ephemeral non-4180 port/);
  const guarded = makeNo4180Fetch(54321);
  assert.throws(() => guarded("http://127.0.0.1:4180/__vibesquad/scheduler/status"), /blocked request to live server port 4180/);
  const flags = parseArgs(["scheduler", "status"]);
  flags._.shift();
  await assert.rejects(
    commandScheduler(flags, { env: { VIBESQUAD_HOME: process.env.VIBESQUAD_HOME }, fetch: guarded }),
    /TEST_GUARD_BLOCKED_4180/,
  );
  await assert.rejects(
    commandScheduler(flags, { env: { VIBESQUAD_HOME: process.env.VIBESQUAD_HOME, VIBESQUAD_PORT: "4180" }, fetch: guarded }),
    /TEST_GUARD_BLOCKED_4180/,
  );
  await assert.rejects(
    commandScheduler({ _: ["hold", "site"] }, { env: { VS_AGENT_ID: "rn-test" }, fetch: blockAllFetch }),
    /owner verb/,
  );
});
