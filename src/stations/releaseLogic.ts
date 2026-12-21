// Release station (read-only): pure readiness derivation from the team feed + the project's release freeze.
// No storage, no requests, no receipts. Releases are requested through the Release Desk (R10).
import type { FeedEntry } from "../demo";

export type StageStatus = "ok" | "bad" | "wait";
export type ReleaseChannel = "stable" | "beta";
export type ReadyState = "ready" | "not-ready" | "unknown";
/** The feed endpoint returns only the newest 100 lines; a full window may have dropped older entries. */
export const FEED_WINDOW = 100;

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
  status: StageStatus | "unknown";
  note: string;
}

export interface ReleaseReadiness {
  version: string | null;
  channel: ReleaseChannel | null;
  target: string | null;
  items: string[];
  stages: ReleaseStage[];
  blockers: ReleaseFeedEntry[];
  blockersKnown: boolean;
  lastRelease: ReleaseFeedEntry | null;
  state: ReadyState;
  ready: boolean;
}

const BLOCKER_TYPES = new Set(["blocker", "needs-you", "needs-aub", "needs"]);
const HEX = /^[0-9a-f]{7,64}$/i;
// Mirrors the server verdict grammar (server/verdict.mjs VERDICT_CORE): PASS|FAIL, counts or H/M/L, then sha or base..tip. Line-anchored, optional emphasis/VERDICT: prefix.
const SHA = "[0-9a-f]{7,40}|[0-9a-f]{64}";
const VERDICT = new RegExp(`^[ \\t]*(?:[*_]{1,2}[ \\t]*)?(?:VERDICT[ \\t]*:[ \\t]*(?:[*_]{1,2}[ \\t]*)?)?(PASS|FAIL)[ \\t]+(\\d+/\\d+/\\d+(?:/\\d+)?|[HhMmLl])[ \\t]+(?:(${SHA})\\.\\.)?(${SHA})(?=$|\\s|\\*|_|\\.(?=\\s|$))`, "i");
const RELEASED = /\b(released|published)\b/i;
const CHANNEL = /\b(stable|beta)\b/i;

const rows = (entries: unknown): ReleaseFeedEntry[] =>
  (Array.isArray(entries) ? entries : []).filter((e): e is ReleaseFeedEntry => !!e && typeof e === "object" && typeof (e as ReleaseFeedEntry).type === "string")
    .map((e) => ({ ...e, text: String(e.text ?? ""), ts: String(e.ts ?? "") }));

export function extractSemver(raw?: string | null): string | null {
  return raw?.match(/\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/)?.[1] ?? null;
}

/** null = unspecified (no stable/beta word in the freeze). */
export function releaseChannel(release?: string | null): ReleaseChannel | null {
  const m = release ? CHANNEL.exec(release) : null;
  return m ? (m[1].toLowerCase() as ReleaseChannel) : null;
}

/** HEAD / empty / non-hex freeze commits are not a concrete target. */
export function concreteTarget(commit?: string | null): string | null {
  const c = (commit ?? "").trim();
  return HEX.test(c) ? c.toLowerCase() : null;
}

const hashMatches = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);

/** Newest server-attested verdict whose TIP (the end of base..tip) is the target. Entry text alone never counts; a newer FAIL beats an older PASS. */
export function latestVerdictFor(entries: ReleaseFeedEntry[], target: string | null) {
  if (!target) return null;
  let best: { pass: boolean; line: string; reviewer: string; counts: string; ts: string } | null = null;
  for (const e of rows(entries)) {
    if (e.type !== "done" || !String(e.verdict?.reviewer ?? "").trim()) continue;
    const m = VERDICT.exec(String(e.verdict?.line ?? ""));
    if (!m || !hashMatches(target, m[4].toLowerCase())) continue;
    if (best && e.ts < best.ts) continue;
    best = { pass: m[1].toUpperCase() === "PASS", line: m[0], reviewer: String(e.verdict?.reviewer), counts: m[2], ts: e.ts };
  }
  return best;
}

export function openBlockers(entries: ReleaseFeedEntry[]): ReleaseFeedEntry[] {
  return rows(entries).filter((e) => BLOCKER_TYPES.has(e.type) && !e.resolved && !e.closed && /release/i.test(e.text));
}

/** A real release record: done entry that says released/published with a version (and the channel, when we know it). */
export function lastReleaseEntry(entries: ReleaseFeedEntry[], channel: ReleaseChannel | null = null): ReleaseFeedEntry | null {
  let best: ReleaseFeedEntry | null = null;
  for (const e of rows(entries)) {
    if (e.type !== "done" || !RELEASED.test(e.text) || !extractSemver(e.text)) continue;
    const ch = releaseChannel(e.text);
    if (!ch || (channel && ch !== channel)) continue;
    if (!best || e.ts >= best.ts) best = e;
  }
  return best;
}

/** `release <project> <stable|beta> <commit> -> Release Desk` for THIS target (commit + channel; version too when the handoff names one). */
function releaseDeskHandoff(entries: ReleaseFeedEntry[], target: string | null, channel: ReleaseChannel | null, version: string | null): ReleaseFeedEntry | null {
  if (!target || !channel) return null;
  let best: ReleaseFeedEntry | null = null;
  for (const e of rows(entries)) {
    if (e.type !== "handoff" || !/^\s*release\b/i.test(e.text) || !/->\s*release[\s-]*desk/i.test(e.text)) continue;
    if (releaseChannel(e.text) !== channel) continue;
    const sha = e.text.split(/\s+/).some((t) => HEX.test(t) && hashMatches(target, t.toLowerCase()));
    const v = extractSemver(e.text);
    if (!sha || (v && version && v !== version)) continue;
    if (!best || e.ts >= best.ts) best = e;
  }
  return best;
}

/** `complete` = the feed was read and is not a possibly-truncated window. Only then can "no blockers" be stated. */
export function feedComplete(entries: unknown, ok = true): boolean {
  return ok && Array.isArray(entries) && entries.length < FEED_WINDOW;
}

export function computeReadiness(freeze: ReleaseFreezeInput | undefined, feed: ReleaseFeedEntry[], opts: { complete?: boolean } = {}): ReleaseReadiness {
  const entries = rows(feed);
  const complete = opts.complete ?? feedComplete(feed);
  const target = concreteTarget(freeze?.commit);
  const version = extractSemver(freeze?.release);
  const channel = releaseChannel(freeze?.release);
  const verdict = latestVerdictFor(entries, target);
  const blockers = openBlockers(entries);
  const blockersKnown = complete || blockers.length > 0;
  const handoff = releaseDeskHandoff(entries, target, channel, version);
  const specified = !!(target && version && channel);
  const stages: ReleaseStage[] = [
    {
      key: "target",
      label: "Target",
      status: target ? "ok" : "wait",
      note: target
        ? `${target.slice(0, 8)} · ${version ? `v${version}` : "version unspecified"} · ${channel ?? "channel unspecified"}`
        : "No frozen commit yet",
    },
    {
      key: "review",
      label: "Review",
      status: !target ? "wait" : verdict ? (verdict.pass ? "ok" : "bad") : "wait",
      note: !target ? "Needs a target" : verdict ? `${verdict.pass ? "PASS" : "FAIL"} ${verdict.counts} by ${verdict.reviewer}` : `No attested verdict for target${complete ? "" : " in the recent log"}`,
    },
    {
      key: "blockers",
      label: "Blockers",
      status: blockers.length ? "bad" : complete ? "ok" : "unknown",
      note: blockers.length ? `${blockers.length} open${complete ? "" : " (log window limited)"}` : complete ? "None open" : "unknown (log window limited)",
    },
    {
      key: "desk",
      label: "Release Desk",
      status: handoff ? "ok" : "wait",
      note: handoff ? "Handed off" : complete ? "Not handed off" : "No matching handoff in the recent log",
    },
  ];
  const bad = stages[1].status === "bad" || blockers.length > 0;
  const state: ReadyState = bad ? "not-ready"
    : specified && stages[1].status === "ok" && blockersKnown && complete ? "ready"
    : !target || !specified ? "not-ready" : "unknown";
  return {
    version,
    channel,
    target,
    items: freeze?.items ?? [],
    stages,
    blockers,
    blockersKnown,
    lastRelease: lastReleaseEntry(entries, channel),
    state,
    ready: state === "ready",
  };
}
