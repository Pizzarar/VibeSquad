// Timeline board screen (idea-3147 T2b, option A: one row per lane around a NOW line). Rendering only: the data comes from
// buildTimelineBoard and the rules from timelineBoardLayout, so a three-column view can replace this file's body alone.
import { UnknownNote, WorkingSignal, useRunnerLink } from "./WorkingSignal";
import { liveClaim, liveness } from "./workingSignalLogic";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { BoardItem, BoardLane, BoardBucket, TimelineBoard } from "./timelineBoardLogic";
import { isBlockedUnitHold, LANE_BLOCKED_CAP, NO_LANE_ID, waitingLabel } from "./timelineBoardLogic";
import { fetchFullLaneBlocked } from "./laneBlockedClient";
import { agoText, BUCKET_LABEL, countNotes, feedStatus, foldLabel, foldSide, layoutBoard, needsOwner, resolveBoardSelection, sortBlocked, waitingGroups, type BoardFeedState, type BoardFilter, type WaitingGroup } from "./timelineBoardLayout";
import "./timelineBoardView.css";

export type { BoardFeedState };
export type BoardSelection = { item: BoardItem; laneName: string } | null;

const clip = (text: string, max = 400) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const GOAL_CLAMP = 160;
const clipAtWord = (raw: string, max = GOAL_CLAMP) => {
  const flat = raw.trim().replace(/\s+/g, " ");
  if (flat.length <= max) return flat;
  const cut = flat.slice(0, max - 1);
  const sp = cut.lastIndexOf(" ");
  return `${(sp > max * 0.5 ? cut.slice(0, sp) : cut).replace(/[\s,;:.\-–—]+$/, "")}…`;
};
const safeLaneDir = (laneId: string) => String(laneId || "vibesquad").trim().replace(/[^A-Za-z0-9_-]+/g, "-") || "vibesquad";

function ClampedGoal({ text, max = GOAL_CLAMP }: { text: string; max?: number }) {
  const [expanded, setExpanded] = useState(false);
  const flat = text.trim().replace(/\s+/g, " ");
  if (flat.length <= max) return <>{flat}</>;
  return <span>
    {expanded ? flat : clipAtWord(flat, max)}{" "}
    <button type="button" className="tb-goal-more" aria-expanded={expanded} onClick={() => setExpanded(v => !v)}>
      {expanded ? "show less" : "show more"}
    </button>
  </span>;
}

function ItemBar({ item, lane, now, selected, onSelect, live }: { item: BoardItem; lane: BoardLane; now: number; selected: boolean; onSelect: () => void; live: boolean }) {
  const review = item.role === "review";
  const ago = agoText(item.dispatchedAt, now);
  let kind: string;
  let tag: string | null = null;
  let note: string | null = null;
  if (item.bucket === "active") {
    kind = !live ? "stale" : item.noConfirmedAgent ? "noagent" : review ? "rev" : "run";
    tag = item.role === "lead" ? "LEAD" : item.role === "buddy" ? "BUDDY" : review ? "REVIEW" : "BUILD";
    note = !live ? `last known${ago ? ` · dispatched ${ago}` : ""}` : item.noConfirmedAgent ? "no agent running" : ago ? `dispatched ${ago}` : null;
  } else if (item.bucket === "blocked") {
    kind = item.hold ? "hold" : "blk";
    tag = item.hold ? "ON HOLD" : review ? "REVIEW" : null;
    note = item.hold && item.reason === item.title ? null : item.reasonRecorded ? item.reason ?? null : "No reason recorded";
    if (!live && note) note = `last known: ${note}`;
  } else {
    kind = "com";
    // A lane unit marked "running" in a task file does not prove an agent is working: it stays Coming and says so.
    note = item.awaitingOwnerOk ? "awaiting your OK" : item.source === "laneNext" && item.state === "running" ? "marked running, no agent" : null;
    if (!live && note) note = `last known: ${note}`;
    tag = item.source === "promise" ? (item.label === "Part landed" ? "Part landed" : "PROMISE") : item.source === "proposal" ? "PROPOSAL" : null;
  }
  const full = [item.title, tag, note, item.rawReason && item.rawReason !== note ? item.rawReason : null, item.waitsOn === "owner" ? "needs you" : null].filter(Boolean).join(" · ");
  return <button type="button" className="tb-it" data-unknown={!live || undefined} data-kind={kind} data-bucket={item.bucket} data-needs={needsOwner(item) || undefined} data-item={item.key} aria-pressed={selected}
    title={clip(`${full} (${lane.name})`)} onClick={onSelect}>
    <span className="tb-hd">
      {kind === "run" || kind === "rev" ? <WorkingSignal running={1} marker="dot" announce={false} className="tb-dot" testId="board-row-working-signal" /> : null}
      {item.bucket === "blocked" && !item.hold && <span className="tb-glyph" aria-hidden="true">⛔</span>}
      {tag && <em>{tag}</em>}
      <b>{item.title}</b>
      {item.waitsOn === "owner" && <u>needs you</u>}
    </span>
    {note && <small className={item.bucket === "blocked" && !item.reasonRecorded ? "tb-norec" : undefined}>{note}</small>}
  </button>;
}

function FoldControl({ hidden, noAgent, expanded, noun, onToggle }: { hidden: number; noAgent: number; expanded: boolean; noun: string; onToggle: () => void }) {
  return <button type="button" className="tb-fold" aria-expanded={expanded} onClick={onToggle}
    title={expanded ? "Show fewer in this lane" : `Show the ${hidden} folded ${noun} ${hidden === 1 ? "row" : "rows"} in this lane`}>
    {expanded ? "Show fewer" : foldLabel(hidden, noAgent, noun)}
  </button>;
}

function groupFetchedHolds(lane: Pick<BoardLane, "laneId" | "name">, units: readonly { id: string; goal: string; reason: string; feature?: string; needsOwner?: boolean }[]): WaitingGroup[] {
  const byKey = new Map<string, WaitingGroup>();
  for (const u of units) {
    if (!isBlockedUnitHold(u)) continue;
    const feat = (u.feature ?? "").trim();
    const label = feat || waitingLabel(lane.name);
    const key = feat ? `feat:${feat.toLowerCase()}` : "lane";
    const item: BoardItem = {
      key: `blocked:${lane.laneId.toLowerCase()}:${u.id}`,
      bucket: "blocked",
      source: "laneBlocked",
      lane: lane.laneId,
      title: label,
      ...(feat ? { feature: feat } : {}),
      fullGoal: u.goal.trim().replace(/\s+/g, " "),
      state: "waiting",
      hold: true,
      reason: label,
      reasonRecorded: true,
      waitsOn: "other",
    };
    const cur = byKey.get(key);
    if (cur) { cur.count += 1; cur.items.push(item); }
    else byKey.set(key, { key, label, count: 1, items: [item] });
  }
  return [...byKey.values()].sort((a, b) => (a.key === "lane" ? 1 : b.key === "lane" ? -1 : a.label.localeCompare(b.label, "en", { sensitivity: "base" })));
}

function WaitingFold({ lane, open, onToggle, compact = false, projectId }: { lane: BoardLane; open: boolean; onToggle: () => void; compact?: boolean; projectId?: string }) {
  const { groups, more } = waitingGroups(lane);
  const count = lane.waitingCount;
  const [fullState, setFullState] = useState<{ expanded: boolean; loading: boolean; error: string | null; groups: WaitingGroup[] | null; holdTotal: number }>({
    expanded: false, loading: false, error: null, groups: null, holdTotal: 0,
  });
  if (count <= 0) return null;
  const loadFull = async () => {
    if (!projectId) return;
    setFullState(s => ({ ...s, expanded: true, loading: true, error: null }));
    try {
      const res = await fetchFullLaneBlocked(projectId, lane.laneId);
      const nextGroups = groupFetchedHolds(lane, res.units);
      const holdTotal = nextGroups.reduce((s, g) => s + g.count, 0);
      setFullState({ expanded: true, loading: false, error: null, groups: nextGroups, holdTotal });
    } catch (e) {
      setFullState({ expanded: true, loading: false, error: e instanceof Error ? e.message : "Couldn't load the full list.", groups: null, holdTotal: 0 });
    }
  };
  const shownGroups = fullState.expanded && fullState.groups ? fullState.groups : groups;
  const listId = `tb-hold-list-${safeLaneDir(lane.laneId)}`;
  return <div className={compact ? "tb-waiting tb-waiting-compact" : "tb-waiting"} data-open={open || undefined}>
    <button type="button" className="tb-waiting-line" data-testid={`tb-waiting-${lane.laneId}`} aria-expanded={open} aria-controls={listId}
      aria-label={`${open ? "Hide" : "Show"} ${count} on hold in ${lane.name}`} onClick={onToggle}>
      <span aria-hidden="true">{open ? "▾" : "▸"}</span> {count} on hold
    </button>
    {open && <ul className="tb-waiting-list" id={listId} aria-label={`${lane.name} on hold`}>
      {shownGroups.map(g => <li key={g.key}>
        <details className="tb-waiting-group">
          <summary>{g.label}{g.count > 1 ? ` (${g.count})` : ""}</summary>
          <ul className="tb-waiting-goals">
            {g.items.map(it => <li key={it.key}><ClampedGoal text={it.fullGoal || "No details recorded"} /></li>)}
          </ul>
        </details>
      </li>)}
      {more > 0 && (
        <li className="tb-waiting-more" title={`First ${LANE_BLOCKED_CAP} items in this lane shown (all ${count} on hold in docs/lanes/${safeLaneDir(lane.laneId)}/TASKS.json)`}>
          {!projectId ? (
            <span>{more} more on hold — see docs/lanes/{safeLaneDir(lane.laneId)}/TASKS.json for all {count}.</span>
          ) : !fullState.expanded ? (
            <>
              <span>{more} more on hold, not shown here. </span>
              <button type="button" className="tb-waiting-more-btn" data-testid={`tb-waiting-more-${lane.laneId}`} onClick={() => void loadFull()}>
                Show all {count} on hold
              </button>
            </>
          ) : fullState.loading ? (
            <span role="status">Loading full list…</span>
          ) : fullState.error ? (
            <span role="alert">{fullState.error} <button type="button" className="tb-waiting-more-btn" onClick={() => void loadFull()}>Retry</button></span>
          ) : (
            <>
              {fullState.holdTotal < count && <span>Showing {fullState.holdTotal} of {count} on hold. </span>}
              <button type="button" className="tb-waiting-more-btn" onClick={() => setFullState(s => ({ ...s, expanded: false }))}>
                Show fewer
              </button>
            </>
          )}
        </li>
      )}
    </ul>}
  </div>;
}

function Lane({ lane, filter, now, selectedKey, onSelect, open, onToggle, live, projectId }: {
  live: boolean; lane: BoardLane; filter: BoardFilter; now: number; selectedKey: string | null; onSelect: (item: BoardItem) => void;
  /** Which folded sides of this lane the owner opened. */
  open: ReadonlySet<string>; onToggle: (side: string) => void; projectId?: string;
}) {
  const show = (bucket: BoardBucket) => !filter || filter === bucket;
  const finished = filter ? [] : lane.recentlyFinished;
  const shownFinished = finished.slice(0, 1);
  const pick = (item: BoardItem) => <ItemBar key={item.key} item={item} lane={lane} now={now} selected={selectedKey === item.key} onSelect={() => onSelect(item)} live={live} />;
  const needs = lane.blocked.some(i => i.waitsOn === "owner");
  // Real blocked items stay on top (owner waits first); planned holds collapse into one quiet "N on hold" line at the bottom.
  const realBlocked = lane.blocked.filter(i => !i.hold);
  const blockedSorted = sortBlocked(realBlocked);
  const act = foldSide(lane.active, open.has("active"));
  const blk = foldSide(blockedSorted, open.has("blocked"));
  const com = foldSide(lane.coming, open.has("coming"));
  const control = (side: string, hidden: number, noAgent: number, noun: string, total: number) => (hidden > 0 || (open.has(side) && total > 3)) &&
    <FoldControl hidden={hidden} noAgent={noAgent} expanded={open.has(side)} noun={noun} onToggle={() => onToggle(side)} />;
  const laneUnknown = !live;
  return <div className="tb-lane" data-unknown={laneUnknown || undefined} data-lane={lane.laneId} data-urgent={needs || undefined} data-has-blocked={realBlocked.length > 0 || lane.blockedMore > 0 || undefined}>
    <div className="tb-name" title={`${lane.name}${lane.laneId === NO_LANE_ID ? "" : ` · @${lane.laneId}`}${lane.hidden ? " · hidden lane" : ""}`}>
      <b>{lane.name}</b>{lane.laneId !== NO_LANE_ID && <code>@{lane.laneId}</code>}
      {lane.hidden ? <small>hidden lane</small> : !lane.inRoster && lane.laneId !== NO_LANE_ID && <small>not in roster</small>}
    </div>
    <div className="tb-left">
      {shownFinished.map(f => {
        const ago = agoText(f.finishedAt, now);
        return <span className="tb-it" data-kind="fin" data-unknown={!live || undefined} key={f.workId} title={clip(`Finished · ${f.title}${ago ? ` · ${ago}` : ""}`)}>
          <span aria-hidden="true">✓</span><b>{f.title}</b><small>{ago ?? "finished"}</small></span>;
      })}
      {finished.length > shownFinished.length && <span className="tb-more">+{finished.length - shownFinished.length} earlier</span>}
      {show("active") && <div className="tb-run">{act.shown.map(pick)}</div>}
      {show("active") && control("active", act.hidden, live ? act.hiddenNoAgent : 0, "active", lane.active.length)}
    </div>
    <div className="tb-right">
      {show("blocked") && blk.shown.map(pick)}
      {show("blocked") && control("blocked", blk.hidden, 0, "blocked", realBlocked.length)}
      {show("blocked") && lane.blockedMore > 0 && <span className="tb-plain" title="The feed lists only the first blocked items for this lane">{lane.blockedMore} blocked {lane.blockedMore === 1 ? "item" : "items"} without details</span>}
      {show("coming") && lane.coming.length > 0 && <div className="tb-coming">{com.shown.map(pick)}</div>}
      {show("coming") && control("coming", com.hidden, 0, "coming", lane.coming.length)}
      {show("blocked") && lane.waitingCount > 0 && <WaitingFold lane={lane} open={open.has("waiting")} onToggle={() => onToggle("waiting")} projectId={projectId} />}
    </div>
  </div>;
}

export function TimelineBoardView({ board, projectName, projectId, now, filter, onFilter, selectedKey, onSelect, quietOpen, onQuietToggle, feed, onRetry, onAsk, onOpenAgent, onOpenTry, onClose, asOf, viewToggle, statusUnknown = false, proposalNote = null, proposalLastCompleteAt = null, extraProblems, retryLabel }: {
  board: TimelineBoard;
  projectName: string;
  projectId?: string;
  now: number;
  filter: BoardFilter;
  onFilter: (next: BoardFilter) => void;
  /** Only the key is stored; the item shown in details is looked up on the current board each render. */
  selectedKey: string | null;
  onSelect: (item: BoardItem) => void;
  quietOpen: boolean;
  onQuietToggle: () => void;
  feed: BoardFeedState;
  onRetry: () => void;
  onAsk: (selection: NonNullable<BoardSelection>) => void;
  onOpenAgent?: (agentId: string) => void;
  /** Opens the Try station (the monitor) from the inspector. */
  onOpenTry?: () => void;
  onClose: () => void;
  /** "as of 9:03 PM ET" text for the toolbar row, and the Board/Waves toggle that sits at its right end. */
  asOf?: string;
  viewToggle?: ReactNode;
  /** No scheduler snapshot, or the last read failed: the Active tile makes no live claim (same rule as the strip and the header). */
  statusUnknown?: boolean;
  /** Optional single incomplete/error proposal message; suppresses the generic proposals line from feedStatus. */
  proposalNote?: string | null;
  proposalLastCompleteAt?: number | null;
  extraProblems?: readonly string[];
  retryLabel?: string;
}) {
  const layout = layoutBoard(board, filter);
  // Folded sides the owner opened, as "<laneId>|<side>". Filtering or refreshing keeps them; only the lane list decides what shows.
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const toggleSide = (laneId: string, side: string) => setOpen(prev => { const next = new Set(prev); const k = `${laneId}|${side}`; if (!next.delete(k)) next.add(k); return next; });
  const rootRef = useRef<HTMLElement>(null);
  const [narrow, setNarrow] = useState(false);
  const [narrowQuietOpen, setNarrowQuietOpen] = useState(false);
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const measure = (w: number) => { if (w > 0) setNarrow(w <= 780); };
    measure(el.getBoundingClientRect().width);
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect?.width;
      if (typeof w === "number") measure(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const effectiveQuietOpen = narrow ? narrowQuietOpen : quietOpen;
  const toggleQuiet = () => (narrow ? setNarrowQuietOpen(v => !v) : onQuietToggle());
  const fs = feedStatus(feed, now);
  const notes = countNotes(board);
  const runnerLink = useRunnerLink();
  // The selected key is resolved against what the board draws now. A card that changed shows its new text; one that is gone,
  // filtered out or folded away closes the details, and nothing else opens in its place.
  const shownSelection: BoardSelection = resolveBoardSelection(selectedKey, layout.lanes, filter, open);
  useEffect(() => { if (selectedKey && !shownSelection) onClose(); }, [selectedKey, shownSelection, onClose]);
  const close = () => {
    const key = selectedKey;
    onClose();
    // Focus goes back to the card, or to the filter tile when the card is gone.
    window.requestAnimationFrame(() => {
      const root = rootRef.current;
      const card = key ? root?.querySelector<HTMLElement>(`[data-item="${CSS.escape(key)}"]`) : null;
      (card ?? root?.querySelector<HTMLElement>(`.tb-tile[aria-pressed="true"]`) ?? root?.querySelector<HTMLElement>(".tb-tile"))?.focus();
    });
  };
  // Roster counts are live claims: with the runner link not up they are shown as last known.
  const live = liveness(runnerLink, !statusUnknown).known;
  const activeParts = [notes.building && `${notes.building} building`, notes.review && `${notes.review} review`, notes.working && `${notes.working} lead/buddy`,
    ].filter((x): x is string => !!x).map(part => live ? part : `last known: ${part}`);
  // The headline is the project total of distinct running agents; the second line says how many have a row here.
  const confirmed = notes.agents;
  const partialTag = fs.partial ? "partial" : "not refreshed";
  const count = (bucket: BoardBucket) => bucket === "active" ? liveClaim(runnerLink, confirmed).n : board.totals[bucket];
  const tiles: { bucket: BoardBucket; note: string[]; warn?: string }[] = [
    { bucket: "active", warn: statusUnknown ? (confirmed > 0 ? `Status unknown · last known: ${confirmed}` : "Status unknown") : !fs.waiting && live && notes.noAgent ? `${notes.noAgent} started, no agent running` : undefined,
      note: statusUnknown ? [] : fs.waiting ? ["loading"] : !live ? [liveClaim(runnerLink, 0).note, ...activeParts] : !fs.known.active && !confirmed ? ["unknown"]
        : [...(activeParts.length ? activeParts : ["nothing running"]),
          ...(notes.hiddenAgents ? [`${notes.visibleLanes} in visible lanes · ${notes.hiddenAgents} in hidden lanes`] : []), ...(fs.known.active ? [] : [partialTag])] },
    { bucket: "blocked", note: fs.waiting ? ["loading"] : !live ? ["status unknown"] : !fs.known.blocked && !board.totals.blocked ? ["unknown"]
        : ["blocked agents", ...(notes.moreBlocked ? [`${notes.moreBlocked} without details`] : []), ...(notes.hiddenBlocked ? [`${notes.hiddenBlocked} in hidden lanes`] : []), ...(fs.known.blocked ? [] : [partialTag])] },
    { bucket: "coming", note: fs.waiting ? ["loading"] : !live ? ["status unknown"] : !fs.known.coming && !board.totals.coming ? ["unknown"]
        : board.totals.coming === 0 ? ["none queued yet"] : [...(notes.awaitingOk > 0 ? [`${notes.awaitingOk} need your OK`] : []), ...(fs.known.coming ? [] : [partialTag])] },
  ];
  const dash = (bucket: BoardBucket) => fs.waiting || !live || (!fs.known[bucket] && count(bucket) === 0);
  const allKnown = live && fs.known.active && fs.known.blocked && fs.known.coming;
  const quietWaiting = layout.quiet.reduce((sum, l) => sum + (l.waitingCount ?? 0), 0);
  const noticeProblems = [
    ...(proposalNote
      ? fs.problems.filter(p => !p.startsWith("Some proposals couldn't load."))
      : fs.problems),
    ...(proposalNote ? [proposalNote] : []),
    ...(extraProblems ?? []),
  ];
  return <section className="tb" ref={rootRef} aria-label="Timeline board" data-testid="timeline-board" data-filter={filter ?? undefined}>
    <div className="tb-counts" role="group" aria-label="Filter by status">
      {asOf && <small className="tb-asof">{asOf}</small>}
      {tiles.map(({ bucket, note, warn }) => {
        const noteText = note.join(" · ");
        const label = BUCKET_LABEL[bucket];
        return <button type="button" key={bucket} className="tb-tile" data-bucket={bucket} data-zero={live && !dash(bucket) && count(bucket) === 0 ? true : undefined} data-unknown={!live ? true : undefined} aria-pressed={filter === bucket}
          title={`${dash(bucket) ? "—" : count(bucket)} ${label.toLowerCase()} · ${noteText}${warn ? ` · ${warn}` : ""}. ${filter === bucket ? "Click to show everything." : `Show only ${label}.`}`}
          onClick={() => onFilter(filter === bucket ? null : bucket)}>
          <b>{dash(bucket) ? "—" : count(bucket)}</b><span>{label}</span><i>{note.map((part, k) => <span key={k}><bdi>{part}</bdi>{k < note.length - 1 && " · "}</span>)}</i>
          {warn && <em className="tb-warn" data-testid={statusUnknown && bucket === "active" ? "tb-active-unknown" : "tb-active-noagent"}>{warn}</em>}
        </button>;
      })}
      <span className="tb-spring" />
      {viewToggle}
    </div>
    <div className="tb-subrow">
      <ul className="tb-legend" aria-label="Legend">
        <li data-k="fin">Finished</li><li data-k="run">Building</li><li data-k="rev">Review</li><li data-k="blk">Blocked</li><li data-k="com">Coming</li>
      </ul>
      {!fs.waiting && layout.quiet.length > 0 && <div className="tb-quiet" data-open={effectiveQuietOpen || undefined}>
        {live ? <span>{layout.quiet.length} idle {layout.quiet.length === 1 ? "lane" : "lanes"} hidden{quietWaiting ? ` · ${quietWaiting} on hold` : ""}{!allKnown ? " (part of the board did not load)" : ""} ·</span>
          : <UnknownNote text={`${layout.quiet.length} ${layout.quiet.length === 1 ? "lane" : "lanes"} hidden · status unknown ·`} />}
        <button type="button" aria-expanded={effectiveQuietOpen} aria-controls="tb-quiet-list" onClick={toggleQuiet}>{effectiveQuietOpen ? "hide" : "show"}</button>
      </div>}
    </div>
    {!fs.waiting && effectiveQuietOpen && layout.quiet.length > 0 && <ul className="tb-quiet-list" data-narrow={narrow || undefined} id="tb-quiet-list" aria-label={live ? "Idle lanes" : "Hidden lanes (status unknown)"}>{layout.quiet.map(l => l.waitingCount > 0
      ? <li key={l.laneId} className="tb-quiet-wait" title={l.name}><span>{l.name}</span><WaitingFold lane={l} open={open.has(`${l.laneId}|waiting`)} onToggle={() => toggleSide(l.laneId, "waiting")} compact projectId={projectId} /></li>
      : <li key={l.laneId} title={l.name}>{l.name}</li>)}</ul>}
    {noticeProblems.length > 0 && <div className="tb-notice" role="alert" data-testid="timeline-board-notice" data-last-complete-at={proposalNote && proposalLastCompleteAt !== null ? String(proposalLastCompleteAt) : undefined}>
      <span>{noticeProblems.join(" ")}</span>
      <button type="button" onClick={onRetry}>{retryLabel ?? "Retry"}</button>
    </div>}
    {fs.waiting && noticeProblems.length === 0 && <p className="tb-note" role="status">Loading the board…</p>}
    {filter && <p className="tb-note" role="status">Showing only {BUCKET_LABEL[filter]} · {live ? `${layout.hiddenByFilter} lanes have none.` : "status unknown."}{" "}
      <button type="button" onClick={() => onFilter(null)}>Show everything</button></p>}
    {!fs.waiting && live && fs.known.coming && board.totals.coming === 0 && !filter && <p className="tb-note" role="status" data-testid="timeline-coming-empty">
      Coming is empty: the feed lists no promises, proposals or next-up lane units yet, so only work from the agent roster is shown. It fills in as soon as the server lists them.</p>}
    <div className="tb-body">
    <div className="tb-main">
    {!fs.waiting && <>
      <div className="tb-axis" aria-hidden="true"><span>Active · recently finished</span><span>Blocked · coming next</span></div>
      <div className="tb-lanes">
        <div className="tb-now" aria-hidden="true"><span>NOW</span></div>
        {layout.lanes.map(lane => <Lane key={lane.laneId} live={live} lane={lane} filter={filter} now={now} selectedKey={shownSelection?.item.key ?? null} onSelect={onSelect} projectId={projectId}
          open={new Set([...open].filter(k => k.startsWith(`${lane.laneId}|`)).map(k => k.slice(lane.laneId.length + 1)))} onToggle={side => toggleSide(lane.laneId, side)} />)}
        {!layout.lanes.length && <p className="tb-empty">{filter ? !live ? <UnknownNote text="Status unknown: cannot tell." /> : !fs.known[filter] ? `Cannot tell what is ${BUCKET_LABEL[filter].toLowerCase()}: part of the board did not load.`
          : filter === "coming" ? "Nothing is listed as coming yet. Upcoming work appears once the feed lists promises or next-up lane units." : `Nothing ${BUCKET_LABEL[filter].toLowerCase()} right now.`
          : allKnown ? "Nothing active, blocked or coming in this project right now."
            : !live ? <UnknownNote text="Status unknown: cannot tell what is active, blocked or coming." testId="timeline-board-unknown" />
            : "Cannot tell what is active, blocked or coming: part of the board did not load."}</p>}
      </div>
    </>}
    </div>
    {shownSelection && <aside className="tb-detail" aria-label="Selected item">
      <div><strong title={shownSelection.item.title}>{shownSelection.item.title}</strong>
        <span>{live ? "" : "last known, "}{shownSelection.laneName} · {shownSelection.item.hold ? "On hold" : BUCKET_LABEL[shownSelection.item.bucket]}{shownSelection.item.noConfirmedAgent && live ? " · no agent running" : ""}</span>
        {shownSelection.item.bucket === "blocked" && <p>{live ? "" : "last known, "}{shownSelection.item.fullGoal ? <ClampedGoal text={shownSelection.item.fullGoal} /> : shownSelection.item.reason}{shownSelection.item.waitsOn === "owner" ? " · waits on you" : ""}</p>}
        {shownSelection.item.rawReason && <details><summary>Original error text</summary><p className="tb-raw">{clip(shownSelection.item.rawReason, 1200)}</p></details>}
        {agoText(shownSelection.item.dispatchedAt, now) && <p>Dispatched {agoText(shownSelection.item.dispatchedAt, now)}</p>}
        <small>{projectName}</small></div>
      <div className="tb-detail-actions">
        <button type="button" className="tb-ask" onClick={() => onAsk(shownSelection)}>Ask about this</button>
        {shownSelection.item.agentId && onOpenAgent && <button type="button" onClick={() => onOpenAgent(shownSelection.item.agentId!)}>Open agent</button>}
        {onOpenTry && <button type="button" onClick={onOpenTry}>Open in Try</button>}
      </div>
      <button type="button" className="tb-detail-x" onClick={close} aria-label="Close details" title="Close">×</button>
    </aside>}
    </div>
  </section>;
}
