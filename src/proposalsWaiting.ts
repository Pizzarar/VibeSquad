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

export type PendingProposalsReply = {
  items: ApplyItem[];
  complete: boolean;
  skippedLanes: string[];
};

const SAFE_LANE_ID_RE = /^[A-Za-z0-9_-]+$/;
const VALID_AUTH_STATES = new Set(["authorized", "stale", "revoked", "none"]);

/**
 * Internal sentinel lane token emitted when a pending-proposals reply drops malformed entries without a valid laneId.
 * Keeping skippedLanes non-empty ensures existing consumers (proposalCounts, PromiseTrack, DirectionQueue, Home)
 * mark the Squad incomplete instead of treating the response as ready with an exact count.
 */
export const UNKNOWN_PROPOSALS_LANE = "some lanes";

function isUsablePendingItem(item: unknown): item is ApplyItem {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const candidate = item as { laneId?: unknown; proposal?: unknown; authorizationState?: unknown };
  if (typeof candidate.laneId !== "string" || !SAFE_LANE_ID_RE.test(candidate.laneId)) return false;
  if (!candidate.proposal || typeof candidate.proposal !== "object" || Array.isArray(candidate.proposal)) return false;
  const proposal = candidate.proposal as { id?: unknown; status?: unknown };
  if (typeof proposal.id !== "string" || proposal.id.trim().length === 0) return false;
  if (typeof proposal.status !== "string" || proposal.status.trim().length === 0) return false;
  if (typeof candidate.authorizationState !== "string" || !VALID_AUTH_STATES.has(candidate.authorizationState)) return false;
  return true;
}

/** Parse a `GET /__vibesquad/proposals/find?teamId=&pending=1` JSON body into items plus completeness. */
export function parsePendingProposalsReply(body: unknown): PendingProposalsReply {
  if (!body || typeof body !== "object") throw new Error("the reply was not JSON");
  const record = body as { ok?: unknown; error?: unknown; items?: unknown; complete?: unknown; skippedLanes?: unknown };
  if (record.ok !== true) throw new Error(typeof record.error === "string" && record.error ? record.error : "the server refused the request");
  if (!Array.isArray(record.items)) throw new Error("the reply had no proposal list");
  if (record.complete !== undefined && typeof record.complete !== "boolean") {
    throw new Error("the reply had invalid completeness metadata");
  }
  if (record.skippedLanes !== undefined && !Array.isArray(record.skippedLanes)) {
    throw new Error("the reply had invalid completeness metadata");
  }
  const rawSkipped = Array.isArray(record.skippedLanes) ? record.skippedLanes : [];
  const skippedLanes = [...new Set(rawSkipped.filter((id): id is string => typeof id === "string" && SAFE_LANE_ID_RE.test(id)))];
  if ((rawSkipped.length > 0 && (record.complete === true || skippedLanes.length === 0))
    || (record.complete === false && skippedLanes.length === 0)) {
    throw new Error("the reply had invalid completeness metadata");
  }
  const items: ApplyItem[] = [];
  const skipped = new Set(skippedLanes);
  let hasMalformedItem = false;
  let hasUnknownMalformedLane = false;
  for (const rawItem of record.items) {
    if (isUsablePendingItem(rawItem)) {
      items.push(rawItem);
      continue;
    }
    hasMalformedItem = true;
    const maybeLaneId = rawItem && typeof rawItem === "object" && !Array.isArray(rawItem)
      ? (rawItem as { laneId?: unknown }).laneId
      : undefined;
    if (typeof maybeLaneId === "string" && SAFE_LANE_ID_RE.test(maybeLaneId)) {
      skipped.add(maybeLaneId);
    } else {
      hasUnknownMalformedLane = true;
    }
  }
  if (hasUnknownMalformedLane) skipped.add(UNKNOWN_PROPOSALS_LANE);
  const complete = record.complete !== false && rawSkipped.length === 0 && !hasMalformedItem;
  return { items, complete, skippedLanes: [...skipped] };
}

export function formatCompleteAge(at: number | null, now = Date.now()): string {
  if (at === null || !Number.isFinite(at)) return "no complete refresh yet";
  const ageMs = Math.max(0, now - at);
  if (ageMs < 5_000) return "just now";
  const totalSec = Math.floor(ageMs / 1000);
  if (totalSec < 60) return `${totalSec}s ago`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m ago`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins > 0 ? `${hours}h ${mins}m ago` : `${hours}h ago`;
}

export type IncompleteProposalsNoteOptions = {
  /** Number of readable pending proposals confirmed by the latest successful response (renders "At least N ..."). */
  knownCount?: number;
  /** True when cached rows from an earlier response are kept on screen after a failure. */
  hasStaleRows?: boolean;
};

/** Resolve raw skipped lane tokens ("laneId" or "teamId/laneId") to lane display names using views. */
export function resolveSkippedLaneLabels(
  skippedLanes: readonly string[],
  views: readonly { team: { id: string; name?: string; lanes?: readonly { id: string; name?: string }[] } }[],
): string[] {
  const out: string[] = [];
  const multi = views.length > 1;
  for (const raw of skippedLanes) {
    if (!raw) continue;
    const slash = raw.indexOf("/");
    let teamToken = "";
    let laneToken = raw;
    if (slash > 0) {
      teamToken = raw.slice(0, slash);
      laneToken = raw.slice(slash + 1);
    }
    const teamLower = teamToken.toLowerCase();
    const matchedView = teamToken
      ? views.find((v) => v.team.id.toLowerCase() === teamLower || (v.team.name?.toLowerCase() ?? "") === teamLower)
      : views.length === 1 ? views[0] : undefined;
    const laneName = laneToken === UNKNOWN_PROPOSALS_LANE
      ? UNKNOWN_PROPOSALS_LANE
      : matchedView?.team.lanes?.find((l) => l.id === laneToken || l.id.toLowerCase() === laneToken.toLowerCase())?.name
        || (!teamToken ? views.flatMap((v) => v.team.lanes ?? []).find((l) => l.id === laneToken || l.id.toLowerCase() === laneToken.toLowerCase())?.name : undefined)
        || laneToken;
    const label = teamToken && multi && matchedView?.team.name
      ? laneToken === UNKNOWN_PROPOSALS_LANE ? `${matchedView.team.name} (${laneName})` : `${matchedView.team.name}/${laneName}`
      : teamToken && multi
        ? laneToken === UNKNOWN_PROPOSALS_LANE ? `${teamToken} (${laneName})` : `${teamToken}/${laneName}`
        : laneName;
    if (!out.includes(label)) out.push(label);
  }
  return out;
}

/** True when a `proposal:<teamId>:<laneId>:<proposalId>` askId targets a lane listed as skipped. */
export function isProposalLaneSkipped(
  askId: string,
  info: { skippedLanes: readonly string[]; skippedByTeam?: Readonly<Record<string, readonly string[]>> } | null,
): boolean {
  if (!askId.startsWith("proposal:")) return false;
  if (!info) return false;
  const parts = askId.split(":");
  const teamId = (parts[1] ?? "").toLowerCase();
  const laneId = (parts[2] ?? "").toLowerCase();
  if (!laneId) return true;
  if (info.skippedByTeam) {
    for (const [k, lanes] of Object.entries(info.skippedByTeam)) {
      if (k.toLowerCase() === teamId && lanes.some((l) => l === UNKNOWN_PROPOSALS_LANE || l.toLowerCase() === laneId)) return true;
    }
    return false;
  }
  if (info.skippedLanes.length === 0) return true;
  for (const entry of info.skippedLanes) {
    const slash = entry.indexOf("/");
    if (slash > 0) {
      const entryTeam = entry.slice(0, slash).toLowerCase();
      const entryLane = entry.slice(slash + 1).toLowerCase();
      if (entryTeam === teamId && (entryLane === UNKNOWN_PROPOSALS_LANE || entryLane === laneId)) return true;
    } else if (entry === UNKNOWN_PROPOSALS_LANE || entry.toLowerCase() === laneId) {
      return true;
    }
  }
  return false;
}

/** Plain-language status text for an incomplete pending-proposals response, using resolved lane names. */
export function formatIncompleteProposalsNote(
  skippedLanes: readonly string[],
  lastCompleteAt: number | null,
  now = Date.now(),
  opts?: IncompleteProposalsNoteOptions,
): string {
  const lanes = [...new Set(skippedLanes.filter(Boolean))];
  const laneText = lanes.length > 0 ? lanes.join(", ") : "some lanes";
  const head = `Couldn't check proposals in ${laneText}.`;
  const known = typeof opts?.knownCount === "number" && Number.isFinite(opts.knownCount) && opts.knownCount > 0
    ? Math.floor(opts.knownCount)
    : 0;
  const countPart = known > 0
    ? ` At least ${known} ${known === 1 ? "proposal is" : "proposals are"} waiting.`
    : "";
  const stalePart = opts?.hasStaleRows
    ? " Showing cached proposals (may be out of date)."
    : "";
  const tail = lastCompleteAt === null || !Number.isFinite(lastCompleteAt)
    ? " No complete refresh yet."
    : ` Last complete refresh ${formatCompleteAge(lastCompleteAt, now)}.`;
  return `${head}${countPart}${stalePart}${tail}`;
}

/** Plain-language status text when pending proposals could not refresh at all. */
export function formatProposalsErrorNote(
  lastCompleteAt: number | null,
  now = Date.now(),
  opts?: IncompleteProposalsNoteOptions,
): string {
  const known = typeof opts?.knownCount === "number" && Number.isFinite(opts.knownCount) && opts.knownCount > 0
    ? Math.floor(opts.knownCount)
    : 0;
  const countPart = known > 0
    ? ` At least ${known} ${known === 1 ? "proposal is" : "proposals are"} waiting.`
    : "";
  const stalePart = opts?.hasStaleRows
    ? " Showing cached proposals (may be out of date)."
    : "";
  const tail = lastCompleteAt === null || !Number.isFinite(lastCompleteAt)
    ? " No complete refresh yet."
    : ` Last complete refresh ${formatCompleteAge(lastCompleteAt, now)}.`;
  return `Couldn't check proposals.${countPart}${stalePart}${tail}`;
}
