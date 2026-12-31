// idea-2880: the lead context thresholds and the lead note's context sentence, in one leaf module (no imports) so the server
// (lead-handoff.mjs, teams-file.mjs, profiles.mjs), the plugin (hooks/agent-duties.ts) and the browser (src/teams.ts,
// src/profiles.ts) read the same numbers. The flag default matches the installed registry (leadFlagTokens 150k, the value the
// EXP17 compaction data covers). Change a number here, never in prose: the note text is rendered from these.

export const LEAD_FLAG_DEFAULT = 150_000;
export const LEAD_AUTO_HANDOFF_DEFAULT = 250_000;
export const LEAD_HARD_CAP_DEFAULT = 300_000;
// Turn-count lead rotation is retired.

/** 150000 -> "150k" (whole thousands; 1500 -> "1.5k"). */
export function kTokens(n) {
  const k = Number(n) / 1000;
  return `${Number.isInteger(k) ? k : Number(k.toFixed(1))}k`;
}

/**
 * The lead's context rule, rendered from the thresholds (default: the code defaults above, which the registry matches).
 * Compact-first (idea-2880 / idea-3849 / idea-3939 / Hub80): at the flag VS compacts the lead in place where supported with no life cap;
 * if compaction fails or the provider cannot compact, the lead keeps working. A lead can run `vs lead handoff --reason "<why>"`
 * when wedged or when the owner asks; context size, tokens, stopping points, routine handoffs and compaction thresholds never qualify.
 * VS auto-hands off at autoHandoffTokens, hard cap hardCapTokens.
 */
export function leadContextNote({ flagTokens = LEAD_FLAG_DEFAULT, autoHandoffTokens = LEAD_AUTO_HANDOFF_DEFAULT, hardCapTokens = LEAD_HARD_CAP_DEFAULT } = {}) {
  return `VS compacts in place at ~${kTokens(flagTokens)} (leadFlagTokens). If unable, keep working. Wedged/owner asks? \`vs lead handoff --reason "<why>"\`. Context size, tokens, stopping points, routine handoffs and compaction thresholds never qualify. Auto-handoff ${kTokens(autoHandoffTokens)}, hard cap ${kTokens(hardCapTokens)}.`;
}
