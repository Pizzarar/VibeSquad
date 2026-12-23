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

export type MigratedWireframeTab = {
  tabId: string;
  screenId: string;
  artifactId?: string;
};

/**
 * Migrate a legacy `wireframe:mock:<artifactId>` or `wireframe:<screenId>` tab id
 * into the unified per-screen tab `wireframe:<screenId>`, preserving any artifactId.
 */
export function migrateWireframeTabId(
  tabId: string,
  resolveScreen?: (artifactId: string) => string | undefined,
  fallbackScreen = "settings",
): MigratedWireframeTab | null {
  if (typeof tabId !== "string") return null;
  const artifactId = parseWireframeMockTabId(tabId);
  if (artifactId) {
    const resolved = resolveScreen?.(artifactId);
    const screenId = resolved && /^[a-z][a-z0-9-]{0,63}$/.test(resolved) ? resolved : fallbackScreen;
    return { tabId: `wireframe:${screenId}`, screenId, artifactId };
  }
  if (tabId.startsWith("wireframe:")) {
    const screenId = tabId.slice("wireframe:".length);
    if (!screenId || !/^[a-z][a-z0-9-]{0,63}$/.test(screenId)) return null;
    return { tabId, screenId };
  }
  return null;
}
