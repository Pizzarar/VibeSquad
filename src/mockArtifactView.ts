// @Dra M3a: pure helpers for MockArtifactPane (tested without a DOM).
/** createdBy: "import" (pasted/imported), "snapshot" (captured screen), "seat" (model-written), or legacy "owner"; all require "Run it" before scripts run. */
export type MockVersion = { version: number; title?: string | null; createdAt?: string; createdBy?: string | null; html?: string };

export type UiPackScreen = {
  id: string;
  screenId: string;
  name: string;
  theme: "dark" | "light";
  capturedAt: string;
  pngUrl: string;
};

/** Format a captured ISO timestamp into a short readable label. */
export function formatCapturedAt(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  try {
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(ms));
  } catch {
    return iso;
  }
}

/** True for HTML brought in from outside ("import") or legacy "owner" records (indistinguishable from pasted outside HTML). */
export function isOutsideVersion(v: Pick<MockVersion, "createdBy"> | null | undefined): boolean {
  return v?.createdBy === "import" || v?.createdBy === "owner";
}

export function previousVersion(versions: MockVersion[], selected: number | null): number | null {
  const sorted = versions.map(v => v.version).sort((a, b) => a - b);
  const idx = selected === null ? sorted.length - 1 : sorted.indexOf(selected);
  return idx > 0 ? sorted[idx - 1] : null;
}
export function resolveSelected(versions: MockVersion[], selected: number | null): MockVersion | null {
  if (!versions.length) return null;
  return versions.find(v => v.version === selected) ?? versions.reduce((a, b) => (b.version > a.version ? b : a));
}
