// @ts-expect-error The shared JS module has no declarations.
import { MODEL_FAMILIES } from "../server/provider-registry.mjs";
// @ts-expect-error The shared JS module has no declarations.
import { cleanSlateItemText, clipAtWord, formatSlateCardTitle, parseSlateItems } from "../server/conference-slate-items.mjs";
import { ROUND_STATUS_LABELS, type Room, type Round, type Seat, type TraySeat } from "./conferenceRoomClient.ts";

/** A seat's unavailable reason in the owner's words. The server's own text stays available as a tooltip. */
export function plainSeatReason(reason?: string): string {
  const text = reason?.trim().replace(/^unavailable:\s*/i, "") ?? "";
  if (!text) return "unavailable right now";
  if (/^capped\b/i.test(text)) return "usage limit reached";
  if (/^disabled\b/i.test(text)) return "switched off";
  if (/no isolated auth/i.test(text)) return "its sign-in doesn't work in conferences yet";
  if (/tools-off mode|not covered by the tools-off probe/i.test(text)) return "not set up for conferences";
  if (/not the tools-off-probed version/i.test(text)) return "its app was updated and needs a safety check first";
  if (/is not installed/i.test(text)) return "its app is not installed";
  if (/could not read|no recognizable version|launcher script|changed while/i.test(text)) return "its app didn't answer the check";
  return text;
}

/** Plain-language explanation for a timed-out seat (new replies include timeoutMs/error; older rooms fall back). */
export function plainTimeoutText(reply: { error?: string; timeoutMs?: number }): string {
  const err = reply.error?.trim() ?? "";
  if (/^Ran out of time\b/i.test(err)) {
    return err
      .replace(/\.\s+(?:The finalizer|Finalizer)\b[\s\S]*$/i, "")
      .replace(/,\s*so no(?: new)? outcome was written\.?$/i, "")
      .replace(/[.!?]+$/, "")
      .trim();
  }
  const ms = reply.timeoutMs;
  if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) {
    if (ms >= 60_000) {
      const minutes = Math.round(ms / 60_000);
      return `Ran out of time after ${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
    }
    if (ms >= 1000) {
      const seconds = Math.round(ms / 1000);
      return `Ran out of time after ${seconds} ${seconds === 1 ? "second" : "seconds"}`;
    }
  }
  return "Ran out of time";
}

/** Why a model gave no answer, in one plain clause. The full message stays in the opened reply. */
export function plainReplyError(error?: string, quotaExhausted?: boolean): string {
  if (quotaExhausted === true) return "usage limit reached";
  const text = error?.trim() ?? "";
  // Strip appended recovery/fallback notices so a fallback seat's quota hit never collapses the original error.
  const withoutFallback = text
    .replace(/(?:\.\s+|\r?\n\s*)(?:The finalizer|Finalizer)(?:\s*\([^)]*\))?\s+(?:timed out|failed|hit its usage limit|answered without a Slate)\b[\s\S]*$/i, "")
    .replace(/(?:\.\s+|\r?\n\s*)Asking\s+.+?\s+to\s+finalize(?:\s+again)?\b[\s\S]*$/i, "")
    .replace(/(?:\.\s+|\r?\n\s*)(?:The\s+)?(?:retry|fallback|backup)(?:\s+seat|\s*\([^)]*\)|\s+\S+)?\s+(?:hit|reached|exceeded)\b[\s\S]*?(?:usage limit|quota|\bcapped\b)[\s\S]*$/i, "")
    .trim();
  const primary = withoutFallback || text;
  if (quotaExhausted !== false && /quota|usage limit|\bcapped\b/i.test(primary)) return "usage limit reached";
  if (/rate[ _-]?limit|\b429\b|too many requests/i.test(primary)) return "busy, try again";
  if (/\b401\b|unauthori[sz]ed|not (?:logged|signed) in|sign-?in|authenticat/i.test(primary)) return "it needs to be signed in again";
  if (/guest runner unavailable|ENOENT|spawn /i.test(primary)) return "it could not be started";
  return primary.split(/\r?\n/)[0].replace(/^(?:error:\s*)+/i, "").trim();
}

/** Finalizer recovery notice safe to display for a round (hides stale in-flight text on orphaned or finished rounds). */
export function roundFinalizerNotice(
  round: Pick<Round, "status" | "finalizerNotice" | "finalizationNotice">,
  orphaned = false,
): string | undefined {
  if (orphaned) return undefined;
  const notice = round.finalizerNotice || round.finalizationNotice;
  if (!notice) return undefined;
  if (round.status !== "running" && /(?:Asking .+ to finalize(?: again)?|Started one retry of this seat|Retrying the finalizer once)\.$/i.test(notice)) {
    return undefined;
  }
  return notice;
}

/** Server refusals the owner can meet, in plain words. Anything else passes through unchanged. */
export function plainRoomError(message: string): string {
  const seat = /^seat unavailable \((.*)\)$/.exec(message)?.[1];
  if (seat !== undefined) return `one of the models can’t answer right now (${plainSeatReason(seat)}).`;
  if (/^no live RiffBot/i.test(message)) return "RiffBot is not running for this project. Use Ask Overlord instead.";
  if (message === "round in progress") return "A round is still running. Wait for it to finish or press Stop.";
  if (message === "room slate is empty") return "There is no outcome yet.";
  return message;
}

/** One line of model Markdown as plain text: no heading, list, bold or code marks. */
export const plainLine = (line: string): string => line.trim()
  .replace(/^(?:#{1,6}\s+|>\s*|[-*]\s+)+/, "").replace(/\s+#+$/, "")
  .replace(/\*\*(.+?)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1").trim();

const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" });

/** The start of a reply for its closed row: whole sentences until it says something, not just "Agreed." */
export function replyPreview(text: string): string {
  const line = text.split(/\r?\n/).filter(raw => !/^\s*(?:```|~~~|\|)/.test(raw)).map(plainLine).filter(raw => /[\p{L}\p{N}]/u.test(raw)).join(" ").slice(0, 600);
  let out = "";
  for (const { segment } of sentences.segment(line)) {
    out += segment;
    if (out.trim().length >= 60) break;
  }
  return out.trim();
}

/** "deepseek" -> "DeepSeek": the registry's own spelling, used only where it is the same word. */
const familySpelling = (part: string): string | undefined => {
  const label: string | undefined = Object.hasOwn(MODEL_FAMILIES, part) ? MODEL_FAMILIES[part].label : undefined;
  return label?.toLowerCase() === part ? label : undefined;
};

/** A model's name for people: "opencode-go/deepseek-v4.1-flash" reads "DeepSeek V4.1 Flash". A label that is already a name stays. */
export function modelName(seat: Pick<Seat, "label">): string {
  const label = seat.label.trim();
  if (!label || /[\sA-Z]/.test(label)) return label;
  const name = label.slice(label.lastIndexOf("/") + 1)
    .replace(/(^|-)(\d+)-(\d+)(?=-|$)/g, "$1$2.$3")
    .split(/[-:]/).filter(Boolean)
    .map(part => (part === "gpt" ? "GPT" : familySpelling(part)) ?? (/^\d+b$/.test(part) ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1)))
    .join(" ");
  return name || label;
}

/** The models' own text with this room's raw model labels swapped for their names, whole labels only. */
export function withModelNames(text: string, lineup: readonly Pick<Seat, "label">[]): string {
  const names = new Map(lineup.map(seat => [seat.label, modelName(seat)]).filter(([label, name]) => label && label !== name) as [string, string][]);
  if (!names.size) return text;
  const labels = [...names.keys()].sort((a, b) => b.length - a.length).map(label => label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return text.replace(new RegExp(`(?<![\\w/.-])(?:${labels.join("|")})(?![\\w/-]|\\.\\w)`, "g"), label => names.get(label) ?? label);
}

/** Models that cannot answer, grouped by plain reason, the most common reason first. */
export function unavailableGroups(seats: readonly TraySeat[]): { reason: string; names: string[] }[] {
  const groups = new Map<string, string[]>();
  for (const seat of seats) {
    const reason = plainSeatReason(seat.reason);
    groups.set(reason, [...groups.get(reason) ?? [], modelName(seat)]);
  }
  return [...groups].map(([reason, names]) => ({ reason, names })).sort((a, b) => b.names.length - a.names.length);
}

const UNPROBED_MODEL_RE = /not covered by the tools-off probe/i;
const isUnprobedReason = (reason?: string) => UNPROBED_MODEL_RE.test(reason ?? "");
const familyLabelOf = (family: string): string | undefined =>
  Object.hasOwn(MODEL_FAMILIES, family) ? MODEL_FAMILIES[family].label : undefined;

/**
 * Filter unavailable seats for the conference pickers:
 * - Leave out models never set up for conferences ("not covered by the tools-off probe") when another model of the
 *   same family can join (is available or pending).
 * - Keep showing models blocked for a reason that can change (usage, sign-in, switched off, app check, etc.).
 * - If no model of a family can join and it only has unprobed models, show one line for that family with its reason.
 * - Never drop a seat that is already in the lineup.
 */
export function visibleUnavailableSeats(
  allSeats: readonly TraySeat[],
  lineup: readonly Pick<Seat, "provider" | "model">[] = [],
): TraySeat[] {
  const seatKey = (s: Pick<Seat, "provider" | "model">) => `${s.provider}/${s.model}`;
  const inLineup = new Set(lineup.map(seatKey));
  const joinableFamilies = new Set(allSeats.filter(s => s.available || s.pending).map(s => s.family));
  const unavailable = allSeats.filter(s => !s.available && !s.pending);
  const changeableFamilies = new Set(unavailable.filter(s => !isUnprobedReason(s.reason)).map(s => s.family));
  const shownUnprobedFamilies = new Set<string>();
  const out: TraySeat[] = [];
  for (const seat of unavailable) {
    if (inLineup.has(seatKey(seat)) || !isUnprobedReason(seat.reason)) {
      out.push(seat);
      continue;
    }
    if (joinableFamilies.has(seat.family) || changeableFamilies.has(seat.family)) continue;
    if (shownUnprobedFamilies.has(seat.family)) continue;
    shownUnprobedFamilies.add(seat.family);
    const label = familyLabelOf(seat.family);
    out.push(label ? { ...seat, label } : seat);
  }
  return out;
}

/** The one line that stands in for every model that cannot answer. */
export function unavailableLine(seats: readonly TraySeat[]): string {
  const groups = unavailableGroups(seats);
  const count = `${seats.length} ${seats.length === 1 ? "model" : "models"} can’t join`;
  return groups.length ? `${count}: ${groups.length > 1 ? "mostly " : ""}${groups[0].reason}` : count;
}

export type SeatProblem = { index: number; label: string; reason: string; detail: string };

/** Seated models that cannot answer now. An empty list of known seats (not loaded yet) proves nothing, so it reports none. */
export function seatProblems(lineup: readonly Seat[], seats: readonly TraySeat[]): SeatProblem[] {
  if (!seats.length) return [];
  return lineup.flatMap((seat, index) => {
    const live = seats.find(s => s.provider === seat.provider && s.model === seat.model);
    if (live?.available || live?.pending) return [];
    return [{ index, label: modelName(seat), detail: live?.reason ?? "", reason: live ? plainSeatReason(live.reason) : "no longer offered" }];
  });
}

export type SlatePoints = { agree: string[]; disagree: string[] };

/**
 * The Slate's own "agree" and "disagree" sections, as the finalizer wrote them. Null when it has neither: agreement is
 * never guessed from the replies. "- None" means the finalizer looked and found nothing, so it reads as an empty list.
 */
export function slatePoints(slate: string): SlatePoints | null {
  const points: SlatePoints = { agree: [], disagree: [] };
  let found = false;
  let into: string[] | null = null;
  let fenced = false;
  for (const raw of slate.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (fenced || !line) continue;
    const heading = /^#{1,6}\s+(.+?)\s*#*$/.exec(line)?.[1] ?? /^\*\*([^*]+)\*\*:?$/.exec(line)?.[1];
    if (heading) {
      into = /\bdisagree/i.test(heading) ? points.disagree : /\bagree/i.test(heading) ? points.agree : null;
      if (into) found = true;
      continue;
    }
    if (!into) continue;
    const item = /^(?:[-*•]|\d{1,3}[.)])\s+(.*)$/.exec(line);
    const text = (item ? item[1] : line).trim();
    if (/^(none|nothing|n\/a)\b.{0,12}$/i.test(text)) continue;
    // A wrapped line continues the bullet above it.
    if (!item && into.length) into[into.length - 1] += ` ${text}`;
    else into.push(text);
  }
  return found ? points : null;
}

/** Headings as bold lines and list marks as bullets, for the guest renderer, which knows bold and code but not those. */
export function readableMarkdown(text: string): string {
  let fenced = false;
  return text.split(/\r?\n/).map(line => {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; return line; }
    if (fenced) return line;
    const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*$/.exec(line)?.[1];
    // Older outcomes carry the server's own heading, which calls the models seats.
    if (heading) return `**${heading.replace(/\*\*/g, "").replace(/^Where the seats (agree|disagree)$/i, "Where the models $1")}**`;
    return line.replace(/^(\s*)[-*]\s+/, "$1• ");
  }).join("\n");
}

/** A room name from the topic: its first line with words, without list or heading marks. */
export function topicTitle(topic: string): string {
  const line = topic.split(/\r?\n/).map(l => l.replace(/^[\s#>*-]+/, "").replace(/\*\*/g, "").trim()).find(Boolean) ?? "";
  if (line.length <= 80) return line || "Conference";
  return `${line.slice(0, 79).replace(/\s+\S*$/, "")}…`;
}

/** The whole conference as one Markdown document: every round, who said what, then the Slate. */
export function roomTranscript(room: Room): string {
  const out = [`# ${room.title}`];
  room.rounds.forEach((round, i) => {
    out.push(`## Round ${i + 1}`, "### Owner", round.owner);
    if (round.images?.length) out.push(`Images: ${round.images.map(image => image.name).join(", ")}`);
    for (const reply of round.replies) {
      out.push(`### ${modelName(reply.seat)}`, reply.status === "ok" ? reply.text
        : `_No answer: ${reply.status === "timeout" ? plainTimeoutText(reply) : (reply.error || "failed")}_`);
    }
    if (round.status !== "done") out.push(`_${ROUND_STATUS_LABELS[round.status]}._`);
    const notice = roundFinalizerNotice(round);
    if (notice) out.push(notice);
  });
  if (room.slate.trim()) out.push("## Outcome", room.slate);
  return out.join("\n\n") + "\n";
}

export type SlateCardPreview = { items: { text: string; section: string }[]; fallback: boolean; omitted: number };

/** Preview the Inbox to-dos that turning this Slate into to-dos will create (matches server parser). */
export function previewSlateCards(slate: string): SlateCardPreview {
  return parseSlateItems(slate) as SlateCardPreview;
}

/** Build the exact title an Inbox to-do will get from one Slate item (shared with server). */
export function slateCardTitle(text: string, maxChars = 84): string {
  return formatSlateCardTitle(text, maxChars) as string;
}

/** Full Slate item text with markdown marks stripped and no truncation (for preview and result lists). */
export function slateCardFullText(text: string): string {
  return (cleanSlateItemText(text) as string) || "Conference item";
}

/** Clip text at a word boundary with "…" when cut (shared with server). */
export function clipWords(text: string, maxChars: number): string {
  return clipAtWord(text, maxChars) as string;
}

/** True when the latest finished round's finalizer timed out, errored, or left an empty/missing Slate (and owner has not saved a later outcome). */
export function canRetryFinalizer(room: Pick<Room, "lineup" | "finalizer" | "slate" | "slateFlagged" | "slateEditedAfterRound" | "rounds">): boolean {
  if (!room.lineup.length || !room.rounds.length) return false;
  const latest = room.rounds[room.rounds.length - 1];
  if (!latest || latest.status === "running") return false;
  if (room.slate.trim()) {
    if (room.slateEditedAfterRound && room.slateEditedAfterRound === latest.roundId) return false;
    if (typeof latest.slateAfter === "string" && room.slate !== latest.slateAfter) return false;
  }
  const seatIndex = Number.isInteger(room.finalizer) && room.lineup[room.finalizer]
    ? room.finalizer
    : room.lineup.length - 1;
  const reply = latest.replies.find(r => r.seatIndex === seatIndex);
  return Boolean(room.slateFlagged || !room.slate.trim() || !reply || reply.status !== "ok" || !latest.slateParseOk);
}

/** Filter rooms by case-insensitive whitespace-separated terms across title and Slate text. */
export function filterRooms<T extends { title: string; slate?: string }>(rooms: readonly T[], query: string): T[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [...rooms];
  return rooms.filter(room => {
    const haystack = `${room.title}\n${room.slate ?? ""}`.toLowerCase();
    return terms.every(term => haystack.includes(term));
  });
}

export type CreatedInboxState<T extends { id: string }> = {
  cards: T[];
  replayed: boolean;
  fallback: boolean;
  omitted?: number;
  remaining: number;
};

/** Combine the result of a "first" or "rest" to-inbox call into the displayed card list, deduping by id. */
export function mergeCreatedInboxCards<T extends { id: string }>(
  prev: CreatedInboxState<T> | null,
  result: Omit<CreatedInboxState<T>, "remaining"> & { remaining?: number },
  batch: "first" | "rest",
): CreatedInboxState<T> {
  if (batch === "rest" && prev) {
    const seen = new Set(prev.cards.map(c => c.id));
    const cards = [...prev.cards];
    for (const card of result.cards) {
      if (!seen.has(card.id)) {
        seen.add(card.id);
        cards.push(card);
      }
    }
    return {
      cards,
      replayed: prev.replayed && result.replayed,
      fallback: prev.fallback || result.fallback,
      omitted: 0,
      remaining: 0,
    };
  }
  return {
    cards: result.cards,
    replayed: result.replayed,
    fallback: result.fallback,
    omitted: result.omitted,
    remaining: result.remaining ?? 0,
  };
}

/** Whether the mock-skin room shows its full bottom composer instead of the slim chat-first row. */
export function shouldShowConferenceComposer({
  roundCount,
  hasUnsentText,
  hasStagedImages,
  hasProjectChat,
  expanded,
}: {
  roundCount: number;
  hasUnsentText: boolean;
  hasStagedImages: boolean;
  hasProjectChat: boolean;
  expanded: boolean;
}): boolean {
  return expanded || roundCount === 0 || hasUnsentText || hasStagedImages || !hasProjectChat;
}

/** Short pointer pasted into the project chat draft when continuing a room in chat. */
export function conferenceChatPointer(room: Pick<Room, "id" | "title">): string {
  const title = room.title.trim().replace(/\s+/g, " ") || "Conference";
  return `Conference: ${title}\nroom: ${room.id}\n`;
}

/** True when `draft` already has a whole-line `room: <roomId>` pointer (not a substring match). */
export function hasConferenceChatPointer(draft: string, roomId: string): boolean {
  if (!roomId) return false;
  const escaped = roomId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^[ \\t]*room:[ \\t]*${escaped}[ \\t]*$`, "m").test(draft.replace(/\r\n?/g, "\n"));
}

export const transcriptFileName = (title: string) =>
  `${title.toLowerCase().normalize("NFKD").replace(/\p{M}+/gu, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "conference"}.md`;
