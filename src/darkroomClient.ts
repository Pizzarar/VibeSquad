import { assetStatus, type BoardAsset } from "./darkroomBoard.ts";
import { assetKey, generatedMediaUrl, type GeneratedAssetIndex, type SkippedFolder } from "./darkroomLogic.ts";

export type SavedVerdict = "PASS" | "NEEDS_REVIEW" | "REJECTED" | "REMOVED" | "REDO";
export type VerdictValue = SavedVerdict | null;
export type BatchFailure = { source: string; path: string; error: string };
export type BatchResult = { updatedCount: number; failed: BatchFailure[] };
export type BoardChange = { verdict?: string | null; pinned?: boolean; pruned?: boolean };
export type BoardAction = "status" | "pin" | "prune";

const PAGE_LIMIT = 1000;
const MAX_PAGES = 200;
const MUTATION_CHUNK = 1000;

/** Fetches every page of the Darkroom generated/scratch index so nothing is silently left out. */
export async function fetchAllBoardAssets(cwd: string, signal: AbortSignal, includeNoise = false): Promise<GeneratedAssetIndex> {
  const base = generatedMediaUrl(cwd) + (includeNoise ? "&includeNoise=1" : "");
  const allItems: GeneratedAssetIndex["items"] = [];
  const skippedSeen = new Set<string>();
  const skippedFolders: SkippedFolder[] = [];
  let verdicts: Record<string, string> = {};
  let counts = { generated: 0, scratch: 0, repoScratch: 0 };
  let truncated = false;
  let total = 0;
  let offset = 0;

  for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex++) {
    const url = `${base}&offset=${offset}&limit=${PAGE_LIMIT}`;
    const response = await fetch(url, { signal });
    if (!response.ok) throw new Error("Could not load generated media.");
    const result = await response.json();
    if (!Array.isArray(result?.items)) throw new Error("Could not load generated media.");

    allItems.push(...result.items);
    if (result.verdicts && typeof result.verdicts === "object") {
      verdicts = { ...verdicts, ...result.verdicts };
    }
    if (result.counts) counts = result.totalCounts ?? result.counts;
    if (typeof result.total === "number") total = result.total;
    if (result.truncated) truncated = true;
    if (Array.isArray(result.skippedFolders)) {
      for (const entry of result.skippedFolders) {
        const key = `${entry.source}\0${entry.folder}\0${entry.reason}`;
        if (!skippedSeen.has(key)) {
          skippedSeen.add(key);
          skippedFolders.push(entry);
        }
      }
    }

    if (!result.hasMore || typeof result.nextOffset !== "number" || result.nextOffset <= offset || !result.items.length) {
      break;
    }
    offset = result.nextOffset;
  }

  return {
    items: allItems,
    verdicts,
    counts,
    total: total || allItems.length,
    hasMore: false,
    nextOffset: null,
    truncated,
    skippedFolders,
  };
}

/** Updates status/verdict on one or many assets (chunked for large selections). Reports per-item failures while applying the rest. Never deletes files. */
export async function mutateBoardStatusBatch(
  cwd: string,
  updates: ReadonlyArray<{ asset: BoardAsset; verdict: VerdictValue }>,
): Promise<BatchResult> {
  const project = new URLSearchParams(generatedMediaUrl(cwd).split("?")[1]).get("project");
  const writable = updates.filter(({ asset }) => asset.manifest?.source !== "repo-scratch" && !asset.manifest?.pruned);
  if (!writable.length) return { updatedCount: 0, failed: [] };

  let updatedCount = 0;
  const failed: BatchFailure[] = [];

  for (let i = 0; i < writable.length; i += MUTATION_CHUNK) {
    const chunk = writable.slice(i, i + MUTATION_CHUNK);
    const body = chunk.length === 1
      ? {
          project,
          cwd,
          source: chunk[0].asset.manifest?.source ?? "project",
          path: chunk[0].asset.path,
          verdict: chunk[0].verdict,
        }
      : {
          project,
          cwd,
          items: chunk.map(({ asset, verdict }) => ({
            source: asset.manifest?.source ?? "project",
            path: asset.path,
            verdict,
          })),
        };

    const response = await fetch("/__vibesquad/darkroom/status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (result?.error === "owner-only") {
      throw new Error("Only your own device can change art.");
    }
    if (!response.ok || !result.ok) {
      if (Array.isArray(result?.failed) && result.failed.length) {
        for (const entry of result.failed) {
          failed.push({
            source: typeof entry?.source === "string" ? entry.source : "",
            path: typeof entry?.path === "string" ? entry.path : "",
            error: typeof entry?.error === "string" ? entry.error : "could not update",
          });
        }
        continue;
      }
      if (chunk.length === 1) {
        failed.push({
          source: chunk[0].asset.manifest?.source ?? "project",
          path: chunk[0].asset.path,
          error: typeof result?.error === "string" ? result.error : "could not update",
        });
        continue;
      }
      throw new Error(result?.error || "Could not update these pictures.");
    }
    updatedCount += typeof result.updatedCount === "number" ? result.updatedCount : chunk.length;
    if (Array.isArray(result.failed)) {
      for (const entry of result.failed) {
        failed.push({
          source: typeof entry?.source === "string" ? entry.source : "",
          path: typeof entry?.path === "string" ? entry.path : "",
          error: typeof entry?.error === "string" ? entry.error : "could not update",
        });
      }
    }
  }

  return { updatedCount, failed };
}

/** Short plain-language summary naming failed items after a bulk update. */
export function formatBatchFailures(failed: readonly BatchFailure[], updatedCount = 0): string {
  if (!failed.length) return "";
  const shown = failed.slice(0, 4).map(({ path, error }) => {
    const name = path.split("/").pop() || path || "unknown file";
    return error ? `${name} (${error})` : name;
  });
  const extra = failed.length > 4 ? ` and ${failed.length - 4} more` : "";
  if (updatedCount > 0) {
    return `Updated ${updatedCount}. Could not update ${failed.length}: ${shown.join(", ")}${extra}.`;
  }
  return `Could not update ${failed.length}: ${shown.join(", ")}${extra}.`;
}

/** Human-friendly description for skipped-folder warnings returned by server guards. */
export function describeSkippedFolders(skipped?: readonly SkippedFolder[]): string {
  if (!skipped?.length) return "";
  const shown = skipped.slice(0, 4).map(({ folder, reason }) => `${folder} (${reason})`);
  const more = skipped.length > 4 ? `, and ${skipped.length - 4} more` : "";
  return `Some folders were not read: ${shown.join(", ")}${more}.`;
}

/** Convenience: resolves whether an asset is currently writable through handleDarkroomMutation. */
export const isStatusWritable = (asset: BoardAsset) =>
  !asset.manifest?.pruned && asset.manifest?.source !== "repo-scratch";

/** Keep existing helper export name for callers checking status buckets. */
export const assetKeyAndStatus = (asset: BoardAsset, verdicts: Readonly<Record<string, string>>) => ({
  key: assetKey(asset),
  status: assetStatus(asset, verdicts),
});
