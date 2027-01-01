// Owner-visible FYI decision projection for One Chat (idea-4599, M2).
// Reads explicit team-log `decision` rows stamped with `chatFyi: true` via the existing
// `GET /__vibesquad/log?team=<id>&excludeMetrics=1[&lane=<lane>]` route.
// Pure display only: no controls, no action/gate changes, no backstage chatter leakage.

import { useEffect, useState } from "react";
import { DEMO } from "./demoFlag.ts";

export const MAX_CHAT_FYI_ITEMS = 20;
export const CHAT_FYI_DEDUPE_WINDOW_MS = 5_000;
export const CHAT_FYI_POLL_MS = 10_000;
export const CHAT_FYI_MOVED_REASON = "moved to chat";

const DECISION_CLOSE_ID_RE = /^n[yl]-[0-9a-f]{20}$/;

export type ChatFyiLogEntry = {
  ts?: unknown;
  agent?: unknown;
  lane?: unknown;
  team?: unknown;
  type?: unknown;
  text?: unknown;
  chatFyi?: unknown;
  closeReason?: unknown;
  closes?: unknown;
  gate?: unknown;
  refs?: unknown;
};

export type ChatFyiScope = {
  teamId: string;
  laneId: string;
  /** True only for a Squad's live hub Overlord / hub lead seat (mirrors D2 squadWide). */
  isHubLead: boolean;
};

export type ChatFyiItem = {
  id: string;
  ts: string;
  tsMs: number;
  team: string;
  lane: string;
  agent: string;
  text: string;
  movedFromLegacy: boolean;
};

export type ChatFyiPinLike = {
  squad: { id: string };
  lane: { id: string };
  lead?: { agent: { id: string } } | null;
  brainstorm?: { agent: { id: string } } | null;
};

const normStr = (v: unknown): string => (typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "");

/**
 * Determine the exact team-log FYI scope for a One Chat timeline.
 * Only coordinator seats (lead or Buddy) see FYI records:
 * - hub Overlord (hub pin's lead) sees Squad-wide `chatFyi` rows for its own Squad (`scopePin.squad.id`);
 * - hub Buddy (RiffBot) and feature-lane lead/Buddy see only their own lane in their own Squad;
 * - workers and non-One-Chat timelines get `null`.
 */
export function resolveChatFyiScope(params: {
  compactOverlordChat?: boolean;
  agentId: string;
  pin: ChatFyiPinLike | null | undefined;
  isHub: boolean;
}): ChatFyiScope | null {
  const { compactOverlordChat, agentId, pin, isHub } = params;
  if (!compactOverlordChat || !agentId || !pin) return null;
  const teamId = normStr(pin.squad?.id);
  const laneId = normStr(pin.lane?.id);
  if (!teamId || !laneId) return null;
  const isLead = pin.lead?.agent.id === agentId;
  const isBuddy = pin.brainstorm?.agent.id === agentId;
  if (!isLead && !isBuddy) return null;
  return {
    teamId,
    laneId,
    isHubLead: Boolean(isHub && isLead),
  };
}

/**
 * Strict guard: only explicit server/CLI `chatFyi` decision records pass.
 * Never infers FYI status from message text or unrelated backstage/log types.
 */
export function isExplicitChatFyi(
  entry: unknown,
): entry is ChatFyiLogEntry & { ts: string; text: string; type: "decision"; chatFyi: true } {
  if (!entry || typeof entry !== "object") return false;
  const rec = entry as ChatFyiLogEntry;
  if (rec.type !== "decision") return false;
  if (rec.chatFyi !== true) return false;
  if (typeof rec.text !== "string" || !rec.text.trim()) return false;
  if (typeof rec.ts !== "string" || !Number.isFinite(Date.parse(rec.ts))) return false;
  return true;
}

export function chatFyiEndpointUrl(scope: ChatFyiScope): string {
  const params = new URLSearchParams({
    team: scope.teamId.trim(),
    excludeMetrics: "1",
  });
  if (!scope.isHubLead && scope.laneId.trim()) {
    params.set("lane", scope.laneId.trim());
  }
  return `/__vibesquad/log?${params.toString()}`;
}

function closeIdsOf(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const id of raw) {
    if (typeof id === "string" && DECISION_CLOSE_ID_RE.test(id)) out.push(id);
  }
  return out;
}

/**
 * Filter, scope-check, chronologically sort, dedupe, and cap raw team-log entries
 * into owner-visible One Chat FYI items.
 */
export function selectChatFyiEntries(
  rawEntries: unknown,
  scope: ChatFyiScope | null | undefined,
  opts: { maxItems?: number } = {},
): ChatFyiItem[] {
  if (!scope || !Array.isArray(rawEntries)) return [];
  const wantTeam = normStr(scope.teamId).toLowerCase();
  const wantLane = normStr(scope.laneId).toLowerCase();
  if (!wantTeam) return [];
  if (!scope.isHubLead && !wantLane) return [];

  const candidates: Array<{
    ts: string;
    tsMs: number;
    lane: string;
    laneKey: string;
    agent: string;
    agentKey: string;
    text: string;
    textKey: string;
    movedFromLegacy: boolean;
    closeIds: string[];
  }> = [];

  for (const raw of rawEntries) {
    if (!isExplicitChatFyi(raw)) continue;
    const entryTeam = normStr(raw.team).toLowerCase();
    if (entryTeam && entryTeam !== wantTeam) continue;
    const lane = normStr(raw.lane);
    const laneKey = lane.toLowerCase();
    if (!scope.isHubLead && laneKey !== wantLane) continue;

    const ts = raw.ts.trim();
    const tsMs = Date.parse(ts);
    const agent = normStr(raw.agent);
    const text = normStr(raw.text);
    if (!text || !Number.isFinite(tsMs)) continue;

    candidates.push({
      ts,
      tsMs,
      lane,
      laneKey,
      agent,
      agentKey: agent.toLowerCase(),
      text,
      textKey: text.toLowerCase(),
      movedFromLegacy: normStr(raw.closeReason).toLowerCase() === CHAT_FYI_MOVED_REASON,
      closeIds: closeIdsOf(raw.closes),
    });
  }

  // Sort oldest-first so dedupe keeps the earliest record and Timeline interleaving is stable.
  candidates.sort((a, b) =>
    a.tsMs - b.tsMs ||
    a.laneKey.localeCompare(b.laneKey) ||
    a.agentKey.localeCompare(b.agentKey) ||
    a.textKey.localeCompare(b.textKey),
  );

  const seenCloseIds = new Set<string>();
  const seenExactKeys = new Set<string>();
  const lastSeenByBody = new Map<string, number>();
  const deduped: ChatFyiItem[] = [];

  for (const c of candidates) {
    const exactKey = `${wantTeam}\0${c.laneKey}\0${c.agentKey}\0${c.ts}\0${c.textKey}`;
    const bodyKey = `${wantTeam}\0${c.laneKey}\0${c.agentKey}\0${c.textKey}`;
    const dupClose = c.closeIds.some((id) => seenCloseIds.has(id));
    const prevBodyTs = lastSeenByBody.get(bodyKey);
    const dupWindow = prevBodyTs !== undefined && Math.abs(c.tsMs - prevBodyTs) <= CHAT_FYI_DEDUPE_WINDOW_MS;
    if (dupClose || seenExactKeys.has(exactKey) || dupWindow) continue;

    seenExactKeys.add(exactKey);
    lastSeenByBody.set(bodyKey, c.tsMs);
    for (const id of c.closeIds) seenCloseIds.add(id);

    const idSeed = c.closeIds[0] ? `close:${c.closeIds[0]}` : `${c.ts}:${c.laneKey}:${c.agentKey}:${deduped.length}:${c.textKey.slice(0, 48)}`;
    deduped.push({
      id: `fyi:${wantTeam}:${idSeed}`,
      ts: c.ts,
      tsMs: c.tsMs,
      team: wantTeam,
      lane: c.lane,
      agent: c.agent,
      text: c.text,
      movedFromLegacy: c.movedFromLegacy,
    });
  }

  const maxItems = typeof opts.maxItems === "number" && Number.isFinite(opts.maxItems) && opts.maxItems > 0
    ? Math.floor(opts.maxItems)
    : MAX_CHAT_FYI_ITEMS;
  return deduped.length > maxItems ? deduped.slice(-maxItems) : deduped;
}

/**
 * When older transcript pages are not loaded yet (`hasMore`), omit FYI rows strictly older
 * than the earliest loaded row so stale log lines do not pile up above "Load older messages".
 */
export function clipChatFyiToTimelineWindow<T extends { tsMs: number }>(
  items: readonly T[],
  rowTimes: readonly number[],
  hasMore: boolean,
): T[] {
  if (!hasMore || items.length === 0 || rowTimes.length === 0) return items.slice();
  let earliest = Infinity;
  for (const t of rowTimes) {
    if (Number.isFinite(t) && t < earliest) earliest = t;
  }
  if (!Number.isFinite(earliest)) return items.slice();
  return items.filter((item) => item.tsMs >= earliest);
}

export async function fetchChatFyiEntries(
  scope: ChatFyiScope | null | undefined,
  opts: { fetchImpl?: typeof fetch; signal?: AbortSignal; demo?: boolean } = {},
): Promise<{ ok: boolean; items: ChatFyiItem[]; skipped?: boolean }> {
  const isDemo = opts.demo ?? DEMO;
  if (isDemo || !scope || !normStr(scope.teamId) || (!scope.isHubLead && !normStr(scope.laneId))) {
    return { ok: true, items: [], skipped: true };
  }
  const doFetch = opts.fetchImpl ?? (typeof fetch === "function" ? fetch : null);
  if (!doFetch) return { ok: false, items: [] };
  try {
    const res = await doFetch(chatFyiEndpointUrl(scope), {
      cache: "no-store",
      signal: opts.signal,
    });
    if (!res.ok) return { ok: false, items: [] };
    const rows: unknown = await res.json();
    if (!Array.isArray(rows)) return { ok: false, items: [] };
    return { ok: true, items: selectChatFyiEntries(rows, scope) };
  } catch {
    return { ok: false, items: [] };
  }
}

export function useOneChatFyi(
  scope: ChatFyiScope | null | undefined,
  refreshKey?: unknown,
): readonly ChatFyiItem[] {
  const teamId = normStr(scope?.teamId);
  const laneId = normStr(scope?.laneId);
  const isHubLead = Boolean(scope?.isHubLead);
  const scopeKey = !DEMO && teamId && (isHubLead || laneId)
    ? `${teamId.toLowerCase()}::${isHubLead ? "*" : laneId.toLowerCase()}`
    : "";

  const [snapshot, setSnapshot] = useState<{ scopeKey: string; items: readonly ChatFyiItem[] }>({
    scopeKey: "",
    items: [],
  });
  const [pollTick, setPollTick] = useState(0);

  useEffect(() => {
    if (!scopeKey) return;
    const timer = setInterval(() => {
      if (typeof document === "undefined" || !document.hidden) setPollTick((n) => n + 1);
    }, CHAT_FYI_POLL_MS);
    const onVisible = () => {
      if (!document.hidden) setPollTick((n) => n + 1);
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [scopeKey]);

  useEffect(() => {
    if (!scopeKey) {
      setSnapshot({ scopeKey: "", items: [] });
      return;
    }
    setSnapshot((prev) => (prev.scopeKey === scopeKey ? prev : { scopeKey, items: [] }));

    const controller = new AbortController();
    let active = true;
    void fetchChatFyiEntries({ teamId, laneId, isHubLead }, { signal: controller.signal }).then((res) => {
      if (!active || controller.signal.aborted) return;
      if (res.ok) setSnapshot({ scopeKey, items: res.items });
    });

    return () => {
      active = false;
      controller.abort();
    };
  }, [scopeKey, teamId, laneId, isHubLead, refreshKey, pollTick]);

  return snapshot.scopeKey === scopeKey ? snapshot.items : [];
}
