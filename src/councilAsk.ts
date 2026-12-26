// Conference B2 (docs/PLAN_CONFERENCE_ASK2_1213.md): client side of "Ask a second model". Pure helpers + the three server calls
// (server/council-ask.mjs: GET seats, GET asks, POST ask). Guest text is untrusted model output: nothing here interprets it.
import { useCallback, useEffect, useState } from "react";

export type CouncilSeat = { provider: string; model: string; family: string; label: string; available: boolean; toolsAllowed?: string[]; reason?: string; pending?: boolean; almostUsedUp?: boolean };
export const WEB_SEARCH_LABEL = "web-search on";
export const hasWebSearch = (toolsAllowed?: string[]) => toolsAllowed?.includes("search_web") ?? false;

export type CouncilLimits = { maxPacketChars: number; maxOutputChars: number; maxQuestionChars: number };
export type CouncilAsk = {
  askId: string;
  agentId: string;
  guest: { provider: string; model: string; family: string; label: string };
  packetHash?: string;
  question?: string;
  lane?: string;
  status: "ok" | "timeout" | "error";
  text: string;
  error?: string;
  quotaExhausted?: boolean;
  ms?: number;
  ts: string;
};
export type CouncilSeatsReply = { seats: CouncilSeat[]; preamble: string; limits: CouncilLimits };

export const DEFAULT_LIMITS: CouncilLimits = { maxPacketChars: 16_000, maxOutputChars: 2_500, maxQuestionChars: 2_000 };
/** Window event: a finished ask (detail { agentId, ask }) so the thread shows its card at once, without waiting for a refetch. */
export const COUNCIL_ASK_EVENT = "vs:council-ask";
/** Same ~4 chars/token estimate the server's 16k-char (~4k token) cap is quoted in. */
export const estimateTokens = (chars: number): number => Math.ceil(chars / 4);

const jsonOrNull = async (r: Response): Promise<any> => { try { return await r.json(); } catch { return null; } };

export async function fetchCouncilSeats(signal?: AbortSignal): Promise<CouncilSeatsReply> {
  const r = await fetch("/__vibesquad/council/seats", { signal });
  const j = await jsonOrNull(r);
  if (!r.ok || !j?.ok || !Array.isArray(j.seats)) throw new Error(j?.error || `couldn't load guest seats (${r.status})`);
  return {
    seats: j.seats as CouncilSeat[],
    preamble: typeof j.preamble === "string" ? j.preamble : "",
    limits: { ...DEFAULT_LIMITS, ...(j.limits && typeof j.limits === "object" ? j.limits : {}) },
  };
}

export async function fetchCouncilAsks(agentId: string): Promise<CouncilAsk[]> {
  const r = await fetch(`/__vibesquad/council/asks?agentId=${encodeURIComponent(agentId)}`);
  const j = await jsonOrNull(r);
  if (!r.ok || !j?.ok || !Array.isArray(j.asks)) return [];
  return j.asks as CouncilAsk[];
}

export type CouncilAskResult = { ok: boolean; status: number; ask?: CouncilAsk; error?: string };

/** POST one ask. 200 carries a record even for timeout/error (ask.status says which); 409 = one already in flight. */
export async function postCouncilAsk(body: { agentId: string; guest: { provider: string; model: string }; packet: string; question: string; lane?: string }): Promise<CouncilAskResult> {
  try {
    const r = await fetch("/__vibesquad/council/ask", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const j = await jsonOrNull(r);
    if (j?.ask && typeof j.ask === "object") return { ok: r.ok && j.ask.status === "ok", status: r.status, ask: j.ask as CouncilAsk };
    if (r.status === 409) return { ok: false, status: 409, error: "A guest ask is already running for this RiffBot. Wait for it to finish." };
    return { ok: false, status: r.status, error: j?.error || `the ask failed (${r.status})` };
  } catch (e) {
    return { ok: false, status: 0, error: e instanceof Error ? e.message : String(e) };
  }
}

// ─── Packet ──────────────────────────────────────────────────────────────────

export type ContextMsg = { id: string; who: "owner" | "riffbot"; text: string; ts?: string };

/** The last `max` owner / RiffBot messages, oldest first (tool rows, thoughts and notices are not offered). */
export function contextMessages(entries: ReadonlyArray<{ item?: any; seqStart?: number; timestamp?: string }>, clean: (s: string) => string = (s) => s, max = 8): ContextMsg[] {
  const out: ContextMsg[] = [];
  entries.forEach((e, i) => {
    const t = e.item?.type;
    if ((t !== "user_message" && t !== "assistant_message") || typeof e.item?.text !== "string") return;
    const text = (t === "user_message" ? clean(e.item.text) : e.item.text).trim();
    if (!text) return;
    out.push({ id: String(e.seqStart ?? `i${i}`), who: t === "user_message" ? "owner" : "riffbot", text, ts: e.timestamp });
  });
  return out.slice(-max);
}

/** What the owner typed last (the default question). */
export const lastOwnerMessage = (msgs: readonly ContextMsg[]): string => [...msgs].reverse().find((m) => m.who === "owner")?.text ?? "";

/** The packet text: the ticked messages, in thread order, each labelled by speaker. */
export function buildPacket(msgs: readonly ContextMsg[], picked: ReadonlySet<string>): string {
  return msgs.filter((m) => picked.has(m.id)).map((m) => `${m.who === "owner" ? "Owner" : "RiffBot"}: ${m.text}`).join("\n\n");
}

export type Meter = { chars: number; tokens: number; cap: number; capTokens: number; over: boolean; pct: number };
export function packetMeter(packet: string, limits: CouncilLimits): Meter {
  const chars = packet.length;
  const cap = limits.maxPacketChars;
  return { chars, tokens: estimateTokens(chars), cap, capTokens: estimateTokens(cap), over: chars > cap, pct: Math.min(100, Math.round((chars / cap) * 100)) };
}

/** Why Send is blocked (null = it can go). Mirrors what the server refuses so the owner learns it before waiting. */
export function sendBlocker(o: { seat: CouncilSeat | null; packet: string; question: string; limits: CouncilLimits; busy: boolean }): string | null {
  if (o.busy) return "An ask is running";
  if (!o.seat) return "Pick a guest";
  if (o.seat.pending) return `Checking seats… (${o.seat.label})`;
  if (!o.seat.available) return `${o.seat.label} is not available${o.seat.reason ? ` (${o.seat.reason})` : ""}`;
  if (!o.question.trim()) return "Write the question";
  if (o.question.length > o.limits.maxQuestionChars) return `Question is over ${o.limits.maxQuestionChars} chars`;
  if (!o.packet.trim()) return "Tick at least one message to send";
  if (o.packet.length > o.limits.maxPacketChars) return `Packet is over the ${o.limits.maxPacketChars.toLocaleString()}-char cap: untick some messages`;
  return null;
}

// ─── Thread interleave ───────────────────────────────────────────────────────

/**
 * Where each guest card sits among the shown rows. `rowTs[i]` = row i's time (ms, NaN/null = unknown, then the previous known time
 * applies). A card goes before the first row that is strictly later than it; none later = the tail. `before[i]` is oldest first.
 */
export function placeGuests<T extends { ts: string }>(rowTs: ReadonlyArray<number | null>, asks: readonly T[]): { before: T[][]; tail: T[] } {
  const eff: number[] = [];
  let prev = -Infinity;
  for (const t of rowTs) {
    if (typeof t === "number" && Number.isFinite(t)) prev = t;
    eff.push(prev);
  }
  const before: T[][] = rowTs.map(() => []);
  const tail: T[] = [];
  const sorted = [...asks].sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0));
  for (const a of sorted) {
    const at = Date.parse(a.ts);
    const i = Number.isFinite(at) ? eff.findIndex((t) => t > at) : -1;
    (i < 0 ? tail : before[i]).push(a);
  }
  return { before, tail };
}

/** Add or replace an ask by id, keeping oldest-first order. */
export function mergeAsk(list: readonly CouncilAsk[], ask: CouncilAsk): CouncilAsk[] {
  const next = list.filter((a) => a.askId !== ask.askId);
  next.push(ask);
  return next.sort((a, b) => (Date.parse(a.ts) || 0) - (Date.parse(b.ts) || 0));
}

/** A RiffBot thread's ask history: loaded once per agent, then kept current by COUNCIL_ASK_EVENT. Off (empty) for any other agent. */
export function useCouncilAsks(agentId: string, enabled: boolean): CouncilAsk[] {
  const [asks, setAsks] = useState<CouncilAsk[]>([]);
  useEffect(() => {
    setAsks([]);
    if (!enabled) return;
    let live = true;
    fetchCouncilAsks(agentId).then((list) => { if (live) setAsks((cur) => list.reduce(mergeAsk, cur)); }).catch(() => {});
    return () => { live = false; };
  }, [agentId, enabled]);
  const onAsk = useCallback((ev: Event) => {
    const d = (ev as CustomEvent<{ agentId?: string; ask?: CouncilAsk }>).detail;
    if (d?.ask && d.agentId === agentId) setAsks((cur) => mergeAsk(cur, d.ask!));
  }, [agentId]);
  useEffect(() => {
    if (!enabled) return;
    window.addEventListener(COUNCIL_ASK_EVENT, onAsk);
    return () => window.removeEventListener(COUNCIL_ASK_EVENT, onAsk);
  }, [enabled, onAsk]);
  return enabled ? asks : [];
}
