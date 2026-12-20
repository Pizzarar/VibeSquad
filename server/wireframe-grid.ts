// Wireframe grid (@Dra W-B'): the coarse DIRECTION layer the owner draws in the Wireframe station.
// This is the stations mock's JSON export, verbatim (STR_WF wfJSON): {screen, grid:[cols,rows], boxes:[{title,kind,x,y,w,h,intent,steer}]}.
// The block-tree spec in wireframeSpec.ts refines a box; an optional `screenId` on a box points at that spec.
// Pure data + validator; no UI, no DOM. Lives in server/ so the runtime copy (TRACKED_ENTRIES has no src/) can load it.

/** Box kinds, in the mock's ARCH order. */
export const GRID_KINDS = ["nav", "tabs", "topbar", "list", "cards", "form", "chat", "actions", "metrics", "cmd", "stage", "rough"] as const;
export type GridKind = (typeof GRID_KINDS)[number];

/** Steer tags, exact strings and order from the mock's STEER list. */
export const GRID_STEER = ["Hero focus", "No scroll", "Dense", "Compact", "Sticks to bottom", "Collapsible", "Match the cockpit", "Agent decides"] as const;
export type GridSteer = (typeof GRID_STEER)[number];

/** Grid presets from the mock: desktop 24x16, phone 12x20 ([cols, rows]). */
export const GRID_SIZES: readonly (readonly [number, number])[] = [[24, 16], [12, 20]];

export type GridBox = {
  title: string;
  kind: GridKind;
  x: number; y: number; w: number; h: number;
  /** The mock's per-box note ("note" in the app, "intent" in the export). May be empty. */
  intent: string;
  steer: GridSteer[];
  /** Optional: kebab-case screen of a block-tree spec (wireframeSpec.ts) that refines this box. */
  screenId?: string;
};

export type WireframeGrid = {
  screen: string;
  grid: [number, number];
  boxes: GridBox[];
};

export type GridValidationResult = { ok: boolean; errors: string[] };

const KINDS: readonly string[] = GRID_KINDS;
const STEERS: readonly string[] = GRID_STEER;
const BOX_FIELDS = new Set(["title", "kind", "x", "y", "w", "h", "intent", "steer", "screenId"]);
const TOP_FIELDS = new Set(["screen", "grid", "boxes"]);
const KEBAB = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** JSON.stringify for messages; deep or cyclic values must not make the validator throw. */
const show = (v: unknown): string => { try { const s = JSON.stringify(v); return s === undefined ? String(v) : s.length > 60 ? s.slice(0, 57) + "..." : s; } catch { return typeof v; } };
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);

/** Accepts a parsed object or a JSON string. Never throws. Overlapping boxes are allowed (the mock flags them, it does not forbid them). */
export function validateWireframeGrid(json: unknown): GridValidationResult {
  const errors: string[] = [];
  let g = json;
  if (typeof json === "string") {
    try { g = JSON.parse(json); } catch (e) { return { ok: false, errors: [`invalid JSON: ${(e as Error).message}`] }; }
  }
  if (!isObj(g)) return { ok: false, errors: ["grid must be an object"] };
  for (const k of Object.keys(g)) if (!TOP_FIELDS.has(k)) errors.push(`unknown field "${k}"`);
  if (typeof g.screen !== "string" || !g.screen.trim()) errors.push("screen: must be a non-empty string");
  let cols = 0, rows = 0;
  if (!Array.isArray(g.grid) || g.grid.length !== 2 || !isInt(g.grid[0]) || !isInt(g.grid[1])) errors.push("grid: must be [cols, rows] integers");
  else {
    [cols, rows] = g.grid as number[];
    if (!GRID_SIZES.some(([c, r]) => c === cols && r === rows)) {
      errors.push(`grid: ${cols}x${rows} is not a known size (${GRID_SIZES.map(([c, r]) => `${c}x${r}`).join(" or ")})`);
      cols = 0; rows = 0;
    }
  }
  if (!Array.isArray(g.boxes)) { errors.push("boxes: must be an array"); return { ok: false, errors }; }
  if (g.boxes.length === 0) errors.push("boxes: must not be empty");
  g.boxes.forEach((b: unknown, i: number) => {
    const at = `boxes[${i}]`;
    if (!isObj(b)) { errors.push(`${at}: must be an object`); return; }
    for (const k of Object.keys(b)) if (!BOX_FIELDS.has(k)) errors.push(`${at}: unknown field "${k}"`);
    if (typeof b.title !== "string" || !b.title.trim()) errors.push(`${at}.title: must be a non-empty string`);
    if (typeof b.kind !== "string" || !KINDS.includes(b.kind)) errors.push(`${at}.kind: unknown kind ${show(b.kind)}`);
    if (typeof b.intent !== "string") errors.push(`${at}.intent: must be a string`);
    if (b.screenId !== undefined && (typeof b.screenId !== "string" || !KEBAB.test(b.screenId))) errors.push(`${at}.screenId: must be a kebab-case string`);
    if (!Array.isArray(b.steer)) errors.push(`${at}.steer: must be an array`);
    else {
      const seen = new Set<unknown>();
      for (const t of b.steer) {
        if (typeof t !== "string" || !STEERS.includes(t)) errors.push(`${at}.steer: unknown tag ${show(t)}`);
        else if (seen.has(t)) errors.push(`${at}.steer: duplicate tag "${t}"`);
        seen.add(t);
      }
    }
    let dimsOk = true;
    for (const k of ["x", "y", "w", "h"] as const) if (!isInt(b[k])) { errors.push(`${at}.${k}: must be an integer`); dimsOk = false; }
    if (!dimsOk) return;
    const { x, y, w, h } = b as { x: number; y: number; w: number; h: number };
    if (x < 0) errors.push(`${at}.x: must not be negative`);
    if (y < 0) errors.push(`${at}.y: must not be negative`);
    if (w < 1) errors.push(`${at}.w: must be positive`);
    if (h < 1) errors.push(`${at}.h: must be positive`);
    if (cols && x + w > cols) errors.push(`${at}: x+w (${x + w}) exceeds ${cols} columns`);
    if (rows && y + h > rows) errors.push(`${at}: y+h (${y + h}) exceeds ${rows} rows`);
  });
  return { ok: errors.length === 0, errors };
}
