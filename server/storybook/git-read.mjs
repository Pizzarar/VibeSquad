// Storybook pinned-sha reader. Storybook is read-only toward the project repo: every read is `git show <sha>:<path>`,
// `git ls-tree`, `git rev-parse` or `git cat-file`, run through execFile with an args array (no shell). The working tree is
// never read, so a stale or dirty local checkout cannot leak into a report.
// The one exception to "read-only" is fetchRepo(): an optional, rate-limited `git fetch` that only moves remote-tracking refs.
// SB1 exports and tests it on a fake repo only; nothing in SB1 calls it against a real project.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readStorybookStateFile, writeStorybookStateFile } from "./state-file.mjs";

const MAX_BUFFER = 256 * 1024 * 1024;
export const FETCH_MIN_INTERVAL_MS = 60 * 60 * 1000;
const MAX_GITFILE_BYTES = 4096;
const NULL_DEV = process.platform === "win32" ? "NUL" : "/dev/null";

const GIT_ENV_ALLOWLIST = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "TZ",
  "XDG_CONFIG_HOME",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMDATA",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_AUTHOR_DATE",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
  "GIT_COMMITTER_DATE",
]);

const SAFE_GIT_ENV = Object.freeze({
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_ASKPASS: "",
  SSH_ASKPASS: "",
  GCM_INTERACTIVE: "never",
  GIT_ALLOW_PROTOCOL: "",
  LC_ALL: "C",
});

const SAFE_GIT_FETCH_ENV = Object.freeze({
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_ATTR_NOSYSTEM: "1",
});

const SAFE_GIT_CONFIG_ARGS = Object.freeze([
  "-c", `core.hooksPath=${NULL_DEV}`,
  "-c", "core.fsmonitor=false",
  "-c", "core.sshCommand=",
  "-c", "protocol.allow=never",
  "-c", "commit.gpgsign=false",
  "-c", "tag.gpgsign=false",
  "-c", "credential.helper=",
  "-c", "core.pager=",
  "-c", "core.editor=false",
  "-c", "diff.external=",
  "-c", "gc.auto=0",
  "-c", "maintenance.auto=false",
]);

const SAFE_GIT_FETCH_CONFIG_ARGS = Object.freeze([
  "-c", `core.hooksPath=${NULL_DEV}`,
  "-c", "core.fsmonitor=false",
  "-c", "commit.gpgsign=false",
  "-c", "tag.gpgsign=false",
  "-c", "core.pager=",
  "-c", "core.editor=false",
  "-c", "diff.external=",
  "-c", "gc.auto=0",
  "-c", "maintenance.auto=false",
]);

function buildSafeGitEnv(sourceEnv = process.env, { literalPathspecs = false } = {}) {
  const out = {};
  if (sourceEnv && typeof sourceEnv === "object") {
    for (const [key, value] of Object.entries(sourceEnv)) {
      if (value === undefined) continue;
      if (GIT_ENV_ALLOWLIST.has(key.toUpperCase())) out[key] = value;
    }
  }
  return { ...out, ...SAFE_GIT_ENV, ...(literalPathspecs ? { GIT_LITERAL_PATHSPECS: "1" } : {}) };
}

const normFsPath = (p) => (process.platform === "win32" ? String(p).toLowerCase() : String(p));
const sameRealPath = (a, b) => normFsPath(a) === normFsPath(b);

function isInsideRoot(target, root) {
  let realRoot;
  try { realRoot = fs.realpathSync.native(root); } catch { return false; }
  const rel = path.relative(normFsPath(realRoot), normFsPath(target));
  return rel !== "" && rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

function readSmallRegularFile(filePath) {
  const st = fs.lstatSync(filePath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size > MAX_GITFILE_BYTES) return null;
  try { return fs.readFileSync(filePath, "utf8"); } catch { return null; }
}

/**
 * Inspect and confine a repository's `.git` entry.
 * - Rejects symlinked `.git` entries and non-file/non-dir entries.
 * - For a `.git` directory: verifies its realpath stays at `<repoRoot>/.git` and has no `commondir` redirect.
 * - For a `.git` gitfile (linked worktree): verifies `gitdir`, `commondir`, `<common>/worktrees/`, and the
 *   back-pointer `gitdir` file all resolve cleanly without symlinks, and stay within `allowedRoots` (or match
 *   `expectedCommonDir` when verifying a linked worktree owned by a known main repo).
 */
export function inspectGitDir(repoPath, { allowedRoots = null, expectedCommonDir = null } = {}) {
  let repoRoot;
  try { repoRoot = fs.realpathSync.native(repoPath); } catch { return { ok: false, status: 400, reason: "Project directory is inaccessible" }; }
  const dotGitPath = path.join(repoRoot, ".git");
  const dotGitStat = fs.lstatSync(dotGitPath, { throwIfNoEntry: false });
  if (!dotGitStat) return { ok: false, status: 400, reason: "Project directory is not a git repository" };
  if (dotGitStat.isSymbolicLink()) return { ok: false, status: 403, reason: "Symlinked .git entries are not allowed" };

  if (dotGitStat.isDirectory()) {
    let dotGitReal;
    try { dotGitReal = fs.realpathSync.native(dotGitPath); } catch { return { ok: false, status: 403, reason: "Repository .git directory is inaccessible" }; }
    if (!sameRealPath(dotGitReal, dotGitPath)) return { ok: false, status: 403, reason: "Repository .git directory escapes project folder" };
    if (fs.lstatSync(path.join(dotGitReal, "commondir"), { throwIfNoEntry: false })) {
      return { ok: false, status: 403, reason: "Repository commondir redirection is not allowed" };
    }
    if (expectedCommonDir && !sameRealPath(dotGitReal, expectedCommonDir)) {
      return { ok: false, status: 403, reason: "Repository git directory does not match expected repository" };
    }
    return { ok: true, repoRoot, dotGitPath, dotGitIsDir: true, gitDirReal: dotGitReal, commonDirReal: dotGitReal };
  }

  if (!dotGitStat.isFile()) return { ok: false, status: 403, reason: "Unsupported .git entry type" };
  const dotGitText = readSmallRegularFile(dotGitPath);
  const gitdirMatch = dotGitText ? /^gitdir:\s*([^\r\n\0]+)$/.exec(dotGitText.trim()) : null;
  if (!gitdirMatch) return { ok: false, status: 403, reason: "Invalid .git file" };

  const pointerTarget = path.resolve(repoRoot, gitdirMatch[1].trim());
  const pointerSt = fs.lstatSync(pointerTarget, { throwIfNoEntry: false });
  if (!pointerSt || pointerSt.isSymbolicLink() || !pointerSt.isDirectory()) {
    return { ok: false, status: 403, reason: "Linked worktree gitdir is invalid or a symlink" };
  }
  let gitDirReal;
  try { gitDirReal = fs.realpathSync.native(pointerTarget); } catch { return { ok: false, status: 403, reason: "Linked worktree gitdir is inaccessible" }; }
  if (!sameRealPath(gitDirReal, pointerTarget)) {
    return { ok: false, status: 403, reason: "Linked worktree gitdir traverses a symlink" };
  }

  const commonText = readSmallRegularFile(path.join(gitDirReal, "commondir"));
  if (commonText === null || !commonText.trim() || /[\0\r\n]/.test(commonText.trim())) {
    return { ok: false, status: 403, reason: "Linked worktree commondir is invalid" };
  }
  const commonTarget = path.resolve(gitDirReal, commonText.trim());
  const commonSt = fs.lstatSync(commonTarget, { throwIfNoEntry: false });
  if (!commonSt || commonSt.isSymbolicLink() || !commonSt.isDirectory()) {
    return { ok: false, status: 403, reason: "Linked worktree commondir is invalid or a symlink" };
  }
  let commonDirReal;
  try { commonDirReal = fs.realpathSync.native(commonTarget); } catch { return { ok: false, status: 403, reason: "Linked worktree commondir is inaccessible" }; }
  if (!sameRealPath(commonDirReal, commonTarget)) {
    return { ok: false, status: 403, reason: "Linked worktree commondir traverses a symlink" };
  }

  const worktreesDir = path.join(commonDirReal, "worktrees");
  const worktreesDirSt = fs.lstatSync(worktreesDir, { throwIfNoEntry: false });
  if (!worktreesDirSt || worktreesDirSt.isSymbolicLink() || !worktreesDirSt.isDirectory()) {
    return { ok: false, status: 403, reason: "Git file does not point to a valid linked worktree" };
  }
  if (!sameRealPath(fs.realpathSync.native(worktreesDir), worktreesDir)) {
    return { ok: false, status: 403, reason: "Linked worktree directory traverses a symlink" };
  }
  if (sameRealPath(gitDirReal, commonDirReal) || !sameRealPath(path.dirname(gitDirReal), worktreesDir)) {
    return { ok: false, status: 403, reason: "Git file does not point to a valid linked worktree" };
  }

  const backText = readSmallRegularFile(path.join(gitDirReal, "gitdir"));
  if (backText === null || !backText.trim() || /[\0\r\n]/.test(backText.trim())) {
    return { ok: false, status: 403, reason: "Linked worktree entry is missing a valid gitdir back-pointer" };
  }
  let backPointerReal;
  try { backPointerReal = fs.realpathSync.native(path.resolve(gitDirReal, backText.trim())); } catch {
    return { ok: false, status: 403, reason: "Linked worktree back-pointer is inaccessible" };
  }
  if (!sameRealPath(backPointerReal, dotGitPath)) {
    return { ok: false, status: 403, reason: "Linked worktree back-pointer does not match this folder" };
  }

  if (expectedCommonDir) {
    if (!sameRealPath(commonDirReal, expectedCommonDir)) {
      return { ok: false, status: 403, reason: "Linked worktree does not belong to this repository" };
    }
  } else {
    const roots = Array.isArray(allowedRoots) ? allowedRoots.filter(Boolean) : [];
    if (!roots.length || !roots.some((r) => isInsideRoot(commonDirReal, r)) || !roots.some((r) => isInsideRoot(gitDirReal, r))) {
      return { ok: false, status: 403, reason: "Linked worktree git directory is outside allowed project roots" };
    }
    if (path.basename(commonDirReal).toLowerCase() === ".git") {
      const mainDotGit = path.join(path.dirname(commonDirReal), ".git");
      const mainDotGitSt = fs.lstatSync(mainDotGit, { throwIfNoEntry: false });
      if (!mainDotGitSt || mainDotGitSt.isSymbolicLink() || !mainDotGitSt.isDirectory() || !sameRealPath(fs.realpathSync.native(mainDotGit), commonDirReal)) {
        return { ok: false, status: 403, reason: "Linked worktree main repository .git directory is invalid" };
      }
    }
  }

  return { ok: true, repoRoot, dotGitPath, dotGitIsDir: false, gitDirReal, commonDirReal };
}

export const isSafeGitDir = (repoPath, opts = {}) => inspectGitDir(repoPath, opts).ok;

/** Run git with an args array, never a shell. Resolves {ok,out,err,code}; never rejects. */
export function runGit(repo, args, { timeoutMs = 60_000, allowFetch = false, literalPathspecs = false } = {}) {
  const cfg = allowFetch ? SAFE_GIT_FETCH_CONFIG_ARGS : SAFE_GIT_CONFIG_ARGS;
  const env = allowFetch ? { ...process.env, ...SAFE_GIT_FETCH_ENV } : buildSafeGitEnv(process.env, { literalPathspecs });
  return new Promise((resolve) => {
    execFile("git", [...cfg, "-C", repo, ...args], { encoding: "utf8", maxBuffer: MAX_BUFFER, timeout: timeoutMs, windowsHide: true, env }, (err, stdout, stderr) => {
      const code = err ? (typeof err.code === "number" ? err.code : null) : 0;
      resolve({ ok: !err, out: String(stdout ?? ""), err: String(stderr ?? ""), code });
    });
  });
}

function safeRef(ref) {
  const r = String(ref ?? "");
  if (!r || r.startsWith("-") || /[\0\n]/.test(r)) throw new Error(`storybook git-read: bad ref ${JSON.stringify(r)}`);
  return r;
}
function safePath(p) {
  const s = String(p ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (s.split("/").includes("..") || /[\0\n]/.test(s)) throw new Error(`storybook git-read: bad path ${JSON.stringify(p)}`);
  return s;
}

/** Strict pattern for read-only previewable Storybook review branches. */
export const REVIEW_BRANCH_RE = /^storybook\/review-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** True only for a safe `storybook/review-*` branch name (no traversal, flags, locks, or git metachars). */
export function isValidReviewBranchName(ref) {
  if (typeof ref !== "string" || !REVIEW_BRANCH_RE.test(ref)) return false;
  if (ref.includes("..") || ref.includes("//")) return false;
  if (ref.endsWith(".") || ref.endsWith(".lock") || ref.includes(".lock/")) return false;
  return true;
}

function isSafeBranchSegmentName(name) {
  if (typeof name !== "string" || !name || name !== name.trim() || name.startsWith("-")) return false;
  if (/[\0\r\n\\~^:?*\[\s]/.test(name) || name.includes("..") || name.includes("@{") || name.includes("//")) return false;
  if (name.startsWith("/") || name.endsWith("/") || name.endsWith(".") || name.endsWith(".lock") || name.includes(".lock/")) return false;
  return true;
}

/** Reject OS symlinks along packed-refs / ref path segments, and git symrefs for non-HEAD leaf refs. */
function hasSymlinkedRef(commonDirReal, fullRef) {
  if (!commonDirReal || !fullRef) return false;
  const packed = path.join(commonDirReal, "packed-refs");
  const packedSt = fs.lstatSync(packed, { throwIfNoEntry: false });
  if (packedSt?.isSymbolicLink()) return true;
  const parts = fullRef.split("/");
  if (parts.some((p) => !p || p === "." || p === "..")) return true;
  let cur = commonDirReal;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (!st) break; // remaining segments may live in packed-refs
    if (st.isSymbolicLink()) return true;
    const isLeaf = i === parts.length - 1;
    if (isLeaf) {
      if (!st.isFile()) return true;
      if (!fullRef.endsWith("/HEAD")) {
        const text = readSmallRegularFile(cur);
        if (text === null || /^\s*ref:/i.test(text)) return true;
      }
    } else if (!st.isDirectory()) {
      return true;
    }
  }
  return false;
}

/** The remote default branch name (`main`), from refs/remotes/origin/HEAD; falls back to `main`. */
export async function defaultBranch(repo) {
  const r = await runGit(repo, ["rev-parse", "--abbrev-ref", "origin/HEAD"]);
  const m = /^origin\/(.+)$/.exec(r.out.trim());
  if (r.ok && m && m[1] !== "HEAD" && isSafeBranchSegmentName(m[1])) return m[1];
  return "main";
}

/** List selectable read-only refs: `[origin/<default>, ...valid storybook/review-* branches]`. */
export async function listSelectableRefs(repo, { allowedRoots } = {}) {
  const def = `origin/${await defaultBranch(repo)}`;
  const dir = inspectGitDir(repo, allowedRoots ? { allowedRoots } : undefined);
  if (!dir.ok) return { defaultRef: def, refs: [def] };
  const refs = [def];
  const r = await runGit(repo, ["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", "refs/heads/storybook/review-*"]);
  if (r.ok) {
    const seen = new Set(refs);
    for (const raw of r.out.split("\n")) {
      const b = raw.trim();
      if (!b || seen.has(b) || !isValidReviewBranchName(b)) continue;
      if (hasSymlinkedRef(dir.commonDirReal, `refs/heads/${b}`)) continue;
      seen.add(b);
      refs.push(b);
    }
  }
  return { defaultRef: def, refs };
}

/**
 * Strictly validate and resolve a requested read-only Storybook ref.
 * Only `origin/<default>` (or omitted/empty) and existing local `storybook/review-*` branches are allowed.
 * Rejects arbitrary refs, flags, traversal (`..`), whitespace/control chars, symlinked refs, and git symrefs.
 */
export async function resolveSelectableRef(repo, requestedRef, { allowedRoots } = {}) {
  const dir = inspectGitDir(repo, allowedRoots ? { allowedRoots } : undefined);
  if (!dir.ok) return { ok: false, status: dir.status, reason: dir.reason };

  const def = `origin/${await defaultBranch(repo)}`;
  const hasExplicit = requestedRef !== undefined && requestedRef !== null && requestedRef !== "";
  if (hasExplicit && typeof requestedRef !== "string") {
    return { ok: false, status: 400, reason: "invalid ref parameter" };
  }
  const want = hasExplicit ? requestedRef : def;
  if (want !== want.trim() || want.startsWith("-") || /[\0\r\n\t]/.test(want) || want.includes("..")) {
    return { ok: false, status: 400, reason: "invalid ref syntax" };
  }

  let fullRef;
  let isDefault = false;
  if (want === def) {
    fullRef = `refs/remotes/${def}`;
    isDefault = true;
  } else if (isValidReviewBranchName(want)) {
    fullRef = `refs/heads/${want}`;
  } else {
    return { ok: false, status: 400, reason: "ref is not allowed; only origin default or storybook/review-* branches may be selected" };
  }

  if (hasSymlinkedRef(dir.commonDirReal, fullRef) || (isDefault && hasSymlinkedRef(dir.commonDirReal, "refs/remotes/origin/HEAD"))) {
    return { ok: false, status: 400, reason: "symlinked refs are not allowed" };
  }

  const verifyExact = await runGit(repo, ["show-ref", "--verify", "--quiet", fullRef]);
  if (!verifyExact.ok) {
    return isDefault
      ? { ok: false, status: 404, reason: `cannot resolve ${def}` }
      : { ok: false, status: 400, reason: "review branch does not exist" };
  }
  const rev = await runGit(repo, ["rev-parse", "--verify", "--quiet", `${fullRef}^{commit}`]);
  const sha = rev.out.trim();
  if (!rev.ok || !/^[0-9a-f]{40,64}$/.test(sha)) {
    return isDefault
      ? { ok: false, status: 404, reason: `cannot resolve ${def}` }
      : { ok: false, status: 400, reason: "review branch is not a valid commit ref" };
  }
  return { ok: true, ref: want, fullRef, sha, isDefault, defaultRef: def };
}

/** Commit timestamp (committer date, normalized UTC ISO string) for a resolved commit sha, or null. */
export async function readCommitDate(repo, sha) {
  const r = await runGit(repo, ["show", "-s", "--format=%cI", safeRef(sha)]);
  if (!r.ok) return null;
  const ms = Date.parse(r.out.trim());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Resolve a ref to a full commit sha. With no ref (or 'origin/HEAD') it means origin/<default branch>.
 * A full 40-hex sha is verified and returned as is.
 */
export async function resolveRef(repo, ref) {
  let want = ref == null || ref === "" || ref === "origin/HEAD" ? `origin/${await defaultBranch(repo)}` : safeRef(ref);
  const r = await runGit(repo, ["rev-parse", "--verify", "--quiet", `${want}^{commit}`]);
  if (!r.ok || !/^[0-9a-f]{40,64}$/.test(r.out.trim())) throw new Error(`storybook git-read: cannot resolve ${want} in ${repo}`);
  return r.out.trim();
}

/** Raw file text at sha:path, or null when the path does not exist at that sha. */
export async function readFile(repo, sha, file) {
  const r = await runGit(repo, ["show", `${safeRef(sha)}:${safePath(file)}`]);
  return r.ok ? r.out : null;
}

/** True when sha:path exists (file or directory). */
export async function exists(repo, sha, file) {
  const r = await runGit(repo, ["cat-file", "-e", `${safeRef(sha)}:${safePath(file)}`]);
  return r.ok;
}

/** Entries of a directory at sha (non-recursive unless recursive): [{path,type:'blob'|'tree',mode}]. Missing dir -> []. */
export async function listTree(repo, sha, dir = "", { recursive = false } = {}) {
  const d = safePath(dir).replace(/\/+$/, "");
  const args = ["ls-tree", "-z", ...(recursive ? ["-r"] : []), safeRef(sha), ...(d ? [`${d}/`] : [])];
  const r = await runGit(repo, args);
  if (!r.ok) return [];
  return r.out.split("\0").filter(Boolean).map((row) => {
    const m = /^(\d+) (\w+) [0-9a-f]+\t(.*)$/s.exec(row);
    return m ? { mode: m[1], type: m[2], path: m[3] } : null;
  }).filter(Boolean);
}

/** A reader bound to one repo + sha. This is the object adapters receive. */
export function makeReader(repo, sha) {
  return {
    repo, sha,
    readFile: (p) => readFile(repo, sha, p),
    exists: (p) => exists(repo, sha, p),
    listTree: (d, o) => listTree(repo, sha, d, o),
  };
}

/** Resolve + bind in one call. */
export async function openReader(repo, ref) {
  return makeReader(repo, await resolveRef(repo, ref));
}

export function dataHome(env = process.env) {
  return env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad");
}
/** Stamp file for a repo: <VIBESQUAD_HOME or ~/.vibesquad>/storybook/fetch-stamps/<hash of abs repo path>.json */
export function fetchStampPath(repo, { home = dataHome() } = {}) {
  const key = createHash("sha1").update(path.resolve(repo)).digest("hex").slice(0, 16);
  return path.join(home, "storybook", "fetch-stamps", `${key}.json`);
}

/** Last successful fetch timestamp (UTC ISO string) from the stamp file, or null if un-fetched / failed. */
export function readFetchStamp(repo, { home = dataHome() } = {}) {
  const stamp = fetchStampPath(repo, { home });
  try {
    const parsed = JSON.parse(readStorybookStateFile(home, stamp));
    const ms = Number(parsed?.fetchedAt) || (parsed?.ok !== false ? Number(parsed?.at) : 0) || 0;
    return ms > 0 && Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  } catch {
    return null;
  }
}

/**
 * Optional `git fetch origin`, at most once per hour per repo (stamp file). Returns {fetched, skipped, nextAllowedAt, ok, fetchedAt}.
 * Only attempts are stamped (a failed fetch also waits the hour, so a broken remote is not hammered).
 */
export async function fetchRepo(repo, { home, now = Date.now(), minIntervalMs = FETCH_MIN_INTERVAL_MS } = {}) {
  home ||= dataHome();
  const stamp = fetchStampPath(repo, { home });
  let prev = null;
  try { prev = JSON.parse(readStorybookStateFile(home, stamp)); } catch { /* no usable stamp */ }
  const last = Number(prev?.at) || 0;
  const prevFetchedAt = Number(prev?.fetchedAt) || (prev?.ok !== false && last ? last : 0);
  if (last && now - last < minIntervalMs) {
    return {
      fetched: false,
      skipped: "rate-limited",
      ok: true,
      nextAllowedAt: last + minIntervalMs,
      fetchedAt: prevFetchedAt ? new Date(prevFetchedAt).toISOString() : null,
    };
  }
  writeStorybookStateFile(home, stamp, JSON.stringify({ at: now, ...(prevFetchedAt ? { fetchedAt: prevFetchedAt } : {}), ok: false, repo: path.resolve(repo) }));
  const r = await runGit(repo, ["fetch", "--quiet", "origin"], { timeoutMs: 120_000, allowFetch: true });
  const fetchedAtMs = r.ok ? now : prevFetchedAt;
  writeStorybookStateFile(home, stamp, JSON.stringify({ at: now, ...(fetchedAtMs ? { fetchedAt: fetchedAtMs } : {}), ok: r.ok, repo: path.resolve(repo) }));
  return {
    fetched: r.ok,
    skipped: null,
    ok: r.ok,
    err: r.ok ? "" : r.err.slice(0, 300),
    nextAllowedAt: now + minIntervalMs,
    fetchedAt: fetchedAtMs ? new Date(fetchedAtMs).toISOString() : null,
  };
}
