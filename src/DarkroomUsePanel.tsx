import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { BoardAsset } from "./darkroomBoard.ts";
import {
  DarkroomApiError,
  EMPTY_TRASH_REFUSED_MSG,
  EMPTY_TRASH_UNKNOWN_MSG,
  emptyDarkroomTrash,
  fetchDarkroomTrash,
  fetchDarkroomUsage,
  formatTrashTimeEt,
  isConfirmedDarkroomRefusal,
  isRawSystemError,
  isTechnicalErrorMessage,
  MAX_TRASH_THUMB_BYTES,
  moveAssetToTrash,
  RESTORE_REFUSED_MSG,
  RESTORE_UNKNOWN_MSG,
  restoreTrashEntry,
  TRASH_REFUSED_MSG,
  TRASH_UNKNOWN_MSG,
  trashThumbUrl,
  type ApplyResult,
  type TrashEntry,
  type TrashListResult,
  type UsageMatch,
  type UsageResult,
} from "./darkroomClient.ts";
import { formatFileSize } from "./FilePreview";

const SUPPORTED_PICTURE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg"]);
const BLOCKED_SEGMENTS = new Set([".git", ".gitmodules", ".trash", ".registry"]);
export const DISALLOWED_PATH_MSG = "That path isn't allowed. Use a folder and file name, like assets/hero.png.";
export const TRASH_FAIL_MSG = TRASH_REFUSED_MSG;

export type ApplyJobState = {
  key: string;
  targetPath: string;
  status: "saving" | "done" | "error";
  result?: ApplyResult;
  error?: string;
  rawError?: string;
};

type FriendlyError = {
  message: string;
  raw?: string;
};

function toFriendlyError(err: unknown, fallback: string, forceFallbackForRaw = false): FriendlyError {
  if (err instanceof DarkroomApiError) {
    const raw = err.code && err.code !== err.message ? err.code : undefined;
    return { message: err.message || fallback, ...(raw ? { raw } : {}) };
  }
  if (err instanceof Error) {
    if (forceFallbackForRaw || isRawSystemError(err.message) || isTechnicalErrorMessage(err.message)) {
      return { message: fallback, ...(err.message && err.message !== fallback ? { raw: err.message } : {}) };
    }
    return { message: err.message || fallback };
  }
  return { message: fallback };
}

function pathExt(path: string): string {
  const slash = path.lastIndexOf("/");
  const base = slash >= 0 ? path.slice(slash + 1) : path;
  const dot = base.lastIndexOf(".");
  return dot >= 0 ? base.slice(dot).toLowerCase() : "";
}

function fileBaseName(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(slash + 1) : path;
}

function parentFolder(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash >= 0 ? path.slice(0, slash) : "";
}

/** Keeps the start and filename visible by shortening long middle folder segments. */
export function middleTruncatePath(file: string, maxLen = 38): string {
  if (file.length <= maxLen) return file;
  const slash = file.lastIndexOf("/");
  const base = slash >= 0 ? file.slice(slash + 1) : file;
  const dir = slash >= 0 ? file.slice(0, slash) : "";
  if (!dir) {
    const keepHead = Math.max(8, Math.floor((maxLen - 1) * 0.45));
    const keepTail = Math.max(8, maxLen - 1 - keepHead);
    return `${base.slice(0, keepHead)}…${base.slice(-keepTail)}`;
  }
  const budgetForDir = maxLen - base.length - 2; // "…/" + base
  if (budgetForDir <= 3) return `…/${base}`;
  return `${dir.slice(0, budgetForDir)}…/${base}`;
}

function sourcePlainLabel(source: string): string {
  if (source === "project") return "Game file";
  if (source === "generated") return "Generated take";
  if (source === "scratch") return "Scratch";
  if (source === "repo-scratch") return "Repo scratch";
  return "Saved file";
}

function matchKindPlainLabel(matchKind: string): string {
  if (matchKind === "godot-uid") return "UID";
  if (matchKind === "godot-res") return "Res path";
  if (matchKind === "godot-import") return "Import";
  if (matchKind === "relative-path" || matchKind === "rel-path") return "Path";
  if (matchKind === "basename" || matchKind === "filename") return "Name";
  return "Ref";
}

function incompleteReasonPlain(reason: string): string {
  if (reason === "truncated" || reason === "max-matches") return "match limit reached";
  if (reason === "timeout") return "timed out";
  if (reason === "aborted") return "stopped early";
  if (reason === "asset-changed") return "picture changed during check";
  if (reason === "unsafe-match-file") return "a file could not be checked safely";
  if (reason.startsWith("skipped")) return "some folders were skipped";
  return "scan ended early";
}

function validateApplyTarget(raw: string, sourceExt: string): string | null {
  const value = raw.trim();
  if (!value) return "Enter a target file path in the game folder.";
  if (value.includes("\\") || value.startsWith("/") || value.endsWith("/")) {
    return DISALLOWED_PATH_MSG;
  }
  const segments = value.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return DISALLOWED_PATH_MSG;
    if (BLOCKED_SEGMENTS.has(seg.toLowerCase())) return DISALLOWED_PATH_MSG;
    if (/[. ]$/.test(seg) || /:/u.test(seg)) return DISALLOWED_PATH_MSG;
  }
  const ext = pathExt(value);
  if (!SUPPORTED_PICTURE_EXTS.has(ext)) {
    return "Use a picture file ending such as .png, .jpg, .webp, .gif, or .svg.";
  }
  const normalizedSource = sourceExt === ".jpeg" ? ".jpg" : sourceExt;
  const normalizedTarget = ext === ".jpeg" ? ".jpg" : ext;
  if (SUPPORTED_PICTURE_EXTS.has(normalizedSource) && normalizedTarget !== normalizedSource) {
    return `Keep the same file type (${sourceExt}) as this picture.`;
  }
  return null;
}

function isUsageIncomplete(usage: UsageResult | null): boolean {
  return Boolean(usage && (usage.incomplete || usage.truncated || usage.state === "incomplete"));
}

function focusableElements(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(
    'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
  )].filter((el) => el.offsetParent !== null || el === document.activeElement);
}

/** Manages initial focus, Tab trap, Escape handling, and focus restoration for a modal dialog. */
function useDialogFocus(
  open: boolean,
  dialogRef: RefObject<HTMLElement | null>,
  onClose: () => void,
  initialFocusRef?: RefObject<HTMLElement | null>,
) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const raf = window.requestAnimationFrame(() => {
      const target = initialFocusRef?.current && !initialFocusRef.current.hasAttribute("disabled")
        ? initialFocusRef.current
        : dialogRef.current
          ? focusableElements(dialogRef.current)[0] ?? dialogRef.current
          : null;
      target?.focus();
    });

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (e.key !== "Tab" || !dialogRef.current) return;
      const items = focusableElements(dialogRef.current);
      if (!items.length) {
        e.preventDefault();
        dialogRef.current.focus();
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      const active = document.activeElement;
      if (e.shiftKey) {
        if (active === first || !dialogRef.current.contains(active)) {
          e.preventDefault();
          last.focus();
        }
      } else if (active === last || !dialogRef.current.contains(active)) {
        e.preventDefault();
        first.focus();
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.cancelAnimationFrame(raf);
      window.removeEventListener("keydown", onKeyDown, true);
      prev?.focus?.();
    };
  }, [open, dialogRef, initialFocusRef]);
}

function ErrorWithDetails({ error, testId }: { error: FriendlyError; testId?: string }) {
  return (
    <div className="dr-use-error" role="alert" data-testid={testId}>
      <p>{error.message}</p>
      {error.raw && (
        <details className="dr-use-details">
          <summary>Details</summary>
          <pre className="dr-use-details-raw">{error.raw}</pre>
        </details>
      )}
    </div>
  );
}

const RUNTIME_NAME_NOTE = "Names built while the game runs can't be found by this search.";

function TrashThumb({ cwd, entry }: { cwd: string; entry: TrashEntry }) {
  const [broken, setBroken] = useState(false);
  const isImage = SUPPORTED_PICTURE_EXTS.has(pathExt(entry.originalRelPath));
  const tooLarge = entry.bytes > MAX_TRASH_THUMB_BYTES;
  if (!isImage || tooLarge || broken) {
    return (
      <span className="dr-trash-thumb dr-trash-thumb-fallback" aria-hidden="true" data-testid="dr-trash-thumb-fallback">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <circle cx="8.5" cy="9.5" r="1.5" />
          <path d="M21 16l-5-5-6 6-3-3-4 4" />
        </svg>
      </span>
    );
  }
  return (
    <img
      className="dr-trash-thumb"
      src={trashThumbUrl(cwd, entry.source, entry.id)}
      alt=""
      width={40}
      height={40}
      loading="lazy"
      decoding="async"
      data-testid="dr-trash-thumb"
      onError={() => setBroken(true)}
    />
  );
}

function UsageMatchList({ items, label, max = 6 }: {
  items: readonly UsageMatch[];
  label: string;
  max?: number;
}) {
  const [showDetails, setShowDetails] = useState(false);
  if (!items.length) return null;
  const shown = items.slice(0, max);
  const extra = items.length - shown.length;
  const hasAnyDetails = shown.some((entry) => Boolean(entry.matchKind || entry.preview || entry.redacted || entry.binary));
  return (
    <div className="dr-use-list-wrap">
      <div className="dr-use-list-head">
        <span className="dr-use-list-label">{label}</span>
        {hasAnyDetails && (
          <button
            type="button"
            className="dr-use-link-btn"
            aria-expanded={showDetails}
            data-testid="dr-usage-details-toggle"
            onClick={() => setShowDetails((v) => !v)}
          >
            {showDetails ? "Hide details" : "Show details"}
          </button>
        )}
      </div>
      <ul className="dr-use-list">
        {shown.map((entry, idx) => {
          const fullTitle = `${entry.file}:${entry.line}`;
          const displayPath = middleTruncatePath(entry.file);
          return (
            <li key={`${entry.file}:${entry.line}:${idx}`}>
              <div className="dr-use-file">
                <span className="dr-use-path" title={fullTitle}>
                  <span className="dr-use-path-text">{displayPath}</span>
                  <span className="dr-use-line">:{entry.line}</span>
                </span>
                {showDetails && (
                  <span className="dr-use-kind" data-testid="dr-usage-kind">{matchKindPlainLabel(entry.matchKind)}</span>
                )}
              </div>
              {showDetails && (
                entry.redacted
                  ? <div className="dr-use-snippet dr-use-muted">Hidden (sensitive file)</div>
                  : entry.binary
                    ? <div className="dr-use-snippet dr-use-muted">Binary file</div>
                    : entry.preview
                      ? <div className="dr-use-snippet" data-testid="dr-usage-snippet">{entry.preview}</div>
                      : null
              )}
            </li>
          );
        })}
      </ul>
      {extra > 0 && <p className="dr-use-more">And {extra} more {extra === 1 ? "place" : "places"}.</p>}
    </div>
  );
}

/** Dialog to apply the open picture onto a new git side branch without touching the game checkout. */
function PutInGameDialog({
  open,
  asset,
  defaultTargetPath,
  folders,
  existingPaths,
  canSend,
  applyJob,
  onStartApply,
  onClearApplyResult,
  onClose,
}: {
  open: boolean;
  asset: BoardAsset;
  defaultTargetPath: string;
  folders: readonly string[];
  existingPaths: ReadonlySet<string>;
  canSend: boolean;
  applyJob: ApplyJobState | null;
  onStartApply: (targetPath: string) => void;
  onClearApplyResult: () => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const doneBtnRef = useRef<HTMLButtonElement>(null);
  const [targetPath, setTargetPath] = useState(defaultTargetPath);
  const [localError, setLocalError] = useState<FriendlyError | null>(null);

  const isSaving = applyJob?.status === "saving";
  const result = applyJob?.status === "done" ? applyJob.result ?? null : null;
  const displayError: FriendlyError | null = localError
    ?? (applyJob?.status === "error" && applyJob.error
      ? { message: applyJob.error, ...(applyJob.rawError ? { raw: applyJob.rawError } : {}) }
      : null);

  useEffect(() => {
    if (!open) return;
    setTargetPath(isSaving || result ? (applyJob?.targetPath ?? defaultTargetPath) : defaultTargetPath);
    setLocalError(null);
  }, [open, defaultTargetPath, isSaving, result, applyJob?.targetPath]);

  useEffect(() => {
    if (result && open) {
      window.requestAnimationFrame(() => doneBtnRef.current?.focus());
    }
  }, [result, open]);

  useDialogFocus(open, dialogRef, onClose, inputRef);

  if (!open) return null;

  const sourceExt = pathExt(asset.path);
  const trimmedTarget = targetPath.trim();
  const selectedFolder = parentFolder(trimmedTarget);
  const folderOptions = folders.includes(selectedFolder) || !selectedFolder
    ? folders
    : [selectedFolder, ...folders];
  const validationError = validateApplyTarget(targetPath, sourceExt);
  const replacesExisting = !validationError && existingPaths.has(trimmedTarget);

  const handleFolderPick = (folder: string) => {
    const name = fileBaseName(trimmedTarget) || fileBaseName(asset.path);
    setTargetPath(folder ? `${folder}/${name}` : name);
    setLocalError(null);
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSend || isSaving || result) return;
    const issue = validateApplyTarget(trimmedTarget, sourceExt);
    if (issue) {
      setLocalError({ message: issue });
      return;
    }
    setLocalError(null);
    onStartApply(trimmedTarget);
  };

  const dimLabel = (dim: { width: number; height: number } | null) => dim ? `${dim.width}×${dim.height}` : "unknown size";

  return (
    <div className="dr-use-backdrop" onMouseDown={(e) => {
      if (e.target === e.currentTarget) onClose();
    }}>
      <div
        ref={dialogRef}
        className="dr-use-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dr-apply-title"
        tabIndex={-1}
        data-testid="dr-apply-dialog"
      >
        <header className="dr-use-dialog-head">
          <h2 id="dr-apply-title">{result ? "Saved to a side branch" : "Put in game"}</h2>
          <button type="button" className="dr-use-close" aria-label="Close dialog" onClick={onClose}>×</button>
        </header>

        {!result ? (
          <form className="dr-use-dialog-body" onSubmit={handleSubmit}>
            <p className="dr-use-safety-note" role="note">
              This saves the picture on a new side branch. It does not touch the game itself.
            </p>
            <label className="dr-use-field">
              <span>Folder</span>
              <select
                aria-label="Target folder"
                value={selectedFolder}
                disabled={isSaving}
                onChange={(e) => handleFolderPick(e.target.value)}
              >
                <option value="">Game root folder</option>
                {folderOptions.map((folder) => (
                  <option key={folder} value={folder}>{folder}</option>
                ))}
              </select>
            </label>
            <label className="dr-use-field">
              <span>Target path</span>
              <input
                ref={inputRef}
                type="text"
                aria-label="Target path"
                value={targetPath}
                disabled={isSaving}
                placeholder="assets/hero.png"
                onChange={(e) => {
                  setTargetPath(e.target.value);
                  if (localError) setLocalError(null);
                }}
              />
            </label>
            {replacesExisting && (
              <p className="dr-use-warning" role="status" data-testid="dr-apply-replace-warn">
                This replaces the picture already there.
              </p>
            )}
            {isSaving && (
              <p className="dr-use-hint" role="status" data-testid="dr-apply-saving">
                Saving on a new side branch… You can close this dialog and the result will still appear.
              </p>
            )}
            {validationError && !displayError && (
              <p className="dr-use-hint" role="status" data-testid="dr-apply-hint">{validationError}</p>
            )}
            {displayError && <ErrorWithDetails error={displayError} />}
            <footer className="dr-use-dialog-foot">
              <button type="button" onClick={onClose}>{isSaving ? "Hide" : "Cancel"}</button>
              <button
                type="submit"
                className="dr-use-primary"
                disabled={!canSend || isSaving || Boolean(validationError)}
                data-testid="dr-apply-confirm"
              >
                {isSaving ? "Saving…" : "Save to branch"}
              </button>
            </footer>
          </form>
        ) : (
          <div className="dr-use-dialog-body" data-testid="dr-apply-result">
            <p className="dr-use-success">
              {result.alreadyApplied
                ? "That exact picture was already saved on this side branch."
                : "Saved on a new side branch. Your game files are untouched until you merge it."}
            </p>
            <dl className="dr-use-summary">
              <dt>Branch</dt>
              <dd className="dr-use-mono" data-testid="dr-apply-branch">{result.branch}</dd>
              <dt>Based on</dt>
              <dd>{result.baseBranch}</dd>
              <dt>Target</dt>
              <dd className="dr-use-mono">{result.targetPath}</dd>
              <dt>Change</dt>
              <dd>
                {result.summary.action === "replaced" ? "Replaced existing picture" : "Added new picture"}
                {" · "}
                {result.summary.action === "replaced"
                  ? `${dimLabel(result.summary.oldDimensions)} (${formatFileSize(result.summary.oldBytes ?? 0)}) → ${dimLabel(result.summary.newDimensions)} (${formatFileSize(result.summary.newBytes)})`
                  : `${dimLabel(result.summary.newDimensions)} (${formatFileSize(result.summary.newBytes)})`}
              </dd>
              {result.summary.preservedImport && (
                <>
                  <dt>Import file</dt>
                  <dd>Existing .import file kept intact.</dd>
                </>
              )}
            </dl>
            {result.manifestWarning && (
              <p className="dr-use-warning" role="alert">{result.manifestWarning}</p>
            )}
            <footer className="dr-use-dialog-foot">
              <button
                ref={doneBtnRef}
                type="button"
                className="dr-use-primary"
                onClick={() => {
                  onClearApplyResult();
                  onClose();
                }}
              >
                Done
              </button>
            </footer>
          </div>
        )}
      </div>
    </div>
  );
}

/** Confirmation dialog shown before moving a picture that is used (or could not be fully checked) to trash. */
function TrashConfirmDialog({
  open,
  assetName,
  usage,
  usageLoading,
  usageError,
  busy,
  error,
  checkedMessage,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  assetName: string;
  usage: UsageResult | null;
  usageLoading: boolean;
  usageError: string;
  busy: boolean;
  error: FriendlyError | null;
  checkedMessage?: string;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const keepBtnRef = useRef<HTMLButtonElement>(null);

  useDialogFocus(open, dialogRef, () => {
    if (!busy) onCancel();
  }, keepBtnRef);

  if (!open) return null;

  const usedCount = usage?.usedBy.length ?? 0;
  const maybeCount = usage?.possibleUses.length ?? 0;
  const incomplete = isUsageIncomplete(usage);

  let headline = `Move ${assetName} to trash?`;
  let body = "It will be kept in Trash so you can restore it later. Moving it does not free disk space yet.";
  if (usedCount > 0) {
    headline = `This picture is used in ${usedCount} ${usedCount === 1 ? "place" : "places"}`;
    body = "Moving it to trash may break screens or objects that point to it. You can restore it from Trash if needed.";
  } else if (maybeCount > 0) {
    headline = `This picture might be used in ${maybeCount} ${maybeCount === 1 ? "place" : "places"}`;
    body = "The check found nearby matches. Review them before moving it to trash.";
  } else if (usageLoading) {
    headline = "Still checking where this picture is used";
    body = "Wait a moment for the check to finish, or move it to trash anyway.";
  } else if (incomplete || usageError) {
    headline = "Could not finish checking where this picture is used";
    body = "Moving it to trash now could miss a place that uses it. You can still restore it from Trash later.";
  }

  return (
    <div className="dr-use-backdrop" onMouseDown={(e) => {
      if (e.target === e.currentTarget && !busy) onCancel();
    }}>
      <div
        ref={dialogRef}
        className="dr-use-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dr-trash-warn-title"
        tabIndex={-1}
        data-testid="dr-trash-warn-dialog"
      >
        <header className="dr-use-dialog-head">
          <h2 id="dr-trash-warn-title">{headline}</h2>
          <button type="button" className="dr-use-close" aria-label="Close warning" disabled={busy} onClick={onCancel}>×</button>
        </header>
        <div className="dr-use-dialog-body">
          <p className="dr-use-warning-text">{body}</p>
          {usage && usage.usedBy.length > 0 && <UsageMatchList items={usage.usedBy} label="Used in" max={6} />}
          {usage && usage.possibleUses.length > 0 && <UsageMatchList items={usage.possibleUses} label="Possible matches" max={4} />}
          {usage && (usage.usedBy.length > 0 || usage.possibleUses.length > 0 || incomplete) && (
            <p className="dr-use-note dr-use-runtime-note" data-testid="dr-usage-runtime-note">{RUNTIME_NAME_NOTE}</p>
          )}
          {error && <ErrorWithDetails error={error} testId="dr-trash-warn-error" />}
          {!error && checkedMessage && (
            <p className="dr-use-checked" role="status" data-testid="dr-trash-warn-checked">{checkedMessage}</p>
          )}
          <footer className="dr-use-dialog-foot">
            <button ref={keepBtnRef} type="button" disabled={busy} onClick={onCancel}>Keep picture</button>
            <button
              type="button"
              className="dr-use-danger"
              disabled={busy}
              data-testid="dr-trash-warn-confirm"
              onClick={onConfirm}
            >
              {busy ? "Moving…" : checkedMessage ? "Try again" : "Move to trash anyway"}
            </button>
          </footer>
        </div>
      </div>
    </div>
  );
}

export type TrashListStatus = "idle" | "loading" | "loaded" | "error" | "unavailable";

/** Modal drawer for viewing, restoring, and permanently emptying Darkroom Trash entries. */
export function DarkroomTrashDrawer({
  open,
  cwd,
  canSend,
  onClose,
  onChanged,
  onCountChange,
  onEmptied,
  onListLoaded,
  onFetchStart,
  onUnknownRefresh,
}: {
  open: boolean;
  cwd: string;
  canSend: boolean;
  onClose: () => void;
  onChanged: (message: string, restored?: { source: string; path: string }, opts?: { skipBanner?: boolean }) => void;
  onCountChange?: (count: number) => void;
  onEmptied?: (emptied: Array<{ source: string; id: string }>) => void;
  onListLoaded?: (result: TrashListResult, reqCwd: string, reqId?: number) => void;
  onFetchStart?: () => number;
  onUnknownRefresh?: () => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const cancelEmptyRef = useRef<HTMLButtonElement>(null);
  const busyRef = useRef(false);
  const reqSeqRef = useRef(0);
  const currentCwdRef = useRef(cwd);
  const loadAbortRef = useRef<AbortController | null>(null);
  currentCwdRef.current = cwd;

  const [data, setData] = useState<TrashListResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<FriendlyError | null>(null);
  const [notice, setNotice] = useState("");
  const [checkedStatus, setCheckedStatus] = useState<{ message: string; actionLabel?: string; onAction?: () => void } | null>(null);
  const [skippedRowKeys, setSkippedRowKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [busyKey, setBusyKey] = useState("");
  const [confirmSnapshot, setConfirmSnapshot] = useState<{ items: TrashEntry[]; totalBytes: number } | null>(null);

  const load = useCallback(async (
    externalSignal?: AbortSignal,
    opts?: { preserveError?: boolean; returnResult?: boolean },
  ): Promise<TrashListResult | null> => {
    loadAbortRef.current?.abort();
    const ac = new AbortController();
    loadAbortRef.current = ac;
    const onExternalAbort = () => ac.abort();
    if (externalSignal) {
      if (externalSignal.aborted) ac.abort();
      else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
    const reqId = ++reqSeqRef.current;
    const globalSeq = onFetchStart?.();
    const reqCwd = cwd;
    setLoading(true);
    if (!opts?.preserveError) setError(null);
    try {
      const result = await fetchDarkroomTrash(reqCwd, ac.signal);
      if (ac.signal.aborted || reqSeqRef.current !== reqId || currentCwdRef.current !== reqCwd) return null;
      setData(result);
      onCountChange?.(result.count);
      onListLoaded?.(result, reqCwd, globalSeq);
      return opts?.returnResult ? result : null;
    } catch (err) {
      if (ac.signal.aborted || reqSeqRef.current !== reqId || currentCwdRef.current !== reqCwd) return null;
      if (!opts?.preserveError) {
        setError(toFriendlyError(err, "Could not load Trash. Try again.", true));
      }
      return null;
    } finally {
      if (externalSignal) externalSignal.removeEventListener("abort", onExternalAbort);
      if (!ac.signal.aborted && reqSeqRef.current === reqId && currentCwdRef.current === reqCwd) {
        setLoading(false);
      }
    }
  }, [cwd, onCountChange, onListLoaded, onFetchStart]);

  // Reset immediately when project switches so old project data never leaks or accepts late replies.
  useEffect(() => {
    reqSeqRef.current += 1;
    loadAbortRef.current?.abort();
    setData(null);
    setError(null);
    setNotice("");
    setCheckedStatus(null);
    setSkippedRowKeys(new Set());
    setConfirmSnapshot(null);
    setBusyKey("");
    busyRef.current = false;
  }, [cwd]);

  useEffect(() => {
    if (!open) {
      reqSeqRef.current += 1;
      loadAbortRef.current?.abort();
      setConfirmSnapshot(null);
      setNotice("");
      setCheckedStatus(null);
      setSkippedRowKeys(new Set());
      setError(null);
      setBusyKey("");
      busyRef.current = false;
      return;
    }
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
  }, [open, load]);

  useEffect(() => {
    if (confirmSnapshot) {
      window.requestAnimationFrame(() => cancelEmptyRef.current?.focus());
    }
  }, [confirmSnapshot]);

  useDialogFocus(open, dialogRef, () => {
    if (busyRef.current) return;
    if (confirmSnapshot) {
      setConfirmSnapshot(null);
      return;
    }
    onClose();
  }, closeRef);

  if (!open) return null;

  const items = data?.items ?? [];
  const totalBytes = data?.totalBytes ?? 0;

  const handleRestore = async (entry: TrashEntry) => {
    if (!canSend || busyRef.current) return;
    const reqCwd = cwd;
    busyRef.current = true;
    setBusyKey(`restore:${entry.source}:${entry.id}`);
    setError(null);
    setNotice("");
    setCheckedStatus(null);
    setSkippedRowKeys(new Set());
    try {
      await restoreTrashEntry(reqCwd, entry.source, entry.id);
      if (currentCwdRef.current !== reqCwd) return;
      const name = fileBaseName(entry.originalRelPath);
      const msg = `Restored ${name}.`;
      setData((cur) => {
        if (!cur) return cur;
        const kept = cur.items.filter((item) => !(item.source === entry.source && item.id === entry.id));
        if (kept.length === cur.items.length) return cur;
        const keptBytes = kept.reduce((sum, item) => sum + item.bytes, 0);
        return { ...cur, items: kept, count: kept.length, totalBytes: keptBytes };
      });
      setNotice(msg);
      onChanged(msg, { source: entry.source, path: entry.originalRelPath });
      await load();
    } catch (err) {
      if (currentCwdRef.current !== reqCwd) return;
      const unconfirmed = !isConfirmedDarkroomRefusal(err);
      setError(toFriendlyError(err, unconfirmed ? RESTORE_UNKNOWN_MSG : RESTORE_REFUSED_MSG, true));
      if (unconfirmed) {
        onUnknownRefresh?.();
        const refreshed = await load(undefined, { preserveError: true, returnResult: true });
        if (currentCwdRef.current !== reqCwd || !refreshed) return;
        setError(null);
        const stillThere = refreshed.items.some((item) => item.source === entry.source && item.id === entry.id);
        if (stillThere) {
          setCheckedStatus({
            message: "Checked: still in Trash.",
            actionLabel: "Try again",
            onAction: () => void handleRestore(entry),
          });
        } else {
          const msg = "Checked: no longer in Trash.";
          setCheckedStatus({ message: msg });
          onChanged(msg, { source: entry.source, path: entry.originalRelPath }, { skipBanner: true });
        }
      }
    } finally {
      if (currentCwdRef.current === reqCwd) {
        busyRef.current = false;
        setBusyKey("");
      }
    }
  };

  const handleOpenEmptyConfirm = (overrideItems?: TrashEntry[]) => {
    const sourceItems = overrideItems ?? items;
    if (!canSend || busyRef.current || !sourceItems.length) return;
    const snapBytes = sourceItems.reduce((sum, item) => sum + item.bytes, 0);
    setError(null);
    setNotice("");
    setCheckedStatus(null);
    setConfirmSnapshot({ items: [...sourceItems], totalBytes: snapBytes });
  };

  const handleEmptyConfirmed = async () => {
    if (!canSend || busyRef.current || !confirmSnapshot) return;
    const reqCwd = cwd;
    busyRef.current = true;
    setBusyKey("empty");
    setError(null);
    setNotice("");
    setCheckedStatus(null);
    setSkippedRowKeys(new Set());
    const snapItems = confirmSnapshot.items;
    const ids = snapItems.map((item) => item.id);
    try {
      const result = await emptyDarkroomTrash(reqCwd, ids);
      if (currentCwdRef.current !== reqCwd) return;
      setConfirmSnapshot(null);
      const skippedEntries = result.unreadable ?? [];
      const skippedKeys = new Set(skippedEntries.map((u) => `${u.source}:${u.id}`));
      const skippedIds = new Set(skippedEntries.map((u) => u.id));
      const refreshed = await load(undefined, { returnResult: true });
      if (currentCwdRef.current !== reqCwd) return;
      let emptied: Array<{ source: string; id: string }>;
      if (refreshed) {
        const stillThereKeys = new Set(refreshed.items.map((item) => `${item.source}:${item.id}`));
        emptied = snapItems
          .filter((item) => !stillThereKeys.has(`${item.source}:${item.id}`) && !skippedKeys.has(`${item.source}:${item.id}`))
          .map((item) => ({ source: item.source, id: item.id }));
      } else if (result.reclaimedCount === 0) {
        emptied = [];
      } else {
        const unskippedKeys = new Set(
          snapItems
            .filter((item) => !skippedKeys.has(`${item.source}:${item.id}`) && !skippedIds.has(item.id))
            .map((item) => `${item.source}:${item.id}`),
        );
        emptied = snapItems
          .filter((item) => unskippedKeys.has(`${item.source}:${item.id}`))
          .map((item) => ({ source: item.source, id: item.id }));
        setData((cur) => {
          if (!cur) return cur;
          const kept = cur.items.filter((item) => !unskippedKeys.has(`${item.source}:${item.id}`));
          const keptBytes = kept.reduce((sum, item) => sum + item.bytes, 0);
          return { ...cur, items: kept, count: kept.length, totalBytes: keptBytes };
        });
      }
      if (skippedEntries.length) {
        setSkippedRowKeys(skippedKeys);
      }
      const noun = result.reclaimedCount === 1 ? "item" : "items";
      const unreadableNote = skippedEntries.length
        ? ` ${skippedEntries.length} unreadable ${skippedEntries.length === 1 ? "entry was" : "entries were"} skipped.`
        : "";
      const msg = `Freed ${formatFileSize(result.reclaimedBytes)} by emptying ${result.reclaimedCount} ${noun}.${unreadableNote}`;
      setNotice(msg);
      if (emptied.length) onEmptied?.(emptied);
      onChanged(msg, undefined, skippedEntries.length ? { skipBanner: true } : undefined);
    } catch (err) {
      if (currentCwdRef.current !== reqCwd) return;
      setConfirmSnapshot(null);
      const unconfirmed = !isConfirmedDarkroomRefusal(err);
      setError(toFriendlyError(err, unconfirmed ? EMPTY_TRASH_UNKNOWN_MSG : EMPTY_TRASH_REFUSED_MSG, true));
      if (unconfirmed || (err instanceof DarkroomApiError && err.status === 404)) {
        if (unconfirmed) onUnknownRefresh?.();
        const refreshed = await load(undefined, { preserveError: true, returnResult: true });
        if (currentCwdRef.current !== reqCwd || !unconfirmed || !refreshed) return;
        setError(null);
        const stillThereKeys = new Set(refreshed.items.map((item) => `${item.source}:${item.id}`));
        const stillThere = snapItems.filter((item) => stillThereKeys.has(`${item.source}:${item.id}`));
        const gone = snapItems.filter((item) => !stillThereKeys.has(`${item.source}:${item.id}`));
        if (gone.length) {
          onEmptied?.(gone.map((item) => ({ source: item.source, id: item.id })));
        }
        if (stillThere.length === 0) {
          setCheckedStatus({ message: "Checked: Trash is empty." });
        } else if (stillThere.length === snapItems.length) {
          setCheckedStatus({
            message: `Checked: still in Trash (${stillThere.length}).`,
            actionLabel: "Try again",
            onAction: () => handleOpenEmptyConfirm(refreshed.items),
          });
        } else {
          setCheckedStatus({
            message: `Checked: ${gone.length} deleted, ${stillThere.length} still in Trash.`,
            actionLabel: "Try again",
            onAction: () => handleOpenEmptyConfirm(refreshed.items),
          });
        }
      }
    } finally {
      if (currentCwdRef.current === reqCwd) {
        busyRef.current = false;
        setBusyKey("");
      }
    }
  };

  return (
    <div className="dr-use-backdrop dr-trash-backdrop" onMouseDown={(e) => {
      if (e.target === e.currentTarget && !busyRef.current) onClose();
    }}>
      <div
        ref={dialogRef}
        className="dr-trash-drawer"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dr-trash-title"
        tabIndex={-1}
        data-testid="dr-trash-drawer"
      >
        <header className="dr-use-dialog-head">
          <div>
            <h2 id="dr-trash-title">Trash</h2>
            <p className="dr-trash-subtitle">
              {items.length} {items.length === 1 ? "item" : "items"} · {formatFileSize(totalBytes)} waiting in trash
            </p>
          </div>
          <div className="dr-use-head-actions">
            <button type="button" disabled={loading || Boolean(busyKey)} onClick={() => void load()}>Refresh</button>
            <button ref={closeRef} type="button" className="dr-use-close" aria-label="Close Trash" disabled={Boolean(busyKey)} onClick={onClose}>×</button>
          </div>
        </header>

        <div className="dr-trash-body">
          {notice && <p className="dr-use-success" role="status">{notice}</p>}
          {checkedStatus && (
            <div className="dr-use-checked" role="status" data-testid="dr-trash-drawer-checked">
              <span>{checkedStatus.message}</span>
              {checkedStatus.actionLabel && checkedStatus.onAction && (
                <button type="button" disabled={!canSend || Boolean(busyKey)} onClick={checkedStatus.onAction}>
                  {checkedStatus.actionLabel}
                </button>
              )}
            </div>
          )}
          {error && <ErrorWithDetails error={error} />}
          {data?.unreadable && data.unreadable.length > 0 && !notice.includes("skipped") && (
            <p className="dr-use-warning" role="status">
              {data.unreadable.length} unreadable {data.unreadable.length === 1 ? "entry" : "entries"} could not be listed and will be left alone.
            </p>
          )}
          {loading && !data && <p className="dr-use-muted">Loading Trash…</p>}
          {!loading && data && items.length === 0 && (
            <p className="dr-use-muted" data-testid="dr-trash-empty">Trash is empty.</p>
          )}
          {items.length > 0 && (
            <ul className="dr-trash-list">
              {items.map((entry) => {
                const name = fileBaseName(entry.originalRelPath);
                const folder = parentFolder(entry.originalRelPath);
                const restoring = busyKey === `restore:${entry.source}:${entry.id}`;
                const wasSkipped = skippedRowKeys.has(`${entry.source}:${entry.id}`);
                return (
                  <li key={`${entry.source}:${entry.id}`} className="dr-trash-item" data-testid="dr-trash-item">
                    <div className="dr-trash-item-main">
                      <TrashThumb cwd={cwd} entry={entry} />
                      <div className="dr-trash-item-info">
                        <strong>{name}</strong>
                        <span className="dr-trash-item-path" title={entry.originalRelPath}>{folder || "root folder"}</span>
                        <span className="dr-trash-item-meta">
                          {sourcePlainLabel(entry.source)} · {formatFileSize(entry.bytes)} · {formatTrashTimeEt(entry.deletedAt)}
                        </span>
                        {entry.liveExists && (
                          <span className="dr-trash-item-note" data-testid="dr-trash-item-live-exists">
                            A newer file is at this path.
                          </span>
                        )}
                        {wasSkipped && (
                          <span className="dr-trash-item-skipped" data-testid="dr-trash-item-skipped">
                            Couldn't read. Still here.
                          </span>
                        )}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={!canSend || Boolean(busyKey)}
                      onClick={() => void handleRestore(entry)}
                    >
                      {restoring ? "Restoring…" : "Restore"}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        <footer className="dr-trash-foot">
          {confirmSnapshot ? (
            <div className="dr-trash-confirm" data-testid="dr-empty-trash-confirm">
              <p>
                Delete <strong>{confirmSnapshot.items.length}</strong> {confirmSnapshot.items.length === 1 ? "item" : "items"}{" "}
                (<strong>{formatFileSize(confirmSnapshot.totalBytes)}</strong>) for good? This only removes the items shown when you pressed Empty trash and cannot be undone.
              </p>
              <div className="dr-trash-confirm-actions">
                <button
                  ref={cancelEmptyRef}
                  type="button"
                  disabled={busyKey === "empty"}
                  onClick={() => setConfirmSnapshot(null)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="dr-use-danger"
                  disabled={!canSend || busyKey === "empty"}
                  data-testid="dr-empty-trash-confirm-btn"
                  onClick={() => void handleEmptyConfirmed()}
                >
                  {busyKey === "empty" ? "Deleting…" : "Delete for good"}
                </button>
              </div>
            </div>
          ) : (
            <>
              <span className="dr-use-muted">Moving to trash keeps files safe until you empty it.</span>
              <button
                type="button"
                className="dr-use-danger"
                disabled={!canSend || !items.length || Boolean(busyKey) || loading}
                data-testid="dr-empty-trash-btn"
                onClick={() => handleOpenEmptyConfirm()}
              >
                Empty trash
              </button>
            </>
          )}
        </footer>
      </div>
    </div>
  );
}

/** Side panel (desktop) / compact non-blocking dock (phone) showing Usage, Put in game, and Trash controls. */
export function DarkroomUsePanel({
  cwd,
  asset,
  projectAssets,
  canSend,
  demo,
  trashCount,
  trashListStatus = "loaded",
  isTrashed,
  trashedEntry,
  applyJob,
  onStartApply,
  onClearApplyResult,
  onOpenTrash,
  onTrashListLoaded,
  onTrashFetchStart,
  onTrashMoved,
  onTrashRestored,
  onTrashUnknown,
  onDetailsOpenChange,
}: {
  cwd: string;
  asset: BoardAsset;
  projectAssets: readonly BoardAsset[];
  canSend: boolean;
  demo: boolean;
  trashCount: number | null;
  trashListStatus?: TrashListStatus;
  isTrashed: boolean;
  trashedEntry: TrashEntry | null;
  applyJob: ApplyJobState | null;
  onStartApply: (source: string, assetPath: string, targetPath: string) => void;
  onClearApplyResult: (key: string) => void;
  onOpenTrash: () => void;
  onTrashListLoaded?: (result: TrashListResult, reqCwd: string, reqId?: number) => void;
  onTrashFetchStart?: () => number;
  onTrashMoved: (entry: TrashEntry, asset: BoardAsset, message: string, opts?: { fromRefresh?: boolean }) => void;
  onTrashRestored: (source: string, path: string, message: string, opts?: { fromRefresh?: boolean }) => void;
  onTrashUnknown?: () => void;
  onDetailsOpenChange?: (open: boolean) => void;
}) {
  const source = asset.manifest?.source ?? "project";
  const assetName = fileBaseName(asset.path);
  const scanPath = source === "project"
    ? asset.path
    : asset.manifest?.promotedTo ?? "";
  const hasTrashRecord = Boolean(trashedEntry);
  const trashUnavailable = trashListStatus === "unavailable" || !canSend || demo;
  const isGhostPruned = isTrashed && !hasTrashRecord && !trashUnavailable && trashListStatus === "loaded";
  const isTrashChecking = isTrashed && !hasTrashRecord && !trashUnavailable && (trashListStatus === "loading" || trashListStatus === "idle");
  const isTrashLookupFailed = isTrashed && !hasTrashRecord && !trashUnavailable && trashListStatus === "error";
  const isTrashUnavailable = isTrashed && !hasTrashRecord && trashUnavailable;
  const canScan = Boolean(scanPath) && !isTrashed && !demo;
  const applyKey = `${cwd}\0${source}\0${asset.path}`;
  const currentApplyJob = applyJob?.key === applyKey ? applyJob : null;

  type CheckedTrashState =
    | { kind: "in-trash"; entry: TrashEntry; message: string }
    | { kind: "still-in-folder"; message: string }
    | { kind: "restore-still-in-trash"; entry: TrashEntry; message: string };

  const [usage, setUsage] = useState<UsageResult | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageError, setUsageError] = useState<FriendlyError | null>(null);
  const [usageAttempt, setUsageAttempt] = useState(0);

  const [detailsOpen, setDetailsOpen] = useState(false);
  const [applyOpenKey, setApplyOpenKey] = useState<string | null>(null);
  const [warnOpenKey, setWarnOpenKey] = useState<string | null>(null);
  const [trashingKeys, setTrashingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [restoringKeys, setRestoringKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [restoredMsgByKey, setRestoredMsgByKey] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [trashErrByKey, setTrashErrByKey] = useState<ReadonlyMap<string, { error: FriendlyError; origin: "panel" | "warn" }>>(() => new Map());
  const [checkedByKey, setCheckedByKey] = useState<ReadonlyMap<string, CheckedTrashState>>(() => new Map());
  const trashingKeysRef = useRef(new Set<string>());
  const restoringKeysRef = useRef(new Set<string>());
  const trashFetchSeqRef = useRef(0);
  const trashFetchControllersRef = useRef(new Set<AbortController>());
  const actionSeqByKeyRef = useRef(new Map<string, number>());
  const currentCwdRef = useRef(cwd);
  currentCwdRef.current = cwd;

  const applyOpen = applyOpenKey === applyKey;
  const warnOpen = warnOpenKey === applyKey;
  const trashing = trashingKeys.has(applyKey);
  const restoring = restoringKeys.has(applyKey);
  const restoredMsg = restoredMsgByKey.get(applyKey) ?? "";
  const trashErr = trashErrByKey.get(applyKey) ?? null;
  const checkedState = checkedByKey.get(applyKey) ?? null;

  const nextKeyActionSeq = useCallback((key: string) => {
    const next = (actionSeqByKeyRef.current.get(key) ?? 0) + 1;
    actionSeqByKeyRef.current.set(key, next);
    return next;
  }, []);

  const abortPanelTrashFetches = useCallback(() => {
    trashFetchSeqRef.current += 1;
    for (const ac of trashFetchControllersRef.current) ac.abort();
    trashFetchControllersRef.current.clear();
  }, []);

  const fetchGuardedTrash = useCallback(async (reqCwd: string): Promise<TrashListResult | null> => {
    const ac = new AbortController();
    trashFetchControllersRef.current.add(ac);
    const reqId = ++trashFetchSeqRef.current;
    const globalSeq = onTrashFetchStart?.();
    try {
      const result = await fetchDarkroomTrash(reqCwd, ac.signal);
      if (ac.signal.aborted || currentCwdRef.current !== reqCwd) return null;
      if (trashFetchSeqRef.current === reqId) {
        onTrashListLoaded?.(result, reqCwd, globalSeq);
      }
      return result;
    } catch (err) {
      if (ac.signal.aborted || currentCwdRef.current !== reqCwd) return null;
      throw err;
    } finally {
      trashFetchControllersRef.current.delete(ac);
    }
  }, [onTrashListLoaded, onTrashFetchStart]);

  const setKeyErr = useCallback((key: string, entry: { error: FriendlyError; origin: "panel" | "warn" } | null) => {
    setTrashErrByKey((current) => {
      if (!entry && !current.has(key)) return current;
      const next = new Map(current);
      if (entry) next.set(key, entry);
      else next.delete(key);
      return next;
    });
  }, []);

  const setKeyChecked = useCallback((key: string, entry: CheckedTrashState | null) => {
    setCheckedByKey((current) => {
      if (!entry && !current.has(key)) return current;
      const next = new Map(current);
      if (entry) next.set(key, entry);
      else next.delete(key);
      return next;
    });
  }, []);

  const setKeyRestored = useCallback((key: string, msg: string) => {
    setRestoredMsgByKey((current) => {
      if (!msg && !current.has(key)) return current;
      const next = new Map(current);
      if (msg) next.set(key, msg);
      else next.delete(key);
      return next;
    });
  }, []);

  const setPhoneDetailsOpen = useCallback((next: boolean) => {
    setDetailsOpen(next);
    onDetailsOpenChange?.(next);
  }, [onDetailsOpenChange]);

  useEffect(() => {
    abortPanelTrashFetches();
    actionSeqByKeyRef.current.clear();
    setTrashErrByKey(new Map());
    setCheckedByKey(new Map());
    setRestoredMsgByKey(new Map());
    setWarnOpenKey(null);
    setApplyOpenKey(null);
    trashingKeysRef.current.clear();
    restoringKeysRef.current.clear();
    setTrashingKeys(new Set());
    setRestoringKeys(new Set());
  }, [cwd, abortPanelTrashFetches]);

  useEffect(() => () => {
    abortPanelTrashFetches();
  }, [abortPanelTrashFetches]);

  useEffect(() => {
    setUsage(null);
    setUsageError(null);
    if (!canScan) {
      setUsageLoading(false);
      return;
    }
    const ac = new AbortController();
    setUsageLoading(true);
    fetchDarkroomUsage(cwd, scanPath, ac.signal)
      .then((res) => {
        if (ac.signal.aborted) return;
        setUsage(res);
      })
      .catch((err) => {
        if (ac.signal.aborted) return;
        setUsageError(toFriendlyError(err, "Could not check where this picture is used.", true));
      })
      .finally(() => {
        if (!ac.signal.aborted) setUsageLoading(false);
      });
    return () => ac.abort();
  }, [cwd, scanPath, canScan, usageAttempt]);

  // Reset transient dialogs when switching picture (keep per-picture banners/errors scoped so background results never bleed).
  useEffect(() => {
    const leavingKey = applyKey;
    setWarnOpenKey(null);
    setApplyOpenKey(null);
    setPhoneDetailsOpen(false);
    return () => {
      setKeyRestored(leavingKey, "");
    };
  }, [applyKey, setPhoneDetailsOpen, setKeyRestored]);

  const folders = useMemo(() => {
    const set = new Set<string>();
    for (const item of projectAssets) {
      const folder = parentFolder(item.path);
      if (folder) set.add(folder);
    }
    if (usage) {
      for (const hit of usage.usedBy) {
        const folder = parentFolder(hit.file);
        if (folder) set.add(folder);
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [projectAssets, usage]);

  const existingPaths = useMemo(() => {
    const set = new Set<string>();
    for (const item of projectAssets) {
      if (!item.manifest?.pruned) set.add(item.path);
    }
    return set;
  }, [projectAssets]);

  const defaultTargetPath = useMemo(() => {
    if (asset.manifest?.promotedTo) return asset.manifest.promotedTo;
    if (source === "project") return asset.path;
    const base = fileBaseName(asset.path);
    const firstFolder = folders[0];
    return firstFolder ? `${firstFolder}/${base}` : base;
  }, [asset.manifest?.promotedTo, asset.path, source, folders]);

  const incomplete = isUsageIncomplete(usage);
  const usedCount = usage?.usedBy.length ?? 0;
  const maybeCount = usage?.possibleUses.length ?? 0;
  const confirmedUnused = Boolean(usage && !incomplete && usage.unused && usedCount === 0 && maybeCount === 0);
  const skippedList = usage?.skipped ?? [];

  let badgeText = "Not in game";
  let badgeTone: "used" | "unused" | "warn" | "neutral" = "neutral";
  if (isGhostPruned) {
    badgeText = "Removed earlier";
    badgeTone = "neutral";
  } else if (isTrashed) {
    badgeText = "In trash";
    badgeTone = "warn";
  } else if (!scanPath) {
    badgeText = "Not in game yet";
  } else if (usageLoading) {
    badgeText = "Checking…";
  } else if (usageError) {
    badgeText = "Check failed";
    badgeTone = "warn";
  } else if (incomplete) {
    badgeText = usedCount > 0 ? `Used (${usedCount}+, partial)` : "Partial check";
    badgeTone = usedCount > 0 ? "used" : "warn";
  } else if (usedCount > 0) {
    badgeText = `Used in ${usedCount}`;
    badgeTone = "used";
  } else if (maybeCount > 0) {
    badgeText = `Maybe used (${maybeCount})`;
    badgeTone = "warn";
  } else if (confirmedUnused) {
    badgeText = "Unused";
    badgeTone = "unused";
  }

  const canApply = canSend && !demo && !isTrashed && asset.kind === "image" && SUPPORTED_PICTURE_EXTS.has(pathExt(asset.path));
  const canTrash = canSend && !demo && !isTrashed && !asset.manifest?.pinned && source !== "repo-scratch";
  const applySaving = currentApplyJob?.status === "saving";

  const performTrash = async (origin: "panel" | "warn") => {
    if (!canTrash || trashingKeysRef.current.has(applyKey)) return;
    const reqKey = applyKey;
    const reqCwd = cwd;
    const reqAsset = asset;
    const reqName = assetName;
    const reqSource = source;
    const actionSeq = nextKeyActionSeq(reqKey);
    trashingKeysRef.current.add(reqKey);
    setTrashingKeys((current) => new Set(current).add(reqKey));
    setKeyErr(reqKey, null);
    setKeyChecked(reqKey, null);
    setKeyRestored(reqKey, "");
    try {
      const { item } = await moveAssetToTrash(reqCwd, reqSource, reqAsset.path);
      if (currentCwdRef.current !== reqCwd || actionSeqByKeyRef.current.get(reqKey) !== actionSeq) return;
      const message = `Moved ${reqName} to trash.`;
      setWarnOpenKey((cur) => cur === reqKey ? null : cur);
      onTrashMoved(item, reqAsset, message);
    } catch (err) {
      if (currentCwdRef.current !== reqCwd || actionSeqByKeyRef.current.get(reqKey) !== actionSeq) return;
      const unconfirmed = !isConfirmedDarkroomRefusal(err);
      setKeyErr(reqKey, {
        error: toFriendlyError(err, unconfirmed ? TRASH_UNKNOWN_MSG : TRASH_FAIL_MSG, true),
        origin,
      });
      if (unconfirmed) {
        onTrashUnknown?.();
        try {
          const refreshed = await fetchGuardedTrash(reqCwd);
          if (!refreshed || currentCwdRef.current !== reqCwd || actionSeqByKeyRef.current.get(reqKey) !== actionSeq) return;
          const found = refreshed.items.find((item) => item.source === reqSource && item.originalRelPath === reqAsset.path);
          setKeyErr(reqKey, null);
          if (found) {
            setWarnOpenKey((cur) => cur === reqKey ? null : cur);
            setKeyChecked(reqKey, { kind: "in-trash", entry: found, message: "Checked: it is in Trash." });
            onTrashMoved(found, reqAsset, "Checked: it is in Trash.", { fromRefresh: true });
          } else {
            setKeyChecked(reqKey, { kind: "still-in-folder", message: "Still in the folder." });
          }
        } catch {
          // Keep the unconfirmed red alert when Trash could not be checked.
        }
      }
    } finally {
      trashingKeysRef.current.delete(reqKey);
      if (currentCwdRef.current === reqCwd) {
        setTrashingKeys((current) => {
          if (!current.has(reqKey)) return current;
          const next = new Set(current);
          next.delete(reqKey);
          return next;
        });
      }
    }
  };

  const performRestore = async () => {
    if (!canSend || demo || (!trashedEntry && !isTrashLookupFailed) || restoringKeysRef.current.has(applyKey)) return;
    const reqKey = applyKey;
    const reqCwd = cwd;
    const reqName = assetName;
    const reqSource = source;
    const reqPath = asset.path;
    const actionSeq = nextKeyActionSeq(reqKey);
    let targetEntry = trashedEntry;
    restoringKeysRef.current.add(reqKey);
    setRestoringKeys((current) => new Set(current).add(reqKey));
    setKeyErr(reqKey, null);
    setKeyChecked(reqKey, null);
    try {
      if (!targetEntry) {
        let lookedUp: TrashListResult | null;
        try {
          lookedUp = await fetchGuardedTrash(reqCwd);
        } catch (err) {
          if (currentCwdRef.current !== reqCwd || actionSeqByKeyRef.current.get(reqKey) !== actionSeq) return;
          setKeyErr(reqKey, {
            error: toFriendlyError(err, "Couldn't check Trash right now. Try again.", true),
            origin: "panel",
          });
          return;
        }
        if (!lookedUp || currentCwdRef.current !== reqCwd || actionSeqByKeyRef.current.get(reqKey) !== actionSeq) return;
        targetEntry = lookedUp.items.find((item) => item.source === reqSource && item.originalRelPath === reqPath) ?? null;
        if (!targetEntry) return;
      }
      await restoreTrashEntry(reqCwd, targetEntry.source, targetEntry.id);
      if (currentCwdRef.current !== reqCwd || actionSeqByKeyRef.current.get(reqKey) !== actionSeq) return;
      const msg = `Restored ${reqName}.`;
      setKeyRestored(reqKey, msg);
      onTrashRestored(targetEntry.source, targetEntry.originalRelPath, msg);
    } catch (err) {
      if (currentCwdRef.current !== reqCwd || actionSeqByKeyRef.current.get(reqKey) !== actionSeq) return;
      const unconfirmed = !isConfirmedDarkroomRefusal(err);
      setKeyErr(reqKey, {
        error: toFriendlyError(err, unconfirmed ? RESTORE_UNKNOWN_MSG : RESTORE_REFUSED_MSG, true),
        origin: "panel",
      });
      if (unconfirmed && targetEntry) {
        onTrashUnknown?.();
        try {
          const refreshed = await fetchGuardedTrash(reqCwd);
          if (!refreshed || currentCwdRef.current !== reqCwd || actionSeqByKeyRef.current.get(reqKey) !== actionSeq) return;
          setKeyErr(reqKey, null);
          const stillThere = refreshed.items.find((item) => item.source === targetEntry!.source && item.id === targetEntry!.id);
          if (stillThere) {
            setKeyChecked(reqKey, { kind: "restore-still-in-trash", entry: stillThere, message: "Checked: still in Trash." });
          } else {
            const msg = "Checked: no longer in Trash.";
            setKeyRestored(reqKey, msg);
            onTrashRestored(targetEntry.source, targetEntry.originalRelPath, msg, { fromRefresh: true });
          }
        } catch {
          // Keep the unconfirmed red alert when Trash could not be checked.
        }
      }
    } finally {
      restoringKeysRef.current.delete(reqKey);
      if (currentCwdRef.current === reqCwd) {
        setRestoringKeys((current) => {
          if (!current.has(reqKey)) return current;
          const next = new Set(current);
          next.delete(reqKey);
          return next;
        });
      }
    }
  };

  const handleTrashClick = () => {
    if (!canTrash || trashingKeysRef.current.has(applyKey)) return;
    setKeyErr(applyKey, null);
    const needsWarning = Boolean(
      scanPath && (
        usedCount > 0
        || maybeCount > 0
        || incomplete
        || usageLoading
        || usageError
      ),
    );
    if (needsWarning) {
      setWarnOpenKey(applyKey);
      return;
    }
    void performTrash("panel");
  };

  const trashLabel = trashCount !== null && trashCount > 0 ? `Trash (${trashCount})` : "Trash";
  const movedBannerText = checkedState?.kind === "in-trash"
    ? checkedState.message
    : `Moved ${assetName} to trash.`;
  const panelError = trashErr?.origin === "panel" ? trashErr.error : null;

  const hasExpandableDetails = Boolean(
    isGhostPruned
    || isTrashChecking
    || isTrashLookupFailed
    || isTrashUnavailable
    || (!isTrashed && (
      !scanPath
      || source !== "project"
      || usageError
      || incomplete
      || confirmedUnused
      || (usage && (usage.usedBy.length > 0 || usage.possibleUses.length > 0))
      || skippedList.length > 0
    )),
  );

  const detailsToggleLabel = usedCount > 0 || maybeCount > 0
    ? "Used list"
    : "Details";

  const renderDetailsContent = () => (
    <>
      {isTrashUnavailable && (
        <p className="dr-use-note" data-testid="dr-trash-unavailable-note">
          {demo ? "Trash isn't available in demo mode." : "Trash can't be checked in read-only mode."}
        </p>
      )}
      {isTrashChecking && (
        <p className="dr-use-note" data-testid="dr-trash-checking-note">
          Checking Trash…
        </p>
      )}
      {isTrashLookupFailed && (
        <p className="dr-use-note" data-testid="dr-trash-lookup-failed-note">
          Couldn't check Trash right now.
        </p>
      )}
      {isGhostPruned && (
        <p className="dr-use-note" data-testid="dr-ghost-pruned-note">
          Removed earlier. No copy is in Trash to restore.
        </p>
      )}
      {!scanPath && !isTrashed && (
        <p className="dr-use-note">
          This picture is not in the game folder yet. Use Put in game to place it on a side branch.
        </p>
      )}
      {scanPath && source !== "project" && !isTrashed && (
        <p className="dr-use-note">
          Checking game spot <span className="dr-use-mono">{scanPath}</span>.
        </p>
      )}
      {usageError && !isTrashed && (
        <ErrorWithDetails error={usageError} />
      )}
      {incomplete && usage && !isTrashed && (
        <p className="dr-use-warning" role="status" data-testid="dr-usage-incomplete">
          Could not finish checking the whole game ({usage.incompleteReasons.map(incompleteReasonPlain).join(", ") || "partial scan"}).
          {usedCount === 0 ? " Do not assume this picture is unused." : ""}
          {skippedList.length > 0 ? ` Skipped folders: ${skippedList.join(", ")}.` : ""}
        </p>
      )}
      {confirmedUnused && !isTrashed && (
        <p className="dr-use-note" data-testid="dr-usage-unused">
          No references found in the game folder. Pictures loaded by a name built while the game runs cannot be found by this check.
          {skippedList.length > 0 ? ` Skipped folders: ${skippedList.join(", ")}.` : ""}
        </p>
      )}
      {!confirmedUnused && !incomplete && skippedList.length > 0 && !isTrashed && (
        <p className="dr-use-note" data-testid="dr-usage-skipped">
          Skipped folders: {skippedList.join(", ")}.
        </p>
      )}
      {!isTrashed && usage && usage.usedBy.length > 0 && (
        <UsageMatchList items={usage.usedBy} label="Used in" max={5} />
      )}
      {!isTrashed && usage && usage.possibleUses.length > 0 && (
        <UsageMatchList items={usage.possibleUses} label="Possible places" max={4} />
      )}
      {!isTrashed && usage && (usage.usedBy.length > 0 || usage.possibleUses.length > 0 || incomplete) && (
        <p className="dr-use-note dr-use-runtime-note" data-testid="dr-usage-runtime-note">{RUNTIME_NAME_NOTE}</p>
      )}
    </>
  );

  const renderActions = () => (
    <div className="dr-use-actions">
      {isTrashed ? (
        (hasTrashRecord || isTrashLookupFailed) ? (
          <button
            type="button"
            className="dr-use-primary"
            disabled={!canSend || demo || restoring}
            data-testid="dr-trash-restore-btn"
            onClick={() => void performRestore()}
          >
            {restoring ? "Restoring…" : "Restore"}
          </button>
        ) : null
      ) : (
        <>
          <button
            type="button"
            className="dr-use-primary"
            disabled={!canApply}
            title={!canSend ? "Only your own device can change art" : undefined}
            data-testid="dr-put-in-game-btn"
            onClick={() => setApplyOpenKey(applyKey)}
          >
            {applySaving ? "Saving…" : "Put in game"}
          </button>
          <button
            type="button"
            disabled={!canTrash || trashing}
            title={asset.manifest?.pinned ? "Unpin this picture before moving it to trash"
              : source === "repo-scratch" ? "Repo scratch files are read-only here"
                : !canSend ? "Only your own device can change art"
                  : "Moves the file to Trash. You can restore it later."}
            data-testid="dr-move-to-trash-btn"
            onClick={handleTrashClick}
          >
            {trashing ? "Moving…" : "Move to trash"}
          </button>
        </>
      )}
      <button
        type="button"
        data-testid="dr-open-trash-btn"
        onClick={onOpenTrash}
      >
        {trashLabel}
      </button>
    </div>
  );

  const renderMovedUndoBar = () => {
    if (isTrashed && hasTrashRecord) {
      if (checkedState?.kind === "restore-still-in-trash" && !panelError) {
        return (
          <div className="dr-use-checked" role="status" data-testid="dr-trash-checked">
            <span>{checkedState.message}</span>
            <button
              type="button"
              disabled={!canSend || demo || restoring}
              onClick={() => void performRestore()}
            >
              {restoring ? "Trying…" : "Try again"}
            </button>
          </div>
        );
      }
      return (
        <div className="dr-use-moved-banner" role="status" data-testid="dr-trash-moved-banner">
          <span>{movedBannerText}</span>
          <button
            type="button"
            disabled={!canSend || demo || restoring}
            data-testid="dr-trash-undo-btn"
            onClick={() => void performRestore()}
          >
            {restoring ? "Undoing…" : "Undo"}
          </button>
        </div>
      );
    }
    if (!isTrashed && checkedState?.kind === "still-in-folder" && !panelError) {
      return (
        <div className="dr-use-checked" role="status" data-testid="dr-trash-checked">
          <span>{checkedState.message}</span>
          <button
            type="button"
            disabled={!canTrash || trashing}
            onClick={() => void performTrash("panel")}
          >
            {trashing ? "Moving…" : "Try again"}
          </button>
        </div>
      );
    }
    return null;
  };

  const renderRestoredBanner = () => !isTrashed && restoredMsg ? (
    <p className="dr-use-success" role="status" data-testid="dr-trash-restored-banner">{restoredMsg}</p>
  ) : null;

  return (
    <>
      {/* Desktop sidebar panel */}
      <section className="dr-use-panel" aria-label="Game use and trash" data-testid="dr-use-panel">
        <div className="dr-use-panel-head">
          <h2>Use &amp; trash</h2>
        </div>
        <div className="dr-use-content">
          <div className="dr-use-status-row">
            <span className={`dr-use-badge dr-use-badge-${badgeTone}`} data-testid="dr-usage-badge">{badgeText}</span>
            {canScan && (
              <button
                type="button"
                className="dr-use-refresh"
                disabled={usageLoading}
                onClick={() => setUsageAttempt((n) => n + 1)}
              >
                {usageLoading ? "…" : "Recheck"}
              </button>
            )}
          </div>
          {renderMovedUndoBar()}
          {renderRestoredBanner()}
          {panelError && <ErrorWithDetails error={panelError} testId="dr-trash-error" />}
          {renderDetailsContent()}
          {renderActions()}
        </div>
      </section>

      {/* Phone compact non-blocking dock (picture + Fix picture crop handles stay visible & interactive) */}
      <div className="dr-use-mobile-bar" data-testid="dr-use-mobile-bar">
        <div className="dr-use-mobile-top">
          <span className={`dr-use-badge dr-use-badge-${badgeTone}`} data-testid="dr-mobile-usage-badge">{badgeText}</span>
          <div className="dr-use-mobile-top-actions">
            {canScan && (
              <button
                type="button"
                className="dr-use-mobile-chip"
                disabled={usageLoading}
                onClick={() => setUsageAttempt((n) => n + 1)}
              >
                {usageLoading ? "…" : "Recheck"}
              </button>
            )}
            {hasExpandableDetails && (
              <button
                type="button"
                className="dr-use-mobile-trigger"
                aria-expanded={detailsOpen}
                data-testid="dr-use-sheet-btn"
                onClick={() => setPhoneDetailsOpen(!detailsOpen)}
              >
                {detailsOpen ? "Hide list" : `${detailsToggleLabel} ▾`}
              </button>
            )}
          </div>
        </div>
        {renderMovedUndoBar()}
        {renderRestoredBanner()}
        {panelError && <ErrorWithDetails error={panelError} testId="dr-mobile-trash-error" />}
        {detailsOpen && hasExpandableDetails && (
          <div
            className="dr-use-mobile-details"
            role="region"
            aria-label="Where this picture is used"
            data-testid="dr-use-sheet"
          >
            {renderDetailsContent()}
          </div>
        )}
        {renderActions()}
      </div>

      <PutInGameDialog
        open={applyOpen}
        asset={asset}
        defaultTargetPath={defaultTargetPath}
        folders={folders}
        existingPaths={existingPaths}
        canSend={canSend && !demo}
        applyJob={currentApplyJob}
        onStartApply={(targetPath) => onStartApply(source, asset.path, targetPath)}
        onClearApplyResult={() => onClearApplyResult(applyKey)}
        onClose={() => setApplyOpenKey((cur) => cur === applyKey ? null : cur)}
      />

      <TrashConfirmDialog
        open={warnOpen}
        assetName={assetName}
        usage={usage}
        usageLoading={usageLoading}
        usageError={usageError?.message ?? ""}
        busy={trashing}
        error={trashErr?.origin === "warn" ? trashErr.error : null}
        checkedMessage={checkedState?.kind === "still-in-folder" ? checkedState.message : undefined}
        onCancel={() => {
          setWarnOpenKey((cur) => cur === applyKey ? null : cur);
          if (trashErr?.origin === "warn") setKeyErr(applyKey, null);
        }}
        onConfirm={() => void performTrash("warn")}
      />
    </>
  );
}
