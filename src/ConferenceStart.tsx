import { useEffect, useRef, useState } from "react";
import { hasWebSearch } from "./councilAsk";
import { conference, MAX_LINEUP, type Room, type RoomSummary, type Seat, type TraySeat } from "./conferenceRoomClient";
import { filterRooms, modelName, plainRoomError, topicTitle, unavailableGroups, unavailableLine, visibleUnavailableSeats } from "./conferenceRoomLogic";
import { watchSeats } from "./seatWatch";

const errorText = (error: unknown) => plainRoomError(error instanceof Error ? error.message : String(error));
const seatKey = (seat: Pick<Seat, "provider" | "model">) => `${seat.provider}/${seat.model}`;

/** Start a conference from one page: a topic, the models that answer it in order, then Start. */
export function ConferenceStartForm({ squad, lastLineup, onCreated, onCancel }: {
  squad: string;
  /** Models from the newest room: preselected when they can answer now. */
  lastLineup: Seat[];
  /** `problem`: the room exists but its first round did not start. */
  onCreated: (room: Room, problem?: string) => void;
  onCancel?: () => void;
}) {
  const [topic, setTopic] = useState("");
  const [seats, setSeats] = useState<TraySeat[]>();
  const [seatsError, setSeatsError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [picked, setPicked] = useState<string[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const topicBox = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    setSeatsError("");
    return watchSeats(signal => conference.seats(signal), {
      onReply: reply => { setSeats(reply.seats); setSeatsError(""); },
      onError: cause => setSeatsError(errorText(cause)),
      onGiveUp: () => setSeatsError("Some models are still being checked."),
    });
  }, [attempt]);

  const ready = seats?.filter(seat => seat.available) ?? [];
  const pending = seats?.filter(seat => seat.pending) ?? [];
  const wanted = picked ?? [...new Set(lastLineup.map(seatKey))];
  // A model that stopped being available since it was picked drops out here, before anything starts.
  const lineup = wanted.flatMap(key => ready.find(seat => seatKey(seat) === key) ?? []);
  const unavailable = seats ? visibleUnavailableSeats(seats, lastLineup) : [];

  function toggle(seat: TraySeat) {
    const keys = lineup.map(seatKey);
    const key = seatKey(seat);
    setPicked(keys.includes(key) ? keys.filter(k => k !== key) : keys.length < MAX_LINEUP ? [...keys, key] : keys);
  }

  async function create(start: boolean) {
    if (lock.current) return;
    const text = topic.trim();
    if (start && !text) return topicBox.current?.focus();
    if (start && !lineup.length) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const { room } = await conference.create({ squad, title: topicTitle(text), lineup, ...(text ? { draftPitch: text } : {}) });
      if (!start) return onCreated(room);
      try {
        const { room: started } = await conference.pitch(room.id, text);
        onCreated(started);
      } catch (cause) {
        // The room and its topic are saved, so open it with the reason instead of making a second one on retry.
        onCreated(room, `The first round did not start: ${errorText(cause)}`);
      }
    } catch (cause) {
      setError(errorText(cause));
      setAttempt(n => n + 1);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }

  return (
    <form className="conf-start" data-testid="conf-start" data-owns-escape={onCancel ? "" : undefined} onSubmit={e => { e.preventDefault(); void create(true); }}
      onKeyDown={e => { if (e.key === "Escape" && onCancel && !busy) { e.preventDefault(); e.stopPropagation(); onCancel(); } }}>
      <h2 className="mock-px">Start a conference</h2>
      <label className="conf-start-label" htmlFor="conf-start-topic">What should the models talk about?</label>
      <textarea id="conf-start-topic" ref={topicBox} className="mock-well" autoFocus rows={5} value={topic} disabled={busy}
        placeholder="Write the question or idea. The first line becomes the room name." onChange={e => setTopic(e.target.value)} />
      <fieldset disabled={busy}>
        <legend className="conf-start-label">Who answers? They speak in the order you pick them, and the last one writes the outcome.</legend>
        {!seats && !seatsError && <p role="status">Checking which models can answer…</p>}
        {seatsError && <p className="conf-warning" role="alert">{seatsError}{" "}
          <button type="button" className="mock-t" onClick={() => setAttempt(n => n + 1)}>Check again</button></p>}
        <div className="conf-start-seats">
          {ready.map(seat => {
            const at = lineup.indexOf(seat);
            return (
              <button key={seatKey(seat)} type="button" className="conf-start-seat" data-testid="conf-start-seat" aria-pressed={at >= 0}
                disabled={busy || (at < 0 && lineup.length >= MAX_LINEUP)} onClick={() => toggle(seat)}>
                <span className="conf-start-num" aria-hidden="true">{at >= 0 ? at + 1 : "+"}</span>
                <span title={seat.label}>{modelName(seat)}</span>
                {hasWebSearch(seat.toolsAllowed) && <small>web search</small>}
                {seat.almostUsedUp && <small data-testid="conf-seat-almost-used-up">almost used up</small>}
                {at >= 0 && at === lineup.length - 1 && <small>writes the outcome</small>}
              </button>
            );
          })}
          {pending.map(seat => <span key={seatKey(seat)} className="conf-start-off" role="status">{modelName(seat)}: checking…</span>)}
        </div>
        {seats && !ready.length && !pending.length && (
          <p className="conf-warning" role="status" data-testid="conf-start-none">No model can answer right now. You can save the topic and start it later.</p>
        )}
        {unavailable.length > 0 && (
          <details className="conf-start-unavail" data-testid="conf-start-unavailable">
            <summary>{unavailableLine(unavailable)}</summary>
            <ul>{unavailableGroups(unavailable).map(({ reason, names }) => <li key={reason}><strong>{reason}:</strong> {names.join(", ")}</li>)}</ul>
          </details>
        )}
      </fieldset>
      {error && <p className="conf-warning" role="alert">{error}</p>}
      <div className="conf-start-actions">
        <button className="mock-b1" disabled={busy || !lineup.length || !topic.trim()}>
          {busy ? "Starting…" : "Start conference"}
        </button>
        <button type="button" className="mock-t" disabled={busy || !topic.trim()} onClick={() => void create(false)}>Save for later</button>
        {onCancel && <button type="button" className="mock-t" disabled={busy} onClick={onCancel}>Cancel</button>}
        <span className="conf-start-hint">{!topic.trim() ? "Write a topic first." : !lineup.length ? "Pick at least one model." : `${lineup.length} ${lineup.length === 1 ? "model answers" : "models answer"} once each.`}</span>
      </div>
    </form>
  );
}

/** Archived rooms for this project, each with a way back. Loads when opened. */
export function ArchivedRooms({ squad, onRestored }: { squad: string; onRestored: (room: Room) => void }) {
  const [rooms, setRooms] = useState<RoomSummary[]>();
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const abort = new AbortController();
    setError("");
    conference.list(squad, abort.signal, true)
      .then(({ rooms }) => setRooms(rooms.filter(room => room.archived).reverse()))
      .catch(cause => { if (!abort.signal.aborted) setError(errorText(cause)); });
    return () => abort.abort();
  }, [open, squad]);

  async function restore(id: string) {
    if (busy) return;
    setBusy(id);
    setError("");
    try { onRestored((await conference.edit(id, { archived: false })).room); }
    catch (cause) { setError(errorText(cause)); }
    finally { setBusy(""); }
  }

  const shown = rooms ? filterRooms(rooms, query) : [];

  return (
    <details className="conf-archived" data-testid="conf-archived" onToggle={e => setOpen(e.currentTarget.open)}>
      <summary className="mock-t">Archived rooms ▾</summary>
      {error ? <p className="conf-warning" role="alert">{error}</p> : !rooms ? <p role="status">Loading…</p>
        : !rooms.length ? <p>No archived rooms.</p>
        : (
          <>
            <input type="search" className="conf-room-search" data-testid="conf-archived-search"
              aria-label="Search archived rooms" placeholder="Search archived rooms…" value={query}
              onChange={e => setQuery(e.target.value)} />
            {!shown.length ? <p className="conf-room-search-empty">No archived rooms match.</p> : (
              <ul>{shown.map(room => (
                <li key={room.id}>
                  <span title={room.title}>{room.title}</span>
                  <button type="button" className="mock-t" aria-label={`Bring back ${room.title}`} disabled={!!busy} onClick={() => void restore(room.id)}>Bring back</button>
                </li>
              ))}</ul>
            )}
          </>
        )}
    </details>
  );
}
