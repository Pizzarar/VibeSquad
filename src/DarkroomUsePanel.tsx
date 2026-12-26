import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { BoardAsset } from "./darkroomBoard.ts";
import {
  applyDarkroomToBranch,
  DarkroomApiError,
  emptyDarkroomTrash,
  fetchDarkroomTrash,
  fetchDarkroomUsage,
  formatTrashTimeEt,
  moveAssetToTrash,
  restoreTrashEntry,
  type ApplyResult,
  type TrashEntry,
  type TrashListResult,
  type UsageMatch,
  type UsageResult,
} from "./darkroomClient.ts";
import { formatFileSize } from "./FilePreview";

const SUPPORTED_PICTURE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg"]);
const BLOCKED_SEGMENTS = new Set([".git", ".gitmodules", ".trash", ".registry"]);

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
    return "Use a relative path with forward slashes, like assets/hero.png.";
  }
  const segments = value.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") return "Remove empty, '.', or '..' parts from the path.";
    if (BLOCKED_SEGMENTS.has(seg.toLowerCase())) return `The folder '${seg}' cannot be used for game pictures.`;
    if (/[. ]$/.test(seg) || /:/u.test(seg)) return "Remove trailing dots, spaces, or colons from the path.";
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

function UsageMatchList({ items, label, max = 6 }: {
  items: readonly UsageMatch[];
  label: string;
  max?: number;
}) {
  if (!items.length) return null;
  const shown = items.slice(0, max);
  const extra = items.length - shown.length;
  return (
    <div className="dr-use-list-wrap">
      <div className="dr-use-list-label">{label}</div>
      <ul className="dr-use-list">
        {shown.map((entry, idx) => (
          <li key={`${entry.file}:${entry.line}:${idx}`}>
            <div className="dr-use-file">
              <span className="dr-use-path" title={`${entry.file}:${entry.line}`}>
                {entry.file}
                <span className="dr-use-line">:{entry.line}</span>
              </span>
              <span className="dr-use-kind">{matchKindPlainLabel(entry.matchKind)}</span>
            </div>
            {entry.redacted
              ? <div className="dr-use-snippet dr-use-muted">Hidden (sensitive file)</div>
              : entry.binary
                ? <div className="dr-use-snippet dr-use-muted">Binary file</div>
                : entry.preview
                  ? <div className="dr-use-snippet">{entry.preview}</div>
                  : null}
          </li>
        ))}
      </ul>
      {extra > 0 && <p className="dr-use-more">And {extra} more {extra === 1 ? "place" : "places"}.</p>}
    </div>
  );
}

/** Dialog to apply the open picture onto a new git side branch without touching the game checkout. */
function PutInGameDialog({
  open,
  cwd,
  asset,
  defaultTargetPath,
  folders,
  canSend,
  onClose,
  onApplied,
}: {
  open: boolean;
  cwd: string;
  asset: BoardAsset;
  defaultTargetPath: string;
  folders: readonly string[];
  canSend: boolean;
  onClose: () => void;
  onApplied: (result: ApplyResult) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const doneBtnRef = useRef<HTMLButtonElement>(null);
  const busyRef = useRef(false);
  const [targetPath, setTargetPath] = useState(defaultTargetPath);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const [result, setResult] = useState<ApplyResult | null>(null);

  useEffect(() => {
    if (!open) return;
    setTargetPath(defaultTargetPath);
    setSubmitting(false);
    setError("");
    setResult(null);
    busyRef.current = false;
  }, [open, defaultTargetPath]);

  useEffect(() => {
    if (result) {
      window.requestAnimationFrame(() => doneBtnRef.current?.focus());
    }
  }, [result]);

  useDialogFocus(open, dialogRef, () => {
    if (!busyRef.current) onClose();
  }, inputRef);

  if (!open) return null;

  const source = asset.manifest?.source ?? "project";
  const sourceExt = pathExt(asset.path);
  const selectedFolder = parentFolder(targetPath.trim());
  const folderOptions = folders.includes(selectedFolder) || !selectedFolder
    ? folders
    : [selectedFolder, ...folders];
  const validationError = validateApplyTarget(targetPath, sourceExt);

  const handleFolderPick = (folder: string) => {
    const name = fileBaseName(targetPath.trim()) || fileBaseName(asset.path);
    setTargetPath(folder ? `${folder}/${name}` : name);
    setError("");
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canSend || busyRef.current || result) return;
    const trimmed = targetPath.trim();
    const issue = validateApplyTarget(trimmed, sourceExt);
    if (issue) {
      setError(issue);
      return;
    }
    busyRef.current = true;
    setSubmitting(true);
    setError("");
    try {
      const applied = await applyDarkroomToBranch(cwd, source, asset.path, trimmed);
      setResult(applied);
      onApplied(applied);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save this picture to a branch. Try again.");
    } finally {
      busyRef.current = false;
      setSubmitting(false);
    }
  };

  const dimLabel = (dim: { width: number; height: number } | null) => dim ? `${dim.width}×${dim.height}` : "unknown size";

  return (
    <div className="dr-use-backdrop" onMouseDown={(e) => {
      if (e.target === e.currentTarget && !busyRef.current) onClose();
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
          <button type="button" className="dr-use-close" aria-label="Close dialog" disabled={submitting} onClick={onClose}>×</button>
        </header>

        {!result ? (
          <form className="dr-use-dialog-body" onSubmit={(e) => void handleSubmit(e)}>
            <p className="dr-use-safety-note" role="note">
              This saves the picture on a new side branch. It does not touch the game itself.
            </p>
            <label className="dr-use-field">
              <span>Folder</span>
              <select
                aria-label="Target folder"
                value={selectedFolder}
                disabled={submitting}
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
                disabled={submitting}
                placeholder="assets/hero.png"
                onChange={(e) => {
                  setTargetPath(e.target.value);
                  if (error) setError("");
                }}
              />
            </label>
            {validationError && !error && (
              <p className="dr-use-hint" role="status">{validationError}</p>
            )}
            {error && (
              <p className="dr-use-error" role="alert">{error}</p>
            )}
            <footer className="dr-use-dialog-foot">
              <button type="button" disabled={submitting} onClick={onClose}>Cancel</button>
              <button
                type="submit"
                className="dr-use-primary"
                disabled={!canSend || submitting || Boolean(validationError)}
                data-testid="dr-apply-confirm"
              >
                {submitting ? "Saving…" : "Save to branch"}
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
              <button ref={doneBtnRef} type="button" className="dr-use-primary" onClick={onClose}>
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
  onCancel,
  onConfirm,
}: {
  open: boolean;
  assetName: string;
  usage: UsageResult | null;
  usageLoading: boolean;
  usageError: string;
  busy: boolean;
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
          <footer className="dr-use-dialog-foot">
            <button ref={keepBtnRef} type="button" disabled={busy} onClick={onCancel}>Keep picture</button>
            <button
              type="button"
              className="dr-use-danger"
              disabled={busy}
              data-testid="dr-trash-warn-confirm"
              onClick={onConfirm}
            >
              {busy ? "Moving…" : "Move to trash anyway"}
            </button>
          </footer>
        </div>
      </div>
    </div>
  );
}

/** Modal drawer for viewing, restoring, and permanently emptying Darkroom Trash entries. */
export function DarkroomTrashDrawer({
  open,
  cwd,
  canSend,
  onClose,
  onChanged,
  onCountChange,
}: {
  open: boolean;
  cwd: string;
  canSend: boolean;
  onClose: () => void;
  onChanged: (message: string, restored?: { source: string; path: string }) => void;
  onCountChange?: (count: number) => void;
}) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const cancelEmptyRef = useRef<HTMLButtonElement>(null);
  const busyRef = useRef(false);

  const [data, setData] = useState<TrashListResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busyKey, setBusyKey] = useState("");
  const [confirmSnapshot, setConfirmSnapshot] = useState<{ items: TrashEntry[]; totalBytes: number } | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError("");
    try {
      const result = await fetchDarkroomTrash(cwd, signal);
      if (signal?.aborted) return;
      setData(result);
      onCountChange?.(result.count);
    } catch (err) {
      if (signal?.aborted) return;
      setError(err instanceof Error ? err.message : "Could not load Trash. Try again.");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [cwd, onCountChange]);

  useEffect(() => {
    if (!open) {
      setConfirmSnapshot(null);
      setNotice("");
      setError("");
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
    busyRef.current = true;
    setBusyKey(`restore:${entry.source}:${entry.id}`);
    setError("");
    setNotice("");
    try {
      await restoreTrashEntry(cwd, entry.source, entry.id);
      const name = fileBaseName(entry.originalRelPath);
      const msg = `Restored ${name}.`;
      setNotice(msg);
      onChanged(msg, { source: entry.source, path: entry.originalRelPath });
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not restore that item. Try again.");
    } finally {
      busyRef.current = false;
      setBusyKey("");
    }
  };

  const handleOpenEmptyConfirm = () => {
    if (!canSend || busyRef.current || !items.length) return;
    const snapBytes = items.reduce((sum, item) => sum + item.bytes, 0);
    setError("");
    setNotice("");
    setConfirmSnapshot({ items: [...items], totalBytes: snapBytes });
  };

  const handleEmptyConfirmed = async () => {
    if (!canSend || busyRef.current || !confirmSnapshot) return;
    busyRef.current = true;
    setBusyKey("empty");
    setError("");
    setNotice("");
    const ids = confirmSnapshot.items.map((item) => item.id);
    try {
      const result = await emptyDarkroomTrash(cwd, ids);
      const noun = result.reclaimedCount === 1 ? "item" : "items";
      const unreadableNote = result.unreadable?.length
        ? ` ${result.unreadable.length} unreadable ${result.unreadable.length === 1 ? "entry was" : "entries were"} skipped.`
        : "";
      const msg = `Freed ${formatFileSize(result.reclaimedBytes)} by emptying ${result.reclaimedCount} ${noun}.${unreadableNote}`;
      setConfirmSnapshot(null);
      setNotice(msg);
      onChanged(msg);
      await load();
    } catch (err) {
      setConfirmSnapshot(null);
      setError(err instanceof Error ? err.message : "Could not empty Trash. Refresh and try again.");
      if (err instanceof DarkroomApiError && err.status === 404) {
        await load();
      }
    } finally {
      busyRef.current = false;
      setBusyKey("");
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
          {error && <p className="dr-use-error" role="alert">{error}</p>}
          {data?.unreadable && data.unreadable.length > 0 && (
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
                return (
                  <li key={`${entry.source}:${entry.id}`} className="dr-trash-item" data-testid="dr-trash-item">
                    <div className="dr-trash-item-info">
                      <strong>{name}</strong>
                      <span className="dr-trash-item-path" title={entry.originalRelPath}>{folder || "root folder"}</span>
                      <span className="dr-trash-item-meta">
                        {sourcePlainLabel(entry.source)} · {formatFileSize(entry.bytes)} · {formatTrashTimeEt(entry.deletedAt)}
                      </span>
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
                onClick={handleOpenEmptyConfirm}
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

/** Side panel (desktop) / bottom sheet trigger (phone) showing Usage, Put in game, and Trash controls. */
export function DarkroomUsePanel({
  cwd,
  asset,
  projectAssets,
  canSend,
  demo,
  trashCount,
  onOpenTrash,
  onTrashChanged,
  onApplied,
  onFeedback,
}: {
  cwd: string;
  asset: BoardAsset;
  projectAssets: readonly BoardAsset[];
  canSend: boolean;
  demo: boolean;
  trashCount: number | null;
  onOpenTrash: () => void;
  onTrashChanged: (message: string, trashedAsset?: BoardAsset) => void;
  onApplied: (result: ApplyResult) => void;
  onFeedback: (message: string, error?: boolean) => void;
}) {
  const source = asset.manifest?.source ?? "project";
  const isPruned = Boolean(asset.manifest?.pruned);
  const scanPath = source === "project"
    ? asset.path
    : asset.manifest?.promotedTo ?? "";
  const canScan = Boolean(scanPath) && !isPruned && !demo;

  const [usage, setUsage] = useState<UsageResult | null>(null);
  const [usageLoading, setUsageLoading] = useState(false);
  const [usageError, setUsageError] = useState("");
  const [usageAttempt, setUsageAttempt] = useState(0);

  const [sheetOpen, setSheetOpen] = useState(false);
  const [applyOpen, setApplyOpen] = useState(false);
  const [warnOpen, setWarnOpen] = useState(false);
  const [trashing, setTrashing] = useState(false);
  const trashingRef = useRef(false);
  const sheetRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setUsage(null);
    setUsageError("");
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
        setUsageError(err instanceof Error ? err.message : "Could not check where this picture is used.");
      })
      .finally(() => {
        if (!ac.signal.aborted) setUsageLoading(false);
      });
    return () => ac.abort();
  }, [cwd, scanPath, canScan, usageAttempt]);

  // Close transient confirmation dialogs when switching picture; leave sheet behavior clean.
  useEffect(() => {
    setWarnOpen(false);
    setApplyOpen(false);
  }, [asset.path, source]);

  useDialogFocus(sheetOpen && !applyOpen && !warnOpen, sheetRef, () => setSheetOpen(false));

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

  let badgeText = "Not in game";
  let badgeTone: "used" | "unused" | "warn" | "neutral" = "neutral";
  if (isPruned) {
    badgeText = "In trash";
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

  const canApply = canSend && !demo && !isPruned && asset.kind === "image" && SUPPORTED_PICTURE_EXTS.has(pathExt(asset.path));
  const canTrash = canSend && !demo && !isPruned && !asset.manifest?.pinned && source !== "repo-scratch";

  const performTrash = async () => {
    if (!canTrash || trashingRef.current) return;
    trashingRef.current = true;
    setTrashing(true);
    try {
      const { item } = await moveAssetToTrash(cwd, source, asset.path);
      const message = `Moved ${formatFileSize(item.bytes)} to trash.`;
      setWarnOpen(false);
      setSheetOpen(false);
      onTrashChanged(message, asset);
      onFeedback(message);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not move this picture to trash. Try again.";
      setWarnOpen(false);
      onFeedback(message, true);
    } finally {
      trashingRef.current = false;
      setTrashing(false);
    }
  };

  const handleTrashClick = () => {
    if (!canTrash || trashingRef.current) return;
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
      setSheetOpen(false);
      setWarnOpen(true);
      return;
    }
    void performTrash();
  };

  const renderPanelContent = () => (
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

      {!scanPath && !isPruned && (
        <p className="dr-use-note">
          This picture is not in the game folder yet. Use Put in game to place it on a side branch.
        </p>
      )}
      {scanPath && source !== "project" && (
        <p className="dr-use-note">
          Checking game spot <span className="dr-use-mono">{scanPath}</span>.
        </p>
      )}
      {usageError && (
        <p className="dr-use-error" role="alert">{usageError}</p>
      )}
      {incomplete && usage && (
        <p className="dr-use-warning" role="status" data-testid="dr-usage-incomplete">
          Could not finish checking the whole game ({usage.incompleteReasons.map(incompleteReasonPlain).join(", ") || "partial scan"}).
          {usedCount === 0 ? " Do not assume this picture is unused." : ""}
        </p>
      )}
      {confirmedUnused && (
        <p className="dr-use-note" data-testid="dr-usage-unused">
          No references found in the game folder.
        </p>
      )}
      {usage && usage.usedBy.length > 0 && (
        <UsageMatchList items={usage.usedBy} label="Used in" max={5} />
      )}
      {usage && usage.possibleUses.length > 0 && (
        <UsageMatchList items={usage.possibleUses} label="Possible places" max={4} />
      )}

      <div className="dr-use-actions">
        <button
          type="button"
          className="dr-use-primary"
          disabled={!canApply}
          title={!canSend ? "Only your own device can change art" : isPruned ? "Restore from Trash first" : undefined}
          data-testid="dr-put-in-game-btn"
          onClick={() => {
            setSheetOpen(false);
            setApplyOpen(true);
          }}
        >
          Put in game
        </button>
        <button
          type="button"
          disabled={!canTrash || trashing}
          title={asset.manifest?.pinned ? "Unpin this picture before moving it to trash"
            : source === "repo-scratch" ? "Repo scratch files are read-only here"
              : !canSend ? "Only your own device can change art" : undefined}
          data-testid="dr-move-to-trash-btn"
          onClick={handleTrashClick}
        >
          {trashing ? "Moving…" : "Move to trash"}
        </button>
        <button
          type="button"
          data-testid="dr-open-trash-btn"
          onClick={() => {
            setSheetOpen(false);
            onOpenTrash();
          }}
        >
          {trashCount !== null && trashCount > 0 ? `Trash (${trashCount})` : "Trash"}
        </button>
      </div>
    </div>
  );

  return (
    <>
      <section className="dr-use-panel" aria-label="Game use and trash" data-testid="dr-use-panel">
        <div className="dr-use-panel-head">
          <h2>Use &amp; trash</h2>
        </div>
        {renderPanelContent()}
      </section>

      <div className="dr-use-mobile-bar" data-testid="dr-use-mobile-bar">
        <span className={`dr-use-badge dr-use-badge-${badgeTone}`}>{badgeText}</span>
        <button
          type="button"
          className="dr-use-mobile-trigger"
          aria-expanded={sheetOpen}
          data-testid="dr-use-sheet-btn"
          onClick={() => setSheetOpen(true)}
        >
          Use &amp; trash
        </button>
      </div>

      {sheetOpen && (
        <div className="dr-use-backdrop dr-use-sheet-backdrop" onMouseDown={(e) => {
          if (e.target === e.currentTarget) setSheetOpen(false);
        }}>
          <div
            ref={sheetRef}
            className="dr-use-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="Use and trash"
            tabIndex={-1}
            data-testid="dr-use-sheet"
          >
            <div className="dr-use-sheet-grab" aria-hidden="true" />
            <header className="dr-use-dialog-head">
              <h2>Use &amp; trash</h2>
              <button type="button" className="dr-use-close" aria-label="Close panel" onClick={() => setSheetOpen(false)}>×</button>
            </header>
            {renderPanelContent()}
          </div>
        </div>
      )}

      <PutInGameDialog
        open={applyOpen}
        cwd={cwd}
        asset={asset}
        defaultTargetPath={defaultTargetPath}
        folders={folders}
        canSend={canSend && !demo}
        onClose={() => setApplyOpen(false)}
        onApplied={(res) => {
          onApplied(res);
          onFeedback(`Saved to branch ${res.branch}.`);
        }}
      />

      <TrashConfirmDialog
        open={warnOpen}
        assetName={fileBaseName(asset.path)}
        usage={usage}
        usageLoading={usageLoading}
        usageError={usageError}
        busy={trashing}
        onCancel={() => setWarnOpen(false)}
        onConfirm={() => void performTrash()}
      />
    </>
  );
}
