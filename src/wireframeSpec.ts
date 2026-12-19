// Wireframe layout spec (@Dra U1). One JSON file per screen under docs/lanes/drawing-board/specs/.
// Pure data + validator; no UI, no DOM. Agents build to the spec; the canvas (U2) and diff (U3) read it.

export const WIREFRAME_KINDS = ["row", "column", "grid", "text", "button", "icon", "slot", "track", "segment", "custom"] as const;
export type BlockKind = (typeof WIREFRAME_KINDS)[number];

/** Fixed px, fill the free space, hug the content, or an exact CSS expression (e.g. "min(26rem, calc(100vw - 24px))"). */
export type Dim = number | "fill" | "hug" | { css: string };

export type Size = {
  w?: Dim; h?: Dim;
  minW?: number; maxW?: number; minH?: number; maxH?: number;
};

export type AnchorMode = "flow" | "edge" | "center";
export type Edge = "top" | "bottom" | "start" | "end";
/** flow = laid out by the parent; edge = pinned to `edge` (absolute) with offsets in px; center = centered in the parent. */
export type Anchor = {
  mode: AnchorMode;
  edge?: Edge;
  /** px offsets from the named sides (logical: start/end follow writing direction). */
  offset?: Partial<Record<Edge, number>>;
};

export type Layout = {
  gap?: number;
  padding?: number | [number, number] | [number, number, number, number];
  align?: "start" | "center" | "end" | "stretch" | "baseline";
  justify?: "start" | "center" | "end" | "between";
  wrap?: boolean;
  overflow?: "visible" | "hidden" | "auto";
};

export type StatePatch = {
  hidden?: boolean;
  text?: string;
  anchor?: Anchor;
  size?: Size;
  layout?: Layout;
  tokens?: string[];
  /** Replaces the block's children for this state when present. */
  children?: Block[];
  notes?: string;
};

export type Block = {
  id: string;
  kind: BlockKind;
  /** Default visibility: true = not shown unless a state patch sets `hidden: false`. */
  hidden?: boolean;
  anchor?: Anchor;
  size?: Size;
  layout?: Layout;
  /** CSS custom property names this block draws from (`--border`, `--t-small`). Raw colors need `rawColors: true`. */
  tokens?: string[];
  rawColors?: boolean;
  text?: string;
  testid?: string;
  attrs?: Record<string, string>;
  sourceFile?: string;
  selector?: string;
  /** Per-state deltas, keyed by a name declared in the spec's `states`. */
  states?: Record<string, StatePatch>;
  children?: Block[];
  notes?: string;
};

export type WireframeSpec = {
  version: 1;
  screen: string;
  sourceFiles: string[];
  viewport?: { width?: number; height?: number; label?: string; container?: string };
  /** Named states the screen can be in, with what triggers each. */
  states?: Record<string, string>;
  /** Resolved values for the tokens the spec names (informational; not validated). */
  tokenValues?: Record<string, unknown>;
  /** Example data sets a rebuild can render (informational; not validated). */
  fixtures?: unknown[];
  root: Block;
};

export type ValidationResult = { ok: boolean; errors: string[] };

const KEBAB = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;
const TOKEN = /^--[a-z][a-z0-9-]*$/;
const RAW_COLOR = /#[0-9a-f]{3,8}\b|\b(?:rgb|rgba|hsl|hsla)\(/i;
const ANCHOR_MODES: readonly string[] = ["flow", "edge", "center"];
const EDGES: readonly string[] = ["top", "bottom", "start", "end"];
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function checkDim(v: unknown, at: string, errors: string[]) {
  if (isNum(v)) { if (v < 0) errors.push(`${at}: must not be negative`); return; }
  if (v === "fill" || v === "hug") return;
  if (isObj(v) && typeof v.css === "string" && v.css.trim()) return;
  errors.push(`${at}: must be a px number, "fill", "hug" or {css}`);
}

function checkSize(size: unknown, at: string, errors: string[]) {
  if (!isObj(size)) { errors.push(`${at}: size must be an object`); return; }
  for (const key of Object.keys(size)) {
    if (key === "w" || key === "h") checkDim(size[key], `${at}.${key}`, errors);
    else if (["minW", "maxW", "minH", "maxH"].includes(key)) {
      if (!isNum(size[key]) || (size[key] as number) < 0) errors.push(`${at}.${key}: must be a non-negative number`);
    } else errors.push(`${at}: unknown size field "${key}"`);
  }
  for (const [lo, hi] of [["minW", "maxW"], ["minH", "maxH"]] as const) {
    if (isNum(size[lo]) && isNum(size[hi]) && (size[lo] as number) > (size[hi] as number)) errors.push(`${at}: ${lo} exceeds ${hi}`);
  }
}

function checkAnchor(a: unknown, at: string, errors: string[]) {
  if (!isObj(a)) { errors.push(`${at}: anchor must be an object`); return; }
  if (typeof a.mode !== "string" || !ANCHOR_MODES.includes(a.mode)) errors.push(`${at}.mode: must be flow, edge or center`);
  if (a.edge !== undefined && (typeof a.edge !== "string" || !EDGES.includes(a.edge))) errors.push(`${at}.edge: must be top, bottom, start or end`);
  if (a.mode === "edge" && a.edge === undefined && a.offset === undefined) errors.push(`${at}: edge anchor needs an edge or offset`);
  if (a.offset !== undefined) {
    if (!isObj(a.offset)) errors.push(`${at}.offset: must be an object`);
    else for (const [k, v] of Object.entries(a.offset)) {
      if (!EDGES.includes(k)) errors.push(`${at}.offset: unknown side "${k}"`);
      else if (!isNum(v)) errors.push(`${at}.offset.${k}: must be a number`);
    }
  }
}

const ALIGN: readonly string[] = ["start", "center", "end", "stretch", "baseline"];
const JUSTIFY: readonly string[] = ["start", "center", "end", "between"];
const OVERFLOW: readonly string[] = ["visible", "hidden", "auto"];

function checkLayout(l: unknown, at: string, errors: string[]) {
  if (!isObj(l)) { errors.push(`${at}: layout must be an object`); return; }
  if (l.gap !== undefined && (!isNum(l.gap) || l.gap < 0)) errors.push(`${at}.gap: must be a non-negative number`);
  if (l.padding !== undefined) {
    const p = l.padding;
    const okPad = (isNum(p) && p >= 0) || (Array.isArray(p) && (p.length === 2 || p.length === 4) && p.every(n => isNum(n) && n >= 0));
    if (!okPad) errors.push(`${at}.padding: must be a number or a [v,h] / [t,e,b,s] array of non-negative numbers`);
  }
  if (l.align !== undefined && (typeof l.align !== "string" || !ALIGN.includes(l.align))) errors.push(`${at}.align: must be start, center, end, stretch or baseline`);
  if (l.justify !== undefined && (typeof l.justify !== "string" || !JUSTIFY.includes(l.justify))) errors.push(`${at}.justify: must be start, center, end or between`);
  if (l.wrap !== undefined && typeof l.wrap !== "boolean") errors.push(`${at}.wrap: must be a boolean`);
  if (l.overflow !== undefined && (typeof l.overflow !== "string" || !OVERFLOW.includes(l.overflow))) errors.push(`${at}.overflow: must be visible, hidden or auto`);
}

function checkTokens(tokens: unknown, rawColors: unknown, at: string, errors: string[]) {
  if (!Array.isArray(tokens)) { errors.push(`${at}: tokens must be an array`); return; }
  tokens.forEach((t, i) => {
    if (typeof t !== "string") errors.push(`${at}[${i}]: must be a string`);
    else if (!TOKEN.test(t)) {
      if (RAW_COLOR.test(t) && rawColors !== true) errors.push(`${at}[${i}]: raw color "${t}" needs rawColors: true`);
      else if (!RAW_COLOR.test(t)) errors.push(`${at}[${i}]: "${t}" is not a CSS variable name (--name)`);
    }
  });
}

function checkPatch(p: unknown, at: string, declared: Set<string> | null, name: string, errors: string[], seen: Set<string>, stack: Set<unknown>, depth: number) {
  if (!isObj(p)) { errors.push(`${at}: state patch must be an object`); return; }
  if (declared && !declared.has(name)) errors.push(`${at}: state "${name}" is not declared in spec.states`);
  if (p.size !== undefined) checkSize(p.size, `${at}.size`, errors);
  if (p.anchor !== undefined) checkAnchor(p.anchor, `${at}.anchor`, errors);
  if (p.tokens !== undefined) checkTokens(p.tokens, undefined, `${at}.tokens`, errors);
  if (p.layout !== undefined) checkLayout(p.layout, `${at}.layout`, errors);
  if (p.hidden !== undefined && typeof p.hidden !== "boolean") errors.push(`${at}.hidden: must be a boolean`);
  for (const f of ["text", "notes"] as const) {
    if (p[f] !== undefined && typeof p[f] !== "string") errors.push(`${at}.${f}: must be a string`);
  }
  if (p.children !== undefined) {
    if (!Array.isArray(p.children)) errors.push(`${at}.children: must be an array`);
    else p.children.forEach((c, i) => checkBlock(c, `${at}.children[${i}]`, declared, errors, seen, stack, depth + 1));
  }
}

function checkBlock(b: unknown, at: string, declared: Set<string> | null, errors: string[], seen: Set<string>, stack: Set<unknown>, depth: number) {
  if (!isObj(b)) { errors.push(`${at}: block must be an object`); return; }
  if (stack.has(b)) { errors.push(`${at}: cycle (block is its own ancestor)`); return; }
  if (depth > 64) { errors.push(`${at}: nesting deeper than 64`); return; }
  stack.add(b);
  const id = b.id;
  if (typeof id !== "string" || !KEBAB.test(id)) errors.push(`${at}.id: must be a kebab-case string`);
  else if (seen.has(id)) errors.push(`${at}.id: duplicate id "${id}"`);
  else seen.add(id);
  if (typeof b.kind !== "string" || !(WIREFRAME_KINDS as readonly string[]).includes(b.kind)) {
    errors.push(`${at}.kind: unknown kind ${JSON.stringify(b.kind)} (known: ${WIREFRAME_KINDS.join(", ")})`);
  }
  if (b.anchor !== undefined) checkAnchor(b.anchor, `${at}.anchor`, errors);
  if (b.size !== undefined) checkSize(b.size, `${at}.size`, errors);
  if (b.tokens !== undefined) checkTokens(b.tokens, b.rawColors, `${at}.tokens`, errors);
  if (b.layout !== undefined) checkLayout(b.layout, `${at}.layout`, errors);
  if (b.attrs !== undefined) {
    if (!isObj(b.attrs) || Array.isArray(b.attrs)) errors.push(`${at}.attrs: must be an object of string values`);
    else for (const [k, v] of Object.entries(b.attrs)) if (typeof v !== "string") errors.push(`${at}.attrs.${k}: must be a string`);
  }
  if (b.hidden !== undefined && typeof b.hidden !== "boolean") errors.push(`${at}.hidden: must be a boolean`);
  for (const f of ["text", "testid", "sourceFile", "selector", "notes"] as const) {
    if (b[f] !== undefined && typeof b[f] !== "string") errors.push(`${at}.${f}: must be a string`);
  }
  if (b.states !== undefined) {
    if (!isObj(b.states)) errors.push(`${at}.states: must be an object`);
    else for (const [name, patch] of Object.entries(b.states)) checkPatch(patch, `${at}.states.${name}`, declared, name, errors, seen, stack, depth);
  }
  if (b.children !== undefined) {
    if (!Array.isArray(b.children)) errors.push(`${at}.children: must be an array`);
    else {
      if (b.kind === "text" || b.kind === "icon") errors.push(`${at}: a ${b.kind} block cannot have children`);
      b.children.forEach((c, i) => checkBlock(c, `${at}.children[${i}]`, declared, errors, seen, stack, depth + 1));
    }
  }
  stack.delete(b);
}

/** Accepts a parsed object or a JSON string. Never throws. */
export function validateWireframeSpec(json: unknown): ValidationResult {
  const errors: string[] = [];
  let spec = json;
  if (typeof json === "string") {
    try { spec = JSON.parse(json); } catch (e) { return { ok: false, errors: [`invalid JSON: ${(e as Error).message}`] }; }
  }
  if (!isObj(spec)) return { ok: false, errors: ["spec must be an object"] };
  if (spec.version !== 1) errors.push("version: must be 1");
  if (typeof spec.screen !== "string" || !KEBAB.test(spec.screen)) errors.push("screen: must be a kebab-case string");
  if (!Array.isArray(spec.sourceFiles) || spec.sourceFiles.length === 0 || spec.sourceFiles.some(f => typeof f !== "string" || !f)) {
    errors.push("sourceFiles: must be a non-empty array of paths");
  }
  if (spec.viewport !== undefined) {
    if (!isObj(spec.viewport)) errors.push("viewport: must be an object");
    else for (const k of ["width", "height"]) {
      const v = spec.viewport[k];
      if (v !== undefined && (!isNum(v) || v <= 0)) errors.push(`viewport.${k}: must be a positive number`);
    }
  }
  let declared: Set<string> | null = null;
  if (spec.states !== undefined) {
    if (!isObj(spec.states)) errors.push("states: must be an object of name -> trigger text");
    else declared = new Set(Object.keys(spec.states));
  }
  if (spec.root === undefined) errors.push("root: missing");
  else checkBlock(spec.root, "root", declared, errors, new Set(), new Set(), 0);
  return { ok: errors.length === 0, errors };
}
