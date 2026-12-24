// Per-project canonical feature names and aliases, used for grouping on the Timeline and normalizing
// labels.feature on new worker spawns. Stored labels and records are never rewritten, so editing this
// file cleanly undoes or updates any merge.
//
// Matching rules (no fuzzy guessing):
//   - Case, spacing and punctuation are ignored when comparing names.
//   - A name matching any listed canonical name or alias resolves to that canonical name.
//   - "<X>: <something>" resolves to X's canonical name when X itself is a known name or alias.

/** @type {Readonly<Record<string, ReadonlyArray<{ name: string; aliases: ReadonlyArray<string> }>>>} */
export const FEATURE_ALIASES = Object.freeze({
  vibesquad: Object.freeze([
    Object.freeze({
      name: "New look",
      aliases: Object.freeze([
        "New vibesquad look from the final mock",
        "Final walk of all pages",
        "Home and decide on real data",
        "Usage and release pages in the new look",
        "Usage works on real data",
        "Release works on real projects",
        "Weird layer art: mascots, chrome and plain toggle",
      ]),
    }),
    Object.freeze({
      name: "One Decide",
      aliases: Object.freeze([
        "One decide",
        "One decide page",
        "Decide inline",
      ]),
    }),
    Object.freeze({
      name: "Cleanup",
      aliases: Object.freeze([
        "Automatic cleanup",
        "Storage cleanup",
      ]),
    }),
    Object.freeze({
      name: "One chat that stays put",
      aliases: Object.freeze([
        "Chat stays put",
      ]),
    }),
    Object.freeze({
      name: "One chat with terminal and files",
      aliases: Object.freeze([
        "Chat with terminal and files",
        "Full-size chat with tools",
        "Clean chat column",
      ]),
    }),
    Object.freeze({
      name: "Claude and Gemini review each other",
      aliases: Object.freeze([
        "Claude and Gemini review each other's work",
        "Review gate for mixed branches",
        "Review refused as mixed writer",
      ]),
    }),
    Object.freeze({
      name: "Fewer needless review and spawn refusals",
      aliases: Object.freeze([
        "Fewer false review waits",
      ]),
    }),
    Object.freeze({
      name: "Timeline Redux",
      aliases: Object.freeze([
        "Timeline order and honest status",
        "Timeline shows features",
        "Timeline like the picture, features instead of lanes",
      ]),
    }),
    Object.freeze({
      name: "Feature waves build themselves",
      aliases: Object.freeze([
        "Wave promise binding",
      ]),
    }),
    Object.freeze({
      name: "Try/Ship + swarm roadmap, P1-P5 at hours pace",
      aliases: Object.freeze([
        "Try/Ship roadmap P1-P5 (One Chat)",
      ]),
    }),
  ]),
});

/** Normalize a feature name for exact comparison without regard to case, spacing or punctuation. */
export function normalizeFeatureText(raw) {
  return typeof raw === "string"
    ? raw.trim().toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
    : "";
}

/** @type {Map<string, Map<string, string>>} */
const LOOKUP_BY_PROJECT = new Map();
for (const [projectId, entries] of Object.entries(FEATURE_ALIASES)) {
  const map = new Map();
  for (const entry of entries) {
    const canonNorm = normalizeFeatureText(entry.name);
    if (canonNorm) map.set(canonNorm, entry.name);
    for (const alias of entry.aliases) {
      const aliasNorm = normalizeFeatureText(alias);
      if (aliasNorm) map.set(aliasNorm, entry.name);
    }
  }
  LOOKUP_BY_PROJECT.set(projectId.toLowerCase(), map);
}

/**
 * Return the canonical feature name for `projectId` if `raw` matches a known name or alias
 * (ignoring case, spacing and punctuation), or if `raw` is "<X>: <something>" where X is a
 * known feature name or alias. Returns null when unknown.
 */
export function resolveCanonicalFeature(projectId, raw) {
  if (typeof projectId !== "string" || typeof raw !== "string") return null;
  const map = LOOKUP_BY_PROJECT.get(projectId.trim().toLowerCase());
  if (!map) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const exact = map.get(normalizeFeatureText(trimmed));
  if (exact) return exact;
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const prefix = map.get(normalizeFeatureText(trimmed.slice(0, colonIdx)));
    if (prefix) return prefix;
  }
  return null;
}

/** Return the canonical feature name when known, else the trimmed input (or "" for non-strings). */
export function canonicalFeatureName(projectId, raw) {
  if (typeof raw !== "string") return "";
  return resolveCanonicalFeature(projectId, raw) ?? raw.trim();
}
