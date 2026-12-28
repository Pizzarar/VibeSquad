// Timeline promises store: one JSON file per team under <VIBESQUAD_HOME>/timeline-promises/<team>.json.
// Separate from proposal promises (vs proposal promise); never reads or mutates proposal state.
//
// Contract (GET /__vibesquad/timeline-promises?team=<teamId>):
//   { promises: Promise[] }
//   Promise = { id, title, detail, order, groups: [{ id, title }], parts: Part[], updatedAt }
//   Part    = { id, title, groupId, image: string|null, features?: string[], paths?: string[],
//               pieces: [{ id, text, done, evidence?: { kind: "merge"|"manual", commit?: string, at: string } }],
//               ready: boolean, working: [{ agentId, title }],
//               lastChange?: { at: string, commit: string, title: string } }
//
// `ready`, `working`, and `lastChange` are derived at read time and never stored on disk.
// Merge trailers (`Promise-Piece: <promiseId>/<partId>/<pieceId>`) on origin/master are applied at read time
// without writing the store.
// A corrupt store file throws TIMELINE_PROMISES_CORRUPT (status 500), never an empty list, and is never overwritten.

import { lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { writeFileAtomic } from "./brief-write.mjs";
import { normalizeFeatureText, resolveCanonicalFeature } from "./feature-aliases.mjs";
import { withFileLockSync } from "./file-lock.mjs";
import { execOffLoop, gitExecOffLoop } from "./git-spawn.mjs";
import { isLiveAgent } from "./identity.mjs";
import { RUNNING } from "./running-states.mjs"; // idea-3893: not restart-request.mjs, which pulls restart-coord.mjs into `vs` startup
import { gitCommonDirOf, readRefSha } from "./stale-runtime.mjs";

export const TIMELINE_PROMISES_PATH = "/__vibesquad/timeline-promises";
export const TIMELINE_PROMISES_DIR = "timeline-promises";
export const PROMISE_PIECE_TRAILER = "Promise-Piece";
export const GIT_FETCH_MIN_INTERVAL_MS = 5 * 60_000;
export const GIT_FETCH_TIMEOUT_MS = 20_000;
export const GIT_STALE_AFTER_MS = 10 * 60_000;
const GIT_ERROR_RETRY_MS = 30_000;
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 16 * 1024 * 1024;

const TEAM_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,127}$/i;
const SAFE_IMAGE_RE = /^\/ui\/promise\/[A-Za-z0-9._-]+$/;
const SHA_RE = /^[0-9a-f]{7,64}$/i;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const DRIVE_PREFIX_RE = /^[a-z]:/i;
const EVIDENCE_KINDS = new Set(["merge", "manual"]);

const sharedGitCache = new Map();

export function createTimelinePromisesGitCache() {
  return new Map();
}

export function resetTimelinePromisesGitCache() {
  sharedGitCache.clear();
}

function fail(code, message, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    && [Object.prototype, null].includes(Object.getPrototypeOf(v));
}

export function isValidTeamId(teamId) {
  return typeof teamId === "string" && TEAM_ID_RE.test(teamId);
}

export function isValidPromiseItemId(id) {
  return typeof id === "string" && SAFE_ID_RE.test(id) && !id.includes("..");
}

export function timelinePromisesHome({ homeDir, env = process.env } = {}) {
  return path.resolve(homeDir || env.VIBESQUAD_HOME || path.join(homedir(), ".vibesquad"));
}

function assertNoSymlink(base, file) {
  for (const entry of [base, file]) {
    if (lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw fail("INVALID_STORE_PATH", `unexpected symlink in ${TIMELINE_PROMISES_DIR}`, 500);
    }
  }
}

export function timelinePromisesFile(teamId, opts = {}) {
  if (!isValidTeamId(teamId)) {
    throw fail("INVALID_TEAM_ID", `invalid team id "${String(teamId ?? "")}"`, 400);
  }
  const home = timelinePromisesHome(opts);
  const base = path.resolve(home, TIMELINE_PROMISES_DIR);
  const file = path.join(base, `${teamId.toLowerCase()}.json`);
  if (path.dirname(file) !== base) {
    throw fail("INVALID_TEAM_ID", `team id "${teamId}" escapes ${TIMELINE_PROMISES_DIR}`, 400);
  }
  assertNoSymlink(base, file);
  return file;
}

function requireNonEmptyString(value, field, code = "INVALID_PROMISE", status = 400) {
  if (typeof value !== "string" || !value.trim()) {
    throw fail(code, `${field} must be a non-empty string`, status);
  }
  return value.trim();
}

function normalizeImage(value, field, code, status) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") {
    throw fail(code, `${field} must match ${SAFE_IMAGE_RE} without ".." or be null`, status);
  }
  const trimmed = value.trim();
  if (!SAFE_IMAGE_RE.test(trimmed) || trimmed.includes("..")) {
    throw fail(code, `${field} must match ${SAFE_IMAGE_RE} without ".." or be null`, status);
  }
  return trimmed;
}

function normalizeFeatures(value, field, code = "INVALID_PROMISE", status = 400) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw fail(code, `${field} must be an array of non-empty strings`, status);
  const out = [];
  const seen = new Set();
  for (let i = 0; i < value.length; i++) {
    const raw = value[i];
    if (typeof raw !== "string" || !raw.trim()) {
      throw fail(code, `${field}[${i}] must be a non-empty string`, status);
    }
    const trimmed = raw.trim();
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

function normalizePaths(value, field, code = "INVALID_PROMISE", status = 400) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw fail(code, `${field} must be an array of relative path prefixes`, status);
  const out = [];
  const seen = new Set();
  for (let i = 0; i < value.length; i++) {
    const raw = value[i];
    if (typeof raw !== "string" || !raw.trim()) {
      throw fail(code, `${field}[${i}] must be a non-empty relative path prefix`, status);
    }
    let normalized = raw.trim().replace(/\\/g, "/");
    while (normalized.startsWith("./")) normalized = normalized.slice(2);
    if (!normalized || normalized.startsWith("/") || DRIVE_PREFIX_RE.test(normalized) || normalized.includes("\0")) {
      throw fail(code, `${field}[${i}] must be a relative repo path prefix`, status);
    }
    if (normalized.split("/").includes("..")) {
      throw fail(code, `${field}[${i}] must not contain ".."`, status);
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function normalizeEvidence(value, field, code = "INVALID_PROMISE", status = 400) {
  if (value === undefined || value === null) return null;
  if (!isPlainObject(value)) throw fail(code, `${field} must be an object`, status);
  const kind = typeof value.kind === "string" ? value.kind.trim() : "";
  if (!EVIDENCE_KINDS.has(kind)) {
    throw fail(code, `${field}.kind must be "merge" or "manual"`, status);
  }
  if (typeof value.at !== "string" || !value.at.trim() || !Number.isFinite(Date.parse(value.at.trim()))) {
    throw fail(code, `${field}.at must be a valid timestamp string`, status);
  }
  const evidence = { kind, at: value.at.trim() };
  if (value.commit !== undefined && value.commit !== null) {
    if (typeof value.commit !== "string" || !SHA_RE.test(value.commit.trim())) {
      throw fail(code, `${field}.commit must be a git commit SHA`, status);
    }
    evidence.commit = value.commit.trim().toLowerCase();
  }
  return evidence;
}

function pathSetKey(paths) {
  if (!Array.isArray(paths) || !paths.length) return "";
  return [...new Set(paths)].sort().join("\0");
}

function escapeGitFnmatch(value) {
  return value.replace(/([\\*?\[\]])/g, "\\$1");
}

/**
 * Convert stored relative path prefixes into git pathspecs that match:
 * - exact file or directory contents literally (no glob or pathspec magic interpretation)
 * - filename / subdirectory prefix when the stored path does not end with "/"
 */
export function buildGitPathspecs(paths) {
  const specs = [];
  for (const raw of paths ?? []) {
    if (typeof raw !== "string" || !raw) continue;
    specs.push(`:(literal,top)${raw}`);
    if (!raw.endsWith("/")) {
      specs.push(`:(top)${escapeGitFnmatch(raw)}*`);
    }
  }
  return specs;
}

function featureMatchKey(teamId, raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const canon = resolveCanonicalFeature(teamId, trimmed);
  return normalizeFeatureText(canon ?? trimmed);
}

/**
 * Validate and normalize one stored promise. Strips derived fields (`ready`, `working`, `lastChange`) so they are never persisted.
 * When `allowStoredUpdatedAt` is true (reading from disk), preserves the stored `updatedAt` string.
 */
export function validatePromiseRecord(raw, { code = "INVALID_PROMISE", status = 400, updatedAt = null, allowStoredUpdatedAt = false } = {}) {
  if (!isPlainObject(raw)) throw fail(code, "promise must be a JSON object", status);
  const id = requireNonEmptyString(raw.id, "promise.id", code, status);
  if (!isValidPromiseItemId(id)) throw fail(code, `invalid promise.id "${id}"`, status);
  const title = requireNonEmptyString(raw.title, "promise.title", code, status);
  let detail = "";
  if (raw.detail !== undefined) {
    if (typeof raw.detail !== "string") throw fail(code, "promise.detail must be a string", status);
    detail = raw.detail;
  }
  if (typeof raw.order !== "number" || !Number.isFinite(raw.order)) {
    throw fail(code, "promise.order must be a finite number", status);
  }
  if (!Array.isArray(raw.groups)) throw fail(code, "promise.groups must be an array", status);
  const groupIds = new Set();
  const groups = raw.groups.map((g, gi) => {
    if (!isPlainObject(g)) throw fail(code, `promise.groups[${gi}] must be an object`, status);
    const gid = requireNonEmptyString(g.id, `promise.groups[${gi}].id`, code, status);
    if (!isValidPromiseItemId(gid)) throw fail(code, `invalid promise.groups[${gi}].id "${gid}"`, status);
    if (groupIds.has(gid)) throw fail(code, `duplicate group id "${gid}"`, status);
    groupIds.add(gid);
    const gtitle = requireNonEmptyString(g.title, `promise.groups[${gi}].title`, code, status);
    return { id: gid, title: gtitle };
  });

  if (!Array.isArray(raw.parts)) throw fail(code, "promise.parts must be an array", status);
  const partIds = new Set();
  const parts = raw.parts.map((p, pi) => {
    if (!isPlainObject(p)) throw fail(code, `promise.parts[${pi}] must be an object`, status);
    const pid = requireNonEmptyString(p.id, `promise.parts[${pi}].id`, code, status);
    if (!isValidPromiseItemId(pid)) throw fail(code, `invalid promise.parts[${pi}].id "${pid}"`, status);
    if (partIds.has(pid)) throw fail(code, `duplicate part id "${pid}"`, status);
    partIds.add(pid);
    const ptitle = requireNonEmptyString(p.title, `promise.parts[${pi}].title`, code, status);
    const groupId = requireNonEmptyString(p.groupId, `promise.parts[${pi}].groupId`, code, status);
    if (!groupIds.has(groupId)) throw fail(code, `promise.parts[${pi}].groupId "${groupId}" does not match any group`, status);
    const image = normalizeImage(p.image, `promise.parts[${pi}].image`, code, status);
    const features = normalizeFeatures(p.features, `promise.parts[${pi}].features`, code, status);
    const paths = normalizePaths(p.paths, `promise.parts[${pi}].paths`, code, status);
    if (!Array.isArray(p.pieces)) throw fail(code, `promise.parts[${pi}].pieces must be an array`, status);
    const pieceIds = new Set();
    const pieces = p.pieces.map((pc, pci) => {
      if (!isPlainObject(pc)) throw fail(code, `promise.parts[${pi}].pieces[${pci}] must be an object`, status);
      const pcid = requireNonEmptyString(pc.id, `promise.parts[${pi}].pieces[${pci}].id`, code, status);
      if (!isValidPromiseItemId(pcid)) throw fail(code, `invalid promise.parts[${pi}].pieces[${pci}].id "${pcid}"`, status);
      if (pieceIds.has(pcid)) throw fail(code, `duplicate piece id "${pcid}" in part "${pid}"`, status);
      pieceIds.add(pcid);
      const text = requireNonEmptyString(pc.text, `promise.parts[${pi}].pieces[${pci}].text`, code, status);
      if (typeof pc.done !== "boolean") throw fail(code, `promise.parts[${pi}].pieces[${pci}].done must be a boolean`, status);
      const evidence = normalizeEvidence(pc.evidence, `promise.parts[${pi}].pieces[${pci}].evidence`, code, status);
      return { id: pcid, text, done: pc.done, ...(evidence ? { evidence } : {}) };
    });
    return {
      id: pid,
      title: ptitle,
      groupId,
      image,
      ...(features.length ? { features } : {}),
      ...(paths.length ? { paths } : {}),
      pieces,
    };
  });

  let storedUpdatedAt = updatedAt ?? new Date().toISOString();
  if (allowStoredUpdatedAt) {
    if (typeof raw.updatedAt !== "string" || !raw.updatedAt.trim()) {
      throw fail(code, "promise.updatedAt must be a non-empty string", status);
    }
    storedUpdatedAt = raw.updatedAt;
  }

  return { id, title, detail, order: raw.order, groups, parts, updatedAt: storedUpdatedAt };
}

function validateStoreDoc(data, file) {
  if (!isPlainObject(data) || !Array.isArray(data.promises)) {
    throw fail("TIMELINE_PROMISES_CORRUPT", `corrupt timeline promises store (${file}): expected { promises: [] }`, 500);
  }
  const seen = new Set();
  const promises = data.promises.map((p) => {
    const validated = validatePromiseRecord(p, {
      code: "TIMELINE_PROMISES_CORRUPT",
      status: 500,
      allowStoredUpdatedAt: true,
    });
    if (seen.has(validated.id)) {
      throw fail("TIMELINE_PROMISES_CORRUPT", `corrupt timeline promises store (${file}): duplicate promise id "${validated.id}"`, 500);
    }
    seen.add(validated.id);
    return validated;
  });
  return { promises };
}

export function readTimelinePromisesStore(teamId, opts = {}) {
  const file = timelinePromisesFile(teamId, opts);
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    if (e?.code === "ENOENT") return { promises: [] };
    throw e;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (e) {
    throw fail("TIMELINE_PROMISES_CORRUPT", `corrupt timeline promises store (${file}): ${e?.message ?? e}`, 500);
  }
  return validateStoreDoc(parsed, file);
}

/**
 * Index live running agents in `teamId` by their exact `labels.part` (`"<promiseId>/<partId>"`)
 * and, only when `labels.part` is absent/empty, by their resolved `labels.feature` key.
 * Scans the roster once per call; never guesses from titles.
 */
export function buildWorkingAgentsIndex(agents, teamId) {
  const byPart = new Map();
  const byFeature = new Map();
  if (!Array.isArray(agents) || !agents.length) return { byPart, byFeature };
  const wantTeam = String(teamId ?? "").trim().toLowerCase();
  for (const a of agents) {
    if (!a || !isLiveAgent(a)) continue;
    const status = String(a.status ?? "").trim().toLowerCase();
    if (!RUNNING.has(status)) continue;
    const labels = a.labels ?? {};
    if (String(labels.team ?? "").trim().toLowerCase() !== wantTeam) continue;
    const entry = {
      agentId: String(a.id),
      title: String(a.title || a.name || a.id),
    };
    const partKey = typeof labels.part === "string" ? labels.part.trim() : "";
    if (partKey) {
      let list = byPart.get(partKey);
      if (!list) {
        list = [];
        byPart.set(partKey, list);
      }
      list.push(entry);
      continue;
    }
    const featKey = featureMatchKey(teamId, labels.feature);
    if (!featKey) continue;
    let list = byFeature.get(featKey);
    if (!list) {
      list = [];
      byFeature.set(featKey, list);
    }
    list.push(entry);
  }
  return { byPart, byFeature };
}

/**
 * Backward-compatible index returning `Map<partKey, Array<{ agentId, title }>>` for exact `labels.part` matches.
 */
export function buildWorkingAgentsByPart(agents, teamId) {
  return buildWorkingAgentsIndex(agents, teamId).byPart;
}

/**
 * Live running agents in `teamId` whose `labels.part` strictly equals `"<promiseId>/<partId>"`.
 * Never guesses from titles. No match returns [].
 */
export function computePartWorking(agents, teamId, promiseId, partId) {
  return buildWorkingAgentsIndex(agents, teamId).byPart.get(`${promiseId}/${partId}`) ?? [];
}

function workingForPart(promiseId, part, teamId, workingIndex) {
  const byPart = workingIndex instanceof Map ? workingIndex : workingIndex?.byPart;
  const byFeature = workingIndex instanceof Map ? null : workingIndex?.byFeature;
  const result = [];
  const seenIds = new Set();
  const exact = byPart?.get(`${promiseId}/${part.id}`);
  if (exact) {
    for (const w of exact) {
      if (seenIds.has(w.agentId)) continue;
      seenIds.add(w.agentId);
      result.push({ ...w });
    }
  }
  if (byFeature && Array.isArray(part.features) && part.features.length) {
    for (const feat of part.features) {
      const key = featureMatchKey(teamId, feat);
      if (!key) continue;
      const matches = byFeature.get(key);
      if (!matches) continue;
      for (const w of matches) {
        if (seenIds.has(w.agentId)) continue;
        seenIds.add(w.agentId);
        result.push({ ...w });
      }
    }
  }
  return result;
}

async function defaultGit(repoDir, args) {
  const r = await gitExecOffLoop(repoDir, args, GIT_TIMEOUT_MS, { maxBuffer: GIT_MAX_BUFFER });
  return r.ok ? r.out : null;
}

function readOriginHeadBranch(repoDir) {
  const dirs = resolveRepoGitDirs(repoDir);
  if (!dirs) return null;
  try {
    const raw = readFileSync(path.join(dirs.commonDir, "refs/remotes/origin/HEAD"), "utf8").trim();
    const m = /^ref:\s*refs\/remotes\/origin\/([A-Za-z0-9._/-]+)$/.exec(raw);
    if (!m) return null;
    const branch = m[1];
    if (branch.split("/").some((p) => p === "" || p === "." || p === "..")) return null;
    return branch;
  } catch {
    return null;
  }
}

function readLocalDefaultBranch(repoDir) {
  const dirs = resolveRepoGitDirs(repoDir);
  if (!dirs) return null;
  try {
    const raw = readFileSync(path.join(dirs.gitDir, "HEAD"), "utf8").trim();
    const m = /^ref:\s*refs\/heads\/(main|master)$/.exec(raw);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function resolveDefaultTrackingRef(repoDir, readRefShaFn = readRefSha) {
  const originHead = readOriginHeadBranch(repoDir);
  const candidates = [];
  if (originHead) candidates.push(originHead);
  for (const b of ["master", "main"]) {
    if (!candidates.includes(b)) candidates.push(b);
  }
  for (const branch of candidates) {
    const ref = `refs/remotes/origin/${branch}`;
    const sha = readRefShaFn(repoDir, ref);
    if (sha) return { branch, ref, sha };
  }
  const preferred = originHead ?? readLocalDefaultBranch(repoDir) ?? "master";
  return { branch: preferred, ref: `refs/remotes/origin/${preferred}`, sha: null };
}

async function defaultFetch(repoDir, { timeoutMs = GIT_FETCH_TIMEOUT_MS, branch = null } = {}) {
  const target = branch || resolveDefaultTrackingRef(repoDir).branch;
  const r = await execOffLoop(
    "git",
    ["--no-optional-locks", "fetch", "--quiet", "--no-tags", "origin", `+refs/heads/${target}:refs/remotes/origin/${target}`],
    {
      cwd: repoDir,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      timeoutMs,
    },
  );
  return r.ok;
}

function resolveRepoGitDirs(repoDir) {
  let gitDir = repoDir;
  try {
    const dotGit = path.join(repoDir, ".git");
    const st = statSync(dotGit);
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (!m) return null;
      gitDir = path.resolve(repoDir, m[1].trim());
    } else if (st.isDirectory()) {
      gitDir = dotGit;
    }
  } catch {
    // No .git entry: repoDir itself may be a git dir.
  }
  const commonDir = gitCommonDirOf(repoDir) || gitDir;
  return { gitDir, commonDir };
}

function hasOriginRemote(repoDir) {
  const dirs = resolveRepoGitDirs(repoDir);
  if (!dirs) return false;
  try {
    const cfg = readFileSync(path.join(dirs.commonDir, "config"), "utf8");
    return /^\s*\[remote\s+"origin"\]/m.test(cfg);
  } catch {
    return false;
  }
}

/**
 * Best-effort timestamp (ms) of when the repo's default origin tracking ref (e.g. `origin/master` or `origin/main`)
 * was last fetched or updated locally, spawn-free.
 * Prefers a matching `FETCH_HEAD` entry (covers up-to-date fetches where the ref file mtime does not change),
 * then falls back to the loose ref file mtime. Never uses `packed-refs` mtime because `git gc` / `pack-refs`
 * rewrites it without fetching (idea-3724).
 */
export function readOriginRefFreshnessMs(repoDir, masterSha = null, branch = null) {
  const dirs = resolveRepoGitDirs(repoDir);
  if (!dirs) return null;
  const resolvedBranch = branch || resolveDefaultTrackingRef(repoDir).branch;
  const escapedBranch = resolvedBranch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const fetchHeadRe = new RegExp(`branch '${escapedBranch}' of `);
  let fetchHeadMs = null;
  const wantPrefix = masterSha ? `${masterSha}\t` : null;
  const seen = new Set();
  for (const dir of [dirs.gitDir, dirs.commonDir]) {
    if (seen.has(dir)) continue;
    seen.add(dir);
    try {
      const fh = path.join(dir, "FETCH_HEAD");
      const st = statSync(fh);
      if (st.size <= 0) continue;
      const lines = readFileSync(fh, "utf8").split(/\r?\n/);
      const matched = wantPrefix
        ? lines.some((l) => l.startsWith(wantPrefix) && fetchHeadRe.test(l))
        : lines.some((l) => fetchHeadRe.test(l));
      if (matched && (fetchHeadMs === null || st.mtimeMs > fetchHeadMs)) {
        fetchHeadMs = st.mtimeMs;
      }
    } catch {
      // missing or unreadable
    }
  }
  if (fetchHeadMs !== null) return fetchHeadMs;
  try {
    return statSync(path.join(dirs.commonDir, `refs/remotes/origin/${resolvedBranch}`)).mtimeMs;
  } catch {
    // packed or missing; do not treat packed-refs mtime as fetch time
  }
  return null;
}

function resolveFetchCacheKey(repoDir) {
  const dirs = resolveRepoGitDirs(repoDir);
  const common = path.resolve(dirs?.commonDir || repoDir);
  try {
    return `\0fetch:${realpathSync(common)}`;
  } catch {
    return `\0fetch:${common}`;
  }
}

function getOrCreateFetchState(gitCache, fetchKey) {
  let state = gitCache.get(fetchKey);
  if (!state) {
    state = {
      lastFetchAttemptAt: null,
      lastFetchOkAt: 0,
      fetchFailed: false,
      fetchInFlight: null,
    };
    gitCache.set(fetchKey, state);
  }
  return state;
}

function createRepoCacheEntry(masterSha, fetchState, masterRef = null) {
  return {
    masterSha,
    masterRef,
    mergeTicks: null,
    mergeTicksRetryAfter: 0,
    mergeTicksFailed: false,
    lastGoodMergeTicks: null,
    lastGoodMergeTicksAt: null,
    lastChangeByPaths: new Map(),
    get fetchInFlight() { return fetchState.fetchInFlight; },
    get lastFetchAttemptAt() { return fetchState.lastFetchAttemptAt; },
    get lastFetchOkAt() { return fetchState.lastFetchOkAt; },
    get fetchFailed() { return fetchState.fetchFailed; },
  };
}

function cachedLastChangeMap(entry) {
  const out = new Map();
  let oldestAt = null;
  if (!entry?.lastChangeByPaths) return { map: out, oldestAt };
  for (const [k, v] of entry.lastChangeByPaths) {
    if (!v?.value) continue;
    out.set(k, v.value);
    if (typeof v.at === "number" && (oldestAt === null || v.at < oldestAt)) oldestAt = v.at;
  }
  return { map: out, oldestAt };
}

function startBackgroundOriginFetch(entry, repoDir, { fetchFn, currentTime, fetchTimeoutMs, now }) {
  entry.lastFetchAttemptAt = currentTime;
  const run = Promise.resolve()
    .then(() => fetchFn(repoDir, { timeoutMs: fetchTimeoutMs }))
    .then((ok) => {
      if (ok) {
        entry.lastFetchOkAt = now();
        entry.fetchFailed = false;
      } else {
        entry.fetchFailed = true;
      }
    })
    .catch(() => {
      entry.fetchFailed = true;
    })
    .finally(() => {
      if (entry.fetchInFlight === run) entry.fetchInFlight = null;
    });
  entry.fetchInFlight = run;
}

function parsePieceRefStrict(raw) {
  const parts = String(raw ?? "").trim().split("/");
  if (parts.length !== 3 || parts.some((p) => !isValidPromiseItemId(p))) return null;
  return parts.join("/");
}

/**
 * Parse `git log --first-parent --merges --format=%x1e%H%x1f%cI%x1f%(trailers:key=Promise-Piece,valueonly,separator=%x2C,unfold)%x1f`
 * output (newest commit first) into Map<"<promiseId>/<partId>/<pieceId>", { commit, at }>.
 * Keeps the newest merge commit for each piece id. Malformed tokens are ignored.
 */
export function parsePromisePieceTrailers(stdout) {
  const ticks = new Map();
  if (typeof stdout !== "string" || !stdout) return ticks;
  for (const chunk of stdout.split("\x1e")) {
    if (!chunk) continue;
    const [rawSha = "", rawAt = "", rawTrailers = ""] = chunk.split("\x1f");
    const commit = rawSha.trim().toLowerCase();
    const at = rawAt.trim();
    if (!FULL_SHA_RE.test(commit) || !at || !Number.isFinite(Date.parse(at))) continue;
    if (!rawTrailers.trim()) continue;
    for (const token of rawTrailers.split(/[\s,]+/)) {
      const ref = parsePieceRefStrict(token);
      if (!ref || ticks.has(ref)) continue;
      ticks.set(ref, { commit, at });
    }
  }
  return ticks;
}

function parseLastChangeOutput(stdout) {
  if (typeof stdout !== "string") return null;
  const line = stdout.split(/\r?\n/).find((l) => l.length > 0);
  if (!line) return null;
  const sep1 = line.indexOf("\0");
  if (sep1 < 0) return null;
  const sep2 = line.indexOf("\0", sep1 + 1);
  if (sep2 < 0) return null;
  const commit = line.slice(0, sep1).trim().toLowerCase();
  const at = line.slice(sep1 + 1, sep2).trim();
  const title = line.slice(sep2 + 1).trim();
  if (!FULL_SHA_RE.test(commit) || !at || !Number.isFinite(Date.parse(at))) return null;
  return { at, commit, title };
}

/**
 * Load cached `lastChange` and `Promise-Piece` merge trailer info from local `origin/master`.
 * Cache is keyed by the spawn-free `readRefSha(repoDir, "refs/remotes/origin/master")`.
 * On git failure, keeps the last good merge ticks and lastChange values and marks `gitStatus` as stale.
 * When `backgroundFetch` is enabled (or `fetchFn` is provided), triggers a non-blocking, rate-limited,
 * single-flight background fetch of `refs/remotes/origin/master` only when callers read this endpoint.
 * Never touches the working tree or local branches.
 */
export async function loadPromiseGitInfo(
  repoDir,
  promises,
  {
    gitFn = defaultGit,
    gitCache = sharedGitCache,
    now = () => Date.now(),
    fetchFn = null,
    backgroundFetch = false,
    fetchIntervalMs = GIT_FETCH_MIN_INTERVAL_MS,
    fetchTimeoutMs = GIT_FETCH_TIMEOUT_MS,
    staleAfterMs = GIT_STALE_AFTER_MS,
    readRefShaFn = readRefSha,
    readRefFreshnessMsFn = readOriginRefFreshnessMs,
    hasOriginRemoteFn = hasOriginRemote,
  } = {},
) {
  const empty = { lastChangeByPathKey: new Map(), mergeTicks: new Map(), gitStatus: null };
  if (!repoDir || typeof repoDir !== "string") return empty;
  const repoKey = path.resolve(repoDir);
  const currentTime = now();
  const { branch: defaultBranch, ref: masterRef, sha: masterSha } = resolveDefaultTrackingRef(repoDir, readRefShaFn);

  // Key background fetch state by git common dir so linked worktrees share one single-flight,
  // rate-limited fetch, and start it even when the default origin ref is missing (idea-3724).
  const fetchState = getOrCreateFetchState(gitCache, resolveFetchCacheKey(repoDir));
  const effectiveFetchFn = fetchFn ?? (backgroundFetch && gitFn === defaultGit ? (dir, opts) => defaultFetch(dir, { ...opts, branch: defaultBranch }) : null);
  const shouldAttemptFetch = effectiveFetchFn
    && !fetchState.fetchInFlight
    && (fetchState.lastFetchAttemptAt === null || currentTime - fetchState.lastFetchAttemptAt >= fetchIntervalMs)
    && (Boolean(fetchFn) || hasOriginRemoteFn(repoDir));
  if (shouldAttemptFetch) {
    startBackgroundOriginFetch(fetchState, repoDir, {
      fetchFn: effectiveFetchFn,
      currentTime,
      fetchTimeoutMs,
      now,
    });
  }

  let entry = gitCache.get(repoKey);
  if (!masterSha) {
    if (!entry && fetchState.fetchInFlight) {
      entry = createRepoCacheEntry(null, fetchState, masterRef);
      gitCache.set(repoKey, entry);
    }
    const { map, oldestAt } = entry ? cachedLastChangeMap(entry) : { map: new Map(), oldestAt: null };
    const asOfMs = entry
      ? (entry.lastGoodMergeTicksAt ?? oldestAt ?? (fetchState.lastFetchOkAt || null))
      : null;
    return {
      lastChangeByPathKey: map,
      mergeTicks: entry?.lastGoodMergeTicks ?? new Map(),
      gitStatus: {
        stale: true,
        asOf: asOfMs !== null ? new Date(asOfMs).toISOString() : null,
        reason: "git-failed",
      },
    };
  }

  if (!entry) {
    entry = createRepoCacheEntry(masterSha, fetchState, masterRef);
    gitCache.set(repoKey, entry);
  } else if (entry.masterSha !== masterSha || (entry.masterRef && entry.masterRef !== masterRef)) {
    entry.masterSha = masterSha;
    entry.masterRef = masterRef;
    entry.mergeTicks = null;
    entry.mergeTicksRetryAfter = 0;
    entry.mergeTicksFailed = false;
  } else if (!entry.masterRef) {
    entry.masterRef = masterRef;
  }

  if (entry.mergeTicks === null && currentTime >= entry.mergeTicksRetryAfter) {
    try {
      const out = await gitFn(repoDir, [
        "log", "--first-parent", "--merges",
        `--format=%x1e%H%x1f%cI%x1f%(trailers:key=${PROMISE_PIECE_TRAILER},valueonly,separator=%x2C,unfold)%x1f`,
        masterSha,
      ]);
      if (typeof out === "string") {
        const parsed = parsePromisePieceTrailers(out);
        entry.mergeTicks = parsed;
        entry.lastGoodMergeTicks = parsed;
        entry.lastGoodMergeTicksAt = currentTime;
        entry.mergeTicksFailed = false;
        entry.mergeTicksRetryAfter = 0;
      } else {
        entry.mergeTicksFailed = true;
        entry.mergeTicksRetryAfter = currentTime + GIT_ERROR_RETRY_MS;
      }
    } catch {
      entry.mergeTicksFailed = true;
      entry.mergeTicksRetryAfter = currentTime + GIT_ERROR_RETRY_MS;
    }
  }

  const lastChangeByPathKey = new Map();
  let lastChangeFailed = false;
  let oldestFailureAsOfMs = null;
  const seenKeys = new Set();
  const needed = [];
  for (const promise of promises ?? []) {
    for (const part of promise?.parts ?? []) {
      if (!Array.isArray(part.paths) || !part.paths.length) continue;
      const key = pathSetKey(part.paths);
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);
      const sortedPaths = key.split("\0");
      needed.push({ key, paths: sortedPaths });
    }
  }

  await Promise.all(needed.map(async ({ key, paths }) => {
    const cached = entry.lastChangeByPaths.get(key);
    const needsFetch = !cached || cached.sha !== masterSha || cached.failed;
    if (!needsFetch || (cached?.retryAfter && currentTime < cached.retryAfter)) {
      if (cached?.value) lastChangeByPathKey.set(key, cached.value);
      if (cached?.failed) {
        lastChangeFailed = true;
        if (typeof cached.at === "number" && (oldestFailureAsOfMs === null || cached.at < oldestFailureAsOfMs)) {
          oldestFailureAsOfMs = cached.at;
        }
      }
      return;
    }
    try {
      const specs = buildGitPathspecs(paths);
      const out = await gitFn(repoDir, [
        "log", "--first-parent", "-n", "1",
        "--format=%H%x00%cI%x00%s",
        masterSha, "--", ...specs,
      ]);
      if (typeof out === "string") {
        const parsed = parseLastChangeOutput(out);
        entry.lastChangeByPaths.set(key, { sha: masterSha, value: parsed, at: currentTime, retryAfter: 0, failed: false });
        if (parsed) lastChangeByPathKey.set(key, parsed);
      } else {
        const prev = cached ?? null;
        entry.lastChangeByPaths.set(key, {
          sha: prev?.sha ?? null,
          value: prev?.value ?? null,
          at: prev?.at ?? null,
          retryAfter: currentTime + GIT_ERROR_RETRY_MS,
          failed: true,
        });
        if (prev?.value) lastChangeByPathKey.set(key, prev.value);
        lastChangeFailed = true;
        if (typeof prev?.at === "number" && (oldestFailureAsOfMs === null || prev.at < oldestFailureAsOfMs)) {
          oldestFailureAsOfMs = prev.at;
        }
      }
    } catch {
      const prev = cached ?? null;
      entry.lastChangeByPaths.set(key, {
        sha: prev?.sha ?? null,
        value: prev?.value ?? null,
        at: prev?.at ?? null,
        retryAfter: currentTime + GIT_ERROR_RETRY_MS,
        failed: true,
      });
      if (prev?.value) lastChangeByPathKey.set(key, prev.value);
      lastChangeFailed = true;
      if (typeof prev?.at === "number" && (oldestFailureAsOfMs === null || prev.at < oldestFailureAsOfMs)) {
        oldestFailureAsOfMs = prev.at;
      }
    }
  }));

  const diskFreshnessMs = readRefFreshnessMsFn(repoDir, masterSha, defaultBranch);
  if (fetchState.fetchFailed && diskFreshnessMs !== null && fetchState.lastFetchAttemptAt !== null && diskFreshnessMs > fetchState.lastFetchAttemptAt) {
    fetchState.fetchFailed = false;
  }
  const refFreshnessMs = Math.max(fetchState.lastFetchOkAt || 0, diskFreshnessMs || 0) || null;
  const logFailed = entry.mergeTicksFailed || lastChangeFailed;
  const isRefOld = staleAfterMs > 0 && (refFreshnessMs === null || currentTime - refFreshnessMs > staleAfterMs);
  let gitStatus = null;
  if (logFailed) {
    const asOfMs = [
      entry.mergeTicksFailed ? entry.lastGoodMergeTicksAt : null,
      lastChangeFailed ? oldestFailureAsOfMs : null,
      refFreshnessMs,
    ].filter((v) => typeof v === "number");
    const chosenMs = asOfMs.length ? Math.min(...asOfMs) : null;
    gitStatus = {
      stale: true,
      asOf: chosenMs !== null ? new Date(chosenMs).toISOString() : null,
      reason: "git-failed",
    };
  } else if (fetchState.fetchFailed || isRefOld) {
    gitStatus = {
      stale: true,
      asOf: refFreshnessMs !== null ? new Date(refFreshnessMs).toISOString() : null,
      reason: fetchState.fetchFailed ? "fetch-failed" : "stale",
    };
  }

  return {
    lastChangeByPathKey,
    mergeTicks: entry.mergeTicks ?? entry.lastGoodMergeTicks ?? new Map(),
    gitStatus,
  };
}

function applyPieceEvidence(piece, mergeTick) {
  const base = { id: piece.id, text: piece.text, done: piece.done };
  const storedEv = piece.evidence ? { ...piece.evidence } : null;
  if (!mergeTick) {
    return storedEv ? { ...base, evidence: storedEv } : base;
  }
  const mergeMs = Date.parse(mergeTick.at);
  if (storedEv?.kind === "manual") {
    const manualMs = Date.parse(storedEv.at);
    if (Number.isFinite(mergeMs) && Number.isFinite(manualMs) && mergeMs > manualMs) {
      return { id: piece.id, text: piece.text, done: true, evidence: { kind: "merge", commit: mergeTick.commit, at: mergeTick.at } };
    }
    return { ...base, evidence: storedEv };
  }
  if (storedEv?.kind === "merge") {
    const prevMs = Date.parse(storedEv.at);
    if (Number.isFinite(prevMs) && Number.isFinite(mergeMs) && prevMs > mergeMs) {
      return { id: piece.id, text: piece.text, done: true, evidence: storedEv };
    }
  }
  return {
    id: piece.id,
    text: piece.text,
    done: true,
    evidence: { kind: "merge", commit: mergeTick.commit, at: mergeTick.at },
  };
}

export function projectTimelinePromise(
  stored,
  teamId,
  agents = [],
  workingIndex = buildWorkingAgentsIndex(agents, teamId),
  gitInfo = null,
) {
  const mergeTicks = gitInfo?.mergeTicks ?? null;
  const lastChangeByPathKey = gitInfo?.lastChangeByPathKey ?? null;
  return {
    id: stored.id,
    title: stored.title,
    detail: stored.detail,
    order: stored.order,
    groups: stored.groups.map((g) => ({ id: g.id, title: g.title })),
    parts: stored.parts.map((p) => {
      const pieces = p.pieces.map((pc) => {
        const mergeTick = mergeTicks?.get(`${stored.id}/${p.id}/${pc.id}`) ?? null;
        return applyPieceEvidence(pc, mergeTick);
      });
      const working = workingForPart(stored.id, p, teamId, workingIndex);
      const lastChange = p.paths?.length && lastChangeByPathKey
        ? lastChangeByPathKey.get(pathSetKey(p.paths)) ?? null
        : null;
      return {
        id: p.id,
        title: p.title,
        groupId: p.groupId,
        image: p.image,
        ...(p.features?.length ? { features: [...p.features] } : {}),
        ...(p.paths?.length ? { paths: [...p.paths] } : {}),
        pieces,
        ready: pieces.length > 0 && pieces.every((pc) => pc.done === true),
        working,
        ...(lastChange ? { lastChange: { ...lastChange } } : {}),
      };
    }),
    updatedAt: stored.updatedAt,
  };
}

export function listTimelinePromises(teamId, { agents = [], gitInfo = null, ...opts } = {}) {
  const { promises } = readTimelinePromisesStore(teamId, opts);
  const workingIndex = buildWorkingAgentsIndex(agents, teamId);
  return promises
    .map((p, idx) => ({ p, idx }))
    .sort((a, b) => (a.p.order - b.p.order) || (a.idx - b.idx))
    .map(({ p }) => projectTimelinePromise(p, teamId, agents, workingIndex, gitInfo));
}

export async function listTimelinePromisesWithGitStatus(
  teamId,
  {
    agents = [],
    repoDir = null,
    gitFn,
    gitCache,
    now,
    fetchFn,
    backgroundFetch,
    fetchIntervalMs,
    fetchTimeoutMs,
    staleAfterMs,
    readRefShaFn,
    readRefFreshnessMsFn,
    hasOriginRemoteFn,
    ...opts
  } = {},
) {
  const { promises } = readTimelinePromisesStore(teamId, opts);
  const gitInfo = repoDir
    ? await loadPromiseGitInfo(repoDir, promises, {
      ...(gitFn ? { gitFn } : {}),
      ...(gitCache ? { gitCache } : {}),
      ...(now ? { now } : {}),
      ...(fetchFn ? { fetchFn } : {}),
      ...(backgroundFetch !== undefined ? { backgroundFetch } : {}),
      ...(fetchIntervalMs !== undefined ? { fetchIntervalMs } : {}),
      ...(fetchTimeoutMs !== undefined ? { fetchTimeoutMs } : {}),
      ...(staleAfterMs !== undefined ? { staleAfterMs } : {}),
      ...(readRefShaFn ? { readRefShaFn } : {}),
      ...(readRefFreshnessMsFn ? { readRefFreshnessMsFn } : {}),
      ...(hasOriginRemoteFn ? { hasOriginRemoteFn } : {}),
    })
    : null;
  const workingIndex = buildWorkingAgentsIndex(agents, teamId);
  const projected = promises
    .map((p, idx) => ({ p, idx }))
    .sort((a, b) => (a.p.order - b.p.order) || (a.idx - b.idx))
    .map(({ p }) => projectTimelinePromise(p, teamId, agents, workingIndex, gitInfo));
  return {
    promises: projected,
    gitStatus: gitInfo?.gitStatus ?? null,
  };
}

export async function listTimelinePromisesWithGit(teamId, opts = {}) {
  return (await listTimelinePromisesWithGitStatus(teamId, opts)).promises;
}

/**
 * Non-throwing validation of a spawn's `labels.part` value against a team's promise store.
 * Missing/corrupt stores and unknown/malformed ids return `{ ok: false, warning }` so spawning is never blocked.
 */
export function checkTimelinePromisePartLabel(teamId, partLabel, opts = {}) {
  const trimmed = typeof partLabel === "string" ? partLabel.trim() : "";
  if (!trimmed) return { ok: true };
  const cleanTeam = typeof teamId === "string" ? teamId.trim() : "";
  const listCmd = cleanTeam ? `vs promise list --team ${cleanTeam}` : "vs promise list --team <team>";
  if (!isValidTeamId(cleanTeam)) {
    return { ok: false, warning: `Unknown labels.part "${trimmed}" (invalid or missing team id). Run \`${listCmd}\` to see valid ids.` };
  }
  let store;
  try {
    store = readTimelinePromisesStore(cleanTeam, opts);
  } catch (e) {
    return { ok: false, warning: `Could not verify labels.part "${trimmed}" (promise store unreadable: ${e?.code ?? e?.message ?? e}). Run \`${listCmd}\` to see valid ids.` };
  }
  if (!store.promises.length) {
    return { ok: false, warning: `Unknown labels.part "${trimmed}" (no timeline promises found for team "${cleanTeam}"). Run \`${listCmd}\` to see valid ids.` };
  }
  const slash = trimmed.indexOf("/");
  if (slash <= 0 || trimmed.indexOf("/", slash + 1) >= 0) {
    return { ok: false, warning: `Unknown labels.part "${trimmed}" (expected "<promiseId>/<partId>"). Run \`${listCmd}\` to see valid ids.` };
  }
  const promiseId = trimmed.slice(0, slash);
  const partId = trimmed.slice(slash + 1);
  const promise = store.promises.find((p) => p.id === promiseId);
  const part = promise?.parts.find((pt) => pt.id === partId);
  if (!part) {
    return { ok: false, warning: `Unknown labels.part "${trimmed}" (no matching part for team "${cleanTeam}"). Run \`${listCmd}\` to see valid ids.` };
  }
  return { ok: true };
}

function mutateStore(teamId, opts, fn) {
  const file = timelinePromisesFile(teamId, opts);
  const base = path.dirname(file);
  mkdirSync(base, { recursive: true });
  let result;
  try {
    withFileLockSync(file, (lock) => {
      assertNoSymlink(base, file);
      let raw = null;
      try {
        raw = readFileSync(file, "utf8");
      } catch (e) {
        if (e?.code !== "ENOENT") throw e;
      }
      // Fallback only for a missing file; corrupt JSON throws and is never overwritten.
      const data = raw === null ? { promises: [] } : JSON.parse(raw.replace(/^\uFEFF/, ""));
      const doc = validateStoreDoc(data, file);
      const next = fn(doc);
      result = next.result;
      assertNoSymlink(base, file);
      lock.assertOwned();
      writeFileAtomic(file, JSON.stringify({ promises: next.promises }, null, 2) + "\n");
    });
  } catch (e) {
    if (e instanceof SyntaxError) {
      throw fail("TIMELINE_PROMISES_CORRUPT", `corrupt timeline promises store (${file}): ${e.message}`, 500);
    }
    throw e;
  }
  return { file, ...result };
}

function mergePromiseRecords(existing, incoming) {
  const groups = incoming.groups.map((g) => ({ id: g.id, title: g.title }));
  const seenGroupIds = new Set(groups.map((g) => g.id));
  for (const g of existing.groups) {
    if (!seenGroupIds.has(g.id)) {
      groups.push({ id: g.id, title: g.title });
      seenGroupIds.add(g.id);
    }
  }

  const existingPartsById = new Map(existing.parts.map((p) => [p.id, p]));
  const incomingPieceIdsByPart = new Map(incoming.parts.map((p) => [p.id, new Set(p.pieces.map((pc) => pc.id))]));
  const incomingPieceIds = new Set();
  for (const ids of incomingPieceIdsByPart.values()) {
    for (const id of ids) incomingPieceIds.add(id);
  }
  // Track existing pieces removed from their original part and present in another incoming part
  // so moves carry `done` and `evidence` over by piece id and drop the old copy without bleeding into unmoved same-id pieces.
  const movedByPieceId = new Map();
  const movedPieceKeys = new Set();
  const evidenceMs = (ev) => {
    const ms = ev?.at ? Date.parse(ev.at) : NaN;
    return Number.isFinite(ms) ? ms : -Infinity;
  };
  for (const ep of existing.parts) {
    const keptInSamePart = incomingPieceIdsByPart.get(ep.id);
    for (const pc of ep.pieces) {
      if (keptInSamePart?.has(pc.id)) continue;
      if (!incomingPieceIds.has(pc.id)) continue;
      const prev = movedByPieceId.get(pc.id);
      const pcEv = pc.evidence ? { ...pc.evidence } : null;
      if (!prev) {
        movedByPieceId.set(pc.id, { done: Boolean(pc.done), evidence: pcEv });
      } else if (pc.done && !prev.done) {
        movedByPieceId.set(pc.id, { done: true, evidence: pcEv });
      } else if (Boolean(pc.done) === prev.done && pcEv && (!prev.evidence || evidenceMs(pcEv) > evidenceMs(prev.evidence))) {
        movedByPieceId.set(pc.id, { done: prev.done, evidence: pcEv });
      }
      movedPieceKeys.add(`${ep.id}\0${pc.id}`);
    }
  }

  const seenPartIds = new Set();
  const parts = [];
  let keptPieces = 0;

  for (const p of incoming.parts) {
    seenPartIds.add(p.id);
    const prevPart = existingPartsById.get(p.id);
    const prevPiecesById = prevPart ? new Map(prevPart.pieces.map((pc) => [pc.id, pc])) : new Map();
    const seenPieceIds = new Set();
    const pieces = [];
    for (const pc of p.pieces) {
      const prevPiece = prevPiecesById.get(pc.id);
      const source = prevPiece ?? movedByPieceId.get(pc.id) ?? null;
      const carriedDone = Boolean(source?.done);
      const nextDone = Boolean(carriedDone || pc.done);
      // Carry stored evidence when incoming has none (including done:false manual reopens),
      // but never attach evidence describing the opposite done state if the import itself flipped done.
      const evidence = pc.evidence
        ? { ...pc.evidence }
        : (source?.evidence && Boolean(source.done) === nextDone ? { ...source.evidence } : null);
      pieces.push({ id: pc.id, text: pc.text, done: nextDone, ...(evidence ? { evidence } : {}) });
      seenPieceIds.add(pc.id);
    }
    if (prevPart) {
      for (const pc of prevPart.pieces) {
        if (!seenPieceIds.has(pc.id) && !movedPieceKeys.has(`${prevPart.id}\0${pc.id}`)) {
          pieces.push({ id: pc.id, text: pc.text, done: pc.done, ...(pc.evidence ? { evidence: { ...pc.evidence } } : {}) });
          seenPieceIds.add(pc.id);
          keptPieces++;
        }
      }
    }
    const features = p.features?.length ? [...p.features] : (prevPart?.features?.length ? [...prevPart.features] : []);
    const paths = p.paths?.length ? [...p.paths] : (prevPart?.paths?.length ? [...prevPart.paths] : []);
    parts.push({
      id: p.id,
      title: p.title,
      groupId: p.groupId,
      image: p.image,
      ...(features.length ? { features } : {}),
      ...(paths.length ? { paths } : {}),
      pieces,
    });
  }

  for (const ep of existing.parts) {
    if (!seenPartIds.has(ep.id)) {
      const pieces = [];
      const seenPieceIds = new Set();
      for (const pc of ep.pieces) {
        if (!seenPieceIds.has(pc.id) && !movedPieceKeys.has(`${ep.id}\0${pc.id}`)) {
          pieces.push({ id: pc.id, text: pc.text, done: pc.done, ...(pc.evidence ? { evidence: { ...pc.evidence } } : {}) });
          seenPieceIds.add(pc.id);
          keptPieces++;
        }
      }
      parts.push({
        id: ep.id,
        title: ep.title,
        groupId: ep.groupId,
        image: ep.image,
        ...(ep.features?.length ? { features: [...ep.features] } : {}),
        ...(ep.paths?.length ? { paths: [...ep.paths] } : {}),
        pieces,
      });
      seenPartIds.add(ep.id);
    }
  }

  const promise = {
    id: incoming.id,
    title: incoming.title,
    detail: incoming.detail,
    order: incoming.order,
    groups,
    parts,
    updatedAt: incoming.updatedAt,
  };
  return { promise, keptPieces };
}

export function importTimelinePromise(teamId, rawPromise, { now = () => new Date().toISOString(), replace = false, ...opts } = {}) {
  const record = validatePromiseRecord(rawPromise, { updatedAt: now() });
  return mutateStore(teamId, opts, (doc) => {
    const promises = doc.promises.slice();
    const idx = promises.findIndex((p) => p.id === record.id);
    if (idx < 0) {
      promises.push(record);
      return { promises, result: { promise: record, replaced: false, merged: false, keptPieces: 0 } };
    }
    if (replace) {
      promises[idx] = record;
      return { promises, result: { promise: record, replaced: true, merged: false, keptPieces: 0 } };
    }
    const { promise, keptPieces } = mergePromiseRecords(promises[idx], record);
    promises[idx] = promise;
    return { promises, result: { promise, replaced: false, merged: true, keptPieces } };
  });
}

export function parsePromiseRef(raw, expectedParts) {
  const parts = String(raw ?? "").trim().split("/");
  if (parts.length !== expectedParts || parts.some((p) => !isValidPromiseItemId(p))) {
    const shape = expectedParts === 3 ? "<promiseId>/<partId>/<pieceId>" : "<promiseId>/<partId>";
    throw fail("INVALID_PROMISE_REF", `expected ${shape}, got "${String(raw ?? "")}"`, 400);
  }
  return parts;
}

export function setTimelinePromisePartLinks(teamId, promiseId, partId, { features, paths } = {}, { now = () => new Date().toISOString(), ...opts } = {}) {
  if (features === undefined && paths === undefined) {
    throw fail("INVALID_PART_LINKS", "at least one of features or paths must be provided", 400);
  }
  const nextFeatures = features !== undefined ? normalizeFeatures(features, "part.features") : undefined;
  const nextPaths = paths !== undefined ? normalizePaths(paths, "part.paths") : undefined;
  return mutateStore(teamId, opts, (doc) => {
    const promises = doc.promises.slice();
    const pi = promises.findIndex((p) => p.id === promiseId);
    if (pi < 0) throw fail("PROMISE_NOT_FOUND", `promise "${promiseId}" not found for team "${teamId}"`, 404);
    const promise = promises[pi];
    const parti = promise.parts.findIndex((p) => p.id === partId);
    if (parti < 0) throw fail("PART_NOT_FOUND", `part "${partId}" not found in promise "${promiseId}"`, 404);
    const part = promise.parts[parti];
    const resolvedFeatures = nextFeatures !== undefined ? nextFeatures : (part.features ?? []);
    const resolvedPaths = nextPaths !== undefined ? nextPaths : (part.paths ?? []);
    const updatedPart = {
      id: part.id,
      title: part.title,
      groupId: part.groupId,
      image: part.image,
      ...(resolvedFeatures.length ? { features: resolvedFeatures } : {}),
      ...(resolvedPaths.length ? { paths: resolvedPaths } : {}),
      pieces: part.pieces,
    };
    const updatedParts = promise.parts.slice();
    updatedParts[parti] = updatedPart;
    const updatedPromise = { ...promise, parts: updatedParts, updatedAt: now() };
    promises[pi] = updatedPromise;
    return { promises, result: { promise: updatedPromise, part: updatedPart } };
  });
}

export function setTimelinePromisePiece(teamId, promiseId, partId, pieceId, done, { now = () => new Date().toISOString(), ...opts } = {}) {
  if (typeof done !== "boolean") throw fail("INVALID_PIECE_STATE", "done must be a boolean", 400);
  return mutateStore(teamId, opts, (doc) => {
    const promises = doc.promises.slice();
    const pi = promises.findIndex((p) => p.id === promiseId);
    if (pi < 0) throw fail("PROMISE_NOT_FOUND", `promise "${promiseId}" not found for team "${teamId}"`, 404);
    const promise = promises[pi];
    const parti = promise.parts.findIndex((p) => p.id === partId);
    if (parti < 0) throw fail("PART_NOT_FOUND", `part "${partId}" not found in promise "${promiseId}"`, 404);
    const part = promise.parts[parti];
    const pci = part.pieces.findIndex((pc) => pc.id === pieceId);
    if (pci < 0) throw fail("PIECE_NOT_FOUND", `piece "${pieceId}" not found in "${promiseId}/${partId}"`, 404);
    const ts = now();
    const updatedPiece = { ...part.pieces[pci], done, evidence: { kind: "manual", at: ts } };
    const updatedPieces = part.pieces.slice();
    updatedPieces[pci] = updatedPiece;
    const updatedParts = promise.parts.slice();
    updatedParts[parti] = { ...part, pieces: updatedPieces };
    const updatedPromise = { ...promise, parts: updatedParts, updatedAt: ts };
    promises[pi] = updatedPromise;
    return { promises, result: { promise: updatedPromise, part: updatedParts[parti], piece: updatedPiece } };
  });
}

export function slugifyPieceId(text, existingIds = new Set()) {
  const base = String(text ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "") || "piece";
  if (!existingIds.has(base)) return base;
  for (let n = 2; ; n++) {
    const candidate = `${base}-${n}`;
    if (!existingIds.has(candidate)) return candidate;
  }
}

export function addTimelinePromisePiece(teamId, promiseId, partId, text, { now = () => new Date().toISOString(), ...opts } = {}) {
  const cleanText = requireNonEmptyString(text, "piece text");
  return mutateStore(teamId, opts, (doc) => {
    const promises = doc.promises.slice();
    const pi = promises.findIndex((p) => p.id === promiseId);
    if (pi < 0) throw fail("PROMISE_NOT_FOUND", `promise "${promiseId}" not found for team "${teamId}"`, 404);
    const promise = promises[pi];
    const parti = promise.parts.findIndex((p) => p.id === partId);
    if (parti < 0) throw fail("PART_NOT_FOUND", `part "${partId}" not found in promise "${promiseId}"`, 404);
    const part = promise.parts[parti];
    const existingIds = new Set(part.pieces.map((pc) => pc.id));
    const piece = { id: slugifyPieceId(cleanText, existingIds), text: cleanText, done: false };
    const updatedParts = promise.parts.slice();
    updatedParts[parti] = { ...part, pieces: [...part.pieces, piece] };
    const updatedPromise = { ...promise, parts: updatedParts, updatedAt: now() };
    promises[pi] = updatedPromise;
    return { promises, result: { promise: updatedPromise, part: updatedParts[parti], piece } };
  });
}
