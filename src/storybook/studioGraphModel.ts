import type { StudioEdge, StudioFinding, StudioIndexData, StudioNode } from "./studioTypes";

export const STUDIO_GRAPH_NODE_WIDTH = 220;
export const STUDIO_GRAPH_NODE_HEIGHT = 96;

export type StudioGraphFilters = {
  query: string;
  brokenOnly: boolean;
  act: string;
  faction: string;
  area: string;
  speaker: string;
};

export const EMPTY_STUDIO_GRAPH_FILTERS: StudioGraphFilters = {
  query: "", brokenOnly: false, act: "", faction: "", area: "", speaker: "",
};

export type StudioGraphItem = {
  id: string;
  title: string;
  kind: string;
  missing: boolean;
  canDrill: boolean;
  findingCount: number;
  position: { x: number; y: number };
};
export type StudioGraphLink = {
  id: string;
  source: string;
  target: string;
  relation: string;
  unresolved: boolean;
};
export type StudioGraphModel = { nodes: StudioGraphItem[]; edges: StudioGraphLink[] };
export type StudioLedgerHighlight = { nodeIds: ReadonlySet<string>; edgeIds: ReadonlySet<string> };

export const studioTitle = (node: StudioNode) =>
  String(node.data.title || node.data.name || node.data.text || node.id.split("#").at(-1) || node.id);
export const studioBaseId = (id: string) => id.split("#")[0];
const isChildOf = (id: string, parent: string) => id.startsWith(parent + "#");
const byId = <T extends { id: string }>(a: T, b: T) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

export function studioEdgeKey(edge: StudioEdge): string {
  return [edge.source.id, edge.target?.id ?? edge.ref, edge.relation, edge.location?.pointer ?? ""].join("::");
}

export type StudioFacet = "act" | "faction" | "area" | "speaker";
/** A facet value; quests name their NPC as `giver`, which counts as the quest's speaker. */
export function studioFacetValue(node: StudioNode | undefined, key: StudioFacet): unknown {
  if (!node) return undefined;
  return node.data[key] ?? (key === "speaker" && node.kind === "quest" ? node.data.giver : undefined);
}

function searchable(node: StudioNode): string {
  return `${node.id} ${JSON.stringify(node.data)}`.toLowerCase();
}

/**
 * `inherited` are the nodes a node takes context from, nearest first: a dialogue node's parent dialogue, or a missing
 * placeholder's source quest / source dialogue node + its dialogue. A facet is the first one set along that chain;
 * the text search matches the node or any of them.
 */
export function studioNodeMatchesFilters(
  node: StudioNode,
  filters: StudioGraphFilters,
  findings: StudioFinding[],
  inherited?: StudioNode | readonly (StudioNode | undefined)[],
): boolean {
  const chain = [node, ...(Array.isArray(inherited) ? inherited : [inherited])]
    .filter((item): item is StudioNode => item != null);
  const query = filters.query.trim().toLowerCase();
  if (query && !chain.some(item => searchable(item).includes(query))) return false;
  if (filters.brokenOnly && !findings.some(finding =>
    finding.subject.id === node.id || isChildOf(finding.subject.id, node.id))) return false;
  for (const key of ["act", "faction", "area", "speaker"] as const) {
    if (!filters[key]) continue;
    const value = chain.map(item => studioFacetValue(item, key)).find(v => v !== undefined && v !== null);
    if (String(value ?? "") !== filters[key]) return false;
  }
  return true;
}

function placeholder(id: string, kind: string): StudioNode {
  return {
    id, kind, parent: null, deleted: false,
    data: { title: id }, location: { file: "", pointer: "" },
  };
}

function questNodes(index: StudioIndexData): StudioNode[] {
  return Object.values(index.symbols)
    .filter(node => node.kind === "quest" && !node.parent && !node.deleted)
    .sort(byId);
}

function relevantQuestEdges(index: StudioIndexData): StudioEdge[] {
  return index.edges.filter(edge =>
    (edge.source.kind === "quest" || edge.source.id.startsWith("quest.")) &&
    ((edge.target?.kind === "quest" || (!edge.target && edge.ref.startsWith("quest.")))));
}

function relevantDialogueEdges(index: StudioIndexData): StudioEdge[] {
  return index.edges.filter(edge =>
    (edge.relation === "choice" || edge.relation === "goto") &&
    (edge.source.kind === "dialogue-node" || edge.source.id.startsWith("dlg.")));
}

export function dialogueRootsFor(index: StudioIndexData, id: string): string[] {
  const base = studioBaseId(id);
  if (base.startsWith("dlg.") && !index.symbols[id]) return [];
  const node = index.symbols[id] ?? index.symbols[base];
  if (node?.kind === "dialogue" || node?.kind === "dialogue-node") return [base];
  if (node?.kind !== "quest") return [];
  const stepId = id.includes("#") ? id.slice(id.indexOf("#") + 1) : "";
  const steps = Array.isArray(node.data.steps) ? node.data.steps : [];
  const stepIndex = steps.findIndex(step => step && typeof step === "object" &&
    "id" in step && String(step.id) === stepId);
  if (stepId && stepIndex < 0) return [];
  const roots = new Set<string>();
  for (const edge of index.edges) {
    if (edge.relation !== "dialogue" || studioBaseId(edge.source.id) !== base) continue;
    if (stepIndex >= 0 && !edge.location?.pointer.startsWith(`/steps/${stepIndex}/`)) continue;
    const target = edge.target?.id ?? edge.ref;
    if (target.startsWith("dlg.")) roots.add(studioBaseId(target));
  }
  return [...roots].sort();
}

function expandDialogueRoots(index: StudioIndexData, initial: string[]): string[] {
  const roots = new Set(initial);
  const pending = [...initial];
  const edges = relevantDialogueEdges(index);
  while (pending.length) {
    const root = pending.shift()!;
    for (const edge of edges) {
      if (studioBaseId(edge.source.id) !== root) continue;
      const target = edge.target?.id ?? edge.ref;
      if (!target.startsWith("dlg.")) continue;
      const targetRoot = studioBaseId(target);
      if (!roots.has(targetRoot)) {
        roots.add(targetRoot);
        pending.push(targetRoot);
      }
    }
  }
  return [...roots].sort();
}

function makeItem(node: StudioNode, index: StudioIndexData, findings: StudioFinding[], missing = false): StudioGraphItem {
  return {
    id: node.id,
    title: studioTitle(node),
    kind: node.kind,
    missing,
    canDrill: dialogueRootsFor(index, node.id).length > 0,
    findingCount: findings.filter(finding =>
      finding.subject.id === node.id || isChildOf(finding.subject.id, node.id)).length,
    position: { x: 0, y: 0 },
  };
}

function finalize(items: StudioGraphItem[], edges: StudioEdge[]): StudioGraphModel {
  const unique = new Map(items.map(item => [item.id, item]));
  const ids = new Set(unique.keys());
  const links = edges.filter(edge => {
    const target = edge.target?.id ?? edge.ref;
    return ids.has(edge.source.id) && ids.has(target);
  }).map(edge => ({
    id: studioEdgeKey(edge),
    source: edge.source.id,
    target: edge.target?.id ?? edge.ref,
    relation: edge.relation,
    unresolved: !edge.target,
  })).sort(byId);
  return { nodes: [...unique.values()], edges: links };
}

export function buildQuestGraph(
  index: StudioIndexData,
  rawFindings: StudioFinding[],
  filters: StudioGraphFilters = EMPTY_STUDIO_GRAPH_FILTERS,
): StudioGraphModel {
  const findings = rawFindings.filter(finding => !finding.dismissed);
  const visible = new Set(questNodes(index).filter(node => studioNodeMatchesFilters(node, filters, findings)).map(node => node.id));
  const edges = relevantQuestEdges(index);
  const items = new Map<string, StudioGraphItem>();
  for (const id of visible) items.set(id, makeItem(index.symbols[id], index, findings));
  for (const edge of edges) {
    const targetId = edge.target?.id ?? edge.ref;
    if (!edge.target && visible.has(edge.source.id)) {
      const missing = placeholder(targetId, "quest");
      // The placeholder has no facets of its own: it inherits its source quest's (Speaker npc.ada keeps a ref of an ada quest).
      if (studioNodeMatchesFilters(missing, { ...filters, brokenOnly: false }, findings, [index.symbols[edge.source.id]])) {
        items.set(targetId, makeItem(missing, index, findings, true));
      }
    }
  }
  return finalize([...items.values()], edges);
}

export function buildDialogueGraph(
  index: StudioIndexData,
  initialRoots: string[],
  rawFindings: StudioFinding[],
  filters: StudioGraphFilters = EMPTY_STUDIO_GRAPH_FILTERS,
): StudioGraphModel {
  const findings = rawFindings.filter(finding => !finding.dismissed);
  const roots = new Set(expandDialogueRoots(index, initialRoots));
  const edges = relevantDialogueEdges(index);
  const items = new Map<string, StudioGraphItem>();
  for (const node of Object.values(index.symbols).sort(byId)) {
    if (node.kind !== "dialogue-node" || !node.parent || !roots.has(node.parent)) continue;
    if (studioNodeMatchesFilters(node, filters, findings, index.symbols[node.parent])) {
      items.set(node.id, makeItem(node, index, findings));
    }
  }
  for (const edge of edges) {
    if (!items.has(edge.source.id) || edge.target) continue;
    if (!roots.has(studioBaseId(edge.source.id))) continue;
    const missing = placeholder(edge.ref, "dialogue-node");
    // Inherit from the source node, then its dialogue: Speaker npc.ada keeps dlg.workshop's dangling dlg.log#missing.
    const source = index.symbols[edge.source.id];
    const inherited = [source, source?.parent ? index.symbols[source.parent] : undefined];
    if (studioNodeMatchesFilters(missing, { ...filters, brokenOnly: false }, findings, inherited)) {
      items.set(missing.id, makeItem(missing, index, findings, true));
    }
  }
  return finalize([...items.values()], edges);
}

export function studioFilterOptions(index: StudioIndexData, key: StudioFacet): string[] {
  const values = new Set<string>();
  for (const node of Object.values(index.symbols)) {
    if (node.deleted || (node.kind !== "quest" && node.kind !== "dialogue")) continue;
    const value = studioFacetValue(node, key);
    if (value !== undefined && value !== null && String(value)) values.add(String(value));
  }
  return [...values].sort();
}

export function ledgerHighlightForFlag(index: StudioIndexData, flagId: string): StudioLedgerHighlight {
  const nodeIds = new Set<string>();
  const edgeIds = new Set<string>();
  const transitions = relevantDialogueEdges(index);
  for (const edge of index.edges) {
    if ((edge.relation !== "flag-set" && edge.relation !== "flag-read") || edge.target?.id !== flagId) continue;
    nodeIds.add(edge.source.id);
    // A choice's flag-set edge and its visible choice edge share /choices/<n>/.
    // Requirement-only flag reads have no graph edge, so only their owner node is highlighted.
    const choice = edge.location?.pointer.match(/^(.*\/choices\/\d+)\//)?.[1];
    if (!choice) continue;
    for (const transition of transitions) {
      if (transition.source.id === edge.source.id && transition.location?.pointer === `${choice}/to`) {
        edgeIds.add(studioEdgeKey(transition));
      }
    }
  }
  return { nodeIds, edgeIds };
}

/**
 * The on-screen nodes a highlight lights up in a scene. Setters and readers are raw IDs (dialogue nodes, quest
 * outcomes); the quest web shows top-level quests, so each one rolls up to its quest, or to every quest whose
 * drill-in shows that dialogue (step dialogues and the dialogues they lead to). A dialogue scene shows nodes, so
 * a node matches itself and a whole-dialogue source matches its nodes.
 */
export function studioSceneHighlight(index: StudioIndexData, highlight: StudioLedgerHighlight | null | undefined,
  sceneKind: "quests" | "dialogue", visible: Iterable<string>): Set<string> {
  const lit = new Set<string>();
  if (!highlight?.nodeIds.size) return lit;
  const shown = new Set(visible);
  const sources = [...highlight.nodeIds];
  if (sceneKind === "dialogue") {
    for (const id of shown) if (sources.some(source => id === source || isChildOf(id, source))) lit.add(id);
    return lit;
  }
  const dialogues = new Set(sources.filter(source => source.startsWith("dlg.")).map(studioBaseId));
  for (const id of shown) {
    if (sources.some(source => studioBaseId(source) === id)) { lit.add(id); continue; }
    if (dialogues.size && expandDialogueRoots(index, dialogueRootsFor(index, id)).some(root => dialogues.has(root))) lit.add(id);
  }
  return lit;
}

export function studioGraphAllowed(width: number, userAgent: string): boolean {
  return width > 600 && !/Android/i.test(userAgent);
}

export function studioDeepLink(current: string, projectId: string, nodeId: string): string {
  const url = new URL(current);
  url.searchParams.set("squad", projectId);
  url.searchParams.set("ws", "storybook");
  url.searchParams.set("node", nodeId);
  return url.toString();
}

export function storybookProjectFromSearch(search: string): string | null {
  const params = new URLSearchParams(search);
  // ?storybook= is the legacy spelling of ?sb=.
  return params.get("sb") || params.get("storybook") || (params.get("ws") === "storybook" ? params.get("squad") : null);
}

/** Keep squad selection on close, but remove every Storybook takeover/deep-link parameter. */
export function storybookUrlWithProject(current: string, projectId: string | null): string {
  const url = new URL(current);
  url.searchParams.delete("storybook");
  if (projectId) {
    // Storybook, Darkroom (?dr=) and Blueprint (?bp=) are exclusive takeovers.
    url.searchParams.delete("dr");
    url.searchParams.delete("bp");
    url.searchParams.set("sb", projectId);
  } else {
    url.searchParams.delete("sb");
    url.searchParams.delete("node");
    if (url.searchParams.get("ws") === "storybook") url.searchParams.delete("ws");
  }
  const query = url.searchParams.toString();
  return `${url.pathname}${query ? `?${query}` : ""}${url.hash}`;
}

/** A back-edge points against the layout direction (or at itself): it would run back through the nodes it joins. */
export function studioIsBackEdge(source: { x: number; y: number } | undefined, target: { x: number; y: number } | undefined,
  rankdir: "LR" | "TB"): boolean {
  if (!source || !target) return false;
  return rankdir === "LR" ? target.x <= source.x : target.y <= source.y;
}

/**
 * Back-edge route that never crosses either node's body or title.
 * LR (source right handle → target left handle): out to the right, up into the gap above the higher of the two nodes,
 * across, then down into the target. TB (source bottom handle → target top handle): down, out past the right edge of
 * both nodes, up into the gap above the target, across, then down into the target's top.
 */
export function studioBackEdgePath(
  { sourceX, sourceY, targetX, targetY }: { sourceX: number; sourceY: number; targetX: number; targetY: number },
  nodeHeight: number, clearance = 18, rankdir: "LR" | "TB" = "LR", nodeWidth = STUDIO_GRAPH_NODE_WIDTH,
): { path: string; labelX: number; labelY: number } {
  if (rankdir === "TB") {
    const below = sourceY + clearance;
    const above = targetY - clearance;
    const side = Math.max(sourceX, targetX) + nodeWidth / 2 + clearance;
    return {
      path: `M ${sourceX} ${sourceY} V ${below} H ${side} V ${above} H ${targetX} V ${targetY}`,
      labelX: side,
      labelY: (below + above) / 2,
    };
  }
  const top = Math.min(sourceY, targetY) - nodeHeight / 2 - clearance;
  const out = sourceX + clearance;
  const into = targetX - clearance;
  return {
    path: `M ${sourceX} ${sourceY} H ${out} V ${top} H ${into} V ${targetY} H ${targetX}`,
    labelX: (out + into) / 2,
    labelY: top,
  };
}
