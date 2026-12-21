// idea-3109 r14 H1 / r15: the one resolver check keeping Lead / One Chat off gemini-4-hydrogen-*.
// Saved profiles (including an inherited Lead - Gemini pinned to Hydrogen), defaults, ladder rungs and failover
// hops never count: only an explicit owner model pin (a route override, or a caller model that differs from the saved
// profile's raw model) keeps Hydrogen, and then exactly the pinned Hydrogen model launches (r15 M1).
// Pre-check / Scout and every non-Lead role are untouched. Profile migration is cosmetic.
export const LEAD_HYDROGEN_RE = /^gemini-4-hydrogen(?:-|$)/i;
export const LEAD_GEMINI_MODEL = "gemini-4-neon";
export const LEAD_GEMINI_EFFORT = "medium";

/** @param {unknown} model */
const bare = (model) => String(model ?? "").trim().split("/").pop() ?? "";
/** @param {string} model */
const prefixOf = (model) => (model.includes("/") ? model.slice(0, model.lastIndexOf("/") + 1) : "");
/** @param {string} model gemini-4-hydrogen-<effort> carries its effort in the id. */
const hydrogenEffort = (model) => /-(low|medium|high)$/i.exec(model)?.[1]?.toLowerCase() ?? LEAD_GEMINI_EFFORT;

/**
 * Returns { model, effort } to launch instead, or null when the guard does not apply.
 * @param {{ lead?: boolean, model?: string | null, ownerPins?: ReadonlyArray<string | null | undefined | false> }} [opts]
 * @returns {{ model: string, effort: string } | null}
 */
export function leadHydrogenGuard({ lead, model, ownerPins = [] } = {}) {
  const current = bare(model);
  if (!lead || !LEAD_HYDROGEN_RE.test(current)) return null;
  const pin = ownerPins.map((p) => bare(p || "")).find((p) => LEAD_HYDROGEN_RE.test(p));
  if (pin && pin.toLowerCase() === current.toLowerCase()) return null;
  const prefix = prefixOf(String(model));
  if (pin) return { model: `${prefix}${pin}`, effort: hydrogenEffort(pin) };
  return { model: `${prefix}${LEAD_GEMINI_MODEL}`, effort: LEAD_GEMINI_EFFORT };
}
