// Shared answer state for owner decisions (R9, idea-3424). No UI imports: any surface that answers an ask
// (the Needs-you column, the Decisions queue, the rail, a shared InlineAnswer) reads and writes the same store.
//
// - drafts: one per ask, whatever surface shows it, so a draft survives a row turning into a jump row, a surface
//   unmounting, or a page reload (persisted via ./drafts; auto-staged leans stay in memory only).
// - locked: asks in a send or its undo window. No surface may stage or send them again until that ends.
// - undoable: the locked asks still in a mounted Send bar's undo window (so other copies say where Undo is, or that it's gone).
// - surfaces: which mounted surface owns the one answerable copy of an ask (column, then queue, then rail).
// - notices: "Not sent, already answered: …" (and kept-draft failures) that must outlive the row that sent them.
import { useEffect, useRef, useSyncExternalStore } from "react";
import { clearDraft, getDraft, setDraft } from "./drafts.ts";

const DRAFT_INDEX_KEY = "decide.draft-keys";
const CHAT_INDEX_KEY = "decide.chat-keys";
const NOTE_KEY = "decide.note";
const MAX_PERSISTED_DRAFTS = 100;
const draftKey = (id: string) => `decide.draft:${id}`;
const chatKey = (id: string) => `decide.chat:${id}`;

function trimIndex(ids: Set<string>, keyOf: (id: string) => string, isLocked?: (id: string) => boolean): boolean {
  let trimmed = false;
  if (ids.size <= MAX_PERSISTED_DRAFTS) return false;
  for (const id of [...ids]) {
    if (ids.size <= MAX_PERSISTED_DRAFTS) break;
    if (isLocked?.(id)) continue;
    ids.delete(id);
    clearDraft(keyOf(id));
    trimmed = true;
  }
  return trimmed;
}

function parseStagedChoice(raw: string): StagedChoice | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    const obj = v as Record<string, unknown>;
    const choice = obj.choice;
    if (choice === "dismiss") return { choice: "dismiss" };
    if (choice === "reply") return typeof obj.text === "string" ? { choice: "reply", text: obj.text } : null;
    if (choice === "lean" || choice === "not" || (typeof choice === "string" && /^alt:\d+$/.test(choice))) {
      if (obj.text !== undefined && typeof obj.text !== "string") return null;
      const base = { choice: choice as "lean" | "not" | `alt:${number}` };
      return typeof obj.text === "string" ? { ...base, text: obj.text } : base;
    }
    return null;
  } catch {
    return null;
  }
}

const persistedDraftIds = new Set<string>();
let draftsHydrated = false;
function syncDraftIndex(): void {
  if (persistedDraftIds.size === 0) clearDraft(DRAFT_INDEX_KEY);
  else setDraft(DRAFT_INDEX_KEY, JSON.stringify([...persistedDraftIds]));
}
function ensureDraftsLoaded(): void {
  if (draftsHydrated) return;
  draftsHydrated = true;
  const rawIndex = getDraft(DRAFT_INDEX_KEY);
  if (!rawIndex) return;
  let ids: unknown;
  try { ids = JSON.parse(rawIndex); } catch { clearDraft(DRAFT_INDEX_KEY); return; }
  if (!Array.isArray(ids)) { clearDraft(DRAFT_INDEX_KEY); return; }
  const loaded: Record<string, StagedChoice> = {};
  let any = false;
  let indexDirty = false;
  for (const id of ids) {
    if (typeof id !== "string" || !id) { indexDirty = true; continue; }
    if (id in draftState.drafts) continue;
    const parsed = parseStagedChoice(getDraft(draftKey(id)));
    if (!parsed) { clearDraft(draftKey(id)); indexDirty = true; continue; }
    loaded[id] = parsed;
    persistedDraftIds.delete(id);
    persistedDraftIds.add(id);
    any = true;
  }
  if (trimIndex(persistedDraftIds, draftKey, (id) => draftState.locked.has(id)) || indexDirty) syncDraftIndex();
  if (any) draftState = { ...draftState, drafts: { ...loaded, ...draftState.drafts } };
}

export type StagedChoice =
  | { choice: "lean"; text?: string }
  | { choice: `alt:${number}`; text?: string }
  | { choice: "not"; text?: string }
  | { choice: "reply"; text: string }
  | { choice: "dismiss" };

// ---- Drafts and locks ------------------------------------------------------------------------------------------------
export type DraftState = { drafts: Readonly<Record<string, StagedChoice>>; locked: ReadonlySet<string>; undoable: ReadonlySet<string> };
let draftState: DraftState = { drafts: {}, locked: new Set(), undoable: new Set() };
const draftSubs = new Set<() => void>();
function setDraftState(next: Partial<DraftState>) {
  draftState = { ...draftState, ...next };
  for (const f of draftSubs) f();
}
const subscribeDrafts = (f: () => void) => { draftSubs.add(f); return () => void draftSubs.delete(f); };
export const getDecisionDrafts = (): DraftState => { ensureDraftsLoaded(); return draftState; };
export function useDecisionDrafts(): DraftState {
  return useSyncExternalStore(subscribeDrafts, getDecisionDrafts, getDecisionDrafts);
}
/**
 * Change drafts; asks in a send are left as they are (a safety net: every UI path disables an ask's inputs and refuses
 * its edits while `locked` has it, so typed text is never taken and then dropped here).
 */
export function updateDecisionDrafts(
  fn: (cur: Readonly<Record<string, StagedChoice>>) => Record<string, StagedChoice>,
  opts: { auto?: boolean } = {},
): void {
  ensureDraftsLoaded();
  const prev = draftState.drafts;
  const next = { ...fn(prev) };
  for (const id of draftState.locked) {
    if (prev[id]) next[id] = prev[id];
    else delete next[id];
  }
  // Which drafts the app staged itself (auto leans) vs the owner: a changed value takes the origin of this update.
  let indexChanged = false;
  const justWritten = new Set<string>();
  for (const id of new Set([...Object.keys(prev), ...Object.keys(next)])) {
    if (next[id] === prev[id]) continue;
    if (opts.auto && next[id]) {
      autoDrafts.add(id);
      if (persistedDraftIds.delete(id)) {
        clearDraft(draftKey(id));
        indexChanged = true;
      }
    } else {
      autoDrafts.delete(id);
      if (next[id]) {
        persistedDraftIds.delete(id);
        persistedDraftIds.add(id);
        justWritten.add(id);
        indexChanged = true;
        setDraft(draftKey(id), JSON.stringify(next[id]));
      } else if (persistedDraftIds.delete(id)) {
        clearDraft(draftKey(id));
        indexChanged = true;
      } else {
        clearDraft(draftKey(id));
      }
    }
  }
  if (trimIndex(persistedDraftIds, draftKey, (id) => draftState.locked.has(id) || justWritten.has(id))) indexChanged = true;
  if (indexChanged) syncDraftIndex();
  setDraftState({ drafts: next });
}
/** Drafts the app staged by itself (the auto lean) and the owner has not touched since. */
const autoDrafts = new Set<string>();
export const isAutoDraft = (id: string) => autoDrafts.has(id);
/** Drop drafts once their answers landed (or the ask closed). */
export function clearDecisionDrafts(ids: Iterable<string>): void {
  ensureDraftsLoaded();
  const next = { ...draftState.drafts };
  let changed = false;
  let indexChanged = false;
  for (const id of ids) {
    orphaned.delete(id);
    autoDrafts.delete(id);
    if (persistedDraftIds.delete(id)) indexChanged = true;
    clearDraft(draftKey(id));
    if (id in next) { delete next[id]; changed = true; }
  }
  if (indexChanged) syncDraftIndex();
  if (changed) setDraftState({ drafts: next });
}
/** Who holds each lock (a token per Send bar, or per call): a bar can tell its own lock from one another surface took. */
const lockHolders = new Map<string, object>();
/**
 * Claim asks for a send; false (nothing claimed) if any is already being sent elsewhere. `undo`: they start in an undo
 * window. `owner`: the caller's token, so `isLockedBy` and an owner-scoped unlock only see that caller's locks.
 */
export function lockDecisionAsks(ids: readonly string[], opts: { undo?: boolean; owner?: object } = {}): boolean {
  if (ids.some((id) => draftState.locked.has(id))) return false;
  const owner = opts.owner ?? {};
  for (const id of ids) lockHolders.set(id, owner);
  setDraftState({ locked: new Set([...draftState.locked, ...ids]), ...(opts.undo ? { undoable: new Set([...draftState.undoable, ...ids]) } : {}) });
  return true;
}
/** True when `owner` holds the lock on this ask (false if it is free or another surface took it). */
export function isLockedBy(id: string, owner: object): boolean {
  return draftState.locked.has(id) && lockHolders.get(id) === owner;
}
/** The undo window ended (the send started, or its bar unmounted): the asks stay locked until the send ends. */
export function endUndoWindow(ids: Iterable<string>): void {
  const next = new Set(draftState.undoable);
  for (const id of ids) next.delete(id);
  if (next.size !== draftState.undoable.size) setDraftState({ undoable: next });
}
/** Release locks; with `owner`, only the ones that caller holds (never a lock another surface took meanwhile). */
export function unlockDecisionAsks(ids: Iterable<string>, owner?: object): void {
  const next = new Set(draftState.locked);
  const undo = new Set(draftState.undoable);
  for (const id of ids) {
    if (owner && lockHolders.get(id) !== owner) continue;
    next.delete(id); undo.delete(id); lockHolders.delete(id);
  }
  setDraftState({ locked: next, undoable: undo });
}
/** Typed text a draft holds (a reply, or the note on a pick); "" for a plain pick or a dismiss. */
export function draftTypedText(d: StagedChoice | undefined): string {
  return d && "text" in d && typeof d.text === "string" ? d.text.trim() : "";
}
/** Asks whose typed draft outlived the ask (kept, with a notice). Cleared when the ask comes back. */
const orphaned = new Set<string>();
let lastOpenIds: ReadonlySet<string> = new Set();
const goneNoticeId = (id: string) => `gone:${id}`;
/** "No longer open" notice for a draft whose ask left the feed (the feed does not say it was answered, so this never does). */
export function goneDraftText(ask: string, answer: string, typed: boolean): string {
  return typed
    ? `No longer open, your draft is saved and comes back if the ask reopens: ${ask} · ${answer}`
    : `No longer open, your pick was dropped: ${ask} · ${answer}`;
}
/**
 * Mark a draft whose send was rejected as "unknown or closed decision id" and is absent from the refreshed feed.
 * Keeps the draft in memory as an orphan and emits a single readable "no longer open" notice right away.
 */
export function markDraftGone(id: string, ask: string, answer: string): void {
  if (!(id in draftState.drafts)) return;
  orphaned.add(id);
  const stale = notices.find((n) => n.id === id);
  if (stale) dismissAnswerNotice(stale.key);
  pushAnswerNotice(goneNoticeId(id), goneDraftText(ask, answer, true), "warn", undefined, { savedDraft: true });
}
/**
 * After a good load: drafts for asks that left the feed. Never silent (H1): a draft holding typed text stays in the store
 * (so it is back if the ask returns) and a notice shows the text with a Close; a pick with no text is dropped, and a
 * notice says so. A lean the app staged by itself (never touched by the owner) is dropped without a notice. An ask in a send is left alone (its send clears it). `describe` gives the ask and the answer wording.
 * An answer this app delivered clears its draft first (dispatchAnswerBatch), so it never reaches here.
 */
export function pruneDecisionDrafts(openIds: ReadonlySet<string>, describe?: (id: string, d: StagedChoice) => { ask: string; answer: string }): void {
  lastOpenIds = openIds;
  for (const id of [...orphaned]) {
    if (!openIds.has(id)) continue;
    orphaned.delete(id);
    const n = notices.find((x) => x.id === goneNoticeId(id));
    if (n) dismissAnswerNotice(n.key);
  }
  const gone = Object.keys(draftState.drafts).filter((id) => !openIds.has(id) && !draftState.locked.has(id) && !orphaned.has(id));
  const drop: string[] = [];
  for (const id of gone) {
    const d = draftState.drafts[id];
    const typed = draftTypedText(d);
    if (!typed && autoDrafts.has(id)) { drop.push(id); continue; }
    const what = describe?.(id, d) ?? { ask: id, answer: typed || d.choice };
    if (typed) orphaned.add(id);
    else drop.push(id);
    pushAnswerNotice(goneNoticeId(id), goneDraftText(what.ask, what.answer, Boolean(typed)), "warn", undefined, typed ? { savedDraft: true } : undefined);
  }
  if (drop.length) clearDecisionDrafts(drop);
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
/** Whether any mounted answer surface lists the shared notices (else the shell's fallback dock does). */
export function useHasNoticeHost(): boolean {
  return useSyncExternalStore(subscribeOwners, () => noticeHost !== null, () => noticeHost !== null);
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
/** `ok`: a confirmation ("Sent 1 answer: …"); `warn`: something the owner must see (not sent, no longer open). */
export type AnswerNotice = { key: number; id: string; text: string; tone: "ok" | "warn"; askIds?: readonly string[]; savedDraft?: boolean };
let notices: readonly AnswerNotice[] = [];
let noticeSeq = 0;
const noticeSubs = new Set<() => void>();
const setNotices = (next: readonly AnswerNotice[]) => {
  notices = next;
  // Keys only grow, so a shown-key for a notice that is gone can never be asked about again: drop it.
  if (shownNotices.size > 0) {
    const live = new Set(next.map((n) => n.key));
    for (const k of [...shownNotices]) if (!live.has(k)) shownNotices.delete(k);
  }
  noticeSubs.forEach((f) => f());
};
/** Keep a notice about an ask's answer on screen after its row is gone, until the owner closes it. One per id. */
export function pushAnswerNotice(id: string, text: string, tone: "ok" | "warn" = "warn", askIds?: readonly string[], opts?: { savedDraft?: boolean }): void {
  const entry: AnswerNotice = {
    key: ++noticeSeq,
    id,
    text,
    tone,
    ...(askIds && askIds.length > 0 ? { askIds: [...new Set(askIds)] } : {}),
    ...(opts?.savedDraft ? { savedDraft: true } : {}),
  };
  setNotices([...notices.filter((n) => n.id !== id), entry]);
}
/** Remove warning notices for asks that have since been delivered or dismissed; multi-ask notices stay until all are resolved. */
export function clearAnswerNoticesForAsks(ids: Iterable<string>): void {
  const resolved = new Set(ids);
  if (resolved.size === 0 || notices.length === 0) return;
  let changed = false;
  const next: AnswerNotice[] = [];
  for (const n of notices) {
    if (n.tone !== "warn") { next.push(n); continue; }
    const goneId = n.id.startsWith("gone:") ? n.id.slice(5) : null;
    if (resolved.has(n.id) || (goneId !== null && resolved.has(goneId))) {
      shownNotices.delete(n.key);
      changed = true;
      continue;
    }
    if (n.askIds && n.askIds.length > 0) {
      const remaining = n.askIds.filter((id) => !resolved.has(id));
      if (remaining.length === 0) {
        shownNotices.delete(n.key);
        changed = true;
        continue;
      }
      if (remaining.length !== n.askIds.length) {
        next.push({ ...n, askIds: remaining });
        changed = true;
        continue;
      }
    }
    next.push(n);
  }
  if (changed) setNotices(next);
}
export function dismissAnswerNotice(key: number): void {
  const target = notices.find((n) => n.key === key);
  shownNotices.delete(key);
  setNotices(notices.filter((n) => n.key !== key));
  if (target && target.id.startsWith("gone:")) {
    const askId = target.id.slice(5);
    if (orphaned.has(askId) && !lastOpenIds.has(askId) && !draftState.locked.has(askId)) {
      clearDecisionDrafts([askId]);
    }
  }
}
/** Notices some list has already put on screen: a list mounting later (a dock taking over) does not treat them as new. */
const shownNotices = new Set<number>();
/** Marks these notices as shown and returns the ones no list had shown before (however long the first render took). */
export function takeUnshownNotices(list: readonly AnswerNotice[]): AnswerNotice[] {
  const fresh = list.filter((n) => !shownNotices.has(n.key));
  for (const n of fresh) shownNotices.add(n.key);
  return fresh;
}
export const getAnswerNotices = () => notices;
export function useAnswerNotices(): readonly AnswerNotice[] {
  return useSyncExternalStore((f) => { noticeSubs.add(f); return () => void noticeSubs.delete(f); }, getAnswerNotices, getAnswerNotices);
}

// ---- Batch "Note to all" (persisted via ./drafts, shared across Decide mounts) ------------------------------------------
let noteDraft = "";
let noteHydrated = false;
const noteSubs = new Set<() => void>();
export const getDecisionNote = (): string => {
  if (!noteHydrated) { noteHydrated = true; noteDraft = getDraft(NOTE_KEY); }
  return noteDraft;
};
export function setDecisionNote(next: string): void {
  noteHydrated = true;
  if (next === noteDraft) return;
  noteDraft = next;
  if (next) setDraft(NOTE_KEY, next);
  else clearDraft(NOTE_KEY);
  for (const f of noteSubs) f();
}
export function useDecisionNote(): string {
  return useSyncExternalStore((f) => { noteSubs.add(f); return () => void noteSubs.delete(f); }, getDecisionNote, getDecisionNote);
}

// ---- Chat ask reply drafts (canonical ask id, persisted via ./drafts; never pruned by logged-decision refresh) --------
let chatDrafts: Record<string, string> = {};
const hydratedChatIds = new Set<string>();
const persistedChatIds = new Set<string>();
let chatIndexHydrated = false;
const chatDraftSubs = new Set<() => void>();
const emitChatDrafts = () => chatDraftSubs.forEach((f) => f());
const subscribeChatDrafts = (f: () => void) => { chatDraftSubs.add(f); return () => void chatDraftSubs.delete(f); };
function syncChatIndex(): void {
  if (persistedChatIds.size === 0) clearDraft(CHAT_INDEX_KEY);
  else setDraft(CHAT_INDEX_KEY, JSON.stringify([...persistedChatIds]));
}
function ensureChatIndexLoaded(): void {
  if (chatIndexHydrated) return;
  chatIndexHydrated = true;
  const rawIndex = getDraft(CHAT_INDEX_KEY);
  if (!rawIndex) return;
  let ids: unknown;
  try { ids = JSON.parse(rawIndex); } catch { clearDraft(CHAT_INDEX_KEY); return; }
  if (!Array.isArray(ids)) { clearDraft(CHAT_INDEX_KEY); return; }
  let dirty = false;
  for (const id of ids) {
    if (typeof id !== "string" || !id || !getDraft(chatKey(id))) { dirty = true; continue; }
    persistedChatIds.delete(id);
    persistedChatIds.add(id);
  }
  if (trimIndex(persistedChatIds, chatKey) || dirty) syncChatIndex();
}
function ensureChatDraftLoaded(id: string): void {
  ensureChatIndexLoaded();
  if (!id || hydratedChatIds.has(id)) return;
  hydratedChatIds.add(id);
  const v = getDraft(chatKey(id));
  if (v && !(id in chatDrafts)) chatDrafts = { ...chatDrafts, [id]: v };
}

export const getChatAskDraft = (id: string): string => { ensureChatDraftLoaded(id); return chatDrafts[id] ?? ""; };
export function useChatAskDraft(id: string): string {
  return useSyncExternalStore(subscribeChatDrafts, () => getChatAskDraft(id), () => "");
}
export function setChatAskDraft(id: string, text: string): void {
  if (!id) return;
  ensureChatDraftLoaded(id);
  const prev = chatDrafts[id] ?? "";
  if (prev === text) return;
  const next = { ...chatDrafts };
  if (text) {
    next[id] = text;
    persistedChatIds.delete(id);
    persistedChatIds.add(id);
    setDraft(chatKey(id), text);
    trimIndex(persistedChatIds, chatKey);
    syncChatIndex();
  } else {
    delete next[id];
    if (persistedChatIds.delete(id)) syncChatIndex();
    clearDraft(chatKey(id));
  }
  chatDrafts = next;
  emitChatDrafts();
}
export function clearChatAskDraft(id: string): void {
  ensureChatDraftLoaded(id);
  if (persistedChatIds.delete(id)) syncChatIndex();
  clearDraft(chatKey(id));
  if (!(id in chatDrafts)) return;
  const next = { ...chatDrafts };
  delete next[id];
  chatDrafts = next;
  emitChatDrafts();
}
/**
 * Migrate any saved draft stored under a legacy unscoped `decision:*:...` id to its canonical scoped id ONLY when
 * exactly one open ask shares that legacy id. Ambiguous (2+ projects) or closed legacy drafts stay untouched so a saved
 * draft never vanishes or moves to another ask.
 */
export function migrateLegacyChatAskDrafts(openAsks: readonly { id: string; legacyId?: string }[]): void {
  const byLegacy = new Map<string, Set<string>>();
  for (const ask of openAsks) {
    if (!ask.legacyId || ask.legacyId === ask.id) continue;
    ensureChatDraftLoaded(ask.legacyId);
    ensureChatDraftLoaded(ask.id);
    const set = byLegacy.get(ask.legacyId) ?? new Set<string>();
    set.add(ask.id);
    byLegacy.set(ask.legacyId, set);
  }
  let next: Record<string, string> | null = null;
  let indexChanged = false;
  for (const [legacyId, matches] of byLegacy) {
    if (!(legacyId in chatDrafts) || matches.size !== 1) continue;
    const [canonicalId] = matches;
    if (canonicalId in chatDrafts) continue;
    next ??= { ...chatDrafts };
    next[canonicalId] = next[legacyId];
    persistedChatIds.delete(legacyId);
    persistedChatIds.delete(canonicalId);
    persistedChatIds.add(canonicalId);
    indexChanged = true;
    setDraft(chatKey(canonicalId), next[canonicalId]);
    delete next[legacyId];
    clearDraft(chatKey(legacyId));
  }
  if (indexChanged) {
    trimIndex(persistedChatIds, chatKey);
    syncChatIndex();
  }
  if (next) {
    chatDrafts = next;
    emitChatDrafts();
  }
}

export function resetDecisionDraftsForTest(): void {
  for (const id of new Set([...persistedDraftIds, ...Object.keys(draftState.drafts)])) clearDraft(draftKey(id));
  for (const id of new Set([...persistedChatIds, ...hydratedChatIds, ...Object.keys(chatDrafts)])) clearDraft(chatKey(id));
  clearDraft(DRAFT_INDEX_KEY);
  clearDraft(CHAT_INDEX_KEY);
  clearDraft(NOTE_KEY);
  persistedDraftIds.clear();
  persistedChatIds.clear();
  hydratedChatIds.clear();
  draftsHydrated = false;
  chatIndexHydrated = false;
  noteHydrated = false;
  draftState = { drafts: {}, locked: new Set(), undoable: new Set() };
  lockHolders.clear();
  surfaces.clear();
  ownerSnapshot = new Map();
  noticeHost = null;
  notices = [];
  shownNotices.clear();
  orphaned.clear();
  lastOpenIds = new Set();
  autoDrafts.clear();
  noteDraft = "";
  chatDrafts = {};
}
