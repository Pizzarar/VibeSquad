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

export function mergeWakeFields(...sources) {
  const origins = [];
  for (const s of sources) {
    if (!s || !Object.hasOwn(s, "wakeOrigins")) continue;
    if (!Array.isArray(s.wakeOrigins) || !s.wakeOrigins.length) origins.push(null);
    else origins.push(...s.wakeOrigins);
  }
  return origins.length ? { wakeOrigins: [...new Map(origins.map(o => [JSON.stringify(o), o])).values()] } : {};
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
