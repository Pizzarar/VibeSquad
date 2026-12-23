// @Dra M3a: pure helpers for MockArtifactPane (tested without a DOM).
/** createdBy: "import" (pasted/imported), "snapshot" (captured screen), "seat" (model-written), or legacy "owner"; all require "Run it" before scripts run. */
export type MockVersion = { version: number; title?: string | null; createdAt?: string; createdBy?: string | null; html?: string; note?: string | null; file?: string };

export type UiPackRegion = {
  id: string;
  title: string;
  kind: string;
  x: number;
  y: number;
  w: number;
  h: number;
};

export type UiPackScreen = {
  id: string;
  screenId: string;
  name: string;
  theme: "dark" | "light";
  capturedAt: string;
  pngUrl: string;
  viewport?: { width: number; height: number };
  regions?: UiPackRegion[];
};

/** Format a captured ISO timestamp into a short readable label in US Eastern time (R15). */
export function formatCapturedAt(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return iso;
  try {
    const formatted = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(ms));
    return `${formatted} ET`;
  } catch {
    return iso;
  }
}

/** True for HTML brought in from outside ("import"), legacy "owner", or older records with no createdBy. */
export function isOutsideVersion(v: Pick<MockVersion, "createdBy"> | null | undefined): boolean {
  if (!v) return false;
  return v.createdBy === "import" || v.createdBy === "owner" || v.createdBy == null;
}

/** True when HTML is a full page (captured screen or pasted document) that should render at 1440px viewport width scaled to fit. */
export function looksLikeFullPage(html: string | undefined, createdBy?: string | null): boolean {
  if (createdBy === "snapshot") return true;
  if (typeof html !== "string") return false;
  const head = html.slice(0, 512).toLowerCase();
  return head.includes("<!doctype") || head.includes("<html");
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
