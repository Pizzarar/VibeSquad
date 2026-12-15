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
  kind: IssueKind;
  message: string;
};

export type BlueprintGraph = {
  nodes: BlueprintNode[];
  edges: BlueprintEdge[];
  issues: BlueprintIssue[];
  truncated: boolean;
};

export const healthLabels: Record<HealthFilter, string> = {
  all: "All", dead: "Dead", unwired: "Unwired", duplicate: "Duplicate",
};

const issueHealth: Record<IssueKind, Exclude<HealthFilter, "all">> = {
  "dead-screen": "dead", "unwired-control": "unwired", duplicate: "duplicate",
};

function append<T>(map: Map<string, T[]>, id: string, value: T) {
  const list = map.get(id);
  if (list) list.push(value);
  else map.set(id, [value]);
}

export function indexBlueprint(graph: BlueprintGraph) {
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const issues = new Map<string, BlueprintIssue[]>();
  const incoming = new Map<string, BlueprintEdge[]>();
  const outgoing = new Map<string, BlueprintEdge[]>();
  for (const issue of graph.issues) append(issues, issue.nodeId, issue);
  for (const edge of graph.edges) {
    append(incoming, edge.to, edge);
    append(outgoing, edge.from, edge);
  }
  return { nodes, issues, incoming, outgoing };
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

type Size = { width: number; height: number };
type Point = { x: number; y: number };
export type Viewport = Point & { scale: number };
type Placement = Size & Point & { node: BlueprintNode };
const CARD = { width: 272, height: 82 };
const COLUMN_GAP = 86;
const ROW_GAP = 22;
const PADDING = 36;
const GROUP_TOP = 67;
const compare = (a: string, b: string) => a < b ? -1 : Number(a > b);

export function layoutBlueprint(nodes: readonly BlueprintNode[]) {
  const kinds: NodeKind[] = ["control", "screen", "system"];
  const groups: { kind: NodeKind; x: number }[] = [];
  const placements = new Map<string, Placement>();
  let longest = 0;
  for (const kind of kinds) {
    const layer = nodes.filter((node) => node.kind === kind)
      .sort((a, b) => compare(a.parentId ?? "", b.parentId ?? "") || compare(a.label, b.label) || compare(a.id, b.id));
    if (!layer.length) continue;
    const x = PADDING + groups.length * (CARD.width + COLUMN_GAP);
    groups.push({ kind, x });
    layer.forEach((node, row) => placements.set(node.id, { node, x, y: GROUP_TOP + row * (CARD.height + ROW_GAP), ...CARD }));
    longest = Math.max(longest, layer.length);
  }
  return {
    groups, placements,
    width: 2 * PADDING + groups.length * CARD.width + Math.max(0, groups.length - 1) * COLUMN_GAP,
    height: GROUP_TOP + longest * (CARD.height + ROW_GAP) + PADDING - ROW_GAP,
  };
}

export function edgePath(from: Placement, to: Placement, ordinal = 0) {
  const lane = (ordinal % 5) * 4;
  const sy = from.y + from.height / 2 + lane - 8;
  const ty = to.y + to.height / 2 + lane - 8;
  const direction = to.x < from.x ? -1 : 1;
  const sx = direction === 1 ? from.x + from.width : from.x;
  const tx = to.x === from.x || direction === -1 ? to.x + to.width + 3 : to.x - 3;
  const bend = sx + direction * (24 + lane);
  if (to.x === from.x) return `M ${sx} ${sy} H ${bend} V ${ty} H ${tx}`;
  if (Math.abs(from.x - to.x) > CARD.width + COLUMN_GAP) {
    return `M ${sx} ${sy} H ${bend} V ${52 + lane / 2} H ${tx - direction * (24 + lane)} V ${ty} H ${tx}`;
  }
  return `M ${sx} ${sy} C ${bend} ${sy}, ${tx - direction * (24 + lane)} ${ty}, ${tx} ${ty}`;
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
  const minimum = Math.min(0.25, fitViewport(stage, graph).scale);
  const scale = clamp(view.scale * factor, minimum, 2.5);
  const ratio = scale / view.scale;
  return clampViewport({
    x: anchor.x - (anchor.x - view.x) * ratio,
    y: anchor.y - (anchor.y - view.y) * ratio,
    scale,
  }, stage, graph);
}
