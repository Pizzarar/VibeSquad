// Inline break fixer form, code-break lane handoff, and post-save result + Undo banner.
// Reuses the existing marks.author() / marks.undoAuthor() pipeline — never writes directly.
import { useEffect, useRef, useState } from "react";
import { buildBreakFixPayload, breakMatchKey, codeBreakReason, type BreakFixPlan, type BreakLike } from "./storybookBreakFixLogic";
import type { MarksApi } from "./StorybookMarks";
import { authorResultSummary, authorUndoDisabledReason } from "./storybookMarksLogic";

export type ResolvedFixState = {
  fixKey: string;
  title: string;
  committed: string;
  stillBrokenDesc: string | null;
  branch: string;
  refreshPending?: boolean;
  projectId?: string;
  questId?: string;
  savedOnQuestId?: string;
};

// Module-level draft store keyed by fixKey so picked values survive ref switches (onBeforeAuthor),
// tab switches, and re-renders until saved or explicitly cancelled.
const fixDraftStore = new Map<string, string>();

export function getFixDraft(fixKey: string, fallback: string): string {
  return fixDraftStore.has(fixKey) ? fixDraftStore.get(fixKey)! : fallback;
}
export function setFixDraft(fixKey: string, value: string): void {
  fixDraftStore.set(fixKey, value);
}
export function clearFixDraft(fixKey: string): void {
  fixDraftStore.delete(fixKey);
}

/** Inline result banner kept beside the fixed (or still-broken) break with one-step Undo. */
export function BreakFixResultBanner({
  m,
  resolved,
  onDismiss,
  onUndoDone,
  onUndoStart,
  onUndoFail,
}: {
  m: MarksApi;
  resolved: ResolvedFixState;
  onDismiss: () => void;
  onUndoDone?: (res?: { refreshFailed?: boolean }) => void;
  onUndoStart?: () => void;
  onUndoFail?: () => void;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [undoFailed, setUndoFailed] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const isCurrentHead = Boolean(m.lastAuthor && m.lastAuthor.committed === resolved.committed && m.lastAuthor.action !== "undo");
  const isUndone = Boolean(m.lastAuthor && m.lastAuthor.action === "undo" && m.lastAuthor.reverted === resolved.committed);
  const canUndo = isCurrentHead && !m.authorBusy && !m.authorStale && !m.authorUndoBlockedReason;
  const undoDisabledReason = authorUndoDisabledReason({
    busy: Boolean(m.authorBusy),
    undoing: Boolean(m.authorBusy && isCurrentHead),
    stale: Boolean(m.authorStale),
    blockedReason: m.authorUndoBlockedReason ?? null,
  });
  const undoWhyId = undoDisabledReason ? `sb-break-undo-why-${resolved.committed.slice(0, 8)}` : undefined;
  const stillBroken = Boolean(resolved.stillBrokenDesc);
  const refreshPending = Boolean(resolved.refreshPending && !isUndone);
  const slot = `fix:${resolved.fixKey}`;
  const slotMatches = m.authorSlot === slot || m.authorSlot === null || undoFailed;
  const undoError = isCurrentHead && !isUndone && slotMatches && m.authorError
    ? m.authorError
    : (undoFailed && !m.authorBusy && !isUndone ? "Could not undo this fix. Press Refresh, then try again." : null);
  const showRefreshBtn = Boolean(m.refreshSnapshot && (m.authorStale || (undoError && /refresh/i.test(undoError))));

  useEffect(() => {
    setUndoFailed(false);
    setRechecking(false);
  }, [resolved.committed]);

  useEffect(() => {
    if (isUndone) setUndoFailed(false);
  }, [isUndone]);

  useEffect(() => {
    if (!isUndone && rootRef.current && typeof rootRef.current.scrollIntoView === "function") {
      rootRef.current.scrollIntoView({ block: "nearest" });
    }
  }, [resolved.committed, isUndone]);

  const summary = isUndone
    ? authorResultSummary(m.lastAuthor, m.lastAuthorMeta)
    : m.lastAuthor?.committed === resolved.committed
      ? authorResultSummary(m.lastAuthor, m.lastAuthorMeta)
      : `Saved fix for "${resolved.title}" in your review copy — main game untouched.`;

  return (
    <div
      ref={rootRef}
      className={`sb-author-result sb-break-result${(stillBroken || refreshPending || undoError) && !isUndone ? " sb-break-result-warn" : ""}`}
      data-testid="sb-break-fix-result"
      data-state={isUndone ? "undone" : undoError ? "undo-error" : rechecking ? "rechecking" : refreshPending ? "refresh-pending" : stillBroken ? "still-broken" : "resolved"}
      role="status"
    >
      <div className="sb-break-result-copy">
        <span>
          {summary}{" "}
          {!isUndone && !stillBroken && !refreshPending && !rechecking && !undoError && (
            <strong className="sb-break-resolved-tag">Problem is gone.</strong>
          )}
          {rechecking && !isUndone && !undoError && (
            <strong className="sb-break-resolved-tag" data-testid="sb-break-rechecking">Re-checking…</strong>
          )}
          {refreshPending && (
            <strong className="sb-break-resolved-tag">Press Refresh to re-check.</strong>
          )}
        </span>
        {!isUndone && stillBroken && (
          <span className="sb-break-still-why" data-testid="sb-break-still-why">
            Still broken: {resolved.stillBrokenDesc}
          </span>
        )}
        {undoError && (
          <span className="sb-marksbar-err" role="alert" data-testid="sb-break-fix-error">
            {undoError}
          </span>
        )}
        {isCurrentHead && !isUndone && undoDisabledReason && (m.authorUndoBlockedReason || (!canUndo && !(m.authorBusy && isCurrentHead))) && (
          <span id={undoWhyId} className="sb-author-undo-note" data-testid="sb-break-undo-why">
            {undoDisabledReason}
          </span>
        )}
        {m.authorStale && m.authorRefreshError && (
          <span className="sb-author-undo-note" role="alert">
            {m.authorRefreshError}
          </span>
        )}
      </div>
      <div className="sb-break-result-actions">
        {isCurrentHead && m.undoAuthor && !m.authorUndoBlockedReason && (
          <button
            type="button"
            className="sb-mbtn sb-author-btn sb-author-undo"
            data-testid="sb-break-fix-undo"
            disabled={!canUndo}
            title={!canUndo ? (undoDisabledReason ?? undefined) : "Undo this fix"}
            aria-describedby={!canUndo && undoWhyId ? undoWhyId : undefined}
            onClick={() => {
              setUndoFailed(false);
              setRechecking(true);
              onUndoStart?.();
              void m.undoAuthor!().then((r) => {
                if (r) {
                  onUndoDone?.(r);
                } else {
                  setUndoFailed(true);
                  setRechecking(false);
                  onUndoFail?.();
                }
              }).catch(() => {
                setUndoFailed(true);
                setRechecking(false);
                onUndoFail?.();
              });
            }}
          >
            {m.authorBusy && isCurrentHead ? "Undoing…" : "Undo"}
          </button>
        )}
        {showRefreshBtn && m.refreshSnapshot && (
          <button
            type="button"
            className="sb-mbtn sb-author-btn"
            data-testid="sb-break-fix-refresh"
            disabled={m.authorRefreshBusy}
            onClick={() => m.refreshSnapshot!()}
          >
            {m.authorRefreshBusy ? "Refreshing…" : "Refresh"}
          </button>
        )}
        <button
          type="button"
          className="sb-mbtn sb-marksbar-dismiss"
          data-testid="sb-break-fix-dismiss"
          aria-label="Dismiss fix result"
          onClick={onDismiss}
        >
          ×
        </button>
      </div>
    </div>
  );
}

/** Inline fix form for data-backed breaks, or plain reason + "Send to lane" for code breaks. */
export function BreakFixPanel({
  item,
  marks,
  snapSha,
  onSendToLane,
  onCancel,
  onSaved,
}: {
  item: BreakLike;
  marks: MarksApi;
  snapSha: string;
  onSendToLane: (b: BreakLike) => void;
  onCancel: () => void;
  onSaved: (meta: { fixKey: string; title: string; committed: string; branch: string; matchKey: string; preSha: string; refreshFailed?: boolean }) => void;
}) {
  const plan: BreakFixPlan = item.fix ?? { kind: "code", reason: codeBreakReason(item.check, item.entity) };
  const fixKey = plan.kind === "fixable" ? plan.fixKey : "";
  const suggested = plan.kind === "fixable" ? plan.suggestedValue : "";

  const [draft, setDraftState] = useState<string>(() => (fixKey ? getFixDraft(fixKey, suggested) : ""));
  const [localErr, setLocalErr] = useState<string | null>(null);

  // When switching between breaks (same component instance), pull that break's saved draft or default suggestion.
  useEffect(() => {
    if (!fixKey) return;
    setDraftState(getFixDraft(fixKey, suggested));
    setLocalErr(null);
  }, [fixKey, suggested]);

  const updateDraft = (next: string) => {
    setDraftState(next);
    if (fixKey) setFixDraft(fixKey, next);
    if (localErr) setLocalErr(null);
  };

  if (plan.kind === "code") {
    return (
      <div className="sb-break-panel" data-testid="sb-break-code-panel">
        <p className="sb-break-reason" data-testid="sb-break-code-reason">{plan.reason}</p>
        <div className="sb-break-panel-actions">
          <button
            type="button"
            className="sb-mbtn sb-author-btn"
            data-testid="sb-break-send-lane"
            onClick={() => onSendToLane(item)}
          >
            Send to lane
          </button>
          <button type="button" className="sb-mbtn sb-author-btn" onClick={onCancel}>
            Close
          </button>
        </div>
      </div>
    );
  }

  const slot = `fix:${plan.fixKey}`;
  const busy = Boolean(marks.authorBusy || marks.authorStale);
  const saveError = localErr || (marks.authorSlot === slot ? marks.authorError : null);

  const handleSubmit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (busy) return;
    if (!marks.author) {
      setLocalErr("Editing is not available here right now.");
      return;
    }
    const built = buildBreakFixPayload(plan, draft, snapSha);
    if (!built.ok) {
      setLocalErr(built.error);
      return;
    }
    setLocalErr(null);
    const preSha = snapSha;
    const res = await marks.author(built.payload, slot, built.meta);
    if (res) {
      // Clear draft only after an actual commit succeeded (NOT on onBeforeAuthor switch!).
      clearFixDraft(plan.fixKey);
      onSaved({
        fixKey: plan.fixKey,
        title: item.title,
        committed: res.committed,
        branch: res.branch,
        matchKey: breakMatchKey(item),
        preSha,
        ...(res.refreshFailed ? { refreshFailed: true } : {}),
      });
    }
  };

  return (
    <form
      className="sb-break-panel"
      data-testid="sb-break-fix-form"
      data-fix-key={plan.fixKey}
      onSubmit={(ev) => void handleSubmit(ev)}
      onKeyDown={(ev) => ev.stopPropagation()}
    >
      <p className="sb-break-summary" data-testid="sb-break-fix-summary">{plan.summary}</p>
      <div className="sb-break-cur">
        <span className="sb-author-label">Current</span>
        <code className="sb-break-cur-val" data-testid="sb-break-fix-current">{plan.currentValue}</code>
      </div>
      <label className="sb-author-field sb-break-field">
        <span className="sb-author-label">
          {plan.fieldLabel}
          {plan.capNote ? <span className="sb-author-hint"> ({plan.capNote})</span> : null}
        </span>
        {plan.inputKind === "int" ? (
          <input
            type="number"
            className="sb-mark-input sb-author-input"
            data-testid="sb-break-fix-input"
            aria-label={plan.fieldLabel}
            min={plan.min ?? 1}
            max={plan.max ?? 1_000_000}
            step={1}
            value={draft}
            disabled={busy}
            onChange={(ev) => updateDraft(ev.target.value)}
          />
        ) : (
          <select
            className="sb-mark-input sb-author-input sb-break-select"
            data-testid="sb-break-fix-select"
            aria-label={plan.fieldLabel}
            value={draft}
            disabled={busy}
            onChange={(ev) => updateDraft(ev.target.value)}
          >
            {plan.options.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}{opt.hint ? ` (${opt.hint})` : ""}
              </option>
            ))}
          </select>
        )}
      </label>
      <p className="sb-break-scope-note">
        Saves to your review copy only — the game itself stays untouched.
      </p>
      {saveError && (
        <span className="sb-marksbar-err" role="alert" data-testid="sb-break-fix-error">
          {saveError}
        </span>
      )}
      <div className="sb-break-panel-actions">
        <button
          type="submit"
          className="sb-mbtn sb-mbtn-save sb-author-btn"
          data-testid="sb-break-fix-save"
          disabled={busy}
        >
          {marks.authorBusy && marks.authorSlot === slot ? "Saving…" : "Save"}
        </button>
        {saveError && /refresh/i.test(saveError) && marks.refreshSnapshot && (
          <button
            type="button"
            className="sb-mbtn sb-author-btn"
            data-testid="sb-break-fix-refresh"
            disabled={marks.authorRefreshBusy}
            onClick={() => marks.refreshSnapshot!()}
          >
            {marks.authorRefreshBusy ? "Refreshing…" : "Refresh"}
          </button>
        )}
        <button
          type="button"
          className="sb-mbtn sb-author-btn"
          data-testid="sb-break-fix-cancel"
          disabled={Boolean(marks.authorBusy)}
          onClick={() => { clearFixDraft(plan.fixKey); onCancel(); }}
        >
          Cancel
        </button>
      </div>
    </form>
  );
}
