import { createContext, useEffect, useState, useSyncExternalStore } from "react";
import { resolveConferenceSeats, type ConferenceLaunchSpec } from "./conferenceLaunch";
import { conference, conferenceLaunchRooms, setPendingConferencePitch, type TraySeat } from "./conferenceRoomClient";

export const ConferenceLaunchContext = createContext<{
  squad: string;
  openConference: (roomId: string, squad: string) => void;
} | null>(null);

// Share the in-flight GET across cards and StrictMode mounts. A later visit refreshes availability.
let seatRequest: ReturnType<typeof conference.seats> | undefined;
function liveSeats() {
  return seatRequest ??= conference.seats().finally(() => { seatRequest = undefined; });
}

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
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    if (state === "dismissed" || !spec.seats.length) return;
    let active = true;
    setLoadError("");
    liveSeats().then(({ seats }) => {
      if (active) setSeats(seats);
    }).catch(error => { if (active) setLoadError(errorText(error)); });
    return () => { active = false; };
  }, [attempt, spec.seats.length, state === "dismissed"]);

  if (state === "dismissed") return null;
  const { resolved, unknown, unavailable } = resolveConferenceSeats(spec.seats, seats ?? []);
  const loading = spec.seats.length > 0 && !seats;

  async function launch() {
    if (creating.has(id)) return;
    const existing = conferenceLaunchRooms.get(id);
    if (existing === "dismissed") return;
    if (existing) return openConference(existing);
    creating.add(id);
    notify();
    setError("");
    try {
      const { room } = await conference.create({
        squad, title: spec.title, lineup: resolved, ...(spec.docs.length ? { docPaths: spec.docs } : {}),
      });
      conferenceLaunchRooms.set(id, room.id);
      if (spec.pitch) setPendingConferencePitch(room.id, spec.pitch);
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
          <div>{resolved.map(seat => seat.label).join(" → ") || "Choose seats in the room"}</div>
          {!!unknown.length && <div className="launch-warning">⚠ Skipping unknown seats · {unknown.join(", ")}</div>}
          {!!unavailable.length && <div className="launch-warning">⚠ Skipping unavailable seats · {unavailable.join(", ")}</div>}
        </>
      )}
      {!!spec.docs.length && <div>Context · {spec.docs.join(", ")}</div>}
      {spec.pitch && <div className="launch-pitch">{spec.pitch}</div>}
      {error && <div role="alert">{error}</div>}
      <div className="launch-actions">
        <button type="button" className="btn ok small" disabled={busy || (!roomId && (loading || !squad))} onClick={launch}>
          {busy ? "Creating…" : roomId ? "Open room ↗" : "Launch Conference ↗"}
        </button>
        <button type="button" className="btn ghost small" disabled={busy} onClick={() => {
          conferenceLaunchRooms.set(id, "dismissed");
          notify();
        }}>{roomId ? "Dismiss" : "Not yet"}</button>
      </div>
    </section>
  );
}
