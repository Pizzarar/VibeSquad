// Studio-wide 4-signal audit contract (F2). Every lane emits findings in the one shape the Studio Hub will read:
//
// AuditFinding keeps {signal, severity, entityId, lane, msg, source} and adds
// {id, domain, rule, confidence, subject:{kind,id}, location:{file,pointer}, message,
// deepLink, firstSeen, dismissed}. A missing location, link, or first observation
// is null. location.pointer is a JSON Pointer ("" means the file root).
// Line-only sources retain their line in source.line. EFI uses domain "narrative".
// confidence is "deterministic", "heuristic", or "llm".
// dismissed is null or {by, at, reason}; message mirrors msg.
// The id hashes the rule, subject, and location, independent of dismissal and time.
//
// Signals (docs/research/storybook-studio-pitch-2026-11-24.md §3):
//   coverage   registry entities missing content in this lane
//   integrity  broken ids, dead ends, unreachable states, unused orphans
//   cohesion   drift from project rules (tone/canon, style, mix, balance)
//   signoff    still placeholder / ai-generated vs. human-verified final
//
// Storybook is the first consumer (docs/PLAN_STORYBOOK_V1.md Phase F, F2). Its check ids map onto the signals:
//   #1/#2/#5/#7             -> integrity
//   #3/#4/#6/#9/#10/#11/#12 -> cohesion
//   #8 (STORY-TODO)          -> signoff, plus the status column (csv status -> production placeholder/ai-draft/needs-review)
//   entities missing text/lore -> coverage (per-kind slot lists, server/registry/kinds/*.mjs)
//
// `entityId` is the stable studio id (ids.mjs) of the entity, null when a finding has no single entity (e.g. a #8 .gd
// comment). `lane` is the emitting lane handle (Storybook's wiring passes "storybook"), NOT the entity kind's `lane`.
import { createHash } from "node:crypto";
import { SEVERITIES, PRODUCTION_STATES } from "./schema.mjs";
import { studioId, isStudioId, entityStudioId } from "./ids.mjs";
import { KIND_TABLE } from "./index.mjs";

export const SIGNALS = Object.freeze(["coverage", "integrity", "cohesion", "signoff"]);
const SIGNAL_ORDER = new Map(SIGNALS.map((s, i) => [s, i]));

/** Storybook check id -> signal (the first consumer's mapping). */
export const CHECK_SIGNALS = Object.freeze({
  "#1": "integrity", "#2": "integrity", "#5": "integrity", "#7": "integrity", "#13": "integrity", "#14": "integrity",
  "#3": "cohesion", "#4": "cohesion", "#6": "cohesion", "#9": "cohesion", "#10": "cohesion", "#11": "cohesion", "#12": "cohesion", "#16": "cohesion", "#17": "cohesion", "#18": "cohesion", "#19": "cohesion", "#20": "cohesion", "#21": "cohesion",
  "#8": "signoff",
  "#15": "coverage", "#22": "coverage",
});

/** Slots that carry text/lore content (vs art/audio/icon assets). */
const CONTENT_SLOTS = new Set(["text", "lore"]);
/** Production states that are not yet final: still placeholder / ai-generated / needs review (the signoff signal). */
const NOT_FINAL = new Set(PRODUCTION_STATES.filter((s) => s !== "missing" && s !== "final"));

const isStr = (v) => typeof v === "string";
const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const isPointer = (pointer) => isStr(pointer) && /^(?:\/(?:[^~/]|~[01])*)*$/u.test(pointer);

export function isDismissalTimestamp(value) {
  if (!isStr(value) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) return false;
  if (!Number.isFinite(Date.parse(value)) || value.slice(11, 13) === "24") return false;
  const date = value.slice(0, 10);
  return new Date(date).toISOString().slice(0, 10) === date;
}

const isSource = (s) => isObj(s) && isStr(s.path) && s.path !== "" && (s.line === null || (Number.isInteger(s.line) && s.line >= 1));

/** One audit finding. Throws on a bad signal/severity (a programming error, not a data finding). */
export function makeAuditFinding({
  signal, severity, entityId = null, lane = null, msg, source = null,
  domain = lane ?? "registry", rule = signal, confidence = "deterministic",
  subject = { kind: entityId ? "entity" : "source", id: entityId ?? source?.path ?? rule },
  location = source ? { file: source.path, pointer: "" } : null,
  deepLink = null, firstSeen = null, dismissed = null,
}) {
  if (!SIGNALS.includes(signal)) throw new TypeError(`audit signal ${JSON.stringify(signal)} must be one of ${SIGNALS.join("|")}`);
  if (!SEVERITIES.includes(severity)) throw new TypeError(`audit severity ${JSON.stringify(severity)} must be ${SEVERITIES.join("|")}`);
  const key = [rule, [subject.kind, subject.id], location && [location.file, location.pointer]];
  const id = createHash("sha1").update(JSON.stringify(key)).digest("hex");
  return {
    signal, severity, entityId, lane, msg, source, id, domain, rule, confidence,
    subject, location, message: msg, deepLink, firstSeen, dismissed,
  };
}

/** Validate one audit finding. Returns {ok, errors[]}. */
export function validateAuditFinding(f) {
  const errors = [];
  if (!isObj(f)) return { ok: false, errors: ["audit finding is not an object"] };
  if (!SIGNALS.includes(f.signal)) errors.push(`signal must be one of ${SIGNALS.join("|")}`);
  if (!SEVERITIES.includes(f.severity)) errors.push(`severity must be ${SEVERITIES.join("|")}`);
  if (f.entityId !== null && !isStudioId(f.entityId)) errors.push("entityId must be a studio id (<project>:<kind>:<id>) or null");
  if (f.lane !== null && (!isStr(f.lane) || !f.lane)) errors.push("lane must be a non-empty string or null");
  if (!isStr(f.msg) || !f.msg) errors.push("msg must be a non-empty string");
  if (f.source !== null && !isSource(f.source)) errors.push("source must be {path,line} or null");
  if (!isStr(f.id) || !/^[a-f0-9]{40}$/.test(f.id)) errors.push("id must be a SHA-1 hex digest");
  for (const field of ["domain", "rule"]) {
    if (!isStr(f[field]) || !f[field]) errors.push(`${field} must be a non-empty string`);
  }
  if (!["deterministic", "heuristic", "llm"].includes(f.confidence)) errors.push("invalid confidence");
  if (!isObj(f.subject) || !isStr(f.subject.kind) || !f.subject.kind || !isStr(f.subject.id) || !f.subject.id) errors.push("subject must be {kind,id}");
  if (f.location !== null && (!isObj(f.location) || !isStr(f.location.file) || !f.location.file || !isPointer(f.location.pointer))) errors.push("location must be {file,pointer} with a JSON pointer, or null");
  if (f.message !== f.msg) errors.push("message must match msg");
  if (f.deepLink !== null && (!isStr(f.deepLink) || !f.deepLink)) errors.push("deepLink must be a non-empty string or null");
  if (f.firstSeen !== null && (!isStr(f.firstSeen) || !Number.isFinite(Date.parse(f.firstSeen)))) errors.push("firstSeen must be a timestamp or null");
  if (f.dismissed !== null && (!isObj(f.dismissed) || !isStr(f.dismissed.by) || !f.dismissed.by
    || !isDismissalTimestamp(f.dismissed.at)
    || !isStr(f.dismissed.reason) || !f.dismissed.reason.trim())) errors.push("dismissed must be {by,at,reason} or null");
  return { ok: errors.length === 0, errors };
}

const HEURISTIC_CHECKS = new Set(["#3", "#4", "#6", "#9", "#11", "#12", "#16", "#17", "#19", "#21"]);

/** Map one storybook check finding to an audit finding. Throws when the check id has no signal mapping. */
export function auditFromFinding(finding, { project, lane = null } = {}) {
  const signal = CHECK_SIGNALS[finding.check];
  if (!signal) throw new Error(`audit: no signal mapped for check ${JSON.stringify(finding.check)}`);
  const ref = finding.entityRef ?? null;
  const entityId = ref ? studioId(project, ref.kind, ref.id) : null;
  const source = finding.source ?? null;
  // Preserve per-line identity when legacy sources can only point to the file root.
  const identity = [entityId ?? project ?? null, finding.msg];
  if (source?.line != null) identity.push(source.line);
  const subject = { kind: ref?.kind ?? "source", id: JSON.stringify(identity) };
  return makeAuditFinding({
    signal, severity: finding.severity, entityId, lane, msg: finding.msg, source,
    domain: "narrative", rule: finding.check, confidence: HEURISTIC_CHECKS.has(finding.check) ? "heuristic" : "deterministic",
    subject,
  });
}

/** productionOf (schema.mjs) for one entity against its kind def's slots. */
function productionOf(e, slot, def) {
  const own = isObj(e.productionSlots) ? e.productionSlots[slot] : undefined;
  if (own !== undefined) return own;
  return slot === def.slots[0] ? (e.production ?? null) : null;
}

/**
 * Coverage: entities whose kind declares a text/lore slot (its per-kind slot list) and that slot is missing
 * (production state "missing", or the primary slot falls back to `production`). Reserved kinds with no text/lore slot
 * (e.g. art_slot) never emit here.
 */
export function coverageFindings(snapshot, { lane = null, table = KIND_TABLE } = {}) {
  const out = [];
  for (const e of snapshot.entities ?? []) {
    const def = table.byKind.get(e.kind);
    if (!def) continue;
    const slots = def.slots.filter((s) => CONTENT_SLOTS.has(s));
    for (const slot of slots) {
      if (productionOf(e, slot, def) === "missing") {
        out.push(makeAuditFinding({ domain: "narrative", signal: "coverage", rule: `missing-${slot}`, severity: "warn", entityId: entityStudioId(snapshot.project, e), lane, msg: `${e.kind} ${e.id} is missing its ${slot} slot`, source: e.source ?? null }));
      }
    }
  }
  return out;
}

/**
 * Art coverage: when the project tracks art (the snapshot has at least one art_slot entity, i.e. an art manifest was
 * ingested), a character-kind entity with no linked art_slot, or only art_slots whose production is "missing", gets one
 * info coverage finding. Projects with no art_slot entities are unchanged. Distinct from the text/lore rule above (that one
 * reads the entity's own text/lore slot; this one reads the art_slot entities linking to it), so nothing double-counts.
 */
export function artCoverageFindings(snapshot, { lane = null, table = KIND_TABLE } = {}) {
  // character kinds (KindDef.character) should have a portrait/sprite when the project tracks art at all
  const ART_CHARACTER_KINDS = new Set(table.defs.filter((d) => d.character).map((d) => d.kind));
  const ents = snapshot.entities ?? [];
  const arts = ents.filter((e) => e.kind === "art_slot");
  if (!arts.length) return [];
  const present = new Set();
  for (const a of arts) {
    if (a.production === "missing") continue;
    for (const l of a.links ?? []) if (l.project === undefined && ART_CHARACTER_KINDS.has(l.kind)) present.add(`${l.kind}\u0000${l.id}`);
  }
  const out = [];
  for (const e of ents) {
    if (!ART_CHARACTER_KINDS.has(e.kind) || present.has(`${e.kind}\u0000${e.id}`)) continue;
    out.push(makeAuditFinding({ domain: "narrative", signal: "coverage", rule: "missing-art", severity: "info", entityId: entityStudioId(snapshot.project, e), lane, msg: `${e.kind} ${e.id} has no art (portrait or sprite)`, source: e.source ?? null }));
  }
  return out;
}

/**
 * Signoff (asset status): entities whose primary slot is still placeholder / ai-draft / needs-review. This is where the
 * csv status column lands (the EFI adapter maps status -> production); a "final" (OWNER-OK) or "missing" slot is not it.
 */
export function signoffFindings(snapshot, { lane = null, table = KIND_TABLE } = {}) {
  const out = [];
  for (const e of snapshot.entities ?? []) {
    const def = table.byKind.get(e.kind);
    if (!def) continue;
    const primary = def.slots[0];
    const state = productionOf(e, primary, def);
    if (state && NOT_FINAL.has(state)) {
      out.push(makeAuditFinding({ domain: "narrative", signal: "signoff", rule: "production-status", severity: state === "placeholder" ? "info" : "warn", entityId: entityStudioId(snapshot.project, e), lane, msg: `${e.kind} ${e.id} ${primary} slot is ${state}`, source: e.source ?? null }));
    }
  }
  return out;
}

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
/** Deterministic order: signal, entityId, source path, source line, msg. */
export function sortAudit(audit) {
  return [...audit].sort((a, b) =>
    (SIGNAL_ORDER.get(a.signal) - SIGNAL_ORDER.get(b.signal))
    || cmpStr(a.entityId ?? "", b.entityId ?? "")
    || cmpStr(a.source?.path ?? "", b.source?.path ?? "")
    || ((a.source?.line ?? 0) - (b.source?.line ?? 0))
    || cmpStr(a.msg, b.msg));
}
