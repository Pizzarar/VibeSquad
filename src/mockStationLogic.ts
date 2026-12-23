// @Dra M3b1: pure helpers for MockStation (no DOM, no fetch).
import type { MockVersion } from "./mockArtifactView";

export const ARTIFACT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

/** True when pasted text looks like an HTML document/fragment (an opening and a closing tag), not a prose spec. */
export function looksLikeHtml(text: string): boolean {
  const t = text.trim();
  if (!t.startsWith("<")) return false;
  return t.indexOf("</") > 0 || t.toLowerCase().startsWith("<!doctype");
}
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

/** Load an artifact's version list and fetch html for `pick`, returning null if the caller became stale while waiting. */
export async function loadMockVersion(
  project: string,
  artifactId: string,
  pick: number,
  reader: MockArtifactReader,
  isCurrent: () => boolean,
): Promise<LoadedMockArtifact | null> {
  if (!isCurrent()) return null;
  const [list, full] = await Promise.all([reader.list(project, artifactId), reader.get(project, artifactId, pick)]);
  if (!isCurrent()) return null;
  return {
    artifactId,
    versions: mergeLoadedVersion(list, pick, full.html),
    selectedVersion: pick,
  };
}

export type MockMountHandlers = {
  onStart: () => void;
  onLoaded: (res: LoadedMockArtifact) => void;
  onError: (artifactId: string, message: string) => void;
  onDone: () => void;
};

/** Start loading `artifactId` for a mount effect; returns a cancel function that suppresses stale callbacks. */
export function startMockMountLoad(
  project: string,
  artifactId: string,
  reader: MockArtifactReader,
  handlers: MockMountHandlers,
): () => void {
  let cancelled = false;
  handlers.onStart();
  loadMockLatest(project, artifactId, reader)
    .then(res => {
      if (cancelled) return;
      handlers.onLoaded(res);
    })
    .catch(e => {
      if (cancelled) return;
      handlers.onError(artifactId, e instanceof Error ? e.message : String(e));
    })
    .finally(() => {
      if (!cancelled) handlers.onDone();
    });
  return () => { cancelled = true; };
}

// @Dra seat fix H2 (Sol rn-4a763b165e79) + @Dra L2: any mock version — pasted/imported ("import"), model-written ("seat"),
// legacy saved ("owner", indistinguishable from pasted outside HTML), or unknown/missing — can carry untrusted scripts,
// and the sandbox can still egress (Chromium 159 ignores CSP `webrtc 'block'`; a nested srcdoc frame gets a fresh
// RTCPeerConnection). So every version renders script-less (sandbox="", same CSP) until the owner clicks "Run it" for that
// exact version. Riffs and Undo never inherit script approval silently. This is a mitigation, not closure: full closure
// needs the browser-level egress policy (idea-2891).
export const versionKey = (artifactId: string, version: number): string => `${artifactId}:v${version}`;
export function scriptsAllowed(
  v: { version: number; createdBy?: string | null } | null | undefined,
  artifactId: string | null,
  approved: ReadonlySet<string>,
): boolean {
  if (!v || !artifactId) return false;
  return approved.has(versionKey(artifactId, v.version));
}
/** A new set with this one version approved to run its scripts (per version: approving v3 never runs v4). */
export function approveRun(approved: ReadonlySet<string>, artifactId: string, version: number): Set<string> {
  return new Set([...approved, versionKey(artifactId, version)]);
}
/** A new set with this one version's script approval revoked ("Pause scripts"). */
export function revokeRun(approved: ReadonlySet<string>, artifactId: string, version: number): Set<string> {
  const next = new Set(approved);
  next.delete(versionKey(artifactId, version));
  return next;
}
