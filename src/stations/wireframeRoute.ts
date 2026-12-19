// Pure routing for the Wireframe station body (@Dra U2 register): mock artifact tab vs the grid.
export type WireframeBodyRoute = { kind: "mock"; artifactId: string } | { kind: "grid" };
export function wireframeBodyRoute(artifactId?: string | null): WireframeBodyRoute {
  return artifactId ? { kind: "mock", artifactId } : { kind: "grid" };
}
