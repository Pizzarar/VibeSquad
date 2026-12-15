import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { closeBlueprint, useBlueprintTarget } from "./blueprintNavigation";
import {
  clampViewport, edgePath, filterBlueprint, fitViewport, healthLabels, indexBlueprint,
  layoutBlueprint, summarizeHealth, zoomViewport,
  type BlueprintEdge, type BlueprintGraph, type BlueprintNode, type HealthFilter, type Viewport,
} from "./blueprintLogic";
import { ProjectTabs } from "./ProjectTabs";
import { useStorybookPresent } from "./StorybookView";
import { vsListProjectMedia } from "./vsFiles";
import type { TeamView } from "./teams";
import "./blueprint.css";

const emptyGraph: BlueprintGraph = { nodes: [], edges: [], issues: [], truncated: false };
const layers = { control: "Controls", screen: "Screens", system: "Systems" };
const filters = Object.keys(healthLabels) as HealthFilter[];

function locationLabel(source: { file: string; line: number }) {
  return `${source.file}:${source.line}`;
}

function BlueprintInspector({ node, index, select }: {
  node?: BlueprintNode;
  index: ReturnType<typeof indexBlueprint>;
  select: (id: string) => void;
}) {
  const connections = (edges: BlueprintEdge[], end: "from" | "to") => edges.length
    ? <ul>{edges.map((edge) => (
        <li key={edge.id}>
          <button type="button" onClick={() => select(edge[end])}>{index.nodes.get(edge[end])?.label}</button>
          <span> {edge.kind}{edge.label && ` · ${edge.label}`}</span>
          <code>{locationLabel(edge)}</code>
        </li>
      ))}</ul>
    : <p>None</p>;
  const issues = node ? index.issues.get(node.id) ?? [] : [];

  return (
    <aside className="bp-inspector" id="bp-inspector" aria-label="Inspector">
      <h2>{node?.label ?? "Inspector"}</h2>
      {node ? <>
        <code>{locationLabel(node)}</code>
        <dl>
          <dt>Adapter</dt><dd>{node.adapter}</dd>
          <dt>Kind</dt><dd>{node.kind}</dd>
          <dt>Status</dt><dd>{node.status}</dd>
        </dl>
        <h3>Issues</h3>
        {issues.length ? <ul>{issues.map((issue) => (
          <li key={issue.id}><strong>{issue.kind}</strong><div>{issue.message}</div><code>{locationLabel(issue)}</code></li>
        ))}</ul> : <p>None</p>}
        <h3>Incoming</h3>
        {connections(index.incoming.get(node.id) ?? [], "from")}
        <h3>Outgoing</h3>
        {connections(index.outgoing.get(node.id) ?? [], "to")}
      </> : <p>Select a node to inspect its source and connections.</p>}
    </aside>
  );
}

function BlueprintView({ projectId, name, onClose }: { projectId: string; name: string; onClose: () => void }) {
  const storybookPresent = useStorybookPresent(projectId);
  const [graph, setGraph] = useState<BlueprintGraph>();
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const cwd = useRef<string | undefined>(undefined);
  const [health, setHealth] = useState<HealthFilter>("all");
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState("");
  const [inspector, setInspector] = useState(false);
  const [camera, setCamera] = useState<Viewport>();
  const [stage, setStage] = useState({ width: 1, height: 1 });
  const stageRef = useRef<HTMLDivElement>(null);
  const drag = useRef<{ id: number; x: number; y: number; view: Viewport } | undefined>(undefined);

  useEffect(() => {
    const abort = new AbortController();
    const { signal } = abort;
    async function load() {
      try {
        cwd.current ??= (await vsListProjectMedia(projectId, signal)).cwd;
        if (!cwd.current) throw new Error("No project folder is configured.");
        const query = new URLSearchParams({ project: projectId, cwd: cwd.current });
        if (attempt) query.set("refresh", "1");
        const response = await fetch(`/__vibesquad/blueprint/graph?${query}`, { signal });
        const result = await response.json().catch(() => null);
        if (!response.ok) throw new Error(result?.error || `Scan failed (${response.status}).`);
        if (!Array.isArray(result?.nodes) || !Array.isArray(result.edges) || !Array.isArray(result.issues)) {
          throw new Error("Unexpected graph response.");
        }
        if (!signal.aborted) setGraph(result);
      } catch (cause) {
        if (!signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    }
    void load();
    return () => abort.abort();
  }, [projectId, attempt]);

  useEffect(() => {
    function escape(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing ||
          document.querySelector(".modal-back, [role='dialog']")) return;
      event.preventDefault();
      onClose();
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [onClose]);

  useLayoutEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const resize = () => setStage({ width: element.clientWidth, height: element.clientHeight });
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const data = graph ?? emptyGraph;
  const index = useMemo(() => indexBlueprint(data), [data]);
  const counts = useMemo(() => summarizeHealth(data.nodes, index.issues), [data, index]);
  const layout = useMemo(
    () => layoutBlueprint(filterBlueprint(data.nodes, index.issues, health, search)),
    [data, index, health, search],
  );
  const edges = useMemo(() => {
    const parallel = new Map<string, number>();
    return data.edges.flatMap((edge) => {
      const from = layout.placements.get(edge.from);
      const to = layout.placements.get(edge.to);
      if (!from || !to) return [];
      const key = JSON.stringify([edge.from, edge.to]);
      const ordinal = parallel.get(key) ?? 0;
      parallel.set(key, ordinal + 1);
      return [{ edge, path: edgePath(from, to, ordinal) }];
    });
  }, [data, layout]);
  const view = camera ? clampViewport(camera, stage, layout) : fitViewport(stage, layout, 0.7);
  const viewRef = useRef(view);
  viewRef.current = view;

  useEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      const bounds = element.getBoundingClientRect();
      event.preventDefault();
      const anchor = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
      setCamera((previous) => zoomViewport(previous ?? viewRef.current, event.deltaY < 0 ? 1.15 : 1 / 1.15, anchor, stage, layout));
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [stage, layout]);

  const zoom = (factor: number) => setCamera(zoomViewport(view, factor, { x: stage.width / 2, y: stage.height / 2 }, stage, layout));
  const select = (id: string) => {
    setSelected(id);
    setInspector(true);
  };
  function startPan(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || drag.current || (event.target as Element).closest("button")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, view };
  }
  function pan(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (start?.id !== event.pointerId) return;
    setCamera(clampViewport({
      x: start.view.x + event.clientX - start.x,
      y: start.view.y + event.clientY - start.y,
      scale: start.view.scale,
    }, stage, layout));
  }

  return (
    <main className="bp-root" data-testid="blueprint-view">
      <header className="bp-header">
        <button type="button" onClick={onClose}>← Back</button>
        <h1><span>Blueprint</span> · {name}</h1>
        <ProjectTabs projectId={projectId} name={name} active="blueprint" storybookPresent={storybookPresent} />
      </header>
      <div className="bp-toolbar">
        <div className="bp-tools" role="group" aria-label="Health filters">
          {filters.map((filter) => (
            <button key={filter} type="button" aria-pressed={health === filter} onClick={() => {
              setHealth(filter);
              setCamera(undefined);
            }}>{healthLabels[filter]} <span>{counts[filter]}</span></button>
          ))}
        </div>
        <input type="search" aria-label="Search Blueprint" placeholder="Search nodes" value={search}
          onChange={(event) => { setSearch(event.target.value); setCamera(undefined); }} />
        <div className="bp-tools bp-zoom" role="group" aria-label="Canvas zoom">
          <button type="button" aria-label="Zoom out" onClick={() => zoom(1 / 1.25)}>−</button>
          <output aria-label="Zoom level">{Math.round(view.scale * 100)}%</output>
          <button type="button" aria-label="Zoom in" onClick={() => zoom(1.25)}>+</button>
          <button type="button" onClick={() => setCamera(fitViewport(stage, layout))}>Fit</button>
        </div>
        <button type="button" aria-busy={busy} disabled={busy} onClick={() => {
          setError("");
          setBusy(true);
          setAttempt((previous) => previous + 1);
        }}>Refresh</button>
        <button type="button" aria-expanded={inspector} aria-controls={inspector ? "bp-inspector" : undefined}
          onClick={() => setInspector(!inspector)}>Inspector</button>
      </div>
      {error && <p className="bp-notice" role="alert">Couldn’t load Blueprint. {error}</p>}
      {graph?.truncated && <p className="bp-notice" role="status">Scan limit reached. This map shows partial results.</p>}
      {busy && <p className="bp-notice" role="status">{graph ? "Refreshing Blueprint…" : "Loading Blueprint…"}</p>}
      <div className="bp-layout">
        <div className="bp-stage" ref={stageRef} role="region" aria-label="Blueprint canvas" tabIndex={0}
          onPointerDown={startPan} onPointerMove={pan} onLostPointerCapture={() => { drag.current = undefined; }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return;
            const delta = { ArrowLeft: [64, 0], ArrowRight: [-64, 0], ArrowUp: [0, 64], ArrowDown: [0, -64] }[event.key];
            if (!delta) return;
            event.preventDefault();
            setCamera(clampViewport({ ...view, x: view.x + delta[0], y: view.y + delta[1] }, stage, layout));
          }}>
          {graph && !layout.placements.size && <p className="bp-empty">
            {data.nodes.length ? "No nodes match these filters." : "No screens, controls, or systems found."}
          </p>}
          <div className="bp-map" style={{
            width: layout.width, height: layout.height,
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
          }}>
            <svg className="bp-edges" width={layout.width} height={layout.height} aria-hidden="true">
              <defs><marker id="bp-arrow" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M0 0 L8 4 L0 8 Z" />
              </marker></defs>
              {edges.map(({ edge, path }) => (
                <path key={edge.id} className="bp-edge" data-active={edge.from === selected || edge.to === selected}
                  d={path} markerEnd="url(#bp-arrow)" />
              ))}
            </svg>
            {layout.groups.map(({ kind, x }) => <span key={kind} className="bp-layer" style={{ left: x }}>{layers[kind]}</span>)}
            {[...layout.placements.values()].map(({ node, x, y, width, height }) => (
              <button key={node.id} type="button" className="bp-node" aria-pressed={selected === node.id}
                style={{ left: x, top: y, width, height }} onClick={() => select(node.id)}
                onFocus={() => {
                  const left = view.x + x * view.scale;
                  const top = view.y + y * view.scale;
                  const dx = Math.max(0, -left) - Math.max(0, left + width * view.scale - stage.width);
                  const dy = Math.max(0, -top) - Math.max(0, top + height * view.scale - stage.height);
                  if (dx || dy) setCamera(clampViewport({ ...view, x: view.x + dx, y: view.y + dy }, stage, layout));
                }}>
                <strong title={node.label}>{node.label}</strong>
                <span className="bp-badges">
                  <span>{node.adapter}</span>
                  {index.issues.get(node.id)?.map(({ id, kind }) => <span className="bp-badge" key={id}>{kind}</span>)}
                </span>
              </button>
            ))}
          </div>
        </div>
        {inspector && <BlueprintInspector node={index.nodes.get(selected)} index={index} select={select} />}
      </div>
    </main>
  );
}

export function BlueprintHost({ project }: { project?: TeamView }) {
  const target = useBlueprintTarget();
  if (!target) return null;
  return <BlueprintView key={target.projectId} projectId={target.projectId} name={project?.team.name ?? target.name} onClose={closeBlueprint} />;
}
