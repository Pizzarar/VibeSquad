import { type PointerEvent as ReactPointerEvent, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { bytesToDataUrl, formatFileSize } from "./FilePreview";
import { ProjectTabs } from "./ProjectTabs";
import { useStorybookPresent } from "./StorybookView";
import { closeDarkroom, useDarkroomTarget } from "./darkroomNavigation";
import { centerImage, filterMedia, groupMedia, indexMedia, panStage, zoomStage, type MediaAsset, type MediaKind, type Point, type Size, type StageTransform } from "./darkroomLogic";
import { vsListProjectMedia, vsReadMedia } from "./vsFiles";
import "./darkroom.css";

type MediaLoad = { url: string; size: number } | { error: string };

function useMedia(cwd: string, path: string, enabled = true) {
  const [media, setMedia] = useState<MediaLoad>();
  useEffect(() => {
    if (!enabled) return;
    const abort = new AbortController();
    let url: string | undefined;
    vsReadMedia(cwd, path, abort.signal).then(async (blob) => {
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
  }, [cwd, path, enabled]);
  return media;
}

const dimensions = (size: Size) => `${size.width} × ${size.height}`;

function AssetRow({ asset, cwd, selected, onSelect }: { asset: MediaAsset; cwd: string; selected: boolean; onSelect: () => void }) {
  const row = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(false);
  const [imageSize, setImageSize] = useState<Size>();
  const [failed, setFailed] = useState(false);
  const image = asset.kind === "image";
  const media = useMedia(cwd, asset.path, image && visible);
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
        {media && "url" in media && !failed
          ? <img src={media.url} alt="" onError={() => setFailed(true)}
              onLoad={({ currentTarget: el }) => setImageSize({ width: el.naturalWidth, height: el.naturalHeight })} />
          : image ? failed || (media && "error" in media) ? "×" : "…" : asset.kind}
      </span>
      <span className="dr-asset-text">
        <strong>{asset.name}</strong>
        <span title={asset.path}>{asset.path}</span>
        {media && "size" in media && <span>{imageSize && `${dimensions(imageSize)} · `}{formatFileSize(media.size)}</span>}
      </span>
    </button>
  );
}

export type DarkroomOverlay = (image: Size, transform: StageTransform) => ReactNode;

function ImageStage({ src, overlay }: { src: string; overlay?: DarkroomOverlay }) {
  const stage = useRef<HTMLDivElement>(null);
  const space = useRef(false);
  const drag = useRef<(Point & { pointer: number }) | null>(null);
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

  const startPan = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!transform || drag.current || (e.button !== 1 && !(e.button === 0 && space.current))) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { x: e.clientX, y: e.clientY, pointer: e.pointerId };
    setDragging(true);
  };
  const movePan = (e: ReactPointerEvent<HTMLDivElement>) => {
    const previous = drag.current;
    if (!transform || previous?.pointer !== e.pointerId) return;
    const delta = { x: e.clientX - previous.x, y: e.clientY - previous.y };
    drag.current = { x: e.clientX, y: e.clientY, pointer: e.pointerId };
    setManual((current) => panStage(current ?? transform, delta));
  };
  const endPan = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (drag.current?.pointer !== e.pointerId) return;
    drag.current = null;
    setDragging(false);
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
    <div ref={stage} tabIndex={0} role="region" aria-label="Image stage" data-testid="darkroom-stage"
      className={`dr-stage ${checker ? "dr-checker" : ""} ${dragging ? "dr-dragging" : ""}`}
      onPointerDown={startPan} onPointerMove={movePan} onPointerUp={endPan} onPointerCancel={endPan} onLostPointerCapture={endPan}>
      {!failed && <img className="dr-stage-image" src={src} alt="" draggable={false}
        style={transform && image ? {
          width: image.width, height: image.height, transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})`,
          imageRendering: pixelated ? "pixelated" : undefined,
        } : { visibility: "hidden" }}
        onLoad={({ currentTarget: el }) => setImage({ width: el.naturalWidth, height: el.naturalHeight })}
        onError={() => setFailed(true)} />}
      {!transform && <p className="dr-stage-message" role="status">{failed ? "Image preview unavailable." : "Loading image…"}</p>}
      {image && transform && overlay?.(image, transform)}
    </div>
    <div className="dr-stage-footer">{image && <span>{dimensions(image)}</span>}<span>Wheel to zoom · Space + drag or middle-drag to pan</span></div>
  </>;
}

function AssetPreview({ cwd, asset, overlay }: { cwd: string; asset: MediaAsset; overlay?: DarkroomOverlay }) {
  const media = useMedia(cwd, asset.path);
  const [failed, setFailed] = useState(false);
  return <>
    <div className="dr-preview-heading">
      <strong title={asset.path}>{asset.path}</strong>
      {media && "size" in media && <span>{formatFileSize(media.size)}</span>}
    </div>
    {!media ? <div className="dr-stage dr-stage-message" role="status">Loading preview…</div>
      : "error" in media || failed ? <div className="dr-stage dr-stage-message" role="status">{"error" in media ? media.error : "This format could not be played by the browser."}</div>
      : asset.kind === "image" ? <ImageStage src={media.url} overlay={overlay} />
      : <div className="dr-stage dr-player">
        {asset.kind === "audio" ? <audio src={media.url} controls onError={() => setFailed(true)} />
          : <video src={media.url} controls playsInline onError={() => setFailed(true)} />}
      </div>}
  </>;
}

export function DarkroomView({ projectId, name, stageOverlay, inspector }: {
  projectId: string;
  name: string;
  stageOverlay?: (asset: MediaAsset, image: Size, transform: StageTransform) => ReactNode;
  inspector?: (asset: MediaAsset | undefined) => ReactNode;
}) {
  const storybookPresent = useStorybookPresent(projectId);
  const [index, setIndex] = useState<Awaited<ReturnType<typeof vsListProjectMedia>>>();
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [kind, setKind] = useState<MediaKind | "all">("all");
  const [folders, setFolders] = useState(true);
  const [selected, setSelected] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    vsListProjectMedia(projectId, abort.signal).then((result) => {
      if (!abort.signal.aborted) setIndex(result);
    }).catch((e: Error) => { if (!abort.signal.aborted) setError(e.message); });
    return () => abort.abort();
  }, [projectId]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || document.querySelector(".modal-back, [role='dialog']")) return;
      e.preventDefault();
      closeDarkroom();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, []);

  const assets = useMemo(() => indexMedia(index?.files ?? []), [index]);
  const groups = useMemo(() => groupMedia(filterMedia(assets, search, kind), folders), [assets, search, kind, folders]);
  const asset = assets.find((item) => item.path === selected);
  const tray = inspector?.(asset);

  return (
    <main className="dr-root">
      <header className="dr-header">
        <h1>{name}</h1>
        <ProjectTabs projectId={projectId} name={name} active="darkroom" storybookPresent={storybookPresent} />
      </header>
      <div className="dr-layout">
        <aside className="dr-bin" aria-label="Media bin">
          <h2>Media bin</h2>
          <input type="search" aria-label="Search media" placeholder="Search media…" value={search} onChange={(e) => setSearch(e.target.value)} />
          <div className="dr-toolbar" role="group" aria-label="Media kind">
            {([["all", "All"], ["image", "Images"], ["audio", "Audio"], ["video", "Video"]] as const).map(([key, label]) =>
              <button key={key} aria-pressed={kind === key} onClick={() => setKind(key)}>{label}</button>)}
          </div>
          <button className="dr-group-toggle" aria-pressed={folders} onClick={() => setFolders(!folders)}>Group by folder</button>
          {index?.truncated && <p className="dr-bin-status" role="status">Media index limit reached. Some files are omitted.</p>}
          <div className="dr-assets">
            {!index ? <p className="dr-bin-status" role="status">{error || "Indexing media…"}</p>
              : groups.size === 0 ? <p className="dr-bin-status" role="status">{assets.length ? "No matching media." : "No media files found."}</p>
              : [...groups].map(([folder, entries]) => <section key={folder}>
                {folders && <h3 title={folder}>{folder || "Project root"}</h3>}
                {entries.map((item) => <AssetRow key={item.path} asset={item} cwd={index.cwd} selected={item.path === selected}
                  onSelect={() => setSelected(item.path)} />)}
              </section>)}
          </div>
        </aside>
        <section className="dr-preview" aria-label="Media preview">
          {asset && index ? <AssetPreview key={asset.path} cwd={index.cwd} asset={asset}
            overlay={stageOverlay && ((image, transform) => stageOverlay(asset, image, transform))} />
            : <div className="dr-stage dr-stage-message">Select media to preview.</div>}
        </section>
        {tray != null && <aside className="dr-inspector">{tray}</aside>}
      </div>
    </main>
  );
}

export function DarkroomHost({ projectName }: { projectName: (id: string) => string | undefined }) {
  const target = useDarkroomTarget();
  if (!target) return null;
  return <DarkroomView key={target.projectId} projectId={target.projectId} name={projectName(target.projectId) ?? target.name} />;
}
