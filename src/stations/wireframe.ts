// Wireframe station descriptor (@Dra U2). Body only: the common frame (header, for line, hit bar) is D-6's.
import WireframeBody from "./WireframeBody";

import type { StationDescriptor } from "./types";
import { WIREFRAME_MOCK_TAB_PREFIX, parseWireframeMockTabId, wireframeMockTabId } from "./wireframeMockTab.ts";

export { wireframeMockTabId };

export const wireframeStation = {
  id: "wireframe", n: 5, label: "Wireframe",
  forLine: "Start from a screen or paste HTML, riff in chat, arrange boxes, and compare against the build.",
  Body: WireframeBody,
} satisfies StationDescriptor;
export default wireframeStation;

const SCREEN_PREFIX = "wireframe:";
const MOCK_PREFIX = WIREFRAME_MOCK_TAB_PREFIX;
export const wireframeTabId = (screenId: string) => `${SCREEN_PREFIX}${screenId}`;
export type WireframeTab = { kind: "screen"; screenId: string } | { kind: "mock"; artifactId: string };
/** `wireframe:<screenId>` / `wireframe:mock:<artifactId>`. Anything else (or an empty id) is null. */
export function parseWireframeTab(id: string): WireframeTab | null {
  if (id.startsWith(MOCK_PREFIX)) { const a = parseWireframeMockTabId(id); return a ? { kind: "mock", artifactId: a } : null; }
  if (id.startsWith(SCREEN_PREFIX)) { const s = id.slice(SCREEN_PREFIX.length); return s ? { kind: "screen", screenId: s } : null; }
  return null;
}
