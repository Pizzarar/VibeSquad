// Test isolation at the source: under a test runner, nothing may read or write the developer's REAL ~/.vibesquad
// (teams.json, the runner). A test that wants state points VIBESQUAD_HOME at a temp dir; forgetting to must fail closed,
// not reach live agents. VS_ALLOW_REAL_HOME=1 opts out (deliberate live checks only).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Direct scripts and --test-isolation=none can lack NODE_TEST_CONTEXT. Node puts runner flags in execArgv
// and the script in argv[1]. Later operands can describe tests without running them (vs task set --files).
const TEST_FILE = /(^|[\\/])[^\\/]+\.test\.[cm]?[jt]sx?$/;
const testArgv = (argv, execArgv) => execArgv.some((a) => /^--test(-|$)/.test(a)) || TEST_FILE.test(argv[1] ?? "");
export const underTestRunner = (env = process.env, argv = env === process.env ? process.argv : [], execArgv = env === process.env ? process.execArgv : []) =>
  Boolean(env.NODE_TEST_CONTEXT || env.VITEST || env.NODE_ENV === "test" || testArgv(argv, execArgv));

// userInfo(), not homedir(): tests override HOME/USERPROFILE to a temp dir, which must not count as the real home.
const osHome = () => { try { return os.userInfo().homedir || os.homedir(); } catch { return os.homedir(); } };
// VS_TEST_REAL_HOME (honored only under a test runner) lets a test declare a temp dir as "the real home" to exercise the guard.
export const realVibesquadHome = () => (underTestRunner() && process.env.VS_TEST_REAL_HOME ? path.resolve(process.env.VS_TEST_REAL_HOME) : path.resolve(osHome(), ".vibesquad"));

function resolveExistingAncestor(target) {
  const missing = [];
  const followed = new Set();
  let ancestor = target;
  while (true) {
    try {
      return path.join(fs.realpathSync(ancestor), ...missing.reverse());
    } catch {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) return target;
      // A dangling symlink can still be followed by a write that creates its target.
      if (!followed.has(ancestor)) {
        try {
          const link = fs.readlinkSync(ancestor);
          const destination = path.resolve(fs.realpathSync(parent), link);
          followed.add(ancestor);
          ancestor = destination;
          continue;
        } catch {}
      }
      missing.push(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

function isInside(home, target) {
  const rel = path.relative(home, target);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

/** True when `dir` is (inside) the real ~/.vibesquad and we are under a test runner without the opt-out. */
export function isForbiddenRealHome(dir, env = process.env) {
  if (!underTestRunner(env) || env.VS_ALLOW_REAL_HOME === "1") return false;
  const home = realVibesquadHome();
  const target = path.resolve(dir);
  return isInside(home, target) || isInside(resolveExistingAncestor(home), resolveExistingAncestor(target));
}

const repoRoot = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * True when `file` is the checkout's own <repo>/teams.json and we are under a test runner without an explicit
 * VIBESQUAD_TEAMS_FILE. That file is developer state (e.g. lanes marked backend:"runner") and must not steer test routing;
 * tests that need a registry set VIBESQUAD_TEAMS_FILE or pass their own rootDir.
 */
export function isForbiddenRepoTeams(file, env = process.env) {
  if (!underTestRunner(env) || env.VS_ALLOW_REAL_HOME === "1" || env.VIBESQUAD_TEAMS_FILE) return false;
  return path.resolve(file) === path.join(repoRoot(), "teams.json");
}

/** True when `dir` is the developer's real user home and we are under a test runner without the opt-out (no tool may copy its sign-in files). */
export function isForbiddenRealUserHome(dir, env = process.env) {
  if (!underTestRunner(env) || env.VS_ALLOW_REAL_HOME === "1") return false;
  return path.resolve(dir) === path.resolve(osHome());
}
