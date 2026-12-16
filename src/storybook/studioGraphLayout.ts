import dagre from "@dagrejs/dagre";
import {
  STUDIO_GRAPH_NODE_HEIGHT,
  STUDIO_GRAPH_NODE_WIDTH,
  type StudioGraphItem,
  type StudioGraphModel,
} from "./studioGraphModel.ts";

const byId = <T extends { id: string }>(a: T, b: T) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/** Fixed dimensions keep a label-only edit from changing any Dagre geometry. */
export function layoutStudioGraph(model: StudioGraphModel, rankdir: "LR" | "TB" = "LR"): StudioGraphModel {
  const graph = new dagre.graphlib.Graph({ directed: true, multigraph: true });
  graph.setGraph({ rankdir, nodesep: 38, ranksep: 96, marginx: 24, marginy: 24 });
  graph.setDefaultEdgeLabel(() => ({}));
  for (const node of [...model.nodes].sort(byId)) {
    graph.setNode(node.id, { width: STUDIO_GRAPH_NODE_WIDTH, height: STUDIO_GRAPH_NODE_HEIGHT });
  }
  for (const edge of [...model.edges].sort(byId)) {
    graph.setEdge({ v: edge.source, w: edge.target, name: edge.id }, {});
  }
  dagre.layout(graph);
  const nodes: StudioGraphItem[] = model.nodes.map(node => {
    const positioned = graph.node(node.id);
    return {
      ...node,
      position: {
        x: positioned.x - STUDIO_GRAPH_NODE_WIDTH / 2,
        y: positioned.y - STUDIO_GRAPH_NODE_HEIGHT / 2,
      },
    };
  });
  return { nodes, edges: model.edges };
}
