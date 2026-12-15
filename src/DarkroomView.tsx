import { type PointerEvent as ReactPointerEvent, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { bytesToDataUrl, formatFileSize } from "./FilePreview";
import { ProjectTabs } from "./ProjectTabs";
import { useStorybookPresent } from "./StorybookView";
import {
  annotationLabel, buildDarkroomExportPayload, containsImagePoint, normalizeDragBox, renderAnnotationThumbnail, screenToNatural,
  type Annotation, type Bbox,
} from "./darkroomAnnotate";
import { assembleDarkroomSendPayload, resolveDarkroomTargets } from "./darkroomDispatch";
import { DEMO, sendMessage } from "./paseo";
import type { TeamView } from "./teams";
import { useSelectedId } from "./ui";
import { closeDarkroom, useDarkroomTarget } from "./darkroomNavigation";
import {
  assetKey, centerImage, filterMedia, generatedMediaUrl, groupMedia, indexGeneratedMedia, indexMedia, initialMediaPages,
  GROUP_PAGE_SIZE, panStage, resolvePromotedAsset, roundToken, sliceMediaPage, zoomStage,
  type GeneratedAssetIndex, type MediaAsset, type MediaKind, type Point, type Size, type SourceFilter, type StageTransform,
} from "./darkroomLogic";
import { vsListProjectMedia, vsReadMedia } from "./vsFiles";
import "./darkroom.css";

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

function AssetRow({ asset, cwd, selected, onSelect }: { asset: MediaAsset; cwd: string; selected: boolean; onSelect: () => void }) {
  const row = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(false);
  const [imageSize, setImageSize] = useState<Size>();
  const [failed, setFailed] = useState(false);
  const image = asset.kind === "image";
  const media = useMedia(cwd, asset, image && visible);
  const manifest = asset.manifest;
  const sourceDetails = manifest && [manifest.source, roundToken(manifest.round), manifest.verdict, manifest.pruned && "Pruned"].filter(Boolean).join(" · ");
  useEffect(() => {
    if (selected) row.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  useEffect(() => {
    if (!image || !row.current) return;
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) {
        setVisible(true);
        observer.disconnect();
      }
    }, { rootMargin: "120px" });
    observer.observe(row.current);
    return () => observer.disconnect();
  }, [image]);

  return (
    <button ref={row} type="button" className="dr-asset" aria-pressed={selected} aria-label={asset.path} title={failed || (media && "error" in media) ? "Thumbnail unavailable" : undefined} onClick={onSelect}>
      <span className="dr-thumb" aria-hidden="true">
        {manifest?.pruned ? "–" : media && "url" in media && !failed
          ? <img src={media.url} alt="" onError={() => setFailed(true)}
              onLoad={({ currentTarget: el }) => setImageSize({ width: el.naturalWidth, height: el.naturalHeight })} />
          : image ? failed || (media && "error" in media) ? "×" : "…" : asset.kind}
      </span>
      <span className="dr-asset-text">
        <strong>{asset.name}</strong>
        <span title={asset.path}>{asset.path}</span>
        {sourceDetails && <span title={sourceDetails}>{sourceDetails}</span>}
        {media && "size" in media && <span>{imageSize && `${dimensions(imageSize)} · `}{formatFileSize(media.size)}</span>}
      </span>
    </button>
  );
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

function ImageStage({ src, overlay, ...annotationState }: StageAnnotations & { src: string; overlay?: DarkroomOverlay }) {
  const stage = useRef<HTMLDivElement>(null);
  const space = useRef(false);
  const drag = useRef<StageGesture | null>(null);
  const [tool, setTool] = useState<StageTool>("Pan");
  const [draft, setDraft] = useState<Bbox>();
  const [dragging, setDragging] = useState(false);
  const [viewport, setViewport] = useState<Size>();
  const [image, setImage] = useState<Size>();
  const [failed, setFailed] = useState(false);
  const [manual, setManual] = useState<StageTransform>();
  const [checker, setChecker] = useState(true);
  const [pixelated, setPixelated] = useState(false);
  const transform = manual ?? (viewport && image ? centerImage(viewport, image) : undefined);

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
    if (!override && e.target instanceof Element && e.target.closest(".dr-marker")) return;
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
      className={`dr-stage ${checker ? "dr-checker" : ""} ${dragging ? "dr-dragging" : `dr-tool-${tool.toLowerCase()}`}`}
      onPointerDown={startGesture} onPointerMove={moveGesture} onPointerUp={endGesture} onPointerCancel={cancelGesture} onLostPointerCapture={cancelGesture}>
      {!failed && <img className="dr-stage-image" src={src} alt="" draggable={false}
        style={transform && image ? {
          width: image.width, height: image.height, transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})`,
          imageRendering: pixelated ? "pixelated" : undefined,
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

function AssetPreview({ cwd, asset, overlay, promotedAsset, onPromoted, ...annotationState }: StageAnnotations & {
  cwd: string; asset: MediaAsset; overlay?: DarkroomOverlay; promotedAsset?: MediaAsset; onPromoted: (asset: MediaAsset) => void;
}) {
  const media = useMedia(cwd, asset);
  const [failed, setFailed] = useState(false);
  const manifest = asset.manifest;
  const details = manifest && [manifest.lane, manifest.unit, roundToken(manifest.round), manifest.verdict].filter(Boolean).join(" · ");
  return <>
    <div className="dr-preview-heading">
      <strong title={asset.path}>{asset.path}</strong>
      {media && "size" in media && <span>{formatFileSize(media.size)}</span>}
    </div>
    {manifest && <div className="dr-manifest">
      <span className="dr-source-badge" data-legacy={manifest.source !== "generated"}>{manifest.source}</span>
      {details && <span title={details}>{details}</span>}
      {promotedAsset ? <button type="button" className="dr-promotion" title={promotedAsset.path}
        onClick={() => onPromoted(promotedAsset)}>Promoted to {promotedAsset.path}</button>
        : manifest.promotedTo && <span title={manifest.promotedTo}>Promoted to {manifest.promotedTo} (unavailable)</span>}
    </div>}
    {manifest?.pruned ? <div className="dr-stage dr-stage-message">Pruned · Metadata only</div>
      : !media ? <div className="dr-stage dr-stage-message" role="status">Loading preview…</div>
      : "error" in media || failed ? <div className="dr-stage dr-stage-message" role="status">{"error" in media ? media.error : "This format could not be played by the browser."}</div>
      : asset.kind === "image" ? <ImageStage src={media.url} overlay={overlay} {...annotationState} />
      : <div className="dr-stage dr-player">
        {asset.kind === "audio" ? <audio src={media.url} controls onError={() => setFailed(true)} />
          : <video src={media.url} controls playsInline onError={() => setFailed(true)} />}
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
type BuildExport = () => ReturnType<typeof buildDarkroomExportPayload>;

export function DarkroomView({ projectId, name, onClose, needsYou = 0, onNeedsYou, stageOverlay, inspector }: {
  projectId: string;
  name: string;
  onClose: () => void;
  needsYou?: number;
  onNeedsYou?: () => void;
  stageOverlay?: (asset: MediaAsset, image: Size, transform: StageTransform) => ReactNode;
  inspector?: (asset: MediaAsset | undefined, annotationCount: number, buildExport?: BuildExport) => ReactNode;
}) {
  const storybookPresent = useStorybookPresent(projectId);
  const [index, setIndex] = useState<Awaited<ReturnType<typeof vsListProjectMedia>>>();
  const [generatedIndex, setGeneratedIndex] = useState<GeneratedAssetIndex>();
  const [generatedError, setGeneratedError] = useState("");
  const [generatedLoadAttempt, setGeneratedLoadAttempt] = useState(0);
  const [source, setSource] = useState<SourceFilter>("all");
  const [manifestKind, setManifestKind] = useState("");
  const [error, setError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState<MediaKind | "all">("all");
  const [folders, setFolders] = useState(true);
  const [folderOverrides, setFolderOverrides] = useState(() => new Map<string, boolean>());
  const [pageSizes, setPageSizes] = useState(() => new Map<string, number>());
  const [selected, setSelected] = useState("");
  const [image, setImage] = useState<HTMLImageElement>();
  const [annotationsByPath, setAnnotationsByPath] = useState(() => new Map<string, AssetAnnotations>());
  useEffect(() => {
    const abort = new AbortController();
    vsListProjectMedia(projectId, abort.signal).then((result) => {
      if (!abort.signal.aborted) setIndex(result);
    }).catch((e: Error) => { if (!abort.signal.aborted) setError(e.message); });
    return () => abort.abort();
  }, [projectId, loadAttempt]);
  const cwd = index?.cwd;
  useEffect(() => {
    if (!cwd) return;
    const abort = new AbortController();
    fetch(generatedMediaUrl(cwd), { signal: abort.signal }).then(async (response) => {
      if (!response.ok) throw new Error("Could not load generated media.");
      const result = await response.json();
      if (!Array.isArray(result?.items)) throw new Error("Could not load generated media.");
      if (!abort.signal.aborted) setGeneratedIndex(result);
    }).catch(() => {
      if (!abort.signal.aborted) setGeneratedError("Could not load generated media.");
    });
    return () => abort.abort();
  }, [cwd, generatedLoadAttempt]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || document.querySelector(".modal-back, [role='dialog']")) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [onClose]);

  const projectAssets = useMemo(() => indexMedia(index?.files ?? []), [index]);
  const generatedAssets = useMemo(() => indexGeneratedMedia(generatedIndex?.items ?? []), [generatedIndex]);
  const assets = useMemo(() => [...projectAssets, ...generatedAssets], [projectAssets, generatedAssets]);
  const manifestKinds = useMemo(() => [...new Set(generatedAssets.flatMap(({ manifest }) => manifest?.kind || []))].sort(), [generatedAssets]);
  const groups = useMemo(() => groupMedia(filterMedia(assets, search, kind, source, manifestKind), folders),
    [assets, search, kind, source, manifestKind, folders]);
  const query = search.trim().toLowerCase();
  const initialPages = useMemo(() => initialMediaPages(groups, query, selected), [groups, query, selected]);
  const asset = assets.find((item) => assetKey(item) === selected);
  const selectAsset = (item: MediaAsset) => {
    const key = assetKey(item);
    if (selected === key) return;
    setImage(undefined);
    setSelected(key);
  };
  const jumpToPromoted = (item: MediaAsset) => {
    setSource("project");
    setSearch("");
    setKind("all");
    setManifestKind("");
    setFolderOverrides((current) => new Map(current).set(JSON.stringify(["", item.folder]), true));
    selectAsset(item);
  };
  const { annotations, selectedId } = annotationsByPath.get(selected) ?? emptyAnnotations;
  const updateAnnotations = (update: (state: AssetAnnotations) => AssetAnnotations) => {
    setAnnotationsByPath((current) => new Map(current).set(selected, update(current.get(selected) ?? emptyAnnotations)));
  };
  const selectAnnotation = (id: string) => updateAnnotations((state) => ({ ...state, selectedId: id }));
  const addAnnotation = (geometry: AnnotationGeometry) => updateAnnotations((state) => {
    const id = String(state.nextNumber);
    return {
      annotations: [...state.annotations, { ...geometry, id, number: state.nextNumber, note: "" }],
      selectedId: id,
      nextNumber: state.nextNumber + 1,
    };
  });
  const buildExport = image && asset?.kind === "image"
    ? () => buildDarkroomExportPayload(image, asset.path, annotations, asset.manifest)
    : undefined;
  const footer = inspector?.(asset, annotations.length, buildExport);

  return (
    <main className="dr-root">
      <header className="dr-header">
        <button type="button" aria-label="Back" onClick={() => onClose()}>← Back</button>
        <h1>{name}</h1>
        <ProjectTabs projectId={projectId} name={name} active="darkroom" storybookPresent={storybookPresent} />
        {needsYou > 0 && onNeedsYou && (
          <button type="button" className="dr-needs" onClick={onNeedsYou}
            title="Leave Darkroom and open the top Needs-you item (Ctrl+J)">
            {needsYou} need{needsYou === 1 ? "s" : ""} you
          </button>
        )}
      </header>
      <div className="dr-layout">
        <aside className="dr-bin" aria-label="Media bin">
          <h2>Media bin</h2>
          <input type="search" aria-label="Search media" placeholder="Search media…" value={search} onChange={(e) => setSearch(e.target.value)} />
          <div className="dr-toolbar dr-filters" role="group" aria-label="Media source">
            {([["all", "All"], ["project", "Project"], ["generated", "Generated"]] as const).map(([key, label]) =>
              <button key={key} type="button" aria-pressed={source === key} onClick={() => setSource(key)}>{label}</button>)}
          </div>
          <div className="dr-toolbar dr-filters" role="group" aria-label="Media kind">
            {([["all", "All types"], ["image", "Images"], ["audio", "Audio"], ["video", "Video"]] as const).map(([key, label]) =>
              <button key={key} aria-pressed={kind === key} onClick={() => setKind(key)}>{label}</button>)}
          </div>
          <div className="dr-toolbar dr-bin-options">
            <button type="button" className="dr-group-toggle" aria-pressed={folders} onClick={() => setFolders(!folders)}>Group by folder</button>
            {source !== "project" && manifestKinds.length > 0 && (
              <select aria-label="Manifest kind" value={manifestKind} onChange={(e) => setManifestKind(e.target.value)}>
                <option value="">Any kind</option>
                {manifestKinds.map((value) => <option key={value} value={value}>{value}</option>)}
              </select>
            )}
          </div>
          {((source !== "generated" && index?.truncated) || (source !== "project" && generatedIndex?.truncated)) && <p className="dr-bin-status" role="status">Media index limit reached. Some files are omitted.</p>}
          <div className="dr-assets">
            {source !== "project" && generatedError && <div className="dr-toolbar dr-bin-error">
              <p className="dr-bin-status" role="alert">{generatedError}</p>
              <button type="button" onClick={() => { setGeneratedError(""); setGeneratedLoadAttempt(attempt => attempt + 1); }}>Retry</button>
            </div>}
            {error ? <div>
              <p className="dr-bin-status" role="alert">{error}</p>
              <button type="button" onClick={() => { setError(""); setLoadAttempt(attempt => attempt + 1); }}>Retry</button>
            </div> : !index ? <p className="dr-bin-status" role="status">Indexing media…</p>
              : source === "generated" && generatedError ? null
              : source === "generated" && generatedIndex === undefined ? <p className="dr-bin-status" role="status">Indexing generated media…</p>
              : source === "generated" && !generatedAssets.length ? <p className="dr-bin-status" role="status">No generated media available.</p>
              : groups.size === 0 ? <p className="dr-bin-status" role="status">{assets.length ? "No matching media." : "No media files found."}</p>
              : [...groups].map(([folder, entries]) => {
                const folderKey = JSON.stringify([query, folder]);
                const pageKey = JSON.stringify([folders, source, kind, manifestKind, query, folder]);
                const initialSize = initialPages.get(folder);
                const isOpen = !folders || (folderOverrides.get(folderKey) ?? initialSize !== undefined);
                const count = pageSizes.get(pageKey) ?? initialSize ?? GROUP_PAGE_SIZE;
                const page = isOpen ? sliceMediaPage(entries, count, selected) : [];
                const remaining = entries.length - page.length;
                return <section key={folder}>
                  {folders && <h3>
                    <button type="button" className="dr-folder-toggle" aria-expanded={isOpen}
                      onClick={() => setFolderOverrides((current) => new Map(current).set(folderKey, !isOpen))}>
                      <span aria-hidden="true">{isOpen ? "▾" : "▸"}</span>
                      <span title={folder}>{folder || "Project root"}</span>
                      <span>({entries.length})</span>
                    </button>
                  </h3>}
                  {page.map((item) => <AssetRow key={assetKey(item)} asset={item} cwd={index.cwd} selected={assetKey(item) === selected}
                    onSelect={() => selectAsset(item)} />)}
                  {isOpen && remaining > 0 && <button type="button" className="dr-show-more"
                    onClick={() => setPageSizes((current) => new Map(current).set(pageKey, count + GROUP_PAGE_SIZE))}>
                    Show more ({remaining} remaining)
                  </button>}
                </section>;
              })}
          </div>
        </aside>
        <section className="dr-preview" aria-label="Media preview">
          {asset && index ? <AssetPreview key={selected} cwd={index.cwd} asset={asset}
            promotedAsset={resolvePromotedAsset(projectAssets, index.cwd, asset.manifest?.promotedTo)} onPromoted={jumpToPromoted}
            annotations={annotations} selectedId={selectedId} onSelect={selectAnnotation} onAdd={addAnnotation} onImageLoad={setImage}
            overlay={stageOverlay && ((image, transform) => stageOverlay(asset, image, transform))} />
            : <div className="dr-stage dr-stage-message">Select media to preview.</div>}
        </section>
        {(asset?.kind === "image" || footer != null) && <aside className="dr-inspector" aria-label="Annotations">
          <h2>Annotations</h2>
          <div className="dr-annotation-list" key={selected}>
            {!annotations.length && <p>Use Box or Pin on the image to add an annotation.</p>}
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
        </aside>}
      </div>
    </main>
  );
}

type Targets = ReturnType<typeof resolveDarkroomTargets>;
type Agent = Targets["artAgents"][number];
const targetLabel = ({ title, labels, id }: Agent) => [labels.profile || labels.role, title || id, labels.lane].filter(Boolean).join(" · ");

function DispatchFooter({ targets, annotationCount, buildExport, onJump }: {
  targets: Targets;
  annotationCount: number;
  buildExport: BuildExport;
  onJump: (id: string) => void;
}) {
  const { artAgents, otherAgents, defaultTarget, hasArtAgent } = targets;
  const [choice, setChoice] = useState<string>();
  const [sending, setSending] = useState(false);
  const [sent, setSent] = useState<{ agent: Agent; omitted: number }>();
  const [error, setError] = useState("");
  const target = choice ? [...artAgents, ...otherAgents].find(a => a.id === choice) : defaultTarget;
  const send = async () => {
    if (!target || sending || DEMO) return;
    setChoice(target.id); // Keep retries on this recipient even if the roster changes.
    setSending(true);
    setError("");
    setSent(undefined);
    try {
      const payload = buildExport();
      const { text, images } = assembleDarkroomSendPayload(payload);
      await sendMessage(target.id, text, images);
      setSent({ agent: target, omitted: payload.crops.length + 1 - images.length });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(false);
    }
  };
  const options = (agents: Agent[]) => agents.map(a => <option key={a.id} value={a.id}>{targetLabel(a)}</option>);
  return <>
    <label htmlFor="dr-recipient">Send to</label>
    <select id="dr-recipient" value={target?.id ?? ""} disabled={sending || !defaultTarget}
      onChange={e => { setChoice(e.target.value); setError(""); setSent(undefined); }}>
      {!target && <option value="" disabled>{defaultTarget ? "Choose another agent" : "No live agents"}</option>}
      {hasArtAgent && <optgroup label="Art Agents">{options(artAgents)}</optgroup>}
      {!!otherAgents.length && <optgroup label="Other Squad agents">{options(otherAgents)}</optgroup>}
    </select>
    {DEMO ? <span>Sending is unavailable in demo mode.</span>
      : !defaultTarget ? <span>No live agents in this Squad. Spawn an Art Painter to send annotations.</span>
      : !hasArtAgent && <span>No Art Agent is live in this Squad. Choose another agent or spawn an Art Painter.</span>}
    <button className="dr-send" disabled={!target || sending || DEMO} onClick={send}>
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
    onClose={closeDarkroom} needsYou={needsYou} onNeedsYou={onNeedsYou}
    inspector={(asset, annotationCount, buildExport) => buildExport &&
      <DispatchFooter key={asset && assetKey(asset)} targets={targets} annotationCount={annotationCount} buildExport={buildExport} onJump={onJump} />} />;
}
