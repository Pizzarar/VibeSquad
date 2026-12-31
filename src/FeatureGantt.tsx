// Final Mock Skin: the Timeline page. One row per feature; its bar is progress (one segment per piece), never time.
// Rendering only: rows come from featureTimelineTiming.ts, features and pieces from featureGroups.ts.
// Never invents starts, estimates, providers, dependencies, gaps, or counts.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import {
  formatAgoShort,
  formatEtTime,
  gapsToShow,
  ideaInProject,
  NO_GUESS_LABEL,
  plainOwnerReason,
  type FeatureAgentBadge,
  type FeatureRowTiming,
  type FeatureTimelineTiming,
  type TimelineGap,
} from "./featureTimelineTiming";
import { ownerText, type ActionableItem, type FeatureRow } from "./featureTimelineLogic";
import { groupCategory, groupFeatures, groupStatusLine, uniqItems, type FeatureGroup, type FeatureGroupCategory, type FeatureGroupsExtra, type FeaturePiece, type PieceState } from "./featureGroups";
import {
  buildCalmMissing, buildCalmTimeline, CALM_MAX_ROWS, calmBottomPanels, calmCategory, calmHiddenWaitingCount, calmOpenFeatureLabel, calmRowsThatFit, calmSingleStateWord, calmSplitPieces, calmStatusLine, confirmedBuiltNotLivePieces, frozenPieceCount, selectCalmRows, type CalmFilter, type CalmGroup,
} from "./featureTimelineCalm";
import { useCalmTimeline, writeCalmTimeline } from "./timelineCalmSwitch";
// @ts-expect-error The shared JS module has no declarations.
import { PROVIDERS, familyLabel } from "../server/provider-registry.mjs";
import { isInboxLoadedOnce, refreshInboxCards, triageInbox, useInboxCards } from "./IdeaInbox";
import type { InboxCard } from "./types";
import { openAgent } from "./panes";
import {
  barPieces, FINISHED_FOLD_KEY, foldedLabel, leadPiece, MORE_FOLD_KEY, pieceUnit, piecesDomId, plural, readFold, rowsThatFit, shownPieces, splitGroups, writeFold,
} from "./featureGanttOrder";
import { noteOpenedFrom } from "./featurePageBack.ts";
import { SuiteProgressRow } from "./SuiteProgress.tsx";
import { matchSuiteProgressForSelection, projectTimingForSuiteMatch, useSuiteProgress } from "./suiteProgress.ts";
import type { PaseoAgent } from "./agentTypes.ts";
import "./featureGantt.css";

type RowCategory = "moving" | "frozen" | "waiting" | "planned" | "finished";

/** Used until the page has been measured, and as the least shown in a very short window (which then scrolls). */
const FIRST_ROWS = 7;
const MIN_ROWS = 3;
const ROW_HEIGHT = 42;
const LINE_HEIGHT = 28;
const MAX_PIECES = 8;
const storage = () => localStorage;
const READY_TO_TRY = /ready for you to try/i;

const STATE_WORD: Record<PieceState, string> = {
  built: "Built", checking: "Checking", building: "Building", idle: "Idle", notStarted: "Not started",
  neverStarted: "Never started", frozen: "Frozen", waiting: "Waiting on you", doneNoCode: "Marked done, no code recorded", live: "Live",
};

/** What the page knows about one timeline row, for the panel and its actions. */
type RowInfo = {
  key: string;
  name: string;
  category: RowCategory;
  lastSignAt: number | null;
  providers: string[];
  agentBadges: FeatureAgentBadge[];
  dependsOn: string[];
  holdsUp: string[];
  estimate: FeatureRowTiming["estimate"] | null;
  awaitingOwnerOk: boolean;
  isReadyToTry: boolean;
  isIdle: boolean;
  plainReason: string | null;
  reason: string | null;
  reasonCode: string | null;
  next: string | null;
  ask: FeatureRow["ask"];
  actionableItems: ActionableItem[];
  actionableWorkId: string | null;
};

function categoryOfFeature(row: FeatureRow, t: FeatureRowTiming | undefined): RowCategory {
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

function rowInfo(timing: FeatureTimelineTiming): Map<string, RowInfo> {
  const { timeline, rows, finishedRows, landedTodayRows } = timing;
  const out = new Map<string, RowInfo>();
  const add = (key: string, name: string, category: RowCategory, over: Partial<RowInfo> = {}) => {
    if (out.has(key)) return;
    const t = rows[key];
    out.set(key, {
      key, name, category,
      lastSignAt: t?.lastSignAt ?? null,
      providers: t?.providers ?? [],
      agentBadges: t?.agentBadges ?? [],
      dependsOn: t?.dependsOn ?? [],
      holdsUp: t?.holdsUp ?? [],
      estimate: t?.estimate ?? null,
      awaitingOwnerOk: false, isReadyToTry: false, isIdle: false,
      plainReason: t?.plainReason ?? null,
      reason: null, reasonCode: null, next: null, ask: null, actionableItems: [], actionableWorkId: null,
      ...over,
    });
  };
  for (const row of [...timeline.shown, ...timeline.quiet]) {
    const category = categoryOfFeature(row, rows[row.key]);
    const isIdle = row.state === "idle" && category === "waiting";
    add(row.key, row.name, category, {
      isIdle,
      isReadyToTry: category === "waiting" && !isIdle && READY_TO_TRY.test(row.ask?.text ?? row.reason ?? ""),
      reason: row.reason, reasonCode: row.reasonCode, next: row.next, ask: row.ask,
      actionableItems: row.actionableItems ?? [], actionableWorkId: row.actionableWorkId ?? null,
    });
  }
  for (const c of [...timeline.approved, ...timeline.coming]) add(c.key, c.name, "planned", { awaitingOwnerOk: c.awaitingOwnerOk });
  for (const f of [...finishedRows, ...landedTodayRows]) add(f.key, f.name, "finished", { lastSignAt: rows[f.key]?.lastSignAt ?? f.endedAt });
  return out;
}

/** Agents recorded as working right now. In Calm mode, only workers (`kind === "worker"`) count, never leads or buddies. */
function agentsWorking(extra?: FeatureGroupsExtra, workersOnly = false): Set<string> {
  return new Set((extra?.views ?? []).flatMap(v => v.members)
    .filter(m => !workersOnly || m.kind === "worker")
    .map(m => m.agent)
    .filter(a => a.status === "running" || a.status === "initializing").map(a => a.id));
}

function parseWaitMs(raw: string | null | undefined): number | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/** Earliest recorded waiting timestamp (heldAt/parkedAt first, then row lastSignAt) for a timeline row. */
function waitingSinceByRow(
  infoByKey: Map<string, RowInfo>,
  groupsExtra?: FeatureGroupsExtra,
): Map<string, number> {
  const workById = new Map<string, { heldAt?: string | null; parkedAt?: string | null }>();
  for (const w of groupsExtra?.status?.work ?? []) {
    if (w?.workId) workById.set(w.workId.trim().toLowerCase(), w);
  }
  const out = new Map<string, number>();
  for (const [key, row] of infoByKey) {
    if (row.category !== "waiting") continue;
    const heldTimes: number[] = [];
    const candidateWorkIds = new Set<string>();
    if (key.startsWith("work:")) candidateWorkIds.add(key.slice(5).trim().toLowerCase());
    if (row.actionableWorkId) candidateWorkIds.add(row.actionableWorkId.trim().toLowerCase());
    for (const item of row.actionableItems) {
      if (item.kind === "held-work") candidateWorkIds.add(item.id.trim().toLowerCase());
    }
    for (const wid of candidateWorkIds) {
      const w = workById.get(wid);
      const t = parseWaitMs(w?.heldAt) ?? parseWaitMs(w?.parkedAt);
      if (t !== null) heldTimes.push(t);
    }
    if (heldTimes.length > 0) {
      out.set(key, Math.min(...heldTimes));
    } else if (typeof row.lastSignAt === "number" && Number.isFinite(row.lastSignAt) && row.lastSignAt > 0) {
      out.set(key, row.lastSignAt);
    }
  }
  return out;
}

/** The row's own words for why it stands where it does. */
function rowNote(row: RowInfo): string {
  if (row.plainReason) return row.plainReason;
  if (row.ask?.text) return plainOwnerReason(row.ask.text);
  if (row.reason) return plainOwnerReason(row.reason, row.reasonCode, { askOpen: row.category === "waiting" && !row.isIdle });
  return row.next ?? "";
}

/** A picked piece that is only part of its timeline row: its own unit ("" when none is recorded) and name. */
export type PickedPart = { unit: string; title: string };

function ProgressBar({
  pieces,
  rowOf,
  liveUnknownKeys,
}: {
  pieces: readonly FeaturePiece[];
  rowOf: (key: string | null) => RowInfo | undefined;
  liveUnknownKeys?: ReadonlySet<string>;
}) {
  const ordered = barPieces(pieces);
  const lastBuilding = ordered.map(p => p.state).lastIndexOf("building");
  return (
    <span className="fg-bar" data-many={pieces.length > 20 || undefined} aria-hidden="true">
      {ordered.map((p, i) => (
        <span key={p.key} className="fg-seg" data-state={p.state} data-hold={p.hold || undefined} title={`${p.title}: ${p.hold ? "On hold" : p.state === "built" && liveUnknownKeys?.has(p.key) ? "Built, live unknown" : STATE_WORD[p.state]}`}>
          {p.state === "building" && (
            <img className="fg-scarab" data-last={i === lastBuilding || undefined} src={mascotSrcFor(rowOf(p.rowKey)?.agentBadges.find(b => p.agentIds.includes(b.id))?.role ?? "worker")} alt="" width={26} height={26} />
          )}
          {(p.state === "neverStarted" || p.state === "frozen" || p.state === "waiting") && <span className="fg-seg-label">{STATE_WORD[p.state]}</span>}
        </span>
      ))}
    </span>
  );
}

/** The timeline rows behind these features, so coming back from a Feature page can find its place (featurePageBack.ts). */
const rowKeys = (groups: readonly FeatureGroup[]) => JSON.stringify([...new Set(groups.flatMap(g => g.pieces.flatMap(p => p.rowKey ?? [])))]);

type MissingItem = { key: string; title: string; description: string; actionLabel: string; ask: string };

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
  /** The feed the timing was built from, so pieces can be grouped by plan and promise. */
  groupsExtra?: FeatureGroupsExtra;
  projectName: string;
  /** Only this project's ideas are offered; an idea with no project recorded stays. */
  projectId?: string;
  live: boolean;
  loading?: boolean;
  now: number;
  asOfMs: number | null;
  /** The picked piece's timeline row; the shell's Hold menu acts on it, or only on `part` when the row holds other pieces too. */
  selectedKey: string | null;
  onSelect: (key: string | null, part?: PickedPart | null) => void;
  onAskOverlord: (text?: string) => void;
  onOpenDecide?: (target?: TimelineDecideTarget) => void;
  onOpenTry?: () => void;
  onOpenAgent?: (agentId: string) => void;
  onOpenFeature?: (key: string) => void;
  problems?: readonly string[];
  /** What the last Ask Overlord press did; null until one is pressed. */
  askNote?: { text: string; error?: boolean } | null;
  onRetry?: () => void;
  /** Optional Map | Donut | Timeline switch shown when the project has promises. */
  promiseSwitch?: ReactNode;
  /** True when the viewer is the owner and may poll the owner-only suite-progress feed. */
  suiteEnabled?: boolean;
};

export function FeatureGantt({
  timing, groupsExtra, projectName, projectId, live, loading = false, now, asOfMs, selectedKey, onSelect,
  onAskOverlord, onOpenDecide, onOpenTry, onOpenFeature, problems, askNote, onRetry, promiseSwitch, suiteEnabled = false,
}: FeatureGanttProps) {
  const calm = useCalmTimeline();
  const [filter, setFilter] = useState<CalmFilter | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const [pieceKey, setPieceKey] = useState<string | null>(null);
  const [allPieces, setAllPieces] = useState(false);
  const [showFinishedPieces, setShowFinishedPieces] = useState(false);
  const [ideaNote, setIdeaNote] = useState<string | null>(null);
  const [busyIdeaId, setBusyIdeaId] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(() => readFold(storage, MORE_FOLD_KEY));
  const [liveOpen, setLiveOpen] = useState(() => readFold(storage, FINISHED_FOLD_KEY));
  const [fit, setFit] = useState(FIRST_ROWS);

  const scrollRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLElement>(null);
  const selActionsRef = useRef<HTMLDivElement>(null);
  const openBtnRef = useRef<HTMLButtonElement>(null);
  const [openNameFits, setOpenNameFits] = useState(true);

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
    return [...mine.filter(c => !c.parkedAt), ...mine.filter(c => !!c.parkedAt)];
  }, [inboxCards, projectId]);

  const known = live && timing.timeline.known;
  const baseGrouped = useMemo(() => groupFeatures(timing, groupsExtra), [timing, groupsExtra]);
  const basePiecesByRow = useMemo(() => {
    const out = new Map<string, { group: FeatureGroup; piece: FeaturePiece }[]>();
    for (const group of [...baseGrouped.groups, ...baseGrouped.live]) {
      for (const piece of group.pieces) {
        if (piece.rowKey) out.set(piece.rowKey, [...(out.get(piece.rowKey) ?? []), { group, piece }]);
      }
    }
    return out;
  }, [baseGrouped]);
  const baseOnRow = (selectedKey && basePiecesByRow.get(selectedKey)) || [];
  const basePicked = (pieceKey ? baseOnRow.find(x => x.piece.key === pieceKey) : baseOnRow.length === 1 ? baseOnRow[0] : undefined) ?? null;
  const basePickedPiece = basePicked?.piece ?? null;

  const suiteFeed = useSuiteProgress({ enabled: suiteEnabled && !!projectId, projectId });
  const featureRowByKey = useMemo(() => {
    const out = new Map<string, FeatureRow>();
    for (const r of [...timing.timeline.shown, ...timing.timeline.quiet]) out.set(r.key, r);
    return out;
  }, [timing.timeline.shown, timing.timeline.quiet]);
  const suiteRoster = useMemo(() => {
    const byId = new Map<string, PaseoAgent>();
    for (const v of groupsExtra?.views ?? []) {
      for (const m of v.members ?? []) {
        if (m?.agent?.id) byId.set(m.agent.id, m.agent);
      }
      for (const l of v.lanes ?? []) {
        for (const m of l.members ?? []) {
          if (m?.agent?.id) byId.set(m.agent.id, m.agent);
        }
      }
    }
    return { byId, list: [...byId.values()] };
  }, [groupsExtra?.views]);
  const pickedRow = basePickedPiece?.rowKey ? featureRowByKey.get(basePickedPiece.rowKey) ?? null : null;
  const pickedSuiteMatch = useMemo(() => {
    if (!basePickedPiece || !pickedRow || !projectId || suiteFeed.items.length === 0) return null;
    const rowWorkIds = pickedRow.workIds ?? (pickedRow.key.startsWith("work:") ? [pickedRow.key.slice(5)] : []);
    return matchSuiteProgressForSelection({
      items: suiteFeed.items,
      projectId,
      rowKey: pickedRow.key,
      rowWorkIds,
      rowAgentIds: basePickedPiece.agentIds,
      pieceUnit: pieceUnit(basePickedPiece),
      multiPiece: baseOnRow.length > 1,
      work: groupsExtra?.status?.work ?? [],
      agents: suiteRoster.list,
    });
  }, [basePickedPiece, pickedRow, projectId, suiteFeed.items, baseOnRow.length, groupsExtra?.status?.work, suiteRoster.list]);
  const projectedPick = useMemo(() => {
    if (!basePickedPiece || !pickedRow) return { timing: undefined, clearedQuietBadge: false, clearedQuietFrozen: false };
    return projectTimingForSuiteMatch({
      timing: timing.rows[pickedRow.key],
      row: pickedRow,
      matched: pickedSuiteMatch,
      agentsById: suiteRoster.byId,
      now,
      feedLive: suiteFeed.live,
    });
  }, [basePickedPiece, pickedRow, timing.rows, pickedSuiteMatch, suiteRoster.byId, now, suiteFeed.live]);
  const quietSuiteCleared = Boolean(basePickedPiece && pickedSuiteMatch && projectedPick.clearedQuietFrozen);

  const effectiveTiming = useMemo(() => {
    if (!quietSuiteCleared || !pickedRow || baseOnRow.length !== 1 || !projectedPick.timing) return timing;
    return {
      ...timing,
      rows: {
        ...timing.rows,
        [pickedRow.key]: projectedPick.timing,
      },
    };
  }, [timing, quietSuiteCleared, pickedRow, baseOnRow.length, projectedPick.timing]);

  const grouped = useMemo(() => {
    if (!quietSuiteCleared || !basePickedPiece) return baseGrouped;
    if (baseOnRow.length === 1) return groupFeatures(effectiveTiming, groupsExtra);
    // Multiple pieces share this row: patch only the exact picked piece so siblings keep their recorded state.
    const patchGroup = (group: FeatureGroup): FeatureGroup => {
      if (!group.pieces.some(p => p.key === basePickedPiece.key && p.state === "frozen")) return group;
      const pieces = group.pieces.map(p => (
        p.key === basePickedPiece.key && p.state === "frozen"
          ? { ...p, state: "building" as PieceState }
          : p
      ));
      return { ...group, pieces, statusLine: groupStatusLine(pieces) };
    };
    const nextGroups = baseGrouped.groups.map(patchGroup);
    const counts = { moving: 0, frozen: 0, waiting: 0, builtNotLive: 0, planned: 0 };
    for (const g of nextGroups) counts[groupCategory(g)] += 1;
    return { ...baseGrouped, groups: nextGroups, counts };
  }, [quietSuiteCleared, basePickedPiece, baseGrouped, baseOnRow.length, effectiveTiming, groupsExtra]);

  const { groups, live: liveGroups, counts } = grouped;
  const infoByKey = useMemo(() => rowInfo(effectiveTiming), [effectiveTiming]);
  const waitingSinceMap = useMemo(() => waitingSinceByRow(infoByKey, groupsExtra), [infoByKey, groupsExtra]);
  const rowOf = (key: string | null) => (key ? infoByKey.get(key) : undefined);
  const calmModel = useMemo(
    () => buildCalmTimeline(grouped, key => {
      const r = rowOf(key);
      return r ? { askText: r.ask?.text, reason: r.reason, waitingSince: key ? (waitingSinceMap.get(key) ?? null) : null } : undefined;
    }),
    [grouped, infoByKey, waitingSinceMap],
  );
  const activeCounts = calm ? calmModel.counts : counts;
  const allGroups = useMemo(
    () => (calm ? [...calmModel.features, ...calmModel.frozenUnmatched, ...calmModel.unmatched, ...calmModel.live] : [...groups, ...liveGroups]),
    [calm, calmModel, groups, liveGroups],
  );
  const displayTitleOf = (g: FeatureGroup): string => ("displayTitle" in g ? (g as CalmGroup).displayTitle : g.title);
  // One row can hold several pieces, even of different features.
  const piecesByRow = useMemo(() => {
    const out = new Map<string, { group: FeatureGroup; piece: FeaturePiece }[]>();
    for (const group of allGroups) for (const piece of group.pieces) {
      if (piece.rowKey) out.set(piece.rowKey, [...(out.get(piece.rowKey) ?? []), { group, piece }]);
    }
    return out;
  }, [allGroups]);

  const onRow = (selectedKey && piecesByRow.get(selectedKey)) || [];
  const picked = (pieceKey ? onRow.find(x => x.piece.key === pieceKey) : onRow.length === 1 ? onRow[0] : undefined) ?? null;
  const pickedPiece = picked?.piece ?? null;
  const selected: FeatureGroup | null = picked?.group ?? allGroups.find(g => g.key === openKey) ?? null;
  const selectedLive = !!selected && (calm ? calmModel.live.some(g => g.key === selected.key) : liveGroups.includes(selected));
  useEffect(() => { setAllPieces(false); setShowFinishedPieces(false); }, [selected?.key]);
  useEffect(() => {
    if (!calm && (filter === "unmatched" || filter === "live")) setFilter(null);
  }, [calm, filter]);

  // The first feature with pieces starts open, once per project. After that only the owner opens or closes.
  const startedFor = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!known || startedFor.current === (projectId ?? "")) return;
    const pool = calm ? calmModel.features.filter(g => g.calmCategory === "waiting" || g.calmCategory === "moving") : groups;
    if (!pool.length) return;
    startedFor.current = projectId ?? "";
    if (!selectedKey) setOpenKey(pool.find(g => g.pieces.length > 1)?.key ?? null);
  }, [known, calm, calmModel.features, groups, projectId, selectedKey]);

  // Only the owner's own press on a fold is remembered. Picking a live feature, or coming back to one, opens it for now.
  useLayoutEffect(() => { if (selectedLive && !calm) setLiveOpen(true); }, [selected?.key, selectedLive, calm]);
  const toggleLive = (e: MouseEvent) => { if (e.isTrusted) writeFold(storage, FINISHED_FOLD_KEY, !liveOpen); setLiveOpen(!liveOpen); };
  const toggleMore = (e: MouseEvent) => { if (e.isTrusted) writeFold(storage, MORE_FOLD_KEY, !moreOpen); setMoreOpen(!moreOpen); };

  const classicFilter = filter && filter !== "unmatched" && filter !== "live" ? filter : null;
  const listed = calm
    ? selectCalmRows(calmModel, filter, fit, selected?.key ?? null)
    : classicFilter ? groups.filter(g => groupCategory(g) === classicFilter) : groups;
  const { shown, folded } = calm ? { shown: listed, folded: [] as FeatureGroup[] } : splitGroups(listed, fit, selected?.key ?? null);
  const visible = calm ? listed : (moreOpen ? listed : shown);
  const hiddenWaiting = calm && filter === null ? calmHiddenWaitingCount(calmModel, visible) : 0;

  // Fit the rows to the window: the panels below stay on screen and the rest folds into one line (or caps at 5 in calm mode).
  const listedCount = calm
    ? (filter === null ? calmModel.features.filter(g => g.calmCategory === "waiting" || g.calmCategory === "moving").length : listed.length)
    : listed.length;
  const hasLiveLine = !calm && liveGroups.length > 0;
  const waitingTotal = calmModel.counts.waiting;
  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    const list = listRef.current;
    const bottom = bottomRef.current;
    if (!scroll || !list) return;
    const measure = () => {
      const detail = list.querySelector<HTMLElement>(":scope > .fg-pieces")?.offsetHeight ?? 0;
      const extraLines = (hasLiveLine ? 1 : 0) + (filter ? 1 : 0);
      const room = scroll.clientHeight - (bottom?.offsetHeight ?? 0) - detail - extraLines * LINE_HEIGHT - list.offsetTop - parseFloat(getComputedStyle(list).paddingTop);
      const rowHeight = list.querySelector<HTMLElement>(".fg-row")?.offsetHeight || ROW_HEIGHT;
      if (calm && filter === null) {
        setFit(calmRowsThatFit({
          measured: scroll.clientHeight > 0,
          room,
          rowHeight,
          lineHeight: LINE_HEIGHT,
          waitingCount: waitingTotal,
        }));
      } else {
        setFit(rowsThatFit({
          total: listedCount, room, rowHeight, lineHeight: LINE_HEIGHT, min: MIN_ROWS,
        }));
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    for (const el of [scroll, list, ...(bottom ? [bottom] : [])]) ro.observe(el);
    return () => ro.disconnect();
  }, [calm, listedCount, hasLiveLine, filter, selected?.key, allPieces, showFinishedPieces, waitingTotal]);

  // Bring a feature picked elsewhere into view; a refresh does not move the list.
  useLayoutEffect(() => {
    if (selected) listRef.current?.querySelector(`[data-feature="${CSS.escape(selected.key)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selected?.key]);

  const pick = (piece: FeaturePiece | null) => {
    setPieceKey(piece?.key ?? null);
    const part = piece?.rowKey && (piecesByRow.get(piece.rowKey)?.length ?? 0) > 1 ? { unit: pieceUnit(piece), title: piece.title } : null;
    sentAsPart.current = !!part;
    onSelect(piece?.rowKey ?? null, part);
  };
  // A refresh can take the picked piece away, or split its row. Hold must never slide onto a sister nobody chose.
  const partOfRow = onRow.length > 1;
  const sentAsPart = useRef(partOfRow);
  useLayoutEffect(() => {
    if (!selectedKey) return;
    if (!pickedPiece) { if (onRow[0]) setOpenKey(onRow[0].group.key); pick(null); }
    else if (partOfRow !== sentAsPart.current) pick(pickedPiece);
  }, [selectedKey, pickedPiece?.key, partOfRow]);
  const close = () => { setOpenKey(null); pick(null); };
  const pressGroup = (group: FeatureGroup) => {
    if (selected?.key === group.key) return close();
    setOpenKey(group.key);
    // A feature of several pieces picks none of them, so Hold never lands on a piece nobody chose.
    pick(group.pieces.length === 1 ? group.pieces[0] : null);
  };
  const pressPiece = (group: FeatureGroup, piece: FeaturePiece) => {
    setOpenKey(group.key);
    pick(piece.key === pickedPiece?.key ? null : piece);
  };

  const onListKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const list = listRef.current;
    if (!list) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      const stops = [...list.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      const at = stops.indexOf(document.activeElement as HTMLButtonElement);
      if (at < 0) return;
      e.preventDefault();
      stops[at + (e.key === "ArrowDown" ? 1 : -1)]?.focus();
    } else if (e.key === "Escape" && selected) {
      e.preventDefault();
      list.querySelector<HTMLButtonElement>(`[data-feature="${CSS.escape(selected.key)}"]`)?.focus();
      close();
    }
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

  /** The row behind a piece, when no other piece shares it: only then are the row's words about this piece. */
  const ownRow = (piece: FeaturePiece): RowInfo | undefined =>
    (piece.rowKey && piecesByRow.get(piece.rowKey)?.length === 1 ? rowOf(piece.rowKey) : undefined);

  const targetForActionable = (row: RowInfo, item: ActionableItem): TimelineDecideTarget => {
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

  /** What the owner is asked for here: the picked piece's own items, or with none picked those of the open feature's pieces on this row. */
  const itemsFor = (piece: FeaturePiece, row: RowInfo): ActionableItem[] => {
    const mine = pickedPiece ? piece.actionableItems
      : uniqItems((selected?.pieces ?? []).filter(p => p.rowKey === row.key && p.state === "waiting").flatMap(p => p.actionableItems));
    return mine.length || !ownRow(piece) ? mine : row.actionableItems;
  };
  /** A row shared with other pieces may be ready because of a sister, so there the items themselves must say it. */
  const readyToTry = (piece: FeaturePiece, row: RowInfo): boolean => {
    if (ownRow(piece)) return row.isReadyToTry;
    const items = itemsFor(piece, row);
    return items.length > 0 && items.every(item => READY_TO_TRY.test(item.text));
  };

  const renderPrimaryAction = (piece: FeaturePiece, row: RowInfo): ReactNode => {
    const btnClass = calm ? "mock-t" : "mock-b1";
    if (piece.state === "waiting") {
      if (row.isIdle) return null;
      if (readyToTry(piece, row) && onOpenTry) {
        return <button type="button" className={btnClass} onClick={onOpenTry}>Try it</button>;
      }
      if (onOpenDecide) {
        const items = itemsFor(piece, row);
        if (items.length > 1) {
          return (
            <>
              {items.map(item => (
                <button
                  key={`${item.kind}:${item.id}`}
                  type="button"
                  className={btnClass}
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
        if (items.length === 1) {
          return (
            <button type="button" className={btnClass} onClick={() => onOpenDecide(targetForActionable(row, items[0]))}>
              Go to Decide
            </button>
          );
        }
        // The row's own ask may be a sister's: open the page without pointing at one.
        if (!ownRow(piece)) return <button type="button" className={btnClass} onClick={() => onOpenDecide()}>Go to Decide</button>;
        return (
          <button
            type="button"
            className={btnClass}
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
    if (piece.state === "frozen" || piece.state === "neverStarted") {
      const why = ownRow(piece)?.reason ?? "";
      return <button type="button" className={btnClass} onClick={() => onAskOverlord(`What happened with "${piece.title}"? ${why}`.trim())}>Ask what happened</button>;
    }
    if (row.category === "planned" && row.awaitingOwnerOk && onOpenDecide && panelRows.includes(row)) {
      return <button type="button" className={btnClass} onClick={() => onOpenDecide({ kind: "proposal", askId: row.key, key: row.key })}>Go to Decide</button>;
    }
    return null;
  };

  // The panel speaks for the picked piece, or for the piece that matters most in the open feature.
  const baseSpeaker = selected ? pickedPiece ?? leadPiece(selected.pieces) : null;
  const baseSpeakerRow = rowOf(baseSpeaker?.rowKey ?? null);
  const speaker = baseSpeaker && quietSuiteCleared && baseSpeaker.state === "frozen"
    ? { ...baseSpeaker, state: "building" as PieceState }
    : baseSpeaker;
  const speakerRow = baseSpeakerRow && quietSuiteCleared
    ? {
        ...baseSpeakerRow,
        category: baseSpeakerRow.category === "frozen" ? ("moving" as RowCategory) : baseSpeakerRow.category,
        plainReason: projectedPick.timing?.plainReason ?? null,
      }
    : baseSpeakerRow;
  const onlyPicked = selected && selected.pieces.length > 1 ? pickedPiece : null;
  const panelPieces = onlyPicked ? [onlyPicked] : selected?.pieces ?? [];
  // A row's own facts count only when all its pieces are the ones the panel is about.
  const panelRows = [...new Set(panelPieces.map(p => p.rowKey))].flatMap(key =>
    (key && piecesByRow.get(key)?.every(x => panelPieces.some(p => p.key === x.piece.key)) && rowOf(key)) || []);
  const buildingPieces = panelPieces.filter(p => p.state === "building" || (quietSuiteCleared && pickedPiece && p.key === pickedPiece.key && p.state === "frozen"));
  const buildingIds = new Set(buildingPieces.flatMap(p => p.agentIds));
  const running = agentsWorking(groupsExtra, calm);
  const workersOn = [...buildingIds].filter(id => running.has(id)).length;
  const movingProviderNames = joinGanttProviderNames(panelRows.filter(r => r.category === "moving").flatMap(r => r.providers));
  const suppressRedundantWorkerNote = calm && workersOn > 0 && workersOn === buildingPieces.length && !movingProviderNames;

  /** Names of other features (or, for a picked piece, of its sisters), never a raw key. */
  const linkedNames = (pickKeys: (r: RowInfo) => string[]): string => {
    const names = panelRows.flatMap(pickKeys).flatMap(k => (piecesByRow.get(k) ?? []).flatMap(x => {
      if (x.group !== selected) return x.group.title;
      return onlyPicked && x.piece.key !== onlyPicked.key ? x.piece.title : [];
    }));
    return [...new Set(names)].join(", ");
  };
  const waitsFor = [speaker?.state === "waiting" && speakerRow && !readyToTry(speaker, speakerRow) ? "You" : "", linkedNames(r => r.dependsOn)].filter(Boolean).join(", ");
  const holdsUp = linkedNames(r => r.holdsUp);
  const lastSign = Math.max(0, ...panelRows.map(r => r.lastSignAt ?? 0));
  // One guess for a whole feature only when every unfinished piece has one; the last to finish decides it.
  const openRows = panelRows.filter(r => r.category !== "finished");
  const guesses = openRows.map(r => r.estimate).filter(e => e && e.label && e.label !== NO_GUESS_LABEL);
  const guess = openRows.length > 0 && guesses.length === openRows.length && openRows.length === panelRows.length
    ? guesses.sort((a, b) => (b!.projectedEndMs ?? 0) - (a!.projectedEndMs ?? 0))[0]!.label : "";

  const panelNote = (() => {
    if (!selected) return "";
    const urgent = speaker && (speaker.state === "waiting" || speaker.state === "frozen" || speaker.state === "neverStarted");
    if (!urgent && workersOn > 0) {
      if (suppressRedundantWorkerNote) return "";
      const names = movingProviderNames;
      if (calm && workersOn !== buildingPieces.length && buildingPieces.length > 0) {
        return `${plural(workersOn, "worker")} on ${plural(buildingPieces.length, "piece")}${names ? ` (${names})` : ""}.`;
      }
      return `${workersOn === 1 ? "1 worker is" : `${workersOn} workers are`} on this now${names ? ` (${names})` : ""}.`;
    }
    const own = speaker ? ownRow(speaker) : undefined;
    const note = own ? rowNote(own) : "";
    if (note) return selected.pieces.length > 1 && speaker && !pickedPiece ? `${speaker.title}: ${note}` : note;
    if (!calm) return "";
    if (speaker?.state === "frozen") {
      const fz = onlyPicked ? 1 : frozenPieceCount(selected);
      return fz > 1 ? `${fz} pieces stopped. No reason recorded.` : fz === 1 && !onlyPicked ? "1 piece stopped. No reason recorded." : "Stopped. No reason recorded.";
    }
    if (speaker?.state === "neverStarted") return "Never started. No reason recorded.";
    if (speaker?.state === "waiting") return "Waiting on you.";
    return "";
  })();
  const showLastActivity = lastSign > 0 && (!workersOn || suppressRedundantWorkerNote);

  const pieceTotal = calm ? calmModel.pieceTotal : groups.reduce((n, g) => n + g.pieces.length, 0);
  const featureCount = calm ? calmModel.namedCount : groups.length;
  const totalText = !known
    ? (loading ? "Checking status…" : "Status unknown")
    : `${plural(pieceTotal, "piece")} of work in ${plural(featureCount, "feature")}`;

  const kpiDefs: Array<{ id: FeatureGroupCategory; label: string; title: string }> = [
    { id: "moving", label: "moving", title: "Show only features being built now" },
    { id: "frozen", label: "frozen", title: "Show only features with work that stopped or never started" },
    { id: "waiting", label: "features waiting on you", title: "Show only features waiting on your answer or ready to try" },
    { id: "builtNotLive", label: "built, not live", title: "Show only features that are built but not live yet" },
    { id: "planned", label: "planned", title: "Show only features that are idle or not started" },
  ];

  const confirmedBuilt = useMemo(
    () => (calm ? confirmedBuiltNotLivePieces(calmModel.features, timing, groupsExtra) : []),
    [calm, calmModel.features, timing, groupsExtra],
  );
  const liveUnknownKeys = useMemo(() => {
    if (!calm) return new Set<string>();
    const confirmedKeys = new Set(confirmedBuilt.map(p => p.key));
    return new Set(
      calmModel.features.flatMap(g => g.pieces)
        .filter(p => p.state === "built" && !confirmedKeys.has(p.key))
        .map(p => p.key),
    );
  }, [calm, calmModel.features, confirmedBuilt]);

  const missing = useMemo<MissingItem[]>(() => {
    if (calm) {
      return buildCalmMissing({ gaps: timing.gaps, model: calmModel, known, builtPieces: confirmedBuilt });
    }
    const gapItem = (gap: TimelineGap): MissingItem => {
      const verb = gap.actionLabel === "Plan it" ? "Plan this:" : gap.actionLabel === "Ask what happened" ? "What happened here?" : "Suggest the next feature:";
      return {
        key: gap.key, title: gap.title, description: plainOwnerReason(gap.description, undefined, { askOpen: false }),
        actionLabel: gap.actionLabel, ask: `${verb} ${gap.title}\n${gap.description}`,
      };
    };
    const items = gapsToShow(timing.gaps).map(gapItem);
    if (!known) return items;
    const built = groups.flatMap(g => g.pieces.filter(p => p.state === "built"));
    if (built.length) {
      items.splice(Math.min(items.length, 2), 0, {
        key: "built-not-live",
        title: built.length === 1 ? "1 built piece isn't live" : `${built.length} built pieces aren't live`,
        description: "Finished and waiting to ship.",
        actionLabel: built.length === 1 ? "Ask to ship it" : "Ask to ship them",
        ask: `These pieces are built but not live. Please ship them, or say what is in the way:\n${built.map(p => `- ${p.title}`).join("\n")}`,
      });
    }
    return items.slice(0, 3);
  }, [calm, timing, calmModel, groups, confirmedBuilt, known]);

  const filterLabel = (f: CalmFilter): string => {
    if (f === "unmatched") return "other jobs";
    if (f === "live") return "live";
    return kpiDefs.find(d => d.id === f)?.label ?? f;
  };

  const renderGroup = (group: FeatureGroup): ReactNode => {
    const isSelected = selected?.key === group.key;
    const several = group.pieces.length > 1;
    const calmSingle = calm && !several;
    const cat = calm ? calmCategory(group) : groupCategory(group);
    const frozenCount = calm && "frozenCount" in group ? (group as CalmGroup).frozenCount : 0;
    const showFrozenBadge = calm && cat === "moving" && frozenCount > 0;
    const statusLine = calm ? calmStatusLine(group, showFrozenBadge, liveUnknownKeys) : group.statusLine;
    const title = calm ? displayTitleOf(group) : group.title;
    const piecesId = piecesDomId(group.key);
    const finishedPicked = !!pickedPiece && (pickedPiece.state === "built" || pickedPiece.state === "live") && group.pieces.some(p => p.key === pickedPiece.key);
    const showFinished = showFinishedPieces || finishedPicked;
    const calmPieces = calm ? calmSplitPieces(group.pieces, showFinished) : null;
    const listedPieces = calmPieces
      ? (showFinished || allPieces || calmPieces.shown.length <= MAX_PIECES ? calmPieces.shown : shownPieces(calmPieces.shown, MAX_PIECES, pickedPiece?.key))
      : (allPieces ? barPieces(group.pieces) : shownPieces(group.pieces, MAX_PIECES, pickedPiece?.key));
    const hiddenPieces = calmPieces ? calmPieces.shown.length - listedPieces.length : group.pieces.length - listedPieces.length;
    const soloPiece = group.pieces[0];
    return [
      <button
        key={group.key}
        type="button"
        className="fg-row"
        data-testid="fg-row"
        data-feature={group.key}
        data-rows={rowKeys([group])}
        data-cat={group.live ? "live" : cat}
        data-single={calmSingle || undefined}
        data-open={isSelected || undefined}
        aria-pressed={several ? undefined : isSelected}
        aria-expanded={several ? isSelected : undefined}
        aria-controls={several && isSelected ? piecesId : undefined}
        onClick={() => pressGroup(group)}
      >
        <span className="fg-row-label">
          <span className="fg-row-title" title={title}>
            <span className="fg-row-name">{title}</span>
            {showFrozenBadge && (
              <span className="fg-frozen-badge" data-testid="fg-frozen-badge">{frozenCount} frozen</span>
            )}
            {several && <span className="fg-caret" aria-hidden="true">{isSelected ? "▾" : "▸"}</span>}
          </span>
          {!calmSingle && <span className="fg-row-sub" title={statusLine}>{statusLine}</span>}
        </span>
        {calmSingle ? (
          <span className="fg-row-state" data-testid="fg-row-state" data-state={soloPiece.state} data-hold={soloPiece.hold || undefined}>
            {soloPiece.hold ? "On hold" : calmSingleStateWord(soloPiece.state, liveUnknownKeys.has(soloPiece.key))}
          </span>
        ) : (
          <>
            <ProgressBar pieces={group.pieces} rowOf={rowOf} liveUnknownKeys={calm ? liveUnknownKeys : undefined} />
            <span className="fg-row-count">{group.live ? "Live" : `${group.builtCount} of ${group.pieces.length} built`}</span>
          </>
        )}
      </button>,
      several && isSelected && (
        <div key={`${group.key}:pieces`} className="fg-pieces" id={piecesId} role="group" aria-label={`Pieces of ${title}`} data-testid="fg-pieces" data-piece-count={calm ? listedPieces.length : undefined}>
          {listedPieces.map(p => (
            <button key={p.key} type="button" className="fg-piece" data-testid="fg-piece" data-piece={p.key} data-state={p.state}
              aria-pressed={p.key === pickedPiece?.key} disabled={!p.rowKey} onClick={() => pressPiece(group, p)}>
              <span className="fg-mark" aria-hidden="true" />
              <span className="fg-piece-title" title={p.title}>{p.title}</span>
              <span className="fg-piece-state">{p.hold ? "On hold" : calm && p.state === "built" && liveUnknownKeys.has(p.key) ? "Built, live unknown" : STATE_WORD[p.state]}</span>
            </button>
          ))}
          {calm && calmPieces ? (
            <>
              {!showFinished && calmPieces.shown.length > MAX_PIECES && (
                <button type="button" className="mock-t fg-all-pieces" aria-expanded={allPieces} onClick={() => setAllPieces(v => !v)}>
                  {allPieces ? "Show fewer pieces" : `Show ${plural(hiddenPieces, "more piece")}`}
                </button>
              )}
              {calmPieces.finishedCount > 0 && (
                <button
                  type="button"
                  className="mock-t fg-all-pieces"
                  data-testid="fg-toggle-finished-pieces"
                  aria-expanded={showFinished}
                  onClick={() => {
                    if (showFinished) {
                      if (finishedPicked) pick(null);
                      setShowFinishedPieces(false);
                    } else {
                      setShowFinishedPieces(true);
                    }
                  }}
                >
                  {showFinished ? `Hide ${calmPieces.finishedCount} finished` : `Show ${calmPieces.finishedCount} finished`}
                </button>
              )}
            </>
          ) : group.pieces.length > MAX_PIECES && (
            <button type="button" className="mock-t fg-all-pieces" aria-expanded={allPieces} onClick={() => setAllPieces(v => !v)}>
              {allPieces ? "Show fewer pieces" : `Show ${plural(hiddenPieces, "more piece")}`}
            </button>
          )}
        </div>
      ),
    ];
  };

  // The Feature page shows one timeline row. When that is not the whole feature, the button names what it opens.
  // A piece known only from the plan has no row yet, so a feature opens on the first of its pieces that has one.
  const opened = speaker?.rowKey || onlyPicked ? speaker : barPieces(selected?.pieces ?? []).find(p => p.rowKey) ?? null;
  const featureKey = opened?.rowKey ?? null;
  const openedRow = rowOf(featureKey);
  const selectedTitle = selected ? displayTitleOf(selected) : "";
  const opensWhole = !!selected && !onlyPicked && (selected.pieces.every(p => p.rowKey === featureKey) || openedRow?.name === selectedTitle);
  const opensName = openedRow?.name ?? opened?.title ?? "";
  const fullOpenLabel = opensName ? `Open “${opensName}”` : "Open feature";
  useLayoutEffect(() => {
    if (!calm || !onOpenFeature || !featureKey || opensWhole || !opensName) {
      setOpenNameFits(true);
      return;
    }
    const actions = selActionsRef.current;
    const btn = openBtnRef.current;
    if (!actions || !btn) return;
    const measure = () => {
      const maxRoom = actions.clientWidth;
      if (maxRoom <= 0) return;
      const probe = document.createElement("span");
      const cs = getComputedStyle(btn);
      probe.style.cssText = "position:fixed;left:-9999px;top:0;visibility:hidden;white-space:nowrap;pointer-events:none;box-sizing:border-box;";
      probe.style.font = cs.font;
      probe.style.letterSpacing = cs.letterSpacing;
      probe.style.paddingLeft = cs.paddingLeft;
      probe.style.paddingRight = cs.paddingRight;
      probe.style.borderLeftWidth = cs.borderLeftWidth;
      probe.style.borderRightWidth = cs.borderRightWidth;
      probe.style.borderStyle = cs.borderStyle;
      probe.textContent = fullOpenLabel;
      document.body.appendChild(probe);
      const need = probe.getBoundingClientRect().width;
      probe.remove();
      setOpenNameFits(need <= maxRoom + 0.5);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(actions);
    return () => ro.disconnect();
  }, [calm, onOpenFeature, featureKey, opensWhole, opensName, fullOpenLabel]);
  const openButtonLabel = calm
    ? calmOpenFeatureLabel({ hasOnOpen: !!onOpenFeature, hasFeatureKey: !!featureKey, opensWhole, opensName, nameFits: openNameFits })
    : (!onOpenFeature ? "Open feature (Coming soon)" : !featureKey ? "Nothing to open yet" : opensWhole ? "Open feature" : `Open “${opensName}”`);
  const bottom = calm
    ? calmBottomPanels({
      hasSelected: !!selected,
      missingCount: missing.length,
      inboxLoaded,
      ideasFailed,
      openIdeasCount: openIdeas.length,
    })
    : { showSelected: true, showMissing: true, showIdeas: true, showFooter: true };
  return (
    <section className="fg-win mock-win" data-testid="feature-gantt" data-calm={calm || undefined} aria-label="Timeline">
      <header className="mock-ramp fg-ramp">
        <span className="mock-px fg-ramp-title">{projectName ? `Timeline: ${projectName}` : "Timeline"}</span>
        <span className="mock-win-btns" aria-hidden="true">
          <i className="mock-win-btn-min" />
          <i className="mock-win-btn-max" />
          <i className="mock-win-btn-close" />
        </span>
      </header>

      <div className="fg-subbar">
        <button type="button" className="mock-t" onClick={() => onAskOverlord()} data-testid="fg-ask-overlord">Ask Overlord</button>
        <div className="fg-subbar-right">
          <span className="fg-asof" data-testid="fg-asof" title={known && asOfMs !== null ? `As of ${formatEtTime(asOfMs)} ET` : undefined}>{totalText}</span>
          <button
            type="button"
            className="mock-t fg-calm-toggle"
            data-testid="fg-calm-toggle"
            aria-pressed={calm}
            title={calm ? "Switch back to the previous Timeline view" : "Switch to the calm Timeline view"}
            onClick={() => {
              if (calm && (filter === "unmatched" || filter === "live")) setFilter(null);
              writeCalmTimeline(!calm);
            }}
          >
            {calm ? "Previous view" : "Calm view"}
          </button>
          {promiseSwitch}
        </div>
      </div>

      {problems && problems.length > 0 && (
        <div className="fg-notice" role="alert">
          <span>{problems.join(" ")}</span>
          {onRetry && <button type="button" className="mock-t" onClick={onRetry}>Retry</button>}
        </div>
      )}

      {askNote && <div className="fg-notice" role={askNote.error ? "alert" : "status"} data-testid="fg-ask-note">{askNote.text}</div>}

      <div className="fg-kpis" role="group" aria-label="Show only one kind of feature">
        {kpiDefs.map(def => (
          <button key={def.id} type="button" className="mock-t fg-kpi" data-cat={def.id} data-testid={`fg-kpi-${def.id}`}
            aria-pressed={filter === def.id} title={def.title} onClick={() => setFilter(filter === def.id ? null : def.id)}>
            <span className="mock-px-kpi fg-kpi-num">{known ? String(activeCounts[def.id]) : "—"}</span>
            <span className="fg-kpi-label">{def.label}</span>
          </button>
        ))}
        {calm && (calmModel.unmatched.length > 0 || calmModel.live.length > 0) && (
          <span className="fg-kpi-extras">
            {calmModel.unmatched.length > 0 && (
              <button type="button" className="mock-t fg-kpi-quiet" data-cat="unmatched" data-testid="fg-kpi-unmatched"
                aria-pressed={filter === "unmatched"} title="Show other jobs with no named feature"
                onClick={() => setFilter(filter === "unmatched" ? null : "unmatched")}>
                {plural(calmModel.unmatched.length, "other job")}
              </button>
            )}
            {calmModel.live.length > 0 && (
              <button type="button" className="mock-t fg-kpi-quiet" data-cat="live" data-testid="fg-kpi-live"
                aria-pressed={filter === "live"} title="Show live features"
                onClick={() => setFilter(filter === "live" ? null : "live")}>
                Live {calmModel.live.length}
              </button>
            )}
          </span>
        )}
      </div>

      <div className="fg-scroll" data-testid="fg-scroll" ref={scrollRef}>
        <div className="fg-rows" role="group" aria-label={calm && filter === "unmatched" ? "Other jobs" : "Features"} ref={listRef} data-owns-escape={selected ? "" : undefined} onKeyDown={onListKeyDown}>
          {!allGroups.length && (
            <p className="fg-empty-chart" data-testid="fg-empty">
              {!known
                ? (loading ? "Loading timeline…" : "Status unknown: no timeline rows confirmed yet.")
                : "Nothing is active, blocked, planned or finished yet."}
            </p>
          )}
          {calm && !filter && allGroups.length > 0 && visible.length === 0 && (
            <p className="fg-empty-chart" data-testid="fg-calm-quiet">
              Nothing waiting on you or moving right now. Choose a count above to browse.
            </p>
          )}
          {filter && (
            <button type="button" className="fg-line" data-testid="fg-filter-clear" onClick={() => setFilter(null)}>
              {listed.length
                ? (calm
                  ? (filter === "unmatched" ? `Showing ${plural(listed.length, "other job")}` : `Showing ${listed.length} ${filterLabel(filter)}`)
                  : `Showing ${listed.length} of ${plural(groups.length, "feature")}`)
                : (filter === "unmatched" ? "No other jobs" : `No feature is ${filterLabel(filter)}`)} · {calm ? "Back to main view" : "Show all"}
            </button>
          )}
          {visible.map(renderGroup)}
          {calm && filter === null && hiddenWaiting > 0 && (
            <button type="button" className="fg-line fg-more-waiting" data-testid="fg-more-waiting" onClick={() => setFilter("waiting")}>
              {hiddenWaiting} more waiting on you
            </button>
          )}
          {!calm && folded.length > 0 && (
            <button type="button" className="fg-line" data-testid="fg-more-fold" data-rows={rowKeys(folded)} aria-expanded={moreOpen} onClick={toggleMore}>
              <span aria-hidden="true">{moreOpen ? "▾" : "▸"}</span> {moreOpen ? "Show only the most urgent" : foldedLabel(folded)}
            </button>
          )}
          {!calm && liveGroups.length > 0 && (
            <button type="button" className="fg-line" data-testid="fg-finished-fold" data-rows={rowKeys(liveGroups)} aria-expanded={liveOpen}
              aria-controls={liveOpen ? "fg-finished-rows" : undefined} onClick={toggleLive}>
              <span aria-hidden="true">{liveOpen ? "▾" : "▸"}</span> Live {liveGroups.length}
            </button>
          )}
          {!calm && liveOpen && liveGroups.length > 0 && (
            <div id="fg-finished-rows" role="group" aria-label="Live features">{liveGroups.map(renderGroup)}</div>
          )}
        </div>

        {bottom.showFooter && (
        <footer className="fg-bottom" ref={bottomRef}>
          {bottom.showSelected && (
          <section className="fg-col-left" aria-label="Selected feature" data-testid="fg-selected">
            <div className="fg-sec-head">
              <h2 className="mock-px" title={selected ? (onlyPicked ? onlyPicked.title : selectedTitle) : undefined}>{selected ? (onlyPicked ? onlyPicked.title : selectedTitle) : "Selected feature"}</h2>
              <span className="mock-rule" aria-hidden="true" />
            </div>
            {!selected ? <p className="fg-quiet-line">Pick a feature to see its details.</p> : (
              <>
                {panelNote && <p className="fg-note" title={panelNote}>{panelNote}</p>}
                {pickedSuiteMatch && (
                  <SuiteProgressRow
                    item={pickedSuiteMatch.item}
                    lastKnown={!suiteFeed.live}
                    compact
                  />
                )}
                <dl className="fg-dl">
                  {guess && <><dt>Time guess</dt><dd>{guess.charAt(0).toUpperCase() + guess.slice(1)}</dd></>}
                  {waitsFor && <><dt>Waits for</dt><dd title={waitsFor}>{waitsFor}</dd></>}
                  {holdsUp && <><dt>Holds up</dt><dd title={holdsUp}>{holdsUp}</dd></>}
                  {showLastActivity && <><dt>{pickedSuiteMatch ? "Last agent activity" : "Last activity"}</dt><dd>{formatAgoShort(lastSign, now)}</dd></>}
                </dl>
                <div className="fg-sel-actions" ref={selActionsRef}>
                  {speaker && speakerRow && renderPrimaryAction(speaker, speakerRow)}
                  <button ref={openBtnRef} type="button" className="mock-t" data-testid="fg-open-feature" disabled={!featureKey || !onOpenFeature}
                    title={!featureKey ? "Its work has only been planned so far" : opensWhole ? undefined : `Opens ${opensName}`}
                    onClick={() => {
                      if (!featureKey || !selected) return;
                      noteOpenedFrom(featureKey, selected.key, pickedPiece?.key ?? null);
                      onOpenFeature?.(featureKey);
                    }}>
                    {openButtonLabel}
                  </button>
                </div>
              </>
            )}
          </section>
          )}

          {bottom.showMissing && (
          <section className="fg-col-mid" aria-label="What looks missing" data-testid="fg-missing">
            <div className="fg-sec-head">
              <h2 className="mock-px">What looks missing</h2>
              <span className="mock-rule" aria-hidden="true" />
            </div>
            {missing.length === 0 ? <p className="fg-quiet-line">Nothing obvious missing right now.</p> : (
              <ul className="fg-gap-list">
                {missing.map(item => (
                  <li key={item.key} className="fg-gap-item">
                    <div className="fg-gap-copy">
                      <div className="fg-gap-title" title={item.title}>{item.title}</div>
                      <div className="fg-gap-desc" title={item.description}>{item.description}</div>
                    </div>
                    <button type="button" className="mock-t" onClick={() => onAskOverlord(item.ask)}>{item.actionLabel}</button>
                  </li>
                ))}
              </ul>
            )}
          </section>
          )}

          {bottom.showIdeas && (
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
                <div className="fg-idea-head">
                  <p className="fg-idea-count">{openIdeas.length} waiting{!calm && openIdeas.length > 2 ? ". First two:" : "."}</p>
                  <button type="button" className="mock-t" onClick={() => openAgent("station:inbox")}>View all in Inbox</button>
                </div>
                {!calm && (
                  <ul className="fg-idea-list">
                    {openIdeas.slice(0, 2).map(card => (
                      <li key={card.id} className="fg-idea-item">
                        <span className="fg-idea-title" title={card.text}>{ideaTitle(card)}</span>
                        {card.parkedAt
                          ? <button type="button" className="mock-t" disabled={busyIdeaId === card.id} onClick={() => void unparkIdea(card)}>Unpark</button>
                          : <button type="button" className="mock-t" onClick={() => startIdea(card)}>Start</button>}
                      </li>
                    ))}
                  </ul>
                )}
                {!calm && ideaNote && <p className="fg-action-note" role="alert">{ideaNote}</p>}
              </>
            )}
          </section>
          )}
        </footer>
        )}
      </div>
    </section>
  );
}
