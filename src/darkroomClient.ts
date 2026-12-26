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
const MAX_LIST_RESTARTS = 2;
const MUTATION_CHUNK = 1000;

/** Fetches every page of the Darkroom generated/scratch index so nothing is silently left out. */
export async function fetchAllBoardAssets(cwd: string, signal: AbortSignal, includeNoise = false): Promise<GeneratedAssetIndex> {
  const base = generatedMediaUrl(cwd) + (includeNoise ? "&includeNoise=1" : "");

  for (let restart = 0; restart <= MAX_LIST_RESTARTS; restart++) {
    const allItems: GeneratedAssetIndex["items"] = [];
    const seenItemKeys = new Set<string>();
    const skippedSeen = new Set<string>();
    const skippedFolders: SkippedFolder[] = [];
    let verdicts: Record<string, string> = {};
    let counts = { generated: 0, scratch: 0, repoScratch: 0 };
    let truncated = false;
    let total = 0;
    let offset = 0;
    let expectedVersion: string | undefined;
    let restarted = false;
    let completed = false;

    for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex++) {
      const url = `${base}&offset=${offset}&limit=${PAGE_LIMIT}`;
      const response = await fetch(url, { signal });
      if (!response.ok) throw new Error("Could not load generated media.");
      const result = await response.json();
      if (!Array.isArray(result?.items)) throw new Error("Could not load generated media.");

      const pageVersion = typeof result.listVersion === "string" && result.listVersion ? result.listVersion : undefined;
      if (pageVersion !== undefined) {
        if (expectedVersion === undefined) {
          expectedVersion = pageVersion;
        } else if (pageVersion !== expectedVersion) {
          if (restart < MAX_LIST_RESTARTS) {
            restarted = true;
            break;
          }
          truncated = true;
          completed = true;
          break;
        }
      }

      for (const item of result.items) {
        if (typeof item?.source === "string" && typeof item?.path === "string") {
          const itemKey = `${item.source}:${item.path}`;
          if (seenItemKeys.has(itemKey)) continue;
          seenItemKeys.add(itemKey);
        }
        allItems.push(item);
      }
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

      if (!result.hasMore) {
        completed = true;
        break;
      }
      if (typeof result.nextOffset !== "number" || result.nextOffset <= offset || !result.items.length) {
        truncated = true;
        completed = true;
        break;
      }
      offset = result.nextOffset;
    }

    if (restarted) continue;
    if (!completed) truncated = true;

    return {
      items: allItems,
      verdicts,
      counts,
      total: total || allItems.length,
      hasMore: false,
      nextOffset: null,
      ...(expectedVersion !== undefined ? { listVersion: expectedVersion } : {}),
      truncated,
      skippedFolders,
    };
  }

  // Unreachable in practice because the final iteration returns unconditionally.
  return {
    items: [],
    verdicts: {},
    counts: { generated: 0, scratch: 0, repoScratch: 0 },
    total: 0,
    hasMore: false,
    nextOffset: null,
    truncated: true,
    skippedFolders: [],
  };
}

/** Explains in plain words why an asset cannot have its status changed. */
export function unsortableReason(asset: BoardAsset): string | null {
  if (asset.manifest?.pruned) return "deleted earlier (info only)";
  if (asset.manifest?.source === "repo-scratch") return "lives in repo scratch folder (read-only)";
  return null;
}

function resolveChunkFailure(
  entry: unknown,
  chunk: ReadonlyArray<{ asset: BoardAsset; verdict: VerdictValue }>,
  fallbackError: string,
): BatchFailure {
  const raw = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
  const error = typeof raw.error === "string" && raw.error ? raw.error : fallbackError;
  const idx = raw.index;
  if (typeof idx === "number" && Number.isInteger(idx) && idx >= 0 && idx < chunk.length) {
    return {
      source: chunk[idx].asset.manifest?.source ?? "project",
      path: chunk[idx].asset.path,
      error,
    };
  }
  const rawSource = typeof raw.source === "string" ? raw.source : "";
  const rawPath = typeof raw.path === "string" ? raw.path : "";
  if (chunk.length === 1 && (!rawPath || rawPath === chunk[0].asset.path.slice(0, 300))) {
    return {
      source: chunk[0].asset.manifest?.source ?? "project",
      path: chunk[0].asset.path,
      error,
    };
  }
  return { source: rawSource, path: rawPath, error };
}

/** Updates status/verdict on one or many assets (chunked for large selections). Never drops items silently or discards earlier chunk progress on failure. Never deletes files. */
export async function mutateBoardStatusBatch(
  cwd: string,
  updates: ReadonlyArray<{ asset: BoardAsset; verdict: VerdictValue }>,
): Promise<BatchResult> {
  const project = new URLSearchParams(generatedMediaUrl(cwd).split("?")[1]).get("project");
  const writable: Array<{ asset: BoardAsset; verdict: VerdictValue }> = [];
  const failed: BatchFailure[] = [];

  for (const update of updates) {
    const reason = unsortableReason(update.asset);
    if (reason) {
      failed.push({
        source: update.asset.manifest?.source ?? "project",
        path: update.asset.path,
        error: reason,
      });
    } else {
      writable.push(update);
    }
  }
  if (!writable.length) return { updatedCount: 0, failed };

  let updatedCount = 0;

  const failRemaining = (fromIndex: number, error: string) => {
    for (let j = fromIndex; j < writable.length; j++) {
      failed.push({
        source: writable[j].asset.manifest?.source ?? "project",
        path: writable[j].asset.path,
        error,
      });
    }
  };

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

    let response: Response;
    let result: Record<string, unknown>;
    try {
      response = await fetch("/__vibesquad/darkroom/status", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      result = await response.json();
    } catch (err) {
      const msg = err instanceof Error && err.message ? err.message : "could not reach server";
      failRemaining(i, msg);
      break;
    }

    if (result?.error === "owner-only") {
      failRemaining(i, "only your own device can change art");
      break;
    }
    if (!response.ok || !result?.ok) {
      const errMsg = typeof result?.error === "string" && result.error ? result.error : "could not update";
      if (Array.isArray(result?.failed) && result.failed.length) {
        for (const entry of result.failed) {
          failed.push(resolveChunkFailure(entry, chunk, errMsg));
        }
        continue;
      }
      if (chunk.length === 1) {
        failed.push({
          source: chunk[0].asset.manifest?.source ?? "project",
          path: chunk[0].asset.path,
          error: errMsg,
        });
        continue;
      }
      failRemaining(i, errMsg);
      break;
    }
    const chunkFailed = Array.isArray(result.failed) ? result.failed : [];
    const chunkUpdated = typeof result.updatedCount === "number" ? result.updatedCount : chunk.length - chunkFailed.length;
    updatedCount += Math.max(0, chunkUpdated);
    for (const entry of chunkFailed) {
      failed.push(resolveChunkFailure(entry, chunk, "could not update"));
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

export type UsageMatch = {
  file: string;
  line: number;
  matchKind: string;
  preview: string | null;
  redacted?: boolean;
  binary?: boolean;
  folder?: string;
};

export type UsageResult = {
  ok: boolean;
  path: string;
  uid: string | null;
  state: "used" | "incomplete" | "maybe" | "none-found";
  inGame: "yes" | "unsure" | "no";
  usedBy: UsageMatch[];
  possibleUses: UsageMatch[];
  unused: boolean;
  truncated: boolean;
  incomplete: boolean;
  incompleteReasons: string[];
  skipped: string[];
  note: string;
};

export type ApplySummary = {
  action: "replaced" | "new";
  oldDimensions: { width: number; height: number } | null;
  newDimensions: { width: number; height: number } | null;
  oldBytes: number | null;
  newBytes: number;
  sha256: string;
  preservedImport: boolean;
};

export type ApplyResult = {
  ok: boolean;
  branch: string;
  commit: string;
  baseBranch: string;
  baseRef: string;
  baseCommit: string;
  targetPath: string;
  alreadyApplied: boolean;
  summary: ApplySummary;
  manifestUpdated: boolean;
  manifestWarning?: string;
};

export type TrashEntry = {
  id: string;
  originalRelPath: string;
  source: string;
  sha256: string;
  bytes: number;
  deletedAt: string;
  liveExists?: boolean;
};

export type TrashUnreadable = {
  source: string;
  id: string;
  reason: string;
};

export type TrashListResult = {
  ok: boolean;
  items: TrashEntry[];
  totalBytes: number;
  count: number;
  unreadable?: TrashUnreadable[];
};

export type EmptyTrashResult = {
  ok: boolean;
  reclaimedCount: number;
  reclaimedBytes: number;
  unreadable?: TrashUnreadable[];
};

export type DarkroomApiAction = "usage" | "apply" | "trash" | "restore" | "empty-trash";

export const TRASH_REFUSED_MSG = "Could not move it to trash. The picture is still where it was.";
export const TRASH_UNKNOWN_MSG = "Could not confirm whether this picture moved to trash. Refreshing to check what is really there.";
export const RESTORE_REFUSED_MSG = "Could not restore that item. It is still in Trash.";
export const RESTORE_UNKNOWN_MSG = "Could not confirm whether that item was restored. Refreshing to check what is really there.";
export const EMPTY_TRASH_REFUSED_MSG = "Could not empty Trash. Your items are still there.";
export const EMPTY_TRASH_UNKNOWN_MSG = "Could not confirm whether Trash was emptied. Refreshing to check what is left.";
export const MAX_TRASH_THUMB_BYTES = 5 * 1024 * 1024;

export class DarkroomApiError extends Error {
  status: number;
  code: string;
  stateUnknown: boolean;

  constructor(message: string, status: number, code = "", stateUnknown = false) {
    super(message);
    this.name = "DarkroomApiError";
    this.status = status;
    this.code = code;
    this.stateUnknown = stateUnknown;
  }
}

/** True only when the server explicitly refused with a 4xx status before changing files. */
export function isConfirmedDarkroomRefusal(err: unknown): boolean {
  return err instanceof DarkroomApiError
    && !err.stateUnknown
    && err.status >= 400
    && err.status < 500;
}

export function projectFromCwd(cwd: string): string {
  return new URLSearchParams(generatedMediaUrl(cwd).split("?")[1]).get("project") ?? "";
}

const RAW_SYSTEM_ERROR_RE = /\b(EACCES|EPERM|ENOENT|ENOSPC|EROFS|EBUSY|EEXIST|EISDIR|ENOTDIR|EINVAL|EXDEV|EMFILE|ENFILE|EIO|ENOTEMPTY|ETIMEDOUT|ECONNREFUSED|ECONNRESET|EPIPE)\b|\b(rename|unlink|stat|lstat|fstat|mkdir|rmdir|chmod|chown|opendir|scandir|readlink|symlink|copyfile)\b|\bstack\b|\/(?:home|Users|tmp|var|etc|root|proc|sys|opt|usr)\/|[A-Za-z]:\\/i;
const TECHNICAL_ERROR_RE = /\b(failed to fetch|networkerror|load failed|fetch failed|unexpected token|unexpected end of json|json\.parse|aborterror|typeerror|syntaxerror)\b/i;

export function isRawSystemError(rawError: string): boolean {
  return RAW_SYSTEM_ERROR_RE.test(rawError || "");
}

export function isTechnicalErrorMessage(rawError: string): boolean {
  return isRawSystemError(rawError) || TECHNICAL_ERROR_RE.test(rawError || "");
}

/** Turns server status codes and raw errors into plain sentences with a next step. */
export function plainDarkroomError(status: number, rawError: string, action: DarkroomApiAction): string {
  const lower = (rawError || "").toLowerCase();

  if (status === 403 && lower === "owner-only") {
    return "Only your own device can do this. Open Darkroom on the owner computer to make changes.";
  }
  if (status === 501) {
    return "This server version does not support that action yet. Update or restart VibeSquad, then try again.";
  }
  if (status === 503) {
    if (action === "trash") return TRASH_UNKNOWN_MSG;
    if (action === "restore") return RESTORE_UNKNOWN_MSG;
    if (action === "empty-trash") return EMPTY_TRASH_UNKNOWN_MSG;
    if (lower.includes("busy") || lower.includes("lock")) {
      return "Darkroom is busy right now. Wait a moment and try again.";
    }
    if (action === "usage") {
      return "Too many checks are running right now. Wait a moment and try checking again.";
    }
    return "Darkroom could not reach that service right now. Wait a moment and try again.";
  }
  if (status === 504) {
    if (action === "trash") return TRASH_UNKNOWN_MSG;
    if (action === "restore") return RESTORE_UNKNOWN_MSG;
    if (action === "empty-trash") return EMPTY_TRASH_UNKNOWN_MSG;
    return "That took too long and stopped. Try again in a moment.";
  }
  if (status === 409) {
    if (action === "apply") {
      if (lower.includes("identical bytes")) {
        return "That spot already has this exact picture on the main branch. Pick a different picture or target path.";
      }
      if (lower.includes("already exists") || lower.includes("conflicting git ref")) {
        return "A branch with that name already exists with different changes. Check your git branches before trying again.";
      }
      if (lower.includes("missing a required git object")) {
        return "The game folder is missing saved git history needed to build the branch. Fetch or repair the repo, then try again.";
      }
      return "That conflicts with existing files or branches. Refresh and pick another target path or check your branches.";
    }
    if (action === "restore") {
      return "A file is already at that spot. Move or rename that file first, then try restoring again.";
    }
    return "That changed while Darkroom was working on it. Refresh and try again.";
  }
  if (status === 404) {
    if (action === "usage") return "That picture is not in the game folder right now. Refresh the board and try again.";
    if (action === "restore") return "That trashed item could not be found. Refresh Trash to see what is left.";
    if (action === "empty-trash") return "One or more shown items were already removed. Refresh Trash before emptying again.";
    return "That file could not be found. Refresh the board and try again.";
  }
  if (status === 403) {
    if (action === "apply") return "That path isn't allowed. Use a folder and file name, like assets/hero.png.";
    if (action === "trash") return TRASH_REFUSED_MSG;
    if (action === "restore") return RESTORE_REFUSED_MSG;
    if (action === "empty-trash") return EMPTY_TRASH_REFUSED_MSG;
    return "Permission was refused for that file. Check the folder and try again.";
  }
  if (status === 413) {
    return "That request was too large. Try with fewer items at once.";
  }
  if (status === 400 && action === "apply") {
    if (lower.includes("no commits")) {
      return "This game folder has no git commits yet. Make a first commit before putting pictures on a branch.";
    }
    if (lower.includes("path") || lower.includes("segment") || lower.includes("traversal") || lower.includes("symlink") || lower.includes("target") || lower.includes("extension")) {
      return "That path isn't allowed. Use a folder and file name, like assets/hero.png.";
    }
  }
  if (action === "trash") {
    if (status >= 500 || status < 400) return TRASH_UNKNOWN_MSG;
    if (rawError && !isTechnicalErrorMessage(rawError) && (lower.includes("selection") || lower.includes("invalid items") || lower.includes("select"))) {
      return `${rawError.replace(/\.$/, "")}. Check your selection and try again.`;
    }
    return TRASH_REFUSED_MSG;
  }
  if (action === "restore") {
    if (status >= 500 || status < 400) return RESTORE_UNKNOWN_MSG;
    if (rawError && !isTechnicalErrorMessage(rawError) && rawError.length < 180) {
      return `${rawError.replace(/\.$/, "")}.`;
    }
    return RESTORE_REFUSED_MSG;
  }
  if (action === "empty-trash") {
    if (status >= 500 || status < 400) return EMPTY_TRASH_UNKNOWN_MSG;
    if (rawError && !isTechnicalErrorMessage(rawError) && rawError.length < 180) {
      const cleaned = rawError.replace(/\.$/, "");
      if (status === 400 && (lower.includes("selection") || lower.includes("select") || lower.includes("items list"))) {
        return `${cleaned}. Check your selection and try again.`;
      }
      return `${cleaned}.`;
    }
    return EMPTY_TRASH_REFUSED_MSG;
  }
  if (rawError && !isTechnicalErrorMessage(rawError) && rawError.length < 180) {
    const cleaned = rawError.replace(/\.$/, "");
    if (status === 400 && (lower.includes("selection") || lower.includes("select") || lower.includes("items list"))) {
      return `${cleaned}. Check your selection and try again.`;
    }
    return `${cleaned}.`;
  }
  if (action === "apply") return "Could not save this picture to a branch. Try again.";
  if (action === "usage") return "Could not check where this picture is used. Try again.";
  return "That did not finish. Refresh and try again.";
}

async function readJsonSafe(response: Response): Promise<Record<string, unknown>> {
  try {
    const data = await response.json();
    return data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function throwApiError(response: Response, payload: Record<string, unknown>, action: DarkroomApiAction): never {
  const raw = typeof payload.error === "string" ? payload.error : "";
  const stateUnknown = payload.stateUnknown === true;
  const status = stateUnknown ? 500 : response.status;
  throw new DarkroomApiError(plainDarkroomError(status, raw, action), response.status, raw, stateUnknown);
}

/** Checks where a project picture is referenced in the game folder. */
export async function fetchDarkroomUsage(cwd: string, path: string, signal?: AbortSignal): Promise<UsageResult> {
  const params = new URLSearchParams({
    project: projectFromCwd(cwd),
    cwd,
    path,
  });
  const response = await fetch(`/__vibesquad/darkroom/usage?${params.toString()}`, { signal });
  const payload = await readJsonSafe(response);
  if (!response.ok || !payload.ok) throwApiError(response, payload, "usage");
  const hasArrays = Array.isArray(payload.usedBy) && Array.isArray(payload.possibleUses);
  if (!hasArrays) {
    return {
      ok: true,
      path,
      uid: null,
      state: "incomplete",
      inGame: "unsure",
      usedBy: Array.isArray(payload.usedBy) ? (payload.usedBy as UsageMatch[]) : [],
      possibleUses: Array.isArray(payload.possibleUses) ? (payload.possibleUses as UsageMatch[]) : [],
      unused: false,
      truncated: true,
      incomplete: true,
      incompleteReasons: ["partial"],
      skipped: [],
      note: "Could not read the full usage check result.",
    };
  }
  return {
    ...(payload as unknown as UsageResult),
    incompleteReasons: Array.isArray(payload.incompleteReasons) ? (payload.incompleteReasons as string[]) : [],
    skipped: Array.isArray(payload.skipped) ? (payload.skipped as string[]) : [],
  };
}

/** Applies a picture onto a new git side branch without touching the game checkout. */
export async function applyDarkroomToBranch(
  cwd: string,
  source: string,
  path: string,
  targetPath: string,
): Promise<ApplyResult> {
  const response = await fetch("/__vibesquad/darkroom/apply", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      project: projectFromCwd(cwd),
      cwd,
      source,
      path,
      targetPath,
    }),
  });
  const payload = await readJsonSafe(response);
  if (!response.ok || !payload.ok) throwApiError(response, payload, "apply");
  return payload as unknown as ApplyResult;
}

/** Owner-only URL for a trashed image preview, keyed by trash entry id (never a path). */
export function trashThumbUrl(cwd: string, source: string, id: string): string {
  const params = new URLSearchParams({
    project: projectFromCwd(cwd),
    cwd,
    source,
    id,
  });
  return `/__vibesquad/darkroom/trash-thumb?${params.toString()}`;
}

/** Lists entries currently sitting inside Darkroom's confined .trash/ folders. */
export async function fetchDarkroomTrash(cwd: string, signal?: AbortSignal): Promise<TrashListResult> {
  const params = new URLSearchParams({
    project: projectFromCwd(cwd),
    cwd,
  });
  const response = await fetch(`/__vibesquad/darkroom/trash?${params.toString()}`, { signal });
  const payload = await readJsonSafe(response);
  if (!response.ok || !payload.ok) throwApiError(response, payload, "trash");
  const items = Array.isArray(payload.items) ? (payload.items as TrashEntry[]) : [];
  const totalBytes = typeof payload.totalBytes === "number"
    ? payload.totalBytes
    : items.reduce((sum, item) => sum + (typeof item.bytes === "number" ? item.bytes : 0), 0);
  const count = typeof payload.count === "number" ? payload.count : items.length;
  return {
    ok: true,
    items,
    totalBytes,
    count,
    ...(Array.isArray(payload.unreadable) ? { unreadable: payload.unreadable as TrashUnreadable[] } : {}),
  };
}

/** Moves a single picture into .trash/ (reversible; does not free disk space). */
export async function moveAssetToTrash(
  cwd: string,
  source: string,
  path: string,
): Promise<{ ok: true; item: TrashEntry }> {
  const response = await fetch("/__vibesquad/darkroom/trash", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      project: projectFromCwd(cwd),
      cwd,
      source,
      path,
    }),
  });
  const payload = await readJsonSafe(response);
  if (!response.ok || !payload.ok) throwApiError(response, payload, "trash");
  return payload as unknown as { ok: true; item: TrashEntry };
}

/** Restores a trashed entry back to its original path. */
export async function restoreTrashEntry(
  cwd: string,
  source: string,
  id: string,
): Promise<{ ok: true } & TrashEntry> {
  const response = await fetch("/__vibesquad/darkroom/restore", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      project: projectFromCwd(cwd),
      cwd,
      source,
      id,
    }),
  });
  const payload = await readJsonSafe(response);
  if (!response.ok || !payload.ok) throwApiError(response, payload, "restore");
  return payload as unknown as { ok: true } & TrashEntry;
}

/** Permanently deletes only the specified trash entry IDs. */
export async function emptyDarkroomTrash(cwd: string, ids: string[]): Promise<EmptyTrashResult> {
  const response = await fetch("/__vibesquad/darkroom/empty-trash", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      project: projectFromCwd(cwd),
      cwd,
      ids,
    }),
  });
  const payload = await readJsonSafe(response);
  if (!response.ok || !payload.ok) throwApiError(response, payload, "empty-trash");
  return payload as unknown as EmptyTrashResult;
}

/** Formats an ISO timestamp for owner display in US Eastern time (R15). */
export function formatTrashTimeEt(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    const formatted = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/New_York",
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).format(date);
    return `${formatted} ET`;
  } catch {
    return iso;
  }
}
