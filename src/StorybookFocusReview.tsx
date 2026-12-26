// Storybook Review "One at a time" mode (sb-review-speed / sb-review-flow):
// Focused triage card showing one line large, speaker + location, before/after context,
// current mark state (or pending/failed state for THIS row only), in-place Redo/Edit/Note form,
// Back / Skip / Next not checked / Undo, and "12 of 3,941".
// Marks enqueue into ReviewMarkQueue (FIFO, concurrency 1) so OK advances immediately and keys
// pressed while a save runs are never lost. A failed save never shows as saved and never affects
// another row.
import { useEffect, useRef, useState } from "react";
import { ROW_CLASS_LABEL, describeRowLocation, findNextUncheckedIndex, readOnlyReason, wordDiff, type FlatReviewEntry } from "./storybookReview";
import { cleanTodo, type EntityIndex, type SbEntity } from "./storybookLogic";
import { draftRewrite, entityTarget, focusUndoDisabledReason, formMark, markLabel, type MarkState } from "./storybookMarksLogic";
import type { MarksApi } from "./StorybookMarks";
import { SEVERITY_LABEL, type MatchedSuggestion } from "./storybookSuggestionsLogic";
import {
  actionPastLabel, buildOptimisticMarkState, rowSnippet,
  type FailedMarkItem, type MarkQueueSnapshot, type QueuedMarkItem, type UndoCheckResult,
} from "./storybookReviewQueue";

export type MarksProps = { e: SbEntity; m: MarksApi };
export type FocusKeyHandler = (key: string, ev: KeyboardEvent) => boolean;

export type FocusDraftsApi = {
  get: (key: string) => string | undefined;
  has: (key: string) => boolean;
  set: (key: string, val: string) => void;
  clear: (key: string) => void;
};

function previewSnippet(text: string | null | undefined, max = 140): string {
  const s = (text ?? "").replace(/\s+/g, " ").trim();
  if (!s) return "(empty)";
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function StorybookFocusReview({
  entries,
  index,
  onIndexChange,
  onNextUnchecked,
  onRevealRow,
  onExit,
  idx,
  renderChip,
  renderActions,
  marksInfo,
  queueSnap,
  enqueueMark,
  onPopUndo,
  onRetryFailed,
  drafts,
  resumeNote = null,
  onDismissResume,
  onJumpToStart,
  matchedSuggestion = null,
  oldText = null,
  isChangedRow = false,
  isNew = false,
  uncheckedCount,
  keyHandlerRef,
}: {
  entries: FlatReviewEntry[];
  index: number;
  onIndexChange: (nextIdx: number) => void;
  onNextUnchecked: () => void;
  onRevealRow?: (rowId: string) => void;
  onExit: () => void;
  idx: EntityIndex;
  renderChip: (e: SbEntity, label?: string) => React.ReactNode;
  renderActions?: (row: FlatReviewEntry["row"]) => React.ReactNode;
  marksInfo: MarksProps | null;
  queueSnap: MarkQueueSnapshot;
  enqueueMark: (item: Omit<QueuedMarkItem, "seq">) => QueuedMarkItem;
  onPopUndo: () => UndoCheckResult;
  onRetryFailed: (rowId: string) => void;
  drafts: FocusDraftsApi;
  resumeNote?: string | null;
  onDismissResume?: () => void;
  onJumpToStart?: () => void;
  matchedSuggestion?: MatchedSuggestion | null;
  oldText?: string | null;
  isChangedRow?: boolean;
  isNew?: boolean;
  uncheckedCount: number;
  keyHandlerRef?: React.MutableRefObject<FocusKeyHandler | null>;
}) {
  const [openForm, setOpenForm] = useState<"redo" | "edit" | "note" | null>(null);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const initialDraftsRef = useRef<Map<string, string>>(new Map());

  const entry = entries[index] ?? null;
  const prevEntry = index > 0 ? entries[index - 1] : null;
  const nextEntry = index >= 0 && index < entries.length - 1 ? entries[index + 1] : null;

  // Close the form when moving to a different line (drafts live in parent keyed by rowId+form).
  const entryId = entry?.row.id ?? "";
  useEffect(() => {
    setOpenForm(null);
  }, [entryId]);

  useEffect(() => {
    if (openForm && textareaRef.current) {
      textareaRef.current.focus();
    }
  }, [openForm]);

  useEffect(() => {
    if (!statusNote) return;
    const t = setTimeout(() => setStatusNote(null), 5000);
    return () => clearTimeout(t);
  }, [statusNote]);

  const m: MarksApi | null = marksInfo?.m ?? null;
  const entity: SbEntity | null = marksInfo?.e ?? null;
  const hit = entity && m ? entityTarget(entity, m.lines) : null;
  const serverSt: MarkState | null = entity && m ? m.stateOf(entity) : null;
  const pendingForRow = entryId ? (queueSnap.pendingByRow.get(entryId) ?? null) : null;
  const failedForRow: FailedMarkItem | null = entryId ? (queueSnap.failed.find((f) => f.rowId === entryId) ?? null) : null;
  // Effective state for this row: pending optimistic state while in flight, else server state.
  // A failed save NEVER shows as saved.
  const st: MarkState | null = pendingForRow ? pendingForRow.nextMark : serverSt;
  const drafted = hit && entity ? draftRewrite(hit.template ?? entity) : "";
  const autoCommitBlocked = Boolean(m?.state?.autoCommitError);
  // Queue accepts keys immediately while saves are in flight (never disabled on m.busy!).
  const disabled = !m || !hit || autoCommitBlocked;

  const draftKey = (form: "redo" | "edit" | "note") => `${entryId}\u0000${form}`;
  const currentDraft = openForm ? (drafts.get(draftKey(openForm)) ?? "") : "";
  const hasUnsaved = (form: "redo" | "edit" | "note") => {
    const k = draftKey(form);
    if (!drafts.has(k)) return false;
    const val = drafts.get(k) ?? "";
    if (!val.trim()) return false;
    const init = initialDraftsRef.current.get(k) ?? "";
    return val !== init;
  };

  const closeFormClean = (form: "redo" | "edit" | "note") => {
    const k = draftKey(form);
    const val = drafts.get(k) ?? "";
    const init = initialDraftsRef.current.get(k) ?? "";
    if (!val.trim() || val === init) {
      drafts.clear(k);
      initialDraftsRef.current.delete(k);
    }
    setOpenForm(null);
  };

  const startForm = (form: "redo" | "edit" | "note") => {
    if (!hit || !st) return;
    if (openForm === form) {
      closeFormClean(form);
      return;
    }
    const k = draftKey(form);
    if (!drafts.has(k)) {
      // Strip leading STORY-TODO: prefix in the Edit box (verified in review_pack.py strip_story_todo).
      const rawEdit = st.rewrite || drafted || hit.target.seen.replace(/^'(?=[+\-=@])/, "");
      const init =
        form === "redo"
          ? (st.contractNote || st.note)
          : form === "note"
            ? ""
            : cleanTodo(rawEdit);
      initialDraftsRef.current.set(k, init);
      drafts.set(k, init);
    }
    setOpenForm(form);
  };

  const advanceAfterMark = () => {
    // Advance uses the same target rule as `n`: skip unmarkable read-only rows.
    const nextIdx = findNextUncheckedIndex(
      entries,
      index,
      (row) => {
        if (row.id === entryId) return true; // current row was just marked optimistically
        if (queueSnap.pendingByRow.has(row.id)) return true;
        return !row.unreviewed;
      },
      (row) => row.markable !== false,
    );
    if (nextIdx >= 0 && nextIdx !== index) {
      onIndexChange(nextIdx);
    } else if (index < entries.length - 1) {
      // Fallback: step to the next markable row even if already checked
      for (let i = index + 1; i < entries.length; i++) {
        if (entries[i].row.markable !== false) { onIndexChange(i); return; }
      }
      setStatusNote("Queued. That was the last markable line in this list.");
    } else {
      setStatusNote("Queued. That was the last line in this list.");
    }
  };

  const submitQueuedMark = (
    kind: "ok" | "redo" | "edit" | "note" | "clear",
    payload: { action: "ok" | "redo" | "edit" | "clear"; note?: string; text?: string },
    opts?: { advance?: boolean; formUsed?: "redo" | "edit" | "note"; draftText?: string },
  ) => {
    if (!m || !hit || !st || !entry) return;
    const prevSnapshot: MarkState = { ...st };
    const nextSnapshot = buildOptimisticMarkState(kind, prevSnapshot, {
      note: payload.note,
      text: payload.text,
      contract: hit.contract,
      drafted,
    });
    const snippet = rowSnippet(entry.row.title ? `${entry.row.title}: ${entry.row.text}` : entry.row.text);
    enqueueMark({
      rowId: entry.row.id,
      snippet,
      kind,
      mark: { target: hit.target, ...(hit.contract ? { contract: hit.contract } : {}), ...payload },
      formUsed: opts?.formUsed,
      draftText: opts?.draftText,
      recordUndo: true,
      prevMark: prevSnapshot,
      nextMark: nextSnapshot,
    });
    if (opts?.formUsed) {
      setOpenForm(null);
    }
    if (opts?.advance !== false) advanceAfterMark();
  };

  const handleUndo = () => {
    if (!m || autoCommitBlocked) return;
    if (queueSnap.undoStack.length > 0) {
      const res = onPopUndo();
      if (!res.ok) {
        if (res.message) setStatusNote(res.message);
        return;
      }
      const { record } = res;
      const targetIdx = entries.findIndex((x) => x.row.id === record.rowId);
      if (targetIdx >= 0) {
        onIndexChange(targetIdx);
        setStatusNote(`Undid ${actionPastLabel(record.didAction)} on "${record.snippet}".`);
      } else if (onRevealRow) {
        onRevealRow(record.rowId);
        setStatusNote(`Undid ${actionPastLabel(record.didAction)} on "${record.snippet}" (cleared filters to show it).`);
      } else {
        setStatusNote(`Undid ${actionPastLabel(record.didAction)} on "${record.snippet}".`);
      }
      return;
    }
    // Otherwise, if the current line has a mark, clear it in place and name it.
    if (hit && st && st.kind !== "none" && !hit.contract && entry) {
      const snippet = rowSnippet(entry.row.title ? `${entry.row.title}: ${entry.row.text}` : entry.row.text);
      submitQueuedMark("clear", { action: "clear" }, { advance: false });
      setStatusNote(`Cleared mark on "${snippet}".`);
    }
  };

  const handleBack = () => {
    if (index > 0) onIndexChange(index - 1);
  };
  const handleSkip = () => {
    if (index < entries.length - 1) onIndexChange(index + 1);
  };

  // Register global keyboard handler for One-at-a-time mode.
  useEffect(() => {
    if (!keyHandlerRef) return;
    keyHandlerRef.current = (key: string, ev: KeyboardEvent) => {
      if (ev.repeat && (key === "1" || key === "2" || key === "3" || key === "u" || key === "U")) {
        ev.preventDefault();
        return true;
      }
      if (key === "Escape") {
        if (openForm) {
          ev.preventDefault();
          closeFormClean(openForm);
          return true;
        }
        ev.preventDefault();
        onExit();
        return true;
      }
      if (key === "j" || key === "ArrowDown" || key === "ArrowRight") {
        ev.preventDefault();
        handleSkip();
        return true;
      }
      if (key === "k" || key === "ArrowUp" || key === "ArrowLeft") {
        ev.preventDefault();
        handleBack();
        return true;
      }
      if (key === "n") {
        ev.preventDefault();
        onNextUnchecked();
        return true;
      }
      if (key === "u") {
        if (queueSnap.undoStack.length > 0 || (hit && st && st.kind !== "none" && !hit.contract)) {
          ev.preventDefault();
          handleUndo();
          return true;
        }
        return false;
      }
      if (key === "1" && !disabled) {
        ev.preventDefault();
        submitQueuedMark("ok", { action: "ok" }, { advance: true });
        return true;
      }
      if (key === "2" && !disabled) {
        ev.preventDefault();
        startForm("redo");
        return true;
      }
      if (key === "3" && !disabled) {
        ev.preventDefault();
        startForm(hit?.contract ? "note" : "edit");
        return true;
      }
      return false;
    };
    return () => {
      if (keyHandlerRef) keyHandlerRef.current = null;
    };
  });

  if (!entry) {
    return (
      <div className="sb-focus" data-testid="sb-focus-view">
        <p className="sb-empty">Nothing matches this search.</p>
        <button type="button" className="sb-btn sb-focus-btn" onClick={onExit}>Back to list</button>
      </div>
    );
  }

  const r = entry.row;
  const sp = r.speakerRef ? idx.get(r.speakerRef.kind, r.speakerRef.id) : null;
  const statusSlug = r.status ? r.status.toLowerCase().replace(/[^a-z]+/g, "-") : "";
  const statusTitle = r.status?.toUpperCase() === "DRAFT" ? "Draft wording, not yet approved by you" : r.status?.toUpperCase() === "STORY-TODO" ? "Placeholder line waiting to be written" : undefined;
  const loc = describeRowLocation(r, idx);
  const sug = matchedSuggestion?.suggestion ?? null;
  const canUndo = queueSnap.undoStack.length > 0 || Boolean(hit && st && st.kind !== "none" && !hit.contract);
  const undoDisabled = !canUndo || !m || autoCommitBlocked;
  const undoDisabledReason = undoDisabled
    ? focusUndoDisabledReason({ hasMarks: Boolean(m), autoCommitBlocked, canUndo })
    : null;

  return (
    <div className="sb-focus" data-testid="sb-focus-view" data-sb-row={r.id}>
      {prevEntry ? (
        <button
          type="button"
          className="sb-focus-ctx sb-focus-ctx-prev"
          data-testid="sb-focus-prev-ctx"
          onClick={handleBack}
        >
          <span className="sb-focus-ctx-lbl">
            Before{prevEntry.groupId !== entry.groupId ? ` · ${prevEntry.groupLabel}` : prevEntry.row.speaker ? ` · ${prevEntry.row.speaker}` : ""}
          </span>
          <span className="sb-focus-ctx-txt">{previewSnippet(prevEntry.row.title ? `${prevEntry.row.title}: ${prevEntry.row.text}` : prevEntry.row.text, 96)}</span>
        </button>
      ) : (
        <div className="sb-focus-ctx sb-focus-ctx-prev sb-focus-ctx-empty" aria-hidden="true" data-testid="sb-focus-prev-ctx">
          <span className="sb-focus-ctx-lbl">Start of list</span>
        </div>
      )}

      <article className="sb-focus-card" aria-live="polite">
        <div className="sb-focus-head">
          <div className="sb-focus-speaker-wrap">
            {sp ? renderChip(sp, r.speaker || sp.display) : r.speaker ? <span className="sb-focus-speaker">{r.speaker}</span> : <span className="sb-focus-speaker sb-focus-speaker-muted">No speaker</span>}
            {r.title && <span className="sb-focus-title">{r.title}</span>}
          </div>
          <div className="sb-focus-badges">
            {pendingForRow ? (
              <span className="sb-mark-state sb-mark-pending" data-testid="sb-focus-mark">
                Saving {pendingForRow.kind === "ok" ? "OK" : pendingForRow.kind === "redo" ? "Redo" : pendingForRow.kind === "edit" ? "edit" : pendingForRow.kind === "note" ? "note" : pendingForRow.kind === "undo" ? "undo" : "clear"}…
              </span>
            ) : failedForRow ? (
              <span className="sb-mark-state sb-mark-failed" data-testid="sb-focus-mark">
                Didn&apos;t save
              </span>
            ) : st && st.kind !== "none" ? (
              <span className={`sb-mark-state sb-mark-${st.kind}`} data-testid="sb-focus-mark">
                {markLabel(st)}
              </span>
            ) : r.status ? (
              <span className={`sb-status sb-st-${statusSlug}`} data-testid="sb-focus-mark" title={statusTitle}>{r.status}</span>
            ) : (
              <span className="sb-tag" data-testid="sb-focus-mark">Not marked</span>
            )}
            {r.tooLong && <span className="sb-tag sb-cat-toolong" data-testid="sb-focus-toolong">Too long · {r.tooLong}</span>}
            {isChangedRow && <span className="sb-tag sb-tag-changed">changed</span>}
            {isNew && <span className="sb-tag sb-tag-new">new</span>}
          </div>
        </div>

        <p className="sb-focus-sub" title={loc.title} data-testid="sb-focus-loc">
          <span className="sb-focus-loc-txt">{loc.label}</span>
          <span className="sb-focus-gpos"> · {ROW_CLASS_LABEL[entry.cls]} · {entry.groupLabel} ({entry.indexInGroup + 1}/{entry.groupSize})</span>
        </p>

        {oldText != null ? (
          <p className="sb-focus-text sb-diff" data-testid="sb-focus-text" aria-label="Changed since your last session">
            {wordDiff(oldText, r.text).map((g, i) => (
              g.k === "same" ? <span key={i}>{g.t}</span> : g.k === "del" ? <del key={i} className="sb-del">{g.t}</del> : <ins key={i} className="sb-ins">{g.t}</ins>
            ))}
          </p>
        ) : (
          <p className="sb-focus-text" data-testid="sb-focus-text">{r.text || "(no text)"}</p>
        )}

        {st && st.kind === "none" && drafted && (
          <p className="sb-focus-note"><strong>Draft:</strong> {drafted}</p>
        )}
        {st && st.kind === "edit" && st.rewrite && (
          <p className="sb-focus-note"><strong>Your rewrite:</strong> {st.rewrite}</p>
        )}
        {st && st.kind === "ok" && st.draft && st.rewrite && (
          <p className="sb-focus-note"><strong>Approved draft:</strong> {st.rewrite}</p>
        )}
        {st && (st.contractNote || st.note) && (
          <p className="sb-focus-note sb-focus-note-warn"><strong>Note:</strong> {st.contractNote || st.note}</p>
        )}

        {sug && (
          <div className="sb-flag-box" data-severity={sug.severity}>
            <div className="sb-flag-meta">
              <span className={`sb-tag sb-flag-sev sb-flag-sev-${sug.severity}`}>{SEVERITY_LABEL[sug.severity]}</span>
              {sug.tags.map((tag) => <span key={tag} className="sb-tag sb-flag-tag">{tag}</span>)}
            </div>
            <p className="sb-flag-note">{sug.note}</p>
          </div>
        )}

        {failedForRow && (
          <div className="sb-focus-error" role="alert" data-testid="sb-focus-error">
            <span>Didn&apos;t save this line: {failedForRow.error}</span>
            <button
              type="button"
              className="sb-mbtn sb-focus-retry"
              data-testid="sb-focus-retry"
              onClick={() => onRetryFailed(failedForRow.rowId)}
            >
              Retry
            </button>
          </div>
        )}
        {statusNote && (
          <div className="sb-focus-status" role="status" data-testid="sb-focus-status">
            {statusNote}
          </div>
        )}

        {m && hit ? (
          <div className="sb-focus-actions" data-testid="sb-focus-actions">
            <button
              type="button"
              className="sb-mbtn sb-focus-act sb-mbtn-ok"
              data-mark-key="1"
              data-testid="sb-focus-ok"
              aria-pressed={Boolean(!failedForRow && st?.kind === "ok")}
              disabled={disabled}
              onClick={() => submitQueuedMark("ok", { action: "ok" }, { advance: true })}
            >
              OK <span className="sb-kbd">1</span>
            </button>
            <button
              type="button"
              className="sb-mbtn sb-focus-act sb-mbtn-redo"
              data-mark-key="2"
              data-testid="sb-focus-redo"
              aria-pressed={Boolean(!failedForRow && st?.kind === "redo")}
              aria-expanded={openForm === "redo"}
              disabled={disabled}
              onClick={() => startForm("redo")}
            >
              Redo <span className="sb-kbd">2</span>
            </button>
            {hit.contract ? (
              <button
                type="button"
                className="sb-mbtn sb-focus-act sb-mbtn-edit"
                data-mark-key="3"
                data-testid="sb-focus-note"
                aria-expanded={openForm === "note"}
                disabled={disabled}
                onClick={() => startForm("note")}
              >
                Note <span className="sb-kbd">3</span>
              </button>
            ) : (
              <button
                type="button"
                className="sb-mbtn sb-focus-act sb-mbtn-edit"
                data-mark-key="3"
                data-testid="sb-focus-edit"
                aria-pressed={Boolean(!failedForRow && st?.kind === "edit")}
                aria-expanded={openForm === "edit"}
                disabled={disabled}
                onClick={() => startForm("edit")}
              >
                Edit <span className="sb-kbd">3</span>
              </button>
            )}
          </div>
        ) : (
          <div className="sb-focus-readonly" data-testid="sb-focus-readonly">
            <span>{readOnlyReason(r)}</span>
            {renderActions ? renderActions(r) : null}
          </div>
        )}

        {!openForm && (hasUnsaved("edit") || hasUnsaved("redo") || hasUnsaved("note")) && (
          <p className="sb-mark-hint" data-testid="sb-focus-unsaved">
            You have unsaved text here. Open {hasUnsaved("edit") ? "Edit" : hasUnsaved("redo") ? "Redo" : "Note"} to finish it.
          </p>
        )}

        {openForm && m && hit && (
          <form
            className="sb-focus-form"
            data-testid="sb-focus-form"
            onSubmit={(ev) => {
              ev.preventDefault();
              if (!currentDraft.trim()) return;
              const mk = formMark(openForm, currentDraft, hit.contract);
              submitQueuedMark(openForm, mk, { advance: true, formUsed: openForm, draftText: currentDraft });
            }}
          >
            <label className="sb-focus-form-lbl" htmlFor="sb-focus-textarea">
              {openForm === "edit" ? "Edit line text" : openForm === "note" ? "Note for this contract only" : "What should change?"}
            </label>
            <textarea
              id="sb-focus-textarea"
              ref={textareaRef}
              className="sb-mark-input sb-focus-textarea"
              data-testid="sb-focus-textarea"
              rows={openForm === "edit" ? 4 : 3}
              placeholder={openForm === "redo" ? "What should change?" : openForm === "note" ? "How should this contract read?" : "Write the new line"}
              value={currentDraft}
              onChange={(ev) => drafts.set(draftKey(openForm), ev.target.value)}
              onKeyDown={(ev) => {
                if (ev.key === "Escape") {
                  ev.preventDefault();
                  ev.stopPropagation();
                  closeFormClean(openForm);
                  return;
                }
                if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
                  ev.preventDefault();
                  (ev.currentTarget.form as HTMLFormElement | null)?.requestSubmit();
                }
              }}
            />
            <div className="sb-focus-formbtns">
              <span className="sb-focus-save-note" data-testid="sb-focus-save-note">
                Saved on a separate copy, your game is not changed yet. <span className="sb-focus-ctrl-hint">Ctrl+Enter saves.</span>
              </span>
              <div className="sb-focus-formbtngrp">
                <button
                  type="submit"
                  className="sb-mbtn sb-focus-btn sb-mbtn-save"
                  data-testid="sb-focus-save"
                  disabled={disabled || !currentDraft.trim()}
                >
                  {openForm === "edit" ? "Save edit" : "Save note"}
                </button>
                <button
                  type="button"
                  className="sb-mbtn sb-focus-btn"
                  data-testid="sb-focus-cancel"
                  onClick={() => {
                    drafts.clear(draftKey(openForm));
                    initialDraftsRef.current.delete(draftKey(openForm));
                    setOpenForm(null);
                  }}
                >
                  Cancel
                </button>
              </div>
            </div>
          </form>
        )}
      </article>

      {nextEntry && (
        <button
          type="button"
          className="sb-focus-ctx sb-focus-ctx-next"
          data-testid="sb-focus-next-ctx"
          onClick={handleSkip}
        >
          <span className="sb-focus-ctx-lbl">
            After{nextEntry.groupId !== entry.groupId ? ` · ${nextEntry.groupLabel}` : nextEntry.row.speaker ? ` · ${nextEntry.row.speaker}` : ""}
          </span>
          <span className="sb-focus-ctx-txt">{previewSnippet(nextEntry.row.title ? `${nextEntry.row.title}: ${nextEntry.row.text}` : nextEntry.row.text)}</span>
        </button>
      )}

      <div className="sb-focus-nav" data-testid="sb-focus-nav">
        <button type="button" className="sb-btn sb-focus-btn" data-testid="sb-focus-back" disabled={index <= 0} onClick={handleBack}>
          ← Back
        </button>
        <button
          type="button"
          className="sb-btn sb-focus-btn"
          data-testid="sb-focus-undo"
          disabled={undoDisabled}
          title={undoDisabled ? (undoDisabledReason ?? undefined) : (queueSnap.undoStack.length > 0 ? "Undo your last mark and go back to it (key u)" : "Clear the mark on this line (key u)")}
          aria-description={undoDisabled && undoDisabledReason ? undoDisabledReason : undefined}
          onClick={handleUndo}
        >
          Undo
        </button>
        <button type="button" className="sb-btn sb-focus-btn" data-testid="sb-focus-next-unrev" onClick={onNextUnchecked}>
          Next not checked
        </button>
        <button type="button" className="sb-btn sb-focus-btn" data-testid="sb-focus-skip" disabled={index >= entries.length - 1} onClick={handleSkip}>
          Skip →
        </button>
      </div>

      {resumeNote && (
        <div className="sb-focus-resume" role="status" data-testid="sb-focus-resume">
          <span>{resumeNote}</span>
          {onJumpToStart && (
            <button type="button" className="sb-mbtn sb-focus-resume-btn" onClick={() => { onJumpToStart(); onDismissResume?.(); }}>
              Line 1
            </button>
          )}
          {onDismissResume && (
            <button type="button" className="sb-mbtn sb-focus-resume-btn" aria-label="Dismiss resume notice" onClick={onDismissResume}>
              ×
            </button>
          )}
        </div>
      )}

      <p className="sb-keyhint sb-focus-keyhint" data-testid="sb-focus-keyhint">
        Keys: 1 OK · 2 Redo · 3 Edit · j/k move · n next not checked · u undo · Esc list
      </p>
    </div>
  );
}
