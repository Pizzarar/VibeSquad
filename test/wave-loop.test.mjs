import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { homedir } from "node:os";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runWaveDryRun, waveFixture, WAVE_PROJECT } from "../scripts/wave-loop-scenario.mjs";
import {
  addWaveUnit,
  assertIntegrationBranch,
  buildMergeUpdateRefTxn,
  createGuardCommit,
  createWave,
  defaultWaveBackend,
  editWaveUnit,
  execMergeUpdateRefTxn,
  MERGE_GIT_TIMEOUT_MS,
  mergeUnit,
  ownerOkValid,
  reconcileWavesOnBoot,
  resetWaveUnit,
  setUnitOwnerOk,
  tick,
  waveGuardRef,
  wavePath,
  withWaveMutex,
} from "../server/wave-loop.mjs";
import { createWork, dispatchUnit, holdHere, readSchedulerState, setControllerRun } from "../server/studio-scheduler.mjs";
import { FILE_LOCK_STALE_MS, withFileLock } from "../server/file-lock.mjs";
import { patchTeamsRegistryAsync } from "../server/teams-file.mjs";
import { commandScheduler, parseArgs } from "../cli/vs.mjs";
import { blockAllFetch, makeNo4180Fetch } from "./fixtures/no-4180-fetch.mjs";
import { AGENT_WRITE_ALLOWLIST, createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { getLocalToken } from "../server/auth.mjs";
import { acquireServerLock, getServerLockState } from "../server/serve.mjs";

const B3_TMP_BASE = join(homedir(), ".cache", "vs-test-tmp", "wave-bind-b3");

/** Advance a branch ref by one empty commit without checking it out in any worktree (H2-safe). */
function advanceBranchNoWorktree(f, branch, msg = "foreign", extraParent = null) {
  const cur = f.ref(branch);
  const tree = f.git("rev-parse", `${cur}^{tree}`);
  const parents = extraParent ? ["-p", cur, "-p", extraParent] : ["-p", cur];
  const sha = f.git("commit-tree", tree, ...parents, "-m", msg);
  f.git("update-ref", `refs/heads/${branch}`, sha, cur);
  return sha;
}

async function startWaveApiServer(t, f, extraOpts = {}) {
  // Align f.homeDir's local-token with the server middleware's getLocalToken() so owner proof & HMAC match.
  writeFileSync(join(f.homeDir, "local-token"), getLocalToken() + "\n", { mode: 0o600 });
  const api = createVibesquadMiddleware(f.repo, {
    homeDir: f.homeDir,
    backend: { listAgents: async () => [], hookHost: async () => true },
    verifyAgent: async ({ id }) => ({ id, team: WAVE_PROJECT, lane: "feature-wave", role: "lead" }),
    authorizePromiseFn: f.opts.authorizePromiseFn,
    waveBackend: f.opts.waveBackend,
    ...extraOpts,
  });
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = server.address().port;
  return { port, server, fetch: makeNo4180Fetch(port) };
}

const fixture = async (t, init = {}) => {
  const f = waveFixture(init);
  t.after(f.cleanup);
  return f;
};
const ready = async (f, patch) => { await f.create(patch); await f.okAll(); await f.start(); };
const remint = f => setControllerRun(WAVE_PROJECT, "mint", { ...f.opts, reason: "re-flip" });
const editWave = (f, change) => {
  const file = join(f.homeDir, "studio-scheduler", "state.json");
  const st = JSON.parse(readFileSync(file, "utf8"));
  change(st.waves[WAVE_PROJECT]);
  writeFileSync(file, JSON.stringify(st));
};

test("3-unit wave: unit 2 fails twice and parks, units 1 and 3 merge ff to integration/<wave>, master unchanged", async () => {
  const r = await runWaveDryRun();
  assert.deepEqual(r, { scenario: "wave", merged: 2, parked: 1, dispatches: 4, masterUnchanged: true });
});

test("each unit starts exactly at the integration tip and binds the wave's run id", async t => {
  const f = await fixture(t);
  await ready(f);
  await f.tick();
  const [u1, u2, u3] = f.wave().units;
  assert.equal(u1.base, f.master);
  assert.equal(u2.base, u1.tip);
  assert.equal(u3.base, u2.tip);
  assert.deepEqual(new Set(f.calls.map(c => c.runId)), new Set([f.wave().runId]));
  assert.deepEqual(new Set(f.calls.map(c => c.targetBranch)), new Set([f.integration]));
  assert.equal(f.ref("master"), f.master);
});

test("ownerOk null -> waiting-ok, a later unit still runs; the owner's ok releases it", async t => {
  const f = await fixture(t);
  await f.create();
  await f.ok("u2");
  await f.ok("u3");
  await f.start();
  const out = await f.tick();
  assert.equal(out.ok, true);
  assert.ok(out.events.some(e => e.event === "waiting-ok" && e.unit === "u1"));
  assert.equal(f.unit("u1").status, "pending");
  assert.equal(f.unit("u1").waiting, "waiting-ok");
  assert.equal(f.unit("u2").status, "merged");
  assert.equal(f.unit("u3").status, "merged");
  assert.equal(f.ref(f.unitDefs[0].branch), null, "a waiting unit gets no worktree");
  await f.ok("u1");
  await f.tick();
  assert.equal(f.unit("u1").status, "merged");
  assert.equal(f.unit("u1").base, f.unit("u3").tip);
});

test("dependsOnMerge unmet -> waiting-merge, then runs once the named branch is an ancestor of integration", async t => {
  const f = await fixture(t, { units: 2 });
  f.git("branch", "desk-one-needs-you", f.master);
  const side = join(f.dir, "wt-desk");
  f.git("worktree", "add", "-q", side, "desk-one-needs-you");
  writeFileSync(join(side, "desk.txt"), "desk\n");
  const g = (...a) => f.git("-C", side, "-c", "user.name=U", "-c", "user.email=u@example.org", ...a);
  g("add", "-A");
  g("commit", "-qm", "desk");
  await ready(f, u => u.id === "u1" ? { ...u, dependsOnMerge: "desk-one-needs-you" } : u);
  await f.tick();
  assert.equal(f.unit("u1").waiting, "waiting-merge");
  assert.equal(f.unit("u1").status, "pending");
  assert.equal(f.unit("u2").status, "merged");
  // The reviewed catch-up merge into integration (a Hub step, not the loop's), done without leaving integration checked out.
  advanceBranchNoWorktree(f, f.integration, "catch up", f.ref("desk-one-needs-you"));
  await f.tick();
  assert.equal(f.unit("u1").status, "merged");
  assert.equal(f.unit("u1").waiting, null);
  assert.equal(f.ref("master"), f.master);
});

test("idea-3659: dependsOnMerge target in an unknown state (missing or symref) stays gated, never ready", async t => {
  // Missing branch ref (unknown target): unit stays waiting-merge and pending with no dispatch; sibling still runs.
  {
    const f = await fixture(t, { units: 2 });
    await ready(f, u => u.id === "u1" ? { ...u, dependsOnMerge: "missing-unknown-branch" } : u);
    await f.tick();
    assert.equal(f.unit("u1").waiting, "waiting-merge");
    assert.equal(f.unit("u1").status, "pending");
    assert.equal(f.calls.some(c => c.unitId === "u1"), false, "missing dependsOnMerge target must never dispatch");
    assert.equal(f.unit("u2").status, "merged", "unrelated sibling still runs and merges");
  }
  // Symbolic ref (not a plain branch): tick stops with INVALID_BRANCH and never dispatches the unit.
  {
    const f = await fixture(t, { units: 1 });
    f.git("symbolic-ref", "refs/heads/sym-unknown", "refs/heads/master");
    await ready(f, u => u.id === "u1" ? { ...u, dependsOnMerge: "sym-unknown" } : u);
    await assert.rejects(() => f.tick(), err => err?.code === "INVALID_BRANCH");
    assert.equal(f.unit("u1").status, "pending");
    assert.equal(f.calls.length, 0, "invalid dependsOnMerge target must never dispatch");
  }
});

test("stale run id is refused at dispatch: no dispatch call", async t => {
  const f = await fixture(t, { units: 1 });
  await ready(f);
  const create = f.opts.waveBackend.createWorktree;
  f.opts.waveBackend.createWorktree = async a => { const r = create(a); await remint(f); return r; };
  const out = await f.tick();
  assert.equal(out.code, "CONTROLLER_STALE");
  assert.equal(out.events.at(-1).at, "dispatch");
  assert.equal(f.calls.length, 0);
});

test("stale run id is refused at retry: the failed unit is not dispatched again", async t => {
  const f = await fixture(t, { units: 1 });
  await ready(f);
  f.behavior.set("u1", async () => { await remint(f); throw Object.assign(new Error("fail"), { code: "REVIEW_FAILED" }); });
  const out = await f.tick();
  assert.equal(out.code, "CONTROLLER_STALE");
  assert.equal(out.events.at(-1).at, "retry");
  assert.equal(f.calls.length, 1);
  assert.equal(f.unit("u1").status, "running");
  assert.equal(f.unit("u1").failures, 1);
});

test("stale run id is refused at merge: integration does not move", async t => {
  const f = await fixture(t, { units: 1 });
  await ready(f);
  f.hooks.afterDispatch = () => remint(f);
  const out = await f.tick();
  assert.equal(out.code, "CONTROLLER_STALE");
  assert.equal(out.events.at(-1).at, "merge");
  assert.equal(f.ref(f.integration), f.master);
  assert.equal(f.unit("u1").status, "running");
});

test("revert-all stops the loop within one tick", async t => {
  const f = await fixture(t);
  await ready(f);
  // Mid-tick: revert-all lands right after unit 1 merges; unit 2 never starts in this tick.
  const retire = f.opts.waveBackend.retireWork;
  f.opts.waveBackend.retireWork = async (id, input, o) => {
    const prev = process.env.VIBESQUAD_TEAMS_FILE;
    process.env.VIBESQUAD_TEAMS_FILE = join(f.homeDir, "teams.json");
    try {
      const r = await patchTeamsRegistryAsync({ op: "revertAllControllers", teamId: WAVE_PROJECT }, f.repo, undefined,
        { controllerRun: (action, teamId) => setControllerRun(teamId, action, f.opts) });
      assert.equal(r.status, 200, JSON.stringify(r.body));
    } finally {
      if (prev === undefined) delete process.env.VIBESQUAD_TEAMS_FILE; else process.env.VIBESQUAD_TEAMS_FILE = prev;
    }
    return (retire ?? (async () => {}))(id, input, o);
  };
  const out = await f.tick();
  assert.equal(out.ok, false);
  assert.ok(["CONTROLLER_STALE", "CONTROLLER_CHANGED"].includes(out.code), out.code);
  assert.deepEqual(f.calls.map(c => c.unit), ["u1"]);
  assert.equal(f.unit("u2").status, "pending");
  assert.equal(f.ref(f.unitDefs[1].branch), null, "no worktree for unit 2");
  // Next tick: still stopped before any git or dispatch work.
  const again = await f.tick();
  assert.equal(again.ok, false);
  assert.equal(f.calls.length, 1);
});

test("revert-all clearing only the run id stops the next tick before any worktree", async t => {
  const f = await fixture(t);
  await ready(f);
  await f.tick({ maxUnits: 1 });
  assert.equal(f.unit("u1").status, "merged");
  await setControllerRun(WAVE_PROJECT, "clear", f.opts);
  const out = await f.tick();
  assert.equal(out.code, "CONTROLLER_STALE");
  assert.equal(f.calls.length, 1);
  assert.equal(f.ref(f.unitDefs[1].branch), null);
});

test("stale unit branch -> needs-owner, never rebased; later units still run", async t => {
  const f = await fixture(t, { units: 2 });
  await ready(f);
  const stale = join(f.dir, "wt-stale");
  f.git("worktree", "add", "-q", "-b", f.unitDefs[0].branch, stale, f.master);
  f.git("-C", stale, "-c", "user.name=U", "-c", "user.email=u@example.org", "commit", "-qm", "old", "--allow-empty");
  const before = f.ref(f.unitDefs[0].branch);
  await f.tick();
  assert.equal(f.unit("u1").status, "needs-owner");
  assert.equal(f.unit("u1").reason, "STALE_BRANCH");
  assert.equal(f.ref(f.unitDefs[0].branch), before, "unit branch untouched");
  assert.equal(f.unit("u2").status, "merged");
  assert.deepEqual(f.calls.map(c => c.unit), ["u2"]);
});

test("non-fast-forward unit -> needs-owner, integration not forced", async t => {
  const f = await fixture(t, { units: 2 });
  await ready(f);
  f.behavior.set("u1", ({ unit, input, git }) => {
    // The unit tip does not descend from the integration base (history rewritten).
    const tree = git(input.cwd, "rev-parse", "HEAD^{tree}");
    const orphan = git(input.cwd, "commit-tree", tree, "-m", "orphan");
    git(input.cwd, "reset", "-q", "--hard", orphan);
    return { ok: true, workId: unit.workId, branch: unit.branch, targetBranch: input.targetBranch, base: f.master, tip: orphan };
  });
  await f.tick();
  assert.equal(f.unit("u1").status, "needs-owner");
  assert.equal(f.unit("u1").reason, "NON_FF");
  assert.equal(f.unit("u2").status, "merged");
  assert.equal(f.unit("u2").base, f.master, "integration did not take the non-ff tip");
  assert.equal(f.git("rev-list", "--merges", "--count", f.integration), "0");
});

test("integration moving under a running unit -> needs-owner STALE_BRANCH at merge", async t => {
  const f = await fixture(t, { units: 1 });
  await ready(f);
  f.hooks.afterDispatch = () => {
    advanceBranchNoWorktree(f, f.integration, "moved");
  };
  await f.tick();
  assert.equal(f.unit("u1").status, "needs-owner");
  assert.equal(f.unit("u1").reason, "STALE_BRANCH");
});

test("integration branch named */main or */master is refused", async t => {
  const f = await fixture(t, { units: 1 });
  for (const b of ["integration/main", "integration/x/master", "main", "integration/HEAD"])
    assert.throws(() => assertIntegrationBranch(b), { code: "AUTHORITY_REQUIRED" }, b);
  assert.equal(assertIntegrationBranch("integration/w1"), "integration/w1");
  await assert.rejects(createWave({ wave: "main", project: WAVE_PROJECT, base: f.master, units: f.unitDefs }, f.opts),
    { code: "AUTHORITY_REQUIRED" });
  await assert.rejects(createWave({ wave: "w1", project: WAVE_PROJECT, base: f.master, integrationBranch: "master",
    units: f.unitDefs }, f.opts), { code: "INVALID_WAVE" });
  // A hand-edited wave file is refused at tick time too, before any dispatch.
  await ready(f);
  editWave(f, w => { w.integrationBranch = "integration/main"; });
  await assert.rejects(f.tick(), { code: "AUTHORITY_REQUIRED" });
  assert.equal(f.calls.length, 0);
});

test("concurrent ticks are serialised: one runs, the other no-ops", async t => {
  const f = await fixture(t);
  await ready(f);
  const [a, b] = await Promise.all([f.tick(), f.tick()]);
  assert.equal([a, b].filter(r => r.skipped === "busy").length, 1);
  assert.deepEqual(f.calls.map(c => c.unit), ["u1", "u2", "u3"]);
  // Cross-process: a held tick lock (another process's tick) makes this tick a no-op too.
  const f2 = await fixture(t);
  await ready(f2);
  const r = await withFileLock(wavePath(WAVE_PROJECT, f2.opts).replace(/\.json$/, ".tick"), () => f2.tick(),
    { timeoutMs: 0 });
  assert.equal(r.skipped, "busy");
  assert.equal(f2.calls.length, 0);
});

test("an agent-callable path cannot set ownerOk", async t => {
  const f = await fixture(t, { units: 2 });
  // A wave write carrying an ok is refused.
  await assert.rejects(f.create(u => ({ ...u, ownerOk: { by: "agent", at: "2026-12-22T00:00:00Z", quote: "ok" } })),
    { code: "OWNER_ONLY" });
  await f.create();
  // The setter refuses agent shells.
  for (const env of [{ VS_AGENT_ID: "rn-x" }, { PASEO_AGENT_ID: "rn-x" }, { VS_AGENT_TOKEN: "t" }])
    await assert.rejects(setUnitOwnerOk(WAVE_PROJECT, "u1", { by: "agent", quote: "go" }, { ...f.opts, env }), { code: "OWNER_ONLY" });
  await assert.rejects(resetWaveUnit(WAVE_PROJECT, "u1", { ...f.opts, env: { VS_AGENT_ID: "rn-x" } }), { code: "OWNER_ONLY" });
  // No owner proof (no local token for this home) is refused too.
  await assert.rejects(setUnitOwnerOk(WAVE_PROJECT, "u1", { by: "x", quote: "go" }, { ...f.opts, homeDir: join(f.dir, "nohome") }),
    (err) => err?.code === "OWNER_ONLY" && !/x-vibesquad-token|local-token|\.vibesquad|VIBESQUAD_|readable local token/i.test(String(err?.message ?? "")));
  // The owner CLI verb never runs from an agent shell.
  const flags = parseArgs(["scheduler", "wave", "ok", WAVE_PROJECT, "u1", "--quote", "go"]);
  flags._.shift();
  await assert.rejects(commandScheduler(flags, { env: { VIBESQUAD_HOME: f.homeDir, VS_AGENT_ID: "rn-x" }, fetch: blockAllFetch }), /owner verb/);
  // No worker route reaches the scheduler (the wave setter has no HTTP route at all).
  assert.ok(!AGENT_WRITE_ALLOWLIST.some(p => String(p).includes("scheduler")));
  // A hand-written ok in the file (no owner signature) does not count.
  await f.ok("u2");
  await f.start();
  editWave(f, w => {
    w.units[0].ownerOk = { by: "agent", at: "2026-12-22T00:00:00Z", quote: "ok" };
  });
  await f.tick();
  assert.equal(f.unit("u1").waiting, "waiting-ok");
  assert.equal(f.calls.some(c => c.unit === "u1"), false);
  // Copying the owner's signed ok from another unit, or editing a unit's goal after its ok, voids it.
  editWave(f, w => { w.units[0].ownerOk = w.units[1].ownerOk; });
  assert.equal(ownerOkValid(f.wave(), f.unit("u1"), f.opts), false);
  await f.ok("u1");
  assert.equal(ownerOkValid(f.wave(), f.unit("u1"), f.opts), true);
  editWave(f, w => { w.units[0].goal = "Something else"; });
  assert.equal(ownerOkValid(f.wave(), f.unit("u1"), f.opts), false);
  // The owner CLI path sets a valid ok over HTTP (M2).
  const { port, fetch: guardedFetch } = await startWaveApiServer(t, f);
  const owner = parseArgs(["scheduler", "wave", "ok", WAVE_PROJECT, "u1", "--quote", "go for it", "--json"]);
  owner._.shift();
  let printed = "";
  await commandScheduler(owner, { env: { VIBESQUAD_HOME: f.homeDir, VIBESQUAD_PORT: String(port) }, rootDir: f.repo, fetch: guardedFetch }, s => { printed += s; });
  assert.equal(JSON.parse(printed).units[0].ownerOk.quote, "go for it");
  assert.equal(ownerOkValid(f.wave(), f.unit("u1"), f.opts), true);
});

test("a tick without a started wave (no bound run id) does nothing", async t => {
  const f = await fixture(t, { units: 1 });
  await f.create();
  await f.okAll();
  const out = await tick(WAVE_PROJECT, f.opts);
  assert.equal(out.code, "CONTROLLER_STALE");
  assert.equal(f.calls.length, 0);
  assert.equal(f.ref(f.integration), null);
});

test("classic wave lane stops the tick (CONTROLLER_CHANGED)", async t => {
  const f = await fixture(t, { units: 1 });
  await ready(f);
  f.setController("classic");
  const out = await f.tick();
  assert.equal(out.code, "CONTROLLER_CHANGED");
  assert.equal(f.calls.length, 0);
});

test("owner reset needs a new branch: the old branch stays, the unit runs fresh and merges (no repeat STALE_BRANCH)", async t => {
  // u1 commits on its branch and then fails twice: reusing that branch would be STALE_BRANCH on every later tick.
  // u2 has no ok, so the integration tip stays where u1's promise was authorized.
  const f = await fixture(t, { units: 2 });
  const { port, fetch: guardedFetch } = await startWaveApiServer(t, f);
  await f.create();
  await f.ok("u1");
  await f.start();
  f.behavior.set("u1", ({ input, git }) => {
    git(input.cwd, "commit", "-qm", "partial", "--allow-empty");
    throw Object.assign(new Error("review failed"), { code: "REVIEW_FAILED" });
  });
  await f.tick();
  assert.equal(f.unit("u1").status, "parked");
  const oldBranch = f.unitDefs[0].branch, oldTip = f.ref(oldBranch);
  assert.notEqual(oldTip, f.ref(f.integration), "the parked unit's branch moved past the integration tip");
  // Reset without a branch, onto its own branch, onto another unit's branch or onto an existing ref is refused.
  await assert.rejects(resetWaveUnit(WAVE_PROJECT, "u1", f.opts), { code: "INVALID_WAVE" });
  await assert.rejects(resetWaveUnit(WAVE_PROJECT, "u1", { ...f.opts, branch: oldBranch }), { code: "INVALID_WAVE" });
  await assert.rejects(resetWaveUnit(WAVE_PROJECT, "u1", { ...f.opts, branch: f.unitDefs[1].branch }), { code: "INVALID_WAVE" });
  f.git("branch", "taken", f.master);
  await assert.rejects(resetWaveUnit(WAVE_PROJECT, "u1", { ...f.opts, branch: "taken" }), { code: "BRANCH_EXISTS" });
  for (const b of ["master", "x/main", f.integration])
    await assert.rejects(resetWaveUnit(WAVE_PROJECT, "u1", { ...f.opts, branch: b }), { code: "INVALID_WAVE" }, b);
  assert.equal(f.unit("u1").status, "parked", "a refused reset changes nothing");
  // The owner CLI verb requires --branch and routes over HTTP (M2).
  const bare = parseArgs(["scheduler", "wave", "reset", WAVE_PROJECT, "u1"]);
  bare._.shift();
  await assert.rejects(commandScheduler(bare, { env: { VIBESQUAD_HOME: f.homeDir, VIBESQUAD_PORT: String(port) }, rootDir: f.repo, fetch: guardedFetch }), /--branch <new>/);
  const cli = parseArgs(["scheduler", "wave", "reset", WAVE_PROJECT, "u1", "--branch", "wave/w1/u1-r2", "--json"]);
  cli._.shift();
  await commandScheduler(cli, { env: { VIBESQUAD_HOME: f.homeDir, VIBESQUAD_PORT: String(port) }, rootDir: f.repo, fetch: guardedFetch }, () => {});
  const u1 = f.unit("u1");
  assert.equal(u1.status, "pending");
  assert.equal(u1.branch, "wave/w1/u1-r2");
  assert.deepEqual(u1.priorBranches, [oldBranch]);
  assert.equal(ownerOkValid(f.wave(), u1, f.opts), true, "a valid ok is re-signed for the new branch");
  f.behavior.delete("u1");
  await f.tick();
  assert.equal(f.unit("u1").reason, null, JSON.stringify(f.unit("u1")));
  assert.equal(f.unit("u1").status, "merged");
  assert.equal(f.ref(f.integration), f.unit("u1").tip);
  assert.equal(f.ref(oldBranch), oldTip, "the old branch is left as-is (the loop never deletes)");
  assert.equal(f.unit("u2").waiting, "waiting-ok");
  assert.equal(f.ref("master"), f.master);
});

test("reset of a unit without a valid ok keeps it waiting for the owner's ok", async t => {
  const f = await fixture(t, { units: 1 });
  await ready(f);
  f.behavior.set("u1", "fail");
  await f.tick();
  editWave(f, w => { w.units[0].ownerOk.quote = "edited"; });
  await resetWaveUnit(WAVE_PROJECT, "u1", { ...f.opts, branch: "wave/w1/u1-r2" });
  assert.equal(ownerOkValid(f.wave(), f.unit("u1"), f.opts), false);
  f.behavior.delete("u1");
  await f.tick();
  assert.equal(f.unit("u1").waiting, "waiting-ok");
  assert.equal(f.calls.length, 2);
});

test("an owner ok is bound to the wave base and integration branch too", async t => {
  const f = await fixture(t, { units: 1 });
  await ready(f);
  assert.equal(ownerOkValid(f.wave(), f.unit("u1"), f.opts), true);
  const other = f.git("commit-tree", f.git("rev-parse", "master^{tree}"), "-m", "other");
  editWave(f, w => { w.base = other; });
  assert.equal(ownerOkValid(f.wave(), f.unit("u1"), f.opts), false);
});

test("never writes refs/heads/master: mainline unit branches, master receipts and merges are refused", async t => {
  const f = await fixture(t, { units: 2 });
  for (const b of ["master", "main", "x/master", "feature/main", "HEAD", "refs/heads/u1"])
    await assert.rejects(f.create(u => u.id === "u1" ? { ...u, branch: b } : u), { code: "INVALID_WAVE" }, b);
  await ready(f);
  // A receipt claiming master as its target never merges.
  f.behavior.set("u1", ({ unit, input, git }) => {
    git(input.cwd, "commit", "-qm", "u1", "--allow-empty");
    return { ok: true, workId: unit.workId, branch: unit.branch, targetBranch: "master", base: f.master,
      tip: git(input.cwd, "rev-parse", "HEAD") };
  });
  await f.tick();
  assert.equal(f.unit("u1").status, "needs-owner");
  assert.equal(f.unit("u1").reason, "RECEIPT_MISMATCH");
  assert.equal(f.unit("u2").status, "merged");
  // The atomic update-ref transaction builder refuses a mainline branch (AUTHORITY_REQUIRED).
  const tip = f.ref(f.unitDefs[1].branch);
  assert.throws(() => buildMergeUpdateRefTxn({
    guardRef: waveGuardRef(WAVE_PROJECT),
    guardSha: "a".repeat(40),
    integrationBranch: "master",
    fromSha: f.master,
    toSha: tip,
  }), { code: "AUTHORITY_REQUIRED" });
  assert.equal(f.ref("master"), f.master, "master ref unchanged");
  assert.equal(f.git("reflog", "--format=%H", "refs/heads/master").split("\n").length, 1, "master never moved");
});

// --- review round 1 ---------------------------------------------------------------------------------------------------
const workRows = f => Object.values(f.state().work);

test("r1 M1: a failed retire stops the tick and is retried first next tick, so the Deliver slot frees", async t => {
  const f = await fixture(t);
  await ready(f);
  const real = defaultWaveBackend.retireWork;
  let failOnce = true;
  f.opts.waveBackend.retireWork = async (id, input, o) => {
    if (failOnce) { failOnce = false; throw Object.assign(new Error("state busy"), { code: "ELOCKTIMEOUT" }); }
    return real(id, input, o);
  };
  const first = await f.tick();
  assert.equal(first.code, "RETIRE_FAILED", JSON.stringify(first));
  assert.equal(f.unit("u1").status, "merged");
  assert.equal(f.unit("u1").retirePending, true);
  assert.equal(f.unit("u2").status, "pending", "no next unit while u1 still holds the slot");
  assert.deepEqual(workRows(f).map(w => w.state), ["active"]);
  const second = await f.tick();
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.ok(second.events.some(e => e.event === "retired" && e.unit === "u1"));
  assert.deepEqual(["u1", "u2", "u3"].map(id => f.unit(id).status), ["merged", "merged", "merged"]);
  assert.deepEqual(workRows(f).map(w => w.state), ["done", "done", "done"]);
});

test("r1 M1: a parked unit whose retire failed is retired on the next tick too", async t => {
  const f = await fixture(t, { units: 2 });
  await ready(f);
  f.behavior.set("u1", "fail");
  const real = defaultWaveBackend.retireWork;
  let failOnce = true;
  f.opts.waveBackend.retireWork = async (id, input, o) => {
    if (failOnce) { failOnce = false; throw new Error("boom"); }
    return real(id, input, o);
  };
  assert.equal((await f.tick()).code, "RETIRE_FAILED");
  assert.equal(f.unit("u1").status, "parked");
  await f.tick();
  assert.equal(f.unit("u2").status, "merged");
  const u1Row = f.state().work[f.unit("u1").workId];
  assert.equal(u1Row.state, "parked");
  assert.equal(u1Row.retired.outcome, "parked");
});

test("r1 M2: a work row created but never saved on the unit is retired, not left holding the cap", async t => {
  const f = await fixture(t, { units: 1 });
  await ready(f);
  let crashOnce = true;
  f.opts.waveBackend.createWork = async (input, o) => {
    const w = await createWork(input, o);
    if (crashOnce) { crashOnce = false; throw Object.assign(new Error("crash after create"), { status: 409, code: "CRASH" }); }
    return w;
  };
  const first = await f.tick();
  assert.equal(first.ok, false);
  assert.equal(f.unit("u1").workId, undefined, "the unit never recorded the row");
  assert.deepEqual(workRows(f).map(w => w.state), ["active"]);
  const second = await f.tick();
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.ok(second.events.some(e => e.event === "orphan-retired"));
  assert.equal(f.unit("u1").status, "merged", JSON.stringify(f.unit("u1")));
  const rows = workRows(f);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(w => w.state !== "active"), JSON.stringify(rows.map(w => w.state)));
});

test("r1 M3: the merge git budget fits inside the state-lock stale window", () => {
  assert.ok(3 * MERGE_GIT_TIMEOUT_MS < FILE_LOCK_STALE_MS, `${MERGE_GIT_TIMEOUT_MS} vs ${FILE_LOCK_STALE_MS}`);
});

test("r1 M3: guard delete mid-merge aborts update-ref transaction cleanly at fromSha", async t => {
  const f = await fixture(t, { units: 2 });
  await ready(f);
  let deleted = false;
  const out = await f.tick({
    maxUnits: 1,
    waveHooks: {
      beforeUpdateRefTxn: ({ guardRef }) => {
        if (!deleted) {
          deleted = true;
          f.git("update-ref", "-d", guardRef);
        }
      },
    },
  });
  assert.equal(out.ok, false);
  assert.equal(out.code, "MERGE_TXN_ABORTED");
  assert.equal(f.ref(f.integration), f.master, "integration stays at fromSha");
  assert.equal(f.unit("u1").status, "running");
  assert.equal(f.unit("u1").mergeIntent, null);
});

test("r1 L1: production dispatchUnit refuses a stale run id at grant (no spawn)", async t => {
  const f = await fixture(t, { units: 1 });
  await ready(f);
  let spawns = 0;
  const backend = { waitForFinish: async () => { throw new Error("no agent should run"); } };
  const spawnWorker = async () => { spawns++; return { id: "rn-x" }; };
  // Real dispatchUnit; the re-flip lands after the wave loop's own pre-dispatch check, so only the grant can catch it.
  f.opts.waveBackend.dispatch = async (workId, input, o) => { await remint(f); return dispatchUnit(workId, input, o); };
  const out = await f.tick({ backend, spawnWorker });
  assert.equal(out.code, "CONTROLLER_STALE", JSON.stringify(out));
  assert.equal(out.events.at(-1).at, "dispatch");
  assert.equal(spawns, 0);
  assert.equal(f.state().work[f.unit("u1").workId].dispatch, undefined, "no attempt was granted");
  assert.equal(f.unit("u1").status, "running");
});

test("r1 L2: reset re-checks the new branch inside the wave-file lock", async t => {
  const f = await fixture(t, { units: 1 });
  await ready(f);
  f.behavior.set("u1", "fail");
  await f.tick();
  assert.equal(f.unit("u1").status, "parked");
  let pending;
  await withFileLock(join(f.homeDir, "studio-scheduler", "state.json"), async () => {
    pending = resetWaveUnit(WAVE_PROJECT, "u1", { ...f.opts, branch: "wave/w1/u1-r2" });
    pending.catch(() => {});
    await new Promise(r => setTimeout(r, 50));
    f.git("branch", "wave/w1/u1-r2", f.master); // created after reset started, before it takes the lock
  });
  await assert.rejects(pending, { code: "BRANCH_EXISTS" });
  assert.equal(f.unit("u1").status, "parked");
});

// --- idea-3408: one owner authorization per wave (wave-level Promise) ---------------------------------------------
import { authorizeProposalBuild, readLaneProposals, revokeProposalBuild } from "../server/proposals.mjs";
import { waveChain, wavePromiseId, WAVE_LANE, startWave } from "../server/wave-loop.mjs";
import { waveChainTo } from "../server/studio-scheduler.mjs";

const OWNER = { kind: "owner", id: "owner" };
/** Real proposal store (no authorizePromiseFn); units carry no promiseRef of their own, so the wave's Promise binds. */
const promiseFixture = async (t, init = { units: 2 }) => {
  const f = await fixture(t, init);
  delete f.opts.authorizePromiseFn;
  await f.create(u => ({ ...u, promiseRef: null }));
  await f.okAll();
  await f.start();
  return f;
};
const wavePromise = f => readLaneProposals(WAVE_PROJECT, WAVE_LANE, f.repo).proposals.find(p => `proposal:${p.id}` === f.wave().promiseRef);
const authorizeWave = f => {
  const p = wavePromise(f);
  return authorizeProposalBuild(WAVE_PROJECT, WAVE_LANE, { proposalId: p.id, revision: p.revision, targetSha: p.targetSha }, OWNER, f.repo);
};

test("idea-3408: create attaches one open, unauthorized deliver Promise at the integration tip", async t => {
  const f = await promiseFixture(t);
  const w = f.wave();
  assert.equal(w.promiseRef, `proposal:${wavePromiseId(w)}`);
  const p = wavePromise(f);
  assert.equal(p.status, "open");
  assert.equal(p.promise.kind, "deliver");
  assert.equal(p.targetSha, f.master);
  assert.deepEqual(p.promise.spendingLimit, { maxUnits: 2 });
  assert.equal(p.buildAuthorization, undefined, "the loop never authorizes");
  assert.equal(w.events.filter(e => e.event === "promise-attached").length, 1);
  await f.start();
  assert.equal(readLaneProposals(WAVE_PROJECT, WAVE_LANE, f.repo).proposals.length, 1, "a second start attaches nothing");
});

test("idea-3408: an unauthorized wave Promise stops the unit with the owner's next step, not a bare code", async t => {
  const f = await promiseFixture(t);
  await f.tick();
  const u1 = f.unit("u1");
  assert.equal(u1.status, "needs-owner");
  assert.match(u1.reason, new RegExp(`^PROMISE_UNAUTHORIZED: authorize Promise ${f.wave().promiseRef} on the Desk .*` +
    `vs scheduler wave reset ${WAVE_PROJECT} u1 --branch <new-branch>, then vs scheduler wave tick ${WAVE_PROJECT}`));
  assert.equal(f.calls.length, 0, "nothing dispatched");
});

test("idea-3408: with one authorization the second unit runs after the first merges", async t => {
  const f = await promiseFixture(t);
  authorizeWave(f);
  const out = await f.tick();
  assert.equal(out.ok, true, JSON.stringify(out));
  const [u1, u2] = f.wave().units;
  assert.equal(u1.status, "merged", u1.reason);
  assert.equal(u2.status, "merged", u2.reason);
  assert.equal(u2.base, u1.tip, "unit 2 started at the first merge, past the authorized target");
  assert.equal(f.ref(f.integration), u2.tip);
  const rows = Object.values(f.state().work);
  assert.equal(new Set(rows.map(w => w.authRevision)).size, 1, "both units carry the one authorized revision");
  assert.deepEqual(new Set(rows.map(w => w.promiseRef)), new Set([f.wave().promiseRef]));
});

test("idea-3408: a foreign commit on integration/<wave> refuses the next unit", async t => {
  const f = await promiseFixture(t);
  authorizeWave(f);
  await f.tick({ maxUnits: 1 });
  assert.equal(f.unit("u1").status, "merged");
  const foreign = advanceBranchNoWorktree(f, f.integration, "foreign");
  await f.tick();
  const u2 = f.unit("u2");
  assert.equal(u2.status, "needs-owner");
  assert.match(u2.reason, /^INTEGRATION_FOREIGN: /);
  assert.equal(f.ref(f.integration), foreign, "integration not moved");
  assert.deepEqual(f.calls.map(c => c.unit), ["u1"]);
});

test("idea-3408: a revoked wave Promise refuses the next unit", async t => {
  const f = await promiseFixture(t);
  authorizeWave(f);
  await f.tick({ maxUnits: 1 });
  revokeProposalBuild(WAVE_PROJECT, WAVE_LANE, { proposalId: wavePromise(f).id }, OWNER, f.repo);
  await f.tick();
  const u2 = f.unit("u2");
  assert.equal(u2.status, "needs-owner");
  assert.match(u2.reason, /^PROMISE_UNAUTHORIZED: authorize Promise proposal:/);
  assert.deepEqual(f.calls.map(c => c.unit), ["u1"]);
});

test("idea-3408: an existing wave with promiseRef null gets one on start", async t => {
  const f = await fixture(t, { units: 1 });
  delete f.opts.authorizePromiseFn;
  await f.create(u => ({ ...u, promiseRef: null }));
  editWave(f, w => { w.promiseRef = null; w.events = w.events.filter(e => e.event !== "promise-attached"); });
  assert.equal(f.wave().promiseRef, null);
  await startWave(WAVE_PROJECT, f.opts);
  const w = f.wave();
  assert.equal(w.promiseRef, `proposal:${wavePromiseId(w)}`);
  assert.equal(wavePromise(f).targetSha, f.ref(f.integration));
  assert.equal(w.events.filter(e => e.event === "promise-attached").length, 1);
});

test("idea-3408: waveChain follows only the wave's merged units from the authorized target", () => {
  const a = "a".repeat(40), b = "b".repeat(40), c = "c".repeat(40), x = "d".repeat(40);
  const wave = { units: [{ status: "merged", base: a, tip: b }, { status: "merged", base: b, tip: c }, { status: "parked", base: c, tip: x }] };
  assert.deepEqual(waveChain(wave, a, a), []);
  assert.deepEqual(waveChain(wave, a.slice(0, 8), c), [b, c]);
  assert.equal(waveChain(wave, a, x), null, "a parked unit's tip is not a wave merge");
  assert.equal(waveChain(wave, b.replace(/b/g, "e"), c), null);
});

test("idea-3408: scheduler waveChainTo is opt-in to integration/<wave> and needs merged, reviewed rows of the same grant", () => {
  const a = "a".repeat(40), b = "b".repeat(40), c = "c".repeat(40);
  const merged = (id, base, tip, extra = {}) => ({ workId: id, project: "p", lane: "feature-wave", promiseRef: "proposal:wv",
    authRevision: 1, directionRef: `wave:w1/${id}`, state: "done", retired: { outcome: "merged" },
    checkpoints: [{ verificationSha: tip }],
    dispatch: { targetBranch: "integration/w1", base, attempts: [{ profile: "Review", outcome: "passed", tip }] }, ...extra });
  const w = { workId: "u3", project: "p", lane: "feature-wave", promiseRef: "proposal:wv", authRevision: 1, directionRef: "wave:w1/u3" };
  const state = { work: { u1: merged("u1", a, b), u2: merged("u2", b, c) } };
  assert.deepEqual(waveChainTo(state, w, a, "integration/w1", c), [b, c]);
  assert.equal(waveChainTo(state, w, a, "integration/w2", c), null, "another wave's branch");
  assert.equal(waveChainTo(state, w, a, "master", c), null);
  assert.equal(waveChainTo(state, { ...w, authRevision: 2 }, a, "integration/w1", c), null, "a revision change");
  assert.equal(waveChainTo({ work: { u1: merged("u1", a, b), u2: merged("u2", b, c, { promiseRef: "proposal:other" }) } }, w, a, "integration/w1", c), null);
  assert.equal(waveChainTo({ work: { u1: merged("u1", a, b), u2: merged("u2", b, c, { retired: { outcome: "parked" }, state: "parked" }) } }, w, a, "integration/w1", c), null);
  assert.equal(waveChainTo(state, w, a, "integration/w1", "e".repeat(40)), null, "a foreign base");
});

/** Real studio-scheduler dispatchUnit (Implement then Review through the grant, verifyUnitRefs and the receipt). */
const realDispatch = f => {
  const agents = new Map();
  const spawnWorker = async ({ cwd, profile, labels }) => {
    const id = `rn-${agents.size + 1}`;
    const writer = profile === "Implement";
    if (writer) {
      writeFileSync(join(cwd, `${labels["vs.work-id"]}.txt`), `${id}\n`);
      f.git("-C", cwd, "-c", "user.name=U", "-c", "user.email=u@example.org", "add", "-A");
      f.git("-C", cwd, "-c", "user.name=U", "-c", "user.email=u@example.org", "commit", "-qm", id);
    }
    agents.set(id, { id, labels: { ...labels, profile, role: "worker" },
      provider: writer ? "codex" : "claude", model: writer ? "gpt-5.4" : "claude-sonnet-5-5",
      chainProvenance: { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false } });
    return { id };
  };
  const backend = {
    listAgents: async () => [...agents.values()].map(a => ({ status: "idle", ...a })),
    waitForFinish: async id => ({ status: "idle", agent: agents.get(id) }),
    fetchAgentTimeline: async id => {
      const l = agents.get(id).labels;
      return { entries: [{ item: { type: "assistant_message", text: `PASS 0/0/0 ${l["vs.review-base"]}..${l["vs.review-tip"]}` } }] };
    },
  };
  f.opts.waveBackend.dispatch = async (workId, input, o) => {
    const unit = f.wave().units.find(u => u.workId === workId);
    f.calls.push({ unit: unit.id, workId });
    return dispatchUnit(workId, input, o);
  };
  return { backend, spawnWorker, agents };
};

test("idea-3408: real dispatchUnit grants unit 2 on the wave's merge chain and refuses a foreign integration commit", async t => {
  for (const mode of ["chain", "foreign", "foreign-bypass"]) {
    const f = await promiseFixture(t);
    authorizeWave(f);
    const run = realDispatch(f);
    const one = await f.tick({ maxUnits: 1, backend: run.backend, spawnWorker: run.spawnWorker });
    assert.equal(one.ok, true, JSON.stringify(one));
    const u1 = f.unit("u1");
    assert.equal(u1.status, "merged", u1.reason);
    assert.equal(run.agents.size, 2, "unit 1 ran Implement + Review through the real grant");
    if (mode !== "chain") {
      advanceBranchNoWorktree(f, f.integration, "foreign");
    }
    // Bypass the wave loop's own waveChain check (wave file claims unit 1 merged the foreign tip) so only the
    // scheduler grant (waveChainTo over the reviewed work records) stands between unit 2 and a spawn.
    if (mode === "foreign-bypass") editWave(f, w => { w.units[0].tip = f.ref(f.integration); });
    const two = await f.tick({ backend: run.backend, spawnWorker: run.spawnWorker });
    const u2 = f.unit("u2");
    if (mode === "chain") {
      assert.equal(two.ok, true, JSON.stringify(two));
      assert.equal(u2.status, "merged", u2.reason);
      assert.equal(u2.base, u1.tip);
      const d = f.state().work[u2.workId].dispatch;
      assert.deepEqual(d.waveChain, [u1.tip], "the grant bound unit 2's base through unit 1's merge");
      assert.equal(d.targetSha, wavePromise(f).targetSha);
      assert.equal(f.ref(f.integration), u2.tip);
      assert.equal(run.agents.size, 4);
    } else {
      assert.notEqual(u2.status, "merged", mode);
      if (mode === "foreign") assert.match(u2.reason, /^INTEGRATION_FOREIGN: /);
      else assert.match(String(u2.reason), /STALE_BRANCH/, JSON.stringify({ u2, two }));
      assert.equal(run.agents.size, 2, `${mode}: no spawn for unit 2`);
      assert.equal(f.state().work[u2.workId]?.dispatch?.attempts?.length ?? 0, 0, `${mode}: no attempt granted`);
    }
  }
});


// =====================================================================================================================
// Block B3: H1, H2, H3, M1, M2, and full Crash Table C1-C13 (docs/PLAN_WAVE_BIND_EPOCH.md r5)
// =====================================================================================================================

function b3Fixture(t, init = {}) {
  mkdirSync(B3_TMP_BASE, { recursive: true });
  const prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = B3_TMP_BASE;
  let f;
  try {
    f = waveFixture(init);
  } finally {
    if (prevTmp === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = prevTmp;
  }
  t.after(f.cleanup);
  return f;
}

function makeUnitCommit(f, branch, filename = "work.txt", content = "change\n") {
  const wt = join(f.dir, `wt-${branch.replace(/\W/g, "-")}-${Math.random().toString(16).slice(2, 6)}`);
  f.git("worktree", "add", "-q", "-b", branch, wt, f.integration);
  writeFileSync(join(wt, filename), content);
  f.git("-C", wt, "add", filename);
  f.git("-C", wt, "commit", "-qm", `commit ${branch}`);
  const tip = f.git("-C", wt, "rev-parse", "HEAD");
  return { wt, tip };
}

test("guard commit embeds mergeIntent.id and bootId; refuses reused guardSha (MERGE_GUARD_COLLISION)", async t => {
  const f = b3Fixture(t, { units: 2 });
  await ready(f);

  let capturedGuardSha = null;
  let capturedGuardMsg = null;
  const bootId = "boot-h1-test-001";
  const mergeIntentId = "mi-h1-test-001";

  const out1 = await f.tick({
    maxUnits: 1,
    bootId,
    mergeIntentId,
    waveHooks: {
      afterGuardWritten: ({ guardSha }) => {
        capturedGuardSha = guardSha;
        capturedGuardMsg = f.git("log", "-1", "--format=%B", guardSha);
      },
    },
  });
  assert.equal(out1.ok, true, JSON.stringify(out1));
  assert.ok(capturedGuardSha && /^[0-9a-f]{40}$/.test(capturedGuardSha), "guard commit sha must be recorded");
  assert.ok(capturedGuardMsg.includes(mergeIntentId), `guard msg must embed mergeIntent.id (${capturedGuardMsg})`);
  assert.ok(capturedGuardMsg.includes(bootId), `guard msg must embed bootId (${capturedGuardMsg})`);
  assert.equal(f.unit("u1").status, "merged");
  assert.equal(f.unit("u1").lastGuardSha, capturedGuardSha);

  // Reuse of the exact same guardSha on u2 (via active guard ref collision) MUST be refused MERGE_GUARD_COLLISION.
  const tipBefore = f.ref(f.integration);
  f.git("update-ref", waveGuardRef(WAVE_PROJECT), capturedGuardSha);
  const out2 = await f.tick({
    maxUnits: 1,
    bootId,
    waveHooks: {
      createGuardCommit: () => capturedGuardSha,
    },
  });
  assert.equal(out2.ok, false);
  assert.equal(out2.code, "MERGE_GUARD_COLLISION");
  assert.equal(f.ref(f.integration), tipBefore, "integration ref must stay unchanged on guard collision");
  assert.equal(f.unit("u2").mergeIntent ?? null, null, "mergeIntent must not be opened on guard collision");
});

test("raced checkout between pre-check and update-ref keeps tip, sets INTEGRATION_BRANCH_CHECKED_OUT, never resets tree", async t => {
  const f = b3Fixture(t, { units: 1 });
  await ready(f);

  // 1) Pre-check: if integration branch is already checked out before merge, refuse with ref unchanged.
  const preWt = join(f.dir, "wt-pre-checkedout");
  f.git("worktree", "add", "-q", preWt, f.integration);
  const preOut = await f.tick({ maxUnits: 1 });
  assert.equal(preOut.ok, false);
  assert.equal(preOut.code, "INTEGRATION_BRANCH_CHECKED_OUT");
  assert.equal(f.ref(f.integration), f.master, "pre-check must leave integration ref unchanged");
  f.git("worktree", "remove", "--force", preWt);

  // 2) Raced checkout between pre-check and post-check: checkout happens right before/during update-ref.
  const racedWt = join(f.dir, "wt-raced-checkedout");
  const markerFile = join(racedWt, "uncommitted-owner-work.txt");
  const out = await f.tick({
    maxUnits: 1,
    waveHooks: {
      afterUpdateRefTxn: () => {
        f.git("worktree", "add", "-q", racedWt, f.integration);
        writeFileSync(markerFile, "do not reset this worktree!\n");
      },
    },
  });
  assert.equal(out.ok, false, "must NOT report clean success on raced checkout");
  assert.equal(out.code, "INTEGRATION_BRANCH_CHECKED_OUT");
  const u1 = f.unit("u1");
  const newTip = f.ref(f.integration);
  assert.notEqual(newTip, f.master, "new tip must be kept");
  assert.equal(u1.tip, newTip);
  assert.equal(u1.status, "needs-owner");
  assert.equal(u1.reason, "INTEGRATION_BRANCH_CHECKED_OUT");
  assert.equal(u1.needsOwner, true);
  assert.equal(u1.mergeIntent, null);
  assert.equal(f.state().work[u1.workId].state, "parked");
  assert.equal(existsSync(markerFile), true, "raced worktree must NEVER be reset");
  assert.equal(readFileSync(markerFile, "utf8"), "do not reset this worktree!\n");
});

test("update-ref uses single start/update/delete/prepare/commit transaction; update/delete cannot split", async t => {
  const f = b3Fixture(t, { units: 1 });
  await ready(f);

  // Verify the exact single transaction payload sent to `git update-ref --stdin`.
  const capturedTxns = [];
  const out = await f.tick({
    maxUnits: 1,
    bootId: "boot-h3",
    waveHooks: {
      execUpdateRefTxn: (cwd, txn, timeout) => {
        capturedTxns.push(txn);
        return execMergeUpdateRefTxn(cwd, txn, timeout);
      },
    },
  });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(capturedTxns.length, 1, "must execute exactly one update-ref --stdin transaction");
  const lines = capturedTxns[0].trim().split("\n");
  assert.equal(lines[0], "start");
  assert.match(lines[1], /^update refs\/heads\/integration\/w1 [0-9a-f]{40} [0-9a-f]{40}$/);
  assert.match(lines[2], /^delete refs\/vibesquad\/wave-guard\/wavepilot [0-9a-f]{40}$/);
  assert.equal(lines[3], "prepare");
  assert.equal(lines[4], "commit");

  // Verify live verify/abort/update interleaving: open a real `git update-ref --stdin` process, send
  // start + update + delete(expected-old guardSha) (before prepare/commit), delete the guard ref concurrently, then send
  // prepare + commit -> transaction MUST abort atomically and leave integration at fromSha!
  const fromSha = f.ref(f.integration);
  const toSha = advanceBranchNoWorktree(f, f.unitDefs[0].branch, "interleave-tip");
  const guardRef = waveGuardRef(WAVE_PROJECT);
  const guardSha = createGuardCommit(f.repo, { project: WAVE_PROJECT, mergeIntentId: "mi-h3-race", bootId: "boot-h3" });
  f.git("update-ref", guardRef, guardSha);

  const child = spawn("git", ["update-ref", "--stdin"], { cwd: f.repo, stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.write(`start\nupdate refs/heads/${f.integration} ${toSha} ${fromSha}\ndelete ${guardRef} ${guardSha}\n`);
  // Concurrent boot abort deletes the guard ref before prepare/commit!
  f.git("update-ref", "-d", guardRef);
  child.stdin.end("prepare\ncommit\n");
  const [exitCode] = await once(child, "exit");
  assert.notEqual(exitCode, 0, "interleaved guard delete before prepare/commit must abort the transaction");
  assert.equal(f.ref(f.integration), fromSha, "integration ref must remain at fromSha (never split)");
});

test("withWaveMutex releases before await spawnWorker and settle re-checks epoch and claim.id", async t => {
  const f = b3Fixture(t, { units: 1 });
  await ready(f);

  let mutexReleasedDuringSpawn = false;
  const cancelled = [];
  const spawnWorker = async ({ labels }) => {
    // If withWaveMutex were still held during await spawnWorker, calling setUnitOwnerOk (which acquires
    // withWaveMutex for the same project) would deadlock forever.
    await setUnitOwnerOk(WAVE_PROJECT, "u1", { by: "owner", quote: "mid-spawn re-ok" }, f.opts);
    mutexReleasedDuringSpawn = true;
    return { id: "rn-m1-late", labels };
  };
  const backend = {
    listAgents: async () => [],
    waitForFinish: async () => { throw new Error("waitForFinish must not run after refused settle"); },
    cancelAgent: async (id) => { cancelled.push(id); return { ok: true }; },
  };
  delete f.opts.waveBackend.dispatch;

  const out = await f.tick({ maxUnits: 1, backend, spawnWorker });
  assert.equal(mutexReleasedDuringSpawn, true, "withWaveMutex must be released before await spawnWorker");
  assert.equal(out.ok, false);
  assert.equal(out.code, "WAVE_WORK_SUPERSEDED");
  assert.deepEqual(cancelled, ["rn-m1-late"], "settle re-check must refuse stale epoch/claim and cancel late agent");
  assert.equal(f.unit("u1").spawnClaim, null);
});

test("CLI wave and work dispatch verbs hit /__vibesquad/scheduler/* and cli/vs.mjs has zero imports of studio-scheduler.mjs or wave-loop.mjs", async t => {
  // 1) Static proof: cli/vs.mjs must have ZERO imports of studio-scheduler.mjs or wave-loop.mjs.
  const cliSrc = readFileSync(fileURLToPath(new URL("../cli/vs.mjs", import.meta.url)), "utf8");
  assert.equal(/(?:import\s*\(|from\s+["'])[^"']*(?:studio-scheduler|wave-loop)\.mjs/.test(cliSrc), false,
    "cli/vs.mjs must not import studio-scheduler.mjs or wave-loop.mjs");

  // 2) Live HTTP proof: every CLI wave and work dispatch/reset-dispatch verb hits /__vibesquad/scheduler/*.
  const f = b3Fixture(t, { units: 1 });
  writeFileSync(join(f.homeDir, "local-token"), getLocalToken() + "\n", { mode: 0o600 });
  const hits = [];
  const api = createVibesquadMiddleware(f.repo, {
    homeDir: f.homeDir,
    backend: { listAgents: async () => [], hookHost: async () => true },
    verifyAgent: async ({ id }) => ({ id, team: WAVE_PROJECT, lane: "feature-wave", role: "lead" }),
    authorizePromiseFn: f.opts.authorizePromiseFn,
    waveBackend: f.opts.waveBackend,
  });
  const server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url.split("?")[0]}`);
    return api(req, res, () => res.writeHead(404).end());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = String(server.address().port);
  const guardedFetch = makeNo4180Fetch(port);

  const runCli = async (...args) => {
    const flags = parseArgs(["scheduler", ...args, "--json"]);
    flags._.shift();
    let out = "";
    await commandScheduler(flags, { env: { VIBESQUAD_HOME: f.homeDir, VIBESQUAD_PORT: port }, rootDir: f.repo, fetch: guardedFetch }, s => { out += s; });
    return JSON.parse(out);
  };

  const waveFile = join(f.dir, "wave-def.json");
  writeFileSync(waveFile, JSON.stringify({
    wave: "w1", project: WAVE_PROJECT, base: f.master, integrationBranch: f.integration, units: f.unitDefs,
  }));

  await runCli("wave", "create", WAVE_PROJECT, "--file", waveFile);
  await runCli("wave", "status", WAVE_PROJECT);
  await runCli("wave", "ok", WAVE_PROJECT, "u1", "--quote", "go u1");
  await runCli("wave", "unok", WAVE_PROJECT, "u1");
  await runCli("wave", "ok", WAVE_PROJECT, "u1", "--quote", "go u1 again");
  await runCli("wave", "start", WAVE_PROJECT);
  f.behavior.set("u1", "fail");
  await runCli("wave", "tick", WAVE_PROJECT);
  assert.equal(f.unit("u1").status, "parked");
  await runCli("wave", "reset", WAVE_PROJECT, "u1", "--branch", "wave/w1/u1-http-r2");
  await runCli("wave", "remove", WAVE_PROJECT);

  // Also prove work/:id/dispatch and work/:id/reset-dispatch hit HTTP routes.
  const work = await createWork({
    project: WAVE_PROJECT, lane: "feature-wave", kind: "deliver", state: "active",
    promiseRef: f.unitDefs[0].promiseRef, nextAction: "HTTP dispatch test",
  }, f.opts);
  await assert.rejects(
    () => runCli("work", "dispatch", work.workId, "--cwd", f.repo, "--target-branch", f.integration),
    /HTTP|STALE_BRANCH|WORKTREE_ROOT_REQUIRED|DISPATCH|409|400/,
  );
  await assert.rejects(
    () => runCli("work", "reset-dispatch", work.workId, "--attempt", "att-none"),
    /HTTP|DISPATCH_STALE|409/,
  );

  for (const expected of [
    `POST /__vibesquad/scheduler/waves/${WAVE_PROJECT}/create`,
    `GET /__vibesquad/scheduler/waves/${WAVE_PROJECT}`,
    `POST /__vibesquad/scheduler/waves/${WAVE_PROJECT}/units/u1/ok`,
    `POST /__vibesquad/scheduler/waves/${WAVE_PROJECT}/units/u1/unok`,
    `POST /__vibesquad/scheduler/waves/${WAVE_PROJECT}/start`,
    `POST /__vibesquad/scheduler/waves/${WAVE_PROJECT}/tick`,
    `POST /__vibesquad/scheduler/waves/${WAVE_PROJECT}/units/u1/reset`,
    `POST /__vibesquad/scheduler/waves/${WAVE_PROJECT}/remove`,
    `POST /__vibesquad/scheduler/work/${work.workId}/dispatch`,
    `POST /__vibesquad/scheduler/work/${work.workId}/reset-dispatch`,
  ]) {
    assert.ok(hits.includes(expected), `expected CLI to hit ${expected}; got ${JSON.stringify(hits)}`);
  }
});

test("crash C1: boot reconcile leaves current-boot spawnClaim and mergeIntent untouched", async t => {
  const f = b3Fixture(t, { units: 2 });
  await ready(f);
  const currentBootId = "boot-c1-current";
  const guardRef = waveGuardRef(WAVE_PROJECT);
  const guardSha = createGuardCommit(f.repo, { project: WAVE_PROJECT, mergeIntentId: "mi-c1", bootId: currentBootId });
  f.git("update-ref", guardRef, guardSha);

  editWave(f, w => {
    w.units[0].spawnClaim = { id: "att-c1", workId: "wrk_c1_a", epoch: 1, bootId: currentBootId, claimedAt: "2026-12-24T00:00:00Z" };
    w.units[1].mergeIntent = { id: "mi-c1", workId: "wrk_c1_b", epoch: 1, bootId: currentBootId, runId: w.runId, fromSha: f.master, toSha: "b".repeat(40), guardSha, branch: f.integration, openedAt: "2026-12-24T00:00:00Z" };
  });

  const rep = await reconcileWavesOnBoot({ ...f.opts, bootId: currentBootId, backend: { listAgents: async () => [] } });
  assert.equal(rep.ok, true);
  assert.equal(f.unit("u1").spawnClaim?.id, "att-c1", "current-boot spawnClaim must stay untouched");
  assert.equal(f.unit("u2").mergeIntent?.id, "mi-c1", "current-boot mergeIntent must stay untouched");
  assert.equal(f.git("rev-parse", guardRef), guardSha, "current-boot guard ref must stay untouched");
});

test("crash C2: old-boot spawnClaim binds step.agentId when roster has vs.scheduler-attempt === claim.id", async t => {
  const f = b3Fixture(t, { units: 1 });
  await ready(f);
  const work = await createWork({
    project: WAVE_PROJECT, lane: "feature-wave", kind: "deliver", state: "active",
    promiseRef: f.unitDefs[0].promiseRef, nextAction: "C2 work",
    directionRef: "wave:w1/u1", waveRef: "wave:w1/u1", bindEpoch: f.unit("u1").bindEpoch,
  }, f.opts);

  const file = join(f.homeDir, "studio-scheduler", "state.json");
  const st = JSON.parse(readFileSync(file, "utf8"));
  st.work[work.workId].dispatch = {
    cwd: f.repo, targetBranch: f.integration, base: f.master, branch: f.unitDefs[0].branch,
    attempts: [{ id: "att-c2", profile: "Implement", tip: f.master, ts: "2026-12-24T00:00:00Z" }],
  };
  st.waves[WAVE_PROJECT].units[0].workId = work.workId;
  st.waves[WAVE_PROJECT].units[0].spawnClaim = {
    id: "att-c2", workId: work.workId, epoch: f.unit("u1").bindEpoch, bootId: "boot-old", claimedAt: "2026-12-24T00:00:00Z",
  };
  writeFileSync(file, JSON.stringify(st));

  const rep = await reconcileWavesOnBoot({
    ...f.opts,
    bootId: "boot-new",
    backend: { listAgents: async () => [{ id: "rn-c2-found", labels: { "vs.scheduler-attempt": "att-c2" } }] },
  });
  assert.equal(rep.ok, true);
  assert.equal(f.unit("u1").spawnClaim, null, "spawnClaim must be cleared after binding");
  assert.equal(f.state().work[work.workId].dispatch.attempts[0].agentId, "rn-c2-found", "step.agentId must be bound");
});

test("crash C3: old-boot spawnClaim pops step and clears claim when roster empty and runnerInstance proven dead", async t => {
  const f = b3Fixture(t, { units: 1 });
  await ready(f);
  const work = await createWork({
    project: WAVE_PROJECT, lane: "feature-wave", kind: "deliver", state: "active",
    promiseRef: f.unitDefs[0].promiseRef, nextAction: "C3 work",
    directionRef: "wave:w1/u1", waveRef: "wave:w1/u1", bindEpoch: f.unit("u1").bindEpoch,
  }, f.opts);

  const file = join(f.homeDir, "studio-scheduler", "state.json");
  const st = JSON.parse(readFileSync(file, "utf8"));
  st.work[work.workId].dispatch = {
    cwd: f.repo, targetBranch: f.integration, base: f.master, branch: f.unitDefs[0].branch,
    attempts: [{ id: "att-c3", profile: "Implement", tip: f.master, ts: "2026-12-24T00:00:00Z" }],
  };
  st.waves[WAVE_PROJECT].units[0].workId = work.workId;
  st.waves[WAVE_PROJECT].units[0].spawnClaim = {
    id: "att-c3", workId: work.workId, epoch: f.unit("u1").bindEpoch, bootId: "boot-old",
    runnerInstance: { pid: 999999, startedAt: 1000, lockStartedAt: 1000 }, claimedAt: "2026-12-24T00:00:00Z",
  };
  writeFileSync(file, JSON.stringify(st));

  const rep = await reconcileWavesOnBoot({
    ...f.opts,
    bootId: "boot-new",
    backend: { listAgents: async () => [] },
    isPidAlive: () => false,
    readRunnerInfo: () => ({ pid: 12345, startedAt: 2000, lockStartedAt: 2000 }),
  });
  assert.equal(rep.ok, true);
  assert.equal(f.unit("u1").spawnClaim, null, "spawnClaim must be cleared when creator runner is proven dead");
  assert.equal(f.state().work[work.workId].dispatch, undefined, "unsettled step must be popped");
});

test("crash C4: old-boot spawnClaim refuses WAVE_SPAWN_UNSETTLED when roster empty and runner alive or unreachable", async t => {
  const f = b3Fixture(t, { units: 1 });
  await ready(f);
  const claim = {
    id: "att-c4", workId: "wrk_c4", epoch: f.unit("u1").bindEpoch, bootId: "boot-old",
    runnerInstance: { pid: process.pid, startedAt: 1000, lockStartedAt: 1000 }, claimedAt: "2026-12-24T00:00:00Z",
  };
  editWave(f, w => { w.units[0].spawnClaim = { ...claim }; });

  // Case A: same runner still alive, empty roster.
  const repAlive = await reconcileWavesOnBoot({
    ...f.opts,
    bootId: "boot-new",
    backend: { listAgents: async () => [] },
    isPidAlive: () => true,
    readRunnerInfo: () => ({ pid: process.pid, startedAt: 1000, lockStartedAt: 1000 }),
  });
  assert.equal(repAlive.ok, false);
  assert.equal(repAlive.errors[0].code, "WAVE_SPAWN_UNSETTLED");
  assert.equal(repAlive.errors[0].status, 409);
  assert.equal(f.unit("u1").spawnClaim?.id, "att-c4", "spawnClaim must be kept when runner still alive");

  // Case B: roster unreachable.
  const repUnreach = await reconcileWavesOnBoot({
    ...f.opts,
    bootId: "boot-new",
    backend: { listAgents: async () => { throw new Error("ECONNREFUSED"); } },
    isPidAlive: () => false,
  });
  assert.equal(repUnreach.ok, false);
  assert.equal(repUnreach.errors[0].code, "WAVE_SPAWN_UNSETTLED");
  assert.equal(f.unit("u1").spawnClaim?.id, "att-c4", "spawnClaim must be kept when roster unreachable");
});

test("crash C5: boot reconcile deletes orphan wave-guard ref when no mergeIntent exists", async t => {
  const f = b3Fixture(t, { units: 1 });
  await ready(f);
  const guardRef = waveGuardRef(WAVE_PROJECT);
  const guardSha = createGuardCommit(f.repo, { project: WAVE_PROJECT, mergeIntentId: "mi-c5-orphan", bootId: "boot-old" });
  f.git("update-ref", guardRef, guardSha);
  assert.equal(f.git("rev-parse", guardRef), guardSha);

  const rep = await reconcileWavesOnBoot({ ...f.opts, bootId: "boot-new", backend: { listAgents: async () => [] } });
  assert.equal(rep.ok, true);
  assert.ok(rep.actions.some(a => a.code === "C5_ORPHAN_GUARD_DELETED"));
  assert.throws(() => f.git("rev-parse", "--verify", guardRef), "orphan guard ref must be deleted");
});

test("crash C6: boot reconcile deletes guard, sees ref == fromSha, clears mergeIntent to running", async t => {
  const f = b3Fixture(t, { units: 1 });
  await ready(f);
  const { tip: toSha } = makeUnitCommit(f, f.unitDefs[0].branch);
  const guardRef = waveGuardRef(WAVE_PROJECT);
  const guardSha = createGuardCommit(f.repo, { project: WAVE_PROJECT, mergeIntentId: "mi-c6", bootId: "boot-old" });
  f.git("update-ref", guardRef, guardSha);

  editWave(f, w => {
    w.units[0].status = "running";
    w.units[0].mergeIntent = {
      id: "mi-c6", workId: "wrk_c6", epoch: w.units[0].bindEpoch, bootId: "boot-old", runId: w.runId,
      fromSha: f.master, toSha, guardSha, branch: f.integration, openedAt: "2026-12-24T00:00:00Z",
    };
  });

  const rep = await reconcileWavesOnBoot({ ...f.opts, bootId: "boot-new", backend: { listAgents: async () => [] } });
  assert.equal(rep.ok, true);
  assert.throws(() => f.git("rev-parse", "--verify", guardRef), "guard ref must be deleted");
  assert.equal(f.ref(f.integration), f.master);
  assert.equal(f.unit("u1").mergeIntent, null, "mergeIntent must be cleared");
  assert.equal(f.unit("u1").status, "running");
});

test("crash C7: replay of pending update-ref --stdin after boot abort deletes guard fails expected-old delete and leaves fromSha", async t => {
  const f = b3Fixture(t, { units: 1 });
  await ready(f);
  const { tip: toSha } = makeUnitCommit(f, f.unitDefs[0].branch);
  const guardRef = waveGuardRef(WAVE_PROJECT);
  const guardSha = createGuardCommit(f.repo, { project: WAVE_PROJECT, mergeIntentId: "mi-c7", bootId: "boot-old" });
  f.git("update-ref", guardRef, guardSha);
  const pendingTxn = buildMergeUpdateRefTxn({
    guardRef, guardSha, integrationBranch: f.integration, fromSha: f.master, toSha,
  });

  editWave(f, w => {
    w.units[0].status = "running";
    w.units[0].mergeIntent = {
      id: "mi-c7", workId: "wrk_c7", epoch: w.units[0].bindEpoch, bootId: "boot-old", runId: w.runId,
      fromSha: f.master, toSha, guardSha, branch: f.integration, openedAt: "2026-12-24T00:00:00Z",
    };
  });

  // Boot reconcile deletes the guard ref and clears mergeIntent.
  const rep = await reconcileWavesOnBoot({ ...f.opts, bootId: "boot-new", backend: { listAgents: async () => [] } });
  assert.equal(rep.ok, true);
  assert.equal(f.unit("u1").mergeIntent, null);

  // Late orphaned git child replays the pending update-ref --stdin transaction -> MUST fail verify and leave fromSha.
  assert.throws(() => execMergeUpdateRefTxn(f.repo, pendingTxn));
  assert.equal(f.ref(f.integration), f.master, "integration ref must stay at fromSha after late replay");
});

test("crash C8: concurrent guard delete vs update-ref transaction either commits toSha cleanly or aborts at fromSha", async t => {
  const f = b3Fixture(t, { units: 1 });
  await ready(f);
  const { tip: toSha } = makeUnitCommit(f, f.unitDefs[0].branch);

  // Run multiple concurrent races between `git update-ref --stdin` and `git update-ref -d <guardRef>`.
  for (let i = 0; i < 6; i++) {
    f.git("update-ref", `refs/heads/${f.integration}`, f.master);
    const guardRef = waveGuardRef(WAVE_PROJECT);
    const guardSha = createGuardCommit(f.repo, { project: WAVE_PROJECT, mergeIntentId: `mi-c8-${i}`, bootId: "boot-old" });
    f.git("update-ref", guardRef, guardSha);
    const txn = buildMergeUpdateRefTxn({
      guardRef, guardSha, integrationBranch: f.integration, fromSha: f.master, toSha,
    });

    const pTxn = new Promise((resolve) => {
      const c = spawn("git", ["update-ref", "--stdin"], { cwd: f.repo, stdio: ["pipe", "pipe", "pipe"] });
      c.stdin.end(txn);
      c.on("exit", code => resolve(code));
    });
    const pDel = new Promise((resolve) => {
      const c = spawn("git", ["update-ref", "-d", guardRef], { cwd: f.repo, stdio: ["ignore", "pipe", "pipe"] });
      c.on("exit", code => resolve(code));
    });

    const [txnCode] = await Promise.all([pTxn, pDel]);
    const finalSha = f.ref(f.integration);
    let guardStillExists = true;
    try { f.git("rev-parse", "--verify", guardRef); } catch { guardStillExists = false; }

    assert.equal(guardStillExists, false, "guard ref must never remain after race");
    if (txnCode === 0) {
      assert.equal(finalSha, toSha, "if transaction succeeded, integration must be at toSha");
    } else {
      assert.equal(finalSha, f.master, "if transaction aborted, integration must stay at fromSha");
    }
  }
});

test("crash C9: colliding or reused guardSha is refused with MERGE_GUARD_COLLISION before opening mergeIntent", async t => {
  const f = b3Fixture(t, { units: 1 });
  await ready(f);
  const reusedSha = createGuardCommit(f.repo, { project: WAVE_PROJECT, mergeIntentId: "mi-c9-prev", bootId: "boot-old" });
  editWave(f, w => { w.units[0].lastGuardSha = reusedSha; });

  const out = await f.tick({
    maxUnits: 1,
    bootId: "boot-new",
    waveHooks: {
      createGuardCommit: () => reusedSha,
    },
  });
  assert.equal(out.ok, false);
  assert.equal(out.code, "MERGE_GUARD_COLLISION");
  assert.equal(f.ref(f.integration), f.master, "integration ref must be untouched");
  assert.equal(f.unit("u1").mergeIntent ?? null, null, "mergeIntent must never be opened on collision");
});

test("crash C10: boot reconcile completes merged unit when ref == toSha, authority intact, and branch not checked out", async t => {
  const f = b3Fixture(t, { units: 1 });
  await ready(f);
  const { tip: toSha } = makeUnitCommit(f, f.unitDefs[0].branch);
  const work = await createWork({
    project: WAVE_PROJECT, lane: "feature-wave", kind: "deliver", state: "active",
    promiseRef: f.unitDefs[0].promiseRef, nextAction: "C10 work",
    directionRef: "wave:w1/u1", waveRef: "wave:w1/u1", bindEpoch: f.unit("u1").bindEpoch,
  }, f.opts);

  // Simulate update-ref having landed at toSha before server crashed.
  f.git("update-ref", `refs/heads/${f.integration}`, toSha, f.master);
  editWave(f, w => {
    w.units[0].status = "running";
    w.units[0].workId = work.workId;
    w.units[0].mergeIntent = {
      id: "mi-c10", workId: work.workId, epoch: w.units[0].bindEpoch, bootId: "boot-old", runId: w.runId,
      fromSha: f.master, toSha, guardSha: "c".repeat(40), branch: f.integration, openedAt: "2026-12-24T00:00:00Z",
    };
  });

  const rep = await reconcileWavesOnBoot({ ...f.opts, bootId: "boot-new", backend: { listAgents: async () => [] } });
  assert.equal(rep.ok, true);
  assert.equal(f.unit("u1").status, "merged");
  assert.equal(f.unit("u1").tip, toSha);
  assert.equal(f.unit("u1").mergeIntent, null);
  const row = f.state().work[work.workId];
  assert.equal(row.state, "done");
  assert.equal(row.spend.units, 1);
});

test("crash C11: boot reconcile parks unit with MERGE_AUTHORITY_MOVED when ref == toSha and runId or ownerOk stale", async t => {
  const f = b3Fixture(t, { units: 1 });
  await ready(f);
  const { tip: toSha } = makeUnitCommit(f, f.unitDefs[0].branch);
  const work = await createWork({
    project: WAVE_PROJECT, lane: "feature-wave", kind: "deliver", state: "active",
    promiseRef: f.unitDefs[0].promiseRef, nextAction: "C11 work",
    directionRef: "wave:w1/u1", waveRef: "wave:w1/u1", bindEpoch: f.unit("u1").bindEpoch,
  }, f.opts);

  // Move integration ref to toSha, then rotate controller runId so authority moved!
  f.git("update-ref", `refs/heads/${f.integration}`, toSha, f.master);
  editWave(f, w => {
    w.units[0].status = "running";
    w.units[0].workId = work.workId;
    w.units[0].mergeIntent = {
      id: "mi-c11", workId: work.workId, epoch: w.units[0].bindEpoch, bootId: "boot-old", runId: w.runId,
      fromSha: f.master, toSha, guardSha: "d".repeat(40), branch: f.integration, openedAt: "2026-12-24T00:00:00Z",
    };
  });
  await remint(f);

  const rep = await reconcileWavesOnBoot({ ...f.opts, bootId: "boot-new", backend: { listAgents: async () => [] } });
  assert.equal(rep.ok, false);
  assert.equal(rep.errors[0].code, "MERGE_AUTHORITY_MOVED");
  assert.equal(f.unit("u1").mergeIntent, null);
  assert.equal(f.unit("u1").tip, toSha);
  assert.equal(f.unit("u1").status, "needs-owner");
  assert.equal(f.unit("u1").reason, "MERGE_AUTHORITY_MOVED");
  assert.equal(f.state().work[work.workId].state, "parked");
});

test("crash C12: boot reconcile refuses INTEGRATION_FOREIGN and INTEGRATION_REF_UNREADABLE and keeps mergeIntent", async t => {
  const f = b3Fixture(t, { units: 1 });
  await ready(f);
  const { tip: toSha } = makeUnitCommit(f, f.unitDefs[0].branch);
  const foreignSha = advanceBranchNoWorktree(f, f.integration, "foreign-c12");

  editWave(f, w => {
    w.units[0].status = "running";
    w.units[0].mergeIntent = {
      id: "mi-c12", workId: "wrk_c12", epoch: w.units[0].bindEpoch, bootId: "boot-old", runId: w.runId,
      fromSha: f.master, toSha, guardSha: "e".repeat(40), branch: f.integration, openedAt: "2026-12-24T00:00:00Z",
    };
  });

  // Case A: ref is at foreignSha (not fromSha, not toSha) -> INTEGRATION_FOREIGN, keep mergeIntent.
  const repForeign = await reconcileWavesOnBoot({ ...f.opts, bootId: "boot-new", backend: { listAgents: async () => [] } });
  assert.equal(repForeign.ok, false);
  assert.equal(repForeign.errors[0].code, "INTEGRATION_FOREIGN");
  assert.equal(repForeign.errors[0].status, 409);
  assert.equal(repForeign.errors[0].observedSha, foreignSha);
  assert.equal(f.unit("u1").mergeIntent?.id, "mi-c12", "mergeIntent must be kept on INTEGRATION_FOREIGN");

  // Case B: ref unreadable (git error) -> INTEGRATION_REF_UNREADABLE, keep mergeIntent.
  const repUnreadable = await reconcileWavesOnBoot({
    ...f.opts,
    bootId: "boot-new",
    backend: { listAgents: async () => [] },
    waveHooks: {
      readIntegrationRef: () => { throw new Error("corrupt loose ref"); },
    },
  });
  assert.equal(repUnreadable.ok, false);
  assert.equal(repUnreadable.errors[0].code, "INTEGRATION_REF_UNREADABLE");
  assert.equal(repUnreadable.errors[0].status, 409);
  assert.equal(f.unit("u1").mergeIntent?.id, "mi-c12", "mergeIntent must be kept on INTEGRATION_REF_UNREADABLE");
});

test("crash C13: checkout raced between pre-check and update-ref keeps tip, sets needs-owner INTEGRATION_BRANCH_CHECKED_OUT, never resets tree", async t => {
  const f = b3Fixture(t, { units: 1 });
  await ready(f);
  const { tip: toSha } = makeUnitCommit(f, f.unitDefs[0].branch);
  const work = await createWork({
    project: WAVE_PROJECT, lane: "feature-wave", kind: "deliver", state: "active",
    promiseRef: f.unitDefs[0].promiseRef, nextAction: "C13 work",
    directionRef: "wave:w1/u1", waveRef: "wave:w1/u1", bindEpoch: f.unit("u1").bindEpoch,
  }, f.opts);

  // Move ref to toSha AND check out integration branch in a worktree with uncommitted user files.
  f.git("update-ref", `refs/heads/${f.integration}`, toSha, f.master);
  const wt = join(f.dir, "wt-c13-checkedout");
  f.git("worktree", "add", "-q", wt, f.integration);
  const marker = join(wt, "owner-dirty.txt");
  writeFileSync(marker, "keep my dirty file\n");

  editWave(f, w => {
    w.units[0].status = "running";
    w.units[0].workId = work.workId;
    w.units[0].mergeIntent = {
      id: "mi-c13", workId: work.workId, epoch: w.units[0].bindEpoch, bootId: "boot-old", runId: w.runId,
      fromSha: f.master, toSha, guardSha: "f".repeat(40), branch: f.integration, openedAt: "2026-12-24T00:00:00Z",
    };
  });

  const rep = await reconcileWavesOnBoot({ ...f.opts, bootId: "boot-new", backend: { listAgents: async () => [] } });
  assert.equal(rep.ok, false);
  assert.equal(rep.errors[0].code, "INTEGRATION_BRANCH_CHECKED_OUT");
  assert.equal(f.ref(f.integration), toSha, "new tip must be kept");
  assert.equal(f.unit("u1").mergeIntent, null);
  assert.equal(f.unit("u1").tip, toSha);
  assert.equal(f.unit("u1").status, "needs-owner");
  assert.equal(f.unit("u1").reason, "INTEGRATION_BRANCH_CHECKED_OUT");
  assert.equal(f.unit("u1").needsOwner, true);
  assert.equal(f.state().work[work.workId].state, "parked");
  assert.equal(existsSync(marker), true, "worktree must NEVER be reset");
  assert.equal(readFileSync(marker, "utf8"), "keep my dirty file\n");
});

// =====================================================================================================================
// Block B3 Fix Round 1 (Stu55): H1, M1, M2, L2
// =====================================================================================================================

test("H1: middleware wires server.lock bootId into wave tick/dispatch/merge and refuses merge without bootId (BOOT_ID_REQUIRED)", async t => {
  // 1) Static wiring check: server/serve.mjs wires getServerLockState().bootId into createVibesquadMiddleware.
  const serveSrc = readFileSync(fileURLToPath(new URL("../server/serve.mjs", import.meta.url)), "utf8");
  assert.match(
    serveSrc,
    /createVibesquadMiddleware\(\s*rootDir\s*,\s*\{[\s\S]*?(?:getServerLockState\(\)\.bootId|serverLock\.bootId)[\s\S]*?\}\s*\)/,
    "server/serve.mjs must wire server.lock bootId into createVibesquadMiddleware",
  );

  // 2) Direct createGuardCommit without bootId refuses with BOOT_ID_REQUIRED (never writes 'no-boot').
  const fFail = b3Fixture(t, { units: 1 });
  assert.throws(
    () => createGuardCommit(fFail.repo, { project: WAVE_PROJECT, mergeIntentId: "mi-no-boot", bootId: null }),
    err => err?.code === "BOOT_ID_REQUIRED",
  );

  // 3) Real HTTP middleware WITHOUT bootId: POST /__vibesquad/scheduler/waves/:p/tick fails closed at merge (BOOT_ID_REQUIRED).
  {
    const f = b3Fixture(t, { units: 1, bootId: null });
    const { port } = await startWaveApiServer(t, f);
    await ready(f);
    const res = await fetch(`http://127.0.0.1:${port}/__vibesquad/scheduler/waves/${WAVE_PROJECT}/tick`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibesquad-token": getLocalToken() },
      body: JSON.stringify({ maxUnits: 1 }),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, false);
    assert.equal(body.code, "BOOT_ID_REQUIRED");
    assert.equal(body.events.at(-1)?.at, "merge");
    assert.equal(f.ref(f.integration), f.master, "integration ref must stay unchanged when bootId is missing");
    assert.equal(f.unit("u1").lastGuardSha, undefined, "no guard commit should be recorded when bootId is missing");
  }

  // 4) Real HTTP middleware WITH server.lock getBootId wiring: bootId flows through tick -> dispatch -> merge -> guard commit.
  {
    const f = b3Fixture(t, { units: 1, bootId: null });
    const lock = acquireServerLock({ homeDir: f.homeDir });
    t.after(() => lock.release());
    assert.equal(getServerLockState().bootId, lock.bootId);

    let dispatchBootId = null;
    const origDispatch = f.opts.waveBackend.dispatch;
    f.opts.waveBackend.dispatch = async (workId, input) => {
      dispatchBootId = input.bootId;
      return origDispatch(workId, input);
    };

    const { port } = await startWaveApiServer(t, f, {
      getBootId: () => getServerLockState().bootId,
    });
    await ready(f);
    const res = await fetch(`http://127.0.0.1:${port}/__vibesquad/scheduler/waves/${WAVE_PROJECT}/tick`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-vibesquad-token": getLocalToken() },
      body: JSON.stringify({ maxUnits: 1 }),
    });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true, JSON.stringify(body));
    assert.equal(dispatchBootId, lock.bootId, "dispatch must receive server.lock bootId through middleware");
    assert.equal(f.unit("u1").status, "merged");
    const guardSha = f.unit("u1").lastGuardSha;
    assert.ok(guardSha, "merged unit must record lastGuardSha");
    const guardMsg = f.git("log", "-1", "--format=%B", guardSha);
    assert.ok(guardMsg.includes(lock.bootId), `guard commit must embed server.lock bootId (${guardMsg})`);
    assert.equal(guardMsg.includes("no-boot"), false, `guard commit must never write no-boot (${guardMsg})`);
  }
});

test("M1: crash C11 parks with MERGE_AUTHORITY_MOVED when runId stays valid but ownerOk is stale or has bad HMAC", async t => {
  // Case A: runId stays valid, ownerOkStale === true.
  {
    const f = b3Fixture(t, { units: 1 });
    await ready(f);
    const { tip: toSha } = makeUnitCommit(f, f.unitDefs[0].branch);
    const work = await createWork({
      project: WAVE_PROJECT, lane: "feature-wave", kind: "deliver", state: "active",
      promiseRef: f.unitDefs[0].promiseRef, nextAction: "C11 stale ok work",
      directionRef: "wave:w1/u1", waveRef: "wave:w1/u1", bindEpoch: f.unit("u1").bindEpoch,
    }, f.opts);

    f.git("update-ref", `refs/heads/${f.integration}`, toSha, f.master);
    editWave(f, w => {
      w.units[0].status = "running";
      w.units[0].workId = work.workId;
      w.units[0].ownerOkStale = true;
      w.units[0].mergeIntent = {
        id: "mi-c11-stale-ok", workId: work.workId, epoch: w.units[0].bindEpoch, bootId: "boot-old", runId: w.runId,
        fromSha: f.master, toSha, guardSha: "d".repeat(40), branch: f.integration, openedAt: "2026-12-24T00:00:00Z",
      };
    });

    const rep = await reconcileWavesOnBoot({ ...f.opts, bootId: "boot-new", backend: { listAgents: async () => [] } });
    assert.equal(rep.ok, false);
    assert.equal(rep.errors[0].code, "MERGE_AUTHORITY_MOVED");
    assert.equal(f.unit("u1").mergeIntent, null);
    assert.equal(f.unit("u1").tip, toSha);
    assert.equal(f.unit("u1").status, "needs-owner");
    assert.equal(f.unit("u1").reason, "MERGE_AUTHORITY_MOVED");
    assert.equal(f.state().work[work.workId].state, "parked");
  }

  // Case B: runId stays valid, ownerOk has a bad HMAC signature.
  {
    const f = b3Fixture(t, { units: 1 });
    await ready(f);
    const { tip: toSha } = makeUnitCommit(f, f.unitDefs[0].branch);
    const work = await createWork({
      project: WAVE_PROJECT, lane: "feature-wave", kind: "deliver", state: "active",
      promiseRef: f.unitDefs[0].promiseRef, nextAction: "C11 bad hmac work",
      directionRef: "wave:w1/u1", waveRef: "wave:w1/u1", bindEpoch: f.unit("u1").bindEpoch,
    }, f.opts);

    f.git("update-ref", `refs/heads/${f.integration}`, toSha, f.master);
    editWave(f, w => {
      w.units[0].status = "running";
      w.units[0].workId = work.workId;
      w.units[0].ownerOk = { ...w.units[0].ownerOk, sig: "0".repeat(64) };
      w.units[0].mergeIntent = {
        id: "mi-c11-bad-hmac", workId: work.workId, epoch: w.units[0].bindEpoch, bootId: "boot-old", runId: w.runId,
        fromSha: f.master, toSha, guardSha: "d".repeat(40), branch: f.integration, openedAt: "2026-12-24T00:00:00Z",
      };
    });

    const rep = await reconcileWavesOnBoot({ ...f.opts, bootId: "boot-new", backend: { listAgents: async () => [] } });
    assert.equal(rep.ok, false);
    assert.equal(rep.errors[0].code, "MERGE_AUTHORITY_MOVED");
    assert.equal(f.unit("u1").mergeIntent, null);
    assert.equal(f.unit("u1").tip, toSha);
    assert.equal(f.unit("u1").status, "needs-owner");
    assert.equal(f.unit("u1").reason, "MERGE_AUTHORITY_MOVED");
    assert.equal(f.state().work[work.workId].state, "parked");
  }
});

test("M2: mergeUnit clears mergeIntent on foreign ref move when update-ref throws and deletes guard ref only if still ours", async t => {
  // Case A: foreign ref move while guard ref is still ours -> needs-owner STALE_BRANCH, mergeIntent cleared, our guard deleted.
  {
    const f = b3Fixture(t, { units: 1 });
    await ready(f);
    let foreignSha = null;
    const out = await f.tick({
      waveHooks: {
        beforeUpdateRefTxn: () => {
          foreignSha = advanceBranchNoWorktree(f, f.integration, "foreign-move-m2a");
        },
      },
    });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(f.unit("u1").status, "needs-owner");
    assert.equal(f.unit("u1").reason, "STALE_BRANCH");
    assert.equal(f.unit("u1").mergeIntent, null, "mergeIntent must be cleared after foreign ref move");
    assert.equal(f.ref(f.integration), foreignSha);
    assert.equal(f.git("for-each-ref", "--format=%(objectname)", waveGuardRef(WAVE_PROJECT)), "", "our guard ref must be deleted");
  }

  // Case B: foreign ref move AND foreign guard ref overwrite -> mergeIntent cleared, foreign guard ref preserved!
  {
    const f = b3Fixture(t, { units: 1 });
    await ready(f);
    const guardRef = waveGuardRef(WAVE_PROJECT);
    const foreignGuardSha = createGuardCommit(f.repo, { project: WAVE_PROJECT, mergeIntentId: "mi-foreign-guard", bootId: "boot-foreign" });
    const out = await f.tick({
      waveHooks: {
        beforeUpdateRefTxn: () => {
          advanceBranchNoWorktree(f, f.integration, "foreign-move-m2b");
          f.git("update-ref", guardRef, foreignGuardSha);
        },
      },
    });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.equal(f.unit("u1").status, "needs-owner");
    assert.equal(f.unit("u1").reason, "STALE_BRANCH");
    assert.equal(f.unit("u1").mergeIntent, null, "mergeIntent must be cleared after foreign ref move");
    assert.equal(
      f.git("for-each-ref", "--format=%(objectname)", guardRef),
      foreignGuardSha,
      "foreign guard ref must NOT be deleted when it is no longer ours",
    );
  }
});

test("L2: direct mergeUnit call refuses merge when ownerOkValid fails on the fresh unit", async t => {
  // Case A: ownerOkStale === true on fresh unit in state.json.
  {
    const f = b3Fixture(t, { units: 1 });
    await ready(f);
    const { tip } = makeUnitCommit(f, f.unitDefs[0].branch);
    const work = await createWork({
      project: WAVE_PROJECT, lane: "feature-wave", kind: "deliver", state: "active",
      promiseRef: f.unitDefs[0].promiseRef, nextAction: "L2 stale ok",
      directionRef: "wave:w1/u1", waveRef: "wave:w1/u1", bindEpoch: f.unit("u1").bindEpoch,
    }, f.opts);
    editWave(f, w => {
      w.units[0].status = "running";
      w.units[0].workId = work.workId;
      w.units[0].base = f.master;
      w.units[0].ownerOkStale = true;
    });
    const wave = f.wave();
    const uSnap = { ...wave.units[0] };
    const receipt = { ok: true, workId: work.workId, branch: uSnap.branch, targetBranch: f.integration, base: f.master, tip };
    const res = await mergeUnit(wave, uSnap, receipt, { opts: f.opts });
    assert.equal(res?.stop, "waiting-ok");
    assert.equal(res?.at, "merge");
    assert.equal(f.ref(f.integration), f.master, "integration ref must NOT move on stale ownerOk");
    assert.equal(f.unit("u1").mergeIntent ?? null, null);
  }

  // Case B: tampered/bad HMAC on fresh unit in state.json.
  {
    const f = b3Fixture(t, { units: 1 });
    await ready(f);
    const { tip } = makeUnitCommit(f, f.unitDefs[0].branch);
    const work = await createWork({
      project: WAVE_PROJECT, lane: "feature-wave", kind: "deliver", state: "active",
      promiseRef: f.unitDefs[0].promiseRef, nextAction: "L2 bad hmac",
      directionRef: "wave:w1/u1", waveRef: "wave:w1/u1", bindEpoch: f.unit("u1").bindEpoch,
    }, f.opts);
    editWave(f, w => {
      w.units[0].status = "running";
      w.units[0].workId = work.workId;
      w.units[0].base = f.master;
      w.units[0].ownerOk = { ...w.units[0].ownerOk, sig: "0".repeat(64) };
    });
    const wave = f.wave();
    const uSnap = { ...wave.units[0] };
    const receipt = { ok: true, workId: work.workId, branch: uSnap.branch, targetBranch: f.integration, base: f.master, tip };
    const res = await mergeUnit(wave, uSnap, receipt, { opts: f.opts });
    assert.equal(res?.stop, "waiting-ok");
    assert.equal(res?.at, "merge");
    assert.equal(f.ref(f.integration), f.master, "integration ref must NOT move on invalid ownerOk HMAC");
  }
});

test("idea-3389 (a): terminal-retire retry runs on paused, reverted, and missing-integration ticks without starting new work", async t => {
  // Helper: run unit 1 to merged with a failed retire so its Deliver slot stays active, while unit 2 is pending + ok'd.
  const setupPendingRetire = async () => {
    const f = await fixture(t, { units: 2 });
    await ready(f);
    const realRetire = defaultWaveBackend.retireWork;
    let failOnce = true;
    f.opts.waveBackend.retireWork = async (id, input, o) => {
      if (failOnce) { failOnce = false; throw new Error("transient retire failure"); }
      return realRetire(id, input, o);
    };
    const first = await f.tick();
    assert.equal(first.ok, false);
    assert.equal(first.code, "RETIRE_FAILED");
    assert.equal(f.unit("u1").status, "merged");
    assert.equal(f.unit("u1").retiredAt, undefined);
    assert.equal(f.state().work[f.unit("u1").workId].state, "active", "Deliver slot is still held");
    assert.equal(f.unit("u2").status, "pending");
    return f;
  };

  // Case 1: PROJECT_PAUSED tick retires u1 and frees the slot, starts no new work, returns PROJECT_PAUSED.
  {
    const f = await setupPendingRetire();
    await holdHere({ project: WAVE_PROJECT, reason: "pause for test" }, f.opts);
    const out = await f.tick();
    assert.equal(out.ok, false);
    assert.equal(out.code, "PROJECT_PAUSED");
    assert.ok(out.events.some(e => e.event === "retired" && e.unit === "u1"));
    assert.ok(f.unit("u1").retiredAt, "u1 must be retired on paused tick");
    assert.equal(f.state().work[f.unit("u1").workId].state, "done", "Deliver slot must be freed");
    assert.equal(f.unit("u2").status, "pending", "no new work started");
    assert.equal(f.calls.length, 1);
  }

  // Case 2: CONTROLLER_CHANGED (revert-all) tick retires u1 and frees the slot, starts no new work, returns CONTROLLER_CHANGED.
  {
    const f = await setupPendingRetire();
    f.setController("classic");
    const out = await f.tick();
    assert.equal(out.ok, false);
    assert.equal(out.code, "CONTROLLER_CHANGED");
    assert.ok(out.events.some(e => e.event === "retired" && e.unit === "u1"));
    assert.ok(f.unit("u1").retiredAt, "u1 must be retired on reverted tick");
    assert.equal(f.state().work[f.unit("u1").workId].state, "done", "Deliver slot must be freed");
    assert.equal(f.unit("u2").status, "pending", "no new work started");
    assert.equal(f.calls.length, 1);
  }

  // Case 3: INTEGRATION_MISSING tick retires u1 and frees the slot, starts no new work, returns INTEGRATION_MISSING.
  {
    const f = await setupPendingRetire();
    f.git("branch", "-D", f.integration);
    const out = await f.tick();
    assert.equal(out.ok, false);
    assert.equal(out.code, "INTEGRATION_MISSING");
    assert.ok(out.events.some(e => e.event === "retired" && e.unit === "u1"));
    assert.ok(f.unit("u1").retiredAt, "u1 must be retired on missing-integration tick");
    assert.equal(f.state().work[f.unit("u1").workId].state, "done", "Deliver slot must be freed");
    assert.equal(f.unit("u2").status, "pending", "no new work started");
    assert.equal(f.calls.length, 1);
  }

  // Case 4: laneOpen.closedAt && allMerged wave-done exit retires u1 first, frees the slot, returns wave-done, starts no new work.
  {
    const f = await fixture(t, { units: 1 });
    await ready(f);
    const realRetire = defaultWaveBackend.retireWork;
    let failOnce = true;
    f.opts.waveBackend.retireWork = async (id, input, o) => {
      if (failOnce) { failOnce = false; throw new Error("transient retire failure"); }
      return realRetire(id, input, o);
    };
    const first = await f.tick();
    assert.equal(first.ok, false);
    assert.equal(first.code, "RETIRE_FAILED");
    assert.equal(f.unit("u1").status, "merged");
    assert.equal(f.unit("u1").retiredAt, undefined);
    assert.equal(f.state().work[f.unit("u1").workId].state, "active", "Deliver slot is still held");
    assert.ok(f.wave().laneOpen, "wave laneOpen must be recorded");
    editWave(f, w => {
      w.laneOpen = { ...w.laneOpen, closedAt: "2026-12-24T20:00:00.000Z" };
    });
    const out = await f.tick();
    assert.equal(out.ok, true);
    assert.equal(out.idle, "wave-done");
    assert.ok(out.events.some(e => e.event === "retired" && e.unit === "u1"));
    assert.ok(f.unit("u1").retiredAt, "u1 must be retired on wave-done tick");
    assert.equal(f.state().work[f.unit("u1").workId].state, "done", "Deliver slot must be freed");
    assert.equal(f.calls.length, 1, "no new unit started");
  }
});

test("idea-3389 (b): merge git timeout and git error return distinct codes (MERGE_TIMEOUT / MERGE_GIT_ERROR), never NON_FF", async t => {
  // Case 1: timeout during execUpdateRefTxn -> MERGE_TIMEOUT, fail-closed, not NON_FF.
  {
    const f = await fixture(t, { units: 1 });
    await ready(f);
    const out = await f.tick({
      maxUnits: 1,
      waveHooks: {
        execUpdateRefTxn: () => {
          throw Object.assign(new Error("git timed out"), { code: "ETIMEDOUT", killed: true, signal: "SIGTERM" });
        },
      },
    });
    assert.equal(out.ok, false);
    assert.equal(out.code, "MERGE_TIMEOUT");
    assert.equal(f.ref(f.integration), f.master, "integration stays at fromSha");
    assert.equal(f.unit("u1").status, "running", "timeout must not mark unit needs-owner NON_FF");
    assert.notEqual(f.unit("u1").reason, "NON_FF");
    assert.equal(f.unit("u1").mergeIntent, null);
  }

  // Case 2: non-timeout git error during execUpdateRefTxn -> MERGE_GIT_ERROR, fail-closed, not NON_FF.
  {
    const f = await fixture(t, { units: 1 });
    await ready(f);
    const out = await f.tick({
      maxUnits: 1,
      waveHooks: {
        execUpdateRefTxn: () => {
          throw Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" });
        },
      },
    });
    assert.equal(out.ok, false);
    assert.equal(out.code, "MERGE_GIT_ERROR");
    assert.equal(f.ref(f.integration), f.master, "integration stays at fromSha");
    assert.equal(f.unit("u1").status, "running");
    assert.notEqual(f.unit("u1").reason, "NON_FF");
    assert.equal(f.unit("u1").mergeIntent, null);
  }

  // Case 3: git timeout during isAncestor check in direct mergeUnit -> MERGE_TIMEOUT, fail-closed, not NON_FF.
  {
    const f = b3Fixture(t, { units: 1 });
    await ready(f);
    const { tip } = makeUnitCommit(f, f.unitDefs[0].branch);
    const work = await createWork({
      project: WAVE_PROJECT, lane: "feature-wave", kind: "deliver", state: "active",
      promiseRef: f.unitDefs[0].promiseRef, nextAction: "timeout ancestor",
      directionRef: "wave:w1/u1", waveRef: "wave:w1/u1", bindEpoch: f.unit("u1").bindEpoch,
    }, f.opts);
    editWave(f, w => {
      w.units[0].status = "running";
      w.units[0].workId = work.workId;
      w.units[0].base = f.master;
    });
    const wave = f.wave();
    const uSnap = { ...wave.units[0] };
    const receipt = { ok: true, workId: work.workId, branch: uSnap.branch, targetBranch: f.integration, base: f.master, tip };
    const timeoutGit = (...args) => {
      if (args[0] === "merge-base") throw Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT", killed: true });
      return f.git(...args);
    };
    const res = await mergeUnit(wave, uSnap, receipt, { opts: f.opts, git: timeoutGit });
    assert.equal(res?.stop, "MERGE_TIMEOUT");
    assert.equal(res?.at, "merge");
    assert.equal(f.ref(f.integration), f.master);
    assert.notEqual(f.unit("u1").reason, "NON_FF");
  }

  // Case 4: git throws from refSha and worktreeOf in direct mergeUnit map to MERGE_TIMEOUT / MERGE_GIT_ERROR.
  for (const tc of [
    { label: "refSha timeout", match: args => args[0] === "for-each-ref", err: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT", killed: true }), expected: "MERGE_TIMEOUT" },
    { label: "refSha enoent", match: args => args[0] === "for-each-ref", err: Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" }), expected: "MERGE_GIT_ERROR" },
    { label: "worktreeOf timeout", match: args => args[0] === "worktree", err: Object.assign(new Error("SIGTERM"), { killed: true, signal: "SIGTERM" }), expected: "MERGE_TIMEOUT" },
    { label: "worktreeOf enoent", match: args => args[0] === "worktree", err: Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" }), expected: "MERGE_GIT_ERROR" },
  ]) {
    const f = b3Fixture(t, { units: 1 });
    await ready(f);
    const { tip } = makeUnitCommit(f, f.unitDefs[0].branch);
    const work = await createWork({
      project: WAVE_PROJECT, lane: "feature-wave", kind: "deliver", state: "active",
      promiseRef: f.unitDefs[0].promiseRef, nextAction: tc.label,
      directionRef: "wave:w1/u1", waveRef: "wave:w1/u1", bindEpoch: f.unit("u1").bindEpoch,
    }, f.opts);
    editWave(f, w => {
      w.units[0].status = "running";
      w.units[0].workId = work.workId;
      w.units[0].base = f.master;
    });
    const wave = f.wave();
    const uSnap = { ...wave.units[0] };
    const receipt = { ok: true, workId: work.workId, branch: uSnap.branch, targetBranch: f.integration, base: f.master, tip };
    const faultGit = (...args) => {
      if (tc.match(args)) throw tc.err;
      return f.git(...args);
    };
    const res = await mergeUnit(wave, uSnap, receipt, { opts: f.opts, git: faultGit });
    assert.equal(res?.stop, tc.expected, tc.label);
    assert.equal(res?.at, "merge", tc.label);
    assert.equal(f.ref(f.integration), f.master, tc.label);
    assert.notEqual(f.unit("u1").reason, "NON_FF", tc.label);
  }
});

test("idea-3412: wave unit brief ref validates with briefRefOk, stays unbound by owner ok, passes to dispatchBrief, and freezes goal at ok", async t => {
  const f = await fixture(t, { units: 1 });
  await f.create();

  // Invalid briefs are rejected on createWave, addWaveUnit, and editWaveUnit.
  for (const bad of ["../secret.md", "src/app.mjs", "docs/.env", "https://evil.test/a.md", "docs/bad name.md"]) {
    await assert.rejects(
      () => createWave({
        wave: "w-bad", project: WAVE_PROJECT, base: f.master,
        units: [{ id: "u-bad", goal: "bad brief", branch: "wave/w-bad/u-bad", brief: bad }],
      }, f.opts),
      /invalid brief/,
    );
    await assert.rejects(
      () => addWaveUnit(WAVE_PROJECT, { id: "u-bad", goal: "bad brief", branch: "wave/w1/u-bad", brief: bad }, f.opts),
      /invalid brief/,
    );
    await assert.rejects(
      () => editWaveUnit(WAVE_PROJECT, "u1", { brief: bad }, f.opts),
      /invalid brief/,
    );
  }

  // Goal can be edited before owner ok; brief can be set before and after owner ok.
  await editWaveUnit(WAVE_PROJECT, "u1", { goal: "refined goal before ok", brief: "docs/plans/unit-1.md" }, f.opts);
  assert.equal(f.unit("u1").goal, "refined goal before ok");
  assert.equal(f.unit("u1").brief, "docs/plans/unit-1.md");

  await f.okAll();
  await f.start();
  assert.equal(ownerOkValid(f.wave(), f.unit("u1"), f.opts), true);

  // Goal stays frozen at ok time.
  await assert.rejects(
    () => editWaveUnit(WAVE_PROJECT, "u1", { goal: "tampered after ok" }, f.opts),
    err => err?.code === "UNIT_GOAL_FROZEN" && err?.status === 409,
  );
  assert.equal(f.unit("u1").goal, "refined goal before ok");

  // Brief stays unbound by owner ok: editing brief after ok keeps ownerOkValid === true.
  await editWaveUnit(WAVE_PROJECT, "u1", { brief: "docs/plans/unit-1-v2.md" }, f.opts);
  assert.equal(f.unit("u1").brief, "docs/plans/unit-1-v2.md");
  assert.equal(ownerOkValid(f.wave(), f.unit("u1"), f.opts), true, "editing brief must not invalidate ownerOk");

  // Real dispatchUnit receives u.brief and injects "Brief (read before coding)" into the worker prompt.
  const prompts = [];
  f.opts.waveBackend.dispatch = async (workId, input, o) => {
    assert.equal(input.brief, "docs/plans/unit-1-v2.md");
    return dispatchUnit(workId, input, o);
  };
  const backend = {
    waitForFinish: async () => ({ status: "idle" }),
    listAgents: async () => [],
  };
  const spawnWorker = async args => {
    prompts.push(args.prompt);
    const err = new Error("stop after capturing prompt");
    err.spawnRefused = true;
    err.code = "TEST_CAPTURED";
    throw err;
  };
  await f.tick({ backend, spawnWorker });
  assert.ok(prompts.length >= 1, "spawnWorker should have been called");
  for (const p of prompts) {
    assert.match(p, /Brief \(read before coding\) "docs\/plans\/unit-1-v2\.md"/);
  }

  // Invalid brief passed directly to dispatchUnit is also rejected by briefRefOk.
  await assert.rejects(
    () => dispatchUnit(f.unit("u1").workId, { cwd: f.unit("u1").worktree, targetBranch: f.integration, brief: "../outside.md" }, f.opts),
    /invalid brief/,
  );
});

test("idea-3412: HTTP routes and HTTP-only CLI expose wave add-unit and edit-unit with brief and frozen goal", async t => {
  const f = b3Fixture(t, { units: 1 });
  writeFileSync(join(f.homeDir, "local-token"), getLocalToken() + "\n", { mode: 0o600 });
  const hits = [];
  const api = createVibesquadMiddleware(f.repo, {
    homeDir: f.homeDir,
    backend: { listAgents: async () => [], hookHost: async () => true },
    verifyAgent: async ({ id }) => ({ id, team: WAVE_PROJECT, lane: "feature-wave", role: "lead" }),
    authorizePromiseFn: f.opts.authorizePromiseFn,
    waveBackend: f.opts.waveBackend,
  });
  const server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url.split("?")[0]}`);
    return api(req, res, () => res.writeHead(404).end());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const port = String(server.address().port);
  const guardedFetch = makeNo4180Fetch(port);

  const runCli = async (...args) => {
    const flags = parseArgs(["scheduler", ...args, "--json"]);
    flags._.shift();
    let out = "";
    await commandScheduler(flags, { env: { VIBESQUAD_HOME: f.homeDir, VIBESQUAD_PORT: port }, rootDir: f.repo, fetch: guardedFetch }, s => { out += s; });
    return JSON.parse(out);
  };

  const waveFile = join(f.dir, "wave-brief.json");
  writeFileSync(waveFile, JSON.stringify({
    wave: "w1", project: WAVE_PROJECT, base: f.master, integrationBranch: f.integration, units: f.unitDefs,
  }));
  await runCli("wave", "create", WAVE_PROJECT, "--file", waveFile);

  // Add unit via CLI with --brief.
  const added = await runCli("wave", "add-unit", WAVE_PROJECT, "u2", "--goal", "second unit", "--branch", "wave/w1/u2", "--brief", "docs/plans/u2.md");
  const u2 = added.units.find(u => u.id === "u2");
  assert.equal(u2?.brief, "docs/plans/u2.md");
  assert.equal(u2?.goal, "second unit");

  // Invalid brief via CLI fails over HTTP.
  await assert.rejects(
    () => runCli("wave", "edit-unit", WAVE_PROJECT, "u2", "--brief", "../etc/passwd.md"),
    /invalid brief|400/,
  );

  // Ok u2, then edit its brief via CLI: ownerOk stays valid; editing goal is refused.
  await runCli("wave", "ok", WAVE_PROJECT, "u2", "--quote", "go u2");
  const edited = await runCli("wave", "edit-unit", WAVE_PROJECT, "u2", "--brief", "docs/plans/u2-rev2.md");
  assert.equal(edited.units.find(u => u.id === "u2")?.brief, "docs/plans/u2-rev2.md");
  const st = await runCli("wave", "status", WAVE_PROJECT);
  assert.equal(st.units.find(u => u.id === "u2")?.ownerOk?.valid, true);

  await assert.rejects(
    () => runCli("wave", "edit-unit", WAVE_PROJECT, "u2", "--goal", "changed after ok"),
    /UNIT_GOAL_FROZEN|frozen|409/,
  );

  // Clear brief via CLI.
  const cleared = await runCli("wave", "edit-unit", WAVE_PROJECT, "u2", "--clear-brief");
  assert.equal(cleared.units.find(u => u.id === "u2")?.brief, undefined);

  // Agent (non-owner) callers are rejected with 403 on both routes before reaching handleScheduler.
  // Note: the outer gate at server/vibesquad-api.mjs:4612 fires before handleScheduler's
  // "scheduler requires owner" defense-in-depth check at :2517.
  const agentHeaders = {
    "x-vibesquad-token": getLocalToken(),
    "x-vs-agent-id": "rn-test",
    "x-vs-agent-token": "verified",
    "content-type": "application/json",
  };
  for (const [route, body] of [
    [`/__vibesquad/scheduler/waves/${WAVE_PROJECT}/units/add`, { id: "u-agent", goal: "nope", branch: "wave/w1/u-agent" }],
    [`/__vibesquad/scheduler/waves/${WAVE_PROJECT}/units/u2/edit`, { brief: "docs/plans/nope.md" }],
  ]) {
    const res = await guardedFetch(`http://127.0.0.1:${port}${route}`, {
      method: "POST",
      headers: agentHeaders,
      body: JSON.stringify(body),
    });
    assert.equal(res.status, 403, route);
    const json = await res.json();
    assert.equal(json.error, `agent rn-test may not POST ${route} (owner-only route)`, route);
  }
  const afterAgent = await runCli("wave", "status", WAVE_PROJECT);
  assert.equal(afterAgent.units.some(u => u.id === "u-agent"), false);
  assert.equal(afterAgent.units.find(u => u.id === "u2")?.brief, undefined);

  assert.ok(hits.includes(`POST /__vibesquad/scheduler/waves/${WAVE_PROJECT}/units/add`), `missing add hit: ${JSON.stringify(hits)}`);
  assert.ok(hits.includes(`POST /__vibesquad/scheduler/waves/${WAVE_PROJECT}/units/u2/edit`), `missing edit hit: ${JSON.stringify(hits)}`);
});

test("w27-rework M3: wave-loop worktree retry never creates root node_modules in a pnpm repo", async t => {
  const f = await fixture(t, { units: 1 });
  writeFileSync(join(f.repo, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  f.git("add", "pnpm-lock.yaml");
  f.git("-c", "user.name=U", "-c", "user.email=u@example.org", "commit", "-qm", "pnpm");
  f.master = f.git("rev-parse", "master");
  f.git("branch", "-f", f.integration, f.master);
  mkdirSync(join(f.repo, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(f.repo, "node_modules", "dep", "index.js"), "x");
  await ready(f);
  const wt = join(f.dir, "wt-pnpm-reuse");
  f.git("worktree", "add", "-q", "-b", f.unitDefs[0].branch, wt, f.master);
  assert.equal(existsSync(join(wt, "node_modules")), false);
  await f.tick();
  assert.equal(f.unit("u1").status, "merged", `expected u1 to run via retry path and merge, got: ${JSON.stringify(f.unit("u1"))}`);
  assert.equal(existsSync(join(wt, "node_modules")), false, "pnpm repo must never get a cloned root node_modules");
});

test("w27-rework L2: wave-loop logs a warning with unit and error when node_modules retry throws", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async t => {
  const { chmodSync } = await import("node:fs");
  const f = await fixture(t, { units: 1 });
  mkdirSync(join(f.repo, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(f.repo, "node_modules", "dep", "index.js"), "x");
  await ready(f);
  const wt = join(f.dir, "wt-retry-err");
  f.git("worktree", "add", "-q", "-b", f.unitDefs[0].branch, wt, f.master);
  const warns = [];
  const origWarn = console.warn;
  console.warn = (...args) => warns.push(args.join(" "));
  chmodSync(wt, 0o555);
  try {
    await f.tick();
  } finally {
    chmodSync(wt, 0o755);
    console.warn = origWarn;
  }
  assert.ok(warns.some((w) => w.includes("u1") && /EACCES|permission denied/i.test(w)), `expected warning with unit and error, got: ${JSON.stringify(warns)}`);
});
