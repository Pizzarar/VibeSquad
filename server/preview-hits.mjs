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
import { readPreview } from "./branch-preview.mjs";
import { commitmentLedgerPath, getCommitment, listCommitments, shasMatch, syncResolvedHitToCommitments } from "./commitments.mjs";
import { updateJsonFile } from "./file-lock.mjs";
import { assertManagedScratchPath, createLocalScratch, resolveManagedScratchRoot, scratchNameOf } from "./managed-scratch.mjs";
import { checkRef, runGrouped, scrubbedEnv } from "./preview-safe.mjs";
import { vibesquadHome } from "./teams-file.mjs";
import {
  cancelDeferredScratchCleanup,
  guardScratchWorktreeRemoval,
  pruneWorktreeEntry,
  scheduleDeferredScratchCleanup,
} from "./team-worktrees.mjs";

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
  lane: 128,
  laneId: 128,
});
const META_RECENT_ACTIONS_MAX = 20;
const META_ACTION_LEN_MAX = 160;
const META_BOOKMARK_SCENE_MAX = 512;
const META_BOOKMARK_ENCOUNTER_MAX = 160;
const HEX_SHA = /^[0-9a-f]{7,40}$/i;
const COMMITMENT_ID_VALUE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export class HitError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const isPlainObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const cleanStr = (v, max) => (typeof v === "string" && v.trim() && !v.includes("\0") ? v.slice(0, max) : undefined);

function cleanCommitmentId(v) {
  if (typeof v !== "string" || v.includes("\0")) return undefined;
  const trimmed = v.trim();
  return COMMITMENT_ID_VALUE_RE.test(trimmed) ? trimmed : undefined;
}

/**
 * Loosely validate optional TS7b hit metadata. Unknown or invalid fields are dropped (never throws / never rejects a report).
 * Returns a clean object with at least one field, or null when nothing valid remains.
 */
export function sanitizeHitMeta(meta) {
  if (!isPlainObj(meta)) return null;
  const out = {};
  for (const [key, max] of Object.entries(META_STRING_CAPS)) {
    if (!Object.hasOwn(meta, key)) continue;
    const val = key === "commitmentId" ? cleanCommitmentId(meta[key]) : cleanStr(meta[key], max);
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
  text: `hit-resolved id=${ev.id} resolvedSha=${ev.resolvedSha} ref=${ev.ref}${ev.commitmentId ? ` commitmentId=${ev.commitmentId}` : ""}${ev.meta?.reportId ? ` reportId=${ev.meta.reportId}` : ""}`,
  refs: [ev.id, ...(ev.commitmentId ? [ev.commitmentId] : []), ...(ev.meta?.reportId ? [ev.meta.reportId] : [])],
}, { homeDir: home ?? vibesquadHome() });

function resolveEffectiveLane(hit, fallbackLane) {
  return cleanStr(hit?.lane, 128)
    ?? cleanStr(hit?.meta?.laneId, 128)
    ?? cleanStr(hit?.meta?.lane, 128)
    ?? cleanStr(fallbackLane, 128);
}

function buildResolvedEvent(hit, { lane } = {}) {
  const commitmentId = hit.commitmentId ?? hit.meta?.commitmentId;
  const effectiveLane = resolveEffectiveLane(hit, lane);
  return {
    id: hit.id,
    project: hit.project,
    ref: hit.ref,
    sha: hit.sha,
    resolvedSha: hit.resolvedSha,
    resolvedAt: hit.resolvedAt,
    ...(commitmentId ? { commitmentId } : {}),
    ...(effectiveLane ? { lane: effectiveLane } : {}),
    ...(hit.meta ? { meta: hit.meta } : {}),
  };
}

function emitHitResolved(hit, { home, lane, onResolved, log = defaultLog } = {}) {
  const event = buildResolvedEvent(hit, { lane });
  if (typeof log === "function") {
    try { log(event, { home, lane: event.lane }); } catch { /* log failure never breaks hit resolution */ }
  }
  if (typeof onResolved === "function") {
    try { onResolved(event); } catch { /* listener failure never breaks hit resolution */ }
  }
  for (const fn of resolvedListeners) {
    try { fn(event); } catch { /* listener failure never breaks hit resolution */ }
  }
  return event;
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

/** Reading never throws: an unreadable file or one of the wrong shape has no hits, and an entry that is not a hit is left out. */
function read(project, home) {
  try {
    const store = JSON.parse(readFileSync(storeFile(project, home), "utf8"));
    return { ...store, hits: store.hits.filter(isPlainObj) };
  } catch { return emptyStore(project); }
}

async function change(project, home, fn) {
  const file = storeFile(project, home);
  mkdirSync(join(file, ".."), { recursive: true });
  let out;
  await updateJsonFile(file, (s) => {
    // Refuse rather than start over: the file may still hold saved hits that a person can recover.
    if (!Array.isArray(s?.hits)) throw new HitError("BAD_STORE", "the saved hits file is damaged; nothing was changed");
    // `fn` sees only real hits, as read() does; the other entries stay where they are and new hits go after them.
    const stored = s.hits, hits = stored.filter(isPlainObj), known = hits.length;
    s.hits = hits;
    out = fn(s);
    s.hits = [...stored, ...hits.slice(known)];
  }, { fallback: emptyStore(project) });
  return out;
}

export function listHits(project, { ref, status, home } = {}) {
  return read(project, home).hits.filter((h) => (!ref || h.ref === ref) && (!status || h.status === status));
}

/** Record a hit against the preview SHA it was seen on. `repro` is an argv array or null. Optional `meta` is loosely validated. */
export async function addHit({ project, ref, sha, text, repro = null, meta = null, commitmentId, lane, home }) {
  checkRef(ref);
  if (!HEX_SHA.test(sha ?? "")) throw new HitError("BAD_SHA", "hit needs the preview sha it was found on");
  if (typeof text !== "string" || !text.trim() || text.length > 4000) throw new HitError("BAD_TEXT", "hit text required (max 4000 chars)");
  let explicitCommitmentId;
  if (commitmentId !== undefined && commitmentId !== null) {
    explicitCommitmentId = cleanCommitmentId(commitmentId);
    if (!explicitCommitmentId) throw new HitError("BAD_COMMITMENT_ID", "invalid commitmentId");
  }
  const clean = checkRepro(repro);
  const cleanMeta = sanitizeHitMeta(meta);
  const persistedCommitmentId = explicitCommitmentId ?? cleanMeta?.commitmentId;
  const persistedLane = cleanStr(lane, 128) ?? cleanMeta?.laneId ?? cleanMeta?.lane;
  const hit = { id: `hit_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`, project, ref, sha: sha.toLowerCase(), text,
    repro: clean, ...(persistedCommitmentId ? { commitmentId: persistedCommitmentId } : {}), ...(persistedLane ? { lane: persistedLane } : {}), ...(cleanMeta ? { meta: cleanMeta } : {}),
    status: "open", createdAt: new Date().toISOString(), resolvedAt: null, resolvedSha: null, lastVerify: null };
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
    .filter((h) => typeof h.resolvedSha === "string" && h.resolvedSha && isAncestor(repoRoot, h.resolvedSha, tip) && !isAncestor(repoRoot, h.resolvedSha, pinnedSha)).length;
}

const insideReal = (root, p) => { try { const r = realpathSync(root), q = realpathSync(p); return q === r || q.startsWith(r + sep); } catch { return false; } };

const defaultRun = (argv, cwd, timeoutMs, runDir) => {
  const env = scrubbedEnv(runDir ?? join(cwd, ".vs-run"));
  return runGrouped(argv, { cwd, env, timeoutMs });
};

const validBuildRev = (v) => (Number.isSafeInteger(v) && v > 0 ? v : undefined);

function observeBuildRevisions(hit, { home, lane } = {}) {
  const rootDir = home ?? vibesquadHome();
  const teamId = typeof hit?.project === "string" ? hit.project.trim().toLowerCase() : "";
  const laneId = typeof lane === "string" ? lane.trim().toLowerCase() : "";
  if (!teamId || !laneId) return { maxRev: undefined, byCommitmentId: null };
  const scope = { teamId, laneId };
  const opts = { rootDir };
  try {
    if (!existsSync(commitmentLedgerPath(scope, opts))) return { maxRev: undefined, byCommitmentId: {} };
    const cmtId = hit.commitmentId ?? hit.meta?.commitmentId;
    if (typeof cmtId === "string" && cmtId.trim()) {
      const c = getCommitment(scope, cmtId.trim(), opts);
      const rev = c ? (validBuildRev(c.buildRevision) ?? validBuildRev(c.revision)) : undefined;
      return { maxRev: rev, byCommitmentId: rev !== undefined ? { [c.id]: rev } : {} };
    }
    const candidates = listCommitments(scope, { state: "building" }, opts).filter(
      (c) => c.previewRef === hit.ref || (!c.previewRef && c.ref === hit.ref),
    );
    const byCommitmentId = {};
    let maxRev;
    for (const c of candidates) {
      const rev = validBuildRev(c.buildRevision) ?? validBuildRev(c.revision);
      if (rev !== undefined) {
        byCommitmentId[c.id] = rev;
        if (maxRev === undefined || rev > maxRev) maxRev = rev;
      }
    }
    return { maxRev, byCommitmentId };
  } catch {
    return { maxRev: undefined, byCommitmentId: null };
  }
}

function observeBuildRevision(hit, { home, lane } = {}) {
  return observeBuildRevisions(hit, { home, lane }).maxRev;
}

function resolveCurrentPreviewStamp(hit, { project, previewRef, getCurrentStampCommit, home } = {}) {
  if (typeof getCurrentStampCommit === "function") {
    const stamp = getCurrentStampCommit();
    return typeof stamp === "string" && HEX_SHA.test(stamp.trim()) ? stamp.trim().toLowerCase() : null;
  }
  const ref = (typeof previewRef === "string" && previewRef.trim()) ? previewRef.trim() : hit?.ref;
  if (!project || !ref) return null;
  try {
    const preview = readPreview(project, ref, { home });
    const stamp = preview?.pinnedSha;
    return typeof stamp === "string" && HEX_SHA.test(stamp.trim()) ? stamp.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

function hasDemotedSyncedCommitment(hit, { home, lane } = {}) {
  const rootDir = home ?? vibesquadHome();
  const teamId = typeof hit?.project === "string" ? hit.project.trim().toLowerCase() : "";
  const laneId = resolveEffectiveLane(hit, lane);
  if (!teamId || !laneId) return false;
  const scope = { teamId, laneId: laneId.trim().toLowerCase() };
  const opts = { rootDir };
  try {
    if (!existsSync(commitmentLedgerPath(scope, opts))) return false;
    const ids = new Set();
    const explicitId = hit.commitmentId ?? hit.meta?.commitmentId;
    if (typeof explicitId === "string" && explicitId.trim()) ids.add(explicitId.trim());
    if (Array.isArray(hit.commitmentSync?.updatedIds)) {
      for (const id of hit.commitmentSync.updatedIds) {
        if (typeof id === "string" && id.trim()) ids.add(id.trim());
      }
    }
    if (ids.size > 0) {
      for (const id of ids) {
        const c = getCommitment(scope, id, opts);
        if (c?.state === "building") return true;
      }
      return false;
    }
    return listCommitments(scope, { state: "building" }, opts).some(
      (c) => c.previewRef === hit.ref || (!c.previewRef && c.ref === hit.ref),
    );
  } catch {
    return false;
  }
}

async function finalizeResolvedCommitmentSync(
  updated,
  { project, id, home, lane, onResolved, log, buildRevision, previewRef, getCurrentStampCommit, syncCommitments = syncResolvedHitToCommitments, flipped, revisionMismatched = false, allowedCommitmentIds = null, retrySynced = false, requireCandidateSnapshot = false, preRunCandidateSnapshotValid = true },
) {
  if (updated.status !== "resolved") return updated;
  const effectiveLane = resolveEffectiveLane(updated, lane);
  const boundBuildRevision = validBuildRev(updated.buildRevision) ?? validBuildRev(updated.meta?.buildRevision);
  const requestedBuildRevision = validBuildRev(buildRevision) ?? buildRevision;
  const observedBuildRevision = validBuildRev(updated.resolvedBuildRevision);
  const canReuseObservedRevision = !flipped
    && boundBuildRevision === undefined
    && observedBuildRevision !== undefined
    && validBuildRev(requestedBuildRevision) === observedBuildRevision;
  const unboundRefused = !flipped
    && boundBuildRevision === undefined
    && validBuildRev(requestedBuildRevision) !== undefined
    && !canReuseObservedRevision;
  const effectiveBuildRevision = boundBuildRevision ?? (unboundRefused || revisionMismatched ? undefined : requestedBuildRevision);
  let effectiveAllowedIds = Array.isArray(allowedCommitmentIds) ? allowedCommitmentIds : null;
  let effectiveRevisionMismatched = revisionMismatched;
  if (
    effectiveAllowedIds === null
    && updated.resolvedBuildRevisions
    && typeof updated.resolvedBuildRevisions === "object"
    && !Array.isArray(updated.resolvedBuildRevisions)
  ) {
    const revToMatch = validBuildRev(effectiveBuildRevision);
    if (revToMatch !== undefined) {
      effectiveAllowedIds = Object.entries(updated.resolvedBuildRevisions)
        .filter(([, rev]) => rev === revToMatch)
        .map(([cid]) => cid);
      if (effectiveAllowedIds.length === 0 && Object.keys(updated.resolvedBuildRevisions).length > 0) {
        effectiveRevisionMismatched = true;
      }
    }
  }
  const event = flipped
    ? emitHitResolved(updated, { home, lane: effectiveLane, onResolved, log })
    : buildResolvedEvent(updated, { lane: effectiveLane });
  if (!flipped && !retrySynced && updated.commitmentSync?.status === "synced") {
    return updated;
  }
  const missingCandidateSnapshot = !preRunCandidateSnapshotValid
    || (requireCandidateSnapshot && !Array.isArray(effectiveAllowedIds));
  const syncAt = new Date().toISOString();
  let nextSync;
  if (effectiveRevisionMismatched) {
    nextSync = {
      status: "pending",
      at: syncAt,
      skipped: ["build_revision_mismatch"],
    };
  } else if (unboundRefused) {
    nextSync = {
      status: "pending",
      at: syncAt,
      skipped: ["unbound_build_revision"],
    };
  } else if (missingCandidateSnapshot) {
    nextSync = {
      status: "pending",
      at: syncAt,
      skipped: ["missing_candidate_snapshot"],
    };
  } else {
    try {
      const res = await syncCommitments(event, {
        home: home ?? vibesquadHome(),
        lane: effectiveLane,
        buildRevision: effectiveBuildRevision,
        previewRef,
        getCurrentStampCommit,
        ...(Array.isArray(effectiveAllowedIds) ? { allowedCommitmentIds: effectiveAllowedIds } : {}),
      });
      const skippedReasons = Array.isArray(res?.skipped) ? res.skipped.map((s) => s.reason).filter(Boolean) : [];
      const updatedIds = Array.isArray(res?.updated) ? res.updated.map((c) => c.id).filter(Boolean) : [];
      const retryableReasons = new Set(["missing_scope", "missing_build_revision", "stamp_mismatch", "missing_stamp", "stale_build_revision", "stale_revision"]);
      const synced = updatedIds.length > 0 || !skippedReasons.some((r) => retryableReasons.has(r));
      nextSync = {
        status: synced ? "synced" : "pending",
        at: syncAt,
        ...(updatedIds.length ? { updatedIds } : {}),
        ...(skippedReasons.length ? { skipped: skippedReasons } : {}),
      };
    } catch (err) {
      nextSync = {
        status: "failed",
        at: syncAt,
        error: err?.message ?? String(err),
      };
    }
  }
  try {
    return await change(project, home, (s) => {
      const h = s.hits.find((x) => x.id === id);
      if (!h) return updated;
      h.commitmentSync = nextSync;
      if (validBuildRev(h.buildRevision) === undefined && validBuildRev(effectiveBuildRevision) !== undefined) {
        h.buildRevision = effectiveBuildRevision;
      }
      return { ...h };
    });
  } catch {
    return {
      ...updated,
      commitmentSync: nextSync,
      ...(validBuildRev(updated.buildRevision) === undefined && validBuildRev(effectiveBuildRevision) !== undefined
        ? { buildRevision: effectiveBuildRevision }
        : {}),
    };
  }
}

/**
 * Re-run hit `id`'s repro on the CURRENT tip of its ref, or on verifySha during preview-pin recovery (scratch worktree,
 * detached). Exit 0 = the problem no longer reproduces -> status resolved. Otherwise it stays open and lastVerify records the attempt.
 */
export async function verifyHit({ project, id, repoRoot, root = resolveManagedScratchRoot(), home, run = defaultRun, timeoutMs = REPRO_TIMEOUT_MS, lane, onResolved, log = defaultLog, buildRevision, previewRef, getCurrentStampCommit, syncCommitments, verifySha }) {
  const hit = read(project, home).hits.find((h) => h.id === id);
  if (!hit) throw new HitError("NO_HIT", `unknown hit ${id}`);
  if (!hit.repro) throw new HitError("NO_REPRO", "hit has no repro to verify");
  const argv = checkRepro(hit.repro); // re-validate: the store file is not trusted
  checkRef(hit.ref);
  if (verifySha !== undefined && (typeof verifySha !== "string" || !HEX_SHA.test(verifySha))) {
    throw new HitError("BAD_SHA", "verifySha must be a 7-40 char hex commit SHA");
  }
  const verifyTarget = verifySha ?? hit.ref;
  const tip = git(repoRoot, "rev-parse", "--verify", "--quiet", `${verifyTarget}^{commit}`);
  if (tip.status !== 0) throw new HitError("BAD_REF", `ref ${verifyTarget} no longer resolves`);
  const sha = tip.stdout.trim().toLowerCase();
  const requestedRev = validBuildRev(buildRevision);
  const effectiveLane = resolveEffectiveLane(hit, lane);
  const observed = observeBuildRevisions(hit, { home, lane: effectiveLane });
  const observedRev = observed.maxRev;
  const effectiveRevForMatch = requestedRev ?? validBuildRev(hit.buildRevision) ?? validBuildRev(hit.meta?.buildRevision);
  let allowedCommitmentIds = null;
  let revisionMismatched = false;
  if (effectiveRevForMatch !== undefined && observed.byCommitmentId !== null) {
    allowedCommitmentIds = Object.entries(observed.byCommitmentId)
      .filter(([, rev]) => rev === effectiveRevForMatch)
      .map(([cid]) => cid);
    revisionMismatched = Object.keys(observed.byCommitmentId).length > 0 && allowedCommitmentIds.length === 0;
  }
  const demoted = hit.status === "resolved"
    && hit.commitmentSync?.status === "synced"
    && hasDemotedSyncedCommitment(hit, { home, lane: effectiveLane });
  const unit = scratchNameOf(`verify-${hit.id}`, "unit");
  const sc = createLocalScratch({ root, project, unit, branch: hit.ref, repoRoot });
  cancelDeferredScratchCleanup(sc.path);
  let result;
  const cleanupVerifyScratch = (defer = true) => {
    const guard = guardScratchWorktreeRemoval(sc.path, { env: home ? { ...process.env, VIBESQUAD_HOME: home } : process.env });
    if (!guard.ok) {
      if (defer) {
        scheduleDeferredScratchCleanup(sc.path, () => cleanupVerifyScratch(false));
      }
      return { removed: false, reason: guard.reason, holdingAgentIds: guard.holdingAgentIds };
    }
    cancelDeferredScratchCleanup(sc.path);
    try {
      let targetPath;
      try {
        targetPath = assertManagedScratchPath(sc.path, root).real;
      } catch (e) {
        if (e?.code === "ENOENT") return { removed: true };
        return { removed: false, reason: e?.code ?? "unsafe-scratch" };
      }
      rmSync(join(targetPath, "node_modules"), { force: true });
      git(repoRoot, "worktree", "remove", "--force", targetPath);
      rmSync(targetPath, { recursive: true, force: true });
      pruneWorktreeEntry(repoRoot, targetPath);
      return { removed: true };
    } finally {
      guard.release();
    }
  };
  try {
    const wt = git(repoRoot, "worktree", "add", "--detach", "--force", sc.path, sha);
    if (wt.status !== 0) throw new HitError("WORKTREE_FAILED", wt.stderr.trim());
    const nm = join(sc.path, "node_modules");
    if (!existsSync(nm) && existsSync(join(repoRoot, "node_modules"))) symlinkSync(join(repoRoot, "node_modules"), nm, "dir");
    const script = argv[0] === "node" ? join(sc.path, argv[1]) : null;
    if (script && existsSync(script) && !insideReal(sc.path, script)) throw new HitError("UNSAFE_REPRO", "unsafe repro: script resolves outside the worktree");
    result = script && !existsSync(script) ? { code: 1, timedOut: false } : await run(argv, sc.path, timeoutMs, join(sc.path, ".vs-run"));
  } finally {
    cleanupVerifyScratch(true);
  }
  const passed = result.code === 0;
  const at = new Date().toISOString();
  let flipped = false;
  const updated = await change(project, home, (s) => {
    const h = s.hits.find((x) => x.id === id);
    if (!h) throw new HitError("NO_HIT", `unknown hit ${id}`);
    h.lastVerify = { sha, at, code: result.code, timedOut: Boolean(result.timedOut), passed };
    const boundHitRev = validBuildRev(h.buildRevision) ?? validBuildRev(h.meta?.buildRevision);
    const isUnboundResolved = h.status === "resolved"
      && boundHitRev === undefined
      && requestedRev !== undefined
      && !revisionMismatched;
    const isRevisionChangedResolved = h.status === "resolved"
      && boundHitRev !== undefined
      && requestedRev !== undefined
      && boundHitRev !== requestedRev
      && !revisionMismatched;
    const isStaleResolved = h.status === "resolved"
      && (
        !h.resolvedSha
        || !shasMatch(h.resolvedSha, sha)
        || h.commitmentSync?.status === "pending"
        || h.commitmentSync?.status === "failed"
        || demoted
        || isRevisionChangedResolved
      );
    if (passed && (h.status === "open" || isUnboundResolved || isStaleResolved)) {
      const wasOpen = h.status === "open";
      h.status = "resolved";
      h.resolvedAt = at;
      h.resolvedSha = sha;
      h.commitmentSync = { status: "pending", at };
      if (observed.byCommitmentId !== null) {
        h.resolvedBuildRevisions = { ...observed.byCommitmentId };
      } else {
        delete h.resolvedBuildRevisions;
      }
      if (requestedRev !== undefined && !revisionMismatched) h.buildRevision = requestedRev;
      else if (observedRev !== undefined && validBuildRev(h.buildRevision) === undefined) h.resolvedBuildRevision = observedRev;
      else if (observed.byCommitmentId === null && validBuildRev(h.buildRevision) === undefined) delete h.resolvedBuildRevision;
      if (wasOpen) flipped = true;
    }
    return { ...h };
  });
  return finalizeResolvedCommitmentSync(updated, {
    project,
    id,
    home,
    lane,
    onResolved,
    log,
    buildRevision,
    previewRef,
    getCurrentStampCommit,
    syncCommitments,
    flipped,
    revisionMismatched,
    // A failed rerun may retry the last successful sync, but only with that run's persisted candidate snapshot.
    allowedCommitmentIds: passed ? allowedCommitmentIds : null,
    requireCandidateSnapshot: !passed,
    // A passing run also fails closed when its pre-run ledger snapshot could not be read.
    preRunCandidateSnapshotValid: !passed || observed.byCommitmentId !== null,
  });
}

/**
 * Resolve a hit without running a repro (e.g. a riff/playtest hit with `repro: null`) by supplying an explicit hex fix SHA.
 * Emits the `resolved` event (vs log + callbacks) only when the hit flips open -> resolved.
 */
export async function resolveHit({ project, id, resolvedSha, home, lane, onResolved, log = defaultLog, buildRevision, previewRef, getCurrentStampCommit, syncCommitments }) {
  if (typeof resolvedSha !== "string" || !HEX_SHA.test(resolvedSha)) {
    throw new HitError("BAD_SHA", "resolvedSha must be a 7-40 char hex commit SHA");
  }
  const cleanSha = resolvedSha.toLowerCase();
  const at = new Date().toISOString();
  const existingHit = read(project, home).hits.find((x) => x.id === id);
  const observed = existingHit
    ? observeBuildRevisions(existingHit, { home, lane: resolveEffectiveLane(existingHit, lane) })
    : { maxRev: undefined, byCommitmentId: null };
  const observedRev = validBuildRev(buildRevision) === undefined ? observed.maxRev : undefined;
  let flipped = false;
  const updated = await change(project, home, (s) => {
    const h = s.hits.find((x) => x.id === id);
    if (!h) throw new HitError("NO_HIT", `unknown hit ${id}`);
    if (h.status === "open") {
      h.status = "resolved";
      h.resolvedAt = at;
      h.resolvedSha = cleanSha;
      h.commitmentSync = { status: "pending", at };
      if (observed.byCommitmentId !== null) {
        h.resolvedBuildRevisions = { ...observed.byCommitmentId };
      }
      if (validBuildRev(buildRevision) !== undefined) h.buildRevision = buildRevision;
      else if (observedRev !== undefined && h.resolvedBuildRevision === undefined) h.resolvedBuildRevision = observedRev;
      flipped = true;
    }
    return { ...h };
  });
  return finalizeResolvedCommitmentSync(updated, {
    project,
    id,
    home,
    lane,
    onResolved,
    log,
    buildRevision,
    previewRef,
    getCurrentStampCommit,
    syncCommitments,
    flipped,
    requireCandidateSnapshot: !flipped,
    preRunCandidateSnapshotValid: !flipped || observed.byCommitmentId !== null,
  });
}

/** The owner tried the fix and it is still off. The mark opens again against that fix, so only a newer commit can close it. */
export function reopenCardHits(project, reportId, { home } = {}) {
  return change(project, home, (s) => {
    const hits = s.hits.filter((h) => h.meta?.reportId === reportId && h.status === "resolved" && h.resolvedSha);
    for (const h of hits) {
      Object.assign(h, { status: "open", sha: h.resolvedSha, resolvedAt: null, resolvedSha: null, reopenedAt: new Date().toISOString() });
      delete h.commitmentSync;
    }
    return hits.length;
  });
}

/**
 * Verify every open hit of a ref that has a repro, and retry commitment sync on resolved hits whose
 * commitmentSync is pending or failed; returns the updated hits.
 */
export async function verifyOpenHits({ project, ref, ...rest }) {
  const out = [];
  for (const h of listHits(project, { ref, home: rest.home })) {
    if (h.status === "open" && h.repro) {
      out.push(await verifyHit({ project, id: h.id, ...rest }));
    } else if (h.status === "resolved") {
      const boundRev = validBuildRev(h.buildRevision) ?? validBuildRev(h.meta?.buildRevision);
      const observedRev = validBuildRev(h.resolvedBuildRevision);
      const requestedRev = validBuildRev(rest.buildRevision);
      const previewStamp = resolveCurrentPreviewStamp(h, { project, ...rest });
      const stampChanged = Boolean(previewStamp && (!h.resolvedSha || !shasMatch(h.resolvedSha, previewStamp)));
      const explicitRevisionChanged = boundRev !== undefined
        && requestedRev !== undefined
        && boundRev !== requestedRev;
      const missingSnapshot = !h.resolvedBuildRevisions
        || typeof h.resolvedBuildRevisions !== "object"
        || Array.isArray(h.resolvedBuildRevisions);
      const demotedRetry = h.commitmentSync?.status === "synced"
        && hasDemotedSyncedCommitment(h, { home: rest.home, lane: rest.lane });
      const needsRetry = !h.commitmentSync
        || h.commitmentSync?.status === "pending"
        || h.commitmentSync?.status === "failed"
        || demotedRetry
        || stampChanged
        || explicitRevisionChanged;
      if (!needsRetry) continue;
      const needsFreshVerify = (
        boundRev === undefined
        && requestedRev !== undefined
        && (observedRev === undefined || observedRev !== requestedRev)
      ) || stampChanged || explicitRevisionChanged || missingSnapshot;
      if (needsFreshVerify && h.repro) {
        out.push(await verifyHit({ project, id: h.id, ...rest, ...(stampChanged ? { verifySha: previewStamp } : {}) }));
      } else {
        out.push(await finalizeResolvedCommitmentSync(h, {
          project,
          id: h.id,
          ...rest,
          buildRevision: boundRev ?? rest.buildRevision,
          flipped: false,
          retrySynced: demotedRetry,
          requireCandidateSnapshot: true,
        }));
      }
    }
  }
  return out;
}

export const verifyHitsForPreview = verifyOpenHits;
