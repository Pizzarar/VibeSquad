// Wires the composer queue flusher to the live roster. Started once from main.tsx.
import type { PaseoAgent } from "./agentTypes";
import { getDraft, setDraft } from "./drafts";
import { addImages, blobsToPaseoImages, rememberSent } from "./imageDrafts";
import { isLeadAgentRole, isSameLeadLane, leadPredecessorLinkOf } from "./oneChatHandoff";
import { getPaseoState, sendMessage, subscribePaseo } from "./paseo";
import { restoredDraft } from "./sendGuard";
import { queuedAgentIds, restoreText, rosterForQueue, startQueueFlusher, takeQueued } from "./composerQueue";

const handoffMovedNotice = new Set<string>();

/** True once if a queued message from a predecessor lead was moved into `agentId`'s draft before the drawer saw it. */
export function consumeQueuedMovedToDraft(agentId: string): boolean {
  return handoffMovedNotice.delete(agentId);
}

function findLiveSuccessor(agents: Map<string, PaseoAgent>, oldId: string, oldAgent: PaseoAgent | undefined): PaseoAgent | undefined {
  if (oldAgent && !isLeadAgentRole((oldAgent.labels as Record<string, string> | undefined)?.role)) return undefined;
  const children = new Map<string, PaseoAgent[]>();
  for (const a of agents.values()) {
    const pred = leadPredecessorLinkOf(a)?.id;
    if (!pred) continue;
    if (oldAgent && !isSameLeadLane(oldAgent, a)) continue;
    const list = children.get(pred);
    if (list) list.push(a);
    else children.set(pred, [a]);
  }
  const seen = new Set<string>([oldId]);
  const queue = [...(children.get(oldId) ?? [])];
  while (queue.length) {
    const cur = queue.shift()!;
    if (seen.has(cur.id)) continue;
    seen.add(cur.id);
    if (!cur.archivedAt && cur.status !== "closed") return cur;
    const next = children.get(cur.id);
    if (next) queue.push(...next);
  }
  return undefined;
}

let rescuing = false;
// Before pruneQueued runs on a roster update (which fires synchronously before React's useLayoutEffect),
// rescue any queued turns from a gone or closed/archived lead into its live successor's draft (never auto-sent).
function rescueHandedOffQueues(agents: Map<string, PaseoAgent>) {
  if (rescuing) return;
  rescuing = true;
  try {
    for (const id of queuedAgentIds()) {
      const old = agents.get(id);
      if (old && !old.archivedAt && old.status !== "closed") continue;
      const succ = findLiveSuccessor(agents, id, old);
      if (!succ) continue;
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
      handoffMovedNotice.add(succ.id);
    }
  } finally {
    rescuing = false;
  }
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
      if (r.loaded) rescueHandedOffQueues(st.agents);
      return r;
    },
  });
}
