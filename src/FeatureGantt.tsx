// Final Mock Skin — Timeline Gantt view (docs/PLAN_FINAL_MOCK_1222.md, Block B2).
// Pure rendering over buildFeatureTimelineTiming (src/featureTimelineTiming.ts).
// Never invents starts, ETAs, providers, dependencies, gaps, or counts.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import {
  etParts,
  formatAgoShort,
  formatDurationShort,
  formatEtDateTimeShort,
  formatEtHour,
  formatEtTime,
  HOUR_MS,
  NO_GUESS_LABEL,
  plainOwnerReason,
  type FeatureAgentBadge,
  type FeatureRowTiming,
  type FeatureTimelineTiming,
  type TimelineGap,
} from "./featureTimelineTiming";
import { finishedSubLabel, type ActionableItem, type ComingRow, type FeatureRow } from "./featureTimelineLogic";
// @ts-expect-error The shared JS module has no declarations.
import { PROVIDERS, familyLabel } from "../server/provider-registry.mjs";
import { isInboxLoadedOnce, refreshInboxCards, triageInbox, useInboxCards } from "./IdeaInbox";
import type { InboxCard } from "./types";
import { openAgent } from "./panes";
import "./featureGantt.css";

export type GanttCategory = "moving" | "frozen" | "waiting" | "planned" | "finished";

export const GANTT_NOW_PCT = 46;
export const GANTT_HOUR_PCT = 12.8;
const PAST_SPAN_HOURS = GANTT_NOW_PCT / GANTT_HOUR_PCT;
const STUB_WIDTH_PCT = 6;
const MAX_MASCOTS = 3;

const BUCKET_END_PCT: Record<"under an hour" | "tonight" | "this week", number> = {
  "under an hour": 60,
  "tonight": 74,
  "this week": 88,
};

const BUCKET_START_PCT: Record<"under an hour" | "tonight" | "this week", number> = {
  "under an hour": 46,
  "tonight": 60,
  "this week": 74,
};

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
  const t = (card.title ?? "").trim();
  if (t) return t;
  const firstLine = (card.text ?? "").trim().split(/\r?\n/)[0] ?? "";
  return firstLine.length > 56 ? `${firstLine.slice(0, 55).trimEnd()}…` : firstLine || "Untitled idea";
}

function buildRows(timing: FeatureTimelineTiming, now: number): GanttRow[] {
  const { timeline, rows: tMap, finishedRows, todayStartEtMs } = timing;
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
  const sortedFinished = [...finishedRows].sort((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0));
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

  // 3. Planned rows (coming + approved).
  const plannedMap = new Map<string, GanttRow>();
  for (const c of [...timeline.coming, ...timeline.approved]) {
    if (seen.has(c.key)) continue;
    seen.add(c.key);
    const t = tMap[c.key];
    plannedMap.set(c.key, {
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

  // Group blockers with their planned dependents so connector lines stay short and honest:
  // finished; moving rows that hold up planned work (with waiting-on-owner/moving co-blockers pulled in right before each
  // shared planned dependent, and planned dependents that need no owner OK first); remaining waiting-on-owner; ready to try;
  // independent moving rows; frozen; idle; remaining planned. Stable inside each group. Every row appears once.
  const finishedGroup = out.filter(r => r.category === "finished");
  const movingGroup = out.filter(r => r.category === "moving");
  const waitingOwnerGroup = out.filter(r => r.category === "waiting" && !r.isReadyToTry && !r.isIdle);
  const readyToTryGroup = out.filter(r => r.category === "waiting" && r.isReadyToTry);
  const frozenGroup = out.filter(r => r.category === "frozen");
  const idleGroup = out.filter(r => r.category === "waiting" && r.isIdle);
  const activeBlockerByKey = new Map([...movingGroup, ...waitingOwnerGroup].map(r => [r.key, r]));

  const placed = new Set<string>();
  const ordered: GanttRow[] = [];
  const pushOnce = (row: GanttRow) => {
    if (placed.has(row.key)) return;
    placed.add(row.key);
    ordered.push(row);
  };
  const plannedChildrenOf = (parent: GanttRow): GanttRow[] =>
    parent.holdsUp
      .map(k => plannedMap.get(k))
      .filter((c): c is GanttRow => !!c && !placed.has(c.key))
      .sort((a, b) => Number(a.awaitingOwnerOk) - Number(b.awaitingOwnerOk));
  const pushPlannedDependents = (parent: GanttRow, pullCoBlockers: boolean) => {
    for (const child of plannedChildrenOf(parent)) {
      if (placed.has(child.key)) continue;
      if (pullCoBlockers) {
        for (const depKey of child.dependsOn) {
          if (placed.has(depKey)) continue;
          const co = activeBlockerByKey.get(depKey);
          if (co) pushOnce(co);
        }
      }
      pushOnce(child);
      pushPlannedDependents(child, pullCoBlockers);
    }
  };

  for (const r of finishedGroup) pushOnce(r);
  for (const r of movingGroup) {
    if (!r.holdsUp.some(k => plannedMap.has(k))) continue;
    pushOnce(r);
    pushPlannedDependents(r, true);
  }
  for (const r of waitingOwnerGroup) {
    pushOnce(r);
    pushPlannedDependents(r, true);
  }
  for (const r of readyToTryGroup) pushOnce(r);
  for (const r of movingGroup) {
    pushOnce(r);
    pushPlannedDependents(r, false);
  }
  for (const r of frozenGroup) pushOnce(r);
  for (const r of idleGroup) {
    pushOnce(r);
    pushPlannedDependents(r, false);
  }
  for (const pr of plannedMap.values()) pushOnce(pr);
  return ordered;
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
    if (b === "under an hour" || b === "tonight" || b === "this week") {
      const s = BUCKET_START_PCT[b];
      const e = BUCKET_END_PCT[b];
      const label = row.awaitingOwnerOk ? `${b}, needs your OK` : b;
      return { ...empty, dashedLeftPct: s, dashedWidthPct: e - s, dashedLabel: label, dashedLabelLeftPct: e };
    }
    return {
      ...empty,
      dashedLabel: row.awaitingOwnerOk ? `${NO_GUESS_LABEL}, needs your OK` : NO_GUESS_LABEL,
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
  if (b === "under an hour" || b === "tonight" || b === "this week") {
    const e = BUCKET_END_PCT[b];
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
  if (b === "longer than usual") {
    return {
      solidLeftPct: startPct,
      solidWidthPct: Math.max(1.5, GANTT_NOW_PCT - startPct),
      isStub: !hasStart,
      edgePct: GANTT_NOW_PCT,
      dashedLeftPct: GANTT_NOW_PCT,
      dashedWidthPct: 8,
      dashedLabel: b,
      dashedLabelLeftPct: GANTT_NOW_PCT + 8,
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
    dashedLabel: NO_GUESS_LABEL,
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
  onRetry?: () => void;
};

export function FeatureGantt({
  timing,
  projectName,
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
  onRetry,
}: FeatureGanttProps) {
  const [filter, setFilter] = useState<GanttCategory | null>(null);
  const [detailOpen, setDetailOpen] = useState(false);
  const [ideaNote, setIdeaNote] = useState<string | null>(null);
  const [busyIdeaId, setBusyIdeaId] = useState<string | null>(null);
  const [edges, setEdges] = useState<DepEdge[]>([]);
  const [labelClear, setLabelClear] = useState<Readonly<Record<string, { leftPx?: number; above?: boolean }>>>({});
  const [svgSize, setSvgSize] = useState<{ w: number; h: number }>({ w: 1000, h: 400 });
  const [scrollMaxHeight, setScrollMaxHeight] = useState<number | null>(null);

  const chartSlotRef = useRef<HTMLDivElement>(null);
  const chartScrollRef = useRef<HTMLDivElement>(null);
  const chartInnerRef = useRef<HTMLDivElement>(null);
  const axisRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef(new Map<string, HTMLButtonElement>());
  const barAnchorRefs = useRef(new Map<string, HTMLSpanElement>());

  const inboxCards = useInboxCards();
  useEffect(() => { void refreshInboxCards(); }, []);
  const inboxLoaded = isInboxLoadedOnce() || inboxCards.length > 0;
  const openIdeas = useMemo(() => {
    const waiting = inboxCards.filter(c => c.status === "parked" && !c.parkedAt);
    const deferred = inboxCards.filter(c => c.status === "parked" && !!c.parkedAt);
    return [...waiting, ...deferred];
  }, [inboxCards]);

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
      finished: timing.finishedToday,
    };
  }, [known, allRows, timing.finishedToday]);

  const hasFutureEstimate = useMemo(() => allRows.some(r =>
    r.estimate.bucket === "under an hour" || r.estimate.bucket === "tonight" || r.estimate.bucket === "this week",
  ), [allRows]);

  const selected = selectedKey ? rowByKey.get(selectedKey) ?? null : null;
  useEffect(() => {
    if (selectedKey && !rowByKey.has(selectedKey)) onSelect(null);
  }, [selectedKey, rowByKey, onSelect]);
  useEffect(() => { setDetailOpen(false); }, [selectedKey]);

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
      const nextLabelClear: Record<string, { leftPx?: number; above?: boolean }> = {};
      for (const child of allRows) {
        if (!child.dependsOn.length) continue;
        const childAnchor = barAnchorRefs.current.get(child.key);
        const childRowEl = rowRefs.current.get(child.key);
        if (!childAnchor || !childRowEl) continue;
        const chRect = childRowEl.getBoundingClientRect();
        const chBarRect = childAnchor.getBoundingClientRect();
        const y2 = chRect.top - cRect.top + chRect.height / 2;
        const x2 = chBarRect.left - cRect.left;

        const childBar = barsByKey.get(child.key);
        const isNoGuess = !!childBar?.dashedLabel && childBar.dashedLabel.startsWith(NO_GUESS_LABEL);
        let maxIncomingRight = -Infinity;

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
          const elbowX = x1 + 8;
          const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} L ${elbowX.toFixed(1)} ${y1.toFixed(1)} L ${elbowX.toFixed(1)} ${y2.toFixed(1)} L ${Math.max(0, x2).toFixed(1)} ${y2.toFixed(1)}`;
          nextEdges.push({ key: `${parentKey}->${child.key}`, d, active });
          if (isNoGuess) maxIncomingRight = Math.max(maxIncomingRight, elbowX, x2);
        }

        if (isNoGuess && Number.isFinite(maxIncomingRight)) {
          const trackRect = childAnchor.parentElement?.getBoundingClientRect();
          if (trackRect) {
            const labelBasePx = ((childBar!.dashedLabelLeftPct ?? GANTT_NOW_PCT) / 100) * trackRect.width;
            const clearRightPx = maxIncomingRight + cRect.left - trackRect.left + 6;
            if (clearRightPx > labelBasePx) {
              nextLabelClear[child.key] = trackRect.width - clearRightPx >= 96
                ? { leftPx: Math.ceil(clearRightPx) }
                : { above: true };
            }
          }
        }
      }
      // Draw inactive lines first, active selected lines last (on top).
      nextEdges.sort((a, b) => Number(a.active) - Number(b.active));
      setEdges(nextEdges);
      setLabelClear(prev => {
        const prevKeys = Object.keys(prev);
        const nextKeys = Object.keys(nextLabelClear);
        if (prevKeys.length !== nextKeys.length) return nextLabelClear;
        for (const k of nextKeys) {
          if (prev[k]?.leftPx !== nextLabelClear[k]?.leftPx || prev[k]?.above !== nextLabelClear[k]?.above) {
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
  }, [allRows, rowByKey, selectedKey, depSignature, barsByKey]);

  // Snap the chart scroll viewport height to whole rows when overflowing so no row title is sliced at rest.
  useLayoutEffect(() => {
    const snap = () => {
      const slot = chartSlotRef.current;
      const scroll = chartScrollRef.current;
      const inner = chartInnerRef.current;
      if (!slot || !scroll || !inner || !allRows.length) {
        setScrollMaxHeight(null);
        return;
      }
      const avail = slot.clientHeight;
      if (avail <= 0) return;
      const axisH = axisRef.current?.offsetHeight || 30;
      const firstRowEl = rowRefs.current.get(allRows[0].key);
      const rowH = firstRowEl?.offsetHeight || 48;
      const contentH = axisH + allRows.length * rowH;
      if (contentH > avail + 1) {
        const wholeRows = Math.max(1, Math.floor((avail - axisH) / rowH));
        const nextMax = axisH + wholeRows * rowH;
        setScrollMaxHeight(prev => (prev === nextMax ? prev : nextMax));
      } else {
        setScrollMaxHeight(prev => (prev === null ? prev : null));
      }
    };
    snap();
    const slot = chartSlotRef.current;
    if (!slot || typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", snap);
      return () => window.removeEventListener("resize", snap);
    }
    const ro = new ResizeObserver(snap);
    ro.observe(slot);
    window.addEventListener("resize", snap);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", snap);
    };
  }, [allRows]);

  const toggleFilter = (cat: GanttCategory) => setFilter(cur => (cur === cat ? null : cat));

  const onRowKeyDown = (e: KeyboardEvent<HTMLButtonElement>, idx: number) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const targetIdx = e.key === "ArrowDown" ? Math.min(allRows.length - 1, idx + 1) : Math.max(0, idx - 1);
      const targetKey = allRows[targetIdx]?.key;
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
      await triageInbox({ action: "update", cardId: card.id, patch: { status: "accepted" } });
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
      <div className="fg-chart-slot" ref={chartSlotRef}>
      <div
        className="fg-chart-scroll"
        data-testid="fg-chart-scroll"
        ref={chartScrollRef}
        style={scrollMaxHeight !== null ? { maxHeight: `${scrollMaxHeight}px`, flex: "0 0 auto" } : undefined}
      >
        <div className="fg-chart-inner" ref={chartInnerRef}>
          <div className="fg-grid-layer" aria-hidden="true">
            <div className="fg-future-tint" />
            {hourTicks.map(tick => (
              <span key={tick.label} className="fg-grid-line" style={{ left: `${tick.leftPct}%` }} />
            ))}
            <span className="fg-grid-line" style={{ left: "60%" }} />
            <span className="fg-grid-line" style={{ left: "74%" }} />
            <span className="fg-grid-line" style={{ left: "88%" }} />
            <span className="fg-now-line" />
          </div>

          <div className="fg-axis" role="presentation" ref={axisRef}>
            <div className="fg-axis-label" />
            <div className="fg-axis-track">
              <div className="fg-axis-future-bg" aria-hidden="true" />
              {hourTicks.map(tick => (
                <span key={tick.label} className="fg-axis-tick" style={{ left: `${tick.leftPct}%` }}>{tick.label}</span>
              ))}
              <span className="mock-px fg-axis-now">Now</span>
              <span className="fg-axis-tick" style={{ left: "46%" }}>Next hour</span>
              <span className="fg-axis-tick" style={{ left: "60%" }}>Tonight</span>
              <span className="fg-axis-tick" style={{ left: "74%" }}>This week</span>
              <span className="fg-axis-tick" style={{ left: "88%" }}>Later</span>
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
            {allRows.map((row, idx) => {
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
                  onKeyDown={e => onRowKeyDown(e, idx)}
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
                      <span className="fg-edge-cluster" style={{ left: `${bar.edgePct}%` }} aria-hidden="true">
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
                      const hasOutgoingEdge = row.holdsUp.some(k => rowByKey.has(k));
                      const hasIncomingEdge = row.dependsOn.some(k => rowByKey.has(k));
                      const clear = labelClear[row.key];
                      const style = clear?.leftPx !== undefined
                        ? { left: `${clear.leftPx}px`, marginLeft: 0 }
                        : clear?.above
                          ? { left: `${bar.dashedLabelLeftPct}%`, top: 2, transform: "none" }
                          : { left: `${bar.dashedLabelLeftPct}%` };
                      return (
                        <span
                          className="fg-bar-label"
                          data-muted={bar.dashedLabelMuted || undefined}
                          data-has-edge={hasOutgoingEdge || hasIncomingEdge || undefined}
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
            })}
          </div>
        </div>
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
              {timing.gaps.slice(0, 3).map(gap => (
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
          {!inboxLoaded ? (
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
    </section>
  );
}
