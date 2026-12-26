// TS2 One Chat Try/Ship (docs/PLAN_ONE_CHAT_TRY_SHIP.md): serve a BRANCH build on its own 127.0.0.1 port without touching the
// live runtime (no restart, no drain, nothing under ~/.vibesquad/runtime).
// Reuses: managed scratch (createLocalScratch, assertManagedScratchPath), registerVersion (playable-versions.mjs) for the
// registry, and the same `vite build` as `npm run build` (dist only; the live-runtime step sync-runtime is never run).
// State: <vibesquadHome>/branch-previews/<project>/<slug>.json { pid, port, url, sha, branch, versionId, scratch, startedAt }.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants as FS, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve, sep } from "node:path";
import { SCRATCH_KEEP_MARKER, assertManagedScratchPath, createLocalScratch, resolveManagedScratchRoot, scratchNameOf } from "./managed-scratch.mjs";
import { COMMITMENT_ERROR_CODES, CommitmentError, commitmentLedgerPath, demoteStalePreviewCommitments, getCommitment, rollbackPreviewRefreshCommitments, shasMatch } from "./commitments.mjs";
import { pinFile, previewSlug, readJson, readPreview, stateDir, stateFile } from "./preview-read.mjs";
import { withFileLock } from "./file-lock.mjs";
import { PreviewError, checkRef, runGrouped, scrubbedEnv } from "./preview-safe.mjs";
import { buildGodotWeb, inspectGodotRef, isGodotMainline } from "./try-godot.mjs";
import { resolvedSince } from "./preview-hits.mjs";
import {
  getJudgingSession,
  getVersion,
  pinJudgingSessionGuarded,
  pruneVersion,
  registerVersion,
  restoreJudgingPinIfMatch,
  rollbackVersionRegistration,
  clearVersionLaunch,
  updateVersionLaunch,
} from "./playable-versions.mjs";
import { storePath } from "./playable-store.mjs";
import { upsertProposal } from "./proposals.mjs";
import { underTestRunner } from "./test-guard.mjs";
import { vibesquadHome } from "./teams-file.mjs";
import {
  cancelDeferredScratchCleanup,
  guardScratchWorktreeRemoval,
  pruneWorktreeEntry,
  scheduleDeferredScratchCleanup,
} from "./team-worktrees.mjs";

const SERVE = new URL("./branch-preview-serve.mjs", import.meta.url).pathname;
export { PreviewError, checkRef, previewSlug, readPreview };

const projectBuildHooks = new Map();
const activeBuilds = new Map();
const buildKey = (project, ref) => `${hookKey(project)}:${ref}`;

/** Find direct child process groups spawned by this server whose cwd is inside `scratchReal`. */
function findOwnedBuildGroups(scratchReal) {
  if (process.platform !== "linux" || !scratchReal) return [];
  const found = [];
  let entries;
  try { entries = readdirSync("/proc"); } catch { return []; }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) continue;
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const end = stat.lastIndexOf(")");
      if (end < 0) continue;
      const fields = stat.slice(end + 2).split(" ");
      const ppid = Number(fields[1]);
      const pgrp = Number(fields[2]);
      if (ppid !== process.pid || pgrp !== pid) continue;
      const cwd = readlinkSync(`/proc/${pid}/cwd`);
      if (cwd === scratchReal || cwd.startsWith(scratchReal + sep)) found.push(pid);
    } catch { /* process exited or unreadable */ }
  }
  return found;
}

/** Abort an in-flight preview build and kill any verified direct-child process groups working in its scratch dir. */
export function cancelActivePreviewBuild(project, ref) {
  checkRef(ref);
  const entry = activeBuilds.get(buildKey(project, ref));
  if (!entry) return { cancelled: false, killedGroups: 0 };
  entry.cancelled = true;
  entry.controller.abort();
  let killedGroups = 0;
  for (const pid of findOwnedBuildGroups(entry.scratchReal)) {
    try {
      process.kill(-pid, "SIGKILL");
      killedGroups += 1;
    } catch { /* already gone */ }
  }
  return { cancelled: true, killedGroups };
}
const hookKey = (project) => scratchNameOf(project, "project").toLowerCase();
const insideReal = (root, p) => {
  try {
    const r = realpathSync(root), q = realpathSync(p);
    return q === r || q.startsWith(r + sep);
  } catch { return false; }
};

function validateBuildHook(hook) {
  if (typeof hook === "function") return hook;
  if (hook && typeof hook === "object" && !Array.isArray(hook) && Array.isArray(hook.argv)) {
    const { argv, distDir, timeoutMs } = hook;
    if (argv.length < 1 || argv.length > 32 || !argv.every((a) => typeof a === "string" && a.length > 0 && a.length <= 500 && !a.includes("\0"))) {
      throw new PreviewError("BAD_BUILD_HOOK", "build hook argv must be 1-32 non-empty strings");
    }
    if (distDir !== undefined && distDir !== null && (typeof distDir !== "string" || !distDir.trim() || distDir.includes("\0"))) {
      throw new PreviewError("BAD_BUILD_HOOK", "build hook distDir must be a non-empty string");
    }
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      throw new PreviewError("BAD_BUILD_HOOK", "build hook timeoutMs must be a positive number");
    }
    return { argv: [...argv], ...(distDir ? { distDir } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
  }
  throw new PreviewError("BAD_BUILD_HOOK", "build hook must be a function or { argv, distDir?, timeoutMs? }");
}

/** Register a per-project build hook for startPreview (default stays this repo's vite build). Returns an unregister fn. */
export function registerPreviewBuildHook(project, hook) {
  const key = hookKey(project);
  const clean = validateBuildHook(hook);
  projectBuildHooks.set(key, clean);
  return () => { if (projectBuildHooks.get(key) === clean) projectBuildHooks.delete(key); };
}

export function unregisterPreviewBuildHook(project) {
  return projectBuildHooks.delete(hookKey(project));
}

export function getPreviewBuildHook(project) {
  return projectBuildHooks.get(hookKey(project)) ?? null;
}

function resolveBuildHook({ project, build, buildHooks }) {
  if (build !== undefined) return validateBuildHook(build);
  if (buildHooks instanceof Map) {
    const direct = buildHooks.get(project) ?? buildHooks.get(hookKey(project));
    if (direct !== undefined) return validateBuildHook(direct);
  } else if (buildHooks && typeof buildHooks === "object") {
    const direct = Object.hasOwn(buildHooks, project) ? buildHooks[project] : (Object.hasOwn(buildHooks, hookKey(project)) ? buildHooks[hookKey(project)] : undefined);
    if (direct !== undefined) return validateBuildHook(direct);
  }
  return getPreviewBuildHook(project) ?? defaultBuild;
}

async function runBuildHook(hook, cwd, ctx) {
  if (typeof hook === "function") return await hook(cwd, ctx);
  const r = await runGrouped(hook.argv, { cwd, env: ctx.env, timeoutMs: hook.timeoutMs ?? 10 * 60_000 });
  if (r.code !== 0) throw new PreviewError("BUILD_FAILED", r.timedOut ? "preview build timed out" : `preview build failed (exit ${r.code})`);
  return hook.distDir ?? null;
}

const serveCfgFile = (project, ref, home) => stateFile(project, ref, home).replace(/\.json$/, ".serve.json");
// The pin lives in its OWN file: stop removes the running record, never the pin; only --refresh rewrites it.

/** Backfill instance identity on running previews persisted before previewId was introduced. */
function previewIdIfRunning(rec, home) {
  if (!rec) return rec;
  const file = stateFile(rec.project, rec.ref, home);
  const stored = readJson(file);
  if (!stored) return rec;
  if (typeof stored.previewId === "string" && stored.previewId.trim()) {
    return rec.previewId === stored.previewId ? rec : { ...rec, previewId: stored.previewId };
  }
  const previewId = typeof rec.previewId === "string" && rec.previewId.trim()
    ? rec.previewId
    : randomBytes(8).toString("hex");
  writeFileSync(file, JSON.stringify({ ...stored, previewId }, null, 2));
  return { ...rec, previewId };
}

export function freePort() {
  return new Promise((ok, no) => {
    const s = createServer();
    s.once("error", no);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); });
  });
}

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

/**
 * Is `rec.pid` still OUR preview server (not a recycled pid)? Linux: /proc/<pid>/cmdline must carry the serve script, the
 * recorded port and the recorded serve-config path. Elsewhere: `ps -o command=` must show the same. Unknown = false (never signal).
 */
export function isOurPreview(rec) {
  if (!rec || !Number.isInteger(rec.pid) || rec.pid <= 1 || !alive(rec.pid)) return false;
  let cmd = null;
  try { cmd = readFileSync(`/proc/${rec.pid}/cmdline`, "utf8").split("\0").join(" "); } catch { /* not Linux */ }
  if (cmd === null) { try { cmd = execFileSync("ps", ["-p", String(rec.pid), "-o", "command="], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); } catch { return false; } }
  return cmd.includes("branch-preview-serve.mjs") && cmd.includes(` ${rec.port} `) && Boolean(rec.cfg) && cmd.includes(rec.cfg);
}

/** Every started preview. A record that cannot be read (cut short, or no ref) is left on disk and skipped. */
export function listPreviews(project, { home } = {}) {
  const dir = stateDir(project, home);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json") && !/\.(serve|pin)\.json$/.test(f)).map((f) => readJson(join(dir, f)))
    .filter((p) => typeof p?.ref === "string" && p.ref.trim())
    .map((p) => ({ ...p, running: isOurPreview(p) }));
}

const tipOf = (repoRoot, ref) => {
  try { return git(repoRoot, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`); } catch { throw new PreviewError("BAD_REF", `unknown ref: ${ref}`); }
};

/**
 * Badge numbers for a pinned preview: `behind` = commits on the branch tip not in the pinned build (rev-list pinned..tip),
 * `resolved` = hits for this ref resolved on a newer commit than the pin. Never changes the pin.
 */
export function previewBadge({ project, ref, repoRoot, pinnedSha, home }) {
  let tip = null, behind = null;
  try {
    tip = tipOf(repoRoot, ref);
    behind = Number(git(repoRoot, "rev-list", "--count", `${pinnedSha}..${tip}`));
  } catch { /* ref gone: badge shows unknown */ }
  return { ref, pinnedSha, tipSha: tip, behind, resolved: resolvedSince(project, ref, pinnedSha, { home, repoRoot, tip }) };
}

/** What a build is called on screen: its last commit's subject without the type prefix and lane tag. */
export function plainSubject(subject) {
  const text = String(subject ?? "")
    .replace(/^Merge (?:pull request|(?:remote-tracking )?branch|commit)\b.*$/i, "") // names a branch, not what changed
    .replace(/^(?:WIP[:\s]+)?(?:[a-z]+(?:\([^)]*\))?!?:|Merge \S+:)\s*/i, "")
    .replace(/^[A-Z0-9]+(?:-[A-Z0-9]+)+:\s*/, "") // a work code such as SKILL-XP-HEADER:
    .replace(/\s*\((?:@[^)]*|(?:#\d+|(?:idea|ny|rn|ib)-[\w-]+)(?:[,;\s]+(?:#\d+|(?:idea|ny|rn|ib)-[\w-]+))*)\)/gi, "").trim();
  return text ? (text[0].toUpperCase() + text.slice(1)).slice(0, 120) : null;
}

/** Current state of a preview (pinned sha, running, badge) or null when none was started. */
export function previewStatus({ project, ref, repoRoot, home }) {
  const rec = readPreview(project, ref, { home });
  if (!rec) return null;
  return { ...rec, running: isOurPreview(rec), ...previewBadge({ project, ref, repoRoot: repoRoot ?? rec.repoRoot, pinnedSha: rec.pinnedSha, home }) };
}

/**
 * Serve `ref` pinned: the first start pins the branch tip's SHA (own pin file); later calls, and starts after a stop or a dead
 * server, serve that SAME pinned sha and never advance. Only `refresh: true` (an explicit owner action) re-pins to the current
 * tip, rebuilds and registers a new playable version. The scratch unit carries .vs-keep so the managed-scratch sweep never removes it.
 * The server must report ready BEFORE the version is registered and state is published; on any failure the child and scratch are
 * removed and no running record is left (a failed refresh leaves the server stopped and the OLD pin intact).
 * Building runs the branch's OWN vite config: same trust as running its tests. The live runtime is protected by the scrubbed
 * build env (no VIBESQUAD_ vars or tokens, HOME/TMPDIR inside the scratch) and because sync-runtime is never run.
 * Opts: build (explicit build hook or test seam), buildHooks (per-project map/object of hooks), registerOpts (playable store opts), root (scratch root), home.
 * Per-project hooks can also be registered via registerPreviewBuildHook(project, hook); this repo's vite build stays default.
 */
const previewOpQueues = new Map();
const PREVIEW_LOCK_HELD = Symbol("previewLockHeld");

export async function withPreviewLock(project, ref, home, fn) {
  const lockTarget = stateFile(project, ref, home);
  const prev = previewOpQueues.get(lockTarget) ?? Promise.resolve();
  let releaseQueue;
  const current = new Promise((resolve) => { releaseQueue = resolve; });
  const chained = prev.then(() => current, () => current);
  previewOpQueues.set(lockTarget, chained);
  await prev.catch(() => {});
  try {
    return await withFileLock(
      lockTarget,
      () => fn(),
      { timeoutMs: 11 * 60_000, staleMs: 11 * 60_000 },
    );
  } finally {
    releaseQueue();
    if (previewOpQueues.get(lockTarget) === chained) previewOpQueues.delete(lockTarget);
  }
}

/** Serialize Try pin changes with Flip back teardown for one preview, across server and CLI processes. */
function withPreviewTryLock(project, ref, home, fn) {
  return withFileLock(
    `${stateFile(project, ref, home)}.try`,
    fn,
    { timeoutMs: 11 * 60_000, staleMs: 11 * 60_000 },
  );
}

export async function startPreview(opts = {}) {
  checkRef(opts?.ref);
  if (opts?.[PREVIEW_LOCK_HELD]) return _startPreview(opts);
  return withPreviewLock(opts.project, opts.ref, opts.home, () => _startPreview(opts));
}

async function _startPreview({ project, ref, repoRoot, refresh = false, expectedSha, root = resolveManagedScratchRoot(), home, build, buildHooks, registerOpts, createdBy = null, watchParent = underTestRunner(), cancelSignal = null } = {}) {
  checkRef(ref);
  if (cancelSignal?.aborted) throw new PreviewError("BUILD_CANCELLED", "Build was stopped.");
  const buildHook = resolveBuildHook({ project, build, buildHooks });
  const tip = tipOf(repoRoot, ref);
  const prior = readPreview(project, ref, { home });
  if (expectedSha !== undefined && expectedSha !== null) {
    if (!shasMatch(tip, expectedSha)) {
      throw new PreviewError("SHA_MISMATCH", `Branch ${ref} tip ${tip} does not match expected sha ${expectedSha}`);
    }
    if (prior && !refresh && !shasMatch(prior.pinnedSha, expectedSha)) {
      throw new PreviewError("SHA_MISMATCH", `Existing preview for ${ref} is pinned to ${prior.pinnedSha}, expected ${expectedSha}`);
    }
  }
  const sha = prior && !refresh ? prior.pinnedSha : tip;
  const running = isOurPreview(prior);
  if (running) {
    if (prior.pinnedSha === sha) {
      const reusedPreview = previewIdIfRunning(prior, home);
      await demoteStalePreviewCommitments(
        { teamId: project, previewRef: ref, previewSha: sha },
        { rootDir: home ?? vibesquadHome() },
      );
      return { ...reusedPreview, reused: true, ...previewBadge({ project, ref, repoRoot, pinnedSha: sha, home }) };
    }
  }
  const priorPin = readJson(pinFile(project, ref, home));
  const willReusePrior = Boolean(prior?.versionId && priorPin && shasMatch(priorPin.pinnedSha, sha) && priorPin.versionId === prior.versionId);
  const pruneOutgoing = Boolean(prior?.versionId && !willReusePrior);
  let prunedPrior = false;
  if (prior?.scratch || running) {
    const stopped = await _stopPreview({ project, ref, repoRoot, home, root, pruneOutgoing, registerOpts });
    prunedPrior = Boolean(stopped?.prunedVersionId && stopped.prunedVersionId === prior?.versionId);
  }
  if (!prunedPrior && prior?.versionId && pruneOutgoing) {
    await pruneVersion(project, prior.versionId, registerOpts ?? (home ? { homeDir: home } : {}));
  }
  if (priorPin?.versionId && priorPin.versionId !== prior?.versionId && !shasMatch(priorPin.pinnedSha, sha)) {
    await pruneVersion(project, priorPin.versionId, registerOpts ?? (home ? { homeDir: home } : {}));
  }
  const unit = previewSlug(ref);
  const sc = createLocalScratch({ root, project, unit, branch: ref, repoRoot });
  assertManagedScratchPath(sc.path, root);
  cancelDeferredScratchCleanup(sc.path);
  const cfg = serveCfgFile(project, ref, home);
  const pinPath = pinFile(project, ref, home);
  const priorPinRaw = existsSync(pinPath) ? readFileSync(pinPath, "utf8") : null;
  let pinWritten = false;
  let child = null;
  let versionId = null;
  let registeredNewVersion = false;
  const forwardDemotions = [];
  const detached = !watchParent;
  const buildAbort = new AbortController();
  const onParentAbort = () => buildAbort.abort();
  if (cancelSignal) cancelSignal.addEventListener("abort", onParentAbort, { once: true });
  let scratchReal = null;
  const activeEntry = { project, ref, scratchReal: null, controller: buildAbort, cancelled: Boolean(cancelSignal?.aborted) };
  if (activeEntry.cancelled) buildAbort.abort();
  const bKey = buildKey(project, ref);
  let activeRegistered = false;
  const throwIfCancelled = () => {
    if (buildAbort.signal.aborted || activeEntry.cancelled) {
      throw new PreviewError("BUILD_CANCELLED", "Build was stopped.");
    }
  };
  try {
    if (existsSync(join(sc.path, ".git"))) git(sc.path, "checkout", "--detach", "--force", sha);
    else git(repoRoot, "worktree", "add", "--detach", "--force", sc.path, sha);
    writeKeepMarker(join(sc.path, SCRATCH_KEEP_MARKER));
    throwIfCancelled();
    const nm = join(sc.path, "node_modules");
    if (!existsSync(nm) && existsSync(join(repoRoot, "node_modules"))) symlinkSync(join(repoRoot, "node_modules"), nm, "dir");
    try { scratchReal = realpathSync(sc.path); } catch { scratchReal = resolve(sc.path); }
    activeEntry.scratchReal = scratchReal;
    activeBuilds.set(bKey, activeEntry);
    activeRegistered = true;
    const previewStateDir = stateDir(project, home);
    mkdirSync(previewStateDir, { recursive: true });
    const buildHome = mkdtempSync(join(previewStateDir, ".vs-home-"));
    let buildOut;
    try {
      const buildCtx = { project, ref, sha, repoRoot, buildHome, env: scrubbedEnv(buildHome), signal: buildAbort.signal };
      throwIfCancelled();
      buildOut = await runBuildHook(buildHook, sc.path, buildCtx);
      throwIfCancelled();
    } finally {
      rmSync(buildHome, { recursive: true, force: true });
    }
    const customDist = typeof buildOut === "string" && buildOut.trim()
      ? buildOut
      : (buildOut && typeof buildOut === "object" && typeof buildOut.distDir === "string" && buildOut.distDir.trim() ? buildOut.distDir : null);
    const gzManifest = buildOut && typeof buildOut === "object" && buildOut.gzManifest && typeof buildOut.gzManifest === "object"
      ? buildOut.gzManifest
      : null;
    const isGodot = Boolean(buildOut && typeof buildOut === "object" && buildOut.isGodot);
    const dist = customDist ? resolve(sc.path, customDist) : join(sc.path, "dist");
    if (!existsSync(dist)) {
      throw new PreviewError("BUILD_FAILED", customDist ? "build produced no index.html" : "build produced no dist/index.html");
    }
    if (!insideReal(sc.path, dist)) {
      throw new PreviewError("UNSAFE_SCRATCH", "build output dir escapes the scratch worktree");
    }
    if (!existsSync(join(dist, "index.html"))) {
      throw new PreviewError("BUILD_FAILED", customDist ? "build produced no index.html" : "build produced no dist/index.html");
    }
    throwIfCancelled();
    const port = await freePort();
    throwIfCancelled();
    mkdirSync(stateDir(project, home), { recursive: true });
    writeFileSync(cfg, JSON.stringify({
      project,
      ref,
      repoRoot,
      pinnedSha: sha,
      home: home ?? null,
      ...(isGodot ? { isGodot: true } : {}),
      ...(gzManifest ? { gzManifest } : {}),
    }));
    const spawnEnv = { ...process.env };
    if (watchParent) spawnEnv.VS_PREVIEW_PARENT_PID = String(process.pid);
    else delete spawnEnv.VS_PREVIEW_PARENT_PID;
    child = spawn(process.execPath, [SERVE, dist, String(port), cfg], {
      detached,
      stdio: [watchParent ? "pipe" : "ignore", "pipe", "ignore"],
      env: spawnEnv,
    });
    child.stdin?.on("error", () => {});
    await waitReady(child);
    child.stdout.destroy();
    if (typeof child.stdin?.unref === "function") child.stdin.unref();
    else child.stdin?._handle?.unref?.();
    child.unref();
    throwIfCancelled();
    const url = `http://127.0.0.1:${port}/`;
    const pinned = readJson(pinFile(project, ref, home));
    const reuseVersion = pinned && shasMatch(pinned.pinnedSha, sha) ? pinned.versionId : null;
    const pinnedAt = pinned && shasMatch(pinned.pinnedSha, sha) ? pinned.pinnedAt : new Date().toISOString();
    // Work out the badge and title (both read git) before publishing the stamp or registering a playable
    // version, so a failure here cannot strand a ready build in the queue.
    const badge = previewBadge({ project, ref, repoRoot, pinnedSha: sha, home });
    const title = plainSubject(git(repoRoot, "log", "-1", "--format=%s", sha));
    throwIfCancelled();
    // Publish the new stamp before the first ledger sweep so an old-SHA hit cannot promote in an
    // already-swept lane. The catch restores the old pin if any sweep fails.
    writeFileSync(pinPath, JSON.stringify({
      project,
      ref,
      repoRoot,
      pinnedSha: sha,
      pinnedAt,
      versionId: reuseVersion,
      // Reconciliation keeps old-SHA readiness valid until this provisional refresh commits.
      ...(prior?.pinnedSha && !shasMatch(prior.pinnedSha, sha) ? { provisionalFromSha: prior.pinnedSha } : {}),
    }, null, 2));
    pinWritten = true;
    await demoteStalePreviewCommitments(
      { teamId: project, previewRef: ref, previewSha: sha },
      {
        rootDir: home ?? vibesquadHome(),
        onLaneDemoted: (entries) => forwardDemotions.push(...entries),
      },
    );
    throwIfCancelled();
    // Register only after every failure-prone ledger sweep has committed; a failed refresh must not
    // leave a ready queued version whose runnable worktree is about to be deleted.
    if (reuseVersion) {
      const updatedVer = await updateVersionLaunch(
        project,
        reuseVersion,
        { runnablePath: sc.path, launchScript: url, meta: { preview: true, pinned: true, port, url, ...(title && { title }) } },
        registerOpts,
      );
      if (updatedVer) versionId = updatedVer.versionId;
    }
    if (!versionId) {
      versionId = (await registerVersion({ project, commit: sha, kind: "worktree", branch: ref, label: `preview ${ref}@${sha.slice(0, 8)}`,
        runnablePath: sc.path, launchScript: url, createdBy, meta: { preview: true, pinned: true, port, url, ...(title && { title }) } }, registerOpts)).versionId;
      registeredNewVersion = true;
    }
    throwIfCancelled();
    const previewId = randomBytes(8).toString("hex");
    const rec = { previewId, project, ref, branch: ref, sha, pinnedSha: sha, pinnedAt, port, url, pid: child.pid, cfg, versionId, scratch: sc.path, repoRoot, startedAt: new Date().toISOString() };
    writeFileSync(pinPath, JSON.stringify({ project, ref, repoRoot, pinnedSha: sha, pinnedAt, versionId }, null, 2));
    writeFileSync(stateFile(project, ref, home), JSON.stringify(rec, null, 2));
    return { ...rec, ...badge };
  } catch (e) {
    if (child?.pid) {
      if (detached) { try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} } }
      else { try { child.kill("SIGKILL"); } catch {} }
    }
    if (pinWritten) {
      if (priorPinRaw !== null) writeFileSync(pinPath, priorPinRaw);
      else rmSync(pinPath, { force: true });
      // markReady reads the preview stamp while holding each lane's ledger lock. Restoring the old
      // stamp first prevents further new-SHA promotions. Roll back those promotions even on a failed
      // first start, and restore any original-SHA readiness demoted by a failed refresh.
      try {
        await rollbackPreviewRefreshCommitments(
          {
            teamId: project,
            previewRef: ref,
            failedSha: sha,
            restoredSha: prior?.pinnedSha ?? null,
            demoted: forwardDemotions,
          },
          { rootDir: home ?? vibesquadHome() },
        );
      } catch { /* every lane is still attempted; preserve the refresh failure */ }
    }
    if (versionId && registeredNewVersion) {
      try {
        await rollbackVersionRegistration(project, versionId, registerOpts);
      } catch { /* preserve the refresh failure; the version is never left ready by a successful rollback */ }
    }
    // A reused version predates this start call and can still back the persistent pin/judging session.
    // Never prune it when a restart fails; only newly registered versions are rolled back above.
    rmSync(stateFile(project, ref, home), { force: true });
    rmSync(cfg, { force: true });
    cleanupScratch(repoRoot, sc.path, { home, root });
    throw e;
  } finally {
    if (activeRegistered && activeBuilds.get(bKey) === activeEntry) activeBuilds.delete(bKey);
    if (cancelSignal) cancelSignal.removeEventListener("abort", onParentAbort);
  }
}

/** .vs-keep must never be written THROUGH a symlink planted in the branch checkout: lstat refusal + O_NOFOLLOW. */
function writeKeepMarker(path) {
  let st = null;
  try { st = lstatSync(path); } catch { /* absent: fine */ }
  if (st?.isSymbolicLink()) throw new PreviewError("UNSAFE_SCRATCH", `${SCRATCH_KEEP_MARKER} is a symlink; refusing to write through it`);
  const fd = openSync(path, FS.O_WRONLY | FS.O_CREAT | FS.O_TRUNC | (FS.O_NOFOLLOW ?? 0), 0o644);
  try { writeSync(fd, "ts7 serving preview\n"); } finally { closeSync(fd); }
}

/** Wait for the serve script's own "preview ... on <port>" ready line (not a bare connect: another process could hold the port). */
function waitReady(child, timeoutMs = 10_000) {
  return new Promise((ok, no) => {
    let buf = "";
    const timer = setTimeout(() => fail(new PreviewError("SERVE_FAILED", "preview server did not report ready")), timeoutMs);
    const fail = (e) => { clearTimeout(timer); no(e); };
    child.stdout.on("data", (d) => { buf += d; if (/preview .* on \d+/.test(buf)) { clearTimeout(timer); ok(); } });
    child.once("error", (e) => fail(new PreviewError("SERVE_FAILED", e.message)));
    child.once("exit", (code) => fail(new PreviewError("SERVE_FAILED", `preview server exited (${code}) before ready`)));
  });
}

/** `vite build` (or Godot web export when git tree has `project.godot`) with scrubbed env and own process group. */
async function defaultBuild(cwd, ctx) {
  if (!ctx?.repoRoot || !ctx?.sha) {
    throw new PreviewError("GODOT_PROJECT_INVALID", "Could not verify project.godot from git history.");
  }
  const branchGodot = await inspectGodotRef(ctx.repoRoot, ctx.sha);
  if (branchGodot.isGodot) return buildGodotWeb(cwd, ctx);
  if (branchGodot.kind !== "missing") {
    throw new PreviewError("GODOT_PROJECT_INVALID", "This branch's project.godot is not a regular file.");
  }
  if (await isGodotMainline(ctx.repoRoot)) {
    throw new PreviewError("GODOT_PROJECT_MISSING", "This branch is missing project.godot.");
  }
  const env = ctx.env;
  if (!env) throw new PreviewError("BUILD_FAILED", "missing scrubbed build env");
  const r = await runGrouped([process.execPath, join(cwd, "node_modules", "vite", "bin", "vite.js"), "build"], { cwd, env, timeoutMs: 10 * 60_000 });
  if (r.code !== 0) throw new PreviewError("BUILD_FAILED", r.timedOut ? "vite build timed out" : `vite build failed (exit ${r.code})`);
}

function cleanupScratch(repoRoot, scratchPath, { home, root = resolveManagedScratchRoot(), defer = true } = {}) {
  const env = home ? { ...process.env, VIBESQUAD_HOME: home } : process.env;
  const checkPath = () => {
    try {
      return { ok: true, path: assertManagedScratchPath(scratchPath, root).real };
    } catch (e) {
      if (e?.code === "ENOENT") return { ok: false, removed: true };
      return { ok: false, removed: false, reason: e?.code ?? "unsafe-scratch" };
    }
  };
  const guard = guardScratchWorktreeRemoval(scratchPath, { env });
  if (!guard.ok) {
    // Preview is stopped or failed: unpin so sweepScratch will not treat it as an active preview, and re-queue cleanup.
    if (checkPath().ok) {
      try { rmSync(join(scratchPath, SCRATCH_KEEP_MARKER), { force: true }); } catch {}
    }
    if (defer) {
      scheduleDeferredScratchCleanup(scratchPath, () => {
        if (existsSync(join(scratchPath, SCRATCH_KEEP_MARKER))) return { removed: true };
        return cleanupScratch(repoRoot, scratchPath, { home, root, defer: false });
      });
    }
    return { removed: false, reason: guard.reason, holdingAgentIds: guard.holdingAgentIds };
  }
  cancelDeferredScratchCleanup(scratchPath);
  try {
    const validated = checkPath();
    if (!validated.ok) return { removed: validated.removed, ...(validated.reason ? { reason: validated.reason } : {}) };
    const targetPath = validated.path;
    try { git(repoRoot, "worktree", "remove", "--force", targetPath); } catch { /* not a registered worktree */ }
    rmSync(join(targetPath, "node_modules"), { force: true }); // symlink only; never recurse into the repo's modules
    rmSync(targetPath, { recursive: true, force: true });
    pruneWorktreeEntry(repoRoot, targetPath);
    return { removed: true };
  } finally {
    guard.release();
  }
}

function samePreviewIdentity(current, expected) {
  if (!current || !expected) return false;
  if (expected.previewId && current.previewId) {
    return current.previewId === expected.previewId;
  }
  if (expected.startedAt && current.startedAt && current.startedAt !== expected.startedAt) return false;
  if (expected.port !== undefined && current.port !== undefined && current.port !== expected.port) return false;
  if (expected.pid !== undefined && current.pid !== undefined && current.pid !== expected.pid) return false;
  if (expected.versionId && current.versionId && current.versionId !== expected.versionId) return false;
  if (expected.pinnedSha && current.pinnedSha && !shasMatch(current.pinnedSha, expected.pinnedSha)) return false;
  return Boolean(expected.previewId || expected.startedAt || expected.port !== undefined || expected.pid !== undefined || expected.versionId);
}

/**
 * Kill the server, remove the scratch worktree and the running record. The pin file and the playable-version record stay
 * (a later start serves the same pinned sha). The scratch path is validated first; the signal is sent only when the pid is
 * verifiably our preview server (isOurPreview).
 */
export async function stopPreview(opts = {}) {
  checkRef(opts?.ref);
  return withPreviewLock(opts.project, opts.ref, opts.home, () => {
    const preserveVersionId = opts.preservePinnedVersionId ?? null;
    if (!preserveVersionId) return _stopPreview(opts);
    const playOpts = opts.home ? { homeDir: opts.home } : {};
    // Flip-back teardown and marking the stopped version non-ready are atomic with ordinary judging
    // pin writes. Re-check the pin under this lock and keep a server the owner re-selected.
    return withFileLock(storePath(opts.project, "versions", playOpts), (lock) => {
      if (getJudgingSession(opts.project, playOpts).pinnedVersionId === preserveVersionId) {
        return { stopped: false, reason: "preview_still_pinned" };
      }
      return _stopPreview({ ...opts, versionStoreLock: lock });
    });
  });
}

async function _stopPreview({ project, ref, repoRoot, home, root = resolveManagedScratchRoot(), expectedPreview = null, versionStoreLock = null, pruneOutgoing = false, registerOpts = null } = {}) {
  const rec = readJson(stateFile(project, ref, home));
  if (!rec) return { stopped: false };
  if (expectedPreview && !samePreviewIdentity(rec, expectedPreview)) {
    return { stopped: false, reason: "preview_changed" };
  }
  let scratchOk = false;
  if (rec.scratch) {
    try { assertManagedScratchPath(rec.scratch, root); scratchOk = true; } catch (e) { if (e?.code !== "ENOENT") throw e; }
  }
  let prunedVersionId = null;
  if (rec.versionId && (versionStoreLock || pruneOutgoing)) {
    await pruneVersion(project, rec.versionId, registerOpts ?? (home ? { homeDir: home } : {}), versionStoreLock);
    prunedVersionId = rec.versionId;
  }
  if (isOurPreview(rec)) { try { process.kill(rec.pid, "SIGTERM"); } catch {} }
  if (scratchOk) cleanupScratch(repoRoot ?? rec.repoRoot, rec.scratch, { home, root });
  if (rec.versionId && !prunedVersionId && !versionStoreLock) {
    // Keep the persistent version (and any judging undo pin) intact, but clear its dead port/url/runnablePath
    // without changing status or judging session state.
    await clearVersionLaunch(
      project,
      rec.versionId,
      registerOpts ?? (home ? { homeDir: home } : {}),
    );
  }
  rmSync(stateFile(project, ref, home), { force: true });
  rmSync(serveCfgFile(project, ref, home), { force: true });
  return { stopped: true, port: rec.port, scratch: rec.scratch, prunedVersionId };
}

function requireReadyCommitment({ teamId, laneId, commitmentId, home }) {
  const commitment = getCommitment({ teamId, laneId }, commitmentId, home ? { rootDir: home } : {});
  if (!commitment) {
    throw new CommitmentError(`Commitment ${commitmentId} not found`, COMMITMENT_ERROR_CODES.NOT_FOUND, 404);
  }
  if (commitment.state !== "ready_to_try") {
    throw new CommitmentError(
      `Commitment ${commitment.id} is ${commitment.state}, expected ready_to_try`,
      COMMITMENT_ERROR_CODES.INVALID_TRANSITION,
      409,
      { id: commitment.id, state: commitment.state },
    );
  }
  if (commitment.buildRevision !== commitment.revision) {
    throw new CommitmentError(
      `Commitment ${commitment.id} buildRevision ${commitment.buildRevision} is stale (revision ${commitment.revision})`,
      COMMITMENT_ERROR_CODES.REVISION_MISMATCH,
      409,
      { id: commitment.id, buildRevision: commitment.buildRevision, revision: commitment.revision },
    );
  }
  if (!commitment.sha || !commitment.previewRef) {
    throw new CommitmentError(
      `Commitment ${commitment.id} is missing sha or previewRef`,
      COMMITMENT_ERROR_CODES.INVALID,
      400,
    );
  }
  return commitment;
}

/**
 * K5 Try action: "Use for me" — pin the commitment's branch preview version for the owner without touching master.
 */
export async function useCommitmentForMe(opts = {}) {
  const project = opts.project ?? opts.teamId;
  for (let attempt = 0; attempt < 8; attempt++) {
    const commitment = requireReadyCommitment({
      teamId: opts.teamId,
      laneId: opts.laneId,
      commitmentId: opts.commitmentId,
      home: opts.home,
    });
    const lockedRef = commitment.previewRef;
    const outcome = await withPreviewTryLock(
      project,
      lockedRef,
      opts.home,
      // Refresh owns this lock through teardown, build and publication. Hold it across preview selection
      // and the judging pin as well, so Try cannot select the outgoing version mid-refresh.
      () => withPreviewLock(project, lockedRef, opts.home, async () => {
        const current = requireReadyCommitment({
          teamId: opts.teamId,
          laneId: opts.laneId,
          commitmentId: opts.commitmentId,
          home: opts.home,
        });
        if (current.previewRef !== lockedRef) {
          return { retry: true };
        }
        return { retry: false, result: await _useCommitmentForMe(opts, current) };
      }),
    );
    if (!outcome.retry) return outcome.result;
  }
  throw new CommitmentError(
    `Commitment ${opts.commitmentId} previewRef changed repeatedly while acquiring preview lock`,
    COMMITMENT_ERROR_CODES.REVISION_MISMATCH,
    409,
    { id: opts.commitmentId },
  );
}

async function _useCommitmentForMe({
  teamId,
  laneId,
  commitmentId,
  project,
  repoRoot,
  root = resolveManagedScratchRoot(),
  home,
  build,
  buildHooks,
  startPreviewFn,
  versionId,
} = {}, checkedCommitment = null) {
  const commitment = checkedCommitment ?? requireReadyCommitment({ teamId, laneId, commitmentId, home });
  const proj = project ?? teamId;
  const playOpts = home ? { homeDir: home } : {};

  let preview = null;
  let targetVersionId = null;
  if (versionId !== undefined && versionId !== null) {
    if (typeof versionId !== "string" || !versionId.trim()) {
      throw new PreviewError("INVALID_VERSION_ID", "versionId must be a non-empty string");
    }
    targetVersionId = versionId.trim();
  }
  if (typeof startPreviewFn === "function") {
    preview = await startPreviewFn({
      [PREVIEW_LOCK_HELD]: true,
      project: proj,
      ref: commitment.previewRef,
      repoRoot,
      expectedSha: commitment.sha,
      root,
      home,
      build,
      buildHooks,
      registerOpts: playOpts,
    });
    const previewSha = preview?.pinnedSha ?? preview?.sha;
    if (previewSha && !shasMatch(previewSha, commitment.sha)) {
      throw new PreviewError(
        "SHA_MISMATCH",
        `Preview sha ${previewSha} does not match commitment sha ${commitment.sha}`,
      );
    }
    targetVersionId = targetVersionId ?? preview?.versionId ?? null;
  } else if (!targetVersionId) {
    const existing = readPreview(proj, commitment.previewRef, { home });
    if (existing && !shasMatch(existing.pinnedSha, commitment.sha)) {
      throw new PreviewError(
        "SHA_MISMATCH",
        `Existing preview for ${commitment.previewRef} is pinned to ${existing.pinnedSha}, expected ${commitment.sha}`,
      );
    }
    if (existing && isOurPreview(existing)) {
      preview = previewIdIfRunning(existing, home);
      targetVersionId = existing.versionId ?? null;
    } else if (repoRoot) {
      preview = await startPreview({
        [PREVIEW_LOCK_HELD]: true,
        project: proj,
        ref: commitment.previewRef,
        repoRoot,
        expectedSha: commitment.sha,
        root,
        home,
        build,
        buildHooks,
        registerOpts: playOpts,
      });
      targetVersionId = preview.versionId;
    } else if (existing?.versionId) {
      preview = existing;
      targetVersionId = existing.versionId;
    }
  }
  if (!preview && targetVersionId) {
    const active = readPreview(proj, commitment.previewRef, { home });
    if (active?.versionId === targetVersionId && isOurPreview(active) && shasMatch(active.pinnedSha, commitment.sha)) {
      preview = previewIdIfRunning(active, home);
    }
  }
  if (!targetVersionId) {
    throw new PreviewError("NO_PREVIEW", `No preview or version available for ${commitment.previewRef}`);
  }
  const existingVer = getVersion(proj, targetVersionId, playOpts);
  if (!existingVer) {
    throw new PreviewError("NO_PREVIEW", `Version ${targetVersionId} not found for ${commitment.previewRef}`);
  }
  // H2 + M2: serialize commitment readiness/revision check and undo-target capture with the pin write under
  // consistent lock order (judging-store lock -> commitment ledger lock).
  const ledgerFile = commitmentLedgerPath({ teamId, laneId }, home ? { rootDir: home } : {});
  let latestCommitment = null;
  const { session, previousPinnedVersionId, tryOpId } = await pinJudgingSessionGuarded(proj, targetVersionId, {
    ...playOpts,
    tryKey: `${String(teamId).toLowerCase()}/${String(laneId).toLowerCase()}/${commitmentId}@r${commitment.revision}`,
    wrap: (run) => withFileLock(ledgerFile, run),
    guard: (version) => {
      latestCommitment = requireReadyCommitment({ teamId, laneId, commitmentId, home });
      if (
        latestCommitment.revision !== commitment.revision
        || latestCommitment.buildRevision !== commitment.buildRevision
        || !shasMatch(latestCommitment.sha, commitment.sha)
        || latestCommitment.previewRef !== commitment.previewRef
      ) {
        throw new CommitmentError(
          `Commitment ${latestCommitment.id} changed during preview build (revision ${commitment.revision} -> ${latestCommitment.revision})`,
          COMMITMENT_ERROR_CODES.REVISION_MISMATCH,
          409,
          {
            id: latestCommitment.id,
            expectedRevision: commitment.revision,
            revision: latestCommitment.revision,
            buildRevision: latestCommitment.buildRevision,
          },
        );
      }
      if (!version.commit || !shasMatch(version.commit, latestCommitment.sha)) {
        throw new PreviewError(
          "SHA_MISMATCH",
          `Version ${targetVersionId} commit ${version.commit ?? "(none)"} does not match commitment sha ${latestCommitment.sha}`,
        );
      }
    },
  });
  return {
    ok: true,
    action: "use_for_me",
    commitment: latestCommitment,
    preview,
    previewId: preview?.previewId ?? null,
    versionId: targetVersionId,
    tryOpId,
    previousPinnedVersionId,
    session,
  };
}

/**
 * K5 Try action: "Flip back" — restore the owner's prior judging session pin (or unpin) and stop the branch preview.
 */
export async function flipBackCommitment(opts = {}) {
  const commitment = getCommitment(
    { teamId: opts.teamId, laneId: opts.laneId },
    opts.commitmentId,
    opts.home ? { rootDir: opts.home } : {},
  );
  if (!commitment) {
    throw new CommitmentError(`Commitment ${opts.commitmentId} not found`, COMMITMENT_ERROR_CODES.NOT_FOUND, 404);
  }
  if (!commitment.previewRef) return _flipBackCommitment(opts);
  return withPreviewTryLock(
    opts.project ?? opts.teamId,
    commitment.previewRef,
    opts.home,
    () => _flipBackCommitment(opts),
  );
}

async function _flipBackCommitment({
  teamId,
  laneId,
  commitmentId,
  project,
  previousVersionId = null,
  expectedVersionId = null,
  expectedTryOpId = null,
  expectedPreviewId = null,
  stopPreview: shouldStop = true,
  repoRoot,
  root = resolveManagedScratchRoot(),
  home,
} = {}) {
  const commitment = getCommitment({ teamId, laneId }, commitmentId, home ? { rootDir: home } : {});
  if (!commitment) {
    throw new CommitmentError(`Commitment ${commitmentId} not found`, COMMITMENT_ERROR_CODES.NOT_FOUND, 404);
  }
  const proj = project ?? teamId;
  const playOpts = home ? { homeDir: home } : {};
  const preview = commitment.previewRef ? readPreview(proj, commitment.previewRef, { home }) : null;
  const activePreview = preview && isOurPreview(preview) ? preview : null;
  const expectedVer = typeof expectedVersionId === "string" && expectedVersionId.trim()
    ? expectedVersionId.trim()
    : (preview?.versionId ?? null);
  const cleanTryOpId = typeof expectedTryOpId === "string" && expectedTryOpId.trim() ? expectedTryOpId.trim() : null;
  const cleanPreviewId = typeof expectedPreviewId === "string" && expectedPreviewId.trim() ? expectedPreviewId.trim() : null;
  if (!cleanTryOpId) {
    throw new PreviewError("MISSING_TRY_OP_ID", "flipBackCommitment requires expectedTryOpId (tryOpId)");
  }
  const matchingActivePreview = Boolean(
    activePreview
    && (!expectedVer || !activePreview.versionId || activePreview.versionId === expectedVer),
  );
  if (shouldStop && matchingActivePreview && !cleanPreviewId) {
    throw new PreviewError("MISSING_PREVIEW_ID", "flipBackCommitment requires expectedPreviewId (previewId) when a matching preview is active");
  }

  // M1 + M3: tryOpId governs pin restoration regardless of whether the preview was already stopped;
  // previewId governs only which live server may be stopped.
  const { session, pinRestored, restoredVersionId } = await restoreJudgingPinIfMatch(
    proj,
    {
      previousVersionId,
      expectedVersionId: expectedVer,
      expectedTryOpId: cleanTryOpId,
      matchVersion: (currentVer) => Boolean(
        (!commitment.previewRef || currentVer.branch === commitment.previewRef)
        && (!commitment.sha || (currentVer.commit && shasMatch(currentVer.commit, commitment.sha))),
      ),
    },
    playOpts,
  );

  let stopped = { stopped: false };
  if (shouldStop && activePreview) {
    if (!pinRestored) {
      const latestPreview = commitment.previewRef ? readPreview(proj, commitment.previewRef, { home }) : null;
      const previewChanged = Boolean(cleanPreviewId && (!latestPreview || latestPreview.previewId !== cleanPreviewId));
      stopped = { stopped: false, reason: previewChanged ? "preview_changed" : "try_op_changed" };
    } else if (cleanPreviewId && activePreview.previewId !== cleanPreviewId) {
      stopped = { stopped: false, reason: "preview_changed" };
    } else if (restoredVersionId && activePreview.versionId === restoredVersionId) {
      // A Try on an already-selected ordinary preview flips back to that same version. Its server
      // still backs the restored judging pin and must remain available.
      stopped = { stopped: false, reason: "preview_still_pinned" };
    } else if (!expectedVer || !activePreview.versionId || activePreview.versionId === expectedVer) {
      const expectedPreview = cleanPreviewId ? { ...activePreview, previewId: cleanPreviewId } : activePreview;
      stopped = await stopPreview({
        project: proj,
        ref: commitment.previewRef,
        repoRoot,
        home,
        root,
        expectedPreview,
        preservePinnedVersionId: activePreview.versionId,
      });
    }
  }
  return {
    ok: true,
    action: "flip_back",
    commitment,
    restoredVersionId,
    pinRestored,
    session,
    stopped,
  };
}

/**
 * K5 Try action: "Propose for master" — file an open proposal for master review without bypassing master/proposal gates.
 */
export function proposeCommitmentForMaster({
  teamId,
  laneId,
  commitmentId,
  actor = { kind: "owner", id: "owner" },
  rootDir,
  baseDir,
  home,
  proposalId,
  summary,
} = {}) {
  const commitment = requireReadyCommitment({ teamId, laneId, commitmentId, home });
  const { proposal } = upsertProposal(
    teamId,
    laneId,
    {
      ...(proposalId ? { id: proposalId } : {}),
      title: commitment.title,
      summary: typeof summary === "string" && summary.trim()
        ? summary.trim()
        : `Propose commitment ${commitment.id} (${commitment.previewRef}@${commitment.sha.slice(0, 8)}) for master`,
      status: "open",
      refs: [
        `commitment:${commitment.id}`,
        `branch:${commitment.previewRef}`,
        `sha:${commitment.sha}`,
      ],
    },
    actor,
    rootDir,
    baseDir,
  );
  return {
    ok: true,
    action: "propose_for_master",
    gated: true,
    merged: false,
    commitment,
    proposal,
  };
}
