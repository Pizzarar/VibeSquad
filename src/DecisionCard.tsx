import { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { alternativeText, approvalText, chatDecisionStates, decisionFromEntries, type DecisionOffer } from "./decisionLogic";
import { dismissDecision, dismissedVersion, isDecisionDismissed, subscribeDismissed } from "./pinActions";
import { clearNeedsYou, getPaseoState, sendMessage } from "./paseo";
import { AgentContextChip } from "./ContextChip";
import { openContextAnswer } from "./chatContext";
import { messageSource } from "./contextChipLogic";
import { openBuddy } from "./phoneCockpitLogic";
import { ChatProposalApplyCard, focusApplyControl } from "./ChatProposalApplyCard";
import { applyProposalIn, decisionApplyProposal } from "./proposalChatLogic";
import { findPinForAgent } from "./PinIdeas";
import { openRailNeed } from "./shellV2CockpitNeeds";
import { getDeviceRole, getLocalReadOnly, useDeviceRole, useLocalReadOnly } from "./userName";
import { ownerNeedsYouOf } from "../server/token-flag-text.mjs";

// E2: one-tap Overlord escalation. "pin" sits above the Overlord chat on the phone; "inline" replaces the raw fence in the Timeline.
// Both share one dismissal id, so acting on either hides both (and on every device, via the dismissed-cards store).

type Props = { agentId: string; offer: DecisionOffer; variant?: "pin" | "inline" | "queue"; answered?: boolean; /** Shell v2 Direction: keep the decision and its context, but answer in the right rail. */ answerInRail?: boolean; /** false when another card in the timeline already shows this proposal (no two live cards). */ applyCard?: boolean };

export const ChatDecisionContext = createContext<{ hasHeader: boolean; pinnedAnswerId?: string; sticky?: boolean; decisionStates?: ReadonlyMap<string, boolean> }>({ hasHeader: false });

const pendingDecisions = new Set<string>();
const mayAnswer = () => getDeviceRole() === "owner" && !getLocalReadOnly();

async function sendAndClear(agentId: string, text: string): Promise<void> {
  await sendMessage(agentId, text);
  const agent = getPaseoState().agents.get(agentId);
  // idea-2821: shared owner needs-you reader (snoozed included); a lead token flag is never cleared by this unpinned write.
  if (agent && ownerNeedsYouOf(agent)) await clearNeedsYou(agent, { optimistic: true }).catch(() => undefined);
}

export function DecisionCard({ agentId, offer, variant = "pin", answered = false, applyCard = true, answerInRail = false }: Props) {
  const { hasHeader, pinnedAnswerId, sticky, decisionStates } = useContext(ChatDecisionContext);
  const dv = useSyncExternalStore(subscribeDismissed, dismissedVersion, dismissedVersion);
  const [hidden, setHidden] = useState(() => isDecisionDismissed(offer.id));
  const [open, setOpen] = useState(false);
  const [full, setFull] = useState(false); // touch has no title tooltip: tapping a pin's one-line question shows all of it
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  useEffect(() => {
    setHidden(isDecisionDismissed(offer.id));
    setOpen(false);
    setFull(false);
    setErr("");
    setMissing("");
  }, [offer.id, dv]);
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  const [notNow, setNotNow] = useState(false); // UX R6 m1: "Not now" hid the card; an Apply option brings it back
  const [focusTick, setFocusTick] = useState(0);
  const decisionRef = useRef<HTMLElement>(null);
  const agent = getPaseoState().agents.get(agentId);
  const isAnswer = offer.kind === "answer";
  // idea-2697: an "Apply prop-xxxx" option gets the real Apply control, not just a reply. Inline only: the pin above the chat mirrors the same offer, and two live cards would race two 8s windows.
  const applyId = isAnswer || variant === "pin" || !applyCard ? null : decisionApplyProposal(offer);
  const [missing, setMissing] = useState(""); // rework 4 M1: an Apply option with no card on the page says so, never a dead tap
  const pendingFocus = useRef<(() => void) | undefined>(undefined);
  // M2: an Apply option never replies or dismisses; it brings the real Apply control for the SAME proposal into view (focusApplyControl).
  const revealApply = (id: string) => {
    pendingFocus.current?.();
    const stop = focusApplyControl(id, decisionRef.current?.closest(".drawer, .phone-cockpit") ?? document);
    pendingFocus.current = stop ?? undefined;
    setMissing(stop ? "" : id);
  };
  useEffect(() => { if (focusTick && applyId) revealApply(applyId); }, [focusTick]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => pendingFocus.current?.(), []);
  // A short docked stack scrolls: bring the card whose options just opened into its view.
  useLayoutEffect(() => {
    const card = decisionRef.current;
    const body = open && variant === "pin" ? card?.closest(".decision-sticky-body") : null;
    if (card && body) {
      const [c, b] = [card.getBoundingClientRect(), body.getBoundingClientRect()];
      if (c.bottom > b.bottom || c.top < b.top) body.scrollTop += c.top - b.top;
    }
  }, [open, variant]);
  // Sticky mode keeps only the Apply slot in the transcript. After "Not now" the docked pin's Apply option reopens it through the same vs:reopen-apply event the promise fence uses (focusApplyControl).
  // The host is state, not a ref object: it unmounts while applyId is empty or the decision is answered, and the listener must follow the new node (idea-3257).
  const [reopenHost, setReopenHost] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!notNow || !reopenHost) return;
    const reopen = () => { setNotNow(false); setFocusTick(t => t + 1); };
    reopenHost.addEventListener("vs:reopen-apply", reopen);
    return () => reopenHost.removeEventListener("vs:reopen-apply", reopen);
  }, [notNow, reopenHost]);
  // Every hook is above this line: an early return below a hook is React #300 (test/desk-apply-a3-chat.test.mjs).
  const applyTeam = applyId ? findPinForAgent(agentId)?.squad.id : undefined;
  const canAnswer = role === "owner" && !readOnly;
  const applySlot = canAnswer && applyId && applyTeam && !notNow &&
    <div className="decision-apply-slot" data-testid="decision-apply-slot" data-proposal-id={applyId}><ChatProposalApplyCard key={applyId} teamId={applyTeam} proposalId={applyId} onDismiss={() => setNotNow(true)} /></div>;
  if (variant === "inline" && sticky && decisionStates?.has(offer.id)) {
    if (answered || hidden) {
      return <div className="dc-question-source" data-testid="decision-card-history">
        <p className="dc-summary">{offer.summary}</p>
        {offer.decides && <p className="dc-decides">{offer.decides}</p>}
        <span className="muted">Answered</span>
      </div>;
    }
    return applyId ? <div ref={setReopenHost} style={{ display: "contents" }} data-proposal-id={applyId} data-reopen-apply={notNow || undefined}>{applySlot}</div> : null;
  }
  if (variant === "inline" && isAnswer && (answered || hidden || pinnedAnswerId === offer.id)) {
    return <div className="dc-question-source">
      <p className="dc-summary">{offer.summary}</p>
      {offer.decides && <p className="dc-decides">{offer.decides}</p>}
    </div>;
  }
  if (hidden) return null;
  const compactPin = isAnswer && variant === "pin";
  const showApply = (id: string) => { if (id === applyId && notNow) { setNotNow(false); setFocusTick(t => t + 1); } else revealApply(id); };
  const onOption = (text: string, send: () => void) => {
    const id = applyProposalIn(text);
    if (!id) { send(); return; }
    // Fold the options first: the transcript gets their height back, and the Apply control must be centered in that final layout (idea-3238).
    if (variant === "pin") flushSync(() => setOpen(false));
    showApply(id);
  };
  const act = async (text: string) => {
    if (!mayAnswer() || pendingDecisions.has(offer.id) || isDecisionDismissed(offer.id)) return;
    pendingDecisions.add(offer.id);
    setBusy(true);
    setErr("");
    try {
      await sendAndClear(agentId, text);
      dismissDecision(offer.id);
      setHidden(true);
    } catch (e) {
      setErr(`Could not send: ${(e as Error)?.message ?? e}`);
    } finally {
      pendingDecisions.delete(offer.id);
      setBusy(false);
    }
  };
  const dismiss = () => {
    if (!mayAnswer() || pendingDecisions.has(offer.id)) return;
    dismissDecision(offer.id);
    setHidden(true);
  };
  const answerInContext = () => {
    if (!mayAnswer()) return;
    const origin = messageSource(offer.sourceRef)?.agentId ?? agentId;
    openContextAnswer({
      agentId: origin,
      question: offer.summary,
      sourceRef: offer.sourceRef,
      send: async text => {
        if (!mayAnswer() || pendingDecisions.has(offer.id) || isDecisionDismissed(offer.id)) {
          throw new Error("This decision is no longer available to answer.");
        }
        pendingDecisions.add(offer.id);
        try {
          await sendAndClear(origin, text);
          dismissDecision(offer.id);
        } finally {
          pendingDecisions.delete(offer.id);
        }
      },
    });
  };
  const replyMyself = () => {
    const chat = document.getElementById("shell-v2-overlord-chat");
    const composer = () => (chat ?? document).querySelector<HTMLTextAreaElement>(".composer-row textarea");
    // In the cockpit rail the chat may be hidden: reopen it first, then focus the composer once it is laid out.
    const reopen = chat?.querySelector<HTMLButtonElement>(':scope > header button[aria-expanded="false"]');
    if (reopen) {
      reopen.click();
      requestAnimationFrame(() => composer()?.focus());
      return;
    }
    composer()?.focus();
  };

  return (
    <section ref={decisionRef} className={`decision-card ${variant}${isAnswer ? " dc-answer" : ""}${compactPin ? " dc-compact-pin" : ""}${full ? " dc-full" : ""}`} data-testid={`decision-card-${variant}`} aria-label="Overlord decision">
      {agent && !hasHeader && <AgentContextChip agent={agent} />}
      <p className="dc-summary" data-testid="decision-summary" title={compactPin ? offer.summary : undefined}
        onClick={variant === "pin" ? () => setFull(v => !v) : undefined}>{offer.summary}</p>
      {!compactPin && offer.decides && <p className="dc-decides" data-testid="decision-decides">{offer.decides}</p>}
      {canAnswer && answerInRail && <div className="dc-actions">
        <a href="#shell-v2-overlord-chat" className="btn dc-primary" data-testid="decision-answer-in-rail"
          onClick={event => { event.preventDefault(); openRailNeed(offer.id); }}>Answer in the right rail</a>
      </div>}
      {canAnswer && !answerInRail && <div className="dc-actions">
        {isAnswer ? (
          <>
            <button type="button" className="btn dc-primary" title={offer.summary} onClick={answerInContext}>Answer<span className="dc-long"> in context</span></button>
            <button type="button" className="btn ghost small dc-dismiss" aria-label="Dismiss" onClick={dismiss}><span className="dc-long">Dismiss</span></button>
          </>
        ) : <>
          <button type="button" className="btn dc-primary" data-testid="decision-do" title={`Do obvious fix: ${offer.action}`} disabled={busy} onClick={() => onOption(offer.action, () => void act(approvalText(offer)))}>
            ✓ Do obvious fix: {offer.action}
          </button>
          {variant !== "queue" && offer.riffLane && (
            <button type="button" className="btn dc-riff" data-testid="decision-riff" onClick={() => openBuddy(offer.riffLane!)}>
              Riff with @{offer.riffLane} Buddy →
            </button>
          )}
          <button type="button" className="btn ghost small dc-more" data-testid="decision-more" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {open ? "▴" : "▾"} <span className="dc-long">Worse / other </span>options ({offer.alternatives.length})
          </button>
          {open && (
            <div className="dc-alts" data-testid="decision-alts">
              {offer.alternatives.map((a) => (
                <button key={a} type="button" className="btn dc-alt" title={a} disabled={busy} onClick={() => onOption(a, () => void act(alternativeText(a)))}>
                  {a}
                </button>
              ))}
              {variant !== "queue" && <button type="button" className="btn ghost dc-alt" data-testid="decision-reply" onClick={replyMyself}>
                Reply myself…
              </button>}
              <button type="button" className="btn ghost small dc-alt" data-testid="decision-dismiss" onClick={dismiss}>
                Dismiss
              </button>
            </div>
          )}
        </>}
      </div>}
      {applySlot}
      {missing && <div className="dc-note" role="status" data-testid="decision-apply-missing">No Apply card for {missing} on screen. Open it from its Apply chip or from Proposals.</div>}
      {err && <div className="dc-err" role="alert">{err}</div>}
    </section>
  );
}

/** Pin the latest decision or an unanswered question above the chat. */
export function usePinnedDecision(agentId: string, entries: Parameters<typeof decisionFromEntries>[1], pin: boolean) {
  useSyncExternalStore(subscribeDismissed, dismissedVersion, dismissedVersion);
  return pin ? decisionFromEntries(agentId, entries, isDecisionDismissed) : null;
}

export type ChatDecisionState = ReturnType<typeof chatDecisionStates>[number];
const noDecisions: ChatDecisionState[] = [];

export function useChatDecisions(agentId: string, entries: Parameters<typeof chatDecisionStates>[1], enabled = true) {
  const version = useSyncExternalStore(subscribeDismissed, dismissedVersion, dismissedVersion);
  return useMemo(() => enabled ? chatDecisionStates(agentId, entries, isDecisionDismissed) : noDecisions,
    [agentId, entries, enabled, version]);
}

export function DecisionStickyStack({ agentId, offers, focus }: {
  agentId: string;
  offers: readonly DecisionOffer[];
  focus?: { id: string };
}) {
  const [collapsed, setCollapsed] = useState(false);
  const bodyId = useId();
  const target = useRef<HTMLDivElement>(null);
  const focused = useRef<typeof focus>(undefined);
  const open = !collapsed || Boolean(focus && focused.current !== focus);
  useLayoutEffect(() => {
    if (!focus || focused.current === focus || !target.current) return;
    focused.current = focus;
    setCollapsed(false);
    target.current.focus();
  }, [focus, offers, open]);

  if (!offers.length) return null;
  return <section className="decision-sticky-stack" data-testid="decision-sticky-stack" aria-label="Chat decisions">
    <button type="button" className="btn ghost decision-sticky-toggle" data-testid="decision-sticky-toggle"
      aria-expanded={open} aria-controls={bodyId} onClick={() => setCollapsed(open)}>
      <span aria-hidden="true">{open ? "▾" : "▸"}</span> <span className="dc-long">Decisions</span>
      <span className="badge" data-testid="decision-sticky-count">{offers.length}</span>
    </button>
    <div id={bodyId} className="decision-sticky-body" hidden={!open}>
      {offers.map(offer => <div key={offer.id} ref={focus?.id === offer.id ? target : undefined} tabIndex={-1}>
        <DecisionCard agentId={agentId} offer={offer} variant="pin" />
      </div>)}
    </div>
  </section>;
}
