import { notifyBugsHits } from "./shellV2BugsHits.ts";
import type { ReturnDigest, ReturnPlayable, ReturnProject } from "./returnDigest";

export type TryBuild = { versionId: string; label: string; href: string; commit?: string };
/** A ready build with what the return digest knows about it, for the final-mock Try page. */
export type TryBuildEntry = TryBuild & { createdAt: string; keptRefs: string[]; branch: string | null; fixes: string[] };
/** Where the build says the owner is. Only builds served by VibeSquad say so. */
export type TryPlace = { place: string; scroll: [number, number] };
/** Something the owner could try: a line of work, started or not. */
export type TryOption = {
  ref: string; title: string; updatedAt: string; landed?: boolean; state: "ready" | "building" | "running" | "failed";
  error?: string; versionId?: string; behind?: number; behindUnknown?: boolean; behindBase?: number; behindBaseUnknown?: boolean; nextFixes?: string[]; startedAt?: string;
};
export type TryTag = { clickedPoint: { x: number; y: number }; viewport: { w: number; h: number } };

export function selectTryBuild(digest: ReturnDigest, projectId: string): TryBuild | null {
  if (!Array.isArray(digest?.projects) || digest.registryFault) throw new Error("Playable results unavailable");
  const results = digest.projects.find(project => project.projectId.toLowerCase() === projectId.toLowerCase())?.playable ?? [];
  // The digest lists newest versions first. Only a ready version can resolve to a commit in Riff intake.
  for (const result of results) {
    const build = playableBuild(result);
    if (build) return build;
  }
  return null;
}

function playableBuild(result: ReturnPlayable): TryBuild | null {
  if (result.kind !== "version" || result.status !== "ready" || !result.href
    || !/^pv_[a-z0-9_-]{6,32}$/.test(result.versionId)) return null;
  try {
    const url = new URL(result.href);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) {
      return { versionId: result.versionId, label: result.label, href: url.href };
    }
  } catch {
    // An obsolete or malformed registry link cannot serve as a preview.
  }
  return null;
}

/** Every playable build, newest first, by the same rules as selectTryBuild. */
export function listTryBuilds(digest: ReturnDigest, projectId: string): TryBuildEntry[] {
  if (!Array.isArray(digest?.projects) || digest.registryFault) throw new Error("Playable results unavailable");
  const results = digest.projects.find(project => project.projectId.toLowerCase() === projectId.toLowerCase())?.playable ?? [];
  return results.flatMap(result => {
    const build = playableBuild(result);
    if (!build || result.kind !== "version") return [];
    const keptRefs = (result.verdicts ?? []).filter(verdict => verdict.kind === "keep" && verdict.status === "active")
      .flatMap(verdict => verdict.objectRef ? [verdict.objectRef] : []);
    return [{ ...build, createdAt: result.createdAt, keptRefs, branch: result.branch ?? null, fixes: result.fixes ?? [], ...(result.commit && { commit: result.commit }) }];
  });
}

/** The build this one can be compared with: the last one of the same work, never a different feature that happens to be older. */
export function previousBuild(builds: TryBuildEntry[], build: TryBuildEntry): TryBuildEntry | undefined {
  const index = builds.findIndex(item => item.versionId === build.versionId);
  return index < 0 ? undefined : builds.slice(index + 1).find(item => (item.branch ?? null) === (build.branch ?? null));
}

/** A log line about finished work, without the work names, ids and commit codes around it. Null when nothing readable is left. */
export function plainLanding(text: string): string | null {
  const plain = text.split("\n")[0]
    .replace(/^(?:(?:PASS|\[merge\])[:\s]+)?merge[ds]?\b[:\s]*/i, "")
    .replace(/\s*\([^()]*(?:@|#\d|\b(?:idea|ny|rn|ib|msg)-|\b[0-9a-f]{7,40}\b)[^()]*\)/gi, "")
    .replace(/(?:^|\s)@[\w-]+/g, "")
    .replace(/\b(?:(?:idea|ny|rn|ib)-[\w-]+|(?=[a-f]*\d)(?=\d*[a-f])[0-9a-f]{7,40})\b/gi, "")
    .replace(/^\s*(?:[\w./]+-[\w./-]+)\s*:/, "")
    .replace(/\s+([,.;:])/g, "$1").replace(/\s{2,}/g, " ").replace(/^[\s,.;:]+/, "").trim();
  return /[a-z]{3}/i.test(plain) ? plain[0].toUpperCase() + plain.slice(1) : null;
}

/** What merged after the build before this one and up to this one. Empty unless both build times are known. */
export function landedInBuild(changes: ReturnProject["changes"], build: TryBuildEntry, previous?: TryBuildEntry): string[] {
  const from = Date.parse(previous?.createdAt ?? "");
  const to = Date.parse(build.createdAt);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return [];
  return changes.flatMap(group => group.entries)
    .filter(entry => entry.kind === "merge" && Date.parse(entry.at) > from && Date.parse(entry.at) <= to)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).flatMap(entry => plainLanding(entry.text) ?? []);
}

export function tagTryPoint(x: number, y: number, w: number, h: number): TryTag | null {
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;
  return {
    clickedPoint: { x: Math.min(w, Math.max(0, x)), y: Math.min(h, Math.max(0, y)) },
    viewport: { w, h },
  };
}

export type TryShape = "mark" | "circle" | "arrow" | "note";
export type TryBucket = "keep" | "change" | "next";
/** Fractions of the stage, 0 to 1. */
export type TryPoint = { x: number; y: number };
/** Travels in telemetry.mark. versionId is repeated here because intake drops one it cannot resolve to a commit. */
export type TryMarkShape = { shape: TryShape; from: TryPoint; to: TryPoint; at: number; session: string; versionId: string } & Partial<TryPlace>;
export type TryMarkSpot = { shape: TryShape; from: TryPoint; to: TryPoint; at: number | null; session: string | null } & Partial<TryPlace>;
export type TryMark = {
  cardId: string; n: number; text: string; bucket: TryBucket | null; status: TryMarkStatus; versionId: string | null;
  /** Null for in-game notes sent without a screen spot (e.g. dock/note-only reports). Never invent a pin. */
  mark: TryMarkSpot | null;
};
export type TryMarkStatus = "Kept" | "Saved for next" | "Saved" | "Waiting for Bugs" | "With Bugs" | "Handed off" | "Closed" | "Turned down";

const fraction = (value: number) => Math.round(Math.min(1, Math.max(0, value)) * 1000) / 1000;
/** Under this much of a drag, the gesture was a click. */
const CLICK_SPAN = 0.02;

/** Turn a press and release (stage fractions) into a shape. A click with a drag tool gets a default size around the spot. */
export function shapeFromDrag(shape: TryShape, start: TryPoint, end: TryPoint): { from: TryPoint; to: TryPoint } | null {
  if (![start.x, start.y, end.x, end.y].every(Number.isFinite)) return null;
  const at = (x: number, y: number) => ({ x: fraction(x), y: fraction(y) });
  if (shape === "mark" || shape === "note") return { from: at(end.x, end.y), to: at(end.x, end.y) };
  if (Math.hypot(end.x - start.x, end.y - start.y) >= CLICK_SPAN) return { from: at(start.x, start.y), to: at(end.x, end.y) };
  return shape === "circle"
    ? { from: at(start.x - 0.08, start.y - 0.1), to: at(start.x + 0.08, start.y + 0.1) }
    : { from: at(start.x + 0.1, start.y - 0.1), to: at(start.x, start.y) };
}

/** The spot a shape talks about: an arrow's head, or the middle of anything else. */
export function shapeSpot({ shape, from, to }: { shape: TryShape; from: TryPoint; to: TryPoint }): TryPoint {
  return shape === "arrow" ? to : { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
}

export function defaultMarkText(mark: { shape: TryShape; from: TryPoint; to: TryPoint }): string {
  const spot = shapeSpot(mark);
  const verb = { mark: "Marked", circle: "Circled", arrow: "Pointed at", note: "Note at" }[mark.shape];
  return `${verb} ${Math.round(100 * spot.x)}% across, ${Math.round(100 * spot.y)}% down`;
}

export function formatPlayed(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(whole / 60);
  const rest = String(whole % 60).padStart(2, "0");
  return minutes < 60 ? `${minutes}:${rest}` : `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${rest}`;
}

/** Where the stage sits inside a captured frame of this tab. Null when the frame does not have this tab's proportions. */
export function stillCrop(
  stage: { left: number; top: number; width: number; height: number },
  page: { width: number; height: number },
  frame: { width: number; height: number },
): { x: number; y: number; width: number; height: number } | null {
  if (!(page.width > 0 && page.height > 0 && frame.width > 0 && frame.height > 0)) return null;
  const sx = frame.width / page.width;
  const sy = frame.height / page.height;
  if (Math.abs(sx / sy - 1) > 0.02) return null;
  const left = Math.max(0, stage.left);
  const top = Math.max(0, stage.top);
  const width = Math.min(page.width, stage.left + stage.width) - left;
  const height = Math.min(page.height, stage.top + stage.height) - top;
  if (!(width > 0 && height > 0)) return null;
  return { x: Math.round(left * sx), y: Math.round(top * sy), width: Math.round(width * sx), height: Math.round(height * sy) };
}

type InboxCard = {
  id?: string; teamId?: string; source?: string; status?: string; intent?: string; text?: string; title?: string;
  createdAt?: string; deliveredAt?: string;
  telemetry?: {
    versionId?: string; bucket?: string; clickedPoint?: { x?: number; y?: number }; viewport?: { w?: number; h?: number };
    mark?: { shape?: string; from?: Partial<TryPoint>; to?: Partial<TryPoint>; at?: number; session?: string; versionId?: string; place?: unknown; scroll?: unknown };
  };
};

/** The inbox proves that a card is closed, never that the fix is right. No status here says "Fixed". */
export function tryMarkStatus(card: Pick<InboxCard, "status" | "intent" | "deliveredAt" | "telemetry">): TryMarkStatus {
  const note = card.intent === "note";
  if (note && card.telemetry?.bucket === "keep") return "Kept";
  if (card.status === "rejected") return "Turned down";
  if (card.status === "archived") return "Closed";
  if (card.status === "handed-off") return "Handed off";
  if (card.deliveredAt) return "With Bugs";
  if (note) return card.telemetry?.bucket === "next" ? "Saved for next" : "Saved";
  return "Waiting for Bugs";
}

/** A place is an address inside the build itself, never another site. */
export function readTryPlace(value: { place?: unknown; scroll?: unknown }): TryPlace | null {
  const { place, scroll } = value;
  if (typeof place !== "string" || !/^\/(?![\/\\])/.test(place) || place.length > 300) return null;
  const at = Array.isArray(scroll) && scroll.length === 2 && scroll.every(Number.isFinite) ? scroll as [number, number] : [0, 0] as [number, number];
  return { place, scroll: at };
}

export function placeHref(build: TryBuild, spot: TryPlace | null, frameHref?: string | null): string {
  const base = frameHref || build.href;
  if (!spot) return base;
  if (base.startsWith("/")) {
    const prefix = base.endsWith("/") ? base.slice(0, -1) : base;
    return prefix + spot.place;
  }
  const url = new URL(base);
  if (url.pathname && url.pathname !== "/") {
    const prefix = url.pathname.endsWith("/") ? url.pathname.slice(0, -1) : url.pathname;
    return `${url.origin}${prefix}${spot.place}`;
  }
  return new URL(spot.place, url.href).href;
}

const LOOPBACK = /^(?:localhost|127\.0\.0\.1|\[::1\])$/;
export function isLoopbackHref(href: string): boolean {
  try { return LOOPBACK.test(new URL(href).hostname); } catch { return false; }
}
/** A build on a loopback address opens only on the computer that serves it. */
export const opensHere = (href: string, pageHost: string) => !LOOPBACK.test(new URL(href).hostname) || LOOPBACK.test(pageHost) || pageHost === "tauri.localhost";

/** "fixes mark 1", "fixes marks 1 and 3", or null when nothing of the owner's is fixed. */
export function fixesText(cardIds: string[], marks: TryMark[]): string | null {
  const numbers = marks.filter(mark => cardIds.includes(mark.cardId)).map(mark => mark.n);
  if (!numbers.length) return null;
  const last = numbers.pop();
  return numbers.length ? `fixes marks ${numbers.join(", ")} and ${last}` : `fixes mark ${last}`;
}

export function agoText(iso: string, now = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60_000);
  if (!Number.isFinite(minutes)) return "";
  if (minutes < 1) return "just now";
  const [count, unit] = minutes < 60 ? [minutes, "minute"] : minutes < 1440 ? [Math.floor(minutes / 60), "hour"] : [Math.floor(minutes / 1440), "day"];
  return `${count} ${unit}${count === 1 ? "" : "s"} ago`;
}

function readPoint(point?: Partial<TryPoint>): TryPoint | null {
  return Number.isFinite(point?.x) && Number.isFinite(point?.y) ? { x: fraction(point!.x!), y: fraction(point!.y!) } : null;
}

function readShape(telemetry: NonNullable<InboxCard["telemetry"]>): TryMarkSpot | null {
  const { mark, clickedPoint, viewport } = telemetry;
  const from = readPoint(mark?.from);
  const to = readPoint(mark?.to);
  if (mark && from && to && ["mark", "circle", "arrow", "note"].includes(mark.shape ?? "")) {
    return {
      shape: mark.shape as TryShape, from, to,
      at: Number.isFinite(mark.at) ? mark.at! : null, session: typeof mark.session === "string" ? mark.session : null,
      ...readTryPlace(mark),
    };
  }
  // A pin filed by the older Try view carries only the clicked pixel.
  if (!(viewport?.w && viewport.h)) return null;
  const spot = readPoint({ x: clickedPoint?.x! / viewport.w, y: clickedPoint?.y! / viewport.h });
  return spot && { shape: "mark", from: spot, to: spot, at: null, session: null };
}

/** Every preview mark on the project, oldest first and numbered in that order, so a mark keeps its number when it closes.
 *  In-game playtest notes without a clicked screen spot are kept with `mark: null` (never given a fake pin). */
export function readTryMarks(cards: (InboxCard | null)[], projectId: string): TryMark[] {
  const found = cards.flatMap(card => {
    if (!card?.id || card.teamId?.toLowerCase() !== projectId.toLowerCase() || !card.telemetry
      || (card.source !== "owner-playtest" && card.source !== "alpha-tester")
      || !Number.isFinite(Date.parse(card.createdAt ?? ""))) return [];
    const mark = readShape(card.telemetry);
    return [{ card, mark, telemetry: card.telemetry }];
  });
  found.sort((a, b) => Date.parse(a.card.createdAt!) - Date.parse(b.card.createdAt!));
  return found.map(({ card, mark, telemetry }, index) => {
    // The first line is the intake's author stamp, and the telemetry block follows the report.
    const body = card.text ?? "";
    const end = body.lastIndexOf("\n\n**Telemetry**\n");
    const text = body.includes("\n") ? body.slice(body.indexOf("\n") + 1, end < 0 ? undefined : end).trim() : "";
    const bucket = telemetry.bucket;
    return {
      cardId: card.id!, n: index + 1, text: text || card.title || "Preview mark",
      bucket: bucket === "keep" || bucket === "change" || bucket === "next" ? bucket : null,
      status: tryMarkStatus(card), versionId: telemetry.versionId ?? telemetry.mark?.versionId ?? null, mark,
    };
  });
}

export async function fetchTryMarks(projectId: string, signal: AbortSignal, request = fetch): Promise<TryMark[]> {
  const response = await request(`/__vibesquad/inbox?${new URLSearchParams({ teamId: projectId })}`, { signal, cache: "no-store" });
  if (!response.ok) throw new Error("Could not load marks.");
  const result = await response.json();
  if (result?.ok !== true || !Array.isArray(result.cards)) throw new Error("Could not load marks.");
  return readTryMarks(result.cards, projectId);
}

export class TryHitError extends Error {}

export async function sendTryHit({ projectId, build, text, tag, clientReportId, bucket, mark, still }: {
  projectId: string; build: TryBuild; text: string; tag: TryTag | null; clientReportId: string;
  bucket?: TryBucket; mark?: TryMarkShape; still?: string | null;
}, request = fetch): Promise<{ cardId: string; delivered: boolean; stillMissing?: true; toldBuilder?: true }> {
  const response = await request("/__vibesquad/tester/report", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      teamId: projectId,
      clientReportId,
      // Only Change asks for work now. Keep and Next are inert notes.
      intent: bucket && bucket !== "change" ? "note" : "apply",
      text: text.trim(),
      telemetry: { versionId: build.versionId, ...(build.commit && { buildHash: build.commit }), ...(mark?.place && { scene: mark.place }), ...tag, ...(bucket && { bucket }), ...(mark && { mark }) },
      ...(still && { screenshotBase64: still }),
    }),
  });
  if (response.status === 401 || response.status === 403) {
    throw new TryHitError("Hit intake is unavailable in this session. Open the local owner cockpit to send.");
  }
  if (response.status === 409) throw new TryHitError("This project has no Bugs intake lane.");
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.ok !== true || typeof result.cardId !== "string" || !result.cardId) {
    throw new TryHitError(mark ? "Couldn't confirm the mark was filed. It is still here, so send it again."
      : "Couldn't confirm the pin was filed. Press Retry pin.");
  }
  notifyBugsHits(projectId);
  return {
    cardId: result.cardId, delivered: result.delivered === true,
    ...(result.toldBuilder === true && { toldBuilder: true as const }),
    ...(still && result.screenshotAttached !== true && { stillMissing: true as const }),
  };
}

export const buildKeepRef = (versionId: string) => `version:${versionId}`;
export const markKeepRef = (cardId: string) => `card:${cardId}`;

/** Record "keep" for a build, or for one closed mark as it plays in that build. */
export async function keepTry(projectId: string, versionId: string, objectRef: string, request = fetch): Promise<void> {
  const response = await request("/__vibesquad/judgments", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ project: projectId.toLowerCase(), objectRef, versionId, kind: "keep" }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.ok !== true) throw new Error("Couldn't save that. Try again.");
}

/** Reopen a closed mark, then tell Bugs. A delivered card is never sent twice, so the thread line is what reaches the agent. */
export async function reopenTryMark(projectId: string, mark: TryMark, build: TryBuild, request = fetch, fixed = false): Promise<{ told: boolean }> {
  const post = (path: string, body: object) => request(path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const reopened = await post("/__vibesquad/inbox/triage", { action: "update", cardId: mark.cardId, patch: { status: "accepted" } });
  if (!reopened.ok) throw new Error("Couldn't reopen the mark. Try again.");
  if (fixed && !(await post("/__vibesquad/try-builds", { project: projectId.toLowerCase(), stillOff: mark.cardId })).ok) {
    throw new Error("Couldn't take back the fix. Try again.");
  }
  const told = await post("/__vibesquad/tester/thread", {
    teamId: projectId, cardId: mark.cardId, text: `Still off in ${build.label}: ${mark.text}`,
  }).then(response => response.ok, () => false);
  notifyBugsHits(projectId);
  return { told };
}

export async function fetchTryOptions(projectId: string, signal: AbortSignal, request = fetch, query = ""): Promise<TryOption[]> {
  const params = new URLSearchParams({ project: projectId.toLowerCase() });
  const trimmed = query.trim();
  if (trimmed) params.set("q", trimmed.slice(0, 120));
  const response = await request(`/__vibesquad/try-builds?${params}`, { signal, cache: "no-store" });
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.ok !== true) throw new Error("Could not load what is ready to try.");
  return Array.isArray(result.options) ? result.options : [];
}

/** Build a line of work from its newest commit, on its own port. */
export async function startTryOption(projectId: string, ref: string, request = fetch): Promise<void> {
  const response = await request("/__vibesquad/try-builds", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: projectId.toLowerCase(), ref, refresh: true }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.ok !== true) throw new Error([404, 429].includes(response.status) && result?.error || "It could not be started. Try again.");
}

/** Stop a running build (keeps its pin) or cancel one that is still building. */
export async function stopTryOption(projectId: string, ref: string, request = fetch): Promise<{ stopped: boolean; cancelled?: boolean }> {
  const response = await request("/__vibesquad/try-builds", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: projectId.toLowerCase(), ref, stop: true }),
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.ok !== true) throw new Error([400, 403, 404].includes(response.status) && result?.error || "It could not be stopped. Try again.");
  return { stopped: result.stopped === true, ...(result.cancelled === true && { cancelled: true }) };
}

export const TRY_RELAY_UNAVAILABLE_MESSAGE = "Couldn't open this build from here.";

/** Ask before downloading a Try build over this size in a relay tab (mobile data guard). */
export const TRY_RELAY_LARGE_BUILD_BYTES = 25 * 1024 * 1024;
/** Show "The connection is slow" if no new bytes arrive for this long while loading. */
export const TRY_RELAY_STALL_MS = 20_000;
const MAX_SIZE_PROBE_ASSETS = 16;
const TRY_FRAME_BASE_RE = /^(\/__vibesquad\/try-frame\/[A-Za-z0-9_-]{24,64})(?:\/.*)?$/;
const RELAY_LOCAL_REF_RE = /^(?!\/)(?!\\)(?![a-zA-Z][a-zA-Z0-9+.-]*:)(?!.*(?:^|\/)\.\.(?:\/|$))[^?#\s"']+$/;

/** Extract the minted `/__vibesquad/try-frame/<token>` base path from a frame URL, or null. */
export function extractTryFrameBasePath(href: string | null | undefined): string | null {
  if (typeof href !== "string") return null;
  const match = TRY_FRAME_BASE_RE.exec(href.trim());
  return match ? match[1] : null;
}

/** Format byte counts in plain megabytes, e.g. "38 MB" or "1.4 MB". */
export function formatRelayMegabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  if (mb >= 10) return `${Math.round(mb)} MB`;
  if (mb >= 1) return `${mb.toFixed(1).replace(/\.0$/, "")} MB`;
  if (mb >= 0.1) return `${mb.toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Plain loading progress string, e.g. "12 of 86 MB" or "12 MB". */
export function formatRelayProgress(loadedBytes: number, totalBytes: number | null): string {
  const loaded = Math.max(0, Number.isFinite(loadedBytes) ? loadedBytes : 0);
  if (totalBytes !== null && Number.isFinite(totalBytes) && totalBytes > 0) {
    const shownLoaded = Math.min(loaded, totalBytes);
    const totalMb = totalBytes / (1024 * 1024);
    const loadedMb = shownLoaded / (1024 * 1024);
    if (totalMb >= 10) return `${Math.round(loadedMb)} of ${Math.round(totalMb)} MB`;
    if (totalMb >= 1) {
      return `${loadedMb.toFixed(1).replace(/\.0$/, "")} of ${totalMb.toFixed(1).replace(/\.0$/, "")} MB`;
    }
    const loadedKb = Math.round(shownLoaded / 1024);
    const totalKb = Math.max(1, Math.round(totalBytes / 1024));
    return `${loadedKb} of ${totalKb} KB`;
  }
  return formatRelayMegabytes(loaded);
}

/**
 * Inspect a build's entry HTML for Godot's `GODOT_CONFIG.fileSizes` or referenced local assets.
 * Pure and safe (never executes HTML/JS).
 */
export function parseTryBuildSizeFromHtml(html: string): { knownBytes: number | null; assetPaths: string[] } {
  const text = typeof html === "string" ? html : "";
  const fileSizesMatch = /"fileSizes"\s*:\s*(\{[^{}]*\})/.exec(text);
  if (fileSizesMatch) {
    try {
      const parsed = JSON.parse(fileSizesMatch[1]) as Record<string, unknown>;
      let sum = 0;
      let count = 0;
      for (const value of Object.values(parsed)) {
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
          sum += value;
          count += 1;
        }
      }
      if (count > 0) {
        return { knownBytes: sum, assetPaths: [] };
      }
    } catch {
      // Fall through to attribute probing.
    }
  }

  const seen = new Set<string>();
  const addAsset = (raw: string | undefined) => {
    if (!raw || seen.size >= MAX_SIZE_PROBE_ASSETS) return;
    const stripped = raw.split(/[?#]/, 1)[0].trim();
    const rel = stripped.startsWith("/") && !stripped.startsWith("//") ? stripped.slice(1) : stripped;
    if (!rel || !RELAY_LOCAL_REF_RE.test(rel)) return;
    seen.add(rel);
  };
  for (const m of text.matchAll(/<script\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi)) addAsset(m[1]);
  for (const m of text.matchAll(/<link\b[^>]*\brel\s*=\s*["'](?:stylesheet|modulepreload|preload)["'][^>]*\bhref\s*=\s*["']([^"']+)["']/gi)) {
    addAsset(m[1]);
  }
  for (const m of text.matchAll(/<link\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*\brel\s*=\s*["'](?:stylesheet|modulepreload|preload)["']/gi)) {
    addAsset(m[1]);
  }
  return { knownBytes: null, assetPaths: [...seen] };
}

/** Check whether the relay server serves `/try-sandbox` yet (404/503 means not deployed). */
export async function probeTrySandboxAvailable(
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<"ok" | "unavailable" | "error"> {
  try {
    const res = await request("/try-sandbox", { method: "HEAD", cache: "no-store", signal });
    if (res.status === 404 || res.status === 503) return "unavailable";
    if (res.ok) return "ok";
    return "error";
  } catch {
    return "error";
  }
}

/** Probe a Try build's approximate download size without fetching large binaries. */
export async function probeTryBuildSize(
  basePath: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<{ status: "ok"; totalBytes: number | null } | { status: "expired" | "error" }> {
  let htmlRes: Response;
  try {
    htmlRes = await request(`${basePath}/index.html`, { method: "GET", cache: "no-store", signal });
  } catch {
    return { status: "error" };
  }
  if (htmlRes.status === 401 || htmlRes.status === 403 || htmlRes.status === 404) {
    return { status: "expired" };
  }
  if (!htmlRes.ok) return { status: "error" };

  let html: string;
  try {
    html = await htmlRes.text();
  } catch {
    return { status: "error" };
  }
  const htmlBytes = new TextEncoder().encode(html).byteLength;
  const parsed = parseTryBuildSizeFromHtml(html);
  if (parsed.knownBytes !== null) {
    return { status: "ok", totalBytes: parsed.knownBytes + htmlBytes };
  }
  if (!parsed.assetPaths.length) {
    return { status: "ok", totalBytes: htmlBytes };
  }

  let total = htmlBytes;
  let sawSize = true;
  await Promise.all(parsed.assetPaths.map(async (rel) => {
    try {
      const res = await request(`${basePath}/${rel}`, { method: "HEAD", cache: "no-store", signal });
      if (!res.ok) return;
      const cl = res.headers.get("content-length");
      if (cl && /^\d+$/.test(cl.trim())) {
        const n = Number(cl.trim());
        if (Number.isSafeInteger(n) && n >= 0) total += n;
      } else {
        sawSize = false;
      }
    } catch {
      sawSize = false;
    }
  }));
  return { status: "ok", totalBytes: sawSize ? total : (total > htmlBytes ? total : null) };
}

/** True when a thrown error from fetch/tryRelayFetch represents a lost relay connection (not user abort). */
export function isRelayConnectionError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof DOMException && err.name === "AbortError") return false;
  if (err instanceof Error) {
    if (err.name === "AbortError") return false;
    return /network|fetch|relay|reconnect|session ended|closed|timed? ?out|unreachable|socket/i.test(err.message);
  }
  return false;
}

/** True for HTTP gateway/transport failure statuses that indicate a dropped or timed-out connection. */
export function isRelayConnectionHttpStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504;
}

/**
 * True when an asset fetch error indicates a transport drop, timeout, or transport-initiated abort.
 * Returns false for our own teardown aborts, size-confirmation aborts, and requests cancelled by the build.
 */
export function isRelayTransferFailure(
  err: unknown,
  opts: { parentAborted?: boolean; requestAborted?: boolean; sizeConfirmAbort?: boolean } = {},
): boolean {
  if (opts.parentAborted || opts.requestAborted || opts.sizeConfirmAbort || !err) return false;
  if (isRelayConnectionError(err)) return true;
  if (err instanceof DOMException || err instanceof Error) {
    if (err.name === "AbortError" || err.name === "TimeoutError") return true;
  }
  return false;
}

export type RelayPlayCheckInput = {
  sawBytes: boolean;
  loadedBytes: number;
  /** Total bytes announced by streams the bridge actually opened (null if unknown). */
  bridgeTotalBytes: number | null;
  /** Estimated total bytes from probing index.html (may include files the build never requests). */
  probedTotalBytes: number | null;
  activeRequests: number;
  openStreams: number;
  pendingRequests?: number;
  hasTransferError: boolean;
};

export type RelayPlayDecision = "settle" | "wait";

/**
 * Decide whether a loading build can transition to playing.
 * Never transitions after a transfer failure or while an open/requested transfer is short of its known total.
 * Builds with no known total, or that never request optional files listed in HTML, still settle once idle.
 */
export function decideRelayPlayTransition(input: RelayPlayCheckInput): RelayPlayDecision {
  if (input.hasTransferError || !input.sawBytes) return "wait";
  if (input.activeRequests > 0 || (input.pendingRequests ?? 0) > 0) return "wait";
  if (input.openStreams === 0) {
    if (input.bridgeTotalBytes !== null && input.bridgeTotalBytes > 0 && input.loadedBytes < input.bridgeTotalBytes * 0.99) {
      return "wait";
    }
    return "settle";
  }
  const displayTotal = Math.max(input.bridgeTotalBytes ?? 0, input.probedTotalBytes ?? 0) || null;
  if (displayTotal !== null && displayTotal > 0 && input.loadedBytes >= displayTotal * 0.99) {
    return "settle";
  }
  return "wait";
}

/** Refresh try-frame links slightly before the server's TTL (2h) expires. */
export const TRY_FRAME_EXPIRY_MARGIN_MS = 45_000;

export type TryFrameLink = { url: string; expiresAt: number | null };
export type TryFrameResolved = { href: string | null; reason: "ok" | "relay" | "unavailable"; expiresAt: number | null };
export type TryFrameCacheEntry = { key: string; href: string; expiresAt: number | null };

export function parseTryFrameExpiresAt(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function isTryFrameEntryValid(
  entry: TryFrameCacheEntry | null | undefined,
  key: string,
  now = Date.now(),
  marginMs = TRY_FRAME_EXPIRY_MARGIN_MS,
): entry is TryFrameCacheEntry {
  if (!entry || entry.key !== key) return false;
  if (entry.expiresAt === null) return true;
  return entry.expiresAt - marginMs > now;
}

export function shouldFetchTryFrame(
  cached: TryFrameCacheEntry | null | undefined,
  failedAttemptKey: string | null | undefined,
  key: string,
  attemptKey: string,
  now = Date.now(),
  marginMs = TRY_FRAME_EXPIRY_MARGIN_MS,
): boolean {
  if (isTryFrameEntryValid(cached, key, now, marginMs)) return false;
  if (failedAttemptKey === attemptKey) return false;
  return true;
}

export function nextTryFrameCacheState(
  key: string,
  attemptKey: string,
  result: { href: string | null; expiresAt: number | null },
  now = Date.now(),
  marginMs = TRY_FRAME_EXPIRY_MARGIN_MS,
): { resolved: TryFrameCacheEntry | null; failedAttemptKey: string | null } {
  if (result.href && (result.expiresAt === null || result.expiresAt - marginMs > now)) {
    return {
      resolved: { key, href: result.href, expiresAt: result.expiresAt },
      failedAttemptKey: null,
    };
  }
  return { resolved: null, failedAttemptKey: attemptKey };
}

/** Mint a short-lived VibeSquad-served URL (plus expiry timestamp) for a running preview build so it opens on any device. */
export async function fetchTryFrameLink(projectId: string, versionId: string, signal: AbortSignal, request = fetch): Promise<TryFrameLink | null> {
  try {
    const response = await request("/__vibesquad/try-frame", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project: projectId.toLowerCase(), versionId }),
      signal,
    });
    if (!response.ok) return null;
    const result = await response.json().catch(() => null);
    if (result?.ok !== true || typeof result.url !== "string" || !result.url.startsWith("/__vibesquad/try-frame/")) {
      return null;
    }
    return { url: result.url, expiresAt: parseTryFrameExpiresAt(result.expiresAt) };
  } catch {
    return null;
  }
}

/** Mint a short-lived VibeSquad-served URL for a running preview build so it opens on any device. */
export async function fetchTryFrameUrl(projectId: string, versionId: string, signal: AbortSignal, request = fetch): Promise<string | null> {
  const link = await fetchTryFrameLink(projectId, versionId, signal, request);
  return link?.url ?? null;
}

/** Resolve the frame URL and its expiry timestamp (pure helper for relay minting + local fallback + cache expiry). */
export async function resolveTryFrameLink(
  projectId: string,
  build: TryBuild,
  pageHost: string,
  signal: AbortSignal,
  { relay = false, request = fetch }: { relay?: boolean; request?: typeof fetch } = {},
): Promise<TryFrameResolved> {
  if (!isLoopbackHref(build.href)) return { href: build.href, reason: "ok", expiresAt: null };
  const link = await fetchTryFrameLink(projectId, build.versionId, signal, request);
  if (link) return { href: link.url, reason: "ok", expiresAt: link.expiresAt };
  if (relay) return { href: null, reason: "unavailable", expiresAt: null };
  const fallback = opensHere(build.href, pageHost) ? build.href : null;
  return { href: fallback, reason: fallback ? "ok" : "unavailable", expiresAt: null };
}

/**
 * Resolve the frame URL for a build (pure helper for relay minting + local fallback).
 * In a relay tab, mints a try-frame URL to stream through `/try-sandbox` and never falls back to loopback.
 */
export async function resolveTryFrameUrl(
  projectId: string,
  build: TryBuild,
  pageHost: string,
  signal: AbortSignal,
  { relay = false, request = fetch }: { relay?: boolean; request?: typeof fetch } = {},
): Promise<{ href: string | null; reason: "ok" | "relay" | "unavailable" }> {
  const { href, reason } = await resolveTryFrameLink(projectId, build, pageHost, signal, { relay, request });
  return { href, reason };
}
