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

// Older builds also wrote the flag as a bare marker value with the text in the reason (`needs-you="1"`,
// `needs-you-reason=<token text>`). The Decision Desk reads that as a token-flag card (reason || value), so cleanup matches it too.
export const TOKEN_FLAG_MARKERS = Object.freeze(["1", "true"]);
const MARKER_SET = new Set(TOKEN_FLAG_MARKERS);
const trimmed = (v) => String(v ?? "").trim();

// The two label groups a needs-you lives in. `at` is the instance stamp: only the current keys carry one, and a re-raise
// (current or legacy, via setNeedsYou) always rewrites it.
const GROUPS = Object.freeze([
  // Legacy first: the current group's clear blanks needs-you-at, which the legacy op pins too.
  { value: LEGACY_NEEDS_LABEL, reason: LEGACY_NEEDS_REASON, clear: [LEGACY_NEEDS_LABEL, LEGACY_NEEDS_REASON] },
  { value: "needs-you", reason: "needs-you-reason", clear: ["needs-you", "needs-you-reason", "needs-you-at"] },
]);

/** A group's (value, reason) is a token-flag needs-you: token text with an empty or token-text reason, or a marker + token reason. */
function isTokenFlagGroup(value, reason) {
  const v = trimmed(value);
  const r = trimmed(reason);
  if (isTokenFlagText(v)) return r === "" || isTokenFlagText(r);
  return MARKER_SET.has(v) && isTokenFlagText(r);
}

const labelsOf = (agentOrLabels) =>
  (agentOrLabels?.labels && typeof agentOrLabels.labels === "object" ? agentOrLabels.labels : agentOrLabels) ?? {};

/**
 * Label patch that clears a token-flag needs-you (current and legacy keys), or null when the agent carries none. Only a token-flag
 * reason matches (exact text, or a marker value with token-flag reason text): any other needs-you is left alone.
 */
export function tokenFlagClearPatch(agentOrLabels) {
  const l = labelsOf(agentOrLabels);
  const patch = {};
  for (const g of GROUPS) {
    if (isTokenFlagGroup(l[g.value], l[g.reason])) for (const k of g.clear) patch[k] = "";
  }
  return Object.keys(patch).length ? patch : null;
}

/**
 * Compare-and-clear requests for a token-flag needs-you, one per flagged label group (legacy keys, then current keys), or []
 * when the snapshot carries none. Each is `{ labels, ifLabels }` for RunnerBackend.updateLabelsIf.
 *
 * Snapshot mode (default): each op pins the flag INSTANCE the snapshot read: the group's value and reason exactly as read, and
 * `needs-you-at` (the instance stamp; absent reads as ""). A flag cleared and re-raised after the snapshot, an owner ask, clear
 * or anything else written since, makes the compare fail and the runner writes nothing.
 *
 * opts.always (retire / evict paths only, run right after VS's own retire write): ops for every token-flag shape of both groups,
 * whatever the snapshot shows, with no instance pin. The agent is leaving the live set, so any token-flag instance on it is stale
 * (the Desk never shows it; the boot sweep would clear it anyway); an owner ask is never token-flag text, so it still survives.
 */
export function tokenFlagClearOps(agentOrLabels, { always = false } = {}) {
  const reasons = [...TOKEN_FLAG_REASONS];
  const ops = [];
  if (always) {
    for (const g of GROUPS) {
      const labels = Object.fromEntries(g.clear.map((k) => [k, ""]));
      ops.push({ labels, ifLabels: { [g.value]: reasons, [g.reason]: ["", ...reasons] } });
      ops.push({ labels: { ...labels }, ifLabels: { [g.value]: [...TOKEN_FLAG_MARKERS], [g.reason]: reasons } });
    }
    return ops;
  }
  const l = labelsOf(agentOrLabels);
  const at = trimmed(l["needs-you-at"]);
  for (const g of GROUPS) {
    if (!isTokenFlagGroup(l[g.value], l[g.reason])) continue;
    ops.push({
      labels: Object.fromEntries(g.clear.map((k) => [k, ""])),
      ifLabels: { [g.value]: [trimmed(l[g.value])], [g.reason]: [trimmed(l[g.reason])], "needs-you-at": [at] },
    });
  }
  return ops;
}
