/**
 * Parent-mediated save vault for sandboxed Try iframes (follows SAVES.md).
 * The iframe keeps its opaque `"null"` origin (`sandbox="allow-scripts allow-forms allow-pointer-lock"`).
 * Only the VibeSquad parent reads/writes IndexedDB (`vs-try-saves` / `projects`), keyed strictly by `projectId.toLowerCase()`.
 */

export const TRY_SAVE_DB_NAME = "vs-try-saves";
export const TRY_SAVE_STORE_NAME = "projects";

export const TRY_SAVE_LIMITS = {
  maxTotalBytes: 2 * 1024 * 1024, // 2 MiB per project
  maxEntryBytes: 512 * 1024, // 512 KiB per key/file
  maxEntries: 64, // combined kv + files per project
  maxKeyLen: 120,
  minWriteIntervalMs: 500,
} as const;

const SAVE_KEY_RE = /^[A-Za-z0-9._/-]{1,120}$/;
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype", ".", ".."]);
const encoder = new TextEncoder();

export type TrySaveSnapshot = {
  updatedAt: number;
  kv: Record<string, string>;
  files: Record<string, Uint8Array>;
};

export type TrySaveValidationResult =
  | { ok: true; kv: Record<string, string>; files: Record<string, Uint8Array>; totalBytes: number; entryCount: number }
  | { ok: false; reason: string };

export interface TrySaveStore {
  get(projectKey: string): Promise<TrySaveSnapshot | null>;
  put(projectKey: string, snapshot: TrySaveSnapshot): Promise<void>;
  delete(projectKey: string): Promise<void>;
}

/** Strict key / relative filename check: allowlist, no traversal, no leading/trailing slash, no prototype keys. */
export function isValidSaveKey(key: unknown): key is string {
  if (typeof key !== "string" || !SAVE_KEY_RE.test(key)) return false;
  if (key.startsWith("/") || key.endsWith("/") || key.includes("..") || key.includes("//") || key.includes("\0")) return false;
  const parts = key.split("/");
  return parts.every(part => part.length > 0 && !FORBIDDEN_SEGMENTS.has(part));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function toCopiedBytes(value: unknown): Uint8Array | null {
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value.slice(0));
  }
  if (value instanceof Uint8Array) {
    return value.slice(0);
  }
  // Support cross-realm ArrayBuffer / Uint8Array (e.g. from iframe postMessage / vm contexts)
  const tag = Object.prototype.toString.call(value);
  if (tag === "[object ArrayBuffer]") {
    const ab = value as ArrayBufferLike;
    return new Uint8Array(ab.slice(0));
  }
  if (tag === "[object Uint8Array]") {
    const view = value as Uint8Array;
    const copy = new Uint8Array(view.byteLength);
    copy.set(view);
    return copy;
  }
  return null;
}

/**
 * Validate and normalize an untrusted save payload from a Try iframe.
 * Returns null/failure reason on any violation; never throws.
 */
export function validateTrySavePayload(raw: unknown): TrySaveValidationResult {
  if (!isPlainObject(raw)) return { ok: false, reason: "bad-payload" };
  const hasKv = Object.hasOwn(raw, "kv") && raw.kv !== undefined;
  const hasFiles = Object.hasOwn(raw, "files") && raw.files !== undefined;
  if (!hasKv && !hasFiles) return { ok: false, reason: "empty-payload" };
  if (hasKv && !isPlainObject(raw.kv)) return { ok: false, reason: "bad-kv" };
  if (hasFiles && !isPlainObject(raw.files)) return { ok: false, reason: "bad-files" };

  const kv: Record<string, string> = Object.create(null);
  const files: Record<string, Uint8Array> = Object.create(null);
  let entryCount = 0;
  let totalBytes = 0;

  if (hasKv) {
    const rawKv = raw.kv as Record<string, unknown>;
    const keys = Object.keys(rawKv);
    if (keys.length > TRY_SAVE_LIMITS.maxEntries) return { ok: false, reason: "too-many-entries" };
    for (const key of keys) {
      if (!isValidSaveKey(key)) return { ok: false, reason: "bad-key" };
      const value = rawKv[key];
      if (typeof value !== "string") return { ok: false, reason: "bad-kv-value" };
      const bytes = encoder.encode(value).byteLength;
      if (bytes > TRY_SAVE_LIMITS.maxEntryBytes) return { ok: false, reason: "entry-too-large" };
      totalBytes += bytes;
      if (totalBytes > TRY_SAVE_LIMITS.maxTotalBytes) return { ok: false, reason: "total-too-large" };
      entryCount += 1;
      if (entryCount > TRY_SAVE_LIMITS.maxEntries) return { ok: false, reason: "too-many-entries" };
      kv[key] = value;
    }
  }

  if (hasFiles) {
    const rawFiles = raw.files as Record<string, unknown>;
    const keys = Object.keys(rawFiles);
    if (entryCount + keys.length > TRY_SAVE_LIMITS.maxEntries) return { ok: false, reason: "too-many-entries" };
    for (const key of keys) {
      if (!isValidSaveKey(key)) return { ok: false, reason: "bad-key" };
      const copy = toCopiedBytes(rawFiles[key]);
      if (!copy) return { ok: false, reason: "bad-file-value" };
      if (copy.byteLength > TRY_SAVE_LIMITS.maxEntryBytes) return { ok: false, reason: "entry-too-large" };
      totalBytes += copy.byteLength;
      if (totalBytes > TRY_SAVE_LIMITS.maxTotalBytes) return { ok: false, reason: "total-too-large" };
      entryCount += 1;
      if (entryCount > TRY_SAVE_LIMITS.maxEntries) return { ok: false, reason: "too-many-entries" };
      files[key] = copy;
    }
  }

  return { ok: true, kv, files, totalBytes, entryCount };
}

/** Convert a stored snapshot into a structured-clone-safe hydrated message with fresh ArrayBuffer copies. */
export function buildHydratedMessage(snapshot: TrySaveSnapshot | null, readOnly = false, saveToken?: string): {
  vsTrySave: 1;
  op: "hydrated";
  readOnly: boolean;
  saveToken?: string;
  kv: Record<string, string>;
  files: Record<string, ArrayBuffer>;
} {
  const kv: Record<string, string> = {};
  const files: Record<string, ArrayBuffer> = {};
  if (snapshot) {
    for (const [k, v] of Object.entries(snapshot.kv ?? {})) {
      if (isValidSaveKey(k) && typeof v === "string") kv[k] = v;
    }
    for (const [k, v] of Object.entries(snapshot.files ?? {})) {
      if (!isValidSaveKey(k)) continue;
      const copy = toCopiedBytes(v);
      if (copy) files[k] = copy.buffer as ArrayBuffer;
    }
  }
  return { vsTrySave: 1, op: "hydrated", readOnly, ...(saveToken ? { saveToken } : {}), kv, files };
}

function makeSaveToken(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** Pure message controller for one mounted Try stage. Checks event.source strictly and isolates per-project key. */
export function createTrySaveHandler({
  projectId,
  store,
  getMainWindow,
  getCompareWindow = () => null,
  isSaveAllowed = () => true,
  requireSaveToken = false,
  claimLoadSlot = () => true,
  getSaveEpoch,
  onWindowUnload,
  now = () => Date.now(),
}: {
  projectId: string;
  store: TrySaveStore;
  getMainWindow: () => { postMessage: (msg: unknown, targetOrigin: string) => void } | null | undefined;
  getCompareWindow?: () => { postMessage: (msg: unknown, targetOrigin: string) => void } | null | undefined;
  isSaveAllowed?: (source: unknown) => boolean;
  requireSaveToken?: boolean | ((source: unknown) => boolean);
  claimLoadSlot?: (source: unknown) => boolean;
  getSaveEpoch?: (source: unknown) => number | null;
  onWindowUnload?: (source: unknown) => void;
  now?: () => number;
}) {
  const projectKey = projectId.toLowerCase();
  let lastWriteAt = -Infinity;
  let hydrated = false;
  let activeSaveToken: string | null = null;
  let resetting = false;
  let resetGen = 0;

  return {
    resetRateLimit() {
      lastWriteAt = -Infinity;
    },
    resetForReload() {
      hydrated = false;
      activeSaveToken = null;
      resetGen += 1;
      lastWriteAt = -Infinity;
    },
    beginReset() {
      const prevHydrated = hydrated;
      const prevToken = activeSaveToken;
      const capturedGen = resetGen + 1;
      resetGen = capturedGen;
      resetting = true;
      hydrated = false;
      activeSaveToken = null;
      return {
        commit() {
          if (resetGen !== capturedGen) return;
          resetting = false;
          hydrated = false;
          activeSaveToken = null;
          lastWriteAt = -Infinity;
        },
        rollback() {
          if (resetGen !== capturedGen) return;
          resetting = false;
          hydrated = prevHydrated;
          activeSaveToken = prevToken;
        },
      };
    },
    async handleMessage(event: { source: unknown; origin?: string; data: unknown }): Promise<"ignored" | "hydrated" | "saved" | "dropped"> {
      const data = event?.data;
      if (!isPlainObject(data) || data.vsTrySave !== 1) return "ignored";
      const mainWin = getMainWindow();
      const compareWin = getCompareWindow();
      const isMain = Boolean(mainWin && event.source === mainWin);
      const isCompare = Boolean(compareWin && event.source === compareWin);
      if (!isMain && !isCompare) return "ignored";
      // Sandboxed Try iframes always have an opaque ("null") origin. Refuse any non-opaque origin.
      if (event.origin !== undefined && event.origin !== "null") return "dropped";
      if (!isSaveAllowed(event.source)) return "dropped";
      if (resetting) return "dropped";

      const msgToken = typeof data.saveToken === "string" ? data.saveToken : null;
      const mustRequireToken = typeof requireSaveToken === "function" ? requireSaveToken(event.source) : requireSaveToken;

      // Immediately revoke the mount's save gate when the frame reports unload/pagehide.
      if (data.op === "unload") {
        if (isMain) {
          if (mustRequireToken && activeSaveToken && msgToken !== activeSaveToken) return "dropped";
          hydrated = false;
          activeSaveToken = null;
        }
        onWindowUnload?.(event.source);
        return "dropped";
      }

      // Parent ALWAYS picks project key; never trust any projectId/project field from the frame.
      if (data.op === "load") {
        if (!claimLoadSlot(event.source)) {
          if (isMain) {
            hydrated = false;
            activeSaveToken = null;
          }
          return "dropped";
        }
        const loadEpoch = getSaveEpoch ? getSaveEpoch(event.source) : null;
        const loadResetGen = resetGen;
        const snapshot = await store.get(projectKey).catch(() => null);
        // Re-check after async store read in case the frame reloaded, reset, or switched builds mid-flight.
        if (resetting || resetGen !== loadResetGen) return "dropped";
        if (!isSaveAllowed(event.source)) return "dropped";
        if (getSaveEpoch && getSaveEpoch(event.source) !== loadEpoch) return "dropped";
        const currentTarget = isMain ? getMainWindow() : getCompareWindow();
        if (currentTarget !== event.source) return "dropped";
        if (isMain) {
          hydrated = true;
          activeSaveToken = makeSaveToken();
          currentTarget?.postMessage(buildHydratedMessage(snapshot, false, activeSaveToken), "*");
        } else {
          currentTarget?.postMessage(buildHydratedMessage(snapshot, true), "*");
        }
        return "hydrated";
      }

      if (data.op === "put") {
        // Compare iframe is strictly read-only.
        if (!isMain) return "dropped";
        // Reject trailing puts from an unloading build before the new build has requested load.
        if (!hydrated) return "dropped";
        // Reject stale save tokens from a prior mount (even on a reused WindowProxy).
        if (mustRequireToken) {
          if (!activeSaveToken || msgToken !== activeSaveToken) return "dropped";
        } else if (msgToken !== null && msgToken !== activeSaveToken) {
          return "dropped";
        }
        const ts = now();
        if (ts - lastWriteAt < TRY_SAVE_LIMITS.minWriteIntervalMs) return "dropped";
        const validated = validateTrySavePayload(data);
        if (!validated.ok) return "dropped";
        lastWriteAt = ts;
        await store.put(projectKey, {
          updatedAt: ts,
          kv: validated.kv,
          files: validated.files,
        }).catch(() => {});
        return "saved";
      }

      return "ignored";
    },
  };
}

/** Browser IndexedDB-backed TrySaveStore (`vs-try-saves` / `projects`). */
export function createIndexedDbTrySaveStore(): TrySaveStore {
  let dbPromise: Promise<IDBDatabase> | null = null;
  const open = () => {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
      if (typeof indexedDB === "undefined") {
        reject(new Error("IndexedDB unavailable"));
        return;
      }
      const req = indexedDB.open(TRY_SAVE_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(TRY_SAVE_STORE_NAME)) {
          db.createObjectStore(TRY_SAVE_STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { dbPromise = null; reject(req.error ?? new Error("IndexedDB open failed")); };
    });
    return dbPromise;
  };

  return {
    async get(projectKey) {
      const db = await open();
      return await new Promise<TrySaveSnapshot | null>((resolve, reject) => {
        const tx = db.transaction(TRY_SAVE_STORE_NAME, "readonly");
        const req = tx.objectStore(TRY_SAVE_STORE_NAME).get(projectKey);
        req.onsuccess = () => {
          const val = req.result;
          if (!val || typeof val !== "object") { resolve(null); return; }
          const kv: Record<string, string> = Object.create(null);
          const files: Record<string, Uint8Array> = Object.create(null);
          if (val.kv && typeof val.kv === "object") {
            for (const [k, v] of Object.entries(val.kv)) {
              if (isValidSaveKey(k) && typeof v === "string") kv[k] = v;
            }
          }
          if (val.files && typeof val.files === "object") {
            for (const [k, v] of Object.entries(val.files)) {
              if (!isValidSaveKey(k)) continue;
              const copy = toCopiedBytes(v);
              if (copy) files[k] = copy;
            }
          }
          resolve({ updatedAt: Number(val.updatedAt) || 0, kv, files });
        };
        req.onerror = () => reject(req.error);
      });
    },
    async put(projectKey, snapshot) {
      const db = await open();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(TRY_SAVE_STORE_NAME, "readwrite");
        // Store plain objects for reliable structured cloning across browsers.
        const kv: Record<string, string> = {};
        const files: Record<string, Uint8Array> = {};
        for (const [k, v] of Object.entries(snapshot.kv)) kv[k] = v;
        for (const [k, v] of Object.entries(snapshot.files)) files[k] = v;
        tx.objectStore(TRY_SAVE_STORE_NAME).put({ updatedAt: snapshot.updatedAt, kv, files }, projectKey);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
    async delete(projectKey) {
      const db = await open();
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(TRY_SAVE_STORE_NAME, "readwrite");
        tx.objectStore(TRY_SAVE_STORE_NAME).delete(projectKey);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
    },
  };
}
