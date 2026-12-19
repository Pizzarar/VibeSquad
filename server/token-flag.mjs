// idea-2821: the lead token flag (100k; older builds said 150k) is a nudge to the lead only, never an owner needs-you card.
// Leaf module (no server imports beyond user-settings) so the runner backend's archive path can clear it without an import cycle.
import { LEGACY_NEEDS_LABEL, LEGACY_NEEDS_REASON } from "./user-settings.mjs";

export const SOFT_FLAG_REASON = "Lead at 100k+ tokens: wrap up and hand off at a good stopping point";

// Older builds set the agent's needs-you label to one of these reasons; they are cleared on retire/archive and by a boot sweep.
export const TOKEN_FLAG_REASONS = Object.freeze([
  SOFT_FLAG_REASON,
  "Lead at 150k+ tokens: wrap up and hand off at a good stopping point",
]);
const TOKEN_FLAG_REASON_SET = new Set(TOKEN_FLAG_REASONS);
const isTokenFlagText = (v) => TOKEN_FLAG_REASON_SET.has(String(v ?? "").trim());

/**
 * Label patch that clears a token-flag needs-you (current and legacy keys), or null when the agent carries none. Only an exact
 * token-flag reason matches: any other needs-you (an owner ask set since, a different reason) is left alone.
 */
export function tokenFlagClearPatch(agentOrLabels) {
  const l = (agentOrLabels?.labels && typeof agentOrLabels.labels === "object" ? agentOrLabels.labels : agentOrLabels) ?? {};
  const patch = {};
  if (isTokenFlagText(l["needs-you"])) {
    const reason = l["needs-you-reason"];
    if (reason === undefined || reason === "" || isTokenFlagText(reason)) {
      Object.assign(patch, { "needs-you": "", "needs-you-reason": "", "needs-you-at": "" });
    }
  }
  if (isTokenFlagText(l[LEGACY_NEEDS_LABEL])) {
    const reason = l[LEGACY_NEEDS_REASON];
    if (reason === undefined || reason === "" || isTokenFlagText(reason)) {
      Object.assign(patch, { [LEGACY_NEEDS_LABEL]: "", [LEGACY_NEEDS_REASON]: "" });
    }
  }
  return Object.keys(patch).length ? patch : null;
}

