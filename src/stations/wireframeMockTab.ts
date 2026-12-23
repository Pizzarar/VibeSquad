// @Dra mock-mount: tab-id helpers for wireframe mock tabs (pure, no DOM).
import { ARTIFACT_ID_RE } from "../mockStationLogic.ts";
export const WIREFRAME_MOCK_TAB_PREFIX = "wireframe:mock:";

/** Build the tab id for a wireframe mock artifact tab: `wireframe:mock:<artifactId>`. */
export function wireframeMockTabId(artifactId: string): string {
  if (!ARTIFACT_ID_RE.test(artifactId)) {
    throw new Error(`Invalid mock artifact id: ${artifactId}`);
  }
  return `${WIREFRAME_MOCK_TAB_PREFIX}${artifactId}`;
}

/** Parse a `wireframe:mock:<artifactId>` tab id back into its artifactId, or null if it does not match. */
export function parseWireframeMockTabId(tabId: string): string | null {
  if (typeof tabId !== "string" || !tabId.startsWith(WIREFRAME_MOCK_TAB_PREFIX)) return null;
  const id = tabId.slice(WIREFRAME_MOCK_TAB_PREFIX.length);
  return ARTIFACT_ID_RE.test(id) ? id : null;
}
