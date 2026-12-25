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
  sweepRemoteScratchPhase,
  sweepScratch,
} from "../server/managed-scratch.mjs";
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
    assert.deepEqual([delRow.worktree, delRow.reason], ["kept", "live-cwd"], `removeTeamWorktrees should keep ${s.branch}`);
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

