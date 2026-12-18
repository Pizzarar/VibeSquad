import { realpathSync, existsSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { repoKind } from "../runner/git-guard.mjs";
import { resolveProjectPath } from "./brief-path.mjs";
import { execOffLoop } from "./git-spawn.mjs";
import { loadTeamsRegistry } from "./identity.mjs";

const running = new Set();
const operationMarkers = ["MERGE_HEAD", "rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer", "BISECT_START"];
const refuse = (message) => Object.assign(new Error(message), { status: 409, code: "OWNER_ACTION_CATCHUP_BLOCKED" });

function registeredCheckout(repoPath, rootDir, card) {
  const team = loadTeamsRegistry(rootDir).find(({ id }) => id === card.squad);
  const registered = team?.paths?.map((path) => resolveProjectPath(path, rootDir)).find(Boolean);
  const message = "Choose the Squad’s registered main checkout.";
  if (!registered || resolve(repoPath) !== registered) throw refuse(message);
  let path;
  try {
    path = realpathSync.native(registered);
  } catch {
    throw refuse(message);
  }
  const { kind, root } = repoKind(path);
  if (kind !== "main" || root !== path) throw refuse(message);
  return path;
}

function gitAt(cwd) {
  // A server launched from Git must still use the registered checkout and its real index.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  return (...args) => execOffLoop("git", [
    "--no-optional-locks", "--no-replace-objects", "-c", "submodule.recurse=false", ...args,
  ], { cwd, env, timeoutMs: 30_000, maxBuffer: 8 * 1024 * 1024 });
}

async function checkoutState(args, { rootDir, card }) {
  const path = registeredCheckout(args.repoPath, rootDir, card);
  const git = gitAt(path);
  const checkout = await git("rev-parse", "--show-toplevel", "--absolute-git-dir");
  const branch = await git("symbolic-ref", "--quiet", "HEAD");
  const gitDir = join(path, ".git");
  const normalize = (value) => process.platform === "win32" ? value.replaceAll("/", "\\").toLowerCase() : value;
  if (!checkout.ok || normalize(checkout.out.trimEnd()) !== normalize(`${path}\n${gitDir}`) ||
      !branch.ok || branch.out.trim() !== "refs/heads/master") {
    throw refuse("Catch-up requires the registered main checkout on master.");
  }
  const refs = await git("rev-parse", "--verify", "HEAD^{commit}");
  const remote = await git("rev-parse", "--verify", "refs/remotes/origin/master^{commit}");
  const status = await git("-c", "core.quotepath=true", "status", "--porcelain=v1", "--no-renames", "--untracked-files=all", "--ignore-submodules=none");
  if (!refs.ok || !remote.ok || !status.ok) throw refuse("Could not read master, origin/master, or the worktree changes.");
  const tip = refs.out.trim();
  const targetSha = remote.out.trim();
  const wip = status.out.split("\n").filter(Boolean).map((line) => ({ status: line.slice(0, 2), path: line.slice(3) }));
  const stamp = new Date(card.ts).toISOString().replace(/[:.]/g, "-");
  const base = `recovery/${stamp}-${card.id}`;
  const refsInUse = await git("for-each-ref", "--format=%(refname:strip=2)", `refs/heads/${base}*`);
  if (!refsInUse.ok) throw refuse("Could not check for an available recovery branch.");
  const used = new Set(refsInUse.out.split("\n"));
  let recoveryRef = base;
  for (let suffix = 2; used.has(recoveryRef); suffix++) recoveryRef = `${base}-${suffix}`;
  return { git, gitDir, target: { path, tip, targetSha, wip, recoveryRef } };
}

async function checkReset({ git, gitDir, target }) {
  if (target.tip === target.targetSha) return "Master already matches origin/master.";
  if (operationMarkers.some((marker) => existsSync(join(gitDir, marker)))) return "Finish the Git operation in the main checkout first.";
  // Reset --keep resets the index. Leave staged contents and staging intact by refusing them.
  if (target.wip.some(({ status }) => status[0] !== " " && status !== "??")) return "The main checkout has staged changes. Preserve them before retrying.";
  const conflict = "Git cannot update the main checkout while keeping its changes. Resolve the conflict before retrying.";
  const check = await git("read-tree", "--dry-run", "-m", "-u", target.tip, target.targetSha);
  if (!check.ok) return conflict;
  // Git may overwrite ignored files when checking out an incoming path. Include ignored
  // entries here, collapsing untracked directories so dependency trees stay cheap to check.
  const added = await git("diff", "--name-only", "-z", "--no-renames", "--diff-filter=A", target.tip, target.targetSha, "--");
  if (!added.ok) return "Could not check incoming files for worktree conflicts.";
  if (!added.out) return null;
  const local = await git("ls-files", "--others", "--directory", "-z");
  if (!local.ok) return "Could not check untracked files for worktree conflicts.";
  const paths = (out) => new Set(out.split("\0").filter(Boolean).map((path) => path.replace(/\/$/, "").toLowerCase()));
  const incoming = paths(added.out);
  const untracked = paths(local.out);
  const overlaps = (find, entries) => [...entries].some((entry) => {
    for (let part = entry; part; part = part.slice(0, Math.max(0, part.lastIndexOf("/")))) {
      if (find.has(part)) return true;
    }
    return false;
  });
  return overlaps(incoming, untracked) || overlaps(untracked, incoming) ? conflict : null;
}

export const catchUpSharedMain = {
  validateArgs(args) {
    const path = args?.repoPath;
    if (!args || Object.keys(args).length !== 1 || typeof path !== "string" || !isAbsolute(path) || /^[\\/]{2}/.test(path) || path.includes("\0")) {
      throw Object.assign(new Error("catch-up-shared-main args must contain only an absolute repoPath"), { status: 400, code: "OWNER_ACTION_INVALID" });
    }
    return { repoPath: path };
  },
  async preview(args, context) {
    const state = await checkoutState(args, context);
    return { targets: [state.target], blocked: await checkReset(state) };
  },
  approvalDetails: ({ targets }) => ({ targets }),
  retryReason: (result) => result.retryReason,
  async run([approved], args, context) {
    const retry = (message) => ({ retryReason: "catch-up-paused", message });
    if (running.has(approved.path)) return retry("Another catch-up is running for this checkout. Review again to retry.");
    running.add(approved.path);
    let savedRef;
    try {
      const state = await checkoutState(args, context);
      const changed = "The main checkout changed. Review the updated preview before approving.";
      if (JSON.stringify(state.target) !== JSON.stringify(approved)) return retry(changed);
      const blocked = await checkReset(state);
      if (blocked) return retry(blocked);
      const { git } = state;
      const { recoveryRef, targetSha, tip } = approved;
      const saved = await git("branch", recoveryRef, tip);
      if (!saved.ok) return { error: `Could not create ${recoveryRef}. The reset was skipped.` };
      savedRef = recoveryRef;
      // Keep the recovery branch if an external Git command changes the checkout while it is being created.
      const latest = await checkoutState(args, context);
      if (JSON.stringify({ ...latest.target, recoveryRef }) !== JSON.stringify(approved)) {
        return retry(`${changed} Recovery branch ${recoveryRef} was created.`);
      }
      const latestBlock = await checkReset(latest);
      if (latestBlock) return retry(`${latestBlock} Recovery branch ${recoveryRef} was created.`);
      const reset = await git("reset", "--keep", targetSha);
      if (!reset.ok) return { error: `Git could not complete the catch-up. Recovery branch ${recoveryRef} points to ${tip}.` };
      return { path: approved.path, tip: targetSha, recoveryRef };
    } catch (error) {
      if (error.code !== "OWNER_ACTION_CATCHUP_BLOCKED") throw error;
      return retry(savedRef ? `${error.message} Recovery branch ${savedRef} was created.` : error.message);
    } finally {
      running.delete(approved.path);
    }
  },
};
