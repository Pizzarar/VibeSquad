// @Dra M3b1: pure helpers for MockStation (no DOM, no fetch).
import type { MockVersion } from "./mockArtifactView";

const ARTIFACT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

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
  return v && ARTIFACT_ID_RE.test(v) ? v : fallback;
}
/** Artifact id from `?artifact=<id>`; empty or invalid values return null. */
export function mockArtifactFromSearch(search: string): string | null {
  const v = new URLSearchParams(search).get("artifact");
  return v && ARTIFACT_ID_RE.test(v) ? v : null;
}
/** Highest version number in the list, or null when empty. */
export function latestVersionNumber(versions: readonly Pick<MockVersion, "version">[]): number | null {
  if (!versions.length) return null;
  let best = versions[0].version;
  for (let i = 1; i < versions.length; i++) {
    if (versions[i].version > best) best = versions[i].version;
  }
  return best;
}
/** Return a copy of `list` with `html` attached to the matching `version` row. */
export function mergeLoadedVersion<T extends { version: number; html?: string }>(
  list: readonly T[],
  version: number,
  html: string | undefined,
): T[] {
  return list.map(v => (v.version === version ? { ...v, html } : v));
}

export type MockArtifactReader = {
  list: (project: string, id: string) => Promise<MockVersion[]>;
  get: (project: string, id: string, version: number) => Promise<MockVersion>;
};

export type LoadedMockArtifact = {
  artifactId: string;
  versions: MockVersion[];
  selectedVersion: number | null;
};

/** Load an existing artifact's version list and fetch html for the latest version. */
export async function loadMockLatest(
  project: string,
  artifactId: string,
  reader: MockArtifactReader,
): Promise<LoadedMockArtifact> {
  const list = await reader.list(project, artifactId);
  const latest = latestVersionNumber(list);
  if (latest === null) return { artifactId, versions: [], selectedVersion: null };
  const full = await reader.get(project, artifactId, latest);
  return {
    artifactId,
    versions: mergeLoadedVersion(list, latest, full.html),
    selectedVersion: latest,
  };
}
