// Optimistic user messages: shown the instant the user sends, reconciled against the daemon's
// user_message timeline entry (no duplicate), flipped to "failed" when the send RPC rejects.
// Pure helpers + a tiny external store; no daemon imports so node --test can load it.

export type PendingSend = { id: string; clientMsgId: string; agentId: string; text: string; at: number; state: "pending" | "failed"; error?: string; baselineSeq: number | null; delivered: boolean };
type Ent = { item: any; timestamp?: string; seqStart?: number };

let seq = 0;
let all: PendingSend[] = [];
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export const subscribePending = (l: () => void) => (listeners.add(l), () => void listeners.delete(l));
export const getPending = () => all;

// Newest timeline seq each mounted Timeline has seen: a send records it as its baseline, so a user_message past it is the send's own.
const agentSeq = new Map<string, number>();
export function noteAgentSeq(agentId: string, seq: number | null): void {
  if (seq != null && seq > (agentSeq.get(agentId) ?? -1)) agentSeq.set(agentId, seq);
}
export const pendingFor = (list: PendingSend[], agentId: string) => list.filter((p) => p.agentId === agentId);

export function addPending(agentId: string, text: string, now = Date.now()): string {
  // The optimistic bubble and its send request share one identity across retries.
  const id = globalThis.crypto?.randomUUID?.() ?? `pending-${now}-${++seq}-${Math.random().toString(36).slice(2)}`;
  all = [...all, { id, clientMsgId: id, agentId, text, at: now, state: "pending", baselineSeq: agentSeq.get(agentId) ?? null, delivered: false }];
  emit();
  return id;
}
/** The send RPC resolved: the runner has the message, so a newer user_message in the timeline is it, whatever its text. */
export function markDelivered(id: string): void {
  all = all.map((p) => (p.id === id ? { ...p, delivered: true } : p));
  emit();
}
export function failPending(id: string, error: string): void {
  all = all.map((p) => (p.id === id ? { ...p, state: "failed", error } : p));
  emit();
}
export function retryPending(id: string, nextText?: string): PendingSend | undefined {
  const p = all.find((x) => x.id === id);
  if (p?.state !== "failed") return undefined;
  // Keep the original send window so an echo from the first attempt can still match.
  all = all.map((x) => (x.id === id ? { ...x, ...(nextText !== undefined ? { text: nextText } : {}), state: "pending", error: undefined, delivered: false } : x));
  emit();
  return p;
}
export function dismissPending(id: string): void {
  all = all.filter((p) => p.id !== id);
  emit();
}
export function dropReconciled(ids: string[]): void {
  if (!ids.length) return;
  all = all.filter((p) => !ids.includes(p.id));
  emit();
}
export function resetPending(): void {
  all = [];
  emit();
}

const CLOCK_SKEW_MS = 5000;
/** Timeline.tsx fetches the newest 60 entries; a full window is the only one that can have scrolled a message out. */
const TAIL_WINDOW = 60;

export type Match = { id: string; agentId: string; seq: number | null };

/**
 * Pass 1 matches exact text for pending sends first, then for failed sends with a late echo.
 * Pass 2 gives a delivered pending send the oldest unclaimed user_message past its baseline (e.g. text rewritten by a hook).
 * Pass 2 works in send order until an earlier pending send for the agent goes unmatched.
 */
export function reconcile(pending: PendingSend[], entries: Ent[]): Match[] {
  const used = new Set<number>();
  const hits = new Map<string, Match>();
  const firstSeq = entries.reduce<number | null>((m, e) => (e.seqStart != null && (m === null || e.seqStart < m) ? e.seqStart : m), null);
  const take = (p: PendingSend, i: number) => {
    used.add(i);
    hits.set(p.id, { id: p.id, agentId: p.agentId, seq: entries[i].seqStart ?? null });
  };
  const exactMatchOrder = [
    ...pending.filter((p) => p.state === "pending"),
    ...pending.filter((p) => p.state === "failed"),
  ];
  for (const p of exactMatchOrder) {
    const want = p.text.trim();
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i];
      if (used.has(i) || e.item?.type !== "user_message" || String(e.item.text ?? "").trim() !== want) continue;
      if (e.seqStart != null && p.baselineSeq != null && e.seqStart <= p.baselineSeq) continue;
      const t = e.timestamp ? Date.parse(e.timestamp) : NaN;
      if (!Number.isNaN(t) && t < p.at - CLOCK_SKEW_MS) continue;
      take(p, i);
      break;
    }
  }
  const blocked = new Set<string>(); // agents with an earlier pending still unmatched
  for (const p of pending) {
    if (p.state !== "pending" || hits.has(p.id)) continue;
    if (!blocked.has(p.agentId) && p.delivered && p.baselineSeq != null) {
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        if (!used.has(i) && e.item?.type === "user_message" && e.seqStart != null && e.seqStart > p.baselineSeq) {
          take(p, i);
          break;
        }
      }
      // The tail window now starts after the baseline: the message landed and scrolled out of the window.
      if (!hits.has(p.id) && entries.length >= TAIL_WINDOW && firstSeq !== null && firstSeq > p.baselineSeq) {
        hits.set(p.id, { id: p.id, agentId: p.agentId, seq: null });
      }
    }
    if (!hits.has(p.id)) blocked.add(p.agentId);
  }
  return pending.filter((p) => hits.has(p.id)).map((p) => hits.get(p.id)!);
}

export const reconciledIds = (pending: PendingSend[], entries: Ent[]): string[] => reconcile(pending, entries).map((m) => m.id);

/** Drop matched bubbles and move the other pendings of the same agent past each claimed seq, so a later render cannot reuse it. */
export function dropMatched(matches: Match[]): void {
  if (!matches.length) return;
  const ids = new Set(matches.map((m) => m.id));
  all = all
    .filter((p) => !ids.has(p.id))
    .map((p) => {
      const top = Math.max(-1, ...matches.filter((m) => m.agentId === p.agentId && m.seq != null).map((m) => m.seq as number));
      return top >= 0 && p.baselineSeq != null && p.baselineSeq < top ? { ...p, baselineSeq: top } : p;
    });
  emit();
}
