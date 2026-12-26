import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { screenToNatural } from "./darkroomAnnotate";
import {
  DEFAULT_CUTOUT_COLOR,
  WHOLE_PIXEL_SCALES,
  clampCropRect,
  computeResizeForDimension,
  computeSliceGrid,
  computeWholePixelResize,
  convertImageToPngDataUrl,
  dimensionsForScale,
  fullCropRect,
  isPngPath,
  isScaleWithinBounds,
  normalizeHexColor,
  renderCutoutPreviewCanvas,
  resizeCropHandle,
  sampleImagePixelHex,
  submitDarkroomEdit,
  submitDarkroomSlice,
  type CropHandle,
  type CropRect,
  type EditTakeResponse,
  type EditToolMode,
  type GridSpec,
} from "./darkroomEditLogic";
import type { MediaAsset, Point, Size, StageTransform } from "./darkroomLogic";

export type DarkroomEditState = {
  mode: EditToolMode;
  crop: CropRect;
  resizeWidth: number;
  resizeHeight: number;
  lockAspect: boolean;
  cutoutColor: string;
  cutoutColorDraft: string;
  tolerance: number;
  edgeFlood: boolean;
  eyedropper: boolean;
  previewCutout: boolean;
  sliceMode: "grid" | "cell";
  cols: number;
  rows: number;
  cellWidth: number;
  cellHeight: number;
  skipEmpty: boolean;
};

export function createInitialEditState(image: Size): DarkroomEditState {
  const full = fullCropRect(image);
  const defaultCellW = Math.max(1, Math.floor(full.width / 2));
  const defaultCellH = Math.max(1, Math.floor(full.height / 2));
  return {
    mode: "crop",
    crop: full,
    resizeWidth: full.width,
    resizeHeight: full.height,
    lockAspect: true,
    cutoutColor: DEFAULT_CUTOUT_COLOR,
    cutoutColorDraft: DEFAULT_CUTOUT_COLOR,
    tolerance: 0,
    edgeFlood: true,
    eyedropper: false,
    previewCutout: true,
    sliceMode: "grid",
    cols: 2,
    rows: 2,
    cellWidth: defaultCellW,
    cellHeight: defaultCellH,
    skipEmpty: false,
  };
}

function gridSpecFromState(state: DarkroomEditState): GridSpec {
  return state.sliceMode === "grid"
    ? { mode: "grid", cols: state.cols, rows: state.rows }
    : { mode: "cell", cellWidth: state.cellWidth, cellHeight: state.cellHeight };
}

function parseIntInput(raw: string, fallback: number): number {
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : fallback;
}

const CROP_HANDLES: ReadonlyArray<{ id: CropHandle; label: string; corner: boolean; x: (r: CropRect) => number; y: (r: CropRect) => number; cursor: string }> = [
  { id: "n", label: "Resize top", corner: false, x: (r) => r.x + r.width / 2, y: (r) => r.y, cursor: "ns-resize" },
  { id: "e", label: "Resize right", corner: false, x: (r) => r.x + r.width, y: (r) => r.y + r.height / 2, cursor: "ew-resize" },
  { id: "s", label: "Resize bottom", corner: false, x: (r) => r.x + r.width / 2, y: (r) => r.y + r.height, cursor: "ns-resize" },
  { id: "w", label: "Resize left", corner: false, x: (r) => r.x, y: (r) => r.y + r.height / 2, cursor: "ew-resize" },
  { id: "nw", label: "Resize top-left", corner: true, x: (r) => r.x, y: (r) => r.y, cursor: "nwse-resize" },
  { id: "ne", label: "Resize top-right", corner: true, x: (r) => r.x + r.width, y: (r) => r.y, cursor: "nesw-resize" },
  { id: "se", label: "Resize bottom-right", corner: true, x: (r) => r.x + r.width, y: (r) => r.y + r.height, cursor: "nwse-resize" },
  { id: "sw", label: "Resize bottom-left", corner: true, x: (r) => r.x, y: (r) => r.y + r.height, cursor: "nesw-resize" },
];

const COARSE_OR_NARROW_QUERY = "(pointer: coarse), (max-width: 860px)";

function useCoarseOrNarrow(): boolean {
  const [matches, setMatches] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(COARSE_OR_NARROW_QUERY).matches
      : false,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(COARSE_OR_NARROW_QUERY);
    const update = () => setMatches(mq.matches);
    update();
    mq.addEventListener("change", update);
    return () => mq.removeEventListener("change", update);
  }, []);
  return matches;
}

export function DarkroomEditToolbar({
  cwd,
  asset,
  image,
  imageEl,
  state,
  canSend,
  onChange,
  onSaved,
  onClose,
}: {
  cwd: string;
  asset: MediaAsset;
  image: Size;
  imageEl: HTMLImageElement;
  state: DarkroomEditState;
  canSend: boolean;
  onChange: (update: (current: DarkroomEditState) => DarkroomEditState) => void;
  onSaved: (takes: EditTakeResponse[], summary: string) => void;
  onClose: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  const pngSupported = isPngPath(asset.path);
  const source = asset.manifest?.source ?? "project";
  const resizeResult = computeWholePixelResize(image, state.resizeWidth, state.resizeHeight);
  const sliceResult = computeSliceGrid(image, gridSpecFromState(state), state.skipEmpty);

  const canSave = pngSupported && canSend && !saving && (
    state.mode === "crop"
      ? true
      : state.mode === "resize"
        ? resizeResult.valid && resizeResult.scale !== undefined
        : state.mode === "cutout"
          ? normalizeHexColor(state.cutoutColor) !== null
          : sliceResult.valid
  );

  const setMode = (mode: EditToolMode) => {
    setError("");
    setStatus("");
    onChange((cur) => ({ ...cur, mode, eyedropper: mode === "cutout" ? cur.eyedropper : false }));
  };

  const handleSave = async () => {
    if (!canSave) return;
    setSaving(true);
    setError("");
    setStatus("");
    try {
      if (state.mode === "crop") {
        const crop = clampCropRect(state.crop, image);
        const take = await submitDarkroomEdit({ cwd, source, path: asset.path, op: "crop", params: crop });
        onSaved([take], `Saved cropped take ${take.name} (${take.width}×${take.height} px, original untouched).`);
      } else if (state.mode === "resize" && resizeResult.scale !== undefined) {
        const take = await submitDarkroomEdit({ cwd, source, path: asset.path, op: "resize", params: { scale: resizeResult.scale } });
        onSaved([take], `Saved resized take ${take.name} (${take.width}×${take.height} px, original untouched).`);
      } else if (state.mode === "cutout") {
        const color = normalizeHexColor(state.cutoutColor) ?? DEFAULT_CUTOUT_COLOR;
        const take = await submitDarkroomEdit({
          cwd,
          source,
          path: asset.path,
          op: "cutout",
          params: { color, tolerance: state.tolerance, edgeFlood: state.edgeFlood },
        });
        onSaved([take], `Saved cutout take ${take.name} (original untouched).`);
      } else if (state.mode === "slice") {
        const params = state.sliceMode === "grid"
          ? { cols: sliceResult.cols, rows: sliceResult.rows, skipEmpty: state.skipEmpty }
          : { cellWidth: sliceResult.cellWidth, cellHeight: sliceResult.cellHeight, skipEmpty: state.skipEmpty };
        const takes = await submitDarkroomSlice({ cwd, source, path: asset.path, params });
        const label = takes.length === 1 ? "1 slice" : `${takes.length} slices`;
        onSaved(takes, `Saved ${label} as new takes (original untouched).`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save edited picture.");
    } finally {
      setSaving(false);
    }
  };

  const handleDownloadPng = () => {
    setError("");
    try {
      const dataUrl = convertImageToPngDataUrl(imageEl);
      const base = asset.name.replace(/\.[^.]+$/, "") || "picture";
      const link = document.createElement("a");
      link.href = dataUrl;
      link.download = `${base}.png`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setStatus(`Downloaded ${base}.png copy.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not convert image to PNG.");
    }
  };

  const updateCropField = (field: keyof CropRect, raw: string) => {
    onChange((cur) => ({
      ...cur,
      crop: clampCropRect({ ...cur.crop, [field]: parseIntInput(raw, cur.crop[field]) }, image),
    }));
  };

  const updateResizeField = (axis: "width" | "height", raw: string) => {
    const val = parseIntInput(raw, axis === "width" ? state.resizeWidth : state.resizeHeight);
    onChange((cur) => {
      const next = computeResizeForDimension(image, axis, val, cur.lockAspect, {
        width: cur.resizeWidth,
        height: cur.resizeHeight,
      });
      return { ...cur, resizeWidth: next.width, resizeHeight: next.height };
    });
  };

  const applyScalePreset = (scale: number) => {
    const dims = dimensionsForScale(image, scale);
    onChange((cur) => ({ ...cur, resizeWidth: dims.width, resizeHeight: dims.height }));
  };

  const saveLabel = saving
    ? "Saving…"
    : state.mode === "slice"
      ? `Save ${sliceResult.valid ? sliceResult.cellCount : ""} slice${sliceResult.valid && sliceResult.cellCount === 1 ? "" : "s"}`
      : "Save as new take";

  return (
    <section className="dr-edit-bar" aria-label="Fix picture toolbar" data-testid="dr-edit-toolbar">
      <div className="dr-edit-row dr-edit-head">
        <div className="dr-edit-modes" role="tablist" aria-label="Picture fix tools">
          {([
            ["crop", "Crop"],
            ["resize", "Resize"],
            ["cutout", "Cut background"],
            ["slice", "Slice sheet"],
          ] as const).map(([id, label]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={state.mode === id}
              aria-pressed={state.mode === id}
              onClick={() => setMode(id)}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="dr-edit-actions">
          {!pngSupported && (
            <button type="button" onClick={handleDownloadPng}>Download PNG copy</button>
          )}
          <button
            type="button"
            className="dr-edit-save"
            disabled={!canSave}
            title={!pngSupported ? "Server edits require a PNG file" : !canSend ? "Only your own device can edit pictures" : undefined}
            onClick={() => void handleSave()}
          >
            {saveLabel}
          </button>
          <button type="button" onClick={onClose} aria-label="Close Fix picture toolbar">Done</button>
        </div>
      </div>

      {!pngSupported && (
        <p className="dr-edit-note dr-edit-warning" role="status">
          This file is not a PNG ({asset.name.split(".").pop()?.toUpperCase() ?? "image"}). Live preview works, and server saves require PNG — download a PNG copy first.
        </p>
      )}

      <div className="dr-edit-row dr-edit-controls">
        {state.mode === "crop" && (
          <>
            <label className="dr-edit-field">
              <span>X</span>
              <input type="number" min={0} max={Math.max(0, image.width - 1)} step={1} value={state.crop.x}
                onChange={(e) => updateCropField("x", e.target.value)} aria-label="Crop X" />
            </label>
            <label className="dr-edit-field">
              <span>Y</span>
              <input type="number" min={0} max={Math.max(0, image.height - 1)} step={1} value={state.crop.y}
                onChange={(e) => updateCropField("y", e.target.value)} aria-label="Crop Y" />
            </label>
            <label className="dr-edit-field">
              <span>W</span>
              <input type="number" min={1} max={image.width - state.crop.x} step={1} value={state.crop.width}
                onChange={(e) => updateCropField("width", e.target.value)} aria-label="Crop width" />
            </label>
            <label className="dr-edit-field">
              <span>H</span>
              <input type="number" min={1} max={image.height - state.crop.y} step={1} value={state.crop.height}
                onChange={(e) => updateCropField("height", e.target.value)} aria-label="Crop height" />
            </label>
            <button type="button" onClick={() => onChange((cur) => ({ ...cur, crop: fullCropRect(image) }))}>Reset</button>
            <span className="dr-edit-meta">
              {state.crop.width}×{state.crop.height} px (of {image.width}×{image.height}) · Drag box or handles
            </span>
          </>
        )}

        {state.mode === "resize" && (
          <>
            <div className="dr-edit-pills" role="group" aria-label="Whole-pixel scales">
              {WHOLE_PIXEL_SCALES.map((item) => {
                const allowed = isScaleWithinBounds(image, item.scale);
                const dims = dimensionsForScale(image, item.scale);
                const active = state.resizeWidth === dims.width && state.resizeHeight === dims.height;
                return (
                  <button
                    key={item.label}
                    type="button"
                    aria-pressed={active}
                    disabled={!allowed}
                    title={allowed ? `${dims.width}×${dims.height} px` : "Outside 1–8192 px limit"}
                    onClick={() => applyScalePreset(item.scale)}
                  >
                    {item.label}
                  </button>
                );
              })}
            </div>
            <label className="dr-edit-field">
              <span>W</span>
              <input type="number" min={1} max={8192} step={1} value={state.resizeWidth}
                onChange={(e) => updateResizeField("width", e.target.value)} aria-label="Resize width" />
            </label>
            <label className="dr-edit-field">
              <span>H</span>
              <input type="number" min={1} max={8192} step={1} value={state.resizeHeight}
                onChange={(e) => updateResizeField("height", e.target.value)} aria-label="Resize height" />
            </label>
            <label className="dr-edit-check">
              <input type="checkbox" checked={state.lockAspect}
                onChange={(e) => onChange((cur) => ({ ...cur, lockAspect: e.target.checked }))} />
              <span>Lock aspect</span>
            </label>
            {resizeResult.valid ? (
              <span className="dr-edit-meta" data-testid="dr-edit-resize-summary">
                {image.width}×{image.height} → {resizeResult.outWidth}×{resizeResult.outHeight} px ({resizeResult.label} whole-pixel)
              </span>
            ) : (
              <span className="dr-edit-meta dr-edit-warning" data-testid="dr-edit-resize-summary">
                {resizeResult.error}
                {resizeResult.nearestScale !== undefined && (
                  <>
                    {" "}
                    <button type="button" onClick={() => applyScalePreset(resizeResult.nearestScale!)}>
                      Snap to {resizeResult.nearestLabel}
                    </button>
                  </>
                )}
              </span>
            )}
          </>
        )}

        {state.mode === "cutout" && (
          <>
            <button
              type="button"
              aria-pressed={state.cutoutColor.toLowerCase() === DEFAULT_CUTOUT_COLOR}
              onClick={() => onChange((cur) => ({ ...cur, cutoutColor: DEFAULT_CUTOUT_COLOR, cutoutColorDraft: DEFAULT_CUTOUT_COLOR, eyedropper: false }))}
            >
              <span className="dr-edit-swatch" style={{ background: DEFAULT_CUTOUT_COLOR }} aria-hidden="true" />
              Magenta
            </button>
            <label className="dr-edit-field dr-edit-color-field" title="Cutout color">
              <input
                type="color"
                aria-label="Cutout color picker"
                value={normalizeHexColor(state.cutoutColor) ?? DEFAULT_CUTOUT_COLOR}
                onChange={(e) => {
                  const hex = e.target.value.toLowerCase();
                  onChange((cur) => ({ ...cur, cutoutColor: hex, cutoutColorDraft: hex, eyedropper: false }));
                }}
              />
              <input
                type="text"
                className="dr-edit-hex"
                aria-label="Cutout hex color"
                value={state.cutoutColorDraft}
                maxLength={7}
                onChange={(e) => {
                  const draft = e.target.value;
                  const normalized = normalizeHexColor(draft);
                  onChange((cur) => ({
                    ...cur,
                    cutoutColorDraft: draft,
                    cutoutColor: normalized ?? cur.cutoutColor,
                  }));
                }}
              />
            </label>
            <button
              type="button"
              aria-pressed={state.eyedropper}
              onClick={() => onChange((cur) => ({ ...cur, eyedropper: !cur.eyedropper }))}
            >
              {state.eyedropper ? "Click image…" : "Eyedropper"}
            </button>
            <label className="dr-edit-field dr-edit-slider-field">
              <span>Tolerance <output>{state.tolerance}</output></span>
              <input
                type="range"
                min={0}
                max={255}
                step={1}
                value={state.tolerance}
                aria-label="Color tolerance"
                onChange={(e) => onChange((cur) => ({ ...cur, tolerance: Number(e.target.value) }))}
              />
            </label>
            <label className="dr-edit-check">
              <input
                type="checkbox"
                checked={state.edgeFlood}
                onChange={(e) => onChange((cur) => ({ ...cur, edgeFlood: e.target.checked }))}
              />
              <span>Edge only</span>
            </label>
            <label className="dr-edit-check">
              <input
                type="checkbox"
                checked={state.previewCutout}
                onChange={(e) => onChange((cur) => ({ ...cur, previewCutout: e.target.checked }))}
              />
              <span>Live preview</span>
            </label>
          </>
        )}

        {state.mode === "slice" && (
          <>
            <div className="dr-edit-pills" role="group" aria-label="Slice grid mode">
              <button
                type="button"
                aria-pressed={state.sliceMode === "grid"}
                onClick={() => onChange((cur) => ({ ...cur, sliceMode: "grid" }))}
              >
                Rows × Cols
              </button>
              <button
                type="button"
                aria-pressed={state.sliceMode === "cell"}
                onClick={() => onChange((cur) => ({ ...cur, sliceMode: "cell" }))}
              >
                Cell W × H
              </button>
            </div>
            {state.sliceMode === "grid" ? (
              <>
                <label className="dr-edit-field">
                  <span>Cols</span>
                  <input type="number" min={1} max={image.width} step={1} value={state.cols}
                    onChange={(e) => onChange((cur) => ({ ...cur, cols: Math.max(1, parseIntInput(e.target.value, cur.cols)) }))}
                    aria-label="Grid columns" />
                </label>
                <label className="dr-edit-field">
                  <span>Rows</span>
                  <input type="number" min={1} max={image.height} step={1} value={state.rows}
                    onChange={(e) => onChange((cur) => ({ ...cur, rows: Math.max(1, parseIntInput(e.target.value, cur.rows)) }))}
                    aria-label="Grid rows" />
                </label>
              </>
            ) : (
              <>
                <label className="dr-edit-field">
                  <span>Cell W</span>
                  <input type="number" min={1} max={image.width} step={1} value={state.cellWidth}
                    onChange={(e) => onChange((cur) => ({ ...cur, cellWidth: Math.max(1, parseIntInput(e.target.value, cur.cellWidth)) }))}
                    aria-label="Cell width" />
                </label>
                <label className="dr-edit-field">
                  <span>Cell H</span>
                  <input type="number" min={1} max={image.height} step={1} value={state.cellHeight}
                    onChange={(e) => onChange((cur) => ({ ...cur, cellHeight: Math.max(1, parseIntInput(e.target.value, cur.cellHeight)) }))}
                    aria-label="Cell height" />
                </label>
              </>
            )}
            <label className="dr-edit-check">
              <input
                type="checkbox"
                checked={state.skipEmpty}
                onChange={(e) => onChange((cur) => ({ ...cur, skipEmpty: e.target.checked }))}
              />
              <span>Skip empty cells</span>
            </label>
            {sliceResult.valid ? (
              <span className="dr-edit-meta" data-testid="dr-edit-slice-summary">
                {sliceResult.cols}×{sliceResult.rows} grid · {sliceResult.cellCount} slice{sliceResult.cellCount === 1 ? "" : "s"} of {sliceResult.cellWidth}×{sliceResult.cellHeight} px
              </span>
            ) : (
              <span className="dr-edit-meta dr-edit-warning" data-testid="dr-edit-slice-summary">
                {sliceResult.error}
              </span>
            )}
          </>
        )}
      </div>

      {(error || status) && (
        <p className="dr-edit-note" role={error ? "alert" : "status"}>{error || status}</p>
      )}
    </section>
  );
}

export function DarkroomEditOverlay({
  image,
  imageEl,
  transform,
  state,
  onChange,
}: {
  image: Size;
  imageEl: HTMLImageElement;
  transform: StageTransform;
  state: DarkroomEditState;
  onChange: (update: (current: DarkroomEditState) => DarkroomEditState) => void;
}) {
  const cutoutCanvasRef = useRef<HTMLCanvasElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const dragRef = useRef<{ pointerId: number; handle: CropHandle; startNatural: Point; startCrop: CropRect } | null>(null);
  const [cutoutError, setCutoutError] = useState("");

  useEffect(() => {
    if (state.mode !== "cutout" || !state.previewCutout || !cutoutCanvasRef.current) return;
    try {
      renderCutoutPreviewCanvas(imageEl, cutoutCanvasRef.current, {
        color: state.cutoutColor,
        tolerance: state.tolerance,
        edgeFlood: state.edgeFlood,
      });
      setCutoutError("");
    } catch {
      setCutoutError("Live cutout preview unavailable for this image.");
    }
  }, [state.mode, state.previewCutout, state.cutoutColor, state.tolerance, state.edgeFlood, imageEl]);

  const toNatural = (clientX: number, clientY: number): Point => {
    const svgEl = svgRef.current;
    const stageEl = svgEl?.closest(".dr-stage");
    const rect = stageEl?.getBoundingClientRect() ?? { left: 0, top: 0 };
    return screenToNatural(
      { x: clientX, y: clientY },
      { stage: rect, image, natural: image, transform },
    );
  };

  const startCropDrag = (e: ReactPointerEvent<SVGElement>, handle: CropHandle) => {
    if (e.button !== 0 || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    e.stopPropagation();
    const startNatural = toNatural(e.clientX, e.clientY);
    dragRef.current = { pointerId: e.pointerId, handle, startNatural, startCrop: state.crop };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const moveCropDrag = (e: ReactPointerEvent<SVGElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    e.stopPropagation();
    const current = toNatural(e.clientX, e.clientY);
    const nextCrop = resizeCropHandle(
      drag.startCrop,
      drag.handle,
      { x: current.x - drag.startNatural.x, y: current.y - drag.startNatural.y },
      image,
    );
    onChange((cur) => ({ ...cur, crop: nextCrop }));
  };

  const endCropDrag = (e: ReactPointerEvent<SVGElement>) => {
    if (dragRef.current?.pointerId === e.pointerId) {
      dragRef.current = null;
      e.stopPropagation();
    }
  };

  const handleEyedropperClick = (e: ReactPointerEvent<SVGElement>) => {
    if (!state.eyedropper || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const pt = toNatural(e.clientX, e.clientY);
    try {
      const hex = sampleImagePixelHex(imageEl, pt.x, pt.y);
      onChange((cur) => ({ ...cur, cutoutColor: hex, cutoutColorDraft: hex, eyedropper: false }));
      setCutoutError("");
    } catch {
      setCutoutError("Could not sample pixel color.");
    }
  };

  const isTouchOrNarrow = useCoarseOrNarrow();
  const scale = Math.max(0.05, transform.scale);
  const handleSize = Math.min(image.width, image.height, 12 / scale);
  const half = handleSize / 2;
  const targetHitPx = isTouchOrNarrow ? 44 : 18;
  const sliceGrid = state.mode === "slice" ? computeSliceGrid(image, gridSpecFromState(state), state.skipEmpty) : null;
  const resizeResult = state.mode === "resize" ? computeWholePixelResize(image, state.resizeWidth, state.resizeHeight) : null;
  const { x, y, width, height } = state.crop;
  const hitW = Math.min(targetHitPx, Math.max(12, (width * scale) / 2 - 1)) / scale;
  const hitH = Math.min(targetHitPx, Math.max(12, (height * scale) / 2 - 1)) / scale;

  const maskPath = `M0,0 H${image.width} V${image.height} H0 Z M${x},${y} V${y + height} H${x + width} V${y} Z`;

  return (
    <div className="dr-edit-overlay-wrap" data-testid="dr-edit-overlay">
      {state.mode === "cutout" && state.previewCutout && (
        <canvas
          ref={cutoutCanvasRef}
          className="dr-edit-cutout-canvas"
          data-testid="dr-edit-cutout-canvas"
          style={{
            width: image.width,
            height: image.height,
            transform: `translate(${transform.x}px, ${transform.y}px) scale(${transform.scale})`,
          }}
        />
      )}
      {cutoutError && state.mode === "cutout" && (
        <p className="dr-edit-overlay-badge" role="status">{cutoutError}</p>
      )}
      <svg
        ref={svgRef}
        className={`dr-edit-overlay ${state.mode === "cutout" && state.eyedropper ? "dr-edit-interactive dr-edit-eyedropper" : ""}`}
        viewBox={`0 0 ${image.width} ${image.height}`}
        style={{
          width: image.width * transform.scale,
          height: image.height * transform.scale,
          left: transform.x,
          top: transform.y,
        }}
        onPointerDown={state.mode === "cutout" && state.eyedropper ? handleEyedropperClick : undefined}
      >
        {state.mode === "crop" && (
          <g>
            <path className="dr-edit-crop-mask" d={maskPath} fillRule="evenodd" />
            <rect
              className="dr-edit-crop-rect-outline"
              x={x}
              y={y}
              width={width}
              height={height}
              vectorEffect="non-scaling-stroke"
            />
            <rect
              className="dr-edit-crop-rect dr-edit-interactive"
              x={x}
              y={y}
              width={width}
              height={height}
              vectorEffect="non-scaling-stroke"
              style={{ cursor: "move" }}
              onPointerDown={(e) => startCropDrag(e, "move")}
              onPointerMove={moveCropDrag}
              onPointerUp={endCropDrag}
              onPointerCancel={endCropDrag}
            />
            {CROP_HANDLES.map((handle) => {
              const hx = handle.x(state.crop);
              const hy = handle.y(state.crop);
              return (
                <g key={handle.id}>
                  <rect
                    className="dr-edit-crop-handle"
                    data-handle={handle.id}
                    x={hx - half}
                    y={hy - half}
                    width={handleSize}
                    height={handleSize}
                    vectorEffect="non-scaling-stroke"
                  />
                  <rect
                    className="dr-edit-crop-hit dr-edit-interactive"
                    data-handle-hit={handle.id}
                    aria-label={handle.label}
                    x={hx - hitW / 2}
                    y={hy - hitH / 2}
                    width={hitW}
                    height={hitH}
                    style={{ cursor: handle.cursor }}
                    onPointerDown={(e) => startCropDrag(e, handle.id)}
                    onPointerMove={moveCropDrag}
                    onPointerUp={endCropDrag}
                    onPointerCancel={endCropDrag}
                  />
                </g>
              );
            })}
          </g>
        )}

        {state.mode === "slice" && sliceGrid && (
          <g className={sliceGrid.valid ? "dr-edit-grid" : "dr-edit-grid dr-edit-grid-invalid"}>
            <rect x={0} y={0} width={image.width} height={image.height} className="dr-edit-grid-outline dr-edit-grid-outline-border" vectorEffect="non-scaling-stroke" />
            {sliceGrid.linesX.map((lx) => (
              <line key={`xo-${lx}`} x1={lx} y1={0} x2={lx} y2={image.height} className="dr-edit-grid-outline" vectorEffect="non-scaling-stroke" />
            ))}
            {sliceGrid.linesY.map((ly) => (
              <line key={`yo-${ly}`} x1={0} y1={ly} x2={image.width} y2={ly} className="dr-edit-grid-outline" vectorEffect="non-scaling-stroke" />
            ))}
            <rect x={0} y={0} width={image.width} height={image.height} className="dr-edit-grid-border" vectorEffect="non-scaling-stroke" />
            {sliceGrid.linesX.map((lx) => (
              <line key={`x-${lx}`} x1={lx} y1={0} x2={lx} y2={image.height} vectorEffect="non-scaling-stroke" />
            ))}
            {sliceGrid.linesY.map((ly) => (
              <line key={`y-${ly}`} x1={0} y1={ly} x2={image.width} y2={ly} vectorEffect="non-scaling-stroke" />
            ))}
          </g>
        )}
      </svg>

      {state.mode === "resize" && resizeResult && (
        <div className="dr-edit-overlay-badge" data-testid="dr-edit-resize-badge">
          {image.width}×{image.height} px → {resizeResult.outWidth}×{resizeResult.outHeight} px
          {resizeResult.valid && resizeResult.label ? ` (${resizeResult.label})` : ""}
        </div>
      )}
    </div>
  );
}
