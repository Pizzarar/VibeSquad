// Calm Obsidian vault landing page for Storybook (Block B1).
// Shows only what changed, Apply, Undo, and a quiet "Checks & browse" button to reach everything else.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StorybookReadBackoff } from "./storybookReadBackoff";
import "./StorybookVault.css";

export type VaultReadyItem = {
  id: string;
  targetId: string;
  kind: string;
  label: string;
  file: string;
  relPath: string;
  line: number;
  canonical: boolean;
  source: string;
  baseText: string;
  liveText: string;
  text: string;
  beforeHash: string;
  afterHash: string;
};

export type VaultConflictOption = {
  source: string;
  relPath: string;
  line: number;
  canonical: boolean;
  text: string;
  hash: string;
};

export type VaultConflictItem =
  | {
      id: string;
      targetId: string;
      kind: "duplicate";
      label: string;
      baseText: string;
      baseHash: string;
      liveText: string | null;
      liveHash: string | null;
      options: VaultConflictOption[];
    }
  | {
      id: string;
      targetId: string;
      kind: "three_way";
      label: string;
      relPath: string;
      line: number;
      file: string;
      baseText: string;
      baseHash: string;
      liveText: string;
      liveHash: string;
      text: string;
      textHash: string;
    };

export type VaultSeenEdit = {
  id: string;
  label: string;
  before: string;
  after: string;
};

export type VaultSeenItem = {
  key: string;
  kind: string;
  label: string;
  relPath: string;
  line?: number;
  detail?: string;
  before?: string;
  after?: string;
  edits?: VaultSeenEdit[];
};

export type VaultLastApply = {
  branch: string;
  beforeHead: string | null;
  afterHead: string | null;
  committed: string | null;
  appliedCount: number;
  files: string[];
  appliedIds: string[];
  at: string;
  undoneAt?: string | null;
  canUndo?: boolean;
  undoUnavailableReason?: string | null;
};

export type VaultStaleMark = {
  key: string;
  id: string;
  file: string;
  line: string;
  data_path: string;
  where_seen: string;
  status: string;
  note: string;
  contracts: Record<string, string>;
  rewrite: string;
  oldText: string | null;
  newText: string | null;
  reason: "text-changed" | "row-missing" | "ambiguous" | "edit-needs-look";
  sourceBranch?: string;
  contentHash?: string;
};

export type VaultStatus = {
  configured: boolean;
  project: string;
  format?: string;
  host?: string | null;
  reachable?: boolean;
  cached?: boolean;
  seeded?: boolean;
  error?: string | null;
  warnings?: string[];
  fileCount?: number;
  lastReadAt?: string | null;
  lastReachableAt?: string | null;
  lastSnapshotAt?: string | null;
  ready?: VaultReadyItem[];
  conflicts?: VaultConflictItem[];
  seen?: VaultSeenItem[];
  branch?: string | null;
  gameRef?: string | null;
  gameSha?: string | null;
  compareKind?: "main" | "main-plus-carry" | "open-review" | "open-review-behind";
  compareSummary?: string | null;
  behindMain?: number;
  hasAppliedEdits?: boolean;
  staleMarks?: VaultStaleMark[];
  carryMarkCount?: number;
  sourceReviewBranch?: string | null;
  inMainGame?: boolean;
  lastApply?: VaultLastApply | null;
};

export type VaultShownReadyHash = { beforeHash: string; afterHash: string };

export type VaultPick =
  | { source: string; hash: string; baseHash: string; liveHash: string | null }
  | { action: "keep-mine"; baseHash: string; liveHash: string; textHash: string }
  | { action: "keep-game" | "skip"; baseHash: string; liveHash: string | null; textHash?: string };

export type VaultOpenGroups = { ready: boolean; conflicts: boolean; seen: boolean };

export type VaultUiState = {
  unchecked: Set<string>;
  picks: Record<string, VaultPick>;
  lastShownReady: Record<string, VaultShownReadyHash>;
  lastShownConflicts: Record<string, string>;
  changedSinceLooked: Set<string>;
  openGroups: VaultOpenGroups;
  scrollTop: number;
};

export function createDefaultVaultUiState(): VaultUiState {
  return {
    unchecked: new Set(),
    picks: {},
    lastShownReady: {},
    lastShownConflicts: {},
    changedSinceLooked: new Set(),
    openGroups: { ready: true, conflicts: true, seen: true },
    scrollTop: 0,
  };
}

function conflictSignature(c: VaultConflictItem): string {
  if (c.kind === "duplicate") {
    const opts = c.options.map((o) => `${o.source}:${o.hash ?? ""}`).sort().join("|");
    return `dup:${c.baseHash ?? ""}:${c.liveHash ?? ""}:${opts}`;
  }
  return `3w:${c.baseHash ?? ""}:${c.liveHash ?? ""}:${c.textHash ?? ""}`;
}

function sameSets(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}

function sameStringRecord(a: Record<string, string>, b: Record<string, string>): boolean {
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (const k of ak) if (a[k] !== b[k]) return false;
  return true;
}

function sameReadyHashes(a: Record<string, VaultShownReadyHash>, b: Record<string, VaultShownReadyHash>): boolean {
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (const k of ak) {
    const av = a[k];
    const bv = b[k];
    if (!bv || av.beforeHash !== bv.beforeHash || av.afterHash !== bv.afterHash) return false;
  }
  return true;
}

function reconcileVaultUiState(prev: VaultUiState, next: VaultStatus, forcedChangedIds: string[] = []): VaultUiState {
  const nextReady = next.ready ?? [];
  const nextConflicts = next.conflicts ?? [];
  const readyById = new Map(nextReady.map((x) => [x.id, x]));
  const conflictById = new Map(nextConflicts.map((x) => [x.id, x]));
  const forced = new Set(forcedChangedIds);

  const nextUnchecked = new Set([...prev.unchecked].filter((id) => readyById.has(id)));
  const nextChanged = new Set(
    [...prev.changedSinceLooked].filter((id) => readyById.has(id) || conflictById.has(id)),
  );

  const nextLastShownReady: Record<string, VaultShownReadyHash> = {};
  for (const item of nextReady) {
    const beforeHash = item.beforeHash ?? "";
    const afterHash = item.afterHash ?? "";
    nextLastShownReady[item.id] = { beforeHash, afterHash };
    const seen = prev.lastShownReady[item.id];
    const changed = Boolean(seen && (seen.beforeHash !== beforeHash || seen.afterHash !== afterHash));
    if (changed || forced.has(item.id)) {
      nextUnchecked.add(item.id);
      nextChanged.add(item.id);
    }
  }

  const nextLastShownConflicts: Record<string, string> = {};
  for (const c of nextConflicts) {
    nextLastShownConflicts[c.id] = conflictSignature(c);
  }

  const nextPicks: Record<string, VaultPick> = {};
  let picksChanged = false;
  for (const [k, v] of Object.entries(prev.picks)) {
    const c = conflictById.get(k);
    if (!c) {
      picksChanged = true;
      continue;
    }
    const prevSig = prev.lastShownConflicts[k];
    const nextSig = nextLastShownConflicts[k];
    const baseDiffers = v.baseHash !== (c.baseHash ?? "");
    const sigDiffers = prevSig !== undefined && prevSig !== nextSig;
    const optionMissing =
      c.kind === "duplicate" &&
      (!("source" in v) || !c.options.some((o) => o.source === v.source && (o.hash ?? "") === v.hash));
    const threeWayChanged =
      c.kind === "three_way" &&
      ("action" in v && v.action === "keep-mine" && (v.liveHash !== (c.liveHash ?? "") || v.textHash !== (c.textHash ?? "")));
    if (forced.has(k) || baseDiffers || sigDiffers || optionMissing || threeWayChanged) {
      picksChanged = true;
      nextChanged.add(k);
      continue;
    }
    nextPicks[k] = v;
  }
  for (const id of forced) {
    if (conflictById.has(id)) nextChanged.add(id);
  }

  if (
    !picksChanged &&
    sameSets(prev.unchecked, nextUnchecked) &&
    sameSets(prev.changedSinceLooked, nextChanged) &&
    sameReadyHashes(prev.lastShownReady, nextLastShownReady) &&
    sameStringRecord(prev.lastShownConflicts, nextLastShownConflicts)
  ) {
    return prev;
  }

  return {
    ...prev,
    unchecked: nextUnchecked,
    picks: picksChanged ? nextPicks : prev.picks,
    lastShownReady: nextLastShownReady,
    lastShownConflicts: nextLastShownConflicts,
    changedSinceLooked: nextChanged,
  };
}

type DiffToken = { kind: "eq" | "del" | "ins"; text: string };

const LONG_DIFF_CHAR_LIMIT = 120;
const CLAMP_CHAR_HINT = 380;
const MAX_LCS_TOKENS = 400;

function tokenizeWords(text: string): string[] {
  return text.match(/\S+|\s+/g) ?? [];
}

/**
 * Word-level diff using LCS for typical prose, with a fast common-prefix/suffix fallback
 * for very long texts so rendering stays instantaneous.
 */
function diffWords(oldText: string, newText: string): DiffToken[] {
  if (oldText === newText) return [{ kind: "eq", text: oldText }];
  const a = tokenizeWords(oldText);
  const b = tokenizeWords(newText);

  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) {
    suffix++;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const out: DiffToken[] = [];
  const push = (kind: DiffToken["kind"], text: string) => {
    if (!text) return;
    if (out.length && out[out.length - 1].kind === kind) out[out.length - 1].text += text;
    else out.push({ kind, text });
  };

  if (prefix > 0) push("eq", a.slice(0, prefix).join(""));

  if (aMid.length === 0) {
    push("ins", bMid.join(""));
  } else if (bMid.length === 0) {
    push("del", aMid.join(""));
  } else if (aMid.length * bMid.length > MAX_LCS_TOKENS * MAX_LCS_TOKENS) {
    push("del", aMid.join(""));
    push("ins", bMid.join(""));
  } else {
    const m = aMid.length;
    const n = bMid.length;
    const dp: Int32Array[] = Array.from({ length: m + 1 }, () => new Int32Array(n + 1));
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        dp[i][j] = aMid[i] === bMid[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (aMid[i] === bMid[j]) {
        push("eq", aMid[i]);
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        push("del", aMid[i]);
        i++;
      } else {
        push("ins", bMid[j]);
        j++;
      }
    }
    while (i < m) push("del", aMid[i++]);
    while (j < n) push("ins", bMid[j++]);
  }

  if (suffix > 0) push("eq", a.slice(a.length - suffix).join(""));
  return out;
}

function isLongDiff(oldText: string, newText: string): boolean {
  return (
    oldText.length > LONG_DIFF_CHAR_LIMIT ||
    newText.length > LONG_DIFF_CHAR_LIMIT ||
    oldText.includes("\n") ||
    newText.includes("\n")
  );
}

function VaultTextDiff({ oldText, newText, testId }: { oldText: string; newText: string; testId?: string }) {
  const long = isLongDiff(oldText, newText);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);
  const boxRef = useRef<HTMLSpanElement>(null);

  const tokens = useMemo(() => (long ? diffWords(oldText, newText) : null), [long, oldText, newText]);
  const maybeTall = useMemo(() => {
    if (!long) return false;
    const total = (oldText + " " + newText).length;
    const newlines = (oldText.match(/\n/g)?.length ?? 0) + (newText.match(/\n/g)?.length ?? 0);
    return total > CLAMP_CHAR_HINT || newlines >= 5;
  }, [long, oldText, newText]);

  useEffect(() => {
    if (!long || expanded) return;
    const el = boxRef.current;
    if (!el) return;
    setOverflows(el.scrollHeight > el.clientHeight + 2);
  }, [long, expanded, tokens]);

  if (!long || !tokens) {
    return (
      <span className="sb-vault-diff" data-testid={testId}>
        <span className="sb-vault-old">{oldText}</span>
        <span className="sb-vault-new">{newText}</span>
      </span>
    );
  }

  const showToggle = expanded || overflows || maybeTall;
  return (
    <span className="sb-vault-diff" data-testid={testId}>
      <span
        ref={boxRef}
        className={`sb-vault-word-body${expanded ? "" : " sb-vault-word-clamped"}`}
      >
        {tokens.map((tok, idx) =>
          tok.kind === "del" ? (
            <del key={idx} className="sb-vault-del">{tok.text}</del>
          ) : tok.kind === "ins" ? (
            <ins key={idx} className="sb-vault-ins">{tok.text}</ins>
          ) : (
            <span key={idx}>{tok.text}</span>
          ),
        )}
      </span>
      {showToggle && (
        <button
          type="button"
          className="sb-vault-link-btn"
          data-testid={testId ? `${testId}-toggle` : undefined}
          onClick={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setExpanded((v) => !v);
          }}
        >
          {expanded ? "Show less" : "Show full"}
        </button>
      )}
    </span>
  );
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
}

function vaultApi(projectId: string, suffix = ""): string {
  return `/api/storybook/${encodeURIComponent(projectId)}/vault${suffix}`;
}

const VAULT_READ_TIMEOUT_MS = 10_000;
const VAULT_WRITE_TIMEOUT_MS = 30_000;

async function fetchJson(
  url: string,
  init?: RequestInit,
  timeoutMs = VAULT_READ_TIMEOUT_MS,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const ctrl = new AbortController();
  const timer = window.setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { cache: "no-store", ...init, signal: ctrl.signal });
    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    return { status: res.status, body };
  } finally {
    window.clearTimeout(timer);
  }
}

function errorMessage(e: unknown, fallback: string): string {
  if (e instanceof DOMException && e.name === "AbortError") {
    return "Timed out reaching your vault.";
  }
  return e instanceof Error ? e.message : fallback;
}

type Props = {
  projectId: string;
  name: string;
  initialStatus?: VaultStatus | null;
  onStatusChange?: (status: VaultStatus) => void;
  uiState?: VaultUiState;
  onUiStateChange?: (updater: (prev: VaultUiState) => VaultUiState) => void;
  onBrowse: () => void;
  onClose?: () => void;
  onAfterMutate?: () => void;
};

export function StorybookVault({
  projectId,
  name,
  initialStatus = null,
  onStatusChange,
  uiState,
  onUiStateChange,
  onBrowse,
  onClose,
  onAfterMutate,
}: Props) {
  const [status, setStatus] = useState<VaultStatus | null>(initialStatus);
  const [loading, setLoading] = useState(!initialStatus);
  const [busy, setBusy] = useState<"refresh" | "apply" | "undo" | null>(null);
  const [message, setMessage] = useState<{ kind: "ok" | "err"; text: string; details?: string | null; branch?: string | null } | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [showErrorDetails, setShowErrorDetails] = useState(false);
  const [showMsgDetails, setShowMsgDetails] = useState(false);
  const [dismissingKey, setDismissingKey] = useState<string | null>(null);
  const [localUi, setLocalUi] = useState<VaultUiState>(() => createDefaultVaultUiState());
  const rootRef = useRef<HTMLDivElement>(null);
  const restoredScrollRef = useRef(false);
  const activeRead = useRef<symbol | null>(null);
  const [readBackoff] = useState(() => {
    const backoff = new StorybookReadBackoff();
    if (initialStatus?.reachable === false) backoff.failed();
    return backoff;
  });

  const ui = uiState ?? localUi;
  const updateUi = useCallback(
    (updater: (prev: VaultUiState) => VaultUiState) => {
      if (onUiStateChange) onUiStateChange(updater);
      else setLocalUi(updater);
    },
    [onUiStateChange],
  );

  const { unchecked, picks, openGroups, changedSinceLooked } = ui;

  useEffect(() => {
    if (initialStatus) {
      setStatus(initialStatus);
      setLoading(false);
      updateUi((prev) => reconcileVaultUiState(prev, initialStatus));
    }
  }, [initialStatus, updateUi]);

  // Restore scroll position when returning from Checks & browse (retry briefly until layout settles).
  useEffect(() => {
    if (restoredScrollRef.current) return;
    const saved = ui.scrollTop;
    if (saved <= 0) {
      restoredScrollRef.current = true;
      return;
    }
    let cancelled = false;
    let frames = 0;
    let raf = 0;
    const attempt = () => {
      if (cancelled) return;
      const parent = rootRef.current?.closest(".sb-root") as HTMLElement | null;
      const target = parent && parent.scrollHeight > parent.clientHeight ? parent : rootRef.current;
      if (target && target.scrollHeight > target.clientHeight) {
        target.scrollTop = saved;
        if (Math.abs(target.scrollTop - saved) <= 2 || ++frames > 15) {
          restoredScrollRef.current = true;
          return;
        }
      } else if (++frames > 15) {
        restoredScrollRef.current = true;
        return;
      }
      raf = requestAnimationFrame(attempt);
    };
    raf = requestAnimationFrame(attempt);
    return () => {
      cancelled = true;
      if (raf) cancelAnimationFrame(raf);
    };
  }, [ui.scrollTop, status]);

  const handleBrowse = () => {
    const parent = rootRef.current?.closest(".sb-root") as HTMLElement | null;
    const scrollTop =
      parent && parent.scrollHeight > parent.clientHeight
        ? parent.scrollTop
        : (rootRef.current?.scrollTop ?? 0);
    updateUi((prev) => ({ ...prev, scrollTop }));
    onBrowse();
  };

  const load = useCallback(async (mode: "auto" | "manual" | "afterMutation", changedIds: string[] = []) => {
    if (mode === "auto" && activeRead.current) return;
    const read = Symbol();
    activeRead.current = read;
    if (mode === "manual") {
      readBackoff.reset();
      setBusy("refresh");
    }
    try {
      const r = await fetchJson(vaultApi(projectId), undefined, VAULT_READ_TIMEOUT_MS);
      if (activeRead.current !== read) return;
      if (r.status >= 400 || typeof r.body?.reachable !== "boolean") {
        readBackoff.failed();
        setReadError(String(r.body?.error ?? "Could not read vault."));
        return;
      }
      const next = r.body as unknown as VaultStatus;
      if (next.reachable) readBackoff.reset();
      else readBackoff.failed();
      setReadError(null);
      setStatus(next);
      onStatusChange?.(next);
      if (mode === "manual") {
        setMessage(null);
        setShowErrorDetails(false);
      }
      updateUi((prev) => reconcileVaultUiState(prev, next, changedIds));
    } catch (e) {
      if (activeRead.current !== read) return;
      readBackoff.failed();
      setReadError(errorMessage(e, "Could not read vault."));
    } finally {
      if (activeRead.current === read) {
        activeRead.current = null;
        setLoading(false);
        if (mode === "manual") setBusy(null);
      }
    }
  }, [projectId, onStatusChange, updateUi, readBackoff]);

  useEffect(() => {
    if (!initialStatus) void load("auto");
  }, [initialStatus, load]);
  useEffect(() => () => { activeRead.current = null; }, [load]);
  useEffect(() => {
    const retry = () => {
      if (document.visibilityState === "visible" && !busy && !dismissingKey && readBackoff.retryDue()) {
        void load("auto");
      }
    };
    window.addEventListener("focus", retry);
    document.addEventListener("visibilitychange", retry);
    return () => {
      window.removeEventListener("focus", retry);
      document.removeEventListener("visibilitychange", retry);
    };
  }, [busy, dismissingKey, load, readBackoff]);

  const ready = useMemo(() => status?.ready ?? [], [status]);
  const conflicts = useMemo(() => status?.conflicts ?? [], [status]);
  const seen = useMemo(() => status?.seen ?? [], [status]);
  const staleMarks = useMemo(() => status?.staleMarks ?? [], [status]);

  const selectedReadyIds = useMemo(
    () => ready.filter((item) => !unchecked.has(item.id)).map((item) => item.id),
    [ready, unchecked],
  );

  const { pickedApplyCount, pickedKeepGameCount } = useMemo(() => {
    let applyN = 0;
    let keepN = 0;
    for (const c of conflicts) {
      const p = picks[c.id];
      if (!p) continue;
      if (c.kind === "duplicate" && "source" in p) applyN++;
      if (c.kind === "three_way" && "action" in p && p.action === "keep-mine") applyN++;
      if (c.kind === "three_way" && "action" in p && p.action === "keep-game") keepN++;
    }
    return { pickedApplyCount: applyN, pickedKeepGameCount: keepN };
  }, [conflicts, picks]);

  const unpickedConflictCount = useMemo(
    () => conflicts.filter((c) => !picks[c.id]).length,
    [conflicts, picks],
  );

  const totalToApply = selectedReadyIds.length + pickedApplyCount + pickedKeepGameCount;
  const totalAvailable = ready.length + pickedApplyCount + pickedKeepGameCount;
  const hasAnything = ready.length > 0 || conflicts.length > 0 || seen.length > 0 || staleMarks.length > 0;

  const toggleReady = (id: string) => {
    updateUi((prev) => {
      const next = new Set(prev.unchecked);
      const nextChanged = new Set(prev.changedSinceLooked);
      if (next.has(id)) {
        next.delete(id);
        nextChanged.delete(id);
      } else {
        next.add(id);
      }
      return { ...prev, unchecked: next, changedSinceLooked: nextChanged };
    });
  };

  const selectAllReady = () => {
    updateUi((prev) => {
      const nextChanged = new Set(prev.changedSinceLooked);
      for (const r of ready) nextChanged.delete(r.id);
      return { ...prev, unchecked: new Set(), changedSinceLooked: nextChanged };
    });
  };

  const selectNoneReady = () => {
    updateUi((prev) => ({ ...prev, unchecked: new Set(ready.map((r) => r.id)) }));
  };

  const setPick = (id: string, pick: VaultPick) => {
    updateUi((prev) => {
      const nextChanged = new Set(prev.changedSinceLooked);
      nextChanged.delete(id);
      return { ...prev, picks: { ...prev.picks, [id]: pick }, changedSinceLooked: nextChanged };
    });
  };

  const toggleGroup = (key: keyof VaultOpenGroups) => {
    updateUi((prev) => ({
      ...prev,
      openGroups: { ...prev.openGroups, [key]: !prev.openGroups[key] },
    }));
  };

  const applySelected = async () => {
    if (busy || totalToApply === 0) return;
    activeRead.current = null;
    setBusy("apply");
    setMessage(null);
    try {
      const expected: Record<string, VaultShownReadyHash> = {};
      for (const item of ready) {
        if (unchecked.has(item.id)) continue;
        expected[item.id] = { beforeHash: item.beforeHash ?? "", afterHash: item.afterHash ?? "" };
      }
      const r = await fetchJson(
        vaultApi(projectId, "/apply"),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ids: selectedReadyIds, expected, picks }),
        },
        VAULT_WRITE_TIMEOUT_MS,
      );
      if (r.status === 409) {
        const changedIds = Array.isArray(r.body?.changedIds) ? r.body.changedIds.map(String) : [];
        const changedLabels = Array.isArray(r.body?.changedItems)
          ? r.body.changedItems
              .map((it) => (it && typeof it === "object" && "label" in it ? String((it as { label: unknown }).label ?? "") : ""))
              .filter(Boolean)
          : [];
        const fallback = changedLabels.length
          ? `The page changed while you were looking (${changedLabels.join(", ")}). Nothing was applied — check the marked items and try again.`
          : "The page changed while you were looking, so nothing was applied. Check the marked items and try again.";
        const serverErr = typeof r.body?.error === "string" && r.body.error.trim() ? r.body.error : "";
        setMessage({
          kind: "err",
          text: r.body?.code === "vault_mismatch" ? (changedLabels.length ? fallback : (serverErr || fallback)) : (serverErr || fallback),
        });
        await load("afterMutation", changedIds);
        return;
      }
      if (r.status >= 400) {
        setShowMsgDetails(false);
        setMessage({
          kind: "err",
          text: String(r.body?.error ?? "Could not apply changes."),
          details: typeof r.body?.details === "string" && r.body.details ? r.body.details : null,
        });
        return;
      }
      updateUi((prev) => ({
        ...prev,
        unchecked: new Set(),
        picks: {},
        changedSinceLooked: new Set(),
        lastShownReady: {},
        lastShownConflicts: {},
      }));
      const count = Number(r.body?.appliedCount ?? 0);
      const settledCount = Number(r.body?.settledCount ?? 0);
      const branch = typeof r.body?.branch === "string" ? r.body.branch : null;
      const okText = count > 0 && settledCount > 0
        ? `Saved ${count} change${count === 1 ? "" : "s"} for review and kept ${settledCount} game line${settledCount === 1 ? "" : "s"}. Not in the main game yet.`
        : count === 0 && settledCount > 0
          ? `Saved ${settledCount} choice${settledCount === 1 ? "" : "s"}. Kept what the game says now.`
          : `Saved ${count || totalToApply} change${(count || totalToApply) === 1 ? "" : "s"} for review. Not in the main game yet.`;
      setMessage({
        kind: "ok",
        text: okText,
        branch,
      });
      onAfterMutate?.();
      await load("afterMutation");
    } catch (e) {
      setMessage({ kind: "err", text: errorMessage(e, "Could not apply changes.") });
    } finally {
      setBusy(null);
    }
  };

  const undoLast = async () => {
    if (busy) return;
    activeRead.current = null;
    setBusy("undo");
    setMessage(null);
    try {
      const r = await fetchJson(
        vaultApi(projectId, "/undo"),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: "{}",
        },
        VAULT_WRITE_TIMEOUT_MS,
      );
      if (r.status >= 400) {
        setMessage({ kind: "err", text: String(r.body?.error ?? "Could not undo the last apply.") });
        return;
      }
      const count = Number(r.body?.undoneCount ?? 0);
      const branch = typeof r.body?.branch === "string" ? r.body.branch : null;
      setMessage({
        kind: "ok",
        text: count > 0 ? `Undid ${count} change${count === 1 ? "" : "s"}.` : "Undid the last vault apply.",
        branch,
      });
      onAfterMutate?.();
      await load("afterMutation");
    } catch (e) {
      setMessage({ kind: "err", text: errorMessage(e, "Could not undo the last apply.") });
    } finally {
      setBusy(null);
    }
  };

  const dismissStaleMark = async (m: VaultStaleMark) => {
    const sb = m.sourceBranch ?? status?.sourceReviewBranch ?? "";
    if (!sb || dismissingKey || busy) return;
    activeRead.current = null;
    const rowKey = `${sb}:${m.key}`;
    setDismissingKey(rowKey);
    try {
      const r = await fetchJson(
        `/api/storybook/${encodeURIComponent(projectId)}/marks/dismiss-stale`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(m.contentHash ? { sourceBranch: sb, key: m.key, contentHash: m.contentHash } : { sourceBranch: sb, key: m.key }),
        },
        VAULT_WRITE_TIMEOUT_MS,
      );
      if (r.status >= 400) {
        setShowMsgDetails(false);
        setMessage({ kind: "err", text: String(r.body?.error ?? "Could not dismiss that mark.") });
        return;
      }
      await load("afterMutation");
    } catch (e) {
      setShowMsgDetails(false);
      setMessage({ kind: "err", text: errorMessage(e, "Could not dismiss that mark.") });
    } finally {
      setDismissingKey(null);
    }
  };

  const subtitle = (() => {
    if (loading && !status) return "Checking your vault…";
    if (!status) return "";
    if (!status.reachable && status.cached) {
      const t = formatTime(status.lastReachableAt);
      return t ? `Saved copy from ${t} — vault host unreachable.` : "Saved copy — vault host unreachable.";
    }
    if (!status.reachable) return "Could not reach your vault right now.";
    const t = formatTime(status.lastReadAt);
    const readPart = t ? `Last read ${t}` : "Vault up to date";
    return status.compareSummary ? `${readPart} · Comparing with: ${status.compareSummary}` : readPart;
  })();
  const subtitleTitle = status?.gameRef ? `Comparing with ${status.gameRef}` : undefined;

  const reviewBranch = status?.lastApply?.branch ?? status?.branch ?? null;
  const showUndo = Boolean(status?.lastApply?.canUndo);
  const undoBlockedReason =
    status?.lastApply && !status.lastApply.undoneAt && !status.lastApply.canUndo
      ? (status.lastApply.undoUnavailableReason ?? null)
      : null;
  const unreachable = status?.reachable === false;
  const hostLabel = status?.host || "vault host";

  const applyButtonLabel = (() => {
    if (busy === "apply") return "Applying…";
    if (selectedReadyIds.length + pickedApplyCount === 0 && pickedKeepGameCount > 0) {
      return `Save ${pickedKeepGameCount} choice${pickedKeepGameCount === 1 ? "" : "s"}`;
    }
    if (ready.length > 1 || (ready.length > 0 && selectedReadyIds.length < ready.length)) {
      return `Apply ${totalToApply} of ${totalAvailable}`;
    }
    return `Apply ${totalToApply} change${totalToApply === 1 ? "" : "s"}`;
  })();

  return (
    <div ref={rootRef} className="sb-vault-root" data-testid="sb-vault-view">
      <div className="sb-vault-inner">
        <header className="sb-vault-head">
          <div className="sb-vault-title-wrap">
            <h1 className="sb-vault-title">{name}</h1>
            <p className="sb-vault-sub" data-testid="sb-vault-subtitle" title={subtitleTitle}>{subtitle}</p>
          </div>
          <div className="sb-vault-head-actions">
            <button
              type="button"
              className="sb-vault-btn-quiet"
              data-testid="sb-vault-refresh"
              disabled={busy !== null || dismissingKey !== null}
              onClick={() => void load("manual")}
            >
              {busy === "refresh" ? "Checking…" : "Refresh"}
            </button>
            <button
              type="button"
              className="sb-vault-btn-quiet"
              data-testid="sb-vault-browse"
              onClick={handleBrowse}
            >
              Checks &amp; browse
            </button>
            {onClose && (
              <button
                type="button"
                className="sb-vault-btn-quiet sb-vault-btn-icon"
                data-testid="sb-vault-close"
                aria-label="Close"
                title="Close (Esc)"
                onClick={onClose}
              >
                ×
              </button>
            )}
          </div>
        </header>

        {unreachable && (
          <div className="sb-vault-banner sb-vault-banner-warn" role="status" data-testid="sb-vault-unreachable">
            <div className="sb-vault-banner-text">
              <div>
                <strong>Can&apos;t reach {hostLabel}.</strong>{" "}
                {status?.cached && status.lastReachableAt
                  ? `Showing the last read from ${formatTime(status.lastReachableAt)}. `
                  : ""}
                Nothing can be applied until it reconnects.
              </div>
              {showErrorDetails && status?.error && (
                <div className="sb-vault-error-detail" data-testid="sb-vault-unreachable-detail-text">
                  {status.error}
                </div>
              )}
            </div>
            {status?.error && (
              <button
                type="button"
                className="sb-vault-link-btn"
                data-testid="sb-vault-unreachable-details"
                aria-expanded={showErrorDetails}
                onClick={() => setShowErrorDetails((v) => !v)}
              >
                {showErrorDetails ? "Hide details" : "Details"}
              </button>
            )}
          </div>
        )}

        {!unreachable && status?.warnings && status.warnings.length > 0 && (
          <div className="sb-vault-banner sb-vault-banner-warn" role="status" data-testid="sb-vault-warnings">
            <div className="sb-vault-banner-text">
              {status.warnings.map((w, idx) => (
                <div key={idx}>{w}</div>
              ))}
            </div>
          </div>
        )}

        {readError && (
          <div className="sb-vault-banner sb-vault-banner-warn" role="status" data-testid="sb-vault-read-error">
            {readError}
          </div>
        )}

        {message && (
          <div
            className={`sb-vault-banner ${message.kind === "ok" ? "sb-vault-banner-ok" : "sb-vault-banner-err"}`}
            role={message.kind === "err" ? "alert" : "status"}
            data-testid="sb-vault-message"
            title={message.branch ? `Review branch: ${message.branch}` : undefined}
          >
            <div className="sb-vault-banner-text">
              <div>{message.text}</div>
              {showMsgDetails && message.details && (
                <div className="sb-vault-error-detail" data-testid="sb-vault-message-detail-text">
                  {message.details}
                </div>
              )}
            </div>
            {message.kind === "err" && message.details && (
              <button
                type="button"
                className="sb-vault-link-btn"
                data-testid="sb-vault-message-details"
                aria-expanded={showMsgDetails}
                onClick={() => setShowMsgDetails((v) => !v)}
              >
                {showMsgDetails ? "Hide details" : "Details"}
              </button>
            )}
            {message.kind === "ok" && showUndo && (
              <button
                type="button"
                className="sb-vault-btn-quiet"
                data-testid="sb-vault-undo"
                disabled={busy !== null}
                onClick={() => void undoLast()}
              >
                {busy === "undo" ? "Undoing…" : "Undo"}
              </button>
            )}
          </div>
        )}

        {!message && showUndo && status?.lastApply && (
          <div
            className="sb-vault-banner"
            role="status"
            data-testid="sb-vault-last-apply"
            title={status.lastApply.branch ? `Review branch: ${status.lastApply.branch}` : undefined}
          >
            <span className="sb-vault-banner-text">
              Saved {status.lastApply.appliedCount} change{status.lastApply.appliedCount === 1 ? "" : "s"} for review. Not in the main game yet.
            </span>
            <button
              type="button"
              className="sb-vault-btn-quiet"
              data-testid="sb-vault-undo"
              disabled={busy !== null}
              onClick={() => void undoLast()}
            >
              {busy === "undo" ? "Undoing…" : "Undo"}
            </button>
          </div>
        )}

        {!message && undoBlockedReason && status?.lastApply && (
          <div
            className="sb-vault-banner"
            role="status"
            data-testid="sb-vault-undo-unavailable"
            title={status.lastApply.branch ? `Review branch: ${status.lastApply.branch}` : undefined}
          >
            <span className="sb-vault-banner-text">
              Saved {status.lastApply.appliedCount} change{status.lastApply.appliedCount === 1 ? "" : "s"} for review. {undoBlockedReason}
            </span>
          </div>
        )}

        {loading && !status && (
          <div className="sb-vault-card">
            <div className="sb-vault-empty">
              <p className="sb-vault-empty-title">Checking your vault…</p>
            </div>
          </div>
        )}

        {status && status.seeded === false && (
          <div className="sb-vault-card" data-testid="sb-vault-unseeded">
            <div className="sb-vault-empty">
              <p className="sb-vault-empty-title">No baseline export yet</p>
              <p className="sb-vault-empty-sub">Import the initial export once so Storybook knows what changed.</p>
              <button type="button" className="sb-vault-btn-quiet" onClick={handleBrowse}>Checks &amp; browse</button>
            </div>
          </div>
        )}

        {status && status.seeded !== false && !hasAnything && (status.reachable || status.cached) && (
          <div className="sb-vault-card" data-testid="sb-vault-empty">
            <div className="sb-vault-empty">
              <p className="sb-vault-empty-title">No changes yet</p>
              <p className="sb-vault-empty-sub">
                Edit a page in Obsidian, then refresh here to review and apply it.
              </p>
            </div>
          </div>
        )}

        {ready.length > 0 && (
          <section className="sb-vault-card" data-testid="sb-vault-group-ready">
            <div className={`sb-vault-group-head-row${openGroups.ready ? "" : " sb-vault-group-closed"}`}>
              <button
                type="button"
                className="sb-vault-group-head"
                data-testid="sb-vault-toggle-ready"
                aria-expanded={openGroups.ready}
                onClick={() => toggleGroup("ready")}
              >
                <span>Ready to apply</span>
                {ready.length > 1 && (
                  <span className="sb-vault-group-meta">{selectedReadyIds.length} of {ready.length} selected</span>
                )}
              </button>
              {ready.length > 1 && (
                <div className="sb-vault-group-actions">
                  <button
                    type="button"
                    className="sb-vault-link-btn"
                    data-testid="sb-vault-select-all"
                    disabled={unreachable || selectedReadyIds.length === ready.length}
                    onClick={selectAllReady}
                  >
                    Select all
                  </button>
                  <button
                    type="button"
                    className="sb-vault-link-btn"
                    data-testid="sb-vault-select-none"
                    disabled={unreachable || selectedReadyIds.length === 0}
                    onClick={selectNoneReady}
                  >
                    Select none
                  </button>
                </div>
              )}
            </div>
            {openGroups.ready && (
              <ul className="sb-vault-list">
                {ready.map((item) => {
                  const checked = !unchecked.has(item.id);
                  const changedMark = changedSinceLooked.has(item.id);
                  return (
                    <li
                      key={item.id}
                      className={`sb-vault-row${changedMark ? " sb-vault-row-changed" : ""}`}
                      data-testid={`sb-vault-ready-${item.id}`}
                    >
                      <label className="sb-vault-row-top">
                        <input
                          type="checkbox"
                          className="sb-vault-check"
                          checked={checked}
                          disabled={unreachable}
                          onChange={() => toggleReady(item.id)}
                        />
                        <span className="sb-vault-row-body">
                          <span className="sb-vault-row-label">
                            <span>{item.label}</span>
                            {!item.canonical && <span className="sb-vault-row-tag">overview page</span>}
                            {changedMark && (
                              <span
                                className="sb-vault-row-tag sb-vault-row-tag-warn"
                                data-testid={`sb-vault-changed-${item.id}`}
                              >
                                changed since you looked
                              </span>
                            )}
                          </span>
                          <VaultTextDiff
                            oldText={item.liveText || item.baseText}
                            newText={item.text}
                            testId={`sb-vault-diff-${item.id}`}
                          />
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}

        {conflicts.length > 0 && (
          <section className="sb-vault-card" data-testid="sb-vault-group-conflicts">
            <div className={`sb-vault-group-head-row${openGroups.conflicts ? "" : " sb-vault-group-closed"}`}>
              <button
                type="button"
                className="sb-vault-group-head"
                data-testid="sb-vault-toggle-conflicts"
                aria-expanded={openGroups.conflicts}
                onClick={() => toggleGroup("conflicts")}
              >
                <span>Needs a pick</span>
                <span className="sb-vault-group-meta">{conflicts.length}</span>
              </button>
            </div>
            {openGroups.conflicts && (
              <ul className="sb-vault-list">
                {conflicts.map((c) => {
                  const pick = picks[c.id];
                  const changedMark = changedSinceLooked.has(c.id);
                  if (c.kind === "duplicate") {
                    return (
                      <li
                        key={c.id}
                        className={`sb-vault-row${changedMark ? " sb-vault-row-changed" : ""}`}
                        data-testid={`sb-vault-conflict-${c.id}`}
                      >
                        <div className="sb-vault-row-label">
                          <span>{c.label}</span>
                          <span className="sb-vault-row-tag">edited on two pages</span>
                          {changedMark && (
                            <span
                              className="sb-vault-row-tag sb-vault-row-tag-warn"
                              data-testid={`sb-vault-conflict-changed-${c.id}`}
                            >
                              changed since you looked
                            </span>
                          )}
                        </div>
                        <div className="sb-vault-options">
                          {c.options.map((opt) => {
                            const selected = Boolean(pick && "source" in pick && pick.source === opt.source);
                            return (
                              <label key={opt.source} className={`sb-vault-option${selected ? " sb-vault-option-selected" : ""}`}>
                                <input
                                  type="radio"
                                  name={`pick-${c.id}`}
                                  checked={selected}
                                  disabled={unreachable}
                                  onChange={() =>
                                    setPick(c.id, {
                                      source: opt.source,
                                      hash: opt.hash ?? "",
                                      baseHash: c.baseHash ?? "",
                                      liveHash: c.liveHash ?? null,
                                    })
                                  }
                                />
                                <span className="sb-vault-option-body">
                                  <span className="sb-vault-option-head">{opt.relPath}</span>
                                  <span className="sb-vault-new">{opt.text}</span>
                                </span>
                              </label>
                            );
                          })}
                        </div>
                      </li>
                    );
                  }
                  const mineSelected = Boolean(pick && "action" in pick && pick.action === "keep-mine");
                  const gameSelected = Boolean(pick && "action" in pick && pick.action === "keep-game");
                  return (
                    <li
                      key={c.id}
                      className={`sb-vault-row${changedMark ? " sb-vault-row-changed" : ""}`}
                      data-testid={`sb-vault-conflict-${c.id}`}
                    >
                      <div className="sb-vault-row-label">
                        <span>{c.label}</span>
                        <span className="sb-vault-row-tag">Both changed</span>
                        {changedMark && (
                          <span
                            className="sb-vault-row-tag sb-vault-row-tag-warn"
                            data-testid={`sb-vault-conflict-changed-${c.id}`}
                          >
                            changed since you looked
                          </span>
                        )}
                      </div>
                      <div className="sb-vault-file">You and the game both changed this line. Pick which version to use.</div>
                      <div className="sb-vault-options">
                        <label className={`sb-vault-option${mineSelected ? " sb-vault-option-selected" : ""}`}>
                          <input
                            type="radio"
                            name={`pick-${c.id}`}
                            checked={mineSelected}
                            disabled={unreachable}
                            onChange={() =>
                              setPick(c.id, {
                                action: "keep-mine",
                                baseHash: c.baseHash ?? "",
                                liveHash: c.liveHash ?? "",
                                textHash: c.textHash ?? "",
                              })
                            }
                          />
                          <span className="sb-vault-option-body">
                            <span className="sb-vault-option-head">Use your note ({c.relPath})</span>
                            <span className="sb-vault-file">Replaces the game&apos;s line with your note.</span>
                            <span className="sb-vault-new">{c.text}</span>
                          </span>
                        </label>
                        <label className={`sb-vault-option${gameSelected ? " sb-vault-option-selected" : ""}`}>
                          <input
                            type="radio"
                            name={`pick-${c.id}`}
                            checked={gameSelected}
                            disabled={unreachable}
                            onChange={() =>
                              setPick(c.id, {
                                action: "keep-game",
                                baseHash: c.baseHash ?? "",
                                liveHash: c.liveHash ?? null,
                                textHash: c.textHash ?? "",
                              })
                            }
                          />
                          <span className="sb-vault-option-body">
                            <span className="sb-vault-option-head">Keep what the game says now</span>
                            <span className="sb-vault-file">Leaves the game as it is. Your note isn&apos;t applied.</span>
                            <span className="sb-vault-new">{c.liveText}</span>
                          </span>
                        </label>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}

        {staleMarks.length > 0 && (
          <section className="sb-vault-card" data-testid="sb-vault-group-stale-marks">
            <div className="sb-vault-group-head-row">
              <div className="sb-vault-group-head">
                <span>Older marks needing a look</span>
                <span className="sb-vault-group-meta">{staleMarks.length}</span>
              </div>
            </div>
            <ul className="sb-vault-list">
              {staleMarks.map((m) => {
                const reasonLabel = m.reason === "text-changed"
                  ? "line changed in the latest game"
                  : m.reason === "ambiguous"
                    ? "matches more than one line now"
                    : m.reason === "edit-needs-look"
                      ? "also changed in the latest game"
                      : "line no longer in the latest game";
                const statusLabel = m.status === "OWNER-OK"
                  ? "OK"
                  : m.status === "NEEDS-REWRITE"
                    ? "Redo"
                    : m.status === "APPLIED"
                      ? "Edit"
                      : m.status;
                const contractNotes = Object.entries(m.contracts ?? {}).map(([k, v]) => `${k}: ${v}`).join("; ");
                const rowKey = `${m.sourceBranch ?? "old"}:${m.key}`;
                return (
                  <li key={rowKey} className="sb-vault-row" data-testid="sb-vault-stale-mark-row">
                    <div className="sb-vault-row-label">
                      <span>{m.id || m.file}</span>
                      <span className="sb-vault-row-tag">{statusLabel}</span>
                      <span className="sb-vault-row-tag sb-vault-row-tag-warn">{reasonLabel}</span>
                      {m.sourceBranch && (
                        <button
                          type="button"
                          className="sb-vault-link-btn"
                          data-testid="sb-vault-stale-mark-dismiss"
                          disabled={busy !== null || dismissingKey !== null}
                          onClick={() => void dismissStaleMark(m)}
                        >
                          {dismissingKey === rowKey ? "Dismissing…" : "Dismiss"}
                        </button>
                      )}
                    </div>
                    {m.oldText && m.newText ? (
                      <VaultTextDiff oldText={m.oldText} newText={m.newText} />
                    ) : (
                      <>
                        {m.oldText && <div className="sb-vault-old">{m.oldText}</div>}
                        {m.newText && <div className="sb-vault-new">{m.newText}</div>}
                      </>
                    )}
                    {m.rewrite && <div className="sb-vault-file">Saved rewrite: {m.rewrite}</div>}
                    {(m.note || contractNotes) && (
                      <div className="sb-vault-file">Note: {[m.note, contractNotes].filter(Boolean).join(" · ")}</div>
                    )}
                    <div className="sb-vault-file" title={m.sourceBranch ? `From ${m.sourceBranch}` : undefined}>
                      {m.file}{m.line ? `:${m.line}` : ""}
                    </div>
                  </li>
                );
              })}
            </ul>
          </section>
        )}

        {seen.length > 0 && (
          <section className="sb-vault-card" data-testid="sb-vault-group-seen">
            <div className={`sb-vault-group-head-row${openGroups.seen ? "" : " sb-vault-group-closed"}`}>
              <button
                type="button"
                className="sb-vault-group-head"
                data-testid="sb-vault-toggle-seen"
                aria-expanded={openGroups.seen}
                onClick={() => toggleGroup("seen")}
              >
                <span>Seen, not applied yet</span>
                <span className="sb-vault-group-meta">{seen.length}</span>
              </button>
            </div>
            {openGroups.seen && (
              <ul className="sb-vault-list">
                {seen.map((s) => (
                  <li key={s.key} className="sb-vault-row" data-testid="sb-vault-seen-row">
                    <div className="sb-vault-row-label">
                      <span>{s.label}</span>
                    </div>
                    {s.edits && s.edits.length > 0 ? (
                      <div className="sb-vault-seen-edits">
                        {s.edits.map((ed) => (
                          <div key={ed.id} className="sb-vault-seen-edit">
                            <div className="sb-vault-option-head">{ed.label}</div>
                            <VaultTextDiff oldText={ed.before} newText={ed.after} />
                          </div>
                        ))}
                      </div>
                    ) : (
                      <>
                        {s.after && <div className="sb-vault-new">{s.after}</div>}
                        {!s.after && s.before && <div className="sb-vault-old">{s.before}</div>}
                      </>
                    )}
                    {s.detail && <div className="sb-vault-file">{s.detail}</div>}
                    <div className="sb-vault-file">{s.relPath}</div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>

      {(ready.length > 0 || conflicts.length > 0) && (
        <footer className="sb-vault-foot" data-testid="sb-vault-foot">
          <div className="sb-vault-foot-inner">
            <p
              className="sb-vault-foot-note"
              title={reviewBranch ? `Review branch: ${reviewBranch}` : undefined}
            >
              Goes to a review copy, not the main game yet
            </p>
            <div className="sb-vault-foot-actions">
              {unpickedConflictCount > 0 && (
                <span className="sb-vault-unpicked-note" data-testid="sb-vault-unpicked-note">
                  {unpickedConflictCount} still need{unpickedConflictCount === 1 ? "s" : ""} a pick
                </span>
              )}
              <button
                type="button"
                className="sb-vault-btn-primary"
                data-testid="sb-vault-apply"
                disabled={unreachable || busy !== null || totalToApply === 0}
                onClick={() => void applySelected()}
              >
                {applyButtonLabel}
              </button>
            </div>
          </div>
        </footer>
      )}
    </div>
  );
}
