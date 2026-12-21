// Timeline board screen (idea-3147 T2b, option A: one row per lane around a NOW line). Rendering only: the data comes from
// buildTimelineBoard and the rules from timelineBoardLayout, so a three-column view can replace this file's body alone.
import type { BoardItem, BoardLane, BoardBucket, TimelineBoard } from "./timelineBoardLogic";
import { NO_LANE_ID } from "./timelineBoardLogic";
import { agoText, BUCKET_LABEL, countNotes, layoutBoard, type BoardFilter } from "./timelineBoardLayout";
import "./timelineBoardView.css";

export type BoardFeedState = {
  /** No data yet: loading, or the first load failed. Counts show a dash, never zeros. */
  unavailable: boolean;
  loading: boolean;
  /** Progress or proposals could not refresh. With data present, the last good data stays on screen. */
  progressFailed: boolean;
  proposalsFailed: boolean;
  loadedAt: number | null;
};
export type BoardSelection = { item: BoardItem; laneName: string } | null;

const clip = (text: string, max = 400) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

function ItemBar({ item, lane, now, selected, onSelect }: { item: BoardItem; lane: BoardLane; now: number; selected: boolean; onSelect: () => void }) {
  const review = item.role === "review";
  const ago = agoText(item.dispatchedAt, now);
  let kind: string;
  let tag: string | null = null;
  let note: string | null = null;
  if (item.bucket === "active") {
    kind = item.noConfirmedAgent ? "noagent" : review ? "rev" : "run";
    tag = item.role === "lead" ? "LEAD" : item.role === "buddy" ? "BUDDY" : review ? "REVIEW" : "BUILD";
    note = item.noConfirmedAgent ? "no agent running" : ago ? `dispatched ${ago}` : null;
  } else if (item.bucket === "blocked") {
    kind = review ? "blk rev" : "blk";
    note = item.reasonRecorded ? item.reason ?? null : "No reason recorded";
  } else {
    kind = "com";
    // A lane unit marked "running" in a task file does not prove an agent is working: it stays Coming and says so.
    note = item.awaitingOwnerOk ? "awaiting your OK" : item.source === "laneNext" && item.state === "running" ? "marked running, no agent confirmed" : null;
    tag = item.source === "promise" ? "PROMISE" : item.source === "proposal" ? "PROPOSAL" : null;
  }
  const full = [item.title, tag, note, item.waitsOn === "owner" ? "needs you" : null].filter(Boolean).join(" · ");
  return <button type="button" className="tb-it" data-kind={kind} data-bucket={item.bucket} data-item={item.key} aria-pressed={selected}
    title={clip(`${full} (${lane.name})`)} onClick={onSelect}>
    {item.bucket === "blocked" && <span className="tb-glyph" aria-hidden="true">⛔</span>}
    {tag && <em>{tag}</em>}
    <b>{item.title}</b>
    {note && <small className={item.bucket === "blocked" && !item.reasonRecorded ? "tb-norec" : undefined}>{note}</small>}
    {item.waitsOn === "owner" && <u>needs you</u>}
  </button>;
}

function Lane({ lane, filter, now, selectedKey, onSelect }: {
  lane: BoardLane; filter: BoardFilter; now: number; selectedKey: string | null; onSelect: (item: BoardItem, laneName: string) => void;
}) {
  const show = (bucket: BoardBucket) => !filter || filter === bucket;
  const finished = filter ? [] : lane.recentlyFinished;
  const shownFinished = finished.slice(0, 2);
  const pick = (item: BoardItem) => <ItemBar key={item.key} item={item} lane={lane} now={now} selected={selectedKey === item.key} onSelect={() => onSelect(item, lane.name)} />;
  const needs = lane.blocked.some(i => i.waitsOn === "owner");
  return <div className="tb-lane" data-lane={lane.laneId} data-urgent={needs || undefined} data-has-blocked={lane.blocked.length > 0 || lane.blockedMore > 0 || undefined}>
    <div className="tb-name" title={`${lane.name}${lane.laneId === NO_LANE_ID ? "" : ` · @${lane.laneId}`}`}>
      <b>{lane.name}</b>{lane.laneId !== NO_LANE_ID && <code>@{lane.laneId}</code>}
      {!lane.inRoster && lane.laneId !== NO_LANE_ID && <small>not in roster</small>}
    </div>
    <div className="tb-left">
      {shownFinished.map(f => {
        const ago = agoText(f.finishedAt, now);
        return <span className="tb-it" data-kind="fin" key={f.workId} title={clip(`Finished · ${f.title}${ago ? ` · ${ago}` : ""}`)}>
          <span aria-hidden="true">✓</span><b>{f.title}</b><small>finished{ago ? ` ${ago}` : ""}</small></span>;
      })}
      {finished.length > shownFinished.length && <span className="tb-more">+{finished.length - shownFinished.length} earlier</span>}
      {show("active") && lane.active.map(pick)}
    </div>
    <div className="tb-right">
      {show("blocked") && lane.blocked.map(pick)}
      {show("blocked") && lane.blockedMore > 0 && <span className="tb-more" title="The feed lists only the first blocked items for this lane">+{lane.blockedMore} more blocked</span>}
      {show("coming") && lane.coming.length > 0 && <div className="tb-coming">{lane.coming.map(pick)}</div>}
    </div>
  </div>;
}

export function TimelineBoardView({ board, projectName, now, filter, onFilter, selection, onSelect, quietOpen, onQuietToggle, feed, onRetry, onAsk, onOpenAgent, onClose }: {
  board: TimelineBoard;
  projectName: string;
  now: number;
  filter: BoardFilter;
  onFilter: (next: BoardFilter) => void;
  selection: BoardSelection;
  onSelect: (item: BoardItem, laneName: string) => void;
  quietOpen: boolean;
  onQuietToggle: () => void;
  feed: BoardFeedState;
  onRetry: () => void;
  onAsk: (selection: NonNullable<BoardSelection>) => void;
  onOpenAgent?: (agentId: string) => void;
  onClose: () => void;
}) {
  const layout = layoutBoard(board, filter);
  const notes = countNotes(board);
  const dash = feed.unavailable;
  const tiles: { bucket: BoardBucket; note: string }[] = [
    { bucket: "active", note: dash ? "unknown" : [notes.building && `${notes.building} building`, notes.review && `${notes.review} review`, notes.working && `${notes.working} lead/buddy`,
      notes.noAgent && `${notes.noAgent} no agent running`].filter(Boolean).join(" · ") || "nothing running" },
    { bucket: "blocked", note: dash ? "unknown" : `${notes.needYou} wait on you${notes.moreBlocked ? ` · ${notes.moreBlocked} more not listed` : ""}` },
    { bucket: "coming", note: dash ? "unknown" : board.totals.coming === 0 ? "nothing queued in the feed yet" : `${notes.awaitingOk} awaiting your OK${feed.proposalsFailed ? " · proposals may be missing" : ""}` },
  ];
  const failed = feed.progressFailed || feed.proposalsFailed;
  const asOf = feed.loadedAt ? agoText(new Date(feed.loadedAt).toISOString(), now) : null;
  return <section className="tb" aria-label="Timeline board" data-testid="timeline-board">
    <div className="tb-counts" role="group" aria-label="Filter by status">
      {tiles.map(({ bucket, note }) => <button type="button" key={bucket} className="tb-tile" data-bucket={bucket} aria-pressed={filter === bucket}
        title={filter === bucket ? `Showing only ${BUCKET_LABEL[bucket]}. Click to show everything.` : `Show only ${BUCKET_LABEL[bucket]}`}
        onClick={() => onFilter(filter === bucket ? null : bucket)}>
        <b>{dash ? "—" : board.totals[bucket]}</b><span>{BUCKET_LABEL[bucket]}</span><i>{note}</i>
      </button>)}
      <ul className="tb-legend" aria-label="Legend">
        <li data-k="fin">Finished</li><li data-k="run">Building</li><li data-k="rev">Review</li><li data-k="blk">Blocked</li><li data-k="com">Coming</li>
      </ul>
    </div>
    {failed && <div className="tb-notice" role="alert">
      <span>{feed.progressFailed && "Promise progress could not refresh. "}{feed.proposalsFailed && "Proposals could not refresh. "}
        {dash ? "Nothing is shown because nothing has loaded. This is not an empty project." : `Showing the last good data${asOf ? `, loaded ${asOf}` : ""}.`}</span>
      <button type="button" onClick={onRetry}>Retry</button>
    </div>}
    {!failed && feed.loading && dash && <p className="tb-note" role="status">Loading the board…</p>}
    {filter && <p className="tb-note" role="status">Showing only {BUCKET_LABEL[filter]} · {layout.hiddenByFilter} lanes have none.{" "}
      <button type="button" onClick={() => onFilter(null)}>Show everything</button></p>}
    {!dash && board.totals.coming === 0 && !filter && <p className="tb-note" role="status" data-testid="timeline-coming-empty">
      Coming is empty: the feed lists no promises, proposals or next-up lane units yet, so only work from the agent roster is shown. It fills in as soon as the server lists them.</p>}
    {!dash && <>
      <div className="tb-axis" aria-hidden="true"><span>Finished, newest nearest NOW</span><span>Blocked now, then up next in order</span></div>
      <div className="tb-lanes">
        <div className="tb-now" aria-hidden="true"><span>NOW</span></div>
        {layout.lanes.map(lane => <Lane key={lane.laneId} lane={lane} filter={filter} now={now} selectedKey={selection?.item.key ?? null} onSelect={onSelect} />)}
        {!layout.lanes.length && <p className="tb-empty">{filter ? filter === "coming" ? "Nothing is listed as coming yet. Upcoming work appears once the feed lists promises or next-up lane units." : `Nothing ${BUCKET_LABEL[filter].toLowerCase()} right now.` : "Nothing active, blocked or coming in this project right now."}</p>}
      </div>
      {layout.quiet.length > 0 && <div className="tb-quiet" data-open={quietOpen || undefined}>
        <button type="button" aria-expanded={quietOpen} onClick={onQuietToggle}>
          <b>{layout.quiet.length} quiet {layout.quiet.length === 1 ? "lane" : "lanes"}</b>
          <span>nothing active, blocked or coming</span><i aria-hidden="true">{quietOpen ? "▾" : "▸"}</i>
        </button>
        {quietOpen && <ul>{layout.quiet.map(l => <li key={l.laneId} title={l.name}>{l.name}</li>)}</ul>}
      </div>}
    </>}
    {selection && <aside className="tb-detail" aria-label="Selected item">
      <div><strong title={selection.item.title}>{selection.item.title}</strong>
        <span>{selection.laneName} · {BUCKET_LABEL[selection.item.bucket]}{selection.item.noConfirmedAgent ? " · no agent running" : ""}</span>
        {selection.item.bucket === "blocked" && <p>{selection.item.reason}{selection.item.waitsOn === "owner" ? " · waits on you" : ""}</p>}
        {agoText(selection.item.dispatchedAt, now) && <p>Dispatched {agoText(selection.item.dispatchedAt, now)}</p>}
        <small>{projectName}</small></div>
      <div className="tb-detail-actions">
        <button type="button" className="tb-ask" onClick={() => onAsk(selection)}>Ask about this</button>
        {selection.item.agentId && onOpenAgent && <button type="button" onClick={() => onOpenAgent(selection.item.agentId!)}>Open agent</button>}
        <button type="button" onClick={onClose} aria-label="Close details">Close</button>
      </div>
    </aside>}
  </section>;
}
