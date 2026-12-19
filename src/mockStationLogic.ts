// @Dra M3b1: pure helpers for MockStation (no DOM, no fetch).
/** True when pasted text looks like an HTML document/fragment (an opening and a closing tag), not a prose spec. */
export function looksLikeHtml(text: string): boolean {
  const t = text.trim();
  if (!t.startsWith("<")) return false;
  return t.indexOf("</") > 0 || t.toLowerCase().startsWith("<!doctype");
}
export const SEAT_NOT_READY = "Seat dispatch lands in M3b2. For now, paste a complete HTML document instead of a spec or instruction.";
/** Project slug from `?mock=<slug>`; bare `?mock` (empty) falls back to the default. */
export function mockProjectFromSearch(search: string, fallback = "vibesquad"): string {
  const v = new URLSearchParams(search).get("mock");
  return v && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(v) ? v : fallback;
}
