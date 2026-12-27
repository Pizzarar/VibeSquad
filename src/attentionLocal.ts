// Local attention state: snoozes and dismissals for kinds Paseo labels can't carry (errors, finished,
// permissions) plus the "mark unread" flag. Kept in localStorage so a reload doesn't bring them back.
// No imports from paseo.ts/React: teams.ts reads it, and tests import it directly.

const KEY = "vs.attention-local.v1";

type Snapshot = { snoozed: Record<string, number>; dismissed: Record<string, string>; unread: string[] };

export const SESSION_ONLY_DISMISS_NOTICE =
  "Hidden for this session only — browser storage is unavailable, so this will reappear after a reload.";

export type PersistResult = { persisted: boolean };
export type AttentionStorageStatus = "ok" | "unavailable";
type PersistKind = "hide" | "update";

let snoozed = new Map<string, number>();
let dismissed = new Map<string, string>();
let unread = new Set<string>();
let storageUnavailable = false;
const listeners = new Set<() => void>();
const storageFailureListeners = new Set<(kind: PersistKind) => void>();

const store = (): Storage | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

const MAX_ENTRIES = 200;
const MAX_DISMISSED_ENTRIES = 2000;
const FLOOR_DISMISS_ID_RE = /^floor:ub:h:[0-9a-f]{16}$/;
const FLOOR_DISMISS_SIG_RE = /^h:[0-9a-f]{16}$/;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Floor dismissals keep only a hashed id and hashed event signature (never readable titles, row keys, or raw failure text). */
const isLegacyFloorSignature = (k: string, v: string): boolean =>
  k.startsWith("floor:") && (!FLOOR_DISMISS_ID_RE.test(k) || !FLOOR_DISMISS_SIG_RE.test(v));

function parseWithMeta(raw: string | null | undefined, now: number): { snapshot: Snapshot; droppedLegacy: boolean } {
  const out: Snapshot = { snoozed: {}, dismissed: {}, unread: [] };
  let droppedLegacy = false;
  if (!raw) return { snapshot: out, droppedLegacy };
  let s: unknown;
  try {
    s = JSON.parse(raw);
  } catch {
    return { snapshot: out, droppedLegacy };
  }
  if (!isRecord(s)) return { snapshot: out, droppedLegacy };
  if (isRecord(s.snoozed))
    for (const [k, v] of Object.entries(s.snoozed)) if (typeof v === "number" && Number.isFinite(v) && v > now) out.snoozed[k] = v;
  if (isRecord(s.dismissed)) {
    for (const [k, v] of Object.entries(s.dismissed)) {
      if (typeof v !== "string") continue;
      if (isLegacyFloorSignature(k, v)) {
        droppedLegacy = true;
        continue;
      }
      out.dismissed[k] = v;
    }
  }
  if (Array.isArray(s.unread)) out.unread = s.unread.filter((v): v is string => typeof v === "string");
  out.snoozed = Object.fromEntries(Object.entries(out.snoozed).slice(-MAX_ENTRIES));
  out.dismissed = Object.fromEntries(Object.entries(out.dismissed).slice(-MAX_DISMISSED_ENTRIES));
  out.unread = out.unread.slice(-MAX_ENTRIES);
  return { snapshot: out, droppedLegacy };
}

/** Keep only well-typed entries, newest MAX_ENTRIES, and drop snoozes that already ended. */
function parse(raw: string | null | undefined, now: number): Snapshot {
  return parseWithMeta(raw, now).snapshot;
}

/** Exported for tests: parse a stored snapshot into the in-memory state. */
export function loadAttentionLocal(raw: string | null | undefined, now: number = Date.now()) {
  const { snapshot: s, droppedLegacy } = parseWithMeta(raw, now);
  snoozed = new Map(Object.entries(s.snoozed));
  dismissed = new Map(Object.entries(s.dismissed));
  unread = new Set(s.unread);
  return droppedLegacy;
}

/** Exported for tests: the snapshot save() would persist (pruned and capped). */
export function snapshotAttentionLocal(now: number = Date.now()): Snapshot {
  return parse(JSON.stringify({ snoozed: Object.fromEntries(snoozed), dismissed: Object.fromEntries(dismissed), unread: [...unread] }), now);
}

let initialRaw: string | null = null;
try {
  initialRaw = store()?.getItem(KEY) ?? null;
} catch {
  storageUnavailable = true;
}
if (loadAttentionLocal(initialRaw)) {
  try {
    const target = store();
    if (target) target.setItem(KEY, JSON.stringify(snapshotAttentionLocal()));
  } catch {
    storageUnavailable = true;
  }
}

function save(kind: PersistKind = "update"): boolean {
  const s = snapshotAttentionLocal();
  snoozed = new Map(Object.entries(s.snoozed));
  dismissed = new Map(Object.entries(s.dismissed));
  unread = new Set(s.unread);
  let persisted = false;
  try {
    const target = store();
    if (target) {
      target.setItem(KEY, JSON.stringify(s));
      persisted = true;
    }
  } catch {
    /* quota or private mode: in-memory only */
  }
  storageUnavailable = !persisted;
  if (!persisted) storageFailureListeners.forEach((l) => l(kind));
  listeners.forEach((l) => l());
  return persisted;
}

export const isAttentionStorageUnavailable = (): boolean => storageUnavailable;
export const attentionStorageStatus = (): AttentionStorageStatus => (storageUnavailable ? "unavailable" : "ok");

export const subscribeAttentionStorageFailure = (l: (kind: PersistKind) => void) => {
  storageFailureListeners.add(l);
  return () => void storageFailureListeners.delete(l);
};

export const subscribeAttentionLocal = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};

export function snoozeLocal(id: string, untilMs: number): PersistResult {
  snoozed.set(id, untilMs);
  return { persisted: save("hide") };
}

function shortLegacyHash(raw: string): string {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < raw.length; i++) {
    h ^= BigInt(raw.charCodeAt(i));
    h = BigInt.asUintN(64, h * 0x100000001b3n);
  }
  return `h:${h.toString(16).padStart(16, "0")}`;
}

/** Hide an error/finished item until its signature (or Floor event id) changes. */
export function dismissLocal(id: string, signature: string): PersistResult {
  const safeSig = isLegacyFloorSignature(id, signature) ? shortLegacyHash(signature) : signature;
  dismissed.delete(id);
  dismissed.set(id, safeSig);
  return { persisted: save("hide") };
}

/** Hide one or more error/finished items together in a single save, moving re-dismissed entries to newest. */
export function dismissManyLocal(entries: readonly { id: string; signature: string }[]): PersistResult {
  if (entries.length === 0) return { persisted: !storageUnavailable };
  for (const { id, signature } of entries) {
    const safeSig = isLegacyFloorSignature(id, signature) ? shortLegacyHash(signature) : signature;
    dismissed.delete(id);
    dismissed.set(id, safeSig);
  }
  return { persisted: save("hide") };
}

/** Restore one or more previously dismissed items (persisted). */
export function undismissLocal(ids: readonly string[]): PersistResult {
  let changed = false;
  for (const id of ids) {
    if (dismissed.delete(id)) changed = true;
  }
  if (!changed) return { persisted: !storageUnavailable };
  return { persisted: save("update") };
}

export function markUnreadLocal(id: string) {
  unread.add(id);
  snoozed.delete(id);
  dismissed.delete(id);
  save("update");
}

export function clearUnreadLocal(id: string) {
  if (unread.delete(id)) save("update");
}

export const isMarkedUnread = (id: string) => unread.has(id);

/** True while a local snooze is running or the item's current signature was dismissed. */
export function isLocallyHidden(id: string, signature: string, now: number = Date.now()): boolean {
  const until = snoozed.get(id);
  if (until !== undefined && until > now) return true;
  const safeSig = isLegacyFloorSignature(id, signature) ? shortLegacyHash(signature) : signature;
  return dismissed.get(id) === safeSig;
}

export const localSnoozeUntil = (id: string) => snoozed.get(id);

/** Test hook. */
export function resetAttentionLocal() {
  snoozed = new Map();
  dismissed = new Map();
  unread = new Set();
  storageUnavailable = false;
  listeners.clear();
  storageFailureListeners.clear();
}
