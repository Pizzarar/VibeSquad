// One Chat provider switch: runs the Classic Lead handoff in place of its dialog. State is per lane and lives outside React,
// so it survives the drawer remounting when the chat moves from the old lead to its successor mid-switch.
import { useSyncExternalStore } from "react";
import type { PaseoAgent } from "./agentTypes";
import { automaticPickLabels } from "../server/coordinator-profiles.mjs";
import { defaultSpawnConfigFor } from "./antigravity";
import { addAttachments, clearAttachments, getAttachments } from "./attachments";
import { getQueued } from "./composerQueue";
import { addCtxSource, clearCtxSources, getCtxSources } from "./contextSources";
import { successorCoordinatorChoice } from "./coordinatorChoices";
import { getDraft, setDraft } from "./drafts";
import { createSuccessorSpawn, type HandoffDraft } from "./handoffDraft";
import { addImages, clearImages, getImages } from "./imageDrafts";
import { finishLeadSuccessor, leadSuccessorPlan, packetStatus, runLeadSuccessor } from "./leadSuccessor";
import { getPaseoState } from "./paseo";
import { getProfilesState } from "./profiles";
import type { Member, TeamView } from "./teams";

export type OneChatSwap = {
  key: string;
  phase: "switching" | "failed";
  leadId: string;
  error?: string;
  /** Set once the new lead exists: a retry only finishes the handoff, whatever the composer now holds. */
  successorId?: string;
  /** Carried an owner message. Until the new lead exists that text may be edited or thrown away, so only a new send can retry it. */
  fromDraft?: boolean;
};

const swaps = new Map<string, OneChatSwap>();
const retries = new Map<string, () => void>();
const listeners = new Set<() => void>();
const keyOf = (team: string, lane: string) => `${team}:${lane}`.toLowerCase();

const subscribe = (l: () => void) => { listeners.add(l); return () => void listeners.delete(l); };

function put(key: string, swap: Omit<OneChatSwap, "key"> | null) {
  if (swap) swaps.set(key, { key, ...swap });
  else { swaps.delete(key); retries.delete(key); }
  listeners.forEach(l => l());
}

/** The switch this chat is part of: as the old lead, as its successor, or (while running or half done) as the lane's current lead. */
export function oneChatSwapFor(agent: Pick<PaseoAgent, "id" | "labels">): OneChatSwap | undefined {
  for (const swap of swaps.values()) if (swap.leadId === agent.id || swap.successorId === agent.id) return swap;
  const labels = (agent.labels ?? {}) as Record<string, string>;
  const inLane = swaps.get(keyOf(labels.team ?? "", labels.lane || labels.lead || ""));
  return inLane && (inLane.phase === "switching" || inLane.successorId) ? inLane : undefined;
}

export function useOneChatSwap(agent: Pick<PaseoAgent, "id" | "labels"> | null): OneChatSwap | undefined {
  const read = () => (agent ? oneChatSwapFor(agent) : undefined);
  return useSyncExternalStore(subscribe, read, read);
}

/** Why a switch cannot start now; null = the lead is idle with nothing waiting that a switch would strand. */
export function swapBlockedReason(agent: Pick<PaseoAgent, "status" | "pendingPermissions">, queued: number, sending = false): string | null {
  // A Send still expanding its message would land on the retired lead if the switch spawned meanwhile.
  if (sending) return "Can't switch while a message is sending.";
  if (agent.status === "running" || agent.status === "initializing") return "Can't switch until the current turn finishes.";
  if (agent.status === "error") return "Can't switch while this lead is in an error state. Get it back to idle first.";
  if (agent.status !== "idle") return "Can't switch: this lead's session is closed.";
  if (agent.pendingPermissions?.length) return "Answer the open permission request before switching.";
  if (queued > 0) return "Send or cancel the queued message before switching.";
  return null;
}

/** Why a failed switch blocks a new one: its new lead exists, but the old lead or its workers are not all moved yet. */
export function unfinishedSwapReason(swap: OneChatSwap | undefined): string | null {
  return swap?.phase === "failed" && swap.successorId ? "The last switch isn't finished. Press Retry to finish it first." : null;
}

/** Whatever is still in the old lead's composer follows the chat to the new lead. */
export function moveComposer(from: string, to: string) {
  const text = getDraft(`${from}:draft`);
  if (text) {
    const typed = getDraft(`${to}:draft`);
    setDraft(`${to}:draft`, typed ? `${text}\n${typed}` : text);
    setDraft(`${from}:draft`, "");
  }
  const images = getImages(`${from}:images`);
  if (images.length) {
    addImages(`${to}:images`, images.map(i => new File([i.blob], i.name, { type: i.mimeType })));
    clearImages(`${from}:images`);
  }
  const files = getAttachments(`${from}:files`);
  if (files.length) {
    addAttachments(`${to}:files`, files.map(f => f.file));
    clearAttachments(`${from}:files`);
  }
  const sources = getCtxSources(from);
  if (sources.length) {
    for (const { id: _id, ...source } of sources) addCtxSource(to, source);
    clearCtxSources(from);
  }
}

/** Starts the switch unless one is already running in this lane. False = nothing started. */
export function startOneChatSwap({ view, lead, profileName, draft }: {
  view: TeamView; lead: Member; profileName: string; draft?: HandoffDraft;
}): boolean {
  const key = keyOf(view.team.id, lead.laneId ?? "");
  const existing = swaps.get(key);
  if (existing?.phase === "switching") return false;
  // This lead already has a successor: finish that handoff, never spawn a second one.
  if (existing?.successorId && existing.leadId === lead.agent.id) return retryOneChatSwap(key);
  // Any other lead here (its successor): a new switch would replace the only Retry that can finish the last one.
  if (unfinishedSwapReason(existing)) return false;

  const spawnOnce = createSuccessorSpawn();
  const leadId = lead.agent.id;
  const fromDraft = !!draft;
  let successorId: string | undefined;
  let finish: (() => Promise<void>) | undefined; // set at the spawn: from then on a Retry only finishes the handoff
  const run = async () => {
    put(key, { phase: "switching", leadId, successorId, fromDraft });
    try {
      if (finish) {
        await finish();
        moveComposer(leadId, successorId!);
        put(key, null);
        return;
      }
      // The live agent, not the one captured at the click: a turn may have started since (or before a Retry).
      const assertIdle = () => {
        const live = getPaseoState().agents.get(leadId) ?? lead.agent;
        const blocked = swapBlockedReason(live, getQueued(leadId).length);
        if (blocked) throw new Error(blocked);
      };
      assertIdle();
      const { picked: profile } = successorCoordinatorChoice(getProfilesState(), lead.laneId ?? "", profileName);
      // No dialog shows the pick here, so never fall through to another provider's profile.
      if (!profile || profile.name !== profileName) throw new Error("The selected Lead provider is unavailable.");
      const plan = leadSuccessorPlan(view, lead, profile.name);
      const packet = await packetStatus(plan.teamId, plan.laneId);
      const { id } = await runLeadSuccessor({
        plan, lead, profile, defaults: defaultSpawnConfigFor(profile.provider), draft, initialProfileName: profileName,
        title: plan.next.title,
        labels: { ...plan.next.labels, ...automaticPickLabels(profile.name, profileName), "vs.swap-if-idle": "1" },
        prompt: plan.promptFor(packet.path), packet, spawnOnce,
        beforeSpawn: assertIdle, // the packet load took time: the lead may be running by now
        onSpawned(id) {
          successorId = id;
          finish = () => finishLeadSuccessor({ plan, lead, title: plan.next.title, packet, successorId: id });
          moveComposer(leadId, id);
          put(key, { phase: "switching", leadId, successorId, fromDraft });
        },
      });
      moveComposer(leadId, id); // typed into the old composer before the chat moved over
      put(key, null);
    } catch (e) {
      put(key, { phase: "failed", leadId, successorId, fromDraft, error: e instanceof Error ? e.message : String(e) });
    }
  };
  retries.set(key, () => void run());
  void run();
  return true;
}

/** What Retry does for a failed switch. A one-click switch always replays itself: it never reads the composer or the picker as they are now. */
export function swapRetryAction(swap: Pick<OneChatSwap, "successorId" | "fromDraft">, stagedSwitch: unknown): "replay" | "staged-send" {
  return swap.successorId || !swap.fromDraft || !stagedSwitch ? "replay" : "staged-send";
}

/** False = nothing retried. A first attempt's message is never sent again from here: start a new switch with the current one. */
export function retryOneChatSwap(key: string): boolean {
  const retry = retries.get(key);
  const swap = swaps.get(key);
  if (!retry || swap?.phase !== "failed" || (swap.fromDraft && !swap.successorId)) return false;
  retry();
  return true;
}

/** Drop a failure that happened before any new lead existed; after that only a retry can finish the handoff. */
export function dismissOneChatSwap(key: string) {
  const swap = swaps.get(key);
  if (swap?.phase === "failed" && !swap.successorId) put(key, null);
}
