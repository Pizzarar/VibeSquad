import { ConferenceLaunchCard, ConferenceLaunchContext } from "./ConferenceLaunchCard";
import { parseConferenceLaunch } from "./conferenceLaunch";
import { Component, createContext, Fragment, useContext, type ReactNode, useCallback, useSyncExternalStore, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PaseoAgentTimelineEvent, TimelineInputProvenance } from "./agentTypes";
import { inputSender } from "../server/input-provenance.mjs";
import { messageCtxItems, openContextMenu, selectionWithin, type CtxItem } from "./CommandPalette";
import { fileActionItems, usePaneGuard } from "./ChatFileActions";
import { bareScratchPattern, downloadScratchFile, loadScratchRoot, scratchDeliveryPath, scratchRootSnapshot, subscribeScratchRoot } from "./scratchDownload";
import { actionAttrs, parseHrefLiteral, parseLiteral, parseTokenLiteral } from "./literalPath";
import { getPaseoState, retrySend, subscribePaseo } from "./paseo";
import { DEMO } from "./demoFlag";
import { isRunnerId, runnerFetchAgent, runnerFetchTimeline, runnerHandle, RunnerRejectedError } from "./runnerBridge";
import { createRefreshScheduler } from "./timelineRefresh";
import { UtilityIcon } from "./utilityIcons";

/** The agent's timeline handle: refetch over the VS runner routes, live updates from the runner event stream. */
type AgentHandle = { timeline: { refetch(opts?: any): Promise<any>; subscribe(cb: (ev: any) => void): any } };
const agentRef = (id: string): AgentHandle => runnerHandle(id) as AgentHandle;
import { dismissPending, dropMatched, getPending, noteAgentSeq, pendingFor, reconcile, subscribePending } from "./pendingSend";
import { truncateAfter } from "./sessionLifecycle";
import { demoTimeline } from "./demo";
import { sentImagesFor } from "./imageDrafts";
import { getAgentCwd, parseSentAttachments, repoPathFor } from "./attachments";
import { openCommit } from "./changesNav";
import { parseCommitToken } from "./commitLinks";
import { parseContextRef } from "./contextRefs";
import { createPortal } from "react-dom";
import { RefLink } from "./RefPopover";
import { MockChatContext, splitBareRefs, toolRunSummary, unfoldMixedWork } from "./mockChat";
import { openDecideAt } from "./decideLink";
import { openRightDockTab } from "./RightDock";
import { perfEndPainted, perfSendEvent } from "./perf";
import { TIMELINE_FILTERS, MAX_TIMELINE_ENTRIES, adjacentPrompt, boundGapWindow, calcMissedSeqs, entryIndexForSeq, filterEntries, coalesceReplies, hasMoreOf, joinPages, markTurnBoundary, matchesFilter, mergeTailPage, localPrompts, localSearch, mergeLiveItem, maxEntrySeq, sameGapAnchor, syncNeeded, latestReasoningIndex, reasoningText, sortedHits, stepIndex, trimOldestEntries, type SearchLocation, type TimelineFilter, type TimelineGap, type TimelinePrompt } from "./timelineFilter";
import { BARE_NAME_RE, bareNameOf, BARE_PATH_RE, bareNamesVersion, isAbsInlinePath, isLocalHref, localLinkTarget, literalClickTarget, lookupBareName, parseFileToken, parseInlineCodePath, subscribeBareNames } from "./fileLinks";
import { toolStartsExpanded, usePref } from "./prefs";
import { TOOL_OUTPUT_FOLD_LINES, diffStats, foldLines, formatDuration, formatElapsed, openToolEntries, summarizeTools, toolDurationMs, toolKind, toolStartMs, toolTarget } from "./toolRows";
import { useSecondTick } from "./useSecondTick";
import { groupToolRuns, isFailedTool, isRunExpanded, isSubAgentTool, toggleRunExpanded, toolRunToggleKey, type ToolRunGroup } from "./toolRuns";
import { getPanes, openAgent } from "./panes";
import { recoveredBlips } from "./transientBlip";
import { SubagentList } from "./SubagentList";
import { Spinner, Stamp, TimelineSkeleton, useDelayedBusy } from "./QuickWinsUi";
import { MermaidView } from "./MermaidView";
import { noteTimelineOffers, useLooksDoneId } from "./PinGrid";
import { isDecisionDismissed, refreshDismissedCards, dismissedVersion, subscribeDismissed } from "./pinActions";
import { CouncilGuestCard } from "./CouncilGuestCard";
import { placeGuests, type CouncilAsk } from "./councilAsk";
import { useOneChatReceipts, type OneChatReceipt } from "./oneChatReceipts";
import { clipChatFyiToTimelineWindow, resolveChatFyiScope, useOneChatFyi, type ChatFyiItem } from "./oneChatFyi";
import { decodeChatTransfer, findContextEntry, messageSourceRef } from "./contextChipLogic";
import { useContextAnswer } from "./chatContext";
import { SourceChatChip } from "./ContextChip";
import { openApplyToPromise } from "./ApplyToPromiseSheet";
import { formatObjectRef } from "./objectRef";
import { useDeviceRole, useLocalReadOnly } from "./userName";
import { SpinOffCard, SendToCard, findPinForAgent, showPinToast, useSendTo } from "./PinIdeas";
import { LooksDoneCard } from "./PinDone";
import { ChatDecisionContext, DecisionCard } from "./DecisionCard";
import { ChatProposalApplyCard, focusApplyControl, useProposalOwners } from "./ChatProposalApplyCard";
import { refreshDecisions, useDecisionKnown, useOpenDecisions, type DecisionItem } from "./BoringDecisionDesk";
import { ChatReviewWaiverCard, ChatReviewWaiverReadOnly, extractWaiverCardIds, indexOpenWaiverDecisions, type RetainedWaiverOutcome } from "./ChatReviewWaiverCard";
import { ProposalName } from "./ProposalName";
import { decisionApplyProposal, negatedApplyIds, negatedProseApplyIds, parsePromiseFence, proposalIdsIn, type PromiseRef } from "./proposalChatLogic";
import { chatAskDismissKey, decisionCardId, parseDecision, scopedChatAskId } from "./decisionLogic";
import { cardId, hasLooksDone, isHubPin, parseSendTo, parseSpinOff, sendToCardId, sendToLegacyId, spinOffCardId } from "./pins";
import { etClock, etDateTime } from "./etTime";
import { extractEntryOneChatAck, formatRevisionLabel, isCommitmentReadyToTry, ONE_CHAT_KIND_LABEL, ONE_CHAT_STATE_LABEL, parseOneChatAckFence, resolveSupersededBy, type OneChatAck, type OneChatCommitment } from "./oneChatAck";
import { hydrateOneChatAck, useLiveCommitments } from "./oneChatLiveAdapter";
import { computeBackstageRuns, formatBackstageSummary, hasOwnerReadableMessage, isOwnerCalloutEntry, type BackstageRun } from "./oneChatBackstage";
import {
  cleanupLegacyPredMarker,
  extractTimelinePageEntries,
  handoffMountKey,
  isAuthoritativeLoadMoreResponse,
  isAuthoritativeTailResponse,
  isConversationBoundary,
  isSameLeadLane,
  joinHandoffSegments,
  leadPredecessorLinkOf,
  MAX_CHAIN_LENGTH,
  MAX_INITIAL_EMPTY_HOPS,
  sameTimelineCursor,
  segmentHasRealConversation,
  shouldFetchPredecessor,
  shouldShowPredecessorSegments,
  timelinePageError,
  type HandoffAgentLike,
} from "./oneChatHandoff";
import { readChatSpot, restoreChatSpot, type ChatScrollSpot } from "./mockChat";
import { usePhoneBackLayer } from "./phoneBack";
import { cleanTitle } from "./ui";
import { SuiteProgressList } from "./SuiteProgress";
import { selectProjectSuiteProgress, useSuiteProgress } from "./suiteProgressStore";
import "./oneChat.css";

const LiveCommitmentsContext = createContext<readonly OneChatCommitment[]>([]);

export class TimelineErrorBoundary extends Component<
  { children: ReactNode; fallbackLabel?: string },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      return (
        <div className="tl tl-error" data-testid="tl-error-boundary">
          <b>Render error{this.props.fallbackLabel ? ` (${this.props.fallbackLabel})` : ""}:</b>{" "}
          {this.state.error.message}
          <button
            type="button"
            className="btn ghost tl-retry-btn"
            onClick={() => this.setState({ error: null })}
          >
            Retry
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}

export type Entry = { item: any; sourceAgentId?: string; timestamp?: string; seqStart?: number; turnOwner?: string; turnEnd?: boolean; ownerBoundary?: boolean; oneChatAck?: unknown; commitments?: unknown };

export function OneChatAckCard({ ack, onOpenTry }: { ack: OneChatAck; onOpenTry?: () => void }) {
  const liveCommitments = useContext(LiveCommitmentsContext);
  const displayAck = useMemo(() => hydrateOneChatAck(ack, liveCommitments), [ack, liveCommitments]);
  return (
    <section className="one-chat-ack" data-testid="one-chat-ack" aria-label="Mixed-intent acknowledgment">
      <div className="one-chat-ack-head">
        <span className="one-chat-ack-label">Split &amp; tracked</span>
        {displayAck.summary && <span className="one-chat-ack-summary">{displayAck.summary}</span>}
      </div>
      <ul className="one-chat-ack-list">
        {displayAck.commitments.map((c, idx) => {
          const readyToTry = isCommitmentReadyToTry(c);
          // Intentional staleness guard: a `ready_to_try` row with buildRevision=0 or behind `revision`
          // must not offer "Open in Try" and renders as Building until the current revision's build lands.
          const staleBuild = c.state === "ready_to_try" && !readyToTry;
          const displayState = staleBuild ? "building" : c.state;
          const stateTitle = staleBuild
            ? (c.buildRevision === "0"
              ? "Waiting for initial build"
              : `Rebuilding for ${c.revision !== undefined ? formatRevisionLabel(c.revision) : "latest revision"}`)
            : undefined;
          const superseded = displayState === "superseded";
          const replacedBy = resolveSupersededBy(displayAck, c.supersededBy, liveCommitments);
          return (
          <li
            key={c.id ?? `${c.kind}-${idx}-${c.title}`}
            className={superseded ? "one-chat-ack-row one-chat-ack-row-superseded" : "one-chat-ack-row"}
            data-testid="one-chat-ack-row"
            data-kind={c.kind}
            data-state={displayState}
            data-commitment-id={c.id}
            data-superseded-by={c.supersededBy}
          >
            <div className="one-chat-ack-left">
              <span className={`one-chat-ack-kind one-chat-kind-${c.kind}`}>
                {ONE_CHAT_KIND_LABEL[c.kind]}
              </span>
              <div className="one-chat-ack-body">
                <div className="one-chat-ack-title-line">
                  <span className="one-chat-ack-title">{c.title}</span>
                  {c.revision !== undefined && <span className="one-chat-ack-rev">{formatRevisionLabel(c.revision)}</span>}
                </div>
                {c.waitReason && (
                  <span className="one-chat-ack-wait" data-testid="one-chat-ack-wait">
                    {c.waitReason}
                  </span>
                )}
                {replacedBy && (
                  <span
                    className="one-chat-ack-superseded-by"
                    data-testid="one-chat-ack-superseded-by"
                    data-superseded-by={replacedBy.id}
                  >
                    Replaced by{" "}
                    {replacedBy.foundInAck ? (
                      <button
                        type="button"
                        className="one-chat-ack-superseded-link"
                        data-testid="one-chat-ack-superseded-link"
                        onClick={(ev) => {
                          ev.stopPropagation();
                          const card = ev.currentTarget.closest('[data-testid="one-chat-ack"]');
                          const rows = card?.querySelectorAll<HTMLElement>("[data-commitment-id]");
                          const target = rows ? Array.from(rows).find((el) => el.dataset.commitmentId === replacedBy.id) : undefined;
                          target?.scrollIntoView({ behavior: "smooth", block: "nearest" });
                        }}
                      >
                        {replacedBy.label}
                      </button>
                    ) : (
                      <span className="one-chat-ack-superseded-id">{replacedBy.label}</span>
                    )}
                  </span>
                )}
              </div>
            </div>
            <div className="one-chat-ack-meta">
              <span className={`one-chat-ack-state one-chat-state-${displayState}`} title={stateTitle}>
                {ONE_CHAT_STATE_LABEL[displayState]}
              </span>
              {c.state === "ready_to_try" && onOpenTry && readyToTry && (
                <button
                  type="button"
                  className="one-chat-ack-try"
                  data-testid="one-chat-ack-try"
                  onClick={(ev) => {
                    ev.stopPropagation();
                    onOpenTry();
                  }}
                >
                  Open in Try
                </button>
              )}
            </div>
          </li>
          );
        })}
      </ul>
    </section>
  );
}

const MD_IMAGE = /!\[([^\]]*)\]\(((?:file:\/\/|[A-Za-z]:[\\/])[^)\s]+)\)/g;
const FILE_LINK_RE = /(?<![`"'\w@.\/\x5c:#~-])([a-zA-Z0-9_.\-\/\x5c]+\.[a-zA-Z]{1,6})(?::(\d+)(?:-\d+)?|#L(\d+)(?:-L?\d+)?)(?![a-zA-Z0-9_])/g;

export function localImageSrc(u: string, agentId?: string): string {
  const base = `/__vibesquad/local-image?path=${encodeURIComponent(u)}`;
  return agentId ? `${base}&agentId=${encodeURIComponent(agentId)}` : base;
}

// ─── Pure helpers (exported for tests) ────────────────────────────────────────

export function formatToolError(err: any): string {
  if (err == null) return "";
  if (typeof err === "string") return err;
  if (typeof err.content === "string") return err.content;
  if (Array.isArray(err.content)) {
    return err.content
      .map((c: any) => (typeof c === "string" ? c : c?.text ?? JSON.stringify(c)))
      .join("\n");
  }
  if (typeof err.message === "string") return err.message;
  if (typeof err.text === "string") return err.text;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

export { isFailedTool, isSubAgentTool };

/**
 * Strip a provider-switch boot preamble off a user message so the timeline shows only the user's actual words.
 * The server embeds "Pending message from the user to answer now:\n"; the seamless-switch flow embeds
 * "User message to answer now:\n". Either way, only the text after the last such marker is the real message.
 */
export function stripBootPreamble(text: string): string {
  if (typeof text !== "string") return text;
  const rulesPrefix = "Shared rules updated since you started; current rules:\n";
  const rulesSep = "\n\nEnd of updated shared rules.\n\n";
  if (text.startsWith(rulesPrefix)) {
    const end = text.indexOf(rulesSep, rulesPrefix.length);
    if (end >= 0) {
      const rest = text.slice(end + rulesSep.length);
      if (rest.length > 0) text = rest;
    }
  }
  const userMarker = "User message to answer now:\n";
  const pendingMarker = "Pending message from the user to answer now:\n";
  if (text.includes(userMarker)) {
    return text.slice(text.lastIndexOf(userMarker) + userMarker.length);
  }
  if (text.includes(pendingMarker)) {
    return text.slice(text.lastIndexOf(pendingMarker) + pendingMarker.length);
  }
  return text;
}

export function isCompaction(it: any): boolean {
  return it.type === "compaction" || it.type === "compacted" || it.type === "context_compaction";
}

export function isReasoning(it: any): boolean {
  return it.type === "reasoning";
}

export function extractFileLinks(text: string): Array<{ filePath: string; line: number | null }> {
  const results: Array<{ filePath: string; line: number | null }> = [];
  const re = new RegExp(FILE_LINK_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const filePath = m[1];
    const lineStr = m[2] ?? m[3];
    const t = parseFileToken(m[0]);
    if (t) results.push({ filePath: t.path, line: t.line });
  }
  return results;
}

export function findPinnedTodo(entries: Entry[]): Entry | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.item?.type === "todo" && Array.isArray(e.item.items) && e.item.items.length > 0) return e;
  }
  return null;
}

export function shouldShowLoadOlder(entries: Entry[], hasMore?: boolean): boolean {
  return hasMore === true;
}

// ─── Markdown tokenizer ───────────────────────────────────────────────────────

type Token =
  | { type: "heading"; level: 1 | 2 | 3; text: string }
  | { type: "code_block"; lang: string; code: string }
  | { type: "table"; header: string[]; rows: string[][] }
  | { type: "bullet_list"; items: string[] }
  | { type: "ordered_list"; items: string[] }
  | { type: "paragraph"; text: string }
  | { type: "blockquote"; text: string }
  | { type: "blank" };

/** `doc` mode is for whole files (Files dock): CRLF/BOM tolerant, and `>` blockquotes. Chat keeps its old behaviour. */
export function tokenizeMarkdown(text: string, doc = false): Token[] {
  const tokens: Token[] = [];
  const lines = doc ? text.replace(/^﻿/, "").split(/\r?\n/) : text.split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    // Fenced code block
    const fenceMatch = line.match(/^```([^`]*?)\s*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] ?? "";
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].match(/^```\s*$/)) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // consume closing ```
      tokens.push({ type: "code_block", lang, code: codeLines.join("\n") });
      continue;
    }
    // Heading
    const hMatch = line.match(/^(#{1,3})\s+(.+)$/);
    if (hMatch) {
      tokens.push({ type: "heading", level: hMatch[1].length as 1 | 2 | 3, text: hMatch[2] });
      i++;
      continue;
    }
    if (doc && /^\s*>/.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        quoted.push(lines[i].replace(/^\s*>\s?/, ""));
        i++;
      }
      tokens.push({ type: "blockquote", text: quoted.join(" ").trim() });
      continue;
    }
    // Table (line contains |)
    if (line.includes("|") && line.trim().startsWith("|")) {
      const tableLines: string[] = [line];
      i++;
      while (i < lines.length && lines[i].includes("|") && lines[i].trim().startsWith("|")) {
        tableLines.push(lines[i]);
        i++;
      }
      const parseRow = (l: string) =>
        l.split("|").slice(1, -1).map((c) => c.trim());
      const header = parseRow(tableLines[0]);
      // skip separator row (---)
      const dataStart = tableLines[1]?.match(/^\|[\s\-|]+\|$/) ? 2 : 1;
      const rows = tableLines.slice(dataStart).map(parseRow);
      tokens.push({ type: "table", header, rows });
      continue;
    }
    // Bullet list
    if (line.match(/^(\s*[-*]\s)/)) {
      const items: string[] = [];
      while (i < lines.length && lines[i].match(/^(\s*[-*]\s)/)) {
        items.push(lines[i].replace(/^\s*[-*]\s/, ""));
        i++;
      }
      tokens.push({ type: "bullet_list", items });
      continue;
    }
    // Ordered list
    if (line.match(/^\d+\.\s/)) {
      const items: string[] = [];
      while (i < lines.length && lines[i].match(/^\d+\.\s/)) {
        items.push(lines[i].replace(/^\d+\.\s/, ""));
        i++;
      }
      tokens.push({ type: "ordered_list", items });
      continue;
    }
    // Blank line
    if (line.trim() === "") {
      tokens.push({ type: "blank" });
      i++;
      continue;
    }
    // Paragraph
    tokens.push({ type: "paragraph", text: line });
    i++;
  }
  return tokens;
}

// ─── Inline renderers ─────────────────────────────────────────────────────────

function openFileTarget(t: { path: string; line: number | null; isDir: boolean }) {
  openRightDockTab("Files", { filePath: t.isDir ? `${t.path}/` : t.path, line: t.line ?? undefined });
}

/** Prose between tokens. In the final-mock Overlord chat a bare `msg:-N` / `idea-N` mention is a link too; elsewhere it stays text. */
function ProseText({ text, agentId, entries, citing, hasMore }: { text: string; agentId?: string; entries?: Entry[]; citing?: Entry; hasMore?: boolean }) {
  const mock = useContext(MockChatContext);
  if (!mock || !citing) return <span>{text}</span>;
  return <>{splitBareRefs(text).map((part, i) => part.ref
    ? <RefLink key={i} token={part.text} agentId={agentId} entries={entries} citing={citing} hasMore={hasMore} />
    : <span key={i}>{part.text}</span>)}</>;
}

function ScratchDownloadButton({ path }: { path: string }) {
  const active = useRef<AbortController | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => () => active.current?.abort(), []);

  const download = async () => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true);
    try {
      await downloadScratchFile(path, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) showPinToast(error instanceof Error && !(error instanceof TypeError) ? error.message : "Download interrupted");
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  return <button type="button" className="tl-scratch-download" aria-label={`Download ${path.slice(path.lastIndexOf("/") + 1)}`} disabled={busy} onClick={download}>Download</button>;
}

function renderInline(text: string, agentId?: string, entries?: Entry[], citing?: Entry, hasMore?: boolean, scratchRoot: string | null = null): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  // Process: bold, inline code, links, file:line, images, plain text
  const patterns = [
    // Local image
    { re: /!\[([^\]]*)\]\(((?:file:\/\/|[A-Za-z]:[\\/])[^)\s]+)\)/g, key: "img" },
    // Bold
    { re: /\*\*([^*]+)\*\*/g, key: "bold" },
    // Inline code
    { re: /`([^`]+)`/g, key: "code" },
    // Link
    { re: /\[([^\]]+)\]\(([^)]+)\)/g, key: "link" },
    // File:line (colon notation)
    { re: /(?<![`"'\w@.\/\x5c:#~-])([a-zA-Z0-9_.\-\/\x5c]+\.[a-zA-Z]{1,6}):(\d+)(?:-\d+)?(?![a-zA-Z0-9_])/g, key: "filelink" },
    // File:line (#L notation)
    { re: /(?<![`"'\w@.\/\x5c:#~-])([a-zA-Z0-9_.\-\/\x5c]+\.[a-zA-Z]{1,6})#L(\d+)(?:-L?\d+)?(?![a-zA-Z0-9_])/g, key: "filelink2" },
    // Bare repo path (dir/file.ext, dir/); validated by parseFileToken
    { re: BARE_PATH_RE, key: "barepath" },
    // Bare filename (no folder): linked only when the repo has exactly one such file
    { re: BARE_NAME_RE, key: "barename" },
  ];

  const alternatives = patterns.map((p) => `(${p.re.source})`);
  const scratchPattern = bareScratchPattern(scratchRoot);
  if (scratchPattern) alternatives.push(`(?<scratch>${scratchPattern.source})`);
  const combined = new RegExp(alternatives.join("|"), "g");

  let last = 0;
  let keyIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = combined.exec(text)) !== null) {
    if (m.index > last) {
      nodes.push(<ProseText key={keyIdx++} text={text.slice(last, m.index)} agentId={agentId} entries={entries} citing={citing} hasMore={hasMore} />);
    }
    // determine which group matched
    if (m[1] !== undefined) {
      // local image
      const src = localImageSrc(m[3], agentId);
      nodes.push(
        <img key={keyIdx++} src={src} alt={m[2] || "image"} className="tl-thumb" />,
      );
    } else if (m[4] !== undefined) {
      // bold
      nodes.push(<strong key={keyIdx++}>{m[5]}</strong>);
    } else if (m[6] !== undefined) {
      // inline code
      const icwd = agentId ? getAgentCwd(agentId) : undefined;
      let tgt = parseInlineCodePath(m[7], icwd);
      let bareHit: string | null | undefined;
      const bareName = bareNameOf(m[7]); // classified AND spelled from the original token, never the normalised path
      if (tgt && !tgt.isDir && agentId && bareName && tgt.path === bareName) {
        const hit = lookupBareName(agentId, icwd, bareName);
        bareHit = hit;
        tgt = hit ? { ...tgt, path: hit } : null;
      }
      let ilit: ReturnType<typeof parseLiteral> = null;
      if (tgt && !tgt.isDir) {
        if (bareHit) { ilit = parseLiteral(bareHit, icwd); tgt = ilit ? { path: ilit.rel, line: tgt.line, isDir: false } : null; }
        else {
          const r = literalClickTarget(tgt, m[7], icwd); ilit = r.lit;
          // An absolute token that parseInlineCodePath validated into a sibling-worktree route keeps a click-only link (no actions).
          tgt = r.tgt ?? (isAbsInlinePath(m[7]) && tgt.path.startsWith("worktrees/") ? tgt : null); // else the click opens the very path the actions read
        }
      } else if (tgt) tgt = literalClickTarget(tgt, m[7], icwd).tgt;
      const sha = tgt ? null : parseCommitToken(m[7]);
      const commitCwd = sha && agentId ? getAgentCwd(agentId) : undefined;
      const ref = !tgt && !sha && citing ? parseContextRef(m[7]) : null;
      nodes.push(
        tgt ? (
          <code key={keyIdx++} className="tl-icode tl-file-link" role="button" tabIndex={0}
            data-testid="tl-file-link" {...actionAttrs(ilit, icwd)} onClick={() => openFileTarget(tgt)}
            onKeyDown={(e) => { if (e.key === "Enter") openFileTarget(tgt); }}>{m[7]}</code>
        ) : sha && commitCwd ? (
          <code key={keyIdx++} className="tl-icode tl-file-link" role="button" tabIndex={0}
            data-testid="tl-commit-link" title="Open this commit in Changes" onClick={() => openCommit(commitCwd, sha)}
            onKeyDown={(e) => { if (e.key === "Enter") openCommit(commitCwd, sha); }}>{m[7]}</code>
        ) : ref ? (
          <RefLink key={keyIdx++} token={m[7]} agentId={agentId} entries={entries} citing={citing} hasMore={hasMore} />
        ) : (
          <code key={keyIdx++} className="tl-icode">{m[7]}</code>
        ),
      );
      const scratch = scratchDeliveryPath(m[7], scratchRoot);
      if (scratch) nodes.push(<ScratchDownloadButton key={keyIdx++} path={scratch} />);
    } else if (m[8] !== undefined) {
      const scratch = scratchDeliveryPath(m[10], scratchRoot);
      // link; a file:// or drive-path href can't open from an http origin, so route it to the Files dock
      if (scratch && !isLocalHref(m[10])) {
        nodes.push(<span key={keyIdx++}>{m[9]}</span>, <ScratchDownloadButton key={keyIdx++} path={scratch} />);
      } else if (isLocalHref(m[10])) {
        const hcwd = agentId ? getAgentCwd(agentId) : undefined;
        const hlit = parseHrefLiteral(m[10], hcwd);
        const lt = hlit ? { path: hlit.rel, line: null, isDir: false as const } : localLinkTarget(m[10], hcwd);
        const open = () => (lt.path !== null ? openFileTarget(lt) : showPinToast(`Can't open ${lt.name}: outside the workspace`));
        nodes.push(scratch && lt.path === null
          ? <span key={keyIdx++}>{m[9]}</span>
          : <button key={keyIdx++} className="tl-file-link" data-testid="tl-file-link" title={m[10]} {...actionAttrs(hlit, hcwd)}
              onClick={open}>{m[9]}</button>);
        if (scratch) nodes.push(<ScratchDownloadButton key={keyIdx++} path={scratch} />);
      } else {
        nodes.push(<a key={keyIdx++} href={m[10]} target="_blank" rel="noopener noreferrer">{m[9]}</a>);
      }
    } else if (m.groups?.scratch) {
      const raw = m.groups.scratch;
      const scratch = scratchDeliveryPath(raw.replace(/[.,;:!?]+$/, ""), scratchRoot);
      nodes.push(<span key={keyIdx++}>{raw}</span>);
      if (scratch) nodes.push(<ScratchDownloadButton key={keyIdx++} path={scratch} />);
    } else if (m[11] !== undefined || m[14] !== undefined) {
      // path:line / path#L12 (incl. :200-213); gated by parseFileToken like every other chat path
      const raw = (m[11] ?? m[14]) as string;
      const tgt0 = parseFileToken(raw);
      const pcwd = agentId ? getAgentCwd(agentId) : undefined;
      const { tgt, lit: plit } = literalClickTarget(tgt0, raw, pcwd); // line is metadata; the path is the literal
      nodes.push(
        tgt ? (
          <button key={keyIdx++} className="tl-file-link" data-testid="tl-file-link" {...actionAttrs(plit, pcwd)}
            onClick={() => openFileTarget(tgt)}>{raw}</button>
        ) : (
          <span key={keyIdx++}>{raw}</span>
        ),
      );
    } else if (m[19] !== undefined) {
      const bcwd = agentId ? getAgentCwd(agentId) : undefined;
      const hit = lookupBareName(agentId, bcwd, m[19]);
      const blit = hit ? parseLiteral(hit, bcwd) : null; // no validated literal (e.g. POSIX backslash in a parent) = no link
      nodes.push(
        blit ? (
          <button key={keyIdx++} className="tl-file-link" data-testid="tl-file-link" {...actionAttrs(blit, bcwd)}
            onClick={() => openFileTarget({ path: blit.rel, line: null, isDir: false })}>{m[19]}</button>
        ) : (
          <span key={keyIdx++}>{m[19]}</span>
        ),
      );
    } else if (m[17] !== undefined) {
      // bare repo path
      const tgt0 = parseFileToken(m[17]);
      const qcwd = agentId ? getAgentCwd(agentId) : undefined;
      const { tgt, lit: qlit } = literalClickTarget(tgt0, m[17], qcwd);
      nodes.push(
        tgt ? (
          <button key={keyIdx++} className="tl-file-link" data-testid="tl-file-link" {...actionAttrs(qlit, qcwd)}
            onClick={() => openFileTarget(tgt)}>{m[17]}</button>
        ) : (
          <span key={keyIdx++}>{m[17]}</span>
        ),
      );
    }
    last = m.index + m[0].length;
  }
  if (last < text.length) {
    nodes.push(<ProseText key={keyIdx++} text={text.slice(last)} agentId={agentId} entries={entries} citing={citing} hasMore={hasMore} />);
  }
  return nodes;
}

// ─── CodeBlock component ──────────────────────────────────────────────────────

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard.writeText(code).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="tl-code-block">
      <button
        data-testid="code-copy-btn"
        className="tl-code-copy"
        onClick={copy}
      >
        {copied ? "✓ Copied" : "Copy"}
      </button>
      {lang && <div className="tl-code-lang">{lang}</div>}
      <pre><code>{code}</code></pre>
    </div>
  );
}

// ─── Markdown renderer ────────────────────────────────────────────────────────

type ProposalSlot = { entry?: Entry; index: number; fence: boolean };

const ProposalTimelineContext = createContext<{
  slots: ReadonlyMap<string, ProposalSlot>;
  openChips: ReadonlyMap<string, string>;
  setChip: (message: string, id?: string) => void;
} | null>(null);

function proposalSlots(tokens: Token[], agentId: string, entry?: Entry, projectScope?: string) {
  const slots: [string, ProposalSlot][] = [];
  tokens.forEach((tok, index) => {
    if (tok.type !== "code_block") return;
    const lang = tok.lang.trim().toLowerCase();
    if (lang === "vs:promise") {
      const ref = parsePromiseFence(tok.code);
      if (ref) slots.push([ref.proposalId, { entry, index, fence: true }]);
    } else if (lang === "vs:decision") {
      const decision = parseDecision(tok.code);
      const id = decision && decision.kind !== "answer" ? decisionApplyProposal(decision) : null;
      const sourceRef = messageSourceRef(agentId, entry);
      if (decision && id && !isDecisionDismissed(scopedChatAskId(decisionCardId(agentId, decision, sourceRef), projectScope), [], { sourceRef })) {
        slots.push([id, { entry, index, fence: false }]);
      }
    }
  });
  return slots;
}

function indexProposalSlots(slots: [string, ProposalSlot][]) {
  const owners = new Map<string, ProposalSlot>();
  for (const [id, slot] of slots) {
    const owner = owners.get(id);
    if (!owner || (slot.fence && !owner.fence)) owners.set(id, slot);
  }
  return owners;
}

/** Final-mock Overlord chat: a proposal is approved on Decide, so the transcript only links there. */
function ProposalDecideLink({ teamId, laneId, id }: { teamId: string; laneId?: string; id: string }) {
  return <button type="button" className="btn ghost small tl-proposal-chip" data-testid="tl-proposal-decide"
    onClick={() => openDecideAt(laneId ? `proposal:${teamId.toLowerCase()}:${laneId}:${id}` : undefined)}>Open <ProposalName teamId={teamId} id={id} /> in Decide ↗</button>;
}

function ProposalFence({ teamId, proposal }: { teamId: string; proposal: PromiseRef }) {
  const mock = useContext(MockChatContext);
  const host = useRef<HTMLDivElement>(null);
  const [dismissed, setDismissed] = useState(false);
  useEffect(() => {
    if (!dismissed) return;
    const node = host.current;
    const reopen = () => setDismissed(false);
    node?.addEventListener("vs:reopen-apply", reopen);
    return () => node?.removeEventListener("vs:reopen-apply", reopen);
  }, [dismissed]);
  if (mock) return <ProposalDecideLink teamId={teamId} laneId={proposal.laneId} id={proposal.proposalId} />;
  return <div ref={host} className="tl-promise-block" data-testid="tl-promise-block" data-proposal-id={proposal.proposalId} data-reopen-apply={dismissed || undefined}>
    {!dismissed && <ChatProposalApplyCard teamId={teamId} laneId={proposal.laneId} proposalId={proposal.proposalId} onDismiss={() => setDismissed(true)} />}
  </div>;
}

function ProposalChips({ teamId, message, ids, slots }: { teamId: string; message?: string; ids: string[]; slots: ReadonlyMap<string, ProposalSlot> }) {
  const mock = useContext(MockChatContext);
  const timeline = useContext(ProposalTimelineContext);
  const [localOpen, setLocalOpen] = useState<string>();
  const open = timeline && message ? ids.find(id => timeline.openChips.get(id) === message && !slots.has(id)) : localOpen;
  const owners = useProposalOwners();
  const pendingFocus = useRef<(() => void) | null>(null);
  useEffect(() => () => pendingFocus.current?.(), []);
  const setOpen = (id?: string) => {
    if (timeline && message) timeline.setChip(message, id);
    else setLocalOpen(id);
  };
  if (mock) return <div className="tl-proposal-chips"><div className="tl-proposal-chip-row">{ids.map(id => <ProposalDecideLink key={id} teamId={teamId} id={id} />)}</div></div>;
  return (
    <div className="tl-proposal-chips" data-testid="tl-proposal-chips">
      <div className="tl-proposal-chip-row">
        {ids.map(id => {
          const linked = slots.has(id) || (owners.has(id) && open !== id);
          return <button key={id} type="button" className="btn ghost small tl-proposal-chip"
            data-testid={linked ? undefined : `tl-proposal-chip-${id}`}
            aria-expanded={linked ? undefined : open === id}
            onClick={() => {
              pendingFocus.current?.();
              if (open === id) { setOpen(); return; }
              pendingFocus.current = focusApplyControl(id);
              if (!pendingFocus.current && !linked) setOpen(id);
            }}>{linked ? "View" : "Apply"} <ProposalName teamId={teamId} id={id} /></button>;
        })}
      </div>
      {open && <ChatProposalApplyCard key={open} teamId={teamId} proposalId={open} onDismiss={() => setOpen()} />}
    </div>
  );
}

export function MarkdownRenderer({ text, agentId, doc = false, messageLegacyId, entries, citing, hasMore }: { text: string; agentId?: string; doc?: boolean; messageLegacyId?: string; entries?: Entry[]; citing?: Entry; hasMore?: boolean }) {
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const scratchRoot = useSyncExternalStore(subscribeScratchRoot, scratchRootSnapshot, scratchRootSnapshot);
  const mayContainScratchPath = !doc && !DEMO && text.includes("/");
  useEffect(() => {
    if (mayContainScratchPath) void loadScratchRoot();
  }, [mayContainScratchPath]);
  const deliveryRoot = mayContainScratchPath ? scratchRoot : null;
  const launch = useContext(ConferenceLaunchContext);
  const mock = useContext(MockChatContext);
  const liveLooksDoneId = useLooksDoneId(agentId ?? null);
  const newestOffer = useSendTo(agentId ?? null); // only for its pre-D1 ids
  useSyncExternalStore(subscribeBareNames, bareNamesVersion); // re-render when a bare filename resolves
  const tokens = tokenizeMarkdown(text, doc);
  useSyncExternalStore(subscribeDismissed, dismissedVersion);
  const timeline = useContext(ProposalTimelineContext);
  const teamId = !doc && agentId ? findPinForAgent(agentId)?.squad.id : undefined;
  const { decisionStates } = useContext(ChatDecisionContext);
  const localSlots = teamId && agentId ? proposalSlots(tokens, agentId, citing, teamId) : [];
  const slots = timeline && citing ? timeline.slots : indexProposalSlots(localSlots);
  const ownsSlot = (id: string, index: number) => {
    const slot = slots.get(id);
    return slot?.entry === citing && slot?.index === index;
  };
  const noChip = new Set(localSlots.map(([id]) => id));
  if (teamId && citing) {
    for (const tok of tokens) {
      if ("text" in tok) negatedProseApplyIds(tok.text).forEach(id => noChip.add(id));
      if ("items" in tok) tok.items.flatMap(negatedProseApplyIds).forEach(id => noChip.add(id));
      if (tok.type !== "code_block" || tok.lang.trim().toLowerCase() !== "vs:decision") continue;
      const d = parseDecision(tok.code);
      if (d && d.kind !== "answer") negatedApplyIds(d).forEach(id => noChip.add(id));
    }
  }
  const chipIds = teamId && citing ? proposalIdsIn(text, noChip) : [];

  const renderInlineWithImages = (t: string) => {
    // Replace local images separately so they can get lightbox
    const parts: React.ReactNode[] = [];
    let last = 0;
    let ki = 0;
    for (const m of t.matchAll(new RegExp(MD_IMAGE.source, "g"))) {
      if (m.index! > last) {
        parts.push(...renderInline(t.slice(last, m.index), agentId, entries, citing, hasMore, deliveryRoot).map((n, i) =>
          typeof n === "string" ? n : <span key={`${ki}-${i}`}>{n}</span>
        ));
      }
      const src = localImageSrc(m[2], agentId);
      parts.push(
        <img
          key={ki++}
          src={src}
          alt={m[1] || "image"}
          className="tl-thumb"
          onClick={() => setLightboxSrc(src)}
        />,
      );
      last = m.index! + m[0].length;
    }
    if (last < t.length) {
      parts.push(...renderInline(t.slice(last), agentId, entries, citing, hasMore, deliveryRoot));
    }
    return parts;
  };

  const renderToken = (tok: Token, i: number): React.ReactNode => {
    switch (tok.type) {
      case "heading": {
        const lvl = tok.level;
        const cls = `tl-h${lvl}`;
        if (lvl === 1) return <h1 key={i} className={cls}>{tok.text}</h1>;
        if (lvl === 2) return <h2 key={i} className={cls}>{tok.text}</h2>;
        return <h3 key={i} className={cls}>{tok.text}</h3>;
      }
      case "code_block": {
        if (tok.lang.trim().toLowerCase() === "mermaid") {
          return <MermaidView key={i} code={tok.code} />;
        }
        const lang = tok.lang.trim().toLowerCase();
        if (lang === "vs:ack") {
          const ack = parseOneChatAckFence(tok.code);
          if (ack) return <OneChatAckCard key={i} ack={ack} onOpenTry={() => openAgent("station:try")} />;
        }
        if (lang === "vs:conference" && launch && !doc && messageLegacyId && agentId && citing) {
          const spec = parseConferenceLaunch(tok.code);
          if (spec) {
            const squad = findPinForAgent(agentId)?.squad.id ?? launch.squad;
            const id = cardId("conference", agentId, `${squad}:${messageLegacyId}:${i}`, JSON.stringify(spec));
            return <ConferenceLaunchCard key={id} id={id} spec={spec} squad={squad} messageTs={citing.timestamp}
              openConference={roomId => launch.openConference(roomId, squad)} />;
          }
        }
        if (lang === "vs:spin-off" || /^\s*vs:spin-off\s*(\n|$)/i.test(tok.code)) {
          const teams = parseSpinOff(`\`\`\`vs:spin-off\n${tok.code.replace(/^\s*vs:spin-off\s*\n?/i, "")}\n\`\`\``);
          const pin = findPinForAgent(agentId);
          if (teams?.length && pin) {
            return (
              <div key={i} className="tl-spinoff-block" data-testid="tl-spinoff-block">
                <CodeBlock lang={tok.lang || "vs:spin-off"} code={tok.code} />
                <SpinOffCard pin={pin} offer={{ id: spinOffCardId(agentId ?? "inline", teams), teams }} variant="bar" />
              </div>
            );
          }
        }
        if (lang === "vs:promise" && agentId && !doc) {
          const ref = parsePromiseFence(tok.code);
          if (ref && teamId) {
            if (ownsSlot(ref.proposalId, i)) {
              return <ProposalFence key={`${i}:${ref.proposalId}`} teamId={teamId} proposal={ref} />;
            }
            return <ProposalChips key={i} teamId={teamId} ids={[ref.proposalId]} slots={slots} />;
          }
        }
        if (lang === "vs:decision" && agentId) {
          const d = parseDecision(tok.code);
          if (d) {
            const sourceRef = messageSourceRef(agentId, citing);
            const after = entries && citing ? entries.indexOf(citing) : -1;
            const id = decisionCardId(agentId, d, sourceRef);
            const legacyAnswered = d.kind === "answer" && after >= 0 &&
              entries?.some((entry, index) => index > after && entry.item?.type === "user_message" &&
                (entry.sourceAgentId ?? agentId) === (citing?.sourceAgentId ?? agentId));
            return <DecisionCard key={i} agentId={agentId} offer={{ ...d, id, sourceRef }} variant="inline" answered={decisionStates?.get(chatAskDismissKey(id, sourceRef)) ?? legacyAnswered} applyCard={(!mock || Boolean(mock.keepDecisionApply)) && ownsSlot(decisionApplyProposal(d) ?? "", i)} />;
          }
        }
        if (lang.startsWith("vs:send-to") || /^\s*vs:send-to\s+[A-Za-z0-9_-]+/m.test(tok.code)) {
          const parsedSendTo = parseSendTo(lang.startsWith("vs:send-to") ? `${tok.lang}\n${tok.code}` : tok.code);
          const pin = findPinForAgent(agentId);
          if (parsedSendTo && pin) {
            return (
              <div key={i} className="tl-sendto-block" data-testid="tl-sendto-block">
                <CodeBlock lang={tok.lang || "vs:send-to"} code={tok.code} />
                <SendToCard pin={pin} offer={(() => {
                    const id = sendToCardId(agentId ?? "inline", parsedSendTo);
                    return { ...parsedSendTo, id, legacyIds: [`${agentId ?? "inline"}:inline:${i}`, ...(messageLegacyId ? [messageLegacyId] : []), ...(newestOffer?.id === id ? (newestOffer.legacyIds ?? []) : [])], sourceRef: agentId ? messageSourceRef(agentId, citing) : undefined };
                  })()} variant="bar" />
              </div>
            );
          }
        }
        if (lang === "vs:looks-done" || hasLooksDone(tok.code)) {
          const pin = findPinForAgent(agentId);
          if (pin && !isHubPin(pin)) {
            return (
              <div key={i} className="tl-looksdone-block" data-testid="tl-looksdone-block">
                <CodeBlock lang={tok.lang || "vs:looks-done"} code={tok.code} />
                <LooksDoneCard pin={pin} messageId={liveLooksDoneId ?? `${agentId ?? "inline"}:inline:${i}`} />
              </div>
            );
          }
        }
        return <CodeBlock key={i} lang={tok.lang} code={tok.code} />;
      }
      case "table":
        return (
          <table key={i} className="tl-table">
            <thead>
              <tr>{tok.header.map((h, j) => <th key={j}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {tok.rows.map((row, ri) => (
                <tr key={ri}>{row.map((cell, ci) => <td key={ci}>{renderInlineWithImages(cell)}</td>)}</tr>
              ))}
            </tbody>
          </table>
        );
      case "bullet_list":
        return (
          <ul key={i} className="tl-ul">
            {tok.items.map((item, j) => <li key={j}>{renderInlineWithImages(item)}</li>)}
          </ul>
        );
      case "ordered_list":
        return (
          <ol key={i} className="tl-ol">
            {tok.items.map((item, j) => <li key={j}>{renderInlineWithImages(item)}</li>)}
          </ol>
        );
      case "paragraph":
        return <p key={i} className="tl-p">{renderInlineWithImages(tok.text)}</p>;
      case "blockquote":
        return <blockquote key={i} className="tl-quote">{renderInlineWithImages(tok.text)}</blockquote>;
      case "blank":
        return null;
    }
  };

  return (
    <>
      <div className="tl-md">{tokens.map((tok, i) => renderToken(tok, i))}</div>
      {chipIds.length > 0 && teamId && <ProposalChips teamId={teamId} message={messageLegacyId} ids={chipIds} slots={slots} />}
      {lightboxSrc && (
        <div className="img-lightbox" onClick={() => setLightboxSrc(null)}>
          <img src={lightboxSrc} alt="full size" />
        </div>
      )}
    </>
  );
}

const boringNow = () => typeof document !== "undefined" && document.documentElement.getAttribute("data-vibe") === "boring";

// Normal mode (html[data-vibe=boring]) gets the outcome-first tool rows; Psycho rendering is untouched.
function useBoringTimeline(): boolean {
  const read = () => typeof document !== "undefined" && document.documentElement.getAttribute("data-vibe") === "boring";
  const [b, setB] = useState(read);
  useEffect(() => {
    const update = () => setB(read());
    update();
    const mo = new MutationObserver(update);
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-vibe"] });
    return () => mo.disconnect();
  }, []);
  return b;
}

const KIND_GLYPH: Record<string, string> = { shell: "$", edit: "±", read: "≡", search: "⌕", web: "↗", agent: "◈", other: "•" };

/** Elapsed time of an open tool call. Its own component, so the 1s tick re-renders the clock and not the row. */
function ToolClock({ start, lead = "" }: { start: number; lead?: string }) {
  const now = useSecondTick();
  return <span className="tl-tool-clock" data-testid="tl-tool-clock" role="timer">{lead}{formatElapsed(now - start)}</span>;
}

/** Tool output that folds at 12 lines behind a "Show N more lines" toggle (Normal mode only). */
function FoldedPre({ text }: { text: string }) {
  const boring = useBoringTimeline();
  const [all, setAll] = useState(false);
  if (!boring) return <pre className="tl-tool-output tl-tool-scroll">{text}</pre>;
  const { head, hidden } = foldLines(text, TOOL_OUTPUT_FOLD_LINES);
  return (
    <>
      <pre className="tl-tool-output boring-tool-output tl-tool-scroll">{all || !hidden ? text : head}</pre>
      {hidden > 0 && (
        <button type="button" className="boring-tool-fold" data-testid="boring-tool-fold" onClick={(ev) => { ev.stopPropagation(); setAll((v) => !v); }}>
          {all ? "Show fewer lines" : `Show all ${TOOL_OUTPUT_FOLD_LINES + hidden} lines`}
        </button>
      )}
    </>
  );
}

// ─── Unified diff view ────────────────────────────────────────────────────────

function DiffView({ diff }: { diff: string }) {
  return (
    <pre className="tl-diff">
      {diff.split("\n").map((line, i) => {
        const color = line.startsWith("+") ? "var(--mint-t)" : line.startsWith("-") ? "var(--pink-t)" : undefined;
        return <div key={i} style={{ color }}>{line}</div>;
      })}
    </pre>
  );
}

// ─── Tool detail view ─────────────────────────────────────────────────────────

function ToolDetail({ it, d }: { it: any; d: any }) {
  const isShell = d.type === "shell" || it.name === "Bash";
  const hasDiff = d.unifiedDiff ?? d.diff ?? (d.oldString != null ? d.oldString : null) ?? (d.newString != null ? d.newString : null) ?? d.content;
  if (isShell) {
    const output = d.output ?? d.stdout ?? d.stderr ?? it.output ?? "";
    return (
      <div data-testid="tl-tool-detail" className="tl-tool-detail">
        {d.command && <div><b className="tl-detail-label">Command:</b> <code>{d.command}</code></div>}
        {d.cwd && <div><b>cwd:</b> <code>{d.cwd}</code></div>}
        {d.exitCode != null && (
          <div>
            <span
              className={`tl-exit-badge ${d.exitCode === 0 ? "ok" : "err"}`}
              style={boringNow() ? undefined : { background: d.exitCode === 0 ? "var(--mint-fill)" : "var(--pink-fill)", color: "var(--bg)", padding: "1px 6px", borderRadius: 3 }}
            >
              exit {d.exitCode}
            </span>
          </div>
        )}
        {output && (
          <FoldedPre text={String(output)} />
        )}
        {it.error && <div className="tl-tool-error">{formatToolError(it.error)}</div>}
      </div>
    );
  }
  if (hasDiff != null) {
    const diffText = d.unifiedDiff ?? d.diff ?? "";
    if (diffText) {
      return (
        <div data-testid="tl-tool-detail" className="tl-tool-detail">
          <DiffView diff={diffText} />
          {it.error && <div className="tl-tool-error">{formatToolError(it.error)}</div>}
        </div>
      );
    }
    // oldString/newString or content preview
    const content = d.content ?? d.newString ?? d.oldString ?? "";
    return (
      <div data-testid="tl-tool-detail" className="tl-tool-detail">
        <pre className="tl-tool-scroll">{String(content).slice(0, 2000)}</pre>
        {it.error && <div className="tl-tool-error">{formatToolError(it.error)}</div>}
      </div>
    );
  }
  // Read/other
  const preview = d.content ?? d.output ?? d.result;
  return (
    <div data-testid="tl-tool-detail" className="tl-tool-detail">
      {preview != null ? (
        <pre className="tl-tool-scroll">{String(preview).slice(0, 2000)}</pre>
      ) : (
        <pre className="tl-tool-scroll">{JSON.stringify(d ?? it.input, null, 2)}</pre>
      )}
      {it.error && <div className="tl-tool-error">{formatToolError(it.error)}</div>}
    </div>
  );
}

// ─── Sub-agent body ───────────────────────────────────────────────────────────

function SubAgentBody({ agentId, subagentKey, d }: { agentId: string; subagentKey: string; d: any }) {
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (DEMO) {
      setEntries([{ item: { type: "assistant_message", text: "sub-agent output" }, seqStart: 0 }]);
      setLoading(false);
      return;
    }
    // The runner has no sub-agent timeline route: the tool call's own output (below) is all there is.
    setEntries([]);
    setLoading(false);
  }, [agentId, subagentKey]);

  const previewText = d.output ?? d.prompt ?? d.result;

  return (
    <div data-testid="tl-subagent-body" className="tl-subagent-body">
      {previewText && <div className="muted">{String(previewText).slice(0, 200)}</div>}
      {loading && <div className="muted">Loading…</div>}
      {entries?.map((e, i) => (
        <TimelineItem key={e.seqStart ?? i} e={e} agentId={agentId} entries={entries} />
      ))}
    </div>
  );
}

// ─── CopyButton helper ────────────────────────────────────────────────────────

function CopyMsgButton({ text }: { text: string }) {
  const boring = useBoringTimeline();
  const [copied, setCopied] = useState(false);
  const copy = () => {
    navigator.clipboard.writeText(text).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <button data-testid="tl-copy-msg-btn" className="tl-park-btn" onClick={copy}>
      {copied ? "✓ Copied" : <>{boring ? <UtilityIcon kind="copy" /> : "📋"} Copy</>}
    </button>
  );
}

// ─── Inline file-link renderer for tool summaries ─────────────────────────────

function SummaryWithLinks({ text, cwd, rawPath }: { text: string; cwd?: string; rawPath?: unknown }) {
  // A structured tool path (the producer's own filePath) is parsed once, literally; the same value feeds the click and the file actions.
  const lit = typeof rawPath === "string" ? parseLiteral(rawPath, cwd) : null;
  if (lit) return <button className="tl-file-link" data-testid="tl-file-link" {...actionAttrs(lit, cwd)} onClick={() => openFileTarget({ path: lit.rel, line: null, isDir: false })}>{text}</button>;
  if (typeof rawPath === "string") return <span className="muted">{text}</span>; // a structured path that fails its literal check ends the decision: no text scan
  const links = extractFileLinks(text);
  if (!links.length) return <span className="muted">{text}</span>;
  const parts: React.ReactNode[] = [];
  let last = 0;
  let ki = 0;
  const re = new RegExp(FILE_LINK_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push(<span key={ki++} className="muted">{text.slice(last, m.index)}</span>);
    const { tgt } = literalClickTarget(parseFileToken(m[0]), m[0], cwd);
    parts.push(
      tgt ? (
        <button key={ki++} className="tl-file-link" data-testid="tl-file-link"
          onClick={() => openFileTarget(tgt)}>{m[0]}</button>
      ) : (
        <span key={ki++} className="muted">{m[0]}</span>
      ),
    );
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(<span key={ki++} className="muted">{text.slice(last)}</span>);
  return <>{parts}</>;
}

// ─── TimelineItem ─────────────────────────────────────────────────────────────

const CLICK_GUARD_TAGS = new Set(["a", "button", "input", "textarea", "select", "img"]);

/** A click selects a message unless it ends a text selection or lands on an interactive element. */
export function shouldSelectMessageOnClick(targetTagNames: string[], selectionText: string): boolean {
  if (selectionText.length > 0) return false;
  return !targetTagNames.some((t) => CLICK_GUARD_TAGS.has(t.toLowerCase()) || t === ".tl-actions");
}

function onMessageClick(ev: React.MouseEvent<HTMLElement>, onSelect?: () => void) {
  if (!onSelect) return;
  const names: string[] = [];
  for (let n = ev.target as HTMLElement | null; n && n !== ev.currentTarget; n = n.parentElement) {
    names.push(n.tagName.toLowerCase());
    if (n.classList?.contains("tl-actions") || n.classList?.contains("copy-btn") || n.classList?.contains("tl-file-link")) names.push(".tl-actions");
  }
  if (shouldSelectMessageOnClick(names, window.getSelection()?.toString() ?? "")) onSelect();
}

export function agentTrafficSender({ item }: Entry): string | undefined {
  if (item?.type !== "user_message") return;
  const s = inputSender(item as TimelineInputProvenance & { text?: string });
  if (s === "owner") return;
  return s === "resume" ? "Runner" : s;
}

type BackstagePromptInfo = { key: string; sender: string; text: string | null };

function findBackstagePrompt(
  base: readonly Entry[],
  indexByEntry: ReadonlyMap<Entry, number>,
  target: Entry,
): BackstagePromptInfo | null {
  const idx = indexByEntry.get(target);
  if (idx === undefined) return null;
  for (let i = idx - 1; i >= 0; i--) {
    const prev = base[i];
    if (!prev || isConversationBoundary(prev) || prev.turnEnd || prev.ownerBoundary) break;
    const sender = agentTrafficSender(prev);
    if (sender) {
      const text = stripBootPreamble(typeof prev.item?.text === "string" ? prev.item.text : "").trim();
      return {
        key: `${prev.sourceAgentId ?? "live"}:${prev.seqStart ?? i}`,
        sender,
        text: text || null,
      };
    }
    if (prev.item?.type === "user_message") break;
  }
  const owner = target.turnOwner;
  if (owner && owner !== "owner") {
    return {
      key: `turn:${target.sourceAgentId ?? "live"}:${owner}:${target.seqStart ?? idx}`,
      sender: owner,
      text: null,
    };
  }
  return null;
}

type PhoneMsgMenuRequest = {
  speaker: string;
  text: string;
  onApply?: () => void;
  onPark?: () => void;
};

function PhoneMsgMenuSheet({
  request,
  onClose,
}: {
  request: PhoneMsgMenuRequest | null;
  onClose: () => void;
}) {
  const boring = useBoringTimeline();
  const speakerName = useSyncExternalStore(subscribePaseo, () => {
    const raw = request?.speaker ?? "";
    if (!raw) return "";
    return getPaseoState().agents.get(raw)?.title || (isRunnerId(raw) ? "Another agent" : raw);
  });
  usePhoneBackLayer(Boolean(request), () => {
    onClose();
  });
  useEffect(() => {
    if (!request) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [request, onClose]);

  if (!request) return null;

  const preview = request.text.replace(/\s+/g, " ").trim().slice(0, 80);
  const copy = () => {
    navigator.clipboard?.writeText(request.text).then(
      () => showPinToast("Copied"),
      () => showPinToast("Couldn't copy"),
    );
    onClose();
  };
  const apply = () => {
    const fn = request.onApply;
    onClose();
    fn?.();
  };
  const park = () => {
    const fn = request.onPark;
    onClose();
    fn?.();
  };

  return createPortal(
    <div
      className="phone-msg-menu-scrim"
      data-testid="tl-msg-menu-scrim"
      onClick={onClose}
    >
      <div
        className="phone-msg-menu-sheet"
        role="dialog"
        aria-modal="true"
        aria-label="Message actions"
        data-testid="tl-msg-menu-sheet"
        onClick={(ev) => ev.stopPropagation()}
      >
        <div className="phone-msg-menu-head">
          <div className="phone-msg-menu-meta">
            <strong>{speakerName}</strong>
            {preview && <span className="phone-msg-menu-preview">{preview}</span>}
          </div>
          <button
            type="button"
            className="phone-msg-menu-close"
            aria-label="Close"
            onClick={onClose}
          >
            ×
          </button>
        </div>
        <div className="phone-msg-menu-actions">
          <button
            type="button"
            className="phone-msg-menu-item"
            data-testid="tl-msg-menu-copy"
            onClick={copy}
          >
            {boring ? <UtilityIcon kind="copy" /> : "📋"} <span>Copy</span>
          </button>
          {request.onApply && (
            <button
              type="button"
              className="phone-msg-menu-item"
              data-testid="tl-msg-menu-apply"
              onClick={apply}
            >
              {boring ? <UtilityIcon kind="promise-track" /> : "📌"} <span>Apply to Promise</span>
            </button>
          )}
          {request.onPark && (
            <button
              type="button"
              className="phone-msg-menu-item"
              data-testid="tl-msg-menu-park"
              onClick={park}
            >
              {boring ? <UtilityIcon kind="park" /> : "📥"} <span>Park in Inbox</span>
            </button>
          )}
        </div>
      </div>
    </div>,
    document.body,
  );
}

function ChatBubbleMeta({ speaker, timestamp, trailing }: { speaker: string; timestamp?: string; trailing?: ReactNode }) {
  const mock = useContext(MockChatContext);
  const name = useSyncExternalStore(subscribePaseo, () => getPaseoState().agents.get(speaker)?.title || (isRunnerId(speaker) ? "Another agent" : speaker));
  const clock = etClock(timestamp);
  // The zone stays in the tooltip, as in the mock.
  if (mock) return <div className="shell-v2-chat-meta"><span title={name === speaker ? undefined : speaker}>{name}</span>{clock && <> <time dateTime={timestamp} title={etDateTime(timestamp)}>{clock.replace(/ ET$/, "")}</time></>}{trailing}</div>;
  return <div className="shell-v2-chat-meta">{speaker}{clock && <> · <time dateTime={timestamp} title={etDateTime(timestamp)}>{clock}</time></>}{trailing}</div>;
}

export function TimelineItem({
  e,
  applyTarget,
  agentId,
  entries,
  hasMore,
  onParkText,
  onRewound,
  selected = false,
  onSelect,
  latestReasoning = false,
  compactOverlordChat = false,
  phoneChat = false,
  onOpenMsgMenu,
  assistantSpeaker,
  assistantMenuSpeaker,
  blip = null,
  toolOpen = false,
  onFillGap,
  fillingGap = false,
  gapError = null,
}: {
  e: Entry;
  applyTarget?: { teamId: string; laneId: string };
  agentId: string;
  entries?: Entry[];
  hasMore?: boolean;
  onParkText?: (text: string) => void;
  onRewound?: (e: Entry) => void;
  selected?: boolean;
  onSelect?: () => void;
  /** The most recent thought in the loaded timeline opens by default; a user toggle still wins. */
  latestReasoning?: boolean;
  compactOverlordChat?: boolean;
  /** Phone chat replaces the floating hover/tap action bar with a header ⋯ button and bottom sheet. */
  phoneChat?: boolean;
  onOpenMsgMenu?: (req: PhoneMsgMenuRequest) => void;
  /** Speaker label shown on assistant replies in compact/mock mode (defaults to "Overlord"). */
  assistantSpeaker?: string;
  /** Speaker label shown in the phone message actions sheet header (also used in non-compact layout). */
  assistantMenuSpeaker?: string;
  /** Set when this is a transient error the agent recovered from: renders the "signal interrupted" blip. */
  blip?: { raw: string; line: string } | null;
  /** This tool call is running right now (openToolEntries): its row shows the elapsed clock. */
  toolOpen?: boolean;
  onFillGap?: () => void;
  fillingGap?: boolean;
  gapError?: string | null;
}) {
  const it = e.item;
  const msgId = String(e.seqStart ?? e.timestamp ?? it?.callId ?? "");
  // null = not toggled yet: tool rows follow Settings › Chat › Collapse successful tool calls.
  const [expandedState, setExpanded] = useState<boolean | null>(null);
  const expanded = expandedState ?? false;
  const [collapseTools] = usePref("chat.collapseToolCalls");
  const boring = useBoringTimeline();
  if (!it || typeof it !== "object") return null;

  if (isCompaction(it) || (it.type === "notification" && typeof it.message === "string" && it.message.includes("compacted"))) {
    return (
      <div data-testid="tl-compaction-row" className="tl tl-compaction">
        {boring ? <UtilityIcon kind="compact" /> : "✂"} Context compacted{(it.summary || it.detail) ? ` — ${it.summary ?? it.detail}` : ""}
      </div>
    );
  }

  const onMsgContextMenu = (ev: React.MouseEvent<HTMLElement>, text: string) => {
    const fileItems = fileActionItems(agentId, ev.target as Element);
    if (phoneChat) {
      // Keep native press-and-hold text selection working over message bodies on phone;
      // only intercept contextmenu when the target carries file actions (e.g. .tl-file-link).
      if (fileItems.length === 0) return;
      openContextMenu(ev, fileItems);
      return;
    }
    openContextMenu(ev, [...messageCtxItems(text, agentId, onParkText, selectionWithin(ev.currentTarget)), ...fileItems]);
  };

  switch (it.type) {
    case "user_message": {
      const clean = stripBootPreamble(typeof it.text === "string" ? it.text : "");
      const urls: string[] = it.images?.length
        ? it.images.map((im: any) => (im.data ? `data:${im.mimeType ?? "image/png"};base64,${im.data}` : im.url)).filter(Boolean)
        : sentImagesFor(agentId, it.text);
      const transfer = decodeChatTransfer(clean);
      const sent = parseSentAttachments(transfer?.body ?? clean);
      const parkMessage = onParkText && clean.trim() ? () => onParkText(clean) : undefined;
      const trafficSender = agentTrafficSender(e);
      const menuBtn = phoneChat && onOpenMsgMenu ? (
        <button
          type="button"
          className="tl-msg-menu-btn"
          data-testid="tl-msg-menu-btn"
          aria-label="Message actions"
          aria-haspopup="dialog"
          onClick={(ev) => {
            ev.stopPropagation();
            onOpenMsgMenu({
              speaker: trafficSender ?? "You",
              text: clean,
              onPark: parkMessage,
            });
          }}
        >
          <span className="tl-msg-menu-glyph" aria-hidden="true">⋯</span>
        </button>
      ) : null;
      return (
        <div
          className={`tl tl-user${trafficSender ? " tl-user-agent" : ""}${!phoneChat && selected ? " tl-selected" : ""}`}
          data-vs-msg={msgId}
          data-selected={!phoneChat && selected ? "true" : undefined}
          onClick={phoneChat ? undefined : (ev) => onMessageClick(ev, onSelect)}
          onContextMenu={(ev) => onMsgContextMenu(ev, clean)}
        >
          {phoneChat && !compactOverlordChat && (
            <div className="tl-msg-head">
              {trafficSender && (
                <span className="tl-agent-sender" data-testid="tl-agent-sender" title={trafficSender} aria-label={trafficSender}>
                  {trafficSender}
                </span>
              )}
              <Stamp iso={e.timestamp} />
              {menuBtn}
            </div>
          )}
          {trafficSender && !phoneChat && !compactOverlordChat && (
            <div className="tl-agent-head">
              <span className="tl-agent-sender" data-testid="tl-agent-sender" title={trafficSender} aria-label={trafficSender}>
                {trafficSender}
              </span>
            </div>
          )}
          {urls.length > 0 && (
            <div className="tl-images">
              {urls.map((u, i) => (
                <img key={i} src={u} alt="sent attachment" />
              ))}
            </div>
          )}
          {transfer && <span className="vs-context-transfer"><SourceChatChip {...transfer} /></span>}
          {sent.body}
          {compactOverlordChat ? <ChatBubbleMeta speaker={trafficSender ?? "You"} timestamp={e.timestamp} trailing={menuBtn} /> : (!phoneChat && <Stamp iso={e.timestamp} />)}
          {sent.chips.length > 0 && (
            <div className="tl-file-chips">
              {sent.chips.map((c, i) =>
                c.path && repoPathFor(agentId, c.path) ? (
                  <button key={i} className="chip file-chip" data-testid="tl-file-chip" {...actionAttrs(parseLiteral(c.path, getAgentCwd(agentId)), getAgentCwd(agentId))} title={c.path} onClick={(ev) => { ev.stopPropagation(); openFileTarget({ path: repoPathFor(agentId, c.path!)!, line: null, isDir: false }); }}>
                    {boring ? <UtilityIcon kind="file" /> : "📄"} {c.name}
                  </button>
                ) : (
                  <span key={i} className="chip file-chip" data-testid="tl-file-chip">{boring ? <UtilityIcon kind="file" /> : "📄"} {c.name}</span>
                ),
              )}
            </div>
          )}
          {!phoneChat && selected && <div className="tl-actions">
            <CopyMsgButton text={clean} />
            {parkMessage && (
              <button className="tl-park-btn" title="Park message lines in Idea Inbox (0 tokens)" onClick={parkMessage}>
                {boring ? <UtilityIcon kind="park" /> : "📥"} Park in Inbox
              </button>
            )}
          </div>}
        </div>
      );
    }

    case "assistant_message": {
      const timestamp = e.timestamp;
      const canApply = !!applyTarget && !!timestamp && typeof it.text === "string" && !!it.text.trim();
      const applyMessage = canApply ? () => openApplyToPromise({
        ...applyTarget,
        sourceRef: formatObjectRef("message", `${e.sourceAgentId ?? agentId}/${timestamp}`),
        text: it.text,
      }) : undefined;
      const parkMessage = onParkText && typeof it.text === "string" && it.text.trim() ? () => onParkText(it.text) : undefined;
      const menuBtn = phoneChat && onOpenMsgMenu ? (
        <button
          type="button"
          className="tl-msg-menu-btn"
          data-testid="tl-msg-menu-btn"
          aria-label="Message actions"
          aria-haspopup="dialog"
          onClick={(ev) => {
            ev.stopPropagation();
            onOpenMsgMenu({
              speaker: compactOverlordChat ? (assistantSpeaker || "Overlord") : (assistantMenuSpeaker || assistantSpeaker || "Overlord"),
              text: typeof it.text === "string" ? it.text : "",
              onApply: applyMessage,
              onPark: parkMessage,
            });
          }}
        >
          <span className="tl-msg-menu-glyph" aria-hidden="true">⋯</span>
        </button>
      ) : null;
      const structuredAck = extractEntryOneChatAck(e);
      return (
        <div
          className={`tl tl-assistant${!phoneChat && selected ? " tl-selected" : ""}`}
          data-vs-msg={msgId}
          data-selected={!phoneChat && selected ? "true" : undefined}
          onClick={phoneChat ? undefined : (ev) => onMessageClick(ev, onSelect)}
          onContextMenu={(ev) => onMsgContextMenu(ev, it.text ?? "")}
        >
          {phoneChat && !compactOverlordChat && (
            <div className="tl-msg-head">
              <Stamp iso={e.timestamp} />
              {menuBtn}
            </div>
          )}
          {typeof it.text === "string" ? <MarkdownRenderer text={it.text} agentId={agentId} messageLegacyId={sendToLegacyId(agentId, e)} entries={entries} citing={e} hasMore={hasMore} /> : it.text}
          {structuredAck && <OneChatAckCard ack={structuredAck} onOpenTry={() => openAgent("station:try")} />}
          {compactOverlordChat ? <ChatBubbleMeta speaker={assistantSpeaker || "Overlord"} timestamp={e.timestamp} trailing={menuBtn} /> : (!phoneChat && <Stamp iso={e.timestamp} />)}
          {!phoneChat && (selected || canApply) && <div className={canApply ? "tl-actions promise-actions" : "tl-actions"}>
            {canApply && <button type="button" className="promise-action" onClick={applyMessage}>Apply to Promise</button>}
            {selected && <CopyMsgButton text={it.text ?? ""} />}
            {selected && parkMessage && (
              <button className="tl-park-btn" title="Park message lines in Idea Inbox (0 tokens)" onClick={parkMessage}>
                {boring ? <UtilityIcon kind="park" /> : "📥"} Park in Inbox
              </button>
            )}
          </div>}
        </div>
      );
    }

    case "reasoning": {
      const txt = reasoningText(it);
      const open = expandedState ?? latestReasoning;
      const preview = compactOverlordChat ? "" : txt.slice(0, 80);
      return (
        <div
          data-testid="tl-reasoning-row"
          className="tl tl-reasoning"
          onClick={() => setExpanded(!open)}
        >
          {open ? "▾" : "▸"} Thinking…{!open && preview ? ` ${preview}${txt.length > 80 ? "…" : ""}` : ""}
          {open && (
            <div className="tl-reasoning-body">
              {txt}
            </div>
          )}
        </div>
      );
    }

    case "tool_call": {
      const d = it.detail ?? {};
      const failed = isFailedTool(it, d);
      const isSubAgent = isSubAgentTool(it, d);
      const errText = formatToolError(it.error);
      const openSince = toolOpen ? toolStartMs(e) : null;

      if (compactOverlordChat) {
        const subagentKey = d.subAgentId ?? d.agentId ?? it.callId ?? "";
        const status = failed ? "failed" : it.status;
        const summary = `${it.name || "Tool"}${status ? ` · ${status}` : ""}`;
        return (
          <details className="tl shell-v2-chat-tool" data-vs-msg={msgId} onToggle={ev => setExpanded(ev.currentTarget.open)}>
            <summary title={summary}><span>{summary}</span>{openSince != null && <ToolClock start={openSince} lead=" · " />}</summary>
            {expanded && (isSubAgent
              ? <SubAgentBody agentId={agentId} subagentKey={subagentKey} d={d} />
              : <ToolDetail it={it} d={d} />)}
          </details>
        );
      }

      if (isSubAgent) {
        const subagentKey = d.subAgentId ?? d.agentId ?? it.callId ?? "";
        const summary = formatToolError(d.description ?? d.type ?? it.name ?? "");
        return (
          <div
            data-testid="tl-subagent-row"
            className={`tl tl-sub ${it.status ?? ""}`}
            style={failed ? { borderLeft: "3px solid #ff4d6d" } : undefined}
            onClick={() => setExpanded((v) => !v)}
          >
            <div className="tl-sub-summary">
              <span className="tl-cursor">{expanded ? "▾" : "▸"}</span>{" "}
              <b>{boring ? <UtilityIcon kind="subagent" /> : "◈"} sub-agent</b> {d.subAgentType ? `[${d.subAgentType}] ` : ""}
              {summary} <span className="muted">· {it.status}{boring && openSince != null && <ToolClock start={openSince} lead=" · " />}</span>
            </div>
            {failed && errText && <div className="tl-sub-err">{errText}</div>}
            {expanded && (
              <SubAgentBody agentId={agentId} subagentKey={subagentKey} d={d} />
            )}
          </div>
        );
      }

      const open = expandedState ?? toolStartsExpanded(failed, collapseTools);
      if (boring) {
        const kind = toolKind(it, d);
        const stats = kind === "edit" ? diffStats(d) : null;
        const ms = toolDurationMs(it, d);
        const running = !failed && it.status != null && !["completed", "done", "success", ""].includes(String(it.status).trim());
        return (
          <div
            data-testid="tl-tool-row" data-vs-msg={msgId}
            className={`tl tl-tool ${it.status ?? ""}${failed ? " failed" : ""}`}
            onClick={() => setExpanded(!open)}
            onContextMenu={(ev) => {
              // File links only; any other right-click keeps the browser's own menu and selection untouched.
              const fileItems = fileActionItems(agentId, ev.target as Element);
              if (!fileItems.length) return;
              const sel = selectionWithin(ev.currentTarget);
              const copy: CtxItem[] = sel.trim() ? [{ label: "Copy", run: () => void navigator.clipboard?.writeText(sel) }] : [];
              openContextMenu(ev, [...copy, ...fileItems.map((x, i) => (i === 0 && !copy.length ? { ...x, separatorBefore: false } : x))]);
            }}
          >
            <div className="boring-toolrow" data-testid="boring-toolrow" data-kind={kind} data-state={failed ? "failed" : running ? "running" : "ok"}>
              <span className="bt-chev" aria-hidden="true">{open ? "▾" : "▸"}</span>
              <span className="bt-glyph" aria-hidden="true">{KIND_GLYPH[kind]}</span>
              <span className="tool-name" title={it.name}>{it.name}</span>
              <span className="bt-target" title={toolTarget(it, d)} onClick={(ev) => { if ((ev.target as Element).closest?.("button")) ev.stopPropagation(); }}>{d.type !== "shell" && typeof d.filePath === "string" && parseLiteral(d.filePath, agentId ? getAgentCwd(agentId) : undefined)
                ? <SummaryWithLinks text={formatToolError(toolTarget(it, d)).slice(0, 160)} cwd={getAgentCwd(agentId)} rawPath={d.filePath} />
                : formatToolError(toolTarget(it, d)).slice(0, 160)}</span>
              <span className="bt-diff">{stats && (stats.add > 0 || stats.del > 0) && <><span className="bt-add">+{stats.add}</span> <span className="bt-del">−{stats.del}</span></>}</span>
              <span className="bt-dur">{openSince != null ? <ToolClock start={openSince} /> : ms != null ? formatDuration(ms) : ""}</span>
              <span className="bt-status" aria-label={failed ? "failed" : running ? "running" : "ok"}>{failed ? "✕" : running ? <span className="bt-spin" /> : "✓"}</span>
            </div>
            {failed && errText && <div className="bt-error">{errText}</div>}
            {open && <ToolDetail it={it} d={d} />}
          </div>
        );
      }
      const rawSummary =
        d.type === "shell" ? d.command : d.filePath ?? d.query ?? d.url ?? d.label ?? d.text ?? "";
      const summaryStr = formatToolError(rawSummary).slice(0, 160);
      return (
        <div
          data-testid="tl-tool-row" data-vs-msg={msgId}
          className={`tl tl-tool ${it.status ?? ""}${failed ? " failed" : ""}`}
          style={failed ? { borderLeft: "3px solid #ff4d6d" } : undefined}
          onClick={() => setExpanded(!open)}
          onContextMenu={(ev) => {
            // File links only; any other right-click keeps the browser's own menu and selection untouched.
            const fileItems = fileActionItems(agentId, ev.target as Element);
            if (!fileItems.length) return;
            const sel = selectionWithin(ev.currentTarget);
            const copy: CtxItem[] = sel.trim() ? [{ label: "Copy", run: () => void navigator.clipboard?.writeText(sel) }] : [];
            openContextMenu(ev, [...copy, ...fileItems.map((x, i) => (i === 0 && !copy.length ? { ...x, separatorBefore: false } : x))]);
          }}
        >
          <span className="tl-cursor">{open ? "▾" : "▸"}</span>{" "}
          <span className="tool-name">{it.name}</span>{" "}
          <SummaryWithLinks text={summaryStr} cwd={agentId ? getAgentCwd(agentId) : undefined} rawPath={d.type === "shell" ? undefined : d.filePath} />
          {failed && errText && <span className="tl-tool-err">{errText}</span>}
          {open && <ToolDetail it={it} d={d} />}
        </div>
      );
    }

    case "todo": {
      const tasks = (Array.isArray(it.items) ? it.items : []).map((t: any, i: number) => (
        <div key={i}>
          {t.completed || t.status === "completed" ? "☑" : t.status === "in_progress" ? "◐" : "☐"} {formatToolError(t.text)}
        </div>
      ));
      const summary = `Plan / Tasks (${tasks.length})`;
      return compactOverlordChat
        ? <details className="tl shell-v2-chat-tool"><summary title={summary}><span>{summary}</span></summary>{tasks}</details>
        : <div className="tl tl-todo">{tasks}</div>;
    }

    case "error":
      if (blip) return <div className="tl tl-blip" data-testid="tl-blip" title={blip.raw}>{blip.line}</div>;
      return <div className="tl tl-error">{formatToolError(it.message ?? it.error)}</div>;

    case "notification":
      return <div className={`tl tl-note ${it.level}`}>{formatToolError(it.message)}</div>;

    case "provider_switch":
      return (
        <div data-testid="tl-provider-switch-row" className="tl tl-compaction tl-provider-switch">
          ── Switched to {it.label || "new provider"} ──
        </div>
      );

    case "handoff_pickup": {
      const clock = etClock(e.timestamp);
      return (
        <div
          data-testid="tl-handoff-pickup"
          className="tl tl-compaction tl-handoff-pickup"
          role="note"
          title={e.timestamp ? etDateTime(e.timestamp) : undefined}
        >
          {it.label || "Overlord picked up where it left off"}{clock ? ` · ${clock}` : ""}
        </div>
      );
    }

    case "timeline_gap": {
      const missed = Number(it.missedSeqs) || 0;
      return (
        <div className="tl tl-gap-banner" data-testid="tl-gap-banner" role="status">
          <span className="tl-gap-label">
            {missed > 0 ? `Gap in chat (${missed} missed events)` : "Gap in chat — newer messages below"}
          </span>{" "}
          <button
            type="button"
            className="tl-gap-fill-btn"
            data-testid="tl-gap-fill-btn"
            disabled={fillingGap}
            onClick={onFillGap}
          >
            {fillingGap ? "Loading…" : gapError ? "Retry loading missed messages" : "Load missed messages"}
          </button>
          {gapError && <span className="tl-gap-err" role="alert"> {gapError}</span>}
        </div>
      );
    }

    default:
      return null;
  }
}

// ─── useTimeline ──────────────────────────────────────────────────────────────

type LoadedPredSegment = {
  agentId: string;
  entries: Entry[];
  hasOlder: boolean;
  earliestCursor: any;
  startsAtBeginning: boolean;
  isHandoffSuccessor: boolean;
  fallbackTimestamp?: string;
  divider: "handoff" | "provider_switch";
  switchLabel?: string;
};

const MAX_AUTO_PAGES = 8;
const MAX_GAP_FILL_PAGES = 5;

type TimelineHandoffOpts = {
  handoffChain?: boolean;
  currentAgent?: HandoffAgentLike;
  switchLabelOf?: (agent: HandoffAgentLike) => string;
  /** Automatically page back until an owner-readable message is present (bounded, no loop). */
  autoPageForOwner?: boolean;
};

function realEpochOf(tAny: any): string | null {
  const startCur = tAny?.startCursor ?? tAny?.payload?.startCursor;
  return startCur && typeof startCur.epoch === "string" && startCur.epoch ? startCur.epoch : null;
}

function cursorFromPage(tAny: any, fallbackEntries: Entry[]): any {
  const startCur = tAny?.startCursor ?? tAny?.payload?.startCursor;
  if (startCur && typeof startCur.epoch === "string" && typeof startCur.seq === "number") {
    return startCur;
  }
  if (fallbackEntries.length > 0) {
    const first = fallbackEntries[0] as any;
    return { epoch: first.timestamp ?? "", seq: first.seqStart ?? 0 };
  }
  return null;
}

async function resolveSameLanePredMeta(
  rootAgent: HandoffAgentLike,
  id: string,
): Promise<HandoffAgentLike | "mismatch" | null> {
  const st = getPaseoState();
  let cand: HandoffAgentLike | null = st.agents.get(id) ?? st.archivedAgents.get(id) ?? null;
  if (!cand && !DEMO && isRunnerId(id)) {
    try {
      cand = await runnerFetchAgent(id);
    } catch {
      cand = null;
    }
  }
  if (!cand) return null;
  if (!isSameLeadLane(rootAgent, cand)) return "mismatch";
  return cand;
}

function useTimelineImpl(agentId: string, status: string, active = true, predecessorId?: string, switchLabel?: string, handoffOpts?: TimelineHandoffOpts) {
  const handoffChain = Boolean(handoffOpts?.handoffChain && handoffOpts.currentAgent);
  const autoPageForOwner = Boolean(handoffOpts?.autoPageForOwner);
  const rootAgent = handoffOpts?.currentAgent;
  const switchLabelOf = handoffOpts?.switchLabelOf;
  const switchLabelOfRef = useRef(switchLabelOf);
  switchLabelOfRef.current = switchLabelOf;
  const rootKey = handoffChain && rootAgent ? handoffMountKey(rootAgent) : agentId;
  const rootAgentRef = useRef<HandoffAgentLike | undefined>(rootAgent);
  rootAgentRef.current = rootAgent;

  const [entries, setEntries] = useState<Entry[]>([]);
  const [gap, setGap] = useState<TimelineGap<Entry> | null>(null);
  const [fillingGap, setFillingGap] = useState(false);
  const [gapError, setGapError] = useState<string | null>(null);
  const [predecessor, setPredecessor] = useState<{ fetchKey: string; entries: Entry[] } | null>(null);
  const [legacyPredError, setLegacyPredError] = useState<{ fetchKey: string; message: string } | null>(null);
  const [predSegments, setPredSegments] = useState<LoadedPredSegment[]>([]);
  const [nextPredId, setNextPredId] = useState<string | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [olderError, setOlderError] = useState<string | null>(null);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [loadedAgentId, setLoadedAgentId] = useState<string | null>(null);
  const earliestCursor = useRef<any>(null);
  const earliestEpochRef = useRef<string | null>(null);
  const tailReqIdRef = useRef(0);
  const loadMoreReqIdRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const legacyPredReqIdRef = useRef(0);
  const legacyPredErrorRef = useRef(legacyPredError);
  legacyPredErrorRef.current = legacyPredError;
  const autoPageStateRef = useRef<{ count: number; lastSig: string }>({ count: 0, lastSig: "" });
  const activeRef = useRef(active);
  activeRef.current = active;
  const currentAgentIdRef = useRef(agentId);
  currentAgentIdRef.current = agentId;
  const stale = useRef(false);
  const lastSeq = useRef<number | null>(null);
  const reload = useRef<() => void>(() => {});
  const runnerSched = useRef<ReturnType<typeof createRefreshScheduler> | null>(null);
  const entriesRef = useRef<Entry[]>(entries);
  entriesRef.current = entries;
  const gapRef = useRef<TimelineGap<Entry> | null>(gap);
  gapRef.current = gap;
  const gapIdRef = useRef(0);
  const fillReqIdRef = useRef(0);
  const fillingGapRef = useRef(false);
  const hasMoreRef = useRef(hasMore);
  hasMoreRef.current = hasMore;
  const loadedAgentIdRef = useRef<string | null>(loadedAgentId);
  loadedAgentIdRef.current = loadedAgentId;
  const predSegmentsRef = useRef<LoadedPredSegment[]>(predSegments);
  predSegmentsRef.current = predSegments;
  const visitedPredsRef = useRef<Set<string>>(new Set());
  const prevChainRef = useRef<{
    rootKey: string;
    agentId: string;
    predecessorId?: string;
    isHandoffSuccessor: boolean;
    divider: "handoff" | "provider_switch";
    switchLabel?: string;
    createdAt?: string;
  } | null>(null);
  const chainGenRef = useRef(0);
  const predGenRef = useRef(0);
  const predFetchedForRef = useRef<string | null>(null);
  const legacyPredFetchedForRef = useRef<string | null>(null);
  const initialPredPendingRef = useRef(false);

  // Feel pass: click → transcript painted for a freshly opened agent (no-op unless perfStart ran).
  useEffect(() => {
    if (loaded && active) perfEndPainted("open-agent", agentId);
  }, [loaded, active, agentId]);

  // Reset handoff chain state only when switching to a different project/lane conversation.
  const chainRootRef = useRef(rootKey);
  useEffect(() => {
    if (chainRootRef.current === rootKey) return;
    chainRootRef.current = rootKey;
    chainGenRef.current++;
    predGenRef.current++;
    loadMoreReqIdRef.current++;
    loadingMoreRef.current = false;
    legacyPredReqIdRef.current++;
    predFetchedForRef.current = null;
    legacyPredFetchedForRef.current = null;
    initialPredPendingRef.current = false;
    visitedPredsRef.current = new Set([agentId]);
    prevChainRef.current = null;
    autoPageStateRef.current = { count: 0, lastSig: "" };
    entriesRef.current = [];
    predSegmentsRef.current = [];
    hasMoreRef.current = false;
    gapIdRef.current++;
    fillReqIdRef.current++;
    gapRef.current = null;
    fillingGapRef.current = false;
    loadedAgentIdRef.current = null;
    earliestCursor.current = null;
    earliestEpochRef.current = null;
    setPredSegments([]);
    setNextPredId(undefined);
    setEntries([]);
    setGap(null);
    setFillingGap(false);
    setGapError(null);
    setPredecessor(null);
    setLegacyPredError(null);
    setHasMore(false);
    setLoadingMore(false);
    setError(null);
    setOlderError(null);
    setLoaded(false);
    setLoadedAgentId(null);
  }, [rootKey, agentId]);

  // Walk backward through handoff and restart/provider-switch predecessors, quietly skipping empty/gone transcripts.
  const fetchNextPredSegment = useCallback(async (
    startId: string | undefined,
    predGen: number,
    root: HandoffAgentLike,
  ): Promise<{ segment: LoadedPredSegment | null; nextId: string | undefined; skipped: LoadedPredSegment[]; error?: string }> => {
    let cursorId = startId;
    const skipped: LoadedPredSegment[] = [];
    for (let hops = 0; hops < MAX_INITIAL_EMPTY_HOPS && cursorId; hops++) {
      if (predGen !== predGenRef.current) return { segment: null, nextId: undefined, skipped };
      if (visitedPredsRef.current.has(cursorId) || visitedPredsRef.current.size >= MAX_CHAIN_LENGTH) {
        return { segment: null, nextId: undefined, skipped };
      }
      visitedPredsRef.current.add(cursorId);
      const meta = await resolveSameLanePredMeta(root, cursorId);
      if (predGen !== predGenRef.current) return { segment: null, nextId: undefined, skipped };
      if (!meta || meta === "mismatch") {
        // Hard stop on project/lane mismatch or missing metadata (can't safely follow further).
        return { segment: null, nextId: undefined, skipped };
      }
      const prevLink = leadPredecessorLinkOf(meta);
      const nextId = prevLink?.id;
      const divider: "handoff" | "provider_switch" = prevLink?.kind === "provider_switch" ? "provider_switch" : "handoff";
      const segSwitchLabel = divider === "provider_switch" ? switchLabelOfRef.current?.(meta) : undefined;
      const isSucc = prevLink?.kind === "handoff";
      try {
        const t = await agentRef(cursorId).timeline.refetch({ direction: "tail", limit: 40, projection: "projected" });
        if (predGen !== predGenRef.current) return { segment: null, nextId: undefined, skipped };
        const parsed = extractTimelinePageEntries<Entry>(t);
        if (!parsed.ok) throw new Error(parsed.error);
        const tAny = t as any;
        const predEntries = coalesceReplies(parsed.entries).map((e) => ({ ...e, sourceAgentId: cursorId }));
        const hasOlder = hasMoreOf(tAny, 40);
        const startsAtBeginning = !hasOlder;
        const earliest = cursorFromPage(tAny, predEntries);
        if (segmentHasRealConversation(predEntries, isSucc, startsAtBeginning)) {
          return {
            segment: {
              agentId: cursorId,
              entries: predEntries,
              hasOlder,
              earliestCursor: earliest,
              startsAtBeginning,
              isHandoffSuccessor: isSucc,
              fallbackTimestamp: meta.createdAt,
              divider,
              switchLabel: segSwitchLabel,
            },
            nextId: nextId && !visitedPredsRef.current.has(nextId) ? nextId : undefined,
            skipped,
          };
        }
        // If this predecessor has older pages of its own (e.g. tail 40 were all backstage pings),
        // return it so the owner can still page into its real messages instead of skipping it blindly.
        if (hasOlder) {
          return {
            segment: {
              agentId: cursorId,
              entries: predEntries,
              hasOlder: true,
              earliestCursor: earliest,
              startsAtBeginning: false,
              isHandoffSuccessor: isSucc,
              fallbackTimestamp: meta.createdAt,
              divider,
              switchLabel: segSwitchLabel,
            },
            nextId: nextId && !visitedPredsRef.current.has(nextId) ? nextId : undefined,
            skipped,
          };
        }
      } catch (e) {
        if (predGen !== predGenRef.current) return { segment: null, nextId: undefined, skipped };
        // Gone/missing transcript (404): skip quietly and keep walking.
        // Transient/server error: preserve cursorId for explicit retry without looping or skipping.
        if (!(e instanceof RunnerRejectedError && e.status === 404)) {
          visitedPredsRef.current.delete(cursorId);
          return {
            segment: null,
            nextId: cursorId,
            skipped,
            error: e instanceof Error ? e.message : String(e),
          };
        }
      }
      cursorId = nextId && !visitedPredsRef.current.has(nextId) ? nextId : undefined;
    }
    return { segment: null, nextId: cursorId, skipped };
  }, []);

  // Load the nearest real predecessor segment once the live lead's timeline has reached its start.
  useEffect(() => {
    if (DEMO || !handoffChain || !rootAgent) return;
    if (!shouldFetchPredecessor({
      currentLoaded: loaded,
      currentLoadedMatchesAgent: loadedAgentId === agentId,
      currentHasMore: hasMore,
      hasError: Boolean(error || olderError),
    })) {
      return;
    }
    const directPred = leadPredecessorLinkOf(rootAgent)?.id;
    if (!directPred) return;
    if (predFetchedForRef.current === agentId) return;
    // Live handoff already preserved the previous lead's entries in predSegments.
    if (predSegmentsRef.current.some((s) => s.agentId === directPred)) {
      predFetchedForRef.current = agentId;
      return;
    }
    if (initialPredPendingRef.current) return;
    initialPredPendingRef.current = true;
    predFetchedForRef.current = agentId;
    const predGen = predGenRef.current;
    visitedPredsRef.current.add(agentId);
    void fetchNextPredSegment(directPred, predGen, rootAgent)
      .then(({ segment, nextId, error: predErr }) => {
        if (predGen !== predGenRef.current) return;
        if (segment) {
          setPredSegments((prev) => {
            if (prev.some((s) => s.agentId === segment.agentId)) return prev;
            const next = [segment, ...prev];
            predSegmentsRef.current = next;
            return next;
          });
        }
        setNextPredId(nextId);
        if (predErr) setOlderError(`Failed to load older messages: ${predErr}`);
      })
      .finally(() => {
        if (predGen === predGenRef.current) initialPredPendingRef.current = false;
      });
  }, [handoffChain, rootAgent, agentId, loaded, loadedAgentId, hasMore, error, olderError, fetchNextPredSegment]);

  // Legacy single-predecessor stitch (non-handoff provider switch / brainstorm restart).
  useEffect(() => {
    if (DEMO || handoffChain || !predecessorId || predecessorId === "start-brainstorm") {
      legacyPredReqIdRef.current++;
      legacyPredFetchedForRef.current = null;
      setPredecessor(null);
      setLegacyPredError(null);
      return;
    }
    const fetchKey = `${agentId}:${predecessorId}`;
    if (legacyPredFetchedForRef.current && legacyPredFetchedForRef.current !== fetchKey) {
      legacyPredReqIdRef.current++;
      legacyPredFetchedForRef.current = null;
      setPredecessor(null);
      setLegacyPredError(null);
    }
    if (!shouldFetchPredecessor({
      currentLoaded: loaded,
      currentLoadedMatchesAgent: loadedAgentId === agentId,
      currentHasMore: hasMore,
      hasError: Boolean(error),
    })) {
      return;
    }
    if (legacyPredFetchedForRef.current === fetchKey || legacyPredErrorRef.current?.fetchKey === fetchKey) return;
    legacyPredFetchedForRef.current = fetchKey;
    const reqId = ++legacyPredReqIdRef.current;
    const gen = chainGenRef.current;
    let alive = true;
    let settled = false;
    agentRef(predecessorId)
      .timeline.refetch({ direction: "tail", limit: 40, projection: "projected" })
      .then((t) => {
        if (!alive || currentAgentIdRef.current !== agentId || gen !== chainGenRef.current || legacyPredReqIdRef.current !== reqId) return;
        const parsed = extractTimelinePageEntries<Entry>(t);
        if (!parsed.ok) {
          settled = true;
          setLegacyPredError({ fetchKey, message: parsed.error });
          return;
        }
        settled = true;
        setLegacyPredError(null);
        const predEntries = coalesceReplies(parsed.entries);
        setPredecessor({ fetchKey, entries: predEntries.map((e) => ({ ...e, sourceAgentId: predecessorId })) });
      })
      .catch((e) => {
        if (!alive || currentAgentIdRef.current !== agentId || gen !== chainGenRef.current || legacyPredReqIdRef.current !== reqId) return;
        settled = true;
        setLegacyPredError({ fetchKey, message: e instanceof Error ? e.message : String(e) });
      });
    return () => {
      alive = false;
      legacyPredFetchedForRef.current = cleanupLegacyPredMarker(legacyPredFetchedForRef.current, fetchKey, settled);
    };
  }, [handoffChain, predecessorId, loaded, loadedAgentId, agentId, hasMore, error]);

  const currentLink = handoffChain && rootAgent ? leadPredecessorLinkOf(rootAgent) : undefined;
  const currentIsHandoffSuccessor = currentLink?.kind === "handoff";
  const currentDivider: "handoff" | "provider_switch" = currentLink?.kind === "provider_switch" ? "provider_switch" : "handoff";
  const currentStartsAtBeginning = loadedAgentId === agentId && !hasMore;
  const liveEntriesWithGap = useMemo<Entry[]>(() => {
    if (!gap) return entries;
    const gapRow: Entry = {
      item: { type: "timeline_gap", missedSeqs: gap.missedSeqs },
      ownerBoundary: true,
    };
    return [...entries, gapRow, ...gap.entries];
  }, [entries, gap]);
  const showPredSegments = shouldShowPredecessorSegments({
    currentLoaded: loaded,
    currentLoadedMatchesAgent: loadedAgentId === agentId,
    currentHasMore: hasMore,
    currentEntryCount: liveEntriesWithGap.length,
    hasError: Boolean(error),
  });
  const combinedEntries = useMemo<Entry[]>(() => {
    if (handoffChain) {
      const segs = showPredSegments
        ? predSegments.map((s) => ({
            agentId: s.agentId,
            entries: s.entries,
            isHandoffSuccessor: s.isHandoffSuccessor,
            startsAtBeginning: s.startsAtBeginning,
            fallbackTimestamp: s.fallbackTimestamp,
            divider: s.divider,
            switchLabel: s.switchLabel,
          }))
        : [];
      return joinHandoffSegments([
        ...segs,
        {
          agentId,
          entries: liveEntriesWithGap,
          isHandoffSuccessor: currentIsHandoffSuccessor,
          startsAtBeginning: currentStartsAtBeginning,
          fallbackTimestamp: rootAgent?.createdAt,
          divider: currentDivider,
          switchLabel: currentDivider === "provider_switch" ? switchLabel : undefined,
        },
      ]);
    }
    if (!predecessor || !currentStartsAtBeginning || predecessor.fetchKey !== `${agentId}:${predecessorId}`) {
      return liveEntriesWithGap;
    }
    const divider: Entry = { item: { type: "provider_switch", label: switchLabel || "new provider" }, seqStart: -1 };
    return [...predecessor.entries, divider, ...liveEntriesWithGap];
  }, [handoffChain, showPredSegments, predSegments, agentId, predecessorId, liveEntriesWithGap, currentIsHandoffSuccessor, currentStartsAtBeginning, currentDivider, switchLabel, rootAgent?.createdAt, predecessor]);

  useEffect(() => {
    if (agentId && loadedAgentId === agentId && (entries.length || gap?.entries.length)) {
      if (entries.length) noteTimelineOffers(agentId, entries);
      if (gap?.entries.length) noteTimelineOffers(agentId, gap.entries);
      noteAgentSeq(agentId, maxEntrySeq(gap?.entries.length ? gap.entries : entries));
    }
  }, [agentId, loadedAgentId, entries, gap]);

  useEffect(() => {
    if (agentId) void refreshDismissedCards(); // a card fired on another tab/device while this tab was open
  }, [agentId]);

  const clearGap = useCallback(() => {
    gapIdRef.current++;
    fillReqIdRef.current++;
    gapRef.current = null;
    fillingGapRef.current = false;
    setGap(null);
    setFillingGap(false);
    setGapError(null);
  }, []);

  const commitTailSnapshot = useCallback((
    targetAgentId: string,
    nextEntries: Entry[],
    nextCursor: any,
    nextEpoch: string | null,
    nextHasMore: boolean,
  ) => {
    if (targetAgentId !== currentAgentIdRef.current) return;
    const bounded = trimOldestEntries(nextEntries, MAX_TIMELINE_ENTRIES, nextCursor, nextEpoch, nextHasMore);
    entriesRef.current = bounded.entries;
    earliestCursor.current = bounded.cursor;
    earliestEpochRef.current = bounded.epoch;
    hasMoreRef.current = bounded.hasMore;
    loadedAgentIdRef.current = targetAgentId;
    lastSeq.current = maxEntrySeq(bounded.entries);
    setError(null);
    setEntries(bounded.entries);
    setHasMore(bounded.hasMore);
    setLoadedAgentId(targetAgentId);
    setLoaded(true);
  }, []);

  const commitGap = useCallback((nextGap: TimelineGap<Entry>, opts?: { trimFront?: boolean; replace?: boolean }) => {
    const prevGap = gapRef.current;
    const hadGap = Boolean(prevGap);
    const bounded = boundGapWindow({
      entries: entriesRef.current,
      cursor: earliestCursor.current,
      epoch: earliestEpochRef.current,
      hasMore: hasMoreRef.current,
      gap: nextGap,
      trimFront: opts?.trimFront,
    });
    if (bounded.entriesTrimmed) {
      entriesRef.current = bounded.entries;
      earliestCursor.current = bounded.cursor;
      earliestEpochRef.current = bounded.epoch;
      hasMoreRef.current = bounded.hasMore;
      setEntries(bounded.entries);
      setHasMore(bounded.hasMore);
    }
    gapRef.current = bounded.gap;
    lastSeq.current = maxEntrySeq(bounded.gap ? bounded.gap.entries : bounded.entries);
    setGap(bounded.gap);
    // Cleared, new, replaced, or anchor-moved gaps supersede any in-flight fill so retries can start immediately.
    if (!bounded.gap || !hadGap || opts?.replace || !sameGapAnchor(prevGap, bounded.gap)) {
      gapIdRef.current++;
      fillReqIdRef.current++;
      fillingGapRef.current = false;
      setFillingGap(false);
      setGapError(null);
    }
  }, []);

  const applyTailPage = useCallback(async (
    targetAgentId: string,
    tAny: any,
    reqId: number,
    gen: number,
    isAlive: () => boolean,
  ) => {
    const isAuthoritative = () =>
      isAuthoritativeTailResponse({
        alive: isAlive(),
        targetAgentId,
        currentAgentId: currentAgentIdRef.current,
        gen,
        currentGen: chainGenRef.current,
        reqId,
        latestReqId: tailReqIdRef.current,
      });
    if (!isAuthoritative()) return;
    const tailErr = timelinePageError(tAny);
    if (tailErr) {
      setError(tailErr);
      setLoaded(true);
      return;
    }
    const newEntries = coalesceReplies((tAny?.entries ?? []) as Entry[]);
    const nextCursor = cursorFromPage(tAny, newEntries);
    const nextEpoch = realEpochOf(tAny);
    const nextHasMore = hasMoreOf(tAny, 60);

    // First load for this agent (or after a live handoff reset): take the new tail directly.
    if (loadedAgentIdRef.current !== targetAgentId) {
      clearGap();
      if (nextHasMore && (predSegmentsRef.current.length > 0 || predFetchedForRef.current === targetAgentId || initialPredPendingRef.current)) {
        // Carried predecessor must not splice into (or stay stale behind) an incomplete current tail.
        // Invalidate obsolete chain requests & pending markers so a late predecessor response
        // cannot skip the direct predecessor, reorder segments, or stall reaching the start.
        predGenRef.current++;
        initialPredPendingRef.current = false;
        predSegmentsRef.current = [];
        predFetchedForRef.current = null;
        visitedPredsRef.current = new Set([targetAgentId]);
        setPredSegments([]);
        setNextPredId(undefined);
      }
      commitTailSnapshot(targetAgentId, newEntries, nextCursor, nextEpoch, nextHasMore);
      return;
    }

    // While a gap exists, merge incoming tail refreshes into the post-gap tail instead of wiping older rows.
    const existingGap = gapRef.current;
    if (existingGap) {
      if (earliestEpochRef.current && nextEpoch && earliestEpochRef.current !== nextEpoch) {
        clearGap();
        commitTailSnapshot(targetAgentId, newEntries, nextCursor, nextEpoch, nextHasMore);
        return;
      }
      if (newEntries.length === 0 && !nextHasMore) {
        clearGap();
        commitTailSnapshot(targetAgentId, newEntries, nextCursor, nextEpoch, nextHasMore);
        return;
      }
      const gapRes = mergeTailPage(existingGap.entries, newEntries, {
        prevCursor: existingGap.cursor,
        prevEpoch: existingGap.epoch,
        prevHasMore: existingGap.hasMore,
        nextCursor,
        nextEpoch,
        nextHasMore,
      });
      if (gapRes.kind === "keep") {
        setError(null);
        setLoaded(true);
        return;
      }
      if (gapRes.kind === "merge") {
        setError(null);
        setLoaded(true);
        commitGap({
          entries: gapRes.entries,
          cursor: gapRes.earliestCursor,
          epoch: gapRes.earliestEpoch,
          hasMore: gapRes.hasMore,
          missedSeqs: calcMissedSeqs(entriesRef.current, gapRes.entries, gapRes.earliestCursor),
        }, { trimFront: true });
        return;
      }
      if (gapRes.kind === "gap") {
        setError(null);
        setLoaded(true);
        commitGap({
          entries: newEntries,
          cursor: nextCursor,
          epoch: nextEpoch,
          hasMore: nextHasMore,
          missedSeqs: calcMissedSeqs(entriesRef.current, newEntries, nextCursor),
        }, { trimFront: true, replace: true });
        return;
      }
      // Rewind or diverged overlap relative to the gap tail: replace cleanly and clear the gap.
      clearGap();
      commitTailSnapshot(targetAgentId, newEntries, nextCursor, nextEpoch, nextHasMore);
      return;
    }

    const res = mergeTailPage(entriesRef.current, newEntries, {
      prevCursor: earliestCursor.current,
      prevEpoch: earliestEpochRef.current,
      prevHasMore: hasMoreRef.current,
      nextCursor,
      nextEpoch,
      nextHasMore,
    });
    if (res.kind === "keep") {
      setError(null);
      setLoaded(true);
      return;
    }
    if (res.kind === "replace" || res.kind === "merge") {
      clearGap();
      commitTailSnapshot(targetAgentId, res.entries, res.earliestCursor, res.earliestEpoch, res.hasMore);
      return;
    }

    // Gap between loaded entries and fetched tail: bridge it with bounded `before` fetches so no silent hole appears.
    // Even if the tail response claims `hasOlder: false`, probe once when sequence numbers are skipped so a stale
    // flag or non-timeline gap is resolved accurately instead of producing false adjacency.
    let bridge = newEntries;
    let bridgeCursor = nextCursor;
    let bridgeEpoch = nextEpoch;
    let bridgeHasMore = nextHasMore;
    const initialMissed = calcMissedSeqs(entriesRef.current, bridge, bridgeCursor);
    const commitUnbridgedGap = (gapErr: string | null) => {
      const missedSeqs = calcMissedSeqs(entriesRef.current, bridge, bridgeCursor);
      setError(null);
      setGapError(null);
      commitGap({
        entries: bridge,
        cursor: bridgeCursor,
        epoch: bridgeEpoch,
        hasMore: bridgeHasMore,
        missedSeqs,
      }, { trimFront: true });
      if (gapErr) setGapError(gapErr);
      setLoaded(true);
    };
    for (let step = 0; step < MAX_GAP_FILL_PAGES && (bridgeHasMore || (step === 0 && initialMissed > 0 && bridgeCursor != null)); step++) {
      let page: any;
      try {
        page = await runnerFetchTimeline(targetAgentId, { direction: "before", cursor: bridgeCursor ?? undefined, limit: 60 });
      } catch (e) {
        if (isAuthoritative()) {
          if (!bridgeHasMore && initialMissed > 0) {
            commitUnbridgedGap(String(e));
            return;
          }
          setError(String(e));
          setLoaded(true);
        }
        return;
      }
      if (!isAuthoritative()) return;
      const pageAny = page as any;
      const parsedBridge = extractTimelinePageEntries<Entry>(pageAny);
      if (!parsedBridge.ok) {
        if (!bridgeHasMore && initialMissed > 0) {
          commitUnbridgedGap(parsedBridge.error);
          return;
        }
        setError(parsedBridge.error);
        setLoaded(true);
        return;
      }
      const olderRaw = parsedBridge.entries;
      if (olderRaw.length === 0) {
        bridgeHasMore = false;
        break;
      }
      bridge = joinPages(coalesceReplies(olderRaw), bridge);
      bridgeCursor = cursorFromPage(pageAny, olderRaw);
      bridgeEpoch = realEpochOf(pageAny) ?? bridgeEpoch;
      bridgeHasMore = pageAny?.hasOlder ?? pageAny?.payload?.hasOlder ?? (olderRaw.length >= 60);

      const bridged = mergeTailPage(entriesRef.current, bridge, {
        prevCursor: earliestCursor.current,
        prevEpoch: earliestEpochRef.current,
        prevHasMore: hasMoreRef.current,
        nextCursor: bridgeCursor,
        nextEpoch: bridgeEpoch,
        nextHasMore: bridgeHasMore,
      });
      if (bridged.kind === "merge" || bridged.kind === "replace") {
        clearGap();
        commitTailSnapshot(targetAgentId, bridged.entries, bridged.earliestCursor, bridged.earliestEpoch, bridged.hasMore);
        return;
      }
    }

    const missedSeqs = calcMissedSeqs(entriesRef.current, bridge, bridgeCursor);
    // Only join directly when strictly contiguous (0 skipped sequence numbers).
    if (!bridgeHasMore && missedSeqs === 0) {
      clearGap();
      commitTailSnapshot(
        targetAgentId,
        joinPages(entriesRef.current, bridge),
        earliestCursor.current,
        earliestEpochRef.current,
        hasMoreRef.current,
      );
      return;
    }
    // Missing sequence numbers remain even if the server reported no older pages (or the gap exceeded the page cap):
    // keep the loaded older rows and show an explicit gap banner with the bounded post-gap tail.
    commitUnbridgedGap(!bridgeHasMore ? "Missed messages are not available from the server right now." : null);
  }, [clearGap, commitGap, commitTailSnapshot]);

  useEffect(() => {
    if (DEMO) {
      const demo = demoTimeline(agentId) as Entry[];
      entriesRef.current = demo;
      hasMoreRef.current = false;
      gapIdRef.current++;
      fillReqIdRef.current++;
      gapRef.current = null;
      fillingGapRef.current = false;
      loadedAgentIdRef.current = agentId;
      setEntries(demo);
      setGap(null);
      setFillingGap(false);
      setGapError(null);
      setHasMore(false);
      setLoaded(true);
      setLoadedAgentId(agentId);
      return;
    }
    let alive = true;
    const prev = prevChainRef.current;
    const nextLink = handoffChain && rootAgentRef.current ? leadPredecessorLinkOf(rootAgentRef.current) : undefined;
    const isLiveHandoff = Boolean(
      handoffChain &&
      prev &&
      prev.rootKey === rootKey &&
      prev.agentId !== agentId,
    );
    loadMoreReqIdRef.current++;
    loadingMoreRef.current = false;
    setLoadingMore(false);
    setError(null);
    setOlderError(null);
    setLegacyPredError(null);
    legacyPredReqIdRef.current++;
    if (isLiveHandoff && prev) {
      // Preserve the outgoing lead's visible entries only when it is the direct predecessor
      // with a clean loaded snapshot; never skip intervening leads or carry a gapped/empty segment.
      const carriedEntries = entriesRef.current;
      const carriedHasMore = hasMoreRef.current;
      const hadGap = Boolean(gapRef.current);
      const isDirectPrev = Boolean(nextLink?.id && nextLink.id === prev.agentId);
      const carriedCursor = earliestCursor.current;
      const canCarryPrev =
        isDirectPrev &&
        carriedEntries.length > 0 &&
        !hadGap &&
        (!carriedHasMore || Boolean(carriedCursor)) &&
        loadedAgentIdRef.current === prev.agentId;
      const carriedStartsAtBeginning = canCarryPrev && !carriedHasMore;
      if (canCarryPrev) {
        const carriedSeg: LoadedPredSegment = {
          agentId: prev.agentId,
          entries: carriedEntries.map((e) => ({ ...e, sourceAgentId: prev.agentId })),
          hasOlder: carriedHasMore,
          earliestCursor: carriedCursor,
          startsAtBeginning: carriedStartsAtBeginning,
          isHandoffSuccessor: prev.isHandoffSuccessor,
          fallbackTimestamp: prev.createdAt,
          divider: prev.divider,
          switchLabel: prev.switchLabel,
        };
        if (carriedHasMore) {
          // Outgoing lead is trimmed/incomplete: never leave older segments behind its missing prefix.
          // Keep only the trimmed outgoing tail, invalidate in-flight older-chain requests, and re-arm
          // nextPredId so paging walks back through this lead first and then into its own predecessor.
          predGenRef.current++;
          initialPredPendingRef.current = false;
          visitedPredsRef.current = new Set([agentId, prev.agentId]);
          predSegmentsRef.current = [carriedSeg];
          setPredSegments([carriedSeg]);
          setNextPredId(
            prev.predecessorId && prev.predecessorId !== prev.agentId && prev.predecessorId !== agentId
              ? prev.predecessorId
              : undefined,
          );
        } else {
          visitedPredsRef.current.add(prev.agentId);
          visitedPredsRef.current.add(agentId);
          if (!predSegmentsRef.current.some((s) => s.agentId === prev.agentId)) {
            predSegmentsRef.current = [...predSegmentsRef.current, carriedSeg];
          }
          setPredSegments((cur) => (cur.some((s) => s.agentId === prev.agentId) ? cur : [...cur, carriedSeg]));
        }
        predFetchedForRef.current = agentId;
      } else {
        chainGenRef.current++;
        predGenRef.current++;
        predFetchedForRef.current = null;
        initialPredPendingRef.current = false;
        visitedPredsRef.current = new Set([agentId]);
        predSegmentsRef.current = [];
        setPredSegments([]);
        setNextPredId(undefined);
      }
      entriesRef.current = [];
      hasMoreRef.current = false;
      gapIdRef.current++;
      fillReqIdRef.current++;
      gapRef.current = null;
      fillingGapRef.current = false;
      loadedAgentIdRef.current = null;
      earliestCursor.current = null;
      earliestEpochRef.current = null;
      setEntries([]);
      setGap(null);
      setFillingGap(false);
      setGapError(null);
      setHasMore(false);
      setLoadedAgentId(null);
      // Keep `loaded` true only when carrying the direct predecessor so no blank flash appears.
      if (!canCarryPrev) setLoaded(false);
    } else {
      gapIdRef.current++;
      fillReqIdRef.current++;
      gapRef.current = null;
      fillingGapRef.current = false;
      setGap(null);
      setFillingGap(false);
      setGapError(null);
      setLoaded(false);
      loadedAgentIdRef.current = null;
      setLoadedAgentId(null);
      autoPageStateRef.current = { count: 0, lastSig: "" };
      if (handoffChain) {
        chainGenRef.current++;
        predGenRef.current++;
        predFetchedForRef.current = null;
        initialPredPendingRef.current = false;
        visitedPredsRef.current = new Set([agentId]);
        predSegmentsRef.current = [];
        setPredSegments([]);
        setNextPredId(undefined);
      }
    }
    const nextDivider: "handoff" | "provider_switch" = nextLink?.kind === "provider_switch" ? "provider_switch" : "handoff";
    prevChainRef.current = {
      rootKey,
      agentId,
      predecessorId: nextLink?.id,
      isHandoffSuccessor: nextLink?.kind === "handoff",
      divider: nextDivider,
      switchLabel: nextDivider === "provider_switch" ? switchLabel : undefined,
      createdAt: rootAgentRef.current?.createdAt,
    };

    lastSeq.current = null; // other agent's seq must not judge this stream; load() sets the baseline
    let timer: ReturnType<typeof setTimeout> | null = null;
    const handle = agentRef(agentId);
    const gen = chainGenRef.current;

    const load = async () => {
      const reqId = ++tailReqIdRef.current;
      try {
        const t = await handle.timeline.refetch({ direction: "tail", limit: 60, projection: "projected" });
        await applyTailPage(agentId, t, reqId, gen, () => alive);
      } catch (e) {
        if (
          isAuthoritativeTailResponse({
            alive,
            targetAgentId: agentId,
            currentAgentId: currentAgentIdRef.current,
            gen,
            currentGen: chainGenRef.current,
            reqId,
            latestReqId: tailReqIdRef.current,
          })
        ) {
          setError(String(e));
          setLoaded(true);
        }
      }
    };

    // The live stream already folds into `entries` (mergeLiveItem), so a refetch per event only re-reads 60
    // entries the client has. soon() now runs for a seq gap (lost rows) or, debounced to a quiet stream, for
    // events that can't be verified; turn end refetches via the [agentId, status] effect below.
    const soon = (delay: number, debounce: boolean) => {
      if (!activeRef.current) {
        stale.current = true;
        return;
      }
      if (timer) {
        if (!debounce) return;
        clearTimeout(timer);
      }
      timer = setTimeout(() => {
        timer = null;
        load();
      }, delay);
    };

    reload.current = load;
    load();
    // Runner events carry no item: refetch on the leading edge, throttled (never a restarting debounce).
    const runnerRefresh = isRunnerId(agentId) ? createRefreshScheduler({ load, isActive: () => activeRef.current }) : null;
    runnerSched.current = runnerRefresh;
    const sub = handle.timeline.subscribe((ev: PaseoAgentTimelineEvent) => {
      if (ev.event.type === "timeline") {
        const item = ev.event.item;
        const seq = "seq" in ev ? ev.seq : undefined;
        const ts = "timestamp" in ev ? ev.timestamp : undefined;
        perfSendEvent(agentId, (item as any)?.type === "assistant_message");
        if (gapRef.current) {
          const nextGapEntries = mergeLiveItem(gapRef.current.entries, item, ts, seq, (ev.event as any).turnId);
          commitGap({ ...gapRef.current, entries: nextGapEntries }, { trimFront: true });
        } else {
          const nextLive = mergeLiveItem(entriesRef.current, item, ts, seq, (ev.event as any).turnId);
          const bounded = trimOldestEntries(nextLive, MAX_TIMELINE_ENTRIES, earliestCursor.current, earliestEpochRef.current, hasMoreRef.current);
          entriesRef.current = bounded.entries;
          earliestCursor.current = bounded.cursor;
          hasMoreRef.current = bounded.hasMore;
          setEntries(bounded.entries);
          if (bounded.trimmed) setHasMore(true);
        }
        const need = syncNeeded(lastSeq.current, seq);
        if (seq != null && (lastSeq.current == null || seq > lastSeq.current)) lastSeq.current = seq;
        if (need === "gap") soon(600, false);
        else if (need === "unverified") soon(2500, true);
      } else {
        // A turn lifecycle event is a real turn boundary: the next turn's text never rejoins this turn's reply.
        if (/^turn_(started|completed|failed|canceled)$/.test(String(ev.event.type))) {
          if (gapRef.current) {
            commitGap({ ...gapRef.current, entries: markTurnBoundary(gapRef.current.entries) });
          } else {
            const marked = markTurnBoundary(entriesRef.current);
            entriesRef.current = marked;
            setEntries(marked);
          }
        }
        if (runnerRefresh) {
          if (String(ev.event.type) === "runner-catchup") runnerRefresh.catchUp();
          else runnerRefresh.request();
        } else soon(2500, true);
      }
    });
    return () => {
      alive = false;
      if (timer) clearTimeout(timer);
      runnerRefresh?.dispose();
      runnerSched.current = null;
      if (typeof sub === "function") sub();
      else if (sub && typeof (sub as any).unsubscribe === "function") (sub as any).unsubscribe();
    };
  }, [agentId, applyTailPage, commitGap]);

  const statusRefetchedFor = useRef<{ agentId: string; status: string } | null>(null);
  useEffect(() => {
    if (DEMO) return;
    // The [agentId] effect already performs the initial fetch; only refetch when status actually transitions.
    const prev = statusRefetchedFor.current;
    if (!prev || prev.agentId !== agentId) {
      statusRefetchedFor.current = { agentId, status };
      return;
    }
    if (prev.status === status) return;
    statusRefetchedFor.current = { agentId, status };
    if (!activeRef.current) {
      stale.current = true;
      return;
    }
    let alive = true;
    const reqId = ++tailReqIdRef.current;
    const gen = chainGenRef.current;
    const targetAgentId = agentId;
    agentRef(targetAgentId)
      .timeline.refetch({ direction: "tail", limit: 60, projection: "projected" })
      .then((t) => applyTailPage(targetAgentId, t, reqId, gen, () => alive))
      .catch((e) => {
        if (
          isAuthoritativeTailResponse({
            alive,
            targetAgentId,
            currentAgentId: currentAgentIdRef.current,
            gen,
            currentGen: chainGenRef.current,
            reqId,
            latestReqId: tailReqIdRef.current,
          }) &&
          loadedAgentIdRef.current !== targetAgentId
        ) {
          setError(String(e));
          setLoaded(true);
        }
      });
    return () => {
      alive = false;
    };
  }, [agentId, status, applyTailPage]);

  useEffect(() => {
    if (!active) return;
    runnerSched.current?.activate();
    if (stale.current) {
      stale.current = false;
      reload.current();
    }
  }, [active]);

  const legacyFetchKey = !handoffChain && predecessorId && predecessorId !== "start-brainstorm" ? `${agentId}:${predecessorId}` : null;
  const hasLegacyPredRetry = Boolean(legacyFetchKey && legacyPredError?.fetchKey === legacyFetchKey);
  const totalHasMore = handoffChain
    ? hasMore || predSegments.some((s) => s.hasOlder) || Boolean(nextPredId)
    : hasMore || hasLegacyPredRetry;

  const loadMore = useCallback(async () => {
    if (DEMO || loadingMoreRef.current || !totalHasMore) return;
    const reqId = ++loadMoreReqIdRef.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    const gen = chainGenRef.current;
    const predGen = predGenRef.current;
    const targetAgentId = agentId;
    const isCurrentLoadMore = (opts?: { checkPredGen?: boolean; expectedCursor?: any; checkCursor?: boolean }) =>
      isAuthoritativeLoadMoreResponse({
        reqId,
        latestReqId: loadMoreReqIdRef.current,
        gen,
        currentGen: chainGenRef.current,
        ...(opts?.checkPredGen ? { predGen, currentPredGen: predGenRef.current } : {}),
        targetAgentId,
        currentAgentId: currentAgentIdRef.current,
        loadedAgentId: loadedAgentIdRef.current,
        expectedCursor: opts?.expectedCursor,
        currentCursor: earliestCursor.current,
        checkCursor: opts?.checkCursor,
      });
    try {
      // Priority 1: page older inside the live lead itself (avoids gaps before predecessors).
      if (hasMore) {
        const cursor = earliestCursor.current;
        if (!cursor) return;
        const t = await runnerFetchTimeline(targetAgentId, { direction: "before", cursor, limit: 60 });
        if (!isCurrentLoadMore({ expectedCursor: cursor, checkCursor: true })) return;
        const parsed = extractTimelinePageEntries<Entry>(t);
        if (!parsed.ok) {
          setOlderError(`Failed to load older messages: ${parsed.error}`);
          return;
        }
        const tAny = t as any;
        const older = parsed.entries;
        setOlderError(null);
        if (older.length > 0) {
          const joined = joinPages(coalesceReplies(older), entriesRef.current);
          const nextHasOlder = tAny.hasOlder ?? tAny.payload?.hasOlder ?? (older.length >= 60);
          entriesRef.current = joined;
          earliestCursor.current = cursorFromPage(tAny, older);
          earliestEpochRef.current = realEpochOf(tAny) ?? earliestEpochRef.current;
          hasMoreRef.current = nextHasOlder;
          setEntries(joined);
          setHasMore(nextHasOlder);
        } else {
          hasMoreRef.current = false;
          setHasMore(false);
        }
        return;
      }
      if (!handoffChain) {
        if (hasLegacyPredRetry && predecessorId && legacyFetchKey) {
          const legacyReqId = ++legacyPredReqIdRef.current;
          const t = await agentRef(predecessorId).timeline.refetch({ direction: "tail", limit: 40, projection: "projected" });
          if (!isCurrentLoadMore() || legacyPredReqIdRef.current !== legacyReqId) return;
          const parsed = extractTimelinePageEntries<Entry>(t);
          if (!parsed.ok) {
            setLegacyPredError({ fetchKey: legacyFetchKey, message: parsed.error });
            return;
          }
          legacyPredFetchedForRef.current = legacyFetchKey;
          setLegacyPredError(null);
          setOlderError(null);
          const predEntries = coalesceReplies(parsed.entries);
          setPredecessor({ fetchKey: legacyFetchKey, entries: predEntries.map((e) => ({ ...e, sourceAgentId: predecessorId })) });
        }
        return;
      }
      // Priority 2: page older inside the oldest loaded predecessor segment.
      const oldest = predSegmentsRef.current[0];
      if (oldest && oldest.hasOlder) {
        const predCursor = oldest.earliestCursor;
        if (!predCursor) return;
        const t = await runnerFetchTimeline(oldest.agentId, {
          direction: "before",
          cursor: predCursor,
          limit: 60,
        });
        if (!isCurrentLoadMore({ checkPredGen: true })) return;
        const liveOldest = predSegmentsRef.current[0];
        if (!liveOldest || liveOldest.agentId !== oldest.agentId || !sameTimelineCursor(liveOldest.earliestCursor, predCursor)) return;
        const parsed = extractTimelinePageEntries<Entry>(t);
        if (!parsed.ok) {
          setOlderError(`Failed to load older messages: ${parsed.error}`);
          return;
        }
        const tAny = t as any;
        const older = parsed.entries.map((e) => ({
          ...e,
          sourceAgentId: oldest.agentId,
        }));
        setOlderError(null);
        if (older.length > 0) {
          const nextCursor = cursorFromPage(tAny, older);
          const nextHasOlder = tAny.hasOlder ?? tAny.payload?.hasOlder ?? (older.length >= 60);
          setPredSegments((prev) => {
            const next = prev.map((seg, idx) =>
              idx === 0 && seg.agentId === oldest.agentId && sameTimelineCursor(seg.earliestCursor, predCursor)
                ? {
                    ...seg,
                    entries: joinPages(coalesceReplies(older), seg.entries),
                    earliestCursor: nextCursor,
                    hasOlder: nextHasOlder,
                    startsAtBeginning: !nextHasOlder,
                  }
                : seg,
            );
            predSegmentsRef.current = next;
            return next;
          });
        } else {
          setPredSegments((prev) => {
            const next = prev.map((seg, idx) =>
              idx === 0 && seg.agentId === oldest.agentId && sameTimelineCursor(seg.earliestCursor, predCursor)
                ? { ...seg, hasOlder: false, startsAtBeginning: true }
                : seg,
            );
            predSegmentsRef.current = next;
            return next;
          });
        }
        return;
      }
      // Priority 3: walk back to the next earlier lead in the handoff chain.
      if (nextPredId && rootAgentRef.current) {
        const { segment, nextId, error: predErr } = await fetchNextPredSegment(nextPredId, predGen, rootAgentRef.current);
        if (!isCurrentLoadMore({ checkPredGen: true })) return;
        if (predErr) {
          setNextPredId(nextId);
          setOlderError(`Failed to load older messages: ${predErr}`);
          return;
        }
        setOlderError(null);
        if (segment) {
          setPredSegments((prev) => {
            if (prev.some((s) => s.agentId === segment.agentId)) return prev;
            const next = [segment, ...prev];
            predSegmentsRef.current = next;
            return next;
          });
        }
        setNextPredId(nextId);
      }
    } catch (e) {
      if (loadMoreReqIdRef.current === reqId && gen === chainGenRef.current && currentAgentIdRef.current === targetAgentId) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!handoffChain && hasLegacyPredRetry && legacyFetchKey) {
          setLegacyPredError({ fetchKey: legacyFetchKey, message: msg });
        } else {
          setOlderError(`Failed to load older messages: ${msg}`);
        }
      }
    } finally {
      if (loadMoreReqIdRef.current === reqId) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [agentId, hasMore, totalHasMore, handoffChain, hasLegacyPredRetry, predecessorId, legacyFetchKey, nextPredId, fetchNextPredSegment]);

  // If the loaded window contains no owner-readable message (e.g. 60+ agent/server-started turns),
  // page back automatically with a firm cap and progress check, continuing into predecessor leads on handoff.
  useEffect(() => {
    if (DEMO || !autoPageForOwner || !loaded || loadedAgentId !== agentId || loadingMore || error || olderError || hasLegacyPredRetry || !totalHasMore) return;
    if (initialPredPendingRef.current) return;
    if (hasOwnerReadableMessage(combinedEntries)) return;
    const state = autoPageStateRef.current;
    if (state.count >= MAX_AUTO_PAGES) return;
    const oldest = predSegments[0];
    const sig = `${entries.length}|${hasMore}|${predSegments.length}|${oldest?.entries.length ?? 0}|${oldest?.hasOlder ?? false}|${nextPredId ?? ""}`;
    if (sig === state.lastSig) return;
    state.count++;
    state.lastSig = sig;
    void loadMore();
  }, [autoPageForOwner, loaded, loadedAgentId, agentId, loadingMore, error, olderError, hasLegacyPredRetry, totalHasMore, combinedEntries, entries.length, hasMore, predSegments, nextPredId, loadMore]);

  const fillGap = useCallback(async () => {
    if (DEMO || fillingGapRef.current || !gapRef.current) return;
    const startGap = gapRef.current;
    const startGapId = gapIdRef.current;
    const reqId = ++fillReqIdRef.current;
    fillingGapRef.current = true;
    setFillingGap(true);
    setGapError(null);
    const gen = chainGenRef.current;
    const targetAgentId = agentId;
    const isCurrentFill = () =>
      fillReqIdRef.current === reqId &&
      gen === chainGenRef.current &&
      loadedAgentIdRef.current === targetAgentId &&
      gapIdRef.current === startGapId &&
      sameGapAnchor(startGap, gapRef.current);
    try {
      const page = await runnerFetchTimeline(targetAgentId, {
        direction: "before",
        cursor: startGap.cursor ?? undefined,
        limit: 60,
      });
      if (!isCurrentFill()) return;
      const pageAny = page as any;
      const parsedGapPage = extractTimelinePageEntries<Entry>(pageAny);
      if (!parsedGapPage.ok) {
        setGapError(parsedGapPage.error);
        return;
      }
      const liveGap = gapRef.current;
      if (!liveGap) return;
      const olderRaw = parsedGapPage.entries;
      if (olderRaw.length === 0) {
        const missedSeqs = calcMissedSeqs(entriesRef.current, liveGap.entries, liveGap.cursor);
        if (missedSeqs === 0) {
          clearGap();
          commitTailSnapshot(
            targetAgentId,
            joinPages(entriesRef.current, liveGap.entries),
            earliestCursor.current,
            earliestEpochRef.current,
            hasMoreRef.current,
          );
          return;
        }
        setGapError("Missed messages are not available from the server right now.");
        return;
      }
      const nextGapEntries = joinPages(coalesceReplies(olderRaw), liveGap.entries);
      const nextCursor = cursorFromPage(pageAny, olderRaw);
      const nextEpoch = realEpochOf(pageAny) ?? liveGap.epoch;
      const nextHasMore = pageAny?.hasOlder ?? pageAny?.payload?.hasOlder ?? (olderRaw.length >= 60);
      const bridged = mergeTailPage(entriesRef.current, nextGapEntries, {
        prevCursor: earliestCursor.current,
        prevEpoch: earliestEpochRef.current,
        prevHasMore: hasMoreRef.current,
        nextCursor,
        nextEpoch,
        nextHasMore,
      });
      if (bridged.kind === "merge" || bridged.kind === "replace") {
        clearGap();
        commitTailSnapshot(targetAgentId, bridged.entries, bridged.earliestCursor, bridged.earliestEpoch, bridged.hasMore);
        return;
      }
      const missedSeqs = calcMissedSeqs(entriesRef.current, nextGapEntries, nextCursor);
      if (!nextHasMore && missedSeqs === 0) {
        clearGap();
        commitTailSnapshot(
          targetAgentId,
          joinPages(entriesRef.current, nextGapEntries),
          earliestCursor.current,
          earliestEpochRef.current,
          hasMoreRef.current,
        );
        return;
      }
      commitGap({
        entries: nextGapEntries,
        cursor: nextCursor,
        epoch: nextEpoch,
        hasMore: nextHasMore,
        missedSeqs,
      }, { trimFront: false });
      if (!nextHasMore) {
        setGapError("Reached the earliest available reply without closing the gap.");
      }
    } catch (e) {
      if (isCurrentFill()) {
        setGapError(String(e));
      }
    } finally {
      if (fillReqIdRef.current === reqId) {
        fillingGapRef.current = false;
        setFillingGap(false);
      }
    }
  }, [agentId, clearGap, commitGap, commitTailSnapshot]);

  const visibleError =
    error ??
    (olderError && totalHasMore ? olderError : null) ??
    (hasLegacyPredRetry && legacyPredError ? `Failed to load previous session: ${legacyPredError.message}` : null);
  return { entries: combinedEntries, error: visibleError, hasMore: totalHasMore, loadingMore, loadMore, loaded, fillGap, fillingGap, gapError };
}

export function useTimeline(agentId: string, status: string, active = true, predecessorId?: string, switchLabel?: string) {
  return useTimelineImpl(agentId, status, active, predecessorId, switchLabel);
}

export function useHandoffTimeline(agentId: string, status: string, active = true, predecessorId?: string, switchLabel?: string, handoffOpts?: TimelineHandoffOpts) {
  return useTimelineImpl(agentId, status, active, predecessorId, switchLabel, handoffOpts);
}

// ─── Shared ref-counted timeline feed for background chat-ask observers ──────
// Both `useCockpitAttention` (always mounted) and `BoringDecisionDesk` (mounted when Decide opens) watch live
// agent chats for unlogged `vs:decision` asks. Sharing one entry per agentId keeps opening Decide at 0 extra
// subscriptions and 0 extra HTTP fetches, with bounded concurrency on cold start and zero polling.
type SharedChatAskSnapshot = { entries: Entry[]; loaded: boolean; error: string | null };
type SharedChatAskEntry = {
  agentId: string;
  predecessorId?: string;
  status: string;
  refCount: number;
  baseEntries: Entry[];
  predEntries: Entry[];
  snapshot: SharedChatAskSnapshot;
  lastSeq: number | null;
  subs: Set<() => void>;
  timer: ReturnType<typeof setTimeout> | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  runnerRefresh: ReturnType<typeof createRefreshScheduler> | null;
  unsub: (() => void) | null;
  disposed: boolean;
  hasFetched: boolean;
};

const EMPTY_SHARED_SNAPSHOT: SharedChatAskSnapshot = { entries: [], loaded: false, error: null };
const sharedChatAsks = new Map<string, SharedChatAskEntry>();
const MAX_CONCURRENT_SHARED_FETCHES = 6;
// Keep unreferenced entries alive briefly across React branch switches (e.g. ShellV2 cockpit <-> Decide)
// so remounting observers reuses the existing subscription & cached snapshot with 0 extra fetches.
const SHARED_IDLE_TTL_MS = 10_000;
let sharedInFlight = 0;
const sharedFetchQueue: Array<() => Promise<void>> = [];

function enqueueSharedFetch(task: () => Promise<void>): void {
  sharedFetchQueue.push(task);
  drainSharedFetchQueue();
}

function drainSharedFetchQueue(): void {
  while (sharedInFlight < MAX_CONCURRENT_SHARED_FETCHES && sharedFetchQueue.length > 0) {
    const next = sharedFetchQueue.shift()!;
    sharedInFlight++;
    void next().finally(() => {
      sharedInFlight--;
      drainSharedFetchQueue();
    });
  }
}

function rebuildSharedSnapshot(entry: SharedChatAskEntry): void {
  const entries = entry.predEntries.length
    ? [...entry.predEntries, { item: { type: "provider_switch", label: "new provider" }, seqStart: -1 } as Entry, ...entry.baseEntries]
    : entry.baseEntries;
  entry.snapshot = { entries, loaded: entry.snapshot.loaded, error: entry.snapshot.error };
  for (const cb of entry.subs) cb();
}

function loadSharedChatAsk(entry: SharedChatAskEntry): Promise<void> {
  if (entry.disposed) return Promise.resolve();
  if (DEMO) {
    entry.baseEntries = demoTimeline(entry.agentId) as Entry[];
    entry.snapshot = { entries: entry.baseEntries, loaded: true, error: null };
    entry.hasFetched = true;
    rebuildSharedSnapshot(entry);
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    enqueueSharedFetch(async () => {
      if (entry.disposed) { resolve(); return; }
      try {
        const t = await agentRef(entry.agentId).timeline.refetch({ direction: "tail", limit: 60, projection: "projected" });
        if (entry.disposed) { resolve(); return; }
        if (t.error) {
          entry.snapshot = { ...entry.snapshot, error: String(t.error), loaded: true };
          for (const cb of entry.subs) cb();
        } else {
          const newEntries = coalesceReplies((t?.entries ?? []) as Entry[]);
          entry.baseEntries = newEntries;
          entry.lastSeq = maxEntrySeq(newEntries);
          entry.hasFetched = true;
          if (newEntries.length) {
            noteTimelineOffers(entry.agentId, newEntries);
            noteAgentSeq(entry.agentId, entry.lastSeq);
          }
          entry.snapshot = { ...entry.snapshot, error: null, loaded: true };
          rebuildSharedSnapshot(entry);
        }
      } catch (e) {
        if (!entry.disposed) {
          entry.snapshot = { ...entry.snapshot, error: String(e), loaded: true };
          for (const cb of entry.subs) cb();
        }
      }
      resolve();
    });
  });
}

function acquireSharedChatAsk(agentId: string, status: string, predecessorId?: string): SharedChatAskEntry {
  const existing = sharedChatAsks.get(agentId);
  if (existing && !existing.disposed) {
    if (existing.idleTimer) {
      clearTimeout(existing.idleTimer);
      existing.idleTimer = null;
    }
    existing.refCount++;
    if (existing.status !== status) {
      existing.status = status;
      if (existing.hasFetched) void loadSharedChatAsk(existing);
    }
    if (predecessorId && predecessorId !== existing.predecessorId && !DEMO) {
      existing.predecessorId = predecessorId;
      enqueueSharedFetch(async () => {
        if (existing.disposed || existing.predecessorId !== predecessorId) return;
        try {
          const t = await agentRef(predecessorId).timeline.refetch({ direction: "tail", limit: 40, projection: "projected" });
          if (existing.disposed || existing.predecessorId !== predecessorId) return;
          existing.predEntries = coalesceReplies((t.entries ?? []) as Entry[]).map((e) => ({ ...e, sourceAgentId: predecessorId }));
          rebuildSharedSnapshot(existing);
        } catch {
          // ignore predecessor fetch failure
        }
      });
    }
    return existing;
  }
  const entry: SharedChatAskEntry = {
    agentId,
    predecessorId,
    status,
    refCount: 1,
    baseEntries: [],
    predEntries: [],
    snapshot: EMPTY_SHARED_SNAPSHOT,
    lastSeq: null,
    subs: new Set(),
    timer: null,
    idleTimer: null,
    runnerRefresh: null,
    unsub: null,
    disposed: false,
    hasFetched: false,
  };
  sharedChatAsks.set(agentId, entry);
  void refreshDismissedCards();
  if (predecessorId && !DEMO) {
    enqueueSharedFetch(async () => {
      if (entry.disposed) return;
      try {
        const t = await agentRef(predecessorId).timeline.refetch({ direction: "tail", limit: 40, projection: "projected" });
        if (entry.disposed) return;
        entry.predEntries = coalesceReplies((t.entries ?? []) as Entry[]).map((e) => ({ ...e, sourceAgentId: predecessorId }));
        rebuildSharedSnapshot(entry);
      } catch {
        // ignore predecessor fetch failure
      }
    });
  }
  void loadSharedChatAsk(entry);
  if (!DEMO) {
    const handle = agentRef(agentId);
    const soon = (delay: number, debounce: boolean) => {
      if (entry.timer) {
        if (!debounce) return;
        clearTimeout(entry.timer);
      }
      entry.timer = setTimeout(() => {
        entry.timer = null;
        void loadSharedChatAsk(entry);
      }, delay);
    };
    const runnerRefresh = isRunnerId(agentId) ? createRefreshScheduler({ load: () => void loadSharedChatAsk(entry), isActive: () => !entry.disposed }) : null;
    entry.runnerRefresh = runnerRefresh;
    const sub = handle.timeline.subscribe((ev: PaseoAgentTimelineEvent) => {
      if (entry.disposed) return;
      if (ev.event.type === "timeline") {
        const item = ev.event.item;
        const seq = "seq" in ev ? ev.seq : undefined;
        const ts = "timestamp" in ev ? ev.timestamp : undefined;
        entry.baseEntries = mergeLiveItem(entry.baseEntries, item, ts, seq, (ev.event as any).turnId);
        const need = syncNeeded(entry.lastSeq, seq);
        if (seq != null && (entry.lastSeq == null || seq > entry.lastSeq)) entry.lastSeq = seq;
        rebuildSharedSnapshot(entry);
        if (need === "gap") soon(600, false);
        else if (need === "unverified") soon(2500, true);
      } else {
        if (/^turn_(started|completed|failed|canceled)$/.test(String(ev.event.type))) {
          entry.baseEntries = markTurnBoundary(entry.baseEntries);
          rebuildSharedSnapshot(entry);
        }
        if (runnerRefresh) {
          if (String(ev.event.type) === "runner-catchup") runnerRefresh.catchUp();
          else runnerRefresh.request();
        } else soon(2500, true);
      }
    });
    entry.unsub = () => {
      if (typeof sub === "function") sub();
      else if (sub && typeof (sub as any).unsubscribe === "function") (sub as any).unsubscribe();
    };
  }
  return entry;
}

function releaseSharedChatAsk(entry: SharedChatAskEntry): void {
  entry.refCount--;
  if (entry.refCount > 0 || entry.disposed) return;
  if (entry.idleTimer) clearTimeout(entry.idleTimer);
  entry.idleTimer = setTimeout(() => {
    entry.idleTimer = null;
    if (entry.refCount > 0 || entry.disposed) return;
    entry.disposed = true;
    if (entry.timer) clearTimeout(entry.timer);
    entry.runnerRefresh?.dispose();
    entry.unsub?.();
    if (sharedChatAsks.get(entry.agentId) === entry) sharedChatAsks.delete(entry.agentId);
  }, SHARED_IDLE_TTL_MS);
  (entry.idleTimer as { unref?: () => void }).unref?.();
}

/**
 * Shared ref-counted timeline hook for `InboxChatDecisions` observers.
 * Guarantees at most one subscription and one initial tail fetch per agentId across the whole app.
 */
export function useSharedChatAskTimeline(agentId: string, status: string, predecessorId?: string): SharedChatAskSnapshot {
  const entryRef = useRef<SharedChatAskEntry | null>(null);
  const [snap, setSnap] = useState<SharedChatAskSnapshot>(() => {
    const existing = sharedChatAsks.get(agentId);
    return existing && !existing.disposed ? existing.snapshot : EMPTY_SHARED_SNAPSHOT;
  });

  useEffect(() => {
    const entry = acquireSharedChatAsk(agentId, status, predecessorId);
    entryRef.current = entry;
    const onUpdate = () => setSnap(entry.snapshot);
    entry.subs.add(onUpdate);
    setSnap(entry.snapshot);
    return () => {
      entry.subs.delete(onUpdate);
      releaseSharedChatAsk(entry);
      if (entryRef.current === entry) entryRef.current = null;
    };
  }, [agentId, predecessorId]);

  useEffect(() => {
    const entry = entryRef.current;
    if (!entry || entry.agentId !== agentId || entry.disposed) return;
    if (entry.status !== status) {
      entry.status = status;
      if (entry.hasFetched) void loadSharedChatAsk(entry);
    }
  }, [agentId, status]);

  return snap;
}

// ─── PinnedTodo ───────────────────────────────────────────────────────────────

function PinnedTodo({ entry }: { entry: Entry }) {
  const [open, setOpen] = useState(false);
  const it = entry.item;
  const items: any[] = Array.isArray(it.items) ? it.items : [];
  const done = items.filter((t) => t.completed || t.status === "completed").length;
  const total = items.length;
  return (
    <div
      data-testid="tl-pinned-todo"
      className="tl-pinned-todo"
      onClick={() => setOpen((v) => !v)}
    >
      {open ? "▾" : "▸"} <span className="emoji-glyph">📋 </span>Plan / Tasks ({done}/{total})
      {open && (
        <div className="tl-pinned-todo-body">
          {items.map((t, i) => (
            <div key={i}>
              {t.completed || t.status === "completed" ? "☑" : t.status === "in_progress" ? "◐" : "☐"} {t.text}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ToolRunRow({
  run,
  agentId,
  entries,
  hasMore,
  onParkText,
  onRewound,
  latestReasoningEntry,
  compactOverlordChat,
  phoneChat,
  onOpenMsgMenu,
  assistantSpeaker,
  assistantMenuSpeaker,
  blips,
  selectedEntryKey,
  onSelectEntryKey,
  pendingJumpSeq,
  expanded,
  onToggle,
  onExpandForJump,
  openTools,
}: {
  run: Extract<ToolRunGroup<Entry>, { kind: "run" }>;
  agentId: string;
  entries?: Entry[];
  hasMore?: boolean;
  onParkText?: (text: string) => void;
  onRewound?: (e: Entry) => void;
  latestReasoningEntry?: Entry;
  compactOverlordChat?: boolean;
  phoneChat?: boolean;
  onOpenMsgMenu?: (req: PhoneMsgMenuRequest) => void;
  assistantSpeaker?: string;
  assistantMenuSpeaker?: string;
  blips: ReturnType<typeof recoveredBlips>;
  selectedEntryKey: string | null;
  onSelectEntryKey: (key: string) => void;
  pendingJumpSeq: number | null;
  expanded: boolean;
  onToggle: () => void;
  onExpandForJump: () => void;
  openTools: ReadonlySet<Entry>;
}) {
  const mock = useContext(MockChatContext);
  useEffect(() => {
    if (
      pendingJumpSeq != null &&
      run.entries.some((x, k) => (x.seqStart ?? run.startIndex + k) === pendingJumpSeq)
    ) {
      onExpandForJump();
    }
  }, [pendingJumpSeq, run]);
  const firstSeq = run.entries[0]?.seqStart ?? run.startIndex;
  const boring = useBoringTimeline();
  const tools = run.entries.filter(({ item }) => item?.type === "tool_call");
  const thinking = tools.length < run.count;
  const toolCount = `${tools.length} ${tools.length === 1 ? "tool" : "tools"}`;
  const compactSummary = thinking ? (tools.length ? `Thinking & ${toolCount}` : "Thinking") : toolCount;
  const toolSummary = mock ? toolRunSummary(run.entries, (x) => openTools.has(x)) : compactOverlordChat ? compactSummary : boring ? summarizeTools(tools.map((x) => x.item)) : run.label;
  const Toggle = compactOverlordChat ? "button" : "div";
  return (
    <>
      {!expanded && <i hidden data-tl-seq={firstSeq} />}
      <Toggle
        type={compactOverlordChat ? "button" : undefined}
        data-testid="tl-tool-run"
        data-vs-run={run.entries.map((x) => String(x.seqStart ?? x.timestamp ?? x.item?.callId ?? "").replace(/\s/g, "")).join(" ")}
        role={compactOverlordChat ? undefined : "button"}
        tabIndex={compactOverlordChat ? undefined : 0}
        aria-expanded={expanded}
        title={compactOverlordChat ? toolSummary : undefined}
        className="tl tl-tool tl-cursor"
        onClick={onToggle}
        onKeyDown={compactOverlordChat ? undefined : (ev) => {
          if (toolRunToggleKey(ev.key)) {
            ev.preventDefault();
            onToggle();
          }
        }}
      >
        {!mock && <><span aria-hidden="true" className="tl-cursor">{expanded ? "▾" : "▸"}</span>{" "}</>}
        {compactOverlordChat ? (
          <>
            <span className="boring-toolgroup-summary">{toolSummary}</span>
            {mock && <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>}
          </>
        ) : boring ? (
          <span className="boring-toolgroup-summary" data-testid="boring-toolgroup-summary">
            {run.entries.some((x) => isFailedTool(x.item, x.item?.detail ?? {})) ? null : <span className="bt-sum-ok" aria-label="all ok">✓ </span>}
            {toolSummary.split(" · ").map((seg, i) => (
              <Fragment key={i}>{i > 0 && " · "}{/ failed$/.test(seg) ? <span className="bt-sum-err">{seg}</span> : seg}</Fragment>
            ))}
          </span>
        ) : (
          <>
            <span className="tool-name">{run.count} tool calls</span>
            {run.truncatedNames && <span className="muted"> · {run.truncatedNames}</span>}
          </>
        )}
      </Toggle>
      {expanded &&
        run.entries.map((entry, k) => {
          const idx = run.startIndex + k;
          const key = String(entry.seqStart ?? idx);
          return (
            <Fragment key={key}>
              <i hidden data-tl-seq={entry.seqStart ?? idx} />
              <TimelineErrorBoundary fallbackLabel={`item #${idx}`}>
                <TimelineItem
                  e={entry}
                  agentId={agentId}
                  entries={entries}
                  hasMore={hasMore}
                  onParkText={onParkText}
                  onRewound={onRewound}
                  latestReasoning={entry === latestReasoningEntry}
                  toolOpen={openTools.has(entry)}
                  compactOverlordChat={compactOverlordChat}
                  phoneChat={phoneChat}
                  onOpenMsgMenu={onOpenMsgMenu}
                  assistantSpeaker={assistantSpeaker}
                  assistantMenuSpeaker={assistantMenuSpeaker}
                  blip={blips.get(entry) ?? null}
                  selected={!phoneChat && selectedEntryKey === key}
                  onSelect={phoneChat ? undefined : () => onSelectEntryKey(key)}
                />
              </TimelineErrorBoundary>
            </Fragment>
          );
        })}
    </>
  );
}

// ─── Timeline ─────────────────────────────────────────────────────────────────

function hasVsCalloutFence(text: string): boolean {
  return /vs:/i.test(text) && tokenizeMarkdown(text).some(
    (token) => token.type === "code_block" && (
      /^\s*vs:/i.test(token.lang) || /^\s*vs:/im.test(token.code) || hasLooksDone(token.code)
    ),
  );
}

function hasOwnerCallout(entry: Entry): boolean {
  return isOwnerCalloutEntry(entry, hasVsCalloutFence);
}

function backstageRuns(entries: Entry[], compactOverlordChat: boolean, openTools: ReadonlySet<Entry>): Map<Entry, BackstageRun> {
  return computeBackstageRuns(entries, compactOverlordChat, {
    hasVsFence: hasVsCalloutFence,
    isFailedTool,
    isOpenTool: (entry) => openTools.has(entry),
  });
}

type TimelineProps = {
  agentId: string;
  /** Stable conversation key across live lead handoffs so UI state & scroll hold without resetting. */
  conversationKey?: string;
  backstageEnabled?: boolean;
  compactOverlordChat?: boolean;
  /** Phone chat replaces the floating message action bar with a header ⋯ button and bottom sheet. */
  phoneChat?: boolean;
  /** Speaker label shown on assistant replies in compact/mock mode (defaults to "Overlord"). */
  assistantSpeaker?: string;
  /** Canonical project id used to scope live suite-progress rows in compact Agent Traffic. */
  trafficProjectId?: string;
  entries: Entry[];
  error: string | null;
  onParkText?: (text: string) => void;
  hasMore?: boolean;
  loadMore?: () => void;
  loadingMore?: boolean;
  onFillGap?: () => void;
  fillingGap?: boolean;
  gapError?: string | null;
  /** False until the first fetch for this agent finishes (drives the delayed skeleton). */
  loaded?: boolean;
  agentStatus?: string;
  agentTitle?: string | null;
  /** Set while the runner holds this agent's prompt for a free turn slot: how many same-provider prompts are in front. */
  queuedAhead?: number;
  /** Conference B2: the RiffBot's guest answers; each card sits in the thread by its time. */
  guestAsks?: CouncilAsk[];
};

function TransferredChatText({ text }: { text: string }) {
  const transfer = decodeChatTransfer(text);
  return <div>
    {transfer && <span className="vs-context-transfer"><SourceChatChip {...transfer} /></span>}
    {transfer?.body ?? text}
  </div>;
}

/** One Chat: what a verb, a reply chip or a one-send recipient did. Plain text, never markdown. */
const ReceiptLine = ({ receipt }: { receipt: OneChatReceipt }) => (
  <div className="tl one-chat-receipt" data-tone={receipt.tone} data-testid="one-chat-receipt"><time dateTime={receipt.ts}>{etClock(receipt.ts)}</time> {receipt.text}</div>
);

/** One Chat (idea-4599 M2): explicit owner-facing team-log FYI decision. Plain text, read-only, no controls. */
const ChatFyiLine = ({ entry, showLane, hubLaneId }: { entry: ChatFyiItem; showLane: boolean; hubLaneId: string }) => {
  const showTag = showLane && entry.lane && entry.lane.toLowerCase() !== hubLaneId.toLowerCase();
  return (
    <div
      className="tl one-chat-fyi"
      role="note"
      data-testid="one-chat-fyi"
      data-fyi-lane={entry.lane || undefined}
      data-moved={entry.movedFromLegacy ? "true" : undefined}
    >
      <time dateTime={entry.ts} title={etDateTime(entry.ts)}>{etClock(entry.ts)}</time>
      <span className="one-chat-fyi-badge">FYI</span>
      {showTag && <span className="one-chat-fyi-lane">{entry.lane}</span>}
      <span className="one-chat-fyi-text">{entry.text}</span>
    </div>
  );
};

export function Timeline({
  agentId,
  conversationKey,
  entries,
  error,
  onParkText,
  hasMore = false,
  loadMore = () => {},
  loadingMore = false,
  onFillGap,
  fillingGap = false,
  gapError = null,
  loaded = true,
  agentStatus,
  agentTitle,
  queuedAhead,
  guestAsks,
  backstageEnabled = false,
  compactOverlordChat = false,
  phoneChat = false,
  assistantSpeaker,
  trafficProjectId,
}: TimelineProps) {
  const scopeKey = conversationKey || agentId;
  const cleanedAgentTitle = agentTitle?.trim() ? cleanTitle(agentTitle) : "";
  const assistantMenuSpeaker = assistantSpeaker || cleanedAgentTitle || "Overlord";
  const [msgMenu, setMsgMenu] = useState<PhoneMsgMenuRequest | null>(null);
  useEffect(() => {
    setMsgMenu(null);
  }, [scopeKey]);
  const timelineRef = useRef<HTMLDivElement>(null);
  const colRef = useRef<HTMLDivElement>(null);
  usePaneGuard(colRef); // file-action menus/dialogs die with this pane, including CSS-hidden split drawers
  const pinned = useRef(true);
  const [isPinned, setIsPinned] = useState(true);
  const [cut, setCut] = useState<Entry | null>(null);
  const cutLen = useRef(0);
  // New turns after a rewind arrive past the cut; drop the cut so they show.
  useEffect(() => {
    if (cut && entries.length !== cutLen.current) setCut(null);
  }, [entries.length, cut]);
  useEffect(() => {
    setCut(null);
  }, [scopeKey]);
  const [selectedEntryKey, setSelectedEntryKey] = useState<string | null>(null);
  const [expandedRunKeys, setExpandedRunKeys] = useState<Set<string>>(() => new Set());
  const [expandedBackstage, setExpandedBackstage] = useState<Set<string>>(() => new Set());
  const pendingBackstageAnchorRef = useRef<{ key: string; offset: number } | null>(null);
  const backstageBasePadTopRef = useRef<number | null>(null);
  const backstageAddedPadRef = useRef(0);
  const backstageAnchorKeyRef = useRef<string | null>(null);
  const clearBackstageAnchor = (el: HTMLDivElement | null) => {
    if (el?.dataset.backstageAnchored) {
      delete el.dataset.backstageAnchored;
      el.style.justifyContent = "";
      el.style.paddingTop = "";
    }
    backstageBasePadTopRef.current = null;
    backstageAddedPadRef.current = 0;
    backstageAnchorKeyRef.current = null;
  };
  const releaseBackstageAnchorIfOutgrown = (el: HTMLDivElement, allowTrim = false) => {
    if (!el.dataset.backstageAnchored) return;
    const added = backstageAddedPadRef.current;
    const unpaddedHeight = el.scrollHeight - added;
    if (unpaddedHeight > el.clientHeight && el.scrollTop >= added) {
      const prevTop = el.scrollTop;
      clearBackstageAnchor(el);
      el.scrollTop = Math.max(0, prevTop - added);
      return;
    }
    if (allowTrim && unpaddedHeight > el.clientHeight && el.scrollTop === 0 && added > 0 && backstageAnchorKeyRef.current) {
      const btn = Array.from(el.querySelectorAll<HTMLElement>("[data-backstage-key]"))
        .find((node) => node.dataset.backstageKey === backstageAnchorKeyRef.current);
      if (btn) {
        const btnBottom = btn.getBoundingClientRect().bottom - el.getBoundingClientRect().top;
        if (btnBottom > el.clientHeight) {
          const trim = Math.min(added, btnBottom - el.clientHeight);
          const nextAdded = added - trim;
          if (nextAdded <= 0) clearBackstageAnchor(el);
          else {
            const basePad = backstageBasePadTopRef.current ?? 0;
            backstageAddedPadRef.current = nextAdded;
            el.style.paddingTop = `${basePad + nextAdded}px`;
          }
          const afterBottom = btn.getBoundingClientRect().bottom - el.getBoundingClientRect().top;
          if (afterBottom > el.clientHeight) el.scrollTop += afterBottom - el.clientHeight;
        }
      }
    }
  };
  useEffect(() => {
    clearBackstageAnchor(timelineRef.current);
    setExpandedBackstage(new Set());
  }, [scopeKey]);
  useLayoutEffect(() => {
    const anchor = pendingBackstageAnchorRef.current;
    const el = timelineRef.current;
    if (!anchor || !el) return;
    pendingBackstageAnchorRef.current = null;
    // Clear any previous synthetic anchor styles before measuring so old styles never carry across toggles.
    const prevAdded = el.dataset.backstageAnchored ? backstageAddedPadRef.current : 0;
    const prevScrollTop = el.scrollTop;
    clearBackstageAnchor(el);
    if (prevAdded > 0) el.scrollTop = Math.max(0, prevScrollTop - prevAdded);
    const btn = Array.from(el.querySelectorAll<HTMLElement>("[data-backstage-key]"))
      .find((node) => node.dataset.backstageKey === anchor.key);
    if (expandedBackstage.size === 0) {
      if (el.scrollHeight <= el.clientHeight) {
        el.scrollTop = 0;
      } else if (btn) {
        const nextTop = btn.getBoundingClientRect().top - el.getBoundingClientRect().top;
        el.scrollTop = Math.max(0, el.scrollTop + (nextTop - anchor.offset));
      }
    } else if (btn) {
      const nextTop = btn.getBoundingClientRect().top - el.getBoundingClientRect().top;
      const targetScroll = el.scrollTop + (nextTop - anchor.offset);
      if (targetScroll >= 0) {
        el.scrollTop = targetScroll;
      } else {
        // Short bottom-aligned timelines cannot scroll negative; switch to flex-start and pad the top to keep the toggle pinned.
        const basePad = parseFloat(getComputedStyle(el).paddingTop) || 0;
        el.style.justifyContent = "flex-start";
        el.style.paddingTop = `${basePad}px`;
        el.scrollTop = 0;
        const topFromStart = btn.getBoundingClientRect().top - el.getBoundingClientRect().top;
        const neededPad = Math.max(0, anchor.offset - topFromStart);
        if (neededPad > 0) {
          el.dataset.backstageAnchored = "1";
          el.style.paddingTop = `${basePad + neededPad}px`;
          backstageBasePadTopRef.current = basePad;
          backstageAddedPadRef.current = neededPad;
          backstageAnchorKeyRef.current = anchor.key;
        } else {
          el.style.justifyContent = "";
          el.style.paddingTop = "";
        }
      }
    }
    const added = el.dataset.backstageAnchored ? backstageAddedPadRef.current : 0;
    const unpaddedGap = el.scrollHeight - added - el.scrollTop - el.clientHeight;
    const actualGap = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = added > 0 ? actualGap < 60 : unpaddedGap < 60;
    pinned.current = added > 0 ? false : near;
    setIsPinned((p) => (p === near ? p : near));
  }, [expandedBackstage]);
  const [agentTrafficOpen, setAgentTrafficOpen] = useState(false);
  const mock = useContext(MockChatContext);
  const mockOn = mock !== null;
  const trafficList = useRef<HTMLDivElement>(null);
  const [filter, setFilter] = useState<TimelineFilter>("all");
  const [barOpen, setBarOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchLocation[]>([]);
  const [hitIdx, setHitIdx] = useState(-1);
  const [searching, setSearching] = useState(false);
  const [barMsg, setBarMsg] = useState("");
  const [prompts, setPrompts] = useState<TimelinePrompt[]>([]);
  const [promptsOpen, setPromptsOpen] = useState(false);
  const curSeq = useRef<number | null>(null);
  const reqId = useRef(0);
  const [pendingJump, setPendingJump] = useState<{ seq: number } | null>(null);
  const [collapseTools] = usePref("chat.collapseToolCalls");
  const base = cut ? truncateAfter(entries, cut) : entries;
  const filtered = useMemo(() => filterEntries(base, filter), [base, filter]);
  const openTools = useMemo(() => openToolEntries(entries, agentStatus), [entries, agentStatus]);
  const backstage = useMemo(() => {
    if (!backstageEnabled) return null;
    const runs = backstageRuns(base, compactOverlordChat, openTools);
    if (compactOverlordChat) {
      for (const entry of runs.keys()) {
        if (agentTrafficSender(entry)) runs.delete(entry);
      }
    }
    if (mockOn) unfoldMixedWork(base, runs);
    return runs;
  }, [backstageEnabled, base, compactOverlordChat, openTools, mockOn]);
  const shown = useMemo(() => groupToolRuns(filtered, compactOverlordChat || collapseTools, undefined,
    backstage ? (a, b) => backstage.get(a) === backstage.get(b) : undefined,
    compactOverlordChat,
    mockOn,
  ), [filtered, collapseTools, backstage, compactOverlordChat, mockOn]);
  const agentTraffic = shown.flatMap((row, index) =>
    compactOverlordChat && row.kind === "entry" && agentTrafficSender(row.entry) ? [index] : [],
  );
  const agentTrafficRows = new Set(agentTraffic);
  const baseIndexMap = useMemo(() => {
    if (!backstageEnabled || !compactOverlordChat) return null;
    const map = new Map<Entry, number>();
    base.forEach((entry, idx) => map.set(entry, idx));
    return map;
  }, [backstageEnabled, compactOverlordChat, base]);
  const backstageRows = new Map<BackstageRun, { first: number; last: number }>();
  shown.forEach((row, index) => {
    const run = backstage?.get(row.kind === "run" ? row.entries[0] : row.entry);
    if (!run) return;
    const rows = backstageRows.get(run);
    if (rows) rows.last = index;
    else backstageRows.set(run, { first: index, last: index });
  });
  const dismissed = useSyncExternalStore(subscribeDismissed, dismissedVersion);
  const openDecisions = useOpenDecisions();
  const decisionsKnown = useDecisionKnown();
  const proposalTeam = findPinForAgent(agentId)?.squad.id;
  const slots = useMemo(() => indexProposalSlots(proposalTeam ? shown.flatMap(row => {
    if (row.kind !== "entry" || row.entry.item?.type !== "assistant_message" || typeof row.entry.item.text !== "string") return [];
    const run = backstage?.get(row.entry);
    if (run && !expandedBackstage.has(run.key)) return [];
    const { text } = row.entry.item;
    if (!text.includes("prop-")) return [];
    return proposalSlots(tokenizeMarkdown(text), agentId, row.entry, proposalTeam);
  }) : []), [proposalTeam, shown, backstage, expandedBackstage, agentId, dismissed]);
  const role = useDeviceRole();
  const readOnly = useLocalReadOnly();
  const canDecide = role === "owner" && !readOnly;
  const isReadOnlyViewer = (role === "owner" && readOnly) || role === "read-only";
  const suiteFeed = useSuiteProgress({
    enabled: compactOverlordChat && role === "owner" && !!trafficProjectId,
    projectId: trafficProjectId,
  });
  const trafficSuiteItems = useMemo(
    () => (compactOverlordChat && trafficProjectId ? selectProjectSuiteProgress(suiteFeed.items, trafficProjectId) : []),
    [compactOverlordChat, trafficProjectId, suiteFeed.items],
  );
  const hasTraffic = agentTraffic.length > 0 || trafficSuiteItems.length > 0;
  const [retainedWaiversState, setRetainedWaiversState] = useState<{
    scope: string;
    map: ReadonlyMap<string, { item: DecisionItem; outcome: RetainedWaiverOutcome }>;
  }>(() => ({ scope: scopeKey, map: new Map() }));
  const retainedWaivers = useMemo(
    () => (retainedWaiversState.scope === scopeKey ? retainedWaiversState.map : new Map<string, { item: DecisionItem; outcome: RetainedWaiverOutcome }>()),
    [retainedWaiversState, scopeKey],
  );
  const hasCandidateWaiverId = useMemo(() => shown.some((row) => {
    if (row.kind !== "entry" || row.entry.item?.type !== "assistant_message" || typeof row.entry.item.text !== "string") return false;
    return row.entry.item.text.includes("ny-") && extractWaiverCardIds(row.entry.item.text).length > 0;
  }), [shown]);
  useEffect(() => {
    if (canDecide && hasCandidateWaiverId) void refreshDecisions();
  }, [canDecide, hasCandidateWaiverId, scopeKey]);
  const liveWaiverMap = useMemo(
    () => (canDecide ? indexOpenWaiverDecisions(openDecisions, proposalTeam) : new Map<string, DecisionItem>()),
    [canDecide, openDecisions, proposalTeam],
  );
  const waiverByEntry = useMemo(() => {
    const out = new Map<Entry, DecisionItem[]>();
    if (!canDecide) return out;
    if (liveWaiverMap.size === 0 && retainedWaivers.size === 0) return out;
    const claimed = new Set<string>();
    for (const row of shown) {
      if (row.kind !== "entry" || row.entry.item?.type !== "assistant_message" || typeof row.entry.item.text !== "string") continue;
      // Match proposalSlots: skip messages inside folded backstage runs so hidden messages never claim ownership.
      const run = backstage?.get(row.entry);
      if (run && !expandedBackstage.has(run.key)) continue;
      const text = row.entry.item.text;
      if (!text.includes("ny-")) continue;
      const ids = extractWaiverCardIds(text);
      for (const id of ids) {
        if (claimed.has(id)) continue;
        const item = liveWaiverMap.get(id) ?? retainedWaivers.get(id)?.item;
        if (!item) continue;
        claimed.add(id);
        const list = out.get(row.entry) ?? [];
        list.push(item);
        out.set(row.entry, list);
      }
    }
    return out;
  }, [canDecide, openDecisions, retainedWaivers, proposalTeam, shown, backstage, expandedBackstage]);
  const readOnlyWaiverEntries = useMemo(() => {
    const out = new Set<Entry>();
    if (!isReadOnlyViewer) return out;
    const claimed = new Set<string>();
    for (const row of shown) {
      if (row.kind !== "entry" || row.entry.item?.type !== "assistant_message" || typeof row.entry.item.text !== "string") continue;
      const run = backstage?.get(row.entry);
      if (run && !expandedBackstage.has(run.key)) continue;
      const text = row.entry.item.text;
      if (!text.includes("ny-")) continue;
      const ids = extractWaiverCardIds(text).filter((id) => !claimed.has(id));
      if (ids.length === 0) continue;
      for (const id of ids) claimed.add(id);
      out.add(row.entry);
    }
    return out;
  }, [isReadOnlyViewer, shown, backstage, expandedBackstage]);
  const hasWaiverCard = waiverByEntry.size > 0 || readOnlyWaiverEntries.size > 0;
  const [openChips, setOpenChips] = useState<ReadonlyMap<string, string>>(() => new Map());
  const setChip = (message: string, id?: string) => setOpenChips(previous => {
    const next = new Map(previous);
    for (const [key, owner] of next) if (owner === message) next.delete(key);
    if (id) next.set(id, message);
    return next;
  });
  const blips = useMemo(() => recoveredBlips(base, agentStatus, formatToolError), [base, agentStatus]);
  const rowTimes = useMemo(() => shown.map((r) => Date.parse((r.kind === "run" ? r.entries[0]?.timestamp : r.entry.timestamp) ?? "")), [shown]);
  const guestSlots = useMemo(() => placeGuests(rowTimes, guestAsks ?? []), [rowTimes, guestAsks]);
  const receipts = useOneChatReceipts(agentId, compactOverlordChat);
  const receiptSlots = useMemo(() => placeGuests(rowTimes, receipts), [rowTimes, receipts]);
  const fyiPin = findPinForAgent(agentId);
  const fyiScope = useMemo(
    () => resolveChatFyiScope({
      compactOverlordChat,
      agentId,
      pin: fyiPin,
      isHub: Boolean(fyiPin && isHubPin(fyiPin)),
    }),
    [compactOverlordChat, agentId, fyiPin?.squad.id, fyiPin?.lane.id, fyiPin?.lead?.agent.id, fyiPin?.brainstorm?.agent.id, fyiPin ? isHubPin(fyiPin) : false],
  );
  const rawFyiEntries = useOneChatFyi(fyiScope, `${entries.length}:${agentStatus ?? ""}`);
  const fyiEntries = useMemo(
    () => clipChatFyiToTimelineWindow(rawFyiEntries, rowTimes, Boolean(hasMore)),
    [rawFyiEntries, rowTimes, hasMore],
  );
  const fyiSlots = useMemo(() => placeGuests(rowTimes, fyiEntries), [rowTimes, fyiEntries]);
  const slowFirstLoad = useDelayedBusy(!loaded && entries.length === 0);
  const slowMore = useDelayedBusy(loadingMore);
  const slowSearch = useDelayedBusy(searching);
  const pinnedTodo = findPinnedTodo(filtered);

  const allPending = useSyncExternalStore(subscribePending, getPending);
  const pendingHere = pendingFor(allPending, agentId);
  // Drop optimistic bubbles once the daemon's own user_message entry has arrived (no duplicate).
  // Filter to the current live lead so an identical older message from a predecessor never swallows a fresh send.
  const liveEntriesForMatch = entries.filter((entry) => (!entry.sourceAgentId || entry.sourceAgentId === agentId) && (!compactOverlordChat || !agentTrafficSender(entry)));
  const matches = reconcile(pendingHere, liveEntriesForMatch);
  const covered = matches.map((m) => m.id);
  const visiblePending = pendingHere.filter((p) => !covered.includes(p.id));
  const pendingSig = visiblePending.map((p) => `${p.id}:${p.state}`).join(",");
  useEffect(() => {
    dropMatched(matches);
  }, [covered.join(",")]);
  const lastEntry = entries[entries.length - 1];
  // A reply that grows behind a trailing thought row must still re-pin the scroll: include the last assistant message.
  let lastReply: any;
  for (let i = entries.length - 1; i >= 0 && i >= entries.length - 50; i--) if (entries[i].item?.type === "assistant_message") { lastReply = entries[i]; break; }
  const tailSig = [
    String(lastReply?.item?.text ?? "").length,
    lastReply?.seqEnd,
    entries.length,
    lastEntry?.seqStart,
    lastEntry?.item?.type,
    lastEntry?.item?.status,
    reasoningText(lastEntry?.item).length || String(lastEntry?.item?.text ?? "").length,
    JSON.stringify(lastEntry?.item?.detail ?? "").length,
    pendingHere.length,
    queuedAhead,
    guestAsks?.length ?? 0,
    receipts.at(-1)?.id, // not the count: that stops growing at the cap
    fyiEntries.at(-1)?.id,
  ].join("|");
  const seenHeight = useRef(0);
  const pendingPrependRef = useRef<{ scrollHeight: number; scrollTop: number; firstKey: string } | null>(null);
  const pendingGapScrollRef = useRef<{ scrollHeight: number; scrollTop: number; adjust: boolean } | null>(null);
  const handoffSpotRef = useRef<ChatScrollSpot>(null);
  const prevScrollAgentRef = useRef(agentId);
  const prevScrollScopeRef = useRef(scopeKey);
  const seenPendingRef = useRef<{ scope: string; states: Map<string, string> }>({ scope: scopeKey, states: new Map() });
  const pendingRevealRef = useRef<Set<string>>(new Set());
  const entryIdentity = (e: Entry | undefined, fallback: number | string = "none") =>
    e ? (e.sourceAgentId ? `${e.sourceAgentId}:${e.seqStart ?? fallback}:${e.item?.type ?? ""}` : `${e.seqStart ?? fallback}:${e.item?.type ?? ""}`) : "none";
  const firstEntryKey = entryIdentity(entries[0], 0);
  const revealPendingNow = (el: HTMLDivElement) => {
    pendingRevealRef.current.clear();
    pendingPrependRef.current = null;
    clearBackstageAnchor(el);
    pinned.current = true;
    setIsPinned((p) => (p ? p : true));
    seenHeight.current = el.clientHeight;
    el.scrollTop = el.scrollHeight;
  };
  const stickToBottom = () => {
    const el = timelineRef.current;
    if (!el || !el.offsetParent) return;
    const prevHeight = seenHeight.current;
    const shrunk = prevHeight > 0 && el.clientHeight < prevHeight;
    seenHeight.current = el.clientHeight;
    if (pendingRevealRef.current.size > 0) {
      revealPendingNow(el);
      return;
    }
    if (pendingPrependRef.current) return;
    if (el.dataset.backstageAnchored) {
      releaseBackstageAnchorIfOutgrown(el, shrunk);
      if (el.dataset.backstageAnchored) {
        const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
        if (gap >= 60) setIsPinned((p) => (p ? false : p));
        return;
      }
    }
    if (pinned.current) el.scrollTop = el.scrollHeight;
  };
  useLayoutEffect(() => {
    const el = timelineRef.current;
    if (!el) return;
    const prep = pendingPrependRef.current;
    if (prep && prep.firstKey !== firstEntryKey) {
      const delta = el.scrollHeight - prep.scrollHeight;
      el.scrollTop = prep.scrollTop + delta;
      pendingPrependRef.current = null;
      return;
    }
    const gapPrep = pendingGapScrollRef.current;
    if (gapPrep && el.scrollHeight !== gapPrep.scrollHeight) {
      if (gapPrep.adjust) {
        el.scrollTop = gapPrep.scrollTop + (el.scrollHeight - gapPrep.scrollHeight);
      }
      pendingGapScrollRef.current = null;
      return;
    }
    if (handoffSpotRef.current) {
      restoreChatSpot(el, handoffSpotRef.current);
      handoffSpotRef.current = null;
      return;
    }
    stickToBottom();
  }, [tailSig, firstEntryKey]);
  // Always reveal the user's own new pending or newly failed send, even if scrolled up.
  useLayoutEffect(() => {
    if (seenPendingRef.current.scope !== scopeKey) {
      seenPendingRef.current = { scope: scopeKey, states: new Map(visiblePending.map((p) => [p.id, p.state])) };
      pendingRevealRef.current.clear();
      return;
    }
    const prev = seenPendingRef.current.states;
    const liveIds = new Set(visiblePending.map((p) => p.id));
    for (const id of pendingRevealRef.current) {
      if (!liveIds.has(id)) pendingRevealRef.current.delete(id);
    }
    const toReveal = visiblePending.filter((p) => {
      const was = prev.get(p.id);
      return was === undefined || (was !== "failed" && p.state === "failed");
    });
    seenPendingRef.current.states = new Map(visiblePending.map((p) => [p.id, p.state]));
    if (toReveal.length === 0) return;
    for (const p of toReveal) pendingRevealRef.current.add(p.id);
    const el = timelineRef.current;
    if (!el || !el.offsetParent) return;
    revealPendingNow(el);
  }, [scopeKey, pendingSig]);
  // Live handoff within the same conversation: snapshot scroll spot before the new lead's rows settle.
  useLayoutEffect(() => {
    if (prevScrollScopeRef.current !== scopeKey) {
      prevScrollScopeRef.current = scopeKey;
      prevScrollAgentRef.current = agentId;
      handoffSpotRef.current = null;
      pendingPrependRef.current = null;
      pendingGapScrollRef.current = null;
      return;
    }
    if (prevScrollAgentRef.current !== agentId) {
      prevScrollAgentRef.current = agentId;
      const el = timelineRef.current;
      if (el && !pinned.current) handoffSpotRef.current = readChatSpot(el);
    }
  }, [agentId, scopeKey]);
  // Clear a pending prepend anchor if loading finishes without prepending new rows,
  // and snapshot scrollTop if an auto-page started while the reader is scrolled up.
  const wasLoadingMore = useRef(false);
  useLayoutEffect(() => {
    if (loadingMore && !wasLoadingMore.current && !pendingPrependRef.current && !pinned.current) {
      const el = timelineRef.current;
      if (el) {
        pendingPrependRef.current = {
          scrollHeight: el.scrollHeight,
          scrollTop: el.scrollTop,
          firstKey: firstEntryKey,
        };
      }
    }
    wasLoadingMore.current = loadingMore;
  }, [loadingMore, firstEntryKey]);
  useEffect(() => {
    if (!loadingMore && pendingPrependRef.current) {
      pendingPrependRef.current = null;
    }
  }, [loadingMore]);
  useEffect(() => {
    if (!fillingGap && pendingGapScrollRef.current) {
      pendingGapScrollRef.current = null;
    }
  }, [fillingGap]);
  // Rows grow without the entry list changing (images, expanding thoughts, markdown): follow while pinned.
  useEffect(() => {
    const el = timelineRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(stickToBottom);
    const watch = () => {
      ro.observe(el);
      for (const c of Array.from(el.children)) ro.observe(c);
    };
    watch();
    const mo = new MutationObserver(() => { ro.disconnect(); watch(); stickToBottom(); });
    mo.observe(el, { childList: true });
    return () => { mo.disconnect(); ro.disconnect(); };
  }, [agentId, compactOverlordChat]);

  useEffect(() => {
    setFilter("all"); setBarOpen(false); setQuery(""); setHits([]); setHitIdx(-1); setPrompts([]); setPromptsOpen(false); setBarMsg("");
    setExpandedRunKeys(new Set());
    setAgentTrafficOpen(false);
    curSeq.current = null;
    reqId.current++;
    setPendingJump(null); setSearching(false);
  }, [scopeKey]);
  // The drawer header's search button fires this.
  useEffect(() => {
    const on = (ev: Event) => {
      if ((ev as CustomEvent).detail?.agentId === agentId) setBarOpen((o) => !o);
    };
    window.addEventListener("vs:timeline-search", on);
    return () => window.removeEventListener("vs:timeline-search", on);
  }, [agentId]);
  // Ctrl+F opens (or refocuses) the search bar of the transcript in the active, visible pane.
  useEffect(() => {
    const onFind = (ev: KeyboardEvent) => {
      if (!(ev.ctrlKey || ev.metaKey) || ev.shiftKey || ev.altKey || ev.key.toLowerCase() !== "f") return;
      const el = timelineRef.current;
      if (!el || !el.offsetParent) return;
      if (document.querySelector(".modal-back, [role='dialog']")) return; // a modal or the palette owns the keyboard
      const slot = el.closest(".pane-slot");
      if (slot && !slot.classList.contains(`pane-${getPanes().activePane}`)) return;
      ev.preventDefault();
      setBarOpen(true);
      el.querySelector<HTMLInputElement>('[data-testid="tl-search-input"]')?.select();
    };
    window.addEventListener("keydown", onFind);
    return () => window.removeEventListener("keydown", onFind);
  }, []);

  const jumpToSeq = (seq: number, index = entryIndexForSeq(base, seq)) => {
    curSeq.current = seq; // advance even when the target isn't loaded, so prompt stepping can't stall
    const idx = index;
    if (idx < 0) { setBarMsg("Older than the loaded history - load older messages first"); return; }
    setBarMsg("");
    if (compactOverlordChat && agentTrafficSender(base[idx])) setAgentTrafficOpen(true);
    const run = backstage?.get(base[idx]);
    if (run) setExpandedBackstage((prev) => new Set(prev).add(run.key));
    if (!matchesFilter(base[idx].item, filter)) setFilter("all");
    setPendingJump({ seq: base[idx].seqStart ?? seq });
  };
  const contextAnswer = useContextAnswer(agentId);
  const jumpedContext = useRef<typeof contextAnswer>(null);
  const attemptedPage = useRef<{ answer: NonNullable<typeof contextAnswer>; entries: Entry[] } | null>(null);
  useEffect(() => {
    if (!contextAnswer || !loaded || contextAnswer === jumpedContext.current || !timelineRef.current?.offsetParent) return;
    const target = findContextEntry(entries, agentId, contextAnswer);
    if (target) {
      if (cut) { setCut(null); return; }
      jumpedContext.current = contextAnswer;
      pinned.current = false;
      setIsPinned(false);
      const index = entries.indexOf(target);
      jumpToSeq(target.seqStart ?? index, index);
    } else if (hasMore && !loadingMore && !error &&
      (attemptedPage.current?.answer !== contextAnswer || attemptedPage.current?.entries !== entries)) {
      attemptedPage.current = { answer: contextAnswer, entries };
      loadMore();
    }
  });

  // Scroll + flash after React has committed the (possibly re-filtered) list.
  const handledJump = useRef<typeof pendingJump>(null);
  const flashTimer = useRef<{ el: HTMLElement; t: ReturnType<typeof setTimeout> } | null>(null);
  const clearFlash = () => {
    if (!flashTimer.current) return;
    clearTimeout(flashTimer.current.t);
    flashTimer.current.el.classList.remove("tl-flash");
    flashTimer.current = null;
  };
  useEffect(() => clearFlash, []);
  useEffect(() => {
    if (!pendingJump || handledJump.current === pendingJump) return;
    const marker = timelineRef.current?.querySelector(`[data-tl-seq="${pendingJump.seq}"]`) as HTMLElement | null;
    const el = marker?.nextElementSibling as HTMLElement | null;
    if (!el?.classList.contains("tl") || el.getAttribute("aria-expanded") === "false" && el.dataset.testid === "tl-tool-run") return;
    handledJump.current = pendingJump;
    clearFlash();
    el.scrollIntoView({ block: "center", behavior: "smooth" });
    el.classList.add("tl-flash");
    flashTimer.current = { el, t: setTimeout(clearFlash, 1800) };
  }, [pendingJump, shown.length, expandedRunKeys]);
  const runSearch = async () => {
    const q = query.trim();
    if (!q) { setHits([]); setHitIdx(-1); setBarMsg(""); return; }
    const my = ++reqId.current;
    setSearching(true);
    try {
      const found = sortedHits(localSearch(base, q));
      if (my !== reqId.current) return;
      setHits(found);
      setBarMsg(found.length ? "" : "No matches");
      setHitIdx(found.length ? found.length - 1 : -1);
      if (found.length) jumpToSeq(found[found.length - 1].seq);
    } catch (err) {
      if (my === reqId.current) setBarMsg(String((err as Error)?.message ?? err));
    } finally {
      if (my === reqId.current) setSearching(false);
    }
  };
  const stepHit = (dir: 1 | -1) => {
    const i = stepIndex(hitIdx, dir, hits.length);
    if (i < 0) return;
    setHitIdx(i);
    jumpToSeq(hits[i].seq);
  };
  const loadPrompts = async (): Promise<TimelinePrompt[]> => {
    const my = reqId.current;
    try {
      const list = localPrompts(base);
      if (my !== reqId.current) return [];
      setPrompts(list);
      return list;
    } catch (err) {
      if (my === reqId.current) setBarMsg(String((err as Error)?.message ?? err));
      return [];
    }
  };
  const stepPrompt = async (dir: 1 | -1) => {
    const list = await loadPrompts();
    const from = curSeq.current ?? (dir === 1 ? -1 : Infinity);
    const p = adjacentPrompt(list, from, dir);
    if (p) jumpToSeq(p.seq);
  };

  useEffect(() => {
    if (!selectedEntryKey) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setSelectedEntryKey(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selectedEntryKey]);

  const handleLoadMore = () => {
    const el = timelineRef.current;
    if (el) {
      pendingPrependRef.current = {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        firstKey: firstEntryKey,
      };
    }
    loadMore();
  };

  const handleFillGap = () => {
    const el = timelineRef.current;
    if (el && !pinned.current) {
      const bannerEl = el.querySelector<HTMLElement>('[data-testid="tl-gap-banner"]');
      const bannerTop = bannerEl ? bannerEl.getBoundingClientRect().top - el.getBoundingClientRect().top : 0;
      pendingGapScrollRef.current = {
        scrollHeight: el.scrollHeight,
        scrollTop: el.scrollTop,
        adjust: bannerTop < 0,
      };
    }
    onFillGap?.();
  };

  const scopePin = findPinForAgent(agentId);
  const commitmentScope = useMemo(
    () => (scopePin ? { teamId: scopePin.squad.id, laneId: scopePin.lane.id } : null),
    [scopePin?.squad.id, scopePin?.lane.id],
  );
  const liveCommitments = useLiveCommitments(
    commitmentScope,
    `${entries.length}:${agentStatus ?? ""}`,
  );
  const pin = canDecide ? scopePin : null;
  const applyTarget = pin && (pin.lead?.agent.id === agentId || (isHubPin(pin) && pin.brainstorm?.agent.id === agentId))
    ? { teamId: pin.squad.id, laneId: pin.lane.id } : undefined;

  const trafficButton = (
    <button
      type="button"
      aria-expanded={agentTrafficOpen}
      title={trafficSuiteItems.length > 0 ? "Includes suite progress" : undefined}
      onClick={() => {
        pinned.current = false;
        setIsPinned(false);
        setAgentTrafficOpen(open => !open);
        // The button sits away from the rows it opens, so bring them into view.
        if (mockOn && !agentTrafficOpen) requestAnimationFrame(() => trafficList.current?.scrollIntoView({ block: "start" }));
      }}
    >
      {mockOn ? `Agent traffic ${agentTraffic.length}` : `Agent traffic (${agentTraffic.length})`}
    </button>
  );
  const renderShownRow = (e: (typeof shown)[number], i: number) => {
    const run = backstage?.get(e.kind === "run" ? e.entries[0] : e.entry);
    const expanded = run ? expandedBackstage.has(run.key) : true;
    const rows = run ? backstageRows.get(run) : undefined;
    const rowKey = e.kind === "run"
      ? `${e.entries[0]?.sourceAgentId ?? "live"}:run-${e.entries[0]?.seqStart ?? e.startIndex}`
      : `${e.entry.sourceAgentId ?? "live"}:${e.entry.seqStart ?? e.index}:${e.entry.item?.type ?? ""}`;
    const waiverItems = e.kind === "entry" ? waiverByEntry.get(e.entry) : undefined;
    const content = expanded && (e.kind === "run" ? (
      <ToolRunRow
        key={rowKey}
        run={e}
        agentId={agentId}
        entries={base}
        hasMore={hasMore}
        onParkText={onParkText}
        onRewound={(x) => { cutLen.current = entries.length; setCut(x); }}
        latestReasoningEntry={compactOverlordChat ? undefined : entries[latestReasoningIndex(entries)]}
        compactOverlordChat={compactOverlordChat}
        phoneChat={phoneChat}
        onOpenMsgMenu={phoneChat ? setMsgMenu : undefined}
        assistantSpeaker={assistantSpeaker}
        assistantMenuSpeaker={assistantMenuSpeaker}
        blips={blips}
        selectedEntryKey={selectedEntryKey}
        onSelectEntryKey={(key) => setSelectedEntryKey((k) => (k === key ? null : key))}
        pendingJumpSeq={pendingJump?.seq ?? null}
        expanded={isRunExpanded(e, expandedRunKeys)}
        onToggle={() => {
          pinned.current = false;
          setExpandedRunKeys((prev) => toggleRunExpanded(e, prev));
        }}
        openTools={openTools}
        onExpandForJump={() => setExpandedRunKeys((prev) => (isRunExpanded(e, prev) ? prev : toggleRunExpanded(e, prev, true)))}
      />
    ) : (
      <Fragment key={rowKey}>
        <i hidden data-tl-seq={e.entry.seqStart ?? e.index} />
        <TimelineErrorBoundary fallbackLabel={`item #${e.index}`}>
          <TimelineItem
            e={e.entry}
            applyTarget={applyTarget}
            agentId={agentId}
            entries={base}
            hasMore={hasMore}
            onParkText={onParkText}
            onRewound={(x) => { cutLen.current = entries.length; setCut(x); }}
            latestReasoning={!compactOverlordChat && e.entry === entries[latestReasoningIndex(entries)]}
            compactOverlordChat={compactOverlordChat}
            phoneChat={phoneChat}
            onOpenMsgMenu={phoneChat ? setMsgMenu : undefined}
            assistantSpeaker={assistantSpeaker}
            assistantMenuSpeaker={assistantMenuSpeaker}
            blip={blips.get(e.entry) ?? null}
            toolOpen={openTools.has(e.entry)}
            onFillGap={handleFillGap}
            fillingGap={fillingGap}
            gapError={gapError}
            selected={!phoneChat && selectedEntryKey === rowKey}
            onSelect={phoneChat ? undefined : () => setSelectedEntryKey((k) => (k === rowKey ? null : rowKey))}
          />
        </TimelineErrorBoundary>
        {waiverItems?.map((item) => (
          <ChatReviewWaiverCard
            key={item.id}
            item={item}
            phoneChat={phoneChat}
            outcome={retainedWaivers.get(item.id)?.outcome}
            stillOpen={liveWaiverMap.has(item.id)}
            decisionsKnown={decisionsKnown}
            onRevealResult={() => {
              pinned.current = false;
              setIsPinned((p) => (p ? false : p));
            }}
            onOutcome={(outcome) => {
              setRetainedWaiversState((prev) => {
                const baseMap = prev.scope === scopeKey ? prev.map : new Map<string, { item: DecisionItem; outcome: RetainedWaiverOutcome }>();
                const next = new Map(baseMap);
                next.set(item.id, { item, outcome });
                return { scope: scopeKey, map: next };
              });
            }}
            onClearOutcome={() => {
              setRetainedWaiversState((prev) => {
                if (prev.scope !== scopeKey || !prev.map.has(item.id)) return prev;
                const next = new Map(prev.map);
                next.delete(item.id);
                return { scope: scopeKey, map: next };
              });
            }}
          />
        ))}
        {e.kind === "entry" && readOnlyWaiverEntries.has(e.entry) && <ChatReviewWaiverReadOnly />}
      </Fragment>
    ));
    let promptInfo: (BackstagePromptInfo & { showSender: boolean }) | null = null;
    if (run && expanded && compactOverlordChat && baseIndexMap) {
      const curEntry = e.kind === "run" ? e.entries[0] : e.entry;
      const curPrompt = curEntry ? findBackstagePrompt(base, baseIndexMap, curEntry) : null;
      if (curPrompt) {
        // Skip hidden agent-traffic user_message rows so consecutive visible fold items are compared accurately.
        let prevEntry: Entry | undefined;
        for (let j = i - 1; j >= 0; j--) {
          if (agentTrafficRows.has(j)) continue;
          const prevRow = shown[j];
          prevEntry = prevRow.kind === "run" ? prevRow.entries[0] : prevRow.entry;
          break;
        }
        const sameRunPrev = Boolean(prevEntry && backstage?.get(prevEntry) === run);
        const prevPrompt = sameRunPrev && prevEntry ? findBackstagePrompt(base, baseIndexMap, prevEntry) : null;
        if (!prevPrompt || prevPrompt.key !== curPrompt.key) {
          const showSender = !prevPrompt || prevPrompt.sender !== curPrompt.sender;
          if (showSender || curPrompt.text) promptInfo = { ...curPrompt, showSender };
        }
      }
    }
    const summaryLabel = run ? formatBackstageSummary(run, expanded) : "";
    return (
      <Fragment key={`g-${rowKey}`}>
        {run && rows?.first === i && (
          <div className="tl tl-compaction tl-backstage">
            <button
              type="button"
              className="tl-backstage-toggle"
              data-backstage-key={run.key}
              aria-expanded={expanded}
              aria-label={summaryLabel}
              onClick={(ev) => {
                const el = timelineRef.current;
                if (el) {
                  const btnTop = ev.currentTarget.getBoundingClientRect().top - el.getBoundingClientRect().top;
                  pendingBackstageAnchorRef.current = { key: run.key, offset: btnTop };
                }
                pinned.current = false;
                setExpandedBackstage((prev) => {
                  const next = new Set(prev);
                  if (next.has(run.key)) next.delete(run.key);
                  else next.add(run.key);
                  return next;
                });
              }}
            >
              {summaryLabel}
            </button>
          </div>
        )}
        {run && expanded ? (
          <div className={rows?.last === i ? "tl-backstage-item tl-backstage-item-last" : "tl-backstage-item"}>
            {promptInfo && (
              <div className="tl-backstage-prompt" data-testid="tl-backstage-prompt">
                {promptInfo.showSender && (
                  <span className="tl-agent-sender" title={promptInfo.sender} aria-label={promptInfo.sender}>
                    {promptInfo.sender}
                  </span>
                )}
                {promptInfo.text && (
                  <span className="tl-backstage-prompt-text">
                    {promptInfo.text}
                  </span>
                )}
              </div>
            )}
            {content}
          </div>
        ) : content}
      </Fragment>
    );
  };

  // Shell v2 rail (and normal chats hosting a waiver card) keep the pill in flow below the scroller
  // so it never covers the last message or a waiver card's buttons. Elsewhere it stays sticky inside the scroller.
  const jumpButtonEl = !isPinned && (
    <button
      className={compactOverlordChat || hasWaiverCard ? "tl-jump-bottom tl-jump-rail" : "tl-jump-bottom"}
      data-testid="tl-jump-bottom"
      onClick={() => {
        const el = timelineRef.current;
        clearBackstageAnchor(el);
        pinned.current = true;
        setIsPinned(true);
        if (el) el.scrollTop = el.scrollHeight;
      }}
    >
      ↓ Follow output
    </button>
  );
  const waiverJumpBelow = !compactOverlordChat && hasWaiverCard;
  const jumpBottom = waiverJumpBelow ? null : jumpButtonEl;
  return (
    <LiveCommitmentsContext.Provider value={liveCommitments}>
    <div className="timeline-col" ref={colRef}>
      {contextAnswer && loaded && !loadingMore && (!hasMore || error) && !findContextEntry(entries, agentId, contextAnswer) && (
        <div className="tl-head" role="status">Original message unavailable in this chat.</div>
      )}
      {(barOpen || pinnedTodo) && <div className="tl-head">
      {barOpen && (
        <div className="tl-bar" data-testid="tl-bar">
          <div className="tl-bar-row">
            <input
              data-testid="tl-search-input"
              autoFocus
              placeholder="Search transcript…"
              value={query}
              onChange={(ev) => { setQuery(ev.target.value); setHits([]); setHitIdx(-1); }}
              onKeyDown={(ev) => {
                if (ev.key === "Enter") {
                  if (hits.length) stepHit(ev.shiftKey ? -1 : 1);
                  else void runSearch();
                }
                if (ev.key === "Escape") setBarOpen(false);
              }}
            />
            <button className="btn ghost small" data-testid="tl-search-go" disabled={searching} onClick={() => void runSearch()}>{searching ? (slowSearch ? <Spinner /> : "…") : "Find"}</button>
            <button className="btn ghost small" title="Previous match" disabled={!hits.length} onClick={() => stepHit(-1)}>↑</button>
            <button className="btn ghost small" title="Next match" disabled={!hits.length} onClick={() => stepHit(1)}>↓</button>
            <span className="tl-bar-count" data-testid="tl-search-count">{hits.length ? `${hitIdx + 1}/${hits.length}` : ""}</span>
            <button className="btn ghost small" title="Previous prompt" data-testid="tl-prompt-prev" onClick={() => void stepPrompt(-1)}>⇡ Prompt</button>
            <button className="btn ghost small" title="Next prompt" data-testid="tl-prompt-next" onClick={() => void stepPrompt(1)}>⇣ Prompt</button>
            <button className="btn ghost small" title="List my prompts" data-testid="tl-prompt-list-btn" onClick={() => { const o = !promptsOpen; setPromptsOpen(o); if (o) void loadPrompts(); }}>☰</button>
            <button className="btn ghost small" title="Close" onClick={() => setBarOpen(false)}>✕</button>
          </div>
          <div className="tl-bar-row tl-filters" data-testid="tl-filters">
            {TIMELINE_FILTERS.map((f) => (
              <button key={f} className={`chip tl-filter${filter === f ? " on" : ""}`} data-testid={`tl-filter-${f}`} onClick={() => setFilter(f)}>{f}</button>
            ))}
            {filter !== "all" && <span className="tl-bar-count">{filtered.length}/{base.length}</span>}
          </div>
          {barMsg && <div className="tl-bar-msg" data-testid="tl-bar-msg">{barMsg}</div>}
          {promptsOpen && (
            <div className="tl-prompts" data-testid="tl-prompts">
              {prompts.length === 0 && <div className="tl-bar-msg">No prompts</div>}
              {prompts.map((p) => (
                <button key={p.seq} className="tl-prompt-row" onClick={() => { jumpToSeq(p.seq); setPromptsOpen(false); }}>
                  <span className="tl-prompt-ts">{p.timestamp ? etClock(p.timestamp) : `#${p.seq}`}</span> {p.preview}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
      {pinnedTodo && !compactOverlordChat && <PinnedTodo entry={pinnedTodo} />}
      </div>}
      <div
        className="timeline"
        role={compactOverlordChat ? "log" : undefined}
        aria-live={compactOverlordChat ? "polite" : undefined}
        aria-relevant={compactOverlordChat ? "additions" : undefined}
        ref={timelineRef}
        onClick={(ev) => {
          if (ev.target === ev.currentTarget) setSelectedEntryKey(null);
        }}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (!el.offsetParent || el.clientHeight === 0) return;
          // New-look chat: Tools just took some of the height and a late scroll event got here first. The reader did not move.
          const shrunk = mock && pinned.current && el.clientHeight < seenHeight.current;
          seenHeight.current = el.clientHeight;
          if (shrunk) { stickToBottom(); return; }
          releaseBackstageAnchorIfOutgrown(el);
          const actualGap = el.scrollHeight - el.scrollTop - el.clientHeight;
          const near = actualGap < 60;
          if (el.dataset.backstageAnchored) {
            if (near && actualGap <= 2) {
              clearBackstageAnchor(el);
              pinned.current = true;
            } else {
              pinned.current = false;
            }
          } else {
            pinned.current = near;
          }
          setIsPinned((p) => (p === near ? p : near));
          // Scrolling up near the top lazily loads older pages / earlier handoff leads.
          if (!near && el.scrollTop < 120 && el.scrollHeight > el.clientHeight + 60 && hasMore && !loadingMore && !error) {
            handleLoadMore();
          }
        }}
      >
      {slowFirstLoad && <TimelineSkeleton />}
      <SubagentList agentId={agentId} entries={entries} isSubAgent={isSubAgentTool} renderBody={(id) => <SubAgentBody agentId={agentId} subagentKey={id} d={{}} />} />
      {shouldShowLoadOlder(entries, hasMore) && (
        <div className="tl-load-older">
          <button
            data-testid="tl-load-older-btn"
            disabled={loadingMore}
            onClick={handleLoadMore}
          >
            {loadingMore ? (slowMore ? <Spinner label="Loading…" /> : "Loading…") : error ? "↑ Retry loading older messages" : "↑ Load older messages"}
          </button>
        </div>
      )}
      {error && <div className="tl tl-error">{error}</div>}
      {loaded && !error && shown.length === 0 && (
        agentStatus === "running" || agentStatus === "initializing" ? (
          <div className="tl tl-note info" data-testid="tl-booting-indicator">
            <Spinner label={`${agentTitle || "Agent"} is thinking — booting session from brief…`} />
          </div>
        ) : (
          <div className="tl tl-note muted" data-testid="tl-empty-indicator">
            No messages in this session yet. Send a message below to start.
          </div>
        )
      )}
      <ProposalTimelineContext.Provider value={{ slots, openChips, setChip }}>
        {shown.flatMap((e, i) => [
          ...(guestSlots.before[i] ?? []).map((a) => <CouncilGuestCard key={a.askId} ask={a} />),
          ...(receiptSlots.before[i] ?? []).map((r) => <ReceiptLine key={r.id} receipt={r} />),
          ...(fyiSlots.before[i] ?? []).map((f) => <ChatFyiLine key={f.id} entry={f} showLane={Boolean(fyiScope?.isHubLead)} hubLaneId={fyiScope?.laneId ?? ""} />),
          ...(agentTrafficRows.has(i) ? [] : [renderShownRow(e, i)]),
        ])}
        {hasTraffic && (!mock?.trafficSlot || agentTrafficOpen) && (
          <div className="shell-v2-chat-traffic" ref={trafficList}>
            {!mock?.trafficSlot && trafficButton}
            {agentTrafficOpen && trafficSuiteItems.length > 0 && (
              <SuiteProgressList
                items={trafficSuiteItems}
                lastKnown={!suiteFeed.live}
                compact
                label="Suite progress"
              />
            )}
            {agentTrafficOpen && agentTraffic.map(i => renderShownRow(shown[i], i))}
          </div>
        )}
        {hasTraffic && mock?.trafficSlot && createPortal(trafficButton, mock.trafficSlot)}
      </ProposalTimelineContext.Provider>
      {guestSlots.tail.map((a) => <CouncilGuestCard key={a.askId} ask={a} />)}
      {receiptSlots.tail.map((r) => <ReceiptLine key={r.id} receipt={r} />)}
      {fyiSlots.tail.map((f) => <ChatFyiLine key={f.id} entry={f} showLane={Boolean(fyiScope?.isHubLead)} hubLaneId={fyiScope?.laneId ?? ""} />)}
      {queuedAhead !== undefined && (
        <div className="tl tl-note info" data-testid="tl-queued">
          <Spinner label={`Queued, ${queuedAhead} ahead — starts when a slot frees`} />
        </div>
      )}
      {visiblePending
        .map((p) => (
          <div
            key={p.id}
            className={p.state === "failed" ? "tl tl-user tl-user-failed" : "tl tl-user tl-user-pending"}
            data-testid={`tl-pending-${p.state}`}
          >
            <TransferredChatText text={stripBootPreamble(p.text)} />
            {compactOverlordChat && <ChatBubbleMeta speaker="You" />}
            {p.state === "failed" ? (
              <div className="muted" role="alert">
                Not sent{p.error ? `: ${p.error}` : ""}{" "}
                <button onClick={() => void retrySend(p.id)}>Retry</button>{" "}
                <button onClick={() => dismissPending(p.id)}>Dismiss</button>
              </div>
            ) : (
              <div className="muted">Sending…</div>
            )}
          </div>
        ))}
      <div />
      {!compactOverlordChat && jumpBottom}
      </div>
      {compactOverlordChat && jumpBottom}
      {waiverJumpBelow && jumpButtonEl}
      {phoneChat && <PhoneMsgMenuSheet request={msgMenu} onClose={() => setMsgMenu(null)} />}
    </div>
    </LiveCommitmentsContext.Provider>
  );
}
