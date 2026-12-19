// idea-2821: the lead token flag's needs-you text, with no imports, so the browser (src/teams.ts attentionOf) and the server
// (token-flag.mjs, decisions.mjs) match the exact same strings.

export const SOFT_FLAG_REASON = "Lead at 100k+ tokens: wrap up and hand off at a good stopping point";

// Older builds set the agent's needs-you label to one of these reasons; they are cleared on retire/archive and by a boot sweep.
export const TOKEN_FLAG_REASONS = Object.freeze([
  SOFT_FLAG_REASON,
  "Lead at 150k+ tokens: wrap up and hand off at a good stopping point",
]);
const TOKEN_FLAG_REASON_SET = new Set(TOKEN_FLAG_REASONS);
// Exact match on the whole reason. The only normalization is the edge .trim() the Decision Desk itself applies when it reads a
// needs-you label (decisions.mjs labelNeedsYou / norm), so the matcher and the card the owner sees agree on what "the same text" is.
export const isTokenFlagText = (v) => TOKEN_FLAG_REASON_SET.has(String(v ?? "").trim());
