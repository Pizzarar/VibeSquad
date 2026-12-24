// "Work stopped" notes for Home: the idle nudge (idle-lane-kick) writes one when an Overlord ignores two nudges in a row, and
// schedulerStatus serves it to the page. In memory only: the nudge re-derives it within an hour of a restart. No imports.
const notes = new Map(); // lane key -> { project, lane, since (ISO), left: [goal, ...] }

export const setWorkStopped = (key, note) => void notes.set(key, note);
export const clearWorkStopped = (key) => void notes.delete(key);

/** The project's note, or null. */
export function workStoppedOf(project) {
  const want = String(project ?? "").toLowerCase();
  for (const n of notes.values()) if (String(n.project).toLowerCase() === want) return n;
  return null;
}
