export type ConferenceLaunchSpec = {
  title: string;
  seats: string[];
  docs: string[];
  pitch?: string;
};

function pitchText(lines: string[]): string {
  const content = lines.filter(line => line.trim());
  if (!content.length) return "";
  const indent = content.reduce((min, line) => Math.min(min, line.search(/\S/)), Infinity);
  return lines.map(line => line.slice(indent)).join("\n").trim();
}

const TOP_FIELD = /^(\s*)(title|seats|lineup|docs?|context|pitch)\s*:(.*)$/i;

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
  let pitch = "";
  let pitchFirst = "";
  let pitchLines: string[] = [];
  let inDocs = false;
  let inPitch = false;
  let pitchIndent = 0;

  const flushPitch = () => {
    if (!inPitch) return;
    const body = [pitchFirst, pitchText(pitchLines)].filter(Boolean).join("\n");
    if (body) pitch = pitch ? `${pitch}\n${body}` : body;
    pitchFirst = "";
    pitchLines = [];
    inPitch = false;
  };

  for (const line of lines) {
    const field = TOP_FIELD.exec(line);
    const indent = field ? field[1].length : line.search(/\S/);
    // Inside a multiline pitch, indented lines stay literal even if they look like fields
    // (e.g. "  title: still part of the pitch"). A field at or before pitch's own indent
    // starts the next top-level field (e.g. docs: or context: after pitch: |).
    const isField = Boolean(field && (!inPitch || indent <= pitchIndent));
    if (isField && field) {
      flushPitch();
      const key = field[2].toLowerCase();
      const value = field[3].trim();
      inDocs = key === "docs" || key === "doc" || key === "context";
      if (key === "title") title = value.slice(0, 128).trimEnd();
      else if (key === "seats" || key === "lineup") {
        for (const seat of value.split(/->|→|,/)) if (seat.trim()) seats.push(seat.trim());
      } else if (inDocs) {
        for (const path of value.replace(/^-\s+/, "").split(",")) if (path.trim()) docs.push(path.trim());
      } else if (key === "pitch") {
        inPitch = true;
        pitchIndent = indent;
        pitchFirst = value === "|" || value === "|-" ? "" : value;
      }
    } else if (inPitch) {
      pitchLines.push(line);
    } else if (inDocs) {
      for (const path of line.trim().replace(/^-\s+/, "").split(",")) if (path.trim()) docs.push(path.trim());
    }
  }
  flushPitch();
  if (!title && !seats.length && !docs.length && !pitch) return null;
  return { title: title || "Conference", seats, docs, ...(pitch ? { pitch } : {}) };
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
    const key = name.trim().toLowerCase();
    const seat = seats.find(s => s.label.toLowerCase() === key)
      ?? seats.find(s => s.model.toLowerCase() === key);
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
  const key = name.trim().toLowerCase();
  const seat = seats.find(s => s.label.toLowerCase() === key)
    ?? seats.find(s => s.model.toLowerCase() === key);
  const reason = seat?.reason?.trim();
  return reason ? `${name} (${reason})` : name;
}
