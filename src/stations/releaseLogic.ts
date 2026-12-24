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
  /** When it went out, ISO; "" when nothing records it. */
  ts: string;
  etLabel: string | null;
  rawText: string;
  /** Repo path of the release record this row comes from, when there is one. */
  recordPath?: string;
  /** What people read for this version, from its record. */
  notes?: ReleaseNotesBlock[];
  /** The public release page, when the record names one. */
  pageUrl?: string | null;
}

export interface ReleaseNotesBlock {
  title: string | null;
  lines: string[];
}

/** One docs/releases/<project>-<version>.md file, as written by the Release Desk. */
export interface ReleaseRecord {
  version: string;
  path: string;
  channel: string | null;
  windows: boolean;
  /** The record names a real release page (not "_pending_") or a publish date. */
  published: boolean;
  publishedAt: string | null;
  notes: ReleaseNotesBlock[];
  pageUrl: string | null;
  /** The record's own Audit table: what was checked and the result as written, null while pending. */
  audit: { label: string; result: string | null }[];
  /** What the Signature verification section says. "yes" needs a clear pass and the installer's checksum; null = nothing written yet. */
  signed: "yes" | "failed" | "unknown" | null;
}

/** Whether a "pick the channel" question is open on Decide. "unknown" = the questions could not be read. */
export type ChannelAsk = "open" | "none" | "unknown";

export interface ReleaseCheckRow {
  id: "channel" | "freeze" | "second-model" | "signed" | `audit:${string}`;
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
const VERSION_SRC = VERSION_TOKEN_RE.source.slice(2, -2);
const OUT_SRC = "(?:published|shipped|released|went out)";
/** "0.4.0 stable published": the version is the subject. A version elsewhere in the sentence is only talked about. */
const VERSION_OUT_RE = new RegExp(`(?:^|([\\w@.-]+)?([^\\w@.-]+))${VERSION_SRC}(?: (?:stable|beta|is|was|has been))* ${OUT_SRC}\\b`, "i");
/** "Published VibeSquad v0.4.0": the words between are checked against the project's own names. */
const OUT_VERSION_RE = new RegExp(`\\b(?:published|shipped|released) ((?:[\\w@.-]+ ){0,3}?)${VERSION_SRC}(?![\\w.-])`, "i");
const RELEASE_WORDS = new Set(["release", "version", "the", "stable", "beta", "@rel"]);
const NOT_OUT_YET_RE = /\b(?:not|never|isn't|wasn't|(?:to|will|can|must|should) be|before|until|once|when)\b[^.;]*\b(?:published|shipped|released|live)\b/i;

/** "v0.4.1-beta.1" and "0.4.1 beta 1" are the same version; people read the second form. */
export function displayVersion(version: string): string {
  return version.trim().replace(/^v(?=\d)/i, "").replace(/[-.\s]*(alpha|beta|rc)[-.\s]*(\d*)$/i, (_, tag: string, n: string) => ` ${tag.toLowerCase()}${n ? ` ${n}` : ""}`);
}

/** The version inside a free-form label such as "stable 1.4.0", in display form, or null. */
export function versionIn(label?: string | null): string | null {
  const match = label?.match(VERSION_TOKEN_RE);
  return match ? displayVersion(match[1]) : null;
}

const PRE_RANK: Record<string, number> = { alpha: 0, beta: 1, rc: 2 };

/** Newest version first; a pre-release sorts below its final version. */
export function compareVersionsDesc(a: string, b: string): number {
  const parts = (v: string) => {
    const m = displayVersion(v).match(/^(\d+)\.(\d+)\.(\d+)(?: (alpha|beta|rc)(?: (\d+))?)?/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] ? PRE_RANK[m[4]] : 3, Number(m[5] ?? 0)] : [-1, 0, 0, 0, 0];
  };
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < x.length; i++) if (x[i] !== y[i]) return y[i] - x[i];
  return 0;
}

/** The version a log line says went out, or null. The log also names other projects' and tools' versions, and versions still being worked on. */
function versionOut(text: string, projectNames: readonly string[]): string | null {
  const own = (word: string) => RELEASE_WORDS.has(word.toLowerCase()) || projectNames.some((n) => n.toLowerCase() === word.toLowerCase());
  const subject = text.match(VERSION_OUT_RE);
  // "drat 0.1.0 published" is another project's; a comma, colon or dash before the version starts a new phrase.
  if (subject && (!subject[1] || subject[2].trim() || own(subject[1]))) return subject[3];
  const object = text.match(OUT_VERSION_RE);
  return object && object[1].split(" ").filter(Boolean).every(own) ? object[2] : null;
}

/** One row per log entry that plainly says a version of this project went out. Everything else is ignored. */
export function parsePublishedReleases(lines: unknown, projectNames: readonly string[] = []): PublishedReleaseRow[] {
  const out: PublishedReleaseRow[] = [];
  for (const line of (Array.isArray(lines) ? lines : []) as (FeedEntry | null)[]) {
    if (typeof line?.text !== "string" || NOT_OUT_YET_RE.test(line.text)) continue;
    const found = versionOut(line.text, projectNames);
    const version = found ? displayVersion(found) : null;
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
      ts: String(line.ts ?? ""),
      etLabel: formatReleaseEtTime(line.ts),
      rawText: line.text,
    });
  }
  return out;
}

/** Version from a record file name, or null for templates, prep notes and other projects' files. */
export function recordVersion(fileName: string, projectNames: string[]): string | null {
  const lower = fileName.toLowerCase();
  for (const name of projectNames) {
    const prefix = `${name.toLowerCase()}-`;
    if (!lower.startsWith(prefix)) continue;
    const m = lower.slice(prefix.length).match(/^(\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)(?:\.?\d+)?)?)\.md$/);
    if (m) return displayVersion(m[1]);
  }
  return null;
}

const plainText = (md: string) => md
  .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
  .replace(/\*\*|`/g, "")
  .replace(/\s+/g, " ")
  .trim();

/** Trailing "(@lane)", "(D1-D3)" or "(e8380d3)" bookkeeping on a heading; people reading the page don't need it. */
const LANE_TAIL_RE = /\s*\((?:@[^)]*|[A-Z]\d+(?:-[A-Z]?\d+)?|[0-9a-f]{7,40})\)$/;

function recordField(md: string, field: string): string | null {
  const m = md.match(new RegExp(`^(?:\\|\\s*${field}\\s*\\|\\s*(.+?)\\s*\\|\\s*|-\\s*\\*\\*${field}:\\*\\*\\s*(.+))$`, "mi"));
  const value = (m?.[1] ?? m?.[2])?.trim();
  return value && !/_?pending_?/i.test(value) ? value : null;
}

/** The text of the record's release notes section, else its change list. Markdown marks dropped, words kept. */
function recordNotes(md: string): ReleaseNotesBlock[] {
  const sections = md.split(/^## +/m).slice(1).map((part) => {
    const nl = part.indexOf("\n");
    return { title: (nl < 0 ? part : part.slice(0, nl)).trim(), body: nl < 0 ? "" : part.slice(nl + 1) };
  });
  const section = [/^release notes\b/i, /^changelog\b/i, /^changes\b/i].map((re) => sections.find((s) => re.test(s.title))).find(Boolean);
  const blocks: ReleaseNotesBlock[] = [];
  let block: ReleaseNotesBlock = { title: null, lines: [] };
  const flush = () => { if (block.title || block.lines.length) blocks.push(block); };
  for (const raw of (section?.body ?? "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^#\s/.test(line) || /^_?pending_?$/i.test(line)) continue;
    const heading = line.match(/^#{3,}\s+(.+)$/) ?? line.match(/^\*\*([^*]+)\*\*:?$/);
    if (heading) {
      flush();
      block = { title: plainText(heading[1]).replace(/:$/, "").replace(LANE_TAIL_RE, ""), lines: [] };
      continue;
    }
    const text = plainText(line.replace(/^[-*]\s+/, ""));
    if (text) block.lines.push(text);
  }
  flush();
  return blocks;
}

function recordSection(md: string, title: RegExp): string {
  const part = md.split(/^## +/m).slice(1).find((p) => title.test(p));
  const nl = part?.indexOf("\n") ?? -1;
  return part && nl >= 0 ? part.slice(nl + 1).trim() : ""; // a bare heading on the last line has no text
}
const isPending = (text: string) => !text || /_?pending_?|\{\{/i.test(text);

const SIG_FAIL_RE = /\b(?:fail(?:ed|s|ures?)?|false|errors?|aborted|invalid|malformed|mismatch(?:ed)?|rejected|corrupt(?:ed)?|bad signature)\b|\bnot valid\b|\b(?:does|did)(?: not|n't) (?:verify|match)\b/i;
/** The only words a statement may hold and still be read as a pass or as plain description. Any other word makes the record unclear. */
const SIG_WORD_RE = new RegExp(`^(?:${[
  "pass(?:ed)?|ok|valid|verified|verifies|true",
  "signatures?|sig|minisign|minisig|ed25519|base64|cryptographically|pubkey|public|key|updater|installer|windows(?:-x86_64)?|setup",
  "file|result|check|audit|b\\d+|equals?|the|an?|is|and|against|with|by|in|from",
  "s|urls|https|on|repo", // "signature(s) equal .sig; urls https on updater repo", from the audit
  "[\\w./-]*\\.(?:exe|sig|m?js|json)", // file names
  "[a-z0-9+/]{40,}={0,2}", // the signature itself, or a checksum
].join("|")})$`, "i");
const SIG_PASS_RE = /\b(?:pass(?:ed)?|ok|valid|verified|verifies)\b/i;

/** Reads the signature result one statement at a time. Only a plainly stated pass with nothing unclear next to it is a pass. */
function signatureResult(text: string): ReleaseRecord["signed"] {
  if (isPending(text)) return null;
  let pass = false, fail = false, unsure = false;
  for (const raw of plainText(text.replace(/\r?\n/g, "; ")).split(/;|\.(?=\s|$)/)) {
    const line = raw.replace(/^[\s|*-]+|[\s|]+$/g, "").replace(/\b(?:no|0|zero|without) (?:failures?|errors?|mismatch(?:es)?)\b/gi, "");
    // The Android app and Windows' own certificate are other signatures than the installer's: their pass proves nothing here.
    const other = /\b(?:apk|android|authenticode)\b/i.test(line) && !/\b(?:setup\.exe|installer|minisign)\b/i.test(line);
    if (SIG_FAIL_RE.test(line)) other ? (unsure = true) : (fail = true);
    else if (other) continue;
    // "Check the signature is valid" is a task, not a result.
    else if (/^(?:check|audit) (?!passed\b)/i.test(line) || !line.split(/[\s|:,(){}"']+/).every((w) => /^-*$/.test(w) || SIG_WORD_RE.test(w))) unsure = true;
    else if (SIG_PASS_RE.test(line)) pass = true;
  }
  if (fail) return pass ? "unknown" : "failed";
  return pass && !unsure ? "yes" : "unknown";
}

function recordSigned(md: string): ReleaseRecord["signed"] {
  const result = signatureResult(recordSection(md, /^signature verification/i));
  const hasInstaller = /setup\.exe[^\n]*[0-9a-f]{64}/i.test(recordSection(md, /^artifacts/i));
  return result === "yes" && !hasInstaller ? "unknown" : result;
}

const SIGNED_NOTE = { yes: "recorded", failed: "signature check failed", unknown: "not known" } as const;

function recordAudit(md: string): ReleaseRecord["audit"] {
  return recordSection(md, /^audit\s*$/im).split(/\r?\n/)
    .map((line) => line.trim().match(/^\|\s*([^|]+?)\s*\|\s*([^|]*?)\s*\|/))
    .filter((m): m is RegExpMatchArray => m !== null && !/^(?:check|-+|:?-+:?)$/i.test(m[1]))
    .map((m) => ({ label: plainText(m[1]), result: isPending(m[2]) ? null : plainText(m[2]) }));
}

/** Reads one release record. A record without a release page or a publish date is a draft, never "out". */
export function parseReleaseRecord(version: string, path: string, md: string): ReleaseRecord {
  const dated = md.match(/\bpublished:?\s+(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(:\d{2})?Z/i);
  const channel = recordField(md, "Channel")?.match(/^(stable|beta|alpha|rc)\b/i)?.[1].toLowerCase() ?? null;
  const page = recordField(md, "Release URL") ?? md.match(/^## Release URL\s*\n+(\S.*)$/mi)?.[1] ?? null;
  return {
    version,
    path,
    channel,
    windows: /\bsetup\.exe\b/i.test(md),
    published: Boolean(dated) || Boolean(page && /https:\/\/\S+\/releases\/tag\//i.test(page)),
    publishedAt: dated ? `${dated[1]}T${dated[2]}${dated[3] ?? ":00"}Z` : null,
    notes: recordNotes(md),
    pageUrl: page?.match(/https:\/\/github\.com\/[^\s)|>]+\/releases\/tag\/[^\s)|>]+/i)?.[0] ?? null,
    audit: recordAudit(md),
    signed: recordSigned(md),
  };
}

/** One row per version that is out, newest version first. Records win over log lines; the next version never counts as out without a date. */
export function releasesOut(records: ReleaseRecord[], logged: PublishedReleaseRow[], nextLabel?: string | null): PublishedReleaseRow[] {
  const next = versionIn(nextLabel);
  const rows = new Map<string, PublishedReleaseRow>();
  // Oldest line last: the first time the log called a version out is when it went out.
  for (const row of [...logged].sort((a, b) => b.ts.localeCompare(a.ts))) rows.set(row.version, row);
  for (const record of records) {
    if (!record.published || (record.version === next && !record.publishedAt)) continue;
    const seen = rows.get(record.version);
    const ts = record.publishedAt ?? seen?.ts ?? "";
    rows.set(record.version, {
      version: record.version,
      detail: [record.channel, record.windows ? "Windows" : null].filter(Boolean).join(", ") || seen?.detail || null,
      ts,
      etLabel: formatReleaseEtTime(ts),
      rawText: record.notes.map((n) => n.title).filter(Boolean).join("; ") || seen?.rawText || "",
      recordPath: record.path,
      notes: record.notes,
      pageUrl: record.pageUrl,
    });
  }
  return [...rows.values()].sort((a, b) => compareVersionsDesc(a.version, b.version));
}

/** The record holding the next version's notes: the frozen version's, else the newest draft above what is out. */
export function nextReleaseRecord(records: ReleaseRecord[], out: PublishedReleaseRow[], nextLabel?: string | null): ReleaseRecord | null {
  const next = versionIn(nextLabel);
  const isOut = (version: string) => out.some((row) => row.version === version);
  if (next) return isOut(next) ? null : records.find((r) => r.version === next) ?? null;
  return [...records].sort((a, b) => compareVersionsDesc(a.version, b.version))
    .find((r) => !isOut(r.version) && (!out[0] || compareVersionsDesc(r.version, out[0].version) < 0)) ?? null;
}

/** The newest open question on this project that asks which channel a release goes to. */
export function findChannelAsk<T extends { squad: string; ask: string; decides?: string; ts: number }>(items: readonly T[], projectId: string): T | null {
  return items
    .filter((item) => item.squad?.toLowerCase() === projectId.toLowerCase()
      && /\bchannel\b/i.test(item.ask) && /\b(?:releases?|version|beta|stable|ship)\b/i.test(`${item.ask} ${item.decides ?? ""}`))
    .sort((a, b) => b.ts - a.ts)[0] ?? null;
}

/** Reports made after the latest version went out. Without a known date nothing is filtered. */
export function reportsSince<T extends { createdAt: string }>(hits: T[], ts?: string | null): T[] {
  const from = Date.parse(ts ?? "");
  return Number.isFinite(from) ? hits.filter((hit) => Date.parse(hit.createdAt) >= from) : hits;
}

/** Honest checklist: a row is only marked done when the scope freeze or the next version's release record says so. */
export function releaseCheckRows(meta: ReleaseMeta, channelAsk: ChannelAsk = "unknown", next: ReleaseRecord | null = null): ReleaseCheckRow[] {
  const frozen = Boolean(meta.commit);
  const channel = channelAsk !== "open" && next?.channel ? next.channel : null;
  return [
    channel
      ? { id: "channel", label: "You pick a channel", state: "recorded", note: channel }
      : { id: "channel", label: "You pick a channel", state: channelAsk === "open" ? "owner" : "pending", note: channelAsk === "open" ? "your call" : channelAsk === "none" ? "not asked yet" : "not known" },
    { id: "freeze", label: "Release scope frozen", state: frozen ? "recorded" : "pending", note: frozen ? "recorded" : "not frozen" },
    { id: "second-model", label: "Every change checked by a second model", state: "pending", note: "not recorded" },
    ...(next?.audit ?? []).map((a): ReleaseCheckRow => ({ id: `audit:${a.label}`, label: a.label, state: a.result && /^(?:pass(?:ed)?|ok|clean|green)\b/i.test(a.result) ? "recorded" : "pending", note: a.result ?? "not run yet" })),
    { id: "signed", label: "Installer built and signed", state: next?.signed === "yes" ? "recorded" : "pending", note: next?.signed ? SIGNED_NOTE[next.signed] : "Release Desk does this" },
  ];
}

export interface FinishedItem { key: string; name: string; landedAt: number }

/** Finished features since the last version went out, newest first. Without that date nothing is claimed about "since". */
export function finishedSince(items: readonly FinishedItem[], ts?: string | null): FinishedItem[] {
  const from = Date.parse(ts ?? "");
  const seen = new Set<string>();
  return [...items]
    .filter((i) => i.name && Number.isFinite(i.landedAt) && (!Number.isFinite(from) || i.landedAt >= from))
    .sort((a, b) => b.landedAt - a.landedAt)
    .filter((i) => { const k = i.name.toLowerCase(); return seen.has(k) ? false : (seen.add(k), true); });
}

export type RequestChannel = "beta" | "stable";

/** The message drafted for the Overlord. It asks for a handoff; the owner still has to press Send. */
export function releaseRequestDraft(project: string, channel: RequestChannel, meta: ReleaseMeta, checks: readonly ReleaseCheckRow[]): string {
  const open = checks.filter((c) => c.state !== "recorded" && c.id !== "channel").map((c) => c.label.toLowerCase());
  return [
    `Please hand this to the Release Desk: release ${project} on the ${channel} channel.`,
    meta.commit ? `Scope: ${meta.release ? `${meta.release}, ` : ""}frozen at ${meta.commit}.` : "Scope: not frozen yet. The Release Desk picks the build and tells me what is in it.",
    open.length ? `Still open: ${open.join("; ")}.` : "",
    "Only the Release Desk builds, signs and publishes.",
  ].filter(Boolean).join("\n");
}
