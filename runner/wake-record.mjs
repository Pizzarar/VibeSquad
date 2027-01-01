// Legacy rows have neither field. New rows explicitly record an empty set
// for server/owner work. A missing or malformed set is never authority.
export function mergeWakeFields(...sources) {
  const origins = new Map();
  for (const s of sources) {
    if (!s || (!Object.hasOwn(s, "wakeOrigins") && s.wakeVersion == null)) continue;
    if (!Array.isArray(s.wakeOrigins) || (!s.wakeOrigins.length && s.wakeVersion !== 1)) {
      origins.set("null", null);
      continue;
    }
    for (const o of s.wakeOrigins) origins.set(JSON.stringify(o), o);
  }
  return origins.size ? { wakeOrigins: [...origins.values()] } : {};
}

export function wakeRecord(...sources) {
  return { wakeVersion: 1, wakeOrigins: [], ...mergeWakeFields(...sources) };
}

/**
 * Read-time wake projection for a fold state. Never mutates `st`, so cold,
 * warm, resumed and re-folded reads agree. Only logs with no wake field at
 * all receive the legacy default; restricted spawns always stay restricted.
 */
export function resolveFoldWake(id, st, restricted = false) {
  if (st?.wake) return st.wake;
  const created = st?.created;
  if (!created || Object.hasOwn(created, "wakeVersion") || Object.hasOwn(created, "wakeOrigins")) return undefined;
  return restricted ? wakeRecord({ wakeOrigins: [{ id, readOnlySpawn: true }] }) : wakeRecord();
}

const lifecycle = new Set(["created", "input", "inputs-consumed", "status", "cancel", "archive", "exit", "turn_done", "bg-stopped", "unarchive", "resume-origin"]);

// A queued ownTurn belongs to its delivery marker, never to the turn in
// progress. The fold retains the previous completed turn for polling until
// a fresh input or delivery opens another one.
export function foldWake(st, e) {
  if (!lifecycle.has(e.type)) return;
  if (e.type === "input" && e.ownTurn) return;
  if (e.type === "inputs-consumed" && e.how === "dropped") return;
  const input = e.type === "input" || e.type === "inputs-consumed";
  const prior = input && st.wakeClosed && !e.resume ? null : st.wake;
  const row = st.wake?.wakeVersion && !e.wakeVersion ? { ...e, wakeVersion: 1 } : e;
  if (Object.hasOwn(row, "wakeVersion") || Object.hasOwn(row, "wakeOrigins") || prior) {
    st.wake = row.wakeVersion ? wakeRecord(prior, row) : mergeWakeFields(prior, row);
  } else delete st.wake;
  if (input || e.status === "running") st.wakeClosed = false;
  if (e.status === "idle" || e.type === "exit" || e.type === "archive") st.wakeClosed = true;
}

export function stampWakeEvent(id, ev, fold) {
  if (!lifecycle.has(ev.type)) return ev;
  try {
    const inherited = ev.type === "created" || (ev.type === "input" && !ev.resume) ||
      (ev.type === "inputs-consumed" && ev.wakeVersion === 1) ? null : fold(id)?.wake;
    return { ...ev, ...wakeRecord(inherited, ev) };
  } catch {
    return { ...ev, wakeVersion: 1, wakeOrigins: [null] };
  }
}
