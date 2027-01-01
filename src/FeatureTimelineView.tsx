// Feature Timeline screen (idea-3140): features and their work state, not lanes. Rendering only: the data comes from
// buildFeatureTimeline (featureTimelineLogic.ts). Lane names appear only in the detail pane. Answers are never taken here:
// a needs-you row jumps to the answerable copy that is already on the page (right stack or Decision desk).
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { UnknownNote } from "./WorkingSignal";
import { comingStateLabel, type AgentError, type ComingRow, type FeatureRow, type FeatureTimeline } from "./featureTimelineLogic";
import type { WorkState } from "./quietFold";
import { explainCode } from "./timelineBoardLogic";
import { SESSION_ONLY_DISMISS_NOTICE, dismissLocal, isAttentionStorageUnavailable, isLocallyHidden, subscribeAttentionLocal } from "./attentionLocal";
import { isInboxLoadedOnce, refreshInboxCards, useInboxCards } from "./IdeaInbox";
import { bustUrl } from "./boringBusts";
import { openAgent, featureTabId } from "./panes";
import { useSkin } from "./useSkin";
import { useNeedsChip } from "./shellV2NeedsChip";
import { decideBadgeCount, usePublishedAttention } from "./shellV2AttentionCounts";
import { formatDecideCount, isDecideCountDash } from "./decideCounts";
import { openDecideAt } from "./decideLink";
import { fetchFullLaneBlocked } from "./laneBlockedClient";
import { isBlockedUnitHold } from "./timelineBoardLogic";
import type { SchedulerLaneBlockedUnit, SchedulerWork } from "./shellV2Logic";
import type { PaseoAgent } from "./agentTypes";
import type { FeatureRowTiming } from "./featureTimelineTiming";
import { SuiteProgressRow } from "./SuiteProgress";
import { matchSuiteProgressForSelection, projectTimingForSuiteMatch, useSuiteProgress } from "./suiteProgressStore";
import type { SuiteProgressItem } from "./suiteProgressStore";

const EMPTY_SUITE_ITEMS: readonly SuiteProgressItem[] = [];

export type FeatureList = "now" | "needs" | "coming" | "done";
export const DONE_NOT_TRACKED = "not tracked";
export const FEATURE_LISTS: readonly FeatureList[] = ["now", "needs", "coming", "done"];
const LIST_LABEL: Record<FeatureList, string> = { now: "Now", needs: "Needs you", coming: "Coming", done: "Done" };
/** Tile labels. The Needs-you tile counts features waiting on an answer; the top bar and the right stack count every open ask
 *  (decisions, permissions, ideas not tied to a feature), so the tile names what it counts to keep the two numbers from reading as a bug. */
const TILE_LABEL: Record<FeatureList, string> = { ...LIST_LABEL, needs: "Features need you" };
const TILE_TITLE: Partial<Record<FeatureList, string>> = {
  needs: "Features waiting on your answer. The Decide count in the top bar counts every open ask, including ones not tied to a feature.",
};
const STATE_LABEL: Record<WorkState, string> = { running: "Now", "needs-owner": "Needs you", errored: "Errored", idle: "Idle", done: "Done", unknown: "Status unknown" };
const STATE_KIND: Record<WorkState, string> = { running: "run", "needs-owner": "needs", errored: "err", idle: "idle", done: "done", unknown: "unknown" };
/** A next-up unit carries no tag: every Coming row is next, so the word repeated on each row said nothing (desk175 minor 2). */
const SOURCE_LABEL: Record<ComingRow["source"], string> = { promise: "Promise", work: "Work", proposal: "Proposal", laneNext: "" };

/** Answerable copies other surfaces render on the same page, by ask id (needs-you id or agent id). Right stack first, then the Decision desk. */
export function answerTargetSelectors(id: string): string[] {
  const esc = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(id) : id.replace(/["\\]/g, "\\$&");
  // An agent's ask: the right stack keys it "attention:<agentId>"; a Decision desk item uses its own id.
  return [`[data-need-id="${esc}"]`, `[data-need-id="attention:${esc}"]`, `#boring-decision-card-${esc}`];
}
function findAnswerTarget(id: string, own: Element | null): HTMLElement | null {
  for (const sel of answerTargetSelectors(id)) {
    for (const el of Array.from(document.querySelectorAll<HTMLElement>(sel))) if (!own?.contains(el) && el.isConnected) return el;
  }
  return null;
}
/** Scroll to the existing answer copy and focus its first usable control. */
export function jumpToAnswer(id: string, own: Element | null): boolean {
  const target = findAnswerTarget(id, own);
  if (!target) return false;
  target.scrollIntoView?.({ block: "center", behavior: "smooth" });
  const control = target.querySelector<HTMLElement>("textarea:not([disabled]), input:not([disabled]), button:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex='-1'])");
  if (control) control.focus({ preventScroll: true });
  else { if (!target.hasAttribute("tabindex")) target.setAttribute("tabindex", "-1"); target.focus({ preventScroll: true }); }
  return true;
}

/** Which ask ids have an answerable copy on the page right now; re-checked whenever the page changes. */
function useAnswerTargets(ids: readonly string[], own: RefObject<HTMLElement | null>): ReadonlySet<string> {
  const key = ids.join("\n");
  const [present, setPresent] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (!ids.length || typeof document === "undefined") { setPresent(new Set()); return; }
    let frame = 0;
    const check = () => {
      frame = 0;
      const next = new Set(ids.filter(id => findAnswerTarget(id, own.current)));
      setPresent(prev => prev.size === next.size && [...next].every(id => prev.has(id)) ? prev : next);
    };
    check();
    const observer = new MutationObserver(() => { if (!frame) frame = window.requestAnimationFrame(check); });
    observer.observe(document.body, { childList: true, subtree: true });
    return () => { observer.disconnect(); if (frame) window.cancelAnimationFrame(frame); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return present;
}

let dismissRev = 0;
const bumpDismiss = (l: () => void) => subscribeAttentionLocal(() => { dismissRev++; l(); });
function useDismissRev() { return useSyncExternalStore(bumpDismiss, () => dismissRev, () => 0); }
/** The row's agent errors the owner has not dismissed. Dismiss is per agent (Desk174 M2). */
export const liveErrors = (row: FeatureRow): AgentError[] => (row.errors ?? []).filter(e => !isLocallyHidden(e.id, e.reason));
/** A row goes only when it held nothing but agent errors and every one is dismissed. */
const dismissedRow = (row: FeatureRow) => !!row.onlyErrors && liveErrors(row).length === 0;
/** An errored row whose last dismissable error is gone has nothing to tap left: it folds into Quiet. */
const nothingToTap = (row: FeatureRow) => row.state === "errored" && (row.errors ?? []).length > 0 && liveErrors(row).length === 0;
/** The text an agent error shows: its lastError, or a plain note when only the bare word "error" was recorded. */
export const errorText = (reason: string) => !reason.trim() || reason.trim().toLowerCase() === "error" ? "no error text was recorded" : reason.trim();

/** "1m 04s" since a tool call started; null for a missing or future time. */
export function toolClock(since: number, now: number): string | null {
  if (!Number.isFinite(since) || since <= 0) return null;
  const sec = Math.max(0, Math.floor((now - since) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = String(sec % 60).padStart(2, "0");
  return h ? `${h}h ${String(m).padStart(2, "0")}m` : `${m}m ${s}s`;
}

function Avatars({ n }: { n: number }) {
  if (!n) return null;
  return <span className="tl-avatars" aria-hidden="true">{Array.from({ length: Math.min(n, 3) }, (_, i) => <span className="tl-avatar" key={i}>
    <img src={bustUrl("worker")} alt="" width={16} height={16} /><i />
  </span>)}</span>;
}

function ReasonLine({ row, live }: { row: FeatureRow; live: boolean }) {
  if (!row.reasonCode && !row.reason) return null;
  const pre = live ? "" : "last known: ";
  if (row.reasonCode) {
    const code = row.reasonCode;
    const rest = row.reason?.startsWith(`${code} · `) ? row.reason.slice(code.length + 3) : row.reason && row.reason !== code ? row.reason : explainCode(code);
    return <div className="fx-next fx-reason" data-testid="fx-reason">{pre}<code>{code}</code> {rest}</div>;
  }
  return <div className="fx-next fx-reason" data-testid="fx-reason">{pre}{row.reason}</div>;
}

function FeatureRowView({ row, live, clockNow, selected, onSelect, canJump, onJump, onDismissed, onOpenAgent }: {
  row: FeatureRow; live: boolean; clockNow: number; selected: boolean; onSelect: () => void; canJump: boolean; onJump: () => void; onDismissed: (key: string) => void;
  onOpenAgent?: (agentId: string) => void;
}) {
  const kind = row.stopped ? "stop" : STATE_KIND[row.state];
  const label = row.stopped ? "Stopped" : STATE_LABEL[row.state];
  const pill = !live ? row.state === "running" || row.state === "unknown" ? "Status unknown" : `last known: ${label}` : label;
  const clock = row.tool && live ? toolClock(row.tool.since, clockNow) : null;
  const n = row.agentIds.length;
  const agents = n ? `${n} ${n === 1 ? "agent" : "agents"}` : row.state === "running" ? "no agent confirmed" : "no agent running";
  // Each errored agent on the row gets its own line, Open and Dismiss, even when another agent keeps the row running (Desk174 M1/M2).
  const errs = row.stopped ? [] : liveErrors(row);
  return <div className="fx-row" data-st={kind} data-unknown={!live || undefined} data-selected={selected || undefined} data-feature={row.key}
    data-name-source={row.nameSource} data-testid="fx-row">
    <span className="fx-state"><i aria-hidden="true" />{pill}</span>
    <div className="fx-main">
      <button type="button" className="fx-name" aria-pressed={selected} onClick={onSelect} title={row.fullName ?? "Show details"}>{row.name}</button>
      {row.next && <div className="fx-next"><b>Next:</b> {row.next}</div>}
      {row.state !== "needs-owner" && <ReasonLine row={row} live={live} />}
      {errs.map(e => <div className="fx-next fx-reason fx-agent-err" data-testid="fx-agent-error" data-agent={e.id} key={e.id}>
        <span>{live ? "" : "last known: "}{row.state === "errored" && errs.length === 1 ? "The agent" : e.name || "An agent"} stopped with an error: {errorText(e.reason)}</span>
        {onOpenAgent && <button type="button" className="fx-btn" data-testid="fx-open-agent" onClick={() => onOpenAgent(e.id)} title="Open this agent">Open</button>}
        <button type="button" className="fx-btn" data-testid="fx-dismiss" onClick={() => { onDismissed(row.key); dismissLocal(e.id, e.reason); }}
          title="Hide this error until it changes">Dismiss</button>
      </div>)}
      {row.ask && <div className="fx-ask" data-testid="fx-ask">
        <b>{row.ask.text}</b>
        {canJump && row.ask.id && <button type="button" className="fx-btn pri" data-testid="fx-jump" onClick={onJump}
          title="Scroll to the answer card on this page and focus it">Answer it ↘</button>}
      </div>}
      {row.state === "needs-owner" && !row.ask && <ReasonLine row={row} live={live} />}
    </div>
    <div className="fx-meta">
      {clock && <span className="fx-clock" data-testid="fx-clock">{row.tool!.name} · {clock}</span>}
      {!live && row.tool && <span className="fx-lastknown">last known: {row.tool.name}</span>}
      <span className="fx-agents"><Avatars n={n} /> {live ? agents : `last known: ${agents}`}</span>
    </div>
  </div>;
}

/** The Now list header names what it counts, by state ("4 running · 11 errored"), so it matches the Now tile (Desk189 minor 2). */
const HEAD_WORD: Record<WorkState, string> = { running: "running", "needs-owner": "need you", errored: "errored", idle: "idle", done: "done", unknown: "status unknown" };
export function shownHead(rows: readonly FeatureRow[], known: boolean): string {
  // Unknown never reads as 0 (Desk196 M1): an empty last-known list is a dash, like the tiles.
  if (!rows.length) return known ? "Shown · 0" : "Shown · —";
  const n = new Map<string, number>();
  for (const row of rows) { const w = row.stopped ? "stopped" : HEAD_WORD[row.state]; n.set(w, (n.get(w) ?? 0) + 1); }
  const order = ["running", "need you", "errored", "stopped", "idle", "done", "status unknown"];
  const text = order.filter(w => n.has(w)).map(w => `${n.get(w)} ${w}`).join(" · ");
  return known ? text : `last known: ${text}`;
}
/** One line on the Now view naming what is lined up, in the Coming list's order (Desk189 major). "Coming", never "next": nothing here
 *  is started or promised an order. null = unknown (load failed or not live): says so, never 0. */
const COMING_NAMES = 3;
export function comingLineParts(coming: readonly ComingRow[] | null): { names: string; more: string } {
  if (coming === null) return { names: "Coming: status unknown", more: "" };
  if (!coming.length) return { names: "Coming: nothing is lined up", more: "" };
  const more = coming.length - COMING_NAMES;
  return { names: `Coming: ${coming.slice(0, COMING_NAMES).map(c => c.name).join(" · ")}`, more: more > 0 ? `· +${more} more` : "" };
}
export function comingLineText(coming: readonly ComingRow[] | null): string {
  const { names, more } = comingLineParts(coming);
  return more ? `${names} ${more}` : names;
}
/** Only the names truncate: "+N more" (or "N total" when names clip, idea-3545) and the ▸ cue stay on screen (Desk197 minor 2). */
function ComingLine({ coming, onOpen }: { coming: readonly ComingRow[] | null; onOpen: () => void }) {
  const { names, more } = comingLineParts(coming);
  const namesRef = useRef<HTMLSpanElement>(null);
  const [clipped, setClipped] = useState(false);
  useEffect(() => {
    const el = namesRef.current;
    if (!el || !coming?.length) { setClipped(false); return; }
    const measure = () => setClipped(el.scrollWidth > el.clientWidth + 1);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [names, coming?.length]);
  const tail = clipped && coming?.length ? `· ${coming.length} total` : more;
  return <button type="button" className="fx-coming-line" data-testid="fx-coming-line" data-unknown={coming === null || undefined} onClick={onOpen}
    title={coming?.length ? `${coming.map(c => c.name).join(" · ")}. Show the Coming list` : "Show the Coming list"}>
    <span className="fx-cl-names" ref={namesRef}>{names}</span>
    <span className="fx-cl-tail">{tail && <span data-testid="fx-coming-more">{tail}</span>}<span className="chev" aria-hidden="true">▸ Show</span></span>
  </button>;
}

const QUIET_GLYPH: Record<WorkState, string> = { idle: "·", done: "✓", errored: "⚠", running: "•", "needs-owner": "!", unknown: "?" };
const HOLD_GOAL_CLAMP = 160;
const safeLaneDir = (laneId: string) => String(laneId || "vibesquad").trim().replace(/[^A-Za-z0-9_-]+/g, "-") || "vibesquad";
const clipGoalWord = (raw: string, max = HOLD_GOAL_CLAMP) => {
  const flat = raw.trim().replace(/\s+/g, " ");
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const sp = cut.lastIndexOf(" ");
  return `${(sp > max * 0.5 ? cut.slice(0, sp) : cut).replace(/[\s,;:.\-–—]+$/, "")}…`;
};
function ClampedHoldGoal({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const flat = text.trim().replace(/\s+/g, " ");
  if (flat.length <= HOLD_GOAL_CLAMP) return <>{flat}</>;
  return <span>
    {expanded ? flat : clipGoalWord(flat)}{" "}
    <button type="button" className="fx-goal-more" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
      {expanded ? "show less" : "show more"}
    </button>
  </span>;
}

function HoldOverflowExpand({ projectId, laneIds, selectedKey, groupName, overflowCount, totalCount, cap }: {
  projectId: string;
  laneIds: readonly string[];
  selectedKey: string;
  groupName: string;
  overflowCount: number;
  totalCount: number;
  cap: number;
}) {
  const [state, setState] = useState<{ open: boolean; loading: boolean; error: string | null; goals: string[] | null; total: number }>({
    open: false, loading: false, error: null, goals: null, total: 0,
  });
  useEffect(() => {
    setState({ open: false, loading: false, error: null, goals: null, total: 0 });
  }, [selectedKey, projectId]);
  const load = async () => {
    if (!projectId || !laneIds.length) return;
    setState(s => ({ ...s, open: true, loading: true, error: null }));
    try {
      const results = await Promise.all(laneIds.map(id => fetchFullLaneBlocked(projectId, id)));
      const targetKey = groupName.trim().toLowerCase();
      const isOverflowGroup = selectedKey.startsWith("hold-overflow:");
      const isLaneFallback = /\bon hold$/i.test(targetKey);
      const goals: string[] = [];
      let total = 0;
      for (const r of results) {
        const holds = r.units.filter((u: SchedulerLaneBlockedUnit) => isBlockedUnitHold(u));
        total += r.total;
        for (const u of holds) {
          const feat = (u.feature ?? "").trim().toLowerCase();
          const match = isOverflowGroup || (isLaneFallback ? !feat : feat === targetKey);
          if (!match) continue;
          const g = u.goal.trim().replace(/\s+/g, " ");
          if (g) goals.push(u.feature && isOverflowGroup ? `${u.feature}: ${g}` : g);
        }
      }
      setState({ open: true, loading: false, error: null, goals, total });
    } catch (e) {
      setState({ open: true, loading: false, error: e instanceof Error ? e.message : "Couldn't load the full list.", goals: null, total: 0 });
    }
  };
  const tooltip = `First ${cap} per lane shown${laneIds[0] ? ` (full list in docs/lanes/${safeLaneDir(laneIds[0])}/TASKS.json)` : ""}`;
  if (!projectId || !laneIds.length) {
    return <p title={tooltip}>{overflowCount} more on hold{laneIds[0] ? ` — see docs/lanes/${safeLaneDir(laneIds[0])}/TASKS.json` : ""}.</p>;
  }
  return <div className="fx-hold-expand" data-testid="fx-hold-overflow">
    {!state.open ? (
      <p title={tooltip}>
        {overflowCount} more on hold, not shown here.{" "}
        <button type="button" className="fx-hold-more-btn" data-testid="fx-hold-show-all" onClick={() => void load()}>
          Show full list ({totalCount})
        </button>
      </p>
    ) : (
      <>
        {state.loading && <p role="status">Loading full list…</p>}
        {state.error && <p role="alert">{state.error}{" "}
          <button type="button" className="fx-hold-more-btn" onClick={() => void load()}>Retry</button>
        </p>}
        {!state.loading && !state.error && state.goals && (
          <>
            {state.goals.length > 0
              ? <ul className="tb-waiting-goals" data-testid="fx-hold-full-list">{state.goals.map((g, idx) => <li key={idx}><ClampedHoldGoal text={g} /></li>)}</ul>
              : <p>No additional items found.</p>}
            {state.total > state.goals.length && isOverflowNote(selectedKey) && (
              <p className="fx-note">Showing {state.goals.length} of {state.total} blocked items in this lane.</p>
            )}
          </>
        )}
        <button type="button" className="fx-hold-more-btn" onClick={() => setState(s => ({ ...s, open: false }))}>
          Show fewer
        </button>
      </>
    )}
  </div>;
}
const isOverflowNote = (key: string) => key.startsWith("hold-overflow:");

/** One-tap actions on a Coming (or approved) row. approve: a pending proposal, opens the Approve Promise dialog (the action the removed
 *  Promise track column offered). open: the row's lane conversation. Either is absent when it has no target. */
export type ComingActions = { approve?: () => void; open?: () => void };

export function FeatureTimelineView({ timeline, live, gateNote, selectedKey, onSelect, onAsk, onOpenAgent, onOpenTry, onOpenDecide, laneName, asOf, viewToggle, problems, onRetry, loading = false, projectId = "", comingActions, suiteEnabled = false, suiteWork = [], suiteAgents = [], timingRows, now }: {
  timeline: FeatureTimeline;
  /** The project shown. Keys the error-group "new" baselines, so one project's never reads as another's. */
  projectId?: string;
  /** Scheduler snapshot fresh and runner link up. False: every count is a dash and every state is last known. */
  live: boolean;
  gateNote: string;
  selectedKey: string | null;
  onSelect: (key: string | null) => void;
  onAsk: (row: FeatureRow) => void;
  onOpenAgent?: (agentId: string) => void;
  onOpenTry?: () => void;
  onOpenDecide?: () => void;
  laneName: (laneId: string) => string;
  asOf?: string;
  viewToggle?: ReactNode;
  problems?: readonly string[];
  onRetry?: () => void;
  loading?: boolean;
  comingActions?: (row: ComingRow) => ComingActions;
  /** True when the viewer is the owner and may poll the owner-only suite-progress feed. */
  suiteEnabled?: boolean;
  suiteWork?: readonly SchedulerWork[];
  suiteAgents?: readonly PaseoAgent[];
  timingRows?: Readonly<Record<string, FeatureRowTiming>>;
  now?: number;
}) {
  const rootRef = useRef<HTMLElement>(null);
  const [list, setList] = useState<FeatureList>("now");
  const [quietOpen, setQuietOpen] = useState(false);
  const [failExpanded, setFailExpanded] = useState(false);
  const [shortPane, setShortPane] = useState(false);
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof window === "undefined") return;
    const check = () => {
      const h = el.getBoundingClientRect().height;
      setShortPane(h > 0 && h < 560);
    };
    check();
    window.addEventListener("resize", check);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(check) : null;
    ro?.observe(el);
    return () => {
      window.removeEventListener("resize", check);
      ro?.disconnect();
    };
  }, []);
  const finalMock = useSkin();
  const quietRef = useRef<HTMLDivElement>(null);
  // Opening Quiet brings its list on screen: it sits at the end of the list, often below the fold.
  useEffect(() => { if (quietOpen) quietRef.current?.scrollIntoView?.({ block: "nearest" }); }, [quietOpen]);
  useDismissRev();
  const storageUnavailable = isAttentionStorageUnavailable();
  const known = live && timeline.known;
  const shown = timeline.shown.filter(row => !dismissedRow(row) && !nothingToTap(row));
  const quiet = [...timeline.quiet, ...timeline.shown.filter(row => !dismissedRow(row) && nothingToTap(row))].filter(row => !dismissedRow(row));
  const all = [...shown, ...quiet];
  const running = shown.filter(row => row.state === "running").length;
  // Live tool clocks tick each second, only while one is on screen and the data is live.
  const ticking = known && shown.some(row => row.tool);
  const [clockNow, setClockNow] = useState(() => Date.now());
  useEffect(() => {
    if (!ticking) return;
    setClockNow(Date.now());
    const t = window.setInterval(() => setClockNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [ticking]);
  const askIds = useMemo(() => all.map(row => row.ask?.id).filter((id): id is string => !!id), [all.map(r => r.ask?.id ?? "").join("|")]); // eslint-disable-line react-hooks/exhaustive-deps
  const targets = useAnswerTargets(askIds, rootRef);
  const nonHoldQuiet = quiet.filter(row => !row.hold);
  const failedQuiet = nonHoldQuiet.filter(row => row.state === "errored" && !row.stopped);
  const failedQuietKeys = new Set(failedQuiet.map(r => r.key));
  const quietOnlyNonHold = nonHoldQuiet.filter(row => !failedQuietKeys.has(row.key));
  const failedNeedsOwner = failedQuiet.some(row => !!row.ask);
  const holdQuiet = quiet.filter(row => row.hold);
  const groupedQuietHolds = new Map<string, { row: FeatureRow; count: number; goals: string[]; overflow: number }>();
  for (const row of holdQuiet) {
    const gk = row.name.trim().toLowerCase();
    const cur = groupedQuietHolds.get(gk);
    const goal = row.reason && row.reason !== row.name ? row.reason : "";
    if (cur) {
      cur.count += 1;
      if (goal) cur.goals.push(goal);
    } else {
      groupedQuietHolds.set(gk, { row, count: 1, goals: goal ? [goal] : [], overflow: 0 });
    }
  }
  for (const ov of timeline.waitingOverflow ?? []) {
    const rawName = ov.name.trim();
    const label = `${rawName.charAt(0).toUpperCase()}${rawName.slice(1)} on hold`;
    const gk = label.trim().toLowerCase();
    const cur = groupedQuietHolds.get(gk);
    if (cur) {
      cur.count += ov.count;
      cur.overflow += ov.count;
    } else {
      groupedQuietHolds.set(gk, {
        row: {
          key: `hold-overflow:${ov.laneId}`, name: label, nameSource: "lane", state: "idle",
          next: null, reason: null, reasonCode: null, ask: null, tool: null,
          agentIds: [], laneIds: [ov.laneId], dismissAgent: null, errors: [], onlyErrors: false, stopped: false, hold: true,
        },
        count: ov.count, goals: [], overflow: ov.count,
      });
    }
  }
  const holdGroups = [...groupedQuietHolds.values()];
  const holdGroupByKey = new Map(holdGroups.map(g => [g.row.key, g]));
  const holdN = timeline.waitingTotal ?? holdGroups.reduce((s, g) => s + g.count, 0);
  const quietTotal = quietOnlyNonHold.length + holdN;
  const displayQuiet: { row: FeatureRow; count: number }[] = [
    ...quietOnlyNonHold.map(row => ({ row, count: 1 })),
    ...holdGroups.map(g => ({ row: g.row, count: g.count })),
  ];
  const selectedReal = selectedKey ? (all.find(row => row.key === selectedKey) ?? null) : null;
  const selected = selectedReal ?? (selectedKey ? (holdGroupByKey.get(selectedKey)?.row ?? null) : null);
  useEffect(() => { if (selectedKey && !selected) onSelect(null); }, [selectedKey, selected, onSelect]);
  const suiteFeed = useSuiteProgress({ enabled: suiteEnabled && !!projectId, projectId });
  const suiteItems = suiteFeed?.items ?? EMPTY_SUITE_ITEMS;
  const suiteLive = Boolean(suiteFeed?.live);
  const suiteAgentsById = useMemo(() => {
    const map = new Map<string, PaseoAgent>();
    for (const a of suiteAgents) if (a?.id) map.set(a.id, a);
    return map;
  }, [suiteAgents]);
  const selectedSuiteMatch = useMemo(() => {
    if (!selectedReal || !projectId || suiteItems.length === 0) return null;
    const rowWorkIds = selectedReal.workIds ?? (selectedReal.key.startsWith("work:") ? [selectedReal.key.slice(5)] : []);
    return matchSuiteProgressForSelection({
      items: suiteItems,
      projectId,
      rowKey: selectedReal.key,
      rowWorkIds,
      rowAgentIds: selectedReal.agentIds,
      work: suiteWork,
      agents: suiteAgents,
    });
  }, [selectedReal, projectId, suiteItems, suiteWork, suiteAgents]);
  const selectedSuiteProjection = useMemo(() => {
    if (!selectedReal || !selectedSuiteMatch) return { timing: undefined, clearedQuietBadge: false, clearedQuietFrozen: false };
    return projectTimingForSuiteMatch({
      timing: timingRows?.[selectedReal.key],
      row: selectedReal,
      matched: selectedSuiteMatch,
      agentsById: suiteAgentsById,
      now: now ?? Date.now(),
      feedLive: suiteLive,
    });
  }, [selectedReal, selectedSuiteMatch, timingRows, suiteAgentsById, now, suiteLive]);

  // Errored rows on screen at this project's first live render in this page: the baseline a group with no stored one starts from, so an
  // error that arrives later while live (even the one that forms a group) reads as new and the ones already there do not (Desk196 M2).
  const errBaselines = useRef(new Map<string, ReadonlySet<string>>());
  if (known && !errBaselines.current.has(projectId)) errBaselines.current.set(projectId, new Set(shown.filter(r => errorGroupText(r) !== null).map(r => r.key)));
  const errBaseline = errBaselines.current.get(projectId);

  const counts = timeline.counts;
  // Coming: the tile counts the rows the list shows. Every count is a dash when unknown; never 0 from unknown data.
  const tileCount = (which: FeatureList): string => {
    if (!known) return "—";
    if (which === "coming") return counts.coming === null ? "—" : String(timeline.coming.length);
    // Known data with no done record is "not tracked", never a dash (reads as unknown) and never 0 (desk175 minor 3).
    if (which === "done" && counts.done === null) return counts.now === null ? "—" : DONE_NOT_TRACKED;
    const v = which === "now" ? counts.now : which === "needs" ? counts.needsYou : counts.done;
    return v === null ? "—" : String(v);
  };
  const published = usePublishedAttention();
  const chip = useNeedsChip();
  const openAsks = decideBadgeCount(published, projectId, chip ? chip.count + chip.hidden : null);
  const openAsksIncomplete = published ? Boolean(published.incomplete) : Boolean(chip?.incomplete);
  const openAsksUnreadable = published ? (published.unreadable ?? 0) : (chip?.unreadable ?? 0);
  const tileKeys = (e: KeyboardEvent<HTMLButtonElement>, which: FeatureList) => {
    const i = FEATURE_LISTS.indexOf(which);
    const next = e.key === "ArrowRight" ? FEATURE_LISTS[(i + 1) % 4] : e.key === "ArrowLeft" ? FEATURE_LISTS[(i + 3) % 4] : e.key === "Home" ? FEATURE_LISTS[0] : e.key === "End" ? FEATURE_LISTS[3] : null;
    if (!next) return;
    e.preventDefault();
    rootRef.current?.querySelector<HTMLElement>(`.fx-tile[data-list="${next}"]`)?.focus();
  };
  const choose = (which: FeatureList) => setList(current => current === which && which !== "now" ? "now" : which);
  // Focus never drops to <body>: after a Dismiss it moves to the next row (or the one before, or the list); after the detail pane
  // closes it goes back to the row that opened it. Esc with the detail open closes the detail (the root carries data-owns-escape so the
  // station strip leaves that Esc alone); the next Esc reaches the station strip as before.
  const nameButton = (key: string) => Array.from(rootRef.current?.querySelectorAll<HTMLElement>(".fx-row") ?? []).find(el => el.dataset.feature === key)?.querySelector<HTMLElement>(".fx-name") ?? null;
  const focusAfterDismiss = (key: string) => {
    const rows = Array.from(rootRef.current?.querySelectorAll<HTMLElement>(".fx-row") ?? []);
    const i = rows.findIndex(el => el.dataset.feature === key);
    const own = rows[i];
    const next = rows[i + 1] ?? rows[i - 1];
    window.requestAnimationFrame(() => {
      // The row stays while it still shows something (another error, a running agent): focus its next Dismiss, else its name.
      if (own?.isConnected) { (own.querySelector<HTMLElement>("[data-testid='fx-dismiss']") ?? own.querySelector<HTMLElement>(".fx-name"))?.focus(); return; }
      const el = next?.isConnected ? next.querySelector<HTMLElement>(".fx-name") : null;
      (el ?? rootRef.current?.querySelector<HTMLElement>("#fx-list"))?.focus();
    });
  };
  const closeDetail = () => {
    const key = selectedKey;
    onSelect(null);
    if (key) window.requestAnimationFrame(() => (nameButton(key) ?? rootRef.current?.querySelector<HTMLElement>("#fx-list"))?.focus());
  };
  const onRootKey = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "Escape" || !selectedKey || e.nativeEvent.isComposing) return;
    e.preventDefault();
    e.stopPropagation();
    closeDetail();
  };
  const rowProps = (row: FeatureRow) => ({ onDismissed: focusAfterDismiss, onOpenAgent,
    row, live: known, clockNow, selected: selectedKey === row.key, onSelect: () => onSelect(selectedKey === row.key ? null : row.key),
    canJump: !!row.ask?.id && targets.has(row.ask.id), onJump: () => { if (row.ask?.id) jumpToAnswer(row.ask.id, rootRef.current); },
  });

  const stoppedN = nonHoldQuiet.filter(row => row.stopped).length;
  const failedN = failedQuiet.length;
  const hasNeeds = shown.some(row => row.state === "needs-owner") || quiet.some(row => row.state === "needs-owner");
  const quietWhy = !known ? "last known · status unknown" : [
    stoppedN ? `${stoppedN} stopped` : "",
    failedN ? `${failedN} failed above` : "",
    holdN ? `${holdN} on hold` : "",
    "idle, done or failed",
    !stoppedN && !failedN && !hasNeeds && !failedNeedsOwner ? "nothing needs you" : "",
  ].filter(Boolean).join(" · ");
  const rowActions = (c: ComingRow) => {
    const act = comingActions?.(c);
    if (!act?.approve && !act?.open) return null;
    return <span className="fx-cact">
      {act.approve && <button type="button" className="fx-approve" data-testid="fx-coming-approve" onClick={act.approve} title={`Approve Promise: ${c.name}`}>Approve</button>}
      {act.open && <button type="button" data-testid="fx-coming-open" onClick={act.open} title={`Open the conversation for ${c.name}`}>Open</button>}
    </span>;
  };
  const listBody = (() => {
    if (loading && !timeline.known) return <p className="fx-empty" role="status">Loading the timeline…</p>;
    if (list === "coming") {
      if (!known || counts.coming === null) return <p className="fx-empty"><UnknownNote text="Status unknown: cannot tell what is coming." testId="fx-coming-unknown" /></p>;
      const approved = timeline.approved ?? [];
      const approvedGroup = approved.length > 0 && <section className="fx-approved" data-testid="fx-approved" aria-label={`Approved, progress not recorded (${approved.length})`}>
        <div className="fx-sec">Approved, progress not recorded ({approved.length})</div>
        <ul className="fx-coming fx-approved-list">{approved.map(c => <li key={c.key} data-testid="fx-approved-row">
          <span className="fx-cname">{c.name}</span>
          <em className="fx-src">{SOURCE_LABEL[c.source]}</em>
          {rowActions(c)}
        </li>)}</ul>
      </section>;
      if (!timeline.coming.length) return <>
        <p className="fx-empty" role="status" data-testid="fx-coming-empty">Nothing is recorded as next yet: no promise, proposal or next-up unit is listed.</p>
        {approvedGroup}
      </>;
      return <><ol className="fx-coming" data-testid="fx-coming-list" aria-label="Coming, in order">
        {timeline.coming.map((c, i) => <li key={c.key} data-await={c.awaitingOwnerOk || undefined} data-testid="fx-coming-row">
          <span className="fx-num" aria-hidden="true">{i + 1}</span>
          <span className="fx-cname">{c.name}</span>
          <em className="fx-src">{SOURCE_LABEL[c.source]}</em>
          {c.awaitingOwnerOk ? <span className="fx-await" data-testid="fx-await">waiting for your OK</span> : comingStateLabel(c.state) ? <small data-testid="fx-cstate">{comingStateLabel(c.state)}</small> : null}
          {rowActions(c)}
        </li>)}
      </ol>{approvedGroup}</>;
    }
    if (list === "needs" || list === "done") {
      const rows = all.filter(row => row.state === (list === "needs" ? "needs-owner" : "done"));
      if (!known) return <p className="fx-empty"><UnknownNote text={`Status unknown: cannot tell what ${list === "needs" ? "needs you" : "is done"}.`} /></p>;
      if (!rows.length) return <p className="fx-empty" role="status">{list === "needs" ? "No feature is waiting on you." : "No finished feature is listed yet."}</p>;
      const more = list === "done" && counts.done !== null && counts.done > rows.length ? counts.done - rows.length : 0;
      return <>{rows.map(row => <FeatureRowView key={row.key} {...rowProps(row)} />)}
        {more > 0 && <p className="fx-note">{more} more finished {more === 1 ? "item is" : "items are"} counted but not listed.</p>}</>;
    }
    // Now: the shown rows, then one Quiet row that folds everything else.
    if (!timeline.known && !shown.length) return <p className="fx-empty"><UnknownNote text="Status unknown: cannot tell what is running, waiting on you or coming." testId="fx-unknown" /></p>;
    return <>
      <div className="fx-sec" data-testid="fx-shown-head">{shownHead(shown, known)}</div>
      {!shown.length && <p className="fx-empty" role="status">{known ? (failedN || stoppedN ? "Nothing is running right now." : "Nothing is running and nothing needs you right now.") : <UnknownNote text="Status unknown: nothing confirmed running." />}</p>}
      {groupErrors(shown).map(part => "rows" in part
        ? <ErrorGroup key={`${projectId}\u0000${part.key}`} projectId={projectId} baseline={errBaseline} group={part} live={known} render={row => <FeatureRowView key={row.key} {...rowProps(row)} />} />
        : <FeatureRowView key={part.key} {...rowProps(part)} />)}
      <ComingLine coming={known && counts.coming !== null ? timeline.coming : null} onOpen={() => {
        choose("coming");
        // The button unmounts with the Now view: focus the opened list, never <body> (Desk197 major 2), as Dismiss and the detail close do.
        window.requestAnimationFrame(() => rootRef.current?.querySelector<HTMLElement>("#fx-list")?.focus());
      }} />
      {failedQuiet.length > 0 && (() => {
        const collapseFails = shortPane && !failExpanded && failedQuiet.length > 1;
        const shownFails = collapseFails ? failedQuiet.slice(0, 1) : failedQuiet;
        const hiddenFailCount = failedQuiet.length - shownFails.length;
        return <div className="fx-qfail" data-testid="fx-quiet-failures">
          <div className="fx-sec fx-qfail-head">{failedQuiet.length} failed · {failedNeedsOwner ? "needs your review" : "handled by the Lead"}</div>
          <div className="fx-qfail-sub">
            <span>Tap one to see why.</span>
            {shortPane && failedQuiet.length > 1 && <button type="button" className="fx-qfail-more" data-testid="fx-quiet-failures-more" aria-expanded={failExpanded} onClick={() => setFailExpanded(v => !v)}>
              {failExpanded ? "Show fewer" : `+${hiddenFailCount} more`}
            </button>}
          </div>
          <ul className="fx-qlist fx-qlist-fail">{shownFails.map(row => <li key={row.key} data-coded={row.reasonCode ? true : undefined}>
            <button type="button" className="fx-qi" aria-pressed={selectedKey === row.key}
              title={[row.name, STATE_LABEL[row.state], row.reasonCode ? `${row.reasonCode} · ${explainCode(row.reasonCode)}` : row.reason].filter(Boolean).join(" · ")}
              onClick={() => onSelect(selectedKey === row.key ? null : row.key)}><i aria-hidden="true">{QUIET_GLYPH[row.state]}</i>{row.name}
              {row.reasonCode && <><code className="fx-qcode">{row.reasonCode}</code><span className="fx-qwhy">{explainCode(row.reasonCode)}</span></>}
              {!row.reasonCode && row.reason && <span className="fx-qwhy">{row.reason}</span>}</button>
          </li>)}</ul>
        </div>;
      })()}
      {displayQuiet.length > 0 && <>
        <div className="fx-quiet" data-testid="fx-quiet" data-open={quietOpen || undefined} ref={quietRef}>
          <button type="button" aria-expanded={quietOpen} aria-controls="fx-quiet-list" onClick={() => setQuietOpen(v => !v)}>
            <span className="moon" aria-hidden="true">☾</span>
            <span><b>Quiet ({quietTotal})</b> <span className="why" data-testid="fx-quiet-why">{quietWhy}</span></span>
            <span className="chev" aria-hidden="true">{quietOpen ? "▾ Hide" : "▸ Show"}</span>
          </button>
          {quietOpen && <>
            <ul className="fx-qlist" id="fx-quiet-list">{displayQuiet.map(({ row, count }) => <li key={row.key} data-coded={row.reasonCode || row.stopped ? true : undefined} data-stopped={row.stopped || undefined} data-hold={row.hold || undefined}>
              <button type="button" className="fx-qi" aria-pressed={selectedKey === row.key}
                title={row.hold ? `${row.name} · ${count} on hold` : [row.name, row.stopped ? "Stopped" : STATE_LABEL[row.state], row.reasonCode ? `${row.reasonCode} · ${explainCode(row.reasonCode)}` : row.reason].filter(Boolean).join(" · ")}
                onClick={() => onSelect(selectedKey === row.key ? null : row.key)}><i aria-hidden="true">{row.stopped ? "■" : QUIET_GLYPH[row.state]}</i>{row.name}
                {row.stopped && <span className="fx-qstop" data-testid="fx-stopped">Stopped</span>}
                {row.hold && <span className="fx-qhold" data-testid="fx-hold">{count > 1 ? `${count} on hold` : "On hold"}</span>}
                {row.reasonCode && <><code className="fx-qcode">{row.reasonCode}</code><span className="fx-qwhy">{explainCode(row.reasonCode)}</span></>}
                {!row.reasonCode && row.stopped && row.reason && <span className="fx-qwhy">{row.reason}</span>}</button>
            </li>)}</ul>
          </>}
        </div>
      </>}
    </>;
  })();

  const pulse = !live ? gateNote : !timeline.known ? "Status unknown" : running ? `${running} ${running === 1 ? "feature" : "features"} running` : "Nothing running";
  return <section className="fx" ref={rootRef} aria-label="Feature timeline" data-testid="feature-timeline" data-list={list} data-qopen={quietOpen || undefined} data-unknown={!known || undefined}
    data-owns-escape={selected ? "detail" : undefined} onKeyDown={onRootKey}>
    <header className="tl-top fx-top">
      <span className="fx-title"><img src={bustUrl("overlord")} alt="" width={22} height={22} />Timeline</span>
      <span className="tl-build-pulse" data-active={known ? running > 0 : undefined} data-link={!known || undefined} role="status" aria-live="polite" data-testid="fx-pulse">
        <i aria-hidden="true" /><strong>{pulse}</strong></span>
      <div className="tl-lenses fx-tiles" role="group" aria-label="Timeline lists">
        {FEATURE_LISTS.map(which => <button type="button" key={which} className="tl-lens fx-tile" data-list={which} data-lens={which === "now" ? "all" : which === "coming" ? "planned" : which === "done" ? "shipped" : "needs"}
          data-unknown={!known || undefined} aria-pressed={list === which} aria-controls="fx-list" data-testid={`fx-tile-${which}`}
          title={[which === "now" ? "Show what is running and what needs you" : list === which ? "Back to Now" : which === "done" && timeline.doneWindow ? `Show Done · counts ${timeline.doneWindow}` : `Show ${LIST_LABEL[which]}`, TILE_TITLE[which]].filter(Boolean).join(". ")}
          onKeyDown={e => tileKeys(e, which)} onClick={() => choose(which)}><span>{TILE_LABEL[which]}</span><b>{tileCount(which)}</b></button>)}
      </div>
      {known && <NeedsCaption features={counts.needsYou} openAsks={openAsks} incomplete={openAsksIncomplete} unreadable={openAsksUnreadable} onOpenDecide={onOpenDecide} />}
      {asOf && <small className="fx-asof">{asOf}</small>}
      {viewToggle}
    </header>
    {problems && problems.length > 0 && <div className="tl-notice" role="alert"><span>{problems.join(" ")}</span>{onRetry && <button type="button" onClick={onRetry}>Retry</button>}</div>}
    {storageUnavailable && <div className="tl-notice" role="status" data-testid="fx-storage-notice"><span>{SESSION_ONLY_DISMISS_NOTICE}</span></div>}
    <div className="fx-body">
      <div className="fx-list" id="fx-list" role="region" tabIndex={-1} aria-label={`${LIST_LABEL[list]} list`} data-testid="fx-list">
        {list !== "now" && <div className="fx-sec">{LIST_LABEL[list]}{list === "coming" ? " · in order" : ""}</div>}
        {listBody}
      </div>
      {selected && (() => {
        const selHold = holdGroupByKey.get(selected.key);
        const quietReasonCleared = selectedSuiteProjection.clearedQuietFrozen && !!selected.reason && !selected.reasonCode && /^Stalled:\s*no update/i.test(selected.reason);
        return <aside className="tb-detail fx-detail" aria-label="Selected feature" data-testid="fx-detail">
        <div><strong title={selected.fullName ?? selected.name}>{selected.fullName ?? selected.name}</strong>
          <span>{known ? "" : "last known, "}{selected.stopped ? "Stopped" : selected.hold ? (selHold && selHold.count > 1 ? `${selHold.count} on hold` : "On hold") : STATE_LABEL[selected.state]}{selected.laneIds.length ? ` · ${selected.laneIds.map(laneName).join(", ")}` : ""}</span>
          {selectedSuiteMatch && (
            <SuiteProgressRow
              item={selectedSuiteMatch.item}
              lastKnown={!suiteLive}
              compact
            />
          )}
          {selected.next && <p><b>Next:</b> {selected.next}</p>}
          {selHold ? (
            <>
              {selHold.goals.length > 0 && <ul className="tb-waiting-goals">{selHold.goals.map((g, idx) => <li key={idx}><ClampedHoldGoal text={g} /></li>)}</ul>}
              {selHold.overflow > 0 && <HoldOverflowExpand
                projectId={projectId}
                laneIds={(timeline.waitingOverflow ?? []).filter(ov => selected.laneIds.includes(ov.laneId)).map(ov => ov.laneId)}
                selectedKey={selected.key}
                groupName={selected.name}
                overflowCount={selHold.overflow}
                totalCount={selHold.count}
                cap={timeline.laneBlockedCap ?? 10}
              />}
            </>
          ) : !quietReasonCleared && (selected.reason || selected.reasonCode) && <p>{known ? "" : "last known, "}{selected.reasonCode ? <><code>{selected.reasonCode}</code> {explainCode(selected.reasonCode)}</> : selected.reason}</p>}
          {selected.ask && <p>Asks you: {selected.ask.text}</p>}
          {selected.tool && <p>{known ? "Running" : "Last known tool"}: {selected.tool.name}</p>}
          {selected.laneIds.length > 1 && <small data-testid="fx-detail-lanes">Lanes: {selected.laneIds.map(laneName).join(", ")}</small>}
        </div>
        <div className="tb-detail-actions">
          <button type="button" className="tb-ask" onClick={() => onAsk(selected)}>Ask about this</button>
          {finalMock && <button type="button" data-testid="fx-open-feature" onClick={() => openAgent(featureTabId(selected.key))}>Open feature</button>}
          {onOpenAgent && selected.agentIds.slice(0, 3).map((id, i) => <button type="button" key={id} onClick={() => onOpenAgent(id)}>{selected.agentIds.length > 1 ? `Open agent ${i + 1}` : "Open agent"}</button>)}
          {onOpenTry && <button type="button" onClick={onOpenTry}>Open in Try</button>}
        </div>
        <button type="button" className="tb-detail-x" onClick={closeDetail} aria-label="Close details" title="Close">×</button>
      </aside>;
      })()}
    </div>
    <IdeasFooter />
  </section>;
}

/** Errored rows that read the same (desk175 Major 2): rows with the same shown reason fold into one expandable row, in place of the first one,
 *  so they sit below running work. A single errored row, a stopped row and any row with a running agent are never grouped. */
export type ErrorGroupPart = { key: string; text: string; rows: FeatureRow[] };
export function errorGroupText(row: FeatureRow): string | null {
  if (row.state !== "errored" || row.stopped) return null;
  if (row.reasonCode) return row.reasonCode;
  if (row.reason) return row.reason;
  const errs = liveErrors(row);
  return errs.length ? [...new Set(errs.map(e => errorText(e.reason)))].sort().join(" · ") : null;
}
export function groupErrors(rows: readonly FeatureRow[]): (FeatureRow | ErrorGroupPart)[] {
  const by = new Map<string, FeatureRow[]>();
  for (const row of rows) { const t = errorGroupText(row); if (t !== null) by.set(t, [...(by.get(t) ?? []), row]); }
  const out: (FeatureRow | ErrorGroupPart)[] = [];
  const placed = new Set<string>();
  for (const row of rows) {
    const t = errorGroupText(row);
    const members = t === null ? undefined : by.get(t);
    if (!members || members.length < 2) { out.push(row); continue; }
    if (placed.has(t!)) continue;
    placed.add(t!);
    out.push({ key: `errgroup:${t}`, text: t!, rows: members });
  }
  return out;
}
// v2: keyed by project and reason. v1 was keyed by reason only, so two projects' groups with the same reason shared one baseline (Desk196 M2).
export const SEEN_KEY = "vs.timeline.errgroup.seen.v2";
export const seenKeyOf = (projectId: string, text: string) => `${projectId}\u0000${text}`;
function readSeen(): Record<string, string[]> {
  try { return JSON.parse(sessionStorage.getItem(SEEN_KEY) ?? "{}") ?? {}; } catch { return {}; }
}
/** Deterministic DOM id for an error group; includes a short hash so errors sharing the first 40 chars stay unique (idea-3546). */
export function errorGroupDomId(text: string): string {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const slug = text.replace(/[^A-Za-z0-9]+/g, "-").slice(0, 40).replace(/-+$/, "");
  return `fx-eg-${slug || "err"}-${(h >>> 0).toString(36)}`;
}
function ErrorGroup({ group, live, render, projectId, baseline }: { group: ErrorGroupPart; live: boolean; render: (row: FeatureRow) => ReactNode; projectId: string; baseline?: ReadonlySet<string> }) {
  const [open, setOpen] = useState(false);
  const storeKey = seenKeyOf(projectId, group.text);
  // Rows the owner saw the last time they opened this group. A row not in that list is new: the closed header says so.
  const [seen, setSeen] = useState<string[] | undefined>(() => readSeen()[storeKey]);
  const keys = group.rows.map(r => r.key);
  const fresh = seen ? keys.filter(k => !seen.includes(k)).length : 0;
  const markSeen = (rows: string[] = keys) => {
    try { sessionStorage.setItem(SEEN_KEY, JSON.stringify({ ...readSeen(), [storeKey]: rows })); } catch { /* storage may be unavailable */ }
    setSeen(rows);
  };
  const toggle = () => { if (!open) markSeen(); setOpen(v => !v); };
  // No stored baseline: the rows that were already errored at this project's first live render are the baseline (Desk189 minor 3), so an
  // error that arrived later while live counts as new, also the one whose arrival formed this group (Desk196 M2).
  useEffect(() => { if (!seen && live) markSeen(baseline ? keys.filter(k => baseline.has(k)) : keys); }, [seen, live]); // eslint-disable-line react-hooks/exhaustive-deps
  // While open, a row that joins the group is on screen, so it counts as seen.
  useEffect(() => { if (open && fresh > 0) markSeen(); }, [open, fresh]); // eslint-disable-line react-hooks/exhaustive-deps
  const n = group.rows.length;
  const why = group.text === "no error text was recorded" || group.text === NO_REASON_TEXT ? ", no reason recorded" : `: ${group.text}`;
  const id = errorGroupDomId(group.text);
  return <div className="fx-errgroup" data-testid="fx-error-group" data-open={open || undefined} data-new={fresh > 0 || undefined}>
    <button type="button" className="fx-eg-head" aria-expanded={open} aria-controls={id} onClick={toggle}>
      <span className="fx-state"><i aria-hidden="true" />{live ? "Errored" : "last known: errored"}</span>
      <span className="fx-eg-title"><b data-testid="fx-error-group-count">{n}</b> stopped with an error{why}</span>
      {fresh > 0 && <span className="fx-eg-new" data-testid="fx-error-group-new">{fresh} new</span>}
      <span className="chev" aria-hidden="true">{open ? "▾ Hide" : "▸ Show"}</span>
    </button>
    {open && <div className="fx-eg-list" id={id} role="group" aria-label={`${n} stopped with an error`}>{group.rows.map(render)}</div>}
  </div>;
}
const NO_REASON_TEXT = "No reason recorded";

/** Visible next to the tiles: the Needs-you tile counts features only; every other open ask waits in Decide (desk175 minor 1, One Decide). */
export function NeedsCaption({ features, openAsks, onOpenDecide, incomplete = false, unreadable = 0 }: { features: number | null; openAsks: number | null; onOpenDecide?: () => void; incomplete?: boolean; unreadable?: number }) {
  const open = () => (onOpenDecide ? onOpenDecide() : openDecideAt());
  const unknown = isDecideCountDash(openAsks, unreadable, incomplete);
  const partial = !unknown && (incomplete || unreadable > 0);
  const askLabel = openAsks === null ? "" : partial ? formatDecideCount(openAsks, unreadable, incomplete) : openAsks.toLocaleString("en-US");
  const text = unknown ? "Features only. Other open asks are in Decide."
    : openAsks === 0 ? "Features only. No other ask is open."
    : `Features only. ${askLabel} open ${openAsks === 1 && !partial ? "ask waits" : "asks wait"} in Decide${features === 0 ? ", none tied to a feature" : ""}.`;
  return <small className="fx-needs-cap" data-testid="fx-needs-caption">{text}
    {(unknown || openAsks !== 0) && <button type="button" className="fx-linkbtn" onClick={open} title="Open Decide">Open in Decide</button>}</small>;
}

/** "✦ Ideas (N)": N = ideas the owner still has to triage: status "parked" with no parkedAt (a parkedAt marks a deferred idea, which the
 *  Idea inbox folds under Deferred). Accepted ones were already triaged and are counted apart, as are deferred ones. Opens the Inbox station. */
export function IdeasFooter({ onOpen }: { onOpen?: () => void }) {
  const cards = useInboxCards();
  useEffect(() => { void refreshInboxCards(); }, []);
  const loaded = isInboxLoadedOnce() || cards.length > 0;
  const open = cards.filter(c => c.status === "parked" && !c.parkedAt).length;
  const accepted = cards.filter(c => c.status === "accepted").length;
  const deferred = cards.filter(c => c.status === "parked" && !!c.parkedAt).length;
  const extra = [accepted ? `${accepted.toLocaleString("en-US")} accepted, not started` : "", deferred ? `${deferred.toLocaleString("en-US")} deferred` : ""].filter(Boolean).join(" · ");
  const go = onOpen ?? (() => openAgent("station:inbox"));
  return <div className="fx-ideas"><button type="button" data-testid="fx-ideas" onClick={go} title="Open the Idea inbox">
    <span className="fx-spark" aria-hidden="true">✦</span>Ideas ({loaded ? open : "—"})
    <span>{loaded ? `· to triage in the Idea inbox${extra ? ` (${extra})` : ""}` : "· Idea inbox not loaded yet"}</span>
  </button></div>;
}
