export type ConferenceLaunchSpec = {
  title: string;
  seats: string[];
  docs: string[];
  room?: string;
  pitch?: string;
};

function pitchText(lines: string[]): string {
  const content = lines.filter(line => line.trim());
  if (!content.length) return "";
  const indent = content.reduce((min, line) => Math.min(min, line.search(/\S/)), Infinity);
  return lines.map(line => line.slice(indent)).join("\n").trim();
}

const TOP_FIELD = /^(\s*)(title|seats|lineup|docs?|context|pitch|room)\s*:(.*)$/i;

/** Parse one timeline code token (body, or a complete vs:conference fence). */
export function parseConferenceLaunch(rawBlock: string): ConferenceLaunchSpec | null {
  const lines = rawBlock.replace(/\r\n?/g, "\n").trim().split("\n");
  if (/^```\s*vs:conference\s*$/i.test(lines[0])) {
    lines.shift();
    if (lines.pop()?.trim() !== "```") return null;
  } else if (/^(```|~~~)/.test(lines[0])) return null;
  let title = "";
  const seats: string[] = [];
  const docs: string[] = [];
  let room = "";
  let pitch = "";
  let pitchFirst = "";
  let pitchLines: string[] = [];
  let inDocs = false;
  let inPitch = false;
  let pitchIndent = 0;
  let pitchBodyMode: "unknown" | "indented" | "unindented" = "unknown";

  const flushPitch = () => {
    if (!inPitch) return;
    const body = [pitchFirst, pitchText(pitchLines)].filter(Boolean).join("\n");
    if (body) pitch = pitch ? `${pitch}\n${body}` : body;
    pitchFirst = "";
    pitchLines = [];
    inPitch = false;
    pitchBodyMode = "unknown";
  };

  for (const line of lines) {
    const field = TOP_FIELD.exec(line);
    const indent = field ? field[1].length : line.search(/\S/);
    // Once an unindented pitch body starts (at or before pitch's own indent), keep the rest
    // literal so prose lines like "Context: ..." or "Title: ..." stay in the pitch.
    // End the pitch on a top-level field line only when the body is indented deeper than pitch:
    // (or before any body lines have started, e.g. a single-line inline pitch followed by docs:).
    const isField = Boolean(field && (!inPitch || (pitchBodyMode !== "unindented" && indent <= pitchIndent)));
    if (isField && field) {
      flushPitch();
      const key = field[2].toLowerCase();
      const value = field[3].trim();
      inDocs = key === "docs" || key === "doc" || key === "context";
      if (key === "title") title = value.slice(0, 128).trimEnd();
      else if (key === "room") room = value.slice(0, 128).trim();
      else if (key === "seats" || key === "lineup") {
        for (const seat of value.split(/->|→|,/)) if (seat.trim()) seats.push(seat.trim());
      } else if (inDocs) {
        for (const path of value.replace(/^-\s+/, "").split(",")) if (path.trim()) docs.push(path.trim());
      } else if (key === "pitch") {
        inPitch = true;
        pitchIndent = indent;
        pitchBodyMode = "unknown";
        pitchFirst = value === "|" || value === "|-" ? "" : value;
      }
    } else if (inPitch) {
      if (pitchBodyMode === "unknown" && line.trim()) {
        pitchBodyMode = indent > pitchIndent ? "indented" : "unindented";
      }
      pitchLines.push(line);
    } else if (inDocs) {
      for (const path of line.trim().replace(/^-\s+/, "").split(",")) if (path.trim()) docs.push(path.trim());
    }
  }
  flushPitch();
  if (!title && !seats.length && !docs.length && !pitch && !room) return null;
  return { title: title || "Conference", seats, docs, ...(room ? { room } : {}), ...(pitch ? { pitch } : {}) };
}

/** The seat a requested name means: its label, its model id, or the last part of a model id like "grok-sub/grok-4.7". */
function findNamedSeat<T extends { label: string; model: string }>(name: string, seats: readonly T[]): T | undefined {
  const key = name.trim().toLowerCase();
  return seats.find(s => s.label.toLowerCase() === key)
    ?? seats.find(s => s.model.toLowerCase() === key)
    ?? seats.find(s => s.model.includes("/") && s.model.toLowerCase().split("/").at(-1) === key);
}

/** Keep the original live seat objects and requested order, including repeats. A seat whose availability check is still
 * running (`pending`) is neither resolved nor unavailable: the caller holds the launch until it has a verdict. */
export function resolveConferenceSeats<T extends { label: string; model: string; available?: boolean; pending?: boolean }>(
  names: readonly string[], seats: readonly T[],
) {
  const resolved: T[] = [];
  const unknown: string[] = [];
  const unavailable: string[] = [];
  const pending: string[] = [];
  for (const name of names) {
    const seat = findNamedSeat(name, seats);
    if (!seat) unknown.push(name);
    else if (seat.pending === true) pending.push(name);
    else if (seat.available === false) unavailable.push(name);
    else resolved.push(seat);
  }
  return { resolved, unknown, unavailable, pending };
}

/** Format an unavailable seat name with its availability reason when known (e.g. "Grok (capped)"). */
export function formatUnavailableSeat<T extends { label: string; model: string; reason?: string }>(
  name: string, seats: readonly T[],
): string {
  const seat = findNamedSeat(name, seats);
  const reason = seat?.reason?.trim();
  return reason ? `${name} (${reason})` : name;
}

const SAFE_ROOM_ID = /^[\w-]+$/;

/** Room IDs accepted by /__vibesquad/conference/rooms/:id. */
export function isSafeRoomId(id: string): boolean {
  return SAFE_ROOM_ID.test(id);
}

/** Reject a room that belongs to another squad. Agent-supplied `room:` ids must carry a matching squad. */
export function checkConferenceRoomSquad(
  room: { squad?: string } | null | undefined,
  squad: string,
  fromFence: boolean,
): string | null {
  if (!room) return "Conference room not found.";
  if (room.squad !== undefined ? room.squad !== squad : fromFence) {
    return "This conference is not in this squad.";
  }
  return null;
}

type CardRoundLike = {
  status: string;
  replies?: readonly { status: string; text?: string }[];
};
type CardRoomLike = {
  lineup?: readonly unknown[];
  slate?: string;
  slateFlagged?: boolean;
  relayActive?: boolean;
  rounds?: readonly CardRoundLike[];
};

const CARD_STATUS_LABELS: Record<string, string> = {
  running: "Running",
  done: "Complete",
  stopped: "Stopped",
  interrupted: "Interrupted by restart",
};

function cleanPlainText(text: string): string {
  return text
    .split(/\r?\n/)
    .filter(line => !/^\s*(?:```|~~~)/.test(line))
    .map(line => line.trim()
      .replace(/^(?:#{1,6}\s+|>\s*|[-*]\s+)+/, "")
      .replace(/\s+#+$/, "")
      .replace(/\*\*(.+?)\*\*/g, "$1")
      .replace(/`([^`]+)`/g, "$1")
      .trim())
    .filter(Boolean)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function clipTextAtWord(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const clipped = text.slice(0, maxChars).replace(/[\uD800-\uDBFF]$/, "");
  const boundary = clipped.search(/\s(?=\S*$)/u);
  return `${(boundary > 0 ? clipped.slice(0, boundary) : clipped).trimEnd()}…`;
}

/** Short plain-text status line for a conference card's latest round. */
export function conferenceCardStatusLine(room: CardRoomLike): string {
  const rounds = room.rounds ?? [];
  if (!rounds.length) return "Ready · no rounds yet";
  const latest = rounds[rounds.length - 1];
  const n = rounds.length;
  const replies = latest.replies ?? [];
  const okCount = replies.filter(r => r.status === "ok").length;
  const unanswered = replies.filter(r => r.status !== "ok").length;
  if (latest.status === "running") {
    if (room.relayActive === false) return `Round ${n} · Interrupted by restart`;
    const total = room.lineup?.length ?? 0;
    return total > 0
      ? `Round ${n} · Running (${replies.length}/${total} answered)`
      : `Round ${n} · Running`;
  }
  const label = CARD_STATUS_LABELS[latest.status] ?? latest.status;
  if (latest.status === "done" && unanswered > 0) {
    return `Round ${n} · ${label}, ${unanswered} gave no answer`;
  }
  if (latest.status === "stopped" && okCount > 0) {
    return `Round ${n} · ${label} (${okCount} answered)`;
  }
  return `Round ${n} · ${label}`;
}

/** Short outcome preview shown on a chat conference card when the latest round is finished. */
export function conferenceOutcomePreview(room: CardRoomLike, maxChars = 220): string {
  const rounds = room.rounds ?? [];
  if (!rounds.length) return "";
  const latest = rounds[rounds.length - 1];
  if (latest.status === "running") return "";
  const slate = typeof room.slate === "string" ? cleanPlainText(room.slate) : "";
  if (slate) return clipTextAtWord(slate, maxChars);
  const okReplies = (latest.replies ?? []).filter(r => r.status === "ok" && typeof r.text === "string" && r.text.trim());
  if (latest.status === "stopped" && okReplies.length) {
    return `Stopped early · ${okReplies.length} answered.`;
  }
  if (room.slateFlagged) return "No outcome written yet.";
  if (okReplies.length) {
    const last = cleanPlainText(okReplies[okReplies.length - 1].text ?? "");
    if (last) return clipTextAtWord(last, maxChars);
  }
  return "";
}

/** Whether the chat card's Send button should be enabled. */
export function canSendConferenceReply(latestStatus: string | undefined, text: string, sending: boolean): boolean {
  return !sending && latestStatus !== "running" && text.trim().length > 0;
}

/** Poll only while the card is visible, the tab is visible, the room is accepted, and a round is running. */
export function shouldPollConferenceCard({ status, visible, tabVisible, rejected }: {
  status: string | undefined;
  visible: boolean;
  tabVisible: boolean;
  rejected: boolean;
}): boolean {
  return Boolean(visible && tabVisible && !rejected && status === "running");
}
