import { type ReactNode, useCallback, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { withoutChatDecisionMirrors } from "./attentionItems";
import type { ChatDecisionState } from "./DecisionCard";
import { AgentDrawer } from "./AgentDrawer";
import { bustUrl } from "./boringBusts";
import {
  buildAnswerBatch, classifyDecisionRow, dispatchAnswerBatch, hasDecisionOptions, isUnresolvedBareLean,
  leanStage, notChoiceLabel, refreshDecisions, resolveLeanAlt, useDecisionRefreshError, useOpenDecisions,
  type DecisionItem, type StagedChoice,
} from "./BoringDecisionDesk";
import { CockpitNeedsContext } from "./shellV2CockpitNeeds";
import { ChatDecisionContext, DecisionCard } from "./DecisionCard";
import { ChatProposalApplyCard } from "./ChatProposalApplyCard";
import { getDraft, setDraft } from "./drafts";
import type { OpenSuccessor } from "./handoffDraft";
import { etClock, etDateTime } from "./etTime";
import { quickBugsPinForSquad } from "./pins";
import { applyProposalIn } from "./proposalChatLogic";
import { fetchBugsHits, subscribeBugsHits, type BugsHits } from "./shellV2BugsHits";
import { RIGHT_STACK_DECISION_LIMIT, rightStackAnswerError, rightStackDecisions } from "./shellV2RightStackLogic";
import { skyZonesFor } from "./skyZonesLogic";
import { derived, subscribeTree } from "./ui";
import { useDeviceRole, useLocalReadOnly } from "./userName";
import "./shellV2RightStack.css";
import "./shellV2Chat.css";

const pendingAnswers = new Set<string>();
const overlordPrompts = [
  ["Status", "Give me a status update."],
  ["Cut scope", "What scope could we cut?"],
  ["Blocked?", "What's blocked?"],
  ["Hits", "Focus on the preview hits."],
] as const;

function addOverlordPrompt(agentId: string, prompt: string) {
  const key = `${agentId}:draft`;
  const draft = getDraft(key);
  setDraft(key, draft.trim() ? `${draft}\n${prompt}` : prompt);
}

function DecisionRow({ item, defaultOpen }: { item: DecisionItem; defaultOpen: boolean }) {
  const [folded, setFolded] = useState(!defaultOpen);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [proposalId, setProposalId] = useState<string | null>(null);
  const hasChoices = hasDecisionOptions(item);
  // Hide blank options but keep each one's ORIGINAL index: the server resolves `alt:N` against the unfiltered array.
  const alts = hasChoices ? (item.alts ?? []).map((alt, index) => ({ alt, index })).filter(o => o.alt.trim()) : [];
  const letteredLean = resolveLeanAlt(item);
  const trimmedLean = item.lean?.trim();
  const leanAlt = letteredLean >= 0 || !trimmedLean ? letteredLean : (alts.find(o => o.alt.trim() === trimmedLean)?.index ?? -1);
  const explicitLean = hasChoices && letteredLean < 0 && !isUnresolvedBareLean(item) ? trimmedLean : undefined;
  const lean = leanAlt < 0 ? explicitLean : undefined;

  async function choose(choice: StagedChoice, label: string) {
    const proposal = applyProposalIn(label);
    if (proposal) {
      setProposalId(proposal);
      return;
    }
    if (pendingAnswers.has(item.id)) return;
    pendingAnswers.add(item.id);
    setSending(true);
    setError("");
    try {
      const answer = buildAnswerBatch([item], { [item.id]: choice });
      const response = await dispatchAnswerBatch(answer);
      setError(rightStackAnswerError(item.id, response) ?? "");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not send the decision.");
    } finally {
      pendingAnswers.delete(item.id);
      setSending(false);
    }
  }

  return (
    <li className="shell-v2-right-decision" aria-busy={sending} data-folded={folded || undefined}>
      <h3><button type="button" className="shell-v2-right-fold" aria-expanded={!folded} title={item.ask} onClick={() => setFolded(value => !value)}>
        <span className="shell-v2-right-chevron" aria-hidden="true" /><span className="shell-v2-right-fold-text">{item.ask}</span></button></h3>
      <p className="shell-v2-right-reason">{item.decides || item.lane || item.squadName || item.squad}</p>
      <div className="shell-v2-right-actions" role="group" aria-label={item.ask}>
        {lean && <button type="button" className="boring-decision-choice is-lean suggested" disabled={sending} title={lean}
          onClick={() => void choose(leanStage(item), lean)}>{lean}</button>}
        {alts.map(({ alt, index }) => (
          <button key={index} type="button" className={index === leanAlt ? "boring-decision-choice is-lean suggested" : "boring-decision-choice"}
            disabled={sending} title={alt} onClick={() => void choose({ choice: `alt:${index}` }, alt)}>{alt}</button>
        ))}
        {explicitLean && classifyDecisionRow(item) === "yesno" && (
          <button type="button" className="boring-decision-choice is-not" disabled={sending}
            onClick={() => void choose({ choice: "not" }, "")}>{notChoiceLabel({ lean, alts: alts.map(o => o.alt) })}</button>
        )}
        {!lean && alts.length === 0 && <a href="?view=decisions">Open Decision Desk</a>}
      </div>
      {proposalId && <ChatProposalApplyCard key={proposalId} teamId={item.squad} proposalId={proposalId}
        onDismiss={() => setProposalId(null)} />}
      {error && <p role="alert" className="shell-v2-right-error">{error}</p>}
    </li>
  );
}

/** A chat decision as a one-line row in Needs you; its card (answer, alternatives, reply, dismiss) opens in place. */
function RailChatDecision({ offer, defaultOpen, children }: { offer: ChatDecisionState; defaultOpen: boolean; children: ReactNode }) {
  const [folded, setFolded] = useState(!defaultOpen);
  const bodyId = useId();
  return <li className="shell-v2-right-decision shell-v2-right-chat-decision" data-testid="needs-you-chat-decision" data-folded={folded || undefined}>
    <h3><button type="button" className="shell-v2-right-fold" aria-expanded={!folded} aria-controls={bodyId} title={offer.summary}
      onClick={() => setFolded(value => !value)}><span className="shell-v2-right-chevron" aria-hidden="true" /><span className="shell-v2-right-fold-text">{offer.summary}</span></button></h3>
    <div id={bodyId} className="shell-v2-right-chat-decision-body" hidden={folded}>{children}</div>
  </li>;
}

function BugsHitsPanel({ projectId, openBugs }: { projectId: string | null; openBugs: ReactNode }) {
  const bugsId = useId();
  const [open, setOpen] = useState<boolean>();
  const [data, setData] = useState<BugsHits | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  function retry() {
    setOpen(true);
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

  const showHits = open ?? (failed || !!data?.hits.length);

  return (
    <section aria-label="Bugs hits">
      <header>
        <h2><button type="button" className="shell-v2-right-disclosure" aria-expanded={showHits}
          aria-controls={bugsId} onClick={() => setOpen(!showHits)}>
          <span className="shell-v2-right-chevron" aria-hidden="true" />Bugs hits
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

const readViews = () => derived().views;
export function ShellV2RightStack({ projectId, onOpenLane, onSuccessor }: {
  projectId: string | null;
  onOpenLane: (projectId: string, laneId: string) => void;
  onSuccessor?: OpenSuccessor;
}) {
  const items = useOpenDecisions();
  const refreshError = useDecisionRefreshError();
  const [ready, setReady] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [chatClosed, setChatClosed] = useState(false);
  const [chatDecisions, setChatDecisions] = useState<{ agentId: string; offers: ChatDecisionState[] }>();
  const { extra: extraNeeds, onOpen: openExtraNeed } = useContext(CockpitNeedsContext);
  const [needsExpanded, setNeedsExpanded] = useState(false);
  const noteChatDecisions = useCallback((agentId: string, offers: ChatDecisionState[]) => {
    setChatDecisions({ agentId, offers });
  }, []);
  const [needsOpen, setNeedsOpen] = useState<boolean>();
  const needsId = useId();
  const stack = useRef<HTMLElement>(null);
  const [wide, setWide] = useState(false);
  const showPanels = wide || expanded;
  const views = useSyncExternalStore(subscribeTree, readViews, readViews);
  const view = projectId === null ? undefined : views.find(v => v.team.id.toLowerCase() === projectId.toLowerCase());
  const overlord = skyZonesFor(view).overlord.member?.agent;
  const laneCount = view?.lanes.filter(lane => lane.members.length > 0).length ?? 0;
  const directingLanes = `directing ${laneCount} ${laneCount === 1 ? "lane" : "lanes"}`;
  const bugs = quickBugsPinForSquad(view);
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  const canDecide = role === "owner" && !readOnly;
  const chatOffers = chatDecisions?.agentId === overlord?.id ? chatDecisions?.offers ?? [] : [];
  const openChatOffers = chatOffers.filter(offer => !offer.answered);
  const decisions = withoutChatDecisionMirrors(rightStackDecisions(items, projectId), projectId, chatOffers);
  const decisionCount = openChatOffers.length + decisions.length + extraNeeds.length;
  const showNeeds = needsOpen ?? decisionCount > 0;
  const moreDecisions = decisions.length - RIGHT_STACK_DECISION_LIMIT;

  useLayoutEffect(() => {
    const cockpit = stack.current?.parentElement?.classList.contains("shell-v2-cockpit-grid");
    const media = window.matchMedia(cockpit ? "(min-width: 1091px)" : "(min-width: 1600px)");
    const update = () => setWide(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);

  useEffect(() => {
    let active = true;
    void refreshDecisions().then(() => { if (active) setReady(true); });
    return () => { active = false; };
  }, []);

  return (
    <aside ref={stack} className="shell-v2-right-stack" aria-label="Cockpit right stack" data-testid="shell-v2-right-stack">
      <button className="shell-v2-right-toggle" type="button" aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}>Needs you, Bugs and Overlord</button>
      {showPanels && <div className="shell-v2-right-panels">
        {canDecide && <section aria-label="Needs you" data-expanded={needsExpanded || undefined}>
          <header>
            <h2><button type="button" className="shell-v2-right-disclosure" aria-expanded={showNeeds}
              aria-controls={needsId} onClick={() => setNeedsOpen(!showNeeds)}>
              <span className="shell-v2-right-chevron" aria-hidden="true" />Needs you {decisionCount > 0 && <span className="shell-v2-right-count">{decisionCount}</span>}
            </button></h2>
            {decisionCount > 0 && <button type="button" className="shell-v2-right-expand" aria-pressed={needsExpanded}
              onClick={() => setNeedsExpanded(value => !value)}>{needsExpanded ? "Collapse" : "Expand"}</button>}
            <a href="?view=decisions">All projects</a>
          </header>
          {refreshError && <p role="alert">Could not refresh decisions. <button type="button" onClick={() => void refreshDecisions()}>Retry</button></p>}
          <div id={needsId} className="shell-v2-right-disclosure-body" hidden={!showNeeds}>
            {decisionCount > 0 ? <>
              <ul aria-label="Open decisions">
                {overlord && openChatOffers.map(offer => <RailChatDecision key={offer.id} offer={offer} defaultOpen={decisionCount === 1}>
                  <ChatDecisionContext.Provider value={{ hasHeader: true }}>
                    <DecisionCard agentId={overlord.id} offer={offer} variant="pin" />
                  </ChatDecisionContext.Provider>
                </RailChatDecision>)}
                {decisions.slice(0, RIGHT_STACK_DECISION_LIMIT).map(item => <DecisionRow key={item.id} item={item} defaultOpen={decisionCount === 1} />)}
                {extraNeeds.map(need => <li key={need.id} className="shell-v2-right-decision shell-v2-right-need" data-testid="needs-you-other">
                  <button type="button" className="shell-v2-right-need-open" title={`${need.laneName} · ${need.title} — open Decide`} onClick={openExtraNeed}>
                    <strong>{need.title}</strong>
                    <span>{need.laneName} · {need.reason}</span>
                    <span className="shell-v2-right-need-go">Decide <span aria-hidden="true">→</span></span>
                  </button>
                </li>)}
              </ul>
              {moreDecisions > 0 && <p><a href="?view=decisions">{moreDecisions} more</a></p>}
            </> : !refreshError && <p role="status">{ready ? "No open decisions." : "Loading decisions…"}</p>}
          </div>
        </section>}
        <BugsHitsPanel key={projectId} projectId={projectId} openBugs={bugs && view && (
          <button type="button" onClick={() => onOpenLane(view.team.id, "_bugs")}>Open Bugs</button>
        )} />
        <section id="shell-v2-overlord-chat" className="shell-v2-right-chat-panel" aria-label="Overlord chat">
          <header>
            <h2><img src={bustUrl("overlord")} alt="" width={20} height={20} />Overlord</h2>
            {overlord && <span className="shell-v2-right-chat-lanes" title={directingLanes}>{directingLanes}</span>}
            {overlord && <button type="button" aria-expanded={!chatClosed} onClick={() => setChatClosed(value => !value)}>
              {chatClosed ? "Open chat" : "Hide chat"}
            </button>}
          </header>
          {overlord
            ? <div className="shell-v2-right-chat" hidden={chatClosed}>
                <AgentDrawer key={overlord.id} agent={overlord} onClose={() => setChatClosed(true)}
                  chatOnly pinDecisions compactOverlordChat decisionsInRail
                  onSuccessor={onSuccessor ? (profileName, draft) => onSuccessor(overlord.id, profileName, draft) : undefined}
                  onChatDecisions={noteChatDecisions}
                  composerPrompts={canDecide && (
                    <div className="shell-v2-right-prompts" role="group" aria-label="Overlord prompts">
                      {overlordPrompts.map(([label, prompt]) => <button type="button" key={label} title={prompt}
                        onClick={() => addOverlordPrompt(overlord.id, prompt)}>{label}</button>)}
                    </div>
                  )}
                />
              </div>
            : <p>{projectId ? "No Overlord is running for this project." : "Choose a project to chat with its Overlord."}</p>}
        </section>
      </div>}
    </aside>
  );
}
