// One Chat W2-2 rebuild R1: the ONE registry resolver (docs/lanes/studio-scheduler/W2_2_REBUILD.md §2).
//
// Pure: no I/O, no logging, never mutates its input. Every Squad/lane lookup in the server goes through resolveTeam /
// resolveLane, so "which row does this id mean?" is answered in one place. Ids match case-insensitively (after trim)
// and nothing else: display names, aliases and lane codes are caller sugar that must end in an id first.
//
// Whole-registry fault (DECIDED, Hub36 12-18): validateTeamsBody refuses case-colliding ids on every write, so only a
// legacy or hand-edited teams.json can hold `site` + `SITE` (or two lanes `art` + `ART` in one Squad). Such a registry
// is faulted as a whole:
//   - every write entry calls registryFault(reg) first and returns its 409 REGISTRY_AMBIGUOUS unchanged;
//   - reads fail closed: nothing new is granted and every lane's controller reads "classic".
// The owner fixes it by renaming one of the colliding ids (hand edit or a PUT of a fixed body); everything resumes.

export const REGISTRY_AMBIGUOUS = "REGISTRY_AMBIGUOUS";

const BRAND = Symbol.for("vibesquad.registry");
const fold = (v) => String(v ?? "").trim().toLowerCase();
const rowsOf = (v) => (Array.isArray(v) ? v : []);
const idOf = (row) => (row && typeof row === "object" && typeof row.id === "string" && row.id.trim() ? row.id : null);

/** Case-insensitive duplicate groups of row ids: `[["site", "SITE"], ...]` ([] = none). Rows without a string id are skipped. */
function duplicateIds(rows) {
  const seen = new Map();
  for (const row of rowsOf(rows)) {
    const id = idOf(row);
    if (id === null) continue;
    const k = fold(id);
    seen.set(k, [...(seen.get(k) ?? []), id]);
  }
  return [...seen.values()].filter((ids) => ids.length > 1);
}

/**
 * Structured case-insensitive id collisions of a teams array:
 * `[{ scope: "team", ids: ["site", "SITE"] }, { scope: "lane", teamId: "web", ids: ["art", "ART"] }]` ([] = clean).
 */
export function registryFaults(teams) {
  const out = [];
  for (const ids of duplicateIds(teams)) out.push(Object.freeze({ scope: "team", ids: Object.freeze(ids) }));
  for (const team of rowsOf(teams)) {
    const teamId = idOf(team);
    if (teamId === null) continue;
    for (const ids of duplicateIds(team.lanes)) out.push(Object.freeze({ scope: "lane", teamId, ids: Object.freeze(ids) }));
  }
  return out;
}

/** One-line labels of the faults: `["team site/SITE", "team web lane art/ART"]` (validation errors, 409 bodies, cards). */
export function describeFaults(faults) {
  return rowsOf(faults).map((f) => (f.scope === "lane" ? `team ${f.teamId} lane ${f.ids.join("/")}` : `team ${f.ids.join("/")}`));
}

/** `describeFaults(registryFaults(teams))`: the collision labels of a raw teams array. */
export function registryIdCollisions(teams) {
  return describeFaults(registryFaults(teams));
}

/** True for a value loadRegistry built. */
export function isRegistry(value) {
  return Boolean(value && value[BRAND] === true);
}

/**
 * Registry view of a parsed teams.json (`{ teams, folders?, ... }`) or a bare teams array. Faults are computed once
 * here. The returned object is frozen: `{ teams, folders, faults, faulted }`, where `teams`/`folders` are the caller's
 * own arrays (not copied) and `folders` is undefined when the input had none. Passing a Registry returns it unchanged.
 */
export function loadRegistry(cfg) {
  if (isRegistry(cfg)) return cfg;
  const teams = Array.isArray(cfg) ? cfg : rowsOf(cfg?.teams);
  const folders = Array.isArray(cfg) ? undefined : (Array.isArray(cfg?.folders) ? cfg.folders : undefined);
  const faults = Object.freeze(registryFaults(teams));
  return Object.freeze({ [BRAND]: true, teams, folders, faults, faulted: faults.length > 0 });
}

/**
 * The single fail-closed boundary check. null on a clean registry; on a faulted one the refusal every write entry
 * returns as-is: `{ status: 409, code: "REGISTRY_AMBIGUOUS", error, collisions: string[], faults }`.
 */
export function registryFault(regOrCfg) {
  const reg = loadRegistry(regOrCfg);
  if (!reg.faulted) return null;
  const collisions = describeFaults(reg.faults);
  return {
    status: 409,
    code: REGISTRY_AMBIGUOUS,
    error: `teams.json has duplicate ids (case-insensitive): ${collisions.join("; ")}; rename one of each pair to fix it`,
    collisions,
    faults: reg.faults,
  };
}

function resolveRow(rows, id) {
  const want = fold(id);
  if (!want) return { kind: "missing" };
  const hits = rowsOf(rows).filter((row) => idOf(row) !== null && fold(row.id) === want);
  if (hits.length === 1) return { kind: "found", row: hits[0] };
  if (hits.length > 1) return { kind: "ambiguous", ids: hits.map((row) => row.id) };
  return { kind: "missing" };
}

/**
 * Squad by id (case-insensitive). `{ kind: "found", team } | { kind: "missing" } | { kind: "ambiguous", ids }`.
 * Per-id answer: on a faulted registry an unrelated clean id is still "found"; callers that grant or write check
 * `reg.faulted` / registryFault(reg) at their boundary first.
 */
export function resolveTeam(regOrCfg, id) {
  const reg = loadRegistry(regOrCfg);
  const r = resolveRow(reg.teams, id);
  return r.kind === "found" ? { kind: "found", team: r.row } : r;
}

/**
 * Lane by Squad id + lane id (both case-insensitive). `{ kind: "found", team, lane } | { kind: "missing" }
 * | { kind: "ambiguous", ids }` (ids = the colliding Squad ids when the Squad is ambiguous, else the colliding lane ids).
 */
export function resolveLane(regOrCfg, teamId, laneId) {
  const reg = loadRegistry(regOrCfg);
  const t = resolveTeam(reg, teamId);
  if (t.kind !== "found") return t;
  const l = resolveRow(t.team.lanes, laneId);
  return l.kind === "found" ? { kind: "found", team: t.team, lane: l.row } : l;
}
