import { createContext, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { alternativeText, approvalText, decisionFromEntries, type DecisionOffer } from "./decisionLogic";
import { dismissDecision, dismissedVersion, isDecisionDismissed, subscribeDismissed } from "./pinActions";
import { clearNeedsYou, getPaseoState, sendMessage } from "./paseo";
import { AgentContextChip } from "./ContextChip";
import { openContextAnswer } from "./chatContext";
import { messageSource } from "./contextChipLogic";
import { openBuddy } from "./phoneCockpitLogic";
import { createSendLock, tryAcquire } from "./sendGuard";
import { useDeviceRole, useLocalReadOnly } from "./userName";
import { ownerNeedsYouOf } from "../server/token-flag-text.mjs";

// E2: one-tap Overlord escalation. "pin" sits above the Overlord chat on the phone; "inline" replaces the raw fence in the Timeline.
// Both share one dismissal id, so acting on either hides both (and on every device, via the dismissed-cards store).

type Props = { agentId: string; offer: DecisionOffer; variant?: "pin" | "inline"; answered?: boolean };

export const ChatDecisionContext = createContext<{ hasHeader: boolean; pinnedAnswerId?: string }>({ hasHeader: false });

async function sendAndClear(agentId: string, text: string): Promise<void> {
  await sendMessage(agentId, text);
  const agent = getPaseoState().agents.get(agentId);
  // idea-2821: shared owner needs-you reader (snoozed included); a lead token flag is never cleared by this unpinned write.
  if (agent && ownerNeedsYouOf(agent)) await clearNeedsYou(agent, { optimistic: true }).catch(() => undefined);
}

export function DecisionCard({ agentId, offer, variant = "pin", answered = false }: Props) {
  const { hasHeader, pinnedAnswerId } = useContext(ChatDecisionContext);
  const dv = useSyncExternalStore(subscribeDismissed, dismissedVersion);
  const [hidden, setHidden] = useState(() => isDecisionDismissed(offer.id));
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const lock = useRef(createSendLock()); // state is stale within one frame; a double-tap must not send twice
  const [err, setErr] = useState("");
  useEffect(() => {
    setHidden(isDecisionDismissed(offer.id));
    setOpen(false);
    setErr("");
  }, [offer.id, dv]);
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  const agent = getPaseoState().agents.get(agentId);
  const isAnswer = offer.kind === "answer";
  if (variant === "inline" && isAnswer && (answered || hidden || pinnedAnswerId === offer.id)) {
    return <div className="dc-question-source">
      <p className="dc-summary">{offer.summary}</p>
      {offer.decides && <p className="dc-decides">{offer.decides}</p>}
    </div>;
  }
  if (hidden) return null;
  const compactPin = isAnswer && variant === "pin";

  const act = async (text: string) => {
    if (!tryAcquire(lock.current)) return;
    setBusy(true);
    setErr("");
    try {
      await sendAndClear(agentId, text);
      dismissDecision(offer.id);
      setHidden(true);
    } catch (e) {
      setErr(`Could not send: ${(e as Error)?.message ?? e}`);
    } finally {
      lock.current.held = false;
      setBusy(false);
    }
  };
  const answerInContext = () => {
    const origin = messageSource(offer.sourceRef)?.agentId ?? agentId;
    openContextAnswer({
      agentId: origin,
      question: offer.summary,
      sourceRef: offer.sourceRef,
      send: async text => {
        await sendAndClear(origin, text);
        dismissDecision(offer.id);
      },
    });
  };
  const replyMyself = () => document.querySelector<HTMLTextAreaElement>(".composer-row textarea")?.focus();

  return (
    <section className={`decision-card ${variant}${isAnswer ? " dc-answer" : ""}${compactPin ? " dc-compact-pin" : ""}`} data-testid={`decision-card-${variant}`} aria-label="Overlord decision">
      {agent && !hasHeader && <AgentContextChip agent={agent} />}
      <p className="dc-summary" data-testid="decision-summary" title={compactPin ? offer.summary : undefined}>{offer.summary}</p>
      {!compactPin && offer.decides && <p className="dc-decides" data-testid="decision-decides">{offer.decides}</p>}
      <div className="dc-actions">
        {isAnswer ? (
          role === "owner" && !readOnly && <>
            <button type="button" className="btn dc-primary" title={offer.summary} onClick={answerInContext}>Answer in context</button>
            <button type="button" className="btn ghost small" onClick={() => { dismissDecision(offer.id); setHidden(true); }}>Dismiss</button>
          </>
        ) : <>
          <button type="button" className="btn dc-primary" data-testid="decision-do" disabled={busy} onClick={() => void act(approvalText(offer))}>
            ✓ Do obvious fix: {offer.action}
          </button>
          {offer.riffLane && (
            <button type="button" className="btn dc-riff" data-testid="decision-riff" onClick={() => openBuddy(offer.riffLane!)}>
              Riff with @{offer.riffLane} Buddy →
            </button>
          )}
          <button type="button" className="btn ghost small dc-more" data-testid="decision-more" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
            {open ? "▴" : "▾"} Worse / other options ({offer.alternatives.length})
          </button>
          {open && (
            <div className="dc-alts" data-testid="decision-alts">
              {offer.alternatives.map((a) => (
                <button key={a} type="button" className="btn dc-alt" disabled={busy} onClick={() => void act(alternativeText(a))}>
                  {a}
                </button>
              ))}
              <button type="button" className="btn ghost dc-alt" data-testid="decision-reply" onClick={replyMyself}>
                Reply myself…
              </button>
              <button type="button" className="btn ghost small dc-alt" data-testid="decision-dismiss" onClick={() => { dismissDecision(offer.id); setHidden(true); }}>
                Dismiss
              </button>
            </div>
          )}
        </>}
      </div>
      {err && <div className="dc-err" role="alert">{err}</div>}
    </section>
  );
}

/** Pin the latest decision or an unanswered question above the chat. */
export function usePinnedDecision(agentId: string, entries: Parameters<typeof decisionFromEntries>[1], pin: boolean) {
  useSyncExternalStore(subscribeDismissed, dismissedVersion);
  return pin ? decisionFromEntries(agentId, entries, isDecisionDismissed) : null;
}
