import { type MouseEvent, type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { withoutChatDecisionMirrors } from "./attentionItems";
import type { ChatDecisionState } from "./DecisionCard";
import { AgentDrawer } from "./AgentDrawer";
import { bustUrl } from "./boringBusts";
import {
  buildAnswerBatch, classifyDecisionRow, dispatchAnswerBatch, GrantOverrideButton, hasDecisionOptions, isUnresolvedBareLean,
  leanStage, notChoiceLabel, refreshDecisions, resolveLeanAlt, useDecisionRefreshError, useOpenDecisions,
  type DecisionItem, type StagedChoice,
} from "./BoringDecisionDesk";
import { ChatProposalApplyCard } from "./ChatProposalApplyCard";
import { getDraft, setDraft } from "./drafts";
import type { OpenSuccessor } from "./handoffDraft";
import { startOneChatSwap } from "./oneChatSwap";
import { etClock, etDateTime } from "./etTime";
import { quickBugsPinForSquad } from "./pins";
import { applyProposalIn } from "./proposalChatLogic";
import { fetchBugsHits, subscribeBugsHits, type BugsHits } from "./shellV2BugsHits";
import { RIGHT_STACK_DECISION_LIMIT, rightStackAnswerError, rightStackDecisions } from "./shellV2RightStackLogic";
import { resolveRightChatTarget } from "./skyZonesLogic";
import type { TeamView } from "./teams";
import { derived, subscribeTree } from "./ui";
import { useDeviceRole, useLocalReadOnly } from "./userName";
import "./shellV2RightStack.css";
import "./shellV2Chat.css";

const pendingAnswers = new Set<string>();
const overlordPrompts = [
  ["Status", "Give me a status update."],
  ["Cut scope", "What scope could we cut?"],
  ["What's blocked?", "What's blocked?"],
  ["Focus on hits", "Focus on the preview hits."],
] as const;

function addOverlordPrompt(agentId: string, prompt: string) {
  const key = `${agentId}:draft`;
  const draft = getDraft(key);
  setDraft(key, draft.trim() ? `${draft}\n${prompt}` : prompt);
}

/** Plain clicks route in-app (keeps demo/session state and the composer); modified clicks keep the link's native behaviour. */
function decideClick(onDecide?: () => void) {
  return onDecide ? (event: MouseEvent<HTMLAnchorElement>) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.button !== 0) return;
    event.preventDefault();
    onDecide();
  } : undefined;
}

function DecisionRow({ item, onDecide }: { item: DecisionItem; onDecide?: () => void }) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [proposalId, setProposalId] = useState<string | null>(null);
  const hasChoices = hasDecisionOptions(item);
  const alts = hasChoices ? item.alts ?? [] : [];
  const letteredLean = resolveLeanAlt(item);
  const trimmedLean = item.lean?.trim();
  const leanAlt = letteredLean >= 0 || !trimmedLean ? letteredLean : alts.findIndex(alt => alt.trim() === trimmedLean);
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
    <li className="shell-v2-right-decision" aria-busy={sending}>
      <h3>{item.ask}</h3>
      <p className="shell-v2-right-reason">{item.decides || item.lane || item.squadName || item.squad}</p>
      <GrantOverrideButton item={item} className="boring-decision-choice is-grant" />
      <div className="shell-v2-right-actions" role="group" aria-label={item.ask}>
        {lean && <button type="button" className="boring-decision-choice is-lean suggested" disabled={sending}
          onClick={() => void choose(leanStage(item), lean)}>{lean}</button>}
        {alts.map((alt, index) => (
          <button key={index} type="button" className={index === leanAlt ? "boring-decision-choice is-lean suggested" : "boring-decision-choice"}
            disabled={sending} onClick={() => void choose({ choice: `alt:${index}` }, alt)}>{alt}</button>
        ))}
        {explicitLean && classifyDecisionRow(item) === "yesno" && (
          <button type="button" className="boring-decision-choice is-not" disabled={sending}
            onClick={() => void choose({ choice: "not" }, "")}>{notChoiceLabel({ lean, alts })}</button>
        )}
        {!lean && alts.length === 0 && <a href="?view=decisions" onClick={decideClick(onDecide)}>Open Decision Desk</a>}
      </div>
      {proposalId && <ChatProposalApplyCard key={proposalId} teamId={item.squad} proposalId={proposalId}
        onDismiss={() => setProposalId(null)} />}
      {error && <p role="alert" className="shell-v2-right-error">{error}</p>}
    </li>
  );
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

/** True while a lane's own chat composer is on screen in the centre, so the drawer does not need to offer a second one. */
function useCentreComposer() {
  const [present, setPresent] = useState(false);
  useEffect(() => {
    let frame = 0;
    const check = () => { frame = 0; setPresent(!!document.querySelector(".shell-v2-center footer.composer textarea")); };
    const observer = new MutationObserver(() => { if (!frame) frame = requestAnimationFrame(check); });
    observer.observe(document.body, { childList: true, subtree: true });
    check();
    return () => { observer.disconnect(); if (frame) cancelAnimationFrame(frame); };
  }, []);
  return present;
}

/** No-recipient recovery: Start Overlord, and after a failed start the reason, a CLI hint and Retry. Pure so tests can drive it. */
export function StartOverlordRecovery({ error, busy, onStart }: { error?: string | null; busy?: boolean; onStart?: () => void }) {
  return <>
    {error && !busy && <p role="alert" className="shell-v2-right-chat-error" data-testid="shell-v2-start-overlord-error">
      Could not start the Overlord: {error}. Retry, or start it from a terminal with <code>vs spawn overlord</code> (it needs a hub working directory).
    </p>}
    {onStart && <button type="button" disabled={busy} onClick={onStart}>{busy ? "Starting…" : error ? "Retry" : "Start Overlord"}</button>}
  </>;
}

const readViews = () => derived().views;
export function ShellV2RightStack({ projectId, laneChat, onOpenLane, onSuccessor, onDecide, onStartOverlord, overlordBusy, overlordError }: {
  projectId: string | null;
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
  const [ready, setReady] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [chatClosed, setChatClosed] = useState(false);
  const [chatDecisions, setChatDecisions] = useState<{ agentId: string; offers: ChatDecisionState[] }>();
  const [decisionFocus, setDecisionFocus] = useState<{ agentId: string; id: string }>();
  const noteChatDecisions = useCallback((agentId: string, offers: ChatDecisionState[]) => {
    setChatDecisions({ agentId, offers });
  }, []);
  const [needsOpen, setNeedsOpen] = useState<boolean>();
  const needsId = useId();
  const stack = useRef<HTMLElement>(null);
  const [wide, setWide] = useState(false);
  const showPanels = wide || expanded;
  // Collapsed drawer outside a lane: the composer alone stays visible (a lane has its own composer).
  const centreComposer = useCentreComposer();
  const compact = !showPanels && !centreComposer;
  // Narrow screens stack the page above a lane's chat: bring its composer into view when the chat arrives (the owner can scroll away afterwards).
  useEffect(() => {
    if (!centreComposer || !window.matchMedia("(max-width: 1090px)").matches) return;
    const area = document.querySelector<HTMLElement>(".shell-v2-center footer.composer textarea");
    if (area && area.getBoundingClientRect().bottom > window.innerHeight) area.scrollIntoView({ block: "center" });
  }, [centreComposer]);
  const views = useSyncExternalStore(subscribeTree, readViews, readViews);
  const view = projectId === null ? undefined : views.find(v => v.team.id.toLowerCase() === projectId.toLowerCase());
  // Always a chat to talk in: project Overlord, else hub Overlord, else the best live lead, with the recipient named.
  const target = resolveRightChatTarget(views, projectId);
  const overlord = target.agent ?? undefined;
  const startView = view ?? views.find(v => v.team.id.toLowerCase() === "vibesquad") ?? views[0];
  const chatView = target.view;
  const isOverlord = target.kind === "project-overlord" || target.kind === "hub-overlord";
  const hubFallback = target.kind !== "project-overlord" && projectId !== null;
  const noteFallback = target.kind !== "project-overlord" && target.note !== null;
  const laneCount = chatView?.lanes.filter(lane => lane.members.length > 0).length ?? 0;
  const directingLanes = `directing ${laneCount} ${laneCount === 1 ? "lane" : "lanes"}`;
  const chatLabel = !overlord ? "Chat" : target.kind === "project-overlord" ? "Overlord chat" : `${target.label.split(" · ")[0]} chat`;
  const bugs = quickBugsPinForSquad(view);
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  const canDecide = role === "owner" && !readOnly;
  const chatOffers = chatDecisions?.agentId === overlord?.id ? chatDecisions?.offers ?? [] : [];
  // In the hub fallback the shown chat is not this project's: its open asks stay in that chat, not under "this project".
  const openChatOffers = hubFallback ? [] : chatOffers.filter(offer => !offer.answered);
  // Chat offers belong to the resolved chat project (the hub on Home), so mirror-suppress against it, not the null route.
  const chatProjectId = chatView?.team.id ?? projectId;
  // Only mirror-suppress when those chat offers are listed above; in a fallback chat they are not, so the logged entry must stay.
  const projectDecisions = rightStackDecisions(items, projectId);
  const decisions = hubFallback ? projectDecisions : withoutChatDecisionMirrors(projectDecisions, chatProjectId, chatOffers);
  const decisionCount = openChatOffers.length + decisions.length;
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
    <aside ref={stack} className="shell-v2-right-stack" data-compact={compact || undefined} aria-label="Cockpit right stack" data-testid="shell-v2-right-stack">
      <button className="shell-v2-right-toggle" type="button" aria-expanded={expanded} data-chat-label={chatLabel}
        onClick={() => setExpanded(value => !value)}>Decisions, Bugs and Overlord</button>
      {(showPanels || compact) && <div className="shell-v2-right-panels">
        {showPanels && canDecide && <section aria-label="Decisions">
          <header>
            <h2><button type="button" className="shell-v2-right-disclosure" aria-expanded={showNeeds}
              aria-controls={needsId} onClick={() => setNeedsOpen(!showNeeds)}>
              <span className="shell-v2-right-chevron" aria-hidden="true" />Decisions <span className="shell-v2-right-scope">{projectId ? "this project" : "all projects"}</span>{decisionCount > 0 && <span className="shell-v2-right-count" title={hubFallback ? "Logged decisions for this project. This project has no Overlord, so open asks in the hub chat shown here are not counted. The Decide screen counts all projects, plus agent alerts." : projectId ? "Open asks in this project's Overlord chat plus logged decisions for this project. The Decide screen counts all projects, plus agent alerts." : "Open asks in the hub Overlord's chat plus logged decisions from all projects. The Decide screen also counts agent alerts."}>{decisionCount}</span>}
            </button></h2>
            <a href="?view=decisions" onClick={decideClick(onDecide)}>All projects</a>
          </header>
          {refreshError && <p role="alert">Could not refresh decisions. <button type="button" onClick={() => void refreshDecisions()}>Retry</button></p>}
          <div id={needsId} className="shell-v2-right-disclosure-body" hidden={!showNeeds}>
            {decisionCount > 0 ? <>
              <ul aria-label="Open decisions">
                {openChatOffers.map(offer => <li key={offer.id} className="shell-v2-right-decision">
                  <button type="button" className="boring-decision-choice" data-testid="needs-you-chat-decision"
                    onClick={() => {
                      if (!overlord) return;
                      setChatClosed(false);
                      setDecisionFocus({ agentId: overlord.id, id: offer.id });
                    }}>{offer.summary}</button>
                </li>)}
                {decisions.slice(0, RIGHT_STACK_DECISION_LIMIT).map(item => <DecisionRow key={item.id} item={item} onDecide={onDecide} />)}
              </ul>
              {moreDecisions > 0 && <p><a href="?view=decisions" onClick={decideClick(onDecide)}>{moreDecisions} more</a></p>}
            </> : !refreshError && <p role="status">{ready ? "No open decisions." : "Loading decisions…"}</p>}
          </div>
        </section>}
        {showPanels && <BugsHitsPanel key={projectId} projectId={projectId} openBugs={bugs && view && (
          <button type="button" onClick={() => onOpenLane(view.team.id, "_bugs")}>Open Bugs</button>
        )} />}
        <section id="shell-v2-overlord-chat" className="shell-v2-right-chat-panel" aria-label={overlord ? chatLabel : "Chat"}>
          <header>
            <h2><img src={bustUrl("overlord")} alt="" width={20} height={20} />{isOverlord || !overlord ? "Overlord" : "Chat"}</h2>
            {target.kind === "hub-overlord" && hubFallback && <span className="shell-v2-right-chat-lanes" data-wrap title="This project has no running Overlord, so you are talking to the hub Overlord. Messages here go to the hub, not to this project.">hub chat · this project has no Overlord</span>}
            {overlord && !isOverlord && <span className="shell-v2-right-chat-lanes" data-wrap title="The hub Overlord isn't running, so this chat goes to the lead named in the To line.">{target.label}</span>}
            {isOverlord && !hubFallback && <span className="shell-v2-right-chat-lanes" title={directingLanes}>{directingLanes}</span>}
            {overlord && <button type="button" aria-expanded={!chatClosed} onClick={() => setChatClosed(value => !value)}>
              {chatClosed ? "Expand chat" : "Minimize chat"}
            </button>}
          </header>
          {overlord
            ? <>
              <p className="shell-v2-right-chat-to" data-testid="shell-v2-right-chat-to" data-target-id={overlord.id} data-explicit={noteFallback || undefined}>To: <strong>{target.label}</strong>{target.kind === "hub-overlord" ? (hubFallback ? " (this project has none)" : "") : target.note && ` — ${target.note}`}</p>
              <div className="shell-v2-right-chat" data-minimized={chatClosed || undefined}>
                <AgentDrawer key={overlord.id} agent={overlord} onClose={() => setChatClosed(true)}
                  chatOnly pinDecisions compactOverlordChat compactTarget={isOverlord ? undefined : target.label}
                  onSuccessor={onSuccessor ? (profileName, draft) => {
                    // A picked provider switches in place; without one, the Classic dialog asks which.
                    const lead = chatView?.members.find(m => m.agent.id === overlord.id);
                    if (profileName && chatView && lead) startOneChatSwap({ view: chatView, lead, profileName, draft });
                    else onSuccessor(overlord.id, profileName, draft);
                  } : undefined}
                  onChatDecisions={noteChatDecisions}
                  decisionFocus={decisionFocus?.agentId === overlord.id ? decisionFocus : undefined}
                  composerPrompts={canDecide && (
                    <div className="shell-v2-right-prompts" role="group" aria-label={isOverlord ? "Overlord prompts" : "Chat prompts"}>
                      {overlordPrompts.map(([label, prompt]) => <button type="button" key={label}
                        onClick={() => addOverlordPrompt(overlord.id, prompt)}>{label}</button>)}
                    </div>
                  )}
                />
              </div></>
            : <div role="status" className="shell-v2-right-chat-none" data-testid="shell-v2-right-chat-none">
              <p>To: <strong>nobody</strong> — hub Overlord isn't running and no lead is live, so there is no one to message.</p>
              <StartOverlordRecovery error={startView && overlordError?.squadId.toLowerCase() === startView.team.id.toLowerCase() ? overlordError.message : null} busy={overlordBusy} onStart={onStartOverlord && startView ? () => void onStartOverlord(startView) : undefined} />
            </div>}
        </section>
      </div>}
    </aside>
  );
}
