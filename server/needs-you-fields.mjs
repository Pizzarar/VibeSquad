// @desk D1 (docs/PLAN_DESK_DECISION_DESK.md): structured fields for `vs log needs-you` and `/__vibesquad/log`.
// Uses the same field names as `vs:decision` (summary = ask, do = lean, alt = options), plus `decides` and `kind`.
// Pure helpers; no heavy imports (mirrors server/plan-log.mjs).
import { LEGACY_NEEDS_LABEL } from "./user-settings.mjs";
import { validateOwnerAction } from "./owner-actions.mjs";

// These three kinds also serve the Assistant inference and MCP report schemas.
export const NEEDS_YOU_KINDS = ["yesno", "answer", "offscreen"];
// idea-4492 / idea-4603: hard gates that warrant an owner needs-you card (warn-only friction, never a refusal).
// Private-repo master pushes and reversible scope changes in git trees no longer warrant owner Decide cards.
export const NEEDS_YOU_GATES = ["secrets", "delete", "money", "tierA-security", "irreversible", "public-outward"];
export const NEEDS_YOU_GATE_SET = new Set(NEEDS_YOU_GATES);
// Kept accepted on read (server/decisions.mjs) so existing logged entries preserve their recorded gate.
export const LEGACY_NEEDS_YOU_GATES = ["master-push", "scope-change"];
const NEEDS_YOU_GATE_BY_LOWER = new Map(NEEDS_YOU_GATES.map((g) => [g.toLowerCase(), g]));
const LEGACY_NEEDS_YOU_GATE_BY_LOWER = new Map(LEGACY_NEEDS_YOU_GATES.map((g) => [g.toLowerCase(), g]));
const logKinds = [...NEEDS_YOU_KINDS, "action"];
const logKindSet = new Set(logKinds);
export const NEEDS_YOU_KIND_SET = new Set(NEEDS_YOU_KINDS);
export const NEEDS_YOU_MAX_FIELD = 240;
export const NEEDS_YOU_MAX_ALTS = 6;

export const isNeedsYouType = (type) => type === "needs-you" || type === LEGACY_NEEDS_LABEL;

const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

function checkStringField(name, raw) {
  if (typeof raw !== "string") throw new Error(`${name} must be a string`);
  const v = norm(raw);
  if (!v) throw new Error(`${name} cannot be empty`);
  if (v.length > NEEDS_YOU_MAX_FIELD) throw new Error(`${name} is ${v.length} chars, limit ${NEEDS_YOU_MAX_FIELD}`);
  return v;
}

export function validateNeedsYouSlot(raw) {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^[a-z0-9._-]{1,64}$/.test(raw)) {
    throw new Error("--slot needs 1–64 characters from a-z, 0-9, '.', '_' or '-'");
  }
  return raw;
}

/** Normalize a `gate` value to one of NEEDS_YOU_GATES (canonical casing), or "" when missing/unknown.
 * Pass `{ allowLegacy: true }` when reading stored log entries so old `master-push`/`scope-change` records stay intact. */
export function normalizeNeedsYouGate(raw, { allowLegacy = false } = {}) {
  if (typeof raw !== "string") return "";
  const lower = norm(raw).toLowerCase();
  return NEEDS_YOU_GATE_BY_LOWER.get(lower) ?? (allowLegacy ? LEGACY_NEEDS_YOU_GATE_BY_LOWER.get(lower) : undefined) ?? "";
}

/**
 * Validate and normalize optional structured fields on a `needs-you` log entry.
 * Returns `null` when no structured fields were provided (free-text entries stay unchanged)
 * or when `type` is not `needs-you`. Rejects invalid `kind`, bad types, >6 alts, or fields >240 chars.
 * `gate` alone never synthesizes `summary` (so unstructured entries keep `structured: false`) and unknown values become `"none"`.
 */
export function validateNeedsYouFields(type, text, raw = {}) {
  if (raw.action !== undefined && !isNeedsYouType(type)) throw new Error("action applies to needs-you entries only");
  if (!isNeedsYouType(type)) return null;
  const hasSummary = raw.summary !== undefined;
  const hasDecides = raw.decides !== undefined;
  const hasDo = raw.do !== undefined;
  const hasAlt = raw.alt !== undefined && !(Array.isArray(raw.alt) && raw.alt.length === 0);
  const hasKind = raw.kind !== undefined;
  const hasAction = raw.action !== undefined;
  const hasGate = raw.gate !== undefined;
  const hasD1 = hasSummary || hasDecides || hasDo || hasAlt || hasKind || hasAction;
  if (!hasD1 && !hasGate) return null;
  const gate = hasGate ? normalizeNeedsYouGate(raw.gate) || "none" : "";
  if (!hasD1) return { gate };

  const summary = hasSummary ? checkStringField("summary", raw.summary) : checkStringField("summary", String(text ?? ""));
  const decides = hasDecides ? checkStringField("decides", raw.decides) : "";
  const doVal = hasDo ? checkStringField("do", raw.do) : "";

  let alts = [];
  if (hasAlt) {
    const list = typeof raw.alt === "string" ? [raw.alt] : Array.isArray(raw.alt) ? raw.alt : null;
    if (!list) throw new Error("alt must be an array of strings");
    if (list.length > NEEDS_YOU_MAX_ALTS) throw new Error(`alt has ${list.length} options, max ${NEEDS_YOU_MAX_ALTS}`);
    alts = list.map((item) => checkStringField("alt", item));
    if (doVal) alts = alts.filter((a) => a.toLowerCase() !== doVal.toLowerCase());
  }

  let kind = "";
  if (hasKind) {
    if (typeof raw.kind !== "string") throw new Error(`invalid kind (expected: ${logKinds.join(", ")})`);
    const k = norm(raw.kind).toLowerCase();
    if (!logKindSet.has(k)) {
      throw new Error(`invalid kind "${raw.kind}" (expected: ${logKinds.join(", ")})`);
    }
    kind = k;
  }
  if (kind === "action" && !hasAction) throw new Error("kind action requires an action payload");
  if (hasAction && kind !== "action") throw new Error("action requires kind action");

  return {
    summary,
    ...(decides ? { decides } : {}),
    ...(doVal ? { do: doVal } : {}),
    ...(alts.length ? { alt: alts } : {}),
    ...(kind ? { kind } : {}),
    ...(gate ? { gate } : {}),
    ...(hasAction ? { action: validateOwnerAction(raw.action) } : {}),
  };
}

/**
 * @desk C3 (PLAN_DESK_DD_CHOICES): does an ask name lettered options ("A, B, or C", "A/B/C", "(a) ... or (b)",
 * "option A", "Option 1/2")? Warn-only heuristic, tuned against false positives:
 *  - a standalone uppercase letter A-F needs a second, different marker next to it (", " / "/" / "or" / "vs"), so the
 *    article "A" at a sentence start and a lone "Plan B" never match;
 *  - letters are case-sensitive uppercase, so the article "a" never matches; "(a)"/"(b)" needs two distinct markers
 *    (a single "(a)" is a footnote);
 *  - "option A" (letter uppercase) counts alone; numbers need a pair ("Option 1/2", "option 1 or 2"), so "option 2" alone does not.
 */
export const NEEDS_YOU_LETTERED_WARNING = "this needs-you names lettered/numbered options but has no alt; pass one alt (CLI --alt) \"<option, defined in one line>\" per option so the owner sees each choice";
export const NEEDS_YOU_BARE_LEAN_WARNING = "this needs-you lean is a bare letter that no alt defines; spell out the lean (\"B: <what it means>\") or pass a matching alt (CLI --alt) starting with that letter";
export const NEEDS_YOU_GATE_WARNING = "needs-you is for hard gates only (secrets, irreversible deletes, money, Tier A security, irreversible or public-outward actions incl. messaging third parties/external services). Private-repo master pushes and reversible work act on lean and report after (R13).";

export function namesLetteredOptions(text) {
  const t = String(text ?? "").replace(/\bA\s*\/\s*B[\s-]+test(?:ing|s)?\b/gi, " _ ");
  const paren = new Set([...t.matchAll(/\(([a-fA-F])\)/g)].map((m) => m[1].toLowerCase()));
  if (paren.size >= 2) return true;
  if (/(?<![\w'’-])([A-F])\s*(?:\/|,\s*(?:or\s+)?|\s+or\s+|\s+vs\.?\s+)(?!\1)[A-F](?![\w'’+-])/.test(t)) return true;
  if (/\b[Oo]ptions?\s+(?:[A-F]\b|\d\s*[\/,]\s*\d|\d\s+(?:or|and)\s+\d)/.test(t)) return true;
  return false;
}

/** Bare-letter lean ("B", "(b)", "Option B", "B.", "B:", "B)", "B -") -> uppercase letter, else "". */
export function bareLeanLetter(lean) {
  const m = /^\s*(?:option\s+)?\(?([A-Za-z])\)?(?:[.:]|\s+[-–—])?\s*$/i.exec(String(lean ?? ""));
  return m ? m[1].toUpperCase() : "";
}

/** Leading explicit letter label on an alt ("Option B: …", "(b) …", "B: …", "B) …", "B. …", "B - …", "B") -> uppercase letter, else "". */
export function altLetterLabel(alt) {
  const m = /^\s*(?:option\s+([A-Za-z])(?![A-Za-z0-9])|\(([A-Za-z])\)|([A-Za-z])(?:[.:)]|\s+[-–—]|\s*$))/i.exec(String(alt ?? ""));
  return m ? (m[1] ?? m[2] ?? m[3]).toUpperCase() : "";
}

/** C2b / idea-1155: option index a bare-letter lean names among lettered alts, else -1. */
export function findLeanAltIndex(lean, alts = []) {
  const letter = bareLeanLetter(lean);
  if (!letter) return -1;
  return (Array.isArray(alts) ? alts : []).findIndex((a) => altLetterLabel(a) === letter);
}

/** idea-1155: true when a needs-you lean is a bare letter and no alt starts with that letter label. */
export function isUnmatchedBareLean(lean, alts = []) {
  return Boolean(bareLeanLetter(lean)) && findLeanAltIndex(lean, alts) < 0;
}

/** Non-blocking warnings for a needs-you entry (CLI stderr and MCP report). */
export function needsYouWarnings(type, text, fields = null) {
  if (!isNeedsYouType(type)) return [];
  const alts = Array.isArray(fields?.alt) ? fields.alt : [];
  const warnings = [];
  if (!normalizeNeedsYouGate(fields?.gate)) warnings.push(NEEDS_YOU_GATE_WARNING);
  if (namesLetteredOptions(text) && alts.length === 0) warnings.push(NEEDS_YOU_LETTERED_WARNING);
  if (isUnmatchedBareLean(fields?.do, alts)) warnings.push(NEEDS_YOU_BARE_LEAN_WARNING);
  return warnings;
}

