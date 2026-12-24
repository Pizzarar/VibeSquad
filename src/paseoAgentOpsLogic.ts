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

const pathParts = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean);
const trimPath = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "") || p;

function baseStopCwdLabel(cwd: string, matching: StopCandidate[]): string {
  const features = matching.map((c) => String(c.agent.labels?.feature ?? "").trim());
  if (features.length > 0 && features.every(Boolean) && new Set(features).size === 1) return features[0];
  const teams = [...new Set(matching.map((c) => String(c.teamName ?? "").trim()).filter(Boolean))];
  if (teams.length === 1) return teams[0];
  return pathParts(cwd).pop() || cwd;
}

/** Human label for a running-cwd bulk-stop entry: common feature name (if every running agent in that cwd carries it), else unique project/team name, else last path segment. Disambiguates colliding labels with the leaf/parent segment or full path. */
export function stopCwdLabel(cwd: string, cands: StopCandidate[]): string {
  const key = normCwd(cwd);
  const byKey = new Map<string, { cwd: string; matching: StopCandidate[] }>();
  for (const c of cands) {
    if (c.agent.archivedAt || c.agent.status !== "running" || !c.agent.cwd) continue;
    const k = normCwd(c.agent.cwd);
    let entry = byKey.get(k);
    if (!entry) {
      entry = { cwd: c.agent.cwd, matching: [] };
      byKey.set(k, entry);
    }
    entry.matching.push(c);
  }
  const target = key ? byKey.get(key) : undefined;
  const targetBase = baseStopCwdLabel(cwd, target?.matching ?? []);
  if (!key) return targetBase;
  const targetNormBase = targetBase.toLowerCase();
  const group: { key: string; cwd: string; base: string }[] = [];
  for (const [k, entry] of byKey) {
    const base = baseStopCwdLabel(entry.cwd, entry.matching);
    if (base.toLowerCase() === targetNormBase) group.push({ key: k, cwd: entry.cwd, base });
  }
  if (!target) group.push({ key, cwd, base: targetBase });
  if (group.length <= 1) return targetBase;

  const isUnique = (labels: string[]) => new Set(labels.map((l) => l.toLowerCase())).size === labels.length;
  const idx = group.findIndex((g) => g.key === key);
  const withLeaf = group.map((g) => {
    const leaf = pathParts(g.cwd).pop() || g.cwd;
    return leaf.toLowerCase() === g.base.toLowerCase() ? g.base : `${g.base} (${leaf})`;
  });
  if (isUnique(withLeaf)) return withLeaf[idx];

  const withParent = group.map((g) => {
    const parts = pathParts(g.cwd);
    const leaf = parts[parts.length - 1] || g.cwd;
    const parentLeaf = parts.slice(-2).join("/") || trimPath(g.cwd);
    return leaf.toLowerCase() === g.base.toLowerCase() ? parentLeaf : `${g.base} (${parentLeaf})`;
  });
  if (isUnique(withParent)) return withParent[idx];

  return trimPath(cwd);
}

