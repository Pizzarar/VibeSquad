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
import { laneControllerOf, onClassicRestored, patchTeamsRegistryAsync } from "../server/teams-file.mjs";
import { evaluateMergeVerdicts, isReviewerAgent, runnerRecordVerdict } from "../server/verdict.mjs";
import { resolveInRepo } from "../server/push-guard.mjs";
import { modelRowOf } from "../server/provider-registry.mjs";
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
  const tokenLimits = new Map(); // workId -> that unit's own maxTokens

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
    tokenLimits.set(workId, maxTokens);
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
      const model = writer ? "gpt-5.4" : "claude-sonnet-5-5";
      agents.set(id, {
        id,
        labels: { ...a.labels, profile: a.profile, role: "worker" },
        provider: modelRowOf(model).provider,
        model,
        chainProvenance: {
          createdRespawnOf: null,
          respawnOfMalformed: false,
          respawnOfMutated: false,
          createdRespawnedAs: false,
          respawnedAsMutated: false,
          targetStampSeen: false,
        },
      });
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
      // Global USD ceiling: set the cap just above current spend, spend up to it, then a further dispatch must be stopped.
      // (Project cap projectSpendCapUsd is out of scope here: the fixture has one project, so it is not exercised separately.)
      const usd = 1.5;
      const capUsd = (readSchedulerState(opts).spend?.usd ?? 0) + usd;
      await setStudioCaps({ spendCapUsd: capUsd }, opts);
      try {
        const rich = await unit(laneId);
        await recordWorkSpend(rich.workId, { usd }, opts);
        assert.ok((readSchedulerState(opts).spend?.usd ?? 0) >= capUsd, `${cfg}: spend did not reach the global cap`);
        const next = await unit(laneId);
        if (sab("3b")) await setStudioCaps({ spendCapUsd: capUsd + 10 }, opts); // control: cap raised, dispatch must NOT be stopped
        await assert.rejects(next.dispatch(), { code: "SPEND_CAP" }, `${cfg}: dispatch past the global USD cap was allowed`);
        assert.equal(next.calls.length, 0, `${cfg}: spawned past the global USD cap`);
      } finally { await setStudioCaps({ spendCapUsd: 12 }, opts); }
      const state = readSchedulerState(opts);
      assert.ok((state.spend?.usd ?? 0) <= capUsd + 1e-9, "global spend over cap");
      for (const w of Object.values(state.work)) {
        const limit = tokenLimits.get(w.workId);
        if (limit !== undefined) assert.ok((w.spend?.tokens ?? 0) <= limit, `work ${w.workId} tokens ${w.spend?.tokens} over its own limit ${limit}`);
      }
      assert.equal(readSchedulerState(opts).work[spent.workId].spend.tokens, 10, "capped unit's tokens not recorded at its own limit");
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

  // 5. Forced revert-all through the REAL revertAllControllers op, once per fixture (@mod lane override; VibeSquad project
  // default + pinned lanes): work in flight, one registry write, nothing lost, each lead re-primed once.
  await row("5", "forced revert-all (real op), nothing lost", async () => {
    const fixtures = [
      ["mod", { lanes: [{ id: project, hub: true }, { id: modLane, controller: "one-chat" }] }, [modLane], [modLane]],
      ["vibesquad", { controller: "one-chat", lanes: [{ id: project, hub: true }, { id: modLane, controller: "one-chat" },
        { id: "pinned-classic", controller: "classic" }] }, [project, modLane], [modLane, "pinned-classic"]],
    ];
    const file = join(homeDir, "teams.json");
    const patch = op => patchTeamsRegistryAsync({ op: "revertAllControllers", teamId: project, ...op }, homeDir);
    for (const [cfg, shape, expectReverted, expectCleared] of fixtures) {
      const inflight = [];
      for (const l of lanes) {
        const u = await unit(l.id);
        inflight.push({ id: `wf-${cfg}-${u.name}`, status: "running", labels: { team: project, lane: l.id, role: "worker", "vs.work-id": u.workId } });
        await checkpointWork(u.workId, { nextAction: `in flight ${cfg} ${l.id}` }, opts);
      }
      await writeFile(file, JSON.stringify({ teams: [{ id: project, posture: "maintain", ...shape }] }));
      for (const id of expectReverted) assert.equal(laneControllerOf(project, id, await registry()), "one-chat", `${cfg}: ${id} not one-chat`);
      const sent = [];
      const leads = lanes.map(l => ({ id: `${cfg}-${l.id}`, status: "idle", labels: { team: project, lane: l.id, role: "lead" } }));
      const kick = createIdleLaneKick({ rootDir: homeDir, baseHome: homeDir, idleMs: 0, listAgents: () => [...leads, ...inflight],
        openWork: () => [], armedOwners: () => new Set(), openNeedsYou: () => false,
        send: (id, text) => sent.push({ id, text }), log() {}, now: opts.now });
      await kick.tick();
      assert.equal(sent.length, 0, `${cfg}: re-primed before the revert`);
      const snap = () => ({ workers: structuredClone(inflight), work: structuredClone(readSchedulerState(opts).work), state: JSON.stringify(readSchedulerState(opts)) });
      const bytes = () => readFile(file, "utf8");
      const rev = (await import("../server/teams-file.mjs")).teamsRevision;
      const before = snap(), registryBefore = await bytes(), revBefore = rev(file);
      // Negative control: a stale revision is a 409 and changes nothing. (Sabotage sends the live revision instead.)
      const stale = await patch({ revision: sab("5") ? revBefore : "0".repeat(40) });
      assert.equal(stale.status, 409, `${cfg}: stale revision not refused (got ${stale.status})`);
      assert.equal(await bytes(), registryBefore, `${cfg}: stale revert changed the registry`);
      // The real op: one write. Count renames of teams.json on the directory (an atomic commit is exactly one rename).
      let renames = 0, notified = 0;
      const watcher = (await import("node:fs")).watch(homeDir, (ev, name) => { if (name === "teams.json" && ev === "rename") renames++; });
      const off = onClassicRestored(() => notified++);
      let result;
      try {
        result = await patch({ revision: rev(file) });
        await new Promise(r => setTimeout(r, 150));
      } finally { off(); watcher.close(); }
      assert.equal(result.status, 200, JSON.stringify(result.body));
      assert.equal(renames, 1, `${cfg}: revert-all took ${renames} registry writes`);
      assert.equal(notified, expectReverted.length, `${cfg}: listener fired ${notified}x`);
      assert.deepEqual([...result.body.reverted].sort(), [...expectReverted].sort(), `${cfg}: reverted`);
      assert.deepEqual([...result.body.cleared].sort(), [...expectCleared].sort(), `${cfg}: cleared`);
      const after = JSON.parse(await bytes());
      const team = after.teams[0];
      assert.equal(team.controller, "classic", `${cfg}: project default not classic`);
      assert.ok(team.lanes.every(l => l.controller === undefined), `${cfg}: lane overrides not cleared`);
      for (const l of team.lanes) assert.equal(laneControllerOf(project, l.id, after), "classic");
      // Repeat tap: nothing to revert, so no second write.
      const bytesAfter = await bytes(), revAfter = rev(file);
      let repeatRenames = 0;
      const repeatWatch = (await import("node:fs")).watch(homeDir, (ev, name) => { if (name === "teams.json") repeatRenames++; });
      const again = await patch({});
      await new Promise(r => setTimeout(r, 150));
      repeatWatch.close();
      assert.equal(again.status, 200);
      assert.deepEqual(again.body.reverted, [], `${cfg}: repeat revert reported work`);
      assert.deepEqual(again.body.cleared, [], `${cfg}: repeat revert cleared lanes`);
      assert.equal(await bytes(), bytesAfter, `${cfg}: repeat revert changed the registry bytes`);
      assert.equal(rev(file), revAfter, `${cfg}: repeat revert bumped the revision`);
      assert.equal(repeatRenames, 0, `${cfg}: repeat revert wrote the registry (${repeatRenames} events)`);
      await kick.tick();
      await kick.tick();
      assert.deepEqual(sent.map(s => s.id).sort(), expectReverted.map(id => `${cfg}-${id}`).sort(), `${cfg}: re-primes ${sent.map(s => s.id)}`);
      const end = snap();
      assert.deepEqual(end.workers, before.workers, `${cfg}: workers changed by revert-all`);
      assert.deepEqual(end.work, before.work, `${cfg}: work records changed by revert-all`);
      assert.equal(end.state, before.state, `${cfg}: scheduler state disturbed by revert-all`);
      for (const l of lanes) assert.equal(isWorkWakeBlocked({ project, lane: l.id, role: "lead" }, opts), false);
    }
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
