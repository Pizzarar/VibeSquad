import { createContext, useEffect, useState, useSyncExternalStore } from "react";
import { formatUnavailableSeat, resolveConferenceSeats, type ConferenceLaunchSpec } from "./conferenceLaunch";
import { conference, conferenceLaunchRooms, type TraySeat } from "./conferenceRoomClient";
import { sharedSeatLoader, watchSeats } from "./seatWatch";

export const ConferenceLaunchContext = createContext<{
  squad: string;
  openConference: (roomId: string, squad: string) => void;
} | null>(null);

// Share the in-flight GET across cards and StrictMode mounts. A later visit refreshes availability. idea-2923 round 5 M2:
// each card's watcher gives its GET a deadline; once every card has dropped a hung GET it is aborted, so Retry seats or a
// remount starts a fresh one.
const liveSeats = sharedSeatLoader(signal => conference.seats(signal));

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
  const roomId = busy ? undefined : state;
  const [seats, setSeats] = useState<TraySeat[]>();
  const [loadError, setLoadError] = useState("");
  const [gaveUp, setGaveUp] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  const watching = state !== "dismissed" && spec.seats.length > 0;
  useEffect(() => {
    if (!watching) return;
    setLoadError("");
    setGaveUp(false);
    // idea-2923 round 4 M1: re-fetch while a requested seat's availability check is pending, so a cold probe never
    // leaves a requested seat out of the room.
    return watchSeats(signal => liveSeats(signal), {
      onReply: reply => setSeats(reply.seats),
      onError: error => setLoadError(errorText(error)),
      onGiveUp: () => setGaveUp(true),
    });
  }, [attempt, watching]);

  if (state === "dismissed") return null;
  const { resolved, unknown, unavailable, pending } = resolveConferenceSeats(spec.seats, seats ?? []);
  const loading = spec.seats.length > 0 && !seats;
  // Hold the launch while any requested seat has no verdict yet.
  const checking = !roomId && pending.length > 0;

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
      openConference(room.id);
    } catch (error) { setError(errorText(error)); }
    finally { creating.delete(id); notify(); }
  }

  return (
    <section className="pin-send-to conference-launch" data-testid="conference-launch" onClick={e => e.stopPropagation()}>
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
        <button type="button" className="btn ok small" disabled={busy || (!roomId && (loading || checking || !squad))} onClick={launch}>
          {busy ? "Creating…" : roomId ? "Open room ↗" : checking ? "Checking seats…" : "Launch Conference ↗"}
        </button>
        <button type="button" className="btn ghost small" disabled={busy} onClick={() => {
          conferenceLaunchRooms.set(id, "dismissed");
          notify();
        }}>{roomId ? "Dismiss" : "Not yet"}</button>
      </div>
    </section>
  );
}
