// bug-solid-1-live-folders (idea-2463 + idea-2490):
// Verify every cleanup/deletion path against:
//   (a) a live (or idle/revivable) run whose cwd is elsewhere, which created or is using a scratch dir,
//   (b) a live run whose cwd is inside a worktree,
//   (c) an idle but revivable run (parked, closed+resumable, closed+lost, young idle, auto-archived).
import "./setup/hermetic.mjs";
import "./setup/worktree-runner.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  createLocalScratch,
  createRemoteScratch,
  judgeRemoteScratch,
  SCRATCH_REGISTRY_DIR,
  sweepRemoteScratchPhase,
  sweepScratch,
} from "../server/managed-scratch.mjs";
import { acquireWorktreeRunLock } from "../runner/lock.mjs";
import { listRunnerAgentsSync } from "../server/backend/runner-backend.mjs";
import { sweepOwnerProject } from "../server/owner-action-sweep.mjs";
import {
  cleanupProjectsFolder,
  liveAgentCwds,
  removeTeamWorktrees,
  retentionSweep,
  sweepAllRepos,
  sweepLiveAgentCwds,
  throttledLiveCwds,
  throttledSweepLiveCwds,
} from "../server/team-worktrees.mjs";
import { createWorktreeAutoSweep } from "../server/worktree-autosweep.mjs";

const git = (args, cwd) =>
  execFileSync("git", ["-c", "user.email=t@example.invalid", "-c", "user.name=Test", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 30_000,
  }).trim();

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const OLD = Date.now() - 10 * DAY_MS;
const NOW = Date.now();

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "master"], dir);
  writeFileSync(join(dir, "README.md"), "base\n");
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "init"], dir);
  git(["update-ref", "refs/remotes/origin/master", "HEAD"], dir);
}

function commitFile(dir, rel, text) {
  const p = join(dir, rel);
  mkdirSync(resolve(p, ".."), { recursive: true });
  writeFileSync(p, text);
  git(["add", rel], dir);
  git(["commit", "-q", "-m", `edit ${rel}`], dir);
}

function addWorktree(repo, sanct, branch) {
  const p = join(sanct, "repo", branch);
  mkdirSync(join(sanct, "repo"), { recursive: true });
  git(["worktree", "add", "-q", "-b", branch, p, "HEAD"], repo);
  return p;
}

function mergeBranch(repo, branch) {
  git(["merge", "-q", "--no-ff", "-m", `Merge branch '${branch}'`, branch], repo);
  git(["update-ref", "refs/remotes/origin/master", "HEAD"], repo);
}

function ageWorktree(wt, ms = 10 * DAY_MS) {
  const t = new Date(Date.now() - ms);
  const gd = git(["rev-parse", "--absolute-git-dir"], wt);
  const log = join(gd, "logs", "HEAD");
  try {
    const sec = Math.floor(t.getTime() / 1000);
    const aged = readFileSync(log, "utf8")
      .split("\n")
      .map((l) => {
        const tab = l.indexOf("\t");
        const head = (tab >= 0 ? l.slice(0, tab) : l).replace(/(<[^>]*>) \d+ ([+-]\d{4})$/, `$1 ${sec} $2`);
        return tab >= 0 ? head + l.slice(tab) : head;
      })
      .join("\n");
    writeFileSync(log, aged);
  } catch {}
  for (const f of [join(wt, ".git"), ...readdirSync(gd).map((n) => join(gd, n)), log]) {
    try {
      utimesSync(f, t, t);
    } catch {}
  }
  for (const name of readdirSync(wt)) {
    if (name === ".git") continue;
    try {
      utimesSync(join(wt, name), t, t);
    } catch {}
  }
}

let rnSeq = 0;
function writeRunnerAgent(t, { id = `rn-solid1${String(++rnSeq).padStart(6, "0")}`, cwd, status = "running", role = "worker", profile = "Implement", archived = false, autoArchived = false, resumable = false, lost = false, ageMs = 0 } = {}) {
  const dir = join(process.env.VIBESQUAD_HOME, "runner", "agents");
  const file = join(dir, `${id}.jsonl`);
  const ts = Date.now() - ageMs;
  const labels = { role, profile, lane: "bug-chaser", ...(autoArchived ? { "vs.auto-archived": "1" } : {}) };
  const events = [
    { type: "created", provider: "claude", model: null, cwd, meta: { role, labels } },
    ...(resumable ? [{ type: "session", sessionId: `sess-${id}` }] : []),
    { type: "status", status },
    ...(lost ? [{ type: "lost" }] : []),
    ...(archived || autoArchived ? [{ type: "archive", ts }] : []),
  ];
  writeFileSync(file, events.map((e, seq) => JSON.stringify({ seq, ts, ...e })).join("\n") + "\n");
  t.after(() => {
    try {
      unlinkSync(file);
    } catch {}
  });
  return id;
}

function makeFixture(t, prefix = "vs-solid1-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const sanct = join(root, "worktrees");
  const scratch = join(root, "scratch");
  const elsewhere = join(root, "elsewhere");
  mkdirSync(sanct, { recursive: true });
  mkdirSync(scratch, { recursive: true });
  mkdirSync(elsewhere, { recursive: true });
  initRepo(repo);
  return { root, repo, sanct, scratch, elsewhere };
}

/** Create a merged unit branch whose worktree is already gone, and a local scratch dir created by `agentId`. */
function setupMergedScratchUnit({ repo, sanct, scratch, unit, agentId, createdAt = OLD }) {
  const wt = addWorktree(repo, sanct, unit);
  commitFile(wt, `${unit}.txt`, `${unit}\n`);
  mergeBranch(repo, unit);
  git(["worktree", "remove", "--force", wt], repo);
  const sc = createLocalScratch({ root: scratch, project: "repo", unit, branch: unit, repoRoot: repo, agentId, now: createdAt });
  writeFileSync(join(sc.path, "test-output.log"), "running tests\n");
  return sc;
}

// ── Case (a): live or revivable run whose cwd is elsewhere, using a scratch dir (idea-2463) ──────────────────────────

test("Case (a) idea-2463: sweepScratch keeps local scratch created by a live worker whose cwd is elsewhere", (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const id = writeRunnerAgent(t, { cwd: elsewhere, status: "running" });
  const sc = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-live-scratch", agentId: id });
  const agents = listRunnerAgentsSync({ requireComplete: true });
  const res = sweepScratch({
    root: scratch,
    worktreeRoot: sanct,
    apply: true,
    liveCwds: liveAgentCwds(agents),
    holdersOf: () => [],
    now: NOW,
  });
  const row = res.results.find((r) => r.unit === "u-live-scratch");
  assert.equal(existsSync(sc.path), true, `scratch dir was deleted while live creator ${id} was running: ${JSON.stringify(row)}`);
  assert.equal(row?.action, "kept");
});

test("Case (a) idea-2463: worktree-autosweep keeps local scratch created by a live worker whose cwd is elsewhere", async (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const id = writeRunnerAgent(t, { cwd: elsewhere, status: "running" });
  const sc = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-auto-scratch", agentId: id });
  const agents = listRunnerAgentsSync({ requireComplete: true });
  const sweep = createWorktreeAutoSweep({
    root: sanct,
    scratchRoot: scratch,
    apply: true,
    listAgents: async () => agents,
    readRoster: (o) => listRunnerAgentsSync(o),
    log: () => {},
  });
  await sweep.tick({ forceScratch: true });
  assert.equal(existsSync(sc.path), true, "worktree-autosweep deleted scratch dir of live worker whose cwd is elsewhere");
});

test("Case (a) idea-2463: vs worktree sweep (sweepAllRepos + sweepScratch) keeps scratch created by live worker elsewhere", (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const id = writeRunnerAgent(t, { cwd: elsewhere, status: "running" });
  const sc = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-cli-scratch", agentId: id });
  const agents = listRunnerAgentsSync({ requireComplete: true });
  const res = sweepAllRepos({
    root: sanct,
    apply: true,
    liveCwds: sweepLiveAgentCwds(agents),
    scratchSweep: ({ heartbeat }) =>
      sweepScratch({
        root: scratch,
        worktreeRoot: sanct,
        apply: true,
        liveCwds: liveAgentCwds(agents),
        refreshLiveCwds: throttledLiveCwds(() => listRunnerAgentsSync({ requireComplete: true })),
        holdersOf: () => [],
        heartbeat,
        now: NOW,
      }),
  });
  const row = res.scratch.results.find((r) => r.unit === "u-cli-scratch");
  assert.equal(existsSync(sc.path), true, `CLI sweep deleted scratch dir of live worker: ${JSON.stringify(row)}`);
  assert.equal(row?.action, "kept");
});

test("Case (a) idea-2463: sweepOwnerProject does not target or delete scratch created by live worker elsewhere", (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const prevWt = process.env.VIBESQUAD_WORKTREES_DIR;
  const prevSc = process.env.VIBESQUAD_SCRATCH_DIR;
  process.env.VIBESQUAD_WORKTREES_DIR = sanct;
  process.env.VIBESQUAD_SCRATCH_DIR = scratch;
  t.after(() => {
    if (prevWt === undefined) delete process.env.VIBESQUAD_WORKTREES_DIR;
    else process.env.VIBESQUAD_WORKTREES_DIR = prevWt;
    if (prevSc === undefined) delete process.env.VIBESQUAD_SCRATCH_DIR;
    else process.env.VIBESQUAD_SCRATCH_DIR = prevSc;
  });
  const id = writeRunnerAgent(t, { cwd: elsewhere, status: "running" });
  const sc = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-owner-scratch", agentId: id });
  const plan = sweepOwnerProject({ project: "repo", approved: null, readRoster: (o) => listRunnerAgentsSync(o) });
  const targeted = plan.targets.find((x) => x.path === sc.path);
  assert.equal(targeted, undefined, `owner sweep targeted live worker's scratch dir: ${JSON.stringify(targeted)}`);
});

test("Case (a) idea-2463: sweepRemoteScratchPhase keeps remote scratch created by live worker whose cwd is elsewhere", async (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const id = writeRunnerAgent(t, { cwd: elsewhere, status: "running" });
  const wt = addWorktree(repo, sanct, "u-remote-scratch");
  commitFile(wt, "r.txt", "r\n");
  mergeBranch(repo, "u-remote-scratch");
  git(["worktree", "remove", "--force", wt], repo);
  await createRemoteScratch({
    root: scratch,
    host: "mediapp",
    project: "repo",
    unit: "u-remote-scratch",
    branch: "u-remote-scratch",
    repoRoot: repo,
    agentId: id,
    now: OLD,
    runPs: async () => ({ exitCode: 0, stdout: "VS-SCRATCH PATH C:\\Users\\a\\vs-scratch\\repo\\u-remote-scratch\n", stderr: "" }),
  });
  const agents = listRunnerAgentsSync({ requireComplete: true });
  let remoteRemoveCalled = false;
  const phase = await sweepRemoteScratchPhase({
    candidates: [{ host: "mediapp", project: "repo", unit: "u-remote-scratch", branch: "u-remote-scratch" }],
    apply: true,
    root: scratch,
    lockRoot: sanct,
    worktreeRoot: sanct,
    liveCwds: liveAgentCwds(agents),
    now: NOW,
    runPs: async () => {
      remoteRemoveCalled = true;
      return { exitCode: 0, stdout: `VS-SCRATCH ${JSON.stringify({ project: "repo", unit: "u-remote-scratch", action: "removed", reason: null, bytes: 0, capped: false })}\n`, stderr: "" };
    },
  });
  assert.equal(remoteRemoveCalled, false, `remote scratch was removed while creator ${id} was live: ${JSON.stringify(phase)}`);
});

test("Case (a) idea-2463: idle/revivable worker whose cwd is elsewhere keeps its scratch dir", (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const id = writeRunnerAgent(t, { cwd: elsewhere, status: "parked", resumable: true });
  const sc = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-parked-scratch", agentId: id });
  const agents = listRunnerAgentsSync({ requireComplete: true });
  const res = sweepScratch({
    root: scratch,
    worktreeRoot: sanct,
    apply: true,
    liveCwds: liveAgentCwds(agents),
    holdersOf: () => [],
    now: NOW,
  });
  const row = res.results.find((r) => r.unit === "u-parked-scratch");
  assert.equal(existsSync(sc.path), true, `scratch dir was deleted while revivable creator ${id} was parked: ${JSON.stringify(row)}`);
  assert.equal(row?.action, "kept");
});

test("Case (a) idea-2463: second live worker reusing an existing scratch dir keeps it even after original creator archived", (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const oldId = writeRunnerAgent(t, { cwd: elsewhere, status: "parked", archived: true, ageMs: 5 * DAY_MS });
  const sc = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-reused-scratch", agentId: oldId });
  const liveId = writeRunnerAgent(t, { cwd: elsewhere, status: "running" });
  // Second live worker calls `vs scratch create u-reused-scratch` (idempotent createLocalScratch)
  createLocalScratch({ root: scratch, project: "repo", unit: "u-reused-scratch", branch: "u-reused-scratch", repoRoot: repo, agentId: liveId, now: NOW });
  const agents = listRunnerAgentsSync({ requireComplete: true });
  const res = sweepScratch({
    root: scratch,
    worktreeRoot: sanct,
    apply: true,
    liveCwds: liveAgentCwds(agents),
    holdersOf: () => [],
    now: NOW,
  });
  const row = res.results.find((r) => r.unit === "u-reused-scratch");
  assert.equal(existsSync(sc.path), true, `reused scratch dir was deleted while second live worker ${liveId} was running: ${JSON.stringify(row)}`);
  assert.equal(row?.action, "kept");
});

// ── Case (b): live run whose cwd is inside the worktree (idea-2490) ──────────────────────────────────────────────────

test("Case (b) idea-2490: all worktree deletion paths keep a worktree with a live running worker inside it", async (t) => {
  const { root, repo, sanct } = makeFixture(t);
  const wtMerged = addWorktree(repo, sanct, "u-live-merged");
  commitFile(wtMerged, "m.txt", "m\n");
  mergeBranch(repo, "u-live-merged");
  ageWorktree(wtMerged);

  const wtUnmerged = addWorktree(repo, sanct, "u-live-unmerged");
  commitFile(wtUnmerged, "u.txt", "u\n");
  ageWorktree(wtUnmerged);

  writeRunnerAgent(t, { cwd: wtMerged, status: "running" });
  writeRunnerAgent(t, { cwd: wtUnmerged, status: "running" });
  const agents = listRunnerAgentsSync({ requireComplete: true });

  // 1. Autosweep (backlog + apply)
  const auto = createWorktreeAutoSweep({
    root: sanct,
    scratchRoot: null,
    apply: true,
    listAgents: async () => agents,
    readRoster: (o) => listRunnerAgentsSync(o),
    log: () => {},
  });
  const autoRes = await auto.backlog();
  assert.equal(autoRes.results.find((r) => r.branch === "u-live-merged")?.reason, "live-cwd");
  assert.ok(existsSync(wtMerged), "autosweep kept live merged worktree");

  // 2. CLI `vs worktree sweep --apply` (sweepAllRepos)
  const cliRes = sweepAllRepos({
    root: sanct,
    apply: true,
    liveCwds: sweepLiveAgentCwds(agents),
    refreshLiveCwds: throttledSweepLiveCwds(() => listRunnerAgentsSync({ requireComplete: true })),
  });
  assert.equal(cliRes.repos[0].results.find((r) => r.branch === "u-live-merged")?.reason, "live-cwd");
  assert.ok(existsSync(wtMerged), "sweepAllRepos kept live merged worktree");

  // 3. Owner sweep card (sweepOwnerProject)
  const prevWt = process.env.VIBESQUAD_WORKTREES_DIR;
  process.env.VIBESQUAD_WORKTREES_DIR = sanct;
  t.after(() => {
    if (prevWt === undefined) delete process.env.VIBESQUAD_WORKTREES_DIR;
    else process.env.VIBESQUAD_WORKTREES_DIR = prevWt;
  });
  const ownerPlan = sweepOwnerProject({ project: "repo", approved: null, readRoster: (o) => listRunnerAgentsSync(o) });
  assert.equal(ownerPlan.targets.find((x) => x.path === wtMerged), undefined, "owner sweep excluded live worktree");

  // 4. Retention / archive (unmerged worktree)
  const retRes = retentionSweep({ root: sanct, apply: true, agents, refreshAgents: () => listRunnerAgentsSync({ requireComplete: true }), days: 1 });
  assert.equal(retRes.repos[0].results.find((r) => r.branch === "u-live-unmerged")?.reason, "live-cwd");
  assert.ok(existsSync(wtUnmerged), "retentionSweep kept live unmerged worktree");

  // 5. Explicit team delete (removeTeamWorktrees)
  const [delRow] = removeTeamWorktrees([{ path: wtMerged, branch: "u-live-merged" }]);
  assert.deepEqual([delRow.worktree, delRow.reason], ["kept", "live-cwd"]);
  assert.ok(existsSync(wtMerged), "removeTeamWorktrees kept live worktree");

  // 6. cleanupProjectsFolder
  const strayWt = join(root, "stray-live-wt");
  git(["worktree", "add", "-q", "-b", "u-stray-live", strayWt, "HEAD"], repo);
  writeRunnerAgent(t, { cwd: strayWt, status: "running" });
  const cleanRes = cleanupProjectsFolder(root, { apply: true });
  const strayRow = cleanRes.items.find((x) => x.path === strayWt);
  assert.deepEqual([strayRow?.action, strayRow?.reason], ["kept", "live-cwd"]);
  assert.ok(existsSync(strayWt), "cleanupProjectsFolder kept live worktree");
});

// ── Case (c): idle but revivable run (parked, closed+resumable, closed+lost, young idle) ─────────────────────────────

test("Case (c) idea-2490: all worktree deletion paths keep worktrees held by idle/revivable runs", async (t) => {
  const { repo, sanct } = makeFixture(t);
  const specs = [
    { branch: "u-parked-recent", opts: { status: "parked", resumable: true, ageMs: 1 * HOUR_MS } },
    { branch: "u-parked-lead", opts: { role: "lead", profile: "Lead - Claude", status: "parked", resumable: true, ageMs: 10 * HOUR_MS } },
    { branch: "u-resumable", opts: { status: "lost", resumable: true, ageMs: 10 * HOUR_MS } },
    { branch: "u-lost", opts: { status: "lost", ageMs: 10 * HOUR_MS } },
    { branch: "u-young-idle", opts: { status: "idle", ageMs: 1 * HOUR_MS } },
    { branch: "u-auto-arch-young", opts: { status: "parked", autoArchived: true, ageMs: 1 * HOUR_MS } },
  ];
  const wts = {};
  for (const s of specs) {
    const p = addWorktree(repo, sanct, s.branch);
    commitFile(p, `${s.branch}.txt`, s.branch);
    mergeBranch(repo, s.branch);
    ageWorktree(p);
    wts[s.branch] = p;
    writeRunnerAgent(t, { cwd: p, ...s.opts });
  }
  const wtParkedUnmerged = addWorktree(repo, sanct, "u-parked-unmerged");
  commitFile(wtParkedUnmerged, "u.txt", "u\n");
  ageWorktree(wtParkedUnmerged);
  writeRunnerAgent(t, { cwd: wtParkedUnmerged, status: "parked", resumable: true, ageMs: 10 * DAY_MS });

  const agents = listRunnerAgentsSync({ requireComplete: true });

  const auto = createWorktreeAutoSweep({
    root: sanct,
    scratchRoot: null,
    apply: true,
    listAgents: async () => agents,
    readRoster: (o) => listRunnerAgentsSync(o),
    log: () => {},
  });
  const autoRes = await auto.backlog();
  for (const s of specs) {
    const row = autoRes.results.find((r) => r.branch === s.branch);
    assert.equal(row?.reason, "live-cwd", `autosweep should keep ${s.branch}: ${JSON.stringify(row)}`);
    assert.ok(existsSync(wts[s.branch]), `${s.branch} still exists`);
  }

  const cliRes = sweepAllRepos({
    root: sanct,
    apply: true,
    liveCwds: sweepLiveAgentCwds(agents),
    refreshLiveCwds: throttledSweepLiveCwds(() => listRunnerAgentsSync({ requireComplete: true })),
  });
  for (const s of specs) {
    const row = cliRes.repos[0].results.find((r) => r.branch === s.branch);
    assert.equal(row?.reason, "live-cwd", `sweepAllRepos should keep ${s.branch}: ${JSON.stringify(row)}`);
    assert.ok(existsSync(wts[s.branch]), `${s.branch} still exists after sweepAllRepos`);
  }

  for (const s of specs) {
    const [delRow] = removeTeamWorktrees([{ path: wts[s.branch], branch: s.branch }]);
    assert.equal(delRow.worktree, "kept", `removeTeamWorktrees should keep ${s.branch}`);
    if (s.opts.autoArchived) {
      assert.match(delRow.reason, /^auto-archive follow-up hold until \d{4}-\d{2}-\d{2}T/, `removeTeamWorktrees should explain auto-archive hold for ${s.branch}`);
    } else {
      assert.equal(delRow.reason, "live-cwd", `removeTeamWorktrees should keep ${s.branch}`);
    }
    assert.ok(existsSync(wts[s.branch]), `${s.branch} still exists after removeTeamWorktrees`);
  }

  const retRes = retentionSweep({ root: sanct, apply: true, agents, refreshAgents: () => listRunnerAgentsSync({ requireComplete: true }), days: 1 });
  assert.equal(retRes.repos[0].results.find((r) => r.branch === "u-parked-unmerged")?.reason, "live-cwd");
  assert.ok(existsSync(wtParkedUnmerged), "retentionSweep kept unmerged worktree of parked worker");
});

test("Case (a) fail-closed: unknown liveAgentIds or unreadable roster keeps scratch with createdBy", (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const id = writeRunnerAgent(t, { cwd: elsewhere, status: "running" });
  const sc = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-unknown-roster", agentId: id });

  // Explicit liveAgentIds: null -> fails closed
  const r1 = sweepScratch({
    root: scratch,
    worktreeRoot: sanct,
    apply: true,
    liveCwds: [elsewhere],
    liveAgentIds: null,
    holdersOf: () => [],
    now: NOW,
  });
  assert.deepEqual(
    [r1.results.find((r) => r.unit === "u-unknown-roster")?.action, r1.results.find((r) => r.unit === "u-unknown-roster")?.reason],
    ["kept", "live-creator-unknown"],
  );
  assert.ok(existsSync(sc.path));

  // refreshLiveAgentIds throws -> fails closed
  const r2 = sweepScratch({
    root: scratch,
    worktreeRoot: sanct,
    apply: true,
    liveCwds: [elsewhere],
    liveAgentIds: [],
    refreshLiveAgentIds: () => {
      throw new Error("roster unreadable");
    },
    holdersOf: () => [],
    now: NOW,
  });
  assert.deepEqual(
    [r2.results.find((r) => r.unit === "u-unknown-roster")?.action, r2.results.find((r) => r.unit === "u-unknown-roster")?.reason],
    ["kept", "live-creator-unknown"],
  );
  assert.ok(existsSync(sc.path));

  // Corrupt runner log when liveAgentIds is omitted -> fails closed
  const corrupt = join(process.env.VIBESQUAD_HOME, "runner", "agents", "rn-solid1-corrupt.jsonl");
  writeFileSync(corrupt, "not-json\n");
  t.after(() => rmSync(corrupt, { force: true }));
  const r3 = sweepScratch({
    root: scratch,
    worktreeRoot: sanct,
    apply: true,
    liveCwds: [elsewhere],
    holdersOf: () => [],
    now: NOW,
  });
  assert.deepEqual(
    [r3.results.find((r) => r.unit === "u-unknown-roster")?.action, r3.results.find((r) => r.unit === "u-unknown-roster")?.reason],
    ["kept", "live-creator-unknown"],
  );
  assert.ok(existsSync(sc.path));
});

test("Case (a) cleanup still works once creator is archived and no live agent holds the scratch dir", (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const deadId = writeRunnerAgent(t, { cwd: elsewhere, status: "parked", archived: true, ageMs: 5 * DAY_MS });
  const sc = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-dead-creator", agentId: deadId });
  const agents = listRunnerAgentsSync({ requireComplete: true });
  const res = sweepScratch({
    root: scratch,
    worktreeRoot: sanct,
    apply: true,
    liveCwds: liveAgentCwds(agents),
    holdersOf: () => [],
    now: NOW,
  });
  const row = res.results.find((r) => r.unit === "u-dead-creator");
  assert.equal(row?.action, "removed");
  assert.equal(existsSync(sc.path), false);
});

test("Case (a) autosweep scratch refresh passes requireComplete: true so a partial roster fails closed", async (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const deadId = writeRunnerAgent(t, { cwd: elsewhere, status: "parked", archived: true, ageMs: 5 * DAY_MS });
  const sc = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-auto-partial", agentId: deadId });
  // Initial listAgents snapshot sees only the archived creator (so scratch would be removed unless refresh fails closed).
  const initialAgents = listRunnerAgentsSync({ requireComplete: true });
  // A corrupt runner log now exists on disk: without requireComplete: true, listRunnerAgentsSync would skip it and
  // return a partial roster (missing any live agent in that log), letting the sweep delete the scratch dir.
  const corrupt = join(process.env.VIBESQUAD_HOME, "runner", "agents", "rn-solid1-partial.jsonl");
  writeFileSync(corrupt, "not-valid-json\n");
  t.after(() => rmSync(corrupt, { force: true }));

  const seenOpts = [];
  const sweep = createWorktreeAutoSweep({
    root: sanct,
    scratchRoot: scratch,
    apply: true,
    listAgents: async () => initialAgents,
    readRoster: (opts) => {
      seenOpts.push(opts);
      return listRunnerAgentsSync(opts);
    },
    log: () => {},
  });
  const res = await sweep.tick({ forceScratch: true });
  assert.ok(seenOpts.length > 0, "readRoster was called during scratch apply refresh");
  assert.ok(
    seenOpts.every((o) => o?.requireComplete === true),
    `every readRoster call must pass requireComplete: true, saw: ${JSON.stringify(seenOpts)}`,
  );
  assert.equal(existsSync(sc.path), true, `partial roster must fail closed and keep scratch: ${JSON.stringify(res.scratch)}`);
  const row = res.scratch?.find((r) => r.unit === "u-auto-partial");
  assert.equal(row?.action, "kept");
  assert.ok(
    row?.reason === "live-cwd-unknown" || row?.reason === "live-creator-unknown",
    `expected fail-closed unknown reason, got: ${JSON.stringify(row)}`,
  );
});

test("Case (a) sweepOwnerProject apply protects a holder that comes alive between preview and removal", (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const prevWt = process.env.VIBESQUAD_WORKTREES_DIR;
  const prevSc = process.env.VIBESQUAD_SCRATCH_DIR;
  process.env.VIBESQUAD_WORKTREES_DIR = sanct;
  process.env.VIBESQUAD_SCRATCH_DIR = scratch;
  t.after(() => {
    if (prevWt === undefined) delete process.env.VIBESQUAD_WORKTREES_DIR;
    else process.env.VIBESQUAD_WORKTREES_DIR = prevWt;
    if (prevSc === undefined) delete process.env.VIBESQUAD_SCRATCH_DIR;
    else process.env.VIBESQUAD_SCRATCH_DIR = prevSc;
  });

  // Creator is archived at preview time; keep one unrelated live agent so rosterSnapshot is non-empty.
  writeRunnerAgent(t, { cwd: elsewhere, status: "running" });
  const holderId = writeRunnerAgent(t, { cwd: elsewhere, status: "parked", archived: true, ageMs: 5 * DAY_MS });
  const sc = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-owner-revive", agentId: holderId });

  const plan = sweepOwnerProject({ project: "repo", approved: null, readRoster: (o) => listRunnerAgentsSync(o) });
  const target = plan.targets.find((x) => x.path === sc.path);
  assert.ok(target, `preview should target scratch with archived creator: ${JSON.stringify(plan)}`);

  // Holder comes back to life (unarchived / running) between preview and apply.
  const staleAgents = listRunnerAgentsSync({ requireComplete: true });
  writeRunnerAgent(t, { id: holderId, cwd: elsewhere, status: "running" });

  // 1. Apply with fresh roster -> kept by sweepScratch as live-creator.
  const applyFresh = sweepOwnerProject({
    project: "repo",
    approved: [target],
    readRoster: (o) => listRunnerAgentsSync(o),
  });
  assert.deepEqual(applyFresh.outcomes, [{ path: sc.path, action: "kept", reason: "live-creator" }]);
  assert.equal(existsSync(sc.path), true, "scratch dir must survive when holder revived before apply");

  // 2. Apply with stale readRoster (simulating revival mid-apply, after rosterSnapshot) -> kept by guardRemoval's lockUnusedWorktree.
  const applyRace = sweepOwnerProject({
    project: "repo",
    approved: [target],
    readRoster: () => staleAgents,
  });
  assert.deepEqual(applyRace.outcomes, [{ path: sc.path, action: "kept", reason: "live-creator" }]);
  assert.equal(existsSync(sc.path), true, "scratch dir must survive when holder revives mid-apply");
});

test("Case (a) folder is cleaned once all holders (createdBy + usedBy) are archived", (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const c1 = writeRunnerAgent(t, { cwd: elsewhere, status: "parked", archived: true, ageMs: 5 * DAY_MS });
  const u1 = writeRunnerAgent(t, { cwd: elsewhere, status: "parked", archived: true, ageMs: 4 * DAY_MS });
  const u2 = writeRunnerAgent(t, { cwd: elsewhere, status: "parked", archived: true, ageMs: 3 * DAY_MS });
  const sc = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-all-archived", agentId: c1 });
  createLocalScratch({ root: scratch, project: "repo", unit: "u-all-archived", branch: "u-all-archived", repoRoot: repo, agentId: u1, now: NOW });
  createLocalScratch({ root: scratch, project: "repo", unit: "u-all-archived", branch: "u-all-archived", repoRoot: repo, agentId: u2, now: NOW });

  const agents = listRunnerAgentsSync({ requireComplete: true });
  const res = sweepScratch({
    root: scratch,
    worktreeRoot: sanct,
    apply: true,
    liveCwds: liveAgentCwds(agents),
    holdersOf: () => [],
    now: NOW,
  });
  const row = res.results.find((r) => r.unit === "u-all-archived");
  assert.equal(row?.action, "removed", `expected removal once all holders archived: ${JSON.stringify(row)}`);
  assert.equal(existsSync(sc.path), false);
});

test("Case (a) legacy scratch records without usedBy still work (live, archived, and null createdBy)", (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const liveId = writeRunnerAgent(t, { cwd: elsewhere, status: "running" });
  const deadId = writeRunnerAgent(t, { cwd: elsewhere, status: "parked", archived: true, ageMs: 5 * DAY_MS });

  const scLive = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-legacy-live", agentId: liveId });
  const scDead = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-legacy-dead", agentId: deadId });
  const scNull = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-legacy-null", agentId: null });

  // Strip usedBy from each registry JSON to match pre-idea-2463 on-disk format.
  for (const unit of ["u-legacy-live", "u-legacy-dead", "u-legacy-null"]) {
    const recPath = join(scratch, SCRATCH_REGISTRY_DIR, "local", "repo", `${unit}.json`);
    const rec = JSON.parse(readFileSync(recPath, "utf8"));
    delete rec.usedBy;
    writeFileSync(recPath, JSON.stringify(rec, null, 2) + "\n");
  }

  const agents = listRunnerAgentsSync({ requireComplete: true });
  const res = sweepScratch({
    root: scratch,
    worktreeRoot: sanct,
    apply: true,
    liveCwds: liveAgentCwds(agents),
    holdersOf: () => [],
    now: NOW,
  });
  assert.deepEqual(
    [res.results.find((r) => r.unit === "u-legacy-live")?.action, res.results.find((r) => r.unit === "u-legacy-live")?.reason],
    ["kept", "live-creator"],
  );
  assert.equal(existsSync(scLive.path), true);

  assert.equal(res.results.find((r) => r.unit === "u-legacy-dead")?.action, "removed");
  assert.equal(existsSync(scDead.path), false);

  assert.equal(res.results.find((r) => r.unit === "u-legacy-null")?.action, "removed");
  assert.equal(existsSync(scNull.path), false);
});

test("Case (a) usedBy cap of 20 never drops a live holder", (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const creatorId = writeRunnerAgent(t, { cwd: elsewhere, status: "parked", archived: true, ageMs: 5 * DAY_MS });
  const liveId = writeRunnerAgent(t, { cwd: elsewhere, status: "running" });
  const sc = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-usedby-cap", agentId: creatorId });

  // First reuser is still live.
  createLocalScratch({ root: scratch, project: "repo", unit: "u-usedby-cap", branch: "u-usedby-cap", repoRoot: repo, agentId: liveId, now: NOW });

  // 25 subsequent archived agents reuse the same scratch dir, pushing usedBy past the cap of 20.
  for (let i = 0; i < 25; i++) {
    const deadId = writeRunnerAgent(t, { cwd: elsewhere, status: "parked", archived: true, ageMs: 2 * DAY_MS });
    createLocalScratch({ root: scratch, project: "repo", unit: "u-usedby-cap", branch: "u-usedby-cap", repoRoot: repo, agentId: deadId, now: NOW });
  }

  const recPath = join(scratch, SCRATCH_REGISTRY_DIR, "local", "repo", "u-usedby-cap.json");
  const rec = JSON.parse(readFileSync(recPath, "utf8"));
  assert.equal(rec.usedBy.length, 20, `usedBy should stay capped at 20 when <20 holders are live: ${rec.usedBy.length}`);
  assert.ok(rec.usedBy.includes(liveId), `live holder ${liveId} was dropped from usedBy when cap hit 20`);

  // Sweep must still protect the scratch dir for liveId.
  const agents = listRunnerAgentsSync({ requireComplete: true });
  const kept = sweepScratch({
    root: scratch,
    worktreeRoot: sanct,
    apply: true,
    liveCwds: liveAgentCwds(agents),
    holdersOf: () => [],
    now: NOW,
  });
  assert.deepEqual(
    [kept.results.find((r) => r.unit === "u-usedby-cap")?.action, kept.results.find((r) => r.unit === "u-usedby-cap")?.reason],
    ["kept", "live-creator"],
  );
  assert.equal(existsSync(sc.path), true);

  // Once liveId is archived too, the folder is cleaned.
  writeRunnerAgent(t, { id: liveId, cwd: elsewhere, status: "parked", archived: true, ageMs: 2 * DAY_MS });
  const agentsAfter = listRunnerAgentsSync({ requireComplete: true });
  const removed = sweepScratch({
    root: scratch,
    worktreeRoot: sanct,
    apply: true,
    liveCwds: liveAgentCwds(agentsAfter),
    holdersOf: () => [],
    now: NOW,
  });
  assert.equal(removed.results.find((r) => r.unit === "u-usedby-cap")?.action, "removed");
  assert.equal(existsSync(sc.path), false);
});

test("Case (a) usedBy retains all live holders even when >20 live holders share a scratch dir", (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const creatorId = writeRunnerAgent(t, { cwd: elsewhere, status: "parked", archived: true, ageMs: 5 * DAY_MS });
  setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-usedby-22live", agentId: creatorId });

  const liveIds = [];
  for (let i = 0; i < 22; i++) {
    const id = writeRunnerAgent(t, { cwd: elsewhere, status: "running" });
    liveIds.push(id);
    createLocalScratch({ root: scratch, project: "repo", unit: "u-usedby-22live", branch: "u-usedby-22live", repoRoot: repo, agentId: id, now: NOW });
  }
  const recPath = join(scratch, SCRATCH_REGISTRY_DIR, "local", "repo", "u-usedby-22live.json");
  const rec = JSON.parse(readFileSync(recPath, "utf8"));
  for (const id of liveIds) {
    assert.ok(rec.usedBy.includes(id), `live holder ${id} must not be dropped from usedBy`);
  }
});

// ── idea-3793 follow-ups (M1, L1, L2, L3) ────────────────────────────────────────────────────────────────────────────

test("idea-3793 M1: idleFinishedWorker no longer holds scratch folders forever (sweepScratch, autosweep disk-alarm, owner sweep), while active/young/lead/unfinished workers still protect", async (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const prevWt = process.env.VIBESQUAD_WORKTREES_DIR;
  const prevSc = process.env.VIBESQUAD_SCRATCH_DIR;
  process.env.VIBESQUAD_WORKTREES_DIR = sanct;
  process.env.VIBESQUAD_SCRATCH_DIR = scratch;
  t.after(() => {
    if (prevWt === undefined) delete process.env.VIBESQUAD_WORKTREES_DIR;
    else process.env.VIBESQUAD_WORKTREES_DIR = prevWt;
    if (prevSc === undefined) delete process.env.VIBESQUAD_SCRATCH_DIR;
    else process.env.VIBESQUAD_SCRATCH_DIR = prevSc;
  });

  // Unarchived idle finished worker (10h idle > 6h default SWEEP_IDLE_WORKER_MS)
  const finishedId = writeRunnerAgent(t, { cwd: elsewhere, status: "idle", ageMs: 10 * HOUR_MS });
  // Must-stay-protected holders:
  const youngIdleId = writeRunnerAgent(t, { cwd: elsewhere, status: "idle", ageMs: 1 * HOUR_MS });
  const idleLeadId = writeRunnerAgent(t, { cwd: elsewhere, status: "idle", role: "lead", profile: "Lead - Claude", ageMs: 10 * HOUR_MS });
  const lostId = writeRunnerAgent(t, { cwd: elsewhere, status: "lost", ageMs: 10 * HOUR_MS });

  const scDirect = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-m1-direct", agentId: finishedId });
  const scAuto = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-m1-auto", agentId: finishedId });
  const scOwner = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-m1-owner", agentId: finishedId });
  const scYoung = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-m1-young", agentId: youngIdleId });
  const scLead = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-m1-lead", agentId: idleLeadId });
  const scLost = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-m1-lost", agentId: lostId });

  const agents = listRunnerAgentsSync({ requireComplete: true });

  // 1. Direct sweepScratch removes finished worker's scratch but keeps young idle, idle lead, and lost worker.
  const direct = sweepScratch({
    root: scratch,
    worktreeRoot: sanct,
    apply: true,
    liveCwds: liveAgentCwds(agents),
    only: (rec) => ["u-m1-direct", "u-m1-young", "u-m1-lead", "u-m1-lost"].includes(rec.unit),
    holdersOf: () => [],
    now: NOW,
  });
  assert.equal(direct.results.find((r) => r.unit === "u-m1-direct")?.action, "removed", `idleFinishedWorker scratch must be removed: ${JSON.stringify(direct.results)}`);
  assert.equal(existsSync(scDirect.path), false);
  for (const [unit, sc] of [
    ["u-m1-young", scYoung],
    ["u-m1-lead", scLead],
    ["u-m1-lost", scLost],
  ]) {
    assert.deepEqual(
      [direct.results.find((r) => r.unit === unit)?.action, direct.results.find((r) => r.unit === unit)?.reason],
      ["kept", "live-creator"],
      `${unit} must remain protected`,
    );
    assert.equal(existsSync(sc.path), true);
  }

  // 2. Autosweep disk-alarm pass (forceScratch: true) removes u-m1-auto.
  const sweep = createWorktreeAutoSweep({
    root: sanct,
    scratchRoot: scratch,
    apply: true,
    listAgents: async () => listRunnerAgentsSync({ requireComplete: true }),
    readRoster: (o) => listRunnerAgentsSync(o),
    log: () => {},
  });
  const autoRes = await sweep.tick({ forceScratch: true });
  assert.equal(autoRes.scratch?.find((r) => r.unit === "u-m1-auto")?.action, "removed", `autosweep disk-alarm must remove finished worker scratch: ${JSON.stringify(autoRes.scratch)}`);
  assert.equal(existsSync(scAuto.path), false);
  assert.equal(existsSync(scYoung.path), true);
  assert.equal(existsSync(scLead.path), true);
  assert.equal(existsSync(scLost.path), true);

  // 3. Owner sweep plans and removes u-m1-owner (through lockUnusedWorktree too).
  // Re-create u-m1-owner if autosweep removed it (since forceScratch inspects every local record).
  const scOwner2 = existsSync(scOwner.path) ? scOwner : setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-m1-owner2", agentId: finishedId });
  const plan = sweepOwnerProject({ project: "repo", approved: null, readRoster: (o) => listRunnerAgentsSync(o) });
  const target = plan.targets.find((x) => x.path === scOwner2.path);
  assert.ok(target, `owner sweep must target idleFinishedWorker scratch: ${JSON.stringify(plan.targets)}`);
  const applied = sweepOwnerProject({ project: "repo", approved: [target], readRoster: (o) => listRunnerAgentsSync(o) });
  assert.deepEqual(applied.outcomes, [{ path: scOwner2.path, action: "removed", reason: null }]);
  assert.equal(existsSync(scOwner2.path), false);
});

test("idea-3793 L1: sweepScratch re-reads the scratch record right before removal so a late holder still protects the folder", (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const deadId = writeRunnerAgent(t, { cwd: elsewhere, status: "parked", archived: true, ageMs: 5 * DAY_MS });
  const lateLiveId = writeRunnerAgent(t, { cwd: elsewhere, status: "running" });

  // Case 1: record starts with archived creator; lateLiveId reuses it after readScratchRecords ran.
  const scReused = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-l1-late-holder", agentId: deadId });
  // Case 2: record starts with createdBy: null (empty holderIds at scan time); lateLiveId claims it mid-sweep.
  const scNull = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-l1-null-to-live", agentId: null });

  let injected = false;
  const agents = listRunnerAgentsSync({ requireComplete: true });
  const res = sweepScratch({
    root: scratch,
    worktreeRoot: sanct,
    apply: true,
    liveCwds: liveAgentCwds(agents),
    holdersOf: () => [],
    refreshLiveCwds: () => {
      if (!injected) {
        injected = true;
        createLocalScratch({ root: scratch, project: "repo", unit: "u-l1-late-holder", branch: "u-l1-late-holder", repoRoot: repo, agentId: lateLiveId, now: NOW });
        createLocalScratch({ root: scratch, project: "repo", unit: "u-l1-null-to-live", branch: "u-l1-null-to-live", repoRoot: repo, agentId: lateLiveId, now: NOW });
      }
      return liveAgentCwds(listRunnerAgentsSync({ requireComplete: true }));
    },
    now: NOW,
  });

  for (const [unit, sc] of [
    ["u-l1-late-holder", scReused],
    ["u-l1-null-to-live", scNull],
  ]) {
    const row = res.results.find((r) => r.unit === unit);
    assert.deepEqual([row?.action, row?.reason], ["kept", "live-creator"], `${unit} must be kept when late holder appears before removal: ${JSON.stringify(row)}`);
    assert.equal(existsSync(sc.path), true, `${unit} directory must survive`);
  }
});

test("idea-3793 L2: scratch delete takes the runner lock and uses a fresh roster (no 30s stale cache)", async (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const dead1 = writeRunnerAgent(t, { cwd: elsewhere, status: "parked", archived: true, ageMs: 5 * DAY_MS });
  const dead2 = writeRunnerAgent(t, { cwd: elsewhere, status: "parked", archived: true, ageMs: 5 * DAY_MS });

  const sc1 = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-l2-first", agentId: dead1 });
  const sc2 = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-l2-second", agentId: dead2 });

  // 1. Autosweep must NOT reuse a 30s-cached roster between u-l2-first and u-l2-second:
  //    report dead2 as running only from readRoster on reads >= 3 (leaving dead2 archived on disk so
  //    lockUnusedWorktree cannot mask a stale 30s refresh cache); u-l2-second must survive and reads must be >= 4.
  const initialAgents = listRunnerAgentsSync({ requireComplete: true });
  let reads = 0;
  const sweep = createWorktreeAutoSweep({
    root: sanct,
    scratchRoot: scratch,
    apply: true,
    listAgents: async () => initialAgents,
    readRoster: (opts) => {
      reads++;
      const res = listRunnerAgentsSync(opts);
      if (reads >= 3) {
        return res.map((a) => (a.id === dead2 ? { ...a, status: "running", archived: false, archivedAt: null } : a));
      }
      return res;
    },
    log: () => {},
  });
  const autoRes = await sweep.tick({ forceScratch: true });
  assert.ok(reads >= 4, `expected fresh readRoster calls for both units (>= 4), got ${reads}`);
  assert.equal(existsSync(sc1.path), false, "first scratch unit with archived creator should be removed");
  assert.equal(existsSync(sc2.path), true, `second scratch unit must be protected by freshly revived holder: ${JSON.stringify(autoRes.scratch)}`);
  assert.deepEqual(
    [autoRes.scratch?.find((r) => r.unit === "u-l2-second")?.action, autoRes.scratch?.find((r) => r.unit === "u-l2-second")?.reason],
    ["kept", "live-creator"],
  );

  // 2. Holding the runner lock (simulating runner create/unarchive) must prevent sweepScratch from deleting.
  const scLocked = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-l2-locked", agentId: dead1 });
  const agentsDir = join(process.env.VIBESQUAD_HOME, "runner", "agents");
  const releaseLock = acquireWorktreeRunLock(agentsDir);
  assert.ok(releaseLock, "test acquired runner worktree lock");
  let lockRes;
  try {
    lockRes = sweepScratch({
      root: scratch,
      worktreeRoot: sanct,
      apply: true,
      liveCwds: liveAgentCwds(initialAgents),
      only: (rec) => rec.unit === "u-l2-locked",
      holdersOf: () => [],
      now: NOW,
    });
  } finally {
    releaseLock();
  }
  assert.deepEqual(
    [lockRes.results.find((r) => r.unit === "u-l2-locked")?.action, lockRes.results.find((r) => r.unit === "u-l2-locked")?.reason],
    ["kept", "live-cwd-busy"],
    `sweepScratch must fail closed when runner lock is held: ${JSON.stringify(lockRes.results)}`,
  );
  assert.equal(existsSync(scLocked.path), true, "scratch dir must survive while runner lock is held");
});

test("idea-3793 L3: autosweep remote phase reads the complete roster (fails closed on corrupt log, does not rely on partial listAgents)", async (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const deadId = writeRunnerAgent(t, { cwd: elsewhere, status: "parked", archived: true, ageMs: 5 * DAY_MS });
  const wt = addWorktree(repo, sanct, "u-l3-remote");
  commitFile(wt, "r.txt", "r\n");
  mergeBranch(repo, "u-l3-remote");
  git(["worktree", "remove", "--force", wt], repo);
  await createRemoteScratch({
    root: scratch,
    host: "mediapp",
    project: "repo",
    unit: "u-l3-remote",
    branch: "u-l3-remote",
    repoRoot: repo,
    agentId: deadId,
    now: OLD,
    runPs: async () => ({ exitCode: 0, stdout: "VS-SCRATCH PATH C:\\Users\\a\\vs-scratch\\repo\\u-l3-remote\n", stderr: "" }),
  });

  // Partial roster returned by runner.listAgents (misses corrupt log).
  const partialAgents = listRunnerAgentsSync({ requireComplete: true });
  const corrupt = join(process.env.VIBESQUAD_HOME, "runner", "agents", "rn-solid1-l3-corrupt.jsonl");
  writeFileSync(corrupt, "not-valid-json\n");
  t.after(() => rmSync(corrupt, { force: true }));

  const seenOpts = [];
  let remoteRemoveCalled = false;
  const sweep = createWorktreeAutoSweep({
    root: sanct,
    scratchRoot: scratch,
    apply: true,
    listAgents: async () => partialAgents,
    readRoster: (opts) => {
      seenOpts.push(opts);
      return listRunnerAgentsSync(opts);
    },
    runPs: async () => {
      remoteRemoveCalled = true;
      return { exitCode: 0, stdout: `VS-SCRATCH ${JSON.stringify({ project: "repo", unit: "u-l3-remote", action: "removed", reason: null, bytes: 0, capped: false })}\n`, stderr: "" };
    },
    log: () => {},
  });

  const res = await sweep.tick({ forceScratch: true });
  assert.equal(remoteRemoveCalled, false, `remote scratch must not be removed when complete roster is unreadable: ${JSON.stringify(res.scratch)}`);
  assert.ok(seenOpts.length > 0 && seenOpts.every((o) => o?.requireComplete === true), `remote phase must call readRoster({ requireComplete: true }), saw: ${JSON.stringify(seenOpts)}`);
  const row = res.scratch?.find((r) => r.unit === "u-l3-remote");
  assert.deepEqual([row?.action, row?.reason], ["kept", "live-cwd-unknown"]);
});

test("idea-3793 H1: trimUsedBy keeps idle finished workers so waking them later still protects the scratch folder", (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const creatorId = writeRunnerAgent(t, { cwd: elsewhere, status: "parked", archived: true, ageMs: 5 * DAY_MS });
  const sc = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-h1-trim-idle", agentId: creatorId });

  // One worker idle for 10h (> 6h sweep idle threshold) reuses the scratch dir.
  const idleId = writeRunnerAgent(t, { cwd: elsewhere, status: "idle", ageMs: 10 * HOUR_MS });
  createLocalScratch({ root: scratch, project: "repo", unit: "u-h1-trim-idle", branch: "u-h1-trim-idle", repoRoot: repo, agentId: idleId, now: NOW });

  // 20 running holders reuse the scratch dir, then another reuse triggers trimUsedBy (> 20).
  const runningIds = [];
  for (let i = 0; i < 20; i++) {
    const id = writeRunnerAgent(t, { cwd: elsewhere, status: "running" });
    runningIds.push(id);
    createLocalScratch({ root: scratch, project: "repo", unit: "u-h1-trim-idle", branch: "u-h1-trim-idle", repoRoot: repo, agentId: id, now: NOW });
  }
  const extraId = writeRunnerAgent(t, { cwd: elsewhere, status: "running" });
  runningIds.push(extraId);
  createLocalScratch({ root: scratch, project: "repo", unit: "u-h1-trim-idle", branch: "u-h1-trim-idle", repoRoot: repo, agentId: extraId, now: NOW });

  const recPath = join(scratch, SCRATCH_REGISTRY_DIR, "local", "repo", "u-h1-trim-idle.json");
  const rec = JSON.parse(readFileSync(recPath, "utf8"));
  assert.ok(rec.usedBy.includes(idleId), `idle finished worker ${idleId} must not be dropped by trimUsedBy`);

  // Archive the other running holders; the idle worker wakes up and becomes running again.
  for (const id of runningIds) {
    writeRunnerAgent(t, { id, cwd: elsewhere, status: "parked", archived: true, ageMs: 2 * DAY_MS });
  }
  writeRunnerAgent(t, { id: idleId, cwd: elsewhere, status: "running" });

  // A scratch sweep must keep the folder because idleId is running again and still in usedBy.
  const agents = listRunnerAgentsSync({ requireComplete: true });
  const res = sweepScratch({
    root: scratch,
    worktreeRoot: sanct,
    apply: true,
    liveCwds: liveAgentCwds(agents),
    holdersOf: () => [],
    now: NOW,
  });
  const row = res.results.find((r) => r.unit === "u-h1-trim-idle");
  assert.deepEqual([row?.action, row?.reason], ["kept", "live-creator"], `woken worker must still protect scratch folder: ${JSON.stringify(row)}`);
  assert.equal(existsSync(sc.path), true);
});

test("idea-3793 M1 (owner sweep): re-reads scratch record under runner lock and keeps folder on late claim, unreadable record, or changed branch", (t) => {
  const { repo, sanct, scratch, elsewhere } = makeFixture(t);
  const prevWt = process.env.VIBESQUAD_WORKTREES_DIR;
  const prevSc = process.env.VIBESQUAD_SCRATCH_DIR;
  process.env.VIBESQUAD_WORKTREES_DIR = sanct;
  process.env.VIBESQUAD_SCRATCH_DIR = scratch;
  t.after(() => {
    if (prevWt === undefined) delete process.env.VIBESQUAD_WORKTREES_DIR;
    else process.env.VIBESQUAD_WORKTREES_DIR = prevWt;
    if (prevSc === undefined) delete process.env.VIBESQUAD_SCRATCH_DIR;
    else process.env.VIBESQUAD_SCRATCH_DIR = prevSc;
  });

  const deadId = writeRunnerAgent(t, { cwd: elsewhere, status: "parked", archived: true, ageMs: 5 * DAY_MS });
  const lateLiveId = writeRunnerAgent(t, { cwd: elsewhere, status: "running" });

  const scClaim = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-m1-owner-claim", agentId: deadId });
  const scCorrupt = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-m1-owner-corrupt", agentId: deadId });
  const scChanged = setupMergedScratchUnit({ repo, sanct, scratch, unit: "u-m1-owner-changed", agentId: deadId });

  const plan = sweepOwnerProject({ project: "repo", approved: null, readRoster: (o) => listRunnerAgentsSync(o) });
  const withLateMutation = (target, mutate) => {
    const origIdentity = target.identity;
    let reads = 0;
    const wrapped = { ...target };
    Object.defineProperty(wrapped, "identity", {
      enumerable: true,
      get() {
        reads++;
        // 1st read is in sweepScratch's only() before the first record re-read;
        // 2nd read is inside guardRemoval after lockUnusedWorktree, right before removal.
        if (reads === 2) mutate();
        return origIdentity;
      },
    });
    return wrapped;
  };

  const tClaim = plan.targets.find((x) => x.path === scClaim.path);
  const tCorrupt = plan.targets.find((x) => x.path === scCorrupt.path);
  const tChanged = plan.targets.find((x) => x.path === scChanged.path);
  assert.ok(tClaim && tCorrupt && tChanged, `owner sweep must plan all three scratch units: ${JSON.stringify(plan.targets)}`);

  const corruptFile = join(scratch, SCRATCH_REGISTRY_DIR, "local", "repo", "u-m1-owner-corrupt.json");
  const changedFile = join(scratch, SCRATCH_REGISTRY_DIR, "local", "repo", "u-m1-owner-changed.json");

  const applied = sweepOwnerProject({
    project: "repo",
    approved: [
      withLateMutation(tClaim, () => {
        createLocalScratch({ root: scratch, project: "repo", unit: "u-m1-owner-claim", branch: "u-m1-owner-claim", repoRoot: repo, agentId: lateLiveId, now: NOW });
      }),
      withLateMutation(tCorrupt, () => {
        writeFileSync(corruptFile, "{not-valid-json");
      }),
      withLateMutation(tChanged, () => {
        const cur = JSON.parse(readFileSync(changedFile, "utf8"));
        writeFileSync(changedFile, JSON.stringify({ ...cur, branch: "other-branch" }));
      }),
    ],
    readRoster: (o) => listRunnerAgentsSync(o),
  });

  const byPath = new Map(applied.outcomes.map((o) => [o.path, o]));
  assert.deepEqual(byPath.get(scClaim.path), { path: scClaim.path, action: "kept", reason: "live-creator" });
  assert.deepEqual(byPath.get(scCorrupt.path), { path: scCorrupt.path, action: "kept", reason: "record-unreadable" });
  assert.deepEqual(byPath.get(scChanged.path), { path: scChanged.path, action: "kept", reason: "record-changed" });
  assert.equal(existsSync(scClaim.path), true, "late-claimed scratch dir must survive");
  assert.equal(existsSync(scCorrupt.path), true, "unreadable-record scratch dir must survive");
  assert.equal(existsSync(scChanged.path), true, "changed-record scratch dir must survive");
});

