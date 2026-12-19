// TS2 One Chat Try/Ship (docs/PLAN_ONE_CHAT_TRY_SHIP.md): serve a BRANCH build on its own 127.0.0.1 port without touching the
// live runtime (no restart, no drain, nothing under ~/.vibesquad/runtime).
// Reuses: managed scratch (createLocalScratch, assertManagedScratchPath), registerVersion (playable-versions.mjs) for the
// registry, and the same `vite build` as `npm run build` (dist only; the live-runtime step sync-runtime is never run).
// State: <vibesquadHome>/branch-previews/<project>/<slug>.json { pid, port, url, sha, branch, versionId, scratch, startedAt }.
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { assertManagedScratchPath, createLocalScratch, resolveManagedScratchRoot, scratchNameOf } from "./managed-scratch.mjs";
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
  try { return JSON.parse(readFileSync(stateFile(project, ref, home), "utf8")); } catch { return null; }
}

export function listPreviews(project, { home } = {}) {
  const dir = stateDir(project, home);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")))
    .map((p) => ({ ...p, running: alive(p.pid) }));
}

/**
 * Build `ref` of the repo at repoRoot in a managed scratch worktree and serve it. Idempotent per ref: an already-running
 * preview at the same sha is returned as is; a moved ref rebuilds (stop + start).
 * Opts: build (test seam, default vite build), registerOpts (playable store opts), root (scratch root), home.
 */
export async function startPreview({ project, ref, repoRoot, root = resolveManagedScratchRoot(), home, build = defaultBuild, registerOpts, createdBy = null } = {}) {
  checkRef(ref);
  let sha;
  try { sha = git(repoRoot, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`); } catch { throw new PreviewError("BAD_REF", `unknown ref: ${ref}`); }
  const prior = readPreview(project, ref, { home });
  if (prior && alive(prior.pid)) {
    if (prior.sha === sha) return { ...prior, reused: true };
    await stopPreview({ project, ref, home, root });
  }
  const unit = previewSlug(ref);
  const sc = createLocalScratch({ root, project, unit, branch: ref, repoRoot });
  assertManagedScratchPath(sc.path, root);
  try {
    if (existsSync(join(sc.path, ".git"))) git(sc.path, "checkout", "--detach", "--force", sha);
    else git(repoRoot, "worktree", "add", "--detach", "--force", sc.path, sha);
    const nm = join(sc.path, "node_modules");
    if (!existsSync(nm) && existsSync(join(repoRoot, "node_modules"))) symlinkSync(join(repoRoot, "node_modules"), nm, "dir");
    await build(sc.path);
    const dist = join(sc.path, "dist");
    if (!existsSync(join(dist, "index.html"))) throw new PreviewError("BUILD_FAILED", "build produced no dist/index.html");
    const port = await freePort();
    const child = spawn(process.execPath, [SERVE, dist, String(port)], { detached: true, stdio: "ignore" });
    child.unref();
    const url = `http://127.0.0.1:${port}/`;
    const v = await registerVersion({ project, commit: sha, kind: "worktree", branch: ref, label: `preview ${ref}@${sha.slice(0, 8)}`,
      runnablePath: sc.path, launchScript: url, createdBy, meta: { preview: true, port, url } }, registerOpts);
    const rec = { project, ref, branch: ref, sha, port, url, pid: child.pid, versionId: v.versionId, scratch: sc.path, startedAt: new Date().toISOString() };
    mkdirSync(stateDir(project, home), { recursive: true });
    writeFileSync(stateFile(project, ref, home), JSON.stringify(rec, null, 2));
    await waitListening(port);
    return rec;
  } catch (e) {
    cleanupScratch(repoRoot, sc.path);
    throw e;
  }
}

function waitListening(port, tries = 50) {
  return new Promise((ok, no) => {
    const go = (n) => {
      const s = createServer();
      s.once("error", () => (n <= 0 ? no(new PreviewError("SERVE_FAILED", "preview server did not bind")) : setTimeout(() => go(n - 1), 100)));
      // bind success means NOT yet serving; the child holding the port makes this error (EADDRINUSE) = ready.
      s.listen(port, "127.0.0.1", () => s.close(() => (n <= 0 ? no(new PreviewError("SERVE_FAILED", "preview server did not bind")) : setTimeout(() => go(n - 1), 100))));
      s.once("error", () => ok());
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
export async function stopPreview({ project, ref, repoRoot, home, root = resolveManagedScratchRoot() } = {}) {
  const rec = readPreview(project, ref, { home });
  if (!rec) return { stopped: false };
  if (alive(rec.pid)) { try { process.kill(rec.pid, "SIGTERM"); } catch {} }
  assertManagedScratchPath(rec.scratch, root);
  cleanupScratch(repoRoot ?? resolve(rec.scratch, ".."), rec.scratch);
  rmSync(stateFile(project, ref, home), { force: true });
  return { stopped: true, port: rec.port, scratch: rec.scratch };
}
