// Wires the composer queue flusher to the live roster. Started once from main.tsx.
import type { PaseoAgent } from "./agentTypes";
import { getDraft, setDraft } from "./drafts";
import { addImages, blobsToPaseoImages, rememberSent } from "./imageDrafts";
import { isLeadAgentRole, isSameLeadLane, leadPredecessorLinkOf } from "./oneChatHandoff";
import { getPaseoState, sendMessage, subscribePaseo } from "./paseo";
import { restoredDraft } from "./sendGuard";
import { queuedAgentIds, restoreText, rosterForQueue, startQueueFlusher, takeQueued } from "./composerQueue";

const handoffMovedNotice = new Set<string>();
const handoffNoticeListeners = new Set<() => void>();

/** True once if a queued message from a predecessor lead was moved into `agentId`'s draft before the drawer saw it. */
export function consumeQueuedMovedToDraft(agentId: string): boolean {
  return handoffMovedNotice.delete(agentId);
}

/** Subscribe to queued-message-moved notices so an already-open successor drawer shows the notice once. */
export function subscribeQueuedMovedToDraft(listener: () => void): () => void {
  handoffNoticeListeners.add(listener);
  return () => { handoffNoticeListeners.delete(listener); };
}

function notifyQueuedMovedToDraft(agentId: string) {
  handoffMovedNotice.add(agentId);
  for (const l of handoffNoticeListeners) l();
}

const roleOf = (a: PaseoAgent) => ((a.labels as Record<string, string> | undefined)?.role ?? "").trim().toLowerCase();

type SuccessorResult = { succ?: PaseoAgent; keep?: boolean };

function findLiveSuccessor(agents: Map<string, PaseoAgent>, oldId: string, oldAgent: PaseoAgent | undefined): SuccessorResult {
  if (oldAgent && !isLeadAgentRole(roleOf(oldAgent))) return {};
  const children = new Map<string, PaseoAgent[]>();
  for (const a of agents.values()) {
    const pred = leadPredecessorLinkOf(a)?.id;
    if (!pred) continue;
    if (!isLeadAgentRole(roleOf(a))) continue;
    const list = children.get(pred);
    if (list) list.push(a);
    else children.set(pred, [a]);
  }
  const direct = children.get(oldId) ?? [];
  let anchor: PaseoAgent | undefined = oldAgent;
  if (anchor) {
    if (!isSameLeadLane(anchor, anchor)) return { keep: true };
  } else {
    // Old lead is gone from the roster: require one unambiguous, establishable lane from direct lead children.
    if (!direct.length) return {};
    const first = direct[0];
    if (!isSameLeadLane(first, first)) return { keep: true };
    for (let i = 1; i < direct.length; i++) {
      if (!isSameLeadLane(first, direct[i])) return { keep: true };
    }
    anchor = first;
  }
  const seen = new Set<string>([oldId]);
  const queue = [...direct];
  let sawUnknownLane = false;
  while (queue.length) {
    const cur = queue.shift()!;
    if (seen.has(cur.id)) continue;
    seen.add(cur.id);
    if (!isSameLeadLane(anchor, cur)) {
      if (!isSameLeadLane(cur, cur)) sawUnknownLane = true;
      continue;
    }
    if (!cur.archivedAt && cur.status !== "closed" && roleOf(cur) === "lead") return { succ: cur };
    const next = children.get(cur.id);
    if (next) queue.push(...next);
  }
  return sawUnknownLane ? { keep: true } : {};
}

let rescuing = false;
// Before pruneQueued runs on a roster update (which fires synchronously before React's useLayoutEffect),
// rescue any queued turns from a gone or closed/archived lead into its live successor's draft (never auto-sent).
// Returns gone agent IDs whose lane couldn't be established so pruneQueued keeps them recoverable.
export function rescueHandedOffQueues(agents: Map<string, PaseoAgent>): Set<string> {
  if (rescuing) return new Set(queuedAgentIds());
  const keepIds = new Set<string>();
  rescuing = true;
  try {
    for (const id of queuedAgentIds()) {
      const old = agents.get(id);
      if (old && !old.archivedAt && old.status !== "closed") continue;
      const { succ, keep } = findLiveSuccessor(agents, id, old);
      if (!succ) {
        if (keep) keepIds.add(id);
        continue;
      }
      const items = takeQueued(id);
      if (!items.length) continue;
      const text = restoreText(items);
      if (text) {
        const key = `${succ.id}:draft`;
        setDraft(key, restoredDraft(text, getDraft(key)));
      }
      const images = items.flatMap((q) => q.images ?? []);
      if (images.length) {
        addImages(`${succ.id}:images`, images.map((im) => new File([im.blob], im.name, { type: im.mimeType })));
      }
      notifyQueuedMovedToDraft(succ.id);
    }
  } finally {
    rescuing = false;
  }
  return keepIds;
}

export async function flushQueued(agentId: string, text: string, images: Array<{ blob: Blob }>) {
  if (images.length) {
    await sendMessage(agentId, text, await blobsToPaseoImages(images), { activeTurnBehavior: "steer" });
    rememberSent(agentId, text, images);
  } else {
    await sendMessage(agentId, text, undefined, { activeTurnBehavior: "steer" });
  }
}

export function startComposerQueueFlusher() {
  return startQueueFlusher({
    getStatus: (id) => getPaseoState().agents.get(id)?.status,
    subscribe: subscribePaseo,
    send: flushQueued,
    roster: () => {
      const st = getPaseoState();
      const r = rosterForQueue(st);
      if (!r.loaded) return r;
      const keepIds = rescueHandedOffQueues(st.agents);
      return keepIds.size ? { loaded: true, has: (id: string) => st.agents.has(id) || keepIds.has(id) } : r;
    },
  });
}
