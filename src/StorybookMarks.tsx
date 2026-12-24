// Storybook V6 owner marks UI: the useMarks hook (GET/POST /api/storybook/:p/marks), the OK / Redo / Edit trio a Review row
// or arc line carries, the batch bar on a group/arc header, and the session bar ("End session" = one EFI commit).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { entityKey, type EntityIndex, type SbEntity } from "./storybookLogic";
import { allLines, batchMarks, commitSummary, draftRewrite, entityTarget, formMark, hasSessionError, isSessionStatus, markLabel, markState, marksByKey, nextSiblingOks, openContractsHint, progress, siblingOkHint, type Mark, type MarkState, type MarksError, type MarksState, type ServerMark } from "./storybookMarksLogic";

export type MarksApi = {
  /** Which project these marks belong to. */
  scope: string;
  state: MarksState;
  busy: boolean;
  /** True while the very first mark of a session is creating the EFI review worktree/branch. */
  starting: boolean;
  /** The session bar's error; `session` errors block marking, transient ones are dismissible (see MarksError). */
  error: MarksError | null;
  /** Clear the error (transient: dismiss; session: retry, re-reading the session from the server). */
  dismissError: () => void;
  /** Re-read the session from the server (clears autoCommitError when the server no longer reports it). */
  retrySession: () => Promise<void>;
  lines: SbEntity[];
  byKey: Map<string, ServerMark>;
  stateOf: (e: SbEntity | null | undefined) => MarkState;
  mark: (marks: Mark[]) => Promise<boolean>;
  commit: () => Promise<void>;
  lastCommit: string | null;
};

const EMPTY: MarksState = { exists: false, branch: null, pending: 0, marks: [] };

export function useMarks(projectId: string, idx: EntityIndex): MarksApi {
  const url = `/api/storybook/${encodeURIComponent(projectId)}/marks`;
  const [state, setState] = useState<MarksState>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [starting, setStarting] = useState(false);
  const existsRef = useRef(false);
  existsRef.current = state.exists;
  const [error, setErrorState] = useState<MarksError | null>(null);
  const setError = useCallback((msg: string | null, session = false) => setErrorState(msg ? { msg, session } : null), []);
  const [lastCommit, setLastCommit] = useState<string | null>(null);
  const [siblingOks, setSiblingOks] = useState<Set<string>>(() => new Set());
  // The project this hook is bound to right now: a response for a project the owner has since switched away from is dropped.
  const cur = useRef(url);
  cur.current = url;
  /** Re-read the session (marks, branch, pending, auto-commit failure) from the server. */
  const reload = useCallback(async (forUrl: string) => {
    try {
      const r = await fetch(forUrl);
      const b = await r.json().catch(() => null);
      if (cur.current !== forUrl) return;
      if (r.ok && b && Array.isArray(b.marks)) setState(b);
      else if (!r.ok && b?.error) setError(b.error, true);
    } catch { /* marks are optional: no session yet */ }
  }, []);
  useEffect(() => {
    // project switch: nothing of the previous project's session may show while this one loads
    setState(EMPTY); setError(null); setLastCommit(null); setBusy(false); setStarting(false); setSiblingOks(new Set());
    void reload(url);
  }, [url, reload]);
  const lines = useMemo(() => allLines(idx), [idx]);
  const byKey = useMemo(() => marksByKey(state.marks), [state.marks]);
  const stateOf = useCallback((e: SbEntity | null | undefined) => markState(e, lines, byKey, state.exists, siblingOks), [lines, byKey, state.exists, siblingOks]);
  const mark = useCallback(async (marks: Mark[]) => {
    if (!marks.length) return true;
    if (!existsRef.current) setStarting(true);
    setBusy(true); setError(null);
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ marks }) });
      const b = await r.json().catch(() => null);
      if (cur.current !== url) return false;
      if (!r.ok) { setError(b?.error ?? `mark failed (${r.status})`, isSessionStatus(r.status)); return false; }
      setState((s) => ({ ...s, exists: true, branch: b.branch, pending: b.pending, marks: b.marks, autoCommitError: undefined }));
      setSiblingOks((prev) => nextSiblingOks(prev, marks, b.results));
      const bad = (b.results as { ok: boolean; error?: string }[]).filter((x) => !x.ok);
      if (bad.length) setError(`${bad.length} of ${marks.length} not saved: ${bad[0].error}${bad[0].error?.startsWith("stale") ? " (Refresh to see the current text)" : ""}`);
      else if (b.baseline && b.baseline.ok === false) setError(`Your review has started, but ${b.baseline.reason}`, true);
      return bad.length === 0;
    } catch (e) { if (cur.current === url) setError(e instanceof Error ? e.message : String(e)); return false; } finally { if (cur.current === url) { setBusy(false); setStarting(false); } }
  }, [url]);
  const commit = useCallback(async () => {
    setBusy(true); setError(null);
    try {
      const r = await fetch(`${url}/commit`, { method: "POST" });
      const b = await r.json().catch(() => null);
      if (cur.current !== url) return;
      if (!r.ok) { setError(b?.error ?? `commit failed (${r.status})`, true); await reload(url); return; }
      setLastCommit(commitSummary(b));
      if (b?.write === "missing") setError("review_pack --write did not run: run python tools/review_pack.py --write in the review worktree before --check.", true);
      // the server's sheet is the truth after --write (marks it dropped, the branch after a midnight rollover)
      await reload(url);
    } catch (e) { if (cur.current === url) setError(e instanceof Error ? e.message : String(e)); } finally { if (cur.current === url) setBusy(false); }
  }, [url, reload]);
  const dismissError = useCallback(() => {
    const wasSession = error?.session;
    setError(null);
    if (wasSession) void reload(url);
  }, [error, url, reload, setError]);
  const retrySession = useCallback(async () => {
    setBusy(true);
    try { await reload(url); } finally { if (cur.current === url) setBusy(false); }
  }, [url, reload]);
  return { scope: projectId, state, busy, starting, error, dismissError, retrySession, lines, byKey, stateOf, mark, commit, lastCommit };
}


/** Text typed but not saved yet, by row and form. Kept when the form closes or the owner moves to another scene; gone once saved or cancelled. */
const unsavedDrafts = new Map<string, string>();

/**
 * OK / Redo / Edit on one entity (a csv line or a contract). data-mark-key 1/2/3 lets the row's keyboard handler press them.
 * A contract row is a preview of one shared template row, so its third button is "Note" (a contract:<id> note, NEEDS-REWRITE),
 * never an owner_rewrite: template rewrites come only from the template row itself.
 */
export function MarkButtons({ e, m }: { e: SbEntity | null | undefined; m: MarksApi }) {
  const [open, setOpen] = useState<"redo" | "edit" | "note" | null>(null);
  const [draft, setDraft] = useState("");
  const [busyAction, setBusyAction] = useState<"ok" | "redo" | "edit" | "note" | "clear" | null>(null);
  const hit = entityTarget(e, m.lines);
  if (!e || !hit) return null;
  const st = m.stateOf(e);
  const drafted = draftRewrite(hit.template ?? e);
  const draftKey = (k: string) => `${m.scope}\u0000${entityKey(e.kind, e.id)}\u0000${k}`;
  const kept = (k: string) => unsavedDrafts.has(draftKey(k));
  const errBlocked = hasSessionError(m.error, m.state);
  const disabled = m.busy || errBlocked;
  const errTip = "Resolve the review session error in the session bar first";
  const send = async (mk: Omit<Mark, "target">) => {
    setBusyAction(mk.action === "redo" && hit.contract && open === "note" ? "note" : mk.action);
    try {
      if (await m.mark([{ target: hit.target, ...(hit.contract ? { contract: hit.contract } : {}), ...mk }])) { if (open) unsavedDrafts.delete(draftKey(open)); setOpen(null); }
    } finally {
      setBusyAction(null);
    }
  };
  const start = (k: "redo" | "edit" | "note") => { setDraft(unsavedDrafts.get(draftKey(k)) ?? (k === "redo" ? (st.contractNote || st.note) : k === "note" ? "" : (st.rewrite || drafted || hit.target.seen.replace(/^'(?=[+\-=@])/, "")))); setOpen(open === k ? null : k); };
  return (
    <span className="sb-mark" data-testid="sb-mark" data-mark={st.kind}>
      {st.kind === "none" && drafted && <span className="sb-mark-draft" title="Drafted rewrite: OK approves it">Draft: {drafted}</span>}
      {st.kind === "edit" && <span className="sb-mark-draft" title="Your rewrite">→ {st.rewrite}</span>}
      {st.kind === "ok" && st.draft && <span className="sb-mark-draft" title="Drafted rewrite you approved">→ {st.rewrite}</span>}
      {st.kind === "redo" && st.openContracts && st.rewrite && st.rewrite !== drafted ? <span className="sb-mark-draft" title="Your rewrite (stored; the row stays Redo while contract notes are open)">→ {st.rewrite}</span> : null}
      {!st.siblingOk && st.openContracts ? <span className="sb-mark-hint" data-testid="sb-open-contracts">{openContractsHint(st)}</span> : null}
      {st.siblingOk && st.openContracts ? (
        <span className="sb-mark-state sb-mark-sibling-ok" data-testid="sb-sibling-ok" title="This contract has no open note; the shared template stays NEEDS-REWRITE until the other contract notes are resolved">
          {siblingOkHint(st)}
        </span>
      ) : null}
      {st.kind !== "none" && (() => {
        const noteText = st.contractNote || st.note;
        const fullText = `${markLabel(st)}${noteText ? `: ${noteText}` : ""}`;
        const isLongNote = Boolean(noteText) && fullText.length > 36;
        return (
          <span
            className={`sb-mark-state sb-mark-${st.kind}${isLongNote ? " sb-mark-note-long" : ""}`}
            data-testid="sb-mark-state"
            title={noteText || st.rewrite || markLabel(st)}
          >
            {fullText}
          </span>
        );
      })()}
      <span className="sb-mark-btns">
        <button type="button" className={`sb-mbtn sb-mbtn-ok${busyAction === "ok" ? " sb-mbtn-busy" : ""}`} data-mark-key="1" aria-pressed={st.kind === "ok"} aria-busy={busyAction === "ok" || undefined} disabled={disabled} title={errBlocked ? errTip : hit.contract ? "OK the shared contract title template (key 1)" : drafted && st.kind === "none" ? "OK: approves the drafted rewrite (key 1)" : "OK (key 1)"} onClick={() => void send({ action: "ok" })}>{busyAction === "ok" ? "OK…" : "OK"}</button>
        <button type="button" className={`sb-mbtn sb-mbtn-redo${busyAction === "redo" ? " sb-mbtn-busy" : ""}`} data-mark-key="2" aria-pressed={st.kind === "redo"} aria-expanded={open === "redo"} aria-busy={busyAction === "redo" || undefined} disabled={disabled} title={errBlocked ? errTip : "Redo with a note (key 2)"} onClick={() => start("redo")}>Redo</button>
        {hit.contract
          ? <button type="button" className={`sb-mbtn sb-mbtn-edit${busyAction === "note" ? " sb-mbtn-busy" : ""}`} data-mark-key="3" aria-pressed={false} aria-expanded={open === "note"} aria-busy={busyAction === "note" || undefined} disabled={disabled} title={errBlocked ? errTip : "Note for this contract only: how it should read (the shared template is not changed) (key 3)"} onClick={() => start("note")}>Note</button>
          : <button type="button" className={`sb-mbtn sb-mbtn-edit${busyAction === "edit" ? " sb-mbtn-busy" : ""}`} data-mark-key="3" aria-pressed={st.kind === "edit"} aria-expanded={open === "edit"} aria-busy={busyAction === "edit" || undefined} disabled={disabled} title={errBlocked ? errTip : "Edit the text (key 3)"} onClick={() => start("edit")}>Edit</button>}
        {st.kind !== "none" && !hit.contract && <button type="button" className={`sb-mbtn sb-mbtn-clear${busyAction === "clear" ? " sb-mbtn-busy" : ""}`} aria-busy={busyAction === "clear" || undefined} disabled={disabled} title={errBlocked ? errTip : "Undo your mark"} aria-label="Undo mark" onClick={() => void send({ action: "clear" })}>↺</button>}
      </span>
      {!open && (kept("edit") || kept("redo") || kept("note")) && <span className="sb-mark-hint" data-testid="sb-mark-unsaved">You have unsaved text here. Open {kept("edit") ? "Edit" : kept("redo") ? "Redo" : "Note"} to finish it.</span>}
      {open && (
        <form className="sb-mark-form" data-testid="sb-mark-form" data-owns-escape="mark" onSubmit={(ev) => { ev.preventDefault(); void send(formMark(open, draft, hit.contract)); }}>
          {open === "note" && <span className="sb-mark-hint">Note for this contract only: the shared {String(e.data?.type ?? "")} title template is not changed.</span>}
          <textarea className="sb-mark-input" aria-label={open === "redo" ? "What should change" : open === "note" ? "Note for this contract" : "New text"} placeholder={open === "redo" ? "What should change?" : open === "note" ? "How should this contract read?" : ""} rows={open === "edit" ? 3 : 2} value={draft} autoFocus
            onChange={(ev) => { setDraft(ev.target.value); unsavedDrafts.set(draftKey(open), ev.target.value); }} onKeyDown={(ev) => { if (ev.key === "Escape") { ev.preventDefault(); ev.currentTarget.closest(".sb-mark")?.querySelector<HTMLElement>("[aria-expanded='true']")?.focus(); setOpen(null); } if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) (ev.currentTarget.form as HTMLFormElement | null)?.requestSubmit(); ev.stopPropagation(); }} />
          <span className="sb-mark-formbtns">
            <button type="submit" className={`sb-mbtn sb-mbtn-save${busyAction ? " sb-mbtn-busy" : ""}`} aria-busy={Boolean(busyAction) || undefined} disabled={disabled || !draft.trim()}>{busyAction ? "Saving…" : open === "edit" ? "Save edit" : "Save note"}</button>
            <button type="button" className="sb-mbtn" onClick={() => { unsavedDrafts.delete(draftKey(open)); setOpen(null); }}>Cancel</button>
          </span>
        </form>
      )}
    </span>
  );
}

/** "Popper 4/16 reviewed" + OK all + Redo all with one note, for a Review group or an arc card. */
export function MarkBatch({ entities, label, m }: { entities: SbEntity[]; label?: string; m: MarksApi }) {
  const [redo, setRedo] = useState(false);
  const [note, setNote] = useState("");
  const [busyBatch, setBusyBatch] = useState<"ok" | "redo" | null>(null);
  const markable = entities.filter((e) => entityTarget(e, m.lines));
  if (!markable.length) return null;
  const p = progress(markable.map((e) => m.stateOf(e)));
  const okAll = batchMarks(markable, m.lines, m.byKey, m.state.exists, "ok");
  const disabled = m.busy || hasSessionError(m.error, m.state);
  const runBatch = async (kind: "ok" | "redo", list: Mark[]) => {
    setBusyBatch(kind);
    try { return await m.mark(list); } finally { setBusyBatch(null); }
  };
  return (
    <span className="sb-batch" data-testid="sb-batch">
      <span className="sb-progress" data-testid="sb-progress">{label ? `${label} ` : ""}{p.done}/{p.total} reviewed</span>
      {okAll.length > 0 && <button type="button" className={`sb-mbtn sb-mbtn-ok${busyBatch === "ok" ? " sb-mbtn-busy" : ""}`} aria-busy={busyBatch === "ok" || undefined} disabled={disabled} data-testid="sb-ok-all" title="Mark every row without a mark OK (your Redo/Edit marks stay)" onClick={() => void runBatch("ok", okAll)}>{busyBatch === "ok" ? "OK all…" : `OK all (${okAll.length})`}</button>}
      {okAll.length > 0 && <button type="button" className="sb-mbtn sb-mbtn-redo" disabled={disabled} aria-expanded={redo} onClick={() => setRedo((v) => !v)}>Redo all…</button>}
      {redo && (
        <form className="sb-mark-form" onSubmit={(ev) => { ev.preventDefault(); void runBatch("redo", batchMarks(markable, m.lines, m.byKey, m.state.exists, "redo", note)).then((ok) => { if (ok) { setRedo(false); setNote(""); } }); }}>
          <input className="sb-mark-input" aria-label="One note for every unmarked row" placeholder={`One note for ${okAll.length} rows`} value={note} autoFocus onChange={(ev) => setNote(ev.target.value)} onKeyDown={(ev) => ev.stopPropagation()} />
          <button type="submit" className={`sb-mbtn sb-mbtn-save${busyBatch === "redo" ? " sb-mbtn-busy" : ""}`} aria-busy={busyBatch === "redo" || undefined} disabled={disabled || !note.trim()}>{busyBatch === "redo" ? "Saving…" : `Redo ${okAll.length}`}</button>
        </form>
      )}
    </span>
  );
}

/** Session bar: branch, pending count, Save this review, optional post-commit Mark seen, last error. */
export function MarksBar({ m, onMarkSeen, seenBusy, canMarkSeen }: { m: MarksApi; onMarkSeen?: () => void; seenBusy?: boolean; canMarkSeen?: boolean }) {
  const n = m.state.marks.length;
  const saved = m.state.pending ? `${m.state.pending} not saved yet` : "all saved";
  return (
    <div className="sb-marksbar" data-testid="sb-marksbar" role="status">
      <span className="sb-marksbar-txt">
        {m.starting ? (
          <span className="sb-marksbar-starting" data-testid="sb-marksbar-starting" aria-busy="true">
            <span className="sb-marksbar-full">Setting up a safe copy for your notes…</span>
            <span className="sb-marksbar-short">Setting up…</span>
          </span>
        ) : m.state.exists ? (
          <>
            <span className="sb-marksbar-full" title={m.state.branch ? `Kept in ${m.state.branch}` : undefined}>{n || m.state.pending ? `${n} line${n === 1 ? "" : "s"} marked, ${saved}` : "No lines marked yet. Press OK, Redo or Edit on a line to mark it."}</span>
            <span className="sb-marksbar-short">{n || m.state.pending ? `${n} marked, ${saved}` : "No lines marked yet"}</span>
          </>
        ) : (
          <>
            <span className="sb-marksbar-full">Press OK, Redo or Edit on a line to start a review. Your marks go in a separate copy, never the main version of the game.</span>
            <span className="sb-marksbar-short">Mark a line to start a review</span>
          </>
        )}
      </span>
      {m.state.exists && <button type="button" className="sb-btn sb-mbtn-commit" data-testid="sb-end-session" disabled={m.busy || !m.state.pending} title="Saves your marks together in the review copy (not sent anywhere)" onClick={() => void m.commit()}>Save this review</button>}
      {m.lastCommit && <span className="sb-marksbar-ok" data-testid="sb-last-commit">{m.lastCommit}</span>}
      {m.lastCommit && canMarkSeen && onMarkSeen && (
        <button type="button" className="sb-mbtn sb-marksbar-seen" data-testid="sb-marksbar-seen" disabled={seenBusy} title="Record this snapshot as seen so future sessions show only what changed in the game" onClick={onMarkSeen}>
          {seenBusy ? "Saving…" : "Mark seen"}
        </button>
      )}
      {m.state.autoCommitError && (
        <span className="sb-marksbar-err" role="alert" data-testid="sb-autocommit-error">
          Your marks could not be saved: {m.state.autoCommitError}
          <button type="button" className="sb-mbtn sb-marksbar-dismiss" data-testid="sb-autocommit-retry" disabled={m.busy}
            title="Check again whether your marks are saved"
            aria-label="Retry review session" onClick={() => void m.retrySession()}>Retry</button>
        </span>
      )}
      {m.error && (
        <span className="sb-marksbar-err" role="alert" data-testid="sb-marks-error" data-session={m.error.session ? "1" : "0"}>
          {m.error.msg}
          <button type="button" className="sb-mbtn sb-marksbar-dismiss" data-testid="sb-marks-error-dismiss" disabled={m.busy}
            title={m.error.session ? "Retry: re-read the review session (marking unlocks; a persisting problem shows again on the next mark)" : "Dismiss"}
            aria-label={m.error.session ? "Retry review session" : "Dismiss error"} onClick={m.dismissError}>{m.error.session ? "Retry" : "×"}</button>
        </span>
      )}
    </div>
  );
}
