// Pure logic and contract types for the Timeline Promise views (Map & Donut).
// Zero React dependencies so node tests can import directly.

export const TIMELINE_PROMISES_PATH = "/__vibesquad/timeline-promises";
export const PROMISE_VIEW_KEY = "vs.timeline.promiseView.v1";

export type TimelinePromiseViewMode = "map" | "donut" | "timeline";

export type PromiseGroup = {
  id: string;
  title: string;
};

export type PromisePiece = {
  id: string;
  text: string;
  done: boolean;
};

export type PromiseWorker = {
  agentId: string;
  title: string;
};

export type PromisePart = {
  id: string;
  title: string;
  groupId: string;
  image: string | null;
  pieces: PromisePiece[];
  ready: boolean;
  working: PromiseWorker[];
};

export type TimelinePromise = {
  id: string;
  title: string;
  detail: string;
  order: number;
  groups: PromiseGroup[];
  parts: PromisePart[];
  updatedAt: string;
};

export type TimelinePromisesParseResult =
  | { kind: "ok"; promises: TimelinePromise[] }
  | { kind: "absent" }
  | { kind: "error"; message: string };

type StorageLike = Pick<Storage, "getItem" | "setItem"> | null | undefined;

export function readPromiseViewMode(store: StorageLike): TimelinePromiseViewMode {
  try {
    const raw = store?.getItem(PROMISE_VIEW_KEY);
    if (raw === "map" || raw === "donut" || raw === "timeline") return raw;
  } catch {
    // storage may be unavailable
  }
  return "map";
}

export function writePromiseViewMode(store: StorageLike, mode: TimelinePromiseViewMode): void {
  try {
    store?.setItem(PROMISE_VIEW_KEY, mode);
  } catch {
    // storage may be unavailable
  }
}

function asString(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v : fallback;
}

function asFiniteNumber(v: unknown, fallback = 0): number {
  return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function normalizePiece(raw: unknown, idx: number): PromisePiece | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = asString(r.id).trim() || `piece-${idx}`;
  const text = asString(r.text).trim();
  if (!text) return null;
  return { id, text, done: Boolean(r.done) };
}

function normalizeWorker(raw: unknown, idx: number): PromiseWorker | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const agentId = asString(r.agentId).trim() || `worker-${idx}`;
  const title = asString(r.title).trim() || agentId;
  return { agentId, title };
}

function normalizePart(raw: unknown, idx: number): PromisePart | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = asString(r.id).trim() || `part-${idx}`;
  const title = asString(r.title).trim() || id;
  const groupId = asString(r.groupId).trim();
  const image = typeof r.image === "string" && r.image.trim() ? r.image.trim() : null;
  const pieces = Array.isArray(r.pieces)
    ? r.pieces.map((p, i) => normalizePiece(p, i)).filter((p): p is PromisePiece => p !== null)
    : [];
  const working = Array.isArray(r.working)
    ? r.working.map((w, i) => normalizeWorker(w, i)).filter((w): w is PromiseWorker => w !== null)
    : [];
  return {
    id,
    title,
    groupId,
    image,
    pieces,
    ready: Boolean(r.ready),
    working,
  };
}

function normalizeGroup(raw: unknown, idx: number): PromiseGroup | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = asString(r.id).trim() || `group-${idx}`;
  const title = asString(r.title).trim() || id;
  return { id, title };
}

function normalizePromise(raw: unknown, idx: number): TimelinePromise | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const id = asString(r.id).trim();
  const title = asString(r.title).trim();
  if (!id || !title) return null;
  const groups = Array.isArray(r.groups)
    ? r.groups.map((g, i) => normalizeGroup(g, i)).filter((g): g is PromiseGroup => g !== null)
    : [];
  const parts = Array.isArray(r.parts)
    ? r.parts.map((p, i) => normalizePart(p, i)).filter((p): p is PromisePart => p !== null)
    : [];
  return {
    id,
    title,
    detail: asString(r.detail).trim(),
    order: asFiniteNumber(r.order, idx),
    groups,
    parts,
    updatedAt: asString(r.updatedAt),
  };
}

export function parseTimelinePromisesResponse(
  status: number,
  contentType: string,
  bodyText: string,
): TimelinePromisesParseResult {
  if (status === 404) return { kind: "absent" };
  if (status < 200 || status >= 300) {
    return { kind: "error", message: "Could not load promises." };
  }
  const ct = (contentType || "").toLowerCase();
  if (!ct.includes("json")) {
    // Static SPA fallback servers return index.html (text/html) for unknown API routes.
    return { kind: "absent" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return { kind: "error", message: "Could not load promises." };
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as { promises?: unknown }).promises)) {
    return { kind: "error", message: "Could not load promises." };
  }
  const rawList = (parsed as { promises: unknown[] }).promises;
  const promises = rawList
    .map((item, i) => ({ item: normalizePromise(item, i), i }))
    .filter((x): x is { item: TimelinePromise; i: number } => x.item !== null)
    .sort((a, b) => a.item.order - b.item.order || a.i - b.i)
    .map((x) => x.item);
  return { kind: "ok", promises };
}

export function countReadyParts(parts: readonly PromisePart[]): { ready: number; total: number } {
  let ready = 0;
  for (const p of parts) {
    if (p.ready) ready += 1;
  }
  return { ready, total: parts.length };
}

export function formatPartsCount(parts: readonly PromisePart[]): string {
  const { ready, total } = countReadyParts(parts);
  return `${ready} of ${total}`;
}

export function countDonePieces(pieces: readonly PromisePiece[]): { done: number; total: number } {
  let done = 0;
  for (const piece of pieces) {
    if (piece.done) done += 1;
  }
  return { done, total: pieces.length };
}

export function partDoneShare(part: Pick<PromisePart, "pieces" | "ready">): number {
  const { done, total } = countDonePieces(part.pieces);
  if (total === 0) return part.ready ? 1 : 0;
  return Math.max(0, Math.min(1, done / total));
}

export function missingPiecesText(part: Pick<PromisePart, "pieces" | "ready">): string {
  if (part.ready) return "Ready to check";
  const open = part.pieces.filter((p) => !p.done).map((p) => p.text.trim()).filter(Boolean);
  if (open.length === 0) return "Not ready yet";
  return open.join(" · ");
}

export function groupStatusLabel(parts: readonly PromisePart[]): { text: string; allReady: boolean } {
  if (parts.length === 0) return { text: "No parts", allReady: false };
  const { ready, total } = countReadyParts(parts);
  if (ready === total) return { text: "All ready", allReady: true };
  return { text: `${ready} of ${total} ready`, allReady: false };
}

export function partAccessibleLabel(part: PromisePart): string {
  const { done, total } = countDonePieces(part.pieces);
  const state = part.ready ? "Ready to check" : `Not ready, ${missingPiecesText(part)}`;
  const pieceText = total > 0 ? `${done} of ${total} pieces done` : "no pieces listed";
  const workingText = part.working.length > 0
    ? `, ${part.working.length} ${part.working.length === 1 ? "agent" : "agents"} working`
    : "";
  return `${part.title}, ${state}, ${pieceText}${workingText}`;
}

/** First selection: the first part being worked on, else the first not ready, else the first part. */
export function defaultSelectedPartId(promise: TimelinePromise | null | undefined): string | null {
  if (!promise || !promise.parts.length) return null;
  const working = promise.parts.find((p) => p.working.length > 0);
  if (working) return working.id;
  const notReady = promise.parts.find((p) => !p.ready);
  if (notReady) return notReady.id;
  return promise.parts[0].id;
}

export type PromiseGroupWithParts = {
  id: string;
  title: string;
  parts: PromisePart[];
  allReady: boolean;
  statusText: string;
};

export function promiseGroupsWithParts(promise: TimelinePromise): PromiseGroupWithParts[] {
  const buckets = new Map<string, PromisePart[]>();
  const knownIds = new Set(promise.groups.map((g) => g.id));
  for (const g of promise.groups) buckets.set(g.id, []);
  const orphanParts: PromisePart[] = [];
  for (const part of promise.parts) {
    if (knownIds.has(part.groupId)) {
      buckets.get(part.groupId)!.push(part);
    } else {
      orphanParts.push(part);
    }
  }
  const result: PromiseGroupWithParts[] = [];
  for (const g of promise.groups) {
    const parts = buckets.get(g.id) ?? [];
    const { text, allReady } = groupStatusLabel(parts);
    result.push({ id: g.id, title: g.title, parts, allReady, statusText: text });
  }
  if (orphanParts.length > 0) {
    const { text, allReady } = groupStatusLabel(orphanParts);
    result.push({ id: "__other", title: "Other", parts: orphanParts, allReady, statusText: text });
  }
  return result;
}

/** Safe thumbnail URL: keeps root-relative or http(s) URLs; rejects javascript:/data: etc. */
export function safePartImageUrl(image: string | null | undefined): string | null {
  if (!image) return null;
  const trimmed = image.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("/")) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  return null;
}

export type DonutSliceGeometry = {
  part: PromisePart;
  index: number;
  startAngle: number;
  endAngle: number;
  midAngle: number;
  share: number;
  outerPath: string;
  fillPath: string;
  spriteX: number;
  spriteY: number;
  labelX: number;
  labelY: number;
  labelAlign: "left" | "center" | "right";
};

function polar(cx: number, cy: number, r: number, angle: number): [number, number] {
  return [cx + r * Math.cos(angle), cy + r * Math.sin(angle)];
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function annularWedgePath(cx: number, cy: number, rIn: number, rOut: number, startAngle: number, endAngle: number): string {
  const sweep = endAngle - startAngle;
  if (sweep <= 0 || rOut <= rIn) return "";
  const clampedEnd = sweep >= Math.PI * 2 ? startAngle + Math.PI * 2 - 0.0001 : endAngle;
  const largeArc = clampedEnd - startAngle > Math.PI ? 1 : 0;
  const [x0, y0] = polar(cx, cy, rOut, startAngle);
  const [x1, y1] = polar(cx, cy, rOut, clampedEnd);
  const [x2, y2] = polar(cx, cy, rIn, clampedEnd);
  const [x3, y3] = polar(cx, cy, rIn, startAngle);
  return [
    `M ${round2(x0)} ${round2(y0)}`,
    `A ${round2(rOut)} ${round2(rOut)} 0 ${largeArc} 1 ${round2(x1)} ${round2(y1)}`,
    `L ${round2(x2)} ${round2(y2)}`,
    `A ${round2(rIn)} ${round2(rIn)} 0 ${largeArc} 0 ${round2(x3)} ${round2(y3)}`,
    "Z",
  ].join(" ");
}

export function buildDonutSlices(
  parts: readonly PromisePart[],
  opts: {
    cx: number;
    cy: number;
    rInner: number;
    rOuter: number;
    labelRadius: number;
    gapRad?: number;
  },
): DonutSliceGeometry[] {
  const n = parts.length;
  if (n === 0) return [];
  const { cx, cy, rInner, rOuter, labelRadius } = opts;
  const gapRad = n === 1 ? 0 : (opts.gapRad ?? 0.045);
  const step = (Math.PI * 2) / n;
  const startBase = -Math.PI / 2;

  return parts.map((part, index) => {
    const rawStart = startBase + index * step;
    const rawEnd = rawStart + step;
    const halfGap = Math.min(gapRad / 2, step * 0.22);
    const startAngle = rawStart + halfGap;
    const endAngle = rawEnd - halfGap;
    const midAngle = (startAngle + endAngle) / 2;
    const share = partDoneShare(part);
    const rFill = rInner + (rOuter - rInner) * share;
    const spriteR = (rInner + rOuter) / 2;
    const [spriteX, spriteY] = polar(cx, cy, spriteR, midAngle);
    const [labelX, labelY] = polar(cx, cy, labelRadius, midAngle);
    const cos = Math.cos(midAngle);
    const labelAlign: "left" | "center" | "right" = cos > 0.06 ? "left" : cos < -0.06 ? "right" : "center";
    return {
      part,
      index,
      startAngle,
      endAngle,
      midAngle,
      share,
      outerPath: annularWedgePath(cx, cy, rInner, rOuter, startAngle, endAngle),
      fillPath: share > 0 ? annularWedgePath(cx, cy, rInner, rFill, startAngle, endAngle) : "",
      spriteX: round2(spriteX),
      spriteY: round2(spriteY),
      labelX: round2(labelX),
      labelY: round2(labelY),
      labelAlign,
    };
  });
}

export function otherPromisesOf(promises: readonly TimelinePromise[], activeId: string | null): TimelinePromise[] {
  return promises.filter((p) => p.id !== activeId);
}
