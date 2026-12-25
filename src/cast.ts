// Hand-drawn cast: public/cast.png is a 256x640 sheet of 64x64 cells (shown at 32 CSS px, half scale). One row per role,
// four variant columns. Built from the Hypnospace busts by scripts/build-cast-hypno.mjs (each role has its own bust). The agent id picks the column so an agent always gets the same sprite.

import type { AgentType } from "./teams";

export const CAST_CELL = 64;
/** Base CSS size of one avatar slot; the sheet is drawn at CAST_CELL and shown at this size. */
export const CAST_SHOWN = 32;
export const CAST_VARIANTS = 4;
// Respect the Vite base (remote builds use a relative or sub-path base); plain node has no import.meta.env.
export const CAST_URL = `${(import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/"}cast.png`;

/** Sheet row order, top to bottom. */
export const CAST_ROWS: AgentType[] = [
  "lead",
  "retired-lead",
  "brainstorm",
  "implement",
  "mechanical",
  "review",
  "audit",
  "spec",
  "art",
  "unknown",
];

/** Preferences key storing picked role looks (mirrors src/prefs.ts so this module stays standalone). */
export const ROLE_LOOK_PREFS_KEY = "vs.prefs.v1";
export const ROLE_LOOK_PREF_KEY = "app.roleLooks";
export const ROLE_LOOK_CHANGED_EVENT = "vs:role-looks-changed";

/** Gallery/bust role ids that have multiple looks in public/cast.png. */
export const BUST_CAST_ROLES: Readonly<Record<string, AgentType>> = Object.freeze({
  lead: "lead",
  buddy: "brainstorm",
  worker: "mechanical",
});

export type RoleLookMap = Partial<Record<string, number>>;
export type RoleLookOption = {
  variant: number;
  label: string;
  isDefault: boolean;
};

const ROLE_LOOK_LABELS = ["Default", "Look 2", "Look 3", "Look 4"] as const;

const REVERSE_BUST_KEY: Readonly<Record<string, string>> = Object.freeze({
  lead: "lead",
  brainstorm: "buddy",
  mechanical: "worker",
});

/** Returns the cast.png row role for a Gallery bust id or AgentType, or null when only one look exists. */
export function castRoleForLook(roleId: string | undefined): AgentType | null {
  const key = String(roleId ?? "").trim().toLowerCase();
  if (!key) return null;
  if (Object.hasOwn(BUST_CAST_ROLES, key)) return BUST_CAST_ROLES[key];
  if (key !== "unknown" && CAST_ROWS.includes(key as AgentType)) return key as AgentType;
  return null;
}

/** Canonical storage key for a role look (maps brainstorm->buddy and mechanical->worker so Gallery and Avatar share one pick). */
export function roleLookKey(roleId: string | undefined): string | null {
  const castRole = castRoleForLook(roleId);
  if (!castRole) return null;
  return REVERSE_BUST_KEY[castRole] ?? castRole;
}

/** All existing looks available for a role. Roles without cast.png variants return only Default (length 1). */
export function availableRoleLooks(roleId: string | undefined): RoleLookOption[] {
  if (!castRoleForLook(roleId)) {
    return [{ variant: 0, label: "Default", isDefault: true }];
  }
  return Array.from({ length: CAST_VARIANTS }, (_, variant) => ({
    variant,
    label: ROLE_LOOK_LABELS[variant] ?? `Look ${variant + 1}`,
    isDefault: variant === 0,
  }));
}

/** Parse and sanitize saved role looks (JSON string or plain object). Variant 0 is the default and omitted. */
export function parseRoleLooks(raw: unknown): RoleLookMap {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return {};
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return {};
  const out: RoleLookMap = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const key = roleLookKey(k);
    if (!key) continue;
    if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v >= CAST_VARIANTS) continue;
    out[key] = v;
  }
  return out;
}

let cachedLooks: RoleLookMap | null = null;
let cachedRaw: string | null | undefined = undefined;
let cachedStorage: Pick<Storage, "getItem"> | null = null;
let listenersWindow: Window | null = null;

function invalidateRoleLooksCache(): void {
  cachedLooks = null;
  cachedRaw = undefined;
  cachedStorage = null;
}

function ensureRoleLookListeners(): void {
  if (typeof window === "undefined" || listenersWindow === window || typeof window.addEventListener !== "function") return;
  listenersWindow = window;
  window.addEventListener(ROLE_LOOK_CHANGED_EVENT, invalidateRoleLooksCache);
  window.addEventListener("storage", (event: StorageEvent) => {
    if (event.key === null || event.key === ROLE_LOOK_PREFS_KEY) {
      invalidateRoleLooksCache();
    }
  });
}
ensureRoleLookListeners();

function parsePrefsRoleLooks(raw: string | null): RoleLookMap {
  if (!raw) return {};
  const prefs = JSON.parse(raw) as Record<string, unknown> | null;
  if (!prefs || typeof prefs !== "object" || Array.isArray(prefs)) return {};
  return parseRoleLooks(prefs[ROLE_LOOK_PREF_KEY]);
}

/** Read saved role looks from vs.prefs.v1 in browser storage (returns {} in Node or when unset/corrupt). */
export function readRoleLooks(storage?: Pick<Storage, "getItem"> | null): RoleLookMap {
  try {
    if (storage !== undefined) {
      const raw = storage?.getItem(ROLE_LOOK_PREFS_KEY) ?? null;
      return parsePrefsRoleLooks(raw);
    }
    ensureRoleLookListeners();
    const s = typeof localStorage === "undefined" ? null : localStorage;
    if (!s) {
      invalidateRoleLooksCache();
      return {};
    }
    const raw = s.getItem(ROLE_LOOK_PREFS_KEY);
    if (cachedLooks !== null && cachedStorage === s && cachedRaw === raw) {
      return cachedLooks;
    }
    const parsed = parsePrefsRoleLooks(raw);
    cachedStorage = s;
    cachedRaw = raw;
    cachedLooks = parsed;
    return parsed;
  } catch {
    invalidateRoleLooksCache();
    return {};
  }
}

/** Return the saved variant (1..CAST_VARIANTS-1) for a role, or 0 for default. */
export function getRoleLook(roleId: string | undefined, looks?: RoleLookMap): number {
  const key = roleLookKey(roleId);
  if (!key) return 0;
  const map = looks ?? readRoleLooks();
  const val = map[key];
  return typeof val === "number" && Number.isInteger(val) && val >= 1 && val < CAST_VARIANTS ? val : 0;
}

/** Copy a RoleLookMap with one role updated (variant 0 clears the override back to default). */
export function withRoleLook(looks: RoleLookMap, roleId: string, variant: number): RoleLookMap {
  const key = roleLookKey(roleId);
  if (!key) return { ...looks };
  const next: RoleLookMap = { ...looks };
  if (Number.isInteger(variant) && variant >= 1 && variant < CAST_VARIANTS) {
    next[key] = variant;
  } else {
    delete next[key];
  }
  return next;
}

/** Serialize RoleLookMap for storage in vs.prefs.v1 ("" when every role is at its default). */
export function serializeRoleLooks(looks: RoleLookMap): string {
  const clean = parseRoleLooks(looks);
  const keys = Object.keys(clean).sort();
  if (keys.length === 0) return "";
  const sorted: RoleLookMap = {};
  for (const key of keys) sorted[key] = clean[key];
  return JSON.stringify(sorted);
}

export function castRow(agentType: string | undefined): number {
  const i = CAST_ROWS.indexOf(agentType as AgentType);
  return i < 0 ? CAST_ROWS.indexOf("unknown") : i;
}

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

/** Variant column for an agent: a saved Gallery role look wins when agentType is passed; else explicit ordinal or id hash. */
export function castVariant(id: string, variant?: number, agentType?: string): number {
  if (agentType) {
    const picked = getRoleLook(agentType);
    if (picked > 0) return picked;
  }
  if (variant !== undefined && Number.isFinite(variant)) return ((Math.floor(variant) % CAST_VARIANTS) + CAST_VARIANTS) % CAST_VARIANTS;
  return hash(id) % CAST_VARIANTS;
}

/** Top-left pixel of a specific variant cell in the sheet (ignores saved role look overrides). */
export function castCellForVariant(agentType: string | undefined, variant: number): { x: number; y: number } {
  const col = ((Math.floor(variant) % CAST_VARIANTS) + CAST_VARIANTS) % CAST_VARIANTS;
  return { x: col * CAST_CELL, y: castRow(agentType) * CAST_CELL };
}

/** Top-left pixel of the agent's cell in the sheet. */
export function castCell(id: string, agentType: string | undefined, variant?: number): { x: number; y: number } {
  return { x: castVariant(id, variant, agentType) * CAST_CELL, y: castRow(agentType) * CAST_CELL };
}
