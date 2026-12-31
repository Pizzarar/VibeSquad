import { hasWebSearch, WEB_SEARCH_LABEL } from "./councilAsk";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { GuestFace, GuestMarkdown } from "./CouncilGuestCard";
import { providerIcons } from "./profiles";
import { conference, MARK_INTERRUPTED_CONFIRM, ROUND_STATUS_LABELS, consumePendingConferencePitch, imageRefusal, imageSkipText, looksLikeImage, MAX_LINEUP, MAX_ROOM_IMAGES, roomImageUrl, summarizeUsage, type CreatedInboxCard, type Reply, type Room, type RoomDoc, type RoomImage, type RoomEdit, type RoomSummary, type Round, type Seat, type TraySeat } from "./conferenceRoomClient";
import { watchSeats } from "./seatWatch";
import { clearDraft, clearDraftTouched, draftEditGen, getDraft, isDraftTouched, markDraftTouched, setDraft, useDraft } from "./drafts";
import { seedConferenceDraft } from "./conferenceDraftSeed";
import { openDecideAt } from "./decideLink";
import { openOneChat } from "./openOneChat";
import { focusOneChat, prefillOverlordChat } from "./prefillOverlordChat";
import { InPageConfirm } from "./ResetConfirm";
import { useSkin } from "./useSkin";
import { ArchivedRooms, ConferenceStartForm } from "./ConferenceStart";
import { canRetryFinalizer, clipWords, conferenceChatPointer, filterRooms, hasConferenceChatPointer, mergeCreatedInboxCards, modelName, plainLine, plainReplyError, plainRoomError, plainSeatReason, plainTimeoutText, previewSlateCards, readableMarkdown, replyPreview, roomTranscript, roundFinalizerNotice, seatProblems, shouldShowConferenceComposer, slateCardFullText, slatePoints, transcriptFileName, visibleUnavailableSeats, withModelNames } from "./conferenceRoomLogic";
import { openAgent } from "./panes";
import { parkIdeasInInbox } from "./IdeaInbox";
import { StationSubbar, useStationFrameTitle, useStationMockFrame } from "./ShellV2StationFrame";
import { ConferenceChanges, ConferenceViewSwitch, readConferenceViewMode, writeConferenceViewMode, type ConferenceViewMode } from "./ConferenceChanges";
import { useStationProject } from "./stations/project";
import { skyZonesFor } from "./skyZonesLogic";
import "./ConferenceRoom.css";

type Squad = { id: string; name: string };
const errorText = (error: unknown) => plainRoomError(error instanceof Error ? error.message : String(error));
const normSingleLine = (text: string, max: number) => clipWords(text, max);

function slateSummaryLines(slate: string): { title: string; subtitle: string } {
  const lines = slate.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length) return { title: "", subtitle: "" };
  return {
    title: clipWords(plainLine(lines[0]), 80),
    subtitle: clipWords(plainLine(lines[1] ?? "").replace(/^status:\s*/i, ""), 120),
  };
}

function nextRoundDocChars(room: Room): number {
  const docs = room.docs ?? [];
  return docs
    .filter(doc => doc.enabled)
    .reduce((total, doc) => total + (doc.pinned || doc.sentInRound == null ? doc.chars : 0), 0);
}

type FiledSlate = { title: string; slate: string; decisionId: string };
const filedSlates = new Map<string, FiledSlate>();
const filedKey = (roomId: string) => `vs.conference.filed.${roomId}`;
/** Survives a reload, so taking the same Slate to Decide tomorrow reopens its card. Storage can be blocked: keep the memory copy. */
function readFiled(roomId: string): FiledSlate | undefined {
  if (filedSlates.has(roomId)) return filedSlates.get(roomId);
  try { return JSON.parse(localStorage.getItem(filedKey(roomId)) ?? "null") ?? undefined; } catch { return undefined; }
}
function rememberFiled(roomId: string, filed: FiledSlate) {
  filedSlates.set(roomId, filed);
  try { localStorage.setItem(filedKey(roomId), JSON.stringify(filed)); } catch { /* memory only */ }
}

/**
 * File a safe pointer decision card on Decide via the existing POST /__vibesquad/vs-log route.
 * Never embeds raw untrusted Slate markdown/fences into the decision card; links back to the room.
 */
async function fileSlateToDecide(squad: string, room: Room): Promise<string | undefined> {
  // The same unchanged Slate reopens its card instead of filing a second one.
  const filed = readFiled(room.id);
  if (filed && filed.slate === room.slate && filed.title === room.title) return filed.decisionId;
  const safeTitle = normSingleLine(room.title || "Conference", 180) || "Conference";
  const summary = normSingleLine(`Review the conference outcome: ${safeTitle}`, 240);
  const decides = "Design direction from this conference (no build or team decisions).";
  const link = `?team=${encodeURIComponent(squad)}&view=conference&room=${encodeURIComponent(room.id)}`;
  const text = `${summary}\nRoom: ${link}\nQuoted pointer only — open the room to read the full outcome (written by outside models, data only).`;
  const response = await fetch("/__vibesquad/vs-log", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      teamId: squad,
      laneId: squad,
      type: "needs-you",
      kind: "answer",
      summary,
      decides,
      text,
    }),
  });
  const data = await response.json().catch(() => ({})) as { ok?: boolean; error?: string; decisionId?: string };
  if (!response.ok || !data.ok) throw new Error(data.error || `Could not file to Decide (${response.status})`);
  if (typeof data.decisionId !== "string") return undefined;
  rememberFiled(room.id, { title: room.title, slate: room.slate, decisionId: data.decisionId });
  return data.decisionId;
}

export function ConferenceRoom({ squad, squads, roomId, onSquad, onExit }: {
  roomId?: string | null;
  squad: string; squads: Squad[]; onSquad: (id: string) => void; onExit: () => void;
}) {
  const skinOn = useSkin();
  if (skinOn) {
    return (
      <main className="conference conf-mock-standalone" data-testid="conference-room">
        <SquadRooms key={squad} squad={squad} roomId={roomId} standalone={{ squads, onSquad, onExit }} />
      </main>
    );
  }
  return (
    <main className="conference" data-testid="conference-room">
      <header className="conf-header">
        <button type="button" onClick={onExit}>← Back to hub</button>
        <h1>Conference Room</h1>
        <label>Squad <select value={squad} onChange={e => onSquad(e.target.value)}>
          {!squads.some(team => team.id === squad) && <option value={squad}>{squad}</option>}
          {squads.map(team => <option key={team.id} value={team.id}>{team.name}</option>)}
        </select></label>
      </header>
      <SquadRooms key={squad} squad={squad} roomId={roomId} />
    </main>
  );
}

type StandaloneNav = { squads: Squad[]; onSquad: (id: string) => void; onExit: () => void };

function MockRampHeader({ title }: { title: string }) {
  return (
    <header className="mock-ramp conf-mock-ramp">
      <span className="mock-px conf-mock-ramp-title">{title}</span>
      <span className="mock-win-btns" aria-hidden="true">
        <i className="mock-win-btn-min" />
        <i className="mock-win-btn-max" />
        <i className="mock-win-btn-close" />
      </span>
    </header>
  );
}

function StandaloneBar({ standalone, squad }: { standalone: StandaloneNav; squad: string }) {
  return (
    <>
      <button type="button" className="mock-t" onClick={standalone.onExit}>← Back to hub</button>
      <label className="conf-mock-squad-label">
        <span className="shell-v2-sr-only">Squad</span>
        <select value={squad} onChange={e => standalone.onSquad(e.target.value)}>
          {!standalone.squads.some(team => team.id === squad) && <option value={squad}>{squad}</option>}
          {standalone.squads.map(team => <option key={team.id} value={team.id}>{team.name}</option>)}
        </select>
      </label>
    </>
  );
}

type RoomRow = { id: string; title: string; slate?: string; archived?: boolean; lineup?: Seat[]; status?: Round["status"] };

export function SquadRooms({ squad, roomId, standalone }: { squad: string; roomId?: string | null; standalone?: StandaloneNav }) {
  const skinOn = useSkin();
  const inMockFrame = useStationMockFrame();
  const [rooms, setRooms] = useState<RoomRow[] | null>(null);
  const [allRooms, setAllRooms] = useState<RoomSummary[] | null>(null);
  const [roomSearch, setRoomSearch] = useState("");
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState("");
  const [title, setTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [newRoomOpen, setNewRoomOpen] = useState(false);
  const [error, setError] = useState("");
  const activeTitle = rooms?.find(item => item.id === selected)?.title ?? "";
  useStationFrameTitle(inMockFrame ? (newRoomOpen ? "Conference: new" : activeTitle ? `Conference: ${activeTitle}` : "Conference") : null);
  useEffect(() => {
    const abort = new AbortController();
    setError("");
    setAllRooms(null);
    conference.list(squad, abort.signal).then(({ rooms }) => {
      setRooms(rooms);
      setSelected(rooms.find(room => room.id === roomId)?.id ?? rooms[0]?.id ?? "");
    }).catch(error => { if (!abort.signal.aborted) setError(errorText(error)); });
    return () => abort.abort();
  }, [squad, roomId, reload]);

  useEffect(() => {
    if (skinOn || !roomSearch.trim() || allRooms !== null) return;
    const abort = new AbortController();
    conference.list(squad, abort.signal, true)
      .then(({ rooms }) => setAllRooms(rooms))
      .catch(() => { /* active rooms remain searchable */ });
    return () => abort.abort();
  }, [skinOn, roomSearch, allRooms, squad]);

  async function create() {
    setCreating(true);
    setError("");
    try {
      const { room } = await conference.create({ squad, title: title.trim() || "Conference", lineup: [] });
      setRooms(old => [...(old ?? []), room]);
      setSelected(room.id);
      setTitle("");
      setNewRoomOpen(false);
    } catch (error) { setError(errorText(error)); }
    finally { setCreating(false); }
  }

  function update(room: Room) {
    setAllRooms(null);
    if (room.archived) {
      const remaining = rooms?.filter(item => item.id !== room.id) ?? [];
      setRooms(remaining);
      setSelected(current => current === room.id ? remaining[0]?.id ?? "" : current);
    } else {
      setRooms(old => {
        if (!old) return [room];
        return old.some(item => item.id === room.id)
          ? old.map(item => item.id === room.id ? { ...item, title: room.title, slate: room.slate, archived: false } : item)
          : [...old, room];
      });
    }
  }

  function opened(room: Room, problem = "") {
    setRooms(old => [...(old ?? []).filter(item => item.id !== room.id), room]);
    setSelected(room.id);
    setNewRoomOpen(false);
    setError(problem);
  }

  if (skinOn) {
    const roomControls = {
      rooms,
      selected,
      onSelect: (id: string) => { setError(""); setSelected(id); },
      onOpened: opened,
      newRoomOpen,
      onToggleNewRoom: (open: boolean) => { setError(""); setNewRoomOpen(open); },
      roomError: error,
      standalone,
    };
    if (selected && !newRoomOpen) {
      return <RoomWorkspace key={selected} id={selected} squad={squad} onEdit={update} mockNav={roomControls} />;
    }
    const subbarItems = (
      <>
        {standalone && <StandaloneBar standalone={standalone} squad={squad} />}
        <span className="conf-mock-subbar-desc">The models answer in turn, then one of them writes the outcome</span>
      </>
    );
    return (
      <section className={inMockFrame ? "conf-mock-win" : "mock-win conf-mock-win"} data-testid="conference-mock-shell">
        {!inMockFrame && <MockRampHeader title={activeTitle ? `Conference: ${activeTitle}` : "Conference"} />}
        {inMockFrame
          ? <StationSubbar ownActions>{subbarItems}</StationSubbar>
          : <div className="conf-mock-subbar">{subbarItems}</div>}
        <div className="conf-mock-empty-wrap">
          {rooms ? (
            <div className="conf-start-wrap">
              {error && <p className="conf-warning" role="alert">{error}</p>}
              <ConferenceStartForm key={squad} squad={squad} lastLineup={rooms.at(-1)?.lineup ?? []} onCreated={opened}
                onCancel={selected ? () => setNewRoomOpen(false) : undefined} />
              <ArchivedRooms squad={squad} onRestored={room => opened(room)} />
            </div>
          ) : error ? (
            <p className="conf-warning" role="alert">Could not load the rooms: {error}{" "}
              <button type="button" className="mock-t" onClick={() => setReload(n => n + 1)}>Try again</button></p>
          ) : (
            <p className="conf-empty" role="status">Loading rooms…</p>
          )}
        </div>
      </section>
    );
  }

  const classicListSource: RoomRow[] = roomSearch.trim() ? (allRooms ?? rooms ?? []) : (rooms ?? []);
  const classicVisibleRooms = filterRooms(classicListSource, roomSearch);

  return (
    <>
      <nav className="conf-rooms" aria-label="Squad rooms">
        <input type="search" className="conf-room-search" data-testid="conf-room-search" aria-label="Search rooms"
          placeholder="Search rooms (incl. archived)…" value={roomSearch} onChange={e => setRoomSearch(e.target.value)} />
        <label>Room <select value={selected} disabled={!classicVisibleRooms.length} onChange={e => setSelected(e.target.value)}>
          {!classicVisibleRooms.length && <option value="">{rooms ? (roomSearch.trim() ? "No rooms match" : "No rooms") : "Loading rooms…"}</option>}
          {classicVisibleRooms.map(room => (
            <option key={room.id} value={room.id}>{room.title}{room.archived ? " (archived)" : ""}</option>
          ))}
        </select></label>
        <form onSubmit={e => { e.preventDefault(); void create(); }}>
          <input aria-label="New room name" placeholder="New room name" value={title} maxLength={200} onChange={e => setTitle(e.target.value)} />
          <button disabled={!rooms || creating}>Create room</button>
        </form>
      </nav>
      {error && <p className="conf-warning" role="alert">{error}</p>}
      {selected ? <RoomWorkspace key={selected} id={selected} squad={squad} onEdit={update} /> : rooms && <p className="conf-empty">Create a room to assemble your lineup.</p>}
    </>
  );
}

function SearchBadge({ toolsAllowed }: { toolsAllowed?: string[] }) {
  return hasWebSearch(toolsAllowed) ? <span className="conf-search-badge">{WEB_SEARCH_LABEL}</span> : null;
}

const ordinal = (n: number) => `${n}${["st", "nd", "rd"][n - 1] ?? "th"}`;

const replyLabels = { ok: "Answered", timeout: "Timed out", error: "Failed" };
const noAnswer = (reply: Reply) => {
  const why = reply.status === "timeout" ? plainTimeoutText(reply)
    : reply.quotaExhausted ? "usage limit reached"
    : plainReplyError(reply.error, reply.quotaExhausted);
  return `No answer${why ? `: ${why}` : ""}`;
};
const trayDrag = "application/x-vs-conference-seat";
const lineupDrag = "application/x-vs-conference-lineup";

function UsageLine({ label, rounds }: { label: string; rounds: Round[] }) {
  const { tokens, cost, priced, replies } = summarizeUsage(rounds);
  const amount = cost.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });
  const costLabel = priced ? `${amount}${priced < replies ? " (partial)" : ""}` : replies ? "cost unavailable" : amount;
  return <span><strong>{label}</strong> {tokens.toLocaleString()} tokens · {costLabel}</span>;
}

const sentenceSegmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });

/** The round's images this seat did not get, or null when it got them (or the round had none). */
function skippedImages(reply: Reply) {
  const images = reply.images;
  return images && "skipped" in images && images.skipped > 0 ? images : null;
}

function ReplySummary({ reply, mock }: { reply: Reply; mock?: boolean }) {
  const answer = (reply.status === "ok" ? reply.text : reply.error)?.trim();
  const preview = answer && sentenceSegmenter.segment(answer).containing(0)?.segment.trim();
  if (mock) {
    return (
      <>
        <GuestFace family={reply.seat.family} size={32} />
        <span className="mock-px conf-mock-reply-name" title={reply.seat.label}>{modelName(reply.seat)}</span>
        <span className="conf-preview conf-seat-excerpt conf-mock-reply-excerpt" data-failed={reply.status !== "ok" || undefined}>
          {reply.status === "ok" ? replyPreview(reply.text) || replyLabels.ok : noAnswer(reply)}</span>
        {reply.status === "ok" && hasWebSearch(reply.toolsAllowed ?? reply.seat.toolsAllowed) && <span className="conf-mock-web-note">web search</span>}
        {skippedImages(reply) &&
          <span className="conf-img-badge" data-testid="conf-images-not-sent" title={`Images not sent: ${imageSkipText(skippedImages(reply)!.reason)}.`}>🖼 not sent</span>}
      </>
    );
  }
  return (
    <>
      <GuestFace family={reply.seat.family} size={20} />
      <strong className="conf-preview">{reply.seat.label}</strong>
      <SearchBadge toolsAllowed={reply.toolsAllowed ?? reply.seat.toolsAllowed} />
      {skippedImages(reply) &&
        <span className="conf-img-badge" data-testid="conf-images-not-sent" title={`Images not sent: ${imageSkipText(skippedImages(reply)!.reason)}.`}>🖼 not sent</span>}
      <span className="conf-preview conf-seat-excerpt">{preview || replyLabels[reply.status]}</span>
    </>
  );
}

function ReplyCard({ reply, open, onToggle, mock, roundNumber }: { reply: Reply; open: boolean; onToggle: () => void; mock?: boolean; roundNumber?: number }) {
  const id = useId();
  const header = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (!open || !header.current) return;
    const screen = header.current.closest<HTMLElement>(mock ? ".conf-mock-relay" : ".conference");
    const slate = screen?.querySelector(".conf-slate");
    if (!screen || !slate) return;
    // Closing a preceding answer can move this header under the pinned Slate.
    const top = slate.getBoundingClientRect().bottom + 4;
    const headerTop = header.current.getBoundingClientRect().top;
    if (headerTop < top) screen.scrollTop += headerTop - top;
  }, [open, mock]);

  if (mock) {
    return (
      <article className="conf-reply conf-mock-reply" data-testid="conf-reply" data-model={reply.seat.model}>
        <button type="button" className="conf-reply-head mock-row conf-mock-reply-row" ref={header} aria-expanded={open} aria-controls={id} onClick={onToggle} data-relay-card data-tag={`${modelName(reply.seat)}, round ${roundNumber} reply`} data-quote={reply.status === "ok" ? reply.text.slice(0, 1200) : undefined}>
          <ReplySummary reply={reply} mock />
          <span className="conf-mock-reply-act">{open ? "Hide ▾" : "Read ▸"}</span>
        </button>
        <div id={id} className="conf-answer conf-mock-answer" hidden={!open}>
          {open && skippedImages(reply) && <p className="conf-img-note" data-testid="conf-images-not-sent-reason">
            <strong>Images not sent</strong> · {imageSkipText(skippedImages(reply)!.reason)}.</p>}
          {open && (reply.status === "ok" ? <GuestMarkdown text={readableMarkdown(reply.text)} /> : <p>{reply.status === "timeout" ? plainTimeoutText(reply) : reply.quotaExhausted ? "usage limit reached" : (reply.error || replyLabels[reply.status])}</p>)}
        </div>
      </article>
    );
  }

  return (
    <article className="conf-reply" data-testid="conf-reply" data-model={reply.seat.model}>
      <button type="button" className="conf-reply-head" ref={header} aria-expanded={open} aria-controls={id} onClick={onToggle} data-relay-card>
        <span aria-hidden="true">{open ? "▾" : "▸"}</span>
        <ReplySummary reply={reply} />
      </button>
      <div id={id} className="conf-answer" hidden={!open}>
        {open && skippedImages(reply) && <p className="conf-img-note" data-testid="conf-images-not-sent-reason">
          <strong>Images not sent</strong> · {imageSkipText(skippedImages(reply)!.reason)}.</p>}
        {open && (reply.status === "ok" ? <GuestMarkdown text={reply.text} /> : <p>{reply.status === "timeout" ? plainTimeoutText(reply) : reply.quotaExhausted ? "usage limit reached" : (reply.error || replyLabels[reply.status])}</p>)}
      </div>
    </article>
  );
}

function ImageStrip({ roomId, images, testId, onRemove, removeDisabled }: {
  roomId: string; images: RoomImage[]; testId: string; onRemove?: (image: RoomImage) => void; removeDisabled?: boolean;
}) {
  return (
    <ul className="conf-thumbs" aria-label="Attached images">
      {images.map(image => (
        <li key={image.id} data-testid={testId}>
          <a href={roomImageUrl(roomId, image.id)} target="_blank" rel="noreferrer" title={image.name}>
            <img src={roomImageUrl(roomId, image.id)} alt={image.name} loading="lazy" />
          </a>
          {onRemove && <button type="button" className="conf-thumb-x" aria-label={`Remove ${image.name}`} disabled={removeDisabled} onClick={() => onRemove(image)}>×</button>}
        </li>
      ))}
    </ul>
  );
}

function Thinking({ startedAt }: { startedAt: string }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - Date.parse(startedAt)) / 1000));
  return <span className="conf-thinking">thinking
    {Number.isFinite(seconds) && <span role="timer"> · {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}</span>}
  </span>;
}

const boldParts = (text: string) => text.split(/(\*\*[^*\n]+\*\*)/g).map((part, i) =>
  /^\*\*[^*\n]+\*\*$/.test(part) ? <strong key={i}>{part.slice(2, -2)}</strong> : part);

/** The owner's pitch as typed: "1." lines become a numbered list, **bold** is bold, everything else stays literal text. */
function OwnerPitchText({ text }: { text: string }) {
  const blocks: ({ items: { value: number; text: string }[] } | { lines: string[] })[] = [];
  for (const line of text.split(/\r?\n/)) {
    const item = /^\s{0,3}(\d{1,4})[.)]\s+(\S.*)$/.exec(line);
    const last = blocks.at(-1);
    if (item) {
      const entry = { value: Number(item[1]), text: item[2] };
      if (last && "items" in last) last.items.push(entry);
      else blocks.push({ items: [entry] });
    } else if (last && "lines" in last) last.lines.push(line);
    else blocks.push({ lines: [line] });
  }
  return (
    <div className="conf-mock-owner-text">
      {blocks.map((block, i) => {
        if ("items" in block) return <ol key={i}>{block.items.map((item, j) => <li key={j} value={item.value}>{boldParts(item.text)}</li>)}</ol>;
        const body = block.lines.join("\n").replace(/^(?:[ \t]*\n)+|\s+$/g, "");
        return body.trim() ? <p key={i}>{boldParts(body)}</p> : null;
      })}
    </div>
  );
}

function RoundCard({ roomId, round, number, current, thinking, openSeat, onSeat, mock, orphaned }: {
  roomId: string; round: Round; number: number; current: boolean; thinking?: Seat;
  openSeat?: number; onSeat: (seatIndex: number | undefined) => void; mock?: boolean;
  /** Still marked running, but the server that ran it is gone. */
  orphaned?: boolean;
}) {
  const id = useId();
  const [override, setOverride] = useState<{ current: boolean; open: boolean }>();
  const relaying = round.status === "running";
  const unanswered = round.replies.filter(reply => reply.status !== "ok").length;
  const open = relaying || (override?.current === current ? override.open : current);
  const notice = roundFinalizerNotice(round, orphaned);
  const finalizerNotice = open && notice && <p role="status" className="conf-warning" data-testid="conf-finalizer-notice">{notice}</p>;

  function toggleRound() {
    if (relaying) return;
    if (open && openSeat !== undefined) onSeat(undefined);
    setOverride({ current, open: !open });
  }

  if (mock) {
    return (
      <section className="conf-mock-round" aria-label={`Round ${number}`} data-testid="conf-round">
        <button type="button" className="conf-round-head conf-mock-round-head" data-tag={`Round ${number}`} aria-expanded={open} aria-controls={id}
          aria-disabled={relaying || undefined} onClick={toggleRound}>
          <span className="mock-px conf-mock-round-title">Round {number}</span>
          <span className="mock-rule" aria-hidden="true" />
          <span className="conf-round-status conf-mock-round-status" data-status={orphaned ? "interrupted" : round.status}>{orphaned ? "Cut off by a restart" : ROUND_STATUS_LABELS[round.status]}{round.status === "done" && unanswered > 0 ? `, ${unanswered} gave no answer` : ""}</span>
        </button>
        <div id={id} className="conf-mock-round-body">
          {open && (
            <article className="conf-mock-owner-pitch">
              <p className="conf-mock-owner-label"><span className="mock-px">Owner</span></p>
              <OwnerPitchText text={round.owner} />
              {!!round.images?.length && <ImageStrip roomId={roomId} images={round.images} testId="conf-round-image" />}
            </article>
          )}
          {finalizerNotice}
          <div className="conf-mock-replies">
            {round.replies.map(reply => open ? (
              <ReplyCard key={reply.seatIndex} reply={reply} open={openSeat === reply.seatIndex} mock roundNumber={number}
                onToggle={() => onSeat(openSeat === reply.seatIndex ? undefined : reply.seatIndex)} />
            ) : (
              <div className="conf-reply-preview conf-mock-reply-row" key={reply.seatIndex} data-testid="conf-closed-reply"
                // A shortcut into an earlier round; the round's own button does the same from the keyboard.
                onClick={() => { toggleRound(); onSeat(reply.seatIndex); }}><ReplySummary reply={reply} mock /></div>
            ))}
            {thinking && (
              <article className="conf-reply-preview conf-active-seat conf-mock-reply-row" data-relay-card role="status">
                <GuestFace family={thinking.family} size={32} />
                <span className="mock-px conf-mock-reply-name">{modelName(thinking)}</span>
                <Thinking key={round.replies.length} startedAt={round.seatStartedAt || round.ts} />
              </article>
            )}
          </div>
        </div>
      </section>
    );
  }

  return (
    <section aria-label={`Round ${number}`} data-testid="conf-round">
      <h3>
        <button type="button" className="conf-round-head" aria-expanded={open} aria-controls={id}
          aria-disabled={relaying || undefined} onClick={toggleRound}>
          <span aria-hidden="true">{open ? "▾" : "▸"}</span>
          <strong>Round {number}</strong>
          {!open && <span className="conf-preview">· Owner: {round.owner}</span>}
          <span className="conf-round-status" data-status={round.status}>{ROUND_STATUS_LABELS[round.status]}</span>
        </button>
      </h3>
      <div id={id}>
        {open && <article className="conf-pitch"><strong>Owner</strong><p>{round.owner}</p>
          {!!round.images?.length && <ImageStrip roomId={roomId} images={round.images} testId="conf-round-image" />}
        </article>}
        {finalizerNotice}
        {round.replies.map(reply => open ? (
          <ReplyCard key={reply.seatIndex} reply={reply} open={openSeat === reply.seatIndex}
            onToggle={() => onSeat(openSeat === reply.seatIndex ? undefined : reply.seatIndex)} />
        ) : (
          <div className="conf-reply-preview" key={reply.seatIndex}><ReplySummary reply={reply} /></div>
        ))}
        {thinking && <article className="conf-reply-preview conf-active-seat" data-relay-card role="status">
          <GuestFace family={thinking.family} size={20} />
          <strong className="conf-preview">{thinking.label}</strong>
          <Thinking key={round.replies.length} startedAt={round.seatStartedAt || round.ts} />
        </article>}
      </div>
    </section>
  );
}

const MAX_DOC_CHARS = 200_000;
const MAX_ROOM_DOC_CHARS = 400_000;
const DOC_WARNING_CHARS = 50_000;
const formatTokens = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const docTokens = (chars: number) => formatTokens.format(Math.round(chars / 4)).toLowerCase();

async function readContextFile(file: File) {
  const binary = () => new Error("Choose a UTF-8 text file (.md or .txt). Binary files are refused.");
  if (file.type && !file.type.startsWith("text/")) throw binary();
  // A UTF-8 file within the character limit uses at most three bytes per UTF-16 code unit.
  if (file.size > MAX_DOC_CHARS * 3 + 3) throw new Error("Docs can hold up to 200,000 characters each.");
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes.includes(0)) throw binary();
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw binary();
  }
}

const CONTEXT_NARROW_QUERY = "(max-width: 680px)";
const CONTEXT_VIEWPORT_MARGIN = 12;
const CONTEXT_ANCHOR_GAP = 6;
const CONTEXT_DESKTOP_MAX_WIDTH = 460;
const CONTEXT_DESKTOP_MIN_WIDTH = 280;
const CONTEXT_DESKTOP_MAX_HEIGHT = 560;

const FOCUSABLE_SELECTOR = [
  "a[href]",
  "area[href]",
  "button:not([disabled])",
  "input:not([disabled]):not([type='hidden'])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
  "[contenteditable='true']",
].join(",");

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)].filter(el => {
    if (el.getAttribute("aria-hidden") === "true" || el.closest("[hidden], [inert]")) return false;
    if (el.tabIndex < 0) return false;
    const style = window.getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none") return false;
    return el.getClientRects().length > 0;
  });
}

type ContextPopoverRect = { top: number; left: number; width: number; maxHeight: number };

function computeContextPopoverRect(anchorRect: DOMRect | null, vw: number, vh: number): ContextPopoverRect {
  const width = Math.min(CONTEXT_DESKTOP_MAX_WIDTH, Math.max(CONTEXT_DESKTOP_MIN_WIDTH, vw - CONTEXT_VIEWPORT_MARGIN * 2));
  const maxAvailable = Math.max(0, vh - CONTEXT_VIEWPORT_MARGIN * 2);
  const validAnchor = anchorRect && (anchorRect.width > 0 || anchorRect.height > 0) ? anchorRect : null;
  if (!validAnchor) {
    const top = CONTEXT_VIEWPORT_MARGIN;
    const maxHeight = Math.max(0, Math.min(CONTEXT_DESKTOP_MAX_HEIGHT, vh - top - CONTEXT_VIEWPORT_MARGIN));
    return {
      top,
      left: Math.max(CONTEXT_VIEWPORT_MARGIN, vw - width - CONTEXT_VIEWPORT_MARGIN),
      width,
      maxHeight,
    };
  }
  const left = Math.max(CONTEXT_VIEWPORT_MARGIN, Math.min(validAnchor.left, vw - width - CONTEXT_VIEWPORT_MARGIN));
  const spaceBelow = vh - validAnchor.bottom - CONTEXT_ANCHOR_GAP - CONTEXT_VIEWPORT_MARGIN;
  const spaceAbove = validAnchor.top - CONTEXT_ANCHOR_GAP - CONTEXT_VIEWPORT_MARGIN;
  if (spaceBelow >= 220 || spaceBelow >= spaceAbove) {
    const top = Math.max(CONTEXT_VIEWPORT_MARGIN, Math.min(validAnchor.bottom + CONTEXT_ANCHOR_GAP, vh - CONTEXT_VIEWPORT_MARGIN));
    const maxHeight = Math.max(0, Math.min(CONTEXT_DESKTOP_MAX_HEIGHT, vh - top - CONTEXT_VIEWPORT_MARGIN));
    return { top, left, width, maxHeight };
  }
  const maxHeight = Math.max(0, Math.min(CONTEXT_DESKTOP_MAX_HEIGHT, Math.min(spaceAbove, maxAvailable)));
  const top = Math.max(CONTEXT_VIEWPORT_MARGIN, Math.min(validAnchor.top - CONTEXT_ANCHOR_GAP - maxHeight, vh - CONTEXT_VIEWPORT_MARGIN - maxHeight));
  return { top, left, width, maxHeight };
}

function ContextShelf({ room, locked, mutate, forceOpen, embedded }: {
  room: Room; locked: boolean;
  mutate: (action: () => Promise<{ room: Room }>) => Promise<boolean>;
  forceOpen?: boolean;
  embedded?: boolean;
}) {
  const { id, docs = [], lineup } = room;
  const [openState, setOpen] = useState(forceOpen ?? (docs.length > 0 && !room.rounds.length));
  const open = embedded ? true : openState;
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [rename, setRename] = useState<Pick<RoomDoc, "id" | "name"> | null>(null);
  const [error, setError] = useState("");
  const shelfId = useId();
  const providers = [...new Set(lineup.map(seat => providerIcons(seat.provider).name))];
  const enabled = docs.filter(doc => doc.enabled);
  const totalChars = docs.reduce((total, doc) => total + doc.chars, 0);
  const enabledChars = enabled.reduce((total, doc) => total + doc.chars, 0);
  const nextChars = enabled.reduce((total, doc) => total + (doc.pinned || doc.sentInRound == null ? doc.chars : 0), 0);
  const pinnedChars = enabled.reduce((total, doc) => total + (doc.pinned ? doc.chars : 0), 0);

  async function change(action: () => Promise<{ room: Room }>) {
    setError("");
    try {
      return await mutate(action);
    } catch (error) {
      setError(errorText(error));
      return false;
    }
  }

  function add(docName: string, docText: string) {
    if (docText.length > MAX_DOC_CHARS) throw new Error("Docs can hold up to 200,000 characters each.");
    if (totalChars + docText.length > MAX_ROOM_DOC_CHARS) throw new Error("Room docs can hold up to 400,000 characters total.");
    return conference.addDoc(id, { name: docName, text: docText });
  }

  async function paste() {
    if (await change(() => add(name, text))) {
      setName("");
      setText("");
    }
  }

  function addFile(files: FileList) {
    if (locked || !files.length) return;
    const file = files[0];
    if (files.length > 1) {
      setError("Add one text file at a time.");
      return;
    }
    void change(async () => add(file.name, await readContextFile(file)));
  }

  return (
    <section className="conf-panel conf-context" aria-label="Context" onDragOver={e => {
      if (e.dataTransfer.types.includes("Files")) {
        e.preventDefault();
        e.dataTransfer.dropEffect = locked ? "none" : "copy";
      }
    }} onDrop={e => {
      if (!e.dataTransfer.types.includes("Files")) return;
      e.preventDefault();
      setOpen(true);
      addFile(e.dataTransfer.files);
    }}>
      {!embedded && (
        <button type="button" className="conf-slate-toggle" aria-expanded={open} aria-controls={shelfId} onClick={() => setOpen(!open)}>
          <span aria-hidden="true">{open ? "▾" : "▸"}</span>
          Context <span className="conf-context-meta">({docs.length})</span>
        </button>
      )}
      <p className="conf-context-meta" data-testid="conf-doc-cost">
        Next round: ≈ {docTokens(nextChars)} × {lineup.length} {lineup.length === 1 ? "model" : "models"} ≈ {docTokens(nextChars * lineup.length)} tokens
        {" · later rounds: "}{pinnedChars ? <>≈ {docTokens(pinnedChars * lineup.length)} tokens/round (pinned)</> : "0 (folded into the outcome)"}
      </p>
      {enabledChars > DOC_WARNING_CHARS && <p className="conf-warning">Enabled docs exceed 50,000 characters.</p>}
      <div id={shelfId} hidden={!open}>
        <p className="conf-context-meta">Docs are sent to every model's provider ({providers.join(", ") || "your lineup"}). Don't paste secrets.</p>
        {docs.length > 0 && <ul className="conf-docs">
          {docs.map(doc => (
            <li key={doc.id} aria-label={doc.name}>
              <div className="conf-doc-info">
                <strong>{doc.name}</strong>
                <span className="conf-context-meta">
                  {(!doc.enabled ? "Off" : doc.pinned ? "Every round" : doc.sentInRound == null ? "Next round" : "In the outcome")}
                  {" · ≈ "}{docTokens(doc.chars)} tokens
                </span>
              </div>
              {rename?.id === doc.id ? <form className="conf-doc-actions" onSubmit={async e => {
                e.preventDefault();
                if (await change(() => conference.updateDoc(id, doc.id, { name: rename.name }))) setRename(null);
              }}>
                <input aria-label="New document name" value={rename.name} maxLength={200} disabled={locked}
                  onChange={e => setRename({ id: doc.id, name: e.target.value })} />
                <button disabled={locked || !rename.name.trim()}>Save name</button>
                <button type="button" disabled={locked} onClick={() => setRename(null)}>Cancel</button>
              </form> : <div className="conf-doc-actions">
                <button type="button" disabled={locked} onClick={() => setRename({ id: doc.id, name: doc.name })}>Rename</button>
                <button type="button" disabled={locked} aria-pressed={doc.enabled}
                  onClick={() => void change(() => conference.updateDoc(id, doc.id, { enabled: !doc.enabled }))}>Enabled</button>
                <button type="button" disabled={locked} aria-pressed={doc.pinned}
                  onClick={() => void change(() => conference.updateDoc(id, doc.id, { pinned: !doc.pinned }))}>Send every round</button>
                <button type="button" disabled={locked} onClick={() => void change(() => conference.removeDoc(id, doc.id))}>Remove</button>
              </div>}
            </li>
          ))}
        </ul>}
        <form className="conf-doc-form" onSubmit={e => { e.preventDefault(); void paste(); }}>
          <label>Document name<input value={name} maxLength={200} disabled={locked} onChange={e => setName(e.target.value)} /></label>
          <label>Document text<textarea rows={3} value={text} disabled={locked} onChange={e => setText(e.target.value)} /></label>
          <div className="conf-doc-actions">
            <button disabled={locked || !name.trim() || !text.trim()}>Add doc</button>
            <label className="conf-doc-picker">Drop a text file or choose one
              <input type="file" accept=".md,.txt,text/*" disabled={locked} onChange={e => {
                if (e.currentTarget.files) addFile(e.currentTarget.files);
                e.currentTarget.value = "";
              }} />
            </label>
          </div>
        </form>
        {error && <p className="conf-warning" role="alert">{error}</p>}
      </div>
    </section>
  );
}

const ROUND_IMAGE_BLOCK = "Wait for the round to finish before changing images.";

export const conferenceDraftKey = (roomId: string) => `conference:${roomId}:draft`;

/**
 * The Pitch form. Draft text lives in drafts.ts (keyed per room) and attached images are owned by the caller,
 * so unmounting this (a future Conference/Overlord switcher) loses neither. Styled by .conf-composer alone:
 * it needs no .conference ancestor.
 */
export function ConferencePitchComposer({ roomId, lineup, seats, pending, locked, imgBusy, imageError, pitchError, imageBlock, onImageError, onSaveDraft, onPitch, onAddImages, onRemoveImage, mock, cannotStart = "" }: {
  roomId: string; lineup: Seat[]; seats: TraySeat[]; pending: RoomImage[]; locked: boolean; imgBusy: boolean;
  imageError: string; pitchError: string; imageBlock: () => string;
  onImageError: (text: string) => void; onSaveDraft: (text: string) => void; onPitch: (text: string) => void;
  onAddImages: (files: File[]) => void; onRemoveImage: (image: RoomImage) => void; mock?: boolean;
  /** Why this lineup cannot run now (a seat is unavailable), or "". */
  cannotStart?: string;
}) {
  const [message, setMessage] = useDraft(conferenceDraftKey(roomId));
  const [dragOver, setDragOver] = useState(false);
  const imagePicker = useRef<HTMLInputElement>(null);
  const pitchBox = useRef<HTMLTextAreaElement>(null);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latestMessage = useRef(message);
  latestMessage.current = message;
  const pitchErrorId = useId();
  useEffect(() => { if (locked) clearTimeout(draftTimer.current); }, [locked]);
  // Unmount flushes the server-side draft the debounce hadn't sent yet.
  useEffect(() => () => {
    if (draftTimer.current !== undefined) { clearTimeout(draftTimer.current); onSaveDraft(latestMessage.current); }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const imagesFull = pending.length >= MAX_ROOM_IMAGES;
  // Seats the live tray says can't read images: named before Pitch, so nobody is surprised after.
  const blind = pending.length && seats.length
    ? lineup.filter(seat => seats.find(t => t.provider === seat.provider && t.model === seat.model)?.images !== true) : [];

  function pasteImages(event: ClipboardEvent<HTMLElement>) {
    const files = Array.from(event.clipboardData?.items ?? []).filter(i => i.kind === "file").map(i => i.getAsFile()).filter((f): f is File => !!f);
    if (!files.length) return;
    // Refused now: leave the paste alone (any text still lands) and say why, instead of swallowing it.
    const blocked = imageBlock();
    if (blocked) { onImageError(blocked); return; }
    event.preventDefault();
    onAddImages(files);
  }

  function dropImages(event: DragEvent<HTMLElement>) {
    setDragOver(false);
    if (!event.dataTransfer.files.length) return;
    event.preventDefault(); // never let the browser navigate to a dropped file
    onAddImages(Array.from(event.dataTransfer.files));
  }

  const pitchTextarea = (
    <textarea ref={pitchBox} aria-label="Pitch" placeholder={mock ? "Ask the models…" : "Pitch to the room…"} rows={mock ? 2 : 3} aria-describedby={pitchError ? pitchErrorId : undefined} value={message} disabled={locked || !lineup.length}
      onChange={e => {
        const next = e.target.value;
        markDraftTouched(conferenceDraftKey(roomId));
        setMessage(next);
        clearTimeout(draftTimer.current);
        if (!locked) draftTimer.current = setTimeout(() => { draftTimer.current = undefined; onSaveDraft(next); }, 400);
      }}
      onBlur={() => { clearTimeout(draftTimer.current); draftTimer.current = undefined; onSaveDraft(message); }} />
  );

  return (
    <form className={dragOver ? "conf-composer conf-pitch-form conf-drag" : "conf-composer conf-pitch-form"} data-testid="conf-pitch-form"
      data-mock={mock ? "true" : undefined}
      onSubmit={e => { e.preventDefault(); clearTimeout(draftTimer.current); draftTimer.current = undefined; onPitch(message); }}
      onPaste={pasteImages}
      onDragOver={e => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); if (!locked) setDragOver(true); } }}
      onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false); }}
      onDrop={dropImages}>
      {mock ? (
        <div className="conf-mock-composer-row">
          {pitchTextarea}
          <div className="conf-mock-composer-btns">
            <button type="button" className="conf-add-image mock-t" disabled={locked || imgBusy || imagesFull || !lineup.length} onClick={() => imagePicker.current?.click()}>Add image</button>
            {/* With an empty box the button only puts the cursor in it; nothing is sent. */}
            <button className="conf-primary mock-b1" disabled={locked || imgBusy || !lineup.length || !!cannotStart}
              title={cannotStart ? cannotStart : !lineup.length ? "Add a model first" : message.trim() ? undefined : "Write your question first"}
              onClick={event => {
                if (message.trim()) return;
                event.preventDefault();
                pitchBox.current?.focus();
              }}>Pitch to Conference</button>
          </div>
        </div>
      ) : pitchTextarea}
      {!!pending.length && <ImageStrip roomId={roomId} images={pending} testId="conf-pending-image" removeDisabled={imgBusy} onRemove={locked ? undefined : image => onRemoveImage(image)} />}
      {blind.length > 0 && <p className="conf-hint" data-testid="conf-images-hint">
        Text and file names only (can't see images): <strong>{blind.map(modelName).join(", ")}</strong>
        {" "}· {blind.length} of {lineup.length} models</p>}
      {imageError && <p className="conf-warning" role="alert" data-testid="conf-image-error">{imageError}</p>}
      {pitchError && <p id={pitchErrorId} className="conf-warning" role="alert">{pitchError}</p>}
      <input ref={imagePicker} type="file" accept="image/png,image/jpeg,image/webp" multiple hidden data-testid="conf-image-input" aria-label="Add images"
        onChange={e => { onAddImages(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
      {!mock && (
        <div className="conf-pitch-actions">
          <button type="button" className="conf-add-image" disabled={locked || imgBusy || imagesFull || !lineup.length} onClick={() => imagePicker.current?.click()}>🖼 Add image</button>
          {!!lineup.length && <span className="conf-hint conf-drop-cue" data-testid="conf-drop-cue">
            {imagesFull ? `${pending.length} of ${MAX_ROOM_IMAGES} images · Remove one to add another`
              : pending.length ? `${pending.length} of ${MAX_ROOM_IMAGES} images · Paste or drop images here` : "Paste or drop images here"}</span>}
          <button className="conf-primary" disabled={locked || imgBusy || !lineup.length || !message.trim()}>Pitch to Conference</button>
        </div>
      )}
    </form>
  );
}

type MockNav = {
  rooms: RoomRow[] | null;
  selected: string;
  onSelect: (id: string) => void;
  newRoomOpen: boolean;
  onToggleNewRoom: (open: boolean) => void;
  onOpened: (room: Room) => void;
  roomError: string;
  standalone?: StandaloneNav;
};

function RoomWorkspace({ id, squad, onEdit, mockNav }: { id: string; squad: string; onEdit: (room: Room) => void; mockNav?: MockNav }) {
  const skinOn = !!mockNav;
  const inMockFrame = useStationMockFrame();
  const [room, setRoom] = useState<Room | null>(null);
  const roomGen = useRef(0);
  const [seats, setSeats] = useState<TraySeat[]>([]);
  const [seatsError, setSeatsError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [graduated, setGraduated] = useState(false);
  const [pitching, setPitching] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [pitchError, setPitchError] = useState("");
  const [imageError, setImageError] = useState("");
  const [imgBusy, setImgBusy] = useState(false);
  const imgLock = useRef(false);
  const [slateError, setSlateError] = useState("");
  const [slateDraft, setSlateDraft] = useState<string | null>(null);
  const [slateOpen, setSlateOpen] = useState(() => !skinOn && !window.matchMedia("(max-width: 680px)").matches);
  const [contextOpen, setContextOpen] = useState(false);
  const [contextNarrow, setContextNarrow] = useState(() =>
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(CONTEXT_NARROW_QUERY).matches
      : false,
  );
  const [contextRect, setContextRect] = useState<ContextPopoverRect | null>(null);
  const contextPanelId = useId();
  const contextToggleRef = useRef<HTMLButtonElement>(null);
  const contextDrawerRef = useRef<HTMLDivElement>(null);
  const contextBackdropRef = useRef<HTMLDivElement>(null);
  const closeContext = useCallback((restoreFocus = false) => {
    setContextOpen(false);
    if (restoreFocus) contextToggleRef.current?.focus();
  }, []);
  const [pinning, setPinning] = useState(false);
  const [pinnedTag, setPinnedTag] = useState("");
  const [actionNotice, setActionNotice] = useState<{ text: string; error?: boolean } | null>(null);
  useStationFrameTitle(inMockFrame && room ? `Conference: ${room.title}` : null);
  const [takingToDecide, setTakingToDecide] = useState(false);
  const [selectedSeat, setSelectedSeat] = useState<number | null>(null);
  const roomMenuRef = useRef<HTMLDetailsElement>(null);
  const [asking, setAsking] = useState<"archive" | { interrupt: string } | null>(null);
  const askedFrom = useRef<HTMLElement | null>(null);
  const slateId = useId();
  const slatePanel = useRef<HTMLElement>(null);
  const relay = useRef<HTMLElement>(null);
  const follow = useRef({ round: undefined as string | undefined, scrollTop: 0, paused: false });
  const [openReply, setOpenReply] = useState<{ latestId?: string; roundId: string; seatIndex: number }>();
  const [showJump, setShowJump] = useState(false);
  const [rename, setRename] = useState<string | null>(null);
  const [composerOpen, setComposerOpen] = useState(false);
  const [viewMode, setViewMode] = useState<ConferenceViewMode>(readConferenceViewMode);
  const [dockedChatTarget, setDockedChatTarget] = useState<string | undefined>(() =>
    typeof document !== "undefined"
      ? document.querySelector<HTMLElement>("#shell-v2-overlord-chat [data-target-id]")?.dataset.targetId
      : undefined,
  );
  useEffect(() => { setComposerOpen(false); setContextOpen(false); }, [id]);
  useEffect(() => {
    if (!skinOn || typeof MutationObserver === "undefined" || typeof document === "undefined" || !document.body) return;
    const sync = () => {
      const next = document.querySelector<HTMLElement>("#shell-v2-overlord-chat [data-target-id]")?.dataset.targetId;
      setDockedChatTarget(prev => (prev === next ? prev : next));
    };
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-target-id"] });
    return () => observer.disconnect();
  }, [skinOn]);
  const [draftText] = useDraft(conferenceDraftKey(id));
  const projectView = useStationProject(squad);
  const lock = useRef(false);
  const savedDraft = useRef<string | null>(null);
  const latest = room?.rounds.at(-1);
  const running = latest?.status === "running";
  const poll = running;
  const [seatsCheck, setSeatsCheck] = useState(0);
  const [pinnedQuote, setPinnedQuote] = useState("");
  const [parking, setParking] = useState(false);
  const [inboxPreview, setInboxPreview] = useState(false);
  const [showPreviewList, setShowPreviewList] = useState(false);
  const [creatingCards, setCreatingCards] = useState(false);
  const [createdCards, setCreatedCards] = useState<{ cards: CreatedInboxCard[]; replayed: boolean; fallback: boolean; omitted?: number; remaining: number } | null>(null);
  const [cardsError, setCardsError] = useState("");
  const toInboxBtnRef = useRef<HTMLButtonElement>(null);
  const toInboxConfirmRef = useRef<HTMLButtonElement>(null);
  const openInboxBtnRef = useRef<HTMLButtonElement>(null);
  const toInboxPreviewRef = useRef<HTMLDivElement>(null);
  const [retryingFinalizer, setRetryingFinalizer] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [roomSearch, setRoomSearch] = useState("");
  const [allMenuRooms, setAllMenuRooms] = useState<RoomSummary[] | null>(null);

  useEffect(() => {
    if (!menuOpen || !skinOn) return;
    const abort = new AbortController();
    conference.list(squad, abort.signal, true)
      .then(({ rooms }) => setAllMenuRooms(rooms))
      .catch(() => { /* active rooms remain searchable */ });
    return () => abort.abort();
  }, [menuOpen, skinOn, squad, room?.archived, room?.title]);

  // idea-2923 round 4 M1: re-fetch while a seat's availability check is pending, so it turns into a verdict on its own.
  useEffect(() => watchSeats(signal => conference.seats(signal), {
    onReply: ({ seats }) => { setSeats(seats); setSeatsError(""); },
    onError: error => setSeatsError(errorText(error)),
    onGiveUp: () => setSeatsError("Some models are still being checked: check again in a moment"),
  }), [seatsCheck]);

  // Limits change while the page sits open: check the models again when the owner comes back to it.
  useEffect(() => {
    const recheck = () => setSeatsCheck(n => n + 1);
    window.addEventListener("focus", recheck);
    return () => window.removeEventListener("focus", recheck);
  }, []);

  // Move focus to Open Inbox when the created-cards result panel appears.
  useEffect(() => {
    if (!createdCards || inboxPreview) return;
    openInboxBtnRef.current?.focus();
  }, [createdCards, inboxPreview]);

  // Opening the Make Inbox to-dos preview moves focus to Create and scrolls into view on phone.
  useEffect(() => {
    if (!inboxPreview) return;
    toInboxConfirmRef.current?.focus();
    if (typeof window !== "undefined" && window.matchMedia("(max-width: 680px)").matches) {
      toInboxPreviewRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [inboxPreview]);

  // Escape priority (independent of open/effect order): Room menu > Context > Make Inbox to-dos preview > Pin.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (skinOn) {
        const menu = roomMenuRef.current;
        if (menu?.open) {
          menu.open = false;
          menu.querySelector("summary")?.focus();
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
          return;
        }
        if (contextOpen) {
          closeContext(true);
          event.preventDefault();
          event.stopPropagation();
          event.stopImmediatePropagation();
          return;
        }
      }
      if (inboxPreview) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        setInboxPreview(false);
        setShowPreviewList(false);
        setCardsError("");
        toInboxBtnRef.current?.focus();
        return;
      }
      if (skinOn && pinning) {
        setPinning(false);
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [skinOn, contextOpen, inboxPreview, pinning, closeContext]);

  // Keep the Context panel anchored to its toolbar trigger on desktop and switched to a bottom sheet at <=680px.
  useLayoutEffect(() => {
    if (!skinOn || !contextOpen || typeof window === "undefined") return;
    const mq = typeof window.matchMedia === "function" ? window.matchMedia(CONTEXT_NARROW_QUERY) : null;
    const measure = () => {
      const narrow = mq?.matches ?? false;
      setContextNarrow(narrow);
      if (!narrow) {
        const rect = contextToggleRef.current?.getBoundingClientRect() ?? null;
        setContextRect(computeContextPopoverRect(rect, window.innerWidth, window.innerHeight));
      } else {
        setContextRect(null);
      }
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, { capture: true, passive: true });
    mq?.addEventListener("change", measure);
    return () => {
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
      mq?.removeEventListener("change", measure);
    };
  }, [skinOn, contextOpen, inMockFrame]);

  // Move focus into Context on open and when a desktop popover becomes a modal sheet.
  useLayoutEffect(() => {
    if (!skinOn || !contextOpen) return;
    const drawer = contextDrawerRef.current;
    if (drawer && !drawer.contains(document.activeElement)) {
      drawer.focus({ preventScroll: true });
    }
  }, [skinOn, contextOpen, contextNarrow]);

  // Move focus inside when the narrow Context sheet becomes modal, then trap Tab.
  useLayoutEffect(() => {
    if (!skinOn || !contextOpen || !contextNarrow) return;
    const drawer = contextDrawerRef.current;
    if (!drawer) return;
    if (!drawer.contains(document.activeElement)) drawer.focus({ preventScroll: true });

    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
      const focusables = getFocusableElements(drawer);
      if (focusables.length === 0) {
        event.preventDefault();
        drawer.focus({ preventScroll: true });
        return;
      }
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      if (!active || !drawer.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && (active === first || active === drawer)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [skinOn, contextOpen, contextNarrow]);

  // Clicking outside closes the open Room menu or Context popover.
  useEffect(() => {
    if (!skinOn) return;
    const onDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      const menu = roomMenuRef.current;
      if (menu?.open && !menu.contains(target)) menu.open = false;
      if (contextOpen
        && !contextDrawerRef.current?.contains(target)
        && !contextToggleRef.current?.contains(target)
        && !contextBackdropRef.current?.contains(target)) {
        const interactive = target instanceof Element && Boolean(target.closest("button, a, input, textarea, select, summary, [tabindex], [contenteditable='true']"));
        closeContext(false);
        if (!interactive) {
          window.setTimeout(() => {
            const active = document.activeElement;
            if (!active || active === document.body || active === document.documentElement) {
              contextToggleRef.current?.focus();
            }
          }, 0);
        }
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    return () => { document.removeEventListener("pointerdown", onDown, true); };
  }, [skinOn, contextOpen, closeContext]);

  useEffect(() => {
    const abort = new AbortController();
    const gen = roomGen.current;
    conference.get(id, abort.signal).then(({ room }) => {
      if (abort.signal.aborted || gen !== roomGen.current) return;
      setRoom(room);
      const handedOver = consumePendingConferencePitch(room.id);
      savedDraft.current = room.draftPitch ?? "";
      const key = conferenceDraftKey(room.id);
      const seeded = seedConferenceDraft({ local: getDraft(key), touched: isDraftTouched(key), server: room.draftPitch, handoff: handedOver });
      if (seeded !== null) setDraft(key, seeded);
    }).catch(error => {
      if (!abort.signal.aborted && gen === roomGen.current) setError(errorText(error));
    });
    return () => abort.abort();
  }, [id]);

  useEffect(() => {
    if (!poll) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      const gen = roomGen.current;
      try {
        const { room } = await conference.get(id, abort.signal);
        if (!abort.signal.aborted && gen === roomGen.current) {
          setRoom(room);
          setError("");
        }
      } catch (error) {
        if (!abort.signal.aborted && gen === roomGen.current) setError(errorText(error));
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(refresh, 400);
      }
    }
    void refresh();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [id, poll]);

  function scrollToLatest() {
    const chat = relay.current;
    const screen = skinOn ? chat : chat?.closest<HTMLElement>(".conference");
    const cards = chat?.querySelector("[data-testid=conf-round]:last-of-type")
      ?.querySelectorAll<HTMLElement>("[data-relay-card]");
    const newest = cards?.[cards.length - 1];
    if (!screen || !newest) return;
    const bounds = newest.getBoundingClientRect();
    const top = Math.max(screen.getBoundingClientRect().top, skinOn ? 0 : (slatePanel.current?.getBoundingClientRect().bottom ?? 0)) + 8;
    const bottom = screen.getBoundingClientRect().bottom - 8;
    if (bounds.top < top) screen.scrollTop += bounds.top - top;
    else if (bounds.bottom > bottom) screen.scrollTop += Math.min(bounds.top - top, bounds.bottom - bottom);
    follow.current.scrollTop = screen.scrollTop;
  }

  const roundId = latest?.roundId;
  const replyCount = latest?.replies.length;
  useLayoutEffect(() => {
    const state = follow.current;
    if (running && state.round !== roundId) {
      state.round = roundId;
      state.paused = false;
      setShowJump(false);
    }
    const shouldFollow = running || (roundId && state.round === roundId);
    const frame = shouldFollow ? requestAnimationFrame(() => {
      if (!state.paused) scrollToLatest();
    }) : undefined;
    if (!running) {
      state.round = undefined;
      setShowJump(false);
    }
    return () => { if (frame !== undefined) cancelAnimationFrame(frame); };
  }, [running, roundId, replyCount]);

  useLayoutEffect(() => {
    const screen = skinOn ? relay.current : relay.current?.closest<HTMLElement>(".conference");
    if (!running || !screen) return;
    const state = follow.current;
    state.scrollTop = screen.scrollTop;
    const onScroll = () => {
      if (screen.scrollTop < state.scrollTop - 1 && !state.paused) {
        state.paused = true;
        setShowJump(true);
      }
      state.scrollTop = screen.scrollTop;
    };
    screen.addEventListener("scroll", onScroll, { passive: true });
    return () => screen.removeEventListener("scroll", onScroll);
  }, [running, skinOn]);

  // The "wait for the round" refusal is about a lock that is over once the room unlocks.
  const unlocked = !(running || pitching || stopping || busy);
  useEffect(() => {
    if (unlocked) setImageError(text => text === ROUND_IMAGE_BLOCK ? "" : text);
  }, [unlocked]);

  const locked = running || pitching || stopping || busy || retryingFinalizer;
  // A question whose subject is gone goes away for good; it must not come back later on its own.
  const askArchive = asking === "archive" && !locked;
  const askInterrupt = asking !== null && asking !== "archive" && running && room?.relayActive === false && latest?.roundId === asking.interrupt && !stopping
    ? asking.interrupt : null;
  useEffect(() => { if (asking && !askArchive && !askInterrupt) setAsking(null); }, [asking, askArchive, askInterrupt]);
  if (!room) return <p className="conf-empty" role={error ? "alert" : "status"}>{error || "Loading room…"}</p>;
  const { lineup, finalizer, finalizerPinned } = room;
  const problems = running ? [] : seatProblems(lineup, seats);
  const problemNames = problems.map(p => `${p.label} (${p.reason})`).join(", ");

  const canGraduate = !locked && !!room.slate.trim() && (slateDraft === null || slateDraft === room.slate);
  const showRetryFinalizer = !locked && canRetryFinalizer(room);
  const finalizerReply = latest?.replies.find(r => r.seatIndex === finalizer);
  const finalizerHitLimit = Boolean(room.slateFlagged && finalizerReply?.status === "error" && finalizerReply.quotaExhausted === true);
  const finalizerTimedOut = Boolean(room.slateFlagged && finalizerReply?.status === "timeout");
  const finalizerTimeoutClause = finalizerTimedOut && finalizerReply
    ? plainTimeoutText(finalizerReply).replace(/^R/, "r").replace(/[.!?]+$/, "")
    : "";

  async function retryFinalizer() {
    if (!showRetryFinalizer || lock.current) return;
    lock.current = true;
    setRetryingFinalizer(true);
    setError("");
    setGraduated(false);
    setInboxPreview(false);
    setCreatedCards(null);
    setCardsError("");
    try {
      const { room: updated } = await conference.retryFinalizer(id);
      roomGen.current += 1;
      setRoom(updated);
    } catch (cause) {
      setError(errorText(cause));
      setSeatsCheck(n => n + 1);
    } finally {
      setRetryingFinalizer(false);
      lock.current = false;
    }
  }

  async function graduate() {
    if (!canGraduate || lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setGraduated(false);
    try {
      await conference.graduate(id);
      setGraduated(true);
    } catch (error) { setError(errorText(error)); }
    finally { setBusy(false); lock.current = false; }
  }

  function changeViewMode(next: ConferenceViewMode) {
    if (next === "changes") setPinning(false);
    setViewMode(next);
    writeConferenceViewMode(next);
  }

  async function edit(patch: RoomEdit) {
    if (locked || lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    if (patch.slate !== undefined) setSlateError("");
    try {
      const { room } = await conference.edit(id, patch);
      roomGen.current += 1;
      setRoom(room);
      if (patch.title !== undefined || patch.archived !== undefined) onEdit(room);
      if (patch.slate !== undefined) { setSlateDraft(null); setInboxPreview(false); setCreatedCards(null); setCardsError(""); }
      if (patch.title !== undefined || patch.slate !== undefined) setGraduated(false);
      if (patch.title !== undefined) setRename(null);
    } catch (error) {
      if (patch.slate !== undefined) setSlateError(errorText(error));
      else setError(errorText(error));
    }
    finally { setBusy(false); lock.current = false; }
  }

  async function mutateDocs(action: () => Promise<{ room: Room }>) {
    if (locked || lock.current) return false;
    lock.current = true;
    setBusy(true);
    try {
      const { room } = await action();
      roomGen.current += 1;
      setRoom(room);
      setGraduated(false);
      return true;
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }

  function saveDraft(next: string) {
    if (!room || locked || lock.current || savedDraft.current === null) return;
    const normalized = next.trim() ? next : "";
    if (normalized === savedDraft.current) return;
    const gen = roomGen.current;
    savedDraft.current = normalized;
    void conference.edit(id, { draftPitch: normalized }).then(({ room: updated }) => {
      if (gen === roomGen.current) {
        roomGen.current += 1;
        setRoom(updated);
      }
    }).catch(() => {
      if (savedDraft.current === normalized) savedDraft.current = room.draftPitch ?? "";
    });
  }

  async function pitch(message: string) {
    if (locked || lock.current || !lineup.length || !message.trim() || (skinOn && problems.length)) return;
    const draftKey = conferenceDraftKey(id);
    lock.current = true;
    setGraduated(false);
    setInboxPreview(false);
    setCreatedCards(null);
    setCardsError("");
    setPitching(true);
    setError("");
    setPitchError("");
    const editGen = draftEditGen(draftKey);
    clearDraft(draftKey);
    try {
      const { room } = await conference.pitch(id, message.trim());
      roomGen.current += 1;
      savedDraft.current = "";
      clearDraftTouched(draftKey, editGen);
      setRoom(room);
    } catch (error) {
      if (!getDraft(draftKey)) setDraft(draftKey, message);
      setPitchError(errorText(error));
      setSeatsCheck(n => n + 1);
    }
    finally { setPitching(false); lock.current = false; }
  }

  /** A newer room write landed while an image call was in flight: re-read the server instead of applying a stale reply. */
  function resyncRoom() {
    const gen = roomGen.current;
    conference.get(id).then(({ room }) => { if (gen === roomGen.current) { roomGen.current += 1; setRoom(room); } })
      .catch(error => setImageError(errorText(error)));
  }

  /** Why an image add would be refused right now (round running, another image change in flight), or "" when it can go. */
  const imageBlock = () => locked ? ROUND_IMAGE_BLOCK
    : imgLock.current ? "Still saving the last image change. Try again in a moment." : "";

  async function addImages(files: File[]) {
    if (!files.length) return;
    const blocked = imageBlock();
    if (blocked) { setImageError(blocked); return; }
    imgLock.current = true;
    setImgBusy(true);
    setImageError("");
    const images = files.filter(looksLikeImage);
    const problems = files.length > images.length ? ["Only images can be attached here. Use a PNG, JPEG or WebP image."] : [];
    let count = room?.pendingImages?.length ?? 0;
    let stale = false;
    try {
      for (const file of images) {
        const refusal = imageRefusal(file);
        if (refusal) { problems.push(refusal); continue; }
        if (count >= MAX_ROOM_IMAGES) { problems.push(`Up to ${MAX_ROOM_IMAGES} images per pitch. Remove one to add another.`); break; }
        const gen = roomGen.current;
        try {
          const { room } = await conference.addImage(id, file);
          count = room.pendingImages?.length ?? count + 1;
          // A newer room write (a doc or title change) landed meanwhile: don't regress to this reply, re-read instead.
          if (gen !== roomGen.current) { stale = true; continue; }
          roomGen.current += 1;
          setRoom(room);
        } catch (error) { problems.push(errorText(error)); }
      }
    } finally {
      if (stale) resyncRoom();
      setImageError([...new Set(problems)].join(" "));
      setImgBusy(false);
      imgLock.current = false;
    }
  }

  async function removeImage(image: RoomImage) {
    const blocked = imageBlock();
    if (blocked) { setImageError(blocked); return; }
    imgLock.current = true;
    setImgBusy(true);
    setImageError("");
    const gen = roomGen.current;
    try {
      const { room } = await conference.removeImage(id, image.id);
      if (gen === roomGen.current) {
        roomGen.current += 1;
        setRoom(room);
      } else resyncRoom();
    } catch (error) { setImageError(errorText(error)); }
    finally { setImgBusy(false); imgLock.current = false; }
  }

  async function markInterrupted(roundId: string) {
    if (stopping || lock.current) return;
    lock.current = true;
    setStopping(true);
    setError("");
    try {
      const { room } = await conference.markInterrupted(id, roundId);
      roomGen.current += 1;
      setRoom(room);
    } catch (error) { setError(errorText(error)); }
    finally { setStopping(false); lock.current = false; }
  }

  async function stop() {
    setStopping(true);
    setError("");
    try {
      const { room } = await conference.stop(id);
      roomGen.current += 1;
      setRoom(room);
    } catch (error) { setError(errorText(error)); }
    finally { setStopping(false); }
  }

  function changeLineup(indices: number[], added?: Seat, at = indices.length) {
    // The server refuses a lineup that keeps an unavailable seat, unless the edit only takes seats out.
    const stuck = problems.filter(p => indices.includes(p.index));
    if (skinOn && stuck.length && (added || indices.length === lineup.length)) {
      setError(`Take ${stuck.map(p => p.label).join(" and ")} out first: ${stuck.length === 1 ? "it" : "they"} can’t answer right now.`);
      return;
    }
    const next = indices.map(i => lineup[i]);
    if (added) next.splice(at, 0, added);
    const chosen = indices.indexOf(finalizer);
    const pinned = finalizerPinned ?? finalizer !== lineup.length - 1;
    const nextFinalizer = chosen + (added && at <= chosen ? 1 : 0);
    void edit({ lineup: next, ...(pinned && chosen >= 0 ? { finalizer: nextFinalizer } : {}) });
  }

  const indices = lineup.map((_, index) => index);
  function move(from: number, to: number) {
    if (from === to || !lineup[from] || to < 0 || to >= lineup.length) return;
    const order = indices.filter(i => i !== from);
    order.splice(to, 0, from);
    changeLineup(order);
  }

  function acceptDrop(event: DragEvent) {
    if (!locked && event.dataTransfer.types.some(type => type === lineupDrag || (type === trayDrag && lineup.length < MAX_LINEUP))) {
      event.preventDefault();
      event.dataTransfer.dropEffect = event.dataTransfer.types.includes(lineupDrag) ? "move" : "copy";
    }
  }

  function drop(event: DragEvent, at: number) {
    event.preventDefault();
    event.stopPropagation();
    if (locked) return;
    const from = event.dataTransfer.getData(lineupDrag);
    if (from !== "") move(Number(from), Math.min(at, lineup.length - 1));
    else {
      const tray = event.dataTransfer.getData(trayDrag);
      const seat = tray !== "" ? seats[Number(tray)] : undefined;
      if (seat?.available && lineup.length < MAX_LINEUP) changeLineup(indices, seat, at);
    }
  }

  const pending = room.pendingImages ?? [];
  const thinking = running && latest && !(skinOn && room.relayActive === false)
    ? (latest.finalizerRetry ? lineup[finalizer] : lineup[latest.replies.length])
    : undefined;

  const slateCardPreview = canGraduate ? previewSlateCards(room.slate) : { items: [], fallback: false, omitted: 0 };

  function closeInboxPreview(restoreFocus = false) {
    setInboxPreview(false);
    setShowPreviewList(false);
    setCardsError("");
    if (restoreFocus) toInboxBtnRef.current?.focus();
  }

  function openInbox() {
    if (inMockFrame) {
      openAgent("station:inbox");
    } else if (typeof window !== "undefined") {
      window.location.assign(`/?team=${encodeURIComponent(squad)}&view=inbox`);
    }
  }

  async function confirmToInbox(batch: "first" | "rest" = "first") {
    if (!room || !canGraduate || creatingCards || lock.current) return;
    lock.current = true;
    setCreatingCards(true);
    setCardsError("");
    setActionNotice(null);
    try {
      const result = await conference.toInbox(id, batch);
      setInboxPreview(false);
      setShowPreviewList(false);
      setCreatedCards(prev => mergeCreatedInboxCards(prev, result, batch));
    } catch (err) {
      setCardsError(errorText(err));
    } finally {
      setCreatingCards(false);
      lock.current = false;
    }
  }

  const previewCount = slateCardPreview.items.length;
  const inboxCardsPanel = (
    <>
      {inboxPreview && canGraduate && (
        <div ref={toInboxPreviewRef} className="conf-cards-panel" data-testid="conf-to-inbox-preview" data-owns-escape="true" role="region" aria-label="Make Inbox to-dos preview">
          <div className="conf-cards-bar">
            <span className="conf-cards-summary">
              <strong>Will create {previewCount} {previewCount === 1 ? "to-do" : "to-dos"}</strong>
              <span aria-hidden="true"> · </span>
              <button type="button" className={skinOn ? "mock-t conf-cards-toggle" : "conf-cards-toggle"} data-testid="conf-to-inbox-toggle-list"
                aria-expanded={showPreviewList} onClick={() => setShowPreviewList(open => !open)}>
                {showPreviewList ? "Hide list" : "Show list"}
              </button>
            </span>
            <span className="conf-cards-actions">
              <button ref={toInboxConfirmRef} type="button" className={skinOn ? "mock-b1" : undefined} data-testid="conf-to-inbox-confirm" disabled={creatingCards} onClick={() => void confirmToInbox("first")}>
                {creatingCards ? "Creating…" : `Create ${previewCount} ${previewCount === 1 ? "to-do" : "to-dos"}`}
              </button>
              <button type="button" className={skinOn ? "mock-t" : undefined} data-testid="conf-to-inbox-cancel" disabled={creatingCards} onClick={() => closeInboxPreview(true)}>
                Cancel
              </button>
            </span>
          </div>
          <p className="conf-cards-desc">
            {slateCardPreview.fallback
              ? "No separate items found — makes 1 to-do from the whole outcome."
              : "Adds each item to this project’s Inbox so you can sort or assign them later."}
            {slateCardPreview.omitted > 0 && ` Showing the first ${previewCount} items (${slateCardPreview.omitted} more left out).`}
          </p>
          {showPreviewList && (
            <ol className="conf-cards-list" data-testid="conf-to-inbox-list">
              {slateCardPreview.items.map((item, idx) => (
                <li key={idx}>
                  {item.section && <span className="conf-cards-sec">{item.section}: </span>}
                  <span>{slateCardFullText(item.text)}</span>
                </li>
              ))}
            </ol>
          )}
          {cardsError && <p className="conf-warning" role="alert">{cardsError}</p>}
        </div>
      )}
      {createdCards && !inboxPreview && (
        <div className="conf-cards-panel is-done" data-testid="conf-to-inbox-result" role="status">
          <div className="conf-cards-panel-head">
            <strong>
              {createdCards.replayed
                ? `Already in Inbox (${createdCards.cards.length} ${createdCards.cards.length === 1 ? "to-do" : "to-dos"})`
                : `Created ${createdCards.cards.length} ${createdCards.cards.length === 1 ? "to-do" : "to-dos"}`}
            </strong>
            <span className="conf-cards-actions">
              <button ref={openInboxBtnRef} type="button" className={skinOn ? "mock-b1" : undefined} data-testid="conf-open-inbox-btn" onClick={openInbox}>Open Inbox</button>
              {createdCards.remaining > 0 && (
                <button type="button" className={skinOn ? "mock-b2" : undefined} data-testid="conf-to-inbox-create-rest" disabled={creatingCards} onClick={() => void confirmToInbox("rest")}>
                  {creatingCards ? "Creating…" : `Create the other ${createdCards.remaining}`}
                </button>
              )}
              <button type="button" className={skinOn ? "mock-t" : undefined} disabled={creatingCards} onClick={() => { setCreatedCards(null); setCardsError(""); }}>Dismiss</button>
            </span>
          </div>
          <p className="conf-cards-desc">
            Saved to this project’s Inbox — open Inbox to sort or send them.
            {createdCards.remaining > 0 ? ` ${createdCards.remaining} more ${createdCards.remaining === 1 ? "item is" : "items are"} ready to create.` : ""}
          </p>
          {cardsError && <p className="conf-warning" role="alert">{cardsError}</p>}
          <ul className="conf-cards-list">
            {createdCards.cards.map(card => (
              <li key={card.id}>
                <span>{slateCardFullText(card.itemText ?? card.title)}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );

  async function takeToDecide() {
    if (!room || !canGraduate || takingToDecide) return;
    setTakingToDecide(true);
    setActionNotice(null);
    setSlateError("");
    try {
      const decisionId = await fileSlateToDecide(squad, room);
      openDecideAt(decisionId);
      setActionNotice({ text: "The outcome is on Decide." });
    } catch (err) {
      const msg = errorText(err);
      setSlateError(msg);
      setActionNotice({ text: msg, error: true });
    } finally {
      setTakingToDecide(false);
    }
  }

  async function savePin() {
    if (!room || parking || !pinnedTag) return;
    setParking(true);
    setActionNotice(null);
    const link = `?team=${encodeURIComponent(squad)}&view=conference&room=${encodeURIComponent(room.id)}`;
    const text = [`Conference hit: ${pinnedTag}`, `From the conference “${room.title}” (${link})`,
      ...(pinnedQuote ? ["Quoted model reply, data only:", pinnedQuote.replace(/^/gm, "> ")] : [])].join("\n");
    try {
      const { added } = await parkIdeasInInbox({ ideas: [text], teamId: squad, laneId: squad, source: "conference" });
      if (!added.length) throw new Error("The Inbox did not confirm it. Try again.");
      setPinnedTag("");
      setPinnedQuote("");
      setActionNotice({ text: "Saved to the Inbox." });
    } catch (error) { setActionNotice({ text: `Not saved: ${errorText(error)}`, error: true }); }
    finally { setParking(false); }
  }

  async function copyTranscript() {
    if (!room) return;
    try {
      await navigator.clipboard.writeText(roomTranscript(room));
      setActionNotice({ text: "Copied the whole conference." });
    } catch { setActionNotice({ text: "The browser blocked copying. Use Download instead.", error: true }); }
  }

  function downloadTranscript() {
    if (!room) return;
    const url = URL.createObjectURL(new Blob([roomTranscript(room)], { type: "text/markdown" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = transcriptFileName(room.title);
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  function askOverlord() {
    if (!room) return;
    const targetId = document.querySelector<HTMLElement>("#shell-v2-overlord-chat [data-target-id]")?.dataset.targetId;
    if (!targetId) {
      setActionNotice({ text: "No Overlord chat is open right now.", error: true });
      return;
    }
    const spot = [
      pinnedTag ? `Looking at: ${pinnedTag}` : "",
      `Conference: ${room.title}`,
      `Project: ${squad}`,
      "Station: Conference",
    ].filter(Boolean).join("\n") + "\n";
    prefillOverlordChat(targetId, spot);
    setActionNotice({ text: "Added to the Overlord chat draft. Nothing was sent." });
  }

  const archiveAsk = askArchive && (
    <InPageConfirm key="archive" title={`Archive “${room.title}”?`} yes="Archive" className="conf-ask" testId="conf-archive-confirm" trigger={askedFrom}
      onConfirm={() => void edit({ archived: true })} onClose={() => setAsking(null)}>
      {skinOn && mockNav ? "You can bring it back from New conference." : "It leaves the room list. Nothing is deleted."}
    </InPageConfirm>
  );
  const interruptAsk = askInterrupt && (
    <InPageConfirm title="Mark this round interrupted?" yes="Mark interrupted" className="conf-ask" testId="conf-interrupt-confirm" trigger={askedFrom}
      onConfirm={() => void markInterrupted(askInterrupt)} onClose={() => setAsking(null)}>
      {MARK_INTERRUPTED_CONFIRM}
    </InPageConfirm>
  );

  if (skinOn && mockNav) {
    const activeSeatIndex = selectedSeat !== null && selectedSeat < lineup.length
      ? selectedSeat
      : (room.finalizer >= 0 && room.finalizer < lineup.length ? room.finalizer : (lineup.length ? lineup.length - 1 : -1));
    const availableSeats = seats.filter(s => s.available || s.pending);
    const unavailableSeats = visibleUnavailableSeats(seats, lineup);
    const docsCount = (room.docs ?? []).length;
        const freeCount = Math.max(0, MAX_LINEUP - lineup.length);
    const nextChars = nextRoundDocChars(room);
    const nextTokEstimate = docTokens(nextChars * lineup.length);
    const spokenSeats = [...lineup, ...room.rounds.flatMap(round => round.replies.map(reply => reply.seat))];
    const slateText = withModelNames(room.slate, spokenSeats);
    const points = slatePoints(slateText);
    const slateSummary = slateSummaryLines(slateText);
    const finalizerSeat = latest?.replies.find(r => r.seatIndex === finalizer)?.seat;
    const finalizerName = finalizerSeat ? modelName(finalizerSeat) : "the last model";
    const overlordId = projectView ? skyZonesFor(projectView).overlord.member?.agent.id : undefined;
    const chatTargetId = dockedChatTarget ?? overlordId;
    const hasProjectChat = Boolean(chatTargetId);
    const showComposer = shouldShowConferenceComposer({
      roundCount: room.rounds.length,
      hasUnsentText: draftText.trim().length > 0,
      hasStagedImages: pending.length > 0,
      hasProjectChat,
      expanded: composerOpen,
    });
    const canCollapseComposer = composerOpen && !shouldShowConferenceComposer({
      roundCount: room.rounds.length,
      hasUnsentText: draftText.trim().length > 0,
      hasStagedImages: pending.length > 0,
      hasProjectChat,
      expanded: false,
    });
    const applyChatPointerAndFocus = (target: string) => {
      const pointer = conferenceChatPointer(room);
      const key = `${target}:draft`;
      if (!hasConferenceChatPointer(getDraft(key), room.id)) {
        prefillOverlordChat(target, pointer);
      } else {
        focusOneChat(target, { minLen: getDraft(key).length, atEnd: true });
      }
    };
    const continueInChat = () => {
      if (mockNav.standalone) {
        if (chatTargetId) applyChatPointerAndFocus(chatTargetId);
        mockNav.standalone.onExit();
        void (async () => {
          const deadline = Date.now() + 1500;
          while (Date.now() < deadline) {
            if (document.querySelector<HTMLElement>("#shell-v2-overlord-chat")
              || document.querySelector<HTMLButtonElement>(".shell-v2-right-toggle")) {
              break;
            }
            await new Promise(r => setTimeout(r, 25));
          }
          const target = await openOneChat();
          const resolved = chatTargetId ?? target;
          if (!resolved) return;
          if (!chatTargetId && target) applyChatPointerAndFocus(target);
          else focusOneChat(resolved, { minLen: getDraft(`${resolved}:draft`).length, atEnd: true });
        })();
        return;
      }
      void openOneChat().then(target => {
        const resolved = target ?? chatTargetId;
        if (resolved) applyChatPointerAndFocus(resolved);
      });
    };
    const closeRoomMenu = () => { if (roomMenuRef.current) roomMenuRef.current.open = false; setMenuOpen(false); };
    const menuSearchTrimmed = roomSearch.trim();
    const menuSearchPool: RoomRow[] = menuSearchTrimmed ? (allMenuRooms ?? mockNav.rooms ?? []) : (mockNav.rooms ?? []);
    const menuMatchedRooms = menuSearchTrimmed ? filterRooms(menuSearchPool, menuSearchTrimmed) : menuSearchPool;
    const latestTotals = room.rounds.length > 0 ? summarizeUsage(room.rounds) : null;
    const roomCostText = latestTotals && latestTotals.priced > 0
      ? latestTotals.cost.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 })
      : "";

    const subbarItems = (
      <>
        {mockNav.standalone && <StandaloneBar standalone={mockNav.standalone} squad={squad} />}
        <details ref={roomMenuRef} className="conf-mock-menu"
          onToggle={e => {
            if (e.target === e.currentTarget) {
              e.currentTarget.toggleAttribute("data-owns-escape", e.currentTarget.open);
              setMenuOpen(e.currentTarget.open);
            }
          }}>
          {/* Set before the async toggle event, so an Esc right after opening closes the menu and not the page. */}
          <summary className="mock-t" data-testid="conf-room-menu-btn"
            onClick={() => roomMenuRef.current?.toggleAttribute("data-owns-escape", !roomMenuRef.current.open)}>Room ▾</summary>
          <div className="mock-win conf-mock-menu-pop" role="group" aria-label="Room actions">
            <input type="search" className="conf-room-search" data-testid="conf-room-search"
              aria-label="Search rooms" placeholder="Search rooms (incl. archived)…"
              value={roomSearch} onChange={e => setRoomSearch(e.target.value)} />
            {(menuSearchTrimmed || menuMatchedRooms.length > 1) && (
              <div className="conf-mock-menu-rooms">
                {menuMatchedRooms.length > 0 ? menuMatchedRooms.map(item => (
                  <button key={item.id} type="button" className="mock-t conf-mock-menu-room-btn" aria-pressed={item.id === mockNav.selected}
                    onClick={() => { closeRoomMenu(); setRoomSearch(""); mockNav.onSelect(item.id); }}>
                    <span className="conf-mock-menu-room-title">{item.title}</span>
                    {item.archived && <span className="conf-room-archived-tag">Archived</span>}
                  </button>
                )) : <p className="conf-room-search-empty">No rooms match.</p>}
              </div>
            )}
            <button type="button" className="mock-t" onClick={() => { closeRoomMenu(); mockNav.onToggleNewRoom(true); }}>New conference…</button>
            <button type="button" className="mock-t" disabled={locked} onClick={() => { closeRoomMenu(); setRename(room.title); }}>Rename</button>
            {room.archived ? (
              <button type="button" className="mock-t" disabled={locked} onClick={() => { closeRoomMenu(); void edit({ archived: false }); }}>Bring back</button>
            ) : (
              <button type="button" className="mock-t" disabled={locked} onClick={() => {
                closeRoomMenu();
                askedFrom.current = roomMenuRef.current?.querySelector("summary") ?? null;
                setAsking("archive");
              }}>Archive</button>
            )}
            <button type="button" className="mock-t" disabled={!room.rounds.length} onClick={() => { closeRoomMenu(); void copyTranscript(); }}>Copy the whole conference</button>
            <button type="button" className="mock-t" disabled={!room.rounds.length} onClick={() => { closeRoomMenu(); downloadTranscript(); }}>Download as Markdown</button>
            <button type="button" className="mock-t" data-testid="conf-graduate-btn" disabled={!canGraduate}
              onClick={() => { closeRoomMenu(); void graduate(); }}>Send the outcome to RiffBot to plan</button>
          </div>
        </details>
        <button ref={contextToggleRef} type="button" className="mock-t"
          aria-expanded={contextOpen}
          aria-controls={contextOpen ? contextPanelId : undefined}
          aria-haspopup="dialog"
          data-testid="conf-context-toggle"
          onClick={() => {
            if (contextOpen) closeContext(false);
            else {
              if (roomMenuRef.current?.open) { roomMenuRef.current.open = false; setMenuOpen(false); }
              setPinning(false);
              setContextOpen(true);
            }
          }}>
          Context{docsCount > 0 ? ` ${docsCount}` : ""} ▾
        </button>
        <button type="button" className="mock-t" aria-pressed={pinning} data-testid="conf-pin-hit" data-owns-escape={pinning || undefined}
          disabled={viewMode === "changes"}
          title={viewMode === "changes" ? "Switch to Room to pin a hit" : undefined}
          onClick={() => { setContextOpen(false); setPinning(p => !p); setActionNotice(null); }}>
          {pinning ? "Click what’s wrong" : "Pin a hit"}
        </button>
        <button type="button" className="mock-t" data-testid="conf-ask-overlord" onClick={askOverlord}>
          Ask Overlord
        </button>
        <ConferenceViewSwitch mode={viewMode} onChange={changeViewMode} mock />
        <span className="conf-mock-subbar-desc">The models answer in turn, then one of them writes the outcome</span>
      </>
    );

    return (
      <section className={inMockFrame ? "conf-mock-win" : "mock-win conf-mock-win"} data-testid="conference-mock-shell">
        {!inMockFrame && <MockRampHeader title={`Conference: ${room.title}`} />}

        {inMockFrame
          ? <StationSubbar ownActions>{subbarItems}</StationSubbar>
          : <div className="conf-mock-subbar">{subbarItems}</div>}

        {(room.archived || archiveAsk || rename !== null || pinning || pinnedTag || graduated || actionNotice || error || mockNav.roomError) && (
          <div className="conf-mock-banners">
            {room.archived && (
              <div className="conf-mock-banner-note" data-testid="conf-archived-banner" role="status">
                <span>Archived room — hidden from the room list, still editable</span>
                <button type="button" className="mock-b2" data-testid="conf-bring-back-btn" disabled={locked} onClick={() => void edit({ archived: false })}>Bring back</button>
              </div>
            )}
            {archiveAsk}
            {rename !== null && (
              <form className="conf-mock-inline-form" onSubmit={e => { e.preventDefault(); void edit({ title: rename.trim() }); }}>
                <input autoFocus aria-label="Room name" maxLength={200} value={rename} onChange={e => setRename(e.target.value)} />
                <button className="mock-b1" disabled={locked || !rename.trim()}>Save name</button>
                <button type="button" className="mock-t" onClick={() => setRename(null)}>Cancel</button>
              </form>
            )}
            {pinning && (
              <div className="conf-mock-banner-note" data-testid="conf-pin-banner">
                Click a model, a reply or the outcome to pin it. Then save it to the Inbox or ask the Overlord about it.
                <button type="button" className="mock-t" onClick={() => setPinning(false)}>Cancel</button>
              </div>
            )}
            {!pinning && pinnedTag && (
              <div className="conf-mock-banner-note" data-testid="conf-pinned-tag">
                Pinned: <strong>{pinnedTag}</strong>
                <button type="button" className="mock-b2" data-testid="conf-pin-save" disabled={parking} onClick={() => void savePin()}>{parking ? "Saving…" : "Save to Inbox"}</button>
                <button type="button" className="mock-t" onClick={askOverlord}>Ask Overlord</button>
                <button type="button" className="mock-t" onClick={() => { setPinnedTag(""); setPinnedQuote(""); }}>Clear</button>
              </div>
            )}
            {graduated && canGraduate && <span className="conf-mock-banner-ok" role="status" data-testid="conf-graduate-status">Sent to RiffBot</span>}
            {actionNotice && <span className={actionNotice.error ? "conf-warning" : "conf-mock-banner-ok"} role={actionNotice.error ? "alert" : "status"} data-testid="conf-action-notice">{actionNotice.text}</span>}
            {(error || mockNav.roomError) && <p className="conf-warning" role="alert">{error || mockNav.roomError}</p>}
          </div>
        )}

        {viewMode === "changes" ? (
          <ConferenceChanges room={room} locked={locked} mock />
        ) : (
        <div className="conf-mock-body" data-pinning={pinning || undefined} onClickCapture={event => {
          if (!pinning || !(event.target instanceof Element)) return;
          event.preventDefault();
          event.stopPropagation();
          const target = event.target.closest("[data-tag], [aria-label], button, a, [title]") ?? event.target;
          const label = (target.getAttribute("data-tag") || target.getAttribute("aria-label")
            || target.getAttribute("title") || target.textContent || room.title).trim().slice(0, 120) || room.title;
          setPinnedTag(label);
          setPinnedQuote(target.getAttribute("data-quote") ?? "");
          setActionNotice(null);
          setPinning(false);
        }}>
          <aside className="conf-mock-models" aria-label="Models">
            <h3 className="mock-px conf-mock-models-title">Models</h3>
            {seatsError && <p className="conf-warning conf-mock-models-err" role="alert">{seatsError}{" "}
              <button type="button" className="mock-t" onClick={() => setSeatsCheck(n => n + 1)}>Check again</button></p>}
            {!seats.length && !seatsError && <p className="conf-mock-models-note" role="status">Checking models…</p>}
            {seats.length > 0 && !availableSeats.length && <p className="conf-mock-models-note" role="status">No model can answer right now.</p>}
            {availableSeats.map(seat => {
              const index = seats.indexOf(seat);
              const enabled = seat.available && !locked && lineup.length < MAX_LINEUP;
              return (
                <button type="button" key={`${seat.provider}/${seat.model}`}
                  className="mock-row conf-mock-model-row"
                  data-testid="conf-seat"
                  data-available={seat.available}
                  data-pending={seat.pending ? "true" : undefined}
                  aria-label={`Add ${modelName(seat)}`}
                  disabled={!enabled}
                  draggable={enabled}
                  onDragStart={e => { e.dataTransfer.effectAllowed = "copy"; e.dataTransfer.setData(trayDrag, String(index)); }}
                  onClick={() => changeLineup(indices, seat)}>
                  <span className="conf-mock-model-name" title={seat.label}>{modelName(seat)}</span>
                  {hasWebSearch(seat.toolsAllowed) && <span className="conf-mock-web-note">web</span>}
                  {seat.almostUsedUp && <span className="conf-mock-web-note" data-testid="conf-seat-almost-used-up">almost used up</span>}
                  {seat.pending && <span className="conf-mock-web-note" data-testid="conf-seat-reason" role="status">checking…</span>}
                  <span className="conf-mock-add-cue" aria-hidden="true">Add</span>
                </button>
              );
            })}
            {unavailableSeats.length > 0 && (
              <details className="conf-mock-unavail">
                <summary className="mock-t conf-mock-unavail-sum">{unavailableSeats.length} can’t join ▾</summary>
                <div className="conf-mock-unavail-list">
                  {unavailableSeats.map(seat => (
                    <div className="conf-mock-unavail-item" key={`${seat.provider}/${seat.model}`} data-testid="conf-seat" data-available="false">
                      <span className="conf-mock-unavail-name">{modelName(seat)}</span>
                      <small data-testid="conf-seat-reason" title={seat.reason}>{plainSeatReason(seat.reason)}</small>
                    </div>
                  ))}
                </div>
              </details>
            )}
          </aside>

          <div className="conf-mock-main">
            <section className="conf-mock-lineup" aria-label="Lineup" data-testid="conf-lineup" onDragOver={acceptDrop} onDrop={event => drop(event, lineup.length)}>
              <ol className="conf-mock-seats">
                {lineup.map((seat, i) => {
                  const isFin = room.finalizer === i;
                  const isSelected = activeSeatIndex === i;
                  const problem = problems.find(p => p.index === i);
                  const roleText = problem ? `Can’t answer: ${problem.reason}` : isFin ? "Writes the outcome" : hasWebSearch(seat.toolsAllowed) ? "Can search the web" : `Answers ${ordinal(i + 1)}`;
                  return (
                    <li key={i} className={isSelected ? "conf-mock-seat is-selected" : "conf-mock-seat"}
                      data-testid="conf-lineup-seat" data-model={seat.model} draggable={!locked}
                      onDragOver={acceptDrop} onDrop={event => drop(event, i)}
                      onDragStart={e => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData(lineupDrag, String(i)); }}>
                      <button type="button" className="conf-mock-seat-card" data-tag={`Model ${i + 1}, ${modelName(seat)}`} title={seat.label} onClick={() => setSelectedSeat(i)} aria-pressed={isSelected}>
                        <span className="conf-mock-sun">
                          <GuestFace family={seat.family} size={128} />
                        </span>
                        <span className="mock-px conf-mock-seat-title">{i + 1} {modelName(seat)}</span>
                        <span className={isFin || problem ? "conf-mock-seat-role is-fin" : "conf-mock-seat-role"} data-problem={problem ? "true" : undefined} title={problem?.detail || undefined}>{roleText}</span>
                      </button>
                      <div className="conf-mock-seat-actions">
                        <button type="button" className="mock-t" disabled={locked || i === 0} aria-label={`Move ${modelName(seat)} earlier`} onClick={() => { move(i, i - 1); setSelectedSeat(i - 1); }}>◀</button>
                        <button type="button" className="mock-t" disabled={locked || i === lineup.length - 1} aria-label={`Move ${modelName(seat)} later`} onClick={() => { move(i, i + 1); setSelectedSeat(i + 1); }}>▶</button>
                        {!isFin && (
                          <button type="button" className="mock-t" disabled={locked} aria-pressed={isFin} aria-label={`Let ${modelName(seat)} write the outcome`} onClick={() => void edit({ finalizer: i })}>Writes outcome</button>
                        )}
                        <button type="button" className="mock-t" disabled={locked} aria-label={`Remove ${modelName(seat)}`} onClick={() => { changeLineup(indices.filter(index => index !== i)); setSelectedSeat(null); }}>Remove</button>
                      </div>
                    </li>
                  );
                })}
              </ol>
              {freeCount > 0 && (
                <p className="conf-mock-free" data-testid="conf-free-seats">
                  <span className="mock-px-kpi conf-mock-free-num">{freeCount}</span>
                  <span>{lineup.length ? "more can join." : "can join."} Click a model to add it.</span>
                </p>
              )}
            </section>

            <section className="conf-slate conf-mock-slate" ref={slatePanel} aria-label="Outcome">
              <div className="conf-mock-slate-bar">
                <button type="button" className="mock-row conf-mock-slate-head" aria-expanded={slateOpen} aria-controls={slateId} data-tag={`Outcome${slateSummary.title ? `: ${slateSummary.title}` : ""}`}
                  onClick={() => setSlateOpen(o => !o)}>
                  <span className="mock-px">Outcome</span>
                  <span className="conf-mock-slate-title">{slateSummary.title || "No outcome yet"}</span>
                  <span className="conf-mock-slate-sub">{room.slateFlagged
                    ? finalizerHitLimit
                      ? (room.slate.trim() ? "From an earlier round. The last model hit its usage limit." : "The last model hit its usage limit, so no outcome was written.")
                      : finalizerTimedOut
                        ? (room.slate.trim() ? `From an earlier round. The last model ${finalizerTimeoutClause}.` : `The last model ${finalizerTimeoutClause}, so no outcome was written.`)
                        : (room.slate.trim() ? "From an earlier round. The last round did not write a new one." : "The last round did not write one.")
                    : slateSummary.subtitle}</span>
                  <span className="conf-mock-slate-open">{slateOpen ? "Close ▴" : "Open ▾"}</span>
                </button>
                {showRetryFinalizer && (
                  <button type="button" className="mock-b1 conf-mock-decide-btn" data-testid="conf-retry-finalizer-btn"
                    disabled={locked} onClick={() => void retryFinalizer()}>
                    Try the last seat again
                  </button>
                )}
                <button ref={toInboxBtnRef} type="button" className="mock-b2 conf-mock-decide-btn" data-testid="conf-to-inbox-btn"
                  disabled={!canGraduate || creatingCards}
                  aria-expanded={inboxPreview}
                  title={!room.slate.trim() ? "No outcome yet" : slateDraft !== null && slateDraft !== room.slate ? "Save the outcome first" : "Turn this outcome into Inbox to-dos"}
                  onClick={() => {
                    if (inboxPreview) closeInboxPreview(false);
                    else { setInboxPreview(true); setShowPreviewList(false); setCardsError(""); }
                  }}>
                  Make Inbox to-dos
                </button>
                <button type="button" className="mock-b2 conf-mock-decide-btn" data-testid="conf-take-to-decide"
                  disabled={!canGraduate || takingToDecide}
                  title={!room.slate.trim() ? "No outcome yet" : slateDraft !== null && slateDraft !== room.slate ? "Save the outcome first" : "Put this outcome on the Decide page and open it"}
                  onClick={() => void takeToDecide()}>
                  Ask me to decide
                </button>
              </div>
              {inboxCardsPanel}
              <div id={slateId} className="conf-mock-slate-drawer" hidden={!slateOpen}>
                {room.slateFlagged && (
                  <p className="conf-warning">
                    {finalizerHitLimit
                      ? `${finalizerName} hit its usage limit, so no new outcome was written.${room.slate.trim() ? " The earlier outcome is kept below." : ""}`
                      : finalizerTimedOut
                        ? `${finalizerName} ${finalizerTimeoutClause}, so no new outcome was written.${room.slate.trim() ? " The earlier outcome is kept below." : ""}`
                        : `The last round ended without a new outcome from ${finalizerName}.`}{" "}
                    {showRetryFinalizer && (
                      <button type="button" className="mock-t" disabled={locked} onClick={() => void retryFinalizer()}>Try the last seat again</button>
                    )}
                  </p>
                )}
                {slateDraft === null && <div className="conf-mock-slate-read">
                  {room.slate.trim() ? <GuestMarkdown text={readableMarkdown(slateText)} /> : <p>One model writes the outcome at the end of each round. You can also write it yourself.</p>}
                  <button type="button" className="mock-b2" disabled={locked} onClick={() => setSlateDraft(room.slate)}>{room.slate.trim() ? "Edit the outcome" : "Write the outcome"}</button>
                </div>}
                <form className="conf-mock-slate-form" hidden={slateDraft === null} onSubmit={e => { e.preventDefault(); if (slateDraft !== null) void edit({ slate: slateDraft }); }}>
                  <textarea className="mock-well conf-mock-slate-area" aria-label="Outcome text" rows={5}
                    aria-describedby={slateError ? `${slateId}-error` : undefined}
                    value={slateDraft ?? room.slate} disabled={locked} onChange={e => setSlateDraft(e.target.value)} />
                  {slateError && <p id={`${slateId}-error`} className="conf-warning" role="alert">{slateError}</p>}
                  <div className="conf-mock-slate-save-row">
                    <button type="button" className="mock-t" disabled={busy} onClick={() => { setSlateDraft(null); setSlateError(""); }}>Cancel</button>
                    <button className="mock-b2" disabled={locked || slateDraft === null || slateDraft === room.slate}>Save the outcome</button>
                  </div>
                </form>
              </div>
            </section>

            <section ref={relay} className="conf-relay conf-mock-relay" aria-label="Relay chat">
              <div className="conf-relay-head">
                <h2>Relay Chat</h2>
                <div className="conf-relay-actions">
                  {running && room.relayActive !== false && <button type="button" data-testid="conf-stop" disabled={stopping} onClick={() => void stop()}>Stop</button>}
                  {running && latest && room.relayActive === false && <button type="button" className="conf-mark-interrupted" disabled={stopping} title="VibeSquad restarted during this round" onClick={event => { askedFrom.current = event.currentTarget; setAsking({ interrupt: latest.roundId }); }}>Mark interrupted</button>}
                </div>
              </div>
              {interruptAsk}
              {running && room.relayActive === false && <p className="conf-warning" role="status" data-testid="conf-orphaned">VibeSquad restarted during this round, so nobody is answering it. Mark it interrupted to use the room again. The answers so far are kept.</p>}
              {room.rounds.length === 0 && (
                <p className="conf-mock-empty-relay">No rounds yet. {lineup.length ? "Write your question below to start one." : "Click a model on the left to add it."}</p>
              )}
              {room.rounds.map((round, index) => (
                <RoundCard key={round.roundId} roomId={id} round={round} number={index + 1} current={round === latest}
                  thinking={round === latest ? thinking : undefined} mock orphaned={round === latest && running && room.relayActive === false}
                  openSeat={openReply && openReply.latestId === latest?.roundId && openReply.roundId === round.roundId ? openReply.seatIndex : undefined}
                  onSeat={seatIndex => setOpenReply(seatIndex === undefined ? undefined : { latestId: latest?.roundId, roundId: round.roundId, seatIndex })} />
              ))}
              {!running && room.rounds.length > 0 && room.slate.trim() && (
                <section className="conf-points" aria-label="Where the models agree and disagree" data-testid="conf-points">
                  {points ? ([["Where the models agree", points.agree], ["Where the models disagree", points.disagree]] as const).map(([heading, items]) => (
                    <div key={heading} data-tag={heading} data-quote={items.join("\n").slice(0, 1200) || undefined}>
                      <h3 className="mock-px">{heading}</h3>
                      {items.length ? <ul>{items.map((item, i) => <li key={i}><GuestMarkdown text={item} /></li>)}</ul> : <p>Nothing listed.</p>}
                    </div>
                  )) : <p>This outcome has no list of where the models agree and disagree. Open it above to read it. The next round’s outcome will list both.</p>}
                </section>
              )}
              {running && showJump && <button type="button" className="conf-jump mock-b1" onClick={() => {
                follow.current.paused = false;
                setShowJump(false);
                scrollToLatest();
              }}>Jump to latest ↓</button>}
            </section>

            <footer className="conf-mock-composer-wrap">
              {problems.length > 0 && (
                <div className="conf-mock-problem" role="status" data-testid="conf-seat-problem">
                  <span>{problemNames} can’t answer right now, so a round can’t start with {problems.length === 1 ? "this model" : "these models"}.</span>
                  <button type="button" className="mock-b2" disabled={locked} onClick={() => {
                    setSelectedSeat(null);
                    changeLineup(indices.filter(i => !problems.some(p => p.index === i)));
                  }}>Take {problems.length === 1 ? "it" : "them"} out</button>
                  <button type="button" className="mock-t" onClick={() => setSeatsCheck(n => n + 1)}>Check again</button>
                </div>
              )}
              {showComposer ? (
                <>
                  <div className="mock-well conf-mock-composer-well">
                    <ConferencePitchComposer roomId={id} lineup={lineup} seats={seats} pending={pending} locked={locked} imgBusy={imgBusy}
                      imageError={imageError} pitchError={pitchError} imageBlock={imageBlock} mock
                      cannotStart={problems.length ? `${problemNames} can’t answer right now` : ""}
                      onImageError={setImageError} onSaveDraft={saveDraft} onPitch={message => void pitch(message)}
                      onAddImages={files => void addImages(files)} onRemoveImage={image => void removeImage(image)} />
                  </div>
                  <p className="conf-mock-token-note" data-testid="conf-mock-token-note">
                    <span>Next round: {lineup.length} {lineup.length === 1 ? "model" : "models"}{nextChars > 0 && lineup.length > 0 ? `, context docs add about ${nextTokEstimate} tokens` : ""}</span>
                    {latestTotals && latestTotals.replies > 0 && (
                      <span className="conf-mock-total-note">
                        {latestTotals.tokens.toLocaleString()} tokens used{roomCostText ? ` · ${roomCostText}` : ""}
                      </span>
                    )}
                    {canCollapseComposer && (
                      <button type="button" className="mock-t conf-mock-collapse-composer" data-testid="conf-collapse-composer" onClick={() => setComposerOpen(false)}>
                        Back to chat row
                      </button>
                    )}
                  </p>
                </>
              ) : (
                <div className="conf-mock-chat-row" data-testid="conf-mock-chat-row">
                  <button type="button" className="mock-b1 conf-mock-continue-chat" data-testid="conf-continue-chat" onClick={continueInChat}>
                    Continue in chat
                  </button>
                  <button type="button" className="mock-t conf-mock-write-here" data-testid="conf-write-here" onClick={() => setComposerOpen(true)}>
                    Write here
                  </button>
                </div>
              )}
            </footer>
          </div>
        </div>
        )}
        {contextOpen && (
          <>
            {contextNarrow && (
              <div ref={contextBackdropRef} className="conf-mock-context-backdrop" data-testid="conf-context-backdrop"
                aria-hidden="true" onClick={() => closeContext(true)} />
            )}
            <div ref={contextDrawerRef} id={contextPanelId}
              className="conf-mock-context-drawer"
              data-testid="conf-context-drawer"
              data-placement={contextNarrow ? "sheet" : "popover"}
              data-owns-escape="true"
              role="dialog"
              aria-modal={contextNarrow ? true : undefined}
              aria-label="Context"
              tabIndex={-1}
              style={!contextNarrow && contextRect ? {
                top: `${contextRect.top}px`,
                left: `${contextRect.left}px`,
                width: `${contextRect.width}px`,
                maxHeight: `${contextRect.maxHeight}px`,
              } : undefined}>
              <div className="conf-mock-context-head">
                <span className="conf-mock-context-title">
                  Context <span className="conf-context-meta">({docsCount})</span>
                </span>
                <button type="button" className="mock-t conf-mock-context-close"
                  data-testid="conf-context-close" aria-label="Close context"
                  onClick={() => closeContext(true)}>
                  Close
                </button>
              </div>
              <div className="conf-mock-context-body">
                <ContextShelf room={room} locked={locked} mutate={mutateDocs} forceOpen embedded />
              </div>
            </div>
          </>
        )}
      </section>
    );
  }

  return (
    <>
      <div className="conf-room-tools">
        {rename === null ? <button onClick={() => setRename(room.title)} disabled={locked}>Rename room</button> :
          <form onSubmit={e => { e.preventDefault(); void edit({ title: rename.trim() }); }}>
            <input autoFocus aria-label="Room name" maxLength={200} value={rename} onChange={e => setRename(e.target.value)} />
            <button disabled={locked || !rename.trim()}>Save name</button>
            <button type="button" onClick={() => setRename(null)}>Cancel</button>
          </form>}
        {room.archived ? (
          <button disabled={locked} onClick={() => void edit({ archived: false })}>Restore room</button>
        ) : (
          <button disabled={locked} onClick={event => { askedFrom.current = event.currentTarget; setAsking("archive"); }}>Archive room</button>
        )}
        {showRetryFinalizer && (
          <button type="button" data-testid="conf-retry-finalizer-btn" disabled={locked} onClick={() => void retryFinalizer()}>Try the last seat again</button>
        )}
        <button ref={toInboxBtnRef} type="button" data-testid="conf-to-inbox-btn" disabled={!canGraduate || creatingCards} aria-expanded={inboxPreview} onClick={() => {
          if (inboxPreview) closeInboxPreview(false);
          else { setInboxPreview(true); setShowPreviewList(false); setCardsError(""); }
        }}>Make Inbox to-dos</button>
        <button type="button" data-testid="conf-graduate-btn" disabled={!canGraduate} onClick={() => void graduate()}>Graduate to RiffBot</button>
        {graduated && canGraduate && <span role="status" data-testid="conf-graduate-status">Sent to RiffBot</span>}
        <ConferenceViewSwitch mode={viewMode} onChange={changeViewMode} />
      </div>
      {room.archived && (
        <div className="conf-archived-banner" data-testid="conf-archived-banner" role="status">
          <span>Archived room — hidden from the room list, still editable</span>
          <button type="button" data-testid="conf-bring-back-btn" disabled={locked} onClick={() => void edit({ archived: false })}>Bring back</button>
        </div>
      )}
      {inboxCardsPanel}
      {archiveAsk}
      {error && <p className="conf-warning" role="alert">{error}</p>}
      {viewMode === "changes" ? (
        <ConferenceChanges room={room} locked={locked} />
      ) : (
      <div className="conf-layout">
        <aside className="conf-panel conf-tray">
          <h2>Seat Tray</h2>
          {seatsError && <p className="conf-warning" role="alert">{seatsError}</p>}
          {seats.map((seat, index) => {
            const icon = providerIcons(seat.provider);
            const enabled = seat.available && !locked && lineup.length < MAX_LINEUP;
            return (
              <div className="conf-seat" data-testid="conf-seat" data-available={seat.available} data-pending={seat.pending ? "true" : undefined} key={`${seat.provider}/${seat.model}`} draggable={enabled}
                onDragStart={e => { e.dataTransfer.effectAllowed = "copy"; e.dataTransfer.setData(trayDrag, String(index)); }}>
                <span className="conf-provider" title={icon.name} aria-label={icon.name}>{icon.symbol}</span>
                <GuestFace family={seat.family} size={32} />
                <div className="conf-seat-label"><strong>{seat.label}</strong>
                  <SearchBadge toolsAllowed={seat.toolsAllowed} />
                  {seat.pending ? <small data-testid="conf-seat-reason" role="status">Checking…</small>
                    : seat.available && seat.almostUsedUp ? <small data-testid="conf-seat-almost-used-up">almost used up</small>
                    : !seat.available && <small data-testid="conf-seat-reason">{seat.reason || "Unavailable"}</small>}
                </div>
                <button disabled={!enabled} aria-label={`Add ${seat.label}`} onClick={() => changeLineup(indices, seat)}>+ Add</button>
              </div>
            );
          })}
        </aside>
        <div className="conf-center">
          <section className="conf-panel conf-slate" ref={slatePanel}>
            <button type="button" className="conf-slate-toggle" aria-expanded={slateOpen} aria-controls={slateId}
              onClick={() => setSlateOpen(!slateOpen)}>
              <span aria-hidden="true">{slateOpen ? "▾" : "▸"}</span>
              Room Slate
              {!slateOpen && <span className="conf-preview">{room.slateFlagged ? "Finalizer warning" : room.slate}</span>}
            </button>
            <div id={slateId} hidden={!slateOpen}>
              {room.slateFlagged && <p className="conf-warning">{finalizerHitLimit
                ? `Finalizer hit its usage limit, so no new outcome was written.${room.slate.trim() ? " Previous outcome kept." : ""}`
                : finalizerTimedOut
                  ? `Finalizer ${finalizerTimeoutClause}, so no new outcome was written.${room.slate.trim() ? " Previous outcome kept." : ""}`
                  : "Finalizer did not return a valid slate block; previous slate kept"}</p>}
              <form onSubmit={e => { e.preventDefault(); if (slateDraft !== null) void edit({ slate: slateDraft }); }}>
                <textarea aria-label="Room Slate" rows={4} aria-describedby={slateError ? `${slateId}-error` : undefined} value={slateDraft ?? room.slate} disabled={locked} onChange={e => setSlateDraft(e.target.value)} />
                {slateError && <p id={`${slateId}-error`} className="conf-warning" role="alert">{slateError}</p>}
                <button disabled={locked || slateDraft === null || slateDraft === room.slate}>Save slate</button>
              </form>
            </div>
          </section>
          <section className="conf-panel conf-lineup" aria-label="Lineup" data-testid="conf-lineup" onDragOver={acceptDrop} onDrop={event => drop(event, lineup.length)}>
            <div className="conf-lineup-heading">
              <h2>Lineup ({lineup.length}/{MAX_LINEUP})</h2>
              {lineup.length > 0 && <span className="conf-finalizer-hint">★ = Finalizer</span>}
            </div>
            {!lineup.length && <p>Add a seat to start.</p>}
            <ol>
              {lineup.map((seat, i) => (
                <li key={i} data-testid="conf-lineup-seat" data-model={seat.model} draggable={!locked} onDragOver={acceptDrop} onDrop={event => drop(event, i)}
                  onDragStart={e => { e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData(lineupDrag, String(i)); }}>
                  <span className="conf-number">{i + 1}</span><GuestFace family={seat.family} size={28} />
                  <div className="conf-seat-label"><strong>{seat.label}</strong><SearchBadge toolsAllowed={seat.toolsAllowed} /></div>
                  <div className="conf-chip-actions">
                    <button disabled={locked} aria-pressed={room.finalizer === i} aria-label={`Make seat ${i + 1} the Finalizer`} title="Finalizer" onClick={() => void edit({ finalizer: i })}>★</button>
                    <button disabled={locked || i === 0} aria-label={`Move seat ${i + 1} earlier`} onClick={() => move(i, i - 1)}>↑</button>
                    <button disabled={locked || i === lineup.length - 1} aria-label={`Move seat ${i + 1} later`} onClick={() => move(i, i + 1)}>↓</button>
                    <button disabled={locked} aria-label={`Remove seat ${i + 1}`} onClick={() => changeLineup(indices.filter(index => index !== i))}>×</button>
                  </div>
                </li>
              ))}
            </ol>
          </section>
          <ContextShelf room={room} locked={locked} mutate={mutateDocs} />
          <section ref={relay} className="conf-panel conf-relay" aria-label="Relay chat">
            <div className="conf-relay-head">
              <h2>Relay Chat</h2>
              <div className="conf-relay-actions">
                {running && <button type="button" data-testid="conf-stop" disabled={stopping} onClick={() => void stop()}>Stop</button>}
                {running && latest && room.relayActive === false && <button type="button" className="conf-mark-interrupted" disabled={stopping} title="VibeSquad restarted during this round" onClick={event => { askedFrom.current = event.currentTarget; setAsking({ interrupt: latest.roundId }); }}>Mark interrupted</button>}
              </div>
            </div>
            {interruptAsk}
            {room.rounds.map((round, index) => (
              <RoundCard key={round.roundId} roomId={id} round={round} number={index + 1} current={round === latest}
                thinking={round === latest ? thinking : undefined}
                orphaned={round === latest && running && room.relayActive === false}
                openSeat={openReply && openReply.latestId === latest?.roundId && openReply.roundId === round.roundId ? openReply.seatIndex : undefined}
                onSeat={seatIndex => setOpenReply(seatIndex === undefined ? undefined : { latestId: latest?.roundId, roundId: round.roundId, seatIndex })} />
            ))}
            {running && showJump && <button type="button" className="conf-jump" onClick={() => {
              follow.current.paused = false;
              setShowJump(false);
              scrollToLatest();
            }}>Jump to latest ↓</button>}
            <ConferencePitchComposer roomId={id} lineup={lineup} seats={seats} pending={pending} locked={locked} imgBusy={imgBusy}
              imageError={imageError} pitchError={pitchError} imageBlock={imageBlock}
              onImageError={setImageError} onSaveDraft={saveDraft} onPitch={message => void pitch(message)}
              onAddImages={files => void addImages(files)} onRemoveImage={image => void removeImage(image)} />
          </section>
          <footer className="conf-usage">
            <UsageLine label="Latest round" rounds={latest ? [latest] : []} />
            <UsageLine label="Room total" rounds={room.rounds} />
          </footer>
        </div>
      </div>
      )}
    </>
  );
}
