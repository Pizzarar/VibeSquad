// Pure helpers for quick return to unresolved feedback from the current Try test session.
// Reuses existing inbox card fields (`telemetry.mark`, `telemetry.bookmark`, `telemetry.scene`)
// and existing navigation (`readTryPlace`, `placeHref`, `visit`, `tell`) with zero mutations.
import {
  markKeepRef,
  readTryMarks,
  readTryPlace,
  type TryMark,
  type TryMarkStatus,
  type TryPlace,
} from "./shellV2TryMonitorLogic.ts";

export type RawTryInboxCard = {
  id?: string;
  teamId?: string;
  source?: string;
  status?: string;
  intent?: string;
  text?: string;
  title?: string;
  createdAt?: string;
  deliveredAt?: string;
  telemetry?: {
    versionId?: string;
    bucket?: string;
    scene?: unknown;
    bookmark?: unknown;
    clickedPoint?: { x?: number; y?: number };
    viewport?: { w?: number; h?: number };
    mark?: {
      shape?: string;
      from?: { x?: number; y?: number };
      to?: { x?: number; y?: number };
      at?: number;
      session?: string;
      versionId?: string;
      place?: unknown;
      scroll?: unknown;
    };
  };
};

export type TryMarkBookmark = {
  /** Safe in-build relative path (validated by readTryPlace) when navigable. */
  place: TryPlace | null;
  /** Raw non-empty bookmark or scene string for honest display when not navigable. */
  sceneLabel: string | null;
  /** Optional encounter id from telemetry.bookmark.encounterId. */
  encounterId: string | null;
  source: "bookmark" | "scene";
};

export type TryFrameTarget =
  | {
      kind: "marked-frame";
      place: TryPlace;
      at: number | null;
      hasSpot: boolean;
      encounterId: string | null;
      label: string;
    }
  | {
      kind: "bookmark";
      place: TryPlace;
      at: number | null;
      hasSpot: boolean;
      encounterId: string | null;
      label: string;
    }
  | {
      kind: "missing-frame";
      place: null;
      at: number | null;
      hasSpot: boolean;
      sceneLabel: string | null;
      encounterId: string | null;
      reason: "no-spot-no-frame" | "non-navigable-bookmark" | "no-frame";
      label: string;
    };

export type TryFrameReturnOutcome = {
  status: "arrived" | "navigating" | "scrolling" | "unconfirmed-navigation" | "needs-reload" | "missing-frame";
  badgeText: string;
  detailText: string;
  missingFrame: boolean;
  canExplicitReload?: boolean;
};

export type TryMarkReturnItem = {
  mark: TryMark;
  target: TryFrameTarget;
};

const UNRESOLVED_STATUSES: ReadonlySet<TryMarkStatus> = new Set([
  "Waiting for Bugs",
  "With Bugs",
  "Handed off",
]);

const SCENE_MAX_LEN = 512;
const ENCOUNTER_MAX_LEN = 160;

function cleanLabel(value: unknown, max: number): string | null {
  if (typeof value !== "string" || value.includes("\0")) return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isTryCardForProject(card: RawTryInboxCard | null, projectId: string): card is RawTryInboxCard & { id: string; telemetry: NonNullable<RawTryInboxCard["telemetry"]> } {
  return Boolean(
    card?.id
    && card.teamId?.toLowerCase() === projectId.toLowerCase()
    && card.telemetry
    && (card.source === "owner-playtest" || card.source === "alpha-tester")
    && Number.isFinite(Date.parse(card.createdAt ?? "")),
  );
}

/** Extract existing `telemetry.bookmark` / `telemetry.scene` metadata keyed by cardId. */
export function readTryMarkBookmarks(
  cards: readonly (RawTryInboxCard | null)[],
  projectId: string,
): Record<string, TryMarkBookmark> {
  const out: Record<string, TryMarkBookmark> = {};
  for (const card of cards) {
    if (!isTryCardForProject(card, projectId)) continue;
    const { bookmark, scene } = card.telemetry;
    if (isPlainObject(bookmark)) {
      const sceneLabel = cleanLabel(bookmark.scene, SCENE_MAX_LEN);
      const encounterId = cleanLabel(bookmark.encounterId, ENCOUNTER_MAX_LEN);
      if (sceneLabel) {
        out[card.id] = {
          place: readTryPlace({ place: sceneLabel }),
          sceneLabel,
          encounterId,
          source: "bookmark",
        };
        continue;
      }
    }
    const sceneLabel = cleanLabel(scene, SCENE_MAX_LEN);
    if (sceneLabel) {
      out[card.id] = {
        place: readTryPlace({ place: sceneLabel }),
        sceneLabel,
        encounterId: null,
        source: "scene",
      };
    }
  }
  return out;
}

/** Read-only fetch of existing marks plus any saved bookmark/scene hints from the inbox. */
export async function fetchTryMarksWithBookmarks(
  projectId: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<{ marks: TryMark[]; bookmarks: Record<string, TryMarkBookmark> }> {
  const response = await request(`/__vibesquad/inbox?${new URLSearchParams({ teamId: projectId })}`, {
    signal,
    cache: "no-store",
  });
  if (!response.ok) throw new Error("Could not load marks.");
  const result = await response.json();
  if (result?.ok !== true || !Array.isArray(result.cards)) throw new Error("Could not load marks.");
  const cards = result.cards as (RawTryInboxCard | null)[];
  return {
    marks: readTryMarks(cards, projectId),
    bookmarks: readTryMarkBookmarks(cards, projectId),
  };
}

/** True when a mark status represents still-open work awaiting resolution. */
export function isUnresolvedStatus(status: TryMarkStatus): boolean {
  return UNRESOLVED_STATUSES.has(status);
}

/** Whether a mark was created in the active test session or an earlier one. */
export function markSessionScope(mark: TryMark, sessionId: string): "current" | "earlier" {
  return sessionId && mark.mark?.session === sessionId ? "current" : "earlier";
}

/** True when two Try places represent the same path and scroll coordinates. */
export function isSamePlace(a: TryPlace | null, b: TryPlace | null): boolean {
  return Boolean(
    a
    && b
    && a.place === b.place
    && a.scroll[0] === b.scroll[0]
    && a.scroll[1] === b.scroll[1],
  );
}

/** True when a mark belongs to the current test session and is still unresolved active feedback. */
export function isUnresolvedSessionMark(
  mark: TryMark,
  sessionId: string,
  keptRefs: readonly string[] = [],
): boolean {
  if (markSessionScope(mark, sessionId) !== "current") return false;
  if (keptRefs.includes(markKeepRef(mark.cardId))) return false;
  return isUnresolvedStatus(mark.status);
}

function formatPlaceLabel(place: TryPlace, encounterId: string | null): string {
  return encounterId ? `${place.place} · ${encounterId}` : place.place;
}

/** Resolve the best jump target for a mark: marked frame -> existing bookmark -> honest missing frame. */
export function resolveTryMarkTarget(
  mark: TryMark,
  bookmark?: TryMarkBookmark | null,
): TryFrameTarget {
  const at = mark.mark?.at ?? null;
  const hasSpot = Boolean(mark.mark);
  const encounterId = bookmark?.encounterId ?? null;

  if (mark.mark) {
    const markedPlace = readTryPlace(mark.mark);
    if (markedPlace) {
      return {
        kind: "marked-frame",
        place: markedPlace,
        at,
        hasSpot: true,
        encounterId,
        label: formatPlaceLabel(markedPlace, encounterId),
      };
    }
  }

  if (bookmark?.place) {
    return {
      kind: "bookmark",
      place: bookmark.place,
      at,
      hasSpot,
      encounterId,
      label: formatPlaceLabel(bookmark.place, encounterId),
    };
  }

  if (bookmark?.sceneLabel) {
    const label = encounterId ? `${bookmark.sceneLabel} · ${encounterId}` : bookmark.sceneLabel;
    return {
      kind: "missing-frame",
      place: null,
      at,
      hasSpot,
      sceneLabel: bookmark.sceneLabel,
      encounterId,
      reason: "non-navigable-bookmark",
      label,
    };
  }

  return {
    kind: "missing-frame",
    place: null,
    at,
    hasSpot,
    sceneLabel: null,
    encounterId: null,
    reason: hasSpot ? "no-frame" : "no-spot-no-frame",
    label: hasSpot ? "Missing frame" : "Missing frame · No spot",
  };
}

/** Ordered unresolved feedback items for the current test session. */
export function getUnresolvedSessionMarks(
  marks: readonly TryMark[] | null | undefined,
  sessionId: string,
  keptRefs: readonly string[] = [],
  bookmarks?: Readonly<Record<string, TryMarkBookmark>>,
): TryMarkReturnItem[] {
  if (!marks?.length || !sessionId) return [];
  const out: TryMarkReturnItem[] = [];
  for (const mark of marks) {
    if (!isUnresolvedSessionMark(mark, sessionId, keptRefs)) continue;
    out.push({ mark, target: resolveTryMarkTarget(mark, bookmarks?.[mark.cardId]) });
  }
  return out;
}

/** Step forward or backward through unresolved session feedback, wrapping around. */
export function pickNextUnresolved(
  items: readonly TryMarkReturnItem[],
  shownCardId: string | null,
  direction: 1 | -1 = 1,
): TryMarkReturnItem | null {
  if (!items.length) return null;
  const idx = shownCardId ? items.findIndex(item => item.mark.cardId === shownCardId) : -1;
  if (idx < 0) return direction === 1 ? items[0] : items[items.length - 1];
  return items[(idx + direction + items.length) % items.length];
}

/** True when a jump target has a safe in-build path we can navigate to. */
export function canJumpToTarget(target: TryFrameTarget): target is Extract<TryFrameTarget, { kind: "marked-frame" | "bookmark" }> {
  return target.kind === "marked-frame" || target.kind === "bookmark";
}

/** Describe what returning to a mark gives the owner, surfacing missing frames and reload consequences honestly. */
export function describeMarkReturn(
  mark: TryMark,
  target: TryFrameTarget,
  {
    here,
    canNavigateFrame,
    reloadedToTarget = false,
  }: { here: TryPlace | null; canNavigateFrame: boolean; reloadedToTarget?: boolean },
): TryFrameReturnOutcome {
  if (target.kind === "marked-frame") {
    if (here) {
      const samePlace = target.place.place === here.place;
      const sameScroll = target.place.scroll.join() === here.scroll.join();
      return {
        status: samePlace ? (sameScroll ? "arrived" : "scrolling") : "navigating",
        badgeText: `Back where you made mark ${mark.n}`,
        detailText: samePlace && sameScroll
          ? `At saved frame ${target.label}.`
          : `Returning to saved frame ${target.label}.`,
        missingFrame: false,
      };
    }
    if (!canNavigateFrame) {
      return {
        status: "unconfirmed-navigation",
        badgeText: `Mark ${mark.n} · ${target.place.place}`,
        detailText: `Saved path is ${target.label}, but this build cannot be opened to jump right now.`,
        missingFrame: false,
        canExplicitReload: false,
      };
    }
    if (reloadedToTarget) {
      return {
        status: "unconfirmed-navigation",
        badgeText: `Mark ${mark.n} · ${target.place.place}`,
        detailText: `Reloaded at saved path ${target.label}. Live scroll position unavailable.`,
        missingFrame: false,
        canExplicitReload: true,
      };
    }
    return {
      status: "needs-reload",
      badgeText: `Mark ${mark.n} · ${target.place.place}`,
      detailText: `Saved path is ${target.label}. Not opened automatically — opening it reloads the build and loses unsaved state.`,
      missingFrame: false,
      canExplicitReload: true,
    };
  }

  if (target.kind === "bookmark") {
    if (here) {
      const samePlace = target.place.place === here.place;
      return {
        status: samePlace ? "arrived" : "navigating",
        badgeText: `Bookmark for mark ${mark.n}: ${target.label}`,
        detailText: target.hasSpot
          ? `No saved frame. Opened bookmark ${target.label}.`
          : `No spot or saved frame. Opened bookmark ${target.label}.`,
        missingFrame: false,
      };
    }
    if (!canNavigateFrame) {
      return {
        status: "unconfirmed-navigation",
        badgeText: `Bookmark for mark ${mark.n}: ${target.label}`,
        detailText: `Bookmark is ${target.label}, but this build cannot be opened to jump right now.`,
        missingFrame: false,
        canExplicitReload: false,
      };
    }
    if (reloadedToTarget) {
      return {
        status: "unconfirmed-navigation",
        badgeText: `Bookmark for mark ${mark.n}: ${target.label}`,
        detailText: `Reloaded at bookmark ${target.label}. Live position unavailable.`,
        missingFrame: false,
        canExplicitReload: true,
      };
    }
    return {
      status: "needs-reload",
      badgeText: `Bookmark for mark ${mark.n}: ${target.label}`,
      detailText: `Bookmark is ${target.label}. Not opened automatically — opening it reloads the build and loses unsaved state.`,
      missingFrame: false,
      canExplicitReload: true,
    };
  }

  if (!target.hasSpot) {
    return {
      status: "missing-frame",
      badgeText: `Mark ${mark.n} has no spot`,
      detailText: target.sceneLabel
        ? `Missing frame. Bookmark: ${target.label} (cannot open here).`
        : "Missing frame — no saved view or bookmark.",
      missingFrame: true,
    };
  }

  return {
    status: "missing-frame",
    badgeText: `Mark ${mark.n} was here. Play to it yourself`,
    detailText: target.sceneLabel
      ? `Missing frame. Bookmark: ${target.label} (cannot open here). Play to it yourself.`
      : "Missing frame — no saved view or bookmark. Play to it yourself.",
    missingFrame: true,
  };
}

/** Short label for the target badge on a mark card or return bar. */
export function targetShortLabel(target: TryFrameTarget): string {
  if (target.kind === "marked-frame") return `Frame ${target.label}`;
  if (target.kind === "bookmark") return `Bookmark ${target.label}`;
  if (target.reason === "non-navigable-bookmark") return `Missing frame · ${target.label}`;
  return "Missing frame";
}
