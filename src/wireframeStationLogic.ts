// Wireframe station logic (@Dra U2): pure grid math, snap, pockets, export/import, reducer with undo, persistence.
// No DOM, no React. Ports STR_WF from the stations mock (ARCH, STEER, pockets, firstFit, pullInto, wfBrief, wfJSON).
import { GRID_STEER, validateWireframeGrid, type GridKind, type GridSteer, type WireframeGrid } from "./wireframeGrid";
import { WIREFRAME_SAMPLES, sampleById } from "./wireframeSamples";

export type Box = { id: string; title: string; kind: GridKind; x: number; y: number; w: number; h: number; intent: string; steer: GridSteer[]; /** Kebab-case screen of a block-tree spec that refines this box (wireframeGrid GridBox.screenId). */ screenId?: string };
export type Rect = { x: number; y: number; w: number; h: number };
export type Riff = { id: string; model: string; name: string; note: string; boxes: Box[] };
/** A saved layout. name/cols/rows ride with the boxes so an import into another grid size restores whole. */
export type Version = { v: number; label: string; boxes: Box[]; name: string; cols: number; rows: number; riffs?: Riff[] };
export type ScreenData = { name: string; cols: number; rows: number; boxes: Box[]; versions: Version[]; riffs: Riff[]; pinned: boolean; ver: number | null };

/** Box kinds as the stamp palette: [kind, label, default w, default h, colour token]. Mock ARCH order. */
export const ARCH: readonly (readonly [GridKind, string, number, number, string])[] = [
  ["nav", "Nav rail", 4, 10, "violet"], ["tabs", "Tabs", 12, 2, "violet"], ["topbar", "Top bar", 24, 2, "violet"], ["list", "List", 6, 8, "cyan"],
  ["cards", "Cards", 8, 5, "cyan"], ["form", "Form, toggles", 8, 5, "mint"], ["chat", "Chat", 6, 7, "mint"], ["actions", "Action bar", 10, 2, "mint"],
  ["metrics", "Metrics", 8, 4, "amber"], ["cmd", "Command strip", 10, 2, "amber"], ["stage", "Stage", 10, 8, "coral"], ["rough", "Rough idea", 6, 4, "muted"],
];
export const archOf = (k: string) => ARCH.find((a) => a[0] === k) ?? ARCH[ARCH.length - 1];
export const STEER: readonly GridSteer[] = GRID_STEER;
export const MIN_SIZE = 2;
export const POCKET_MIN_W = 3;
export const POCKET_MIN_H = 2;
export const POCKET_MAX = 4;

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const clone = <T,>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

// ---------- grid math ----------

/** Grid cell under a pointer, clamped inside the grid. Cell = snap unit. */
export function cellAt(clientX: number, clientY: number, rect: { left: number; top: number; width: number; height: number }, cols: number, rows: number): [number, number] {
  if (rect.width <= 0 || rect.height <= 0) return [0, 0];
  return [clamp(Math.floor(((clientX - rect.left) / rect.width) * cols), 0, cols - 1), clamp(Math.floor(((clientY - rect.top) / rect.height) * rows), 0, rows - 1)];
}

/** Fit a cols:rows grid into a wrapper (after padding), keeping the aspect ratio. Mock wfSize. */
export function fitSize(wrapW: number, wrapH: number, cols: number, rows: number): { width: number; height: number } {
  const W = wrapW - 16, H = wrapH - 16, r = cols / rows;
  let wd = W, ht = W / r;
  if (ht > H) { ht = H; wd = H * r; }
  return { width: Math.max(120, Math.floor(wd)), height: Math.max(80, Math.floor(ht)) };
}

export type DragMode = "move" | "size" | "draw";
/** The rect a drag produces. move/size use the box's origin rect `o`; draw uses the two corner cells. Snapped and clamped. */
export function dragRect(mode: DragMode, o: Rect, c0: readonly [number, number], c: readonly [number, number], cols: number, rows: number): Rect {
  const dx = c[0] - c0[0], dy = c[1] - c0[1];
  if (mode === "move") return { x: clamp(o.x + dx, 0, cols - o.w), y: clamp(o.y + dy, 0, rows - o.h), w: o.w, h: o.h };
  if (mode === "size") {
    const wMax = Math.max(1, cols - o.x), hMax = Math.max(1, rows - o.y); // never past the edge from the existing origin
    return { x: o.x, y: o.y, w: clamp(o.w + dx, Math.min(MIN_SIZE, wMax), wMax), h: clamp(o.h + dy, Math.min(MIN_SIZE, hMax), hMax) };
  }
  return { x: Math.min(c[0], c0[0]), y: Math.min(c[1], c0[1]), w: Math.abs(dx) + 1, h: Math.abs(dy) + 1 };
}
export const drawOk = (r: Rect) => r.w >= MIN_SIZE && r.h >= MIN_SIZE;

/** Keyboard on a focused box: arrows move one cell, shift+arrows resize, Delete/Backspace deletes. Null if not ours. */
export type KeyEdit = { type: "rect"; rect: Rect } | { type: "delete" };
export function keyEdit(key: string, shift: boolean, o: Rect, cols: number, rows: number): KeyEdit | null {
  if (key === "Delete" || key === "Backspace") return { type: "delete" };
  const d: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
  const v = d[key]; if (!v) return null;
  const z: readonly [number, number] = [0, 0];
  return { type: "rect", rect: dragRect(shift ? "size" : "move", o, z, v, cols, rows) };
}

/** The pointer-snap rect: the grid's inner box, border excluded (the phone frame has a 7px border; boxes are placed inside it). */
export function innerRect(r: { left: number; top: number; width: number; height: number }, el: { clientLeft: number; clientTop: number; clientWidth: number; clientHeight: number }) {
  return { left: r.left + el.clientLeft, top: r.top + el.clientTop, width: el.clientWidth || r.width, height: el.clientHeight || r.height };
}
/** A dragged stamp's kind, or null when the dropped text is not one of ours. */
export const stampKind = (text: string): GridKind | null => (text.startsWith("stamp:") ? ARCH.find((a) => a[0] === text.slice(6))?.[0] ?? null : null);
/** What Copy of the spec JSON is allowed to ship: the export of these boxes, run through the validator. */
export const specErrors = (name: string, cols: number, rows: number, boxes: readonly Box[]): string[] => validateWireframeGrid(toGrid(name, cols, rows, boxes)).errors;
export const boxesLabel = (n: number) => `${n} box${n === 1 ? "" : "es"}`;

export const overlapIds = (bs: readonly Box[]): Set<string> => {
  const s = new Set<string>();
  bs.forEach((a, i) => bs.forEach((b, j) => { if (i < j && a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) { s.add(a.id); s.add(b.id); } }));
  return s;
};

function occ(cols: number, rows: number, boxes: readonly Rect[]): number[][] {
  const g = Array.from({ length: rows }, () => Array<number>(cols).fill(0));
  boxes.forEach((b) => { for (let y = Math.max(0, b.y); y < Math.min(rows, b.y + b.h); y++) for (let x = Math.max(0, b.x); x < Math.min(cols, b.x + b.w); x++) g[y][x]++; });
  return g;
}

/** Empty rectangles at least 3x2, largest-first scan order as the mock (row-major), capped at 4. */
export function pockets(cols: number, rows: number, boxes: readonly Rect[]): Rect[] {
  const g = occ(cols, rows, boxes), seen = g.map((r) => r.map(() => false)), out: Rect[] = [];
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) {
    if (g[y][x] || seen[y][x]) continue;
    let w = 0; while (x + w < cols && !g[y][x + w] && !seen[y][x + w]) w++;
    let h = 1; while (y + h < rows && Array.from({ length: w }, (_, i) => i).every((i) => !g[y + h][x + i] && !seen[y + h][x + i])) h++;
    for (let yy = y; yy < y + h; yy++) for (let xx = x; xx < x + w; xx++) seen[yy][xx] = true;
    if (w >= POCKET_MIN_W && h >= POCKET_MIN_H) out.push({ x, y, w, h });
  }
  return out.slice(0, POCKET_MAX);
}

/** Percent of the grid the boxes use (overlap double counts, like the mock). */
export const usedPct = (cols: number, rows: number, boxes: readonly Rect[]) => Math.min(100, Math.round(boxes.reduce((t, b) => t + b.w * b.h, 0) / (cols * rows) * 100));

/** First empty spot for a w×h box (row-major), else the first pocket, else the origin. */
export function firstFit(cols: number, rows: number, boxes: readonly Rect[], w: number, h: number): Rect {
  w = Math.min(w, cols); h = Math.min(h, rows);
  const g = occ(cols, rows, boxes);
  for (let y = 0; y + h <= rows; y++) for (let x = 0; x + w <= cols; x++) {
    let ok = true;
    for (let yy = y; yy < y + h && ok; yy++) for (let xx = x; xx < x + w; xx++) if (g[yy][xx]) { ok = false; break; }
    if (ok) return { x, y, w, h };
  }
  const p = pockets(cols, rows, boxes)[0];
  return p ?? { x: 0, y: 0, w, h };
}

/** Stretch the box that touches a pocket into it. Mutates the box in `boxes`; returns it, or null if none lines up. */
export function pullInto(boxes: Box[], p: Rect): Box | null {
  const cand = boxes.find((b) => b.x + b.w === p.x && b.y <= p.y && b.y + b.h >= p.y + p.h) || boxes.find((b) => b.y + b.h === p.y && b.x <= p.x && b.x + b.w >= p.x + p.w)
    || boxes.find((b) => b.x === p.x + p.w && b.y <= p.y && b.y + b.h >= p.y + p.h) || boxes.find((b) => b.y === p.y + p.h && b.x <= p.x && b.x + b.w >= p.x + p.w)
    || boxes.find((b) => (b.x + b.w === p.x || b.x === p.x + p.w) && b.y < p.y + p.h && p.y < b.y + b.h) || boxes.find((b) => (b.y + b.h === p.y || b.y === p.y + p.h) && b.x < p.x + p.w && p.x < b.x + b.w);
  if (!cand) return null;
  if (cand.x + cand.w === p.x) cand.w += p.w; else if (cand.x === p.x + p.w) { cand.x = p.x; cand.w += p.w; }
  else if (cand.y + cand.h === p.y) cand.h += p.h; else { cand.y = p.y; cand.h += p.h; }
  return cand;
}

// ---------- export / import ----------

export function toGrid(name: string, cols: number, rows: number, boxes: readonly Box[]): WireframeGrid {
  return { screen: name || "Screen", grid: [cols, rows], boxes: boxes.map((b) => ({ title: b.title.trim() || "Box", kind: b.kind, x: b.x, y: b.y, w: b.w, h: b.h, intent: b.intent, steer: [...b.steer], ...(b.screenId ? { screenId: b.screenId } : null) })) };
}
/** Spec JSON, exactly the mock's wfJSON (1-space indent). Passes validateWireframeGrid when the screen has at least one box. */
export const exportJSON = (name: string, cols: number, rows: number, boxes: readonly Box[]) => JSON.stringify(toGrid(name, cols, rows, boxes), null, 1);

/** Agent brief text, the mock's wfBrief. */
export function exportBrief(name: string, cols: number, rows: number, boxes: readonly Box[]): string {
  const lines = boxes.slice().sort((a, b) => a.y - b.y || a.x - b.x).map((b, i) =>
    `${i + 1}. ${b.title} (${archOf(b.kind)[1].toLowerCase()}): columns ${b.x + 1}–${b.x + b.w}, rows ${b.y + 1}–${b.y + b.h}.${b.intent ? " " + b.intent : ""}${b.steer.length ? " Steer: " + b.steer.join(", ").toLowerCase() + "." : ""}`);
  const pk = pockets(cols, rows, boxes);
  return `Screen: ${name} (${cols === 12 ? "phone" : "desktop"}, ${cols} × ${rows} grid). This is the direction, not a pixel spec. Keep the boxes where they are and fill them with the cockpit’s parts.\n` + lines.join("\n") +
    (pk.length ? `\nEmpty space to use or explain: ${pk.map((p) => `columns ${p.x + 1}–${p.x + p.w}, rows ${p.y + 1}–${p.y + p.h}`).join("; ")}.` : "\nNo empty space left.");
}

function withIds(g: WireframeGrid): Box[] {
  return g.boxes.map((b, i) => ({ id: `b${i + 1}`, title: b.title, kind: b.kind, x: b.x, y: b.y, w: b.w, h: b.h, intent: b.intent, steer: [...b.steer], ...(b.screenId ? { screenId: b.screenId } : null) }));
}

export type ImportResult = { ok: true; name: string; cols: number; rows: number; boxes: Box[] } | { ok: false; errors: string[] };
/** Import path: JSON text (or object) in the export shape. Validated with validateWireframeGrid; nothing is applied on failure. */
export function parseImport(input: unknown): ImportResult {
  let g = input;
  if (typeof input === "string") { try { g = JSON.parse(input); } catch (e) { return { ok: false, errors: [`invalid JSON: ${(e as Error).message}`] }; } }
  const v = validateWireframeGrid(g);
  if (!v.ok) return { ok: false, errors: v.errors };
  const w = g as WireframeGrid;
  return { ok: true, name: w.screen, cols: w.grid[0], rows: w.grid[1], boxes: withIds(w) };
}

// ---------- state, reducer, undo ----------

export function sampleData(id: string): ScreenData {
  const s = sampleById(id);
  if (!s) return { name: id, cols: 24, rows: 16, boxes: [], versions: [], riffs: [], pinned: false, ver: null };
  return { name: s.label, cols: s.grid.grid[0], rows: s.grid.grid[1], boxes: withIds(s.grid), versions: [], riffs: [], pinned: false, ver: null };
}
export const screenLabel = (id: string) => sampleById(id)?.label ?? id;
export const sampleIds = () => WIREFRAME_SAMPLES.map((s) => s.id);

export type State = { data: ScreenData; sel: string | null; past: ScreenData[]; toast: { n: number; msg: string } | null };
export const initState = (data: ScreenData): State => ({ data, sel: data.boxes[0]?.id ?? null, past: [], toast: null });
const HIST_MAX = 50;

export type Action =
  | { type: "select"; id: string | null }
  | { type: "add"; kind: GridKind; id: string; at?: [number, number] }
  | { type: "draw"; id: string; rect: Rect }
  | { type: "setRect"; id: string; rect: Rect; verb: "Moved" | "Resized" }
  | { type: "delete"; id: string }
  | { type: "title"; id: string; value: string }
  | { type: "kind"; id: string; value: GridKind }
  | { type: "intent"; id: string; value: string }
  | { type: "tag"; id: string; tag: GridSteer }
  | { type: "fill"; index: number; id: string }
  | { type: "pull"; index: number }
  | { type: "save" }
  | { type: "version"; v: number }
  | { type: "adopt"; riffId: string }
  | { type: "import"; name: string; cols: number; rows: number; boxes: Box[] }
  | { type: "seed"; boxes: Box[] }
  | { type: "pin" }
  | { type: "undo" }
  | { type: "dismissToast" }
  | { type: "hydrate"; data: ScreenData; toast?: string };

export const freshId = (boxes: readonly Box[]): string => { const used = new Set(boxes.map((b) => b.id)); let n = boxes.length + 1; while (used.has(`u${n}`)) n++; return `u${n}`; };

/** Stored version ids at or above this are dropped on load, leaving headroom for new ids. */
export const VERSION_ID_MAX = Number.MAX_SAFE_INTEGER - 1000;
export function reduce(s: State, a: Action): State {
  if (a.type === "select") return s.sel === a.id ? s : { ...s, sel: a.id };
  if (a.type === "dismissToast") return s.toast ? { ...s, toast: null } : s;
  if (a.type === "hydrate") {
    const valid = parseScreenData(a.data);
    if (!valid) return s;
    const data = clone(valid);
    const sel = data.boxes.some((b) => b.id === s.sel) ? s.sel : (data.boxes[0]?.id ?? null);
    return {
      data,
      sel,
      past: a.toast ? [...s.past, s.data].slice(-HIST_MAX) : [],
      toast: a.toast ? { n: (s.toast?.n ?? 0) + 1, msg: a.toast } : s.toast,
    };
  }
  if (a.type === "undo") {
    if (!s.past.length) return s;
    const data = s.past[s.past.length - 1];
    return { data, past: s.past.slice(0, -1), sel: data.boxes.some((b) => b.id === s.sel) ? s.sel : null, toast: { n: (s.toast?.n ?? 0) + 1, msg: "Undone." } };
  }
  const d = clone(s.data); let sel = s.sel; let msg = "";
  const box = (id: string) => d.boxes.find((b) => b.id === id);
  const nextV = () => Math.max(0, ...d.versions.map((h) => h.v)) + 1; // loader keeps ids below VERSION_ID_MAX; the guard below stops allocation at MAX_SAFE_INTEGER
  if ((a.type === "save" || a.type === "adopt" || a.type === "import") && Math.max(0, ...d.versions.map((h) => h.v)) + 1 >= Number.MAX_SAFE_INTEGER) return s;
  switch (a.type) {
    case "add": {
      const ar = archOf(a.kind); let r: Rect;
      if (a.at) r = { x: Math.min(a.at[0], d.cols - Math.min(ar[2], d.cols)), y: Math.min(a.at[1], d.rows - Math.min(ar[3], d.rows)), w: Math.min(ar[2], d.cols), h: Math.min(ar[3], d.rows) };
      else r = firstFit(d.cols, d.rows, d.boxes, ar[2], ar[3]);
      d.boxes.push({ id: a.id, title: ar[1], kind: a.kind, ...r, intent: "", steer: [] }); sel = a.id; msg = `Added ${/^[aeiou]/i.test(ar[1]) ? "an" : "a"} ${ar[1].toLowerCase()} box.`; break;
    }
    case "draw": {
      if (!drawOk(a.rect)) return s;
      d.boxes.push({ id: a.id, title: "New box", kind: "rough", ...a.rect, intent: "", steer: [] }); sel = a.id; msg = `Drew a ${a.rect.w}×${a.rect.h} box. Name it and say what goes there.`; break;
    }
    case "setRect": {
      const b = box(a.id); if (!b) return s;
      const r = a.rect;
      let x: number, y: number, w: number, h: number;
      if (a.verb === "Resized") { x = clamp(r.x, 0, d.cols - 1); y = clamp(r.y, 0, d.rows - 1); w = clamp(r.w, 1, d.cols - x); h = clamp(r.h, 1, d.rows - y); } // resize keeps the origin
      else { w = clamp(r.w, 1, d.cols); h = clamp(r.h, 1, d.rows); x = clamp(r.x, 0, d.cols - w); y = clamp(r.y, 0, d.rows - h); }
      if (b.x === x && b.y === y && b.w === w && b.h === h) return { ...s, sel: a.id };
      Object.assign(b, { x, y, w, h }); sel = a.id; msg = `${a.verb} “${b.title}” to ${b.w}×${b.h} at ${b.x + 1},${b.y + 1}.`; break;
    }
    case "delete": {
      const b = box(a.id); if (!b) return s;
      d.boxes.splice(d.boxes.indexOf(b), 1); if (sel === a.id) sel = null; msg = `Deleted “${b.title}”.`; break;
    }
    case "title": { const b = box(a.id); if (!b || b.title === a.value) return s; b.title = a.value; msg = `Renamed the box to “${a.value}”.`; if (!a.value) b.title = "Box"; break; }
    case "kind": { const b = box(a.id); if (!b || b.kind === a.value) return s; b.kind = a.value; msg = `Box is now a ${archOf(a.value)[1].toLowerCase()}.`; break; }
    case "intent": { const b = box(a.id); if (!b || b.intent === a.value) return s; b.intent = a.value; msg = "Intent saved on the box."; break; }
    case "tag": {
      const b = box(a.id); if (!b) return s; const on = b.steer.includes(a.tag);
      b.steer = on ? b.steer.filter((t) => t !== a.tag) : [...b.steer, a.tag];
      msg = on ? `Removed “${a.tag}”.` : `Tagged “${b.title}”: ${a.tag.toLowerCase()}.`; break;
    }
    case "fill": {
      const p = pockets(d.cols, d.rows, d.boxes)[a.index]; if (!p) return s;
      d.boxes.push({ id: a.id, title: "New box", kind: "rough", ...p, intent: "", steer: [] }); sel = a.id; msg = `Added a box in the ${p.w}×${p.h} empty space.`; break;
    }
    case "pull": {
      const p = pockets(d.cols, d.rows, d.boxes)[a.index]; if (!p) return s;
      const t = pullInto(d.boxes, p); if (!t) return { ...s, toast: { n: (s.toast?.n ?? 0) + 1, msg: "No box lines up with that space. Use + Box here instead." } };
      sel = t.id; msg = `Stretched “${t.title}” into the empty space.`; break;
    }
    case "save": { const v = nextV(); d.versions.push({ v, label: "Saved by you", boxes: clone(d.boxes), name: d.name, cols: d.cols, rows: d.rows }); d.ver = v; msg = "Saved this layout as a version."; break; }
    case "version": {
      const h = d.versions.find((x) => x.v === a.v); if (!h) return s;
      d.boxes = clone(h.boxes); d.name = h.name; if (h.cols !== d.cols || h.rows !== d.rows) { d.cols = h.cols; d.rows = h.rows; d.riffs = clone(h.riffs ?? []); } else if (h.riffs) d.riffs = clone(h.riffs); d.ver = h.v; if (!d.boxes.some((b) => b.id === sel)) sel = null; msg = `Flipped back to v${h.v}: ${h.label}.`; break;
    }
    case "adopt": {
      const r = d.riffs.find((x) => x.id === a.riffId); if (!r) return s;
      const v = nextV(); d.versions.push({ v, label: `Before ${r.model}’s riff`, boxes: clone(d.boxes), name: d.name, cols: d.cols, rows: d.rows });
      d.boxes = clone(r.boxes); d.ver = v; sel = d.boxes[0]?.id ?? null; msg = `Using ${r.model}’s layout. Your old one is in Versions.`; break;
    }
    case "import": {
      const v = nextV(); d.versions.push({ v, label: "Before import", boxes: clone(s.data.boxes), name: s.data.name, cols: s.data.cols, rows: s.data.rows, riffs: clone(s.data.riffs) });
      if (a.cols !== d.cols || a.rows !== d.rows) d.riffs = []; // riffs are drawn on the old grid; the snapshot above keeps them for restore
      d.name = a.name; d.cols = a.cols; d.rows = a.rows; d.boxes = clone(a.boxes); d.ver = v; sel = d.boxes[0]?.id ?? null; msg = `Imported ${boxesLabel(a.boxes.length)}. Your old layout is in Versions.`; break;
    }
    case "seed": {
      if (d.boxes.length || !a.boxes.length) return s;
      d.boxes = clone(a.boxes);
      sel = d.boxes[0]?.id ?? null;
      msg = `Seeded ${boxesLabel(d.boxes.length)} from the captured screen.`;
      break;
    }
    case "pin": d.pinned = !d.pinned; msg = d.pinned ? `Pinned ${d.name} as the layout. Agents build to these boxes now.` : "Layout unpinned."; break;
  }
  return { data: d, sel, past: [...s.past, s.data].slice(-HIST_MAX), toast: { n: (s.toast?.n ?? 0) + 1, msg } };
}

// ---------- persistence (localStorage v1; a server store is a later unit) ----------

export const STORAGE_VERSION = 1;
export const storageKey = (project: string, screenId: string) => `vibesquad.wireframe.v${STORAGE_VERSION}:${project}:${screenId}`;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function cleanBoxes(v: unknown, cols: number, rows: number): Box[] | null {
  if (!Array.isArray(v)) return null;
  const ids = new Set<string>(); const out: Box[] = [];
  for (const b of v) {
    if (!isObj(b) || typeof b.id !== "string" || !b.id || ids.has(b.id)) return null;
    ids.add(b.id);
    out.push({ id: b.id, title: b.title as string, kind: b.kind as GridKind, x: b.x as number, y: b.y as number, w: b.w as number, h: b.h as number, intent: b.intent as string, steer: b.steer as GridSteer[], ...(b.screenId === undefined ? null : { screenId: b.screenId as string }) });
  }
  if (out.length) {
    const g = { screen: "x", grid: [cols, rows], boxes: out.map(({ id: _id, ...rest }) => rest) };
    if (!validateWireframeGrid(g).ok) return null;
  }
  return out;
}

function cleanRiffs(v: unknown, cols: number, rows: number): Riff[] | null {
  if (!Array.isArray(v)) return null;
  const out: Riff[] = [];
  for (const r of v) {
    if (!isObj(r) || typeof r.id !== "string" || typeof r.model !== "string" || typeof r.name !== "string" || typeof r.note !== "string") return null;
    const rb = cleanBoxes(r.boxes, cols, rows); if (!rb) return null;
    out.push({ id: r.id, model: r.model, name: r.name, note: r.note, boxes: rb });
  }
  return out;
}

/** True when a keyboard event target sits inside the station root (so document-level box keys ignore foreign controls). */
export const inStation = (root: { contains(n: unknown): boolean } | null | undefined, t: unknown): boolean => !!root && !!t && root.contains(t);

const knownSize = (c: number, r: number) => (c === 24 && r === 16) || (c === 12 && r === 20);
const SCREEN_ID_RE = /^[a-z][a-z0-9-]{0,63}$/;

/** Validate and normalize an arbitrary ScreenData object (from localStorage or server). Returns null on invalid shape. Never throws. */
export function parseScreenData(input: unknown): ScreenData | null {
  try { return parseScreenDataUnsafe(input); } catch { return null; }
}

function parseScreenDataUnsafe(d: unknown): ScreenData | null {
  if (!isObj(d)) return null;
  if (typeof d.name !== "string" || !d.name.trim() || !Number.isInteger(d.cols) || !Number.isInteger(d.rows)) return null;
  const cols = d.cols as number, rows = d.rows as number;
  if (!knownSize(cols, rows)) return null;
  const boxes = cleanBoxes(d.boxes, cols, rows); if (!boxes) return null;
  if (!Array.isArray(d.versions) || !Array.isArray(d.riffs) || typeof d.pinned !== "boolean") return null;
  const versions: Version[] = [];
  const seenV = new Set<number>();
  for (const h of d.versions) {
    if (!isObj(h) || typeof h.label !== "string") return null;
    // Unsafe, non-positive or duplicate ids cannot be addressed or allocated past safely: drop that snapshot only.
    if (!Number.isSafeInteger(h.v) || (h.v as number) < 1 || (h.v as number) >= VERSION_ID_MAX || seenV.has(h.v as number)) continue;
    const legacy = h.cols === undefined && h.rows === undefined;
    const vn = h.name === undefined ? d.name : h.name;
    if (typeof vn !== "string" || !vn.trim()) return null;
    let vc: number, vr: number, hb: Box[] | null;
    if (legacy) {
      // The old writer stored no dims; the snapshot may be from the other known grid (cross-grid import). Try the active grid, then the other.
      const cands: [number, number][] = [[cols, rows], ...([[24, 16], [12, 20]] as [number, number][]).filter(([c, r]) => c !== cols || r !== rows)];
      const hit = cands.map(([c, r]) => ({ c, r, b: cleanBoxes(h.boxes, c, r) })).find((x) => x.b);
      if (!hit) continue; // unrecoverable snapshot: drop it, keep the record
      vc = hit.c; vr = hit.r; hb = hit.b;
    } else {
      if (!Number.isInteger(h.cols) || !Number.isInteger(h.rows) || !knownSize(h.cols as number, h.rows as number)) return null;
      vc = h.cols as number; vr = h.rows as number; hb = cleanBoxes(h.boxes, vc, vr); if (!hb) return null;
    }
    let vrf: Riff[] | undefined;
    if (h.riffs !== undefined) { const r = cleanRiffs(h.riffs, vc, vr); if (!r) return null; vrf = r; }
    seenV.add(h.v as number);
    versions.push({ v: h.v as number, label: h.label, boxes: hb as Box[], name: vn, cols: vc, rows: vr, ...(vrf ? { riffs: vrf } : null) });
  }
  const riffs = cleanRiffs(d.riffs, cols, rows); if (!riffs) return null;
  const ver = d.ver === null ? null : Number.isSafeInteger(d.ver) ? (d.ver as number) : undefined;
  if (ver === undefined) return null;
  return { name: d.name, cols, rows, boxes, versions, riffs, pinned: d.pinned, ver };
}

/** Validate a WireframeRecord received from the server (GET, PUT, or 409 current). Never throws. */
export function parseWireframeRecord(input: unknown): WireframeRecord | null {
  try {
    if (!isObj(input)) return null;
    if (typeof input.screenId !== "string" || !SCREEN_ID_RE.test(input.screenId)) return null;
    if (!Number.isSafeInteger(input.version) || (input.version as number) < 1) return null;
    if (typeof input.etag !== "string" || !input.etag) return null;
    if (typeof input.updatedAt !== "string") return null;
    const data = parseScreenData(input.data);
    if (!data) return null;
    return {
      screenId: input.screenId,
      version: input.version as number,
      etag: input.etag,
      updatedAt: input.updatedAt,
      data,
    };
  } catch {
    return null;
  }
}

export type StoredSyncMeta = {
  dirty: boolean;
  serverVersion: number | null;
  serverEtag: string | null;
};

function parseStoredSyncMeta(text: string | null): StoredSyncMeta | null {
  if (!text) return null;
  let j: unknown; try { j = JSON.parse(text); } catch { return null; }
  if (!isObj(j) || j.v !== STORAGE_VERSION || !isObj(j.sync)) return null;
  const s = j.sync;
  const dirty = typeof s.dirty === "boolean" ? s.dirty : false;
  const serverVersion = s.serverVersion === null
    ? null
    : Number.isSafeInteger(s.serverVersion) && (s.serverVersion as number) >= 0
      ? (s.serverVersion as number)
      : null;
  const serverEtag = s.serverEtag === null ? null : typeof s.serverEtag === "string" && s.serverEtag ? s.serverEtag : null;
  return { dirty, serverVersion, serverEtag };
}

/** Parse stored text. Anything not exactly the v1 shape returns null (caller falls back to the sample). Never throws. */
export function parseStored(text: string | null): ScreenData | null {
  if (!text) return null;
  let j: unknown; try { j = JSON.parse(text); } catch { return null; }
  if (!isObj(j) || j.v !== STORAGE_VERSION || !isObj(j.data)) return null;
  return parseScreenData(j.data);
}

type Store = Pick<Storage, "getItem" | "setItem">;
const defaultStore = (): Storage | null => { try { return typeof localStorage === "undefined" ? null : localStorage; } catch { return null; } };

export function loadScreen(project: string, screenId: string, store: Store | null = defaultStore()): ScreenData {
  let raw: string | null = null;
  try { raw = store ? store.getItem(storageKey(project, screenId)) : null; } catch { raw = null; }
  return parseStored(raw) ?? sampleData(screenId);
}
export function loadScreenSyncMeta(project: string, screenId: string, store: Store | null = defaultStore()): StoredSyncMeta | null {
  let raw: string | null = null;
  try { raw = store ? store.getItem(storageKey(project, screenId)) : null; } catch { raw = null; }
  if (!parseStored(raw)) return null;
  return parseStoredSyncMeta(raw);
}
export function hasStoredScreen(project: string, screenId: string, store: Store | null = defaultStore()): boolean {
  let raw: string | null = null;
  try { raw = store ? store.getItem(storageKey(project, screenId)) : null; } catch { raw = null; }
  return parseStored(raw) !== null;
}
export function saveScreen(
  project: string,
  screenId: string,
  data: ScreenData,
  store: Store | null = defaultStore(),
  syncMeta?: StoredSyncMeta,
): boolean {
  try {
    if (!store) return false;
    const payload = syncMeta ? { v: STORAGE_VERSION, data, sync: syncMeta } : { v: STORAGE_VERSION, data };
    store.setItem(storageKey(project, screenId), JSON.stringify(payload));
    return true;
  } catch { return false; }
}

// ---------- server sync layer (localStorage cache/fallback + debounced server PUT) ----------

export type WireframeRecord = { screenId: string; version: number; etag: string; updatedAt: string; data: ScreenData };
export type SyncState = "syncing" | "synced" | "local-only" | "unsaved";
export const CONFLICT_TOAST = "Updated on another device — kept yours and saved theirs in Versions.";
export const syncChipText = (state: SyncState): string =>
  state === "synced" ? "Synced" : state === "syncing" ? "Syncing…" : state === "local-only" ? "Saved here only" : "Not saved";

export type PutWireframePrecondition =
  | { expectedVersion: number; expectedEtag?: string | null }
  | { expectedVersion?: number; expectedEtag: string };

export type WireframeSyncApi = {
  getWireframe: (project: string, screenId: string) => Promise<WireframeRecord | null>;
  putWireframe: (
    project: string,
    screenId: string,
    data: ScreenData,
    opts: PutWireframePrecondition,
  ) => Promise<WireframeRecord>;
};

const versionContentKey = (h: Version) => JSON.stringify({
  label: h.label, name: h.name, cols: h.cols, rows: h.rows, boxes: h.boxes, riffs: h.riffs ?? [],
});

/** Keep both copies on conflict: local edits stay active on canvas, both version histories are unioned (no v id collisions), and remote active layout is preserved as a Version snapshot. */
export function mergeConflict(localData: ScreenData, remoteData: ScreenData): ScreenData {
  const merged = clone(localData);
  const usedV = new Set(merged.versions.map((h) => h.v));
  const seenContent = new Set(merged.versions.map(versionContentKey));
  let maxV = Math.max(0, ...usedV);

  for (const rv of remoteData.versions) {
    const key = versionContentKey(rv);
    if (seenContent.has(key)) continue;
    let v: number;
    if (!usedV.has(rv.v) && Number.isSafeInteger(rv.v) && rv.v >= 1 && rv.v < VERSION_ID_MAX) {
      v = rv.v;
    } else {
      if (maxV + 1 >= VERSION_ID_MAX) break;
      v = ++maxV;
    }
    if (v > maxV) maxV = v;
    usedV.add(v);
    seenContent.add(key);
    merged.versions.push({ ...clone(rv), v });
  }

  const nextV = maxV + 1;
  if (nextV < VERSION_ID_MAX) {
    merged.versions.push({
      v: nextV,
      label: "From another device",
      boxes: clone(remoteData.boxes),
      name: remoteData.name,
      cols: remoteData.cols,
      rows: remoteData.rows,
      ...(remoteData.riffs.length ? { riffs: clone(remoteData.riffs) } : null),
    });
  }
  return merged;
}

export type ScreenSyncOptions = {
  project: string;
  screenId: string;
  initialData: ScreenData;
  hadLocalData?: boolean;
  api: WireframeSyncApi;
  store?: Store | null;
  debounceMs?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  maxRetries?: number;
  onData: (data: ScreenData, toast?: string) => void;
  onStatus: (status: SyncState) => void;
};

export type ScreenSyncController = {
  start: () => Promise<void>;
  save: (data: ScreenData) => void;
  flush: () => Promise<void>;
  dispose: () => void;
};

export function createScreenSync(opts: ScreenSyncOptions): ScreenSyncController {
  const { project, screenId, api, onData, onStatus } = opts;
  const store = opts.store === undefined ? defaultStore() : opts.store;
  const debounceMs = opts.debounceMs ?? 600;
  const retryBaseMs = opts.retryBaseMs ?? 1000;
  const retryMaxMs = opts.retryMaxMs ?? 30_000;
  const maxRetries = opts.maxRetries ?? 5;
  const hadLocal = opts.hadLocalData ?? hasStoredScreen(project, screenId, store);
  const storedMeta = loadScreenSyncMeta(project, screenId, store);

  let latestLocal: ScreenData = opts.initialData;
  // H1: Pre-sync drafts (hadLocal && !storedMeta) carry no sync metadata; treat as dirty with unknown serverVersion
  // so start() routes them through applyConflict (identical -> synced, else merge keeping remote as a Version).
  let localDirty = storedMeta ? storedMeta.dirty : hadLocal;
  let hydrating = false;
  let inFlight = false;
  let pendingAfterFlight = false;
  let disposed = false;
  let serverVersion: number | null = storedMeta?.serverVersion ?? null;
  let serverEtag: string | null = storedMeta?.serverEtag ?? null;
  let editSeq = 0;
  let lastLocalSaved = true;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let retryAttempt = 0;

  const setStatus = (s: SyncState) => { if (!disposed) onStatus(s); };
  const clearTimer = () => { if (timer !== null) { clearTimeout(timer); timer = null; } };
  const clearRetryTimer = () => { if (retryTimer !== null) { clearTimeout(retryTimer); retryTimer = null; } };
  const sameData = (a: ScreenData, b: ScreenData) => JSON.stringify(a) === JSON.stringify(b);
  const isTransientFlushError = (e: unknown): boolean => {
    const status = (e as { status?: unknown })?.status;
    if (typeof status !== "number") return true;
    return status >= 500 || status === 408 || status === 429;
  };
  const scheduleRetry = () => {
    if (disposed || retryAttempt >= maxRetries) return;
    clearRetryTimer();
    const delay = Math.min(retryMaxMs, retryBaseMs * (2 ** retryAttempt));
    retryAttempt++;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!disposed && localDirty) void flush();
    }, delay);
  };
  const persistLocal = (data: ScreenData, dirty: boolean): boolean => {
    const ok = saveScreen(project, screenId, data, store, { dirty, serverVersion, serverEtag });
    lastLocalSaved = ok;
    return ok;
  };
  const offlineStatus = (): SyncState => (lastLocalSaved ? "local-only" : "unsaved");

  const applyConflict = (rawRemote: unknown) => {
    clearTimer();
    clearRetryTimer();
    pendingAfterFlight = false;
    const remote = rawRemote ? parseWireframeRecord(rawRemote) : null;
    if (!remote) { setStatus(offlineStatus()); return; }
    serverVersion = remote.version;
    serverEtag = remote.etag;
    if (sameData(latestLocal, remote.data)) {
      localDirty = false;
      retryAttempt = 0;
      saveScreen(project, screenId, remote.data, store, { dirty: false, serverVersion, serverEtag });
      setStatus("synced");
      return;
    }
    const merged = mergeConflict(latestLocal, remote.data);
    latestLocal = merged;
    localDirty = true;
    const wrote = persistLocal(merged, true);
    if (!disposed) onData(merged, CONFLICT_TOAST);
    setStatus(wrote ? "local-only" : "unsaved");
    scheduleRetry();
  };

  async function flush(): Promise<void> {
    clearTimer();
    clearRetryTimer();
    if (disposed || hydrating) return;
    if (inFlight) { pendingAfterFlight = true; return; }
    inFlight = true;
    pendingAfterFlight = false;
    const flushSeq = editSeq;
    const snapshot = latestLocal;
    setStatus("syncing");
    try {
      const rawSaved = await api.putWireframe(project, screenId, snapshot, {
        expectedVersion: serverVersion ?? 0,
        expectedEtag: serverEtag,
      });
      if (disposed) return;
      inFlight = false;
      const saved = parseWireframeRecord(rawSaved);
      if (!saved) {
        if (editSeq !== flushSeq || pendingAfterFlight) {
          pendingAfterFlight = false;
          await flush();
          return;
        }
        setStatus(offlineStatus());
        return;
      }
      serverVersion = saved.version;
      serverEtag = saved.etag;
      if (editSeq !== flushSeq || pendingAfterFlight) {
        persistLocal(latestLocal, true);
        pendingAfterFlight = false;
        await flush();
        return;
      }
      localDirty = false;
      retryAttempt = 0;
      saveScreen(project, screenId, snapshot, store, { dirty: false, serverVersion, serverEtag });
      setStatus("synced");
    } catch (e: unknown) {
      inFlight = false;
      if (disposed) return;
      const err = e as { code?: unknown; current?: unknown };
      if (err?.code === "CONFLICT") {
        applyConflict(err.current ?? null);
        return;
      }
      if (editSeq !== flushSeq || pendingAfterFlight) {
        pendingAfterFlight = false;
        await flush();
        return;
      }
      setStatus(offlineStatus());
      if (isTransientFlushError(e)) scheduleRetry();
    }
  }

  async function start(): Promise<void> {
    if (disposed) return;
    retryAttempt = 0;
    clearRetryTimer();
    hydrating = true;
    setStatus("syncing");
    try {
      const rawRemote = await api.getWireframe(project, screenId);
      if (disposed) return;
      hydrating = false;
      if (rawRemote !== null) {
        const remote = parseWireframeRecord(rawRemote);
        if (!remote) {
          setStatus(offlineStatus());
          return;
        }
        if (!localDirty) {
          serverVersion = remote.version;
          serverEtag = remote.etag;
          saveScreen(project, screenId, remote.data, store, { dirty: false, serverVersion, serverEtag });
          const changed = !sameData(latestLocal, remote.data);
          latestLocal = remote.data;
          if (changed) onData(remote.data);
          setStatus("synced");
        } else {
          const matchesLastAck = serverVersion !== null
            && remote.version === serverVersion
            && (serverEtag === null || remote.etag === serverEtag);
          if (matchesLastAck) {
            serverEtag = remote.etag;
            await flush();
          } else {
            applyConflict(remote);
          }
        }
        return;
      }
      serverVersion = 0;
      serverEtag = null;
      if (hadLocal || localDirty) {
        await flush();
      } else {
        setStatus("synced");
      }
    } catch {
      hydrating = false;
      if (!disposed) setStatus(offlineStatus());
    }
  }

  function save(data: ScreenData): void {
    if (disposed) return;
    editSeq++;
    retryAttempt = 0;
    clearRetryTimer();
    latestLocal = data;
    localDirty = true;
    persistLocal(data, true);
    setStatus("syncing");
    clearTimer();
    timer = setTimeout(() => { timer = null; void flush(); }, debounceMs);
  }

  function dispose(): void {
    disposed = true;
    clearTimer();
    clearRetryTimer();
  }

  return { start, save, flush, dispose };
}


/** Dev seam helpers for `?wireframe[=<project>][&screen=<id>]` (deleted with the seam when D-6 registers the descriptor). */
export function wireframeProjectFromSearch(search: string, fallback = "vibesquad"): string {
  const v = new URLSearchParams(search).get("wireframe");
  return v && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(v) ? v : fallback;
}
export function wireframeScreenFromSearch(search: string): string | undefined {
  const v = new URLSearchParams(search).get("screen");
  return v && /^[a-z][a-z0-9-]{0,63}$/.test(v) ? v : undefined;
}

// ---------- screen <-> mock artifact link persistence (localStorage, non-destructive) ----------

export const MOCK_LINK_STORAGE_VERSION = 1;
export const mockLinkStorageKey = (project: string) => `vibesquad.wireframe.mockLink.v${MOCK_LINK_STORAGE_VERSION}:${project}`;
const MOCK_ARTIFACT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

export function loadMockLinks(project: string, store: Store | null = defaultStore()): Record<string, string> {
  if (!store || !project) return {};
  try {
    const raw = store.getItem(mockLinkStorageKey(project));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!isObj(parsed) || parsed.v !== MOCK_LINK_STORAGE_VERSION || !isObj(parsed.links)) return {};
    const out: Record<string, string> = {};
    for (const [screenId, artifactId] of Object.entries(parsed.links)) {
      if (SCREEN_ID_RE.test(screenId) && typeof artifactId === "string" && MOCK_ARTIFACT_ID_RE.test(artifactId)) {
        out[screenId] = artifactId;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function linkedArtifactForScreen(project: string, screenId: string, store: Store | null = defaultStore()): string | undefined {
  if (!SCREEN_ID_RE.test(screenId)) return undefined;
  return loadMockLinks(project, store)[screenId];
}

export function linkedScreenForArtifact(project: string, artifactId: string, store: Store | null = defaultStore()): string | undefined {
  if (!MOCK_ARTIFACT_ID_RE.test(artifactId)) return undefined;
  const links = loadMockLinks(project, store);
  for (const [screenId, id] of Object.entries(links)) {
    if (id === artifactId) return screenId;
  }
  return undefined;
}

const mockHistoryStorageKey = (project: string) => `vibesquad.wireframe.mockHistory.v1:${project}`;

export function loadMockHistoryMap(project: string, store: Store | null = defaultStore()): Record<string, string[]> {
  if (!store || !project) return {};
  try {
    const raw = store.getItem(mockHistoryStorageKey(project));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    const rec = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
    if (!rec || rec.v !== MOCK_LINK_STORAGE_VERSION || typeof rec.history !== "object" || rec.history === null || Array.isArray(rec.history)) return {};
    const out: Record<string, string[]> = {};
    for (const [k, v] of Object.entries(rec.history as Record<string, unknown>)) {
      if (!SCREEN_ID_RE.test(k) || !Array.isArray(v)) continue;
      const valid = v.filter((id): id is string => typeof id === "string" && MOCK_ARTIFACT_ID_RE.test(id));
      if (valid.length) out[k] = valid;
    }
    return out;
  } catch {
    return {};
  }
}

export function loadScreenMockHistory(project: string, screenId: string, store: Store | null = defaultStore()): string[] {
  if (!SCREEN_ID_RE.test(screenId)) return [];
  return loadMockHistoryMap(project, store)[screenId] ?? [];
}

export function recordScreenMockHistory(project: string, screenId: string, artifactId: string, store: Store | null = defaultStore()): void {
  if (!store || !project || !SCREEN_ID_RE.test(screenId) || !MOCK_ARTIFACT_ID_RE.test(artifactId)) return;
  try {
    const map = loadMockHistoryMap(project, store);
    const prev = map[screenId] ?? [];
    const next = [artifactId, ...prev.filter((id) => id !== artifactId)].slice(0, 20);
    map[screenId] = next;
    store.setItem(mockHistoryStorageKey(project), JSON.stringify({ v: MOCK_LINK_STORAGE_VERSION, history: map }));
  } catch {
    // ignore storage errors
  }
}

export function linkScreenMock(project: string, screenId: string, artifactId: string, store: Store | null = defaultStore()): boolean {
  if (!store || !project || !SCREEN_ID_RE.test(screenId) || !MOCK_ARTIFACT_ID_RE.test(artifactId)) return false;
  try {
    recordScreenMockHistory(project, screenId, artifactId, store);
    const links = loadMockLinks(project, store);
    if (links[screenId] === artifactId) return true;
    links[screenId] = artifactId;
    store.setItem(mockLinkStorageKey(project), JSON.stringify({ v: MOCK_LINK_STORAGE_VERSION, links }));
    return true;
  } catch {
    return false;
  }
}

/** A screen id no mock, drawing or listed screen uses yet: a mock that came from no screen gets one of its own. */
export function freshMockScreenId(project: string, taken: Iterable<string> = [], store: Store | null = defaultStore()): string {
  const used = new Set([...taken, ...Object.keys(loadMockLinks(project, store)), ...Object.keys(loadMockHistoryMap(project, store))]);
  for (let n = 1; ; n++) {
    const id = n === 1 ? "new-screen" : `new-screen-${n}`;
    if (!used.has(id) && !hasSavedBoxes(project, id, store)) return id;
  }
}

/** Whether this browser holds boxes the owner drew for the screen. */
export function hasSavedBoxes(project: string, screenId: string, store: Store | null = defaultStore()): boolean {
  try { return Boolean(store?.getItem(storageKey(project, screenId))); } catch { return false; }
}

/** Every screen of this project that has a mock (linked now or earlier) or saved boxes here, so nothing the owner made is out of reach. */
export function madeScreenIds(project: string, store: Storage | null = defaultStore()): string[] {
  const ids = new Set([...Object.keys(loadMockLinks(project, store)), ...Object.keys(loadMockHistoryMap(project, store))]);
  const prefix = storageKey(project, "");
  try {
    for (let i = 0; store && i < store.length; i++) {
      const key = store.key(i);
      // An id has no ":", so a project named "a" never picks up the screens of "a:b".
      if (key?.startsWith(prefix) && SCREEN_ID_RE.test(key.slice(prefix.length))) ids.add(key.slice(prefix.length));
    }
  } catch { /* storage unavailable: list what we have */ }
  return [...ids].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}

export function unlinkScreenMock(project: string, screenId: string, store: Store | null = defaultStore()): boolean {
  if (!store || !project || !SCREEN_ID_RE.test(screenId)) return false;
  try {
    const links = loadMockLinks(project, store);
    if (!(screenId in links)) return true;
    delete links[screenId];
    store.setItem(mockLinkStorageKey(project), JSON.stringify({ v: MOCK_LINK_STORAGE_VERSION, links }));
    return true;
  } catch {
    return false;
  }
}

const chosenStorageKey = (project: string) => `vibesquad.wireframe.chosen.v1:${project}`;

/** The version the owner picked per mock artifact (Make step). Bad or foreign data reads as nothing chosen. */
export function loadChosenVersions(project: string, store: Store | null = defaultStore()): Record<string, number> {
  if (!store || !project) return {};
  try {
    const raw = store.getItem(chosenStorageKey(project));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!isObj(parsed) || parsed.v !== 1 || !isObj(parsed.chosen)) return {};
    const out: Record<string, number> = {};
    for (const [artifactId, version] of Object.entries(parsed.chosen)) {
      if (MOCK_ARTIFACT_ID_RE.test(artifactId) && Number.isInteger(version) && (version as number) > 0) out[artifactId] = version as number;
    }
    return out;
  } catch {
    return {};
  }
}

/** Save (or with null, clear) the chosen version for one artifact. False = not saved. */
export function saveChosenVersion(project: string, artifactId: string, version: number | null, store: Store | null = defaultStore()): boolean {
  if (!store || !project || !MOCK_ARTIFACT_ID_RE.test(artifactId)) return false;
  if (version !== null && (!Number.isInteger(version) || version < 1)) return false;
  try {
    const chosen = loadChosenVersions(project, store);
    if (version === null) delete chosen[artifactId];
    else chosen[artifactId] = version;
    store.setItem(chosenStorageKey(project), JSON.stringify({ v: 1, chosen }));
    return true;
  } catch {
    return false;
  }
}

/** What Implement drafts in the One Chat: which screen, which picked version and where its file is. The owner sends it. */
export function buildRequestText(o: { screenName: string; screenId?: string; version: number; note?: string | null; file?: string; artifactId: string }): string {
  return [
    `Build this Wireframe mock into the real app: ${o.screenName}, version ${o.version}.`,
    ...(o.note ? [`Last change: ${shortNote(o.note).replace(/[“”]/g, '"')}`] : []),
    ...(o.screenId ? [`Screen: ${o.screenId}`] : []),
    `Mock: ${o.file ?? `${o.artifactId} v${o.version}`}`,
    "Use the app's existing components, build it on a branch, and show me before and after. Do not merge it until I accept it.",
  ].join("\n");
}

/** What Undo drafts in the One Chat: asks an agent to put the built screen back. Never runs git or edits files itself. */
export function undoRequestText(o: { screenName: string; screenId?: string; version: number; note?: string | null; file?: string; artifactId: string }): string {
  return [
    `Undo the build for ${o.screenName}, version ${o.version}, and put the screen back as it was before.`,
    ...(o.note ? [`Change that was built: ${shortNote(o.note).replace(/[“”]/g, '"')}`] : []),
    ...(o.screenId ? [`Screen: ${o.screenId}`] : []),
    `Mock: ${o.file ?? `${o.artifactId} v${o.version}`}`,
    "Put it back on a safe branch, do not delete anything without asking, and show me the screen when it is back.",
  ].join("\n");
}

export type BuildRequest = { version: number; at: string };
const buildRequestStorageKey = (project: string) => `vibesquad.wireframe.buildRequest.v1:${project}`;

export type PendingBuildRequest = {
  project: string;
  artifactId: string;
  version: number;
  targetId: string;
  /** First line of buildRequestText so small edits before Send still mark the request sent. */
  match: string;
};
export const BUILD_REQUEST_SENT_EVENT = "vs:wireframe-build-request-sent";
const pendingBuildRequests = new Map<string, PendingBuildRequest>();

/** Stage a drafted build request so it is only recorded once the owner presses Send in chat. */
export function stagePendingBuildRequest(req: PendingBuildRequest): void {
  if (!req.project || !req.targetId || !MOCK_ARTIFACT_ID_RE.test(req.artifactId)) return;
  if (!Number.isInteger(req.version) || req.version < 1 || !req.match) return;
  pendingBuildRequests.set(`${req.project}\0${req.artifactId}`, { ...req });
}

/** Record any staged build requests whose text was just sent to `targetId`. */
export function commitPendingBuildRequests(
  targetId: string,
  sentText: string,
  store: Store | null = defaultStore(),
  at: string = new Date().toISOString(),
): { project: string; artifactId: string; version: number; saved: boolean }[] {
  if (!targetId || !sentText) return [];
  const results: { project: string; artifactId: string; version: number; saved: boolean }[] = [];
  for (const [key, req] of [...pendingBuildRequests.entries()]) {
    if (req.targetId !== targetId || !sentText.includes(req.match)) continue;
    pendingBuildRequests.delete(key);
    const saved = saveBuildRequest(req.project, req.artifactId, { version: req.version, at }, store);
    results.push({ project: req.project, artifactId: req.artifactId, version: req.version, saved });
    if (typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
      window.dispatchEvent(new CustomEvent(BUILD_REQUEST_SENT_EVENT, {
        detail: { project: req.project, artifactId: req.artifactId, version: req.version, saved },
      }));
    }
  }
  return results;
}

export function resetPendingBuildRequestsForTest(): void {
  pendingBuildRequests.clear();
}

/** The last time the owner drafted a build request for a mock artifact version (browser clock). */
export function loadBuildRequests(project: string, store: Store | null = defaultStore()): Record<string, BuildRequest> {
  if (!store || !project) return {};
  try {
    const raw = store.getItem(buildRequestStorageKey(project));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!isObj(parsed) || parsed.v !== 1 || !isObj(parsed.requests)) return {};
    const out: Record<string, BuildRequest> = {};
    for (const [artifactId, r] of Object.entries(parsed.requests)) {
      if (!MOCK_ARTIFACT_ID_RE.test(artifactId) || !isObj(r)) continue;
      if (!Number.isInteger(r.version) || (r.version as number) < 1) continue;
      if (typeof r.at !== "string" || Number.isNaN(Date.parse(r.at))) continue;
      out[artifactId] = { version: r.version as number, at: r.at };
    }
    return out;
  } catch {
    return {};
  }
}

/** Save (or with null, clear) the latest build request for one mock artifact. False = not saved. */
export function saveBuildRequest(project: string, artifactId: string, request: BuildRequest | null, store: Store | null = defaultStore()): boolean {
  if (!store || !project || !MOCK_ARTIFACT_ID_RE.test(artifactId)) return false;
  if (request !== null) {
    if (!Number.isInteger(request.version) || request.version < 1) return false;
    if (typeof request.at !== "string" || Number.isNaN(Date.parse(request.at))) return false;
  }
  try {
    const requests = loadBuildRequests(project, store);
    if (request === null) delete requests[artifactId];
    else requests[artifactId] = { version: request.version, at: request.at };
    store.setItem(buildRequestStorageKey(project), JSON.stringify({ v: 1, requests }));
    return true;
  } catch {
    return false;
  }
}

/** True only when `capture` was taken strictly after a build request for `currentArtifactId` at `chosenVersion`. Both `at` values use the browser clock (`Date`). */
export function captureAfterBuildRequest(
  capture: Pick<LiveCapture, "artifactId" | "at"> | undefined,
  request: BuildRequest | undefined,
  currentArtifactId: string | null,
  chosenVersion: number,
): boolean {
  if (!capture || !request || !currentArtifactId) return false;
  if (capture.artifactId === currentArtifactId) return false;
  if (request.version !== chosenVersion) return false;
  const captureMs = Date.parse(capture.at);
  const requestMs = Date.parse(request.at);
  return Number.isFinite(captureMs) && Number.isFinite(requestMs) && captureMs > requestMs;
}

export type BuildReviewStatus = "accepted" | "undo-requested";
export type BuildReview = { status: BuildReviewStatus; version: number; at: string; builtArtifactId?: string };
const buildReviewStorageKey = (project: string) => `vibesquad.wireframe.buildReview.v1:${project}`;

/** The owner's decision (accepted or undo requested) per mock artifact after a built result is captured. */
export function loadBuildReviews(project: string, store: Store | null = defaultStore()): Record<string, BuildReview> {
  if (!store || !project) return {};
  try {
    const raw = store.getItem(buildReviewStorageKey(project));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!isObj(parsed) || parsed.v !== 1 || !isObj(parsed.reviews)) return {};
    const out: Record<string, BuildReview> = {};
    for (const [artifactId, r] of Object.entries(parsed.reviews)) {
      if (!MOCK_ARTIFACT_ID_RE.test(artifactId) || !isObj(r)) continue;
      if (r.status !== "accepted" && r.status !== "undo-requested") continue;
      if (!Number.isInteger(r.version) || (r.version as number) < 1) continue;
      if (typeof r.at !== "string" || Number.isNaN(Date.parse(r.at))) continue;
      if (r.builtArtifactId !== undefined && (typeof r.builtArtifactId !== "string" || !MOCK_ARTIFACT_ID_RE.test(r.builtArtifactId))) continue;
      const builtArtifactId = r.builtArtifactId as string | undefined;
      out[artifactId] = {
        status: r.status,
        version: r.version as number,
        at: r.at,
        ...(builtArtifactId ? { builtArtifactId } : null),
      };
    }
    return out;
  } catch {
    return {};
  }
}

/** Save (or with null, clear) the owner's build review for one artifact. False = not saved. */
export function saveBuildReview(project: string, artifactId: string, review: BuildReview | null, store: Store | null = defaultStore()): boolean {
  if (!store || !project || !MOCK_ARTIFACT_ID_RE.test(artifactId)) return false;
  if (review !== null) {
    if (review.status !== "accepted" && review.status !== "undo-requested") return false;
    if (!Number.isInteger(review.version) || review.version < 1) return false;
    if (typeof review.at !== "string" || Number.isNaN(Date.parse(review.at))) return false;
    if (review.builtArtifactId !== undefined && !MOCK_ARTIFACT_ID_RE.test(review.builtArtifactId)) return false;
  }
  try {
    const reviews = loadBuildReviews(project, store);
    if (review === null) delete reviews[artifactId];
    else {
      reviews[artifactId] = {
        status: review.status,
        version: review.version,
        at: review.at,
        ...(review.builtArtifactId ? { builtArtifactId: review.builtArtifactId } : null),
      };
    }
    store.setItem(buildReviewStorageKey(project), JSON.stringify({ v: 1, reviews }));
    return true;
  } catch {
    return false;
  }
}

const seededStorageKey = (project: string) => `vibesquad.wireframe.seeded.v1:${project}`;

export function loadSeededScreens(project: string, store: Store | null = defaultStore()): Record<string, true> {
  if (!store || !project) return {};
  try {
    const raw = store.getItem(seededStorageKey(project));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!isObj(parsed) || parsed.v !== 1 || !isObj(parsed.screens)) return {};
    const out: Record<string, true> = {};
    for (const [k, v] of Object.entries(parsed.screens)) {
      if (SCREEN_ID_RE.test(k) && v === true) out[k] = true;
    }
    return out;
  } catch {
    return {};
  }
}

export function hasScreenSeeded(project: string, screenId: string, store: Store | null = defaultStore()): boolean {
  if (!SCREEN_ID_RE.test(screenId)) return false;
  return loadSeededScreens(project, store)[screenId] === true;
}

export function markScreenSeeded(project: string, screenId: string, store: Store | null = defaultStore()): void {
  if (!store || !project || !SCREEN_ID_RE.test(screenId)) return;
  try {
    const screens = loadSeededScreens(project, store);
    if (screens[screenId]) return;
    screens[screenId] = true;
    store.setItem(seededStorageKey(project), JSON.stringify({ v: 1, screens }));
  } catch {
    // ignore storage errors
  }
}

// ---- Pictures taken of the running app, and where the owner left off ----
export type LiveCapture = { artifactId: string; name: string; at: string; regions: { id: string; title: string; kind: string; x: number; y: number; w: number; h: number }[]; viewport: { width: number; height: number } };
const captureKey = (project: string) => `vibesquad.wireframe.captures.v1:${project}`;
const isRegion = (r: unknown): r is LiveCapture["regions"][number] => isObj(r) && typeof r.id === "string" && typeof r.title === "string" && typeof r.kind === "string" && ["x", "y", "w", "h"].every((k) => Number.isFinite(r[k]));
/** Newest picture of each screen, by screen id. Broken entries are left out. */
export function loadLiveCaptures(project: string, store: Store | null = defaultStore()): Record<string, LiveCapture> {
  try {
    const parsed = JSON.parse(store?.getItem(captureKey(project)) ?? "null") as unknown;
    if (!isObj(parsed)) return {};
    const out: Record<string, LiveCapture> = {};
    for (const [id, c] of Object.entries(parsed)) {
      if (!SCREEN_ID_RE.test(id) || !isObj(c) || typeof c.artifactId !== "string" || !MOCK_ARTIFACT_ID_RE.test(c.artifactId) || typeof c.at !== "string" || Number.isNaN(Date.parse(c.at))) continue;
      const v = isObj(c.viewport) ? c.viewport : {};
      out[id] = {
        artifactId: c.artifactId, name: typeof c.name === "string" ? c.name : id, at: c.at,
        regions: Array.isArray(c.regions) ? c.regions.filter(isRegion).slice(0, 40) : [],
        viewport: { width: Number(v.width) > 0 ? Number(v.width) : 1440, height: Number(v.height) > 0 ? Number(v.height) : 900 },
      };
    }
    return out;
  } catch { return {}; }
}
export function saveLiveCapture(project: string, screenId: string, capture: LiveCapture, store: Store | null = defaultStore()): boolean {
  if (!store || !SCREEN_ID_RE.test(screenId)) return false;
  try { store.setItem(captureKey(project), JSON.stringify({ ...loadLiveCaptures(project, store), [screenId]: capture })); return true; } catch { return false; }
}

export type LastOpen = { screenId?: string; artifactId?: string; view: "mock" | "boxes" | "diff"; step: "mock" | "riff" | "make" | "implement"; at: number };
const lastOpenKey = (project: string) => `vibesquad.wireframe.last.v1:${project}`;
export function loadLastOpen(project: string, store: Store | null = defaultStore()): LastOpen | null {
  try {
    const p = JSON.parse(store?.getItem(lastOpenKey(project)) ?? "null") as unknown;
    if (!isObj(p)) return null;
    const screenId = typeof p.screenId === "string" && SCREEN_ID_RE.test(p.screenId) ? p.screenId : undefined;
    const artifactId = !screenId && typeof p.artifactId === "string" && MOCK_ARTIFACT_ID_RE.test(p.artifactId) ? p.artifactId : undefined;
    if (!screenId && !artifactId) return null;
    return {
      ...(screenId ? { screenId } : null), ...(artifactId ? { artifactId } : null),
      view: p.view === "boxes" || p.view === "diff" ? p.view : "mock",
      step: p.step === "mock" || p.step === "make" || p.step === "implement" ? p.step : "riff",
      at: Number.isFinite(p.at) ? (p.at as number) : 0,
    };
  } catch { return null; }
}
export function saveLastOpen(project: string, last: Omit<LastOpen, "at">, store: Store | null = defaultStore()): void {
  try { store?.setItem(lastOpenKey(project), JSON.stringify({ ...last, at: Date.now() })); } catch { /* it only saves a click next time */ }
}

/** First line of an instruction made from the boxes: the version list shows it in plain words instead of the whole list. */
export const BOXES_INSTRUCTION = "Rearrange this screen to match my boxes.";
export const boxesInstruction = (name: string, cols: number, rows: number, boxes: readonly Box[]) =>
  `${BOXES_INSTRUCTION} Keep its look and its content.\n${exportBrief(name, cols, rows, boxes)}`;
/** A version's note as one short line. */
export function shortNote(note: string): string {
  if (note.startsWith(BOXES_INSTRUCTION)) return "Rearranged to match your boxes";
  const line = note.trim().split("\n")[0];
  return `“${line.length > 140 ? `${line.slice(0, 139)}…` : line}”`;
}
