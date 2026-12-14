import { hasWebSearch, WEB_SEARCH_LABEL } from "./councilAsk";
import { useEffect, useRef, useState, type DragEvent } from "react";
import { GuestFace, GuestMarkdown } from "./CouncilGuestCard";
import { providerIcons } from "./profiles";
import { conference, MAX_LINEUP, summarizeUsage, type Room, type RoomEdit, type Round, type Seat, type TraySeat } from "./conferenceRoomClient";
import "./ConferenceRoom.css";

type Squad = { id: string; name: string };
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function ConferenceRoom({ squad, squads, onSquad, onExit }: {
  squad: string; squads: Squad[]; onSquad: (id: string) => void; onExit: () => void;
}) {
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
      <SquadRooms key={squad} squad={squad} />
    </main>
  );
}

function SquadRooms({ squad }: { squad: string }) {
  const [rooms, setRooms] = useState<{ id: string; title: string }[] | null>(null);
  const [selected, setSelected] = useState("");
  const [title, setTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    const abort = new AbortController();
    conference.list(squad, abort.signal).then(({ rooms }) => {
      setRooms(rooms);
      const requested = new URLSearchParams(window.location.search).get("room");
      setSelected(rooms.find(room => room.id === requested)?.id ?? rooms[0]?.id ?? "");
    }).catch(error => { if (!abort.signal.aborted) setError(errorText(error)); });
    return () => abort.abort();
  }, [squad]);

  async function create() {
    setCreating(true);
    setError("");
    try {
      const { room } = await conference.create(squad, title.trim() || "Conference");
      setRooms(old => [...(old ?? []), room]);
      setSelected(room.id);
      setTitle("");
    } catch (error) { setError(errorText(error)); }
    finally { setCreating(false); }
  }

  function update(room: Room) {
    if (room.archived) {
      const remaining = rooms?.filter(item => item.id !== room.id) ?? [];
      setRooms(remaining);
      setSelected(current => current === room.id ? remaining[0]?.id ?? "" : current);
    } else setRooms(old => old?.map(item => item.id === room.id ? { id: room.id, title: room.title } : item) ?? null);
  }

  return (
    <>
      <nav className="conf-rooms" aria-label="Squad rooms">
        <label>Room <select value={selected} disabled={!rooms?.length} onChange={e => setSelected(e.target.value)}>
          {!rooms?.length && <option value="">{rooms ? "No rooms" : "Loading rooms…"}</option>}
          {rooms?.map(room => <option key={room.id} value={room.id}>{room.title}</option>)}
        </select></label>
        <form onSubmit={e => { e.preventDefault(); void create(); }}>
          <input aria-label="New room name" placeholder="New room name" value={title} maxLength={200} onChange={e => setTitle(e.target.value)} />
          <button disabled={!rooms || creating}>Create room</button>
        </form>
      </nav>
      {error && <p className="conf-warning" role="alert">{error}</p>}
      {selected ? <RoomWorkspace key={selected} id={selected} onEdit={update} /> : rooms && <p className="conf-empty">Create a room to assemble your lineup.</p>}
    </>
  );
}

function SearchBadge({ toolsAllowed }: { toolsAllowed?: string[] }) {
  return hasWebSearch(toolsAllowed) ? <span className="conf-search-badge">{WEB_SEARCH_LABEL}</span> : null;
}

const replyLabels = { ok: "Answered", timeout: "Timed out", error: "Failed" };
const roundLabels = { running: "Running", done: "Complete", stopped: "Stopped" };
const trayDrag = "application/x-vs-conference-seat";
const lineupDrag = "application/x-vs-conference-lineup";

function UsageLine({ label, rounds }: { label: string; rounds: Round[] }) {
  const { tokens, cost, priced, replies } = summarizeUsage(rounds);
  const amount = cost.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 6 });
  const costLabel = priced ? `${amount}${priced < replies ? " (partial)" : ""}` : replies ? "cost unavailable" : amount;
  return <span><strong>{label}</strong> {tokens.toLocaleString()} tokens · {costLabel}</span>;
}

function RoomWorkspace({ id, onEdit }: { id: string; onEdit: (room: Room) => void }) {
  const [room, setRoom] = useState<Room | null>(null);
  const [seats, setSeats] = useState<TraySeat[]>([]);
  const [seatsError, setSeatsError] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [graduated, setGraduated] = useState(false);
  const [pitching, setPitching] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [message, setMessage] = useState("");
  const [slateDraft, setSlateDraft] = useState<string | null>(null);
  const [rename, setRename] = useState<string | null>(null);
  const lock = useRef(false);
  const latest = room?.rounds.at(-1);
  const running = latest?.status === "running";
  const poll = running || pitching;

  useEffect(() => {
    const abort = new AbortController();
    conference.seats(abort.signal).then(({ seats }) => setSeats(seats))
      .catch(error => { if (!abort.signal.aborted) setSeatsError(errorText(error)); });
    return () => abort.abort();
  }, []);

  useEffect(() => {
    const abort = new AbortController();
    conference.get(id, abort.signal).then(({ room }) => setRoom(room))
      .catch(error => { if (!abort.signal.aborted) setError(errorText(error)); });
    return () => abort.abort();
  }, [id]);

  useEffect(() => {
    if (!poll) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function refresh() {
      try {
        const { room } = await conference.get(id, abort.signal);
        if (!abort.signal.aborted) setRoom(room);
      } catch (error) {
        if (!abort.signal.aborted) setError(errorText(error));
      } finally {
        if (!abort.signal.aborted) timer = setTimeout(refresh, 400);
      }
    }
    void refresh();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [id, poll]);

  if (!room) return <p className="conf-empty" role={error ? "alert" : "status"}>{error || "Loading room…"}</p>;
  const { lineup, finalizer, finalizerPinned } = room;
  const locked = running || pitching || stopping || busy;

  const canGraduate = !locked && !!room.slate.trim() && (slateDraft === null || slateDraft === room.slate);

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

  async function edit(patch: RoomEdit) {
    if (locked || lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      const { room } = await conference.edit(id, patch);
      setRoom(room);
      if (patch.title !== undefined || patch.archived) onEdit(room);
      if (patch.slate !== undefined) setSlateDraft(null);
      if (patch.title !== undefined || patch.slate !== undefined) setGraduated(false);
      if (patch.title !== undefined) setRename(null);
    } catch (error) { setError(errorText(error)); }
    finally { setBusy(false); lock.current = false; }
  }

  async function pitch() {
    if (locked || lock.current || !lineup.length || !message.trim()) return;
    lock.current = true;
    setGraduated(false);
    setPitching(true);
    setError("");
    setMessage("");
    try {
      const { room } = await conference.pitch(id, message.trim());
      setRoom(room);
    } catch (error) {
      setMessage(message);
      setError(errorText(error));
    }
    finally { setPitching(false); lock.current = false; }
  }

  async function stop() {
    setStopping(true);
    setError("");
    try { await conference.stop(id); }
    catch (error) { setError(errorText(error)); }
    finally { setStopping(false); }
  }

  function changeLineup(indices: number[], added?: Seat, at = indices.length) {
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

  const thinking = running && latest ? lineup[latest.replies.length] : undefined;
  return (
    <>
      <div className="conf-room-tools">
        {rename === null ? <button onClick={() => setRename(room.title)} disabled={locked}>Rename room</button> :
          <form onSubmit={e => { e.preventDefault(); void edit({ title: rename.trim() }); }}>
            <input autoFocus aria-label="Room name" maxLength={200} value={rename} onChange={e => setRename(e.target.value)} />
            <button disabled={locked || !rename.trim()}>Save name</button>
            <button type="button" onClick={() => setRename(null)}>Cancel</button>
          </form>}
        <button disabled={locked} onClick={() => { if (window.confirm(`Archive “${room.title}”?`)) void edit({ archived: true }); }}>Archive room</button>
        <button type="button" data-testid="conf-graduate-btn" disabled={!canGraduate} onClick={graduate}>Graduate to RiffBot</button>
        {graduated && canGraduate && <span role="status" data-testid="conf-graduate-status">Sent to RiffBot</span>}
      </div>
      {error && <p className="conf-warning" role="alert">{error}</p>}
      <div className="conf-layout">
        <aside className="conf-panel conf-tray">
          <h2>Seat Tray</h2>
          {seatsError && <p className="conf-warning" role="alert">{seatsError}</p>}
          {seats.map((seat, index) => {
            const icon = providerIcons(seat.provider);
            const enabled = seat.available && !locked && lineup.length < MAX_LINEUP;
            return (
              <div className="conf-seat" data-testid="conf-seat" data-available={seat.available} key={`${seat.provider}/${seat.model}`} draggable={enabled}
                onDragStart={e => { e.dataTransfer.effectAllowed = "copy"; e.dataTransfer.setData(trayDrag, String(index)); }}>
                <span className="conf-provider" title={icon.name} aria-label={icon.name}>{icon.symbol}</span>
                <GuestFace family={seat.family} size={32} />
                <div className="conf-seat-label"><strong>{seat.label}</strong>
                  <SearchBadge toolsAllowed={seat.toolsAllowed} />
                  {!seat.available && <small data-testid="conf-seat-reason">{seat.reason || "Unavailable"}</small>}
                </div>
                <button disabled={!enabled} aria-label={`Add ${seat.label}`} onClick={() => changeLineup(indices, seat)}>+ Add</button>
              </div>
            );
          })}
        </aside>
        <div className="conf-center">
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
          <details className="conf-panel conf-slate">
            <summary>Room Slate {room.slateFlagged && <span className="conf-warning">Finalizer did not return a valid slate block; previous slate kept</span>}</summary>
            <form onSubmit={e => { e.preventDefault(); if (slateDraft !== null) void edit({ slate: slateDraft }); }}>
              <textarea aria-label="Room Slate" rows={4} maxLength={3200} value={slateDraft ?? room.slate} disabled={locked} onChange={e => setSlateDraft(e.target.value)} />
              <button disabled={locked || slateDraft === null || slateDraft === room.slate}>Save slate</button>
            </form>
          </details>
          <section className="conf-panel conf-relay" aria-label="Relay chat">
            <h2>Relay Chat</h2>
            {room.rounds.map((round, index) => (
              <section key={round.roundId} aria-label={`Round ${index + 1}`} data-testid="conf-round">
                <div className="conf-round-head"><h3>Round {index + 1}</h3><span>{roundLabels[round.status]}</span></div>
                <article className="conf-pitch"><strong>Owner</strong><p>{round.owner}</p></article>
                {round.replies.map(reply => (
                  <article className="conf-reply" data-testid="conf-reply" data-model={reply.seat.model} key={reply.seatIndex}>
                    <header>
                      <GuestFace family={reply.seat.family} size={32} />
                      <div className="conf-seat-label"><strong>{reply.seat.label}</strong><SearchBadge toolsAllowed={reply.toolsAllowed ?? reply.seat.toolsAllowed} /></div>
                      <span>{replyLabels[reply.status]}</span>
                    </header>
                    {reply.status === "ok" ? <GuestMarkdown text={reply.text} /> : reply.error && <p>{reply.error}</p>}
                  </article>
                ))}
                {round === latest && thinking && <article className="conf-reply" role="status">
                  <header><GuestFace family={thinking.family} size={32} /><strong>{thinking.label}</strong><span className="conf-thinking">thinking…</span></header>
                </article>}
              </section>
            ))}
            <form onSubmit={e => { e.preventDefault(); void pitch(); }}>
              <textarea aria-label="Pitch" placeholder="Pitch to the room…" rows={3} maxLength={4000} value={message} disabled={locked || !lineup.length} onChange={e => setMessage(e.target.value)} />
              <button className="conf-primary" disabled={locked || !lineup.length || !message.trim()}>Pitch</button>
              {running && <button type="button" disabled={stopping} onClick={() => void stop()}>Stop</button>}
            </form>
          </section>
          <footer className="conf-usage">
            <UsageLine label="Latest round" rounds={latest ? [latest] : []} />
            <UsageLine label="Room total" rounds={room.rounds} />
          </footer>
        </div>
      </div>
    </>
  );
}
