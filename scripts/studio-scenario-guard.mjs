// Real-registry guard for the studio scheduler scenarios and soak CLI. No server imports: the soak CLI must capture
// the real configured paths from its own env before test/setup/hermetic.mjs replaces VIBESQUAD_HOME/VIBESQUAD_TEAMS_FILE.
import { createHash } from "node:crypto";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

const defaultHome = () => resolve(homedir(), ".vibesquad");
const configuredHome = env => resolve(env.VIBESQUAD_HOME || defaultHome());

/** Registries this env is configured to use (same lookup as server/teams-file.mjs). */
export function realRegistryPaths(env = process.env) {
  const paths = [join(configuredHome(env), "teams.json")];
  if (env.VIBESQUAD_TEAMS_FILE) paths.unshift(resolve(env.VIBESQUAD_TEAMS_FILE));
  return [...new Set(paths)];
}

const containsOrEquals = (dir, target) => {
  const rel = relative(dir, target);
  return rel === "" || !(rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel));
};

// Raw segments of a path, never lexically normalized: "a/link/../b" keeps its "..", which only the OS can resolve.
const rawSegments = p => p.split(sep).filter(s => s !== "" && s !== ".");
const rawJoin = segs => sep + segs.join(sep);

/** This harness is POSIX-only: refuse drive letters, backslashes and non-POSIX hosts instead of resolving them. */
export function assertPosixPath(p, what = "path") {
  if (sep !== "/" || /^[A-Za-z]:/.test(p) || p.includes("\\")) {
    throw new Error(`${what} must be a POSIX path (studio scenario harness is POSIX-only): ${p}`);
  }
}

/**
 * Filesystem identity of a path that may not exist yet, resolved by the OS only: realpath (native) of the deepest
 * existing ancestor plus the remaining non-existing segments. No path.resolve/normalize ever runs across an
 * unresolved symlink, so "link/../x" lands where the kernel would put it. A ".." in the non-existing tail is
 * refused (its meaning would depend on directories that do not exist yet). Dangling symlinks are followed through
 * their link text, so an alias to a not-yet-created directory still resolves to where a write would land.
 */
export function resolveFsAlias(path, depth = 0) {
  if (depth > 40) throw new Error(`too many symlink levels resolving ${path}`);
  assertPosixPath(path);
  const segs = rawSegments(isAbsolute(path) ? path : `${process.cwd()}${sep}${path}`);
  let real = realpathSync.native(sep);
  let i = 0;
  for (; i < segs.length; i++) {
    const next = `${real === sep ? "" : real}${sep}${segs[i]}`;
    try {
      real = realpathSync.native(next);
      continue;
    } catch (e) {
      if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
    }
    let st;
    try { st = lstatSync(next); } catch (e) {
      if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
    }
    if (st?.isSymbolicLink()) {
      // Dangling link: splice its target in place (relative targets hang off the link's real directory) and redo.
      const target = readlinkSync(next);
      const base = isAbsolute(target) ? target : `${real}${sep}${target}`;
      return resolveFsAlias(rawJoin([...rawSegments(base), ...segs.slice(i + 1)]), depth + 1);
    }
    break;
  }
  const tail = segs.slice(i);
  if (tail.includes("..")) throw new Error(`refusing ".." below a non-existing path segment: ${path}`);
  return tail.length ? `${real === sep ? "" : real}${sep}${tail.join(sep)}` : real;
}

/**
 * Refuse a keep dir that equals or contains a real VS home, a real registry or a registry's directory.
 * Both sides are compared lexically and by filesystem identity, so a symlinked keep dir (or a symlinked
 * home/registry path) cannot alias a real registry past the check. Pass the raw, un-normalized value; any ".."
 * segment and any non-POSIX path is refused outright. Call before the first write.
 */
export function assertKeepDirSafe(dir, envs = [process.env]) {
  // Validate the raw string: callers must not normalize first, or "missing/../x" collapses before the check.
  assertPosixPath(dir, "--keep-dir");
  if (dir.split("/").includes("..")) throw new Error(`--keep-dir must not contain ".." segments: ${dir}`);
  const homeDir = resolve(dir);
  const refuse = why => new Error(`--keep-dir must not contain or equal a real VibeSquad home or registry path: ${homeDir} (${why})`);
  const alias = p => { try { return resolveFsAlias(p); } catch (e) { throw refuse(e.message); } };
  // The raw dir goes to the OS resolver: resolve(dir) would collapse "link/.." lexically.
  const homeIds = [...new Set([homeDir, alias(dir)])];
  const targets = new Set([defaultHome(), join(defaultHome(), "teams.json")]);
  for (const env of envs) {
    targets.add(configuredHome(env));
    for (const p of realRegistryPaths(env)) { targets.add(p); targets.add(dirname(p)); }
  }
  // Raw configured values too: resolve() in realRegistryPaths collapses "link/.." lexically, the OS does not.
  const raw = envs.flatMap(env => [env.VIBESQUAD_HOME, env.VIBESQUAD_HOME && `${env.VIBESQUAD_HOME}${sep}teams.json`,
    env.VIBESQUAD_TEAMS_FILE, env.VIBESQUAD_TEAMS_FILE && dirname(env.VIBESQUAD_TEAMS_FILE)]).filter(Boolean);
  for (const t of [...targets, ...raw]) targets.add(alias(t));
  for (const id of homeIds) {
    const clash = [...targets].find(t => containsOrEquals(id, t));
    if (clash) throw refuse(clash);
  }
}

/** Existence + content hash + mtime + size per path: creation, deletion, edits and touches all count as writes. */
export async function registryFingerprints(paths) {
  const out = {};
  for (const p of paths) {
    try {
      const [st, buf] = await Promise.all([stat(p), readFile(p)]);
      out[p] = `${createHash("sha256").update(buf).digest("hex")}:${st.mtimeMs}:${st.size}`;
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      out[p] = "absent";
    }
  }
  return out;
}
