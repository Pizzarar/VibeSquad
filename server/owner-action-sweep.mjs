import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import {
  acquireSweepLock, cwdHoldsWorktree, discoverSanctuaryRepos, holdAgentCwds,
  listRepoWorktrees, liveAgentCwds, lockUnusedWorktree, sweepLiveAgentCwds, sweepLiveAgentIds, sweepMergedWorktrees, worktreeInUse,
} from "./team-worktrees.mjs";
import { assertManagedScratchPath, LOCAL_HOST, recheckScratchRecordForRemoval, scratchHolderIds, sweepScratch } from "./managed-scratch.mjs";
import { resolveManagedScratchRoot, resolveManagedWorktreeRoot } from "./scratch-paths.mjs";

function rosterSnapshot(readRoster) {
  try {
    const agents = readRoster({ requireComplete: true });
    const live = liveAgentCwds(agents);
    const liveIds = sweepLiveAgentIds(agents);
    const hold = holdAgentCwds(agents);
    // idea-3484 + idea-3793: the worktree pass honours the sweep rule (idle finished workers do not hold); scratch cwd holds keep `live`, while scratch holder IDs use sweepLiveAgentIds.
    const sweepLive = sweepLiveAgentCwds(agents);
    if (agents.length && live.every(isAbsolute) && hold.every(isAbsolute)) return { agents, live, liveIds, hold, sweepLive };
  } catch {}
  return { agents: [], live: null, liveIds: null, hold: null, sweepLive: null };
}

// Both managed roots use the same <project>/<unit> layout.
function unitIdentity(path, root, project) {
  try {
    if (relative(root, realpathSync.native(root)) !== "") return null;
    const unit = assertManagedScratchPath(path, root);
    if (unit.project !== project || relative(path, unit.real) !== "") return null;
    const st = lstatSync(unit.real, { bigint: true });
    if (st.isDirectory()) return { key: [st.dev, st.ino, st.birthtimeNs].join(":"), uid: String(st.uid) };
  } catch {}
  return null;
}

/** Synchronous sweep planning/apply, called in the daemon's existing sweep worker. */
export function sweepOwnerProject({ project, approved = null, readRoster }) {
  const apply = approved !== null;
  const worktreeRoot = resolveManagedWorktreeRoot();
  const scratchRoot = resolveManagedScratchRoot();
  const roster = rosterSnapshot(readRoster);
  if (!apply && !roster.live) return { targets: [], liveRoster: { status: "unavailable", excluded: 0 } };

  const outcomes = new Map();
  const targets = [];
  const approvedPaths = new Map((approved ?? []).map((target) => [target.path, target]));
  const result = (reason) => ({
    outcomes: approved.map(({ path }) => ({ path, ...(outcomes.get(path) ?? { action: "kept", reason }) })),
  });
  if (apply && !roster.live) return result("live-cwd-unknown");
  const release = apply ? acquireSweepLock(worktreeRoot) : null;
  if (apply && !release) return result("sweep-lock-busy");

  try {
    const refreshHoldCwds = apply ? () => rosterSnapshot(readRoster).hold : null;
    let excluded = 0;
    const claimedPaths = new Set();
    function inspect(row, kind, root, repo, creator) {
      if (apply) {
        outcomes.set(row.path, { action: row.action, reason: row.reason ?? null });
        return;
      }
      if (row.reason === "live-cwd" || row.reason === "live-creator") excluded++;
      if (row.action !== "would-remove") return;
      const identity = unitIdentity(row.path, root, project);
      if (!identity || claimedPaths.has(row.path)) return;
      claimedPaths.add(row.path);
      const owner = creator || roster.agents
        .filter((agent) => cwdHoldsWorktree(row.path, [agent.cwd]))
        .map((agent) => agent.id).sort().join(", ") || (process.platform === "win32" ? null : `UID ${identity.uid}`);
      targets.push({
        path: row.path, kind, bytes: row.bytes ?? 0, capped: Boolean(row.capped), owner,
        branch: row.branch || null, head: row.head || null, repo, identity: identity.key,
      });
    }

    for (const { repoRoot } of discoverSanctuaryRepos(worktreeRoot, { project }).repos) {
      const matches = (wt) => {
        const identity = unitIdentity(wt.path, worktreeRoot, project);
        if (!identity) return false;
        if (!apply) return true;
        const target = approvedPaths.get(wt.path);
        return target?.kind === "worktree" && target.repo === repoRoot && target.identity === identity.key
          && target.head === (wt.head || null) && target.branch === (wt.branch || null);
      };
      const worktrees = sweepMergedWorktrees(repoRoot, {
        apply, only: matches, sanctuaryRoot: worktreeRoot, sizes: !apply, prune: false,
        liveCwds: roster.sweepLive, holdCwds: roster.hold, refreshHoldCwds, heartbeat: release?.beat,
        // idea-3484 M2: idle workers no longer hold by roster cwd, so on apply keep a tree a live process sits in (a
        // background shell) or with a git op under way. activityMs 0: the approval pins head/branch (approveRemoval), and the
        // owner just reviewed the target, so recent git activity alone does not veto it.
        inUseProbe: apply ? (p) => worktreeInUse(p, { activityMs: 0 }) : null,
        // This callback runs with the runner's create/unarchive lock held.
        approveRemoval: apply ? (wt) => {
          const current = listRepoWorktrees(repoRoot).find((entry) => entry.path === wt.path);
          return Boolean(current && !current.locked && !current.prunable && matches(current));
        } : null,
      });
      for (const row of worktrees.results) inspect(row, "worktree", worktreeRoot, repoRoot);
    }

    const records = new Map();
    const scratch = sweepScratch({
      root: scratchRoot, worktreeRoot, apply, liveCwds: roster.live, liveAgentIds: roster.liveIds,
      sizeOf: apply ? () => ({}) : undefined,
      heartbeat: release?.beat, purgeOldTrash: false,
      dryRunGonePaths: new Set(targets.filter((t) => t.kind === "worktree").map((t) => t.path)),
      only(rec) {
        if (rec.host !== LOCAL_HOST || rec.project !== project) return false;
        const path = join(scratchRoot, project, rec.unit);
        const identity = unitIdentity(path, scratchRoot, project);
        if (!identity) return false;
        const target = approvedPaths.get(path);
        if (apply && (target?.kind !== "scratch" || target.identity !== identity.key
          || target.repo !== rec.repoRoot || target.branch !== rec.branch)) return false;
        records.set(path, rec);
        return true;
      },
      guardRemoval(row, rec, remove) {
        const knownHolderIds = scratchHolderIds(rec);
        const guard = lockUnusedWorktree(row.path, { alsoHold: [join(worktreeRoot, project, rec.unit)], alsoHoldAgentIds: knownHolderIds });
        if (guard.reason) return { action: "kept", reason: guard.reason };
        try {
          const target = approvedPaths.get(row.path);
          const identity = unitIdentity(row.path, scratchRoot, project);
          if (identity?.key !== target.identity || row.head !== target.head) {
            return { action: "kept", reason: "target-changed" };
          }
          const recReason = recheckScratchRecordForRemoval(rec, {
            knownHolderIds,
            readLiveIds: () => rosterSnapshot(readRoster).liveIds,
          });
          if (recReason) return { action: "kept", reason: recReason };
          return remove();
        } finally {
          guard.release();
        }
      },
    });
    for (const row of scratch.results) {
      const record = records.get(row.path);
      if (record) inspect(row, "scratch", scratchRoot, record.repoRoot, record.createdBy);
    }
    if (apply) return result("target-changed");
    targets.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    return { targets, liveRoster: { status: "checked", excluded } };
  } finally {
    release?.();
  }
}
