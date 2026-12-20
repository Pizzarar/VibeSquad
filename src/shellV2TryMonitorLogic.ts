import { notifyBugsHits } from "./shellV2BugsHits.ts";
import type { ReturnDigest } from "./returnDigest";

export type TryBuild = { versionId: string; label: string; href: string };
export type TryTag = { clickedPoint: { x: number; y: number }; viewport: { w: number; h: number } };
export const TRY_HIT_TEXT_LIMIT = 4000; // Preview-hit text cap, also applied by fileRiffHit.

export function selectTryBuild(digest: ReturnDigest, projectId: string): TryBuild | null {
  if (!Array.isArray(digest?.projects) || digest.registryFault) throw new Error("Playable results unavailable");
  const results = digest.projects.find(project => project.projectId.toLowerCase() === projectId.toLowerCase())?.playable ?? [];
  // The digest lists newest versions first. Only a ready version can resolve to a commit in Riff intake.
  for (const result of results) {
    if (result.kind !== "version" || result.status !== "ready" || !result.href
      || !/^pv_[a-z0-9_-]{6,32}$/.test(result.versionId)) continue;
    try {
      const url = new URL(result.href);
      if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password) {
        return { versionId: result.versionId, label: result.label, href: url.href };
      }
    } catch {
      // An obsolete or malformed registry link cannot serve as a preview.
    }
  }
  return null;
}

export function tagTryPoint(x: number, y: number, w: number, h: number): TryTag | null {
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;
  return {
    clickedPoint: { x: Math.min(w, Math.max(0, x)), y: Math.min(h, Math.max(0, y)) },
    viewport: { w, h },
  };
}

export class TryHitError extends Error {}

export async function sendTryHit({ projectId, build, text, tag, clientReportId }: {
  projectId: string; build: TryBuild; text: string; tag: TryTag | null; clientReportId: string;
}, request = fetch): Promise<{ cardId: string; delivered: boolean }> {
  const response = await request("/__vibesquad/tester/report", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      teamId: projectId,
      clientReportId,
      intent: "apply",
      text: text.trim(),
      telemetry: { versionId: build.versionId, ...tag },
    }),
  });
  if (response.status === 401 || response.status === 403) {
    throw new TryHitError("Hit intake is unavailable in this session. Open the local owner cockpit to send.");
  }
  if (response.status === 409) throw new TryHitError("This project has no Bugs intake lane.");
  const result = await response.json().catch(() => null);
  if (!response.ok || result?.ok !== true || typeof result.cardId !== "string" || !result.cardId) {
    throw new TryHitError("Could not confirm the hit. Send again to retry.");
  }
  notifyBugsHits(projectId);
  return { cardId: result.cardId, delivered: result.delivered === true };
}
