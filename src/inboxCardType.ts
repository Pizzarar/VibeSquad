// B8 (PLAN_ONE_CHAT_W1): display helpers for typed inbox cards. Untyped cards yield null/"" so callers render nothing.
export type TypedCardKind = "bug" | "pref" | "owner-confirm";

const LABELS: Record<TypedCardKind, string> = { bug: "bug", pref: "pref", "owner-confirm": "owner-confirm" };

/** Short badge label for a card type, or null when untyped/unknown. */
export function cardTypeLabel(cardType?: string | null): string | null {
  return cardType && Object.prototype.hasOwnProperty.call(LABELS, cardType) ? LABELS[cardType as TypedCardKind] : null;
}

function scalar(v: unknown): string {
  if (Array.isArray(v)) return v.map(scalar).join(" / ");
  if (v && typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** One compact readable line from a typed card's payload ("" when none). */
export function cardPayloadSummary(cardType?: string | null, payload?: Record<string, unknown> | null, max = 160): string {
  if (!cardTypeLabel(cardType) || !payload || typeof payload !== "object") return "";
  const keys = Object.keys(payload).filter((k) => payload[k] !== undefined && payload[k] !== null && payload[k] !== "");
  if (!keys.length) return "";
  const lead = cardType === "owner-confirm" ? "question" : cardType === "pref" ? "key" : "";
  const ordered = lead && keys.includes(lead) ? [lead, ...keys.filter((k) => k !== lead)] : keys;
  const out = ordered.map((k) => `${k}: ${scalar(payload[k])}`).join(" · ");
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}
