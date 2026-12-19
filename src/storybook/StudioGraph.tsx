import { useEffect, useMemo, useRef, type RefObject } from "react";
import {
  Background,
  BaseEdge,
  Controls,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  useNodesInitialized,
  useReactFlow,
  useUpdateNodeInternals,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  buildDialogueGraph,
  buildQuestGraph,
  STUDIO_GRAPH_NODE_HEIGHT,
  STUDIO_GRAPH_NODE_WIDTH,
  studioBackEdgePath,
  studioIsBackEdge,
  studioSceneHighlight,
  type StudioGraphFilters,
  type StudioGraphItem,
  type StudioLedgerHighlight,
} from "./studioGraphModel";
import { layoutStudioGraph } from "./studioGraphLayout";
import type { StudioIndexData, StudioFinding } from "./studioTypes";

export type StudioGraphScene = { kind: "quests" } | { kind: "dialogue"; roots: string[]; backId: string };
/** An outside request (outline, drawer, card reference, drill, return) to reveal a node and optionally focus it. Graph clicks never send one. */
export type StudioGraphRequest = { id: string; n: number; focus: boolean };
type StoryFlowData = Record<string, unknown> & {
  item: StudioGraphItem;
  highlighted: boolean;
  /** Dialogue drill-down lays out top-to-bottom, so edges enter at the top and leave at the bottom. */
  vertical: boolean;
  onDrill: (id: string) => void;
  onBadge: (id: string) => void;
};
type StoryFlowNode = Node<StoryFlowData, "studio">;

function StoryNode({ data, selected }: NodeProps<StoryFlowNode>) {
  const { item, highlighted, vertical, onDrill, onBadge } = data;
  const drill = () => { if (item.canDrill) onDrill(item.id); };
  return <div
    className={`studio-flow-node${selected ? " is-selected" : ""}${item.missing ? " is-missing" : ""}${highlighted ? " is-highlighted" : ""}`}
    data-testid="studio-graph-node"
    data-subject-id={item.id}
    data-highlighted={highlighted || undefined}
  >
    <Handle type="target" position={vertical ? Position.Top : Position.Left} isConnectable={false} />
    {/* The one tab stop for this node (React Flow's wrapper is not focusable): F opens its findings, Shift+Enter drills in. */}
    <button
      type="button"
      className="studio-flow-node-main"
      title={`${item.title}\n${item.canDrill ? "Select · double-click or Shift+Enter to open dialogue" : "Select story card"}${item.findingCount ? " · F: findings" : ""}`}
      aria-label={`${item.title}, ${item.kind}${item.missing ? ", unresolved reference" : ""}${item.findingCount ? `, ${item.findingCount} finding${item.findingCount === 1 ? "" : "s"}` : ""}`}
      aria-disabled={item.missing || undefined}
      aria-keyshortcuts={[item.canDrill && "Shift+Enter", item.findingCount && "F"].filter(Boolean).join(" ") || undefined}
      onDoubleClick={event => { event.preventDefault(); event.stopPropagation(); drill(); }}
      onKeyDown={event => {
        if (event.shiftKey && event.key === "Enter" && item.canDrill) {
          event.preventDefault();
          event.stopPropagation();
          drill();
        } else if ((event.key === "f" || event.key === "F") && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey &&
          item.findingCount > 0) {
          event.preventDefault();
          event.stopPropagation();
          onBadge(item.id);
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
      tabIndex={-1}
      data-testid="studio-finding-badge"
      data-subject-id={item.id}
      data-count={item.findingCount}
      aria-label={`Open ${item.findingCount} finding${item.findingCount === 1 ? "" : "s"} for ${item.title}`}
      onClick={event => { event.stopPropagation(); onBadge(item.id); }}
      onDoubleClick={event => event.stopPropagation()}
    >{item.findingCount}</button>}
    <Handle type="source" position={vertical ? Position.Bottom : Position.Right} isConnectable={false} />
  </div>;
}

const nodeTypes = { studio: StoryNode };

/** A cycle's back-edge loops over the gap above both nodes instead of running through their titles. */
function BackEdge({ sourceX, sourceY, targetX, targetY, sourcePosition, markerEnd, label, style }: EdgeProps) {
  const { path, labelX, labelY } = studioBackEdgePath({ sourceX, sourceY, targetX, targetY }, STUDIO_GRAPH_NODE_HEIGHT, 18,
    sourcePosition === Position.Bottom ? "TB" : "LR");
  return <BaseEdge path={path} markerEnd={markerEnd} label={label} labelX={labelX} labelY={labelY} style={style} />;
}
const edgeTypes = { studioBack: BackEdge };
/** Low enough that Fit view frames a 150-quest web; labels shrink, nodes stay countable. */
const STUDIO_GRAPH_MIN_ZOOM = 0.08;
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

function SceneViewport({ sceneKey, focus, fit, request, nodes, canvas, reveal, lit }: {
  sceneKey: string; focus: { x: number; y: number }; fit: boolean;
  request?: StudioGraphRequest | null; nodes: StudioGraphItem[]; canvas: RefObject<HTMLDivElement | null>;
  reveal: number; lit: ReadonlySet<string>;
}) {
  const { fitView, getViewport, setViewport, setCenter } = useReactFlow();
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
    // Focus is deliberately scene-only: title edits, graph clicks and highlights never reflow the viewport.
  }, [sceneKey, initialized, fit, fitView, getViewport, setViewport]);
  // Outside selections (outline, drawer, card references, drill/return) center an off-screen node at the current zoom.
  const handledRequest = useRef(0);
  useEffect(() => {
    if (!initialized || !request || handledRequest.current === request.n) return;
    const item = nodes.find(node => node.id === request.id) ?? nodes.find(node => node.id === request.id.split("#")[0]);
    if (!item) return; // the scene that holds it has not laid out yet
    const frame = requestAnimationFrame(() => {
      handledRequest.current = request.n;
      const box = canvas.current?.getBoundingClientRect();
      const viewport = getViewport();
      if (box && !studioNodeInView(item.position, viewport, box)) {
        void setCenter(item.position.x + STUDIO_GRAPH_NODE_WIDTH / 2, item.position.y + STUDIO_GRAPH_NODE_HEIGHT / 2, { zoom: viewport.zoom });
      }
      if (request.focus) {
        const el = canvas.current?.querySelector<HTMLElement>(`.react-flow__node[data-id="${CSS.escape(item.id)}"] .studio-flow-node-main`);
        el?.focus({ preventScroll: true });
      }
    });
    return () => cancelAnimationFrame(frame);
  }, [request, nodes, initialized, canvas, getViewport, setCenter]);
  // A ledger row click (reveal bumps) pans the highlighted nodes into view when any is off-screen. Plain
  // highlight changes (index polls, outside highlights) still never move the viewport.
  const handledReveal = useRef(0);
  useEffect(() => {
    if (!initialized || !reveal || handledReveal.current === reveal) return;
    handledReveal.current = reveal;
    const items = nodes.filter(node => lit.has(node.id));
    const box = canvas.current?.getBoundingClientRect();
    if (!items.length || !box) return;
    const viewport = getViewport();
    if (items.every(item => studioNodeInView(item.position, viewport, box))) return;
    void fitView({ nodes: items.map(item => ({ id: item.id })), padding: 0.2, maxZoom: Math.max(viewport.zoom, 0.75), minZoom: STUDIO_GRAPH_MIN_ZOOM });
  }, [reveal, lit, nodes, initialized, canvas, getViewport, fitView]);
  return null;
}

function studioNodeInView(position: { x: number; y: number }, viewport: { x: number; y: number; zoom: number }, box: { width: number; height: number }) {
  const left = position.x * viewport.zoom + viewport.x;
  const top = position.y * viewport.zoom + viewport.y;
  return left >= 0 && top >= 0 && left + STUDIO_GRAPH_NODE_WIDTH * viewport.zoom <= box.width &&
    top + STUDIO_GRAPH_NODE_HEIGHT * viewport.zoom <= box.height;
}

export default function StudioGraph({ index, findings, scene, filters, selectedId, highlight, reveal = 0, request, canOpen, onSelect, onDrill, onBadge, onBack, onSkip }: {
  index: StudioIndexData;
  findings: StudioFinding[];
  scene: StudioGraphScene;
  filters: StudioGraphFilters;
  selectedId: string;
  highlight?: StudioLedgerHighlight | null;
  /** Bumped by a ledger row click: pan the highlighted nodes into view. */
  reveal?: number;
  request?: StudioGraphRequest | null;
  canOpen: (id: string) => boolean;
  onSelect: (id: string) => void;
  onDrill: (id: string) => void;
  onBadge: (id: string) => void;
  onBack: () => void;
  /** Keyboard skip past the canvas's node tab stops to the story card. */
  onSkip: () => void;
}) {
  const canvas = useRef<HTMLDivElement>(null);
  const model = useMemo(() => layoutStudioGraph(scene.kind === "quests"
    ? buildQuestGraph(index, findings, filters)
    : buildDialogueGraph(index, scene.roots, findings, filters), scene.kind === "quests" ? "LR" : "TB"), [index, findings, scene, filters]);
  // Raw setter/reader IDs roll up to what this scene shows (quest web: the owning quests).
  const lit = useMemo(() => studioSceneHighlight(index, highlight, scene.kind, model.nodes.map(node => node.id)),
    [index, highlight, scene.kind, model]);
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
      highlighted: lit.has(item.id),
      vertical: scene.kind === "dialogue",
      onDrill,
      onBadge,
    },
  })), [model, selectedId, lit, onDrill, onBadge, scene.kind]);
  const edges = useMemo<Edge[]>(() => {
    const at = new Map(model.nodes.map(node => [node.id, node.position]));
    const rankdir = scene.kind === "quests" ? "LR" : "TB";
    return model.edges.map(edge => ({
    id: edge.id,
    source: edge.source,
    target: edge.target,
    type: studioIsBackEdge(at.get(edge.source), at.get(edge.target), rankdir) ? "studioBack" : "smoothstep",
    label: model.edges.length <= 24 ? relationLabel(edge.relation) : undefined,
    className: `${edge.unresolved ? "is-missing " : ""}${highlight?.edgeIds.has(edge.id) ? "is-highlighted" : ""}`,
    markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
    }));
  }, [model, highlight, scene.kind]);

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
      <span className="studio-graph-hint">Shift+Enter: drill in · F: findings</span>
      <button type="button" className="sb-btn studio-skip" data-testid="studio-graph-skip" onClick={onSkip}>Skip to story card</button>
    </div>
    <div className="studio-flow-canvas" data-testid="studio-flow-canvas" ref={canvas}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        defaultViewport={{ x: 16 - focus.x, y: 16 - focus.y, zoom: 1 }}
        minZoom={STUDIO_GRAPH_MIN_ZOOM}
        maxZoom={2.5}
        zoomOnDoubleClick={false}
        nodesDraggable={false}
        nodesConnectable={false}
        panOnDrag
        nodesFocusable={false}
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
        <SceneViewport sceneKey={sceneKey} focus={focus} fit={model.nodes.length <= 24} request={request} nodes={model.nodes} canvas={canvas}
          reveal={reveal} lit={lit} />
        <Background gap={28} size={1.5} />
        <Controls showInteractive={false} position="bottom-right" />
      </ReactFlow>
      {!model.nodes.length && <p className="studio-graph-empty">No matching graph nodes.</p>}
    </div>
  </section>;
}
