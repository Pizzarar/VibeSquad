// Incremental server-side index of open unlogged `vs:decision` chat asks across live agents.
//
// Reads each live eligible agent's runner JSONL log (<VIBESQUAD_HOME>/runner/agents/<id>.jsonl)
// incrementally by byte offset + file identity (dev/ino/headHash), so polling never re-reads
// unchanged transcripts and a server restart rebuilds the exact open/answered/withdrawn/superseded
// state straight from the immutable event log.
//
// Security / privacy invariants:
// - Never reads mock seats (isSeatTranscript) or agents with unknown labels (!seatLabelsKnown).
// - Never reads archived, retired (former-lead/former-brainstorm), closed non-resumable, digest,
//   or replaced (respawnedAs / vs.restarted-from / vs.handoff-from) agents.
// - Resolves every agent to a registry Squad via resolveAgentIdentity; orphan/unassigned agents
//   are skipped so asks stay strictly inside their Squad.
// - Callers (handleDecisionsList) enforce owner-only auth (isGatedRead + owner check).
// - Validates agent IDs with RUNNER_ID_RE before touching the filesystem.
import { createHash } from "node:crypto";
import { open, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDigestAgent, isLiveAgent, resolveAgentIdentity } from "./identity.mjs";
import { isSeatTranscript, seatLabelsKnown } from "../runner/seat-transcript.mjs";

const RUNNER_ID_RE = /^rn-[A-Za-z0-9_-]{1,64}$/;
const DECISION_MARKER = "vs:decision";
const DECISION_MAX_ALTS = 6;
const FIELD_MAX = 240;
const LANE_SLUG = /^[a-z0-9][a-z0-9_-]{0,31}$/i;
const HEAD_BYTES = 512;
const CHUNK_BYTES = 64 * 1024;
const MAX_LINE_BYTES = 2 * 1024 * 1024;
const MAX_READ_BYTES_PER_AGENT = 32 * 1024 * 1024;
const MAX_OFFERS_PER_AGENT = 500;
const DEFAULT_LOOKBACK_MS = 14 * 24 * 3600 * 1000;
const MAX_RESTART_CHAIN_HOPS = 16;
const PRED_CACHE_TTL_MS = 60_000;
const PRED_MISSING_TTL_MS = 30_000;
const PRED_FAIL_BACKOFF_BASE_MS = 5_000;
const PRED_FAIL_MAX_BACKOFF_MS = 60_000;
const PRED_FAIL_GIVE_UP_MS = 10 * 60_000;
const DEFAULT_LOOKUP_CONCURRENCY = 4;
const DEFAULT_POLL_TIMEOUT_MS = 10_000;
const NOT_FOUND_RE = /not[ _-]?found|no such agent|unknown agent|\b404\b/i;

const vsHome = () => process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");

const clip = (s) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, FIELD_MAX);
const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase();

function parseRiffLane(raw) {
  const v = String(raw ?? "").replace(/`/g, "").trim().replace(/^@/, "");
  return LANE_SLUG.test(v) ? v : null;
}

/**
 * Mirrors src/decisionLogic.ts parseDecision, plus explicit withdrawal/supersede markers
 * (`status: withdrawn|cancelled|canceled|superseded`, `withdrawn: true`, `kind: withdraw`,
 * `supersedes: <id>`). Returns `{ kind: "withdraw", ... }` for withdrawal blocks, a normal
 * Decision object for ask blocks, or null otherwise.
 */
export function parseChatDecisionFence(body) {
  let summary = "";
  let decides = "";
  let action = "";
  let answer = false;
  let withdrawn = false;
  let supersedes = "";
  let riffLane = null;
  const alternatives = [];
  for (const line of String(body ?? "").replace(/\r\n/g, "\n").split("\n")) {
    const t = line.trim();
    if (!t || /^```/.test(t)) continue;
    const riff = /^(?:vs:riff|riff)\s*:?\s+(\S+)\s*$/i.exec(t);
    if (riff) {
      riffLane = parseRiffLane(riff[1]);
      continue;
    }
    const f = /^([A-Za-z]+)\s*:\s*(.*)$/.exec(t);
    if (!f) continue;
    const key = f[1].toLowerCase();
    const val = clip(f[2]);
    if (!val) continue;
    if (key === "kind" && val.toLowerCase() === "answer") answer = true;
    else if (key === "kind" && /^(?:withdraw|withdrawn|cancel|cancelled|canceled|supersede|superseded)$/i.test(val)) withdrawn = true;
    else if (key === "status" && /^(?:withdrawn|cancelled|canceled|superseded)$/i.test(val)) withdrawn = true;
    else if (key === "withdrawn" && /^(?:true|1|yes)$/i.test(val)) withdrawn = true;
    else if (key === "supersedes" && !supersedes) supersedes = val;
    else if (key === "summary" && !summary) summary = val;
    else if (key === "decides" && !decides) decides = val;
    else if ((key === "do" || key === "action" || key === "recommend") && !action) action = val;
    else if ((key === "alt" || key === "alternative" || key === "option") && alternatives.length < DECISION_MAX_ALTS) alternatives.push(val);
  }
  if (withdrawn) {
    if (!summary && !supersedes) return null;
    return {
      __withdraw: true,
      summary,
      supersedes,
      riffLane,
    };
  }
  if (!summary || (!action && !answer)) return null;
  return {
    summary,
    ...(decides ? { decides } : {}),
    action,
    ...(answer ? { kind: "answer" } : {}),
    alternatives: alternatives.filter((a) => a.toLowerCase() !== action.toLowerCase()),
    riffLane,
    ...(supersedes ? { __supersedes: supersedes } : {}),
  };
}

/** Matches src/decisionLogic.ts decisionCardId (FNV-1a 32-bit, agent-free base id). */
export function chatDecisionBaseId(d, sourceRef) {
  const fields = [d.summary, ...(d.decides ? [d.decides] : []), d.action, ...(d.alternatives ?? [])];
  if (d.kind === "answer" && sourceRef) fields.push(sourceRef);
  const text = fields.join("\n").replace(/\s+/g, " ").trim().toLowerCase();
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193) >>> 0;
  }
  return `decision:*:${d.riffLane ?? "-"}:${hash.toString(36)}`;
}

export function normalizeAskScope(scope) {
  return String(scope ?? "").trim().toLowerCase();
}

/** Matches src/decisionLogic.ts scopedChatAskId (`decision-p:<encoded-scope>:<rest>`). */
export function scopedChatAskId(baseId, scope) {
  const raw = String(baseId ?? "");
  if (!raw || raw.startsWith("decision-p:") || !raw.startsWith("decision:")) return raw;
  const normScope = normalizeAskScope(scope);
  if (!normScope) return raw;
  return `decision-p:${encodeURIComponent(normScope)}:${raw.slice("decision:".length)}`;
}

/** Matches src/decisionLogic.ts parseScopedChatAskId. */
export function parseScopedChatAskId(id) {
  const raw = String(id ?? "");
  if (!raw.startsWith("decision-p:")) return { baseId: raw, scope: null };
  const rest = raw.slice("decision-p:".length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return { baseId: raw, scope: null };
  let scope = rest.slice(0, sep);
  try {
    scope = decodeURIComponent(scope);
  } catch {
    // keep raw segment
  }
  return { baseId: `decision:${rest.slice(sep + 1)}`, scope: normalizeAskScope(scope) || null };
}

/** Matches src/decisionLogic.ts chatAskDismissKey. */
export function chatAskDismissKey(canonicalId, sourceRef) {
  const ref = String(sourceRef ?? "").trim();
  return ref ? `${canonicalId}@${ref}` : canonicalId;
}

export function approvalText(d) {
  return `Approved: ${d.action}. Go ahead.`;
}

export function alternativeText(alt) {
  return `Not the recommended fix. Do this instead: ${alt}`;
}

export function decodeChatTransfer(text) {
  const suffix = /\r?\n\[vs:transfer (.+)\]$/.exec(String(text ?? ""));
  if (!suffix) return null;
  try {
    const data = JSON.parse(suffix[1]);
    if (typeof data.sourceRef === "string" && parseMessageSource(data.sourceRef)) {
      return {
        sourceRef: data.sourceRef,
        chat: typeof data.chat === "string" ? data.chat : undefined,
        body: String(text).slice(0, suffix.index),
      };
    }
  } catch {
    // ignore malformed marker
  }
  return null;
}

function parseMessageSource(sourceRef) {
  if (typeof sourceRef !== "string" || !sourceRef.startsWith("message:")) return null;
  const id = sourceRef.slice("message:".length);
  const slash = id.lastIndexOf("/");
  if (slash <= 0 || !Number.isFinite(Date.parse(id.slice(slash + 1)))) return null;
  return { agentId: id.slice(0, slash), timestamp: id.slice(slash + 1) };
}

function messageSourceRef(agentId, timestamp) {
  if (!timestamp) return undefined;
  return `message:${agentId}/${timestamp}`;
}

function isoFromMs(ms) {
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function isChoiceReply(text) {
  return text.startsWith("Approved: ") || text.startsWith("Not the recommended fix. Do this instead: ");
}

function isOwnerInputEvent(e) {
  return e?.type === "input"
    && typeof e.text === "string"
    && e.text.trim().length > 0
    && !e.senderId
    && !e.serverPing
    && !e.resume
    && e.owner !== false
    && e.origin !== "bg-wake";
}

function isAssistantBarrier(e) {
  if (!e || typeof e !== "object") return false;
  if (e.type === "input" || e.type === "tool" || e.type === "error" || e.type === "turn_done" || e.type === "exit") return true;
  if (e.type === "status") return e.status === "idle" || e.status === "lost" || e.status === "parked";
  return false;
}

/** Extract closed or complete `vs:decision` blocks from assistant text (nested fences skipped). */
export function decisionsFromChatText(agentId, text, sourceRef, { allowUnclosed = true } = {}) {
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  let outer = null;
  let block = null;
  const out = [];
  const pushBlock = (bodyLines) => {
    const parsed = parseChatDecisionFence(bodyLines.join("\n"));
    if (!parsed) return;
    if (parsed.__withdraw) {
      out.push(parsed);
      return;
    }
    const { __supersedes, ...d } = parsed;
    const id = chatDecisionBaseId(d, sourceRef);
    out.push({
      ...d,
      id,
      ...(sourceRef ? { sourceRef } : {}),
      ...(__supersedes ? { __supersedes } : {}),
    });
  };
  for (const line of lines) {
    const f = /^\s{0,3}(`{3,}|~{3,})\s*(\S*)\s*$/.exec(line);
    if (block) {
      if (f && f[1][0] === "`" && f[1].length >= 3 && !f[2]) {
        pushBlock(block);
        block = null;
      } else {
        block.push(line);
      }
    } else if (outer) {
      if (f && f[1][0] === outer.ch && f[1].length >= outer.len && !f[2]) outer = null;
    } else if (f) {
      if (f[1] === "```" && f[2].toLowerCase() === DECISION_MARKER) block = [];
      else outer = { ch: f[1][0], len: f[1].length };
    }
  }
  if (block && allowUnclosed) pushBlock(block);
  return out;
}

function cleanAgentTitle(raw, fallback) {
  const s = String(raw ?? "")
    .replace(/\s*\([^)]*\)\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s || fallback;
}

const REPLACEMENT_LABEL_KEYS = ["vs.restarted-from", "vs.handoff-from"];

function resolveAgentSquadId(agent, teams) {
  if (!agent) return null;
  const who = resolveAgentIdentity(agent, { teams, cwd: agent.cwd });
  if (who.isOrphan || who.teamMismatch || !who.teamId) return null;
  const teamId = String(who.teamId).trim().toLowerCase();
  return teamId || null;
}

/**
 * Shared guard for M1 (`replacedChatAgentIds`) and M2 (`restartChainIds`).
 * Honours `vs.restarted-from` / `vs.handoff-from` only when:
 * - the target id is a valid runner id, not self, and not `"start-brainstorm"`,
 * - the target exists in `agentById` and is no longer live (`!isLiveAgent`),
 * - the target is not a digest, mock-seat, or unknown-label agent, and
 * - both successor and target resolve to the same known Squad.
 */
function resolveValidReplacementTarget(successor, key, agentById, teams, knownSuccSquadId = undefined) {
  if (!successor?.id) return null;
  const raw = successor.labels?.[key];
  const prevId = typeof raw === "string" ? raw.trim() : "";
  if (!prevId || prevId === "start-brainstorm" || prevId === successor.id || !RUNNER_ID_RE.test(prevId)) {
    return null;
  }
  const pred = agentById.get(prevId);
  // L1: when a predecessor is missing from the agent list, we cannot prove its Squad,
  // non-live status, or non-seat labels without opening an unverified JSONL transcript first.
  // Fail closed and leave the link dropped rather than weakening M1/M2.
  if (!pred) return null;
  if (isLiveAgent(pred)) return null;
  if (isDigestAgent(pred) || isSeatTranscript(pred) || !seatLabelsKnown(pred)) return null;
  const succSquad = knownSuccSquadId !== undefined
    ? String(knownSuccSquadId ?? "").trim().toLowerCase() || null
    : resolveAgentSquadId(successor, teams);
  const predSquad = resolveAgentSquadId(pred, teams);
  if (!succSquad || !predSquad || succSquad !== predSquad) return null;
  return { prevId, pred };
}

function createdAtMs(agent) {
  const raw = agent?.createdAt;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return -Infinity;
}

function compareSuccessorPriority(a, b) {
  // Newest creation time first; stable code-unit tie-break on id (descending).
  const ta = createdAtMs(a);
  const tb = createdAtMs(b);
  if (ta !== tb) return tb - ta;
  const aid = String(a?.id ?? "");
  const bid = String(b?.id ?? "");
  if (aid !== bid) return bid > aid ? 1 : -1;
  return 0;
}

/**
 * Returns the set of agent ids that have been legitimately replaced by a live
 * same-Squad successor via `vs.restarted-from` or `vs.handoff-from`.
 */
export function replacedChatAgentIds(agents, teams = []) {
  const list = agents ?? [];
  const agentById = new Map(list.filter((a) => a?.id).map((a) => [a.id, a]));
  const replaced = new Set();
  for (const a of list) {
    if (!a?.id || !isLiveAgent(a)) continue;
    for (const key of REPLACEMENT_LABEL_KEYS) {
      const hit = resolveValidReplacementTarget(a, key, agentById, teams);
      if (hit) replaced.add(hit.prevId);
    }
  }
  return replaced;
}

/** True when an agent's chat may be scanned and exposed to the owner in Decide. */
export function isEligibleChatAskAgent(agent, replacedIds = new Set()) {
  if (!agent?.id || !RUNNER_ID_RE.test(String(agent.id))) return false;
  if (!isLiveAgent(agent)) return false;
  if (isDigestAgent(agent)) return false;
  if (isSeatTranscript(agent) || !seatLabelsKnown(agent)) return false;
  const labels = agent.labels ?? {};
  if (String(labels.respawnedAs ?? "").trim()) return false;
  if (replacedIds.has(agent.id)) return false;
  return true;
}

function createEmptyAgentState(file = "") {
  return {
    file,
    dev: null,
    ino: null,
    offset: 0,
    size: 0,
    mtimeMs: -1,
    headLen: 0,
    headHash: "",
    pendingLine: Buffer.alloc(0),
    oversizedLine: false,
    oversizedDropped: false,
    resets: 0,
    lastBytesRead: 0,
    currentAssistant: null, // { text, timestamp, tsMs, sourceRef, offerKeys: Set<string> }
    offers: new Map(), // key -> { offer, answered, withdrawn, superseded, tsMs, seq }
    offerOrderSeq: 0,
    replies: [], // { text, transferRef, tsMs, seq, matchedOfferTsMs }
    withdrawals: new Map(), // key -> { summary, supersedes, tsMs, seq }
    supersedesRefs: new Map(), // key -> { target, tsMs, seq }
  };
}

function cloneAgentState(state) {
  const offers = new Map();
  for (const [k, v] of state.offers) offers.set(k, { ...v });
  const withdrawals = new Map();
  for (const [k, v] of state.withdrawals) withdrawals.set(k, { ...v });
  const supersedesRefs = new Map();
  for (const [k, v] of state.supersedesRefs) supersedesRefs.set(k, { ...v });
  return {
    ...state,
    pendingLine: state.pendingLine.length ? Buffer.from(state.pendingLine) : Buffer.alloc(0),
    currentAssistant: state.currentAssistant
      ? { ...state.currentAssistant, offerKeys: new Set(state.currentAssistant.offerKeys) }
      : null,
    offers,
    replies: state.replies.slice(),
    withdrawals,
    supersedesRefs,
  };
}

function pushBounded(arr, item, max = MAX_OFFERS_PER_AGENT) {
  arr.push(item);
  if (arr.length > max) arr.splice(0, arr.length - max);
}

function setBounded(map, key, val, max = MAX_OFFERS_PER_AGENT) {
  map.delete(key);
  map.set(key, val);
  while (map.size > max) map.delete(map.keys().next().value);
}

function offerKeyOf(offer) {
  return offer.sourceRef ? `${offer.id}\u0000${offer.sourceRef}` : offer.id;
}

function pruneOffers(state) {
  while (state.offers.size > MAX_OFFERS_PER_AGENT) {
    const oldestKey = state.offers.keys().next().value;
    state.offers.delete(oldestKey);
  }
}

function matchesOfferRefOrSummary(rec, target) {
  if (!rec || !target) return false;
  const t = norm(target);
  if (!t) return false;
  if (norm(rec.offer.id) === t) return true;
  if (rec.offer.sourceRef && norm(rec.offer.sourceRef) === t) return true;
  if (norm(rec.offer.summary) === t) return true;
  const parsed = parseScopedChatAskId(rec.offer.id);
  if (norm(parsed.baseId) === t) return true;
  return false;
}

function applyAssistantParsed(agentId, state, parsedList, { tsMs, seq, sourceRef, previousKeys }) {
  const newKeys = new Set();
  const prevAnswered = new Map();
  if (previousKeys?.size) {
    for (const k of previousKeys) {
      const old = state.offers.get(k);
      if (old?.answered) prevAnswered.set(k, true);
      state.offers.delete(k);
    }
  }
  const safeTs = Number.isFinite(tsMs) ? tsMs : 0;
  const safeSeq = Number.isFinite(seq) ? seq : 0;
  for (const item of parsedList) {
    if (item.__withdraw) {
      const wKey = `${sourceRef ?? safeSeq}\u0000${item.summary ?? ""}\u0000${item.supersedes ?? ""}`;
      setBounded(state.withdrawals, wKey, {
        summary: item.summary,
        supersedes: item.supersedes,
        tsMs: safeTs,
        seq: safeSeq,
      });
      for (const rec of state.offers.values()) {
        if (rec.answered || rec.withdrawn || rec.superseded) continue;
        if (
          (item.supersedes && matchesOfferRefOrSummary(rec, item.supersedes)) ||
          (item.summary && matchesOfferRefOrSummary(rec, item.summary))
        ) {
          rec.withdrawn = true;
        }
      }
      continue;
    }
    const { __supersedes, ...offer } = item;
    // Explicit supersedes removes the targeted prior open ask.
    if (__supersedes) {
      const sKey = `${sourceRef ?? safeSeq}\u0000${__supersedes}`;
      setBounded(state.supersedesRefs, sKey, {
        target: __supersedes,
        tsMs: safeTs,
        seq: safeSeq,
      });
      for (const rec of state.offers.values()) {
        if (rec.answered || rec.withdrawn || rec.superseded) continue;
        if (matchesOfferRefOrSummary(rec, __supersedes)) rec.superseded = true;
      }
    }
    // Same canonical offer.id asked again while an older occurrence is still open -> newer supersedes older.
    for (const [k, rec] of state.offers) {
      if (rec.answered || rec.withdrawn || rec.superseded) continue;
      if (rec.offer.id === offer.id && rec.offer.sourceRef !== offer.sourceRef) {
        rec.superseded = true;
        state.offers.set(k, rec);
      }
    }
    const key = offerKeyOf(offer);
    const wasAnswered = prevAnswered.get(key) === true;
    state.offers.delete(key);
    state.offers.set(key, {
      offer,
      answered: wasAnswered,
      withdrawn: false,
      superseded: false,
      tsMs: safeTs,
      seq: Number.isFinite(seq) ? seq : ++state.offerOrderSeq,
    });
    newKeys.add(key);
  }
  pruneOffers(state);
  return newKeys;
}

function flushAssistant(agentId, state, { allowUnclosed = true } = {}) {
  const cur = state.currentAssistant;
  if (!cur) return;
  const parsed = decisionsFromChatText(agentId, cur.text, cur.sourceRef, { allowUnclosed });
  cur.offerKeys = applyAssistantParsed(agentId, state, parsed, {
    tsMs: cur.tsMs,
    seq: cur.seqStart,
    sourceRef: cur.sourceRef,
    previousKeys: cur.offerKeys,
  });
  if (allowUnclosed) state.currentAssistant = null;
}

function ingestEvent(agentId, state, e) {
  if (!e || typeof e !== "object") return;
  if (e.type === "output") {
    if (typeof e.text !== "string") return;
    if (!state.currentAssistant) {
      const tsMs = Number.isFinite(e.ts) ? e.ts : NaN;
      const timestamp = isoFromMs(tsMs);
      state.currentAssistant = {
        text: e.text,
        timestamp,
        tsMs: Number.isFinite(tsMs) ? tsMs : 0,
        seqStart: Number.isFinite(e.seq) ? e.seq : 0,
        sourceRef: messageSourceRef(agentId, timestamp),
        offerKeys: new Set(),
      };
    } else {
      state.currentAssistant.text += e.text;
    }
    return;
  }
  if (isAssistantBarrier(e)) {
    flushAssistant(agentId, state, { allowUnclosed: true });
  }
  if (isOwnerInputEvent(e)) {
    const text = e.text.trim();
    const transfer = decodeChatTransfer(text);
    if (!transfer && !isChoiceReply(text)) return;
    const transferRef = transfer?.sourceRef;
    const values = [...state.offers.values()].reverse();
    const target = values.find((rec) => {
      if (rec.answered || rec.withdrawn || rec.superseded) return false;
      if (transferRef) return rec.offer.sourceRef === transferRef;
      return approvalText(rec.offer) === text || rec.offer.alternatives.some((alt) => alternativeText(alt) === text);
    });
    if (target) target.answered = true;
    pushBounded(state.replies, {
      text,
      transferRef: transferRef ?? null,
      tsMs: Number.isFinite(e.ts) ? e.ts : 0,
      seq: Number.isFinite(e.seq) ? e.seq : 0,
      matchedOfferTsMs: target ? target.tsMs : null,
    });
  }
}

/** Pure helper for unit tests: compute raw offer records from an event array. */
export function chatAsksFromEvents(agentId, events) {
  const state = createEmptyAgentState("");
  for (const e of events ?? []) ingestEvent(agentId, state, e);
  flushAssistant(agentId, state, { allowUnclosed: true });
  return [...state.offers.values()].reverse();
}

function ingestLine(agentId, state, buf) {
  if (!buf.length) return;
  let line = buf.toString("utf8").trim();
  if (!line) return;
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    return;
  }
  ingestEvent(agentId, state, e);
}

async function hashFileHead(fh, len) {
  if (len <= 0) return "";
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const { bytesRead } = await fh.read(buf, got, len - got, got);
    if (bytesRead <= 0) break;
    got += bytesRead;
  }
  return createHash("sha256").update(buf.subarray(0, got)).digest("hex");
}

function matchesDismissed(canonicalId, sourceRef, dismissedSet, allowLegacyBase) {
  if (!dismissedSet || dismissedSet.size === 0) return false;
  if (sourceRef && dismissedSet.has(chatAskDismissKey(canonicalId, sourceRef))) return true;
  if (dismissedSet.has(canonicalId)) return true;
  const { baseId } = parseScopedChatAskId(canonicalId);
  if (baseId !== canonicalId) {
    if (sourceRef && dismissedSet.has(chatAskDismissKey(baseId, sourceRef))) return true;
    if (allowLegacyBase && dismissedSet.has(baseId)) return true;
  }
  return false;
}

function matchesLoggedDecision(decision, offer) {
  if (!decision || !offer) return false;
  const { baseId } = parseScopedChatAskId(offer.id);
  const base = baseId !== offer.id ? baseId : null;
  if (
    decision.id === offer.id ||
    decision.decisionId === offer.id ||
    Boolean(decision.sourceIds?.includes(offer.id)) ||
    Boolean(base && (decision.id === base || decision.decisionId === base || decision.sourceIds?.includes(base)))
  ) {
    return true;
  }
  if (decision.sourceRef && offer.sourceRef) {
    return decision.sourceRef === offer.sourceRef;
  }
  const ask = norm(decision.ask);
  const sum = norm(offer.summary);
  if (!ask || !sum) return false;
  return ask === sum;
}

function buildAmbiguousBaseIds(entries) {
  const scopesByBase = new Map();
  for (const { baseId, scope } of entries) {
    if (!baseId || !scope) continue;
    let scopes = scopesByBase.get(baseId);
    if (!scopes) {
      scopes = new Set();
      scopesByBase.set(baseId, scopes);
    }
    scopes.add(scope);
  }
  const out = new Set();
  for (const [baseId, scopes] of scopesByBase) {
    if (scopes.size > 1) out.add(baseId);
  }
  return out;
}

function isPredecessorNotFoundError(err) {
  return err?.status === 404 || NOT_FOUND_RE.test(String(err?.message ?? err));
}

function withDeadline(promise, timeoutMs) {
  if (!Number.isFinite(timeoutMs)) return promise.then((value) => ({ timedOut: false, value }));
  if (timeoutMs <= 0) {
    promise.catch(() => {});
    return Promise.resolve({ timedOut: true, value: undefined });
  }
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true, value: undefined }), timeoutMs);
  });
  const settled = promise.then((value) => ({ timedOut: false, value }));
  return Promise.race([settled, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

async function resolveRestartChainRaw(agent, projectId, agentById, teams, {
  maxChainHops = MAX_RESTART_CHAIN_HOPS,
  lookupPredecessor = null,
} = {}) {
  const chain = [agent.id]; // newest -> oldest
  const visited = new Set([agent.id]);
  let cur = agent;
  let hops = 0;
  while (cur && hops < maxChainHops) {
    const raw = cur.labels?.["vs.restarted-from"];
    const prevId = typeof raw === "string" ? raw.trim() : "";
    if (!prevId || prevId === "start-brainstorm" || prevId === cur.id || !RUNNER_ID_RE.test(prevId)) break;
    if (visited.has(prevId)) break;
    let pred = agentById.get(prevId) ?? null;
    if (!pred && lookupPredecessor) {
      pred = await lookupPredecessor(prevId, projectId);
    }
    if (!pred || pred.id !== prevId) break;
    // Reuse Solid258's exact guard (non-live, non-digest, non-seat, known labels, same known Squad).
    const lookup = agentById.has(prevId) ? agentById : new Map([[prevId, pred]]);
    const hit = resolveValidReplacementTarget(cur, "vs.restarted-from", lookup, teams, projectId);
    if (!hit) break;
    visited.add(hit.prevId);
    chain.push(hit.prevId);
    cur = hit.pred;
    hops++;
  }
  return chain.reverse(); // oldest -> newest
}

function mergeChainOffers(chainStates, siblingReplies = []) {
  if (chainStates.length === 1 && siblingReplies.length === 0) {
    const only = chainStates[0].state;
    return only ? [...only.offers.values()].reverse() : [];
  }
  const merged = [];
  const replies = [];
  const withdrawals = [];
  const supersedesRefs = [];
  for (let chainIdx = 0; chainIdx < chainStates.length; chainIdx++) {
    const { id, state } = chainStates[chainIdx];
    if (!state) continue;
    for (const rec of state.offers.values()) {
      // Newer ask with same canonical id supersedes an older open occurrence across the restart chain.
      for (const prev of merged) {
        if (prev.answered || prev.withdrawn || prev.superseded) continue;
        if (prev.offer.id === rec.offer.id && prev.offer.sourceRef !== rec.offer.sourceRef) {
          prev.superseded = true;
        }
      }
      merged.push({ ...rec, originAgentId: id, chainIdx });
    }
    for (const r of state.replies) replies.push({ ...r, originAgentId: id, chainIdx });
    for (const w of state.withdrawals.values()) withdrawals.push({ ...w, originAgentId: id, chainIdx });
    for (const s of state.supersedesRefs.values()) supersedesRefs.push({ ...s, originAgentId: id, chainIdx });
  }
  for (const r of siblingReplies) {
    replies.push({ ...r, chainIdx: chainStates.length });
  }
  for (const w of withdrawals) {
    for (const rec of merged) {
      if (rec.answered || rec.withdrawn || rec.superseded) continue;
      if (w.tsMs > 0 && rec.tsMs > 0 && w.tsMs < rec.tsMs) continue;
      if (
        (w.supersedes && matchesOfferRefOrSummary(rec, w.supersedes)) ||
        (w.summary && matchesOfferRefOrSummary(rec, w.summary))
      ) {
        rec.withdrawn = true;
      }
    }
  }
  for (const s of supersedesRefs) {
    for (const rec of merged) {
      if (rec.answered || rec.withdrawn || rec.superseded) continue;
      if (s.tsMs > 0 && rec.tsMs > 0 && s.tsMs < rec.tsMs) continue;
      if (matchesOfferRefOrSummary(rec, s.target)) rec.superseded = true;
    }
  }
  replies.sort((x, y) => ((x.tsMs || 0) - (y.tsMs || 0)) || (x.chainIdx - y.chainIdx) || (x.seq - y.seq));
  for (const r of replies) {
    const rev = [...merged].reverse();
    const target = rev.find((rec) => {
      if (rec.answered || rec.withdrawn || rec.superseded) return false;
      if (Number.isFinite(r.maxChainIdx) && rec.chainIdx > r.maxChainIdx) return false;
      if (r.transferRef) return rec.offer.sourceRef === r.transferRef;
      if (r.tsMs > 0 && rec.tsMs > 0 && r.tsMs < rec.tsMs) return false;
      if (r.matchedOfferTsMs !== null) {
        if (rec.originAgentId === r.originAgentId) return false;
        if (!(rec.tsMs > r.matchedOfferTsMs)) return false;
      }
      return approvalText(rec.offer) === r.text || rec.offer.alternatives.some((alt) => alternativeText(alt) === r.text);
    });
    if (target) target.answered = true;
  }
  return merged.reverse();
}

/**
 * Create an incremental in-memory chat-ask index.
 * Calling `collect({ teams, agents, homeDir, ... })` stats each live eligible agent's JSONL log
 * and reads ONLY newly appended bytes since the previous call (0 bytes read when unchanged).
 */
export function createChatAskIndex({
  maxBytesPerAgent = MAX_READ_BYTES_PER_AGENT,
  maxLineBytes = MAX_LINE_BYTES,
  lookbackMs = DEFAULT_LOOKBACK_MS,
  maxChainHops = MAX_RESTART_CHAIN_HOPS,
  predecessorCacheTtlMs = PRED_CACHE_TTL_MS,
  predecessorMissingTtlMs = PRED_MISSING_TTL_MS,
  predecessorFailBackoffBaseMs = PRED_FAIL_BACKOFF_BASE_MS,
  predecessorFailMaxBackoffMs = PRED_FAIL_MAX_BACKOFF_MS,
  predecessorFailGiveUpMs = PRED_FAIL_GIVE_UP_MS,
  lookupConcurrency = DEFAULT_LOOKUP_CONCURRENCY,
  pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
} = {}) {
  const states = new Map(); // agentId -> agent incremental state
  const predCache = new Map(); // predId -> { agent | null, expiresAt }
  const predLastGood = new Map(); // predId -> last validated non-live predecessor record
  const predFailures = new Map(); // predId -> { firstFailAt, lastFailAt, attempts, nextRetryAt, logged }
  const logFailures = new Map(); // agentId -> { firstFailAt, lastFailAt, attempts, nextRetryAt, logged }
  const fnIds = new WeakMap();
  let nextFnId = 1;
  let activeCollect = null; // { key, promise }
  let queueTail = Promise.resolve();
  let totalBytesRead = 0;
  let totalFileOpens = 0;

  function fnKey(fn) {
    if (typeof fn !== "function") return "none";
    let id = fnIds.get(fn);
    if (!id) {
      id = nextFnId++;
      fnIds.set(fn, id);
    }
    return String(id);
  }

  function collectKey(opts = {}) {
    const nowKey = opts.now === undefined ? "<default>" : String(opts.now);
    return JSON.stringify([
      opts.homeDir ?? vsHome(),
      nowKey,
      fnKey(opts.resolvePredecessor),
      opts.teams ?? [],
      opts.agents ?? [],
      opts.dismissedCards ?? [],
      opts.openDecisions ?? [],
    ]);
  }

  function cloneCollectResult(res) {
    return {
      asks: res.asks.slice(),
      scannedAgentIds: res.scannedAgentIds.slice(),
      degraded: res.degraded,
      unreadableCount: res.unreadableCount,
      unreadableByProject: { ...(res.unreadableByProject ?? {}) },
    };
  }

  function isFailureDegraded(entry, now) {
    return Boolean(entry && (now - entry.firstFailAt) < predecessorFailGiveUpMs);
  }

  function noteFailure(map, kind, id, err, now) {
    const prev = map.get(id);
    const attempts = prev ? prev.attempts + 1 : 1;
    const backoff = Math.min(predecessorFailMaxBackoffMs, predecessorFailBackoffBaseMs * (2 ** (attempts - 1)));
    const entry = prev ?? { firstFailAt: now, lastFailAt: now, attempts: 0, nextRetryAt: now, logged: false };
    entry.attempts = attempts;
    entry.lastFailAt = now;
    entry.nextRetryAt = now + backoff;
    map.set(id, entry);
    const givenUp = (now - entry.firstFailAt) >= predecessorFailGiveUpMs;
    if (givenUp && !entry.logged) {
      entry.logged = true;
      console.warn(`[vibesquad] chat-asks ${kind} ${id} failed for over ${Math.round(predecessorFailGiveUpMs / 60_000)}m; treating as unreadable: ${err?.message ?? err}`);
    }
    return { degraded: !givenUp, givenUp };
  }

  async function syncAgent(agentId, file, now) {
    const prevFail = logFailures.get(agentId);
    if (prevFail && now < prevFail.nextRetryAt) {
      const prevState = states.get(agentId) ?? null;
      const degraded = isFailureDegraded(prevFail, now);
      return {
        state: prevState,
        degraded,
        unreadable: !degraded || Boolean(prevState?.oversizedDropped),
      };
    }
    let st;
    try {
      st = await stat(file);
    } catch (e) {
      if (e?.code === "ENOENT") {
        states.delete(agentId);
        logFailures.delete(agentId);
        return { state: null, degraded: false, unreadable: false };
      }
      const { degraded, givenUp } = noteFailure(logFailures, "log", agentId, e, now);
      const prevState = states.get(agentId) ?? null;
      return { state: prevState, degraded, unreadable: givenUp || Boolean(prevState?.oversizedDropped) };
    }
    if (!st.isFile()) {
      logFailures.delete(agentId);
      return { state: null, degraded: false, unreadable: false };
    }

    const prevState = states.get(agentId);
    if (
      prevState &&
      prevState.file === file &&
      prevState.dev === st.dev &&
      prevState.ino === st.ino &&
      prevState.size === st.size &&
      prevState.mtimeMs === st.mtimeMs &&
      prevState.offset === st.size
    ) {
      logFailures.delete(agentId);
      prevState.lastBytesRead = 0;
      return { state: prevState, degraded: false, unreadable: Boolean(prevState.oversizedDropped) };
    }

    let fh;
    try {
      fh = await open(file, "r");
    } catch (e) {
      if (e?.code === "ENOENT") {
        states.delete(agentId);
        logFailures.delete(agentId);
        return { state: null, degraded: false, unreadable: false };
      }
      const { degraded, givenUp } = noteFailure(logFailures, "log", agentId, e, now);
      return { state: prevState ?? null, degraded, unreadable: givenUp || Boolean(prevState?.oversizedDropped) };
    }
    totalFileOpens++;
    try {
      const headLen = Math.min(HEAD_BYTES, st.size);
      const headHash = await hashFileHead(fh, headLen);
      let rotated = false;
      if (!prevState || prevState.file !== file || prevState.dev !== st.dev || prevState.ino !== st.ino || st.size < prevState.offset) {
        rotated = Boolean(prevState);
      } else if (prevState.headLen > 0 && st.size >= prevState.headLen) {
        const prefixHash = prevState.headLen === headLen ? headHash : await hashFileHead(fh, prevState.headLen);
        if (prefixHash !== prevState.headHash) rotated = true;
      } else if (prevState.headLen === 0 && st.size > 0 && prevState.offset > 0) {
        rotated = true;
      }

      let state;
      if (!prevState || rotated) {
        const prevResets = prevState?.resets ?? 0;
        state = createEmptyAgentState(file);
        state.resets = rotated ? prevResets + 1 : 0;
        state.dev = st.dev;
        state.ino = st.ino;
      } else {
        // Clone before reading so a mid-file read error leaves the cached state untouched.
        state = cloneAgentState(prevState);
      }

      const startOffset = state.offset;
      const limit = Math.min(st.size, startOffset + maxBytesPerAgent);
      let pos = startOffset;
      let bytesReadTotal = 0;
      const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, Math.max(1, limit - startOffset)));

      while (pos < limit) {
        const want = Math.min(chunk.length, limit - pos);
        const { bytesRead } = await fh.read(chunk, 0, want, pos);
        if (bytesRead <= 0) break;
        pos += bytesRead;
        bytesReadTotal += bytesRead;
        let lineStart = 0;
        for (let i = 0; i < bytesRead; i++) {
          if (chunk[i] === 0x0a) {
            const slice = chunk.subarray(lineStart, i);
            if (state.oversizedLine) {
              // Oversized line finished: check if it started with a tool/error/turn_done barrier.
              const headStr = state.pendingLine.toString("utf8");
              if (/"type"\s*:\s*"(?:tool|error|turn_done|exit)"/.test(headStr)) {
                flushAssistant(agentId, state, { allowUnclosed: true });
              }
              state.pendingLine = Buffer.alloc(0);
              state.oversizedLine = false;
            } else {
              const full = state.pendingLine.length ? Buffer.concat([state.pendingLine, slice]) : slice;
              state.pendingLine = Buffer.alloc(0);
              if (full.length <= maxLineBytes) ingestLine(agentId, state, full);
              else {
                state.oversizedDropped = true;
                if (/"type"\s*:\s*"(?:tool|error|turn_done|exit)"/.test(full.subarray(0, 256).toString("utf8"))) {
                  flushAssistant(agentId, state, { allowUnclosed: true });
                }
              }
            }
            lineStart = i + 1;
          }
        }
        if (lineStart < bytesRead) {
          const tail = chunk.subarray(lineStart, bytesRead);
          if (!state.oversizedLine) {
            const nextLen = state.pendingLine.length + tail.length;
            if (nextLen > maxLineBytes) {
              state.pendingLine = Buffer.concat([state.pendingLine, tail]).subarray(0, 256);
              state.oversizedLine = true;
              state.oversizedDropped = true;
            } else {
              state.pendingLine = state.pendingLine.length ? Buffer.concat([state.pendingLine, tail]) : Buffer.from(tail);
            }
          }
        }
      }

      // Parse any completed fences in an in-progress streamed assistant message without discarding its buffer.
      if (state.currentAssistant && bytesReadTotal > 0) {
        flushAssistant(agentId, state, { allowUnclosed: false });
      }

      const truncated = pos < st.size;
      state.offset = pos;
      state.size = st.size;
      state.mtimeMs = st.mtimeMs;
      state.headLen = headLen;
      state.headHash = headHash;
      state.lastBytesRead = bytesReadTotal;
      states.set(agentId, state);
      totalBytesRead += bytesReadTotal;
      logFailures.delete(agentId);
      return {
        state,
        degraded: truncated,
        unreadable: Boolean(state.oversizedDropped),
      };
    } catch (e) {
      if (prevState) states.set(agentId, prevState);
      else states.delete(agentId);
      if (e?.code === "ENOENT") {
        states.delete(agentId);
        logFailures.delete(agentId);
        return { state: null, degraded: false, unreadable: false };
      }
      const { degraded, givenUp } = noteFailure(logFailures, "log", agentId, e, now);
      return { state: prevState ?? null, degraded, unreadable: givenUp || Boolean(prevState?.oversizedDropped) };
    } finally {
      await fh.close();
    }
  }

  /**
   * Collect open chat asks across all eligible live agents.
   * Returns `{ asks, scannedAgentIds, degraded, unreadableCount }` where `asks` contains unanswered open asks plus
   * `answered: true` offers ONLY when they match one of `openDecisions` (so logged mirrors
   * stay suppressed without leaking unrelated old answered chat text).
   * `degraded` is true whenever a lookup/read failed transiently (within `predecessorFailGiveUpMs`),
   * a read stopped at `maxBytesPerAgent`, or the poll timed out.
   * `unreadableCount` counts chats that could not be completely read (never-readable predecessors past
   * `predecessorFailGiveUpMs`, logs failing past `predecessorFailGiveUpMs`, or dropped lines over `maxLineBytes`).
   */
  async function collectInner({
    teams = [],
    agents = [],
    homeDir = vsHome(),
    now = Date.now(),
    dismissedCards = [],
    openDecisions = [],
    resolvePredecessor = null,
  } = {}) {
    const deadlineMs = Number.isFinite(pollTimeoutMs) ? Date.now() + Math.max(0, pollTimeoutMs) : Infinity;
    let degraded = false;
    let timedOut = false;
    const unreadableIds = new Set();

    const replacedIds = replacedChatAgentIds(agents, teams);
    const agentById = new Map((agents ?? []).filter((a) => a?.id).map((a) => [a.id, a]));
    const candidates = [];
    for (const agent of agents ?? []) {
      if (!isEligibleChatAskAgent(agent, replacedIds)) continue;
      const who = resolveAgentIdentity(agent, { teams, cwd: agent.cwd });
      if (who.isOrphan || who.teamMismatch || !who.teamId) continue;
      const team = (teams ?? []).find((t) => String(t?.id ?? "").toLowerCase() === String(who.teamId).toLowerCase());
      const projectId = team?.id ? String(team.id) : String(who.teamId);
      const projectName = team?.name ? String(team.name) : projectId;
      candidates.push({ agent, who, projectId, projectName });
    }
    // M3: assign predecessor ownership deterministically to the newest live successor (stable id tie-break)
    // so two live agents claiming the same predecessor never duplicate or resurrect an answered ask.
    candidates.sort((a, b) => compareSuccessorPriority(a.agent, b.agent));

    const referencedPredIds = new Set();
    const predReferrers = new Map();
    const failedKeepIds = new Set();
    const inFlightLookups = new Map();

    const recordPredReferrer = (prevId, referrerProjectId) => {
      const projKey = normalizeAskScope(referrerProjectId);
      if (!projKey || !prevId) return;
      let refs = predReferrers.get(prevId);
      if (!refs) {
        refs = new Set();
        predReferrers.set(prevId, refs);
      }
      refs.add(projKey);
    };

    const recordPredFailure = (prevId, err) => {
      const f = noteFailure(predFailures, "predecessor", prevId, err, now);
      const lastGood = predLastGood.get(prevId) ?? null;
      if (f.degraded) degraded = true;
      else if (!lastGood) unreadableIds.add(prevId);
      failedKeepIds.add(prevId);
      return lastGood;
    };

    const lookupPredecessor = typeof resolvePredecessor === "function"
      ? (prevId, referrerProjectId) => {
          recordPredReferrer(prevId, referrerProjectId);
          referencedPredIds.add(prevId);
          const prevFail = predFailures.get(prevId);
          if (prevFail && now < prevFail.nextRetryAt) {
            const lastGood = predLastGood.get(prevId) ?? null;
            if (isFailureDegraded(prevFail, now)) degraded = true;
            else if (!lastGood) unreadableIds.add(prevId);
            failedKeepIds.add(prevId);
            return Promise.resolve(lastGood);
          }
          const cached = predCache.get(prevId);
          if (cached && cached.expiresAt > now) return Promise.resolve(cached.agent);
          const existing = inFlightLookups.get(prevId);
          if (existing) return existing;
          const remaining = deadlineMs - Date.now();
          if (timedOut || remaining <= 0) {
            timedOut = true;
            degraded = true;
            failedKeepIds.add(prevId);
            return Promise.resolve(predLastGood.get(prevId) ?? null);
          }
          const p = (async () => {
            let outcome;
            try {
              outcome = await withDeadline(Promise.resolve().then(() => resolvePredecessor(prevId)), remaining);
            } catch (e) {
              if (isPredecessorNotFoundError(e)) {
                predFailures.delete(prevId);
                predLastGood.delete(prevId);
                predCache.set(prevId, { agent: null, expiresAt: now + predecessorMissingTtlMs });
                return null;
              }
              return recordPredFailure(prevId, e);
            }
            if (outcome.timedOut) {
              timedOut = true;
              return recordPredFailure(prevId, new Error("predecessor lookup timed out"));
            }
            const fetched = outcome.value;
            if (fetched === null || fetched === undefined) {
              predFailures.delete(prevId);
              predLastGood.delete(prevId);
              predCache.set(prevId, { agent: null, expiresAt: now + predecessorMissingTtlMs });
              return null;
            }
            if (typeof fetched !== "object" || Array.isArray(fetched) || fetched.id !== prevId) {
              return recordPredFailure(prevId, new Error(`predecessor lookup returned invalid record for ${prevId}`));
            }
            predFailures.delete(prevId);
            // Only cache non-live predecessors; live records must always be re-checked against the roster.
            if (!isLiveAgent(fetched)) {
              predCache.set(prevId, { agent: fetched, expiresAt: now + predecessorCacheTtlMs });
              predLastGood.set(prevId, fetched);
            } else {
              predCache.delete(prevId);
              predLastGood.delete(prevId);
            }
            return fetched;
          })().finally(() => {
            inFlightLookups.delete(prevId);
          });
          inFlightLookups.set(prevId, p);
          return p;
        }
      : null;

    // L4/L3: resolve separate chains concurrently with a bounded worker pool.
    // Never skip remaining candidates after a timeout so cached/last-good chains keep their carried questions.
    const rawChains = new Array(candidates.length);
    let nextIdx = 0;
    const workerCount = Math.max(1, Math.min(lookupConcurrency, candidates.length));
    await Promise.all(Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= candidates.length) break;
        const entry = candidates[idx];
        rawChains[idx] = await resolveRestartChainRaw(entry.agent, entry.projectId, agentById, teams, {
          maxChainHops,
          lookupPredecessor,
        });
      }
    }));

    // Assign predecessor ownership deterministically (newest live successor first) and record sibling links (L1).
    const claimedPredIds = new Set();
    const siblingChainsByPred = new Map(); // predId -> Set<siblingAgentId>
    const eligible = [];
    const keepIds = new Set();
    for (let i = 0; i < candidates.length; i++) {
      const entry = candidates[i];
      const rawChain = rawChains[i] ?? [entry.agent.id]; // oldest -> newest
      const owned = [rawChain[rawChain.length - 1]]; // newest -> oldest
      for (let j = rawChain.length - 2; j >= 0; j--) {
        const cid = rawChain[j];
        if (claimedPredIds.has(cid)) {
          let sibs = siblingChainsByPred.get(cid);
          if (!sibs) {
            sibs = new Set();
            siblingChainsByPred.set(cid, sibs);
          }
          for (const ownedId of owned) sibs.add(ownedId);
          break;
        }
        claimedPredIds.add(cid);
        owned.push(cid);
      }
      const chainIds = owned.reverse(); // oldest -> newest
      for (const cid of chainIds) keepIds.add(cid);
      eligible.push({ ...entry, chainIds });
    }

    // Preserve cached state and read positions for predecessors whose lookup failed transiently
    // (including any already-cached ancestors behind them so recovery re-reads 0 bytes).
    const keepStack = [...failedKeepIds];
    const keepVisited = new Set(keepStack);
    while (keepStack.length > 0) {
      const id = keepStack.pop();
      keepIds.add(id);
      const cached = predLastGood.get(id) ?? predCache.get(id)?.agent;
      const rawParent = cached?.labels?.["vs.restarted-from"];
      const parentId = typeof rawParent === "string" ? rawParent.trim() : "";
      if (parentId && RUNNER_ID_RE.test(parentId) && !keepVisited.has(parentId)) {
        keepVisited.add(parentId);
        keepStack.push(parentId);
      }
    }

    // Evict archived, closed, retired, replaced (unreferenced), or mock-seat entries immediately so they never linger.
    // On poll timeout, keep existing cached states intact so unvisited chains don't lose their read positions.
    if (!timedOut) {
      for (const cachedId of [...states.keys()]) {
        if (!keepIds.has(cachedId)) states.delete(cachedId);
      }
      for (const [cachedId, entry] of predCache) {
        if (!referencedPredIds.has(cachedId) || (entry.expiresAt <= now && !keepVisited.has(cachedId))) {
          predCache.delete(cachedId);
        }
      }
      for (const cachedId of [...predLastGood.keys()]) {
        if (!referencedPredIds.has(cachedId)) predLastGood.delete(cachedId);
      }
      for (const failedId of [...predFailures.keys()]) {
        if (!referencedPredIds.has(failedId)) predFailures.delete(failedId);
      }
      for (const logFailId of [...logFailures.keys()]) {
        if (!keepIds.has(logFailId)) logFailures.delete(logFailId);
      }
    }

    const agentsDir = join(homeDir, "runner", "agents");
    const syncedStates = new Map();
    const syncOnce = async (cid) => {
      if (syncedStates.has(cid)) return syncedStates.get(cid);
      const file = join(agentsDir, `${cid}.jsonl`);
      const res = await syncAgent(cid, file, now);
      if (res.degraded) degraded = true;
      if (res.unreadable) unreadableIds.add(cid);
      syncedStates.set(cid, res.state);
      return res.state;
    };

    const unreadableIdsByProject = new Map();
    const attributedUnreadableIds = new Set();
    const markUnreadableProject = (projRaw, id) => {
      const projKey = normalizeAskScope(projRaw);
      if (!projKey || !id) return;
      let ids = unreadableIdsByProject.get(projKey);
      if (!ids) {
        ids = new Set();
        unreadableIdsByProject.set(projKey, ids);
      }
      ids.add(id);
      attributedUnreadableIds.add(id);
    };

    for (const entry of eligible) {
      for (const cid of entry.chainIds) {
        await syncOnce(cid);
        if (unreadableIds.has(cid)) markUnreadableProject(entry.projectId, cid);
      }
    }

    for (const id of unreadableIds) {
      const refs = predReferrers.get(id);
      if (!refs) continue;
      for (const projKey of refs) markUnreadableProject(projKey, id);
    }
    let hasUnattributedUnreadable = false;
    for (const id of unreadableIds) {
      if (!attributedUnreadableIds.has(id)) {
        hasUnattributedUnreadable = true;
        break;
      }
    }
    const unreadableByProject = {};
    if (!hasUnattributedUnreadable) {
      for (const [projKey, ids] of unreadableIdsByProject) {
        if (ids.size > 0) unreadableByProject[projKey] = ids.size;
      }
    }

    const rawItems = [];
    const scopeEntries = [];
    const scannedAgentIds = [];

    for (const entry of eligible) {
      const { agent, who, projectId, projectName, chainIds } = entry;
      const chainStates = chainIds.map((cid) => ({ id: cid, state: syncedStates.get(cid) ?? null }));
      const chainIdSet = new Set(chainIds);
      const siblingReplies = [];
      for (let idx = 0; idx < chainIds.length - 1; idx++) {
        const sibs = siblingChainsByPred.get(chainIds[idx]);
        if (!sibs) continue;
        for (const sibId of sibs) {
          if (chainIdSet.has(sibId)) continue;
          const sibState = syncedStates.get(sibId);
          if (!sibState) continue;
          for (const r of sibState.replies) {
            siblingReplies.push({ ...r, originAgentId: sibId, maxChainIdx: idx });
          }
        }
      }
      scannedAgentIds.push(agent.id);
      const records = mergeChainOffers(chainStates, siblingReplies);
      if (records.length === 0) continue;

      const labels = agent.labels ?? {};
      const laneRaw = typeof labels.lane === "string" && labels.lane.trim() ? labels.lane.trim() : "";
      const laneLabel = laneRaw && laneRaw !== "hub" && laneRaw !== "riffbot" ? laneRaw : undefined;
      const roleFallback = who.role === "lead" && !laneLabel ? "Overlord" : who.role === "brainstorm" ? "Buddy" : who.role === "lead" ? "Lead" : "Worker";
      const agentTitle = cleanAgentTitle(agent.title, roleFallback);

      for (const rec of records) {
        if (rec.withdrawn || rec.superseded) continue;
        const baseId = rec.offer.id;
        const canonicalId = scopedChatAskId(baseId, projectId);
        scopeEntries.push({ baseId, scope: normalizeAskScope(projectId) });
        rawItems.push({
          projectId,
          projectName,
          ...(laneLabel ? { laneLabel } : {}),
          agentId: agent.id,
          agentTitle,
          offer: {
            ...rec.offer,
            id: canonicalId,
            answered: rec.answered,
          },
          ts: rec.tsMs,
        });
      }
    }

    const ambiguousBaseIds = buildAmbiguousBaseIds(scopeEntries);
    const dismissedSet = new Set(Array.isArray(dismissedCards) ? dismissedCards.filter((x) => typeof x === "string" && x) : []);
    const openDecisionsByProj = new Map();
    for (const d of openDecisions ?? []) {
      const p = normalizeAskScope(d?.squad);
      if (!p) continue;
      const list = openDecisionsByProj.get(p) ?? [];
      list.push(d);
      openDecisionsByProj.set(p, list);
    }
    const cutoff = Number.isFinite(lookbackMs) ? now - lookbackMs : -Infinity;

    const asks = [];
    const seenKeys = new Set();
    for (const item of rawItems) {
      // Apply the same 14-day lookback to open and answered asks; keep undated asks (no usable ts) rather than dropping silently.
      if (Number.isFinite(item.ts) && item.ts > 0 && item.ts < cutoff) continue;
      const { baseId } = parseScopedChatAskId(item.offer.id);
      const dismissed = matchesDismissed(
        item.offer.id,
        item.offer.sourceRef,
        dismissedSet,
        !ambiguousBaseIds.has(baseId),
      );
      const answered = item.offer.answered || dismissed;
      if (answered) {
        const projDecisions = openDecisionsByProj.get(normalizeAskScope(item.projectId));
        if (!projDecisions?.some((d) => matchesLoggedDecision(d, item.offer))) continue;
      }
      const dedupeKey = `${normalizeAskScope(item.projectId)}\u0000${item.offer.id}\u0000${answered ? "1" : "0"}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);
      asks.push({
        ...item,
        offer: { ...item.offer, answered },
      });
    }

    return { asks, scannedAgentIds, degraded, unreadableCount: unreadableIds.size, unreadableByProject };
  }

  function collect(opts = {}) {
    const key = collectKey(opts);
    if (activeCollect && activeCollect.key === key) {
      return activeCollect.promise.then(cloneCollectResult);
    }
    const myPromise = queueTail.then(
      () => collectInner(opts),
      () => collectInner(opts),
    );
    const entry = { key, promise: myPromise };
    activeCollect = entry;
    const release = () => {
      if (activeCollect === entry) activeCollect = null;
    };
    myPromise.then(release, release);
    queueTail = myPromise.then(() => {}, () => {});
    return myPromise.then(cloneCollectResult);
  }

  return {
    collect,
    stats: () => ({
      agents: states.size,
      totalBytesRead,
      totalFileOpens,
    }),
    reset() {
      states.clear();
      predCache.clear();
      predLastGood.clear();
      predFailures.clear();
      logFailures.clear();
      activeCollect = null;
      totalBytesRead = 0;
      totalFileOpens = 0;
    },
  };
}

let defaultChatAskIndex = createChatAskIndex();

export async function collectOpenChatAsks(opts) {
  const index = opts?.index ?? defaultChatAskIndex;
  return index.collect(opts);
}

export function resetChatAskIndexForTest() {
  defaultChatAskIndex.reset();
}
