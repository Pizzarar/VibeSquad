// Pure logic for the Decide "Proposals waiting for you" section (@desk A4 idea-2694).
// Rows come from A1 `GET /__vibesquad/proposals/find?teamId=&pending=1` and stay free of React so tests can pin them.
import type { ApplyItem } from "./proposalApplyLogic";

export type WaitingRow = ApplyItem & { teamId: string };

export const waitingKey = (row: Pick<WaitingRow, "teamId" | "laneId"> & { proposal: { id: string } }) =>
  `${row.teamId}:${row.laneId}:${row.proposal.id}`;

/** Open, has a promise, not currently authorized. The server already filters; this guards against a stray row. */
export function isWaiting(item: ApplyItem): boolean {
  const { proposal, authorizationState } = item;
  return proposal.status === "open" && !!proposal.promise && authorizationState !== "authorized";
}

/**
 * Merge a fresh fetch into the rows on screen. A row the owner has touched (its card may be mid-Undo window or showing
 * "Authorized ✓") stays until the next manual refresh; every other vanished row drops. Order: oldest-seen first, new last.
 */
export function mergeWaiting(prev: readonly WaitingRow[], fresh: readonly WaitingRow[], touched: ReadonlySet<string>): WaitingRow[] {
  const next = new Map(fresh.map((r) => [waitingKey(r), r] as const));
  const out: WaitingRow[] = [];
  for (const r of prev) {
    const k = waitingKey(r);
    const f = next.get(k);
    if (f) { out.push(f); next.delete(k); } else if (touched.has(k)) out.push(r);
  }
  return [...out, ...next.values()];
}

/** Rows shown = squad is visible under the project tabs (All / asleep) and the owner did not tap "Not now". */
export function visibleWaiting(rows: readonly WaitingRow[], visibleIds: ReadonlySet<string>, dismissed: ReadonlySet<string>): WaitingRow[] {
  return rows.filter((r) => visibleIds.has(r.teamId.toLowerCase()) && !dismissed.has(waitingKey(r)));
}

export function groupWaiting(rows: readonly WaitingRow[]): { teamId: string; rows: WaitingRow[] }[] {
  const by = new Map<string, WaitingRow[]>();
  for (const r of rows) (by.get(r.teamId) ?? by.set(r.teamId, []).get(r.teamId)!).push(r);
  return [...by].map(([teamId, list]) => ({ teamId, rows: list }));
}
