import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ProjectTabs } from "../ProjectTabs";
import { studioCall } from "./studioApi";
import "./studio.css";

type Location = { file: string; pointer: string };
type Subject = { kind: string; id: string };
type Node = Subject & { parent: string | null; data: Record<string, unknown>; location: Location; deleted: boolean };
type Edge = { source: Subject; target: Subject | null; ref: string; relation: string; status: string };
type Finding = {
  id: string; rule: string; severity: string; message: string; subject: Subject;
  location: Location | null; dismissed: { reason: string } | null;
};
type Index = {
  seq: string; truncated: boolean; initialized: boolean; findings: Finding[];
  index: { symbols: Record<string, Node>; flags: Record<string, Node>; errors: { message: string }[] };
};
type Update = Index | { seq: string; changed: false };
type Card = { node: Node; inbound: Edge[]; outbound: Edge[] };
type Props = {
  projectId: string; name: string; onClose: () => void; needsYou?: number; onNeedsYou?: () => void;
};

const label = (key: string) => key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[-_]+/g, " ").trim().replace(/^./, c => c.toUpperCase());
const SEVERITY_RANK: Record<string, number> = { error: 0, warn: 1, info: 2 };
const bySeverity = (a: Finding, b: Finding) => (SEVERITY_RANK[a.severity] ?? 3) - (SEVERITY_RANK[b.severity] ?? 3);
const titleOf = (node: Node) => String(node.data.title || node.data.name || node.id.split("#").at(-1));
// First retry after an index error, doubling to the cap while errors continue.
const STUDIO_POLL_RETRY_MS = 2_000;
const STUDIO_POLL_RETRY_MAX_MS = 15_000;
const messageOf = (error: unknown) => error instanceof Error ? error.message : "Request failed.";
const isChildOf = (id: string, parent: string) => id.startsWith(parent + "#");
const rank = (node: Node) => node.kind === "quest" ? 0 : node.kind === "dialogue" ? 1 : 2;
const category = (node: Node) =>
  node.kind === "quest" ? String(node.data.act || "Quests") :
  node.kind === "dialogue" ? "Dialogues" : node.kind === "flag" ? "Flags" : "Entities";

type OutlineEntry = { id: string; title: string; search: string; children: { id: string; title: string }[] };
const outlineTitles = (groups: Map<string, OutlineEntry[]>) => {
  const titles = new Map<string, string>();
  for (const entries of groups.values()) for (const entry of entries) {
    titles.set(entry.id, entry.title);
    for (const child of entry.children) titles.set(child.id, child.title);
  }
  return titles;
};
function buildOutline(items: Record<string, Node>, flags: Record<string, Node>) {
  const groups = new Map<string, OutlineEntry[]>();
  const children = new Map<string, Node[]>();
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

export function StudioWorkspace({ projectId, name, onClose, needsYou = 0, onNeedsYou }: Props) {
  const [index, setIndex] = useState<Index | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [indexError, setIndexError] = useState("");
  const [selected, setSelected] = useState("");
  const [search, setSearch] = useState("");
  const [brokenOnly, setBrokenOnly] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [scope, setScope] = useState("project");
  const [busy, setBusy] = useState(false);
  const [writeError, setWriteError] = useState("");
  const [dismissId, setDismissId] = useState("");
  const [reason, setReason] = useState("");
  const cardHeading = useRef<HTMLHeadingElement>(null);
  const mainRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const outlineRef = useRef<HTMLDivElement>(null);
  const pendingFocus = useRef<"card" | "">("");

  useEffect(() => {
    const controller = new AbortController();
    // Abortable backoff so a transient error keeps polling instead of waiting for a manual Retry.
    const pause = (ms: number) => new Promise<void>(resolve => {
      const timer = setTimeout(resolve, ms);
      controller.signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    const poll = async () => {
      let seq = "";
      let failures = 0;
      while (!controller.signal.aborted) {
        try {
          const update: Update = await studioCall<Update>(
            projectId, seq ? `index?since=${encodeURIComponent(seq)}` : "index", { signal: controller.signal },
          );
          if (controller.signal.aborted) return;
          if (failures) { failures = 0; setIndexError(""); }
          seq = update.seq;
          if ("index" in update) setIndex(update);
        } catch (error) {
          if (controller.signal.aborted) return;
          setIndexError(messageOf(error));
          failures++;
          await pause(Math.min(STUDIO_POLL_RETRY_MS * 2 ** (failures - 1), STUDIO_POLL_RETRY_MAX_MS));
        }
      }
    };
    void poll();
    return () => controller.abort();
  }, [projectId, refresh]);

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
  const findings = (index?.findings ?? []).filter(finding => !finding.dismissed).sort(bySeverity);
  const titles = useMemo(() => outlineTitles(groups), [groups]);
  // Files the loader could not read have no outline row; surface them so the missing quest is not silent.
  const unreadable = [...new Map(findings.filter(finding => finding.rule === "NAR010" && finding.location &&
    !Object.hasOwn(index?.index.symbols ?? {}, finding.subject.id)).map(finding => [finding.location!.file, finding])).values()];
  const scoped = scope === "selection" && activeId
    ? findings.filter(finding => finding.subject.id === activeId || isChildOf(finding.subject.id, activeId))
    : findings;
  const broken = new Set(findings.map(finding => finding.subject.id.split("#")[0]));
  const query = search.trim().toLowerCase();
  const visibleGroups = [...groups].map(([group, entries]) => ({
    // The open card's row stays listed even when "With findings" would hide it.
    group, entries: entries.filter(entry => entry.search.includes(query) &&
      (!brokenOnly || broken.has(entry.id) || entry.id === activeId || isChildOf(activeId, entry.id))),
  })).filter(({ entries }) => entries.length);
  useEffect(() => {
    outlineRef.current?.querySelector('[aria-current="true"]')?.scrollIntoView?.({ block: "nearest" });
  }, [activeId, index?.seq]);
  useEffect(() => {
    if (pendingFocus.current === "card" && index?.initialized) {
      pendingFocus.current = "";
      cardHeading.current?.focus();
    }
  }, [index]);
  const canOpen = (id: string) => Boolean(index && !index.truncated &&
    (Object.hasOwn(index.index.symbols, id) || Object.hasOwn(index.index.flags, id) ||
      (id.includes("#") && index.index.symbols[id.split("#")[0]]?.kind === "quest")));
  const select = (id: string, focus = true) => {
    setSelected(id);
    if (focus) cardHeading.current?.focus();
  };
  const reload = () => {
    setIndexError("");
    setRefresh(value => value + 1);
  };
  const retry = () => {
    mainRef.current?.focus(); // the Retry button unmounts; keep focus inside the workspace
    reload();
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
      if (action === "init") pendingFocus.current = "card";
      else toggleRef.current?.focus();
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
      <main className="studio-workspace" data-testid="studio-workspace" ref={mainRef} tabIndex={-1}>
        {indexError && <div className="studio-alert" role="alert">{indexError} <button className="sb-btn" onClick={retry}>Retry</button></div>}
        {!index && !indexError && <p role="status">Loading Studio…</p>}
        {index?.truncated && <p className="studio-alert" role="alert">
          {index.index.errors[0]?.message.startsWith("Studio index truncated") ? "" : <><strong>Studio index truncated.</strong>{" "}</>}
          {index.index.errors[0]?.message} Card and dismiss actions are unavailable until the index is complete.</p>}
        {index && !index.initialized && !index.truncated &&
          <section className="studio-panel studio-empty">
            <h3>Set up Storybook Studio</h3>
            <p>Init creates <code>studio/studio.yaml</code> and starter schemas in this Squad’s main checkout.</p>
            <button className="sb-btn studio-primary" disabled={busy} onClick={() => void write("init")}>{busy ? "Initializing…" : "Init"}</button>
            {!dismissId && writeError && <p role="alert" className="sb-err">{writeError}</p>}
          </section>}
        {index && (index.initialized || index.truncated) &&
          <div className="studio-columns">
            <aside className="studio-panel studio-outline" aria-labelledby="studio-outline-title">
              <h3 id="studio-outline-title">Outline</h3>
              <input type="search" aria-label="Search outline" placeholder="Search outline" value={search} onChange={event => setSearch(event.target.value)} />
              <label className="studio-check"><input type="checkbox" checked={brokenOnly} onChange={event => setBrokenOnly(event.target.checked)} /> With findings</label>
              <div className="studio-outline-list" ref={outlineRef}>
                {!groups.size && <p>{index.truncated ? "Outline unavailable." : "No story content yet. Add a quest or dialogue with vs story new."}</p>}
                {visibleGroups.map(({ group, entries }) =>
                  <section key={group}><h4>{group}</h4><ul>{entries.map(entry =>
                    <li key={entry.id}>
                      <button className="studio-outline-button" aria-current={activeId === entry.id || undefined} onClick={() => select(entry.id)}>{entry.title}</button>
                      {entry.children.length > 0 && (activeId === entry.id || isChildOf(activeId, entry.id) || search.trim()) &&
                        <ul>{entry.children.map(child => <li key={child.id}>
                          <button className="studio-outline-button" aria-current={activeId === child.id || undefined} onClick={() => select(child.id)}>{child.title}</button>
                        </li>)}</ul>}
                    </li>)}</ul></section>,
                )}
                {unreadable.length > 0 && !query && <section><h4>Unreadable files</h4><ul>{unreadable.map(finding =>
                  <li key={finding.location!.file}>
                    <button className="studio-outline-button studio-unreadable" onClick={() => { setScope("project"); setDrawer(true); }}>
                      <span className="sb-err">NAR010</span> {finding.location!.file}
                    </button>
                  </li>)}</ul></section>}
                {groups.size > 0 && !visibleGroups.length && !unreadable.length && <p>No matching items.</p>}
              </div>
            </aside>
            <section className="studio-panel studio-card" aria-labelledby="studio-card-title">
              <h3 id="studio-card-title" tabIndex={-1} ref={cardHeading}>Story card</h3>
              {activeId && !index.truncated
                ? <StudioCard projectId={projectId} id={activeId} seq={index.seq} canOpen={canOpen} onSelect={select}
                  title={titles.get(activeId)}
                  findings={findings.filter(finding => finding.subject.id === activeId || isChildOf(finding.subject.id, activeId))} />
                : <p>{index.truncated ? "Card unavailable while the index is truncated." : "Select an item from the outline."}</p>}
            </section>
          </div>}
        {index && (index.initialized || index.truncated || index.index.errors.some(error => error.message !== "Missing studio.yaml")) &&
          <section className="studio-panel studio-drawer">
            <button type="button" className="studio-drawer-toggle" ref={toggleRef} aria-expanded={drawer} aria-controls="studio-findings" onClick={() => setDrawer(!drawer)}>
              <span>Findings <span className="sb-count">{scoped.length}</span></span><span aria-hidden="true">{drawer ? "▴" : "▾"}</span>
            </button>
            {drawer && <div id="studio-findings" className="studio-findings">
              <label>Show <select value={scope} onChange={event => setScope(event.target.value)}>
                <option value="project">Whole project</option><option value="selection" disabled={!activeId}>Selected item</option>
              </select></label>
              {!scoped.length && <p>No open findings.</p>}
              <ul>{scoped.map(finding =>
                <li className={`studio-finding sb-sev-${finding.severity}`} key={finding.id}>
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
                      <button className="sb-btn" type="button" disabled={busy} onClick={() => { setDismissId(""); setReason(""); setWriteError(""); toggleRef.current?.focus(); }}>Cancel</button>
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

function StudioCard({ projectId, id, seq, canOpen, onSelect, title, findings }: {
  projectId: string; id: string; seq: string; canOpen: (id: string) => boolean; onSelect: (id: string) => void;
  title?: string; findings: Finding[];
}) {
  const [result, setResult] = useState<{ id: string; card?: Card; error?: string } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    studioCall<Card>(projectId, "node?" + new URLSearchParams({ id }), { signal: controller.signal })
      .then(card => { if (!controller.signal.aborted) setResult({ id, card }); })
      .catch(error => { if (!controller.signal.aborted) setResult({ id, error: messageOf(error) }); });
    return () => controller.abort();
  }, [projectId, id, seq]);

  if (result?.id !== id) return <p role="status">Loading card…</p>;
  if (!result.card) return <p className="sb-err" role="alert">{result.error}</p>;
  const { node, inbound, outbound } = result.card;
  const fields = Object.entries(node.data).filter(([key]) =>
    !["id", "title", "name", "text", "schemaVersion", "nodes", "steps", "deleted"].includes(key) &&
    !(["references", "refs"].includes(key.toLowerCase()) && (outbound.length || inbound.length)));
  return <>
    <h4 className="studio-card-title">{title ?? titleOf(node)}</h4>
    <p className="sb-mono">{node.id} · {label(node.kind)}{node.deleted && " · Deleted"}</p>
    {typeof node.data.text === "string" && <blockquote className="sb-quote">{node.data.text}</blockquote>}
    {fields.length > 0 && <dl className="studio-fields">{fields.map(([key, value]) =>
      <div key={key}><dt>{label(key)}</dt><dd><FieldValue value={value} /></dd></div>,
    )}</dl>}
    <References title="References" edges={outbound} canOpen={canOpen} onSelect={onSelect} />
    <References title="Referenced by" edges={inbound} inbound canOpen={canOpen} onSelect={onSelect} />
    {findings.length > 0 && <section className="studio-card-findings" aria-label="Findings for this item">
      <h4>Findings ({findings.length})</h4>
      <ul>{findings.map(finding => <li key={finding.id} className={`sb-sev-${finding.severity}`}>
        <strong>{label(finding.severity)} · {finding.rule}</strong> {finding.message}
      </li>)}</ul>
    </section>}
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
  title: string; edges: Edge[]; inbound?: boolean; canOpen: (id: string) => boolean; onSelect: (id: string) => void;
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
