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
export type Hunk = { lead: string; before: string; after: string; tail: string };
/** `full*` hold the whole old and new text so the card can always show everything. */
export type FieldChange = { field: string; hunks: Hunk[]; fullBefore: string; fullAfter: string };
const CONTEXT_WORDS = 6;

function tokens(text: string): string[] {
  return text.match(/\s+|\S+\s*/g) ?? [];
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

  const ctxBefore = (end: number) => {
    const words: string[] = [];
    for (let q = end - 1; q >= 0 && ops[q].k === "eq" && words.length < CONTEXT_WORDS; q--) words.unshift(ops[q].t);
    const cut = end - words.length > 0 && ops[end - words.length - 1]?.k === "eq";
    return (cut ? "…" : "") + words.join("");
  };
  const ctxAfter = (start: number) => {
    const words: string[] = [];
    for (let q = start; q < ops.length && ops[q].k === "eq" && words.length < CONTEXT_WORDS; q++) words.push(ops[q].t);
    const cut = start + words.length < ops.length && ops[start + words.length]?.k === "eq";
    return words.join("") + (cut ? "…" : "");
  };
  const hunks: Hunk[] = [];
  for (let q = 0; q < ops.length;) {
    if (ops[q].k === "eq") { q++; continue; }
    const start = q;
    let before = "", after = "";
    while (q < ops.length && ops[q].k !== "eq") { if (ops[q].k === "del") before += ops[q].t; else after += ops[q].t; q++; }
    hunks.push({ lead: ctxBefore(start), before: before.trim(), after: after.trim(), tail: ctxAfter(q) });
  }
  return hunks;
}
function fieldsOf(p: ApplyProposal): Record<string, string> {
  return {
    title: p.title ?? "",
    summary: p.summary ?? "",
    direction: promiseDirection(p.promise),
    caps: capsText(p.promise).join(" · "),
    deadline: typeof p.promise?.deadlineAt === "string" ? p.promise.deadlineAt : "",
    status: p.status ?? "",
  };
}

/** Field-level diff between the revision the owner saw and the one now on disk. */
export function revisionDiff(before: ApplyProposal, after: ApplyProposal): FieldChange[] {
  const a = fieldsOf(before);
  const b = fieldsOf(after);
  return Object.keys(a).flatMap((field) => a[field] === b[field] ? [] : [{ field, hunks: diffHunks(a[field], b[field]), fullBefore: a[field], fullAfter: b[field] }]);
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
  return !!reviewed && (reviewed.id !== proposal.id || reviewed.revision !== proposal.revision);
}

export type AuthorizeRequest =
  | { ok: true; path: string; body: { lane: string; team: string; proposalId: string; revision: number } }
  | { ok: false; error: string };

/** Build the authorize call from the server-verified item; the caller's lane is never used. */
export function buildAuthorizeRequest(item: ApplyItem, reviewed: ApplyProposal | undefined, teamId: string): AuthorizeRequest {
  if (reviewed && reviewed.id !== item.proposal.id) return { ok: false, error: "Reviewed proposal differs from the one shown. Review again." };
  const revision = (reviewed ?? item.proposal).revision;
  return { ok: true, path: "proposals/authorize", body: { lane: item.laneId, team: teamId, proposalId: item.proposal.id, revision } };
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
