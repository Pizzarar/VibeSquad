// @mod registry R3 (docs/PLAN_MODEL_REGISTRY_1212.md): drift check of the model registry rows against the live model lists.
// Pure and injectable: the duty (server/hooks/agent-duties.ts) supplies the probe, the clock, the state path and the log writer.
//
// Kinds (one needs-you each, deduped by "<id>|<kind>" in the persisted state, so a restart never re-raises it):
//   new         a live id with no row                                    lean: add as trial row
//   new-on-sub  a live id that matches a `watch` row (owner 12-12 2:48 PM ET)   lean: add as trial row
//   gone        an active/trial row whose provider's list LOADED but lacks the id   lean: mark off (alt: swap id)
//   retiring    an active/trial row with retireDate within 14 days       lean: swap to <replacedBy>
// A provider whose list failed to load is "unknown", never "gone". A `watch` row is never reported gone.
// A gone ACTIVE row also reads as off for routing (isDriftOff) until the owner answers (clearDriftOff) or the id returns.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { modelRows } from "./provider-registry.mjs";
import { validateNeedsYouFields } from "./needs-you-fields.mjs";

export const DRIFT_RETIRE_WINDOW_DAYS = 14;
export const DRIFT_WEEK_MS = 7 * 24 * 3600_000;
export const DRIFT_MAX_NEW_PER_RUN = 8; // an opencode list is long: the rest raise on later runs, never as one flood
const DAY_MS = 24 * 3600_000;

export const driftStatePath = (env = process.env) =>
  path.join(path.resolve(env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad")), "model-drift.json");

const emptyState = () => ({ lastRunAt: 0, tick: 0, lastResearchAt: 0, raised: {}, off: {} });

export function readDriftState(file = driftStatePath()) {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    return { ...emptyState(), ...(j && typeof j === "object" ? j : {}), raised: { ...(j?.raised ?? {}) }, off: { ...(j?.off ?? {}) } };
  } catch { return emptyState(); }
}
function writeDriftState(file, st) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(st), "utf8");
  fs.renameSync(tmp, file);
}

/** Routing hook (R2 wires it): true while a gone ACTIVE row awaits the owner's answer. Cheap sync read. */
export function isDriftOff(id, { file = driftStatePath() } = {}) {
  const k = String(id ?? "").toLowerCase();
  return Boolean(k && readDriftState(file).off[k]);
}
/** The owner answered (marked off / swapped): the row no longer reads as drift-off. */
export function clearDriftOff(id, { file = driftStatePath() } = {}) {
  const st = readDriftState(file);
  const k = String(id ?? "").toLowerCase();
  if (!st.off[k]) return false;
  delete st.off[k];
  writeDriftState(file, st);
  return true;
}

/**
 * Pure diff. lists: { [provider]: { loaded: boolean, ids: string[] } }. Returns [{ kind, id, provider, row?, days? }].
 */
/** @param {{ rows?: any[], lists?: any, now?: number, windowDays?: number }} [o] */
export function diffRegistry({ rows = modelRows(), lists = {}, now = Date.now(), windowDays = DRIFT_RETIRE_WINDOW_DAYS } = {}) {
  const out = [];
  const known = new Map(); // lowercase id (and alsoIds) -> row
  for (const r of rows) {
    known.set(r.id.toLowerCase(), r);
    for (const a of r.alsoIds ?? []) known.set(String(a).toLowerCase(), r);
  }
  const liveAll = new Set();
  for (const [provider, l] of Object.entries(lists)) {
    if (!l?.loaded) continue;
    for (const id of l.ids ?? []) {
      const k = String(id).toLowerCase();
      liveAll.add(k);
      const row = known.get(k);
      if (!row) out.push({ kind: "new", id, provider });
      else if (row.status === "watch") out.push({ kind: "new-on-sub", id: row.id, provider, row });
    }
  }
  for (const r of rows) {
    if (r.status !== "active" && r.status !== "trial") continue;
    const l = lists[r.provider];
    if (l?.loaded) {
      const ids = new Set((l.ids ?? []).map((x) => String(x).toLowerCase()));
      if (!ids.has(r.id.toLowerCase())) out.push({ kind: "gone", id: r.id, provider: r.provider, row: r });
    }
    if (r.retireDate) {
      const days = Math.round((Date.parse(`${r.retireDate}T00:00:00Z`) - Math.floor(now / DAY_MS) * DAY_MS) / DAY_MS);
      if (Number.isFinite(days) && days <= windowDays) out.push({ kind: "retiring", id: r.id, provider: r.provider, row: r, days });
    }
  }
  return out;
}

const cut = (s, n = 240) => String(s).slice(0, n);

/** The needs-you entry (text + structured fields, every field <= 240 chars) for one change. */
export function needsYouFor(c) {
  let text; let decides; let lean; let alts; let kind = "answer";
  if (c.kind === "new") {
    text = `Model drift: ${c.provider} lists ${c.id}, which has no registry row.`;
    decides = "Whether the model enters the registry (trial rows never route; only an explicit pick or a bake-off uses them).";
    lean = "add as trial row"; alts = ["ignore: leave it unlisted"]; kind = "yesno";
  } else if (c.kind === "new-on-sub") {
    text = `Model drift: ${c.id} (a watch row, not subscribed) now shows on the ${c.provider} list.`;
    decides = "Whether the watched model becomes spawnable as a trial row now that a subscription lists it.";
    lean = "add as trial row"; alts = ["keep watching only"]; kind = "yesno";
  } else if (c.kind === "gone") {
    text = `Model drift: ${c.id} (${c.row.status}) is missing from the loaded ${c.provider} list.`;
    decides = c.row.status === "active" ? "Routing treats the row as off until you answer; this picks its fate." : "Whether the registry row stays.";
    lean = "mark off"; alts = ["swap id <x>: the model was renamed, give me the new id"];
  } else {
    const to = c.row.replacedBy ? `row ${c.row.replacedBy}` : "a current model";
    text = `Model drift: ${c.id} retires ${c.row.retireDate} (${c.days < 0 ? `${-c.days} days ago` : `in ${c.days} days`}).`;
    decides = "Which model the rows and rungs on it move to before it goes away.";
    lean = `swap to ${c.row.replacedBy ?? "a current model"}`; alts = [`mark off now: no replacement (${to} not used)`];
  }
  const fields = validateNeedsYouFields("needs-you", text, { decides: cut(decides), do: cut(lean), alt: alts.map((a) => cut(a)), kind });
  return { text: cut(text), ...fields };
}

/**
 * One drift run. Injected: probe() -> lists, log(entry) -> void. Raises each new (id, kind) once; persists state.
 * Returns { raised: entry[], changes, tick }. A probe that throws raises nothing (all lists unknown).
 * R4 extension point: state.tick counts runs, state.lastResearchAt is R4's last research spawn; shouldResearch() reads them.
 */
/** @param {{ probe?: () => Promise<any>, log?: (e: any) => void, now?: number, file?: string, rows?: any[], weekly?: boolean }} [o] */
export async function runDriftCheck({ probe, log, now = Date.now(), file = driftStatePath(), rows, weekly = false } = {}) {
  const st = readDriftState(file);
  let lists = {};
  try { lists = (await probe()) ?? {}; } catch { lists = {}; }
  const changes = diffRegistry({ rows, lists, now });
  const live = new Set(changes.map((c) => `${c.id.toLowerCase()}|${c.kind}`));
  for (const k of Object.keys(st.raised)) {
    const [id, kind] = [k.slice(0, k.lastIndexOf("|")), k.slice(k.lastIndexOf("|") + 1)];
    // a resolved condition re-arms: only for kinds we can see now (a failed list leaves its gone/new entries alone)
    if (!live.has(k) && (kind === "retiring" || kind === "gone" || kind === "new" || kind === "new-on-sub")) {
      const rowProv = (rows ?? modelRows()).find((r) => r.id.toLowerCase() === id)?.provider;
      const seen = kind === "gone" ? lists[rowProv]?.loaded : Object.values(lists).some((l) => l?.loaded);
      if (seen) delete st.raised[k];
    }
  }
  for (const k of Object.keys(st.off)) {
    const still = changes.some((c) => c.kind === "gone" && c.id.toLowerCase() === k);
    const row = (rows ?? modelRows()).find((r) => r.id.toLowerCase() === k);
    if (!still && (lists[row?.provider]?.loaded || row?.status !== "active")) delete st.off[k];
  }
  const raised = [];
  let news = 0;
  for (const c of changes) {
    const key = `${c.id.toLowerCase()}|${c.kind}`;
    if (c.kind === "gone" && c.row.status === "active") st.off[c.id.toLowerCase()] = new Date(now).toISOString();
    if (st.raised[key]) continue;
    if (c.kind === "new" && news++ >= DRIFT_MAX_NEW_PER_RUN) continue;
    const entry = needsYouFor(c);
    log(entry);
    st.raised[key] = new Date(now).toISOString();
    raised.push(entry);
  }
  st.lastRunAt = now;
  if (weekly) st.tick = (st.tick ?? 0) + 1;
  writeDriftState(file, st);
  return { raised, changes, tick: st.tick };
}

/** Is a run due? At boot (restart-done) when the last run is older than `bootMs`, else weekly. */
export function driftDue({ now = Date.now(), file = driftStatePath(), boot = false, bootMs = 3600_000 } = {}) {
  const last = readDriftState(file).lastRunAt;
  return boot ? now - last >= bootMs : now - last >= DRIFT_WEEK_MS;
}
/** R4 hook (not built here): every 2nd weekly tick, and none within 14 days of the last research spawn. */
export function shouldResearch({ now = Date.now(), file = driftStatePath() } = {}) {
  const st = readDriftState(file);
  return st.tick > 0 && st.tick % 2 === 0 && now - (st.lastResearchAt || 0) >= 14 * DAY_MS;
}

/** Real probe: opencode + agy via probeModelLists (loaded = a live probe, not a cache/static fallback), codex via its cache file. */
export async function liveLists({ probeModelLists, codexListedModels } = {}) {
  const out = {};
  const probed = await probeModelLists();
  for (const [p, v] of Object.entries(probed ?? {})) out[p] = { loaded: v.source === "probe" && !v.error, ids: (v.models ?? []).map((m) => m.id) };
  const c = codexListedModels();
  out.codex = { loaded: c.source === "codex cache", ids: (c.models ?? []).map((m) => m.id) };
  return out;
}
