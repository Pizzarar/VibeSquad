// Pure routing for the Wireframe station body (@Dra U2 register + L4 unified tab):
// one tab per screen with Mock / Boxes / Diff views, keyed by the same screen id.
import { ARTIFACT_ID_RE } from "../mockStationLogic.ts";

export type WireframeBodyRoute = { kind: "mock"; artifactId: string } | { kind: "grid" };
/** Tab ids are sliced unvalidated upstream (panes.ts), so only a valid artifact id may reach MockStation. */
export function wireframeBodyRoute(artifactId?: unknown): WireframeBodyRoute {
  return typeof artifactId === "string" && ARTIFACT_ID_RE.test(artifactId) ? { kind: "mock", artifactId } : { kind: "grid" };
}

export type WireframeView = "mock" | "boxes" | "diff";

export type UnifiedWireframeRoute = {
  screenId: string;
  artifactId?: string;
  defaultView: WireframeView;
};

const SCREEN_ID_RE = /^[a-z][a-z0-9-]{0,63}$/;

export function resolveWireframeRoute(opts: {
  screenId?: unknown;
  artifactId?: unknown;
  defaultScreen?: string;
  linkedArtifactForScreen?: (screenId: string) => string | undefined;
  linkedScreenForArtifact?: (artifactId: string) => string | undefined;
}): UnifiedWireframeRoute {
  const validArtifact =
    typeof opts.artifactId === "string" && ARTIFACT_ID_RE.test(opts.artifactId)
      ? opts.artifactId
      : undefined;
  const rawScreen = typeof opts.screenId === "string" ? opts.screenId.trim() : "";
  const validScreen = SCREEN_ID_RE.test(rawScreen) ? rawScreen : undefined;
  const linkedScreen = !validScreen && validArtifact ? opts.linkedScreenForArtifact?.(validArtifact) : undefined;
  const screenId = validScreen ?? (linkedScreen && SCREEN_ID_RE.test(linkedScreen) ? linkedScreen : undefined) ?? opts.defaultScreen ?? "settings";
  const artifactId = validArtifact ?? opts.linkedArtifactForScreen?.(screenId);
  return {
    screenId,
    ...(artifactId && ARTIFACT_ID_RE.test(artifactId) ? { artifactId } : null),
    defaultView: artifactId && ARTIFACT_ID_RE.test(artifactId) ? "mock" : "boxes",
  };
}
