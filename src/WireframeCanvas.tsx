// Wireframe canvas (@Dra U2): the grid with draggable/resizable boxes, drawing, pockets overlay. Body of STR_WF's #wfGrid.
// All geometry lives in wireframeStationLogic; this file only maps pointer/keyboard events onto it.
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent as RKey, type PointerEvent as RPtr, type ReactNode } from "react";
import type { GridKind } from "./wireframeGrid";
import { archOf, inStation, cellAt, dragRect, drawOk, fitSize, innerRect, keyEdit, stampKind, type Box, type DragMode, type Rect } from "./wireframeStationLogic";

const L = (w: number, c?: string) => <i style={{ width: `${w}%`, ...(c ? { background: `var(--wf-${c})` } : null) }} />;

/** The mock's wfSketch: a faint picture of what the box kind holds. */
export function Sketch({ kind }: { kind: GridKind }): ReactNode {
  if (kind === "nav") return <span className="wf-sk col">{L(80, "violet")}{L(70)}{L(75)}{L(60)}{L(70)}</span>;
  if (kind === "tabs" || kind === "topbar") return <span className="wf-sk row">{L(18, "violet")}{L(14)}{L(16)}{L(12)}</span>;
  if (kind === "list") return <span className="wf-sk col">{L(95, "cyan")}{L(90)}{L(92)}{L(88)}{L(90)}</span>;
  if (kind === "cards") return <span className="wf-sk grid2"><b /><b /><b /><b /></span>;
  if (kind === "form") return <span className="wf-sk col"><em /><em /><em className="off" /></span>;
  if (kind === "chat") return <span className="wf-sk col">{L(60)}{L(50, "mint")}{L(65)}</span>;
  if (kind === "metrics") return <span className="wf-sk col">{L(80, "amber")}{L(55, "mint")}{L(95, "coral")}</span>;
  if (kind === "actions" || kind === "cmd") return <span className="wf-sk row"><u /><u className="p" /><u /></span>;
  if (kind === "stage") return <span className="wf-sk stg">▶</span>;
  return <span className="wf-sk rough" />;
}

const pc = (v: number, n: number) => `${(v / n) * 100}%`;
const place = (r: Rect, cols: number, rows: number): CSSProperties => ({ left: pc(r.x, cols), top: pc(r.y, rows), width: pc(r.w, cols), height: pc(r.h, rows) });

export type CanvasProps = {
  cols: number; rows: number; boxes: readonly Box[]; selId: string | null; readOnly: boolean;
  overlaps: ReadonlySet<string>; pockets: readonly Rect[];
  /** Diff vs built (U3): box id -> what differs in the build. */
  diffs?: ReadonlyMap<string, string>;
  /** Every note per box id, joined into the badge `title` so the full text is one hover away. */
  diffNotes?: ReadonlyMap<string, readonly string[]>;
  /** Dimmed background screenshot of the captured screen behind the grid. */
  captureBgUrl?: string;
  onSelect: (id: string) => void; onDelete: (id: string) => void;
  onRect: (id: string, r: Rect, verb: "Moved" | "Resized") => void;
  onDraw: (r: Rect) => void; onDrop: (kind: GridKind, x: number, y: number) => void;
  onFill: (i: number) => void; onPull: (i: number) => void;
};

type Drag = { mode: DragMode; id?: string; c0: [number, number]; o: Rect; now: Rect };

export default function WireframeCanvas(p: CanvasProps) {
  const { cols, rows, boxes, readOnly } = p;
  const wrapRef = useRef<HTMLDivElement>(null), gridRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [drop, setDrop] = useState(false);

  useLayoutEffect(() => {
    const w = wrapRef.current; if (!w) return;
    const fit = () => setSize(fitSize(w.clientWidth, w.clientHeight, cols, rows));
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(fit); ro.observe(w); return () => ro.disconnect();
  }, [cols, rows]);
  useEffect(() => { setDrag(null); }, [cols, rows, readOnly]);

  // Snap against the inner (border-excluded) rect: the phone frame has a 7px border, and boxes are placed inside it.
  const cell = (e: { clientX: number; clientY: number }): [number, number] => {
    const g = gridRef.current!;
    return cellAt(e.clientX, e.clientY, innerRect(g.getBoundingClientRect(), g), cols, rows);
  };

  const down = (e: RPtr<HTMLDivElement>) => {
    if (readOnly || e.button) return;
    const t = e.target as HTMLElement;
    if (t.closest("button,input,select,textarea,.wf-pkt")) return;
    const c = cell(e), bx = t.closest<HTMLElement>("[data-box]");
    if (bx) {
      const b = boxes.find((x) => x.id === bx.dataset.box); if (!b) return;
      const o = { x: b.x, y: b.y, w: b.w, h: b.h };
      setDrag({ mode: t.closest(".wf-rh") ? "size" : "move", id: b.id, c0: c, o, now: o });
      bx.focus({ preventScroll: true }); // keep keyboard shortcuts (arrows, Delete, undo) live after a mouse gesture
    } else setDrag({ mode: "draw", c0: c, o: { x: c[0], y: c[1], w: 1, h: 1 }, now: { x: c[0], y: c[1], w: 1, h: 1 } });
    gridRef.current?.setPointerCapture?.(e.pointerId); e.preventDefault();
  };
  const move = (e: RPtr<HTMLDivElement>) => {
    if (!drag) return;
    setDrag({ ...drag, now: dragRect(drag.mode, drag.o, drag.c0, cell(e), cols, rows) });
  };
  const up = () => {
    if (!drag) return; const d = drag; setDrag(null);
    if (d.mode === "draw") { if (drawOk(d.now)) p.onDraw(d.now); return; }
    if (!d.id) return;
    if (d.now.x !== d.o.x || d.now.y !== d.o.y || d.now.w !== d.o.w || d.now.h !== d.o.h) p.onRect(d.id, d.now, d.mode === "move" ? "Moved" : "Resized");
    else p.onSelect(d.id);
  };

  const boxKey = (e: RKey<HTMLDivElement>, b: Box) => {
    if (readOnly || (e.target as HTMLElement).closest("input,textarea,select")) return;
    if (e.key === "Enter" || e.key === " ") { if ((e.target as HTMLElement).closest("button")) return; e.preventDefault(); p.onSelect(b.id); return; }
    const k = keyEdit(e.key, e.shiftKey, b, cols, rows); if (!k) return;
    e.preventDefault();
    if (k.type === "delete") p.onDelete(b.id); else p.onRect(b.id, k.rect, e.shiftKey ? "Resized" : "Moved");
  };

  // Box keys also work when focus is not on a box (after a click on the canvas, anywhere inside the station).
  const selRef = useRef(p); selRef.current = p;
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const q = selRef.current, t = e.target as HTMLElement | null;
      if (e.defaultPrevented || q.readOnly || !q.selId || e.ctrlKey || e.metaKey || e.altKey) return;
      if (!inStation(wrapRef.current?.closest(".wf-station"), t)) return; // keys in controls outside the station keep their default behaviour
      if (t?.closest?.("input,textarea,select,[contenteditable],[data-box],.wf-stamp,.wf-btn,.wf-segc")) return;
      const b = q.boxes.find((x) => x.id === q.selId); if (!b) return;
      const k = keyEdit(e.key, e.shiftKey, b, q.cols, q.rows); if (!k) return;
      e.preventDefault();
      if (k.type === "delete") q.onDelete(b.id); else q.onRect(b.id, k.rect, e.shiftKey ? "Resized" : "Moved");
    };
    document.addEventListener("keydown", h); return () => document.removeEventListener("keydown", h);
  }, []);

  const gridStyle = { "--cols": cols, "--rows": rows, ...(size ? size : { width: "100%", aspectRatio: `${cols}/${rows}` }) } as unknown as CSSProperties;
  return (
    <div className="wf-wrap" ref={wrapRef}>
      <div
        ref={gridRef} id="wfGrid" data-testid="wf-grid" aria-label="Wireframe canvas" style={gridStyle}
        className={`wf-grid${cols === 12 ? " phone" : ""}${readOnly ? " ro" : ""}${drop ? " drop" : ""}`}
        onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={() => setDrag(null)}
        onDragOver={(e) => { if (readOnly) return; e.preventDefault(); setDrop(true); }} onDragLeave={() => setDrop(false)}
        onDrop={(e) => {
          e.preventDefault(); setDrop(false); if (readOnly) return;
          const kind = stampKind(e.dataTransfer.getData("text/plain")); if (!kind) return;
          const [x, y] = cell(e); p.onDrop(kind, x, y);
        }}
      >
        {p.captureBgUrl ? (
          <img
            className="wf-capture-bg"
            data-testid="wf-capture-bg"
            src={p.captureBgUrl}
            alt=""
            aria-hidden="true"
            draggable={false}
          />
        ) : null}
        {p.pockets.map((k, i) => (
          <div key={`${k.x},${k.y},${k.w},${k.h}`} className="wf-pkt" data-testid="wf-pocket" style={place(k, cols, rows)}>
            <span className="wf-xs">Empty {k.w}×{k.h}</span>
            <span className="wf-rw center">
              <button type="button" className="wf-btn sm warn" onClick={() => p.onFill(i)}>+ Box here</button>
              <button type="button" className="wf-btn sm" onClick={() => p.onPull(i)}>Pull neighbour</button>
            </span>
          </div>
        ))}
        {boxes.map((src) => {
          const live = drag?.id === src.id ? drag.now : src, b = { ...src, ...live };
          const a = archOf(b.kind), on = p.selId === b.id;
          return (
            <div
              key={b.id} data-box={b.id} title={`Box: ${b.title}`}
              className={`wf-box${on ? " on" : ""}${p.overlaps.has(b.id) ? " ovl" : ""}${p.diffs?.has(b.id) ? " dif" : ""}${drag?.id === b.id ? " live" : ""}`}
              style={{ ...place(b, cols, rows), "--kc": `var(--wf-${a[4]})` } as CSSProperties}
              {...(readOnly ? {} : { role: "button", tabIndex: 0, "aria-label": `Box ${b.title}`, "aria-pressed": on, onKeyDown: (e: RKey<HTMLDivElement>) => boxKey(e, src), onFocus: () => p.onSelect(b.id) })}
            >
              <div className="wf-bh">
                <i className="wf-grip" /><b className="wf-ell">{b.title}</b>{p.diffs?.has(b.id) ? <span className="wf-diff" data-testid="wf-diff-note" title={(p.diffNotes?.get(b.id) ?? [p.diffs.get(b.id)]).join("; ")}>≠<span className="wf-dt"> {p.diffs.get(b.id)}</span></span> : null}<span className="wf-xs dim wf-sz">{b.w}×{b.h}</span>
                {!readOnly && <button type="button" className="wf-x" aria-label={`Delete ${b.title}`} onClick={() => p.onDelete(b.id)}>×</button>}
              </div>
              <div className="wf-bb">
                <Sketch kind={b.kind} />
                {b.intent ? <span className="wf-note">{b.intent}</span> : null}
                {b.steer.length ? <span className="wf-tags">{b.steer.map((t) => <em key={t}>{t}</em>)}</span> : null}
              </div>
              {!readOnly && <span className="wf-rh" aria-hidden="true" />}
            </div>
          );
        })}
        {drag?.mode === "draw" && <div className="wf-ghost" style={place(drag.now, cols, rows)} />}
      </div>
    </div>
  );
}
