import { ContextChip } from "./ContextChip";
import { encodeChatTransfer, messageSource } from "./contextChipLogic";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode, type RefObject } from "react";
import { DEMO } from "./demoFlag";
import { demoLog, type FeedEntry } from "./demo";
import { isClosedMirrorRef, offerSourceRefAmbiguity, resetClosedMirrorsForTest, useClosedMirrorRefs, useTeamLogs } from "./closedMirrors";
import { cardTypeLabel } from "./inboxCardType";
import { CardPayloadLine } from "./CardPayloadLine";
import { formatAge, matchesChatDecision } from "./attentionItems";
import { etClock, etDateTime } from "./etTime";
import { clearDecideTarget, consumeDecideHeadingFocus, forgetRememberedChatAsk, useDecideTarget, useRememberedChatAsks } from "./decideLink";
import { computeDecideCounts, decideHeadingLabel, formatDecideCount, isDecideCountDash, unreadableChatsCopy } from "./decideCounts";
import { resetServerChatAsksForTest, setServerChatAsks, useChatAsksAuthoritative, useChatAsksOk, useChatAsksUnreadable, useOpenChatAsks, type ServerChatAsk } from "./chatAskStore";
import type { DecideFeatureResult } from "./DecideFeatureWatch";
import { chatAskMembersForView, formatDecisionAnswerText, InboxChatDecisions, isDecisionAnswerLog, needsYouReason, openNeedsYouRow, RECENT_DONE_VISIBLE, type NeedsYouRow } from "./BoringInbox";
import type { ChatDecisionState } from "./DecisionCard";
import { dismissDecision, dismissedVersion, isDecisionDismissed, setAmbiguousChatAskBases, subscribeDismissed } from "./pinActions";
import { clearNeedsYou, forgetAskSend, getAskSendIds, getAskSendState, getPaseoState, retryAskSend, sendAskMessage, useAskSendState } from "./paseo";
import { ownerNeedsYouOf } from "../server/token-flag-text.mjs";
import { getDeviceRole, getLocalReadOnly } from "./userName";
import { alternativeText, ambiguousChatAskBases, approvalText, chatAskDismissKey, needsYouMatchesChatOffer, parseScopedChatAskId, scopedChatAskId, splitCreativeQuestions } from "./decisionLogic";
import { laneCode, laneDisplayName } from "./boringLocation";
import { isHubPin, isLive, liveBuddyId, pinsForSquad, quickBugsChipState } from "./pins";
import { skyZonesFor } from "./skyZonesLogic";
import type { FolderDef, TeamView } from "./teams";
import { cleanTitle } from "./ui";
import { PhoneActionConfirmation, useGrantKeyGuard } from "./PhoneActionConfirmation";
import { BoringProposalsWaiting } from "./BoringProposalsWaiting";
import { capsText, clip } from "./proposalApplyLogic";
import { formatIncompleteProposalsNote, isProposalLaneSkipped, resolveSkippedLaneLabels, waitingKey, type WaitingRow } from "./proposalsWaiting";
import type { BuildNeed } from "./ShellV2BuildTimelineStrip";
import { buildIncompleteProjectSet, useProposalCounts, useProposalIncomplete, useProposalStatus, useProposalUnreadyKey } from "./proposalCounts";
import {
  answerElsewhere, answerSurfaceLabel, clearAnswerNoticesForAsks, clearChatAskDraft, clearDecisionDrafts, dismissAnswerNotice, draftTypedText, endUndoWindow, getChatAskDraft, getDecisionDrafts, getDecisionNote, isLockedBy, lockDecisionAsks, markDraftGone, migrateLegacyChatAskDrafts, notSentText, pruneDecisionDrafts, pushAnswerNotice, resetDecisionDraftsForTest, setChatAskDraft, setDecisionNote, takeUnshownNotices,
  unlockDecisionAsks, updateDecisionDrafts, useAnswerNotices, useAnswerOwners, useChatAskDraft, useDecisionDrafts, useDecisionNote, useHasNoticeHost, useIsNoticeHost, useRegisterAnswerSurface,
  type AnswerNotice, type AnswerSurfaceKind, type StagedChoice,
} from "./decisionDrafts";
// Shared answer state lives in ./decisionDrafts (no UI imports); re-exported so existing importers and test stubs keep working.
export {
  ANSWER_RANK, answerElsewhere, answerSurfaceLabel, clearAnswerNoticesForAsks, clearChatAskDraft, clearDecisionDrafts, dismissAnswerNotice, getAnswerNotices, getAnswerOwners, getChatAskDraft, getDecisionDrafts, getDecisionNote,
  draftTypedText, endUndoWindow, goneDraftText, isAutoDraft, isLockedBy, lockDecisionAsks, markDraftGone, migrateLegacyChatAskDrafts, notSentText, pruneDecisionDrafts, pushAnswerNotice, setChatAskDraft, setDecisionNote, takeUnshownNotices, unlockDecisionAsks, updateDecisionDrafts, useAnswerNotices, useAnswerOwners,
  useChatAskDraft, useDecisionDrafts, useDecisionNote, useHasNoticeHost, useIsNoticeHost, useRegisterAnswerSurface,
  type AnswerNotice, type AnswerOwners, type AnswerSurfaceKind, type DraftState,
} from "./decisionDrafts";
import { isViewAsleep } from "./boringFolders";
import { useSkin } from "./useSkin";
import {
  applyActivePreset,
  applyAllPreset,
  buildDecisionPills,
  decisionFilterPresetState,
  filterDecisionItems,
  formatHiddenStagedLabel,
  isSquadVisible,
  readDecisionFilterOverrides,
  summarizeHiddenStaged,
  toggleDecisionPill,
  visibleSquadIds,
  writeDecisionFilterOverrides,
  type DecisionFilterOverrides,
  type DecisionFilterPill,
} from "./decisionFilter";

// @desk D4 (docs/PLAN_DESK_DECISION_DESK.md): cross-Squad Decision Desk.
// One landing page: live status strip per lane (grouped by Squad), oldest-first decision feed
// (yes/no with lean pre-selected, 1-line answer box, off-screen strip), and sticky batch Send with 5s Undo.

/** Placement lean (PLAN_DESK_DECISION_DESK.md): flip to false to make Decision Desk sidebar-only. */
export const DECISION_DESK_DEFAULT_LANDING = true;

/**
 * Lean policy (UX R37 M1). true = explicit opt-in: an unstaged lean renders as a dashed *suggestion* (aria-pressed=false) and only
 * ships after the owner taps it or `Use all leans`. Flip to false for option (a): every lean is auto-staged when its card arrives.
 */
export const DECISION_LEANS_OPT_IN = true;

/** Lanes idle with no event for this long fold into one `+N quiet` line per Squad (UX R37 M2). */
export const QUIET_LANE_MS = 2 * 60 * 60_000;

/** Wide layout (strip in a right rail beside the feed): a viewport this wide leaves the main area ~1600px (UX R37 M2). */
export const DECISION_RAIL_QUERY = "(min-width: 1900px)";

function useWideRail(): boolean {
  const [wide, setWide] = useState(() => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(DECISION_RAIL_QUERY).matches);
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mq = window.matchMedia(DECISION_RAIL_QUERY);
    const on = () => setWide(mq.matches);
    on();
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return wide;
}

/** Undo window before batch answers are dispatched (ms). */
export const DECISION_UNDO_MS = 5000;

export type DecisionKind = "yesno" | "answer" | "offscreen" | "action" | "";

export type DecisionAskedBy = {
  squad: string;
  lane: string;
};

export type DecisionItem = {
  id: string;
  source?: "log" | "label";
  squad: string;
  squadName?: string;
  lane: string;
  askerId?: string;
  sourceRef?: string;
  asker?: { id: string; title: string; live: boolean };
  ask: string;
  slot?: string;
  /** The count includes the current card and its successfully superseded lineage. */
  slotUpdate?: { previousText: string; count: number };
  decides?: string;
  lean?: string;
  alts?: string[];
  kind?: DecisionKind | string;
  gate?: string;
  structured?: boolean;
  action?: { verb: string; args: Record<string, unknown> };
  actionStarted?: boolean;
  actionFailed?: boolean;
  /** D3 Assistant pass may infer fields on unstructured needs-you entries; optional. */
  inferred?: boolean;
  /** D3 Assistant pass may group near-duplicate asks under one card; optional. */
  sourceIds?: string[];
  groupSize?: number;
  /** G1: distinct { squad, lane } pairs contributing to this card. */
  askedBy?: DecisionAskedBy[];
  rawText?: string;
  /** B8: optional typed-card info (bug / pref / owner-confirm); absent = untyped, renders as before. */
  cardType?: string;
  payload?: Record<string, unknown>;
  /** Hard security invariant (server/decisions.mjs isButtonOnlyDecision): must be answered via explicit card buttons, never chat/palette/batch-lean. */
  buttonOnly?: boolean;
  /** C1: plain-text excerpt of the asker's defining message (max 1500 chars, \n kept). Render as plain text ONLY. */
  context?: string;
  ts: number;
  at?: string;
  ageMs?: number;
  /** Set when the feed loads (isOlderDecision): probably settled, so Decide folds it and no badge counts it. */
  older?: boolean;
};

const HOUR_MS = 60 * 60_000;
/** A question whose asker has finished is probably settled after a day; any question after three. */
export const OLDER_ASKER_GONE_MS = 24 * HOUR_MS;
export const OLDER_ANY_MS = 72 * HOUR_MS;
/** Uses the server's own age, so a wrong clock on this device folds nothing. `agentsKnown` false = liveness was not checked. */
export function isOlderDecision(item: Pick<DecisionItem, "ageMs" | "asker">, agentsKnown = true): boolean {
  const age = item.ageMs;
  if (typeof age !== "number" || !Number.isFinite(age)) return false;
  return age >= OLDER_ANY_MS || (agentsKnown && item.asker?.live === false && age >= OLDER_ASKER_GONE_MS);
}

/** Split an option into its name and the explanation its asker wrote after it ("A: Ship it - players get it tonight"). Never adds words. */
export function splitOptionText(raw: string): { label: string; detail: string } {
  const text = raw.trim().replace(/^\(?[A-H1-9][):.]\s+/, "");
  const m = /^(.{3,80}?)(?:\s+[\u2014\u2013-]\s+|:\s+|;\s+)(\S[\s\S]*)$/.exec(text) ?? /^(.{3,80}?)\s+\(([^()]{12,})\)$/.exec(text);
  return m ? { label: m[1].trim(), detail: m[2].trim() } : { label: text, detail: "" };
}

/** Plain words for a refused answer; anything unknown is shown as the server said it. */
export function plainAnswerError(error: string): string {
  if (/no live asker, lead or buddy/i.test(error)) return "Not sent: the agent that asked has finished and nobody on that feature is running to take the answer. The question stays open. Dismiss closes it.";
  if (/being sent/i.test(error)) return "This answer is already on its way.";
  if (/delivery failed|failed before delivery/i.test(error)) return "Not sent: the agent could not be reached. The question stays open, so you can send it again.";
  return error;
}

export type DecisionRowType = "yesno" | "answer" | "offscreen" | "action";

export type { StagedChoice } from "./decisionDrafts";

export type AnswerPayloadItem = {
  id: string;
  choice: "lean" | `alt:${number}` | "not" | "reply" | "dismiss";
  text?: string;
};

export type AnswerResultItem = {
  id: string;
  choice: string;
  status: "delivered" | "dismissed" | "rejected" | "failed";
  target?: string;
  via?: string;
  error?: string;
  already?: boolean;
  summary?: string;
  /** L3 idea-1159: uncapped option/reply text for the Sent list (the log line keeps `summary`'s caps). */
  summaryFull?: string;
};

export type SentAnswerSummary = {
  id: string;
  lane: string;
  ask: string;
  summary: string;
  /** Name of the agent that got it, when the server named one. */
  to?: string;
  /** The asker was gone, so its lead or Buddy got it. */
  rerouted?: boolean;
  dismissed?: boolean;
};

export type StatusLaneLine = {
  key: string;
  squadId: string;
  laneId: string;
  label: string;
  code: string;
  leadState: "running" | "idle" | "needs-you" | "error" | "none";
  lastEvent: string;
  lastEventType: "done" | "decision" | "";
  age: string;
  openAgentId: string | null;
  /** Newest event/activity timestamp (ms); 0 when unknown. */
  lastTs: number;
  /** Open feed decisions waiting on the owner for this lane (UX R37 m1). */
  openDecisions: number;
};

export type StatusSquadGroup = {
  squadId: string;
  squadName: string;
  view: TeamView;
  lanes: StatusLaneLine[];
};

// ---- Pure helpers (unit-tested under node) ----------------------------------------------------

export function classifyDecisionRow(item: Pick<DecisionItem, "kind" | "lean">): DecisionRowType {
  if (item.kind === "action") return "action";
  if (item.kind === "offscreen") return "offscreen";
  if (item.kind === "yesno") return "yesno";
  if (item.kind === "answer") return "answer";
  return item.lean && item.lean.trim() ? "yesno" : "answer";
}

/** True when a non-offscreen card has option buttons to show alongside the reply box (C2). */
export function hasDecisionOptions(item: Pick<DecisionItem, "kind" | "lean" | "alts">): boolean {
  const rowType = classifyDecisionRow(item);
  if (rowType === "offscreen" || rowType === "action") return false;
  if (rowType === "yesno") return true;
  return Boolean(item.lean && item.lean.trim()) || (Array.isArray(item.alts) && item.alts.length > 0);
}

/**
 * C2b idea-1149: a bare-letter lean ("B", "b", "(b)", "Option B") names one of the lettered options ("A: …", "B) …").
 * Returns that option's index, or -1 when the lean is not a bare letter or no option carries the letter.
 */
export function resolveLeanAlt(item: Pick<DecisionItem, "lean" | "alts">): number {
  const leanRaw = (item.lean ?? "").trim();
  if (!leanRaw) return -1;
  const m = /^\s*(?:option\s+)?\(?([A-Za-z])\)?[.:]?\s*$/i.exec(leanRaw);
  if (m) {
    const letter = m[1].toUpperCase();
    return (item.alts ?? []).findIndex((a) => {
      const am = /^\s*(?:option\s+([A-Za-z])(?![A-Za-z0-9])|\(([A-Za-z])\)|([A-Za-z])(?:[.:)]|\s+[-–—]|\s*$))/i.exec(a);
      return Boolean(am) && (am![1] ?? am![2] ?? am![3]).toUpperCase() === letter;
    });
  }
  const normLean = leanRaw.replace(/\s+/g, " ").toLowerCase();
  return (item.alts ?? []).findIndex((a) => a.trim().replace(/\s+/g, " ").toLowerCase() === normLean);
}

/** Staged choice for "go with the lean": the lettered option it names when it resolves (C2b G1), else the lean. */
export function leanStage(item: Pick<DecisionItem, "lean" | "alts">): StagedChoice {
  const li = resolveLeanAlt(item);
  return li >= 0 ? { choice: `alt:${li}` } : { choice: "lean" };
}

/** True when the lean is a bare letter that no option resolves (shown as the letter, pointing to Show source). */
export function isUnresolvedBareLean(item: Pick<DecisionItem, "lean" | "alts">): boolean {
  return /^\s*(?:option\s+)?\(?[A-Za-z]\)?[.:]?\s*$/i.test(item.lean ?? "") && resolveLeanAlt(item) < 0;
}

/**
 * True when a yes/no decision card may have its lean auto-staged or batch-staged
 * ("Use all leans", "Go with all N picks", or autoLeaned).
 * Button-only security cards (e.g. remote-gui launch approvals) are NEVER eligible:
 * batch Send must neither auto-approve nor auto-decline them.
 */
export function isBatchLeanEligible(
  item: Pick<DecisionItem, "kind" | "lean" | "alts" | "action" | "buttonOnly">,
): boolean {
  if (item.buttonOnly) return false;
  if (item.action) return false;
  if (classifyDecisionRow(item) !== "yesno") return false;
  if (!item.lean?.trim()) return false;
  return !isUnresolvedBareLean(item);
}

/** C2b idea-1151: distinct options on a card (a lean that resolves to an option is the same choice, not another). */
export function decisionOptionCount(item: Pick<DecisionItem, "lean" | "alts">): number {
  const alts = (item.alts ?? []).length;
  return alts + (item.lean && item.lean.trim() && resolveLeanAlt(item) < 0 ? 1 : 0);
}

/** The "not" button label: "None of these" with 2+ options, else "Not that". */
export function notChoiceLabel(item: Pick<DecisionItem, "lean" | "alts">): string {
  return decisionOptionCount(item) >= 2 ? "None of these" : "Not that";
}

/** G3: "asked by N lanes" chip when G1 `askedBy` spans 2+ distinct (squad, lane) pairs, with the lane list in `title`. */
export function formatAskedByChip(item: Pick<DecisionItem, "squad" | "askedBy">): { label: string; title: string; count: number } | null {
  if (!Array.isArray(item.askedBy) || item.askedBy.length < 2) return null;
  const unique: DecisionAskedBy[] = [];
  const seen = new Set<string>();
  for (const entry of item.askedBy) {
    if (!entry || typeof entry !== "object") continue;
    const squad = String(entry.squad ?? "").trim();
    const normLane = String(entry.lane ?? "").trim().replace(/^@/, "");
    const key = `${squad.toLowerCase()}\u0000${normLane.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ squad, lane: normLane });
  }
  if (unique.length < 2) return null;
  const multiSquad = new Set(unique.map((u) => u.squad.toLowerCase()).filter(Boolean)).size > 1;
  const fmtLane = (lane: string, squad: string) => {
    const label = !lane || (squad && lane.toLowerCase() === squad.toLowerCase()) || lane.toLowerCase() === "hub" ? "Desk" : `@${lane}`;
    return multiSquad && squad ? `${squad} › ${label}` : label;
  };
  return {
    count: unique.length,
    label: `asked by ${unique.length} lanes`,
    title: unique.map((u) => fmtLane(u.lane, u.squad)).join(", "),
  };
}

/** G3: Send button label ("Send 12 answers + note" when `note` is non-empty after trim). */
export function formatSendButtonLabel(count: number, note = "", hiddenSuffix = ""): string {
  const hasNote = note.trim().length > 0;
  // m4: nothing queued (e.g. right after a send) reads "Send", not "Send 0 answers".
  if (count === 0 && !hasNote && !hiddenSuffix) return "Send";
  return `Send ${count} ${count === 1 ? "answer" : "answers"}${hasNote ? " + note" : ""}${hiddenSuffix}`;
}

/** G3: POST /__vibesquad/decisions/answer request body; carries `note` on every E3 chunk when non-empty. */
export function buildAnswerRequestBody(batch: readonly AnswerPayloadItem[], note = ""): { answers: AnswerPayloadItem[]; note?: string } {
  const trimmed = note.trim();
  return trimmed ? { answers: [...batch], note: trimmed } : { answers: [...batch] };
}

const normalizeSourceCompare = (s: string | undefined): string =>
  typeof s === "string" ? s.replace(/\s+/g, " ").trim().toLowerCase() : "";

/** True when a card should show the `Show source ▾` disclosure: has context (or rawText when inferred) and adds info beyond `ask` (L2 idea-1150). */
export function hasSourceDisclosure(item: Partial<Pick<DecisionItem, "ask" | "inferred" | "context" | "rawText">>): boolean {
  const hasContext = typeof item.context === "string" && item.context.trim().length > 0;
  const raw = hasContext
    ? item.context
    : item.inferred && typeof item.rawText === "string" && item.rawText.trim().length > 0
      ? item.rawText
      : "";
  const normExcerpt = normalizeSourceCompare(raw);
  if (!normExcerpt) return false;
  const normAsk = normalizeSourceCompare(item.ask);
  if (normAsk && normAsk.includes(normExcerpt)) return false;
  return true;
}

const quoteShortClientBase = (s: string | undefined, max = 60): string => {
  const full = String(s ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/-{3,}/g, "—");
  if (full.length <= max) return JSON.stringify(full);
  if (max <= 1) return JSON.stringify("…");
  return JSON.stringify(`${full.slice(0, max - 1)}…`);
};

/** L2 idea-1154: client-side mirror of server `choiceLabel` for sent-answer disclosure (option + reply). */
export function formatSentChoiceSummary(
  item: Pick<DecisionItem, "lean" | "alts">,
  ans: Pick<AnswerPayloadItem, "choice" | "text">,
  max = 60,
): string {
  const quoteShortClient = (s: string | undefined) => quoteShortClientBase(s, max);
  const text = typeof ans.text === "string" ? ans.text.trim() : "";
  let base: string;
  if (ans.choice === "lean") {
    const li = resolveLeanAlt(item);
    base = li >= 0 ? `lean, option ${li + 1} ${quoteShortClient((item.alts ?? [])[li])}` : `lean ${quoteShortClient(item.lean)}`;
  } else if (ans.choice.startsWith("alt:")) {
    const idx = Number(ans.choice.slice(4));
    base = `option ${idx + 1} ${quoteShortClient((item.alts ?? [])[idx])}`;
  } else if (ans.choice === "not") {
    base = decisionOptionCount(item) >= 2 ? "none of these" : "not that";
  } else if (ans.choice === "reply") {
    return `reply ${quoteShortClient(text)}`;
  } else {
    return "dismissed";
  }
  return text ? `${base} + reply ${quoteShortClient(text)}` : base;
}

/** Wording for "no longer open" notices: option label without internal "option N" index, plus note when present. */
export function formatGoneChoiceSummary(
  item: Pick<DecisionItem, "lean" | "alts">,
  ans: Pick<AnswerPayloadItem, "choice" | "text">,
): string {
  const quote = (s: string) => quoteShortClientBase(s, Infinity);
  const text = typeof ans.text === "string" ? ans.text.trim() : "";
  let base: string;
  if (ans.choice === "lean") {
    const li = resolveLeanAlt(item);
    const label = li >= 0 ? (item.alts ?? [])[li] : item.lean;
    base = typeof label === "string" && label.trim()
      ? quote(label)
      : li >= 0 ? `option ${li + 1}` : "lean";
  } else if (ans.choice.startsWith("alt:")) {
    const idx = Number(ans.choice.slice(4));
    const label = (item.alts ?? [])[idx];
    base = typeof label === "string" && label.trim()
      ? quote(label)
      : Number.isInteger(idx) && idx >= 0 ? `option ${idx + 1}` : ans.choice;
  } else if (ans.choice === "not") {
    base = decisionOptionCount(item) >= 2 ? "none of these" : "not that";
  } else if (ans.choice === "reply") {
    return `reply ${quote(text)}`;
  } else {
    return "dismissed";
  }
  return text ? `${base} + reply ${quote(text)}` : base;
}

/** A send whose Send bar is gone failed for this answer: it is still a draft, and this says what it held. */
export function notSentFailedText(item: Pick<DecisionItem, "ask" | "lean" | "alts"> | undefined, ans: AnswerPayloadItem, error: string): string {
  const what = item ? formatSentChoiceSummary(item, ans, Infinity) : ans.text ?? ans.choice;
  return `Not sent (${error}), kept as a draft: ${item?.ask ?? ans.id} · ${what}`;
}

/** L4: the server's reply left this answer out. It may have gone out, so it is never called unsent; the draft is kept. */
export const UNCONFIRMED_ROW_TEXT = "No reply from the server for this answer: it may have gone out. Your draft is kept; check before sending again.";
export function unconfirmedText(item: Pick<DecisionItem, "ask" | "lean" | "alts"> | undefined, ans: AnswerPayloadItem): string {
  const what = item ? formatSentChoiceSummary(item, ans, Infinity) : ans.text ?? ans.choice;
  return `Not confirmed (no reply from the server, it may have gone out), kept as a draft: ${item?.ask ?? ans.id} · ${what}`;
}

/** The second lock found an ask another place is sending: nothing went out from this bar. */
export const NOT_SENT_ELSEWHERE_TEXT = "Not sent: another place is sending these answers. Your drafts are kept.";

/** M3: shared confirmation for answers delivered after their Send bar closed ("Sent 1 answer: <ask> · <answer>"). */
export function sentNoticeText(sent: readonly { ask: string; summary: string }[]): string {
  return `Sent ${sent.length} ${sent.length === 1 ? "answer" : "answers"}: ${sent.map((d) => `${d.ask} · ${d.summary}`).join("; ")}`;
}

/** Plain-text excerpt rendered inside the `Show source` disclosure (never markdown or HTML). */
export function sourceExcerptText(item: Pick<DecisionItem, "context" | "rawText">): string {
  if (typeof item.context === "string" && item.context.trim().length > 0) return item.context;
  if (typeof item.rawText === "string" && item.rawText.trim().length > 0) return item.rawText;
  return "No source message excerpt available.";
}

function SourceDisclosure({
  item,
  open: isSourceOpen,
  onToggle,
}: {
  item: DecisionItem;
  open: boolean;
  onToggle: () => void;
}) {
  if (!hasSourceDisclosure(item)) return null;
  const bodyId = `boring-decision-source-body-${item.id}`;
  return (
    <div className="boring-decision-source" data-testid={`boring-decision-source-${item.id}`}>
      <button
        type="button"
        className="boring-decision-source-toggle"
        data-testid={`boring-decision-source-toggle-${item.id}`}
        aria-expanded={isSourceOpen}
        aria-controls={bodyId}
        onClick={onToggle}
      >
        {isSourceOpen ? "Hide source ▴" : "Show source ▾"}
      </button>
      {isSourceOpen && (
        <div
          id={bodyId}
          className="boring-decision-source-body"
          data-testid={bodyId}
          role="region"
          aria-label={`Source excerpt for ${item.ask}`}
          tabIndex={0}
        >
          {sourceExcerptText(item)}
        </div>
      )}
    </div>
  );
}

/** Group open feed items (excluding offscreen) by Squad, preserving oldest-first order inside each Squad and across Squads. */
export function groupFeedBySquad(items: DecisionItem[]): { squad: string; squadName: string; items: DecisionItem[] }[] {
  const sorted = [...items].sort((a, b) => a.ts - b.ts);
  const bySquad = new Map<string, { squad: string; squadName: string; items: DecisionItem[] }>();
  for (const item of sorted) {
    const key = item.squad.toLowerCase();
    let grp = bySquad.get(key);
    if (!grp) {
      grp = { squad: item.squad, squadName: item.squadName || item.squad, items: [] };
      bySquad.set(key, grp);
    }
    grp.items.push(item);
  }
  return [...bySquad.values()];
}

/** UX R38 m3: order the status strip's Squads like the feed (Squads with feed items first, in feed order); the rest keep their order. */
export function orderStripLikeFeed<T extends { squadId: string }>(groups: readonly T[], feed: readonly { squad: string }[]): T[] {
  const rank = new Map(feed.map((g, i) => [g.squad.toLowerCase(), i] as const));
  const r = (g: T) => rank.get(g.squadId.toLowerCase()) ?? feed.length;
  return groups.map((g, i) => ({ g, i })).sort((a, b) => r(a.g) - r(b.g) || a.i - b.i).map((x) => x.g);
}

/** Build the POST /__vibesquad/decisions/answer payload from staged selections, in feed order. */
export function buildAnswerBatch(items: DecisionItem[], staged: Readonly<Record<string, StagedChoice>>): AnswerPayloadItem[] {
  const out: AnswerPayloadItem[] = [];
  for (const item of items) {
    const sel = staged[item.id];
    if (!sel) continue;
    if (sel.choice === "reply") {
      const text = sel.text.trim();
      if (!text) continue;
      out.push({ id: item.id, choice: "reply", text });
    } else if (sel.choice === "dismiss") {
      out.push({ id: item.id, choice: "dismiss" });
    } else {
      const text = typeof sel.text === "string" ? sel.text.trim() : "";
      // C2b: a lean that names a lettered option is that option: send one consistent answer (the option's definition).
      const li = sel.choice === "lean" ? resolveLeanAlt(item) : -1;
      const choice = li >= 0 ? (`alt:${li}` as const) : sel.choice;
      out.push(text ? { id: item.id, choice, text } : { id: item.id, choice });
    }
  }
  return out;
}

/** Pure state transition for toggling an option/dismiss choice while preserving any typed reply on mixed asks (C2). */
export function applyChoiceToggle(cur: Readonly<Record<string, StagedChoice>>, id: string, next: StagedChoice): Record<string, StagedChoice> {
  const prev = cur[id];
  if (next.choice === "dismiss" || next.choice === "reply") {
    if (prev && prev.choice === next.choice && (prev.choice !== "reply" || (next.choice === "reply" && prev.text === next.text))) {
      const copy = { ...cur };
      delete copy[id];
      return copy;
    }
    return { ...cur, [id]: next };
  }
  const existingText = prev && prev.choice !== "dismiss" ? prev.text : undefined;
  if (prev && prev.choice === next.choice) {
    if (existingText && existingText.trim()) return { ...cur, [id]: { choice: "reply", text: existingText } };
    const copy = { ...cur };
    delete copy[id];
    return copy;
  }
  const mergedText = next.text ?? existingText;
  return { ...cur, [id]: mergedText ? { choice: next.choice, text: mergedText } : { choice: next.choice } };
}

/** Pure state transition for editing a card's reply input while preserving any selected option on mixed asks (C2). */
export function applyReplyText(cur: Readonly<Record<string, StagedChoice>>, id: string, text: string): Record<string, StagedChoice> {
  const prev = cur[id];
  if (prev && prev.choice !== "reply" && prev.choice !== "dismiss") {
    return { ...cur, [id]: text ? { choice: prev.choice, text } : { choice: prev.choice } };
  }
  if (!text.trim()) {
    if (!prev || prev.choice === "dismiss") return cur as Record<string, StagedChoice>;
    const copy = { ...cur };
    delete copy[id];
    return copy;
  }
  return { ...cur, [id]: { choice: "reply", text } };
}

/** Match the newest `done` or `decision` log entry for a lane (matches by laneId, `@code`, or code). */
export function lastLaneLogEvent(entries: FeedEntry[], laneId: string, code: string): { text: string; type: "done" | "decision"; ts: string } | null {
  const targets = new Set<string>();
  if (laneId) targets.add(laneId.toLowerCase());
  if (code) {
    const c = code.replace(/^@/, "").toLowerCase();
    targets.add(c);
    targets.add(`@${c}`);
  }
  let best: { text: string; type: "done" | "decision"; ts: string; t: number } | null = null;
  for (const e of entries) {
    if (e.type !== "done" && e.type !== "decision") continue;
    const el = String(e.lane ?? "").trim().toLowerCase();
    if (!el || !targets.has(el)) continue;
    const t = Date.parse(e.ts);
    const ms = Number.isFinite(t) ? t : 0;
    if (!best || ms >= best.t) best = { text: e.text, type: e.type, ts: e.ts, t: ms };
  }
  return best ? { text: best.text, type: best.type, ts: best.ts } : null;
}

/** Does an open decision belong to this strip lane? Matches lane id or `@code`; the Desk line takes hub-level asks. */
export function decisionMatchesLane(item: Pick<DecisionItem, "squad" | "lane">, squadId: string, laneId: string, code: string): boolean {
  if (item.squad.toLowerCase() !== squadId.toLowerCase()) return false;
  const l = String(item.lane ?? "").replace(/^@/, "").trim().toLowerCase();
  if (laneId === "_desk") return l === "" || l === "desk" || l === "hub" || l === squadId.toLowerCase();
  return l === laneId.toLowerCase() || (Boolean(code) && l === code.replace(/^@/, "").toLowerCase());
}

/** A lane is quiet when it has nothing for the owner: idle/no lead, no open decision, and no event within QUIET_LANE_MS. */
export function isQuietLane(line: StatusLaneLine, now: number): boolean {
  if (line.openDecisions > 0) return false;
  if (line.leadState !== "idle" && line.leadState !== "none") return false;
  return !line.lastTs || now - line.lastTs > QUIET_LANE_MS;
}

/** Split one Squad's lanes into the always-visible lines (Desk first, then lanes needing the owner, then the rest) and the quiet fold. */
export function splitQuietLanes(lanes: StatusLaneLine[], now: number): { shown: StatusLaneLine[]; quiet: StatusLaneLine[] } {
  const rank = (l: StatusLaneLine) => (l.openDecisions > 0 || l.leadState === "needs-you" || l.leadState === "error" ? 0 : 1);
  const desk = lanes.filter((l) => l.laneId === "_desk");
  const rest = lanes.filter((l) => l.laneId !== "_desk");
  const quiet = rest.filter((l) => isQuietLane(l, now));
  const live = rest.filter((l) => !isQuietLane(l, now));
  const sorted = [...live.filter((l) => rank(l) === 0), ...live.filter((l) => rank(l) === 1)];
  return { shown: [...desk, ...sorted], quiet };
}

/** Footer counts that explain each other: total = here (feed) + off-screen (UX R37 m2). */
export function decisionSummary(items: Pick<DecisionItem, "kind" | "lean">[]): string {
  if (items.length === 0) return "All clear across Squads";
  const off = items.filter((i) => classifyDecisionRow(i) === "offscreen").length;
  return `${items.length} open · ${items.length - off} here · ${off} off-screen`;
}

function leadStateOf(lead: { agent: { status?: string }; attention?: { tone?: string } | null } | null | undefined, needsYou: number): StatusLaneLine["leadState"] {
  if (!lead) return needsYou > 0 ? "needs-you" : "none";
  if (lead.agent.status === "error" || lead.attention?.tone === "error") return "error";
  if (needsYou > 0 || (lead.attention && lead.attention.tone !== "finished")) return "needs-you";
  if (lead.agent.status === "running") return "running";
  return "idle";
}

/** Build the live status strip grouped by Squad: one compact line per lane (Desk, Bugs if present, and every pinned lane). */
export function buildStatusStrip(views: TeamView[], logsByTeam: Readonly<Record<string, FeedEntry[]>>, now = Date.now(), openItems: readonly DecisionItem[] = []): StatusSquadGroup[] {
  return views.map((view) => {
    const entries = logsByTeam[view.team.id] ?? [];
    const zones = skyZonesFor(view);
    const bugs = quickBugsChipState(view);
    const lanes: StatusLaneLine[] = [];
    const openFor = (laneId: string, code: string) => openItems.filter((i) => decisionMatchesLane(i, view.team.id, laneId, code)).length;
    const tsOf = (iso: string | undefined) => { const t = iso ? Date.parse(iso) : NaN; return Number.isFinite(t) ? t : 0; };

    // Hub / Desk line (Overlord)
    const hubEv = lastLaneLogEvent(entries, view.team.id, "") ?? lastLaneLogEvent(entries, "hub", "");
    const ov = zones.overlord.member;
    const ovNeeds = ov?.attention && ov.attention.tone !== "finished" ? 1 : 0;
    lanes.push({
      key: `${view.team.id}|_desk`,
      squadId: view.team.id,
      laneId: "_desk",
      label: "Desk",
      code: "",
      leadState: leadStateOf(ov, ovNeeds),
      lastEvent: hubEv?.text ?? "",
      lastEventType: hubEv?.type ?? "",
      age: hubEv ? formatAge(Date.parse(hubEv.ts), now) : ov?.agent.updatedAt ? formatAge(Date.parse(ov.agent.updatedAt), now) : "",
      openAgentId: zones.overlord.agentId ?? zones.riffbot.agentId ?? null,
      lastTs: hubEv ? tsOf(hubEv.ts) : tsOf(ov?.agent.updatedAt),
      openDecisions: openFor("_desk", ""),
    });

    // Bugs line if the Squad has a Bugs lane
    if (bugs.pin) {
      const bEv = lastLaneLogEvent(entries, bugs.pin.lane.id, "bug");
      lanes.push({
        key: `${view.team.id}|_bugs`,
        squadId: view.team.id,
        laneId: bugs.pin.lane.id,
        label: "Bugs",
        code: "@bug",
        leadState: leadStateOf(bugs.pin.lead, bugs.needsYou),
        lastEvent: bEv?.text ?? "",
        lastEventType: bEv?.type ?? "",
        age: bEv ? formatAge(Date.parse(bEv.ts), now) : "",
        openAgentId: (isLive(bugs.pin.lead) ? bugs.pin.lead?.agent.id : null) ?? liveBuddyId(bugs.pin) ?? null,
        lastTs: bEv ? tsOf(bEv.ts) : 0,
        openDecisions: openFor(bugs.pin.lane.id, "@bug"), // the @bug code already matches lane "bug" asks: count each once
      });
    }

    // Feature lanes
    const pinned = pinsForSquad(view).pinned.filter((p) => !isHubPin(p) && p.lane.id !== view.team.id && p.lane.id !== bugs.pin?.lane.id);
    for (const pin of pinned) {
      const name = laneDisplayName(view.team, pin.lane.id, [pin.lane]);
      const code = laneCode({ lanes: [...(view.team.lanes ?? []), ...(pin.lane.dynamic ? [] : [pin.lane])] }, pin.lane.id);
      const ev = lastLaneLogEvent(entries, pin.lane.id, code);
      const lead = pin.lead;
      const openAgentId = (isLive(lead) ? lead?.agent.id : null) ?? liveBuddyId(pin) ?? null;
      const stamp = ev ? Date.parse(ev.ts) : lead?.agent.updatedAt ? Date.parse(lead.agent.updatedAt) : pin.brainstorm?.agent.updatedAt ? Date.parse(pin.brainstorm.agent.updatedAt) : NaN;
      lanes.push({
        key: `${view.team.id}|${pin.lane.id}`,
        squadId: view.team.id,
        laneId: pin.lane.id,
        label: name,
        code,
        leadState: leadStateOf(lead, pin.needsYou ?? 0),
        lastEvent: ev?.text ?? "",
        lastEventType: ev?.type ?? "",
        age: Number.isFinite(stamp) ? formatAge(stamp, now) : "",
        openAgentId,
        lastTs: Number.isFinite(stamp) ? stamp : 0,
        openDecisions: openFor(pin.lane.id, code),
      });
    }

    return { squadId: view.team.id, squadName: view.team.name, view, lanes };
  });
}

// ---- Demo fallback (12 items across 3 Squads; zero personal identifiers) ----------------------

export function demoDecisionItems(now = Date.now()): DecisionItem[] {
  const m = (mins: number) => now - mins * 60_000;
  return [
    { id: "ny-00000000000000000001", source: "log", squad: "vibesquad", squadName: "VibeSquad", lane: "desk", askerId: "demo-desk-ld", asker: { id: "demo-desk-ld", title: "Desk · Lead 2", live: true }, ask: "Make Decision Desk the default Normal landing page?", decides: "Sets whether opening the app lands on Decision Desk or Project Overview", lean: "Yes, default landing + sidebar entry", alts: ["Sidebar entry only"], kind: "yesno", structured: true, ts: m(95) },
    { id: "ny-00000000000000000002", source: "log", squad: "vibesquad", squadName: "VibeSquad", lane: "ade", askerId: "demo-ade-ld", asker: { id: "demo-ade-ld", title: "ADE · Lead 1", live: true }, ask: "Merge URL history cleanup into master now?", decides: "Ships U1+U2 Back/Forward fixes ahead of the next beta cut", lean: "Merge after green suite", alts: ["Hold for D4 bundle"], kind: "yesno", structured: true, sourceIds: ["ny-00000000000000000002", "ny-00000000000000000022", "ny-00000000000000000023"], groupSize: 3, askedBy: [{ squad: "vibesquad", lane: "ade" }, { squad: "vibesquad", lane: "desk" }, { squad: "vibesquad", lane: "bug" }], ts: m(82) },
    { id: "ny-00000000000000000003", source: "log", squad: "vibesquad", squadName: "VibeSquad", lane: "bug", askerId: "demo-bug-ld", asker: { id: "demo-bug-ld", title: "Bugs · Lead 1", live: true }, ask: "Which default timeout (ms) should idle worker health checks use?", decides: "Controls when quiet workers flip to stalled in the sidebar", lean: "", alts: [], kind: "answer", structured: true, ts: m(74) },
    { id: "ny-00000000000000000004", source: "log", squad: "vibesquad", squadName: "VibeSquad", lane: "release-desk", askerId: "demo-rel-ld", asker: { id: "demo-rel-ld", title: "Release · Lead 1", live: true }, ask: "Sign and publish v1.14.2 beta to the desktop updater", decides: "Pushes the signed installer to beta testers", lean: "", alts: [], kind: "offscreen", structured: true, ts: m(66) },
    { id: "ny-00000000000000000005", source: "log", squad: "efi", squadName: "Main Game Project", lane: "quests", askerId: "demo-q-ld", asker: { id: "demo-q-ld", title: "Quests · Lead 3", live: true }, ask: "Keep daily bounty resets at 00:00 UTC or align to server midnight?", decides: "Changes quest rollover timing for all players", lean: "Keep 00:00 UTC", alts: ["Align to server local midnight", "Rolling 24h per player"], kind: "yesno", structured: true, ts: m(58) },
    { id: "ny-00000000000000000006", source: "log", squad: "efi", squadName: "Main Game Project", lane: "combat", askerId: "demo-c-ld", asker: { id: "demo-c-ld", title: "Combat · Lead 1", live: true }, ask: "Drop legacy parry buffer window from 180ms to 120ms?", decides: "Tightens parry timing across melee weapons", lean: "Drop to 120ms", alts: ["Try 150ms first"], kind: "yesno", structured: true, inferred: true, ts: m(49) },
    { id: "ny-00000000000000000007", source: "log", squad: "efi", squadName: "Main Game Project", lane: "world", askerId: "demo-w-ld", asker: { id: "demo-w-ld", title: "World · Lead 2", live: true }, ask: "What max player cap should the harbor zone use for stress tests?", decides: "Sets the bot spawn count in the harbor benchmark", lean: "", alts: [], kind: "answer", structured: true, ts: m(41) },
    { id: "ny-00000000000000000008", source: "log", squad: "efi", squadName: "Main Game Project", lane: "audio", askerId: "demo-a-ld", asker: { id: "demo-a-ld", title: "Audio · Lead 1", live: true }, ask: "Playtest the rain reverb mix on studio headphones", decides: "Unblocks final mastering of ambient weather stems", lean: "", alts: [], kind: "offscreen", structured: true, ts: m(34) },
    { id: "ny-00000000000000000009", source: "log", squad: "studio-tools", squadName: "Studio Tools", lane: "exporter", askerId: "demo-ex-ld", asker: { id: "demo-ex-ld", title: "Exporter · Lead 1", live: true }, ask: "Switch sprite atlas packing from shelf to maxrects?", decides: "Cuts atlas VRAM by ~18% and regenerates sprite manifests", lean: "Switch to maxrects", alts: ["Keep shelf packer"], kind: "yesno", structured: true, sourceIds: ["ny-00000000000000000009", "ny-00000000000000000019"], groupSize: 2, ts: m(27) },
    { id: "ny-00000000000000000010", source: "log", squad: "studio-tools", squadName: "Studio Tools", lane: "importer", askerId: "demo-im-ld", asker: { id: "demo-im-ld", title: "Importer · Lead 1", live: true }, ask: "Allow non-power-of-two textures in dev builds?", decides: "Relaxes asset import validation outside release builds", lean: "Warn in dev, error in release", alts: ["Error everywhere"], kind: "yesno", structured: true, ts: m(19) },
    { id: "ny-00000000000000000011", source: "log", squad: "studio-tools", squadName: "Studio Tools", lane: "ci", askerId: "demo-ci-ld", asker: { id: "demo-ci-ld", title: "CI · Lead 1", live: true }, ask: "Which artifact retention window (days) do we want for nightly builds?", decides: "Sets storage cleanup policy on the build bucket", lean: "", alts: [], kind: "answer", structured: true, ts: m(12) },
    { id: "ny-00000000000000000012", source: "log", squad: "studio-tools", squadName: "Studio Tools", lane: "billing", askerId: "demo-bi-ld", asker: { id: "demo-bi-ld", title: "Billing · Lead 1", live: true }, ask: "Approve the $20/mo build-cache storage upgrade", decides: "Increases remote cache quota for CI runners", lean: "", alts: [], kind: "offscreen", structured: true, ts: m(6) },
    {
      id: "ny-00000000000000000013",
      source: "log",
      squad: "vibesquad",
      squadName: "VibeSquad",
      lane: "desk",
      askerId: "demo-desk-ld",
      asker: { id: "demo-desk-ld", title: "Overlord", live: true },
      ask: "Partial-fill entry handling: A, B, or C? Also add a veto window on the check-5 same-ticker block?",
      decides: "A spec change for partial-fill entries, plus whether the owner can veto the check-5 block",
      lean: "",
      alts: [
        "A: fill-or-kill at entry — cancel the order unless it fills completely",
        "B: keep the partial fill and resize the stop to the filled size",
        "C: top up the remainder at the next bar's open",
      ],
      kind: "yesno",
      structured: false,
      inferred: true,
      context: [
        "Partial fills are the last open question on the entry path.",
        "A) fill-or-kill at entry: cancel the order unless it fills completely",
        "B) keep the partial fill and resize the stop to the filled size",
        "C) top up the remainder at the next bar's open",
        "Separately: should I add a 30s veto window on the check-5 same-ticker block?",
      ].join("\n"),
      ts: m(4),
    },
    {
      id: "ny-00000000000000000014",
      source: "label",
      squad: "studio-tools",
      squadName: "Studio Tools",
      lane: "ci",
      askerId: "demo-ci-ld",
      asker: { id: "demo-ci-ld", title: "CI · Lead 1", live: true },
      ask: "U11 survivorship: (a) survivor-only with coverage %, or (b) stop at A1?",
      decides: "Sets U11 scope and whether delisted rows are deferred",
      lean: "",
      alts: [
        "a: survivor-only — keep only listed tickers and report coverage %",
        "b: stop at A1 — ship the A1 universe and defer delisted data",
      ],
      kind: "yesno",
      structured: false,
      inferred: true,
      context: [
        "U11 needs a call on survivorship before we freeze the dataset.",
        "(a) survivor-only: keep only listed tickers and report coverage %",
        "(b) stop at A1: ship the A1 universe and defer delisted data",
      ].join("\n"),
      ts: m(2),
    },
  ];
}

// ---- One empty-state rule ----
// One rule for "is it safe to say nothing is waiting?". Every surface that prints an empty state from decision data
// (Needs-you column, Direction queue summary, the right rail) asks this function instead of deciding for itself.

export type DecisionEmptyInput = {
  /** A load of the decisions feed has completed (success or failure). */
  loaded: boolean;
  /** The last load failed or the link is down. */
  error: boolean;
  /** Asks the owner can see on this surface. */
  visible: number;
  /** Open asks the project filter hides. */
  hidden: number;
  /** Count from the last successful load; null until one has succeeded. */
  lastKnown: number | null;
};

export type DecisionEmptyState =
  | { kind: "checking" }
  | { kind: "unknown"; lastKnown: number | null }
  | { kind: "hidden"; hidden: number }
  | { kind: "items" }
  | { kind: "clear" };

/** Precedence: unknown > checking > items > hidden > clear. Only "clear" may say "All clear" or "No open decisions". */
export function decisionEmptyState(input: DecisionEmptyInput): DecisionEmptyState {
  if (input.error) return { kind: "unknown", lastKnown: input.lastKnown };
  if (!input.loaded) return { kind: "checking" };
  if (input.visible > 0) return { kind: "items" };
  if (input.hidden > 0) return { kind: "hidden", hidden: input.hidden };
  return { kind: "clear" };
}

export const CHECKING_COPY = "Checking decisions…";
/** The one wording for the unknown state; the raw error stays in a tooltip. */
export const unknownCopy = (lastKnown: number | null) => `Status unknown. Can't reach decisions${lastKnown === null ? "" : ` (last known: ${lastKnown})`}.`;
export const hiddenCopy = (hidden: number) => `${hidden} hidden by the filter`;

// ---- Shared decision feed store (keeps sidebar `Decisions · N` badge synced with the page) ----

type DecisionStoreState = {
  items: DecisionItem[];
  loaded: boolean;
  /** A load has succeeded at least once (the count in the store is real, not a default). */
  everOk?: boolean;
  updatedAt?: number | null;
  loading: boolean;
  error: string | null;
  demoFallback: boolean;
};

let storeState: DecisionStoreState = { items: [], loaded: false, updatedAt: null, loading: false, error: null, demoFallback: false };
const seenDecisionItems = new Map<string, DecisionItem>();
const storeSubs = new Set<() => void>();
let feedEpoch = 0;
let inFlightFetch: { promise: Promise<void>; epoch: number; abort: AbortController } | null = null;

function rememberDecisionItems(items: readonly DecisionItem[]): void {
  const { drafts, locked } = getDecisionDrafts();
  const open = new Set(items.map((i) => i.id));
  for (const item of items) seenDecisionItems.set(item.id, item);
  for (const id of [...seenDecisionItems.keys()]) {
    if (!open.has(id) && !(id in drafts) && !locked.has(id)) seenDecisionItems.delete(id);
  }
}

function describeGoneDraft(id: string, d: StagedChoice, fallback?: ReadonlyMap<string, DecisionItem>): { ask: string; answer: string } {
  const it = fallback?.get(id) ?? seenDecisionItems.get(id);
  return { ask: it?.ask ?? id, answer: it ? formatGoneChoiceSummary(it, d.choice === "dismiss" ? { choice: "dismiss" } : d) : draftTypedText(d) || d.choice };
}

function setStore(next: Partial<DecisionStoreState>) {
  storeState = { ...storeState, ...next };
  if (next.items) rememberDecisionItems(next.items);
  for (const f of storeSubs) f();
}

const subscribeStore = (f: () => void) => {
  storeSubs.add(f);
  return () => void storeSubs.delete(f);
};

export function useOpenDecisions(): DecisionItem[] {
  return useSyncExternalStore(subscribeStore, () => storeState.items, () => storeState.items);
}

export function resetDecisionStoreForTest() {
  storeState = { items: [], loaded: false, updatedAt: null, loading: false, error: null, demoFallback: false };
  seenDecisionItems.clear();
  feedEpoch = 0;
  inFlightFetch = null;
  filterOverrides = null;
  decisionsTimeoutMs = DECISIONS_TIMEOUT_MS;
  resetDecisionDraftsForTest();
  resetClosedMirrorsForTest();
  resetServerChatAsksForTest();
}

/** The decisions feed answers in milliseconds; past this it counts as down. */
export const DECISIONS_TIMEOUT_MS = 10_000;
let decisionsTimeoutMs = DECISIONS_TIMEOUT_MS;
export function setDecisionsTimeoutForTest(ms: number) { decisionsTimeoutMs = ms; }
function raceTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`No answer from the decisions feed within ${Math.round(ms / 1000)}s`)), ms);
    p.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });
}

type FeedRead = { ok: true; data: unknown } | { ok: false; status: number; body: { error?: string } };

function invalidateInFlightDecisions(refresh: boolean): void {
  feedEpoch++;
  if (inFlightFetch) {
    const stale = inFlightFetch;
    inFlightFetch = null;
    stale.abort.abort();
  }
  if (refresh) void refreshDecisions();
}

export async function refreshDecisions(): Promise<void> {
  if (inFlightFetch && inFlightFetch.epoch === feedEpoch) return inFlightFetch.promise;
  if (typeof fetch !== "function") return;
  setStore({ loading: true });
  const abort = new AbortController();
  const myEpoch = feedEpoch;
  // The whole request (headers AND body) sits under the timeout: a stalled body must end as "unknown" with a working Retry.
  const read = async (): Promise<FeedRead> => {
    const res = await fetch("/__vibesquad/decisions", { headers: { accept: "application/json" }, signal: abort.signal });
    if (!res.ok) return { ok: false, status: res.status, body: await res.json().catch(() => ({})) };
    return { ok: true, data: await res.json() };
  };
  const demoFallback = () => setStore({
    items: storeState.demoFallback ? storeState.items : demoDecisionItems(),
    loaded: true,
    everOk: true,
    updatedAt: Date.now(),
    loading: false,
    error: null,
    demoFallback: true,
  });
  const entry: { promise: Promise<void>; epoch: number; abort: AbortController } = { promise: Promise.resolve(), epoch: myEpoch, abort };
  entry.promise = (async () => {
    try {
      const got = await raceTimeout(read(), decisionsTimeoutMs).catch((e) => { abort.abort(); throw e; });
      if (myEpoch !== feedEpoch) return;
      if (!got.ok) {
        if (DEMO) { demoFallback(); return; }
        setStore({ loaded: true, loading: false, error: got.body?.error || `Could not load decisions (${got.status})` });
        return;
      }
      const data = got.data as {
        items?: unknown;
        agentsOk?: unknown;
        chatAsks?: unknown;
        chatAsksOk?: unknown;
        chatAsksUnreadable?: unknown;
        chatAsksUnreadableByProject?: unknown;
      } | null;
      // A 200 without a list is not "nothing open": it reads as unknown.
      if (!Array.isArray(data?.items)) throw new Error("The decisions feed answered without a list");
      if (Array.isArray(data.chatAsks)) {
        const unreadable = typeof data.chatAsksUnreadable === "number" && Number.isFinite(data.chatAsksUnreadable) && data.chatAsksUnreadable > 0
          ? Math.floor(data.chatAsksUnreadable)
          : 0;
        const unreadableByProject = data.chatAsksUnreadableByProject && typeof data.chatAsksUnreadableByProject === "object" && !Array.isArray(data.chatAsksUnreadableByProject)
          ? (data.chatAsksUnreadableByProject as Record<string, unknown>)
          : undefined;
        setServerChatAsks(data.chatAsks as ServerChatAsk[], true, data.chatAsksOk !== false, unreadable, unreadableByProject);
      } else {
        setServerChatAsks([], false, false, 0);
      }
      const agentsKnown = data.agentsOk !== false;
      const items = (data.items as DecisionItem[]).map((i) => (isOlderDecision(i, agentsKnown) ? { ...i, older: true } : i));
      const before = new Map(storeState.items.map((i) => [i.id, i]));
      setStore({ items, loaded: true, everOk: true, updatedAt: Date.now(), loading: false, error: null, demoFallback: false });
      // H1: a draft whose ask left the feed is never dropped silently (typed text stays, with a notice).
      pruneDecisionDrafts(new Set(items.map((i) => i.id)), (id, d) => describeGoneDraft(id, d, before));
    } catch (e) {
      if (myEpoch !== feedEpoch) return;
      if (DEMO) demoFallback();
      else setStore({ loaded: true, loading: false, error: String((e as Error)?.message ?? e) });
    } finally {
      if (inFlightFetch === entry) inFlightFetch = null;
    }
  })();
  inFlightFetch = entry;
  return entry.promise;
}

let decisionViewOpen = false;
const decisionViewSubs = new Set<() => void>();
export function setBoringDecisionView(open: boolean) {
  if (open === decisionViewOpen) return;
  decisionViewOpen = open;
  for (const f of decisionViewSubs) f();
}
const subscribeDecisionView = (f: () => void) => {
  decisionViewSubs.add(f);
  return () => void decisionViewSubs.delete(f);
};
export const getBoringDecisionView = () => decisionViewOpen;
export const useBoringDecisionView = () => useSyncExternalStore(subscribeDecisionView, getBoringDecisionView, () => false);

/** True while a non-cockpit station panel covers the mounted Decide page (CSS hides Decide, so the fallback dock shows answer notices, idea-3579). */
let stationCoversDecide = false;
const stationCoverSubs = new Set<() => void>();
export function setStationCoversDecide(covered: boolean) {
  if (covered === stationCoversDecide) return;
  stationCoversDecide = covered;
  for (const f of stationCoverSubs) f();
}
const subscribeStationCover = (f: () => void) => {
  stationCoverSubs.add(f);
  return () => void stationCoverSubs.delete(f);
};
export const getStationCoversDecide = () => stationCoversDecide;
export const useStationCoversDecide = () => useSyncExternalStore(subscribeStationCover, getStationCoversDecide, () => false);

const EMPTY_OVERRIDES: DecisionFilterOverrides = {};
let filterOverrides: DecisionFilterOverrides | null = null;
const filterSubs = new Set<() => void>();
function getFilterOverrides(): DecisionFilterOverrides {
  if (filterOverrides === null) filterOverrides = readDecisionFilterOverrides();
  return filterOverrides;
}
function setFilterOverrides(next: DecisionFilterOverrides) {
  filterOverrides = next;
  writeDecisionFilterOverrides(next);
  for (const f of filterSubs) f();
}
const subscribeFilterOverrides = (f: () => void) => {
  filterSubs.add(f);
  return () => void filterSubs.delete(f);
};

/** Station badge retains the last count when the shared feed refresh fails. */
export function useDecisionRefreshError(): boolean {
  return useSyncExternalStore(subscribeStore, () => Boolean(storeState.error), () => false);
}

const deferredOpeners = new WeakMap<HTMLDetailsElement, () => void>();

/** Scroll to (and focus) the answerable card for an ask; opens its Deferred fold if needed. */
export function jumpToAnswerColumnCard(itemId: string): void {
  revealDecisionCard(`${DECISION_CARD_ID_PREFIX}${itemId}`, (fold) => {
    if (fold) deferredOpeners.get(fold)?.();
  });
}

/** A decisions load has completed (success or failure). Until then no surface may claim "all clear". */
export function useDecisionLoaded(): boolean {
  return useSyncExternalStore(subscribeStore, () => storeState.loaded, () => false);
}
/** True only when decisions have loaded and the last read succeeded. */
export function useDecisionKnown(): boolean {
  return useSyncExternalStore(subscribeStore, () => storeState.loaded && !storeState.error, () => false);
}
/** Timestamp (ms) of the last successful decisions load, or null. */
export function useDecisionUpdatedAt(): number | null {
  return useSyncExternalStore(subscribeStore, () => storeState.updatedAt ?? null, () => null);
}
/** Open asks in the store, whatever the project filter hides. */
export function useAllOpenDecisionCount(): number {
  return useSyncExternalStore(subscribeStore, () => storeState.items.length, () => 0);
}

/** Last count the store holds while the decisions link is down (the unknown-gate "last known: N"). */
export function useDecisionLastKnown(): number | null {
  return useSyncExternalStore(subscribeStore, () => (storeState.everOk ? storeState.items.length : null), () => null);
}
/** "last known: N" tail, omitted until a load has succeeded (R7 C). */
export const lastKnownTail = (n: number | null) => (n === null ? "" : ` (last known: ${n})`);

export function useDecisionScope(views: TeamView[], folders: FolderDef[], initialProject: string | null) {
  const items = useOpenDecisions();
  const proposalCounts = useProposalCounts();
  const savedOverrides = useSyncExternalStore(subscribeFilterOverrides, getFilterOverrides, () => EMPTY_OVERRIDES);
  const [session, setSession] = useState<{ project: string | null; overrides: DecisionFilterOverrides } | null>(null);
  useEffect(() => { setSession(null); }, [initialProject]);

  const overrides = useMemo(() => {
    if (!initialProject) return savedOverrides;
    if (session?.project === initialProject) return session.overrides;
    const project = initialProject.toLowerCase();
    const ids = [...views.map(view => view.team.id), ...items.map(item => item.squad)];
    return Object.fromEntries(ids.map(id => [id.toLowerCase(), id.toLowerCase() === project]));
  }, [initialProject, savedOverrides, session, views, items]);

  const updateOverrides = (next: DecisionFilterOverrides) => {
    if (initialProject) setSession({ project: initialProject, overrides: next });
    else setFilterOverrides(next);
  };
  const savedPills = useMemo(() => buildDecisionPills(views, folders, items, savedOverrides, proposalCounts), [views, folders, items, savedOverrides, proposalCounts]);
  const pills = useMemo(() => initialProject ? buildDecisionPills(views, folders, items, overrides, proposalCounts) : savedPills,
    [views, folders, items, overrides, proposalCounts, initialProject, savedPills]);
  const visibleIds = useMemo(() => visibleSquadIds(pills.all), [pills.all]);
  const portfolioItems = useMemo(() => filterDecisionItems(items, visibleSquadIds(savedPills.all)), [items, savedPills]);
  const visibleItems = useMemo(() => initialProject ? filterDecisionItems(items, visibleIds) : portfolioItems,
    [items, visibleIds, initialProject, portfolioItems]);
  const waitingProposals = [...visibleIds].reduce((n, id) => n + (proposalCounts[id] ?? 0), 0);
  const totalProposals = Object.values(proposalCounts).reduce((n, count) => n + count, 0);
  return { overrides, updateOverrides, pills, visibleIds, visibleItems, portfolioItems, waitingProposals, totalProposals, proposalCounts };
}

export function useDecisionRefresh(): void {
  useEffect(() => {
    void refreshDecisions();
    if (typeof window === "undefined") return;
    const h = window.setInterval(() => void refreshDecisions(), 15_000);
    return () => window.clearInterval(h);
  }, []);
}

/** Server cap per answer request (mirrors DECISIONS_MAX_BATCH in server/decisions.mjs; a test pins them equal). */
export const ANSWER_CHUNK_SIZE = 25;

export type ChunkedSendResult = {
  results: AnswerResultItem[];
  /** Answers never accepted by the server (the failed chunk and everything after it); they stay staged. */
  unsent: AnswerPayloadItem[];
  /** Request-level error from the chunk that stopped the send, if any. */
  error?: string;
  requests: number;
};

/** Send a batch in chunks of <=ANSWER_CHUNK_SIZE in order. Stops at the first request-level failure (a server error usually repeats), leaving the rest unsent. */
export async function sendAnswersInChunks(
  batch: readonly AnswerPayloadItem[],
  dispatch: (chunk: AnswerPayloadItem[]) => Promise<{ ok: boolean; results: AnswerResultItem[]; error?: string }>,
  onProgress?: (sent: number, total: number) => void,
): Promise<ChunkedSendResult> {
  const results: AnswerResultItem[] = [];
  let requests = 0;
  for (let i = 0; i < batch.length; i += ANSWER_CHUNK_SIZE) {
    const chunk = batch.slice(i, i + ANSWER_CHUNK_SIZE);
    requests++;
    let res: { ok: boolean; results: AnswerResultItem[]; error?: string };
    try {
      res = await dispatch(chunk);
    } catch (e) {
      res = { ok: false, results: [], error: e instanceof Error ? e.message : String(e) };
    }
    if (res.error) return { results, unsent: batch.slice(i), error: res.error, requests };
    results.push(...res.results);
    onProgress?.(Math.min(i + chunk.length, batch.length), batch.length);
  }
  return { results, unsent: [], requests };
}

/** Synchronous re-entrancy guard: a ref flips before any React state commits, so a double click or the undo timer can't run two sends. */
export async function runExclusive<T>(flag: { current: boolean }, fn: () => Promise<T>): Promise<T | undefined> {
  if (flag.current) return undefined;
  flag.current = true;
  try {
    return await fn();
  } finally {
    flag.current = false;
  }
}

/** Banner for a send that stopped at a request-level error. Counts delivered answers, and per-answer failures stay staged too. */
export function partialFailureText(delivered: number, total: number, unsent: number, failed: number, error: string): string {
  return `Sent ${delivered} of ${total}; ${unsent + failed} still staged${failed > 0 ? ` (${failed} failed)` : ""}: ${error}`;
}

/** Left bar status while a send is in flight. */
export function sendingStatusText(progress: { sent: number; total: number } | null): string {
  return progress && progress.total > ANSWER_CHUNK_SIZE ? `Sending ${progress.sent} of ${progress.total} answers…` : "Sending answers…";
}

/** Label for the bar's Undo control: makes it unmistakable that Undo cancels the whole waiting batch. */
export function undoButtonLabel(pendingCount: number): string {
  return pendingCount > 1 ? `Undo all ${pendingCount}` : "Undo";
}

/** Label for a single card's Undo control: keeps the button short; callers put the full question in aria-label. */
export function singleUndoLabel(_ask: string, pendingCount: number, _max = 28): string {
  return pendingCount <= 1 ? "Undo" : "Undo this";
}

/** True when the server rejected an answer because the ask is no longer open. */
function isUnknownOrClosedError(err: string | undefined): boolean {
  return Boolean(err && err.trim().toLowerCase() === "unknown or closed decision id");
}

/** True when a 409 error says the ask was already answered (never matches an in-flight "being sent" conflict). */
function isAlreadyAnsweredError(err: string | undefined): boolean {
  return Boolean(err && /\balready answered\b/i.test(err) && !/\bbeing sent\b/i.test(err));
}

function closeAlreadyAnswered(ids: Iterable<string>): void {
  const closed = new Set(ids);
  if (closed.size === 0) return;
  setStore({ items: storeState.items.filter((i) => !closed.has(i.id)) });
  clearDecisionDrafts(closed);
  invalidateInFlightDecisions(true);
}

export async function dispatchAnswerBatch(batch: AnswerPayloadItem[], note = ""): Promise<{ ok: boolean; results: AnswerResultItem[]; error?: string }> {
  if (storeState.demoFallback) {
    const closed = new Set(batch.map((b) => b.id));
    setStore({ items: storeState.items.filter((i) => !closed.has(i.id)) });
    clearDecisionDrafts(closed);
    clearAnswerNoticesForAsks(closed);
    invalidateInFlightDecisions(false);
    return { ok: true, results: batch.map((b) => ({ id: b.id, choice: b.choice, status: b.choice === "dismiss" ? "dismissed" : "delivered" })) };
  }
  const res = await fetch("/__vibesquad/decisions/answer", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(buildAnswerRequestBody(batch, note)),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 409) {
      if (Array.isArray(body?.results) && body.results.length > 0) {
        const results = body.results as AnswerResultItem[];
        const closed = results.filter((r) => r.status === "delivered" || r.status === "dismissed" || r.already).map((r) => r.id);
        const resolved = results.filter((r) => r.status === "delivered" || r.status === "dismissed").map((r) => r.id);
        if (closed.length > 0) closeAlreadyAnswered(closed);
        if (resolved.length > 0) clearAnswerNoticesForAsks(resolved);
        return { ok: false, results };
      }
      if (isAlreadyAnsweredError(body?.error)) {
        const target = typeof body?.id === "string" ? batch.find((b) => b.id === body.id) : batch.length === 1 ? batch[0] : undefined;
        if (target) {
          closeAlreadyAnswered([target.id]);
          return {
            ok: false,
            results: [{ id: target.id, choice: target.choice, status: "rejected", already: true, error: body?.error || "already answered" }],
          };
        }
      }
    }
    return { ok: false, results: [], error: body?.error || `Answer request failed (${res.status})` };
  }
  const results = Array.isArray(body?.results) ? (body.results as AnswerResultItem[]) : [];
  // L4: a 200 that says ok:false and reports no answer took nothing: a request-level failure, so every draft is kept.
  if (!body?.ok && results.length === 0) return { ok: false, results: [], error: body?.error || "The server did not take the answers" };
  const resolved = results.filter((r) => r.status === "delivered" || r.status === "dismissed").map((r) => r.id);
  const closed = new Set(results.filter((r) => r.status === "delivered" || r.status === "dismissed" || r.already).map((r) => r.id));
  const hasClosedErr = results.some((r) => r.status === "rejected" && !r.already && isUnknownOrClosedError(r.error));
  if (closed.size > 0) {
    setStore({ items: storeState.items.filter((i) => !closed.has(i.id)) });
    clearDecisionDrafts(closed);
  }
  if (resolved.length > 0) clearAnswerNoticesForAsks(resolved);
  if (closed.size > 0 || hasClosedErr) invalidateInFlightDecisions(true);
  return { ok: Boolean(body?.ok), results };
}

type SweepTarget = {
  path: string;
  kind: "worktree" | "scratch";
  bytes: number;
  capped: boolean;
  owner: string | null;
};

type SweepPreview = {
  cardId: string;
  verb: "sweep-apply";
  project: string;
  previewHash: string;
  liveRoster: { status: "checked" | "unavailable"; excluded: number };
  targets: SweepTarget[];
};

type SweepOutcome = { path: string; action: string; reason: string | null };
type SweepRetryReason = "live-cwd-unknown" | "sweep-lock-busy";
type WaiverScope = "branch" | "lane" | "promise";
type WaiverTarget = {
  team: string; lane: string; reason: string; scope?: WaiverScope;
  branch?: string; promiseRef?: string; branches?: string[];
  maxUses?: number; expiresInMs?: number;
};
type WaiverGrant = WaiverTarget & { id: string; expires: number; usesLeft: number; status: "pending" | "reserved" };
type WaiverPreview = {
  cardId: string;
  verb: "review-waiver";
  previewHash: string;
  targets: [WaiverTarget];
  reviewerGate: string;
  expiresAfterMs: number;
  maxUses: number;
  existingGrants: WaiverGrant[];
};
export type WaiverResult = { target: WaiverTarget; expires: number; maxUses?: number; auditWarning?: string };
type CatchUpTarget = {
  path: string;
  tip: string;
  targetSha: string;
  recoveryRef: string;
  wip: { status: string; path: string }[];
};
type CatchUpPreview = {
  cardId: string;
  verb: "catch-up-shared-main";
  previewHash: string;
  targets: [CatchUpTarget];
  blocked: string | null;
};
type OwnerActionPreview = SweepPreview | CatchUpPreview | WaiverPreview;
type OwnerActionResponse = {
  preview?: OwnerActionPreview;
  result?: { outcomes?: SweepOutcome[]; grant?: { id: string; expires: number; maxUses?: number }; error?: string; message?: string };
  error?: string;
  code?: string;
  auditWarning?: string;
  retryReason?: SweepRetryReason | "catch-up-paused";
};

export type SweepResult = {
  project: string;
  outcomes: SweepOutcome[];
  auditWarning?: boolean;
  retryReason?: SweepRetryReason;
};

export type CatchUpResult = { target: CatchUpTarget; auditWarning: boolean; error?: string };

function sweepSize(bytes: number): string {
  let size = bytes;
  for (const unit of ["B", "KiB", "MiB", "GiB", "TiB"]) {
    if (size < 1024 || unit === "TiB") return `${size.toLocaleString(undefined, { maximumFractionDigits: 1 })} ${unit}`;
    size /= 1024;
  }
  return `${bytes} B`;
}

const plainSize = (bytes: number) => sweepSize(bytes).replace("iB", "B");
const folderCount = (n: number) => `${n} ${n === 1 ? "folder" : "folders"}`;

function waiverTeam(target: WaiverTarget, views: TeamView[]) {
  return views.find(v => v.team.id === target.team)?.team.name || target.team;
}

function waiverLane(target: WaiverTarget, views: TeamView[]) {
  return views.find(v => v.team.id === target.team)?.team.lanes.find(l => l.id === target.lane)?.name || target.lane;
}

function waiverKind(target: WaiverTarget) {
  return target.scope ?? (target.promiseRef ? "promise" : "branch");
}

function waiverCoverage(target: WaiverTarget, views: TeamView[]) {
  if (target.scope === "lane") return "only branches whose writers are all in this team and lane";
  if (target.promiseRef) {
    const limit = target.branches ? `only branches ${target.branches.join(", ")}`
      : `${waiverLane(target, views)} branches only · all writers must be in this team and lane with this promise reference`;
    return `${target.promiseRef} · ${limit}`;
  }
  return target.branch;
}

function waiverScope(target: WaiverTarget, views: TeamView[] = []): string {
  const kind = waiverKind(target);
  return `${kind[0].toUpperCase()}${kind.slice(1)} · ${waiverCoverage(target, views)}`;
}

function waiverExpiry(expires: number, now = Date.now()) {
  const minutes = Math.ceil((expires - now) / 60_000);
  const remaining = minutes >= 1440 ? `${Math.floor(minutes / 1440)}d` : minutes >= 60 ? `${Math.floor(minutes / 60)}h` : `${minutes}m`;
  return `${etDateTime(expires)} · ${minutes > 0 ? "in " + remaining : "expired"}`;
}

function waiverLimits({ expiresAfterMs, maxUses = 1 }: Pick<WaiverPreview, "expiresAfterMs" | "maxUses">) {
  const hours = expiresAfterMs / 3_600_000;
  const duration = hours % 24 === 0 ? `${hours / 24} day${hours === 24 ? "" : "s"}`
    : Number.isInteger(hours) ? `${hours} hour${hours === 1 ? "" : "s"}` : `${expiresAfterMs} ms`;
  return `${maxUses} use${maxUses === 1 ? "" : "s"} · expires ${duration} after approval or when uses run out`;
}

function grantStatus(grant: WaiverGrant, now = Date.now()) {
  return `${grant.status === "reserved" ? "in use" : grant.usesLeft < (grant.maxUses ?? 1) ? "partly used" : "unused"} · ${grant.usesLeft ?? (grant.status === "reserved" ? 0 : 1)} / ${grant.maxUses ?? 1} uses left · Expires ${waiverExpiry(grant.expires, now)}`;
}

// New-look wording for review skips. The old look and the phone keep the words above.
function skipPlace(target: WaiverTarget, views: TeamView[]) {
  return `${waiverTeam(target, views)} · ${waiverLane(target, views)}`;
}

function skipCovers(target: WaiverTarget): string {
  if (waiverKind(target) === "lane") return "Any work done entirely in this area";
  if (target.promiseRef) {
    return target.branches ? `Work for ${target.promiseRef}, only on ${target.branches.join(", ")}`
      : `Work for ${target.promiseRef}, done entirely in this area`;
  }
  return `One piece of work: ${target.branch}`;
}

export function hasKnownSkipLimits(
  limits: { expiresAfterMs?: unknown; maxUses?: unknown } | null | undefined,
): limits is { expiresAfterMs: number; maxUses: number } {
  if (!limits) return false;
  const { expiresAfterMs, maxUses } = limits;
  return typeof expiresAfterMs === "number" && Number.isFinite(expiresAfterMs) && expiresAfterMs > 0
    && typeof maxUses === "number" && Number.isSafeInteger(maxUses) && maxUses >= 1;
}

function skipLimits(limits: { expiresAfterMs?: unknown; maxUses?: unknown } | null | undefined) {
  if (!hasKnownSkipLimits(limits)) return "Limits are unknown";
  const { expiresAfterMs, maxUses } = limits;
  const totalMinutes = Math.max(1, Math.round(expiresAfterMs / 60_000));
  let time: string;
  if (totalMinutes < 60) {
    time = `${totalMinutes} min`;
  } else if (totalMinutes === 24 * 60) {
    time = "24 hours";
  } else if (totalMinutes % (24 * 60) === 0) {
    time = `${totalMinutes / (24 * 60)} days`;
  } else if (totalMinutes % 60 === 0) {
    const h = totalMinutes / 60;
    time = `${h} ${h === 1 ? "hour" : "hours"}`;
  } else {
    const h = Math.floor(totalMinutes / 60);
    const m = totalMinutes % 60;
    time = `${h} ${h === 1 ? "hour" : "hours"} ${m} min`;
  }
  return `Works ${maxUses === 1 ? "once" : `${maxUses} times`}, and ends ${time} after you allow it`;
}

const skipDay = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });
export function formatSkipUntil(expires: number): string {
  return `${skipDay.format(expires)}, ${etClock(expires)}`;
}
/** "Dec 26, 9:19 AM ET (in 2 days)" */
function skipEnds(expires: number, now = Date.now()) {
  const minutes = Math.ceil((expires - now) / 60_000);
  const [n, unit] = minutes >= 1440 ? [Math.floor(minutes / 1440), "day"] : minutes >= 60 ? [Math.floor(minutes / 60), "hour"] : [minutes, "minute"];
  return `${skipDay.format(expires)}, ${etClock(expires)} (${minutes > 0 ? `in ${n} ${unit}${n === 1 ? "" : "s"}` : "ended"})`;
}

function skipStatus(grant: WaiverGrant, now = Date.now()) {
  const max = grant.maxUses ?? 1;
  const left = grant.usesLeft ?? (grant.status === "reserved" ? 0 : 1);
  return `${grant.status === "reserved" ? "Being used now · " : ""}${left} of ${max} ${max === 1 ? "use" : "uses"} left · Ends ${skipEnds(grant.expires, now)}`;
}

function SkipPreviewDetails({ preview, views, omitSummary = false }: { views: TeamView[]; preview: WaiverPreview; omitSummary?: boolean }) {
  const [target] = preview.targets;
  return (
    <>
      <dl className="boring-waiver-facts">
        <dt>Where</dt><dd>{skipPlace(target, views)}</dd>
        <dt>Covers</dt><dd>{skipCovers(target)}</dd>
        <dt>Why</dt><dd>{target.reason}</dd>
        {!omitSummary && (
          <>
            <dt>What is skipped</dt><dd>{preview.reviewerGate === "Tier A reviewer independence" ? "The check by a different AI" : preview.reviewerGate}</dd>
            <dt>Limits</dt><dd>{skipLimits(preview)}</dd>
          </>
        )}
      </dl>
      {!hasKnownSkipLimits(preview) && (
        <div className="boring-owner-alert" role="alert">
          The server did not confirm how long or how many times this skip works, so you cannot allow it yet. Try 'Check again' in a moment. If it stays missing, ask the Overlord to send a fresh request.
        </div>
      )}
      {preview.existingGrants.length > 0 && (
        <div className="boring-owner-alert">
          <strong>You already allowed a skip for this.</strong>
          <ul className="boring-owner-targets">
            {preview.existingGrants.map((grant) => (
              <li key={grant.id}>{skipCovers(grant)}<small>{grant.reason} · {skipStatus(grant)}</small></li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}

function WaiverPreviewDetails({ preview, views }: { views: TeamView[]; preview: Omit<WaiverPreview, "cardId" | "verb" | "previewHash"> }) {
  const [target] = preview.targets;
  return (
    <>
      <dl className="boring-waiver-facts">
        <dt>Team · Lane</dt><dd>{waiverTeam(target, views)} · {waiverLane(target, views)}</dd>
        <dt>Scope</dt><dd>{waiverScope(target, views)}</dd>
        <dt>Reason</dt><dd>{target.reason}</dd>
        <dt>Reviewer gate</dt><dd>{preview.reviewerGate === "Tier A reviewer independence" ? "Skip cross-family review for Tier A" : preview.reviewerGate}</dd>
        <dt>Limits</dt><dd>{waiverLimits(preview)}</dd>
      </dl>
      {preview.existingGrants.length > 0 ? (
        <div className="boring-owner-alert">
          <strong>This target already has a waiver.</strong>
          <ul className="boring-owner-targets">
            {preview.existingGrants.map((grant) => (
              <li key={grant.id}>
                {waiverScope(grant, views)}
                <small>{grant.reason} · {grantStatus(grant)}</small>
              </li>
            ))}
          </ul>
        </div>
      ) : <span className="boring-decision-decides">No active waiver for this target.</span>}
    </>
  );
}

const SWEEP_KEPT_WHY: Record<string, string> = {
  "live-cwd": "Kept: an agent is using it",
  "live-cwd-unknown": "Kept: could not check whether it is in use",
  "sweep-lock-busy": "Kept: another sweep is running",
  "target-changed": "Kept: it changed after you looked",
};
/** New-look reason for a folder the sweep left alone. An unknown code stays visible, so nothing is hidden. */
function sweepKeptWhy(row: SweepOutcome): string {
  if (row.reason && SWEEP_KEPT_WHY[row.reason]) return SWEEP_KEPT_WHY[row.reason];
  const why = row.reason ? `: ${row.reason.replace(/-/g, " ")}` : "";
  return `${row.action === "kept" ? "Kept" : "Could not delete it"}${why}`;
}

/** The outcome of a sweep: counts, retry reason and the kept/failed paths. Shared by the Decision Desk and the cockpit rail. */
export function SweepResultCard({ result, headingRef, onClose, plain = false }: { plain?: boolean; result: SweepResult; headingRef?: React.Ref<HTMLHeadingElement>; onClose: () => void }) {
  const followUp = result.outcomes.filter((row) => row.action !== "removed");
  const kept = followUp.filter((row) => row.action === "kept").length;
  return (
    <div className="boring-decision-card boring-owner-action" data-testid="sweep-result">
      <h3 className="boring-owner-result-title" tabIndex={-1} ref={headingRef}>Sweep result</h3>
      <div role="status">
        {result.project} · {result.outcomes.length - followUp.length} deleted · {kept} kept
        {followUp.length > kept && ` · ${followUp.length - kept} failed`}
      </div>
      {result.retryReason && <span className="boring-decision-decides">
        {plain ? `${result.retryReason === "sweep-lock-busy" ? "Another sweep is running." : "Could not check which folders are in use."} Nothing was deleted. Try the sweep again.`
          : <>{result.retryReason === "sweep-lock-busy" ? "The sweep lock is busy." : "The live roster is unavailable."} Review the sweep again to retry.</>}
      </span>}
      {followUp.length > 0 && (
        <div>
          <strong>{plain ? "Not deleted" : "Paths requiring follow-up"}</strong>
          <ul className="boring-owner-targets" tabIndex={0} aria-label={plain ? "Not deleted" : "Paths requiring follow-up"}>
            {followUp.map((row) => (
              <li key={row.path}>{row.path}<small>{plain ? sweepKeptWhy(row) : row.reason ?? row.action}</small></li>
            ))}
          </ul>
        </div>
      )}
      {result.auditWarning && <div className="boring-owner-alert" role="alert">{plain ? "This result was not saved. Ask the Overlord to check what was deleted." : "The sweep result could not be recorded. Ask the lead to check the squad log."}</div>}
      <div className="boring-decision-choices">
        <button type="button" className="boring-decision-dismiss" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}

export function CatchUpResultCard({ result, headingRef, onClose }: { result: CatchUpResult; headingRef?: React.Ref<HTMLHeadingElement>; onClose: () => void }) {
  return (
    <div className="boring-decision-card boring-owner-action" data-testid="catch-up-result">
      <h3 className="boring-owner-result-title" tabIndex={-1} ref={headingRef}>Catch-up result</h3>
      {result.error ? <div role="status">{result.error}</div> : (
        <dl className="boring-owner-git-refs" role="status">
          <dt>Master</dt><dd><code>{result.target.targetSha}</code></dd>
          <dt>Recovery branch</dt><dd><code>{result.target.recoveryRef}</code></dd>
        </dl>
      )}
      {result.auditWarning && <div className="boring-owner-alert" role="alert">The catch-up result could not be recorded. Ask the lead to check the squad log.</div>}
      <div className="boring-decision-choices">
        <button type="button" className="boring-decision-dismiss" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}

export function WaiverResultCard({ views, result, headingRef, onClose, plain = false }: { plain?: boolean; views: TeamView[]; result: WaiverResult; headingRef?: React.Ref<HTMLHeadingElement>; onClose: () => void }) {
  return (
    <div className="boring-decision-card boring-owner-action" data-testid="waiver-result">
      <h3 className="boring-owner-result-title" tabIndex={-1} ref={headingRef}>{plain ? "Review skip allowed" : "Waiver granted"}</h3>
      <div role="status">
        {plain ? <>{skipPlace(result.target, views)} · {skipCovers(result.target)} · Ends {skipEnds(result.expires)}</>
          : <>{waiverTeam(result.target, views)} · {waiverLane(result.target, views)} · {waiverScope(result.target, views)} · Expires {waiverExpiry(result.expires)}</>}
      </div>
      {result.auditWarning && <div className="boring-owner-alert" role="alert">{result.auditWarning}</div>}
      <div className="boring-decision-choices">
        <button type="button" className="boring-decision-dismiss" onClick={onClose}>Close</button>
      </div>
    </div>
  );
}

// Tracks review-waiver cards currently VISIBLE on Decide/Right Stack so inline chat yields only to a visible card
// and never hides behind a display:none tab (e.g., PhoneCockpit's hidden Decide panel).
const decideActionSlots = new Map<string, Map<symbol, () => HTMLElement | null>>();
const decideActionListeners = new Set<() => void>();
let decideActionIds: ReadonlySet<string> = new Set();
let decideObserver: MutationObserver | null = null;

export function isOwnerCardVisible(el: HTMLElement | null): boolean {
  if (!el || !el.isConnected) return false;
  if (el.closest("[hidden], [inert]")) return false;
  if (typeof getComputedStyle === "function") {
    let cur: HTMLElement | null = el;
    while (cur) {
      const cs = getComputedStyle(cur);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      cur = cur.parentElement;
    }
  }
  return typeof el.getClientRects === "function" ? el.getClientRects().length > 0 : true;
}

function recomputeDecideActionIds() {
  const next = new Set<string>();
  for (const [id, group] of decideActionSlots) {
    for (const getEl of group.values()) {
      if (isOwnerCardVisible(getEl())) {
        next.add(id);
        break;
      }
    }
  }
  if (next.size === decideActionIds.size && [...next].every((id) => decideActionIds.has(id))) return;
  decideActionIds = next;
  for (const listener of decideActionListeners) listener();
}

function syncDecideObserver() {
  if (typeof MutationObserver === "undefined" || typeof document === "undefined") return;
  if (decideActionSlots.size > 0 && !decideObserver) {
    decideObserver = new MutationObserver(() => recomputeDecideActionIds());
    decideObserver.observe(document.body, { attributes: true, attributeFilter: ["style", "hidden", "class"], subtree: true });
  } else if (decideActionSlots.size === 0 && decideObserver) {
    decideObserver.disconnect();
    decideObserver = null;
  }
}

function subscribeDecideActions(listener: () => void) {
  decideActionListeners.add(listener);
  return () => { decideActionListeners.delete(listener); };
}

function registerDecideOwnerAction(id: string, slot: symbol, getEl: () => HTMLElement | null): () => void {
  const group = decideActionSlots.get(id) ?? new Map<symbol, () => HTMLElement | null>();
  group.set(slot, getEl);
  decideActionSlots.set(id, group);
  syncDecideObserver();
  recomputeDecideActionIds();
  return () => {
    group.delete(slot);
    if (group.size === 0) decideActionSlots.delete(id);
    syncDecideObserver();
    recomputeDecideActionIds();
  };
}

export function useDecideOwnsAction(id: string): boolean {
  return useSyncExternalStore(
    subscribeDecideActions,
    () => decideActionIds.has(id),
    () => false,
  );
}

export function OwnerActionCard({ views, item, onSweep, onCatchUp, onWaiver, onWaiverGone, onWaiverUnconfirmed, onOpenDecide, slideConfirm = false, plain: plainLook = false, slotSurface = "decide" }: {
  /** New-look words for sweeps and review skips. Changes no request. */
  plain?: boolean;
  slideConfirm?: boolean;
  /** Where this card sits so inline chat yields to an open Decide/Right Stack card instead of duplicating it. */
  slotSurface?: "decide" | "chat";
  views: TeamView[];
  item: DecisionItem;
  onSweep: (result: SweepResult) => void;
  onCatchUp: (result: CatchUpResult) => void;
  onWaiver: (result: WaiverResult) => void;
  onWaiverGone?: () => void;
  onWaiverUnconfirmed?: () => void;
  onOpenDecide?: () => void;
}) {
  const [preview, setPreview] = useState<OwnerActionPreview | null>(null);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState<"preview" | "run" | "dismiss" | null>(null);
  const [message, setMessage] = useState("");
  const [unconfirmed, setUnconfirmed] = useState(false);
  const [state, setState] = useState<"failed" | "unknown" | "audit" | "done" | "gone" | null>(null);
  const slotToken = useRef(Symbol());
  const cardRootRef = useRef<HTMLDivElement>(null);
  const busyRef = useRef(false);
  const focusNext = useRef(false);
  const confirmRef = useRef<HTMLDivElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const primaryRef = useRef<HTMLButtonElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const messageRef = useRef<HTMLDivElement>(null);
  const grantKeyGuard = useGrantKeyGuard();
  const isWaiver = item.action?.verb === "review-waiver";
  const isCatchUp = item.action?.verb === "catch-up-shared-main";
  const supported = isCatchUp || isWaiver || item.action?.verb === "sweep-apply";
  const plain = plainLook && !isCatchUp;
  useLayoutEffect(() => {
    if (!isWaiver || slotSurface !== "decide") return;
    return registerDecideOwnerAction(item.id, slotToken.current, () => cardRootRef.current);
  }, [isWaiver, item.id, slotSurface]);
  const effectiveState = state;
  const actionName = isCatchUp ? "Catch-up" : isWaiver ? (plain ? "Review skip" : "Waiver") : "Sweep";
  const sweep = preview?.verb === "sweep-apply" ? preview : null;
  const waiver = preview?.verb === "review-waiver" ? preview : null;
  const catchUpPreview = preview?.verb === "catch-up-shared-main" ? preview : null;
  const canReview = supported && !effectiveState && !item.actionFailed && !item.actionStarted;
  const failed = effectiveState === "failed" || item.actionFailed;
  const notice = effectiveState === "gone"
    ? (plain ? "This request is no longer open. It may already be answered, expired, or withdrawn. Nothing to do."
      : "This action is no longer open. It may have been answered, expired, or withdrawn.")
    : plain ? (effectiveState === "audit" ? "This ran, but the result was not saved. Ask the Overlord to check it before you dismiss this."
    : failed ? "This did not work. Ask the Overlord to look into it and ask you again if it is still needed."
    : effectiveState === "unknown" || (item.actionStarted && effectiveState !== "done") ? "This started, but we do not know how it ended. Ask the Overlord to check it before you dismiss this."
    : null)
    : effectiveState === "audit"
    ? `${isCatchUp ? "The catch-up" : actionName} result is missing from the audit. Ask the lead to check the squad log before dismissing.`
    : failed
    ? `${actionName} failed. Ask the lead to check the squad log and post a new action if needed.`
    : effectiveState === "unknown" || (item.actionStarted && effectiveState !== "done")
    ? `${actionName} outcome is unknown. Ask the lead to check the squad log before dismissing.`
    : null;

  useEffect(() => {
    if (busy || !focusNext.current) return;
    focusNext.current = false;
    const active = typeof document !== "undefined" ? document.activeElement : null;
    const safeToFocus = !active
      || active === document.body
      || active === document.documentElement
      || Boolean(cardRootRef.current?.contains(active));
    if (!safeToFocus) return;
    const control = confirm ? cancelRef.current : primaryRef.current ?? noticeRef.current ?? messageRef.current;
    control?.focus({ preventScroll: true });
    (confirm ? confirmRef.current : control)?.scrollIntoView({ block: "nearest" });
  }, [busy, confirm, preview, state, message]);

  const submit = (mode: "preview" | "run" | "dismiss") => runExclusive(busyRef, async () => {
    setBusy(mode);
    setMessage("");
    setConfirm(false);
    focusNext.current = mode !== "dismiss";
    try {
      if (mode === "dismiss") {
        const { ok, results } = await dispatchAnswerBatch([{ id: item.id, choice: supported ? "dismiss" : "not" }]);
        if (!ok || !results.some((row) => row.id === item.id && (row.status === "dismissed" || row.already))) {
          setMessage("Could not dismiss the action. Try again.");
        }
        return;
      }
      const res = mode === "run" && preview
        ? await fetch("/__vibesquad/owner-actions/run", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ cardId: item.id, verb: preview.verb, previewHash: preview.previewHash }),
          })
        : await fetch(`/__vibesquad/owner-actions/preview?cardId=${encodeURIComponent(item.id)}`);
      const data: OwnerActionResponse = await res.json();
      // An answer without a preview used to leave the card exactly as it was, with no word why.
      if (plain && mode === "preview" && res.ok && !data.preview) throw new Error(`${actionName} preview missing`);
      setPreview(data.preview ?? null);
      if (!res.ok) {
        if (res.status === 404) {
          setPreview(null);
          setUnconfirmed(false);
          setState("gone");
          onWaiverGone?.();
          void refreshDecisions();
          return;
        }
        if (data.code === "OWNER_ACTION_STALE" && preview && data.preview) {
          setUnconfirmed(false);
          setMessage(plain ? (isWaiver ? "The details changed, so nothing was allowed. Look again before you allow it."
            : `The folders changed, so nothing was deleted. It was ${preview.targets.length}, now it is ${data.preview.targets.length}. Look at the new list first.`)
            : isWaiver ? "The waiver preview changed. Review the updated details before approving."
            : isCatchUp ? "The main checkout changed. Review the updated preview before approving."
            : `The targets changed. Previous count: ${preview.targets.length}. New count: ${data.preview.targets.length}. Review the updated list before approving.`);
        } else if (data.code === "OWNER_ACTION_WAIVER_EXISTS") {
          setUnconfirmed(false);
          setMessage(plain ? "You already allowed a skip for this. Check again to see it." : "This target already has a waiver. Check again to see its status.");
        } else if (data.code === "OWNER_ACTION_OUTCOME_UNKNOWN") {
          setState("unknown");
        } else if (data.code === "OWNER_ACTION_FAILED") {
          setUnconfirmed(false);
          setState("failed");
          if (isCatchUp && data.result?.error) setMessage(data.result.error);
        } else if (data.code === "OWNER_ACTION_CATCHUP_BLOCKED" && data.error) {
          setMessage(data.error);
        } else if (data.code !== "OWNER_ACTION_NO_TARGETS") {
          throw new Error(`${actionName} request failed`);
        }
        return;
      }
      setUnconfirmed(false);
      if (mode === "run" && preview) {
        setPreview(null);
        if (!data.retryReason) setState(data.auditWarning ? "audit" : "done");
        if (preview.verb === "catch-up-shared-main") {
          if (data.retryReason === "catch-up-paused") {
            setMessage(data.result?.message ?? "Catch-up paused. Review the catch-up again to retry.");
          } else {
            focusNext.current = false;
            onCatchUp({ target: preview.targets[0], auditWarning: Boolean(data.auditWarning), error: data.result?.message });
          }
        } else if (preview.verb === "sweep-apply") {
          focusNext.current = false;
          onSweep({
            project: preview.project, outcomes: data.result?.outcomes ?? [],
            auditWarning: Boolean(data.auditWarning), retryReason: data.retryReason === "catch-up-paused" ? undefined : data.retryReason,
          });
        } else {
          focusNext.current = false;
          if (data.result?.grant) {
            const confirmedUses = typeof data.result.grant.maxUses === "number"
              && Number.isSafeInteger(data.result.grant.maxUses)
              && data.result.grant.maxUses >= 1
              ? data.result.grant.maxUses
              : undefined;
            onWaiver({
              target: preview.targets[0],
              expires: data.result.grant.expires,
              ...(confirmedUses !== undefined ? { maxUses: confirmedUses } : {}),
              auditWarning: data.auditWarning,
            });
          }
        }
      }
    } catch {
      if (mode === "run") {
        setPreview(null);
        setUnconfirmed(true);
        onWaiverUnconfirmed?.();
      }
      setMessage(plain && mode === "run"
        ? (slotSurface === "chat"
          ? "Not confirmed. Open in Decide to see if it was allowed."
          : "Not confirmed. Check again to see if it was allowed.")
        : mode === "run"
        ? `Could not verify the ${actionName.toLowerCase()} result. Review the ${isCatchUp ? "catch-up" : "action"} again to check its status.`
        : mode === "preview" ? `Could not load the ${actionName.toLowerCase()} preview. Try again.`
        : "Could not dismiss the action. Try again.");
    } finally {
      setBusy(null);
    }
  });

  const catchUpTarget = catchUpPreview?.targets[0];
  const targets = sweep?.targets ?? [];
  const waiverLimitsKnown = !plain || hasKnownSkipLimits(waiver);
  const ready = canReview && (waiver ? waiver.existingGrants.length === 0 && waiverLimitsKnown
    : catchUpPreview ? Boolean(catchUpTarget && !catchUpPreview.blocked)
    : targets.length > 0 && sweep?.liveRoster.status === "checked");
  const confirmationId = isCatchUp ? `owner-action-confirm-${item.id}` : `owner-confirm-${item.id}`;
  const changeConfirmation = (next: boolean) => {
    focusNext.current = true;
    setConfirm(next);
  };
  const list = (
    <ul className="boring-owner-targets" aria-label={plain ? "Folders to delete" : "Directories to delete"} tabIndex={0}>
      {targets.map((target) => (
        <li key={target.path}>
          <span>{target.path}</span>
          {plain ? <small>{target.kind === "worktree" ? "Copy of the project an agent worked in" : "Temporary files"} · {target.capped ? "at least " : ""}{plainSize(target.bytes)} · {target.owner && !/^UID /.test(target.owner) ? `made by ${target.owner}` : "maker unknown"}</small>
            : <small>{target.kind === "worktree" ? "Worktree" : "Scratch"} · {target.capped ? "At least " : ""}{sweepSize(target.bytes)} · {target.owner ?? "Owner unknown"}</small>}
        </li>
      ))}
    </ul>
  );

  const catchUpDetails = catchUpTarget && (
    <>
      <dl className="boring-owner-git-refs">
        <dt>Main checkout</dt><dd>{catchUpTarget.path}</dd>
        <dt>Current master</dt><dd><code>{catchUpTarget.tip}</code></dd>
        <dt>Target origin/master</dt><dd><code>{catchUpTarget.targetSha}</code></dd>
        <dt>Recovery branch</dt><dd><code>{catchUpTarget.recoveryRef}</code></dd>
      </dl>
      {catchUpTarget.wip.length > 0 ? (
        <ul className="boring-owner-targets" aria-label="Work in progress" tabIndex={0}>
          {catchUpTarget.wip.map(({ path, status }) => (
            <li key={path}><code>{status.trim()}</code> {path}</li>
          ))}
        </ul>
      ) : <span className="boring-decision-decides">No work in progress.</span>}
    </>
  );
  const phoneConfirm = slideConfirm && confirm && ready;
  const confirmLabel = plain && isWaiver ? "Yes, allow it" : isWaiver ? "Confirm waiver" : isCatchUp ? "Confirm catch-up" : "Confirm deletion";
  const safeAsk = (item.ask ?? "").replace(/\bny-[0-9a-f]{20}\b/gi, "").trim();
  const branchArg = typeof item.action?.args?.branch === "string" ? item.action.args.branch : "";
  const cardLabel = plain && isWaiver
    ? (branchArg ? `Review skip request for ${branchArg}` : "Review skip request")
    : (safeAsk || `${actionName} request`);

  return (
    <div ref={cardRootRef} className="boring-owner-action" tabIndex={-1} role="group" aria-label={cardLabel} data-owner-action-card={item.id} data-surface={slotSurface}>
      {!supported && <div className="boring-decision-decides">This action is unavailable in Decide.</div>}
      {notice && <div className="boring-owner-alert" role="alert" tabIndex={-1} ref={noticeRef}>{notice}</div>}
      {effectiveState === "done" && <strong>{plain && isWaiver ? "Review skip allowed." : isWaiver ? "Waiver granted." : `${actionName} finished.`}</strong>}
      {canReview && !preview && (
        <div className="boring-decision-decides">
          <div>{slotSurface === "chat" && plain && isWaiver
            ? "Lets this piece of work go in without a check by a different AI. See the details for the exact limits."
            : item.decides || (plain ? (isWaiver ? "Lets this work go in without a check by a different AI."
            : `Deletes leftover folders from ${waiverTeam({ team: String(item.action?.args.project ?? item.squad), lane: "", reason: "" }, views)} for good.`)
            : isWaiver ? "Review the scope and limits before you skip cross-family review for Tier A."
            : isCatchUp ? "Move master to origin/master and save the current tip on a recovery branch."
            : `Permanently deletes eligible directories for ${String(item.action?.args.project ?? item.squad)}.`)}</div>
          {!isWaiver && !isCatchUp && <div>{plain ? "You see the full list first. Nothing is deleted yet." : "Review before anything is deleted."}</div>}
        </div>
      )}
      {waiver && canReview && !phoneConfirm && (plain ? <SkipPreviewDetails views={views} preview={waiver} /> : <WaiverPreviewDetails views={views} preview={waiver} />)}
      {sweep && canReview && plain && (
        <>
          {targets.length > 0 && <strong>{folderCount(targets.length)} to delete from {waiverTeam({ team: sweep.project, lane: "", reason: "" }, views)} · {targets.some((t) => t.capped) ? "at least " : ""}{plainSize(targets.reduce((total, t) => total + t.bytes, 0))}</strong>}
          {sweep.liveRoster.status !== "checked" ? <span>Could not check which folders are in use, so nothing can be deleted yet.</span>
            : targets.length === 0 ? <span>Nothing to delete right now.</span> : null}
          {sweep.liveRoster.status === "checked" && sweep.liveRoster.excluded > 0 && (
            <span className="boring-decision-decides">{folderCount(sweep.liveRoster.excluded)} in use will be left alone.</span>
          )}
          {targets.length > 0 && !phoneConfirm && list}
        </>
      )}
      {sweep && canReview && !plain && (
        <>
          <strong>{sweep.project} · {targets.length} {targets.length === 1 ? "directory" : "directories"} · {targets.some((t) => t.capped) ? "At least " : ""}{sweepSize(targets.reduce((total, t) => total + t.bytes, 0))}</strong>
          <span className="boring-decision-decides">
            {sweep.liveRoster.status === "checked"
              ? `Live roster checked · ${sweep.liveRoster.excluded} in-use paths skipped`
              : "Live roster unavailable. Sweep paused."}
          </span>
          {sweep.liveRoster.status === "checked" && targets.length === 0 && <span>No eligible directories. Pin with .vs-keep or merge.</span>}
        </>
      )}
      {catchUpPreview?.blocked && canReview && <div className="boring-owner-alert" role="alert">{catchUpPreview.blocked}</div>}
      {message && <div className="boring-owner-alert" role="alert" tabIndex={-1} ref={messageRef}>{message}</div>}
      {busy === "run" && <span className="boring-decision-decides" role="status">{plain ? (isWaiver ? "Allowing the skip…" : "Deleting. Keep this page open to see the result.") : isWaiver ? "Granting waiver…" : `Keep Decide open for the ${actionName.toLowerCase()} result.`}</span>}
      {phoneConfirm ? (
        <div ref={confirmRef}>
          <PhoneActionConfirmation title={plain && isWaiver ? "Allow review skip?" : isWaiver ? "Review waiver grant" : isCatchUp ? "Review master change" : "Review permanent deletion"} label={confirmLabel} disabled={Boolean(busy)}
            onConfirm={() => submit("run")} onCancel={() => changeConfirmation(false)} cancelRef={cancelRef}>
            {waiver ? (
              plain ? (
                <>
                  <p><strong>Before</strong> · A check by a different AI is required</p>
                  <p><strong>After</strong> · This check is skipped. {skipLimits(waiver)}.</p>
                  <SkipPreviewDetails views={views} preview={waiver} omitSummary />
                </>
              ) : (
                <>
                  <p><strong>Before</strong> · Cross-family review required</p>
                  <p><strong>After</strong> · Waiver applies within the scope and limits below</p>
                  <WaiverPreviewDetails views={views} preview={waiver} />
                </>
              )
            ) : catchUpDetails ?? (
              <>
                <p><strong>Before</strong> · {targets.length} {targets.length === 1 ? "directory" : "directories"} on disk</p>
                <p><strong>After</strong> · These directories are permanently deleted</p>
                {list}
              </>
            )}
          </PhoneActionConfirmation>
        </div>
      ) : confirm && ready ? (
        <div className="boring-owner-confirm" ref={confirmRef}>
          <strong id={confirmationId}>{plain ? (waiver ? `Let this work go in without a check by a different AI? ${skipLimits(waiver)}.` : `Delete ${targets.length === 1 ? "this folder" : `these ${targets.length} folders`} for good?`)
            : waiver ? `Skip cross-family review for ${waiverTeam(waiver.targets[0], views)} · ${waiverLane(waiver.targets[0], views)} · ${waiverScope(waiver.targets[0], views)} · ${waiverLimits(waiver)}?`
            : isCatchUp ? "Move master to the reviewed origin/master commit?"
            : `Permanently delete ${targets.length} ${targets.length === 1 ? "directory" : "directories"}?`}</strong>
          <div className="boring-decision-choices">
            <button type="button" className="boring-decision-choice" aria-describedby={confirmationId} ref={cancelRef} onClick={() => changeConfirmation(false)}>Cancel</button>
            <button type="button" className={`boring-decision-choice${isWaiver ? " boring-waiver-approve" : isCatchUp ? "" : " boring-owner-delete"}`} aria-describedby={confirmationId} {...grantKeyGuard} onClick={() => submit("run")}>{plain ? (isWaiver ? "Yes, allow it" : targets.length === 1 ? "Yes, delete it" : "Yes, delete them") : isWaiver ? "Confirm waiver" : isCatchUp ? "Confirm catch-up" : "Confirm deletion"}</button>
          </div>
        </div>
      ) : effectiveState !== "done" && effectiveState !== "gone" && (
        <>
          <div className="boring-decision-choices">
            {unconfirmed && slotSurface === "chat" && onOpenDecide ? (
              <button type="button" data-testid="tl-waiver-open-decide" onClick={onOpenDecide}>
                Open in Decide
              </button>
            ) : canReview && (ready
              ? <button type="button" className="boring-decision-choice" ref={primaryRef} disabled={Boolean(busy)} onClick={() => changeConfirmation(true)}>{plain ? (busy === "run" ? (isWaiver ? "Allowing…" : "Deleting…") : isWaiver ? "Allow this skip" : `Delete ${folderCount(targets.length)}`) : busy === "run" ? (isWaiver ? "Granting…" : isCatchUp ? "Catching up…" : "Sweeping…") : "Approve"}</button>
              : <button type="button" className="boring-decision-choice" ref={primaryRef} disabled={Boolean(busy)} onClick={() => submit("preview")}>
                  {busy === "preview" ? "Checking…" : plain ? (preview ? "Check again" : isWaiver ? "See the details" : "See what would be deleted") : preview ? "Check again" : `Review ${actionName.toLowerCase()}`}
                </button>
            )}
            {!unconfirmed && <button type="button" className="boring-decision-dismiss" disabled={Boolean(busy)} onClick={() => submit("dismiss")}>Dismiss</button>}
          </div>
          {plain && isWaiver && !unconfirmed && (
            <span className="boring-waiver-dismiss-hint">Dismiss closes this request without allowing the skip.</span>
          )}
        </>
      )}
      {canReview && !phoneConfirm && !plain && (targets.length > 6 ? <details><summary>All {targets.length} paths</summary>{list}</details> : targets.length > 0 ? list : null)}
      {canReview && !phoneConfirm && catchUpDetails}
    </div>
  );
}

const DECISION_CARD_ID_PREFIX = "boring-decision-card-";

/** Typed owner action cards (OA1-OA4) in the store: what the phone shell's Decide tab hosts (idea-2800). */
export function useOwnerActionItems(): DecisionItem[] {
  const items = useOpenDecisions();
  return useMemo(() => items.filter((item) => classifyDecisionRow(item) === "action"), [items]);
}

/**
 * Phone Decide surface with the shared OwnerActionCard approval flow.
 * The cockpit also shows the other open decisions counted by its tab badge.
 */
export function PhoneOwnerActions({ teamIds = [], nameOf, views = [], onWaiverAvailability, slideConfirm = false, showAllDecisions = false, decisions, queueSummary, queueHosted = false }: {
  onWaiverAvailability?: (available: boolean) => void;
  slideConfirm?: boolean;
  showAllDecisions?: boolean;
  decisions?: DecisionItem[];
  queueSummary?: React.ReactNode;
  /** The caller renders the Direction queue itself (UX R5 C3), so this list shows no empty line of its own. */
  queueHosted?: boolean;
  views?: TeamView[]; teamIds?: readonly string[]; nameOf?: (teamId: string) => string } = {}) {
  useDecisionRefresh();
  const proposalTotal = Object.values(useProposalCounts()).reduce((a, b) => a + b, 0);
  const visibleIds = useMemo(() => new Set(teamIds.map((t) => t.toLowerCase())), [teamIds.join("|")]);  // eslint-disable-line react-hooks/exhaustive-deps
  const openDecisions = useOpenDecisions();
  const items = showAllDecisions ? (decisions ?? openDecisions) : openDecisions.filter((item) => classifyDecisionRow(item) === "action");
  const phoneStore = useSyncExternalStore(subscribeStore, () => storeState, () => storeState);
  // The one empty-state rule: never "No open decisions" before a load or while the feed is down.
  const emptyState = decisionEmptyState({ loaded: phoneStore.loaded, error: Boolean(phoneStore.error), visible: items.length,
    hidden: showAllDecisions ? Math.max(0, openDecisions.length - items.length) : 0, lastKnown: phoneStore.everOk ? phoneStore.items.length : null });
  const [lastGrant, setLastGrant] = useState<WaiverResult | null>(null);
  const [notes, setNotes] = useState<{ id: number; text: string; warn?: string }[]>([]);
  const note = (text: string, warn?: string) => setNotes((rows) => [...rows, { id: rows.length ? rows[rows.length - 1].id + 1 : 1, text, warn }]);
  const after = () => void refreshDecisions();
  return (
    <div className="phone-actions" data-testid="phone-actions">
      {notes.map((row) => (
        <div key={row.id} className="boring-decision-card boring-owner-action" role="status" data-testid="phone-action-result">
          <strong>{row.text}</strong>
          {row.warn && <div className="boring-owner-alert" role="alert">{row.warn}</div>}
          <div className="boring-decision-choices">
            <button type="button" className="boring-decision-dismiss" onClick={() => setNotes((rows) => rows.filter((r) => r.id !== row.id))}>Close</button>
          </div>
        </div>
      ))}
      {queueSummary}
      {teamIds.length > 0 && (
        <BoringProposalsWaiting
          teamIds={teamIds}
          visibleIds={visibleIds}
          nameOf={nameOf}
          laneNameOf={(teamId, laneId) => views.find((v) => v.team.id.toLowerCase() === teamId.toLowerCase())?.team.lanes?.find((l) => l.id === laneId || l.id.toLowerCase() === laneId.toLowerCase())?.name ?? laneId}
        />
      )}
      {items.length === 0 && notes.length === 0 && proposalTotal === 0 && !queueSummary && !queueHosted && <div className="phone-actions-empty muted" data-testid="phone-actions-empty" data-empty-kind={emptyState.kind}>
        {emptyState.kind === "unknown" ? <>{unknownCopy(emptyState.lastKnown)} <button type="button" className="boring-decision-pill-preset" data-testid="phone-actions-retry" onClick={() => void refreshDecisions()}>Retry</button></>
          : emptyState.kind === "checking" ? CHECKING_COPY
          : emptyState.kind === "hidden" ? hiddenCopy(emptyState.hidden)
          : showAllDecisions ? "No open decisions." : "No owner actions waiting."}
      </div>}
      {items.map((item) => {
        const rowType = classifyDecisionRow(item);
        return <article key={item.id} className="boring-decision-card" id={`${DECISION_CARD_ID_PREFIX}${item.id}`} data-testid={`${DECISION_CARD_ID_PREFIX}${item.id}`} data-row-type={rowType}>
          <div className="boring-decision-card-meta">
            <span className="boring-decision-age">{item.squadName ?? item.squad}{item.lane ? ` · ${item.lane.replace(/^@/, "")}` : ""}</span>
          </div>
          <div className="boring-decision-ask">{item.ask}</div>
          <DecisionSlotUpdate item={item} />
          {rowType === "action" ? <OwnerActionCard views={views} slideConfirm={slideConfirm}
            item={item}
            onSweep={(r) => {
              const failed = r.outcomes.filter((o) => o.action !== "removed" && o.action !== "kept").length;
              note(`Sweep ${r.project}: ${r.outcomes.filter((o) => o.action === "removed").length} deleted · ${r.outcomes.filter((o) => o.action === "kept").length} kept${failed ? ` · ${failed} failed` : ""}${r.retryReason ? ". Review the sweep again to retry." : ""}`,
                r.auditWarning ? "The sweep result could not be recorded. Ask the lead to check the squad log." : undefined);
              after();
            }}
            onCatchUp={(r) => {
              note(r.error ?? `Catch-up finished. Master ${r.target.targetSha.slice(0, 8)} · recovery ${r.target.recoveryRef}`,
                r.auditWarning ? "The catch-up result could not be recorded. Ask the lead to check the squad log." : undefined);
              after();
            }}
            onWaiver={(r) => {
              note(`Waiver granted · ${waiverTeam(r.target, views)} · ${waiverLane(r.target, views)} · ${waiverScope(r.target, views)} · expires ${waiverExpiry(r.expires)}`, r.auditWarning);
              setLastGrant(r);
              after();
            }}
          /> : <>
            <CardPayloadLine cardType={item.cardType} payload={item.payload} className="boring-decision-payload" testId="decision-payload" />
            {item.decides && <div className="boring-decision-decides">{item.decides}</div>}
          </>}
        </article>;
      })}
      {!DEMO && <ReviewWaivers views={views} result={lastGrant} onWaiversChanged={after}
        revokeOnly hasPending={items.length > 0 || proposalTotal > 0} onAvailability={onWaiverAvailability} />}
    </div>
  );
}

const WAIVER_API = "/__vibesquad/runner/review-waiver";

/** Branch names cannot hold commas or spaces, so either one separates a list. Repeats are dropped. */
const branchList = (text: string) => [...new Set(text.split(/[\s,]+/).filter(Boolean))];

// Existing action cards are immutable. Owner-authored grants use the same
// owner-only runner resource as list/revoke, with a frozen review step.
function NewWaiver({ views, grants, onGranted, disabled }: {
  views: TeamView[]; grants: WaiverGrant[]; onGranted: (grant: WaiverGrant) => void; disabled: boolean;
}) {
  const [editing, setEditing] = useState(false);
  const [team, setTeam] = useState("");
  const [lane, setLane] = useState("");
  const [scope, setScope] = useState<WaiverScope>("branch");
  const [branch, setBranch] = useState("");
  const [promiseRef, setPromiseRef] = useState("");
  const [branchText, setBranchText] = useState("");
  const [reason, setReason] = useState("");
  const [hours, setHours] = useState(24);
  const capTouched = useRef(false);
  const [maxUses, setMaxUses] = useState(1);
  const [review, setReview] = useState<(WaiverTarget & { expiresInMs: number; maxUses: number }) | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const lock = useRef(false);
  const grantKeyGuard = useGrantKeyGuard();
  const cancel = () => {
    setTeam("");
    setLane("");
    setScope("branch");
    setBranch("");
    setPromiseRef("");
    setBranchText("");
    setReason("");
    setHours(24);
    setMaxUses(1);
    capTouched.current = false;
    setReview(null);
    setError("");
    setEditing(false);
  };
  const lanes = views.find(v => v.team.id === team)?.team.lanes ?? [];
  const branches = scope === "promise" ? branchList(branchText) : [];
  const valid = lanes.some(l => l.id === lane) && reason.trim() &&
    (scope === "branch" ? branch.trim() : scope === "promise" ? /^proposal:[\w.-]+$/.test(promiseRef.trim()) : true);
  // Same slot the server uses (server/review-waiver.mjs reviewWaiverSlot): team, lane, then promiseRef or branch.
  // Any grant in that slot blocks a new one, whatever its branch list. Writer-history grants have their own slot.
  const slotOf = (g: Pick<WaiverTarget, "team" | "lane" | "promiseRef" | "branch">) =>
    JSON.stringify([g.team, g.lane, g.promiseRef ?? g.branch ?? null]);
  const existingGrants = review ? grants.filter(g => (g as { kind?: string }).kind !== "writer-history" &&
    slotOf(g) === slotOf(review)) : [];
  const grant = () => runExclusive(lock, async () => {
    if (!review || existingGrants.length || disabled) return;
    setBusy(true);
    setError("");
    try {
      const res = await fetch(WAIVER_API, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(review),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Could not grant waiver. Check the target and refresh the list.");
        return;
      }
      if (!data.id || !Number.isFinite(data.expires)) throw new Error("Missing receipt");
      onGranted(data);
    } catch {
      setError("Could not verify approval. Refresh the waiver list before trying again.");
    } finally {
      setBusy(false);
    }
  });

  if (!editing) return <button type="button" className="boring-decision-choice boring-waiver-new" disabled={disabled}
    onClick={() => setEditing(true)}>New waiver</button>;
  return (
    <div className="boring-owner-action">
      <strong>Skip cross-family review for Tier A</strong>
      {review ? <WaiverPreviewDetails views={views} preview={{
        targets: [review], reviewerGate: "Skip cross-family review for Tier A",
        expiresAfterMs: review.expiresInMs, maxUses: review.maxUses, existingGrants,
      }} /> : (
        <div className="boring-waiver-fields">
          <label>Team<select value={team} onChange={e => { setTeam(e.target.value); setLane(""); }}>
            <option value="">Choose team</option>
            {views.map(({ team }) => <option key={team.id} value={team.id}>{team.name} ({team.id})</option>)}
          </select></label>
          <label>Lane<select value={lane} disabled={!team} onChange={e => setLane(e.target.value)}>
            <option value="">Choose lane</option>
            {lanes.map(l => <option key={l.id} value={l.id}>{l.name || l.id}</option>)}
          </select></label>
          <label>Scope<select value={scope} onChange={e => {
            setScope(e.target.value as WaiverScope);
            if (!capTouched.current) setMaxUses(e.target.value === "branch" ? 1 : 3);
          }}>
            <option value="branch">Branch</option><option value="lane">Lane</option><option value="promise">Promise</option>
          </select></label>
          {scope === "branch" ? <label>Branch name<input required value={branch} onChange={e => setBranch(e.target.value)} /></label>
            : scope === "promise" ? <label>Promise reference<input required placeholder="proposal:id" value={promiseRef}
                onChange={e => setPromiseRef(e.target.value)} /></label>
            : null}
          {scope === "promise" && <label>Only these branches (optional)<input placeholder="branch-a, branch-b" value={branchText}
            onChange={e => setBranchText(e.target.value)} /><span>Leave blank to cover all matching work for this promise in this lane.</span></label>}
          {scope !== "branch" && <span>{waiverScope({ team, lane: lane || "selected lane", reason, scope,
            promiseRef: scope === "promise" ? promiseRef.trim() || "proposal:id" : undefined,
            ...(branches.length && { branches }) }, views)}</span>}
          <label>Expiry<select value={hours} onChange={e => setHours(Number(e.target.value))}>
            <option value={1}>1 hour</option><option value={24}>24 hours</option>
            <option value={72}>3 days</option><option value={168}>7 days</option>
          </select></label>
          <label>Use cap<select value={maxUses} onChange={e => { capTouched.current = true; setMaxUses(Number(e.target.value)); }}>
            {Array.from({ length: 10 }, (_, i) => <option key={i} value={i + 1}>{i + 1}</option>)}
          </select></label>
          <label>Reason (required)<input required value={reason} onChange={e => setReason(e.target.value)} /></label>
        </div>
      )}
      {error && <div className="boring-owner-alert" role="alert">{error}</div>}
      <div className="boring-decision-choices">
        {review ? <>
          <button type="button" className="boring-decision-choice boring-waiver-approve"
            disabled={disabled || busy || !!existingGrants.length} {...grantKeyGuard} onClick={grant}>{busy ? "Granting…" : "Confirm waiver"}</button>
          <button type="button" className="boring-decision-choice" disabled={busy}
            onClick={() => { setError(""); setReview(null); }}>Edit</button>
        </> : <button type="button" className="boring-decision-choice" disabled={disabled || !valid}
          onClick={() => setReview({ team, lane, scope, reason: reason.trim(), maxUses, expiresInMs: hours * 3_600_000,
            ...(scope === "branch" ? { branch: branch.trim() } : scope === "promise" ? { promiseRef: promiseRef.trim(), ...(branches.length && { branches }) } : {}),
          })}>Review waiver</button>}
        <button type="button" className="boring-decision-dismiss" disabled={busy}
          onClick={cancel}>Cancel</button>
      </div>
    </div>
  );
}

function ReviewWaivers({ views, result, onWaiversChanged, hasPending, revokeOnly, hideResult = false, onAvailability, plain = false }: {
  /** New look: plain words, and no form (it needs an area plus a branch or promise reference). */
  plain?: boolean;
  views: TeamView[]; result: WaiverResult | null; onWaiversChanged: () => void;
  hasPending: boolean; revokeOnly?: boolean; hideResult?: boolean; onAvailability?: (available: boolean) => void;
}) {
  const decisions = useOpenDecisions();
  const [open, setOpen] = useState<boolean | null>(null);
  const [created, setCreated] = useState("");
  const [grants, setGrants] = useState<WaiverGrant[]>([]);
  const [loading, setLoading] = useState(true);
  const [revision, refresh] = useState(0);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [revoking, setRevoking] = useState(false);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const revokeLock = useRef(false);
  const revokes = useRef(0);
  // What the last visible load was for. A decisions poll changes neither, so it reloads without locking the buttons.
  const shownLoad = useRef<{ result: WaiverResult | null; revision: number } | null>(null);
  const summaryRef = useRef<HTMLElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const revokeRef = useRef<HTMLButtonElement | null>(null);
  const restoreRevokeFocus = useRef(false);
  const resultRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!result || hideResult) return;
    resultRef.current?.focus({ preventScroll: true });
    resultRef.current?.scrollIntoView({ block: "nearest" });
  }, [result, hideResult]);

  useEffect(() => {
    let live = true;
    const revokesAtStart = revokes.current;
    // A list read before a revoke finished may still hold the revoked row, so drop it.
    const current = () => live && revokesAtStart === revokes.current;
    if (shownLoad.current?.result !== result || shownLoad.current.revision !== revision) setLoading(true);
    shownLoad.current = { result, revision };
    void (async () => {
      try {
        const res = await fetch(WAIVER_API);
        if (!res.ok) throw new Error("Waiver list unavailable");
        const data: { grants: WaiverGrant[] } = await res.json();
        if (!Array.isArray(data.grants)) throw new Error("Invalid waiver list");
        if (current()) {
          setError("");
          setGrants(data.grants);
          setConfirmId(id => data.grants.some(g => g.id === id) ? id : null);
        }
      } catch {
        if (current()) {
          setGrants([]);
          setConfirmId(null);
          setError(plain ? "Could not load your review skips. Try Refresh." : "Could not load review waivers. Try refreshing.");
        }
      } finally {
        if (live) setLoading(false);
      }
    })();
    return () => { live = false; };
  }, [result, revision, decisions, plain]);

  const soonest = Math.min(...grants.map(grant => grant.expires));
  const urgent = soonest <= Date.now() + 3_600_000;
  // Phone: after the last revoke the panel stays to confirm it, until the owner closes it.
  const receipt = !!revokeOnly && !grants.length && !error && !!status;
  const expanded = open ?? (!!error || !!status || urgent || (!hasPending && grants.length > 0));
  useEffect(() => {
    onAvailability?.(grants.length > 0 || !!error || receipt);
  }, [onAvailability, grants.length, error, receipt]);

  useEffect(() => {
    if (!Number.isFinite(soonest) || soonest <= Date.now()) return;
    const timer = window.setTimeout(() => refresh(n => n + 1), soonest - Date.now() - (urgent ? 0 : 3_600_000));
    return () => window.clearTimeout(timer);
  }, [soonest, urgent]);

  useEffect(() => {
    if (confirmId) cancelRef.current?.focus();
    else if (restoreRevokeFocus.current) {
      restoreRevokeFocus.current = false;
      revokeRef.current?.focus();
    }
  }, [confirmId]);

  const revoke = (id: string) => runExclusive(revokeLock, async () => {
    setRevoking(true);
    setError("");
    setStatus("");
    try {
      const res = await fetch(WAIVER_API, {
        method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }),
      });
      if (!res.ok) throw new Error("Waiver revoke failed");
      revokes.current++;
      setGrants((rows) => rows.filter((row) => row.id !== id));
      setStatus(plain ? "Taken back. That work needs its check again." : "Waiver revoked.");
      onWaiversChanged();
    } catch {
      setError(plain ? "Could not tell if it was taken back. Press Refresh to check." : "Could not verify revocation. Refresh the list to check the waiver.");
    } finally {
      setRevoking(false);
      setConfirmId(null);
      summaryRef.current?.focus();
    }
  });

  if (revokeOnly && !grants.length && !error && !receipt) return null;
  return (
    <div className="boring-decision-card boring-owner-action boring-waiver-panel">
      {result && !revokeOnly && !hideResult && (
        <div role="status" tabIndex={-1} ref={resultRef}>
          {plain ? <><strong>Review skip allowed</strong> · {skipPlace(result.target, views)} · {skipCovers(result.target)}</>
            : <><strong>Waiver granted</strong> · {waiverTeam(result.target, views)} · {waiverLane(result.target, views)} · {waiverScope(result.target, views)}</>}
          <div>{plain ? `Ends ${skipEnds(result.expires)}` : `Expires ${waiverExpiry(result.expires)}`}</div>
          {result.auditWarning && <div className="boring-owner-alert">{result.auditWarning}</div>}
        </div>
      )}
      <details open={expanded} onToggle={event => {
        const next = event.currentTarget.open;
        // Native toggle also fires for React's default expansion.
        if (next === expanded) return;
        setOpen(next);
        if (next) refresh(n => n + 1);
      }}>
        <summary ref={summaryRef}>{plain ? "Review skips you allowed" : "Standing waivers"} · {loading && !grants.length ? "Loading…" : error && !grants.length ? (plain ? "Could not load" : "Unavailable") : plain && !grants.length ? "None" : `${grants.length} active`}
          {grants.length > 0 && ` · ${plain ? `Next one ends ${skipEnds(soonest)}` : `Next expiry ${waiverExpiry(soonest)}`}`}
        </summary>
        <div className="boring-owner-action">
          {plain && <div className="boring-decision-decides">A skip lets work go in without a check by a different AI.</div>}
          {!revokeOnly && !plain && <NewWaiver key={created} views={views} grants={grants} disabled={loading || !!error || !!confirmId}
            onGranted={grant => {
              setCreated(grant.id);
              setStatus(`Waiver granted · ${waiverTeam(grant, views)} · ${waiverLane(grant, views)} · ${waiverScope(grant, views)} · expires ${waiverExpiry(grant.expires)}`);
              refresh(value => value + 1);
              onWaiversChanged();
            }} />}
          {(loading || status) && <div role="status">{loading ? (plain ? "Loading…" : "Loading review waivers…") : status}</div>}
          {error && <div className="boring-owner-alert" role="alert">{error}</div>}
          {!loading && !error && grants.length === 0 && <div>{plain ? "You have not allowed any skips." : "No active waivers."}</div>}
          {grants.length > 0 && (
            <ul className="boring-waiver-grants" aria-label={plain ? "Review skips you allowed" : "Active review waivers"}>
              {grants.map((grant) => (
                <li key={grant.id}>
                  {plain ? <div>
                    <strong>{skipPlace(grant, views)}</strong>
                    <div>{skipCovers(grant)}</div>
                    <div>Why: {grant.reason}</div>
                    <small>{skipStatus(grant)}</small>
                  </div> : <div>
                    <span className="boring-waiver-chip" data-scope={waiverKind(grant)}>
                      {waiverKind(grant).toUpperCase()}
                    </span>{" "}
                    <strong>{waiverTeam(grant, views)} · {waiverLane(grant, views)} · {waiverCoverage(grant, views)}</strong>
                    <div>{grant.reason}</div>
                    <small>{grantStatus(grant)}</small>
                  </div>}
                  {confirmId === grant.id ? (
                    <div className="boring-owner-confirm">
                      <strong>{plain ? "Take back this skip?" : "Revoke this waiver?"}</strong>
                      <div className="boring-decision-choices">
                        <button type="button" className="boring-decision-choice" disabled={revoking || loading} onClick={() => revoke(grant.id)}>{plain ? "Yes, take it back" : "Confirm revoke"}</button>
                        <button type="button" className="boring-decision-choice" disabled={revoking} ref={cancelRef} onClick={() => {
                          restoreRevokeFocus.current = true;
                          setConfirmId(null);
                        }}>Cancel</button>
                      </div>
                    </div>
                  ) : null}
                  <button type="button" className="boring-decision-choice" hidden={confirmId === grant.id}
                    aria-label={plain ? `Take back the skip for ${skipPlace(grant, views)}. ${skipCovers(grant)}` : `Revoke waiver for ${waiverScope(grant, views)}`} disabled={loading || Boolean(confirmId)}
                    onClick={(event) => { revokeRef.current = event.currentTarget; setConfirmId(grant.id); }}>{plain ? "Take back" : "Revoke"}</button>
                </li>
              ))}
            </ul>
          )}
          <div className="boring-decision-choices">
            {receipt ? <button type="button" className="boring-decision-dismiss" onClick={() => {
              setStatus("");
              refocusAfterClose([() => visibleEl('[role="tab"][aria-selected="true"]')], 10);
            }}>Close</button> : <button type="button" className="boring-decision-choice" disabled={loading || Boolean(confirmId)} onClick={() => {
              setStatus("");
              refresh((value) => value + 1);
            }}>{plain ? "Refresh" : "Refresh waivers"}</button>}
          </div>
        </div>
      </details>
    </div>
  );
}


function revealDecisionCard(id: string, openDeferred: (fold?: HTMLDetailsElement) => void): HTMLElement | null {
  const card = document.getElementById(id);
  const fold = card?.closest<HTMLDetailsElement>("details.boring-decision-deferred");
  if (fold) {
    openDeferred(fold);
    fold.open = true; // Give the card a layout box before scrolling or focusing it.
  }
  card?.scrollIntoView?.({ block: "center", behavior: "smooth" });
  card?.focus?.({ preventScroll: true });
  return card;
}

type FocusCandidate = HTMLElement | null | undefined | (() => HTMLElement | null | undefined);
/**
 * Minor 2: a Close removed the focused control. Once the DOM settles, focus the first candidate still on the page, so
 * focus never falls to the page body; nothing moves if focus already went somewhere else.
 */
export function refocusAfterClose(candidates: readonly FocusCandidate[], retries = 0): void {
  if (typeof document === "undefined") return;
  setTimeout(() => {
    const active = document.activeElement;
    if (active && active !== document.body && active.isConnected) return;
    for (const c of candidates) {
      const el = typeof c === "function" ? c() : c;
      if (el && el.isConnected) { el.focus({ preventScroll: true }); if (document.activeElement === el) return; }
    }
    // The target may not be rendered yet (the phone tab changes after Close): try again a few times.
    if (retries > 0) refocusAfterClose(candidates, retries - 1);
  }, retries > 0 ? 50 : 0);
}
const visibleEl = (selector: string): HTMLElement | null => {
  const el = document.querySelector<HTMLElement>(selector);
  if (!el || !el.isConnected || el.closest("[hidden]")) return null;
  const r = el.getBoundingClientRect();
  return r.width > 0 && r.height > 0 ? el : null;
};
/** Where focus goes when the last notice or bar message closes: the bar status, desktop main, or a labelled phone target (never bare phone-cockpit when one exists, never a text field). */
const pageFallbackFocus = (from: Element | null): FocusCandidate[] => [
  () => document.querySelector<HTMLElement>('[data-testid="boring-decision-bar-status"]'),
  from?.closest<HTMLElement>("main") ?? null,
  () => document.querySelector<HTMLElement>("main"),
  () => visibleEl('[data-testid="phone-back-decide"]'),
  () => visibleEl('[data-testid="phone-back-overlord"]'),
  () => visibleEl(".boring-one-decide-title"),
  () => visibleEl('.shell-v2-phone-chat-tabs [role="tab"][aria-selected="true"]'),
  () => visibleEl('.phone-tabs [role="tab"][aria-selected="true"]'),
  () => visibleEl('.shell-v2-phone-tabs [role="tab"][aria-selected="true"]'),
  from?.closest<HTMLElement>('[data-testid="phone-cockpit"]') ?? null,
  () => document.querySelector<HTMLElement>('[data-testid="phone-cockpit"]'),
];
/**
 * UX Major 2: a new warning (an ask closed while the owner typed in it, or rejected as closed after Send left focus on
 * the passive bar status) is shown where they look. Only when focus fell to the page body or sits on the passive bar
 * status: scroll it into view and focus it. If they are busy in a text field or another control, nothing moves under
 * them; role=alert still announces it.
 */
export function revealFreshNotice(li: HTMLElement | null | undefined): boolean {
  if (!li || typeof document === "undefined") return false;
  const active = document.activeElement;
  const passiveBarStatus = active?.getAttribute?.("data-testid") === "boring-decision-bar-status";
  if (active && active !== document.body && !passiveBarStatus) return false;
  li.scrollIntoView?.({ block: "center" });
  li.focus?.({ preventScroll: true });
  return true;
}
function AnswerNoticeItems({ notices, className, testId }: { notices: readonly AnswerNotice[]; className: string; testId: string }) {
  const listRef = useRef<HTMLUListElement | null>(null);
  useEffect(() => {
    // Only a notice no list has shown yet (however slow its first render): a list mounting later with notices already
    // shown (a dock taking over) must not grab focus or scroll its own first notice away. The first new one is revealed.
    const fresh = takeUnshownNotices(notices).filter((n) => n.tone === "warn");
    if (fresh.length) revealFreshNotice(listRef.current?.querySelector<HTMLElement>(`[data-notice-key="${fresh[0].key}"]`));
  }, [notices]);
  const close = (n: AnswerNotice, btn: HTMLElement) => {
    const hadFocus = typeof document !== "undefined" && document.activeElement === btn;
    const li = btn.closest("li");
    const next = (li?.nextElementSibling ?? li?.previousElementSibling)?.querySelector<HTMLElement>("button") ?? null;
    const fallback = pageFallbackFocus(li);
    dismissAnswerNotice(n.key);
    if (hadFocus) refocusAfterClose([next, ...fallback]);
  };
  return (
    <ul ref={listRef} className={className} data-testid={testId} aria-label="Answer notices">
      {notices.map((n) => {
        const closeLabel = n.savedDraft && n.id.startsWith("gone:") ? "Discard draft" : "Close";
        return (
          <li key={n.key} role={n.tone === "ok" ? "status" : "alert"} className={`is-${n.tone}`} data-testid={`answer-notice-${n.id}`} data-notice-key={n.key} tabIndex={-1}>
            <span className="boring-decision-notice-text">{n.text}</span>
            <button type="button" className="boring-decision-pill-preset" aria-label={`${closeLabel}: ${n.text}`} onClick={(e) => close(n, e.currentTarget)}>{closeLabel}</button>
          </li>
        );
      })}
    </ul>
  );
}

/** Shared answer notices (not sent, no longer open, sent after its bar closed), listed once, by the highest-ranked
 *  mounted answer surface, until the owner closes them. Closing is the only way one goes away. */
export function AnswerNoticeList({ token, className = "boring-decision-notices" }: { token: symbol; className?: string }) {
  const notices = useAnswerNotices();
  const host = useIsNoticeHost(token);
  if (!host || notices.length === 0) return null;
  return <AnswerNoticeItems notices={notices} className={className} testId="answer-notices" />;
}

/**
 * The shell's fallback: when no answer surface is mounted (the Decide panel just closed), the notices show here. It is a
 * plain strip in the page flow (bottom of the centre column on desktop, above the bottom tabs on the phone), so it takes
 * its own space: it covers nothing and nothing can squeeze it to zero. Its height is capped by CSS and the list scrolls.
 */
export function AnswerNoticeDock() {
  const notices = useAnswerNotices();
  const hosted = useHasNoticeHost();
  const dockRef = useRef<HTMLElement | null>(null);
  const [overflows, setOverflows] = useState(false);
  useEffect(() => {
    const el = dockRef.current;
    if (hosted || !el || notices.length <= 1) {
      setOverflows(false);
      return;
    }
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    measure();
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    for (const child of el.children) ro?.observe(child);
    window.addEventListener("resize", measure);
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [hosted, notices.length]);
  if (hosted || notices.length === 0) return null;
  return (
    <section
      ref={dockRef}
      className={`boring-decision-notice-dock${overflows ? " is-scrollable" : ""}`}
      data-testid="answer-notice-dock"
      aria-label="Answer notices"
    >
      {notices.length > 1 && (
        <div className="boring-decision-notice-head" data-testid="answer-notice-count">
          {notices.length} notices{overflows ? " · Scroll for more" : ""}
        </div>
      )}
      <AnswerNoticeItems notices={notices} className="boring-decision-notices" testId="answer-notices" />
    </section>
  );
}

/** A queue or offscreen row whose ask another surface answers: the ask and a jump to that card. */
function AnswerJumpRow({ item, where, staged, sendingNow, undoNow = sendingNow, rowType }: { item: DecisionItem; where: AnswerSurfaceKind; staged: boolean; sendingNow: boolean; undoNow?: boolean; rowType: DecisionRowType }) {
  const label = answerSurfaceLabel(where);
  return (
    <article className="boring-decision-card boring-decision-compact" data-testid={`boring-decision-compact-${item.id}`} data-row-type={rowType}>
      <span className="boring-decision-ask">{item.ask}</span>
      {(staged || sendingNow) && <span className="boring-decision-staged-mark" data-testid={`boring-decision-compact-staged-${item.id}`}>
        {sendingNow ? (undoNow ? "Sending · Undo is in the bar" : "Sending…") : `Staged in ${label} · Send is in the bar`}</span>}
      <button type="button" className="boring-decision-pill-preset" data-testid={`boring-decision-jump-${item.id}`} onClick={() => jumpToAnswerColumnCard(item.id)}>
        Answer in {label} ↗
      </button>
    </article>
  );
}

/** Pick the next unresolved bare-letter lean card id to jump to, cycling through the list (idea-1164). */
export function nextNeedLookId(ids: readonly string[], lastId: string | null): string | null {
  if (ids.length === 0) return null;
  if (!lastId) return ids[0];
  const idx = ids.indexOf(lastId);
  return idx < 0 ? ids[0] : ids[(idx + 1) % ids.length];
}

// ---- Component --------------------------------------------------------------------------------

export type BarFocusTarget = "undo" | "sent" | "undone";
/**
 * M2: move focus inside the Send bar after it re-renders: Undo when a send is queued, the Send button after Undo, the
 * bar status when the window ends. Never steals focus: only when focus is on the page body (the pressed button was
 * removed) or already in this bar.
 */
export function focusInBar(bar: HTMLElement | null, want: BarFocusTarget): boolean {
  if (!bar || typeof document === "undefined") return false;
  const active = document.activeElement;
  if (active && active !== document.body && !bar.contains(active)) return false;
  const status = '[data-testid="boring-decision-bar-status"]';
  const sel = want === "undo" ? '[data-testid="boring-decision-undo-btn"]' : want === "undone" ? '[data-testid="boring-decision-send-btn"]:not(:disabled)' : status;
  const el = bar.querySelector<HTMLElement>(sel) ?? bar.querySelector<HTMLElement>(status);
  if (!el) return false;
  el.focus({ preventScroll: true });
  return true;
}

type BannerLine = { tone: "ok" | "err"; text: string };
/** A bar message: `text` is the whole message (aria-label, one-line case); `lines` keeps each part on its own line. */
export function bannerOf(tone: "ok" | "err", lines: BannerLine[]): { tone: "ok" | "err"; text: string; lines: BannerLine[] } {
  return { tone, text: lines.map((l) => l.text).join(" "), lines };
}

type PendingSend = {
  batch: AnswerPayloadItem[];
  note: string;
  deadline: number;
  remainingSec: number;
};

export function WorkspaceTitle({ id, children, aside }: { id: string; children: React.ReactNode; aside?: React.ReactNode }) {
  return (
    <header className="shell-v2-column-header">
      <h2 id={id}>{children}</h2>{aside}
    </header>
  );
}

/** The workspace Needs-you column's More: closed by default; holds filters, waivers, Live status and Done recently. */
export function WorkspaceNeedsMore({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <div className="shell-v2-right-more" data-testid="workspace-needs-more">
    <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
      <span className="shell-v2-right-chevron" aria-hidden="true" />More</button>
    {open && <div id={id} className="shell-v2-right-more-body">{children}</div>}
  </div>;
}

export function DecisionDeskWorkspace({ active, attention, centerTitle, children, deskPage }: {
  active: boolean;
  /** Rendered only on the Decision Desk page (`deskPage`): the one place the full desk lives. */
  attention: React.ReactNode;
  centerTitle: string;
  children: React.ReactNode;
  /** True on the Decision Desk page. Elsewhere the workspace is the center column alone: Needs you lives in the right rail. */
  deskPage?: boolean;
}) {
  const desk = active && !!deskPage;
  return (
    // Keep the workspace subtree mounted as the frame adds or removes its columns.
    <div className={active ? "boring-decision-desk shell-v2-workspace" : "boring-frame-content"}
      data-testid={active ? "shell-v2-workspace" : undefined} data-no-needs={active || undefined}>
      {!active && <section className="boring-frame-content"><div className="boring-frame-content">{attention}</div></section>}
      <section className={active ? "shell-v2-column shell-v2-center" : "boring-frame-content"}
        aria-labelledby={active ? "shell-v2-center-title" : undefined}>
        {active && <WorkspaceTitle id="shell-v2-center-title">{desk ? "Decide" : centerTitle}</WorkspaceTitle>}
        {desk ? attention : children}
      </section>
    </div>
  );
}

const RESUME_HELD_VERBS = new Set(["unhold", "resume", "resume-work", "unhold-work", "scheduler.unhold"]);

/**
 * True only when a logged decision explicitly references the exact same held work item and offers the same
 * resume/unhold action. An unrelated ask from a worker listed in dispatch attempts must never hide Resume.
 */
export function decisionCoversHeldWork(
  item: Pick<DecisionItem, "id" | "squad" | "kind" | "action" | "payload" | "sourceIds">,
  held: Pick<BuildNeed, "id" | "projectId" | "workId">,
): boolean {
  if (!held.projectId || !held.workId) return false;
  if (item.squad.toLowerCase() !== held.projectId.toLowerCase()) return false;
  const workId = held.workId;
  const argsWorkId = item.action?.args && typeof item.action.args === "object"
    ? (item.action.args as Record<string, unknown>).workId
    : undefined;
  const payloadWorkId = item.payload && typeof item.payload === "object"
    ? (item.payload as Record<string, unknown>).workId
    : undefined;
  const refsWork =
    item.id === `held:${workId}` ||
    Boolean(item.sourceIds?.includes(`held:${workId}`)) ||
    argsWorkId === workId ||
    payloadWorkId === workId;
  if (!refsWork) return false;
  const verb = typeof item.action?.verb === "string" ? item.action.verb.toLowerCase() : "";
  return item.kind === "action" && RESUME_HELD_VERBS.has(verb);
}

function OneDecideChatAskCard({
  projectId,
  projectName,
  laneLabel,
  agentId,
  agentTitle,
  offer,
  targeted,
  revealed = false,
  mock,
}: {
  /** The mock page's look, with the same undo window as every other answer there. */
  mock?: { mascotSrc: string; place: string; age: string; undoMs: number };
  projectId: string;
  projectName: string;
  laneLabel?: string;
  agentId: string;
  agentTitle: string;
  offer: ChatDecisionState;
  targeted: boolean;
  revealed?: boolean;
}) {
  const sendKey = chatAskDismissKey(offer.id, offer.sourceRef);
  const dismissKey = sendKey;
  const reply = useChatAskDraft(offer.id);
  const setReply = (value: string) => setChatAskDraft(offer.id, value);
  const sendState = useAskSendState(sendKey);
  const sending = sendState?.status === "sending";
  const failed = sendState?.status === "failed";
  const delivered = sendState?.status === "delivered";
  const uncertainFail = failed && sendState?.failureKind !== "rejected";
  const controlsLocked = sending || delivered;
  const inputsLocked = controlsLocked || uncertainFail;
  const encodedReply = reply.trim() ? encodeChatTransfer(reply.trim(), offer.sourceRef, agentTitle) : "";
  const editedAfterFail = failed && !uncertainFail && Boolean(encodedReply && encodedReply !== sendState?.text);
  const [err, setErr] = useState("");
  const canAnswer = getDeviceRole() === "owner" && !getLocalReadOnly();

  const finalizeDelivered = useCallback(() => {
    const agent = getPaseoState().agents.get(agentId);
    const ny = agent ? ownerNeedsYouOf(agent) : null;
    if (ny && needsYouMatchesChatOffer(ny, offer)) {
      void clearNeedsYou(agent!, { optimistic: true }).catch(() => undefined);
    }
    clearChatAskDraft(offer.id);
    forgetRememberedChatAsk(offer.id, offer.sourceRef);
    dismissDecision(dismissKey);
    forgetAskSend(sendKey);
    void refreshDecisions();
  }, [agentId, offer, dismissKey, sendKey]);

  const send = async (text: string) => {
    if (!canAnswer || controlsLocked) return;
    if (uncertainFail && text !== sendState?.text) return;
    setErr("");
    try {
      if (failed) await retryAskSend(sendKey, uncertainFail ? undefined : text);
      else await sendAskMessage(sendKey, agentId, text, { onDelivered: finalizeDelivered });
    } catch (e) {
      setErr(`Could not send: ${(e as Error)?.message ?? e}`);
    }
  };

  const retry = async (nextText?: string) => {
    if (!canAnswer || !failed || sending) return;
    setErr("");
    try {
      await retryAskSend(sendKey, uncertainFail ? undefined : nextText);
    } catch (e) {
      setErr(`Could not send: ${(e as Error)?.message ?? e}`);
    }
  };

  // Mock page: a tapped answer waits out the undo window. Leaving the card sends it, like the other answers on the page.
  const [held, setHeld] = useState<{ label: string; text: string } | null>(null);
  const heldRef = useRef<string | null>(null);
  const sendRef = useRef(send);
  sendRef.current = send;
  const release = useCallback(() => {
    const text = heldRef.current;
    heldRef.current = null;
    if (text !== null) void sendRef.current(text);
  }, []);
  useEffect(() => release, [release]);
  const undoWindow = mock?.undoMs ?? 0;
  useEffect(() => {
    if (!held) return;
    const timer = setTimeout(() => { setHeld(null); release(); }, undoWindow);
    return () => clearTimeout(timer);
  }, [held, undoWindow, release]);
  const hold = (label: string, text: string) => {
    if (!canAnswer || inputsLocked || heldRef.current !== null) return;
    heldRef.current = text;
    setHeld({ label, text });
  };

  const dismiss = () => {
    if (!canAnswer || sending || delivered || heldRef.current !== null) return;
    clearChatAskDraft(offer.id);
    forgetRememberedChatAsk(offer.id, offer.sourceRef);
    dismissDecision(dismissKey);
    forgetAskSend(sendKey);
    void refreshDecisions();
  };

  const errDetail = err || (failed && sendState?.error ? sendState.error : "");
  const shownErr = err || (failed && sendState?.error ? `Could not send: ${sendState.error}` : "");

  if (mock) {
    const lean = splitOptionText(offer.action ?? "");
    return (
      <article
        tabIndex={-1}
        className="bdd-mock-focus-card"
        data-ask-id={offer.id}
        data-targeted={targeted || undefined}
        data-revealed={revealed || undefined}
        data-testid={`decide-chat-ask-${offer.id}`}
        data-project-id={projectId}
      >
        <div className="bdd-mock-focus-grid is-single">
          <div className="bdd-mock-focus-main">
            <div className="bdd-mock-focus-meta">
              <span>{[mock.place, `asked in chat by ${agentTitle}`, mock.age ? `waiting ${mock.age}` : ""].filter(Boolean).join(", ")}</span>
            </div>
            <h2 className="bdd-mock-focus-title">{offer.summary}</h2>
            {offer.decides && <p className="bdd-mock-decides"><strong>What it decides:</strong> {offer.decides}</p>}
            <div className="mock-rule" aria-hidden="true" />
            {held || sending || delivered ? (
              <div className="bdd-mock-lean-box is-staged" role="status" data-testid={`decide-chat-sending-${offer.id}`}>
                <div className="bdd-mock-lean-content">
                  <span className="bdd-mock-lean-title">{held ? `Your answer: ${held.label}` : delivered ? `✓ Sent to ${agentTitle}` : "Sending…"}</span>
                  {held && <p className="bdd-mock-lean-rationale">{`Goes to ${agentTitle} in ${Math.max(1, Math.round(undoWindow / 1000))}s, or as soon as you open another question.`}</p>}
                  {held && (
                    <div className="bdd-mock-lean-actions">
                      <button type="button" className="mock-b2" data-testid={`decide-mock-undo-${offer.id}`} onClick={() => { heldRef.current = null; setHeld(null); }}>Undo</button>
                    </div>
                  )}
                </div>
              </div>
            ) : canAnswer && (
              <>
                {offer.action && (
                  <div className="bdd-mock-lean-box">
                    <img className="bdd-mock-mascot" src={mock.mascotSrc} alt="" width={64} height={64} />
                    <div className="bdd-mock-lean-content">
                      <span className="bdd-mock-lean-kicker mock-px">I&apos;d pick this</span>
                      <span className="bdd-mock-lean-title">{lean.label}</span>
                      {lean.detail && <p className="bdd-mock-lean-rationale">{lean.detail}</p>}
                      <div className="bdd-mock-lean-actions">
                        <button type="button" className="mock-b1" data-testid={`decide-chat-lean-${offer.id}`} disabled={inputsLocked} onClick={() => hold(lean.label, approvalText(offer))}>Go with this</button>
                      </div>
                    </div>
                  </div>
                )}
                {offer.alternatives.length > 0 && (
                  <div className="bdd-mock-alts" role="group" aria-label={`Alternatives for ${offer.summary}`}>
                    {offer.alternatives.map((alt, idx) => {
                      const { label, detail } = splitOptionText(alt);
                      return (
                        <button key={`${offer.id}-alt-${idx}`} type="button" className="bdd-mock-alt-btn" data-testid={`decide-chat-alt-${offer.id}-${idx}`} disabled={inputsLocked} onClick={() => hold(label, alternativeText(alt))}>
                          <span className="bdd-mock-alt-name">{label}</span>
                          {detail && <span className="bdd-mock-q-sub">{detail}</span>}
                        </button>
                      );
                    })}
                  </div>
                )}
                <div className="bdd-mock-reply-row">
                  <input
                    type="text"
                    className="boring-decision-input"
                    data-testid={`decide-chat-input-${offer.id}`}
                    aria-label={`Reply to ${offer.summary}`}
                    placeholder="Or type your own answer…"
                    disabled={inputsLocked}
                    value={reply}
                    onChange={(e) => setReply(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter" || e.nativeEvent.isComposing || failed || !reply.trim()) return;
                      e.preventDefault();
                      hold(reply.trim(), encodedReply);
                    }}
                  />
                  {failed ? (
                    <button type="button" className="mock-b2" data-testid={`decide-chat-retry-${offer.id}`} onClick={() => void (editedAfterFail ? retry(encodedReply) : retry())}>{editedAfterFail ? "Send" : "Send again"}</button>
                  ) : reply.trim() && (
                    <button type="button" className="mock-b2" data-testid={`decide-chat-send-${offer.id}`} onClick={() => hold(reply.trim(), encodedReply)}>Send</button>
                  )}
                </div>
                <div className="bdd-mock-links">
                  <button type="button" className="mock-t" data-testid={`decide-chat-dismiss-${offer.id}`} onClick={dismiss}>Dismiss</button>
                </div>
                <p className="bdd-mock-hint">Dismiss closes the question without telling the agent.</p>
                {uncertainFail && (
                  <div className="boring-decision-row-err" role="alert" data-testid={`decide-chat-uncertain-${offer.id}`}>
                    The server did not confirm this answer, so it may have arrived. Send again repeats the same words, or Dismiss closes it.{errDetail ? ` (${errDetail})` : ""}
                  </div>
                )}
              </>
            )}
            {!(uncertainFail && canAnswer) && shownErr && <div className="boring-decision-row-err" role="alert">{shownErr}</div>}
          </div>
        </div>
      </article>
    );
  }

  return (
    <article
      tabIndex={-1}
      className={`boring-decision-card boring-chat-ask-card${targeted || revealed ? " is-flash" : ""}`}
      data-ask-id={offer.id}
      data-targeted={targeted || undefined}
      data-revealed={revealed || undefined}
      data-testid={`decide-chat-ask-${offer.id}`}
      data-project-id={projectId}
    >
      <div className="boring-decision-card-meta">
        <span className="boring-decision-tag is-chat">chat</span>
        <span>{projectName} › {laneLabel ? `@${laneLabel.replace(/^@/, "")}` : "Desk"} · {agentTitle}</span>
      </div>
      <div className="boring-decision-ask">{offer.summary}</div>
      {offer.decides && (
        <div className="boring-decision-decides">
          <span className="boring-decision-decides-label">Decides:</span> {offer.decides}
        </div>
      )}
      {canAnswer && (
        <>
          <div className="boring-decision-choices" role="group" aria-label={`Options for ${offer.summary}`}>
            {offer.action && (
              <button
                type="button"
                className="boring-decision-choice is-lean suggested"
                data-testid={`decide-chat-lean-${offer.id}`}
                disabled={inputsLocked}
                onClick={() => void send(approvalText(offer))}
              >
                <span className="boring-decision-choice-tag">Lean</span>
                <span>{offer.action}</span>
              </button>
            )}
            {offer.alternatives.map((alt, idx) => (
              <button
                key={`${offer.id}-alt-${idx}`}
                type="button"
                className="boring-decision-choice"
                data-testid={`decide-chat-alt-${offer.id}-${idx}`}
                disabled={inputsLocked}
                onClick={() => void send(alternativeText(alt))}
              >
                <span className="boring-decision-choice-tag is-alt">Or</span>
                <span>{alt}</span>
              </button>
            ))}
          </div>
          <div className="boring-decision-answer-row">
            <input
              type="text"
              className="boring-decision-input"
              data-testid={`decide-chat-input-${offer.id}`}
              aria-label={`Reply to ${offer.summary}`}
              placeholder="Type a reply…"
              disabled={inputsLocked}
              value={reply}
              onChange={(e) => setReply(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !inputsLocked && reply.trim()) {
                  e.preventDefault();
                  void send(encodedReply);
                }
              }}
            />
            {failed ? (
              <button
                type="button"
                className="boring-decision-send-btn"
                data-testid={`decide-chat-retry-${offer.id}`}
                onClick={() => void (editedAfterFail ? retry(encodedReply) : retry())}
              >
                {editedAfterFail ? "Send" : "Send again"}
              </button>
            ) : reply.trim() && (
              <button
                type="button"
                className="boring-decision-send-btn"
                data-testid={`decide-chat-send-${offer.id}`}
                disabled={controlsLocked}
                onClick={() => void send(encodedReply)}
              >
                Send
              </button>
            )}
            <button
              type="button"
              className="boring-decision-dismiss"
              data-testid={`decide-chat-dismiss-${offer.id}`}
              disabled={sending || delivered}
              onClick={dismiss}
            >
              Not now
            </button>
          </div>
          {uncertainFail && (
            <div className="boring-decision-row-err" role="alert" data-testid={`decide-chat-uncertain-${offer.id}`}>
              We didn&apos;t get a clear answer from the server, so your first try may have arrived. Editing is locked — tap Send again to retry the same reply, or Not now to dismiss.{errDetail ? ` (${errDetail})` : ""}
            </div>
          )}
        </>
      )}
      {sending && (
        <span className="boring-decision-bar-status" role="status" data-testid={`decide-chat-sending-${offer.id}`}>
          Sending…
        </span>
      )}
      {!(uncertainFail && canAnswer) && shownErr && <div className="boring-decision-row-err" role="alert">{shownErr}</div>}
    </article>
  );
}

type DecisionAttachment = { url: string; caption?: string; label?: string };
function isSafeAttachmentUrl(raw: string): boolean {
  const s = raw.trim();
  if (!s) return false;
  if (s.startsWith("/") && !s.startsWith("//")) return true;
  if (/^https?:\/\//i.test(s)) return true;
  if (/^data:image\/(?:png|jpeg|jpg|webp|gif|avif);base64,/i.test(s)) return true;
  return false;
}

/** Extracts a real safe image attachment from a decision payload; returns null when absent. */
export function getDecisionAttachment(item: Pick<DecisionItem, "payload">): DecisionAttachment | null {
  const p = item.payload;
  if (!p || typeof p !== "object") return null;
  const obj = p.attachment && typeof p.attachment === "object" ? (p.attachment as Record<string, unknown>) : null;
  const candidates = [
    obj?.url,
    obj?.src,
    p.attachmentUrl,
    p.imageUrl,
    p.screenshotUrl,
    p.screenshot,
    p.previewUrl,
  ];
  const url = candidates.find((v): v is string => typeof v === "string" && isSafeAttachmentUrl(v));
  if (!url) return null;
  const caption = [obj?.caption, p.attachmentCaption, p.previewCaption].find(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  const label = [obj?.label, p.attachmentLabel].find(
    (v): v is string => typeof v === "string" && v.trim().length > 0,
  );
  return { url: url.trim(), caption: caption?.trim(), label: label?.trim() };
}

function getDecisionIfWait(item: Pick<DecisionItem, "payload">): string | null {
  const raw = item.payload?.ifWait;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function getDecisionRationale(item: Pick<DecisionItem, "payload">): string | null {
  const p = item.payload;
  if (!p || typeof p !== "object") return null;
  const raw = typeof p.rationale === "string" ? p.rationale : typeof p.reason === "string" ? p.reason : "";
  return raw.trim() ? raw.trim() : null;
}

function useMockTheme(): "dark" | "light" {
  const read = (): "dark" | "light" =>
    typeof document !== "undefined" && document.documentElement?.dataset?.theme === "light" ? "light" : "dark";
  const [theme, setTheme] = useState<"dark" | "light">(read);
  useEffect(() => {
    const sync = () => setTheme(read());
    sync();
    const mo = typeof MutationObserver !== "undefined" ? new MutationObserver(sync) : null;
    if (mo && document.documentElement) {
      mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    }
    return () => mo?.disconnect();
  }, []);
  return theme;
}

type DecideFeatureWatchType = typeof import("./DecideFeatureWatch").DecideFeatureWatch;

/** The feature watcher, loaded only once the mock layout is on: with the skin off its code and feeds stay out of the page. */
function useDecideFeatureWatch(active: boolean): DecideFeatureWatchType | null {
  const [Watch, setWatch] = useState<DecideFeatureWatchType | null>(null);
  useEffect(() => {
    if (!active) return;
    let current = true;
    import("./DecideFeatureWatch").then(
      (mod) => { if (current) setWatch(() => mod.DecideFeatureWatch); },
      () => {}, // Optional side column: the question stays fully answerable without it.
    );
    return () => { current = false; };
  }, [active]);
  return Watch;
}

function formatMockAge(ts: number, now: number): string {
  const s = formatAge(ts, now);
  return s ? s.replace(/\s+ago$/i, "") : "";
}

function formatMockProjectLabel(views: TeamView[], squadId: string, fallback?: string): string {
  return views.find((v) => v.team.id.toLowerCase() === squadId.toLowerCase())?.team.name?.trim() || fallback || squadId;
}

function parseMockAnsweredDecision(entry: FeedEntry): { question: string; answer: string } {
  const formatted = formatDecisionAnswerText(entry.text).replace(/^You answered:\s*/, "");
  const arrowIdx = formatted.lastIndexOf(" → ");
  if (arrowIdx !== -1) {
    return { question: formatted.slice(0, arrowIdx).trim(), answer: formatted.slice(arrowIdx + 3).trim() };
  }
  return { question: formatted.trim(), answer: "" };
}

const proposalAskId = (r: WaitingRow) => `proposal:${r.teamId.toLowerCase()}:${r.laneId}:${r.proposal.id}`;
/** Ask text with `code` marks drawn as code. Everything else is shown as written. */
export function AskText({ text }: { text: string | null | undefined }) {
  const parts = (text ?? "").split(/`([^`\n]+)`/);
  return <>{parts.map((part, i) => i % 2 ? <code key={i} className="ask-code">{part}</code> : part)}</>;
}

/** The feed has already resolved the authorized replacement lineage for this card. */
function DecisionSlotUpdate({ item }: { item: Pick<DecisionItem, "slotUpdate" | "ts"> }) {
  const update = item.slotUpdate;
  if (!update || typeof update.previousText !== "string" || !Number.isSafeInteger(update.count) || update.count < 2) return null;
  const previousText = update.previousText.trim();
  if (!previousText) return null;
  const clock = item.ts > 0 ? etClock(item.ts) : "";
  return (
    <div className="boring-decision-slot-update" data-testid="decision-slot-update">
      <span className="boring-decision-slot-previous" title={previousText}>Was: {previousText}</span>
      <span className="boring-decision-slot-detail">
        {` · updated ${update.count - 1}×`}
        {clock && <> · <time dateTime={new Date(item.ts).toISOString()} title={etDateTime(item.ts)}>{clock}</time></>}
      </span>
    </div>
  );
}

/** An agent that crashed longer ago than this is history: nobody is waiting on it. An unknown time counts as recent. */
const STOPPED_RECENT_MS = 24 * HOUR_MS;
export const isRecentStop = (since: number, now: number) => !Number.isFinite(since) || since <= 0 || now - since < STOPPED_RECENT_MS;

/** Why an agent stopped, in plain words. The provider's own text is one press away on the agent's card. */
export function plainStopReason(raw: string | null | undefined): string {
  const text = raw ?? "";
  if (/\b529\b|overloaded/i.test(text)) return "The AI service was too busy";
  if (/\b429\b|rate.?limit|usage limit|quota|resource.?exhausted/i.test(text)) return "It hit a usage limit";
  if (/\b40[13]\b|unauthori[sz]ed|authenticat|forbidden|logged out|login/i.test(text)) return "The AI service refused the sign-in";
  if (/context (?:window|length|limit)|too long|too many tokens/i.test(text)) return "Its conversation got too long";
  if (/timed? ?out|timeout|ETIMEDOUT/i.test(text)) return "The AI service did not answer in time";
  if (/\b5\d\d\b|\bEOF\b|ECONN|ENOTFOUND|socket|network|fetch failed/i.test(text)) return "It lost the connection to the AI service";
  return "It stopped with an error";
}

/** "Mod14 · go bakeoff" -> "go bakeoff": the worker number means nothing to the owner. */
const plainWho = (who: string) => who.replace(/^[A-Za-z]+\d+\s*·\s*(?=\S)/, "");

const DONE_OFFSCREEN_TEXT = "Done off-screen";

type MockReceipt = { kind: "sent"; sent: SentAnswerSummary[] } | { kind: "undone"; count: number };

/** The owner's answer in the option's own words, without option numbers. */
function answerWords(item: DecisionItem | undefined, ans: Pick<AnswerPayloadItem, "choice" | "text"> | undefined): string {
  if (!item || !ans) return "";
  if (ans.choice === "reply" || ans.choice === "dismiss") return ans.text?.trim() ?? "";
  const raw = ans.choice === "not" ? notChoiceLabel(item)
    : ans.choice === "lean" ? item.lean ?? "" : item.alts?.[Number(ans.choice.slice(4))] ?? "";
  const label = splitOptionText(raw).label;
  return ans.text?.trim() ? `${label}, with your note` : label;
}

const MULTI_UNDO_MAX_SHOWN = 2;
const MULTI_UNDO_LABEL_CAP = 24;

function clipUndoAnswerLabel(raw: string): string {
  const s = raw.trim();
  if (s.length <= MULTI_UNDO_LABEL_CAP) return s;
  const cut = s.slice(0, MULTI_UNDO_LABEL_CAP - 1);
  const wordEnd = cut.lastIndexOf(" ");
  return `${(wordEnd >= 10 ? cut.slice(0, wordEnd) : cut).trimEnd()}…`;
}

/** Undo countdown copy naming the answer + question (1 answer) or count + answers chosen (several). */
export function undoStatusParts(
  pending: { batch: readonly AnswerPayloadItem[]; note: string; remainingSec: number },
  itemsById: ReadonlyMap<string, DecisionItem>,
): { lead: string; answer: string; answerItems: string[]; join: string; ask: string; tail: string; head: string; sub: string; title: string } {
  const notePart = pending.note ? " + note" : "";
  const count = pending.batch.length;
  if (count === 1) {
    const ans = pending.batch[0];
    const item = itemsById.get(ans.id);
    const rawAns = answerWords(item, ans) || (ans.choice === "dismiss" ? "Dismiss" : ans.text?.trim() || ans.choice);
    const ask = item?.ask?.trim() || "";
    const lead = "Sending ";
    const answer = `"${rawAns}"`;
    const join = ask ? " for " : "";
    const askText = ask ? `"${ask}"` : "";
    const tail = `${notePart} in ${pending.remainingSec}s…`;
    return {
      lead,
      answer,
      answerItems: [],
      join,
      ask: askText,
      tail,
      head: `Sending${notePart} in ${pending.remainingSec}s…`,
      sub: ask ? `"${rawAns}" for "${ask}"` : `"${rawAns}"`,
      title: `${lead}${answer}${join}${askText}${tail}`,
    };
  }
  const allLabels = pending.batch
    .map((ans) => {
      const item = itemsById.get(ans.id);
      return answerWords(item, ans) || (ans.choice === "dismiss" ? "Dismiss" : ans.text?.trim() || ans.choice);
    })
    .filter(Boolean);
  const shown = allLabels.slice(0, MULTI_UNDO_MAX_SHOWN).map(clipUndoAnswerLabel);
  const answerItems = allLabels.length > shown.length ? [...shown, "…"] : shown;
  const summary = answerItems.join(", ");
  const head = `Sending ${count} answers${notePart} in ${pending.remainingSec}s…`;
  return {
    lead: summary ? `${head} · ` : head,
    answer: summary,
    answerItems,
    join: "",
    ask: "",
    tail: "",
    head,
    sub: summary,
    title: allLabels.length ? `${head} · ${allLabels.join(", ")}` : head,
  };
}

/** Where a question comes from, in names the owner gave: the project, then the feature area when it has its own name. */
function mockPlace(views: TeamView[], item: Pick<DecisionItem, "squad" | "squadName" | "lane">): string {
  const team = views.find((v) => v.team.id.toLowerCase() === item.squad.toLowerCase())?.team;
  const laneId = item.lane.replace(/^@/, "").toLowerCase();
  const lane = team?.lanes?.find((l) => String(l.id ?? "").toLowerCase() === laneId);
  const area = !laneId || lane?.hub || laneId === "hub" || laneId === item.squad.toLowerCase() ? "" : lane?.name?.trim() || laneId.replace(/[-_]+/g, " ");
  const project = formatMockProjectLabel(views, item.squad, item.squadName);
  return [project, area.toLowerCase() === project.toLowerCase() ? "" : area].filter(Boolean).join(", ");
}

const FILE_PATH = /(?<![\w@./-])`?(?!(?:node|next|three|vue)\.js\b)(?:(?:~|\.{1,2})?\/)?(?:[\w.@-]+\/)*[\w@-][\w.@-]*\.(?:[cm]?[jt]sx?|css|html?|md|json|ya?ml|gd|tscn|tres|py|rs|toml|sh|ps1|png|svg|txt)\b(?:[:#][\w.-]+)*`?/gi;
const FOLDER_PATH = /`?(?<![\w/])(?:(?:~|\.{1,2})?\/[\w.@-]+(?:\/[\w.@-]+)*|(?:src|test|docs|server|scripts|cli|runner|public|art|godot)(?:\/[\w.@-]+)+|(?:[\w.@-]+\/){2,}[\w.@-]*)\/?`?/gi;
const RECORD_ID = /`?\b(?:(?:proposal|promise|wave|work|decision|message):[\w./-]+|wrk_\w+|(?:rn|prop|ny|idea)-[0-9a-f]*\d[0-9a-f]*|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40})\b`?/gi;

const withoutRefs = (raw: string) => raw.replace(FILE_PATH, "").replace(FOLDER_PATH, "").replace(RECORD_ID, "")
  .replace(/\(\s*[,;:\s]*\)/g, "").replace(/\s+([,.;:)])/g, "$1").replace(/[,;:](?:\s*[,;:])+/g, ",").replace(/[,;:]+\s*\./g, ".")
  .replace(/\s{2,}/g, " ").trim();
const trimEnds = (text: string) => text.replace(/^[\s,.;:—–-]+|[\s,.;:—–-]+$/g, "").replace(/(?:\s+(?:in|at|see|per|from|to|of|on|for|with|and))+$/i, "");

/** A work record's text without file paths and record ids: its first sentence, or "" when nothing readable is left. */
function plainWorkText(raw: string | null | undefined): string {
  let text = withoutRefs((raw ?? "").replace(/\*\*/g, "").trim().split(/\r?\n/)[0]);
  text = trimEnds(/^.{12,}?[.!?](?=\s+[A-Z])/.exec(text)?.[0] ?? text);
  if (text.length > 110) text = `${text.slice(0, 109).replace(/\s+\S*$/, "")}…`;
  return /[a-z]{2}/i.test(text) ? text.charAt(0).toUpperCase() + text.slice(1) : "";
}

/** "docs/PLAN_FEATURE_WAVES_1222.md" -> "Feature waves": the only name some work has is its file. */
function fileWords(raw: string): string {
  const name = raw.match(FILE_PATH)?.[0].replace(/[`]|[:#].*$/g, "").split("/").pop()?.replace(/\.\w+$/, "") ?? "";
  const words = name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_.-]+/g, " ").replace(/\b(?:plan|spec|\d+)\b/gi, "").replace(/\s+/g, " ").trim().toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : "";
}

/** The recorded words a blocked row's plain text leaves out, so shortening never loses why it is stuck. Bare ids and stock text are not words. */
export function blockedWorkFullText(need: Pick<BuildNeed, "id" | "title" | "blockReason" | "blockDetail" | "reason">): string[] {
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const shown = plainBlockedWork(need);
  const out: string[] = [];
  // A title that only lost its file paths and ids still says everything; one that was cut short does not.
  const title = need.title.replace(/\*\*/g, "").trim();
  if (!same(trimEnds(withoutRefs(title)), plainWorkText(title))) out.push(title);
  for (const raw of [need.blockDetail || need.blockReason, need.reason]) {
    const text = (raw ?? "").replace(/\*\*/g, "").trim();
    if (!text || same(text, title) || out.includes(text) || /owner action required/i.test(text)) continue;
    if (!/[\s/]/.test(text.replace(RECORD_ID, "").trim())) continue;
    if (!shown.why.toLowerCase().includes(trimEnds(text).toLowerCase())) out.push(text);
  }
  return out;
}

/** A blocked row in plain words: what is stuck, why when a reason was recorded, and what the owner could do. */
export function plainBlockedWork(need: Pick<BuildNeed, "id" | "title" | "blockReason" | "reason">): { title: string; why: string } {
  const named = need.title !== need.id.replace(/^blocked:/, "");
  const text = named ? plainWorkText(need.title) : "";
  // "Fix src/BoringHome.tsx" would shrink to "Fix", so a very short title keeps its file's name as words.
  const title = (text.includes(" ") ? text : [text, named ? fileWords(need.title) : ""].filter(Boolean).join(": ")) || "Work with no name";
  // `reason` is a plan reference: some are sentences worth showing, the rest are ids or the stock "owner action required".
  const plan = /owner action required/i.test(need.reason) || need.reason === need.title ? "" : plainWorkText(need.reason);
  const reason = plainWorkText(need.blockReason) || (plan.split(" ").length > 2 ? plan : "");
  return {
    title,
    why: `${reason ? `Stuck: ${reason.replace(/[.!?]$/, "")}.` : "Stuck, and no reason was recorded."} Open it to ask what it needs.`,
  };
}

function FullText({ label, lines, testId }: { label: string; lines: string[]; testId: string }) {
  if (!lines.length) return null;
  return (
    <details className="bdd-full-text" data-testid={testId}>
      <summary>{label}</summary>
      {lines.map((line) => <p key={line}>{line}</p>)}
    </details>
  );
}

export function BoringDecisionDesk({
  views,
  folders = [],
  now,
  onOpenAgent,
  onOpenProject,
  onOpenLane,
  onOpenFeature,
  onOpenNeedsRow,
  undoMs = DECISION_UNDO_MS,
  scope,
  attention,
  doneSlot,
  onLogChanged,
  waitingInChat = [],
  stoppedAgents = [],
  heldWork = [],
  heldWorkUnknown = false,
  renderHeldResume,
  blockedWork = [],
  blockedWorkUnknown = false,
  hasQueueAttention = false,
  inWorkspace = false,
  embedded = false,
  moreOnly = false,
  cardsOnly = false,
  slideConfirm = false,
  parked = false,
  onParkedSendSettled,
  projectsError = false,
  mockFrame,
}: {
  views: TeamView[];
  folders?: FolderDef[];
  now: number;
  onOpenAgent?: (view: TeamView, agentId: string) => void;
  onOpenProject?: (teamId: string) => void;
  onOpenLane?: (laneId: string, projectId?: string) => void;
  onOpenFeature?: (featureKey: string, projectId: string) => void;
  onOpenNeedsRow?: (row: NeedsYouRow) => void;
  undoMs?: number;
  scope: ReturnType<typeof useDecisionScope>;
  attention?: React.ReactNode;
  doneSlot?: React.ReactNode;
  onLogChanged?: () => void;
  waitingInChat?: NeedsYouRow[];
  stoppedAgents?: NeedsYouRow[];
  heldWork?: BuildNeed[];
  heldWorkUnknown?: boolean;
  renderHeldResume?: (need: BuildNeed) => React.ReactNode;
  blockedWork?: BuildNeed[];
  blockedWorkUnknown?: boolean;
  hasQueueAttention?: boolean;
  inWorkspace?: boolean;
  embedded?: boolean;
  /** Needs-you panel's More: only the filters, summary, standing waivers and Live status; the cards and the batch bar live elsewhere. */
  moreOnly?: boolean;
  /** Workspace Needs-you column with asks: just the cards (and the batch bar once an answer is queued). Filters, waivers and Live status sit behind More. */
  cardsOnly?: boolean;
  /** Confirm destructive owner actions with a slide control (phone). */
  slideConfirm?: boolean;
  /** True while the phone keeps this panel mounted behind another tab so Undo timers and requests finish safely. */
  parked?: boolean;
  /** Called right as a send batch settles so a parked phone strip clears in the same render commit as any AnswerNoticeDock update. */
  onParkedSendSettled?: () => void;
  /** True when the initial /api/teams load failed, so headings never report a misleading 0 count. */
  projectsError?: boolean;
  /** Shared final-mock window frame adapter (title bar + portaled subbar + focusable H1 ref). */
  mockFrame?: {
    Subbar: ComponentType<{ ownActions?: boolean; children: ReactNode }>;
    onTitle: (title: string | null) => void;
    headingRef: RefObject<HTMLHeadingElement | null>;
  };
}) {
  const store = useSyncExternalStore(subscribeStore, () => storeState, () => storeState);
  const dismissedRev = useSyncExternalStore(subscribeDismissed, dismissedVersion, dismissedVersion);
  const canAnswer = getDeviceRole() === "owner" && !getLocalReadOnly();
  const isOneDecide = !cardsOnly && !moreOnly && !embedded;
  const mockSkin = useSkin();
  const useMockLayout = isOneDecide && mockSkin;
  /** Desktop only: a phone (slide to confirm) keeps its own words even when it has the new look on. */
  const plainWords = useMockLayout && !slideConfirm;
  const inMockFrame = useMockLayout && Boolean(mockFrame);
  const mockTheme = useMockTheme();
  const [mockSort, setMockSort] = useState<"oldest" | "newest">("oldest");
  const [mockFocusKey, setMockFocusKey] = useState<string | null>(null);
  const [mockStoppedOpen, setMockStoppedOpen] = useState(false);
  const [mockProposalInfo, setMockProposalInfo] = useState<{ rows: WaitingRow[]; hiddenByTeam: Record<string, number>; hidden: number; doneCount: number }>({ rows: [], hiddenByTeam: {}, hidden: 0, doneCount: 0 });
  const handleMockProposalsChange = useCallback((info: { rows: WaitingRow[]; hiddenByTeam: Record<string, number>; hidden: number; doneCount: number }) => {
    setMockProposalInfo(info);
  }, []);
  const [mockNextKeys, setMockNextKeys] = useState<string[]>([]);
  const [mockProposalKey, setMockProposalKey] = useState<string | null>(null);
  const [mockOlderOpen, setMockOlderOpen] = useState(false);
  const [mockQuestionsExpanded, setMockQuestionsExpanded] = useState(false);
  const [undoOneOpen, setUndoOneOpen] = useState(false);
  const [isPhoneWidth, setIsPhoneWidth] = useState(() => (typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia("(max-width: 640px)").matches : false));
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia("(max-width: 640px)");
    const onChange = () => setIsPhoneWidth(mql.matches);
    onChange();
    mql.addEventListener?.("change", onChange);
    return () => mql.removeEventListener?.("change", onChange);
  }, []);
  const [mockReceipt, setMockReceipt] = useState<MockReceipt | null>(null);
  const [permBusyId, setPermBusyId] = useState<string | null>(null);
  const [permErr, setPermErr] = useState<string | null>(null);
  const proposalsPaneRef = useRef<HTMLDivElement | null>(null);
  const { overrides, updateOverrides, pills: scopePills, visibleItems: scopeVisibleItems, waitingProposals, totalProposals, proposalCounts } = scope;
  const dedupedHeldWork = useMemo(() => {
    if (!isOneDecide || heldWork.length === 0) return heldWork;
    return heldWork.filter((h) => !store.items.some((d) => decisionCoversHeldWork(d, h)));
  }, [isOneDecide, heldWork, store.items]);
  const [deferredOpen, setDeferredOpen] = useState(false);
  // Drafts are shared with every other surface showing the same ask (R9); `locked` = asks in a send anywhere.
  const { drafts: staged, locked, undoable } = useDecisionDrafts();
  const setStaged = updateDecisionDrafts;
  const owners = useAnswerOwners();
  const note = useDecisionNote();
  const setNote = setDecisionNote;
  const trimmedNote = note.trim();
  const [logRev, setLogRev] = useState(0);
  const onLogChangedRef = useRef(onLogChanged);
  onLogChangedRef.current = onLogChanged;
  useEffect(() => {
    if (logRev > 0) onLogChangedRef.current?.();
  }, [logRev]);
  const [pending, setPending] = useState<PendingSend | null>(null);
  useEffect(() => {
    if (!pending || pending.batch.length <= 1) setUndoOneOpen(false);
  }, [pending]);
  const [sending, setSending] = useState(false);
  const [progress, setProgress] = useState<{ sent: number; total: number } | null>(null);
  /** `lines`: a banner with several messages (sent, not sent, already answered) shows one per line, each with its glyph. */
  const [banner, setBanner] = useState<{ tone: "ok" | "err"; text: string; lines?: BannerLine[] } | null>(null);
  const [bannerOpen, setBannerOpen] = useState(false);
  const [sweepResult, setSweepResult] = useState<SweepResult | null>(null);
  const [waiverResult, setWaiverResult] = useState<WaiverResult | null>(null);
  const [catchUpResult, setCatchUpResult] = useState<CatchUpResult | null>(null);
  const ownerResultHeading = useRef<HTMLHeadingElement>(null);
  // L3 idea-1160: sent details outlive the banner text; kept until the next Send replaces them.
  const [lastSent, setLastSent] = useState<SentAnswerSummary[] | null>(null);
  const wide = useWideRail() && !inWorkspace && !isOneDecide;
  const [quietOpen, setQuietOpen] = useState<Record<string, boolean>>({});
  const [sourceOpen, setSourceOpen] = useState<Record<string, boolean>>({});
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const [flashCardId, setFlashCardId] = useState<string | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sendingRef = useRef(false);
  /** Asks this surface claimed for its pending or running send. */
  const heldRef = useRef<string[]>([]);
  /** This bar's lock token: tells its own locks from ones another surface took (the second lock, owner-scoped unlocks). */
  const lockOwner = useRef<object>({}).current;
  /** The batch in this surface's undo window, if any (sent at once if the surface unmounts). */
  const pendingSendRef = useRef<{ batch: AnswerPayloadItem[]; note: string } | null>(null);
  const mountedRef = useRef(true);
  const parkedRef = useRef(parked);
  parkedRef.current = parked;
  const surfaceGone = () => !mountedRef.current || parkedRef.current || (!cardsOnly && getStationCoversDecide());
  const executeRef = useRef<(toSend: AnswerPayloadItem[], note?: string) => Promise<unknown>>(async () => {});
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastRevealedHashRef = useRef("");
  const lastNeedLookRef = useRef<string | null>(null);
  /** M2: the Send bar, and where focus goes once it re-renders (Undo on Send; back to the bar when the window ends). */
  const barRef = useRef<HTMLElement | null>(null);
  const focusAfterRef = useRef<BarFocusTarget | null>(null);
  useEffect(() => {
    const want = focusAfterRef.current;
    if (!want) return;
    focusAfterRef.current = null;
    focusInBar(barRef.current, want);
  });

  const teamKey = views.map((v) => v.team.id).join("|");

  useEffect(() => {
    if (!sweepResult && !catchUpResult && !waiverResult) return;
    const heading = ownerResultHeading.current;
    if (!heading) return;
    heading.focus({ preventScroll: true });
    (heading.closest(".boring-decision-card") ?? heading).scrollIntoView({ block: "start" });
  }, [sweepResult, catchUpResult, waiverResult]);

  // Load decisions on mount and publish the active Decision Desk view for App's URL sync (?view=decisions).
  useEffect(() => {
    void refreshDecisions();
    if (embedded) return;
    setBoringDecisionView(true);
    return () => setBoringDecisionView(false);
  }, [embedded]);

  // Load per-Squad logs into the shared store for the live status strip and closed-mirror checks
  // (deduped with useCockpitAttention; refetches when logRev bumps after sending or changing waivers).
  const teamIds = useMemo(() => (teamKey ? teamKey.split("|") : []), [teamKey]);
  const logsByTeam = useTeamLogs(teamIds, {
    enabled: teamIds.length > 0,
    refreshKey: logRev,
    demoFallback: DEMO ? demoLog : undefined,
  });

  // Clean up timers on unmount. A send still in its undo window goes out now, once: the owner pressed Send, and the Undo
  // bar that could stop it is gone. It keeps this surface's lock, so no other surface can send it again; anything it
  // could not send stays a draft and is listed in the shared notices. A running send unlocks when it ends.
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (timerRef.current) clearTimeout(timerRef.current);
      if (tickRef.current) clearInterval(tickRef.current);
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
      if (flashSquadTimerRef.current) clearTimeout(flashSquadTimerRef.current);
      const queued = pendingSendRef.current;
      if (timerRef.current && queued && !sendingRef.current) {
        timerRef.current = null;
        tickRef.current = null;
        void executeRef.current(queued.batch, queued.note);
      } else {
        pendingSendRef.current = null;
        if (!sendingRef.current && heldRef.current.length) { unlockDecisionAsks(heldRef.current, lockOwner); heldRef.current = []; }
      }
    };
  }, []);

  const [chatSnapshots, setChatSnapshots] = useState<Record<string, ChatDecisionState[]>>({});
  const [chatStatuses, setChatStatuses] = useState<Record<string, { loaded: boolean; error: string | null }>>({});
  const noteChatOffers = useCallback((id: string, offers: ChatDecisionState[]) => {
    setChatSnapshots((prev) => {
      if (offers.length) return { ...prev, [id]: offers };
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, []);
  const noteChatStatus = useCallback((id: string, status: { loaded: boolean; error: string | null }) => {
    setChatStatuses((prev) => {
      const cur = prev[id];
      if (cur && cur.loaded === status.loaded && cur.error === status.error) return prev;
      return { ...prev, [id]: status };
    });
  }, []);
  const decideTarget = useDecideTarget();
  const rememberedChatAsks = useRememberedChatAsks();
  const serverChatAsks = useOpenChatAsks();
  const chatAsksAuthoritative = useChatAsksAuthoritative();
  const chatAsksOk = useChatAsksOk();
  const chatAsksUnreadable = useChatAsksUnreadable();
  const decideHeadingRef = useRef<HTMLHeadingElement>(null);
  const heldSectionRef = useRef<HTMLElement>(null);
  const heldHeadingRef = useRef<HTMLHeadingElement>(null);
  const pendingResumeRef = useRef<{ id: string; nextIds: string[]; prevIds: string[] } | null>(null);
  const moreOpenRef = useRef(false);
  useEffect(() => {
    if (!isOneDecide) return;
    if (consumeDecideHeadingFocus()) ((inMockFrame ? mockFrame?.headingRef.current : null) ?? decideHeadingRef.current)?.focus({ preventScroll: true });
  }, [isOneDecide, decideTarget.focusHeadingSeq, inMockFrame, mockFrame]);
  useEffect(() => {
    if (!isOneDecide || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    const onLiftError = (event: Event) => {
      if (event.target instanceof Node && heldSectionRef.current?.contains(event.target)) {
        pendingResumeRef.current = null;
      }
    };
    document.addEventListener("vs:hold-lift-error", onLiftError);
    return () => document.removeEventListener("vs:hold-lift-error", onLiftError);
  }, [isOneDecide]);
  // Track message sourceRefs belonging to logged needs-you entries so a closed logged mirror never reappears as a
  // second answerable chat card when the chat transcript still contains the original fence.
  const closedMirrorRefsByProject = useClosedMirrorRefs(store.loaded && !store.error, store.items, logsByTeam);
  const chatCollection = useMemo(() => {
    // First collect every (scope, baseId) across live and remembered asks so legacy unscoped dismissals never hide
    // two projects' asks when the saved id cannot tell them apart.
    const scopeEntries: { baseId: string; scope: string }[] = [];
    const rawOffersByProject = new Map<string, { id: string; sourceRef?: string; summary?: string }[]>();
    const noteRawOffer = (proj: string, id: string, sourceRef: string | undefined, summary: string | undefined) => {
      const canonicalId = scopedChatAskId(id, proj);
      scopeEntries.push({ baseId: parseScopedChatAskId(canonicalId).baseId, scope: proj });
      const list = rawOffersByProject.get(proj) ?? [];
      list.push({ id: canonicalId, sourceRef, summary });
      rawOffersByProject.set(proj, list);
    };
    if (chatAsksAuthoritative) {
      for (const entry of serverChatAsks) {
        noteRawOffer(entry.projectId.toLowerCase(), entry.offer.id, entry.offer.sourceRef, entry.offer.summary);
      }
    } else {
      for (const v of views) {
        const proj = v.team.id.toLowerCase();
        for (const member of chatAskMembersForView(v)) {
          for (const offer of chatSnapshots[member.agent.id] ?? []) {
            noteRawOffer(proj, offer.id, offer.sourceRef, offer.summary);
          }
        }
      }
    }
    for (const saved of rememberedChatAsks.values()) {
      const proj = saved.projectId.toLowerCase();
      if (!proj) continue;
      noteRawOffer(proj, saved.offer.id, saved.offer.sourceRef, saved.offer.summary);
    }
    const ambiguousBaseIds = ambiguousChatAskBases(scopeEntries);
    const refAmbiguityByProject = new Map<string, ReturnType<typeof offerSourceRefAmbiguity>>();
    for (const [proj, list] of rawOffersByProject) {
      refAmbiguityByProject.set(proj, offerSourceRefAmbiguity(list));
    }

    const offersByProject = new Map<string, ChatDecisionState[]>();
    const metaById = new Map<string, { projectId: string; projectName: string; laneLabel?: string; agentId: string; agentTitle: string }>();
    const indexByProject = new Map<string, Map<string, number>>();
    const addOffer = (
      projectId: string,
      projectName: string,
      agentId: string,
      agentTitle: string,
      rawOffer: ChatDecisionState,
      laneLabel?: string,
      fromRemembered = false,
    ) => {
      const proj = projectId.toLowerCase();
      const canonicalId = scopedChatAskId(rawOffer.id, proj);
      const baseId = parseScopedChatAskId(canonicalId).baseId;
      const ambig = refAmbiguityByProject.get(proj);
      const closedMirror = isClosedMirrorRef(
        closedMirrorRefsByProject,
        proj,
        rawOffer.sourceRef,
        rawOffer.sourceRef ? {
          summary: rawOffer.summary,
          ambiguous: Boolean(ambig?.shared.has(rawOffer.sourceRef)),
          duplicateSummary: Boolean(ambig?.duplicateSummary.has(rawOffer.sourceRef)),
        } : undefined,
      );
      const answered = rawOffer.answered || closedMirror || isDecisionDismissed(canonicalId, [], {
        allowLegacyBase: !ambiguousBaseIds.has(baseId),
        sourceRef: rawOffer.sourceRef,
      });
      const offer: ChatDecisionState = canonicalId === rawOffer.id && answered === rawOffer.answered
        ? rawOffer
        : { ...rawOffer, id: canonicalId, answered };
      const list = offersByProject.get(proj) ?? [];
      const projIndex = indexByProject.get(proj) ?? new Map<string, number>();
      const existingIdx = projIndex.get(canonicalId);
      if (existingIdx != null) {
        const existing = list[existingIdx];
        // An unanswered newer ask with the same wording must win over an older answered occurrence,
        // but a remembered jump ask must not resurrect the same answered occurrence.
        if (existing.answered && !offer.answered) {
          const sameOccurrence = fromRemembered && (!offer.sourceRef || !existing.sourceRef || existing.sourceRef === offer.sourceRef);
          if (!sameOccurrence) {
            list[existingIdx] = offer;
            metaById.set(canonicalId, { projectId, projectName, laneLabel, agentId, agentTitle });
          }
        }
        return;
      }
      projIndex.set(canonicalId, list.length);
      indexByProject.set(proj, projIndex);
      list.push(offer);
      offersByProject.set(proj, list);
      if (!metaById.has(canonicalId)) {
        metaById.set(canonicalId, { projectId, projectName, laneLabel, agentId, agentTitle });
      }
    };

    if (chatAsksAuthoritative) {
      for (const entry of serverChatAsks) {
        const view = views.find((v) => v.team.id.toLowerCase() === entry.projectId.toLowerCase());
        const proj = view?.team.id ?? entry.projectId;
        const projName = view?.team.name || entry.projectName || proj;
        addOffer(proj, projName, entry.agentId, entry.agentTitle, entry.offer, entry.laneLabel);
      }
    } else {
      for (const v of views) {
        const proj = v.team.id;
        const projName = v.team.name || proj;
        for (const member of chatAskMembersForView(v)) {
          const offers = chatSnapshots[member.agent.id] ?? [];
          const labels = (member.agent.labels ?? {}) as Record<string, string>;
          const laneLabel = labels.lane && labels.lane !== "hub" && labels.lane !== "riffbot" ? labels.lane : undefined;
          const agentTitle = cleanTitle(member.agent.title) || (member.kind === "lead" && !laneLabel ? "Overlord" : member.kind === "brainstorm" ? "Buddy" : "Worker");
          for (const offer of offers) {
            addOffer(proj, projName, member.agent.id, agentTitle, offer, laneLabel);
          }
        }
      }
    }

    // Include unlogged chat asks remembered from jumps (older timeline entries, loading/errored chats, or other projects)
    // until answered, dismissed, observed as answered, or closed as a logged mirror.
    for (const saved of rememberedChatAsks.values()) {
      const view = saved.projectId ? views.find((v) => v.team.id.toLowerCase() === saved.projectId.toLowerCase()) : undefined;
      const proj = view?.team.id ?? saved.projectId;
      const projName = view?.team.name || saved.projectName || "Chat";
      addOffer(
        proj,
        projName,
        saved.agentId,
        saved.agentTitle || "Chat",
        { ...saved.offer, answered: false },
        saved.laneLabel,
        true,
      );
    }

    return { offersByProject, metaById, ambiguousBaseIds, refAmbiguityByProject };
  }, [views, chatSnapshots, serverChatAsks, chatAsksAuthoritative, rememberedChatAsks, closedMirrorRefsByProject, dismissedRev]);
  useEffect(() => {
    if (!isOneDecide) return;
    setAmbiguousChatAskBases(chatCollection.ambiguousBaseIds);
  }, [isOneDecide, chatCollection.ambiguousBaseIds]);
  const chatOffersByProject = chatCollection.offersByProject;
  const proposalTeamIds = useMemo(() => views.map((v) => v.team.id), [views]);
  const proposalStatus = useProposalStatus(proposalTeamIds);
  const proposalUnreadyKey = useProposalUnreadyKey(proposalTeamIds);
  const proposalIncomplete = useProposalIncomplete(proposalTeamIds);
  const targetProposalTeamIds = useMemo(() => {
    const askId = decideTarget.askId;
    if (!askId?.startsWith("proposal:")) return [];
    const proj = askId.split(":")[1]?.toLowerCase() ?? "";
    return proj && views.some((v) => v.team.id.toLowerCase() === proj) ? [proj] : [];
  }, [decideTarget.askId, views]);
  const targetProposalStatus = useProposalStatus(targetProposalTeamIds);
  const targetProposalLoading = targetProposalTeamIds.length > 0 && targetProposalStatus === "loading";
  const proposalUnavailable = proposalStatus === "error" || proposalStatus === "incomplete";
  const proposalLoading = proposalTeamIds.length > 0 && proposalStatus === "loading";
  const countIncomplete = proposalUnavailable || proposalLoading;
  const proposalIncompleteNote = proposalStatus === "incomplete"
    ? formatIncompleteProposalsNote(
      resolveSkippedLaneLabels(proposalIncomplete?.skippedLanes ?? [], views),
      proposalIncomplete?.lastCompleteAt ?? null,
      now,
      { knownCount: waitingProposals },
    )
    : null;
  const proposalIncompleteTeams = useMemo(
    () => buildIncompleteProjectSet(proposalStatus, proposalTeamIds, proposalUnreadyKey),
    [proposalStatus, proposalTeamIds, proposalUnreadyKey],
  );
  const decideCounts = useMemo(
    () => computeDecideCounts({
      decisions: store.items,
      views,
      folders,
      chatOffersByProject,
      proposalCounts,
      decisionsKnown: store.loaded && !store.error && !projectsError && (!chatAsksAuthoritative || chatAsksOk),
      unreadableCount: chatAsksAuthoritative ? chatAsksUnreadable : 0,
    }),
    [store.items, store.loaded, store.error, projectsError, chatAsksAuthoritative, chatAsksOk, chatAsksUnreadable, views, folders, chatOffersByProject, proposalCounts],
  );
  const decidePartial = decideCounts.unreadableCount > 0 || countIncomplete;
  const asleepViewIds = useMemo(
    () => new Set(views.filter((v) => isViewAsleep(v, folders)).map((v) => v.team.id.toLowerCase())),
    [views, folders],
  );
  const asleepProposalCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const [rawKey, rawCount] of Object.entries(proposalCounts)) {
      const key = rawKey.toLowerCase();
      if (!asleepViewIds.has(key) || !Number.isFinite(rawCount) || rawCount < 1) continue;
      counts.set(key, (counts.get(key) ?? 0) + Math.floor(rawCount));
    }
    return counts;
  }, [asleepViewIds, proposalCounts]);
  // Full per-project count for asleep pills, including asks already revealed by a jump.
  const asleepCountByProject = useMemo(() => {
    const counts = new Map(asleepProposalCounts);
    for (const item of decideCounts.asleepDecisions) {
      const key = item.squad.toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (const [key, offers] of decideCounts.unloggedChatOffersByProject) {
      if (!asleepViewIds.has(key)) continue;
      counts.set(key, (counts.get(key) ?? 0) + offers.length);
    }
    return counts;
  }, [asleepViewIds, asleepProposalCounts, decideCounts.asleepDecisions, decideCounts.unloggedChatOffersByProject]);
  const asleepAskCount = (squadId: string) => asleepCountByProject.get(squadId.toLowerCase()) ?? 0;
  const pills = useMemo(() => {
    if (!isOneDecide) return scopePills;
    const attentionSquads = new Set<string>();
    for (const r of waitingInChat) attentionSquads.add(r.teamId.toLowerCase());
    for (const r of stoppedAgents) attentionSquads.add(r.teamId.toLowerCase());
    for (const h of dedupedHeldWork) if (h.projectId) attentionSquads.add(h.projectId.toLowerCase());
    for (const [key, count] of asleepCountByProject) if (count > 0) attentionSquads.add(key);
    if (attentionSquads.size === 0) return scopePills;
    const seen = new Set(scopePills.all.map((p) => p.squadId.toLowerCase()));
    const extraOnHold: DecisionFilterPill[] = [];
    for (const v of views) {
      const key = v.team.id.toLowerCase();
      if (seen.has(key) || !attentionSquads.has(key) || !isViewAsleep(v, folders)) continue;
      seen.add(key);
      extraOnHold.push({
        squadId: v.team.id,
        squadName: v.team.name,
        openCount: 0,
        asleep: true,
        active: isSquadVisible(key, true, overrides),
        overridden: Object.prototype.hasOwnProperty.call(overrides, key),
      });
    }
    if (extraOnHold.length === 0) return scopePills;
    const order = new Map(views.map((v, i) => [v.team.id.toLowerCase(), i]));
    const onHold = [...scopePills.onHold, ...extraOnHold].sort(
      (a, b) => (order.get(a.squadId.toLowerCase()) ?? Number.MAX_SAFE_INTEGER) - (order.get(b.squadId.toLowerCase()) ?? Number.MAX_SAFE_INTEGER),
    );
    return { awake: scopePills.awake, onHold, all: [...scopePills.awake, ...onHold] };
  }, [isOneDecide, scopePills, waitingInChat, stoppedAgents, dedupedHeldWork, asleepCountByProject, views, folders, overrides]);
  const visibleIds = useMemo(() => visibleSquadIds(pills.all), [pills.all]);
  // Logged decisions always win over unanswered chat mirrors on One Decide so answers go through server claim/closed checks.
  const visibleItems = useMemo(() => {
    if (!isOneDecide) return scopeVisibleItems;
    const canonicalIds = new Set([...decideCounts.awakeDecisions, ...decideCounts.asleepDecisions].map((i) => i.id));
    return scopeVisibleItems.filter((i) => canonicalIds.has(i.id));
  }, [isOneDecide, scopeVisibleItems, decideCounts.awakeDecisions, decideCounts.asleepDecisions]);
  // The rendered chat asks come straight from the same collection computeDecideCounts counted.
  const chatAsks = useMemo(() => {
    if (!isOneDecide) return [];
    const out: { projectId: string; projectName: string; laneLabel?: string; agentId: string; agentTitle: string; offer: ChatDecisionState }[] = [];
    for (const [proj, offers] of decideCounts.unloggedChatOffersByProject) {
      for (const offer of offers) {
        const meta = chatCollection.metaById.get(offer.id);
        out.push({
          projectId: meta?.projectId ?? proj,
          projectName: meta?.projectName ?? proj,
          laneLabel: meta?.laneLabel,
          agentId: meta?.agentId ?? "",
          agentTitle: meta?.agentTitle ?? "Chat",
          offer,
        });
      }
    }
    return out;
  }, [isOneDecide, decideCounts.unloggedChatOffersByProject, chatCollection.metaById]);
  const observedChatIds = useMemo(
    () => views.flatMap((v) => chatAskMembersForView(v).map((m) => m.agent.id)),
    [views],
  );
  const useBrowserChatFallback = store.loaded && !store.error && !chatAsksAuthoritative;
  const allChatsLoaded = useBrowserChatFallback ? observedChatIds.every((id) => chatStatuses[id]?.loaded) : store.loaded && !store.error;
  const anyChatError = useBrowserChatFallback ? observedChatIds.some((id) => Boolean(chatStatuses[id]?.error)) : chatAsksAuthoritative ? !chatAsksOk : false;
  // Forget remembered chat asks and prepared sends once answered, dismissed, or closed as a logged mirror.
  useEffect(() => {
    if (!isOneDecide) return;
    if (rememberedChatAsks.size > 0) {
      for (const saved of rememberedChatAsks.values()) {
        const proj = saved.projectId.toLowerCase();
        const canonicalId = scopedChatAskId(saved.offer.id, proj);
        const baseId = parseScopedChatAskId(canonicalId).baseId;
        const observed = chatOffersByProject.get(proj)?.find((o) =>
          o.id === canonicalId && (!saved.offer.sourceRef || !o.sourceRef || o.sourceRef === saved.offer.sourceRef),
        );
        const ambig = chatCollection.refAmbiguityByProject.get(proj);
        const closedMirror = isClosedMirrorRef(
          closedMirrorRefsByProject,
          proj,
          saved.offer.sourceRef,
          saved.offer.sourceRef ? {
            summary: saved.offer.summary,
            ambiguous: Boolean(ambig?.shared.has(saved.offer.sourceRef)),
            duplicateSummary: Boolean(ambig?.duplicateSummary.has(saved.offer.sourceRef)),
          } : undefined,
        );
        const dismissed = isDecisionDismissed(canonicalId, [], {
          allowLegacyBase: !chatCollection.ambiguousBaseIds.has(baseId),
          sourceRef: saved.offer.sourceRef,
        });
        if (observed?.answered || closedMirror || dismissed) {
          forgetRememberedChatAsk(canonicalId, saved.offer.sourceRef);
          forgetAskSend(chatAskDismissKey(canonicalId, saved.offer.sourceRef));
          forgetAskSend(canonicalId);
        }
      }
    }
    const sendIds = getAskSendIds();
    if (sendIds.length > 0) {
      const answeredKeys = new Set<string>();
      const openKeys = new Set<string>();
      for (const offers of chatOffersByProject.values()) {
        for (const o of offers) {
          const k = chatAskDismissKey(o.id, o.sourceRef);
          if (o.answered) answeredKeys.add(k);
          else {
            openKeys.add(k);
            openKeys.add(o.id);
          }
        }
      }
      for (const key of sendIds) {
        if (answeredKeys.has(key)) {
          forgetAskSend(key);
          continue;
        }
        const atIdx = key.indexOf("@message:");
        const baseAskId = atIdx > 0 ? key.slice(0, atIdx) : key;
        const sourceRef = atIdx > 0 ? key.slice(atIdx + 1) : undefined;
        const parsed = parseScopedChatAskId(baseAskId);
        if (isDecisionDismissed(baseAskId, [], {
          allowLegacyBase: !chatCollection.ambiguousBaseIds.has(parsed.baseId),
          sourceRef,
        })) {
          forgetAskSend(key);
          continue;
        }
        const ambig = parsed.scope ? chatCollection.refAmbiguityByProject.get(parsed.scope) : undefined;
        const matchedOffer = parsed.scope && sourceRef
          ? chatOffersByProject.get(parsed.scope)?.find((o) => o.id === baseAskId && o.sourceRef === sourceRef)
          : undefined;
        if (parsed.scope && isClosedMirrorRef(
          closedMirrorRefsByProject,
          parsed.scope,
          sourceRef,
          sourceRef ? {
            summary: matchedOffer?.summary,
            ambiguous: Boolean(ambig?.shared.has(sourceRef)),
            duplicateSummary: Boolean(ambig?.duplicateSummary.has(sourceRef)),
          } : undefined,
        )) {
          forgetAskSend(key);
          continue;
        }
        const snap = getAskSendState(key);
        if (snap && snap.status !== "sending" && !openKeys.has(key)) {
          // Only drop non-sending prepared sends when all relevant feeds loaded cleanly and the ask is gone.
          if (store.loaded && !store.error && allChatsLoaded && !anyChatError) {
            forgetAskSend(key);
          }
        }
      }
    }
  }, [isOneDecide, rememberedChatAsks, chatOffersByProject, chatCollection.ambiguousBaseIds, chatCollection.refAmbiguityByProject, closedMirrorRefsByProject, dismissedRev, store.loaded, store.error, allChatsLoaded, anyChatError]);
  // Migrate legacy unscoped chat ask drafts when exactly one open ask shares that legacy base id.
  useEffect(() => {
    if (!isOneDecide || chatAsks.length === 0) return;
    migrateLegacyChatAskDrafts(chatAsks.map((c) => ({
      id: c.offer.id,
      legacyId: parseScopedChatAskId(c.offer.id).baseId,
    })));
  }, [isOneDecide, chatAsks]);
  const [revealSquad, setRevealSquad] = useState<string | null>(null);
  const [flashSquadId, setFlashSquadId] = useState<string | null>(null);
  const flashSquadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [stoppedOpen, setStoppedOpen] = useState(false);
  const [waitingAllOpen, setWaitingAllOpen] = useState(false);
  const [heldAllOpen, setHeldAllOpen] = useState(false);
  const [blockedAllOpen, setBlockedAllOpen] = useState(false);
  const WAITING_IN_CHAT_VISIBLE = 5;
  const HELD_WORK_VISIBLE = 5;
  const BLOCKED_WORK_VISIBLE = 5;
  const visibleHeldWork = useMemo(
    () => dedupedHeldWork.filter((h) => !h.projectId || visibleIds.has(h.projectId.toLowerCase())),
    [dedupedHeldWork, visibleIds],
  );
  useEffect(() => {
    const pending = pendingResumeRef.current;
    if (!pending || typeof document === "undefined") return;
    if (visibleHeldWork.some((h) => h.id === pending.id)) return;
    pendingResumeRef.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement) return;
    const scope = heldSectionRef.current;
    const focusRow = (id: string) => {
      const row = scope?.querySelector<HTMLElement>(`[data-testid="decide-held-${CSS.escape(id)}"]`);
      if (!row) return false;
      const btn = row.querySelector<HTMLButtonElement>('[data-testid="shell-v2-hold-card"]');
      (btn ?? row).focus();
      return true;
    };
    for (const id of pending.nextIds) if (focusRow(id)) return;
    for (const id of pending.prevIds) if (focusRow(id)) return;
    if (heldHeadingRef.current) { heldHeadingRef.current.focus(); return; }
    ((inMockFrame ? mockFrame?.headingRef.current : null) ?? decideHeadingRef.current)?.focus();
  }, [visibleHeldWork, heldWorkUnknown, inMockFrame, mockFrame]);
  const visibleWaitingInChat = useMemo(
    () => waitingInChat.filter((r) => visibleIds.has(r.teamId.toLowerCase())),
    [waitingInChat, visibleIds],
  );
  const visibleStoppedAgents = useMemo(
    () => stoppedAgents.filter((r) => visibleIds.has(r.teamId.toLowerCase())
      && (!useMockLayout || isRecentStop(r.since, now) || decideTarget.askId === `attention:${r.item.id}`)),
    [stoppedAgents, visibleIds, useMockLayout, now, decideTarget.askId],
  );
  const visibleChatAsks = useMemo(
    () => chatAsks.filter((c) => !c.projectId || visibleIds.has(c.projectId.toLowerCase()) || c.offer.id === decideTarget.askId),
    [chatAsks, visibleIds, decideTarget.askId],
  );
  const [targetedAskId, setTargetedAskId] = useState<string | null>(null);
  const [askGoneNotice, setAskGoneNotice] = useState(false);
  const [askUnknownNotice, setAskUnknownNotice] = useState<string | null>(null);
  const [proposalReloadSeq, setProposalReloadSeq] = useState(0);
  const handledTargetSeq = useRef(0);
  const targetSettleRef = useRef<{ seq: number; stop: () => void } | null>(null);
  useEffect(() => () => {
    targetSettleRef.current?.stop();
    targetSettleRef.current = null;
  }, []);
  useEffect(() => {
    if (!isOneDecide) return;
    if (!decideTarget.askId) {
      targetSettleRef.current?.stop();
      targetSettleRef.current = null;
      setTargetedAskId(null);
      setAskGoneNotice(false);
      setAskUnknownNotice(null);
      return;
    }
    const askId = decideTarget.askId;
    const chatAskRef = decideTarget.chatAsk;
    const targetProj = chatAskRef?.projectId?.toLowerCase();
    const targetAmbig = targetProj ? chatCollection.refAmbiguityByProject.get(targetProj) : undefined;
    const targetRef = chatAskRef?.offer.sourceRef;
    const matchedItem = store.items.find((i) =>
      i.id === askId ||
      i.sourceIds?.includes(askId) ||
      Boolean(chatAskRef && matchesChatDecision(
        i,
        { id: askId, sourceRef: targetRef, summary: chatAskRef.offer.summary },
        targetRef && targetAmbig ? {
          ambiguousSourceRef: targetAmbig.shared.has(targetRef),
          duplicateSummary: targetAmbig.duplicateSummary.has(targetRef),
        } : undefined,
      )),
    );
    const resolvedId = matchedItem ? matchedItem.id : askId;
    const el = typeof document !== "undefined"
      ? (document.querySelector<HTMLElement>(`[data-ask-id="${CSS.escape(askId)}"]`)
        ?? document.querySelector<HTMLElement>(`[data-ask-id="${CSS.escape(resolvedId)}"]`))
      : null;
    if (el) {
      const deferredFold = el.closest('[data-testid="boring-decision-deferred"]');
      if (deferredFold && !deferredFold.hasAttribute("open")) {
        setDeferredOpen(true);
        return;
      }
      const stoppedFold = el.closest('[data-testid="decide-stopped-agents"]');
      if (stoppedFold && !stoppedFold.hasAttribute("open")) {
        if (useMockLayout) setMockStoppedOpen(true);
        else setStoppedOpen(true);
        return;
      }
      if (handledTargetSeq.current !== decideTarget.seq) {
        handledTargetSeq.current = decideTarget.seq;
        targetSettleRef.current?.stop();
        const desk = el.closest<HTMLElement>(".boring-decision-desk") ?? el.parentElement;
        const align = () => {
          if (!el.isConnected) return;
          const rect = el.getBoundingClientRect();
          let scroller = el.parentElement;
          while (scroller && scroller !== document.documentElement) {
            const cs = getComputedStyle(scroller);
            if (/(auto|scroll)/.test(cs.overflowY) && scroller.scrollHeight > scroller.clientHeight + 2) break;
            scroller = scroller.parentElement;
          }
          const sRect = scroller && scroller !== document.documentElement
            ? scroller.getBoundingClientRect()
            : { top: 0, bottom: window.innerHeight, height: window.innerHeight };
          const fits = rect.height <= sRect.height;
          if (rect.top < sRect.top || rect.bottom > sRect.bottom) {
            el.scrollIntoView?.({ block: fits ? "center" : "start", behavior: "auto" });
          }
          if (document.activeElement !== el && (!document.activeElement || document.activeElement === document.body)) {
            el.focus?.({ preventScroll: true });
          }
        };
        el.scrollIntoView?.({ block: "center", behavior: "auto" });
        el.focus?.({ preventScroll: true });
        let stopped = false;
        let rafId = 0;
        const scheduleAlign = () => {
          if (stopped) return;
          if (rafId) cancelAnimationFrame(rafId);
          rafId = requestAnimationFrame(() => { rafId = 0; align(); });
        };
        const ro = typeof ResizeObserver === "function" && desk ? new ResizeObserver(scheduleAlign) : null;
        if (ro && desk) ro.observe(desk);
        const timer = window.setTimeout(() => stop(), 1500);
        const onUser = () => stop();
        const events = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
        for (const ev of events) window.addEventListener(ev, onUser, { passive: true, capture: true });
        const stop = () => {
          if (stopped) return;
          stopped = true;
          if (rafId) cancelAnimationFrame(rafId);
          window.clearTimeout(timer);
          ro?.disconnect();
          for (const ev of events) window.removeEventListener(ev, onUser, { capture: true });
          if (targetSettleRef.current?.seq === decideTarget.seq) targetSettleRef.current = null;
        };
        targetSettleRef.current = { seq: decideTarget.seq, stop };
      }
      setTargetedAskId(el.dataset.askId ?? resolvedId);
      setAskGoneNotice(false);
      setAskUnknownNotice(null);
      return;
    }
    // Auto-reveal a targeted ask whose project is currently hidden by filter/asleep scope, or sitting in Deferred.
    if (matchedItem) {
      const proj = matchedItem.squad.toLowerCase();
      if (!visibleIds.has(proj)) {
        const pill = pills.all.find((p) => p.squadId.toLowerCase() === proj);
        updateOverrides({ ...overrides, [proj]: true });
        return;
      }
      if (!deferredOpen) setDeferredOpen(true);
      return;
    }
    const inChats = chatAsks.some((c) => c.offer.id === askId);
    if (inChats) return;
    if (askId.startsWith("attention:")) {
      const matchedRow = waitingInChat.find((r) => `attention:${r.item.id}` === askId);
      if (matchedRow) {
        const proj = matchedRow.teamId.toLowerCase();
        if (!visibleIds.has(proj)) {
          updateOverrides({ ...overrides, [proj]: true });
        } else {
          const idx = visibleWaitingInChat.findIndex((r) => `attention:${r.item.id}` === askId);
          if (idx >= WAITING_IN_CHAT_VISIBLE && !waitingAllOpen) setWaitingAllOpen(true);
        }
        return;
      }
      const matchedStopped = stoppedAgents.find((r) => `attention:${r.item.id}` === askId);
      if (matchedStopped) {
        const proj = matchedStopped.teamId.toLowerCase();
        if (!visibleIds.has(proj)) {
          updateOverrides({ ...overrides, [proj]: true });
          return;
        }
        if (!stoppedOpen) setStoppedOpen(true);
        return;
      }
    }
    if (askId.startsWith("proposal:")) {
      const parts = askId.split(":");
      const proj = parts[1]?.toLowerCase();
      const laneId = parts[2] ?? "";
      if (proj && !visibleIds.has(proj)) {
        updateOverrides({ ...overrides, [proj]: true });
        return;
      }
      // L4: portfolio status can be "incomplete" while the target Squad hasn't answered yet; keep waiting as loading instead of marking gone.
      if (proposalStatus === "loading" || targetProposalLoading) return;
      if (proposalStatus === "error" || (proposalStatus === "incomplete" && isProposalLaneSkipped(askId, proposalIncomplete))) {
        const matchedView = views.find((v) => v.team.id.toLowerCase() === proj);
        const laneTitle = matchedView?.team.lanes?.find((l) => l.id === laneId || l.id.toLowerCase() === laneId.toLowerCase())?.name ?? laneId;
        setTargetedAskId(askId);
        setAskGoneNotice(false);
        setAskUnknownNotice(
          proposalStatus === "error"
            ? "Couldn't check this proposal because proposals couldn't refresh right now."
            : `Couldn't check this proposal because ${laneTitle || "its lane"} couldn't be read.`,
        );
        return;
      }
      setAskUnknownNotice(null);
    }
    if (askId.startsWith("held:")) {
      const matchedHeld = dedupedHeldWork.find((h) => h.id === askId);
      if (matchedHeld) {
        const proj = matchedHeld.projectId?.toLowerCase();
        if (proj && !visibleIds.has(proj)) {
          updateOverrides({ ...overrides, [proj]: true });
        } else {
          const idx = visibleHeldWork.findIndex((h) => h.id === askId);
          if (idx >= HELD_WORK_VISIBLE && !heldAllOpen) setHeldAllOpen(true);
        }
        return;
      }
      if (heldWorkUnknown) return;
    }
    const blockedIdx = blockedWork.findIndex((b) => b.id === askId);
    if (blockedIdx >= 0) {
      if (blockedIdx >= BLOCKED_WORK_VISIBLE && !blockedAllOpen) setBlockedAllOpen(true);
      return;
    }
    if (askId.startsWith("blocked:") && blockedWorkUnknown) return;
    if (!store.loaded || store.error || !allChatsLoaded || anyChatError) return;
    setTargetedAskId(null);
    setAskUnknownNotice(null);
    setAskGoneNotice(true);
  }, [isOneDecide, decideTarget.askId, decideTarget.seq, decideTarget.chatAsk, store.loaded, store.error, store.items, chatAsks, waitingInChat, visibleWaitingInChat, waitingAllOpen, stoppedAgents, stoppedOpen, proposalStatus, targetProposalLoading, proposalIncomplete, views, dedupedHeldWork, visibleHeldWork, heldAllOpen, heldWorkUnknown, blockedWork, blockedAllOpen, blockedWorkUnknown, visibleIds, pills.all, overrides, updateOverrides, deferredOpen, allChatsLoaded, anyChatError]);

  const presetState = useMemo(() => decisionFilterPresetState(pills.all), [pills.all]);
  const hiddenProposals = Math.max(0, totalProposals - waitingProposals);
  // The one empty-state rule (decisionEmptyState); the queue summary and the empty block below both read it.
  const emptyState = decisionEmptyState({ loaded: store.loaded, error: Boolean(store.error), visible: visibleItems.length + visibleChatAsks.length + (hasQueueAttention ? 1 : 0),
    hidden: Math.max(0, store.items.length - visibleItems.length), lastKnown: store.everOk ? store.items.length : null });
  const summaryText = (() => {
    if (emptyState.kind === "unknown") return `Status unknown${emptyState.lastKnown === null ? "" : ` · last known: ${emptyState.lastKnown}`}`;
    if (emptyState.kind === "checking") return CHECKING_COPY;
    if (hasQueueAttention && visibleItems.length === 0 && totalProposals === 0) return "";
    const base = emptyState.kind === "hidden" ? "0 open in selected projects" : decisionSummary(visibleItems);
    if (totalProposals === 0 && proposalStatus === "loading" && visibleItems.length === 0) return "Checking for proposals…";
    if (proposalStatus === "error" && visibleItems.length === 0 && !hasQueueAttention) return `No open decisions · Couldn't check proposals`;
    if (proposalStatus === "error" && totalProposals === 0) return `${base} · Couldn't check proposals`;
    if (proposalStatus === "incomplete" && visibleItems.length === 0 && !hasQueueAttention) return `No open decisions · ${proposalIncompleteNote}`;
    if (proposalStatus === "incomplete" && totalProposals === 0) return `${base} · ${proposalIncompleteNote}`;
    const heldTail = heldWorkUnknown
      ? visibleHeldWork.length > 0 ? `On hold unknown · last known ${visibleHeldWork.length}` : "On hold unknown"
      : visibleHeldWork.length > 0 ? `${visibleHeldWork.length} on hold` : "";
    const blockedTail = blockedWorkUnknown
      ? blockedWork.length > 0 ? `Blocked work unknown · last known ${blockedWork.length}` : "Blocked work unknown"
      : blockedWork.length > 0 ? `${blockedWork.length} blocked` : "";
    if (totalProposals === 0) {
      if (!blockedTail && !heldTail) return base;  // all-clear only when no proposal, held or blocked work is pending anywhere
      const lead = visibleItems.length > 0 ? base : hasQueueAttention ? "" : "No open decisions";
      return [lead, heldTail, blockedTail].filter(Boolean).join(" · ");
    }
    const hiddenTail = hiddenProposals > 0 ? `${hiddenProposals} waiting in projects hidden by the filter` : "";
    const tail = waitingProposals > 0 ? `${waitingProposals} ${waitingProposals === 1 ? "proposal" : "proposals"} waiting` : "";
    const lead = visibleItems.length > 0 ? base : hasQueueAttention ? "" : "No open decisions";
    return [lead, tail, hiddenTail, heldTail, blockedTail].filter(Boolean).join(" · ");
  })();
  const visibleViews = useMemo(() => views.filter((v) => visibleIds.has(v.team.id.toLowerCase())), [views, visibleIds]);

  const statusGroups = useMemo(() => buildStatusStrip(visibleViews, logsByTeam, now, visibleItems), [visibleViews, logsByTeam, now, visibleItems]);
  const offscreenItems = useMemo(() => visibleItems.filter((i) => classifyDecisionRow(i) === "offscreen"), [visibleItems]);
  const feedItems = useMemo(() => visibleItems.filter((i) => classifyDecisionRow(i) !== "offscreen"), [visibleItems]);
  const { prominent, deferred } = useMemo(() => {
    const split = splitCreativeQuestions(feedItems.filter((i) => !i.older));
    return { prominent: split.prominent, deferred: [...split.deferred, ...feedItems.filter((i) => i.older)] };
  }, [feedItems]);
  const squadFeed = useMemo(() => groupFeedBySquad(prominent), [prominent]);
  const deferredFeed = useMemo(() => groupFeedBySquad(deferred), [deferred]);
  const stagedDeferred = deferred.some((item) => Boolean(staged[item.id]));
  // One answerable copy (R9): this surface publishes what it can answer; an ask a higher surface owns becomes a jump row here.
  // When a station panel covers the mounted Decide page, yield ownership so the visible AnswerNoticeDock lists notices (idea-3579).
  const coveredByStation = useStationCoversDecide();
  const surfaceToken = useRegisterAnswerSurface(cardsOnly ? "column" : "queue", !moreOnly && !parked && !coveredByStation,
    useMemo(() => [...feedItems, ...offscreenItems].map((i) => i.id), [feedItems, offscreenItems]));
  const elsewhere = (id: string) => answerElsewhere(owners, surfaceToken, id);
  const ownedItems = useMemo(() => visibleItems.filter((i) => !answerElsewhere(owners, surfaceToken, i.id)), [visibleItems, owners, surfaceToken]);
  const ownedFeed = useMemo(() => feedItems.filter((i) => !answerElsewhere(owners, surfaceToken, i.id)), [feedItems, owners, surfaceToken]);
  // The mock page answers in one tap, so another question stays answerable while one is in its undo window.
  const busy = (id: string) => (Boolean(pending) && !useMockLayout) || sending || locked.has(id);
  useEffect(() => {
    const revealHash = () => {
      const hash = window.location?.hash ?? "";
      if (!hash.startsWith(`#${DECISION_CARD_ID_PREFIX}`)) {
        lastRevealedHashRef.current = "";
        return;
      }
      if (lastRevealedHashRef.current === hash) return;
      if (revealDecisionCard(hash.slice(1), () => setDeferredOpen(true))) lastRevealedHashRef.current = hash;
    };
    revealHash();
    window.addEventListener("hashchange", revealHash);
    return () => window.removeEventListener("hashchange", revealHash);
  }, [feedItems]);
  const stripGroups = useMemo(() => orderStripLikeFeed(statusGroups, squadFeed), [statusGroups, squadFeed]);
  // Only asks answered here and not already in a send (here or elsewhere) go in this bar's batch.
  const batch = useMemo(() => buildAnswerBatch(ownedItems.filter((i) => !locked.has(i.id)), staged), [ownedItems, staged, locked]);
  // A draft another surface shows with controls is staged there, not "hidden by the filter" here.
  const stagedHere = useMemo(() => Object.fromEntries(Object.entries(staged).filter(([id]) => !locked.has(id) && !answerElsewhere(owners, surfaceToken, id))), [staged, locked, owners, surfaceToken]);
  const hiddenStaged = useMemo(() => summarizeHiddenStaged(store.items, visibleIds, stagedHere, pills.all), [store.items, visibleIds, stagedHere, pills.all]);
  const hiddenStagedLabel = useMemo(() => formatHiddenStagedLabel(hiddenStaged), [hiddenStaged]);
  // L3 idea-1161 + idea-3758: only sendable leans on non-buttonOnly cards are batch-staged; bare letters and button-only approvals are skipped.
  const unstagedLeanIds = useMemo(
    () => ownedFeed.filter((i) => isBatchLeanEligible(i) && !staged[i.id] && !i.older && !locked.has(i.id)).map((i) => i.id),
    [ownedFeed, staged, locked],
  );
  // "Go with all N picks": strictly lean questions that need no separate confirmation (never permissions, button-only approvals, or actions).
  const goWithAllLeanIds = useMemo(
    () => ownedFeed.filter((i) =>
      isBatchLeanEligible(i)
      && !i.older
      && !staged[i.id]
      && !locked.has(i.id),
    ).map((i) => i.id),
    [ownedFeed, staged, locked],
  );
  // S2 idea-1164: ordered by visual squadFeed order so repeat clicks cycle top-to-bottom.
  const needLookIds = useMemo(
    () => squadFeed.flatMap((g) => g.items).filter((i) => classifyDecisionRow(i) === "yesno" && Boolean(i.lean) && isUnresolvedBareLean(i) && !staged[i.id] && !elsewhere(i.id)).map((i) => i.id),
    [squadFeed, staged, owners],
  );

  // Option (a) of UX R37 M1: auto-stage each lean once when its card first arrives (the owner can still toggle it off).
  const autoLeaned = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (DECISION_LEANS_OPT_IN) return;
    const fresh = feedItems.filter((i) => isBatchLeanEligible(i) && !autoLeaned.current.has(i.id));
    if (fresh.length === 0) return;
    for (const i of fresh) autoLeaned.current.add(i.id);
    setStaged((cur) => {
      const next = { ...cur };
      for (const i of fresh) if (!next[i.id]) next[i.id] = leanStage(i);
      return next;
    }, { auto: true });
  }, [feedItems]);

  const clearPendingTimers = () => {
    if (timerRef.current) { clearTimeout(timerRef.current); timerRef.current = null; }
    if (tickRef.current) { clearInterval(tickRef.current); tickRef.current = null; }
    pendingSendRef.current = null;
    setPending(null);
  };
  /** Undo: the answers go back to plain drafts that any surface can send. */
  const cancelPending = () => {
    // A stale Undo (the bar had not re-rendered yet when the timer or Send now started the send) must not unlock asks
    // that are going out: that would let another surface send them a second time (code review M2).
    if (!pendingSendRef.current) return;
    focusAfterRef.current = "undone";
    const undone = pendingSendRef.current.batch.map((b) => b.id);
    clearPendingTimers();
    unlockDecisionAsks(heldRef.current, lockOwner);
    heldRef.current = [];
    if (useMockLayout) dropPicks(undone);
  };
  /** One-tap page: an undone pick is gone (nothing waits half-chosen), but words the owner typed stay in the box. */
  const dropPicks = (ids: readonly string[]) => {
    setStaged((cur) => {
      const next = { ...cur };
      for (const id of ids) {
        const text = draftTypedText(cur[id]);
        if (text && text !== DONE_OFFSCREEN_TEXT) next[id] = { choice: "reply", text };
        else delete next[id];
      }
      return next;
    });
    setMockReceipt({ kind: "undone", count: ids.length });
  };
  /** Take one answer back out of the undo window; the others keep going. */
  const undoOne = (id: string) => {
    const queued = pendingSendRef.current;
    if (!queued?.batch.some((b) => b.id === id)) return;
    const rest = queued.batch.filter((b) => b.id !== id);
    if (rest.length === 0) { cancelPending(); return; }
    clearPendingTimers();
    unlockDecisionAsks([id], lockOwner);
    openUndoWindow(rest, queued.note);
    dropPicks([id]);
  };

  const toggleChoice = (id: string, next: StagedChoice) => {
    if (pending || sending || locked.has(id)) return;
    setBanner(null);
    setBannerOpen(false);
    setStaged((cur) => applyChoiceToggle(cur, id, next));
  };

  const setReplyText = (id: string, text: string) => {
    if ((pending && !useMockLayout) || sending || locked.has(id)) return;
    setBanner(null);
    setBannerOpen(false);
    setStaged((cur) => applyReplyText(cur, id, text));
  };

  const updateNote = (text: string) => {
    if (pending || sending) return;
    setBanner(null);
    setBannerOpen(false);
    setNote(text);
  };

  const stageAllLeans = () => {
    if (pending || sending || unstagedLeanIds.length === 0) return;
    setBanner(null);
    setBannerOpen(false);
    setStaged((cur) => {
      const next = { ...cur };
      for (const id of unstagedLeanIds) {
        const it = feedItems.find((i) => i.id === id);
        next[id] = it ? leanStage(it) : { choice: "lean" };
      }
      return next;
    });
  };

  const closeBanner = (btn: HTMLElement) => {
    const hadFocus = typeof document !== "undefined" && document.activeElement === btn;
    const fallback = pageFallbackFocus(barRef.current);
    setBanner(null);
    if (hadFocus) refocusAfterClose([...fallback.slice(0, 1), () => barRef.current?.querySelector<HTMLElement>('[data-testid="boring-decision-send-btn"]:not(:disabled)'), ...fallback.slice(1)]);
  };

  const executeBatch = (toSend: AnswerPayloadItem[], noteToSend = "") =>
    runExclusive(sendingRef, () => executeBatchInner(toSend, noteToSend));
  executeRef.current = executeBatch;

  const executeBatchInner = async (toSend: AnswerPayloadItem[], noteToSend = "") => {
    // Only the batch in this bar's undo window goes out, and once: a stale Send now or timer (after Undo, after the send
    // already started, or for an earlier batch) finds no matching pending batch and does nothing. startSend locked these
    // asks for this surface and only Undo, the unmount without a send, or this send's finally release them.
    const queued = pendingSendRef.current;
    if (!queued || queued.batch !== toSend) return;
    // M2: the undo window ends here (timer or Send now): focus goes back to the bar's status, not the page body.
    if (!surfaceGone()) focusAfterRef.current = "sent";
    clearPendingTimers();
    const ids = toSend.map((b) => b.id);
    // Second lock (startSend's is the first; keep both, review round 2): every ask must still be this bar's. An ask
    // whose lock was let go meanwhile is claimed again; if another surface holds it now (its token, not this bar's),
    // nothing is sent and only this bar's own locks are released, so the answer never goes out twice.
    const claim = ids.filter((id) => !isLockedBy(id, lockOwner));
    if (claim.length && !lockDecisionAsks(claim, { owner: lockOwner })) {
      unlockDecisionAsks(ids, lockOwner);
      heldRef.current = [];
      if (!surfaceGone()) setBanner({ tone: "err", text: NOT_SENT_ELSEWHERE_TEXT });
      else {
        onParkedSendSettled?.();
        pushAnswerNotice(`elsewhere:${ids[0] ?? ""}`, NOT_SENT_ELSEWHERE_TEXT, "warn", ids); // the bar is gone: the dock says why
      }
      return;
    }
    let pruneFallback: Map<string, DecisionItem> | undefined;
    // Defer AnswerNoticeDock updates until finally runs setSending(false) and onParkedSendSettled so the parked
    // "Sending…" strip and the failure/already notice never appear on screen together (including during refreshDecisions).
    const deferredNotices: Array<Parameters<typeof pushAnswerNotice>> = [];
    const deferredGone: Array<Parameters<typeof markDraftGone>> = [];
    const goneNotices: Array<Parameters<typeof pushAnswerNotice>> = [];
    let goneNoticesFlushed = false;
    let bannerShown = false;
    const flushGoneNotices = () => {
      if (goneNoticesFlushed) return;
      goneNoticesFlushed = true;
      for (const args of goneNotices) deferredNotices.push(args);
    };
    // L1: from here on the locks are held, so everything (state updates included) sits inside the try and its finally
    // releases them and `sending`, whatever throws.
    try {
      endUndoWindow(ids);
      heldRef.current = ids;
      setSending(true);
      setProgress(toSend.length > ANSWER_CHUNK_SIZE ? { sent: 0, total: toSend.length } : null);
      setBanner(null);
      setBannerOpen(false);
      setLastSent(null); // a send that errors must never expose the previous batch's details
      const itemsById = new Map<string, DecisionItem>(seenDecisionItems);
      for (const i of store.items) itemsById.set(i.id, i);
      for (const i of storeState.items) itemsById.set(i.id, i);
      pruneFallback = itemsById;
      const payloadById = new Map(toSend.map((b) => [b.id, b]));
      const res = await sendAnswersInChunks(toSend, (chunk) => dispatchAnswerBatch(chunk, noteToSend), (sent, total) => setProgress({ sent, total }));
      if (res.error && res.results.length === 0) {
        // m3: say the answers were kept, with the same words as the shared notice.
        const kept = toSend.map((b) => notSentFailedText(itemsById.get(b.id), b, res.error!));
        if (!surfaceGone()) setBanner(bannerOf("err", kept.map((text) => ({ tone: "err", text }))));
        else toSend.forEach((b, i) => deferredNotices.push([b.id, kept[i]]));
        return;
      }
      const nextErrs: Record<string, string> = {};
      const closedErrIds = new Set<string>();
      const succeeded = new Set<string>();
      const sentDetails: SentAnswerSummary[] = [];
      const notSent: string[] = [];
      let deliveredCount = 0;
      for (const r of res.results) {
        if (r.status === "delivered" || r.status === "dismissed" || r.already) succeeded.add(r.id);
        else {
          nextErrs[r.id] = r.error || "Delivery failed";
          if (r.status === "rejected" && isUnknownOrClosedError(r.error)) closedErrIds.add(r.id);
        }
        // Someone answered first: the ask closes, but what the owner picked or typed is shown, never dropped silently.
        if (r.already && r.status !== "delivered" && r.status !== "dismissed") {
          const it = itemsById.get(r.id);
          const pay = payloadById.get(r.id);
          const text = notSentText(it?.ask ?? r.id, it && pay ? formatSentChoiceSummary(it, pay, Infinity) : pay?.text ?? r.choice, r.error);
          notSent.push(text);
          // This surface may be gone (now, or by the time refreshDecisions() settles): queue for shared notices once.
          goneNotices.push([r.id, text]);
        }
        if (r.status === "delivered") deliveredCount++;
        if (r.status === "delivered" || r.status === "dismissed") {
          const it = itemsById.get(r.id);
          const pay = payloadById.get(r.id);
          const summary = r.summaryFull || (it && pay ? formatSentChoiceSummary(it, pay, Infinity) : r.summary || r.choice);
          sentDetails.push({
            id: r.id,
            lane: it?.lane ? `@${it.lane.replace(/^@/, "")}` : "Desk",
            ask: it?.ask ?? r.id,
            summary,
            ...(r.status === "dismissed" ? { dismissed: true } : {}),
            ...(r.target ? { to: cleanTitle(getPaseoState().agents?.get(r.target)?.title ?? "") || (r.target === it?.askerId ? cleanTitle(it?.asker?.title ?? "") : "") } : {}),
            ...(r.via && r.via !== "asker" ? { rerouted: true } : {}),
          });
        }
      }
      // L4: an answer the server's reply left out may or may not have gone out: never counted as sent nor called unsent;
      // it stays a draft with a row note saying so.
      const reported = new Set(res.results.map((r) => r.id));
      const unconfirmed = toSend.filter((b) => !reported.has(b.id) && !res.unsent.some((u) => u.id === b.id));
      clearDecisionDrafts(succeeded);
      const goneIds = new Set<string>();
      if (closedErrIds.size > 0) {
        await refreshDecisions();
        if (!storeState.error) {
          const openAfter = new Set(storeState.items.map((i) => i.id));
          for (const id of closedErrIds) {
            if (openAfter.has(id)) continue;
            goneIds.add(id);
            delete nextErrs[id];
            const it = itemsById.get(id);
            const pay = payloadById.get(id);
            const answerText = it && pay ? formatGoneChoiceSummary(it, pay) : pay?.text ?? pay?.choice ?? id;
            deferredGone.push([id, it?.ask ?? id, answerText]);
          }
        }
      }
      setRowErrors({ ...nextErrs, ...Object.fromEntries(unconfirmed.map((b) => [b.id, UNCONFIRMED_ROW_TEXT])) });
      for (const [id, err] of Object.entries(nextErrs)) { const b = payloadById.get(id); if (b) goneNotices.push([id, notSentFailedText(itemsById.get(id), b, err)]); }
      for (const b of unconfirmed) goneNotices.push([b.id, unconfirmedText(itemsById.get(b.id), b)]);
      for (const b of res.unsent) if (!nextErrs[b.id] && !goneIds.has(b.id)) goneNotices.push([b.id, notSentFailedText(itemsById.get(b.id), b, res.error ?? "Not sent")]);
      // M3: the bar that would say "Sent" is gone; the shared notices confirm what the server delivered.
      if (sentDetails.length > 0) goneNotices.push([`sent:${sentDetails[0].id}`, sentNoticeText(sentDetails), "ok"]);
      const gone = surfaceGone();
      if (gone) flushGoneNotices();
      const okCount = sentDetails.length;
      const failCount = Object.keys(nextErrs).length;
      const goneCount = goneIds.size;
      setLastSent(okCount > 0 ? sentDetails : null);
      const goneLine = goneCount > 0
        ? [{ tone: "err" as const, text: `${goneCount} no longer open (kept as ${goneCount === 1 ? "a draft" : "drafts"} in the notice).` }]
        : [];
      const unconfirmedLine = unconfirmed.length > 0
        ? [{ tone: "err" as const, text: `${unconfirmed.length} not confirmed: no reply from the server, ${unconfirmed.length === 1 ? "it" : "they"} may have gone out (kept as ${unconfirmed.length === 1 ? "a draft" : "drafts"} below).` }]
        : [];
      const allClean = notSent.length === 0 && unconfirmed.length === 0 && goneCount === 0 && !res.error && failCount === 0;
      if (allClean && deliveredCount > 0 && noteToSend && getDecisionNote().trim() === noteToSend) setNote("");
      if (!gone) {
        bannerShown = true;
        if (notSent.length > 0 || unconfirmed.length > 0 || goneCount > 0) {
          setBanner(bannerOf("err", [
            ...(okCount > 0 ? [{ tone: "ok" as const, text: `Sent ${okCount} ${okCount === 1 ? "answer" : "answers"}.` }] : []),
            ...notSent.map((text) => ({ tone: "err" as const, text })),
            ...goneLine,
            ...unconfirmedLine,
            ...(res.error ? [{ tone: "err" as const, text: res.error }] : failCount > 0 ? [{ tone: "err" as const, text: `${failCount} failed (kept open below).` }] : []),
          ]));
        } else if (res.error) {
          setBanner({ tone: "err", text: partialFailureText(okCount, toSend.length, res.unsent.length, failCount, res.error) });
        } else if (failCount > 0) setBanner({ tone: "err", text: okCount > 0 ? `Sent ${okCount}; ${failCount} failed (kept open below).` : `Not sent: ${failCount} failed (kept open below).` });
        else if (useMockLayout) setMockReceipt({ kind: "sent", sent: sentDetails.map((d) => ({ ...d, summary: answerWords(itemsById.get(d.id), payloadById.get(d.id)) || d.summary })) });
        else setBanner({ tone: "ok", text: `Sent ${okCount} ${okCount === 1 ? "answer" : "answers"}${noteToSend && deliveredCount > 0 ? " + note" : ""}.` });
      }
      if (closedErrIds.size === 0) await refreshDecisions();
      setLogRev((n) => n + 1);
    } catch (e) {
      // Drafts are cleared only for answers the server confirmed, so whatever did not go out is still a draft.
      const msg = e instanceof Error ? e.message : String(e);
      if (!surfaceGone()) setBanner({ tone: "err", text: `Send stopped (${msg}). Answers not confirmed are kept as drafts.` });
      else deferredNotices.push([`stopped:${ids[0] ?? ""}`, `Send stopped (${msg}). Answers not confirmed are kept as drafts.`, "warn", ids]);
    } finally {
      if (!goneNoticesFlushed && goneNotices.length > 0 && surfaceGone()) {
        flushGoneNotices();
        if (bannerShown && mountedRef.current) {
          setBanner(null);
          setMockReceipt(null);
        }
      }
      unlockDecisionAsks(ids, lockOwner);
      heldRef.current = [];
      setSending(false);
      setProgress(null);
      onParkedSendSettled?.();
      for (const args of deferredGone) markDraftGone(...args);
      for (const args of deferredNotices) pushAnswerNotice(...args);
      // Drafts left behind after a failed/unconfirmed send whose ask already left the feed are pruned right away instead of waiting for the next 15s poll.
      if (storeState.everOk && !storeState.error && ids.some((id) => id in getDecisionDrafts().drafts)) {
        pruneDecisionDrafts(new Set(storeState.items.map((i) => i.id)), (id, d) => describeGoneDraft(id, d, pruneFallback));
      }
    }
  };

  /**
   * `stage` puts the batch's picks in the drafts, only when the lock is free, so a refused send changes no draft. It runs
   * just before the lock (same tick, so nothing can take the asks in between): drafts of locked asks can't be changed.
   */
  const startBatchSend = (toSend: AnswerPayloadItem[], noteSnapshot = "", stage?: () => void) => {
    if (toSend.length === 0 || sendingRef.current || timerRef.current) return;
    const ids = toSend.map((b) => b.id);
    const taken = ids.some((id) => getDecisionDrafts().locked.has(id));
    if (!taken) stage?.();
    if (taken || !lockDecisionAsks(ids, { undo: true, owner: lockOwner })) {
      setBanner({ tone: "err", text: NOT_SENT_ELSEWHERE_TEXT });
      return;
    }
    openUndoWindow(toSend, noteSnapshot);
  };

  /** Start the undo countdown for asks this surface already holds. */
  const openUndoWindow = (toSend: AnswerPayloadItem[], noteSnapshot: string) => {
    heldRef.current = toSend.map((b) => b.id);
    const deadline = Date.now() + undoMs;
    setMockReceipt(null);
    setBanner(null);
    focusAfterRef.current = "undo";
    pendingSendRef.current = { batch: toSend, note: noteSnapshot };
    setPending({ batch: toSend, note: noteSnapshot, deadline, remainingSec: Math.max(1, Math.ceil(undoMs / 1000)) });
    tickRef.current = setInterval(() => {
      const left = Math.max(0, deadline - Date.now());
      setPending((p) => (p ? { ...p, remainingSec: Math.max(1, Math.ceil(left / 1000)) } : null));
    }, 250);
    timerRef.current = setTimeout(() => {
      void executeBatch(toSend, noteSnapshot);
    }, undoMs);
  };

  const startSend = () => startBatchSend([...batch], trimmedNote);

  /**
   * One tap on the mock page: this answer goes out after the undo window. A second question answered meanwhile joins the
   * same window (each card can still take its own answer back). Words typed in the box go along with a pick.
   */
  const answerNow = (item: DecisionItem, choice: StagedChoice) => {
    if (!canAnswer || sendingRef.current || getDecisionDrafts().locked.has(item.id)) return;
    const typed = choice.choice === "dismiss" || choice.choice === "reply" ? "" : draftTypedText(getDecisionDrafts().drafts[item.id]);
    const draft: StagedChoice = typed ? { ...choice, text: typed } as StagedChoice : choice;
    const add = buildAnswerBatch([item], { [item.id]: draft });
    if (add.length === 0) return;
    setBannerOpen(false);
    setRowErrors((cur) => { const next = { ...cur }; delete next[item.id]; return next; });
    const at = mockValidKeys.findIndex((k) => k === `decision:${item.id}` || k === `offscreen:${item.id}`);
    setMockFocusKey(mockValidKeys[at] ?? null);
    setMockNextKeys([...mockValidKeys.slice(at + 1), ...mockValidKeys.slice(0, Math.max(0, at))]);
    const stage = () => setStaged((cur) => ({ ...cur, [item.id]: draft }));
    const queued = pendingSendRef.current;
    if (!queued) { startBatchSend(add, "", stage); return; }
    if (queued.note) {
      // A note to all belongs to the answers it was written for, so those go first.
      void executeBatch(queued.batch, queued.note).then(() => { if (mountedRef.current) startBatchSend(add, "", stage); });
      return;
    }
    stage();
    if (!lockDecisionAsks([item.id], { undo: true, owner: lockOwner })) { setBanner({ tone: "err", text: NOT_SENT_ELSEWHERE_TEXT }); return; }
    clearPendingTimers();
    openUndoWindow([...queued.batch, ...add], "");
  };

  const olderItems = useMemo(() => ownedItems.filter((i) => i.older && !locked.has(i.id)), [ownedItems, locked]);
  const dismissOlder = () => {
    if (!canAnswer || pending || olderItems.length === 0) return;
    const drafts: Record<string, StagedChoice> = {};
    for (const i of olderItems) drafts[i.id] = { choice: "dismiss" };
    startBatchSend(buildAnswerBatch(olderItems, drafts), "", () => setStaged((cur) => ({ ...cur, ...drafts })));
  };

  const startGoWithAllLeans = () => {
    if (!canAnswer || pending || sending || sendingRef.current || timerRef.current || goWithAllLeanIds.length === 0) return;
    const eligibleSet = new Set(goWithAllLeanIds);
    const eligibleItems = ownedFeed.filter((i) => eligibleSet.has(i.id));
    if (eligibleItems.length === 0) return;
    const leanDrafts: Record<string, StagedChoice> = {};
    for (const it of eligibleItems) leanDrafts[it.id] = leanStage(it);
    setBannerOpen(false);
    startBatchSend(buildAnswerBatch(eligibleItems, leanDrafts), "", () => setStaged((cur) => ({ ...cur, ...leanDrafts })));
  };

  // Demo only: outside it respondToPermission always refuses (runner agents raise no prompt it could answer), so the row
  // and its card offer Open chat instead.
  const canQuickPermit = (row: NeedsYouRow) => DEMO && row.item.kind === "permission" && Boolean(row.item.quickPermission);

  const answerPermissionRow = (row: NeedsYouRow, behavior: "allow" | "deny") => {
    if (!canAnswer || permBusyId) return;
    setPermBusyId(row.item.id);
    setPermErr(null);
    void (async () => {
      try {
        const [{ answerItem }, { clearUnreadLocal, dismissLocal, snoozeLocal }, { bumpAgents, clearAgentAttention, clearNeedsYou, snoozeNeedsYou }, { respondToPermission }] = await Promise.all([
          import("./attentionItems"),
          import("./attentionLocal"),
          import("./paseo"),
          import("./PermissionCard"),
        ]);
        await answerItem(row.item, behavior, {
          clearNeedsYou: (a) => clearNeedsYou(a, { optimistic: true }),
          snoozeNeedsYou: (a, ms) => snoozeNeedsYou(a, ms, { optimistic: true }),
          clearAgentAttention: (id) => clearAgentAttention(id),
          respondToPermission,
          snoozeLocal,
          dismissLocal,
          clearUnreadLocal: (id) => clearUnreadLocal(id),
          now: () => Date.now(),
          after: (ms, fn) => void setTimeout(fn, Math.min(ms, 2 ** 31 - 1)),
          refresh: bumpAgents,
        });
      } catch (e) {
        setPermErr(e instanceof Error ? e.message : String(e));
      } finally {
        setPermBusyId(null);
      }
    })();
  };

  const openAsker = (item: DecisionItem) => {
    if (!onOpenAgent || !item.asker?.id) return;
    const v = views.find((x) => x.team.id.toLowerCase() === item.squad.toLowerCase());
    if (v) onOpenAgent(v, item.asker.id);
  };

  const openAskChat = (item: DecisionItem) => {
    const source = messageSource(item.sourceRef);
    const agentId = source?.agentId ?? item.asker?.id;
    const view = views.find(candidate => candidate.team.id.toLowerCase() === item.squad.toLowerCase());
    if (!onOpenAgent || !view || !agentId) return;
    onOpenAgent(view, agentId);
  };

  const jumpToOffscreen = () => document.querySelector('[data-testid="boring-decision-offscreen"]')?.scrollIntoView?.({ block: "start", behavior: "smooth" });
  const jumpToNeedLook = () => {
    const targetId = nextNeedLookId(needLookIds, lastNeedLookRef.current);
    if (!targetId) return;
    lastNeedLookRef.current = targetId;
    revealDecisionCard(`${DECISION_CARD_ID_PREFIX}${targetId}`, () => setDeferredOpen(true));
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    setFlashCardId(null);
    const trigger = () => {
      setFlashCardId(targetId);
      flashTimerRef.current = setTimeout(() => {
        setFlashCardId((cur) => (cur === targetId ? null : cur));
        flashTimerRef.current = null;
      }, 1200);
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(trigger);
    else trigger();
  };
  const offscreenCount = offscreenItems.length;
  const stripRef = useRef<HTMLElement | null>(null);
  const stripLaneCount = stripGroups.reduce((n, g) => n + g.lanes.length, 0);
  const [stripScrollMore, setStripScrollMore] = useState(false);
  const updateStripScroll = () => {
    const el = stripRef.current;
    if (!el || wide) {
      setStripScrollMore(false);
      return;
    }
    setStripScrollMore(el.scrollHeight - el.scrollTop - el.clientHeight > 2);
  };
  useEffect(() => {
    updateStripScroll();
    const raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame(updateStripScroll) : 0;
    const onResize = () => updateStripScroll();
    if (typeof window !== "undefined") window.addEventListener("resize", onResize);
    const el = stripRef.current;
    const ro = typeof ResizeObserver === "function" && el ? new ResizeObserver(updateStripScroll) : null;
    if (ro && el) {
      ro.observe(el);
      // Also watch the inner content: lane add/remove without a group-count change resizes it, not the capped box.
      const inner = el.querySelector(".boring-decision-strip-groups");
      if (inner) ro.observe(inner);
    }
    return () => {
      if (raf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(raf);
      if (typeof window !== "undefined") window.removeEventListener("resize", onResize);
      ro?.disconnect();
    };
  }, [wide, stripGroups.length, stripLaneCount, quietOpen]);
  const leadStateLabel = (l: StatusLaneLine) => {
    const s = l.leadState;
    const asks = l.openDecisions > 0 && (s === "idle" || s === "none" || s === "running");
    if (plainWords) {
      if (asks) return `${l.openDecisions} ${l.openDecisions === 1 ? "question" : "questions"}`;
      return s === "running" ? "working" : s === "needs-you" ? "needs you" : s === "error" ? "stopped with an error" : s === "idle" ? "not working" : "nobody on it";
    }
    if (asks) return `waiting · ${l.openDecisions}`;
    return leadStateLabelRaw(s);
  };
  const leadStateLabelRaw = (s: StatusLaneLine["leadState"]) =>
    s === "running" ? "running" : s === "needs-you" ? "needs you" : s === "error" ? "error" : s === "idle" ? "idle" : "no lead";

  const shownAsleepPills = pills.onHold.filter((p) => p.active);
  const hiddenAsleepPills = pills.onHold.filter((p) => !p.active);
  const hiddenAsleepIds = new Set(hiddenAsleepPills.map((p) => p.squadId.toLowerCase()));
  // A direct jump can render an ask while its project pill stays off.
  const visibleDecisionIds = new Set(visibleItems.map((i) => i.id));
  const visibleChatOfferIds = new Set(visibleChatAsks.map((c) => c.offer.id));
  const hiddenAsleepDecisions = decideCounts.asleepDecisions.filter((i) =>
    hiddenAsleepIds.has(i.squad.toLowerCase()) && !visibleDecisionIds.has(i.id));
  const hiddenAsleepChatOffers = [...hiddenAsleepIds].flatMap((id) =>
    (decideCounts.unloggedChatOffersByProject.get(id) ?? []).filter((offer) => !visibleChatOfferIds.has(offer.id)));
  const hiddenAsleepProposalCount = [...hiddenAsleepIds].reduce((sum, id) => sum + (asleepProposalCounts.get(id) ?? 0), 0);
  const hiddenAsleepCount = hiddenAsleepDecisions.length + hiddenAsleepChatOffers.length + hiddenAsleepProposalCount;
  const hiddenAsleepWaitingRows = waitingInChat.filter((r) => hiddenAsleepIds.has(r.teamId.toLowerCase()));
  const hiddenAsleepStoppedRows = stoppedAgents.filter((r) => hiddenAsleepIds.has(r.teamId.toLowerCase()));
  const hiddenAsleepHeldRows = dedupedHeldWork.filter((h) => h.projectId && hiddenAsleepIds.has(h.projectId.toLowerCase()));
  const hiddenAsleepWaitingCount = hiddenAsleepWaitingRows.length;
  const hiddenAsleepStoppedCount = hiddenAsleepStoppedRows.length;
  const hiddenAsleepHeldCount = hiddenAsleepHeldRows.length;
  const hasHiddenAsleep = hiddenAsleepCount > 0 || hiddenAsleepWaitingCount > 0 || hiddenAsleepStoppedCount > 0 || hiddenAsleepHeldCount > 0;
  const hiddenAsleepParts: string[] = [];
  if (hiddenAsleepCount > 0) hiddenAsleepParts.push(`${hiddenAsleepCount} ${hiddenAsleepCount === 1 ? "ask" : "asks"}`);
  if (hiddenAsleepWaitingCount > 0) hiddenAsleepParts.push(`${hiddenAsleepWaitingCount} ${hiddenAsleepWaitingCount === 1 ? "waiting worker" : "waiting workers"}`);
  if (hiddenAsleepStoppedCount > 0) hiddenAsleepParts.push(`${hiddenAsleepStoppedCount} ${hiddenAsleepStoppedCount === 1 ? "stopped worker" : "stopped workers"}`);
  if (hiddenAsleepHeldCount > 0) hiddenAsleepParts.push(`${hiddenAsleepHeldCount} ${hiddenAsleepHeldCount === 1 ? "held item" : "held items"}`);
  const hiddenAsleepSummary = hiddenAsleepParts.length <= 1
    ? (hiddenAsleepParts[0] ?? "")
    : hiddenAsleepParts.length === 2
      ? `${hiddenAsleepParts[0]} and ${hiddenAsleepParts[1]}`
      : `${hiddenAsleepParts.slice(0, -1).join(", ")} and ${hiddenAsleepParts[hiddenAsleepParts.length - 1]}`;
  const hiddenAsleepOldest = [
    ...hiddenAsleepDecisions.flatMap((item) =>
      Number.isFinite(item.ts) && item.ts > 0 ? [{ ts: item.ts, label: "ask" }] : []),
    ...hiddenAsleepChatOffers.flatMap((offer) => {
      const ts = Date.parse(messageSource(offer.sourceRef)?.timestamp ?? "");
      return Number.isFinite(ts) && ts > 0 ? [{ ts, label: "ask" }] : [];
    }),
    ...hiddenAsleepWaitingRows.flatMap((r) => (Number.isFinite(r.since) && r.since > 0 ? [{ ts: r.since, label: "waiting" }] : [])),
    ...hiddenAsleepStoppedRows.flatMap((r) => (Number.isFinite(r.since) && r.since > 0 ? [{ ts: r.since, label: "stopped" }] : [])),
    ...hiddenAsleepHeldRows.flatMap((r) => (r.since && Number.isFinite(r.since) && r.since > 0 ? [{ ts: r.since, label: "held" }] : [])),
  ].reduce<{ ts: number; label: string } | null>((best, cur) => (best === null || cur.ts < best.ts ? cur : best), null);
  const anyAsleepShown = shownAsleepPills.length > 0;
  const asleepInView = anyAsleepShown
    || visibleChatAsks.some((c) => asleepViewIds.has(c.projectId.toLowerCase()))
    || visibleItems.some((i) => !i.older && asleepViewIds.has(i.squad.toLowerCase()));

  useEffect(() => {
    if (!revealSquad || typeof document === "undefined") return;
    const key = revealSquad;
    const keyLower = key.toLowerCase();
    const firstChatAsk = chatAsks.find((c) => c.projectId.toLowerCase() === keyLower);
    const firstWaiting = waitingInChat.find((r) => r.teamId.toLowerCase() === keyLower);
    const firstHeld = dedupedHeldWork.find((h) => h.projectId?.toLowerCase() === keyLower);
    const target =
      document.querySelector<HTMLElement>(`[data-testid="boring-decision-squad-${CSS.escape(key)}"]`)
      ?? document.querySelector<HTMLElement>(`[data-testid="boring-decision-deferred-squad-${CSS.escape(key)}"]`)
      ?? document.querySelector<HTMLElement>(`[data-testid="boring-proposals-waiting-group-${CSS.escape(key)}"]`)
      ?? document.querySelector<HTMLElement>(`[data-squad="${CSS.escape(key)}"]`)
      ?? (firstChatAsk ? document.querySelector<HTMLElement>(`[data-testid="decide-chat-ask-${CSS.escape(firstChatAsk.offer.id)}"]`) : null)
      ?? (firstWaiting ? document.querySelector<HTMLElement>(`[data-testid="decide-waiting-in-chat-${CSS.escape(firstWaiting.item.id)}"]`) : null)
      ?? (firstWaiting ? document.querySelector<HTMLElement>(`[data-testid="decide-waiting-in-chat"]`) : null)
      ?? (firstHeld ? document.querySelector<HTMLElement>(`[data-testid="decide-held-${CSS.escape(firstHeld.id)}"]`) : null)
      ?? (firstHeld ? document.querySelector<HTMLElement>(`[data-testid="decide-held-work"]`) : null)
      ?? (stoppedAgents.some((r) => r.teamId.toLowerCase() === keyLower) ? document.querySelector<HTMLElement>(`[data-testid="decide-stopped-agents"]`) : null);
    if (!target) return;
    target.scrollIntoView?.({ block: "center", behavior: "auto" });
    setFlashSquadId(key);
    setRevealSquad(null);
    if (flashSquadTimerRef.current) clearTimeout(flashSquadTimerRef.current);
    flashSquadTimerRef.current = setTimeout(() => setFlashSquadId(null), 1500);
  }, [revealSquad, visibleIds, store.items, chatAsks, waitingInChat, dedupedHeldWork, stoppedAgents]);

  const renderSquadFeed = (groups: ReturnType<typeof groupFeedBySquad>, testId = "boring-decision-squad") => groups.map((grp) => {
    const squadKey = grp.squad.toLowerCase();
    const isDeferredList = testId === "boring-decision-deferred-squad";
    const pillCount = isOneDecide
      ? (decideCounts.byProject.get(squadKey) ?? pills.all.find((p) => p.squadId.toLowerCase() === squadKey)?.openCount)
      : undefined;
    let countLabel = `${grp.items.length} ${grp.items.length === 1 ? "decision" : "decisions"}`;
    const nonOlderHere = grp.items.filter((i) => !i.older).length;
    if (pillCount !== undefined && pillCount > nonOlderHere) {
      const otherDeferred = isDeferredList ? 0 : deferred.filter((i) => !i.older && i.squad.toLowerCase() === squadKey).length;
      const otherShown = isDeferredList ? prominent.filter((i) => i.squad.toLowerCase() === squadKey).length : 0;
      const otherChat = visibleChatAsks.filter((c) => c.projectId.toLowerCase() === squadKey).length;
      const otherOffscreen = offscreenItems.filter((i) => !i.older && i.squad.toLowerCase() === squadKey).length;
      const otherProposals = Object.entries(proposalCounts).reduce((n, [k, v]) => n + (k.toLowerCase() === squadKey ? v : 0), 0);
      const otherSum = otherDeferred + otherShown + otherChat + otherOffscreen + otherProposals;
      const otherParts = [
        ...(otherShown > 0 ? [`${otherShown} shown`] : []),
        ...(otherDeferred > 0 ? [`${otherDeferred} deferred`] : []),
        ...(otherChat > 0 ? [`${otherChat} from chat`] : []),
        ...(otherOffscreen > 0 ? [`${otherOffscreen} off-screen`] : []),
        ...(otherProposals > 0 ? [`${otherProposals} ${otherProposals === 1 ? "proposal" : "proposals"}`] : []),
      ];
      countLabel = nonOlderHere === grp.items.length && grp.items.length + otherSum === pillCount && otherParts.length > 0
        ? `${grp.items.length} ${grp.items.length === 1 ? "decision" : "decisions"} here (${pillCount} total: ${otherParts.join(", ")})`
        : `${grp.items.length} ${grp.items.length === 1 ? "decision" : "decisions"} here (${pillCount} total in this project, ${pillCount - nonOlderHere} listed elsewhere)`;
    }
    return (
    <div key={grp.squad} className={`boring-decision-squad-group${flashSquadId === grp.squad ? " is-flash" : ""}`} data-testid={`${testId}-${grp.squad}`} data-revealed={flashSquadId === grp.squad || undefined}>
      <div className="boring-decision-squad-label">
        <span className="boring-decision-squad-name">{views.find(view => view.team.id.toLowerCase() === grp.squad.toLowerCase())?.team.name?.trim() || grp.squadName}</span>
        <span className="boring-decision-squad-count">{countLabel}</span>
      </div>
      <div className="boring-decision-cards">
        {grp.items.map((item) => {
          const rowType = classifyDecisionRow(item);
          const hasOptions = hasDecisionOptions(item);
          const sel = staged[item.id];
          const isStaged = Boolean(sel);
          const age = formatAge(item.ts, now);
          const askerLabel = item.asker?.title ? cleanTitle(item.asker.title) : item.askerId || "";
          const groupCount = item.groupSize && item.groupSize > 1 ? item.groupSize : Array.isArray(item.sourceIds) && item.sourceIds.length > 1 ? item.sourceIds.length : 0;
          const askedByChip = formatAskedByChip(item);
          const leanAlt = resolveLeanAlt(item);
          const leanStaged = sel?.choice === "lean" || (leanAlt >= 0 && sel?.choice === `alt:${leanAlt}`);
          const replyValue = sel && sel.choice !== "dismiss" ? (sel.text ?? "") : "";
          // Another surface answers this ask (R9): a jump row; the draft, if any, shows on the owner's card.
          const where = elsewhere(item.id);
          if (where) return <AnswerJumpRow key={item.id} item={item} where={where} staged={isStaged} sendingNow={locked.has(item.id)} undoNow={undoable.has(item.id)} rowType={rowType} />;
          return (
            <article
              key={item.id}
              tabIndex={-1}
              className={`boring-decision-card${isStaged ? " staged" : ""}${flashCardId === item.id || targetedAskId === item.id ? " is-flash" : ""}`}
              id={`${DECISION_CARD_ID_PREFIX}${item.id}`}
              data-ask-id={item.id}
              data-targeted={targetedAskId === item.id || undefined}
              data-testid={`${DECISION_CARD_ID_PREFIX}${item.id}`}
              data-row-type={rowType}
            >
              <div className="boring-decision-card-meta">
                <ContextChip teamId={item.squad} laneId={item.lane.replace(/^@/, "") || item.squad} />
                {askerLabel && (
                  <button type="button" className="boring-decision-asker" onClick={() => openAsker(item)}>
                    {askerLabel}
                  </button>
                )}
                {item.inferred && (
                  <span className="boring-decision-inferred" data-testid={`boring-decision-inferred-${item.id}`} title="Structured fields inferred from free-text needs-you">
                    inferred
                  </span>
                )}
                {askedByChip && (
                  <span className="boring-decision-asked-by" data-testid={`boring-decision-asked-by-${item.id}`} title={askedByChip.title}>
                    {askedByChip.label}
                  </span>
                )}
                {groupCount > 0 && (
                  <span className="boring-decision-grouped" data-testid={`boring-decision-grouped-${item.id}`} title={`Covers ${groupCount} grouped asks`}>
                    {`×${groupCount} grouped`}
                  </span>
                )}
                {age && <span className="boring-decision-age">{age}</span>}
              </div>

              <div className="boring-decision-ask">
                {cardTypeLabel(item.cardType) && (
                  <span className="boring-decision-type-badge" data-testid="decision-type-badge">{cardTypeLabel(item.cardType)} </span>
                )}
                {item.ask}
              </div>
              <DecisionSlotUpdate item={item} />
              <CardPayloadLine cardType={item.cardType} payload={item.payload} className="boring-decision-payload" testId="decision-payload" />
              {rowType === "action" ? (
                canAnswer ? <OwnerActionCard views={views} item={item} slideConfirm={slideConfirm} onSweep={(result) => {
                  setSweepResult(result);
                  setCatchUpResult(null);
                  setLogRev((n) => n + 1);
                  void refreshDecisions();
                }} onCatchUp={(result) => {
                  setCatchUpResult(result);
                  setSweepResult(null);
                  setLogRev((n) => n + 1);
                  void refreshDecisions();
                }} onWaiver={(result) => {
                  setWaiverResult(result);
                  setSweepResult(null);
                  setCatchUpResult(null);
                  setLogRev((n) => n + 1);
                  void refreshDecisions();
                }} /> : null
              ) : <>
              {item.kind === "answer" && item.asker?.live && onOpenAgent && (
                <button type="button" className="btn ghost small" data-testid={`boring-decision-open-chat-${item.id}`} onClick={() => openAskChat(item)}>
                  Open chat
                </button>
              )}
              {item.decides && (
                <div className="boring-decision-decides">
                  <span className="boring-decision-decides-label">Decides:</span> {item.decides}
                </div>
              )}

              <SourceDisclosure
                item={item}
                open={Boolean(sourceOpen[item.id])}
                onToggle={() => setSourceOpen((cur) => ({ ...cur, [item.id]: !cur[item.id] }))}
              />

              {canAnswer && hasOptions && (
                <div className="boring-decision-choices" role="group" aria-label={`Options for ${item.ask}`}>
                  {!item.buttonOnly && item.lean?.trim() && leanAlt < 0 && (
                    <button
                      type="button"
                      className={`boring-decision-choice is-lean${leanStaged ? " selected staged" : " suggested"}`}
                      data-testid={`boring-decision-lean-${item.id}`}
                      aria-pressed={leanStaged}
                      disabled={busy(item.id)}
                      onClick={() => toggleChoice(item.id, { choice: "lean" })}
                    >
                      <span className="boring-decision-choice-tag">{sel?.choice === "lean" ? "✓ Lean" : "Lean"}</span>
                      <span>{item.lean}</span>
                      {isUnresolvedBareLean(item) && <span className="boring-decision-lean-hint">{hasSourceDisclosure(item) ? "(letter only; see Show source)" : "(letter only; option not defined)"}</span>}
                    </button>
                  )}
                  {(item.alts ?? []).map((alt, idx) => {
                    if (!alt.trim()) return null;
                    const key = `alt:${idx}` as const;
                    const isLean = !item.buttonOnly && idx === leanAlt;
                    const on = sel?.choice === key || (isLean && sel?.choice === "lean"); // a stale {lean} on a resolved lean is this option
                    return (
                      <button
                        key={key}
                        type="button"
                        className={`boring-decision-choice${isLean ? " is-lean" : ""}${on ? " selected staged" : isLean ? " suggested" : ""}`}
                        data-testid={`boring-decision-alt-${item.id}-${idx}`}
                        aria-pressed={on}
                        disabled={busy(item.id)}
                        onClick={() => toggleChoice(item.id, isLean && sel?.choice === "lean" ? { choice: "lean" } : { choice: key })}
                      >
                        {isLean && <span className="boring-decision-choice-tag">{on ? "✓ Lean" : "Lean"}</span>}
                        <span>{alt}</span>
                      </button>
                    );
                  })}
                  {item.buttonOnly && item.lean?.trim() && leanAlt < 0 && (
                    <button
                      type="button"
                      className={`boring-decision-choice${leanStaged ? " selected staged" : ""}`}
                      data-testid={`boring-decision-lean-${item.id}`}
                      aria-pressed={leanStaged}
                      disabled={busy(item.id)}
                      onClick={() => toggleChoice(item.id, { choice: "lean" })}
                    >
                      <span>{item.lean}</span>
                    </button>
                  )}
                  {rowType === "yesno" && (
                    <button
                      type="button"
                      className={`boring-decision-choice is-not${sel?.choice === "not" ? " selected staged" : ""}`}
                      data-testid={`boring-decision-not-${item.id}`}
                      aria-pressed={sel?.choice === "not"}
                      disabled={busy(item.id)}
                      onClick={() => toggleChoice(item.id, { choice: "not" })}
                    >
                      {notChoiceLabel(item)}
                    </button>
                  )}
                </div>
              )}

              {canAnswer && (!item.buttonOnly || rowType !== "yesno") && <div className="boring-decision-answer-row">
                {!item.buttonOnly && (
                <input
                  type="text"
                  className="boring-decision-input"
                  data-testid={`boring-decision-input-${item.id}`}
                  aria-label={`Answer for ${item.ask}`}
                  placeholder={hasOptions ? "Add a note or reply…" : "One-line answer…"}
                  disabled={busy(item.id)}
                  value={replyValue}
                  onChange={(e) => setReplyText(item.id, e.target.value)}
                />
                )}
                {rowType !== "yesno" && (
                  <button
                    type="button"
                    className={`boring-decision-dismiss${sel?.choice === "dismiss" ? " staged" : ""}`}
                    data-testid={`boring-decision-dismiss-${item.id}`}
                    disabled={busy(item.id)}
                    onClick={() => toggleChoice(item.id, { choice: "dismiss" })}
                  >
                    {sel?.choice === "dismiss" ? "✓ Dismiss" : "Dismiss"}
                  </button>
                )}
              </div>}

              {locked.has(item.id) && !pending && !sending && (
                <div className="boring-decision-staged-mark" data-testid={`boring-decision-locked-${item.id}`}>{undoable.has(item.id) ? "Being sent · Undo is in the other Send bar" : "Being sent…"}</div>
              )}
              {rowErrors[item.id] && (
                <div className="boring-decision-row-err" role="alert">
                  {rowErrors[item.id]}
                </div>
              )}
              </>}
            </article>
          );
        })}
      </div>
    </div>
    );
  });

  const totalStatusLanes = statusGroups.reduce((n, g) => n + g.lanes.length, 0);
  const liveStatusSection = (
    <section
      ref={stripRef}
      className={`boring-decision-strip${plainWords ? " is-plain" : ""}${!wide && stripScrollMore ? " has-scroll-more" : ""}`}
      data-testid="boring-decision-strip"
      data-scroll-more={!wide && stripScrollMore ? "true" : undefined}
      onScroll={updateStripScroll}
      aria-label={plainWords ? "Who is working now" : "Squad status"}
    >
      <div className="boring-decision-section-head">
        <h2 className="boring-decision-section-title">{plainWords ? "Who is working now" : "Live Status"}</h2>
        <span className="boring-decision-section-meta">{totalStatusLanes} {totalStatusLanes === 1 ? "area" : "areas"}</span>
      </div>
      <div className="boring-decision-strip-groups">
        {stripGroups.map((g) => (
          <div key={g.squadId} className="boring-decision-strip-squad" data-testid={`boring-decision-strip-squad-${g.squadId}`}>
            <button type="button" className="boring-decision-strip-squad-btn" onClick={() => onOpenProject?.(g.squadId)}>
              {g.squadName}
            </button>
            <div className="boring-decision-strip-lanes">
              {(() => {
                const { shown, quiet } = splitQuietLanes(g.lanes, now);
                const open = Boolean(quietOpen[g.squadId]);
                const lines = open ? [...shown, ...quiet] : shown;
                return (
                  <>
                    {lines.map((lane) => {
                      const waiting = lane.openDecisions > 0 && (lane.leadState === "idle" || lane.leadState === "none" || lane.leadState === "running");
                      const stClass = waiting ? "needs-you" : lane.leadState;
                      return (
                        <button
                          key={lane.key}
                          type="button"
                          className="boring-decision-strip-line"
                          data-testid={`boring-decision-strip-lane-${g.squadId}-${lane.laneId}`}
                          onClick={() => (lane.openAgentId && onOpenAgent ? onOpenAgent(g.view, lane.openAgentId) : onOpenProject?.(g.squadId))}
                        >
                          <span className={`boring-decision-dot st-${stClass}`} aria-hidden="true" />
                          <span className="boring-decision-strip-lane-name">{plainWords && lane.laneId === "_desk" ? "Overlord" : lane.label}</span>
                          {!plainWords && <span className="boring-decision-code-slot">{lane.code ? <code className="boring-decision-code" title={lane.code}>{lane.code}</code> : null}</span>}
                          <span className={`boring-decision-strip-state st-${stClass}`}>{leadStateLabel(lane)}</span>
                          <span className="boring-decision-strip-event" title={lane.lastEvent || undefined}>
                            {lane.lastEvent ? (
                              <>
                                {!plainWords && lane.lastEventType && <span className="boring-decision-ev-tag">{lane.lastEventType}</span>}
                                <span>{lane.lastEvent}</span>
                              </>
                            ) : (
                              <span className="boring-decision-muted">{plainWords ? "Nothing finished lately" : "No recent done/decision"}</span>
                            )}
                          </span>
                          {lane.age && <span className="boring-decision-age">{lane.age}</span>}
                        </button>
                      );
                    })}
                    {quiet.length > 0 && (
                      <button
                        type="button"
                        className="boring-decision-quiet-btn"
                        data-testid={`boring-decision-strip-quiet-${g.squadId}`}
                        aria-expanded={open}
                        title={plainWords ? (open ? "Hide the areas with nothing going on" : `${quiet.map((q) => q.label).join(", ")}: nothing in the last 2 hours`)
                          : open ? "Fold quiet lanes" : `${quiet.map((q) => q.label).join(", ")}: idle, no event in the last 2h`}
                        onClick={() => setQuietOpen((cur) => ({ ...cur, [g.squadId]: !cur[g.squadId] }))}
                      >
                        {plainWords ? (open ? `Hide ${quiet.length} quiet` : `Show ${quiet.length} quiet`) : open ? `− hide ${quiet.length} quiet` : `+${quiet.length} quiet`}
                      </button>
                    )}
                  </>
                );
              })()}
            </div>
          </div>
        ))}
      </div>
      {!wide && <div className="boring-decision-strip-fade" data-testid="boring-decision-strip-fade" aria-hidden="true" />}
    </section>
  );

  const stoppedOldestSince = visibleStoppedAgents.reduce<number | null>((min, row) => {
    if (!Number.isFinite(row.since) || row.since <= 0) return min;
    return min === null ? row.since : Math.min(min, row.since);
  }, null);

  // Sorted & resolved focus state for final-mock Decide layout (skin-on only).
  const mockSortedQuestions = useMemo(() => {
    const dir = mockSort === "newest" ? -1 : 1;
    const rows: Array<
      | { kind: "chat"; key: string; id: string; ts: number; chat: (typeof visibleChatAsks)[number] }
      | { kind: "decision"; key: string; id: string; ts: number; item: DecisionItem }
      | { kind: "offscreen"; key: string; id: string; ts: number; item: DecisionItem }
    > = [];
    for (const c of visibleChatAsks) {
      const asked = Date.parse(messageSource(c.offer.sourceRef)?.timestamp ?? "");
      rows.push({ kind: "chat", key: `chat:${c.offer.id}`, id: c.offer.id, ts: Number.isFinite(asked) ? asked : 0, chat: c });
    }
    for (const item of [...prominent, ...deferred]) {
      if (item.older) continue;
      rows.push({ kind: "decision", key: `decision:${item.id}`, id: item.id, ts: item.ts, item });
    }
    rows.sort((a, b) => (a.ts - b.ts) * dir);
    return rows;
  }, [visibleChatAsks, prominent, deferred, mockSort]);

  const mockSortedOffscreen = useMemo(() => {
    const dir = mockSort === "newest" ? -1 : 1;
    return offscreenItems.filter((i) => !i.older).sort((a, b) => (a.ts - b.ts) * dir);
  }, [offscreenItems, mockSort]);
  // Probably settled: kept answerable in a fold under the questions, uncounted.
  const mockOlder = useMemo(() => visibleItems.filter((i) => i.older).sort((a, b) => b.ts - a.ts), [visibleItems]);
  const mockOlderKey = (item: DecisionItem) => `${classifyDecisionRow(item) === "offscreen" ? "offscreen" : "decision"}:${item.id}`;

  const mockValidKeys = useMemo(() => {
    const list: string[] = [];
    for (const r of mockSortedQuestions) list.push(r.key);
    for (const o of mockSortedOffscreen) list.push(`offscreen:${o.id}`);
    for (const r of visibleWaitingInChat) list.push(`agent:${r.item.id}`);
    for (const r of visibleStoppedAgents) list.push(`stopped:${r.item.id}`);
    if (waitingProposals > 0 || hiddenProposals > 0 || proposalUnavailable || (mockFocusKey === "proposals" && mockProposalInfo.doneCount > 0)) list.push("proposals");
    for (const o of mockOlder) list.push(mockOlderKey(o));
    return list;
  }, [mockOlder, mockSortedQuestions, mockSortedOffscreen, visibleWaitingInChat, visibleStoppedAgents, waitingProposals, hiddenProposals, proposalUnavailable, mockFocusKey, mockProposalInfo.doneCount]);

  useEffect(() => {
    if (!useMockLayout || !decideTarget.askId) return;
    const target = decideTarget.askId;
    if (mockSortedQuestions.some((r) => r.kind === "decision" && r.id === target)) setMockFocusKey(`decision:${target}`);
    else if (mockSortedQuestions.some((r) => r.kind === "chat" && r.id === target)) setMockFocusKey(`chat:${target}`);
    else if (mockSortedOffscreen.some((o) => o.id === target)) setMockFocusKey(`offscreen:${target}`);
    else if (mockOlder.some((o) => o.id === target)) {
      setMockFocusKey(mockOlderKey(mockOlder.find((o) => o.id === target)!));
      setMockOlderOpen(true);
    }
    else if (target.startsWith("proposal:")) {
      setMockFocusKey("proposals");
      setMockProposalKey(target);
    }
    else if (target.startsWith("attention:")) {
      const aid = target.slice("attention:".length);
      if (visibleWaitingInChat.some((r) => r.item.id === aid)) setMockFocusKey(`agent:${aid}`);
      else if (visibleStoppedAgents.some((r) => r.item.id === aid)) setMockFocusKey(`stopped:${aid}`);
    }
  }, [useMockLayout, decideTarget.askId, decideTarget.seq, mockSortedQuestions, mockSortedOffscreen, mockOlder, visibleWaitingInChat, visibleStoppedAgents]);

  const resolvedMockKey = (mockFocusKey && mockValidKeys.includes(mockFocusKey))
    ? mockFocusKey
    // The open question was just answered: go on to the one after it, not back to the top.
    : (mockNextKeys.find((k) => mockValidKeys.includes(k)) ?? mockValidKeys.find((k) => !mockOlder.some((o) => mockOlderKey(o) === k)) ?? null);

  const selectedMockQuestion = resolvedMockKey?.startsWith("decision:")
    ? mockSortedQuestions.find((r): r is { kind: "decision"; key: string; id: string; ts: number; item: DecisionItem } => r.key === resolvedMockKey && r.kind === "decision") ?? null
    : null;
  const selectedMockOlder = mockOlder.find((o) => mockOlderKey(o) === resolvedMockKey) ?? null;
  const selectedMockChat = resolvedMockKey?.startsWith("chat:")
    ? mockSortedQuestions.find((r): r is { kind: "chat"; key: string; id: string; ts: number; chat: (typeof visibleChatAsks)[number] } => r.key === resolvedMockKey && r.kind === "chat") ?? null
    : null;
  const selectedMockOffscreen = resolvedMockKey?.startsWith("offscreen:")
    ? mockSortedOffscreen.find((o) => `offscreen:${o.id}` === resolvedMockKey) ?? null
    : null;
  const selectedMockAgent = resolvedMockKey?.startsWith("agent:")
    ? visibleWaitingInChat.find((r) => `agent:${r.item.id}` === resolvedMockKey) ?? null
    : null;
  const selectedMockStopped = resolvedMockKey?.startsWith("stopped:")
    ? visibleStoppedAgents.find((r) => `stopped:${r.item.id}` === resolvedMockKey) ?? null
    : null;

  const mockFeatureItem = useMockLayout ? selectedMockQuestion?.item ?? selectedMockOffscreen ?? selectedMockOlder : null;
  const FeatureWatch = useDecideFeatureWatch(useMockLayout);
  const [mockFeature, setMockFeature] = useState<DecideFeatureResult | null>(null);
  // Only the open question's own answer counts; a result for the previous question is never shown.
  const mockLinkedFeature = mockFeatureItem && mockFeature?.itemId === mockFeatureItem.id && mockFeature.squad === mockFeatureItem.squad ? mockFeature : null;

  const activeSingleProject = useMemo(() => {
    const activePills = pills.all.filter((p) => p.active);
    if (pills.all.length > 1 && activePills.length === 1) return activePills[0].squadId.toLowerCase();
    return "__all__";
  }, [pills.all]);

  /** Same per-project numbers as the skin-off pills. Asleep projects are not part of the title's total, so they say "asleep". */
  const mockProjectCount = (p: DecisionFilterPill): number | string => {
    if (isDecideCountDash(decideCounts.total, decideCounts.unreadableCount, countIncomplete)) return "—";
    const raw = p.asleep ? asleepAskCount(p.squadId) : decideCounts.byProject.get(p.squadId.toLowerCase()) ?? 0;
    const projIncomplete = proposalIncompleteTeams.has(p.squadId.toLowerCase()) || proposalLoading || decideCounts.unreadableCount > 0;
    return projIncomplete ? formatDecideCount(raw, decideCounts.unreadableCount, true) : raw;
  };

  const applyMockProjectFilter = (value: string) => {
    if (value === "__all__") {
      updateOverrides(applyAllPreset(pills.all));
      return;
    }
    const next: DecisionFilterOverrides = {};
    for (const p of pills.all) next[p.squadId.toLowerCase()] = p.squadId.toLowerCase() === value.toLowerCase();
    updateOverrides(next);
  };

  const refreshMockProposals = () => {
    void refreshDecisions();
    setLogRev((n) => n + 1);
    setProposalReloadSeq((n) => n + 1);
  };

  const mascotSrc = mockTheme === "light"
    ? "/ui/shell-v2/mascot-coordinator-light.png"
    : "/ui/shell-v2/mascot-coordinator-dark.png";

  const olderReason = (item: DecisionItem) => item.asker?.live === false
    ? "The agent that asked has finished, so this is probably settled. You can still answer or dismiss it."
    : "This has waited more than 3 days, so it may be settled. You can still answer or dismiss it.";

  const renderMockFocusItem = (item: DecisionItem, isOffscreen: boolean) => {
    const rowType = classifyDecisionRow(item);
    const hasOptions = hasDecisionOptions(item);
    const sel = staged[item.id];
    const age = formatMockAge(item.ts, now);
    const place = mockPlace(views, item);
    const askerName = item.asker?.title ? cleanTitle(item.asker.title) : "";
    const goingOut = Boolean(pending?.batch.some((b) => b.id === item.id));
    const leanAlt = resolveLeanAlt(item);
    const hasLean = Boolean(item.lean?.trim());
    const bareUnresolved = hasLean && isUnresolvedBareLean(item);
    const leanStaged = sel?.choice === "lean" || (leanAlt >= 0 && sel?.choice === `alt:${leanAlt}`);
    const leanText = splitOptionText(leanAlt >= 0 ? (item.alts?.[leanAlt] ?? item.lean ?? "") : (item.lean ?? ""));
    const replyValue = sel && sel.choice !== "dismiss" && !(isOffscreen && sel.choice === "reply") ? (sel.text ?? "") : "";
    const typedReply = replyValue.trim();
    const pickFailed = Boolean(rowErrors[item.id]) && !goingOut;
    const where = elsewhere(item.id);
    const groupCount = item.groupSize && item.groupSize > 1 ? item.groupSize : Array.isArray(item.sourceIds) && item.sourceIds.length > 1 ? item.sourceIds.length : 0;
    const askedByChip = formatAskedByChip(item);
    const rationale = getDecisionRationale(item);
    const ifWait = getDecisionIfWait(item);
    const attachment = getDecisionAttachment(item);
    const linkedFeature = mockLinkedFeature;
    const showSide = Boolean(attachment || linkedFeature);
    const leanChoice: StagedChoice = leanAlt >= 0 ? { choice: `alt:${leanAlt}` } : { choice: "lean" };
    const savedPick: StagedChoice | null =
      sel && sel.choice !== "reply" && sel.choice !== "dismiss"
        ? (sel.choice === "not"
            ? (rowType === "yesno" ? sel : null)
            : sel.choice === "lean"
              ? (hasLean ? sel : null)
              : (item.alts?.[Number(sel.choice.slice(4))]?.trim() ? sel : null))
        : null;
    const otherPickStaged = Boolean(savedPick && !leanStaged);
    const primaryChoice: StagedChoice = otherPickStaged && savedPick
      ? { choice: savedPick.choice }
      : leanChoice;
    const pickedRaw = primaryChoice.choice === "not"
      ? notChoiceLabel(item)
      : primaryChoice.choice === "lean"
        ? (item.lean ?? "")
        : (item.alts?.[Number(primaryChoice.choice.slice(4))] ?? "");
    const pickedText = splitOptionText(pickedRaw);
    const pickedLabel = pickedText.label || primaryChoice.choice;
    const primaryLabel = otherPickStaged
      ? (pickFailed
          ? `Send again: ${pickedLabel}`
          : typedReply
            ? `Send ${pickedLabel} and your note`
            : `Send ${pickedLabel}`)
      : (leanStaged && pickFailed
          ? "Send again"
          : typedReply
            ? "Go with this and your note"
            : "Go with this");
    const nonLeanAlts = (item.alts ?? [])
      .map((alt, idx) => ({ alt, idx }))
      .filter(({ alt, idx }) => alt.trim().length > 0 && idx !== leanAlt);

    return (
      <article
        key={item.id}
        tabIndex={-1}
        id={`${DECISION_CARD_ID_PREFIX}${item.id}`}
        className="bdd-mock-focus-card"
        data-ask-id={item.id}
        data-targeted={targetedAskId === item.id || undefined}
        data-testid={`${DECISION_CARD_ID_PREFIX}${item.id}`}
        data-row-type={isOffscreen ? "offscreen" : rowType}
      >
        <div className={`bdd-mock-focus-grid${showSide ? "" : " is-single"}`}>
          <div className="bdd-mock-focus-main">
            <div className="bdd-mock-focus-meta">
              <span>{[place, askerName ? `asked by ${askerName}` : "", age ? `waiting ${age}` : ""].filter(Boolean).join(", ")}</span>
              {groupCount > 0 && <span className="boring-decision-grouped" title={askedByChip?.title}>{`Answers ${groupCount} matching questions at once`}</span>}
            </div>
            <h2 className="bdd-mock-focus-title">
              {cardTypeLabel(item.cardType) && <span className="boring-decision-type-badge" data-testid="decision-type-badge">{cardTypeLabel(item.cardType)} </span>}
              <AskText text={item.ask} />
            </h2>
            <DecisionSlotUpdate item={item} />
            <CardPayloadLine cardType={item.cardType} payload={item.payload} className="boring-decision-payload" testId="decision-payload" />
            {item.decides && (
              <p className="bdd-mock-decides">
                <strong>What it decides:</strong> <AskText text={item.decides} />
              </p>
            )}
            {item.inferred && <p className="bdd-mock-hint" data-testid={`boring-decision-inferred-${item.id}`}>The choices below were read out of the agent&apos;s message. Show source has its own words.</p>}
            {item.older && <p className="bdd-mock-hint" data-testid={`decide-mock-older-note-${item.id}`}>{olderReason(item)}</p>}
            <div className="mock-rule" aria-hidden="true" />
            {goingOut && pending ? (
              <div className="bdd-mock-lean-box is-staged" data-testid={`decide-mock-going-${item.id}`}>
                <div className="bdd-mock-lean-content">
                  <span className="bdd-mock-lean-title">{sel?.choice === "dismiss" ? "Dismissing this question" : `Your answer: ${answerWords(item, sel) || "sent as typed"}`}</span>
                  <p className="bdd-mock-lean-rationale">
                    {sel?.choice === "dismiss" ? `It closes in ${pending.remainingSec}s. The agent is not told.` : `Goes to ${askerName || "the agent that asked"} in ${pending.remainingSec}s.`}
                  </p>
                  <div className="bdd-mock-lean-actions">
                    <button
                      type="button"
                      className="mock-b2"
                      data-testid={`decide-mock-undo-${item.id}`}
                      aria-label={`Undo answer to: ${item.ask}`}
                      title={pending.batch.length > 1 ? `Undo only: ${item.ask}` : undefined}
                      onClick={() => undoOne(item.id)}
                    >
                      {singleUndoLabel(item.ask, pending.batch.length)}
                    </button>
                  </div>
                </div>
              </div>
            ) : where ? (
              <AnswerJumpRow item={item} where={where} staged={Boolean(sel)} sendingNow={locked.has(item.id)} undoNow={undoable.has(item.id)} rowType={isOffscreen ? "offscreen" : rowType} />
            ) : rowType === "action" && !isOffscreen ? (
              canAnswer ? <OwnerActionCard plain={plainWords} views={views} item={item} slideConfirm={slideConfirm} onSweep={(result) => {
                setSweepResult(result);
                setCatchUpResult(null);
                setWaiverResult(null);
                setLogRev((n) => n + 1);
                void refreshDecisions();
              }} onCatchUp={(result) => {
                setCatchUpResult(result);
                setSweepResult(null);
                setWaiverResult(null);
                setLogRev((n) => n + 1);
                void refreshDecisions();
              }} onWaiver={(result) => {
                setWaiverResult(result);
                setSweepResult(null);
                setCatchUpResult(null);
                setLogRev((n) => n + 1);
                void refreshDecisions();
              }} /> : null
            ) : isOffscreen ? (
              <>
                {canAnswer && (
                  <div className="bdd-mock-lean-actions">
                    <button
                      type="button"
                      className="mock-b1"
                      data-testid={`boring-decision-done-${item.id}`}
                      disabled={busy(item.id)}
                      onClick={() => answerNow(item, { choice: "reply", text: DONE_OFFSCREEN_TEXT })}
                    >
                      Mark done
                    </button>
                    <button
                      type="button"
                      className="mock-t"
                      data-testid={`boring-decision-dismiss-${item.id}`}
                      disabled={busy(item.id)}
                      onClick={() => answerNow(item, { choice: "dismiss" })}
                    >
                      Dismiss
                    </button>
                  </div>
                )}
                <SourceDisclosure
                  item={item}
                  open={Boolean(sourceOpen[item.id])}
                  onToggle={() => setSourceOpen((cur) => ({ ...cur, [item.id]: !cur[item.id] }))}
                />
              </>
            ) : (
              <>
                {canAnswer && hasLean && !bareUnresolved && !item.buttonOnly && (
                  <div className={`bdd-mock-lean-box${leanStaged || otherPickStaged ? " is-staged" : ""}`} data-testid={`decide-mock-lean-box-${item.id}`}>
                    <img className="bdd-mock-mascot" src={mascotSrc} alt="" width={64} height={64} />
                    <div className="bdd-mock-lean-content">
                      <span className="bdd-mock-lean-kicker mock-px">{otherPickStaged ? (pickFailed ? "Not sent yet" : "Your saved pick") : "I'd pick this"}</span>
                      <span className="bdd-mock-lean-title"><AskText text={otherPickStaged ? pickedLabel : leanText.label} /></span>
                      {(otherPickStaged ? pickedText.detail : leanText.detail) && <p className="bdd-mock-lean-rationale"><AskText text={otherPickStaged ? pickedText.detail : leanText.detail} /></p>}
                      {!otherPickStaged && rationale && <p className="bdd-mock-lean-rationale">{rationale}</p>}
                      <div className="bdd-mock-lean-actions">
                        <button
                          type="button"
                          className="mock-b1"
                          data-testid={otherPickStaged ? `decide-mock-send-saved-${item.id}` : (leanAlt >= 0 ? `boring-decision-alt-${item.id}-${leanAlt}` : `boring-decision-lean-${item.id}`)}
                          aria-pressed={otherPickStaged || leanStaged}
                          disabled={busy(item.id)}
                          onClick={() => answerNow(item, primaryChoice)}
                        >
                          {primaryLabel}
                        </button>
                      </div>
                    </div>
                  </div>
                )}
                {canAnswer && bareUnresolved && (
                  <div className="bdd-mock-alts">
                    <button
                      type="button"
                      className={`bdd-mock-alt-btn${leanStaged ? " is-staged" : ""}`}
                      data-testid={`boring-decision-lean-${item.id}`}
                      aria-pressed={leanStaged}
                      disabled={busy(item.id)}
                      onClick={() => answerNow(item, { choice: "lean" })}
                    >
                      <span className="bdd-mock-alt-name">{`${leanStaged ? "✓ " : ""}The agent's pick: ${item.lean}`}</span>
                      <span className="bdd-mock-q-sub">{`The agent did not say what this stands for.${hasSourceDisclosure(item) ? " Show source has its message." : ""}`}</span>
                    </button>
                  </div>
                )}
                {canAnswer && (!hasLean || item.buttonOnly) && hasOptions && (
                  <p className="bdd-mock-hint">{item.buttonOnly ? "Pick an option directly on this card." : "The agent did not recommend an option. Tap one to answer."}</p>
                )}
                {canAnswer && (nonLeanAlts.length > 0 || (otherPickStaged && hasLean && !bareUnresolved && !item.buttonOnly) || (item.buttonOnly && hasLean && !bareUnresolved)) && (
                  <div className="bdd-mock-alts" role="group" aria-label={`Alternatives for ${item.ask}`}>
                    {otherPickStaged && hasLean && !bareUnresolved && !item.buttonOnly && (
                      <button
                        type="button"
                        className="bdd-mock-alt-btn"
                        data-testid={leanAlt >= 0 ? `boring-decision-alt-${item.id}-${leanAlt}` : `boring-decision-lean-${item.id}`}
                        aria-pressed={false}
                        disabled={busy(item.id)}
                        onClick={() => answerNow(item, leanChoice)}
                      >
                        <span className="bdd-mock-alt-name"><AskText text={leanText.label} /></span>
                        <span className="bdd-mock-q-sub">{leanText.detail ? `Agent's pick · ${leanText.detail}` : "Agent's pick"}</span>
                      </button>
                    )}
                    {nonLeanAlts.map(({ alt, idx }) => {
                      const key = `alt:${idx}` as const;
                      const isPicked = sel?.choice === key;
                      const { label, detail } = splitOptionText(alt);
                      return (
                        <button
                          key={key}
                          type="button"
                          className={`bdd-mock-alt-btn${isPicked ? " is-staged" : ""}`}
                          data-testid={`boring-decision-alt-${item.id}-${idx}`}
                          aria-pressed={isPicked}
                          disabled={busy(item.id)}
                          onClick={() => answerNow(item, { choice: key })}
                        >
                          <span className="bdd-mock-alt-name">{isPicked ? "✓ " : ""}<AskText text={label} /></span>
                          {detail && <span className="bdd-mock-q-sub"><AskText text={detail} /></span>}
                        </button>
                      );
                    })}
                    {item.buttonOnly && hasLean && !bareUnresolved && (
                      <button
                        type="button"
                        className={`bdd-mock-alt-btn${leanStaged ? " is-staged" : ""}`}
                        data-testid={leanAlt >= 0 ? `boring-decision-alt-${item.id}-${leanAlt}` : `boring-decision-lean-${item.id}`}
                        aria-pressed={leanStaged}
                        disabled={busy(item.id)}
                        onClick={() => answerNow(item, leanChoice)}
                      >
                        <span className="bdd-mock-alt-name">{leanStaged ? "✓ " : ""}<AskText text={leanText.label} /></span>
                        {leanText.detail && <span className="bdd-mock-q-sub"><AskText text={leanText.detail} /></span>}
                      </button>
                    )}
                  </div>
                )}
                {canAnswer && !item.buttonOnly && (
                  <div className="bdd-mock-reply-row">
                    <input
                      type="text"
                      className="boring-decision-input"
                      data-testid={`boring-decision-input-${item.id}`}
                      aria-label={`Answer for ${item.ask}`}
                      placeholder={hasOptions ? "Add a note or reply…" : "One-line answer…"}
                      disabled={busy(item.id)}
                      value={replyValue}
                      onChange={(e) => setReplyText(item.id, e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key !== "Enter" || e.nativeEvent.isComposing || !typedReply) return;
                        e.preventDefault();
                        answerNow(item, { choice: "reply", text: typedReply });
                      }}
                    />
                    {typedReply && (
                      <button type="button" className="mock-b2" data-testid={`decide-mock-reply-send-${item.id}`} disabled={busy(item.id)} onClick={() => answerNow(item, { choice: "reply", text: typedReply })}>
                        {hasOptions ? "Send only this" : "Send"}
                      </button>
                    )}
                  </div>
                )}
                <div className="bdd-mock-links">
                  {canAnswer && rowType === "yesno" && (
                    <button
                      type="button"
                      className={`mock-t${sel?.choice === "not" ? " is-staged" : ""}`}
                      data-testid={`boring-decision-not-${item.id}`}
                      aria-pressed={sel?.choice === "not"}
                      disabled={busy(item.id)}
                      onClick={() => answerNow(item, { choice: "not" })}
                    >
                      {`${sel?.choice === "not" ? "✓ " : ""}${decisionOptionCount(item) >= 2 ? "None of these" : "Not that"}`}
                    </button>
                  )}
                  {canAnswer && (
                    <button
                      type="button"
                      className="mock-t"
                      data-testid={`boring-decision-dismiss-${item.id}`}
                      disabled={busy(item.id)}
                      onClick={() => answerNow(item, { choice: "dismiss" })}
                    >
                      Dismiss
                    </button>
                  )}
                  {item.kind === "answer" && item.asker?.live && onOpenAgent && (
                    <button type="button" className="mock-t" data-testid={`boring-decision-open-chat-${item.id}`} onClick={() => openAskChat(item)}>
                      Open chat
                    </button>
                  )}
                  <SourceDisclosure
                    item={item}
                    open={Boolean(sourceOpen[item.id])}
                    onToggle={() => setSourceOpen((cur) => ({ ...cur, [item.id]: !cur[item.id] }))}
                  />
                </div>
                {canAnswer && (
                  <p className="bdd-mock-hint">
                    {rowType === "yesno" ? `${decisionOptionCount(item) >= 2 ? "None of these" : "Not that"} tells the agent no. ` : ""}Dismiss closes the question without telling the agent.
                  </p>
                )}
                {ifWait && (
                  <p className="bdd-mock-if-wait">
                    <strong>If you wait:</strong> {ifWait}
                  </p>
                )}
              </>
            )}
            {locked.has(item.id) && !pending && !sending && (
              <div className="boring-decision-staged-mark" data-testid={`boring-decision-locked-${item.id}`}>
                {undoable.has(item.id) ? "Being sent · Undo is in the other Send bar" : "Being sent…"}
              </div>
            )}
            {rowErrors[item.id] && (
              <div className="boring-decision-row-err" role="alert">
                {plainAnswerError(rowErrors[item.id])}
              </div>
            )}
          </div>
          {showSide && (
            <aside className="bdd-mock-focus-side">
              {attachment && (
                <section className="bdd-mock-side-block" data-testid="decide-mock-see-it">
                  <div className="bdd-mock-section-head">
                    <h3 className="bdd-mock-section-title">See it</h3>
                    <div className="mock-rule" aria-hidden="true" />
                  </div>
                  <div className="bdd-mock-see-well">
                    <img className="bdd-mock-see-img" src={attachment.url} alt={attachment.caption || `Attachment for ${item.ask}`} />
                  </div>
                  <div className="bdd-mock-see-foot">
                    <span className="bdd-mock-see-caption">{attachment.caption || ""}</span>
                    <a
                      className="mock-b2"
                      href={attachment.url}
                      target="_blank"
                      rel="noreferrer noopener"
                      data-testid="decide-mock-see-it-open"
                    >
                      {attachment.label || "Open"}
                    </a>
                  </div>
                </section>
              )}
              {linkedFeature && (
                <section className="bdd-mock-side-block" data-testid="decide-mock-feature">
                  <div className="bdd-mock-section-head">
                    <h3 className="bdd-mock-section-title">The feature</h3>
                    <div className="mock-rule" aria-hidden="true" />
                  </div>
                  {linkedFeature.key && onOpenFeature ? (
                    <button
                      type="button"
                      className="bdd-mock-feature-link"
                      data-testid="decide-mock-feature-link"
                      onClick={() => onOpenFeature(linkedFeature.key, item.squad)}
                    >
                      {linkedFeature.name}
                    </button>
                  ) : (
                    <span className="bdd-mock-feature-name" data-testid="decide-mock-feature-name">
                      {linkedFeature.name}
                    </span>
                  )}
                  <div className="bdd-mock-stage-bar" role="progressbar" aria-valuemin={1} aria-valuemax={linkedFeature.stages.length} aria-valuenow={linkedFeature.stageIndex + 1} aria-valuetext={linkedFeature.stageLabel}>
                    {linkedFeature.stages.map((label, idx) => (
                      <span
                        key={label}
                        className={`bdd-mock-stage-seg${idx < linkedFeature.stageIndex ? " is-done" : idx === linkedFeature.stageIndex ? " is-current" : ""}`}
                        title={label}
                      />
                    ))}
                  </div>
                  <span className="bdd-mock-stage-label">{linkedFeature.stageLabel}</span>
                </section>
              )}
            </aside>
          )}
        </div>
      </article>
    );
  };

  const handleMoreFoldToggle = (e: React.SyntheticEvent<HTMLDetailsElement>) => {
    const isOpen = e.currentTarget.open;
    const wasOpen = moreOpenRef.current;
    moreOpenRef.current = isOpen;
    if (!wasOpen && isOpen) {
      e.currentTarget.querySelector<HTMLElement>(".boring-decision-more-content > *")?.scrollIntoView?.({ block: "nearest" });
    }
  };

  const { mockAnsweredRows, mockFinishedRows } = useMemo(() => {
    if (!useMockLayout || !doneSlot) return { mockAnsweredRows: [], mockFinishedRows: [] };
    const answered: Array<{ key: string; question: string; answer: string; time: string; title: string; ts: string }> = [];
    const finished: Array<{ key: string; text: string; project: string; time: string; title: string; ts: string }> = [];
    for (const v of views) {
      if (!visibleIds.has(v.team.id.toLowerCase())) continue;
      const entries = logsByTeam[v.team.id] ?? [];
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (!entry || typeof entry.ts !== "string" || typeof entry.text !== "string") continue;
        const tsMs = Date.parse(entry.ts);
        const time = Number.isFinite(tsMs) ? etClock(tsMs) : "";
        const key = `${v.team.id}|${entry.ts}|${entry.agent}|${i}`;
        if (isDecisionAnswerLog(entry)) {
          const { question, answer } = parseMockAnsweredDecision(entry);
          answered.push({ key, question, answer, time, title: formatDecisionAnswerText(entry.text), ts: entry.ts });
        } else if (entry.type === "done") {
          finished.push({ key, text: entry.text, project: v.team.name, time, title: entry.text, ts: entry.ts });
        }
      }
    }
    answered.sort((a, b) => b.ts.localeCompare(a.ts));
    finished.sort((a, b) => b.ts.localeCompare(a.ts));
    return {
      mockAnsweredRows: answered.slice(0, RECENT_DONE_VISIBLE),
      mockFinishedRows: finished.slice(0, RECENT_DONE_VISIBLE),
    };
  }, [useMockLayout, doneSlot, views, visibleIds, logsByTeam]);

  const asleepHiddenScope = (
    <div className={useMockLayout ? "bdd-mock-scope-bar" : "boring-one-decide-scope"} data-testid="decide-asleep-scope">
      <span>
        {asleepInView ? "Heading counts awake projects only" : "Awake projects only"} · {hiddenAsleepSummary} in {anyAsleepShown ? "other " : ""}asleep projects not shown
        {hiddenAsleepOldest ? ` (oldest ${hiddenAsleepOldest.label} ${formatAge(hiddenAsleepOldest.ts, now)})` : ""}
        {!useMockLayout && " · "}
      </span>
      <button type="button" className={useMockLayout ? "mock-t" : "boring-decision-offscreen-link"} data-testid="decide-show-asleep" onClick={() => {
        const firstHidden = hiddenAsleepPills.find((p) => asleepAskCount(p.squadId) > 0) ?? hiddenAsleepPills[0];
        if (firstHidden) setRevealSquad(firstHidden.squadId);
        updateOverrides(applyAllPreset(pills.all));
      }}>Show them</button>
    </div>
  );

  const asleepShownNote = (
    <div className={useMockLayout ? "bdd-mock-scope-bar" : "boring-one-decide-scope"} data-testid="decide-asleep-shown-note">
      <span>
        Showing asleep projects too · heading counts awake projects only
        {!useMockLayout && " · "}
      </span>
      <button type="button" className={useMockLayout ? "mock-t" : "boring-decision-offscreen-link"} data-testid="decide-hide-asleep" onClick={() => {
        const next = { ...overrides };
        for (const p of pills.onHold) delete next[p.squadId.toLowerCase()];
        updateOverrides(next);
      }}>Hide asleep</button>
    </div>
  );

  const askGoneAlert = (
    <div className={useMockLayout ? "bdd-mock-scope-bar" : "boring-decision-alert"} role="status" data-testid="decide-ask-gone-notice">
      <span>That ask was already answered or closed.</span>
      <button type="button" className={useMockLayout ? "mock-t" : "boring-decision-pill-preset"} data-testid="decide-ask-gone-close" onClick={() => {
        setAskGoneNotice(false);
        clearDecideTarget();
      }}>Close</button>
    </div>
  );

  const askUnknownAlert = askUnknownNotice ? (
    <div className={useMockLayout ? "bdd-mock-scope-bar" : "boring-decision-alert"} role="status" data-testid="decide-ask-unknown-notice">
      <span>{askUnknownNotice}</span>
      <button type="button" className={useMockLayout ? "mock-t" : "boring-decision-pill-preset"} data-testid="decide-ask-unknown-retry" onClick={() => {
        setProposalReloadSeq((n) => n + 1);
      }}>Retry proposals</button>
      <button type="button" className={useMockLayout ? "mock-t" : "boring-decision-pill-preset"} data-testid="decide-ask-unknown-close" onClick={() => {
        setAskUnknownNotice(null);
        setTargetedAskId(null);
        clearDecideTarget();
      }}>Close</button>
    </div>
  ) : null;

  const loadErrorAlert = (
    <div className={useMockLayout ? "bdd-mock-scope-bar" : "boring-decision-alert err"} role="alert" data-testid="boring-decision-error" title={store.error ?? undefined}>
      <span data-testid="boring-decision-unknown">{unknownCopy(store.everOk ? store.items.length : null)}</span>
      <button type="button" className={useMockLayout ? "mock-t" : "boring-decision-pill-preset"} data-testid="boring-decision-retry" onClick={() => void refreshDecisions()}>Retry</button>
    </div>
  );

  const incompleteCountAlert = (
    <div className={useMockLayout ? "bdd-mock-scope-bar" : "boring-decision-alert"} role="status" data-testid="boring-decision-incomplete">
      <span>Can&apos;t check everything right now. The questions below may be incomplete.</span>
      <button
        type="button"
        className={useMockLayout ? "mock-t" : "boring-decision-pill-preset"}
        data-testid="boring-decision-incomplete-refresh"
        disabled={store.loading}
        onClick={useMockLayout ? refreshMockProposals : () => { void refreshDecisions(); setLogRev((n) => n + 1); }}
      >
        {store.loading ? "Refreshing…" : "Refresh"}
      </button>
    </div>
  );

  const unreadableChatsAlert = (
    <div className={useMockLayout ? "bdd-mock-scope-bar" : "boring-decision-alert"} role="status" data-testid="boring-decision-unreadable">
      <span>{unreadableChatsCopy(decideCounts.unreadableCount)}</span>
      <button
        type="button"
        className={useMockLayout ? "mock-t" : "boring-decision-pill-preset"}
        data-testid="boring-decision-unreadable-refresh"
        disabled={store.loading}
        onClick={useMockLayout ? refreshMockProposals : () => { void refreshDecisions(); setLogRev((n) => n + 1); }}
      >
        {store.loading ? "Refreshing…" : "Refresh"}
      </button>
    </div>
  );

  const emptyStateContent = (
    <div className="boring-decision-empty" data-testid="boring-decision-empty">
      {emptyState.kind === "unknown" ? (
        <>
          <span data-testid="boring-decision-unknown" title={store.error ?? undefined}>{unknownCopy(emptyState.lastKnown)}</span>
          <button type="button" className={useMockLayout ? "mock-b2" : "boring-decision-pill-preset"} data-testid="boring-decision-retry" onClick={() => void refreshDecisions()}>Retry</button>
        </>
      ) : emptyState.kind === "checking" ? (
        <span data-testid="boring-decision-empty-loading">{CHECKING_COPY}</span>
      ) : emptyState.kind === "hidden" ? (
        <>
          <span>
            {`No open decisions in the selected projects (${emptyState.hidden} ${emptyState.hidden === 1 ? "item" : "items"} hidden by the filter).`}
          </span>
          <button
            type="button"
            className={useMockLayout ? "mock-b2" : "boring-decision-pill-preset"}
            data-testid="boring-decision-empty-show-all"
            onClick={() => updateOverrides(applyAllPreset(pills.all))}
          >
            Show all
          </button>
        </>
      ) : proposalStatus === "loading" ? (
        <span data-testid="boring-decision-empty-checking">Checking for proposals…</span>
      ) : proposalStatus === "error" ? (
        <span data-testid="boring-decision-empty-unchecked">{"No open decisions, but we couldn't check proposals."}</span>
      ) : proposalStatus === "incomplete" ? (
        <span data-testid="boring-decision-empty-incomplete">
          {askUnknownNotice ? "No open decisions, and some proposals couldn't be checked." : "No open decisions."}
        </span>
      ) : waitingProposals > 0 || hiddenProposals > 0 ? (
        <span data-testid="boring-decision-empty-proposals">
          {waitingProposals > 0
            ? `${waitingProposals} ${waitingProposals === 1 ? "proposal is" : "proposals are"} waiting ${useMockLayout ? "in the list" : "below"}.`
            : `${hiddenProposals} ${hiddenProposals === 1 ? "proposal is" : "proposals are"} waiting in projects hidden by the filter.`}
        </span>
      ) : blockedWork.length > 0 || blockedWorkUnknown || visibleHeldWork.length > 0 || heldWorkUnknown ? (
        <span data-testid={blockedWork.length > 0 || blockedWorkUnknown ? "boring-decision-empty-blocked" : "boring-decision-empty-held"}>
          {blockedWorkUnknown && blockedWork.length === 0 && visibleHeldWork.length === 0 && !heldWorkUnknown
            ? "No open decisions · Blocked work status unknown."
            : [
              "No open decisions",
              visibleWaitingInChat.length > 0 ? `${visibleWaitingInChat.length} waiting in chat` : "",
              heldWorkUnknown
                ? visibleHeldWork.length > 0 ? `On hold unknown (last known ${visibleHeldWork.length})` : "On hold status unknown"
                : visibleHeldWork.length > 0 ? `${visibleHeldWork.length} on hold` : "",
              blockedWorkUnknown
                ? blockedWork.length > 0 ? `Blocked work unknown (last known ${blockedWork.length})` : "Blocked work status unknown"
                : blockedWork.length > 0 ? `${blockedWork.length} blocked ${blockedWork.length === 1 ? "item" : "items"}` : "",
            ].filter(Boolean).join(" · ") + (useMockLayout ? " in the list." : " below.")}
        </span>
      ) : visibleWaitingInChat.length > 0 ? (
        <span data-testid="boring-decision-empty-waiting">
          {`No open decisions · ${visibleWaitingInChat.length} waiting in chat ${useMockLayout ? "in the list" : "below"}.`}
        </span>
      ) : (
        "No open decisions right now. Lanes are running on their own."
      )}
    </div>
  );

  const proposalsWaitingNode = (
    <BoringProposalsWaiting teamIds={views.map((v) => v.team.id)} visibleIds={visibleIds}
      targetedAskId={targetedAskId}
      hideIncompleteNotice={Boolean(askUnknownNotice)}
      reloadSeq={proposalReloadSeq}
      onShowHidden={() => updateOverrides(applyAllPreset(pills.all))}
      onWaitingChange={useMockLayout ? handleMockProposalsChange : undefined}
      laneNameOf={(teamId, laneId) => views.find((v) => v.team.id.toLowerCase() === teamId.toLowerCase())?.team.lanes?.find((l) => l.id === laneId || l.id.toLowerCase() === laneId.toLowerCase())?.name ?? laneId}
      nameOf={(id) => views.find((v) => v.team.id === id)?.team.name ?? id} />
  );

  const waitingInChatSection = (
    <section className={useMockLayout ? "bdd-mock-subgroup" : "boring-decision-offscreen"} data-testid="decide-waiting-in-chat" aria-label="Waiting in chat">
      {!useMockLayout && (
        <>
          <div className="boring-decision-section-head">
            <h2 className="boring-decision-section-title">Waiting in chat</h2>
            <span className="boring-decision-section-meta" data-testid="decide-waiting-in-chat-count">{visibleWaitingInChat.length}</span>
          </div>
          <p className="boring-decision-section-meta" data-testid="decide-waiting-in-chat-note">
            Not counted above · answer in that worker&apos;s chat.
          </p>
        </>
      )}
      <div className={useMockLayout ? "bdd-mock-sublist" : "boring-decision-offscreen-list"}>
        {(waitingAllOpen ? visibleWaitingInChat : visibleWaitingInChat.slice(0, WAITING_IN_CHAT_VISIBLE)).map((row) => {
          const askId = `attention:${row.item.id}`;
          const mockKey = `agent:${row.item.id}`;
          const mockSelected = useMockLayout && resolvedMockKey === mockKey;
          const quick = canQuickPermit(row);
          const busyPerm = permBusyId === row.item.id;
          return (
            <div key={askId} id={`${DECISION_CARD_ID_PREFIX}${askId}`} tabIndex={-1}
              className={useMockLayout
                ? `mock-row bdd-mock-q-row is-agent bdd-mock-list-row${mockSelected ? " is-selected" : ""}${targetedAskId === askId ? " is-flash" : ""}`
                : `boring-decision-offscreen-row is-neutral${targetedAskId === askId ? " is-flash" : ""}`}
              data-ask-id={askId} data-lane-id={row.member.laneId ?? undefined}
              data-targeted={targetedAskId === askId || undefined}
              data-testid={`decide-waiting-in-chat-${row.item.id}`} data-row-type="waiting-in-chat">
              {useMockLayout ? (
                <button type="button" className="bdd-mock-row-main" aria-current={mockSelected ? "true" : undefined}
                  title={[needsYouReason(row.item), [row.project, row.lane].filter(Boolean).join(", ")].filter(Boolean).join("\n")}
                  onClick={() => setMockFocusKey(mockKey)}>
                  <span className="bdd-mock-dot" aria-hidden="true" />
                  <span className="bdd-mock-q-body">
                    <span className="bdd-mock-q-title">{row.who}</span>
                    <span className="bdd-mock-q-sub boring-decision-decides">{needsYouReason(row.item)}</span>
                  </span>
                </button>
              ) : (
                <div className="boring-decision-offscreen-main">
                  <div className="boring-decision-card-meta">
                    <span className="boring-decision-offscreen-squad">{row.project}</span>
                    <span className="boring-decision-lane-pill">{row.lane}</span>
                    {row.age && <span className="boring-decision-age">{row.age}</span>}
                  </div>
                  <div className="boring-decision-ask">{row.who}</div>
                  <div className="boring-decision-decides">{needsYouReason(row.item)}</div>
                </div>
              )}
              <div className={useMockLayout ? "boring-decision-offscreen-actions bdd-mock-row-actions" : "boring-decision-offscreen-actions"}>
                {useMockLayout && canAnswer && quick && (
                  <>
                    <button
                      type="button"
                      className="bdd-mock-q-perm-btn"
                      data-testid={`decide-mock-allow-${row.item.id}`}
                      disabled={busyPerm}
                      onClick={() => answerPermissionRow(row, "allow")}
                    >
                      Allow
                    </button>
                    <button
                      type="button"
                      className="bdd-mock-q-perm-btn"
                      data-testid={`decide-mock-deny-${row.item.id}`}
                      disabled={busyPerm}
                      onClick={() => answerPermissionRow(row, "deny")}
                    >
                      Deny
                    </button>
                  </>
                )}
                {/* The mock row opens its card on the right, which carries Open chat. */}
                {!useMockLayout && (
                  <button type="button" className="boring-decision-choice"
                    onClick={() => (onOpenNeedsRow ? openNeedsYouRow(row, onOpenNeedsRow) : onOpenAgent?.(row.view, row.item.agent.id))}>
                    Open chat
                  </button>
                )}
              </div>
              {useMockLayout && row.age && <span className="bdd-mock-q-age boring-decision-age">{row.age.replace(/\s+ago$/i, "")}</span>}
            </div>
          );
        })}
      </div>
      {visibleWaitingInChat.length > WAITING_IN_CHAT_VISIBLE && (
        <button
          type="button"
          className={useMockLayout ? "mock-t bdd-mock-more-btn" : "boring-idle-toggle"}
          data-testid="decide-waiting-in-chat-more"
          aria-expanded={waitingAllOpen}
          onClick={() => setWaitingAllOpen((v) => !v)}
        >
          {waitingAllOpen ? "Show fewer" : `Show ${visibleWaitingInChat.length - WAITING_IN_CHAT_VISIBLE} more`}
        </button>
      )}
    </section>
  );

  // Mock: the note shares the heading line, so a held row and its open confirmation fit the column.
  const heldWorkNote = (
    <p className={useMockLayout ? "bdd-mock-q-note" : "boring-decision-section-meta"} data-testid="decide-held-work-note">
      {renderHeldResume
        ? useMockLayout ? "Not counted above" : "Not counted above · resume to let this work run again."
        : useMockLayout ? "Not counted above · open the lane to resume" : "Not counted above · open the lane to resume this work."}
    </p>
  );
  const heldWorkSection = (
    <section ref={heldSectionRef} className={useMockLayout ? "bdd-mock-q-group bdd-mock-work-group" : "boring-decision-offscreen"} data-testid="decide-held-work" aria-label="On hold">
      <div className={useMockLayout ? "bdd-mock-q-heading-row" : "boring-decision-section-head"}>
        <h2 ref={heldHeadingRef} tabIndex={-1} className={useMockLayout ? "bdd-mock-q-heading mock-px" : "boring-decision-section-title"}>On hold</h2>
        <span className={useMockLayout ? "bdd-mock-q-num mock-px" : "boring-decision-section-meta"} data-testid="decide-held-work-count">
          {heldWorkUnknown ? (visibleHeldWork.length ? `last known ${visibleHeldWork.length}` : "— unknown") : visibleHeldWork.length}
        </span>
        {useMockLayout && heldWorkNote}
      </div>
      {!useMockLayout && heldWorkNote}
      {visibleHeldWork.length > 0 ? (
        <>
          <div className={useMockLayout ? "bdd-mock-sublist" : "boring-decision-offscreen-list"}>
            {(heldAllOpen ? visibleHeldWork : visibleHeldWork.slice(0, HELD_WORK_VISIBLE)).map((need) => (
              <div key={need.id} id={`${DECISION_CARD_ID_PREFIX}${need.id}`} tabIndex={-1}
                className={useMockLayout
                  ? `mock-row bdd-mock-q-row bdd-mock-work-row${targetedAskId === need.id ? " is-flash" : ""}`
                  : `boring-decision-offscreen-row is-neutral${targetedAskId === need.id ? " is-flash" : ""}`}
                data-ask-id={need.id} data-need-id={need.id} data-targeted={targetedAskId === need.id || undefined}
                data-testid={`decide-held-${need.id}`} data-row-type="held">
                <div className="boring-decision-offscreen-main">
                  <div className={useMockLayout ? "bdd-mock-work-meta" : "boring-decision-card-meta"}>
                    <span className={useMockLayout ? "bdd-mock-q-sub" : "boring-decision-offscreen-squad"}>{need.projectName || "On hold"}</span>
                    <span className={useMockLayout ? "bdd-mock-q-sub" : "boring-decision-lane-pill"}>{need.laneName}</span>
                    {need.since && <span className={useMockLayout ? "bdd-mock-q-age boring-decision-age" : "boring-decision-age"}>{formatAge(need.since, now)}</span>}
                  </div>
                  <div className={useMockLayout ? "boring-decision-ask bdd-mock-q-title" : "boring-decision-ask"}>{need.title}</div>
                  {need.reason && <div className={useMockLayout ? "boring-decision-decides bdd-mock-q-sub" : "boring-decision-decides"}>{need.reason}</div>}
                </div>
                <div className={useMockLayout ? "boring-decision-offscreen-actions bdd-mock-work-actions" : "boring-decision-offscreen-actions"} onClickCapture={(e) => {
                  if (!(e.target instanceof Element) || !e.target.closest('[data-testid="shell-v2-lift-yes"]')) return;
                  const idx = visibleHeldWork.findIndex((h) => h.id === need.id);
                  if (idx < 0) return;
                  pendingResumeRef.current = {
                    id: need.id,
                    nextIds: visibleHeldWork.slice(idx + 1).map((h) => h.id),
                    prevIds: visibleHeldWork.slice(0, idx).reverse().map((h) => h.id),
                  };
                }}>
                  {renderHeldResume && need.workId ? renderHeldResume(need) : (
                    <button type="button" className={useMockLayout ? "bdd-mock-q-perm-btn" : "boring-decision-choice"} onClick={() => onOpenLane?.(need.laneId, need.projectId)}>Open lane</button>
                  )}
                </div>
              </div>
            ))}
          </div>
          {visibleHeldWork.length > HELD_WORK_VISIBLE && (
            <button
              type="button"
              className={useMockLayout ? "mock-t bdd-mock-more-btn" : "boring-idle-toggle"}
              data-testid="decide-held-work-more"
              aria-expanded={heldAllOpen}
              onClick={() => setHeldAllOpen((v) => !v)}
            >
              {heldAllOpen ? "Show fewer" : `Show ${visibleHeldWork.length - HELD_WORK_VISIBLE} more`}
            </button>
          )}
        </>
      ) : (
        <div className={useMockLayout ? "bdd-mock-q-empty" : "boring-decision-empty"} data-testid="decide-held-work-unknown">
          Status unknown: cannot tell what work is on hold.
        </div>
      )}
    </section>
  );

  const blockedWorkSection = (
    <section className={useMockLayout ? "bdd-mock-q-group bdd-mock-work-group" : "boring-decision-offscreen"} data-testid="decide-blocked-work" aria-label="Blocked work">
      <div className={useMockLayout ? "bdd-mock-q-heading-row" : "boring-decision-section-head"}>
        <h2 className={useMockLayout ? "bdd-mock-q-heading mock-px" : "boring-decision-section-title"}>Blocked work</h2>
        <span className={useMockLayout ? "bdd-mock-q-num mock-px" : "boring-decision-section-meta"} data-testid="decide-blocked-work-count">
          {blockedWorkUnknown ? (blockedWork.length ? `last known ${blockedWork.length}` : "— unknown") : blockedWork.length}
        </span>
      </div>
      <p className={useMockLayout ? "bdd-mock-q-note" : "boring-decision-section-meta"} data-testid="decide-blocked-work-note">
        Nothing to answer here. This work cannot go on yet.
      </p>
      {blockedWork.length > 0 ? (
        <>
          <div className={useMockLayout ? "bdd-mock-sublist" : "boring-decision-offscreen-list"}>
            {(blockedAllOpen ? blockedWork : blockedWork.slice(0, BLOCKED_WORK_VISIBLE)).map((need) => {
              const words = plainBlockedWork(need);
              return (
              <div key={need.id} id={`${DECISION_CARD_ID_PREFIX}${need.id}`} tabIndex={-1}
                className={useMockLayout
                  ? `mock-row bdd-mock-q-row bdd-mock-work-row${targetedAskId === need.id ? " is-flash" : ""}`
                  : `boring-decision-offscreen-row is-neutral${targetedAskId === need.id ? " is-flash" : ""}`}
                data-ask-id={need.id} data-need-id={need.id} data-targeted={targetedAskId === need.id || undefined}
                data-testid={`decide-blocked-${need.id}`} data-row-type="blocked">
                <div className="boring-decision-offscreen-main">
                  <div className={useMockLayout ? "bdd-mock-work-meta" : "boring-decision-card-meta"}>
                    <span className={useMockLayout ? "bdd-mock-q-sub" : "boring-decision-offscreen-squad"}>{mockPlace(views, { squad: need.projectId ?? "", squadName: need.projectName, lane: need.laneId }) || "Project unknown"}</span>
                  </div>
                  <div className={useMockLayout ? "boring-decision-ask bdd-mock-q-title" : "boring-decision-ask"}>{words.title}</div>
                  <div className={useMockLayout ? "boring-decision-decides bdd-mock-q-sub" : "boring-decision-decides"}>{words.why}</div>
                  <FullText label="Show the full text" lines={blockedWorkFullText(need)} testId="decide-blocked-full" />
                </div>
                <div className={useMockLayout ? "boring-decision-offscreen-actions bdd-mock-work-actions" : "boring-decision-offscreen-actions"}>
                  <button type="button" className={useMockLayout ? "bdd-mock-q-perm-btn" : "boring-decision-choice"} onClick={() => onOpenLane?.(need.laneId, need.projectId)} aria-label={`Open ${words.title}`}>Open</button>
                </div>
              </div>
              );
            })}
          </div>
          {blockedWork.length > BLOCKED_WORK_VISIBLE && (
            <button
              type="button"
              className={useMockLayout ? "mock-t bdd-mock-more-btn" : "boring-idle-toggle"}
              data-testid="decide-blocked-work-more"
              aria-expanded={blockedAllOpen}
              onClick={() => setBlockedAllOpen((v) => !v)}
            >
              {blockedAllOpen ? "Show fewer" : `Show ${blockedWork.length - BLOCKED_WORK_VISIBLE} more`}
            </button>
          )}
        </>
      ) : (
        <div className={useMockLayout ? "bdd-mock-q-empty" : "boring-decision-empty"} data-testid="decide-blocked-work-unknown">
          Status unknown: cannot tell what work is blocked.
        </div>
      )}
    </section>
  );

  const stoppedAgentsSection = (
    <details
      className={useMockLayout ? "bdd-mock-stopped-fold" : "boring-decision-stopped-fold"}
      data-testid="decide-stopped-agents"
      open={useMockLayout ? mockStoppedOpen : stoppedOpen}
      onToggle={(e) => (useMockLayout ? setMockStoppedOpen(e.currentTarget.open) : setStoppedOpen(e.currentTarget.open))}
    >
      <summary className={useMockLayout ? "bdd-mock-stopped-summary" : "boring-decision-stopped-summary"}>
        <span className={useMockLayout ? "bdd-mock-dot is-err" : "boring-decision-dot st-error"} aria-hidden="true" />
        <span>{visibleStoppedAgents.length} {visibleStoppedAgents.length === 1 ? "agent" : "agents"} stopped with an error</span>
        <span className={useMockLayout ? "bdd-mock-stopped-meta" : "boring-decision-stopped-meta"}>
          {useMockLayout
            ? stoppedOldestSince ? `oldest ${formatAge(stoppedOldestSince, now)}` : ""
            : `not counted${stoppedOldestSince ? ` · oldest ${formatAge(stoppedOldestSince, now)}` : ""} · Open`}
        </span>
      </summary>
      <ul className={useMockLayout ? "bdd-mock-sublist" : "boring-decision-stopped-list"}>
        {visibleStoppedAgents.map((row) => {
          const askId = `attention:${row.item.id}`;
          const mockKey = `stopped:${row.item.id}`;
          const mockSelected = useMockLayout && resolvedMockKey === mockKey;
          return (
            <li key={row.item.id} className={useMockLayout ? "bdd-mock-stopped-item" : "boring-decision-stopped-item"}>
              <button
                type="button"
                className={useMockLayout ? `mock-row bdd-mock-q-row is-agent boring-decision-stopped-link${mockSelected ? " is-selected" : ""}` : "boring-decision-stopped-link"}
                data-ask-id={askId}
                data-targeted={targetedAskId === askId || undefined}
                data-testid={useMockLayout ? `decide-mock-stopped-${row.item.id}` : undefined}
                aria-current={mockSelected ? "true" : undefined}
                onClick={() => {
                  if (useMockLayout) {
                    setMockFocusKey(mockKey);
                  } else if (onOpenNeedsRow) {
                    openNeedsYouRow(row, onOpenNeedsRow);
                  } else {
                    onOpenAgent?.(row.view, row.item.agent.id);
                  }
                }}
              >
                {useMockLayout ? (
                  <>
                    <span className="bdd-mock-dot is-err" aria-hidden="true" />
                    <span className="bdd-mock-q-body">
                      <span className="bdd-mock-q-title">{plainWho(row.who)}</span>
                      <span className="bdd-mock-q-sub boring-decision-stopped-reason">{plainStopReason(row.item.reason)}</span>
                    </span>
                    {row.age && <span className="bdd-mock-q-age">{row.age.replace(/\s+ago$/i, "")}</span>}
                  </>
                ) : (
                  <>
                    <span className="boring-decision-stopped-who">{row.project} › {row.lane} · {row.who}</span>
                    <span className="boring-decision-stopped-reason">{row.item.reason}</span>
                    {row.age && <span className="boring-decision-age">{row.age}</span>}
                  </>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </details>
  );

  // Held and blocked work sits below the mock's three groups, so a pinned line of counts keeps every group in view or one press away.
  const queueMark = (id: string) => locked.has(id)
    ? <span className="bdd-mock-q-staged">✓ Answered</span>
    : staged[id] ? <span className="bdd-mock-q-staged">Not sent yet</span> : null;
  const mockJumps = [
    { testId: "decide-mock-questions", label: "Questions", count: mockSortedQuestions.length + mockSortedOffscreen.length as number | string, show: true },
    { testId: "decide-mock-agents-waiting", label: "Agents", count: visibleWaitingInChat.length + visibleStoppedAgents.length, show: visibleWaitingInChat.length + visibleStoppedAgents.length > 0 },
    { testId: "decide-mock-proposals-group", label: "Proposals", count: formatDecideCount(waitingProposals, 0, proposalUnavailable), show: waitingProposals > 0 || hiddenProposals > 0 || proposalUnavailable },
    { testId: "decide-held-work", label: "On hold", count: heldWorkUnknown && !visibleHeldWork.length ? "—" : visibleHeldWork.length, show: visibleHeldWork.length > 0 || heldWorkUnknown },
    { testId: "decide-blocked-work", label: "Blocked", count: blockedWorkUnknown && !blockedWork.length ? "—" : blockedWork.length, show: blockedWork.length > 0 || blockedWorkUnknown },
  ].filter((j) => j.show);
  const jumpToMockGroup = (from: HTMLElement, testId: string) => {
    const heading = from.closest(".bdd-mock-queue")?.querySelector<HTMLElement>(`[data-testid="${testId}"] h2`);
    if (!heading) return;
    heading.tabIndex = -1;
    // The pinned line wraps when the column is narrow; the heading must land below all of it.
    const pinned = from.closest<HTMLElement>(".bdd-mock-jumps")?.offsetHeight;
    if (pinned) heading.style.scrollMarginTop = `${pinned + 10}px`;
    heading.focus({ preventScroll: true });
    heading.scrollIntoView?.({ block: "start" });
  };

  const countDash = isDecideCountDash(decideCounts.total, decideCounts.unreadableCount, countIncomplete);
  const mockRampTitle = projectsError
    ? "Decide: couldn't load projects"
    : countDash
      ? proposalLoading && !proposalUnavailable && decideCounts.unreadableCount === 0 && decideCounts.total !== null
        ? "Decide: checking…"
        : "Decide: — unknown"
      : `Decide: ${formatDecideCount(decideCounts.total, decideCounts.unreadableCount, countIncomplete)} waiting`;
  useLayoutEffect(() => {
    if (!inMockFrame || !mockFrame) return;
    mockFrame.onTitle(mockRampTitle);
    return () => { mockFrame.onTitle(null); };
  }, [inMockFrame, mockFrame, mockRampTitle]);

  const mockToolbar = (
          <div className="bdd-mock-toolbar" role="toolbar" aria-label="Decide controls">
            <div className="bdd-mock-toolbar-left">
              <span className="bdd-mock-select-wrap">
                <select
                  className="bdd-mock-select"
                  aria-label="Sort decisions"
                  data-testid="decide-mock-sort"
                  value={mockSort}
                  onChange={(e) => setMockSort(e.target.value === "newest" ? "newest" : "oldest")}
                >
                  <option value="oldest">Oldest first</option>
                  <option value="newest">Newest first</option>
                </select>
                <span className="bdd-mock-select-caret" aria-hidden="true">▾</span>
              </span>

              {pills.all.length > 0 && (
                <span className="bdd-mock-select-wrap">
                  <select
                    className="bdd-mock-select"
                    aria-label="Filter by project"
                    data-testid="decide-mock-project-filter"
                    value={activeSingleProject}
                    onChange={(e) => applyMockProjectFilter(e.target.value)}
                  >
                    <option value="__all__">{`All projects (${formatDecideCount(decideCounts.total, decideCounts.unreadableCount, countIncomplete)})`}</option>
                    {pills.all.map((p) => (
                      <option key={p.squadId} value={p.squadId.toLowerCase()}>
                        {`${p.squadName} (${mockProjectCount(p)}${p.asleep ? ", asleep" : ""})`}
                      </option>
                    ))}
                  </select>
                  <span className="bdd-mock-select-caret" aria-hidden="true">▾</span>
                </span>
              )}

              {canAnswer && goWithAllLeanIds.length > 0 && (
                <button
                  type="button"
                  className="mock-t"
                  data-testid="decide-mock-go-all-picks"
                  disabled={sending || Boolean(pending)}
                  onClick={startGoWithAllLeans}
                >
                  {goWithAllLeanIds.length === 1 ? "Go with the 1 pick" : `Go with all ${goWithAllLeanIds.length} picks`}
                </button>
              )}

              <button
                type="button"
                className="mock-t"
                data-testid="boring-decision-refresh"
                disabled={store.loading}
                onClick={refreshMockProposals}
              >
                {store.loading ? "Refreshing…" : "Refresh"}
              </button>
            </div>
            <div className="bdd-mock-toolbar-right">
              <span className="bdd-mock-toolbar-note">Questions are only answered here</span>
            </div>
          </div>
  );

  return (
    <div className={`boring-decision-desk${wide && !isOneDecide ? " is-wide" : ""}${useMockLayout ? " is-mock-decide" : ""}`} data-testid="boring-decision-desk" data-answer-surface={moreOnly ? undefined : cardsOnly ? "column" : "queue"}>
      {isOneDecide && useBrowserChatFallback && views.flatMap((v) =>
        chatAskMembersForView(v).map((member) => (
          <InboxChatDecisions key={member.agent.id} member={member} onChange={noteChatOffers} onStatus={noteChatStatus} />
        )),
      )}
      {FeatureWatch && mockFeatureItem && (
        <FeatureWatch item={mockFeatureItem} views={views} now={now} onChange={setMockFeature} />
      )}
      {useMockLayout && (
        <div className={inMockFrame ? "bdd-mock-win" : "mock-win bdd-mock-win"} data-testid={inMockFrame ? undefined : "decide-mock-win"}>
          {inMockFrame && mockFrame ? (
            <mockFrame.Subbar ownActions>{mockToolbar}</mockFrame.Subbar>
          ) : (
            <>
              <div className="mock-ramp bdd-mock-ramp">
                <h1 className="bdd-mock-ramp-title" ref={decideHeadingRef} tabIndex={-1} data-testid="one-decide-count">
                  {mockRampTitle}
                </h1>
                <div className="mock-win-btns" aria-hidden="true">
                  <span className="mock-win-btn-min" />
                  <span className="mock-win-btn-max" />
                  <span className="mock-win-btn-close" />
                </div>
              </div>
              {mockToolbar}
            </>
          )}

          {hasHiddenAsleep && asleepHiddenScope}
          {!hasHiddenAsleep && anyAsleepShown && asleepShownNote}
          {askUnknownAlert}
          {askGoneNotice && !askUnknownNotice && askGoneAlert}
          {store.error && !(feedItems.length === 0 && offscreenItems.length === 0 && store.loaded && !hasQueueAttention) && loadErrorAlert}
          {!store.error && !projectsError && store.loaded && decideCounts.total === null && incompleteCountAlert}
          {!store.error && !projectsError && store.loaded && decideCounts.total !== null && decideCounts.unreadableCount > 0 && unreadableChatsAlert}

          {permErr && (
            <div className="bdd-mock-scope-bar" role="alert" data-testid="decide-mock-perm-error">
              <span>Could not answer permission: {permErr}</span>
              <button type="button" className="mock-t" onClick={() => setPermErr(null)}>Close</button>
            </div>
          )}

          <div className="bdd-mock-split">
            <aside className="bdd-mock-queue" aria-label="Decision queue" data-testid="decide-mock-queue">
              {mockJumps.length > 1 && (
                <nav className="bdd-mock-jumps" aria-label="Jump to a group" data-testid="decide-mock-jumps">
                  {mockJumps.map((j) => (
                    <button key={j.testId} type="button" className="mock-t" data-testid={`${j.testId}-jump`} onClick={(e) => jumpToMockGroup(e.currentTarget, j.testId)}>
                      {j.label} <span className="bdd-mock-jump-n">{j.count}</span>
                    </button>
                  ))}
                </nav>
              )}
              <div className="bdd-mock-q-group" data-testid="decide-mock-questions">
                <h2 className="bdd-mock-q-heading mock-px">
                  Questions <span className="bdd-mock-q-num">{mockSortedQuestions.length + mockSortedOffscreen.length}</span>
                </h2>
                {mockSortedQuestions.length === 0 && mockSortedOffscreen.length === 0 && (
                  <p className="bdd-mock-q-empty">No open questions right now.</p>
                )}
                {(() => {
                  const PHONE_QUEUE_CAP = 3;
                  const pendingIds = new Set(pending?.batch.map((b) => b.id) ?? []);
                  const allRows: Array<
                    | { kind: "chat"; key: string; row: Extract<(typeof mockSortedQuestions)[number], { kind: "chat" }> }
                    | { kind: "decision"; key: string; item: DecisionItem }
                    | { kind: "offscreen"; key: string; item: DecisionItem }
                  > = [
                    ...mockSortedQuestions.map((r) => (r.kind === "chat"
                      ? { kind: "chat" as const, key: r.key, row: r }
                      : { kind: "decision" as const, key: r.key, item: r.item })),
                    ...mockSortedOffscreen.map((item) => ({ kind: "offscreen" as const, key: `offscreen:${item.id}`, item })),
                  ];
                  const capped = isPhoneWidth && !mockQuestionsExpanded && allRows.length > PHONE_QUEUE_CAP;
                  const shownRows = capped ? allRows.slice(0, PHONE_QUEUE_CAP) : allRows;
                  const hiddenCount = allRows.length - shownRows.length;
                  const renderItemRow = (key: string, item: DecisionItem, sub: string) => {
                    const selected = resolvedMockKey === key;
                    if (pendingIds.has(item.id)) {
                      return (
                        <div
                          key={key}
                          className={`mock-row bdd-mock-q-row bdd-mock-list-row is-pending${selected ? " is-selected" : ""}`}
                          data-testid={`decide-mock-q-${item.id}`}
                          aria-current={selected ? "true" : undefined}
                        >
                          <button type="button" className="bdd-mock-row-main" onClick={() => setMockFocusKey(key)}>
                            <span className="bdd-mock-q-body">
                              <span className="bdd-mock-q-title">
                                {queueMark(item.id)}
                                <AskText text={item.ask} />
                              </span>
                              <span className="bdd-mock-q-sub">{sub}</span>
                            </span>
                          </button>
                          <div className="bdd-mock-q-right">
                            <span className="bdd-mock-q-age">{formatMockAge(item.ts, now)}</span>
                            <button
                              type="button"
                              className="bdd-mock-q-undo-btn"
                              data-testid={`decide-mock-q-undo-${item.id}`}
                              aria-label={`Undo answer to: ${item.ask}`}
                              title={`Undo only: ${item.ask}`}
                              onClick={() => undoOne(item.id)}
                            >
                              ↶ Undo
                            </button>
                          </div>
                        </div>
                      );
                    }
                    return (
                      <button
                        key={key}
                        type="button"
                        className={`mock-row bdd-mock-q-row${selected ? " is-selected" : ""}`}
                        data-testid={`decide-mock-q-${item.id}`}
                        aria-current={selected ? "true" : undefined}
                        onClick={() => setMockFocusKey(key)}
                      >
                        <span className="bdd-mock-q-body">
                          <span className="bdd-mock-q-title">
                            {queueMark(item.id)}
                            <AskText text={item.ask} />
                          </span>
                          <span className="bdd-mock-q-sub">{sub}</span>
                        </span>
                        <span className="bdd-mock-q-age">{formatMockAge(item.ts, now)}</span>
                      </button>
                    );
                  };
                  return (
                    <>
                      {shownRows.map((entry) => {
                        if (entry.kind === "chat") {
                          const row = entry.row;
                          const c = row.chat;
                          const selected = resolvedMockKey === row.key;
                          const sub = `${mockPlace(views, { squad: c.projectId, squadName: c.projectName, lane: c.laneLabel ?? "" })}, asked in chat`;
                          return (
                            <button
                              key={row.key}
                              type="button"
                              className={`mock-row bdd-mock-q-row${selected ? " is-selected" : ""}`}
                              data-testid={`decide-mock-q-${row.id}`}
                              aria-current={selected ? "true" : undefined}
                              onClick={() => setMockFocusKey(row.key)}
                            >
                              <span className="bdd-mock-q-body">
                                <span className="bdd-mock-q-title">{c.offer.summary}</span>
                                <span className="bdd-mock-q-sub">{sub}</span>
                              </span>
                              {row.ts > 0 && <span className="bdd-mock-q-age">{formatMockAge(row.ts, now)}</span>}
                            </button>
                          );
                        }
                        if (entry.kind === "offscreen") {
                          return renderItemRow(entry.key, entry.item, `${mockPlace(views, entry.item)}, something to do yourself`);
                        }
                        return renderItemRow(entry.key, entry.item, mockPlace(views, entry.item));
                      })}
                      {isPhoneWidth && allRows.length > PHONE_QUEUE_CAP && (
                        <button
                          type="button"
                          className="mock-t bdd-mock-more-btn"
                          data-testid="decide-mock-q-more"
                          aria-expanded={mockQuestionsExpanded}
                          onClick={() => setMockQuestionsExpanded((v) => !v)}
                        >
                          {mockQuestionsExpanded ? "Show fewer" : `Show ${hiddenCount} more`}
                        </button>
                      )}
                    </>
                  );
                })()}
                {mockOlder.length > 0 && (
                  <details className="bdd-mock-older" data-testid="decide-mock-older" open={mockOlderOpen} onToggle={(e) => setMockOlderOpen(e.currentTarget.open)}>
                    <summary className="mock-t">{`Older questions, probably settled ${mockOlder.length}`}</summary>
                    <p className="bdd-mock-q-note">Not counted above. The agent has finished, or the question has waited more than 3 days.</p>
                    {canAnswer && olderItems.length > 0 && (
                      <button type="button" className="mock-t bdd-mock-more-btn" data-testid="decide-mock-dismiss-older" disabled={sending || Boolean(pending)} onClick={dismissOlder}>
                        {`Dismiss ${olderItems.length === 1 ? "it" : `all ${olderItems.length}`}`}
                      </button>
                    )}
                    {mockOlder.map((item) => {
                      const key = mockOlderKey(item);
                      return (
                        <button key={key} type="button" className={`mock-row bdd-mock-q-row${resolvedMockKey === key ? " is-selected" : ""}`} data-testid={`decide-mock-q-${item.id}`} aria-current={resolvedMockKey === key ? "true" : undefined} onClick={() => setMockFocusKey(key)}>
                          <span className="bdd-mock-q-body">
                            <span className="bdd-mock-q-title">{queueMark(item.id)}<AskText text={item.ask} /></span>
                            <span className="bdd-mock-q-sub">{mockPlace(views, item)}</span>
                          </span>
                          <span className="bdd-mock-q-age">{formatMockAge(item.ts, now)}</span>
                        </button>
                      );
                    })}
                  </details>
                )}
              </div>

              {(visibleWaitingInChat.length > 0 || visibleStoppedAgents.length > 0) && (
                <div className="bdd-mock-q-group" data-testid="decide-mock-agents-waiting">
                  <h2 className="bdd-mock-q-heading mock-px">
                    Agents waiting <span className="bdd-mock-q-num">{visibleWaitingInChat.length + visibleStoppedAgents.length}</span>
                  </h2>
                  {visibleWaitingInChat.length > 0 && waitingInChatSection}
                  {visibleStoppedAgents.length > 0 && stoppedAgentsSection}
                </div>
              )}

              {(waitingProposals > 0 || hiddenProposals > 0 || proposalUnavailable) && (
                <div className="bdd-mock-q-group" data-testid="decide-mock-proposals-group">
                  <h2 className="bdd-mock-q-heading mock-px">
                    Proposals <span className="bdd-mock-q-num">{formatDecideCount(waitingProposals, 0, proposalUnavailable)}</span>
                  </h2>
                  {proposalStatus === "error" || mockProposalInfo.rows.length === 0 ? (
                    <button
                      type="button"
                      className={`mock-row bdd-mock-q-row${resolvedMockKey === "proposals" ? " is-selected" : ""}`}
                      data-testid="decide-mock-proposals-btn"
                      aria-current={resolvedMockKey === "proposals" ? "true" : undefined}
                      onClick={() => setMockFocusKey("proposals")}
                    >
                      <span className="bdd-mock-q-body">
                        <span className="bdd-mock-q-title">
                          {proposalStatus === "error"
                            ? "Couldn't check proposals"
                            : proposalStatus === "incomplete"
                              ? "Some proposals couldn't be checked"
                              : `${waitingProposals} ${waitingProposals === 1 ? "proposal" : "proposals"} waiting`}
                        </span>
                        <span className="bdd-mock-q-sub">
                          {hiddenProposals > 0 ? `${hiddenProposals} more in hidden projects` : "Open to review or authorize"}
                        </span>
                      </span>
                    </button>
                  ) : (
                    <>
                      {mockProposalInfo.rows.map((r, idx) => {
                        const projName = formatMockProjectLabel(views, r.teamId);
                        const caps = capsText(r.proposal.promise, plainWords);
                        const rawShort = typeof r.proposal.summary === "string" && r.proposal.summary.trim()
                          ? r.proposal.summary.trim()
                          : r.proposal.promise?.kind === "explore" && typeof r.proposal.promise.curiosity === "string"
                            ? r.proposal.promise.curiosity.trim()
                            : typeof r.proposal.promise?.direction === "string"
                              ? r.proposal.promise.direction.trim()
                              : "";
                        const shortLine = rawShort ? clip(rawShort, 96) : "";
                        const metaParts = [projName, ...caps].join(", ");
                        const subLine = shortLine ? `${metaParts}. ${shortLine}` : metaParts;
                        const rowAskId = proposalAskId(r);
                        const on = resolvedMockKey === "proposals" && (mockProposalInfo.rows.some((x) => proposalAskId(x) === mockProposalKey) ? rowAskId === mockProposalKey : idx === 0);
                        return (
                          <button
                            key={waitingKey(r)}
                            type="button"
                            className={`mock-row bdd-mock-q-row${on ? " is-selected" : ""}`}
                            data-testid={idx === 0 ? "decide-mock-proposals-btn" : `decide-mock-proposal-${r.proposal.id}`}
                            aria-current={on ? "true" : undefined}
                            onClick={() => {
                              setMockProposalKey(rowAskId);
                              setMockFocusKey("proposals");
                              window.setTimeout(() => {
                                document.getElementById(`${DECISION_CARD_ID_PREFIX}${rowAskId}`)?.scrollIntoView?.({ block: "nearest" });
                              }, 0);
                            }}
                          >
                            <span className="bdd-mock-q-body">
                              <span className="bdd-mock-q-title">{r.proposal.title}</span>
                              <span className="bdd-mock-q-sub">{subLine}</span>
                            </span>
                          </button>
                        );
                      })}
                      {mockProposalInfo.hidden > 0 && (
                        <p className="bdd-mock-q-note" data-testid="decide-mock-proposals-hidden">
                          {Object.entries(mockProposalInfo.hiddenByTeam).length > 0
                            ? Object.entries(mockProposalInfo.hiddenByTeam)
                              .map(([tid, count], i) => `${i === 0 ? `${count} more` : count} in ${formatMockProjectLabel(views, tid)}`)
                              .join(", ")
                            : `${mockProposalInfo.hidden} more in hidden projects`}
                        </p>
                      )}
                    </>
                  )}
                </div>
              )}

              {(visibleHeldWork.length > 0 || heldWorkUnknown) && heldWorkSection}
              {(blockedWork.length > 0 || blockedWorkUnknown) && blockedWorkSection}
            </aside>

            <div className="bdd-mock-focus" data-testid="decide-mock-focus">
              {sweepResult && <SweepResultCard plain={plainWords} result={sweepResult} headingRef={ownerResultHeading} onClose={() => setSweepResult(null)} />}
              {catchUpResult && <CatchUpResultCard result={catchUpResult} headingRef={ownerResultHeading} onClose={() => setCatchUpResult(null)} />}
              {waiverResult && <WaiverResultCard plain={plainWords} views={views} result={waiverResult} headingRef={ownerResultHeading} onClose={() => setWaiverResult(null)} />}

              {mockReceipt && (
                <div className="bdd-mock-receipt" role="status" data-testid="decide-mock-receipt">
                  <div>
                    {mockReceipt.kind === "undone" ? (
                      <span>{mockReceipt.count === 1 ? "Undone. Nothing was sent." : `Undone. None of the ${mockReceipt.count} answers were sent.`}</span>
                    ) : mockReceipt.sent.map((d) => (
                      <p key={d.id}>
                        <strong>{d.dismissed ? "Dismissed" : `✓ Sent to ${d.to || "the agent"}${d.summary ? `: ${d.summary}` : ""}`}</strong>
                        <span className="bdd-mock-q-sub">{d.ask}{d.rerouted ? " The agent that asked has finished, so the one now in charge of that work got your answer." : ""}</span>
                      </p>
                    ))}
                  </div>
                  <button type="button" className="mock-t" onClick={() => setMockReceipt(null)}>Close</button>
                </div>
              )}

              {selectedMockQuestion && renderMockFocusItem(selectedMockQuestion.item, false)}
              {selectedMockOffscreen && renderMockFocusItem(selectedMockOffscreen, true)}
              {selectedMockOlder && renderMockFocusItem(selectedMockOlder, classifyDecisionRow(selectedMockOlder) === "offscreen")}
              {selectedMockChat && (
                <OneDecideChatAskCard
                  mock={{
                    mascotSrc,
                    place: mockPlace(views, { squad: selectedMockChat.chat.projectId, squadName: selectedMockChat.chat.projectName, lane: selectedMockChat.chat.laneLabel ?? "" }),
                    age: selectedMockChat.ts > 0 ? formatMockAge(selectedMockChat.ts, now) : "",
                    undoMs,
                  }}
                  key={chatAskDismissKey(selectedMockChat.chat.offer.id, selectedMockChat.chat.offer.sourceRef)}
                  projectId={selectedMockChat.chat.projectId}
                  projectName={selectedMockChat.chat.projectName}
                  laneLabel={selectedMockChat.chat.laneLabel}
                  agentId={selectedMockChat.chat.agentId}
                  agentTitle={selectedMockChat.chat.agentTitle}
                  offer={selectedMockChat.chat.offer}
                  targeted={targetedAskId === selectedMockChat.chat.offer.id}
                  revealed={flashSquadId !== null && flashSquadId.toLowerCase() === selectedMockChat.chat.projectId.toLowerCase()}
                />
              )}
              {selectedMockAgent && (
                <article className="bdd-mock-focus-card" data-testid={`decide-mock-agent-focus-${selectedMockAgent.item.id}`}>
                  <div className="bdd-mock-focus-meta">
                    <span>{[selectedMockAgent.project, selectedMockAgent.lane, selectedMockAgent.age ? `waiting ${selectedMockAgent.age.replace(/\s+ago$/i, "")}` : ""].filter(Boolean).join(", ")}</span>
                  </div>
                  <h2 className="bdd-mock-focus-title">{selectedMockAgent.who}</h2>
                  <p className="bdd-mock-decides">{needsYouReason(selectedMockAgent.item)}</p>
                  <div className="mock-rule" aria-hidden="true" />
                  <div className="bdd-mock-lean-actions">
                    {canAnswer && canQuickPermit(selectedMockAgent) && (
                      <>
                        <button type="button" className="mock-b1" disabled={permBusyId === selectedMockAgent.item.id} onClick={() => answerPermissionRow(selectedMockAgent, "allow")}>Allow</button>
                        <button type="button" className="mock-b2" disabled={permBusyId === selectedMockAgent.item.id} onClick={() => answerPermissionRow(selectedMockAgent, "deny")}>Deny</button>
                      </>
                    )}
                    <button type="button" className={canAnswer && canQuickPermit(selectedMockAgent) ? "mock-t" : "mock-b1"} onClick={() => (onOpenNeedsRow ? openNeedsYouRow(selectedMockAgent, onOpenNeedsRow) : onOpenAgent?.(selectedMockAgent.view, selectedMockAgent.item.agent.id))}>
                      Open chat
                    </button>
                  </div>
                </article>
              )}
              {selectedMockStopped && (
                <article className="bdd-mock-focus-card" data-testid={`decide-mock-stopped-focus-${selectedMockStopped.item.id}`}>
                  <div className="bdd-mock-focus-meta">
                    <span>{[selectedMockStopped.project, selectedMockStopped.lane, selectedMockStopped.age ? `stopped ${selectedMockStopped.age.replace(/\s+ago$/i, "")}` : ""].filter(Boolean).join(", ")}</span>
                  </div>
                  <h2 className="bdd-mock-focus-title">{plainWho(selectedMockStopped.who)}</h2>
                  <p className="bdd-mock-decides">{`${plainStopReason(selectedMockStopped.item.reason)}.`}</p>
                  <FullText key={selectedMockStopped.item.id} label="Show the full message" testId="decide-stopped-full"
                    lines={[selectedMockStopped.item.reason?.trim() ?? ""].filter((text) => text && text !== "error")} />
                  <div className="mock-rule" aria-hidden="true" />
                  <div className="bdd-mock-lean-actions">
                    <button type="button" className="mock-b1" onClick={() => (onOpenNeedsRow ? openNeedsYouRow(selectedMockStopped, onOpenNeedsRow) : onOpenAgent?.(selectedMockStopped.view, selectedMockStopped.item.agent.id))}>
                      Open chat
                    </button>
                  </div>
                </article>
              )}

              {/* Always mounted so proposal polling & waitingProposals count stay live without losing Undo state. */}
              <div ref={proposalsPaneRef} hidden={resolvedMockKey !== "proposals"}>
                {proposalsWaitingNode}
              </div>

              {!resolvedMockKey && emptyStateContent}

              {doneSlot && (
                <section className="bdd-mock-answered" data-testid="decide-mock-answered">
                  <div className="bdd-mock-section-head">
                    <h3 className="bdd-mock-section-title">Already answered</h3>
                    <div className="mock-rule" aria-hidden="true" />
                  </div>
                  {mockAnsweredRows.length > 0 ? (
                    <div className="boring-recent-done" data-testid="boring-recent-done">
                      <ul className="boring-done-rows">
                        {mockAnsweredRows.map((row) => (
                          <li key={row.key} className="boring-done-row bdd-mock-answered-row" data-testid="boring-recent-done-item" title={row.title}>
                            <span className="bdd-mock-answered-q" title={row.question}>{row.question}</span>
                            {row.answer && <strong className="bdd-mock-answered-a" title={row.answer}>{row.answer}</strong>}
                            {row.time && <span className="bdd-mock-answered-t">{row.time}</span>}
                          </li>
                        ))}
                      </ul>
                    </div>
                  ) : (
                    <p className="bdd-mock-answered-empty" data-testid="decide-mock-answered-empty">No recent answers.</p>
                  )}
                </section>
              )}

              <details className={`bdd-mock-more-fold${plainWords ? " is-plain" : ""}`} data-testid="decide-more-fold" onToggle={handleMoreFoldToggle}>
                <summary>More: {doneSlot && mockFinishedRows.length > 0 ? "Finished work · " : ""}Review skips you allowed · Who is working now</summary>
                <div className="boring-decision-more-content">
                  {doneSlot && mockFinishedRows.length > 0 && (
                    <section className="bdd-mock-finished" data-testid="decide-mock-finished">
                      <h4 className="bdd-mock-finished-title">Finished work</h4>
                      <ul className="boring-done-rows">
                        {mockFinishedRows.map((row) => (
                          <li key={row.key} className="boring-done-row bdd-mock-answered-row" data-testid="decide-mock-finished-item" title={row.title}>
                            <span className="bdd-mock-answered-q" title={row.text}>{row.text}</span>
                            {row.project && <span className="bdd-mock-answered-meta">{row.project}</span>}
                            {row.time && <span className="bdd-mock-answered-t">{row.time}</span>}
                          </li>
                        ))}
                      </ul>
                    </section>
                  )}
                  {canAnswer && !DEMO && <ReviewWaivers plain={plainWords} views={views} result={waiverResult} hideResult hasPending={visibleItems.length > 0 || waitingProposals > 0} onWaiversChanged={() => setLogRev((n) => n + 1)} />}
                  {liveStatusSection}
                </div>
              </details>
            </div>
          </div>
        </div>
      )}
      {!useMockLayout && !isOneDecide && attention}
      {!useMockLayout && !cardsOnly && <header className="boring-decision-head">
        {isOneDecide ? (
          <div className="boring-one-decide-title-row">
            <h1 className="boring-one-decide-title" ref={decideHeadingRef} tabIndex={-1}>Decide</h1>
            <span className={`boring-one-decide-count${countDash ? " is-unknown" : decideCounts.total === 0 ? " is-zero" : ""}`} data-testid="one-decide-count">
              {projectsError
                ? "Couldn't load projects"
                : decideCounts.total === null
                  ? "Status unknown"
                  : decidePartial
                    ? decideCounts.total === 0
                      ? proposalUnavailable || decideCounts.unreadableCount > 0
                        ? "Count unavailable"
                        : "Checking for proposals…"
                      : decideHeadingLabel(decideCounts.total, decideCounts.proposalTotal, true)
                    : decideHeadingLabel(decideCounts.total, decideCounts.proposalTotal)}
            </span>
            <div className="boring-one-decide-actions">
              {store.updatedAt && <span className="boring-one-decide-updated" data-testid="one-decide-updated">Updated {etClock(store.updatedAt)}</span>}
              <button type="button" className="boring-decision-refresh" data-testid="boring-decision-refresh" disabled={store.loading} onClick={() => { void refreshDecisions(); setLogRev((n) => n + 1); }}>
                {store.loading ? "Refreshing…" : "Refresh"}
              </button>
            </div>
          </div>
        ) : (
          <>
            <span className="boring-decision-sub" title="Open decisions = shown in the feed here + off-screen items below">
              <span className="boring-decision-sub-label">Decisions · </span>
              <span data-testid="boring-decision-summary">
                {summaryText}
              </span>
              {hiddenProposals > 0 && (
                <button type="button" className="boring-decision-offscreen-link" data-testid="boring-decision-summary-show-hidden" onClick={() => updateOverrides(applyAllPreset(pills.all))}>
                  show
                </button>
              )}
              {offscreenCount > 0 && (
                <button type="button" className="boring-decision-offscreen-link" data-testid="boring-decision-offscreen-link" onClick={jumpToOffscreen}>
                  jump to off-screen
                </button>
              )}
            </span>
            <button type="button" className="boring-decision-refresh" data-testid="boring-decision-refresh" disabled={store.loading} onClick={() => { void refreshDecisions(); setLogRev((n) => n + 1); }}>
              {store.loading ? "Refreshing…" : "Refresh"}
            </button>
          </>
        )}
        {(!embedded || moreOnly) && pills.all.length > 0 && (
          <div className="boring-decision-pills" data-testid="boring-decision-pills" role="region" aria-label="Filter by project">
            <div className="boring-decision-pill-presets">
              <button
                type="button"
                className={`boring-decision-pill-preset${presetState.isActivePreset ? " on" : ""}`}
                data-testid="boring-decision-preset-active"
                aria-pressed={presetState.isActivePreset}
                onClick={() => updateOverrides(applyActivePreset())}
              >
                Active
              </button>
              <button
                type="button"
                className={`boring-decision-pill-preset${presetState.isAllPreset ? " on" : ""}`}
                data-testid="boring-decision-preset-all"
                aria-pressed={presetState.isAllPreset}
                onClick={() => updateOverrides(applyAllPreset(pills.all))}
              >
                All
              </button>
            </div>
            {pills.awake.length > 0 && (
              <div className="boring-decision-pill-group" data-testid="boring-decision-pills-awake">
                {pills.awake.map((p) => {
                  const hiddenCount = !p.active ? (hiddenStaged.bySquad[p.squadId.toLowerCase()] ?? 0) : 0;
                  const pillKey = p.squadId.toLowerCase();
                  const pillCount = decideCounts.byProject.get(pillKey) ?? 0;
                  return (
                    <button
                      key={p.squadId}
                      type="button"
                      className={`boring-decision-pill${p.active ? " on" : ""}${hiddenCount > 0 ? " has-hidden-staged" : ""}`}
                      data-testid={`boring-decision-pill-${p.squadId}`}
                      aria-pressed={p.active}
                      aria-label={countDash ? `${p.squadName}, count unknown` : hiddenCount > 0 ? `${p.squadName}, ${pillCount} open, ${hiddenCount} staged hidden` : `${p.squadName}, ${pillCount} open`}
                      title={hiddenCount > 0 ? `${hiddenCount} staged ${hiddenCount === 1 ? "answer" : "answers"} hidden` : undefined}
                      onClick={() => updateOverrides(toggleDecisionPill(overrides, p.squadId, p.asleep))}
                    >
                      {hiddenCount > 0 && (
                        <span className="boring-decision-pill-staged-dot" data-testid={`boring-decision-pill-staged-dot-${p.squadId}`} aria-hidden="true" />
                      )}
                      <span className="boring-decision-pill-name">{p.squadName}</span>
                      <span className="boring-decision-pill-count">{countDash ? "—" : pillCount}</span>
                    </button>
                  );
                })}
              </div>
            )}
            {pills.onHold.length > 0 && (
              <div className="boring-decision-pill-group is-on-hold" data-testid="boring-decision-pills-on-hold">
                <span className="boring-decision-pill-group-label" title="In an asleep folder. Click a pill to show anyway.">Asleep</span>
                {pills.onHold.map((p) => {
                  const asleepKey = p.squadId.toLowerCase();
                  const hiddenCount = !p.active ? (hiddenStaged.bySquad[asleepKey] ?? 0) : 0;
                  const asleepPillCount = asleepAskCount(p.squadId);
                  return (
                    <button
                      key={p.squadId}
                      type="button"
                      className={`boring-decision-pill is-asleep${p.active ? " on" : ""}${hiddenCount > 0 ? " has-hidden-staged" : ""}`}
                      data-testid={`boring-decision-pill-${p.squadId}`}
                      data-asleep="true"
                      aria-pressed={p.active}
                      aria-label={hiddenCount > 0 ? `${p.squadName}, ${asleepPillCount} open, ${hiddenCount} staged hidden` : `${p.squadName}, ${asleepPillCount} open`}
                      title={
                        hiddenCount > 0
                          ? `${hiddenCount} staged ${hiddenCount === 1 ? "answer" : "answers"} hidden. In an asleep folder. Click to show.`
                          : p.active
                            ? "In an asleep folder. Shown now — click to hide."
                            : "In an asleep folder. Click to show anyway."
                      }
                      onClick={() => {
                        if (!p.active) setRevealSquad(p.squadId);
                        updateOverrides(toggleDecisionPill(overrides, p.squadId, p.asleep));
                      }}
                    >
                      {hiddenCount > 0 && (
                        <span className="boring-decision-pill-staged-dot" data-testid={`boring-decision-pill-staged-dot-${p.squadId}`} aria-hidden="true" />
                      )}
                      <span className="boring-decision-pill-name">{p.squadName}</span>
                      <span className="boring-decision-pill-count">{countDash ? "—" : asleepPillCount}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </header>}

      {!useMockLayout && isOneDecide && hasHiddenAsleep && asleepHiddenScope}
      {!useMockLayout && isOneDecide && !hasHiddenAsleep && anyAsleepShown && asleepShownNote}
      {!useMockLayout && isOneDecide && askUnknownAlert}
      {!useMockLayout && isOneDecide && askGoneNotice && !askUnknownNotice && askGoneAlert}
      {!useMockLayout && store.error && !(feedItems.length === 0 && offscreenItems.length === 0 && store.loaded && !hasQueueAttention) && loadErrorAlert}
      {!useMockLayout && isOneDecide && !store.error && !projectsError && store.loaded && decideCounts.total === null && incompleteCountAlert}
      {!useMockLayout && isOneDecide && !store.error && !projectsError && store.loaded && decideCounts.total !== null && decideCounts.unreadableCount > 0 && unreadableChatsAlert}

      {/* 1. Decision Feed: grouped by Squad, oldest first (comes first in stacked layout < 1900px; left column in .is-wide) */}
      {!useMockLayout && (moreOnly ? (canAnswer && !DEMO && <ReviewWaivers views={views} result={waiverResult} hasPending={visibleItems.length > 0 || waitingProposals > 0} onWaiversChanged={() => setLogRev((n) => n + 1)} />) : <section className="boring-decision-feed" data-testid="boring-decision-feed" aria-label="Decision feed">
        {(() => {
          const activeDeferredCount = deferred.filter((i) => !i.older).length;
          const olderDeferredCount = deferred.length - activeDeferredCount;
          const activeOffscreenCount = offscreenItems.filter((i) => !i.older).length;
          const hasChatAsks = visibleChatAsks.length > 0;
          const feedPlus = decidePartial ? "+" : "";
          const extraParts = [
            ...(activeDeferredCount > 0 ? [`${activeDeferredCount} deferred`] : []),
            ...(hasChatAsks ? [`${visibleChatAsks.length} from chat`] : []),
            ...(activeOffscreenCount > 0 ? [`${activeOffscreenCount} off-screen`] : []),
            ...(waitingProposals > 0 ? [`${waitingProposals} ${waitingProposals === 1 ? "proposal" : "proposals"}`] : []),
          ];
          const activeFeedTotal = prominent.length + activeDeferredCount + visibleChatAsks.length + activeOffscreenCount + waitingProposals;
          const showHead = !isOneDecide || deferred.length > 0 || waitingProposals > 0 || hasChatAsks || activeOffscreenCount > 0;
          if (!showHead) return null;
          const showExtra = isOneDecide && (waitingProposals > 0 || hasChatAsks || activeOffscreenCount > 0 || olderDeferredCount > 0 || asleepInView);
          const leadingPart = hasChatAsks ? `${prominent.length} logged` : `${prominent.length} shown`;
          const totalUnavailable = decideCounts.total === 0 && decidePartial;
          const totalText = totalUnavailable ? "count unavailable" : `${decideCounts.total}${feedPlus}`;
          const itemLabel = waitingProposals > 0 ? "item" : "ask";
          const feedScope = asleepInView
            ? `in view (incl. asleep) · ${totalText} in awake projects`
            : totalUnavailable ? "in view · count unavailable"
            : activeFeedTotal === decideCounts.total ? `${itemLabel}${activeFeedTotal === 1 ? "" : "s"}`
            : `in view of ${totalText} total`;
          const metaContent = showExtra
            ? decideCounts.total === null
              ? `Oldest first · ${[leadingPart, ...extraParts].join(" · ")}${olderDeferredCount > 0 ? ` · ${olderDeferredCount} older` : ""}`
              : `Oldest first · ${activeFeedTotal}${activeFeedTotal > 0 ? feedPlus : ""} ${feedScope}${hasChatAsks ? " · " : ": "}${[leadingPart, ...extraParts].join(", ")}${olderDeferredCount > 0 ? ` · ${olderDeferredCount} older` : ""}`
            : ["Oldest first · ", prominent.length, " shown · ", deferred.length, " deferred", ...(isOneDecide && decideCounts.total !== null && decideCounts.total !== prominent.length + deferred.length ? [totalUnavailable ? " · count unavailable" : ` · ${totalText} total in ${decideCounts.asleepCount > 0 ? "awake" : "all"} projects`] : [])];
          return (
            <div className="boring-decision-section-head">
              {!isOneDecide && <h2 className="boring-decision-section-title">Decisions</h2>}
              <span className="boring-decision-section-meta">{metaContent}</span>
            </div>
          );
        })()}
        {canAnswer && !DEMO && !cardsOnly && !isOneDecide && <ReviewWaivers views={views} result={waiverResult} hasPending={visibleItems.length > 0 || waitingProposals > 0} onWaiversChanged={() => setLogRev((n) => n + 1)} />}
        {sweepResult && <SweepResultCard result={sweepResult} headingRef={ownerResultHeading} onClose={() => setSweepResult(null)} />}
        {catchUpResult && <CatchUpResultCard result={catchUpResult} headingRef={ownerResultHeading} onClose={() => setCatchUpResult(null)} />}

        {feedItems.length === 0 && offscreenItems.length === 0 && visibleChatAsks.length === 0 && !hasQueueAttention && emptyState.kind !== "items" && emptyStateContent}
        {visibleChatAsks.length > 0 && (
          <div className="boring-decision-cards" data-testid="decide-chat-asks">
            {visibleChatAsks.map((c) => (
              <OneDecideChatAskCard
                key={chatAskDismissKey(c.offer.id, c.offer.sourceRef)}
                projectId={c.projectId}
                projectName={c.projectName}
                laneLabel={c.laneLabel}
                agentId={c.agentId}
                agentTitle={c.agentTitle}
                offer={c.offer}
                targeted={targetedAskId === c.offer.id}
                revealed={flashSquadId !== null && flashSquadId.toLowerCase() === c.projectId.toLowerCase()}
              />
            ))}
          </div>
        )}
        {renderSquadFeed(squadFeed)}
        {deferred.length > 0 && (
          <details
            ref={(el) => { if (el) deferredOpeners.set(el, () => setDeferredOpen(true)); }}
            className="boring-decision-deferred"
            data-testid="boring-decision-deferred"
            open={deferredOpen || stagedDeferred}
          >
            <summary
              className="boring-decision-section-head boring-decision-deferred-summary"
              aria-labelledby="boring-decision-deferred-title"
              aria-describedby="boring-decision-deferred-note"
              onClick={(event) => {
                event.preventDefault();
                if (!stagedDeferred) setDeferredOpen((open) => !open);
              }}
            >
              <span>
                <span id="boring-decision-deferred-title" className="boring-decision-section-title">Deferred · {deferred.length}</span>
                <span id="boring-decision-deferred-note" className="boring-decision-deferred-note">
                  {deferred.every((i) => i.older)
                    ? "Older questions that are probably settled. They are not in the count. Dismiss them or answer to clear them."
                    : `Held back: one creative question per project, 3 projects at a time${deferred.some((i) => i.older) ? ", and older questions that are probably settled (not in the count)" : ""}. They move up as you answer.`}
                </span>
              </span>
            </summary>
            <div className="boring-decision-deferred-cards">{renderSquadFeed(deferredFeed, "boring-decision-deferred-squad")}</div>
          </details>
        )}
      </section>)}

      {/* 2. Off-screen strip: hands-on test, money/keys, release (follows feed in both stacked & tab order) */}
      {!useMockLayout && !moreOnly && offscreenItems.length > 0 && (
        <section className="boring-decision-offscreen" data-testid="boring-decision-offscreen" aria-label="Off-screen items">
          <div className="boring-decision-section-head">
            <h2 className="boring-decision-section-title">Off-screen · Test, money &amp; release</h2>
            <span className="boring-decision-section-meta">{offscreenItems.length}</span>
          </div>
          <div className="boring-decision-offscreen-list">
            {offscreenItems.map((item) => {
              const sel = staged[item.id];
              const where = elsewhere(item.id);
              if (where) return <AnswerJumpRow key={item.id} item={item} where={where} staged={Boolean(sel)} sendingNow={locked.has(item.id)} undoNow={undoable.has(item.id)} rowType="offscreen" />;
              const age = formatAge(item.ts, now);
              const askedByChip = formatAskedByChip(item);
              return (
                <div
                  key={item.id}
                  id={`${DECISION_CARD_ID_PREFIX}${item.id}`}
                  tabIndex={-1}
                  className={`boring-decision-offscreen-row${sel ? " staged" : ""}${targetedAskId === item.id ? " is-flash" : ""}`}
                  data-ask-id={item.id}
                  data-targeted={targetedAskId === item.id || undefined}
                  data-testid={`boring-decision-offscreen-${item.id}`}
                  data-row-type="offscreen"
                >
                  <div className="boring-decision-offscreen-main">
                    <div className="boring-decision-card-meta">
                      <span className="boring-decision-offscreen-squad">{item.squadName || item.squad}</span>
                      <span className="boring-decision-lane-pill">{item.lane ? `@${item.lane.replace(/^@/, "")}` : "Desk"}</span>
                      {item.inferred && <span className="boring-decision-inferred">inferred</span>}
                      {askedByChip && (
                        <span className="boring-decision-asked-by" data-testid={`boring-decision-asked-by-${item.id}`} title={askedByChip.title}>
                          {askedByChip.label}
                        </span>
                      )}
                      {age && <span className="boring-decision-age">{age}</span>}
                    </div>
                    <div className="boring-decision-ask">
                      {cardTypeLabel(item.cardType) && (
                        <span className="boring-decision-type-badge" data-testid="decision-type-badge">{cardTypeLabel(item.cardType)} </span>
                      )}
                      {item.ask}
                    </div>
                    <DecisionSlotUpdate item={item} />
                    <CardPayloadLine cardType={item.cardType} payload={item.payload} className="boring-decision-payload" testId="decision-payload" />
                    {item.decides && (
                      <div className="boring-decision-decides">
                        <span className="boring-decision-decides-label">Decides:</span> {item.decides}
                      </div>
                    )}
                    <SourceDisclosure
                      item={item}
                      open={Boolean(sourceOpen[item.id])}
                      onToggle={() => setSourceOpen((cur) => ({ ...cur, [item.id]: !cur[item.id] }))}
                    />
                  </div>
                  {canAnswer && <div className="boring-decision-offscreen-actions">
                    <button
                      type="button"
                      className={`boring-decision-choice${sel?.choice === "reply" ? " selected staged" : ""}`}
                      data-testid={`boring-decision-done-${item.id}`}
                      disabled={busy(item.id)}
                      onClick={() => toggleChoice(item.id, { choice: "reply", text: "Done off-screen" })}
                    >
                      {sel?.choice === "reply" ? "✓ Done" : "Mark done"}
                    </button>
                    <button
                      type="button"
                      className={`boring-decision-dismiss${sel?.choice === "dismiss" ? " staged" : ""}`}
                      data-testid={`boring-decision-dismiss-${item.id}`}
                      disabled={busy(item.id)}
                      onClick={() => toggleChoice(item.id, { choice: "dismiss" })}
                    >
                      {sel?.choice === "dismiss" ? "✓ Dismiss" : "Dismiss"}
                    </button>
                  </div>}
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* @desk A4: open, promised, unauthorized proposals across every lane; follows real asks. */}
      {!useMockLayout && !moreOnly && proposalsWaitingNode}

      {/* Attention rows with no Decide card (pick/permission/label/stalled); outside Decide total, opens worker's chat. */}
      {!useMockLayout && !moreOnly && isOneDecide && visibleWaitingInChat.length > 0 && waitingInChatSection}

      {/* Held scheduler work waiting for the owner to resume; outside Decide total and project pills. */}
      {!useMockLayout && !moreOnly && isOneDecide && (visibleHeldWork.length > 0 || heldWorkUnknown) && heldWorkSection}

      {/* Blocked scheduler work for visible projects; outside Decide total and project pills. */}
      {!useMockLayout && !moreOnly && isOneDecide && (blockedWork.length > 0 || blockedWorkUnknown) && blockedWorkSection}

      {/* 3. Live Status Strip: folded under More on One Decide; inline for moreOnly/embedded */}
      {!useMockLayout && !isOneDecide && (!embedded || moreOnly) && !cardsOnly && liveStatusSection}

      {!useMockLayout && isOneDecide && (
        <details className="boring-decision-more-fold" data-testid="decide-more-fold" onToggle={handleMoreFoldToggle}>
          <summary className="boring-decision-more-summary">
            <span>More: Done recently · Standing waivers · Live status · {totalStatusLanes} {totalStatusLanes === 1 ? "area" : "areas"}</span>
          </summary>
          <div className="boring-decision-more-content">
            {doneSlot}
            {canAnswer && !DEMO && <ReviewWaivers views={views} result={waiverResult} hasPending={visibleItems.length > 0 || waitingProposals > 0} onWaiversChanged={() => setLogRev((n) => n + 1)} />}
            {liveStatusSection}
          </div>
        </details>
      )}

      {!useMockLayout && isOneDecide && visibleStoppedAgents.length > 0 && stoppedAgentsSection}

      {!moreOnly && <AnswerNoticeList token={surfaceToken} />}
      {/* 4. Sticky batch Send bar with 5s Undo */}
      {!moreOnly && canAnswer && ((useMockLayout ? batch.some((b) => b.id !== mockFeatureItem?.id) : batch.length > 0) || hiddenStaged.total > 0 || pending || sending || banner || (!useMockLayout && lastSent && lastSent.length > 0)) && <footer className="boring-decision-bar" data-testid="boring-decision-bar" ref={barRef}>
        {useMockLayout && pending && pending.batch.length > 1 && undoOneOpen && (
          <ul className="boring-decision-undo-one-list" data-testid="boring-decision-undo-one-list" aria-label="Undo one pending answer">
            {pending.batch.map((b) => {
              const q = store.items.find((i) => i.id === b.id);
              const ask = q?.ask ?? b.id;
              return (
                <li key={b.id} className="boring-decision-undo-one-item">
                  <span className="boring-decision-undo-one-ask">{ask}</span>
                  <button
                    type="button"
                    className="bdd-mock-q-undo-btn"
                    data-testid={`boring-decision-undo-one-${b.id}`}
                    aria-label={`Undo answer to: ${ask}`}
                    onClick={() => undoOne(b.id)}
                  >
                    ↶ Undo
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        <div className="boring-decision-bar-status" data-testid="boring-decision-bar-status" role="status" aria-live="polite" tabIndex={-1}>
          {pending ? (() => {
            const byId = new Map<string, DecisionItem>(seenDecisionItems);
            for (const i of store.items) byId.set(i.id, i);
            const u = undoStatusParts(pending, byId);
            return (
              <span
                className="boring-decision-undo-msg"
                data-testid="boring-decision-undo-msg"
                data-undo-head={u.head}
                data-undo-sub={u.sub}
                data-undo-answer={u.answer}
                data-undo-join={u.join}
                data-undo-ask={u.ask}
                data-undo-multi={pending.batch.length > 1 ? "1" : ""}
                title={u.title}
              >
                {pending.batch.length > 1 ? (
                  <>
                    <span className="boring-decision-undo-head">
                      <span className="boring-decision-undo-fix">{u.head}</span>
                      {u.answer && <span className="boring-decision-undo-sep" aria-hidden="true">{" · "}</span>}
                    </span>
                    {u.answer && (
                      <span className="boring-decision-undo-ans">
                        {u.answerItems.map((part, idx) => (
                          <span key={idx} className="boring-decision-undo-ans-item">
                            {part}{idx < u.answerItems.length - 1 ? ", " : ""}
                          </span>
                        ))}
                      </span>
                    )}
                  </>
                ) : (
                  <>
                    <span className="boring-decision-undo-fix">{u.lead}</span>
                    {u.answer && <span className="boring-decision-undo-ans">{u.answer}</span>}
                    {u.join && <span className="boring-decision-undo-fix">{u.join}</span>}
                    {u.ask && <span className="boring-decision-undo-ask">{u.ask}</span>}
                    {u.tail && <span className="boring-decision-undo-fix">{u.tail}</span>}
                  </>
                )}
              </span>
            );
          })() : sending ? (
            <span className="boring-decision-bar-hint" data-testid="boring-decision-sending-msg">
              {sendingStatusText(progress)}
            </span>
          ) : (
            <div className="boring-decision-banner-wrap">
              <div className="boring-decision-banner-head">
                {banner ? (
                  <>
                    <span className={`boring-decision-banner ${banner.tone}`} data-testid="boring-decision-banner">
                      {banner.lines && banner.lines.length > 1
                        ? <span className="boring-decision-banner-lines">{banner.lines.map((l, i) => <span key={i} className={`boring-decision-banner-line is-${l.tone}`}>{l.text}</span>)}</span>
                        : banner.text}
                    </span>
                    {/* m2: every bar message can be closed; Last sent details stay behind their toggle. */}
                    <button type="button" className="boring-decision-pill-preset" data-testid="boring-decision-banner-close"
                      aria-label={`Close: ${banner.text}`} onClick={(e) => closeBanner(e.currentTarget)}>Close</button>
                  </>
                ) : (
                  <span className="boring-decision-bar-hint">
                    {batch.length > 0
                      ? `${batch.length} ready to send${!useMockLayout && unstagedLeanIds.length > 0 ? ` · ${unstagedLeanIds.length} ${unstagedLeanIds.length === 1 ? "lean" : "leans"} not included` : ""}`
                      : !useMockLayout && unstagedLeanIds.length > 0
                        ? `${unstagedLeanIds.length} ${unstagedLeanIds.length === 1 ? "lean" : "leans"} not included. Tap a lean, pick an option, or type an answer.`
                        : hiddenStaged.total > 0
                          ? `${hiddenStaged.total} queued ${hiddenStaged.total === 1 ? "answer" : "answers"} hidden by filter`
                          : "Pick an option or type an answer to queue a batch."}
                  </span>
                )}
                {lastSent && lastSent.length > 0 && (
                  <button
                    type="button"
                    className={`boring-decision-banner-toggle${banner ? "" : " is-quiet"}`}
                    data-testid="boring-decision-banner-toggle"
                    aria-expanded={bannerOpen}
                    aria-controls={bannerOpen ? "boring-decision-banner-details" : undefined}
                    onClick={() => setBannerOpen((v) => !v)}
                  >
                    {banner ? (bannerOpen ? "Hide details ▴" : "Details ▾") : `Last sent · ${lastSent.length} ${bannerOpen ? "▾" : "▸"}`}
                  </button>
                )}
              </div>
              {bannerOpen && lastSent && lastSent.length > 0 && (
                <ul
                  id="boring-decision-banner-details"
                  aria-label="Sent answers"
                  className="boring-decision-banner-list"
                  data-testid="boring-decision-banner-details"
                >
                  {lastSent.map((d) => (
                    <li key={d.id} className="boring-decision-banner-item" data-testid={`boring-decision-banner-item-${d.id}`}>
                      <span className="boring-decision-banner-lane">{d.lane}</span>
                      <span className="boring-decision-banner-summary">{d.summary}</span>
                      <span className="boring-decision-banner-ask" title={d.ask}>{`re ${d.ask}`}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
        <div className="boring-decision-bar-actions">
          {pending ? (
            <>
              <button type="button" className="boring-decision-undo-btn" data-testid="boring-decision-undo-btn" onClick={cancelPending}>
                {undoButtonLabel(pending.batch.length)}
              </button>
              {useMockLayout && pending.batch.length > 1 && (
                <button
                  type="button"
                  className="boring-decision-undo-one-toggle"
                  data-testid="boring-decision-undo-one-toggle"
                  aria-expanded={undoOneOpen}
                  onClick={() => setUndoOneOpen((v) => !v)}
                >
                  {undoOneOpen ? "Hide list" : "Undo one ▾"}
                </button>
              )}
              <button type="button" className="boring-decision-send-btn" data-testid="boring-decision-send-now-btn" onClick={() => void executeBatch(pending.batch, pending.note)}>
                Send now
              </button>
            </>
          ) : (
            <>
              {!useMockLayout && needLookIds.length > 0 && (
                <button
                  type="button"
                  className="boring-decision-need-look"
                  data-testid="boring-decision-need-look"
                  title="Lean names a letter no option defines. Click to jump to the next card."
                  onClick={jumpToNeedLook}
                >
                  {`${needLookIds.length} need a look`}
                </button>
              )}
              {!useMockLayout && unstagedLeanIds.length > 0 && (
                <button type="button" className="boring-decision-leans-btn" data-testid="boring-decision-stage-leans" disabled={sending} onClick={stageAllLeans}>
                  {`Use all leans (${unstagedLeanIds.length})`}
                </button>
              )}
              <input
                type="text"
                className={`boring-decision-note-input${trimmedNote ? " has-note" : ""}`}
                data-testid="boring-decision-note-input"
                aria-label="Note to all"
                placeholder="Note to all…"
                maxLength={2000}
                disabled={sending}
                value={note}
                onChange={(e) => updateNote(e.target.value)}
              />
              <button
                type="button"
                className="boring-decision-send-btn"
                data-testid="boring-decision-send-btn"
                title={hiddenStagedLabel.title || undefined}
                disabled={batch.length === 0 || sending}
                onClick={startSend}
              >
                {sending
                  ? progress && progress.total > ANSWER_CHUNK_SIZE
                    ? `Sending ${progress.sent}/${progress.total}…`
                    : "Sending…"
                  : formatSendButtonLabel(batch.length, trimmedNote, hiddenStagedLabel.suffix)}
              </button>
            </>
          )}
        </div>
      </footer>}
    </div>
  );
}
