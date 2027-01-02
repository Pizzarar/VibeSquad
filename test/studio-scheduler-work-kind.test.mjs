// M1 (hub113): studio-scheduler dispatch must carry the recorded work kind (`deliver` | `explore`) without touching
// `labels.kind` (which means docs/audit/spike/pre-check for spawn routing), and schedulerStatus resolves missing
// history unit kinds strictly through recorded ids (workId, unambiguous recorded SHA, unit === workId).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allocateSlots, checkStudioSpawnGate } from "../server/studio-allocator.mjs";
import { createWork, dispatchUnit, resolveHistoryWorkKinds, schedulerStatus, setControllerRun } from "../server/studio-scheduler.mjs";
import { upsertProposal, authorizeProposalBuild } from "../server/proposals.mjs";
import { patchTeamsRegistryAsync } from "../server/teams-file.mjs";
import { isInterruptibleWork } from "../server/interruptible-work.mjs";

const project = "studio", lane = "draw";
const owner = { kind: "owner", id: "owner" };

async function dispatchFixture(kind) {
  const homeDir = mkdtempSync(join(tmpdir(), "wk-home-"));
  const cwd = mkdtempSync(join(tmpdir(), "wk-repo-"));
  const git = (...args) => execFileSync("git", ["-c", "user.name=Unit", "-c", "user.email=unit@example.org",
    "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "feature");
  writeFileSync(join(cwd, ".git/info/exclude"), "/docs/lanes/\n");
  const commit = () => git("commit", "-qm", "unit", "--allow-empty");
  commit();
  const base = git("rev-parse", "HEAD");
  git("switch", "-qc", `unit-${kind}`);
  const teamsFile = join(homeDir, "teams.json");
  writeFileSync(teamsFile, JSON.stringify({ teams: [{ id: project, paths: [cwd], lanes: [{ id: lane, controller: "one-chat" }] }] }));
  const opts = { homeDir, rootDir: cwd, appendLog() {}, releaseWorkersFn() {} };
  const promise = kind === "explore"
    ? { kind, curiosity: "Check menu rendering", experiment: "Prototype menu", spendingLimit: { maxTokens: 10 } }
    : { kind, direction: "Draw menu", accountableLead: "lead",
      acceptanceScene: "Open", completionCondition: "Renders", spendingLimit: { maxTokens: 10 } };
  upsertProposal(project, lane, { id: "menu", title: "Menu", promise }, owner, cwd);
  authorizeProposalBuild(project, lane, { proposalId: "menu", revision: 1, targetSha: base }, owner, cwd);
  const { workId } = await createWork({ project, lane, kind, promiseRef: "proposal:menu",
    nextAction: "Add a menu", directionRef: "decision-123" }, opts);
  await allocateSlots(opts);
  const hook = { controllerRun: (action, teamId) => setControllerRun(teamId, action, opts) };
  await patchTeamsRegistryAsync({ op: "setLaneController", teamId: project, laneId: lane, controller: "classic" }, homeDir, teamsFile, hook);
  const { body: { runId } } = await patchTeamsRegistryAsync({ op: "setLaneController", teamId: project, laneId: lane, controller: "one-chat" }, homeDir, teamsFile, hook);

  const agents = new Map(), calls = [];
  opts.spawnWorker = async args => {
    calls.push(args);
    const { profile, labels } = args;
    const gate = checkStudioSpawnGate({ ...opts, role: "worker", team: project, lane, profile, workId,
      dispatchAttempt: labels["vs.scheduler-attempt"], controllerRun: labels["vs.controller-run"] ?? null });
    if (!gate.allowed) throw Object.assign(new Error(gate.code), { code: gate.code, status: 409, spawnRefused: true });
    const id = `rn-${calls.length}`;
    if (profile === "Implement") commit();
    agents.set(id, { id, labels: { ...labels, profile, role: "worker" },
      provider: profile === "Implement" ? "codex" : "claude",
      model: profile === "Implement" ? "gpt-5.4" : "claude-sonnet-5-5",
      chainProvenance: { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false } });
    return { id };
  };
  opts.backend = {
    listAgents: async () => [...agents.values()].map(a => ({ status: "idle", ...a })),
    waitForFinish: async id => ({ status: "idle", agent: agents.get(id) }),
    fetchAgentTimeline: async () => ({ entries: [{ item: { type: "assistant_message", text: `PASS 0/0/0 ${base}..${git("rev-parse", "HEAD")}` } }] }),
  };

  await dispatchUnit(workId, { cwd, targetBranch: "feature", runId }, opts);
  return { workId, calls, homeDir, cwd, opts, base, tip: git("rev-parse", "HEAD") };
}

test("M1: dispatch carries vs.work-kind without setting labels.kind (spawn routing untouched)", async () => {
  for (const kind of ["deliver", "explore"]) {
    const f = await dispatchFixture(kind);
    assert.ok(f.calls.length >= 1, `expected spawn call for ${kind}`);
    for (const call of f.calls) {
      assert.equal(call.labels["vs.work-id"], f.workId);
      assert.equal(call.labels["vs.work-kind"], kind, "recorded scheduler work kind rides on vs.work-kind");
      assert.equal(call.labels.kind, undefined, "labels.kind must stay unset so interruptible spawn routing is unchanged");
      assert.equal(isInterruptibleWork({ kind: call.labels.kind, role: call.profile }), false);
    }
  }
});

test("M1: resolveHistoryWorkKinds resolves by recorded id only and never guesses conflicts", () => {
  const shaA = "a".repeat(40);
  const shaB = "b".repeat(40);
  const shaConflict = "c".repeat(40);
  const shaOtherProject = "d".repeat(40);
  const workRows = [
    { workId: "wrk_del", project: "studio", kind: "deliver", checkpoints: [{ verificationSha: shaA }] },
    { workId: "wrk_exp", project: "studio", kind: "explore", dispatch: { cwd: "/home/u/.vibesquad/worktrees/studio/wt-only", attempts: [{ outcome: "passed", tip: shaB }] } },
    { workId: "wrk_c1", project: "studio", kind: "deliver", checkpoints: [{ verificationSha: shaConflict }] },
    { workId: "wrk_c2", project: "studio", kind: "explore", checkpoints: [{ verificationSha: shaConflict }] },
    { workId: "wrk_other", project: "other", kind: "explore", checkpoints: [{ verificationSha: shaOtherProject }] },
  ];
  const history = {
    generatedAt: 1_800_000_000_000,
    units: [
      { unit: "some-dir-1", workId: "wrk_del", kind: null, landedSha: null },
      { unit: "some-dir-2", kind: null, landedSha: shaA.slice(0, 10) },
      { unit: "some-dir-3", kind: null, landedSha: shaB },
      { unit: "wrk_exp", kind: null, landedSha: null },
      { unit: "conflict-dir", kind: null, landedSha: shaConflict },
      { unit: "wt-only", kind: null, landedSha: null }, // worktree path match alone must NOT resolve kind
      { unit: "other-proj", workId: "wrk_other", kind: null, landedSha: shaOtherProject },
      { unit: "already-set", workId: "wrk_del", kind: "explore", landedSha: null },
    ],
  };

  const out = resolveHistoryWorkKinds(history, workRows, "studio");
  const byUnit = new Map(out.units.map(u => [u.unit, u.kind]));
  assert.equal(byUnit.get("some-dir-1"), "deliver", "resolved by recorded workId");
  assert.equal(byUnit.get("some-dir-2"), "deliver", "resolved by unambiguous recorded SHA prefix");
  assert.equal(byUnit.get("some-dir-3"), "explore", "resolved by passed attempt tip SHA");
  assert.equal(byUnit.get("wrk_exp"), "explore", "resolved by unit === workId");
  assert.equal(byUnit.get("conflict-dir"), null, "conflicting SHAs stay unknown");
  assert.equal(byUnit.get("wt-only"), null, "worktree directory name alone never settles kind");
  assert.equal(byUnit.get("other-proj"), null, "scoped strictly to requested project");
  assert.equal(byUnit.get("already-set"), "explore", "existing recorded kind is preserved");
});

test("M1: schedulerStatus resolves history unit kind from recorded work id", async () => {
  const f = await dispatchFixture("deliver");
  const agentsDir = join(f.homeDir, "runner", "agents");
  mkdirSync(agentsDir, { recursive: true });
  const now = Date.now();
  const wt = `/home/u/.vibesquad/worktrees/${f.cwd.split("/").pop()}/${f.workId}`;
  writeFileSync(join(agentsDir, "rn-hist.jsonl"), [
    JSON.stringify({
      seq: 0, ts: now - 300_000, type: "created", cwd: wt,
      meta: { team: project, role: "worker", profile: "Implement", labels: { "vs.work-id": f.workId } },
    }),
    JSON.stringify({ seq: 1, ts: now - 100_000, type: "exit" }),
  ].join("\n") + "\n");

  const deadline = now + 4000;
  let found = null;
  while (Date.now() < deadline) {
    const status = schedulerStatus({ ...f.opts, project });
    found = status.history?.units?.find(u => u.unit === f.workId) ?? null;
    if (found) break;
    await new Promise(r => setTimeout(r, 25));
  }
  assert.ok(found, "expected history snapshot to include the recorded work unit");
  assert.equal(found.kind, "deliver", "schedulerStatus resolved work kind through recorded work id without labels.kind");
});
