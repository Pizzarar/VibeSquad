// TS7 (docs/PLAN_ONE_CHAT_TRY_SHIP.md): hits found while trying a pinned branch preview. Each hit is tagged with the preview
// SHA it was found on; `verifyHit` re-runs its repro on the branch HEAD in a managed scratch worktree and auto-closes it when
// the repro passes. Store: <vibesquadHome>/preview-hits/<project>.json (never in the repo).
// The repro is an argv ARRAY run without a shell, so hit text can never inject a command. Allowed commands are a short list,
// args may not be absolute paths or contain `..`, cwd is the scratch worktree, the run has a timeout, a scrubbed env and its
// own process group (killed whole on timeout). Verifying runs the branch's OWN code (a repro script / npm script): same trust as
// running that branch's tests, which is why the allowlist is only `node <script in the worktree>` and `npm test|run <script>`.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join, sep } from "node:path";
import { appendVsLogEntry } from "./brainstorm.mjs";
import { updateJsonFile } from "./file-lock.mjs";
import { createLocalScratch, resolveManagedScratchRoot, scratchNameOf } from "./managed-scratch.mjs";
import { checkRef, runGrouped, scrubbedEnv } from "./preview-safe.mjs";
import { vibesquadHome } from "./teams-file.mjs";

export const REPRO_COMMANDS = Object.freeze(["node", "npm"]);
export const REPRO_TIMEOUT_MS = 120_000;
export const HIT_INTENTS = Object.freeze(["note", "apply"]);
export const HIT_BUCKETS = Object.freeze(["keep", "change", "next"]);

const META_STRING_CAPS = Object.freeze({
  origin: 128,
  reportId: 128,
  versionId: 128,
  buildId: 128,
  target: 128,
  scene: 512,
  screenshotRef: 512,
  commitmentId: 128,
});
const META_RECENT_ACTIONS_MAX = 20;
const META_ACTION_LEN_MAX = 160;
const META_BOOKMARK_SCENE_MAX = 512;
const META_BOOKMARK_ENCOUNTER_MAX = 160;
const HEX_SHA = /^[0-9a-f]{7,40}$/i;

export class HitError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const isPlainObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const cleanStr = (v, max) => (typeof v === "string" && v.trim() && !v.includes("\0") ? v.slice(0, max) : undefined);

/**
 * Loosely validate optional TS7b hit metadata. Unknown or invalid fields are dropped (never throws / never rejects a report).
 * Returns a clean object with at least one field, or null when nothing valid remains.
 */
export function sanitizeHitMeta(meta) {
  if (!isPlainObj(meta)) return null;
  const out = {};
  for (const [key, max] of Object.entries(META_STRING_CAPS)) {
    if (!Object.hasOwn(meta, key)) continue;
    const val = cleanStr(meta[key], max);
    if (val !== undefined) out[key] = val;
  }
  if (Object.hasOwn(meta, "intent") && HIT_INTENTS.includes(meta.intent)) out.intent = meta.intent;
  if (Object.hasOwn(meta, "bucket") && HIT_BUCKETS.includes(meta.bucket)) out.bucket = meta.bucket;
  if (Object.hasOwn(meta, "recentActions") && Array.isArray(meta.recentActions)) {
    const actions = [];
    for (const item of meta.recentActions) {
      const s = cleanStr(item, META_ACTION_LEN_MAX);
      if (s !== undefined) actions.push(s);
    }
    if (actions.length) out.recentActions = actions.slice(-META_RECENT_ACTIONS_MAX);
  }
  if (Object.hasOwn(meta, "bookmark") && isPlainObj(meta.bookmark)) {
    const scene = Object.hasOwn(meta.bookmark, "scene") ? cleanStr(meta.bookmark.scene, META_BOOKMARK_SCENE_MAX) : undefined;
    if (scene !== undefined) {
      const bm = { scene };
      if (Object.hasOwn(meta.bookmark, "encounterId")) {
        const enc = cleanStr(meta.bookmark.encounterId, META_BOOKMARK_ENCOUNTER_MAX);
        if (enc !== undefined) bm.encounterId = enc;
      }
      out.bookmark = bm;
    }
  }
  return Object.keys(out).length ? out : null;
}

const resolvedListeners = new Set();

/** Register a callback invoked whenever a hit flips from open -> resolved. Returns an unsubscribe function. */
export function onHitResolved(fn) {
  if (typeof fn !== "function") throw new TypeError("onHitResolved listener must be a function");
  resolvedListeners.add(fn);
  return () => { resolvedListeners.delete(fn); };
}

const defaultLog = (ev, { home, lane }) => appendVsLogEntry({
  teamId: ev.project,
  laneId: lane ?? ev.project,
  agent: "preview-hits",
  type: "metric",
  text: `hit-resolved id=${ev.id} resolvedSha=${ev.resolvedSha} ref=${ev.ref}${ev.meta?.reportId ? ` reportId=${ev.meta.reportId}` : ""}`,
  refs: [ev.id, ...(ev.meta?.reportId ? [ev.meta.reportId] : [])],
}, { homeDir: home ?? vibesquadHome() });

function emitHitResolved(hit, { home, lane, onResolved, log = defaultLog } = {}) {
  const event = {
    id: hit.id,
    project: hit.project,
    ref: hit.ref,
    sha: hit.sha,
    resolvedSha: hit.resolvedSha,
    resolvedAt: hit.resolvedAt,
    ...(hit.meta ? { meta: hit.meta } : {}),
  };
  if (typeof log === "function") {
    try { log(event, { home, lane }); } catch { /* log failure never breaks hit resolution */ }
  }
  if (typeof onResolved === "function") {
    try { onResolved(event); } catch { /* listener failure never breaks hit resolution */ }
  }
  for (const fn of resolvedListeners) {
    try { fn(event); } catch { /* listener failure never breaks hit resolution */ }
  }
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

/** Record a hit against the preview SHA it was seen on. `repro` is an argv array or null. Optional `meta` is loosely validated. */
export async function addHit({ project, ref, sha, text, repro = null, meta = null, home }) {
  checkRef(ref);
  if (!HEX_SHA.test(sha ?? "")) throw new HitError("BAD_SHA", "hit needs the preview sha it was found on");
  if (typeof text !== "string" || !text.trim() || text.length > 4000) throw new HitError("BAD_TEXT", "hit text required (max 4000 chars)");
  const clean = checkRepro(repro);
  const cleanMeta = sanitizeHitMeta(meta);
  const hit = { id: `hit_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`, project, ref, sha: sha.toLowerCase(), text,
    repro: clean, ...(cleanMeta ? { meta: cleanMeta } : {}), status: "open", createdAt: new Date().toISOString(), resolvedAt: null, resolvedSha: null, lastVerify: null };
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
export async function verifyHit({ project, id, repoRoot, root = resolveManagedScratchRoot(), home, run = defaultRun, timeoutMs = REPRO_TIMEOUT_MS, lane, onResolved, log = defaultLog }) {
  const hit = read(project, home).hits.find((h) => h.id === id);
  if (!hit) throw new HitError("NO_HIT", `unknown hit ${id}`);
  if (!hit.repro) throw new HitError("NO_REPRO", "hit has no repro to verify");
  const argv = checkRepro(hit.repro); // re-validate: the store file is not trusted
  checkRef(hit.ref);
  const tip = git(repoRoot, "rev-parse", "--verify", "--quiet", `${hit.ref}^{commit}`);
  if (tip.status !== 0) throw new HitError("BAD_REF", `ref ${hit.ref} no longer resolves`);
  const sha = tip.stdout.trim().toLowerCase();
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
  let flipped = false;
  const updated = await change(project, home, (s) => {
    const h = s.hits.find((x) => x.id === id);
    if (!h) throw new HitError("NO_HIT", `unknown hit ${id}`);
    h.lastVerify = { sha, at, code: result.code, timedOut: Boolean(result.timedOut), passed };
    if (passed && h.status === "open") { h.status = "resolved"; h.resolvedAt = at; h.resolvedSha = sha; flipped = true; }
    return { ...h };
  });
  if (flipped) emitHitResolved(updated, { home, lane, onResolved, log });
  return updated;
}

/**
 * Resolve a hit without running a repro (e.g. a riff/playtest hit with `repro: null`) by supplying an explicit hex fix SHA.
 * Emits the `resolved` event (vs log + callbacks) only when the hit flips open -> resolved.
 */
export async function resolveHit({ project, id, resolvedSha, home, lane, onResolved, log = defaultLog }) {
  if (typeof resolvedSha !== "string" || !HEX_SHA.test(resolvedSha)) {
    throw new HitError("BAD_SHA", "resolvedSha must be a 7-40 char hex commit SHA");
  }
  const cleanSha = resolvedSha.toLowerCase();
  const at = new Date().toISOString();
  let flipped = false;
  const updated = await change(project, home, (s) => {
    const h = s.hits.find((x) => x.id === id);
    if (!h) throw new HitError("NO_HIT", `unknown hit ${id}`);
    if (h.status === "open") {
      h.status = "resolved";
      h.resolvedAt = at;
      h.resolvedSha = cleanSha;
      flipped = true;
    }
    return { ...h };
  });
  if (flipped) emitHitResolved(updated, { home, lane, onResolved, log });
  return updated;
}

/** Verify every open hit of a ref that has a repro; returns the updated hits. */
export async function verifyOpenHits({ project, ref, ...rest }) {
  const out = [];
  for (const h of listHits(project, { ref, status: "open", home: rest.home })) if (h.repro) out.push(await verifyHit({ project, id: h.id, ...rest }));
  return out;
}
