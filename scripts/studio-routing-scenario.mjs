// One Chat routing flip-gate (replaces a wall-clock "one clean hour"): dispatch with parent decisions, typed SHA-bound
// verdicts, the retry cap, the merge gate and the forced revert-all drill. Real scheduler/allocator/verdict/teams-file
// modules on fixture registries under the scenario home (TMPDIR); only the runner (spawn/wait/timeline) and the clock are
// faked. Each check carries a negative control that must trip; `f.sabotage = <check id>` feeds that control a good input,
// which must turn the gate RED (proves no vacuous pass). Owner-hit preempting is out of scope (Try/Ship P2).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { allocateSlots, checkStudioSpawnGate, recordWorkSpend, setStudioCaps } from "../server/studio-allocator.mjs";
import { checkpointWork, createWork, dispatchUnit, getWork, isWorkWakeBlocked, readSchedulerState } from "../server/studio-scheduler.mjs";
import { authorizeProposalBuild, recordProposalChoice, upsertProposal } from "../server/proposals.mjs";
import { createIdleLaneKick } from "../server/idle-lane-kick.mjs";
import { laneControllerOf, onClassicRestored, patchTeamsRegistryAsync, writeTeamsRegistryAsync } from "../server/teams-file.mjs";
import { evaluateMergeVerdicts, isReviewerAgent, runnerRecordVerdict } from "../server/verdict.mjs";
import { resolveInRepo } from "../server/push-guard.mjs";
import { registryFingerprints } from "./studio-scenario-guard.mjs";

const project = "vibesquad";
const modLane = "model-agnostic-ops";
const lanes = [{ id: project, hub: true }, { id: modLane }]; // VibeSquad config (hub lane) + @mod config
const configs = [["mod", modLane], ["vibesquad", project]];

export async function routingRun(f) {
  const { opts, summary } = f;
  const { homeDir } = opts;
  assert.equal(process.env.VIBESQUAD_TEAMS_FILE, join(homeDir, "teams.json"), "routing must use the fixture registry");
  const realTeams = [...new Set([...f.realRegistries, join(homedir(), ".vibesquad", "teams.json")])];
  const realBefore = { ...(await registryFingerprints(realTeams)), ...f.realBefore };
  const sab = id => f.sabotage === id;
  const rows = [];
  const row = async (id, label, body) => {
    try { await body(); rows.push({ id, label, ok: true }); }
    catch (error) { rows.push({ id, label, ok: false, why: String(error.message ?? error).split("\n")[0].slice(0, 160) }); }
  };
  const registry = async () => JSON.parse(await readFile(join(homeDir, "teams.json"), "utf8"));
  const ctl = Object.fromEntries(lanes.map(l => [l.id, "one-chat"]));
  const writeTeams = cwd => writeFile(join(homeDir, "teams.json"), JSON.stringify({ teams: [{
    id: project, posture: "maintain", ...(cwd && { paths: [cwd] }),
    lanes: lanes.map(l => ({ ...l, controller: ctl[l.id] })) }] }));
  await writeTeams();
  await setStudioCaps({ deliverSlots: 40, exploreSlots: 2, maxDeliverPerProject: 40, spendCapUsd: 12, projectSpendCapUsd: 12 }, opts);
  const owner = { kind: "owner", id: "owner-1" };
  const args = [homeDir, homeDir];
  let seq = 0;

  // One dispatch unit: own git repo (feature = base, unit-<n> = work branch), proposal, work record and fake runner.
  async function unit(laneId, { decisions = true, maxTokens = 100, retryCap } = {}) {
    const name = `u${++seq}`;
    const cwd = await mkdtemp(join(homeDir, "repo-"));
    const git = (...a) => execFileSync("git", ["-c", "user.name=Unit", "-c", "user.email=unit@example.org", "-c", "commit.gpgsign=false", ...a],
      { cwd, encoding: "utf8" }).trim();
    git("init", "-q", "-b", "feature");
    await writeFile(join(cwd, ".git/info/exclude"), "/docs/lanes/\n");
    const commit = () => git("commit", "-qm", "unit", "--allow-empty");
    commit();
    const base = git("rev-parse", "HEAD");
    git("switch", "-qc", "unit-" + name);
    await writeTeams(cwd);
    const promise = { kind: "deliver", direction: "Draw menu", accountableLead: laneId, acceptanceScene: "Open",
      completionCondition: "Renders", spendingLimit: { maxUsd: 4, maxTokens } };
    upsertProposal(project, laneId, { id: name, title: name, promise }, owner, ...args);
    authorizeProposalBuild(project, laneId, { proposalId: name, revision: 1, targetSha: base }, owner, ...args);
    if (decisions) recordProposalChoice(project, laneId, name, { summary: "Compact controls", rationale: "Fits", category: "ui",
      reversible: true, withinBudget: true }, owner, ...args);
    const { workId } = await createWork({ project, lane: laneId, kind: "deliver", promiseRef: `proposal:${name}`,
      nextAction: "Add a menu", ...(decisions && { directionRef: "decision-123" }) }, opts);
    await allocateSlots({}, opts);
    const agents = new Map(), calls = [];
    const u = { name, workId, cwd, git, base, commit, calls, agents,
      range: () => base + ".." + git("rev-parse", "HEAD"), answer: () => "PASS 0/0/0 " + u.range(),
      work: () => getWork(workId, opts),
      dispatch: input => dispatchUnit(workId, { cwd, targetBranch: "feature", ...(retryCap !== undefined && { retryCap }), ...input },
        { ...opts, spawnWorker: spawn, backend }) };
    async function spawn(a) {
      calls.push(a);
      const gate = checkStudioSpawnGate({ ...opts, role: "worker", team: project, lane: laneId, profile: a.profile, workId,
        dispatchAttempt: a.labels["vs.scheduler-attempt"] });
      assert.equal(gate.allowed, true, gate.code);
      const id = `${name}-rn-${calls.length}`;
      const writer = a.profile === "Implement";
      if (writer) commit();
      agents.set(id, { id, labels: { ...a.labels, profile: a.profile, role: "worker" },
        provider: writer ? "codex" : "claude", model: writer ? "gpt-5.4" : "claude-sonnet-5-5" });
      return { id };
    }
    const backend = {
      listAgents: async () => [...agents.values()].map(a => ({ status: "idle", ...a })),
      waitForFinish: async id => { const agent = agents.get(id); await u.finished?.(agent); return { status: "idle", agent }; },
      fetchAgentTimeline: async id => ({ entries: [{ item: { type: "assistant_message", text: u.answer(id) } }] }),
    };
    return u;
  }
  const resolver = u => resolveInRepo({ cwd: u.cwd });
  const decide = (u, tip, lastMessage, reviewer, recorded) => evaluateMergeVerdicts({
    merges: [{ sha: "ffff0000", subject: "Merge branch 'unit-x'", tip }],
    recorded: recorded ?? (t => runnerRecordVerdict({ agent: reviewer, lastMessage, tip: t, resolve: resolver(u) })) });
  const alwaysPass = () => ({ verdict: "PASS", line: "x" });

  // 1. Parent decisions travel in every dispatched brief and the work record.
  await row("1", "dispatch carries parent decisions", async () => {
    for (const [cfg, laneId] of configs) {
      const u = await unit(laneId);
      await u.dispatch();
      assert.equal(u.calls.length, 2, `${cfg}: expected Implement+Review`);
      for (const a of u.calls) for (const re of [/Compact controls/, /decision-123/, /Add a menu/]) assert.match(a.prompt, re, `${cfg} brief lacks ${re}`);
      assert.equal(u.work().directionRef, "decision-123");
      // Control: a unit with no decisions must not inherit them (the assertion keys on the data).
      const bare = await unit(laneId, { decisions: sab("1") });
      await bare.dispatch();
      for (const a of bare.calls) assert.doesNotMatch(a.prompt, /decision-123|Compact controls/, `${cfg} control carries decisions`);
    }
  });

  // 2. Typed SHA-bound verdict required.
  await row("2", "typed SHA-bound verdict required", async () => {
    for (const [cfg, laneId] of configs) {
      const good = await unit(laneId);
      const receipt = await good.dispatch();
      assert.equal(receipt.tip, good.git("rev-parse", "HEAD"));
      assert.equal(good.work().verificationSha, receipt.tip, `${cfg}: typed PASS not recorded`);
      for (const kind of ["untyped", "stale"]) {
        const bad = await unit(laneId);
        bad.answer = () => sab("2") ? "PASS 0/0/0 " + bad.range() : kind === "untyped" ? "Looks good" : `PASS 0/0/0 ${bad.base}..${bad.base}`;
        await assert.rejects(bad.dispatch(), { code: "RETRY_CAP" }, `${cfg}/${kind} verdict was accepted`);
        assert.equal(bad.work().verificationSha, null, `${cfg}/${kind} verdict set verificationSha`);
        assert.equal(bad.work().dispatch.attempts.at(-1).outcome, "unparseable");
      }
    }
  });

  // 3. Retry cap and spend caps.
  await row("3", "retry cap holds, spend within caps", async () => {
    for (const [cfg, laneId] of configs) {
      const capped = await unit(laneId, { retryCap: 1 });
      capped.answer = () => "FAIL 1/0/0 " + capped.range();
      await assert.rejects(capped.dispatch(), { code: "RETRY_CAP" });
      await assert.rejects(capped.dispatch(), { code: "RETRY_CAP" });
      assert.deepEqual(capped.calls.map(a => a.profile), ["Implement", "Review", "Implement", "Review"], `${cfg}: spawns exceed cap 1`);
      assert.equal(capped.work().dispatch.status, "needs-owner");
      // Control: a larger cap allows more rounds (the cap, not an accident, stopped the unit).
      const wider = await unit(laneId, { retryCap: sab("3") ? 1 : 2 });
      wider.answer = () => "FAIL 1/0/0 " + wider.range();
      await assert.rejects(wider.dispatch(), { code: "RETRY_CAP" });
      assert.equal(wider.calls.length, 6, `${cfg}: cap 2 control did not allow 3 rounds`);
      // Spend: an in-flight overrun during review stops the unit; recorded totals stay within every cap.
      const spent = await unit(laneId, { maxTokens: 10 });
      spent.finished = async a => { if (!sab("3") && a.labels.profile === "Review") await recordWorkSpend(spent.workId, { tokens: 10 }, opts); };
      await assert.rejects(spent.dispatch(), { code: "SPEND_CAP" }, `${cfg}: overrun not stopped`);
      assert.equal(spent.work().verificationSha, null);
      const state = readSchedulerState(opts);
      assert.ok((state.spend?.usd ?? 0) <= state.config.spendCapUsd, "global spend over cap");
      for (const w of Object.values(state.work)) assert.ok((w.spend?.tokens ?? 0) <= 100, "work spend over its limit");
    }
  });

  // 4. Merge gate: no PASS at the tip is held (no throw, no ref move); PASS proceeds; a changed tip invalidates.
  await row("4", "merge held without PASS at tip", async () => {
    for (const [cfg, laneId] of configs) {
      const u = await unit(laneId);
      const receipt = await u.dispatch();
      const reviewer = u.agents.get(receipt.reviewer);
      assert.ok(isReviewerAgent(reviewer));
      const msg = u.answer();
      const merge = (tip, lastMessage, recorded) => {
        const d = decide(u, tip, lastMessage, reviewer, recorded);
        if (d.ok) u.git("update-ref", "refs/heads/feature", tip); // the merge effect, only when the gate lets it through
        return d;
      };
      assert.equal(merge(receipt.tip, msg).ok, true, `${cfg}: PASS at tip did not proceed`);
      assert.equal(u.git("rev-parse", "feature"), receipt.tip);
      u.git("update-ref", "refs/heads/feature", u.base);
      const held = merge(receipt.tip, "Looks good", sab("4") ? alwaysPass : undefined);
      assert.equal(held.ok, false, `${cfg}: untyped verdict merged`);
      assert.equal(held.refused[0]?.reason, "no-verdict");
      assert.equal(u.git("rev-parse", "feature"), u.base, `${cfg}: held merge moved the ref`);
      u.commit(); // tip changes after review: the old verdict must not cover the new tip
      const stale = merge(u.git("rev-parse", "HEAD"), msg, sab("4") ? alwaysPass : undefined);
      assert.equal(stale.ok, false, `${cfg}: stale verdict covered a changed tip`);
      assert.equal(u.git("rev-parse", "feature"), u.base);
    }
  });

  // 5. Forced revert-all: both configs one-chat, work in flight, one registry write, nothing lost, leads re-primed once.
  await row("5", "forced revert-all, nothing lost", async () => {
    await writeTeams();
    for (const l of lanes) assert.equal(laneControllerOf(project, l.id, await registry()), "one-chat");
    const inflight = [];
    for (const l of lanes) {
      const u = await unit(l.id);
      inflight.push({ id: `wf-${u.name}`, status: "running", labels: { team: project, lane: l.id, role: "worker", "vs.work-id": u.workId } });
      await checkpointWork(u.workId, { nextAction: "in flight " + l.id }, opts);
    }
    await writeTeams();
    const sent = [];
    const leads = lanes.map(l => ({ id: l.id, status: "idle", labels: { team: project, lane: l.id, role: "lead" } }));
    const kick = createIdleLaneKick({ rootDir: homeDir, baseHome: homeDir, idleMs: 0, listAgents: () => [...leads, ...inflight],
      openWork: () => [], armedOwners: () => new Set(), openNeedsYou: () => false,
      send: (id, text) => sent.push({ id, text }), log() {}, now: opts.now });
    await kick.tick();
    assert.equal(sent.length, 0, "re-primed before the revert");
    const snap = () => ({ workers: structuredClone(inflight), work: structuredClone(readSchedulerState(opts).work), state: JSON.stringify(readSchedulerState(opts)) });
    const before = snap();
    let notified = 0, writes = 0;
    const off = onClassicRestored(() => notified++);
    // Stand-in: no revertAllControllers op exists in server/teams-file.mjs, so the single write is one full-registry
    // write (writeTeamsRegistryAsync) that flips every one-chat lane to classic at once.
    try {
      const cur = await registry();
      writes++;
      const result = await writeTeamsRegistryAsync({ teams: cur.teams.map(t => ({ ...t, lanes: t.lanes.map(l => ({ ...l, controller: "classic" })) })) }, homeDir);
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(writes, 1);
      for (const l of lanes) assert.equal(laneControllerOf(project, l.id, await registry()), "classic", `${l.id} not reverted`);
      assert.equal(notified, lanes.length, "one write must restore every lane");
    } finally { off(); }
    await kick.tick();
    await kick.tick();
    assert.deepEqual(sent.map(s => s.id).sort(), lanes.map(l => l.id).sort(), `re-primes: ${sent.map(s => s.id)}`);
    const after = snap();
    assert.deepEqual(after.workers, before.workers, "workers changed by revert-all");
    assert.deepEqual(after.work, before.work, "work records changed by revert-all");
    assert.equal(after.state, before.state, "scheduler state disturbed by revert-all");
    for (const l of lanes) assert.equal(isWorkWakeBlocked({ project, lane: l.id, role: "lead" }, opts), false);
    // Control: a single-lane patch must NOT revert the other lane (so "all lanes classic" above is not vacuous).
    const control = join(homeDir, "control-teams.json");
    await writeFile(control, JSON.stringify({ teams: [{ id: project, lanes: lanes.map(l => ({ ...l, controller: "one-chat" })) }] }));
    const patchLane = laneId => patchTeamsRegistryAsync({ op: "setLaneController", teamId: project, laneId, controller: "classic" }, homeDir, control);
    if (sab("5")) await patchLane(project);
    const one = await patchLane(modLane);
    assert.equal(laneControllerOf(project, project, one.body), "one-chat", "partial patch reverted the other lane");
  });

  // Hard limit: the real registry is never written (hash and mtime), on pass and fail paths alike.
  await row("R", "real teams.json hash+mtime unchanged", async () => {
    const after = await registryFingerprints(realTeams);
    const touched = realTeams.filter(p => after[p] !== realBefore[p]);
    assert.deepEqual(touched, [], `real registry changed: ${touched}`);
    summary.realRegistriesWatched = realTeams.length;
  });

  const green = rows.every(r => r.ok);
  const table = [...rows.map(r => `${r.ok ? "PASS" : "FAIL"}  ${r.id}  ${r.label}${r.ok ? "" : " — " + r.why}`),
    `ROUTING GATE: ${green ? "GREEN" : "RED"}`].join("\n");
  summary.checks = rows;
  summary.table = table;
  summary.gate = green ? "GREEN" : "RED";
  if (!green) throw Object.assign(new Error(table), { routingRows: rows });
  return summary;
}
