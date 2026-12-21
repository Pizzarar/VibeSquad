// Release station (read-only): pure readiness derivation from the team feed + the project's release freeze.
// No storage, no requests, no receipts. Releases are requested through the Release Desk (R10).
import type { FeedEntry } from "../demo";

export type StageStatus = "ok" | "bad" | "wait";
export type ReleaseChannel = "stable" | "beta";

export interface ReleaseFeedEntry extends FeedEntry {
  resolved?: boolean;
  closed?: boolean;
  verdict?: { reviewer?: string; line?: string } | null;
}

export interface ReleaseFreezeInput {
  commit?: string;
  at?: string;
  release?: string;
  items?: string[];
}

export interface ReleaseStage {
  key: "target" | "review" | "blockers" | "desk";
  label: string;
  status: StageStatus;
  note: string;
}

export interface ReleaseReadiness {
  version: string | null;
  channel: ReleaseChannel;
  target: string | null;
  items: string[];
  stages: ReleaseStage[];
  blockers: ReleaseFeedEntry[];
  lastRelease: ReleaseFeedEntry | null;
  ready: boolean;
}

const BLOCKER_TYPES = new Set(["blocker", "needs-you", "needs-aub", "needs"]);
const HEX = /^[0-9a-f]{7,64}$/i;
const VERDICT = /\b(PASS|FAIL)\s+(\d+)\/(\d+)\/(\d+)\s+([0-9a-f]{7,64})\b/i;
const RELEASED = /\b(released|published|shipped)\b/i;

export function extractSemver(raw?: string | null): string | null {
  return raw?.match(/\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/)?.[1] ?? null;
}

export function releaseChannel(release?: string | null): ReleaseChannel {
  return release && /beta/i.test(release) ? "beta" : "stable";
}

/** HEAD / empty / non-hex freeze commits are not a concrete target. */
export function concreteTarget(commit?: string | null): string | null {
  const c = (commit ?? "").trim();
  return HEX.test(c) ? c.toLowerCase() : null;
}

const hashMatches = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

/** Latest server-attested verdict (entry.verdict.reviewer set) naming the target commit. Entry text alone never counts. */
export function latestVerdictFor(entries: ReleaseFeedEntry[], target: string | null) {
  if (!target) return null;
  let best: { pass: boolean; line: string; reviewer: string; counts: string; ts: string } | null = null;
  for (const e of entries) {
    if (e.type !== "done" || !String(e.verdict?.reviewer ?? "").trim()) continue;
    const m = VERDICT.exec(String(e.verdict?.line ?? ""));
    if (!m || !hashMatches(target, m[5].toLowerCase())) continue;
    best = { pass: m[1].toUpperCase() === "PASS", line: m[0], reviewer: String(e.verdict?.reviewer), counts: `${m[2]}/${m[3]}/${m[4]}`, ts: e.ts };
  }
  return best;
}

export function openBlockers(entries: ReleaseFeedEntry[]): ReleaseFeedEntry[] {
  return entries.filter((e) => BLOCKER_TYPES.has(e.type) && !e.resolved && !e.closed && /release/i.test(e.text));
}

export function lastReleaseEntry(entries: ReleaseFeedEntry[]): ReleaseFeedEntry | null {
  let best: ReleaseFeedEntry | null = null;
  for (const e of entries) {
    if (e.type === "done" && /release/i.test(e.text) && RELEASED.test(e.text) && (!best || e.ts >= best.ts)) best = e;
  }
  return best;
}

function releaseDeskHandoff(entries: ReleaseFeedEntry[]): ReleaseFeedEntry | null {
  let best: ReleaseFeedEntry | null = null;
  for (const e of entries) {
    if (e.type === "handoff" && /release[\s-]*desk|\brelease\b.*->/i.test(e.text) && (!best || e.ts >= best.ts)) best = e;
  }
  return best;
}

export function computeReadiness(freeze: ReleaseFreezeInput | undefined, entries: ReleaseFeedEntry[]): ReleaseReadiness {
  const target = concreteTarget(freeze?.commit);
  const version = extractSemver(freeze?.release);
  const verdict = latestVerdictFor(entries, target);
  const blockers = openBlockers(entries);
  const handoff = releaseDeskHandoff(entries);
  const stages: ReleaseStage[] = [
    {
      key: "target",
      label: "Target",
      status: target ? "ok" : "wait",
      note: target ? `${target.slice(0, 8)}${version ? ` · v${version}` : ""}` : "No frozen commit yet",
    },
    {
      key: "review",
      label: "Review",
      status: !target ? "wait" : verdict ? (verdict.pass ? "ok" : "bad") : "wait",
      note: !target ? "Needs a target" : verdict ? `${verdict.pass ? "PASS" : "FAIL"} ${verdict.counts} by ${verdict.reviewer}` : "No attested verdict for target",
    },
    {
      key: "blockers",
      label: "Blockers",
      status: blockers.length ? "bad" : "ok",
      note: blockers.length ? `${blockers.length} open` : "None open",
    },
    {
      key: "desk",
      label: "Release Desk",
      status: handoff ? "ok" : "wait",
      note: handoff ? "Handed off" : "Not handed off",
    },
  ];
  return {
    version,
    channel: releaseChannel(freeze?.release),
    target,
    items: freeze?.items ?? [],
    stages,
    blockers,
    lastRelease: lastReleaseEntry(entries),
    ready: stages[0].status === "ok" && stages[1].status === "ok" && stages[2].status === "ok",
  };
}
