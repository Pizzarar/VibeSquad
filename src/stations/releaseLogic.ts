// Release station (display only): no readiness is ever derived. Metadata and log lines are shown verbatim.
// No storage, no requests, no receipts. Releases are requested and verified by the Release Desk (R10).
import type { FeedEntry } from "../demo";

export const MAX_RELEASE_LINES = 10;

export interface ReleaseFreezeInput {
  commit?: string;
  at?: string;
  release?: string;
  items?: string[];
}

export interface ReleaseMeta {
  /** The freeze's release string exactly as stored, or null = unspecified. */
  release: string | null;
  commit: string | null;
  items: string[];
}

export function releaseMeta(freeze?: ReleaseFreezeInput | null): ReleaseMeta {
  const s = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
  return {
    release: s(freeze?.release),
    commit: s(freeze?.commit),
    items: Array.isArray(freeze?.items) ? freeze.items.filter((i): i is string => typeof i === "string") : [],
  };
}

/** Newest-first log entries whose text mentions "release", verbatim, max MAX_RELEASE_LINES. Malformed rows are skipped. */
export function recentReleaseLines(entries: unknown): FeedEntry[] {
  if (!Array.isArray(entries)) return [];
  return entries
    .filter((e): e is FeedEntry => !!e && typeof e === "object" && typeof (e as FeedEntry).text === "string" && /release/i.test((e as FeedEntry).text))
    .map((e) => ({ ...e, ts: String(e.ts ?? "") }))
    .sort((a, b) => b.ts.localeCompare(a.ts))
    .slice(0, MAX_RELEASE_LINES);
}
