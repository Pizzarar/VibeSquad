// @Dra M3b1: pure helpers for MockStation (no DOM, no fetch).
/** True when pasted text looks like an HTML document/fragment (an opening and a closing tag), not a prose spec. */
export function looksLikeHtml(text: string): boolean {
  const t = text.trim();
  if (!t.startsWith("<")) return false;
  return t.indexOf("</") > 0 || t.toLowerCase().startsWith("<!doctype");
}
/** Project slug from `?mock=<slug>`; bare `?mock` (empty) falls back to the default. */
export function mockProjectFromSearch(search: string, fallback = "vibesquad"): string {
  const v = new URLSearchParams(search).get("mock");
  return v && /^[a-z0-9][a-z0-9_-]{0,63}$/i.test(v) ? v : fallback;
}

// @Dra seat fix H2 (Sol rn-4a763b165e79): a model-written (seat) version can carry scripts the model wrote from private spec
// text, and the sandbox can still egress (Chromium 159 ignores CSP `webrtc 'block'`; a nested srcdoc frame gets a fresh
// RTCPeerConnection). So a seat version renders script-less (sandbox="", same CSP) until the owner clicks "Run it" for that
// version. Only an owner-pasted version (createdBy "owner") runs at once, as before. Anything else (seat, unknown, missing)
// fails closed. This is a mitigation, not closure: full closure needs the browser-level egress policy (idea-2891).
export const versionKey = (artifactId: string, version: number): string => `${artifactId}:v${version}`;
export function scriptsAllowed(
  v: { version: number; createdBy?: string | null } | null | undefined,
  artifactId: string | null,
  approved: ReadonlySet<string>,
): boolean {
  if (!v || !artifactId) return false;
  return v.createdBy === "owner" || approved.has(versionKey(artifactId, v.version));
}
/** A new set with this one version approved to run its scripts (per version: approving v3 never runs v4). */
export function approveRun(approved: ReadonlySet<string>, artifactId: string, version: number): Set<string> {
  return new Set([...approved, versionKey(artifactId, version)]);
}
