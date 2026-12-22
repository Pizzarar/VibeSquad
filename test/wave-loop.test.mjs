import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runWaveDryRun, waveFixture, WAVE_PROJECT } from "../scripts/wave-loop-scenario.mjs";
import { assertIntegrationBranch, createWave, defaultWaveBackend, MERGE_GIT_TIMEOUT_MS, ownerOkValid, resetWaveUnit, setUnitOwnerOk, tick, wavePath } from "../server/wave-loop.mjs";
import { createWork, dispatchUnit, setControllerRun } from "../server/studio-scheduler.mjs";
import { FILE_LOCK_STALE_MS, withFileLock } from "../server/file-lock.mjs";
import { patchTeamsRegistryAsync } from "../server/teams-file.mjs";
import { commandScheduler, parseArgs } from "../cli/vs.mjs";
import { AGENT_WRITE_ALLOWLIST } from "../server/vibesquad-api.mjs";

const fixture = async (t, init = {}) => {
  const f = waveFixture(init);
  t.after(f.cleanup);
  return f;
};
const ready = async (f, patch) => { await f.create(patch); await f.okAll(); await f.start(); };
const remint = f => setControllerRun(WAVE_PROJECT, "mint", { ...f.opts, reason: "re-flip" });
const editWave = (f, change) => {
  const file = wavePath(WAVE_PROJECT, f.opts);
  const w = JSON.parse(readFileSync(file, "utf8"));
  change(w);
  writeFileSync(file, JSON.stringify(w));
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
  // The reviewed catch-up merge into integration (a Hub step, not the loop's).
  const iwt = join(f.dir, "wt-integration");
  f.git("-C", iwt, "-c", "user.name=U", "-c", "user.email=u@example.org", "merge", "-q", "--no-ff", "-m", "catch up", "desk-one-needs-you");
  await f.tick();
  assert.equal(f.unit("u1").status, "merged");
  assert.equal(f.unit("u1").waiting, null);
  assert.equal(f.ref("master"), f.master);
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
    const iwt = join(f.dir, "wt-integration");
    f.git("worktree", "add", "-q", iwt, f.integration);
    f.git("-C", iwt, "-c", "user.name=U", "-c", "user.email=u@example.org", "commit", "-qm", "moved", "--allow-empty");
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
    { code: "OWNER_ONLY" });
  // The owner CLI verb never runs from an agent shell.
  const flags = parseArgs(["scheduler", "wave", "ok", WAVE_PROJECT, "u1", "--quote", "go"]);
  flags._.shift();
  await assert.rejects(commandScheduler(flags, { env: { VIBESQUAD_HOME: f.homeDir, VS_AGENT_ID: "rn-x" } }), /owner verb/);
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
  // The owner CLI path sets a valid ok.
  const owner = parseArgs(["scheduler", "wave", "ok", WAVE_PROJECT, "u1", "--quote", "go for it", "--json"]);
  owner._.shift();
  let printed = "";
  await commandScheduler(owner, { env: { VIBESQUAD_HOME: f.homeDir }, rootDir: f.repo }, s => { printed += s; });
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
  // The owner CLI verb requires --branch.
  const bare = parseArgs(["scheduler", "wave", "reset", WAVE_PROJECT, "u1"]);
  bare._.shift();
  await assert.rejects(commandScheduler(bare, { env: { VIBESQUAD_HOME: f.homeDir }, rootDir: f.repo }), /--branch <new>/);
  const cli = parseArgs(["scheduler", "wave", "reset", WAVE_PROJECT, "u1", "--branch", "wave/w1/u1-r2", "--json"]);
  cli._.shift();
  await commandScheduler(cli, { env: { VIBESQUAD_HOME: f.homeDir }, rootDir: f.repo }, () => {});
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
  // The real ff merge refuses a mainline branch, and a worktree that is not on the integration branch.
  const mainWt = f.repo; // the main checkout is on master
  const tip = f.ref(f.unitDefs[1].branch);
  assert.throws(() => defaultWaveBackend.mergeFastForward({ cwd: mainWt, branch: "master", tip }), { code: "AUTHORITY_REQUIRED" });
  assert.throws(() => defaultWaveBackend.mergeFastForward({ cwd: mainWt, branch: f.integration, tip }),
    { code: "INTEGRATION_STALE_BRANCH" });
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

test("r1 M3: state lock lost during the merge -> needs-owner MERGE_LOCK_LOST, never merged", async t => {
  const f = await fixture(t, { units: 2 });
  await ready(f);
  const lockFile = join(f.homeDir, "studio-scheduler", "state.json.lock");
  t.after(() => rmSync(lockFile, { force: true }));
  let once = true;
  f.opts.waveBackend.mergeFastForward = a => {
    const sha = defaultWaveBackend.mergeFastForward(a);
    if (once) {
      once = false;
      // Another writer reaped us mid-merge and holds the lock now (already stale itself, so later writers can go on).
      writeFileSync(lockFile, JSON.stringify({ pid: process.ppid, startedAt: Date.now() - 10 * FILE_LOCK_STALE_MS, token: "other" }));
    }
    return sha;
  };
  const out = await f.tick({ maxUnits: 1 });
  assert.equal(f.unit("u1").status, "needs-owner", JSON.stringify(out));
  assert.equal(f.unit("u1").reason, "MERGE_LOCK_LOST");
  assert.equal(f.unit("u1").tip, f.ref(f.integration), "records where the ref went");
  assert.ok(!out.events.some(e => e.event === "merged"));
  assert.equal(f.state().work[f.unit("u1").workId].state, "parked");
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
  await withFileLock(wavePath(WAVE_PROJECT, f.opts), async () => {
    pending = resetWaveUnit(WAVE_PROJECT, "u1", { ...f.opts, branch: "wave/w1/u1-r2" });
    pending.catch(() => {});
    await new Promise(r => setTimeout(r, 50));
    f.git("branch", "wave/w1/u1-r2", f.master); // created after reset started, before it takes the lock
  });
  await assert.rejects(pending, { code: "BRANCH_EXISTS" });
  assert.equal(f.unit("u1").status, "parked");
});
