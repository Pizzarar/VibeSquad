// The Lead successor sequence shared by the Classic dialog (HandoffModal) and the One Chat provider switch (oneChatSwap):
// packet -> spawn the ord+1 lead -> retire the old lead -> re-parent its live workers -> log. One route, two callers.
import type { defaultSpawnConfigFor } from "./antigravity";
import { coordinatorSwitchChoices } from "./coordinatorChoices";
import { DEMO } from "./demoFlag";
import { successorSpawnRequest, type createSuccessorSpawn, type HandoffDraft } from "./handoffDraft";
import { getPaseoState, sendMessage, spawnTeamAgent, updateAgent } from "./paseo";
import { getProfilesState, type Profile } from "./profiles";
import { buildName } from "./TeamActions";
import { postLog } from "./TeamFeed";
import { ordOf, resolve, retiredLeadTitle, type Member, type TeamView } from "./teams";

const PARENT = "vs.parent"; // the runner's one parent key (server/identity.mjs, lead-handoff repoint)
const labelsOf = (m: Member) => (m.agent.labels ?? {}) as Record<string, string>;
const isLiveChildWorker = (m: Member, lead: Member): boolean =>
  m.kind === "worker" && m.laneId === lead.laneId && !m.agent.archivedAt && m.agent.status !== "closed" && labelsOf(m)[PARENT] === lead.agent.id;

export type Packet = { exists: boolean; path: string; running?: boolean; error?: string };

const HANDOFF_POLL_MS = 1000;
const HANDOFF_POLL_LIMIT_MS = 60_000;
// The remote proxy strips `path` from JSON responses, so fall back to the conventional packet location.
export const packetPathFor = (team: string, lane: string) => `~/.vibesquad/teams/${team}/packet-${lane}.md`;

export async function packetStatus(team: string, lane: string): Promise<Packet> {
  if (DEMO) return { exists: false, path: packetPathFor(team, lane) };
  const res = await fetch(`/__vibesquad/handoff?team=${encodeURIComponent(team)}&lane=${encodeURIComponent(lane)}`);
  if (!res.ok) throw new Error(`packet check failed (${res.status})`);
  const p = (await res.json()) as Partial<Packet>;
  return { ...p, exists: Boolean(p.exists), path: p.path ?? packetPathFor(team, lane) };
}

async function runHandoff(team: string, lane: string, agentId: string): Promise<Packet & { ran?: boolean; note?: string }> {
  if (DEMO) return { exists: true, path: packetPathFor(team, lane), ran: true };
  const res = await fetch("/__vibesquad/handoff", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ team, lane, agentId }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? `vs handoff failed (${res.status})`);
  // 202: `vs handoff` is still running server-side (it can take up to 60 s); poll until the packet lands.
  if (res.status === 202 || body.accepted || body.running) {
    const deadline = Date.now() + HANDOFF_POLL_LIMIT_MS;
    let status: Packet = { exists: false, path: packetPathFor(team, lane), running: true };
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, HANDOFF_POLL_MS));
      status = await packetStatus(team, lane);
      if (status.exists || !status.running) break;
    }
    if (status.error && !status.exists) throw new Error(`vs handoff failed: ${status.error}`);
    return { ...status, ran: !status.running };
  }
  return { ...body, path: body.path ?? packetPathFor(team, lane) };
}

/** Names, labels and live workers for replacing `lead` with the next ord. */
export function leadSuccessorPlan(view: TeamView, lead: Member, profileName: string) {
  const laneId = lead.laneId ?? "";
  const laneName = view.lanes.find((l) => l.lane.id === laneId)?.lane.name ?? laneId;
  const ord = ordOf(lead.agent);
  const next = buildName({ team: view.team.id, laneId, laneName, role: "lead", profile: profileName, ord: String(ord + 1), topic: "", task: "", job: "" });
  const oldTitle = retiredLeadTitle(laneName || laneId, laneId, ord, labelsOf(lead).job);
  const workers = view.members.filter((m) => isLiveChildWorker(m, lead));
  return {
    teamId: view.team.id, laneId, laneName, ord, next, oldTitle, workers,
    promptFor: (packetPath: string) => `You are the successor lead for the ${laneName} lane (ord${ord + 1}). Read the handoff packet at ${packetPath} first, then continue the lane. The previous lead is now "${oldTitle}"; its live workers have been re-parented to you. Reply confirming takeover so the previous lead can be retired.`,
  };
}

/** Runs the whole sequence once. Reuse the same `spawnOnce` on a retry: a confirmed successor is never spawned twice. */
export async function runLeadSuccessor(opts: {
  plan: ReturnType<typeof leadSuccessorPlan>;
  lead: Member;
  profile: Profile;
  defaults: ReturnType<typeof defaultSpawnConfigFor>;
  draft?: HandoffDraft;
  initialProfileName?: string;
  title: string;
  labels: Record<string, string>;
  prompt: string;
  packet: Packet | null;
  spawnOnce: ReturnType<typeof createSuccessorSpawn>;
  onStep?: (step: string) => void;
  onSpawned?: (id: string) => void;
  /** Runs right before a new successor is spawned (not on a repeat): throw to abort. */
  beforeSpawn?: () => void;
}): Promise<{ id: string }> {
  const { plan, lead, profile, defaults, draft, initialProfileName, title, labels, prompt, packet, spawnOnce, onStep, onSpawned, beforeSpawn } = opts;
  const { teamId, laneId } = plan;
  if (!packet?.exists) {
    onStep?.("Running vs handoff…");
    const p = await runHandoff(teamId, laneId, lead.agent.id);
    if (!p.exists) throw new Error(`Packet not found at ${p.path}. Run \`vs handoff\` from the lead first.`);
  }
  const available = coordinatorSwitchChoices(getProfilesState(), "lead", laneId, profile.name);
  if (!available.some(choice => choice.name === profile.name && choice.profile.provider === profile.provider)) {
    throw new Error("The selected Lead provider is unavailable.");
  }
  onStep?.("Spawning successor…");
  const r = await spawnOnce((prompt) => {
    beforeSpawn?.();
    return spawnTeamAgent(successorSpawnRequest({
      profile, defaults, draft, initialProfileName, title, prompt, cwd: lead.agent.cwd,
      labels: { "vs.handoff-from": lead.agent.id, ...labels },
    }));
  }, prompt, draft);
  onSpawned?.(r.id);
  await finishLeadSuccessor({ plan, lead, title, packet, successorId: r.id, onStep });
  return r;
}

/** Everything after the spawn: retire the old lead, re-parent its workers, log. Needs no profile or packet, and is safe to repeat. */
export async function finishLeadSuccessor({ plan, lead, title, packet, successorId, onStep }: {
  plan: ReturnType<typeof leadSuccessorPlan>;
  lead: Member;
  title: string;
  packet: Packet | null;
  successorId: string;
  onStep?: (step: string) => void;
}): Promise<void> {
  const { teamId, laneId, ord, oldTitle, workers } = plan;
  onStep?.("Retiring old lead…");
  await updateAgent(lead.agent.id, { name: oldTitle, labels: { ...labelsOf(lead), role: "former-lead", ord: String(ord), "handoff-successor": successorId } });
  // A worker that joined while the packet loaded or the successor spawned is not in the plan's list: re-read the live agents.
  const known = new Set(workers.map((w) => w.agent.id));
  const late = resolve(getPaseoState().agents)
    .filter((m) => {
      if (known.has(m.agent.id)) return false;
      const l = labelsOf(m);
      const rawLane = String(l.lane ?? l.lead ?? "").trim();
      // When a lead's team/lane isn't in TEAMS (e.g. dynamic or test lanes), a child worker carrying only vs.parent
      // (or matching unregistered team/lane labels) resolves to laneId=null; preserve the same-lane check without dropping it.
      const candidate =
        m.laneId === null &&
        l.orphan !== "1" &&
        l.orphan !== "true" &&
        (!l.team || l.team === teamId) &&
        (!rawLane || rawLane === lead.laneId)
          ? { ...m, laneId: lead.laneId }
          : m;
      return isLiveChildWorker(candidate, lead);
    })
    .map((m) => ({ agent: m.agent }));
  const toMove = [...workers.map((w) => ({ agent: w.agent })), ...late];
  onStep?.(`Re-parenting ${toMove.length} worker(s)…`);
  for (const w of toMove) {
    await updateAgent(w.agent.id, { labels: { ...((w.agent.labels ?? {}) as Record<string, string>), [PARENT]: successorId } });
    await sendMessage(w.agent.id, `Report to ${title} (${successorId}).`).catch(() => {});
  }
  await postLog(teamId, {
    type: "handoff",
    agent: title,
    lane: laneId,
    text: `ord${ord} -> ord${ord + 1}: successor spawned (trigger=owner), ${toMove.length} worker(s) re-parented.`.slice(0, 240),
    refs: [packet?.path ?? packetPathFor(teamId, laneId)],
  }).catch(() => {});
}
