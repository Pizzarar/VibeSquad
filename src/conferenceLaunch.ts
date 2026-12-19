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
  let inDocs = false;
  for (const [i, line] of lines.entries()) {
    const field = /^\s*(title|seats|lineup|docs?|pitch)\s*:(.*)$/i.exec(line);
    const key = field?.[1].toLowerCase();
    const value = (field?.[2] ?? line).trim();
    if (key) inDocs = key === "docs" || key === "doc";
    if (key === "title") title = value.slice(0, 128).trimEnd();
    else if (key === "seats" || key === "lineup") {
      for (const seat of value.split(/->|→|,/)) if (seat.trim()) seats.push(seat.trim());
    } else if (inDocs) {
      for (const path of value.replace(/^-\s+/, "").split(",")) if (path.trim()) docs.push(path.trim());
    } else if (key === "pitch") {
      // The rest is literal, including lines that look like fields.
      const first = value === "|" || value === "|-" ? "" : value;
      pitch = [first, pitchText(lines.slice(i + 1))].filter(Boolean).join("\n");
      break;
    }
  }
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
