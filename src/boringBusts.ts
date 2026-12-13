/** Single source for Normal-mode mascot bust art: Art14 canon 64x64 exports (B13e, public/ui/busts/busts.json); light theme uses the -light variants. */
// @ts-expect-error The shared JS module has no declarations.
import { MODEL_FAMILIES } from "../server/provider-registry.mjs";
import { BUG_LANE_FALLBACK_IDS, isHubLaneId } from "./teams";

export type BustRole = "overlord" | "riffbot" | "bugs" | "buddy" | "lead" | "worker";

export const bustUrl = (role: BustRole | GuestBustRole, theme: "dark" | "light" = "dark"): string => `/ui/busts/${role}${theme === "light" ? "-light" : ""}.png`;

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
