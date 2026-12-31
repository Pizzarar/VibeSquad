// @mod registry R3 (docs/PLAN_MODEL_REGISTRY_1212.md): drift check of the model registry rows against the live model lists.
// Pure and injectable: the duty (server/hooks/agent-duties.ts) supplies the probe, the clock, the state path and the log writer.
//
// Kinds (one needs-you each, deduped by "<id>|<kind>" in the persisted state, so a restart never re-raises it):
//   new         live ids with no row, ONE card per provider per run listing every id   lean: add all as watch rows
//   new-on-sub  a live id that matches a `watch` row not yet seen listed (`listed` unset; owner 12-12 2:48 PM ET)   lean: add as trial row
//   gone        an active/trial row whose provider's list LOADED but lacks the id   lean: mark off (alt: swap id)
//   retiring    an active/trial row with retireDate within 14 days       lean: swap to <replacedBy>
//   workaround-ttl  a registry workaround older than 48h                lean: swap to a researched id or extend 48h
// A provider whose list failed to load is "unknown", never "gone". A `watch` row is never reported gone.
// A list marked `cached` (codex models_cache.json, any age) may raise "new" but never "gone".
// agy lists only thinking-suffixed ids (gemini-4-neon-high); a row id `<base>` is present when any `<base>-<low|medium|high|xhigh>` is
// listed, and a suffixed live id is known when its base is, so the variants of one model never read as separate new ids.
// A gone ACTIVE row also reads as off for routing (isDriftOff) until the owner answers (clearDriftOff) or the id returns.
import fs from "node:fs";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isWorkaroundOverdue, modelRows, PROVIDERS } from "./provider-registry.mjs";
import { validateNeedsYouFields } from "./needs-you-fields.mjs";
import { logItemId } from "./decisions.mjs";

export const DRIFT_RETIRE_WINDOW_DAYS = 14;
export const DRIFT_WEEK_MS = 7 * 24 * 3600_000;
export const DRIFT_RETRY_MS = 3 * 3600_000; // a run with a failed list retries after this, not after a week
export const THINKING_SUFFIX_RE = /-(?:low|medium|high|xhigh)$/;
const baseOf = (id) => String(id).toLowerCase().replace(THINKING_SUFFIX_RE, "");
const DAY_MS = 24 * 3600_000;
const RESEARCH_DIR = fileURLToPath(new URL("../docs/lanes/usage/", import.meta.url));

export const driftStatePath = (env = process.env) =>
  path.join(path.resolve(env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad")), "model-drift.json");

const emptyState = () => ({ lastRunAt: 0, retryAfter: 0, tick: 0, lastResearchAt: 0, raised: {}, off: {} });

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

/** A list whose absence of an id means "gone": loaded live, not a cache file. */
const goneVisible = (l) => Boolean(l?.loaded && !l.cached);

/**
 * Pure diff. lists: { [provider]: { loaded: boolean, ids: string[] } }. Returns [{ kind, id, provider, row?, days? }].
 */
/** @param {{ rows?: any[], lists?: any, now?: number, windowDays?: number, registry?: any }} [o] */
export function diffRegistry({ rows = modelRows(), lists = {}, now = Date.now(), windowDays = DRIFT_RETIRE_WINDOW_DAYS, registry = PROVIDERS } = {}) {
  const out = [];
  const known = new Map(); // lowercase id (and alsoIds) -> row
  for (const r of rows) {
    known.set(r.id.toLowerCase(), r);
    for (const a of r.alsoIds ?? []) known.set(String(a).toLowerCase(), r);
  }
  const suffixedProvider = id => registry[id]?.modelDrift?.thinkingSuffixes;
  const knownBase = new Map(); // base of a suffixed-provider row id -> row
  for (const r of rows) if (suffixedProvider(r.provider)) knownBase.set(baseOf(r.id), r);
  const seenNew = new Set();
  for (const [provider, l] of Object.entries(lists)) {
    if (!l?.loaded) continue;
    const suffixed = suffixedProvider(provider);
    for (const id of l.ids ?? []) {
      const k = String(id).toLowerCase();
      const row = known.get(k) ?? (suffixed ? known.get(baseOf(k)) ?? knownBase.get(baseOf(k)) : undefined);
      if (!row) {
        const nid = suffixed ? baseOf(k) : id; // variants of one unknown model collapse to its base id
        if (!seenNew.has(`${provider}|${nid.toLowerCase()}`)) { seenNew.add(`${provider}|${nid.toLowerCase()}`); out.push({ kind: "new", id: nid, provider }); }
      } else if (row.status === "watch" && !row.listed) out.push({ kind: "new-on-sub", id: row.id, provider, row });
    }
  }
  for (const r of rows) {
    if (isWorkaroundOverdue(r, now)) out.push({ kind: "workaround-ttl", id: r.key ?? r.id, provider: r.provider, row: r });
    if (r.status !== "active" && r.status !== "trial") continue;
    const l = lists[r.provider];
    if (goneVisible(l)) {
      const ids = new Set((l.ids ?? []).map((x) => String(x).toLowerCase()));
      if (suffixedProvider(r.provider)) for (const x of [...ids]) ids.add(baseOf(x));
      if (!ids.has(r.id.toLowerCase())) out.push({ kind: "gone", id: r.id, provider: r.provider, row: r });
    }
    if (l?.loaded && r.retireDate) {
      const days = Math.round((Date.parse(`${r.retireDate}T00:00:00Z`) - Math.floor(now / DAY_MS) * DAY_MS) / DAY_MS);
      if (Number.isFinite(days) && days <= windowDays) out.push({ kind: "retiring", id: r.id, provider: r.provider, row: r, days });
    }
  }
  return out;
}

// Research proposal format: - Workaround `<key or drift id>` → `<replacement model id>`
function researchedReplacements(dir) {
  const replacements = new Map();
  let files;
  try { files = fs.readdirSync(dir).sort(); } catch { return replacements; }
  for (const file of files) {
    if (!/^MODEL_RESEARCH_.*\.md$/.test(file)) continue;
    let note;
    try { note = fs.readFileSync(path.join(dir, file), "utf8"); } catch { continue; }
    for (const [, key, replacement] of note.matchAll(/^\s*[-*]\s+Workaround\s+`([^`\r\n]+)`\s*(?:→|->)\s*`([a-z0-9][a-z0-9._:/-]*)`\s*$/gim)) {
      replacements.set(key.toLowerCase(), replacement);
    }
  }
  return replacements;
}

function listPointer(provider) {
  const row = PROVIDERS[provider];
  const args = row?.modelDrift?.lines ?? row?.listModels;
  const location = row?.modelDrift?.cache?.path ?? (args && [row.cli, ...args].join(" "));
  return location && `\`${location}\``;
}

const cut = (s, n = 240) => String(s).slice(0, n);
/** ids sharing a "vendor/" prefix print once: opencode-go/{a, b}; keeps 8 ids inside the 240-char field. */
const groupIds = (ids) => {
  const by = new Map();
  for (const id of ids) { const i = id.lastIndexOf("/") + 1; (by.get(id.slice(0, i)) ?? by.set(id.slice(0, i), []).get(id.slice(0, i))).push(id.slice(i)); }
  return [...by].map(([pre, xs]) => (pre && xs.length > 1 ? `${pre}{${xs.join(", ")}}` : xs.map((x) => pre + x).join(", "))).join("; ");
};
/** One card per provider lists EVERY new id (grouped by prefix); past the 240-char field the tail reads "+N more". */
const newText = (provider, ids) => {
  if (ids.length === 1) return `Model drift: ${provider} lists ${ids[0]}, which has no registry row.`;
  const head = `Model drift: ${provider} lists ${ids.length} models with no registry row: `;
  for (let n = ids.length; n > 0; n--) {
    const t = `${head}${groupIds(ids.slice(0, n))}${n < ids.length ? ` +${ids.length - n} more` : ""}.`;
    if (t.length <= 240) return t;
  }
  return `${head.slice(0, 200)}+${ids.length} more.`;
};

/** The needs-you entry (text + structured fields, every field <= 240 chars) for one change. */
export function needsYouFor(c) {
  let text; let decides; let lean; let alts; let kind = "answer";
  if (c.kind === "new") {
    text = newText(c.provider, c.ids?.length ? c.ids : [c.id]);
    const pointer = (c.ids?.length ?? 1) > 1 && listPointer(c.provider);
    decides = `Whether the model enters the registry (watch rows never route).${pointer ? ` Full list: ${pointer}.` : ""}`;
    lean = (c.ids?.length ?? 1) > 1 ? "add all as watch rows" : "add as watch row"; alts = ["ignore: leave them unlisted"]; kind = "yesno";
  } else if (c.kind === "new-on-sub") {
    text = `Model drift: ${c.id} (a watch row, not subscribed) now shows on the ${c.provider} list.`;
    decides = "Whether the watched model becomes spawnable as a trial row now that a subscription lists it.";
    lean = "add as trial row"; alts = ["keep watching only"]; kind = "yesno";
  } else if (c.kind === "gone") {
    text = `Model drift: ${c.id} (${c.row.status}) is missing from the loaded ${c.provider} list.`;
    decides = c.row.status === "active" ? "Routing treats the row as off until you answer; this picks its fate." : "Whether the registry row stays.";
    lean = "mark off"; alts = ["swap id <x>: the model was renamed, give me the new id"];
  } else if (c.kind === "workaround-ttl") {
    text = `Model workaround for ${c.row.workaround.for} on ${c.id} is over 48 hours old.`;
    decides = "Whether to replace the temporary model pin or extend it for another 48 hours.";
    lean = c.replacement ? `swap to ${c.replacement}` : "extend 48h";
    alts = [c.replacement ? "extend 48h" : "provide a replacement model id"];
  } else {
    const to = c.row.replacedBy ? `row ${c.row.replacedBy}` : "";
    text = `Model drift: ${c.id} retires ${c.row.retireDate} (${c.days < 0 ? `${-c.days} days ago` : `in ${c.days} days`}).`;
    decides = "Which model the rows and rungs on it move to before it goes away.";
    lean = `swap to ${c.row.replacedBy ?? "a current model"}`;
    alts = [c.row.replacedBy ? `mark off now: no swap to ${to}` : "mark off now; no replacement row yet"];
  }
  text = cut(text);
  const fields = validateNeedsYouFields("needs-you", text, { decides: cut(decides), do: cut(lean), alt: alts.map((a) => cut(a)), kind });
  return { text, ...fields };
}

/**
 * One drift run. Raises each new (id, kind) once and persists state before queuing research cards.
 * Returns { raised: entry[], changes, tick }. TTL alerts use registry timestamps even when all lists are unknown.
 * R4 extension point: state.tick counts runs, state.lastResearchAt is R4's last research spawn; shouldResearch() reads them.
 */
/** Dedupe entries are { at, provider }; a pre-fix entry was the bare ISO string (provider unknown, read from the rows). */
const entryOf = (v) => (v && typeof v === "object" ? v : { at: String(v ?? ""), provider: null });
const changeKey = (c) => `${c.kind === "workaround-ttl" ? c.id : c.id.toLowerCase()}|${c.kind}`;

/** Reads the model-drift needs-you entries of a Squad's log once: { entries } or { error } (a missing log is cleanly empty, any other read error is transient). */
function scanDriftLog(file, team) {
  try {
    const entries = [];
    for (const line of fs.readFileSync(path.join(path.dirname(file), "teams", team, "log.jsonl"), "utf8").split("\n")) {
      if (!line.includes("model-drift")) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e?.type === "needs-you" && e.agent === "model-drift") entries.push(e);
    }
    return { entries };
  } catch (err) {
    return err?.code === "ENOENT" ? { entries: [] } : { error: err };
  }
}

/** idea-4053 L1: ids (under `team`) of the model-drift needs-you cards in the scanned Squad log stamped at `at` whose default-Squad id is `savedId` (so a same-run sibling card stays open). */
function legacyCardIds(scan, team, at, savedId) {
  if (!at || !scan.entries) return [];
  return scan.entries.filter((e) => Date.parse(e.ts) === Date.parse(at) && logItemId("vibesquad", e) === savedId).map((e) => logItemId(team, e));
}

/** @param {{ probe?: () => Promise<any>, log?: (e: any) => string | void, team?: string, queueResearch?: (ideas: string[]) => Promise<void>, now?: number, file?: string, rows?: any[], weekly?: boolean, researchDir?: string }} [o] */
export async function runDriftCheck({ probe, log, team = "vibesquad", queueResearch, now = Date.now(), file = driftStatePath(), rows, weekly = false, researchDir = RESEARCH_DIR } = {}) {
  let lists = {};
  try { lists = (await probe()) ?? {}; } catch { lists = {}; }
  const st = readDriftState(file);
  const allRows = rows ?? modelRows();
  const changes = diffRegistry({ rows, lists, now });
  const live = new Map(changes.map((c) => [changeKey(c), c]));
  const aliases = new Map(); // alt id -> saved id: while the saved id's card is still raised by another key, the alt stays open too
  let logScan; // idea-4079: the Squad log is scanned at most once per check, lazily
  const cleared = new Set(); // idea-3426: needs-you item ids whose condition cleared this run
  for (const k of Object.keys(st.raised)) {
    const [id, kind] = [k.slice(0, k.lastIndexOf("|")), k.slice(k.lastIndexOf("|") + 1)];
    if (kind === "workaround-ttl") {
      const marker = live.get(k)?.row.workaround;
      // An extended or replaced marker starts a fresh 48-hour period.
      if (!marker || marker.since !== st.raised[k]?.since || marker.for !== st.raised[k]?.for) delete st.raised[k];
      continue;
    }
    // a resolved condition re-arms, but only when ITS provider's own list loaded (a failed agy probe must not re-arm agy items)
    if (live.has(k) || !(kind === "retiring" || kind === "gone" || kind === "new" || kind === "new-on-sub")) continue;
    const prov = entryOf(st.raised[k]).provider ?? allRows.find((r) => r.id.toLowerCase() === id)?.provider;
    if (!prov) continue;
    if (kind === "gone" ? goneVisible(lists[prov]) : lists[prov]?.loaded) {
      // a stored id closes as saved: new entries derived it under their own `team`; entries from before team scoping (no `team`)
      // keep the legacy "vibesquad"-derived id and never re-derive under the current team. No id at all: nothing to close.
      const ent = entryOf(st.raised[k]);
      const itemId = ent.itemId;
      // idea-4630: blocker alerts have no Decide card to close; only legacy needs-you entries emit a closing decision log.
      if (typeof itemId === "string" && itemId && ent.type !== "blocker") {
        cleared.add(itemId);
        // idea-4053 L1: a pre-team-scoping card in a non-default Squad was logged to THIS Squad's log but its saved id was derived
        // under "vibesquad", so closing the saved id never matches the open card. Also close the id the card really has here.
        if (!ent.team && team !== "vibesquad" && ent.at) {
          logScan ??= scanDriftLog(file, team);
          // idea-4076: a transient log read error keeps the saved condition so a later check can still find the legacy card
          if (logScan.error) { cleared.delete(itemId); continue; }
          for (const alt of legacyCardIds(logScan, team, ent.at, itemId)) { cleared.add(alt); aliases.set(alt, itemId); }
        }
      }
      delete st.raised[k];
    }
  }
  // a batched `new` card closes only once every id it listed has cleared; the closes log AFTER the state write below
  // (idea-3461), so a failed write retries without emitting a duplicate close.
  const stillRaised = new Set(Object.values(st.raised).map((v) => entryOf(v).itemId));
  const closing = [...cleared].filter((itemId) => !stillRaised.has(itemId) && !stillRaised.has(aliases.get(itemId)));
  // idea-4053 L2: closes are saved in the state BEFORE the write and removed only once appended, so a failed append retries next run.
  const pending = new Set([...(Array.isArray(st.pendingCloses) ? st.pendingCloses.map(String) : []), ...closing]);
  if (pending.size) st.pendingCloses = [...pending]; else delete st.pendingCloses;
  for (const k of Object.keys(st.off)) {
    const still = changes.some((c) => c.kind === "gone" && c.id.toLowerCase() === k);
    const row = allRows.find((r) => r.id.toLowerCase() === k);
    if (!still && (goneVisible(lists[row?.provider]) || row?.status !== "active")) delete st.off[k];
  }
  // the alert's id is derived (decisions.mjs logItemId) from the entry we stamp with our own ts; the duties hook keeps it.
  // idea-4630: log as `blocker` to the hub lane (`vibesquad`, the Overlord's lane) — lead wake, never an owner needs-you card.
  const logWithId = (entry) => {
    const full = { ts: new Date(now).toISOString(), agent: "model-drift", lane: "vibesquad", type: "blocker", ...entry };
    log(full);
    return { itemId: logItemId(team, full), type: full.type };
  };
  const raised = [];
  const research = [];
  const stamp = new Date(now).toISOString();
  const mark = (c, itemId, type = "blocker") => {
    const key = changeKey(c);
    if (c.kind === "workaround-ttl") {
      const { since, for: task } = c.row.workaround;
      st.raised[key] = { at: stamp, provider: c.provider, since, for: task };
    } else {
      if (!st.raised[key]) research.push(`${c.kind}: ${c.id} (${stamp.slice(0, 10)})`);
      st.raised[key] = { at: stamp, provider: c.provider, ...(typeof itemId === "string" && itemId ? { itemId, team, type } : {}) };
    }
  };
  let replacements;
  const newBy = new Map(); // provider -> unraised new changes: ONE needs-you per provider per run
  for (const c of changes) {
    const key = changeKey(c);
    if (c.kind === "gone" && c.row.status === "active") st.off[c.id.toLowerCase()] = stamp;
    if (st.raised[key]) continue;
    if (c.kind === "new") { (newBy.get(c.provider) ?? newBy.set(c.provider, []).get(c.provider)).push(c); continue; }
    let replacement;
    if (c.kind === "workaround-ttl") {
      replacements ??= researchedReplacements(researchDir);
      replacement = replacements.get(c.id.toLowerCase()) ?? replacements.get(c.row.workaround.for.toLowerCase());
    }
    const entry = needsYouFor({ ...c, replacement });
    const logged = logWithId(entry);
    mark(c, logged.itemId, logged.type);
    raised.push(entry);
  }
  for (const [provider, cs] of newBy) {
    const entry = needsYouFor({ kind: "new", provider, id: cs[0].id, ids: cs.map((x) => x.id) });
    const logged = logWithId(entry);
    for (const c of cs) mark(c, logged.itemId, logged.type); // every id counts as sent (the card says "+N more" past the field limit)
    raised.push(entry);
  }
  // a run with a failed (or no) list does not count as done: retry in DRIFT_RETRY_MS, not next week
  const failed = Object.keys(lists).length === 0 || Object.values(lists).some((l) => !l?.loaded && !l?.cached); // an absent codex cache is normal, not a failure
  if (failed) st.retryAfter = now + DRIFT_RETRY_MS;
  else { st.lastRunAt = now; st.retryAfter = 0; }
  if (weekly && !failed) st.tick = (st.tick ?? 0) + 1;
  writeDriftState(file, st);
  let closedAny = false;
  for (const itemId of pending) {
    // closes through the same `log` sink (a decision entry by the card's own asker; the duties hook spreads the entry last)
    try {
      log({ type: "decision", text: "Model drift cleared: the condition that raised this card no longer holds.", closes: [itemId] });
      pending.delete(itemId);
      closedAny = true;
    } catch { /* kept in pendingCloses: the next run retries */ }
  }
  if (closedAny) {
    if (pending.size) st.pendingCloses = [...pending]; else delete st.pendingCloses;
    try { writeDriftState(file, st); } catch { /* a stale pending id only re-logs an idempotent close */ }
  }
  if (research.length) await queueResearch?.(research);
  return { raised, changes, tick: st.tick, failed };
}

/** Is a run due? At boot (restart-done) when the last run is older than `bootMs`, else weekly. */
export function driftDue({ now = Date.now(), file = driftStatePath(), boot = false, bootMs = 3600_000 } = {}) {
  const st = readDriftState(file);
  if (st.retryAfter && now < st.retryAfter) return false;
  const last = st.lastRunAt;
  return boot ? now - last >= bootMs : now - last >= DRIFT_WEEK_MS;
}
/** R4 hook (not built here): every 2nd weekly tick, and none within 14 days of the last research spawn. */
export function shouldResearch({ now = Date.now(), file = driftStatePath() } = {}) {
  const st = readDriftState(file);
  return st.tick > 0 && st.tick % 2 === 0 && now - (st.lastResearchAt || 0) >= 14 * DAY_MS;
}

/** Read a CLI model list with one vendor/model id per line. */
export function lineModelList({ cli, modelDrift }, { execImpl = execFile, timeout = 15_000 } = {}) {
  return new Promise((resolve) => {
    try {
      execImpl(cli, modelDrift.lines, { shell: false, windowsHide: true, timeout, maxBuffer: 1 << 20 }, (err, stdout) => {
        if (err) return resolve({ loaded: false, ids: [] });
        const ids = String(stdout).split("\n").map((l) => l.trim().split(/\s+/)[0]).filter((x) => x && x.includes("/"));
        resolve({ loaded: ids.length > 0, ids });
      });
    } catch { resolve({ loaded: false, ids: [] }); }
  });
}

/** Live catalog and line probes can report new or gone models. Cache snapshots can report new models only. */
/** @param {{ probeModelLists?: any, codexListedModels?: any, probeLineModels?: typeof lineModelList, registry?: any }} [o] */
export async function liveLists({
  probeModelLists, codexListedModels, probeLineModels = lineModelList, registry = PROVIDERS,
} = {}) {
  const [probed, supplemental] = await Promise.all([
    probeModelLists().catch(() => ({})),
    Promise.all(Object.entries(registry).map(async ([id, provider]) => {
      const drift = provider.modelDrift;
      if (drift?.lines) return [id, await probeLineModels(provider)];
      if (drift?.cache) {
        const catalog = codexListedModels();
        return [id, { loaded: catalog.source === drift.cache.source, cached: true, ids: (catalog.models ?? []).map(m => m.id) }];
      }
      return null;
    })),
  ]);
  const out = Object.fromEntries(Object.entries(probed ?? {}).map(([id, v]) => [
    id, { loaded: v.source === "probe" && !v.error, ids: (v.models ?? []).map(m => m.id) },
  ]));
  for (const entry of supplemental) if (entry) out[entry[0]] = entry[1];
  return out;
}
