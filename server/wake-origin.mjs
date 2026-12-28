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

// Only source references require a current runner snapshot. Recipients,
// quoted reports and previously verified wake stamps are not live sources.
export function runnerWakeRefs(entry) {
  const ids = new Set();
  function add(value) {
    if (typeof value === "string" && /^rn-[a-zA-Z0-9_-]+$/.test(value.trim())) ids.add(value.trim());
  }
  // Legacy refs include nested arrays, records and ID-keyed maps. Keep
  // that interpretation confined to refs, never arbitrary entry keys.
  const seen = new Set();
  function collectRefs(refs) {
    const pending = [refs];
    while (pending.length) {
      const value = pending.pop();
      if (!value || typeof value !== "object") { add(value); continue; }
      if (seen.has(value)) continue;
      seen.add(value);
      for (const [key, child] of Object.entries(value)) {
        add(key);
        if (Array.isArray(value) || ["id", "agent", "ref", "refs", "reviewerId"].includes(key)) pending.push(child);
      }
    }
  }
  add(entry?.agent);
  collectRefs(entry?.refs);
  for (const key of ["reviewMediums", "claudeCross", "crossLine"]) add(entry?.[key]?.reviewerId);
  const items = entry?.set?.items ?? entry?.items;
  if (Array.isArray(items)) for (const item of items) {
    // Older agent items may omit kind.
    if (item?.kind == null || item.kind === "agent") add(item?.ref);
    collectRefs(item?.refs);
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
