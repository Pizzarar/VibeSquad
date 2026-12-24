import type { BlueprintEdge, BlueprintGraph, BlueprintNode } from "./blueprintLogic.ts";

/** "DarkroomStationView" reads as "Darkroom Station View". Labels that already have spaces stay as they are. */
export const readableLabel = (label: string) => /\s/.test(label) ? label : label
  .replace(/[_-]+/g, " ")
  .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
  .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
  .trim().replace(/^[a-z]/, (letter) => letter.toUpperCase()) || label;

/** The name a person sees in the app: its menu or tab name when the scan found one, else the code name in plain words. */
export function nodeName(node: { label: string; kind: string; meta?: BlueprintNode["meta"] }): string {
  if (node.meta?.title) return node.meta.title;
  const name = readableLabel(node.label);
  return node.kind === "screen" ? name.replace(/ view$/i, "") : name;
}

/** VibeSquad's own screens that have no entry in its tab table, by the name the app shows for them. */
const vibeSquadNames: Record<string, string> = {
  App: "VibeSquad window",
  BoringHome: "Home",
  BoringDecisionDesk: "Decide",
  BoringReturnView: "While you were away",
  ChangesPanel: "Changes",
  FeatureDetailView: "Feature page",
  MermaidView: "Diagram",
  PhoneUsageView: "Usage on the phone",
  ProposalApplyView: "Apply a proposal",
  ProposalsDocView: "Proposals",
  RemotePairScreen: "Pair this device",
  RemoteRoot: "Start",
  Timeline: "Chat",
};
/** Pieces of one page that the scan lists on their own. They stay reachable under "Code files". */
const vibeSquadParts = new Set(["DarkroomView", "FeatureTimelineView", "MockStation", "RelaySessionPill", "ReleaseInfoView",
  "ReleaseMockView", "ShellV2TryMonitor", "TimelineBoardView", "UsageMockView"]);

/** Gives VibeSquad's own map the names its owner knows. Every other project keeps what the scan found. */
export function nameScreens<T extends Pick<BlueprintGraph, "nodes">>(graph: T): T {
  const screen = (name: string) => graph.nodes.some((node) => node.kind === "screen" && node.label === name);
  if (!screen("BoringHome") || !screen("BoringDecisionDesk")) return graph;
  return { ...graph, nodes: graph.nodes.map((node) => {
    if (node.kind !== "screen") return node;
    if (vibeSquadParts.has(node.label)) return { ...node, kind: "system" as const };
    const title = node.meta?.title ?? (Object.hasOwn(vibeSquadNames, node.label) ? vibeSquadNames[node.label] : undefined);
    return title ? { ...node, meta: { ...node.meta, title } } : node;
  }) };
}

export type ScreenLink = BlueprintEdge & { via?: string[] };

/** The map with code files left out: one link per pair of screens, following code files that sit between them. */
export function screenLinks(graph: Pick<BlueprintGraph, "nodes" | "edges">): { screens: BlueprintNode[]; links: ScreenLink[] } {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const owner = (id: string) => {
    const node = nodes.get(id);
    return node?.kind === "control" ? node.parentId ?? id : id;
  };
  const outgoing = new Map<string, { to: string; edge: BlueprintEdge }[]>();
  for (const edge of graph.edges) {
    const from = owner(edge.from);
    const list = outgoing.get(from) ?? [];
    list.push({ to: owner(edge.to), edge });
    outgoing.set(from, list);
  }
  const screens = graph.nodes.filter((node) => node.kind === "screen");
  const links: ScreenLink[] = [];
  for (const screen of screens) {
    const seen = new Set([screen.id]);
    const queue: { id: string; first?: BlueprintEdge; via: string[] }[] = [{ id: screen.id, via: [] }];
    for (let step = queue.shift(); step; step = queue.shift()) {
      for (const { to, edge } of outgoing.get(step.id) ?? []) {
        if (seen.has(to)) continue;
        seen.add(to);
        const node = nodes.get(to);
        const first = step.first ?? edge;
        if (node?.kind === "screen") {
          links.push(step.via.length
            ? { ...first, id: JSON.stringify(["via", screen.id, to]), from: screen.id, to, label: undefined, via: step.via }
            : { ...first, from: screen.id, to });
        } else if (node?.kind === "system") {
          queue.push({ id: to, first, via: [...step.via, node.label] });
        }
      }
    }
  }
  return { screens, links };
}

/** "A, B, C and 4 more" */
export function nameList(names: readonly string[], limit = 3): string {
  const unique = [...new Set(names)];
  const shown = unique.slice(0, limit);
  const rest = unique.length - shown.length;
  if (rest) return `${shown.join(", ")} and ${rest} more`;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0] ?? "";
}
