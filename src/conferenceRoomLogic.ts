import type { Room, Seat, TraySeat } from "./conferenceRoomClient.ts";

/** A seat's unavailable reason in the owner's words. The server's own text stays available as a tooltip. */
export function plainSeatReason(reason?: string): string {
  const text = reason?.trim().replace(/^unavailable:\s*/i, "") ?? "";
  if (!text) return "unavailable right now";
  if (/^capped\b/i.test(text)) return "usage limit reached";
  if (/^disabled\b/i.test(text)) return "switched off";
  if (/no isolated auth/i.test(text)) return "its sign-in can't be kept separate for a conference";
  if (/tools-off mode|not covered by the tools-off probe/i.test(text)) return "not set up for conferences";
  if (/not the tools-off-probed version/i.test(text)) return "its app was updated and needs a safety check first";
  if (/could not read|no recognizable version|launcher script|changed while/i.test(text)) return "its app didn't answer the check";
  return text;
}

export type SeatProblem = { index: number; label: string; reason: string; detail: string };

/** Seated models that cannot answer now. An empty list of known seats (not loaded yet) proves nothing, so it reports none. */
export function seatProblems(lineup: readonly Seat[], seats: readonly TraySeat[]): SeatProblem[] {
  if (!seats.length) return [];
  return lineup.flatMap((seat, index) => {
    const live = seats.find(s => s.provider === seat.provider && s.model === seat.model);
    if (live?.available || live?.pending) return [];
    return [{ index, label: seat.label, detail: live?.reason ?? "", reason: live ? plainSeatReason(live.reason) : "no longer offered" }];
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
    if (heading) return `**${heading.replace(/\*\*/g, "")}**`;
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
      out.push(`### ${reply.seat.label}`, reply.status === "ok" ? reply.text
        : `_No answer: ${reply.error || (reply.status === "timeout" ? "timed out" : "failed")}_`);
    }
    if (round.status !== "done") out.push(`_Round ${round.status === "running" ? "still running" : round.status}._`);
  });
  if (room.slate.trim()) out.push("## Slate", room.slate);
  return out.join("\n\n") + "\n";
}

export const transcriptFileName = (title: string) =>
  `${title.toLowerCase().normalize("NFKD").replace(/\p{M}+/gu, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "conference"}.md`;
