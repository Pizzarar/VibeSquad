// Wireframe "Diff vs built" (@Dra U3). Pure: no UI, no DOM, no fetch.
// Lays the owner's grid boxes over a BuiltLayout (the same grid, boxes the real page produces) and says in plain words where they disagree.
// The stations mock used canned strings (WFDIFF2); here every note is computed from the two layouts.
import type { WireframeSpec, Block, Dim } from "./wireframeSpec";
import type { UiPackRegion } from "./mockArtifactView";

export type DiffBox = { id: string; title: string; kind: string; x: number; y: number; w: number; h: number };
export type BuiltLayout = { cols: number; rows: number; boxes: readonly DiffBox[] };
/** `boxId` is the user's box id. `built:<id>` marks a box that exists only in the build (it has no box on the canvas to badge). */
/** `note` is the one-line summary (first note + "(+N more)"); `notes` keeps every difference in full. */
export type Mismatch = { boxId: string; note: string; notes: readonly string[] };

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const KIND_WORD: Record<string, string> = { nav: "a nav", tabs: "tabs", topbar: "a top bar", list: "a list", cards: "cards", form: "a form", chat: "a chat", actions: "buttons", metrics: "metrics", cmd: "a command bar", stage: "a stage", rough: "a rough area" };
const kindWord = (k: string) => (Object.hasOwn(KIND_WORD, k) ? KIND_WORD[k] : k);

/** Matching rule: a user box pairs with the built box that has the same id, else the same title (case and punctuation ignored). Each built box pairs at most once. */
export function diffLayouts(mine: readonly DiffBox[], built: BuiltLayout): Mismatch[] {
  const out: Mismatch[] = [], used = new Set<string>();
  // Two passes: every exact id pairing first (so a title match can never steal another box's id partner), then normalized non-empty titles.
  const pair = new Map<DiffBox, DiffBox>();
  for (const b of mine) { const c = built.boxes.find((x) => !used.has(x.id) && x.id === b.id); if (c) { used.add(c.id); pair.set(b, c); } }
  for (const b of mine) {
    if (pair.has(b)) continue;
    const t = norm(b.title);
    const c = t ? built.boxes.find((x) => !used.has(x.id) && norm(x.title) === t) : undefined;
    if (c) { used.add(c.id); pair.set(b, c); }
  }
  for (const b of mine) {
    const c = pair.get(b);
    if (!c) { out.push({ boxId: b.id, note: "Not in the build yet", notes: ["Not in the build yet"] }); continue; }
    const notes: string[] = [];
    if (c.kind !== b.kind) notes.push(`Build shows ${kindWord(c.kind)}, not ${kindWord(b.kind)}`);
    const dw = c.w - b.w, dh = c.h - b.h;
    if (dw) notes.push(`${b.title} is ${plural(Math.abs(dw), "column")} ${dw > 0 ? "wider" : "narrower"} in the build`);
    if (dh) notes.push(`${b.title} is ${plural(Math.abs(dh), "row")} ${dh > 0 ? "taller" : "shorter"} in the build`);
    const dx = c.x - b.x, dy = c.y - b.y;
    if (dx || dy) {
      const parts = [dx ? `${plural(Math.abs(dx), "column")} ${dx > 0 ? "right" : "left"}` : "", dy ? `${plural(Math.abs(dy), "row")} ${dy > 0 ? "down" : "up"}` : ""].filter(Boolean);
      notes.push(`${b.title} sits ${parts.join(" and ")} in the build`);
    }
    if (notes.length) out.push({ boxId: b.id, note: notes[0] + (notes.length > 1 ? ` (+${notes.length - 1} more)` : ""), notes });
  }
  for (const c of built.boxes) if (!used.has(c.id)) { const note = `${c.title} is in the build but not in your boxes`; out.push({ boxId: `built:${c.id}`, note, notes: [note] }); }
  return out;
}

/** Titles of boxes that exist only in the build (they have no canvas box to badge), for the banner list. */
export const builtOnlyNotes = (m: readonly Mismatch[] | null): string[] => (m ?? []).filter((x) => x.boxId.startsWith("built:")).map((x) => x.note);

/** The sentence for the toast after Diff vs built is switched on. */
export function diffToast(screen: string, mismatches: readonly Mismatch[] | null): string {
  if (mismatches === null) return `No built layout is known for ${screen} yet, so there is nothing to lay your boxes over.`;
  return `Laid your boxes over the built ${screen} page: ${mismatches.length} ${mismatches.length === 1 ? "mismatch" : "mismatches"}.`;
}

// ---- Provider 1: the screen's block-tree spec (wireframeSpec.ts) ----------------------------------
// Mapping (deliberately simple):
//  * The spec must declare viewport.width AND viewport.height in px; one cell = width/cols by height/rows.
//  * The root's visible children are the built boxes. They stack along the root's axis (kind "row" = left to right, anything else = top to bottom).
//  * Along the axis a child's size is fixed px (number) or "fill" (an equal share of what the fixed ones leave). Across the axis it is fixed px or "fill" (full width).
//  * Edges are rounded to whole cells, at least 1 cell each, clamped to the grid.
//  * "hug", {css} sizes, edge/center anchors, or a missing viewport size make the geometry unknowable without rendering, so the answer is null. Never guessed.
// Box id = block id; title = block id with dashes as spaces; kind = a rough guess from the block kind.
const BLOCK_KIND: Partial<Record<Block["kind"], string>> = { row: "tabs", text: "rough", button: "actions", grid: "cards", column: "list" };

export function builtLayoutFromSpec(spec: WireframeSpec, cols: number, rows: number): BuiltLayout | null {
  const pos0 = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
  const vw = spec.viewport?.width, vh = spec.viewport?.height;
  if (!pos0(vw) || !pos0(vh) || !pos0(cols) || !pos0(rows)) return null;
  const kids = (spec.root.children ?? []).filter((c) => !c.hidden);
  if (!kids.length) return null;
  const horiz = spec.root.kind === "row";
  const along = (c: Block): Dim | undefined => (horiz ? c.size?.w : c.size?.h), across = (c: Block): Dim | undefined => (horiz ? c.size?.h : c.size?.w);
  for (const c of kids) {
    if (c.anchor && c.anchor.mode !== "flow") return null;
    for (const d of [along(c), across(c)]) if (d !== "fill" && !(typeof d === "number" && Number.isFinite(d) && d >= 0)) return null;
  }
  const total = horiz ? vw : vh, fixed = kids.reduce((t, c) => t + (typeof along(c) === "number" ? (along(c) as number) : 0), 0);
  const fills = kids.filter((c) => along(c) === "fill").length, share = fills ? Math.max(0, total - fixed) / fills : 0;
  const cw = vw / cols, ch = vh / rows, boxes: DiffBox[] = [];
  let pos = 0;
  for (const c of kids) {
    const a = along(c) === "fill" ? share : (along(c) as number), x = across(c) === "fill" ? (horiz ? vh : vw) : (across(c) as number);
    const [px, py, pw, ph] = horiz ? [pos, 0, a, x] : [0, pos, x, a];
    pos += a;
    const x0 = Math.min(cols - 1, Math.max(0, Math.round(px / cw))), y0 = Math.min(rows - 1, Math.max(0, Math.round(py / ch)));
    const x1 = Math.min(cols, Math.max(x0 + 1, Math.round((px + pw) / cw))), y1 = Math.min(rows, Math.max(y0 + 1, Math.round((py + ph) / ch)));
    boxes.push({ id: c.id, title: c.id.replace(/-/g, " "), kind: Object.hasOwn(BLOCK_KIND, c.kind) ? (BLOCK_KIND[c.kind] as string) : "rough", x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  }
  return { cols, rows, boxes };
}

// Specs live in docs/ on the server and are not shipped to the browser, so nothing is registered by default.
// Whoever loads a spec (a later server route) calls registerBuiltSpec; until then the station says "no built layout is known".
const specs = new Map<string, WireframeSpec>();
export const registerBuiltSpec = (screenId: string, spec: WireframeSpec) => { specs.set(screenId, spec); };
export const clearBuiltSpecs = () => specs.clear();

/** Built layout from captured screen regions (px in viewport -> grid cells). Returns null when regions are empty. */
export function builtLayoutFromRegions(
  regions: readonly UiPackRegion[] | undefined,
  viewport: { width: number; height: number } | undefined,
  cols: number,
  rows: number,
): BuiltLayout | null {
  if (!regions?.length || !(cols > 0) || !(rows > 0)) return null;
  const vw = viewport?.width && viewport.width > 0 ? viewport.width : 1440;
  const vh = viewport?.height && viewport.height > 0 ? viewport.height : 900;
  const cw = vw / cols;
  const ch = vh / rows;
  const boxes: DiffBox[] = [];
  for (const r of regions) {
    if (!Number.isFinite(r.x) || !Number.isFinite(r.y) || !Number.isFinite(r.w) || !Number.isFinite(r.h) || r.w <= 0 || r.h <= 0) continue;
    const x0 = Math.min(cols - 1, Math.max(0, Math.round(r.x / cw)));
    const y0 = Math.min(rows - 1, Math.max(0, Math.round(r.y / ch)));
    const x1 = Math.min(cols, Math.max(x0 + 1, Math.round((r.x + r.w) / cw)));
    const y1 = Math.min(rows, Math.max(y0 + 1, Math.round((r.y + r.h) / ch)));
    boxes.push({ id: r.id, title: r.title, kind: r.kind, x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
  }
  return boxes.length ? { cols, rows, boxes } : null;
}

/** Built layout for a station screen: the registered spec for the screen id, else for the first box that carries a screenId, else captured screen regions. null = not known. */
export function builtLayoutFor(
  screenId: string,
  boxes: readonly { screenId?: string }[],
  cols: number,
  rows: number,
  captureFallback?: { regions?: readonly UiPackRegion[]; viewport?: { width: number; height: number } },
): BuiltLayout | null {
  const key = [screenId, ...boxes.map((b) => b.screenId ?? "")].find((k) => k && specs.has(k));
  if (key) return builtLayoutFromSpec(specs.get(key)!, cols, rows);
  if (captureFallback?.regions?.length) {
    return builtLayoutFromRegions(captureFallback.regions, captureFallback.viewport, cols, rows);
  }
  return null;
}
