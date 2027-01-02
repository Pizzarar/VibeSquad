// idea-3109 r14 H1 / r15 / r16: the one rule keeping Lead / One Chat off gemini-4-hydrogen-*.
// Saved profiles (including an inherited Lead - Gemini pinned to Hydrogen), defaults, ladder rungs, catalog and registry
// fallbacks and failover hops never count: only an explicit owner model pin keeps Hydrogen, and then exactly the pinned
// Hydrogen model and its effort launch (r16 H5), whatever the route resolved to.
// Pure and browser/runner safe: the spawn hook runs it LAST (server/hooks/agent-duties.ts final chokepoint) and the runner
// re-checks every launch with it (runner/runner.mjs _start, setConfig) from the recorded pin label below.
export const LEAD_HYDROGEN_RE = /^gemini-4-hydrogen(?:-|$)/i;
export const LEAD_GEMINI_MODEL = "gemini-4-neon";
export const LEAD_GEMINI_EFFORT = "high";
const HYDROGEN_PIN_FALLBACK_EFFORT = "medium";
/** Hook-only, protected: the Hydrogen model the owner (or the Overlord) pinned on this Lead. Only the spawn hook (owner or
 * Overlord caller) and an owner config change (runner setConfig, admin, source != profile-enforce) write it. */
export const LEAD_PIN_LABEL = "vs.lead-pin";

/** @param {unknown} model */
const bare = (model) => String(model ?? "").trim().split("/").pop() ?? "";
/** @param {string} model */
const prefixOf = (model) => (model.includes("/") ? model.slice(0, model.lastIndexOf("/") + 1) : "");
/** @param {string} model gemini-4-hydrogen-<effort> carries its effort in the id. */
const hydrogenEffort = (model, fallback = HYDROGEN_PIN_FALLBACK_EFFORT) =>
  /-(low|medium|high)$/i.exec(model)?.[1]?.toLowerCase() ?? (String(fallback || "").trim().toLowerCase() || HYDROGEN_PIN_FALLBACK_EFFORT);

export const isLeadHydrogen = (model) => LEAD_HYDROGEN_RE.test(bare(model));

/**
 * Returns { model, effort } to launch instead, or null when the launch already obeys the rule.
 * ownerPins: trusted owner pins only (callers drop request-supplied pins from untrusted callers). The first Hydrogen pin wins.
 * @param {{ lead?: boolean, model?: string | null, effort?: string | null, ownerPins?: ReadonlyArray<string | null | undefined | false>, pinEffort?: string | null }} [opts]
 * @returns {{ model: string, effort: string } | null}
 */
export function leadHydrogenGuard({ lead, model, effort, ownerPins = [], pinEffort } = {}) {
  if (!lead) return null;
  const current = bare(model);
  const pin = ownerPins.map((p) => bare(p || "")).find((p) => LEAD_HYDROGEN_RE.test(p));
  const prefix = prefixOf(String(model ?? ""));
  if (pin) {
    // r16 H5: a genuine pin launches exactly that model + effort, even when the route landed elsewhere on Gemini.
    // A non-Gemini launch (another provider) is not this rule's to rewrite: the route already left the pin's provider.
    if (current && !/^gemini/i.test(current)) return null;
    const want = { model: `${prefix}${pin}`, effort: hydrogenEffort(pin, pinEffort) };
    const same = current.toLowerCase() === pin.toLowerCase() && String(effort ?? "").trim().toLowerCase() === want.effort;
    return same ? null : want;
  }
  if (!LEAD_HYDROGEN_RE.test(current)) return null;
  return { model: `${prefix}${LEAD_GEMINI_MODEL}`, effort: LEAD_GEMINI_EFFORT };
}

/**
 * The runner's re-check (launch, parked / queued launch, restart rehydrate, config change), the same rule from the recorded
 * meta: a Lead (role label / role field) launches Hydrogen only when LEAD_PIN_LABEL names that model. A pre-upgrade
 * Hydrogen Lead has no recorded pin and resolves to the default chain's Gemini rung.
 * @param {{ meta?: any, model?: string | null }} [opts]
 */
export function leadLaunchGuard({ meta, model } = {}) {
  const labels = meta?.labels ?? {};
  const lead = (meta?.role ?? labels.role) === "lead";
  const pin = String(labels[LEAD_PIN_LABEL] ?? "").trim();
  // Only a Hydrogen launch is rewritten here; a recorded pin with a non-Hydrogen launch is an owner model change since.
  if (!lead || !isLeadHydrogen(model)) return null;
  return leadHydrogenGuard({ lead, model, effort: meta?.thinkingOptionId ?? null, ownerPins: [pin] });
}
