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
export const NEEDS_YOU_CHAT_FYI_MAX_TEXT = 600;
export const NEEDS_YOU_CHAT_FYI_PREFIX = "FYI — going ahead on lean";
export const NEEDS_YOU_NO_CARD_NOTICE = "no card: proceeding on lean; logged as team-log FYI decision";
export const NEEDS_YOU_MOVED_TO_CHAT_REASON = "moved to chat";

const BUTTON_ONLY_REF_RE = /^(?:remote-gui|remote-launch|review-waiver|sweep-apply|worktree-sweep-apply|catch-up-shared-main|shared-main-catchup|proposal-authorize|pairing|pair|device|mintedby):/i;
const SENSITIVE_REF_RE = /^(?:secret|secrets|credential|credentials|token|api[-_]?key|private[-_]?key|signing[-_]?key|keystore|password|env|push|master[-_]?push|git[-_]?push|delete|remove|drop|destroy|purge|billing|money|payment|spend|charge|invoice|stripe|paypal|refund|purchase|irreversible|public[-_]?outward|outward|external|third[-_]?party|spawn[-_]?hold|hold|security|tier[-_]?a|release|publish):/i;
const PROTECTED_LEGACY_TEXT_RE = /\b(?:master[\s-]?push|git\s+push|push\b[^\n]{0,40}\b(?:origin\/)?master|secrets?|api[\s_-]?keys?|credentials?|private[\s_-]?keys?|passwords?|tokens?|delete|destroy|drop\s+table|purge|rm\s+-rf|money|billing|spend|charge|payment|invoice|credits?|purchase|overage|balance|tier[\s-]?a|security|waivers?|release|publish|restart-request|spawn[\s-]?hold|irreversible|public[\s-]?outward|third[\s-]?part(?:y|ies)|external\s+services?|remote[\s-]?gui|pairing|revoke)\b|\$\d/i;
const SYSTEM_NEEDS_YOU_AGENTS = new Set(["vibesquad-server", "model-drift", "runner", "server"]);

export const isNeedsYouType = (type) => type === "needs-you" || type === LEGACY_NEEDS_LABEL;

const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim();

/**
 * Classify a raw `gate` value:
 *  - "missing": undefined or null
 *  - "none": explicit "none" (case-insensitive)
 *  - "hard": a valid canonical hard gate in NEEDS_YOU_GATES
 *  - "invalid": blank string, non-string, legacy-only gate, or any unknown value (fail-closed: never downgrade to chat FYI)
 */
export function classifyNeedsYouGate(raw) {
  if (raw === undefined || raw === null) return "missing";
  if (typeof raw !== "string") return "invalid";
  const v = norm(raw);
  if (!v) return "invalid";
  if (v.toLowerCase() === "none") return "none";
  return normalizeNeedsYouGate(v) ? "hard" : "invalid";
}

function hasProtectedNeedsYouRef(refs) {
  if (refs === undefined || refs === null) return false;
  if (!Array.isArray(refs)) return true;
  return refs.some((r) => typeof r !== "string" || BUTTON_ONLY_REF_RE.test(r) || SENSITIVE_REF_RE.test(r));
}

function hasProtectedNeedsYouText({ text, summary, decides, do: leanDo, alt } = {}) {
  const alts = typeof alt === "string" ? [alt] : Array.isArray(alt) ? alt : [];
  const parts = [text, summary, decides, leanDo, ...alts]
    .filter((v) => typeof v === "string" && v.trim());
  return parts.length > 0 && PROTECTED_LEGACY_TEXT_RE.test(parts.join(" "));
}

/**
 * D0a: true only for a new ordinary, reversible needs-you ask with an EXPLICIT `gate: "none"`
 * and no typed owner action, cardType, protected/sensitive/malformed ref, protected-topic wording,
 * slot/replaces/askNonce target, or system-alert agent.
 * Missing/omitted gate and free-form text are NOT positive evidence that an ask is ordinary:
 * missing gates, explicit hard gates, invalid/ambiguous/blank/legacy gates, holds/metadata,
 * and protected topics all fail closed (return false -> keep Decision Desk card).
 */
export function isOrdinaryNewNeedsYou({ type, gate, gateAmbiguous, kind, action, cardType, refs, slot, replaces, askNonce, agent, text, summary, decides, do: leanDo, alt } = {}) {
  if (!isNeedsYouType(type)) return false;
  if (gateAmbiguous === true) return false;
  if (classifyNeedsYouGate(gate) !== "none") return false;
  if (String(kind ?? "").trim().toLowerCase() === "action" || action !== undefined) return false;
  if (cardType !== undefined && cardType !== null && String(cardType).trim() !== "") return false;
  if (slot || replaces || askNonce) return false;
  if (SYSTEM_NEEDS_YOU_AGENTS.has(String(agent ?? "").trim().toLowerCase())) return false;
  if (hasProtectedNeedsYouRef(refs)) return false;
  if (hasProtectedNeedsYouText({ text, summary, decides, do: leanDo, alt })) return false;
  return true;
}

/**
 * D0b: true only for an existing log needs-you entry explicitly stamped as confirmed ordinary (`gateExplicitNone: true` + `gate: "none"`),
 * with no typed/button-only/sensitive/slot/system-alert markers and no protected-topic wording.
 * Pre-stamp legacy rows (missing `gate` or historical flattened `gate: "none"`), invalid gates, hard gates, and protected/ambiguous entries stay actionable.
 * Note (L1): new ordinary asks with explicit `gate: "none"` route directly to `chatFyi` decisions instead of writing `needs-you` rows,
 * and new fail-closed rows never stamp `gateExplicitNone: true`, so stored-log migration is intentionally inert on pre-stamp historical logs
 * to preserve legacy uncertain asks unless a row carries an explicit `gateExplicitNone: true` stamp.
 */
export function isConfirmedOrdinaryLegacyNeedsYou(entry) {
  if (!entry || typeof entry !== "object") return false;
  if (!isNeedsYouType(entry.type)) return false;
  if (entry.gateExplicitNone !== true) return false;
  if (typeof entry.gate !== "string" || norm(entry.gate).toLowerCase() !== "none") return false;
  if (entry.gateAmbiguous === true) return false;
  if (String(entry.kind ?? "").trim().toLowerCase() === "action" || entry.action !== undefined) return false;
  if (typeof entry.cardType === "string" && entry.cardType.trim() !== "") return false;
  if (typeof entry.slot === "string" && entry.slot.trim() !== "") return false;
  if (typeof entry.askNonce === "string" && entry.askNonce.trim() !== "") return false;
  if (SYSTEM_NEEDS_YOU_AGENTS.has(String(entry.agent ?? "").trim().toLowerCase())) return false;
  if (hasProtectedNeedsYouRef(entry.refs)) return false;
  if (hasProtectedNeedsYouText(entry)) return false;
  return true;
}

/** Format the One Chat FYI note for an ordinary ask routed out of Decision Desk, bounded to maxLen (default 600). */
export function formatChatFyiText(ask, lean = "", { movedFromLegacy = false, maxLen = NEEDS_YOU_CHAT_FYI_MAX_TEXT } = {}) {
  const cleanAsk = norm(ask);
  const cleanLean = norm(lean);
  const base = cleanLean
    ? `${NEEDS_YOU_CHAT_FYI_PREFIX}: ${cleanLean} — ${cleanAsk}`
    : `${NEEDS_YOU_CHAT_FYI_PREFIX} — ${cleanAsk}`;
  const suffix = movedFromLegacy ? ` (${NEEDS_YOU_MOVED_TO_CHAT_REASON})` : "";
  const full = `${base}${suffix}`;
  if (!Number.isFinite(maxLen) || maxLen <= 0 || full.length <= maxLen) return full;
  if (suffix && maxLen > suffix.length + 1) {
    return `${base.slice(0, maxLen - suffix.length - 1).trimEnd()}…${suffix}`;
  }
  return maxLen > 1 ? `${full.slice(0, maxLen - 1).trimEnd()}…` : full.slice(0, maxLen);
}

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
  const gateAmbiguous = hasGate && classifyNeedsYouGate(raw.gate) === "invalid";
  const gate = hasGate ? normalizeNeedsYouGate(raw.gate) || "none" : "";
  if (!hasD1) return { gate, ...(gateAmbiguous ? { gateAmbiguous: true } : {}) };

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
    ...(gateAmbiguous ? { gateAmbiguous: true } : {}),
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

