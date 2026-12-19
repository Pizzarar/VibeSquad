// Wireframe station descriptor (@Dra U2). Body only: the common frame (header, for line, hit bar) is D-6's.
import type { ComponentType } from "react";
import WireframeStation from "../WireframeStation";

// Local copy of D-6's StationDescriptor (src/stations/types.ts). Same shape; swap to the import once D-6 is on origin.
export type StationDescriptor = {
  id: string; n: number; label: string; forLine: string;
  Body: ComponentType<{ project: string; screenId?: string; artifactId?: string }>;
};

export const wireframeStation: StationDescriptor = {
  id: "wireframe", n: 5, label: "Wireframe",
  forLine: "Place boxes to show agents the direction a screen should go.",
  Body: WireframeStation,
};
export default wireframeStation;

const SCREEN_PREFIX = "wireframe:";
const MOCK_PREFIX = "wireframe:mock:";
export const wireframeTabId = (screenId: string) => `${SCREEN_PREFIX}${screenId}`;
export const wireframeMockTabId = (artifactId: string) => `${MOCK_PREFIX}${artifactId}`;
export type WireframeTab = { kind: "screen"; screenId: string } | { kind: "mock"; artifactId: string };
/** `wireframe:<screenId>` / `wireframe:mock:<artifactId>`. Anything else (or an empty id) is null. */
export function parseWireframeTab(id: string): WireframeTab | null {
  if (id.startsWith(MOCK_PREFIX)) { const a = id.slice(MOCK_PREFIX.length); return a ? { kind: "mock", artifactId: a } : null; }
  if (id.startsWith(SCREEN_PREFIX)) { const s = id.slice(SCREEN_PREFIX.length); return s ? { kind: "screen", screenId: s } : null; }
  return null;
}
