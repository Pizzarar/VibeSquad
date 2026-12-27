import { createContext, useCallback, useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { getDeviceRole, getLocalReadOnly, useDeviceRole, useLocalReadOnly } from "./userName";
import { useSkin } from "./useSkin";
import { openBriefEditor } from "./pinActions";
import {
  applyControls, buildAuthorizeRequest, buildRevokeRequest, capsText, clip, createApplyWindow, createLatest, directionTruncated, isStaleReview, laneMismatchNote, plainCapLabel, plainPromiseTerms, plainStateLabel, promiseDirection, promiseTerms, readOnlyCancelReason, revisionDiff, APPLY_DELAY_MS,
  type ApplyItem, type ApplyProposal, type ApplyState,
} from "./proposalApplyLogic";

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`/__vibesquad/${path}`, init);
  const body = await response.json();
  if (!response.ok || !body.ok) throw new Error(body.error ?? `Request failed (${response.status})`);
  return body;
}
const post = <T,>(path: string, body: object) =>
  request<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

export type ApplyPhase = "idle" | "waiting" | "sending" | "done" | "error";

export type PhoneApprovalActivity = {
  key: string;
  label: string;
  state: ApplyState;
  phase: "sliding" | "waiting";
  revision?: number;
  authorizedRevision?: number;
};

type PhoneApproval = {
  undoHost: HTMLElement | null;
  renderConfirm: (label: string, onApply: () => void, onCancel: () => void, onSlideActiveChange?: (active: boolean) => void) => ReactNode;
  /** Optional lifecycle signal so a phone host can keep the card mounted while its Undo countdown or request is active. */
  onBusyChange?: (active: boolean) => void;
  /** Optional error notice when a backgrounded approval fails while the card is hidden. */
  onSendError?: (label: string, error: string) => void;
  /** Optional pre-send activity signal (slide-to-confirm or Undo countdown) so a phone host can explain read-only cancellation if the card unmounts. */
  onActivityChange?: (activity: PhoneApprovalActivity | null, key: string) => void;
};

export const PhoneProposalApprovalContext = createContext<PhoneApproval | null>(null);

/** What the owner was doing when it failed: the new look says that first and keeps the original text under details. */
export type ApplyFailure = "load" | "apply" | "revoke";
const PLAIN_FAILURE: Record<ApplyFailure, string> = {
  load: "This proposal could not be loaded. Check that VibeSquad is running, then try again.",
  apply: "Your go-ahead could not be saved. Check what it says above before you try again.",
  revoke: "Taking it back did not work. Check what it says above before you try again.",
};
function ApplyError({ plain, failure, error }: { plain: boolean; failure: ApplyFailure; error: string }) {
  if (!plain) return <p role="alert" className="proposal-apply-error">{clip(error, 200)}</p>;
  return <div className="proposal-apply-error">
    <p role="alert">{PLAIN_FAILURE[failure]}</p>
    <details data-testid="proposal-apply-error-details"><summary>Details</summary>{clip(error, 200)}</details>
  </div>;
}

export type ProposalApplyViewProps = {
  item: ApplyItem;
  owner: boolean;
  /** True when the viewer's device is read-only (as opposed to a non-owner role such as bug-tester). */
  readOnly?: boolean;
  phase?: ApplyPhase;
  remainingSec?: number;
  error?: string;
  failure?: ApplyFailure;
  callerLane?: string;
  phoneApproval?: PhoneApproval | null;
  /** New look on a wide screen: everyday words, no id, revision or lane. Wording and button style only. */
  plain?: boolean;
  /** True when local read-only cancelled a pending apply before anything was sent. */
  cancelledByReadOnly?: boolean;
  /** The revision the owner reviewed, when it differs from item.proposal.revision. */
  reviewed?: ApplyProposal;
  onApply?: () => void;
  onUndo?: () => void;
  onRevoke?: () => void;
  onReview?: () => void;
  onOpen?: () => void;
  onNotNow?: () => void;
  onSlideActiveChange?: (active: boolean) => void;
};

const FIELD_LABEL: Record<string, string> = {
  title: "Title", summary: "Summary", status: "Status", target: "Target SHA", kind: "Kind", direction: "Direction", curiosity: "Curiosity",
  accountableLead: "Accountable lead", acceptanceScene: "Acceptance scene", completionCondition: "Completion condition", experiment: "Experiment",
  deadline: "Deadline", corrections: "Corrections", assumptions: "Assumptions", comparisons: "Comparisons", dissents: "Dissents", refs: "Refs",
  other: "Other records (outside the promise)",
};
const PLAIN_FIELD_LABEL: Record<string, string> = {
  ...FIELD_LABEL, target: "Exact code version", kind: "Type", direction: "What will be done", curiosity: "What to find out",
  accountableLead: "Who answers for it", acceptanceScene: "What you should see", completionCondition: "Done when", experiment: "What to try",
  comparisons: "Before and after", dissents: "Objections", refs: "Links", other: "Other notes (not part of what you approve)",
};
const plainFieldLabel = (f: string) => f.startsWith("cap:") ? plainCapLabel(f.slice(4)) : PLAIN_FIELD_LABEL[f] ?? f;
const fieldLabel = (f: string) => f.startsWith("cap:") ? `Cap ${f.slice(4)}` : FIELD_LABEL[f] ?? f;

const isShaTerm = (label: string) => label === "Target SHA" || label === "Exact code version";
const shortSha = (value: string) => (/^[0-9a-f]{10,64}$/i.test(value.trim()) ? value.trim().slice(0, 8) : value);

/** Presentational card: all states render from props so they can be tested with fixtures. */
export function ProposalApplyView(props: ProposalApplyViewProps) {
  const { item, owner, readOnly = false, phase = "idle", remainingSec = 0, error, failure = "apply", reviewed, phoneApproval, plain = false, cancelledByReadOnly = false } = props;
  const { proposal, authorizationState: state } = item;
  const laneNote = plain ? "" : laneMismatchNote(props.callerLane, item);
  const stale = isStaleReview(reviewed, proposal);
  const controls = applyControls({
    owner, status: proposal.status, state, hasPromise: !!proposal.promise, needsReview: stale, readOnly, plain,
  });
  const caps = capsText(proposal.promise, plain);
  const direction = promiseDirection(proposal.promise);
  const cut = directionTruncated(proposal.promise);
  const terms = plain ? plainPromiseTerms(proposal) : promiseTerms(proposal);
  const labelOf = plain ? plainFieldLabel : fieldLabel;
  const main = plain ? "mock-b1" : "btn ok";
  const second = plain ? "mock-b2" : "btn ghost";
  const changes = stale && reviewed ? revisionDiff(reviewed, proposal) : [];
  const waiting = phase === "waiting";
  const busy = phase === "waiting" || phase === "sending";
  const phoneConfirm = phoneApproval && controls.apply && !busy && !cut;
  const undo = <button type="button" className={`${plain ? "mock-b2" : "btn warn"} proposal-apply-undo`} data-testid="proposal-apply-undo" onClick={props.onUndo}>Undo</button>;
  const waitTitle = proposal.title?.trim();
  const phoneTitle = waitTitle ? `“${waitTitle}”` : "this proposal";
  const shaLen = phoneApproval ? 8 : 12;
  const undoStatus = <p role="status" className="proposal-apply-wait" data-testid="proposal-apply-wait">
    {phoneApproval ? <>Approving {phoneTitle} in {remainingSec}s.</>
      : plain ? <>Going ahead in {remainingSec}s.</>
        : <>Authorizing {proposal.id} r{proposal.revision} in {remainingSec}s.</>} Undo, or closing this tab, sends nothing.
  </p>;
  const plainWords = plain || Boolean(phoneApproval);
  const toastHost = owner && waiting ? phoneApproval?.undoHost : null;
  const stateLabel = state === "authorized" ? `Authorized r${proposal.buildAuthorization?.revision ?? proposal.revision} ✓`
    : state === "stale" ? `Authorized r${proposal.buildAuthorization?.revision ?? "?"}, now r${proposal.revision}`
    : state === "revoked" ? "Revoked" : "Not authorized";
  return (
    <section className={`proposal-apply-card state-${stale ? "stale" : state}`} data-testid="proposal-apply-card" data-proposal-id={proposal.id}
      data-revision={proposal.revision} aria-label={plain ? `Proposal: ${proposal.title}` : `Proposal ${proposal.id} revision ${proposal.revision}`}>
      <header className="proposal-apply-head">
        <h4 className="proposal-apply-title" title={phoneApproval ? `${proposal.id} r${proposal.revision}` : undefined}>{proposal.title}</h4>
        {!plain && !phoneApproval && <code className="proposal-apply-id" data-testid="proposal-apply-id">{proposal.id} r{proposal.revision}</code>}
      </header>
      {plain ? <p className="proposal-apply-meta muted"><span data-testid="proposal-apply-state">{plainStateLabel(proposal.status, state)}</span></p>
        : <p className="proposal-apply-meta muted">{proposal.status} · <span data-testid="proposal-apply-state">{stateLabel}</span> · lane {item.laneId}</p>}
      {laneNote && <p className="proposal-apply-lane-note muted" data-testid="proposal-apply-lane-note">{laneNote}</p>}
      {proposal.summary && <p className="proposal-apply-summary muted" data-testid="proposal-apply-summary">{proposal.summary}</p>}
      {direction && <p className="proposal-apply-direction" data-testid="proposal-apply-direction">{direction}</p>}
      {cut && <p className="proposal-apply-error" role="alert" data-testid="proposal-apply-cut">{plain ? "This is too long to show in full here. Open it in Proposals and read the whole text before you go ahead."
        : "Direction is too long to show in full. Open it in Proposals to read the whole text before applying."}</p>}
      {caps.length > 0 && <p className="proposal-apply-caps" data-testid="proposal-apply-caps">{plain ? "Limits" : "Caps"}: {caps.join(" · ")}</p>}
      {terms.length > 0 && (
        <dl className="proposal-apply-terms" data-testid="proposal-apply-terms">
          {terms.map((t, i) => {
            const full = phoneApproval && isShaTerm(t.label) ? t.value : "";
            const shown = full ? shortSha(full) : t.value;
            const shortened = Boolean(full && shown !== full);
            return <div key={`${i}:${t.label}`}><dt>{t.label}</dt><dd title={shortened ? full : undefined} data-full-sha={shortened ? full : undefined}>{shown}</dd></div>;
          })}
        </dl>
      )}
      {stale && (
        <div className="proposal-apply-diff" role="alert" data-testid="proposal-apply-diff">
          {plain ? <strong>This changed after you opened it. Read what changed first.</strong>
            : <strong>Changed to r{proposal.revision}, review again (you saw r{reviewed!.revision}{(reviewed!.targetSha ?? "") !== (proposal.targetSha ?? "") ? `, target ${reviewed!.targetSha?.slice(0, shaLen) ?? "none"} → ${proposal.targetSha?.slice(0, shaLen) ?? "none"}` : reviewed!.targetSha ? `, target ${reviewed!.targetSha.slice(0, shaLen)}` : ""}).</strong>}
          {changes.length > 0 ? (
            <ul>{changes.map((c) => (
              <li key={c.field}>{labelOf(c.field)}:
                {c.hunks.map((h, i) => (
                  <div key={i} className="proposal-apply-hunk" data-testid="proposal-apply-hunk">
                    {h.label && <strong className="proposal-apply-hunk-label">{h.label}: </strong>}
                    {h.ws && <em className="proposal-apply-ws">whitespace only </em>}
                    {h.lead && <span className="proposal-apply-ctx">{h.lead}</span>}
                    {h.before && <del>{h.before}</del>}{h.before && h.after && " → "}{h.after && <ins>{h.after}</ins>}
                    {h.tail && <span className="proposal-apply-ctx">{h.tail}</span>}
                  </div>
                ))}
                {!c.complete && <details className="proposal-apply-full" data-testid="proposal-apply-full">
                  <summary>Show full {labelOf(c.field)} comparison</summary>
                  <p><strong>Old:</strong> <span className="proposal-apply-full-old">{c.fullBefore || "(empty)"}</span></p>
                  <p><strong>New:</strong> <span className="proposal-apply-full-new">{c.fullAfter || "(empty)"}</span></p>
                </details>}
              </li>
            ))}</ul>
          ) : <p className="muted" data-testid="proposal-apply-rev-only">{plain ? "It was saved again, but nothing you read here changed." : "Only the revision number changed."}</p>}
        </div>
      )}
      {cancelledByReadOnly
        ? <p role="status" className="proposal-apply-reason" data-testid="proposal-apply-reason">{
            readOnlyCancelReason(state, {
              plainWords,
              revision: proposal.revision,
              authorizedRevision: proposal.buildAuthorization?.revision,
            })
          }</p>
        : controls.reason && <p className="proposal-apply-reason muted" data-testid="proposal-apply-reason">{controls.reason}</p>}
      {owner && waiting && !toastHost && undoStatus}
      {toastHost && createPortal(
        <div className="shell-v2-phone-undo" style={{ "--shell-v2-undo-duration": `${APPLY_DELAY_MS}ms` } as CSSProperties}>
          {undoStatus}{undo}
        </div>, toastHost)}
      {phase === "sending" && <p role="status" className="muted">Sending…</p>}
      {phase === "done" && <p role="status" className="proposal-apply-ok">{plain ? "Approved ✓" : <>Authorized r{proposal.revision} ✓</>}</p>}
      {phase === "error" && error && <ApplyError plain={plain} failure={failure} error={error} />}
      {owner && (
        <div className="proposal-apply-actions">
          {waiting ? (!toastHost && undo) : (
            <>
              {phoneConfirm && props.onApply && props.onNotNow && (
                <div key={`${proposal.id}:${proposal.revision}:${proposal.targetSha ?? ""}`} tabIndex={-1} data-testid="proposal-apply-btn"
                  className="shell-v2-phone-approval" title={`${proposal.id} r${proposal.revision}`}>
                  {phoneApproval.renderConfirm(phoneTitle, props.onApply, props.onNotNow, props.onSlideActiveChange)}
                </div>
              )}
              {!phoneApproval && controls.apply && <button type="button" className={main} data-testid="proposal-apply-btn" disabled={busy || cut}
                onClick={props.onApply}>{plain ? "Go ahead" : <>Apply · {proposal.id} r{proposal.revision}</>}</button>}
              {controls.review && <button type="button" className={main} data-testid="proposal-apply-review"
                onClick={props.onReview}>{plain ? "I have read the changes" : <>Review r{proposal.revision}</>}</button>}
              {controls.revoke && <button type="button" className={second} data-testid="proposal-apply-revoke" disabled={busy}
                onClick={props.onRevoke}>{plain ? "Take it back" : "Revoke"}</button>}
            </>
          )}
          {!waiting && <button type="button" className={plain ? "mock-t" : "btn ghost"} data-testid="proposal-apply-open" onClick={props.onOpen}>Open in Proposals</button>}
          {!waiting && controls.apply && !phoneConfirm && <button type="button" className={second} data-testid="proposal-apply-notnow" onClick={props.onNotNow}>Not now</button>}
        </div>
      )}
    </section>
  );
}

export function ProposalApplyCard({ teamId, laneId, proposalId, onDismiss, onActionable }: {
  teamId: string; laneId?: string; proposalId: string; onDismiss?: () => void;
  /** False once the proposal no longer needs the owner (authorized, or the authorize just landed). Mid-Undo stays true. */
  onActionable?: (actionable: boolean) => void;
}) {
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  const isReadOnly = readOnly || role === "read-only";
  const owner = role === "owner" && !isReadOnly;
  const canAuthorizeNow = () => getDeviceRole() === "owner" && !getLocalReadOnly();
  const phoneApproval = useContext(PhoneProposalApprovalContext);
  const plain = useSkin();
  const [item, setItem] = useState<ApplyItem>();
  const [reviewed, setReviewed] = useState<ApplyProposal>();
  const [phase, setPhase] = useState<ApplyPhase>("idle");
  const [remaining, setRemaining] = useState(Math.ceil(APPLY_DELAY_MS / 1000));
  const [error, setError] = useState("");
  const [failure, setFailure] = useState<ApplyFailure>("apply");
  const [dismissed, setDismissed] = useState(false);
  const [cancelledByReadOnly, setCancelledByReadOnly] = useState(false);
  const win = useRef<ReturnType<typeof createApplyWindow>>(undefined);
  const latest = useRef(createLatest());
  const slidingRef = useRef(false);
  const activityKey = `${teamId}:${proposalId}`;
  const onActivityChange = phoneApproval?.onActivityChange;
  const onActivityChangeRef = useRef(onActivityChange);
  onActivityChangeRef.current = onActivityChange;

  /** Latest-wins: a response from an older request or a previous proposal never touches the card. */
  const load = useCallback(async (): Promise<ApplyItem | undefined> => {
    const live = latest.current.begin();
    const query = new URLSearchParams({ teamId, proposalId });
    const value = await request<ApplyItem>(`proposals/find?${query}`);
    if (!live()) return undefined;
    // A reply without the proposal (a list, or an older server) would crash the render below.
    if (!value?.proposal) throw new Error("Could not load this proposal");
    setItem(value);
    return value;
  }, [teamId, proposalId]);

  useEffect(() => {
    let live = true;
    slidingRef.current = false;
    setError(""); setItem(undefined); setReviewed(undefined); setPhase("idle"); setDismissed(false); setCancelledByReadOnly(false);
    load().then((v) => { if (live && v) setReviewed(v.proposal); },
      (e: Error) => { if (live) { setPhase("error"); setError(e.message); } });
    return () => { live = false; slidingRef.current = false; latest.current.invalidate(); win.current?.dispose(); onActivityChangeRef.current?.(null, activityKey); };
  }, [load, activityKey]);

  useEffect(() => {
    if (!owner && (win.current?.active || slidingRef.current)) {
      slidingRef.current = false;
      win.current?.dispose();
      setPhase("idle");
      if (isReadOnly) setCancelledByReadOnly(true);
    } else if (owner) {
      setCancelledByReadOnly(false);
    }
  }, [owner, isReadOnly]);

  const busy = phase === "waiting" || phase === "sending";
  const onBusyChange = phoneApproval?.onBusyChange;
  useEffect(() => {
    if (!onBusyChange || !busy) return;
    onBusyChange(true);
    return () => onBusyChange(false);
  }, [onBusyChange, busy]);

  const activityFor = useCallback((activityPhase: PhoneApprovalActivity["phase"], target: ApplyItem): PhoneApprovalActivity => {
    const title = target.proposal.title?.trim();
    return {
      key: activityKey,
      label: title ? `“${title}”` : "this proposal",
      state: target.authorizationState,
      phase: activityPhase,
      revision: target.proposal.revision,
      authorizedRevision: target.proposal.buildAuthorization?.revision,
    };
  }, [activityKey]);

  useEffect(() => {
    if (!onActivityChangeRef.current || phase !== "waiting" || !item) return;
    onActivityChangeRef.current(activityFor("waiting", item), activityKey);
    return () => {
      if (!slidingRef.current) onActivityChangeRef.current?.(null, activityKey);
    };
  }, [activityKey, activityFor, phase, item]);

  const onSlideActiveChange = useCallback((active: boolean) => {
    if (active) {
      slidingRef.current = true;
      if (item) onActivityChangeRef.current?.(activityFor("sliding", item), activityKey);
      return;
    }
    if (getLocalReadOnly() || getDeviceRole() === "read-only") return;
    slidingRef.current = false;
    if (phase !== "waiting") onActivityChangeRef.current?.(null, activityKey);
  }, [item, activityFor, activityKey, phase]);

  const actionable = !item || (item.authorizationState !== "authorized" && phase !== "done");
  useEffect(() => { onActionable?.(actionable); }, [actionable]);  // eslint-disable-line react-hooks/exhaustive-deps

  if (dismissed) return null;
  if (!item) return <section className="proposal-apply-card" data-testid="proposal-apply-card" data-proposal-id={proposalId} aria-busy={!error}>
    {error ? <ApplyError plain={plain} failure="load" error={error} /> : <p className="muted" role="status">{plain || phoneApproval ? "Loading this proposal…" : <>Loading {proposalId}…</>}</p>}
  </section>;

  const apply = () => {
    if (!canAuthorizeNow()) {
      if (getLocalReadOnly() || getDeviceRole() === "read-only") {
        slidingRef.current = false;
        setCancelledByReadOnly(true);
      }
      return;
    }
    if (phase === "sending" || win.current?.active) return;
    setFailure("apply");
    setCancelledByReadOnly(false);
    const req = buildAuthorizeRequest(item, reviewed, teamId);
    if (!req.ok) { setPhase("error"); setError(req.error); return; }
    win.current?.dispose();
    let blocked = false;
    let blockedByReadOnly = false;
    win.current = createApplyWindow({
      onTick: setRemaining,
      send: async () => {
        if (!canAuthorizeNow()) {
          blocked = true;
          blockedByReadOnly = getLocalReadOnly() || getDeviceRole() === "read-only";
          return;
        }
        onActivityChangeRef.current?.(null, activityKey);
        setPhase("sending");
        // Bound to the revision the owner reviewed; the server rejects it if the file moved on.
        await post(req.path, req.body);
      },
      onDone: async (result) => {
        if (blocked) {
          setPhase("idle");
          if (blockedByReadOnly) setCancelledByReadOnly(true);
          return;
        }
        if (result.ok) { setPhase("done"); try { await load(); } catch { /* keep the last view */ } return; }
        setPhase("error"); setError(result.error);
        phoneApproval?.onSendError?.(item.proposal.title?.trim() || "this proposal", result.error);
        try { await load(); } catch { /* keep the last view */ }  // surfaces a stale revision as a diff
      },
    });
    setError("");
    if (win.current.start()) {
      setPhase("waiting");
      onActivityChangeRef.current?.(activityFor("waiting", item), activityKey);
    }
  };
  const revoke = async () => {
    if (!canAuthorizeNow() || phase === "sending") return;
    const req = buildRevokeRequest(item, teamId);
    setFailure("revoke");
    setCancelledByReadOnly(false);
    setPhase("sending");
    try { await post(req.path, req.body); }
    catch (e) { setPhase("error"); setError((e as Error).message); return; }
    setPhase("idle");
    try { await load(); } catch { /* revoked; the view refreshes on next load */ }
  };
  return (
    <ProposalApplyView item={item} owner={owner} readOnly={isReadOnly} phase={phase} remainingSec={remaining} error={error} failure={failure} reviewed={reviewed} callerLane={laneId} phoneApproval={phoneApproval} plain={plain} cancelledByReadOnly={cancelledByReadOnly}
      onApply={apply}
      onUndo={() => { if (win.current?.undo()) { setPhase("idle"); setCancelledByReadOnly(false); } }}
      onReview={() => { setReviewed(item.proposal); setPhase("idle"); setError(""); setCancelledByReadOnly(false); }}
      onRevoke={revoke}
      onOpen={() => openBriefEditor({ squadId: teamId, laneId: item.laneId, initialView: "all" })}
      onNotNow={() => { setDismissed(true); onDismiss?.(); }}
      onSlideActiveChange={onSlideActiveChange} />
  );
}
