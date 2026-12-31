// Read-only timeline history feed: derives per-unit start, last-event, and merge-landing timestamps
// from agent JSONL logs, the merges of the last 14 days and the branches master already contains. Never writes, never blocks status polls,
// and never exposes prompts, message text, paths, or unrelated labels.
import { execFile } from "node:child_process";
import { constants as fsConstants, existsSync, readFileSync } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { promisify } from "node:util";
import { resolveProjectPath } from "./brief-path.mjs";
import { reflogHasOwnCommit } from "./git-reflog.mjs";
import { resolveTeam } from "./registry-resolve.mjs";
import { isWriterRole } from "./role-route.mjs";
import { gitCommonDirOf, readRefSha } from "./stale-runtime.mjs";
import { vibesquadHome } from "./teams-file.mjs";

const execFileAsync = promisify(execFile);

export const HISTORY_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const HISTORY_REFRESH_INTERVAL_MS = 60 * 1000;
const READ_CONCURRENCY = 16;
const FIRST_LINE_CHUNK = 32 * 1024;
const FIRST_LINE_MAX = 256 * 1024;
const TAIL_BYTES = 16 * 1024;
const TAIL_MAX_BYTES = 256 * 1024;
const GIT_TIMEOUT_MS = 15 * 1000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;

const WORKTREE_RE = /\/worktrees\/([^/]+)\/([^/]+)$/;
const MERGE_BRANCH_RE = /^Merge\s+branch\s+['"]([A-Za-z0-9._-]+)['"](?=$|[\s:(])/;
const MERGE_SUBJECT_RE = /^Merge\s+([A-Za-z0-9._-]+)(?=$|[\s:(])/;
const NON_UNIT_MERGE_WORDS = new Set(["branch", "commit", "origin", "remote-tracking"]);
const SHA_RE = /^[0-9a-f]{7,40}$/i;

const OPEN_FLAGS =
  fsConstants.O_RDONLY |
  (fsConstants.O_NOFOLLOW ?? 0) |
  (fsConstants.O_NONBLOCK ?? 0);
const WORK_KINDS = new Set(["deliver", "explore"]);
// Labels the server writes on parked agents by itself. A meta event with only these is bookkeeping; any other label may mean work went on.
const BOOKKEEPING_LABELS = new Set(["vs.parent", "vs.auto-archived", "vs.compact-stage", "vs.compacted-at", "vs.compact-attempt-at", "vs.compact-outcome", "vs.compact-note-count", "vs.compact-note-pending", "vs.err-relayed", "vs.rules-hash"]);

const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const nonEmpty = v => (typeof v === "string" && v.trim() ? v.trim() : null);
const finiteNum = v => (typeof v === "number" && Number.isFinite(v) ? v : null);

function readRevision(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string") {
    const s = raw.trim();
    if (/^\d+$/.test(s)) return Number(s);
    return null;
  }
  return null;
}

function readWorkKind(raw) {
  const k = nonEmpty(raw);
  if (!k) return null;
  const lk = k.toLowerCase();
  return WORK_KINDS.has(lk) ? lk : null;
}

function defaultCache() {
  return { filesByDir: new Map(), dirs: new Map(), projects: new Map(), landings: new Map() };
}

let sharedCache = defaultCache();
let activeReads = 0;
const readWaiters = [];

async function withReadLimit(fn) {
  if (activeReads >= READ_CONCURRENCY) {
    await new Promise(resolveWait => readWaiters.push(resolveWait));
  } else {
    activeReads++;
  }
  try {
    return await fn();
  } finally {
    const next = readWaiters.shift();
    if (next) next();
    else activeReads = Math.max(0, activeReads - 1);
  }
}

export function resetTimelineHistoryCache() {
  sharedCache = defaultCache();
}

export function parseWorktreeFromCwd(cwd) {
  if (typeof cwd !== "string" || !cwd) return null;
  const norm = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
  const m = WORKTREE_RE.exec(norm);
  if (!m) return null;
  return { projectDir: m[1], unit: m[2] };
}

export function parseMergeSubjectUnit(subject) {
  if (typeof subject !== "string") return null;
  const trimmed = subject.trim();
  const branchMatch = MERGE_BRANCH_RE.exec(trimmed);
  if (branchMatch) return branchMatch[1];
  const m = MERGE_SUBJECT_RE.exec(trimmed);
  if (!m || NON_UNIT_MERGE_WORDS.has(m[1].toLowerCase())) return null;
  return m[1];
}

async function mapLimit(items, limit, fn) {
  if (!items.length) return;
  let next = 0;
  const count = Math.min(Math.max(1, limit), items.length);
  const workers = Array.from({ length: count }, async () => {
    while (true) {
      const i = next++;
      if (i >= items.length) return;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

async function readFirstLine(fh, size) {
  const chunks = [];
  let pos = 0;
  const max = Math.min(size, FIRST_LINE_MAX);
  while (pos < max) {
    const len = Math.min(FIRST_LINE_CHUNK, max - pos);
    const buf = Buffer.allocUnsafe(len);
    const { bytesRead } = await fh.read(buf, 0, len, pos);
    if (bytesRead <= 0) {
      return { line: Buffer.concat(chunks).toString("utf8"), endOffset: pos, eof: true };
    }
    const nl = buf.indexOf(10, 0);
    if (nl !== -1 && nl < bytesRead) {
      chunks.push(buf.subarray(0, nl));
      return { line: Buffer.concat(chunks).toString("utf8"), endOffset: pos + nl, eof: pos + nl + 1 >= size };
    }
    chunks.push(bytesRead === len ? buf : buf.subarray(0, bytesRead));
    pos += bytesRead;
    if (bytesRead < len) {
      return { line: Buffer.concat(chunks).toString("utf8"), endOffset: pos, eof: true };
    }
  }
  return null;
}

function isBookkeeping(ev) {
  if (ev.type === "archive") return true; // Putting an agent away is not work; bringing it back (unarchive) counts.
  const patch = ev.type === "meta" ? ev.patch : null;
  if (!patch || typeof patch !== "object" || Object.keys(patch).some(k => k !== "labels")) return false;
  const names = patch.labels && typeof patch.labels === "object" ? Object.keys(patch.labels) : [];
  return names.length > 0 && names.every(n => BOOKKEEPING_LABELS.has(n));
}

/** seenAt: the newest event. workAt: the newest one that is not bookkeeping; equal to seenAt whenever the tail cannot prove it. */
async function readTailTimes(fh, size) {
  const near = await readTailWindow(fh, size, TAIL_BYTES);
  if (near.workAt !== null || near.unclear || size <= TAIL_BYTES) return { seenAt: near.seenAt, workAt: near.workAt ?? near.seenAt };
  const far = await readTailWindow(fh, size, TAIL_MAX_BYTES);
  return { seenAt: far.seenAt, workAt: far.workAt ?? far.seenAt };
}

async function readTailWindow(fh, size, maxBytes) {
  let seenAt = null;
  let unclear = false;
  if (size <= 0) return { seenAt, workAt: null, unclear };
  const tailLen = Math.min(size, maxBytes);
  const offset = size - tailLen;
  const buf = Buffer.allocUnsafe(tailLen);
  const { bytesRead } = await fh.read(buf, 0, tailLen, offset);
  if (bytesRead <= 0) return { seenAt, workAt: null, unclear };
  const lines = buf.toString("utf8", 0, bytesRead).split("\n");
  const startIdx = offset > 0 ? 1 : 0;
  for (let i = lines.length - 1; i >= startIdx; i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    try {
      const ev = JSON.parse(raw);
      if (ev && typeof ev === "object") {
        const ts = finiteNum(ev.ts);
        if (ts !== null) {
          seenAt ??= ts;
          if (unclear) return { seenAt, workAt: null, unclear };
          if (!isBookkeeping(ev)) return { seenAt, workAt: ts, unclear };
          continue;
        }
      }
    } catch {
      // Skip malformed or half-written trailing line and keep looking backwards.
    }
    unclear = true; // This line may have been work, so nothing before it can prove the agent was done.
  }
  return { seenAt, workAt: null, unclear };
}

async function readAgentRecord(fullPath, expectedStat, cutoff, onFileRead, openFn = open) {
  return withReadLimit(async () => {
    let fh;
    try {
      fh = await openFn(fullPath, OPEN_FLAGS);
      const fst = await fh.stat();
      if (!fst.isFile() || !Number.isFinite(fst.size) || fst.size < 0 || fst.mtimeMs < cutoff) {
        return { status: "skip" };
      }
      if (expectedStat && (fst.ino !== expectedStat.ino || fst.dev !== expectedStat.dev)) {
        return { status: "skip" };
      }
      if (onFileRead) onFileRead(fullPath);
      const first = await readFirstLine(fh, fst.size);
      const base = { status: "ok", mtimeMs: fst.mtimeMs, size: fst.size, ino: fst.ino, dev: fst.dev };
      if (!first || !first.line.trim()) return { ...base, record: null };
      let obj;
      try { obj = JSON.parse(first.line); } catch { return { ...base, record: null }; }
      if (!obj || typeof obj !== "object" || obj.type !== "created") return { ...base, record: null };

      const wt = parseWorktreeFromCwd(obj.cwd);
      if (!wt) return { ...base, record: null };

      const meta = obj.meta && typeof obj.meta === "object" ? obj.meta : {};
      const labels = meta.labels && typeof meta.labels === "object" ? meta.labels : {};
      const role = (nonEmpty(meta.role) ?? nonEmpty(labels.role) ?? "").toLowerCase();
      const profile = nonEmpty(meta.profile) ?? nonEmpty(labels.profile) ?? "";
      const createdAt = finiteNum(obj.ts);
      const { seenAt, workAt: lastEventAt } = first.eof ? { seenAt: createdAt, workAt: createdAt } : await readTailTimes(fh, fst.size);

      const workId = nonEmpty(labels["vs.work-id"]);
      const runId = nonEmpty(labels["vs.controller-run"]);
      const attemptId = nonEmpty(labels["vs.scheduler-attempt"]);
      const agentId = nonEmpty(obj.agentId) ?? nonEmpty(obj.id) ?? (fullPath.endsWith(".jsonl") ? nonEmpty(basename(fullPath, ".jsonl")) : null);
      const rawPromiseRef = nonEmpty(labels["vs.promise-ref"]);
      const promiseId = rawPromiseRef ? nonEmpty(rawPromiseRef.replace(/^proposal:/i, "")) : null;
      const revision = readRevision(labels["vs.promise-revision"] ?? labels["vs.auth-revision"]);
      const rawWorkKind = nonEmpty(labels["vs.work-kind"]);
      const kindExplicit = rawWorkKind !== null;
      const kind = kindExplicit ? readWorkKind(rawWorkKind) : readWorkKind(labels.kind);

      return {
        ...base,
        record: {
          projectDir: wt.projectDir,
          team: nonEmpty(meta.team),
          unit: wt.unit,
          workId,
          runId,
          attemptId,
          agentId,
          promiseId,
          revision,
          feature: nonEmpty(labels.feature),
          kind,
          kindExplicit,
          isWriter: role === "worker" && isWriterRole(profile),
          createdAt,
          lastEventAt,
          seenAt,
        },
      };
    } catch {
      return { status: "skip" };
    } finally {
      if (fh) {
        try { await fh.close(); } catch { /* ignore */ }
      }
    }
  });
}

// An absolute time: git reads "14d" as the 14th of the month, not as 14 days.
async function defaultGitLogMerges(repoDir, ref, sinceMs) {
  const { stdout } = await execFileAsync(
    "git",
    ["log", "--merges", `--since=@${Math.floor(sinceMs / 1000)}`, "--format=%H%x00%ct%x00%s", ref],
    { cwd: repoDir, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, windowsHide: true },
  );
  return stdout;
}

function isMissingRefError(err) {
  const msg = `${err?.stderr ?? ""}\n${err?.message ?? ""}`;
  return /(?:unknown revision|ambiguous argument|bad revision)/i.test(msg);
}

const DEFAULT_FALLBACK_CANDIDATES = [
  { ref: "origin/master", fullRef: "refs/remotes/origin/master", branch: "master" },
  { ref: "master", fullRef: "refs/heads/master", branch: "master" },
];

function parseOriginHeadSymref(raw) {
  if (typeof raw !== "string") return null;
  const m = /^ref:\s*refs\/remotes\/origin\/([A-Za-z0-9._/-]+)$/.exec(raw.trim());
  if (!m) return null;
  const branch = m[1];
  if (branch.startsWith("-") || branch.endsWith("/") || branch.endsWith(".") || branch.endsWith(".lock") || branch.includes("..")) return null;
  if (branch.split("/").some(p => p === "" || p === "." || p === "..")) return null;
  return branch;
}

function readOriginHeadBranch(repoDir) {
  const commonDir = gitCommonDirOf(repoDir);
  if (!commonDir) return null;
  try {
    return parseOriginHeadSymref(readFileSync(join(commonDir, "refs/remotes/origin/HEAD"), "utf8"));
  } catch {
    return null;
  }
}

/**
 * Resolve a repo's candidate landing refs spawn-free from .git:
 * 1. origin/HEAD symbolic ref target (remote tracking ref)
 * 2. origin/main, origin/master
 * 3. local origin/HEAD target (if remote tracking ref is absent), main, master
 * Returns `{ ref, fullRef, branch, sha }[]` for refs that exist locally.
 */
export function resolveLandingRefs(repoDir) {
  if (typeof repoDir !== "string" || !repoDir) return [];
  const originHead = readOriginHeadBranch(repoDir);
  const candidates = [];
  const seen = new Set();
  const push = (ref, fullRef, branch) => {
    if (seen.has(fullRef)) return;
    seen.add(fullRef);
    const sha = readRefSha(repoDir, fullRef);
    if (sha) candidates.push({ ref, fullRef, branch, sha });
  };
  if (originHead) push(`origin/${originHead}`, `refs/remotes/origin/${originHead}`, originHead);
  push("origin/main", "refs/remotes/origin/main", "main");
  push("origin/master", "refs/remotes/origin/master", "master");
  if (originHead) push(originHead, `refs/heads/${originHead}`, originHead);
  push("main", "refs/heads/main", "main");
  push("master", "refs/heads/master", "master");
  return candidates;
}

async function loadMergesByUnit(repoDir, gitLogFn, sinceMs, allowEmptyOnMissingRefs = false) {
  const run = gitLogFn ?? defaultGitLogMerges;
  const resolved = resolveLandingRefs(repoDir);
  const candidates = resolved.length
    ? resolved
    : (!existsSync(join(repoDir, ".git")) && gitLogFn ? DEFAULT_FALLBACK_CANDIDATES : []);
  let stdout = "";
  let loaded = null;
  let allMissingRef = true;
  for (const candidate of candidates) {
    try {
      stdout = await run(repoDir, candidate.ref, sinceMs);
      loaded = candidate;
      break;
    } catch (err) {
      if (!isMissingRefError(err)) allMissingRef = false;
      // Try fallback ref.
    }
  }
  if (!loaded) {
    if (allowEmptyOnMissingRefs && allMissingRef) return { byUnit: new Map(), mergesLoaded: false, ref: null, fullRef: null, branch: null };
    return null;
  }
  const byUnit = new Map();
  if (typeof stdout !== "string" || !stdout) return { byUnit, mergesLoaded: true, ref: loaded.ref, fullRef: loaded.fullRef, branch: loaded.branch };
  for (const rawLine of stdout.split("\n")) {
    if (!rawLine) continue;
    const parts = rawLine.split("\0");
    if (parts.length < 3) continue;
    const sha = parts[0].trim();
    const ct = Number(parts[1]);
    const subject = parts.slice(2).join("\0");
    if (!SHA_RE.test(sha) || !Number.isFinite(ct) || ct <= 0) continue;
    const unit = parseMergeSubjectUnit(subject);
    if (!unit) continue;
    const ts = ct * 1000;
    let list = byUnit.get(unit);
    if (!list) { list = []; byUnit.set(unit, list); }
    list.push({ sha, ts });
  }
  return { byUnit, mergesLoaded: true, ref: loaded.ref, fullRef: loaded.fullRef, branch: loaded.branch };
}

async function defaultGit(repoDir, args) {
  const { stdout } = await execFileAsync("git", args, { cwd: repoDir, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, windowsHide: true });
  return stdout;
}

/** Commit sha -> { ts, sha } of the first-parent master commit that brought it in, for the commits `git log --since` lists. */
export function parseArrivals(stdout) {
  const commits = new Map();
  for (const line of stdout.split("\n")) {
    const [sha, ct, parents = ""] = line.split("\0");
    if (SHA_RE.test(sha) && Number(ct) > 0) commits.set(sha, { ts: Number(ct) * 1000, parents: parents.split(" ").filter(Boolean) });
  }
  const chain = [];
  for (let sha = commits.keys().next().value; commits.has(sha); sha = commits.get(sha).parents[0]) chain.push(sha);
  const arrivals = new Map();
  for (const sha of chain.reverse()) {
    const by = { ts: commits.get(sha).ts, sha };
    const todo = [sha];
    while (todo.length) {
      const c = todo.pop();
      if (arrivals.has(c) || !commits.has(c)) continue;
      arrivals.set(c, by);
      todo.push(...commits.get(c).parents);
    }
  }
  return arrivals;
}

/** Commits made on each branch itself, from its reflog (null without one); `merge` marks the ones that only joined other work in.
 *  Where a branch was cut or fast-forwarded to is not its own work. */
async function readOwnCommits(git, repoDir, units) {
  const own = new Map(units.map(u => [u, null]));
  const stdout = await git(repoDir, ["log", "-g", "--ignore-missing", "--format=%gD%x00%H%x00%ct%x00%gs", ...units.map(u => `refs/heads/${u}`), "--"]);
  for (const line of stdout.split("\n")) {
    const [selector, sha, ct, ...rest] = line.split("\0");
    const unit = selector.replace(/^refs\/heads\//, "").replace(/@\{[^}]*\}$/, "");
    if (!own.has(unit) || !SHA_RE.test(sha ?? "")) continue;
    const list = own.get(unit) ?? [];
    own.set(unit, list);
    const msg = rest.join("\0");
    const onto = /^rebase.*\(finish\): .* onto ([0-9a-f]+)$/.exec(msg);
    if (onto ? !sha.startsWith(onto[1]) : reflogHasOwnCommit(`\t${msg}`)) {
      list.push({ sha, ts: Number(ct) * 1000, merge: /^(?:merge|pull)\b/.test(msg) });
    }
  }
  return own;
}

/**
 * What each unit's branch says about master.
 * landed: units whose branch is wholly in master, with the time master received their own commits. This finds work merged through a join
 * branch, which leaves no "Merge <unit>" of its own on master. A branch without commits of its own, or with one master lacks, has no
 * landing here.
 * built: units with commits master lacks, and the time of the newest one.
 * empty: units with no branch, or no commits on it but merges, so they have nothing to land.
 * Quiet scans cost one ref listing: the walk of master reruns when master moves, a reflog read when a branch moves.
 */
async function loadBranchStates({ repoDir, projectKey }, target, units, sinceMs, windowMs, cache, git = defaultGit) {
  cache.landings ??= new Map();
  const key = `${projectKey}\0${repoDir}`;
  const masterRef = target.fullRef;
  const masterBranch = target.branch;
  let entry = cache.landings.get(key);
  if (!entry) {
    entry = { masterRef, masterSha: null, arrivals: new Map(), own: new Map(), read: { landed: new Map(), built: new Map(), empty: new Set() } };
    cache.landings.set(key, entry);
  } else if (entry.masterRef !== masterRef) {
    entry.masterRef = masterRef;
    entry.masterSha = null;
    entry.arrivals = new Map();
    entry.read = { landed: new Map(), built: new Map(), empty: new Set() };
  }
  try {
    const refs = new Map((await git(repoDir, ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs/heads", masterRef]))
      .split("\n").filter(Boolean).map(l => l.split("\0")));
    const masterSha = refs.get(masterRef);
    if (!masterSha) return entry.read;
    if (entry.masterSha !== masterSha) {
      // Twice the window: a unit that landed inside it may have older commits.
      entry.arrivals = parseArrivals(await git(repoDir, ["log", "--topo-order", `--since=@${Math.floor((sinceMs - windowMs) / 1000)}`, "--format=%H%x00%ct%x00%P", masterSha]));
      entry.masterSha = masterSha;
    }
    const tipOf = u => refs.get(`refs/heads/${u}`);
    const branches = units.filter(u => u !== masterBranch && tipOf(u));
    const unread = branches.filter(u => entry.own.get(u)?.tip !== tipOf(u));
    if (unread.length) {
      for (const [u, commits] of await readOwnCommits(git, repoDir, unread)) entry.own.set(u, { tip: tipOf(u), commits });
    }
    const landed = new Map();
    const built = new Map();
    const empty = new Set(units.filter(u => !tipOf(u)));
    for (const u of branches) {
      const commits = entry.own.get(u).commits;
      if (!commits) continue;
      if (commits.every(c => c.merge)) empty.add(u);
      if (!entry.arrivals.has(tipOf(u))) {
        // The walk says nothing about commits older than it reaches.
        const missing = commits.filter(c => !c.merge && c.ts >= sinceMs - windowMs && !entry.arrivals.has(c.sha)).map(c => c.ts);
        if (missing.length) built.set(u, Math.max(...missing));
        continue;
      }
      const byArrival = new Map();
      for (const c of commits) {
        const by = entry.arrivals.get(c.sha);
        if (by) byArrival.set(by.sha, { ...by, workedAt: Math.max(c.ts, byArrival.get(by.sha)?.workedAt ?? 0) });
      }
      if (byArrival.size) landed.set(u, [...byArrival.values()]);
    }
    // A branch deleted after we saw it landed is still landed.
    for (const u of units) if (!tipOf(u) && entry.read.landed.has(u)) landed.set(u, entry.read.landed.get(u));
    for (const u of entry.own.keys()) if (!tipOf(u)) entry.own.delete(u);
    entry.read = { landed, built, empty };
  } catch {
    // Keep what the last good read found.
  }
  return entry.read;
}

/** Adds the branch landings to the recorded merges. The sha is the unit's own merge when that covers the work, else null: the merge
 *  that brought a join in belongs to every unit in it, and the page takes one sha to be one landing. */
function addBranchLandings(byUnit, branchLandings, sinceMs) {
  for (const [unit, landings] of branchLandings) {
    const merges = byUnit.get(unit) ?? [];
    const extra = landings.filter(l => l.ts >= sinceMs && !merges.some(m => m.sha === l.sha)).map(l => ({
      ts: l.ts,
      sha: merges.filter(m => m.ts >= l.workedAt && m.ts <= l.ts).sort((a, b) => b.ts - a.ts)[0]?.sha ?? null,
    }));
    if (extra.length) byUnit.set(unit, [...merges, ...extra]);
  }
}

export function resolveScope(opts) {
  const projectKey = typeof opts.project === "string" && opts.project.trim() ? opts.project.trim().toLowerCase() : null;
  if (!projectKey) return null;

  const homeDir = resolve(opts.homeDir || vibesquadHome());
  const agentsDir = opts.agentsDir ? resolve(opts.agentsDir) : join(homeDir, "runner", "agents");
  const rootDir = opts.rootDir;
  const projectDirNames = new Set();
  const repoCandidates = [];

  if (Array.isArray(opts.projectDirs)) {
    for (const d of opts.projectDirs) {
      if (typeof d === "string" && d.trim()) projectDirNames.add(d.trim().toLowerCase());
    }
  }
  if (typeof opts.repoDir === "string" && opts.repoDir.trim()) {
    const r = resolve(opts.repoDir);
    repoCandidates.push(r);
    projectDirNames.add(basename(r).toLowerCase());
  } else if (opts.teamsConfig && typeof opts.teamsConfig === "object") {
    const hit = resolveTeam(opts.teamsConfig, opts.project);
    if (hit.kind === "found") {
      const team = hit.team;
      const collectPaths = paths => {
        if (!Array.isArray(paths)) return;
        for (const p of paths) {
          if (typeof p !== "string" || !p.trim()) continue;
          try {
            const full = rootDir ? resolveProjectPath(p, rootDir) : null;
            if (full) {
              repoCandidates.push(full);
              projectDirNames.add(basename(full).toLowerCase());
            }
          } catch { /* ignore unreadable path */ }
        }
      };
      collectPaths(team.paths);
      if (!repoCandidates.length && Array.isArray(team.lanes)) {
        for (const l of team.lanes) {
          if (!l || typeof l !== "object") continue;
          collectPaths(l.paths);
          if (typeof l.path === "string") collectPaths([l.path]);
        }
      }
    }
  }

  const repoDir = repoCandidates[0] ?? null;
  if (!repoDir || !projectDirNames.size) return null;
  return { homeDir, agentsDir, projectKey, repoDir, projectDirNames };
}

function hasExplicitIdentity(r) {
  return r.workId !== null || r.runId !== null || r.attemptId !== null || r.promiseId !== null;
}

function makeAgg(unit) {
  return {
    unit,
    writerStartAt: null,
    lastEventAt: null,
    writerFeature: null,
    writerFeatureAt: Infinity,
    anyFeature: null,
    anyFeatureAt: Infinity,
    writerWorkIds: new Map(),
    writerRunIds: new Map(),
    writerAttemptIds: new Map(),
    writerAgentIds: new Map(),
    writerPromiseIds: new Map(),
    writerPromiseRevs: new Map(),
    writerRevisions: new Set(),
    writerExplicitKinds: new Set(),
    writerFallbackKinds: new Set(),
    hasExplicit: false,
    landedAt: null,
    landedSha: null,
  };
}

function recordIdentityConflicts(agg, r) {
  if (r.workId !== null && agg.writerWorkIds.size > 0 && !agg.writerWorkIds.has(r.workId.toLowerCase())) return true;
  if (r.runId !== null && agg.writerRunIds.size > 0 && !agg.writerRunIds.has(r.runId.toLowerCase())) return true;
  if (r.attemptId !== null && agg.writerAttemptIds.size > 0 && !agg.writerAttemptIds.has(r.attemptId.toLowerCase())) return true;
  if (r.promiseId !== null) {
    const pid = r.promiseId.toLowerCase();
    if (agg.writerPromiseIds.size > 0 && !agg.writerPromiseIds.has(pid)) return true;
    const existingRevs = agg.writerPromiseRevs.get(pid);
    if (existingRevs && existingRevs.size > 0 && r.revision !== null) {
      const known = [...existingRevs].filter(x => x !== null);
      if (known.length > 0 && !known.includes(r.revision)) return true;
    }
  }
  return false;
}

function recordIdentityMatches(agg, r) {
  if (recordIdentityConflicts(agg, r)) return false;
  if (r.workId !== null && agg.writerWorkIds.has(r.workId.toLowerCase())) return true;
  if (r.runId !== null && agg.writerRunIds.has(r.runId.toLowerCase())) return true;
  if (r.attemptId !== null && agg.writerAttemptIds.has(r.attemptId.toLowerCase())) return true;
  if (r.promiseId !== null) {
    const pid = r.promiseId.toLowerCase();
    const existingRevs = agg.writerPromiseRevs.get(pid);
    if (existingRevs && existingRevs.has(r.revision)) return true;
  }
  return false;
}

function absorbRecord(agg, r) {
  const orderAt = r.createdAt ?? Infinity;
  if (r.isWriter && r.createdAt !== null) {
    if (agg.writerStartAt === null || r.createdAt < agg.writerStartAt) agg.writerStartAt = r.createdAt;
  }
  if (r.lastEventAt !== null) {
    if (agg.lastEventAt === null || r.lastEventAt > agg.lastEventAt) agg.lastEventAt = r.lastEventAt;
  }
  if (r.feature !== null) {
    if (r.isWriter && orderAt < agg.writerFeatureAt) {
      agg.writerFeature = r.feature;
      agg.writerFeatureAt = orderAt;
    }
    if (orderAt < agg.anyFeatureAt) {
      agg.anyFeature = r.feature;
      agg.anyFeatureAt = orderAt;
    }
  }
  if (r.isWriter) {
    if (hasExplicitIdentity(r)) agg.hasExplicit = true;
    if (r.workId !== null) {
      const k = r.workId.toLowerCase();
      if (!agg.writerWorkIds.has(k)) agg.writerWorkIds.set(k, r.workId);
    }
    if (r.runId !== null) {
      const k = r.runId.toLowerCase();
      if (!agg.writerRunIds.has(k)) agg.writerRunIds.set(k, r.runId);
    }
    if (r.attemptId !== null) {
      const k = r.attemptId.toLowerCase();
      if (!agg.writerAttemptIds.has(k)) agg.writerAttemptIds.set(k, r.attemptId);
    }
    if (r.agentId !== null) {
      const k = r.agentId.toLowerCase();
      if (!agg.writerAgentIds.has(k)) agg.writerAgentIds.set(k, r.agentId);
    }
    if (r.promiseId !== null) {
      const k = r.promiseId.toLowerCase();
      if (!agg.writerPromiseIds.has(k)) agg.writerPromiseIds.set(k, r.promiseId);
      let revs = agg.writerPromiseRevs.get(k);
      if (!revs) { revs = new Set(); agg.writerPromiseRevs.set(k, revs); }
      revs.add(r.revision);
    }
    if (r.revision !== null) agg.writerRevisions.add(r.revision);
    if (r.kind !== null) {
      if (r.kindExplicit) agg.writerExplicitKinds.add(r.kind);
      else agg.writerFallbackKinds.add(r.kind);
    }
  }
}

function inScope(r, scope) {
  return Boolean(r) && scope.projectDirNames.has(r.projectDir.toLowerCase()) && (r.team === null || same(r.team, scope.projectKey));
}

/** Agents whose work ended before their unit merged and whose later events are only bookkeeping, so the page can tell the two apart. */
function labelOnlyAgents(records, scope, mergesByUnit) {
  return records
    .filter(r => inScope(r, scope) && r.agentId !== null && r.lastEventAt !== null && r.seenAt !== null &&
      (mergesByUnit.get(r.unit) ?? []).some(m => r.lastEventAt < m.ts && m.ts <= r.seenAt))
    .map(r => ({ agentId: r.agentId, workAt: r.lastEventAt, seenAt: r.seenAt }))
    .sort((a, b) => a.agentId.localeCompare(b.agentId));
}

function aggregateUnits(records, scope, mergesByUnit, branches = null) {
  const byUnit = new Map();
  for (const r of records) {
    if (!inScope(r, scope)) continue;
    let list = byUnit.get(r.unit);
    if (!list) { list = []; byUnit.set(r.unit, list); }
    list.push(r);
  }

  const singleValue = map => (map.size === 1 ? [...map.values()][0] : null);
  const units = [];

  for (const [unit, unitRecords] of byUnit.entries()) {
    const writers = unitRecords.filter(r => r.isWriter).sort((a, b) => {
      const at = a.createdAt ?? Infinity;
      const bt = b.createdAt ?? Infinity;
      if (at !== bt) return at - bt;
      return (a.agentId ?? "").localeCompare(b.agentId ?? "");
    });
    const nonWriters = unitRecords.filter(r => !r.isWriter).sort((a, b) => {
      const at = a.createdAt ?? Infinity;
      const bt = b.createdAt ?? Infinity;
      if (at !== bt) return at - bt;
      return (a.agentId ?? "").localeCompare(b.agentId ?? "");
    });
    const merges = [...(mergesByUnit.get(unit) ?? [])].sort((a, b) => a.ts - b.ts);
    const hasMergeBetween = (startTs, nextTs) =>
      startTs !== null && nextTs !== null && merges.some(m => m.ts > startTs && m.ts <= nextTs);

    const groups = [];
    for (const r of writers) {
      let target = null;
      if (hasExplicitIdentity(r)) {
        target = groups.find(g => g.hasExplicit && recordIdentityMatches(g, r)) ?? null;
      } else {
        target = [...groups].reverse().find(g => !g.hasExplicit && !hasMergeBetween(g.writerStartAt, r.createdAt)) ?? null;
      }
      if (!target) {
        target = makeAgg(unit);
        groups.push(target);
      }
      absorbRecord(target, r);
    }

    if (!groups.length && nonWriters.length) {
      const fallback = makeAgg(unit);
      for (const r of nonWriters) absorbRecord(fallback, r);
      groups.push(fallback);
    } else {
      for (const r of nonWriters) {
        let target = null;
        if (hasExplicitIdentity(r)) {
          target = groups.find(g => g.hasExplicit && recordIdentityMatches(g, r)) ?? null;
        } else if (groups.length === 1) {
          target = groups[0];
        } else if (r.createdAt !== null) {
          const startedBefore = groups.filter(g => g.writerStartAt !== null && g.writerStartAt <= r.createdAt);
          if (startedBefore.length) {
            startedBefore.sort((a, b) => a.writerStartAt - b.writerStartAt);
            target = startedBefore[startedBefore.length - 1];
          }
        }
        if (target) absorbRecord(target, r);
      }
    }

    // Associate each merge landing with the latest writer run in this worktree that started strictly before it.
    const startedGroups = groups
      .filter(g => g.writerStartAt !== null)
      .sort((a, b) => a.writerStartAt - b.writerStartAt);
    for (const m of merges) {
      let owner = null;
      for (const g of startedGroups) {
        if (g.writerStartAt < m.ts) owner = g;
        else break;
      }
      if (owner && (owner.landedAt === null || m.ts > owner.landedAt)) {
        owner.landedAt = m.ts;
        owner.landedSha = m.sha;
      }
    }

    // Commits master lacks belong to the latest writer run that started before the newest of them.
    const builtAt = writers.length ? branches?.built.get(unit) ?? null : null;
    const builder = builtAt === null ? null : startedGroups.filter(g => g.writerStartAt <= builtAt).at(-1) ?? groups[0];
    const nothingToLand = !writers.length && branches?.empty.has(unit) === true;

    for (const agg of groups) {
      const workId = singleValue(agg.writerWorkIds);
      const runId = singleValue(agg.writerRunIds);
      const attemptId = singleValue(agg.writerAttemptIds);
      const agentId = singleValue(agg.writerAgentIds);
      const promiseId = singleValue(agg.writerPromiseIds);
      const revision = agg.writerPromiseIds.size <= 1 && agg.writerRevisions.size === 1
        ? [...agg.writerRevisions][0] : null;
      const kind = agg.writerExplicitKinds.size === 1 ? [...agg.writerExplicitKinds][0]
        : agg.writerExplicitKinds.size > 1 ? null
        : agg.writerFallbackKinds.size === 1 ? [...agg.writerFallbackKinds][0]
        : null;
      units.push({
        unit: agg.unit,
        ...(workId ? { workId } : {}),
        ...(runId ? { runId } : {}),
        ...(attemptId ? { attemptId } : {}),
        ...(agentId ? { agentId } : {}),
        ...(promiseId ? { promiseId } : {}),
        ...(revision !== null ? { revision } : {}),
        feature: agg.writerFeature ?? agg.anyFeature ?? null,
        kind,
        writerStartAt: agg.writerStartAt,
        lastEventAt: agg.lastEventAt,
        landedAt: agg.landedAt,
        landedSha: agg.landedSha,
        ...(agg === builder ? { builtAt } : {}),
        ...(nothingToLand ? { nothingToLand } : {}),
      });
    }
  }

  units.sort((a, b) => {
    const bt = b.lastEventAt ?? b.writerStartAt ?? 0;
    const at = a.lastEventAt ?? a.writerStartAt ?? 0;
    if (bt !== at) return bt - at;
    return a.unit.localeCompare(b.unit);
  });
  return units;
}

async function walkAgentsDir(agentsDir, fileCache, cutoff, opts) {
  const lstatFn = opts.lstatFn ?? lstat;
  const openFn = opts.openFn ?? open;
  if (opts.onDirWalk) opts.onDirWalk(agentsDir);
  const records = [];
  let names = [];
  try {
    names = (await readdir(agentsDir)).filter(name => name.endsWith(".jsonl"));
  } catch {
    names = [];
  }

  const seen = new Set(names);
  for (const key of fileCache.keys()) {
    if (!seen.has(key)) fileCache.delete(key);
  }

  await mapLimit(names, READ_CONCURRENCY, async name => {
    const fullPath = join(agentsDir, name);
    let st;
    try {
      st = await lstatFn(fullPath);
    } catch {
      fileCache.delete(name);
      return;
    }
    if (!st.isFile() || st.mtimeMs < cutoff) {
      fileCache.delete(name);
      return;
    }
    const cached = fileCache.get(name);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size && cached.ino === st.ino && cached.dev === st.dev) {
      if (cached.record) records.push(cached.record);
      return;
    }
    const result = await readAgentRecord(fullPath, st, cutoff, opts.onFileRead, openFn);
    if (result.status !== "ok") {
      fileCache.delete(name);
      return;
    }
    fileCache.set(name, {
      mtimeMs: result.mtimeMs,
      size: result.size,
      ino: result.ino,
      dev: result.dev,
      record: result.record,
    });
    if (result.record) records.push(result.record);
  });

  return records;
}

function getDirRecords(agentsDir, cache, now, maxAgeMs, opts) {
  if (!cache.dirs) cache.dirs = new Map();
  let dirEntry = cache.dirs.get(agentsDir);
  if (!dirEntry) {
    dirEntry = { records: null, lastScanStartedAt: null, lastMaxAgeMs: null, inFlight: null };
    cache.dirs.set(agentsDir, dirEntry);
  }
  if (dirEntry.inFlight) return dirEntry.inFlight;
  const reuseMs = opts.reuseDirIfFreshMs;
  if (
    typeof reuseMs === "number" &&
    dirEntry.records !== null &&
    dirEntry.lastScanStartedAt !== null &&
    dirEntry.lastMaxAgeMs === maxAgeMs &&
    now - dirEntry.lastScanStartedAt < reuseMs
  ) {
    return Promise.resolve(dirEntry.records);
  }

  let fileCache = cache.filesByDir.get(agentsDir);
  if (!fileCache) {
    fileCache = new Map();
    cache.filesByDir.set(agentsDir, fileCache);
  }

  const cutoff = now - maxAgeMs;
  dirEntry.lastScanStartedAt = now;
  dirEntry.lastMaxAgeMs = maxAgeMs;
  dirEntry.inFlight = walkAgentsDir(agentsDir, fileCache, cutoff, opts)
    .then(records => {
      dirEntry.records = records;
      return records;
    })
    .finally(() => {
      dirEntry.inFlight = null;
    });
  return dirEntry.inFlight;
}

async function scanTimelineHistoryInternal(opts = {}) {
  const scope = resolveScope(opts);
  if (!scope) return null;
  const cache = opts.cache ?? sharedCache;
  const now = typeof opts.nowFn === "function" ? opts.nowFn() : Date.now();
  const maxAgeMs = typeof opts.maxAgeMs === "number" ? opts.maxAgeMs : HISTORY_MAX_AGE_MS;

  const mergesPromise = loadMergesByUnit(scope.repoDir, opts.gitLogFn, now - maxAgeMs, Boolean(opts.allowEmptyOnMissingRefs));
  const records = await getDirRecords(scope.agentsDir, cache, now, maxAgeMs, opts);
  const mergesResult = await mergesPromise;
  if (mergesResult === null) return null;
  let branches = null;
  if (mergesResult.ref) {
    const wanted = [...new Set(records.filter(r => inScope(r, scope)).map(r => r.unit))];
    branches = await loadBranchStates(scope, mergesResult, wanted, now - maxAgeMs, maxAgeMs, cache, opts.gitFn);
    addBranchLandings(mergesResult.byUnit, branches.landed, now - maxAgeMs);
  }
  const units = aggregateUnits(records, scope, mergesResult.byUnit, branches);
  const labelOnly = labelOnlyAgents(records, scope, mergesResult.byUnit);
  const generatedAt = typeof opts.nowFn === "function" ? opts.nowFn() : Date.now();
  return { snapshot: { generatedAt, units, ...(labelOnly.length ? { labelOnly } : {}) }, mergesLoaded: mergesResult.mergesLoaded };
}

export async function scanTimelineHistory(opts = {}) {
  const result = await scanTimelineHistoryInternal(opts);
  return result ? result.snapshot : null;
}

export function getTimelineHistory(opts = {}) {
  try {
    const scope = resolveScope(opts);
    if (!scope) return null;
    const cache = opts.cache ?? sharedCache;
    const key = `${scope.agentsDir}\0${scope.projectKey}\0${scope.repoDir}`;
    let entry = cache.projects.get(key);
    if (!entry) {
      entry = { snapshot: null, mergesLoaded: false, lastScanStartedAt: null, inFlight: null };
      cache.projects.set(key, entry);
    }
    const now = typeof opts.nowFn === "function" ? opts.nowFn() : Date.now();
    const refreshIntervalMs = typeof opts.refreshIntervalMs === "number"
      ? opts.refreshIntervalMs
      : HISTORY_REFRESH_INTERVAL_MS;
    if (!entry.inFlight && (entry.lastScanStartedAt === null || now - entry.lastScanStartedAt >= refreshIntervalMs)) {
      entry.lastScanStartedAt = now;
      entry.inFlight = scanTimelineHistoryInternal({
        ...opts,
        cache,
        reuseDirIfFreshMs: refreshIntervalMs,
        allowEmptyOnMissingRefs: !entry.mergesLoaded,
      })
        .then(result => {
          if (result) {
            entry.mergesLoaded = Boolean(result.mergesLoaded);
            entry.snapshot = result.snapshot;
          }
        })
        .catch(() => {
          // Leave previous snapshot (or null before first scan) intact.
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
