// Runner lanes in the UI (docs/PLAN_OWN_DAEMON.md Block 3). The browser only speaks the Paseo websocket, so agents
// owned by the VS runner come through /__vibesquad/runner/*. Everything here is inert unless a lane is switched:
// the first status probe answers enabled:false and nothing else ever runs.
import type { PaseoAgent } from "./agentTypes";

export const isRunnerId = (id: string | undefined | null): boolean => typeof id === "string" && id.startsWith("rn-");

const BASE = "/__vibesquad/runner";

class RunnerTransportError extends Error {}

/** HTTP statuses that provably reject a runner POST /input before runner.send() can accept or append it.
 * 400 is intentionally excluded (treated as uncertain) because runner/server.mjs maps any uncaught throw to 400. */
const DEFINITELY_REJECTED_STATUSES = new Set([401, 403, 404, 409, 413, 422, 429]);

export class RunnerRejectedError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export const isRunnerDefinitelyRejected = (error: unknown): boolean => error instanceof RunnerRejectedError;

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${BASE}${path}`, {
    ...init,
    ...(init?.body ? { headers: { "content-type": "application/json" } } : {}),
  }).catch((cause: unknown) => {
    throw new RunnerTransportError(cause instanceof Error ? cause.message : String(cause), { cause });
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = (body as { error?: string }).error ?? `runner ${res.status}`;
    if (res.status === 502 || res.status === 504 || message === "VibeSquad server unreachable") {
      throw new RunnerTransportError(message);
    }
    if (DEFINITELY_REJECTED_STATUSES.has(res.status)) {
      throw new RunnerRejectedError(message, res.status);
    }
    throw new Error(message);
  }
  return body as T;
}

const post = (id: string, action: string, body: unknown = {}) => call<unknown>(`/agents/${id}/${action}`, { method: "POST", body: JSON.stringify(body) });

export type OwnerInputRef = { agentId: string; seq: number };
export type UndeliveredOwnerInput = OwnerInputRef & { text: string; team: string; lane: string; ts: number };
export const runnerListUndeliveredOwnerInputs = (team: string, lane: string, signal?: AbortSignal) =>
  call<{ items: UndeliveredOwnerInput[] }>(`/undelivered-owner-inputs?${new URLSearchParams({ team, lane })}`, { signal });
export const runnerDismissOwnerInput = (input: OwnerInputRef) =>
  call<{ dismissed: boolean }>("/undelivered-owner-inputs", { method: "POST", body: JSON.stringify(input) });

export type RunnerSendOpts = {
  images?: Array<{ data: string; mimeType: string }>;
  activeTurnBehavior?: "steer" | "interrupt";
  clientMsgId?: string;
  queueAfterTurn?: boolean;
  resendOwnerInput?: OwnerInputRef;
};
/** Composer send. Images are base64 (claude: stream-json image blocks; ACP: image content blocks); 'interrupt' cancels the active turn first. */
export async function runnerSend(id: string, text: string, opts: RunnerSendOpts = {}): Promise<void> {
  const body = {
    text,
    ...(opts.images?.length ? { images: opts.images } : {}),
    ...(opts.activeTurnBehavior === "interrupt" ? { activeTurnBehavior: "interrupt" } : {}),
    ...(opts.clientMsgId ? { clientMsgId: opts.clientMsgId } : {}),
    ...(opts.queueAfterTurn ? { queueAfterTurn: true } : {}),
    ...(opts.resendOwnerInput ? { resendOwnerInput: opts.resendOwnerInput } : {}),
  };
  try {
    await post(id, "input", body);
  } catch (error) {
    if (!body.clientMsgId || !(error instanceof RunnerTransportError)) throw error;
    await new Promise<void>((resolve) => setTimeout(resolve, 2000));
    await post(id, "input", body);
  }
}
export const runnerCancel = (id: string) => post(id, "cancel").then(() => undefined);
export const runnerUnarchive = (id: string) => post(id, "unarchive").then(() => undefined);
/** Resume a closed agent in place. Resolves the agent as it is after: still "closed" means the runner could not resume it. */
export const runnerResume = (id: string) => post(id, "resume").then((r) => (r as { agent: PaseoAgent }).agent);
export type ArchivedQueryOpts = {
  slim?: boolean;
  q?: string;
  team?: string;
  teamLanes?: string[];
  lane?: string[];
  since?: number;
  until?: number;
  includeUndated?: boolean;
  sort?: "archived" | "updated";
  limit?: number;
  offset?: number;
};

export type ArchivedQueryResult = {
  agents: PaseoAgent[];
  total: number;
  hasMore: boolean;
  nextOffset: number | null;
};

export function archivedQueryString(opts: ArchivedQueryOpts = {}): string {
  const p = new URLSearchParams();
  p.set("archived", "1");
  if (opts.slim !== false) p.set("slim", "1");
  if (opts.q?.trim()) p.set("q", opts.q.trim());
  if (opts.team?.trim()) p.set("team", opts.team.trim());
  if (opts.teamLanes?.length) p.set("teamLanes", opts.teamLanes.join(","));
  if (opts.lane?.length) p.set("lane", opts.lane.join(","));
  if (opts.since != null && Number.isFinite(opts.since)) p.set("since", String(opts.since));
  if (opts.until != null && Number.isFinite(opts.until)) p.set("until", String(opts.until));
  if (opts.includeUndated) p.set("includeUndated", "1");
  if (opts.sort) p.set("sort", opts.sort);
  if (opts.limit != null && Number.isFinite(opts.limit)) p.set("limit", String(opts.limit));
  if (opts.offset != null && Number.isFinite(opts.offset)) p.set("offset", String(opts.offset));
  return p.toString();
}

export const runnerListArchived = () => call<{ agents?: PaseoAgent[] }>("/agents?archived=1").then((r) => r.agents ?? []);
export const runnerQueryArchived = (opts: ArchivedQueryOpts = {}): Promise<ArchivedQueryResult> =>
  call<{ agents?: PaseoAgent[]; total?: number; hasMore?: boolean; nextOffset?: number | null }>(`/agents?${archivedQueryString(opts)}`).then((r) => {
    const agents = r.agents ?? [];
    return {
      agents,
      total: typeof r.total === "number" ? r.total : agents.length,
      hasMore: Boolean(r.hasMore),
      nextOffset: typeof r.nextOffset === "number" ? r.nextOffset : null,
    };
  });
export const runnerFetchAgent = (id: string) => call<{ agent?: PaseoAgent }>(`/agents/${encodeURIComponent(id)}`).then((r) => r.agent ?? null);
export const runnerArchive = (id: string) => post(id, "archive").then(() => ({ archivedAt: new Date().toISOString() }));
/** Live model / mode / thinking change; applies from the next turn (busy = a turn is running and keeps its old settings). */
export type RunnerConfigResult = { appliesFrom: "next-turn"; busy: boolean };
// idea-2850: every call from this UI bridge is a drawer picker; the runner records the tag next to the meta patch.
export const runnerSetConfig = (id: string, cfg: { model?: string; modeId?: string; thinkingOptionId?: string | null }) =>
  post(id, "config", { ...cfg, source: "ui-picker" }).then((r) => ({ appliesFrom: "next-turn", busy: !!(r as { busy?: boolean }).busy }) as RunnerConfigResult);
export const runnerUpdate = (id: string, updates: { name?: string; labels?: Record<string, string> }) => post(id, "meta", updates).then(() => undefined);

export type RunnerStatus = { enabled: boolean };

let status: RunnerStatus | null = null;
let resolveStatusLoaded: () => void = () => {};
/** Settles once the first /status probe finished (or failed): spawn waits on it so the first click is not misrouted. */
export const runnerStatusLoaded: Promise<void> = new Promise((r) => (resolveStatusLoaded = r));
/** Latest runner status, or null before the first probe / when the probe failed. */
export const getRunnerStatus = (): RunnerStatus | null => status;

/** Fetches /status once more. Null when the server is unreachable. */
export const fetchRunnerStatus = (): Promise<RunnerStatus | null> =>
  call<RunnerStatus>("/status").then((s) => {
    const changed = JSON.stringify(s) !== JSON.stringify(status);
    status = s;
    if (changed) for (const l of statusListeners) l();
    return s;
  }, () => null);

/**
 * THE single source of truth for "runner confirmed". Set only by the backend's own `connected` / `disconnected` stream events
 * (its roster check) and cleared by stream error / watchdog. A stream open, a cached roster or a last-known count never set it.
 */
export type RunnerLinkState = "unknown" | "up" | "down";
let runnerLink: RunnerLinkState = "unknown";
const linkListeners = new Set<() => void>();
export const getRunnerLink = (): RunnerLinkState => runnerLink;
export const onRunnerLinkChange = (l: () => void): (() => void) => (linkListeners.add(l), () => void linkListeners.delete(l));
function setRunnerLink(up: boolean, onConnection?: (connected: boolean) => void): void {
  const next: RunnerLinkState = up ? "up" : "down";
  if (next !== runnerLink) {
    runnerLink = next;
    for (const l of [...linkListeners]) l();
  }
  onConnection?.(up);
}

const statusListeners = new Set<() => void>();
/** Fires when a /status probe changed the runner status, so stores that derive UI from getRunnerStatus() can re-render. */
export const onRunnerStatusChange = (l: () => void): void => void statusListeners.add(l);

export async function runnerSpawn(payload: unknown): Promise<PaseoAgent> {
  return (await call<{ agent: PaseoAgent }>("/spawn", { method: "POST", body: JSON.stringify(payload) })).agent;
}

type TimelineResult = { entries: unknown[]; hasOlder?: boolean; startCursor?: unknown; lastSeq?: number };

const timelineListeners = new Map<string, Set<(catchUp: boolean) => void>>();
/** `catchUp`: events may have been missed (stream reconnect, window shown again), so every mounted timeline refetches. */
const notifyTimeline = (id?: string, catchUp = false) => {
  for (const [k, set] of timelineListeners) if (!id || k === id) for (const cb of [...set]) cb(catchUp);
};

const commitmentListeners = new Map<string, Set<() => void>>();
const commitmentScopeKey = (teamId: string, laneId: string) =>
  `${teamId.trim().toLowerCase()}::${laneId.trim().toLowerCase()}`;

/** Notify mounted commitment subscribers for a `(teamId, laneId)` scope, or all scopes when omitted (catch-up). */
export const notifyCommitmentChange = (teamId?: string, laneId?: string): void => {
  const key = teamId && laneId ? commitmentScopeKey(teamId, laneId) : null;
  for (const [k, set] of commitmentListeners) {
    if (!key || k === key) for (const cb of [...set]) cb();
  }
};

/** Subscribe to live commitment ledger updates for a `(teamId, laneId)` scope. */
export function subscribeCommitmentChanges(
  scope: { teamId: string; laneId: string } | null | undefined,
  cb: () => void,
): () => void {
  const teamId = scope?.teamId?.trim() ?? "";
  const laneId = scope?.laneId?.trim() ?? "";
  if (!teamId || !laneId) return () => {};
  const key = commitmentScopeKey(teamId, laneId);
  let set = commitmentListeners.get(key);
  if (!set) commitmentListeners.set(key, (set = new Set()));
  set.add(cb);
  return () => {
    set!.delete(cb);
    if (!set!.size && commitmentListeners.get(key) === set) commitmentListeners.delete(key);
  };
}

/** A 200 can still carry no history: `call` turns a cut-off or non-JSON body into {}. Say so, rather than fail on it or show an empty chat. */
async function callTimeline(path: string): Promise<TimelineResult> {
  const page = await call<TimelineResult & { error?: unknown }>(path);
  if (!page?.error && !Array.isArray(page?.entries)) throw new Error("the server's reply had no chat history in it");
  return page;
}

/** The agent handle Timeline.tsx and the pin previews use: refetch over HTTP, subscribe to the runner event stream (no polling). */
export function runnerHandle(id: string) {
  const refetch = async (opts: { limit?: number } = {}): Promise<TimelineResult> => callTimeline(`/agents/${id}/timeline?limit=${opts.limit ?? 60}`);
  return {
    timeline: {
      refetch,
      subscribe(cb: (ev: { event: { type: string } }) => void) {
        const fire = (catchUp: boolean) => cb({ event: { type: catchUp ? "runner-catchup" : "runner-changed" } });
        let set = timelineListeners.get(id);
        if (!set) timelineListeners.set(id, (set = new Set()));
        set.add(fire);
        return () => {
          set!.delete(fire);
          if (!set!.size) timelineListeners.delete(id);
        };
      },
    },
  };
}

/** Reload button: ask every mounted timeline for this agent to refetch (the runner has no session-refresh route). */
export const runnerReloadTimeline = (id: string) => notifyTimeline(id, true);

export const runnerFetchTimeline = (id: string, opts: { limit?: number; cursor?: { seq: number }; direction?: string }) => {
  const q = new URLSearchParams({ limit: String(opts.limit ?? 60) });
  if (opts.direction === "before" && opts.cursor) {
    q.set("direction", "before");
    q.set("cursor", String(opts.cursor.seq));
  }
  return callTimeline(`/agents/${id}/timeline?${q}`);
};

export type RunnerStreamEvent =
  | { kind: "roster"; agents: PaseoAgent[] }
  | { kind: "agent"; agent: PaseoAgent }
  /** R4-1: the agent's oldest open tool call changed (tool events are not roster events, so no full upsert). */
  | { kind: "tools"; agentId: string; openToolSince: number | null; openToolName: string | null; openToolTimeoutMs: number | null; updatedAt?: string }
  | { kind: "remove"; agentId: string }
  | { kind: "status"; agentId: string; from: string; to: string }
  | { kind: "timeline"; agentId: string; seq: number; type: string }
  | { kind: "commitments"; teamId: string; laneId: string; updatedAt?: string }
  /** L1: bug-tester streams only: a line landed in THIS device's own thread (no agentId/type/text). Refetch mounted timelines. */
  | { kind: "tester-thread"; seq?: number }
  | { kind: "connected" | "disconnected" | "hb" };

const RECONNECT_MIN_MS = 1000;
const RECONNECT_MAX_MS = 10000;
/** The server beats every 15 s (data event kind "hb"); two missed beats plus slack means the stream is dead. */
const WATCHDOG_MS = 40000;

/** Pure reducer for the roster view of the stream. Returns the next roster, or null when the event does not change it. */
export function reduceRunnerRoster(roster: Map<string, PaseoAgent>, ev: RunnerStreamEvent): Map<string, PaseoAgent> | null {
  if (ev.kind === "roster") return new Map(ev.agents.map((a) => [a.id, a]));
  if (!rosterEventChanges(roster, ev)) return null;
  const next = new Map(roster);
  applyRunnerEventInPlace(next, ev);
  return next;
}

const rosterEventChanges = (roster: Map<string, PaseoAgent>, ev: RunnerStreamEvent) =>
  ev.kind === "roster" || ev.kind === "agent" || ((ev.kind === "tools" || ev.kind === "remove") && roster.has(ev.agentId));

/**
 * E2 (bug-1206e): the same reduction as reduceRunnerRoster, but mutating `roster` (the bridge owns its map and never hands it
 * out), so a burst of N events costs N small edits instead of N copies of a ~1175-entry map. Returns whether it changed.
 */
export function applyRunnerEventInPlace(roster: Map<string, PaseoAgent>, ev: RunnerStreamEvent): boolean {
  if (ev.kind === "roster") {
    roster.clear();
    for (const a of ev.agents) roster.set(a.id, a);
    return true;
  }
  if (ev.kind === "agent") return void roster.set(ev.agent.id, ev.agent), true;
  if (ev.kind === "tools") {
    const a = roster.get(ev.agentId);
    if (!a) return false;
    const next: PaseoAgent = { ...a, openToolSince: ev.openToolSince ?? null, openToolName: ev.openToolName ?? null, openToolTimeoutMs: ev.openToolTimeoutMs ?? null };
    // A tool event is activity: move updatedAt forward (never back, so a late delta can't undo a newer upsert).
    if (ev.updatedAt && !(Date.parse(ev.updatedAt) <= Date.parse(a.updatedAt ?? ""))) next.updatedAt = ev.updatedAt;
    roster.set(ev.agentId, next);
    return true;
  }
  if (ev.kind === "remove") return roster.delete(ev.agentId);
  return false;
}

/**
 * E2 (bug-1206e): coalesce roster events into one store update per frame. The server sends bursts (40-380 events arriving in
 * the same few ms); applying each one was its own full store update + synchronous React commit (25-50 ms each), so a burst
 * froze the window for seconds. Events still reduce into the private roster in arrival order; only the publish is batched.
 * `flush` publishes the final roster with every id a remove event dropped and whether any event was a snapshot: the same end
 * state as applying the events one by one (callers flush first whenever batching would change that, see startRunnerBridge).
 */
export function createRosterBatcher(
  publish: (removedIds: string[], snapshot: boolean) => void,
  schedule: (flush: () => void) => () => void = scheduleFrame,
) {
  let pending: { removed: string[]; snapshot: boolean } | null = null;
  let cancel: (() => void) | null = null;
  const flush = () => {
    cancel?.();
    cancel = null;
    if (!pending) return;
    const { removed, snapshot } = pending;
    pending = null;
    publish(removed, snapshot);
  };
  return {
    flush,
    /** Has a pending remove for `id` (re-adding it in the same batch would skip the archive a one-by-one apply makes). */
    removedPending: (id: string) => !!pending?.removed.includes(id),
    hasPending: () => !!pending,
    add(removedId: string | null, snapshot: boolean) {
      pending ??= { removed: [], snapshot: false };
      if (removedId) pending.removed.push(removedId);
      if (snapshot) pending.snapshot = true;
      cancel ??= schedule(flush);
    },
  };
}

/** Next animation frame, with a timer fallback: rAF does not run in a hidden window and must not hold roster changes forever. */
function scheduleFrame(fn: () => void): () => void {
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    fn();
  };
  const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame(run) : null;
  const timer = setTimeout(run, raf === null ? 0 : 100);
  (timer as { unref?: () => void }).unref?.();
  return () => {
    done = true;
    if (raf !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
    clearTimeout(timer);
  };
}

// Local-first overlay. The store applies optimistic edits (upsertLocalAgent / removeLocalAgent / config picks) instantly, but the
// bridge's private roster only learns about them from the stream, which can lag 1-4s behind on a stalled server. Without this
// overlay the very next SSE tick re-applied the stale roster and snapped the UI back (retired buddy resurrected, old model shown).
const LOCAL_TTL_MS = 30_000;
const OPTIMISTIC_TTL_MS = 5_000;
const retiredIds = new Map<string, number>();
const localAgents = new Map<string, { agent: PaseoAgent; at: number }>();
const optimisticConfig = new Map<string, { patch: Record<string, unknown>; until: number }>();

/** A locally created/replaced agent: keep it in the view until the stream catches up, and never let `removeOldId` come back. */
export function noteLocalUpsert(agent: PaseoAgent, removeOldId?: string): void {
  if (!agent.id.startsWith("rn-")) return;
  retiredIds.delete(agent.id);
  localAgents.set(agent.id, { agent, at: Date.now() });
  if (removeOldId) {
    localAgents.delete(removeOldId);
    optimisticConfig.delete(removeOldId);
    retiredIds.set(removeOldId, Date.now());
  }
}

export function noteLocalRemove(agentId: string): void {
  localAgents.delete(agentId);
  optimisticConfig.delete(agentId);
  retiredIds.set(agentId, Date.now());
}

/** Pin freshly picked config fields (model / currentModeId / thinkingOptionId ...) against older stream ticks until the stream agrees. */
export function setOptimisticConfig(agentId: string, patch: Record<string, unknown>, ttlMs = OPTIMISTIC_TTL_MS): void {
  const prev = optimisticConfig.get(agentId);
  optimisticConfig.set(agentId, { patch: { ...(prev?.patch ?? {}), ...patch }, until: Date.now() + ttlMs });
}

export function clearOptimisticConfig(agentId: string, keys?: string[]): void {
  const cur = optimisticConfig.get(agentId);
  if (!cur) return;
  if (!keys) return void optimisticConfig.delete(agentId);
  for (const k of keys) delete cur.patch[k];
  if (!Object.keys(cur.patch).length) optimisticConfig.delete(agentId);
}

/** Roster as the stream sees it, corrected for local edits the stream has not confirmed yet. */
export function overlayRoster(agents: PaseoAgent[], now = Date.now()): PaseoAgent[] {
  for (const [id, at] of retiredIds) if (now - at > LOCAL_TTL_MS) retiredIds.delete(id);
  const seen = new Set<string>();
  const out: PaseoAgent[] = [];
  for (const a of agents) {
    seen.add(a.id);
    if (retiredIds.has(a.id)) continue;
    localAgents.delete(a.id); // the stream has it now
    let next = a;
    const opt = optimisticConfig.get(a.id);
    if (opt) {
      if (now > opt.until) optimisticConfig.delete(a.id);
      else {
        const patch: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(opt.patch)) {
          if ((a as unknown as Record<string, unknown>)[k] === v) delete opt.patch[k]; // confirmed
          else patch[k] = v;
        }
        if (!Object.keys(opt.patch).length) optimisticConfig.delete(a.id);
        if (Object.keys(patch).length) next = { ...a, ...patch } as PaseoAgent;
      }
    }
    out.push(next);
  }
  for (const [id, { agent, at }] of localAgents) {
    if (now - at > LOCAL_TTL_MS) localAgents.delete(id);
    else if (!seen.has(id) && !retiredIds.has(id)) out.push(agent);
  }
  return out;
}

/**
 * Mirror the runner roster into the store from the VS server's SSE stream (/__vibesquad/runner/events): no polling.
 * `apply` gets the full runner set on each change plus the ids a real archive event removed (agents that merely vanish from
 * a roster are dropped without being archived) and whether this tick is a full roster snapshot; `onConnection` reports the stream
 * itself, which is what makes state.conn "connected" without the Paseo websocket. EventSource reconnects on its own and
 * every reconnect starts with a fresh roster, which also tells open timelines to refetch.
 */
export function startRunnerBridge(apply: (agents: PaseoAgent[], archivedIds: string[], snapshot: boolean) => void, onConnection?: (connected: boolean) => void): void {
  let statusBackoff = RECONNECT_MIN_MS;
  const boot = (): void => {
    fetchRunnerStatus()
    .then((s) => {
      resolveStatusLoaded();
      if (!s) {
        // A transient first /status failure must not leave the bridge dead until a reload: retry with backoff.
        const t = setTimeout(boot, statusBackoff);
        statusBackoff = Math.min(statusBackoff * 2, RECONNECT_MAX_MS);
        (t as { unref?: () => void }).unref?.();
        return;
      }
      if (!s.enabled || typeof EventSource === "undefined") return; // runner off: stay inert for this page load
      const roster = new Map<string, PaseoAgent>();
      let es: EventSource | null = null;
      let backoff = RECONNECT_MIN_MS;
      let retryTimer: ReturnType<typeof setTimeout> | null = null;
      let watchdog: ReturnType<typeof setTimeout> | null = null;
      const stopTimers = () => {
        if (retryTimer) clearTimeout(retryTimer);
        if (watchdog) clearTimeout(watchdog);
        retryTimer = watchdog = null;
      };
      // A native EventSource only retries while CONNECTING; once a reconnect gets a non-200 / non-event-stream reply it is CLOSED
      // for good, so the bridge owns recreation (backoff), plus a watchdog for streams that go silent without erroring.
      const scheduleRetry = () => {
        if (retryTimer) return;
        const delay = backoff;
        backoff = Math.min(backoff * 2, RECONNECT_MAX_MS);
        retryTimer = setTimeout(connect, delay);
        (retryTimer as { unref?: () => void }).unref?.();
      };
      const touch = () => {
        if (watchdog) clearTimeout(watchdog);
        watchdog = setTimeout(() => {
          watchdog = null;
          es?.close?.();
          setRunnerLink(false, onConnection);
          scheduleRetry();
        }, WATCHDOG_MS);
        (watchdog as { unref?: () => void }).unref?.(); // never keeps a Node process (tests, SSR) alive
      };
      const reviveIfClosed = () => {
        if (!es || es.readyState === 2) connect();
      };
      function connect() {
        stopTimers();
        es?.close?.();
        const cur = (es = new EventSource(`${BASE}/events`));
        touch();
        cur.onopen = () => {
          backoff = RECONNECT_MIN_MS;
          touch();
          // The HTTP stream opening is not runner confirmation: only the backend's "connected" event (after its roster check) sets the link up.
          notifyTimeline(undefined, true); // reconnect: anything emitted while the stream was down is lost
          notifyCommitmentChange();
        };
        cur.onerror = () => {
          if (es !== cur) return;
          setRunnerLink(false, onConnection);
          if (cur.readyState === 2) scheduleRetry();
        };
        cur.onmessage = (m) => {
          if (es === cur) touch();
          onMessage(m);
        };
      }
      if (typeof document !== "undefined")
        document.addEventListener("visibilitychange", () => {
          if (document.hidden) return;
          reviveIfClosed();
          notifyTimeline(undefined, true);
          notifyCommitmentChange();
        });
      if (typeof window !== "undefined") window.addEventListener("online", reviveIfClosed);
      const onMessage = (m: MessageEvent) => {
        let ev: RunnerStreamEvent;
        try {
          ev = JSON.parse(m.data);
        } catch {
          return;
        }
        if (ev.kind === "hb") return;
        if (ev.kind === "timeline") return notifyTimeline(ev.agentId);
        if (ev.kind === "commitments") return notifyCommitmentChange(ev.teamId, ev.laneId);
        if (ev.kind === "tester-thread") return notifyTimeline();
        // Runner unreachable: the server says "disconnected" instead of an (empty) roster, so keep every agent we have.
        if (ev.kind === "disconnected" || ev.kind === "connected") batch.flush();
        if (ev.kind === "disconnected") return setRunnerLink(false, onConnection);
        if (ev.kind === "connected") {
          setRunnerLink(true, onConnection);
          notifyCommitmentChange();
          return notifyTimeline(undefined, true);
        }
        // Keep the one-by-one end state: a snapshot, or re-adding an agent a pending remove archives, publishes the batch first.
        if (ev.kind === "roster" || (ev.kind === "agent" && batch.removedPending(ev.agent.id))) batch.flush();
        if (!applyRunnerEventInPlace(roster, ev)) return;
        if (ev.kind === "remove") localAgents.delete(ev.agentId);
        batch.add(ev.kind === "remove" ? ev.agentId : null, ev.kind === "roster");
        if (ev.kind === "roster") batch.flush(); // a snapshot (connect/reconnect, rare) lands at once: rosterLoaded + deep links key off it
      };
      const batch = createRosterBatcher((removed, snapshot) => {
        apply(overlayRoster([...roster.values()]), removed, snapshot);
        if (snapshot) notifyTimeline(undefined, true);
      });
      connect();
    })
    .catch(() => resolveStatusLoaded());
  };
  boot();
}
