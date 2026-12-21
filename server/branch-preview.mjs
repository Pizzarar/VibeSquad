// TS2 One Chat Try/Ship (docs/PLAN_ONE_CHAT_TRY_SHIP.md): serve a BRANCH build on its own 127.0.0.1 port without touching the
// live runtime (no restart, no drain, nothing under ~/.vibesquad/runtime).
// Reuses: managed scratch (createLocalScratch, assertManagedScratchPath), registerVersion (playable-versions.mjs) for the
// registry, and the same `vite build` as `npm run build` (dist only; the live-runtime step sync-runtime is never run).
// State: <vibesquadHome>/branch-previews/<project>/<slug>.json { pid, port, url, sha, branch, versionId, scratch, startedAt }.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants as FS, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve, sep } from "node:path";
import { SCRATCH_KEEP_MARKER, assertManagedScratchPath, createLocalScratch, resolveManagedScratchRoot, scratchNameOf } from "./managed-scratch.mjs";
import { PreviewError, checkRef, runGrouped, scrubbedEnv } from "./preview-safe.mjs";
import { resolvedSince } from "./preview-hits.mjs";
import { registerVersion } from "./playable-versions.mjs";
import { underTestRunner } from "./test-guard.mjs";
import { vibesquadHome } from "./teams-file.mjs";

const SERVE = new URL("./branch-preview-serve.mjs", import.meta.url).pathname;
export { PreviewError, checkRef };

const projectBuildHooks = new Map();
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

/** Collision-free key: url-safe encoding of the ref + a short hash of the EXACT ref (feat/x and feat-x differ). */
export const previewSlug = (ref) => scratchNameOf(`preview-${checkRef(ref).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 60)}-${createHash("sha256").update(ref).digest("hex").slice(0, 10)}`, "unit");
const stateDir = (project, home) => join(home ?? vibesquadHome(), "branch-previews", scratchNameOf(project, "project"));
const stateFile = (project, ref, home) => join(stateDir(project, home), previewSlug(ref) + ".json");
const serveCfgFile = (project, ref, home) => stateFile(project, ref, home).replace(/\.json$/, ".serve.json");
// The pin lives in its OWN file: stop removes the running record, never the pin; only --refresh rewrites it.
const pinFile = (project, ref, home) => stateFile(project, ref, home).replace(/\.json$/, ".pin.json");
const readJson = (f) => { try { return JSON.parse(readFileSync(f, "utf8")); } catch { return null; } };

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

/** Running record merged with the persistent pin; a stopped preview still reports its pin (pid null). */
export function readPreview(project, ref, { home } = {}) {
  const rec = readJson(stateFile(project, ref, home)), pin = readJson(pinFile(project, ref, home));
  if (!rec && !pin) return null;
  const base = rec ?? { project, ref, branch: ref, pid: null, repoRoot: pin.repoRoot };
  const merged = pin ? { ...base, pinnedSha: pin.pinnedSha, pinnedAt: pin.pinnedAt, versionId: base.versionId ?? pin.versionId } : base;
  return { ...merged, pinnedSha: merged.pinnedSha ?? merged.sha };
}

export function listPreviews(project, { home } = {}) {
  const dir = stateDir(project, home);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json") && !/\.(serve|pin)\.json$/.test(f)).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")))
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
export async function startPreview({ project, ref, repoRoot, refresh = false, root = resolveManagedScratchRoot(), home, build, buildHooks, registerOpts, createdBy = null, watchParent = underTestRunner() } = {}) {
  checkRef(ref);
  const buildHook = resolveBuildHook({ project, build, buildHooks });
  const tip = tipOf(repoRoot, ref);
  const prior = readPreview(project, ref, { home });
  const sha = prior && !refresh ? prior.pinnedSha : tip;
  const running = isOurPreview(prior);
  if (running) {
    if (prior.pinnedSha === sha) return { ...prior, reused: true, ...previewBadge({ project, ref, repoRoot, pinnedSha: sha, home }) };
  }
  if (prior?.scratch || running) await stopPreview({ project, ref, repoRoot, home, root });
  const unit = previewSlug(ref);
  const sc = createLocalScratch({ root, project, unit, branch: ref, repoRoot });
  assertManagedScratchPath(sc.path, root);
  const cfg = serveCfgFile(project, ref, home);
  let child = null;
  const detached = !watchParent;
  try {
    if (existsSync(join(sc.path, ".git"))) git(sc.path, "checkout", "--detach", "--force", sha);
    else git(repoRoot, "worktree", "add", "--detach", "--force", sc.path, sha);
    writeKeepMarker(join(sc.path, SCRATCH_KEEP_MARKER));
    const nm = join(sc.path, "node_modules");
    if (!existsSync(nm) && existsSync(join(repoRoot, "node_modules"))) symlinkSync(join(repoRoot, "node_modules"), nm, "dir");
    const buildCtx = { project, ref, sha, repoRoot, env: scrubbedEnv(join(sc.path, ".vs-home")) };
    const buildOut = await runBuildHook(buildHook, sc.path, buildCtx);
    const customDist = typeof buildOut === "string" && buildOut.trim()
      ? buildOut
      : (buildOut && typeof buildOut === "object" && typeof buildOut.distDir === "string" && buildOut.distDir.trim() ? buildOut.distDir : null);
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
    const port = await freePort();
    mkdirSync(stateDir(project, home), { recursive: true });
    writeFileSync(cfg, JSON.stringify({ project, ref, repoRoot, pinnedSha: sha, home: home ?? null }));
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
    const url = `http://127.0.0.1:${port}/`;
    const pinned = readJson(pinFile(project, ref, home));
    const reuseVersion = pinned && pinned.pinnedSha === sha ? pinned.versionId : null;
    const versionId = reuseVersion ?? (await registerVersion({ project, commit: sha, kind: "worktree", branch: ref, label: `preview ${ref}@${sha.slice(0, 8)}`,
      runnablePath: sc.path, launchScript: url, createdBy, meta: { preview: true, pinned: true, port, url } }, registerOpts)).versionId;
    const pinnedAt = pinned && pinned.pinnedSha === sha ? pinned.pinnedAt : new Date().toISOString();
    writeFileSync(pinFile(project, ref, home), JSON.stringify({ project, ref, repoRoot, pinnedSha: sha, pinnedAt, versionId }, null, 2));
    const rec = { project, ref, branch: ref, sha, pinnedSha: sha, pinnedAt, port, url, pid: child.pid, cfg, versionId, scratch: sc.path, repoRoot, startedAt: new Date().toISOString() };
    writeFileSync(stateFile(project, ref, home), JSON.stringify(rec, null, 2));
    return { ...rec, ...previewBadge({ project, ref, repoRoot, pinnedSha: sha, home }) };
  } catch (e) {
    if (child?.pid) {
      if (detached) { try { process.kill(-child.pid, "SIGKILL"); } catch { try { child.kill("SIGKILL"); } catch {} } }
      else { try { child.kill("SIGKILL"); } catch {} }
    }
    rmSync(stateFile(project, ref, home), { force: true });
    rmSync(cfg, { force: true });
    cleanupScratch(repoRoot, sc.path);
    throw e;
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

/** `vite build` of the branch with a scrubbed env (no inherited secrets; HOME/TMPDIR inside the scratch unit), own process group. */
async function defaultBuild(cwd, ctx) {
  const env = ctx?.env ?? scrubbedEnv(join(cwd, ".vs-home"));
  const r = await runGrouped([process.execPath, join(cwd, "node_modules", "vite", "bin", "vite.js"), "build"], { cwd, env, timeoutMs: 10 * 60_000 });
  if (r.code !== 0) throw new PreviewError("BUILD_FAILED", r.timedOut ? "vite build timed out" : `vite build failed (exit ${r.code})`);
}

function cleanupScratch(repoRoot, scratchPath) {
  try { git(repoRoot, "worktree", "remove", "--force", scratchPath); } catch { /* not a registered worktree */ }
  rmSync(join(scratchPath, "node_modules"), { force: true }); // symlink only; never recurse into the repo's modules
  rmSync(scratchPath, { recursive: true, force: true });
  try { git(repoRoot, "worktree", "prune"); } catch {}
}

/**
 * Kill the server, remove the scratch worktree and the running record. The pin file and the playable-version record stay
 * (a later start serves the same pinned sha). The scratch path is validated first; the signal is sent only when the pid is
 * verifiably our preview server (isOurPreview).
 */
export async function stopPreview({ project, ref, repoRoot, home, root = resolveManagedScratchRoot() } = {}) {
  const rec = readJson(stateFile(project, ref, home));
  if (!rec) return { stopped: false };
  let scratchOk = false;
  if (rec.scratch) {
    try { assertManagedScratchPath(rec.scratch, root); scratchOk = true; } catch (e) { if (e?.code !== "ENOENT") throw e; }
  }
  if (isOurPreview(rec)) { try { process.kill(rec.pid, "SIGTERM"); } catch {} }
  if (scratchOk) cleanupScratch(repoRoot ?? rec.repoRoot, rec.scratch);
  rmSync(stateFile(project, ref, home), { force: true });
  rmSync(serveCfgFile(project, ref, home), { force: true });
  return { stopped: true, port: rec.port, scratch: rec.scratch };
}
