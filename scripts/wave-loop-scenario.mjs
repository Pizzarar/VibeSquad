// Feature waves F1: fake-backend fixture for the wave loop. A real git repo and real scheduler state in a temp home; the
// unit dispatch is fake (commits in the unit worktree, returns a dispatchUnit-shaped receipt), so no agent ever runs.
// Used by test/wave-loop.test.mjs and the `wave` dry-run in scripts/studio-scheduler-scenarios.mjs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWave, readWave, setUnitOwnerOk, startWave, tick, WAVE_LANE } from "../server/wave-loop.mjs";
import { readSchedulerState } from "../server/studio-scheduler.mjs";

export const WAVE_PROJECT = "wavepilot";
const OWNER_ENV = {};

export function waveFixture({ units = 3, wave = "w1", controller = "one-chat" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "wave-loop-"));
  const homeDir = join(dir, "home"), repo = join(dir, "repo");
  const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Unit", "-c", "user.email=unit@example.org",
    "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  execFileSync("mkdir", ["-p", homeDir, repo]);
  git(repo, "init", "-q", "-b", "master");
  git(repo, "commit", "-qm", "root", "--allow-empty");
  const master = git(repo, "rev-parse", "master");
  writeFileSync(join(homeDir, "local-token"), randomBytes(32).toString("hex") + "\n");
  const setController = c => writeFileSync(join(homeDir, "teams.json"), JSON.stringify({ teams: [{ id: WAVE_PROJECT,
    paths: [repo], lanes: [{ id: WAVE_PROJECT, hub: true }, { id: WAVE_LANE, controller: c }] }] }));
  setController(controller);
  const integration = `integration/${wave}`;
  // Each unit's promise is authorized at the integration tip it starts from (captured on first read).
  const authTip = new Map();
  const opts = {
    homeDir, rootDir: repo, env: OWNER_ENV, appendLog() {},
    authorizePromiseFn: (_team, _lane, id) => {
      if (!authTip.has(id)) authTip.set(id, git(repo, "rev-parse", integration));
      const targetSha = authTip.get(id);
      const proposal = { id, revision: 1, status: "authorized", buildAuthorization: { revision: 1, targetSha } };
      return { authorized: true, revision: 1, kind: "deliver", targetSha, proposal, promise: { kind: "deliver" } };
    },
  };
  const calls = [];
  const behavior = new Map(); // unit id -> "pass" | "fail" | async (ctx) => receipt
  const hooks = {};
  let n = 0;
  opts.waveBackend = {
    createWorktree: ({ branch, base }) => {
      const path = join(dir, "wt-" + branch.replace(/\W/g, "-"));
      git(repo, "worktree", "add", "-q", "--no-track", "-b", branch, path, base);
      return { path };
    },
    integrationWorktree: ({ branch }) => {
      const path = join(dir, "wt-integration");
      try { git(path, "rev-parse", "HEAD"); } catch { git(repo, "worktree", "add", "-q", path, branch); }
      return { path };
    },
    dispatch: async (workId, input) => {
      const unit = readWave(WAVE_PROJECT, opts).units.find(u => u.workId === workId);
      calls.push({ unit: unit.id, workId, runId: input.runId, targetBranch: input.targetBranch });
      await hooks.beforeDispatch?.(unit, input);
      const b = behavior.get(unit.id) ?? "pass";
      if (typeof b === "function") return b({ unit, input, git, repo });
      if (b === "fail") throw Object.assign(new Error("review failed"), { code: "REVIEW_FAILED" });
      writeFileSync(join(input.cwd, `${unit.id}.txt`), `unit ${unit.id} ${++n}\n`);
      git(input.cwd, "add", "-A");
      git(input.cwd, "commit", "-qm", `unit ${unit.id}`);
      const receipt = { ok: true, workId, branch: unit.branch, targetBranch: input.targetBranch,
        base: git(repo, "rev-parse", input.targetBranch), tip: git(input.cwd, "rev-parse", "HEAD"), reviewer: "rn-fake" };
      await hooks.afterDispatch?.(unit, receipt);
      return receipt;
    },
  };
  const unitDefs = Array.from({ length: units }, (_, i) => ({
    id: `u${i + 1}`, goal: `Unit ${i + 1}`, branch: `wave/${wave}/u${i + 1}`, files: [`u${i + 1}.txt`],
    doneCheck: "test passes", ownerOk: null, dependsOnMerge: null, promiseRef: `proposal:${wave}-u${i + 1}`,
  }));
  return {
    dir, homeDir, repo, opts, calls, behavior, hooks, master, integration, setController, unitDefs,
    git: (...args) => git(repo, ...args),
    ref: name => { try { return git(repo, "rev-parse", "--verify", "-q", "refs/heads/" + name); } catch { return null; } },
    wave: () => readWave(WAVE_PROJECT, opts),
    unit: id => readWave(WAVE_PROJECT, opts).units.find(u => u.id === id),
    state: () => readSchedulerState(opts),
    create: (patch = u => u) => createWave({ wave, project: WAVE_PROJECT, lane: WAVE_LANE, base: master,
      integrationBranch: integration, units: unitDefs.map(patch) }, opts),
    ok: (id, extra = {}) => setUnitOwnerOk(WAVE_PROJECT, id, { by: "owner", quote: `go ${id}`, ...extra }, opts),
    okAll: async () => { for (const u of unitDefs) await setUnitOwnerOk(WAVE_PROJECT, u.id, { by: "owner", quote: `go ${u.id}` }, opts); },
    start: () => startWave(WAVE_PROJECT, opts),
    tick: (extra = {}) => tick(WAVE_PROJECT, { ...opts, ...extra }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** The F1 done-check on the fake backend: unit 2 fails twice and parks, units 1 and 3 merge ff, master is untouched. */
export async function runWaveDryRun() {
  const f = waveFixture();
  try {
    await f.create();
    await f.okAll();
    await f.start();
    f.behavior.set("u2", "fail");
    const out = await f.tick();
    assert.equal(out.ok, true, JSON.stringify(out));
    const [u1, u2, u3] = f.wave().units;
    assert.equal(u1.status, "merged");
    assert.equal(u2.status, "parked");
    assert.equal(u2.failures, 2);
    assert.equal(u3.status, "merged");
    assert.deepEqual(f.calls.map(c => c.unit), ["u1", "u2", "u2", "u3"]);
    assert.equal(f.ref(f.integration), u3.tip);
    assert.equal(f.git("rev-list", "--count", f.integration), "3", "integration = root + u1 + u3, fast-forward only");
    assert.equal(f.git("rev-list", "--merges", "--count", f.integration), "0");
    assert.equal(f.ref("master"), f.master, "master ref unchanged");
    const work = Object.values(f.state().work);
    assert.deepEqual(work.map(w => w.state).sort(), ["done", "done", "parked"]);
    return { scenario: "wave", merged: 2, parked: 1, dispatches: f.calls.length, masterUnchanged: true };
  } finally {
    f.cleanup();
  }
}
