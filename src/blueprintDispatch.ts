import { isLiveDuetMember } from "../server/art-duet.mjs";
import type { PaseoAgent } from "./agentTypes";
import { formatRewirePrompt, type RewireIntent } from "./blueprintRewire.ts";
import { DEMO } from "./demoFlag.ts";
import { runnerSend } from "./runnerBridge.ts";

type Target = Pick<PaseoAgent, "id" | "labels" | "title" | "archivedAt"> & {
  status: string;
  teamId?: string;
};

export function resolveBlueprintTargets(agents: readonly Target[], { projectId }: { projectId: string }) {
  const eligible = agents.filter((agent) => {
    const { team, role = "" } = agent.labels;
    return projectId && (agent.teamId ?? team) === projectId && isLiveDuetMember(agent)
      && !/^former-/i.test(role.trim()) && !/\(old\)|^\s*former-/i.test(agent.title ?? "");
  });
  const priority = (agent: Target) => {
    const role = agent.labels.role?.trim().toLowerCase();
    const lane = agent.labels.lane?.trim().toLowerCase();
    if (lane === "blueprint" && role === "lead") return 0;
    if (lane === "blueprint" && role === "brainstorm") return 1;
    if (lane === "vibesquad" && role === "lead") return 2;
    return role === "lead" ? 3 : role === "brainstorm" ? 4 : 5;
  };
  eligible.sort((a, b) => priority(a) - priority(b));
  return { eligible, defaultTarget: eligible[0] };
}

export async function dispatchBlueprintRewire(
  agentId: string,
  targets: ReturnType<typeof resolveBlueprintTargets>,
  intent: RewireIntent,
) {
  if (DEMO) throw new Error("Sending is unavailable in demo mode.");
  if (!targets.eligible.some(({ id }) => id === agentId)) throw new Error("Choose a live project agent.");
  await runnerSend(agentId, formatRewirePrompt(intent));
}
