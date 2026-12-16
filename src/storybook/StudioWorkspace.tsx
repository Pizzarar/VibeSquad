import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ProjectTabs } from "../ProjectTabs";
import { studioCall } from "./studioApi";
import {
  dialogueRootsFor,
  EMPTY_STUDIO_GRAPH_FILTERS,
  studioDeepLink,
  studioFilterOptions,
  studioGraphAllowed,
  studioNodeMatchesFilters,
  type StudioGraphFilters,
  type StudioLedgerHighlight,
} from "./studioGraphModel";
import type { StudioGraphScene } from "./StudioGraph";
import type { StudioCard, StudioEdge, StudioFinding, StudioIndex, StudioNode } from "./studioTypes";
import "./studio.css";

const LazyStudioGraph = lazy(() => import("./StudioGraph"));
type Update = StudioIndex | { seq: string; changed: false };
type Props = {
  projectId: string;
  name: string;
  onClose: () => void;
  needsYou?: number;
  onNeedsYou?: () => void;
  /** B7 flag-ledger rows pass their set/read subjects here without triggering layout. */
  graphHighlight?: StudioLedgerHighlight | null;
};

const label = (key: string) => key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/-/g, " ").replace(/^./, c => c.toUpperCase());
const titleOf = (node: StudioNode) => String(node.data.title || node.data.name || node.data.text || node.id.split("#").at(-1));
const messageOf = (error: unknown) => error instanceof Error ? error.message : "Request failed.";
const isChildOf = (id: string, parent: string) => id.startsWith(parent + "#");
const rank = (node: StudioNode) => node.kind === "quest" ? 0 : node.kind === "dialogue" ? 1 : 2;
const category = (node: StudioNode) =>
  node.kind === "quest" ? String(node.data.act || "Quests") :
  node.kind === "dialogue" ? "Dialogues" : node.kind === "flag" ? "Flags" : "Entities";

type OutlineEntry = { id: string; title: string; search: string; children: { id: string; title: string }[] };
function buildOutline(items: Record<string, StudioNode>, flags: Record<string, StudioNode>) {
  const groups = new Map<string, OutlineEntry[]>();
  const children = new Map<string, StudioNode[]>();
  for (const node of Object.values(items)) {
    if (!node.parent || node.deleted) continue;
    if (!children.has(node.parent)) children.set(node.parent, []);
    children.get(node.parent)?.push(node);
  }
  const roots = [...Object.values(items), ...Object.values(flags)]
    .filter(node => !node.parent && !node.deleted);
  roots.sort((a, b) => rank(a) - rank(b) || titleOf(a).localeCompare(titleOf(b)));
  for (const node of roots) {
    const group = category(node);
    if (!groups.has(group)) groups.set(group, []);
    const nested = (children.get(node.id) ?? []).map(child => ({ id: child.id, title: titleOf(child) }));
    if (node.kind === "quest" && Array.isArray(node.data.steps)) {
      for (const step of node.data.steps) {
        nested.push({ id: node.id + "#" + step.id, title: step.title || step.text || step.id });
      }
    }
    groups.get(group)?.push({
      id: node.id, title: titleOf(node),
      search: [node.id, titleOf(node), group, node.data.area, node.data.faction, node.data.speaker,
        ...nested.flatMap(child => [child.id, child.title])].join(" ").toLowerCase(),
      children: nested,
    });
  }
  return groups;
}

export function StudioWorkspace({ projectId, name, onClose, needsYou = 0, onNeedsYou, graphHighlight }: Props) {
  const [index, setIndex] = useState<StudioIndex | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [indexError, setIndexError] = useState("");
  const [selected, setSelected] = useState("");
  const [search, setSearch] = useState("");
  const [brokenOnly, setBrokenOnly] = useState(false);
  const [facets, setFacets] = useState({ act: "", faction: "", area: "", speaker: "" });
  const [scene, setScene] = useState<StudioGraphScene>({ kind: "quests" });
  const [graphEnabled, setGraphEnabled] = useState(() => typeof window !== "undefined" &&
    studioGraphAllowed(window.innerWidth, window.navigator.userAgent));
  const [drawer, setDrawer] = useState(false);
  const [scope, setScope] = useState("project");
  const [busy, setBusy] = useState(false);
  const [writeError, setWriteError] = useState("");
  const [dismissId, setDismissId] = useState("");
  const [reason, setReason] = useState("");
  const cardHeading = useRef<HTMLHeadingElement>(null);
  const handledDeepLink = useRef("");

  useEffect(() => {
    const controller = new AbortController();
    const poll = async () => {
      let seq = "";
      try {
        while (!controller.signal.aborted) {
          const update: Update = await studioCall<Update>(
            projectId, seq ? `index?since=${encodeURIComponent(seq)}` : "index", { signal: controller.signal },
          );
          if (controller.signal.aborted) return;
          seq = update.seq;
          if ("index" in update) setIndex(update);
        }
      } catch (error) {
        if (!controller.signal.aborted) setIndexError(messageOf(error));
      }
    };
    void poll();
    return () => controller.abort();
  }, [projectId, refresh]);

  useEffect(() => {
    const media = window.matchMedia("(min-width: 601px)");
    const update = () => setGraphEnabled(studioGraphAllowed(window.innerWidth, window.navigator.userAgent));
    update();
    media.addEventListener("change", update);
    window.addEventListener("resize", update);
    return () => {
      media.removeEventListener("change", update);
      window.removeEventListener("resize", update);
    };
  }, []);

  useEffect(() => {
    function back(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing ||
        (event.target instanceof HTMLElement && (event.target.isContentEditable || event.target.matches("input, textarea, select"))) ||
        document.querySelector(".modal-back, [role='dialog']")) return;
      event.preventDefault();
      if (drawer) setDrawer(false);
      else onClose();
    }
    window.addEventListener("keydown", back, true);
    return () => window.removeEventListener("keydown", back, true);
  }, [drawer, onClose]);

  const groups = useMemo(() => index ? buildOutline(index.index.symbols, index.index.flags) : new Map<string, OutlineEntry[]>(), [index]);
  const first = groups.values().next().value?.[0]?.id ?? "";
  const activeId = selected || first;
  const findings = useMemo<StudioFinding[]>(() => (index?.findings ?? []).filter(finding => !finding.dismissed), [index]);
  const graphFilters = useMemo<StudioGraphFilters>(() => ({
    ...EMPTY_STUDIO_GRAPH_FILTERS, query: search, brokenOnly, ...facets,
  }), [search, brokenOnly, facets]);
  const filterOptions = useMemo(() => index ? {
    act: studioFilterOptions(index.index, "act"),
    faction: studioFilterOptions(index.index, "faction"),
    area: studioFilterOptions(index.index, "area"),
    speaker: studioFilterOptions(index.index, "speaker"),
  } : { act: [], faction: [], area: [], speaker: [] }, [index]);
  const scoped = scope === "selection" && activeId
    ? findings.filter(finding => finding.subject.id === activeId || isChildOf(finding.subject.id, activeId))
    : findings;
  const query = search.trim().toLowerCase();
  const visibleGroups = [...groups].map(([group, entries]) => ({
    group, entries: entries.filter(entry => {
      if (!entry.search.includes(query)) return false;
      const node = index?.index.symbols[entry.id] ?? index?.index.flags[entry.id];
      return !node || studioNodeMatchesFilters(node, { ...graphFilters, query: "" }, findings);
    }),
  })).filter(({ entries }) => entries.length);
  const canOpen = useCallback((id: string) => Boolean(index && !index.truncated &&
    (Object.hasOwn(index.index.symbols, id) || Object.hasOwn(index.index.flags, id) ||
      (id.includes("#") && index.index.symbols[id.split("#")[0]]?.kind === "quest"))), [index]);
  const select = useCallback((id: string, focus = true) => {
    setSelected(id);
    if (typeof window !== "undefined") {
      window.history.replaceState(window.history.state, "", studioDeepLink(window.location.href, projectId, id));
    }
    if (focus) cardHeading.current?.focus();
  }, [projectId]);
  const selectFromGraph = useCallback((id: string) => select(id, false), [select]);
  const openFindings = useCallback((id: string) => {
    select(id, false);
    setScope("selection");
    setDrawer(true);
  }, [select]);
  const openDialogue = useCallback((id: string) => {
    if (!index) return;
    const roots = dialogueRootsFor(index.index, id);
    if (!roots.length) return;
    const backId = scene.kind === "dialogue" ? scene.backId : id.startsWith("quest.") ? id : first;
    setScene({ kind: "dialogue", roots, backId });
    const root = roots[0];
    const start = index.index.symbols[root]?.data.start;
    const startId = typeof start === "string" ? `${root}#${start}` : root;
    select(canOpen(startId) ? startId : root, false);
  }, [index, scene, first, select, canOpen]);
  const backToQuests = useCallback(() => {
    if (scene.kind !== "dialogue") return;
    const backId = scene.backId;
    setScene({ kind: "quests" });
    select(backId, false);
  }, [scene, select]);

  useEffect(() => {
    handledDeepLink.current = "";
    setSelected("");
    setScene({ kind: "quests" });
  }, [projectId]);
  useEffect(() => {
    if (!index) return;
    const id = new URLSearchParams(window.location.search).get("node") ?? "";
    const marker = `${projectId}:${id}`;
    if (!id || handledDeepLink.current === marker) return;
    handledDeepLink.current = marker;
    if (!canOpen(id)) return;
    setSelected(id);
    const roots = dialogueRootsFor(index.index, id);
    if (id.startsWith("dlg.") && roots.length) setScene({ kind: "dialogue", roots, backId: first });
  }, [index, projectId, first, canOpen]);

  const reload = () => {
    setIndexError("");
    setRefresh(value => value + 1);
  };
  async function write(action: "init" | "dismiss", body?: { id: string; reason: string }) {
    setBusy(true);
    setWriteError("");
    try {
      await studioCall(projectId, action, {
        method: "POST",
        ...(body && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      });
      setDismissId("");
      setReason("");
      reload();
    } catch (error) {
      setWriteError(messageOf(error));
    } finally {
      setBusy(false);
    }
  }
  function dismiss(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (reason.trim() && !busy) void write("dismiss", { id: dismissId, reason: reason.trim() });
  }

  return (
    <div className="sb-root" data-testid="storybook-view">
      <header className="sb-head studio-head">
        <button type="button" className="sb-btn sb-back" data-testid="sb-back" aria-label="Back" onClick={onClose}>
          <span aria-hidden="true">←</span><span className="sb-back-text" aria-hidden="true"> Back</span>
        </button>
        <div className="sb-title"><h2><span className="sb-word">Storybook Studio </span><span className="sb-sep" aria-hidden="true">· </span><span className="sb-proj">{name}</span></h2></div>
        <ProjectTabs projectId={projectId} name={name} active="storybook" />
        {needsYou > 0 && onNeedsYou && <div className="sb-head-right">
          <button className="sb-btn sb-needs" onClick={onNeedsYou} aria-label={`${needsYou} need${needsYou === 1 ? "s" : ""} you`}>
            <span className="sb-needs-n">{needsYou}</span><span className="sb-needs-txt"> need{needsYou === 1 ? "s" : ""} you</span>
          </button>
        </div>}
      </header>
      <main className="studio-workspace" data-testid="studio-workspace">
        {indexError && <div className="studio-alert" role="alert">{indexError} <button className="sb-btn" onClick={reload}>Retry</button></div>}
        {!index && !indexError && <p role="status">Loading Studio…</p>}
        {index?.truncated && <p className="studio-alert" role="alert"><strong>Studio index truncated.</strong>{" "}
          {index.index.errors[0]?.message} Card and dismiss actions are unavailable until the index is complete.</p>}
        {index && !index.initialized && !index.truncated &&
          <section className="studio-panel studio-empty">
            <h3>Set up Storybook Studio</h3>
            <p>Init creates <code>studio/studio.yaml</code> and starter schemas in this Squad’s main checkout.</p>
            <button className="sb-btn studio-primary" disabled={busy} onClick={() => void write("init")}>{busy ? "Initializing…" : "Init"}</button>
            {!dismissId && writeError && <p role="alert" className="sb-err">{writeError}</p>}
          </section>}
        {index && (index.initialized || index.truncated) &&
          <div className={`studio-columns${graphEnabled && !index.truncated ? " has-graph" : ""}`}>
            <aside className="studio-panel studio-outline" aria-labelledby="studio-outline-title">
              <h3 id="studio-outline-title">Outline</h3>
              <input type="search" aria-label="Search outline" placeholder="Search outline and graph" value={search} onChange={event => setSearch(event.target.value)} />
              <label className="studio-check"><input type="checkbox" checked={brokenOnly} onChange={event => setBrokenOnly(event.target.checked)} /> Broken only</label>
              <div className="studio-filter-grid">
                {(["act", "faction", "area", "speaker"] as const).map(key => <label key={key}>
                  <span>{label(key)}</span>
                  <select aria-label={`Filter by ${label(key)}`} value={facets[key]} onChange={event =>
                    setFacets(current => ({ ...current, [key]: event.target.value }))}>
                    <option value="">All</option>
                    {filterOptions[key].map(value => <option key={value} value={value}>{value}</option>)}
                  </select>
                </label>)}
              </div>
              <div className="studio-outline-list">
                {!groups.size && <p>{index.truncated ? "Outline unavailable." : "No story content yet. Add a quest or dialogue with vs story new."}</p>}
                {visibleGroups.map(({ group, entries }) =>
                  <section key={group}><h4>{group}</h4><ul>{entries.map(entry =>
                    <li key={entry.id}>
                      <button className="studio-outline-button" aria-current={activeId === entry.id || undefined}
                        onClick={() => select(entry.id)} onDoubleClick={() => openDialogue(entry.id)} onKeyDown={event => {
                          if (event.shiftKey && event.key === "Enter") { event.preventDefault(); openDialogue(entry.id); }
                        }}>{entry.title}</button>
                      {entry.children.length > 0 && (activeId === entry.id || isChildOf(activeId, entry.id) || search.trim()) &&
                        <ul>{entry.children.map(child => <li key={child.id}>
                          <button className="studio-outline-button" aria-current={activeId === child.id || undefined}
                            onClick={() => select(child.id)} onDoubleClick={() => openDialogue(child.id)} onKeyDown={event => {
                              if (event.shiftKey && event.key === "Enter") { event.preventDefault(); openDialogue(child.id); }
                            }}>{child.title}</button>
                        </li>)}</ul>}
                    </li>)}</ul></section>,
                )}
                {groups.size > 0 && !visibleGroups.length && <p>No matching items.</p>}
              </div>
            </aside>
            {graphEnabled && !index.truncated && <Suspense fallback={<section className="studio-panel studio-graph-panel" role="status">Loading graph…</section>}>
              <LazyStudioGraph
                index={index.index}
                findings={findings}
                scene={scene}
                filters={graphFilters}
                selectedId={activeId}
                highlight={graphHighlight}
                canOpen={canOpen}
                onSelect={selectFromGraph}
                onDrill={openDialogue}
                onBadge={openFindings}
                onBack={backToQuests}
              />
            </Suspense>}
            <section className="studio-panel studio-card" aria-labelledby="studio-card-title">
              <h3 id="studio-card-title" tabIndex={-1} ref={cardHeading}>Story card</h3>
              {activeId && !index.truncated
                ? <StudioCard projectId={projectId} id={activeId} seq={index.seq} canOpen={canOpen} onSelect={select} />
                : <p>{index.truncated ? "Card unavailable while the index is truncated." : "Select an item from the outline."}</p>}
            </section>
          </div>}
        {index && (index.initialized || index.truncated || index.index.errors.some(error => error.message !== "Missing studio.yaml")) &&
          <section className="studio-panel studio-drawer">
            <button type="button" className="studio-drawer-toggle" aria-expanded={drawer} aria-controls="studio-findings" onClick={() => setDrawer(!drawer)}>
              <span>Findings <span className="sb-count">{findings.length}</span></span><span aria-hidden="true">{drawer ? "▴" : "▾"}</span>
            </button>
            {drawer && <div id="studio-findings" className="studio-findings">
              <label>Show <select value={scope} onChange={event => setScope(event.target.value)}>
                <option value="project">Whole project</option><option value="selection" disabled={!activeId}>Selected item</option>
              </select></label>
              {!scoped.length && <p>No open findings.</p>}
              <ul>{scoped.map(finding =>
                <li className={`studio-finding sb-sev-${finding.severity}`} key={finding.id} data-finding-subject={finding.subject.id}>
                  <strong>{label(finding.severity)} · {finding.rule}</strong>
                  <p>{finding.message}</p>
                  {finding.location && <small className="sb-mono">{finding.location.file}{finding.location.pointer && "#" + finding.location.pointer}</small>}
                  <div className="studio-actions">
                    {canOpen(finding.subject.id) && <button className="sb-btn" onClick={() => select(finding.subject.id)}>Open card</button>}
                    {!index.truncated && dismissId !== finding.id &&
                      <button className="sb-btn" disabled={busy} onClick={() => { setDismissId(finding.id); setReason(""); setWriteError(""); }}>Dismiss</button>}
                  </div>
                  {dismissId === finding.id && <form onSubmit={dismiss}>
                    <label>Reason for dismissal <textarea autoFocus required maxLength={2000} value={reason} onChange={event => setReason(event.target.value)} /></label>
                    <div className="studio-actions">
                      <button className="sb-btn studio-primary" type="submit" disabled={busy || !reason.trim()}>{busy ? "Dismissing…" : "Confirm dismissal"}</button>
                      <button className="sb-btn" type="button" disabled={busy} onClick={() => { setDismissId(""); setReason(""); setWriteError(""); }}>Cancel</button>
                    </div>
                    {writeError && <p className="sb-err" role="alert">{writeError}</p>}
                  </form>}
                </li>,
              )}</ul>
            </div>}
          </section>}
      </main>
    </div>
  );
}

function StudioCard({ projectId, id, seq, canOpen, onSelect }: {
  projectId: string; id: string; seq: string; canOpen: (id: string) => boolean; onSelect: (id: string) => void;
}) {
  const [result, setResult] = useState<{ id: string; card?: StudioCard; error?: string } | null>(null);
  const [copyStatus, setCopyStatus] = useState("");
  useEffect(() => setCopyStatus(""), [id]);
  useEffect(() => {
    const controller = new AbortController();
    studioCall<StudioCard>(projectId, "node?" + new URLSearchParams({ id }), { signal: controller.signal })
      .then(card => { if (!controller.signal.aborted) setResult({ id, card }); })
      .catch(error => { if (!controller.signal.aborted) setResult({ id, error: messageOf(error) }); });
    return () => controller.abort();
  }, [projectId, id, seq]);

  if (result?.id !== id) return <p role="status">Loading card…</p>;
  if (!result.card) return <p className="sb-err" role="alert">{result.error}</p>;
  const { node, inbound, outbound } = result.card;
  const deepLink = studioDeepLink(window.location.href, projectId, node.id);
  const fields = Object.entries(node.data).filter(([key]) =>
    !["id", "title", "name", "text", "schemaVersion", "nodes", "steps", "deleted"].includes(key));
  return <>
    <h4 className="studio-card-title">{titleOf(node)}</h4>
    <p className="sb-mono">{node.id} · {label(node.kind)}{node.deleted && " · Deleted"}</p>
    <div className="studio-actions">
      <a className="sb-btn studio-deep-link" data-testid="studio-deep-link" href={deepLink}>Deep link</a>
      <button className="sb-btn" type="button" onClick={async () => {
        try {
          if (!navigator.clipboard) throw new Error("Clipboard unavailable");
          await navigator.clipboard.writeText(deepLink);
          setCopyStatus("Copied");
        } catch {
          setCopyStatus("Copy unavailable — use the link");
        }
      }}>Copy deep link</button>
      {copyStatus && <span className="studio-copy-status" role="status">{copyStatus}</span>}
    </div>
    {typeof node.data.text === "string" && <blockquote className="sb-quote">{node.data.text}</blockquote>}
    {fields.length > 0 && <dl className="studio-fields">{fields.map(([key, value]) =>
      <div key={key}><dt>{label(key)}</dt><dd><FieldValue value={value} /></dd></div>,
    )}</dl>}
    <References title="References" edges={outbound} canOpen={canOpen} onSelect={onSelect} />
    <References title="Referenced by" edges={inbound} inbound canOpen={canOpen} onSelect={onSelect} />
    <p className="sb-mono">{node.location.file}{node.location.pointer && "#" + node.location.pointer}</p>
  </>;
}

function FieldValue({ value }: { value: unknown }) {
  if (Array.isArray(value)) return <ul>{value.map((item, i) => <li key={i}><FieldValue value={item} /></li>)}</ul>;
  if (value && typeof value === "object") return <dl>{Object.entries(value).map(([key, item]) =>
    <div key={key}><dt>{label(key)}</dt><dd><FieldValue value={item} /></dd></div>,
  )}</dl>;
  return <>{String(value ?? "—")}</>;
}

function References({ title, edges, inbound, canOpen, onSelect }: {
  title: string; edges: StudioEdge[]; inbound?: boolean; canOpen: (id: string) => boolean; onSelect: (id: string) => void;
}) {
  if (!edges.length) return null;
  return <section className="studio-refs"><h4>{title}</h4><ul>{edges.map((edge, i) => {
    const id = inbound ? edge.source.id : edge.target?.id;
    return <li key={i}>
      <span>{label(edge.relation)}</span>
      {id && canOpen(id) ? <button className="sb-btn" onClick={() => onSelect(id)}>{id}</button> : <span>{id ?? edge.ref}</span>}
      {edge.status !== "resolved" && <span className="sb-err">{label(edge.status)}</span>}
    </li>;
  })}</ul></section>;
}
