import { type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode, type Ref, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import { bytesToDataUrl, formatFileSize } from "./FilePreview";
import { ProjectTabs } from "./ProjectTabs";
import { useStorybookPresent } from "./StorybookView";
import {
  annotationLabel, buildDarkroomExportPayload, containsImagePoint, normalizeDragBox, renderAnnotationThumbnail, screenToNatural,
  type Annotation, type Bbox,
} from "./darkroomAnnotate";
import {
  assembleDarkroomSendPayload, assembleMissingBatchBrief, assembleMissingSlotBrief, assembleNewTakeBrief,
  isRedoWaitingForCard, MAX_TAKES, mergeArrivedTakeKeys, nextRedoReturnTarget, resolveActiveRedos,
  batchTarget, deleteRequestTarget, onlyPainters, resolveDarkroomTargets,
  type ActiveRedo, type DarkroomLook, type RedoReturnTarget,
} from "./darkroomDispatch";
import { DEMO, prepareMessage, sendMessage } from "./paseo";
import type { TeamView } from "./teams";
import { selectAgent, useSelectedId } from "./ui";
import { closeDarkroom, useDarkroomTarget } from "./darkroomNavigation";
import {
  assetKey, centerImage, formatAudioTime, generatedMediaUrl, indexGeneratedMedia, indexMedia, partitionDarkroomAudio,
  panStage, resolvePromotedAsset, roundToken, zoomStage,
  type GeneratedAssetIndex, type MediaAsset, type Point, type Size, type SkippedFolder, type StageTransform,
} from "./darkroomLogic";
import {
  addMissingSlot, assetStatus, boardKind, boardTabs, buildSubjects, cleanupTakeLabel, clearAskedSlots, formatTakeChipLabel, isBeingPainted, isBoardArt, keptTake, takeAskId, takesToRelease, waitingTakeId, filterAudioTracks, filterSubjects, isPrunable, loadMissingSlots,
  loadAskedSlots, markSlotsAsked, mergeMissingSlots, otherPrunableTakes, parseMissingSlots, removeMissingSlot, slotsWithoutArt, subjectTitle, switchTake, takeLabels, takeVerdict, verdictWords, unresolvedSlots,
  pieceName, withoutDoubles,
  type BoardAsset, type BoardSort, type BoardTab, type MissingSlot, type SubjectCard,
} from "./darkroomBoard";
import { DarkroomEditOverlay, DarkroomEditToolbar, createInitialEditState, type DarkroomEditState } from "./DarkroomEditTools";
import { mapServerTakeToAsset, type EditTakeResponse } from "./darkroomEditLogic";
import { applyDarkroomToBranch, DarkroomApiError, fetchAllBoardAssets, fetchDarkroomTrash, formatBatchFailures, isRawSystemError, isTechnicalErrorMessage, mutateBoardStatusBatch, unsortableReason, type BatchFailure, type BoardAction, type BoardChange, type TrashEntry, type TrashListResult, type VerdictValue } from "./darkroomClient";
import { DarkroomTrashDrawer, DarkroomUsePanel, type ApplyJobState, type TrashListStatus } from "./DarkroomUsePanel";
import { DarkroomBrowseView, pickDefaultSortFilter } from "./DarkroomBrowseView";
import { DarkroomSortMode } from "./DarkroomSortMode";
import {
  LARGE_PROJECT_THRESHOLD,
  SORT_FILTER_OPTIONS,
  buildUndoEntry,
  clampSortCursor,
  countByFilter,
  dedupeAssets,
  filterSortEntries,
  formatSkippedWarning,
  isExplicitlyRemoved,
  popUndo,
  pushUndo,
  type DedupedAsset,
  type SortFilter,
  type UndoEntry,
} from "./darkroomSortLogic";
import { vsListProjectMedia, vsReadMedia, vsReadFile, VsFilesError } from "./vsFiles";
import { useSkin } from "./useSkin";
import { useDeviceRole, useLocalReadOnly } from "./userName";
import { StationSubbar, useStationFrameTitle, useStationMockFrame } from "./ShellV2StationFrame";
import "./darkroom.css";
import "./darkroomSort.css";

const HEX_COLOR_RE = /#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})\b/gi;
const WIDE_KIND_RE = /^(?:building|buildings|environment|environments|scene|scenes|room|rooms|office|hall|map|maps|bg|background|backgrounds|banner|banners|stage|ui)$/i;
const kindOrder = (kind: string) => {
  const k = kind.toLowerCase();
  if (/^(?:people|person|cast|character|characters|npc|npcs|avatar|avatars|hero|heroes|sprite|sprites|enemy|enemies|trader|traders|squad|player|portrait|portraits|busts?)$/.test(k)) return 0;
  if (/^(?:building|buildings|environment|environments|scene|scenes|room|rooms|office|hall|map|maps|bg|background|backgrounds|location|locations|board|camp)$/.test(k)) return 1;
  if (/^(?:thing|things|prop|props|item|items|object|objects|icon|icons|plant)$/.test(k)) return 2;
  if (k === "ui") return 3;
  return k === "image" || k === "other" ? 5 : 4;
};
const BACKDROP_KIND_RE = /^(?:environment|scene|map|bg|background)s?$/i;
/** Plain shelf names for the usual kinds; anything else keeps its own name. */
const shelfTitle = (kind: string) => ["People", "Buildings", "Things"][BACKDROP_KIND_RE.test(kind) ? 3 : kindOrder(kind)]
  ?? ({ ui: "Screens and buttons", cover: "Raid cover", "contact sheet": "Contact sheets", image: OTHER_SHELF, other: OTHER_SHELF, video: "Videos", fx: "Effects", node: "Map points", nav: "Menu icons", still: "Scenes", glyph: "Symbols", slot: "Empty slots", skill: "Skills", concept: "Early ideas" } as Record<string, string>)[kind.toLowerCase()] ?? formatKindTitle(kind);
const OTHER_SHELF = "Other pictures";
/** Fewer untagged pictures than this share the last shelf instead of getting their own. */
const SMALL_SHELF = 4;
/** The server's own words for a view-only window are for developers. */
const plainError = (message: string) => /^read-only:/i.test(message)
  ? "This window can only look, so it cannot open this project’s pictures. Open VibeSquad on your own computer to see them." : message;
const formatKindTitle = (kind: string) =>
  kind.replace(/[_-]+/g, " ").replace(/^[a-z]/, (c) => c.toUpperCase());

function extractPaletteSwatches(assets: readonly BoardAsset[]): string[] {
  const seen = new Set<string>();
  const colors: string[] = [];
  for (const asset of assets) {
    const raw = asset.manifest?.palette;
    if (!raw) continue;
    for (const match of raw.matchAll(HEX_COLOR_RE)) {
      const hex = match[0].toLowerCase();
      if (!seen.has(hex)) {
        seen.add(hex);
        colors.push(match[0]);
        if (colors.length >= 10) return colors;
      }
    }
  }
  return colors;
}

function findStyleAnchor(assets: readonly BoardAsset[]): { ref: string; asset?: BoardAsset } | undefined {
  for (const asset of assets) {
    const ref = asset.manifest?.anchorRef?.trim();
    if (!ref) continue;
    const norm = ref.replaceAll("\\", "/").toLowerCase();
    const base = norm.split("/").pop() ?? norm;
    const target = assets.find((item) => {
      const path = item.path.replaceAll("\\", "/").toLowerCase();
      return path === norm || path.endsWith("/" + norm) || item.name.toLowerCase() === base;
    });
    return { ref, asset: target };
  }
  return undefined;
}

function subjectPrimaryAsset(card: SubjectCard, verdicts: Readonly<Record<string, string>>): BoardAsset | undefined {
  return keptTake(card, verdicts)
    ?? card.buckets["Needs Review"]?.find((a) => !a.manifest?.pruned)
    ?? card.takes.find((a) => !a.manifest?.pruned)
    ?? card.takes[0];
}

function assetMatchesUnit(asset: BoardAsset, unit: string): boolean {
  return !unit || asset.manifest?.unit === unit;
}

function subjectMatchesUnit(card: SubjectCard, unit: string): boolean {
  return !unit || card.takes.some((a) => assetMatchesUnit(a, unit));
}

type MockBoardMode = "browse" | "compare" | "overview" | "match" | "together" | "status";
type MockSelection = { kind: "subject"; id: string } | { kind: "slot"; id: string };

function MockTakeThumb({ cwd, asset }: { cwd: string; asset: MediaAsset }) {
  return <BoardThumbnail key={assetKey(asset)} cwd={cwd} asset={asset} />;
}

type MediaLoad = { url: string; size: number } | { error: string };

function useMedia(cwd: string, asset: MediaAsset, enabled = true) {
  const { path, manifest } = asset;
  const pruned = manifest?.pruned;
  const generatedUrl = manifest && !pruned && generatedMediaUrl(cwd, manifest);
  const [media, setMedia] = useState<MediaLoad>();
  useEffect(() => {
    if (!enabled || pruned) return;
    const abort = new AbortController();
    let url: string | undefined;
    const read = generatedUrl
      ? fetch(generatedUrl, { signal: abort.signal }).then((response) => {
        if (!response.ok) throw new Error("Could not load generated media.");
        return response.blob();
      })
      : vsReadMedia(cwd, path, abort.signal);
    read.then(async (blob) => {
      if (abort.signal.aborted) return;
      // Data URLs keep an SVG preview in an opaque origin if opened in a new tab.
      if (blob.type === "image/svg+xml") {
        const data = new Uint8Array(await blob.arrayBuffer());
        if (!abort.signal.aborted) setMedia({ url: bytesToDataUrl(data, blob.type), size: blob.size });
        return;
      }
      url = URL.createObjectURL(blob);
      setMedia({ url, size: blob.size });
    }).catch((error: Error) => {
      if (!abort.signal.aborted) setMedia({ error: error.message });
    });
    return () => {
      abort.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [cwd, path, generatedUrl, enabled, pruned]);
  return pruned ? undefined : media;
}

const dimensions = (size: Size) => `${size.width} × ${size.height}`;

export function BoardThumbnail({ cwd, asset }: { cwd: string; asset: MediaAsset }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [failed, setFailed] = useState(false);
  const image = asset.kind === "image" && !asset.manifest?.pruned;
  const media = useMedia(cwd, asset, image && visible);
  useEffect(() => {
    if (!image || !ref.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setVisible(true);
        observer.disconnect();
      }
    }, { rootMargin: "120px" });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [image]);
  return <span ref={ref} className="dr-board-thumb">
    {asset.manifest?.pruned ? "Pruned" : !image ? asset.kind
      : failed || (media && "error" in media) ? "Preview unavailable"
      : media && "url" in media ? <img src={media.url} alt="" onError={() => setFailed(true)} />
      : null}
  </span>;
}

export type DarkroomOverlay = (image: Size, transform: StageTransform) => ReactNode;

type StageTool = "Pan" | "Box" | "Pin";
type AnnotationGeometry = { kind: "box"; bbox: Bbox } | { kind: "pin"; point: Point };
type StageAnnotations = {
  annotations: readonly Annotation[];
  selectedId?: string;
  onSelect: (id: string) => void;
  onAdd: (geometry: AnnotationGeometry) => void;
  onImageLoad: (image: HTMLImageElement) => void;
};
type StageGesture = {
  pointer: number;
  tool: StageTool;
  client: Point;
  start: Point;
};

function AnnotationOverlay({ image, transform, annotations, selectedId, onSelect, draft }: StageAnnotations & {
  image: Size; transform: StageTransform; draft?: Bbox;
}) {
  return <svg className="dr-annotation-overlay" aria-label="Stage annotations"
    viewBox={`0 0 ${image.width} ${image.height}`}
    style={{ left: transform.x, top: transform.y, width: image.width * transform.scale, height: image.height * transform.scale }}>
    {annotations.map((annotation) => {
      const { x, y } = annotation.kind === "box" ? annotation.bbox : annotation.point;
      return <g key={annotation.id} className="dr-marker" role="button" tabIndex={0}
        aria-label={annotationLabel(annotation)} aria-pressed={annotation.id === selectedId}
        onClick={() => onSelect(annotation.id)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" && e.key !== " ") return;
          e.preventDefault();
          onSelect(annotation.id);
        }}>
        {annotation.kind === "box" && <rect className="dr-box" x={x} y={y} width={annotation.bbox.width} height={annotation.bbox.height}
          vectorEffect="non-scaling-stroke" />}
        <g className="dr-badge" transform={`translate(${x} ${y}) scale(${1 / transform.scale})`}>
          <rect x={annotation.kind === "box" ? 0 : -12} y={annotation.kind === "box" ? 0 : -12} width={24} height={24} rx={annotation.kind === "box" ? 4 : 12} />
          <text x={annotation.kind === "box" ? 12 : 0} y={annotation.kind === "box" ? 12 : 0}>{annotation.number}</text>
        </g>
      </g>;
    })}
    {draft && <rect className="dr-box dr-box-draft" {...draft} vectorEffect="non-scaling-stroke" />}
  </svg>;
}

type StageCamera = {
  initialViewport?: StageTransform;
  onViewport: (viewport?: StageTransform) => void;
};

type StageToolControl = { tool: StageTool; setTool: (tool: StageTool) => void };

function ImageStage({ src, overlay, initialViewport, onViewport, tool, setTool, forceChecker, hideBaseImage, ...annotationState }: StageAnnotations & StageCamera & StageToolControl & {
  src: string; overlay?: DarkroomOverlay; forceChecker?: boolean; hideBaseImage?: boolean;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const space = useRef(false);
  const drag = useRef<StageGesture | null>(null);
  const [draft, setDraft] = useState<Bbox>();
  const [dragging, setDragging] = useState(false);
  const [viewport, setViewport] = useState<Size>();
  const [image, setImage] = useState<Size>();
  const [failed, setFailed] = useState(false);
  const [manual, setManual] = useState(initialViewport);
  const [checker, setChecker] = useState(true);
  const [pixelated, setPixelated] = useState(false);
  const transform = manual ?? (viewport && image ? centerImage(viewport, image) : undefined);

  useLayoutEffect(() => {
    if (image && transform) onViewport(transform);
  }, [image, transform, onViewport]);

  useLayoutEffect(() => {
    const el = stage.current!;
    const measure = () => setViewport({ width: Math.max(1, el.clientWidth), height: Math.max(1, el.clientHeight) });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const keydown = (e: KeyboardEvent) => {
      if (e.code !== "Space" || e.defaultPrevented) return;
      const target = e.target;
      if (target instanceof Element && target.closest('button, input, select, textarea, a, [contenteditable="true"], [role="dialog"]')) return;
      space.current = true;
      e.preventDefault();
    };
    const reset = () => { space.current = false; };
    const keyup = (e: KeyboardEvent) => { if (e.code === "Space") reset(); };
    window.addEventListener("keydown", keydown);
    window.addEventListener("keyup", keyup);
    window.addEventListener("blur", reset);
    return () => {
      window.removeEventListener("keydown", keydown);
      window.removeEventListener("keyup", keyup);
      window.removeEventListener("blur", reset);
    };
  }, []);

  useEffect(() => {
    const el = stage.current!;
    const wheel = (e: WheelEvent) => {
      if (!image || !viewport || e.deltaY === 0) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const pivot = { x: e.clientX - rect.left, y: e.clientY - rect.top };
      const delta = e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? viewport.height : 1);
      const factor = Math.exp(Math.max(-2, Math.min(2, -delta * 0.002)));
      setManual((current) => zoomStage(current ?? centerImage(viewport, image), pivot, factor));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [image, viewport]);

  const clientPoint = (e: ReactPointerEvent<HTMLDivElement>): Point => ({ x: e.clientX, y: e.clientY });
  const naturalPoint = (e: ReactPointerEvent<HTMLDivElement>, size: Size, view: StageTransform) =>
    screenToNatural(clientPoint(e), { stage: e.currentTarget.getBoundingClientRect(), image: size, natural: size, transform: view });

  const startGesture = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!transform || !image || drag.current || (e.button !== 0 && e.button !== 1)) return;
    const override = e.button === 1 || space.current;
    if (!override && e.target instanceof Element && e.target.closest(".dr-marker, .dr-edit-interactive")) return;
    const gestureTool = override ? "Pan" : tool;
    const start = naturalPoint(e, image, transform);
    if (gestureTool !== "Pan" && !containsImagePoint(start, image)) return;
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { pointer: e.pointerId, tool: gestureTool, client: clientPoint(e), start };
    setDragging(gestureTool === "Pan");
  };
  const moveGesture = (e: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = drag.current;
    if (!transform || !image || gesture?.pointer !== e.pointerId) return;
    if (gesture.tool === "Pan") {
      const client = clientPoint(e);
      const delta = { x: client.x - gesture.client.x, y: client.y - gesture.client.y };
      gesture.client = client;
      setManual((current) => panStage(current ?? transform, delta));
    } else if (gesture.tool === "Box") {
      setDraft(normalizeDragBox(gesture.start, naturalPoint(e, image, transform), image));
    }
  };
  const cancelGesture = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointer !== e.pointerId) return;
    drag.current = null;
    setDragging(false);
    setDraft(undefined);
  };
  const endGesture = (e: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = drag.current;
    if (!transform || !image || gesture?.pointer !== e.pointerId) return;
    const point = naturalPoint(e, image, transform);
    if (gesture.tool === "Box") {
      const bbox = normalizeDragBox(gesture.start, point, image);
      const distance = Math.hypot(e.clientX - gesture.client.x, e.clientY - gesture.client.y);
      if (bbox && distance >= 3) annotationState.onAdd({ kind: "box", bbox });
    } else if (gesture.tool === "Pin" && containsImagePoint(point, image)) {
      if (Math.hypot(e.clientX - gesture.client.x, e.clientY - gesture.client.y) < 4) {
        annotationState.onAdd({ kind: "pin", point });
      }
    }
    cancelGesture(e);
  };
  const setZoom = (scale?: number) => {
    if (viewport && image) setManual(scale === undefined ? undefined : centerImage(viewport, image, scale));
  };

  return <>
    <div className="dr-toolbar" role="group" aria-label="Stage controls">
      <button disabled={!transform} onClick={() => setZoom()}>Fit</button>
      <button disabled={!transform} onClick={() => setZoom(1)}>100%</button>
      <button disabled={!transform} onClick={() => setZoom(2)}>200%</button>
      <output aria-label="Zoom level">{transform ? `${Number((transform.scale * 100).toFixed(transform.scale < 0.1 ? 2 : 0))}%` : "—"}</output>
      <button aria-pressed={checker} onClick={() => setChecker(!checker)}>Checkerboard</button>
      <button aria-pressed={pixelated} onClick={() => setPixelated(!pixelated)}>Pixelated</button>
    </div>
    <div className="dr-toolbar" role="group" aria-label="Stage tools">
      {(["Pan", "Box", "Pin"] as const).map((item) =>
        <button key={item} disabled={!transform} aria-pressed={tool === item}
          onClick={() => { setTool(item); stage.current?.focus(); }}>{item}</button>)}
    </div>
    <div ref={stage} tabIndex={0} role="region" aria-label="Image stage" data-testid="darkroom-stage"
      className={`dr-stage ${checker || forceChecker ? "dr-checker" : ""} ${dragging ? "dr-dragging" : `dr-tool-${tool.toLowerCase()}`}`}
      onPointerDown={startGesture} onPointerMove={moveGesture} onPointerUp={endGesture} onPointerCancel={cancelGesture} onLostPointerCapture={cancelGesture}>
      {!failed && <img className="dr-stage-image" src={src} alt="" draggable={false}
        style={transform && image ? {
          width: image.width, height: image.height, transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})`,
          imageRendering: pixelated ? "pixelated" : undefined,
          opacity: hideBaseImage ? 0 : undefined,
        } : { visibility: "hidden" }}
        onLoad={({ currentTarget: el }) => {
          if (!el.naturalWidth || !el.naturalHeight) { setFailed(true); return; }
          setImage({ width: el.naturalWidth, height: el.naturalHeight });
          annotationState.onImageLoad(el);
        }}
        onError={() => setFailed(true)} />}
      {!transform && <p className="dr-stage-message" role="status">{failed ? "Image preview unavailable." : "Loading image…"}</p>}
      {image && transform && <>
        <AnnotationOverlay image={image} transform={transform} draft={draft} {...annotationState} />
        {overlay?.(image, transform)}
      </>}
    </div>
    <div className="dr-stage-footer">{image && <span>{dimensions(image)}</span>}<span>Wheel to zoom · Space + drag or middle-drag to pan</span></div>
  </>;
}

function AssetPreview({ cwd, asset, overlay, promotedAsset, onPromoted, forceChecker, hideBaseImage, ...annotationState }: StageAnnotations & StageCamera & StageToolControl & {
  cwd: string; asset: MediaAsset; overlay?: DarkroomOverlay; promotedAsset?: MediaAsset; onPromoted: (asset: MediaAsset) => void;
  forceChecker?: boolean; hideBaseImage?: boolean;
}) {
  const media = useMedia(cwd, asset);
  const [failed, setFailed] = useState(false);
  const manifest = asset.manifest;
  const mockSkin = useSkin();
  const details = manifest && [mockSkin ? undefined : manifest.lane, manifest.unit, roundToken(manifest.round),
    mockSkin ? undefined : manifest.verdict].filter(Boolean).join(" · ");
  return <>
    <div className="dr-preview-heading">
      <strong title={asset.path}>{asset.path}</strong>
      {media && "size" in media && <span>{formatFileSize(media.size)}</span>}
    </div>
    <div className="dr-manifest">
      {manifest && <span className="dr-source-badge" data-legacy={manifest.source !== "generated"}>{manifest.source}</span>}
      {details && <span title={details}>{details}</span>}
      {promotedAsset ? <button type="button" className="dr-promotion" title={promotedAsset.path}
        onClick={() => onPromoted(promotedAsset)}>Promoted to {promotedAsset.path}</button>
        : manifest?.promotedTo && <span title={manifest.promotedTo}>Promoted to {manifest.promotedTo} (unavailable)</span>}
    </div>
    {manifest?.pruned ? <div className="dr-stage dr-stage-message">Pruned · Metadata only</div>
      : !media ? <div className="dr-stage dr-stage-message" role="status">Loading preview…</div>
      : "error" in media || failed ? <div className="dr-stage dr-stage-message" role="status">{"error" in media ? media.error : "This format could not be played by the browser."}</div>
      : asset.kind === "image" ? <ImageStage src={media.url} overlay={overlay} forceChecker={forceChecker} hideBaseImage={hideBaseImage} {...annotationState} />
      : <div className="dr-stage dr-player">
        <video src={media.url} controls playsInline onError={() => setFailed(true)} />
      </div>}
  </>;
}

function CropThumbnail({ image, annotation }: { image?: HTMLImageElement; annotation: Annotation }) {
  const [preview, setPreview] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!image) return;
    try {
      setPreview(renderAnnotationThumbnail(image, annotation));
    } catch {
      setFailed(true);
    }
    // Notes can change on every keystroke. Only the image and geometry affect the crop.
  }, [image, annotation.kind === "box" ? annotation.bbox : annotation.point]);
  return preview ? <img className="dr-crop" src={preview} alt={`Crop for ${annotationLabel(annotation)}`} />
    : failed ? <span role="status">Crop unavailable.</span> : null;
}

type AssetAnnotations = { annotations: Annotation[]; nextNumber: number; selectedId?: string };
const emptyAnnotations: AssetAnnotations = { annotations: [], nextNumber: 1 };
type DispatchControls = { sendFixes: () => boolean };
type RedoDispatch = { returnTarget: RedoReturnTarget; onSent: (target: RedoReturnTarget) => void };

const SHELF_LIMIT = 24;
const LINEUP_LIMIT = 8;
const TOGETHER_LIMIT = 48;
const CHECK_EVERY_MS = 20_000;
const REDO_POLL_MS = 10_000;
const pieces = (n: number) => `${n} ${n === 1 ? "piece" : "pieces"}`;

const SEND_BLOCKED = "Only your own device can send this";
/** The server refuses sends from any other device, so the buttons say so up front. */
function useCanSend(): boolean {
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  return role === "owner" && !readOnly;
}
type BuildExport = () => ReturnType<typeof buildDarkroomExportPayload>;

export { fetchAllBoardAssets as fetchBoardAssets };

export async function mutateBoardAssets(cwd: string, action: BoardAction, items: BoardAsset[], verdict: VerdictValue = "PASS") {
  const target = ({ manifest, path }: BoardAsset) => ({ source: manifest?.source ?? "project", path });
  const change: BoardChange = action === "status" ? { verdict }
    : action === "pin" ? { pinned: !items[0].manifest?.pinned } : { pruned: true };
  const project = new URLSearchParams(generatedMediaUrl(cwd).split("?")[1]).get("project");
  const body = action === "prune" ? { project, cwd, items: items.map(target) }
    : { project, cwd, ...target(items[0]), ...change };
  const response = await fetch("/__vibesquad/darkroom/" + action, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(result.error === "owner-only"
    ? "Only your own device can change art." : result.error || "Could not update this asset.");
  return { change, result };
}

function DeleteButton({ label, disabled, onDelete }: {
  label: string;
  disabled: boolean;
  onDelete: () => void;
}) {
  const [deadline, setDeadline] = useState(0);
  useEffect(() => {
    if (!deadline || disabled) return;
    const timer = window.setTimeout(() => setDeadline(0), Math.max(0, deadline - Date.now()));
    return () => window.clearTimeout(timer);
  }, [deadline, disabled]);

  return <button type="button" disabled={disabled} data-confirm-delete={deadline && !disabled ? "" : undefined}
    data-owns-escape={deadline && !disabled ? "" : undefined}
    onBlur={() => setDeadline(0)}
    onKeyDown={(e) => {
      if (e.key !== "Escape" || !deadline) return;
      e.preventDefault();
      setDeadline(0);
    }}
    onClick={(e) => {
      if (deadline > Date.now()) {
        setDeadline(0);
        onDelete();
      } else {
        e.currentTarget.focus();
        setDeadline(Date.now() + 5000);
      }
    }}>{deadline && !disabled ? "Confirm Delete?" : label}</button>;
}

const tileSizeKey = "vs.darkroom.tileSize";
const tileSizes = ["S", "M", "L"] as const;
type TileSize = typeof tileSizes[number];

function readTileSize(): TileSize {
  try {
    const saved = localStorage.getItem(tileSizeKey);
    return tileSizes.find((size) => size === saved) ?? "M";
  } catch {
    return "M";
  }
}

function ArtBoard({ projectId, projectName, cwd, assets, verdicts, tab, onTab, hidden, onOpen, planned, artAgent, batchAgent, deleteAgent,
  painters = [], loading, truncated, skippedFolders, filesTruncated, error, retry, onChange, onRefresh, mockSkin,
  browseFilter, onBrowseFilter, browseSearch, onBrowseSearch, browseFolder, onBrowseFolder,
  sortBusy, sortNotice, sortError, lastUndo, onBatchKeep, onBatchRemove, onBatchRestore, onBatchRedo, onUndo, onStartSort,
  activeBrowseKey, browseScrollRef, initialModePicked,
  activeRedos = [], highlightedTakeKeys = new Set<string>(), allAssetPaths = [], onRedoSent, onOpenTake,
  trashCount = null, onOpenTrash, onTrashChanged }: {
  projectId: string;
  projectName: string;
  cwd?: string;
  assets: BoardAsset[];
  verdicts: Record<string, string>;
  tab: BoardTab;
  onTab: (tab: BoardTab) => void;
  hidden: boolean;
  onOpen: (card: SubjectCard, asset: BoardAsset) => void;
  planned: MissingSlot[];
  artAgent?: Agent;
  /** Who gets "Make the N missing": the Art Agent, else the lead. */
  batchAgent?: Agent;
  deleteAgent?: Agent;
  painters?: readonly Agent[];
  loading: boolean;
  truncated?: boolean;
  skippedFolders?: readonly SkippedFolder[];
  filesTruncated?: boolean;
  error: string;
  retry?: () => void;
  onChange: (assets: BoardAsset[], change: BoardChange) => void;
  /** Looks for new art without clearing the page. Rejects when it could not look. */
  onRefresh: () => Promise<GeneratedAssetIndex>;
  mockSkin: boolean;
  browseFilter: SortFilter;
  onBrowseFilter: (next: SortFilter) => void;
  browseSearch: string;
  onBrowseSearch: (next: string) => void;
  browseFolder: string;
  onBrowseFolder: (next: string) => void;
  sortBusy: boolean;
  sortNotice: string;
  sortError: string;
  lastUndo?: UndoEntry;
  onBatchKeep: (entries: readonly DedupedAsset[]) => void;
  onBatchRemove: (entries: readonly DedupedAsset[]) => void;
  onBatchRestore: (entries: readonly DedupedAsset[]) => void;
  onBatchRedo: (entries: readonly DedupedAsset[], note: string) => Promise<void>;
  onUndo: () => void;
  onStartSort: (entries: readonly DedupedAsset[], startIndex: number) => void;
  activeBrowseKey?: string;
  browseScrollRef: React.RefObject<HTMLDivElement | null>;
  initialModePicked: React.MutableRefObject<boolean>;
  activeRedos?: readonly ActiveRedo[];
  highlightedTakeKeys?: ReadonlySet<string>;
  allAssetPaths?: readonly string[];
  onRedoSent?: (redo: Omit<ActiveRedo, "sentAt">) => void;
  onOpenTake?: (key: string) => void;
  trashCount?: number | null;
  onOpenTrash?: () => void;
  onTrashChanged?: () => void;
}) {
  const canSend = useCanSend();
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState("");
  const [sort, setSort] = useState<BoardSort>("Needs Review");
  const [size, setSize] = useState(readTileSize);
  const [local, setLocal] = useState(() => loadMissingSlots(projectId, localStorage));
  const [checked, setChecked] = useState(new Set<string>());
  const [pending, setPending] = useState(false);
  const [sending, setSending] = useState<string>();
  const [sendingNewTake, setSendingNewTake] = useState(false);
  const [mockMode, setMockMode] = useState<MockBoardMode>("overview");
  const [legacyBrowse, setLegacyBrowse] = useState(false);
  const dedupedAll = useMemo(() => dedupeAssets(assets, verdicts), [assets, verdicts]);
  const allSortCounts = useMemo(() => countByFilter(dedupedAll, verdicts), [dedupedAll, verdicts]);
  const skippedNotice = useMemo(() => formatSkippedWarning(skippedFolders, filesTruncated), [skippedFolders, filesTruncated]);
  const currentSortEntries = useMemo(
    () => filterSortEntries(dedupedAll, verdicts, { filter: browseFilter, search: browseSearch, folder: browseFolder }),
    [dedupedAll, verdicts, browseFilter, browseSearch, browseFolder],
  );
  useEffect(() => {
    if (loading || initialModePicked.current) return;
    initialModePicked.current = true;
    if (mockSkin && dedupedAll.length >= LARGE_PROJECT_THRESHOLD) {
      setMockMode("browse");
    }
  }, [loading, mockSkin, dedupedAll.length, initialModePicked]);
  const [activeUnit, setActiveUnit] = useState("");
  const [mockSelection, setMockSelection] = useState<MockSelection>();
  const [pickedTakeKey, setPickedTakeKey] = useState("");
  const [asked, setAsked] = useState(() => loadAskedSlots(projectId, localStorage));
  const [takeCount, setTakeCount] = useState(1);
  const [batchSending, setBatchSending] = useState(false);
  const batchBusy = useRef(false);
  const failedBatch = useRef<{ agentId: string; text: string; send: () => Promise<void> }>(null);
  const [togetherScale, setTogetherScale] = useState(1);
  const [matchKind, setMatchKind] = useState("");
  const [shapesOnly, setShapesOnly] = useState(false);
  const [showMockFilters, setShowMockFilters] = useState(false);
  const [mockTweakOpen, setMockTweakOpen] = useState(false);
  const [mockTweak, setMockTweak] = useState("");
  const [confirming, setConfirming] = useState<ReadonlySet<string>>(); // Pieces left out of the batch.
  const [arrived, setArrived] = useState<readonly MissingSlot[]>([]);
  const [lookFailed, setLookFailed] = useState(false);
  const [openShelves, setOpenShelves] = useState<ReadonlySet<string>>(new Set());
  const [lineupStart, setLineupStart] = useState(0);
  const [allTogether, setAllTogether] = useState(false);
  const [newPlace, setNewPlace] = useState(false);
  // Without a painter, the lead takes the request and finds one.
  const askAgent = artAgent ?? (mockSkin ? batchAgent : undefined);
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState("");
  const scroll = useRef<HTMLDivElement>(null);
  const position = useRef(0);
  const opener = useRef<HTMLButtonElement>(null);
  const addSlot = useRef<HTMLDivElement>(null);
  const slotPlace = useRef<HTMLInputElement>(null);
  const subjects = useMemo(() => buildSubjects(mockSkin ? withoutDoubles(assets) : assets, verdicts), [assets, verdicts, mockSkin]);
  const slots = useMemo(() => mergeMissingSlots(planned, local), [planned, local]);
  // In the new look a piece with a take waiting for you is no longer missing.
  const missing = useMemo(() => mockSkin ? slotsWithoutArt(slots, subjects) : unresolvedSlots(slots, subjects), [slots, subjects, mockSkin]);
  const units = useMemo(() => [...new Set([
    // A scratch folder is where a picture was tried out, not a place in the project.
    ...assets.flatMap((asset) => asset.manifest?.unit && !(mockSkin && asset.manifest.source !== "generated") ? [asset.manifest.unit] : []),
    ...slots.flatMap((slot) => slot.unit ? [slot.unit] : []),
  ])].sort((a, b) => a.localeCompare(b)), [assets, slots, mockSkin]);
  const currentUnit = units.includes(activeUnit) ? activeUnit : "";
  const inMockFrame = useStationMockFrame();
  useStationFrameTitle(mockSkin && inMockFrame && !hidden ? (currentUnit ? `Darkroom: ${currentUnit}` : `Darkroom: ${projectName}`) : null);
  const kinds = useMemo(() => [...new Set([...assets.map(boardKind), ...slots.flatMap((slot) => slot.kind || [])])].sort(), [assets, slots]);
  const activeKind = kinds.includes(kind) ? kind : "";
  const visible = useMemo(() => tab === "Missing" ? [] : filterSubjects(subjects, tab, {
    search, kind: activeKind, sort, verdicts,
  }).filter(({ card }) => !mockSkin || subjectMatchesUnit(card, currentUnit)), [subjects, tab, search, activeKind, sort, verdicts, mockSkin, currentUnit]);
  const visibleSlots = missing.filter((slot) => (!mockSkin || !currentUnit || slot.unit === currentUnit)
    && (!activeKind || slot.kind === activeKind)
    && [slot.title, slot.kind, slot.brief, slot.unit].some((value) => value?.toLowerCase().includes(search.trim().toLowerCase())));
  if (sort === "Name") visibleSlots.sort((a, b) => a.title.localeCompare(b.title));
  if (sort === "Newest") visibleSlots.reverse();
  const selected = tab === "Old / Cleanup" ? subjects.flatMap((card) =>
    (card.buckets["Old / Cleanup"] ?? []).filter((asset) => isPrunable(asset) && checked.has(assetKey(asset)))) : [];
  const deleteScope = JSON.stringify([tab, search, activeKind, ...selected.map(assetKey)]);
  const selectedBytes = selected.reduce((sum, asset) => sum + (asset.manifest?.size ?? 0), 0);

  // Derived data for the final-mock categorized board, lineup view, and style anchor card.
  const scopedAssets = useMemo(() => assets.filter((asset) => assetMatchesUnit(asset, currentUnit) && isBoardArt(asset, verdicts)), [assets, currentUnit, verdicts]);
  const scopedSubjects = useMemo(() => subjects.filter((card) => subjectMatchesUnit(card, currentUnit)), [subjects, currentUnit]);
  const artSubjects = useMemo(() => scopedSubjects.filter((card) => card.takes.some((asset) => isBoardArt(asset, verdicts))), [scopedSubjects, verdicts]);
  const scopedMissing = useMemo(() => missing.filter((slot) => !currentUnit || slot.unit === currentUnit), [missing, currentUnit]);
  const overviewSubjects = useMemo(() => {
    const query = search.trim().toLowerCase();
    return artSubjects.flatMap((card) => {
      const asset = keptTake(card, verdicts)
        ?? card.buckets["Needs Review"]?.find((item) => !item.manifest?.pruned);
      if (!asset) return [];
      const itemKind = boardKind(asset);
      if (activeKind && itemKind !== activeKind) return [];
      if (query && ![
        card.title, asset.path, asset.name, verdicts[assetKey(asset)], roundToken(asset.manifest?.round),
        asset.manifest && JSON.stringify(Object.values(asset.manifest)),
      ].some((value) => value?.toLowerCase().includes(query))) return [];
      const isGood = Boolean(card.buckets.Good?.some((item) => !item.manifest?.pruned));
      return [{ card, asset, kind: itemKind, isGood }];
    });
  }, [artSubjects, search, activeKind, verdicts]);
  const mockGroups = useMemo(() => {
    type Group = {
      key: string;
      rawKind: string;
      title: string;
      items: Array<{ kind: "subject"; card: SubjectCard; asset: BoardAsset; isGood: boolean } | { kind: "slot"; slot: MissingSlot }>;
      goodCount: number;
      wide: boolean;
    };
    const byKey = new Map<string, Group>();
    const ensure = (rawKind: string) => {
      const clean = rawKind.trim() || "Other";
      const title = shelfTitle(clean);
      const key = title.toLowerCase();
      let group = byKey.get(key);
      if (!group) {
        group = { key, rawKind: clean, title, items: [], goodCount: 0, wide: false };
        byKey.set(key, group);
      }
      return group;
    };
    for (const entry of overviewSubjects) {
      const group = ensure(entry.kind);
      group.items.push({ kind: "subject", card: entry.card, asset: entry.asset, isGood: entry.isGood });
      if (entry.isGood) group.goodCount++;
    }
    for (const slot of visibleSlots) {
      const group = ensure(slot.kind || "Other");
      group.items.push({ kind: "slot", slot });
    }
    // A handful of untagged strays do not earn a shelf of their own.
    const small = [...byKey.values()].filter((group) => group.items.length < SMALL_SHELF && kindOrder(group.rawKind) > 2
      && group.items.every((item) => item.kind === "subject" && !item.asset.manifest?.kind && item.asset.kind === "image"));
    if (byKey.size > 1 && small.length) {
      const other = ensure("Other");
      for (const group of small) {
        if (group === other) continue;
        other.items.push(...group.items);
        other.goodCount += group.goodCount;
        byKey.delete(group.key);
      }
    }
    const groups = [...byKey.values()];
    for (const group of groups) {
      group.items.sort((a, b) => {
        const rank = (item: Group["items"][number]) => item.kind === "slot" ? 2 : item.isGood ? 0 : 1;
        return rank(a) - rank(b)
          || (a.kind === "slot" ? a.slot.title : a.card.title).localeCompare(b.kind === "slot" ? b.slot.title : b.card.title);
      });
      group.wide = WIDE_KIND_RE.test(group.rawKind) && group.items.length <= 4;
    }
    return groups.sort((a, b) => kindOrder(a.rawKind) - kindOrder(b.rawKind) || a.title.localeCompare(b.title));
  }, [overviewSubjects, visibleSlots]);
  const summaryCounts = useMemo(() => {
    let painting = 0;
    let waiting = 0;
    for (const slot of scopedMissing) {
      if (isBeingPainted(slot, painters)) painting++;
      else if (asked[slot.id]) waiting++;
    }
    const scopedEntries = currentUnit
      ? dedupedAll.filter((entry) => assetMatchesUnit(entry.asset, currentUnit))
      : dedupedAll;
    const scopedCounts = currentUnit ? countByFilter(scopedEntries, verdicts) : allSortCounts;
    return {
      good: scopedCounts.kept,
      review: scopedCounts.review,
      redo: scopedCounts.redo,
      painting,
      waiting,
      missing: scopedMissing.length - painting - waiting,
    };
  }, [dedupedAll, allSortCounts, currentUnit, verdicts, scopedMissing, painters, asked]);
  const paletteSwatches = useMemo(() => extractPaletteSwatches(scopedAssets), [scopedAssets]);
  const styleAnchor = useMemo(() => findStyleAnchor(scopedAssets), [scopedAssets]);
  // A look belongs to one place, so the mixed "All" view sends none.
  const look: DarkroomLook | undefined = !currentUnit && units.length > 1 ? undefined : { anchor: styleAnchor?.asset?.path ?? styleAnchor?.ref, palette: paletteSwatches };
  // "Make the N missing" covers the whole place, not the current search.
  const toMake = useMemo(() => slotsWithoutArt(scopedMissing, scopedSubjects).filter((slot) => !asked[slot.id] && !isBeingPainted(slot, painters)),
    [scopedMissing, scopedSubjects, asked, painters]);
  // Art the owner asked for that has not come back yet, anywhere in the project.
  const waitingSlots = useMemo(() => mockSkin ? missing.filter((slot) => asked[slot.id]) : [], [mockSkin, missing, asked]);
  const waitingTakes = useMemo(() => mockSkin ? subjects.filter((card) => waitingTakeId(card, asked)) : [], [mockSkin, subjects, asked]);
  const waitingCount = waitingSlots.length + waitingTakes.length;
  const backdrop = useMemo(() => overviewSubjects.find(({ kind, asset }) => BACKDROP_KIND_RE.test(kind) && asset.kind === "image"), [overviewSubjects]);
  const togetherItems = useMemo(() => mockGroups.flatMap((group) => group.items)
    .filter((item) => item.kind === "slot" || (item.asset.kind === "image" && item.card !== backdrop?.card)), [mockGroups, backdrop]);
  const matchGroups = useMemo(() => mockGroups.filter((group) => group.items.some((item) => item.kind === "subject")), [mockGroups]);
  const activeMatchGroup = matchGroups.find((group) => group.key === matchKind) ?? matchGroups[0];
  const lineupItems = activeMatchGroup?.items.filter((item) => item.kind === "subject") ?? [];
  const lineupFrom = lineupStart < lineupItems.length ? lineupStart : 0;
  const lineup = lineupItems.slice(lineupFrom, lineupFrom + LINEUP_LIMIT);
  const resolvedSelection: MockSelection | undefined = useMemo(() => {
    if (mockSelection?.kind === "subject" && scopedSubjects.some((card) => card.id === mockSelection.id)) return mockSelection;
    if (mockSelection?.kind === "slot" && scopedMissing.some((slot) => slot.id === mockSelection.id)) return mockSelection;
    // Open on a person, building or thing with takes to compare, else the first piece on the first shelf.
    const inOrder = mockGroups.flatMap((group) => group.items.flatMap((item) => item.kind === "subject" ? [{ card: item.card, main: kindOrder(group.rawKind) <= 2 }] : []));
    const first = (inOrder.find(({ card, main }) => main && card.takes.length > 1) ?? inOrder[0])?.card;
    if (first) return { kind: "subject", id: first.id };
    if (scopedMissing[0]) return { kind: "slot", id: scopedMissing[0].id };
    return undefined;
  }, [mockSelection, scopedSubjects, scopedMissing, mockGroups]);
  const selectedCard = resolvedSelection?.kind === "subject"
    ? scopedSubjects.find((card) => card.id === resolvedSelection.id)
    : undefined;
  const selectedSlot = resolvedSelection?.kind === "slot"
    ? scopedMissing.find((slot) => slot.id === resolvedSelection.id)
    : undefined;
  const selectedTakes = useMemo(() => {
    const live = selectedCard?.takes.filter((take) => !take.manifest?.pruned && !isExplicitlyRemoved(take, verdicts)) ?? [];
    return live.length ? live : selectedCard?.takes.filter((take) => !isExplicitlyRemoved(take, verdicts)) ?? [];
  }, [selectedCard, verdicts]);
  const kept = selectedCard && keptTake(selectedCard, verdicts);
  const selectedTakeLabels = useMemo(() => takeLabels(selectedTakes), [selectedTakes]);
  const activeTake = selectedTakes.find((item) => assetKey(item) === pickedTakeKey)
    ?? (selectedCard && subjectPrimaryAsset(selectedCard, verdicts))
    ?? selectedTakes[0];
  const orderedSelectedTakes = useMemo(() => selectedTakes
    .map((take, idx) => {
      const verdict = takeVerdict(take, verdicts);
      const keeping = !!kept && assetKey(take) === assetKey(kept);
      const rawLabel = selectedTakeLabels[idx];
      const label = keeping
        ? "Keeping"
        : /^(?:Take \d+|r\d+(?:\s*#\d+)?)$/i.test(rawLabel) || selectedTakes[idx].manifest?.takeLabel
          ? formatTakeChipLabel(rawLabel, idx)
          : `Take ${idx + 1}`;
      return { take, idx, verdict, keeping, label };
    })
    .sort((a, b) => Number(b.keeping) - Number(a.keeping) || a.idx - b.idx),
  [selectedTakes, selectedTakeLabels, verdicts, kept]);

  // Art that was asked for and is here now. Forget the request, so a take the owner turns down can be asked for again.
  useEffect(() => {
    if (!mockSkin || loading || error) return;
    const open = new Set(missing.map((slot) => slot.id));
    const here = slots.filter((slot) => asked[slot.id] && !open.has(slot.id));
    const takesHere = Object.keys(asked).filter((id) => id.startsWith("take:")
      && subjects.some((card) => id.startsWith("take:" + card.id + ":") && waitingTakeId(card, { [id]: 1 }) === undefined));
    if (!here.length && !takesHere.length) return;
    const ids = [...here.map((slot) => slot.id), ...takesHere];
    setAsked((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !ids.includes(id))));
    try { clearAskedSlots(projectId, localStorage, ids); } catch { /* This view still remembers. */ }
    if (here.length) setArrived((current) => mergeMissingSlots(current, here));
    if (takesHere.length) setNotice(takesHere.length === 1 ? "A new take is here." : `${takesHere.length} new takes are here.`);
  }, [mockSkin, loading, error, missing, slots, asked, subjects, projectId]);

  // While something is on its way, look for it: every few seconds, and as soon as the owner comes back to the page.
  const refresh = useRef(onRefresh);
  useEffect(() => { refresh.current = onRefresh; });
  // Several takes land one by one, so keep looking while "Just arrived" is up.
  const watching = (waitingCount > 0 || arrived.length > 0) && !loading && !error;
  useEffect(() => {
    if (!watching) return;
    let live = true;
    const look = () => {
      if (document.visibilityState === "hidden") return;
      refresh.current().then(() => { if (live) setLookFailed(false); }, () => { if (live) setLookFailed(true); });
    };
    const timer = window.setInterval(look, CHECK_EVERY_MS);
    window.addEventListener("focus", look);
    document.addEventListener("visibilitychange", look);
    return () => {
      live = false;
      window.clearInterval(timer);
      window.removeEventListener("focus", look);
      document.removeEventListener("visibilitychange", look);
    };
  }, [watching]);

  // Esc closes the send list, then the big compare view. data-owns-escape makes the station strip leave the key to us.
  const ownsEscape = mockSkin && (confirming || mockMode === "compare") ? "" : undefined;
  useEffect(() => {
    if (!mockSkin || hidden || (!confirming && mockMode !== "compare")) return;
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector(".modal-back, [role='dialog'], :popover-open")) return;
      e.preventDefault();
      if (confirming) setConfirming(undefined);
      else setMockMode("overview");
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [mockSkin, hidden, confirming, mockMode]);

  useLayoutEffect(() => {
    if (!hidden && scroll.current) {
      scroll.current.scrollTop = position.current;
      opener.current?.focus({ preventScroll: true });
    }
  }, [hidden]);

  const keepTake = async (card: SubjectCard, take: BoardAsset) => {
    if (!canSend || !cwd || pending || DEMO) return;
    setPending(true);
    setNotice("");
    setActionError("");
    let saved = false;
    try {
      // Mark the pick first: if the second step fails, the owner's choice is still recorded.
      const release = takesToRelease(card, take, verdicts);
      onChange([take], (await mutateBoardAssets(cwd, "status", [take])).change);
      saved = true;
      for (const other of release) onChange([other], (await mutateBoardAssets(cwd, "status", [other], "NEEDS_REVIEW")).change);
      setNotice(`Keeping this take of ${pieceName(card.title)}.`);
      scroll.current?.focus({ preventScroll: true }); // The pressed button is gone; keep the keyboard on this page.
    } catch (error) {
      const why = error instanceof Error ? error.message : "Could not update this asset.";
      setActionError(saved ? "Your pick is saved, but the earlier one is still marked too. " + why : why);
    } finally {
      setPending(false);
    }
  };

  const mutate = async (action: BoardAction, items: BoardAsset[]) => {
    if (!canSend || !cwd || pending || DEMO) return;
    setPending(true);
    setNotice("");
    setActionError("");
    try {
      const { change, result } = await mutateBoardAssets(cwd, action, items);
      onChange(items, change);
      if (action === "prune") {
        setChecked((current) => {
          const next = new Set(current);
          for (const asset of items) next.delete(assetKey(asset));
          return next;
        });
        setNotice("Moved " + formatFileSize(result.trashedBytes) + " to trash.");
        onTrashChanged?.();
      } else setNotice(action === "status" ? "Marked Good." : change.pinned ? "Pinned." : "Unpinned.");
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not update this asset.");
    } finally {
      setPending(false);
    }
  };

  const rememberAsked = (ids: readonly string[]) => {
    const now = Date.now();
    setAsked((current) => ({ ...current, ...Object.fromEntries(ids.map((id) => [id, now])) }));
    try { markSlotsAsked(projectId, localStorage, ids, now); } catch { /* This view still remembers. */ }
  };

  const makeMissing = async () => {
    if (!canSend || !batchAgent || !cwd || batchBusy.current || DEMO) return;
    batchBusy.current = true; // A ref, so a double click cannot slip in before the next render.
    setBatchSending(true);
    setNotice("");
    setActionError("");
    try {
      // Look again right before sending: art may have landed, or another window may have asked, since this page loaded.
      const fresh = await onRefresh();
      const known = new Map(assets.map((asset) => [assetKey(asset), asset]));
      for (const asset of indexGeneratedMedia(fresh.items)) if (!known.has(assetKey(asset))) known.set(assetKey(asset), asset);
      const already = loadAskedSlots(projectId, localStorage);
      const wanted = slotsWithoutArt(toMake.filter((slot) => !confirming?.has(slot.id)), buildSubjects([...known.values()], { ...fresh.verdicts, ...verdicts }))
        .filter((slot) => !already[slot.id]);
      if (!wanted.length) {
        setAsked((current) => ({ ...current, ...already }));
        setConfirming(undefined);
        setNotice("Nothing left to make. That art is already here or on its way.");
        return;
      }
      const text = assembleMissingBatchBrief(wanted, look, takeCount);
      const previous = failedBatch.current;
      const send = previous?.agentId === batchAgent.id && previous.text === text ? previous.send : prepareMessage(batchAgent.id, text);
      failedBatch.current = { agentId: batchAgent.id, text, send };
      await send();
      failedBatch.current = null;
      rememberAsked(wanted.map((slot) => slot.id));
      setConfirming(undefined);
      setNotice(`Asked ${batchAgent.title || batchAgent.id} for ${pieces(wanted.length)}${takeCount > 1 ? `, ${takeCount} takes each` : ""}.`);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not send the brief.");
    } finally {
      batchBusy.current = false;
      setBatchSending(false);
    }
  };

  const generate = async (slot: MissingSlot) => {
    if (!canSend || !askAgent || sending || DEMO) return;
    setNotice("");
    setActionError("");
    setSending(slot.id);
    try {
      await sendMessage(askAgent.id, assembleMissingSlotBrief(slot, mockSkin ? look : undefined, mockSkin ? takeCount : 1));
      if (mockSkin) rememberAsked([slot.id]);
      setNotice("Sent to " + (askAgent.title || askAgent.id) + ".");
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not send the brief.");
    } finally {
      setSending(undefined);
    }
  };

  const requestNewTake = async (card: SubjectCard, reference: BoardAsset) => {
    if (!canSend || !askAgent || sendingNewTake || DEMO) return;
    setNotice("");
    setActionError("");
    setSendingNewTake(true);
    try {
      const target = nextRedoReturnTarget(reference, allAssetPaths);
      await sendMessage(askAgent.id, assembleNewTakeBrief(card.title, reference, mockTweak, takeCount, target));
      rememberAsked([takeAskId(card, takeCount)]);
      onRedoSent?.({
        subjectId: card.id,
        subjectTitle: card.title,
        parentTake: target.parentTake,
        returnPath: target.returnPath,
        knownKeys: [...new Set([...card.takes.map(assetKey), assetKey(reference)])],
      });
      setMockTweak("");
      setMockTweakOpen(false);
      setNotice((takeCount > 1 ? `${takeCount} new takes` : "New take") + " requested from " + (askAgent.title || askAgent.id) + ".");
    } catch (error) {
      setActionError(error instanceof Error ? error.message : "Could not send the brief.");
    } finally {
      setSendingNewTake(false);
    }
  };

  const addSlotPopover = <div id="dr-add-slot" className="dr-slot-popover" popover="auto" data-owns-escape="" ref={addSlot} aria-labelledby="dr-add-slot-title">
    <h2 id="dr-add-slot-title">{!mockSkin ? "Add Missing Art Slot" : newPlace ? "Start a new place" : "Add a piece this project needs"}</h2>
    {mockSkin && newPlace && <p className="dr-mock-aside-muted">Name the place and the first piece it needs.</p>}
    <form onSubmit={(e) => {
      e.preventDefault();
      const form = e.currentTarget;
      const fields = Object.fromEntries(new FormData(form));
      const [slot] = parseMissingSlots([fields]);
      if (!slot) return;
      try {
        setLocal(addMissingSlot(projectId, localStorage, slot));
        setActionError("");
        form.reset();
        addSlot.current?.hidePopover();
        if (mockSkin) {
          const has = !slotsWithoutArt([slot], subjects).length;
          setActiveUnit(slot.unit ?? "");
          setMockMode("overview");
          setSearch("");
          setKind("");
          setMockSelection(has ? undefined : { kind: "slot", id: slot.id });
          setNotice(has ? `There is already art for ${slot.title}.` : `Added ${slot.title}.`);
        }
      } catch {
        setActionError("Could not save the art slot.");
      }
    }}>
      <label>Title <input name="title" required maxLength={120} /></label>
      {mockSkin && <label>Place <input name="unit" ref={slotPlace} required={newPlace} list="dr-slot-places" maxLength={64} /></label>}
      {mockSkin && <datalist id="dr-slot-places">{units.map((value) => <option key={value} value={value} />)}</datalist>}
      <label>{mockSkin ? "Kind (cast, building, prop…)" : "Kind"} <input name="kind" list="dr-slot-kinds" maxLength={64} /></label>
      <datalist id="dr-slot-kinds">{kinds.map((value) => <option key={value} value={value} />)}</datalist>
      <label>{mockSkin ? "What it should look like" : "Brief / notes"} <textarea name="brief" rows={4} maxLength={4000} /></label>
      <button type="submit">{mockSkin ? "Add it" : "Save slot"}</button>
    </form>
  </div>;

  const statusButtons = <div className="dr-toolbar" role="group" aria-label="Art status">
    {boardTabs.map((name) => {
      const count = name === "Missing"
        ? (mockSkin ? scopedMissing.length : missing.length)
        : (mockSkin ? scopedSubjects : subjects).filter((card) => card.buckets[name]?.length).length;
      const active = mockSkin ? mockMode === "status" && tab === name : tab === name;
      return <button type="button" key={name} className={mockSkin ? "mock-t dr-mock-status-tab" : undefined} aria-pressed={active} onClick={() => {
        if (scroll.current) scroll.current.scrollTop = 0;
        setChecked(new Set());
        if (mockSkin) setMockMode("status");
        onTab(name);
      }}>{name} <span className="dr-board-count">{count}</span></button>;
    })}
  </div>;

  const filterBar = <div className="dr-toolbar">
    <input type="search" aria-label="Search art" placeholder="Search art…" value={search} onChange={(e) => { setSearch(e.target.value); setChecked(new Set()); }} />
    <select aria-label="Kind" value={activeKind} onChange={(e) => { setKind(e.target.value); setChecked(new Set()); }}>
      <option value="">All kinds</option>
      {kinds.map((value) => <option key={value} value={value}>{value}</option>)}
    </select>
    <select aria-label="Sort" value={sort} onChange={(e) => setSort(e.target.value as BoardSort)}>
      {(["Needs Review", "Newest", "Name"] as const).map((value) => <option key={value} value={value}>{value === "Needs Review" ? "Review First" : value}</option>)}
    </select>
    <div className="dr-toolbar" role="group" aria-label="Tile size">
      {tileSizes.map((value) => <button type="button" key={value} aria-pressed={size === value}
        onClick={() => {
          setSize(value);
          try { localStorage.setItem(tileSizeKey, value); } catch { /* Keep the current view usable. */ }
        }}>{value}</button>)}
    </div>
    {tab === "Missing" && (!mockSkin || mockMode === "status") && <button type="button" popoverTarget="dr-add-slot">+ Add Slot</button>}
    {tab === "Old / Cleanup" && (!mockSkin || mockMode === "status") && <DeleteButton key={deleteScope} disabled={!canSend || !selected.length || pending || DEMO}
      label={`Delete Selected (${formatFileSize(selectedBytes)})`} onDelete={() => void mutate("prune", selected)} />}
    {onOpenTrash && <button type="button" data-testid="dr-board-trash-btn" onClick={onOpenTrash}>
      {trashCount !== null && trashCount > 0 ? `Trash (${trashCount})` : "Trash"}
    </button>}
    {notice && <span role="status">{notice}</span>}
  </div>;

  const renderStatusGrid = () => <div className="dr-board-grid" data-size={size}>
    {tab === "Missing" && visibleSlots.map((slot) => <article key={slot.id} className="dr-board-card">
      <div className="dr-slot-details">
        <strong>{slot.title}</strong>
        {slot.kind && <span>{slot.kind}</span>}
        {slot.brief && <p>{slot.brief}</p>}
      </div>
      <div className="dr-toolbar dr-slot-actions">
        <button type="button" disabled={!canSend || !askAgent || !!sending || DEMO}
          title={!canSend ? SEND_BLOCKED : !askAgent ? "Nobody is working in this project to ask" : undefined}
          onClick={() => void generate(slot)}>{sending === slot.id ? "Sending…" : mockSkin && asked[slot.id] ? "Ask again" : "Generate"}</button>
        {local.some((item) => item.id === slot.id) && <button type="button" title="Removes this slot from the checklist only. No files are deleted." onClick={() => {
          try {
            setLocal(removeMissingSlot(projectId, localStorage, slot.id));
            setActionError("");
          } catch {
            setActionError("Could not remove the art slot.");
          }
        }}>Remove slot</button>}
      </div>
    </article>)}
    {cwd && visible.map(({ card, asset, eligible }) => {
      const manifest = asset.manifest;
      const live = !manifest?.pruned;
      const canApprove = live && manifest?.source !== "repo-scratch" && tab !== "Good";
      const canPin = live && manifest?.source === "generated";
      const canPrune = isPrunable(asset);
      const labels = tab === "Old / Cleanup" ? takeLabels(card.takes) : [];
      const waitingRedo = isRedoWaitingForCard(activeRedos, card);
      const hasNewTake = highlightedTakeKeys.size > 0 && card.takes.some((take) => highlightedTakeKeys.has(assetKey(take)));
      const details = [boardKind(asset), card.takes.length > 1 && card.takes.length + " takes",
        manifest?.pinned && "Pinned", (verdicts[assetKey(asset)] ?? manifest?.verdict) && verdictWords(takeVerdict(asset, verdicts))].filter(Boolean).join(" · ");
      return <article key={card.id} className="dr-board-card" data-new-take={hasNewTake ? "true" : undefined}>
        <div className="dr-board-art">
          <button type="button" className="dr-board-open" aria-label={card.title} aria-description={details}
            title={card.takes.map((take) => take.path).join("\n")} onClick={(e) => {
              opener.current = e.currentTarget;
              position.current = scroll.current?.scrollTop ?? 0;
              if (mockSkin) {
                setMockSelection({ kind: "subject", id: card.id });
                setPickedTakeKey(assetKey(asset));
                setMockTweakOpen(false);
              } else {
                onOpen(card, asset);
              }
            }} onDoubleClick={() => {
              if (mockSkin) onOpen(card, asset);
            }}>
            <BoardThumbnail key={assetKey(asset)} cwd={cwd} asset={asset} />
            <span className="dr-board-caption"><strong>{card.title}</strong><span>{details}</span></span>
          </button>
          {hasNewTake && <span className="dr-new-take-pill">New</span>}
          {waitingRedo && <span className="dr-waiting-badge" role="status">Waiting for new take…</span>}
          {(canApprove || canPin || canPrune) && <div className="dr-board-triage">
            {canApprove && <button type="button" disabled={!canSend || DEMO} aria-disabled={pending || undefined} onClick={() => void mutate("status", [asset])}>✓ Good</button>}
            {canPin && <button type="button" aria-pressed={!!manifest?.pinned} disabled={!canSend || DEMO} aria-disabled={pending || undefined}
              onClick={() => void mutate("pin", [asset])}>★ Pin</button>}
            {canPrune && <DeleteButton key={JSON.stringify([deleteScope, assetKey(asset), hidden])} disabled={!canSend || pending || DEMO}
              label="✕ Delete" onDelete={() => void mutate("prune", [asset])} />}
          </div>}
        </div>
        {tab === "Old / Cleanup" && eligible.filter(isPrunable).map((take) => {
          const key = assetKey(take);
          return <label key={key} className="dr-board-check" title={take.path}>
            <input type="checkbox" checked={checked.has(key)} disabled={pending || DEMO} onChange={(e) => {
              const checked = e.target.checked;
              setChecked((current) => {
                const next = new Set(current);
                if (checked) next.add(key);
                else next.delete(key);
                return next;
              });
            }} />
            <span>{cleanupTakeLabel(take, labels[card.takes.indexOf(take)])}</span>
          </label>;
        })}
      </article>;
    })}
  </div>;

  if (mockSkin) {
    const summaryParts = [
      `${summaryCounts.good + summaryCounts.review + summaryCounts.redo} made`,
      ...(summaryCounts.review > 0 ? [`${summaryCounts.review} to review`] : []),
      ...(summaryCounts.redo > 0 ? [`${summaryCounts.redo} redo`] : []),
      ...(summaryCounts.painting > 0 ? [`${summaryCounts.painting} being painted`] : []),
      ...(summaryCounts.waiting > 0 ? [`${summaryCounts.waiting} asked for`] : []),
      `${summaryCounts.missing} missing`,
    ];
    const slotState = (slot: MissingSlot) => isBeingPainted(slot, painters) ? "Painting" : asked[slot.id] ? "Asked for" : "Missing";
    const chosen = toMake.filter((slot) => !confirming?.has(slot.id));
    const takeAsked = selectedCard && waitingTakeId(selectedCard, asked);
    const selectedWaitingRedo = selectedCard ? isRedoWaitingForCard(activeRedos, selectedCard) : false;
    const askedAt = (id: string) => new Date(asked[id]).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    const blockedNote = DEMO ? "" : !canSend ? "You can look here, but only your own device can ask for art or pick takes."
      : !batchAgent && !artAgent && toMake.length > 0 ? "No one is working in this project right now, so there is no one to ask for the missing art."
      : "";
    const keepButton = (card: SubjectCard, take: BoardAsset, className: string) =>
      take.manifest?.pruned || take.manifest?.source === "repo-scratch" ? null
        : <button type="button" className={className} disabled={!canSend || pending || DEMO} title={!canSend ? SEND_BLOCKED : undefined}
          onClick={() => void keepTake(card, take)}>✓ Keep this take</button>;
    const takesPicker = <span className="dr-mock-count" role="group" aria-label="How many takes to make">
      <span>How many takes</span>
      {Array.from({ length: MAX_TAKES }, (_, i) => i + 1).map((n) => <button key={n} type="button" className="mock-t"
        aria-pressed={takeCount === n} disabled={batchSending || !!sending || sendingNewTake} onClick={() => setTakeCount(n)}>{n}</button>)}
    </span>;
    const openSelectedTake = () => {
      if (!selectedCard || !activeTake) return;
      position.current = scroll.current?.scrollTop ?? 0;
      onOpen(selectedCard, activeTake);
    };
    const activeTakeVerdict = activeTake ? takeVerdict(activeTake, verdicts) : undefined;
    const activeTakePinnable = activeTake && !activeTake.manifest?.pruned && activeTake.manifest?.source === "generated";
    const takeStatusCopy = selectedTakes.length === 1
      ? (activeTakeVerdict === "PASS" ? "One take, and you are keeping it." : "One take. Keep it, or ask for another.")
      : selectedTakes.length === 2
        ? "Two takes. Pick the one to keep."
        : `${selectedTakes.length} takes. Pick the one to keep.`;
    const lookTitle = currentUnit ? `${currentUnit}’s look` : `${projectName}’s look`;
    const anchorTitle = styleAnchor?.asset ? subjectTitle(styleAnchor.asset.name) : styleAnchor?.ref;

    const placeToolbar = (
      <div className="dr-mock-subbar" role="toolbar" aria-label="Places" data-owns-escape={ownsEscape}>
        <button type="button" className="mock-t" aria-pressed={!currentUnit}
          onClick={() => { setActiveUnit(""); setMockSelection(undefined); setConfirming(undefined); }}>All</button>
        {units.map((unit) => <button key={unit} type="button" className="mock-t" aria-pressed={currentUnit === unit}
          onClick={() => { setActiveUnit(unit); setMockSelection(undefined); setConfirming(undefined); }}>{unit}</button>)}
        <button type="button" className="mock-t" popoverTarget="dr-add-slot"
          onClick={() => { setNewPlace(true); if (slotPlace.current) slotPlace.current.value = ""; }}>Start a new place</button>
        <button type="button" className="mock-t" popoverTarget="dr-add-slot"
          onClick={() => { setNewPlace(false); if (slotPlace.current) slotPlace.current.value = currentUnit; }}>+ Add a piece</button>
        <span className="dr-mock-subbar-meta">
          {units.length ? `${units.length} ${units.length === 1 ? "place" : "places"}` : "No places yet"}
        </span>
      </div>
    );

    return <section className="dr-board" aria-label="Art Board" hidden={hidden} data-owns-escape={ownsEscape}>
      {inMockFrame && !hidden ? <StationSubbar>{placeToolbar}</StationSubbar> : placeToolbar}
      {addSlotPopover}
      {mockMode !== "browse" && (
        <div className="dr-mock-viewbar">
          <div className="dr-mock-modes" role="group" aria-label="Darkroom views">
            <button type="button" className="mock-t" aria-pressed={mockMode === "overview"}
              onClick={() => setMockMode("overview")}>What it needs</button>
            <button type="button" className="mock-t" aria-pressed={false}
              onClick={() => setMockMode("browse")}>Review pile</button>
            <button type="button" className="mock-t" aria-pressed={mockMode === "match"}
              onClick={() => setMockMode("match")}>Do they match?</button>
            <button type="button" className="mock-t" aria-pressed={mockMode === "together"}
              onClick={() => setMockMode("together")}>All together</button>
          </div>
          <div className="dr-mock-viewbar-right">
            <span className="dr-mock-summary" data-testid="dr-mock-summary">{error && !assets.length ? "" : summaryParts.join(", ")}</span>
            {(mockMode === "overview" || mockMode === "status") && <button type="button" className="mock-t"
              aria-pressed={showMockFilters || mockMode === "status"}
              onClick={() => {
                setShowMockFilters(mockMode === "overview" && !showMockFilters);
                setMockMode("overview");
              }}>Filter</button>}
            {currentSortEntries.length > 0 && <button type="button" className="mock-b1 dr-sort-go-btn"
              data-testid="dr-go-through-btn"
              onClick={() => onStartSort(currentSortEntries, 0)}>Go through them</button>}
            {onOpenTrash && <button type="button" className="mock-t" data-testid="dr-board-trash-btn" onClick={onOpenTrash}>
              {trashCount !== null && trashCount > 0 ? `Trash (${trashCount})` : "Trash"}
            </button>}
            {!loading && !error && !truncated && toMake.length > 0 && <button type="button" className="mock-b1"
              disabled={!canSend || !batchAgent || batchSending || DEMO}
              title={!canSend ? SEND_BLOCKED : batchAgent ? `Sends one brief to ${batchAgent.title || batchAgent.id}` : "Nobody is working in this project to ask"}
              aria-expanded={!!confirming} onClick={() => setConfirming(confirming ? undefined : new Set())}>{`Make the ${toMake.length} missing`}</button>}
          </div>
        </div>
      )}
      {confirming && canSend && batchAgent && toMake.length > 0 && <form className="dr-mock-confirm" aria-label="Ask for the missing art"
        onSubmit={(e) => { e.preventDefault(); void makeMissing(); }}>
        <p>This starts real painting work. {batchAgent.title || batchAgent.id} gets one message with everything ticked here.</p>
        <div className="dr-mock-confirm-list">
          {toMake.map((slot) => <label key={slot.id} title={slot.brief}>
            <input type="checkbox" checked={!confirming.has(slot.id)} disabled={batchSending} onChange={(e) => {
              const next = new Set(confirming);
              if (e.target.checked) next.delete(slot.id);
              else next.add(slot.id);
              setConfirming(next);
            }} />
            {slot.title}
          </label>)}
        </div>
        <div className="dr-mock-confirm-counts">
          {toMake.length > 1 && <span className="dr-mock-count" role="group" aria-label="Which pieces">
            <button type="button" className="mock-t" disabled={batchSending || !confirming.size} onClick={() => setConfirming(new Set())}>All {toMake.length}</button>
            <button type="button" className="mock-t" disabled={batchSending || !chosen.length} onClick={() => setConfirming(new Set(toMake.map((slot) => slot.id)))}>None</button>
          </span>}
          {takesPicker}
        </div>
        <div className="dr-mock-aside-actions">
          <button type="submit" className="mock-b1" autoFocus disabled={!chosen.length || batchSending || DEMO}>{batchSending ? "Sending…" : takeCount > 1 ? `Ask for ${chosen.length * takeCount} pictures` : `Ask for ${pieces(chosen.length)}`}</button>
          <button type="button" className="mock-b2" disabled={batchSending} onClick={() => setConfirming(undefined)}>Cancel</button>
        </div>
      </form>}
      {(blockedNote || waitingCount > 0 || arrived.length > 0 || (notice && mockMode !== "status" && !showMockFilters)) && <div className="dr-mock-progress">
        {blockedNote && <span className="dr-mock-blocked" role="note">{blockedNote}</span>}
        {waitingCount > 0 && <span role="status" data-testid="dr-mock-waiting">
          Waiting for {pieces(waitingCount)}. {lookFailed ? "Could not check for new art just now. Trying again soon." : "New art shows up here by itself."}
        </span>}
        {notice && mockMode !== "status" && !showMockFilters && <span role="status" className="dr-mock-notice">{notice}</span>}
        {arrived.length > 0 && <span className="dr-mock-arrived" role="group" aria-label="Just arrived">
          <b>Just arrived:</b>
          {arrived.slice(0, 6).map((slot) => <button key={slot.id} type="button" className="mock-t" onClick={() => {
            const card = subjects.find((item) => !slotsWithoutArt([slot], [item]).length);
            if (card) {
              setActiveUnit(units.includes(slot.unit ?? "") ? slot.unit! : "");
              setMockMode("overview");
              setPickedTakeKey("");
              setMockSelection({ kind: "subject", id: card.id });
            }
            setArrived(arrived.filter((item) => item !== slot));
          }}>{slot.title}</button>)}
          {arrived.length > 6 && <span>and {arrived.length - 6} more</span>}
          <button type="button" className="mock-t" onClick={() => setArrived([])}>Clear</button>
        </span>}
      </div>}
      {mockMode !== "browse" && (mockMode === "status" || showMockFilters) && <div className="dr-board-controls dr-mock-controls">
        {statusButtons}
        {filterBar}
        {error && <div className="dr-toolbar"><span role="alert">{plainError(error)}</span>{retry && !/^read-only:/i.test(error) && <button type="button" className="mock-b2" onClick={retry}>Retry</button>}</div>}
        {actionError && <div role="alert">{actionError}</div>}
        {skippedNotice && <div role="status" data-testid="dr-skipped-warning">{skippedNotice}</div>}
      </div>}
      {mockMode !== "browse" && !(mockMode === "status" || showMockFilters) && (error || actionError || skippedNotice) && <div className="dr-mock-alerts">
        {error && <div className="dr-toolbar"><span role="alert">{plainError(error)}</span>{retry && !/^read-only:/i.test(error) && <button type="button" className="mock-b2" onClick={retry}>Retry</button>}</div>}
        {actionError && <div role="alert">{actionError}</div>}
        {skippedNotice && <div role="status" data-testid="dr-skipped-warning">{skippedNotice}</div>}
      </div>}
      {mockMode === "browse" && onOpenTrash && (
        <div className="dr-browse-trash-strip">
          <button type="button" className="mock-t" data-testid="dr-board-trash-btn" onClick={onOpenTrash}>
            {trashCount !== null && trashCount > 0 ? `Trash (${trashCount})` : "Trash"}
          </button>
        </div>
      )}
      {mockMode === "browse" && !loading && !error && cwd ? (
        <DarkroomBrowseView
          projectId={projectId}
          projectName={projectName}
          cwd={cwd}
          entries={dedupedAll}
          verdicts={verdicts}
          filter={browseFilter}
          onFilterChange={onBrowseFilter}
          search={browseSearch}
          onSearchChange={onBrowseSearch}
          folderFilter={browseFolder}
          onFolderFilterChange={onBrowseFolder}
          canSend={canSend}
          busy={sortBusy}
          lastUndo={lastUndo}
          notice={sortNotice}
          error={sortError}
          skippedFolders={skippedFolders}
          filesTruncated={filesTruncated}
          deleteTarget={deleteAgent}
          redoTarget={askAgent}
          activeKey={activeBrowseKey}
          onStartSort={onStartSort}
          onBackToViews={() => setMockMode("overview")}
          onOpenAsset={(item) => onOpen({ id: item.path, title: item.name, takes: [item], buckets: {} }, item)}
          onBatchKeep={onBatchKeep}
          onBatchRemove={onBatchRemove}
          onBatchRestore={onBatchRestore}
          onBatchRedo={onBatchRedo}
          onUndo={onUndo}
          scrollRef={browseScrollRef}
        />
      ) : (
      <div className="dr-mock-body">
        <div className="dr-board-scroll dr-mock-main" ref={scroll} tabIndex={-1}>
          {loading && !error && <p className="dr-mock-empty" role="status">Looking for this project’s pictures…</p>}
          {!loading && !error && mockMode === "overview" && (
            !mockGroups.length
              ? <p className="dr-mock-empty">{search || activeKind ? "No matching art." : <>
                {currentUnit ? "Nothing in this place yet. " : "No art here yet. "}
                <button type="button" className="mock-b1" popoverTarget="dr-add-slot"
                  onClick={() => { setNewPlace(false); if (slotPlace.current) slotPlace.current.value = currentUnit; }}>Add a piece it needs</button>
              </>}</p>
              : <div className="dr-mock-groups">
                {mockGroups.map((group) => {
                  // A long shelf is cut, but what is missing always stays in sight.
                  const made = group.items.filter((item) => item.kind === "subject");
                  const open = openShelves.has(group.key) || made.length <= SHELF_LIMIT;
                  const shown = open ? group.items : [...made.slice(0, SHELF_LIMIT), ...group.items.filter((item) => item.kind === "slot")];
                  return <section key={group.key}>
                  <div className="dr-mock-group-head">
                    <h3 className="mock-px">{group.title}</h3>
                    <span className="dr-mock-group-count">{made.length} of {group.items.length}{group.goodCount < made.length ? `, ${made.length - group.goodCount} to review` : ""}</span>
                    <div className="mock-rule" aria-hidden="true" />
                  </div>
                  <div className="dr-mock-grid" data-wide={group.wide || undefined}>
                    {shown.map((entry) => {
                      if (entry.kind === "slot") {
                        const isSelected = resolvedSelection?.kind === "slot" && resolvedSelection.id === entry.slot.id;
                        return <button key={"slot:" + entry.slot.id} type="button" className="mock-row dr-mock-tile dr-mock-tile-missing"
                          aria-pressed={isSelected}
                          onClick={() => {
                            setMockSelection({ kind: "slot", id: entry.slot.id });
                            setMockTweakOpen(false);
                          }}>
                          <span className="dr-mock-tile-stage">
                            <span className="dr-mock-missing-box" data-asked={slotState(entry.slot) !== "Missing" || undefined}
                              data-painting={slotState(entry.slot) === "Painting" || undefined}>{slotState(entry.slot)}</span>
                          </span>
                          <b className="dr-mock-tile-label">{entry.slot.title}</b>
                        </button>;
                      }
                      const { card, asset } = entry;
                      const isSelected = resolvedSelection?.kind === "subject" && resolvedSelection.id === card.id;
                      const canApprove = !asset.manifest?.pruned && asset.manifest?.source !== "repo-scratch" && !entry.isGood;
                      const canPin = !asset.manifest?.pruned && asset.manifest?.source === "generated";
                      const canPrune = isPrunable(asset);
                      const waitingRedo = isRedoWaitingForCard(activeRedos, card);
                      const hasNewTake = highlightedTakeKeys.size > 0 && card.takes.some((take) => highlightedTakeKeys.has(assetKey(take)));
                      return <div key={card.id} className="dr-mock-tile-wrap" data-selected={isSelected || undefined} data-new-take={hasNewTake ? "true" : undefined}>
                        <button type="button" className="mock-row dr-mock-tile" aria-pressed={isSelected}
                          aria-label={card.title}
                          title={card.takes.map((take) => take.path).join("\n")}
                          onClick={(e) => {
                            opener.current = e.currentTarget;
                            setMockSelection({ kind: "subject", id: card.id });
                            setPickedTakeKey(assetKey(asset));
                            setMockTweakOpen(false);
                          }}
                          onDoubleClick={() => {
                            position.current = scroll.current?.scrollTop ?? 0;
                            onOpen(card, asset);
                          }}>
                          <span className="dr-mock-tile-stage">
                            {cwd && <BoardThumbnail key={assetKey(asset)} cwd={cwd} asset={asset} />}
                            {hasNewTake && <span className="dr-new-take-pill">New</span>}
                          </span>
                          <b className="dr-mock-tile-label">{pieceName(card.title)}</b>
                          {waitingRedo
                            ? <span className="dr-waiting-badge" role="status">Waiting for new take…</span>
                            : !entry.isGood && <span className="dr-mock-tile-review">To review</span>}
                        </button>
                        {(canApprove || canPin || canPrune) && <div className="dr-board-triage dr-mock-tile-triage">
                          {canApprove && <button type="button" disabled={!canSend || DEMO} aria-disabled={pending || undefined} onClick={() => void mutate("status", [asset])}>✓ Good</button>}
                          {canPin && <button type="button" aria-pressed={!!asset.manifest?.pinned} disabled={!canSend || DEMO} aria-disabled={pending || undefined}
                            onClick={() => void mutate("pin", [asset])}>★ Pin</button>}
                          {canPrune && <DeleteButton key={JSON.stringify([deleteScope, assetKey(asset), hidden])} disabled={!canSend || pending || DEMO}
                            label="✕ Delete" onDelete={() => void mutate("prune", [asset])} />}
                        </div>}
                      </div>;
                    })}
                  </div>
                  {made.length > SHELF_LIMIT && <button type="button" className="mock-t dr-mock-more" aria-expanded={open} onClick={() => {
                    const next = new Set(openShelves);
                    if (open) next.delete(group.key);
                    else next.add(group.key);
                    setOpenShelves(next);
                  }}>{open ? "Show fewer" : `Show all ${made.length}`}</button>}
                </section>;
                })}
              </div>
          )}
          {!loading && !error && mockMode === "match" && (
            !activeMatchGroup
              ? <p className="dr-mock-empty">No art to line up yet.</p>
              : <div className="dr-mock-lineup-wrap">
                <div className="dr-mock-lineup-bar">
                  <div className="dr-mock-modes" role="group" aria-label="Lineup kinds">
                    {matchGroups.map((group) => <button key={group.key} type="button" className="mock-t"
                      aria-pressed={activeMatchGroup.key === group.key}
                      onClick={() => { setMatchKind(group.key); setLineupStart(0); }}>{group.title}</button>)}
                  </div>
                  {lineupItems.length > LINEUP_LIMIT && <div className="dr-mock-modes" role="group" aria-label="More of the lineup">
                    <button type="button" className="mock-t" disabled={!lineupFrom}
                      onClick={() => setLineupStart(Math.max(0, lineupFrom - LINEUP_LIMIT))}>Previous</button>
                    <span className="dr-mock-aside-muted">{lineupFrom + 1} to {lineupFrom + lineup.length} of {lineupItems.length}</span>
                    <button type="button" className="mock-t" disabled={lineupFrom + LINEUP_LIMIT >= lineupItems.length}
                      onClick={() => setLineupStart(lineupFrom + LINEUP_LIMIT)}>Next</button>
                  </div>}
                  <button type="button" className="mock-t" aria-pressed={shapesOnly}
                    onClick={() => setShapesOnly(!shapesOnly)}>Shapes only</button>
                </div>
                <div className="dr-mock-lineup-stage" data-shapes={shapesOnly || undefined}>
                  {lineup.flatMap((entry) => entry.kind !== "subject" ? [] : [
                    <button key={entry.card.id} type="button" className="dr-mock-lineup-item"
                      aria-label={entry.card.title}
                      aria-pressed={resolvedSelection?.kind === "subject" && resolvedSelection.id === entry.card.id}
                      onClick={() => {
                        setMockSelection({ kind: "subject", id: entry.card.id });
                        setPickedTakeKey(assetKey(entry.asset));
                        setMockTweakOpen(false);
                      }}>
                      {cwd && <BoardThumbnail key={assetKey(entry.asset)} cwd={cwd} asset={entry.asset} />}
                    </button>,
                  ])}
                </div>
                <div className="dr-mock-lineup-labels">
                  {lineup.flatMap((entry) => {
                    if (entry.kind !== "subject") return [];
                    const verdict = takeVerdict(entry.asset, verdicts);
                    const stateText = entry.isGood ? "Keeping" : verdict === "REJECTED" ? "Turned down" : "To review";
                    const countText = entry.card.takes.length > 1 ? `${entry.card.takes.length} takes` : boardKind(entry.asset);
                    return [<div key={entry.card.id} className="dr-mock-lineup-meta">
                      <b>{pieceName(entry.card.title)}</b>
                      <span className="dr-mock-lineup-state" data-state={entry.isGood ? "good" : "review"}>{stateText}</span>
                      <span className="dr-mock-lineup-note">{countText}</span>
                    </div>];
                  })}
                </div>
              </div>
          )}
          {!loading && !error && mockMode === "together" && (
            !togetherItems.length && !backdrop
              ? <p className="dr-mock-empty">No art to put together yet.</p>
              : <div className="dr-mock-together-wrap">
                <div className="dr-mock-together" data-testid="dr-mock-together" data-backdrop={!!backdrop || undefined}
                  style={{ "--dr-scale": togetherScale } as CSSProperties}
                  onLoadCapture={(e) => {
                    // One scale for every piece, so sizes stay true to each other. Whole steps keep pixel art crisp.
                    const heights = [...e.currentTarget.querySelectorAll<HTMLImageElement>(".dr-mock-together-item img")].map((img) => img.naturalHeight);
                    const tallest = Math.max(0, ...heights);
                    if (tallest) setTogetherScale(tallest > 280 ? 280 / tallest : Math.max(1, Math.floor(224 / tallest)));
                  }}>
                  {backdrop && cwd && <div className="dr-mock-together-backdrop">
                    <BoardThumbnail key={assetKey(backdrop.asset)} cwd={cwd} asset={backdrop.asset} />
                  </div>}
                  {(allTogether ? togetherItems : togetherItems.slice(0, TOGETHER_LIMIT)).map((entry) => {
                    const target: MockSelection = entry.kind === "slot" ? { kind: "slot", id: entry.slot.id } : { kind: "subject", id: entry.card.id };
                    const title = entry.kind === "slot" ? entry.slot.title : entry.card.title;
                    return <button key={target.kind + ":" + target.id} type="button" className="dr-mock-together-item" aria-label={title} title={title}
                      aria-pressed={resolvedSelection?.kind === target.kind && resolvedSelection.id === target.id}
                      onClick={() => {
                        setMockSelection(target);
                        if (entry.kind === "subject") setPickedTakeKey(assetKey(entry.asset));
                        setMockTweakOpen(false);
                      }}>
                      {entry.kind === "slot" ? <span className="dr-mock-missing-box">{title}</span>
                        : cwd && <BoardThumbnail key={assetKey(entry.asset)} cwd={cwd} asset={entry.asset} />}
                    </button>;
                  })}
                </div>
                {togetherItems.length > TOGETHER_LIMIT && <button type="button" className="mock-t dr-mock-more" aria-expanded={allTogether}
                  onClick={() => setAllTogether(!allTogether)}>{allTogether ? "Show fewer" : `Show all ${togetherItems.length}`}</button>}
                <p className="dr-mock-aside-muted">
                  Everything at one scale.{togetherItems.some((item) => item.kind === "slot") ? " Dashed boxes are still missing." : ""} Click anything to change it.
                </p>
              </div>
          )}
          {!loading && !error && mockMode === "compare" && (
            !selectedCard ? <p className="dr-mock-empty">Pick something with more than one take to compare it.</p>
              : <div className="dr-mock-compare" role="group" aria-label={"Takes of " + selectedCard.title}>
                <div className="dr-mock-group-head">
                  <h3 className="mock-px">{pieceName(selectedCard.title)}</h3>
                  <span className="dr-mock-group-count">{selectedTakes.length} takes side by side</span>
                  <div className="mock-rule" aria-hidden="true" />
                  <button type="button" className="mock-b2" onClick={() => setMockMode("overview")}>Done</button>
                </div>
                <div className="dr-mock-compare-grid">
                  {orderedSelectedTakes.map(({ take, label, keeping }) => <figure key={assetKey(take)} data-keeping={keeping || undefined}>
                    {cwd && <MockTakeThumb cwd={cwd} asset={take} />}
                    <figcaption>
                      <b>{label}</b>
                      {!keeping && keepButton(selectedCard, take, "mock-b1")}
                    </figcaption>
                  </figure>)}
                </div>
              </div>
          )}
          {!loading && !error && mockMode === "status" && (
            <>
              {!visible.length && (tab !== "Missing" || !visibleSlots.length) &&
                <p className="dr-mock-empty">{search || activeKind ? "No matching art." : tab === "Missing" ? "No missing slots." : "No art in this status."}</p>}
              {renderStatusGrid()}
            </>
          )}
        </div>
        <aside className="dr-mock-aside" aria-label="Take compare and look">
          <section>
            <div className="dr-mock-aside-head">
              <h3 className="mock-px">{selectedCard ? pieceName(selectedCard.title) : selectedSlot?.title ?? "Nothing picked"}</h3>
              <div className="mock-rule" aria-hidden="true" />
            </div>
            {selectedCard && activeTake && <>
              <div className="dr-mock-takes" data-single={(selectedTakes.length === 1 && !takeAsked) || undefined} role="group" aria-label="Compare takes">
                {orderedSelectedTakes.map(({ take, verdict, label }) => {
                  const key = assetKey(take);
                  const isPicked = key === assetKey(activeTake);
                  const isNew = highlightedTakeKeys.size > 0 && highlightedTakeKeys.has(key);
                  return <button key={key} type="button" className="dr-mock-take" aria-pressed={isPicked}
                    data-new-take={isNew ? "true" : undefined}
                    title={take.path} data-verdict={verdict}
                    onClick={() => { setPickedTakeKey(key); setMockTweakOpen(false); onOpenTake?.(key); }}>
                    {cwd && <MockTakeThumb cwd={cwd} asset={take} />}
                    <span className="dr-mock-take-label">
                      {label}
                      {isNew && <span className="dr-new-take-pill">New</span>}
                    </span>
                  </button>;
                })}
                {(takeAsked || selectedWaitingRedo) && <span className="dr-mock-take-waiting" role="status">Waiting for new take…</span>}
              </div>
              <p className="dr-mock-aside-note">
                {takeStatusCopy}
                {activeTake.manifest?.pruned ? " This picture was deleted." : ""}
                {takeAsked ? ` New take asked for at ${askedAt(takeAsked)}.` : ""}
              </p>
              <div className="dr-mock-aside-actions">
                <button type="button" className="mock-b1" onClick={openSelectedTake}>Say what’s off</button>
                <button type="button" className="mock-b2" disabled={!canSend || !askAgent || sendingNewTake || DEMO}
                  title={!canSend ? SEND_BLOCKED : !askAgent ? "Nobody is working in this project to ask" : undefined}
                  onClick={() => setMockTweakOpen(!mockTweakOpen)}>New take</button>
              </div>
              {<div className="dr-mock-aside-subactions">
                {(!kept || assetKey(kept) !== assetKey(activeTake)) && keepButton(selectedCard, activeTake, "mock-t")}
                {selectedTakes.length > 1 && <button type="button" className="mock-t" aria-pressed={mockMode === "compare"}
                  onClick={() => setMockMode(mockMode === "compare" ? "overview" : "compare")}>Compare bigger</button>}
                {activeTakePinnable &&
                  <button type="button" className="mock-t" aria-pressed={!!activeTake.manifest?.pinned} disabled={!canSend || pending || DEMO}
                    title={!canSend ? SEND_BLOCKED : "A pinned take is never cleaned up"}
                    onClick={() => void mutate("pin", [activeTake])}>{activeTake.manifest?.pinned ? "★ Unpin" : "★ Pin"}</button>}
              </div>}
              {mockTweakOpen && canSend && askAgent && <form className="dr-mock-tweak-form" onSubmit={(e) => {
                e.preventDefault();
                void requestNewTake(selectedCard, activeTake);
              }}>
                <input aria-label="Optional take tweak" placeholder="What should change?" value={mockTweak} maxLength={500}
                  disabled={sendingNewTake || DEMO} onChange={(e) => setMockTweak(e.target.value)} />
                {takesPicker}
                <div className="dr-mock-aside-actions">
                  <button type="submit" className="mock-b1" disabled={sendingNewTake || DEMO}>
                    {sendingNewTake ? "Sending…" : "Send request"}
                  </button>
                  <button type="button" className="mock-b2" onClick={() => { setMockTweakOpen(false); setMockTweak(""); }}>Cancel</button>
                </div>
              </form>}
            </>}
            {selectedSlot && <>
              <p className="dr-mock-slot-brief">{selectedSlot.brief || "No description yet. Say what it should look like so the painter knows."}</p>
              <p className="dr-mock-aside-muted">
                {[selectedSlot.kind, selectedSlot.unit].filter(Boolean).join(" · ") || "Not made yet"}
                {isBeingPainted(selectedSlot, painters) ? " · Being painted now" : asked[selectedSlot.id] ? ` · Asked for at ${askedAt(selectedSlot.id)}` : ""}
              </p>
              {canSend && askAgent && takesPicker}
              <div className="dr-mock-aside-actions">
                <button type="button" className={asked[selectedSlot.id] ? "mock-b2" : "mock-b1"} disabled={!canSend || !askAgent || !!sending || DEMO}
                  title={!canSend ? SEND_BLOCKED : !askAgent ? "Nobody is working in this project to ask" : undefined}
                  onClick={() => void generate(selectedSlot)}>{sending === selectedSlot.id ? "Sending…" : asked[selectedSlot.id] ? "Ask again" : "Make it"}</button>
                {local.some((item) => item.id === selectedSlot.id) && <button type="button" className="mock-b2" title="Removes this slot from the checklist only. No files are deleted." onClick={() => {
                  try {
                    setLocal(removeMissingSlot(projectId, localStorage, selectedSlot.id));
                    setMockSelection(undefined);
                    setActionError("");
                  } catch {
                    setActionError("Could not remove the art slot.");
                  }
                }}>Remove slot</button>}
              </div>
            </>}
            {!selectedCard && !selectedSlot && <p className="dr-mock-aside-muted">Pick a piece to compare its takes.</p>}
          </section>
          <section>
            <div className="dr-mock-aside-head">
              <h3 className="mock-px">{lookTitle}</h3>
              <div className="mock-rule" aria-hidden="true" />
            </div>
            {styleAnchor && <div className="dr-mock-anchor">
              {styleAnchor.asset && cwd && <span className="dr-mock-anchor-thumb">
                <BoardThumbnail key={assetKey(styleAnchor.asset)} cwd={cwd} asset={styleAnchor.asset} />
              </span>}
              <span className="dr-mock-anchor-copy">
                <b>Match to {anchorTitle}</b>
                <span className="dr-mock-aside-muted">New art should match this</span>
              </span>
            </div>}
            {paletteSwatches.length > 0 && <div className="dr-mock-palette" aria-label="Recorded palette">
              {paletteSwatches.map((hex) => <span key={hex} className="dr-mock-swatch" style={{ backgroundColor: hex }} title={hex} />)}
            </div>}
            {styleAnchor || paletteSwatches.length > 0
              ? <p className="dr-mock-aside-muted">{look
                ? "Sent along when you ask for missing art here, so it starts out matching."
                : "Open one place to send its look along with new art."}</p>
              : <p className="dr-mock-aside-muted">No look saved yet. Once art here records its colours or a piece to match, it shows up and goes along with every request.</p>}
          </section>
        </aside>
      </div>
      )}
    </section>;
  }

  return <section className="dr-board" aria-label="Art Board" hidden={hidden}>
    <div className="dr-board-controls">
      <div className="dr-toolbar">
        <button type="button" aria-pressed={legacyBrowse} onClick={() => setLegacyBrowse(!legacyBrowse)}>
          {legacyBrowse ? "Classic board" : "Review pile"}
        </button>
        {currentSortEntries.length > 0 && (
          <button type="button" className="dr-sort-go-btn" data-testid="dr-go-through-btn" onClick={() => onStartSort(currentSortEntries, 0)}>
            Go through them
          </button>
        )}
        {legacyBrowse && onOpenTrash && (
          <button type="button" data-testid="dr-board-trash-btn" onClick={onOpenTrash}>
            {trashCount !== null && trashCount > 0 ? `Trash (${trashCount})` : "Trash"}
          </button>
        )}
      </div>
      {!legacyBrowse && statusButtons}
      {!legacyBrowse && filterBar}
      {addSlotPopover}
      {error && <div className="dr-toolbar"><span role="alert">{error}</span>{retry && <button onClick={retry}>Retry</button>}</div>}
      {actionError && <div role="alert">{actionError}</div>}
      {skippedNotice && <div role="status" data-testid="dr-skipped-warning">{skippedNotice}</div>}
    </div>
    {legacyBrowse && !loading && !error && cwd ? (
      <DarkroomBrowseView
        projectId={projectId}
        projectName={projectName}
        cwd={cwd}
        entries={dedupedAll}
        verdicts={verdicts}
        filter={browseFilter}
        onFilterChange={onBrowseFilter}
        search={browseSearch}
        onSearchChange={onBrowseSearch}
        folderFilter={browseFolder}
        onFolderFilterChange={onBrowseFolder}
        canSend={canSend}
        busy={sortBusy}
        lastUndo={lastUndo}
        notice={sortNotice}
        error={sortError}
        skippedFolders={skippedFolders}
        filesTruncated={filesTruncated}
        deleteTarget={deleteAgent}
        redoTarget={askAgent}
        activeKey={activeBrowseKey}
        onStartSort={onStartSort}
        onOpenAsset={(item) => onOpen({ id: item.path, title: item.name, takes: [item], buckets: {} }, item)}
        onBatchKeep={onBatchKeep}
        onBatchRemove={onBatchRemove}
        onBatchRestore={onBatchRestore}
        onBatchRedo={onBatchRedo}
        onUndo={onUndo}
        scrollRef={browseScrollRef}
      />
    ) : (
      <div className="dr-board-scroll" ref={scroll}>
        {loading && !error && <p role="status">Indexing media…</p>}
        {!loading && !error && !visible.length && (tab !== "Missing" || !visibleSlots.length) &&
          <p>{search || activeKind ? "No matching art." : tab === "Missing" ? "No missing slots." : "No art in this status."}</p>}
        {renderStatusGrid()}
      </div>
    )}
  </section>;
}

function AudioDock({ cwd, tracks }: { cwd: string; tracks: readonly MediaAsset[] }) {
  const player = useRef<HTMLAudioElement>(null);
  const request = useRef<AbortController | null>(null);
  const objectUrl = useRef<string | null>(null);
  const [selected, setSelected] = useState("");
  const [expanded, setExpanded] = useState(false);
  const [search, setSearch] = useState("");
  const [playing, setPlaying] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [duration, setDuration] = useState(0);
  const [error, setError] = useState(false);
  const active = tracks.find((track) => assetKey(track) === selected) ?? tracks[0];
  const activeKey = assetKey(active);

  useEffect(() => {
    const audio = player.current;
    return () => {
      request.current?.abort();
      audio?.pause();
      audio?.removeAttribute("src");
      audio?.load();
      if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
    };
  }, []);

  const playTrack = async (track: MediaAsset) => {
    const audio = player.current;
    if (!audio) return;
    const key = assetKey(track);
    setError(false);
    let pending = request.current;
    try {
      if (selected !== key || !objectUrl.current || audio.error) {
        request.current?.abort();
        audio.pause();
        audio.removeAttribute("src");
        audio.load();
        if (objectUrl.current) URL.revokeObjectURL(objectUrl.current);
        objectUrl.current = null;
        setSelected(key);
        setElapsed(0);
        setDuration(0);
        pending = new AbortController();
        request.current = pending;
        const blob = track.manifest
          ? await fetch(generatedMediaUrl(cwd, track.manifest), { signal: pending.signal }).then((response) => {
            if (!response.ok) throw new Error("Could not load audio.");
            return response.blob();
          })
          : await vsReadMedia(cwd, track.path, pending.signal);
        if (pending.signal.aborted) return;
        objectUrl.current = URL.createObjectURL(blob);
        audio.src = objectUrl.current;
      }
    } catch {
      if (pending && !pending.signal.aborted) setError(true);
      return;
    }
    try {
      await audio.play();
    } catch {
      if (pending && !pending.signal.aborted) setError(true);
    }
  };

  const matchingTracks = expanded ? filterAudioTracks(tracks, search) : [];
  return <section className="dr-audio-dock" aria-label="Audio Dock">
    <audio ref={player} hidden onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
      onEnded={() => setPlaying(false)} onError={() => setError(true)}
      onTimeUpdate={(e) => setElapsed(e.currentTarget.currentTime)}
      onDurationChange={(e) => setDuration(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)} />
    {expanded && <div className="dr-audio-drawer" id="dr-audio-tracks">
      <input type="search" aria-label="Search audio tracks" placeholder="Search tracks…" value={search}
        onChange={(e) => setSearch(e.target.value)} />
      <ul>
        {matchingTracks.map((track) => {
          const key = assetKey(track);
          const title = subjectTitle(track.name);
          return <li key={key}>
            <button type="button" title={track.path} aria-label={"Play " + title} aria-pressed={activeKey === key}
              onClick={() => void playTrack(track)}>
              <span aria-hidden="true">{activeKey === key && playing ? "♫" : "▶"}</span>
              <span className="dr-audio-title">{title}</span>
              <span className="dr-source-badge" data-legacy={track.manifest?.source !== "generated"}>{track.manifest?.source ?? "project"}</span>
            </button>
          </li>;
        })}
      </ul>
      {!matchingTracks.length && <p>No matching tracks.</p>}
    </div>}
    <div className="dr-audio-strip">
      <strong>♫ Audio ({tracks.length})</strong>
      <button type="button" aria-label={playing ? "Pause audio" : "Play audio"}
        onClick={() => playing ? player.current?.pause() : void playTrack(active)}>{playing ? "⏸" : "▶"}</button>
      <span className="dr-audio-title" title={active.path}>{subjectTitle(active.name)}</span>
      <input type="range" aria-label="Audio progress" disabled={!duration} min={0} max={duration} step="any"
        value={elapsed} onChange={(e) => {
          const position = Number(e.target.value);
          if (player.current) player.current.currentTime = position;
          setElapsed(position);
        }} />
      <span className="dr-audio-time">{formatAudioTime(elapsed)} / {formatAudioTime(duration)}</span>
      {error && <span role="status">Playback failed</span>}
      <button type="button" aria-expanded={expanded} aria-controls={expanded ? "dr-audio-tracks" : undefined}
        onClick={() => setExpanded(!expanded)}>{expanded ? "▼ Hide" : "▲ List"}</button>
    </div>
  </section>;
}

export function DarkroomView({ projectId, name, onClose, needsYou = 0, onNeedsYou, stageOverlay, inspector, artAgent, batchAgent, deleteAgent, painters }: {
  projectId: string;
  artAgent?: Agent;
  batchAgent?: Agent;
  deleteAgent?: Agent;
  painters?: readonly Agent[];
  name: string;
  onClose: () => void;
  needsYou?: number;
  onNeedsYou?: () => void;
  stageOverlay?: (asset: MediaAsset, image: Size, transform: StageTransform) => ReactNode;
  inspector?: (
    asset: MediaAsset | undefined,
    annotationCount: number,
    controls: Ref<DispatchControls>,
    buildExport?: BuildExport,
    redo?: RedoDispatch,
  ) => ReactNode;
}) {
  const canSend = useCanSend();
  const storybookPresent = useStorybookPresent(projectId);
  const mockSkin = useSkin();
  const inMockFrame = useStationMockFrame();
  const [index, setIndex] = useState<Awaited<ReturnType<typeof vsListProjectMedia>>>();
  const [generatedIndex, setGeneratedIndex] = useState<GeneratedAssetIndex>();
  const [generatedError, setGeneratedError] = useState("");
  const [generatedLoadAttempt, setGeneratedLoadAttempt] = useState(0);
  const [error, setError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [chosenTab, setTab] = useState<BoardTab>();
  const tab = chosenTab ?? "Needs Review";
  const [noise, setNoise] = useState<{ project: NonNullable<typeof index>; generated: GeneratedAssetIndex }>();
  const [noiseError, setNoiseError] = useState("");
  const [noiseAttempt, setNoiseAttempt] = useState(0);
  const [slotError, setSlotError] = useState("");
  const [planned, setPlanned] = useState<MissingSlot[]>([]);
  const [changes, setChanges] = useState(new Map<string, BoardChange>());
  const [subject, setSubject] = useState<{ title: string; keys: string[] }>();
  const [selection, setSelection] = useState<{ key: string; viewport?: StageTransform }>();
  const selected = selection?.key ?? "";
  const liveViewport = useRef<StageTransform | undefined>(undefined);
  const captureViewport = useCallback((viewport?: StageTransform) => { liveViewport.current = viewport; }, []);
  const stageHeading = useRef<HTMLButtonElement>(null);
  const dispatchControls = useRef<DispatchControls>(null);
  const [tool, setTool] = useState<StageTool>("Pan");
  const [pending, setPending] = useState<{ action: BoardAction; key: string }>();
  const [sendingTake, setSendingTake] = useState(false);
  const [tweak, setTweak] = useState("");
  const [feedback, setFeedback] = useState<{ message: string; error?: boolean; title?: string }>();
  const [browseFilter, setBrowseFilter] = useState<SortFilter>("review");
  const [browseSearch, setBrowseSearch] = useState("");
  const [browseFolder, setBrowseFolder] = useState("");
  const [sortOpen, setSortOpen] = useState(false);
  const [sortCursor, setSortCursor] = useState(0);
  const [sortKeyAnchor, setSortKeyAnchor] = useState<string>();
  const [sortBusy, setSortBusy] = useState(false);
  const sortBusyRef = useRef(false);
  const [sortNotice, setSortNotice] = useState("");
  const [sortError, setSortError] = useState("");
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);
  const undoStackRef = useRef<UndoEntry[]>([]);
  useEffect(() => { undoStackRef.current = undoStack; }, [undoStack]);
  const browseScrollRef = useRef<HTMLDivElement>(null);
  const stageTriageRef = useRef<HTMLDivElement>(null);
  const browseScrollPos = useRef(0);
  const initialModePicked = useRef(false);
  const initialFilterPicked = useRef(false);
  const returnToSortAfterRedo = useRef<{ advance: boolean; fromKey: string; entry: DedupedAsset } | null>(null);
  const [image, setImage] = useState<HTMLImageElement>();
  const [editOpen, setEditOpen] = useState(false);
  const [editState, setEditState] = useState<DarkroomEditState>();
  const [activeRedos, setActiveRedos] = useState<ActiveRedo[]>([]);
  const [highlightedTakeKeys, setHighlightedTakeKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [trashOpen, setTrashOpen] = useState(false);
  const [trashCount, setTrashCount] = useState<number | null>(null);
  const [trashedEntries, setTrashedEntries] = useState<ReadonlyMap<string, { entry: TrashEntry; asset: BoardAsset }>>(() => new Map());
  const [serverTrashByKey, setServerTrashByKey] = useState<ReadonlyMap<string, TrashEntry>>(() => new Map());
  const [serverTrashStatus, setServerTrashStatus] = useState<TrashListStatus>("idle");
  const serverTrashSeqRef = useRef(0);
  const [useDetailsOpen, setUseDetailsOpen] = useState(false);
  const [applyJobs, setApplyJobs] = useState<ReadonlyMap<string, ApplyJobState>>(() => new Map());
  const applyInFlightRef = useRef(new Set<string>());
  const currentCwdRef = useRef<string | undefined>(undefined);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const projectIndexSeqRef = useRef(0);
  const [annotationsByPath, setAnnotationsByPath] = useState(() => new Map<string, AssetAnnotations>());
  useEffect(() => {
    const abort = new AbortController();
    const reqSeq = projectIndexSeqRef.current;
    vsListProjectMedia(projectId, abort.signal).then((result) => {
      if (!abort.signal.aborted && projectIndexSeqRef.current === reqSeq) setIndex(result);
    }).catch((e: Error) => { if (!abort.signal.aborted && projectIndexSeqRef.current === reqSeq) setError(e.message); });
    return () => abort.abort();
  }, [projectId, loadAttempt]);
  const cwd = index?.cwd;
  useEffect(() => {
    if (!cwd) return;
    const abort = new AbortController();
    fetchAllBoardAssets(cwd, abort.signal).then((result) => {
      if (!abort.signal.aborted) setGeneratedIndex(result);
    }).catch(() => {
      if (!abort.signal.aborted) setGeneratedError("Could not load generated media.");
    });
    return () => abort.abort();
  }, [cwd, generatedLoadAttempt]);
  const refreshing = useRef<{ promise: Promise<GeneratedAssetIndex>; seq: number; cwd: string } | null>(null);
  const refreshArt = () => {
    if (!cwd) return Promise.reject(new Error("Project media is still loading."));
    const seq = projectIndexSeqRef.current;
    const reqCwd = cwd;
    if (refreshing.current && refreshing.current.seq === seq && refreshing.current.cwd === reqCwd) {
      return refreshing.current.promise;
    }
    const signal = AbortSignal.timeout(30_000);
    const entry = {
      seq,
      cwd: reqCwd,
      promise: (async () => {
        const [project, generated] = await Promise.all([vsListProjectMedia(projectId, signal), fetchAllBoardAssets(reqCwd, signal)]);
        if (currentCwdRef.current === reqCwd) {
          // Same answer, same object: an unchanged look must not redraw the page.
          if (projectIndexSeqRef.current === seq) {
            setIndex((current) => JSON.stringify(current) === JSON.stringify(project) ? current : project);
          }
          setGeneratedIndex((current) => JSON.stringify(current) === JSON.stringify(generated) ? current : generated);
        }
        return generated;
      })(),
    };
    refreshing.current = entry;
    const clear = () => {
      if (refreshing.current === entry) refreshing.current = null;
    };
    entry.promise.then(clear, clear);
    return entry.promise;
  };
  const stageAgent = artAgent ?? (mockSkin ? batchAgent : undefined);
  const cleanupOpen = tab === "Old / Cleanup";
  useEffect(() => {
    if (!cwd || !index || !generatedIndex || !cleanupOpen || noise) return;
    const abort = new AbortController();
    Promise.all([vsListProjectMedia(projectId, abort.signal, true), fetchAllBoardAssets(cwd, abort.signal, true)])
      .then(([project, generated]) => {
        if (!abort.signal.aborted) setNoise({ project, generated });
      }).catch(() => {
        if (!abort.signal.aborted) setNoiseError("Could not load cleanup media.");
      });
    return () => abort.abort();
  }, [projectId, cwd, index, generatedIndex, cleanupOpen, noise, noiseAttempt]);
  useEffect(() => {
    if (!cwd) return;
    const abort = new AbortController();
    vsReadFile(cwd, "art/darkroom-board.json", 1024 * 1024, abort.signal)
      .then(({ bytes }) => {
        if (!abort.signal.aborted) setPlanned(parseMissingSlots(JSON.parse(new TextDecoder().decode(bytes))));
      }).catch((error: unknown) => {
        if (!abort.signal.aborted && !(error instanceof VsFilesError && error.notFound)) {
          setSlotError("Could not load art/darkroom-board.json.");
        }
      });
    return () => abort.abort();
  }, [cwd]);

  const verdicts = useMemo(() => {
    const values: Record<string, string> = { ...noise?.generated.verdicts, ...generatedIndex?.verdicts };
    for (const [key, change] of changes) {
      if (change.verdict === null) delete values[key];
      else if (change.verdict) values[key] = change.verdict;
    }
    return values;
  }, [generatedIndex, noise, changes]);
  const projectAssets = useMemo(() => {
    const paths = new Set([...(index?.files ?? []), ...(noise?.project.files ?? [])]);
    return indexMedia([...paths])
      .filter((asset) => !trashedEntries.has(assetKey(asset)))
      .map((asset) => ({
        ...asset,
        modifiedAt: noise?.project.modifiedAt?.[asset.path] ?? index?.modifiedAt?.[asset.path],
        size: noise?.project.sizes?.[asset.path] ?? index?.sizes?.[asset.path],
        contentHash: noise?.project.hashes?.[asset.path] ?? index?.hashes?.[asset.path],
      }));
  }, [index, noise, trashedEntries]);
  const assets = useMemo(() => {
    // The main index is refreshed while art is on its way, so it wins over the older cleanup listing.
    const items = new Map([...indexGeneratedMedia(noise?.generated.items ?? []), ...indexGeneratedMedia(generatedIndex?.items ?? [])]
      .map((asset) => [assetKey(asset), asset]));
    return [...projectAssets, ...[...items.values()].map((asset) => {
      const change = changes.get(assetKey(asset));
      if (!change) return asset;
      return {
        ...asset,
        manifest: {
          ...asset.manifest!,
          ...change,
          verdict: change.verdict === null ? undefined : (change.verdict ?? asset.manifest!.verdict),
        },
      };
    })];
  }, [projectAssets, generatedIndex, noise, changes]);
  const { visual, audio } = useMemo(() => partitionDarkroomAudio(assets), [assets]);
  const boardAssets = useMemo(() => visual.filter((item) =>
    item.manifest?.source !== "scratch" || !item.manifest.pruned), [visual]);
  const redoSubjects = useMemo(
    () => (activeRedos.length ? buildSubjects(boardAssets, verdicts) : []),
    [activeRedos.length, boardAssets, verdicts],
  );
  const allAssetPaths = useMemo(() => assets.map(assetKey), [assets]);
  const registerRedo = useCallback((redo: Omit<ActiveRedo, "sentAt">) => {
    setActiveRedos((current) => {
      const exists = current.some((item) => item.parentTake === redo.parentTake && item.returnPath === redo.returnPath);
      if (exists) return current;
      return [...current, { ...redo, sentAt: Date.now() }];
    });
  }, []);
  const clearHighlightedKey = useCallback((key: string) => {
    setHighlightedTakeKeys((current) => {
      if (!current.has(key)) return current;
      const next = new Set(current);
      next.delete(key);
      return next;
    });
  }, []);
  const addHighlightedKeys = useCallback((keys: readonly string[]) => {
    if (!keys.length) return;
    setHighlightedTakeKeys((current) => {
      let changed = false;
      const next = new Set(current);
      for (const key of keys) {
        if (!next.has(key)) {
          next.add(key);
          changed = true;
        }
      }
      return changed ? next : current;
    });
  }, []);
  const beginServerTrashFetch = useCallback(() => {
    serverTrashSeqRef.current += 1;
    return serverTrashSeqRef.current;
  }, []);
  const applyServerTrashList = useCallback((res: TrashListResult, reqCwd?: string, reqId?: number) => {
    if (reqCwd !== undefined && currentCwdRef.current !== reqCwd) return;
    if (reqId !== undefined && serverTrashSeqRef.current !== reqId) return;
    if (reqId === undefined) serverTrashSeqRef.current += 1;
    const next = new Map<string, TrashEntry>();
    const liveKeys: string[] = [];
    for (const item of res.items) {
      const key = `${item.source}:${item.originalRelPath}`;
      next.set(key, item);
      if (item.liveExists) liveKeys.push(key);
    }
    setServerTrashByKey(next);
    if (liveKeys.length) {
      setTrashedEntries((current) => {
        let changed = false;
        const updated = new Map(current);
        for (const key of liveKeys) {
          if (updated.delete(key)) changed = true;
        }
        return changed ? updated : current;
      });
    }
    setTrashCount(res.count);
    setServerTrashStatus("loaded");
  }, []);
  const syncServerTrash = useCallback((reqCwd: string, signal?: AbortSignal) => {
    const reqId = beginServerTrashFetch();
    setServerTrashStatus("loading");
    fetchDarkroomTrash(reqCwd, signal)
      .then((res) => {
        if (signal?.aborted || serverTrashSeqRef.current !== reqId || currentCwdRef.current !== reqCwd) return;
        applyServerTrashList(res, reqCwd, reqId);
      })
      .catch(() => {
        if (signal?.aborted || serverTrashSeqRef.current !== reqId || currentCwdRef.current !== reqCwd) return;
        setServerTrashStatus("error");
      });
  }, [applyServerTrashList, beginServerTrashFetch]);
  currentCwdRef.current = cwd;
  useEffect(() => {
    serverTrashSeqRef.current += 1;
    setTrashCount(null);
    setTrashedEntries(new Map());
    setServerTrashByKey(new Map());
    setApplyJobs(new Map());
    if (!cwd || !canSend || DEMO) {
      setServerTrashStatus(!canSend || DEMO ? "unavailable" : "idle");
      return;
    }
    const ac = new AbortController();
    syncServerTrash(cwd, ac.signal);
    return () => ac.abort();
  }, [cwd, canSend, syncServerTrash]);
  useEffect(() => {
    if (!activeRedos.length) return;
    const { waiting, arrived } = resolveActiveRedos(activeRedos, assets, redoSubjects);
    if (!arrived.length) return;
    setActiveRedos(waiting);

    const openArrived = subject
      ? arrived.filter(({ redo }) => subject.keys.includes(redo.parentTake))
      : [];
    const openKeys = openArrived.map(({ take }) => assetKey(take));
    const openExact = openArrived.filter((item) => item.exact);
    const allExact = arrived.filter((item) => item.exact);

    if (openKeys.length && subject) {
      addHighlightedKeys(openKeys);
      setSubject((current) => {
        if (!current) return current;
        let nextKeys = current.keys;
        for (const item of openArrived) {
          if (current.keys.includes(item.redo.parentTake) || nextKeys.includes(item.redo.parentTake)) {
            nextKeys = mergeArrivedTakeKeys(nextKeys, assetKey(item.take));
          }
        }
        return nextKeys === current.keys ? current : { ...current, keys: nextKeys };
      });
      const count = new Set(openKeys).size;
      if (editOpen) {
        setFeedback({ message: count === 1 ? "New take arrived. Open it when ready." : `${count} new takes arrived. Open them when ready.` });
      } else if (openExact.length) {
        const latestKey = assetKey(openExact[openExact.length - 1].take);
        clearTakeControls();
        setSelection({ key: latestKey, viewport: undefined });
        setFeedback({ message: count === 1 ? "New take arrived." : `${count} new takes arrived.` });
      } else {
        setFeedback({ message: count === 1 ? "New take arrived." : `${count} new takes arrived.` });
      }
      const otherExact = allExact.filter((item) => !openExact.includes(item));
      if (otherExact.length) addHighlightedKeys(otherExact.map(({ take }) => assetKey(take)));
      return;
    }

    if (allExact.length) {
      const latest = allExact[allExact.length - 1];
      addHighlightedKeys(allExact.map(({ take }) => assetKey(take)));
      setFeedback({
        message: allExact.length === 1
          ? `New take arrived for ${latest.redo.subjectTitle}.`
          : `${allExact.length} new takes arrived.`,
      });
    }
  }, [activeRedos, assets, redoSubjects, subject, editOpen, addHighlightedKeys]);
  useEffect(() => {
    if (editOpen && stageTriageRef.current) {
      stageTriageRef.current.scrollLeft = 0;
      if (stageTriageRef.current.parentElement) stageTriageRef.current.parentElement.scrollLeft = 0;
    }
  }, [editOpen]);
  const refreshRedoRef = useRef(refreshArt);
  useEffect(() => { refreshRedoRef.current = refreshArt; });
  const pollingRedos = activeRedos.length > 0 && Boolean(index && generatedIndex) && !error;
  useEffect(() => {
    if (!pollingRedos) return;
    const look = () => {
      if (document.visibilityState === "hidden") return;
      void refreshRedoRef.current().catch(() => { /* Retry on the next interval or focus event. */ });
    };
    const timer = window.setInterval(look, REDO_POLL_MS);
    window.addEventListener("focus", look);
    document.addEventListener("visibilitychange", look);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", look);
      document.removeEventListener("visibilitychange", look);
    };
  }, [pollingRedos]);
  useEffect(() => {
    if (chosenTab || !index || !generatedIndex) return;
    const statuses = new Set(visual.map((asset) => assetStatus(asset, verdicts)));
    setTab(statuses.has("Needs Review") || !statuses.has("Good") ? "Needs Review" : "Good");
  }, [chosenTab, index, generatedIndex, visual, verdicts]);
  const assetsByKey = useMemo(() => new Map(visual.map((item) => [assetKey(item), item])), [visual]);
  const trashedStageRecord = selected ? trashedEntries.get(selected) : undefined;
  const liveAsset = selected ? assetsByKey.get(selected) : undefined;
  const asset = liveAsset ?? trashedStageRecord?.asset;
  const activeAssetKey = asset ? assetKey(asset) : "";
  const serverTrashEntry = activeAssetKey ? serverTrashByKey.get(activeAssetKey) : undefined;
  const isServerTrashShadowedByLive = Boolean(
    liveAsset && !liveAsset.manifest?.pruned && serverTrashEntry?.liveExists === true,
  );
  const isStageAssetTrashed = Boolean(
    asset && (
      asset.manifest?.pruned
      || trashedEntries.has(activeAssetKey)
      || (serverTrashEntry && !isServerTrashShadowedByLive)
    ),
  );
  const takes = useMemo(() => (subject?.keys ?? []).flatMap((key) => {
    const item = assetsByKey.get(key) ?? trashedEntries.get(key)?.asset;
    return item ? [item] : [];
  }), [subject, assetsByKey, trashedEntries]);
  const labels = useMemo(() => takeLabels(takes), [takes]);
  const pruneOthers = otherPrunableTakes(takes, selected);
  const pruneBytes = pruneOthers.reduce((sum, item) => sum + (item.manifest?.size ?? 0), 0);
  const clearTakeControls = () => { setTweak(""); setFeedback(undefined); setImage(undefined); setTool("Pan"); setEditOpen(false); setEditState(undefined); setUseDetailsOpen(false); };
  const returnToBoard = () => {
    const pendingRedo = returnToSortAfterRedo.current;
    returnToSortAfterRedo.current = null;
    if (selected) clearHighlightedKey(selected);
    setSelection(undefined);
    setSubject(undefined);
    clearTakeControls();
    if (pendingRedo) {
      setSortOpen(true);
      if (pendingRedo.advance) {
        setSortCursor((c) => c + 1);
      }
    } else if (browseScrollRef.current) {
      requestAnimationFrame(() => {
        if (browseScrollRef.current) browseScrollRef.current.scrollTop = browseScrollPos.current;
      });
    }
  };
  const selectTake = (index: number) => {
    if (pending?.action === "prune") return;
    const next = switchTake(takes, index, liveViewport.current);
    if (!next) return;
    if (selected) clearHighlightedKey(selected);
    clearHighlightedKey(next.key);
    if (next.key === selected) return;
    clearTakeControls();
    setSelection(next);
  };
  const openSubject = (card: Pick<SubjectCard, "title" | "takes">, item: MediaAsset) => {
    if (pending?.action === "prune") return;
    const key = assetKey(item);
    clearHighlightedKey(key);
    captureViewport(undefined);
    clearTakeControls();
    setSubject({ title: card.title, keys: card.takes.map(assetKey) });
    setSelection({ key });
  };
  const sortDeduped = useMemo(() => dedupeAssets(boardAssets, verdicts), [boardAssets, verdicts]);
  const sortEntries = useMemo(
    () => filterSortEntries(sortDeduped, verdicts, { filter: browseFilter, search: browseSearch, folder: browseFolder }),
    [sortDeduped, verdicts, browseFilter, browseSearch, browseFolder],
  );
  useEffect(() => {
    if (initialFilterPicked.current || !index || !generatedIndex) return;
    initialFilterPicked.current = true;
    setBrowseFilter(pickDefaultSortFilter(countByFilter(sortDeduped, verdicts), sortDeduped.length));
  }, [index, generatedIndex, sortDeduped, verdicts]);
  const lastUndo = undoStack[undoStack.length - 1];
  const pendingUndoKey = useRef<string | null>(null);
  useEffect(() => {
    const key = pendingUndoKey.current;
    if (!key || !sortOpen) return;
    const idx = sortEntries.findIndex((entry) => entry.key === key);
    if (idx >= 0) {
      pendingUndoKey.current = null;
      setSortCursor(idx);
    }
  }, [sortEntries, sortOpen]);
  const applyVerdictBatch = async (
    entries: readonly DedupedAsset[],
    verdict: VerdictValue,
    label: string,
    stayCursor = false,
  ): Promise<{ ok: boolean; succeededCount: number; failedCount: number }> => {
    if (!canSend || !cwd || sortBusyRef.current || !entries.length || DEMO) {
      return { ok: false, succeededCount: 0, failedCount: 0 };
    }
    const skippedFailures: BatchFailure[] = [];
    const seenSkipped = new Set<string>();
    for (const entry of entries) {
      for (const copy of entry.copies) {
        const reason = unsortableReason(copy);
        if (!reason) continue;
        const key = assetKey(copy);
        if (seenSkipped.has(key)) continue;
        seenSkipped.add(key);
        skippedFailures.push({
          source: copy.manifest?.source ?? "project",
          path: copy.path,
          error: reason,
        });
      }
    }
    const undo = buildUndoEntry(label, entries, verdicts, verdict);
    if (!undo.items.length) {
      if (skippedFailures.length) {
        setSortNotice("");
        setSortError(formatBatchFailures(skippedFailures, 0));
      }
      return { ok: false, succeededCount: 0, failedCount: skippedFailures.length };
    }
    sortBusyRef.current = true;
    setSortBusy(true);
    setSortError("");
    setSortNotice("");
    // Optimistically update only writable copies so read-only/pruned items never appear changed.
    setChanges((current) => {
      const next = new Map(current);
      for (const item of undo.items) {
        const key = assetKey(item.asset);
        next.set(key, { ...next.get(key), verdict });
      }
      return next;
    });
    try {
      const result = await mutateBoardStatusBatch(cwd, undo.items.map((item) => ({ asset: item.asset, verdict })));
      const allFailed = [...skippedFailures, ...result.failed];
      const failedKeys = new Set(result.failed.map((f) => `${f.source}:${f.path}`));
      const succeededItems = failedKeys.size
        ? undo.items.filter((item) => !failedKeys.has(assetKey(item.asset)))
        : undo.items;
      if (failedKeys.size) {
        // Revert only the failed writable items; already-saved items stay applied.
        setChanges((current) => {
          const next = new Map(current);
          for (const item of undo.items) {
            const key = assetKey(item.asset);
            if (failedKeys.has(key)) next.set(key, { ...next.get(key), verdict: item.before });
          }
          return next;
        });
      }
      if (allFailed.length) {
        setSortError(formatBatchFailures(allFailed, succeededItems.length));
      }
      if (succeededItems.length) {
        setUndoStack((stack) => {
          const next = pushUndo(stack, { ...undo, items: succeededItems });
          undoStackRef.current = next;
          return next;
        });
        if (!allFailed.length) setSortNotice(label.startsWith("Redo:") ? `Marked ${label}.` : `${label}: ${entries.length}.`);
        if (sortOpen && stayCursor) {
          if (browseFilter === "all") {
            setSortCursor((c) => clampSortCursor(c + 1, sortEntries.length));
          } else {
            setSortCursor((c) => clampSortCursor(c, Math.max(1, sortEntries.length - 1)));
          }
        }
      }
      return {
        ok: allFailed.length === 0 && succeededItems.length > 0,
        succeededCount: succeededItems.length,
        failedCount: allFailed.length,
      };
    } catch (err) {
      // Revert optimistic changes if an unexpected error occurred.
      setChanges((current) => {
        const next = new Map(current);
        for (const item of undo.items) {
          const key = assetKey(item.asset);
          next.set(key, { ...next.get(key), verdict: item.before });
        }
        return next;
      });
      setSortError(err instanceof Error ? err.message : "Could not save that change.");
      return { ok: false, succeededCount: 0, failedCount: undo.items.length + skippedFailures.length };
    } finally {
      sortBusyRef.current = false;
      setSortBusy(false);
    }
  };
  const undoLastSortAction = async (): Promise<{ ok: boolean; succeededCount: number; failedCount: number }> => {
    if (!canSend || !cwd || sortBusyRef.current || DEMO) {
      return { ok: false, succeededCount: 0, failedCount: 0 };
    }
    const { entry, rest } = popUndo(undoStackRef.current);
    if (!entry) return { ok: false, succeededCount: 0, failedCount: 0 };
    sortBusyRef.current = true;
    setSortBusy(true);
    setSortError("");
    setSortNotice("");
    setChanges((current) => {
      const next = new Map(current);
      for (const item of entry.items) {
        const key = assetKey(item.asset);
        next.set(key, { ...next.get(key), verdict: item.before });
      }
      return next;
    });
    try {
      const result = await mutateBoardStatusBatch(cwd, entry.items.map((item) => ({ asset: item.asset, verdict: item.before as VerdictValue })));
      const failedKeys = new Set(result.failed.map((f) => `${f.source}:${f.path}`));
      const failedItems = failedKeys.size
        ? entry.items.filter((item) => failedKeys.has(assetKey(item.asset)))
        : [];
      const succeededItems = failedKeys.size
        ? entry.items.filter((item) => !failedKeys.has(assetKey(item.asset)))
        : entry.items;
      if (failedItems.length) {
        setChanges((current) => {
          const next = new Map(current);
          for (const item of failedItems) {
            const key = assetKey(item.asset);
            next.set(key, { ...next.get(key), verdict: item.after });
          }
          return next;
        });
        // Keep failed items on the undo stack so the owner can retry undoing them.
        const nextStack = [...rest, { ...entry, items: failedItems }];
        undoStackRef.current = nextStack;
        setUndoStack(nextStack);
        setSortError(formatBatchFailures(result.failed, succeededItems.length));
      } else {
        undoStackRef.current = rest;
        setUndoStack(rest);
        setSortNotice(`Undid ${entry.label.toLowerCase()}.`);
      }
      if (sortOpen && succeededItems[0]) {
        const key = assetKey(succeededItems[0].asset);
        setSortKeyAnchor(key);
        pendingUndoKey.current = key;
      }
      return {
        ok: failedItems.length === 0 && succeededItems.length > 0,
        succeededCount: succeededItems.length,
        failedCount: failedItems.length,
      };
    } catch (err) {
      setChanges((current) => {
        const next = new Map(current);
        for (const item of entry.items) {
          const key = assetKey(item.asset);
          next.set(key, { ...next.get(key), verdict: item.after });
        }
        return next;
      });
      setSortError(err instanceof Error ? err.message : "Could not undo that change.");
      return { ok: false, succeededCount: 0, failedCount: entry.items.length };
    } finally {
      sortBusyRef.current = false;
      setSortBusy(false);
    }
  };
  const startSort = (list: readonly DedupedAsset[], startIndex: number) => {
    browseScrollPos.current = browseScrollRef.current?.scrollTop ?? 0;
    const chosen = list[startIndex];
    setSortKeyAnchor(chosen?.key);
    const idx = chosen ? sortEntries.findIndex((e) => e.key === chosen.key) : startIndex;
    setSortCursor(idx >= 0 ? idx : clampSortCursor(startIndex, sortEntries.length));
    setSortOpen(true);
  };
  const closeSort = () => {
    const currentEntry = sortEntries[clampSortCursor(sortCursor, sortEntries.length)];
    if (currentEntry) setSortKeyAnchor(currentEntry.key);
    setSortOpen(false);
    requestAnimationFrame(() => {
      if (browseScrollRef.current) browseScrollRef.current.scrollTop = browseScrollPos.current;
    });
  };
  const openRedoFromSort = (entry: DedupedAsset) => {
    returnToSortAfterRedo.current = { advance: true, fromKey: entry.key, entry };
    setSortOpen(false);
    openSubject({ title: entry.asset.name, takes: entry.copies }, entry.asset);
  };
  const stageOpen = Boolean(asset);
  useEffect(() => {
    if (!highlightedTakeKeys.size) return;
    const raf = window.requestAnimationFrame(() => {
      const selector = stageOpen
        ? '.dr-take-strip [data-new-take="true"]'
        : '.dr-mock-take[data-new-take="true"], .dr-mock-tile-wrap[data-new-take="true"], .dr-board-card[data-new-take="true"]';
      const target = document.querySelector<HTMLElement>(selector);
      target?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    });
    return () => window.cancelAnimationFrame(raf);
  }, [highlightedTakeKeys, stageOpen, mockSkin]);
  useLayoutEffect(() => {
    if (stageOpen) stageHeading.current?.focus();
  }, [stageOpen, subject]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.altKey || e.metaKey || e.ctrlKey
        || document.querySelector(".modal-back, [role='dialog'], :popover-open")) return;
      if (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]")) return;
      if (e.key === "Escape") {
        if (e.target instanceof Element && e.target.matches("[data-confirm-delete]")) return;
        if (!selected && inMockFrame) return; // Nothing to close here, so leave Esc to the rest of the page.
        e.preventDefault();
        if (selected) {
          if (pending?.action !== "prune") returnToBoard();
        } else onClose();
        return;
      }
      if (!selected) return;
      const index = takes.findIndex((item) => assetKey(item) === selected);
      const step = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
      const next = /^[1-9]$/.test(e.key) ? Number(e.key) - 1 : step ? index + step : -1;
      if (next < 0 || next >= takes.length) return;
      e.preventDefault();
      selectTake(next);
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  });
  const startApplyJob = useCallback((source: string, assetPath: string, targetPath: string) => {
    if (!cwd || !canSend || DEMO) return;
    const key = `${cwd}\0${source}\0${assetPath}`;
    if (applyInFlightRef.current.has(key)) return;
    applyInFlightRef.current.add(key);
    const reqCwd = cwd;
    setApplyJobs((current) => {
      const next = new Map(current);
      next.set(key, { key, targetPath, status: "saving" });
      return next;
    });
    applyDarkroomToBranch(reqCwd, source, assetPath, targetPath)
      .then((res) => {
        if (currentCwdRef.current !== reqCwd) return;
        setApplyJobs((current) => {
          const next = new Map(current);
          next.set(key, { key, targetPath, status: "done", result: res });
          return next;
        });
        const savedName = assetPath.split("/").pop() || assetPath;
        setFeedback({ message: `${savedName}: Saved to a side copy.`, title: res.branch });
        void refreshArt().catch(() => { /* Keep branch result visible. */ });
      })
      .catch((err) => {
        if (currentCwdRef.current !== reqCwd) return;
        const message = err instanceof DarkroomApiError
          ? (err.message || "Could not save this picture to a branch. Try again.")
          : err instanceof Error && err.message && !isRawSystemError(err.message) && !isTechnicalErrorMessage(err.message)
            ? err.message
            : "Could not save this picture to a branch. Try again.";
        const rawError = err instanceof DarkroomApiError && err.code && err.code !== err.message
          ? err.code
          : err instanceof Error && err.message !== message ? err.message : undefined;
        setApplyJobs((current) => {
          const next = new Map(current);
          next.set(key, { key, targetPath, status: "error", error: message, rawError });
          return next;
        });
      })
      .finally(() => {
        applyInFlightRef.current.delete(key);
      });
  }, [cwd, canSend]);
  const applyChange = (items: BoardAsset[], change: BoardChange) => setChanges((current) => {
    const next = new Map(current);
    for (const item of items) {
      const key = assetKey(item);
      next.set(key, { ...next.get(key), ...change });
    }
    return next;
  });
  const mutateStage = async (action: BoardAction, items: BoardAsset[]) => {
    if (!canSend || !cwd || pending || DEMO) return;
    const release = mockSkin && action === "status" ? takesToRelease({ takes }, items[0], verdicts) : [];
    setPending({ action, key: assetKey(items[0]) });
    setFeedback(undefined);
    try {
      const { change, result } = await mutateBoardAssets(cwd, action, items);
      applyChange(items, change);
      for (const other of release) applyChange([other], (await mutateBoardAssets(cwd, "status", [other], "NEEDS_REVIEW")).change);
      const message = action === "prune" ? "Moved " + formatFileSize(result.trashedBytes) + " to trash."
        : action === "status" ? (mockSkin ? "Keeping this take." : "Marked Good.") : change.pinned ? "Pinned." : "Unpinned.";
      if (action === "prune") {
        setTrashCount((current) => current === null ? items.length : current + items.length);
        syncServerTrash(cwd);
      }
      setFeedback({ message });
    } catch (error) {
      setFeedback({ message: error instanceof Error ? error.message : "Could not update this asset.", error: true });
    } finally {
      setPending(undefined);
    }
  };
  const sendNewTake = async () => {
    if (!canSend || !asset || !subject || !stageAgent || sendingTake || DEMO) return;
    setSendingTake(true);
    setFeedback(undefined);
    try {
      const target = nextRedoReturnTarget(asset, allAssetPaths);
      await sendMessage(stageAgent.id, assembleNewTakeBrief(subject.title, asset, tweak, 1, target));
      registerRedo({
        subjectId: "",
        subjectTitle: subject.title,
        parentTake: target.parentTake,
        returnPath: target.returnPath,
        knownKeys: [...new Set([...takes.map(assetKey), assetKey(asset)])],
      });
      setTweak("");
      setFeedback({ message: "New take requested from " + (stageAgent.title || stageAgent.id) + "." });
      const pendingRedo = returnToSortAfterRedo.current;
      if (pendingRedo && pendingRedo.entry.asset.manifest?.source !== "repo-scratch" && !pendingRedo.entry.asset.manifest?.pruned) {
        void applyVerdictBatch([pendingRedo.entry], "REDO", "Redo");
      }
    } catch (error) {
      setFeedback({ message: error instanceof Error ? error.message : "Could not send the brief.", error: true });
    } finally {
      setSendingTake(false);
    }
  };
  const { annotations, selectedId } = annotationsByPath.get(selected) ?? emptyAnnotations;
  const updateAnnotations = (update: (state: AssetAnnotations) => AssetAnnotations) => {
    setAnnotationsByPath((current) => new Map(current).set(selected, update(current.get(selected) ?? emptyAnnotations)));
  };
  const selectAnnotation = (id: string) => updateAnnotations((state) => ({ ...state, selectedId: id }));
  const addAnnotation = (geometry: AnnotationGeometry) => {
    setFeedback(undefined);
    updateAnnotations((state) => {
      const id = String(state.nextNumber);
      return {
        annotations: [...state.annotations, { ...geometry, id, number: state.nextNumber, note: "" }],
        selectedId: id,
        nextNumber: state.nextNumber + 1,
      };
    });
  };
  const buildExport = image && asset?.kind === "image"
    ? () => buildDarkroomExportPayload(image, asset.path, annotations, asset.manifest)
    : undefined;
  const stageRedoTarget = asset && asset.kind === "image" ? nextRedoReturnTarget(asset, allAssetPaths) : undefined;
  const stageRedo: RedoDispatch | undefined = stageRedoTarget
    ? {
        returnTarget: stageRedoTarget,
        onSent: (target) => registerRedo({
          subjectId: "",
          subjectTitle: subject?.title ?? asset?.name ?? "",
          parentTake: target.parentTake,
          returnPath: target.returnPath,
          knownKeys: [...new Set([...takes.map(assetKey), ...(asset ? [assetKey(asset)] : [])])],
        }),
      }
    : undefined;
  const footer = inspector?.(asset, annotations.length, dispatchControls, buildExport, stageRedo);
  const stageWaitingRedo = Boolean(subject && activeRedos.some((redo) => redo.parentTake === selected || subject.keys.includes(redo.parentTake)));
  const sendFixes = () => {
    if (!annotations.length) {
      setTool("Box");
      setFeedback({ message: "Drag a box on the image to mark a fix." });
      return;
    }
    if (dispatchControls.current?.sendFixes()) {
      setFeedback(undefined);
      const pendingRedo = returnToSortAfterRedo.current;
      if (pendingRedo && pendingRedo.entry.asset.manifest?.source !== "repo-scratch" && !pendingRedo.entry.asset.manifest?.pruned) {
        void applyVerdictBatch([pendingRedo.entry], "REDO", "Redo");
      }
    }
    else setFeedback({ message: artAgent ? "Choose an Art Agent under Send to." : "No painter is here. Check who gets it under Send to, then press the Send button below it." });
  };
  const needsButton = needsYou > 0 && onNeedsYou && (
    <button type="button" className="dr-needs" onClick={onNeedsYou}
      title="Leave Darkroom and open the top Needs-you item (Ctrl+J)">
      {needsYou} need{needsYou === 1 ? "s" : ""} you
    </button>
  );
  const handleToggleEdit = () => {
    if (editOpen) {
      setEditOpen(false);
      setEditState(undefined);
      return;
    }
    if (!image || asset?.kind !== "image" || asset.manifest?.pruned) return;
    setTool("Pan");
    setFeedback(undefined);
    setEditState(createInitialEditState({ width: image.naturalWidth, height: image.naturalHeight }));
    setEditOpen(true);
  };
  const handleEditSaved = async (newTakes: EditTakeResponse[], summary: string) => {
    setEditOpen(false);
    setEditState(undefined);
    if (!newTakes.length) return;
    const mappedAssets = newTakes.map(mapServerTakeToAsset);
    const newKeys = mappedAssets.map(assetKey);
    const firstKey = newKeys[0];
    setGeneratedIndex((current) => {
      if (!current) return current;
      const existing = new Set(current.items.map((item) => `${item.source}:${item.path}`));
      const added = mappedAssets.flatMap((m) => m.manifest && !existing.has(`${m.manifest.source}:${m.manifest.path}`) ? [m.manifest] : []);
      if (!added.length) return current;
      return {
        ...current,
        items: [...current.items, ...added],
        counts: { ...current.counts, generated: current.counts.generated + added.length },
        total: (current.total ?? current.items.length) + added.length,
      };
    });
    setSubject((current) => {
      if (!current) return current;
      const merged = [...current.keys];
      for (const k of newKeys) {
        if (!merged.includes(k)) merged.push(k);
      }
      return { ...current, keys: merged };
    });
    clearTakeControls();
    setSelection({ key: firstKey, viewport: undefined });
    setFeedback({ message: summary });
    try {
      await refreshArt();
    } catch {
      // Keep the newly created take visible and selected even if background refresh fails.
    }
  };
  const activeEdit = editOpen && editState && image && asset?.kind === "image" && !isStageAssetTrashed
    ? editState
    : undefined;
  const cutoutPreviewActive = Boolean(activeEdit && activeEdit.mode === "cutout" && activeEdit.previewCutout);
  const visualProjectAssets = useMemo(() => partitionDarkroomAudio(projectAssets).visual, [projectAssets]);

  return (
    <main className={mockSkin ? "dr-root dr-mock-root" : "dr-root"} data-owns-escape={(stageOpen || sortOpen) && inMockFrame ? "" : undefined}>
      {!stageOpen && !sortOpen && !inMockFrame && (mockSkin
        ? <header className="dr-header mock-ramp dr-mock-ramp">
            <h1 className="mock-px">Darkroom: {name}</h1>
            <button type="button" className="mock-t dr-mock-back" aria-label="Back" onClick={() => onClose()}>← Back</button>
            <ProjectTabs projectId={projectId} name={name} active="darkroom" storybookPresent={storybookPresent} />
            {needsButton}
            <span className="mock-win-btns" aria-hidden="true">
              <span className="mock-win-btn-min" />
              <span className="mock-win-btn-max" />
              <span className="mock-win-btn-close" />
            </span>
          </header>
        : <header className="dr-header">
            <button type="button" aria-label="Back" onClick={() => onClose()}>← Back</button>
            <h1>{name}</h1>
            <ProjectTabs projectId={projectId} name={name} active="darkroom" storybookPresent={storybookPresent} />
            {needsButton}
          </header>)}
      <ArtBoard projectId={projectId} projectName={name} cwd={cwd} assets={boardAssets} verdicts={verdicts} tab={tab} onTab={setTab}
        hidden={stageOpen || sortOpen} onOpen={openSubject} planned={planned} artAgent={artAgent} batchAgent={batchAgent} deleteAgent={deleteAgent ?? batchAgent} painters={painters} onRefresh={refreshArt} mockSkin={mockSkin}
        loading={!index || !generatedIndex || (cleanupOpen && !noise)}
        truncated={index?.truncated || generatedIndex?.truncated || (cleanupOpen && (noise?.project.truncated || noise?.generated.truncated))}
        skippedFolders={generatedIndex?.skippedFolders}
        filesTruncated={index?.truncated}
        error={error || generatedError || (cleanupOpen && noiseError) || ((tab === "Missing" || mockSkin) && slotError) || ""}
        retry={error ? () => { setError(""); setLoadAttempt(loadAttempt + 1); }
          : generatedError ? () => { setGeneratedError(""); setGeneratedLoadAttempt(generatedLoadAttempt + 1); }
          : cleanupOpen && noiseError ? () => { setNoiseError(""); setNoiseAttempt(noiseAttempt + 1); } : undefined}
        onChange={applyChange}
        browseFilter={browseFilter}
        onBrowseFilter={setBrowseFilter}
        browseSearch={browseSearch}
        onBrowseSearch={setBrowseSearch}
        browseFolder={browseFolder}
        onBrowseFolder={setBrowseFolder}
        sortBusy={sortBusy}
        sortNotice={sortNotice}
        sortError={sortError}
        lastUndo={lastUndo}
        onBatchKeep={(entries) => void applyVerdictBatch(entries, "PASS", "Kept")}
        onBatchRemove={(entries) => void applyVerdictBatch(entries, "REMOVED", "Hidden")}
        onBatchRestore={(entries) => void applyVerdictBatch(entries, "NEEDS_REVIEW", "Restored")}
        onBatchRedo={async (entries, note) => {
          await applyVerdictBatch(entries, "REDO", note ? `Redo (${note})` : "Redo");
        }}
        onUndo={() => void undoLastSortAction()}
        onStartSort={startSort}
        activeBrowseKey={sortKeyAnchor}
        browseScrollRef={browseScrollRef}
        initialModePicked={initialModePicked}
        activeRedos={activeRedos}
        highlightedTakeKeys={highlightedTakeKeys}
        allAssetPaths={allAssetPaths}
        onRedoSent={registerRedo}
        onOpenTake={clearHighlightedKey}
        trashCount={trashCount}
        onOpenTrash={() => setTrashOpen(true)}
        onTrashChanged={() => { if (cwd) syncServerTrash(cwd); }} />
      {sortOpen && !stageOpen && cwd && (
        <DarkroomSortMode
          cwd={cwd}
          entries={sortEntries}
          cursor={sortCursor}
          onCursor={setSortCursor}
          verdicts={verdicts}
          filterLabel={SORT_FILTER_OPTIONS.find((opt) => opt.id === browseFilter)?.label ?? "To review"}
          busy={sortBusy}
          canSend={canSend}
          error={sortError}
          notice={sortNotice}
          lastUndo={lastUndo}
          onKeep={(entry) => applyVerdictBatch([entry], "PASS", "Kept", true)}
          onRemove={(entry) => applyVerdictBatch([entry], "REMOVED", "Hidden", true)}
          onRestore={(entry) => applyVerdictBatch([entry], "NEEDS_REVIEW", "Restored", true)}
          onRedoNote={(entry, note) => applyVerdictBatch([entry], "REDO", note ? `Redo: ${note}` : "Redo", true)}
          onAnnotate={openRedoFromSort}
          onUndo={() => undoLastSortAction()}
          onClose={closeSort}
        />
      )}
      {asset && index && subject && <>
        <header className="dr-stage-header">
          <div className="dr-stage-navigation">
            <button ref={stageHeading} type="button" disabled={pending?.action === "prune"} onClick={returnToBoard}>← Board</button>
            <h1>{mockSkin ? pieceName(subject.title) : subject.title}</h1>
            <div className="dr-take-strip" role="group" aria-label="Takes">
              {takes.map((take, i) => {
                const key = assetKey(take);
                const verdict = pending?.action === "status" && pending.key === key ? "PASS" : takeVerdict(take, verdicts);
                const isNew = highlightedTakeKeys.has(key);
                return <button key={key} type="button" aria-pressed={selected === key} aria-description={verdictWords(verdict)}
                  data-new-take={isNew ? "true" : undefined}
                  disabled={pending?.action === "prune"} aria-keyshortcuts={i < 9 ? String(i + 1) : undefined}
                  title={take.path + " · " + verdictWords(verdict)} onClick={() => selectTake(i)}>
                  {i < 9 && <kbd>{i + 1}</kbd>}
                  {formatTakeChipLabel(labels[i], i)}
                  {isNew && <span className="dr-new-take-pill">New</span>}
                  <span className="dr-take-dot" aria-hidden="true" data-verdict={verdict} />
                </button>;
              })}
              {stageWaitingRedo && <span className="dr-waiting-badge" role="status">Waiting for new take…</span>}
            </div>
            {needsButton}
          </div>
          <div className="dr-stage-triage" role="group" aria-label="Take triage">
            <div ref={stageTriageRef} className="dr-toolbar dr-stage-triage-actions">
              {!isStageAssetTrashed && asset.manifest?.source !== "repo-scratch" &&
                <button type="button" disabled={!canSend || !!pending || DEMO}
                  onClick={() => void mutateStage("status", [asset])}>{mockSkin ? "✓ Keep this take" : "✓ Good"}</button>}
              {!isStageAssetTrashed && asset.manifest?.source === "generated" &&
                <button type="button" disabled={!canSend || !!pending || DEMO} aria-pressed={!!asset.manifest.pinned}
                  onClick={() => void mutateStage("pin", [asset])}>★ Pin</button>}
              <button type="button" disabled={!canSend || !footer || DEMO} title={!canSend ? SEND_BLOCKED : undefined} onClick={sendFixes}>✎ Send Fixes</button>
              {asset.kind === "image" && !isStageAssetTrashed && (
                <button type="button" aria-pressed={Boolean(activeEdit)} disabled={!image || DEMO}
                  data-testid="dr-fix-picture-btn" onClick={handleToggleEdit}>✂ Fix picture</button>
              )}
              <form className="dr-take-reroll" onSubmit={(e) => { e.preventDefault(); void sendNewTake(); }}>
                <button type="submit" disabled={!canSend || !stageAgent || sendingTake || DEMO}
                  title={!canSend ? SEND_BLOCKED : !stageAgent ? "Nobody is working in this project to ask" : undefined}>↻ New Take</button>
                <input aria-label="Optional take tweak" placeholder="Optional tweak…" value={tweak} maxLength={500}
                  disabled={!canSend || !stageAgent || sendingTake || DEMO} onChange={(e) => setTweak(e.target.value)} />
              </form>
              {!!pruneOthers.length && <DeleteButton key={JSON.stringify([selected, ...pruneOthers.map(assetKey)])}
                disabled={!canSend || !!pending || DEMO} onDelete={() => void mutateStage("prune", pruneOthers)}
                label={`Delete Other ${pruneOthers.length} ${pruneOthers.length === 1 ? "Take" : "Takes"} (${formatFileSize(pruneBytes)})`} />}
            </div>
            {feedback && <span className="dr-stage-feedback" role={feedback.error ? "alert" : "status"} title={feedback.title}>{feedback.message}</span>}
          </div>
        </header>
        {activeEdit && image && cwd && (
          <DarkroomEditToolbar
            cwd={cwd}
            asset={asset}
            image={{ width: image.naturalWidth, height: image.naturalHeight }}
            imageEl={image}
            state={activeEdit}
            canSend={canSend && !DEMO}
            onChange={(update) => setEditState((cur) => cur ? update(cur) : cur)}
            onSaved={(newTakes, summary) => void handleEditSaved(newTakes, summary)}
            onClose={() => { setEditOpen(false); setEditState(undefined); }}
          />
        )}
        <div className="dr-layout">
          <section className="dr-preview" aria-label="Media preview">
            <AssetPreview key={selected} cwd={index.cwd} asset={asset} initialViewport={selection?.viewport}
              onViewport={captureViewport} tool={tool} setTool={setTool}
              forceChecker={cutoutPreviewActive}
              hideBaseImage={cutoutPreviewActive}
              promotedAsset={resolvePromotedAsset(visualProjectAssets, index.cwd, asset.manifest?.promotedTo)}
              onPromoted={(item) => openSubject(buildSubjects(visualProjectAssets, verdicts)
                .find((card) => card.takes.some((take) => assetKey(take) === assetKey(item))) ?? { title: item.name, takes: [item] }, item)}
              annotations={annotations} selectedId={selectedId} onSelect={selectAnnotation} onAdd={addAnnotation} onImageLoad={setImage}
              overlay={activeEdit && image
                ? (imgSize, transform) => <>
                    {stageOverlay?.(asset, imgSize, transform)}
                    <DarkroomEditOverlay
                      image={imgSize}
                      imageEl={image}
                      transform={transform}
                      state={activeEdit}
                      onChange={(update) => setEditState((cur) => cur ? update(cur) : cur)}
                    />
                  </>
                : stageOverlay && ((imgSize, transform) => stageOverlay(asset, imgSize, transform))} />
          </section>
          <aside className="dr-inspector" data-use-details-open={useDetailsOpen ? "true" : undefined} data-edit-open={activeEdit ? "true" : undefined} aria-label={asset?.kind === "image" || footer != null ? "Annotations" : "Game use and trash"}>
            {cwd && (
              <DarkroomUsePanel
                cwd={cwd}
                asset={asset}
                projectAssets={projectAssets}
                canSend={canSend}
                demo={DEMO}
                trashCount={trashCount}
                trashListStatus={serverTrashStatus}
                isTrashed={isStageAssetTrashed}
                trashedEntry={isStageAssetTrashed ? (trashedEntries.get(activeAssetKey)?.entry ?? serverTrashEntry ?? null) : null}
                applyJob={applyJobs.get(`${cwd}\0${asset.manifest?.source ?? "project"}\0${asset.path}`) ?? null}
                onStartApply={startApplyJob}
                onClearApplyResult={(key) => setApplyJobs((cur) => {
                  const existing = cur.get(key);
                  if (!existing || existing.status === "saving") return cur;
                  const next = new Map(cur);
                  next.delete(key);
                  return next;
                })}
                onOpenTrash={() => setTrashOpen(true)}
                onTrashFetchStart={beginServerTrashFetch}
                onTrashListLoaded={applyServerTrashList}
                onDetailsOpenChange={setUseDetailsOpen}
                onTrashUnknown={() => {
                  if (!cwd) return;
                  syncServerTrash(cwd);
                  void refreshArt().catch(() => { /* Keep honest error visible. */ });
                  setLoadAttempt((n) => n + 1);
                }}
                onTrashMoved={(entry, trashedAsset, _msg, opts) => {
                  const key = assetKey(trashedAsset);
                  const isProjectFile = (trashedAsset.manifest?.source ?? "project") === "project";
                  setTrashedEntries((current) => {
                    const next = new Map(current);
                    next.set(key, { entry, asset: trashedAsset });
                    return next;
                  });
                  setServerTrashByKey((current) => {
                    const next = new Map(current);
                    next.set(key, entry);
                    return next;
                  });
                  if (isProjectFile) {
                    projectIndexSeqRef.current += 1;
                    const dropPath = <T extends NonNullable<typeof index>>(cur: T): T => {
                      if (!cur.files.includes(trashedAsset.path)) return cur;
                      const modifiedAt = cur.modifiedAt ? { ...cur.modifiedAt } : undefined;
                      const sizes = cur.sizes ? { ...cur.sizes } : undefined;
                      const hashes = cur.hashes ? { ...cur.hashes } : undefined;
                      if (modifiedAt) delete modifiedAt[trashedAsset.path];
                      if (sizes) delete sizes[trashedAsset.path];
                      if (hashes) delete hashes[trashedAsset.path];
                      return {
                        ...cur,
                        files: cur.files.filter((p) => p !== trashedAsset.path),
                        ...(modifiedAt ? { modifiedAt } : {}),
                        ...(sizes ? { sizes } : {}),
                        ...(hashes ? { hashes } : {}),
                      };
                    };
                    setIndex((current) => current ? dropPath(current) : current);
                    setNoise((current) => current ? { ...current, project: dropPath(current.project) } : current);
                  }
                  if (trashedAsset.manifest) applyChange([trashedAsset], { pruned: true });
                  if (!opts?.fromRefresh) {
                    setTrashCount((current) => current === null ? 1 : current + 1);
                  }
                  if (selectedRef.current === key) setFeedback(undefined);
                  void refreshArt().catch(() => { /* Keep optimistic trashed state. */ });
                }}
                onTrashRestored={(source, path, message, opts) => {
                  const key = `${source}:${path}`;
                  setTrashedEntries((current) => {
                    if (!current.has(key)) return current;
                    const next = new Map(current);
                    next.delete(key);
                    return next;
                  });
                  setServerTrashByKey((current) => {
                    if (!current.has(key)) return current;
                    const next = new Map(current);
                    next.delete(key);
                    return next;
                  });
                  setChanges((current) => {
                    if (!current.has(key)) return current;
                    const next = new Map(current);
                    next.set(key, { ...next.get(key), pruned: false });
                    return next;
                  });
                  if (!opts?.fromRefresh) {
                    setTrashCount((current) => current === null ? 0 : Math.max(0, current - 1));
                  }
                  if (selectedRef.current === key) setFeedback({ message });
                  void refreshArt().catch(() => { /* Keep restored state visible. */ });
                  setLoadAttempt((n) => n + 1);
                }}
              />
            )}
            {(asset?.kind === "image" || footer != null) && <>
              <h2>{mockSkin ? "What’s off" : "Annotations"}</h2>
              <div className="dr-annotation-list" key={selected}>
                {!annotations.length && <p>Use Box or Pin on the image {mockSkin ? "to mark what’s off." : "to add an annotation."}</p>}
                {annotations.map((annotation) => {
                  const label = annotationLabel(annotation);
                  return <article className="dr-annotation-card" key={annotation.id} data-selected={annotation.id === selectedId}>
                    <div className="dr-annotation-heading">
                      <button aria-pressed={annotation.id === selectedId} onClick={() => selectAnnotation(annotation.id)}>{label}</button>
                      <button aria-label={`Delete ${label}`} onClick={() => updateAnnotations((state) => ({
                        ...state, annotations: state.annotations.filter(({ id }) => id !== annotation.id),
                        selectedId: state.selectedId === annotation.id ? undefined : state.selectedId,
                      }))}>Delete</button>
                    </div>
                    <CropThumbnail image={image} annotation={annotation} />
                    <textarea aria-label={`Fix note for ${label}`} placeholder="Fix note…" value={annotation.note}
                      onFocus={() => selectAnnotation(annotation.id)}
                      onChange={(e) => {
                        const note = e.target.value;
                        updateAnnotations((state) => ({
                          ...state, annotations: state.annotations.map((item) => item.id === annotation.id ? { ...item, note } : item),
                        }));
                      }} />
                  </article>;
                })}
              </div>
              <footer className="dr-inspector-footer">{footer}</footer>
            </>}
          </aside>
        </div>
      </>}
      {cwd && (
        <DarkroomTrashDrawer
          open={trashOpen}
          cwd={cwd}
          canSend={canSend && !DEMO}
          onClose={() => setTrashOpen(false)}
          onCountChange={setTrashCount}
          onFetchStart={beginServerTrashFetch}
          onListLoaded={applyServerTrashList}
          onUnknownRefresh={() => {
            void refreshArt().catch(() => { /* Keep honest error visible. */ });
            setLoadAttempt((n) => n + 1);
          }}
          onEmptied={(emptied) => {
            const keySet = new Set(emptied.map((e) => `${e.source}:${e.id}`));
            setTrashedEntries((current) => {
              let changed = false;
              const next = new Map(current);
              for (const [k, v] of next) {
                if (keySet.has(`${v.entry.source}:${v.entry.id}`)) {
                  next.delete(k);
                  changed = true;
                }
              }
              return changed ? next : current;
            });
            setServerTrashByKey((current) => {
              let changed = false;
              const next = new Map(current);
              for (const [k, v] of next) {
                if (keySet.has(`${v.source}:${v.id}`)) {
                  next.delete(k);
                  changed = true;
                }
              }
              return changed ? next : current;
            });
          }}
          onChanged={(message, restored, opts) => {
            if (restored) {
              const restoredKey = `${restored.source}:${restored.path}`;
              setTrashedEntries((current) => {
                if (!current.has(restoredKey)) return current;
                const next = new Map(current);
                next.delete(restoredKey);
                return next;
              });
              setServerTrashByKey((current) => {
                if (!current.has(restoredKey)) return current;
                const next = new Map(current);
                next.delete(restoredKey);
                return next;
              });
              setChanges((current) => {
                if (!current.has(restoredKey)) return current;
                const next = new Map(current);
                next.set(restoredKey, { ...next.get(restoredKey), pruned: false });
                return next;
              });
            }
            if (stageOpen && !opts?.skipBanner) setFeedback({ message });
            void refreshArt().catch(() => { /* Keep drawer result visible. */ });
            setLoadAttempt((n) => n + 1);
          }}
        />
      )}
      {cwd && audio.length > 0 && <AudioDock key={cwd} cwd={cwd} tracks={audio} />}
    </main>
  );
}

type Targets = ReturnType<typeof resolveDarkroomTargets>;
type Agent = Targets["artAgents"][number];
const targetLabel = ({ title, labels, id }: Agent) => [labels.profile || labels.role, title || id, labels.lane].filter(Boolean).join(" · ");

function DispatchFooter({ targets, annotationCount, buildExport, returnTarget, onRedoSent, onJump, controls }: {
  targets: Targets;
  annotationCount: number;
  buildExport: BuildExport;
  returnTarget?: RedoReturnTarget;
  onRedoSent?: (target: RedoReturnTarget) => void;
  controls: Ref<DispatchControls>;
  onJump: (id: string) => void;
}) {
  const { artAgents, otherAgents, defaultTarget, hasArtAgent } = targets;
  const canSend = useCanSend();
  const [choice, setChoice] = useState<string>();
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<{ agent: Agent; omitted: number }>();
  const [error, setError] = useState("");
  const target = choice ? [...artAgents, ...otherAgents].find(a => a.id === choice) : defaultTarget;
  const sendingNow = useRef(false);
  const failedSend = useRef<{ agentId: string; text: string; images: ReturnType<typeof assembleDarkroomSendPayload>["images"]; send: () => Promise<void> }>(null);
  const send = async () => {
    if (!canSend || !target || sendingNow.current || DEMO) return;
    sendingNow.current = true;
    setChoice(target.id); // Keep retries on this recipient even if the roster changes.
    setSending(true);
    setError("");
    setSent(undefined);
    try {
      const payload = buildExport();
      const { text, images } = assembleDarkroomSendPayload(
        payload,
        returnTarget ? { returnPath: returnTarget.returnPath, parentTake: returnTarget.parentTake } : undefined,
      );
      const previous = failedSend.current;
      const sameSend = previous?.agentId === target.id && previous.text === text
        && previous.images.length === images.length
        && previous.images.every((image, i) => image.mimeType === images[i].mimeType && image.data === images[i].data);
      const sendPrepared = sameSend ? previous.send : prepareMessage(target.id, text, images);
      failedSend.current = { agentId: target.id, text, images, send: sendPrepared };
      await sendPrepared();
      failedSend.current = null;
      if (returnTarget) onRedoSent?.(returnTarget);
      setSent({ agent: target, omitted: payload.crops.length + 1 - images.length });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      sendingNow.current = false;
      setSending(false);
    }
  };
  const recipient = useRef<HTMLSelectElement>(null);
  useImperativeHandle(controls, () => ({
    sendFixes() {
      if (target && artAgents.includes(target)) {
        void send();
        return true;
      }
      recipient.current?.focus();
      return false;
    },
  }));
  const options = (agents: Agent[]) => agents.map(a => <option key={a.id} value={a.id}>{targetLabel(a)}</option>);
  return <>
    <label htmlFor="dr-recipient">Send to</label>
    <select ref={recipient} id="dr-recipient" value={target?.id ?? ""} disabled={!canSend || sending || !defaultTarget}
      onChange={e => { setChoice(e.target.value); setError(""); setSent(undefined); }}>
      {!target && <option value="" disabled>{defaultTarget ? "Choose another agent" : "No live agents"}</option>}
      {hasArtAgent && <optgroup label="Art Agents">{options(artAgents)}</optgroup>}
      {!!otherAgents.length && <optgroup label="Other Squad agents">{options(otherAgents)}</optgroup>}
    </select>
    {DEMO ? <span>Sending is unavailable in demo mode.</span>
      : !canSend ? <span>{SEND_BLOCKED}.</span>
      : !defaultTarget ? <span>No live agents in this Squad. Spawn an Art Painter to send annotations.</span>
      : !hasArtAgent && <span>No Art Agent is live in this Squad. Choose another agent or spawn an Art Painter.</span>}
    <button className="dr-send" disabled={!canSend || !target || sending || DEMO} title={!canSend ? SEND_BLOCKED : undefined} onClick={send}>
      {sending ? "Sending…" : annotationCount === 0 ? "Send image"
        : target && artAgents.includes(target) ? "Send to Art Agent" : `Send with ${annotationCount} ${annotationCount === 1 ? "note" : "notes"}`}
    </button>
    {error && <span role="alert">Send failed. {error}</span>}
    {sent && <>
      <span role="status">Sent to {sent.agent.title || sent.agent.id}.{sent.omitted > 0 && ` Omitted ${sent.omitted} ${sent.omitted === 1 ? "crop" : "crops"} to fit the attachment limit.`}</span>
      <button onClick={() => onJump(sent.agent.id)}>Jump to agent</button>
    </>}
  </>;
}

export function DarkroomHost({ project, needsYou, onNeedsYou, onJump }: {
  project?: TeamView;
  needsYou?: number;
  onNeedsYou?: () => void;
  onJump: (id: string) => void;
}) {
  const target = useDarkroomTarget();
  const selectedAgentId = useSelectedId();
  if (!target) return null;
  const targets = resolveDarkroomTargets(
    project?.members.map(({ agent, team }) => ({ ...agent, teamId: team.id })) ?? [],
    { projectId: target.projectId, selectedAgentId },
  );
  return <DarkroomView key={target.projectId} projectId={target.projectId} name={project?.team.name ?? target.name}
    onClose={closeDarkroom} needsYou={needsYou} onNeedsYou={onNeedsYou} artAgent={targets.artAgents[0]} batchAgent={batchTarget(targets)} deleteAgent={deleteRequestTarget(targets)} painters={onlyPainters(targets.artAgents)}
    inspector={(asset, annotationCount, controls, buildExport, redo) => buildExport &&
      <DispatchFooter key={asset && assetKey(asset)} targets={targets} controls={controls} annotationCount={annotationCount}
        buildExport={buildExport} returnTarget={redo?.returnTarget} onRedoSent={redo?.onSent} onJump={onJump} />} />;
}

/** The Darkroom as a station: in the mock frame it can also send to the project's live agents. */
export function DarkroomStationView({ projectId, view }: { projectId: string; view?: TeamView }) {
  const inMockFrame = useStationMockFrame();
  const selectedAgentId = useSelectedId();
  const name = view?.team.name ?? projectId;
  if (!inMockFrame) return <DarkroomView projectId={projectId} name={name} onClose={() => {}} />;
  const targets = resolveDarkroomTargets(
    view?.members.map(({ agent, team }) => ({ ...agent, teamId: team.id })) ?? [],
    { projectId: view?.team.id ?? projectId, selectedAgentId },
  );
  return <DarkroomView projectId={projectId} name={name} onClose={() => {}} artAgent={targets.artAgents[0]} batchAgent={batchTarget(targets)} deleteAgent={deleteRequestTarget(targets)} painters={onlyPainters(targets.artAgents)}
    inspector={(asset, annotationCount, controls, buildExport, redo) => buildExport &&
      <DispatchFooter key={asset && assetKey(asset)} targets={targets} controls={controls} annotationCount={annotationCount}
        buildExport={buildExport} returnTarget={redo?.returnTarget} onRedoSent={redo?.onSent} onJump={selectAgent} />} />;
}
