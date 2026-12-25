// idea-2040 C (docs/PLAN_INBOX_1211A.md): build caches shared per project, set by the runner env, not by each worker.
// Layout: `<managed base>/cache/<project>/...`, a sibling of the worktree sanctuary and the scratch root.
// - pnpm: every agent on the host is pinned to ONE store, pnpm's own default location, so an agent or suite with another
//   XDG_DATA_HOME / PNPM_HOME-less env doesn't grow a second one. The path is not moved: an existing node_modules linked
//   from the default store would fail with ERR_PNPM_UNEXPECTED_STORE. A configured store-dir (env or rc file) wins.
// - cargo: CARGO_TARGET_DIR is NOT shared between local worktrees by default. Two worktrees of one repo map to the same
//   cargo unit, and a build in one can report Finished and run the other's binary (measured; server/disk-dedupe.mjs,
//   "Cargo note"). VS_SHARED_CARGO_TARGET=1 opts a host in. A remote host shares it safely because it also has one clone
//   per project (`vs remote <host> --build-clone`, cli/remote.mjs).
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
// idea-2994: scratch-paths, not team-worktrees (which re-exports it): team-worktrees drags runner-backend, deps-sync etc.
// (~80 ms) into every source-shim call through dir-guard.mjs.
import { resolveManagedWorktreeRoot } from "./scratch-paths.mjs";

export const resolveManagedCacheRoot = (env = process.env, home = homedir()) => join(dirname(resolveManagedWorktreeRoot(env, home)), "cache");

/**
 * Default local Android SDK folder under the managed cache root (`<managed cache>/android-sdk`).
 * Keeps using the legacy `<home>/.vibesquad/android-sdk` folder when it exists and the new default does not.
 * A dangling symlink at the new default is still returned so callers' path-safety checks refuse it.
 */
export function resolveDefaultAndroidSdkRoot(env = process.env, home = homedir()) {
  const next = join(resolveManagedCacheRoot(env, home), "android-sdk");
  let nextPresent = false;
  try { lstatSync(next); nextPresent = true; } catch { /* absent */ }
  const legacy = join(home, ".vibesquad", "android-sdk");
  if (!nextPresent && existsSync(legacy)) return legacy;
  return next;
}

/**
 * The key of the repo at `dir`: its folder name plus a short hash of its absolute path, so two repos with the same folder
 * name never share a cache.
 */
function repoKey(dir) {
  let at = resolve(dir);
  try { at = realpathSync(at); } catch { /* gone: key the path as given */ }
  return `${basename(at)}-${createHash("sha256").update(at).digest("hex").slice(0, 8)}`;
}

/**
 * The project a cwd belongs to (see repoKey), the same for the main checkout and every linked worktree of it.
 * null outside a repo.
 */
export function projectOfCwd(cwd) {
  if (!cwd) return null;
  for (let d = resolve(String(cwd)); dirname(d) !== d; d = dirname(d)) {
    const dot = join(d, ".git");
    let st;
    try { st = statSync(dot); } catch { continue; }
    if (st.isDirectory()) return repoKey(d);
    try {
      // A linked worktree: `gitdir: <main>/.git/worktrees/<name>`.
      const m = /^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/][^\\/]+[\\/]?\s*$/m.exec(readFileSync(dot, "utf8"));
      return repoKey(m ? resolve(d, m[1]) : d);
    } catch {
      return repoKey(d);
    }
  }
  return null;
}

/** pnpm's default store dir for this env (pnpm appends its own `vNN`). */
export function defaultPnpmStoreDir(env = process.env, platform = process.platform) {
  if (env.PNPM_HOME) return join(env.PNPM_HOME, "store");
  if (env.XDG_DATA_HOME) return join(env.XDG_DATA_HOME, "pnpm", "store");
  const home = env.HOME || homedir();
  if (platform === "darwin") return join(home, "Library", "pnpm", "store");
  if (platform === "win32") return join(env.LOCALAPPDATA || join(home, "AppData", "Local"), "pnpm", "store");
  return join(home, ".local", "share", "pnpm", "store");
}

function pnpmStoreConfigured(env, cwd) {
  if (env.pnpm_config_store_dir || env.npm_config_store_dir || env.PNPM_CONFIG_STORE_DIR) return true;
  const home = env.HOME || homedir();
  const config = env.XDG_CONFIG_HOME || join(home, ".config");
  const files = [join(home, ".npmrc"), join(config, "pnpm", "rc"), join(config, "pnpm", "config.yaml")];
  if (cwd) files.push(join(cwd, ".npmrc"), join(cwd, "pnpm-workspace.yaml"));
  return files.some((f) => {
    try { return /^\s*(store-dir|storeDir)\s*[=:]/m.test(readFileSync(f, "utf8")); } catch { return false; }
  });
}

/** The cache vars to add to an agent's env for `cwd`. Never overrides a value that is already set. */
export function buildCacheEnv(env = process.env, { cwd = null, platform = process.platform } = {}) {
  const out = {};
  if (!pnpmStoreConfigured(env, cwd)) out.pnpm_config_store_dir = defaultPnpmStoreDir(env, platform);
  if (env.VS_SHARED_CARGO_TARGET === "1" && !env.CARGO_TARGET_DIR) {
    const project = projectOfCwd(cwd);
    if (project) out.CARGO_TARGET_DIR = join(resolveManagedCacheRoot(env), project, "cargo-target");
  }
  return out;
}
