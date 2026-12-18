// Real-registry guard for the studio scheduler scenarios and soak CLI. No server imports: the soak CLI must capture
// the real configured paths from its own env before test/setup/hermetic.mjs replaces VIBESQUAD_HOME/VIBESQUAD_TEAMS_FILE.
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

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

/** Refuse a keep dir that equals or contains a real VS home, a real registry or a registry's directory. */
export function assertKeepDirSafe(dir, envs = [process.env]) {
  const homeDir = resolve(dir);
  const targets = new Set([defaultHome(), join(defaultHome(), "teams.json")]);
  for (const env of envs) {
    targets.add(configuredHome(env));
    for (const p of realRegistryPaths(env)) { targets.add(p); targets.add(dirname(p)); }
  }
  const clash = [...targets].find(t => containsOrEquals(homeDir, t));
  if (clash) throw new Error(`--keep-dir must not contain or equal a real VibeSquad home or registry path: ${homeDir} (${clash})`);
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
