import { useEffect, useState, useSyncExternalStore } from "react";
import { AgentDrawer } from "./AgentDrawer";
import {
  buildAnswerBatch, classifyDecisionRow, dispatchAnswerBatch, hasDecisionOptions, isUnresolvedBareLean,
  leanStage, notChoiceLabel, refreshDecisions, resolveLeanAlt, useDecisionRefreshError, useOpenDecisions,
  type DecisionItem, type StagedChoice,
} from "./BoringDecisionDesk";
import { ChatProposalApplyCard } from "./ChatProposalApplyCard";
import { etClock, etDateTime } from "./etTime";
import { quickBugsPinForSquad } from "./pins";
import { applyProposalIn } from "./proposalChatLogic";
import { fetchBugsHits, subscribeBugsHits, type BugsHits } from "./shellV2BugsHits";
import { rightStackAnswerError, rightStackDecisions } from "./shellV2RightStackLogic";
import { skyZonesFor } from "./skyZonesLogic";
import { derived, subscribeTree } from "./ui";
import { useDeviceRole, useLocalReadOnly } from "./userName";
import "./shellV2RightStack.css";

const pendingAnswers = new Set<string>();

function DecisionRow({ item }: { item: DecisionItem }) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [proposalId, setProposalId] = useState<string | null>(null);
  const leanAlt = resolveLeanAlt(item);
  const hasChoices = hasDecisionOptions(item);
  const alts = hasChoices ? item.alts ?? [] : [];
  const lean = hasChoices && leanAlt < 0 && !isUnresolvedBareLean(item) ? item.lean?.trim() : undefined;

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
      <details>
        <summary>{item.ask}</summary>
        <p>{item.decides || item.lane || item.squadName || item.squad}</p>
      </details>
      <div className="shell-v2-right-actions" role="group" aria-label={item.ask}>
        {lean && <button type="button" className="boring-decision-choice is-lean suggested" disabled={sending}
          onClick={() => void choose(leanStage(item), lean)}>{lean}</button>}
        {alts.map((alt, index) => (
          <button key={index} type="button" className={index === leanAlt ? "boring-decision-choice is-lean suggested" : "boring-decision-choice"}
            disabled={sending} onClick={() => void choose({ choice: `alt:${index}` }, alt)}>{alt}</button>
        ))}
        {lean && classifyDecisionRow(item) === "yesno" && (
          <button type="button" className="boring-decision-choice is-not" disabled={sending}
            onClick={() => void choose({ choice: "not" }, "")}>{notChoiceLabel(item)}</button>
        )}
        {!lean && alts.length === 0 && <a href="?view=decisions">Open Decision Desk</a>}
      </div>
      {proposalId && <ChatProposalApplyCard key={proposalId} teamId={item.squad} proposalId={proposalId}
        onDismiss={() => setProposalId(null)} />}
      {error && <p role="alert" className="shell-v2-right-error">{error}</p>}
    </li>
  );
}

function BugsHitRows({ projectId }: { projectId: string }) {
  const [data, setData] = useState<BugsHits | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let controller: AbortController;
    function refresh() {
      controller?.abort();
      controller = new AbortController();
      const { signal } = controller;
      void fetchBugsHits(projectId, signal).then(result => {
        if (signal.aborted) return;
        setData(result);
        setFailed(false);
      }).catch(() => {
        if (!signal.aborted) setFailed(true);
      });
    }
    const unsubscribe = subscribeBugsHits(projectId, refresh);
    refresh();
    return () => {
      unsubscribe();
      controller.abort();
    };
  }, [projectId]);

  if (!data?.hits.length) {
    return <p>{failed ? "Could not load preview hits." : data ? "No preview hits available." : "Loading preview hits…"}</p>;
  }
  return <>
    <ul aria-label="Recent preview hits">
      {data.hits.map(hit => (
        <li className="shell-v2-right-hit" key={hit.id}>
          <div className="shell-v2-right-hit-title" title={hit.title}>{hit.title}</div>
          <div className="shell-v2-right-hit-meta">
            <time dateTime={hit.createdAt} title={etDateTime(hit.createdAt)}>{etClock(hit.createdAt)}</time>
            <span title={hit.buildTag}>{hit.buildTag}</span>
          </div>
        </li>
      ))}
    </ul>
    {data.more > 0 && <p>{data.more} more</p>}
    {failed && <p>Could not refresh preview hits.</p>}
  </>;
}

const readViews = () => derived().views;
const wideStack = "(min-width: 1600px)";
const readWideStack = () => window.matchMedia(wideStack).matches;
function subscribeWideStack(listener: () => void) {
  const media = window.matchMedia(wideStack);
  media.addEventListener("change", listener);
  return () => media.removeEventListener("change", listener);
}

export function ShellV2RightStack({ projectId, onOpenLane }: {
  projectId: string | null;
  onOpenLane: (projectId: string, laneId: string) => void;
}) {
  const items = useOpenDecisions();
  const refreshError = useDecisionRefreshError();
  const [ready, setReady] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [chatClosed, setChatClosed] = useState(false);
  const wide = useSyncExternalStore(subscribeWideStack, readWideStack, () => false);
  const showPanels = wide || expanded;
  const views = useSyncExternalStore(subscribeTree, readViews, readViews);
  const view = projectId === null ? undefined : views.find(v => v.team.id.toLowerCase() === projectId.toLowerCase());
  const overlord = skyZonesFor(view).overlord.member?.agent;
  const bugs = quickBugsPinForSquad(view);
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  const canDecide = role === "owner" && !readOnly;
  const decisions = rightStackDecisions(items, projectId);

  useEffect(() => {
    let active = true;
    void refreshDecisions().then(() => { if (active) setReady(true); });
    return () => { active = false; };
  }, []);

  return (
    <aside className="shell-v2-right-stack" aria-label="Cockpit right stack" data-testid="shell-v2-right-stack">
      <button className="shell-v2-right-toggle" type="button" aria-expanded={expanded}
        onClick={() => setExpanded(value => !value)}>Needs you, Bugs and Overlord</button>
      {showPanels && <div className="shell-v2-right-panels">
        {canDecide && <section aria-label="Needs you">
          <header>
            <h2>Needs you {decisions.length > 0 && <span className="shell-v2-right-count">{decisions.length}</span>}</h2>
            <a href="?view=decisions">All projects</a>
          </header>
          {refreshError && <p role="alert">Could not refresh decisions. <button type="button" onClick={() => void refreshDecisions()}>Retry</button></p>}
          {decisions.length > 0 ? <ul aria-label="Open decisions">
            {decisions.map(item => <DecisionRow key={item.id} item={item} />)}
          </ul> : !refreshError && <p role="status">{ready ? "No open decisions." : "Loading decisions…"}</p>}
        </section>}
        <section aria-label="Bugs hits">
          <header>
            <h2>Bugs hits</h2>
            {bugs && view && <button type="button" onClick={() => onOpenLane(view.team.id, "_bugs")}>Open Bugs</button>}
          </header>
          {projectId ? <BugsHitRows key={projectId} projectId={projectId} /> : <p>No preview hits available.</p>}
        </section>
        <section aria-label="Overlord chat">
          <header>
            <h2>Overlord</h2>
            {overlord && <button type="button" aria-expanded={!chatClosed} onClick={() => setChatClosed(value => !value)}>
              {chatClosed ? "Open chat" : "Hide chat"}
            </button>}
          </header>
          {overlord
            ? !chatClosed && <div className="shell-v2-right-chat">
              <AgentDrawer key={overlord.id} agent={overlord} onClose={() => setChatClosed(true)} chatOnly pinDecisions />
            </div>
            : <p>{projectId ? "No Overlord is running for this project." : "Choose a project to chat with its Overlord."}</p>}
        </section>
      </div>}
    </aside>
  );
}
