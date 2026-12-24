// Batched, cached git verifier for Timeline true states ("live", "built", "doneNoCode", "unknown").
// Never spawns one git process per unit: resolves all commits and branches in a single `cat-file --batch-check`,
// computes commit ancestry of the boot running commit once per (repo, commit) via `rev-list`, and caches merge
// subjects keyed on the spawn-free `trackedRefSha`. Never blocks synchronous status polls.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { getBootBuildStamp, gitCommonDirOf, readRefSha, trackedRefSha } from "./stale-runtime.mjs";
import { parseMergeSubjectUnit } from "./timeline-history.mjs";

export const CODE_TRUTH_CACHE_MS = 60 * 1000;
const GIT_TIMEOUT_MS = 15 * 1000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const FULL_SHA_RE = /^[0-9a-f]{40}$/i;
const BAD_BRANCH_RE = /[\s\x00-\x1f\x7f~^:?*[\\]|@{|\.\./;

const low = (v) => (typeof v === "string" ? v.trim().toLowerCase() : "");
const clean = (v) => (typeof v === "string" ? v.trim() : "");

function isSafeSha(v) {
  return typeof v === "string" && SHA_RE.test(v.trim());
}

function isSafeBranchRef(v) {
  if (typeof v !== "string") return false;
  const b = v.trim();
  if (!b || b.startsWith("-") || b.startsWith("/") || b.startsWith(".") || b.endsWith("/") || b.endsWith(".") || b.endsWith(".lock")) return false;
  if (BAD_BRANCH_RE.test(b)) return false;
  return true;
}

function sameRepoPath(a, b) {
  if (!a || !b) return false;
  const na = resolve(a);
  const nb = resolve(b);
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function defaultGit(repoDir, args, input) {
  return new Promise((resolveOut, reject) => {
    const child = execFile(
      "git",
      args,
      { cwd: repoDir, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, windowsHide: true },
      (err, stdout) => (err ? reject(err) : resolveOut(String(stdout))),
    );
    if (input !== undefined && child.stdin) {
      child.stdin.on("error", () => { /* ignore EPIPE if git exited early */ });
      child.stdin.end(input);
    }
  });
}

export function createCodeTruthCache() {
  return {
    ancestors: new Map(), // `${repoKey}\0${runningCommit}` -> { status: "ok", set } | { status: "error", retryAfter }
    merges: new Map(),    // repoKey -> { masterSha, at, byUnit: Map<string, string> | null }
    refs: new Map(),      // repoKey -> { masterSha, at, resolved: Map<string, string | null> }
    projects: new Map(),  // `${repoKey}\0${projectKey}` -> { snapshot, lastScanAt, inputSig, runningCommit, inFlight }
  };
}

let sharedCache = createCodeTruthCache();

export function resetTimelineCodeTruthCache() {
  sharedCache = createCodeTruthCache();
}

/**
 * Determine whether the running build stamp applies to `repoDir` / `projectKey`.
 * - `applies: true, runningCommit: sha`: check containment against this exact commit.
 * - `applies: true, runningCommit: null`: VibeSquad repo with unknown running version -> never claim live.
 * - `applies: false`: another Squad's repo with no VibeSquad stamp -> keep legacy meaning.
 */
export function resolveRunningScope({ repoDir, projectKey, runningStamp, runningCommit } = {}) {
  const pk = low(projectKey);
  if (typeof runningCommit === "string" && runningCommit.trim()) {
    const rc = runningCommit.trim().toLowerCase();
    return { applies: true, runningCommit: isSafeSha(rc) ? rc : null };
  }
  const stamp = runningStamp === undefined ? getBootBuildStamp() : runningStamp;
  const stampCommit = typeof stamp?.commit === "string" && stamp.commit.trim() ? stamp.commit.trim().toLowerCase() : null;
  if (!stampCommit) {
    return pk === "vibesquad"
      ? { applies: true, runningCommit: null }
      : { applies: false, runningCommit: null };
  }
  if (typeof stamp?.repo === "string" && stamp.repo.trim()) {
    const common = gitCommonDirOf(repoDir);
    if (common && sameRepoPath(common, stamp.repo)) {
      return { applies: true, runningCommit: isSafeSha(stampCommit) ? stampCommit : null };
    }
    return { applies: false, runningCommit: null };
  }
  // Packaged build stamp has commit only (no repo path).
  return pk === "vibesquad"
    ? { applies: true, runningCommit: isSafeSha(stampCommit) ? stampCommit : null }
    : { applies: false, runningCommit: null };
}

async function loadAncestorSet(repoKey, repoDir, runningCommit, cache, gitFn, now) {
  const key = `${repoKey}\0${runningCommit}`;
  const cached = cache.ancestors.get(key);
  if (cached?.status === "ok") return cached.set;
  if (cached?.status === "error" && now < cached.retryAfter) return null;
  try {
    const out = await gitFn(repoDir, ["rev-list", runningCommit]);
    const set = new Set();
    for (const line of out.split("\n")) {
      const sha = line.trim().toLowerCase();
      if (FULL_SHA_RE.test(sha)) set.add(sha);
    }
    if (!set.size) {
      cache.ancestors.set(key, { status: "error", retryAfter: now + CODE_TRUTH_CACHE_MS });
      return null;
    }
    cache.ancestors.set(key, { status: "ok", set });
    return set;
  } catch {
    cache.ancestors.set(key, { status: "error", retryAfter: now + CODE_TRUTH_CACHE_MS });
    return null;
  }
}

async function loadMergesIndex(repoKey, repoDir, masterSha, cache, gitFn, now) {
  const cached = cache.merges.get(repoKey);
  if (cached && cached.byUnit !== null) {
    if (masterSha && cached.masterSha === masterSha) return cached.byUnit;
    if (!masterSha && now - cached.at < CODE_TRUTH_CACHE_MS) return cached.byUnit;
  }
  if (cached && cached.byUnit === null && now - cached.at < CODE_TRUTH_CACHE_MS) {
    return null;
  }
  let stdout = null;
  const refs = [];
  if (readRefSha(repoDir, "refs/remotes/origin/master")) refs.push("origin/master");
  if (readRefSha(repoDir, "refs/heads/master")) refs.push("master");
  for (const ref of refs.length ? [...refs, "HEAD"] : ["origin/master", "master", "HEAD"]) {
    try {
      stdout = await gitFn(repoDir, ["log", "--merges", "--format=%H%x00%s", ref]);
      break;
    } catch {
      stdout = null;
    }
  }
  if (stdout === null) {
    cache.merges.set(repoKey, { masterSha, at: now, byUnit: null });
    return null;
  }
  const byUnit = new Map();
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    const sep = line.indexOf("\0");
    if (sep < 0) continue;
    const sha = line.slice(0, sep).trim().toLowerCase();
    const subject = line.slice(sep + 1);
    if (!FULL_SHA_RE.test(sha)) continue;
    const unit = parseMergeSubjectUnit(subject);
    if (!unit) continue;
    const key = unit.toLowerCase();
    // `git log` walks newest-first, so the first hit is the newest merge for that unit/branch.
    if (!byUnit.has(key)) byUnit.set(key, sha);
  }
  cache.merges.set(repoKey, { masterSha, at: now, byUnit });
  return byUnit;
}

async function resolveBatchInputs(repoKey, repoDir, masterSha, inputs, cache, gitFn, now) {
  let entry = cache.refs.get(repoKey);
  const expired = !entry || (masterSha ? entry.masterSha !== masterSha : now - entry.at >= CODE_TRUTH_CACHE_MS);
  if (expired) {
    entry = { masterSha, at: now, resolved: new Map() };
    cache.refs.set(repoKey, entry);
  }
  const missing = [];
  const seen = new Set();
  for (const raw of inputs) {
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    if (!entry.resolved.has(raw)) missing.push(raw);
  }
  if (!missing.length) return { ok: true, resolved: entry.resolved };
  try {
    const out = await gitFn(repoDir, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], `${missing.join("\n")}\n`);
    const lines = out.split("\n");
    for (let i = 0; i < missing.length; i++) {
      const line = (lines[i] ?? "").trim();
      const parts = line.split(/\s+/);
      const sha = parts[0]?.toLowerCase() ?? "";
      const type = parts[1] ?? "";
      entry.resolved.set(missing[i], type === "commit" && FULL_SHA_RE.test(sha) ? sha : null);
    }
    entry.at = now;
    return { ok: true, resolved: entry.resolved };
  } catch {
    return { ok: false, resolved: entry.resolved };
  }
}

function collectCandidateInputs({ units = [], historyUnits = [], workItems = [] }) {
  const inputs = [];
  for (const u of units) {
    if (!u || low(u.status) !== "done") continue;
    if (isSafeSha(u.commit)) inputs.push(clean(u.commit).toLowerCase());
    if (isSafeBranchRef(u.branch)) {
      const b = clean(u.branch);
      inputs.push(`refs/heads/${b}`);
      inputs.push(`refs/remotes/origin/${b}`);
    }
  }
  for (const u of historyUnits) {
    if (isSafeSha(u?.landedSha)) inputs.push(clean(u.landedSha).toLowerCase());
  }
  for (const w of workItems) {
    for (const s of [w?.publish?.sha, w?.landedSha, w?.landing?.sha]) {
      if (isSafeSha(s)) inputs.push(clean(s).toLowerCase());
    }
  }
  return [...new Set(inputs)];
}

function isContained(sha, ancestors, runningVersionState) {
  if (runningVersionState === "checked") return ancestors.has(sha);
  if (runningVersionState === "unknown") return "unknown";
  return undefined;
}

/**
 * Run a single batched verification pass for a repo.
 * Returns `{ runningVersionState, runningCommit, units, shas, work }`.
 */
export async function scanTimelineCodeTruth({
  repoDir,
  projectKey,
  runningStamp,
  runningCommit: explicitRunningCommit,
  units = [],
  historyUnits = [],
  workItems = [],
  cache = sharedCache,
  gitFn = defaultGit,
  nowFn = Date.now,
} = {}) {
  if (!repoDir || !existsSync(repoDir)) return null;
  const repoKey = resolve(repoDir);
  const now = nowFn();
  const scope = resolveRunningScope({ repoDir, projectKey, runningStamp, runningCommit: explicitRunningCommit });
  const masterSha = trackedRefSha(repoDir);
  const inputs = collectCandidateInputs({ units, historyUnits, workItems });

  const [ancestors, mergesByUnit, batch] = await Promise.all([
    scope.applies && scope.runningCommit
      ? loadAncestorSet(repoKey, repoDir, scope.runningCommit, cache, gitFn, now)
      : Promise.resolve(null),
    loadMergesIndex(repoKey, repoDir, masterSha, cache, gitFn, now),
    resolveBatchInputs(repoKey, repoDir, masterSha, inputs, cache, gitFn, now),
  ]);

  const runningVersionState = !scope.applies
    ? "not-applicable"
    : ancestors
      ? "checked"
      : "unknown";

  const resolved = batch.resolved;
  const gitOk = batch.ok && mergesByUnit !== null;

  const shas = {};
  for (const h of historyUnits) {
    const raw = isSafeSha(h?.landedSha) ? clean(h.landedSha).toLowerCase() : null;
    if (!raw) continue;
    const full = resolved.get(raw) ?? null;
    if (runningVersionState === "checked") shas[raw] = full ? ancestors.has(full) : "unknown";
    else if (runningVersionState === "unknown") shas[raw] = "unknown";
  }

  const work = {};
  for (const w of workItems) {
    const wid = clean(w?.workId);
    if (!wid) continue;
    const shipped = w?.publish?.state === "published" || w?.retired?.outcome === "merged";
    if (!shipped) continue;
    const candidates = [w?.publish?.sha, w?.landedSha, w?.landing?.sha].filter(isSafeSha).map(s => clean(s).toLowerCase());
    if (runningVersionState === "not-applicable") continue;
    if (runningVersionState === "unknown" || !batch.ok) {
      work[wid.toLowerCase()] = "unknown";
      continue;
    }
    const fullShas = candidates.map(s => resolved.get(s) ?? null).filter(Boolean);
    if (!fullShas.length) {
      work[wid.toLowerCase()] = "unknown";
    } else {
      work[wid.toLowerCase()] = fullShas.some(s => ancestors.has(s));
    }
  }

  const unitStates = {};
  for (const u of units) {
    if (!u || low(u.status) !== "done") continue;
    const id = clean(u.id);
    if (!id) continue;
    const idKey = id.toLowerCase();
    const branchKey = isSafeBranchRef(u.branch) ? clean(u.branch).toLowerCase() : "";
    const commitInput = isSafeSha(u.commit) ? clean(u.commit).toLowerCase() : "";
    const commitSha = commitInput ? (resolved.get(commitInput) ?? null) : null;
    const branchRef = isSafeBranchRef(u.branch) ? clean(u.branch) : "";
    const branchSha = branchRef
      ? (resolved.get(`refs/heads/${branchRef}`) ?? resolved.get(`refs/remotes/origin/${branchRef}`) ?? null)
      : null;
    const mergeSha = mergesByUnit
      ? ((branchKey && mergesByUnit.get(branchKey)) || mergesByUnit.get(idKey) || null)
      : null;

    const codeState = !gitOk
      ? "unknown"
      : (commitSha || branchSha || mergeSha)
        ? "found"
        : "missing";

    const inRunningVersion = mergeSha ? isContained(mergeSha, ancestors, runningVersionState) : undefined;
    unitStates[idKey] = {
      codeState,
      ...(inRunningVersion !== undefined ? { inRunningVersion } : {}),
    };
  }

  return {
    generatedAt: now,
    runningVersionState,
    runningCommit: scope.applies ? scope.runningCommit : null,
    units: unitStates,
    shas,
    work,
    gitOk,
  };
}

function inputSignature(units, historyUnits, workItems) {
  const parts = [];
  for (const u of units) {
    if (!u || low(u.status) !== "done") continue;
    parts.push(`u:${low(u.id)}:${low(u.commit)}:${low(u.branch)}`);
  }
  for (const h of historyUnits) {
    if (h?.landedSha) parts.push(`h:${low(h.landedSha)}`);
  }
  for (const w of workItems) {
    if (w?.publish?.state === "published" || w?.retired?.outcome === "merged") {
      parts.push(`w:${low(w.workId)}:${low(w.publish?.sha ?? w.landedSha ?? w.landing?.sha)}`);
    }
  }
  return parts.sort().join("|");
}

/**
 * Non-blocking cached read for synchronous callers (`schedulerStatus`).
 * Returns the latest snapshot (or `null` before first scan completes) and kicks off a single-flight
 * background refresh when stale, when master moves, or when new inputs appear.
 */
export function getTimelineCodeTruth({
  repoDir,
  projectKey,
  runningStamp,
  runningCommit: explicitRunningCommit,
  units = [],
  historyUnits = [],
  workItems = [],
  cache = sharedCache,
  gitFn = defaultGit,
  nowFn = Date.now,
  refreshIntervalMs = CODE_TRUTH_CACHE_MS,
} = {}) {
  try {
    if (!repoDir || !existsSync(repoDir)) return null;
    if (!existsSync(join(repoDir, ".git"))) return null;
    const repoKey = resolve(repoDir);
    const pk = low(projectKey);
    const key = `${repoKey}\0${pk}`;
    let entry = cache.projects.get(key);
    if (!entry) {
      entry = { snapshot: null, lastScanAt: null, masterSha: null, inputSig: null, runningCommit: null, inFlight: null };
      cache.projects.set(key, entry);
    }
    const now = nowFn();
    const scope = resolveRunningScope({ repoDir, projectKey, runningStamp, runningCommit: explicitRunningCommit });
    const masterSha = trackedRefSha(repoDir);
    const sig = inputSignature(units, historyUnits, workItems);
    const needsRefresh = entry.lastScanAt === null
      || now - entry.lastScanAt >= refreshIntervalMs
      || entry.masterSha !== masterSha
      || entry.inputSig !== sig
      || entry.runningCommit !== scope.runningCommit;
    if (!entry.inFlight && needsRefresh) {
      entry.lastScanAt = now;
      entry.masterSha = masterSha;
      entry.inputSig = sig;
      entry.runningCommit = scope.runningCommit;
      entry.inFlight = scanTimelineCodeTruth({
        repoDir,
        projectKey,
        runningStamp,
        runningCommit: explicitRunningCommit,
        units,
        historyUnits,
        workItems,
        cache,
        gitFn,
        nowFn,
      })
        .then((snap) => {
          if (snap) entry.snapshot = snap;
        })
        .catch(() => {
          // Keep last snapshot (or null before first scan) intact.
        })
        .finally(() => {
          entry.inFlight = null;
        });
    }
    return entry.snapshot;
  } catch {
    return null;
  }
}

/**
 * Pure enrichment helper: annotate `history` with `runningVersionState`, per-unit `inRunningVersion`,
 * and `workRunning` without mutating the cached history object.
 */
export function applyCodeTruthToHistory(history, truth, { appliesFallback = false } = {}) {
  if (!history || !Array.isArray(history.units)) return history;
  if (!truth) {
    // Before the first async verification completes, never let a stamped repo claim "live".
    return appliesFallback ? { ...history, runningVersionState: "unknown" } : history;
  }
  const units = history.units.map((u) => {
    if (!u || typeof u !== "object") return u;
    if (truth.runningVersionState === "not-applicable") return u;
    const landedAt = typeof u.landedAt === "number" && Number.isFinite(u.landedAt) ? u.landedAt : 0;
    if (!(landedAt > 0)) return u;
    const sha = isSafeSha(u.landedSha) ? clean(u.landedSha).toLowerCase() : "";
    const inRunningVersion = truth.runningVersionState === "unknown"
      ? "unknown"
      : sha && Object.hasOwn(truth.shas, sha)
        ? truth.shas[sha]
        : "unknown";
    return { ...u, inRunningVersion };
  });
  return {
    ...history,
    runningVersionState: truth.runningVersionState,
    units,
    ...(truth.work && Object.keys(truth.work).length ? { workRunning: truth.work } : {}),
  };
}
