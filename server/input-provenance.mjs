export const OWNER_RESEND_CONFLICT = "OWNER_RESEND_CONFLICT";

// Single shared sender rule for runner input rows (timeline, handoff, recap, recovery, read hint).
// Marks only, never wording: a server or agent sender mark means not the owner; otherwise owner:true means the owner.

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
