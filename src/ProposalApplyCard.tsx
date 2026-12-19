import { createContext, useCallback, useContext, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useDeviceRole } from "./userName";
import { openBriefEditor } from "./pinActions";
import {
  applyControls, buildAuthorizeRequest, buildRevokeRequest, capsText, clip, createApplyWindow, createLatest, directionTruncated, isStaleReview, laneMismatchNote, promiseDirection, promiseTerms, revisionDiff, APPLY_DELAY_MS,
  type ApplyItem, type ApplyProposal,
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

type PhoneApproval = {
  undoHost: HTMLElement | null;
  renderConfirm: (label: string, onApply: () => void, onCancel: () => void) => ReactNode;
};

export const PhoneProposalApprovalContext = createContext<PhoneApproval | null>(null);

export type ProposalApplyViewProps = {
  item: ApplyItem;
  owner: boolean;
  phase?: ApplyPhase;
  remainingSec?: number;
  error?: string;
  callerLane?: string;
  phoneApproval?: PhoneApproval | null;
  /** The revision the owner reviewed, when it differs from item.proposal.revision. */
  reviewed?: ApplyProposal;
  onApply?: () => void;
  onUndo?: () => void;
  onRevoke?: () => void;
  onReview?: () => void;
  onOpen?: () => void;
  onNotNow?: () => void;
};

const FIELD_LABEL: Record<string, string> = {
  title: "Title", summary: "Summary", status: "Status", target: "Target SHA", kind: "Kind", direction: "Direction", curiosity: "Curiosity",
  accountableLead: "Accountable lead", acceptanceScene: "Acceptance scene", completionCondition: "Completion condition", experiment: "Experiment",
  deadline: "Deadline", corrections: "Corrections", assumptions: "Assumptions", comparisons: "Comparisons", dissents: "Dissents", refs: "Refs",
  other: "Other records (outside the promise)",
};
const fieldLabel = (f: string) => f.startsWith("cap:") ? `Cap ${f.slice(4)}` : FIELD_LABEL[f] ?? f;

/** Presentational card: all states render from props so they can be tested with fixtures. */
export function ProposalApplyView(props: ProposalApplyViewProps) {
  const { item, owner, phase = "idle", remainingSec = 0, error, reviewed, phoneApproval } = props;
  const { proposal, authorizationState: state } = item;
  const laneNote = laneMismatchNote(props.callerLane, item);
  const stale = isStaleReview(reviewed, proposal);
  const controls = applyControls({
    owner, status: proposal.status, state, hasPromise: !!proposal.promise, needsReview: stale,
  });
  const caps = capsText(proposal.promise);
  const direction = promiseDirection(proposal.promise);
  const cut = directionTruncated(proposal.promise);
  const terms = promiseTerms(proposal);
  const changes = stale && reviewed ? revisionDiff(reviewed, proposal) : [];
  const waiting = phase === "waiting";
  const busy = phase === "waiting" || phase === "sending";
  const phoneConfirm = phoneApproval && controls.apply && !busy && !cut;
  const undo = <button type="button" className="btn warn proposal-apply-undo" data-testid="proposal-apply-undo" onClick={props.onUndo}>Undo</button>;
  const undoStatus = <p role="status" className="proposal-apply-wait" data-testid="proposal-apply-wait">
    Authorizing {proposal.id} r{proposal.revision} in {remainingSec}s. Undo, or closing this tab, sends nothing.
  </p>;
  const toastHost = owner && waiting ? phoneApproval?.undoHost : null;
  const stateLabel = state === "authorized" ? `Authorized r${proposal.buildAuthorization?.revision ?? proposal.revision} ✓`
    : state === "stale" ? `Authorized r${proposal.buildAuthorization?.revision ?? "?"}, now r${proposal.revision}`
    : state === "revoked" ? "Revoked" : "Not authorized";
  return (
    <section className={`proposal-apply-card state-${stale ? "stale" : state}`} data-testid="proposal-apply-card" data-proposal-id={proposal.id}
      data-revision={proposal.revision} aria-label={`Proposal ${proposal.id} revision ${proposal.revision}`}>
      <header className="proposal-apply-head">
        <h4 className="proposal-apply-title">{proposal.title}</h4>
        <code className="proposal-apply-id" data-testid="proposal-apply-id">{proposal.id} r{proposal.revision}</code>
      </header>
      <p className="proposal-apply-meta muted">{proposal.status} · <span data-testid="proposal-apply-state">{stateLabel}</span> · lane {item.laneId}</p>
      {laneNote && <p className="proposal-apply-lane-note muted" data-testid="proposal-apply-lane-note">{laneNote}</p>}
      {proposal.summary && <p className="proposal-apply-summary muted" data-testid="proposal-apply-summary">{proposal.summary}</p>}
      {direction && <p className="proposal-apply-direction" data-testid="proposal-apply-direction">{direction}</p>}
      {cut && <p className="proposal-apply-error" role="alert" data-testid="proposal-apply-cut">Direction is too long to show in full. Open it in Proposals to read the whole text before applying.</p>}
      {caps.length > 0 && <p className="proposal-apply-caps" data-testid="proposal-apply-caps">Caps: {caps.join(" · ")}</p>}
      {terms.length > 0 && (
        <dl className="proposal-apply-terms" data-testid="proposal-apply-terms">
          {terms.map((t) => <div key={t.label}><dt>{t.label}</dt><dd>{t.value}</dd></div>)}
        </dl>
      )}
      {stale && (
        <div className="proposal-apply-diff" role="alert" data-testid="proposal-apply-diff">
          <strong>Changed to r{proposal.revision}, review again (you saw r{reviewed!.revision}{(reviewed!.targetSha ?? "") !== (proposal.targetSha ?? "") ? `, target ${reviewed!.targetSha?.slice(0, 12) ?? "none"} → ${proposal.targetSha?.slice(0, 12) ?? "none"}` : reviewed!.targetSha ? `, target ${reviewed!.targetSha.slice(0, 12)}` : ""}).</strong>
          {changes.length > 0 ? (
            <ul>{changes.map((c) => (
              <li key={c.field}>{fieldLabel(c.field)}:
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
                  <summary>Show full {fieldLabel(c.field)} comparison</summary>
                  <p><strong>Old:</strong> <span className="proposal-apply-full-old">{c.fullBefore || "(empty)"}</span></p>
                  <p><strong>New:</strong> <span className="proposal-apply-full-new">{c.fullAfter || "(empty)"}</span></p>
                </details>}
              </li>
            ))}</ul>
          ) : <p className="muted" data-testid="proposal-apply-rev-only">Only the revision number changed.</p>}
        </div>
      )}
      {controls.reason && <p className="proposal-apply-reason muted" data-testid="proposal-apply-reason">{controls.reason}</p>}
      {waiting && !toastHost && undoStatus}
      {toastHost && createPortal(
        <div className="shell-v2-phone-undo" style={{ "--shell-v2-undo-duration": `${APPLY_DELAY_MS}ms` } as CSSProperties}>
          {undoStatus}{undo}
        </div>, toastHost)}
      {phase === "sending" && <p role="status" className="muted">Sending…</p>}
      {phase === "done" && <p role="status" className="proposal-apply-ok">Authorized r{proposal.revision} ✓</p>}
      {phase === "error" && error && <p role="alert" className="proposal-apply-error">{clip(error, 200)}</p>}
      {owner && (
        <div className="proposal-apply-actions">
          {waiting ? (!toastHost && undo) : (
            <>
              {phoneConfirm && props.onApply && props.onNotNow && (
                <div key={`${proposal.id}:${proposal.revision}:${proposal.targetSha ?? ""}`} tabIndex={-1} data-testid="proposal-apply-btn" className="shell-v2-phone-approval">
                  {phoneApproval.renderConfirm(`${proposal.id} r${proposal.revision}`, props.onApply, props.onNotNow)}
                </div>
              )}
              {!phoneApproval && controls.apply && <button type="button" className="btn ok" data-testid="proposal-apply-btn" disabled={busy || cut}
                onClick={props.onApply}>Apply · {proposal.id} r{proposal.revision}</button>}
              {controls.review && <button type="button" className="btn ok" data-testid="proposal-apply-review"
                onClick={props.onReview}>Review r{proposal.revision}</button>}
              {controls.revoke && <button type="button" className="btn ghost" data-testid="proposal-apply-revoke" disabled={busy}
                onClick={props.onRevoke}>Revoke</button>}
            </>
          )}
          {!waiting && <button type="button" className="btn ghost" data-testid="proposal-apply-open" onClick={props.onOpen}>Open in Proposals</button>}
          {!waiting && controls.apply && !phoneConfirm && <button type="button" className="btn ghost" data-testid="proposal-apply-notnow" onClick={props.onNotNow}>Not now</button>}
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
  const owner = useDeviceRole() === "owner";
  const phoneApproval = useContext(PhoneProposalApprovalContext);
  const [item, setItem] = useState<ApplyItem>();
  const [reviewed, setReviewed] = useState<ApplyProposal>();
  const [phase, setPhase] = useState<ApplyPhase>("idle");
  const [remaining, setRemaining] = useState(Math.ceil(APPLY_DELAY_MS / 1000));
  const [error, setError] = useState("");
  const [dismissed, setDismissed] = useState(false);
  const win = useRef<ReturnType<typeof createApplyWindow>>(undefined);
  const latest = useRef(createLatest());

  /** Latest-wins: a response from an older request or a previous proposal never touches the card. */
  const load = useCallback(async (): Promise<ApplyItem | undefined> => {
    const live = latest.current.begin();
    const query = new URLSearchParams({ teamId, proposalId });
    const value = await request<ApplyItem>(`proposals/find?${query}`);
    if (!live()) return undefined;
    setItem(value);
    return value;
  }, [teamId, proposalId]);

  useEffect(() => {
    let live = true;
    setError(""); setItem(undefined); setReviewed(undefined); setPhase("idle"); setDismissed(false);
    load().then((v) => { if (live && v) setReviewed(v.proposal); },
      (e: Error) => { if (live) { setPhase("error"); setError(e.message); } });
    return () => { live = false; latest.current.invalidate(); win.current?.dispose(); };
  }, [load]);

  const actionable = !item || (item.authorizationState !== "authorized" && phase !== "done");
  useEffect(() => { onActionable?.(actionable); }, [actionable]);  // eslint-disable-line react-hooks/exhaustive-deps

  if (dismissed) return null;
  if (!item) return <section className="proposal-apply-card" data-testid="proposal-apply-card" data-proposal-id={proposalId} aria-busy={!error}>
    {error ? <p role="alert" className="proposal-apply-error">{clip(error, 200)}</p> : <p className="muted" role="status">Loading {proposalId}…</p>}
  </section>;

  const apply = () => {
    if (!owner || phase === "sending" || win.current?.active) return;
    const req = buildAuthorizeRequest(item, reviewed, teamId);
    if (!req.ok) { setPhase("error"); setError(req.error); return; }
    win.current?.dispose();
    win.current = createApplyWindow({
      onTick: setRemaining,
      send: async () => {
        setPhase("sending");
        // Bound to the revision the owner reviewed; the server rejects it if the file moved on.
        await post(req.path, req.body);
      },
      onDone: async (result) => {
        if (result.ok) { setPhase("done"); try { await load(); } catch { /* keep the last view */ } return; }
        setPhase("error"); setError(result.error);
        try { await load(); } catch { /* keep the last view */ }  // surfaces a stale revision as a diff
      },
    });
    setError("");
    if (win.current.start()) setPhase("waiting");
  };
  const revoke = async () => {
    const req = buildRevokeRequest(item, teamId);
    setPhase("sending");
    try { await post(req.path, req.body); }
    catch (e) { setPhase("error"); setError((e as Error).message); return; }
    setPhase("idle");
    try { await load(); } catch { /* revoked; the view refreshes on next load */ }
  };
  return (
    <ProposalApplyView item={item} owner={owner} phase={phase} remainingSec={remaining} error={error} reviewed={reviewed} callerLane={laneId} phoneApproval={phoneApproval}
      onApply={apply}
      onUndo={() => { if (win.current?.undo()) setPhase("idle"); }}
      onReview={() => { setReviewed(item.proposal); setPhase("idle"); setError(""); }}
      onRevoke={revoke}
      onOpen={() => openBriefEditor({ squadId: teamId, laneId: item.laneId, initialView: "all" })}
      onNotNow={() => { setDismissed(true); onDismiss?.(); }} />
  );
}
