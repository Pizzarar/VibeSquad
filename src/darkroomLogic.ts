export type MediaKind = "image" | "audio" | "video";
export type MediaAsset = { path: string; name: string; folder: string; kind: MediaKind };

const MEDIA_EXTENSION: Readonly<Record<string, MediaKind>> = {
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", svg: "image", bmp: "image", ico: "image",
  mp3: "audio", wav: "audio", ogg: "audio", m4a: "audio",
  mp4: "video", webm: "video", mov: "video",
};

export function indexMedia(paths: readonly string[]): MediaAsset[] {
  return paths.flatMap((path) => {
    const kind = MEDIA_EXTENSION[/\.([a-z0-9]+)$/i.exec(path)?.[1].toLowerCase() ?? ""];
    if (kind !== "image" && kind !== "audio" && kind !== "video") return [];
    const split = path.lastIndexOf("/");
    return [{ path, kind, name: path.slice(split + 1), folder: path.slice(0, Math.max(0, split)) }];
  }).sort((a, b) => a.path.localeCompare(b.path));
}

export function filterMedia(assets: readonly MediaAsset[], search: string, kind: MediaKind | "all"): MediaAsset[] {
  const query = search.trim().toLowerCase();
  return assets.filter((asset) => (kind === "all" || asset.kind === kind) && asset.path.toLowerCase().includes(query));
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

export const readDarkroomProject = (search: string) => new URLSearchParams(search).get("dr") || null;

export function darkroomUrl(location: Pick<Location, "pathname" | "search" | "hash">, project: string | null): string {
  const params = new URLSearchParams(location.search);
  if (project) {
    params.delete("sb");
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
