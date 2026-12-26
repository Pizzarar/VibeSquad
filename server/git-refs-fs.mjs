// Read git refs from the filesystem, without spawning git (idea-518). On Windows each `git` child costs a synchronous
// CreateProcess on the server's event loop (loop-lag.jsonl 11-21: ~1.3 s p50 per spawn under load), so hot paths that only
// need "what is HEAD / where does ref X point" read .git directly with async fs and spawn git only when this answers null.
// Supports a plain repo (.git dir) and a linked worktree (.git file -> gitdir, plus its `commondir`), loose refs, symbolic
// refs (chains capped at 5 hops) and packed-refs. A reftable repo (extensions.refStorage) answers null: callers fall back.
//
// Contract: never guess. null means "can't tell from the files: ask git", never "no refs". Any read error other than
// "not there" (ENOENT/ENOTDIR/EISDIR, e.g. EBUSY/EPERM/EACCES on a locked file), a loose ref that exists but isn't a sha or
// a valid `ref:` line (empty or half-written), a `.lock` beside a ref we read (an update is in flight), a symref chain
// longer than the hop cap, an unsafe ref name or a malformed packed-refs line all answer null. Only a ref that is absent
// both as a loose file and from a readable packed-refs is reported as missing (left out of the Map, like for-each-ref).
//
// providers-catalog.mjs readHeadShaFs (part A) is a sync, HEAD-only sibling with the same "null when unsure" rule; it
// stays sync because its callers (warmPooledMergedUnits, refreshRepoMergedUnits) call it inline. It shares safeRefName,
// MISSING and parsePackedRefs from here. Keep the two in step.
import { promises as fsp } from "node:fs";
import path from "node:path";
import { resolveManagedScratchRoot } from "./scratch-paths.mjs";

const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
export const MISSING = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);
const MAX_HOPS = 5;

/** Thrown inside this module when the files can't answer safely; the exported functions turn it into null. */
class Unsure extends Error {}

/** File text, or undefined when the path doesn't exist. Any other error (locked, denied, I/O) throws Unsure. */
async function readIfPresent(p) {
  try {
    return await fsp.readFile(p, "utf8");
  } catch (e) {
    if (MISSING.has(e?.code)) return undefined;
    throw new Unsure(`${e?.code ?? "read error"}: ${p}`);
  }
}

/** true/false for existence; any error other than "not there" throws Unsure. */
async function present(p) {
  try {
    await fsp.lstat(p);
    return true;
  } catch (e) {
    if (MISSING.has(e?.code)) return false;
    throw new Unsure(`${e?.code ?? "stat error"}: ${p}`);
  }
}

/** A ref name safe to join onto a git dir: HEAD or refs/..., no empty/./.. segments, no backslash, colon or .lock suffix. */
export function safeRefName(name) {
  if (name === "HEAD") return true;
  if (typeof name !== "string" || !name.startsWith("refs/") || /[\\:\0]/.test(name) || name.endsWith(".lock")) return false;
  return name.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

async function unsureToNull(run) {
  try {
    return await run();
  } catch (e) {
    if (e instanceof Unsure) return null;
    throw e;
  }
}

/** { gitDir, commonDir } for the repo/worktree whose top level is `cwd` (or an ancestor within 8 levels), or null. */
export async function gitDirsFs(cwd, { env = process.env } = {}) {
  if (!cwd) return null;
  const norm = (p) => (process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p);
  const rawCeil = String(env?.GIT_CEILING_DIRECTORIES || "")
    .split(path.delimiter)
    .filter(Boolean);
  const ceiling = new Set();
  for (const d of rawCeil) {
    const resolved = path.resolve(d);
    ceiling.add(norm(resolved));
    const real = await fsp.realpath(resolved).catch(() => null);
    if (real) ceiling.add(norm(real));
  }
  return unsureToNull(async () => {
    let dir = path.resolve(cwd);
    for (let i = 0; i < 8; i++) {
      // Stop at GIT_CEILING_DIRECTORIES on parent dirs only (git never excludes the starting directory itself) so a
      // stray/enclosing .git in a temp root never leaks into subdirs (idea-3632).
      if (i > 0) {
        const realDir = await fsp.realpath(dir).catch(() => null);
        if (ceiling.has(norm(dir)) || (realDir && ceiling.has(norm(realDir)))) return null;
      }
      const dotGit = path.join(dir, ".git");
      let st = null;
      try {
        st = await fsp.stat(dotGit);
      } catch (e) {
        // A .git we can't stat (locked/denied) must not make us walk up into an enclosing repo.
        if (!MISSING.has(e?.code)) return null;
      }
      if (st?.isDirectory()) return finish(dotGit);
      if (st?.isFile()) {
        const m = /^gitdir:\s*(.+?)\s*$/m.exec((await readIfPresent(dotGit)) ?? "");
        if (!m) return null;
        return finish(path.resolve(dir, m[1]));
      }
      if (st) return null; // something else named .git
      const up = path.dirname(dir);
      if (up === dir) return null;
      dir = up;
    }
    return null;
  });

  async function finish(gitDir) {
    // Match gitCheckoutKind: a stray empty .git directory (no HEAD) is not a git repo (idea-3632).
    if (!(await present(path.join(gitDir, "HEAD")))) return null;
    const raw = await readIfPresent(path.join(gitDir, "commondir"));
    const common = raw?.trim();
    if (raw !== undefined && !common) return null; // commondir exists but is empty/half-written
    const commonDir = common ? path.resolve(gitDir, common) : gitDir;
    if (await present(path.join(commonDir, "reftable"))) return null; // reftable storage: not parsed here
    return { gitDir, commonDir };
  }
}

async function sameResolvedPath(a, b) {
  const norm = (p) => (process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p);
  if (norm(a) === norm(b)) return true;
  try {
    const [ra, rb] = await Promise.all([fsp.realpath(a), fsp.realpath(b)]);
    return norm(ra) === norm(rb);
  } catch {
    return false;
  }
}

/** idea-2539: only a standalone clone wholly inside managed scratch can skip the spawn guard. */
export async function isManagedScratchCheckout(cwd, checkout, root = resolveManagedScratchRoot()) {
  if (checkout.kind !== "main-checkout" || !cwd || cwd.split(/[\\/]+/).includes("..")) return false;
  const contains = (base, target) => {
    const rel = path.relative(base, target);
    return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  };
  try {
    const [rootReal, cwdReal, repoReal, gitReal, rootStat, gitStat] = await Promise.all([
      fsp.realpath(root), fsp.realpath(cwd), fsp.realpath(checkout.repoRoot), fsp.realpath(checkout.gitDir),
      fsp.lstat(root), fsp.lstat(checkout.gitDir),
    ]);
    // Compare canonical paths by exact case as well, including on case-sensitive Windows directories.
    const rootPrefix = rootReal.endsWith(path.sep) ? rootReal : rootReal + path.sep;
    return rootStat.isDirectory() && path.dirname(rootReal) !== rootReal &&
      (contains(root, path.resolve(cwd)) || contains(rootReal, path.resolve(cwd))) &&
      contains(rootReal, repoReal) && repoReal.startsWith(rootPrefix) &&
      (cwdReal === repoReal || cwdReal.startsWith(repoReal + path.sep)) &&
      gitReal === path.join(repoReal, ".git") && gitStat.isDirectory();
  } catch {
    return false;
  }
}

async function linkedWorktreeModuleCommonDirFs(gitDir) {
  // Submodules inside a linked worktree store their gitdir at <commonDir>/worktrees/<wt>/modules/<name>
  // (names may contain slashes, e.g. modules/libs/foo; nested submodules: .../modules/<a>/modules/<b>)
  // with no commondir of their own. Climb only through `modules/<name>` pairs starting at `gitDir`.
  let cur = path.resolve(gitDir);
  try { cur = await fsp.realpath(cur); } catch { /* keep resolved */ }
  for (;;) {
    let scan = path.dirname(cur);
    if (scan === cur) return null;
    while (path.basename(scan).toLowerCase() !== "modules") {
      if ((await present(path.join(scan, "HEAD"))) || (await present(path.join(scan, ".git")))) return null;
      const up = path.dirname(scan);
      if (up === scan) return null;
      scan = up;
    }
    const parent = path.dirname(scan);
    if (parent === scan) return null;
    if (path.basename(path.dirname(parent)).toLowerCase() === "worktrees") {
      if (!(await present(path.join(parent, "HEAD")))) return null;
      const wtCommonRaw = await readIfPresent(path.join(parent, "commondir"));
      const wtCommonTrim = wtCommonRaw?.trim();
      if (wtCommonTrim) {
        const wtCommonDir = path.resolve(parent, wtCommonTrim);
        if (!(await sameResolvedPath(parent, wtCommonDir))) return wtCommonDir;
      }
      return null;
    }
    if (!(await present(path.join(parent, "HEAD")))) return null;
    cur = parent;
  }
}

/**
 * idea-1331: classify `cwd` as a git main checkout (`gitDir == commonDir`), a linked worktree (`gitDir != commonDir`,
 * or a submodule under `.git/worktrees/<wt>/modules/`), or non-git. Walks ancestors via async fs first (zero child
 * processes for standard checkouts, linked worktrees, and non-git folders) and falls back to
 * `opts.git(dir, ["rev-parse", "--git-dir", "--git-common-dir"])` when a `.git` entry exists on disk that could not be
 * parsed directly.
 */
export async function gitCheckoutKind(cwd, { git } = {}) {
  const raw = typeof cwd === "string" ? cwd.trim() : "";
  if (!raw) return { kind: "non-git" };
  let dir = path.resolve(raw);
  // Follow an existing cwd to its actual repository, including links into a repository subdirectory.
  try { dir = await fsp.realpath(raw); } catch { /* walk lexical ancestors for missing cwds */ }
  let foundAt = null;
  let foundIsGitFile = false;
  for (let i = 0; i < 64; i++) {
    const dotGit = path.join(dir, ".git");
    let st = null;
    try {
      st = await fsp.stat(dotGit);
    } catch (e) {
      if (!MISSING.has(e?.code)) {
        foundAt = dir;
        break;
      }
    }
    if (st) {
      foundAt = dir;
      foundIsGitFile = st.isFile();
      const parsed = await unsureToNull(async () => {
        let gitDir = null;
        if (st.isDirectory()) {
          gitDir = dotGit;
        } else if (foundIsGitFile) {
          const m = /^gitdir:\s*(.+?)\s*$/m.exec((await readIfPresent(dotGit)) ?? "");
          if (m) gitDir = path.resolve(dir, m[1]);
        }
        if (!gitDir) return null;
        if (!(await present(path.join(gitDir, "HEAD")))) return null;
        const commonRaw = await readIfPresent(path.join(gitDir, "commondir"));
        const commonTrim = commonRaw?.trim();
        if (commonRaw !== undefined && !commonTrim) return null;
        const rawCommonDir = commonTrim ? path.resolve(gitDir, commonTrim) : gitDir;
        let isMain = await sameResolvedPath(gitDir, rawCommonDir);
        let commonDir = rawCommonDir;
        if (isMain && foundIsGitFile) {
          const wtCommonDir = await linkedWorktreeModuleCommonDirFs(gitDir);
          if (wtCommonDir) {
            isMain = false;
            commonDir = wtCommonDir;
          }
        }
        const repoRoot = isMain
          ? dir
          : path.basename(commonDir).toLowerCase() === ".git"
            ? path.dirname(commonDir)
            : commonDir;
        return isMain
          ? { kind: "main-checkout", repoRoot, gitDir, commonDir }
          : { kind: "worktree", repoRoot, worktreeRoot: dir, gitDir, commonDir };
      });
      if (parsed) return parsed;
      break;
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  if (foundAt && typeof git === "function") {
    try {
      const out = await git(foundAt, ["rev-parse", "--git-dir", "--git-common-dir"]);
      const lines = typeof out === "string" ? out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
      if (lines.length >= 2) {
        const gitDir = path.resolve(foundAt, lines[0]);
        let commonDir = path.resolve(foundAt, lines[1]);
        let isMain = await sameResolvedPath(gitDir, commonDir);
        if (isMain && foundIsGitFile) {
          const wtCommonDir = await unsureToNull(() => linkedWorktreeModuleCommonDirFs(gitDir));
          if (wtCommonDir) {
            isMain = false;
            commonDir = wtCommonDir;
          }
        }
        const repoRoot = path.basename(commonDir).toLowerCase() === ".git" ? path.dirname(commonDir) : commonDir;
        return isMain
          ? { kind: "main-checkout", repoRoot, gitDir, commonDir }
          : { kind: "worktree", repoRoot, worktreeRoot: foundAt, gitDir, commonDir };
      }
    } catch {
      /* fall through */
    }
  }
  return { kind: "non-git" };
}

/** HEAD of a worktree: { branch } (short name) when symbolic, { sha } when detached, or null when unsure. */
export async function readHeadFs(dirs) {
  if (!dirs) return null;
  return unsureToNull(async () => {
    if (await present(path.join(dirs.gitDir, "HEAD.lock"))) return null;
    const raw = (await readIfPresent(path.join(dirs.gitDir, "HEAD")))?.trim();
    if (!raw) return null;
    const m = /^ref:\s*(refs\/heads\/\S+)$/.exec(raw);
    if (m) return safeRefName(m[1]) ? { branch: m[1].slice("refs/heads/".length) } : null;
    return SHA_RE.test(raw) ? { sha: raw.toLowerCase() } : null;
  });
}

/** packed-refs as Map name -> sha (empty when the file is absent); throws Unsure when locked, unreadable or malformed. */
async function packedRefs(commonDir) {
  if (await present(path.join(commonDir, "packed-refs.lock"))) throw new Unsure("packed-refs.lock");
  const text = await readIfPresent(path.join(commonDir, "packed-refs"));
  return text === undefined ? new Map() : parsePackedRefs(text);
}

/** packed-refs text -> Map name -> sha; throws on a malformed line. Shared with the sync reader in providers-catalog.mjs. */
export function parsePackedRefs(text) {
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line || line[0] === "#") continue;
    if (line[0] === "^") {
      if (!SHA_RE.test(line.slice(1).trim())) throw new Unsure("packed-refs: bad peel line");
      continue;
    }
    const m = /^(\S+) (\S+)$/.exec(line);
    if (!m || !SHA_RE.test(m[1])) throw new Unsure("packed-refs: malformed line");
    map.set(m[2], m[1].toLowerCase());
  }
  return map;
}

/**
 * Resolve full ref names (e.g. "refs/heads/master", "refs/remotes/origin/HEAD") to shas. Returns a Map ref -> sha with
 * missing refs left out (like `git for-each-ref`), or null when `dirs` is null or any ref can't be answered safely (see
 * the contract at the top). packed-refs is read at most once per call.
 */
export async function resolveRefsFs(dirs, refs) {
  if (!dirs) return null;
  return unsureToNull(async () => {
    let packed = null;
    const out = new Map();
    for (const ref of refs) {
      let name = ref;
      let resolved = false;
      for (let hop = 0; hop < MAX_HOPS; hop++) {
        if (!safeRefName(name)) throw new Unsure(`unsafe ref name: ${name}`);
        // Per-worktree refs (HEAD, refs/bisect, refs/worktree) live in gitDir; everything else is shared in commonDir.
        const base = name === "HEAD" || name.startsWith("refs/worktree/") || name.startsWith("refs/bisect/") ? dirs.gitDir : dirs.commonDir;
        const file = path.join(base, ...name.split("/"));
        if (await present(`${file}.lock`)) throw new Unsure(`${name}.lock`);
        const raw = await readIfPresent(file);
        if (raw !== undefined) {
          const loose = raw.trim();
          if (SHA_RE.test(loose)) {
            out.set(ref, loose.toLowerCase());
            resolved = true;
            break;
          }
          const sym = /^ref:\s*(\S+)$/.exec(loose);
          if (!sym) throw new Unsure(`corrupt loose ref: ${name}`); // empty or half-written: git may see something else
          name = sym[1];
          continue;
        }
        packed ??= await packedRefs(dirs.commonDir);
        const sha = packed.get(name);
        if (sha) out.set(ref, sha); // absent from loose and packed: missing, left out
        resolved = true;
        break;
      }
      if (!resolved) throw new Unsure(`symref chain over ${MAX_HOPS} hops: ${ref}`);
    }
    return out;
  });
}
