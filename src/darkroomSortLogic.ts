import { assetStatus, type BoardAsset } from "./darkroomBoard.ts";
import { assetKey, type SkippedFolder } from "./darkroomLogic.ts";

export type SortFilter = "review" | "kept" | "removed" | "redo" | "all";
export const SORT_FILTER_OPTIONS: ReadonlyArray<{ id: SortFilter; label: string }> = [
  { id: "review", label: "To review" },
  { id: "kept", label: "Kept" },
  { id: "removed", label: "Hidden" },
  { id: "redo", label: "Redo" },
  { id: "all", label: "Everything" },
];

export const TEMPLATES_GROUP_ID = "__templates__";
export const TEMPLATES_GROUP_LABEL = "Templates and guides";
export const LARGE_PROJECT_THRESHOLD = 60;

export type DedupedAsset = {
  key: string;
  asset: BoardAsset;
  folder: string;
  template: boolean;
  copies: BoardAsset[];
  duplicateCount: number;
};

export type FolderGroup = {
  id: string;
  label: string;
  template: boolean;
  entries: DedupedAsset[];
  count: number;
  reviewCount: number;
  keptCount: number;
  removedCount: number;
  redoCount: number;
};

export type SelectionState = {
  selectedKeys: ReadonlySet<string>;
  anchorKey: string | null;
};

export type UndoItem = {
  asset: BoardAsset;
  before: string | null;
  after: string | null;
};

export type UndoEntry = {
  id: string;
  label: string;
  items: UndoItem[];
};

export type VirtualWindow = {
  columns: number;
  totalRows: number;
  totalHeight: number;
  startRow: number;
  endRow: number;
  startIndex: number;
  endIndex: number;
  offsetTop: number;
};

export const normalizeVerdict = (verdict?: string | null): string | undefined => {
  const clean = verdict?.trim().toUpperCase();
  return clean || undefined;
};

export const isRemovedVerdict = (verdict?: string | null): boolean => {
  const v = normalizeVerdict(verdict);
  return v === "REMOVED" || v === "REJECTED" || v === "FAIL";
};

export const isKeptVerdict = (verdict?: string | null): boolean => {
  const v = normalizeVerdict(verdict);
  return v === "PASS" || v === "APPROVED";
};

export const rawVerdictOf = (asset: BoardAsset, verdicts: Readonly<Record<string, string>>): string | undefined =>
  normalizeVerdict(verdicts[assetKey(asset)] ?? asset.manifest?.verdict);

export function isExplicitlyRemoved(asset: BoardAsset, verdicts: Readonly<Record<string, string>>): boolean {
  return asset.manifest?.pruned === true || isRemovedVerdict(rawVerdictOf(asset, verdicts));
}

export function classifySortStatus(asset: BoardAsset, verdicts: Readonly<Record<string, string>>): "review" | "kept" | "removed" | "redo" {
  if (isExplicitlyRemoved(asset, verdicts)) return "removed";
  const v = rawVerdictOf(asset, verdicts);
  if (v === "REDO") return "redo";
  if (isKeptVerdict(v) || asset.manifest?.promotedTo) return "kept";
  if (v === "NEEDS_REVIEW" || v === "WIP") return "review";
  if (asset.manifest?.source === "scratch" || asset.manifest?.source === "repo-scratch") return "review";
  return assetStatus(asset, verdicts) === "Good" ? "kept" : "review";
}

/**
 * Template and guide pictures (docs/, *_template.png, guides/, wireframes/, etc.)
 * are grouped separately so they do not bury real art.
 * Avoids false-positives on real character/art names like "guide_clerk.png".
 */
export function isTemplateOrGuide(asset: Pick<BoardAsset, "path" | "name">): boolean {
  const path = asset.path.replaceAll("\\", "/");
  if (/(?:^|\/)docs\//i.test(path)) return true;
  if (/(?:^|\/)(?:templates?|guides?|wireframes?|style[_-]?guides?|reference[_-]?sheets?)\//i.test(path)) return true;
  if (/(?:^|[_-])templates?(?=[_.-]|$)/i.test(asset.name)) return true;
  if (/[_-]guides?\.[a-z0-9]+$/i.test(asset.name)) return true;
  return false;
}

const WORKTREE_PREFIX_RE = /^(?:\.worktrees|worktrees|wt)\/[^/]+(?:\/[^/]+)?\//i;
const isWorktreeCopyPath = (path: string) => WORKTREE_PREFIX_RE.test(path.replaceAll("\\", "/")) || /(?:^|\/)\.worktrees\//i.test(path);
const stripWorktreePrefix = (path: string) => path.replaceAll("\\", "/").replace(WORKTREE_PREFIX_RE, "");

export function displayFolderOf(asset: BoardAsset): string {
  if (isTemplateOrGuide(asset)) return TEMPLATES_GROUP_ID;
  const raw = stripWorktreePrefix(asset.folder || "");
  return raw || "Top level";
}

function sourcePriority(asset: BoardAsset): number {
  const source = asset.manifest?.source;
  if (!source) return 0; // project file
  if (source === "generated") return 1;
  if (source === "scratch") return 2;
  return 3; // repo-scratch
}

function compareRepresentative(a: BoardAsset, b: BoardAsset, verdicts: Readonly<Record<string, string>>): number {
  const srcDiff = sourcePriority(a) - sourcePriority(b);
  if (srcDiff !== 0) return srcDiff;
  const wtDiff = Number(isWorktreeCopyPath(a.path)) - Number(isWorktreeCopyPath(b.path));
  if (wtDiff !== 0) return wtDiff;
  const verdictDiff = Number(!rawVerdictOf(a, verdicts)) - Number(!rawVerdictOf(b, verdicts));
  if (verdictDiff !== 0) return verdictDiff;
  const lenDiff = a.path.length - b.path.length;
  if (lenDiff !== 0) return lenDiff;
  return a.path.localeCompare(b.path);
}

function duplicateGroupKey(asset: BoardAsset): string {
  if (asset.contentHash && (asset.size ?? asset.manifest?.size ?? 0) > 0) {
    return `hash:${asset.size ?? asset.manifest?.size}:${asset.contentHash}`;
  }
  const size = asset.size ?? asset.manifest?.size ?? 0;
  const stripped = stripWorktreePrefix(asset.path);
  if (stripped !== asset.path.replaceAll("\\", "/") && size > 0) {
    return `wt:${size}:${stripped.toLowerCase()}`;
  }
  return `unique:${assetKey(asset)}`;
}

/**
 * Folds exact duplicates (by content hash or worktree-copy path + size) into one entry
 * so copies seen across several working copies never bury real art.
 */
export function dedupeAssets(assets: readonly BoardAsset[], verdicts: Readonly<Record<string, string>> = {}): DedupedAsset[] {
  const buckets = new Map<string, BoardAsset[]>();
  for (const asset of assets) {
    const k = duplicateGroupKey(asset);
    const list = buckets.get(k);
    if (list) list.push(asset);
    else buckets.set(k, [asset]);
  }
  const out: DedupedAsset[] = [];
  for (const copies of buckets.values()) {
    const sorted = [...copies].sort((a, b) => compareRepresentative(a, b, verdicts));
    const rep = sorted[0];
    const template = sorted.every(isTemplateOrGuide) || isTemplateOrGuide(rep);
    out.push({
      key: assetKey(rep),
      asset: rep,
      folder: template ? TEMPLATES_GROUP_ID : displayFolderOf(rep),
      template,
      copies: sorted,
      duplicateCount: sorted.length,
    });
  }
  return out;
}

export function countByFilter(entries: readonly DedupedAsset[], verdicts: Readonly<Record<string, string>>): Record<SortFilter, number> {
  let review = 0;
  let kept = 0;
  let removed = 0;
  let redo = 0;
  for (const entry of entries) {
    const status = classifySortStatus(entry.asset, verdicts);
    if (status === "removed") removed++;
    else if (status === "redo") redo++;
    else if (status === "kept") kept++;
    else review++;
  }
  return { review, kept, removed, redo, all: entries.length };
}

export function matchesSearch(entry: DedupedAsset, rawQuery: string, verdicts: Readonly<Record<string, string>>): boolean {
  const query = rawQuery.trim().toLowerCase();
  if (!query) return true;
  const { asset, folder, copies } = entry;
  const m = asset.manifest;
  const fields: Array<string | undefined> = [
    asset.name,
    asset.path,
    folder === TEMPLATES_GROUP_ID ? TEMPLATES_GROUP_LABEL : folder,
    m?.unit,
    m?.lane,
    m?.kind,
    m?.takeLabel,
    m?.prompt,
    m?.layer,
    m?.anchorRef,
    m?.provider,
    m?.model,
    rawVerdictOf(asset, verdicts),
    ...(m?.tags ?? []),
    ...copies.map((c) => c.path),
  ];
  return fields.some((field) => field?.toLowerCase().includes(query));
}

export function filterSortEntries(
  entries: readonly DedupedAsset[],
  verdicts: Readonly<Record<string, string>>,
  { filter, search = "", folder = "" }: { filter: SortFilter; search?: string; folder?: string },
): DedupedAsset[] {
  return entries.filter((entry) => {
    if (filter !== "all" && classifySortStatus(entry.asset, verdicts) !== filter) return false;
    if (folder && entry.folder !== folder) return false;
    if (!matchesSearch(entry, search, verdicts)) return false;
    return true;
  });
}

export function groupEntriesByFolder(
  entries: readonly DedupedAsset[],
  verdicts: Readonly<Record<string, string>>,
): FolderGroup[] {
  const map = new Map<string, FolderGroup>();
  for (const entry of entries) {
    const id = entry.folder;
    let group = map.get(id);
    if (!group) {
      group = {
        id,
        label: id === TEMPLATES_GROUP_ID ? TEMPLATES_GROUP_LABEL : id,
        template: id === TEMPLATES_GROUP_ID,
        entries: [],
        count: 0,
        reviewCount: 0,
        keptCount: 0,
        removedCount: 0,
        redoCount: 0,
      };
      map.set(id, group);
    }
    group.entries.push(entry);
    group.count++;
    const status = classifySortStatus(entry.asset, verdicts);
    if (status === "removed") group.removedCount++;
    else if (status === "redo") group.redoCount++;
    else if (status === "kept") group.keptCount++;
    else group.reviewCount++;
  }
  const groups = [...map.values()];
  for (const group of groups) {
    group.entries.sort((a, b) => a.asset.name.localeCompare(b.asset.name) || a.asset.path.localeCompare(b.asset.path));
  }
  return groups.sort((a, b) => {
    if (a.template !== b.template) return a.template ? 1 : -1;
    return a.label.localeCompare(b.label);
  });
}

/**
 * Default collapse map for folder groups:
 * - Templates & guides are always collapsed.
 * - On a large project (>= 60 items), all groups except the first real group are collapsed
 *   so the first screen is immediately useful without scrolling.
 */
export function defaultCollapsedGroups(groups: readonly FolderGroup[], totalItems: number): Record<string, boolean> {
  const isLarge = totalItems >= LARGE_PROJECT_THRESHOLD;
  const collapsed: Record<string, boolean> = {};
  let openedFirst = false;
  for (const group of groups) {
    if (group.template) {
      collapsed[group.id] = true;
    } else if (isLarge) {
      if (!openedFirst) {
        collapsed[group.id] = false;
        openedFirst = true;
      } else {
        collapsed[group.id] = true;
      }
    } else {
      collapsed[group.id] = false;
    }
  }
  return collapsed;
}

export function pickDefaultSortFilter(counts: Partial<Record<SortFilter, number>> & { review: number }, totalItems: number): SortFilter {
  if (totalItems >= LARGE_PROJECT_THRESHOLD && counts.review > 0) return "review";
  if (counts.review > 0) return "review";
  if ((counts.redo ?? 0) > 0) return "redo";
  return "all";
}

const collapsedKey = (projectId: string) => `vs.darkroom.collapsed:${projectId}`;
type SimpleStorage = Pick<Storage, "getItem" | "setItem">;

export function loadCollapsedGroups(projectId: string, storage: SimpleStorage): Record<string, boolean> {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(collapsedKey(projectId)) ?? "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, boolean> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "boolean") out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function saveCollapsedGroups(projectId: string, storage: SimpleStorage, state: Readonly<Record<string, boolean>>): void {
  try {
    storage.setItem(collapsedKey(projectId), JSON.stringify(state));
  } catch {
    // Ignore storage quota/privacy failures; in-memory state still works.
  }
}

export const emptySelection = (): SelectionState => ({ selectedKeys: new Set(), anchorKey: null });

export function applySelectionClick(
  state: SelectionState,
  orderedKeys: readonly string[],
  clickedKey: string,
  modifiers: { ctrlKey?: boolean; metaKey?: boolean; shiftKey?: boolean } = {},
): SelectionState {
  const toggle = Boolean(modifiers.ctrlKey || modifiers.metaKey);
  if (modifiers.shiftKey && state.anchorKey) {
    const a = orderedKeys.indexOf(state.anchorKey);
    const b = orderedKeys.indexOf(clickedKey);
    if (a !== -1 && b !== -1) {
      const start = Math.min(a, b);
      const end = Math.max(a, b);
      const next = toggle ? new Set(state.selectedKeys) : new Set<string>();
      for (let i = start; i <= end; i++) next.add(orderedKeys[i]);
      return { selectedKeys: next, anchorKey: state.anchorKey };
    }
  }
  if (toggle) {
    const next = new Set(state.selectedKeys);
    if (next.has(clickedKey)) next.delete(clickedKey);
    else next.add(clickedKey);
    return { selectedKeys: next, anchorKey: clickedKey };
  }
  return { selectedKeys: new Set([clickedKey]), anchorKey: clickedKey };
}

export function toggleFolderSelection(state: SelectionState, folderKeys: readonly string[]): SelectionState {
  if (!folderKeys.length) return state;
  const allSelected = folderKeys.every((k) => state.selectedKeys.has(k));
  const next = new Set(state.selectedKeys);
  if (allSelected) {
    for (const k of folderKeys) next.delete(k);
  } else {
    for (const k of folderKeys) next.add(k);
  }
  return { selectedKeys: next, anchorKey: folderKeys[folderKeys.length - 1] ?? state.anchorKey };
}

export function isCopySortable(asset: BoardAsset): boolean {
  return !asset.manifest?.pruned && asset.manifest?.source !== "repo-scratch";
}

export function unsortableCopyReason(asset: BoardAsset): string | null {
  if (asset.manifest?.pruned) return "deleted earlier (info only)";
  if (asset.manifest?.source === "repo-scratch") return "lives in repo scratch folder (read-only)";
  return null;
}

export function buildUndoEntry(
  label: string,
  entries: readonly DedupedAsset[],
  verdicts: Readonly<Record<string, string>>,
  nextVerdict: string | null,
): UndoEntry {
  const seen = new Set<string>();
  const items: UndoItem[] = [];
  for (const entry of entries) {
    for (const copy of entry.copies) {
      if (!isCopySortable(copy)) continue;
      const key = assetKey(copy);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({
        asset: copy,
        before: rawVerdictOf(copy, verdicts) ?? null,
        after: nextVerdict,
      });
    }
  }
  return { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, label, items };
}

export function pushUndo(stack: readonly UndoEntry[], entry: UndoEntry, max = 50): UndoEntry[] {
  if (!entry.items.length) return [...stack];
  return [...stack, entry].slice(-max);
}

export function popUndo(stack: readonly UndoEntry[]): { entry?: UndoEntry; rest: UndoEntry[] } {
  if (!stack.length) return { rest: [] };
  return { entry: stack[stack.length - 1], rest: stack.slice(0, -1) };
}

/** Keeps the cursor on the next picture after the current one leaves a filtered list. */
export function clampSortCursor(cursor: number, length: number): number {
  if (length <= 0) return 0;
  return Math.max(0, Math.min(cursor, length - 1));
}

export function preloadSlice<T>(items: readonly T[], cursor: number, ahead = 4, behind = 1): T[] {
  if (!items.length) return [];
  const out: T[] = [];
  const from = Math.max(0, cursor - behind);
  const to = Math.min(items.length - 1, cursor + ahead);
  for (let i = from; i <= to; i++) {
    if (i !== cursor) out.push(items[i]);
  }
  return out;
}

/** Computes the visible row slice for a virtualized folder grid. */
export function computeVisibleWindow({
  totalItems,
  containerWidth,
  scrollTop,
  viewportHeight,
  minCardWidth = 176,
  rowHeight = 192,
  gap = 10,
  overscanRows = 2,
}: {
  totalItems: number;
  containerWidth: number;
  scrollTop: number;
  viewportHeight: number;
  minCardWidth?: number;
  rowHeight?: number;
  gap?: number;
  overscanRows?: number;
}): VirtualWindow {
  if (totalItems <= 0) {
    return { columns: 1, totalRows: 0, totalHeight: 0, startRow: 0, endRow: 0, startIndex: 0, endIndex: 0, offsetTop: 0 };
  }
  const safeWidth = Math.max(minCardWidth, containerWidth);
  const columns = Math.max(1, Math.floor((safeWidth + gap) / (minCardWidth + gap)));
  const totalRows = Math.ceil(totalItems / columns);
  const pitch = rowHeight + gap;
  const totalHeight = Math.max(0, totalRows * pitch - gap);
  const safeScrollTop = Math.max(0, scrollTop);
  const safeViewport = Math.max(rowHeight, viewportHeight);
  const firstVisible = Math.floor(safeScrollTop / pitch);
  const lastVisible = Math.ceil((safeScrollTop + safeViewport) / pitch);
  const startRow = Math.max(0, firstVisible - overscanRows);
  const endRow = Math.min(totalRows, lastVisible + overscanRows);
  const startIndex = startRow * columns;
  const endIndex = Math.min(totalItems, endRow * columns);
  return {
    columns,
    totalRows,
    totalHeight,
    startRow,
    endRow,
    startIndex,
    endIndex,
    offsetTop: startRow * pitch,
  };
}

export function formatSkippedWarning(skipped?: readonly SkippedFolder[], filesTruncated = false): string {
  const parts: string[] = [];
  if (skipped?.length) {
    const shown = skipped.slice(0, 4).map(({ folder, reason }) => `${folder} (${reason})`);
    const extra = skipped.length > 4 ? ` and ${skipped.length - 4} more` : "";
    parts.push(`Some folders were not read: ${shown.join(", ")}${extra}.`);
  }
  if (filesTruncated) {
    parts.push("The project file list hit its safety limit, so some very deep or extra files may not appear.");
  }
  return parts.join(" ");
}

export type SortFitMode = "fit" | "1x";
export const SORT_FIT_KEY = "vs.darkroom.sortFit";

export function loadSortFitMode(storage: Pick<Storage, "getItem">): SortFitMode {
  try {
    return storage.getItem(SORT_FIT_KEY) === "1x" ? "1x" : "fit";
  } catch {
    return "fit";
  }
}

export function saveSortFitMode(storage: Pick<Storage, "setItem">, mode: SortFitMode): void {
  try {
    storage.setItem(SORT_FIT_KEY, mode);
  } catch {
    // Ignore storage quota/privacy failures.
  }
}

/**
 * Computes displayed dimensions for sort mode:
 * - In "1x" mode, show natural pixel dimensions.
 * - In "fit" mode, small pictures scale up to the largest whole-number factor that fits (capped at maxIntegerScale).
 * - Pictures larger than the stage stay fit-to-stage ("contain").
 */
export function computeSortMediaScale({
  naturalWidth,
  naturalHeight,
  stageWidth,
  stageHeight,
  fitMode,
  maxIntegerScale = 16,
}: {
  naturalWidth: number;
  naturalHeight: number;
  stageWidth: number;
  stageHeight: number;
  fitMode: SortFitMode;
  maxIntegerScale?: number;
}): { width: number; height: number; scale: number; contain: boolean; integerScaled: boolean } {
  const nw = Math.max(1, naturalWidth);
  const nh = Math.max(1, naturalHeight);
  if (fitMode === "1x" || stageWidth <= 0 || stageHeight <= 0) {
    return { width: nw, height: nh, scale: 1, contain: false, integerScaled: false };
  }
  if (nw > stageWidth || nh > stageHeight) {
    const scale = Math.min(stageWidth / nw, stageHeight / nh);
    return {
      width: Math.max(1, Math.round(nw * scale)),
      height: Math.max(1, Math.round(nh * scale)),
      scale,
      contain: true,
      integerScaled: false,
    };
  }
  const scale = Math.min(maxIntegerScale, Math.max(1, Math.floor(Math.min(stageWidth / nw, stageHeight / nh))));
  return {
    width: nw * scale,
    height: nh * scale,
    scale,
    contain: false,
    integerScaled: true,
  };
}

/** Collects every file path to include in a delete request (including folded duplicate copies). */
export function collectRemovedPaths(entries: readonly DedupedAsset[]): string[] {
  const paths = new Set<string>();
  for (const entry of entries) {
    for (const copy of entry.copies) {
      if (!copy.manifest?.pruned) paths.add(copy.path);
    }
  }
  return [...paths].sort((a, b) => a.localeCompare(b));
}

/**
 * Splits a long filename into a truncatable head and a protected tail so flex
 * middle-truncation keeps the distinguishing suffix and extension visible.
 */
export function splitFilenameForDisplay(name: string, tailChars = 12): { head: string; tail: string } {
  if (!name || name.length <= tailChars + 4) return { head: name, tail: "" };
  const ideal = name.length - tailChars;
  const minIdx = Math.max(4, name.length - (tailChars + 3));
  const maxIdx = Math.min(name.length - 6, name.length - Math.max(6, tailChars - 4));
  let splitAt = ideal;
  let bestDist = Infinity;
  for (let i = minIdx; i <= maxIdx; i++) {
    const ch = name[i];
    if (ch === "_" || ch === "-" || ch === "." || ch === " ") {
      const dist = Math.abs(i - ideal);
      if (dist < bestDist) {
        bestDist = dist;
        splitAt = i;
      }
    }
  }
  return { head: name.slice(0, splitAt), tail: name.slice(splitAt) };
}
