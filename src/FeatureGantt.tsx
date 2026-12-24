// Final Mock Skin — Timeline Gantt view (docs/PLAN_FINAL_MOCK_1222.md, Block B2).
// Pure rendering over buildFeatureTimelineTiming (src/featureTimelineTiming.ts).
// Never invents starts, ETAs, providers, dependencies, gaps, or counts.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  endOfThisWeekEtMs,
  endOfTonightEtMs,
  etParts,
  formatAgoShort,
  formatDurationShort,
  formatEtDateTimeShort,
  formatEtHour,
  formatEtTime,
  gapsToShow,
  ideaInProject,
  HOUR_MS,
  NO_GUESS_LABEL,
  plainOwnerReason,
  type FeatureAgentBadge,
  type FeatureRowTiming,
  type FeatureTimelineTiming,
  type TimelineGap,
} from "./featureTimelineTiming";
import { BUILT_REASON, finishedSubLabel, ownerText, type ActionableItem, type ComingRow, type FeatureRow } from "./featureTimelineLogic";
// @ts-expect-error The shared JS module has no declarations.
import { PROVIDERS, familyLabel } from "../server/provider-registry.mjs";
import { isInboxLoadedOnce, refreshInboxCards, triageInbox, useInboxCards } from "./IdeaInbox";
import type { InboxCard } from "./types";
import { openAgent } from "./panes";
import { finishedFoldLabel, orderGanttRows, readFinishedOpen, writeFinishedOpen } from "./featureGanttOrder";
import "./featureGantt.css";

export type GanttCategory = "moving" | "frozen" | "waiting" | "planned" | "finished";

export const GANTT_NOW_PCT = 46;
export const GANTT_HOUR_PCT = 12.8;
const PAST_SPAN_HOURS = GANTT_NOW_PCT / GANTT_HOUR_PCT;
const STUB_WIDTH_PCT = 6;
const MAX_MASCOTS = 3;
const FOLD_FOCUS_KEY = "\u0000finished-fold";
const storage = () => localStorage;

type LabelClear = { leftPx?: number; vertical?: "above" | "below" };

/** Chart columns right of Now: Next hour 46-60, Tonight 60-74, This week 74-88. A real estimate lands inside its column. */
export function futurePct(ts: number, now: number): number {
  const hourEnd = now + HOUR_MS;
  const tonightEnd = Math.max(hourEnd, endOfTonightEtMs(now));
  const weekEnd = Math.max(tonightEnd, endOfThisWeekEtMs(now));
  const within = (from: number, to: number, left: number) => left + (to > from ? clamp((ts - from) / (to - from), 0, 1) : 1) * 14;
  if (ts <= hourEnd) return within(now, hourEnd, GANTT_NOW_PCT);
  if (ts <= tonightEnd) return within(hourEnd, tonightEnd, 60);
  return within(tonightEnd, weekEnd, 74);
}
/** Room between a blocker's bar and the bar waiting on it, so the connector can turn there (mock: 57 -> 60). */
const DEP_GAP_PCT = 3;
/** The connector turns this far before the waiting bar starts (mock: 58.5 for a bar at 60). */
const ELBOW_BACK_PCT = 1.5;

export type GanttRow = {
  key: string;
  name: string;
  category: GanttCategory;
  subLabel: string;
  startedAt: number | null;
  endedAt: number | null;
  lastSignAt: number | null;
  frozenMs: number | null;
  providers: string[];
  agentBadges: FeatureAgentBadge[];
  dependsOn: string[];
  holdsUp: string[];
  estimate: FeatureRowTiming["estimate"];
  awaitingOwnerOk: boolean;
  isReadyToTry: boolean;
  isIdle: boolean;
  neverStarted: boolean;
  plainReason: string | null;
  reason: string | null;
  reasonCode: string | null;
  next: string | null;
  ask: FeatureRow["ask"];
  actionableItems: ActionableItem[];
  actionableWorkId: string | null;
  agentIds: string[];
  laneIds: string[];
  sourceRow?: FeatureRow;
  comingRow?: ComingRow;
  liveWord?: "Live since" | "Finished";
};

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function pastPct(ts: number, now: number): number {
  const hoursAgo = (now - ts) / HOUR_MS;
  return clamp(GANTT_NOW_PCT - hoursAgo * GANTT_HOUR_PCT, 0, GANTT_NOW_PCT);
}

function categoryOfFeature(row: FeatureRow, t: FeatureRowTiming | undefined): GanttCategory {
  if (row.state === "done") return "finished";
  if (row.state === "needs-owner") return "waiting";
  if (row.state === "errored" || row.stopped || (t?.frozenMs !== null && t?.frozenMs !== undefined)) return "frozen";
  if (row.state === "running") return "moving";
  return "waiting";
}

const FAMILY_BY_PROVIDER_LABEL = new Map<string, string>(
  Object.values(PROVIDERS as Record<string, { label?: string; routeLabel?: string; family?: string }>)
    .flatMap(p => [p.label, p.routeLabel]
      .filter((s): s is string => typeof s === "string" && !!s.trim() && typeof p.family === "string" && !!p.family)
      .map(s => [s.trim().toLowerCase(), p.family!] as const)),
);

/** Map recorded provider/display names to model family labels using server/provider-registry.mjs (no second name table). */
export function ganttProviderName(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  const k = s.toLowerCase();
  const fromFamily = familyLabel(k) as string;
  if (fromFamily && fromFamily.toLowerCase() !== k) return fromFamily;
  const provFam = FAMILY_BY_PROVIDER_LABEL.get(k);
  if (provFam) return familyLabel(provFam) as string;
  return s;
}

/** Dedupe and join provider family names for Gantt copy ("Claude and Grok", "Claude and GPT"). */
export function joinGanttProviderNames(names: readonly string[]): string {
  const shown: string[] = [];
  for (const raw of names) {
    const label = ganttProviderName(raw);
    if (label && !shown.includes(label)) shown.push(label);
  }
  if (!shown.length) return "";
  if (shown.length === 1) return shown[0];
  if (shown.length === 2) return `${shown[0]} and ${shown[1]}`;
  return `${shown.slice(0, -1).join(", ")} and ${shown[shown.length - 1]}`;
}

function subLabelFor(cat: GanttCategory, opts: {
  isChecking?: boolean;
  providers: string[];
  endedAt: number | null;
  lastSignAt: number | null;
  todayStartEtMs: number;
  now: number;
  liveWord?: "Live since" | "Finished";
  awaitingOwnerOk?: boolean;
  isReadyToTry?: boolean;
  isIdle?: boolean;
  isBuilt?: boolean;
  neverStarted?: boolean;
  frozenMs: number | null;
}): string {
  const windowStartMs = opts.now - PAST_SPAN_HOURS * HOUR_MS;
  const prov = joinGanttProviderNames(opts.providers);
  if (cat === "finished") {
    const word = opts.liveWord ?? "Finished";
    if (opts.endedAt === null) return finishedSubLabel(word, null);
    return finishedSubLabel(word, opts.endedAt < opts.todayStartEtMs
      ? `${formatEtDateTimeShort(opts.endedAt, opts.todayStartEtMs)} ET`
      : formatEtTime(opts.endedAt));
  }
  if (cat === "moving") {
    const verb = opts.isChecking ? "Checking" : "Building";
    return prov ? `${verb}, ${prov}` : verb;
  }
  if (cat === "frozen") {
    if (opts.neverStarted) return "Not started";
    return opts.frozenMs !== null ? "Building, frozen" : "Stopped";
  }
  if (cat === "waiting") {
    if (opts.isIdle) {
      if (opts.isBuilt) return BUILT_REASON;
      if (opts.lastSignAt !== null && opts.lastSignAt < windowStartMs) {
        return `Idle, last active ${formatEtDateTimeShort(opts.lastSignAt, opts.todayStartEtMs)} ET`;
      }
      return "Idle, no running worker confirmed";
    }
    return opts.isReadyToTry ? "Ready for you to try" : "Blocked, waiting on you";
  }
  return opts.awaitingOwnerOk ? "Planned, needs your OK" : "Planned";
}

function mascotSrcFor(role: FeatureAgentBadge["role"]): string {
  if (role === "reviewer") return "/ui/shell-v2/mascot-reviewer-dark@2x.png";
  if (role === "lead") return "/ui/shell-v2/mascot-art-spatial-dark@2x.png";
  if (role === "buddy") return "/ui/shell-v2/mascot-ui-designer-dark@2x.png";
  return "/ui/shell-v2/mascot-implementer-dark@2x.png";
}

function ideaTitle(card: InboxCard): string {
  const t = ownerText(card.title);
  if (t) return t;
  const firstLine = ownerText((card.text ?? "").trim().split(/\r?\n/)[0]);
  return firstLine.length > 56 ? `${firstLine.slice(0, 55).trimEnd()}…` : firstLine || "Untitled idea";
}

function buildRows(timing: FeatureTimelineTiming, now: number): GanttRow[] {
  const { timeline, rows: tMap, finishedRows, landedTodayRows, todayStartEtMs } = timing;
  const out: GanttRow[] = [];
  const seen = new Set<string>();

  const pushFeature = (row: FeatureRow) => {
    if (seen.has(row.key)) return;
    seen.add(row.key);
    const t = tMap[row.key];
    const cat = categoryOfFeature(row, t);
    const providers = t?.providers ?? [];
    const isIdle = row.state === "idle" && cat === "waiting";
    const isReadyToTry = cat === "waiting" && !isIdle && /ready for you to try/i.test(row.ask?.text ?? row.reason ?? "");
    const neverStarted = t?.neverStarted === true;
    out.push({
      key: row.key,
      name: row.name,
      category: cat,
      subLabel: subLabelFor(cat, {
        isChecking: t?.isChecking,
        providers,
        endedAt: t?.endedAt ?? null,
        lastSignAt: t?.lastSignAt ?? null,
        todayStartEtMs,
        now,
        awaitingOwnerOk: false,
        isReadyToTry,
        isIdle,
        isBuilt: !!row.built,
        neverStarted,
        frozenMs: t?.frozenMs ?? null,
      }),
      startedAt: t?.startedAt ?? null,
      endedAt: t?.endedAt ?? null,
      lastSignAt: t?.lastSignAt ?? null,
      frozenMs: t?.frozenMs ?? null,
      providers,
      agentBadges: t?.agentBadges ?? [],
      dependsOn: t?.dependsOn ?? [],
      holdsUp: t?.holdsUp ?? [],
      estimate: t?.estimate ?? { bucket: null, samples: 0, medianMs: null, projectedEndMs: null, placedAfterMs: null, label: NO_GUESS_LABEL },
      awaitingOwnerOk: false,
      isReadyToTry,
      isIdle,
      neverStarted,
      plainReason: t?.plainReason ?? null,
      reason: row.reason,
      reasonCode: row.reasonCode,
      next: row.next,
      ask: row.ask,
      actionableItems: row.actionableItems ?? [],
      actionableWorkId: row.actionableWorkId ?? null,
      agentIds: row.agentIds,
      laneIds: row.laneIds,
      sourceRow: row,
    });
  };

  // 1. Finished rows with owner-readable names (recent / today first).
  const sortedFinished = [...finishedRows, ...landedTodayRows].sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
  for (const fr of sortedFinished) {
    if (seen.has(fr.key)) continue;
    seen.add(fr.key);
    const t = tMap[fr.key];
    out.push({
      key: fr.key,
      name: fr.name,
      category: "finished",
      subLabel: subLabelFor("finished", {
        providers: t?.providers ?? [],
        endedAt: fr.endedAt,
        lastSignAt: t?.lastSignAt ?? fr.endedAt,
        todayStartEtMs,
        now,
        liveWord: fr.liveWord,
        frozenMs: null,
      }),
      startedAt: t?.startedAt ?? null,
      endedAt: fr.endedAt,
      lastSignAt: t?.lastSignAt ?? fr.endedAt,
      frozenMs: null,
      providers: t?.providers ?? [],
      agentBadges: [],
      dependsOn: t?.dependsOn ?? [],
      holdsUp: t?.holdsUp ?? [],
      estimate: t?.estimate ?? { bucket: null, samples: 0, medianMs: null, projectedEndMs: null, placedAfterMs: null, label: "" },
      awaitingOwnerOk: false,
      isReadyToTry: false,
      isIdle: false,
      neverStarted: false,
      plainReason: null,
      reason: null,
      reasonCode: null,
      next: null,
      ask: null,
      actionableItems: [],
      actionableWorkId: null,
      agentIds: [],
      laneIds: [],
      liveWord: fr.liveWord,
    });
  }

  // 2. Active / waiting / errored shown rows + quiet stopped/errored/idle rows (e.g. an in-progress promise whose only linked worker is idle).
  for (const r of timeline.shown) pushFeature(r);
  for (const r of timeline.quiet) {
    if (r.stopped || r.state === "errored" || r.state === "needs-owner" || r.state === "idle") pushFeature(r);
  }

  // 3. Planned rows. Approved work is listed first: it is nearer to starting than work still coming.
  for (const c of [...timeline.approved, ...timeline.coming]) {
    if (seen.has(c.key)) continue;
    seen.add(c.key);
    const t = tMap[c.key];
    out.push({
      key: c.key,
      name: c.name,
      category: "planned",
      subLabel: subLabelFor("planned", {
        providers: t?.providers ?? [],
        endedAt: null,
        lastSignAt: t?.lastSignAt ?? null,
        todayStartEtMs,
        now,
        awaitingOwnerOk: c.awaitingOwnerOk,
        frozenMs: null,
      }),
      startedAt: t?.startedAt ?? null,
      endedAt: null,
      lastSignAt: t?.lastSignAt ?? null,
      frozenMs: null,
      providers: t?.providers ?? [],
      agentBadges: [],
      dependsOn: t?.dependsOn ?? [],
      holdsUp: t?.holdsUp ?? [],
      estimate: t?.estimate ?? { bucket: null, samples: 0, medianMs: null, projectedEndMs: null, placedAfterMs: null, label: NO_GUESS_LABEL },
      awaitingOwnerOk: c.awaitingOwnerOk,
      isReadyToTry: false,
      isIdle: false,
      neverStarted: false,
      plainReason: null,
      reason: null,
      reasonCode: null,
      next: null,
      ask: null,
      actionableItems: [],
      actionableWorkId: null,
      agentIds: [],
      laneIds: c.laneId ? [c.laneId] : [],
      comingRow: c,
    });
  }

  return orderGanttRows(out);
}

type BarGeometry = {
  solidLeftPct: number | null;
  solidWidthPct: number | null;
  isStub: boolean;
  edgePct: number | null;
  dashedLeftPct: number | null;
  dashedWidthPct: number | null;
  dashedLabel: string;
  dashedLabelLeftPct: number | null;
  dashedLabelMuted: boolean;
};

function computeBar(row: GanttRow, now: number): BarGeometry {
  const empty: BarGeometry = {
    solidLeftPct: null,
    solidWidthPct: null,
    isStub: false,
    edgePct: null,
    dashedLeftPct: null,
    dashedWidthPct: null,
    dashedLabel: "",
    dashedLabelLeftPct: null,
    dashedLabelMuted: false,
  };

  const windowStartMs = now - PAST_SPAN_HOURS * HOUR_MS;

  if (row.category === "finished") {
    if (row.endedAt === null || row.endedAt < windowStartMs) return empty;
    const endPct = pastPct(row.endedAt, now);
    if (row.startedAt !== null) {
      const startPct = pastPct(row.startedAt, now);
      return { ...empty, solidLeftPct: startPct, solidWidthPct: Math.max(1.5, endPct - startPct), edgePct: endPct };
    }
    const stubStart = Math.max(0, endPct - STUB_WIDTH_PCT);
    return { ...empty, solidLeftPct: stubStart, solidWidthPct: Math.max(1.5, endPct - stubStart), isStub: true, edgePct: endPct };
  }

  if (row.category === "planned") {
    const b = row.estimate.bucket;
    const endMs = row.estimate.projectedEndMs;
    if (endMs !== null && (b === "under an hour" || b === "tonight" || b === "this week")) {
      const e = Math.max(GANTT_NOW_PCT + 1.5, futurePct(endMs, now));
      const after = row.estimate.placedAfterMs;
      const from = after !== null && after > now ? futurePct(after, now) + DEP_GAP_PCT : GANTT_NOW_PCT;
      const s = Math.max(GANTT_NOW_PCT, Math.min(from, e - 1.5));
      return { ...empty, dashedLeftPct: s, dashedWidthPct: e - s, dashedLabel: b, dashedLabelLeftPct: e };
    }
    return {
      ...empty,
      dashedLabel: NO_GUESS_LABEL,
      dashedLabelLeftPct: GANTT_NOW_PCT,
      dashedLabelMuted: true,
    };
  }

  if (row.category === "frozen") {
    if (row.neverStarted) {
      return {
        ...empty,
        dashedLabel: row.plainReason || "not started",
        dashedLabelLeftPct: GANTT_NOW_PCT,
        dashedLabelMuted: true,
      };
    }
    const lastPct = row.lastSignAt !== null ? pastPct(row.lastSignAt, now) : GANTT_NOW_PCT - STUB_WIDTH_PCT;
    const edgePct = clamp(lastPct, STUB_WIDTH_PCT, GANTT_NOW_PCT - 2);
    const hasStart = row.startedAt !== null;
    const startPct = hasStart ? Math.min(pastPct(row.startedAt!, now), edgePct - 1.5) : Math.max(0, edgePct - STUB_WIDTH_PCT);
    return {
      solidLeftPct: startPct,
      solidWidthPct: Math.max(1.5, edgePct - startPct),
      isStub: !hasStart,
      edgePct,
      dashedLeftPct: edgePct,
      dashedWidthPct: Math.max(2, GANTT_NOW_PCT - edgePct),
      dashedLabel: "can't say until it moves",
      dashedLabelLeftPct: GANTT_NOW_PCT,
      dashedLabelMuted: false,
    };
  }

  if (row.category === "waiting") {
    if (row.isIdle) {
      if (row.lastSignAt !== null && row.lastSignAt < windowStartMs) return empty;
      if (row.lastSignAt !== null) {
        const endPct = pastPct(row.lastSignAt, now);
        if (row.startedAt !== null) {
          const startPct = pastPct(row.startedAt, now);
          return { ...empty, solidLeftPct: startPct, solidWidthPct: Math.max(1.5, endPct - startPct), edgePct: endPct };
        }
        const stubStart = Math.max(0, endPct - STUB_WIDTH_PCT);
        return { ...empty, solidLeftPct: stubStart, solidWidthPct: Math.max(1.5, endPct - stubStart), isStub: true, edgePct: endPct };
      }
      const startPct = GANTT_NOW_PCT - STUB_WIDTH_PCT;
      return { ...empty, solidLeftPct: startPct, solidWidthPct: STUB_WIDTH_PCT, isStub: true, edgePct: GANTT_NOW_PCT };
    }
    const hasStart = row.startedAt !== null;
    const startPct = hasStart ? pastPct(row.startedAt!, now) : GANTT_NOW_PCT - STUB_WIDTH_PCT;
    if (row.isReadyToTry || row.lastSignAt === null || row.lastSignAt >= now - 60_000) {
      return {
        ...empty,
        solidLeftPct: startPct,
        solidWidthPct: Math.max(1.5, GANTT_NOW_PCT - startPct),
        isStub: !hasStart,
        edgePct: GANTT_NOW_PCT,
      };
    }
    const lastPct = clamp(pastPct(row.lastSignAt, now), startPct + 1.5, GANTT_NOW_PCT - 2);
    return {
      solidLeftPct: startPct,
      solidWidthPct: Math.max(1.5, lastPct - startPct),
      isStub: !hasStart,
      edgePct: lastPct,
      dashedLeftPct: lastPct,
      dashedWidthPct: Math.max(2, GANTT_NOW_PCT - lastPct),
      dashedLabel: "",
      dashedLabelLeftPct: null,
      dashedLabelMuted: false,
    };
  }

  // moving
  const hasStart = row.startedAt !== null;
  const startPct = hasStart ? Math.min(pastPct(row.startedAt!, now), GANTT_NOW_PCT - 1.5) : GANTT_NOW_PCT - STUB_WIDTH_PCT;
  const b = row.estimate.bucket;
  const endMs = row.estimate.projectedEndMs;
  if (endMs !== null && (b === "under an hour" || b === "tonight" || b === "this week")) {
    const e = Math.max(GANTT_NOW_PCT + 1.5, futurePct(endMs, now));
    return {
      solidLeftPct: startPct,
      solidWidthPct: Math.max(1.5, GANTT_NOW_PCT - startPct),
      isStub: !hasStart,
      edgePct: GANTT_NOW_PCT,
      dashedLeftPct: GANTT_NOW_PCT,
      dashedWidthPct: e - GANTT_NOW_PCT,
      dashedLabel: b,
      dashedLabelLeftPct: e,
      dashedLabelMuted: false,
    };
  }
  return {
    solidLeftPct: startPct,
    solidWidthPct: Math.max(1.5, GANTT_NOW_PCT - startPct),
    isStub: !hasStart,
    edgePct: GANTT_NOW_PCT,
    dashedLeftPct: null,
    dashedWidthPct: null,
    dashedLabel: b === "longer than usual" ? b : NO_GUESS_LABEL,
    dashedLabelLeftPct: GANTT_NOW_PCT,
    dashedLabelMuted: true,
  };
}

function pastHourTicks(now: number): Array<{ leftPct: number; label: string }> {
  const parts = etParts(now);
  const fracHour = parts.minute / 60 + parts.second / 3600;
  const out: Array<{ leftPct: number; label: string }> = [];
  const baseHourMs = now - (parts.minute * 60 + parts.second) * 1000;
  for (let h = 1; h <= 4; h++) {
    const hoursAgo = h + fracHour - 1;
    if (hoursAgo < 0.35 || hoursAgo > PAST_SPAN_HOURS + 0.05) continue;
    const leftPct = GANTT_NOW_PCT - hoursAgo * GANTT_HOUR_PCT;
    if (leftPct < -1 || leftPct > GANTT_NOW_PCT - 12) continue;
    const ts = baseHourMs - (h - 1) * HOUR_MS;
    out.push({ leftPct: Math.max(0, leftPct), label: formatEtHour(ts) });
  }
  return out.reverse();
}

type DepEdge = { key: string; d: string; active: boolean };

export type TimelineDecideTarget = {
  askId?: string | null;
  kind?: "decision" | "attention" | "proposal" | "held-work" | "blocked-work";
  key?: string;
  workId?: string | null;
  agentIds?: string[];
  ambiguous?: boolean;
};

export type FeatureGanttProps = {
  timing: FeatureTimelineTiming;
  projectName: string;
  /** Only this project's ideas are offered; an idea with no project recorded stays. */
  projectId?: string;
  live: boolean;
  loading?: boolean;
  now: number;
  asOfMs: number | null;
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
  onAskOverlord: (text?: string) => void;
  onOpenDecide?: (target?: TimelineDecideTarget) => void;
  onOpenTry?: () => void;
  onOpenAgent?: (agentId: string) => void;
  onOpenFeature?: (key: string) => void;
  problems?: readonly string[];
  /** What the last Ask Overlord press did; null until one is pressed. */
  askNote?: { text: string; error?: boolean } | null;
  onRetry?: () => void;
};

export function FeatureGantt({
  timing,
  projectName,
  projectId,
  live,
  loading = false,
  now,
  asOfMs,
  selectedKey,
  onSelect,
  onAskOverlord,
  onOpenDecide,
  onOpenTry,
  onOpenFeature,
  problems,
  askNote,
  onRetry,
}: FeatureGanttProps) {
  const [filter, setFilter] = useState<GanttCategory | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [ideaNote, setIdeaNote] = useState<string | null>(null);
  const [busyIdeaId, setBusyIdeaId] = useState<string | null>(null);
  const [edges, setEdges] = useState<DepEdge[]>([]);
  const [labelClear, setLabelClear] = useState<Readonly<Record<string, LabelClear>>>({});
  const [svgSize, setSvgSize] = useState<{ w: number; h: number }>({ w: 1000, h: 400 });

  const chartInnerRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const barAnchorRefs = useRef(new Map<string, HTMLSpanElement>());

  const inboxCards = useInboxCards();
  // refreshInboxCards never rejects: still not loaded once it settles means the request failed.
  const [ideasFailed, setIdeasFailed] = useState(false);
  const loadIdeas = () => {
    setIdeasFailed(false);
    void refreshInboxCards().then(() => setIdeasFailed(!isInboxLoadedOnce()));
  };
  useEffect(loadIdeas, []);
  const inboxLoaded = isInboxLoadedOnce() || inboxCards.length > 0;
  const openIdeas = useMemo(() => {
    const mine = inboxCards.filter(c => c.status === "parked" && ideaInProject(c, projectId));
    const waiting = mine.filter(c => !c.parkedAt);
    const deferred = mine.filter(c => !!c.parkedAt);
    return [...waiting, ...deferred];
  }, [inboxCards, projectId]);

  const known = live && timing.timeline.known;
  const allRows = useMemo(() => buildRows(timing, now), [timing, now]);
  const rowByKey = useMemo(() => new Map(allRows.map(r => [r.key, r])), [allRows]);
  const barsByKey = useMemo(() => new Map(allRows.map(r => [r.key, computeBar(r, now)])), [allRows, now]);

  const counts = useMemo<Record<GanttCategory, number | null>>(() => {
    if (!known) return { moving: null, frozen: null, waiting: null, planned: null, finished: null };
    return {
      moving: allRows.filter(r => r.category === "moving").length,
      frozen: allRows.filter(r => r.category === "frozen").length,
      waiting: allRows.filter(r => r.category === "waiting" && !r.isIdle).length,
      planned: allRows.filter(r => r.category === "planned").length,
      // Count the rows the owner can see, so "finished today" never promises more than the list shows.
      finished: allRows.filter(r => r.category === "finished" && r.endedAt !== null && r.endedAt >= timing.todayStartEtMs && r.endedAt <= now).length,
    };
  }, [known, allRows, timing.todayStartEtMs, now]);

  const hasFutureEstimate = useMemo(() => allRows.some(r =>
    r.estimate.bucket === "under an hour" || r.estimate.bucket === "tonight" || r.estimate.bucket === "this week",
  ), [allRows]);

  const selected = selectedKey ? rowByKey.get(selectedKey) ?? null : null;
  useEffect(() => {
    if (selectedKey && !rowByKey.has(selectedKey)) onSelect(null);
  }, [selectedKey, rowByKey, onSelect]);
  useEffect(() => { setDetailOpen(false); }, [selectedKey]);

  const finishedRows = useMemo(() => allRows.filter(r => r.category === "finished"), [allRows]);
  const activeRows = useMemo(() => allRows.filter(r => r.category !== "finished"), [allRows]);
  const selectedFinished = selected?.category === "finished";
  // Only a press on the fold line is remembered. Selecting a finished feature or filtering to finished work opens it for now.
  const [finishedOpen, setFinishedOpen] = useState(() => selectedFinished || readFinishedOpen(storage));
  useLayoutEffect(() => { if (selectedFinished) setFinishedOpen(true); }, [selectedKey, selectedFinished]);
  const toggleFinished = () => {
    writeFinishedOpen(storage, !finishedOpen);
    setFinishedOpen(!finishedOpen);
  };
  // Bring a selected finished row into view once its fold is open; a refresh does not move the list.
  useLayoutEffect(() => {
    if (selectedKey && selectedFinished && finishedOpen) rowRefs.current.get(selectedKey)?.scrollIntoView({ block: "nearest" });
  }, [selectedKey, selectedFinished, finishedOpen]);
  const focusKeys = [
    ...activeRows.map(r => r.key),
    ...(finishedRows.length ? [FOLD_FOCUS_KEY] : []),
    ...(finishedOpen ? finishedRows.map(r => r.key) : []),
  ];

  const hourTicks = useMemo(() => pastHourTicks(now), [now]);

  // Redraw SVG elbow connectors from recorded dependencies only, on layout/resize/selection change.
  const depSignature = useMemo(() => allRows.map(r => `${r.key}:${r.dependsOn.join(",")}`).join("|"), [allRows]);
  useLayoutEffect(() => {
    const recompute = () => {
      const container = chartInnerRef.current;
      if (!container) return;
      const cRect = container.getBoundingClientRect();
      const w = Math.max(1, Math.round(cRect.width));
      const h = Math.max(1, Math.round(cRect.height));
      setSvgSize(prev => (prev.w === w && prev.h === h ? prev : { w, h }));

      const nextEdges: DepEdge[] = [];
      const nextLabelClear: Record<string, LabelClear> = {};
      const turns: Array<{ x: number; top: number; bottom: number }> = [];
      for (const child of allRows) {
        if (!child.dependsOn.length) continue;
        const childAnchor = barAnchorRefs.current.get(child.key);
        const childRowEl = rowRefs.current.get(child.key);
        if (!childAnchor || !childRowEl) continue;
        const chRect = childRowEl.getBoundingClientRect();
        const chBarRect = childAnchor.getBoundingClientRect();
        const y2 = chRect.top - cRect.top + chRect.height / 2;
        const x2 = chBarRect.left - cRect.left;

        const trackRect = childAnchor.parentElement?.getBoundingClientRect();
        const turnBack = ((trackRect?.width ?? 0) * ELBOW_BACK_PCT) / 100;
        const trackLeft = (trackRect?.left ?? cRect.left) - cRect.left;
        const clearLabel = (key: string, turnX: number, vertical: "above" | "below") => {
          const bar = barsByKey.get(key);
          if (!trackRect || !bar?.dashedLabel || bar.dashedLabelLeftPct === null) return;
          const px = Math.ceil(turnX - trackLeft);
          if (px <= (bar.dashedLabelLeftPct / 100) * trackRect.width || px <= (nextLabelClear[key]?.leftPx ?? 0)) return;
          nextLabelClear[key] = trackRect.width - px >= 96 ? { leftPx: px } : { vertical };
        };

        for (const parentKey of child.dependsOn) {
          if (!rowByKey.has(parentKey)) continue;
          const parentAnchor = barAnchorRefs.current.get(parentKey);
          const parentRowEl = rowRefs.current.get(parentKey);
          if (!parentAnchor || !parentRowEl) continue;
          const pRect = parentRowEl.getBoundingClientRect();
          const pBarRect = parentAnchor.getBoundingClientRect();
          const y1 = pRect.top - cRect.top + pRect.height / 2;
          const x1 = pBarRect.right - cRect.left;
          const active = selectedKey === parentKey || selectedKey === child.key;
          // Finished work no longer holds anything up, and its line would cross the whole chart: draw it only when asked about.
          if (!active && rowByKey.get(parentKey)?.category === "finished") continue;
          // Turn just before the waiting bar; only when it starts no later than the blocker ends, turn right after the blocker.
          const elbowX = x2 - turnBack > x1 ? x2 - turnBack : x1 + 8;
          const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} L ${elbowX.toFixed(1)} ${y1.toFixed(1)} L ${elbowX.toFixed(1)} ${y2.toFixed(1)} L ${Math.max(0, x2).toFixed(1)} ${y2.toFixed(1)}`;
          nextEdges.push({ key: `${parentKey}->${child.key}`, d, active });
          turns.push({ x: elbowX, top: Math.min(y1, y2), bottom: Math.max(y1, y2) });
          // The line leaves the blocker toward the waiting row, so a label with no room beside it goes on the other side.
          clearLabel(parentKey, elbowX, y2 < y1 ? "below" : "above");
          if (x2 <= elbowX) clearLabel(child.key, elbowX, y2 < y1 ? "above" : "below");
        }
      }
      // A line can also pass rows it does not belong to: move their labels past it when they would sit on it.
      turns.sort((a, b) => a.x - b.x);
      for (const row of allRows) {
        const bar = barsByKey.get(row.key);
        const rowEl = rowRefs.current.get(row.key);
        const track = barAnchorRefs.current.get(row.key)?.parentElement?.getBoundingClientRect();
        const label = rowEl?.querySelector<HTMLElement>(".fg-bar-label");
        if (!rowEl || !track || !label || !bar || bar.dashedLabelLeftPct === null || nextLabelClear[row.key]?.vertical) continue;
        const mid = rowEl.getBoundingClientRect().top - cRect.top + rowEl.offsetHeight / 2;
        const natural = (bar.dashedLabelLeftPct / 100) * track.width;
        let left = nextLabelClear[row.key]?.leftPx ?? natural;
        for (const turn of turns) {
          const x = turn.x - (track.left - cRect.left);
          if (turn.top >= mid - 1 || turn.bottom <= mid + 1 || x < left || x > left + label.scrollWidth) continue;
          if (track.width - x >= label.scrollWidth) left = Math.ceil(x) + 1;
        }
        if (left > natural) nextLabelClear[row.key] = { leftPx: left };
      }
      // Draw inactive lines first, active selected lines last (on top).
      nextEdges.sort((a, b) => Number(a.active) - Number(b.active));
      setEdges(nextEdges);
      setLabelClear(prev => {
        const prevKeys = Object.keys(prev);
        const nextKeys = Object.keys(nextLabelClear);
        if (prevKeys.length !== nextKeys.length) return nextLabelClear;
        for (const k of nextKeys) {
          if (prev[k]?.leftPx !== nextLabelClear[k]?.leftPx || prev[k]?.vertical !== nextLabelClear[k]?.vertical) {
            return nextLabelClear;
          }
        }
        return prev;
      });
    };

    recompute();
    const el = chartInnerRef.current;
    if (!el || typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", recompute);
      return () => window.removeEventListener("resize", recompute);
    }
    const ro = new ResizeObserver(recompute);
    ro.observe(el);
    window.addEventListener("resize", recompute);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", recompute);
    };
  }, [allRows, rowByKey, selectedKey, depSignature, barsByKey, finishedOpen]);

  const toggleFilter = (cat: GanttCategory) => {
    const next = filter === cat ? null : cat;
    setFilter(next);
    if (next === "finished") setFinishedOpen(true);
    else if (filter === "finished") setFinishedOpen(selectedFinished || readFinishedOpen(storage));
  };

  const onRowKeyDown = (e: KeyboardEvent<HTMLButtonElement>, key: string) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const targetKey = focusKeys[focusKeys.indexOf(key) + (e.key === "ArrowDown" ? 1 : -1)];
      if (targetKey) rowRefs.current.get(targetKey)?.focus();
    } else if (e.key === "Escape" && selectedKey) {
      e.preventDefault();
      onSelect(null);
    }
  };

  const askForGap = (gap: TimelineGap) => {
    const verb = gap.actionLabel === "Plan it" ? "Plan this:" : gap.actionLabel === "Ask what happened" ? "What happened here?" : "Suggest the next feature:";
    onAskOverlord(`${verb} ${gap.title}\n${gap.description}`);
  };

  const startIdea = (card: InboxCard) => {
    onAskOverlord(`Start this idea: ${ideaTitle(card)}\n${card.text ?? ""}`.trim());
  };

  const unparkIdea = async (card: InboxCard) => {
    setIdeaNote(null);
    setBusyIdeaId(card.id);
    try {
      // Same as the Inbox: clear the park only. "accepted" would also approve the idea.
      await triageInbox({ action: "update", cardId: card.id, patch: { status: "parked", parkedAt: null } });
    } catch (e) {
      setIdeaNote(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyIdeaId(null);
    }
  };

  const asOfText = !known
    ? (loading ? "Checking status…" : "Status unknown")
    : asOfMs !== null
      ? `As of ${formatEtTime(asOfMs)} ET${hasFutureEstimate ? ". Times after now are guesses" : ""}`
      : hasFutureEstimate
        ? "Times after now are guesses"
        : "";

  const kpiDefs: Array<{ id: GanttCategory; label: string; title: string }> = [
    { id: "moving", label: "moving", title: "Filter to features actively moving" },
    { id: "frozen", label: "frozen", title: "Filter to stopped or stalled features" },
    { id: "waiting", label: "waiting on you", title: "Filter to features waiting on your answer or ready to try" },
    { id: "planned", label: "planned", title: "Filter to planned and approved features" },
    { id: "finished", label: "finished today", title: "Count of features finished since midnight ET" },
  ];

  const targetForActionable = (row: GanttRow, item: ActionableItem): TimelineDecideTarget => {
    if (item.kind === "held-work") {
      return { kind: "held-work", workId: item.id, askId: `held:${item.id}`, key: row.key };
    }
    if (item.kind === "blocked-unit") {
      return { kind: "blocked-work", workId: item.id, askId: `blocked:${item.id}`, key: row.key };
    }
    return { askId: item.id, key: row.key };
  };

  const shortChoiceLabel = (item: ActionableItem): string => {
    const raw = item.text.trim().replace(/\s+/g, " ");
    const label = raw || item.id;
    return label.length > 28 ? `${label.slice(0, 27).trimEnd()}…` : label;
  };

  const renderPrimaryAction = (row: GanttRow): ReactNode => {
    if (row.category === "waiting") {
      if (row.isIdle) return null;
      if (row.isReadyToTry && onOpenTry) {
        return <button type="button" className="mock-b1" onClick={onOpenTry}>Try it</button>;
      }
      if (onOpenDecide) {
        if (row.actionableItems.length > 1) {
          return (
            <>
              {row.actionableItems.map(item => (
                <button
                  key={`${item.kind}:${item.id}`}
                  type="button"
                  className="mock-b1"
                  data-actionable-kind={item.kind}
                  data-actionable-id={item.id}
                  title={item.text}
                  onClick={() => onOpenDecide(targetForActionable(row, item))}
                >
                  Go to Decide: {shortChoiceLabel(item)}
                </button>
              ))}
            </>
          );
        }
        if (row.actionableItems.length === 1) {
          return (
            <button type="button" className="mock-b1" onClick={() => onOpenDecide(targetForActionable(row, row.actionableItems[0]))}>
              Go to Decide
            </button>
          );
        }
        return (
          <button
            type="button"
            className="mock-b1"
            onClick={() => onOpenDecide({
              askId: row.ask?.id ?? null,
              workId: row.actionableWorkId,
              key: row.key,
              ...(row.actionableWorkId ? { kind: "held-work" as const } : {}),
            })}
          >
            Go to Decide
          </button>
        );
      }
    }
    if (row.category === "frozen") {
      return <button type="button" className="mock-b1" onClick={() => onAskOverlord(`What happened with "${row.name}"? ${row.reason ?? ""}`.trim())}>Ask what happened</button>;
    }
    if (row.category === "planned" && row.awaitingOwnerOk && onOpenDecide) {
      return <button type="button" className="mock-b1" onClick={() => onOpenDecide({ kind: "proposal", askId: row.key, key: row.key })}>Go to Decide</button>;
    }
    return null;
  };

  const selectedNote = (() => {
    if (!selected) return "";
    const plannedBlocked = selected.holdsUp.filter(k => rowByKey.get(k)?.category === "planned").length;
    if (plannedBlocked > 0) {
      return `${plannedBlocked} planned ${plannedBlocked === 1 ? "feature" : "features"} can't start until this is live.`;
    }
    if (selected.plainReason) return selected.plainReason;
    if (selected.ask?.text) return plainOwnerReason(selected.ask.text);
    if (selected.reason) return plainOwnerReason(selected.reason, selected.reasonCode, { askOpen: selected.category === "waiting" && !selected.isIdle });
    if (selected.next) return selected.next;
    return "";
  })();

  const renderRow = (row: GanttRow): ReactNode => {
    const bar = barsByKey.get(row.key)!;
    const isSelected = selectedKey === row.key;
    const isDim = filter !== null && (row.category !== filter || (filter === "waiting" && row.isIdle));
    const showWorkingPill = row.category === "moving"
      && row.startedAt !== null
      && row.estimate.medianMs !== null
      && now - row.startedAt > row.estimate.medianMs;
    const showFrozenPill = row.category === "frozen" && !row.neverStarted && row.frozenMs !== null;
    const badges = row.agentBadges.slice(0, MAX_MASCOTS);
    const extraBadges = Math.max(0, row.agentBadges.length - MAX_MASCOTS);

    // Anchor span used by SVG connector measurement: left edge = start of dashed/solid bar, right edge = end of estimate/solid bar.
    const anchorLeft = bar.dashedLeftPct ?? bar.solidLeftPct ?? GANTT_NOW_PCT;
    const anchorRight = bar.dashedLeftPct !== null && bar.dashedWidthPct !== null
      ? bar.dashedLeftPct + bar.dashedWidthPct
      : bar.solidLeftPct !== null && bar.solidWidthPct !== null
        ? bar.solidLeftPct + bar.solidWidthPct
        : GANTT_NOW_PCT;

    return (
      <button
        key={row.key}
        ref={el => {
          if (el) rowRefs.current.set(row.key, el);
          else rowRefs.current.delete(row.key);
        }}
        type="button"
        className="fg-row mock-row"
        data-testid="fg-row"
        data-feature={row.key}
        data-cat={row.category}
        data-idle={row.isIdle || undefined}
        data-dim={isDim || undefined}
        aria-pressed={isSelected}
        onClick={() => onSelect(isSelected ? null : row.key)}
        onKeyDown={e => onRowKeyDown(e, row.key)}
      >
        <span className="fg-row-label">
          <span className="fg-row-title">{row.name}</span>
          <span className="fg-row-sub">{row.subLabel}</span>
        </span>
        <span className="fg-row-track">
          <span
            ref={el => {
              if (el) barAnchorRefs.current.set(row.key, el);
              else barAnchorRefs.current.delete(row.key);
            }}
            aria-hidden="true"
            style={{
              position: "absolute",
              top: 17,
              height: 14,
              left: `${anchorLeft}%`,
              width: `${Math.max(0.5, anchorRight - anchorLeft)}%`,
              pointerEvents: "none",
            }}
          />

          {bar.solidLeftPct !== null && bar.solidWidthPct !== null && (
            <span
              className={bar.isStub ? "fg-bar-stub" : "fg-bar-solid"}
              data-cat={row.category}
              data-idle={row.isIdle || undefined}
              data-stub={bar.isStub || undefined}
              style={{ left: `${bar.solidLeftPct}%`, width: `${bar.solidWidthPct}%` }}
              aria-hidden="true"
            />
          )}

          {bar.dashedLeftPct !== null && bar.dashedWidthPct !== null && (
            <span
              className="fg-bar-dashed"
              data-cat={row.category}
              data-idle={row.isIdle || undefined}
              style={{ left: `${bar.dashedLeftPct}%`, width: `${bar.dashedWidthPct}%` }}
              aria-hidden="true"
            />
          )}

          {bar.edgePct !== null && (showWorkingPill || showFrozenPill || badges.length > 0) && (
            <span className="fg-edge-cluster" style={{ width: `${bar.edgePct}%` }} aria-hidden="true">
              {showFrozenPill && (
                <span className="fg-pill" data-tone="frozen">
                  Frozen {formatDurationShort(row.frozenMs!)}
                </span>
              )}
              {!showFrozenPill && showWorkingPill && (
                <span className="fg-pill">
                  Working {formatDurationShort(now - row.startedAt!)}
                </span>
              )}
              {badges.map(badge => (
                <img
                  key={badge.id}
                  className="fg-mascot"
                  data-frozen={badge.frozen || undefined}
                  src={mascotSrcFor(badge.role)}
                  alt=""
                  width={32}
                  height={32}
                />
              ))}
              {extraBadges > 0 && <span className="fg-mascot-more">+{extraBadges}</span>}
            </span>
          )}

          {bar.dashedLabel && bar.dashedLabelLeftPct !== null && (() => {
            const clear = labelClear[row.key];
            const style = clear?.leftPx !== undefined
              ? { left: `${clear.leftPx}px` }
              : clear?.vertical
                ? { left: `${bar.dashedLabelLeftPct}%`, top: clear.vertical === "above" ? 0 : 28 }
                : { left: `${bar.dashedLabelLeftPct}%` };
            return (
              <span
                className="fg-bar-label"
                data-muted={bar.dashedLabelMuted || undefined}
                style={style}
                title={bar.dashedLabel}
              >
                {bar.dashedLabel}
              </span>
            );
          })()}
        </span>
      </button>
    );
  };

  return (
    <section className="fg-win mock-win" data-testid="feature-gantt" aria-label="Timeline">
      {/* 1. Window title bar */}
      <header className="mock-ramp fg-ramp">
        <span className="mock-px fg-ramp-title">{projectName ? `Timeline: ${projectName}` : "Timeline"}</span>
        <span className="mock-win-btns" aria-hidden="true">
          <i className="mock-win-btn-min" />
          <i className="mock-win-btn-max" />
          <i className="mock-win-btn-close" />
        </span>
      </header>

      {/* 2. Sub-toolbar */}
      <div className="fg-subbar">
        <div className="fg-subbar-left">
          <button type="button" className="mock-t" onClick={() => onAskOverlord()} data-testid="fg-ask-overlord">
            Ask Overlord
          </button>
        </div>
        {asOfText && <span className="fg-asof" data-testid="fg-asof">{asOfText}</span>}
      </div>

      {problems && problems.length > 0 && (
        <div className="fg-notice" role="alert">
          <span>{problems.join(" ")}</span>
          {onRetry && <button type="button" className="mock-t" onClick={onRetry}>Retry</button>}
        </div>
      )}

      {askNote && <div className="fg-notice" role={askNote.error ? "alert" : "status"} data-testid="fg-ask-note">{askNote.text}</div>}

      {/* 3. KPI filter strip */}
      <div className="fg-kpis" role="group" aria-label="Filter timeline rows">
        {kpiDefs.map(def => {
          const val = counts[def.id];
          const pressed = filter === def.id;
          return (
            <button
              key={def.id}
              type="button"
              className="mock-t fg-kpi"
              data-cat={def.id}
              data-testid={`fg-kpi-${def.id}`}
              aria-pressed={pressed}
              title={def.title}
              onClick={() => toggleFilter(def.id)}
            >
              <span className="mock-px-kpi fg-kpi-num">{val === null ? "—" : String(val)}</span>
              <span className="fg-kpi-label">{def.label}</span>
            </button>
          );
        })}
      </div>

      {/* 4–10. Scrollable Gantt chart with sticky time axis */}
      <div className="fg-chart-slot">
      <div
        className="fg-chart-scroll"
        data-testid="fg-chart-scroll"
      >
        <div className="fg-chart-inner" ref={chartInnerRef}>
          <div className="fg-grid-layer" aria-hidden="true">
            <div className="fg-future-tint" />
            {hourTicks.filter(tick => tick.leftPct >= 1).map(tick => (
              <span key={tick.label} className="fg-grid-line" style={{ left: `${tick.leftPct}%` }} />
            ))}
            <span className="fg-grid-line" style={{ left: "60%" }} />
            <span className="fg-grid-line" style={{ left: "74%" }} />
            <span className="fg-grid-line" style={{ left: "88%" }} />
            <span className="fg-now-line" />
          </div>

          <div className="fg-axis" role="presentation">
            <div className="fg-axis-label" />
            <div className="fg-axis-track">
              {hourTicks.map(tick => (
                <span key={tick.label} className="fg-axis-tick" style={{ left: `${tick.leftPct}%` }}>{tick.label}</span>
              ))}
              <span className="mock-px fg-axis-now">Now</span>
              <span className="fg-axis-tick" style={{ left: "48.5%" }}>Next hour</span>
              <span className="fg-axis-tick" style={{ left: "61%" }}>Tonight</span>
              <span className="fg-axis-tick" style={{ left: "75%" }}>This week</span>
              <span className="fg-axis-tick" style={{ left: "89%" }}>Later</span>
            </div>
          </div>

          {edges.length > 0 && (
            <svg
              className="fg-deps-svg"
              viewBox={`0 0 ${svgSize.w} ${svgSize.h}`}
              width={svgSize.w}
              height={svgSize.h}
              aria-hidden="true"
              data-testid="fg-deps-svg"
            >
              {edges.map(edge => (
                <path
                  key={edge.key}
                  d={edge.d}
                  fill="none"
                  stroke={edge.active ? "var(--text, #f7f0ff)" : "var(--edge-dim, #7d68b8)"}
                  strokeWidth={edge.active ? 3 : 2}
                  strokeLinejoin="miter"
                  data-active={edge.active || undefined}
                />
              ))}
            </svg>
          )}

          <div className="fg-rows" role="group" aria-label="Features">
            {!allRows.length && (
              <p className="fg-empty-chart" data-testid="fg-empty">
                {!known
                  ? (loading ? "Loading timeline…" : "Status unknown: no timeline rows confirmed yet.")
                  : "Nothing is active, blocked, planned or finished yet."}
              </p>
            )}
            {activeRows.map(renderRow)}
            {finishedRows.length > 0 && (
              <button
                ref={el => {
                  if (el) rowRefs.current.set(FOLD_FOCUS_KEY, el);
                  else rowRefs.current.delete(FOLD_FOCUS_KEY);
                }}
                type="button"
                className="fg-row mock-row"
                data-testid="fg-finished-fold"
                data-cat="finished"
                data-dim={(filter !== null && filter !== "finished") || undefined}
                aria-expanded={finishedOpen}
                aria-controls={finishedOpen ? "fg-finished-rows" : undefined}
                onClick={toggleFinished}
                onKeyDown={e => onRowKeyDown(e, FOLD_FOCUS_KEY)}
              >
                <span className="fg-row-label">
                  <span className="fg-row-title"><span aria-hidden="true">{finishedOpen ? "▾" : "▸"} </span>{finishedFoldLabel(finishedRows)}</span>
                </span>
              </button>
            )}
            {finishedOpen && finishedRows.length > 0 && (
              <div id="fg-finished-rows" role="group" aria-label="Finished features">{finishedRows.map(renderRow)}</div>
            )}
          </div>
        </div>

      {/* 11–13. Bottom 3-column inspector strip */}
      <footer className="fg-bottom">
        {/* 11. Selected feature */}
        <section className="fg-col-left" aria-label="Selected feature" data-testid="fg-selected">
          {selected ? (
            <>
              <div className="fg-sec-head">
                <h2 className="mock-px" title={selected.name}>{selected.name}</h2>
                <span className="mock-rule" aria-hidden="true" />
              </div>
              {selectedNote && <p className="fg-note">{selectedNote}</p>}
              <dl className="fg-dl">
                <dt>Last sign of life</dt>
                <dd data-tone={selected.category === "frozen" ? "frozen" : undefined}>
                  {selected.lastSignAt !== null ? formatAgoShort(selected.lastSignAt, now) : "Not recorded"}
                </dd>
                <dt>Waits for</dt>
                <dd>
                  {selected.dependsOn.length > 0
                    ? selected.dependsOn.map(k => rowByKey.get(k)?.name ?? k).join(", ")
                    : selected.category === "waiting" && !selected.isReadyToTry && !selected.isIdle
                      ? "You"
                      : "Nothing"}
                </dd>
                <dt>Holds up</dt>
                <dd>
                  {selected.holdsUp.length > 0
                    ? selected.holdsUp.map(k => rowByKey.get(k)?.name ?? k).join(", ")
                    : "Nothing"}
                </dd>
              </dl>
              <div className="fg-sel-actions">
                {renderPrimaryAction(selected)}
                <button
                  type="button"
                  className="mock-t"
                  data-testid="fg-open-feature"
                  aria-expanded={onOpenFeature ? undefined : detailOpen}
                  onClick={() => (onOpenFeature ? onOpenFeature(selected.key) : setDetailOpen(v => !v))}
                >
                  {!onOpenFeature && detailOpen ? "Hide detail" : "Open feature"}
                </button>
              </div>
              {detailOpen && (
                <div className="fg-detail-inline" data-testid="fg-detail-inline">
                  <dl className="fg-dl">
                    <dt>Status</dt>
                    <dd>{selected.subLabel}</dd>
                    <dt>Started</dt>
                    <dd>{selected.startedAt !== null ? `${formatEtTime(selected.startedAt)} ET` : "Not recorded"}</dd>
                    <dt>Estimate</dt>
                    <dd>
                      {selected.estimate.label || "—"}
                      {selected.estimate.samples > 0 ? ` (${selected.estimate.samples} similar)` : ""}
                    </dd>
                    {selected.providers.length > 0 && (
                      <>
                        <dt>Providers</dt>
                        <dd>{joinGanttProviderNames(selected.providers)}</dd>
                      </>
                    )}
                    {selected.next && (
                      <>
                        <dt>Next</dt>
                        <dd>{selected.next}</dd>
                      </>
                    )}
                  </dl>
                </div>
              )}
            </>
          ) : (
            <>
              <div className="fg-sec-head">
                <h2 className="mock-px">Selected feature</h2>
                <span className="mock-rule" aria-hidden="true" />
              </div>
              <p className="fg-quiet-line">Select a row to see details.</p>
            </>
          )}
        </section>

        {/* 12. What looks missing */}
        <section className="fg-col-mid" aria-label="What looks missing" data-testid="fg-missing">
          <div className="fg-sec-head">
            <h2 className="mock-px">What looks missing</h2>
            <span className="mock-rule" aria-hidden="true" />
          </div>
          {timing.gaps.length === 0 ? (
            <p className="fg-quiet-line">Nothing obvious missing right now.</p>
          ) : (
            <ul className="fg-gap-list">
              {gapsToShow(timing.gaps).map(gap => (
                <li key={gap.key} className="fg-gap-item">
                  <div className="fg-gap-copy">
                    <div className="fg-gap-title">{gap.title}</div>
                    <div className="fg-gap-desc">{plainOwnerReason(gap.description, undefined, { askOpen: false })}</div>
                  </div>
                  <button type="button" className="mock-t" onClick={() => askForGap(gap)}>
                    {gap.actionLabel}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* 13. Ideas, not placed yet */}
        <section className="fg-col-right" aria-label="Ideas, not placed yet" data-testid="fg-ideas">
          <div className="fg-sec-head">
            <h2 className="mock-px">Ideas, not placed yet</h2>
            <span className="mock-rule" aria-hidden="true" />
          </div>
          {!inboxLoaded && ideasFailed ? (
            <p className="fg-quiet-line" role="alert">
              Ideas could not load <button type="button" className="mock-t" onClick={loadIdeas}>Retry</button>
            </p>
          ) : !inboxLoaded ? (
            <p className="fg-quiet-line">Loading ideas…</p>
          ) : openIdeas.length === 0 ? (
            <p className="fg-quiet-line">No ideas waiting right now.</p>
          ) : (
            <>
              <ul className="fg-idea-list">
                {openIdeas.slice(0, 4).map(card => {
                  const isDeferred = Boolean(card.parkedAt);
                  return (
                    <li key={card.id} className="fg-idea-item">
                      <span className="fg-idea-title" title={card.text}>{ideaTitle(card)}</span>
                      {isDeferred ? (
                        <button
                          type="button"
                          className="mock-t"
                          disabled={busyIdeaId === card.id}
                          onClick={() => void unparkIdea(card)}
                        >
                          Unpark
                        </button>
                      ) : (
                        <button type="button" className="mock-t" onClick={() => startIdea(card)}>
                          Start
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
              {openIdeas.length > 4 && (
                <button type="button" className="mock-t" onClick={() => openAgent("station:inbox")}>
                  View all {openIdeas.length} in Inbox
                </button>
              )}
              {ideaNote && <p className="fg-action-note" role="alert">{ideaNote}</p>}
            </>
          )}
        </section>
      </footer>
      </div>
      </div>
    </section>
  );
}
