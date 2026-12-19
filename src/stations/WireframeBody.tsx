// Wireframe station Body (@Dra U2 register): `wireframe:mock:<id>` tabs show the mock pane, otherwise the grid.
import MockStation from "../MockStation";
import WireframeStation from "../WireframeStation";
import { wireframeBodyRoute } from "./wireframeRoute";

export default function WireframeBody(props: { project: string; screenId?: string; artifactId?: string }) {
  const route = wireframeBodyRoute(props.artifactId);
  if (route.kind === "mock") return <MockStation project={props.project} artifactId={route.artifactId} />;
  return <WireframeStation project={props.project} screenId={props.screenId} />;
}
