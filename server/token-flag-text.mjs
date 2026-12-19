// idea-2821: the lead token flag's needs-you text, with no imports, so the browser (src/teams.ts attentionOf) and the server
// (token-flag.mjs, decisions.mjs) match the exact same strings.

// idea-2880: no number in the text (the flag is the configured leadFlagTokens, and leads compact in place first). This reason
// only goes with the wrap-up nudge, i.e. when the compaction at the flag did not run or did not help.
export const SOFT_FLAG_REASON = "Lead past its context flag and not compacted: wrap up and hand off at a good stopping point";

// Older builds set the agent's needs-you label to one of these reasons; they are cleared on retire/archive and by a boot sweep.
export const TOKEN_FLAG_REASONS = Object.freeze([
  SOFT_FLAG_REASON,
  "Lead at 100k+ tokens: wrap up and hand off at a good stopping point",
  "Lead at 150k+ tokens: wrap up and hand off at a good stopping point",
]);
const TOKEN_FLAG_REASON_SET = new Set(TOKEN_FLAG_REASONS);
// Exact match on the whole reason. The only normalization is the edge .trim() the Decision Desk itself applies when it reads a
// needs-you label (decisions.mjs labelNeedsYou / norm), so the matcher and the card the owner sees agree on what "the same text" is.
export const isTokenFlagText = (v) => TOKEN_FLAG_REASON_SET.has(String(v ?? "").trim());

// idea-2821 r9: THE one reader of an agent's needs-you label. Every owner-hold reader (Decision Desk, idle-kick hold, Web Push,
// attentionOf, drawer controls, agent headers, mark-read, `vs` status) goes through these, so a token flag an older build left
// behind (cleanup keeps an unstamped one on a live lead until it retires) is never an owner request anywhere.
// Legacy key names are assembled at runtime (same as user-settings.mjs / src/userName.ts) and kept local: this module has no imports.
const LEGACY_NEEDS = "needs-" + "au" + "b";
const NEEDS_VALUE_KEYS = Object.freeze(["needs-you", LEGACY_NEEDS]);
const NEEDS_REASON_KEYS = Object.freeze(["needs-you-reason", LEGACY_NEEDS + "-reason"]);
const NEEDS_UNTIL_KEYS = Object.freeze(["needs-you-until", LEGACY_NEEDS + "-until"]);
const firstOf = (l, keys) => {
  for (const k of keys) if (l[k]) return String(l[k]);
  return "";
};

/**
 * The agent's needs-you label as every reader composes it (current key, else legacy), or null when there is none or it is
 * "cleared". `{ value, reason, at, untilMs, snoozed, tokenFlag }`: reason falls back to the value; untilMs is NaN with no
 * snooze; tokenFlag is true when the reason is the lead token-flag text (the rule the Decision Desk has always applied).
 * Accepts an agent ({ labels }) or a bare labels record.
 */
export function needsYouLabelOf(agentOrLabels, now = Date.now()) {
  const raw = agentOrLabels && typeof agentOrLabels === "object" && agentOrLabels.labels && typeof agentOrLabels.labels === "object"
    ? agentOrLabels.labels
    : agentOrLabels;
  const l = raw && typeof raw === "object" ? raw : {};
  const value = firstOf(l, NEEDS_VALUE_KEYS).trim();
  if (!value || value === "cleared") return null;
  const reason = (firstOf(l, NEEDS_REASON_KEYS).trim() || value);
  const untilMs = Date.parse(firstOf(l, NEEDS_UNTIL_KEYS));
  return {
    value,
    reason,
    at: String(l["needs-you-at"] ?? "").trim(),
    untilMs,
    snoozed: Number.isFinite(untilMs) && untilMs > now,
    tokenFlag: isTokenFlagText(reason),
  };
}

/** The owner's open needs-you on this agent (snoozed or not; check `.snoozed`), or null: no label, cleared, or a token flag. */
export function ownerNeedsYouOf(agentOrLabels, now = Date.now()) {
  const ny = needsYouLabelOf(agentOrLabels, now);
  return ny && !ny.tokenFlag ? ny : null;
}
