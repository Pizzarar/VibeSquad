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
  at: string | null;
  items: string[];
}

export interface PublishedReleaseRow {
  version: string;
  detail: string | null;
  ts: string;
  etLabel: string | null;
  rawText: string;
}

export interface ReleaseCheckRow {
  id: "channel" | "freeze" | "second-model" | "signed";
  label: string;
  state: "owner" | "recorded" | "pending";
  note: string;
}

const ET_FORMAT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

export function formatReleaseEtTime(ts?: string | null): string | null {
  if (!ts || typeof ts !== "string") return null;
  const parsed = Date.parse(ts);
  if (!Number.isFinite(parsed)) return null;
  return `${ET_FORMAT.format(parsed)} ET`;
}

export function releaseMeta(freeze?: ReleaseFreezeInput | null): ReleaseMeta {
  const s = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
  return {
    release: s(freeze?.release),
    commit: s(freeze?.commit),
    at: s(freeze?.at),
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

const VERSION_TOKEN_RE = /\bv?(\d+\.\d+\.\d+(?:[-.\s]?(?:beta|alpha|rc)[-.\s]?\d*)?)\b/i;
const PUBLISHED_HINT_RE = /\b(?:published|shipped|released|live)\b/i;

/** Extract verbatim rows from real log entries that explicitly mention a published/shipped release. */
export function parsePublishedReleases(lines: FeedEntry[]): PublishedReleaseRow[] {
  const out: PublishedReleaseRow[] = [];
  for (const line of lines) {
    if (!line?.text || !PUBLISHED_HINT_RE.test(line.text)) continue;
    const match = line.text.match(VERSION_TOKEN_RE);
    const version = match ? match[1].replace(/\s+/g, " ").trim() : null;
    if (!version) continue;
    const details: string[] = [];
    if (/\bbeta\b/i.test(line.text) && !/\bbeta\b/i.test(version)) details.push("beta");
    else if (/\balpha\b/i.test(line.text) && !/\balpha\b/i.test(version)) details.push("alpha");
    else if (/\brc\b/i.test(line.text) && !/\brc\b/i.test(version)) details.push("rc");
    else if (/\bstable\b/i.test(line.text)) details.push("stable");
    if (/\bwindows\b/i.test(line.text)) details.push("Windows");
    else if (/\bmacos\b/i.test(line.text)) details.push("macOS");
    else if (/\blinux\b/i.test(line.text)) details.push("Linux");
    out.push({
      version,
      detail: details.length ? details.join(", ") : null,
      ts: line.ts,
      etLabel: formatReleaseEtTime(line.ts),
      rawText: line.text,
    });
  }
  return out;
}

/** Honest checklist: never marks a check complete or ready without a recorded signal. */
export function releaseCheckRows(meta: ReleaseMeta): ReleaseCheckRow[] {
  const frozen = Boolean(meta.commit);
  return [
    { id: "channel", label: "You pick a channel", state: "owner", note: "your call" },
    { id: "freeze", label: "Release scope frozen", state: frozen ? "recorded" : "pending", note: frozen ? "recorded" : "not frozen" },
    { id: "second-model", label: "Every change checked by a second model", state: "pending", note: "not recorded" },
    { id: "signed", label: "Installer built and signed", state: "pending", note: "Release Desk" },
  ];
}
