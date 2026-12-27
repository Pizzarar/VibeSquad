// Pure logic for ProposalApplyCard. Kept free of React and fetch so the 8s Undo window,
// control visibility and stale-revision diff are testable with fake timers and fixtures.

export const APPLY_DELAY_MS = 8000;

export type ApplyState = "authorized" | "stale" | "revoked" | "none";
export type ApplyProposal = {
  id: string;
  title: string;
  summary?: string;
  status: string;
  revision: number;
  promise?: Record<string, unknown> & { kind?: string; spendingLimit?: Record<string, number>; deadlineAt?: string };
  buildAuthorization?: { revision: number };
  targetSha?: string;
  corrections?: { type?: string; revision: number; text: string; ts?: string }[];
  assumptions?: Record<string, unknown>[];
  comparisons?: Record<string, unknown>[];
  dissents?: Record<string, unknown>[];
  refs?: string[];
  [extra: string]: unknown;
};
export type ApplyItem = { laneId: string; proposal: ApplyProposal; authorizationState: ApplyState };

export type ApplyControls = { apply: boolean; revoke: boolean; review: boolean; reason: string };

/** Which buttons may show. Non-owners and closed proposals get none; Apply needs a promise. */
export function applyControls(
  { owner, status, state, hasPromise, needsReview, readOnly = false, plain = false }:
  { owner: boolean; status: string; state: ApplyState; hasPromise: boolean; needsReview: boolean; /** True when the viewer's device is read-only (vs a non-owner role). */ readOnly?: boolean; /** Wording of `reason` only. */ plain?: boolean },
): ApplyControls {
  const none = { apply: false, revoke: false, review: false };
  if (!owner) {
    return {
      ...none,
      reason: readOnly
        ? "This device is read-only."
        : plain ? "Only the owner can say yes to this." : "Only the owner can apply.",
    };
  }
  if (status === "rejected" || status === "superseded") return { ...none, reason: plain ? "There is nothing to approve here any more." : `Proposal is ${status}. It cannot be applied.` };
  if (needsReview) return { ...none, review: true, reason: plain ? "You can go ahead once you have read the changes." : "Changed since you opened it. Review again." };
  if (state === "authorized") return { ...none, revoke: true, reason: "" };
  if (!hasPromise) return { ...none, reason: plain ? "It does not say yet what will be done, so there is nothing to approve." : "No promise terms yet. Ask the lane's Brainstorm to fill them in." };
  const revoked = plain ? "You can still go ahead with it as it is now." : "Revoked. Apply authorizes this revision again.";
  return { ...none, apply: true, reason: state === "revoked" ? revoked : "" };
}

/** Explanation shown when turning read-only cancels an in-progress slide-to-confirm or pre-send countdown. */
export function readOnlyCancelReason(
  state: ApplyState,
  opts: { plainWords: boolean; revision?: number; authorizedRevision?: number },
): string {
  const { plainWords, revision, authorizedRevision } = opts;
  if (state === "authorized") {
    return plainWords
      ? "Read-only turned on. This change was already approved."
      : "Read-only turned on. This revision was already authorized.";
  }
  if (state === "stale") {
    if (plainWords) {
      return "Read-only turned on. This change was not approved; the earlier approval covers only the previous version.";
    }
    return authorizedRevision !== undefined && authorizedRevision !== revision
      ? `Read-only turned on. This revision was not approved; r${authorizedRevision} is still authorized.`
      : "Read-only turned on. This revision was not approved; an earlier version is still authorized.";
  }
  if (state === "revoked") {
    return plainWords
      ? "Read-only turned on. The earlier approval was taken back; this change was not approved."
      : "Read-only turned on. Authorization was revoked; nothing is authorized.";
  }
  return "Read-only turned on. Nothing was approved.";
}

/** Where the proposal stands, in everyday words. An unfamiliar status is shown as stored rather than hidden. */
export function plainStateLabel(status: string, state: ApplyState): string {
  const where = { authorized: "Approved ✓", stale: "Approved, but it has changed since", revoked: "Approval taken back", none: "Not approved yet" }[state] ?? "Not approved yet";
  if (status === "open") return where;
  const closed = status === "rejected" ? "Turned down" : status === "superseded" ? "Replaced by a newer proposal" : status;
  return state === "none" ? closed : `${closed} · ${where}`;
}

const CAP_LABELS: Record<string, (n: number) => string> = {
  maxUnits: (n) => `${n} ${n === 1 ? "unit" : "units"}`,
  maxUsd: (n) => `up to $${n.toLocaleString("en-US", { maximumFractionDigits: 20 })}`,
  maxTokens: (n) => `${compact(n)} tok`,
  maxMinutes: (n) => `${n} min`,
};
const PLAIN_CAP_LABELS: Record<string, (n: number) => string> = {
  ...CAP_LABELS,
  maxUnits: (n) => `${n} ${n === 1 ? "piece" : "pieces"} of work`,
  maxTokens: (n) => `${compact(n)} tokens`,
  maxMinutes: (n) => `${n} ${n === 1 ? "minute" : "minutes"}`,
};
function compact(n: number) {
  if (n >= 1e6 && n % 1e5 === 0) return `${+(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3 && n % 100 === 0) return `${+(n / 1e3).toFixed(1)}k`;
  return n.toLocaleString("en-US", { maximumFractionDigits: 20 });
}

const isShownInCapsText = (limit: Record<string, number> | undefined, key: string): boolean => {
  if (!(key in CAP_LABELS) || !limit || typeof limit !== "object") return false;
  const value = limit[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0;
};

/** Display-only caps from the existing promise.spendingLimit; unknown keys are ignored. */
export function capsText(promise: ApplyProposal["promise"], plain = false): string[] {
  const labels = plain ? PLAIN_CAP_LABELS : CAP_LABELS;
  const limit = promise?.spendingLimit;
  if (!limit || typeof limit !== "object") return [];
  return Object.keys(labels).flatMap((key) =>
    isShownInCapsText(limit, key) ? [labels[key](limit[key])] : [],
  );
}

export const DISPLAY_CAP = 240;
/** Display cap for free text so a long promise cannot blow up the card. */
export function clip(text: unknown, max = DISPLAY_CAP): string {
  const value = typeof text === "string" ? text : "";
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** Directions carry authorization constraints, so they render whole; only a pathological length is cut (and then Apply is held). */
export const DIRECTION_CAP = 4000;
function rawDirection(promise: ApplyProposal["promise"]): string {
  if (!promise) return "";
  const text = promise.kind === "explore" ? promise.curiosity : promise.direction;
  return typeof text === "string" ? text : "";
}
export function promiseDirection(promise: ApplyProposal["promise"]): string {
  return clip(rawDirection(promise), DIRECTION_CAP);
}
export function directionTruncated(promise: ApplyProposal["promise"]): boolean {
  return rawDirection(promise).length > DIRECTION_CAP;
}

/**
 * One changed region. `before`/`after` are the changed words in full (never clipped, they can carry
 * authorization terms); only the unchanged `lead`/`tail` context is capped (ellipsised when cut).
 */
export type Hunk = { /** Record and field this hunk belongs to, e.g. "cmp-1 proposed". */ label?: string; lead: string; before: string; after: string; tail: string; /** True when only whitespace changed; before/after then show each character as a visible mark. */ ws?: boolean };
/** `full*` hold the whole old and new text so the card can always show everything. */
export type FieldChange = { field: string; hunks: Hunk[]; fullBefore: string; fullAfter: string; /** True when the hunks already show both values whole, so no full-text disclosure is needed. */ complete: boolean };
const CONTEXT_WORDS = 6;
/** Max LCS table cells per field diff (about 1 MB); larger middles fall back to one whole-text replacement. */
const LCS_CELLS = 250_000;
/** Unchanged gaps up to this many tokens (words and spaces) are shown once, split between the two neighbouring hunks. */
const GAP_MERGE = 2 * CONTEXT_WORDS + 2;

function tokens(text: string): string[] {
  return text.match(/\s+|\S+/g) ?? [];
}

/** Whitespace shown as distinct, labelled marks so a space, a double space, a tab and U+00A0 never look alike. */
export function visibleWhitespace(text: string): string {
  return text.replace(/\s/gu, (c) => c === " " ? "␠" : c === "\t" ? "⇥" : c === "\n" ? "↵" : c === "\r" ? "⏎"
    : `⟦U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟧`);
}
/** Zero-width, bidi and other format/control characters that render as nothing: shown as labelled marks so a changed path never looks unchanged. */
const INVISIBLE = /[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\u180E\u034F\u115F\u1160\u3164\uFFA0]/gu;
const HAS_INVISIBLE = new RegExp(INVISIBLE.source, "u");
const hex = (c: string) => `⟦U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟧`;
// U+FEFF is both default-ignorable and JS whitespace: it is always labelled, ordinary whitespace is left as is.
const labelRaw = (t: string) => t.replace(INVISIBLE, (c) => c !== "\uFEFF" && /\s/u.test(c) ? c : hex(c));
/** Every literal "⟦", "⟧" and "\" is backslash-escaped, so a generated "⟦U+XXXX⟧" mark can never be produced by user text. */
const escapeLiteral = (t: string) => t.replace(/[\\⟦⟧]/g, "\\$&");
export const labelInvisible = (t: string) => labelRaw(escapeLiteral(t));
const isBlank = (t: string) => t.trim() === "";
/** Edge whitespace that differs between the two sides is marked, and so is any interior run other than one plain space. */
function markMixed(before: string, after: string): [string, string] {
  const lead = (t: string) => /^\s*/.exec(t)![0];
  // Scanned from the end: an unanchored /\s*$/ retries a long interior whitespace run from every offset (quadratic).
  const trail = (t: string) => { let i = t.length; while (i > 0 && /\s/u.test(t[i - 1])) i--; return t.slice(i); };
  const interior = (t: string) => t.replace(/\s+/g, (run) => run === " " ? run : visibleWhitespace(run));
  const mark = (t: string, l: boolean, r: boolean) => {
    const a = lead(t), b = trail(t);
    const mid = t.slice(a.length, t.length - b.length);
    return (l ? visibleWhitespace(a) : interior(a)) + interior(mid) + (r ? visibleWhitespace(b) : interior(b));
  };
  const lDiff = lead(before) !== lead(after), rDiff = trail(before) !== trail(after);
  return [mark(before, lDiff, rDiff), mark(after, lDiff, rDiff)];
}

/** Word-level diff: common prefix/suffix are trimmed, the middle is an LCS, and each run of edits is its own hunk. */
export function diffHunks(a: string, b: string): Hunk[] {
  const x = tokens(a);
  const y = tokens(b);
  let p = 0;
  while (p < x.length && p < y.length && x[p] === y[p]) p++;
  let s = 0;
  while (s < x.length - p && s < y.length - p && x[x.length - 1 - s] === y[y.length - 1 - s]) s++;
  const mx = x.slice(p, x.length - s);
  const my = y.slice(p, y.length - s);
  const n = mx.length, m = my.length;
  type Op = { k: "eq" | "del" | "ins"; t: string };
  const ops: Op[] = x.slice(0, p).map((t) => ({ k: "eq" as const, t }));
  if ((n + 1) * (m + 1) > LCS_CELLS) {
    // Too large to align word by word: the whole differing middle is one replaced region, shown in full.
    if (n) ops.push({ k: "del", t: mx.join("") });
    if (m) ops.push({ k: "ins", t: my.join("") });
  } else {
    // lcs[i * w + j] = LCS length of mx[i..] and my[j..]; one bounded allocation.
    const w = m + 1;
    const lcs = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
      lcs[i * w + j] = mx[i] === my[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
    }
    let i = 0, j = 0;
    while (i < n || j < m) {
      if (i < n && j < m && mx[i] === my[j]) { ops.push({ k: "eq", t: mx[i] }); i++; j++; }
      else if (j < m && (i >= n || lcs[i * w + j + 1] >= lcs[(i + 1) * w + j])) ops.push({ k: "ins", t: my[j++] });
      else ops.push({ k: "del", t: mx[i++] });
    }
  }
  for (const t of x.slice(x.length - s)) ops.push({ k: "eq", t });

  const ctxBefore = (end: number, max: number, floor: number, split = false) => {
    const words: string[] = [];
    for (let q = end - 1; q >= floor && ops[q].k === "eq" && words.length < max; q--) words.unshift(ops[q].t);
    const cut = !split && end - words.length > floor && ops[end - words.length - 1]?.k === "eq";
    return (cut ? "…" : "") + words.join("");
  };
  const ctxAfter = (start: number, max: number, ceil: number, split = false) => {
    const words: string[] = [];
    for (let q = start; q < ceil && ops[q].k === "eq" && words.length < max; q++) words.push(ops[q].t);
    const cut = !split && start + words.length < ceil && ops[start + words.length]?.k === "eq";
    return words.join("") + (cut ? "…" : "");
  };
  // First find each edit region, then split the unchanged gap between neighbours so context is never repeated.
  const regions: { start: number; end: number; before: string; after: string }[] = [];
  for (let q = 0; q < ops.length;) {
    if (ops[q].k === "eq") { q++; continue; }
    const start = q;
    let before = "", after = "";
    for (;;) {
      while (q < ops.length && ops[q].k !== "eq") { if (ops[q].k === "del") before += ops[q].t; else after += ops[q].t; q++; }
      // A lone shared space between two edits belongs to one replaced phrase, not a boundary.
      if (q + 1 < ops.length && ops[q].k === "eq" && isBlank(ops[q].t) && ops[q + 1].k !== "eq") { before += ops[q].t; after += ops[q].t; q++; continue; }
      break;
    }
    regions.push({ start, end: q, before, after });
  }
  const hunks: Hunk[] = regions.map((r, idx) => {
    const prevEnd = idx > 0 ? regions[idx - 1].end : 0;
    const nextStart = idx + 1 < regions.length ? regions[idx + 1].start : ops.length;
    const gapBefore = r.start - prevEnd, gapAfter = nextStart - r.end;
    // A gap short enough for both sides' context is shown once: the earlier hunk takes the first half, the later one the rest.
    const lead = idx > 0 && gapBefore <= GAP_MERGE ? ctxBefore(r.start, Math.floor(gapBefore / 2), prevEnd, true) : ctxBefore(r.start, CONTEXT_WORDS, prevEnd);
    const tail = idx + 1 < regions.length && gapAfter <= GAP_MERGE ? ctxAfter(r.end, Math.ceil(gapAfter / 2), nextStart, true) : ctxAfter(r.end, CONTEXT_WORDS, nextStart);
    if (isBlank(r.before) && isBlank(r.after)) return { lead, before: visibleWhitespace(r.before), after: visibleWhitespace(r.after), tail, ws: true };
    const [mb, ma] = markMixed(escapeLiteral(r.before), escapeLiteral(r.after));
    return { lead, before: labelRaw(mb), after: labelRaw(ma), tail };
  });
  return hunks;
}

const text = (v: unknown) => typeof v === "string" ? v : "";
const KIND_FIELDS = ["direction", "curiosity", "accountableLead", "acceptanceScene", "completionCondition", "experiment"] as const;
const CAP_KEYS = ["maxUnits", "maxUsd", "maxTokens", "maxMinutes"];
const capKeys = (...ps: ApplyProposal["promise"][]) => [...new Set([...CAP_KEYS, ...ps.flatMap((p) => Object.keys(p?.spendingLimit ?? {}))])];
/** Exact stored cap value, never the rounded display form. */
const capRaw = (p: ApplyProposal["promise"], key: string) => {
  const v = p?.spendingLimit?.[key];
  return typeof v === "number" ? String(v) : "";
};
export const correctionsText = (p: ApplyProposal) => (p.corrections ?? []).map((c) => `r${c.revision}: ${text(c.text)}`).join("\n");

const KNOWN_KEYS = new Set(["id", "title", "summary", "status", "revision", "promise", "buildAuthorization", "targetSha", "corrections",
  "assumptions", "comparisons", "dissents", "refs", "createdAt", "updatedAt"]);
const LIST_FIELDS = ["assumptions", "comparisons", "dissents"] as const;
const isList = (f: string) => (LIST_FIELDS as readonly string[]).includes(f);
type RecordFields = Map<string, string>;
/** Records keyed by id (or position when there is none), each field's value kept apart so no two edits can serialize alike. */
function recordMap(list: unknown): Map<string, RecordFields> {
  const out = new Map<string, RecordFields>();
  if (!Array.isArray(list)) return out;
  list.forEach((r, i) => {
    const base = r && typeof r === "object" && typeof (r as Record<string, unknown>).id === "string" ? String((r as Record<string, unknown>).id) : `#${i + 1}`;
    let key = base;
    for (let n = 2; out.has(key); n++) key = `${base}~${n}`;
    const fields: RecordFields = new Map();
    if (!r || typeof r !== "object") fields.set("value", String(r));
    else for (const [k, v] of Object.entries(r as Record<string, unknown>)) {
      if (k === "updatedAt" || k === "createdAt" || v === undefined) continue;
      fields.set(k, typeof v === "string" ? v : JSON.stringify(v));
    }
    out.set(key, fields);
  });
  return out;
}
function otherRecords(p: ApplyProposal): string {
  return Object.keys(p).filter((k) => !KNOWN_KEYS.has(k) && p[k] !== undefined).sort().map((k) => `${k}: ${JSON.stringify(p[k])}`).join("\n");
}

/** Typed projection of the whole stored proposal terms; every field is compared raw. */
function fieldsOf(p: ApplyProposal, keys: string[]): Record<string, string> {
  const promise = p.promise;
  const out: Record<string, string> = {
    title: p.title ?? "",
    summary: p.summary ?? "",
    status: p.status ?? "",
    target: p.targetSha ?? "",
    kind: text(promise?.kind),
  };
  for (const f of KIND_FIELDS) out[f] = text(promise?.[f]);
  for (const k of keys) out[`cap:${k}`] = capRaw(promise, k);
  out.deadline = text(promise?.deadlineAt);
  out.corrections = correctionsText(p);
  out.refs = Array.isArray(p.refs) ? p.refs.join("\n") : "";
  out.other = otherRecords(p);
  return out;
}

type Entry = { label?: string; before: string; after: string };
function entryHunks(e: Entry): { hunks: Hunk[]; complete: boolean } {
  const hunks = diffHunks(e.before, e.after).map((h) => (e.label ? { ...h, label: e.label } : h));
  const whole = hunks.map((h) => h.lead + h.before + h.tail).join("") === e.before && hunks.map((h) => h.lead + h.after + h.tail).join("") === e.after;
  return { hunks, complete: whole && !HAS_INVISIBLE.test(e.before + e.after) && escapeLiteral(e.before + e.after) === e.before + e.after };
}

function changeOf(field: string, entries: Entry[]): FieldChange {
  const parts = entries.map(entryHunks);
  const line = (e: Entry, v: string) => (e.label ? `${e.label}: ${JSON.stringify(v)}` : v);
  const side = (pick: (e: Entry) => string) => labelInvisible(entries.map((e) => line(e, pick(e))).join("\n"));
  return { field, hunks: parts.flatMap((q) => q.hunks), fullBefore: side((e) => e.before), fullAfter: side((e) => e.after), complete: parts.every((q) => q.complete) };
}

/** Per record, per field changes for a list of stored records; unchanged records cost one string compare per field. */
function listEntries(before: unknown, after: unknown): Entry[] {
  const a = recordMap(before), b = recordMap(after);
  const keys = [...new Set([...a.keys(), ...b.keys()])];
  const out: Entry[] = [];
  for (const key of keys) {
    const x = a.get(key), y = b.get(key);
    if (!x || !y) out.push({ label: `${key} (record)`, before: x ? "present" : "absent", after: y ? "present" : "absent" });
    for (const f of [...new Set([...(x?.keys() ?? []), ...(y?.keys() ?? [])])].sort()) {
      const bv = x?.get(f), av = y?.get(f);
      // A field added or removed on a record that exists on both sides is a change even when its value is "".
      if (x && y && (bv === undefined) !== (av === undefined)) out.push({ label: `${key} ${f} (field)`, before: bv === undefined ? "absent" : "present", after: av === undefined ? "absent" : "present" });
      if ((bv ?? "") !== (av ?? "")) out.push({ label: `${key} ${f}`, before: bv ?? "", after: av ?? "" });
    }
  }
  return out;
}

/** Field-level diff between the revision the owner saw and the one now on disk. */
export function revisionDiff(before: ApplyProposal, after: ApplyProposal): FieldChange[] {
  const keys = capKeys(before.promise, after.promise);
  const a = fieldsOf(before, keys);
  const b = fieldsOf(after, keys);
  const scalar = Object.keys(a).flatMap((field) => a[field] === b[field] ? [] : [changeOf(field, [{ before: a[field], after: b[field] }])]);
  const lists = LIST_FIELDS.flatMap((f) => {
    const entries = listEntries(before[f], after[f]);
    return entries.length ? [changeOf(f, entries)] : [];
  });
  // Keep the stored field order: lists sit between corrections and refs.
  const order = ["corrections", "assumptions", "comparisons", "dissents", "refs", "other"];
  const all = [...scalar, ...lists];
  const rank = (f: string) => { const i = order.indexOf(f); return i < 0 ? -1 : i; };
  return all.sort((p, q) => rank(p.field) - rank(q.field));
}

/** Every term the owner is authorizing, exactly as stored, for the card to show before Apply. */
export function promiseTerms(p: ApplyProposal): { label: string; value: string }[] {
  const f = fieldsOf(p, capKeys(p.promise));
  const rows = [["Target SHA", f.target], ["Kind", f.kind], ["Direction", f.direction], ["Curiosity", f.curiosity], ["Accountable lead", f.accountableLead],
    ["Acceptance scene", f.acceptanceScene], ["Completion condition", f.completionCondition], ["Experiment", f.experiment], ["Deadline", f.deadline]];
  for (const k of capKeys(p.promise)) {
    if (!isShownInCapsText(p.promise?.spendingLimit, k)) rows.push([`Cap ${k}`, f[`cap:${k}`]]);
  }
  // Each correction is its own row with its revision, whole: a valid correction is never cut or dropped.
  const out = rows.filter(([, value]) => value !== "").map(([label, value]) => ({ label, value: clip(value, DIRECTION_CAP) }));
  for (const c of p.corrections ?? []) out.push({ label: `Correction r${c.revision}`, value: text(c.text) });
  return out;
}

const PLAIN_CAP_NAMES: Record<string, string> = { maxUnits: "pieces of work", maxUsd: "dollars", maxTokens: "tokens", maxMinutes: "minutes" };
export const plainCapLabel = (key: string) => `Limit: ${PLAIN_CAP_NAMES[key] ?? key}`;
const PLAIN_KINDS: Record<string, string> = { deliver: "Build it", explore: "Try it out" };
/** Eastern time for a full timestamp; anything else (a bare date, free text) stays as stored. */
function plainDeadline(value: string): string {
  const at = /T.*(Z|[+-]\d\d:?\d\d)$/.test(value) ? new Date(value) : undefined;
  if (!at || Number.isNaN(at.getTime())) return value;
  return `${at.toLocaleString("en-US", { timeZone: "America/New_York", year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })} ET`;
}

/**
 * The same terms as promiseTerms under everyday labels. The only row left out is the direction (or curiosity)
 * whose text is exactly what the card already shows as its direction.
 */
export function plainPromiseTerms(p: ApplyProposal): { label: string; value: string }[] {
  const f = fieldsOf(p, capKeys(p.promise));
  const shown = promiseDirection(p.promise);
  const rows = [["What will be done", f.direction], ["What to find out", f.curiosity]].filter(([, value]) => clip(value, DIRECTION_CAP) !== shown);
  rows.push(["Type", Object.hasOwn(PLAIN_KINDS, f.kind) ? PLAIN_KINDS[f.kind] : f.kind], ["What to try", f.experiment], ["What you should see", f.acceptanceScene],
    ["Done when", f.completionCondition], ["Who answers for it", f.accountableLead], ["Deadline", plainDeadline(f.deadline)], ["Exact code version", f.target]);
  for (const k of capKeys(p.promise)) {
    if (!isShownInCapsText(p.promise?.spendingLimit, k)) rows.push([plainCapLabel(k), f[`cap:${k}`]]);
  }
  const out = rows.filter(([, value]) => value !== "").map(([label, value]) => ({ label, value: clip(value, DIRECTION_CAP) }));
  const corrections = p.corrections ?? [];
  corrections.forEach((c, i) => out.push({ label: corrections.length > 1 ? `Correction ${i + 1}` : "Correction", value: text(c.text) }));
  return out;
}

type Timers = {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (id: unknown) => void;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (id: unknown) => void;
  now: () => number;
};
const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (id) => clearTimeout(id as never),
  setInterval: (fn, ms) => setInterval(fn, ms), clearInterval: (id) => clearInterval(id as never),
  now: () => Date.now(),
};

/**
 * Client-side pre-send buffer. `send` runs once, only after delayMs with no undo()/dispose().
 * Undo, unmount or a second start() never sends. There is no retry: a failed send is reported
 * through onDone and the owner has to start a fresh window.
 */
export function createApplyWindow(opts: {
  send: () => Promise<void>;
  onTick?: (remainingSec: number) => void;
  onDone?: (result: { ok: true } | { ok: false; error: string }) => void;
  delayMs?: number;
  timers?: Timers;
}) {
  const { send, onTick, onDone, delayMs = APPLY_DELAY_MS, timers = realTimers } = opts;
  let timer: unknown;
  let tick: unknown;
  let active = false;
  const clear = () => {
    if (timer !== undefined) timers.clearTimeout(timer);
    if (tick !== undefined) timers.clearInterval(tick);
    timer = tick = undefined;
    active = false;
  };
  return {
    get active() { return active; },
    start() {
      if (active) return false;
      active = true;
      const deadline = timers.now() + delayMs;
      onTick?.(Math.ceil(delayMs / 1000));
      tick = timers.setInterval(() => onTick?.(Math.max(1, Math.ceil((deadline - timers.now()) / 1000))), 250);
      timer = timers.setTimeout(() => {
        clear();
        send().then(() => onDone?.({ ok: true }), (e: Error) => onDone?.({ ok: false, error: e?.message ?? "Request failed" }));
      }, delayMs);
      return true;
    },
    undo() { const was = active; clear(); return was; },
    dispose() { clear(); },
  };
}

/** True when the owner's reviewed snapshot no longer matches what is on screen (other revision or other proposal). */
export function isStaleReview(reviewed: ApplyProposal | undefined, proposal: ApplyProposal): boolean {
  return !!reviewed && (reviewed.id !== proposal.id || reviewed.revision !== proposal.revision || (reviewed.targetSha ?? "") !== (proposal.targetSha ?? ""));
}

export type AuthorizeRequest =
  | { ok: true; path: string; body: { lane: string; team: string; proposalId: string; revision: number; targetSha?: string } }
  | { ok: false; error: string };

/** Build the authorize call from the server-verified item; the caller's lane is never used. */
export function buildAuthorizeRequest(item: ApplyItem, reviewed: ApplyProposal | undefined, teamId: string): AuthorizeRequest {
  if (reviewed && reviewed.id !== item.proposal.id) return { ok: false, error: "Reviewed proposal differs from the one shown. Review again." };
  const { revision, targetSha } = reviewed ?? item.proposal;
  // Same pair the Proposals view sends: a bound proposal rejects a request without its SHA.
  return { ok: true, path: "proposals/authorize", body: { lane: item.laneId, team: teamId, proposalId: item.proposal.id, revision, ...(targetSha && { targetSha }) } };
}

export function buildRevokeRequest(item: ApplyItem, teamId: string) {
  return { path: "proposals/revoke-authorization", body: { lane: item.laneId, team: teamId, proposalId: item.proposal.id } };
}

export function laneMismatchNote(callerLane: string | undefined, item: ApplyItem): string {
  return callerLane && callerLane !== item.laneId ? `Opened from lane ${callerLane}; this proposal belongs to ${item.laneId}.` : "";
}

/** Latest-wins guard: only the most recently started request may update state. */
export function createLatest() {
  let current = 0;
  return {
    begin(): () => boolean { const mine = ++current; return () => mine === current; },
    invalidate() { current++; },
  };
}
