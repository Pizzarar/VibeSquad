import { mergeWakeFields } from "../runner/wake-record.mjs";
// An absent stamp denotes server/owner work. Once an agent credential is
// present even a missing verification result gets a (denied) stamp. Never
// serialize tokens, arbitrary labels or the caller's request body.
import { AsyncLocalStorage } from "node:async_hooks";
import { verifiedReadOnlySpawnCaller, READ_ONLY_SPAWN_ERROR } from "./spawn-caller.mjs";

const requests = new AsyncLocalStorage();

export function agentWakeFields(verified) {
  const { id, role, profile, spawnRoute, labels } = verified ?? {};
  const route = spawnRoute ?? labels?.["vs.route"];
  return { wakeOrigins: [{ id, role, profile, ...(route == null ? {} : { spawnRoute: route }),
    readOnlySpawn: !verified || verified.kind === "owner" || verifiedReadOnlySpawnCaller(verified) }] };
}

// Carry authority across awaits. Persist these same fields on work that
// crosses a queue, file or process boundary, including mixed-source pings.
export function wakeFields(...sources) {
  const ambient = requests.getStore();
  return mergeWakeFields(ambient && { wakeOrigins: ambient }, ...sources);
}

// Detached queues and runner events have their own authority.
export function withoutWakeOrigins(run) {
  return requests.run(undefined, run);
}

export function withExactWakeOrigins(source, run) {
  return requests.run(mergeWakeFields(source).wakeOrigins, run);
}

export function withWakeOrigins(source, run) {
  return requests.run(wakeFields(source).wakeOrigins, run);
}

export function mayWake(...sources) {
  return (wakeFields(...sources).wakeOrigins ?? []).every(o =>
    o && o.kind !== "owner" && !verifiedReadOnlySpawnCaller(o));
}

export function requireWake(...sources) {
  if (!mayWake(...sources)) throw Object.assign(new Error(READ_ONLY_SPAWN_ERROR), { status: 403 });
}

// Runner IDs have a reserved namespace (Runner.create). Other log authors
// include owner display names, plugin, watch, model-drift and vibesquad-server.
// Their refs may still point at runner work. Never infer an empty stamp from
// a missing runner snapshot, including after a restart or roster eviction.
export function snapshotWake(id, snapshot) {
  if (id?.startsWith("rn-") && (snapshot?.id !== id || snapshot.wakeVersion !== 1 ||
      !Array.isArray(snapshot.wakeOrigins))) return { wakeOrigins: [null] };
  return snapshot;
}

// A system author is not proof of a system-only entry. Walk nested watch
// items, suite runs, reviewer metadata and refs, including future wrappers.
export function runnerWakeRefs(entry) {
  const ids = new Set(), seen = new Set(), pending = [entry];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === "string") {
      const id = value.trim();
      if (/^rn-[^\s]+$/.test(id)) ids.add(id);
      else for (const match of id.matchAll(/\brn-[0-9a-f]{12}\b/g)) ids.add(match[0]);
    } else if (value && typeof value === "object" && !seen.has(value)) {
      seen.add(value);
      for (const child of Object.values(value)) pending.push(child);
    }
  }
  return [...ids];
}

export async function resolveWakeSources(entry, lookup) {
  if (!mayWake(entry) || (entry?.refs != null && !Array.isArray(entry.refs))) return null;
  const ids = runnerWakeRefs(entry);
  const sources = [entry];
  for (const id of ids) {
    try {
      const source = snapshotWake(id, await lookup(id));
      if (!mayWake(source)) return null;
      sources.push(source);
    } catch { return null; }
  }
  return wakeFields(...sources);
}
