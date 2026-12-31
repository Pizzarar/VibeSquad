import { type MouseEvent, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  buildAnswerBatch, CatchUpResultCard, classifyDecisionRow, dispatchAnswerBatch, hasDecisionOptions,
  isUnresolvedBareLean, leanStage, notChoiceLabel, OwnerActionCard, refreshDecisions, resolveLeanAlt,
  SweepResultCard, useOpenDecisions, type CatchUpResult, type DecisionItem, type StagedChoice, type SweepResult,
} from "./BoringDecisionDesk";
import { ChatProposalApplyCard } from "./ChatProposalApplyCard";
import { getOneChatArmed, oneChatFoldOn, setOneChatChip, useOneChatArmed, type OneChatChip } from "./oneChatPrefill";
import { focusOneChat } from "./prefillOverlordChat";
import { applyProposalIn } from "./proposalChatLogic";
import type { RailReveal } from "./shellV2CockpitNeeds";
import {
  isDecisionAnswerPending, markDecisionAnswerPending, rightStackAnswerError, rightStackDecisions,
  subscribeDecisionAnswerPending,
} from "./shellV2RightStackLogic";
import { derived, subscribeTree } from "./ui";
import { useDeviceRole, useLocalReadOnly } from "./userName";
import "./oneChatAsks.css";

const ONE_CHAT_COMPOSER = "#shell-v2-overlord-chat .composer textarea";
const composerOnScreen = (selector: string) => !!document.querySelector<HTMLElement>(selector)?.offsetParent;
const closedChip = (ask: string): OneChatChip => ({
  label: `No longer open here: ${ask}`,
  tone: "err",
  payload: {
    send: () => {
      throw new Error("that decision is no longer open here. Clear the line above the box (✕ or Esc) to message this chat instead.");
    },
  },
});

const readViews = () => derived().views;

/** Pure selector: open asks for One Chat (all real owner asks across Squads, current project first, older excluded). */
export function selectOneChatAsks(items: readonly DecisionItem[], projectId: string | null): readonly DecisionItem[] {
  const active = rightStackDecisions(items, null).filter(item => !item.older);
  if (!projectId) return active;
  const target = projectId.toLowerCase();
  const here: DecisionItem[] = [];
  const elsewhere: DecisionItem[] = [];
  for (const item of active) {
    if (item.squad.toLowerCase() === target) here.push(item);
    else elsewhere.push(item);
  }
  return here.length && elsewhere.length ? [...here, ...elsewhere] : active;
}

/** True only when `askId` is a known open ask that OneChatAsks will actually render for this session. */
export function canRouteAskToOneChat(askId: string, items: readonly DecisionItem[], canDecide: boolean): boolean {
  if (!askId || !canDecide || !oneChatFoldOn("asks")) return false;
  return selectOneChatAsks(items, null).some(item => item.id === askId);
}

function decideClick(onDecide?: () => void) {
  return onDecide ? (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    onDecide();
  } : undefined;
}

type OwnerResults = {
  onSweep: (result: SweepResult) => void;
  onCatchUp: (result: CatchUpResult) => void;
};

function OneChatAskRow({ item, defaultOpen, reveal, chatReady, slideConfirm, showDecideLink = true, onDecide, results }: {
  item: DecisionItem;
  defaultOpen: boolean;
  reveal?: RailReveal;
  chatReady: boolean;
  slideConfirm?: boolean;
  showDecideLink?: boolean;
  onDecide?: () => void;
  results: OwnerResults;
}) {
  const [folded, setFolded] = useState(!defaultOpen);
  const [sending, setSending] = useState(false);
  const pendingElsewhere = useSyncExternalStore(
    subscribeDecisionAnswerPending,
    () => isDecisionAnswerPending(item.id),
    () => false,
  );
  const busy = sending || pendingElsewhere;
  const [error, setError] = useState("");
  const [proposalId, setProposalId] = useState<string | null>(null);
  const [reply, setReply] = useState("");
  const [own, setOwn] = useState(false);
  const rowRef = useRef<HTMLLIElement>(null);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const seenReveal = useRef(0);
  const views = useSyncExternalStore(subscribeTree, readViews, readViews);

  const inChat = chatReady && !own && oneChatFoldOn("f0") && oneChatFoldOn("f1");
  const chip = useRef<OneChatChip | null>(null);
  const answering = useOneChatArmed().chip === chip.current && chip.current !== null;
  const sendReply = useRef<OneChatChip["payload"]["send"]>(() => {});

  const hasChoices = hasDecisionOptions(item);
  const alts = hasChoices ? (item.alts ?? []).map((alt, index) => ({ alt, index })).filter(o => o.alt.trim()) : [];
  const letteredLean = resolveLeanAlt(item);
  const trimmedLean = item.lean?.trim();
  const leanAlt = letteredLean >= 0 || !trimmedLean ? letteredLean : (alts.find(o => o.alt.trim() === trimmedLean)?.index ?? -1);
  const explicitLean = hasChoices && letteredLean < 0 && !isUnresolvedBareLean(item) ? trimmedLean : undefined;
  const lean = leanAlt < 0 ? explicitLean : undefined;
  const rowType = classifyDecisionRow(item);
  const ownerAction = rowType === "action" && !!item.action;
  const buttonOnly = Boolean(item.buttonOnly);
  const freeText = !buttonOnly && !lean && alts.length === 0 && rowType !== "action" && rowType !== "yesno" && !item.action && !item.cardType;
  const replyable = !buttonOnly && (freeText || (hasChoices && rowType === "answer" && !item.action && !item.cardType));

  useEffect(() => {
    if (defaultOpen) setFolded(false);
  }, [defaultOpen]);

  useLayoutEffect(() => {
    if (!reveal || reveal.id !== item.id || reveal.n === seenReveal.current) return;
    seenReveal.current = reveal.n;
    setFolded(false);
    rowRef.current?.scrollIntoView({ block: "nearest" });
    rowRef.current?.querySelector<HTMLElement>(".one-chat-ask-fold")?.focus({ preventScroll: true });
  }, [reveal, item.id]);

  async function post(choice: StagedChoice) {
    markDecisionAnswerPending(item.id, true);
    setSending(true);
    setError("");
    try {
      const response = await dispatchAnswerBatch(buildAnswerBatch([item], { [item.id]: choice }));
      return { failure: rightStackAnswerError(item.id, response), result: response.results.find(entry => entry.id === item.id) };
    } finally {
      markDecisionAnswerPending(item.id, false);
      setSending(false);
    }
  }

  async function choose(choice: StagedChoice, label: string): Promise<boolean> {
    const proposal = applyProposalIn(label);
    if (proposal) {
      setProposalId(proposal);
      return false;
    }
    if (isDecisionAnswerPending(item.id)) return false;
    const active = document.activeElement;
    restoreFocus.current = active instanceof HTMLElement && rowRef.current?.contains(active) ? active : null;
    try {
      const { failure } = await post(choice);
      setError(failure ?? "");
      return !failure;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not send the decision.");
      return false;
    }
  }

  sendReply.current = async typed => {
    if (isDecisionAnswerPending(item.id)) throw new Error("An answer is already on its way.");
    const { failure, result } = await post({ choice: "reply", text: typed.trim() });
    if (failure) throw new Error(failure);
    if (result?.already) return `Answering: ${item.ask} · not sent, ${result.error || "already answered"}: ${typed.trim()}`;
  };

  function answerInOneChat() {
    if (!composerOnScreen(ONE_CHAT_COMPOSER)) {
      setOwn(true);
      return;
    }
    chip.current ??= {
      label: `Answering: ${item.ask}`,
      tone: "blocking",
      payload: { send: typed => sendReply.current(typed) },
    };
    setOneChatChip(chip.current);
    document.querySelector(ONE_CHAT_COMPOSER)?.scrollIntoView({ block: "nearest" });
    focusOneChat();
  }

  useEffect(() => {
    if (!inChat) return;
    return () => {
      if (!chip.current || getOneChatArmed().chip !== chip.current) return;
      const typed = document.querySelector<HTMLTextAreaElement>(ONE_CHAT_COMPOSER)?.value.trim();
      setOneChatChip(typed ? closedChip(item.ask) : null);
    };
  }, [inChat, item.ask]);

  useEffect(() => {
    if (sending || !error) return;
    const target = textarea.current ?? restoreFocus.current;
    restoreFocus.current = null;
    if (target?.isConnected && !target.hasAttribute("disabled")) target.focus({ preventScroll: true });
  }, [sending, error]);

  const scopeLabel = [item.lane?.replace(/^@/, ""), item.squadName || item.squad].filter(Boolean).join(" · ");

  return (
    <li
      ref={rowRef}
      className="one-chat-ask-row"
      aria-busy={busy}
      data-folded={folded || undefined}
      data-need-id={item.id}
      data-button-only={buttonOnly || undefined}
      data-testid={`one-chat-ask-${item.id}`}
    >
      <p className="one-chat-ask-meta">
        <span>{scopeLabel}</span>
        {buttonOnly && <span className="one-chat-ask-gate">Approval</span>}
      </p>
      <h3>
        <button
          type="button"
          className="one-chat-ask-fold"
          data-testid={`one-chat-ask-toggle-${item.id}`}
          aria-expanded={!folded}
          title={item.ask}
          onClick={() => setFolded(value => !value)}
        >
          <span className="one-chat-ask-chevron" aria-hidden="true" />
          <span className="one-chat-ask-title">{item.ask}</span>
        </button>
      </h3>
      {!folded && (
        <div className="one-chat-ask-detail">
          {item.decides && <p className="one-chat-ask-decides" title={item.decides}>{item.decides}</p>}
          {item.slotUpdate && (
            <p className="one-chat-ask-slot" data-testid={`one-chat-ask-slot-${item.id}`}>
              Updated · replaces earlier ask ({item.slotUpdate.count})
            </p>
          )}
          {buttonOnly && (lean || alts.length > 0) && (
            <p className="one-chat-ask-hint">Pick an option directly on this card.</p>
          )}
          <div className="one-chat-ask-actions" role="group" aria-label={item.ask}>
            {lean && (
              <button
                type="button"
                className={buttonOnly ? "boring-decision-choice" : "boring-decision-choice is-lean suggested"}
                data-testid={`one-chat-ask-lean-${item.id}`}
                disabled={busy}
                title={lean}
                onClick={() => void choose(leanStage(item), lean)}
              >
                {lean}
              </button>
            )}
            {alts.map(({ alt, index }) => (
              <button
                key={index}
                type="button"
                className={!buttonOnly && index === leanAlt ? "boring-decision-choice is-lean suggested" : "boring-decision-choice"}
                data-testid={`one-chat-ask-alt-${item.id}-${index}`}
                disabled={busy}
                title={alt}
                onClick={() => void choose({ choice: `alt:${index}` }, alt)}
              >
                {alt}
              </button>
            ))}
            {explicitLean && rowType === "yesno" && (
              <button
                type="button"
                className="boring-decision-choice is-not"
                data-testid={`one-chat-ask-not-${item.id}`}
                disabled={busy}
                onClick={() => void choose({ choice: "not" }, "")}
              >
                {notChoiceLabel({ lean, alts: alts.map(o => o.alt) })}
              </button>
            )}
            {!lean && alts.length === 0 && !freeText && !ownerAction && (
              <a href="?view=decisions" onClick={decideClick(onDecide)}>{showDecideLink ? "Open Decision Desk" : "Open Needs you"}</a>
            )}
          </div>
          {ownerAction && (
            <OwnerActionCard
              views={views}
              item={item}
              slideConfirm={slideConfirm}
              onSweep={result => { results.onSweep(result); void refreshDecisions(); }}
              onCatchUp={result => { results.onCatchUp(result); void refreshDecisions(); }}
              onWaiver={() => void refreshDecisions()}
            />
          )}
          {replyable && inChat && (
            <div className="one-chat-ask-reply-chat">
              <button
                type="button"
                className="btn ok"
                data-testid={`one-chat-ask-reply-chat-${item.id}`}
                aria-pressed={answering}
                disabled={busy}
                onClick={answerInOneChat}
              >
                {answering ? "Answering in One Chat" : "Answer in One Chat"}
              </button>
              {answering && <span role="status" data-testid="decision-armed-hint">Type it in One Chat, then send. Esc cancels.</span>}
            </div>
          )}
          {replyable && !inChat && (
            <form
              className="one-chat-ask-reply"
              onSubmit={event => {
                event.preventDefault();
                const text = reply.trim();
                if (text && !busy) void choose({ choice: "reply", text }, "").then(ok => { if (ok) setReply(""); });
              }}
            >
              <textarea
                ref={textarea}
                aria-label={`Answer: ${item.ask}`}
                rows={2}
                value={reply}
                disabled={busy}
                placeholder="Type your answer"
                onChange={event => { setOwn(true); setReply(event.target.value); }}
              />
              <button type="submit" disabled={busy || !reply.trim()}>Send</button>
            </form>
          )}
          {proposalId && (
            <ChatProposalApplyCard
              key={proposalId}
              teamId={item.squad}
              proposalId={proposalId}
              onDismiss={() => setProposalId(null)}
            />
          )}
          {error && <p role="alert" className="one-chat-ask-error">{error}</p>}
        </div>
      )}
    </li>
  );
}

export function OneChatAsks({ projectId, chatReady, reveal, slideConfirm, showDecideLink = true, onDecide }: {
  projectId: string | null;
  chatReady: boolean;
  reveal?: RailReveal;
  slideConfirm?: boolean;
  showDecideLink?: boolean;
  onDecide?: () => void;
}) {
  const enabled = oneChatFoldOn("asks");
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  const canDecide = role === "owner" && !readOnly;
  const items = useOpenDecisions();
  const asks = useMemo(() => selectOneChatAsks(items, projectId), [items, projectId]);
  const [open, setOpen] = useState(false);
  const [sweepResult, setSweepResult] = useState<SweepResult | null>(null);
  const [catchUpResult, setCatchUpResult] = useState<CatchUpResult | null>(null);
  const listId = useId();
  const seenReveal = useRef(0);
  const resultHeading = useRef<HTMLHeadingElement>(null);

  const results = useRef<OwnerResults>({
    onSweep: result => { setSweepResult(result); setCatchUpResult(null); setOpen(true); },
    onCatchUp: result => { setCatchUpResult(result); setSweepResult(null); setOpen(true); },
  }).current;

  useEffect(() => {
    if (!reveal || reveal.n === seenReveal.current) return;
    seenReveal.current = reveal.n;
    setOpen(true);
  }, [reveal]);

  useEffect(() => {
    if (sweepResult || catchUpResult) resultHeading.current?.focus({ preventScroll: true });
  }, [sweepResult, catchUpResult]);

  if (!enabled || !canDecide) return null;
  if (asks.length === 0 && !sweepResult && !catchUpResult) return null;

  const label = asks.length > 0
    ? `${asks.length} ${asks.length === 1 ? "ask" : "asks"} waiting`
    : "Action result";

  return (
    <section className="one-chat-asks" data-testid="one-chat-asks-strip" aria-label="Open asks">
      <div className="one-chat-asks-bar">
        <button
          type="button"
          className="one-chat-asks-toggle"
          data-testid="one-chat-asks-toggle"
          aria-expanded={open}
          aria-controls={listId}
          onClick={() => setOpen(value => !value)}
        >
          <span className="one-chat-asks-chevron" aria-hidden="true" />
          <span className="one-chat-asks-label">{label}</span>
          {asks.length > 0 && <span className="one-chat-asks-count">{asks.length}</span>}
        </button>
        {onDecide && showDecideLink && (
          <a href="?view=decisions" className="one-chat-asks-decide-link" onClick={decideClick(onDecide)}>
            Decide
          </a>
        )}
      </div>
      {open && (
        <div id={listId} className="one-chat-asks-body" data-testid="one-chat-asks-body">
          {sweepResult && (
            <div className="one-chat-asks-result">
              <SweepResultCard result={sweepResult} headingRef={resultHeading} onClose={() => setSweepResult(null)} />
            </div>
          )}
          {catchUpResult && (
            <div className="one-chat-asks-result">
              <CatchUpResultCard result={catchUpResult} headingRef={resultHeading} onClose={() => setCatchUpResult(null)} />
            </div>
          )}
          {asks.length > 0 && (
            <ul className="one-chat-asks-list" aria-label="Waiting asks">
              {asks.map(item => (
                <OneChatAskRow
                  key={item.id}
                  item={item}
                  defaultOpen={asks.length === 1 || reveal?.id === item.id}
                  reveal={reveal}
                  chatReady={chatReady}
                  slideConfirm={slideConfirm}
                  showDecideLink={showDecideLink}
                  onDecide={onDecide}
                  results={results}
                />
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
