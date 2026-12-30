// The browser's agent store. Agents come from the VS runner (roster over its SSE stream, actions over /__vibesquad/runner/*).
import type { ActiveTurnBehavior, PaseoAgent, PaseoWorkspace } from "./agentTypes";
import { applyLabelsOptimistic } from "./attentionItems";
import { clearUnreadLocal, dismissLocal, markUnreadLocal, subscribeAttentionLocal } from "./attentionLocal";
import { runnerSpawnRequest } from "./spawn-env";
import { isRunnerDefinitelyRejected, isRunnerId, runnerArchive, runnerCancel, runnerFetchAgent, runnerListArchived, runnerQueryArchived, runnerSend, runnerSpawn, runnerUpdate, runnerStatusLoaded, startRunnerBridge, onRunnerStatusChange, noteLocalUpsert, noteLocalRemove, type ArchivedQueryOpts, type ArchivedQueryResult } from "./runnerBridge";
export { setOptimisticConfig, clearOptimisticConfig } from "./runnerBridge";
import { useSyncExternalStore } from "react";
import { refreshTeams, retiredLeadTitle } from "./teams";
import { normalizeProviderUsage, runnerUsageToQuota, type ProviderQuotaView } from "./antigravity";
import { loadRunnerUsage } from "./paseoProviders";
import { LEGACY_NEEDS_LABEL, LEGACY_NEEDS_UNTIL, LEGACY_NEEDS_REASON } from "./userName";
import { ownerNeedsYouOf } from "../server/token-flag-text.mjs";
import { DEMO, isDemoFailSend } from "./demoFlag";
import { demoAgents, demoArchived, demoProviderUsage, demoWorkspaces } from "./demo";
import { perfRecord, perfSendBegin, perfSendResolved } from "./perf";
import { addPending, dismissPending, failPending, getPending, markDelivered, retryPending } from "./pendingSend";
import { invalidateBareNameMisses } from "./fileLinks";
import { clearAgentCwd } from "./attachments";

// DEMO lives in a leaf module (see demoFlag.ts); re-exported for existing importers.
export { DEMO };

export type ConnStatus = "connecting" | "connected" | "disconnected";

type State = {
  /** The VS runner's event stream, as conn/status. */
  conn: ConnStatus;
  runnerConn: "unknown" | "up" | "down";
  status: "connecting" | "connected" | "disconnected" | "error";
  error?: string;
  agents: Map<string, PaseoAgent>;
  /** The first agent list has arrived (it may be empty). conn can be "connected" before this. */
  rosterLoaded: boolean;
  archivedAgents: Map<string, PaseoAgent>;
  archivedStatus: "idle" | "loading" | "ready" | "error";
  workspaces: Map<string, PaseoWorkspace>;
  providerUsage: ProviderQuotaView[];
};

let state: State = {
  conn: "connecting",
  runnerConn: "unknown",
  status: "connecting",
  agents: new Map(),
  rosterLoaded: false,
  archivedAgents: new Map(),
  archivedStatus: "idle",
  workspaces: new Map(),
  providerUsage: [],
};
const listeners = new Set<() => void>();

// Bursts of runner messages land as one store update per frame: upserts queue here and
// listeners are notified once from flush(). Hidden tabs get no rAF, so a timer backs it up.
const pendingAgents = new Map<string, PaseoAgent | null>(); // null = remove
let flushQueued = false;

function flush() {
  if (!flushQueued) return;
  flushQueued = false;
  const f0 = performance.now();
  const queued = pendingAgents.size;
  if (pendingAgents.size) {
    const agents = new Map(state.agents);
    for (const [id, a] of pendingAgents) {
      if (a) agents.set(id, a);
      else { agents.delete(id); clearAgentCwd(id); }
    }
    pendingAgents.clear();
    state = { ...state, agents };
  }
  listeners.forEach((l) => l());
  perfRecord("roster-flush", performance.now() - f0, `queued=${queued} agents=${state.agents.size}`);
}

function schedule() {
  if (flushQueued) return;
  flushQueued = true;
  requestAnimationFrame(flush);
  setTimeout(flush, 100);
}

function set(patch: Partial<State>) {
  state = { ...state, ...patch };
  schedule();
}

export function upsertLocalAgent(agent: PaseoAgent, removeOldId?: string) {
  noteLocalUpsert(agent, removeOldId);
  clearLocallyDeletedArchived(agent.id);
  applyAgent(agent, removeOldId);
}

/** Store write without telling the runner bridge (the bridge's own roster mirror uses this). */
function applyAgent(agent: PaseoAgent, removeOldId?: string) {
  const agents = new Map(state.agents);
  if (removeOldId) {
    pendingAgents.delete(removeOldId);
    agents.delete(removeOldId);
  }
  pendingAgents.delete(agent.id);
  agents.set(agent.id, agent);
  state = { ...state, agents };
  listeners.forEach((l) => l());
}

export function removeLocalAgent(agentId: string) {
  if (!agentId) return;
  noteLocalRemove(agentId);
  const agents = new Map(state.agents);
  const existing = agents.get(agentId);
  pendingAgents.delete(agentId);
  agents.delete(agentId);
  clearAgentCwd(agentId);
  const archivedAgents = new Map(state.archivedAgents);
  if (existing) {
    clearLocallyDeletedArchived(agentId);
    archivedAgents.set(agentId, {
      ...existing,
      status: "closed",
      archivedAt: new Date().toISOString(),
    } as PaseoAgent);
  }
  state = { ...state, agents, archivedAgents };
  listeners.forEach((l) => l());
}

// Track hard-deleted archived ids locally so UI lists drop the single entry without reloading the full archived roster.
const locallyDeletedArchived = new Set<string>();
let archivedRev = 0;
const archivedRevSubs = new Set<() => void>();
const bumpArchivedRev = () => {
  archivedRev += 1;
  for (const l of archivedRevSubs) l();
};
const clearLocallyDeletedArchived = (id: string) => {
  if (locallyDeletedArchived.delete(id)) bumpArchivedRev();
};
export const isLocallyDeletedArchived = (id: string): boolean => locallyDeletedArchived.has(id);
export const getArchivedRev = (): number => archivedRev;
export const subscribeArchivedRev = (l: () => void): (() => void) => {
  archivedRevSubs.add(l);
  return () => { archivedRevSubs.delete(l); };
};

export function removeLocalArchivedAgent(agentId: string): void {
  if (!agentId) return;
  locallyDeletedArchived.add(agentId);
  if (state.archivedAgents.has(agentId)) {
    const archivedAgents = new Map(state.archivedAgents);
    archivedAgents.delete(agentId);
    state = { ...state, archivedAgents };
    listeners.forEach((l) => l());
  }
  bumpArchivedRev();
}

const archivedInFlight = new Map<string, Promise<PaseoAgent | null>>();
const archivedMisses = new Set<string>();
const archivedFetchSubs = new Set<() => void>();
const notifyArchivedFetch = () => { for (const l of archivedFetchSubs) l(); };
export const subscribeArchivedFetch = (l: () => void): (() => void) => {
  archivedFetchSubs.add(l);
  return () => { archivedFetchSubs.delete(l); };
};

export function getArchivedAgentStatus(agentId: string): "idle" | "loading" | "missing" | "ready" {
  if (state.agents.has(agentId) || state.archivedAgents.has(agentId)) return "ready";
  if (archivedInFlight.has(agentId)) return "loading";
  if (archivedMisses.has(agentId)) return "missing";
  return "idle";
}

/** Fetch a single agent (including archived) on demand and store the full record in state.archivedAgents. */
export function ensureArchivedAgent(agentId: string): Promise<PaseoAgent | null> {
  if (!agentId) return Promise.resolve(null);
  const existing = state.agents.get(agentId) ?? state.archivedAgents.get(agentId);
  if (existing) return Promise.resolve(existing);
  if (DEMO || !isRunnerId(agentId) || archivedMisses.has(agentId)) return Promise.resolve(null);
  const cur = archivedInFlight.get(agentId);
  if (cur) return cur;
  const p = runnerFetchAgent(agentId).then(
    (agent) => {
      archivedInFlight.delete(agentId);
      if (agent) {
        if (state.agents.has(agent.id)) {
          notifyArchivedFetch();
          return state.agents.get(agent.id)!;
        }
        clearLocallyDeletedArchived(agent.id);
        const archivedAgents = new Map(state.archivedAgents);
        archivedAgents.set(agent.id, agent);
        state = { ...state, archivedAgents };
        listeners.forEach((l) => l());
        notifyArchivedFetch();
        return agent;
      }
      archivedMisses.add(agentId);
      notifyArchivedFetch();
      return null;
    },
    () => {
      // Transient transport/server error: do not poison archivedMisses so a retry can succeed.
      archivedInFlight.delete(agentId);
      notifyArchivedFetch();
      return null;
    },
  );
  archivedInFlight.set(agentId, p);
  notifyArchivedFetch();
  return p;
}

/**
 * R6-1: mirror one runner roster event into the store as ONE update and one notify. A snapshot of ~520 agents used to
 * land one applyAgent (and one listener pass) per agent, so a startup subscriber (pinFocus tryRestore) saw a roster of
 * one agent and closed a deep-linked tab as stale. Changed agents are upserted; runner agents missing from the event
 * are archived when the event says so, else forgotten (only a real archive event archives). The first snapshot also
 * sets rosterLoaded in the same update, so `rosterLoaded` always means "the whole first snapshot is in the map".
 */
function applyRoster(list: PaseoAgent[], archivedIds: string[], snapshot: boolean) {
  const live = new Set(list.map((a) => a.id));
  let agents: Map<string, PaseoAgent> | null = null;
  let archivedAgents: Map<string, PaseoAgent> | null = null;
  for (const a of list) {
    clearLocallyDeletedArchived(a.id);
    if (sameAgent(state.agents.get(a.id), a)) continue;
    pendingAgents.delete(a.id);
    (agents ??= new Map(state.agents)).set(a.id, a);
  }
  for (const [id, existing] of state.agents) {
    if (!isRunnerId(id) || live.has(id)) continue;
    pendingAgents.delete(id);
    (agents ??= new Map(state.agents)).delete(id);
    clearAgentCwd(id);
    if (!archivedIds.includes(id)) continue;
    noteLocalRemove(id);
    (archivedAgents ??= new Map(state.archivedAgents)).set(id, { ...existing, status: "closed", archivedAt: new Date().toISOString() } as PaseoAgent);
  }
  const loaded = snapshot && !state.rosterLoaded;
  if (!agents && !archivedAgents && !loaded) return;
  state = { ...state, ...(agents ? { agents } : {}), ...(archivedAgents ? { archivedAgents } : {}), ...(loaded ? { rosterLoaded: true } : {}) };
  listeners.forEach((l) => l());
}

// E2 (bug-1206e): the bridge hands back the same object for an unchanged agent, so identity skips the stringify for ~all of a big roster.
const sameAgent = (a: PaseoAgent | undefined, b: PaseoAgent) => a === b || (!!a && JSON.stringify(a) === JSON.stringify(b));

export async function stopAgent(agentId: string): Promise<void> {
  if (DEMO) return;
  return runnerCancel(agentId);
}

type SendArgs = { images?: Array<{ data: string; mimeType: string }>; opts?: { activeTurnBehavior?: ActiveTurnBehavior } };
const retryableSends = new Map<string, () => Promise<void>>();

async function deliver(agentId: string, text: string, args: SendArgs, clientMsgId: string): Promise<void> {
  const sendOpts = { activeTurnBehavior: "steer" as ActiveTurnBehavior, ...args.opts };
  const lb = (state.agents.get(agentId)?.labels ?? {}) as Record<string, string>;
  perfSendBegin(agentId, lb.team, lb.lane);
  await runnerSend(agentId, text, { images: args.images, activeTurnBehavior: sendOpts.activeTurnBehavior, clientMsgId });
  perfSendResolved(agentId);
}

/** Prepare one optimistic send. Calling it again after failure retries the original message and attachments. */
export function prepareMessage(
  agentId: string,
  text: string,
  images?: SendArgs["images"],
  opts?: SendArgs["opts"],
): () => Promise<void> {
  let id: string | undefined;
  let attempt: Promise<void> | undefined;
  const send = async () => {
    const demoFail = DEMO && isDemoFailSend();
    if (DEMO && !demoFail) return;
    if (!attempt) {
      const isRetry = Boolean(id);
      if (id) retryPending(id);
      else {
        id = addPending(agentId, text);
        retryableSends.set(id, send);
      }
      const sendId = id;
      const run = demoFail
        ? (isRetry ? Promise.resolve() : Promise.reject(new Error("demo: connection dropped")))
        : deliver(agentId, text, { images, opts }, sendId);
      attempt = run.then(() => {
        retryableSends.delete(sendId);
        if (demoFail) dismissPending(sendId);
        else markDelivered(sendId);
      }, (error) => {
        attempt = undefined;
        failPending(sendId, error instanceof Error ? error.message : String(error));
        throw error;
      });
    }
    return attempt;
  };
  return send;
}

/** A rejected send keeps the text as a failed bubble and rethrows. */
export async function sendMessage(
  agentId: string,
  text: string,
  images?: SendArgs["images"],
  opts?: SendArgs["opts"],
): Promise<void> {
  return prepareMessage(agentId, text, images, opts)();
}

export async function retrySend(id: string): Promise<void> {
  if (!getPending().some((p) => p.id === id && p.state === "failed")) return;
  await retryableSends.get(id)?.().catch(() => undefined);
}

// ---- Per-ask prepared sends (canonical ask id, shared across One Decide, remounts, and Timeline retry) ---------------
export type AskSendStatus = "idle" | "sending" | "failed" | "delivered";
export type AskSendFailureKind = "rejected" | "uncertain";
export type AskSendSnapshot = {
  askId: string;
  agentId: string;
  text: string;
  clientMsgId: string | null;
  status: AskSendStatus;
  error?: string;
  failureKind?: AskSendFailureKind;
};
type AskSendEntry = AskSendSnapshot & {
  attempt?: Promise<void>;
  onDelivered?: () => void;
  deliveredNotified: boolean;
  send: () => Promise<void>;
};

const askSends = new Map<string, AskSendEntry>();
const askSendSnapshots = new Map<string, AskSendSnapshot>();
const askSendSubs = new Set<() => void>();
const notifyAskSend = (entry: AskSendEntry) => {
  askSendSnapshots.set(entry.askId, {
    askId: entry.askId,
    agentId: entry.agentId,
    text: entry.text,
    clientMsgId: entry.clientMsgId,
    status: entry.status,
    ...(entry.error ? { error: entry.error } : {}),
    ...(entry.failureKind ? { failureKind: entry.failureKind } : {}),
  });
  for (const l of askSendSubs) l();
};

export const subscribeAskSend = (l: () => void): (() => void) => {
  askSendSubs.add(l);
  return () => { askSendSubs.delete(l); };
};

export function getAskSendState(askId: string): AskSendSnapshot | null {
  return askSendSnapshots.get(askId) ?? null;
}

export function useAskSendState(askId: string): AskSendSnapshot | null {
  return useSyncExternalStore(
    subscribeAskSend,
    () => askSendSnapshots.get(askId) ?? null,
    () => null,
  );
}

/**
 * Prepare (or reuse) the single optimistic send for a canonical ask id.
 * Calling again after a lost response/failure — from One Decide's "Send again" or from Timeline's failed chat bubble
 * `retrySend(clientMsgId)` — always reuses the exact same `clientMsgId` and shared state so the runner cannot receive
 * the answer twice.
 */
export function prepareAskSend(
  askId: string,
  agentId: string,
  text: string,
  opts?: SendArgs & { onDelivered?: () => void },
): () => Promise<void> {
  const existing = askSends.get(askId);
  if (existing) {
    if (opts?.onDelivered) existing.onDelivered = opts.onDelivered;
    return existing.send;
  }
  const entry: AskSendEntry = {
    askId,
    agentId,
    text,
    clientMsgId: null,
    status: "idle",
    onDelivered: opts?.onDelivered,
    deliveredNotified: false,
    send: async () => {
      if (entry.status === "delivered") return;
      if (DEMO) {
        entry.status = "delivered";
        entry.error = undefined;
        notifyAskSend(entry);
        if (!entry.deliveredNotified) {
          entry.deliveredNotified = true;
          entry.onDelivered?.();
        }
        return;
      }
      if (entry.attempt) return entry.attempt;
      const prevFailureKind = entry.failureKind;
      if (entry.clientMsgId) {
        retryPending(entry.clientMsgId);
      } else {
        entry.clientMsgId = addPending(entry.agentId, entry.text);
        retryableSends.set(entry.clientMsgId, entry.send);
      }
      const sendId = entry.clientMsgId;
      entry.status = "sending";
      entry.error = undefined;
      notifyAskSend(entry);
      entry.attempt = deliver(entry.agentId, entry.text, { images: opts?.images, opts: opts?.opts }, sendId).then(
        () => {
          retryableSends.delete(sendId);
          markDelivered(sendId);
          if (askSends.get(askId) !== entry) return;
          entry.attempt = undefined;
          entry.status = "delivered";
          entry.error = undefined;
          entry.failureKind = undefined;
          notifyAskSend(entry);
          if (!entry.deliveredNotified) {
            entry.deliveredNotified = true;
            entry.onDelivered?.();
          }
        },
        (error) => {
          const msg = error instanceof Error ? error.message : String(error);
          failPending(sendId, msg);
          if (askSends.get(askId) !== entry) {
            retryableSends.delete(sendId);
            throw error;
          }
          entry.attempt = undefined;
          entry.status = "failed";
          entry.error = msg;
          // Once a clientMsgId has had an uncertain failure, keep it uncertain so edited retries never reuse it.
          const nextKind: AskSendFailureKind = isRunnerDefinitelyRejected(error) ? "rejected" : "uncertain";
          entry.failureKind = prevFailureKind === "uncertain" ? "uncertain" : nextKind;
          notifyAskSend(entry);
          throw error;
        },
      );
      return entry.attempt;
    },
  };
  askSends.set(askId, entry);
  notifyAskSend(entry);
  return entry.send;
}

export async function sendAskMessage(
  askId: string,
  agentId: string,
  text: string,
  opts?: SendArgs & { onDelivered?: () => void },
): Promise<void> {
  return prepareAskSend(askId, agentId, text, opts)();
}

export async function retryAskSend(askId: string, nextText?: string): Promise<void> {
  const entry = askSends.get(askId);
  if (!entry || entry.status === "delivered") return;
  if (entry.attempt) return entry.attempt;
  const edited = typeof nextText === "string" && nextText.trim() !== "" && nextText !== entry.text;
  if (entry.status === "failed" && edited) {
    if (entry.failureKind !== "rejected") {
      throw new Error("Previous attempt may have arrived; send the original reply again or dismiss this card.");
    }
    if (entry.clientMsgId) {
      retryableSends.delete(entry.clientMsgId);
      dismissPending(entry.clientMsgId);
    }
    entry.clientMsgId = null;
    entry.text = nextText;
    entry.failureKind = undefined;
  }
  await entry.send();
}

export function getAskSendIds(): string[] {
  return [...askSends.keys()];
}

/** Drop a prepared send once its ask is answered, dismissed, or closed so it can never be reused or resent. */
export function forgetAskSend(askId: string): void {
  const entry = askSends.get(askId);
  if (!entry && !askSendSnapshots.has(askId)) return;
  if (entry?.clientMsgId) retryableSends.delete(entry.clientMsgId);
  askSends.delete(askId);
  askSendSnapshots.delete(askId);
  for (const l of askSendSubs) l();
}

export function resetAskSendsForTest(): void {
  for (const entry of askSends.values()) {
    if (entry.clientMsgId) retryableSends.delete(entry.clientMsgId);
  }
  askSends.clear();
  askSendSnapshots.clear();
}

export async function archiveAgent(agentId: string): Promise<{ archivedAt: string }> {
  if (DEMO) return { archivedAt: new Date().toISOString() };
  const res = await runnerArchive(agentId);
  pendingAgents.delete(agentId);
  const agents = new Map(state.agents);
  agents.delete(agentId);
  set({ agents });
  return res;
}

export async function detachAgent(agentId: string): Promise<void> {
  if (DEMO || isRunnerId(agentId)) return; // runner agents have no attach/detach
}

export async function updateAgent(
  agentId: string,
  updates: { name?: string; labels?: Record<string, string> },
  opts: { optimistic?: boolean } = {},
): Promise<void> {
  if (DEMO) {
    const cur = state.agents.get(agentId);
    if (cur) {
      upsertLocalAgent({
        ...cur,
        ...(updates.name ? { title: updates.name } : {}),
        ...(updates.labels ? { labels: { ...(cur.labels ?? {}), ...updates.labels } } : {}),
      });
    }
    return;
  }
  if (opts.optimistic && updates.labels) return updateLabelsOptimistic(agentId, updates.labels);
  return runnerUpdate(agentId, updates);
}

/** Opt-in (attention list only): see applyLabelsOptimistic. */
function updateLabelsOptimistic(agentId: string, labels: Record<string, string>): Promise<void> {
  return applyLabelsOptimistic(labels, {
    get: () => state.agents.get(agentId)?.labels as Record<string, string> | undefined,
    patch: (fn) => {
      const agent = state.agents.get(agentId);
      if (!agent) return;
      const agents = new Map(state.agents);
      agents.set(agentId, { ...agent, labels: fn((agent.labels ?? {}) as Record<string, string>) });
      state = { ...state, agents };
      listeners.forEach((l) => l());
    },
    send: () => runnerUpdate(agentId, { labels }),
  });
}

/** Re-derive everything that depends on local attention state or the clock (new Map, same agents). */
export function bumpAgents() {
  state = { ...state, agents: new Map(state.agents) };
  listeners.forEach((l) => l());
}
subscribeAttentionLocal(bumpAgents);

// Runner agents have no daemon attention flag: the local dismiss + the needs-you label are the whole state.
export async function clearAgentAttention(_agentId: string): Promise<void> {}

/** Mark a chat unread: the local flag puts it back in the attention list. */
export async function markAgentUnread(agent: PaseoAgent): Promise<void> {
  markUnreadLocal(agent.id);
}

/** Mark a chat read: clears local unread, dismisses error/attention locally, clears needs-you label, and clears daemon/workspace attention. */
export async function markAgentRead(agent: PaseoAgent): Promise<void> {
  clearUnreadLocal(agent.id);
  if (agent.status === "error" || agent.requiresAttention) {
    dismissLocal(agent.id, agent.status === "error" ? (agent.lastError ?? "error") : (agent.attentionReason ?? "attention"));
  }
  // idea-2821: only an owner needs-you (shared reader). An older build's token flag is never cleared by this unpinned write:
  // the runner compare-and-clear owns it.
  if (ownerNeedsYouOf(agent)) await clearNeedsYou(agent, { optimistic: true });
  await clearAgentAttention(agent.id);
}

const labelsOf = (a: PaseoAgent) => (a.labels ?? {}) as Record<string, string>;
/** Labels as of now, not as of the render that handed us `agent`. */
const latestLabels = (a: PaseoAgent) => labelsOf(state.agents.get(a.id) ?? a);

/** Legacy-labelled agents keep working: when the old label is set, clear/snooze it alongside the canonical one. */
const hasLegacy = (a: PaseoAgent) => !!labelsOf(a)[LEGACY_NEEDS_LABEL];

export function setNeedsYou(agent: PaseoAgent, reason: string, extra?: Record<string, string>): Promise<void> {
  const legacy = hasLegacy(agent)
    ? { [LEGACY_NEEDS_LABEL]: reason, [LEGACY_NEEDS_REASON]: reason, [LEGACY_NEEDS_UNTIL]: "" }
    : {};
  return updateAgent(agent.id, {
    labels: { ...latestLabels(agent), ...extra, ...legacy, "needs-you": reason, "needs-you-reason": reason, "needs-you-until": "", "needs-you-at": new Date().toISOString() },
  });
}

export function clearNeedsYou(agent: PaseoAgent, opts?: { optimistic?: boolean }): Promise<void> {
  const legacy = hasLegacy(agent) ? { [LEGACY_NEEDS_LABEL]: "cleared", [LEGACY_NEEDS_UNTIL]: "" } : {};
  return updateAgent(agent.id, { labels: { ...latestLabels(agent), ...legacy, "needs-you": "cleared", "needs-you-until": "", "needs-you-at": "" } }, opts);
}

export function snoozeNeedsYou(agent: PaseoAgent, durationMs: number, opts?: { optimistic?: boolean }): Promise<void> {
  const until = new Date(Date.now() + durationMs).toISOString();
  const legacy = hasLegacy(agent) ? { [LEGACY_NEEDS_UNTIL]: until } : {};
  return updateAgent(agent.id, { labels: { ...latestLabels(agent), ...legacy, "needs-you-until": until } }, opts);
}

export async function loadArchived(): Promise<void> {
  if (DEMO) {
    set({ archivedAgents: demoArchived(), archivedStatus: "ready" });
    return;
  }
  set({ archivedStatus: "loading" });
  try {
    const next = new Map<string, PaseoAgent>();
    for (const a of await runnerListArchived()) next.set(a.id, a);
    set({ archivedAgents: next, archivedStatus: "ready" });
  } catch (e) {
    console.error("loadArchived failed", e);
    set({ archivedStatus: "error" });
  }
}

function queryDemoArchived(opts: ArchivedQueryOpts): ArchivedQueryResult {
  const sort = opts.sort === "updated" ? "updated" : "archived";
  const team = (opts.team ?? "").trim().toLowerCase();
  const teamLanes = opts.teamLanes?.length ? new Set(opts.teamLanes.map((s) => s.trim().toLowerCase()).filter(Boolean)) : null;
  const lanes = opts.lane?.length ? new Set(opts.lane.map((s) => s.trim().toLowerCase()).filter(Boolean)) : null;
  const qTerms = (opts.q ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const since = opts.since != null && Number.isFinite(opts.since) ? opts.since : NaN;
  const until = opts.until != null && Number.isFinite(opts.until) ? opts.until : NaN;
  const hasSince = Number.isFinite(since);
  const hasUntil = Number.isFinite(until);
  const offset = Math.max(0, opts.offset ?? 0);
  const limit = opts.limit != null && Number.isFinite(opts.limit) ? Math.min(200, Math.max(0, opts.limit)) : 50;
  const matched: PaseoAgent[] = [];
  for (const a of demoArchived().values()) {
    if (!a.archivedAt || isLocallyDeletedArchived(a.id)) continue;
    const lb = (a.labels ?? {}) as Record<string, string>;
    if (team || lanes || teamLanes) {
      const aTeam = String(lb.team ?? "").trim().toLowerCase();
      const aLane = String(lb.lane || lb.lead || "").trim().toLowerCase();
      if (lanes) {
        if ((team && aTeam !== team) || !lanes.has(aLane)) continue;
      } else if (team) {
        if (aTeam !== team && !(aTeam === "" && teamLanes?.has(aLane))) continue;
      } else if (teamLanes && !teamLanes.has(aLane)) continue;
    }
    if (hasSince || hasUntil) {
      const t = a.updatedAt ? Date.parse(a.updatedAt) : NaN;
      if (!Number.isFinite(t)) {
        if (!opts.includeUndated) continue;
      } else {
        if (hasSince && t < since) continue;
        if (hasUntil && t >= until) continue;
      }
    }
    if (qTerms.length) {
      const hay = [a.title, a.id, a.model, a.provider, a.cwd, ...Object.entries(lb).map(([k, v]) => `${k}=${v}`)]
        .filter(Boolean)
        .join("\n")
        .toLowerCase();
      if (!qTerms.every((t) => hay.includes(t))) continue;
    }
    matched.push(a);
  }
  const tsOf = (a: PaseoAgent) => {
    const raw = sort === "updated" ? (a.updatedAt ?? a.archivedAt) : a.archivedAt;
    const t = raw ? Date.parse(raw) : NaN;
    return Number.isFinite(t) ? t : 0;
  };
  matched.sort((a, b) => (tsOf(b) - tsOf(a)) || b.id.localeCompare(a.id));
  const slice = matched.slice(offset, offset + limit);
  const hasMore = offset + slice.length < matched.length;
  return { agents: slice, total: matched.length, hasMore, nextOffset: hasMore ? offset + slice.length : null };
}

/** Query a slim, filtered, newest-first page of archived agents on demand (never loads the full archive). */
export async function queryArchived(opts: ArchivedQueryOpts = {}): Promise<ArchivedQueryResult> {
  if (DEMO) return queryDemoArchived(opts);
  const res = await runnerQueryArchived(opts);
  if (!locallyDeletedArchived.size) return res;
  return { ...res, agents: res.agents.filter((a) => !locallyDeletedArchived.has(a.id)) };
}

/** Tiny existence check for emptyWorkspace/first-run (limit=0, no records transferred). */
export async function hasAnyArchived(): Promise<boolean> {
  if (DEMO) return demoArchived().size > 0;
  const res = await queryArchived({ slim: true, limit: 0 });
  return res.total > 0 || res.agents.length > 0;
}

/** Workspaces are not registered anywhere any more (a cwd is enough): nothing to archive. */
export async function archiveWorkspace(_workspaceId: string): Promise<void> {}

// A9: per-provider quota for the sidebar.
async function refetchProviderUsage() {
  try {
    set({ providerUsage: runnerUsageToQuota(await loadRunnerUsage()) });
  } catch (err) {
    console.warn("runner usage failed", err);
  }
}

let started = false;
export function start() {
  if (started) return;
  started = true;
  if (DEMO) {
    set({ conn: "connected", status: "connected", error: undefined, rosterLoaded: true, agents: demoAgents(), workspaces: demoWorkspaces() as Map<string, PaseoWorkspace>, providerUsage: normalizeProviderUsage(demoProviderUsage()) });
    // Test seam (idea-2777 e2e): patch an agent through the real store so the UI re-renders like a live update.
    if (typeof window !== "undefined") (window as unknown as { __vsDemoPatchAgent?: unknown }).__vsDemoPatchAgent = (id: string, patch: Partial<PaseoAgent>) => {
      const a = state.agents.get(id);
      if (a) upsertLocalAgent({ ...a, ...patch, labels: { ...a.labels, ...patch.labels } });
    };
    return;
  }
  // The runner stream (startRunnerBridge, below) drives conn and the roster; usage is polled on a slow timer.
  setInterval(() => void refetchProviderUsage(), 60_000);
}

export function subscribePaseo(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}
export const getPaseoState = (): State => state;

export function usePaseo(): State {
  return useSyncExternalStore(subscribePaseo, getPaseoState);
}

export type SpawnRequest = {
  provider: string; // "claude", "antigravity-cli", ...
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
  featureValues?: Record<string, unknown>;
  notes?: string;
  systemPrompt?: string;
  approvalPolicy?: string;
  sandbox?: string;
  shareMcp?: boolean;
  title: string;
  labels: Record<string, string>;
  prompt: string;
  images?: Array<{ data: string; mimeType: string }>;
  cwd: string;
  worktree?: { branch: string };
};

/** Lane integrity: mark a lead or brainstorm as retired (role=former-*). Leads also get `(old) <Code><ord>[ · objective]`. */
/** Patches only role (and ord); the daemon merges labels, so the rest are left as they are now, not as of `agent`. */
export function retireAgent(agent: PaseoAgent, laneName?: string): Promise<void> {
  const l = labelsOf(agent);
  if (l.role === "brainstorm" || l.role === "buddy") {
    // Same title rule as the plugin's retirePredecessors: "(old) <title>".
    const title = (agent.title ?? "").trim();
    const name = title && !title.toLowerCase().startsWith("(old)") ? `(old) ${title}` : undefined;
    return updateAgent(agent.id, { ...(name ? { name } : {}), labels: { role: "former-brainstorm" } });
  }
  const ord = l.ord;
  const laneId = l.lane ?? l.lead ?? "";
  const lane = laneName ?? laneId;
  return updateAgent(agent.id, {
    ...(lane && ord ? { name: retiredLeadTitle(lane, laneId, ord, l.job) } : {}),
    labels: { role: "former-lead", ...(ord ? { ord } : {}) },
  });
}

async function retirePredecessors(req: SpawnRequest, newId: string): Promise<void> {
  const role = req.labels.role;
  const lane = (req.labels.lane || req.labels.lead || "").toLowerCase();
  if ((role !== "lead" && role !== "brainstorm") || !lane || !req.labels.team) return;
  const reqTopic = (req.labels.topic || req.labels["vs.inbox-card-id"] || "").trim().toLowerCase();
  for (const a of state.agents.values()) {
    const l = labelsOf(a);
    if (a.id === newId || a.archivedAt || a.status === "closed" || l.role !== role) continue;
    if (role === "brainstorm") {
      const aTopic = (l.topic || l["vs.inbox-card-id"] || "").trim().toLowerCase();
      if (aTopic !== reqTopic) continue;
    }
    if (l.team === req.labels.team && (l.lane || l.lead || "").toLowerCase() === lane) await retireAgent(a, req.labels.lane ? undefined : lane).catch(console.error);
  }
}

/** Creates a worktree if asked, then the agent. In ?demo the agent is injected straight into the store. */
export async function spawnTeamAgent(req: SpawnRequest): Promise<{ id: string; cwd: string }> {
  if (DEMO) {
    const id = `demo-new-${Date.now().toString(36)}`;
    const branch = req.worktree ? req.worktree.branch.replace(/[\\/]/g, "-") : "";
    const cwd = req.worktree ? `${req.cwd}\\..\\${branch}` : req.cwd;
    const agent = {
      id,
      provider: req.provider,
      model: req.model,
      title: req.title,
      status: "idle",
      cwd,
      labels: req.labels,
      updatedAt: new Date().toISOString(),
      pendingPermissions: [],
      requiresAttention: false,
    } as unknown as PaseoAgent;
    const agents = new Map(state.agents);
    agents.set(id, agent);
    set({ agents });
    await retirePredecessors(req, id);
    return { id, cwd };
  }

  await Promise.race([runnerStatusLoaded, new Promise((r) => setTimeout(r, 3000))]); // the first click must not race the status probe
  const agent = await runnerSpawn(runnerSpawnRequest(req));
  upsertLocalAgent(agent);
  await retirePredecessors(req, agent.id);
  return { id: agent.id, cwd: req.cwd };
}
/** A5: copy files into `<cwd>/scratch/inputs` via the dev server. Returns the copied destination paths. */
export async function attachFiles(cwd: string, files: string[]): Promise<string[]> {
  if (DEMO) return files.map((f) => `${cwd}/scratch/inputs/${f.split(/[\\/]/).pop()}`);
  const res = await fetch("/__vibesquad/attach", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd, files }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `attach failed (${res.status})`);
  return body.copied as string[];
}

// Mirror the runner roster into the store.
if (!DEMO && typeof window !== "undefined") {
  onRunnerStatusChange(() => set({}));
  startRunnerBridge(
    // R5-1/R6-1: the roster counts as loaded once the whole first snapshot is applied (one update, see applyRoster),
    // not when the stream opens: the open comes first, and startup restores would see a partial map.
    applyRoster,
    (up) => {
      set({
        runnerConn: up ? "up" : "down",
        conn: up ? "connected" : "disconnected",
        status: up ? "connected" : "disconnected",
        ...(up ? { error: undefined } : {}),
      });
      if (up) {
        void refetchProviderUsage();
        void refreshTeams();
        invalidateBareNameMisses(); // reconnect: unresolved bare-name lookups may have raced a restart
      }
    },
  );
}
