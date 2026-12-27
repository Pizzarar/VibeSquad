// Single shared sender rule for runner input rows (timeline, handoff, recap, recovery).
// Known automatic server texts and legacy rows carrying both owner:true and serverPing:true are always server rows.

export const RETIRED_LEAD_NUDGE_RE =
  /(?:^|\s)Wrap up:\s*stop dispatching\b|VibeSquad automatic context-limit notice\b|stop dispatching new blocks,\s*let in-flight workers finish|this chat is near its size limit\.\s*(?:Nothing is paused|Start no new block)|with your Judgment \(max 40 lines; never edit ~\/\.vibesquad files by hand\),\s*then run handoff_lead/i;

const KNOWN_AUTO_SERVER_RES = [
  /^Restart requested\b/,
  /^Restart request rr-[0-9A-Za-z-]+ \(tip /,
  /^restart-done:\s+the\s+VS\s+restart\s+finished\b/,
  /^(?:Watch w-[0-9a-f]+ (?:complete\b|finished\b|stall\b)|Verdicts \(read in code from each agent's own )/,
  /^New team log event in lane /,
  /^(?:You are idle with open work: |Lane \S+ went idle again on ")/,
  /^\[VibeSquad automatic message, not from the owner\]/i,
  /^\s*\/compact\b/i,
  /^Write handoff now: run\b/i,
  /^Context check: you are\b/i,
  RETIRED_LEAD_NUDGE_RE,
];

export function isRetiredLeadNudgeText(text) {
  return typeof text === "string" && text.length > 0 && RETIRED_LEAD_NUDGE_RE.test(text);
}

export function isKnownAutoServerText(text) {
  return typeof text === "string" && text.length > 0 && KNOWN_AUTO_SERVER_RES.some((re) => re.test(text));
}

export function inputSender(row) {
  if (!row || typeof row !== "object") return "owner";
  if (typeof row.senderId === "string" && row.senderId) return row.senderId;
  if (row.serverPing === true || isKnownAutoServerText(row.text)) return "server";
  if (typeof row.origin === "string" && row.origin) return row.origin;
  if (row.resume === true) return "resume";
  if (row.owner === false) return "server";
  return "owner";
}

export function isOwnerInputRow(row) {
  return Boolean(row && row.type === "input" && row.owner === true && inputSender(row) === "owner");
}
