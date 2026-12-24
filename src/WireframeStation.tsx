// Wireframe editor with local drafts and server sync per project and screen.
import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import WireframeCanvas from "./WireframeCanvas";
import "./wireframeStation.css";
import {
  ARCH, STEER, archOf, boxesInstruction, createScreenSync, exportBrief, exportJSON, freshId, hasScreenSeeded, initState, markScreenSeeded, boxesLabel, overlapIds, parseImport, parseStored, pockets, reduce, specErrors as specErrorsOf, storageKey, syncChipText, usedPct,
  type Box, type Rect, type SyncState,
} from "./wireframeStationLogic";
import { getWireframe, putWireframe } from "./wireframeApi";
import type { GridKind } from "./wireframeGrid";
import type { UiPackRegion } from "./mockArtifactView";
import { builtLayoutFor, builtLayoutFromRegions, builtOnlyNotes, diffLayouts, diffToast, type Mismatch } from "./wireframeDiff";
import { sampleById } from "./wireframeSamples";

export type WireframeBodyProps = {
  project: string;
  screenId?: string;
  screenLabel?: string;
  artifactId?: string;
  active?: boolean;
  diffMode?: boolean;
  hideScreenPicker?: boolean;
  hideDiffToggle?: boolean;
  captureBgUrl?: string;
  captureRegions?: readonly UiPackRegion[];
  captureViewport?: { width: number; height: number };
  hasCaptureMock?: boolean;
  onDiffModeChange?: (on: boolean) => void;
  onScreenChange?: (screenId: string) => void;
  onPin?: (pinned: boolean) => void;
  /** Turn the boxes into the mock: `text` is the instruction for the agent. */
  onUseBoxes?: (text: string) => void;
  /** This screen already has a mock, so the boxes change it instead of starting one. */
  hasMock?: boolean;
};
export const DEFAULT_SCREEN = "settings";
const SCREEN_NAMES = new Map([
  ["settings", "Settings"],
  ["cockpit", "Cockpit"],
  ["mobile", "Phone"],
  ["blank", "Blank"],
]);
const onCls = (b: boolean) => (b ? "on" : "");
/** A real pane host is mounted when its tab strip is in the document. `openAgent` only edits the panes store, so it cannot tell us (panes.ts is not touched). */
export const paneHostMounted = (doc: { querySelector(sel: string): unknown } | null | undefined): boolean => !!doc?.querySelector('.pane-tabs[role="tablist"]');
export const BP_NO_HOST = "No pane is open to show Blueprint here.";

function Mini({ cols, rows, boxes, h }: { cols: number; rows: number; boxes: readonly Box[]; h: number }) {
  return (
    <span className="wf-mini" style={{ height: h, aspectRatio: `${cols}/${rows}` }}>
      {boxes.map((b) => <i key={b.id} style={{ left: `${(b.x / cols) * 100}%`, top: `${(b.y / rows) * 100}%`, width: `${(b.w / cols) * 100}%`, height: `${(b.h / rows) * 100}%`, background: `var(--wf-${archOf(b.kind)[4]})` }} />)}
    </span>
  );
}

function screenName(id: string) {
  if (SCREEN_NAMES.has(id)) return SCREEN_NAMES.get(id)!;
  const sample = sampleById(id);
  if (sample) return sample.label;
  return id
    .split("-")
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join(" ") || id;
}

function loadDraft(project: string, screenId: string) {
  try {
    const saved = parseStored(localStorage.getItem(storageKey(project, screenId)));
    if (saved) return saved;
  } catch {
    // The editor still works when local storage is unavailable.
  }
  return {
    name: screenName(screenId), cols: screenId === "mobile" ? 12 : 24, rows: screenId === "mobile" ? 20 : 16,
    boxes: [], versions: [], riffs: [], pinned: false, ver: null,
  };
}

function Editor({ project, screenId, screenLabel, artifactId, active = true, diffMode, hideScreenPicker = false, hideDiffToggle = false, captureBgUrl, captureRegions, captureViewport, hasCaptureMock = false, onDiffModeChange, onPin, onUseBoxes, hasMock = false, onScreen }: {
  project: string;
  screenId: string;
  screenLabel?: string;
  artifactId?: string;
  active?: boolean;
  diffMode?: boolean;
  hideScreenPicker?: boolean;
  hideDiffToggle?: boolean;
  captureBgUrl?: string;
  captureRegions?: readonly UiPackRegion[];
  captureViewport?: { width: number; height: number };
  hasCaptureMock?: boolean;
  onDiffModeChange?: (on: boolean) => void;
  onPin?: (pinned: boolean) => void;
  onUseBoxes?: (text: string) => void;
  hasMock?: boolean;
  onScreen: (id: string) => void;
}) {
  const [st, dispatch] = useReducer(reduce, undefined, () => initState(loadDraft(project, screenId)));
  const first = useRef(st.data);
  const hasEdited = useRef(false);
  const [syncState, setSyncState] = useState<SyncState>("syncing");
  const syncRef = useRef<ReturnType<typeof createScreenSync> | null>(null), skipSave = useRef(false);
  const [syncActivated, setSyncActivated] = useState(active);
  useEffect(() => { if (active) setSyncActivated(true); }, [active]);
  const seededRef = useRef(false);
  const [view, setView] = useState<string>("yours"); // "yours" or a riff id
  const [showPk, setShowPk] = useState(false);
  const [showBrief, setShowBrief] = useState(false);
  const [briefMode, setBriefMode] = useState<"text" | "json">("text");
  const [importing, setImporting] = useState(false);
  const [importText, setImportText] = useState("");
  const [importErr, setImportErr] = useState<string[]>([]);
  const [diff, setDiff] = useState<{ on: boolean; nobuilt: boolean; dismissed: boolean }>({ on: false, nobuilt: false, dismissed: false });
  const [copied, setCopied] = useState<string | null>(null);
  const d = st.data;
  const rootRef = useRef<HTMLDivElement>(null), titleFocus = useRef(false);

  useEffect(() => {
    if (!syncActivated) return;
    const sync = createScreenSync({
      project, screenId, initialData: first.current, api: { getWireframe, putWireframe },
      onData: (data, toast) => { skipSave.current = true; dispatch({ type: "hydrate", data, toast }); },
      onStatus: setSyncState,
    });
    syncRef.current = sync;
    void sync.start();
    return () => { sync.dispose(); syncRef.current = null; };
  }, [project, screenId, syncActivated]);
  useEffect(() => {
    if (skipSave.current) { skipSave.current = false; return; }
    if (d !== first.current || hasEdited.current) {
      hasEdited.current = true;
      syncRef.current?.save(d);
    }
  }, [d]);
  useEffect(() => { if (!st.toast) return; const t = setTimeout(() => dispatch({ type: "dismissToast" }), 8000); return () => clearTimeout(t); }, [st.toast]);

  // Item 1: Seed starter boxes once from capture regions when the screen has a capture mock and has never been seeded.
  useEffect(() => {
    if (!hasCaptureMock || !captureRegions?.length || seededRef.current) return;
    if (syncState === "syncing") return;
    if (hasScreenSeeded(project, screenId) || d.boxes.length > 0 || st.past.length > 0) {
      seededRef.current = true;
      markScreenSeeded(project, screenId);
      return;
    }
    const built = builtLayoutFromRegions(captureRegions, captureViewport, d.cols, d.rows);
    if (!built?.boxes.length) return;
    seededRef.current = true;
    markScreenSeeded(project, screenId);
    const starter: Box[] = built.boxes.map((b) => ({
      id: b.id,
      title: b.title,
      kind: archOf(b.kind)[0],
      x: b.x,
      y: b.y,
      w: b.w,
      h: b.h,
      intent: "",
      steer: [],
    }));
    dispatch({ type: "seed", boxes: starter });
  }, [project, screenId, hasCaptureMock, captureRegions, captureViewport, syncState, d.boxes.length, d.cols, d.rows, st.past.length]);

  const riff = view === "yours" ? null : d.riffs.find((r) => r.id === view) ?? null;
  const yours = !riff;
  const shown = riff ? riff.boxes : d.boxes;
  const sel = yours ? d.boxes.find((b) => b.id === st.sel) ?? null : null;
  const pk = useMemo(() => (yours && showPk ? pockets(d.cols, d.rows, d.boxes) : []), [yours, showPk, d.cols, d.rows, d.boxes]);
  const ov = useMemo(() => overlapIds(shown), [shown]);
  const pct = usedPct(d.cols, d.rows, shown);
  const name = screenLabel ?? (d.name === screenId ? screenName(screenId) : d.name);
  const isText = briefMode === "text";
  const specErrors = useMemo(() => (showBrief && briefMode === "json" ? specErrorsOf(name, d.cols, d.rows, shown) : []), [showBrief, briefMode, name, d.cols, d.rows, shown]);
  const briefText = showBrief ? (briefMode === "json" ? exportJSON(name, d.cols, d.rows, shown) : exportBrief(name, d.cols, d.rows, shown)) : "";

  const captureFallback = useMemo(
    () => (hasCaptureMock && captureRegions?.length ? { regions: captureRegions, viewport: captureViewport } : undefined),
    [hasCaptureMock, captureRegions, captureViewport],
  );
  const built = useMemo(() => (diff.on ? builtLayoutFor(screenId, d.boxes, d.cols, d.rows, captureFallback) : null), [diff.on, screenId, d.boxes, d.cols, d.rows, captureFallback]);
  const mism = useMemo<Mismatch[] | null>(() => (built ? diffLayouts(d.boxes, built) : null), [built, d.boxes]);
  const diffs = useMemo(() => (mism && yours ? new Map(mism.map((m) => [m.boxId, m.note])) : undefined), [mism, yours]);
  const diffNotes = useMemo(() => (mism && yours ? new Map(mism.map((m) => [m.boxId, m.notes])) : undefined), [mism, yours]);
  const builtOnly = useMemo(() => builtOnlyNotes(mism), [mism]);
  // The sentence is derived on every render, so the mismatch count follows edits made while diff is on.
  const diffNote = !yours || diff.dismissed ? null : diff.nobuilt ? diffToast(name, null) : mism ? (onUseBoxes && !mism.length ? `Your boxes match ${name} as it looks today. Move one in Boxes and the difference shows here.` : diffToast(name, mism)) : null;
  const showBanner = !!diffNote || (diff.on && yours && !diff.dismissed && builtOnly.length > 0);
  const [bpMsg, setBpMsg] = useState<string | null>(null);
  const openBlueprint = () => {
    // The new look has tabs, not panes: ask the tab strip, which is the only thing there that can show Blueprint.
    if (document.querySelector('[data-testid="shell-v2-station-strip"]')) { window.dispatchEvent(new CustomEvent("vs:shell-open-station", { detail: { stationId: "blueprint" } })); return; }
    if (!paneHostMounted(typeof document === "undefined" ? null : document)) { setBpMsg(BP_NO_HOST); return; } // standalone ?wireframe: nothing could show it
    void import("./panes").then((m) => { m.openAgent("station:blueprint"); setBpMsg(m.isShown(m.getPanes(), "station:blueprint") ? null : BP_NO_HOST); }, () => setBpMsg("Could not open Blueprint."));
  };
  // The box carrying the screenId can be deleted while diff is on: built goes null, so drop the diff state rather than leave the button pressed.
  useEffect(() => { if (diff.on && !built) setDiff({ on: false, nobuilt: false, dismissed: false }); }, [diff.on, built]);
  useEffect(() => {
    if (diffMode === undefined) return;
    if (diffMode) {
      setDiff((cur) => (cur.on || cur.nobuilt) ? cur : (builtLayoutFor(screenId, d.boxes, d.cols, d.rows, captureFallback) ? { on: true, nobuilt: false, dismissed: false } : { on: false, nobuilt: true, dismissed: false }));
    } else {
      setDiff((cur) => (!cur.on && !cur.nobuilt) ? cur : { on: false, nobuilt: false, dismissed: false });
    }
  }, [diffMode, screenId, d.boxes, d.cols, d.rows, captureFallback]);
  const toggleDiff = () => {
    if (diff.on || diff.nobuilt) {
      setDiff({ on: false, nobuilt: false, dismissed: false });
      onDiffModeChange?.(false);
      return;
    }
    setDiff(builtLayoutFor(screenId, d.boxes, d.cols, d.rows, captureFallback) ? { on: true, nobuilt: false, dismissed: false } : { on: false, nobuilt: true, dismissed: false });
    onDiffModeChange?.(true);
  };
  const add = useCallback((kind: GridKind, at?: [number, number]) => { if (yours) dispatch({ type: "add", kind, id: freshId(d.boxes), at }); }, [yours, d.boxes]);
  const rect = useCallback((id: string, r: Rect, verb: "Moved" | "Resized") => dispatch({ type: "setRect", id, rect: r, verb }), []);
  const select = useCallback((id: string) => dispatch({ type: "select", id }), []);
  const del = useCallback((id: string) => dispatch({ type: "delete", id }), []);

  const copy = async () => {
    if (specErrors.length) return;
    try { await navigator.clipboard.writeText(briefText); setCopied("Copied the agent brief."); } catch { setCopied("Your viewer blocked copying. Select the text instead."); }
  };
  const applyImport = () => {
    const r = parseImport(importText);
    if (!r.ok) { setImportErr(r.errors); return; }
    dispatch({ type: "import", name: r.name, cols: r.cols, rows: r.rows, boxes: r.boxes });
    setView("yours"); setImporting(false); setImportText(""); setImportErr([]);
  };
  // Undo is a document-level key so it still works when focus fell to the body after a mouse gesture.
  // Gated on `active` so a hidden Boxes panel never intercepts Ctrl+Z while the user is in Mock view.
  useEffect(() => {
    if (!active) return;
    const h = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.key.toLowerCase() !== "z" || e.defaultPrevented) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest?.("input,textarea,select,[contenteditable]")) return;
      if (t && t !== document.body && !rootRef.current?.contains(t)) return;
      e.preventDefault(); dispatch({ type: "undo" });
    };
    document.addEventListener("keydown", h); return () => document.removeEventListener("keydown", h);
  }, [active]);
  // A freshly drawn box lands with its Title field focused and selected, ready to name.
  useEffect(() => {
    if (!active || !titleFocus.current || !st.sel) return; titleFocus.current = false;
    const el = rootRef.current?.querySelector<HTMLInputElement>("input.wf-title"); el?.focus(); el?.select();
  }, [active, st.sel, d.boxes]);

  const screens = [...SCREEN_NAMES.keys()];
  if (!SCREEN_NAMES.has(screenId)) screens.push(screenId);

  return (
    <div className="wf-station" data-testid="wireframe-station" data-project={project} data-screen={screenId} data-artifact={artifactId || undefined} ref={rootRef}>
      <div className="wf-bar">
        {!hideScreenPicker ? (
          <select className="wf-in wf-sel" aria-label="Screen" value={screenId} onChange={(e) => onScreen(e.target.value)}>
            {screens.map((s) => <option key={s} value={s}>{screenName(s)}</option>)}
          </select>
        ) : null}
        <span className="wf-kind">{d.cols === 12 ? "Phone frame" : "Desktop frame"} · {d.cols} × {d.rows}</span>
        {d.pinned ? <span className="wf-chip landed">Pinned · agents build to it</span> : null}
        <span className={`wf-chip wf-sync ${syncState === "synced" ? "landed" : syncState === "unsaved" ? "err" : "local"}`} data-testid="wf-sync">{syncChipText(syncState)}</span>
        <span className="wf-grow" />
        <button type="button" className={`wf-btn sm${showPk ? " warn" : ""}`} aria-pressed={showPk} onClick={() => setShowPk(!showPk)}>Empty space {100 - pct}%</button>
        {!hideDiffToggle ? <button type="button" className={`wf-btn sm${diff.on ? " danger" : ""}`} aria-pressed={diff.on} onClick={toggleDiff} data-testid="wf-diff">Diff vs built</button> : null}
        <button type="button" className="wf-btn sm" onClick={openBlueprint} title="Open the Blueprint station: the live map of screens" data-testid="wf-blueprint">Blueprint</button>
        <button type="button" className={`wf-btn sm${showBrief ? " go" : ""}`} aria-pressed={showBrief} onClick={() => setShowBrief(!showBrief)}>Agent brief</button>
        {onUseBoxes ? (
          <button type="button" className="wf-btn sm primary" data-testid="wf-use-boxes" disabled={!shown.length} title={shown.length ? undefined : "Draw a box first"}
            onClick={() => onUseBoxes(hasMock ? boxesInstruction(name, d.cols, d.rows, shown) : exportBrief(name, d.cols, d.rows, shown))}>
            {hasMock ? "Change the mock to match" : "Make a mock from this"}
          </button>
        ) : null}
        <button type="button" className={`wf-btn sm${onUseBoxes ? "" : " primary"}`} onClick={() => { dispatch({ type: "pin" }); onPin?.(!d.pinned); }}>{d.pinned ? "Unpin" : "Pin layout"}</button>
      </div>

      {bpMsg ? <div className="wf-toast top" role="status" data-testid="wf-bp-toast"><span>{bpMsg}</span><button type="button" className="wf-lnk" onClick={() => setBpMsg(null)}>Dismiss</button></div> : null}
      <div className="wf-main">
        <section className="wf-panel wf-stamps">
          <div className="wf-ph">Parts<span className="wf-grow" /><span className="wf-xs dim">click or drag in</span></div>
          <div className="wf-pb wf-stl">
            {ARCH.map((a) => (
              <button key={a[0]} type="button" className="wf-stamp" draggable disabled={!yours} style={{ ["--kc" as string]: `var(--wf-${a[4]})` }} title={`${a[1]}: ${a[2]} × ${a[3]}`}
                onDragStart={(e) => { e.dataTransfer.setData("text/plain", `stamp:${a[0]}`); e.dataTransfer.effectAllowed = "copy"; }} onClick={() => add(a[0])}>
                <i /><span className="wf-ell">{a[1]}</span>
              </button>
            ))}
          </div>
        </section>

        <section className="wf-panel wf-can">
          <div className="wf-rw wf-riffs" role="group" aria-label="Views">
            <button type="button" className={`wf-view${yours ? " on" : ""}`} aria-pressed={yours} onClick={() => setView("yours")}>
              <Mini cols={d.cols} rows={d.rows} boxes={d.boxes} h={30} /><span><b>Yours</b><em>{boxesLabel(d.boxes.length)}</em></span>
            </button>
            {d.riffs.map((r) => (
              <button key={r.id} type="button" className={`wf-view${view === r.id ? " on" : ""}`} aria-pressed={view === r.id} title={`${r.model} riff: ${r.name}`} onClick={() => setView(r.id)}>
                <Mini cols={d.cols} rows={d.rows} boxes={r.boxes} h={30} /><span><b>{r.model}</b><em>{r.name}</em></span>
              </button>
            ))}
            {d.riffs.length === 0 && !onUseBoxes ? <span className="wf-xs dim wf-pad">No riffs yet.</span> : null}
          </div>
          {riff ? (
            <div className="wf-rw wf-rbar">
              <span className="wf-sm wf-ell wf-grow"><b>{riff.model} · {riff.name}.</b> {riff.note}</span>
              <button type="button" className="wf-btn sm primary" onClick={() => { dispatch({ type: "adopt", riffId: riff.id }); setView("yours"); }}>Use this layout</button>
            </div>
          ) : null}
          {showBanner ? (
            <div className="wf-dban" role="status" data-testid="wf-diff-toast">
              <div className="wf-dbt">
                {diffNote ? <span>{diffNote}</span> : null}
                {diff.on && builtOnly.length ? <ul data-testid="wf-diff-builtonly"><li className="wf-dlab">Only in the build:</li>{builtOnly.map((n, i) => <li key={`${i}:${n}`}>{n}</li>)}</ul> : null}
              </div>
              <button type="button" className="wf-lnk" onClick={() => setDiff({ ...diff, dismissed: true })}>Dismiss</button>
            </div>
          ) : null}
          <WireframeCanvas
            cols={d.cols} rows={d.rows} boxes={shown} selId={sel?.id ?? null} readOnly={!yours} overlaps={ov} pockets={pk} diffs={diffs} diffNotes={diffNotes}
            captureBgUrl={hasCaptureMock ? captureBgUrl : undefined}
            onSelect={select} onDelete={del} onRect={rect} onDraw={(r) => { titleFocus.current = true; dispatch({ type: "draw", id: freshId(d.boxes), rect: r }); }}
            onDrop={(k, x, y) => add(k, [x, y])} onFill={(i) => dispatch({ type: "fill", index: i, id: freshId(d.boxes) })} onPull={(i) => dispatch({ type: "pull", index: i })}
          />
          {showBrief ? (
            <div className="wf-brief" data-testid="wf-brief">
              <div className="wf-rw">
                <b className="wf-sm">What agents get</b>
                <span className="wf-segc" role="group" aria-label="Brief format">
                  <button type="button" className={onCls(isText)} aria-pressed={isText} onClick={() => setBriefMode("text")}>In words</button>
                  <button type="button" className={onCls(!isText)} aria-pressed={!isText} onClick={() => setBriefMode("json")}>Layout code</button>
                </span>
                <span className="wf-grow" />
                <button type="button" className="wf-btn sm" onClick={() => setImporting(!importing)} aria-pressed={importing}>Paste a layout</button>
                <button type="button" className="wf-btn sm" onClick={copy} disabled={specErrors.length > 0} title={specErrors.length ? "This layout cannot be copied yet" : undefined}>Copy</button>
              </div>
              {specErrors.length ? <ul className="wf-err" role="alert" data-testid="wf-spec-errors"><li title={specErrors.slice(0, 5).join("\n")}>{shown.length ? "Something in this layout is not right yet, so it cannot be copied." : "Draw a box first, then you can copy this."}</li></ul> : null}
              {copied ? <span className="wf-xs dim" role="status">{copied}</span> : null}
              {importing ? (
                <div className="wf-import">
                  <textarea className="wf-in" rows={4} aria-label="Layout code to paste" placeholder="Paste layout code copied from another screen" value={importText} onChange={(e) => { setImportText(e.target.value); setImportErr([]); }} />
                  <div className="wf-rw"><button type="button" className="wf-btn sm primary" disabled={!importText.trim()} onClick={applyImport}>Use it</button><span className="wf-xs dim">Replaces the layout. Your old one goes to Versions.</span></div>
                  {importErr.length ? <ul className="wf-err" role="alert"><li title={importErr.slice(0, 5).join("\n")}>That is not a layout this page can read, so nothing changed. Copy all of the layout code and paste it again.</li></ul> : null}
                </div>
              ) : null}
              <pre className="wf-log" data-testid="wf-brief-text">{briefText}</pre>
            </div>
          ) : null}
        </section>

        <section className="wf-panel wf-ins">
          <div className="wf-ph">{sel ? "Selected box" : "Nothing selected"}<span className="wf-grow" />{sel ? <span className="wf-kind">{sel.x + 1},{sel.y + 1} · {sel.w}×{sel.h}</span> : null}</div>
          <div className="wf-pb wf-scr wf-insb">
            {sel ? (
              <>
                <input key={`t:${sel.id}:${sel.title}`} className="wf-in wf-title" aria-label="Box title" defaultValue={sel.title}
                  onBlur={(e) => dispatch({ type: "title", id: sel.id, value: e.target.value.trim() })} onKeyDown={(e) => { if (e.key === "Enter") (e.target as HTMLInputElement).blur(); }} />
                <select className="wf-in wf-sel" aria-label="What goes in the box" value={sel.kind} onChange={(e) => dispatch({ type: "kind", id: sel.id, value: e.target.value as GridKind })}>
                  {ARCH.map((a) => <option key={a[0]} value={a[0]}>{a[1]}</option>)}
                </select>
                <textarea key={`n:${sel.id}:${sel.intent}`} className="wf-in wf-intent" rows={3} aria-label="Intent for agents" placeholder="What should go here, in a line or two" defaultValue={sel.intent}
                  onBlur={(e) => dispatch({ type: "intent", id: sel.id, value: e.target.value })} />
                {diffNotes?.get(sel.id) ? <ul className="wf-dnotes" data-testid="wf-diff-inspector"><li className="wf-dlab">Differs in the build:</li>{diffNotes.get(sel.id)!.map((n) => <li key={n}>{n}</li>)}</ul> : null}
                <div className="wf-lab"><span>Steer tags</span></div>
                <div className="wf-rw wrap">
                  {STEER.map((t) => <button key={t} type="button" className={`wf-pre${sel.steer.includes(t) ? " on" : ""}`} aria-pressed={sel.steer.includes(t)} onClick={() => dispatch({ type: "tag", id: sel.id, tag: t })}>{t}</button>)}
                </div>
              </>
            ) : <div className="wf-dim wf-sm">{yours ? "Drag on the canvas to draw a box, or click a box to edit what it’s for." : "This is a riff. Use it to edit the boxes."}</div>}
            <div className="wf-lab wf-gap"><span>Versions · {name}</span><button type="button" className="wf-lnk" onClick={() => dispatch({ type: "save" })}>Save version</button></div>
            <div className="wf-rw wrap">
              {d.versions.length ? d.versions.map((h) => (
                <button key={h.v} type="button" className={`wf-ver${h.v === d.ver ? " on" : ""}`} title={`v${h.v}: ${h.label}`} onClick={() => { dispatch({ type: "version", v: h.v }); setView("yours"); }}>
                  <Mini cols={h.cols} rows={h.rows} boxes={h.boxes} h={34} /><span>v{h.v}</span>
                </button>
              )) : <span className="wf-dim wf-xs">None saved yet.</span>}
            </div>
          </div>
        </section>
      </div>

      {st.toast ? (
        <div className={`wf-toast${showBrief ? " top" : ""}`} role="status" data-testid="wf-toast" key={st.toast.n}>
          <span>{st.toast.msg}</span>
          {st.past.length ? <button type="button" className="wf-lnk" onClick={() => dispatch({ type: "undo" })}>Undo</button> : null}
        </div>
      ) : null}
    </div>
  );
}

/** Station body. `screenId` is the open screen (tab kind `wireframe:<screenId>`); `artifactId` rides along for the linked mock. */
export default function WireframeStation({ project, screenId, screenLabel, artifactId, active = true, diffMode, hideScreenPicker = false, hideDiffToggle = false, captureBgUrl, captureRegions, captureViewport, hasCaptureMock = false, onDiffModeChange, onScreenChange, onPin, onUseBoxes, hasMock }: WireframeBodyProps) {
  const [scr, setScr] = useState(screenId || DEFAULT_SCREEN);
  useEffect(() => { if (screenId) setScr(screenId); }, [screenId]);
  const handleScreen = (next: string) => {
    setScr(next);
    onScreenChange?.(next);
  };
  return <Editor key={`${project}\u0000${scr}`} project={project} screenId={scr} screenLabel={screenLabel} artifactId={artifactId} active={active} diffMode={diffMode} hideScreenPicker={hideScreenPicker} hideDiffToggle={hideDiffToggle} captureBgUrl={captureBgUrl} captureRegions={captureRegions} captureViewport={captureViewport} hasCaptureMock={hasCaptureMock} onDiffModeChange={onDiffModeChange} onPin={onPin} onUseBoxes={onUseBoxes} hasMock={hasMock} onScreen={handleScreen} />;
}
