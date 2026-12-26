// B1 (Try first, review after): owner approves a single-use Review round-cap override from chat with a plain "yes".
// Flow:
//   1. The Squad's live Overlord (verified server-side via isLiveOverlordWinner) registers an ask via POST /__vibesquad/chat-grant/ask.
//   2. The server itself posts the exact wording into owner chat (the Overlord's chat thread).
//   3. The next owner-actor chat message (caller.kind === "owner" from request auth, never body/agent/MCP) that is a clear yes
//      mints one grant via review-override-grants.mjs mintGrant, bound to the ask's caller+lane, single use, marked delivered
//      only after the server's confirmation reply is posted.
// Replay defense: each minting message id is claimed O_CREAT|O_EXCL|O_NOFOLLOW in <VIBESQUAD_HOME>/override-grants/<team>/chat-msg-<id>.json.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants as fsc, lstatSync, mkdirSync, openSync, readdirSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { isLiveAgent, isLiveOverlordWinner, isRetiredAgent, loadTeamsRegistry } from "./identity.mjs";
import { GRANT_REF_PREFIX, GRANT_TTL_MS, grantDir, markGrantDelivered, mintGrant } from "./review-override-grants.mjs";
import { canonicalOverrideLane } from "./route-override.mjs";
import { etClock } from "./spawn-streak.mjs";

const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const RN_ID_RE = /^rn-[A-Za-z0-9_-]{1,64}$/;
const MAX_OPEN_ASKS = 10;
const EXPIRED_KEEP_MS = 15 * 60 * 1000;
const LEDGER_RETENTION_MS = 24 * 60 * 60 * 1000;
const MAX_WORDING_CHARS = 2000;
const MAX_BRANCH_CHARS = 128;
const MAX_AGENT_NAME_CHARS = 64;
// Single-line, whole-message, case/punct-insensitive fixed yes set. Rejects quotes (>), ?, commas, multiline text.
const CLEAR_YES_RE = /^(?:yes|y|yep|yeah|ok|go|do +it|send +it)[.!]*$/i;

/** askId -> ask (in-memory only, like live grants; server restart drops ungranted asks). */
const openAsks = new Map();
/** askId -> expired ask waiting to be reported once on the next clear-yes owner message within 15 min. */
const expiredAsks = new Map();

export function isClearYes(text) {
  if (typeof text !== "string" || /[\r\n]/.test(text)) return false;
  const s = text.trim();
  return s.length > 0 && CLEAR_YES_RE.test(s);
}

const agentLabels = (a) => (a?.labels && typeof a.labels === "object" ? a.labels : a?.config?.labels && typeof a.config.labels === "object" ? a.config.labels : a ?? {});

const agentShortName = (target, fallbackId) => {
  const raw = String(target?.title || target?.name || fallbackId).replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, MAX_AGENT_NAME_CHARS);
  return raw || fallbackId;
};

const grantIdHash = (grantId) => createHash("sha256").update(String(grantId)).digest("hex").slice(0, 12);

function realDir(p, { recursive = false } = {}) {
  try { mkdirSync(p, { recursive, mode: 0o700 }); } catch (e) { if (e?.code !== "EEXIST") throw e; }
  const st = lstatSync(p);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw Object.assign(new Error(`override-grants path ${p} is a symlink or not a directory`), { code: "GRANT_DIR_UNSAFE" });
  }
}

function pruneMessageLedger(dir, now) {
  let entries;
  try { entries = readdirSync(dir); } catch { return; }
  for (const name of entries) {
    if (!name.startsWith("chat-msg-") || !name.endsWith(".json")) continue;
    const p = join(dir, name);
    try {
      const st = lstatSync(p);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      if (now - st.mtimeMs >= LEDGER_RETENTION_MS) unlinkSync(p);
    } catch { /* opportunistic prune: never block claim */ }
  }
}

// Note (L4): runner POST /agents/:id/input does not return a server-side message id today (seq is not returned),
// so the ledger keys on clientMsgId (or a server-generated srv-<hex> id when absent) and prunes entries older than 24h.
function claimMessageLedger(team, msgId, askId, { homeDir, now }) {
  const dir = grantDir(team, homeDir);
  realDir(join(dir, ".."), { recursive: true });
  realDir(dir);
  pruneMessageLedger(dir, now);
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

function sweepExpired(now) {
  for (const [id, ask] of openAsks) {
    if (now >= ask.expiresAt) {
      openAsks.delete(id);
      if (ask.posted === true && now - ask.expiresAt < EXPIRED_KEEP_MS) expiredAsks.set(id, ask);
    }
  }
  for (const [id, ask] of expiredAsks) if (now - ask.expiresAt >= EXPIRED_KEEP_MS) expiredAsks.delete(id);
}

/** Zero-I/O check: true only when targetAgentId is an Overlord with an open posted ask or an unreported posted ask expired < 15m ago. */
export function hasPendingChatGrantFor(targetAgentId, now = Date.now()) {
  const target = String(targetAgentId ?? "");
  if (!target) return false;
  sweepExpired(now);
  for (const ask of openAsks.values()) if (ask.overlordId === target && ask.posted === true) return true;
  for (const ask of expiredAsks.values()) if (ask.overlordId === target && ask.posted === true) return true;
  return false;
}

const defaultPostChat = (backend, appendLog) => async ({ team, lane, targetAgentId, askId, kind, text, logText }) => {
  if (typeof appendLog === "function" && team && lane) {
    appendLog({
      teamId: team,
      laneId: lane,
      agent: "server",
      type: "decision",
      text: logText ?? `chat-grant ${kind} (${askId || "none"}): ${text}`,
      refs: askId ? [`chat-grant:${askId}`] : [],
    });
  }
  if (typeof backend?.sendAgentPrompt === "function" && targetAgentId) {
    return await backend.sendAgentPrompt(targetAgentId, text, { serverPing: true });
  }
  return undefined;
};

function bad(status, error) { return Object.assign(new Error(error), { status }); }

/** Registers one open review-override ask for the verified live Overlord and posts wording + server binding line to chat. */
export async function registerChatGrantAsk({ caller, body, agents, teams, postChat, now, homeDir: _h } = {}) {
  const readNow = typeof now === "function" ? now : now === undefined ? () => Date.now() : () => now;
  const startedAt = readNow();
  if (caller?.kind !== "agent" || caller.role !== "lead" || caller.overlord !== true || !caller.team) {
    throw bad(403, "only the Squad's live Overlord may register a chat grant ask");
  }
  const team = String(caller.team);
  if (!isLiveOverlordWinner(agents, teams, team, String(caller.id))) {
    throw bad(403, "caller is not the Squad's unique live Overlord");
  }
  const targetCaller = String(body?.caller ?? "").trim();
  const rawLane = String(body?.lane ?? "").trim();
  const rawBranch = body?.branch === undefined || body?.branch === null ? "" : String(body.branch).trim();
  const wording = typeof body?.wording === "string"
    ? body.wording.replace(/[\r\n\u0000-\u001f\u007f]+/g, " ").replace(/ {2,}/g, " ").trim()
    : "";
  if (!RN_ID_RE.test(targetCaller)) throw bad(400, "caller must be a valid agent id (rn-...)");
  if (!rawLane || !/^@?[A-Za-z0-9_-]{1,64}$/.test(rawLane)) throw bad(400, "lane must be a valid lane id");
  if (rawBranch && (rawBranch.length > MAX_BRANCH_CHARS || /[\u0000-\u001f\u007f]/.test(rawBranch))) throw bad(400, "branch must be a single-line string");
  if (!wording || wording.length > MAX_WORDING_CHARS) throw bad(400, "wording is required (max 2000 chars)");
  if (/^grants:/i.test(wording)) throw bad(400, "wording must not start with Grants:");
  const target = Array.isArray(agents) ? agents.find((a) => a?.id === targetCaller) : null;
  if (!target || !isLiveAgent(target) || isRetiredAgent(target)) throw bad(400, `target caller ${targetCaller} is not live`);
  const tLabels = agentLabels(target);
  // idea-3666: canonicalize lane at issue and store the id so a registry change cannot rebind it.
  const lane = Array.isArray(teams) ? canonicalOverrideLane(rawLane, teams, team) : (ID_RE.test(rawLane) ? rawLane : "");
  if (!lane || !ID_RE.test(lane)) throw bad(400, `lane ${rawLane} is not a live unique lane in ${team}`);
  const targetLane = Array.isArray(teams) ? canonicalOverrideLane(String(tLabels.lane ?? ""), teams, team) : String(tLabels.lane ?? "");
  if (String(tLabels.team ?? "") !== team || targetLane !== lane) {
    throw bad(400, `target caller ${targetCaller} does not belong to ${team}/${lane}`);
  }
  const targetBranch = typeof tLabels.branch === "string" ? tLabels.branch.trim() : "";
  const branch = rawBranch && targetBranch && rawBranch === targetBranch ? rawBranch : "";
  let expiresAtMs;
  if (body?.expiresAt !== undefined && body?.expiresAt !== null) {
    expiresAtMs = typeof body.expiresAt === "number" ? body.expiresAt : Date.parse(String(body.expiresAt));
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= startedAt) throw bad(400, "expiresAt must be in the future");
    expiresAtMs = Math.min(expiresAtMs, startedAt + GRANT_TTL_MS);
  } else if (body?.ttlMs !== undefined && body?.ttlMs !== null) {
    const ttl = Number(body.ttlMs);
    if (!Number.isFinite(ttl) || ttl <= 0) throw bad(400, "ttlMs must be positive");
    expiresAtMs = startedAt + Math.min(ttl, GRANT_TTL_MS);
  } else {
    expiresAtMs = startedAt + GRANT_TTL_MS;
  }
  sweepExpired(startedAt);
  const overlordId = String(caller.id);
  if ([...openAsks.values()].some((a) => a.overlordId === overlordId)) {
    throw bad(409, "an open chat grant ask already exists for this Overlord");
  }
  if (openAsks.size >= MAX_OPEN_ASKS) throw bad(429, "too many open chat grant asks");
  const askId = `cg-${randomBytes(8).toString("hex")}`;
  const targetName = agentShortName(target, targetCaller);
  const grantTtlMin = Math.round(GRANT_TTL_MS / 60_000);
  const branchPart = branch ? ` · branch ${branch}` : "";
  const bindingLine = `Grants: one Review round-cap override · @${lane} · ${targetName} (${targetCaller})${branchPart} · ask expires ${etClock(expiresAtMs)} (grant valid ${grantTtlMin}m after approval)`;
  const postedText = `${wording}\n${bindingLine}`;
  const askBase = {
    askId, team, overlordId, caller: targetCaller, targetName, lane, branch, wording, bindingLine,
    expiresAt: expiresAtMs, expiresAtIso: new Date(expiresAtMs).toISOString(),
  };
  // Reserve the slot before awaiting postChat, but keep posted=false / registeredAt=null until postChat succeeds.
  openAsks.set(askId, Object.freeze({ ...askBase, posted: false, registeredAt: null }));
  try {
    if (typeof postChat === "function") {
      const postRes = await postChat({ team, lane, targetAgentId: askBase.overlordId, askId, kind: "ask", text: postedText });
      if (postRes && typeof postRes === "object" && (postRes.ok === false || postRes.queued === true || postRes.deliveryBlocked === true)) {
        const why = postRes.error || (postRes.deliveryBlocked ? "delivery blocked" : postRes.queued ? "delivery queued" : "postChat returned ok: false");
        throw new Error(why);
      }
    }
  } catch (e) {
    openAsks.delete(askId);
    throw bad(502, `could not post ask wording to chat: ${e?.message ?? e}`);
  }
  const registeredAt = readNow();
  if (!openAsks.has(askId) || registeredAt >= askBase.expiresAt) {
    openAsks.delete(askId);
    if (typeof postChat === "function") {
      try {
        await postChat({
          team, lane, targetAgentId: askBase.overlordId, askId, kind: "closed",
          text: "Ask closed, nothing granted",
          logText: `chat-grant closed (${askId}): Ask closed, nothing granted`,
        });
      } catch { /* best-effort close notice */ }
    }
    throw bad(409, "chat grant ask expired or was removed while posting");
  }
  const ask = Object.freeze({ ...askBase, posted: true, registeredAt });
  openAsks.set(askId, ask);
  const openCount = [...openAsks.values()].filter((a) => a.overlordId === ask.overlordId).length;
  return { ok: true, askId, team, lane, caller: targetCaller, targetName, branch, wording, bindingLine, postedText, expiresAt: ask.expiresAtIso, registeredAt: new Date(registeredAt).toISOString(), openCount };
}

/** Handles one owner-actor chat message. Silent and zero-I/O unless target is an Overlord with an open or recently expired ask. */
export async function handleChatGrantOwnerInput({ actor, targetAgentId, text, msgId, msgAt, postChat, now = Date.now(), homeDir } = {}) {
  if (actor?.kind !== "owner") return { handled: false, minted: false };
  const target = String(targetAgentId ?? "");
  if (!target) return { handled: false, minted: false };
  sweepExpired(now);
  const at = typeof msgAt === "number" && Number.isFinite(msgAt) ? msgAt : now;
  const isEligible = (a) => a.overlordId === target && a.posted === true && typeof a.registeredAt === "number" && Number.isFinite(a.registeredAt) && at >= a.registeredAt;
  const eligible = [...openAsks.values()].filter(isEligible);
  const expiredForTarget = [...expiredAsks.values()].filter(isEligible);
  if (!eligible.length && !expiredForTarget.length) return { handled: false, minted: false };

  const clearYes = isClearYes(text);
  const say = async (replyText, meta = {}, rethrow = false) => {
    try {
      if (typeof postChat === "function") {
        const res = await postChat({ targetAgentId: target, kind: "reply", text: replyText, ...meta });
        if (rethrow && res && typeof res === "object" && (res.ok === false || res.deliveryBlocked === true)) {
          throw new Error(res.error || "postChat delivery failed");
        }
      }
    } catch (e) {
      console.warn(`[vibesquad] chat-grant reply failed for ${meta.askId ?? "none"}: ${e?.message ?? e}`);
      if (rethrow) throw e;
    }
  };
  if (eligible.length === 0 && expiredForTarget.length > 0) {
    for (const a of expiredForTarget) expiredAsks.delete(a.askId);
    if (!clearYes) return { handled: false, minted: false };
    const lanes = [...new Set(expiredForTarget.map((a) => `@${a.lane}`))].join(", ");
    await say(`The review-override ask for ${lanes} expired — nothing granted.`, { team: expiredForTarget[0].team, lane: expiredForTarget[0].lane, askId: expiredForTarget[0].askId });
    return { handled: true, minted: false, reason: "expired" };
  }
  if (eligible.length > 1) {
    for (const a of eligible) openAsks.delete(a.askId);
    await say("Ask closed, nothing granted", { kind: "closed", team: eligible[0].team, lane: eligible[0].lane, askId: eligible[0].askId, logText: `chat-grant closed (${eligible.map((a) => a.askId).join(",")}): Ask closed, nothing granted` });
    return { handled: true, minted: false, reason: "closed" };
  }
  const ask = eligible[0];
  if (!clearYes) {
    openAsks.delete(ask.askId);
    await say("Ask closed, nothing granted", { kind: "closed", team: ask.team, lane: ask.lane, askId: ask.askId, logText: `chat-grant closed (${ask.askId}): Ask closed, nothing granted` });
    return { handled: true, minted: false, reason: "closed" };
  }
  const rawMsgId = msgId === undefined || msgId === null || msgId === "" ? `srv-${randomBytes(8).toString("hex")}` : String(msgId);
  if (!ID_RE.test(rawMsgId)) {
    openAsks.delete(ask.askId);
    await say("Message id is invalid — nothing granted.", { team: ask.team, lane: ask.lane, askId: ask.askId });
    return { handled: true, minted: false, reason: "invalid-msg-id" };
  }
  openAsks.delete(ask.askId); // single use, synchronous before ledger/mint/await
  let claimed;
  try {
    claimed = claimMessageLedger(ask.team, rawMsgId, ask.askId, { homeDir, now });
  } catch (e) {
    console.warn(`[vibesquad] chat-grant ledger failed for ${ask.askId}: ${e?.message ?? e}`);
    await say("Could not record the review-override approval — nothing granted.", { team: ask.team, lane: ask.lane, askId: ask.askId });
    return { handled: true, minted: false, reason: "ledger-error" };
  }
  if (!claimed) {
    await say(`Message ${rawMsgId} was already used for a review-override approval — nothing granted.`, { team: ask.team, lane: ask.lane, askId: ask.askId });
    return { handled: true, minted: false, reason: "replay" };
  }
  let grant;
  try {
    ({ grant } = mintGrant({ team: ask.team, lane: ask.lane, caller: ask.caller, cardId: ask.askId, issuer: "owner", now, homeDir }));
  } catch (e) {
    console.warn(`[vibesquad] chat-grant mint failed for ${ask.askId}: ${e?.message ?? e}`);
    await say("Could not record the review-override grant — nothing granted.", { team: ask.team, lane: ask.lane, askId: ask.askId });
    return { handled: true, minted: false, reason: "mint-error" };
  }
  const replyText = `Review override granted for lane @${grant.lane}, agent ${grant.caller}, expires ${etClock(Date.parse(grant.expiresAt))}. Pass overrideAuthRef ${GRANT_REF_PREFIX}${grant.id} (single use).`;
  const logText = `chat-grant granted (${ask.askId}): lane @${grant.lane}, agent ${grant.caller}, refHash ${grantIdHash(grant.id)}`;
  let delivered = false;
  try {
    await say(replyText, { team: grant.team, lane: grant.lane, askId: ask.askId, logText }, true);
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
    const result = await registerChatGrantAsk({ caller, body, agents, teams: loadTeamsRegistry(rootDir), postChat: postChat ?? defaultPostChat(backend, appendLog), now, homeDir });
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
