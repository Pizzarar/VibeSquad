import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useReducer, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { closeBlueprint, useBlueprintTarget } from "./blueprintNavigation";
import {
  blueprintMap, centerViewport, clampViewport, edgePath, filterBlueprint, fitViewport, folderDisplayName,
  frameSelectionViewport,
  groupNodesByFolder, healthLabels, indexBlueprint, issueLabel, layoutBlueprint, layoutBlueprintFlow,
  layoutBlueprintFolders, nodeBadges, nodeFolder, READABLE_MIN_SCALE, shouldCollapseFoldersByDefault,
  shouldGroupByFolder, spreadBlueprintFlow, summarizeHealth, zoomViewport, FLOW_COL_STEP,
  type BlueprintEdge, type BlueprintGraph, type BlueprintIssue, type BlueprintNode, type FolderBox, type HealthFilter, type Viewport,
} from "./blueprintLogic";
import { dispatchBlueprintRewire, resolveBlueprintTargets } from "./blueprintDispatch";
import {
  buildRewireIntent, needsRewireTarget, plainRewireActions, rewireActions, rewireLocation, transitionRewire,
  type RewireAction, type RewireSource, type RewireState,
} from "./blueprintRewire";
import { nameList, nameScreens, nodeName, readableLabel, screenLinks, type ScreenLink } from "./blueprintScreens";
import {
  clearBlueprintBackPending, isBlueprintBackPending, loadBlueprintSelection, mergeWireframeScreens, openScreenTitle,
  resolveOpenScreen, saveBlueprintSelection,
  type BlueprintOpenResolution, type BlueprintOpenTarget, type BlueprintStationRef, type WireframeScreenRef,
} from "./blueprintOpen";
import { openDecideAt } from "./decideLink";
import { DEMO } from "./demoFlag";
import { FilePreview, inferMimeType } from "./FilePreview";
import { listUiPackScreens } from "./mockApi";
import { openAgent } from "./panes";
import { navigateFromPhoneLayersToUrl } from "./phoneBack";
import { ProjectTabs } from "./ProjectTabs";
import { useSkin } from "./useSkin";
import { StationSubbar, useStationFrameTitle, useStationMockFrame } from "./ShellV2StationFrame";
import { getStations } from "./stations";
import { stationTabs } from "./stations/catalog";
import { useStorybookPresent } from "./StorybookView";
import { vsListProjectMedia, vsReadFile } from "./vsFiles";
import { loadLiveCaptures, madeScreenIds } from "./wireframeStationLogic";
import type { TeamView } from "./teams";
import "./blueprint.css";

type PlacedBox = { node: BlueprintNode; x: number; y: number; width: number; height: number };

function orthogonalEdgePath(
  from: PlacedBox,
  to: PlacedBox,
  ordinal = 0,
  allPlacements?: readonly PlacedBox[], colStep = FLOW_COL_STEP) {
  const sy = from.y + from.height / 2;
  const ty = to.y + to.height / 2;
  if (from === to) {
    const sx = from.x + from.width;
    return `M ${sx} ${sy - 12} H ${sx + 28} V ${sy + 12} H ${sx}`;
  }
  if (Math.abs(from.x - to.x) < 4) {
    const upper = from.y < to.y ? from : to;
    const lower = from.y < to.y ? to : from;
    const blocked = allPlacements?.some((box) =>
      box !== from && box !== to &&
      Math.abs(box.x - from.x) < 4 &&
      box.y >= upper.y + upper.height - 1 &&
      box.y + box.height <= lower.y + 1,
    );
    if (!blocked) {
      const x = from.x + from.width / 2;
      return to.y >= from.y
        ? `M ${x} ${from.y + from.height} V ${to.y}`
        : `M ${x} ${from.y} V ${to.y + to.height}`;
    }
    const gutter = 18 + ((ordinal % 4) * 8);
    const edgeX = from.x - gutter;
    return `M ${from.x} ${sy} H ${edgeX} V ${ty} H ${to.x}`;
  }
  const dir = to.x > from.x ? 1 : -1;
  const sx = dir === 1 ? from.x + from.width : from.x;
  const tx = dir === 1 ? to.x : to.x + to.width;
  const spanX = Math.abs(to.x - from.x);
  if (spanX <= colStep + 32) {
    const midX = (sx + tx) / 2;
    return Math.abs(sy - ty) < 1
      ? `M ${sx} ${sy} H ${tx}`
      : `M ${sx} ${sy} H ${midX} V ${ty} H ${tx}`;
  }
  // Skip-column edge: route through a horizontal corridor if any node blocks the direct line.
  const minX = Math.min(sx, tx);
  const maxX = Math.max(sx, tx);
  const hitsNode = allPlacements?.some((box) =>
    box !== from && box !== to &&
    box.x + box.width > minX + 4 && box.x < maxX - 4 &&
    box.y < Math.max(sy, ty) && box.y + box.height > Math.min(sy, ty),
  );
  if (hitsNode) {
    const laneOffset = 14 + (ordinal % 4) * 7;
    const corridorY = Math.max(10, Math.min(from.y, to.y) - laneOffset);
    const bendX = sx + dir * (16 + (ordinal % 3) * 6);
    const approachX = tx - dir * (16 + (ordinal % 3) * 6);
    return `M ${sx} ${sy} H ${bendX} V ${corridorY} H ${approachX} V ${ty} H ${tx}`;
  }
  const midX = (sx + tx) / 2 + ((ordinal % 5) - 2) * 8;
  return `M ${sx} ${sy} H ${midX} V ${ty} H ${tx}`;
}

const MAX_SOURCE_PREVIEW_BYTES = 1024 * 1024;
type SourcePreviewState = {
  path: string;
  line: number;
  label: string;
  loading: boolean;
  text: string;
  mime: string;
  size: number;
  error: string;
};

function isBinaryPreviewBytes(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.length, 8192);
  for (let i = 0; i < limit; i++) if (bytes[i] === 0) return true;
  return false;
}

const emptyGraph: BlueprintGraph = { nodes: [], edges: [], issues: [], truncated: false };
const layers = { control: "Controls", screen: "Screens", system: "Systems" };
const plainHealth: Record<HealthFilter, string> = {
  all: "Everything", dead: "Dead ends", unwired: "Buttons to check", duplicate: "Duplicates",
};
const filters = Object.keys(healthLabels) as HealthFilter[];

function locationLabel(source: { file: string; line: number }) {
  return `${source.file}:${source.line}`;
}

/** What Details calls things. File and line stay in the hover text, for an agent or a curious reader. */
const plainNodeKind: Record<BlueprintNode["kind"], string> = { screen: "A screen", control: "A button", system: "A code file" };
const plainEdgeKind: Record<BlueprintEdge["kind"], string> = {
  nav: "Opens it", scene: "Loads it", action: "Runs it", signal: "Tells it something happened", state: "Shares saved information with it",
};
const plainIssue: Record<BlueprintIssue["kind"], readonly [string, string]> = {
  "dead-screen": ["Dead end", "The scan found nothing that leads here."],
  "unwired-control": ["Button to check", "The scan found nothing this does."],
  duplicate: ["Looks like a copy", "It shares a name or a destination with something else."],
};

type Selection = { kind: "node" | "edge"; id: string };

function LinkedNames({ names, limit = 3 }: { names: readonly string[]; limit?: number }) {
  const [expanded, setExpanded] = useState(false);
  const unique = [...new Set(names)];
  if (!unique.length) return null;
  if (expanded || unique.length <= limit) {
    return (
      <>
        {unique.length > 1 ? `${unique.slice(0, -1).join(", ")} and ${unique.at(-1)}` : unique[0]}
        {unique.length > limit && (
          <>{" "}<button type="button" className="bp-inline-more" onClick={() => setExpanded(false)}>show less</button></>
        )}
      </>
    );
  }
  const shown = unique.slice(0, limit);
  const rest = unique.length - shown.length;
  return (
    <>
      {shown.join(", ")}{" "}
      <button type="button" className="bp-inline-more" aria-expanded={false} onClick={() => setExpanded(true)}>
        and {rest} more
      </button>
    </>
  );
}

function BlueprintInspector({ node, edge, index, select, close, actions, composer, wireControl, mockMode, summaryText, showDetails, onToggleDetails, onChangeThis, canChange, openScreen, onOpenScreen, onWire, links = [], partial, folderScopedOnly, note }: {
  node?: BlueprintNode;
  edge?: BlueprintEdge;
  index: ReturnType<typeof indexBlueprint>;
  select: (id: string) => void;
  close: () => void;
  actions: ReactNode;
  composer: ReactNode;
  wireControl?: (control: BlueprintNode) => void;
  mockMode?: boolean;
  summaryText?: string;
  showDetails?: boolean;
  onToggleDetails?: () => void;
  onChangeThis?: () => void;
  canChange?: boolean;
  openScreen?: BlueprintOpenResolution;
  onOpenScreen?: () => void;
  onWire?: (control: BlueprintNode) => void;
  links?: readonly ScreenLink[];
  /** The scan stopped early, so a screen without a problem has not been cleared. */
  partial?: boolean;
  /** True when a folder scan could not check links from outside that folder. */
  folderScopedOnly?: boolean;
  /** Shown instead of the "pick something" line while there is no map. */
  note?: string;
}) {
  const controls = (node ? index.controls.get(node.id) ?? [] : []).map((control) => {
    const issues = index.issues.get(control.id) ?? [];
    return { control, issues, badges: nodeBadges(control, issues) };
  }).sort((a, b) => Number(b.badges.length > 0) - Number(a.badges.length > 0));
  const problemControls = controls.filter(({ badges }) => badges.length > 0);
  const unsureControls = controls.filter(({ control, badges }) => !badges.length && control.meta?.unsure);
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

  if (mockMode) {
    const badges = node ? nodeBadges(node, issues) : [];
    const isDead = badges.includes(healthLabels.dead);
    const isRealDead = isDead && !folderScopedOnly;
    const isFolderOnlyUnlinked = isDead && Boolean(folderScopedOnly);
    const statusKind = !node ? (edge ? "edge" : "idle")
      : isFolderOnlyUnlinked ? "muted"
      : isRealDead || badges.includes(healthLabels.duplicate) ? "dead"
      : badges.includes(healthLabels.unwired) || problemControls.length > 0 || node.meta?.unsure ? "warn"
      : "ok";
    const named = (id: string) => index.nodes.has(id) ? nodeName(index.nodes.get(id)!) : id;
    const plainConnections = (edges: BlueprintEdge[], end: "from" | "to") => edges.length
      ? <ul>{[...new Map(edges.map((item) => [item[end], item])).values()].map((item) => (
          <li key={item.id} title={locationLabel(item)}><button type="button" onClick={() => select(item[end])}>{named(item[end])}</button></li>
        ))}</ul>
      : <p>Nothing found</p>;
    const link = edge && links.find(({ id }) => id === edge.id);
    const linkedNames = (end: "from" | "to"): string[] => {
      if (!node) return [];
      const other = end === "from" ? "to" : "from";
      const from = node.kind === "screen" ? links.filter((item) => item[other] === node.id)
        : (end === "from" ? index.incoming : index.outgoing).get(node.id) ?? [];
      return [...new Set(from.map((item) => named(item[end])))];
    };
    const [openedFromNames, leadsToNames] = [linkedNames("from"), linkedNames("to")];
    const externalFromNames = node?.meta?.externalIncoming ? (node.meta.externalFrom ?? []) : [];
    const statusText = edge ? "Connection"
      : !node ? ""
      : isFolderOnlyUnlinked ? "No link from inside this folder"
      : isRealDead ? "Dead end"
      : badges.includes(healthLabels.duplicate) ? "Looks like a copy"
      : badges.includes(healthLabels.unwired) ? "Button to check"
      : problemControls.length ? `${problemControls.length} ${problemControls.length === 1 ? "button" : "buttons"} to check`
      : node.meta?.unsure ? "Couldn't tell"
      : partial || (!openedFromNames.length && !leadsToNames.length && !externalFromNames.length) ? "No problem found" : "Working";
    const description = edge
      ? `${named(edge.from)} leads to ${named(edge.to)}${link?.via ? `, through ${nameList(link.via.map(readableLabel))}` : ""}.`
      : node
        ? isFolderOnlyUnlinked ? "No link from inside this folder leads to this screen. Another folder may open it."
          : isRealDead ? "The scan found nothing in the app that leads to this screen."
          : node.meta?.unsure ? (node.kind === "control" ? "The code may use this button in a way the scan couldn't follow."
            : "The code mentions this screen, but the scan couldn't tell what opens it.")
          : (openedFromNames.length || leadsToNames.length || externalFromNames.length) ? (
            <>
              {openedFromNames.length > 0 && <>Opened from <LinkedNames key={`${node.id}-from`} names={openedFromNames} />. </>}
              {!openedFromNames.length && externalFromNames.length > 0 && (
                <>Opened from <LinkedNames key={`${node.id}-ext`} names={externalFromNames} /> (outside this folder). </>
              )}
              {leadsToNames.length > 0 && <>Leads to <LinkedNames key={`${node.id}-to`} names={leadsToNames} />.</>}
            </>
          )
          : (node.kind === "control" ? "The scan found nothing this button does." : "The scan found no link to or from this.")
        : note ?? "Pick a screen or a line on the map.";
    // Hoisted out of className so test/css-classes.test.mjs does not read "screen" as a CSS class token.
    const canWireDeadScreen = Boolean(node?.kind === "screen" && isRealDead && onWire);

    return (
      <aside className="bp-inspector bp-mock-inspector" id="bp-inspector" aria-label="Inspector" tabIndex={-1}>
        <div className="bp-mock-inspector-main">
          <header className="bp-mock-inspector-head">
            <h2>{node ? nodeName(node) : edge ? "Connection" : "Blueprint"}</h2>
            {(node || edge) && <button type="button" className="mock-t bp-mock-close" aria-label="Clear selection" title="Clear selection" onClick={close}>×</button>}
          </header>
          <p className="bp-mock-desc">{description}</p>
          {statusText && <p className="bp-mock-status" data-kind={statusKind}>{statusText}</p>}
          {!composer && !!problemControls.length && onWire && <div className="bp-mock-checks">
            <span>The scan found nothing these do:</span>
            <ul>{problemControls.slice(0, 6).map(({ control }) => <li key={control.id}>
              <span>{control.label}</span>
              <button type="button" className="mock-t" aria-label={`Connect ${control.label}`} onClick={() => onWire(control)}>Connect it</button>
            </li>)}</ul>
            {problemControls.length > 6 && <span>{problemControls.length - 6} more in Details.</span>}
          </div>}
          {!composer && !!unsureControls.length && <div className="bp-mock-checks">
            <span>Couldn't tell what {unsureControls.length === 1 ? "this button does" : "these buttons do"}: {nameList(unsureControls.map(({ control }) => control.label))}.</span>
          </div>}
          {composer ? composer : (node || edge) && (() => {
            const changeThisClass = canWireDeadScreen ? "bp-mock-btn" : "mock-b1";
            return (
            <div className="bp-mock-actions">
              {node?.kind === "screen" && isRealDead && onWire && (
                <button type="button" className="mock-b1" onClick={() => onWire(node)}>Connect it to a screen…</button>
              )}
              {canChange && onChangeThis && (
                <button type="button" className={changeThisClass} onClick={onChangeThis}>Change this</button>
              )}
              {node?.kind === "screen" && openScreen && (
                openScreen.ok
                  ? <button type="button" className="bp-mock-btn" title={openScreenTitle(openScreen.target)} onClick={onOpenScreen}>Open screen</button>
                  : <button type="button" className="bp-mock-btn" disabled title={openScreen.reason}>Open screen <small>{openScreen.reason}</small></button>
              )}
              <button type="button" className="mock-t" aria-expanded={Boolean(showDetails)} onClick={onToggleDetails}>
                {showDetails ? "Hide details" : "Details"}
              </button>
            </div>
            );
          })()}
          {!composer && showDetails && (edge ? (
            <div className="bp-mock-details">
              <dl title={locationLabel(edge)}>
                <dt>From</dt><dd><button type="button" className="mock-t" onClick={() => select(edge.from)}>{named(edge.from)}</button></dd>
                <dt>What it does</dt><dd>{plainEdgeKind[edge.kind]}</dd>
                <dt>To</dt><dd><button type="button" className="mock-t" onClick={() => select(edge.to)}>{named(edge.to)}</button></dd>
              </dl>
            </div>
          ) : node ? (
            <div className="bp-mock-details">
              {actions}
              <dl title={locationLabel(node)}>
                <dt>What it is</dt><dd>{plainNodeKind[node.kind]}</dd>
                <dt>Made with</dt><dd>{node.adapter === "godot" ? "Godot" : "React"}</dd>
              </dl>
              <section aria-labelledby="bp-inspector-issues">
                <h3 id="bp-inspector-issues">Problems</h3>
                {issues.length || problemControls.length ? <ul>
                  {issues.map((issue) => (
                    <li key={issue.id} title={locationLabel(issue)}>
                      <strong>{issue.kind === "dead-screen" && folderScopedOnly ? "No link from inside this folder" : plainIssue[issue.kind][0]}</strong>
                      <div>{issue.kind === "dead-screen" && folderScopedOnly ? "Another folder may open this screen." : plainIssue[issue.kind][1]}</div>
                    </li>
                  ))}
                  {problemControls.map(({ control, issues, badges }, i) => (
                    <li key={control.id} title={locationLabel(control)}>
                      <button type="button" onClick={() => select(control.id)}>{nodeName(control)}</button>
                      {/* The first six already have this button above. */}
                      {i >= 6 && onWire && badges.includes(healthLabels.unwired) && <>
                        {" "}<button type="button" aria-label={`Connect ${control.label}`} onClick={() => onWire(control)}>Connect it</button>
                      </>}
                      {issues.map((issue) => <div key={issue.id}>{plainIssue[issue.kind][1]}</div>)}
                    </li>
                  ))}
                </ul> : <p>None found</p>}
              </section>
              {!!controls.length && <section aria-labelledby="bp-inspector-controls">
                <h3 id="bp-inspector-controls">Buttons ({controls.length})</h3>
                <ul>{controls.map(({ control }) => (
                  <li key={control.id} title={locationLabel(control)}>
                    <button type="button" onClick={() => select(control.id)}>{nodeName(control)}</button>
                  </li>
                ))}</ul>
              </section>}
              <h3>What leads here</h3>
              {plainConnections(index.incoming.get(node.id) ?? [], "from")}
              <h3>Where it leads</h3>
              {plainConnections(index.outgoing.get(node.id) ?? [], "to")}
            </div>
          ) : null)}
        </div>
        {summaryText && <p className="bp-mock-summary" data-testid="bp-mock-summary">{summaryText}</p>}
      </aside>
    );
  }

  return (
    <aside className="bp-inspector" id="bp-inspector" aria-label="Inspector" tabIndex={-1}>
      <header>
        <h2>{node?.label ?? (edge ? "Connection" : "Inspector")}</h2>
        <button type="button" aria-label="Close inspector" onClick={close}>×</button>
      </header>
      {composer || actions}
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
                {wireControl && badges.includes(healthLabels.unwired) && <>
                  {" "}<button type="button" onClick={() => wireControl(control)}>Wire to target…</button>
                </>}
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

type RewireTargets = ReturnType<typeof resolveBlueprintTargets>;
type RewireDraft = Extract<RewireState, { source: RewireSource }>;

function RewireComposer({ draft, actions, targets, note, onNote, onAction, onPickTarget, onCancel, send, refresh, busy, plain }: {
  draft: RewireDraft;
  actions: RewireAction[];
  targets: RewireTargets;
  note: string;
  onNote: (note: string) => void;
  onAction: (action: RewireAction) => void;
  onPickTarget: () => void;
  onCancel: () => void;
  send: (agentId: string) => Promise<void>;
  refresh: () => void;
  busy: boolean;
  plain?: boolean;
}) {
  const [choice, setChoice] = useState<string>();
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState("");
  const [error, setError] = useState("");
  const actionRef = useRef<HTMLSelectElement>(null);
  const refreshRef = useRef<HTMLButtonElement>(null);
  const { eligible, defaultTarget } = targets;
  const target = choice ? eligible.find(({ id }) => id === choice) : defaultTarget;
  const showTarget = needsRewireTarget(draft.action);
  const words = plain ? plainRewireActions : rewireActions;
  const label = (text: string) => plain ? readableLabel(text) : text;
  const needsNote = draft.action === "change" && !note.trim();
  useLayoutEffect(() => { actionRef.current?.focus(); }, []);
  useLayoutEffect(() => { if (sent) refreshRef.current?.focus(); }, [sent]);

  return <form className="bp-rewire-composer" aria-label="Rewire composer" onSubmit={async (event) => {
    event.preventDefault();
    if (!target || needsNote || sending || sent || DEMO) return;
    setChoice(target.id);
    setSending(true);
    setError("");
    try {
      await send(target.id);
      setSent(target.title || target.id);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSending(false);
    }
  }}>
    <label>{plain ? "What to do" : "Action"}
      <select ref={actionRef} value={draft.action} disabled={sending || !!sent}
        onChange={(event) => { setError(""); onAction(event.target.value as RewireAction); }}>
        {(Object.keys(words) as RewireAction[]).filter((id) => actions.includes(id) || (!plain && id !== "change")).map((id) => (
          <option key={id} value={id} disabled={!actions.includes(id)}>{words[id]}</option>
        ))}
      </select>
    </label>
    <div>{plain ? "On" : "Source"} <strong>{plain && draft.source.label.includes(" → ") ? draft.source.label : label(draft.source.label)}</strong>{!plain && <> <code>{rewireLocation(draft.source)}</code></>}</div>
    {showTarget && draft.target && <div>
      {plain ? "To" : "Target"} <strong>{label(draft.target.label)}</strong>{!plain && <> <code>{rewireLocation(draft.target)}</code></>}
      {!sent && <>{" "}<button type="button" disabled={sending} onClick={onPickTarget}>{plain ? "Pick another" : "Change target"}</button></>}
    </div>}
    {draft.action === "merge-duplicate" && draft.related?.map((node) => (
      <div key={node.id}>Related <code>{rewireLocation(node)}</code></div>
    ))}
    <label>{plain ? draft.action === "change" ? "What should change?" : "Anything to add? (optional)" : "Owner note (optional)"}
      {plain ? <textarea rows={3} value={note} maxLength={2000} disabled={sending || !!sent} onChange={(event) => onNote(event.target.value)} />
        : <input value={note} maxLength={2000} disabled={sending || !!sent} onChange={(event) => onNote(event.target.value)} />}
    </label>
    <label>Send to
      <select value={target?.id ?? ""} disabled={!defaultTarget || sending || !!sent || DEMO}
        onChange={(event) => { setChoice(event.target.value); setError(""); }}>
        {!target && <option value="" disabled>{defaultTarget ? "Choose another agent" : plain ? "Nobody is running right now" : "No live agents"}</option>}
        {eligible.map(({ id, title, labels }) => (
          <option key={id} value={id}>{plain ? title || "Untitled agent" : [title || id, labels.role, labels.lane].filter(Boolean).join(" · ")}</option>
        ))}
      </select>
    </label>
    <div className="bp-tools">
      {sent ? <button ref={refreshRef} type="button" disabled={busy} onClick={refresh}>{plain ? "Rebuild map" : "Refresh map"}</button>
        : <button type="submit" className={plain ? "mock-b1" : undefined} disabled={!target || needsNote || sending || DEMO}>{sending ? "Sending…" : "Send"}</button>}
      <button type="button" onClick={onCancel}>{sent ? "Done" : "Cancel"}</button>
    </div>
    {DEMO && <p>Sending is unavailable in demo mode.</p>}
    {error && <p role="alert">Send failed. {error}</p>}
    {sent && <p role="status">Sent to {sent}.{plain && " The map shows it once the change is made and you rebuild the map."}</p>}
  </form>;
}

export function BlueprintView({ projectId, name, onClose, targets }: {
  projectId: string;
  name: string;
  /** Left out in a station: the station strip closes it, so Esc with nothing open here must be left unclaimed for the strip. */
  onClose?: () => void;
  targets: RewireTargets;
}) {
  const skinOn = useSkin();
  const inMockFrame = useStationMockFrame();
  useStationFrameTitle(skinOn && inMockFrame ? "Blueprint: how the screens connect" : null);
  const storybookPresent = useStorybookPresent(projectId);
  const [graph, setGraph] = useState<BlueprintGraph>();
  const [attempt, setAttempt] = useState(0);
  const [activeFolder, setActiveFolder] = useState<string | undefined>(undefined);
  const [rootFolders, setRootFolders] = useState<string[]>([]);
  const [showPartialMap, setShowPartialMap] = useState(false);
  const [folderFilter, setFolderFilter] = useState("");
  const [folderMenuOpen, setFolderMenuOpen] = useState(false);
  const [searchFocused, setSearchFocused] = useState(false);
  const [viewMode, setViewMode] = useState<"map" | "list">(() =>
    typeof window !== "undefined" && window.innerWidth <= 620 ? "list" : "map",
  );
  const [openFolders, setOpenFolders] = useState<Set<string>>(() => new Set());
  const folderInitFor = useRef<string | undefined>(undefined);
  const folderMenuRef = useRef<HTMLDivElement>(null);
  const filtersSummaryRef = useRef<HTMLElement>(null);
  const searchWrapRef = useRef<HTMLDivElement>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [uiPackScreens, setUiPackScreens] = useState<WireframeScreenRef[]>([]);
  const [wfLoading, setWfLoading] = useState(false);
  const [filePreview, setFilePreview] = useState<SourcePreviewState | null>(null);
  const previewAbort = useRef<AbortController | null>(null);
  const previewCloseRef = useRef<HTMLButtonElement>(null);
  const cwd = useRef<string | undefined>(undefined);
  const [health, setHealth] = useState<HealthFilter>("all");
  const [search, setSearch] = useState("");
  const [showControls, setShowControls] = useState(false);
  const [showParts, setShowParts] = useState(false);
  const [selected, setSelected] = useState<Selection>();
  const [hovered, setHovered] = useState<Selection>();
  const [center, setCenter] = useState<string>();
  const searchRef = useRef<HTMLInputElement>(null);
  const [inspector, setInspector] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const autoSelectedFor = useRef<string | undefined>(undefined);
  const loadedScopeRef = useRef<string | undefined>(undefined);
  const pendingFrameFor = useRef<string | undefined>(undefined);
  const restoreOnBackRef = useRef<boolean | null>(null);
  if (restoreOnBackRef.current === null) restoreOnBackRef.current = isBlueprintBackPending();
  useEffect(() => {
    clearBlueprintBackPending();
  }, []);
  const [rewire, changeRewire] = useReducer(transitionRewire, { step: "off" });
  const [note, setNote] = useState("");
  const [targetSearch, setTargetSearch] = useState("");
  const [sourceFeedback, setSourceFeedback] = useState("");
  const targetSearchRef = useRef<HTMLInputElement>(null);
  const pickingTarget = rewire.step === "target";
  const composing = rewire.step === "compose";
  const chosenTarget = composing && needsRewireTarget(rewire.action) ? rewire.target?.id : undefined;
  useLayoutEffect(() => {
    if (pickingTarget) targetSearchRef.current?.focus();
  }, [pickingTarget]);
  const focusInspector = useRef(false);
  const rewireToggle = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!focusInspector.current) return;
    focusInspector.current = false;
    if (rewire.step !== "compose") document.getElementById("bp-inspector")?.focus();
  });
  function cancelRewire() {
    changeRewire({ type: "cancel" });
    setNote("");
    setTargetSearch("");
    rewireToggle.current?.focus();
  }
  const [camera, setCamera] = useState<Viewport>();
  const [stage, setStage] = useState({ width: 1, height: 1 });
  const stageRef = useRef<HTMLDivElement>(null);
  /** While Rewire is on, focus must stay in this view, or the station frame takes Esc and closes Blueprint. */
  const focusStage = () => stageRef.current?.focus({ preventScroll: true });
  const pointerFocus = useRef(false);
  const drag = useRef<{ id: number; x: number; y: number; view: Viewport } | undefined>(undefined);

  useEffect(() => {
    setActiveFolder(undefined);
    setRootFolders([]);
    setShowPartialMap(false);
    setFolderFilter("");
    setFolderMenuOpen(false);
    setOpenFolders(new Set());
    folderInitFor.current = undefined;
  }, [projectId]);

  useEffect(() => {
    if (!folderMenuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (folderMenuRef.current && !folderMenuRef.current.contains(event.target as Node)) {
        setFolderMenuOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [folderMenuOpen]);

  useEffect(() => {
    if (!searchFocused) return;
    const onDown = (event: MouseEvent) => {
      if (searchWrapRef.current && !searchWrapRef.current.contains(event.target as Node)) {
        setSearchFocused(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [searchFocused]);

  useEffect(() => {
    const abort = new AbortController();
    const { signal } = abort;
    async function load() {
      try {
        cwd.current ??= (await vsListProjectMedia(projectId, signal)).cwd;
        if (!cwd.current) throw new Error("No project folder is configured.");
        const query = new URLSearchParams({ project: projectId, cwd: cwd.current });
        if (activeFolder) query.set("folder", activeFolder);
        if (attempt) query.set("refresh", "1");
        const response = await fetch(`/__vibesquad/blueprint/graph?${query}`, { signal });
        const result = await response.json().catch(() => null);
        if (!response.ok) throw new Error(result?.error || `Scan failed (${response.status}).`);
        if (!Array.isArray(result?.nodes) || !Array.isArray(result.edges) || !Array.isArray(result.issues)) {
          throw new Error("Unexpected graph response.");
        }
        if (!signal.aborted) {
          loadedScopeRef.current = `${projectId}::${activeFolder ?? ""}`;
          setGraph(result);
          const mergedFolders = [
            ...(Array.isArray(result.folders) ? result.folders : []),
            ...(!activeFolder
              ? groupNodesByFolder(result.nodes).map((group) => group.folder).filter((folder) => folder !== "(root)")
              : []),
          ];
          if (mergedFolders.length) {
            setRootFolders((prev) => [...new Set([...prev, ...mergedFolders])].sort());
          }
        }
      } catch (cause) {
        if (!signal.aborted) setError(cause instanceof Error ? cause.message : String(cause));
      } finally {
        if (!signal.aborted) setBusy(false);
      }
    }
    void load();
    return () => abort.abort();
  }, [projectId, activeFolder, attempt]);

  useEffect(() => () => { previewAbort.current?.abort(); }, []);
  useLayoutEffect(() => {
    if (filePreview) previewCloseRef.current?.focus();
  }, [filePreview?.path, filePreview?.line]);

  useEffect(() => {
    if (!filePreview) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      previewAbort.current?.abort();
      setFilePreview(null);
      document.getElementById("bp-inspector")?.focus();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [filePreview]);

  useEffect(() => {
    if (!skinOn) return;
    let cancelled = false;
    setUiPackScreens([]);
    setWfLoading(true);
    listUiPackScreens(projectId)
      .then((screens) => {
        if (!cancelled) setUiPackScreens(screens.map((s) => ({ screenId: s.screenId, name: s.name })));
      })
      .catch(() => {
        if (!cancelled) setUiPackScreens([]);
      })
      .finally(() => {
        if (!cancelled) setWfLoading(false);
      });
    return () => { cancelled = true; };
  }, [projectId, skinOn, attempt]);

  const stations = useMemo<BlueprintStationRef[]>(() => {
    const registered = new Map(getStations().map((s) => [s.id, s]));
    const byId = new Map<string, BlueprintStationRef>();
    for (const tab of stationTabs) {
      const desc = registered.get(tab.id);
      byId.set(tab.id, { id: tab.id, label: desc?.label ?? tab.label, hasBody: tab.id === "try" || Boolean(desc?.Body) });
    }
    for (const desc of registered.values()) {
      if (!byId.has(desc.id)) byId.set(desc.id, { id: desc.id, label: desc.label, hasBody: Boolean(desc.Body) });
    }
    return [...byId.values()];
  }, []);

  const wireframeScreens = useMemo<WireframeScreenRef[]>(() => {
    if (!skinOn) return [];
    const captures = Object.entries(loadLiveCaptures(projectId)).map(([screenId, c]) => ({ screenId, name: c.name }));
    const localIds = madeScreenIds(projectId).map((screenId) => ({ screenId }));
    return mergeWireframeScreens(uiPackScreens, captures, localIds);
  }, [projectId, skinOn, uiPackScreens, attempt]);

  // An effect event keeps one listener attached: another Esc handler can re-render this view mid-event, and a re-added listener misses that key.
  const onEscape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.isComposing ||
        document.querySelector(".modal-back, [role='dialog']")) return;
    if (pickingTarget && (targetSearch || document.activeElement === targetSearchRef.current)) {
      event.preventDefault();
      setTargetSearch("");
      targetSearchRef.current?.blur();
      if (skinOn) focusStage();
    } else if (folderMenuOpen) {
      event.preventDefault();
      setFolderMenuOpen(false);
    } else if (toolsOpen) {
      event.preventDefault();
      setToolsOpen(false);
      if (rewire.step !== "off") focusStage();
      else filtersSummaryRef.current?.focus({ preventScroll: true });
    } else if (rewire.step !== "off") {
      event.preventDefault();
      cancelRewire();
    } else if (searchFocused || search || document.activeElement === searchRef.current) {
      event.preventDefault();
      setSearchFocused(false);
      if (search) {
        setSearch("");
        setCenter(undefined);
        setCamera(undefined);
      }
      searchRef.current?.blur();
    } else if (!skinOn && (inspector || selected)) {
      event.preventDefault();
      setSelected(undefined);
      setInspector(false);
    } else if (!skinOn && onClose) {
      event.preventDefault();
      onClose();
    }
  });
  useEffect(() => {
    const escape = (event: KeyboardEvent) => onEscape(event);
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, []);

  useLayoutEffect(() => {
    const element = stageRef.current;
    if (!element) return;
    const resize = () => setStage({ width: element.clientWidth, height: element.clientHeight });
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const data = useMemo(() => graph ? skinOn ? nameScreens(graph) : graph : emptyGraph, [graph, skinOn]);
  const index = useMemo(() => indexBlueprint(data), [data]);
  const counts = useMemo(() => summarizeHealth(data.nodes, index.issues), [data, index]);
  const controlCount = useMemo(() => data.nodes.filter((node) => node.kind === "control").length, [data]);
  const targetSourceId = pickingTarget ? rewire.source.id : undefined;
  const eligibleNodes = useMemo(() => data.nodes.filter((node) => node.kind !== "control" && node.id !== targetSourceId),
    [data, targetSourceId]);
  // Dead ends light up in place, so you still see where they sit.
  const highlightDead = skinOn && health === "dead" && !pickingTarget && !chosenTarget;
  const simple = useMemo(() => screenLinks(data), [data]);
  // The new look opens on screens alone. Code files join when asked for, searched for, or when they are all there is.
  const hasParts = simple.screens.length > 1 && data.nodes.some((node) => node.kind === "system");
  const screensOnly = skinOn && hasParts && !showParts && !showControls && (pickingTarget || ((chosenTarget || !search.trim()) && (health === "all" || health === "dead")));
  const mapEdges: readonly ScreenLink[] = screensOnly ? simple.links : data.edges;
  const map = useMemo(() => {
    const only = (nodes: readonly BlueprintNode[]) => screensOnly ? nodes.filter((node) => node.kind === "screen") : nodes;
    return pickingTarget
      ? blueprintMap(only(eligibleNodes), index, "all", "", false)
      : blueprintMap(only(data.nodes), index, chosenTarget || highlightDead ? "all" : health, chosenTarget ? "" : search, showControls);
  }, [data, eligibleNodes, index, health, search, showControls, pickingTarget, chosenTarget, highlightDead, screensOnly]);
  const allMapDeadIds = useMemo(() => {
    const dead = new Set<string>();
    for (const node of map.nodes) {
      if (nodeBadges(node, index.issues.get(node.id) ?? []).includes(healthLabels.dead)) dead.add(node.id);
    }
    return dead;
  }, [map.nodes, index.issues]);
  const allMapIssueIds = useMemo(() => {
    const withIssue = new Set<string>();
    for (const node of map.nodes) {
      const hasNodeIssue = nodeBadges(node, index.issues.get(node.id) ?? []).some((badge) => badge !== healthLabels.dead);
      const hasControlIssue = (index.controls.get(node.id) ?? []).some((ctrl) =>
        nodeBadges(ctrl, index.issues.get(ctrl.id) ?? []).length > 0);
      if (hasNodeIssue || hasControlIssue) withIssue.add(node.id);
    }
    return withIssue;
  }, [map.nodes, index.issues, index.controls]);
  const folderGroups = useMemo(() => groupNodesByFolder(map.nodes), [map.nodes]);
  const allGraphGroups = useMemo(() => groupNodesByFolder(data.nodes), [data.nodes]);
  const folderGrouped = skinOn && !pickingTarget && shouldGroupByFolder(data.nodes);
  const isFolderScopedOnly = Boolean(graph?.scopedFolder && graph.scopedLinks !== "project");
  const isFolderPickerStart = skinOn && Boolean(graph?.truncated && !graph.scopedFolder) && !showPartialMap && !pickingTarget;
  const isNarrow = stage.width <= 620;
  const prevNarrow = useRef<boolean | null>(null);
  useEffect(() => {
    if (stage.width <= 1) return;
    if (prevNarrow.current === null || prevNarrow.current !== isNarrow) {
      prevNarrow.current = isNarrow;
      setViewMode(isNarrow ? "list" : "map");
    }
  }, [stage.width, isNarrow]);
  const showListView = Boolean(graph) && skinOn && isNarrow && viewMode === "list" && !isFolderPickerStart && !pickingTarget;
  const allSwitchFolders = useMemo(() => [...new Set([
    ...rootFolders,
    ...(graph?.folders ?? []),
    ...(!graph?.scopedFolder ? allGraphGroups.map((group) => group.folder).filter((folder) => folder !== "(root)") : []),
  ])].sort(), [rootFolders, graph?.folders, graph?.scopedFolder, allGraphGroups]);
  const folderNodeCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const group of allGraphGroups) counts.set(group.folder, group.nodes.length);
    return counts;
  }, [allGraphGroups]);
  const displayNameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const node of data.nodes) {
      const label = nodeName(node);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return counts;
  }, [data.nodes]);
  const searchMatches = useMemo(() => {
    if (!search.trim()) return [];
    const matched = filterBlueprint(data.nodes, index.issues, health, search);
    const ordered = [...matched].sort((a, b) => {
      const rank = (n: BlueprintNode) => n.kind === "screen" ? 0 : n.kind === "control" ? 1 : 2;
      return rank(a) - rank(b) || nodeName(a).localeCompare(nodeName(b));
    });
    return ordered;
  }, [data.nodes, index.issues, health, search]);
  const folderScopeKey = `${projectId}::${activeFolder ?? ""}`;
  useLayoutEffect(() => {
    if (!graph || !folderGrouped || loadedScopeRef.current !== folderScopeKey || folderInitFor.current === folderScopeKey) return;
    folderInitFor.current = folderScopeKey;
    if (shouldCollapseFoldersByDefault(data.nodes, allGraphGroups.length)) {
      setOpenFolders(new Set());
    } else {
      setOpenFolders(new Set(allGraphGroups.map((group) => group.folder)));
    }
  }, [graph, folderGrouped, folderScopeKey, data.nodes, allGraphGroups]);
  const effectiveOpenFolders = useMemo(() => {
    if (!folderGrouped) return new Set<string>();
    if (search.trim()) return new Set(folderGroups.map((group) => group.folder));
    if (highlightDead) {
      const next = new Set(openFolders);
      for (const group of folderGroups) {
        if (group.nodes.some((node) => allMapDeadIds.has(node.id))) next.add(group.folder);
      }
      return next;
    }
    if (health !== "all") return new Set(folderGroups.map((group) => group.folder));
    return openFolders;
  }, [folderGrouped, search, highlightDead, health, folderGroups, openFolders, allMapDeadIds]);
  const folderLayout = useMemo(() => {
    if (!folderGrouped) return undefined;
    return layoutBlueprintFolders(folderGroups, effectiveOpenFolders, allMapDeadIds, allMapIssueIds);
  }, [folderGrouped, folderGroups, effectiveOpenFolders, allMapDeadIds, allMapIssueIds]);
  const flow = useMemo(() => {
    if (folderLayout) return folderLayout;
    if (!skinOn) return layoutBlueprint(map.nodes);
    const mappedEdges: { from: string; to: string }[] = [];
    for (const edge of mapEdges) {
      const from = map.endpoints.get(edge.from);
      const to = map.endpoints.get(edge.to);
      if (from && to) mappedEdges.push({ from, to });
    }
    return layoutBlueprintFlow(map.nodes, mappedEdges, allMapDeadIds);
  }, [folderLayout, mapEdges, allMapDeadIds, map, skinOn]);
  const layout = useMemo(() => (skinOn && !folderLayout) ? spreadBlueprintFlow(flow, stage) : { ...flow, colStep: folderLayout?.colStep }, [flow, folderLayout, skinOn, stage]);
  const edges = useMemo(() => {
    if (pickingTarget) return [];
    const allPlacements = skinOn ? [...layout.placements.values()] : undefined;
    const seenFolderPairs = new Set<string>();
    return mapEdges.flatMap((edge, ordinal) => {
      const mappedFrom = map.endpoints.get(edge.from) ?? "";
      const mappedTo = map.endpoints.get(edge.to) ?? "";
      const fromId = folderLayout?.folderEndpoint.get(mappedFrom) ?? mappedFrom;
      const toId = folderLayout?.folderEndpoint.get(mappedTo) ?? mappedTo;
      if (folderLayout && fromId === toId && (fromId.startsWith("folder:") || edge.from !== mappedFrom || edge.to !== mappedTo)) return [];
      const isFolderEdge = fromId.startsWith("folder:") || toId.startsWith("folder:");
      if (isFolderEdge) {
        const pairKey = `${fromId}\n${toId}`;
        if (seenFolderPairs.has(pairKey)) return [];
        seenFolderPairs.add(pairKey);
      }
      const fromBox = layout.placements.get(fromId) ?? (folderLayout?.folderCardBoxes.has(fromId)
        ? { ...folderLayout.folderCardBoxes.get(fromId)!, node: index.nodes.get(edge.from)! }
        : undefined);
      const toBox = layout.placements.get(toId) ?? (folderLayout?.folderCardBoxes.has(toId)
        ? { ...folderLayout.folderCardBoxes.get(toId)!, node: index.nodes.get(edge.to)! }
        : undefined);
      if (!fromBox || !toBox || (!isFolderEdge && fromBox === toBox && (edge.from !== fromBox.node.id || edge.to !== toBox.node.id))) return [];
      const path = skinOn ? orthogonalEdgePath(fromBox, toBox, ordinal, allPlacements, layout.colStep) : edgePath(fromBox, toBox, ordinal);
      return [{ edge, from: fromId, to: toId, path, isFolderEdge }];
    });
  }, [mapEdges, layout, folderLayout, map, pickingTarget, skinOn, index.nodes]);
  const screenSummary = useMemo(() => {
    const screens = data.nodes.filter((node) => node.kind === "screen");
    let deadEnds = 0;
    let toCheck = 0;
    let unsure = 0;
    for (const screen of screens) {
      const badges = nodeBadges(screen, index.issues.get(screen.id) ?? []);
      if (badges.includes(healthLabels.dead)) deadEnds++;
      else if (badges.length > 0) toCheck++;
      else if (screen.meta?.unsure) unsure++;
    }
    if (!graph) return undefined;
    if (!screens.length) return graph.scopedFolder ? `No screens found in ${graph.scopedFolder}` : "No screens found";
    // The scanner does not look for dead ends on a partial map, so neither count would be true.
    if (graph.truncated) {
      return `${graph.scopedFolder ? `${graph.scopedFolder}: ` : ""}${screens.length} ${screens.length === 1 ? "screen" : "screens"} found${toCheck ? `, ${toCheck} to check` : ""}. Whole-project check was cut short; dead ends not checked.`;
    }
    if (isFolderScopedOnly) {
      const unlinked = deadEnds;
      const working = screens.length - unlinked - toCheck - unsure;
      return `${graph.scopedFolder}: ${[
        `${unlinked} with no link in folder`,
        ...(toCheck ? [`${toCheck} to check`] : []),
        ...(unsure ? [`${unsure} couldn't tell`] : []),
        `${working} working ${working === 1 ? "screen" : "screens"}`,
      ].join(", ")}`;
    }
    const working = screens.length - deadEnds - toCheck - unsure;
    const summary = [
      `${deadEnds} ${deadEnds === 1 ? "dead end" : "dead ends"}`,
      ...(toCheck ? [`${toCheck} to check`] : []),
      ...(unsure ? [`${unsure} couldn't tell`] : []),
      `${working} working ${working === 1 ? "screen" : "screens"}`,
    ].join(", ");
    return graph.scopedFolder ? `${graph.scopedFolder}: ${summary} (whole-project links checked)` : summary;
  }, [data.nodes, graph, index, isFolderScopedOnly]);
  useLayoutEffect(() => {
    if (!skinOn || !graph || pickingTarget || loadedScopeRef.current !== folderScopeKey || autoSelectedFor.current === folderScopeKey) return;
    if (folderGrouped && effectiveOpenFolders.size === 0) {
      autoSelectedFor.current = folderScopeKey;
      return;
    }
    const savedId = restoreOnBackRef.current ? loadBlueprintSelection(projectId) : null;
    if (savedId && layout.placements.has(savedId)) {
      restoreOnBackRef.current = false;
      autoSelectedFor.current = folderScopeKey;
      pendingFrameFor.current = savedId;
      setSelected({ kind: "node", id: savedId });
      return;
    }
    restoreOnBackRef.current = false;
    const screens = [...layout.placements.values()].map((p) => p.node);
    const firstIssue = screens.find((node) => nodeBadges(node, index.issues.get(node.id) ?? []).length > 0)
      ?? screens.find((node) => index.controls.get(node.id)?.some((control) => nodeBadges(control, index.issues.get(control.id) ?? []).length > 0))
      ?? screens[0];
    if (firstIssue) {
      autoSelectedFor.current = folderScopeKey;
      pendingFrameFor.current = firstIssue.id;
      setSelected({ kind: "node", id: firstIssue.id });
    }
  }, [skinOn, graph, pickingTarget, projectId, folderScopeKey, layout, index, folderGrouped, effectiveOpenFolders.size]);
  const selectionVisible = !selected || (selected.kind === "node"
    ? (showListView ? map.nodes.some((node) => node.id === selected.id) : layout.placements.has(selected.id))
    : edges.some(({ edge }) => edge.id === selected.id));
  useLayoutEffect(() => {
    if (!pickingTarget && !selectionVisible) {
      setSelected(undefined);
      setInspector(false);
    }
  }, [pickingTarget, selectionVisible]);
  const centered = center ? layout.placements.get(center) : undefined;
  const baseView = camera ?? (skinOn ? fitViewport(stage, layout, READABLE_MIN_SCALE) : fitViewport(stage, layout, 1));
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
  const frameSelection = (id: string) => {
    if (!skinOn || stage.width <= 1 || stage.height <= 1) return;
    const target = layout.placements.get(id);
    if (!target) return;
    const neighborIds = new Set<string>();
    for (const edge of edges) {
      if (edge.from === id) neighborIds.add(edge.to);
      if (edge.to === id) neighborIds.add(edge.from);
    }
    const neighbors = [...neighborIds].flatMap((neighborId) => layout.placements.get(neighborId) ?? []);
    const next = frameSelectionViewport(view, target, neighbors, stage, layout);
    if (next.x !== view.x || next.y !== view.y || next.scale !== view.scale) {
      setCenter(undefined);
      setCamera(next);
    }
  };
  useLayoutEffect(() => {
    const id = pendingFrameFor.current;
    if (!id || !skinOn || stage.width <= 1 || stage.height <= 1 || !layout.placements.has(id)) return;
    pendingFrameFor.current = undefined;
    frameSelection(id);
  });
  const zoom = (factor: number) => moveCamera(zoomViewport(view, factor, { x: stage.width / 2, y: stage.height / 2 }, stage, layout));
  const closeInspector = () => {
    setSelected(undefined);
    if (skinOn) saveBlueprintSelection(projectId, null);
    setInspector(false);
  };
  const select = (selection: Selection, frame = true) => {
    setSelected(selection);
    if (skinOn) {
      if (selection.kind === "node") {
        saveBlueprintSelection(projectId, selection.id);
        if (frame) frameSelection(selection.id);
      } else {
        saveBlueprintSelection(projectId, null);
      }
    }
    setInspector(true);
  };
  function jumpToNode(id: string) {
    const node = index.nodes.get(id);
    if (node && !layout.placements.has(id)) {
      if (!filterBlueprint([node], index.issues, health, "").length) setHealth("all");
      if (!filterBlueprint([node], index.issues, "all", search).length) setSearch("");
      if (node.kind === "control") setShowControls(true);
      else if (node.kind === "system") setShowParts(true);
      if (folderGrouped) {
        const targetFolder = nodeFolder(node.file);
        setOpenFolders((prev) => {
          const next = new Set(prev);
          next.add(targetFolder);
          return next;
        });
      }
    }
    setCamera(view);
    setCenter(id);
    select({ kind: "node", id }, false);
  }
  function toggleFolder(folder: string) {
    setOpenFolders((prev) => {
      const next = new Set(prev);
      if (next.has(folder)) next.delete(folder);
      else next.add(folder);
      return next;
    });
    moveCamera();
  }
  function scanFolder(folder?: string) {
    changeRewire({ type: "cancel" });
    setNote("");
    setTargetSearch("");
    setSearch("");
    setSearchFocused(false);
    setFolderFilter("");
    setFolderMenuOpen(false);
    setShowPartialMap(false);
    setHealth("all");
    setSelected(undefined);
    setHovered(undefined);
    setCenter(undefined);
    setCamera(undefined);
    setError("");
    setBusy(true);
    setActiveFolder(folder);
    setAttempt(0);
    autoSelectedFor.current = undefined;
    pendingFrameFor.current = undefined;
  }
  const selectedNode = selected?.kind === "node" ? index.nodes.get(selected.id) : undefined;
  const selectedEdge = selected?.kind === "edge" ? edges.find(({ edge }) => edge.id === selected.id)?.edge : undefined;
  const resolveNodeOpen = (node: BlueprintNode) =>
    resolveOpenScreen({ projectId, node, stations, wireframeScreens, wireframeLoading: wfLoading });
  const selectedOpen = skinOn && selectedNode?.kind === "screen" ? resolveNodeOpen(selectedNode) : undefined;
  function openScreenTarget(node: BlueprintNode, target: BlueprintOpenTarget) {
    saveBlueprintSelection(projectId, node.id);
    setSelected({ kind: "node", id: node.id });
    if (target.kind === "file") {
      previewAbort.current?.abort();
      const abort = new AbortController();
      previewAbort.current = abort;
      setFilePreview({ path: target.path, line: target.line, label: target.label, loading: true, text: "", mime: inferMimeType(target.path), size: 0, error: "" });
      const activeCwd = cwd.current;
      if (!activeCwd) {
        setFilePreview((prev) => prev ? { ...prev, loading: false, error: "No project folder is configured." } : null);
        return;
      }
      if (DEMO) {
        setFilePreview((prev) => prev ? { ...prev, loading: false, text: `// ${target.path}\n// Demo mode — live file preview unavailable.\n` } : null);
        return;
      }
      vsReadFile(activeCwd, target.path, MAX_SOURCE_PREVIEW_BYTES, abort.signal)
        .then((res) => {
          if (abort.signal.aborted) return;
          if (res.bytes.length > MAX_SOURCE_PREVIEW_BYTES) {
            setFilePreview((prev) => prev ? { ...prev, loading: false, error: "File is too large to preview." } : null);
            return;
          }
          if (isBinaryPreviewBytes(res.bytes)) {
            setFilePreview((prev) => prev ? { ...prev, loading: false, error: "Binary file — preview not available." } : null);
            return;
          }
          const text = new TextDecoder("utf-8").decode(res.bytes).replace(/\x1b\[[0-9;]*[mGKHF]/g, "");
          setFilePreview((prev) => prev ? { ...prev, loading: false, text, mime: inferMimeType(target.path, res.mime), size: res.size ?? res.bytes.length } : null);
        })
        .catch((cause) => {
          if (abort.signal.aborted) return;
          setFilePreview((prev) => prev ? { ...prev, loading: false, error: cause instanceof Error ? cause.message : String(cause) } : null);
        });
      return;
    }
    const pushUrl = (viewName?: "decisions" | "home" | "return", agent?: string) => {
      const params = new URLSearchParams(location.search);
      for (const key of ["bp", "team", "agent", "view", "room", "decisionProject", "slot", "lane", "role", "tab"]) {
        params.delete(key);
      }
      if (viewName) {
        params.set("view", viewName);
      } else if (agent) {
        params.set("team", projectId);
        params.set("agent", agent);
      }
      const query = params.toString();
      navigateFromPhoneLayersToUrl(`${location.pathname}${query ? `?${query}` : ""}${location.hash}`);
    };
    if (!inMockFrame) {
      if (target.kind === "station") pushUrl(undefined, `station:${target.stationId}`);
      else if (target.kind === "wireframe") pushUrl(undefined, `wireframe:${target.screenId}`);
      else if (target.kind === "decide") pushUrl("decisions");
      else pushUrl(target.kind);
      return;
    }
    if (target.kind === "station") {
      // Same request the station tabs listen for (SHELL_OPEN_STATION_EVENT in ShellV2StationStrip).
      window.dispatchEvent(new CustomEvent("vs:shell-open-station", { detail: { stationId: target.stationId } }));
    } else if (target.kind === "wireframe") {
      openAgent(`wireframe:${target.screenId}`);
    } else if (target.kind === "decide") {
      openDecideAt();
    } else {
      pushUrl(target.kind);
    }
  }
  function actionsFor(node?: BlueprintNode, edge?: BlueprintEdge): RewireAction[] {
    if (edge) return skinOn ? ["redirect", "change"] : ["redirect"];
    if (!node) return [];
    const badges = nodeBadges(node, index.issues.get(node.id) ?? []);
    const actions: RewireAction[] = [];
    if (badges.includes(healthLabels.unwired) || (badges.includes(healthLabels.dead) && !isFolderScopedOnly)) actions.push("wire");
    if (badges.includes(healthLabels.dead) && !isFolderScopedOnly) actions.push("remove-dead");
    if (badges.includes(healthLabels.duplicate)) actions.push("merge-duplicate");
    if (skinOn) actions.push("change");
    return actions;
  }
  const draft = rewire.step === "compose" || rewire.step === "target" ? rewire : undefined;
  const sourceId = draft?.source.id;
  function startRewire(action: RewireAction, node?: BlueprintNode, edge?: BlueprintEdge) {
    const source = node ?? (edge && {
      ...edge, label: [edge.from, edge.to].map((id) => {
        const end = index.nodes.get(id);
        return end ? skinOn ? nodeName(end) : end.label : id;
      }).join(" → "),
    });
    if (!source) return;
    const related = [...new Set((index.issues.get(source.id) ?? []).flatMap((issue) => issue.relatedNodeIds ?? []))]
      .flatMap((id) => index.nodes.get(id) ?? []);
    setNote("");
    if (needsRewireTarget(action)) moveCamera();
    setTargetSearch("");
    changeRewire({ type: "start", action, source, related });
  }
  function chooseTarget(target: BlueprintNode) {
    setTargetSearch("");
    changeRewire({ type: "choose-target", target });
  }
  function activate(selection: Selection, keyboard: boolean, node?: BlueprintNode, edge?: BlueprintEdge) {
    if (rewire.step === "compose") return;
    if (rewire.step === "target") {
      if (node) chooseTarget(node);
      return;
    }
    if (keyboard) focusInspector.current = true;
    select(selection);
    if (rewire.step === "source") {
      const rolledUpUnwired = !skinOn && !showControls && node?.kind === "screen" &&
        index.controls.get(node.id)?.some((control) => actionsFor(control).includes("wire"));
      if (rolledUpUnwired) {
        setSourceFeedback("Choose an unwired control in the inspector.");
        focusInspector.current = true;
        return;
      }
      const [action] = actionsFor(node, edge);
      if (action) startRewire(action, node, edge);
      else setSourceFeedback(`${node?.label ?? "Selection"} has no available rewire actions.`);
    }
  }
  function refresh() {
    changeRewire({ type: "cancel" });
    setNote("");
    setTargetSearch("");
    setError("");
    if (graph && !isFolderPickerStart) setShowPartialMap(true);
    setBusy(true);
    setAttempt((previous) => previous + 1);
  }
  const selectedNodeActions = actionsFor(selectedNode, selectedEdge);
  const selectedUnwiredControl = selectedNode && !selectedNodeActions.length
    ? (index.controls.get(selectedNode.id) ?? []).find((ctrl) =>
        nodeBadges(ctrl, index.issues.get(ctrl.id) ?? []).includes(healthLabels.unwired))
    : undefined;
  const canChangeSelected = selectedNodeActions.length > 0 || Boolean(selectedUnwiredControl);
  function handleChangeThis() {
    if (selectedNodeActions.length > 0) {
      startRewire(selectedNodeActions[0], selectedNode, selectedEdge);
    } else if (selectedUnwiredControl) {
      startRewire("wire", selectedUnwiredControl);
    }
  }
  const filterMatchedNothing = data.nodes.length > 0 && map.nodes.length === 0
    && (health !== "all" || Boolean(search.trim()));
  const hideEmptyPhoneInspector = skinOn && isNarrow && !selectedNode && !selectedEdge && !draft
    && (!graph || isFolderPickerStart || (folderGrouped && effectiveOpenFolders.size === 0 && !filterMatchedNothing));
  const deadCount = counts.dead;
  const active = hovered ?? (selectionVisible ? selected : undefined);
  const activeHasEdge = active && edges.some(({ edge, from, to }) => active.id === edge.id || [from, to, edge.from, edge.to].includes(active.id));
  const edgeState = (edge: BlueprintEdge, from: string, to: string) => {
    if (highlightDead && !hovered) return "dim";
    if (!active || (skinOn && !activeHasEdge)) return "idle";
    const matches = active.kind === "edge" ? active.id === edge.id
      : [from, to, edge.from, edge.to].includes(active.id);
    return matches ? "active" : "dim";
  };
  function startPan(event: PointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || drag.current || (event.target as Element).closest("button, [role=button], .bp-empty-state")) return;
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

  const hasSearch = Boolean(search.trim());
  const hasHealthFilter = health !== "all";
  const healthFilterName = health === "dead" && isFolderScopedOnly ? "No link in folder"
    : skinOn ? plainHealth[health] : healthLabels[health];
  const emptyState = (() => {
    if (!graph || isFolderPickerStart || (showListView ? map.nodes.length > 0 : layout.placements.size > 0 || folderLayout?.folderBoxes.length)) return null;

    let title: string;
    let description: string;
    let action: { label: string; run: () => void; disabled?: boolean } | undefined;
    if (!data.nodes.length) {
      title = graph.scopedFolder ? "No items in this folder" : graph.truncated ? "No items in this partial scan" : "No map yet";
      description = graph.scopedFolder || graph.truncated ? "Blueprint found no screens, buttons, or code files in this scan."
        : graph.adapters?.length === 0 ? "Blueprint reads React apps and Godot games. This scan found neither."
        : "Blueprint scanned this project's code and found nothing to map.";
      action = { label: skinOn ? "Rebuild map" : "Refresh", run: refresh, disabled: busy };
    } else if (pickingTarget) {
      title = "No targets available";
      description = "Blueprint found no other screens or systems to connect.";
    } else if (!hasSearch && !hasHealthFilter && !showControls && controlCount) {
      title = skinOn ? "This map only has buttons" : "This map only has controls";
      description = skinOn ? "Show buttons to see them on the map." : "Show controls to see them on the map.";
      action = { label: skinOn ? "Show buttons" : "Show controls", run: () => {
        setShowControls(true);
        setHovered(undefined);
        moveCamera();
        focusStage();
      } };
    } else {
      title = "No matches";
      description = hasSearch && hasHealthFilter ? `Nothing matches your search with the ${healthFilterName} filter active.`
        : hasSearch ? "Nothing matches your search."
        : `Nothing matches the ${healthFilterName} filter.`;
      action = { label: hasSearch && hasHealthFilter ? "Clear search and filters" : hasSearch ? "Clear search" : "Show everything", run: () => {
        setSearch("");
        setSearchFocused(false);
        setHealth("all");
        setHovered(undefined);
        moveCamera();
        focusStage();
      } };
    }
    return (
      <div className="bp-empty-state">
        <div role="status">
          <h2>{title}</h2>
          <p>{description}</p>
        </div>
        {action && <button type="button" disabled={action.disabled} onClick={action.run}>{action.label}</button>}
      </div>
    );
  })();

  const ownsEscape = (rewire.step !== "off" || toolsOpen || folderMenuOpen || searchFocused || Boolean(search) || Boolean(filePreview)) || undefined;
  // The station frame moves this toolbar outside .bp-root, so it needs its own Esc marker.
  const mockToolbar = skinOn ? (
    <div className="bp-toolbar bp-mock-toolbar" data-owns-escape={ownsEscape}>
      <button type="button" className="mock-t" disabled={pickingTarget || (graph?.truncated && health !== "dead")} aria-pressed={health === "dead"}
        title={graph?.truncated ? "Dead ends are only checked when the whole project can be read." : isFolderScopedOnly ? "Only checks links inside this folder." : undefined}
        onClick={() => { setHealth(health === "dead" ? "all" : "dead"); setSearch(""); setSearchFocused(false); setHovered(undefined); moveCamera(); }}>
        {health === "dead" ? "Show everything" : isFolderScopedOnly ? "No link in folder" : "Show dead ends"}
      </button>
      {isNarrow && !isFolderPickerStart && !pickingTarget && (
        <div className="bp-view-toggle" role="group" aria-label="View mode">
          <button type="button" className="mock-t" aria-pressed={viewMode === "list"} onClick={() => setViewMode("list")}>List</button>
          <button type="button" className="mock-t" aria-pressed={viewMode === "map"} onClick={() => setViewMode("map")}>Map</button>
        </div>
      )}
      <div className="bp-search-wrap" ref={searchWrapRef}>
        <input ref={searchRef} disabled={pickingTarget} type="search" aria-label="Search Blueprint" placeholder="Search screens, buttons, code" value={search}
          onFocus={() => setSearchFocused(true)}
          onChange={(event) => { setSearch(event.target.value); setSearchFocused(true); setHovered(undefined); moveCamera(); }}
          onKeyDown={(event) => {
            if (event.key === "Enter" && searchMatches.length > 0) {
              event.preventDefault();
              setSearchFocused(false);
              if (isFolderPickerStart) setShowPartialMap(true);
              jumpToNode(searchMatches[0].id);
            }
          }} />
        {searchFocused && hasSearch && (searchMatches.length > 0 || !emptyState || !data.nodes.length) && (
          <div className="bp-search-results" role="listbox" aria-label="Search results">
            {searchMatches.length === 0 ? (
              <p className="bp-search-empty">No matches for “{search.trim()}”.</p>
            ) : (
              <>
                {searchMatches.slice(0, 12).map((match) => {
                  const label = nodeName(match);
                  const folder = folderDisplayName(nodeFolder(match.file));
                  return (
                    <button key={match.id} type="button" role="option" aria-selected={selected?.kind === "node" && selected.id === match.id}
                      className="bp-search-result"
                      onClick={() => {
                        setSearchFocused(false);
                        if (isFolderPickerStart) setShowPartialMap(true);
                        jumpToNode(match.id);
                      }}>
                      <strong>{label}</strong>
                      <span className="bp-search-folder">
                        {folder}{displayNameCounts.get(label)! > 1 ? ` · ${match.file}` : ""}
                      </span>
                    </button>
                  );
                })}
                {searchMatches.length > 12 && (
                  <p className="bp-search-empty">{searchMatches.length - 12} more matches — type more to narrow.</p>
                )}
              </>
            )}
          </div>
        )}
      </div>
      <button type="button" className="mock-t" onClick={() => moveCamera(fitViewport(stage, layout))}>Fit</button>
      <button type="button" className="mock-t" aria-busy={busy} disabled={busy} onClick={refresh}>Rebuild map</button>
      <details className="bp-mock-tools" open={toolsOpen} onToggle={(event) => setToolsOpen(event.currentTarget.open)}>
        <summary className="mock-t" ref={filtersSummaryRef}>Filters{health !== "all" ? " (1)" : ""} ▾</summary>
        <div className="bp-mock-tools-menu" tabIndex={-1} role="group" aria-label="Blueprint filters and tools">
          <div className="bp-tools" role="group" aria-label="Health filters">
            {filters.map((filter) => (
              <button key={filter} type="button" disabled={pickingTarget} aria-pressed={health === filter} onClick={() => {
                setHealth(filter);
                setHovered(undefined);
                moveCamera();
              }}>{filter === "dead" && isFolderScopedOnly ? "No link in folder" : plainHealth[filter]}{filter !== "all" && !(filter === "dead" && graph?.truncated) && <span>{counts[filter]}</span>}</button>
            ))}
          </div>
          <div className="bp-tools">
            {hasParts && <button type="button" aria-pressed={showParts} disabled={pickingTarget}
              onClick={() => { setShowParts(!showParts); setHovered(undefined); moveCamera(); }}>Show code files</button>}
            <button className="bp-controls" type="button" aria-pressed={showControls} disabled={pickingTarget || !controlCount}
              onClick={() => { setShowControls(!showControls); setHovered(undefined); moveCamera(); }}>
              Show buttons
            </button>
            {folderGrouped && (
              <>
                <button type="button" onClick={() => { setOpenFolders(new Set(allGraphGroups.map((group) => group.folder))); moveCamera(); }}>Open all folders</button>
                <button type="button" onClick={() => { setOpenFolders(new Set()); moveCamera(); }}>Close all folders</button>
              </>
            )}
            <div className="bp-tools bp-zoom" role="group" aria-label="Canvas zoom">
              <button type="button" aria-label="Zoom out" onClick={() => zoom(1 / 1.25)}>−</button>
              <output aria-label="Zoom level">{Math.round(view.scale * 100)}%</output>
              <button type="button" aria-label="Zoom in" onClick={() => zoom(1.25)}>+</button>
            </div>
            <button type="button" ref={rewireToggle} aria-pressed={rewire.step !== "off"} disabled={!graph}
              onClick={() => {
                setToolsOpen(false);
                if (rewire.step === "off") {
                  focusStage();
                  setSourceFeedback("");
                  setHovered(undefined);
                  moveCamera();
                  changeRewire({ type: "toggle" });
                } else cancelRewire();
              }}>Rewire</button>
          </div>
        </div>
      </details>
      <span className="bp-mock-map-note">
        {busy ? (graph ? "Refreshing map…" : "Loading map…") : !graph ? "No map" : graph.scopedFolder ? `Folder: ${graph.scopedFolder}` : graph.truncated ? `Partial map of ${name}` : data.nodes.length ? `Live map of ${name}` : null}
      </span>
    </div>
  ) : null;

  return (
    <main className="bp-root" data-testid="blueprint-view"
      data-owns-escape={ownsEscape}>
      {!(skinOn && inMockFrame) && (
        <header className="bp-header">
          {onClose && <button type="button" onClick={onClose}>← Back</button>}
          <h1><span>Blueprint</span> · {name}</h1>
          <ProjectTabs projectId={projectId} name={name} active="blueprint" storybookPresent={storybookPresent} />
        </header>
      )}
      {skinOn ? (
        inMockFrame ? <StationSubbar>{mockToolbar}</StationSubbar> : mockToolbar
      ) : (
        <div className="bp-toolbar">
          <div className="bp-tools" role="group" aria-label="Health filters">
            {filters.map((filter) => (
              <button key={filter} type="button" disabled={pickingTarget} aria-pressed={health === filter} onClick={() => {
                setHealth(filter);
                setHovered(undefined);
                moveCamera();
              }}>{healthLabels[filter]} <span>{counts[filter]}</span></button>
            ))}
          </div>
          <input ref={searchRef} disabled={pickingTarget} type="search" aria-label="Search Blueprint" placeholder="Search nodes" value={search}
            onChange={(event) => { setSearch(event.target.value); setHovered(undefined); moveCamera(); }} />
          <button className="bp-controls" type="button" aria-pressed={showControls} disabled={pickingTarget || !controlCount}
            onClick={() => { setShowControls(!showControls); setHovered(undefined); moveCamera(); }}>
            {showControls ? `Controls (${controlCount})` : "Show controls"}
          </button>
          <div className="bp-tools bp-zoom" role="group" aria-label="Canvas zoom">
            <button type="button" aria-label="Zoom out" onClick={() => zoom(1 / 1.25)}>−</button>
            <output aria-label="Zoom level">{Math.round(view.scale * 100)}%</output>
            <button type="button" aria-label="Zoom in" onClick={() => zoom(1.25)}>+</button>
            <button type="button" onClick={() => moveCamera(fitViewport(stage, layout))}>Fit</button>
          </div>
          <button type="button" ref={rewireToggle} aria-pressed={rewire.step !== "off"} disabled={!graph}
            onClick={() => {
              if (rewire.step === "off") {
                setSourceFeedback("");
                setHovered(undefined);
                moveCamera();
                changeRewire({ type: "toggle" });
              } else cancelRewire();
            }}>Rewire</button>
          <button type="button" aria-busy={busy} disabled={busy} onClick={refresh}>Refresh</button>
          <button type="button" aria-expanded={inspector} aria-controls={inspector ? "bp-inspector" : undefined}
            onClick={() => inspector ? closeInspector() : setInspector(true)}>Inspector</button>
        </div>
      )}
      {error && <p className="bp-notice" role="alert">{skinOn && graph ? "Couldn’t rebuild the map, so this is the last one." : "Couldn’t load Blueprint."} {error}
        {skinOn && <>{" "}<button type="button" disabled={busy} onClick={refresh}>Try again</button></>}
      </p>}
      {skinOn && (graph?.truncated || graph?.scopedFolder) && !isFolderPickerStart && (() => {
        const otherFolders = allSwitchFolders.filter((folder) => folder !== graph.scopedFolder);
        const chipLimit = isNarrow ? 0 : 4;
        const visibleChips = otherFolders.slice(0, chipLimit);
        const moreCount = Math.max(0, otherFolders.length - visibleChips.length);
        const needle = folderFilter.trim().toLowerCase();
        const filteredFolders = needle ? allSwitchFolders.filter((folder) => folder.toLowerCase().includes(needle)) : allSwitchFolders;
        return (
          <div className="bp-notice bp-folder-bar" role="status" title={graph.truncationReasons?.join(" ")} ref={folderMenuRef}>
            <div className="bp-folder-bar-top">
              <span className="bp-folder-bar-msg">
                {graph.scopedFolder
                  ? graph.truncated
                    ? `Folder ${graph.scopedFolder} is still too big. Whole-project check was cut short — pick a smaller folder.`
                    : graph.scopedLinks === "project"
                      ? `Showing ${graph.scopedFolder}. Whole-project links checked.`
                      : `Showing ${graph.scopedFolder}. Links from other folders were not checked.`
                  : "Partial map — pick a folder to check its screens."}
              </span>
              <div className="bp-folder-chips" role="group" aria-label="Scan one folder">
                {graph.scopedFolder ? (
                  <button type="button" className="bp-folder-chip bp-folder-chip-reset" disabled={busy} onClick={() => scanFolder(undefined)}>Whole project</button>
                ) : (
                  <button type="button" className="bp-folder-chip bp-folder-chip-reset" disabled={busy} onClick={() => setShowPartialMap(false)}>Folder picker</button>
                )}
                {visibleChips.map((folder) => (
                  <button key={folder} type="button" className="bp-folder-chip" disabled={busy} onClick={() => scanFolder(folder)}>{folder}</button>
                ))}
                {moreCount > 0 && (
                  <button type="button" className="bp-folder-chip bp-folder-more-btn" aria-expanded={folderMenuOpen}
                    disabled={busy} onClick={() => setFolderMenuOpen((open) => !open)}>
                    {moreCount} more…
                  </button>
                )}
              </div>
            </div>
            {folderMenuOpen && (
              <div className="bp-folder-menu" role="group" aria-label="All folders">
                <input type="search" className="bp-folder-filter" aria-label="Filter folders" placeholder="Filter folders…"
                  value={folderFilter} onChange={(event) => setFolderFilter(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && filteredFolders.length > 0) {
                      event.preventDefault();
                      scanFolder(filteredFolders[0]);
                    }
                  }} />
                <div className="bp-folder-menu-grid">
                  {filteredFolders.map((folder) => {
                    const count = folderNodeCounts.get(folder);
                    const active = folder === graph.scopedFolder;
                    return (
                      <button key={folder} type="button" className="bp-folder-chip" aria-pressed={active || undefined}
                        disabled={busy || active} onClick={() => scanFolder(folder)}>
                        {folder}{count ? ` (${count})` : ""}
                      </button>
                    );
                  })}
                  {!filteredFolders.length && <span className="bp-search-empty">No folders match “{folderFilter.trim()}”.</span>}
                </div>
              </div>
            )}
          </div>
        );
      })()}
      {highlightDead && graph && !graph.truncated && !deadCount && <p className="bp-notice" role="status">No dead ends found.</p>}
      {!skinOn && graph?.truncated && <p className="bp-notice" role="status">Scan limit reached. This map shows partial results.
        {!!graph.truncationReasons?.length && ` ${graph.truncationReasons.join(" · ")}`}
      </p>}
      {busy && <p className="bp-notice" role="status">{graph ? "Refreshing Blueprint…" : "Loading Blueprint…"}</p>}
      {rewire.step === "source" && <p className="bp-notice" role="status">
        {sourceFeedback || (skinOn ? "Click the screen or line you want to change." : "Click an unwired control, dead screen, duplicate, or connection.")}
      </p>}
      {rewire.step === "target" && <section className="bp-notice bp-rewire-notice" aria-label="Rewire target picker">
        <p role="status">{skinOn ? <>Where should <strong>{nodeName(rewire.source)}</strong> lead? Click a screen on the map or pick one here.</>
          : <><strong>{rewire.source.label}</strong> selected. Click a target screen or system…</>}</p>
        {skinOn && <div className="bp-tools">
          {actionsFor(index.nodes.get(rewire.source.id), mapEdges.find(({ id }) => id === rewire.source.id)).filter((action) => !needsRewireTarget(action)).map((action) => (
            <button key={action} type="button" onClick={() => changeRewire({ type: "change-action", action })}>{plainRewireActions[action]}</button>
          ))}
          <button type="button" onClick={cancelRewire}>Cancel</button>
        </div>}
        <input ref={targetSearchRef} type="search" aria-label="Search targets" placeholder="Search targets" value={targetSearch}
          onChange={(event) => setTargetSearch(event.target.value)} />
        <ul aria-label="Eligible targets">
          {filterBlueprint(screensOnly && !targetSearch.trim() ? eligibleNodes.filter(({ kind }) => kind === "screen") : eligibleNodes, index.issues, "all", targetSearch).map((node) => <li key={node.id}>
            <button type="button" onClick={() => chooseTarget(node)}>
              {skinOn ? <>{nodeName(node)}{node.kind === "system" && <span> · code file</span>}</>
                : <>{node.label} <span>· {node.kind} · {node.route ?? locationLabel(node)}</span></>}
            </button>
          </li>)}
        </ul>
      </section>}
      <div className={`bp-layout${skinOn ? " bp-mock-layout" : ""}`}>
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
          {isFolderPickerStart ? (() => {
            const needle = folderFilter.trim().toLowerCase();
            const filtered = needle ? allSwitchFolders.filter((folder) => folder.toLowerCase().includes(needle)) : allSwitchFolders;
            return (
              <section className="bp-folder-picker" aria-label="Pick a folder">
                <div className="bp-folder-picker-head">
                  <div>
                    <h2>Pick a folder to inspect</h2>
                    <p>This project is too big to check in full. Pick a folder to scan its screens and links.</p>
                  </div>
                  <button type="button" className="bp-mock-btn" onClick={() => setShowPartialMap(true)}>Show partial map</button>
                </div>
                {allSwitchFolders.length > 6 && (
                  <input type="search" className="bp-folder-filter" aria-label="Filter folders" placeholder="Filter folders…"
                    value={folderFilter} onChange={(event) => setFolderFilter(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && filtered.length > 0) {
                        event.preventDefault();
                        scanFolder(filtered[0]);
                      }
                    }} />
                )}
                <ul className="bp-folder-picker-grid">
                  {filtered.map((folder) => {
                    const count = folderNodeCounts.get(folder);
                    return (
                      <li key={folder}>
                        <button type="button" className="bp-folder-picker-item"
                          disabled={busy} onClick={() => scanFolder(folder)}>
                          <strong>{folder}</strong>
                          <span className="bp-folder-meta">{count ? `${count} ${count === 1 ? "item" : "items"} seen` : "Scan folder"}</span>
                        </button>
                      </li>
                    );
                  })}
                  {!filtered.length && <li className="bp-folder-picker-empty"><p className="bp-empty">No folders match “{folderFilter.trim()}”.</p></li>}
                </ul>
              </section>
            );
          })() : showListView && graph ? (
            <section className="bp-list-view" aria-label="Blueprint list view">
              {emptyState ?? folderGroups.map((group) => (
                <div key={group.folder} className="bp-list-group">
                  <div className="bp-list-group-head">
                    <strong>{folderDisplayName(group.folder)}</strong>
                    <span className="bp-folder-meta">{group.nodes.length} {group.nodes.length === 1 ? "item" : "items"}</span>
                  </div>
                  <ul className="bp-list-items">
                    {group.nodes.map((node) => {
                      const badges = nodeBadges(node, index.issues.get(node.id) ?? []);
                      const isDead = badges.includes(healthLabels.dead);
                      const statusLabel = isDead
                        ? (isFolderScopedOnly ? "No link in folder" : "Dead end")
                        : badges.includes(healthLabels.duplicate) ? "Duplicate"
                        : badges.includes(healthLabels.unwired) ? "To check"
                        : node.meta?.unsure ? "Couldn't tell" : "Working";
                      const statusKind = isDead ? (isFolderScopedOnly ? "muted" : "dead")
                        : badges.includes(healthLabels.duplicate) ? "dead"
                        : badges.includes(healthLabels.unwired) || node.meta?.unsure ? "warn" : "ok";
                      return (
                        <li key={node.id}>
                          <button type="button" className="bp-list-item" aria-pressed={selected?.kind === "node" && selected.id === node.id}
                            data-bp-health={statusKind}
                            onClick={() => select({ kind: "node", id: node.id })}>
                            <span className="bp-list-item-main">
                              <strong>{nodeName(node)}</strong>
                              {displayNameCounts.get(nodeName(node))! > 1 && <span className="bp-list-item-sub">{node.file}</span>}
                            </span>
                            <span className="bp-list-status" data-kind={statusKind}>{statusLabel}</span>
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              ))}
            </section>
          ) : <>
          {emptyState}
          <div className="bp-map" style={{
            width: layout.width, height: layout.height,
            transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
          }}>
            {folderLayout?.folderBoxes.map((box: FolderBox) => {
              const folderHealth = box.deadCount > 0 ? "dead" : box.issueCount > 0 ? "issue" : "ok";
              const display = folderDisplayName(box.folder);
              const metaParts = [
                `${box.count} ${box.count === 1 ? "item" : "items"}`,
                ...(box.deadCount ? [`${box.deadCount} dead`] : []),
                ...(box.issueCount ? [`${box.issueCount} to check`] : []),
              ];
              if (box.open) {
                return (
                  <div key={`frame:${box.folder}`} className="bp-folder-group" data-bp-health={folderHealth}
                    data-folder={box.folder}
                    style={{ left: box.x, top: box.y, width: box.width, height: box.height }}>
                    <div className="bp-folder-header">
                      <button type="button" className="bp-folder-toggle" aria-expanded="true" onClick={() => toggleFolder(box.folder)}>
                        <span aria-hidden="true">▾</span> <strong>{display}</strong> <span className="bp-folder-meta">{metaParts.join(" · ")}</span>
                      </button>
                      {(graph?.truncated || graph?.scopedFolder) && box.folder !== "(root)" && box.folder !== graph?.scopedFolder && (
                        <button type="button" className="bp-folder-scan-btn" disabled={busy} onClick={() => scanFolder(box.folder)}>Scan folder</button>
                      )}
                    </div>
                  </div>
                );
              }
              return (
                <button key={`card:${box.folder}`} type="button" className="bp-folder-card" data-bp-health={folderHealth}
                  data-folder={box.folder}
                  aria-expanded="false"
                  style={{ left: box.x, top: box.y, width: box.width, height: box.height }}
                  onClick={() => toggleFolder(box.folder)}>
                  <strong title={display}>▸ {display}</strong>
                  <span className="bp-folder-meta">{metaParts.join(" · ")}</span>
                </button>
              );
            })}
            {layout.groups.map(({ kind, x }) => (
              <span key={kind} className={`bp-layer${skinOn && layout.groups.length === 1 ? " bp-mock-layer-hidden" : ""}`} style={{ left: x }}>{layers[kind]}</span>
            ))}
            {[...layout.placements.values()].map(({ node, x, y, width, height }) => {
              const controls = index.controls.get(node.id) ?? [];
              const badges = nodeBadges(node, index.issues.get(node.id) ?? []);
              const unwired = controls.filter((control) => nodeBadges(control, index.issues.get(control.id) ?? []).includes(healthLabels.unwired)).length;
              const isDead = badges.includes(healthLabels.dead);
              const bpHealth = badges.includes(healthLabels.duplicate) || (isDead && !isFolderScopedOnly)
                ? "dead"
                : isDead && isFolderScopedOnly
                  ? "folder-unlinked"
                  : badges.includes(healthLabels.unwired) || unwired > 0
                    ? "issue"
                    : node.meta?.unsure ? "unsure" : "ok";
              const labelText = skinOn ? nodeName(node) : node.label;
              const showFolderSub = skinOn && (displayNameCounts.get(labelText) ?? 0) > 1;
              return (
                <button key={node.id} type="button" className="bp-node" aria-pressed={selected?.kind === "node" && selected.id === node.id}
                  data-bp-health={bpHealth}
                  data-dim={highlightDead && !badges.includes(healthLabels.dead) || undefined}
                  data-rewire-source={sourceId === node.id || undefined}
                  data-rewire-target={chosenTarget === node.id || undefined}
                  aria-disabled={composing || undefined} tabIndex={composing ? -1 : undefined}
                  style={{ left: x, top: y, width, height }} onClick={(event) => {
                    if (composing) return;
                    activate({ kind: "node", id: node.id }, event.detail === 0, node);
                    const left = view.x + x * view.scale;
                    const top = view.y + y * view.scale;
                    const inView = left >= 0 && top >= 0 && left + width * view.scale <= stage.width && top + height * view.scale <= stage.height;
                    if (!pickingTarget && !(skinOn && inView)) {
                      setCamera(view);
                      setCenter(node.id);
                    }
                  }}
                  onDoubleClick={() => {
                    if (!skinOn || rewire.step !== "off" || composing || node.kind !== "screen") return;
                    const resolved = resolveNodeOpen(node);
                    if (resolved.ok) openScreenTarget(node, resolved.target);
                  }}
                  onKeyDown={(event) => {
                    if (!skinOn || event.key !== "Enter" || event.nativeEvent.isComposing || rewire.step !== "off" || composing || node.kind !== "screen") return;
                    event.preventDefault();
                    select({ kind: "node", id: node.id });
                    const resolved = resolveNodeOpen(node);
                    if (resolved.ok) openScreenTarget(node, resolved.target);
                    else focusInspector.current = true;
                  }}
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
                  <strong title={node.label}>{labelText}</strong>
                  {showFolderSub && <span className="bp-node-folder">{folderDisplayName(nodeFolder(node.file))}</span>}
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
              {edges.map(({ edge, from, to, path, isFolderEdge }) => isFolderEdge ? (
                <g key={`folder-edge:${from}:${to}`} className="bp-edge-target bp-folder-edge" data-state={edgeState(edge, from, to)} aria-hidden="true">
                  <path className="bp-edge" d={path} markerEnd={skinOn ? undefined : "url(#bp-arrow)"} />
                </g>
              ) : (
                <g key={edge.id} className="bp-edge-target" role="button" tabIndex={composing ? -1 : 0}
                  aria-label={skinOn ? `${nodeName(index.nodes.get(edge.from)!)} leads to ${nodeName(index.nodes.get(edge.to)!)}` : `${edge.kind}: ${index.nodes.get(edge.from)?.label} to ${index.nodes.get(edge.to)?.label}`}
                  aria-pressed={selected?.kind === "edge" && selected.id === edge.id}
                  aria-disabled={composing || undefined}
                  data-state={edgeState(edge, from, to)}
                  data-rewire-source={sourceId === edge.id || undefined}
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
                  onClick={() => {
                    if (composing) return;
                    activate({ kind: "edge", id: edge.id }, false, undefined, edge);
                  }}
                  onKeyDown={(event) => {
                    if (composing || event.nativeEvent.isComposing) return;
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    activate({ kind: "edge", id: edge.id }, true, undefined, edge);
                  }}>
                  <path d={path} fill="none" stroke="transparent" strokeWidth={14} pointerEvents="stroke" />
                  <path className="bp-edge" d={path} markerEnd={skinOn ? undefined : "url(#bp-arrow)"} />
                </g>
              ))}
            </svg>
          </div>
          </>}
        </div>
        {!pickingTarget && !hideEmptyPhoneInspector && (skinOn || draft || (inspector && selectionVisible)) && <BlueprintInspector
          node={selectedNode} edge={selectedEdge} index={index} select={jumpToNode}
          mockMode={skinOn}
          summaryText={skinOn ? screenSummary : undefined}
          showDetails={showDetails}
          onToggleDetails={() => setShowDetails((prev) => !prev)}
          onChangeThis={handleChangeThis}
          canChange={canChangeSelected}
          openScreen={selectedOpen}
          onOpenScreen={selectedNode && selectedOpen?.ok ? () => openScreenTarget(selectedNode, selectedOpen.target) : undefined}
          onWire={(control) => startRewire("wire", control)}
          links={simple.links}
          partial={graph?.truncated}
          folderScopedOnly={isFolderScopedOnly}
          note={!graph ? (busy ? "Reading the project…" : "The map could not be loaded.")
            : !data.nodes.length ? "There is nothing to pick here yet."
            : isFolderPickerStart ? "Pick a folder to inspect its screens."
            : filterMatchedNothing ? "No matches. Try changing the search or filters."
            : showListView ? "Pick a screen from the list."
            : folderGrouped && effectiveOpenFolders.size === 0 ? "Pick a folder on the map to open its screens."
            : undefined}
          wireControl={rewire.step === "source" ? (control) => startRewire("wire", control) : undefined}
          close={() => { if (draft) cancelRewire(); else closeInspector(); }}
          actions={<div className="bp-tools bp-inspector-actions">{actionsFor(selectedNode, selectedEdge).map((action) => (
            <button key={action} type="button" onClick={() => startRewire(action, selectedNode, selectedEdge)}>
              {(skinOn ? plainRewireActions : rewireActions)[action]}{needsRewireTarget(action) ? "…" : ""}
            </button>
          ))}</div>}
          composer={draft?.step === "compose" && <RewireComposer draft={draft} targets={targets} note={note}
            actions={actionsFor(index.nodes.get(draft.source.id), [...mapEdges, ...data.edges].find(({ id }) => id === draft.source.id))}
            plain={skinOn}
            onNote={setNote} onAction={(action) => changeRewire({ type: "change-action", action })}
            onPickTarget={() => { moveCamera(); changeRewire({ type: "pick-target" }); }}
            onCancel={cancelRewire} refresh={() => { refresh(); rewireToggle.current?.focus(); }} busy={busy}
            send={(agentId) => dispatchBlueprintRewire(agentId, targets, buildRewireIntent(draft, {
              projectName: name, projectRoot: cwd.current ?? "", note,
            }))} />} />}
      </div>
      {filePreview && (
        <div className="bp-file-preview-back" onMouseDown={(event) => {
          if (event.target !== event.currentTarget) return;
          previewAbort.current?.abort();
          setFilePreview(null);
        }}>
          <div className="bp-file-preview" role="dialog" aria-modal="true" aria-label={`Source preview: ${filePreview.path}`} data-testid="bp-file-preview">
            <header className="bp-file-preview-head">
              <div className="bp-file-preview-title">
                <strong>{filePreview.label}</strong>
                <code>{filePreview.path}:{filePreview.line}</code>
              </div>
              <button ref={previewCloseRef} type="button" className="bp-file-preview-close" onClick={() => {
                previewAbort.current?.abort();
                setFilePreview(null);
                document.getElementById("bp-inspector")?.focus();
              }}>Close</button>
            </header>
            <div className="bp-file-preview-body">
              {filePreview.loading ? (
                <p className="bp-file-preview-status" role="status">Loading file…</p>
              ) : filePreview.error ? (
                <p className="bp-file-preview-status bp-file-preview-error" role="alert">{filePreview.error}</p>
              ) : (
                <FilePreview
                  filePath={filePreview.path}
                  mime={filePreview.mime}
                  text={filePreview.text}
                  size={filePreview.size}
                  highlightLine={filePreview.line}
                />
              )}
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

export function BlueprintHost({ project }: { project?: TeamView }) {
  const target = useBlueprintTarget();
  if (!target) return null;
  const targets = resolveBlueprintTargets(
    project?.members.map(({ agent, team }) => ({ ...agent, teamId: team.id })) ?? [],
    { projectId: target.projectId },
  );
  return <BlueprintView key={target.projectId} projectId={target.projectId} name={project?.team.name ?? target.name}
    onClose={closeBlueprint} targets={targets} />;
}
