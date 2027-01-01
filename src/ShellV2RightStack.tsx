import { type MouseEvent, type ReactNode, createContext, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { needsYouReason, needsYouRows, type NeedsYouRow } from "./BoringInbox";
import type { ChatDecisionState } from "./DecisionCard";
import { UndeliveredOwnerMessages } from "./UndeliveredOwnerMessages";
import { AgentDrawer } from "./AgentDrawer";
import { bustUrl } from "./boringBusts";
import {
  buildAnswerBatch, CatchUpResultCard, classifyDecisionRow, OwnerActionCard, SweepResultCard, type CatchUpResult, type SweepResult, dispatchAnswerBatch, hasDecisionOptions, isUnresolvedBareLean,
  leanStage, notChoiceLabel, refreshDecisions, resolveLeanAlt, useDecisionRefreshError, useOpenDecisions,
  type DecisionItem, type StagedChoice,
} from "./BoringDecisionDesk";
import type { BuildNeed } from "./ShellV2BuildTimelineStrip";
import { cockpitNeeds, CockpitNeedsContext, RAIL_REVEAL_EVENT, type CockpitNeedCard, type RailReveal } from "./shellV2CockpitNeeds";
import { NEEDS_CHIP_OPEN_EVENT, publishNeedsChip } from "./shellV2NeedsChip";
import { ApprovalDialog } from "./ShellV2PromiseTrack";
import { publishRailNeeds, usePublishedAttention } from "./shellV2AttentionCounts";
import { formatDecideCount, isDecideCountDash } from "./decideCounts";
import { ChatDecisionContext, DecisionCard } from "./DecisionCard";
import { ChatProposalApplyCard } from "./ChatProposalApplyCard";
import { clearDraft, getDraft, setDraft, useDraft } from "./drafts";
import type { OpenSuccessor } from "./handoffDraft";
import { SHELL_NAV_SELECTOR, useChatHostSpot } from "./ShellV2ChatDock";
import { startOneChatSwap } from "./oneChatSwap";
import { handoffMountKey } from "./oneChatHandoff";
import { etClock, etDateTime } from "./etTime";
import { hubPinForSquad, isWorkingAgent, quickBugsPinForSquad } from "./pins";
import { applyProposalIn } from "./proposalChatLogic";
import { fetchBugsHits, subscribeBugsHits, type BugsHits } from "./shellV2BugsHits";
import {
  isDecisionAnswerPending, markDecisionAnswerPending, RIGHT_STACK_DECISION_LIMIT, rightStackAnswerError,
  subscribeDecisionAnswerPending,
} from "./shellV2RightStackLogic";
import { overlordStarting, rightChatFor } from "./skyZonesLogic";
import { chooseFallbackChat, useFallbackChatChoice } from "./overlordFallbackChoice";
import { getPaseoState } from "./paseo";
import type { TeamView } from "./teams";
import { derived, subscribeTree } from "./ui";
import { useDeviceRole, useLocalReadOnly } from "./userName";
import { useSkin } from "./useSkin";
import { useRunnerLink } from "./WorkingSignal";
import { liveRunning } from "./workingSignalLogic";
import { getOneChatArmed, oneChatFoldOn, setOneChatChip, useOneChatArmed, type OneChatChip } from "./oneChatPrefill";
import { useOneChatReceipts } from "./oneChatReceipts";
import { ONE_CHAT_SHOW_EVENT } from "./openOneChat";
import { OneChatAsks } from "./OneChatAsks";
import { focusOneChat } from "./prefillOverlordChat";
import { MockChatContext, readChatSpot, restoreChatSpot, type ChatScrollSpot } from "./mockChat";
import "./shellV2RightStack.css";
import "./shellV2Chat.css";

/** One Chat's own composer. A minimized chat still shows it (only the transcript folds), so it can still take a reply. */
const ONE_CHAT_COMPOSER = "#shell-v2-overlord-chat .composer textarea";
const composerOnScreen = (selector: string) => !!document.querySelector<HTMLElement>(selector)?.offsetParent;
/** Takes the place of an "Answering: …" chip whose row left (answered elsewhere, drawer closed) while a reply was being typed. */
const closedChip = (ask: string): OneChatChip => ({ label: `No longer open here: ${ask}`, tone: "err", payload: { send: () => {
  throw new Error("that decision is no longer open here. Clear the line above the box (✕ or Esc) to message this chat instead.");
} } });
const overlordPrompts = [
  ["Status", "Give me a status update."],
  ["Cut scope", "What scope could we cut?"],
  ["Blocked?", "What's blocked?"],
  ["Hits", "Focus on the preview hits."],
] as const;

function addOverlordPrompt(agentId: string, prompt: string) {
  const key = `${agentId}:draft`;
  const draft = getDraft(key);
  const next = draft.trim() ? `${draft}\n${prompt}` : prompt;
  setDraft(key, next);
  return next.length;
}


/** Plain clicks route in-app (keeps demo/session state and the composer); modified clicks keep the link's native behaviour. */
function decideClick(onDecide?: () => void) {
  return onDecide ? (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    onDecide();
  } : undefined;
}

/** Scrolls an opened row's title to the top of the Needs you list, so its first action is in view. */
function scrollRowIntoList(row: HTMLElement | null) {
  const list = row?.closest<HTMLElement>(".shell-v2-right-disclosure-body");
  if (!row || !list) return;
  list.scrollTop += row.getBoundingClientRect().top - list.getBoundingClientRect().top;
}

/** Rows with answers tell the stack when they are open, so Bugs hits and the chat floor can give way to them. */
const OpenRowsContext = createContext<(id: string, open: boolean) => void>(() => {});

/** Fold state for one Needs you row: opens on first render when it is the only one, and when the rail reveals it (a Build or Direction link). */
function useRailRow(id: string, defaultOpen: boolean, reveal: RailReveal | undefined) {
  const [folded, setFolded] = useState(!defaultOpen);
  const row = useRef<HTMLLIElement>(null);
  const seen = useRef(0);
  const noteOpen = useContext(OpenRowsContext);
  useLayoutEffect(() => {
    if (!folded) scrollRowIntoList(row.current);
  }, [folded]);
  useEffect(() => {
    noteOpen(id, !folded);
    return () => noteOpen(id, false);
  }, [id, folded, noteOpen]);
  useEffect(() => {
    if (!reveal || reveal.id !== id || reveal.n === seen.current) return;
    seen.current = reveal.n;
    setFolded(false);
    scrollRowIntoList(row.current);
    row.current?.querySelector<HTMLElement>(".shell-v2-right-fold, .shell-v2-right-need-open")?.focus({ preventScroll: true });
  }, [reveal, id]);
  return { folded, setFolded, row };
}

const readViews = () => derived().views;
const readRosterLoaded = () => getPaseoState().rosterLoaded;
type OwnerResults = { onSweep: (result: SweepResult) => void; onCatchUp: (result: CatchUpResult) => void };
function DecisionRow({ item, defaultOpen, reveal, chatReady, onDecide, results }: { item: DecisionItem; defaultOpen: boolean; reveal?: RailReveal; chatReady: boolean; onDecide?: () => void; results: OwnerResults }) {
  const { folded, setFolded, row } = useRailRow(item.id, defaultOpen, reveal);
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
  // Typed in this row's box: it stays here, so a draft is never hidden when One Chat shows up later.
  const [own, setOwn] = useState(false);
  // One Chat fold F1 (idea-3240): the reply is typed in One Chat, behind the "Answering: …" chip. `vs.onechat.fold.f1` = "0", or no
  // One Chat composer on screen, keeps the box here.
  const inChat = chatReady && !own && oneChatFoldOn("f0") && oneChatFoldOn("f1");
  const chip = useRef<OneChatChip | null>(null);
  const answering = useOneChatArmed().chip === chip.current && chip.current !== null;
  const sendReply = useRef<OneChatChip["payload"]["send"]>(() => {});
  const views = useSyncExternalStore(subscribeTree, readViews, readViews);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  const hasChoices = hasDecisionOptions(item);
  // Hide blank options but keep each one's ORIGINAL index: the server resolves `alt:N` against the unfiltered array.
  const alts = hasChoices ? (item.alts ?? []).map((alt, index) => ({ alt, index })).filter(o => o.alt.trim()) : [];
  const letteredLean = resolveLeanAlt(item);
  const trimmedLean = item.lean?.trim();
  const leanAlt = letteredLean >= 0 || !trimmedLean ? letteredLean : (alts.find(o => o.alt.trim() === trimmedLean)?.index ?? -1);
  const explicitLean = hasChoices && letteredLean < 0 && !isUnresolvedBareLean(item) ? trimmedLean : undefined;
  const lean = leanAlt < 0 ? explicitLean : undefined;
  // A free-text decision (no options) takes its answer here: the rail is the one place to answer.
  const rowType = classifyDecisionRow(item);
  const ownerAction = rowType === "action" && !!item.action;
  // A yes/no without a lean has no options to show and no free-text meaning: it is not a textarea case.
  const freeText = !lean && alts.length === 0 && rowType !== "action" && rowType !== "yesno" && !item.action && !item.cardType;

  // A decision with suggested options also takes a custom answer (Direction's reply box moved here): kind "answer" only; yes/no keeps its buttons.
  const replyable = freeText || (hasChoices && classifyDecisionRow(item) === "answer" && !item.action && !item.cardType);

  async function choose(choice: StagedChoice, label: string): Promise<boolean> {
    const proposal = applyProposalIn(label);
    if (proposal) {
      setProposalId(proposal);
      return false;
    }
    if (isDecisionAnswerPending(item.id)) return false;
    const active = document.activeElement;
    restoreFocus.current = active instanceof HTMLElement && row.current?.contains(active) ? active : null;
    try {
      const { failure } = await post(choice);
      setError(failure ?? "");
      return !failure;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not send the decision.");
      return false;
    }
  }

  /** The one route for every answer to this decision: an option, this row's box and the One Chat chip. */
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

  // One Chat's send. A throw is One Chat's to show: it puts the text and the chip back.
  sendReply.current = async typed => {
    if (isDecisionAnswerPending(item.id)) throw new Error("An answer is already on its way.");
    const { failure, result } = await post({ choice: "reply", text: typed.trim() });
    if (failure) throw new Error(failure);
    // Someone answered first: the row closes like after an own answer, but One Chat must not claim this text was sent.
    if (result?.already) return `Answering: ${item.ask} · not sent, ${result.error || "already answered"}: ${typed.trim()}`;
  };

  function answerInOneChat() {
    if (!composerOnScreen(ONE_CHAT_COMPOSER)) { setOwn(true); return; }
    chip.current ??= { label: `Answering: ${item.ask}`, tone: "blocking", payload: { send: typed => sendReply.current(typed) } };
    setOneChatChip(chip.current);
    // In the narrow drawer the composer can sit below the edge.
    document.querySelector(ONE_CHAT_COMPOSER)?.scrollIntoView({ block: "nearest" });
    focusOneChat();
  }

  // The chip lives as long as this row can answer in One Chat; a newer chip belongs to someone else.
  // A half-typed reply must not turn into a message to the chat's own agent: it stays behind a notice until the owner clears that.
  useEffect(() => {
    if (!inChat) return;
    return () => {
      if (!chip.current || getOneChatArmed().chip !== chip.current) return;
      const typed = document.querySelector<HTMLTextAreaElement>(ONE_CHAT_COMPOSER)?.value.trim();
      setOneChatChip(typed ? closedChip(item.ask) : null);
    };
  }, [inChat]);

  // A failed send disables the focused control; once it is enabled again, focus returns to the textarea (free text) or the answer that was tried.
  useEffect(() => {
    if (sending || !error) return;
    const target = textarea.current ?? restoreFocus.current;
    restoreFocus.current = null;
    if (target?.isConnected && !target.hasAttribute("disabled")) target.focus({ preventScroll: true });
  }, [sending, error]);

  return (
    <li ref={row} className="shell-v2-right-decision" aria-busy={busy} data-folded={folded || undefined} data-need-id={item.id}>
      <p className="shell-v2-right-need-kind">Decision · {item.lane || item.squadName || item.squad}</p>
      <h3><button type="button" className="shell-v2-right-fold" aria-expanded={!folded} title={item.ask} onClick={() => setFolded(value => !value)}>
        <span className="shell-v2-right-chevron" aria-hidden="true" /><span className="shell-v2-right-fold-text">{item.ask}</span></button></h3>
      <p className="shell-v2-right-reason" title={item.decides || undefined}>{item.decides || item.lane || item.squadName || item.squad}</p>
      <div className="shell-v2-right-actions" role="group" aria-label={item.ask}>
        {lean && <button type="button" className="boring-decision-choice is-lean suggested" disabled={busy} title={lean}
          onClick={() => void choose(leanStage(item), lean)}>{lean}</button>}
        {alts.map(({ alt, index }) => (
          <button key={index} type="button" className={index === leanAlt ? "boring-decision-choice is-lean suggested" : "boring-decision-choice"}
            disabled={busy} title={alt} onClick={() => void choose({ choice: `alt:${index}` }, alt)}>{alt}</button>
        ))}
        {explicitLean && classifyDecisionRow(item) === "yesno" && (
          <button type="button" className="boring-decision-choice is-not" disabled={busy}
            onClick={() => void choose({ choice: "not" }, "")}>{notChoiceLabel({ lean, alts: alts.map(o => o.alt) })}</button>
        )}
        {!lean && alts.length === 0 && !freeText && !ownerAction && <a href="?view=decisions" onClick={decideClick(onDecide)}>Open Decision Desk</a>}
      </div>
      {ownerAction && !folded && <OwnerActionCard views={views} item={item}
        onSweep={result => { results.onSweep(result); void refreshDecisions(); }} onCatchUp={result => { results.onCatchUp(result); void refreshDecisions(); }}
        onWaiver={() => void refreshDecisions()} />}
      {replyable && !folded && inChat && <div className="shell-v2-right-reply-chat">
        <button type="button" className="btn ok" data-testid="decision-answer-in-one-chat" aria-pressed={answering} disabled={busy} onClick={answerInOneChat}>{answering ? "Answering in One Chat" : "Answer in One Chat"}</button>
        {answering && <span role="status" data-testid="decision-armed-hint">Type it in One Chat, then send. Esc in that box cancels.</span>}
      </div>}
      {replyable && !folded && !inChat && <form className="shell-v2-right-reply" onSubmit={event => {
        event.preventDefault();
        const text = reply.trim();
        if (text && !busy) void choose({ choice: "reply", text }, "").then(ok => { if (ok) setReply(""); });
      }}>
        <textarea ref={textarea} aria-label={`Answer: ${item.ask}`} rows={2} value={reply} disabled={busy} placeholder="Type your answer"
          onChange={event => { setOwn(true); setReply(event.target.value); }} />
        <button type="submit" disabled={busy || !reply.trim()}>Send</button>
      </form>}
      {!folded && proposalId && <ChatProposalApplyCard key={proposalId} teamId={item.squad} proposalId={proposalId}
        onDismiss={() => setProposalId(null)} />}
      {!folded && error && <p role="alert" className="shell-v2-right-error">{error}</p>}
    </li>
  );
}

const kindLabel: Record<CockpitNeedCard["kind"], string> = { decision: "Decision", offer: "Chat ask", attention: "Attention", blocked: "Blocked", proposal: "Proposal" };

/** Attention, blocked and proposal cards: small caps `<kind> · <lane>`, one line of text, the action inline. */
function NeedCard({ card, reveal, onOpen, onAttention, onLane, onApprove }: {
  card: CockpitNeedCard; reveal?: RailReveal; onOpen: () => void;
  onAttention?: (row: NeedsYouRow) => void; onLane?: (laneId: string) => void; onApprove?: () => void;
}) {
  const { row } = useRailRow(card.id, false, reveal);
  const reason = card.need?.reason ?? (card.row ? needsYouReason(card.row.item) : "");
  const laneId = card.need?.laneId || card.row?.member.laneId || "";
  return <li ref={row} className="shell-v2-right-decision shell-v2-right-need" data-testid="needs-you-other" data-need-id={card.id} data-kind={card.kind}>
    <p className="shell-v2-right-need-kind">{kindLabel[card.kind]} · {card.who}</p>
    <p className="shell-v2-right-need-text" title={reason ? `${card.text} — ${reason}` : card.text}>{card.text}</p>
    {reason && <p className="shell-v2-right-reason" title={reason}>{reason}</p>}
    <div className="shell-v2-right-actions" role="group" aria-label={card.text}>
      {card.kind === "attention" && card.row && <button type="button" className="boring-decision-choice is-lean suggested shell-v2-right-need-open" onClick={() => onAttention ? onAttention(card.row!) : onOpen()}>Open</button>}
      {card.kind === "blocked" && <button type="button" className="boring-decision-choice is-lean suggested shell-v2-right-need-open" onClick={() => onLane && laneId ? onLane(laneId) : onOpen()}>Open lane</button>}
      {card.kind === "proposal" && (onApprove
        ? <button type="button" className="boring-decision-choice is-lean suggested shell-v2-right-need-open" onClick={onApprove}>Approve…</button>
        : <button type="button" className="boring-decision-choice is-lean suggested shell-v2-right-need-open" onClick={onOpen}>Open</button>)}
    </div>
  </li>;
}

/** A chat decision as a one-line row in Needs you; its card (answer, alternatives, reply, dismiss) opens in place. */
function RailChatDecision({ offer, defaultOpen, reveal, children }: { offer: ChatDecisionState; defaultOpen: boolean; reveal?: RailReveal; children: ReactNode }) {
  const { folded, setFolded, row } = useRailRow(offer.id, defaultOpen, reveal);
  const bodyId = useId();
  return <li ref={row} className="shell-v2-right-decision shell-v2-right-chat-decision" data-testid="needs-you-chat-decision" data-folded={folded || undefined} data-need-id={offer.id}>
    <h3><button type="button" className="shell-v2-right-fold" aria-expanded={!folded} aria-controls={bodyId} title={offer.summary}
      onClick={() => setFolded(value => !value)}><span className="shell-v2-right-chevron" aria-hidden="true" /><span className="shell-v2-right-fold-text">{offer.summary}</span></button></h3>
    <div id={bodyId} className="shell-v2-right-chat-decision-body" hidden={folded}>{children}</div>
  </li>;
}

function BugsHitsPanel({ projectId, openBugs, decisionOpen }: { projectId: string | null; openBugs: ReactNode; decisionOpen: boolean }) {
  const bugsId = useId();
  const [open, setOpen] = useState<boolean>();
  // While a decision is open the panel is its one-line header unless the owner opens it; the owner's own choice (`open`) returns afterwards.
  const [peek, setPeek] = useState<boolean>();
  const [data, setData] = useState<BugsHits | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  function retry() {
    // During a peek only the temporary peek opens: the owner's own closed/open choice stays.
    if (decisionOpen) setPeek(true); else setOpen(true);
    setFailed(false);
    setAttempt(value => value + 1);
  }

  useEffect(() => {
    if (!projectId) return;
    const id = projectId;
    let controller: AbortController;
    function refresh() {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      void fetchBugsHits(id, signal).then(result => {
        if (signal.aborted) return;
        setData(result);
        setFailed(false);
      }).catch(() => {
        if (!signal.aborted) setFailed(true);
      });
    }
    const unsubscribe = subscribeBugsHits(id, refresh);
    refresh();
    return () => {
      unsubscribe();
      controller.abort();
    };
  }, [projectId, attempt]);

  useEffect(() => {
    if (!decisionOpen) setPeek(undefined);
  }, [decisionOpen]);
  const showHits = decisionOpen ? peek ?? false : open ?? (failed || !!data?.hits.length);

  return (
    <section aria-label="Bugs hits">
      <header>
        <h2><button type="button" className="shell-v2-right-disclosure" aria-expanded={showHits}
          aria-controls={bugsId} onClick={() => decisionOpen ? setPeek(!showHits) : setOpen(!showHits)}>
          <span className="shell-v2-right-chevron" aria-hidden="true" />Bugs hits{!!data?.hits.length && <span className="shell-v2-right-pinned"> · {data.hits.length}{data.more ? `+${data.more}` : ""}<span className="shell-v2-right-pinned-word"> pinned</span></span>}
        </button></h2>
        {openBugs}
      </header>
      <div id={bugsId} className="shell-v2-right-disclosure-body" hidden={!showHits}>
        {!projectId ? <p role="status">Choose a project to see its preview hits.</p> : <>
          {failed && <p role="alert">{data ? "Could not refresh preview hits." : "Could not load preview hits."}{" "}
            <button type="button" onClick={retry}>Retry</button>
          </p>}
          {!data && !failed && <p role="status">Loading preview hits…</p>}
          {data && data.hits.length === 0 && <p role="status">No hits yet. Tag a spot in Try to send feedback to Bugs.</p>}
          {!!data?.hits.length && <ul aria-label="Recent preview hits">
            {data.hits.map(hit => (
              <li className="shell-v2-right-hit" key={hit.id}>
                <div className="shell-v2-right-hit-title" title={hit.title}>{hit.title}</div>
                <div className="shell-v2-right-hit-meta">
                  <time dateTime={hit.createdAt} title={etDateTime(hit.createdAt)}>{etClock(hit.createdAt)}</time>
                  <span title={hit.buildTag}>{hit.buildTag}</span>
                </div>
              </li>
            ))}
          </ul>}
          {!!data?.more && <p>{data.more} more</p>}
        </>}
      </div>
    </section>
  );
}

/** True while a composer matching `selector` is in the page; follows it as it comes and goes. */
function useComposer(selector: string) {
  const [present, setPresent] = useState(false);
  useLayoutEffect(() => {
    let frame = 0;
    const check = () => { frame = 0; setPresent(!!document.querySelector(selector)); };
    const observer = new MutationObserver(() => { if (!frame) frame = requestAnimationFrame(check); });
    observer.observe(document.body, { childList: true, subtree: true });
    check();
    return () => { observer.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, [selector]);
  return present;
}

/** Start Overlord, and after a failed start the reason and Try again. Pure so tests can drive it. */
export function StartOverlordRecovery({ name, error, busy, onStart }: { name?: string; error?: string | null; busy?: boolean; onStart?: () => void }) {
  return <>
    {error && !busy && <p role="alert" className="shell-v2-right-chat-error" data-testid="shell-v2-start-overlord-error">
      Could not start the Overlord{name ? ` for ${name}` : ""}: {error}
    </p>}
    {onStart && <button type="button" data-testid="shell-v2-start-overlord" aria-label={name && !busy ? `${error ? "Try again: start Overlord" : "Start Overlord"} for ${name}` : undefined}
      disabled={busy} onClick={onStart}>{busy ? "Starting…" : error ? "Try again" : "Start Overlord"}</button>}
  </>;
}

/** The first message, typed before the project has an Overlord. It moves into the new Overlord's box and is never sent by itself. */
const startDraftKey = (projectId: string) => `start-overlord:${projectId.toLowerCase()}:draft`;

/** A project's chat while it has no Overlord: says so, starts one for this project, and only on request opens the other chat. */
function NoOverlordYet({ view, other, checking, error, busy, onStart, onOther }: {
  view: TeamView; other?: string; checking: boolean; error?: string | null; busy?: boolean; onStart?: () => void; onOther?: () => void;
}) {
  const [draft, setText] = useDraft(startDraftKey(view.team.id));
  const name = view.team.name || view.team.id;
  if (checking) return <div role="status" className="shell-v2-right-chat-none" data-testid="shell-v2-no-overlord"><p>Looking for {name}'s Overlord…</p></div>;
  return <div className="shell-v2-right-chat-none" data-testid="shell-v2-no-overlord">
    <p role="status">{busy ? <>Starting an Overlord for <strong>{name}</strong>. Its chat opens here when it is ready.</>
      : <><strong>{name}</strong> has no Overlord running.{onStart ? " Start one to work on this project." : " Only the owner can start one."}</>}</p>
    {onStart && <textarea rows={3} value={draft} aria-label={`First message for ${name}'s Overlord`} placeholder="First message (optional). You can send it once the Overlord is running."
      onChange={event => setText(event.target.value)} />}
    <StartOverlordRecovery name={name} error={error} busy={busy} onStart={onStart} />
    {other && onOther && <button type="button" className="shell-v2-right-chat-other" data-testid="shell-v2-message-other" onClick={onOther}>Message {other} instead</button>}
  </div>;
}

export function ShellV2RightStack({ projectId, laneChat, onOpenLane, onSuccessor, onDecide, onStartOverlord, overlordBusy, overlordError, host, pageKey }: {
  projectId: string | null;
  /** New look: the element the chat lives in. It is moved from page to page, so the chat is never rebuilt. */
  host?: HTMLElement;
  /** Which page is on screen. A full-size chat steps back to the side when it changes. */
  pageKey?: string;
  /** Start the hub Overlord (for the selected project when there is one); the visible way out of the no-agent state. */
  onStartOverlord?: (view: TeamView) => void | Promise<unknown>;
  overlordBusy?: boolean;
  /** Why the last Overlord start failed (null when none); shown with a Retry in the no-recipient state. */
  overlordError?: { squadId: string; message: string } | null;
  /** A lane's own chat fills the centre, so the side column waits for the wider 1600px layout. */
  laneChat?: boolean;
  onOpenLane: (projectId: string, laneId: string) => void;
  onSuccessor?: OpenSuccessor;
  /** In-app route to the Decide screen; without it the link reloads the page. */
  onDecide?: () => void;
}) {
  const items = useOpenDecisions();
  const refreshError = useDecisionRefreshError();
  const skinOn = useSkin();
  const link = useRunnerLink();
  const [chatFull, setChatFull] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [trafficSlot, setTrafficSlot] = useState<HTMLElement | null>(null);
  const mockChat = useMemo(() => skinOn ? { trafficSlot } : null, [skinOn, trafficSlot]);
  // Full size / Back to side: the text wraps differently, so the reader's place is kept by message, not by pixels.
  const chatSpot = useRef<ChatScrollSpot>(null);
  const settledAt = useRef<number | null>(null);
  const chatList = () => stack.current?.querySelector<HTMLElement>(".shell-v2-right-chat .timeline");
  function toggleChatFull() {
    const list = chatList();
    // Not scrolled since the last switch: keep the place from before it (a full-size chat may be too short to scroll at all).
    if (!list || settledAt.current !== list.scrollTop) chatSpot.current = readChatSpot(list);
    if (!chatFull) setChatClosed(false);
    setChatFull(!chatFull);
  }
  // Before the effect below: the reader's place is measured in the new width.
  useLayoutEffect(() => { if (host) { if (chatFull) host.dataset.chatFull = "true"; else delete host.dataset.chatFull; } }, [host, chatFull]);
  useLayoutEffect(() => {
    const list = chatList();
    restoreChatSpot(list, chatSpot.current);
    settledAt.current = list?.scrollTop ?? null;
  }, [chatFull]);
  useChatHostSpot(host);
  // Asking for a page while the chat covers it has to show the page, also when it is the page already open underneath.
  const shownPage = useRef(pageKey);
  useEffect(() => {
    if (shownPage.current === pageKey) return;
    shownPage.current = pageKey;
    if (host) setExpanded(false);
    if (chatFull) toggleChatFull();
  }, [pageKey]);
  useEffect(() => {
    if (!host || !(chatFull || expanded)) return;
    const back = (event: Event) => {
      if (!(event.target as Element | null)?.closest?.(SHELL_NAV_SELECTOR)) return;
      setExpanded(false);
      if (chatFull) toggleChatFull();
    };
    document.addEventListener("click", back);
    return () => document.removeEventListener("click", back);
  }, [host, chatFull, expanded]);
  const [ready, setReady] = useState(false);
  const [chatClosed, setChatClosed] = useState(false);
  const [chatDecisions, setChatDecisions] = useState<{ agentId: string; offers: ChatDecisionState[] }>();
  const { extra: extraNeeds, onOpen: openExtraNeed, openAttention, onOpenLane: openNeedLane, proposal, onRefresh, cockpit, more } = useContext(CockpitNeedsContext);
  const [moreOpen, setMoreOpen] = useState(false);
  // At 0 asks the chip is the way in to Done recently / history: it reopens the collapsed column with More open.
  const [zeroOpen, setZeroOpen] = useState(false);
  const [allScope, setAllScope] = useState(false);
  const [approving, setApproving] = useState(false);
  const [needsExpanded, setNeedsExpanded] = useState(false);
  // An owner action's outcome (a sweep's kept/failed paths, a catch-up's refs) outlives its row: the row leaves the list once the action is done.
  const [sweepResult, setSweepResult] = useState<SweepResult | null>(null);
  const [catchUpResult, setCatchUpResult] = useState<CatchUpResult | null>(null);
  const ownerResults = useRef<OwnerResults>({ onSweep: result => { setSweepResult(result); setCatchUpResult(null); setNeedsOpen(true); }, onCatchUp: result => { setCatchUpResult(result); setSweepResult(null); setNeedsOpen(true); } }).current;
  const resultHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (sweepResult || catchUpResult) resultHeading.current?.focus({ preventScroll: true });
  }, [sweepResult, catchUpResult]);
  const noteChatDecisions = useCallback((agentId: string, offers: ChatDecisionState[]) => {
    setChatDecisions({ agentId, offers });
  }, []);
  const [needsOpen, setNeedsOpen] = useState<boolean>();
  const [reveal, setReveal] = useState<RailReveal>();
  const [below, setBelow] = useState(0);
  const listBody = useRef<HTMLDivElement>(null);
  const needsId = useId();
  const toggleCountId = useId();
  const stack = useRef<HTMLElement | null>(host ?? null);
  const [wide, setWide] = useState(false);
  // New look on a narrow screen: the page or the chat fills the window. Both stay laid out (CSS hides one), so each keeps its place.
  const showPanels = wide || expanded || skinOn;
  // Collapsed drawer outside a lane: the composer alone stays visible (a lane has its own composer).
  // True while a lane's own chat composer is on screen in the centre, so the drawer does not need to offer a second one.
  const centreComposer = useComposer(".shell-v2-center footer.composer textarea");
  const chatReady = useComposer(ONE_CHAT_COMPOSER);
  const compact = !showPanels && !centreComposer;
  useLayoutEffect(() => { if (host) { if (compact) host.dataset.compact = "true"; else delete host.dataset.compact; } }, [host, compact]);
  // Keep the composer visible until the breakpoint listener can read its focus.
  useLayoutEffect(() => {
    if (host) host.dataset.narrowView = wide ? "wide" : expanded ? "chat" : "page";
  }, [host, wide, expanded]);
  useEffect(() => {
    if (!host) return;
    const show = () => setExpanded(true);
    window.addEventListener(ONE_CHAT_SHOW_EVENT, show);
    return () => window.removeEventListener(ONE_CHAT_SHOW_EVENT, show);
  }, [host]);
  // Narrow screens stack the page above a lane's chat: bring its composer into view when the chat arrives (the owner can scroll away afterwards).
  useEffect(() => {
    if (!centreComposer || !window.matchMedia("(max-width: 1090px)").matches) return;
    const area = document.querySelector<HTMLElement>(".shell-v2-center footer.composer textarea");
    if (area && area.getBoundingClientRect().bottom > window.innerHeight) area.scrollIntoView({ block: "center" });
  }, [centreComposer]);
  const views = useSyncExternalStore(subscribeTree, readViews, readViews);
  const view = projectId === null ? undefined : views.find(v => v.team.id.toLowerCase() === projectId.toLowerCase());
  // The project's own Overlord; without one, a start screen for this project. Another chat opens there only when the owner picks it.
  const { target, start: noOverlord, other } = rightChatFor(views, projectId, useFallbackChatChoice(projectId));
  const rosterLoaded = useSyncExternalStore(subscribeTree, readRosterLoaded, readRosterLoaded);
  const [, redrawStart] = useState(0);
  const startHere = noOverlord && onStartOverlord ? () => {
    void Promise.resolve(onStartOverlord(noOverlord)).finally(() => redrawStart(n => n + 1));
    redrawStart(n => n + 1);
  } : undefined;
  const otherName = other?.kind === "hub-overlord" ? `${other.view?.team.name || "VibeSquad"}'s Overlord` : other?.label;
  // Leaving the project drops the pick, so coming back never lands in someone else's chat.
  const lastProject = useRef(projectId);
  useEffect(() => {
    if (lastProject.current !== projectId && lastProject.current !== null) chooseFallbackChat(lastProject.current, null);
    lastProject.current = projectId;
  }, [projectId]);
  // The new Overlord is live: the first message moves into its box, unsent.
  const ownOverlordId = target.kind === "project-overlord" ? target.agent.id : null;
  useEffect(() => {
    if (!ownOverlordId || projectId === null) return;
    chooseFallbackChat(projectId, null);
    const text = getDraft(startDraftKey(projectId));
    if (!text.trim()) return;
    clearDraft(startDraftKey(projectId));
    const minLen = addOverlordPrompt(ownOverlordId, text);
    if (!document.activeElement || document.activeElement === document.body) focusOneChat(ownOverlordId, { minLen, atEnd: true });
  }, [ownOverlordId, projectId]);
  const overlord = target.agent ?? undefined;
  const startView = view ?? views.find(v => v.team.id.toLowerCase() === "vibesquad") ?? views[0];
  const chatView = target.view;
  const isOverlord = target.kind === "project-overlord" || target.kind === "hub-overlord";
  const hubFallback = target.kind !== "project-overlord" && projectId !== null;
  const noteFallback = target.kind !== "project-overlord" && target.note !== null;
  const laneCount = chatView?.lanes.filter(lane => lane.members.length > 0).length ?? 0;
  const directingLanes = chatView?.team.controller === "one-chat"
    ? "single project chat"
    : `directing ${laneCount} ${laneCount === 1 ? "lane" : "lanes"}`;
  const workingCount = liveRunning(chatView ? chatView.members.filter(isWorkingAgent).length : 0, link);
  const workingAgentsLabel = link === "up"
    ? `${workingCount} ${workingCount === 1 ? "agent" : "agents"} working`
    : "";
  const chatLabel = !overlord ? "Chat" : target.kind === "project-overlord" ? "Overlord chat" : `${target.label.split(" · ")[0]} chat`;
  const bugs = quickBugsPinForSquad(view);
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  const canDecide = role === "owner" && !readOnly;
  const chatOffers = chatDecisions?.agentId === overlord?.id ? chatDecisions?.offers ?? [] : [];
  // Chat offers belong to the resolved chat project (the hub on Home), so mirror-suppress against it, not the null route.
  const chatProjectId = chatView?.team.id ?? projectId;
  const chatLaneId = overlord
    ? chatView?.members.find(member => member.agent.id === overlord.id)?.laneId
    : hubPinForSquad(view)?.lane.id;
  // One selector (cockpitNeeds) builds every card; this header count and the project's rail badge read the same list.
  // In a hub fallback the shown chat is not this project's: its offers stay in that chat and mirror nothing.
  const attentionRows = canDecide && view ? needsYouRows([view], Date.now()) : [];
  const cardInput = { decisions: items, offers: chatOffers, offersBelong: !hubFallback, offerAgentId: overlord?.id,
    chatProjectId, attention: attentionRows, extra: extraNeeds };
  const projectCards = cockpitNeeds({ ...cardInput, projectId });
  // Cockpit: asks in other projects are never "all clear". With none here the panel lists them; otherwise "+N other" widens it on demand.
  const allCards = cockpit && projectId !== null ? cockpitNeeds({ ...cardInput, projectId: null }) : projectCards;
  const hiddenAsks = Math.max(0, allCards.length - projectCards.length);
  const scopeAll = cockpit === true && projectId !== null && hiddenAsks > 0 && (allScope || projectCards.length === 0);
  const needsCards = scopeAll ? allCards : projectCards;
  const openChatOffers = needsCards.filter(card => card.offer).map(card => card.offer!);
  const decisions = needsCards.filter(card => card.decision).map(card => card.decision!);
  const otherCards = needsCards.filter(card => !card.offer && !card.decision);
  const listed = needsCards.length;
  // One number: the Decide badge's (every surface shows the published portfolio total). The rail lists this project's rows
  // and says how many more wait in other lanes and projects; the two always add up to the badge.
  const published = usePublishedAttention();
  const publishedIncomplete = Boolean(canDecide && published && published.incomplete);
  const publishedLoading = Boolean(canDecide && published && published.loading);
  const publishedUnreadable = canDecide && published ? (published.unreadable ?? 0) : 0;
  const publishedUnknown = Boolean(canDecide && published && isDecideCountDash(published.total, publishedUnreadable, publishedIncomplete));
  const decisionCount = canDecide && published ? Math.max(listed, published.total ?? 0) : listed;
  const moreElsewhere = decisionCount - listed;
  const extraTip = otherCards.length ? ` (including ${otherCards.length} attention, blocked or proposal row${otherCards.length === 1 ? "" : "s"})` : "";
  const showNeeds = needsOpen ?? (publishedUnknown || publishedIncomplete || publishedUnreadable > 0 || decisionCount > 0 || !!sweepResult || !!catchUpResult);
  // Cockpit: no asks anywhere means no Needs-you column, only the header chip. Never collapse when the count is unknown or incomplete.
  const collapsed = cockpit === true && !publishedUnknown && !publishedIncomplete && publishedUnreadable === 0 && decisionCount === 0 && !refreshError && !zeroOpen && !sweepResult && !catchUpResult; // an owner action's outcome outlives its row, so the column stays until it is closed
  useEffect(() => {
    if (!cockpit || !canDecide) return publishNeedsChip(null);
    publishNeedsChip({ count: decisionCount, hidden: 0, incomplete: publishedIncomplete, unreadable: publishedUnreadable, loading: publishedLoading });
  });
  useEffect(() => () => publishNeedsChip(null), []);
  // The header Decide count (non-cockpit pages and the C1 link) reads the same number as this list.
  useEffect(() => {
    if (!canDecide) return;
    publishRailNeeds({ projectId, count: decisionCount });
    return () => publishRailNeeds(null);
  }, [canDecide, projectId, decisionCount]);
  useEffect(() => {
    const open = () => { setExpanded(true); setNeedsOpen(true); if (decisionCount === 0 && hiddenAsks === 0) { setZeroOpen(true); setMoreOpen(true); }
      // The chip revealed the rail: focus lands on the Needs you header (the keyboard owner is not left on a button that has just moved the view).
      requestAnimationFrame(() => requestAnimationFrame(() => {
        stack.current?.querySelector<HTMLElement>('section[aria-label="Needs you"] .shell-v2-right-disclosure')?.focus({ preventScroll: true });
        // At 0 asks the chip's job is Done recently: land it in the More body's own scroll region (not the page).
        if (decisionCount === 0 && hiddenAsks === 0) {
          const body = stack.current?.querySelector<HTMLElement>(".shell-v2-right-more-body");
          const done = body?.querySelector<HTMLElement>('section[aria-label="Done recently"]');
          if (body && done) body.scrollTop += done.getBoundingClientRect().top - body.getBoundingClientRect().top;
        }
      }));
    };
    window.addEventListener(NEEDS_CHIP_OPEN_EVENT, open);
    return () => window.removeEventListener(NEEDS_CHIP_OPEN_EVENT, open);
  }, [hiddenAsks, decisionCount]);
  const [showAll, setShowAll] = useState(false);
  const focusNew = useRef<string | null>(null);
  // One click reveals every decision past the limit and moves focus to the first newly shown row.
  const revealAll = useCallback((firstNewId: string | undefined) => {
    focusNew.current = firstNewId ?? null;
    setShowAll(true);
  }, []);
  const shownDecisions = showAll ? decisions : decisions.slice(0, RIGHT_STACK_DECISION_LIMIT);
  const moreDecisions = decisions.length - shownDecisions.length;
  const [openRows, setOpenRows] = useState<ReadonlySet<string>>(new Set());
  const noteRowOpen = useCallback((id: string, isOpen: boolean) => setOpenRows(rows => {
    if (rows.has(id) === isOpen) return rows;
    const next = new Set(rows);
    if (isOpen) next.add(id); else next.delete(id);
    return next;
  }), []);
  // A hidden list reports nothing open: closing Needs you gives Bugs hits and the transcript their room back.
  const decisionOpen = showNeeds && openRows.size > 0;
  const rowIds = useRef(new Set<string>());
  const allIds = useRef(new Set<string>());
  allIds.current = new Set(decisions.map(d => d.id));
  rowIds.current = new Set([...openChatOffers.map(o => o.id), ...shownDecisions.map(d => d.id), ...otherCards.map(card => card.id)]);

  useLayoutEffect(() => {
    const media = window.matchMedia("(min-width: 1091px)");
    const update = () => {
      setWide(media.matches);
      // The window got narrow while the owner was typing in the chat: keep the chat in front.
      if (host && !media.matches && host.contains(document.activeElement)) setExpanded(true);
    };
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  // A link elsewhere (Build strip, Direction) opens the rail at one decision, also from the collapsed narrow-layout stack.
  useEffect(() => {
    const onReveal = (event: Event) => {
      const detail = (event as CustomEvent<RailReveal>).detail;
      if (!detail) return;
      setExpanded(true);
      setNeedsOpen(true);
      // No row named (a plain "open Needs you" link): expanding the stack and the list is the whole job.
      if (!detail.id) return;
      setReveal(detail);
      // A decision past the list limit gets its row now, then opens like any other.
      if (!rowIds.current.has(detail.id)) setShowAll(true);
      // No row to open (a mirrored decision): land on the Needs you header instead.
      if (!rowIds.current.has(detail.id) && !allIds.current.has(detail.id)) requestAnimationFrame(() => {
        const header = stack.current?.querySelector<HTMLElement>('section[aria-label="Needs you"] .shell-v2-right-disclosure');
        header?.scrollIntoView({ block: "nearest" });
        header?.focus({ preventScroll: true });
      });
    };
    window.addEventListener(RAIL_REVEAL_EVENT, onReveal);
    return () => window.removeEventListener(RAIL_REVEAL_EVENT, onReveal);
  }, []);

  useEffect(() => {
    const id = focusNew.current;
    if (!id || !showAll) return;
    focusNew.current = null;
    const row = [...(stack.current?.querySelectorAll<HTMLElement>("[data-need-id]") ?? [])].find(el => el.dataset.needId === id);
    scrollRowIntoList(row ?? null);
    row?.querySelector<HTMLElement>(".shell-v2-right-fold, .shell-v2-right-need-open")?.focus({ preventScroll: true });
  }, [showAll]);

  // "+N more": the rows the list's scroll area cuts off at its lower edge.
  useEffect(() => {
    const body = listBody.current;
    if (!body) return setBelow(0);
    const count = () => {
      const edge = body.getBoundingClientRect().bottom + 1;
      // Rows cut off by the list edge, plus the decisions past the list limit (their "N more" link sits at the bottom).
      const cut = [...body.querySelectorAll<HTMLElement>(":scope > ul > li")].filter(li => li.getBoundingClientRect().top >= edge).length;
      const tail = body.querySelector<HTMLElement>(":scope > p:last-child");
      setBelow(body.hidden ? 0 : cut + (cut > 0 || (tail && tail.getBoundingClientRect().bottom > edge) ? Math.max(0, moreDecisions) : 0));
    };
    count();
    const observer = new ResizeObserver(count);
    observer.observe(body);
    const list = body.querySelector("ul");
    if (list) observer.observe(list);
    body.addEventListener("scroll", count, { passive: true });
    return () => {
      observer.disconnect();
      body.removeEventListener("scroll", count);
    };
  }, [showPanels, showNeeds, decisionCount, canDecide, needsExpanded, moreDecisions, showAll]);

  useEffect(() => {
    let active = true;
    void refreshDecisions().then(() => { if (active) setReady(true); });
    return () => { active = false; };
  }, []);

  const toggleCountSource = published?.total === null && decisionCount === 0 ? null : decisionCount;
  const toggleBadge = formatDecideCount(toggleCountSource, publishedUnreadable, publishedIncomplete);
  const toggleUnknown = isDecideCountDash(toggleCountSource, publishedUnreadable, publishedIncomplete);
  const showToggleCount = canDecide && (publishedUnknown || decisionCount > 0);
  const toggleTitle = toggleUnknown
    ? (publishedLoading ? "Checking what needs you…" : "Count unknown")
    : publishedIncomplete || publishedUnreadable > 0
      ? `${decisionCount}+ waiting`
      : `${decisionCount} waiting`;
  const content = <>
      {skinOn ? <button className="shell-v2-chat-switch mock-b1" type="button" data-testid="shell-v2-chat-switch"
        onClick={() => setExpanded(value => !value)}>{expanded ? "Back to page" : `Open ${chatLabel}`}</button>
      : <button className="shell-v2-right-toggle" type="button" aria-expanded={expanded} data-chat-label={chatLabel}
        aria-describedby={showToggleCount ? toggleCountId : undefined}
        onClick={() => setExpanded(value => !value)}>
        <span className="shell-v2-right-toggle-chevron" aria-hidden="true" />
        <span className="shell-v2-right-toggle-label">Needs you, Bugs and Overlord</span>
        {showToggleCount && <span id={toggleCountId} className="shell-v2-right-toggle-count" data-unknown={toggleUnknown || undefined} title={toggleTitle}>
          {toggleBadge}{!toggleUnknown && <span className="shell-v2-right-toggle-waiting"> waiting</span>}</span>}
      </button>}
      {(showPanels || compact) && <OpenRowsContext.Provider value={noteRowOpen}><div className="shell-v2-right-panels">
        {showPanels && <BugsHitsPanel key={projectId} projectId={projectId} decisionOpen={false} openBugs={bugs && view && (
          <button type="button" onClick={() => onOpenLane(view.team.id, "_bugs")}>Open Bugs</button>
        )} />}
        <section id="shell-v2-overlord-chat" className={skinOn ? "shell-v2-right-chat-panel mock-win" : "shell-v2-right-chat-panel"} aria-label={overlord ? chatLabel : "Chat"}>
          {skinOn ? (
            <header className="mock-vbar shell-v2-mock-vbar" data-testid="shell-v2-chat-vbar">
              <h2 className="mock-px">{isOverlord || !overlord ? "Overlord" : "Chat"}</h2>
              {target.kind === "hub-overlord" && hubFallback && <span className="shell-v2-right-chat-lanes" data-wrap title="This project has no running Overlord, so you are talking to the hub Overlord. Messages here go to the hub, not to this project.">hub chat · no Overlord</span>}
              {overlord && !isOverlord && <span className="shell-v2-right-chat-lanes" data-wrap title="The hub Overlord isn't running, so this chat goes to the lead named in the To line.">{target.label}</span>}
              {isOverlord && !hubFallback && workingAgentsLabel && <span className="shell-v2-right-chat-lanes" title={`${workingAgentsLabel} · ${directingLanes}`}>{workingAgentsLabel}</span>}
              <button
                type="button"
                className="mock-t shell-v2-chat-full-btn"
                data-testid="shell-v2-chat-full-toggle"
                aria-pressed={chatFull}
                onClick={toggleChatFull}
              >
                {chatFull ? "Back to side" : "Full size"}
              </button>
              <span className="mock-win-btns" aria-hidden="true">
                <span className="mock-win-btn-min" />
                <span className="mock-win-btn-max" />
                <span className="mock-win-btn-close" />
              </span>
            </header>
          ) : (
            <header>
              <h2><img src={bustUrl("overlord")} alt="" width={20} height={20} />{isOverlord || !overlord ? "Overlord" : "Chat"}</h2>
              {target.kind === "hub-overlord" && hubFallback && <span className="shell-v2-right-chat-lanes" data-wrap title="This project has no running Overlord, so you are talking to the hub Overlord. Messages here go to the hub, not to this project.">hub chat · this project has no Overlord</span>}
              {overlord && !isOverlord && <span className="shell-v2-right-chat-lanes" data-wrap title="The hub Overlord isn't running, so this chat goes to the lead named in the To line.">{target.label}</span>}
              {isOverlord && !hubFallback && <span className="shell-v2-right-chat-lanes" title={directingLanes}>{directingLanes}</span>}
              {overlord && <button type="button" aria-expanded={!chatClosed} onClick={() => setChatClosed(value => !value)}>
                {chatClosed ? "Expand chat" : "Minimize chat"}
              </button>}
            </header>
          )}
          {canDecide && chatProjectId && chatLaneId && <UndeliveredOwnerMessages key={`${chatProjectId}/${chatLaneId}`} team={chatProjectId} lane={chatLaneId} targetId={overlord?.id} />}
          <OneChatAsks projectId={projectId} chatReady={chatReady} reveal={reveal} onDecide={onDecide} />
          {overlord
            ? <>
              <p className="shell-v2-right-chat-to" data-testid="shell-v2-right-chat-to" data-target-id={overlord.id} data-explicit={noteFallback || undefined}>To: <strong>{target.label}</strong>{target.kind === "hub-overlord" ? (hubFallback ? " (this project has none)" : "") : target.note && ` — ${target.note}`}</p>
              {noOverlord && <p className="shell-v2-right-chat-own"><button type="button" data-testid="shell-v2-back-to-start" onClick={() => chooseFallbackChat(noOverlord.team.id, null)}>Back to {noOverlord.team.name || noOverlord.team.id}</button></p>}
              {(compact || chatClosed) && <LatestReceipt chatId={overlord.id} />}
              <div className="shell-v2-right-chat" data-minimized={chatClosed || undefined}>
                <MockChatContext.Provider value={mockChat}><AgentDrawer key={handoffMountKey(overlord)} agent={overlord} onClose={() => setChatClosed(true)}
                  chatOnly pinDecisions compactOverlordChat decisionsInRail={skinOn || !hubFallback} compactTarget={isOverlord ? undefined : target.label}
                  compactProjectId={chatProjectId ?? undefined}
                  onSuccessor={onSuccessor ? (profileName, draft) => {
                    // A picked provider switches in place; without one, the Classic dialog asks which.
                    const lead = chatView?.members.find(m => m.agent.id === overlord.id);
                    if (profileName && chatView && lead) startOneChatSwap({ view: chatView, lead, profileName, draft });
                    else onSuccessor(overlord.id, profileName, draft);
                  } : undefined}
                  onChatDecisions={noteChatDecisions}
                  composerPrompts={(canDecide || skinOn) && (
                    <div className="shell-v2-right-prompts" role="group" aria-label={isOverlord ? "Overlord prompts" : "Chat prompts"}>
                      {canDecide && overlordPrompts.map(([label, prompt]) => <button type="button" key={label} title={prompt}
                        onClick={() => { const minLen = addOverlordPrompt(overlord.id, prompt); if (skinOn) focusOneChat(overlord.id, { minLen, atEnd: true }); }}>{label}</button>)}
                      {skinOn && <span className="shell-v2-right-traffic-slot" ref={setTrafficSlot} />}
                    </div>
                  )}
                /></MockChatContext.Provider>
              </div></>
            : noOverlord ? <NoOverlordYet key={noOverlord.team.id} view={noOverlord} other={otherName} checking={!rosterLoaded && link !== "down"}
              error={overlordError?.squadId.toLowerCase() === noOverlord.team.id.toLowerCase() ? overlordError.message : null}
              busy={overlordStarting(noOverlord.team.id)} onStart={startHere}
              onOther={other?.agent ? () => chooseFallbackChat(noOverlord.team.id, other.agent!.id) : undefined} />
            : <div role="status" className="shell-v2-right-chat-none" data-testid="shell-v2-right-chat-none">
              <p>To: <strong>nobody</strong> — hub Overlord isn't running and no lead is live, so there is no one to message.</p>
              <StartOverlordRecovery error={startView && overlordError?.squadId.toLowerCase() === startView.team.id.toLowerCase() ? overlordError.message : null} busy={overlordBusy} onStart={onStartOverlord && startView ? () => void onStartOverlord(startView) : undefined} />
            </div>}
        </section>
      </div></OpenRowsContext.Provider>}
      {approving && proposal && canDecide && <ApprovalDialog slot={proposal} close={() => setApproving(false)} refresh={() => onRefresh?.()} />}
  </>;
  return host ? createPortal(content, host) : (
    <aside ref={stack} className="shell-v2-right-stack" data-compact={compact || undefined} data-chat-full={skinOn && chatFull ? "true" : undefined} aria-label="Cockpit right stack" data-testid="shell-v2-right-stack">
      {content}
    </aside>
  );
}

/** Where the transcript is hidden (compact drawer, minimized chat) the last verb receipt still shows, so a verb is never silent. */
function LatestReceipt({ chatId }: { chatId: string }) {
  const last = useOneChatReceipts(chatId, true).at(-1);
  if (!last) return null;
  // The one live-region node; the transcript's own lines are plain rows, so a verb announces once.
  return <div className="one-chat-receipt one-chat-receipt-latest" role={last.tone === "err" ? "alert" : "status"} data-tone={last.tone} data-testid="one-chat-receipt-latest"><time dateTime={last.ts}>{new Date(last.ts).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}</time> {last.text}</div>;
}
