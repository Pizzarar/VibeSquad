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
  { owner, status, state, hasPromise, needsReview }:
  { owner: boolean; status: string; state: ApplyState; hasPromise: boolean; needsReview: boolean },
): ApplyControls {
  const none = { apply: false, revoke: false, review: false };
  if (!owner) return { ...none, reason: "Only the owner can apply." };
  if (status === "rejected" || status === "superseded") return { ...none, reason: `Proposal is ${status}. It cannot be applied.` };
  if (needsReview) return { ...none, review: true, reason: "Changed since you opened it. Review again." };
  if (state === "authorized") return { ...none, revoke: true, reason: "" };
  if (!hasPromise) return { ...none, reason: "No promise terms yet. Ask the lane's Brainstorm to fill them in." };
  return { ...none, apply: true, reason: state === "revoked" ? "Revoked. Apply authorizes this revision again." : "" };
}

const CAP_LABELS: Record<string, (n: number) => string> = {
  maxUnits: (n) => `${n} ${n === 1 ? "unit" : "units"}`,
  maxUsd: (n) => `up to $${n.toLocaleString("en-US")}`,
  maxTokens: (n) => `${compact(n)} tok`,
  maxMinutes: (n) => `${n} min`,
};
function compact(n: number) {
  return n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}k` : String(n);
}

/** Display-only caps from the existing promise.spendingLimit; unknown keys are ignored. */
export function capsText(promise: ApplyProposal["promise"]): string[] {
  const limit = promise?.spendingLimit;
  if (!limit || typeof limit !== "object") return [];
  return Object.keys(CAP_LABELS).flatMap((key) => {
    const value = limit[key];
    return typeof value === "number" && Number.isFinite(value) && value > 0 ? [CAP_LABELS[key](value)] : [];
  });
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
export type Hunk = { lead: string; before: string; after: string; tail: string; /** True when only whitespace changed; before/after then show each character as a visible mark. */ ws?: boolean };
/** `full*` hold the whole old and new text so the card can always show everything. */
export type FieldChange = { field: string; hunks: Hunk[]; fullBefore: string; fullAfter: string; /** True when the hunks already show both values whole, so no full-text disclosure is needed. */ complete: boolean };
const CONTEXT_WORDS = 6;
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
const isBlank = (t: string) => t.trim() === "";
/** Edge whitespace that differs between the two sides is marked, and so is any interior run other than one plain space. */
function markMixed(before: string, after: string): [string, string] {
  const lead = (t: string) => /^\s*/.exec(t)![0];
  const trail = (t: string) => /\s*$/.exec(t)![0];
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
  // lcs[i][j] = LCS length of mx[i..] and my[j..]
  const lcs: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    lcs[i][j] = mx[i] === my[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  }
  // Ops over the whole token streams: eq / del / ins, in order.
  type Op = { k: "eq" | "del" | "ins"; t: string };
  const ops: Op[] = x.slice(0, p).map((t) => ({ k: "eq" as const, t }));
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && mx[i] === my[j]) { ops.push({ k: "eq", t: mx[i] }); i++; j++; }
    else if (j < m && (i >= n || lcs[i][j + 1] >= lcs[i + 1][j])) ops.push({ k: "ins", t: my[j++] });
    else ops.push({ k: "del", t: mx[i++] });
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
    const [mb, ma] = markMixed(r.before, r.after);
    return { lead, before: mb, after: ma, tail };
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
/** Stable one-line-per-record rendering so edits to records outside the promise show up in the diff. */
function recordLines(list: unknown): string {
  if (!Array.isArray(list)) return "";
  return list.map((r) => {
    if (!r || typeof r !== "object") return String(r);
    const { updatedAt: _u, createdAt: _c, ...rest } = r as Record<string, unknown>;
    return Object.keys(rest).sort().map((k) => `${k}=${typeof rest[k] === "string" ? rest[k] : JSON.stringify(rest[k])}`).join("; ");
  }).join("\n");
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
  out.assumptions = recordLines(p.assumptions);
  out.comparisons = recordLines(p.comparisons);
  out.dissents = recordLines(p.dissents);
  out.refs = Array.isArray(p.refs) ? p.refs.join("\n") : "";
  out.other = otherRecords(p);
  return out;
}

function changeOf(field: string, before: string, after: string): FieldChange {
  const hunks = diffHunks(before, after);
  const complete = hunks.map((h) => h.lead + h.before + h.tail).join("") === before && hunks.map((h) => h.lead + h.after + h.tail).join("") === after;
  return { field, hunks, fullBefore: before, fullAfter: after, complete };
}

/** Field-level diff between the revision the owner saw and the one now on disk. */
export function revisionDiff(before: ApplyProposal, after: ApplyProposal): FieldChange[] {
  const keys = capKeys(before.promise, after.promise);
  const a = fieldsOf(before, keys);
  const b = fieldsOf(after, keys);
  return Object.keys(a).flatMap((field) => a[field] === b[field] ? [] : [changeOf(field, a[field], b[field])]);
}

/** Every term the owner is authorizing, exactly as stored, for the card to show before Apply. */
export function promiseTerms(p: ApplyProposal): { label: string; value: string }[] {
  const f = fieldsOf(p, capKeys(p.promise));
  const rows = [["Target SHA", f.target], ["Kind", f.kind], ["Direction", f.direction], ["Curiosity", f.curiosity], ["Accountable lead", f.accountableLead],
    ["Acceptance scene", f.acceptanceScene], ["Completion condition", f.completionCondition], ["Experiment", f.experiment], ["Deadline", f.deadline]];
  for (const k of capKeys(p.promise)) rows.push([`Cap ${k}`, f[`cap:${k}`]]);
  // Each correction is its own row with its revision, whole: a valid correction is never cut or dropped.
  const out = rows.filter(([, value]) => value !== "").map(([label, value]) => ({ label, value: clip(value, DIRECTION_CAP) }));
  for (const c of p.corrections ?? []) out.push({ label: `Correction r${c.revision}`, value: text(c.text) });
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
