// Pure logic for agent ops (delete guard, bulk-stop targets). No imports so node --test can load it.
// Labels, never titles, decide roles.

export type OpAgent = {
  id: string;
  title?: string | null;
  cwd?: string | null;
  status?: string | null;
  archivedAt?: string | null;
  labels?: Record<string, string> | null;
};

const roleOf = (a: OpAgent) => String(a.labels?.role ?? "");
const isLive = (a: OpAgent) => !a.archivedAt && a.status !== "closed";

/** Live Lead/Buddy agents get an extra warning line before a permanent delete. */
export function deleteGuard(a: OpAgent): { warning: string | null } {
  const role = roleOf(a);
  if (isLive(a) && (role === "lead" || role === "brainstorm")) {
    const what = role === "lead" ? "Lead" : "Brainstorm";
    return { warning: `This is a live ${what}. Deleting it removes the ${what} for its lane and can orphan attached workers.` };
  }
  return { warning: null };
}

export type StopScope = { teamId: string; laneId?: string } | { cwd: string };
export type StopCandidate = { agent: OpAgent; teamId?: string | null; teamName?: string | null };

const normCwd = (p: string | null | undefined) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** Running, non-archived agents inside the scope. */
export function bulkStopTargets(cands: StopCandidate[], scope: StopScope): OpAgent[] {
  return cands
    .filter(({ agent, teamId }) => {
      if (agent.archivedAt || agent.status !== "running") return false;
      if ("teamId" in scope) {
        if (teamId !== scope.teamId) return false;
        return scope.laneId === undefined || (scope.laneId !== "" && String(agent.labels?.lane ?? "").toLowerCase() === scope.laneId.toLowerCase());
      }
      return !!normCwd(scope.cwd) && normCwd(agent.cwd) === normCwd(scope.cwd);
    })
    .map((c) => c.agent);
}

/** Distinct cwds that currently have running agents, with counts (for the palette). */
export function runningCwds(agents: OpAgent[]): { cwd: string; count: number }[] {
  const map = new Map<string, { cwd: string; count: number }>();
  for (const a of agents) {
    if (a.archivedAt || a.status !== "running" || !a.cwd) continue;
    const k = normCwd(a.cwd);
    const cur = map.get(k);
    if (cur) cur.count++;
    else map.set(k, { cwd: a.cwd, count: 1 });
  }
  return [...map.values()].sort((x, y) => y.count - x.count);
}

/** Human label for a running-cwd bulk-stop entry: unique feature name, else unique project/team name, else last path segment. */
export function stopCwdLabel(cwd: string, cands: StopCandidate[]): string {
  const key = normCwd(cwd);
  const matching = key
    ? cands.filter(({ agent }) => !agent.archivedAt && agent.status === "running" && normCwd(agent.cwd) === key)
    : [];
  const features = [...new Set(matching.map((c) => String(c.agent.labels?.feature ?? "").trim()).filter(Boolean))];
  if (features.length === 1) return features[0];
  const teams = [...new Set(matching.map((c) => String(c.teamName ?? "").trim()).filter(Boolean))];
  if (teams.length === 1) return teams[0];
  return cwd.replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean).pop() || cwd;
}

