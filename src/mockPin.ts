// @Dra M3a: "Pin as layout spec": turn a mock artifact into a minimal wireframeSpec stub the cockpit can refine.
import type { WireframeSpec } from "./wireframeSpec";

export type PinnableArtifact = { artifactId: string; version?: number; title?: string | null };

/** kebab-case slug valid for WireframeSpec.screen; falls back to `mock` when the title has no usable chars. */
export function slugifyScreenId(title: string | null | undefined): string {
  const s = String(title ?? "").normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const trimmed = s.slice(0, 48).replace(/-+$/g, "");
  return /^[a-z]/.test(trimmed) ? trimmed : trimmed ? `mock-${trimmed}` : "mock";
}

export function pinMockAsSpec(a: PinnableArtifact): WireframeSpec {
  const title = (a.title ?? "").trim() || a.artifactId;
  const ref = `mock:${a.artifactId}${a.version ? `/v${a.version}` : ""}`;
  return {
    version: 1,
    screen: slugifyScreenId(a.title),
    sourceFiles: [ref],
    root: { id: "root", kind: "column", text: title, notes: `Pinned from ${ref}. Fill in blocks from the mock.`, children: [] },
  };
}
