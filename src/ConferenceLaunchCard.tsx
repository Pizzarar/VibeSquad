import { createContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  canSendConferenceReply,
  checkConferenceRoomSquad,
  conferenceCardStatusLine,
  conferenceOutcomePreview,
  formatUnavailableSeat,
  isSafeRoomId,
  resolveConferenceSeats,
  shouldPollConferenceCard,
  type ConferenceLaunchSpec,
} from "./conferenceLaunch";
import { conference, conferenceLaunchRooms, type Room, type TraySeat } from "./conferenceRoomClient";
import { sharedSeatLoader, watchSeats } from "./seatWatch";

export const ConferenceLaunchContext = createContext<{
  squad: string;
  openConference: (roomId: string, squad: string) => void;
} | null>(null);

// Share the in-flight GET across cards and StrictMode mounts. A later visit refreshes availability. idea-2923 round 5 M2:
// each card's watcher gives its GET a deadline; once every card has dropped a hung GET it is aborted, so Retry seats or a
// remount starts a fresh one.
const liveSeats = sharedSeatLoader(signal => conference.seats(signal));
const CARD_POLL_MS = 1500;

// Multiple panes can show the same message. Lock synchronously, before awaiting the POST.
const creating = new Set<string>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const notify = () => listeners.forEach(listener => listener());
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function ConferenceLaunchCard({ id, spec, squad, openConference }: {
  id: string;
  spec: ConferenceLaunchSpec;
  squad: string;
  openConference: (roomId: string) => void;
}) {
  const state = useSyncExternalStore(subscribe, () => creating.has(id) ? "creating" : conferenceLaunchRooms.get(id));
  const busy = state === "creating";
  const fromFence = Boolean(spec.room);
  const roomId = state === "dismissed" || busy ? undefined : (spec.room ?? state);
  const invalidRoomId = Boolean(roomId && !isSafeRoomId(roomId));
  const validRoomId = roomId && !invalidRoomId ? roomId : undefined;
  const cardRef = useRef<HTMLElement | null>(null);

  const [seats, setSeats] = useState<TraySeat[]>();
  const [loadError, setLoadError] = useState("");
  const [gaveUp, setGaveUp] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");

  const [room, setRoom] = useState<Room | null>(null);
  const [roomError, setRoomError] = useState("");
  const [roomRejected, setRoomRejected] = useState("");
  const [roomAttempt, setRoomAttempt] = useState(0);
  const [replyText, setReplyText] = useState(() => fromFence ? (spec.pitch ?? "") : "");
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState("");
  const [visible, setVisible] = useState(true);
  const [tabVisible, setTabVisible] = useState(() => typeof document === "undefined" || document.visibilityState === "visible");

  const watchingSeats = state !== "dismissed" && !fromFence && !roomId && spec.seats.length > 0;
  useEffect(() => {
    if (!watchingSeats) return;
    setLoadError("");
    setGaveUp(false);
    // idea-2923 round 4 M1: re-fetch while a requested seat's availability check is pending, so a cold probe never
    // leaves a requested seat out of the room.
    return watchSeats(signal => liveSeats(signal), {
      onReply: reply => setSeats(reply.seats),
      onError: error => setLoadError(errorText(error)),
      onGiveUp: () => setGaveUp(true),
    });
  }, [attempt, watchingSeats]);

  useEffect(() => {
    if (!validRoomId || state === "dismissed") return;
    const onVis = () => setTabVisible(document.visibilityState === "visible");
    if (typeof document !== "undefined") {
      setTabVisible(document.visibilityState === "visible");
      document.addEventListener("visibilitychange", onVis);
    }
    const el = cardRef.current;
    let observer: IntersectionObserver | undefined;
    if (el && typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(entries => {
        const entry = entries[0];
        if (entry) setVisible(entry.isIntersecting);
      });
      observer.observe(el);
    }
    return () => {
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVis);
      observer?.disconnect();
    };
  }, [validRoomId, state]);

  const latestStatus = room?.rounds.at(-1)?.status;
  const activePoll = shouldPollConferenceCard({ status: latestStatus, visible, tabVisible, rejected: Boolean(roomRejected) });

  useEffect(() => {
    if (!validRoomId || state === "dismissed" || roomRejected) return;
    if (!visible || !tabVisible) return;
    if (room && room.id === validRoomId && !activePoll) return;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function refresh() {
      try {
        const { room: fetched } = await conference.get(validRoomId!, abort.signal);
        if (abort.signal.aborted) return;
        const mismatch = checkConferenceRoomSquad(fetched, squad, fromFence);
        if (mismatch) {
          setRoom(null);
          setRoomRejected(mismatch);
          setRoomError("");
          return;
        }
        setRoomRejected("");
        setRoomError("");
        setRoom(fetched);
        if (shouldPollConferenceCard({
          status: fetched.rounds.at(-1)?.status,
          visible: true,
          tabVisible: true,
          rejected: false,
        })) {
          timer = setTimeout(refresh, CARD_POLL_MS);
        }
      } catch (err) {
        if (abort.signal.aborted) return;
        const message = errorText(err);
        if (/not found|owner-only/i.test(message)) {
          setRoom(null);
          setRoomRejected(message);
          setRoomError("");
        } else {
          setRoomError(message);
        }
      }
    }
    void refresh();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [validRoomId, state, squad, fromFence, visible, tabVisible, activePoll, roomRejected, roomAttempt]);

  if (state === "dismissed") return null;

  function dismiss() {
    conferenceLaunchRooms.set(id, "dismissed");
    notify();
  }

  if (roomId) {
    const rejected = invalidRoomId ? "Invalid conference room id." : roomRejected;
    const statusLine = room ? conferenceCardStatusLine(room) : "";
    const outcome = room ? conferenceOutcomePreview(room) : "";
    const isRunning = latestStatus === "running" && room?.relayActive !== false;
    const canSend = !rejected && canSendConferenceReply(isRunning ? "running" : latestStatus, replyText, sending);
    const canReply = !rejected && (!fromFence || Boolean(room));

    async function sendReply() {
      if (!validRoomId || !canSend) return;
      setSending(true);
      setSendError("");
      try {
        const res = await conference.pitch(validRoomId, replyText);
        setRoom(res.room);
        setReplyText("");
      } catch (err) {
        setSendError(errorText(err));
      } finally {
        setSending(false);
      }
    }

    return (
      <section ref={cardRef} className="pin-send-to conference-launch" data-testid="conference-launch" onClick={e => e.stopPropagation()}>
        <strong>{room?.title || spec.title}</strong>
        {rejected ? (
          <div role="alert" data-testid="conference-launch-room-error">{rejected}</div>
        ) : (
          <>
            {statusLine && <div className="launch-status" data-testid="conference-launch-status">{statusLine}</div>}
            {!room && !roomError && <div className="launch-status">Loading room…</div>}
            {outcome && <div className="launch-outcome" data-testid="conference-launch-outcome">{outcome}</div>}
            {roomError && (
              <div role="alert">
                {roomError}{" "}
                <button type="button" className="btn ghost small" onClick={() => setRoomAttempt(n => n + 1)}>Retry</button>
              </div>
            )}
            {canReply && (
              <div className="launch-reply">
                <textarea
                  className="launch-reply-input"
                  aria-label="Reply to conference"
                  data-testid="conference-launch-reply"
                  rows={2}
                  value={replyText}
                  placeholder={isRunning ? "Draft your next pass…" : "Write a follow-up for the next pass…"}
                  onChange={e => setReplyText(e.target.value)}
                />
                {isRunning && (
                  <div className="launch-status" role="status" data-testid="conference-launch-running-note">
                    A round is running. You can send this when it ends.
                  </div>
                )}
                {sendError && <div role="alert" data-testid="conference-launch-send-error">{sendError}</div>}
              </div>
            )}
          </>
        )}
        <div className="launch-actions">
          {canReply && (
            <button type="button" className="btn ok small" disabled={!canSend} onClick={sendReply}>
              {sending ? "Sending…" : "Send"}
            </button>
          )}
          {!rejected && (
            <button type="button" className={`btn ${canReply ? "ghost" : "ok"} small`} onClick={() => openConference(roomId)}>
              Open room ↗
            </button>
          )}
          <button type="button" className="btn ghost small" onClick={dismiss}>Dismiss</button>
        </div>
      </section>
    );
  }

  const { resolved, unknown, unavailable, pending } = resolveConferenceSeats(spec.seats, seats ?? []);
  const loading = spec.seats.length > 0 && !seats;
  // Hold the launch while any requested seat has no verdict yet.
  const checking = pending.length > 0;

  async function launch() {
    if (creating.has(id) || checking) return;
    const existing = conferenceLaunchRooms.get(id);
    if (existing === "dismissed") return;
    if (existing) return openConference(existing);
    creating.add(id);
    notify();
    setError("");
    try {
      const { room } = await conference.create({
        squad,
        title: spec.title,
        lineup: resolved,
        ...(spec.docs.length ? { docPaths: spec.docs } : {}),
        ...(spec.pitch ? { draftPitch: spec.pitch } : {}),
      });
      conferenceLaunchRooms.set(id, room.id);
      setRoom(room);
      openConference(room.id);
    } catch (error) { setError(errorText(error)); }
    finally { creating.delete(id); notify(); }
  }

  return (
    <section ref={cardRef} className="pin-send-to conference-launch" data-testid="conference-launch" onClick={e => e.stopPropagation()}>
      <strong>{spec.title}</strong>
      {loading ? loadError ? (
        <div role="alert">{loadError} <button type="button" className="btn ghost small" onClick={() => setAttempt(n => n + 1)}>Retry seats</button></div>
      ) : <div>Checking seats…</div> : (
        <>
          <div>{resolved.map(seat => seat.label).join(" → ")
            || (spec.seats.length && !checking ? "None of these models can answer now. Pick others in the room." : "Choose seats in the room")}</div>
          {!!unknown.length && <div className="launch-warning">⚠ Skipping unknown seats · {unknown.join(", ")}</div>}
          {!!unavailable.length && (
            <div className="launch-warning">
              ⚠ Skipping unavailable seats · {unavailable.map(name => formatUnavailableSeat(name, seats ?? [])).join(", ")}
            </div>
          )}
          {checking && (
            <div role="status" data-testid="conference-launch-checking">
              Checking seats · {pending.join(", ")}…
              {(gaveUp || loadError) && <> <button type="button" className="btn ghost small" onClick={() => setAttempt(n => n + 1)}>Retry seats</button></>}
            </div>
          )}
        </>
      )}
      {!!spec.docs.length && <div>Context · {spec.docs.join(", ")}</div>}
      {spec.pitch && <div className="launch-pitch">{spec.pitch}</div>}
      {error && <div role="alert">{error}</div>}
      <div className="launch-actions">
        <button type="button" className="btn ok small" disabled={busy || loading || checking || !squad} onClick={launch}>
          {busy ? "Creating…" : checking ? "Checking seats…" : "Launch Conference ↗"}
        </button>
        <button type="button" className="btn ghost small" disabled={busy} onClick={dismiss}>Not yet</button>
      </div>
    </section>
  );
}
