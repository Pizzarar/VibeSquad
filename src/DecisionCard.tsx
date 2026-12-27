import { createContext, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { chatAskDismissKey, chatDecisionStates, decisionFromEntries, scopedChatAskId, type DecisionOffer } from "./decisionLogic";
import { dismissedVersion, isDecisionDismissed, subscribeDismissed } from "./pinActions";
import { getPaseoState } from "./paseo";
import { AgentContextChip } from "./ContextChip";
import { openDecideAt } from "./decideLink";
import { cleanTitle } from "./ui";
import { ChatProposalApplyCard, focusApplyControl } from "./ChatProposalApplyCard";
import { decisionApplyProposal } from "./proposalChatLogic";
import { findPinForAgent } from "./PinIdeas";
import { useDeviceRole, useLocalReadOnly } from "./userName";

// E2: Overlord escalation in chat. Decide is the ONLY place to answer an ask; everywhere else shows a plain jump row that opens Decide at this ask.
// A proposal's Apply control (applySlot) stays intact in the chat.

type Props = { agentId: string; offer: DecisionOffer; variant?: "pin" | "inline" | "queue"; answered?: boolean; /** false when another card in the timeline already shows this proposal (no two live cards). */ applyCard?: boolean };

export const ChatDecisionContext = createContext<{ hasHeader: boolean; pinnedAnswerId?: string; sticky?: boolean; decisionStates?: ReadonlyMap<string, boolean>; stickyOfferKeys?: ReadonlySet<string> }>({ hasHeader: false });

export function DecisionCard({ agentId, offer, variant = "pin", answered = false, applyCard = true }: Props) {
  const { hasHeader, pinnedAnswerId, sticky, decisionStates, stickyOfferKeys } = useContext(ChatDecisionContext);
  const agent = getPaseoState().agents.get(agentId);
  const pin = findPinForAgent(agentId);
  const agentLabels = (agent?.labels ?? {}) as Record<string, string>;
  const projectScope = pin?.squad.id ?? agentLabels.team ?? "";
  const canonicalId = scopedChatAskId(offer.id, projectScope);
  const dv = useSyncExternalStore(subscribeDismissed, dismissedVersion, dismissedVersion);
  const [hidden, setHidden] = useState(() => isDecisionDismissed(canonicalId, [], { sourceRef: offer.sourceRef }));
  const [full, setFull] = useState(false); // touch has no title tooltip: tapping a pin's one-line question shows all of it
  useEffect(() => {
    setHidden(isDecisionDismissed(canonicalId, [], { sourceRef: offer.sourceRef }));
    setFull(false);
  }, [canonicalId, offer.sourceRef, dv]);
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  const [notNow, setNotNow] = useState(false); // UX R6 m1: "Not now" hid the card; an Apply option brings it back
  const [focusTick, setFocusTick] = useState(0);
  const decisionRef = useRef<HTMLElement>(null);
  const isAnswer = offer.kind === "answer";
  // idea-2697: an "Apply prop-xxxx" option gets the real Apply control, not just a reply. Inline only: the pin above the chat mirrors the same offer, and two live cards would race two 8s windows.
  const applyId = isAnswer || variant === "pin" || !applyCard ? null : decisionApplyProposal(offer);
  const pendingFocus = useRef<(() => void) | undefined>(undefined);
  const revealApply = (id: string) => {
    pendingFocus.current?.();
    const stop = focusApplyControl(id, decisionRef.current?.closest(".drawer, .phone-cockpit") ?? document);
    pendingFocus.current = stop ?? undefined;
  };
  useEffect(() => { if (focusTick && applyId) revealApply(applyId); }, [focusTick]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => pendingFocus.current?.(), []);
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
  const applyTeam = applyId ? pin?.squad.id : undefined;
  const canAnswer = role === "owner" && !readOnly;
  const applySlot = canAnswer && applyId && applyTeam && !notNow &&
    <div className="decision-apply-slot" data-testid="decision-apply-slot" data-proposal-id={applyId}><ChatProposalApplyCard key={applyId} teamId={applyTeam} proposalId={applyId} onDismiss={() => setNotNow(true)} /></div>;
  // Keep the reopen host on both sticky-slot and full inline cards so View/Apply chips can reopen after "Not now".
  const applyHost = applyId ? <div ref={setReopenHost} style={{ display: "contents" }} data-proposal-id={applyId} data-reopen-apply={notNow || undefined}>{applySlot}</div> : null;
  const offerKey = chatAskDismissKey(offer.id, offer.sourceRef);
  const inStickyStack = stickyOfferKeys ? stickyOfferKeys.has(offerKey) : decisionStates?.has(offerKey);
  if (variant === "inline" && sticky && decisionStates?.has(offerKey)) {
    if (answered || hidden) {
      return <div className="dc-question-source" data-testid="decision-card-history">
        <p className="dc-summary">{offer.summary}</p>
        {offer.decides && <p className="dc-decides">{offer.decides}</p>}
        <span className="muted">Answered</span>
      </div>;
    }
    if (inStickyStack) {
      return applyHost;
    }
  }
  if (variant === "inline" && (answered || hidden)) {
    return <div className="dc-question-source" data-testid="decision-card-history">
      <p className="dc-summary">{offer.summary}</p>
      {offer.decides && <p className="dc-decides">{offer.decides}</p>}
      {answered && <span className="muted">Answered</span>}
    </div>;
  }
  if (variant === "inline" && isAnswer && pinnedAnswerId === offer.id) {
    return <div className="dc-question-source">
      <p className="dc-summary">{offer.summary}</p>
      {offer.decides && <p className="dc-decides">{offer.decides}</p>}
    </div>;
  }
  if (hidden) return null;
  const compactPin = isAnswer && variant === "pin";

  return (
    <section
      ref={decisionRef}
      className={`decision-card ${variant} boring-decision-card boring-decision-compact${isAnswer ? " dc-answer" : ""}${compactPin ? " dc-compact-pin" : ""}${full ? " dc-full" : ""}`}
      data-testid={`decision-card-${variant}`}
      data-ask-id={canonicalId}
      aria-label="Overlord decision"
    >
      {agent && !hasHeader && <AgentContextChip agent={agent} />}
      <p
        className="dc-summary boring-decision-ask"
        data-testid="decision-summary"
        title={offer.summary}
        onClick={variant === "pin" ? () => setFull(v => !v) : undefined}
      >
        {offer.summary}
      </p>
      <button
        type="button"
        className="boring-decision-pill-preset"
        data-testid={`decision-jump-${canonicalId}`}
        onClick={() => {
          const projectId = projectScope;
          const projectName = pin?.squad.name || projectId || "Chat";
          const laneLabel = agentLabels.lane && agentLabels.lane !== "hub" && agentLabels.lane !== "riffbot" ? agentLabels.lane : undefined;
          const agentTitle = agent?.title ? cleanTitle(agent.title) : "Chat";
          openDecideAt(canonicalId, { agentId, agentTitle, projectId, projectName, laneLabel, offer: { ...offer, id: canonicalId } });
        }}
      >
        Open in Decide ↗
      </button>
      {!compactPin && offer.decides && <p className="dc-decides" data-testid="decision-decides">{offer.decides}</p>}
      {applyHost}
    </section>
  );
}

/** Pin the latest decision or an unanswered question above the chat. */
export function usePinnedDecision(agentId: string, entries: Parameters<typeof decisionFromEntries>[1], pin: boolean) {
  useSyncExternalStore(subscribeDismissed, dismissedVersion, dismissedVersion);
  const agent = getPaseoState().agents.get(agentId);
  const projectScope = findPinForAgent(agentId)?.squad.id ?? ((agent?.labels ?? {}) as Record<string, string>).team ?? "";
  return pin ? decisionFromEntries(agentId, entries, (id, sourceRef) => isDecisionDismissed(scopedChatAskId(id, projectScope), [], { sourceRef })) : null;
}

export type ChatDecisionState = ReturnType<typeof chatDecisionStates>[number];
const noDecisions: ChatDecisionState[] = [];

export function useChatDecisions(agentId: string, entries: Parameters<typeof chatDecisionStates>[1], enabled = true, projectScope?: string) {
  const version = useSyncExternalStore(subscribeDismissed, dismissedVersion, dismissedVersion);
  const agent = getPaseoState().agents.get(agentId);
  const scope = projectScope ?? findPinForAgent(agentId)?.squad.id ?? ((agent?.labels ?? {}) as Record<string, string>).team ?? "";
  return useMemo(() => enabled ? chatDecisionStates(agentId, entries, (id, sourceRef) => isDecisionDismissed(scopedChatAskId(id, scope), [], { sourceRef })) : noDecisions,
    [agentId, entries, enabled, version, scope]);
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
