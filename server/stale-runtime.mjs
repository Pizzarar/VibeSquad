import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const STAMP_FILE = "build-stamp.json";
const GIT_TIMEOUT_MS = 2000;
const CACHE_MS = 60_000;

const defaultGit = (repo, args) =>
  execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", timeout: GIT_TIMEOUT_MS, windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }).trim();

const defaultGitAsync = (repo, args) =>
  new Promise((resolve, reject) => {
    execFile("git", ["-C", repo, ...args], { encoding: "utf8", timeout: GIT_TIMEOUT_MS, windowsHide: true }, (err, out) => (err ? reject(err) : resolve(String(out).trim())));
  });

/** Where the server publishes its stale state so `vs` can warn without running git or an HTTP call. */
export function staleFilePath(env = process.env) {
  return join(env.VIBESQUAD_HOME || join(homedir(), ".vibesquad"), "stale.json");
}

/** Stamp shipped in the installer: commit + time only, never the build machine's checkout path (`repo` is dev-sync only). */
export function packagedStamp({ commit, builtAt }) {
  return { commit, builtAt };
}

/** Inspect `build-stamp.json`, distinguishing missing vs corrupt/malformed vs valid. */
export function inspectBuildStamp(rootDir) {
  if (!rootDir) return { status: "missing" };
  let raw;
  try {
    raw = readFileSync(join(rootDir, STAMP_FILE), "utf8");
  } catch (err) {
    return err?.code === "ENOENT" ? { status: "missing" } : { status: "corrupt" };
  }
  try {
    const s = JSON.parse(raw);
    if (!s || typeof s.commit !== "string" || !s.commit.trim()) return { status: "corrupt" };
    return { status: "ok", stamp: typeof s.repo === "string" ? s : { ...s, repo: undefined } };
  } catch {
    return { status: "corrupt" };
  }
}

/** Build stamp `{commit, builtAt, repo?}`; `repo` exists only for dev-synced runtimes, not the packaged app. Null when absent or malformed. */
export function readBuildStamp(rootDir) {
  const res = inspectBuildStamp(rootDir);
  return res.status === "ok" ? res.stamp : null;
}

let bootStamp = null;
let bootStampCaptured = false;

/**
 * Freeze the build stamp this process loaded at start. A later sync may overwrite build-stamp.json
 * while a restart is pending, so runtime-version checks must read this snapshot instead of disk.
 */
export function captureBootBuildStamp(rootDir, { force = false, read = readBuildStamp, fallbackCommit = null, fallbackRepo = null } = {}) {
  if (bootStampCaptured && !force) return bootStamp;
  bootStampCaptured = true;
  const raw = rootDir ? read(rootDir) : null;
  if (raw && typeof raw.commit === "string" && raw.commit.trim()) {
    bootStamp = {
      commit: raw.commit.trim().toLowerCase(),
      ...(typeof raw.repo === "string" && raw.repo.trim() ? { repo: raw.repo.trim() } : {}),
      ...(typeof raw.builtAt === "string" ? { builtAt: raw.builtAt } : {}),
    };
    return bootStamp;
  }
  if (typeof fallbackCommit === "string" && fallbackCommit.trim()) {
    bootStamp = {
      commit: fallbackCommit.trim().toLowerCase(),
      ...(typeof fallbackRepo === "string" && fallbackRepo.trim() ? { repo: fallbackRepo.trim() } : {}),
    };
    return bootStamp;
  }
  bootStamp = null;
  return bootStamp;
}

/** Build stamp captured at process start; null when absent or not yet captured. */
export function getBootBuildStamp() {
  return bootStamp;
}

/** Reset the captured boot stamp (tests). */
export function resetBootBuildStamp() {
  bootStamp = null;
  bootStampCaptured = false;
}

const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const SHORT_OR_FULL_SHA_RE = /^[0-9a-f]{7,40}$/i;

/**
 * Compare a runtime build-stamp against a requested tip (commit sha or branch/ref name).
 * Returns `{ checked, match, stampCommit, tipCommit }`:
 * - `checked: false` when there is no stamp commit or `tip` is a ref that cannot be resolved in `stamp.repo`.
 * - `checked: true, match: false` when the stamped commit differs from the requested tip.
 */
export function checkStampAgainstTip(stamp, tip, { git = defaultGit, exists = existsSync } = {}) {
  const stampCommit = typeof stamp?.commit === "string" && stamp.commit.trim() ? stamp.commit.trim().toLowerCase() : null;
  const t = String(tip ?? "").trim();
  if (!stampCommit || !t) return { checked: false, match: true, stampCommit, tipCommit: null };
  const shasMatch = (a, b) => {
    const x = a.toLowerCase();
    const y = b.toLowerCase();
    if (x === y) return true;
    return Math.min(x.length, y.length) >= 7 && (x.startsWith(y) || y.startsWith(x));
  };
  if (SHORT_OR_FULL_SHA_RE.test(t)) {
    const tipCommit = t.toLowerCase();
    return { checked: true, match: shasMatch(tipCommit, stampCommit), stampCommit, tipCommit };
  }
  const repo = typeof stamp?.repo === "string" ? stamp.repo : null;
  if (!repo || !exists(repo)) return { checked: false, match: true, stampCommit, tipCommit: null };
  let resolved = readRefSha(repo, `refs/heads/${t}`) || readRefSha(repo, `refs/remotes/${t}`) || readRefSha(repo, t);
  if (!resolved) {
    try {
      const out = git(repo, ["rev-parse", "--verify", `${t}^{commit}`]);
      if (SHORT_OR_FULL_SHA_RE.test(out)) resolved = out.toLowerCase();
    } catch {}
  }
  if (!resolved) return { checked: false, match: true, stampCommit, tipCommit: null };
  return { checked: true, match: shasMatch(resolved, stampCommit), stampCommit, tipCommit: resolved };
}

/**
 * Resolve `{gitDir, commonDir}` for a checkout root or a git dir, following a linked worktree's `gitdir:` file and
 * `commondir` (mirrors providers-catalog readHeadShaFs). `root` may be the checkout root (with a `.git` file/dir) or the
 * git dir itself (`stamp.repo` = `git rev-parse --git-common-dir`). Null when a `.git` file can't be parsed.
 */
function gitDirs(root) {
  let gitDir = root;
  try {
    const dotGit = join(root, ".git");
    const st = statSync(dotGit);
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
      if (!m) return null;
      gitDir = resolve(root, m[1].trim());
    } else if (st.isDirectory()) {
      gitDir = dotGit;
    }
  } catch {
    // No `.git` entry: `root` is already a git dir.
  }
  let commonDir = gitDir;
  try { commonDir = resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim()); } catch { /* not a linked worktree */ }
  return { gitDir, commonDir };
}

/** Spawn-free common git dir for a checkout root or git dir; null when unreadable. */
export function gitCommonDirOf(root) {
  if (typeof root !== "string" || !root.trim()) return null;
  const dirs = gitDirs(root);
  return dirs ? dirs.commonDir : null;
}

/**
 * Full sha of a named ref (e.g. `refs/heads/master`) read straight from the .git files, no spawn. Loose ref first, then
 * packed-refs, as git resolves it. Null when it can't be read (reftable, a symref chain, a missing ref): the caller never
 * guesses a sha.
 */
export function readRefSha(root, ref) {
  try {
    if (ref.split("/").some((p) => p === ".." || p === "." || p === "")) return null;
    const dirs = gitDirs(root);
    if (!dirs) return null;
    let loose = null;
    try { loose = readFileSync(join(dirs.commonDir, ref), "utf8").trim(); } catch { /* not a loose ref */ }
    if (loose !== null) return SHA_RE.test(loose) ? loose.toLowerCase() : null; // a symref or junk: let git decide
    let packed = "";
    try { packed = readFileSync(join(dirs.commonDir, "packed-refs"), "utf8"); } catch { return null; }
    for (const line of packed.split("\n")) {
      const [sha, name] = line.trim().split(/\s+/);
      if (name === ref && SHA_RE.test(sha)) return sha.toLowerCase();
    }
    return null;
  } catch {
    return null;
  }
}

// idea-2851: the runtime tracks origin/master (what leads push and sync pulls), not the shared main checkout's local master,
// which can carry unpushed docs commits or trail origin. Local refs only (no fetch); local master is the no-remote fallback.
const TRACKED_REFS = ["refs/remotes/origin/master", "refs/heads/master"];
// Paths sync never copies into the runtime (sync-runtime DIRT_IGNORED_DIRS): commits touching only these are not "behind".
const NON_RUNTIME_PATHSPEC = ["--", ":(exclude)docs", ":(exclude)artifacts"];
const countArgs = (stamp, head) => ["rev-list", "--count", `${stamp}..${head}`, ...NON_RUNTIME_PATHSPEC];
const unknownStale = (reason) => ({ unknown: true, reason });
const staleOf = (stamp, head, behindRaw) => {
  const behind = Number.parseInt(behindRaw, 10);
  if (!Number.isFinite(behind)) return unknownStale("git-failed");
  if (behind <= 0) return null;
  return { built: stamp.commit.slice(0, 7), head: head.slice(0, 7), behind };
};

/** Sha the runtime should track (origin/master, else local master) read spawn-free from .git; null when unreadable. */
export function trackedRefSha(repo) {
  for (const ref of TRACKED_REFS) {
    const sha = readRefSha(repo, ref);
    if (sha) return sha;
  }
  return null;
}

/** `{built, head, behind}` when stale, `null` when up to date (or packaged without repo), `{unknown: true, reason}` when freshness cannot be checked. */
export function computeStale({ rootDir, git = defaultGit, exists = existsSync } = {}) {
  try {
    const inspected = inspectBuildStamp(rootDir);
    if (inspected.status === "missing") return unknownStale("stamp-missing");
    if (inspected.status === "corrupt") return unknownStale("stamp-corrupt");
    const stamp = inspected.stamp;
    if (!stamp.repo) return null;
    if (!exists(stamp.repo)) return unknownStale("repo-missing");
    let head = "";
    for (const ref of ["origin/master", "master"]) {
      try { head = git(stamp.repo, ["rev-parse", "--verify", "-q", ref]); } catch { head = ""; }
      if (head) break;
    }
    if (!head) return unknownStale("ref-missing");
    if (head === stamp.commit) return null;
    return staleOf(stamp, head, git(stamp.repo, countArgs(stamp.commit, head)));
  } catch {
    return unknownStale("git-failed");
  }
}

/** computeStale with an async git: the /health path must never block the loop on two git spawns (idea-225). */
export async function computeStaleAsync({ rootDir, git = defaultGitAsync, exists = existsSync } = {}) {
  try {
    const inspected = inspectBuildStamp(rootDir);
    if (inspected.status === "missing") return unknownStale("stamp-missing");
    if (inspected.status === "corrupt") return unknownStale("stamp-corrupt");
    const stamp = inspected.stamp;
    if (!stamp.repo) return null;
    if (!exists(stamp.repo)) return unknownStale("repo-missing");
    let head = "";
    for (const ref of ["origin/master", "master"]) {
      try { head = await git(stamp.repo, ["rev-parse", "--verify", "-q", ref]); } catch { head = ""; }
      if (head) break;
    }
    if (!head) return unknownStale("ref-missing");
    if (head === stamp.commit) return null;
    return staleOf(stamp, head, await git(stamp.repo, countArgs(stamp.commit, head)));
  } catch {
    return unknownStale("git-failed");
  }
}

let inflight = null;
let generation = 0;
let cached = { at: 0, value: null, stampCommit: null, master: null };

// idea-595: the cache is also keyed on refs/heads/master (a spawn-free .git read), so a reset/commit on master drops it at once
// instead of /health showing a reset-away head for up to CACHE_MS.
const masterOf = (stamp) => (stamp?.repo ? trackedRefSha(stamp.repo) : null);
const cacheFresh = (now, curStampCommit, master) => cached.at && now - cached.at < CACHE_MS && curStampCommit === cached.stampCommit && master === cached.master;

/** Cached `computeStale` (60s) that also mirrors the result (plus the master it read) to stale.json for the CLI. */
export function getStale({ rootDir, env = process.env, now = Date.now(), compute = computeStale } = {}) {
  const stamp = rootDir ? readBuildStamp(rootDir) : null;
  const curStampCommit = stamp?.commit ?? null;
  const master = masterOf(stamp); // read before compute: a master that moves mid-compute mismatches next call and recomputes
  if (cacheFresh(now, curStampCommit, master)) return cached.value;
  const value = compute({ rootDir });
  cached = { at: now, value, stampCommit: curStampCommit, master };
  try {
    const file = staleFilePath(env);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify({ stale: value, master, repo: stamp?.repo ?? null }));
  } catch {}
  return value;
}

/**
 * Async getStale: resolves at once with the cached value while it is under 60s old (same stamp); otherwise refreshes it
 * (single-flight, async git, async stale.json write) and resolves with the new value. Never blocks the loop on git.
 */
export function refreshStale({ rootDir, env = process.env, now = Date.now(), compute = computeStaleAsync } = {}) {
  const stamp = rootDir ? readBuildStamp(rootDir) : null;
  const curStampCommit = stamp?.commit ?? null;
  const master = masterOf(stamp);
  if (cacheFresh(now, curStampCommit, master)) return Promise.resolve(cached.value);
  if (inflight) return inflight;
  const gen = generation;
  const p = (async () => {
    try {
      const value = await compute({ rootDir });
      if (gen !== generation) return value; // resetStaleCache ran mid-flight: don't resurrect the dropped cache or file
      cached = { at: now, value, stampCommit: curStampCommit, master };
      try {
        const file = staleFilePath(env);
        await mkdir(join(file, ".."), { recursive: true });
        await writeFile(file, JSON.stringify({ stale: value, master, repo: stamp?.repo ?? null }));
      } catch {}
      return value;
    } finally {
      if (inflight === p) inflight = null;
    }
  })();
  inflight = p;
  return p;
}

/** Last cached value only: no git, no stale.json write (the read-only /health path). */
export function peekStale(rootDir) {
  // A sync rewrote build-stamp.json since the value was cached: it describes the old build, so report nothing rather than a stale toast.
  if (rootDir && cached.at) {
    const stamp = readBuildStamp(rootDir);
    if ((stamp?.commit ?? null) !== cached.stampCommit || masterOf(stamp) !== cached.master) return null; // idea-595
  }
  return cached.value;
}

export function resetStaleCache() {
  cached = { at: 0, value: null, stampCommit: null, master: null };
  inflight = null;
  generation += 1;
}

/**
 * One-line CLI warning from the published stale.json; null when fresh, missing, unreadable, or when refs/heads/master has
 * moved since stale.json was written (e.g. `git reset --keep HEAD~1` dropped the named head). The master re-check is a
 * spawn-free .git read, so `vs` never shells out on this path.
 */
export function staleWarning(env = process.env) {
  try {
    const s = JSON.parse(readFileSync(staleFilePath(env), "utf8"));
    const stale = s?.stale;
    if (!stale) return null;
    if (stale.unknown === true) {
      return `vs: build freshness unknown (${typeof stale.reason === "string" && stale.reason ? stale.reason : "unknown"}).`;
    }
    if (!(stale.behind > 0)) return null;
    if (typeof s.repo === "string" && typeof s.master === "string") {
      const cur = trackedRefSha(s.repo);
      if (cur && cur !== s.master) return null; // master moved since this was computed: don't name a dropped commit
    }
    return `vs: running an older build: ${stale.behind} commit${stale.behind === 1 ? "" : "s"} behind (${stale.built} vs ${stale.head}). Rebuild.`;
  } catch {
    return null;
  }
}
