import { createHash } from "node:crypto";
import { legacyProfileRole } from "./legacy-profile-roles.mjs";
import { isReviewRole, lookupRole } from "./role-route.mjs";

/** Label storing the short SHA-256 hash of the rendered shared-rules block last delivered to an agent. */
export const RULES_HASH_LABEL = "vs.rules-hash";

/** Roles whose lifecycle receives shared-rules refresh notes. */
const REFRESHABLE_ROLES = new Set(["lead", "brainstorm", "worker"]);

/** Profile role keys that must never receive injected rules notes (verdict format / read-only checks / digests). */
const SKIP_ROLE_KEYS = new Set([
  "review",
  "reviewer",
  "ux-review",
  "pre-check",
  "precheck",
  "digest",
  "audit",
  "art-director",
]);

/** Matches current, legacy, or ad-hoc review/pre-check/ux-review/audit/digest/art-director profile names. */
const SKIP_PROFILE_RE = /^(?:review|ux[- ]?review|pre[- ]?check|precheck|audit|digest|art[- ]?director)(?:\s|-|$)/i;

const SLASH_CMD_RE = /^\s*\/[a-z]/i;

/** Deterministic short hash of a rendered shared-rules block. */
export function hashRulesBlock(text) {
  const normalized = String(text ?? "").replace(/\r\n/g, "\n").trim();
  return createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16);
}

/** True when `text` starts with a slash command (must stay the turn's whole text). */
export function isSlashInput(text) {
  return SLASH_CMD_RE.test(String(text ?? ""));
}

/**
 * True when an agent should receive shared-rules refresh stamps/notes.
 * Skips retired roles, mock seats, text-only seats, attested Tier A reviews,
 * digests, Review, UX-Review, Pre-check, Audit, and Art Director agents.
 */
export function shouldRefreshRulesForRole({ role, profile, roleKey, labels = {} } = {}) {
  const r = String(role ?? labels?.role ?? "").trim().toLowerCase();
  if (!REFRESHABLE_ROLES.has(r)) return false;
  if (labels?.["vs.attested-tier-a"]) return false;
  if (labels?.mockSeat === "1" || labels?.["vs.tools"] === "none") return false;
  if (labels?.digestFor || labels?.digestTurn) return false;
  const prof = String(profile || labels?.profile || "").trim();
  const rk = String(
    roleKey ||
      lookupRole(prof)?.key ||
      legacyProfileRole(prof)?.role ||
      "",
  ).trim().toLowerCase();
  if (rk && SKIP_ROLE_KEYS.has(rk)) return false;
  if (prof && (isReviewRole(prof) || SKIP_PROFILE_RE.test(prof))) return false;
  return true;
}

/**
 * True when a specific outbound send to `agent` is eligible for a rules-refresh prepend.
 */
export function shouldRefreshRules(agent, text, opts = {}) {
  if (!agent || typeof agent !== "object") return false;
  if (opts?.steerOnly === true || opts?.resendOwnerInput === true) return false;
  if (typeof text !== "string" || !text.trim()) return false;
  if (isSlashInput(text)) return false;
  const labels = agent.labels && typeof agent.labels === "object" ? agent.labels : {};
  if (/^\s*\(old\)/i.test(String(agent.title ?? ""))) return false;
  return shouldRefreshRulesForRole({
    role: labels.role ?? agent.role,
    profile: labels.profile ?? agent.profile,
    labels,
  });
}

/** Opening line of a prepended rules-refresh note. */
export const RULES_REFRESH_PREFIX = "Shared rules updated since you started; current rules:\n";

/** Closing delimiter separating a prepended rules-refresh note from the original message body. */
export const RULES_REFRESH_END_MARKER = "End of updated shared rules.";

/** Prefix note announcing updated shared rules. */
export function formatRulesRefreshNote(currentBlock) {
  return `${RULES_REFRESH_PREFIX}${String(currentBlock ?? "").trim()}\n\n${RULES_REFRESH_END_MARKER}`;
}

/** Prepend the refresh note to an outbound prompt. */
export function prependRulesRefreshNote(text, currentBlock) {
  return `${formatRulesRefreshNote(currentBlock)}\n\n${text}`;
}

/** Strip a leading rules-refresh note from a persisted/displayed message text when present. */
export function stripRulesRefreshNote(text) {
  if (typeof text !== "string" || !text.startsWith(RULES_REFRESH_PREFIX)) return text;
  const sep = `\n\n${RULES_REFRESH_END_MARKER}\n\n`;
  const end = text.indexOf(sep, RULES_REFRESH_PREFIX.length);
  if (end < 0) return text;
  const rest = text.slice(end + sep.length);
  return rest.length > 0 ? rest : text;
}
