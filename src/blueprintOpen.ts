import type { BlueprintNode } from "./blueprintLogic.ts";
import { nodeName } from "./blueprintScreens.ts";
import { normalizeRepoPath } from "./fileLinks.ts";

export type BlueprintStationRef = {
  id: string;
  label: string;
  /** True when the station has a real view to show (Try or any descriptor with a Body). */
  hasBody: boolean;
};

export type WireframeScreenRef = {
  screenId: string;
  name?: string;
};

export type BlueprintOpenTarget =
  | { kind: "station"; stationId: string; label: string }
  | { kind: "decide"; label: string }
  | { kind: "home"; label: string }
  | { kind: "return"; label: string }
  | { kind: "wireframe"; screenId: string; label: string }
  | { kind: "file"; path: string; line: number; label: string };

export type BlueprintOpenResolution =
  | { ok: true; target: BlueprintOpenTarget }
  | { ok: false; reason: string };

const SCREEN_ID_RE = /^[a-z][a-z0-9-]{0,63}$/;
const SOURCE_FILE_EXT_RE = /\.(?:tscn|gd|tsx|jsx|ts|js|mjs)$/i;
const normalizeKey = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "");
const stripSuffix = (key: string) => {
  const stripped = key.replace(/(?:screen|page|view)$/, "");
  return stripped.length > 0 ? stripped : key;
};
const slugify = (value: string) => value
  .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
  .replace(/([A-Z])([A-Z][a-z])/g, "$1-$2")
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, "-")
  .replace(/^-+|-+$/g, "")
  .slice(0, 64);

const VIBE_SQUAD_PAGES: Record<string, { kind: "home" | "decide" | "return"; label: string }> = {
  home: { kind: "home", label: "Home" },
  boringhome: { kind: "home", label: "Home" },
  decide: { kind: "decide", label: "Decide" },
  boringdecisiondesk: { kind: "decide", label: "Decide" },
  whileyouwereaway: { kind: "return", label: "While you were away" },
  boringreturnview: { kind: "return", label: "While you were away" },
  return: { kind: "return", label: "While you were away" },
};

function wireframeCandidates(node: Pick<BlueprintNode, "id" | "kind" | "label" | "route" | "meta">): Set<string> {
  const raw = [
    node.meta?.title,
    nodeName(node),
    node.label,
    node.route && node.route !== "/" ? node.route.replace(/^\/+/, "").replace(/\//g, "-") : undefined,
    SCREEN_ID_RE.test(node.id) ? node.id : undefined,
  ];
  const keys = new Set<string>();
  for (const item of raw) {
    if (!item) continue;
    const norm = normalizeKey(item);
    if (norm) {
      keys.add(norm);
      keys.add(stripSuffix(norm));
    }
    const slug = slugify(item);
    if (slug) {
      const slugNorm = normalizeKey(slug);
      keys.add(slugNorm);
      keys.add(stripSuffix(slugNorm));
    }
  }
  return keys;
}

function findWireframeScreen(
  node: Pick<BlueprintNode, "id" | "kind" | "label" | "route" | "meta">,
  wireframeScreens: readonly WireframeScreenRef[],
): WireframeScreenRef | undefined {
  if (!wireframeScreens.length) return undefined;
  const candidates = wireframeCandidates(node);
  if (!candidates.size) return undefined;
  // Prefer exact normalized match on screenId, then name, before suffix-stripped matches.
  // When two Wireframe screens share a short name, an exact screenId match always wins.
  const exactById = wireframeScreens.find((wf) => {
    const idKey = normalizeKey(wf.screenId);
    return Boolean(idKey && candidates.has(idKey));
  });
  if (exactById) return exactById;
  const exactByName = wireframeScreens.find((wf) => {
    const nameKey = wf.name ? normalizeKey(wf.name) : "";
    return Boolean(nameKey && candidates.has(nameKey));
  });
  if (exactByName) return exactByName;
  const strippedById = wireframeScreens.find((wf) => {
    const idKey = stripSuffix(normalizeKey(wf.screenId));
    return Boolean(idKey && candidates.has(idKey));
  });
  if (strippedById) return strippedById;
  return wireframeScreens.find((wf) => {
    const nameKey = wf.name ? stripSuffix(normalizeKey(wf.name)) : "";
    return Boolean(nameKey && candidates.has(nameKey));
  });
}

function findVibeSquadStation(
  node: Pick<BlueprintNode, "id" | "kind" | "label" | "meta">,
  stations: readonly BlueprintStationRef[],
): BlueprintStationRef | undefined {
  const keys = new Set<string>();
  if (node.meta?.title) {
    keys.add(normalizeKey(node.meta.title));
  } else {
    keys.add(normalizeKey(node.label));
    const display = nodeName(node);
    if (display) keys.add(normalizeKey(display));
    if (SCREEN_ID_RE.test(node.id)) keys.add(normalizeKey(node.id));
  }
  return stations.find((station) =>
    keys.has(normalizeKey(station.id)) || keys.has(normalizeKey(station.label)),
  );
}

function sourceFileTarget(
  node: Pick<BlueprintNode, "label" | "meta"> & { file?: string; line?: number },
): BlueprintOpenTarget | undefined {
  if (!node.file) return undefined;
  const clean = normalizeRepoPath(node.file);
  if (!clean || clean.includes("\0") || clean.endsWith("/") || !SOURCE_FILE_EXT_RE.test(clean)) return undefined;
  const line = typeof node.line === "number" && Number.isSafeInteger(node.line) && node.line > 0 ? node.line : 1;
  return { kind: "file", path: clean, line, label: nodeName(node as BlueprintNode) || clean };
}

/** Decide where "Open screen" goes for a Blueprint node: VibeSquad's own page first, else Wireframe, else its source file. */
export function resolveOpenScreen(opts: {
  projectId: string;
  node: Pick<BlueprintNode, "id" | "kind" | "label" | "route" | "meta"> & { file?: string; line?: number };
  stations: readonly BlueprintStationRef[];
  wireframeScreens: readonly WireframeScreenRef[];
  wireframeLoading?: boolean;
}): BlueprintOpenResolution {
  const { projectId, node, stations, wireframeScreens, wireframeLoading } = opts;
  if (node.kind !== "screen") return { ok: false, reason: "Only screens can be opened" };

  let unbuiltStation = false;
  if (projectId.toLowerCase() === "vibesquad") {
    const pageKeys = node.meta?.title
      ? [normalizeKey(node.meta.title), normalizeKey(node.label)]
      : [normalizeKey(node.label), normalizeKey(nodeName(node))];
    for (const key of pageKeys) {
      const special = Object.hasOwn(VIBE_SQUAD_PAGES, key) ? VIBE_SQUAD_PAGES[key] : undefined;
      if (special) return { ok: true, target: special };
    }
    const station = findVibeSquadStation(node, stations);
    if (station) {
      if (station.id === "blueprint") return { ok: false, reason: "Already open" };
      if (station.hasBody) return { ok: true, target: { kind: "station", stationId: station.id, label: station.label } };
      unbuiltStation = true;
    }
  }

  const wf = findWireframeScreen(node, wireframeScreens);
  if (wf) {
    return { ok: true, target: { kind: "wireframe", screenId: wf.screenId, label: wf.name || wf.screenId } };
  }

  if (wireframeLoading) return { ok: false, reason: "Checking…" };
  if (unbuiltStation) return { ok: false, reason: "Not built yet" };
  const fileTarget = sourceFileTarget(node);
  if (fileTarget) return { ok: true, target: fileTarget };
  return { ok: false, reason: "No preview yet" };
}

export function openScreenTitle(target: BlueprintOpenTarget): string {
  if (target.kind === "wireframe") return `Open ${target.label} in Wireframe`;
  if (target.kind === "file") return `Open ${target.path}:${target.line}`;
  return `Open ${target.label}`;
}

export function mergeWireframeScreens(...lists: (readonly WireframeScreenRef[])[]): WireframeScreenRef[] {
  const byId = new Map<string, WireframeScreenRef>();
  for (const list of lists) {
    for (const entry of list) {
      if (!entry.screenId || !SCREEN_ID_RE.test(entry.screenId)) continue;
      const existing = byId.get(entry.screenId);
      if (!existing) byId.set(entry.screenId, { screenId: entry.screenId, ...(entry.name ? { name: entry.name } : null) });
      else if (!existing.name && entry.name) byId.set(entry.screenId, { screenId: entry.screenId, name: entry.name });
    }
  }
  return [...byId.values()];
}

const SELECTION_KEY_PREFIX = "vs.blueprint.selected.v1:";
const BACK_WINDOW_MS = 5000;
const lastSelection = new Map<string, string>();
let backPendingUrl: string | null = null;
let backPendingAt = 0;
let popstateBound = false;

function ensureBackListener() {
  if (popstateBound || typeof window === "undefined") return;
  popstateBound = true;
  window.addEventListener("popstate", () => {
    backPendingUrl = window.location.href;
    backPendingAt = Date.now();
  });
}
ensureBackListener();

/** Record that the current URL was reached via browser Back/Forward navigation. */
export function markBlueprintBackNavigation(url?: string) {
  backPendingUrl = url ?? (typeof window !== "undefined" ? window.location.href : null);
  backPendingAt = Date.now();
}

/** True when Blueprint is mounting right after a Back/Forward navigation to the current URL. */
export function isBlueprintBackPending(): boolean {
  if (typeof window === "undefined") return false;
  ensureBackListener();
  if (backPendingUrl && backPendingUrl === window.location.href && Date.now() - backPendingAt < BACK_WINDOW_MS) {
    return true;
  }
  try {
    const nav = performance?.getEntriesByType?.("navigation")?.[0] as PerformanceNavigationTiming | undefined;
    return nav?.type === "back_forward";
  } catch {
    return false;
  }
}

export function clearBlueprintBackPending() {
  backPendingUrl = null;
  backPendingAt = 0;
}

/** Remember the selected Blueprint node so pressing Back from an opened screen restores it even across remounts. */
export function saveBlueprintSelection(projectId: string, nodeId: string | null) {
  if (!projectId) return;
  if (nodeId) lastSelection.set(projectId, nodeId);
  else lastSelection.delete(projectId);
  try {
    if (typeof sessionStorage === "undefined") return;
    const key = `${SELECTION_KEY_PREFIX}${projectId}`;
    if (nodeId) sessionStorage.setItem(key, nodeId);
    else sessionStorage.removeItem(key);
  } catch { /* sessionStorage unavailable: in-memory map still works */ }
}

export function loadBlueprintSelection(projectId: string): string | null {
  if (!projectId) return null;
  const cached = lastSelection.get(projectId);
  if (cached) return cached;
  try {
    if (typeof sessionStorage === "undefined") return null;
    return sessionStorage.getItem(`${SELECTION_KEY_PREFIX}${projectId}`) || null;
  } catch {
    return null;
  }
}

export function resetBlueprintSelectionsForTest() {
  lastSelection.clear();
  clearBlueprintBackPending();
  try {
    if (typeof sessionStorage === "undefined") return;
    for (let i = sessionStorage.length - 1; i >= 0; i--) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(SELECTION_KEY_PREFIX)) sessionStorage.removeItem(key);
    }
  } catch { /* ignore */ }
}
