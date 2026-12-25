// The "everything that needs you" list behind a team's pink badge: which rows exist, and which
// clear/snooze call each kind maps to. Pure (deps injected) so tests drive it with fixtures.
import type { PaseoAgent } from "./agentTypes";
import { isLocallyHidden, isMarkedUnread } from "./attentionLocal.ts";
import { BORING_STALL_SECONDS, boringNeedsYouStall, formatToolMinutes, shortToolName } from "./boringHeaderStrip.ts";
import { parseScopedChatAskId } from "./decisionLogic.ts";
import type { Member } from "./teams.ts";

export const LATER_MS = 2 * 3_600_000;

export type ItemKind = "permission" | "label" | "unread" | "error" | "stalled" | "finished";

export type AttentionItem = {
  id: string;
  agent: PaseoAgent;
  who: string;
  reason: string;
  kind: ItemKind;
  /** Pending permission that can be answered with one tap (plain allow/deny, no questions or plan). */
  quickPermission?: { requestId: string };
};

export type AttentionDeps = {
  clearNeedsYou: (agent: PaseoAgent) => Promise<void>;
  snoozeNeedsYou: (agent: PaseoAgent, ms: number) => Promise<void>;
  clearAgentAttention: (agentId: string) => Promise<void>;
  respondToPermission: (agentId: string, requestId: string, response: Record<string, unknown>) => Promise<void>;
  snoozeLocal: (id: string, untilMs: number) => void;
  dismissLocal: (id: string, signature: string) => void;
  clearUnreadLocal: (id: string) => void;
  now: () => number;
  /** Re-derive badges when a local snooze expires. */
  after: (ms: number, fn: () => void) => void;
  refresh: () => void;
};

const whoOf = (a: PaseoAgent) => a.title ?? a.id.slice(0, 8);

export function kindOfAttention(m: Pick<Member, "agent" | "attention">): ItemKind | null {
  const { agent, attention: att } = m;
  if (agent.archivedAt || agent.archived || agent.status === "closed") return null;
  if (!att) return null;
  if (att.tone === "permission") return "permission";
  if (att.tone === "needs-you") return isMarkedUnread(m.agent.id) && att.reason === "marked unread" ? "unread" : "label";
  if (att.tone !== "error") return "finished";
  // An idle agent may retain error attention from before its latest turn or update.
  if (agent.status === "idle") {
    const errorAt = Date.parse(agent.attentionTimestamp ?? "");
    if (Date.parse(agent.updatedAt ?? "") > errorAt || Date.parse(agent.lastUserMessageAt ?? "") > errorAt) return null;
  }
  return "error";
}

const ORDER: Record<ItemKind, number> = { permission: 0, label: 1, unread: 2, error: 3, stalled: 4, finished: 5 };

/** Dismissing a stall hides it only until the agent shows new activity (its updatedAt moves). */
export const stalledSignature = (a: PaseoAgent) => `stalled:${a.updatedAt ?? ""}`;

/**
 * R4-1 switch (docs/UX_REVIEW_R4.md): stalled agents count in the Needs-you list, count and badges. The interim unit held this at false
 * while tool-in-flight was client-only (the count flickered when an agent was opened); the server now reports the oldest open tool call
 * on the agent payload (openToolSince / openToolName / openToolTimeoutMs), so every client reads the same answer. The 90s `st-stalled`
 * glyph in the tree/Workers tab is unaffected.
 */
export const STALLED_IN_NEEDS_YOU = true;

/** The oldest open tool call, from the server fields on the agent payload (the runner is the only backend); absent/null = none in flight. */
export function openToolOf(a: PaseoAgent, now: number): { seconds: number; name: string | null; timeoutMs: number | null } | null {
  if (a.openToolSince == null || !Number.isFinite(a.openToolSince)) return null;
  const timeoutMs = a.openToolTimeoutMs != null && Number.isFinite(a.openToolTimeoutMs) && a.openToolTimeoutMs > 0 ? a.openToolTimeoutMs : null;
  return { seconds: Math.max(0, Math.floor((now - a.openToolSince) / 1000)), name: a.openToolName || null, timeoutMs };
}

const mins = (s: number) => (s >= 120 ? `${Math.round(s / 60)}m` : `${s}s`);

/**
 * The R4-1 stall rule (boringNeedsYouStall) on one agent, or null: running with nothing pending AND either no update for 10m with no tool
 * in flight ("Stalled: no update for 12m"), or its oldest open tool call past its ceiling, the tool's own timeout else 60m
 * ("Tool Bash running 61m").
 */
export function stalledReason(a: PaseoAgent, now: number): string | null {
  const updated = Date.parse(a.updatedAt ?? "");
  // A missing / invalid updatedAt only rules out the "quiet" branch (idle 0); the tool-ceiling branch does not read it.
  const idle = Number.isNaN(updated) ? 0 : Math.max(0, Math.floor((now - updated) / 1000));
  const tool = openToolOf(a, now);
  const stall = boringNeedsYouStall({
    status: a.status,
    hasPendingPermission: !!a.pendingPermissions?.length,
    idleSeconds: idle,
    toolRunningSeconds: tool?.seconds ?? null,
    toolCeilingSeconds: tool?.timeoutMs != null ? tool.timeoutMs / 1000 : null,
  });
  if (!stall) return null;
  if (stall.kind === "tool") return `Tool ${tool?.name ? `${shortToolName(tool.name)} ` : ""}running ${formatToolMinutes(stall.toolSeconds)}`;
  return `Stalled: no update for ${mins(stall.idleSeconds)}`;
}

/**
 * Everything that needs the owner. Pass `now` to also list running agents that went quiet as `stalled`
 * (opt-in: badges and the other queues keep counting only what Paseo/labels flag).
 */
/**
 * `vs pin hide` sets lane.hidden === true: such a lane's agents never produce rows (standing / bug / audit lanes are created hidden: true but the Trinity stays visible, so they are excluded).
 * The lane-role checks mirror teams.ts (isHubLane, laneKindOf, findBugLane, findAuditLane) inline: a runtime import of teams.ts would break the test fixtures that transpile this file alone.
 */
const BUG_FALLBACK_IDS = ["bug-runner", "bug-chaser"];
const AUDIT_FALLBACK_IDS = ["perfection"];
type LaneLike = { id: string; kind?: string; bug?: boolean; hub?: boolean };
const kindOfLane = (l: LaneLike): "bug" | "audit" | undefined => (l.kind === "bug" || l.kind === "audit" ? l.kind : l.bug === true ? "bug" : undefined);
const kindLaneIdCache = new WeakMap<object, { len: number; bug: string | undefined; audit: string | undefined; byId: Map<string, LaneLike> }>();
function cachedLaneMeta(lanes: LaneLike[]) {
  let c = kindLaneIdCache.get(lanes);
  if (!c || c.len !== lanes.length) {
    const scan = (kind: "bug" | "audit", fallback: string[]) =>
      (lanes.find((l) => kindOfLane(l) === kind) ?? lanes.find((l) => kindOfLane(l) === undefined && fallback.includes(l.id)))?.id;
    const byId = new Map<string, LaneLike>();
    for (const l of lanes) {
      if (l.id) {
        const key = l.id.toLowerCase();
        if (!byId.has(key)) byId.set(key, l);
      }
      const aliases = (l as { aliases?: string[] }).aliases;
      if (aliases) {
        for (const a of aliases) {
          if (a) {
            const key = a.toLowerCase();
            if (!byId.has(key)) byId.set(key, l);
          }
        }
      }
    }
    c = { len: lanes.length, bug: scan("bug", BUG_FALLBACK_IDS), audit: scan("audit", AUDIT_FALLBACK_IDS), byId };
    kindLaneIdCache.set(lanes, c);
  }
  return c;
}
const inExplicitlyHiddenLane = (m: Member): boolean => {
  const id = m.laneId?.toLowerCase();
  if (!id || !m.team?.lanes) return false;
  const lanes = m.team.lanes as LaneLike[];
  const meta = cachedLaneMeta(lanes);
  const lane = meta.byId.get(id) as (LaneLike & { hidden?: boolean; standing?: boolean }) | undefined;
  if (lane?.hidden !== true || lane.hub || lane.standing || kindOfLane(lane)) return false;
  // Legacy hub / bug / audit lanes carry no flag, only a fallback id.
  const legacyHub = !lanes.some((l) => l.hub === true) && lane.id === m.team.id;
  return !(legacyHub || meta.bug === lane.id || meta.audit === lane.id);
};

/**
 * idea-3140 Q1: a worker's own error goes to its lane lead, not the owner. It reaches Needs-you when there is no live lead in the lane, the server did not relay it to the lead (no `vs.err-relayed` label), or the lead escalated it. "Escalated" has no data path here (a lead's `vs log needs-you` lives in
 * the decision log, not on the agent payload, and names no worker), so it is always false: GAP, an escalated worker error stays off the list
 * until the lead's own needs-you row shows. Leads, Buddies and hub/Trinity agents are not workers; their errors stay as before.
 * `peers` = the lane's members when `members` is a partial slice (a single worker, a pin's workers); defaults to `members`.
 */
export function hasLiveLead(m: Member, peers: readonly Member[]): boolean {
  const lane = m.laneId?.toLowerCase();
  return peers.some(
    (p) =>
      p.kind === "lead" && p.team?.id === m.team?.id && p.laneId?.toLowerCase() === lane &&
      !p.agent.archivedAt && !p.agent.archived && p.agent.status !== "closed",
  );
}

/**
 * A worker error the owner's Needs-you skips: the lane has a live lead AND the server relayed the failure to it (`vs.err-relayed` label,
 * set in agent-duties relayWorkerFailure). Without that delivery the owner row stays. One rule for the list, pin counts, Decision Desk and badges.
 */
export function errorRoutedToLead(m: Member, peers: readonly Member[]): boolean {
  const labels = (m.agent.labels ?? {}) as Record<string, string>;
  // rn-611ac7156849 H1/M1/M2: the stamp names the failed turn it relayed; a different (later) failed turn is not delivered.
  const stamp = labels["vs.err-relayed"];
  const turn = (m.agent as { errorTurnId?: string }).errorTurnId;
  return m.kind === "worker" && kindOfAttention(m) === "error" && !!stamp && !!turn && stamp === turn && hasLiveLead(m, peers);
}

export function attentionItems(members: Member[], now?: number, peers: readonly Member[] = members): AttentionItem[] {
  const out: AttentionItem[] = [];
  for (const m of members) {
    // Retired leads and archived/closed agents never need you (same rule as the badge counts).
    if (m.kind === "old-lead" || m.agent.archivedAt || m.agent.archived || m.agent.status === "closed") continue;
    if (inExplicitlyHiddenLane(m)) continue;
    let kind = kindOfAttention(m);
    let reason = m.attention?.reason ?? "";
    if (STALLED_IN_NEEDS_YOU && !kind && now !== undefined && !m.attention && !isLocallyHidden(m.agent.id, stalledSignature(m.agent), now)) {
      const stalled = stalledReason(m.agent, now);
      if (stalled) (kind = "stalled"), (reason = stalled);
    }
    if (!kind) continue;
    if (kind === "error" && errorRoutedToLead(m, peers)) continue; // routesToOwner(quietFold.ts) with escalated=false, inlined: test harnesses transpile this file alone
    const item: AttentionItem = { id: m.agent.id, agent: m.agent, who: whoOf(m.agent), reason, kind };
    if (kind === "permission") {
      const p = m.agent.pendingPermissions?.[0] as { id?: string; kind?: string } | undefined;
      if (p?.id && p.kind !== "question" && p.kind !== "plan") item.quickPermission = { requestId: p.id };
    }
    out.push(item);
  }
  return out.sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
}

/** When this item started needing the owner: the `needs-you-at` stamp (label items), else the agent's last update. */
export function itemSince(item: AttentionItem): number | null {
  const a = item.agent as PaseoAgent & { lastActivityAt?: string | null };
  const labels = (a.labels ?? {}) as Record<string, string>;
  const stamp = item.kind === "label" ? Date.parse(labels["needs-you-at"] ?? "") : NaN;
  const permStamp = item.kind === "permission" ? Date.parse((a.pendingPermissions?.[0] as { timestamp?: string } | undefined)?.timestamp ?? "") : NaN;
  const attStamp = Date.parse(a.attentionTimestamp ?? "");
  const t = !Number.isNaN(stamp) ? stamp
    : !Number.isNaN(permStamp) ? permStamp
    : !Number.isNaN(attStamp) ? attStamp
    : Date.parse(a.updatedAt ?? a.lastActivityAt ?? "");
  return Number.isNaN(t) ? null : t;
}

/** "4m", "2h", "3d" (under a minute: "now"; unknown: ""). */
export function formatAge(since: number | null, now: number): string {
  if (since == null) return "";
  const m = Math.max(0, Math.floor((now - since) / 60_000));
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h`;
  return `${Math.floor(m / 1440)}d`;
}

/** The squad-wide "Needs you" queue: permissions first, then everything else oldest first (unknown age last). */
export function squadQueue(members: Member[]): AttentionItem[] {
  const keyed = attentionItems(members).map((item) => ({ item, since: itemSince(item) ?? Infinity }));
  const rank = (i: AttentionItem) => (i.kind === "permission" ? 0 : 1);
  return keyed.sort((a, b) => rank(a.item) - rank(b.item) || (a.since === b.since ? 0 : a.since - b.since)).map((k) => k.item);
}

/** Items the badge counts (finished ones are listed but not counted). */
export const isCountedAttention = (item: AttentionItem): boolean => item.kind !== "finished";
export const countedItems = (items: AttentionItem[]) => items.filter(isCountedAttention);

/**
 * R3.2: THE Needs-you count (list rows, sidebar badges). One source so the heading never differs from the badges' sum:
 * counted kinds only (finished excluded), stalled only past the 10-minute / no-tool-in-flight rule.
 */
export const needsYouCount = (members: Member[], now?: number): number => countedItems(attentionItems(members, now)).length;

/**
 * R5-2: THE squad-wide Needs-you number: the sum of needsYouCount over every project view. The Needs-you heading count, the tab title and
 * the favicon dot all read this with the same `now`, so they cannot disagree (stalled agents included).
 */
export const needsYouTotal = (views: ReadonlyArray<{ members: Member[] }>, now: number): number =>
  views.reduce((n, v) => n + needsYouCount(v.members, now), 0);

/**
 * Stalled items alone (R3.2). Pin/lane `needsYou` fields count labelled/permission/error items without `now`; a stalled agent is never
 * among those (stalled needs no existing attention), so `pin.needsYou + stalledCount(members, now) == needsYouCount(members, now)`.
 */
export const stalledCount = (members: Member[], now: number): number =>
  attentionItems(members, now).filter((i) => i.kind === "stalled").length;

/**
 * R3.2 glyph states for a worker dot. `stalled` (full amber ring) = exactly what Needs-you lists as stalled (10m quiet, or a tool call past its
 * ceiling); `quiet` (faint dashed ring) = running, nothing pending, no tool in flight, no update for BORING_STALL_SECONDS (90s) but not yet Needs-you.
 */
export function glyphStatusOf(a: PaseoAgent, now: number): string | undefined {
  if (stalledReason(a, now)) return "stalled";
  if (a.status !== "running" || a.pendingPermissions?.length || openToolOf(a, now)) return a.status;
  const updated = Date.parse(a.updatedAt ?? "");
  return !Number.isNaN(updated) && (now - updated) / 1000 >= BORING_STALL_SECONDS ? "quiet" : a.status;
}

/** A worker the Needs-you list shows as stalled (10m rule or hung tool). */
export const isNeedsYouStalled = (m: Member, now: number): boolean => stalledCount([m], now) > 0; // stalled is never an error: no peers needed

/** A worker that counts toward Needs-you (permission, pick, error, label, stalled; not `finished`): it gets its own tree row instead of folding. */
export const isInNeedsYou = (m: Member, now: number, peers?: readonly Member[]): boolean => attentionItems([m], now, peers ?? [m]).some(isCountedAttention);

const signatureOf = (a: PaseoAgent, kind: ItemKind) =>
  kind === "error" && a.status === "error" ? (a.lastError ?? "error") : (a.attentionReason ?? "attention");

export async function clearItem(item: AttentionItem, d: AttentionDeps): Promise<void> {
  switch (item.kind) {
    case "label":
      return d.clearNeedsYou(item.agent);
    case "unread":
      d.clearUnreadLocal(item.id);
      return d.refresh();
    case "stalled":
      d.dismissLocal(item.id, stalledSignature(item.agent));
      return d.refresh();
    case "error":
    case "finished":
      // Hide locally first so the badge drops at once; Paseo's clear covers requiresAttention.
      d.dismissLocal(item.id, signatureOf(item.agent, item.kind));
      d.refresh();
      return d.clearAgentAttention(item.id);
    case "permission":
      throw new Error("permissions are answered with Approve / Deny, not cleared");
  }
}

export async function laterItem(item: AttentionItem, d: AttentionDeps): Promise<void> {
  if (item.kind === "label") return d.snoozeNeedsYou(item.agent, LATER_MS);
  d.snoozeLocal(item.id, d.now() + LATER_MS);
  d.refresh();
  d.after(LATER_MS + 50, d.refresh);
}

export async function answerItem(item: AttentionItem, behavior: "allow" | "deny", d: AttentionDeps): Promise<void> {
  if (!item.quickPermission) throw new Error("this request needs the chat");
  return d.respondToPermission(item.id, item.quickPermission.requestId, { behavior });
}

/** Clear all: everything clearable. Permissions are left for an explicit Approve/Deny. */
export async function clearAll(items: AttentionItem[], d: AttentionDeps): Promise<{ cleared: number; failed: number }> {
  let cleared = 0;
  let failed = 0;
  await Promise.all(
    items
      .filter((i) => i.kind !== "permission")
      .map((i) =>
        clearItem(i, d).then(
          () => void cleared++,
          () => void failed++,
        ),
      ),
  );
  return { cleared, failed };
}

type Labels = Record<string, string>;

/**
 * Show `labels` at once, then roll back only the keys we changed, and only if they still hold our value.
 * Other fields, live daemon pushes and queued updates are never touched.
 */
export async function applyLabelsOptimistic(
  labels: Labels,
  io: { get: () => Labels | undefined; patch: (fn: (cur: Labels) => Labels) => void; send: () => Promise<void> },
): Promise<void> {
  const prev = io.get() ?? {};
  const changed = Object.keys(labels).filter((k) => prev[k] !== labels[k]);
  io.patch((cur) => ({ ...cur, ...labels }));
  try {
    await io.send();
  } catch (err) {
    io.patch((cur) => {
      const next = { ...cur };
      for (const k of changed) {
        if (next[k] !== labels[k]) continue; // a push or newer edit owns this key now
        if (k in prev) next[k] = prev[k];
        else delete next[k];
      }
      return next;
    });
    throw err;
  }
}


const normAskText = (s: string | undefined): string =>
  typeof s === "string" ? s.replace(/\s+/g, " ").trim().toLowerCase() : "";

function sourceRefAmbiguity(offers: readonly { id: string; sourceRef?: string; summary?: string }[]) {
  const summariesByRef = new Map<string, Map<string, string>>();
  const duplicateSummary = new Set<string>();
  for (const offer of offers) {
    if (!offer.sourceRef) continue;
    let byId = summariesByRef.get(offer.sourceRef);
    if (!byId) {
      byId = new Map<string, string>();
      summariesByRef.set(offer.sourceRef, byId);
    }
    if (byId.has(offer.id)) continue;
    const sum = normAskText(offer.summary);
    if (sum) {
      for (const other of byId.values()) {
        if (other === sum) {
          duplicateSummary.add(offer.sourceRef);
          break;
        }
      }
    }
    byId.set(offer.id, sum);
  }
  const shared = new Set<string>();
  for (const [ref, byId] of summariesByRef) {
    if (byId.size > 1) shared.add(ref);
  }
  return { shared, duplicateSummary };
}

/** A chat offer and a Decision Desk row can point to the same ask. */
export function matchesChatDecision(
  item: { id: string; decisionId?: string; sourceIds?: readonly string[]; sourceRef?: string; squad?: string; ask?: string; rawText?: string },
  offer: { id: string; sourceRef?: string; summary?: string },
  opts?: { ambiguousSourceRef?: boolean; duplicateSummary?: boolean },
): boolean {
  const parsed = parseScopedChatAskId(offer.id);
  if (parsed.scope && item.squad && item.squad.toLowerCase() !== parsed.scope) return false;
  const base = parsed.baseId !== offer.id ? parsed.baseId : null;
  if (
    item.id === offer.id || item.decisionId === offer.id || Boolean(item.sourceIds?.includes(offer.id)) ||
    Boolean(base && (item.id === base || item.decisionId === base || item.sourceIds?.includes(base)))
  ) {
    return true;
  }
  if (!offer.sourceRef || item.sourceRef !== offer.sourceRef) return false;
  if (!opts?.ambiguousSourceRef) return true;
  if (opts.duplicateSummary) return false;
  const offerSummary = normAskText(offer.summary);
  if (!offerSummary) return false;
  const itemAsk = normAskText(item.ask);
  const itemRaw = normAskText(item.rawText);
  return (itemAsk.length > 0 && itemAsk === offerSummary) || (itemRaw.length > 0 && itemRaw === offerSummary);
}


/** Suppress logged mirrors for this project, including offers already answered in chat. */
export function withoutChatDecisionMirrors<T extends Parameters<typeof matchesChatDecision>[0] & { squad: string }>(
  items: readonly T[],
  projectId: string | null,
  offers: readonly Parameters<typeof matchesChatDecision>[1][],
): T[] {
  const project = projectId?.toLowerCase();
  const ambig = sourceRefAmbiguity(offers);
  return items.filter(item => item.squad.toLowerCase() !== project || !offers.some(offer => matchesChatDecision(item, offer, offer.sourceRef ? {
    ambiguousSourceRef: ambig.shared.has(offer.sourceRef),
    duplicateSummary: ambig.duplicateSummary.has(offer.sourceRef),
  } : undefined)));
}
