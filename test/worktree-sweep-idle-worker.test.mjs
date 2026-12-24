// idea-3484: a worker idle past VS_SWEEP_IDLE_WORKER_HOURS (default 6h) no longer holds its worktree for the sweep
// (sweepLiveAgentCwds, shared by the CLI sweep, the server auto-sweep and the owner sweep card). Leads / Buddies, running
// workers, unknown ages, dirty or unmerged trees and a process sitting in the tree still keep it. Branches always survive.
import "./setup/hermetic.mjs";
import "./setup/worktree-runner.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { createWorktreeAutoSweep } from "../server/worktree-autosweep.mjs";
import { listRunnerAgentsSync } from "../server/backend/runner-backend.mjs";
import { sweepOwnerProject } from "../server/owner-action-sweep.mjs";
import { formatLandOrDrop, landOrDropReport, sweepMergedWorktrees, idleFinishedWorker, liveAgentCwds, SWEEP_IDLE_WORKER_MS, sweepIdleWorkerMs, sweepLiveAgentCwds, throttledSweepLiveCwds } from "../server/team-worktrees.mjs";

const git = (args, cwd) =>
  execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true, timeout: 30_000 }).trim();

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  git(["init", "-q", "-b", "master"], dir);
  git(["config", "user.email", "t@example.invalid"], dir);
  git(["config", "user.name", "t"], dir);
  writeFile(dir, "README.md", "base\n");
  git(["add", "."], dir);
  git(["commit", "-q", "-m", "init"], dir);
}
function writeFile(dir, rel, text) {
  const p = join(dir, rel);
  mkdirSync(resolve(p, ".."), { recursive: true });
  writeFileSync(p, text);
}
function commitFile(dir, rel, text) {
  writeFile(dir, rel, text);
  git(["add", rel], dir);
  git(["commit", "-q", "-m", `edit ${rel}`], dir);
}
function addWorktree(repo, sanct, branch) {
  const p = join(sanct, "repo", branch);
  mkdirSync(join(sanct, "repo"), { recursive: true });
  git(["worktree", "add", "-q", "-b", branch, p, "HEAD"], repo);
  return p;
}
const branchExists = (repo, b) => {
  try {
    git(["rev-parse", "--verify", "--quiet", `refs/heads/${b}`], repo);
    return true;
  } catch {
    return false;
  }
};
const byBranch = (res) => Object.fromEntries((res.results ?? []).map((r) => [r.branch, r]));
/** Age a worktree's git metadata (its .git file, private git dir, and HEAD reflog entry timestamps) so neither freshness nor recent git activity holds it. */
function age(wt, ms = 3 * 24 * 60 * 60_000) {
  const t = new Date(Date.now() - ms);
  const gd = git(["rev-parse", "--absolute-git-dir"], wt);
  const log = join(gd, "logs", "HEAD");
  try {
    const sec = Math.floor(t.getTime() / 1000);
    const aged = readFileSync(log, "utf8").split("\n").map((l) => {
      const tab = l.indexOf("\t");
      const head = (tab >= 0 ? l.slice(0, tab) : l).replace(/(<[^>]*>) \d+ ([+-]\d{4})$/, `$1 ${sec} $2`);
      return tab >= 0 ? head + l.slice(tab) : head;
    }).join("\n");
    writeFileSync(log, aged);
  } catch {}
  for (const f of [join(wt, ".git"), ...readdirSync(gd).map((n) => join(gd, n)), log]) {
    try {
      utimesSync(f, t, t);
    } catch {}
  }
}
function fixture(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sanct = join(root, "sanct");
  const repo = join(root, "repo");
  initRepo(repo);
  git(["update-ref", "refs/remotes/origin/master", "HEAD"], repo);
  return { root, sanct, repo, elsewhere: [{ id: "other", status: "running", cwd: join(root, "elsewhere") }] };
}
const merge = (repo, branch) => {
  git(["merge", "-q", "--no-ff", "-m", `Merge branch '${branch}'`, branch], repo);
  git(["update-ref", "refs/remotes/origin/master", "HEAD"], repo);
};

const H = 60 * 60_000;
const NOW = Date.parse("2026-12-22T20:00:00Z");
const iso = (ms) => new Date(ms).toISOString();
/** A roster record shaped like listRunnerAgentsSync's rows. */
function agent(id, cwd, { role = "worker", profile = "Implement", status = "idle", ageMs = 10 * H, now = NOW, ...extra } = {}) {
  const at = iso(now - ageMs);
  return {
    id, cwd, status, resumable: false, lost: false, labels: { role, profile, lane: "bug-chaser" },
    pendingPermissions: [], openToolSince: null, archivedAt: null,
    createdAt: at, updatedAt: at, lastActivityAt: at, lastPromptAt: at, lastProgressAt: at, ...extra,
  };
}

/**
 * Review M1: lockUnusedWorktree re-reads the real runner home under the runner lock right before removal, so apply tests
 * must put each roster record there as runner jsonl too (an empty runner home hid H1). Returns the folded roster
 * (listRunnerAgentsSync), the same rows production reads. `bgHeld` adds a park-held event; `ts` stays the record's age.
 */
let rnSeq = 0;
function writeRunnerRoster(t, records) {
  const dir = join(process.env.VIBESQUAD_HOME, "runner", "agents");
  const files = [];
  for (const r of records) {
    const id = `rn-3484${String(++rnSeq).padStart(8, "0")}`;
    const at = Number.isFinite(Date.parse(r.lastActivityAt ?? "")) ? Date.parse(r.lastActivityAt) : Date.now(); // unknown age: newest (fail safe)
    const events = [
      { type: "created", provider: "claude", model: null, cwd: r.cwd, meta: { labels: r.labels ?? {} } },
      { type: "status", status: r.status },
      ...(r.bgHeld ? [{ type: "park-held" }] : []),
    ];
    const f = join(dir, `${id}.jsonl`);
    writeFileSync(f, events.map((e, seq) => JSON.stringify({ seq, ts: at, ...e })).join("\n") + "\n");
    files.push(f);
  }
  t.after(() => { for (const f of files) try { unlinkSync(f); } catch {} });
  return listRunnerAgentsSync({ requireComplete: true });
}

test("idea-3484 rule: idle finished worker drops out; running / lead / Buddy / young / unknown / mid-tool stay live", () => {
  const o = { now: NOW, idleMs: 6 * H };
  assert.equal(idleFinishedWorker(agent("w", "/x"), o), true, "idle worker, last turn 10h ago");
  assert.equal(idleFinishedWorker(agent("w", "/x", { status: "running" }), o), false, "running worker");
  assert.equal(idleFinishedWorker(agent("l", "/x", { role: "lead", profile: "Lead - Claude" }), o), false, "idle lead");
  assert.equal(idleFinishedWorker(agent("f", "/x", { role: "former-lead", profile: "lead" }), o), false, "former lead");
  assert.equal(idleFinishedWorker(agent("b", "/x", { role: "brainstorm", profile: "Brainstorm - Claude" }), o), false, "Buddy");
  assert.equal(idleFinishedWorker(agent("o", "/x", { profile: "Lead - Gemini" }), o), false, "worker label but Lead profile");
  assert.equal(idleFinishedWorker(agent("y", "/x", { ageMs: 5 * H }), o), false, "last turn 5h ago");
  assert.equal(idleFinishedWorker(agent("e", "/x", { ageMs: 6 * H }), o), true, "boundary: exactly N hours is idle");
  const unknown = agent("u", "/x", { lastActivityAt: null, lastPromptAt: undefined, lastProgressAt: "garbage", updatedAt: "", createdAt: null });
  assert.equal(idleFinishedWorker(unknown, o), false, "no readable activity time = live");
  assert.equal(idleFinishedWorker(agent("n", "/x", { labels: undefined }), o), false, "no role = live");
  assert.equal(idleFinishedWorker(agent("t", "/x", { openToolSince: iso(NOW - 9 * H) }), o), false, "open tool");
  assert.equal(idleFinishedWorker(agent("p", "/x", { pendingPermissions: [{ id: "x" }] }), o), false, "pending permission");
  assert.equal(idleFinishedWorker(agent("q", "/x", { pendingPermissions: undefined }), o), false, "unknown permissions = live");
  assert.equal(idleFinishedWorker(agent("c", "/x", { status: "closed", resumable: true }), o), false, "closed resumable");
  assert.equal(idleFinishedWorker(agent("z", "/x", { ageMs: -2 * H }), o), false, "future timestamp");
  const recentTouch = agent("r", "/x", { updatedAt: iso(NOW - 1 * H) });
  assert.equal(idleFinishedWorker(recentTouch, o), false, "newest activity time wins");
  // auto-archived worker inside its 24h follow-up hold: freed once its last turn is old enough; manual archive is not live anyway
  const auto = agent("a", "/x", { archivedAt: iso(NOW - 8 * H), labels: { role: "worker", profile: "Implement", "vs.auto-archived": "1" } });
  assert.equal(idleFinishedWorker(auto, o), true);
  assert.equal(idleFinishedWorker({ ...auto, archivedAt: iso(NOW - 1 * H) }, o), false, "archived 1h ago");
  assert.equal(idleFinishedWorker(agent("w", "/x"), { now: NOW, idleMs: null }), false, "rule off");
  assert.equal(idleFinishedWorker(agent("w", "/x"), { now: NOW, idleMs: NaN }), false, "bad config = rule off");
  assert.equal(idleFinishedWorker(null, o), false);
  assert.equal(idleFinishedWorker(agent("g", "/x", { bgHeld: true }), o), false, "review M2: background shell holds the park = live");
});

test("idea-3484 config: VS_SWEEP_IDLE_WORKER_HOURS default 6h, hours, 0/garbage = off", () => {
  assert.equal(SWEEP_IDLE_WORKER_MS, 6 * H);
  assert.equal(sweepIdleWorkerMs({}), 6 * H);
  assert.equal(sweepIdleWorkerMs({ VS_SWEEP_IDLE_WORKER_HOURS: " " }), 6 * H);
  assert.equal(sweepIdleWorkerMs({ VS_SWEEP_IDLE_WORKER_HOURS: "12" }), 12 * H);
  assert.equal(sweepIdleWorkerMs({ VS_SWEEP_IDLE_WORKER_HOURS: "0.5" }), 0.5 * H);
  assert.equal(sweepIdleWorkerMs({ VS_SWEEP_IDLE_WORKER_HOURS: "0" }), null);
  assert.equal(sweepIdleWorkerMs({ VS_SWEEP_IDLE_WORKER_HOURS: "off" }), null);
  assert.equal(sweepIdleWorkerMs({ VS_SWEEP_IDLE_WORKER_HOURS: "-3" }), null);
});

test("idea-3484 sweepLiveAgentCwds: per-agent filter, a second live holder of the same tree still holds it", () => {
  const o = { now: NOW, idleMs: 6 * H };
  const roster = [agent("old", "/wt/a"), agent("lead", "/wt/b", { role: "lead", profile: "lead" }), agent("old2", "/wt/c"), agent("busy", "/wt/c/sub", { status: "running" })];
  assert.deepEqual(liveAgentCwds(roster, { now: NOW }), ["/wt/a", "/wt/b", "/wt/c", "/wt/c/sub"]);
  assert.deepEqual(sweepLiveAgentCwds(roster, o), ["/wt/b", "/wt/c/sub"]);
  assert.deepEqual(sweepLiveAgentCwds(roster, { now: NOW, idleMs: null }), liveAgentCwds(roster, { now: NOW }), "rule off = liveAgentCwds");
  assert.deepEqual(sweepLiveAgentCwds(null, o), []);
  let clock = NOW;
  const refresh = throttledSweepLiveCwds(() => roster, { intervalMs: 0, clock: () => clock, idleMs: 6 * H });
  assert.deepEqual(refresh(), ["/wt/b", "/wt/c/sub"]);
  assert.equal(throttledSweepLiveCwds(() => [], { intervalMs: 0 })(), null, "empty roster = unknown");
  assert.equal(throttledSweepLiveCwds(() => { throw new Error("x"); }, { intervalMs: 0 })(), null, "unreadable = unknown");
});

test("idea-3484 auto-sweep backlog (apply): idle finished merged clean worker tree removed; running / lead / young / unknown-age / dirty / unmerged / live-process kept; branches survive", async (t) => {
  const { sanct, repo } = fixture(t, "vs-3484-");
  const now = Date.now();
  const mk = (b, { merged = true } = {}) => {
    const p = addWorktree(repo, sanct, b);
    commitFile(p, `${b}.txt`, b);
    if (merged) merge(repo, b);
    return p;
  };
  const wt = {
    idle: mk("u-idle"), running: mk("u-running"), lead: mk("u-lead"), young: mk("u-young"), unknown: mk("u-unknown"),
    dirty: mk("u-dirty"), unmerged: mk("u-unmerged", { merged: false }), proc: mk("u-proc"),
  };
  writeFile(wt.dirty, "edit.txt", "uncommitted\n");
  git(["add", "edit.txt"], wt.dirty);
  for (const p of Object.values(wt)) age(p);
  const roster = [
    agent("a-idle", wt.idle, { now }),
    agent("a-running", wt.running, { now, status: "running" }),
    agent("a-lead", wt.lead, { now, role: "lead", profile: "Lead - Claude" }),
    agent("a-young", wt.young, { now, ageMs: 1 * H }),
    agent("a-unknown", wt.unknown, { now, lastActivityAt: null, lastPromptAt: null, lastProgressAt: null, updatedAt: null }),
    agent("a-dirty", wt.dirty, { now }),
    agent("a-unmerged", wt.unmerged, { now }),
    agent("a-proc", wt.proc, { now }),
  ];
  const runner = writeRunnerRoster(t, roster);
  assert.equal(runner.length, roster.length, "runner fixture folded");
  let shell = null;
  if (process.platform === "linux") {
    const { spawn } = await import("node:child_process");
    shell = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: wt.proc, stdio: "ignore" });
    t.after(() => shell.kill());
    await new Promise((r) => setTimeout(r, 200));
  }
  // Snapshot and re-read both come from the runner home, as in production (unknown-age rides the synthetic snapshot).
  const snap = runner.map((a) => (a.cwd === wt.unknown ? roster.find((r) => r.cwd === wt.unknown) : a));
  const sweep = createWorktreeAutoSweep({ root: sanct, apply: true, idleMs: 6 * H, listAgents: async () => snap, readRoster: (o) => listRunnerAgentsSync(o), log: () => {} });
  const by = byBranch(await sweep.backlog());
  assert.equal(by["u-idle"].action, "removed", JSON.stringify(by["u-idle"]));
  assert.ok(!existsSync(wt.idle) && branchExists(repo, "u-idle"), "tree gone, branch kept");
  for (const b of ["u-running", "u-lead", "u-young", "u-unknown"]) assert.equal(by[b].reason, "live-cwd", `${b}: ${JSON.stringify(by[b])}`);
  assert.equal(by["u-dirty"].reason, "dirty");
  assert.equal(by["u-unmerged"].reason, "unmerged");
  if (shell) assert.equal(by["u-proc"].reason, "live-process", JSON.stringify(by["u-proc"]));
  for (const k of ["running", "lead", "young", "unknown", "dirty", "unmerged", ...(shell ? ["proc"] : [])]) assert.ok(existsSync(wt[k]), k);

  // rule off (VS_SWEEP_IDLE_WORKER_HOURS=0 -> idleMs null): the same idle worker holds its tree again
  const again = mk("u-idle2");
  age(again);
  const r2 = writeRunnerRoster(t, [agent("a-idle2", again, { now })]);
  const off = createWorktreeAutoSweep({ root: sanct, apply: true, idleMs: null, listAgents: async () => r2, readRoster: () => r2, log: () => {} });
  assert.equal(byBranch(await off.backlog())["u-idle2"].reason, "live-cwd");
});

test("idea-3484 auto-sweep: a worker that wakes between the snapshot and the removal keeps its tree (re-read uses the same rule)", async (t) => {
  const { sanct, repo } = fixture(t, "vs-3484b-");
  const now = Date.now();
  const p = addWorktree(repo, sanct, "u-wake");
  commitFile(p, "w.txt", "w");
  merge(repo, "u-wake");
  age(p);
  const snap = [agent("w", p, { now })];
  const woke = writeRunnerRoster(t, [agent("w", p, { now, status: "running", ageMs: 0 })]);
  const sweep = createWorktreeAutoSweep({ root: sanct, apply: true, idleMs: 6 * H, listAgents: async () => snap, readRoster: () => woke, log: () => {} });
  const r = byBranch(await sweep.backlog())["u-wake"];
  assert.equal(r.reason, "live-cwd", JSON.stringify(r));
  assert.ok(existsSync(p));
});

test("idea-3484 land-or-drop: kept unmerged + dirty trees by lane with ahead / age / owner; read-only", (t) => {
  const { sanct, repo } = fixture(t, "vs-3484c-");
  const now = Date.now();
  const un = addWorktree(repo, sanct, "u-un");
  commitFile(un, "a.txt", "a");
  commitFile(un, "b.txt", "b");
  const dirty = addWorktree(repo, sanct, "u-dirty");
  commitFile(dirty, "d.txt", "d");
  merge(repo, "u-dirty");
  writeFile(dirty, "d.txt", "changed\n");
  const orphan = addWorktree(repo, sanct, "u-orphan");
  commitFile(orphan, "o.txt", "o");
  const done = addWorktree(repo, sanct, "u-done");
  commitFile(done, "x.txt", "x");
  merge(repo, "u-done");
  for (const p of [un, dirty, orphan, done]) age(p);
  const roster = [
    agent("old-un", un, { now, ageMs: 50 * H }),
    { ...agent("new-un", un, { now, ageMs: 9 * H }), title: "Bug9 · fix", labels: { role: "worker", profile: "Implement", lane: "bug-chaser" } },
    { ...agent("d", dirty, { now }), archivedAt: new Date(now - 7 * H).toISOString(), labels: { role: "worker", lane: "desk" } },
  ];
  const report = sweepMergedWorktrees(repo, { targetRefs: ["refs/remotes/origin/master"], sanctuaryRoot: sanct, liveCwds: sweepLiveAgentCwds(roster, { now, idleMs: 6 * H }) });
  const rep = landOrDropReport(report, roster, { now });
  assert.equal(rep.total, 3, JSON.stringify(rep));
  const lanes = Object.fromEntries(rep.lanes.map((l) => [l.lane, l.items]));
  assert.deepEqual(Object.keys(lanes).sort(), ["?", "bug-chaser", "desk"]);
  const u = lanes["bug-chaser"][0];
  assert.equal(u.branch, "u-un");
  assert.equal(u.reason, "unmerged");
  assert.equal(u.ahead, 2);
  assert.equal(u.owner.id, "new-un", "newest holder is the owner");
  assert.ok(u.lastCommitAgeH >= 0);
  assert.equal(lanes.desk[0].reason, "dirty");
  assert.equal(lanes.desk[0].owner.status, "archived");
  assert.equal(lanes["?"][0].owner, null);
  assert.ok(!JSON.stringify(rep).includes("u-done"), "merged clean is not a keep");
  const md = formatLandOrDrop(rep);
  assert.match(md, /Land or drop: 3 kept/);
  assert.match(md, /## @bug-chaser \(1\)/);
  assert.match(md, /\| u-un \| unmerged \| 2 \|/);
  for (const p of [un, dirty, orphan, done]) assert.ok(existsSync(p), "report removes nothing");
  assert.equal(git(["status", "--porcelain"], dirty), "M d.txt");
  assert.deepEqual(landOrDropReport(null, null), { total: 0, lanes: [] });
});

test("idea-3484 review H1 repro: real runner jsonl, idle worker 10h, merged clean tree, auto-sweep apply -> removed", async (t) => {
  const { sanct, repo } = fixture(t, "vs-3484r-");
  const p = addWorktree(repo, sanct, "u-idle");
  commitFile(p, "b.txt", "b");
  merge(repo, "u-idle");
  age(p);
  const roster = writeRunnerRoster(t, [agent("w", p, { now: Date.now() })]);
  assert.equal(liveAgentCwds(roster).length, 1, "full live set still holds it (scratch, R1 retention)");
  assert.equal(sweepLiveAgentCwds(roster).length, 0);
  const sweep = createWorktreeAutoSweep({ root: sanct, apply: true, listAgents: async () => listRunnerAgentsSync({ requireComplete: true }), readRoster: (o) => listRunnerAgentsSync(o), log: () => {} });
  const r = byBranch(await sweep.backlog())["u-idle"];
  assert.equal(r.action, "removed", JSON.stringify(r));
  assert.ok(!existsSync(p) && branchExists(repo, "u-idle"));
});

test("idea-3484 review M2: idle worker with a background shell (park-held) keeps its tree on apply", async (t) => {
  const { sanct, repo } = fixture(t, "vs-3484g-");
  const p = addWorktree(repo, sanct, "u-bg");
  commitFile(p, "b.txt", "b");
  merge(repo, "u-bg");
  age(p);
  const roster = writeRunnerRoster(t, [agent("w", p, { now: Date.now(), bgHeld: true })]);
  assert.equal(roster[0].bgHeld, true, "fold carries bgHeld");
  const sweep = createWorktreeAutoSweep({ root: sanct, apply: true, idleMs: 6 * H, listAgents: async () => roster, readRoster: (o) => listRunnerAgentsSync(o), log: () => {} });
  const r = byBranch(await sweep.backlog())["u-bg"];
  assert.equal(r.reason, "live-cwd", JSON.stringify(r));
  assert.ok(existsSync(p));
});

test("idea-3484 review M2: owner sweep card apply probes worktreeInUse (live process keeps), then removes the idle worker's tree", { skip: process.platform !== "linux" && "needs /proc" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "vs-3484o-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const saved = { w: process.env.VIBESQUAD_WORKTREES_DIR, s: process.env.VIBESQUAD_SCRATCH_DIR };
  t.after(() => {
    for (const [k, v] of [["VIBESQUAD_WORKTREES_DIR", saved.w], ["VIBESQUAD_SCRATCH_DIR", saved.s]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const worktrees = join(root, "worktrees");
  process.env.VIBESQUAD_WORKTREES_DIR = worktrees;
  process.env.VIBESQUAD_SCRATCH_DIR = join(root, "scratch");
  const repo = join(root, "repo");
  initRepo(repo);
  mkdirSync(join(worktrees, "P"), { recursive: true });
  const p = join(worktrees, "P", "u-card");
  git(["worktree", "add", "-q", "-b", "u-card", p, "HEAD"], repo);
  commitFile(p, "c.txt", "c");
  git(["merge", "-q", "--ff-only", "u-card"], repo);
  age(p);
  writeRunnerRoster(t, [agent("w", p, { now: Date.now() })]);
  const readRoster = (o) => listRunnerAgentsSync(o);
  const preview = sweepOwnerProject({ project: "P", readRoster });
  const targets = preview.targets.filter((x) => x.path === p);
  assert.equal(targets.length, 1, JSON.stringify(preview));
  const { spawn } = await import("node:child_process");
  const shell = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: p, stdio: "ignore" });
  t.after(() => shell.kill());
  await new Promise((r) => setTimeout(r, 200));
  const held = sweepOwnerProject({ project: "P", approved: targets, readRoster });
  assert.deepEqual(held.outcomes.map(({ action, reason }) => [action, reason]), [["kept", "live-process"]]);
  assert.ok(existsSync(p));
  shell.kill();
  await new Promise((r) => shell.once("exit", r));
  const done = sweepOwnerProject({ project: "P", approved: targets, readRoster });
  assert.deepEqual(done.outcomes.map(({ path, action }) => [path, action]), [[p, "removed"]], JSON.stringify(done));
  assert.ok(!existsSync(p) && branchExists(repo, "u-card"));
});
