// idea-3109 r14 H1: the one resolver check keeping Lead / One Chat off gemini-4-hydrogen-*.
// Saved profiles (including an inherited Lead - Gemini pinned to Hydrogen), defaults, ladder rungs and failover
// hops never count: only an explicit owner model pin (caller model not marked profile-derived, or a route override)
// keeps Hydrogen. Pre-check / Scout and every non-Lead role are untouched. Profile migration is cosmetic.
export const LEAD_HYDROGEN_RE = /^gemini-4-hydrogen(?:-|$)/i;
export const LEAD_GEMINI_MODEL = "gemini-4-neon";
export const LEAD_GEMINI_EFFORT = "medium";

const bare = (model) => String(model ?? "").trim().split("/").pop();

/** Returns { model, effort } to launch instead, or null when the guard does not apply. */
export function leadHydrogenGuard({ lead, model, ownerPins = [] } = {}) {
  if (!lead || !LEAD_HYDROGEN_RE.test(bare(model))) return null;
  if (ownerPins.some((pin) => LEAD_HYDROGEN_RE.test(bare(pin)))) return null;
  const prefix = String(model).includes("/") ? String(model).slice(0, String(model).lastIndexOf("/") + 1) : "";
  return { model: `${prefix}${LEAD_GEMINI_MODEL}`, effort: LEAD_GEMINI_EFFORT };
}
