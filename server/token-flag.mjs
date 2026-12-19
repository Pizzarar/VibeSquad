// idea-2821: the lead token flag (100k; older builds said 150k) is a nudge to the lead only, never an owner needs-you card.
// Leaf module (no server imports beyond user-settings) so the runner backend's archive path can clear it without an import cycle.
import { LEGACY_NEEDS_LABEL, LEGACY_NEEDS_REASON, LEGACY_NEEDS_UNTIL } from "./user-settings.mjs";

// Every label key a needs-you card lives in (current + legacy), its owner snooze (`-until`) included. Writers that re-send a
// stored label snapshot drop these, so a stale snapshot can never overwrite an owner ask, clear or snooze set after it was read
// (labels merge per key in the runner).
export const NEEDS_YOU_LABEL_KEYS = Object.freeze([
  "needs-you", "needs-you-reason", "needs-you-at", "needs-you-until",
  LEGACY_NEEDS_LABEL, LEGACY_NEEDS_REASON, LEGACY_NEEDS_UNTIL,
]);
export function withoutNeedsYouLabels(labels) {
  const out = { ...(labels ?? {}) };
  for (const k of NEEDS_YOU_LABEL_KEYS) delete out[k];
  return out;
}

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

/**
 * A Decision Desk item (or a decision-owners.json transfer snapshot, `{ ask, rawText }`) that is a token-flag needs-you label.
 * Label items only (`source` absent on a snapshot): a logged `vs log needs-you` entry is an agent's own ask and is never matched.
 */
export function isTokenFlagItem(item) {
  if (!item || typeof item !== "object") return false;
  if (item.source !== undefined && item.source !== "label") return false;
  return isTokenFlagText(item.ask) || isTokenFlagText(item.rawText);
}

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

/**
 * Compare-and-clear requests for a token-flag needs-you, one per label group (current keys, legacy keys), or [] when the
 * snapshot carries none. Each is `{ labels, ifLabels }` for RunnerBackend.updateLabelsIf: the runner clears a group only if, at
 * write time, its needs-you is still exact token-flag text (and its reason empty or token-flag text), so an owner ask set after
 * the snapshot survives. opts.always returns both groups' ops whatever the snapshot holds.
 */
export function tokenFlagClearOps(agentOrLabels, { always = false } = {}) {
  // always: both groups regardless of the snapshot (retire paths, whose snapshot may predate a flag); the runner still compares.
  const patch = always
    ? { "needs-you": "", [LEGACY_NEEDS_LABEL]: "" }
    : tokenFlagClearPatch(agentOrLabels);
  if (!patch) return [];
  const reasons = [...TOKEN_FLAG_REASONS];
  const ops = [];
  if ("needs-you" in patch) {
    ops.push({
      labels: { "needs-you": "", "needs-you-reason": "", "needs-you-at": "" },
      ifLabels: { "needs-you": reasons, "needs-you-reason": ["", ...reasons] },
    });
  }
  if (LEGACY_NEEDS_LABEL in patch) {
    ops.push({
      labels: { [LEGACY_NEEDS_LABEL]: "", [LEGACY_NEEDS_REASON]: "" },
      ifLabels: { [LEGACY_NEEDS_LABEL]: reasons, [LEGACY_NEEDS_REASON]: ["", ...reasons] },
    });
  }
  return ops;
}
