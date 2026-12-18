// Real-registry guard for the studio scheduler scenarios and soak CLI. No server imports: the soak CLI must capture
// the real configured paths from its own env before test/setup/hermetic.mjs replaces VIBESQUAD_HOME/VIBESQUAD_TEAMS_FILE.
import { createHash } from "node:crypto";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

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
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

/**
 * Filesystem identity of a path that may not exist yet: realpath of the nearest existing ancestor plus the
 * remaining segments. Dangling symlinks are followed through their link text, so an alias to a not-yet-created
 * directory still resolves to where a write would land.
 */
export function resolveFsAlias(path, depth = 0) {
  const abs = resolve(path);
  if (depth > 40) throw new Error(`too many symlink levels resolving ${abs}`);
  const rest = [];
  let cur = abs;
  for (;;) {
    let st;
    try { st = lstatSync(cur); } catch (e) {
      if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw e;
    }
    if (st) {
      let real;
      try { real = realpathSync(cur); } catch (e) {
        if (e.code !== "ENOENT" || !st.isSymbolicLink()) throw e;
        // Dangling link: resolve its target (relative to the link's directory) the same way.
        real = resolveFsAlias(resolve(resolveFsAlias(dirname(cur), depth + 1), readlinkSync(cur)), depth + 1);
      }
      return rest.length ? join(real, ...rest.reverse()) : real;
    }
    const parent = dirname(cur);
    if (parent === cur) return abs;
    rest.push(basename(cur));
    cur = parent;
  }
}

/**
 * Refuse a keep dir that equals or contains a real VS home, a real registry or a registry's directory.
 * Both sides are compared lexically and by filesystem identity, so a symlinked keep dir (or a symlinked
 * home/registry path) cannot alias a real registry past the check. Call before the first write.
 */
export function assertKeepDirSafe(dir, envs = [process.env]) {
  const homeDir = resolve(dir);
  const homeIds = [...new Set([homeDir, resolveFsAlias(homeDir)])];
  const targets = new Set([defaultHome(), join(defaultHome(), "teams.json")]);
  for (const env of envs) {
    targets.add(configuredHome(env));
    for (const p of realRegistryPaths(env)) { targets.add(p); targets.add(dirname(p)); }
  }
  for (const t of [...targets]) targets.add(resolveFsAlias(t));
  for (const id of homeIds) {
    const clash = [...targets].find(t => containsOrEquals(id, t));
    if (clash) throw new Error(`--keep-dir must not contain or equal a real VibeSquad home or registry path: ${homeDir} (${clash})`);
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
