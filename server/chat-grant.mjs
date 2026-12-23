// B1 (Try first, review after): owner approves a single-use Review round-cap override from chat with a plain "yes".
// Flow:
//   1. The Squad's live Overlord (verified server-side via isLiveOverlordWinner) registers an ask via POST /__vibesquad/chat-grant/ask.
//   2. The server itself posts the exact wording into owner chat (the Overlord's chat thread).
//   3. The next owner-actor chat message (caller.kind === "owner" from request auth, never body/agent/MCP) that is a clear yes
//      mints one grant via review-override-grants.mjs mintGrant, bound to the ask's caller+lane, single use, marked delivered
//      only after the server's confirmation reply is posted.
// Replay defense: each minting message id is claimed O_CREAT|O_EXCL|O_NOFOLLOW in <VIBESQUAD_HOME>/override-grants/<team>/chat-msg-<id>.json.
import { randomBytes } from "node:crypto";
import { closeSync, constants as fsc, lstatSync, mkdirSync, openSync, writeSync } from "node:fs";
import { join } from "node:path";
import { isLiveAgent, isLiveOverlordWinner, isRetiredAgent, loadTeamsRegistry } from "./identity.mjs";
import { GRANT_REF_PREFIX, GRANT_TTL_MS, grantDir, markGrantDelivered, mintGrant } from "./review-override-grants.mjs";

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RN_ID_RE = /^rn-[A-Za-z0-9_-]{1,64}$/;
const MAX_OPEN_ASKS = 10;
const EXPIRED_KEEP_MS = 60 * 60 * 1000;
const MAX_WORDING_CHARS = 2000;
const MAX_BRANCH_CHARS = 128;
// Single-line, whole-message, case/punct-insensitive fixed yes set. Rejects quotes (>), ?, commas, multiline text.
const CLEAR_YES_RE = /^(?:yes|y|yep|yeah|ok|go|do +it|send +it)[.!]*$/i;

/** askId -> ask (in-memory only, like live grants; server restart drops ungranted asks). */
const openAsks = new Map();
/** askId -> expired ask waiting to be reported once on the next owner message to that chat. */
const expiredAsks = new Map();

export function isClearYes(text) {
  if (typeof text !== "string" || /[\r\n]/.test(text)) return false;
  const s = text.trim();
  return s.length > 0 && CLEAR_YES_RE.test(s);
}

const agentLabels = (a) => (a?.labels && typeof a.labels === "object" ? a.labels : a?.config?.labels && typeof a.config.labels === "object" ? a.config.labels : a ?? {});

function realDir(p, { recursive = false } = {}) {
  try { mkdirSync(p, { recursive, mode: 0o700 }); } catch (e) { if (e?.code !== "EEXIST") throw e; }
  const st = lstatSync(p);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw Object.assign(new Error(`override-grants path ${p} is a symlink or not a directory`), { code: "GRANT_DIR_UNSAFE" });
  }
}

function claimMessageLedger(team, msgId, askId, { homeDir, now }) {
  const dir = grantDir(team, homeDir);
  realDir(join(dir, ".."), { recursive: true });
  realDir(dir);
  const file = join(dir, `chat-msg-${msgId}.json`);
  try {
    const fd = openSync(file, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | fsc.O_NOFOLLOW, 0o600);
    try { writeSync(fd, JSON.stringify({ msgId, askId, claimedAt: new Date(now).toISOString() })); } finally { closeSync(fd); }
    return true;
  } catch (e) {
    if (e?.code === "EEXIST") return false;
    throw e;
  }
}

function sweepExpired(targetAgentId, now) {
  for (const [id, ask] of openAsks) {
    if (now >= ask.expiresAt) {
      openAsks.delete(id);
      if (!targetAgentId || ask.overlordId === targetAgentId) expiredAsks.set(id, ask);
    }
  }
  for (const [id, ask] of expiredAsks) if (now - ask.expiresAt >= EXPIRED_KEEP_MS) expiredAsks.delete(id);
}

const defaultPostChat = (backend, appendLog) => async ({ team, lane, targetAgentId, askId, kind, text }) => {
  if (typeof appendLog === "function" && team && lane) {
    appendLog({ teamId: team, laneId: lane, agent: "server", type: "decision", text: `chat-grant ${kind} (${askId || "none"}): ${text}`, refs: askId ? [`chat-grant:${askId}`] : [] });
  }
  if (typeof backend?.sendAgentPrompt === "function" && targetAgentId) {
    await backend.sendAgentPrompt(targetAgentId, text, { serverPing: true });
  }
};

function bad(status, error) { return Object.assign(new Error(error), { status }); }

/** Registers one open review-override ask for the verified live Overlord and posts its exact wording into owner chat. */
export async function registerChatGrantAsk({ caller, body, agents, teams, postChat, now = Date.now(), homeDir: _h } = {}) {
  if (caller?.kind !== "agent" || caller.role !== "lead" || caller.overlord !== true || !caller.team) {
    throw bad(403, "only the Squad's live Overlord may register a chat grant ask");
  }
  const team = String(caller.team);
  if (!isLiveOverlordWinner(agents, teams, team, String(caller.id))) {
    throw bad(403, "caller is not the Squad's unique live Overlord");
  }
  const targetCaller = String(body?.caller ?? "").trim();
  const lane = String(body?.lane ?? "").trim();
  const branch = String(body?.branch ?? "").trim();
  const wording = typeof body?.wording === "string" ? body.wording.trim() : "";
  if (!RN_ID_RE.test(targetCaller)) throw bad(400, "caller must be a valid agent id (rn-...)");
  if (!ID_RE.test(lane)) throw bad(400, "lane must be a valid lane id");
  if (!branch || branch.length > MAX_BRANCH_CHARS || /[\u0000-\u001f\u007f]/.test(branch)) throw bad(400, "branch must be a single-line string");
  if (!wording || wording.length > MAX_WORDING_CHARS) throw bad(400, "wording is required (max 2000 chars)");
  const target = Array.isArray(agents) ? agents.find((a) => a?.id === targetCaller) : null;
  if (!target || !isLiveAgent(target) || isRetiredAgent(target)) throw bad(400, `target caller ${targetCaller} is not live`);
  const tLabels = agentLabels(target);
  if (String(tLabels.team ?? "") !== team || String(tLabels.lane ?? "") !== lane) {
    throw bad(400, `target caller ${targetCaller} does not belong to ${team}/${lane}`);
  }
  let expiresAtMs;
  if (body?.expiresAt !== undefined && body?.expiresAt !== null) {
    expiresAtMs = typeof body.expiresAt === "number" ? body.expiresAt : Date.parse(String(body.expiresAt));
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= now) throw bad(400, "expiresAt must be in the future");
    expiresAtMs = Math.min(expiresAtMs, now + GRANT_TTL_MS);
  } else if (body?.ttlMs !== undefined && body?.ttlMs !== null) {
    const ttl = Number(body.ttlMs);
    if (!Number.isFinite(ttl) || ttl <= 0) throw bad(400, "ttlMs must be positive");
    expiresAtMs = now + Math.min(ttl, GRANT_TTL_MS);
  } else {
    expiresAtMs = now + GRANT_TTL_MS;
  }
  sweepExpired(null, now);
  if (openAsks.size >= MAX_OPEN_ASKS) throw bad(429, "too many open chat grant asks");
  const askId = `cg-${randomBytes(8).toString("hex")}`;
  const ask = Object.freeze({
    askId, team, overlordId: String(caller.id), caller: targetCaller, lane, branch, wording,
    registeredAt: now, expiresAt: expiresAtMs, expiresAtIso: new Date(expiresAtMs).toISOString(),
  });
  openAsks.set(askId, ask);
  try {
    if (typeof postChat === "function") {
      await postChat({ team, lane, targetAgentId: ask.overlordId, askId, kind: "ask", text: wording });
    }
  } catch (e) {
    openAsks.delete(askId);
    throw bad(502, `could not post ask wording to chat: ${e?.message ?? e}`);
  }
  const openCount = [...openAsks.values()].filter((a) => a.overlordId === ask.overlordId).length;
  return { ok: true, askId, team, lane, caller: targetCaller, branch, wording, expiresAt: ask.expiresAtIso, registeredAt: new Date(now).toISOString(), openCount };
}

/** Handles one owner-actor chat message. Never mints for non-owner actors, quotes, replays, expired or ambiguous asks. */
export async function handleChatGrantOwnerInput({ actor, targetAgentId, text, msgId, msgAt, postChat, now = Date.now(), homeDir } = {}) {
  if (actor?.kind !== "owner") return { handled: false, minted: false };
  const target = String(targetAgentId ?? "");
  const clearYes = isClearYes(text);
  const at = typeof msgAt === "number" && Number.isFinite(msgAt) ? msgAt : now;
  sweepExpired(target, now);
  const eligible = [...openAsks.values()].filter((a) => a.overlordId === target && at >= a.registeredAt);
  const expiredForTarget = [...expiredAsks.values()].filter((a) => a.overlordId === target);
  if (!eligible.length && !expiredForTarget.length && !clearYes) return { handled: false, minted: false };

  const say = async (replyText, meta = {}, rethrow = false) => {
    try {
      if (typeof postChat === "function") await postChat({ targetAgentId: target, kind: "reply", text: replyText, ...meta });
    } catch (e) {
      console.warn(`[vibesquad] chat-grant reply failed for ${meta.askId ?? "none"}: ${e?.message ?? e}`);
      if (rethrow) throw e;
    }
  };
  if (eligible.length === 0 && expiredForTarget.length > 0) {
    for (const a of expiredForTarget) expiredAsks.delete(a.askId);
    const lanes = [...new Set(expiredForTarget.map((a) => `@${a.lane}`))].join(", ");
    await say(`The review-override ask for ${lanes} expired — nothing granted.`, { team: expiredForTarget[0].team, lane: expiredForTarget[0].lane, askId: expiredForTarget[0].askId });
    return { handled: true, minted: false, reason: "expired" };
  }
  if (eligible.length === 0) {
    await say("No open review-override ask — nothing granted.");
    return { handled: true, minted: false, reason: "no-open-ask" };
  }
  if (eligible.length > 1) {
    const lanes = eligible.map((a) => `@${a.lane} (${a.branch})`).join(", ");
    await say(`${eligible.length} open review-override asks exist (${lanes}) — cannot tell which one to grant; nothing granted.`, { team: eligible[0].team, lane: eligible[0].lane });
    return { handled: true, minted: false, reason: "multiple-open" };
  }
  const ask = eligible[0];
  if (!clearYes) {
    await say(`Reply was unclear for the open review-override ask (@${ask.lane}, branch ${ask.branch}); send a plain yes (yes/y/yep/yeah/ok/go/do it/send it) to grant — nothing granted.`, { team: ask.team, lane: ask.lane, askId: ask.askId });
    return { handled: true, minted: false, reason: "unclear" };
  }
  const rawMsgId = msgId === undefined || msgId === null || msgId === "" ? `srv-${randomBytes(8).toString("hex")}` : String(msgId);
  if (!ID_RE.test(rawMsgId)) {
    await say("Message id is invalid — nothing granted.", { team: ask.team, lane: ask.lane, askId: ask.askId });
    return { handled: true, minted: false, reason: "invalid-msg-id" };
  }
  if (!claimMessageLedger(ask.team, rawMsgId, ask.askId, { homeDir, now })) {
    await say(`Message ${rawMsgId} was already used for a review-override approval — nothing granted.`, { team: ask.team, lane: ask.lane, askId: ask.askId });
    return { handled: true, minted: false, reason: "replay" };
  }
  openAsks.delete(ask.askId); // single use, synchronous before mint/await
  const { grant } = mintGrant({ team: ask.team, lane: ask.lane, caller: ask.caller, cardId: ask.askId, issuer: "owner", now, homeDir });
  const replyText = `Review override granted for lane @${grant.lane}, agent ${grant.caller}, expires ${grant.expiresAt}. Pass overrideAuthRef ${GRANT_REF_PREFIX}${grant.id} (single use).`;
  let delivered = false;
  try {
    await say(replyText, { team: grant.team, lane: grant.lane, askId: ask.askId }, true);
    delivered = true;
    markGrantDelivered(grant.id, { closeRef: rawMsgId, now });
  } catch { /* undelivered grant stays unredeemable (markGrantDelivered never called) */ }
  return { handled: true, minted: true, delivered, grant: { ref: `${GRANT_REF_PREFIX}${grant.id}`, caller: grant.caller, lane: grant.lane, team: grant.team, expiresAt: grant.expiresAt, askId: ask.askId, msgId: rawMsgId } };
}

/** HTTP handler for POST /__vibesquad/chat-grant/ask (verified Overlord agent only). */
export async function handleChatGrantAsk(req, res, { caller, readBody, sendJson, backend, rootDir, appendLog, postChat, now = () => Date.now(), homeDir } = {}) {
  if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  if (caller?.kind !== "agent") return sendJson(res, 403, { ok: false, error: "only the Squad's live Overlord may register a chat grant ask" });
  let agents;
  try { agents = await backend.listAgents(); } catch { return sendJson(res, 503, { ok: false, error: "could not read agents", retryable: true }); }
  try {
    const body = await readBody(req);
    const result = await registerChatGrantAsk({ caller, body, agents, teams: loadTeamsRegistry(rootDir), postChat: postChat ?? defaultPostChat(backend, appendLog), now: now(), homeDir });
    return sendJson(res, 200, result);
  } catch (e) {
    return sendJson(res, e?.status && e.status >= 400 ? e.status : 500, { ok: false, error: String(e?.message ?? e) });
  }
}

/** Helper used by runner-api.mjs to post server replies into the owner chat using the same default sink. */
export const chatGrantPostSink = (backend, appendLog) => defaultPostChat(backend, appendLog);

/** Test hook: clear in-memory asks (simulates a server restart). */
export function _resetChatGrantsForTest() {
  openAsks.clear();
  expiredAsks.clear();
}
