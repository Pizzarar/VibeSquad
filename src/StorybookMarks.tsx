// Storybook V6 owner marks UI: the useMarks hook (GET/POST /api/storybook/:p/marks), the OK / Redo / Edit trio a Review row
// or arc line carries, the batch bar on a group/arc header, and the session bar ("End session" = one EFI commit).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { entityKey, type EntityIndex, type SbEntity } from "./storybookLogic";
import { allLines, applyButtonState, applyChangeLocation, applyPreviewHeading, applyResultSummary, authorResultSummary, authorResultTooltip, authorUndoDisabledReason, batchMarks, commitSummary, draftRewrite, entityTarget, formMark, hasSessionError, isSessionStatus, isStaleAuthorError, markLabel, markState, marksByKey, nextSiblingOks, openContractsHint, progress, siblingOkHint, type ApplyPreview, type ApplyResult, type AuthorDisplayMeta, type AuthorPayload, type AuthorResult, type Mark, type MarkState, type MarksError, type MarksState, type ServerMark } from "./storybookMarksLogic";
import "./StorybookApply.css";

export type AuthorSyncResult = { ok: boolean; error?: string; switched?: boolean };
export type AuthorBeforeResult = { proceed: true } | { proceed: false; switched?: boolean; error?: string };
export type UseMarksOptions = {
  onAuthorCommitted?: (branch: string, committedSha: string) => Promise<AuthorSyncResult>;
  onBeforeAuthor?: (targetBranch: string | null) => Promise<AuthorBeforeResult>;
  onRefreshSnapshot?: () => Promise<boolean | void> | boolean | void;
  refreshBusy?: boolean;
};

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
  applyBusy: boolean;
  applyPreview: ApplyPreview | null;
  applyError: string | null;
  applyErrorDetails?: string | null;
  lastApply: ApplyResult | null;
  previewApply: () => Promise<ApplyPreview | null>;
  confirmApply: (digest: string) => Promise<ApplyResult | null>;
  clearApplyPreview: () => void;
  dismissApplyResult: () => void;
  dismissStale?: (sourceBranch: string, key: string, contentHash?: string) => Promise<boolean>;
  author?: (payload: AuthorPayload, slot?: string, meta?: AuthorDisplayMeta) => Promise<(AuthorResult & { refreshFailed?: boolean }) | null>;
  undoAuthor?: () => Promise<(AuthorResult & { refreshFailed?: boolean }) | null>;
  authorBusy?: boolean;
  authorUndoing?: boolean;
  authorStale?: boolean;
  authorRefreshError?: string | null;
  authorUndoBlockedReason?: string | null;
  clearAuthorStale?: () => void;
  authorError?: string | null;
  authorSlot?: string | null;
  lastAuthor?: AuthorResult | null;
  lastAuthorMeta?: AuthorDisplayMeta | null;
  authorSwitchedNotice?: boolean;
  refreshSnapshot?: () => void;
  authorRefreshBusy?: boolean;
  dismissAuthorStatus?: () => void;
  entityIndex?: EntityIndex;
};

const EMPTY: MarksState = { exists: false, branch: null, pending: 0, marks: [] };

export function useMarks(projectId: string, idx: EntityIndex, opts?: UseMarksOptions): MarksApi {
  const url = `/api/storybook/${encodeURIComponent(projectId)}/marks`;
  const [state, setState] = useState<MarksState>(EMPTY);
  const [busy, setBusy] = useState(false);
  const [starting, setStarting] = useState(false);
  const existsRef = useRef(false);
  existsRef.current = state.exists;
  const stateRef = useRef<MarksState>(state);
  stateRef.current = state;
  const [error, setErrorState] = useState<MarksError | null>(null);
  const setError = useCallback((msg: string | null, session = false) => setErrorState(msg ? { msg, session } : null), []);
  const [lastCommit, setLastCommit] = useState<string | null>(null);
  const [siblingOks, setSiblingOks] = useState<Set<string>>(() => new Set());
  const [applyBusy, setApplyBusy] = useState(false);
  const applyBusyRef = useRef(false);
  const [applyPreview, setApplyPreview] = useState<ApplyPreview | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [applyErrorDetails, setApplyErrorDetails] = useState<string | null>(null);
  const [lastApply, setLastApply] = useState<ApplyResult | null>(null);
  const [authorBusy, setAuthorBusy] = useState(false);
  const authorBusyRef = useRef(false);
  const [authorUndoing, setAuthorUndoing] = useState(false);
  const [authorStale, setAuthorStale] = useState(false);
  const authorStaleRef = useRef(false);
  authorStaleRef.current = authorStale;
  const [authorRefreshError, setAuthorRefreshError] = useState<string | null>(null);
  const [authorUndoBlockedReason, setAuthorUndoBlockedReason] = useState<string | null>(null);
  const [authorError, setAuthorError] = useState<string | null>(null);
  const [authorSlot, setAuthorSlot] = useState<string | null>(null);
  const [lastAuthor, setLastAuthor] = useState<AuthorResult | null>(null);
  const [lastAuthorMeta, setLastAuthorMeta] = useState<AuthorDisplayMeta | null>(null);
  const [authorSwitchedNotice, setAuthorSwitchedNotice] = useState(false);
  const lastAuthorRef = useRef<AuthorResult | null>(null);
  lastAuthorRef.current = lastAuthor;
  const lastAuthorMetaRef = useRef<AuthorDisplayMeta | null>(null);
  lastAuthorMetaRef.current = lastAuthorMeta;
  const authorSlotRef = useRef<string | null>(null);
  authorSlotRef.current = authorSlot;
  const onAuthorCommittedRef = useRef(opts?.onAuthorCommitted);
  onAuthorCommittedRef.current = opts?.onAuthorCommitted;
  const onBeforeAuthorRef = useRef(opts?.onBeforeAuthor);
  onBeforeAuthorRef.current = opts?.onBeforeAuthor;
  const onRefreshSnapshotRef = useRef(opts?.onRefreshSnapshot);
  onRefreshSnapshotRef.current = opts?.onRefreshSnapshot;
  const refreshSnapshot = useCallback(() => {
    const forUrl = cur.current;
    const p = onRefreshSnapshotRef.current?.();
    if (p && typeof (p as Promise<unknown>).then === "function") {
      void (p as Promise<boolean | void>).then((ok) => {
        if (cur.current === forUrl && ok === true) setAuthorError((prev) => (isStaleAuthorError(prev) ? null : prev));
      });
    } else if (p === true) {
      setAuthorError((prev) => (isStaleAuthorError(prev) ? null : prev));
    }
  }, []);
  const authorUrl = `/api/storybook/${encodeURIComponent(projectId)}/author`;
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
    setApplyBusy(false); applyBusyRef.current = false; setApplyPreview(null); setApplyError(null); setApplyErrorDetails(null); setLastApply(null);
    setAuthorBusy(false); authorBusyRef.current = false; setAuthorUndoing(false); setAuthorStale(false); setAuthorRefreshError(null); setAuthorUndoBlockedReason(null);
    setAuthorError(null); setAuthorSlot(null); setLastAuthor(null); setLastAuthorMeta(null); setAuthorSwitchedNotice(false);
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
      setState((s) => ({
        ...s, exists: true, branch: b.branch, pending: b.pending, marks: b.marks, autoCommitError: undefined,
        ...(typeof b.hasApplyTool === "boolean" ? { hasApplyTool: b.hasApplyTool } : {}),
        ...(typeof b.applyableCount === "number" ? { applyableCount: b.applyableCount } : {}),
        staleMarks: Array.isArray(b.staleMarks) ? b.staleMarks : [],
      }));
      setSiblingOks((prev) => nextSiblingOks(prev, marks, b.results));
      const bad = (b.results as { ok: boolean; error?: string }[]).filter((x) => !x.ok);
      if ((b.results as { ok: boolean }[]).some((x) => x.ok) && lastAuthorRef.current?.committed && lastAuthorRef.current.action !== "undo") {
        setAuthorUndoBlockedReason("Undo unavailable — a mark was saved after this change.");
      }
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
      if (b?.committed && lastAuthorRef.current?.committed && lastAuthorRef.current.action !== "undo") {
        setAuthorUndoBlockedReason("Undo unavailable — a mark was saved after this change.");
      }
      if (b?.write === "missing") setError("review_pack --write did not run: run python tools/review_pack.py --write in the review worktree before --check.", true);
      // the server's sheet is the truth after --write (marks it dropped, the branch after a midnight rollover)
      await reload(url);
    } catch (e) { if (cur.current === url) setError(e instanceof Error ? e.message : String(e)); } finally { if (cur.current === url) setBusy(false); }
  }, [url, reload]);
  const previewApply = useCallback(async () => {
    if (applyBusyRef.current) return null;
    const forUrl = url;
    applyBusyRef.current = true;
    setApplyBusy(true); setApplyError(null); setApplyErrorDetails(null);
    try {
      const r = await fetch(`${forUrl}/apply-preview`, { method: "POST" });
      const b = await r.json().catch(() => null);
      if (cur.current !== forUrl) return null;
      if (!r.ok) {
        setApplyError(b?.error ?? `preview failed (${r.status})`);
        setApplyErrorDetails(typeof b?.details === "string" && b.details ? b.details : null);
        return null;
      }
      setApplyPreview(b as ApplyPreview);
      return b as ApplyPreview;
    } catch (e) {
      if (cur.current === forUrl) setApplyError(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      if (cur.current === forUrl) {
        applyBusyRef.current = false;
        setApplyBusy(false);
      }
    }
  }, [url]);
  const confirmApply = useCallback(async (digest: string) => {
    if (applyBusyRef.current) return null;
    const forUrl = url;
    applyBusyRef.current = true;
    setApplyBusy(true); setApplyError(null); setApplyErrorDetails(null);
    try {
      const r = await fetch(`${forUrl}/apply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ digest }) });
      const b = await r.json().catch(() => null);
      if (cur.current !== forUrl) return null;
      if (!r.ok) {
        setApplyError(b?.error ?? `apply failed (${r.status})`);
        setApplyErrorDetails(typeof b?.details === "string" && b.details ? b.details : null);
        await reload(forUrl);
        return null;
      }
      const res = b as ApplyResult;
      setLastApply(res);
      setApplyPreview(null);
      await reload(forUrl);
      return res;
    } catch (e) {
      if (cur.current === forUrl) setApplyError(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      if (cur.current === forUrl) {
        applyBusyRef.current = false;
        setApplyBusy(false);
      }
    }
  }, [url, reload]);
  const clearApplyPreview = useCallback(() => { setApplyPreview(null); setApplyError(null); setApplyErrorDetails(null); }, []);
  const dismissApplyResult = useCallback(() => setLastApply(null), []);
  const dismissStale = useCallback(async (sourceBranch: string, key: string, contentHash?: string) => {
    const forUrl = url;
    try {
      const r = await fetch(`${forUrl}/dismiss-stale`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(contentHash ? { sourceBranch, key, contentHash } : { sourceBranch, key }),
      });
      const b = await r.json().catch(() => null);
      if (cur.current !== forUrl) return false;
      if (!r.ok) { setError(b?.error ?? `dismiss failed (${r.status})`); return false; }
      setState((s) => ({ ...s, staleMarks: Array.isArray(b?.staleMarks) ? b.staleMarks : [] }));
      return true;
    } catch (e) {
      if (cur.current === forUrl) setError(e instanceof Error ? e.message : String(e));
      return false;
    }
  }, [url]);
  const clearAuthorStale = useCallback(() => {
    setAuthorStale(false);
    setAuthorRefreshError(null);
    setAuthorError((prev) => (isStaleAuthorError(prev) ? null : prev));
  }, []);
  const dismissAuthorStatus = useCallback(() => {
    setAuthorError(null);
    setLastAuthor(null);
    setLastAuthorMeta(null);
    setAuthorSlot(null);
    setAuthorUndoBlockedReason(null);
    setAuthorSwitchedNotice(false);
  }, []);
  const author = useCallback(async (payload: AuthorPayload, slot?: string, meta?: AuthorDisplayMeta) => {
    if (authorStaleRef.current || authorBusyRef.current) return null;
    const forUrl = url;
    authorBusyRef.current = true;
    setAuthorBusy(true); setAuthorUndoing(payload.action === "undo"); setAuthorError(null); setAuthorSwitchedNotice(false);
    if (slot !== undefined) setAuthorSlot(slot);
    else if (payload.action !== "undo") setAuthorSlot(null);
    if (payload.action !== "undo") setAuthorUndoBlockedReason(null);
    const nextMeta = payload.action === "undo" ? lastAuthorMetaRef.current : (meta ?? null);
    try {
      if (onBeforeAuthorRef.current) {
        const targetBranch = stateRef.current.exists ? stateRef.current.branch : null;
        const pre = await onBeforeAuthorRef.current(targetBranch);
        if (cur.current !== url) return null;
        if (!pre.proceed) {
          if (pre.error) setAuthorError(pre.error);
          return null;
        }
      }
      const r = await fetch(authorUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      const b = await r.json().catch(() => null);
      if (cur.current !== url) return null;
      if (!r.ok) {
        setAuthorError(b?.error ?? `save failed (${r.status})`);
        // A failed author call may still have committed pending marks first: reload session so pending count stays truthful.
        void reload(url);
        return null;
      }
      const res = b as AuthorResult;
      setLastAuthor(res);
      setLastAuthorMeta(nextMeta);
      lastAuthorRef.current = res;
      lastAuthorMetaRef.current = nextMeta;
      await reload(url);
      if (cur.current !== url) return null;
      let refreshFailed = false;
      if (onAuthorCommittedRef.current) {
        const synced = await onAuthorCommittedRef.current(res.branch, res.committed);
        if (cur.current !== url) return null;
        if (synced.switched) setAuthorSwitchedNotice(true);
        if (!synced.ok) {
          refreshFailed = true;
          setAuthorStale(true);
          setAuthorRefreshError("Your edit is saved, but the latest rows could not load. Press Refresh to see the updated list.");
        }
      }
      return refreshFailed ? { ...res, refreshFailed: true } : res;
    } catch (e) {
      if (cur.current === url) setAuthorError(e instanceof Error ? e.message : String(e));
      return null;
    } finally {
      if (cur.current === forUrl) {
        authorBusyRef.current = false;
        setAuthorBusy(false);
        setAuthorUndoing(false);
      }
    }
  }, [authorUrl, url, reload]);
  const undoAuthor = useCallback(async () => {
    const prev = lastAuthorRef.current;
    if (!prev?.committed || prev.action === "undo" || authorStaleRef.current) return null;
    return author({ action: "undo", commit: prev.committed }, authorSlotRef.current ?? undefined, lastAuthorMetaRef.current ?? undefined);
  }, [author]);
  const effectiveAuthorUndoBlockedReason = useMemo(() => {
    if (!lastAuthor || lastAuthor.action === "undo") return null;
    if (authorUndoBlockedReason) return authorUndoBlockedReason;
    if (authorBusy) return null;
    if (state.pending > 0) return "Undo unavailable — a mark was saved after this change.";
    if (state.head && state.head !== lastAuthor.committed) return "Undo unavailable — something else changed after this edit. Refresh and edit or remove it manually to change it back.";
    return null;
  }, [lastAuthor, authorUndoBlockedReason, authorBusy, state.pending, state.head]);
  const dismissError = useCallback(() => {
    const wasSession = error?.session;
    setError(null);
    if (wasSession) void reload(url);
  }, [error, url, reload, setError]);
  const retrySession = useCallback(async () => {
    setBusy(true);
    try { await reload(url); } finally { if (cur.current === url) setBusy(false); }
  }, [url, reload]);
  return { scope: projectId, state, busy, starting, error, dismissError, retrySession, lines, byKey, stateOf, mark, commit, lastCommit, applyBusy, applyPreview, applyError, applyErrorDetails, lastApply, previewApply, confirmApply, clearApplyPreview, dismissApplyResult, dismissStale, author, undoAuthor, authorBusy, authorUndoing, authorStale, authorRefreshError, authorUndoBlockedReason: effectiveAuthorUndoBlockedReason, clearAuthorStale, authorError, authorSlot, lastAuthor, lastAuthorMeta, authorSwitchedNotice, refreshSnapshot, authorRefreshBusy: Boolean(opts?.refreshBusy), dismissAuthorStatus, entityIndex: idx };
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
        {st.kind !== "none" && !hit.contract && <button type="button" className={`sb-mbtn sb-mbtn-clear${busyAction === "clear" ? " sb-mbtn-busy" : ""}`} aria-busy={busyAction === "clear" || undefined} disabled={disabled} title={errBlocked ? errTip : "Undo your mark"} aria-label="Undo mark" onClick={() => void send({ action: "clear" })}>↺ Undo mark</button>}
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

export function ConfirmRemoveButton({ label = "Remove", confirmText = "Remove?", title, disabled, onConfirm, testId }: {
  label?: string; confirmText?: string; title?: string; disabled?: boolean; onConfirm: () => Promise<unknown> | void; testId?: string;
}) {
  const [armed, setArmed] = useState(false);
  if (armed) {
    return (
      <span className="sb-author-confirm" data-testid={testId ? `${testId}-confirm` : undefined}>
        <span className="sb-author-confirm-txt">{confirmText}</span>
        <button type="button" className="sb-mbtn sb-author-btn sb-author-danger" data-testid={testId ? `${testId}-yes` : undefined} disabled={disabled}
          onClick={() => { setArmed(false); void onConfirm(); }}>Confirm</button>
        <button type="button" className="sb-mbtn sb-author-btn" disabled={disabled}
          onClick={() => setArmed(false)}>Cancel</button>
      </span>
    );
  }
  return (
    <button type="button" className="sb-mbtn sb-author-btn sb-author-danger" data-testid={testId}
      title={title ?? label} disabled={disabled} onClick={() => setArmed(true)}>
      {label}
    </button>
  );
}

/** Inline saved result (with one-step Undo button) or error banner for the control/slot that was just used. */
export function AuthorResultBanner({ m, match }: { m: MarksApi | undefined; match: (slot: string | null) => boolean }) {
  if (!m) return null;
  const slot = m.authorSlot ?? null;
  if (!match(slot)) return null;
  if (m.authorError) {
    return (
      <div className="sb-author-result-err" role="alert" data-testid="sb-author-error" data-author-slot={slot ?? ""}>
        <span className="sb-apply-result-txt">{m.authorError}</span>
        {m.refreshSnapshot && /refresh/i.test(m.authorError) && (
          <button
            type="button"
            className="sb-mbtn sb-author-btn sb-author-refresh"
            data-testid="sb-author-error-refresh"
            disabled={Boolean(m.authorRefreshBusy)}
            onClick={() => m.refreshSnapshot!()}
          >
            {m.authorRefreshBusy ? "Refreshing…" : "Refresh"}
          </button>
        )}
        {m.dismissAuthorStatus && (
          <button type="button" className="sb-mbtn sb-author-btn sb-marksbar-dismiss" aria-label="Dismiss authoring error" onClick={m.dismissAuthorStatus}>×</button>
        )}
      </div>
    );
  }
  if (!m.lastAuthor) return null;
  const isWarn = Boolean(
    m.authorStale ||
    (m.lastAuthor.lostCount && m.lastAuthor.lostCount > 0) ||
    (m.lastAuthor.marksCommitted?.lost && m.lastAuthor.marksCommitted.lost > 0) ||
    (typeof m.lastAuthor.result?.codeRefWarning === "string" && m.lastAuthor.result.codeRefWarning),
  );
  const undoBlocked = m.lastAuthor.action !== "undo" ? (m.authorUndoBlockedReason ?? null) : null;
  const canUndo = m.lastAuthor.action !== "undo" && !undoBlocked && Boolean(m.undoAuthor);
  const undoDisabled = Boolean(m.authorBusy || m.authorStale);
  const undoDisabledReason = authorUndoDisabledReason({
    busy: Boolean(m.authorBusy),
    undoing: Boolean(m.authorUndoing),
    stale: Boolean(m.authorStale),
    blockedReason: undoBlocked,
  });
  const undoWhyId = undoDisabledReason ? `sb-author-undo-why-${String(m.lastAuthor.committed ?? "cur").slice(0, 8)}` : undefined;
  const tip = authorResultTooltip(m.lastAuthor, m.lastAuthorMeta);
  return (
    <div
      className={`sb-author-result${isWarn ? " sb-author-result-warn" : ""}`}
      data-testid="sb-author-result"
      data-author-slot={slot ?? ""}
      role="status"
    >
      <span className="sb-apply-result-txt" title={tip || undefined}>
        {m.authorSwitchedNotice ? "Switched to your review copy. " : ""}
        {authorResultSummary(m.lastAuthor, m.lastAuthorMeta)}
        {m.authorStale && m.authorRefreshError ? ` ${m.authorRefreshError}` : ""}
      </span>
      {m.authorStale && m.refreshSnapshot && (
        <button
          type="button"
          className="sb-mbtn sb-author-btn sb-author-refresh"
          data-testid="sb-author-refresh"
          disabled={Boolean(m.authorRefreshBusy)}
          onClick={() => m.refreshSnapshot!()}
        >
          {m.authorRefreshBusy ? "Refreshing…" : "Refresh"}
        </button>
      )}
      {canUndo && (
        <button
          type="button"
          className="sb-mbtn sb-author-btn sb-author-undo"
          data-testid="sb-author-undo"
          disabled={undoDisabled}
          title={undoDisabled ? (undoDisabledReason ?? undefined) : "Undo this change"}
          aria-describedby={undoDisabled && undoWhyId ? undoWhyId : undefined}
          onClick={() => void m.undoAuthor!()}
        >
          {m.authorUndoing ? "Undoing…" : "Undo"}
        </button>
      )}
      {undoBlocked ? (
        <span id={undoWhyId} className="sb-author-undo-note" data-testid="sb-author-undo-note">{undoBlocked}</span>
      ) : (canUndo && undoDisabled && !m.authorUndoing && undoDisabledReason ? (
        <span id={undoWhyId} className="sb-author-undo-note" data-testid="sb-author-undo-note">{undoDisabledReason}</span>
      ) : null)}
      {m.dismissAuthorStatus && (
        <button type="button" className="sb-mbtn sb-author-btn sb-marksbar-dismiss" aria-label="Dismiss authoring summary" onClick={m.dismissAuthorStatus}>×</button>
      )}
    </div>
  );
}

const AUTHOR_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export function AuthorAddLineForm({ defaultSpeaker = "", lockSpeaker = false, busy, onSave, onCancel }: {
  defaultSpeaker?: string; lockSpeaker?: boolean; busy?: boolean;
  onSave: (p: { action: "line-add"; speaker: string; key: string; text: string }) => Promise<boolean>;
  onCancel: () => void;
}) {
  const [speaker, setSpeaker] = useState(defaultSpeaker);
  const [key, setKey] = useState("");
  const [text, setText] = useState("");
  const [localErr, setLocalErr] = useState<string | null>(null);
  const submit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    const sp = speaker.trim().toLowerCase();
    const k = key.trim().toLowerCase();
    const tx = text.trim();
    if (!AUTHOR_ID_RE.test(sp)) { setLocalErr("Speaker ID must use lowercase letters, numbers, _ or -."); return; }
    if (!AUTHOR_ID_RE.test(k)) { setLocalErr("Line ID must use lowercase letters, numbers, _ or -."); return; }
    if (!tx) { setLocalErr("Line text cannot be empty."); return; }
    setLocalErr(null);
    if (await onSave({ action: "line-add", speaker: sp, key: k, text: tx })) {
      setKey(""); setText("");
      onCancel();
    }
  };
  return (
    <form className="sb-author-form" data-testid="sb-author-add-line-form" onSubmit={(ev) => void submit(ev)} onKeyDown={(ev) => ev.stopPropagation()}>
      <div className="sb-author-fields">
        {!lockSpeaker && (
          <label className="sb-author-field">
            <span className="sb-author-label">Speaker ID <span className="sb-author-hint">a-z, 0-9, _ or -</span></span>
            <input className="sb-mark-input sb-author-input" aria-label="Speaker id" placeholder="e.g. trader_one" value={speaker}
              onChange={(ev) => setSpeaker(ev.target.value)} disabled={busy} />
          </label>
        )}
        <label className="sb-author-field">
          <span className="sb-author-label">Line ID <span className="sb-author-hint">a-z, 0-9, _ or -</span></span>
          <input className="sb-mark-input sb-author-input" aria-label="Line key" placeholder="e.g. greeting_alt" value={key}
            onChange={(ev) => setKey(ev.target.value)} disabled={busy} autoFocus={lockSpeaker} />
        </label>
      </div>
      <label className="sb-author-field">
        <span className="sb-author-label">Dialogue line</span>
        <textarea className="sb-mark-input sb-author-textarea" aria-label="Dialogue line text" placeholder="What the character says" rows={2} value={text}
          onChange={(ev) => setText(ev.target.value)} disabled={busy} />
      </label>
      {localErr && <span className="sb-marksbar-err" role="alert">{localErr}</span>}
      <div className="sb-author-row-btns">
        <button type="submit" className="sb-mbtn sb-mbtn-save sb-author-btn" disabled={busy}>{busy ? "Saving…" : "Save line"}</button>
        <button type="button" className="sb-mbtn sb-author-btn" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

/** Session bar: branch, pending count, Save this review, Put edits into the game files, optional Mark seen, last error. */
export function MarksBar({ m, onMarkSeen, seenBusy, canMarkSeen, focusFolded = false }: { m: MarksApi; onMarkSeen?: () => void; seenBusy?: boolean; canMarkSeen?: boolean; focusFolded?: boolean }) {
  const [applyOpen, setApplyOpen] = useState(false);
  const [addLineOpen, setAddLineOpen] = useState(false);
  const [showApplyErrDetails, setShowApplyErrDetails] = useState(false);
  const [dismissingStaleKey, setDismissingStaleKey] = useState<string | null>(null);
  const applyOpenBtnRef = useRef<HTMLButtonElement | null>(null);
  const applyModalRef = useRef<HTMLDivElement | null>(null);
  const applyCancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const wasApplyOpenRef = useRef(false);
  const n = m.state.marks.length;
  const staleMarks = m.state.staleMarks ?? [];
  const saved = m.state.pending ? `${m.state.pending} not saved yet` : "all saved";
  const errBlocked = hasSessionError(m.error, m.state);
  const applyBtn = applyButtonState(m.state, m.busy || m.applyBusy, errBlocked);

  const openApply = () => {
    setShowApplyErrDetails(false);
    setApplyOpen(true);
    void m.previewApply();
  };
  const closeApply = () => {
    if (m.applyBusy) return;
    setShowApplyErrDetails(false);
    setApplyOpen(false);
    m.clearApplyPreview();
  };
  const handleDismissStale = async (sourceBranch: string, key: string, contentHash?: string) => {
    if (!m.dismissStale || dismissingStaleKey) return;
    const rk = `${sourceBranch}:${key}`;
    setDismissingStaleKey(rk);
    try {
      await m.dismissStale(sourceBranch, key, contentHash);
    } finally {
      setDismissingStaleKey(null);
    }
  };
  const runApply = async () => {
    const digest = m.applyPreview?.digest;
    if (!digest) return;
    const res = await m.confirmApply(digest);
    if (res) setApplyOpen(false);
  };

  useEffect(() => {
    if (applyOpen) {
      wasApplyOpenRef.current = true;
      applyModalRef.current?.focus();
    } else if (wasApplyOpenRef.current) {
      wasApplyOpenRef.current = false;
      applyOpenBtnRef.current?.focus();
    }
  }, [applyOpen]);

  useEffect(() => {
    if (applyOpen && !m.applyBusy && document.activeElement === applyModalRef.current) {
      applyCancelBtnRef.current?.focus();
    }
  }, [applyOpen, m.applyBusy]);

  useEffect(() => {
    if (!applyOpen) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && !m.applyBusy) {
        ev.preventDefault();
        setApplyOpen(false);
        m.clearApplyPreview();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [applyOpen, m.applyBusy, m.clearApplyPreview]);

  const showsAuthorBanner = Boolean(
    (m.lastAuthor || m.authorError) &&
    (!m.authorSlot || m.authorSlot === "marksbar" || (focusFolded && m.authorStale)),
  );
  const hasActivity = Boolean(
    m.starting ||
    m.state.exists ||
    showsAuthorBanner ||
    m.authorStale ||
    m.lastCommit ||
    m.lastApply ||
    m.error ||
    m.state.autoCommitError ||
    staleMarks.length > 0 ||
    applyOpen ||
    addLineOpen,
  );
  if (focusFolded && !hasActivity) return null;

  return (
    <div className={`sb-marksbar${focusFolded ? " sb-marksbar-compact" : ""}`} data-testid="sb-marksbar" role="status">
      <span className="sb-marksbar-txt">
        {m.starting ? (
          <span className="sb-marksbar-starting" data-testid="sb-marksbar-starting" aria-busy="true">
            <span className="sb-marksbar-full">Setting up a safe copy for your notes…</span>
            <span className="sb-marksbar-short">Setting up…</span>
          </span>
        ) : m.state.exists ? (
          <>
            <span className="sb-marksbar-full" title={m.state.branch ? `Kept in ${m.state.branch}` : undefined}>{n || m.state.pending ? `${n} line${n === 1 ? "" : "s"} marked, ${saved}` : "No lines marked yet. Press OK, Redo or Edit on a line to mark it."}</span>
            <span className="sb-marksbar-short" title={m.state.branch ? `Kept in ${m.state.branch}` : undefined}>{n || m.state.pending ? `${n} marked, ${saved}` : "Review copy active"}</span>
          </>
        ) : (
          <>
            <span className="sb-marksbar-full">Press OK, Redo or Edit on a line to start a review. Your marks go in a separate copy, never the main version of the game.</span>
            <span className="sb-marksbar-short">Mark a line to start a review</span>
          </>
        )}
      </span>
      {m.state.exists && (!focusFolded || m.state.pending > 0) && <button type="button" className="sb-btn sb-mbtn-commit" data-testid="sb-end-session" disabled={m.busy || m.applyBusy || !m.state.pending} title="Saves your marks together in the review copy (not sent anywhere)" onClick={() => void m.commit()}>Save this review</button>}
      {m.state.exists && (
        <button
          ref={applyOpenBtnRef}
          type="button"
          className="sb-btn sb-mbtn-apply"
          data-testid="sb-apply-open"
          disabled={applyBtn.disabled}
          title={applyBtn.reason}
          onClick={openApply}
        >
          Put edits into the game files
        </button>
      )}
      {m.state.exists && m.state.hasApplyTool === false && (
        <span className="sb-apply-why" data-testid="sb-apply-why">{applyBtn.reason}</span>
      )}
      {m.author && (
        <button
          type="button"
          className="sb-mbtn sb-author-btn"
          data-testid="sb-author-add-line-toggle"
          aria-expanded={addLineOpen}
          disabled={m.busy || Boolean(m.authorBusy || m.authorStale) || errBlocked}
          title="Add a new dialogue line on the review branch"
          onClick={() => setAddLineOpen((v) => !v)}
        >
          + Add line
        </button>
      )}
      {addLineOpen && m.author && (
        <div className="sb-author-bar">
          <AuthorAddLineForm
            busy={Boolean(m.authorBusy || m.authorStale)}
            onSave={async (p) => Boolean(await m.author!(p, "marksbar", { label: p.text.slice(0, 40), id: `${p.speaker}.${p.key}` }))}
            onCancel={() => setAddLineOpen(false)}
          />
        </div>
      )}
      <AuthorResultBanner m={m} match={(s) => !s || s === "marksbar" || (Boolean(focusFolded) && Boolean(m.authorStale))} />
      {m.lastCommit && <span className="sb-marksbar-ok" data-testid="sb-last-commit">{m.lastCommit}</span>}
      {m.lastCommit && canMarkSeen && onMarkSeen && (
        <button type="button" className="sb-mbtn sb-marksbar-seen" data-testid="sb-marksbar-seen" disabled={seenBusy} title="Record this snapshot as seen so future sessions show only what changed in the game" onClick={onMarkSeen}>
          {seenBusy ? "Saving…" : "Mark seen"}
        </button>
      )}
      {m.lastApply && (
        <div className="sb-apply-result" data-testid="sb-apply-result" role="status">
          <span className="sb-apply-result-txt">{applyResultSummary(m.lastApply)}</span>
          <button type="button" className="sb-mbtn sb-marksbar-dismiss" data-testid="sb-apply-result-dismiss" aria-label="Dismiss apply summary" onClick={m.dismissApplyResult}>×</button>
        </div>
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
      {staleMarks.length > 0 && (
        <div className="sb-stale-marks" data-testid="sb-stale-marks" role="region" aria-label="Older marks needing a look">
          <div className="sb-stale-marks-head">
            <span>Older marks needing a look</span>
            <span className="sb-stale-marks-count">{staleMarks.length}</span>
          </div>
          <ul className="sb-stale-marks-list">
            {staleMarks.map((sm) => {
              const reasonLabel = sm.reason === "text-changed"
                ? "line changed in the latest game"
                : sm.reason === "ambiguous"
                  ? "matches more than one line now"
                  : sm.reason === "edit-needs-look"
                    ? "also changed in the latest game"
                    : "line no longer in the latest game";
              const statusLabel = sm.status === "OWNER-OK"
                ? "OK"
                : sm.status === "NEEDS-REWRITE"
                  ? "Redo"
                  : sm.status === "APPLIED"
                    ? "Edit"
                    : sm.status;
              const contractNotes = Object.entries(sm.contracts ?? {}).map(([k, v]) => `${k}: ${v}`).join("; ");
              const rk = `${sm.sourceBranch ?? "old"}:${sm.key}`;
              return (
                <li key={rk} className="sb-stale-mark-row" data-testid="sb-stale-mark-row">
                  <div className="sb-stale-mark-top">
                    <span className="sb-stale-mark-id">{sm.id || sm.file}</span>
                    <span className="sb-stale-mark-tag">{statusLabel}</span>
                    <span className="sb-stale-mark-tag sb-stale-mark-tag-warn">{reasonLabel}</span>
                    {sm.sourceBranch && m.dismissStale && (
                      <button
                        type="button"
                        className="sb-mbtn sb-stale-mark-dismiss"
                        data-testid="sb-stale-mark-dismiss"
                        disabled={dismissingStaleKey === rk}
                        onClick={() => void handleDismissStale(sm.sourceBranch!, sm.key, sm.contentHash)}
                      >
                        {dismissingStaleKey === rk ? "Dismissing…" : "Dismiss"}
                      </button>
                    )}
                  </div>
                  {(sm.oldText || sm.newText) && (
                    <div className="sb-stale-mark-diff">
                      {sm.oldText && <span className="sb-stale-mark-old">{sm.oldText}</span>}
                      {sm.newText && <span className="sb-stale-mark-new">{sm.newText}</span>}
                    </div>
                  )}
                  {sm.rewrite && <div className="sb-stale-mark-meta">Saved rewrite: {sm.rewrite}</div>}
                  {(sm.note || contractNotes) && (
                    <div className="sb-stale-mark-meta">Note: {[sm.note, contractNotes].filter(Boolean).join(" · ")}</div>
                  )}
                  <div className="sb-stale-mark-meta" title={sm.sourceBranch ? `From ${sm.sourceBranch}` : undefined}>
                    {sm.file}{sm.line ? `:${sm.line}` : ""}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      {applyOpen && typeof document !== "undefined" && createPortal(
        <div className="sb-apply-backdrop" data-testid="sb-apply-backdrop" onClick={(ev) => { if (ev.target === ev.currentTarget) closeApply(); }}>
          <div ref={applyModalRef} tabIndex={-1} className="sb-apply-modal" data-testid="sb-apply-modal" role="dialog" aria-modal="true" aria-label="Save edits to your review copy">
            <div className="sb-apply-head">
              <h3 className="sb-apply-title">Save edits to your review copy</h3>
              <button type="button" className="sb-apply-close" data-testid="sb-apply-close" disabled={m.applyBusy} aria-label="Close preview" onClick={closeApply}>×</button>
            </div>
            <div className="sb-apply-body">
              {m.applyBusy && !m.applyPreview && (
                <p className="sb-apply-summary" data-testid="sb-apply-loading">Checking what will change…</p>
              )}
              {m.applyError && (
                <div className="sb-apply-err" role="alert" data-testid="sb-apply-error">
                  <span>{m.applyError}</span>
                  {m.applyErrorDetails && (
                    <button
                      type="button"
                      className="sb-mbtn"
                      data-testid="sb-apply-error-details"
                      aria-expanded={showApplyErrDetails}
                      onClick={() => setShowApplyErrDetails((v) => !v)}
                    >
                      {showApplyErrDetails ? "Hide details" : "Details"}
                    </button>
                  )}
                  <button type="button" className="sb-mbtn" data-testid="sb-apply-retry" disabled={m.applyBusy} onClick={() => void m.previewApply()}>Preview again</button>
                  {showApplyErrDetails && m.applyErrorDetails && (
                    <div className="sb-apply-error-detail" data-testid="sb-apply-error-detail-text">{m.applyErrorDetails}</div>
                  )}
                </div>
              )}
              {m.applyPreview && !m.applyPreview.hasTool && (
                <p className="sb-apply-note" data-testid="sb-apply-no-tool">{m.applyPreview.reason || "This project has no review tool to write edits into game files."}</p>
              )}
              {m.applyPreview && m.applyPreview.hasTool && (
                <>
                  <p className="sb-apply-summary" data-testid="sb-apply-summary">
                    {m.applyPreview.counts.changes > 0
                      ? applyPreviewHeading(m.applyPreview)
                      : "No game data edits are ready to apply."}
                  </p>
                  <p className="sb-apply-note">
                    These changes go to your review copy only — the main game is untouched.
                  </p>
                  {m.applyPreview.changes.length > 0 && (
                    <ul className="sb-apply-list" data-testid="sb-apply-changes">
                      {m.applyPreview.changes.map((ch, idx) => {
                        const loc = applyChangeLocation(ch, m.entityIndex);
                        return (
                          <li key={`${ch.file}:${ch.dataPath}:${idx}`} className="sb-apply-item" data-testid="sb-apply-change">
                            <div className="sb-apply-loc" title={loc.tooltip}>
                              <span className="sb-apply-name">{loc.primary}</span>
                              {loc.secondary && <span className="sb-apply-step">{loc.secondary}</span>}
                              {loc.field && <span className="sb-apply-field">{loc.field}</span>}
                            </div>
                            <div className="sb-apply-diff">
                              <div className="sb-apply-row sb-apply-before">
                                <span className="sb-apply-label">Before</span>
                                <span>{ch.before}</span>
                              </div>
                              <div className="sb-apply-row sb-apply-after">
                                <span className="sb-apply-label">After</span>
                                <span>{ch.after}</span>
                              </div>
                            </div>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                  {m.applyPreview.skipped.length > 0 && (
                    <>
                      <h4 className="sb-apply-section-title" data-testid="sb-apply-skipped-title">
                        Could not apply automatically ({m.applyPreview.skipped.length})
                      </h4>
                      <ul className="sb-apply-list" data-testid="sb-apply-skipped">
                        {m.applyPreview.skipped.map((sk, idx) => {
                          const loc = applyChangeLocation(sk, m.entityIndex);
                          return (
                            <li key={`${sk.file}:${sk.line}:${idx}`} className="sb-apply-item sb-apply-item-skipped" data-testid="sb-apply-skipped-item">
                              <div className="sb-apply-loc" title={loc.tooltip}>
                                <span className="sb-apply-name">{loc.primary}</span>
                                {loc.secondary && <span className="sb-apply-step">{loc.secondary}</span>}
                                {loc.field && <span className="sb-apply-field">{loc.field}</span>}
                              </div>
                              <span className="sb-apply-reason">{sk.reason}</span>
                              <div className="sb-apply-diff">
                                <div className="sb-apply-row sb-apply-before">
                                  <span className="sb-apply-label">Before</span>
                                  <span>{sk.before}</span>
                                </div>
                                <div className="sb-apply-row sb-apply-after">
                                  <span className="sb-apply-label">After</span>
                                  <span>{sk.after}</span>
                                </div>
                              </div>
                            </li>
                          );
                        })}
                      </ul>
                    </>
                  )}
                </>
              )}
            </div>
            <div className="sb-apply-foot">
              <button ref={applyCancelBtnRef} type="button" className="sb-btn" data-testid="sb-apply-cancel" disabled={m.applyBusy} onClick={closeApply}>Cancel</button>
              <button
                type="button"
                className="sb-btn sb-apply-confirm"
                data-testid="sb-apply-confirm"
                disabled={m.applyBusy || !m.applyPreview?.hasTool || !m.applyPreview?.digest || m.applyPreview.counts.changes === 0}
                onClick={() => void runApply()}
              >
                {m.applyBusy && m.applyPreview ? "Saving to review copy…" : "Confirm and save to review copy"}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </div>
  );
}
