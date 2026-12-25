// E3 (docs/PLAN_ANDROID_END_STATE.md): the pure half of the phone bug sheet. Parks a card in the Squad's bug lane,
// uploads any screenshots, then delivers it through the existing inbox send path.
// Also provides phone-safe DOM screenshot capture (no getDisplayMedia in Android WebView), sensitive-field redaction,
// image downscaling, and freehand stroke rendering using darkroomAnnotate's coordinate transform.
import { containsImagePoint, screenToNatural } from "./darkroomAnnotate.ts";

/** E6b: `testerDeviceName` marks a scoped alpha-tester device; the server stamps `source: "alpha-tester"` itself. */
export type PhoneBugContext = { squad: string; lane?: string; hostId?: string; testerDeviceName?: string };

/** Stamp line 1 of the card: where the report came from. `hostId` appears only once E4a supplies one. */
export function phoneBugStamp(ctx: PhoneBugContext): string {
  return [ctx.testerDeviceName ? `[Alpha Tester: ${ctx.testerDeviceName}]` : "📱 Android APK",`src=${ctx.squad}`, ctx.lane ? `lane=${ctx.lane}` : "", ctx.hostId ? `host=${ctx.hostId}` : ""].filter(Boolean).join(" · ");
}

export const PHONE_BUG_MAX_SHOTS = 4;
export const PHONE_BUG_MAX_BYTES = 8 * 1024 * 1024;
export const PHONE_BUG_MIMES = ["image/png", "image/jpeg", "image/webp"];
export const PHONE_BUG_MAX_DIM = 1920;

export const PHONE_BUG_DRAW_COLORS = [
  { id: "red", label: "Red", hex: "#ff3b6b" },
  { id: "amber", label: "Yellow", hex: "#ffc46c" },
  { id: "cyan", label: "Teal", hex: "#4fd6cf" },
  { id: "white", label: "White", hex: "#f7f0ff" },
  { id: "dark", label: "Dark", hex: "#140c26" },
] as const;

export type BugStrokePoint = { x: number; y: number };
export type BugStroke = { color: string; width: number; points: BugStrokePoint[] };
export type BugRect = { left: number; top: number; width: number; height: number };
export type BugSize = { width: number; height: number };

/** Image files from a paste/drop DataTransfer item list (clipboard screenshots), capped and size-checked. */
export function pickBugImages(items: ArrayLike<{ kind?: string; type: string; getAsFile?: () => File | null }> | null | undefined): File[] {
  const out: File[] = [];
  for (const it of Array.from(items ?? [])) {
    if (it.kind && it.kind !== "file") continue;
    if (!PHONE_BUG_MIMES.includes(it.type)) continue;
    const f = it.getAsFile?.();
    if (f && f.size <= PHONE_BUG_MAX_BYTES) out.push(f);
  }
  return out.slice(0, PHONE_BUG_MAX_SHOTS);
}

/** Fit an image inside maxDim x maxDim while keeping its aspect ratio. */
export function fitBugImageSize(width: number, height: number, maxDim = PHONE_BUG_MAX_DIM): BugSize {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const longest = Math.max(w, h);
  if (longest <= maxDim) return { width: Math.round(w), height: Math.round(h) };
  const ratio = maxDim / longest;
  return { width: Math.max(1, Math.round(w * ratio)), height: Math.max(1, Math.round(h * ratio)) };
}

/** Map a viewport CSS pixel pointer coordinate to natural image pixels, reusing darkroomAnnotate.screenToNatural. */
export function mapBugPointerToImage(
  client: BugStrokePoint,
  imgRect: BugRect,
  natural: BugSize,
  opts: { clamp?: boolean } = {},
): BugStrokePoint | null {
  if (imgRect.width <= 0 || imgRect.height <= 0 || natural.width <= 0 || natural.height <= 0) return null;
  const pt = screenToNatural(client, {
    stage: { left: imgRect.left, top: imgRect.top },
    image: { width: imgRect.width, height: imgRect.height },
    natural,
    transform: { x: 0, y: 0, scale: 1 },
  });
  if (opts.clamp) {
    return {
      x: Math.min(natural.width, Math.max(0, pt.x)),
      y: Math.min(natural.height, Math.max(0, pt.y)),
    };
  }
  return containsImagePoint(pt, natural) ? pt : null;
}

/** Stroke width in natural image pixels so lines look ~4 CSS px thick regardless of image scale. */
export function strokeWidthForImage(natural: BugSize, displayedWidth: number): number {
  const cssPx = 4;
  return Math.max(2, Math.min(28, (cssPx * natural.width) / Math.max(1, displayedWidth)));
}

/** Draw freehand strokes onto a 2D canvas context in natural image coordinates. */
export function paintBugStrokes(ctx: CanvasRenderingContext2D, strokes: readonly BugStroke[]): void {
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  for (const stroke of strokes) {
    if (!stroke.points.length) continue;
    if (stroke.points.length === 1) {
      const p = stroke.points[0];
      ctx.fillStyle = stroke.color;
      ctx.beginPath();
      ctx.arc(p.x, p.y, Math.max(1, stroke.width / 2), 0, Math.PI * 2);
      ctx.fill();
      continue;
    }
    ctx.strokeStyle = stroke.color;
    ctx.lineWidth = stroke.width;
    ctx.beginPath();
    ctx.moveTo(stroke.points[0].x, stroke.points[0].y);
    for (let i = 1; i < stroke.points.length; i++) {
      ctx.lineTo(stroke.points[i].x, stroke.points[i].y);
    }
    ctx.stroke();
  }
  ctx.restore();
}

export type SensitiveFieldMeta = {
  tagName: string;
  type?: string;
  autocomplete?: string;
  name?: string;
  id?: string;
  ariaLabel?: string;
  placeholder?: string;
  testId?: string;
  className?: string;
  hasRedactAttr?: boolean;
  contentEditable?: boolean;
};

const REDACT_TEST_IDS = new Set([
  "phone-pair-code-card",
  "phone-pair-code",
  "phone-pair-qr",
  "phone-pair-link",
  "phone-pair-browser-link",
  "pairing-code-display",
  "relay-pair-link",
  "relay-browser-link",
  "relay-qr-caption",
  "relay-confirm",
  "pair-code",
  "pair-link",
]);

const REDACT_CLASSES = [
  "phone-pair-code-card",
  "phone-pair-code",
  "phone-pair-qr",
  "phone-pair-link",
  "pair-relay-link",
  "pair-relay-qr",
  "remote-pair-relay",
];
const SENSITIVE_FIELD_RE = /password|passcode|pair[-_ ]?code|pair[-_ ]?link|pairing[-_ ]?code|\botp\b|pin[-_ ]?code|secret|auth[-_ ]?code/i;
const SENSITIVE_AUTOCOMPLETE_RE = /password|one-time-code/i;

/** Pure check for password, OTP, contenteditable, and pairing-code/QR/link elements that must never appear in screenshots. */
export function isSensitiveFieldMeta(meta: SensitiveFieldMeta): boolean {
  if (meta.hasRedactAttr) return true;
  if (meta.contentEditable) return true;
  if (meta.testId && REDACT_TEST_IDS.has(meta.testId)) return true;
  const classes = (meta.className ?? "").split(/\s+/);
  if (classes.some((c) => REDACT_CLASSES.includes(c))) return true;
  const tag = meta.tagName.toUpperCase();
  if (tag === "INPUT" && (meta.type ?? "").toLowerCase() === "password") return true;
  if (tag === "INPUT" || tag === "TEXTAREA") {
    if (meta.autocomplete && SENSITIVE_AUTOCOMPLETE_RE.test(meta.autocomplete)) return true;
    const hint = [meta.name, meta.id, meta.ariaLabel, meta.placeholder, meta.testId].filter(Boolean).join(" ");
    if (hint && SENSITIVE_FIELD_RE.test(hint)) return true;
  }
  return false;
}

function isSensitiveCaptureElement(el: Element): boolean {
  const input = el as HTMLInputElement;
  const ce = el.getAttribute("contenteditable");
  const contentEditable = ce !== null && ce.toLowerCase() !== "false";
  return isSensitiveFieldMeta({
    tagName: el.tagName,
    type: typeof input.type === "string" ? input.type : undefined,
    autocomplete: el.getAttribute("autocomplete") ?? undefined,
    name: el.getAttribute("name") ?? undefined,
    id: el.id || undefined,
    ariaLabel: el.getAttribute("aria-label") ?? undefined,
    placeholder: el.getAttribute("placeholder") ?? undefined,
    testId: el.getAttribute("data-testid") ?? undefined,
    className: typeof el.className === "string" ? el.className : undefined,
    hasRedactAttr: el.hasAttribute("data-vs-redact") || el.hasAttribute("data-pair-code"),
    contentEditable,
  });
}

function extForMime(mime: string): string {
  if (mime === "image/jpeg") return "jpg";
  if (mime === "image/webp") return "webp";
  return "png";
}

/** Encode a canvas into an allowed MIME File under PHONE_BUG_MAX_BYTES, stepping down to WebP/JPEG if needed. */
export async function encodeCanvasWithinLimit(
  canvas: HTMLCanvasElement,
  baseName = "screenshot",
  maxBytes = PHONE_BUG_MAX_BYTES,
  checkAborted?: () => void,
): Promise<File> {
  const attempts: Array<{ mime: string; quality?: number }> = [
    { mime: "image/png" },
    { mime: "image/webp", quality: 0.9 },
    { mime: "image/webp", quality: 0.78 },
    { mime: "image/webp", quality: 0.62 },
    { mime: "image/jpeg", quality: 0.85 },
    { mime: "image/jpeg", quality: 0.72 },
    { mime: "image/jpeg", quality: 0.55 },
  ];
  let tainted = false;
  for (const { mime, quality } of attempts) {
    checkAborted?.();
    let blob: Blob | null = null;
    try {
      blob = await new Promise<Blob | null>((resolve, reject) => {
        try {
          canvas.toBlob((b) => resolve(b), mime, quality);
        } catch (err) {
          reject(err);
        }
      });
    } catch (err) {
      if (err instanceof DOMException && err.name === "SecurityError") tainted = true;
      break;
    }
    checkAborted?.();
    if (blob && blob.size > 0 && blob.size <= maxBytes && PHONE_BUG_MIMES.includes(blob.type || mime)) {
      const actualMime = PHONE_BUG_MIMES.includes(blob.type) ? blob.type : mime;
      return new File([blob], `${baseName}.${extForMime(actualMime)}`, { type: actualMime });
    }
  }
  if (tainted) throw new Error("Couldn't export this image because its origin blocks editing.");
  throw new Error("Screenshot is too large (must be under 8 MB). Try a smaller photo.");
}

export type LoadedBugImage = {
  source: CanvasImageSource;
  width: number;
  height: number;
  dispose: () => void;
};

/** Decode a File/Blob into a drawable image source, respecting EXIF orientation when supported. */
export async function loadBugImage(blob: Blob): Promise<LoadedBugImage> {
  if (typeof createImageBitmap === "function") {
    try {
      const bmp = await createImageBitmap(blob, { imageOrientation: "from-image" });
      return { source: bmp, width: bmp.width, height: bmp.height, dispose: () => bmp.close() };
    } catch {
      // Fallback to HTMLImageElement below
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("Couldn't open that image. Pick a PNG, JPEG, or WebP."));
      el.src = url;
    });
    return {
      source: img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      dispose: () => URL.revokeObjectURL(url),
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

/** Downscale an image file so its longest edge is <= maxDim and its size is <= maxBytes. Returns the original file if already within bounds. */
export async function scaleDownBugImage(file: File, maxDim = PHONE_BUG_MAX_DIM, maxBytes = PHONE_BUG_MAX_BYTES): Promise<File> {
  const loaded = await loadBugImage(file);
  try {
    const target = fitBugImageSize(loaded.width, loaded.height, maxDim);
    const needsResize = target.width < loaded.width || target.height < loaded.height;
    if (!needsResize && file.size <= maxBytes && PHONE_BUG_MIMES.includes(file.type)) {
      return file;
    }
    const canvas = document.createElement("canvas");
    canvas.width = target.width;
    canvas.height = target.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas rendering is unavailable.");
    ctx.drawImage(loaded.source, 0, 0, target.width, target.height);
    const stem = file.name.replace(/\.[^.]+$/, "") || "bug-image";
    return await encodeCanvasWithinLimit(canvas, stem, maxBytes);
  } finally {
    loaded.dispose();
  }
}

/** Render an image with freehand strokes flattened onto it, capped at PHONE_BUG_MAX_DIM and PHONE_BUG_MAX_BYTES. */
export async function renderAnnotatedBugImage(
  loaded: { source: CanvasImageSource; width: number; height: number },
  strokes: readonly BugStroke[],
  fileName = "bug-shot",
  maxDim = PHONE_BUG_MAX_DIM,
): Promise<File> {
  const target = fitBugImageSize(loaded.width, loaded.height, maxDim);
  const scaleX = target.width / Math.max(1, loaded.width);
  const scaleY = target.height / Math.max(1, loaded.height);
  const canvas = document.createElement("canvas");
  canvas.width = target.width;
  canvas.height = target.height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas rendering is unavailable.");
  ctx.drawImage(loaded.source, 0, 0, target.width, target.height);
  if (strokes.length > 0) {
    ctx.save();
    ctx.scale(scaleX, scaleY);
    paintBugStrokes(ctx, strokes);
    ctx.restore();
  }
  const stem = fileName.replace(/\.[^.]+$/, "") || "bug-shot";
  return encodeCanvasWithinLimit(canvas, stem, PHONE_BUG_MAX_BYTES);
}

// ---- Phone-safe DOM-to-Canvas screenshot capture (no getDisplayMedia in Android WebView) ----

const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "META", "LINK", "TITLE"]);
const DEFAULT_EXCLUDE_SELECTORS = ['[data-testid="phone-bug-sheet"]', ".phone-bug-scrim", '[data-testid="tester-bug-sheet"]'];
const CLIP_OVERFLOW = new Set(["hidden", "auto", "scroll", "clip"]);
const PLAIN_CAPTURE_ERROR = "Couldn't capture the screen. Use Camera or Gallery instead.";
export const PHONE_BUG_CAPTURE_TIMEOUT_MS = 8000;
export const PHONE_BUG_CAPTURE_NODE_BUDGET = 2500;
const CAPTURE_YIELD_INTERVAL_MS = 16;
const CAPTURE_YIELD_NODES = 64;

type ClipRect = { left: number; top: number; right: number; bottom: number };
type PaintClips = { flow: ClipRect | null; abs: ClipRect | null; fixed: ClipRect | null };

function intersectClip(a: ClipRect, b: ClipRect): ClipRect | null {
  const left = Math.max(a.left, b.left);
  const top = Math.max(a.top, b.top);
  const right = Math.min(a.right, b.right);
  const bottom = Math.min(a.bottom, b.bottom);
  return right > left && bottom > top ? { left, top, right, bottom } : null;
}

function intersectAxisClip(
  clip: ClipRect,
  rect: DOMRect,
  clipX: boolean,
  clipY: boolean,
  padL = 0,
  padR = 0,
): ClipRect | null {
  const left = clipX ? Math.max(clip.left, rect.left + padL) : clip.left;
  const right = clipX ? Math.min(clip.right, Math.max(rect.left + padL, rect.right - padR)) : clip.right;
  const top = clipY ? Math.max(clip.top, rect.top) : clip.top;
  const bottom = clipY ? Math.min(clip.bottom, rect.bottom) : clip.bottom;
  return right > left && bottom > top ? { left, top, right, bottom } : null;
}

function createsFixedContainingBlock(cs: CSSStyleDeclaration): boolean {
  if (cs.transform && cs.transform !== "none") return true;
  if (cs.perspective && cs.perspective !== "none") return true;
  if (cs.filter && cs.filter !== "none") return true;
  const backdrop = cs.backdropFilter || (cs as CSSStyleDeclaration & { webkitBackdropFilter?: string }).webkitBackdropFilter;
  if (backdrop && backdrop !== "none") return true;
  if (cs.contain && /\b(layout|paint|strict|content)\b/.test(cs.contain)) return true;
  if (cs.willChange && /\b(transform|perspective|filter|backdrop-filter)\b/.test(cs.willChange)) return true;
  const containerType = (cs as CSSStyleDeclaration & { containerType?: string }).containerType;
  if (containerType && containerType !== "normal") return true;
  return false;
}

function isTransparentColor(color: string): boolean {
  if (!color || color === "transparent") return true;
  const m = color.match(/^rgba?\([^,]+,[^,]+,[^,]+,\s*([0-9.]+)\s*\)$/i);
  return m ? Number(m[1]) <= 0.001 : false;
}

function parseRadius(value: string, w: number, h: number): number {
  const n = parseFloat(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(n, w / 2, h / 2);
}

function roundedRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  if (radius <= 0) {
    ctx.rect(x, y, w, h);
    return;
  }
  ctx.moveTo(x + radius, y);
  ctx.lineTo(x + w - radius, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + radius);
  ctx.lineTo(x + w, y + h - radius);
  ctx.quadraticCurveTo(x + w, y + h, x + w - radius, y + h);
  ctx.lineTo(x + radius, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - radius);
  ctx.lineTo(x, y + radius);
  ctx.quadraticCurveTo(x, y, x + radius, y);
  ctx.closePath();
}

function parseCssFont(cs: CSSStyleDeclaration): string {
  const style = cs.fontStyle || "normal";
  const weight = cs.fontWeight || "400";
  const size = cs.fontSize || "14px";
  const family = cs.fontFamily || "sans-serif";
  return `${style} ${weight} ${size} ${family}`;
}

function makeTaintChecker(doc: Document): (src: CanvasImageSource) => boolean {
  const scratch = doc.createElement("canvas");
  scratch.width = 1;
  scratch.height = 1;
  const sctx = scratch.getContext("2d", { willReadFrequently: true });
  return (src: CanvasImageSource) => {
    if (!sctx) return false;
    try {
      sctx.clearRect(0, 0, 1, 1);
      sctx.drawImage(src, 0, 0, 1, 1);
      sctx.getImageData(0, 0, 1, 1);
      return true;
    } catch {
      return false;
    }
  };
}

function drawRedactedBox(ctx: CanvasRenderingContext2D, rect: DOMRect, radius: number): void {
  ctx.save();
  roundedRectPath(ctx, rect.left, rect.top, rect.width, rect.height, radius);
  ctx.fillStyle = "#1b142c";
  ctx.fill();
  ctx.strokeStyle = "#54428a";
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.clip();
  ctx.fillStyle = "#b5a5d8";
  const fontSize = Math.max(10, Math.min(13, rect.height * 0.45));
  ctx.font = `600 ${fontSize}px system-ui, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(rect.width >= 90 ? "•••••• redacted" : "••••", rect.left + rect.width / 2, rect.top + rect.height / 2);
  ctx.restore();
}

function drawPlaceholderBox(ctx: CanvasRenderingContext2D, rect: DOMRect, radius: number, label = "Image"): void {
  ctx.save();
  roundedRectPath(ctx, rect.left, rect.top, rect.width, rect.height, radius);
  ctx.fillStyle = "rgba(84, 66, 138, 0.25)";
  ctx.fill();
  ctx.strokeStyle = "rgba(181, 165, 216, 0.45)";
  ctx.lineWidth = 1;
  ctx.stroke();
  if (rect.width >= 44 && rect.height >= 24) {
    ctx.fillStyle = "rgba(217, 205, 233, 0.8)";
    ctx.font = "500 10px system-ui, sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(label, rect.left + rect.width / 2, rect.top + rect.height / 2);
  }
  ctx.restore();
}

function drawReplacedImage(
  ctx: CanvasRenderingContext2D,
  source: CanvasImageSource,
  naturalW: number,
  naturalH: number,
  rect: DOMRect,
  objectFit: string,
  radius: number,
): void {
  if (naturalW <= 0 || naturalH <= 0 || rect.width <= 0 || rect.height <= 0) return;
  ctx.save();
  roundedRectPath(ctx, rect.left, rect.top, rect.width, rect.height, radius);
  ctx.clip();
  let dx = rect.left;
  let dy = rect.top;
  let dw = rect.width;
  let dh = rect.height;
  if (objectFit === "contain" || objectFit === "scale-down") {
    const scale = Math.min(rect.width / naturalW, rect.height / naturalH, objectFit === "scale-down" ? 1 : Infinity);
    dw = naturalW * scale;
    dh = naturalH * scale;
    dx = rect.left + (rect.width - dw) / 2;
    dy = rect.top + (rect.height - dh) / 2;
  } else if (objectFit === "cover") {
    const scale = Math.max(rect.width / naturalW, rect.height / naturalH);
    dw = naturalW * scale;
    dh = naturalH * scale;
    dx = rect.left + (rect.width - dw) / 2;
    dy = rect.top + (rect.height - dh) / 2;
  } else if (objectFit === "none") {
    dw = naturalW;
    dh = naturalH;
    dx = rect.left + (rect.width - dw) / 2;
    dy = rect.top + (rect.height - dh) / 2;
  }
  ctx.drawImage(source, dx, dy, dw, dh);
  ctx.restore();
}

async function rasterizeInlineSvg(
  svg: SVGSVGElement,
  w: number,
  h: number,
  win: Window,
  isAborted?: () => boolean,
  remainingMs = 500,
): Promise<HTMLImageElement | null> {
  if (isAborted?.() || remainingMs <= 0) return null;
  try {
    const clone = svg.cloneNode(true) as SVGSVGElement;
    clone.querySelectorAll("script, foreignObject").forEach((n) => n.remove());
    // Strip external image/use hrefs that could taint or hang the canvas.
    clone.querySelectorAll("image, use").forEach((n) => {
      for (const attr of ["href", "xlink:href"]) {
        const val = n.getAttribute(attr);
        if (val && !val.startsWith("#") && !val.startsWith("data:")) n.removeAttribute(attr);
      }
    });
    if (!clone.getAttribute("xmlns")) clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
    clone.setAttribute("width", String(Math.max(1, Math.round(w))));
    clone.setAttribute("height", String(Math.max(1, Math.round(h))));
    const cs = win.getComputedStyle(svg);
    if (!clone.getAttribute("color") && cs.color) clone.setAttribute("color", cs.color);
    const xml = new XMLSerializer().serializeToString(clone);
    const src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(xml)}`;
    const waitMs = Math.min(500, Math.max(1, remainingMs));
    const img = await new Promise<HTMLImageElement | null>((resolve) => {
      const el = new Image();
      const timer = setTimeout(() => resolve(null), waitMs);
      el.onload = () => {
        clearTimeout(timer);
        resolve(isAborted?.() ? null : el);
      };
      el.onerror = () => {
        clearTimeout(timer);
        resolve(null);
      };
      el.src = src;
    });
    return img;
  } catch {
    return null;
  }
}

function drawTextLines(ctx: CanvasRenderingContext2D, node: Text, el: Element, cs: CSSStyleDeclaration, clip: ClipRect, doc: Document): void {
  const raw = node.nodeValue ?? "";
  if (!raw.trim()) return;
  const range = doc.createRange();
  range.selectNodeContents(node);
  if (!intersectClip(clip, range.getBoundingClientRect())) return;
  const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
  if (rects.length === 0) return;

  ctx.save();
  ctx.beginPath();
  ctx.rect(clip.left, clip.top, clip.right - clip.left, clip.bottom - clip.top);
  ctx.clip();
  ctx.font = parseCssFont(cs);
  ctx.fillStyle = cs.color || "#f7f0ff";
  ctx.textBaseline = "middle";
  ctx.textAlign = "left";

  const drawSingle = (text: string, r: DOMRect) => {
    const clean = text.replace(/\s+/g, " ");
    if (!clean.trim()) return;
    ctx.fillText(clean, r.left, r.top + r.height / 2);
  };

  if (rects.length === 1) {
    if (intersectClip(clip, rects[0])) drawSingle(raw, rects[0]);
    ctx.restore();
    return;
  }

  // Group characters by line rect top coordinate for accurate wrapped text.
  const lines: Array<{ top: number; height: number; left: number; text: string }> = [];
  const step = raw.length > 500 ? 0 : 1;
  if (step === 0) {
    // Very long text node: fall back to first visible rect so capture stays snappy.
    const visible = rects[0];
    if (intersectClip(clip, visible)) drawSingle(raw.slice(0, 120), visible);
    ctx.restore();
    return;
  }
  for (let i = 0; i < raw.length; i++) {
    range.setStart(node, i);
    range.setEnd(node, i + 1);
    const cr = range.getClientRects()[0];
    if (!cr || cr.height <= 0) continue;
    const prev = lines[lines.length - 1];
    if (prev && Math.abs(prev.top - cr.top) < cr.height * 0.45) {
      prev.text += raw[i];
    } else {
      lines.push({ top: cr.top, height: cr.height, left: cr.left, text: raw[i] });
    }
  }
  void el;
  for (const line of lines) {
    if (line.top + line.height < clip.top || line.top > clip.bottom) continue;
    const clean = line.text.trim();
    if (!clean) continue;
    ctx.fillText(clean, line.left, line.top + line.height / 2);
  }
  ctx.restore();
}

function drawFormControlText(ctx: CanvasRenderingContext2D, el: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, cs: CSSStyleDeclaration, rect: DOMRect, clip: ClipRect): void {
  const inputType = el.tagName === "INPUT" ? (el as HTMLInputElement).type.toLowerCase() : "";
  if (inputType === "hidden" || inputType === "file" || inputType === "range") return;
  if (inputType === "checkbox" || inputType === "radio") {
    const checked = (el as HTMLInputElement).checked;
    ctx.save();
    ctx.strokeStyle = cs.borderTopColor || "#54428a";
    ctx.fillStyle = checked ? "#4fd6cf" : "transparent";
    ctx.lineWidth = 1.5;
    roundedRectPath(ctx, rect.left + 1, rect.top + 1, Math.max(4, rect.width - 2), Math.max(4, rect.height - 2), inputType === "radio" ? rect.width / 2 : 3);
    ctx.fill();
    ctx.stroke();
    ctx.restore();
    return;
  }
  let text = "";
  let muted = false;
  if (el.tagName === "SELECT") {
    const sel = el as HTMLSelectElement;
    text = sel.selectedOptions?.[0]?.textContent ?? sel.value ?? "";
  } else {
    const field = el as HTMLInputElement | HTMLTextAreaElement;
    if (field.value) text = field.value;
    else if (field.placeholder) {
      text = field.placeholder;
      muted = true;
    }
  }
  if (!text) return;
  const padL = parseFloat(cs.paddingLeft) || 6;
  const padR = parseFloat(cs.paddingRight) || 6;
  const padT = parseFloat(cs.paddingTop) || 4;
  const box = intersectClip(clip, {
    left: rect.left + padL,
    top: rect.top + padT,
    right: rect.right - padR,
    bottom: rect.bottom - (parseFloat(cs.paddingBottom) || 4),
  });
  if (!box) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(box.left, box.top, box.right - box.left, box.bottom - box.top);
  ctx.clip();
  ctx.font = parseCssFont(cs);
  ctx.fillStyle = muted ? "rgba(181, 165, 216, 0.72)" : cs.color || "#f7f0ff";
  ctx.textAlign = "left";
  ctx.textBaseline = el.tagName === "TEXTAREA" ? "top" : "middle";
  const fontSize = parseFloat(cs.fontSize) || 14;
  const lineHeight = parseFloat(cs.lineHeight) || fontSize * 1.3;
  if (el.tagName === "TEXTAREA") {
    const lines = text.split(/\r?\n/);
    let y = box.top;
    for (const line of lines) {
      if (y > box.bottom) break;
      ctx.fillText(line, box.left, y);
      y += lineHeight;
    }
  } else {
    ctx.fillText(text, box.left, (box.top + box.bottom) / 2);
  }
  ctx.restore();
}

function drawElementBox(ctx: CanvasRenderingContext2D, cs: CSSStyleDeclaration, rect: DOMRect, radius: number): void {
  const bg = cs.backgroundColor;
  if (!isTransparentColor(bg)) {
    ctx.save();
    roundedRectPath(ctx, rect.left, rect.top, rect.width, rect.height, radius);
    ctx.fillStyle = bg;
    ctx.fill();
    ctx.restore();
  }
  const topW = parseFloat(cs.borderTopWidth) || 0;
  const rightW = parseFloat(cs.borderRightWidth) || 0;
  const bottomW = parseFloat(cs.borderBottomWidth) || 0;
  const leftW = parseFloat(cs.borderLeftWidth) || 0;
  if (topW <= 0 && rightW <= 0 && bottomW <= 0 && leftW <= 0) return;
  if (topW === rightW && rightW === bottomW && bottomW === leftW && cs.borderTopColor === cs.borderBottomColor && !isTransparentColor(cs.borderTopColor)) {
    ctx.save();
    const half = topW / 2;
    roundedRectPath(ctx, rect.left + half, rect.top + half, Math.max(0, rect.width - topW), Math.max(0, rect.height - topW), Math.max(0, radius - half));
    ctx.strokeStyle = cs.borderTopColor;
    ctx.lineWidth = topW;
    ctx.stroke();
    ctx.restore();
    return;
  }
  ctx.save();
  if (topW > 0 && !isTransparentColor(cs.borderTopColor)) {
    ctx.fillStyle = cs.borderTopColor;
    ctx.fillRect(rect.left, rect.top, rect.width, topW);
  }
  if (bottomW > 0 && !isTransparentColor(cs.borderBottomColor)) {
    ctx.fillStyle = cs.borderBottomColor;
    ctx.fillRect(rect.left, rect.bottom - bottomW, rect.width, bottomW);
  }
  if (leftW > 0 && !isTransparentColor(cs.borderLeftColor)) {
    ctx.fillStyle = cs.borderLeftColor;
    ctx.fillRect(rect.left, rect.top, leftW, rect.height);
  }
  if (rightW > 0 && !isTransparentColor(cs.borderRightColor)) {
    ctx.fillStyle = cs.borderRightColor;
    ctx.fillRect(rect.right - rightW, rect.top, rightW, rect.height);
  }
  ctx.restore();
}

function childZIndex(node: Node, win: Window): number {
  if (node.nodeType !== 1) return 0;
  const cs = win.getComputedStyle(node as Element);
  if (cs.position === "static") return 0;
  const z = parseInt(cs.zIndex, 10);
  return Number.isFinite(z) ? z : 0;
}

/**
 * Capture the visible VibeSquad viewport into a PNG/WebP/JPEG File without getDisplayMedia.
 * Skips the bug sheet, redacts password/OTP/contenteditable/pairing-code fields, tolerates cross-origin images
 * without tainting the canvas, waits briefly for web fonts, skips offscreen subtrees that cannot paint into
 * view without spending the node budget, and enforces an overall deadline with a shared abort flag.
 */
export async function capturePageScreenshot(opts: {
  excludeSelectors?: string[];
  maxDim?: number;
  dpr?: number;
  timeoutMs?: number;
  nodeBudget?: number;
  signal?: AbortSignal;
  doc?: Document;
  win?: Window;
} = {}): Promise<File> {
  const doc = opts.doc ?? (typeof document !== "undefined" ? document : undefined);
  const win = opts.win ?? (typeof window !== "undefined" ? window : undefined);
  if (!doc || !win || !doc.body) {
    throw new Error("Screenshot isn't available here. Use Camera or Gallery instead.");
  }
  const vw = Math.max(1, Math.round(win.innerWidth || doc.documentElement.clientWidth || 390));
  const vh = Math.max(1, Math.round(win.innerHeight || doc.documentElement.clientHeight || 844));
  const maxDim = opts.maxDim ?? PHONE_BUG_MAX_DIM;
  const rawDpr = Math.max(1, opts.dpr ?? win.devicePixelRatio ?? 1);
  const scale = Math.min(rawDpr, maxDim / Math.max(vw, vh));
  const timeoutMs = Math.max(1, opts.timeoutMs ?? PHONE_BUG_CAPTURE_TIMEOUT_MS);
  const now = () => (typeof win.performance?.now === "function" ? win.performance.now() : Date.now());
  const deadline = now() + timeoutMs;

  const abortState = { aborted: Boolean(opts.signal?.aborted) };
  let rejectTimeout: ((err: Error) => void) | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    rejectTimeout = reject;
  });
  const triggerAbort = (reason: string) => {
    if (!abortState.aborted) abortState.aborted = true;
    rejectTimeout?.(new Error(PLAIN_CAPTURE_ERROR, { cause: new Error(reason) }));
  };
  const timeoutTimer = setTimeout(() => triggerAbort("Capture timed out"), timeoutMs);
  const onExternalAbort = () => triggerAbort("Capture aborted");
  if (opts.signal) {
    if (opts.signal.aborted) triggerAbort("Capture aborted");
    else opts.signal.addEventListener("abort", onExternalAbort, { once: true });
  }
  const isAborted = () => abortState.aborted || now() >= deadline;
  const checkAborted = () => {
    if (isAborted()) {
      abortState.aborted = true;
      throw new Error(PLAIN_CAPTURE_ERROR, { cause: new Error("Capture timed out") });
    }
  };

  const run = async (): Promise<File> => {
    checkAborted();

    // Wait briefly for loaded web fonts so canvas text uses them cleanly.
    if (doc.fonts?.ready) {
      const fontWait = Math.min(400, Math.max(0, deadline - now()));
      if (fontWait > 0) {
        await Promise.race([
          doc.fonts.ready.catch(() => undefined),
          new Promise<void>((r) => setTimeout(r, fontWait)),
        ]);
      }
      checkAborted();
    }

    const canvas = doc.createElement("canvas");
    canvas.width = Math.max(1, Math.round(vw * scale));
    canvas.height = Math.max(1, Math.round(vh * scale));
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      throw new Error("Screenshot isn't available here. Use Camera or Gallery instead.");
    }

    const rootBg = win.getComputedStyle(doc.body).backgroundColor;
    const htmlBg = win.getComputedStyle(doc.documentElement).backgroundColor;
    ctx.scale(scale, scale);
    ctx.fillStyle = !isTransparentColor(rootBg) ? rootBg : !isTransparentColor(htmlBg) ? htmlBg : "#140c26";
    ctx.fillRect(0, 0, vw, vh);

    const excludeSelectors = [...DEFAULT_EXCLUDE_SELECTORS, ...(opts.excludeSelectors ?? [])];
    const isExcluded = (el: Element) => excludeSelectors.some((sel) => {
      try {
        return el.matches(sel);
      } catch {
        return false;
      }
    });
    const isDrawSafe = makeTaintChecker(doc);
    const viewportClip: ClipRect = { left: 0, top: 0, right: vw, bottom: vh };
    let nodeBudget = opts.nodeBudget ?? PHONE_BUG_CAPTURE_NODE_BUDGET;
    let visitedSinceYield = 0;
    let nextYieldAt = now() + CAPTURE_YIELD_INTERVAL_MS;

    const maybeYield = async () => {
      visitedSinceYield++;
      const t = now();
      if (t >= deadline || abortState.aborted) checkAborted();
      if (visitedSinceYield >= CAPTURE_YIELD_NODES || t >= nextYieldAt) {
        visitedSinceYield = 0;
        await new Promise<void>((r) => setTimeout(r, 0));
        checkAborted();
        nextYieldAt = now() + CAPTURE_YIELD_INTERVAL_MS;
      }
    };

    const walk = async (el: Element, clips: PaintClips, parentOpacity: number): Promise<void> => {
      await maybeYield();
      if (SKIP_TAGS.has(el.tagName)) return;
      if (isExcluded(el)) return;
      const cs = win.getComputedStyle(el);
      if (cs.display === "none") return;
      const parsedOpacity = parseFloat(cs.opacity);
      const opacity = parentOpacity * Math.max(0, Math.min(1, Number.isFinite(parsedOpacity) ? parsedOpacity : 1));
      if (opacity <= 0.01) return;

      const pos = cs.position;
      const myClip = pos === "fixed" ? clips.fixed : pos === "absolute" ? clips.abs : clips.flow;
      const rect = el.getBoundingClientRect();
      const visible = cs.visibility !== "hidden" && cs.visibility !== "collapse";
      const hasBox = rect.width > 0 && rect.height > 0;
      const boxClip = hasBox && myClip ? intersectClip(myClip, rect) : null;

      const clipsX = CLIP_OVERFLOW.has(cs.overflowX);
      const clipsY = CLIP_OVERFLOW.has(cs.overflowY);
      const padClipL = cs.textOverflow === "ellipsis" ? parseFloat(cs.paddingLeft) || 0 : 0;
      const padClipR = cs.textOverflow === "ellipsis" ? parseFloat(cs.paddingRight) || 0 : 0;
      const nextFlow = !myClip
        ? null
        : (clipsX || clipsY) && hasBox
          ? intersectAxisClip(myClip, rect, clipsX, clipsY, padClipL, padClipR)
          : myClip;
      const trapsFixed = createsFixedContainingBlock(cs);
      const trapsAbs = trapsFixed || pos !== "static";
      const nextClips: PaintClips = {
        flow: nextFlow,
        abs: trapsAbs ? nextFlow : clips.abs,
        fixed: trapsFixed ? nextFlow : clips.fixed,
      };

      const isSensitive = isSensitiveCaptureElement(el);
      const paintsSelf = visible && hasBox && Boolean(boxClip);
      if (paintsSelf) {
        if (--nodeBudget < 0) {
          throw new Error(PLAIN_CAPTURE_ERROR, { cause: new Error("Capture node budget exceeded") });
        }
      }

      if (isSensitive) {
        if (paintsSelf && myClip) {
          ctx.save();
          ctx.globalAlpha = opacity;
          ctx.beginPath();
          ctx.rect(myClip.left, myClip.top, myClip.right - myClip.left, myClip.bottom - myClip.top);
          ctx.clip();
          drawRedactedBox(ctx, rect, parseRadius(cs.borderTopLeftRadius, rect.width, rect.height));
          ctx.restore();
        }
        return;
      }

      const radius = parseRadius(cs.borderTopLeftRadius, rect.width, rect.height);
      const isReplaced = el.tagName === "IMG" || el.tagName === "CANVAS" || el.tagName === "SVG" || el.tagName === "svg";
      const isForm = el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT";

      if (paintsSelf && myClip) {
        ctx.save();
        ctx.globalAlpha = opacity;
        ctx.beginPath();
        ctx.rect(myClip.left, myClip.top, myClip.right - myClip.left, myClip.bottom - myClip.top);
        ctx.clip();
        drawElementBox(ctx, cs, rect, radius);

        if (el.tagName === "IMG") {
          const img = el as HTMLImageElement;
          if (img.complete && img.naturalWidth > 0 && isDrawSafe(img)) {
            drawReplacedImage(ctx, img, img.naturalWidth, img.naturalHeight, rect, cs.objectFit || "fill", radius);
          } else if (img.getAttribute("src")) {
            drawPlaceholderBox(ctx, rect, radius, "Image");
          }
        } else if (el.tagName === "CANVAS") {
          const c = el as HTMLCanvasElement;
          if (c.width > 0 && c.height > 0 && isDrawSafe(c)) {
            drawReplacedImage(ctx, c, c.width, c.height, rect, cs.objectFit || "fill", radius);
          } else {
            drawPlaceholderBox(ctx, rect, radius, "Canvas");
          }
        } else if (el.tagName.toLowerCase() === "svg") {
          const svgImg = await rasterizeInlineSvg(el as SVGSVGElement, rect.width, rect.height, win, isAborted, deadline - now());
          checkAborted();
          if (svgImg && isDrawSafe(svgImg)) {
            drawReplacedImage(ctx, svgImg, svgImg.naturalWidth || rect.width, svgImg.naturalHeight || rect.height, rect, "contain", radius);
          }
        } else if (isForm) {
          drawFormControlText(ctx, el as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, cs, rect, myClip);
        }
        ctx.restore();
      }

      if (isReplaced || isForm) return;
      // Subtree cannot paint inside any clip (flow, absolute, or fixed): skip without counting children.
      if (!nextClips.flow && !nextClips.abs && !nextClips.fixed) return;

      const children = Array.from(el.childNodes).map((node, index) => ({
        node,
        index,
        z: childZIndex(node, win),
      }));
      if (children.length > 1) children.sort((a, b) => a.z - b.z || a.index - b.index);
      for (const { node } of children) {
        if (node.nodeType === 1) {
          await walk(node as Element, nextClips, opacity);
        } else if (node.nodeType === 3 && visible && nextClips.flow) {
          checkAborted();
          ctx.save();
          ctx.globalAlpha = opacity;
          drawTextLines(ctx, node as Text, el, cs, nextClips.flow, doc);
          ctx.restore();
        }
      }
    };

    await walk(doc.body, { flow: viewportClip, abs: viewportClip, fixed: viewportClip }, 1);
    checkAborted();
    return await encodeCanvasWithinLimit(canvas, "bug-screenshot", PHONE_BUG_MAX_BYTES, checkAborted);
  };

  try {
    return await Promise.race([run(), timeoutPromise]);
  } catch (err) {
    abortState.aborted = true;
    if (err instanceof Error && err.message === PLAIN_CAPTURE_ERROR) throw err;
    throw new Error(PLAIN_CAPTURE_ERROR, { cause: err });
  } finally {
    clearTimeout(timeoutTimer);
    opts.signal?.removeEventListener("abort", onExternalAbort);
  }
}

type FetchFn = (url: string, init?: RequestInit) => Promise<Response>;

async function postJson(f: FetchFn, url: string, body: unknown): Promise<any> {
  const r = await f(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.ok === false) throw new Error(j.error || `HTTP ${r.status}`);
  return j;
}

/** Park + attach + deliver. Resolves with the card id; a delivery failure leaves the card parked and reports `error`. */
export async function submitPhoneBug(
  args: { text: string; teamId: string; bugLaneId: string; ctx: PhoneBugContext; shots?: Blob[] },
  f: FetchFn = (u, i) => fetch(u, i),
): Promise<{ cardId: string; delivered: boolean; error?: string }> {
  const text = args.text.trim();
  if (!text) throw new Error("Describe the bug first");
  const added = await postJson(f, "/__vibesquad/inbox", {
    text: `${phoneBugStamp(args.ctx)}\n\n${text}`,
    teamId: args.teamId,
    laneId: args.bugLaneId,
    source: args.ctx.testerDeviceName ? "alpha-tester" : "phone-apk",
  });
  const cardId: string = added.added?.[0]?.id;
  if (!cardId) throw new Error("Card was not created");
  for (const shot of (args.shots ?? []).slice(0, PHONE_BUG_MAX_SHOTS)) {
    const r = await f(`/__vibesquad/inbox/attachment?cardId=${encodeURIComponent(cardId)}`, { method: "POST", headers: { "content-type": shot.type }, body: shot });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.ok === false) return { cardId, delivered: false, error: j.error || `Screenshot upload failed (HTTP ${r.status})` };
  }
  try {
    await postJson(f, "/__vibesquad/inbox/send", { cardId });
    return { cardId, delivered: true };
  } catch (e) {
    return { cardId, delivered: false, error: String((e as Error).message) };
  }
}
