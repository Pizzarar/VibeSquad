// Shared answer state for owner decisions (R9, idea-3424). No UI imports: any surface that answers an ask
// (the Needs-you column, the Decisions queue, the rail, a shared InlineAnswer) reads and writes the same store.
//
// - drafts: one per ask, whatever surface shows it, so a draft survives a row turning into a jump row or a surface
//   unmounting. In memory only.
// - locked: asks in a send or its undo window. No surface may stage or send them again until that ends.
// - surfaces: which mounted surface owns the one answerable copy of an ask (column, then queue, then rail).
// - notices: "Not sent, already answered: …" (and kept-draft failures) that must outlive the row that sent them.
import { useEffect, useRef, useSyncExternalStore } from "react";

export type StagedChoice =
  | { choice: "lean"; text?: string }
  | { choice: `alt:${number}`; text?: string }
  | { choice: "not"; text?: string }
  | { choice: "reply"; text: string }
  | { choice: "dismiss" };

// ---- Drafts and locks ------------------------------------------------------------------------------------------------
export type DraftState = { drafts: Readonly<Record<string, StagedChoice>>; locked: ReadonlySet<string> };
let draftState: DraftState = { drafts: {}, locked: new Set() };
const draftSubs = new Set<() => void>();
function setDraftState(next: Partial<DraftState>) {
  draftState = { ...draftState, ...next };
  for (const f of draftSubs) f();
}
const subscribeDrafts = (f: () => void) => { draftSubs.add(f); return () => void draftSubs.delete(f); };
export const getDecisionDrafts = (): DraftState => draftState;
export function useDecisionDrafts(): DraftState {
  return useSyncExternalStore(subscribeDrafts, getDecisionDrafts, getDecisionDrafts);
}
/** Change drafts; asks in a send are left as they are. */
export function updateDecisionDrafts(fn: (cur: Readonly<Record<string, StagedChoice>>) => Record<string, StagedChoice>): void {
  const next = { ...fn(draftState.drafts) };
  for (const id of draftState.locked) {
    if (draftState.drafts[id]) next[id] = draftState.drafts[id];
    else delete next[id];
  }
  setDraftState({ drafts: next });
}
/** Drop drafts once their answers landed (or the ask closed). */
export function clearDecisionDrafts(ids: Iterable<string>): void {
  const next = { ...draftState.drafts };
  let changed = false;
  for (const id of ids) if (id in next) { delete next[id]; changed = true; }
  if (changed) setDraftState({ drafts: next });
}
/** Claim asks for a send; false (nothing claimed) if any is already being sent elsewhere. */
export function lockDecisionAsks(ids: readonly string[]): boolean {
  if (ids.some((id) => draftState.locked.has(id))) return false;
  setDraftState({ locked: new Set([...draftState.locked, ...ids]) });
  return true;
}
export function unlockDecisionAsks(ids: Iterable<string>): void {
  const next = new Set(draftState.locked);
  for (const id of ids) next.delete(id);
  setDraftState({ locked: next });
}
/** Drafts for asks no longer open are dropped after a good load (an ask that closes takes its draft with it). */
export function pruneDecisionDrafts(openIds: ReadonlySet<string>): void {
  const gone = Object.keys(draftState.drafts).filter((id) => !openIds.has(id) && !draftState.locked.has(id));
  if (gone.length) clearDecisionDrafts(gone);
}

// ---- One answerable copy per ask --------------------------------------------------------------------------------------
// Each mounted surface publishes the ids it can render with controls and its rank: column 0, queue 1, rail 2. The
// lowest rank (then the earliest mount) owns an ask; every other surface shows a jump to it. An ask no surface has
// claimed yet is answerable wherever it shows, so no ask is ever left without a copy.
export const ANSWER_RANK = { column: 0, queue: 1, rail: 2 } as const;
export type AnswerSurfaceKind = keyof typeof ANSWER_RANK;
type SurfaceEntry = { kind: AnswerSurfaceKind; ids: ReadonlySet<string> };
export type AnswerOwners = ReadonlyMap<string, { token: symbol; kind: AnswerSurfaceKind }>;
const surfaces = new Map<symbol, SurfaceEntry>();
const ownerListeners = new Set<() => void>();
let ownerSnapshot: AnswerOwners = new Map();
function notifyOwners() {
  const owners = new Map<string, { token: symbol; kind: AnswerSurfaceKind }>();
  for (const [token, entry] of surfaces) {
    for (const id of entry.ids) {
      const cur = owners.get(id);
      if (!cur || ANSWER_RANK[entry.kind] < ANSWER_RANK[cur.kind]) owners.set(id, { token, kind: entry.kind });
    }
  }
  ownerSnapshot = owners;
  let host: { token: symbol; rank: number } | null = null;
  for (const [token, entry] of surfaces) if (!host || ANSWER_RANK[entry.kind] < host.rank) host = { token, rank: ANSWER_RANK[entry.kind] };
  noticeHost = host?.token ?? null;
  ownerListeners.forEach((l) => l());
}
/** The one mounted surface that lists the shared notices (the highest-ranked one), so each shows once. */
let noticeHost: symbol | null = null;
export function useIsNoticeHost(token: symbol): boolean {
  return useSyncExternalStore(subscribeOwners, () => noticeHost === token, () => noticeHost === token);
}
const subscribeOwners = (l: () => void) => { ownerListeners.add(l); return () => void ownerListeners.delete(l); };
export const getAnswerOwners = (): AnswerOwners => ownerSnapshot;
export function useAnswerOwners(): AnswerOwners {
  return useSyncExternalStore(subscribeOwners, getAnswerOwners, getAnswerOwners);
}
/** Where to answer an ask this surface shows: null = here (it owns it, or nobody has claimed it), else the owner's kind. */
export function answerElsewhere(owners: AnswerOwners, token: symbol, id: string): AnswerSurfaceKind | null {
  const o = owners.get(id);
  return !o || o.token === token ? null : o.kind;
}
export const answerSurfaceLabel = (kind: AnswerSurfaceKind) => (kind === "column" ? "Needs you" : kind === "queue" ? "Decisions" : "the rail");
/**
 * Publishes the ask ids this surface can answer; returns its token for answerElsewhere. Registration happens only in a
 * committed effect and its cleanup removes it, so a render React throws away, a StrictMode double render or an unmounted
 * surface never holds an ask.
 */
export function useRegisterAnswerSurface(kind: AnswerSurfaceKind, active: boolean, ids: readonly string[]): symbol {
  const token = useRef<symbol | null>(null);
  if (token.current === null) token.current = Symbol(`answer-${kind}`);
  const key = ids.join("\u0000");
  useEffect(() => {
    if (!active) return;
    const t = token.current!;
    surfaces.set(t, { kind, ids: new Set(key ? key.split("\u0000") : []) });
    notifyOwners();
    return () => { if (surfaces.delete(t)) notifyOwners(); };
  }, [active, key, kind]);
  return token.current;
}

// ---- Not-sent notices -------------------------------------------------------------------------------------------------
/** "Not sent, already answered" with what the owner picked or typed (every surface words it the same way). */
export function notSentText(ask: string, answer: string, reason?: string): string {
  return `Not sent, ${reason && reason !== "already answered" ? `already answered (${reason})` : "already answered"}: ${ask} · ${answer}`;
}
export type AnswerNotice = { key: number; id: string; text: string };
let notices: readonly AnswerNotice[] = [];
let noticeSeq = 0;
const noticeSubs = new Set<() => void>();
const setNotices = (next: readonly AnswerNotice[]) => { notices = next; noticeSubs.forEach((f) => f()); };
/** Keep a notice about an ask's answer on screen after its row is gone, until the owner closes it. */
export function pushAnswerNotice(id: string, text: string): void {
  setNotices([...notices.filter((n) => n.id !== id), { key: ++noticeSeq, id, text }]);
}
export function dismissAnswerNotice(key: number): void {
  setNotices(notices.filter((n) => n.key !== key));
}
export const getAnswerNotices = () => notices;
export function useAnswerNotices(): readonly AnswerNotice[] {
  return useSyncExternalStore((f) => { noticeSubs.add(f); return () => void noticeSubs.delete(f); }, getAnswerNotices, getAnswerNotices);
}

export function resetDecisionDraftsForTest(): void {
  draftState = { drafts: {}, locked: new Set() };
  surfaces.clear();
  ownerSnapshot = new Map();
  noticeHost = null;
  notices = [];
}
