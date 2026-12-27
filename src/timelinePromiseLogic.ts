// Pure logic and contract types for the Timeline Promise views (Map & Donut).
// Zero React dependencies so node tests can import directly.

export const TIMELINE_PROMISES_PATH = "/__vibesquad/timeline-promises";
export const PROMISE_VIEW_KEY = "vs.timeline.promiseView.v1";
export const PROMISE_VIEW_KEY_V2 = "vs.timeline.promiseView.v2";
export const PROMISE_SORT_KEY = "vs.timeline.promiseSort.v1";
export const PROMISE_REFRESH_MS = 10_000;

export type TimelinePromiseViewMode = "map" | "donut" | "timeline" | "floor";
export type TimelineOtherViewMode = "features" | "board" | "waves";
export type TimelineViewSelection = TimelinePromiseViewMode | TimelineOtherViewMode;
export type TimelinePromiseSortMode = "order" | "closest" | "recent" | "working";

export const PROMISE_SORT_OPTIONS: readonly { id: TimelinePromiseSortMode; label: string }[] = [
  { id: "order", label: "Our order" },
  { id: "closest", label: "Closest to done" },
  { id: "recent", label: "Recently changed" },
  { id: "working", label: "Being worked on" },
];

export type PromiseGroup = {
  id: string;
  title: string;
};

export type PromisePieceEvidence = {
  kind: "merge" | "manual";
  at: string;
  commit?: string;
};

export type PromisePiece = {
  id: string;
  text: string;
  done: boolean;
  evidence?: PromisePieceEvidence;
};

export type PromiseWorker = {
  agentId: string;
  title: string;
};

export type PromiseLastChange = {
  at: string;
  commit: string;
  title: string;
};

export type PromisePart = {
  id: string;
  title: string;
  groupId: string;
  image: string | null;
  features?: string[];
  paths?: string[];
  pieces: PromisePiece[];
  ready: boolean;
  working: PromiseWorker[];
  lastChange?: PromiseLastChange;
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

export type PromiseGitStatus = {
  stale: true;
  asOf: string | null;
  reason?: "stale" | "git-failed" | "fetch-failed";
};

export type TimelinePromisesParseResult =
  | { kind: "ok"; promises: TimelinePromise[]; workingUnavailable?: boolean; gitStatus?: PromiseGitStatus }
  | { kind: "absent" }
  | { kind: "error"; message: string };

type StorageLike = Pick<Storage, "getItem" | "setItem"> | null | undefined;

const VALID_SELECTIONS = new Set<string>(["map", "donut", "timeline", "floor", "features", "board", "waves"]);

/** Read the saved desktop Timeline view selection. Devices with only legacy v1 keys open on Floor once, then remember what is picked. */
export function readTimelineViewSelection(store: StorageLike): TimelineViewSelection {
  try {
    const raw = store?.getItem(PROMISE_VIEW_KEY_V2);
    if (raw && VALID_SELECTIONS.has(raw)) return raw as TimelineViewSelection;
  } catch {
    // storage may be unavailable
  }
  return "floor";
}

export function writeTimelineViewSelection(store: StorageLike, selection: TimelineViewSelection): void {
  try {
    store?.setItem(PROMISE_VIEW_KEY_V2, selection);
  } catch {
    // storage may be unavailable
  }
}

export function readPromiseViewMode(store: StorageLike): TimelinePromiseViewMode {
  const sel = readTimelineViewSelection(store);
  if (sel === "features" || sel === "board" || sel === "waves") return "timeline";
  return sel;
}

export function writePromiseViewMode(store: StorageLike, mode: TimelinePromiseViewMode): void {
  writeTimelineViewSelection(store, mode);
}

export function readPromiseSortMode(store: StorageLike): TimelinePromiseSortMode {
  try {
    const raw = store?.getItem(PROMISE_SORT_KEY);
    if (raw === "order" || raw === "closest" || raw === "recent" || raw === "working") return raw;
  } catch {
    // storage may be unavailable
  }
  return "order";
}

export function writePromiseSortMode(store: StorageLike, sort: TimelinePromiseSortMode): void {
  try {
    store?.setItem(PROMISE_SORT_KEY, sort);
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

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeEvidence(raw: unknown): PromisePieceEvidence | undefined {
  if (!isPlainObject(raw)) return undefined;
  const kind = typeof raw.kind === "string" ? raw.kind.trim() : "";
  if (kind !== "merge" && kind !== "manual") return undefined;
  if (typeof raw.at !== "string") return undefined;
  const at = raw.at.trim();
  if (parseTimestampMs(at) === null) return undefined;
  const commit = typeof raw.commit === "string" && raw.commit.trim() ? raw.commit.trim() : undefined;
  return commit ? { kind, at, commit } : { kind, at };
}

function normalizeLastChange(raw: unknown): PromiseLastChange | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (typeof raw.at !== "string" || typeof raw.commit !== "string") return undefined;
  const at = raw.at.trim();
  const commit = raw.commit.trim();
  if (!commit || parseTimestampMs(at) === null) return undefined;
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  return { at, commit, title };
}

function normalizeStringList(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
  return out.length ? out : undefined;
}

function normalizePiece(raw: unknown, idx: number): PromisePiece | null {
  if (!isPlainObject(raw)) return null;
  if (raw.text !== undefined && typeof raw.text !== "string") return null;
  const text = asString(raw.text).trim();
  if (!text) return null;
  const id = asString(raw.id).trim() || `piece-${idx}`;
  const evidence = normalizeEvidence(raw.evidence);
  return { id, text, done: Boolean(raw.done), ...(evidence ? { evidence } : {}) };
}

function normalizeWorker(raw: unknown, idx: number): PromiseWorker | null {
  if (!isPlainObject(raw)) return null;
  if (raw.agentId !== undefined && typeof raw.agentId !== "string") return null;
  if (raw.title !== undefined && typeof raw.title !== "string") return null;
  const agentId = asString(raw.agentId).trim() || `worker-${idx}`;
  const title = asString(raw.title).trim() || agentId;
  return { agentId, title };
}

function normalizePart(raw: unknown, idx: number): PromisePart | null {
  if (!isPlainObject(raw)) return null;
  if (!Array.isArray(raw.pieces) || !Array.isArray(raw.working)) return null;
  const pieces: PromisePiece[] = [];
  for (let i = 0; i < raw.pieces.length; i += 1) {
    const piece = normalizePiece(raw.pieces[i], i);
    if (!piece) return null;
    pieces.push(piece);
  }
  const working: PromiseWorker[] = [];
  for (let i = 0; i < raw.working.length; i += 1) {
    const worker = normalizeWorker(raw.working[i], i);
    if (!worker) return null;
    working.push(worker);
  }
  const id = asString(raw.id).trim() || `part-${idx}`;
  const title = asString(raw.title).trim() || id;
  const groupId = asString(raw.groupId).trim();
  const image = typeof raw.image === "string" && raw.image.trim() ? raw.image.trim() : null;
  const features = normalizeStringList(raw.features);
  const paths = normalizeStringList(raw.paths);
  const lastChange = normalizeLastChange(raw.lastChange);
  return {
    id,
    title,
    groupId,
    image,
    ...(features ? { features } : {}),
    ...(paths ? { paths } : {}),
    pieces,
    ready: Boolean(raw.ready),
    working,
    ...(lastChange ? { lastChange } : {}),
  };
}

function normalizeGroup(raw: unknown, idx: number): PromiseGroup | null {
  if (!isPlainObject(raw)) return null;
  if (raw.id !== undefined && typeof raw.id !== "string") return null;
  if (raw.title !== undefined && typeof raw.title !== "string") return null;
  const id = asString(raw.id).trim() || `group-${idx}`;
  const title = asString(raw.title).trim() || id;
  return { id, title };
}

function normalizePromise(raw: unknown, idx: number): TimelinePromise | null {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== "string" || typeof raw.title !== "string") return null;
  const id = raw.id.trim();
  const title = raw.title.trim();
  if (!id || !title) return null;
  if (!Array.isArray(raw.groups) || !Array.isArray(raw.parts)) return null;
  const groups: PromiseGroup[] = [];
  for (let i = 0; i < raw.groups.length; i += 1) {
    const group = normalizeGroup(raw.groups[i], i);
    if (!group) return null;
    groups.push(group);
  }
  const parts: PromisePart[] = [];
  for (let i = 0; i < raw.parts.length; i += 1) {
    const part = normalizePart(raw.parts[i], i);
    if (!part) return null;
    parts.push(part);
  }
  return {
    id,
    title,
    detail: asString(raw.detail).trim(),
    order: asFiniteNumber(raw.order, idx),
    groups,
    parts,
    updatedAt: asString(raw.updatedAt),
  };
}

function normalizeGitStatus(raw: unknown): PromiseGitStatus | undefined {
  if (!isPlainObject(raw) || raw.stale !== true) return undefined;
  const asOfRaw = typeof raw.asOf === "string" ? raw.asOf.trim() : "";
  const asOf = asOfRaw && parseTimestampMs(asOfRaw) !== null ? asOfRaw : null;
  const reason = raw.reason === "stale" || raw.reason === "git-failed" || raw.reason === "fetch-failed"
    ? raw.reason
    : undefined;
  return reason ? { stale: true, asOf, reason } : { stale: true, asOf };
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
  if (!isPlainObject(parsed) || !Array.isArray(parsed.promises)) {
    return { kind: "error", message: "Could not load promises." };
  }
  const rawList = parsed.promises;
  const normalized: { item: TimelinePromise; i: number }[] = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = normalizePromise(rawList[i], i);
    if (!item) {
      return { kind: "error", message: "Could not load promises." };
    }
    normalized.push({ item, i });
  }
  const promises = normalized
    .sort((a, b) => a.item.order - b.item.order || a.i - b.i)
    .map((x) => x.item);
  const gitStatus = normalizeGitStatus(parsed.gitStatus);
  return {
    kind: "ok",
    promises,
    ...(parsed.workingUnavailable === true ? { workingUnavailable: true } : {}),
    ...(gitStatus ? { gitStatus } : {}),
  };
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

const ET_TIME_ZONE = "America/New_York";

const etDayKeyFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: ET_TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const etClockFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: ET_TIME_ZONE,
  hour: "numeric",
  minute: "2-digit",
  hour12: true,
});

const etClockSecFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: ET_TIME_ZONE,
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
  hour12: true,
});

const etMonthDayFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: ET_TIME_ZONE,
  month: "short",
  day: "numeric",
});

const etMonthDayYearFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: ET_TIME_ZONE,
  month: "short",
  day: "numeric",
  year: "numeric",
});

export function formatEasternTime(value: string | number | null | undefined, nowMs = Date.now()): string | null {
  const ms = parseTimestampMs(value);
  if (ms === null) return null;
  const date = new Date(ms);
  const now = new Date(nowMs);
  const clock = etClockFmt.format(date);
  const dateKey = etDayKeyFmt.format(date);
  const nowKey = etDayKeyFmt.format(now);
  if (dateKey === nowKey) return `${clock} ET`;
  const dateYear = dateKey.slice(-4);
  const nowYear = nowKey.slice(-4);
  const dayLabel = dateYear === nowYear ? etMonthDayFmt.format(date) : etMonthDayYearFmt.format(date);
  return `${dayLabel}, ${clock} ET`;
}

export function formatEasternClockWithSeconds(value: string | number | null | undefined): string | null {
  const ms = parseTimestampMs(value);
  if (ms === null) return null;
  return `${etClockSecFmt.format(new Date(ms))} ET`;
}

const MERGE_PREFIX_RE = /^Merge\s+(?:branch\s+['"][^'"]+['"]|\S+?):\s*/i;
const TRAILING_TAG_RE = /\s*\((?:@[a-z0-9._-]+|idea-\d+)(?:\s+(?:@[a-z0-9._-]+|idea-\d+))*\)\s*$/i;

export function cleanChangeTitle(raw: string | null | undefined): string {
  if (typeof raw !== "string") return "";
  let text = raw.trim();
  if (!text) return "";
  text = text.replace(MERGE_PREFIX_RE, "");
  text = text.replace(TRAILING_TAG_RE, "");
  return text.replace(/\s+/g, " ").trim();
}

export function lastChangeDisplay(
  lastChange: PromiseLastChange | null | undefined,
  nowMs = Date.now(),
): { time: string; title: string } | null {
  if (!lastChange) return null;
  const time = formatEasternTime(lastChange.at, nowMs);
  if (!time) return null;
  return { time, title: cleanChangeTitle(lastChange.title) };
}

export function pieceEvidenceLabel(
  piece: Pick<PromisePiece, "done" | "evidence">,
  nowMs = Date.now(),
): string | null {
  if (!piece.done) return null;
  const ev = piece.evidence;
  if (ev?.kind === "merge") {
    const time = formatEasternTime(ev.at, nowMs);
    if (time) return `Finished ${time}`;
  } else if (ev?.kind === "manual") {
    const time = formatEasternTime(ev.at, nowMs);
    if (time) return `Marked done by hand ${time}`;
    return "Marked done by hand";
  }
  return "Marked done, no record of when";
}

export function workerNamesText(part: Pick<PromisePart, "working">): string {
  if (!part.working.length) return "";
  return `Working: ${part.working.map((w) => w.title).join(", ")}`;
}

export function partAccessibleLabel(part: PromisePart, workingUnavailable = false): string {
  const { done, total } = countDonePieces(part.pieces);
  const state = part.ready ? "Ready to check" : `Not ready, ${missingPiecesText(part)}`;
  const pieceText = total > 0 ? `${done} of ${total} pieces done` : "no pieces listed";
  const workingText = workingUnavailable
    ? ", could not load who is working"
    : part.working.length > 0
      ? `, ${part.working.length} ${part.working.length === 1 ? "agent" : "agents"} working (${part.working.map((w) => w.title).join(", ")})`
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

const PART_IMAGE_PATH_RE = /^\/ui\/promise\/([A-Za-z0-9._-]+)$/;

/** Safe thumbnail URL: accepts only same-origin /ui/promise/<[A-Za-z0-9._-]+> paths (rejecting dot-only names). */
export function safePartImageUrl(image: string | null | undefined): string | null {
  if (!image) return null;
  const trimmed = image.trim();
  if (!trimmed) return null;
  const match = PART_IMAGE_PATH_RE.exec(trimmed);
  if (!match) return null;
  const filename = match[1];
  if (/^\.+$/.test(filename)) return null;
  return trimmed;
}

export const DONUT_LIST_THRESHOLD = 18;

export function donutUsesListLabels(partCount: number): boolean {
  return partCount > DONUT_LIST_THRESHOLD;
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

function partWorkingCount(part: Partial<PromisePart> | null | undefined): number {
  return Array.isArray(part?.working) ? part.working.length : 0;
}

export function countWorkingParts(parts: readonly PromisePart[]): number {
  if (!Array.isArray(parts)) return 0;
  let n = 0;
  for (const p of parts) {
    if (partWorkingCount(p) > 0) n += 1;
  }
  return n;
}

export function countWorkingAgents(parts: readonly PromisePart[]): number {
  if (!Array.isArray(parts)) return 0;
  let n = 0;
  for (const p of parts) {
    n += partWorkingCount(p);
  }
  return n;
}

export function filterPromises(
  promises: readonly TimelinePromise[],
  query: string,
): TimelinePromise[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...promises];
  return promises.filter((p) => {
    const title = typeof p.title === "string" ? p.title.toLowerCase() : "";
    const detail = typeof p.detail === "string" ? p.detail.toLowerCase() : "";
    return title.includes(q) || detail.includes(q);
  });
}

export function promiseCompletionRatio(parts: readonly PromisePart[]): number {
  const { ready, total } = countReadyParts(parts);
  if (total === 0) return -1;
  return ready / total;
}

export function promiseLastChangedMs(promise: Pick<TimelinePromise, "updatedAt" | "parts">): number | null {
  let best: number | null = parseTimestampMs(promise.updatedAt);
  for (const part of promise.parts) {
    const lc = parseTimestampMs(part.lastChange?.at);
    if (lc !== null && (best === null || lc > best)) best = lc;
    for (const piece of part.pieces) {
      const ev = parseTimestampMs(piece.evidence?.at);
      if (ev !== null && (best === null || ev > best)) best = ev;
    }
  }
  return best;
}

export function sortPromises(
  promises: readonly TimelinePromise[],
  sort: TimelinePromiseSortMode,
  opts?: { workingUnavailable?: boolean },
): TimelinePromise[] {
  const useWorking = sort === "working" && !opts?.workingUnavailable;
  const indexed = promises.map((p, i) => ({
    p,
    i,
    ratio: sort === "closest" ? promiseCompletionRatio(p.parts) : 0,
    recentMs: sort === "recent" ? promiseLastChangedMs(p) : null,
    workingParts: useWorking ? countWorkingParts(p.parts) : 0,
    workingAgents: useWorking ? countWorkingAgents(p.parts) : 0,
  }));

  indexed.sort((a, b) => {
    if (sort === "closest") {
      if (b.ratio !== a.ratio) return b.ratio - a.ratio;
    } else if (sort === "recent") {
      if (a.recentMs !== null && b.recentMs === null) return -1;
      if (a.recentMs === null && b.recentMs !== null) return 1;
      if (a.recentMs !== null && b.recentMs !== null && b.recentMs !== a.recentMs) {
        return b.recentMs - a.recentMs;
      }
    } else if (useWorking) {
      if (b.workingParts !== a.workingParts) return b.workingParts - a.workingParts;
      if (b.workingAgents !== a.workingAgents) return b.workingAgents - a.workingAgents;
    }
    return a.p.order - b.p.order || a.i - b.i;
  });

  return indexed.map((x) => x.p);
}

export function promiseSummaryLine(
  promise: Pick<TimelinePromise, "parts">,
  workingUnavailable = false,
): string {
  const { ready, total } = countReadyParts(promise.parts);
  if (total === 0) return "No parts listed";
  const workingParts = workingUnavailable ? 0 : countWorkingParts(promise.parts);
  if (workingParts > 0) return `${workingParts} being worked on`;
  if (ready === total) return "All ready to check";
  const openParts = promise.parts.filter((p) => !p.ready);
  if (openParts.length === 1) return `Still open: ${openParts[0].title}`;
  const preview = openParts.slice(0, 2).map((p) => p.title).join(", ");
  return openParts.length > 2 ? `${openParts.length} open: ${preview}…` : `${openParts.length} open: ${preview}`;
}
