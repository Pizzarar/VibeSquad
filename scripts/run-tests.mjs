// `npm test` entry: full-suite and larger runs share one machine-wide slot so parallel suites do not flood the box, while
// small targeted runs (1..SMALL_MAX_FILES explicit test files, no globs/dirs/flags; classifyTestRun) use a separate bounded
// small lane (SMALL_SLOT_MAX=2 concurrent slots, SMALL_CONCURRENCY=2 each) without blocking behind full suites or touching the
// shared last-run record. Full-suite concurrency lowers while small slots are busy (computeTestConcurrency).
//   Full/large slot: <lockdir>/vibesquad-npm-test.lock {pid, agentId, startedAt, full, files}
//   Small lane:      <lockdir>/vibesquad-npm-test-small-<i>.lock {pid, agentId, startedAt, full:false, lane:"small", slotIndex, files}
// A dead owner or a lock older than 2h is stale and taken over (a dead full-slot run gets a {died:true} record). On exit a
// full/large run writes <lockdir>/vibesquad-npm-test-last.json with the counts and failing files; small-lane runs never touch it.
// Files and fields: scripts/suite-lock.mjs.
//   npm test                     refuse (exit 1) if another full/large suite holds the slot
//   npm test -- --queue [files]  wait FIFO for the full or small-lane slot, printing the queue position
// While a `vs restart` waits on a coordinated drain (idea-197, the D2 window in server/restart-coord.mjs) a full run is
// refused, and a queued full run leaves the queue; targeted runs (file args) still go. Owner override, logged:
//   npm test -- --ignore-drain   (or VIBESQUAD_IGNORE_DRAIN=1), the owner's shell only
// Other args are forwarded as test files (default: DEFAULT_SUITE_GLOBS — test/*.test.mjs, server/hooks/*.test.ts).
// idea-577: if the shell that launched this run dies (TaskStop kills the shell only), the run is orphaned but its pid stays live,
// so nothing would ever take the slot over. scripts/orphan-guard.mjs notices; a queued run leaves the queue, a holder kills its
// test process tree and releases its slot (full-slot runs also write a last record with orphaned:true), then exits 1.
// Off with VS_TEST_ORPHAN_GUARD=0.
import { spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { checkDrainGuard, DRAIN_OVERRIDE_FLAG, drainOverrideRequested } from "../server/restart-coord.mjs";
import { suiteStartBlocker } from "../server/restart-request.mjs";
import { checkTestTmp, childEnv, sweepTestScratch, testTmpdirEnv, testTmpdirOverride } from "./test-child-env.mjs";
import { startWatchdog, DEFAULT_FILE_IDLE_MS } from "./test-watchdog.mjs";
import { cancelSlot, classifyTestRun, computeTestConcurrency, finishSlot, slotHolder, SMALL_SLOT_MAX, smallSlotHolders, suitePaths, tryAcquireSlot, tryAcquireSmallSlot, waitForSlot, waitForSmallSlot } from "./suite-lock.mjs";
import { DEFAULT_SUITE_GLOBS } from "./suite-globs.mjs";
import { ensureTestLockDir } from "../cli/fifo-queue.mjs";
import { readLock } from "../runner/lock.mjs";
import { killTree, startOrphanGuard } from "./orphan-guard.mjs";
import { dropGuardFindings } from "./test-drop-guard.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
// Forge 11-23: runner shells export TMPDIR=~/.vibesquad/tmp, and temp homes under ~/.vibesquad trip the real-home guard. Move it
// to the OS temp, matching what childEnv() gives the children. The suite lock does not follow TMPDIR: suitePaths() uses the fixed
// machine-wide testLockDir() (cli/fifo-queue.mjs), so every caller shares one slot and one last-run record.
// idea-1209: VS_TEST_TMPDIR=<dir> overrides the temp (refused inside ~/.vibesquad, same Forge constraint).
const tmpOverride = testTmpdirOverride();
if (tmpOverride.error) {
  console.error(`npm test: ${tmpOverride.error}`);
  process.exit(1);
}
Object.assign(process.env, testTmpdirEnv());
sweepTestScratch(); // idea-977: stale per-process test scratch dirs from killed runs (hermetic.mjs removes its own on exit)
// idea-1209: fail fast (one line, exit 1) when the temp dir is full, over quota or unwritable, instead of dying with EDQUOT later.
const tmpCheck = checkTestTmp(os.tmpdir());
if (!tmpCheck.ok) {
  console.error(tmpCheck.error);
  process.exit(1);
}
const paths = suitePaths();
try {
  ensureTestLockDir(paths.dir); // fails closed on a symlink, a foreign owner or open permissions (cli/fifo-queue.mjs)
} catch (e) {
  console.error(`npm test: ${e.message}`);
  process.exit(1);
}
const args = process.argv.slice(2);
const queue = args.includes("--queue");
const ignoreDrain = drainOverrideRequested(args);
const files = args.filter((a) => a !== "--queue" && a !== DRAIN_OVERRIDE_FLAG);
// Recorded in the lock and the last-run record: only a full run (no file args) can satisfy a watch set's suite item.
// idea-3534: small targeted runs (1..SMALL_MAX_FILES explicit test files, no globs/dirs/flags) use their own bounded lane
// so workers do not wait behind full suites on the single suite FIFO slot.
const run = { ...classifyTestRun(files, { root }), files };
const who = (h) => `pid ${h?.pid}${h?.agentId ? `, agent ${h.agentId}` : ""}`;
const formatHolders = (hs) => hs.map(who).join("; ");

// idea-197: a full suite started while a restart waits on a coordinated drain is the background work the asked leads were
// told to hold. Refuse it rather than wait: a queued waiter is itself held work the restart would wait on.
// The owner's --ignore-drain / VIBESQUAD_IGNORE_DRAIN=1 goes ahead and logs one restart-feedback line (checkDrainGuard).
const DRAIN_POLL_MS = 2000;
const vsHome = process.env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad");
let drainOverridden = false;
function drainRefusal(action) {
  if (!run.full || drainOverridden) return null;
  const g = checkDrainGuard(action, { vsHome, active: suiteStartBlocker(vsHome), override: ignoreDrain, hint: "Targeted runs (npm test -- <files>) still go." });
  if (!g.ok) return g.message;
  if (g.overridden) { drainOverridden = true; console.error(g.note); } // logged once per run
  return null;
}
const refusal = drainRefusal(queue ? "npm test -- --queue" : "npm test");
if (refusal) {
  console.error(refusal);
  process.exit(1);
}

let slot = null;
let child = null;
let watchdog = null;
// idea-577: started before the queue wait so an orphaned waiter leaves the line too. Cheap: one listing at start, kill(0) on a
// few pids every few seconds, a filtered listing every 30s.
const orphanGuard = process.env.VS_TEST_ORPHAN_GUARD === "0" ? null : startOrphanGuard({ onOrphan: orphaned });
function orphaned(reason) {
  // The launcher's pipes may be gone with it: a write error must not throw before the slot is released.
  for (const s of [process.stdout, process.stderr]) s.on("error", () => {});
  const say = (m) => { try { console.error(m); } catch {} };
  if (child && watchdog) {
    say(`npm test: the shell that launched this run is gone (${reason}); killing the test process tree and releasing the suite slot.`);
    const pids = killTree(child.pid, { rootStart: childSpawnedAt });
    say(`npm test: killed ${pids.length} process(es); exiting 1.`);
    finish(null, null, { orphaned: true, orphanReason: reason });
  } else {
    say(`npm test: the shell that launched this run is gone (${reason}); leaving the suite queue and exiting 1.`);
  }
  process.exit(1); // a queued waiter leaves the queue in its exit handler (slot is still null)
}
if (queue) {
  let leave = () => {};
  const quit = () => { leave(); process.exit(130); };
  process.on("SIGINT", quit);
  process.on("SIGTERM", quit);
  process.on("exit", () => { if (!slot) leave(); });
  // A drain that starts while we wait: leave the queue (the exit handler above) instead of taking the slot after it.
  const drainTimer = setInterval(() => {
    const r = drainRefusal("npm test -- --queue (left the queue)");
    if (r) { console.error(r); process.exit(1); }
  }, DRAIN_POLL_MS);
  slot = run.small
    ? await waitForSmallSlot(paths, {
      files: run.files,
      onJoin: (t) => { leave = t.leave; },
      onWait: ({ position, waiting, holders, max }) =>
        console.error(`npm test queued (small lane): #${position} of ${waiting} waiting for a small-run slot (${holders.length}/${max} busy${holders.length ? `: ${formatHolders(holders)}` : ""}).`),
      onSteal: (old, reason, idx) => console.error(`npm test: reclaimed small-run slot ${idx} from ${reason} holder (${who(old)}).`),
    })
    : await waitForSlot(paths, {
      ...run,
      onJoin: (t) => { leave = t.leave; },
      onWait: ({ position, waiting, holder }) =>
        console.error(`npm test queued: #${position} of ${waiting} waiting for the suite slot${holder ? ` (held by ${who(holder)})` : ""}.`),
    });
  clearInterval(drainTimer);
  process.off("SIGINT", quit);
  process.off("SIGTERM", quit);
} else if (run.small) {
  slot = tryAcquireSmallSlot(paths, {
    files: run.files,
    onSteal: (old, reason, idx) => console.error(`npm test: reclaimed small-run slot ${idx} from ${reason} holder (${who(old)}).`),
  });
  if (!slot) {
    const holders = smallSlotHolders(paths).filter((h) => h.fresh);
    console.error(`npm test refused: all ${SMALL_SLOT_MAX} small-run slots are busy${holders.length ? ` (${formatHolders(holders)})` : ""}. Wait for one with npm test -- --queue ${run.files.join(" ")}.`);
    process.exit(1);
  }
} else {
  slot = tryAcquireSlot(paths, run);
  if (!slot) {
    const holder = slotHolder(paths);
    const lockFile = readLock(paths.lock) || !paths.legacyLock ? paths.lock : paths.legacyLock; // an old-code holder (idea-1644 cutover)
    console.error(`npm test refused: another suite is running (${who(holder)}, lock ${lockFile}). Only one suite at a time; ask the lead for the slot, or wait for it with npm test -- --queue.`);
    process.exit(1);
  }
}

// Publish our claim before the last guard read. Either the runtime sees
// this holder before stopping or we see its restart lock before spawning.
const lateRefusal = drainRefusal(queue ? "npm test -- --queue" : "npm test");
if (lateRefusal) {
  cancelSlot(paths, slot);
  console.error(lateRefusal);
  process.exit(1);
}

// Pin the human reporter to spec: Node's default is spec on a TTY (and on every stream from Node 23) but tap on a non-TTY
// under Node 22, which made the output (and tests matching `ℹ pass N`) differ by Node version. Node composes a separate
// pipeline on the shared TestsStream for each reporter. A third pipeline exceeds its default end-listener limit in Node 22,
// so one silent reporter writes both the watchdog progress and the final summary.
const reporter = "spec";
const summaryFile = path.join(paths.dir, `vibesquad-npm-test-summary-${process.pid}.json`);
const progressFile = path.join(paths.dir, `vibesquad-npm-test-progress-${process.pid}.jsonl`);
const progressReporter = pathToFileURL(path.join(root, "scripts", "test-progress-reporter.mjs"));
progressReporter.searchParams.set("summary", summaryFile);
const fileIdleMs = Number(process.env.VS_TEST_FILE_TIMEOUT_MS) || DEFAULT_FILE_IDLE_MS;
// idea-412: node --test defaults to availableParallelism()-1 files at once (19 on a 20-CPU box). Each file spawns servers, CLIs and
// browsers, so the full suite ran load-only timeouts (sec-s4 S4-5, identity-v2 #3, file-lock-async, verdict-gate) that pass solo.
// Measured on 150 files + those 4: concurrency 19 = identity-v2 #3 27.5s, file-lock M1 15.4s, total 113s; concurrency 8 = 12.4s, 7.8s, 97s.
// Cap at 8 (VS_TEST_CONCURRENCY overrides).
function testConcurrency(env = process.env, cpus = os.availableParallelism?.() ?? os.cpus().length) {
  const busySmallSlots = run.small ? 0 : smallSlotHolders(paths).filter((h) => h.fresh).length;
  return computeTestConcurrency({ env, cpus, small: run.small, busySmallSlots });
}
const childSpawnedAt = Date.now(); // lower bound for the child's start time (orphan killTree fallback)
child = spawn(
  process.execPath,
  [
    "--test",
    `--test-concurrency=${testConcurrency()}`,
    "--import", "./test/setup/hermetic.mjs",
    `--test-reporter=${reporter}`, "--test-reporter-destination=stdout",
    `--test-reporter=${progressReporter.href}`, `--test-reporter-destination=${progressFile}`,
    ...(files.length ? files : DEFAULT_SUITE_GLOBS),
  ],
  // The live runtime (VIBESQUAD_RUNTIME_DIR in agent shells) must never reach test children; hermetic.mjs then sets a temp one.
  { cwd: root, stdio: "inherit", env: childEnv(process.env) },
);

// idea-309: one wedged file must not hold the slot forever. A file with a test running and no test event for
// VS_TEST_FILE_TIMEOUT_MS (default 15 min) is named on stderr, its process tree (incl. a headless browser) is killed, and node --test fails it.
watchdog = startWatchdog({ progressFile, rootPid: child.pid, idleMs: fileIdleMs, pollMs: Math.min(5000, Math.max(250, fileIdleMs / 4)), root });

let finished = false;
function finish(exitCode, signal, extra = {}) {
  if (finished) return exitCode;
  finished = true;
  orphanGuard?.stop();
  let summary = {};
  try { summary = JSON.parse(readFileSync(summaryFile, "utf8")); } catch {} // killed before the summary: counts stay null
  watchdog.stop();
  rmSync(summaryFile, { force: true });
  rmSync(progressFile, { force: true });
  const rel = (f) => path.relative(root, f).split(path.sep).join("/");
  // idea-3462: a file that stopped partway (tests queued but never ended) or hit late async activity after its tests ended is a FAIL
  // even when node exits 0; name it loudly. See scripts/test-summary-reporter.mjs.
  const guard = dropGuardFindings(summary, rel);
  const guardedExit = guard.files.length && !exitCode && !signal ? 1 : exitCode;
  for (const m of guard.messages) { try { console.error(m); } catch {} }
  const failingFiles = [...new Set([...(summary.failingFiles ?? []).map(rel), ...watchdog.killed.map(rel), ...guard.files])];
  exitCode = guardedExit;
  if (guard.dropped.length) extra = { ...extra, droppedFiles: guard.dropped };
  // A non-zero exit with no counted failure (missing file, bad flag, killed mid-run) is still a FAIL: readers treat
  // fail > 0 as the failure signal, so a null or 0 here would read as a pass.
  const failedRun = exitCode !== 0 || !!signal;
  const incomplete = failedRun && !(summary.fail > 0);
  const fail = incomplete ? Math.max(Number(summary.fail) || 0, 1) : summary.fail;
  // idea-2657: say it on stderr too, so a printed "fail 0" is not the last word on a run that exited non-zero.
  if (incomplete && !extra.orphaned) { try { console.error(`npm test: FAILED: ${signal ? `killed by ${signal}` : `exit code ${exitCode}`} with ${summary.fail ?? 0} counted test failures (the file list or run did not complete); recorded as fail ${fail}.`); } catch {} }
  finishSlot(paths, slot, { ...summary, fail, failingFiles, exitCode: exitCode ?? null, signal: signal ?? null, ...(incomplete ? { incomplete: true } : {}), ...extra });
  return exitCode;
}
child.on("exit", (code, sig) => { const eff = finish(code, sig); process.exit(eff ?? (sig ? 1 : 0)); });
for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => { child.kill(s); });
// idea-3469 L2: a drop-guard promotion made here (exit 0 -> 1) must reach the real exit code, not just the last-run record.
process.on("exit", (code) => { const eff = finish(code, null); if (eff != null && eff !== code) process.exitCode = eff; });
