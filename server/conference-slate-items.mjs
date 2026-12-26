// Pure Slate item parser shared between server (conference-room.mjs) and client (conferenceRoomLogic.ts).
// Zero Node-only dependencies so both Vite and Node can import it directly.

const PLACEHOLDER_ITEM = /^(?:none|nothing|n\/a|no\s+(?:items|points|decisions|questions|agreements|disagreements))\b.{0,16}$/i;
const DEFAULT_MAX_ITEMS = 50;

function stripHeadingMarks(line) {
  return line.replace(/\*\*/g, "").replace(/^Where the seats (agree|disagree)$/i, "Where the models $1").trim();
}

/**
 * Extract concrete bullet/numbered items from a finished Conference Slate.
 * If no clear items exist, returns a single fallback item with the whole Slate
 * rather than guessing how to split prose.
 */
export function parseSlateItems(slate, { maxItems = DEFAULT_MAX_ITEMS } = {}) {
  const trimmed = typeof slate === "string" ? slate.trim() : "";
  if (!trimmed) return { items: [], fallback: false };

  const items = [];
  let section = "";
  let fenced = false;
  let lastWasItem = false;

  for (const raw of trimmed.split(/\r?\n/)) {
    const line = raw.trim();
    if (/^(?:```|~~~)/.test(line)) {
      fenced = !fenced;
      lastWasItem = false;
      continue;
    }
    if (fenced) continue;
    if (!line) {
      lastWasItem = false;
      continue;
    }

    const heading = /^#{1,6}\s+(.+?)\s*#*$/.exec(line)?.[1] ?? /^\*\*([^*]+)\*\*:?$/.exec(line)?.[1];
    if (heading) {
      section = stripHeadingMarks(heading);
      lastWasItem = false;
      continue;
    }

    const bullet = /^(?:[-*•]|\d{1,3}[.)])\s+(.*)$/.exec(line);
    if (bullet) {
      const text = bullet[1].trim();
      if (!text || PLACEHOLDER_ITEM.test(text)) {
        lastWasItem = false;
        continue;
      }
      if (items.length < maxItems) {
        items.push({ text, section });
        lastWasItem = true;
      } else {
        lastWasItem = false;
      }
      continue;
    }

    // Continuation line right after a bullet extends that bullet.
    if (lastWasItem && items.length && !line.startsWith("|") && !line.startsWith(">")) {
      items[items.length - 1].text += ` ${line}`;
    } else {
      lastWasItem = false;
    }
  }

  if (items.length === 0) {
    return { items: [{ text: trimmed, section: "" }], fallback: true };
  }
  return { items, fallback: false };
}

/** Format one Slate item into the Inbox card body with room provenance. */
export function formatSlateCardText(item, roomTitle, roomId) {
  const cleanTitle = String(roomTitle || "Conference").replace(/[\r\n]+/g, " ").trim().slice(0, 140) || "Conference";
  const section = item.section ? ` (${item.section})` : "";
  return `${item.text}\nFrom conference "${cleanTitle}"${section} [room:${roomId}]`;
}
