// idea-2880: the lead context thresholds and the lead note's context sentence, in one leaf module (no imports) so the server
// (lead-handoff.mjs, teams-file.mjs, profiles.mjs), the plugin (hooks/agent-duties.ts) and the browser (src/teams.ts,
// src/profiles.ts) read the same numbers. The flag default matches the installed registry (leadFlagTokens 150k, the value the
// EXP17 compaction data covers). Change a number here, never in prose: the note text is rendered from these.

export const LEAD_FLAG_DEFAULT = 150_000;
export const LEAD_AUTO_HANDOFF_DEFAULT = 250_000;
export const LEAD_HARD_CAP_DEFAULT = 300_000;
// idea-3051 / idea-3850: turn-count lead rotation is off by default (0); set leadTurnHandoff (Squad or top level) or VS_LEAD_TURN_HANDOFF to a positive integer to opt in.
export const LEAD_TURN_HANDOFF_DEFAULT = 0;

/** 150000 -> "150k" (whole thousands; 1500 -> "1.5k"). */
export function kTokens(n) {
  const k = Number(n) / 1000;
  return `${Number.isInteger(k) ? k : Number(k.toFixed(1))}k`;
}

/**
 * The lead's context rule, rendered from the thresholds (default: the code defaults above, which the registry matches).
 * Compact-first (idea-2880 / idea-3849 / Hub80): at the flag VS compacts the lead in place where supported with no life cap;
 * if compaction fails or the provider cannot compact, the lead keeps working (no 150k wrap-up nudge; healthy self-handoff refused
 * unless wedged with --reason). VS auto-hands off at autoHandoffTokens, hard cap hardCapTokens.
 */
export function leadContextNote({ flagTokens = LEAD_FLAG_DEFAULT, autoHandoffTokens = LEAD_AUTO_HANDOFF_DEFAULT, hardCapTokens = LEAD_HARD_CAP_DEFAULT } = {}) {
  return `Context management: at ~${kTokens(flagTokens)} (leadFlagTokens) VS compacts you in place where supported; if compaction fails or your provider cannot compact, keep working (healthy self-handoff refused unless wedged with --reason). VS auto-hands off at ${kTokens(autoHandoffTokens)}, hard cap ${kTokens(hardCapTokens)}.`;
}
