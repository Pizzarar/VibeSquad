export const readBlueprintProject = (search: string) => new URLSearchParams(search).get("bp") || null;

export function blueprintUrl(location: Pick<Location, "pathname" | "search" | "hash">, project: string | null) {
  const params = new URLSearchParams(location.search);
  if (project) {
    params.delete("dr");
    params.delete("sb");
    params.delete("storybook");
    params.set("bp", project);
  } else {
    params.delete("bp");
  }
  const query = params.toString();
  return `${location.pathname}${query ? `?${query}` : ""}${location.hash}`;
}

export type NodeKind = "control" | "screen" | "system";
export type HealthFilter = "all" | "dead" | "unwired" | "duplicate";
type IssueKind = "dead-screen" | "unwired-control" | "duplicate";
type Source = { file: string; line: number };

export type BlueprintNode = Source & {
  id: string;
  kind: NodeKind;
  label: string;
  adapter: "react" | "godot";
  status: Exclude<HealthFilter, "all"> | "ok";
  parentId?: string;
  route?: string;
};

export type BlueprintEdge = Source & {
  id: string;
  from: string;
  to: string;
  kind: "nav" | "signal" | "action" | "scene" | "state";
  label?: string;
};

export type BlueprintIssue = Source & {
  id: string;
  nodeId: string;
  relatedNodeIds?: string[];
  kind: IssueKind;
  message: string;
};

export type BlueprintGraph = {
  nodes: BlueprintNode[];
  edges: BlueprintEdge[];
  issues: BlueprintIssue[];
  truncated: boolean;
  truncationReasons?: string[];
};

export const healthLabels: Record<HealthFilter, string> = {
  all: "All", dead: "Dead", unwired: "Unwired", duplicate: "Duplicate",
};

const issueHealth: Record<IssueKind, Exclude<HealthFilter, "all">> = {
  "dead-screen": "dead", "unwired-control": "unwired", duplicate: "duplicate",
};

export const issueLabel = (kind: IssueKind) => healthLabels[issueHealth[kind]];

export function nodeBadges(node: BlueprintNode, issues: readonly BlueprintIssue[]) {
  return [...nodeHealth(node, issues)].map((health) => healthLabels[health]);
}

function append<T>(map: Map<string, T[]>, id: string, value: T) {
  const list = map.get(id);
  if (list) list.push(value);
  else map.set(id, [value]);
}

export function indexBlueprint(graph: BlueprintGraph) {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const controls = new Map<string, BlueprintNode[]>();
  for (const node of graph.nodes) {
    if (node.kind === "control" && node.parentId) append(controls, node.parentId, node);
  }
  const issues = new Map<string, BlueprintIssue[]>();
  const incoming = new Map<string, BlueprintEdge[]>();
  const outgoing = new Map<string, BlueprintEdge[]>();
  for (const issue of graph.issues) append(issues, issue.nodeId, issue);
  for (const edge of graph.edges) {
    append(incoming, edge.to, edge);
    append(outgoing, edge.from, edge);
  }
  return { nodes, controls, issues, incoming, outgoing };
}

function nodeHealth(node: BlueprintNode, issues: readonly BlueprintIssue[]) {
  const health = new Set(issues.map((issue) => issueHealth[issue.kind]));
  if (node.status !== "ok") health.add(node.status);
  return health;
}

export function summarizeHealth(nodes: readonly BlueprintNode[], issues: Map<string, BlueprintIssue[]>) {
  const counts: Record<HealthFilter, number> = { all: nodes.length, dead: 0, unwired: 0, duplicate: 0 };
  for (const node of nodes) {
    for (const health of nodeHealth(node, issues.get(node.id) ?? [])) counts[health]++;
  }
  return counts;
}

export function filterBlueprint(nodes: readonly BlueprintNode[], issues: Map<string, BlueprintIssue[]>, health: HealthFilter, search: string) {
  const terms = search.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return nodes.filter((node) => {
    if (health !== "all" && !nodeHealth(node, issues.get(node.id) ?? []).has(health)) return false;
    const text = [node.label, node.kind, node.adapter, node.file, node.route].join(" ").toLowerCase();
    return terms.every((term) => text.includes(term));
  });
}

export function blueprintMap(
  nodes: readonly BlueprintNode[], index: ReturnType<typeof indexBlueprint>,
  health: HealthFilter, search: string, showControls: boolean,
) {
  const matches = filterBlueprint(nodes, index.issues, health, search);
  const visible = new Map<string, BlueprintNode>();
  const endpoints = new Map<string, string>();
  for (const node of matches) {
    const parent = node.parentId ? index.nodes.get(node.parentId) : undefined;
    const rolledUp = node.kind === "control" && !showControls && parent?.kind === "screen";
    if (node.kind === "control" && !showControls && !rolledUp && health === "all" && !search.trim()) continue;
    const card = rolledUp ? parent : node;
    visible.set(card.id, card);
    endpoints.set(node.id, card.id);
    endpoints.set(card.id, card.id);
  }
  return { nodes: [...visible.values()], endpoints };
}

type Size = { width: number; height: number };
type Point = { x: number; y: number };
export type Viewport = Point & { scale: number };
type Placement = Size & Point & { node: BlueprintNode };
const CARD = { width: 272, height: 100 };
const COLUMN_GAP = 86;
const ROW_GAP = 30;
const PADDING = 36;
const GROUP_TOP = 94;
const MIN_ZOOM = 0.05;
const compare = (a: string, b: string) => a < b ? -1 : Number(a > b);

export function layoutBlueprint(nodes: readonly BlueprintNode[]) {
  const kinds: NodeKind[] = ["screen", "system", "control"];
  const groups: { kind: NodeKind; x: number }[] = [];
  const placements = new Map<string, Placement>();
  let columns = 0;
  let longest = 0;
  for (const kind of kinds) {
    const layer = nodes.filter((node) => node.kind === kind)
      .sort((a, b) => compare(a.parentId ?? "", b.parentId ?? "") || compare(a.label, b.label) || compare(a.id, b.id));
    if (!layer.length) continue;
    const columnCount = Math.ceil(Math.sqrt(layer.length * (CARD.height + ROW_GAP) / (CARD.width + COLUMN_GAP)));
    const rows = Math.ceil(layer.length / columnCount);
    const x = PADDING + columns * (CARD.width + COLUMN_GAP);
    groups.push({ kind, x });
    layer.forEach((node, position) => placements.set(node.id, {
      node, x: x + Math.floor(position / rows) * (CARD.width + COLUMN_GAP),
      y: GROUP_TOP + (position % rows) * (CARD.height + ROW_GAP), ...CARD,
    }));
    columns += Math.ceil(layer.length / rows);
    longest = Math.max(longest, rows);
  }
  return {
    groups, placements,
    width: 2 * PADDING + columns * CARD.width + Math.max(0, columns - 1) * COLUMN_GAP,
    height: GROUP_TOP + Math.max(0, longest * (CARD.height + ROW_GAP) - ROW_GAP) + PADDING,
  };
}

export function edgePath(from: Placement, to: Placement, ordinal = 0) {
  const offset = (ordinal % 13) - 6;
  const sy = from.y + from.height / 2 + offset * 3;
  const ty = to.y + to.height / 2 + offset * 3;
  const direction = to.x < from.x ? -1 : 1;
  const sx = direction === 1 ? from.x + from.width : from.x;
  const tx = to.x === from.x || direction === -1 ? to.x + to.width + 3 : to.x - 3;
  const bend = sx + direction * (22 + offset * 2);
  const approach = tx - direction * (22 - offset * 2);
  if (from === to) {
    return `M ${sx} ${sy - 12} C ${bend + 12} ${sy - 32}, ${bend + 12} ${ty + 32}, ${tx} ${ty + 12}`;
  }
  if (to.x === from.x) {
    return `M ${sx} ${sy} C ${bend} ${sy}, ${bend} ${sy}, ${bend} ${sy + Math.sign(ty - sy) * 12} V ${ty - Math.sign(ty - sy) * 12} Q ${bend} ${ty}, ${tx} ${ty}`;
  }
  if (Math.abs(from.x - to.x) > CARD.width + COLUMN_GAP) {
    // Cross intermediate columns in the row gap, below the group headers.
    const corridor = Math.min(from.y, to.y) - 15 + offset * 2;
    return `M ${sx} ${sy} Q ${bend} ${sy}, ${bend} ${sy - 8} V ${corridor + 8} Q ${bend} ${corridor}, ${bend + direction * 8} ${corridor} H ${approach - direction * 8} Q ${approach} ${corridor}, ${approach} ${corridor + 8} V ${ty - 8} Q ${approach} ${ty}, ${tx} ${ty}`;
  }
  return `M ${sx} ${sy} C ${bend} ${sy}, ${approach} ${ty}, ${tx} ${ty}`;
}

export function centerViewport(view: Viewport, target: Point & Size, stage: Size): Viewport {
  return {
    scale: view.scale,
    x: stage.width / 2 - (target.x + target.width / 2) * view.scale,
    y: stage.height / 2 - (target.y + target.height / 2) * view.scale,
  };
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function fitViewport(stage: Size, graph: Size, minimum = 0) {
  const scale = clamp(Math.min(stage.width / graph.width, stage.height / graph.height) * 0.96, minimum || Number.EPSILON, 1);
  return clampViewport({ x: 0, y: 0, scale }, stage, graph);
}

export function clampViewport(view: Viewport, stage: Size, graph: Size): Viewport {
  function axis(offset: number, extent: number, size: number) {
    const remaining = extent - size * view.scale;
    return remaining >= 0 ? remaining / 2 : clamp(offset, remaining, 0);
  }
  return { scale: view.scale, x: axis(view.x, stage.width, graph.width), y: axis(view.y, stage.height, graph.height) };
}

export function zoomViewport(view: Viewport, factor: number, anchor: Point, stage: Size, graph: Size) {
  const minimum = Math.min(MIN_ZOOM, fitViewport(stage, graph).scale);
  const scale = clamp(view.scale * factor, minimum, 2.5);
  const ratio = scale / view.scale;
  return clampViewport({
    x: anchor.x - (anchor.x - view.x) * ratio,
    y: anchor.y - (anchor.y - view.y) * ratio,
    scale,
  }, stage, graph);
}
