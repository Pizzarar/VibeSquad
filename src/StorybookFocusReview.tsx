// Storybook Review "One at a time" mode (sb-review-speed):
// Focused triage card showing one line large, speaker + location, before/after context,
// current mark state, in-place Redo/Edit/Note form, Back / Skip / Next not checked / Undo,
// and "12 of 3,969". Uses the existing MarksApi and mark names (OK / Redo / Edit or Note).
// Never marks a row saved before the server confirms; keeps draft text on any failed save.
import { useEffect, useRef, useState } from "react";
import { ROW_CLASS_LABEL, rowSubtitle, wordDiff, type FlatReviewEntry } from "./storybookReview";
import type { EntityIndex, SbEntity } from "./storybookLogic";
import { draftRewrite, entityTarget, formMark, hasSessionError, markLabel, type Mark, type MarkState, type MarkTarget } from "./storybookMarksLogic";
import type { MarksApi } from "./StorybookMarks";
import { SEVERITY_LABEL, type MatchedSuggestion } from "./storybookSuggestionsLogic";

export type MarksProps = { e: SbEntity; m: MarksApi };
export type FocusKeyHandler = (key: string, ev: KeyboardEvent) => boolean;

type UndoEntry = {
  rowId: string;
  rowIndex: number;
  target: MarkTarget;
  contract?: string;
  prevMark: MarkState;
  didAction: "ok" | "redo" | "edit" | "note" | "clear";
};

function restoreMarkFor(entry: UndoEntry): Mark | null {
  const { target, contract, prevMark } = entry;
  if (prevMark.kind === "none") {
    if (contract) return null; // clearing a shared template row would lose unrelated contract state
    return { target, action: "clear" };
  }
  if (prevMark.kind === "ok") {
    return { target, ...(contract ? { contract } : {}), action: "ok" };
  }
  if (prevMark.kind === "edit" && prevMark.rewrite && !contract) {
    return { target, action: "edit", text: prevMark.rewrite };
  }
  if (prevMark.kind === "redo") {
    const note = contract ? prevMark.contractNote : prevMark.note;
    if (note) return { target, ...(contract ? { contract } : {}), action: "redo", note };
  }
  return contract ? null : { target, action: "clear" };
}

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
  onExit,
  idx,
  renderChip,
  renderActions,
  marksInfo,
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
  onExit: () => void;
  idx: EntityIndex;
  renderChip: (e: SbEntity, label?: string) => React.ReactNode;
  renderActions?: (row: FlatReviewEntry["row"]) => React.ReactNode;
  marksInfo: MarksProps | null;
  matchedSuggestion?: MatchedSuggestion | null;
  oldText?: string | null;
  isChangedRow?: boolean;
  isNew?: boolean;
  uncheckedCount: number;
  keyHandlerRef?: React.MutableRefObject<FocusKeyHandler | null>;
}) {
  const [openForm, setOpenForm] = useState<"redo" | "edit" | "note" | null>(null);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busyAction, setBusyAction] = useState<"ok" | "redo" | "edit" | "note" | "clear" | "undo" | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const [statusNote, setStatusNote] = useState<string | null>(null);
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const entry = entries[index] ?? null;
  const prevEntry = index > 0 ? entries[index - 1] : null;
  const nextEntry = index >= 0 && index < entries.length - 1 ? entries[index + 1] : null;

  // Reset inline error / transient note when changing lines; preserve unsaved drafts per row+form!
  const entryId = entry?.row.id ?? "";
  useEffect(() => {
    setSaveError(null);
    setSaveFailed(false);
    setOpenForm(null);
  }, [entryId]);

  useEffect(() => {
    if (openForm && textareaRef.current) {
      textareaRef.current.focus();
    }
  }, [openForm]);

  useEffect(() => {
    if (!statusNote) return;
    const t = setTimeout(() => setStatusNote(null), 4000);
    return () => clearTimeout(t);
  }, [statusNote]);

  const m: MarksApi | null = marksInfo?.m ?? null;
  const entity: SbEntity | null = marksInfo?.e ?? null;
  const hit = entity && m ? entityTarget(entity, m.lines) : null;
  const st: MarkState | null = entity && m ? m.stateOf(entity) : null;
  const drafted = hit && entity ? draftRewrite(hit.template ?? entity) : "";
  const errBlocked = m ? hasSessionError(m.error, m.state) : false;
  const disabled = !m || !hit || m.busy || busyAction !== null || errBlocked;

  const draftKey = (form: "redo" | "edit" | "note") => `${entryId}\u0000${form}`;
  const currentDraft = openForm ? (drafts[draftKey(openForm)] ?? "") : "";
  const hasUnsaved = (form: "redo" | "edit" | "note") => Object.hasOwn(drafts, draftKey(form));

  const startForm = (form: "redo" | "edit" | "note") => {
    if (!hit || !st) return;
    if (openForm === form) {
      setOpenForm(null);
      return;
    }
    const k = draftKey(form);
    if (!Object.hasOwn(drafts, k)) {
      const init =
        form === "redo"
          ? (st.contractNote || st.note)
          : form === "note"
            ? ""
            : (st.rewrite || drafted || hit.target.seen.replace(/^'(?=[+\-=@])/, ""));
      setDrafts((prev) => ({ ...prev, [k]: init }));
    }
    setSaveError(null);
    setSaveFailed(false);
    setOpenForm(form);
  };

  const updateDraft = (form: "redo" | "edit" | "note", value: string) => {
    setDrafts((prev) => ({ ...prev, [draftKey(form)]: value }));
  };

  const clearDraft = (form: "redo" | "edit" | "note") => {
    setDrafts((prev) => {
      const k = draftKey(form);
      if (!Object.hasOwn(prev, k)) return prev;
      const next = { ...prev };
      delete next[k];
      return next;
    });
  };

  const advanceAfterMark = () => {
    if (index < entries.length - 1) {
      onIndexChange(index + 1);
    } else {
      setStatusNote("Saved. That was the last line in this list.");
    }
  };

  const sendMark = async (
    kind: "ok" | "redo" | "edit" | "note" | "clear",
    payload: Omit<Mark, "target">,
    opts?: { advance?: boolean; formUsed?: "redo" | "edit" | "note" },
  ) => {
    if (!m || !hit || !st || !entry) return;
    setBusyAction(kind);
    setSaveError(null);
    setSaveFailed(false);
    setStatusNote(null);
    const snapshotPrev: MarkState = { ...st };
    let ok = false;
    try {
      ok = await m.mark([{ target: hit.target, ...(hit.contract ? { contract: hit.contract } : {}), ...payload }]);
    } catch (err) {
      setSaveError(`Could not save: ${err instanceof Error ? err.message : String(err)}. Your text is kept.`);
      setBusyAction(null);
      return;
    }
    setBusyAction(null);
    if (!ok) {
      // Keep the form open and preserve the exact typed draft! Never pretend it saved.
      setSaveFailed(true);
      return;
    }
    if (opts?.formUsed) {
      clearDraft(opts.formUsed);
      setOpenForm(null);
    }
    setUndoStack((prev) => [
      ...prev.slice(-24),
      { rowId: entry.row.id, rowIndex: index, target: hit.target, contract: hit.contract, prevMark: snapshotPrev, didAction: kind },
    ]);
    if (opts?.advance !== false) advanceAfterMark();
  };

  const handleUndo = async () => {
    if (!m || busyAction !== null || errBlocked || m.busy) return;
    // If we have a recent mark from this focus session, revert it and jump back to that line.
    if (undoStack.length > 0) {
      const last = undoStack[undoStack.length - 1];
      const restore = restoreMarkFor(last);
      if (!restore) {
        setStatusNote("Cannot automatically undo that contract mark.");
        return;
      }
      setBusyAction("undo");
      setSaveError(null);
      let ok = false;
      try {
        ok = await m.mark([restore]);
      } catch (err) {
        setSaveError(`Undo failed: ${err instanceof Error ? err.message : String(err)}`);
        setBusyAction(null);
        return;
      }
      setBusyAction(null);
      if (!ok) {
        setSaveError("Undo failed. Check the session bar error.");
        return;
      }
      setUndoStack((prev) => prev.slice(0, -1));
      const targetIdx = entries.findIndex((x) => x.row.id === last.rowId);
      if (targetIdx >= 0) onIndexChange(targetIdx);
      setStatusNote("Undid last mark.");
      return;
    }
    // Otherwise, if the current line has a mark, clear it in place.
    if (hit && st && st.kind !== "none" && !hit.contract) {
      await sendMark("clear", { action: "clear" }, { advance: false });
      setStatusNote("Cleared mark on this line.");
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
      if (key === "Escape") {
        if (openForm) {
          ev.preventDefault();
          setOpenForm(null);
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
        if (undoStack.length > 0 || (hit && st && st.kind !== "none" && !hit.contract)) {
          ev.preventDefault();
          void handleUndo();
          return true;
        }
        return false;
      }
      if (key === "1" && !disabled) {
        ev.preventDefault();
        void sendMark("ok", { action: "ok" }, { advance: true });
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
  const sug = matchedSuggestion?.suggestion ?? null;
  const canUndo = undoStack.length > 0 || Boolean(hit && st && st.kind !== "none" && !hit.contract);
  const shownError = saveError || (saveFailed ? (m?.error?.msg ? `Not saved: ${m.error.msg}. Your text is kept.` : "Could not save this mark. Your text is kept.") : null);

  return (
    <div className="sb-focus" data-testid="sb-focus-view" data-sb-row={r.id}>
      <div className="sb-focus-top">
        <div className="sb-focus-pos">
          <span className="sb-focus-counter" data-testid="sb-focus-counter">
            {(index + 1).toLocaleString()} of {entries.length.toLocaleString()}
          </span>
          <span className="sb-focus-left" data-testid="sb-focus-left">
            {uncheckedCount === 0 ? "All checked" : `${uncheckedCount.toLocaleString()} left`}
          </span>
        </div>
        <span className="sb-focus-where">
          <span className="sb-tag">{ROW_CLASS_LABEL[entry.cls]}</span>
          <span className="sb-focus-group">{entry.groupLabel}</span>
          <span className="sb-focus-gpos">({entry.indexInGroup + 1}/{entry.groupSize})</span>
        </span>
      </div>

      {prevEntry && (
        <button
          type="button"
          className="sb-focus-ctx sb-focus-ctx-prev"
          data-testid="sb-focus-prev-ctx"
          onClick={handleBack}
        >
          <span className="sb-focus-ctx-lbl">
            Before{prevEntry.groupId !== entry.groupId ? ` · ${prevEntry.groupLabel}` : prevEntry.row.speaker ? ` · ${prevEntry.row.speaker}` : ""}
          </span>
          <span className="sb-focus-ctx-txt">{previewSnippet(prevEntry.row.title ? `${prevEntry.row.title}: ${prevEntry.row.text}` : prevEntry.row.text)}</span>
        </button>
      )}

      <article className="sb-focus-card" aria-live="polite">
        <div className="sb-focus-head">
          <div className="sb-focus-speaker-wrap">
            {sp ? renderChip(sp, r.speaker || sp.display) : r.speaker ? <span className="sb-focus-speaker">{r.speaker}</span> : <span className="sb-focus-speaker sb-focus-speaker-muted">No speaker</span>}
            {r.title && <span className="sb-focus-title">{r.title}</span>}
          </div>
          <div className="sb-focus-badges">
            {st && st.kind !== "none" ? (
              <span className={`sb-mark-state sb-mark-${st.kind}`} data-testid="sb-focus-mark">
                {markLabel(st)}
              </span>
            ) : r.status ? (
              <span className={`sb-status sb-st-${statusSlug}`} data-testid="sb-focus-mark">{r.status}</span>
            ) : (
              <span className="sb-tag" data-testid="sb-focus-mark">Not marked</span>
            )}
            {r.tooLong && <span className="sb-tag sb-cat-toolong" data-testid="sb-focus-toolong">Too long · {r.tooLong}</span>}
            {isChangedRow && <span className="sb-tag sb-tag-changed">changed</span>}
            {isNew && <span className="sb-tag sb-tag-new">new</span>}
          </div>
        </div>

        <p className="sb-focus-sub sb-mono">{rowSubtitle(r)}</p>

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

        {shownError && (
          <div className="sb-focus-error" role="alert" data-testid="sb-focus-error">
            <span>{shownError}</span>
            {m?.error?.session && (
              <button
                type="button"
                className="sb-mbtn sb-focus-retry"
                data-testid="sb-focus-retry"
                disabled={m.busy}
                onClick={() => {
                  m.dismissError();
                  setSaveError(null);
                  setSaveFailed(false);
                }}
              >
                Retry
              </button>
            )}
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
              className={`sb-mbtn sb-focus-act sb-mbtn-ok${busyAction === "ok" ? " sb-mbtn-busy" : ""}`}
              data-mark-key="1"
              data-testid="sb-focus-ok"
              aria-pressed={st?.kind === "ok"}
              aria-busy={busyAction === "ok" || undefined}
              disabled={disabled}
              onClick={() => void sendMark("ok", { action: "ok" }, { advance: true })}
            >
              {busyAction === "ok" ? "Saving OK…" : "OK"} <span className="sb-kbd">1</span>
            </button>
            <button
              type="button"
              className={`sb-mbtn sb-focus-act sb-mbtn-redo${busyAction === "redo" ? " sb-mbtn-busy" : ""}`}
              data-mark-key="2"
              data-testid="sb-focus-redo"
              aria-pressed={st?.kind === "redo"}
              aria-expanded={openForm === "redo"}
              disabled={disabled}
              onClick={() => startForm("redo")}
            >
              Redo <span className="sb-kbd">2</span>
            </button>
            {hit.contract ? (
              <button
                type="button"
                className={`sb-mbtn sb-focus-act sb-mbtn-edit${busyAction === "note" ? " sb-mbtn-busy" : ""}`}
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
                className={`sb-mbtn sb-focus-act sb-mbtn-edit${busyAction === "edit" ? " sb-mbtn-busy" : ""}`}
                data-mark-key="3"
                data-testid="sb-focus-edit"
                aria-pressed={st?.kind === "edit"}
                aria-expanded={openForm === "edit"}
                disabled={disabled}
                onClick={() => startForm("edit")}
              >
                Edit <span className="sb-kbd">3</span>
              </button>
            )}
          </div>
        ) : (
          <div className="sb-focus-readonly">
            {renderActions ? renderActions(r) : <span>Read-only line (no mark controls).</span>}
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
              void sendMark(openForm, mk, { advance: true, formUsed: openForm });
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
              onChange={(ev) => updateDraft(openForm, ev.target.value)}
              onKeyDown={(ev) => {
                if (ev.key === "Escape") {
                  ev.preventDefault();
                  ev.stopPropagation();
                  setOpenForm(null);
                  return;
                }
                if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
                  ev.preventDefault();
                  (ev.currentTarget.form as HTMLFormElement | null)?.requestSubmit();
                }
              }}
            />
            <div className="sb-focus-formbtns">
              <button
                type="submit"
                className="sb-mbtn sb-focus-btn sb-mbtn-save"
                data-testid="sb-focus-save"
                disabled={disabled || !currentDraft.trim()}
              >
                {busyAction ? "Saving…" : openForm === "edit" ? "Save edit" : "Save note"}
              </button>
              <button
                type="button"
                className="sb-mbtn sb-focus-btn"
                data-testid="sb-focus-cancel"
                onClick={() => {
                  clearDraft(openForm);
                  setSaveError(null);
                  setSaveFailed(false);
                  setOpenForm(null);
                }}
              >
                Cancel
              </button>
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
          disabled={!canUndo || !m || m.busy || busyAction !== null || errBlocked}
          title={undoStack.length > 0 ? "Undo your last mark and go back to it (key u)" : "Clear the mark on this line (key u)"}
          onClick={() => void handleUndo()}
        >
          {busyAction === "undo" ? "Undoing…" : "Undo"}
        </button>
        <button type="button" className="sb-btn sb-focus-btn" data-testid="sb-focus-next-unrev" onClick={onNextUnchecked}>
          Next not checked
        </button>
        <button type="button" className="sb-btn sb-focus-btn" data-testid="sb-focus-skip" disabled={index >= entries.length - 1} onClick={handleSkip}>
          Skip →
        </button>
      </div>

      <p className="sb-keyhint sb-focus-keyhint" data-testid="sb-focus-keyhint">
        Keys: 1 OK · 2 Redo · 3 Edit · j/k move · n next not checked · u undo · Esc list
      </p>
    </div>
  );
}
