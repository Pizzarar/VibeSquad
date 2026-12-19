// Pure routing for the Wireframe station body (@Dra U2 register): mock artifact tab vs the grid.
import { ARTIFACT_ID_RE } from "../mockStationLogic.ts";
export type WireframeBodyRoute = { kind: "mock"; artifactId: string } | { kind: "grid" };
/** Tab ids are sliced unvalidated upstream (panes.ts), so only a valid artifact id may reach MockStation. */
export function wireframeBodyRoute(artifactId?: unknown): WireframeBodyRoute {
  return typeof artifactId === "string" && ARTIFACT_ID_RE.test(artifactId) ? { kind: "mock", artifactId } : { kind: "grid" };
}
