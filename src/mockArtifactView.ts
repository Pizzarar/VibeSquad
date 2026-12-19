// @Dra M3a: pure helpers for MockArtifactPane (tested without a DOM).
/** createdBy: "owner" (pasted) or "seat" (model-written); the station gates script execution on it (mockStationLogic). */
export type MockVersion = { version: number; title?: string | null; createdAt?: string; createdBy?: string | null; html?: string };

export function previousVersion(versions: MockVersion[], selected: number | null): number | null {
  const sorted = versions.map(v => v.version).sort((a, b) => a - b);
  const idx = selected === null ? sorted.length - 1 : sorted.indexOf(selected);
  return idx > 0 ? sorted[idx - 1] : null;
}
export function resolveSelected(versions: MockVersion[], selected: number | null): MockVersion | null {
  if (!versions.length) return null;
  return versions.find(v => v.version === selected) ?? versions.reduce((a, b) => (b.version > a.version ? b : a));
}
