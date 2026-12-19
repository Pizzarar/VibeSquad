// TS2 One Chat Try/Ship (docs/PLAN_ONE_CHAT_TRY_SHIP.md): serve a BRANCH build on its own 127.0.0.1 port without touching the
// live runtime (no restart, no drain, nothing under ~/.vibesquad/runtime).
// Reuses: managed scratch (createLocalScratch, assertManagedScratchPath), registerVersion (playable-versions.mjs) for the
// registry, and the same `vite build` as `npm run build` (dist only; the live-runtime step sync-runtime is never run).
// State: <vibesquadHome>/branch-previews/<project>/<slug>.json { pid, port, url, sha, branch, versionId, scratch, startedAt }.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { SCRATCH_KEEP_MARKER, assertManagedScratchPath, createLocalScratch, resolveManagedScratchRoot, scratchNameOf } from "./managed-scratch.mjs";
import { resolvedSince } from "./preview-hits.mjs";
import { registerVersion } from "./playable-versions.mjs";
import { vibesquadHome } from "./teams-file.mjs";

const SERVE = new URL("./branch-preview-serve.mjs", import.meta.url).pathname;
const REF_OK = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,120}$/;

export class PreviewError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** Refuse anything that could be a flag, a traversal, or a non-ref spelling before git sees it. */
export function checkRef(ref) {
  if (typeof ref !== "string" || !REF_OK.test(ref) || ref.includes("..") || ref.endsWith("/") || ref.endsWith(".lock")) {
    throw new PreviewError("BAD_REF", `invalid ref: ${JSON.stringify(ref)}`);
  }
  return ref;
}

export const previewSlug = (ref) => scratchNameOf(`preview-${checkRef(ref).replace(/\//g, "-")}`, "unit");
const stateDir = (project, home) => join(home ?? vibesquadHome(), "branch-previews", scratchNameOf(project, "project"));
const stateFile = (project, ref, home) => join(stateDir(project, home), previewSlug(ref) + ".json");

export function freePort() {
  return new Promise((ok, no) => {
    const s = createServer();
    s.once("error", no);
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => ok(port)); });
  });
}

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

export function readPreview(project, ref, { home } = {}) {
  try { const r = JSON.parse(readFileSync(stateFile(project, ref, home), "utf8")); return { ...r, pinnedSha: r.pinnedSha ?? r.sha }; } catch { return null; }
}

export function listPreviews(project, { home } = {}) {
  const dir = stateDir(project, home);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json") && !f.endsWith(".serve.json")).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")))
    .map((p) => ({ ...p, running: alive(p.pid) }));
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
  return { ref, pinnedSha, tipSha: tip, behind, resolved: resolvedSince(project, ref, pinnedSha, { home }) };
}

/** Current state of a preview (pinned sha, running, badge) or null when none was started. */
export function previewStatus({ project, ref, repoRoot, home }) {
  const rec = readPreview(project, ref, { home });
  if (!rec) return null;
  return { ...rec, running: alive(rec.pid), ...previewBadge({ project, ref, repoRoot: repoRoot ?? rec.repoRoot, pinnedSha: rec.pinnedSha, home }) };
}

/**
 * Serve `ref` pinned: the first start pins the branch tip's SHA; later calls (and restarts after the server died) serve that
 * SAME pinned sha and never advance. Only `refresh: true` (an explicit owner action) re-pins to the current tip, rebuilds and
 * registers a new playable version. The scratch unit carries .vs-keep so the managed-scratch sweep never removes it.
 * Opts: build (test seam, default vite build), registerOpts (playable store opts), root (scratch root), home.
 */
export async function startPreview({ project, ref, repoRoot, refresh = false, root = resolveManagedScratchRoot(), home, build = defaultBuild, registerOpts, createdBy = null } = {}) {
  checkRef(ref);
  const tip = tipOf(repoRoot, ref);
  const prior = readPreview(project, ref, { home });
  const sha = prior && !refresh ? (prior.pinnedSha ?? prior.sha) : tip;
  if (prior && alive(prior.pid)) {
    if (prior.pinnedSha === sha) return { ...prior, reused: true, ...previewBadge({ project, ref, repoRoot, pinnedSha: sha, home }) };
    await stopPreview({ project, ref, home, root, keepRecord: true });
  }
  const unit = previewSlug(ref);
  const sc = createLocalScratch({ root, project, unit, branch: ref, repoRoot });
  assertManagedScratchPath(sc.path, root);
  try {
    if (existsSync(join(sc.path, ".git"))) git(sc.path, "checkout", "--detach", "--force", sha);
    else git(repoRoot, "worktree", "add", "--detach", "--force", sc.path, sha);
    writeFileSync(join(sc.path, SCRATCH_KEEP_MARKER), "ts7 serving preview\n"); // sweep guard: never removed while serving
    const nm = join(sc.path, "node_modules");
    if (!existsSync(nm) && existsSync(join(repoRoot, "node_modules"))) symlinkSync(join(repoRoot, "node_modules"), nm, "dir");
    const dist = join(sc.path, "dist");
    if (!(prior && prior.pinnedSha === sha && existsSync(join(dist, "index.html")))) await build(sc.path);
    if (!existsSync(join(dist, "index.html"))) throw new PreviewError("BUILD_FAILED", "build produced no dist/index.html");
    const port = await freePort();
    mkdirSync(stateDir(project, home), { recursive: true });
    const cfg = stateFile(project, ref, home).replace(/\.json$/, ".serve.json");
    writeFileSync(cfg, JSON.stringify({ project, ref, repoRoot, pinnedSha: sha, home: home ?? null }));
    const child = spawn(process.execPath, [SERVE, dist, String(port), cfg], { detached: true, stdio: "ignore" });
    child.unref();
    const url = `http://127.0.0.1:${port}/`;
    const reuseVersion = prior && prior.pinnedSha === sha ? prior.versionId : null;
    const versionId = reuseVersion ?? (await registerVersion({ project, commit: sha, kind: "worktree", branch: ref, label: `preview ${ref}@${sha.slice(0, 8)}`,
      runnablePath: sc.path, launchScript: url, createdBy, meta: { preview: true, pinned: true, port, url } }, registerOpts)).versionId;
    const rec = { project, ref, branch: ref, sha, pinnedSha: sha, pinnedAt: prior && prior.pinnedSha === sha ? prior.pinnedAt : new Date().toISOString(),
      port, url, pid: child.pid, versionId, scratch: sc.path, repoRoot, startedAt: new Date().toISOString() };
    writeFileSync(stateFile(project, ref, home), JSON.stringify(rec, null, 2));
    await waitListening(port);
    return { ...rec, ...previewBadge({ project, ref, repoRoot, pinnedSha: sha, home }) };
  } catch (e) {
    cleanupScratch(repoRoot, sc.path);
    throw e;
  }
}

function waitListening(port, tries = 50) {
  return new Promise((ok, no) => {
    const go = (n) => {
      const c = connect({ port, host: "127.0.0.1" });
      c.once("connect", () => { c.destroy(); ok(); });
      c.once("error", () => (n <= 0 ? no(new PreviewError("SERVE_FAILED", "preview server did not bind")) : setTimeout(() => go(n - 1), 100)));
    };
    go(tries);
  });
}

function defaultBuild(cwd) {
  execFileSync(process.execPath, [join(cwd, "node_modules", "vite", "bin", "vite.js"), "build"], { cwd, stdio: "ignore", timeout: 10 * 60_000 });
}

function cleanupScratch(repoRoot, scratchPath) {
  try { git(repoRoot, "worktree", "remove", "--force", scratchPath); } catch { /* not a registered worktree */ }
  rmSync(join(scratchPath, "node_modules"), { force: true }); // symlink only; never recurse into the repo's modules
  rmSync(scratchPath, { recursive: true, force: true });
  try { git(repoRoot, "worktree", "prune"); } catch {}
}

/** Kill the server, remove the scratch worktree and the state record. The playable-version record stays (history). */
export async function stopPreview({ project, ref, repoRoot, home, root = resolveManagedScratchRoot(), keepRecord = false } = {}) {
  const rec = readPreview(project, ref, { home });
  if (!rec) return { stopped: false };
  if (alive(rec.pid)) { try { process.kill(rec.pid, "SIGTERM"); } catch {} }
  assertManagedScratchPath(rec.scratch, root);
  cleanupScratch(repoRoot ?? rec.repoRoot, rec.scratch);
  if (!keepRecord) { rmSync(stateFile(project, ref, home), { force: true }); rmSync(stateFile(project, ref, home).replace(/\.json$/, ".serve.json"), { force: true }); }
  return { stopped: true, port: rec.port, scratch: rec.scratch };
}
