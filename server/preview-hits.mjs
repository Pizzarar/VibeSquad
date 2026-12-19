// TS7 (docs/PLAN_ONE_CHAT_TRY_SHIP.md): hits found while trying a pinned branch preview. Each hit is tagged with the preview
// SHA it was found on; `verifyHit` re-runs its repro on the branch HEAD in a managed scratch worktree and auto-closes it when
// the repro passes. Store: <vibesquadHome>/preview-hits/<project>.json (never in the repo).
// The repro is an argv ARRAY run without a shell, so hit text can never inject a command. Allowed commands are a short list,
// args may not be absolute paths or contain `..`, cwd is the scratch worktree, the run has a timeout, a scrubbed env and its
// own process group (killed whole on timeout). Verifying runs the branch's OWN code (a repro script / npm script): same trust as
// running that branch's tests, which is why the allowlist is only `node <script in the worktree>` and `npm test|run <script>`.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join, sep } from "node:path";
import { updateJsonFile } from "./file-lock.mjs";
import { readFileSync } from "node:fs";
import { createLocalScratch, resolveManagedScratchRoot, scratchNameOf } from "./managed-scratch.mjs";
import { checkRef, runGrouped, scrubbedEnv } from "./preview-safe.mjs";
import { vibesquadHome } from "./teams-file.mjs";

export const REPRO_COMMANDS = Object.freeze(["node", "npm"]);
export const REPRO_TIMEOUT_MS = 120_000;

export class HitError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

/** Validate a repro argv; returns a clean copy or throws UNSAFE_REPRO. null = no repro (cannot be verified). */
export function checkRepro(repro) {
  if (repro === null || repro === undefined) return null;
  const bad = (why) => { throw new HitError("UNSAFE_REPRO", `unsafe repro: ${why}`); };
  if (!Array.isArray(repro) || repro.length < 1 || repro.length > 16) bad("expected an argv array of 1-16 strings");
  if (!repro.every((a) => typeof a === "string" && a.length > 0 && a.length <= 500 && !a.includes("\0"))) bad("every arg must be a non-empty string");
  if (!REPRO_COMMANDS.includes(repro[0])) bad(`command must be one of ${REPRO_COMMANDS.join(", ")}`);
  for (const a of repro.slice(1)) {
    if (/^(\/|[A-Za-z]:[\\/]|\\\\|~)/.test(a) || a.split(/[\\/]+/).includes("..") || a.includes("=/") && /^-/.test(a) && /=(\/|~)/.test(a)) bad(`path escapes the worktree: ${a}`);
  }
  if (repro[0] === "node") {
    if (repro.length < 2 || repro[1].startsWith("-")) bad("node needs a script path first (no flags such as -e/-p/--require/--import/--loader)");
  } else if (repro[0] === "npm") {
    const okTest = repro.length === 2 && repro[1] === "test";
    const okRun = repro.length === 3 && repro[1] === "run" && /^[A-Za-z0-9][A-Za-z0-9:_-]{0,60}$/.test(repro[2]);
    if (!okTest && !okRun) bad("npm only as `npm test` or `npm run <script>` (no flags)");
  }
  return [...repro];
}

const storeFile = (project, home) => join(home ?? vibesquadHome(), "preview-hits", scratchNameOf(project, "project") + ".json");
const emptyStore = (project) => ({ schemaVersion: 1, project, hits: [] });

function read(project, home) {
  try { return JSON.parse(readFileSync(storeFile(project, home), "utf8")); } catch { return emptyStore(project); }
}

async function change(project, home, fn) {
  const file = storeFile(project, home);
  mkdirSync(join(file, ".."), { recursive: true });
  let out;
  await updateJsonFile(file, (s) => { out = fn(s); }, { fallback: emptyStore(project) });
  return out;
}

export function listHits(project, { ref, status, home } = {}) {
  return read(project, home).hits.filter((h) => (!ref || h.ref === ref) && (!status || h.status === status));
}

/** Record a hit against the preview SHA it was seen on. `repro` is an argv array or null. */
export async function addHit({ project, ref, sha, text, repro = null, home }) {
  checkRef(ref);
  if (!/^[0-9a-f]{7,40}$/i.test(sha ?? "")) throw new HitError("BAD_SHA", "hit needs the preview sha it was found on");
  if (typeof text !== "string" || !text.trim() || text.length > 4000) throw new HitError("BAD_TEXT", "hit text required (max 4000 chars)");
  const clean = checkRepro(repro);
  const hit = { id: `hit_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`, project, ref, sha: sha.toLowerCase(), text,
    repro: clean, status: "open", createdAt: new Date().toISOString(), resolvedAt: null, resolvedSha: null, lastVerify: null };
  await change(project, home, (s) => { s.hits.push(hit); });
  return hit;
}

const git = (cwd, ...a) => spawnSync("git", a, { cwd, encoding: "utf8" });
const isAncestor = (repoRoot, a, b) => git(repoRoot, "merge-base", "--is-ancestor", a, b).status === 0;

/**
 * M for the badge: resolved hits of this ref whose resolvedSha is reachable from the branch tip but is NOT the pin or one of
 * its ancestors (a fix that landed before the pin is already in the owner's build; a fix after --refresh is too).
 */
export function resolvedSince(project, ref, pinnedSha, { home, repoRoot, tip } = {}) {
  if (!repoRoot || !tip || !pinnedSha) return 0;
  return listHits(project, { ref, status: "resolved", home })
    .filter((h) => h.resolvedSha && isAncestor(repoRoot, h.resolvedSha, tip) && !isAncestor(repoRoot, h.resolvedSha, pinnedSha)).length;
}

const insideReal = (root, p) => { try { const r = realpathSync(root), q = realpathSync(p); return q === r || q.startsWith(r + sep); } catch { return false; } };

const defaultRun = (argv, cwd, timeoutMs, runDir) => {
  const env = scrubbedEnv(runDir ?? join(cwd, ".vs-run"));
  return runGrouped(argv, { cwd, env, timeoutMs });
};

/**
 * Re-run hit `id`'s repro on the CURRENT tip of its ref (scratch worktree, detached). Exit 0 = the problem no longer
 * reproduces -> status resolved (resolvedSha = tip). Otherwise it stays open and lastVerify records the attempt.
 */
export async function verifyHit({ project, id, repoRoot, root = resolveManagedScratchRoot(), home, run = defaultRun, timeoutMs = REPRO_TIMEOUT_MS }) {
  const hit = read(project, home).hits.find((h) => h.id === id);
  if (!hit) throw new HitError("NO_HIT", `unknown hit ${id}`);
  if (!hit.repro) throw new HitError("NO_REPRO", "hit has no repro to verify");
  const argv = checkRepro(hit.repro); // re-validate: the store file is not trusted
  checkRef(hit.ref);
  const tip = git(repoRoot, "rev-parse", "--verify", "--quiet", `${hit.ref}^{commit}`);
  if (tip.status !== 0) throw new HitError("BAD_REF", `ref ${hit.ref} no longer resolves`);
  const sha = tip.stdout.trim();
  const unit = scratchNameOf(`verify-${hit.id}`, "unit");
  const sc = createLocalScratch({ root, project, unit, branch: hit.ref, repoRoot });
  let result;
  try {
    const wt = git(repoRoot, "worktree", "add", "--detach", "--force", sc.path, sha);
    if (wt.status !== 0) throw new HitError("WORKTREE_FAILED", wt.stderr.trim());
    const nm = join(sc.path, "node_modules");
    if (!existsSync(nm) && existsSync(join(repoRoot, "node_modules"))) symlinkSync(join(repoRoot, "node_modules"), nm, "dir");
    const script = argv[0] === "node" ? join(sc.path, argv[1]) : null;
    if (script && existsSync(script) && !insideReal(sc.path, script)) throw new HitError("UNSAFE_REPRO", "unsafe repro: script resolves outside the worktree");
    result = script && !existsSync(script) ? { code: 1, timedOut: false } : await run(argv, sc.path, timeoutMs, join(sc.path, ".vs-run"));
  } finally {
    rmSync(join(sc.path, "node_modules"), { force: true });
    git(repoRoot, "worktree", "remove", "--force", sc.path);
    rmSync(sc.path, { recursive: true, force: true });
    git(repoRoot, "worktree", "prune");
  }
  const passed = result.code === 0;
  const at = new Date().toISOString();
  return change(project, home, (s) => {
    const h = s.hits.find((x) => x.id === id);
    h.lastVerify = { sha, at, code: result.code, timedOut: Boolean(result.timedOut), passed };
    if (passed && h.status === "open") { h.status = "resolved"; h.resolvedAt = at; h.resolvedSha = sha; }
    return { ...h };
  });
}

/** Verify every open hit of a ref that has a repro; returns the updated hits. */
export async function verifyOpenHits({ project, ref, ...rest }) {
  const out = [];
  for (const h of listHits(project, { ref, status: "open", home: rest.home })) if (h.repro) out.push(await verifyHit({ project, id: h.id, ...rest }));
  return out;
}
