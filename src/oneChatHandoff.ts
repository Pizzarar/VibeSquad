// Pure helpers for presenting a project's Overlord / lead chat as one continuous conversation
// across lead handoffs: predecessor chain resolution, handoff boot-prompt hiding, segment joining,
// and stable mount keys so live handoffs hold scroll position and unsent drafts.

export type HandoffAgentLike = {
  id: string;
  provider?: string;
  model?: string | null;
  title?: string | null;
  createdAt?: string;
  labels?: Record<string, string | undefined>;
};

export type HandoffEntryLike = {
  item?: any;
  sourceAgentId?: string;
  timestamp?: string;
  seqStart?: number;
  turnOwner?: string;
  turnOwnerQueued?: boolean;
  turnEnd?: boolean;
  ownerBoundary?: boolean;
  oneChatAck?: unknown;
  commitments?: unknown;
};

export type HandoffSegment<T extends HandoffEntryLike = HandoffEntryLike> = {
  agentId: string;
  entries: T[];
  isHandoffSuccessor?: boolean;
  /** True only when `entries` is known to start at the beginning of the agent's transcript (no older pages). */
  startsAtBeginning?: boolean;
  fallbackTimestamp?: string;
  /** Default "handoff" (quiet pickup line). Use "provider_switch" for non-handoff restarts / provider switches. */
  divider?: "handoff" | "provider_switch";
  switchLabel?: string;
};

export type LeadPredecessorLink = {
  id: string;
  kind: "handoff" | "provider_switch";
};

export const HANDOFF_PICKUP_LABEL = "Overlord picked up where it left off";
export const MAX_INITIAL_EMPTY_HOPS = 5;
export const MAX_CHAIN_LENGTH = 50;

const LEAD_ROLES = new Set(["lead", "former-lead", "old-lead", "retired"]);

function labelsOf(agent: HandoffAgentLike | null | undefined): Record<string, string> {
  const raw = agent?.labels;
  if (!raw || typeof raw !== "object") return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") out[k] = v;
  }
  return out;
}

function laneOf(labels: Record<string, string>): string {
  return (labels.lane || labels.lead || "").trim().toLowerCase();
}

function teamOf(labels: Record<string, string>): string {
  return (labels.team || "").trim().toLowerCase();
}

/** Returns the handoff predecessor agent id if `agent` was created by a lead handoff. */
export function handoffPredecessorIdOf(agent: HandoffAgentLike | null | undefined): string | undefined {
  if (!agent) return undefined;
  const from = (labelsOf(agent)["vs.handoff-from"] ?? "").trim();
  if (!from || from === "start-brainstorm" || from === agent.id) return undefined;
  return from;
}

export function isLeadAgentRole(role: string | undefined): boolean {
  return LEAD_ROLES.has((role ?? "").trim().toLowerCase());
}

/** Also supports non-handoff provider switches / brainstorm restarts stamped with vs.restarted-from. */
export function restartPredecessorIdOf(agent: HandoffAgentLike | null | undefined): string | undefined {
  if (!agent) return undefined;
  const from = (labelsOf(agent)["vs.restarted-from"] ?? "").trim();
  if (!from || from === "start-brainstorm" || from === agent.id) return undefined;
  return from;
}

/**
 * Resolve a lead's immediate predecessor across handoffs (`vs.handoff-from`) and restarts /
 * provider switches (`vs.restarted-from`).
 * - A provider switch (`vs.restart-reason === "provider-switch"`) with `vs.restarted-from` wins
 *   over any stale inherited `vs.handoff-from` copied from the previous lead.
 * - Otherwise prefer `vs.handoff-from`, falling back to `vs.restarted-from`.
 */
export function leadPredecessorLinkOf(agent: HandoffAgentLike | null | undefined): LeadPredecessorLink | undefined {
  if (!agent) return undefined;
  const labels = labelsOf(agent);
  const restarted = restartPredecessorIdOf(agent);
  const handoff = handoffPredecessorIdOf(agent);
  if (restarted && labels["vs.restart-reason"] === "provider-switch") {
    return { id: restarted, kind: "provider_switch" };
  }
  if (handoff) return { id: handoff, kind: "handoff" };
  if (restarted) return { id: restarted, kind: "provider_switch" };
  return undefined;
}

/**
 * Labels for a provider-switch successor: drops any stale inherited `vs.handoff-from`
 * so `vs.restarted-from` (the agent actually replaced) stays authoritative.
 */
export function providerSwitchLabels(
  nextLabels: Record<string, string | undefined>,
  replacedAgentId: string,
  opts?: { modelDerived?: boolean },
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(nextLabels)) {
    if (k === "vs.handoff-from" || k === "vs.profile-derived" || typeof v !== "string") continue;
    out[k] = v;
  }
  out["vs.restarted-from"] = replacedAgentId;
  out["vs.restart-reason"] = "provider-switch";
  out["profile-override"] = "1";
  if (opts?.modelDerived) out["vs.profile-derived"] = "model";
  return out;
}

/** True when `candidate` is a lead from the exact same team and lane as `current`. Never crosses projects. */
export function isSameLeadLane(
  current: HandoffAgentLike | null | undefined,
  candidate: HandoffAgentLike | null | undefined,
): boolean {
  if (!current || !candidate) return false;
  const cur = labelsOf(current);
  const cand = labelsOf(candidate);
  const curTeam = teamOf(cur);
  const candTeam = teamOf(cand);
  if (!curTeam || !candTeam || curTeam !== candTeam) return false;
  const curLane = laneOf(cur);
  const candLane = laneOf(cand);
  if (!curLane || !candLane || curLane !== candLane) return false;
  const candRole = (cand.role ?? "").trim().toLowerCase();
  return LEAD_ROLES.has(candRole);
}

/**
 * Stable React mount key for a lead chat so a live handoff in the same project & lane
 * keeps AgentDrawer + Timeline mounted (no blank/flash, scroll holds, draft survives).
 * Switching projects or lanes always produces a different key.
 */
export function handoffMountKey(agent: HandoffAgentLike | null | undefined): string {
  if (!agent) return "";
  const l = labelsOf(agent);
  const role = (l.role ?? "").trim().toLowerCase();
  const team = teamOf(l);
  const lane = laneOf(l);
  if (LEAD_ROLES.has(role) && team && lane) {
    return `lead-chat:${team}:${lane}`;
  }
  return agent.id;
}

/** True when `item` is explicit non-owner agent/system traffic rather than a plain boot or owner input. */
function isTrafficItem(item: any): boolean {
  if (!item || typeof item !== "object" || item.type !== "user_message") return false;
  return Boolean(
    item.owner === false ||
    (typeof item.senderId === "string" && item.senderId) ||
    item.serverPing === true ||
    (typeof item.origin === "string" && item.origin) ||
    item.resume === true,
  );
}

// Narrow text patterns ONLY for legacy transcripts where structured handoff metadata is missing.
// Never matches an owner message that merely mentions a handoff or packet in prose.
const SERVER_BOOT_PREFIX_RE =
  /^You are .+, the successor lead for lane `[^`\n]+` \(handoff trigger=[^\n)]+\)/;
const SERVER_PACKET_OPEN_RE = /(?:^|\n)--- BEGIN HANDOFF PACKET \([^)\n]+\) ---(?:\n|$)/;
const SERVER_PACKET_CLOSE_RE = /(?:^|\n)--- END HANDOFF PACKET ---(?:\n|$)/;
const CLIENT_BOOT_PREFIX_RE =
  /^You are the successor lead for the .+ lane \(ord\d+\)\. Read the handoff packet at .+ first, then continue the lane\./;

/** Narrow fallback matcher for legacy server (`server/lead-handoff.mjs`) and client (`src/leadSuccessor.ts`) boot prompts. */
export function isHandoffBootPromptText(text: string): boolean {
  if (typeof text !== "string" || !text.trim()) return false;
  const t = text.trimStart();
  if (SERVER_BOOT_PREFIX_RE.test(t)) return true;
  if (CLIENT_BOOT_PREFIX_RE.test(t)) return true;
  if (SERVER_PACKET_OPEN_RE.test(t) && SERVER_PACKET_CLOSE_RE.test(t)) {
    // Require the standard packet envelope near the start or preceded by the successor header
    // so quoting packet markers deep inside a normal message never hides it.
    const idx = t.search(SERVER_PACKET_OPEN_RE);
    return idx >= 0 && (idx === 0 || /^You are /i.test(t));
  }
  return false;
}

/**
 * True when `entry` is a lead handoff boot prompt that must never render as a chat message.
 * Structured metadata wins:
 * - An explicit owner message (`item.owner === true`) is NEVER hidden.
 * - Agent traffic (`senderId` / `serverPing` / `origin` / `resume`) is left to backstage folding.
 * - The first plain prompt of an agent created by a handoff (`vs.handoff-from`) is hidden.
 * - For legacy transcripts lacking `vs.handoff-from`, only the narrow boot-prompt pattern matches.
 */
export function isHandoffBootEntry(
  entry: HandoffEntryLike | null | undefined,
  opts: { agentIsHandoffSuccessor?: boolean; isFirstUserMessage?: boolean; startsAtBeginning?: boolean } = {},
): boolean {
  const it = entry?.item;
  if (!it || typeof it !== "object" || it.type !== "user_message") return false;
  if (it.owner === true) return false;
  if (isTrafficItem(it)) return false;
  if (opts.agentIsHandoffSuccessor && opts.isFirstUserMessage && opts.startsAtBeginning !== false) {
    return true;
  }
  return typeof it.text === "string" && isHandoffBootPromptText(it.text);
}

/** True when an entry is a real owner message or a visible Overlord reply (not backstage/boot/divider). */
export function isRealConversationEntry(
  entry: HandoffEntryLike | null | undefined,
  opts: { agentIsHandoffSuccessor?: boolean; isFirstUserMessage?: boolean; startsAtBeginning?: boolean } = {},
): boolean {
  const it = entry?.item;
  if (!it || typeof it !== "object") return false;
  if (it.type === "handoff_pickup" || it.type === "provider_switch") return false;
  if (isHandoffBootEntry(entry, opts)) return false;
  if (it.type === "user_message") {
    if (it.owner === false) return false;
    if (isTrafficItem(it)) return false;
    if (entry?.turnOwner && entry.turnOwner !== "owner") return false;
    return true;
  }
  if (it.type === "assistant_message") {
    if (entry?.turnOwner && entry.turnOwner !== "owner") return false;
    return true;
  }
  return false;
}

/** Returns true when a segment has at least one real owner or Overlord message after hiding handoff prompts. */
export function segmentHasRealConversation(
  entries: readonly HandoffEntryLike[],
  agentIsHandoffSuccessor = false,
  startsAtBeginning = false,
): boolean {
  let seenUser = false;
  const atStart = startsAtBeginning === true;
  for (const e of entries) {
    const isUser = e.item?.type === "user_message";
    const isFirstUserMessage = atStart && isUser && !seenUser;
    if (isUser) seenUser = true;
    if (isRealConversationEntry(e, { agentIsHandoffSuccessor, isFirstUserMessage, startsAtBeginning: atStart })) return true;
  }
  return false;
}

/**
 * Strip handoff boot prompt entries from a single lead's timeline, tagging remaining entries
 * with `sourceAgentId` (when supplied) and returning the boot prompt's timestamp for the quiet divider.
 */
export function stripHandoffBootEntries<T extends HandoffEntryLike>(
  entries: readonly T[],
  opts: { agentId?: string; agentIsHandoffSuccessor?: boolean; startsAtBeginning?: boolean } = {},
): { entries: T[]; pickupTimestamp?: string } {
  const out: T[] = [];
  let seenUser = false;
  let pickupTimestamp: string | undefined;
  const atStart = opts.startsAtBeginning === true;
  for (const entry of entries) {
    const isUser = entry.item?.type === "user_message";
    const isFirstUserMessage = atStart && isUser && !seenUser;
    if (isUser) seenUser = true;
    if (isHandoffBootEntry(entry, { agentIsHandoffSuccessor: opts.agentIsHandoffSuccessor, isFirstUserMessage, startsAtBeginning: atStart })) {
      if (!pickupTimestamp && typeof entry.timestamp === "string" && entry.timestamp) {
        pickupTimestamp = entry.timestamp;
      }
      continue;
    }
    out.push(opts.agentId && entry.sourceAgentId !== opts.agentId ? { ...entry, sourceAgentId: opts.agentId } : entry);
  }
  return { entries: out, pickupTimestamp };
}

/** True when a timeline entry is a conversation boundary between agents (`provider_switch` or `handoff_pickup`). */
export function isConversationBoundary(entry: HandoffEntryLike | null | undefined): boolean {
  const t = entry?.item?.type;
  return t === "provider_switch" || t === "handoff_pickup";
}

/** Build the quiet one-line divider shown when a successor lead picked up a conversation. */
export function handoffPickupEntry(opts: {
  agentId: string;
  timestamp?: string;
  label?: string;
}): HandoffEntryLike {
  return {
    item: {
      type: "handoff_pickup",
      label: opts.label || HANDOFF_PICKUP_LABEL,
      agentId: opts.agentId,
    },
    ...(opts.timestamp ? { timestamp: opts.timestamp } : {}),
    seqStart: -1,
    sourceAgentId: opts.agentId,
  };
}

/**
 * Join lead timeline segments (ordered oldest -> newest) into a single continuous transcript.
 * - Hides handoff boot prompts from each segment.
 * - Tags every entry with its `sourceAgentId` so keys and backstage runs never collide across leads.
 * - Quietly skips empty segments (e.g. a predecessor whose transcript is gone) without emitting double dividers.
 * - Places one quiet `handoff_pickup` divider between adjacent non-empty handoff segments.
 */
export function joinHandoffSegments<T extends HandoffEntryLike>(
  segments: readonly HandoffSegment<T>[],
): T[] {
  const out: T[] = [];
  let hasContentBefore = false;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const { entries: cleaned, pickupTimestamp } = stripHandoffBootEntries(seg.entries, {
      agentId: seg.agentId,
      agentIsHandoffSuccessor: seg.isHandoffSuccessor,
      startsAtBeginning: seg.startsAtBeginning === true,
    });
    const isLatest = i === segments.length - 1;
    // Skip empty/gone predecessors quietly so we never render orphan or stacked dividers.
    if (cleaned.length === 0 && !isLatest) continue;
    if (cleaned.length === 0 && !pickupTimestamp && !hasContentBefore) continue;

    if (hasContentBefore && (cleaned.length > 0 || pickupTimestamp)) {
      const divider =
        seg.divider === "provider_switch"
          ? ({ item: { type: "provider_switch", label: seg.switchLabel || "new provider" }, seqStart: -1, sourceAgentId: seg.agentId } as T)
          : (handoffPickupEntry({
              agentId: seg.agentId,
              timestamp: pickupTimestamp ?? seg.fallbackTimestamp ?? cleaned[0]?.timestamp,
            }) as T);
      out.push(divider);
    }

    out.push(...cleaned);
    if (cleaned.length > 0) hasContentBefore = true;
  }

  return out;
}

/**
 * Only fetch a predecessor segment once the current lead's own timeline has loaded cleanly
 * without errors and reached its beginning (`hasMore === false`).
 */
export function shouldFetchPredecessor(opts: {
  currentLoaded: boolean;
  currentLoadedMatchesAgent: boolean;
  currentHasMore: boolean;
  hasError: boolean;
}): boolean {
  return (
    opts.currentLoaded &&
    opts.currentLoadedMatchesAgent &&
    !opts.currentHasMore &&
    !opts.hasError
  );
}

/**
 * Only splice predecessor segments ahead of the current lead when the current lead has reached
 * its beginning (`hasMore === false`). During an in-flight live handoff (before the new lead's
 * snapshot lands and while no error is shown and current entries are empty), keep the carried
 * direct predecessor visible so the screen does not flash blank.
 */
export function shouldShowPredecessorSegments(opts: {
  currentLoaded: boolean;
  currentLoadedMatchesAgent: boolean;
  currentHasMore: boolean;
  currentEntryCount: number;
  hasError: boolean;
}): boolean {
  if (opts.currentLoadedMatchesAgent) return !opts.currentHasMore;
  return opts.currentLoaded && opts.currentEntryCount === 0 && !opts.hasError;
}

/**
 * True only when a tail response still belongs to the active request, chain generation,
 * and currently mounted agent. Stale, superseded, unmounted, or wrong-agent responses
 * must never commit entries, mark loading complete, or clobber errors.
 */
export function isAuthoritativeTailResponse(opts: {
  alive: boolean;
  targetAgentId: string;
  currentAgentId: string;
  gen: number;
  currentGen: number;
  reqId: number;
  latestReqId: number;
}): boolean {
  return (
    opts.alive &&
    opts.targetAgentId === opts.currentAgentId &&
    opts.gen === opts.currentGen &&
    opts.reqId >= opts.latestReqId
  );
}

/**
 * Clear an in-flight legacy predecessor fetch marker on effect cleanup when the fetch was
 * cancelled before settling, while preserving the marker after a committed fetch so
 * subsequent state updates do not trigger duplicate fetch loops.
 */
export function cleanupLegacyPredMarker(
  currentMarker: string | null,
  fetchKey: string,
  settled: boolean,
): string | null {
  if (!settled && currentMarker === fetchKey) return null;
  return currentMarker;
}

export type TimelineCursorLike = { epoch?: string; seq?: number } | null | undefined;

/** True when two timeline cursors refer to the same epoch and sequence boundary. */
export function sameTimelineCursor(a: TimelineCursorLike, b: TimelineCursorLike): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.seq === b.seq && (a.epoch ?? "") === (b.epoch ?? "");
}

/** Extract an explicit error string from a timeline response object (including HTTP 200 `{ error }` payloads). */
export function timelinePageError(page: unknown): string | null {
  if (!page || typeof page !== "object") return "Invalid timeline response";
  const p = page as { error?: unknown; payload?: { error?: unknown } };
  if (p.error != null && p.error !== false && p.error !== "") return String(p.error);
  if (p.payload?.error != null && p.payload.error !== false && p.payload.error !== "") return String(p.payload.error);
  return null;
}

/**
 * Validate a timeline page payload before treating it as history or end-of-history.
 * Error objects and payloads lacking an `entries` array MUST NOT be misread as an empty page.
 */
export function extractTimelinePageEntries<T = unknown>(
  page: unknown,
): { ok: true; entries: T[] } | { ok: false; error: string } {
  const err = timelinePageError(page);
  if (err) return { ok: false, error: err };
  const p = page as { entries?: unknown; payload?: { entries?: unknown } };
  if (Array.isArray(p.entries)) return { ok: true, entries: p.entries as T[] };
  if (Array.isArray(p.payload?.entries)) return { ok: true, entries: p.payload.entries as T[] };
  return { ok: false, error: "the server's reply had no chat history in it" };
}

/**
 * True only when an older-page (`loadMore`) response still matches the active request owner,
 * chain/predecessor generations, current mounted & loaded agent, and (when checked) unchanged cursor.
 */
export function isAuthoritativeLoadMoreResponse(opts: {
  reqId: number;
  latestReqId: number;
  gen: number;
  currentGen: number;
  predGen?: number;
  currentPredGen?: number;
  targetAgentId: string;
  currentAgentId: string;
  loadedAgentId: string | null;
  expectedCursor?: TimelineCursorLike;
  currentCursor?: TimelineCursorLike;
  checkCursor?: boolean;
}): boolean {
  if (opts.reqId !== opts.latestReqId) return false;
  if (opts.gen !== opts.currentGen) return false;
  if (opts.predGen !== undefined && opts.predGen !== opts.currentPredGen) return false;
  if (opts.targetAgentId !== opts.currentAgentId) return false;
  if (opts.loadedAgentId !== opts.targetAgentId) return false;
  if (opts.checkCursor && !sameTimelineCursor(opts.expectedCursor, opts.currentCursor)) return false;
  return true;
}
