export type MediaKind = "image" | "audio" | "video";
export type AssetSource = "generated" | "scratch" | "repo-scratch";
export type SourceFilter = "all" | "project" | "generated";
export type SkippedFolder = { source: AssetSource; folder: string; reason: string };
export type GeneratedAssetItem = {
  source: AssetSource;
  path: string;
  name: string;
  ext: string;
  size: number;
  modifiedAt: string;
  contentHash?: string;
  unit?: string;
  lane?: string;
  file?: string;
  round?: number;
  kind?: string;
  mediaKind?: MediaKind;
  tags?: string[];
  prompt?: string;
  agent?: string;
  provider?: string;
  model?: string;
  verdict?: string;
  pinned?: boolean;
  pruned?: boolean;
  takeLabel?: string;
  layer?: string;
  anchorRef?: string;
  parentTake?: string;
  palette?: string;
  promotedTo?: string;
  ts?: string;
};
export type GeneratedAssetIndex = {
  items: GeneratedAssetItem[];
  verdicts?: Record<string, string>; // keyed by assetKey for project and scratch media
  counts: { generated: number; scratch: number; repoScratch: number };
  totalCounts?: { generated: number; scratch: number; repoScratch: number };
  total?: number;
  offset?: number;
  limit?: number;
  hasMore?: boolean;
  nextOffset?: number | null;
  listVersion?: string;
  truncated: boolean;
  skippedFolders?: SkippedFolder[];
};
export type MediaAsset = { path: string; name: string; folder: string; kind: MediaKind; size?: number; contentHash?: string; manifest?: GeneratedAssetItem };

const MEDIA_EXTENSION: Readonly<Record<string, MediaKind>> = {
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", svg: "image", bmp: "image", ico: "image",
  mp3: "audio", wav: "audio", ogg: "audio", m4a: "audio", flac: "audio", aac: "audio",
  mp4: "video", webm: "video", mov: "video",
};

const extensionKind = (path: string) => MEDIA_EXTENSION[/\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase() ?? ""];

function mediaAsset(path: string, mediaKind?: MediaKind): MediaAsset[] {
  const kind = mediaKind === "audio" ? mediaKind : extensionKind(path);
  if (kind !== "image" && kind !== "audio" && kind !== "video") return [];
  const split = path.lastIndexOf("/");
  return [{ path, kind, name: path.slice(split + 1), folder: path.slice(0, Math.max(0, split)) }];
}

export function indexMedia(paths: readonly string[]): MediaAsset[] {
  return paths.flatMap((path) => mediaAsset(path)).sort((a, b) => a.path.localeCompare(b.path));
}

export function indexGeneratedMedia(items: readonly GeneratedAssetItem[]): MediaAsset[] {
  return items.flatMap((manifest) => mediaAsset(manifest.path, manifest.mediaKind).map((asset) => ({
    ...asset, size: manifest.size, contentHash: manifest.contentHash, manifest,
  })))
    .sort((a, b) => a.path.localeCompare(b.path));
}

export function partitionDarkroomAudio<T extends Pick<MediaAsset, "path" | "kind" | "manifest"> & { mediaKind?: MediaKind }>(
  items: readonly T[],
): { visual: T[]; audio: T[] } {
  const visual: T[] = [];
  const audio: T[] = [];
  for (const item of items) {
    if (item.kind === "audio" || item.mediaKind === "audio" || item.manifest?.mediaKind === "audio"
      || extensionKind(item.path) === "audio") {
      if (!item.manifest?.pruned) audio.push(item);
    } else visual.push(item);
  }
  return { visual, audio };
}

export function formatAudioTime(seconds: number): string {
  const whole = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  return Math.floor(whole / 60) + ":" + String(whole % 60).padStart(2, "0");
}

export const assetKey = (asset: MediaAsset) => `${asset.manifest?.source ?? "project"}:${asset.path}`;
export const roundToken = (round?: number) => round == null ? undefined : `r${round}`;

export function generatedMediaUrl(cwd: string, asset?: Pick<GeneratedAssetItem, "source" | "path">): string {
  const project = cwd.replaceAll("\\", "/").replace(/\/+$/, "").split("/").pop() ?? "";
  const query = `project=${encodeURIComponent(project)}&cwd=${encodeURIComponent(cwd)}`;
  return asset
    ? `/__vibesquad/darkroom/asset?${query}&source=${encodeURIComponent(asset.source)}&path=${encodeURIComponent(asset.path)}`
    : `/__vibesquad/darkroom/generated?${query}`;
}

export function resolvePromotedAsset(assets: readonly MediaAsset[], cwd: string, promotedTo?: string): MediaAsset | undefined {
  if (!promotedTo) return;
  const root = cwd.replaceAll("\\", "/").replace(/\/+$/, "") + "/";
  const target = promotedTo.replaceAll("\\", "/");
  const relative = target.startsWith(root) ? target.slice(root.length) : target;
  if (/^(?:\/|[a-z]:)/i.test(relative) || relative.split("/").includes("..")) return;
  const path = relative.split("/").filter((segment) => segment && segment !== ".").join("/");
  return assets.find((asset) => !asset.manifest && asset.path === path);
}

export function filterMedia(
  assets: readonly MediaAsset[], search: string, kind: MediaKind | "all",
  source: SourceFilter = "all", manifestKind = "",
): MediaAsset[] {
  const query = search.trim().toLowerCase();
  return assets.filter((asset) => {
    const manifest = asset.manifest;
    if ((source === "project" && manifest) || (source === "generated" && !manifest)) return false;
    if (kind !== "all" && asset.kind !== kind) return false;
    if (source !== "project" && manifestKind && manifest?.kind !== manifestKind) return false;
    if (asset.path.toLowerCase().includes(query)) return true;
    if (!manifest) return false;
    if (roundToken(manifest.round) === query) return true;
    const { unit, lane, kind: tagKind, tags, prompt, verdict, palette, provider, model, agent, promotedTo } = manifest;
    return [manifest.name, unit, lane, tagKind, ...(tags ?? []), prompt, verdict, palette, provider, model, agent, promotedTo,
      manifest.takeLabel, manifest.layer, manifest.anchorRef]
      .some((field) => field?.toLowerCase().includes(query));
  });
}

export function groupMedia(assets: readonly MediaAsset[], byFolder: boolean): Map<string, MediaAsset[]> {
  const groups = new Map<string, MediaAsset[]>();
  for (const asset of assets) {
    const folder = byFolder ? asset.folder : "";
    const group = groups.get(folder);
    if (group) group.push(asset);
    else groups.set(folder, [asset]);
  }
  return groups;
}

export const INITIAL_VISIBLE_ASSETS = 60;
export const GROUP_PAGE_SIZE = 60;

// A default-open folder's value is its initial row allowance. Reserve a slot
// for a selection outside the first folder without exceeding the shared budget.
export function initialMediaPages(
  groups: ReadonlyMap<string, readonly MediaAsset[]>, search: string, selected = "",
): Map<string, number> {
  const pages = new Map<string, number>();
  if (search.trim()) {
    for (const [folder, entries] of groups) pages.set(folder, Math.min(GROUP_PAGE_SIZE, entries.length));
    return pages;
  }

  const firstFolder = groups.keys().next().value;
  const selectedGroup = selected
    ? [...groups].find(([, entries]) => entries.some((asset) => assetKey(asset) === selected))
    : undefined;
  let reserved = selectedGroup && selectedGroup[0] !== firstFolder ? 1 : 0;
  let remaining = INITIAL_VISIBLE_ASSETS;
  for (const [folder, entries] of groups) {
    const size = Math.min(GROUP_PAGE_SIZE, entries.length);
    const allowance = folder === selectedGroup?.[0] ? remaining : remaining - reserved;
    if (folder !== firstFolder && size > allowance) break;
    const count = Math.min(size, allowance);
    pages.set(folder, count);
    remaining -= count;
    if (folder === selectedGroup?.[0]) reserved = 0;
  }
  if (selectedGroup && reserved) {
    const [folder, entries] = selectedGroup;
    pages.set(folder, Math.min(remaining, GROUP_PAGE_SIZE, entries.length));
  }
  return pages;
}

export function sliceMediaPage(entries: readonly MediaAsset[], count: number, selected = ""): MediaAsset[] {
  const page = entries.slice(0, count);
  if (page.length && page.length < entries.length && selected && !page.some((asset) => assetKey(asset) === selected)) {
    const selectedAsset = entries.find((asset) => assetKey(asset) === selected);
    if (selectedAsset) page[page.length - 1] = selectedAsset;
  }
  return page;
}

export const readDarkroomProject = (search: string) => new URLSearchParams(search).get("dr") || null;

export function darkroomUrl(location: Pick<Location, "pathname" | "search" | "hash">, project: string | null): string {
  const params = new URLSearchParams(location.search);
  if (project) {
    params.delete("sb");
    params.delete("storybook");
    params.delete("bp");
    params.set("dr", project);
  } else params.delete("dr");
  const query = params.toString();
  return `${location.pathname}${query ? `?${query}` : ""}${location.hash}`;
}

export function darkroomCloseAction(project: string, stateProject: unknown, replace: boolean): "back" | "replace" {
  return !replace && stateProject === project ? "back" : "replace";
}

export type Point = { x: number; y: number };
export type Size = { width: number; height: number };
/** Origin is the image's top-left in stage CSS pixels. Scale maps natural image pixels to stage CSS pixels. */
export type StageTransform = Point & { scale: number };

export const imageToStage = (t: StageTransform, p: Point): Point => ({ x: t.x + p.x * t.scale, y: t.y + p.y * t.scale });
export const stageToImage = (t: StageTransform, p: Point): Point => ({ x: (p.x - t.x) / t.scale, y: (p.y - t.y) / t.scale });
export const panStage = (t: StageTransform, delta: Point): StageTransform => ({ ...t, x: t.x + delta.x, y: t.y + delta.y });

export function zoomStage(t: StageTransform, pivot: Point, factor: number): StageTransform {
  const image = stageToImage(t, pivot);
  // A huge image can fit below 1%; keep that zoom reachable after the first wheel event.
  const scale = Math.max(Math.min(t.scale, 0.01), Math.min(32, t.scale * factor));
  return { x: pivot.x - image.x * scale, y: pivot.y - image.y * scale, scale };
}

export function centerImage(stage: Size, image: Size, scale = Math.min(stage.width / image.width, stage.height / image.height)): StageTransform {
  return {
    x: (stage.width - image.width * scale) / 2,
    y: (stage.height - image.height * scale) / 2,
    scale,
  };
}
