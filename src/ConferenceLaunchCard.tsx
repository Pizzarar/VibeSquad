import { createContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  canSendConferenceReply,
  checkConferenceRoomSquad,
  conferenceCardStatusLine,
  conferenceIgnoredFenceFields,
  conferenceOutcomePreview,
  conferenceStagedImagesNote,
  formatConferenceRoomDate,
  formatUnavailableSeat,
  isLatestRoomRef,
  isSafeRoomId,
  pickRecentConferenceRooms,
  resolveConferenceSeats,
  resolveLatestConferenceRoom,
  shouldPollConferenceCard,
  type ConferenceLaunchSpec,
} from "./conferenceLaunch";
import {
  conference,
  conferenceCardDraftKey,
  conferenceCardPitchSent,
  conferenceCardRooms,
  conferenceLaunchRooms,
  type Room,
  type RoomSummary,
  type TraySeat,
} from "./conferenceRoomClient";
import { clearDraft, clearDraftTouched, draftEditGen, isDraftTouched, markDraftTouched, retainDraftTouched, useDraft } from "./drafts";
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
const CARD_MAX_POLL_FAILURES = 5;
const CARD_SLOW_RETRY_MS = 10_000;

// Multiple panes can show the same message. Lock synchronously, before awaiting the POST.
const creating = new Set<string>();
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
const notify = () => listeners.forEach(listener => listener());
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

export function ConferenceLaunchCard({ id, spec, squad, messageTs, openConference }: {
  id: string;
  spec: ConferenceLaunchSpec;
  squad: string;
  messageTs?: string;
  openConference: (roomId: string) => void;
}) {
  const state = useSyncExternalStore(subscribe, () => creating.has(id) ? "creating" : conferenceLaunchRooms.get(id));
  const busy = state === "creating";
  const fromFence = Boolean(spec.room);
  const isLatest = isLatestRoomRef(spec.room);
  const pinnedRoomId = useSyncExternalStore(conferenceCardRooms.subscribe, () => isLatest ? conferenceCardRooms.get(id) : undefined);
  const pitchSent = useSyncExternalStore(conferenceCardPitchSent.subscribe, () => Boolean(conferenceCardPitchSent.get(id)));
  const draftKey = conferenceCardDraftKey(id);
  const [draftText, setDraftText] = useDraft(draftKey);
  const [, bumpTouched] = useState(0);

  const roomId = state === "dismissed" || busy ? undefined : (isLatest ? pinnedRoomId : (spec.room ?? state));
  const invalidRoomId = Boolean(roomId && !isSafeRoomId(roomId));
  const validRoomId = roomId && !invalidRoomId ? roomId : undefined;
  const cardRef = useRef<HTMLElement | null>(null);
  const currentRoomIdRef = useRef<string | undefined>(validRoomId);
  currentRoomIdRef.current = validRoomId;
  const latestFetchedKeyRef = useRef<string>("");

  const [seats, setSeats] = useState<TraySeat[]>();
  const [loadError, setLoadError] = useState("");
  const [gaveUp, setGaveUp] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");

  const [recentRooms, setRecentRooms] = useState<RoomSummary[]>([]);
  const [latestLoading, setLatestLoading] = useState(false);
  const [latestError, setLatestError] = useState("");
  const [latestAttempt, setLatestAttempt] = useState(0);

  const [room, setRoom] = useState<Room | null>(null);
  const [roomError, setRoomError] = useState("");
  const [roomRejected, setRoomRejected] = useState("");
  const [roomAttempt, setRoomAttempt] = useState(0);
  const [sending, setSending] = useState(false);
  const [interrupting, setInterrupting] = useState(false);
  const [sendError, setSendError] = useState("");
  const [visible, setVisible] = useState(true);
  const [tabVisible, setTabVisible] = useState(() => typeof document === "undefined" || document.visibilityState === "visible");

  useEffect(() => {
    const releaseRoom = conferenceCardRooms.retain(id);
    const releaseSent = conferenceCardPitchSent.retain(id);
    const releaseTouched = retainDraftTouched(draftKey);
    return () => {
      releaseRoom();
      releaseSent();
      releaseTouched();
    };
  }, [id, draftKey]);

  const activeRoom = room && validRoomId && room.id === validRoomId ? room : null;
  const activeRoomRef = useRef<Room | null>(activeRoom);
  activeRoomRef.current = activeRoom;
  const lastRoomAttemptRef = useRef(0);
  const showFencePitch = fromFence && Boolean(spec.pitch) && !pitchSent && !isDraftTouched(draftKey);
  const replyText = draftText || (showFencePitch ? (spec.pitch ?? "") : "");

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

  const trackVisibility = state !== "dismissed" && Boolean(validRoomId || isLatest);
  useEffect(() => {
    if (!trackVisibility) return;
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
  }, [trackVisibility]);

  useEffect(() => {
    if (!isLatest || state === "dismissed" || !visible || !tabVisible) return;
    const fetchKey = `${squad}:${messageTs ?? ""}:${latestAttempt}`;
    if (latestFetchedKeyRef.current === fetchKey) return;
    const abort = new AbortController();
    setLatestLoading(true);
    setLatestError("");
    conference.list(squad, abort.signal)
      .then(({ rooms }) => {
        if (abort.signal.aborted) return;
        latestFetchedKeyRef.current = fetchKey;
        const candidates = pickRecentConferenceRooms(rooms, squad, 5);
        setRecentRooms(candidates);
        const resolved = resolveLatestConferenceRoom(rooms, squad, messageTs);
        if (!conferenceCardRooms.get(id) && resolved) {
          conferenceCardRooms.set(id, resolved.id);
        }
      })
      .catch(err => {
        if (abort.signal.aborted) return;
        setLatestError(errorText(err));
      })
      .finally(() => {
        if (!abort.signal.aborted) setLatestLoading(false);
      });
    return () => abort.abort();
  }, [isLatest, state, squad, messageTs, visible, tabVisible, id, latestAttempt]);

  const latestStatus = activeRoom?.rounds.at(-1)?.status;
  const activePoll = shouldPollConferenceCard({
    status: latestStatus,
    relayActive: activeRoom?.relayActive,
    visible,
    tabVisible,
    rejected: Boolean(roomRejected),
  });

  useEffect(() => {
    if (!validRoomId || state === "dismissed" || roomRejected) return;
    if (!visible || !tabVisible) return;
    const isRetry = roomAttempt !== lastRoomAttemptRef.current;
    lastRoomAttemptRef.current = roomAttempt;
    const alreadyLoaded = activeRoomRef.current?.id === validRoomId;
    if (alreadyLoaded && !activePoll && !isRetry) return;
    const targetId = validRoomId;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pollFailures = 0;
    async function refresh() {
      try {
        const { room: fetched } = await conference.get(targetId, abort.signal);
        if (abort.signal.aborted || currentRoomIdRef.current !== targetId) return;
        const mismatch = checkConferenceRoomSquad(fetched, squad, fromFence);
        if (mismatch) {
          setRoom(null);
          setRoomRejected(mismatch);
          setRoomError("");
          return;
        }
        pollFailures = 0;
        setRoomRejected("");
        setRoomError("");
        setRoom(fetched);
        if (shouldPollConferenceCard({
          status: fetched.rounds.at(-1)?.status,
          relayActive: fetched.relayActive,
          visible: true,
          tabVisible: true,
          rejected: false,
        })) {
          clearTimeout(timer);
          timer = setTimeout(refresh, CARD_POLL_MS);
        }
      } catch (err) {
        if (abort.signal.aborted || currentRoomIdRef.current !== targetId) return;
        const message = errorText(err);
        if (/not found|owner-only/i.test(message)) {
          setRoom(null);
          setRoomRejected(message);
          setRoomError("");
        } else {
          setRoomError(message);
          const current = activeRoomRef.current;
          const keepPolling = current?.id === targetId && shouldPollConferenceCard({
            status: current.rounds.at(-1)?.status,
            relayActive: current.relayActive,
            visible: true,
            tabVisible: true,
            rejected: false,
          });
          if (keepPolling) {
            clearTimeout(timer);
            const delay = pollFailures < CARD_MAX_POLL_FAILURES
              ? (pollFailures += 1, Math.min(CARD_POLL_MS * pollFailures, CARD_SLOW_RETRY_MS))
              : CARD_SLOW_RETRY_MS;
            timer = setTimeout(refresh, delay);
          }
        }
      }
    }
    if (alreadyLoaded && activePoll && !isRetry) {
      timer = setTimeout(refresh, CARD_POLL_MS);
    } else {
      void refresh();
    }
    return () => { abort.abort(); clearTimeout(timer); };
  }, [validRoomId, state, squad, fromFence, visible, tabVisible, activePoll, roomRejected, roomAttempt]);

  if (state === "dismissed") return null;

  function dismiss() {
    conferenceLaunchRooms.set(id, "dismissed");
    notify();
  }

  function switchRoom(nextId: string) {
    if (!nextId || nextId === validRoomId) return;
    currentRoomIdRef.current = nextId;
    setRoom(null);
    setRoomError("");
    setRoomRejected("");
    setSendError("");
    conferenceCardRooms.set(id, nextId);
  }

  const ignoredNotice = fromFence ? conferenceIgnoredFenceFields(spec) : "";

  if (isLatest && !roomId) {
    return (
      <section ref={cardRef} className="pin-send-to conference-launch" data-testid="conference-launch" onClick={e => e.stopPropagation()}>
        <strong>{spec.title}</strong>
        {ignoredNotice && <div className="launch-status launch-ignored" data-testid="conference-launch-ignored">{ignoredNotice}</div>}
        {latestError ? (
          <div role="alert" data-testid="conference-launch-room-error">
            {latestError}{" "}
            <button type="button" className="btn ghost small" onClick={() => setLatestAttempt(n => n + 1)}>Retry</button>
          </div>
        ) : latestLoading ? (
          <div className="launch-status">Finding latest conference…</div>
        ) : (
          <div className="launch-status" data-testid="conference-launch-empty">
            No conference with a round in this squad yet.{" "}
            <button type="button" className="btn ghost small" onClick={() => setLatestAttempt(n => n + 1)}>Retry</button>
          </div>
        )}
        <div className="launch-actions">
          <button type="button" className="btn ghost small" onClick={dismiss}>Dismiss</button>
        </div>
      </section>
    );
  }

  if (roomId) {
    const rejected = invalidRoomId ? "Invalid conference room id." : roomRejected;
    const statusLine = activeRoom ? conferenceCardStatusLine(activeRoom) : "";
    const outcome = activeRoom ? conferenceOutcomePreview(activeRoom) : "";
    const dateLabel = activeRoom ? formatConferenceRoomDate(activeRoom.updatedAt || activeRoom.createdAt) : "";
    const stagedImagesNote = conferenceStagedImagesNote(activeRoom?.pendingImages?.length ?? 0);
    const latestRound = activeRoom?.rounds.at(-1);
    const isOrphaned = latestStatus === "running" && activeRoom?.relayActive === false;
    const isRunning = latestStatus === "running" && !isOrphaned;
    const canSend = !rejected && !interrupting && canSendConferenceReply(latestStatus, replyText, sending);
    const canReply = !rejected && (!fromFence || Boolean(activeRoom));
    const switcherRooms = isLatest ? (() => {
      const list = recentRooms.map(r => ({
        id: r.id,
        title: r.title,
        date: formatConferenceRoomDate(r.updatedAt || r.createdAt),
      }));
      if (validRoomId && !list.some(r => r.id === validRoomId)) {
        list.unshift({
          id: validRoomId,
          title: activeRoom?.title || spec.title,
          date: dateLabel,
        });
      }
      return list;
    })() : [];

    async function markInterrupted() {
      const targetId = validRoomId;
      if (!targetId || !latestRound || interrupting || sending) return;
      setInterrupting(true);
      setSendError("");
      try {
        const res = await conference.markInterrupted(targetId, latestRound.roundId);
        if (currentRoomIdRef.current === targetId) {
          setRoom(res.room);
          setRoomError("");
        }
      } catch (err) {
        setSendError(errorText(err));
      } finally {
        setInterrupting(false);
      }
    }

    async function sendReply() {
      const targetId = validRoomId;
      if (!targetId || !canSend) return;
      const message = replyText;
      const editGen = draftEditGen(draftKey);
      setSending(true);
      setSendError("");
      try {
        const res = await conference.pitch(targetId, message);
        if (currentRoomIdRef.current === targetId) setRoom(res.room);
        if (fromFence) conferenceCardPitchSent.set(id, "1");
        if (draftEditGen(draftKey) === editGen) {
          clearDraft(draftKey);
          clearDraftTouched(draftKey, editGen);
        }
      } catch (err) {
        setSendError(errorText(err));
        conference.get(targetId)
          .then(({ room: fetched }) => {
            if (currentRoomIdRef.current !== targetId) return;
            const mismatch = checkConferenceRoomSquad(fetched, squad, fromFence);
            if (mismatch) {
              setRoom(null);
              setRoomRejected(mismatch);
            } else {
              setRoom(fetched);
              setRoomError("");
            }
          })
          .catch(() => { /* keep sendError visible */ });
      } finally {
        setSending(false);
      }
    }

    return (
      <section ref={cardRef} className="pin-send-to conference-launch" data-testid="conference-launch" onClick={e => e.stopPropagation()}>
        <strong>{activeRoom?.title || spec.title}</strong>
        {!rejected && dateLabel && (
          <div className="launch-status launch-meta" data-testid="conference-launch-date">{dateLabel}</div>
        )}
        {ignoredNotice && (
          <div className="launch-status launch-ignored" data-testid="conference-launch-ignored">{ignoredNotice}</div>
        )}
        {switcherRooms.length > 1 && validRoomId && (
          <label className="launch-room-switch">
            <span className="launch-status">Room</span>
            <select
              className="launch-room-select"
              aria-label="Switch conference room"
              data-testid="conference-launch-room-select"
              disabled={sending}
              value={validRoomId}
              onChange={e => switchRoom(e.target.value)}
            >
              {switcherRooms.map(option => (
                <option key={option.id} value={option.id}>
                  {option.title}{option.date ? ` · ${option.date}` : ""}
                </option>
              ))}
            </select>
          </label>
        )}
        {rejected ? (
          <div role="alert" data-testid="conference-launch-room-error">{rejected}</div>
        ) : (
          <>
            {statusLine && <div className="launch-status" data-testid="conference-launch-status">{statusLine}</div>}
            {!activeRoom && !roomError && <div className="launch-status">Loading room…</div>}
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
                  disabled={sending || interrupting}
                  value={replyText}
                  placeholder={isOrphaned ? "Mark the round interrupted first, then send…" : isRunning ? "Draft your next pass…" : "Write a follow-up for the next pass…"}
                  onChange={e => {
                    markDraftTouched(draftKey);
                    setDraftText(e.target.value);
                    bumpTouched(n => n + 1);
                  }}
                />
                {stagedImagesNote && (
                  <div className="launch-status launch-images" data-testid="conference-launch-images">{stagedImagesNote}</div>
                )}
                {isOrphaned && (
                  <div className="launch-status" role="status" data-testid="conference-launch-orphaned-note">
                    VibeSquad restarted during this round, so nobody is answering it. Mark it interrupted to send again — the answers so far are kept.
                  </div>
                )}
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
          {canReply && isOrphaned && latestRound && (
            <button
              type="button"
              className="btn ghost small"
              data-testid="conference-launch-mark-interrupted"
              disabled={interrupting || sending}
              onClick={markInterrupted}
            >
              {interrupting ? "Marking…" : "Mark interrupted"}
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
