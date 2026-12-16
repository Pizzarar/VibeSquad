import { useEffect, useMemo, useRef } from "react";
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  useNodesInitialized,
  useReactFlow,
  useUpdateNodeInternals,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  buildDialogueGraph,
  buildQuestGraph,
  STUDIO_GRAPH_NODE_HEIGHT,
  STUDIO_GRAPH_NODE_WIDTH,
  type StudioGraphFilters,
  type StudioGraphItem,
  type StudioLedgerHighlight,
} from "./studioGraphModel";
import { layoutStudioGraph } from "./studioGraphLayout";
import type { StudioIndexData, StudioFinding } from "./studioTypes";

export type StudioGraphScene = { kind: "quests" } | { kind: "dialogue"; roots: string[]; backId: string };
type StoryFlowData = Record<string, unknown> & {
  item: StudioGraphItem;
  highlighted: boolean;
  onDrill: (id: string) => void;
  onBadge: (id: string) => void;
};
type StoryFlowNode = Node<StoryFlowData, "studio">;

function StoryNode({ data, selected }: NodeProps<StoryFlowNode>) {
  const { item, highlighted, onDrill, onBadge } = data;
  const drill = () => { if (item.canDrill) onDrill(item.id); };
  return <div
    className={`studio-flow-node${selected ? " is-selected" : ""}${item.missing ? " is-missing" : ""}${highlighted ? " is-highlighted" : ""}`}
    data-testid="studio-graph-node"
    data-subject-id={item.id}
    data-highlighted={highlighted || undefined}
  >
    <Handle type="target" position={Position.Left} isConnectable={false} />
    <button
      type="button"
      className="studio-flow-node-main"
      title={item.canDrill ? "Select · double-click or Shift+Enter to open dialogue" : "Select story card"}
      aria-label={`${item.title}, ${item.kind}${item.missing ? ", unresolved reference" : ""}`}
      aria-disabled={item.missing || undefined}
      onDoubleClick={event => { event.preventDefault(); event.stopPropagation(); drill(); }}
      onKeyDown={event => {
        if (event.shiftKey && event.key === "Enter" && item.canDrill) {
          event.preventDefault();
          event.stopPropagation();
          drill();
        }
      }}
    >
      <span className="studio-flow-kind">{item.missing ? "Missing reference" : item.kind.replace(/-/g, " ")}</span>
      <strong>{item.title}</strong>
      <span className="studio-flow-id">{item.id}</span>
    </button>
    {item.findingCount > 0 && <button
      type="button"
      className="studio-flow-badge nodrag"
      data-testid="studio-finding-badge"
      data-subject-id={item.id}
      data-count={item.findingCount}
      aria-label={`Open ${item.findingCount} finding${item.findingCount === 1 ? "" : "s"} for ${item.title}`}
      onClick={event => { event.stopPropagation(); onBadge(item.id); }}
      onDoubleClick={event => event.stopPropagation()}
    >{item.findingCount}</button>}
    <Handle type="source" position={Position.Right} isConnectable={false} />
  </div>;
}

const nodeTypes = { studio: StoryNode };
const relationLabel = (relation: string) => relation.replace(/-quest$/, "").replace(/-/g, " ");

function GraphInternals({ nodeIds, revision }: { nodeIds: string[]; revision: unknown }) {
  const initialized = useNodesInitialized();
  const updateNodeInternals = useUpdateNodeInternals();
  const key = nodeIds.join("\n");
  const handled = useRef<{ key: string; revision: unknown } | null>(null);
  useEffect(() => {
    if (!initialized || (handled.current?.key === key && handled.current.revision === revision)) return;
    handled.current = { key, revision };
    const frame = requestAnimationFrame(() => {
      for (const id of nodeIds) updateNodeInternals(id);
    });
    return () => cancelAnimationFrame(frame);
  }, [initialized, key, revision, updateNodeInternals]);
  return null;
}

function SceneViewport({ sceneKey, focus, fit }: { sceneKey: string; focus: { x: number; y: number }; fit: boolean }) {
  const { fitView, getViewport, setViewport } = useReactFlow();
  const initialized = useNodesInitialized();
  const previous = useRef<string | null>(null);
  const cache = useRef(new Map<string, { x: number; y: number; zoom: number }>());
  useEffect(() => {
    if (!initialized || previous.current === sceneKey) return;
    if (previous.current) cache.current.set(previous.current, getViewport());
    const cached = cache.current.get(sceneKey);
    previous.current = sceneKey;
    if (cached) void setViewport(cached);
    else if (fit) void fitView({ padding: 0.12, maxZoom: 1, minZoom: 0.75 });
    else void setViewport({ x: 16 - focus.x, y: 16 - focus.y, zoom: 1 });
    // Focus is deliberately scene-only: title edits, selection and highlights never reflow the viewport.
  }, [sceneKey, initialized, fit, fitView, getViewport, setViewport]);
  return null;
}

export default function StudioGraph({ index, findings, scene, filters, selectedId, highlight, canOpen, onSelect, onDrill, onBadge, onBack }: {
  index: StudioIndexData;
  findings: StudioFinding[];
  scene: StudioGraphScene;
  filters: StudioGraphFilters;
  selectedId: string;
  highlight?: StudioLedgerHighlight | null;
  canOpen: (id: string) => boolean;
  onSelect: (id: string) => void;
  onDrill: (id: string) => void;
  onBadge: (id: string) => void;
  onBack: () => void;
}) {
  const model = useMemo(() => layoutStudioGraph(scene.kind === "quests"
    ? buildQuestGraph(index, findings, filters)
    : buildDialogueGraph(index, scene.roots, findings, filters), scene.kind === "quests" ? "LR" : "TB"), [index, findings, scene, filters]);
  const nodes = useMemo<StoryFlowNode[]>(() => model.nodes.map(item => ({
    id: item.id,
    type: "studio",
    position: item.position,
    width: STUDIO_GRAPH_NODE_WIDTH,
    height: STUDIO_GRAPH_NODE_HEIGHT,
    measured: { width: STUDIO_GRAPH_NODE_WIDTH, height: STUDIO_GRAPH_NODE_HEIGHT },
    selected: item.id === selectedId,
    draggable: false,
    connectable: false,
    data: {
      item,
      highlighted: Boolean(highlight?.nodeIds.has(item.id)),
      onDrill,
      onBadge,
    },
  })), [model, selectedId, highlight, onDrill, onBadge]);
  const edges = useMemo<Edge[]>(() => model.edges.map(edge => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    type: "smoothstep",
    label: model.edges.length <= 24 ? relationLabel(edge.relation) : undefined,
    className: `${edge.unresolved ? "is-missing " : ""}${highlight?.edgeIds.has(edge.id) ? "is-highlighted" : ""}`,
    markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
  })), [model, highlight]);

  const filterKey = JSON.stringify(filters);
  const sceneKey = scene.kind === "quests" ? `quests:${filterKey}` : `dialogue:${scene.roots.join(",")}:${filterKey}`;
  const focusNode = model.nodes.find(node => node.id === selectedId && canOpen(node.id)) ?? model.nodes[0];
  const focus = focusNode?.position ?? { x: 24, y: 24 };
  return <section className="studio-panel studio-graph-panel" data-testid="studio-graph-panel" aria-label={scene.kind === "quests" ? "Quest web" : "Dialogue graph"}>
    <div className="studio-graph-toolbar">
      {scene.kind === "dialogue" && <button type="button" className="sb-btn" data-testid="studio-graph-back" onClick={onBack}>← Quest web</button>}
      <div className="studio-graph-heading">
        <strong>{scene.kind === "quests" ? "Quest web" : "Dialogue"}</strong>
        <span>{model.nodes.length} nodes · scroll to zoom · drag to pan</span>
      </div>
      <span className="studio-graph-hint">Shift+Enter: drill in</span>
    </div>
    <div className="studio-flow-canvas" data-testid="studio-flow-canvas">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        defaultViewport={{ x: 16 - focus.x, y: 16 - focus.y, zoom: 1 }}
        minZoom={0.35}
        maxZoom={2.5}
        nodesDraggable={false}
        nodesConnectable={false}
        panOnDrag
        nodesFocusable
        edgesFocusable={false}
        onlyRenderVisibleElements={false}
        disableKeyboardA11y={false}
        onNodeClick={(_, node) => { if (canOpen(node.id)) onSelect(node.id); }}
        onNodeDoubleClick={(_, node) => {
          const item = model.nodes.find(candidate => candidate.id === node.id);
          if (item?.canDrill) onDrill(node.id);
        }}
      >
        <GraphInternals nodeIds={model.nodes.map(node => node.id)} revision={index} />
        <SceneViewport sceneKey={sceneKey} focus={focus} fit={model.nodes.length <= 24} />
        <Background gap={28} size={1.5} />
        <Controls showInteractive={false} position="bottom-right" />
      </ReactFlow>
      {!model.nodes.length && <p className="studio-graph-empty">No matching graph nodes.</p>}
    </div>
  </section>;
}
