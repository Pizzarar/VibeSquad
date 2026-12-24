import type { FeatureRow, FeatureTimelineInput } from "./featureTimelineLogic";
import type { FeatureRowTiming, FeatureTimelineTiming } from "./featureTimelineTiming";

export type PieceState = "built" | "building" | "idle" | "notStarted" | "neverStarted" | "frozen" | "waiting" | "live";
export type FeaturePiece = { key: string; title: string; state: PieceState; rowKey: string | null; agentIds: string[] };
export type FeatureGroup = {
  key: string; title: string; pieces: FeaturePiece[]; builtCount: number; statusLine: string; live: boolean;
  groupedBy: "promise" | "feature" | "plan" | "single";
};
export type FeatureGroups = {
  groups: FeatureGroup[]; live: FeatureGroup[];
  counts: { moving: number; frozen: number; waiting: number; builtNotLive: number; planned: number };
  pieceTotal: number;
};
/** The same feed the timing was built from. Without it only the links the rows themselves carry can group. */
export type FeatureGroupsExtra = Partial<Pick<FeatureTimelineInput, "status" | "projectId" | "views" | "history">>;

const pieceStateOf = (row: FeatureRow, t: FeatureRowTiming | undefined): PieceState => {
  if (row.state === "done") return "live";
  if (row.state === "needs-owner") return "waiting";
  if (t?.neverStarted) return "neverStarted";
  if (row.state === "errored" || row.stopped || typeof t?.frozenMs === "number") return "frozen";
  if (row.state === "running") return "building";
  return row.built ? "built" : "idle";
};

const WORDS: [PieceState, string][] = [
  ["waiting", "waiting on you"], ["frozen", "frozen"], ["building", "building"], ["idle", "idle"],
  ["neverStarted", "never started"], ["notStarted", "not started"], ["built", "built"], ["live", "live"],
];
export function groupStatusLine(pieces: readonly FeaturePiece[]): string {
  if (pieces.length && pieces.every(p => p.state === "live")) return "Live";
  if (pieces.length && pieces.every(p => p.state === "built" || p.state === "live")) return "All built, not live yet";
  return WORDS.map(([s, word]) => [pieces.filter(p => p.state === s).length, word] as const)
    .filter(([n]) => n > 0).map(([n, word]) => `${n} ${word}`).join(", ");
}

export function groupFeatures(timing: FeatureTimelineTiming, _extra: FeatureGroupsExtra = {}): FeatureGroups {
  const { timeline, rows } = timing;
  const pieces = new Map<string, FeaturePiece>();
  const add = (key: string, title: string, state: PieceState, agentIds: string[] = []) => {
    if (!pieces.has(key)) pieces.set(key, { key, title, state, rowKey: key, agentIds });
  };
  for (const r of [...timeline.shown, ...timeline.quiet]) add(r.key, r.name, pieceStateOf(r, rows[r.key]), r.agentIds);
  for (const c of [...timeline.approved, ...timeline.coming]) add(c.key, c.name, "notStarted");
  for (const f of [...timing.finishedRows, ...timing.landedTodayRows]) add(f.key, f.name, "live");
  const all = [...pieces.values()].map((p): FeatureGroup => ({
    key: p.key, title: p.title, pieces: [p], builtCount: p.state === "built" || p.state === "live" ? 1 : 0,
    statusLine: groupStatusLine([p]), live: p.state === "live", groupedBy: "single",
  }));
  const groups = all.filter(g => !g.live);
  const n = (...s: PieceState[]) => groups.filter(g => s.includes(g.pieces[0].state)).length;
  return {
    groups, live: all.filter(g => g.live), pieceTotal: pieces.size,
    counts: { moving: n("building"), frozen: n("frozen", "neverStarted"), waiting: n("waiting"), builtNotLive: n("built"), planned: n("notStarted", "idle") },
  };
}
