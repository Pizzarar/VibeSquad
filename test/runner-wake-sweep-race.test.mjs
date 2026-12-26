// idea-3484b (Bug172 H1/M1): the merged-worktree sweep may remove the tree of an idle parked worker (idle >= 6h). A send or
// resume that wakes that worker while removeSweptWorktree holds the worktree-run lock must never spawn the CLI into the tree
// being deleted: the wake is refused with 409 WORKTREE_CLEANUP_BUSY (the server retries it), and once the tree is gone with
// 410 `worktree removed`. A wake that lands first is seen by the sweep's roster re-read, which then keeps the tree.
import "./setup/hermetic.mjs";
import "./setup/worktree-runner.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Runner } from "../runner/runner.mjs";
import { createServer } from "../runner/server.mjs";
import { acquireWorktreeRunLock, WORKTREE_CLEANUP_BUSY } from "../runner/lock.mjs";
import { removeSweptWorktree, sweepLiveAgentCwds } from "../server/team-worktrees.mjs";

const H = 60 * 60_000;
const agentsDir = join(process.env.VIBESQUAD_HOME, "runner", "agents");
const sh = (args, cwd) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const realGit = (args, cwd) => sh(args, cwd);
const livePick = (agents, o) => sweepLiveAgentCwds(agents, { ...o, idleMs: 6 * H });

function repoWithWorktree(branch) {
  const root = mkdtempSync(join(tmpdir(), "vs-wake-race-"));
  const repo = join(root, "repo");
  mkdirSync(repo);
  sh(["init", "-q", "-b", "master"], repo);
  sh(["config", "user.email", "t@example.invalid"], repo);
  sh(["config", "user.name", "t"], repo);
  writeFileSync(join(repo, "README.md"), "base\n");
  sh(["add", "."], repo);
  sh(["commit", "-q", "-m", "init"], repo);
  const wt = join(root, "wt", branch);
  sh(["worktree", "add", "-q", "-b", branch, wt, "HEAD"], repo);
  return { repo, wt };
}

let seq = 0;
/** A parked worker whose last activity was 10h ago (idleFinishedWorker: its tree no longer holds the sweep). */
function parkedWorker(t, cwd, { session = false } = {}) {
  const id = `rn-3484b${String(++seq).padStart(7, "0")}`;
  const ts = Date.now() - 10 * H;
  const events = [
    { type: "created", provider: "claude", model: null, cwd, meta: { labels: { role: "worker", team: "vibesquad", lane: "bug-chaser" } } },
    { type: "status", status: "running" },
    ...(session ? [{ type: "session", sessionId: "sess-1" }] : []), // a session event: lost after a stuck resume, still resumable
    { type: "status", status: "idle" },
    { type: "parked", sessionId: "sess-1", systemPrompt: null },
    { type: "status", status: "parked" },
  ];
  const f = join(agentsDir, `${id}.jsonl`);
  writeFileSync(f, events.map((e, i) => JSON.stringify({ seq: i, ts, ...e })).join("\n") + "\n");
  t.after(() => { try { unlinkSync(f); } catch {} });
  return id;
}

function mkRunner(t, { hang = false } = {}) {
  const starts = [];
  const adapter = {
    canPark: true,
    start(o) {
      starts.push({ cwd: o.cwd, existed: existsSync(o.cwd) });
      return { send() {}, cancel() {}, kill() {}, ...(hang ? { ready: new Promise(() => {}) } : {}) }; // hang: the resume handshake never ends
    },
  };
  const runner = new Runner({ dir: agentsDir, worktreeRunLockDir: agentsDir, adapters: { claude: adapter }, parkGraceMs: 60_000 });
  t.after(() => runner.shutdown());
  return { runner, starts };
}

test("send mid-removal: refused 409 (no spawn), tree removed, then 410 worktree removed; never spawned into the tree", (t) => {
  const { repo, wt } = repoWithWorktree("u-race-send");
  const { runner, starts } = mkRunner(t);
  const id = parkedWorker(t, wt);
  let midErr = null;
  const git = (args, cwd) => {
    if (args.includes("worktree") && args.includes("move")) {
      // A send fires while the sweep holds the worktree-run lock, between its roster re-read and the atomic move-to-trash.
      try { runner.send(id, "wake up"); } catch (err) { midErr = err; }
    }
    return realGit(args, cwd);
  };
  const res = removeSweptWorktree(repo, wt, { git, livePick });
  assert.deepEqual(starts, [], "no CLI spawned while the tree was being removed");
  assert.equal(midErr?.status, 409, `mid-removal send refused busy: ${midErr?.message}`);
  assert.equal(midErr.message, WORKTREE_CLEANUP_BUSY);
  assert.deepEqual(res, { removed: true });
  assert.ok(!existsSync(wt));
  assert.ok(!runner.timeline(id).some((e) => e.type === "input"), "a refused wake logs no input");

  // The server's retry after the removal: 410, still parked, still nothing spawned.
  assert.throws(() => runner.send(id, "wake up"), (err) => err.status === 410 && err.message === `worktree removed: ${wt}`);
  assert.deepEqual(starts, []);
  assert.equal(runner.status(id).status, "parked");
  assert.equal(runner.timeline(id).at(-1).message, `worktree removed: ${wt}`, "refusal logged");
});

test("resume mid-removal: refused 409 (no spawn), then 410", async (t) => {
  const { repo, wt } = repoWithWorktree("u-race-resume");
  const { runner, starts } = mkRunner(t);
  const id = parkedWorker(t, wt);
  let midErr = null;
  const git = (args, cwd) => {
    if (args.includes("worktree") && args.includes("move")) {
      try { runner._resumeAgent(id); } catch (err) { midErr = err; } // resume() = budget check + this, synchronously
    }
    return realGit(args, cwd);
  };
  assert.deepEqual(removeSweptWorktree(repo, wt, { git, livePick }), { removed: true });
  assert.equal(midErr?.status, 409, String(midErr?.message));
  assert.deepEqual(starts, []);
  await assert.rejects(async () => runner.resume(id), (err) => err.status === 410);
  assert.deepEqual(starts, []);
});

test("wake before the sweep: the sweep's roster re-read sees it and keeps the tree", (t) => {
  const { repo, wt } = repoWithWorktree("u-race-first");
  const { runner, starts } = mkRunner(t);
  const id = parkedWorker(t, wt);
  // Without the wake the idle parked worker does not hold its tree (sanity check of the fixture).
  assert.deepEqual(livePick([{ id, cwd: wt, status: "idle", labels: { role: "worker" }, pendingPermissions: [], lastActivityAt: new Date(Date.now() - 10 * H).toISOString() }], { now: Date.now() }), []);
  runner.send(id, "wake up");
  assert.equal(starts.length, 1);
  const res = removeSweptWorktree(repo, wt, { git: realGit, livePick });
  assert.equal(res.removed, false);
  assert.match(res.reason, /^live-/);
  assert.ok(existsSync(wt));
});

test("POST /agents/:id/input to a parked worker whose tree was swept answers 410, not 202", async (t) => {
  const { repo, wt } = repoWithWorktree("u-race-http");
  const { runner, starts } = mkRunner(t);
  const id = parkedWorker(t, wt);
  assert.deepEqual(removeSweptWorktree(repo, wt, { git: realGit, livePick }), { removed: true });
  const server = createServer(runner, { token: "t" });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.close(); server.closeAllConnections?.(); });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/agents/${id}/input`, {
    method: "POST",
    headers: { authorization: "Bearer t", "content-type": "application/json" },
    body: JSON.stringify({ text: "wake up" }),
  });
  const body = await res.json();
  assert.equal(res.status, 410, JSON.stringify(body));
  assert.equal(body.error, `worktree removed: ${wt}`);
  assert.deepEqual(starts, []);
});

test("backend: a wake refused 409 WORKTREE_CLEANUP_BUSY is retried (input and resume); 410 and other 409s are not", async () => {
  const { RunnerBackend } = await import("../server/backend/runner-backend.mjs");
  const busy = () => Object.assign(new Error(WORKTREE_CLEANUP_BUSY), { status: 409 });
  const calls = [];
  let answers = [];
  const client = { async request(method, p) { calls.push(p); const a = answers.shift(); if (a instanceof Error) throw a; return typeof a === "function" ? a() : a; } };
  const backend = new RunnerBackend({ client, buildPrefix: async () => "" });
  answers = [busy(), busy(), { ok: true, queued: false }];
  assert.deepEqual(await backend.sendAgentPrompt("rn-aaaaaaaaaaaa", "hi"), { ok: true, queued: false });
  assert.equal(calls.filter((p) => p.endsWith("/input")).length, 3);
  calls.length = 0;
  answers = [Object.assign(new Error("worktree removed: /x"), { status: 410 })];
  await assert.rejects(() => backend.sendAgentPrompt("rn-aaaaaaaaaaaa", "hi"), (err) => err.status === 410);
  assert.equal(calls.length, 1, "410 is final");
  calls.length = 0;
  const closed = { agent: { id: "rn-aaaaaaaaaaaa", status: "closed", archivedAt: null } };
  backend.fetchAgent = async () => closed;
  answers = [busy(), { ok: true }];
  await backend.refreshAgent("rn-aaaaaaaaaaaa");
  assert.equal(calls.filter((p) => p.endsWith("/resume")).length, 2, "resume retried once past the busy lock");
  calls.length = 0;
  answers = [Object.assign(new Error("agent cannot be resumed"), { status: 409 })];
  assert.equal(await backend.refreshAgent("rn-aaaaaaaaaaaa"), closed.agent, "a not-resumable 409 is not retried");
  assert.equal(calls.length, 1);
});

// idea-3525 (Bug176 L1): unwedge's retry resumes through the same lock: a sweep mid-removal (409) or a swept tree (410)
// closes the stuck resume as lost with the reason, nothing spawned, never a throw out of unwedge.
async function wedged(t, branch) {
  const { repo, wt } = repoWithWorktree(branch);
  const { runner, starts } = mkRunner(t, { hang: true });
  const id = parkedWorker(t, wt, { session: true });
  assert.equal(await runner.resume(id), true);
  await new Promise((r) => setImmediate(r));
  const e = runner.live.get(id);
  assert.equal(e?.status, "starting", "fixture: the resume is stuck starting");
  return { repo, wt, runner, starts, id };
}

test("unwedge retry mid-removal: refused 409 busy, closed lost with the reason, nothing respawned", async (t) => {
  const { repo, wt, runner, starts, id } = await wedged(t, "u-race-unwedge409");
  let res = null;
  const git = (args, cwd) => {
    if (args.includes("worktree") && args.includes("move")) res = runner._unwedge(id, true, "stuck"); // unwedge() = budget check + this
    return realGit(args, cwd);
  };
  assert.deepEqual(removeSweptWorktree(repo, wt, { git, livePick: () => [] }), { removed: true });
  assert.equal(res?.action, "failed");
  assert.equal(starts.length, 1, "only the original stuck resume started");
  assert.equal(runner.status(id).status, "lost");
  const err = runner.timeline(id).filter((e) => e.type === "error").at(-1);
  assert.equal(err.message, `resume did not finish starting: stuck; ${WORKTREE_CLEANUP_BUSY}`);
});

test("unwedge retry on a swept tree: 410, closed lost with the reason, nothing respawned", async (t) => {
  const { repo, wt, runner, starts, id } = await wedged(t, "u-race-unwedge410");
  assert.deepEqual(removeSweptWorktree(repo, wt, { git: realGit, livePick: () => [] }), { removed: true });
  const res = await runner.unwedge(id, { retry: true, reason: "stuck" });
  assert.equal(res.action, "failed");
  assert.equal(starts.length, 1);
  assert.equal(runner.status(id).status, "lost");
  assert.ok(runner.timeline(id).some((e) => e.type === "error" && e.message === `resume did not finish starting: stuck; worktree removed: ${wt}`));
});

test("backend: refreshAgent whose busy retry runs out throws 503 WORKTREE_CLEANUP_BUSY, never the closed agent", async () => {
  const { RunnerBackend } = await import("../server/backend/runner-backend.mjs");
  let resumes = 0;
  const client = { async request(method, p) { if (p.endsWith("/resume")) { resumes++; throw Object.assign(new Error(WORKTREE_CLEANUP_BUSY), { status: 409 }); } return {}; } };
  const backend = new RunnerBackend({ client, buildPrefix: async () => "" });
  backend.busyRetryMs = 300;
  backend.fetchAgent = async () => ({ agent: { id: "rn-aaaaaaaaaaaa", status: "closed", archivedAt: null } });
  await assert.rejects(() => backend.refreshAgent("rn-aaaaaaaaaaaa"), (err) => err.status === 503 && err.code === "WORKTREE_CLEANUP_BUSY" && err.message === WORKTREE_CLEANUP_BUSY);
  assert.ok(resumes >= 2, `retried before giving up (${resumes})`);
});

test("idea-2785 M2: wake in post-move/pre-finish window returns 409 (no 410 logged), restore retakes lock, and wake succeeds after restore", (t) => {
  const { repo, wt } = repoWithWorktree("u-race-post-move");
  const { runner, starts } = mkRunner(t);
  const id = parkedWorker(t, wt);
  mkdirSync(join(wt, "dist"), { recursive: true });
  writeFileSync(join(wt, "dist", "out.js"), "x");

  let sendErr = null;
  let resumeErr = null;
  let unarchiveErr = null;
  let lockHeldOnRestore = null;
  let moveCalls = 0;

  const git = (args, cwd) => {
    if (args.includes("worktree") && args.includes("move")) {
      moveCalls++;
      if (moveCalls === 2) {
        // Restore move: the worktree-run lock must be held again.
        const tryLock = acquireWorktreeRunLock(agentsDir);
        lockHeldOnRestore = tryLock === null;
        tryLock?.();
      }
    }
    return realGit(args, cwd);
  };

  const res = removeSweptWorktree(repo, wt, {
    git,
    livePick,
    buildOutput: ["dist/"],
    onListed: () => {
      // Post-move, lock already released, tree sits at sibling .vs-trash-<unit>-<pid>-<ts>.
      try { runner.send(id, "wake mid-delete"); } catch (err) { sendErr = err; }
      try { runner._resumeAgent(id); } catch (err) { resumeErr = err; }
      try { runner.unarchive(id); } catch (err) { unarchiveErr = err; }
      throw Object.assign(new Error("simulated build-output failure"), { code: "EACCES" });
    },
  });

  assert.equal(res.removed, false);
  assert.match(res.reason, /build output not removed/);
  assert.equal(sendErr?.status, 409, `post-move send should be retryable 409, got ${sendErr?.status}: ${sendErr?.message}`);
  assert.equal(sendErr.message, WORKTREE_CLEANUP_BUSY);
  assert.equal(resumeErr?.status, 409, `post-move resume should be retryable 409, got ${resumeErr?.status}: ${resumeErr?.message}`);
  assert.equal(unarchiveErr?.status, 409, `post-move unarchive should be retryable 409, got ${unarchiveErr?.status}: ${unarchiveErr?.message}`);
  assert.equal(lockHeldOnRestore, true, "restoreIfMoved must retake the worktree-run lock");
  assert.ok(existsSync(wt), "worktree restored after failure");
  assert.deepEqual(starts, [], "nothing spawned while in trash");
  assert.ok(
    !runner.timeline(id).some((e) => e.type === "error" && /worktree removed/.test(e.message)),
    "post-move 409 must never write a permanent 410 'worktree removed' error to the agent log",
  );

  // After restore, waking the agent succeeds normally.
  runner.send(id, "wake after restore");
  assert.equal(starts.length, 1);
  assert.equal(starts[0].existed, true);
});

test("Solid411 M1: dead-process orphan trash dir does not wedge runner wakes on 409 forever", (t) => {
  const { repo, wt } = repoWithWorktree("u-race-orphan-trash");
  const { runner, starts } = mkRunner(t);
  const id = parkedWorker(t, wt);
  // Remove the real worktree so cwd is gone, then leave a sibling trash dir from a dead PID (99999999).
  assert.deepEqual(removeSweptWorktree(repo, wt, { git: realGit, livePick }), { removed: true });
  const orphanTrash = join(wt, "..", `.vs-trash-u-race-orphan-trash-99999999-${Date.now() - 60_000}`);
  mkdirSync(orphanTrash, { recursive: true });

  // Dead-process orphan trash must NOT return 409 WORKTREE_CLEANUP_BUSY; runner returns 410 cleanly.
  assert.throws(() => runner.unarchive(id), (err) => err.status === 410 && /worktree swept/.test(err.message));
  assert.throws(() => runner.send(id, "wake orphan"), (err) => err.status === 410 && err.message === `worktree removed: ${wt}`);
  assert.deepEqual(starts, []);

  // Contrast: a live cleanup (this process's PID, recent timestamp) still returns retryable 409.
  const liveTrash = join(wt, "..", `.vs-trash-u-race-orphan-trash-${process.pid}-${Date.now()}`);
  mkdirSync(liveTrash, { recursive: true });
  assert.throws(() => runner.unarchive(id), (err) => err.status === 409 && err.message === WORKTREE_CLEANUP_BUSY);
  assert.throws(() => runner.send(id, "wake live"), (err) => err.status === 409 && err.message === WORKTREE_CLEANUP_BUSY);
});
