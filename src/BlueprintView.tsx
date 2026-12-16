import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { closeBlueprint, useBlueprintTarget } from "./blueprintNavigation";
import {
  blueprintMap, centerViewport, clampViewport, edgePath, filterBlueprint, fitViewport, healthLabels, indexBlueprint, issueLabel, nodeBadges,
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

type Selection = { kind: "node" | "edge"; id: string };

function BlueprintInspector({ node, edge, index, select, close }: {
  node?: BlueprintNode;
  edge?: BlueprintEdge;
  index: ReturnType<typeof indexBlueprint>;
  select: (id: string) => void;
  close: () => void;
}) {
  const controls = (node ? index.controls.get(node.id) ?? [] : []).map((control) => {
    const issues = index.issues.get(control.id) ?? [];
    return { control, issues, badges: nodeBadges(control, issues) };
  }).sort((a, b) => Number(b.badges.length > 0) - Number(a.badges.length > 0));
  const problemControls = controls.filter(({ badges }) => badges.length > 0);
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
      <header>
        <h2>{node?.label ?? (edge ? "Connection" : "Inspector")}</h2>
        <button type="button" aria-label="Close inspector" onClick={close}>×</button>
      </header>
      {edge ? <>
        <code>{locationLabel(edge)}</code>
        <dl>
          <dt>Kind</dt><dd>{edge.kind}{edge.label && ` · ${edge.label}`}</dd>
          <dt>Source</dt><dd><button type="button" onClick={() => select(edge.from)}>{index.nodes.get(edge.from)?.label}</button></dd>
          <dt>Target</dt><dd><button type="button" onClick={() => select(edge.to)}>{index.nodes.get(edge.to)?.label}</button></dd>
        </dl>
      </> : node ? <>
        <code>{locationLabel(node)}</code>
        <dl>
          <dt>Adapter</dt><dd>{node.adapter}</dd>
          <dt>Kind</dt><dd>{node.kind}</dd>
          <dt>Status</dt><dd>{[
            ...nodeBadges(node, issues),
            ...(problemControls.length ? [`${problemControls.length} ${problemControls.length === 1 ? "control with issues" : "controls with issues"}`] : []),
          ].join(" · ") || "OK"}</dd>
        </dl>
        <section aria-labelledby="bp-inspector-issues">
          <h3 id="bp-inspector-issues">Issues</h3>
          {issues.length || problemControls.length ? <ul>
            {issues.map((issue) => (
              <li key={issue.id}><strong>{issueLabel(issue.kind)}</strong><div>{issue.message}</div><code>{locationLabel(issue)}</code></li>
            ))}
            {problemControls.map(({ control, issues, badges }) => (
              <li key={control.id}>
                <button type="button" onClick={() => select(control.id)}>{control.label}</button>
                <strong> {badges.join(" · ")}</strong>
                {issues.length ? issues.map((issue) => (
                  <div key={issue.id}><div>{issue.message}</div><code>{locationLabel(issue)}</code></div>
                )) : <code>{locationLabel(control)}</code>}
              </li>
            ))}
          </ul> : <p>None</p>}
        </section>
        {!!controls.length && <section aria-labelledby="bp-inspector-controls">
          <h3 id="bp-inspector-controls">Controls ({controls.length})</h3>
          <ul>{controls.map(({ control, badges }) => (
            <li key={control.id}>
              <button type="button" onClick={() => select(control.id)}>{control.label}</button>
              {badges.map((label) => <span className="bp-badge" key={label}>{label}</span>)}
              <code>{locationLabel(control)}</code>
            </li>
          ))}</ul>
        </section>}
        <h3>Incoming</h3>
        {connections(index.incoming.get(node.id) ?? [], "from")}
        <h3>Outgoing</h3>
        {connections(index.outgoing.get(node.id) ?? [], "to")}
      </> : <p>Select a node or connection to inspect it.</p>}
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
  const [showControls, setShowControls] = useState(false);
  const [selected, setSelected] = useState<Selection>();
  const [hovered, setHovered] = useState<Selection>();
  const [center, setCenter] = useState<string>();
  const searchRef = useRef<HTMLInputElement>(null);
  const [inspector, setInspector] = useState(false);
  const [camera, setCamera] = useState<Viewport>();
  const [stage, setStage] = useState({ width: 1, height: 1 });
  const stageRef = useRef<HTMLDivElement>(null);
  const pointerFocus = useRef(false);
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
      if (search || document.activeElement === searchRef.current) {
        if (search) {
          setSearch("");
          setCenter(undefined);
          setCamera(undefined);
        }
        searchRef.current?.blur();
      } else if (inspector || selected) {
        setSelected(undefined);
        setInspector(false);
      } else onClose();
    }
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [inspector, onClose, search, selected]);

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
  const controlCount = useMemo(() => data.nodes.filter((node) => node.kind === "control").length, [data]);
  const map = useMemo(
    () => blueprintMap(data.nodes, index, health, search, showControls),
    [data, index, health, search, showControls],
  );
  const layout = useMemo(() => layoutBlueprint(map.nodes), [map]);
  const edges = useMemo(() => data.edges.flatMap((edge, ordinal) => {
    const from = layout.placements.get(map.endpoints.get(edge.from) ?? "");
    const to = layout.placements.get(map.endpoints.get(edge.to) ?? "");
    if (!from || !to || (from === to && (edge.from !== from.node.id || edge.to !== to.node.id))) return [];
    return [{ edge, from: from.node.id, to: to.node.id, path: edgePath(from, to, ordinal) }];
  }), [data, layout, map]);
  const selectionVisible = !selected || (selected.kind === "node"
    ? layout.placements.has(selected.id)
    : edges.some(({ edge }) => edge.id === selected.id));
  useLayoutEffect(() => {
    if (!selectionVisible) {
      setSelected(undefined);
      setInspector(false);
    }
  }, [selectionVisible]);
  const centered = center ? layout.placements.get(center) : undefined;
  const baseView = camera ?? fitViewport(stage, layout, 1);
  const view = centered ? centerViewport(baseView, centered, stage) : clampViewport(baseView, stage, layout);
  const viewRef = useRef(view);
  viewRef.current = view;

  useEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const current = viewRef.current;
      let next: Viewport;
      if (event.ctrlKey || event.metaKey) {
        if (!event.deltaY) return;
        const bounds = element.getBoundingClientRect();
        const anchor = { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
        next = zoomViewport(current, event.deltaY < 0 ? 1.15 : 1 / 1.15, anchor, stage, layout);
      } else {
        const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? stage.height : 1;
        next = clampViewport({ ...current, x: current.x - units * event.deltaX, y: current.y - units * event.deltaY }, stage, layout);
      }
      setCenter(undefined);
      setCamera(next);
    };
    element.addEventListener("wheel", wheel, { passive: false });
    return () => element.removeEventListener("wheel", wheel);
  }, [stage, layout]);

  const moveCamera = (next?: Viewport) => {
    setCenter(undefined);
    setCamera(next);
  };
  const zoom = (factor: number) => moveCamera(zoomViewport(view, factor, { x: stage.width / 2, y: stage.height / 2 }, stage, layout));
  const closeInspector = () => {
    setSelected(undefined);
    setInspector(false);
  };
  const select = (selection: Selection) => {
    setSelected(selection);
    setInspector(true);
  };
  function jumpToNode(id: string) {
    const node = index.nodes.get(id);
    if (node && !layout.placements.has(id)) {
      if (!filterBlueprint([node], index.issues, health, "").length) setHealth("all");
      if (!filterBlueprint([node], index.issues, "all", search).length) setSearch("");
      if (node.kind === "control") setShowControls(true);
    }
    setCamera(view);
    setCenter(id);
    select({ kind: "node", id });
  }
  const active = hovered ?? (selectionVisible ? selected : undefined);
  const edgeState = (edge: BlueprintEdge, from: string, to: string) => {
    if (!active) return "idle";
    const matches = active.kind === "edge" ? active.id === edge.id
      : [from, to, edge.from, edge.to].includes(active.id);
    return matches ? "active" : "dim";
  };
  function startPan(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || drag.current || (event.target as Element).closest("button, [role=button]")) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, view };
  }
  function pan(event: PointerEvent<HTMLDivElement>) {
    const start = drag.current;
    if (start?.id !== event.pointerId) return;
    moveCamera(clampViewport({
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
              setHovered(undefined);
              moveCamera();
            }}>{healthLabels[filter]} <span>{counts[filter]}</span></button>
          ))}
        </div>
        <input ref={searchRef} type="search" aria-label="Search Blueprint" placeholder="Search nodes" value={search}
          onChange={(event) => { setSearch(event.target.value); setHovered(undefined); moveCamera(); }} />
        <button className="bp-controls" type="button" aria-pressed={showControls} disabled={!controlCount}
          onClick={() => { setShowControls(!showControls); setHovered(undefined); moveCamera(); }}>
          {showControls ? `Controls (${controlCount})` : "Show controls"}
        </button>
        <div className="bp-tools bp-zoom" role="group" aria-label="Canvas zoom">
          <button type="button" aria-label="Zoom out" onClick={() => zoom(1 / 1.25)}>−</button>
          <output aria-label="Zoom level">{Math.round(view.scale * 100)}%</output>
          <button type="button" aria-label="Zoom in" onClick={() => zoom(1.25)}>+</button>
          <button type="button" onClick={() => moveCamera(fitViewport(stage, layout))}>Fit</button>
        </div>
        <button type="button" aria-busy={busy} disabled={busy} onClick={() => {
          setError("");
          setBusy(true);
          setAttempt((previous) => previous + 1);
        }}>Refresh</button>
        <button type="button" aria-expanded={inspector} aria-controls={inspector ? "bp-inspector" : undefined}
          onClick={() => inspector ? closeInspector() : setInspector(true)}>Inspector</button>
      </div>
      {error && <p className="bp-notice" role="alert">Couldn’t load Blueprint. {error}</p>}
      {graph?.truncated && <p className="bp-notice" role="status">Scan limit reached. This map shows partial results.
        {!!graph.truncationReasons?.length && ` ${graph.truncationReasons.join(" · ")}`}
      </p>}
      {busy && <p className="bp-notice" role="status">{graph ? "Refreshing Blueprint…" : "Loading Blueprint…"}</p>}
      <div className="bp-layout">
        <div className="bp-stage" ref={stageRef} role="region" aria-label="Blueprint canvas" tabIndex={0}
          onPointerDownCapture={() => { pointerFocus.current = true; }}
          onPointerUpCapture={() => { pointerFocus.current = false; }}
          onPointerCancelCapture={() => { pointerFocus.current = false; }}
          onPointerLeave={() => { pointerFocus.current = false; }}
          onPointerDown={startPan} onPointerMove={pan} onLostPointerCapture={() => { drag.current = undefined; }}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return;
            const delta = { ArrowLeft: [64, 0], ArrowRight: [-64, 0], ArrowUp: [0, 64], ArrowDown: [0, -64] }[event.key];
            if (!delta) return;
            event.preventDefault();
            moveCamera(clampViewport({ ...view, x: view.x + delta[0], y: view.y + delta[1] }, stage, layout));
          }}>
          {graph && !layout.placements.size && <p className="bp-empty">
            {!data.nodes.length ? "No screens, controls, or systems found."
              : health === "all" && !search && !showControls ? "Show controls to see the nodes in this scan."
              : "No nodes match these filters."}
          </p>}
          <div className="bp-map" style={{
            width: layout.width, height: layout.height,
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
          }}>
            {layout.groups.map(({ kind, x }) => <span key={kind} className="bp-layer" style={{ left: x }}>{layers[kind]}</span>)}
            {[...layout.placements.values()].map(({ node, x, y, width, height }) => {
              const controls = index.controls.get(node.id) ?? [];
              const unwired = controls.filter((control) => nodeBadges(control, index.issues.get(control.id) ?? []).includes(healthLabels.unwired)).length;
              return (
                <button key={node.id} type="button" className="bp-node" aria-pressed={selected?.kind === "node" && selected.id === node.id}
                  style={{ left: x, top: y, width, height }} onClick={() => { select({ kind: "node", id: node.id }); setCamera(view); setCenter(node.id); }}
                  onPointerEnter={() => setHovered({ kind: "node", id: node.id })}
                  onPointerLeave={() => setHovered(undefined)}
                  onFocus={(event) => {
                    if (pointerFocus.current || !event.currentTarget.matches(":focus-visible")) return;
                    const left = view.x + x * view.scale;
                    const top = view.y + y * view.scale;
                    if (left < 0 || top < 0 || left + width * view.scale > stage.width || top + height * view.scale > stage.height) {
                      setCamera(view);
                      setCenter(node.id);
                    }
                  }}>
                  <strong title={node.label}>{node.label}</strong>
                  <span className="bp-badges">
                    <span>{node.adapter}</span>
                    {nodeBadges(node, index.issues.get(node.id) ?? []).map((label) => <span className="bp-badge" key={label}>{label}</span>)}
                    {!!controls.length && <span>{controls.length} {controls.length === 1 ? "control" : "controls"}</span>}
                    {!!unwired && <span className="bp-badge">{unwired} Unwired</span>}
                  </span>
                </button>
              );
            })}
            <svg className="bp-edges" width={layout.width} height={layout.height}>
              <defs><marker id="bp-arrow" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="6" markerHeight="6" orient="auto">
                <path d="M0 0 L8 4 L0 8 Z" />
              </marker></defs>
              {edges.map(({ edge, from, to, path }) => (
                <g key={edge.id} className="bp-edge-target" role="button" tabIndex={0}
                  aria-label={`${edge.kind}: ${index.nodes.get(edge.from)?.label} to ${index.nodes.get(edge.to)?.label}`}
                  aria-pressed={selected?.kind === "edge" && selected.id === edge.id}
                  data-state={edgeState(edge, from, to)}
                  onPointerEnter={() => setHovered({ kind: "edge", id: edge.id })}
                  onPointerLeave={() => setHovered(undefined)}
                  onFocus={(event) => {
                    if (pointerFocus.current || !event.currentTarget.matches(":focus-visible")) return;
                    const hit = event.currentTarget.querySelector("path")!;
                    const point = hit.getPointAtLength(hit.getTotalLength() / 2);
                    const x = view.x + point.x * view.scale;
                    const y = view.y + point.y * view.scale;
                    if (x < 0 || x > stage.width || y < 0 || y > stage.height) {
                      moveCamera(centerViewport(view, { x: point.x, y: point.y, width: 0, height: 0 }, stage));
                    }
                  }}
                  onClick={() => select({ kind: "edge", id: edge.id })}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    select({ kind: "edge", id: edge.id });
                  }}>
                  <path d={path} fill="none" stroke="transparent" strokeWidth={14} pointerEvents="stroke" />
                  <path className="bp-edge" d={path} markerEnd="url(#bp-arrow)" />
                </g>
              ))}
            </svg>
          </div>
        </div>
        {inspector && selectionVisible && <BlueprintInspector
          node={selected?.kind === "node" ? index.nodes.get(selected.id) : undefined}
          edge={selected?.kind === "edge" ? edges.find(({ edge }) => edge.id === selected.id)?.edge : undefined}
          index={index} select={jumpToNode} close={closeInspector} />}
      </div>
    </main>
  );
}

export function BlueprintHost({ project }: { project?: TeamView }) {
  const target = useBlueprintTarget();
  if (!target) return null;
  return <BlueprintView key={target.projectId} projectId={target.projectId} name={project?.team.name ?? target.name} onClose={closeBlueprint} />;
}
