import { useEffect, useId, useState } from "react";
import type { LaneProposals, ProposalChoiceSummary } from "./proposalsViewTypes";
import { boringLocationLane } from "./boringLocation";
import { resolveLaneQuery } from "./identity";
import { getTeams, type TeamDef } from "./teams";

type RecentChoice = Pick<ProposalChoiceSummary, "summary" | "createdAt"> & { key: string; laneName: string };
type ChoiceRead = { recent: RecentChoice[]; failed: number; total: number };

type Scope = { laneId: string; laneName: string; matches: boolean };

const choiceDate = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York", month: "short", day: "numeric",
});

async function readChoices(teamId: string, { laneId, laneName }: Scope, signal: AbortSignal): Promise<RecentChoice[]> {
  const query = new URLSearchParams({ team: teamId, lane: laneId });
  const response = await fetch("/__vibesquad/proposals?" + query, { signal });
  if (!response.ok) throw new Error("Proposal scope unavailable");
  const doc: LaneProposals & { ok?: boolean } = await response.json();
  if (doc.ok !== true || doc.laneId !== laneId || !Array.isArray(doc.proposals)) {
    throw new Error("Unexpected proposal scope");
  }
  return doc.proposals.flatMap(proposal => proposal.choices.map(choice => ({
    key: JSON.stringify([laneId, proposal.id, choice.id]),
    summary: choice.summary,
    laneName,
    createdAt: choice.createdAt,
  })));
}

export function BoringDirectionChoices({ team }: { team: TeamDef }) {
  const registry = getTeams();
  const scopes: Scope[] = [...new Set(team.lanes.map(lane => lane.id))].map(laneId => {
    const hit = resolveLaneQuery(laneId, registry, team.id);
    return { laneId, laneName: boringLocationLane(team, laneId), matches: !!hit && "lane" in hit && hit.team.id === team.id && hit.lane.id === laneId };
  });
  // Registry changes invalidate in-flight reads and hide the previous list immediately.
  const scopeKey = JSON.stringify(scopes);
  return <ChoiceList key={JSON.stringify([team.id, scopeKey])} teamId={team.id} scopeKey={scopeKey} />;
}

function ChoiceList({ teamId, scopeKey }: { teamId: string; scopeKey: string }) {
  const heading = useId();
  const [read, setRead] = useState<ChoiceRead | null>(null);
  useEffect(() => {
    const scopes: Scope[] = JSON.parse(scopeKey);
    const controller = new AbortController();
    void Promise.allSettled(scopes.map(scope => scope.matches
      ? readChoices(teamId, scope, controller.signal)
      : Promise.reject(new Error("Unresolved proposal scope")))).then(results => {
      if (controller.signal.aborted) return;
      const recent = results.flatMap(result => result.status === "fulfilled" ? result.value : [])
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, 3);
      setRead({ recent, failed: results.filter(result => result.status === "rejected").length, total: results.length });
    });
    return () => controller.abort();
  }, [teamId, scopeKey]);

  return (
    <section className="boring-direction-choices" aria-labelledby={heading}>
      <h3 id={heading}>Recent choices</h3>
      {!!read?.recent.length && <ul>{read.recent.map(choice => (
        <li key={choice.key}>
          <span>{choice.summary}</span>
          <small>{choice.laneName} · <time dateTime={choice.createdAt}>{choiceDate.format(new Date(choice.createdAt))}</time></small>
        </li>
      ))}</ul>}
      {!read && <p role="status">Loading recent choices…</p>}
      {!!read?.failed && (
        <p role="status">{read.failed === read.total ? "Recent choices are unavailable." : "Some lanes couldn't be read."}</p>
      )}
      {read && !read.failed && !read.recent.length && <p role="status">No choices recorded.</p>}
    </section>
  );
}
