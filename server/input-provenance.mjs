// Single shared sender rule for runner input rows (timeline, handoff, recap, recovery, read hint).
// Marks only, never wording: a server or agent sender mark means not the owner; otherwise owner:true means the owner.

// Exact opening sentences of retired automatic context-limit notices (lead, worker, reviewer, Buddy).
// Never matches the current 250k WRITE_HANDOFF_PROMPT ("Write handoff now: run ...").
export const RETIRED_LEAD_NUDGE_PREFIXES = Object.freeze([
  "Wrap up: stop dispatching new blocks, let in-flight workers finish",
  "VibeSquad automatic context-limit notice (not from the owner): this chat is near its size limit.",
  "Context check: you are past the worker WIP checkpoint. Commit WIP now",
  "Context check: you are past the worker WIP checkpoint. Read-only role: do NOT commit or edit files",
  "Context check: you are past the worker soft limit. Wrap up now: start no new work, commit your WIP",
  "Context check: you are past the worker soft limit. Wrap up now: start no new work, make NO commits",
  "Context check: you are past the warn threshold.",
]);

// Exact sentence shapes of the retired worker size notices sent to coordinators (removed in hub-worker-no-wrap).
const RETIRED_WORKER_SIZE_NOTICE_RES = Object.freeze([
  /^[^\r\n]+ \([^)\s]+\) at \d+k: wrap-up nudge not delivered \([^)\r\n]+\); spawn a fresh worker from its final note\.$/,
  /^[^\r\n]+ \([^)\s]+\) at \d+k: wrapping; VS will continue the work itself if it ends with CONTINUE:\.$/,
  /^[^\r\n]+ \([^)\s]+\) at \d+k: wrapping; spawn a fresh worker from its final note\.$/,
  /^[^\r\n]+ \([^)\s]+\) at \d+k and still running: respawn fresh now\. VS will not cancel it; you decide\.(?:\n\nIts last message:\n[\s\S]*)?$/,
]);

export function isRetiredLeadNudgeText(text) {
  if (typeof text !== "string" || !text.length) return false;
  const s = text.trimStart();
  return RETIRED_LEAD_NUDGE_PREFIXES.some((prefix) => s.startsWith(prefix));
}

function isRetiredWorkerSizeNoticeText(text) {
  if (typeof text !== "string" || !text.length) return false;
  const s = text.trim();
  return RETIRED_WORKER_SIZE_NOTICE_RES.some((re) => re.test(s));
}

export function inputSender(row) {
  if (!row || typeof row !== "object") return "owner";
  if (typeof row.senderId === "string" && row.senderId) return row.senderId;
  if (row.serverPing === true) return "server";
  if (typeof row.origin === "string" && row.origin) return row.origin;
  if (row.resume === true) return "resume";
  if (row.owner === false) return "server";
  return "owner";
}

export function isOwnerInputRow(row) {
  return Boolean(row && row.type === "input" && row.owner === true && inputSender(row) === "owner");
}

// The one use of wording left: drop leftover retired 150k lead nudges and retired worker size notices
// only when the row is already proven to be from the server (never owner or agent rows).
export function isRetiredLeadNudgeRow(row) {
  if (!row || typeof row !== "object") return false;
  if (row.type !== undefined && row.type !== "input") return false;
  if (inputSender(row) !== "server") return false;
  return isRetiredLeadNudgeText(row.text) || isRetiredWorkerSizeNoticeText(row.text);
}
