/** Single source for Normal-mode mascot bust art: Art14 canon 64x64 exports (B13e, public/ui/busts/busts.json); light theme uses the -light variants. */
// @ts-expect-error The shared JS module has no declarations.
import { MODEL_FAMILIES } from "../server/provider-registry.mjs";
import { BUG_LANE_FALLBACK_IDS, isHubLaneId } from "./teams";

export type BustRole = "overlord" | "riffbot" | "bugs" | "buddy" | "lead" | "worker";

// Matches src/cast.ts (kept inline so standalone Node tests that transform only boringBusts.ts keep passing).
const ROLE_LOOK_PREFS_KEY = "vs.prefs.v1";
const ROLE_LOOK_PREF_KEY = "app.roleLooks";
const ROLE_LOOK_CHANGED_EVENT = "vs:role-looks-changed";
const CAST_CELL = 64;
const CAST_VARIANTS = 4;
const CAST_SHEET_URL = `${(import.meta as { env?: { BASE_URL?: string } }).env?.BASE_URL ?? "/"}cast.png`;
const BUST_CAST_ROW: Readonly<Record<string, number>> = { lead: 0, buddy: 2, worker: 4 };

let castSheetImg: HTMLImageElement | null = null;
let castSheetState: "idle" | "loading" | "ready" | "failed" = "idle";
const castCellDataUrls = new Map<string, string>();

function readSavedRoleLook(role: string): number {
  if (!(role in BUST_CAST_ROW)) return 0;
  try {
    if (typeof localStorage === "undefined") return 0;
    const raw = localStorage.getItem(ROLE_LOOK_PREFS_KEY);
    if (!raw) return 0;
    const prefs = JSON.parse(raw) as Record<string, unknown> | null;
    const looksRaw = prefs?.[ROLE_LOOK_PREF_KEY];
    if (typeof looksRaw !== "string" || !looksRaw.trim()) return 0;
    const looks = JSON.parse(looksRaw) as Record<string, unknown> | null;
    const v = looks?.[role];
    return typeof v === "number" && Number.isInteger(v) && v >= 1 && v < CAST_VARIANTS ? v : 0;
  } catch {
    return 0;
  }
}

function ensureCastSheetLoaded(): void {
  if (castSheetState !== "idle" || typeof Image === "undefined" || typeof document === "undefined") return;
  castSheetState = "loading";
  const img = new Image();
  img.onload = () => {
    castSheetImg = img;
    castSheetState = "ready";
    if (typeof window !== "undefined") window.dispatchEvent(new Event(ROLE_LOOK_CHANGED_EVENT));
  };
  img.onerror = () => {
    castSheetState = "failed";
  };
  img.src = CAST_SHEET_URL;
}

function croppedCastCellUrl(role: string, variant: number): string | null {
  const row = BUST_CAST_ROW[role];
  if (row === undefined || variant < 1 || variant >= CAST_VARIANTS) return null;
  const cacheKey = `${role}:${variant}`;
  const cached = castCellDataUrls.get(cacheKey);
  if (cached) return cached;
  if (castSheetState !== "ready" || !castSheetImg || typeof document === "undefined") {
    ensureCastSheetLoaded();
    return null;
  }
  try {
    const canvas = document.createElement("canvas");
    canvas.width = CAST_CELL;
    canvas.height = CAST_CELL;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(castSheetImg, variant * CAST_CELL, row * CAST_CELL, CAST_CELL, CAST_CELL, 0, 0, CAST_CELL, CAST_CELL);
    const dataUrl = canvas.toDataURL("image/png");
    castCellDataUrls.set(cacheKey, dataUrl);
    return dataUrl;
  } catch {
    return null;
  }
}

// Preload cast.png early when a non-default role look is saved or chosen (prevents flash when switching views).
function preloadIfCustomRoleLook(): void {
  if (readSavedRoleLook("lead") > 0 || readSavedRoleLook("buddy") > 0 || readSavedRoleLook("worker") > 0) {
    ensureCastSheetLoaded();
  }
}
preloadIfCustomRoleLook();
if (typeof window !== "undefined") {
  window.addEventListener(ROLE_LOOK_CHANGED_EVENT, preloadIfCustomRoleLook);
}

export const bustUrl = (role: BustRole | GuestBustRole, theme: "dark" | "light" = "dark"): string => {
  const picked = readSavedRoleLook(role);
  if (picked > 0) {
    const custom = croppedCastCellUrl(role, picked);
    if (custom) return custom;
  }
  return `/ui/busts/${role}${theme === "light" ? "-light" : ""}.png`;
};

const norm = (v: unknown): string => String(v ?? "").trim().toLowerCase();

/** Hub lane ids that map to the Desk (Overlord lead / RiffBot brainstorm), regardless of what the registry says. */
const HUB_LANE_IDS = new Set(["hub", "overlord", "_overlord", "riffbot", "_riffbot"]);

/** Map an agent's labels to its bust. Hub lane = Desk (Overlord lead / RiffBot brainstorm); bug lane = Bugs. */
export function bustRoleForAgent(agent?: { labels?: Record<string, string> } | null): BustRole {
  const labels = agent?.labels ?? {};
  const role = norm(labels.role);
  const lane = norm(labels.lane);
  if (lane === "_bugs" || BUG_LANE_FALLBACK_IDS.includes(lane)) return "bugs";
  const hub = HUB_LANE_IDS.has(lane) || isHubLaneId(lane);
  if (hub) {
    if (role === "lead") return "overlord";
    if (role === "brainstorm") return "riffbot";
  }
  if (role === "brainstorm") return "buddy";
  if (role === "lead") return "lead";
  return "worker";
}

// ─── Conference B2: guest face ────────────────────────────────────────────────
// A council guest (docs/PLAN_CONFERENCE_ASK2_1213.md B2) gets a per-family face. Real art (@art "guest busts per model family",
// Art15) will register `guest-<family>` / `guest-other` ids in busts.json and load through bustUrl("guest-" + family, theme).
// Until an id is registered the face is the Buddy (brainstorm) bust tinted per family in CSS (a hue-rotate); registering the
// id upgrades it with no UI change. The guest face is never the RiffBot's own bust.
export type GuestBustRole = `guest-${string}`;
export const guestRoleFor = (family: unknown): GuestBustRole => `guest-${norm(family).replace(/[^a-z0-9-]/g, "") || "other"}`;

/** Hue rotation (deg) of the Buddy bust per model family: distinct, stable, and never 0 (0 = the unmodified Buddy). */
export const GUEST_HUE: Readonly<Record<string, number>> = Object.freeze(
  Object.fromEntries(Object.entries<{ guestBustHue?: number }>(MODEL_FAMILIES).flatMap(([id, { guestBustHue }]) =>
    guestBustHue === undefined ? [] : [[id, guestBustHue]],
  )),
);
/** Stable hue for a family outside the table (so two unknown families still differ from each other). */
export function guestHue(family: unknown): number {
  const f = norm(family);
  if (Object.hasOwn(GUEST_HUE, f)) return GUEST_HUE[f];
  let h = 0;
  for (const ch of f) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return 40 + (h % 280);
}

export type GuestBust = { src: string; /** true = the CSS-tinted Buddy stand-in */ tinted: boolean; hue: number; role: string };

/** Which art a guest family uses. `registered` = the ids busts.json lists (null while unknown/unfetched = tint). */
export function guestBust(family: unknown, theme: "dark" | "light", registered: ReadonlySet<string> | null): GuestBust {
  const own = guestRoleFor(family);
  const hue = guestHue(family);
  if (registered?.has(own)) return { src: bustUrl(own, theme), tinted: false, hue, role: own };
  if (registered?.has("guest-other")) return { src: bustUrl("guest-other", theme), tinted: false, hue, role: "guest-other" };
  return { src: bustUrl("buddy", theme), tinted: true, hue, role: "buddy" };
}

let registryCache: Promise<ReadonlySet<string>> | null = null;
/** The bust ids busts.json registers (fetched once; any failure = an empty set = the tinted stand-in). */
export function loadBustRegistry(fetchImpl: typeof fetch = fetch): Promise<ReadonlySet<string>> {
  registryCache ??= fetchImpl("/ui/busts/busts.json")
    .then((r) => (r.ok ? r.json() : null))
    .then((j) => new Set<string>((Array.isArray(j?.roles) ? j.roles : []).map((r: { id?: unknown }) => String(r?.id ?? "")).filter(Boolean)) as ReadonlySet<string>)
    .catch(() => new Set<string>() as ReadonlySet<string>);
  return registryCache;
}
