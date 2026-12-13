import type { GeneratedAssetItem, Point, Size, StageTransform } from "./darkroomLogic";

export type Bbox = Point & Size;
export type Annotation = { id: string; number: number; note: string } & (
  { kind: "box"; bbox: Bbox } | { kind: "pin"; point: Point }
);
export type CropOptions = { padding?: number; pinSize?: number };
type Png = Size & { data: string; mimeType: "image/png" };

// Rects and transforms are in CSS pixels. Pass DPR only for device-pixel inputs/outputs.
export type ImageLayout = {
  stage: { left: number; top: number };
  image: Size & Partial<Point>;
  natural: Size;
  transform: StageTransform;
  dpr?: number;
};

export function screenToNatural(point: Point, { stage, image, natural, transform, dpr = 1 }: ImageLayout): Point {
  return {
    x: ((point.x / dpr - stage.left - transform.x) / transform.scale - (image.x ?? 0)) * natural.width / image.width,
    y: ((point.y / dpr - stage.top - transform.y) / transform.scale - (image.y ?? 0)) * natural.height / image.height,
  };
}

export function naturalToScreen(point: Point, { stage, image, natural, transform, dpr = 1 }: ImageLayout): Point {
  return {
    x: (stage.left + transform.x + ((image.x ?? 0) + point.x * image.width / natural.width) * transform.scale) * dpr,
    y: (stage.top + transform.y + ((image.y ?? 0) + point.y * image.height / natural.height) * transform.scale) * dpr,
  };
}

const clamp = (value: number, max: number) => Math.min(max, Math.max(0, value));

export function containsImagePoint(point: Point, image: Size): boolean {
  return point.x >= 0 && point.x <= image.width && point.y >= 0 && point.y <= image.height;
}

function boundedRect(a: Point, b: Point, image: Size): Bbox {
  const x = clamp(Math.min(a.x, b.x), image.width);
  const y = clamp(Math.min(a.y, b.y), image.height);
  return { x, y, width: clamp(Math.max(a.x, b.x), image.width) - x, height: clamp(Math.max(a.y, b.y), image.height) - y };
}

export function normalizeDragBox(start: Point, end: Point, image: Size): Bbox | undefined {
  const box = boundedRect(start, end, image);
  return box.width >= 2 && box.height >= 2 ? box : undefined;
}

export function annotationCropRect(annotation: Annotation, image: Size, { padding = 0, pinSize = 96 }: CropOptions = {}): Bbox {
  if (annotation.kind === "pin") {
    const side = Math.min(image.width, image.height, Math.max(1, Math.round(pinSize)));
    // Shift the square inwards near an edge so its dimensions stay constant.
    return {
      x: clamp(Math.round(annotation.point.x - side / 2), image.width - side),
      y: clamp(Math.round(annotation.point.y - side / 2), image.height - side),
      width: side,
      height: side,
    };
  }
  const { x, y, width, height } = annotation.bbox;
  const inset = Math.max(0, padding);
  return boundedRect(
    { x: Math.floor(x - inset), y: Math.floor(y - inset) },
    { x: Math.ceil(x + width + inset), y: Math.ceil(y + height + inset) },
    image,
  );
}

export const annotationLabel = (a: Annotation) => `#${a.number} ${a.kind === "box" ? "Box" : "Pin"}`;

function markdownText(value: string): string {
  return value.replace(/[&<>]/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" })[char]!)
    .replace(/[\\`*_[\]~]/g, "\\$&");
}

export function formatAnnotationMarkdown(assetPath: string, image: Size, annotations: readonly Annotation[], manifest?: GeneratedAssetItem): string {
  const coordinate = (value: number) => Number(value.toFixed(2));
  const entries = annotations.map((annotation) => {
    const { x, y } = annotation.kind === "box" ? annotation.bbox : annotation.point;
    const xy = `x=${coordinate(x)}, y=${coordinate(y)}`;
    const geometry = annotation.kind === "box"
      ? `bbox (${xy}, width=${coordinate(annotation.bbox.width)}, height=${coordinate(annotation.bbox.height)})`
      : `point (${xy})`;
    const note = annotation.note.trim().split(/\r?\n/).map(markdownText).join("\n  > ");
    return `- **${annotationLabel(annotation)}** · ${geometry}\n  > ${note || "(No fix note)"}`;
  });
  const header = [`**Asset:** ${markdownText(assetPath)}`, `**Natural dimensions:** ${image.width} × ${image.height} px`];
  if (manifest) {
    const { source, unit, lane, round, kind, verdict, promotedTo } = manifest;
    const context = { Source: source, Unit: unit, Lane: lane, Round: round, Kind: kind, Verdict: verdict, PromotedTo: promotedTo };
    for (const [label, value] of Object.entries(context)) {
      if (value != null && value !== "") header.push(`**${label}:** ${markdownText(String(value).replace(/[\r\n]+/g, " "))}`);
    }
  }
  return ["## Darkroom annotations", header.join("\n"), ...entries].join("\n\n");
}

function imageSize(img: HTMLImageElement): Size {
  const { naturalWidth: width, naturalHeight: height } = img;
  if (width <= 0 || height <= 0) throw new Error("Load the image before exporting annotations.");
  return { width, height };
}

function canvasContext({ width, height }: Size): CanvasRenderingContext2D {
  if (width <= 0 || height <= 0) throw new Error("The annotation crop is empty.");
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas rendering is unavailable.");
  return ctx;
}

function encodePng({ canvas }: CanvasRenderingContext2D): Png {
  let url: string;
  try {
    url = canvas.toDataURL("image/png");
  } catch (error) {
    if (error instanceof DOMException && error.name === "SecurityError") {
      throw new Error("The image origin does not allow Canvas export.", { cause: error });
    }
    throw error;
  }
  const prefix = "data:image/png;base64,";
  if (!url.startsWith(prefix)) throw new Error("Canvas could not encode this image as PNG.");
  return { data: url.slice(prefix.length), mimeType: "image/png", width: canvas.width, height: canvas.height };
}

export function renderAnnotatedOverviewPng(img: HTMLImageElement, annotations: readonly Annotation[]): Png {
  const size = imageSize(img);
  const ctx = canvasContext(size);
  ctx.drawImage(img, 0, 0, size.width, size.height);
  const font = Math.max(10, Math.round(Math.min(size.width, size.height) * 0.035));
  const accent = "#4ff4e4";
  const ink = "#140c26";
  ctx.font = `bold ${font}px system-ui`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  for (const annotation of annotations) {
    const { x, y } = annotation.kind === "box" ? annotation.bbox : annotation.point;
    if (annotation.kind === "box") {
      const { width, height } = annotation.bbox;
      ctx.strokeStyle = ink;
      ctx.lineWidth = 4;
      ctx.strokeRect(x, y, width, height);
      ctx.strokeStyle = accent;
      ctx.lineWidth = 2;
      ctx.strokeRect(x, y, width, height);
    }
    const label = String(annotation.number);
    const radius = Math.ceil(Math.max(font * 0.8, ctx.measureText(label).width / 2 + 3));
    const cx = Math.max(radius, Math.min(size.width - radius, x));
    const cy = Math.max(radius, Math.min(size.height - radius, y));
    if (annotation.kind === "pin") {
      ctx.strokeStyle = ink;
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(x, y);
      ctx.lineTo(cx, cy);
      ctx.stroke();
      ctx.fillStyle = accent;
      ctx.fillRect(x - 2, y - 2, 4, 4);
    }
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.fillStyle = accent;
    ctx.fill();
    ctx.strokeStyle = ink;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.fillStyle = ink;
    ctx.fillText(label, cx, cy);
  }
  return encodePng(ctx);
}

function renderCrop(img: HTMLImageElement, crop: Bbox, size: Size): Png {
  const ctx = canvasContext(size);
  ctx.drawImage(img, crop.x, crop.y, crop.width, crop.height, 0, 0, size.width, size.height);
  return encodePng(ctx);
}

export function renderAnnotationCropPng(img: HTMLImageElement, annotation: Annotation, opts?: CropOptions): Png {
  const rect = annotationCropRect(annotation, imageSize(img), opts);
  return renderCrop(img, rect, rect);
}

export function renderAnnotationThumbnail(img: HTMLImageElement, annotation: Annotation): string {
  const rect = annotationCropRect(annotation, imageSize(img));
  const scale = Math.min(1, 144 / Math.max(rect.width, rect.height));
  const { data } = renderCrop(img, rect, {
    width: Math.max(1, Math.round(rect.width * scale)),
    height: Math.max(1, Math.round(rect.height * scale)),
  });
  return `data:image/png;base64,${data}`;
}

export function buildDarkroomExportPayload(img: HTMLImageElement, assetPath: string, annotations: readonly Annotation[], manifest?: GeneratedAssetItem) {
  return {
    markdown: formatAnnotationMarkdown(assetPath, imageSize(img), annotations, manifest),
    overview: renderAnnotatedOverviewPng(img, annotations),
    crops: annotations.map((annotation) => ({
      id: annotation.id, number: annotation.number, kind: annotation.kind, label: annotationLabel(annotation),
      ...renderAnnotationCropPng(img, annotation),
    })),
  };
}
