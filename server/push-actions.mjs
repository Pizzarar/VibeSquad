// @and U1 (unit-and-push-act-api, docs/lanes/android-app/NATIVE_PUSH_PLAN_V2.md §2.3-2.4):
// Native push pending-card feed and single-use card-action API (tierA-security).
//   GET  /__vibesquad/push/pending  -> { items: [{ cardId, revision, nonce, kind, title, body, allowQuickApprove, allowReply }] }
//   POST /__vibesquad/push/act      body { cardId, revision, nonce, action: "approve"|"not_now"|"reply", text? }
//                                   -> 200 { ok: true, result } | 403 | 409
//
// Security invariants:
// - Off by default via server/push-flag.mjs (VS_NATIVE_PUSH === '1'); returns 404 { error: "NATIVE_PUSH_OFF" } when off.
// - Owner/paired-device auth only (gated in vibesquad-api.mjs via isGatedRead + non-GET write gate, re-checked here).
// - Rate-limited per calling device on GET /__vibesquad/push/pending (forged ntfy pings only trigger a bounded fetch).
// - GET /__vibesquad/push/pending requires the non-simple header `X-VS-Push: 1` so cross-site cookie GETs cannot burn the
//   rate limit or mint nonces (403 without it).
// - Always answers only the exact raw card via an identity assistant override (never Decision Assistant grouping/superseding).
// - One live 128-bit CSPRNG nonce per (cardId, deviceId); GET reuses the live nonce for the same revision (no mint-per-GET).
// - Nonce lock binds deviceId + cardId + revision + action on the FIRST POST only (L-b: tapping a notification without
//   POSTing leaves the nonce live).
// - Idempotent retry: same deviceId + cardId + revision + nonce + action (and same text for reply) within TTL returns
//   the first result. Mismatched action/device/card/revision/text, expired (~30m), answered, or changed -> 409.
// - Fail-closed classification: explicit server allowlist for allowQuickApprove; unknown kinds and protected cards
//   (secrets, master push, deletes, money, button-only/owner-confirm, sensitive refs) get allowQuickApprove=false,
//   allowReply=false, and 403 on every quick action (including not_now and reply).
// - Short, redacted bodies (watch displays full title/body): protected cards emit generic copy only; normal cards strip
//   control/bidi chars, host paths, secret-like tokens, and diff headers.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { appendVsLogEntry } from "./brainstorm.mjs";
import { answerDecisions, collectOpenDecisions, collectSupersededDecisions, isButtonOnlyDecision, resolveSupersededTarget } from "./decisions.mjs";
import { isRemovedLane, loadTeamsRegistry } from "./identity.mjs";
import { authorizeProposalBuild, proposalBuildAuthState, readLaneProposals } from "./proposals.mjs";
import { nativePushEnabled } from "./push-flag.mjs";
import { redactHostPathTokens } from "./redact-host-paths.mjs";
import { authenticate, hasAgentHeaders, isLocalOwner, isOwnerDevice } from "./auth.mjs";
import { loadUserSettings } from "./user-settings.mjs";
import { createWindowLimiter } from "./write-guards.mjs";

export const PUSH_NONCE_TTL_MS = 30 * 60_000;
export const PUSH_PENDING_PER_MIN = 30;
export const PUSH_ACT_PER_MIN = 20;
export const PUSH_MAX_PENDING_ITEMS = 25;
export const PUSH_TITLE_MAX = 80;
export const PUSH_BODY_MAX = 140;
export const PUSH_REPLY_MAX = 500;
export const PUSH_NONCE_RE = /^[0-9a-f]{32}$/;
export const PUSH_ACTIONS = Object.freeze(new Set(["approve", "not_now", "reply"]));
export const PUSH_PENDING_HEADER = "x-vs-push";
export const PUSH_PENDING_HEADER_VALUE = "1";
const RAW_ONLY_ASSISTANT = Object.freeze({ applyCached: (items) => items });

/** Explicit server-side allowlist for quick-approve buttons (fail-closed: anything else is false + 403). */
export const QUICK_APPROVE_ALLOWED_KINDS = Object.freeze(new Set([
  "yesno",
  "proposal_authorize",
]));

/** Explicit server-side allowlist for quick-reply (RemoteInput) on non-protected cards. */
export const REPLY_ALLOWED_KINDS = Object.freeze(new Set([
  "yesno",
  "answer",
]));

const MAX_NONCE_RECORDS = 5000;
const MAX_LIMITERS = 256;
const PROPOSAL_CARD_PREFIX = "proposal:";
const PROPOSAL_CARD_RE = /^proposal:([a-zA-Z0-9][a-zA-Z0-9_-]{0,63}):([a-zA-Z0-9][a-zA-Z0-9_-]{0,63}):(prop-[a-zA-Z0-9_-]{1,64})$/;

const PROTECTED_RULES = Object.freeze([
  ["secrets", /\b(?:secrets?|api[_ -]?keys?|access[_ -]?tokens?|auth[_ -]?tokens?|refresh[_ -]?tokens?|bearer|passwords?|passphrases?|private[_ -]?keys?|signing[_ -]?keys?|keystores?|credentials?|\.env(?:\b|\.)|ssh[_ -]?keys?|oauth|certs?|certificates?|pem)\b/i],
  ["master_push", /\b(?:push(?:ing|ed)?\s+(?:to\s+)?(?:origin\/)?(?:master|main)|master\s+push|force[_ -]?push|push[_ -]?guard|git\s+push|release|publish|deploy\s+to\s+prod(?:uction)?|npm\s+publish|tag\s+release)\b/i],
  ["deletes", /\b(?:delet(?:e|es|ed|ing|ion)|rm\s+-rf|rmdir|unlink|drop\s+(?:table|database|schema|collection)|truncate\s+table|purge|wipe|erase|destroy|remove\s+(?:branch|worktree|repo|database|files?|data|prod|all)|force\s+remove|format\s+disk|clear\s+database|shred)\b/i],
  ["money", /\b(?:money|spend(?:ing|s)?|billing|invoices?|payments?|pay\s+(?:for|\$)|purchase|buy\s+|charges?|charged|refunds?|subscriptions?|pricing|cost(?:s|ing)?\s+\$?\d|budget|credit\s+card|bank\s+account|stripe|paypal|dollars?|usd|cents?|top\s*up|credit\s+low|quota\s+purchase|upgrade\s+plan|paid\s+tier|maxUsd)\b|\$\s?\d+(?:\.\d{1,2})?/i],
]);

const SECRET_VALUE_PATTERNS = Object.freeze([
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b([A-Za-z0-9_]*(?:secret|token|password|passwd|api[_-]?key|private[_-]?key))\s*[:=]\s*[^\s,;]+/gi,
]);

const DIFF_LINE_RE = /^(?:diff --git |@@ [+-]\d|index [0-9a-f]{7,}\.\.[0-9a-f]{7,}|\+\+\+ |--- )/;

const sha256 = (s) => createHash("sha256").update(String(s ?? ""), "utf8").digest("hex");
const isJsonRequest = (req) => /^application\/json\b/i.test(String(req?.headers?.["content-type"] ?? ""));
const hasPushPendingHeader = (req) => String(req?.headers?.[PUSH_PENDING_HEADER] ?? "").trim() === PUSH_PENDING_HEADER_VALUE;
const cleanOneLine = (s) => String(s ?? "")
  .replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g, " ")
  .replace(/\s+/g, " ")
  .trim();
const clampText = (s, max) => {
  const clean = cleanOneLine(s);
  if (clean.length <= max) return clean;
  return `${clean.slice(0, Math.max(1, max - 1)).trimEnd()}…`;
};

function safeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
  } catch {
    return false;
  }
}

/** True if text matches any secret-value pattern (API keys, private keys, bearer tokens, etc.). */
export function containsSecretPattern(text) {
  const s = String(text ?? "");
  return SECRET_VALUE_PATTERNS.some((re) => {
    re.lastIndex = 0;
    return re.test(s);
  });
}

/** Detect protected category ("secrets" | "master_push" | "deletes" | "money") from free text, or null. */
export function detectProtectedCategory(text) {
  const s = String(text ?? "");
  for (const [cat, re] of PROTECTED_RULES) {
    if (re.test(s)) return cat;
  }
  if (containsSecretPattern(s)) return "secrets";
  return null;
}

/** Redact secret tokens, diff lines, and host paths from notification text. */
export function redactNotificationText(text, max = PUSH_BODY_MAX) {
  let s = String(text ?? "");
  s = s
    .split(/\r?\n/)
    .filter((line) => !DIFF_LINE_RE.test(line.trim()))
    .join(" ");
  for (const re of SECRET_VALUE_PATTERNS) {
    re.lastIndex = 0;
    s = s.replace(re, (m, keyName) => (keyName ? `${keyName}=[redacted]` : "[redacted]"));
  }
  s = redactHostPathTokens(s);
  return clampText(s, max);
}

/** Stable content-based revision hash for a card; changes whenever actionable fields change. */
export function computeCardRevision(card) {
  if (card?.source === "proposal") {
    const payload = {
      cardId: card.cardId,
      revision: card.proposalRevision,
      targetSha: card.targetSha ?? null,
      status: card.status ?? null,
      authState: card.authState ?? null,
      promise: card.promise ?? null,
    };
    return `prop-r${card.proposalRevision}-${sha256(JSON.stringify(payload)).slice(0, 12)}`;
  }
  const payload = {
    id: card.id,
    squad: card.squad ?? "",
    lane: card.lane ?? "",
    askerId: card.askerId ?? "",
    ask: card.ask ?? "",
    decides: card.decides ?? "",
    lean: card.lean ?? "",
    alts: Array.isArray(card.alts) ? card.alts : [],
    kind: card.kind ?? "",
    cardType: card.cardType ?? "",
    buttonOnly: Boolean(card.buttonOnly),
    sensitiveRef: Boolean(card.sensitiveRef),
    action: card.action ?? null,
    rawText: card.rawText ?? "",
    ts: card.ts ?? 0,
  };
  return `rev-${sha256(JSON.stringify(payload)).slice(0, 16)}`;
}

/**
 * Fail-closed card classifier (server decides; APK only renders what this returns).
 * Returns { kind, protected, reason, allowQuickApprove, allowReply }.
 */
export function classifyPushCard(card) {
  if (!card || typeof card !== "object") {
    return { kind: "unknown", protected: true, reason: "invalid_card", allowQuickApprove: false, allowReply: false };
  }
  if (card.source === "proposal") {
    const kind = "proposal_authorize";
    const spend = card.promise?.spendingLimit;
    if (spend && typeof spend === "object" && Number(spend.maxUsd) > 0) {
      return { kind, protected: true, reason: "money", allowQuickApprove: false, allowReply: false };
    }
    const text = [
      card.title,
      card.summary,
      card.promise?.curiosity,
      card.promise?.experiment,
      card.promise?.direction,
      card.promise?.acceptanceScene,
      card.promise?.completionCondition,
    ].filter(Boolean).join("\n");
    const cat = detectProtectedCategory(text);
    if (cat) {
      return { kind, protected: true, reason: cat, allowQuickApprove: false, allowReply: false };
    }
    return {
      kind,
      protected: false,
      reason: null,
      allowQuickApprove: QUICK_APPROVE_ALLOWED_KINDS.has(kind),
      allowReply: false,
    };
  }

  const rawKind = typeof card.kind === "string" ? card.kind.trim().toLowerCase() : "";
  const kind = rawKind || "unknown";
  if (isButtonOnlyDecision(card)) {
    return { kind, protected: true, reason: "button_only", allowQuickApprove: false, allowReply: false };
  }
  if (card.sensitiveRef === true) {
    return { kind, protected: true, reason: "sensitive_ref", allowQuickApprove: false, allowReply: false };
  }
  const text = [
    card.ask,
    card.decides,
    card.lean,
    ...(Array.isArray(card.alts) ? card.alts : []),
    card.rawText,
  ].filter(Boolean).join("\n");
  const cat = detectProtectedCategory(text);
  if (cat) {
    return { kind, protected: true, reason: cat, allowQuickApprove: false, allowReply: false };
  }

  const knownApprove = QUICK_APPROVE_ALLOWED_KINDS.has(kind);
  const knownReply = REPLY_ALLOWED_KINDS.has(kind);
  if (!knownApprove && !knownReply) {
    return { kind, protected: false, reason: "unknown_kind", allowQuickApprove: false, allowReply: false };
  }
  const hasQuickTarget = Boolean(
    (typeof card.lean === "string" && card.lean.trim()) ||
    (Array.isArray(card.alts) && card.alts.length > 0),
  );
  return {
    kind,
    protected: false,
    reason: null,
    allowQuickApprove: knownApprove && hasQuickTarget,
    allowReply: knownReply,
  };
}

/** Format a card's watch-safe short title & redacted body. */
export function formatPushCardSummary(card, classification) {
  if (classification.protected) {
    return {
      title: "VibeSquad · Needs you",
      body: "Open VibeSquad on your phone to review this request.",
    };
  }
  if (card.source === "proposal") {
    const lane = cleanOneLine(card.laneId || card.teamId || "proposal").slice(0, 32);
    const title = clampText(`VibeSquad · ${lane}`, PUSH_TITLE_MAX);
    const body = redactNotificationText(card.title || card.summary || "Proposal ready to authorize.", PUSH_BODY_MAX);
    return { title, body: body || "Proposal ready to authorize." };
  }
  const lane = cleanOneLine(card.lane || card.squad || "Needs you").slice(0, 32);
  const title = clampText(`VibeSquad · ${lane}`, PUSH_TITLE_MAX);
  const rawBody = card.ask || card.rawText || "Open VibeSquad to view.";
  const body = redactNotificationText(rawBody, PUSH_BODY_MAX);
  return { title, body: body || "Open VibeSquad to view." };
}

/** Resolve the authenticated owner principal id for per-device nonce binding and rate limiting. */
export function resolvePushDeviceId(req, {
  isLocalOwnerFn = isLocalOwner,
  authenticateFn = authenticate,
  isOwnerDeviceFn = isOwnerDevice,
  hasAgentHeadersFn = hasAgentHeaders,
} = {}) {
  if (hasAgentHeadersFn(req)) return null;
  if (isLocalOwnerFn(req)) return "local";
  const dev = authenticateFn(req);
  if (isOwnerDeviceFn(dev) && typeof dev?.id === "string" && dev.id.trim()) {
    return `device:${dev.id.trim()}`;
  }
  return null;
}

/**
 * In-memory single-use nonce store with per-(cardId, deviceId) live uniqueness and atomic POST locking.
 * - `issue(deviceId, cardId, revision)` returns the existing live nonce when revision matches and unexpired
 *   (no mint-per-GET), or mints a fresh 128-bit CSPRNG nonce when missing/expired/revision-changed.
 * - `lookupForAct({ deviceId, cardId, revision, nonce, action, textHash })` checks binding, expiry, and idempotency.
 * - `lockForAct(entry, action, textHash)` takes the lock synchronously on the first POST only (L-b).
 */
export function createPushNonceStore({
  ttlMs = PUSH_NONCE_TTL_MS,
  pendingPerMin = PUSH_PENDING_PER_MIN,
  actPerMin = PUSH_ACT_PER_MIN,
  maxRecords = MAX_NONCE_RECORDS,
  now = () => Date.now(),
} = {}) {
  const byPair = new Map();  // `${deviceId}\0${cardId}` -> record
  const byNonce = new Map(); // nonce -> `${deviceId}\0${cardId}`
  const pendingLimiters = new Map(); // deviceId -> WindowLimiter
  const actLimiters = new Map();     // deviceId -> WindowLimiter

  const pairKey = (deviceId, cardId) => `${deviceId}\u0000${cardId}`;

  function getLimiter(map, deviceId, max) {
    let lim = map.get(deviceId);
    if (!lim) {
      if (map.size >= MAX_LIMITERS) map.delete(map.keys().next().value);
      lim = createWindowLimiter({ max, windowMs: 60_000, now });
      map.set(deviceId, lim);
    }
    return lim;
  }

  function prune(t = now()) {
    for (const [k, rec] of byPair) {
      if (rec.expiresAt <= t) {
        byPair.delete(k);
        if (byNonce.get(rec.nonce) === k) byNonce.delete(rec.nonce);
      }
    }
    while (byPair.size > maxRecords) {
      const oldestKey = byPair.keys().next().value;
      const old = byPair.get(oldestKey);
      byPair.delete(oldestKey);
      if (old && byNonce.get(old.nonce) === oldestKey) byNonce.delete(old.nonce);
    }
  }

  function takePendingRate(deviceId) {
    return getLimiter(pendingLimiters, deviceId, pendingPerMin).take();
  }

  function takeActRate(deviceId) {
    return getLimiter(actLimiters, deviceId, actPerMin).take();
  }

  function isConsumedForRevision(deviceId, cardId, revision) {
    const rec = byPair.get(pairKey(deviceId, cardId));
    if (!rec || rec.expiresAt <= now()) return false;
    return rec.revision === revision && (rec.state === "consumed" || rec.state === "in_flight");
  }

  /** Return existing live nonce for (deviceId, cardId, revision) or mint one. Never locks. */
  function issue(deviceId, cardId, revision) {
    const t = now();
    prune(t);
    const key = pairKey(deviceId, cardId);
    const existing = byPair.get(key);
    if (existing && existing.expiresAt > t && existing.revision === revision && existing.state === "live") {
      return { nonce: existing.nonce, minted: false, expiresAt: existing.expiresAt };
    }
    if (existing && existing.expiresAt > t && existing.revision === revision && (existing.state === "consumed" || existing.state === "in_flight")) {
      return null;
    }
    if (existing) {
      if (byNonce.get(existing.nonce) === key) byNonce.delete(existing.nonce);
    }
    const nonce = randomBytes(16).toString("hex");
    const rec = {
      nonce,
      deviceId,
      cardId,
      revision,
      issuedAt: t,
      expiresAt: t + ttlMs,
      state: "live", // "live" | "in_flight" | "consumed" | "superseded"
      lockedAction: null,
      lockedTextHash: null,
      lockedAt: null,
      result: null,
    };
    byPair.set(key, rec);
    byNonce.set(nonce, key);
    return { nonce, minted: true, expiresAt: rec.expiresAt };
  }

  /**
   * Look up and verify a nonce for POST /__vibesquad/push/act.
   * Returns:
   * - { status: "conflict", error }
   * - { status: "replay", result }
   * - { status: "live", rec }
   */
  function checkForAct({ deviceId, cardId, revision, nonce, action, textHash }) {
    const t = now();
    if (!PUSH_NONCE_RE.test(nonce)) return { status: "conflict", error: "invalid nonce" };
    const key = pairKey(deviceId, cardId);
    const indexedKey = byNonce.get(nonce);
    const rec = byPair.get(key);
    if (!rec || indexedKey !== key || !safeEqualHex(rec.nonce, nonce)) {
      return { status: "conflict", error: "nonce invalid, mismatched, or superseded" };
    }
    if (rec.deviceId !== deviceId || rec.cardId !== cardId || rec.revision !== revision) {
      return { status: "conflict", error: "nonce binding mismatch" };
    }
    if (rec.expiresAt <= t) {
      byPair.delete(key);
      if (byNonce.get(rec.nonce) === key) byNonce.delete(rec.nonce);
      return { status: "conflict", error: "nonce expired" };
    }
    if (rec.state === "superseded") {
      return { status: "conflict", error: "nonce superseded" };
    }
    if (rec.state === "in_flight") {
      if (rec.lockedAction !== action || rec.lockedTextHash !== textHash) {
        return { status: "conflict", error: "nonce bound to a different action" };
      }
      return { status: "conflict", error: "action already in flight" };
    }
    if (rec.state === "consumed") {
      if (rec.lockedAction !== action || rec.lockedTextHash !== textHash) {
        return { status: "conflict", error: "nonce already consumed for a different action" };
      }
      return { status: "replay", result: rec.result };
    }
    return { status: "live", rec };
  }

  function lockForAct(rec, action, textHash) {
    if (rec.state !== "live") return false;
    rec.state = "in_flight";
    rec.lockedAction = action;
    rec.lockedTextHash = textHash;
    rec.lockedAt = now();
    return true;
  }

  function commitAct(rec, result) {
    rec.state = "consumed";
    rec.result = result;
  }

  function releaseAct(rec) {
    if (rec.state === "in_flight") {
      rec.state = "live";
      rec.lockedAction = null;
      rec.lockedTextHash = null;
      rec.lockedAt = null;
    }
  }

  function supersedeAct(rec) {
    rec.state = "superseded";
    const key = pairKey(rec.deviceId, rec.cardId);
    if (byNonce.get(rec.nonce) === key) byNonce.delete(rec.nonce);
  }

  function reset() {
    byPair.clear();
    byNonce.clear();
    pendingLimiters.clear();
    actLimiters.clear();
  }

  return {
    issue,
    checkForAct,
    lockForAct,
    commitAct,
    releaseAct,
    supersedeAct,
    isConsumedForRevision,
    takePendingRate,
    takeActRate,
    reset,
    size: () => byPair.size,
  };
}

const defaultStore = createPushNonceStore();

/** Tests only. */
export function resetPushActionsForTest() {
  defaultStore.reset();
}

function collectPendingProposals(teams, rootDir) {
  const out = [];
  if (!rootDir || !Array.isArray(teams)) return out;
  for (const team of teams) {
    const teamId = typeof team?.id === "string" ? team.id : "";
    if (!teamId) continue;
    const lanes = Array.isArray(team.lanes) ? team.lanes : [];
    for (const lane of lanes) {
      if (!lane || isRemovedLane(lane)) continue;
      const laneId = typeof lane.id === "string" ? lane.id : "";
      if (!laneId) continue;
      let doc;
      try {
        doc = readLaneProposals(teamId, laneId, rootDir);
      } catch {
        continue;
      }
      if (!doc || doc.unreadable || !Array.isArray(doc.proposals)) continue;
      for (const p of doc.proposals) {
        if (!p || !p.id || !p.promise) continue;
        if (p.status === "rejected" || p.status === "superseded") continue;
        const authState = proposalBuildAuthState(p);
        if (authState !== "none" && authState !== "stale") continue;
        const cardId = `${PROPOSAL_CARD_PREFIX}${teamId}:${laneId}:${p.id}`;
        out.push({
          source: "proposal",
          cardId,
          teamId,
          laneId,
          proposalId: p.id,
          proposalRevision: p.revision,
          targetSha: p.targetSha ?? undefined,
          status: p.status,
          authState,
          title: p.title,
          summary: p.summary,
          promise: p.promise,
          ts: Date.parse(p.updatedAt ?? p.createdAt ?? "") || 0,
        });
      }
    }
  }
  return out;
}

async function collectOpenCards({ teams, agents, rootDir, homeDir, now }) {
  const decisions = await collectOpenDecisions({
    teams,
    agents,
    now,
    ...(homeDir ? { homeDir } : {}),
  });
  const decisionCards = decisions.map((d) => ({
    ...d,
    source: d.source ?? "log",
    cardId: d.id,
  }));
  const proposalCards = collectPendingProposals(teams, rootDir);
  return [...decisionCards, ...proposalCards];
}

function validateActBody(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { error: "body must be a JSON object" };
  }
  const cardId = typeof body.cardId === "string" ? body.cardId.trim() : "";
  const revision = typeof body.revision === "string" ? body.revision.trim() : "";
  const nonce = typeof body.nonce === "string" ? body.nonce.trim() : "";
  const action = typeof body.action === "string" ? body.action.trim() : "";
  if (!cardId || cardId.length > 200) return { error: "cardId is required" };
  if (!revision || revision.length > 80) return { error: "revision is required" };
  if (!PUSH_NONCE_RE.test(nonce)) return { error: "nonce must be a 32-char lowercase hex string" };
  if (!PUSH_ACTIONS.has(action)) return { error: "action must be approve, not_now, or reply" };
  let text = "";
  if (action === "reply") {
    if (typeof body.text !== "string") return { error: "reply requires text" };
    text = cleanOneLine(body.text);
    if (!text) return { error: "reply requires non-empty text" };
    if (text.length > PUSH_REPLY_MAX) return { error: `reply exceeds ${PUSH_REPLY_MAX} chars` };
  } else if (body.text !== undefined && body.text !== null) {
    if (typeof body.text !== "string") return { error: "text must be a string" };
  }
  return { cardId, revision, nonce, action, text };
}

function checkActionAllowed(action, classification) {
  if (classification.protected || (!classification.allowQuickApprove && !classification.allowReply)) {
    return { allowed: false, error: "protected or unknown card kind: open on phone" };
  }
  if (action === "approve" && !classification.allowQuickApprove) {
    return { allowed: false, error: "quick approve is not allowed for this card" };
  }
  if (action === "reply" && !classification.allowReply) {
    return { allowed: false, error: "quick reply is not allowed for this card" };
  }
  return { allowed: true };
}

/**
 * GET /__vibesquad/push/pending
 * ctx: { owner, req, sendJson, backend, rootDir, homeDir?, env?, store?, now?, deviceId? }
 */
export async function handlePushPending(req, res, ctx) {
  const { owner, sendJson, backend, rootDir } = ctx;
  if (!nativePushEnabled(ctx.env)) return sendJson(res, 404, { error: "NATIVE_PUSH_OFF" });
  if (!owner) return sendJson(res, 403, { error: "forbidden: owner or paired device required" });
  if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
  const deviceId = ctx.deviceId ?? resolvePushDeviceId(req);
  if (!deviceId) return sendJson(res, 403, { error: "forbidden: owner or paired device required" });
  if (!hasPushPendingHeader(req)) {
    return sendJson(res, 403, { error: "missing or invalid X-VS-Push header" });
  }
  const store = ctx.store ?? defaultStore;
  if (!store.takePendingRate(deviceId)) {
    return sendJson(res, 429, { error: `too many pending push fetches: ${PUSH_PENDING_PER_MIN} per minute` });
  }
  try {
    let agents = [];
    try {
      agents = await backend.listAgents();
    } catch {
      agents = [];
    }
    const now = ctx.now?.() ?? Date.now();
    const teams = loadTeamsRegistry(rootDir);
    const cards = await collectOpenCards({ teams, agents, rootDir, homeDir: ctx.homeDir, now });
    const items = [];
    for (const card of cards) {
      if (items.length >= PUSH_MAX_PENDING_ITEMS) break;
      const revision = computeCardRevision(card);
      if (store.isConsumedForRevision(deviceId, card.cardId, revision)) continue;
      const issued = store.issue(deviceId, card.cardId, revision);
      if (!issued) continue;
      const cls = classifyPushCard(card);
      const { title, body } = formatPushCardSummary(card, cls);
      items.push({
        cardId: card.cardId,
        revision,
        nonce: issued.nonce,
        kind: cls.kind,
        title,
        body,
        allowQuickApprove: cls.allowQuickApprove,
        allowReply: cls.allowReply,
      });
    }
    res.setHeader?.("cache-control", "no-store");
    return sendJson(res, 200, { items });
  } catch (e) {
    console.warn(`[vibesquad] push pending failed: ${e?.message ?? e}`);
    return sendJson(res, 500, { error: "push pending failed; see the server log" });
  }
}

/**
 * POST /__vibesquad/push/act
 * body: { cardId, revision, nonce, action: "approve"|"not_now"|"reply", text? }
 * ctx: { owner, req, sendJson, readBody, backend, rootDir, homeDir?, appendLog?, pickLiveAgent?, env?, store?, now?, deviceId? }
 */
export async function handlePushAct(req, res, ctx) {
  const { owner, sendJson, readBody, backend, rootDir } = ctx;
  if (!nativePushEnabled(ctx.env)) return sendJson(res, 404, { error: "NATIVE_PUSH_OFF" });
  if (!owner) return sendJson(res, 403, { error: "forbidden: owner or paired device required" });
  if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
  if (!isJsonRequest(req)) return sendJson(res, 415, { error: "content-type must be application/json" });
  const deviceId = ctx.deviceId ?? resolvePushDeviceId(req);
  if (!deviceId) return sendJson(res, 403, { error: "forbidden: owner or paired device required" });
  const store = ctx.store ?? defaultStore;
  if (!store.takeActRate(deviceId)) {
    return sendJson(res, 429, { error: `too many push actions: ${PUSH_ACT_PER_MIN} per minute` });
  }

  let rawBody;
  try {
    rawBody = await readBody(req);
  } catch (e) {
    return sendJson(res, e?.status === 413 ? 413 : 400, { error: e?.status === 413 ? "payload too large" : "body must be JSON" });
  }
  const parsed = validateActBody(rawBody);
  if (parsed.error) return sendJson(res, 400, { error: parsed.error });
  const { cardId, revision, nonce, action, text } = parsed;
  const textHash = action === "reply" ? sha256(text) : null;

  // Check nonce binding + idempotency BEFORE looking up the live card so a lost-response retry
  // for an already-answered card returns the exact first result, while mismatches return 409.
  const check = store.checkForAct({ deviceId, cardId, revision, nonce, action, textHash });
  if (check.status === "conflict") return sendJson(res, 409, { error: check.error });
  if (check.status === "replay") return sendJson(res, 200, { ok: true, result: check.result, replayed: true });
  const rec = check.rec;

  let agents = [];
  try {
    agents = await backend.listAgents();
  } catch (e) {
    console.warn(`[vibesquad] push act agent list failed: ${e?.message ?? e}`);
    return sendJson(res, 503, { error: "could not read agents; nothing was sent", retryable: true });
  }
  const now = ctx.now?.() ?? Date.now();
  const teams = loadTeamsRegistry(rootDir);
  let cards;
  try {
    cards = await collectOpenCards({ teams, agents, rootDir, homeDir: ctx.homeDir, now });
  } catch (e) {
    console.warn(`[vibesquad] push act card lookup failed: ${e?.message ?? e}`);
    return sendJson(res, 503, { error: "could not read open cards; nothing was sent", retryable: true });
  }

  const card = cards.find((c) => c.cardId === cardId);
  if (!card) {
    store.supersedeAct(rec);
    try {
      const supersededMap = await collectSupersededDecisions({
        teams,
        agents,
        now,
        ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
      });
      const supTarget = resolveSupersededTarget(cardId, supersededMap);
      if (supTarget) {
        const targetOpen = cards.some((c) => c.cardId === supTarget);
        return sendJson(res, 409, {
          error: targetOpen
            ? `decision ${cardId} was superseded by ${supTarget}; answer ${supTarget} instead`
            : `decision ${cardId} was superseded by ${supTarget} (which is already closed)`,
          superseded: true,
          supersededBy: supTarget,
          ...(targetOpen ? { currentReplacement: supTarget } : {}),
        });
      }
    } catch { /* fall through to generic closed refusal */ }
    return sendJson(res, 409, { error: "card already answered or closed" });
  }
  const liveRevision = computeCardRevision(card);
  if (liveRevision !== revision) {
    store.supersedeAct(rec);
    return sendJson(res, 409, { error: "card changed since notification" });
  }

  const cls = classifyPushCard(card);
  const allowed = checkActionAllowed(action, cls);
  if (!allowed.allowed) {
    return sendJson(res, 403, { error: allowed.error });
  }

  // Re-check nonce state synchronously right before locking (in case a concurrent POST ran during awaits).
  const recheck = store.checkForAct({ deviceId, cardId, revision, nonce, action, textHash });
  if (recheck.status === "conflict") return sendJson(res, 409, { error: recheck.error });
  if (recheck.status === "replay") return sendJson(res, 200, { ok: true, result: recheck.result, replayed: true });
  if (!store.lockForAct(recheck.rec, action, textHash)) {
    return sendJson(res, 409, { error: "nonce already locked" });
  }

  const appendLog = ctx.appendLog ?? appendVsLogEntry;
  if (card.source === "proposal") {
    const match = PROPOSAL_CARD_RE.exec(cardId);
    if (!match) {
      store.releaseAct(recheck.rec);
      return sendJson(res, 409, { error: "invalid proposal card id" });
    }
    if (action === "not_now") {
      const result = {
        cardId,
        action,
        status: "deferred",
        proposalId: card.proposalId,
        revision: card.proposalRevision,
      };
      store.commitAct(recheck.rec, result);
      return sendJson(res, 200, { ok: true, result });
    }
    try {
      const { proposal, authorizationState, doc } = authorizeProposalBuild(
        card.teamId,
        card.laneId,
        {
          proposalId: card.proposalId,
          revision: card.proposalRevision,
          ...(card.targetSha ? { targetSha: card.targetSha } : {}),
        },
        { kind: "owner", id: "owner" },
        rootDir,
      );
      try {
        appendLog({
          teamId: card.teamId,
          laneId: doc.laneId,
          agent: "you",
          type: "you",
          text: `Proposal ${proposal.id} authorize revision ${proposal.buildAuthorization.revision} in ${doc.laneId}`,
          refs: [`proposal:${proposal.id}`],
        });
      } catch (logErr) {
        console.warn(`[vibesquad] push act proposal log failed: ${logErr?.message ?? logErr}`);
      }
      const result = {
        cardId,
        action,
        status: "authorized",
        proposalId: proposal.id,
        revision: proposal.buildAuthorization.revision,
        authorizationState,
      };
      store.commitAct(recheck.rec, result);
      return sendJson(res, 200, { ok: true, result });
    } catch (e) {
      if (e?.status === 409) {
        store.supersedeAct(recheck.rec);
        return sendJson(res, 409, { error: "proposal changed or no longer eligible" });
      }
      store.releaseAct(recheck.rec);
      console.warn(`[vibesquad] push act proposal authorize failed: ${e?.message ?? e}`);
      return sendJson(res, 500, { error: "proposal authorize failed; see the server log" });
    }
  }

  // Decision Desk dispatch via existing answerDecisions path.
  let ans;
  if (action === "approve") {
    if (typeof card.lean === "string" && card.lean.trim()) {
      ans = { id: cardId, choice: "lean", altIndex: null, text: "" };
    } else if (Array.isArray(card.alts) && card.alts.length > 0) {
      ans = { id: cardId, choice: "alt", altIndex: 0, text: "" };
    } else {
      store.releaseAct(recheck.rec);
      return sendJson(res, 403, { error: "quick approve is not available for this card" });
    }
  } else if (action === "not_now") {
    ans = { id: cardId, choice: "not", altIndex: null, text: "" };
  } else {
    ans = { id: cardId, choice: "reply", altIndex: null, text };
  }

  try {
    const [outcome] = await answerDecisions([ans], {
      backend,
      teams,
      appendLog,
      pickLiveAgent: ctx.pickLiveAgent,
      ownerName: String(loadUserSettings(ctx.homeDir).userName || "you"),
      ...(ctx.homeDir ? { homeDir: ctx.homeDir } : {}),
      now,
      // H1: answer only the exact raw card that push classified and nonce-bound.
      // Never apply Decision Assistant grouping/superseding (prevents fan-out to protected siblings).
      assistant: RAW_ONLY_ASSISTANT,
    });
    if (outcome?.status === "delivered" || outcome?.status === "dismissed") {
      const result = {
        cardId,
        action,
        status: outcome.status,
        summary: outcome.summary ?? "",
        ...(outcome.target ? { target: outcome.target, via: outcome.via } : {}),
      };
      store.commitAct(recheck.rec, result);
      return sendJson(res, 200, { ok: true, result });
    }
    if (outcome?.already) {
      store.supersedeAct(recheck.rec);
      return sendJson(res, 409, { error: "card already answered" });
    }
    if (outcome?.status === "rejected") {
      store.supersedeAct(recheck.rec);
      return sendJson(res, 409, {
        error: outcome.supersededBy ? outcome.error : "card changed or no longer open",
        ...(outcome.supersededBy ? { superseded: true, supersededBy: outcome.supersededBy } : {}),
        ...(outcome.currentReplacement ? { currentReplacement: outcome.currentReplacement } : {}),
      });
    }
    store.releaseAct(recheck.rec);
    return sendJson(res, 502, { error: "delivery failed; card remains open" });
  } catch (e) {
    store.releaseAct(recheck.rec);
    console.warn(`[vibesquad] push act decision dispatch failed: ${e?.message ?? e}`);
    if (e?.preSend) return sendJson(res, 503, { error: "could not read agents or logs; nothing was sent", retryable: true });
    return sendJson(res, 500, { error: "push act failed; see the server log" });
  }
}
