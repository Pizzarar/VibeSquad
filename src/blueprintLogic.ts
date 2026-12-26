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
  /** `unsure`: the code mentions this screen in a way the scan could not follow. */
  /** `title`: the name the project's own menu or tab table gives the screen. */
  /** `externalIncoming`: linked from another folder when whole-project links were checked. */
  meta?: { unsure?: boolean; title?: string; externalIncoming?: boolean; externalFrom?: string[] };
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
  /** Kinds of code the scan could read here; none means it had nothing to draw from. */
  adapters?: string[];
  truncated: boolean;
  truncationReasons?: string[];
  scopedFolder?: string;
  scopedLinks?: "project" | "folder";
  folders?: string[];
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
    const text = [node.label, node.meta?.title, node.kind, node.adapter, node.file, node.route].join(" ").toLowerCase();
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

/** Pans minimally so a selected node and its neighbours stay inside the stage; leaves the view alone if all fit. */
export function frameSelectionViewport(
  view: Viewport,
  target: Point & Size,
  neighbors: readonly (Point & Size)[],
  stage: Size,
  graph: Size,
  pad = 16,
): Viewport {
  const inside = (box: Point & Size) => {
    const left = box.x * view.scale + view.x;
    const right = (box.x + box.width) * view.scale + view.x;
    const top = box.y * view.scale + view.y;
    const bottom = (box.y + box.height) * view.scale + view.y;
    return left >= 0 && right <= stage.width && top >= 0 && bottom <= stage.height;
  };
  if (inside(target) && neighbors.every(inside)) return view;
  const all = [target, ...neighbors];
  const shiftAxis = (offset: number, min: number, max: number, extent: number, tMin: number, tMax: number) => {
    const span = (max - min) * view.scale;
    const useLo = span <= extent - pad * 2 ? min : tMin;
    const useHi = span <= extent - pad * 2 ? max : tMax;
    const margin = Math.min(pad, Math.max(0, (extent - (useHi - useLo) * view.scale) / 2));
    if (useLo * view.scale + offset < margin) return margin - useLo * view.scale;
    if (useHi * view.scale + offset > extent - margin) return extent - margin - useHi * view.scale;
    return offset;
  };
  const x = shiftAxis(
    view.x,
    Math.min(...all.map((box) => box.x)),
    Math.max(...all.map((box) => box.x + box.width)),
    stage.width,
    target.x,
    target.x + target.width,
  );
  const y = shiftAxis(
    view.y,
    Math.min(...all.map((box) => box.y)),
    Math.max(...all.map((box) => box.y + box.height)),
    stage.height,
    target.y,
    target.y + target.height,
  );
  return clampViewport({ scale: view.scale, x, y }, stage, graph);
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

const FLOW_CARD = { width: 156, height: 48 };
const FLOW_COL_GAP = 68;
const FLOW_PADDING = 36;
const FLOW_TOP = 36;
const FLOW_BOTTOM_GAP_X = 48;
const FLOW_BOTTOM_GAP_Y = 28;

function countLayerCrossings(
  left: readonly BlueprintNode[],
  right: readonly BlueprintNode[],
  adj: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const rightPos = new Map(right.map((node, index) => [node.id, index]));
  const edges: [number, number][] = [];
  for (let i = 0; i < left.length; i++) {
    const neighbors = adj.get(left[i].id);
    if (!neighbors) continue;
    for (const target of neighbors) {
      const j = rightPos.get(target);
      if (j !== undefined) edges.push([i, j]);
    }
  }
  let crossings = 0;
  for (let a = 0; a < edges.length; a++) {
    for (let b = a + 1; b < edges.length; b++) {
      const [u1, v1] = edges[a];
      const [u2, v2] = edges[b];
      if ((u1 < u2 && v1 > v2) || (u1 > u2 && v1 < v2)) crossings++;
    }
  }
  return crossings;
}

function orderLayerByReference(
  layer: readonly BlueprintNode[],
  ref: readonly BlueprintNode[],
  adj: ReadonlyMap<string, ReadonlySet<string>>,
) {
  const refPos = new Map(ref.map((node, index) => [node.id, index]));
  const weighted = layer.map((node, index) => {
    const neighbors = adj.get(node.id);
    let sum = 0;
    let count = 0;
    if (neighbors) {
      for (const id of neighbors) {
        const pos = refPos.get(id);
        if (pos !== undefined) {
          sum += pos;
          count++;
        }
      }
    }
    return { node, index, score: count > 0 ? sum / count : null };
  });
  return weighted
    .sort((a, b) => {
      if (a.score === null && b.score === null) return a.index - b.index;
      if (a.score === null || b.score === null) return a.index - b.index;
      return a.score - b.score || a.index - b.index;
    })
    .map((entry) => entry.node);
}

function centerForwardNodes(
  layer: readonly BlueprintNode[],
  outAdj: ReadonlyMap<string, ReadonlySet<string>>,
  nextIds: ReadonlySet<string>,
) {
  const forward: BlueprintNode[] = [];
  const rest: BlueprintNode[] = [];
  for (const node of layer) {
    const outs = outAdj.get(node.id);
    let hasNext = false;
    if (outs) {
      for (const target of outs) {
        if (nextIds.has(target)) {
          hasNext = true;
          break;
        }
      }
    }
    if (hasNext) forward.push(node);
    else rest.push(node);
  }
  if (!forward.length || !rest.length) return [...layer];
  const beforeCount = Math.floor(rest.length / 2);
  return [...rest.slice(0, beforeCount), ...forward, ...rest.slice(beforeCount)];
}

export function layoutBlueprintFlow(
  nodes: readonly BlueprintNode[],
  edges: readonly Pick<BlueprintEdge, "from" | "to">[],
  deadIds?: ReadonlySet<string>,
) {
  const placements = new Map<string, Placement>();
  const groups: { kind: NodeKind; x: number }[] = [];
  if (!nodes.length) {
    return { groups, placements, width: FLOW_PADDING * 2, height: FLOW_PADDING * 2, startId: undefined as string | undefined };
  }

  const sorted = [...nodes].sort((a, b) => compare(a.label, b.label) || compare(a.id, b.id));
  const byId = new Map(sorted.map((node) => [node.id, node]));
  const outAdj = new Map<string, Set<string>>();
  const inAdj = new Map<string, Set<string>>();
  const undirAdj = new Map<string, Set<string>>();
  const ensureSet = (map: Map<string, Set<string>>, id: string) => {
    let set = map.get(id);
    if (!set) {
      set = new Set();
      map.set(id, set);
    }
    return set;
  };

  for (const edge of edges) {
    if (edge.from === edge.to) continue;
    if (!byId.has(edge.from) || !byId.has(edge.to)) continue;
    ensureSet(outAdj, edge.from).add(edge.to);
    ensureSet(inAdj, edge.to).add(edge.from);
    ensureSet(undirAdj, edge.from).add(edge.to);
    ensureSet(undirAdj, edge.to).add(edge.from);
  }

  const isDead = (node: BlueprintNode) => Boolean(deadIds?.has(node.id) || node.status === "dead");
  const bottomNodes: BlueprintNode[] = [];
  const activeNodes: BlueprintNode[] = [];
  for (const node of sorted) {
    const degree = undirAdj.get(node.id)?.size ?? 0;
    if (degree === 0 || isDead(node)) bottomNodes.push(node);
    else activeNodes.push(node);
  }

  const activeSet = new Set(activeNodes.map((node) => node.id));
  // If an active node only connected to dead nodes, keep it in the bottom tray with them.
  const remainingActive: BlueprintNode[] = [];
  for (const node of activeNodes) {
    const neighbors = undirAdj.get(node.id);
    let hasActiveNeighbor = false;
    if (neighbors) {
      for (const id of neighbors) {
        if (activeSet.has(id)) {
          hasActiveNeighbor = true;
          break;
        }
      }
    }
    if (hasActiveNeighbor) remainingActive.push(node);
    else bottomNodes.push(node);
  }
  bottomNodes.sort((a, b) => compare(a.label, b.label) || compare(a.id, b.id));

  // Partition active nodes into connected components.
  const remainingSet = new Set(remainingActive.map((node) => node.id));
  const visited = new Set<string>();
  const components: BlueprintNode[][] = [];
  for (const seed of remainingActive) {
    if (visited.has(seed.id)) continue;
    const comp: BlueprintNode[] = [];
    const queue = [seed.id];
    visited.add(seed.id);
    while (queue.length) {
      const id = queue.shift()!;
      const node = byId.get(id)!;
      comp.push(node);
      const neighbors = undirAdj.get(id);
      if (!neighbors) continue;
      for (const next of neighbors) {
        if (remainingSet.has(next) && !visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    comp.sort((a, b) => compare(a.label, b.label) || compare(a.id, b.id));
    components.push(comp);
  }

  type ComponentLayout = { start: BlueprintNode; columns: BlueprintNode[][]; maxRows: number; size: number };
  const built: ComponentLayout[] = [];
  const maxRowsTarget = Math.max(6, Math.min(10, Math.ceil(Math.sqrt(Math.max(1, remainingActive.length) * 2.2))));

  for (const comp of components) {
    const compSet = new Set(comp.map((node) => node.id));
    const compOut = (id: string) => [...(outAdj.get(id) ?? [])].filter((next) => compSet.has(next));
    const compIn = (id: string) => [...(inAdj.get(id) ?? [])].filter((prev) => compSet.has(prev));

    const directedReach = (rootId: string) => {
      const seen = new Set([rootId]);
      const q = [rootId];
      while (q.length) {
        const cur = q.shift()!;
        for (const next of compOut(cur)) {
          if (!seen.has(next)) {
            seen.add(next);
            q.push(next);
          }
        }
      }
      return seen.size;
    };

    const start = [...comp].sort((a, b) => {
      const aRoot = Number(a.route === "/");
      const bRoot = Number(b.route === "/");
      if (aRoot !== bRoot) return bRoot - aRoot;

      const aIn = compIn(a.id).length;
      const bIn = compIn(b.id).length;
      const aOut = compOut(a.id).length;
      const bOut = compOut(b.id).length;
      const aEntry = Number(aIn === 0 && aOut > 0);
      const bEntry = Number(bIn === 0 && bOut > 0);
      if (aEntry !== bEntry) return bEntry - aEntry;

      const reachDiff = directedReach(b.id) - directedReach(a.id);
      if (reachDiff !== 0) return reachDiff;
      if (bOut !== aOut) return bOut - aOut;
      const degDiff = (bIn + bOut) - (aIn + aOut);
      if (degDiff !== 0) return degDiff;
      return compare(a.label, b.label) || compare(a.id, b.id);
    })[0];

    // Directed BFS layering from start; fallback undirected for reverse-only nodes.
    const depth = new Map<string, number>([[start.id, 0]]);
    const dirQueue = [start.id];
    while (dirQueue.length) {
      const cur = dirQueue.shift()!;
      const d = depth.get(cur)!;
      const outs = compOut(cur).sort((a, b) => {
        const na = byId.get(a)!;
        const nb = byId.get(b)!;
        return compare(na.label, nb.label) || compare(na.id, nb.id);
      });
      for (const next of outs) {
        if (!depth.has(next)) {
          depth.set(next, d + 1);
          dirQueue.push(next);
        }
      }
    }
    if (depth.size < comp.length) {
      const undirQueue = [...depth.keys()];
      while (undirQueue.length) {
        const cur = undirQueue.shift()!;
        const d = depth.get(cur)!;
        const neighbors = [...(undirAdj.get(cur) ?? [])].filter((n) => compSet.has(n));
        neighbors.sort((a, b) => {
          const na = byId.get(a)!;
          const nb = byId.get(b)!;
          return compare(na.label, nb.label) || compare(na.id, nb.id);
        });
        for (const next of neighbors) {
          if (!depth.has(next)) {
            depth.set(next, d + 1);
            undirQueue.push(next);
          }
        }
      }
    }

    const maxDepth = Math.max(...depth.values());
    const layers: BlueprintNode[][] = Array.from({ length: maxDepth + 1 }, () => []);
    for (const node of comp) {
      layers[depth.get(node.id) ?? 0].push(node);
    }

    // Center nodes that feed the next layer inside each layer for straight trunk lines.
    for (let i = 0; i < layers.length - 1; i++) {
      const nextIds = new Set(layers[i + 1].map((node) => node.id));
      layers[i] = centerForwardNodes(layers[i], outAdj, nextIds);
    }

    // Deterministic crossing reduction: accept reorder only if crossings strictly decrease.
    for (let sweep = 0; sweep < 4; sweep++) {
      for (let i = 1; i < layers.length; i++) {
        const before = countLayerCrossings(layers[i - 1], layers[i], undirAdj);
        if (before === 0) continue;
        const candidate = orderLayerByReference(layers[i], layers[i - 1], undirAdj);
        const after = countLayerCrossings(layers[i - 1], candidate, undirAdj);
        if (after < before) layers[i] = candidate;
      }
      for (let i = layers.length - 2; i >= 1; i--) {
        const before = countLayerCrossings(layers[i], layers[i + 1], undirAdj);
        if (before === 0) continue;
        const candidate = orderLayerByReference(layers[i], layers[i + 1], undirAdj);
        const after = countLayerCrossings(layers[i], candidate, undirAdj);
        if (after < before) layers[i] = candidate;
      }
    }

    // Split overly tall layers into balanced sub-columns so 40+ screen graphs stay readable.
    const columns: BlueprintNode[][] = [];
    for (const layer of layers) {
      if (layer.length <= maxRowsTarget) {
        columns.push(layer);
        continue;
      }
      const subCols = Math.ceil(layer.length / maxRowsTarget);
      const base = Math.floor(layer.length / subCols);
      const rem = layer.length % subCols;
      let offset = 0;
      for (let c = 0; c < subCols; c++) {
        const take = base + (c < rem ? 1 : 0);
        columns.push(layer.slice(offset, offset + take));
        offset += take;
      }
    }
    const maxRows = Math.max(...columns.map((col) => col.length));
    built.push({ start, columns, maxRows, size: comp.length });
  }

  built.sort((a, b) => b.size - a.size || compare(a.start.label, b.start.label) || compare(a.start.id, b.start.id));

  const primaryMaxRows = built[0]?.maxRows ?? 0;
  const rowGap = primaryMaxRows <= 4 ? 72 : primaryMaxRows <= 6 ? 44 : 28;
  let maxMainWidth = 0;
  for (const comp of built) {
    const w = comp.columns.length * FLOW_CARD.width + Math.max(0, comp.columns.length - 1) * FLOW_COL_GAP;
    if (w > maxMainWidth) maxMainWidth = w;
  }

  // Decide bottom grid dimensions before laying out so both sections can share total width cleanly.
  let bottomCols = 0;
  let bottomWidth = 0;
  if (bottomNodes.length) {
    if (built.length === 0) {
      bottomCols = Math.max(1, Math.min(bottomNodes.length, Math.ceil(Math.sqrt(bottomNodes.length * 1.4))));
    } else {
      const targetWidth = Math.max(maxMainWidth, 3 * FLOW_CARD.width + 2 * FLOW_BOTTOM_GAP_X);
      const maxPerRow = Math.max(1, Math.floor((targetWidth + FLOW_BOTTOM_GAP_X) / (FLOW_CARD.width + FLOW_BOTTOM_GAP_X)));
      bottomCols = Math.min(bottomNodes.length, maxPerRow);
    }
    bottomWidth = bottomCols * FLOW_CARD.width + Math.max(0, bottomCols - 1) * FLOW_BOTTOM_GAP_X;
  }

  const contentWidth = Math.max(maxMainWidth, bottomWidth);
  let cursorY = FLOW_TOP;

  for (const comp of built) {
    const compWidth = comp.columns.length * FLOW_CARD.width + Math.max(0, comp.columns.length - 1) * FLOW_COL_GAP;
    const compHeight = comp.maxRows * FLOW_CARD.height + Math.max(0, comp.maxRows - 1) * rowGap;
    const startX = FLOW_PADDING + (contentWidth - compWidth) / 2;
    comp.columns.forEach((col, colIndex) => {
      const colHeight = col.length * FLOW_CARD.height + Math.max(0, col.length - 1) * rowGap;
      const x = startX + colIndex * (FLOW_CARD.width + FLOW_COL_GAP);
      const colTop = cursorY + (compHeight - colHeight) / 2;
      col.forEach((node, rowIndex) => {
        placements.set(node.id, {
          node,
          x,
          y: colTop + rowIndex * (FLOW_CARD.height + rowGap),
          ...FLOW_CARD,
        });
      });
    });
    cursorY += compHeight + Math.max(rowGap, 48);
  }

  let contentBottom = built.length ? cursorY - Math.max(rowGap, 48) : FLOW_TOP;
  if (bottomNodes.length) {
    const bottomTop = built.length ? cursorY + 12 : FLOW_TOP;
    const totalRows = Math.ceil(bottomNodes.length / bottomCols);
    for (let r = 0; r < totalRows; r++) {
      const slice = bottomNodes.slice(r * bottomCols, (r + 1) * bottomCols);
      const rowWidth = slice.length * FLOW_CARD.width + Math.max(0, slice.length - 1) * FLOW_BOTTOM_GAP_X;
      const startX = FLOW_PADDING + (contentWidth - rowWidth) / 2;
      const y = bottomTop + r * (FLOW_CARD.height + FLOW_BOTTOM_GAP_Y);
      slice.forEach((node, colIndex) => {
        placements.set(node.id, {
          node,
          x: startX + colIndex * (FLOW_CARD.width + FLOW_BOTTOM_GAP_X),
          y,
          ...FLOW_CARD,
        });
      });
    }
    contentBottom = bottomTop + totalRows * FLOW_CARD.height + Math.max(0, totalRows - 1) * FLOW_BOTTOM_GAP_Y;
  }

  return {
    groups,
    placements,
    width: FLOW_PADDING * 2 + contentWidth,
    height: contentBottom + FLOW_PADDING,
    startId: built[0]?.start.id,
  };
}

export const FLOW_COL_STEP = FLOW_CARD.width + FLOW_COL_GAP;

/** Spreads a flow layout over the canvas it has, cards unchanged. A map too big for the canvas is left alone. */
export function spreadBlueprintFlow<T extends Size & { placements: Map<string, Placement> }>(layout: T, stage: Size): T & { colStep: number } {
  const grow = (size: number, room: number, card: number) => {
    const span = size - FLOW_PADDING * 2 - card;
    // Just under the canvas size, so fitting it never shrinks the cards.
    const target = Math.min(size * 2.2, room * 0.95);
    return span > 0 && target > size ? (target - FLOW_PADDING * 2 - card) / span : 1;
  };
  const fits = layout.width <= stage.width * 0.95 && layout.height <= stage.height * 0.95;
  const kx = fits ? grow(layout.width, stage.width, FLOW_CARD.width) : 1;
  const ky = fits ? grow(layout.height, stage.height, FLOW_CARD.height) : 1;
  const spread = (at: number, k: number) => FLOW_PADDING + (at - FLOW_PADDING) * k;
  return {
    ...layout,
    placements: new Map([...layout.placements].map(([id, box]) => [id, { ...box, x: spread(box.x, kx), y: spread(box.y, ky) }])),
    width: layout.width + (layout.width - FLOW_PADDING * 2 - FLOW_CARD.width) * (kx - 1),
    height: layout.height + (layout.height - FLOW_PADDING * 2 - FLOW_CARD.height) * (ky - 1),
    colStep: FLOW_COL_STEP * kx,
  };
}

export const LARGE_MAP_THRESHOLD = 40;
export const ROOT_FOLDER_KEY = "(root)";
/** Minimum initial scale on the styled map so 14px folder and node names stay >= 12px. */
export const READABLE_MIN_SCALE = 0.9;

export function nodeFolder(file: string): string {
  const clean = file.replaceAll("\\", "/").replace(/^(\.\/)+/, "");
  const slash = clean.lastIndexOf("/");
  return slash > 0 ? clean.slice(0, slash) : ROOT_FOLDER_KEY;
}

export function folderDisplayName(folder: string): string {
  return folder === ROOT_FOLDER_KEY ? "Root folder" : folder;
}

export type FolderGroup = { folder: string; nodes: BlueprintNode[] };

export function groupNodesByFolder(nodes: readonly BlueprintNode[]): FolderGroup[] {
  const byFolder = new Map<string, BlueprintNode[]>();
  for (const node of nodes) {
    const folder = nodeFolder(node.file);
    append(byFolder, folder, node);
  }
  return [...byFolder.entries()]
    .sort(([a], [b]) => {
      if (a === ROOT_FOLDER_KEY) return -1;
      if (b === ROOT_FOLDER_KEY) return 1;
      return compare(a, b);
    })
    .map(([folder, items]) => ({
      folder,
      nodes: [...items].sort((a, b) => compare(a.label, b.label) || compare(a.id, b.id)),
    }));
}

export function shouldGroupByFolder(nodes: readonly BlueprintNode[]): boolean {
  const first = nodes.length ? nodeFolder(nodes[0].file) : undefined;
  for (let i = 1; i < nodes.length; i++) {
    if (nodeFolder(nodes[i].file) !== first) return true;
  }
  return false;
}

export function shouldCollapseFoldersByDefault(nodes: readonly BlueprintNode[], folderCount: number): boolean {
  return folderCount > 1 && nodes.length >= LARGE_MAP_THRESHOLD;
}

export type FolderBox = {
  folder: string;
  x: number;
  y: number;
  width: number;
  height: number;
  open: boolean;
  count: number;
  deadCount: number;
  issueCount: number;
  nodeIds: string[];
};

const FOLDER_CARD = { width: 244, height: 78 };
const FOLDER_GAP_X = 20;
const FOLDER_GAP_Y = 18;
const FOLDER_FRAME_PAD = 16;
const FOLDER_FRAME_HEAD = 46;
const FOLDER_NODE_GAP_X = 18;
const FOLDER_NODE_GAP_Y = 16;
const FOLDER_SECTION_GAP = 28;
const FOLDER_MAX_COLS = 6;

export function folderEndpointId(folder: string): string {
  return `folder:${folder}`;
}

export function layoutBlueprintFolders(
  groups: readonly FolderGroup[],
  openFolders: ReadonlySet<string>,
  deadIds?: ReadonlySet<string>,
  issueIds?: ReadonlySet<string>,
) {
  const placements = new Map<string, Placement>();
  const folderCardBoxes = new Map<string, Point & Size>();
  const folderEndpoint = new Map<string, string>();
  const folderBoxes: FolderBox[] = [];
  if (!groups.length) {
    return {
      groups: [] as { kind: NodeKind; x: number }[],
      placements,
      folderCardBoxes,
      folderEndpoint,
      folderBoxes,
      width: FLOW_PADDING * 2,
      height: FLOW_PADDING * 2,
      colStep: FLOW_COL_STEP,
    };
  }

  const openGroups = groups.filter((group) => openFolders.has(group.folder));
  const closedGroups = groups.filter((group) => !openFolders.has(group.folder));

  const closedCols = closedGroups.length
    ? Math.max(1, Math.min(4, closedGroups.length, Math.ceil(Math.sqrt(closedGroups.length * 0.75))))
    : 0;
  const closedGridWidth = closedCols
    ? closedCols * FOLDER_CARD.width + Math.max(0, closedCols - 1) * FOLDER_GAP_X
    : 0;

  let maxOpenWidth = 0;
  const openMeta = openGroups.map((group) => {
    const cols = Math.max(1, Math.min(group.nodes.length, FOLDER_MAX_COLS));
    const rows = Math.ceil(group.nodes.length / cols);
    const innerWidth = cols * FLOW_CARD.width + Math.max(0, cols - 1) * FOLDER_NODE_GAP_X;
    const width = Math.max(360, FOLDER_CARD.width + FOLDER_FRAME_PAD * 2, innerWidth + FOLDER_FRAME_PAD * 2);
    const height = FOLDER_FRAME_HEAD + rows * FLOW_CARD.height + Math.max(0, rows - 1) * FOLDER_NODE_GAP_Y + FOLDER_FRAME_PAD;
    if (width > maxOpenWidth) maxOpenWidth = width;
    return { group, cols, width, height };
  });

  const contentWidth = Math.max(closedGridWidth, maxOpenWidth);
  let cursorY = FLOW_TOP;

  for (const { group, cols, width, height } of openMeta) {
    const frameWidth = contentWidth;
    const frameX = FLOW_PADDING;
    const frameY = cursorY;
    const deadCount = group.nodes.reduce((sum, node) => sum + Number(Boolean(deadIds?.has(node.id) || node.status === "dead")), 0);
    const issueCount = group.nodes.reduce((sum, node) => sum + Number(Boolean(issueIds?.has(node.id))), 0);
    folderBoxes.push({
      folder: group.folder,
      x: frameX,
      y: frameY,
      width: frameWidth,
      height,
      open: true,
      count: group.nodes.length,
      deadCount,
      issueCount,
      nodeIds: group.nodes.map((node) => node.id),
    });
    const innerStartX = frameX + FOLDER_FRAME_PAD;
    const innerStartY = frameY + FOLDER_FRAME_HEAD;
    const actualCols = Math.max(cols, Math.min(group.nodes.length, Math.max(1, Math.floor((frameWidth - FOLDER_FRAME_PAD * 2 + FOLDER_NODE_GAP_X) / (FLOW_CARD.width + FOLDER_NODE_GAP_X)))));
    const usedRows = Math.ceil(group.nodes.length / actualCols);
    const actualHeight = FOLDER_FRAME_HEAD + usedRows * FLOW_CARD.height + Math.max(0, usedRows - 1) * FOLDER_NODE_GAP_Y + FOLDER_FRAME_PAD;
    folderBoxes[folderBoxes.length - 1].height = actualHeight;
    void width;
    group.nodes.forEach((node, idx) => {
      const col = idx % actualCols;
      const row = Math.floor(idx / actualCols);
      placements.set(node.id, {
        node,
        x: innerStartX + col * (FLOW_CARD.width + FOLDER_NODE_GAP_X),
        y: innerStartY + row * (FLOW_CARD.height + FOLDER_NODE_GAP_Y),
        ...FLOW_CARD,
      });
      folderEndpoint.set(node.id, node.id);
    });
    cursorY += actualHeight + FOLDER_SECTION_GAP;
  }

  if (closedGroups.length) {
    const startX = FLOW_PADDING + (contentWidth - closedGridWidth) / 2;
    const closedRows = Math.ceil(closedGroups.length / closedCols);
    closedGroups.forEach((group, idx) => {
      const col = idx % closedCols;
      const row = Math.floor(idx / closedCols);
      const x = startX + col * (FOLDER_CARD.width + FOLDER_GAP_X);
      const y = cursorY + row * (FOLDER_CARD.height + FOLDER_GAP_Y);
      const endpointId = folderEndpointId(group.folder);
      const deadCount = group.nodes.reduce((sum, node) => sum + Number(Boolean(deadIds?.has(node.id) || node.status === "dead")), 0);
      const issueCount = group.nodes.reduce((sum, node) => sum + Number(Boolean(issueIds?.has(node.id))), 0);
      folderCardBoxes.set(endpointId, { x, y, ...FOLDER_CARD });
      folderBoxes.push({
        folder: group.folder,
        x,
        y,
        ...FOLDER_CARD,
        open: false,
        count: group.nodes.length,
        deadCount,
        issueCount,
        nodeIds: group.nodes.map((node) => node.id),
      });
      for (const node of group.nodes) folderEndpoint.set(node.id, endpointId);
    });
    cursorY += closedRows * FOLDER_CARD.height + Math.max(0, closedRows - 1) * FOLDER_GAP_Y;
  } else if (openMeta.length) {
    cursorY -= FOLDER_SECTION_GAP;
  }

  return {
    groups: [] as { kind: NodeKind; x: number }[],
    placements,
    folderCardBoxes,
    folderEndpoint,
    folderBoxes,
    width: FLOW_PADDING * 2 + contentWidth,
    height: cursorY + FLOW_PADDING,
    colStep: FLOW_CARD.width + FOLDER_NODE_GAP_X,
  };
}
