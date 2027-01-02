import { requireWake, wakeFields, withWakeOrigins, withoutWakeOrigins } from "../wake-origin.mjs";
import { foldWake, mergeWakeFields, resolveFoldWake, wakeRecord } from "../../runner/wake-record.mjs";
import { restrictedSpawnMeta, verifiedReadOnlySpawnCaller, READ_ONLY_SPAWN_ERROR } from "../spawn-caller.mjs";
// RunnerBackend: the AgentBackend seam over the VS agent runner's HTTP API (docs/PLAN_OWN_DAEMON.md Block 3).
// squad/team/lane/role/ord/profile are first-class fields on the runner record; this class maps them (and the
// runner's event log) back into the agent shapes callers read.
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getProfilesPath, loadProfiles, profileMcpExtras } from "../profiles.mjs";
import { roleMcpExtras } from "../spawn-route.mjs";
import { lookupRole } from "../role-route.mjs";
import { RunnerClient, RunnerHttpError, agentCallerFromEnv, readDiscovery, runnerHome } from "./runner-client.mjs";
import { ERR_RELAYED_LABEL, HOOK_ONLY_SPAWN_LABELS, OWNER_STOPPED_LABEL, REVIEW_STAMPS, agentMay, isClientMsgId, protectedMetaIn, validateCompactGuard } from "../../runner/runner.mjs";
import { isForbiddenRealHome, underTestRunner } from "../test-guard.mjs";
import { joinTarget, joinInto, canExtendThought } from "../reply-coalesce.mjs";
import { inputSender } from "../input-provenance.mjs";
import { MODEL_UNAVAILABLE_RE, REGION_BLOCKED_RE, formatStderrTail } from "../../runner/provider-errors.mjs";
import { pidAlive, WORKTREE_CLEANUP_BUSY, worktreeLogDirs } from "../../runner/lock.mjs";
import { applyToolEvent, oldestOpenTool, clearsOpenTools } from "../../runner/open-tools.mjs";
import { refreshWhosHere, whosHereKey } from "../whos-here.mjs";

import { createRunnerHookHost } from "./runner-hooks.mjs";
import { indexedFold, indexedFoldSync } from "./roster-index.mjs";
import { PROVIDER_ALIASES } from "../../runner/adapters/acp.mjs";
import { BALANCE_ERROR_RE, PAYMENT_REQUIRED, isBillingError, providerLimitKind } from "../../runner/provider-limit.mjs";
import { quotaBoundaryState, AGY_CLAUDE_FAILOVER_THRESHOLD, normalizeProviderFamily, readLiveCapDoc, setProviderCapped, spawnFamily } from "../provider-failover.mjs";
import { AGY_CLAUDE_FAMILY, GROK_SUB_POOL, OPENCODE_GO_POOL, PROVIDERS, quotaMatcherFamilies, resolveUsageContextMax } from "../provider-registry.mjs";
import { liveQuotaUsage, QUOTA_WINDOW_MS } from "../limits-read.mjs";
import { noteGrokRunEnded } from "../grok-usage-guard.mjs";
import { noteGoRunEnded } from "../go-usage-guard.mjs";
import { effectiveAgentRole, isLiveAgent, isRetiredRole, loadTeamsRegistry, resolveAgentIdentity, resolveLeadWinner } from "../identity.mjs";
import { tokenFlagClearOps } from "../token-flag.mjs";
import { HOLD_CLOSE_MAX_ATTEMPTS, claimPendingHoldCloses, markHoldNoticeClosed, noteLaneSpawnOutcome, releaseHoldNoticeClose } from "../spawn-streak.mjs";
import { CLAUDE_PERMISSION_MODES as CLAUDE_MODE_IDS, CLAUDE_EFFORTS } from "../../runner/adapters/claude.mjs";
import { boundHeadText, maskPemBlocks, redactSecrets } from "../../runner/redact-secrets.mjs";
import { redactHostPathTokens } from "../redact-host-paths.mjs";
import { SEAT_OWNER_READ, SEAT_PROMPT_FIELD, hasSeatSecurity, isSeatTranscript, redactSeatTimeline, seatLabelsKnown } from "../../runner/seat-transcript.mjs";
import { spawnBranchLabel } from "../review-writer-evidence.mjs";
import { makeServerPortResolver, retryOnConnRefused } from "../local-token.mjs";
import { COMPACTED_AT } from "../compact-crossing.mjs";
import { RULES_HASH_LABEL, hashRulesBlock, prependRulesRefreshNote, shouldRefreshRules, shouldRefreshRulesForRole, stripRulesRefreshNote } from "../rules-refresh.mjs";

const REPO_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
// Log event types that change the roster row (everything else is timeline-only).
const ROSTER_EVENTS = new Set(["created", "status", "meta", "exit", "archive", "unarchive", "usage", "permission", "session", "park-held", "park-forced", "park-held-dead", "bg-stopped", "bg-wake"]);

const FIRST_CLASS = ["squad", "team", "lane", "role", "ord", "profile"];
export const SEAT_CAP_DIAGNOSTIC = "mock seat fault (owner-only text withheld)";
const seatUnavailable = (message) => Object.assign(new Error(message), { code: "SEAT_UNAVAILABLE", status: 503 });
const ENV_FOR = { lane: "VS_LANE", team: "VS_TEAM", role: "VS_ROLE", profile: "VS_PROFILE" };
const CLAUDE_PERMISSION_MODES = new Set(["default", "acceptEdits", "plan", "bypassPermissions", "dontAsk", "auto"]);
const STATUS = { starting: "initializing", queued: "initializing", running: "running", idle: "idle", parked: "idle", exited: "closed", lost: "closed", unknown: "idle" };

function callerSpawnLabels(labels) {
  const copy = { ...labels };
  for (const key of HOOK_ONLY_SPAWN_LABELS) delete copy[key];
  delete copy.respawnOf;
  delete copy.respawnedAs;
  delete copy[ERR_RELAYED_LABEL]; // rn-34151678335c H2: server-only failure-relay stamp, never caller-supplied
  return copy;
}

// A "turn-progress" event proves a turn ran (assistant output / tool call / status running|idle / usage / turn_done /
// permission / session / resume_fallback). Everything else is setup, lifecycle or noise: meta / stderr / raw / limit
// (the runner's NON_PROGRESS_EVENTS) plus the events the runner appends directly (created/input/status starting|queued|parked/
// parked/error/exit/archive/unarchive/cancel). `lastProgressAt`/`lastPromptAt` are derived from this split for staleness.
const NON_PROGRESS_LOG_EVENTS = new Set(["meta", "stderr", "raw", "limit", "archive", "unarchive", "cancel", "created", "input", "parked", "error", "exit", "park-held", "park-forced", "park-probe-error", "inputs-consumed", "inputs-held"]); // inputs-*: the runner's queue bookkeeping (idea-869), never turn progress
export function isTurnProgressEvent(e) {
  if (!e || typeof e !== "object") return false;
  if (e.type === "status") return e.status === "running" || e.status === "idle";
  return !NON_PROGRESS_LOG_EVENTS.has(e.type);
}

/**
 * Did a roster read that saw the runner at `read` ({ boot, seq }, reported with the roster) cover every write the runner had
 * settled at `now` (a GET /write-seq probe taken after the reader arrived)? No probe answer (an older runner, or it did not
 * answer): yes, as before idea-233 (d). A read without a stamp, or from another runner boot, is not trusted against a probe.
 */
export function rosterCovers(read, now) {
  if (!now) return true;
  return !!read && read.boot === now.boot && read.seq >= now.seq;
}

/** Roster work on the serialized live chain waits at most this long on the runner; a timeout takes the same path as a failed fetch. */
const ROSTER_FETCH_MS = 8000;
const ROSTER_CACHE_TTL_MS = 2000;
const AGENT_CACHE_MAX = 40_000;
const SEED_RETRY_BASE_MS = 1000;
const SEED_RETRY_MAX_MS = 10_000;
const bounded =(p, ms = ROSTER_FETCH_MS) => {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error("runner request timed out")), ms); t.unref?.(); })]).finally(() => clearTimeout(t));
};

function successorLabel(id, labels) {
  const next = String(labels?.respawnedAs ?? "").trim();
  return next === id ? "" : next;
}

export const isAutoArchivedWorker = (agent) =>
  Boolean(agent?.archivedAt && agent.labels?.role === "worker" && agent.labels?.["vs.auto-archived"] === "1" && !successorLabel(agent.id, agent.labels));

/** Workers, retired roles (e.g. former-lead), and auto-archived leads/Buddies carry vs.auto-archived=1 and revive on send. */
export const isAutoArchivedAgent = (agent) => hasAutoArchiveMarker(agent) &&
  (agent.labels.role !== "worker" || !successorLabel(agent.id, agent.labels));

function hasAutoArchiveMarker(agent) {
  if (!agent?.archivedAt || agent.labels?.["vs.auto-archived"] !== "1") return false;
  const role = String(agent.labels?.role ?? "").trim().toLowerCase();
  return role === "worker" || role === "lead" || role === "brainstorm" || role === "buddy" || isRetiredRole(role);
}

function scopedWorker(agent) {
  return agent?.labels?.role === "worker" && typeof agent.labels.team === "string" &&
    agent.labels.team.trim() !== "" && !isSeatTranscript(agent);
}

function workerSuperseded(id, successorId) {
  return Object.assign(new Error(`cannot revive ${id}: superseded by ${successorId}; message ${successorId} instead`), {
    code: "WORKER_SUPERSEDED",
    successorId,
  });
}

// The runner returns this specific 409 before mutating the agent log. Retrying other failures could duplicate a spawn.
// idea-3525 (Bug176 M1): a busy 409 still standing when the budget runs out is tagged code WORKTREE_CLEANUP_BUSY, so no
// caller reads it as the runner's other 409s ("agent cannot be resumed": replace it).
export const isWorktreeCleanupBusy = (err) => err?.code === "WORKTREE_CLEANUP_BUSY" || (err?.status === 409 && err?.message === WORKTREE_CLEANUP_BUSY);
async function retryWorktreeCleanup(request, budgetMs = 10_000) {
  const deadline = performance.now() + budgetMs;
  const exhausted = (err) => { try { err.code ??= "WORKTREE_CLEANUP_BUSY"; } catch { /* frozen */ } return err; };
  for (;;) {
    try {
      return await request();
    } catch (err) {
      if (err?.status !== 409 || err.message !== WORKTREE_CLEANUP_BUSY) throw err;
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw exhausted(err);
      await delay(Math.min(250, remaining));
      if (performance.now() >= deadline) throw exhausted(err);
    }
  }
}

// Solid867 M1: transport codes raised before the create request reached the runner (no socket, no route, no listener).
const PRE_CONNECT_CODES = new Set(["ECONNREFUSED", "ENOENT", "ENOTFOUND", "EHOSTUNREACH", "ENETUNREACH", "EADDRNOTAVAIL", "UND_ERR_CONNECT_TIMEOUT"]);
/**
 * Solid867 M1: may a failed POST /agents still have created the agent? Uncertain: a timeout, a mid-flight reset or hang-up
 * (any transport code but a pre-connect one, from fetch's `cause.code`) or a 5xx (the runner answers 500 for any failure
 * after its `created` record). Confirmed not created: never sent, a pre-connect refusal (ECONNREFUSED & co), a 4xx (the
 * runner refuses before that record), status 0 (no runner) or a status-less local error (raised before the socket is used).
 */
export function createOutcomeUncertain(err, posted) {
  if (!posted || !err) return false;
  if (err.transport === true) return err.timedOut === true || !PRE_CONNECT_CODES.has(err.code);
  return Number.isInteger(err.status) && err.status >= 500;
}

export const isRunnerId =(id) => typeof id === "string" && id.startsWith("rn-");

/** The runner-client request option for a backend call's opts: only when the caller was given explicitly (null = admin). */
// Keep explicit server authority across serialization. Legacy events retain
// their old shape so a missing stamp on a versioned event remains detectable.
const eventOrigin = (...rows) => rows.some(row => row?.wakeVersion) ? wakeRecord(...rows) : mergeWakeFields(...rows);
const pairedInputRevive = Symbol("verified paired Director input");
const asCaller = (opts) => ({ ...mergeWakeFields(opts), ...(opts && "caller" in opts ? { caller: opts.caller } : {}) });

// Non-enumerable key on a created agent carrying per-await createAgent timing (ms, in order) so the caller's
// `spawn-timing` metric can print createAgent sub-parts (docs/PLAN_WORKAROUND_FOLLOWUPS.md F1b). Object spread drops it.
export const SPAWN_TIMING = Symbol("spawn-timing");

/** idea-1214: how long an agent waits on the VS server's spawn (hook + runner create + roster read). Hooks can be slow. */
export const VS_SERVER_SPAWN_TIMEOUT_MS = 180_000;
export const VS_SERVER_SPAWN_ROUTE = "/__vibesquad/runner/spawn";

/**
 * idea-1214: an agent process's spawn, sent to the VS server (POST /__vibesquad/runner/spawn) as that agent. The server
 * verifies the agent, runs before("agent.create") itself and asks the runner with its bearer + the agent's headers; the
 * runner refuses an agent-only POST /agents. Fails closed: no answer is an error naming the VS server, never a local spawn.
 * Returns the created agent (the route's `{ agent }`).
 */
export async function spawnViaVsServer(body, caller, { env = process.env, fetchImpl = fetch, timeoutMs = VS_SERVER_SPAWN_TIMEOUT_MS } = {}) {
  const id = String(caller?.id ?? "").trim();
  const token = String(caller?.token ?? "").trim();
  if (!id || !token) throw new RunnerHttpError(403, `403: agent token invalid for ${id || "(no VS_AGENT_ID)"} (an agent spawn needs both VS_AGENT_ID and VS_AGENT_TOKEN; nothing was sent)`);
  // Under a test runner the process env (an agent shell's VIBESQUAD_PORT) and the default port both name the developer's live
  // server: a test must pass its own port in an explicit env, else this fails closed and sends nothing.
  const testRun = underTestRunner();
  const resolveDiscPort = makeServerPortResolver({
    home: () => String((testRun && env === process.env ? "" : env?.VIBESQUAD_HOME) || (testRun ? "" : process.env.VIBESQUAD_HOME) || "").trim() || undefined,
    fallbackPort: 4180,
    allowEnvPort: false,
    readDiscovery: !testRun,
  });
  const resolveTarget = () => {
    const portVar = String((testRun && env === process.env ? "" : env?.VIBESQUAD_PORT) || (testRun ? "" : process.env.VIBESQUAD_PORT) || "").trim();
    // idea-1381: the port is spliced into the URL that carries the agent's token, so only 1-5 digits in 1-65535 pass. Anything
    // else ("4180@evil.example", "4180/x?", "99999", "0x10") fails closed like a missing port: 503, nothing sent, never the default.
    const portOk = /^[0-9]{1,5}$/.test(portVar) && Number(portVar) >= 1 && Number(portVar) <= 65535;
    const port = portVar ? (portOk ? Number(portVar) : NaN) : (testRun ? NaN : resolveDiscPort());
    const targetUrl = `http://127.0.0.1:${portVar ? (portOk ? port : "(invalid port)") : (Number.isFinite(port) ? port : 4180)}${VS_SERVER_SPAWN_ROUTE}`;
    const makeDown = (why) => Object.assign(new RunnerHttpError(503, `VS server unreachable at ${targetUrl} (${why}): an agent spawns only through the VibeSquad server; nothing was spawned. Start or restart VibeSquad, then retry.`), { code: "VS_SERVER_DOWN", unreachable: true });
    if (!portVar && testRun) throw makeDown("no explicit VIBESQUAD_PORT under a test runner");
    if (portVar && !portOk) throw makeDown(`VIBESQUAD_PORT ${JSON.stringify(portVar.slice(0, 32))} is not a port number (1-65535)`);
    return { url: targetUrl, down: makeDown };
  };
  const payload = JSON.stringify(body ?? {});
  let url;
  let down;
  let res;
  try {
    res = await retryOnConnRefused(async () => {
      ({ url, down } = resolveTarget());
      return await fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-vs-agent-id": id, "x-vs-agent-token": token },
        body: payload,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    });
  } catch (e) {
    if (e instanceof RunnerHttpError && e.code === "VS_SERVER_DOWN") throw e;
    const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
    if (timedOut) {
      throw Object.assign(new RunnerHttpError(504, `VS server did not answer the spawn in ${Math.round(timeoutMs / 1000)}s (${url}): the spawn may still land; check vs who before retrying.`), { code: "VS_SERVER_TIMEOUT" });
    }
    throw down(e?.cause?.code || e?.message || "connection failed");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = new RunnerHttpError(res.status, `${res.status}: VS server spawn refused: ${data?.error ?? `server answered ${res.status}`}`);
    if (data?.code) error.code = data.code;
    throw error;
  }
  const agent = data?.agent;
  if (!agent || typeof agent !== "object" || !agent.id) throw new RunnerHttpError(502, `VS server spawn answered without an agent (${url})`);
  return agent;
}

const iso = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString() : null);

/**
 * Adapter usage events -> the usage shapes callers read: lastUsage (what lead-handoff / the UI context meter use)
 * and tokenUsage (same numbers, plain). Empty until the adapter has reported one.
 */
function usageFields(u) {
  if (!u || !Number.isFinite(u.contextTokens)) return {};
  const model = typeof u.model === "string" && u.model.trim() ? u.model.trim() : null;
  const contextMax = resolveUsageContextMax(u);
  const lastUsage = {
    contextWindowUsedTokens: u.contextTokens,
    ...(contextMax != null ? { contextWindowMaxTokens: contextMax } : {}),
    ...(model ? { model } : {}),
    inputTokens: u.inputTokens ?? u.contextTokens,
    ...(Number.isFinite(u.outputTokens) ? { outputTokens: u.outputTokens } : {}),
    ...(Number.isFinite(u.costUsd) ? { costUsd: u.costUsd } : {}),
    // K2b: only an explicit compacted === true flag marks a post-compact estimate; never inferred from comparing values.
    ...(u.compacted === true ? { compactEstimate: true } : {}),
  };
  return { lastUsage, tokenUsage: { ...lastUsage, usedTokens: u.contextTokens } };
}

const MODE_LABELS = { default: "Default", plan: "Plan", acceptEdits: "Accept Edits", auto: "Auto", bypassPermissions: "Bypass Perms", dontAsk: "Don't Ask" };
/** The modes a runner agent really has: claude's permission modes, or what its ACP agent advertised (none until its first session). */
function modesFor(rec) {
  const ids = PROVIDERS[rec.provider]?.nativePermissionConfig ? CLAUDE_MODE_IDS : (rec.offered?.modes ?? []);
  return ids.map((id) => ({ id, label: MODE_LABELS[id] ?? id }));
}

/** Runner status record -> the agent snapshot shape (PaseoAgent) the callers and UI read. */
export function toAgent(rec) {
  const meta = rec.meta ?? {};
  const providerConfig = PROVIDERS[rec.provider];
  const defaultMode = providerConfig?.nativePermissionConfig ? providerConfig.roleMode ?? null : null;
  const labels = { ...(meta.labels ?? {}) };
  for (const k of FIRST_CLASS) if (meta[k] !== undefined && meta[k] !== null && meta[k] !== "") labels[k] = String(meta[k]);
  // Normal review evidence belongs to the immutable runner log only. Project
  // the same agent as before for verdict checks and server attestation, which
  // interpret a visible tip/base as a binding Tier A assignment.
  if (labels["vs.review-evidence"] === "usage" && labels.stakes === "normal" &&
      !String(labels["vs.review-target"] ?? "").trim() &&
      !String(labels["vs.review-git-common-dir"] ?? "").trim()) {
    for (const key of REVIEW_STAMPS) delete labels[key];
  }
  labels.backend = "runner";
  return {
    // Preserve the source version. Re-stamping an older/unknown snapshot
    // as a new event would turn it into a verified runner source.
    ...(rec.wakeVersion != null ? { wakeVersion: rec.wakeVersion, wakeOrigins: rec.wakeOrigins } : mergeWakeFields(rec)),
    ...(rec.readOnlySpawn || restrictedSpawnMeta(meta) ? { readOnlySpawn: true } : {}),
    id: rec.id,
    provider: rec.provider,
    model: rec.model ?? null,
    cwd: rec.cwd,
    title: meta.title || rec.id,
    status: STATUS[rec.status] ?? "idle",
    // Closed-but-resumable (lost, saved session, no exit): the roster/who/send treat it as live. Exposed by the runner's
    // status record from the same predicate as the resume endpoint's 409 (Runner._resumable).
    resumable: rec.resumable === true,
    // Raw runner status 'lost' (restarted, child gone) is flattened to 'closed' above; keep the flag so vs who can
    // print "lost" instead of "closed" for a still-resumable agent.
    lost: rec.status === "lost",
    // Raw runner status 'exited' is also flattened to 'closed' above; keep the flag so callers can distinguish
    // a runner-reported exited agent from a synthetic bare "closed" snapshot.
    exited: rec.status === "exited",
    labels,
    ...(labels["vs.parent"] ? { parentAgentId: labels["vs.parent"] } : {}),
    modeId: meta.permissionMode ?? meta.acpMode ?? defaultMode,
    currentModeId: meta.permissionMode ?? meta.acpMode ?? defaultMode,
    thinkingOptionId: meta.thinkingOptionId ?? null,
    availableModes: modesFor(rec),
    thinkingOptions: (providerConfig?.nativePermissionConfig ? CLAUDE_EFFORTS : (rec.offered?.efforts ?? []))
      .filter((id) => typeof id === "string" && id.trim())
      .map((id) => ({ id, label: id })),
    ...(typeof rec.sessionId === "string" && rec.sessionId ? { sessionId: rec.sessionId } : {}),
    ...(typeof rec.compactSupported === "boolean" ? { compactSupported: rec.compactSupported } : {}),
    ...(meta.featureValues ? { featureValues: meta.featureValues } : {}),
    ...(rec.queued ? { queued: { ahead: rec.queued.ahead } } : {}),
    requiresAttention: (rec.pendingPermissions ?? []).length > 0,
    pendingPermissions: (rec.pendingPermissions ?? []).map((p) => ({ id: p.id, toolName: p.toolName ?? null })),
    ...usageFields(rec.usage),
    ...(Number.isInteger(rec.turns) && rec.turns >= 0 ? { turns: rec.turns } : {}),
    ...(Number.isSafeInteger(rec.lastSeq) && rec.lastSeq >= 0 ? { lastSeq: rec.lastSeq } : {}),
    ...(rec.chainProvenance ? { chainProvenance: rec.chainProvenance } : {}),
    createdAt: iso(rec.createdAt),
    updatedAt: iso(rec.updatedAt ?? rec.createdAt),
    lastActivityAt: iso(rec.updatedAt ?? rec.createdAt),
    ...(rec.lastPromptAt != null ? { lastPromptAt: iso(rec.lastPromptAt) } : {}),
    ...(rec.lastProgressAt != null ? { lastProgressAt: iso(rec.lastProgressAt) } : {}),
    ...(rec.promptLogUnavailable === true ? { promptLogUnavailable: true } : {}),
    archivedAt: iso(rec.archivedAt),
    ...openToolFields(STATUS[rec.status] === "running" ? rec.openTool : null),
    ...(rec.bgHeld ? { bgHeld: true } : {}), // idea-631: idle with a background shell still holding its park: its turn end is not a report
    workspaceId: null,
    backend: "runner",
  };
}

/** Cache key for toAgent() covering every field that can change without bumping lastSeq. */
function recCacheKey(r) {
  const ot = r.openTool;
  const q = r.queued;
  const p = r.pendingPermissions;
  const u = r.usage;
  let perms = "";
  if (p?.length) {
    for (let i = 0; i < p.length; i++) perms += `${i ? "," : ""}${p[i].id}:${p[i].toolName ?? ""}`;
  }
  return `${r.lastSeq}|${r.status ?? ""}|${r.updatedAt ?? ""}|${r.archivedAt ?? ""}|${r.resumable ? 1 : 0}|${r.bgHeld ? 1 : 0}|${r.sessionId ?? ""}|${typeof r.compactSupported === "boolean" ? (r.compactSupported ? 1 : 0) : ""}|${r.lastPromptAt ?? ""}|${r.lastProgressAt ?? ""}|${r.promptLogUnavailable ? 1 : 0}|${r.turns ?? ""}|${r.provider ?? ""}|${r.model ?? ""}|${q ? q.ahead : ""}|${ot ? `${ot.since}:${ot.name ?? ""}:${ot.timeoutMs ?? ""}` : ""}|${perms}|${u ? `${u.model ?? ""}:${u.contextTokens ?? ""}:${u.contextMax ?? ""}:${u.inputTokens ?? ""}:${u.outputTokens ?? ""}:${u.costUsd ?? ""}:${u.compacted === true ? 1 : 0}` : ""}`;
}

/**
 * R4-1 payload contract (agent summary, every roster / agent upsert / `tools` delta): the oldest tool call still in flight.
 *   openToolSince: number | null       epoch ms the call opened (null = no tool in flight)
 *   openToolName: string | null        the tool's name ("Bash", an ACP title)
 *   openToolTimeoutMs: number | null   the tool's own timeout when its call carried one
 * Always present (null when none), so a client can tell "server says no tool" from "old server, field unknown".
 */
export function openToolFields(t) {
  const ok = t && Number.isFinite(t.since);
  return { openToolSince: ok ? t.since : null, openToolName: ok ? t.name ?? "tool" : null, openToolTimeoutMs: ok && Number.isFinite(t.timeoutMs) ? t.timeoutMs : null };
}

/**
 * Liveness of the runner process that owns a home: { alive, startedAt } from <home>/runner.json, or null when no
 * runner ever wrote one (then nothing can be said and the log status stands).
 */
function runnerLiveness(home) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(home, "runner.json"), "utf8"));
    const alive = pidAlive(j.pid);
    return { alive, startedAt: Number.isFinite(j.startedAt) ? j.startedAt : 0 };
  } catch {
    return null;
  }
}

/**
 * Synchronous, read-only view of a runner agent straight from its JSONL log (<runner home>/agents/<id>.jsonl).
 * For callers that cannot await the HTTP API (vs log identity, vs who). Returns the toAgent() snapshot or null.
 */
export function readRunnerAgentSync(id, { env = process.env, home, liveness } = {}) {
  if (!isRunnerId(id) || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  let text;
  try {
    text = fs.readFileSync(path.join(home ?? runnerHome(env), "agents", `${id}.jsonl`), "utf8");
  } catch {
    return null;
  }
  const f = foldRunnerLog(id);
  for (const line of text.split("\n")) f.feed(line);
  return f.finish(home ?? runnerHome(env), env, liveness);
}

const yieldLoop = () => new Promise((r) => setImmediate(r));
const FOLD_YIELD_LINES = 2000; // a multi-MB log must not hold the loop for its whole parse

/** Same snapshot as readRunnerAgentSync, but file read is async and the parse yields to the event loop. */
export async function readRunnerAgent(id, { env = process.env, home, liveness } = {}) {
  if (!isRunnerId(id) || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  const h = home ?? runnerHome(env);
  let text;
  try {
    text = await fs.promises.readFile(path.join(h, "agents", `${id}.jsonl`), "utf8");
  } catch {
    return null;
  }
  const f = foldRunnerLog(id);
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    f.feed(lines[i]);
    if (i % FOLD_YIELD_LINES === FOLD_YIELD_LINES - 1) await yieldLoop();
  }
  return f.finish(h, env, liveness);
}

/**
 * One agent log's fold state, plain data plus two Maps (perms, tools) so it can be saved in the roster index
 * (roster-index.mjs) and resumed at a byte offset: feedFoldLine() each line in log order, finishFold() for the snapshot.
 * Only what finishFold reads is kept from events (timestamps, the created event's provider/model/cwd, the usage numbers).
 */
export function newFoldState() {
  return {
    created: null, // { provider, model, cwd, ts }
    status: "unknown",
    exited: false,
    archivedAt: null,
    hasLast: false,
    lastSeq: undefined,
    lastTs: undefined,
    lastLiveTs: undefined, // last event that proves a child ran: meta/archive appends happen on lost agents too
    lastPromptTs: undefined, // last input/created event (the "most recent prompt/created" clock for staleness)
    lastProgressTs: undefined, // last turn-progress event (output/tool/status running|idle/usage/…)
    usage: null,
    queued: null, // last `queued` status event's ahead count (waiting for a turn slot), like the async status record
    perms: new Map(),
    meta: {},
    offered: null,
    compactSupported: undefined,
    sessionId: null,
    tools: new Map(), // R4-1: open tool calls, same reducer as the runner's own fold
    turns: 0,
    bgHeld: false, // idea-631: idle, but the runner holds its park on a background shell (park-held) until a new status/park/exit
    chainProvenance: { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, lastRespawnedAs: null, targetStampSeen: false },
  };
}

const USAGE_KEYS = ["contextTokens", "contextMax", "model", "inputTokens", "outputTokens", "costUsd", "compacted"]; // all usageFields() reads

export function feedFoldLine(st, line) {
  if (!line) return;
  let e;
  try { e = JSON.parse(line); } catch { st.invalidLine = true; return; }
  if (typeof e?.type !== "string") { st.invalidLine = true; return; }
  foldWake(st, e);
  st.hasLast = true;
  st.lastSeq = e.seq;
  st.lastTs = e?.ts;
  applyToolEvent(st.tools, e);
  if (e.type !== "meta" && e.type !== "archive") st.lastLiveTs = e.ts;
  if (e.type === "input" || e.type === "created") st.lastPromptTs = e.ts;
  if (isTurnProgressEvent(e)) st.lastProgressTs = e.ts;
  const cp = st.chainProvenance ?? (st.chainProvenance = { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, lastRespawnedAs: null, targetStampSeen: false });
  const hasTarget = (l) => Boolean(l && typeof l === "object" && (
    String(l["vs.review-evidence"] ?? "").trim().toLowerCase() === "target" ||
    String(l["vs.review-target"] ?? "").trim() !== "" ||
    String(l["vs.review-git-common-dir"] ?? "").trim() !== ""
  ));
  if (e.type === "created") {
    st.created = { provider: e.provider, model: e.model, cwd: e.cwd, ts: e.ts, readOnlySpawn: restrictedSpawnMeta(e.meta) };
    Object.assign(st.meta, e.meta);
    const cl = e.meta?.labels;
    if (cl && typeof cl === "object") {
      if (hasTarget(cl)) cp.targetStampSeen = true;
      if (Object.hasOwn(cl, "respawnOf") && cl.respawnOf != null && cl.respawnOf !== "") {
        if (typeof cl.respawnOf === "string" && cl.respawnOf.trim()) cp.createdRespawnOf = cl.respawnOf.trim();
        else cp.respawnOfMalformed = true;
      }
      if (Object.hasOwn(cl, "respawnedAs") && cl.respawnedAs != null && cl.respawnedAs !== "") {
        cp.createdRespawnedAs = true;
        if (typeof cl.respawnedAs === "string" && cl.respawnedAs.trim()) cp.lastRespawnedAs = cl.respawnedAs.trim();
        else cp.respawnedAsMutated = true;
      }
    }
  }
  else if (e.type === "meta") {
    if (st.offered?.efforts?.length && e.patch?.model !== undefined && e.patch.model !== (st.meta.model ?? st.created?.model)) {
      st.offered = { ...st.offered, efforts: [] };
    }
    const pl = e.patch?.labels;
    if (pl && typeof pl === "object") {
      if (hasTarget(pl)) cp.targetStampSeen = true;
      if (Object.hasOwn(pl, "respawnOf")) cp.respawnOfMutated = true;
      if (Object.hasOwn(pl, "respawnedAs")) {
        const raw = pl.respawnedAs;
        if (typeof raw !== "string" || !raw.trim()) cp.respawnedAsMutated = true;
        else {
          const next = raw.trim();
          if (cp.lastRespawnedAs && cp.lastRespawnedAs !== next) cp.respawnedAsMutated = true;
          cp.lastRespawnedAs = next;
        }
      }
    }
    Object.assign(st.meta, e.patch, e.patch?.labels ? { labels: { ...st.meta.labels, ...e.patch.labels } } : {});
  }
  else if (e.type === "session") {
    if (e.sessionId) {
      st.sessionId = e.sessionId;
      // Replacement/new session resets session-scoped compactSupported unless explicitly set on this event.
      st.compactSupported = typeof e.compactSupported === "boolean" ? e.compactSupported : undefined;
    } else if (typeof e.compactSupported === "boolean") {
      if (!e.compactSessionId || e.compactSessionId === st.sessionId) st.compactSupported = e.compactSupported;
    }
    if (Array.isArray(e.modes)) st.offered = { modes: e.modes, models: Array.isArray(e.models) ? e.models : [] };
    if (Array.isArray(e.efforts)) st.offered = { ...(st.offered ?? { modes: [], models: [] }), efforts: e.efforts };
  }
  else if (e.type === "park-held") st.bgHeld = true;
  else if (e.type === "status") { if (e.status !== "idle") st.bgHeld = false; st.status = e.status; st.queued = e.status === "queued" && Number.isInteger(e.ahead) ? { ahead: e.ahead } : null; }
  else if (e.type === "exit") { st.exited = true; st.bgHeld = false; }
  else if (e.type === "park-forced" || e.type === "parked" || e.type === "bg-stopped" || e.type === "bg-wake") st.bgHeld = false;
  else if (e.type === "archive") st.archivedAt = e.ts;
  else if (e.type === "unarchive") st.archivedAt = null;
  else if (e.type === "usage") { const u = {}; for (const k of USAGE_KEYS) if (k in e) u[k] = e[k]; st.usage = u; }
  else if (e.type === "turn_done") st.turns = (st.turns ?? 0) + 1;
  else if (e.type === "permission") { if (e.phase === "request") st.perms.set(e.id, { id: e.id, toolName: e.toolName }); else st.perms.delete(e.id); }
}

/** JSON-safe copy of a fold state (Maps as entry lists, insertion order kept) and back. */
export const saveFoldState = (st) => ({ ...st, perms: [...st.perms], tools: [...st.tools] });
export const loadFoldState = (j) => ({ ...newFoldState(), ...j, perms: new Map(j.perms ?? []), tools: new Map(j.tools ?? []) });

/** The toAgent() snapshot of a fold state (null without a created event). */
export function finishFold(id, st, home, env, liveness) {
  if (!st.created) return null;
  let status = st.status;
  // The log's last status is not liveness (runner/runner.mjs summary: "log says running but no child in this process").
  // A non-parked agent whose last event predates the running runner's start, or whose runner is dead, has no child: lost.
  if (!st.exited && status !== "parked") {
    const rl = liveness === undefined ? runnerLiveness(home ?? runnerHome(env)) : liveness;
    if (rl && (!rl.alive || (st.lastLiveTs ?? 0) < rl.startedAt)) status = "lost";
  }
  // A lost (restarted) agent is resumable in place only when it has a saved session and never exited/archived:
  // the same predicate the runner's resume endpoint (409) applies (_lostSpec/_parkedSpec). Every adapter canPark today.
  const resumable =
    status === "lost" &&
    !st.archivedAt &&
    typeof st.sessionId === "string" &&
    st.sessionId !== "" &&
    !st.sessionId.startsWith("-");
  const { created, meta } = st;
  const restricted = Boolean(created.readOnlySpawn || restrictedSpawnMeta(meta));
  const cp = st.chainProvenance;
  const chainProvenance = cp ? {
    createdRespawnOf: cp.createdRespawnOf ?? null,
    respawnOfMalformed: cp.respawnOfMalformed === true,
    respawnOfMutated: cp.respawnOfMutated === true,
    createdRespawnedAs: cp.createdRespawnedAs === true,
    respawnedAsMutated: cp.respawnedAsMutated === true,
    targetStampSeen: cp.targetStampSeen === true,
  } : undefined;
  return toAgent({
    ...resolveFoldWake(id, st, restricted), readOnlySpawn: restricted, id, provider: created.provider, model: meta.model ?? created.model, cwd: created.cwd, meta, ...(st.offered ? { offered: st.offered } : {}), ...(typeof st.sessionId === "string" && st.sessionId ? { sessionId: st.sessionId } : {}), ...(typeof st.compactSupported === "boolean" ? { compactSupported: st.compactSupported } : {}),
    status: st.exited ? "exited" : status, createdAt: created.ts, updatedAt: st.hasLast ? st.lastTs : undefined, archivedAt: st.archivedAt,
    lastSeq: st.lastSeq,
    lastPromptAt: st.lastPromptTs ?? null, lastProgressAt: st.lastProgressTs ?? null,
    usage: st.usage, turns: st.turns ?? 0, pendingPermissions: [...st.perms.values()], resumable, openTool: oldestOpenTool(st.tools), bgHeld: st.bgHeld === true && status === "idle" && !st.exited,
    ...(status === "queued" && !st.exited && st.queued ? { queued: st.queued } : {}),
    ...(chainProvenance ? { chainProvenance } : {}),
  });
}

/** Incremental fold of one agent log: feed() each line, then finish() for the toAgent() snapshot (null without a created event). */
function foldRunnerLog(id) {
  const st = newFoldState();
  return { feed: (line) => feedFoldLine(st, line), finish: (home, env, liveness) => finishFold(id, st, home, env, liveness) };
}

/** The roster index's fold: the same reducer, plus a version that changes whenever the reducer's source does. */
let foldVersion;
export const ROSTER_FOLD = {
  init: newFoldState,
  feed: feedFoldLine,
  save: saveFoldState,
  load: loadFoldState,
  get version() {
    if (foldVersion) return foldVersion;
    let tools = "";
    try { tools = fs.readFileSync(path.join(REPO_ROOT, "runner", "open-tools.mjs"), "utf8"); } catch { tools = String(Math.random()); } // unreadable: never trust an old index
    foldVersion = createHash("sha1").update([newFoldState, feedFoldLine, restrictedSpawnMeta, saveFoldState, loadFoldState, isTurnProgressEvent, foldWake, mergeWakeFields, wakeRecord].map(String).join("|") + tools + JSON.stringify([...NON_PROGRESS_LOG_EVENTS]) + JSON.stringify(USAGE_KEYS)).digest("hex").slice(0, 16);
    return foldVersion;
  },
};

/** The created event is the log's first line: read just that (never the whole log) for a cheap id -> cwd. */
function parseCreatedCwd(head) {
  const nl = head.indexOf("\n");
  if (nl < 0) return undefined; // longer than the window (or still being written): caller falls back
  try { const e = JSON.parse(head.slice(0, nl)); return e?.type === "created" ? (typeof e.cwd === "string" ? e.cwd : null) : undefined; } catch { return undefined; }
}
const HEAD_BYTES = 16 * 1024;
export function readRunnerCwdSync(id, { env = process.env, home } = {}) {
  if (!isRunnerId(id) || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  const file = path.join(home ?? runnerHome(env), "agents", `${id}.jsonl`);
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(HEAD_BYTES);
    const n = fs.readSync(fd, buf, 0, HEAD_BYTES, 0);
    const cwd = parseCreatedCwd(buf.toString("utf8", 0, n));
    if (cwd !== undefined) return cwd;
  } catch { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch {} }
  return readRunnerAgentSync(id, { env, home })?.cwd ?? null; // unusual first line: the full fold
}
export async function readRunnerCwd(id, { env = process.env, home } = {}) {
  if (!isRunnerId(id) || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) return null;
  const file = path.join(home ?? runnerHome(env), "agents", `${id}.jsonl`);
  let fh;
  try {
    fh = await fs.promises.open(file, "r");
    const buf = Buffer.alloc(HEAD_BYTES);
    const { bytesRead } = await fh.read(buf, 0, HEAD_BYTES, 0);
    const cwd = parseCreatedCwd(buf.toString("utf8", 0, bytesRead));
    if (cwd !== undefined) return cwd;
  } catch { return null; } finally { await fh?.close().catch(() => {}); }
  return (await readRunnerAgent(id, { env, home }))?.cwd ?? null;
}

/** Ids of the agent logs in a runner home, or null when it has no agents dir. */
function runnerLogIds(dir) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return null;
  }
  return names.filter((f) => f.endsWith(".jsonl")).map((f) => f.slice(0, -6)).filter((id) => isRunnerId(id) && /^[A-Za-z0-9_-]{1,64}$/.test(id));
}

/**
 * Every runner agent on this machine (sync, log-derived). Empty when no runner dir exists. Folds only the bytes appended since
 * the last read (roster-index.mjs): the full re-fold of every log on each call was 7-11s of CPU live (unit-roster-no-refold).
 */
export function listRunnerAgentsSync({ env = process.env, requireComplete = false } = {}) {
  const home = runnerHome(env);
  const agentsDir = path.join(home, "agents");
  const dirs = requireComplete ? worktreeLogDirs(agentsDir) : [agentsDir];
  const liveness = runnerLiveness(home); // once for the whole list, not per agent
  const agents = [];
  for (const dir of dirs) {
    const ids = runnerLogIds(dir);
    if (!ids) {
      if (requireComplete) throw new Error(`cannot read runner log directory ${path.basename(dir)}`);
      continue;
    }
    // The shared index covers the standard roster. Custom logs can have the same IDs, so fold them separately.
    if (isForbiddenRealHome(dir) && dir !== agentsDir) throw new Error("runner agent directory unavailable to tests");
    const folded = dir === agentsDir ? indexedFoldSync(home, ids, ROSTER_FOLD, { requireReadable: requireComplete }) : ids.map((id) => {
      const file = path.join(dir, `${id}.jsonl`);
      const state = newFoldState();
      try {
        if (!fs.statSync(file).isFile()) throw new Error("not a regular file");
        for (const line of fs.readFileSync(file, "utf8").split("\n")) feedFoldLine(state, line);
      } catch (err) {
        throw new Error(`cannot read runner log ${id}.jsonl`, { cause: err });
      }
      return { id, state };
    });
    for (const { id, state } of folded) {
      if (requireComplete && (typeof state.created?.cwd !== "string" || !state.created.cwd.trim() || state.invalidLine)) {
        throw new Error(`incomplete runner log ${id}.jsonl`);
      }
      let agent;
      try {
        agent = finishFold(id, state, home, env, liveness);
      } catch (err) {
        if (requireComplete) throw new Error(`invalid runner record in ${id}.jsonl`, { cause: err });
        throw err;
      }
      if (agent) agents.push(agent);
    }
  }
  return agents;
}

/**
 * The CLI's roster (vs who / whoami / handoff): the live runner's own folded records (GET /agents?full=1, sent as this process's
 * caller: an agent shell's token, else the owner's bearer), else listRunnerAgentsSync when the runner is down, still booting
 * (no runner.json naming it yet), hung past timeoutMs, or refuses. Same snapshot shape either way (toAgent).
 */
export async function listRunnerAgentsLive({ env = process.env, timeoutMs = 8000, client } = {}) {
  const home = runnerHome(env);
  if (client || readDiscovery(home)) {
    try {
      const rc = client ?? new RunnerClient({ home, env, requestTimeoutMs: timeoutMs, restartWaitMs: 0 });
      const res = await rc.request("GET", "/agents?full=1");
      if (Array.isArray(res?.agents)) return res.agents.filter(Boolean).map(toAgent);
    } catch { /* down, booting, hung or refused: fold the logs */ }
  }
  return listRunnerAgentsSync({ env });
}

/** The pre-index listRunnerAgentsSync: every log folded from byte 0. The parity reference for the index (tests, bench). */
export function foldAllRunnerAgentsSync({ env = process.env } = {}) {
  const home = runnerHome(env);
  const ids = runnerLogIds(path.join(home, "agents"));
  if (!ids) return [];
  const liveness = runnerLiveness(home);
  return ids.map((id) => readRunnerAgentSync(id, { env, home, liveness })).filter(Boolean);
}

/** listRunnerAgentsSync without blocking the event loop: same index, and the scan yields to the loop between slices. */
export async function listRunnerAgents({ env = process.env } = {}) {
  const home = runnerHome(env);
  let names;
  try {
    names = await fs.promises.readdir(path.join(home, "agents"));
  } catch {
    return [];
  }
  const liveness = runnerLiveness(home);
  const ids = names.filter((f) => f.endsWith(".jsonl")).map((f) => f.slice(0, -6)).filter((id) => isRunnerId(id) && /^[A-Za-z0-9_-]{1,64}$/.test(id));
  const folded = await indexedFold(home, ids, ROSTER_FOLD);
  const out = [];
  let t0 = performance.now();
  for (const { id, state } of folded) { // toAgent() of every log is its own block on a big roster: yield every 8ms of it
    const a = finishFold(id, state, home, env, liveness);
    if (a) out.push(a);
    if (performance.now() - t0 >= 8) { await yieldLoop(); t0 = performance.now(); }
  }
  return out;
}

/**
 * idea-2837: an event after which no owner-owned turn can still be running: turn_done, a runner/process cut (exit / lost), or the
 * agent going idle / parked. cancel / error are NOT boundaries by themselves: a live turn keeps logging after them (ACP budget kill,
 * bg-wake / mode-check errors, usage, stderr, steer input). Every adapter path that ends a turn logs one of the above: claude emits
 * turn_done + idle after a failed result; ACP logs status idle once its queue drains after a cancel / failed prompt (acp.mjs:790, :913);
 * runner-side failures (_failJob, resume failure) log idle / lost / parked / exit.
 */
export const endsTurn = (e) => {
  if (e.type === "turn_done" || e.type === "exit") return true;
  if (e.type === "status") return e.status === "idle" || e.status === "lost" || (e.status === "parked" && e.queued !== true);
  return false;
};

// A boundary that resets all ownership state for windowed reads: excludes status: "lost" (carries lostOwner)
// and status: "parked" (older runners omit queued: true when a queued prompt is still owed, matching reduceTurn).
const isCleanTurnBoundary = (e) => endsTurn(e) && !(e.type === "status" && (e.status === "lost" || e.status === "parked"));

// Solid327 L1: turn_done does not clear isQueued in toTimeline, so a turn_done while status: "queued" is still open
// before it in the window is not a clean reset. Also reports whether isQueued was unambiguously cleared before
// the boundary so _timelinePage can regrow if a pre-window status: "queued" could affect a later untagged park.
function findCleanTurnBoundary(events) {
  let isQueued = false;
  let knownNotQueued = false;
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    if (e.type === "status") {
      if (e.status === "queued") { isQueued = true; knownNotQueued = false; }
      else if (e.status !== "parked") { isQueued = false; knownNotQueued = true; }
    } else if (e.type === "exit") {
      isQueued = false;
      knownNotQueued = true;
    }
    if (isCleanTurnBoundary(e)) {
      if (e.type !== "turn_done" || !isQueued) return { boundary: e, index: i, knownNotQueued };
    }
  }
  return null;
}

// Status and exit clear pending completion in toTimeline. Other intervening events may also clear it, so a
// turn_done followed by an ordinary idle here is only a reason to look farther back, never evidence by itself.
function hasPossibleCompletion(events, firstSeq) {
  let pendingDone = false;
  for (const e of events) {
    if (e.seq < firstSeq) continue;
    if (e.type === "turn_done") pendingDone = true;
    if (e.type === "status" || e.type === "exit") {
      if (pendingDone && e.type === "status" && e.status === "idle" && e.resume !== true) return true;
      pendingDone = false;
    }
  }
  return false;
}

const WAKE_TOOL_ID_RE = /^[\w-]{1,128}$/;

/**
 * idea-3155: allowlist resolver for `wake` events. Folds ONLY when every notice in the wake is well-formed
 * and carries a tool-use id that resolves, inside the loaded window, to exactly one non-owner turn.
 * Anything malformed, missing, unresolved, ambiguous, mixed, invalidated, or outside the window returns undefined (stays visible).
 */
export function resolveWakeTurnOwner(event, toolTurns, invalidatedBefore = 0) {
  if (!event || typeof event !== "object" || event.malformed === true) return undefined;
  const hasNotices = event.notices !== undefined;
  const hasIds = event.toolUseIds !== undefined;
  const hasSingle = event.toolUseId !== undefined;
  if ((hasNotices ? 1 : 0) + (hasIds ? 1 : 0) + (hasSingle ? 1 : 0) !== 1) return undefined;

  let ids;
  if (hasNotices) {
    if (!Array.isArray(event.notices) || event.notices.length === 0) return undefined;
    if (event.noticeCount !== undefined && event.noticeCount !== event.notices.length) return undefined;
    ids = [];
    for (const n of event.notices) {
      if (!n || typeof n !== "object" || n.malformed === true) return undefined;
      if (typeof n.toolUseId !== "string" || !WAKE_TOOL_ID_RE.test(n.toolUseId)) return undefined;
      ids.push(n.toolUseId);
    }
  } else if (hasIds) {
    if (!Array.isArray(event.toolUseIds) || event.toolUseIds.length === 0) return undefined;
    if (event.noticeCount !== undefined && event.noticeCount !== event.toolUseIds.length) return undefined;
    ids = [];
    for (const id of event.toolUseIds) {
      if (typeof id !== "string" || !WAKE_TOOL_ID_RE.test(id)) return undefined;
      ids.push(id);
    }
  } else {
    if (event.noticeCount !== undefined && event.noticeCount !== 1) return undefined;
    if (typeof event.toolUseId !== "string" || !WAKE_TOOL_ID_RE.test(event.toolUseId)) return undefined;
    ids = [event.toolUseId];
  }

  let resolvedOwner;
  let resolvedTurn;
  for (const id of ids) {
    const matches = toolTurns.get(id);
    if (!matches || matches.length !== 1) return undefined;
    const hit = matches[0];
    if (!hit || hit.index < invalidatedBefore || hit.untrusted === true || hit.mixed === true || !hit.owner || hit.owner === "owner") {
      return undefined;
    }
    if (resolvedTurn === undefined) {
      resolvedTurn = hit;
      resolvedOwner = hit.owner;
    } else if (resolvedTurn !== hit || resolvedOwner !== hit.owner) {
      return undefined;
    }
  }
  return resolvedOwner;
}

/** Runner JSONL events -> timeline entries ({ item, timestamp, seqStart, seqEnd }) as the timeline UI expects. */
export function toTimeline(events, opts = {}) {
  const entries = [];
  const toolIdx = new Map();
  // idea-3196: FIFO queues for same-turn duplicate open call ids (lazy: only populated on a collision).
  // Neither Claude nor ACP puts any disambiguator on result/update events; pairing same-turn open calls
  // in order avoids leaving the older call stuck running and overwriting the newer one when both resolve.
  const toolQueues = new Map();
  let curTurnStartIdx = 0;
  // idea-3155: tool_use id -> array of turn records seen inside this loaded window.
  // Storing every call (including owner/unowned/untrusted/invalidated) ensures reused ids stay ambiguous and visible.
  const toolTurns = new Map();
  let nextTurnIdx = 0;
  let invalidatedBefore = 0;
  const wakeTrustedFromSeq = opts?.windowStart > 0
    ? (findCleanTurnBoundary(events)?.boundary.seq ?? Infinity)
    : -Infinity;
  const newTurn = (owner = undefined, untrusted = false) => ({ index: nextTurnIdx++, owner, mixed: false, untrusted });
  let currentTurn = newTurn(undefined, wakeTrustedFromSeq > -Infinity);
  // idea-4392 E2b: mirror reduceTurn on the exact same event stream to bind a completed turn's
  // last assistant_message to its closing idle seq. Windowed reads fail closed until a clean reducer reset.
  const turnState = { status: "initializing", errored: false };
  let completionTrusted = !(opts?.windowStart > 0);
  let turnLastAssistantIdx = -1;
  let pendingCompletionIdx = -1;
  let turnOwner;
  let isQueued = false;
  let errSinceInput = false;
  let lostOwner; // owner of a turn cut by status: "lost", inherited by a following resume: true Continue input
  const queued = []; // inputs logged behind an open turn ({ seq, who }): they own their turn only when inputs-consumed delivers them
  const whoOf = (e) => {
    const s = inputSender(e);
    return s === "resume" ? (lostOwner ?? "resume") : s;
  };
  for (let i = 0; i < events.length; i++) {
    const e = events[i];
    const wasInTurn = turnState.status === "running" || !!turnState.awaiting;
    const lifecycle = reduceTurn(turnState, e);
    const nowInTurn = turnState.status === "running" || !!turnState.awaiting;
    // idea-2837: once the owner has spoken in a turn the whole turn is theirs. A later agent relay / steer must not take it over,
    // or the reply to the owner folds into the backstage group. Fail open: only a turn with no owner input stays agent-owned.
    // An input tagged ownTurn waits for a turn of its own: it is owned at delivery (inputs-consumed), not at log time.
    const wasIdle = turnOwner === undefined && !isQueued;
    let rowOwner;
    if (e.type === "wake") {
      if (turnOwner === undefined) {
        if (!currentTurn.mixed) {
          const resolved = resolveWakeTurnOwner(e, toolTurns, invalidatedBefore);
          if (resolved) {
            turnOwner = resolved;
            currentTurn.owner = resolved;
          } else {
            // An unresolvable / malformed / owner-origin wake taints the turn so a later valid wake cannot fold it.
            currentTurn.mixed = true;
          }
        }
      } else if (turnOwner !== "owner") {
        // A malformed, unresolved, or conflicting wake mid-turn makes ownership ambiguous: fail open.
        if (resolveWakeTurnOwner(e, toolTurns, invalidatedBefore) !== turnOwner) {
          turnOwner = undefined;
          currentTurn.mixed = true;
        }
      }
    } else if (e.type === "input") {
      const who = whoOf(e);
      lostOwner = undefined;
      if (e.ownTurn === true && turnOwner !== undefined) { queued.push({ seq: e.seq, who }); rowOwner = who; }
      else {
        if (turnOwner !== undefined && ((turnOwner === "owner") !== (who === "owner"))) currentTurn.mixed = true;
        if (turnOwner !== "owner") {
          turnOwner = who;
          currentTurn.owner = who;
        }
      }
    } else if (e.type === "inputs-consumed") {
      const done = queued.filter((q) => !Number.isSafeInteger(e.upTo) || q.seq <= e.upTo);
      for (const q of done) {
        queued.splice(queued.indexOf(q), 1);
        if (e.how !== "dropped") {
          if (turnOwner !== undefined && ((turnOwner === "owner") !== (q.who === "owner"))) currentTurn.mixed = true;
          if (turnOwner !== "owner") {
            turnOwner = q.who;
            currentTurn.owner = q.who;
            lostOwner = undefined;
          }
        }
      }
    } else if (e.type === "exit") queued.length = 0; // a process exit drops what was queued; status: lost still re-delivers or drops via inputs-consumed
    const own = rowOwner ?? turnOwner;
    const base = {
      timestamp: iso(e.ts), seqStart: e.seq, seqEnd: e.seq,
      ...(own ? { turnOwner: own } : {}),
      // A queued row labels its future turn; it is not proof that the currently open turn belongs to that sender.
      ...(rowOwner ? { turnOwnerQueued: true } : {}),
    };
    const last = entries[entries.length - 1];
    // idea-2842: a park while a queued prompt is still owed (tagged queued: true, or untagged while queued with no error
    // since input, matching reduceTurn) does not clear owed ownership, though it still invalidates prior tool_use ids for wakes.
    const isParkedOwed = e.type === "status" && e.status === "parked" && (e.queued === true || (isQueued && !errSinceInput));
    const turnEnds = endsTurn(e) && !isParkedOwed;
    if (e.type === "input") {
      if (wasIdle) errSinceInput = false;
    } else if (e.type === "error") {
      errSinceInput = true;
    } else if (e.type === "status") {
      if (e.status === "queued") isQueued = true;
      else if (e.status !== "parked" || !isParkedOwed) isQueued = false;
    } else if (e.type === "exit") {
      isQueued = false;
    }
    if (isParkedOwed) {
      invalidatedBefore = nextTurnIdx;
      // Solid327 L2: an owed park ends the process, so any open tool calls from the dead process must not pair with a later same-id call.
      curTurnStartIdx = entries.length;
      if (toolQueues.size > 0) toolQueues.clear();
    }
    if (turnEnds) {
      lostOwner = e.type === "status" && e.status === "lost" ? turnOwner : undefined;
      if (e.type === "exit" || (e.type === "status" && (e.status === "parked" || e.status === "lost"))) {
        invalidatedBefore = nextTurnIdx;
      }
      turnOwner = undefined; // every turn-ending boundary hands the next turn back (this row keeps its owner: base is already built)
      currentTurn = newTurn(undefined, e.seq < wakeTrustedFromSeq);
    }
    switch (e.type) {
      case "input": {
        pendingCompletionIdx = -1;
        if (!wasInTurn || e.ownTurn !== true) turnLastAssistantIdx = -1;
        const itemText = typeof e.displayText === "string"
          ? e.displayText
          : typeof e.ownerInput?.text === "string"
            ? e.ownerInput.text
            : stripRulesRefreshNote(e.text);
        entries.push({ ...base, item: {
          type: "user_message", text: itemText, ...(e.images ? { images: e.images } : {}),
          ...(e.owner !== undefined ? { owner: e.owner } : {}),
          ...(e.senderId !== undefined ? { senderId: e.senderId } : {}),
          ...(e.serverPing === true ? { serverPing: true } : {}),
          ...(e.origin !== undefined ? { origin: e.origin } : {}),
          ...(e.resume === true ? { resume: true } : {}),
          ...(typeof e.clientMsgId === "string" && e.clientMsgId ? { clientMsgId: e.clientMsgId } : {}),
        } });
        break;
      }
      case "inputs-consumed":
        if (e.how !== "dropped") {
          pendingCompletionIdx = -1;
          turnLastAssistantIdx = -1;
        }
        break;
      case "output": {
        // The log is walked in order and input / tool / error / turn_done are the separators, so no seq arithmetic:
        // stderr / raw / meta lines mid-reply must not split it. Text after a thought rejoins the message before it.
        pendingCompletionIdx = -1;
        const next = { ...base, item: { type: "assistant_message", text: e.text, ...(typeof e.messageId === "string" && e.messageId ? { messageId: e.messageId } : {}) } };
        const joinedIdx = joinTarget(entries, next);
        let assistantIdx;
        if (joinedIdx >= 0) {
          entries[joinedIdx] = joinInto(entries[joinedIdx], next, { trailing: entries.slice(joinedIdx + 1) });
          assistantIdx = joinedIdx;
        } else {
          assistantIdx = entries.length;
          entries.push(next);
        }
        turnLastAssistantIdx = completionTrusted && nowInTurn ? assistantIdx : -1;
        break;
      }
      case "thought":
        pendingCompletionIdx = -1;
        if (canExtendThought(entries)) {
          last.item.text += e.text;
          last.seqEnd = e.seq;
        } else entries.push({ ...base, item: { type: "reasoning", text: e.text } });
        break;
      case "tool":
        pendingCompletionIdx = -1;
        if (e.phase === "call") {
          if (typeof e.id === "string" && e.id) {
            let list = toolTurns.get(e.id);
            if (!list) { list = []; toolTurns.set(e.id, list); }
            if (list[list.length - 1] !== currentTurn) list.push(currentTurn);
          }
          const newIdx = entries.length;
          const prevIdx = toolIdx.get(e.id);
          const q = toolQueues.get(e.id);
          if (q && q.length > 0 && q[0] >= curTurnStartIdx) {
            q.push(newIdx);
          } else if (prevIdx !== undefined && prevIdx >= curTurnStartIdx && entries[prevIdx]?.item?.status === "running") {
            toolQueues.set(e.id, [prevIdx, newIdx]);
          }
          toolIdx.set(e.id, newIdx);
          entries.push({ ...base, item: { type: "tool_call", callId: e.id, name: e.name ?? "tool", status: "running", detail: { input: e.input, kind: e.kind } } });
        } else {
          const q = toolQueues.get(e.id);
          const idx = q && q.length > 0 ? q[0] : toolIdx.get(e.id);
          const t = entries[idx];
          if (t) {
            t.seqEnd = e.seq;
            // Solid327 L3: ignore repeated terminal updates once a row has already finished so they cannot overwrite its status/error or re-advance the queue.
            const alreadyDone = t.item.status === "completed" || t.item.status === "failed";
            if (!alreadyDone) {
              const failed = e.isError || e.status === "failed";
              const completed = !failed && (e.status === "completed" || e.phase === "result");
              t.item.status = failed ? "failed" : completed ? "completed" : t.item.status;
              if (failed) t.item.error = "tool failed";
              if (q && q.length > 0 && (failed || completed || e.status === "cancelled" || e.status === "canceled" || e.status === "error")) {
                q.shift();
                if (q.length === 0) {
                  toolQueues.delete(e.id);
                  toolIdx.set(e.id, idx);
                }
              }
            }
          }
        }
        break;
      case "turn_done":
        if (completionTrusted && wasInTurn && !turnState.errored && !turnState.cancelled && turnLastAssistantIdx >= 0) {
          pendingCompletionIdx = turnLastAssistantIdx;
        } else {
          pendingCompletionIdx = -1;
        }
        turnLastAssistantIdx = -1;
        break;
      case "status":
        if (e.status === "idle") {
          if (
            e.resume !== true
            && completionTrusted
            && lifecycle?.kind === "turn_ended"
            && lifecycle.outcome?.kind === "completed"
            && pendingCompletionIdx >= 0
            && Number.isSafeInteger(e.seq)
            && e.seq >= 0
          ) {
            const target = entries[pendingCompletionIdx];
            if (target?.item?.type === "assistant_message") target.completedIdleSeq = e.seq;
          }
          pendingCompletionIdx = -1;
          turnLastAssistantIdx = -1;
          completionTrusted = true;
        } else {
          pendingCompletionIdx = -1;
          turnLastAssistantIdx = -1;
        }
        break;
      case "cancel":
        pendingCompletionIdx = -1;
        turnLastAssistantIdx = -1;
        break;
      case "wake":
        pendingCompletionIdx = -1;
        break;
      case "error":
        pendingCompletionIdx = -1;
        turnLastAssistantIdx = -1;
        entries.push({ ...base, item: { type: "error", message: e.message } });
        break;
      case "exit":
        pendingCompletionIdx = -1;
        turnLastAssistantIdx = -1;
        completionTrusted = true;
        // idea-442: a non-zero exit's reason (acp.mjs puts the last prompt error on it) must be visible to vs status / digests.
        if (e.error) entries.push({ ...base, item: { type: "error", message: e.error } });
        break;
      case "archive":
      case "unarchive":
        pendingCompletionIdx = -1;
        turnLastAssistantIdx = -1;
        break;
      default:
        break;
    }
    // Only turn_done proves completion. idle / parked / lost / exit clear ownership without completing the turn;
    // expose that distinct boundary to reply coalescing and backstage folding. When exit emits an error row, mark
    // that row rather than the entry before it.
    if (turnEnds) {
      if (entries.length) {
        const entry = entries[entries.length - 1];
        if (e.type === "turn_done") entry.turnEnd = true;
        else entry.ownerBoundary = true;
      }
      curTurnStartIdx = entries.length;
      if (toolQueues.size > 0) toolQueues.clear();
    }
  }
  return entries;
}

const CANONICAL_TURN_ID_RE = /^(?:0|[1-9]\d{0,19})$/;

/**
 * idea-4392 E2b: resolve the latest completed turn's last assistant_message when its projected
 * `completedIdleSeq` matches the reducer's `turn_ended` turnId, with no newer user prompt or active turn.
 */
export function findCompletedTurnAssistant(timeline, turnId) {
  const raw = typeof turnId === "number" ? (Number.isSafeInteger(turnId) && turnId >= 0 ? String(turnId) : "") : typeof turnId === "string" ? turnId : "";
  if (!CANONICAL_TURN_ID_RE.test(raw)) return null;
  const targetSeq = Number(raw);
  if (!Number.isSafeInteger(targetSeq) || targetSeq < 0 || String(targetSeq) !== raw) return null;
  const entries = Array.isArray(timeline) ? timeline : timeline?.entries;
  if (!Array.isArray(entries) || entries.length === 0) return null;
  if (entries[entries.length - 1]?.turnEnd !== true) return null;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (i < entries.length - 1 && (entry?.turnEnd || entry?.ownerBoundary)) break;
    const type = entry?.item?.type;
    if (type === "user_message" || type === "error") return null;
    if (type === "assistant_message") {
      return entry.completedIdleSeq === targetSeq ? entry : null;
    }
  }
  return null;
}

let profilesCache = { key: "", profiles: undefined };
export const _profilesCacheStatsForTest = { loads: 0, hits: 0 };
/** Cached read-only profiles lookup keyed by path + stat stamp (ino/size/mtimeNs/ctimeNs). */
async function loadProfilesCached() {
  let targetPath;
  try {
    targetPath = getProfilesPath();
  } catch {
    return undefined;
  }
  let stamp = "missing";
  try {
    const st = await fs.promises.stat(targetPath, { bigint: true });
    stamp = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch (e) {
    if (e?.code !== "ENOENT" && e?.code !== "ENOTDIR") return undefined;
  }
  const key = `${targetPath}\0${stamp}`;
  if (profilesCache.key === key) {
    _profilesCacheStatsForTest.hits++;
    return profilesCache.profiles;
  }
  _profilesCacheStatsForTest.loads++;
  const profiles = loadProfiles(targetPath, { autoSeed: false, readOnly: true }).profiles;
  profilesCache = { key, profiles };
  return profiles;
}

/** Test seam: drop the cached profiles lookup in runner-backend. */
export function _resetProfilesCacheForTest() {
  profilesCache = { key: "", profiles: undefined };
  _profilesCacheStatsForTest.loads = 0;
  _profilesCacheStatsForTest.hits = 0;
}

let promptModule;
/** Preload VS role prefix + project rule files using the same helpers as the create hook (backup path). */
async function buildBackupPrefix(role, cwd, opts) {
  if (!["lead", "brainstorm", "worker"].includes(role)) return { prefix: "", preloadedAgentsRule: undefined };
  try {
    promptModule ??= await import("../hooks/agent-duties.ts");
    let nextOpts = opts;
    const provider = String(opts?.provider ?? "");
    const root = cwd && typeof promptModule.findProjectRoot === "function" ? promptModule.findProjectRoot(cwd) : cwd;
    const canRemote = typeof promptModule.readProjectRuleWithRemoteAsync === "function";
    const needLeadRule = Boolean(role === "lead" && root && !opts?.preloadedLeadRule && canRemote);
    const needAgentsRule = Boolean(
      root && canRemote && (
        typeof promptModule.needsAgentsRuleLookup === "function"
          ? promptModule.needsAgentsRuleLookup(root, provider)
          : true
      ),
    );
    const deadlineAt = Date.now() + (promptModule.REMOTE_RULE_SPAWN_BUDGET_MS ?? 2_000);
    const [preloadedLeadRule, preloadedAgentsRule] = await Promise.all([
      needLeadRule ? promptModule.readProjectRuleWithRemoteAsync(root, "docs/LEAD_RULES.md", { deadlineAt }) : Promise.resolve(undefined),
      needAgentsRule ? promptModule.readProjectRuleWithRemoteAsync(root, "AGENTS.md", { deadlineAt }) : Promise.resolve(undefined),
    ]);
    if (preloadedLeadRule) nextOpts = { ...(opts ?? {}), preloadedLeadRule };
    const prefix = promptModule.injectedPrefix(role, cwd, false, false, false, false, "", nextOpts) || "";
    return { prefix, preloadedAgentsRule };
  } catch {
    return { prefix: "", preloadedAgentsRule: undefined }; // prompt layering is best effort: an agent without it is still usable
  }
}

/** The Paseo plugin's own pure prompt builder (EVERYONE_LAYER + role pack), so both backends layer identically. */
async function injectedPrefix(role, cwd, opts) {
  const { prefix, preloadedAgentsRule } = await buildBackupPrefix(role, cwd, opts);
  if (cwd && typeof promptModule?.applyProjectRulesBlock === "function") {
    return promptModule.applyProjectRulesBlock(prefix, cwd, String(opts?.provider ?? ""), preloadedAgentsRule);
  }
  return prefix;
}

/**
 * idea-1077: agy's quota notice ended this turn: mark it failed with the notice, exactly like an error event would (so the turn
 * ends `failed`, never `completed`: no NO-VERDICT digest), and remember it (t.quotaFault) for the task-boundary hand-off.
 * Outside a turn it changes nothing. Pure.
 */
export function markQuotaTurn(t, msg) {
  const inTurn = t.status === "running" || t.status === "initializing" || !!t.awaiting;
  if (!inTurn || !msg) return false;
  t.errored = true;
  t.error = msg;
  t.errSinceInput = true;
  t.quotaFault = msg;
  return true;
}

/**
 * Advance one agent's turn state by one runner log event (pure, no I/O); returns the lifecycle event it caused, if any.
 * A prompt (`input`) marks a turn live even before the adapter's first `running` (an ACP adapter failing in initialize /
 * session-new errors in that window while its log status is still unknown), and an error/exit there is a failed turn.
 */
export function reduceTurn(t, e) {
  const inTurn = t.status === "running" || !!t.awaiting;
  // A fresh prompt opens a new awaited turn. `errored` stays (the shown status keeps "error" until that turn runs); only
  // `errSinceInput` (idea-868: did THIS prompt's wait see an error) starts over.
  if (e.type === "input" && e.ownTurn) {
    (t.queuedOrigins ??= []).push({ seq: e.seq, ...eventOrigin(e) });
    return null;
  }
  if (e.type === "inputs-consumed") {
    const pending = t.queuedOrigins ?? [];
    const taken = pending.filter(p => e.upTo == null || p.seq <= e.upTo);
    t.queuedOrigins = pending.filter(p => !taken.includes(p));
    if (e.how === "dropped") return null;
    e = { ...e, ...eventOrigin(e, ...taken), type: "input" };
  }
  if (e.type === "input") {
    if (!inTurn) {
      t.errSinceInput = false;
      t.errorStatus = t.errorSubtype = t.errorDetail = t.errorDetailBilling = undefined;
      t.quotaFault = t.quotaExhausted = t.rateLimited = undefined;
      t.cancelled = false; t.cancelNote = undefined; delete t.cancelOrigin;
    }
    const inputOrigin = eventOrigin(inTurn ? t.inputOrigin : null, e);
    if (inputOrigin.wakeOrigins) t.inputOrigin = inputOrigin;
    else delete t.inputOrigin;
    t.awaiting = true;
    return null;
  }
  if (e.type === "error") {
    if (inTurn) {
      t.errored = true;
      t.error = e.message;
      const rawStatus = e.status ?? e.statusCode;
      t.errorStatus = rawStatus !== undefined && rawStatus !== null && rawStatus !== "" && Number.isFinite(Number(rawStatus)) ? Number(rawStatus) : undefined;
      t.errorSubtype = typeof e.subtype === "string" && e.subtype ? e.subtype : undefined;
      t.errorDetail = typeof e.detail === "string" && e.detail ? e.detail : undefined;
      t.errorDetailBilling = e.detailBilling === true ? true : undefined;
      t.errSinceInput = true;
    }
    return null;
  }
  if (e.type === "cancel") {
    if (inTurn) {
      t.cancelled = true;
      t.cancelOrigin = eventOrigin(t.cancelOrigin, e);
    }
    return null;
  }
  // idea-3380: an adapter turn that ends `cancelled` on its own (Grok after a refused tool, once idea-3372's re-prompts run out)
  // did not complete: no digest may read its trailing text as a reviewer's missing verdict. The runner's note names the cause.
  if (e.type === "turn_done") {
    if (inTurn && e.stopReason === "cancelled") { t.cancelled = true; if (e.note) t.cancelNote = String(e.note); }
    return null;
  }
  if (e.type === "status" && e.status && e.resume === true) {
    // A prompt-less resume (Runner._settleResume / unwedge): the process came back (or gave up), no turn ran. Never a
    // turn_started/turn_ended. A turn the restart cut is abandoned here, not reported completed (no digest, no takeover).
    t.status = STATUS[e.status] ?? e.status;
    t.queued = undefined;
    if (e.status !== "starting") { delete t.inputOrigin; t.awaiting = false; t.errored = false; t.error = undefined; t.errorStatus = t.errorSubtype = t.errorDetail = t.errorDetailBilling = undefined; t.failedTurn = undefined; t.cancelled = false; t.cancelNote = undefined; delete t.cancelOrigin; t.quotaFault = t.quotaExhausted = t.rateLimited = undefined; }
    return e.status === "lost" && e.abandoned === true ? { kind: "abandoned" } : null;
  }
  if (e.type === "status" && e.status === "parked" && (e.queued === true || (t.queued && !t.errSinceInput))) {
    // idea-868: the runner parked an idle process whose next prompt still waits in its family queue (to free a live slot).
    // Nothing ran and nothing ended: that prompt's turn is still owed, so the turn state (queued, awaiting) stays as it is.
    // The runner tags such a park `queued: true`; an untagged one (older runner) is read the same way while the log says
    // queued and no error came in. _failJob's park (error, then parked) is a real end: the queued prompt failed to start.
    return null;
  }
  if (e.type === "status" && e.status) {
    const wasRunning = t.status === "running";
    t.status = STATUS[e.status] ?? e.status;
    t.queued = e.status === "queued" ? { ahead: Number.isInteger(e.ahead) ? e.ahead : 0 } : undefined; // waiting for a turn slot
    if (t.status === "running") {
      // A missed inputs-consumed row (or an older runner) leaves only the
      // queued input and the running transition. Never charge the previous turn.
      const queued = !inTurn ? t.queuedOrigins?.shift() : null;
      t.inputOrigin = eventOrigin(t.inputOrigin, t.cancelOrigin, queued, e);
      t.errored = false; // next turn began
      t.error = undefined;
      t.errorStatus = t.errorSubtype = t.errorDetail = t.errorDetailBilling = undefined;
      t.failedTurn = undefined;
      t.cancelled = false; t.cancelNote = undefined; delete t.cancelOrigin;
      t.quotaFault = t.quotaExhausted = t.rateLimited = undefined;
      return wasRunning ? null : { kind: "turn_started", ...t.inputOrigin };
    }
    if (inTurn && t.status === "idle") {
      t.awaiting = false;
      const errMeta = {
        ...(t.errorStatus !== undefined ? { status: t.errorStatus } : {}),
        ...(t.errorSubtype ? { subtype: t.errorSubtype } : {}),
        ...(t.errorDetail ? { detail: t.errorDetail } : {}),
        ...(t.errorDetailBilling ? { detailBilling: true } : {}),
      };
      const outcome = t.errored ? { kind: "failed", error: { message: String(t.error ?? "turn failed"), ...errMeta } } : t.cancelled ? { kind: "cancelled", ...(t.cancelNote ? { reason: t.cancelNote } : {}) } : { kind: "completed" };
      t.cancelNote = undefined;
      if (outcome.kind === "failed") t.failedTurn = String(e.seq); // idea-3140 Q1: which failed turn the shown "error" is (errorTurnId)
      const origin = eventOrigin(t.inputOrigin, t.cancelOrigin, e);
      delete t.inputOrigin;
      delete t.cancelOrigin;
      return { kind: "turn_ended", turnId: String(e.seq), outcome, ...origin };
    }
    return null;
  }
  if (e.type === "exit") {
    t.status = "closed";
    t.awaiting = false;
    if (inTurn && (e.error || e.signal || (e.code ?? 0) !== 0)) t.errored = true; // died mid-turn
    if (!inTurn) return null;
    const exitReason = e.signal && e.code == null ? `signal ${e.signal}` : `code ${e.code ?? "?"}`;
    const stopNote = typeof e.stoppedBy === "string" && e.stoppedBy ? `, stopped by ${e.stoppedBy}` : "";
    const stderrNote = typeof e.stderr === "string" && e.stderr.trim() ? `: stderr: ${formatStderrTail([e.stderr])}` : "";
    const rawExitStatus = e.status ?? e.statusCode;
    const exitStatus = rawExitStatus !== undefined && rawExitStatus !== null && rawExitStatus !== "" && Number.isFinite(Number(rawExitStatus)) ? Number(rawExitStatus) : undefined;
    const error = { message: String(e.error ?? `agent exited (${exitReason}${stopNote})${stderrNote}`), ...(e.regionBlocked === true ? { regionBlocked: true } : {}), ...(exitStatus !== undefined ? { status: exitStatus } : {}) };
    t.failedTurn = String(e.seq);
    const origin = eventOrigin(t.inputOrigin, t.cancelOrigin, e);
    delete t.inputOrigin;
    delete t.cancelOrigin;
    return { kind: "turn_ended", turnId: String(e.seq), outcome: { kind: "failed", error }, ...origin };
  }
  return null;
}

/** How long an agent that died on an upstream model-API failure keeps its provider capped (idea-442). */
export const UPSTREAM_CAP_TTL_MS = 10 * 60 * 1000;
/** idea-826: an out-of-credit provider stays out until the owner tops up (`vs cap off <provider>` lifts it early). Only a
 *  CONFIRMED balance fault (a second agent within BALANCE_CONFIRM_WINDOW_MS) gets this; a lone one gets BALANCE_FIRST_TTL_MS. */
export const BALANCE_CAP_TTL_MS = 60 * 60 * 1000;
/** A single balance fault (unconfirmed: could be a transient blip or a false match) caps like an upstream failure. */
export const BALANCE_FIRST_TTL_MS = 10 * 60 * 1000;
/** A balance fault from a DIFFERENT agent within this window of an earlier one confirms it (escalates to BALANCE_CAP_TTL_MS).
 *  Longer than BALANCE_FIRST_TTL_MS so the first spawn after the short cap lapses can confirm it. */
export const BALANCE_CONFIRM_WINDOW_MS = 90 * 60 * 1000;
/** An `error` event longer than this is turn/assistant prose, not a provider error line (those are one short sentence or a
 *  small JSON body); it never counts as a provider fault. */
export const PROVIDER_ERROR_MAX_CHARS = 400;
/** idea-826: a provider CLI missing from the host (true resolve/ENOENT miss, not a gone cwd: runner/spawn.mjs spawnErrorMessage). */
export const BINARY_CAP_TTL_MS = 10 * 60 * 1000;
// Defined in runner/provider-limit.mjs (shared with server/spawn-streak.mjs); re-exported here for existing callers.
export { BALANCE_ERROR_RE };
// runner/spawn.mjs: "<cmd> binary not found at <path>" (spawn ENOENT, cwd present) / resolveExecutable's 'executable "<cmd>" not found'.
export const BINARY_MISSING_RE = /\bbinary not found at\b|\bexecutable "[^"]+" not found\b/i;
// idea-1077: antigravity-cli's own pool notice when a third-party (Claude/GPT) pool runs dry. agy sends it as ordinary assistant
// text and ends the turn end_turn (no error, no exit), e.g. "⚠ Third-party quota reached. Please switch to Gemini models or
// upgrade your subscription to increase your limits. Resets in 3h45m18s." Whole-event match only (one short line), so a reply
// that quotes it among other text never counts.
export const AGY_QUOTA_RE = /^\s*(?:\u26a0\ufe0f?\s*)?third-party quota reached\b[^\n]*$/i;
const QUOTA_RESETS_IN_RE = /\b(?:resets? in|reset after)\s+((?:\d+\s*[dhms]\s*)+)/i;

// idea-1101: Claude CLI 5-hour / weekly usage limit notices (e.g. "You've hit your limit · resets 5pm (America/New_York)",
// "Claude usage limit reached. Your limit will reset...", "You have reached your 5-hour limit").
const CLAUDE_QUOTA_CORE = /(?:you(?:'ve| have)\s+(?:hit|reached)\s+your\s+(?:(?:5-?hour|weekly|daily|session|usage|claude)\s+)?limit\b|(?:claude\s+)?(?:5-?hour|weekly|usage)\s+limit\s+reached\b)/i;
export const CLAUDE_QUOTA_RE = new RegExp(`^\\s*(?:\\u26a0\\ufe0f?\\s*)?(?:(?:api\\s+)?error:\\s*)?${CLAUDE_QUOTA_CORE.source}[^\\n]*$`, "i");

// idea-1101: Gemini / agy Gemini quota notices (e.g. "RESOURCE_EXHAUSTED", "Quota exceeded for quota metric ...",
// "You have exhausted your capacity on this model. Your quota will reset after 2h15m.", "TerminalQuotaError").
const GEMINI_QUOTA_CORE = /(?:\bRESOURCE_EXHAUSTED\b|\bTerminalQuotaError\b|resource has been exhausted|quota exceeded for quota metric|(?:you(?:'ve| have)\s+)?exhausted your capacity on this model|(?:gemini|model)\s+quota\s+(?:reached|exceeded))/i;
export const GEMINI_QUOTA_RE = new RegExp(`^\\s*(?:\\u26a0\\ufe0f?\\s*)?(?:(?:api\\s+)?error:\\s*)?${GEMINI_QUOTA_CORE.source}[^\\n]*$`, "i");

// PLACEHOLDER (idea-2233, B5): the real ChatGPT/Codex plan-limit text is not captured yet (needs the owner's login; follow-up
// task in lane model-agnostic-ops). Guess from public Codex reports: "You've hit your usage limit. Upgrade to Pro (...) or try
// again in 3 days 4 hours." Must name ChatGPT/Codex/Pro-upgrade so it never steals Claude's "hit your usage limit" wording;
// checked BEFORE Claude in quotaFault. No parsed reset -> PROVIDER_QUOTA_DEFAULT_TTL_MS (generic 30 min cap).
const CODEX_QUOTA_CORE = /(?:(?:chatgpt|codex)\b(?!-)[^\n]*\b(?:usage|rate)\s+limit\b|\b(?:usage|rate)\s+limit\b[^\n]*\b(?:upgrade to (?:plus|pro)|chatgpt\b(?!-)|codex\b(?!-|\s+\w+\s+tool\b)))/i;
export const CODEX_QUOTA_RE = new RegExp(`^\\s*(?:\\u26a0\\ufe0f?\\s*)?(?:(?:api\\s+)?error:\\s*)?${CODEX_QUOTA_CORE.source}[^\\n]*$`, "i");

// WORKAROUND (opencode-go G1 r2, until task capture-opencode-go-limit-message captures the real Go cap text): opencode 2.3.2's
// strings ("Free usage limit reached. Connect a provider or subscribe to OpenCode Go ...", "<x> usage limit reached",
// "subscription_sharing_usage_limit_exceeded", "OpenCode Go usage is unavailable: ..."). A 429 alone is transient.
const OPENCODE_GO_QUOTA_CORE = /(?:usage limit reached\b|subscription_sharing_usage_limit_exceeded|opencode go usage is unavailable)/i;
/** The families an opencode-go limit notice may cap (the pool only: never claude, opencode or deepseek). */
export const OPENCODE_GO_QUOTA_FAMILIES = quotaMatcherFamilies(OPENCODE_GO_POOL);
/** Workaround: opencode-go limit notice in `text`, or null: { msg, resetInMs }. Pure. */
export function opencodeGoQuotaOf(text) {
  const msg = String(text ?? "").trim();
  if (!msg || msg.length > PROVIDER_ERROR_MAX_CHARS || !OPENCODE_GO_QUOTA_CORE.test(msg)) return null;
  if (providerLimitKind(msg) === "transient-rate-limit") return null;
  return { msg, resetInMs: parseQuotaResetInMs(msg) };
}

// workaround {for:'capture-grok-sub-limit-message'} CLI strings, pending a live notice and reset.
const GROK_SUB_QUOTA_RE = /\b(?:you['’]ve hit (?:the weekly limit|the (?:credit|rate) limit for your plan|your spending cap)|you hit your free usage limit)\b/i;
export const GROK_SUB_QUOTA_FAMILIES = quotaMatcherFamilies(GROK_SUB_POOL);

/** Default cap TTL for a Claude/Gemini quota notice that carries no parseable reset duration. */
export const PROVIDER_QUOTA_DEFAULT_TTL_MS = 30 * 60 * 1000;

/** Parse a "resets in XdYhZmWs" / "reset after XhYm" duration, clamped to QUOTA_WINDOW_MS.weekly, or null. Pure. */
export function parseQuotaResetInMs(text) {
  const m = QUOTA_RESETS_IN_RE.exec(String(text ?? ""));
  if (!m) return null;
  const unit = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
  let ms = 0;
  for (const [, n, u] of m[1].matchAll(/(\d+)\s*([dhms])/gi)) ms += Number(n) * unit[u.toLowerCase()];
  return ms > 0 ? Math.min(ms, QUOTA_WINDOW_MS.weekly) : null;
}

/**
 * idea-1077: the agy quota notice in `text`, or null: { msg, resetInMs } where resetInMs is the parsed "Resets in XdYhZmWs"
 * clamped to the longest quota window (QUOTA_WINDOW_MS.weekly: the notice names no window, same rule as agyClaudePoolHoldMs for
 * unknown windows), or null when the text carries no parseable reset. Pure.
 */
export function agyQuotaOf(text) {
  const msg = String(text ?? "").trim();
  if (!msg || msg.length > PROVIDER_ERROR_MAX_CHARS || !AGY_QUOTA_RE.test(msg)) return null;
  return { msg, resetInMs: parseQuotaResetInMs(msg) };
}

/** idea-1101: Claude 5h/weekly usage limit notice in `text`, or null: { msg, resetInMs }. Pure. */
export function claudeQuotaOf(text, { wholeEvent = false } = {}) {
  const msg = String(text ?? "").trim();
  if (!msg || msg.length > PROVIDER_ERROR_MAX_CHARS) return null;
  if (wholeEvent ? !CLAUDE_QUOTA_RE.test(msg) : !CLAUDE_QUOTA_CORE.test(msg)) return null;
  return { msg, resetInMs: parseQuotaResetInMs(msg) };
}

/** idea-2233 PLACEHOLDER: ChatGPT/Codex plan-limit notice in `text`, or null: { msg, resetInMs }. Pure. */
export function codexQuotaOf(text, { wholeEvent = false } = {}) {
  const msg = String(text ?? "").trim();
  if (!msg || msg.length > PROVIDER_ERROR_MAX_CHARS) return null;
  if (providerLimitKind(msg) === "transient-rate-limit") return null;
  if (wholeEvent ? !CODEX_QUOTA_RE.test(msg) : !CODEX_QUOTA_CORE.test(msg)) return null;
  return { msg, resetInMs: parseQuotaResetInMs(msg) };
}

/** idea-1101: Gemini / agy-Gemini quota notice in `text`, or null: { msg, resetInMs }. Pure. */
export function geminiQuotaOf(text, { wholeEvent = false } = {}) {
  const msg = String(text ?? "").trim();
  if (!msg || msg.length > PROVIDER_ERROR_MAX_CHARS) return null;
  if (wholeEvent ? !GEMINI_QUOTA_RE.test(msg) : !GEMINI_QUOTA_CORE.test(msg)) return null;
  return { msg, resetInMs: parseQuotaResetInMs(msg) };
}

/**
 * The provider-side fault a runner event reports, or null (idea-442 + idea-826 + idea-1077 + idea-1101): `quota` (agy,
 * claude 5h/weekly, gemini), `balance` (error or exit), `binary-missing` (error or exit) or `upstream` (exit flagged by
 * the ACP adapter). Task-side failures (bad tool call, gone cwd) are never one.
 */
export function providerFaultOf(e, { cwd, exists = fs.existsSync, family } = {}) {
  // idea-1077: agy's own pool notice is the ONLY quota wall read from assistant `output` (agy sends it as plain text, then
  // end_turn). idea-1101 H1: Claude / Gemini walls are read only from provider error channels (the Claude adapter's failed-result
  // `error`, the ACP adapter's JSON-RPC `error`, an `exit` reason), never from streamed assistant text: the ACP adapter emits one
  // `output` per chunk and workers routinely write "usage limit" / "RESOURCE_EXHAUSTED" in reports.
  if (e?.type === "output") {
    const notice = quotaFault(e.text, { agyOnly: true });
    return notice && { ...notice, classification: "confirmed-quota-exhausted" };
  }
  if (e?.type !== "exit" && e?.type !== "error") return null;
  const msg = String((e.type === "exit" ? e.error : e.message) ?? "");
  if (e.type === "error") {
    // The Claude adapter's failed-turn error carries the turn's own result text: an error_* subtype (max turns, max budget,
    // during execution) is the task failing, whatever its text mentions (runner/adapters/claude.mjs). Long text is prose.
    if (/^error_/i.test(String(e.subtype ?? ""))) return null;
    if (msg.length > PROVIDER_ERROR_MAX_CHARS) return null;
  }
  if (e.modelUnavailable === true || MODEL_UNAVAILABLE_RE.test(msg)) return null;
  if (e.regionBlocked === true || REGION_BLOCKED_RE.test(msg)) return { kind: "region", msg };
  // A reset suffix could otherwise make the generic detector claim a Grok Build notice on xAI.
  if (family !== GROK_SUB_POOL && GROK_SUB_QUOTA_RE.test(msg)) return null;
  const quota = quotaFault(msg, { family });
  // Keep quota/balance as cap policies (different TTL and strike rules).
  if (quota) return { ...quota, classification: "confirmed-quota-exhausted" };
  if (BALANCE_ERROR_RE.test(msg) || PAYMENT_REQUIRED.test(msg)) {
    return { kind: "balance", classification: "confirmed-quota-exhausted", ttlMs: BALANCE_CAP_TTL_MS, msg };
  }
  const classification = providerLimitKind(msg);
  if (classification === "transient-rate-limit") {
    if (/while calling [\w-]+ tool\b/i.test(msg)) return null;
    return { kind: classification, classification, msg };
  }
  // Named plan notices belong only to their scoped detectors above.
  if (classification && !/\b(?:free|claude|go) usage limit reached\b/i.test(msg)) {
    const reset = parseQuotaResetInMs(msg);
    return { kind: "quota", classification, ttlMs: reset ?? PROVIDER_QUOTA_DEFAULT_TTL_MS, resetParsed: reset !== null, reasonPrefix: "provider quota", msg };
  }
  // A runner from before the spawnErrorMessage cwd check still names the binary when the agent's cwd is gone: not a binary fault.
  if (msg && BINARY_MISSING_RE.test(msg)) return cwd && !safeExists(exists, cwd) ? null : { kind: "binary-missing", ttlMs: BINARY_CAP_TTL_MS, msg };
  if (e.type === "exit" && e.upstream === true) return { kind: "upstream", ttlMs: UPSTREAM_CAP_TTL_MS, msg };
  return null;
}

/** A quota fault holds to the notice's own reset; with none parsed it holds for the provider's default window.
 *  `agyOnly` (assistant output): only agy's whole-event pool notice counts. */
function quotaFault(text, { agyOnly = false, family } = {}) {
  const agy = agyQuotaOf(text);
  if (agy) return { kind: "quota", ttlMs: agy.resetInMs ?? AGY_CLAUDE_MIN_CAP_TTL_MS, msg: agy.msg, resetParsed: agy.resetInMs !== null, families: AGY_QUOTA_FAMILIES, reasonPrefix: "third-party quota" };
  if (agyOnly) return null;
  if (family === GROK_SUB_POOL) {
    const msg = String(text ?? "").trim();
    if (msg.length > PROVIDER_ERROR_MAX_CHARS || !GROK_SUB_QUOTA_RE.test(msg)) return null;
    const reset = parseQuotaResetInMs(msg);
    return { kind: "quota", ttlMs: reset ?? PROVIDER_QUOTA_DEFAULT_TTL_MS, msg, resetParsed: reset !== null, families: GROK_SUB_QUOTA_FAMILIES, reasonPrefix: "grok-sub limit (workaround)" };
  }
  // opencode-go G1 r2: a Go-pool run's limit text is the Go pool's, whatever its wording ("usage limit reached" also matches the
  // Claude detector below); and no other known family's run is read as Go. Workaround, see OPENCODE_GO_QUOTA_CORE.
  if (family === OPENCODE_GO_POOL) {
    const go = opencodeGoQuotaOf(text);
    return go ? { kind: "quota", ttlMs: go.resetInMs ?? PROVIDER_QUOTA_DEFAULT_TTL_MS, msg: go.msg, resetParsed: go.resetInMs !== null, families: OPENCODE_GO_QUOTA_FAMILIES, reasonPrefix: "opencode-go limit (workaround)" } : null;
  }
  // L1: when the run's family is known and is not codex, the placeholder must not claim the notice (falls through to Claude/Gemini).
  const codex = family && !CODEX_QUOTA_FAMILIES.includes(family) ? null : codexQuotaOf(text); // placeholder regex; before Claude (shared "hit your usage limit" wording)
  if (codex) return { kind: "quota", ttlMs: codex.resetInMs ?? PROVIDER_QUOTA_DEFAULT_TTL_MS, msg: codex.msg, resetParsed: codex.resetInMs !== null, families: CODEX_QUOTA_FAMILIES, reasonPrefix: "provider quota" };
  // Scope by the run: a known non-claude family (opencode, deepseek, ...) never reads a notice as Claude's; same for Gemini below.
  const claude = family && !CLAUDE_QUOTA_FAMILIES.includes(family) ? null : claudeQuotaOf(text);
  if (claude) return { kind: "quota", ttlMs: claude.resetInMs ?? PROVIDER_QUOTA_DEFAULT_TTL_MS, msg: claude.msg, resetParsed: claude.resetInMs !== null, families: CLAUDE_QUOTA_FAMILIES, reasonPrefix: "provider quota" };
  const gemini = family && !GEMINI_QUOTA_FAMILIES.includes(family) ? null : geminiQuotaOf(text);
  if (gemini) return { kind: "quota", ttlMs: gemini.resetInMs ?? PROVIDER_QUOTA_DEFAULT_TTL_MS, msg: gemini.msg, resetParsed: gemini.resetInMs !== null, families: GEMINI_QUOTA_FAMILIES, reasonPrefix: "provider quota" };
  return null;
}

/** idea-1077: the families an agy quota notice may cap: agy-claude (a Claude id on agy) or antigravity-cli (agy Gemini). */
export const AGY_QUOTA_FAMILIES = quotaMatcherFamilies("third-party");
/** idea-1101: the families a Claude 5h/weekly limit notice may cap. */
export const CLAUDE_QUOTA_FAMILIES = quotaMatcherFamilies("claude-plan-limit");
/** idea-2233: the families a ChatGPT/Codex plan-limit notice may cap. */
export const CODEX_QUOTA_FAMILIES = quotaMatcherFamilies("chatgpt-plan-limit");
/** idea-1101: the families a Gemini quota notice may cap. */
export const GEMINI_QUOTA_FAMILIES = quotaMatcherFamilies("gemini-quota");

/** True when `fault` applies to the given normalized provider `family`. */
export function faultMatchesFamily(fault, family) {
  if (!fault || !family) return false;
  if (fault.kind === "quota" && Array.isArray(fault.families)) return fault.families.includes(family);
  return true;
}

function safeExists(exists, p) { try { return exists(p); } catch { return false; } }

const FAULT_REASON = { upstream: "upstream failure", balance: "insufficient balance", "binary-missing": "binary missing", quota: "third-party quota" };

/**
 * The provider circuit breaker (reuses the `vs cap` store, server/provider-failover.mjs setProviderCapped). idea-442: opencode/deepseek
 * workers died on "Internal error: Internal service failure" and failover kept routing to them; idea-826: the same for an out-of-credit
 * provider and a missing CLI binary. A provider fault (providerFaultOf) caps the provider for its TTL so spawn failover
 * (resolveProfileWithFailover / resolveRoute) routes around it, and says so on stderr. A longer live cap (a manual `vs cap`) is never
 * shortened. Never throws. Returns the cap written or null.
 */
/**
 * R10 fu2: the agy Claude/GPT pool is polled at most every 30 min while cool (runner/limits.mjs createAgyUsagePoller, AGY_POLL_SLOW_MS;
 * the default isolated poller never waits on a mid-turn agent: canRun is () => true since idea-701, runner/limits.mjs, and only an injected agyUsage gets a canRun gate). Since unit-per-r10-fu4 (agyNextPollMs) the floor drops to 3 min (AGY_POLL_FAST_MS)
 * while any 5h pool row reads >= 60% (AGY_POLL_FAST_AT_PCT) or any row's last two readings in the same window project to >= 85%
 * (AGY_POLL_PROJECT_PCT) within the slow interval. A 10 min fault cap on agy-claude could lapse before the next (slow) pool reading
 * and routing walked back onto an exhausted pool (the next spawn died again). agy-claude faults hold at least one slow poll interval
 * plus a margin, and until the live pool row's resetsAt when that row is still at/over the failover threshold.
 */
export const AGY_CLAUDE_MIN_CAP_TTL_MS = 35 * 60 * 1000;

/** ms until the agy-claude pool row resets while it reads at/over `threshold`, clamped to the window length (weekly max for unknown windows), else 0. Never throws. */
export function agyClaudePoolHoldMs(now, pool = () => liveQuotaUsage({ now }), threshold = AGY_CLAUDE_FAILOVER_THRESHOLD) {
  try {
    let hold = 0;
    for (const entry of pool() ?? []) {
      if (entry?.id !== AGY_CLAUDE_FAMILY) continue;
      for (const w of entry.windows ?? []) {
        const reset = Date.parse(w?.resetsAt ?? "");
        if (Number(w?.usedPct) >= threshold && Number.isFinite(reset) && reset > now) {
          const win = String(w?.window ?? "");
          const maxMs = Object.hasOwn(QUOTA_WINDOW_MS, win) ? QUOTA_WINDOW_MS[win] : QUOTA_WINDOW_MS.weekly;
          hold = Math.max(hold, Math.min(reset - now, maxMs));
        }
      }
    }
    return hold;
  } catch { return 0; }
}

export function capProviderOnUpstreamExit(provider, e, { cwd, agentId, seat = false, strikes = balanceStrikes, pool, cap = setProviderCapped, readCaps = cap === setProviderCapped ? () => readLiveCapDoc().capped : null, log = logRunnerMetric, now = Date.now(), exists = fs.existsSync } = {}) {
  const fault = provider ? providerFaultOf(e, { cwd, exists, family: normalizeProviderFamily(provider) }) : null;
  if (!fault || fault.kind === "region" || fault.kind === "transient-rate-limit") return null;
  const family = normalizeProviderFamily(provider);
  // idea-1077 / idea-1101: a provider quota notice only caps its own provider families (never native claude on an agy quote).
  if (!faultMatchesFamily(fault, family)) return null;
  const at = Number.isFinite(e.ts) ? e.ts : now;
  const confirmed = fault.kind === "balance" ? noteBalanceStrike(strikes, family, agentId, at) : true;
  let baseTtlMs = confirmed ? fault.ttlMs : BALANCE_FIRST_TTL_MS;
  // A quota notice's parsed reset is the provider's own word: the cap lifts then, not one poll interval later.
  if (family === AGY_CLAUDE_FAMILY && !fault.resetParsed) baseTtlMs = Math.max(baseTtlMs, AGY_CLAUDE_MIN_CAP_TTL_MS);
  const ageMs = Math.max(0, now - at);
  const faultTtl = baseTtlMs - ageMs;
  if (faultTtl <= 0) return null; // a restart catch-up replaying an old event must not re-cap a provider that has since recovered
  const ttlMs = family === AGY_CLAUDE_FAMILY ? Math.max(faultTtl, agyClaudePoolHoldMs(now, pool)) : faultTtl;
  // @Dra seat fix M1: a mock seat's failure text is owner-only transcript (runner/seat-transcript.mjs). The cap keeps the
  // classification and the reset; the record, the metric and `vs cap list` get a fixed diagnostic instead of the text.
  const detail = seat ? SEAT_CAP_DIAGNOSTIC : String(fault.msg || "agent exited").slice(0, 160);
  const reason = `${fault.reasonPrefix ?? FAULT_REASON[fault.kind]}${confirmed ? "" : " (unconfirmed)"}: ${detail}`;
  try {
    // Fast path only (skips a lock round-trip); the authoritative keep-longer check is inside setProviderCapped's lock.
    const have = readCaps?.()?.[family];
    if (have && !(Number(have.resetsAt) < now + ttlMs)) return null; // already capped at least as long (manual caps have no resetsAt)
  } catch { /* unreadable caps: the locked write below still never shortens */ }
  try {
    const after = cap(provider, true, { reason, ttlMs, keepLonger: true, now });
    const mine = after && typeof after === "object" ? after[family] : undefined;
    if (mine !== undefined && !(mine && typeof mine === "object" && mine.reason === reason && Number(mine.resetsAt) === now + ttlMs)) return null; // a longer cap won the race
    log(`${provider} capped for ${Math.ceil(ttlMs / 60000)} min: ${reason}`);
    return { provider, reason, kind: fault.kind, ttlMs, confirmed };
  } catch {
    return null; // best effort: the exit already carries the reason
  }
}

/**
 * R10: the cap key for a live agent's provider fault: its spawn family (provider + model), so an antigravity-cli agent
 * running a Claude id caps agy-claude, never Gemini. Blank provider stays blank (no cap).
 */
export function capFamilyOf(agent) {
  const provider = String(agent?.provider ?? "").trim();
  if (!provider) return provider;
  return spawnFamily(provider, agent?.model) || provider;
}

/** family -> [{ agentId, at }]: recent balance faults (process memory; a restart only costs one more unconfirmed cap). */
const balanceStrikes = new Map();

/**
 * Record one balance fault and say whether it is confirmed: another, DIFFERENT known agent reported one for the same family
 * within BALANCE_CONFIRM_WINDOW_MS. One agent repeating itself (or an unknown agent) never confirms (H1: a single false
 * match must not take the provider out for an hour).
 */
export function noteBalanceStrike(strikes, family, agentId, at) {
  const list = (strikes.get(family) ?? []).filter((s) => Math.abs(at - s.at) <= BALANCE_CONFIRM_WINDOW_MS);
  const id = String(agentId ?? "");
  const confirmed = !!id && list.some((s) => s.agentId && s.agentId !== id);
  if (!list.some((s) => s.agentId === id && s.at === at)) list.push({ agentId: id, at });
  strikes.set(family, list.slice(-20));
  return confirmed;
}

/** idea-820: a failed turn counts as a failed SPAWN only this soon after the agent was created. A parked worker re-prompted
 *  hours later (its worktree swept meanwhile: rn-bc6c5973958c, rn-f57bd761eafd, rn-18f7a29b3b60) is a stale reuse, which a
 *  fresh spawn fixes; holding spawn_worker for it would block the cure. */
export const SPAWN_FAIL_WINDOW_MS = 30 * 60_000;

/**
 * idea-820: the per-lane fail-streak input (server/spawn-streak.mjs) for one lifecycle event, or null. Only a worker's
 * turn_ended counts (leads, Buddies and digests never hold a lane); stepLaneStreak keeps only first turns. A failure counts
 * only within SPAWN_FAIL_WINDOW_MS of the agent's createdAt (`at`: the event's ts, so a catch-up replay judges by event time).
 */
export function spawnOutcomeOf(agent, lifecycle, { at = Date.now() } = {}) {
  if (lifecycle?.kind !== "turn_ended" || !agent?.id) return null;
  const lane = String(agent.labels?.lane ?? "").trim();
  if (!lane || effectiveAgentRole(agent) !== "worker") return null;
  const kind = lifecycle.outcome?.kind;
  if (kind !== "completed" && kind !== "failed") return null;
  const born = Date.parse(agent.createdAt ?? "");
  if (kind === "failed" && !(at - born <= SPAWN_FAIL_WINDOW_MS)) return null; // unknown createdAt: not provably a spawn
  const errObj = lifecycle.outcome?.error;
  const error = String(errObj?.message ?? "");
  const billing = kind === "failed"
    ? isBillingError(error, {
      status: errObj?.status ?? errObj?.statusCode,
      subtype: errObj?.subtype,
      detail: errObj?.detail,
      detailBilling: errObj?.detailBilling,
    })
    : undefined;
  return {
    team: String(agent.labels?.team ?? ""),
    lane,
    agentId: agent.id,
    outcome: kind,
    error,
    ...(kind === "failed" ? { billing } : {}),
    ...(Number.isFinite(born) ? { bornAt: born } : {}),
  };
}

/** One stderr line plus a `metric` entry in the team log (same path the runner hook failure uses); never throws. */
export function logRunnerMetric(msg, vsHome = process.env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad")) {
  console.error(`[vibesquad] ${msg}`);
  try {
    const base = path.resolve(vsHome, "teams", "_unassigned");
    if (isForbiddenRealHome(base)) return; // a test that forgot a temp home must not write the real team log
    fs.mkdirSync(base, { recursive: true });
    fs.appendFileSync(path.join(base, "log.jsonl"), JSON.stringify({ ts: new Date().toISOString(), agent: "runner", lane: "unassigned", type: "metric", text: msg.slice(0, 240), refs: [] }) + "\n");
  } catch {
    /* the stderr line above is the fallback */
  }
}

/** Never silent: hooks that cannot load mean unlayered runner spawns / dead lifecycle. Say so on stderr and in the team log. */
export function logHooksUnavailable(err) {
  logRunnerMetric(`runner hooks unavailable (${process.version}): ${err?.message ?? err}`);
}

/**
 * Baseline for one agent log without parsing the whole file: read from the tail until a turn boundary (created / status idle / exit),
 * then fold the events after it. Returns { seq, t, archived }.
 */
// Boot catch-up cutoff (enableCatchUp), in the runner home: { ts: the newest runner event this server handled, aliveAt: when
// this server last wrote it (refreshed every SEEN_ALIVE_MS, so an idle server still dates its own end) }.
const SEEN_FILE = "server-seen.json";
const SEEN_FLUSH_MS = 1000; // a hard kill loses at most this much: those events replay once more at the next boot
const SEEN_ALIVE_MS = 60 * 1000;
const TURN_EDGE_EVENTS = new Set(["status", "exit", "archive"]); // persisted synchronously (noteSeen)
export const CATCHUP_MAX_GAP_MS = 30 * 60 * 1000; // a longer outage is not a restart gap: its events stay history
function readSeen(home) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(home, SEEN_FILE), "utf8"));
    return Number.isFinite(j?.ts) && Number.isFinite(j?.aliveAt) ? { ts: j.ts, aliveAt: j.aliveAt } : null;
  } catch { return null; }
}

export async function scanTail(file, limit = Infinity, cutoffTs = null) {
  const fh = await fs.promises.open(file, "r");
  try {
    const size = Math.min((await fh.stat()).size, limit); // `limit`: the size when the baseline began, so later appends stay live events
    for (let want = 64 * 1024; ; want *= 4) {
      const len = Math.min(size, want);
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, size - len);
      let lines = buf.toString("utf8").split("\n");
      if (len < size) lines = lines.slice(1); // first line is cut
      let evs = [];
      for (const line of lines) {
        if (!line) continue;
        try { evs.push(JSON.parse(line)); } catch { /* partial last line */ }
      }
      // `cutoffTs`: the last event the previous server handled. Anything appended after it (while no server ran) is not
      // history: the baseline stops before it, so catch-up replays it once (a worker's turn_ended in a restart gap).
      if (cutoffTs !== null) {
        const k = evs.findIndex((e) => Number.isFinite(e.ts) && e.ts > cutoffTs);
        if (k >= 0) evs = evs.slice(0, k);
        if (!evs.length && len < size) continue; // the whole window is newer: read further back
      }
      let b = -1;
      for (let i = evs.length - 1; i >= 0; i--) {
        const e = evs[i];
        if (e.type === "created" || e.type === "exit" || (e.type === "status" && e.status === "idle")) { b = i; break; }
      }
      if ((b < 0 || b < 8) && len < size) continue; // boundary (and the few events before it, where an archive may sit) not in this window: read more
      const last = evs[evs.length - 1];
      const seq = last?.seq ?? -1;
      // Runner.archive appends `archive` and then the killed child's exit / error / idle, so it is rarely the last event.
      const archived = evs.reduce((a, e) => (e.type === "archive" ? true : e.type === "unarchive" ? false : a), false);
      const ts = Number.isFinite(last?.ts) ? last.ts : null;
      if (b < 0) return { seq, ts, t: null, archived };
      // idea-3140 Q1: an idle boundary closes the last turn, which may have failed. Replay that turn from the boundary before it, so a
      // restart keeps the "error" (and its errorTurnId, the same log seq) instead of dropping an unrelayed failure for everyone.
      let start = b;
      if (evs[b].type === "status") {
        let b2 = -1;
        for (let i = b - 1; i >= 0; i--) {
          const e = evs[i];
          if (e.type === "created" || e.type === "exit" || (e.type === "status" && e.status === "idle")) { b2 = i; break; }
        }
        if (b2 < 0 && len < size) continue; // the turn's start is not in this window: read more
        if (b2 >= 0) start = b2;
      }
      const e0 = evs[start];
      const t = { status: e0.type === "created" ? "initializing" : e0.type === "exit" ? "closed" : "idle", errored: false };
      for (let i = start + 1; i < evs.length; i++) reduceTurn(t, evs[i]);
      return { seq, ts, t, archived };
    }
  } finally {
    await fh.close();
  }
}

/**
 * The last prompt/created event (`input`/`created`) and the last turn-progress event from a log. Reads a tail window
 * and scans backwards, stopping at the first prompt/created event (anything earlier is an earlier turn). Grows the
 * window (×4) up to the full file so a huge prompt line or a large run of raw/stderr/meta noise does not hide the
 * prompt; the caller only runs this for starting/queued agents, so the cost stays small in practice. Returns
 * { lastPromptAt, lastProgressAt } (either may be null when absent).
 */
export function scanLogProgress(file) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    let lastPrompt = null;
    let lastProgress = null;
    for (let want = 64 * 1024; ; want *= 4) {
      const len = Math.min(size, want);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      let lines = buf.toString("utf8").split("\n");
      if (len < size) lines = lines.slice(1); // first line is cut
      let foundPrompt = false;
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line) continue;
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        if (e.type === "input" || e.type === "created") {
          // The most recent prompt/created event: a progress event seen before it (later in the log) is "since the
          // prompt"; anything earlier belongs to an earlier turn, so stop here.
          lastPrompt = e.ts;
          foundPrompt = true;
          break;
        }
        if (!lastProgress && isTurnProgressEvent(e)) lastProgress = e.ts;
      }
      if (foundPrompt || len >= size) break;
    }
    return { lastPromptAt: lastPrompt, lastProgressAt: lastProgress };
  } finally {
    fs.closeSync(fd);
  }
}

/** Hard cap for agent.lastMessage sent on the roster feed so blocked cards have a reason without bloating the roster. */
export const ROSTER_LAST_MESSAGE_CAP = 240;
const ROSTER_REDACT_INPUT_CAP = 4096;
const ROSTER_LAST_MESSAGE_MAX_SCAN_BYTES = 256 * 1024;
const ROSTER_MSG_BREAK_EVENTS = new Set(["input", "tool", "error", "turn_done", "exit"]);
const ROSTER_MSG_CHANGING_EVENTS = new Set(["created", "input", "output", "tool", "error", "turn_done", "exit", "archive", "unarchive"]);

/** Bound to ~4 KB on a whitespace boundary before collapsing whitespace, so multi-MB inputs stay O(cap). */
function boundRosterInput(text, cap = ROSTER_REDACT_INPUT_CAP) {
  const s = String(text ?? "").trimStart();
  if (!s) return "";
  const bounded = boundHeadText(s, cap, { margin: 0, mask: "" });
  if (bounded.early !== null) return bounded.early;
  return bounded.text;
}

/** Mask PEM blocks, bound input to ~4 KB, then redact secrets and host paths before clipping. */
export function redactRosterText(text) {
  const bounded = boundRosterInput(maskPemBlocks(text, { mask: "***" }));
  return redactHostPathTokens(redactSecrets(bounded, { mask: "***", includePem: false, includeProse: true })).replace(/\s+/g, " ").trim();
}

export function clipRosterMessage(text, cap = ROSTER_LAST_MESSAGE_CAP) {
  const s = String(text ?? "");
  if (!s || s.length <= cap) return s;
  return `${s.slice(0, cap - 1).trimEnd()}…`;
}

/** True only when a roster card can show lastMessage (never closed/archived, never running/idle without attention). */
export function needsLastMessage(agent) {
  if (!agent || agent.archivedAt || agent.status === "closed") return false;
  if (agent.status === "error") return true;
  if (agent.requiresAttention === true || (agent.pendingPermissions?.length ?? 0) > 0) return true;
  return Boolean(String(agent.labels?.["needs-you"] ?? "").trim());
}

/**
 * Tail-scan a runner JSONL log for the latest assistant message (joining contiguous `output` chunks like toTimeline),
 * falling back to the latest `error`/`exit` message in the current turn. Bounded to 256 KB.
 */
export function scanLastMessage(file, { cap = ROSTER_LAST_MESSAGE_CAP, preferError = false } = {}) {
  const fd = fs.openSync(file, "r");
  try {
    const size = fs.fstatSync(fd).size;
    let outputChunks = [];
    let collectingOutput = false;
    let failure = "";
    let done = false;
    let len = 0;
    for (let want = 64 * 1024; ; want *= 4) {
      len = Math.min(size, want);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      let lines = buf.toString("utf8").split("\n");
      if (len < size) lines = lines.slice(1); // first line is cut
      outputChunks = [];
      collectingOutput = false;
      failure = "";
      done = false;
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line) continue;
        let e;
        try { e = JSON.parse(line); } catch { continue; }
        if (e.type === "output" && typeof e.text === "string" && e.text) {
          outputChunks.push(e.text);
          collectingOutput = true;
          continue;
        }
        if (collectingOutput) {
          if (e.type === "thought" || e.type === "stderr" || e.type === "raw" || e.type === "meta") continue;
          if (ROSTER_MSG_BREAK_EVENTS.has(e.type)) { done = true; break; }
          continue;
        }
        if (e.type === "input" || e.type === "created") { done = true; break; }
        if (!failure && e.type === "error" && e.message) failure = String(e.message);
        else if (!failure && e.type === "exit" && e.error) failure = String(e.error);
        // For an agent in error, a failure newer than any collected output wins immediately.
        if (preferError && failure) { done = true; break; }
      }
      if (done || len >= size || want >= ROSTER_LAST_MESSAGE_MAX_SCAN_BYTES) break;
    }
    // If the tail window ended mid-message, drop the partial leading output so a secret split across the window start cannot leak unmasked.
    if (!done && len < size) outputChunks = [];
    const raw = outputChunks.length ? outputChunks.reverse().join("") : failure;
    const redacted = redactRosterText(raw);
    return redacted ? clipRosterMessage(redacted, cap) : "";
  } finally {
    fs.closeSync(fd);
  }
}

/** Shown status of a tracked agent: "error" while an errored turn has not been followed by a new one. */
const viewStatus = (t) => (t.errored && t.status !== "running" ? "error" : t.status);
/**
 * idea-3140 Q1 (rn-611ac7156849 H1/M1/M2): the failed turn an "error" status belongs to (its turn_ended id, the runner log seq; stable
 * across a lifecycle replay). The agent-duties relay stamps `vs.err-relayed` with this same id, and the owner's Needs-you skips the error
 * only when the two match, so a stamp from an earlier failure can never hide a later one (quota, A4 retry, a failed clear). Absent = no
 * failed turn_ended yet: never matches, the owner row shows (fail closed).
 */
const errorTurnFields = (t) => (t && viewStatus(t) === "error" && t.failedTurn ? { errorTurnId: t.failedTurn } : {});

const ENSURE_COOLDOWN_MS = 30_000;

export class RunnerBackend {
  /**
   * `hooks`: the lifecycle hook host (server/backend/runner-hooks.mjs). Default: built lazily on the first createAgent (no
   * watcher), unless the caller injected its own `buildPrefix` (tests) or passed `hooks: false`. startRunnerLifecycle() attaches
   * the server's watcher-enabled host with attachHooks().
   */
  constructor({ client = new RunnerClient(), buildPrefix = injectedPrefix, whosHere = refreshWhosHere, rootDir = REPO_ROOT, hooks, spawnViaServer = spawnViaVsServer, rulesRenderer } = {}) {
    Object.defineProperty(this, "spawnViaServer", { value: spawnViaServer });
    Object.defineProperty(this, "rulesRenderer", { value: rulesRenderer });
    Object.defineProperty(this, "_rulesRefreshLocks", { value: new Map() }); // id -> Promise chain
    Object.defineProperty(this, "_rulesHashFallback", { value: new Map() }); // id -> { prevHash, sentHash, compactSeq } when label write failed
    Object.defineProperty(this, "_rulesCompactSeenSeq", { value: new Map() }); // id -> highest compacted event seq observed
    Object.defineProperty(this, "_rulesCompactInvalidatedSeq", { value: new Map() }); // id -> highest compacted event seq cleared/refreshed
    const hooksOff = hooks === false || (hooks === undefined && buildPrefix !== injectedPrefix);
    Object.defineProperty(this, "hooksState", { value: { host: hooks && hooks !== true ? hooks : null, pending: null, off: hooksOff } });
    Object.defineProperty(this, "rc", { value: client });
    Object.defineProperty(this, "buildPrefix", { value: buildPrefix });
    Object.defineProperty(this, "whosHere", { value: whosHere });
    Object.defineProperty(this, "rootDir", { value: rootDir });
    Object.defineProperty(this, "listeners", { value: new Set() });
    Object.defineProperty(this, "progressCache", { value: new Map() }); // rec.id -> { lastSeq, lastPromptAt, lastProgressAt }
    Object.defineProperty(this, "whosFlights", { value: new Map() }); // lane -> { running, queued }: refreshLaneWhosHere coalescing
    Object.defineProperty(this, "rosterFlights", { value: new Map() }); // route -> { seq, p, runnerSeq }: the roster read in flight (rosterGet)
    Object.defineProperty(this, "rosterCache", { value: new Map() }); // route -> { clientSeq, runnerSeq, recs, at }: short-lived cache while live stream invalidates
    Object.defineProperty(this, "rosterCacheState", { value: { gen: 0 } }); // bumped on every invalidation so an in-flight read cannot repopulate stale data
    Object.defineProperty(this, "agentCache", { value: new Map() }); // rec.id -> { key, entry }: memoized toAgent() entry keyed on lastSeq + volatile fields
    Object.defineProperty(this, "lastMessageCache", { value: new Map() }); // id -> { key, text }: clipped, redacted lastMessage for blocked/error agents only
    Object.defineProperty(this, "rosterSeqOf", { value: new WeakMap() }); // roster recs / listAgents() result -> the runner { boot, seq } its read saw
    Object.defineProperty(this, "live", { value: { stream: null, chain: Promise.resolve(), turn: new Map(), gen: 0, retry: { timer: null, n: 0 }, seedTimers: new Map(), seeded: new Set(), hwm: null, known: new Map(), archived: new Set(), emitted: new WeakSet(), tools: new Map() } });
  }

  async connect() {
    await this.rc.requireRunning();
  }

  async close() {}

  /**
   * X1a: a verified agent caller ({ id, token }) is forwarded to the runner, which applies the agent scope rules (team +
   * parent stamped, role checked, protected meta refused). Pass nothing (or caller: null) for the server's own admin call.
   */
  verifyAgent(caller) {
    return this.rc.verifyAgent(caller);
  }

  /**
   * idea-1214: the agent this process runs as, or null for the VS server / the owner's shell. Any agent identity in the
   * process env wins (an agent shell is never admin, X1d); else this client's own default caller.
   */
  selfAgentCaller() {
    const own = this.rc?.caller !== undefined ? this.rc.caller : this.rc?.env ? agentCallerFromEnv(this.rc.env) : null;
    // Under a test runner the process env is the shell the tests were started from (often an agent's): a test's injected
    // client decides, so a fake client is never bypassed into a live spawn. A real client still reads process.env by default.
    return (underTestRunner() ? null : agentCallerFromEnv(process.env)) ?? own ?? null;
  }

  async createAgent(options = {}) {
    requireWake(options);
    let { config = {}, initialPrompt, prompt, seatPrompt, onCreated, labels = {}, env = {}, caller, signal, serverPing, trustedRespawnOf } = options;
    // @Dra seat fix H1: a mock seat (server/mock-seat.mjs) passes its prompt as `seatPrompt`. It is admitted only on a runner
    // that advertises the seat security capability (runner/seat-transcript.mjs SEAT_SECURITY): checked on /health first, then
    // on the create answer of the runner that actually took the prompt (a stale runner never sees it: older code does not
    // know the field). Fail closed: 503 SEAT_UNAVAILABLE.
    const seat = seatPrompt !== undefined;
    if (seat && (typeof seatPrompt !== "string" || !seatPrompt || initialPrompt || prompt || caller !== undefined)) {
      throw Object.assign(new Error("seatPrompt is an in-process owner seat create with no other prompt"), { code: "SEAT_UNAVAILABLE", status: 503 });
    }
    // idea-1214: in an agent process (MCP sidecar, vs CLI in an agent shell) the spawn goes to the VS server, which runs the
    // hook below itself and is the only agent spawn the runner accepts. Never the runner directly, never a local fallback.
    const self = this.selfAgentCaller();
    if (self && seat) throw Object.assign(new Error("a mock seat starts only in the VS server"), { code: "SEAT_UNAVAILABLE", status: 503 });
    if (self) {
      const body = { config, ...(initialPrompt ? { initialPrompt } : {}), ...(prompt ? { prompt } : {}), labels, env };
      return this.spawnViaServer(body, caller || self, { env: this.rc?.env ?? {} });
    }
    // The VS server spawning for a verified agent (runner-api POST /spawn): it runs the hook here, so it tells the runner
    // with its bearer + the agent's headers (the runner still applies the agent's spawn scope, spawnMetaForAgent).
    const as = asCaller(options);
    if (caller) as.caller = { ...caller, viaServer: true };
    // Per-await spawn timing (docs/PLAN_WORKAROUND_FOLLOWUPS.md F1b): ms since the previous await, so a slow step
    // shows up in the caller's `spawn-timing` metric as createAgent sub-parts. Each mark runs in a finally so a
    // throw mid-spawn keeps the partial timing; it is attached to the returned agent under SPAWN_TIMING (non-
    // enumerable, so the later {...created} merge drops it) and to a thrown error as err[SPAWN_TIMING].
    const timing = { last: Date.now(), parts: {} };
    const mark = (name) => {
      const now = Date.now();
      timing.parts[name] = now - timing.last;
      timing.last = now;
    };
    let settleDispatch;
    let dispatchToken;
    // Solid859 M1/M2: set once the create request leaves. A failure after that is classified by createOutcomeUncertain
    // (Solid867 M1); a reply without an id is uncertain; a failure before it is a confirmed non-creation.
    let posted = false;
    try {
      try { await this.rc.requireRunning(); } finally { mark("req"); }
      if (seat) {
        let health = null;
        try { health = await this.rc.request("GET", "/health", undefined, { restartWait: false }); } catch { /* refused below */ }
        if (!hasSeatSecurity(health)) throw seatUnavailable("the live runner has no seat security capability (older build): restart the runner");
      }
      // before("agent.create"): the plugin's prompt layering + spawn guard, in-process so every spawn path (UI, MCP, vs CLI) gets it.
      config = { ...config };
      // The hook falls back to config.labels and can merge both sources. Strip
      // caller stamps from each before the hook writes its own trusted labels.
      labels = callerSpawnLabels(labels);
      // Only the in-process failover hook supplies this option. HTTP spawn allowlists its fields.
      if (!caller && trustedRespawnOf) labels.respawnOf = trustedRespawnOf;
      if (config.labels != null) config.labels = callerSpawnLabels(config.labels);
      if (PROVIDER_ALIASES[config.provider]) config.provider = PROVIDER_ALIASES[config.provider]; // the plugin's antigravity-cli guard keys on the canonical id
      let host;
      try { host = await this.hookHost(); } finally { mark("hh"); }
      // A CLI preview that found no reviewer depends on live admission.
      // This marker can only require a check, never authorize the writer.
      if (labels["vs.require-review-coverage"] === "1") {
        if (!host) throw Object.assign(new Error("NO_ELIGIBLE_REVIEWER: Review hooks unavailable"),
          { code: "NO_ELIGIBLE_REVIEWER", status: 503, spawnRefused: true });
        labels = { ...labels };
        delete labels["vs.require-review-coverage"];
      }
      if (host) {
        const request = {
          config: { ...config },
          env: { ...env },
          prompt: initialPrompt || prompt || undefined,
          ...(Object.keys(labels).length ? { labels: { ...labels } } : {}),
        };
        let out;
        try {
          // Only the server/admin path reaches here. Resolve agent authority lazily,
          // outside the untrusted request, and never expose the bearer to hooks.
          const reviewCaller = async () => {
            if (!caller) return { kind: "owner" };
            const rec = await this.verifyAgent(caller);
            if (rec?.id !== caller.id) return null;
            return { kind: "agent", id: rec.id, team: rec.team, lane: rec.lane, role: rec.role, overlord: rec.overlord };
          };
          out = await withWakeOrigins(options, () => host.before("agent.create", { request, reviewCaller, onDispatch: (settle, token) => { settleDispatch = settle; dispatchToken = token; } }));
        } finally { mark("hk"); }
        const next = out ?? request;
        config = next.config ?? config;
        env = next.env ?? env;
        labels = next.labels ?? labels;
        // Tell agent.created (another process: the VS server) that this spawn already had its profile enforced here.
        labels = { ...labels, "vs.spawn-configured": "1" };
      }
      if (dispatchToken) labels = { ...labels, "vs.dispatch-lease": dispatchToken };
      // idea-2840: a writer spawn records the branch of the worktree it runs in, so the Review writer guard finds it even when
      // the worktree's name is not the branch (w2-2-a on onechat-w2-2-a). Never overrides a caller's branch label.
      try {
        const branch = await spawnBranchLabel(labels, { cwd: config.cwd, title: config.title });
        if (branch) labels = { ...labels, branch };
      } catch { /* unreadable worktree: no label, the guard reads git state */ }
      const meta = { title: config.title, labels: {} };
      if (config.thinkingOptionId) meta.thinkingOptionId = String(config.thinkingOptionId);
      if (config.featureValues && typeof config.featureValues === "object") meta.featureValues = config.featureValues;
      for (const k of FIRST_CLASS) {
        const v = labels[k] ?? (ENV_FOR[k] ? env[ENV_FOR[k]] : undefined);
        if (v !== undefined && v !== "") meta[k] = v;
      }
      for (const [k, v] of Object.entries(labels)) if (!FIRST_CLASS.includes(k) && v !== undefined) meta.labels[k] = String(v);
      // Opt-in MCP extras (e.g. playwright for UI live checks) come from the profile; an explicit vs.mcp label wins.
      let storedProfiles;
      let storedProfilesLoaded = false;
      const readStoredProfiles = async () => {
        if (!storedProfilesLoaded) {
          storedProfilesLoaded = true;
          try { storedProfiles = await loadProfilesCached(); } catch { storedProfiles = undefined; }
        }
        return storedProfiles;
      };
      if (meta.profile && meta.labels["vs.mcp"] === undefined) {
        const stored = await readStoredProfiles();
        let extras = profileMcpExtras(meta.profile, stored);
        // P5c (idea-77): a ROLE-name spawn (profile=Implement / Review / Art Director, no stored profile of that name)
        // takes the role's tools for the provider it landed on.
        const wantName = String(meta.profile).trim().toLowerCase();
        if (!extras.length && !(stored ?? []).some((p) => String(p?.name ?? "").trim().toLowerCase() === wantName)) {
          extras = roleMcpExtras(meta.profile, stored, config.provider) ?? [];
        }
        if (extras.length) meta.labels["vs.mcp"] = extras.join(",");
      }
      // Claude permission modes only mean something to claude; for ACP providers modeId is the agent's own ACP mode.
      if (config.modeId) {
        if (PROVIDERS[config.provider]?.nativePermissionConfig) { if (CLAUDE_PERMISSION_MODES.has(config.modeId)) meta.permissionMode = config.modeId; }
        else meta.acpMode = config.modeId;
      }
      let prefix;
      let backupAgentsRule;
      const useDefaultBackup = !host && this.buildPrefix === injectedPrefix;
      try {
        if (host) prefix = "";
        else {
          let teams;
          try { teams = loadTeamsRegistry(); } catch { teams = undefined; }
          const labelInput = {
            ...meta.labels,
            ...(meta.squad ? { squad: meta.squad } : {}),
            ...(meta.team ? { team: meta.team } : {}),
            ...(meta.lane ? { lane: meta.lane } : {}),
            ...(meta.role ? { role: meta.role } : {}),
          };
          const idn = resolveAgentIdentity(labelInput, { cwd: config.cwd, teams });
          const teamId = (!idn.isOrphan && idn.teamId) || "";
          const gameProject = teamId && Array.isArray(teams)
            ? teams.find((t) => String(t?.id ?? "").toLowerCase() === teamId.toLowerCase())?.gameProject === true
            : undefined;
          let storedRoleKey = "";
          if (meta.profile) {
            try {
              const stored = await readStoredProfiles();
              const want = String(meta.profile).trim().toLowerCase();
              storedRoleKey = stored?.find((p) => String(p?.name ?? "").trim().toLowerCase() === want)?.roleKey || "";
            } catch { /* fallback to lookupRole */ }
          }
          const roleKey = storedRoleKey || (meta.profile ? lookupRole(meta.profile)?.key : "") || "";
          const opts = {
            ...(teamId ? { teamId } : {}),
            ...(gameProject !== undefined ? { gameProject } : {}),
            ...(roleKey ? { roleKey } : {}),
            ...(config.provider ? { provider: config.provider } : {}),
          };
          if (useDefaultBackup) {
            const built = await buildBackupPrefix(meta.role || "", config.cwd, opts);
            prefix = built.prefix;
            backupAgentsRule = built.preloadedAgentsRule;
          } else {
            prefix = await this.buildPrefix(meta.role || "", config.cwd, Object.keys(opts).length ? opts : undefined);
          }
        }
      } finally { mark("pfx"); }
      let systemPrompt = [prefix, config.systemPrompt].filter(Boolean).join("\n\n") || undefined;
      if (useDefaultBackup && config.cwd && typeof promptModule?.applyProjectRulesBlock === "function") {
        systemPrompt = promptModule.applyProjectRulesBlock(systemPrompt || "", config.cwd, config.provider || "", backupAgentsRule) || undefined;
      }
      if (!host && useDefaultBackup && typeof promptModule?.renderSharedRulesForAgent === "function" && shouldRefreshRulesForRole({
        role: meta.role,
        profile: meta.profile,
        labels: meta.labels,
      })) {
        try {
          const rulesHash = hashRulesBlock(promptModule.renderSharedRulesForAgent({ cwd: config.cwd, role: meta.role, profile: meta.profile, labels: meta.labels }) ?? prefix);
          meta.labels = { ...(meta.labels ?? {}), [RULES_HASH_LABEL]: rulesHash };
        } catch { /* best effort */ }
      }
      let id;
      let created;
      try {
        // @Dra seat fix4 M4: `signal` (the mock seat's request) is rechecked right before every POST attempt: a riff cancelled
        // during setup (hooks, prefix, a retry) never sends the request that would start Claude.
        created = await retryWorktreeCleanup(() => {
          if (signal?.aborted) throw Object.assign(new Error("create cancelled before the runner request"), { code: "SPAWN_CANCELLED", status: 499 });
          posted = true;
          return this.rc.request("POST", "/agents", {
          provider: config.provider,
          model: config.model,
          cwd: config.cwd,
          ...(seat ? { [SEAT_PROMPT_FIELD]: seatPrompt } : { prompt: initialPrompt || prompt || undefined }),
          ...(!seat && serverPing === true && !caller ? { serverPing: true } : {}),
          systemPrompt,
          meta,
          }, as);
        });
        id = created?.id;
      } finally { mark("post"); }
      // @Dra seat fix M2: the caller learns the id before any follow-up read can fail, so it can always archive what it started.
      if (id && onCreated) { try { onCreated(id); } catch { /* the caller's bookkeeping never fails the spawn */ } }
      if (seat && !hasSeatSecurity(created)) {
        // The runner that took the request is older than its /health said (swapped between the two calls): it created an
        // idle agent and never saw the prompt. Archive it and refuse.
        if (id) { try { await this.rc.request("POST", `/agents/${encodeURIComponent(id)}/archive`, {}, {}); } catch { /* dispatcher ledger retries */ } }
        throw seatUnavailable("the runner that took the seat has no seat security capability (older build)");
      }
      if (settleDispatch) {
        const settle = settleDispatch;
        settleDispatch = undefined;
        await settle(id, { uncertain: !id }).catch(err => {
          if (err?.code === "WAIVER_SETTLEMENT_FAILED") throw err;
          console.warn(`dispatch bind: ${err}`);
        });
      }
      let agent;
      try { agent = (await this.fetchAgent(id)).agent; } finally { mark("get"); }
      try { await this.refreshLaneWhosHere(agent.labels?.lane); } finally { mark("whos"); }
      Object.defineProperty(agent, SPAWN_TIMING, { value: timing.parts, enumerable: false, configurable: true });
      return agent;
    } catch (err) {
      if (settleDispatch) await settleDispatch(undefined, { uncertain: createOutcomeUncertain(err, posted) }).catch(e => console.warn(`dispatch release: ${e}`));
      try {
        if (err && (typeof err === "object" || typeof err === "function")) {
          Object.defineProperty(err, SPAWN_TIMING, { value: timing.parts, enumerable: false, configurable: true });
        }
      } catch { /* a frozen/non-extensible error: keep the original throw intact */ }
      throw err;
    }
  }

  /** The lifecycle host for this backend, or null when hooks are off. Built once, lazily (no wakeup watcher). */
  hookHost() {
    const st = this.hooksState;
    if (st.host || st.off) return Promise.resolve(st.host);
    st.pending ??= createRunnerHookHost(this).then(
      (host) => (st.host = host),
      (err) => {
        logHooksUnavailable(err);
        st.off = true;
        return null;
      },
    );
    return st.pending;
  }

  /** Install the (watcher-enabled) host the VS server runs; replaces a lazily built one. Returns it. */
  async attachHooks({ startWatcher = true, deps } = {}) {
    const st = this.hooksState;
    const old = st.host ?? (await st.pending?.catch(() => null));
    old?.dispose?.();
    st.off = false;
    st.pending = null;
    st.host = await createRunnerHookHost(this, { startWatcher, deps });
    return st.host;
  }

  detachHooks() {
    const st = this.hooksState;
    st.host?.dispose?.();
    st.host = null;
    st.pending = null;
  }

  /**
   * Keep the lane brief's "Who's here" current (spawn, archive, role/lane move, exit). Best effort.
   * Coalesced per lane (unit-loop-stall): one refresh runs at a time. A caller arriving meanwhile joins it when no write
   * through this client has settled since it started (rc.writeSeq, as rosterGet); otherwise all such callers share ONE
   * rerun that starts after it. A burst of spawns/archives in a lane costs at most two full-roster reads, not one each,
   * and every caller still gets a refresh that read the roster after its own write. No writeSeq: always the rerun.
   * A write from another process (idea-233 d) never touches rc.writeSeq: a joiner also probes the runner's own count and,
   * if the running refresh's roster read predates it, takes the rerun instead (`join: false`).
   */
  refreshLaneWhosHere(lane, { join = true } = {}) {
    if (!lane) return Promise.resolve();
    const flights = this.whosFlights;
    let f = flights.get(lane);
    if (!f) flights.set(lane, (f = { running: null, queued: null, seq: undefined, run: null }));
    const seq = this.rc.writeSeq;
    if (join && f.running && !f.queued && seq !== undefined && f.seq === seq) {
      const probe = this.rc.runnerWriteSeq?.();
      if (!probe) return f.running;
      const { running, run } = f;
      return Promise.all([running, probe]).then(([, now]) => (rosterCovers(run.runnerSeq, now) ? undefined : this.refreshLaneWhosHere(lane, { join: false })));
    }
    if (f.queued) return f.queued;
    const start = () => {
      f.queued = null;
      f.seq = this.rc.writeSeq;
      const run = { runnerSeq: undefined }; // the runner stamp of the roster read this refresh used
      const p = this.whosHereNow(lane, run).finally(() => {
        if (f.running === p) f.running = null;
        if (!f.running && !f.queued && flights.get(lane) === f) flights.delete(lane);
      });
      f.running = p;
      f.run = run;
      return p;
    };
    if (f.running) return (f.queued = f.running.then(start, start));
    return start();
  }

  async whosHereNow(lane, run) {
    try {
      const agents = await this.listAgents();
      if (run) run.runnerSeq = this.rosterSeqOf.get(agents);
      this.whosHere({ laneId: lane, agents, rootDir: this.rootDir });
    } catch {
      /* the brief is cosmetic: never fail a spawn over it */
    }
  }

  /** Best-effort: enrich a runner rec with lastPromptAt/lastProgressAt from its log tail (absent on an unreadable log). */
  progressFor(rec, { all = false } = {}) {
    if (!rec || !rec.id) return rec;
    // isStalePredecessor is the only consumer and returns false for every status but starting/queued; skip the log
    // scan for everything else so a running/idle turn never re-reads its log on every tick.
    // `all` (single-agent reads only, fetchAgent) also covers idle/parked/running: the watch engine needs lastProgressAt (idea-897);
    // progressCache keys on lastSeq so an unchanged idle log is not re-read.
    if (!all && rec.status !== "starting" && rec.status !== "queued") return rec;
    const cached = this.progressCache.get(rec.id);
    if (cached && cached.lastSeq === rec.lastSeq) {
      // The log has not advanced since the last scan (same lastSeq): reuse it, so repeated ticks don't re-read.
      if (cached.lastPromptAt != null) {
        rec.lastPromptAt = cached.lastPromptAt;
        if ("promptLogUnavailable" in rec) delete rec.promptLogUnavailable;
      } else if (rec.lastPromptAt == null) {
        rec.promptLogUnavailable = true;
      }
      if (cached.lastProgressAt != null) rec.lastProgressAt = cached.lastProgressAt;
      return rec;
    }
    try {
      const p = scanLogProgress(path.join(this.rc.home, "agents", `${rec.id}.jsonl`));
      this.progressCache.set(rec.id, { lastSeq: rec.lastSeq, ...p });
      if (p.lastPromptAt != null) {
        rec.lastPromptAt = p.lastPromptAt;
        if ("promptLogUnavailable" in rec) delete rec.promptLogUnavailable;
      } else if (rec.lastPromptAt == null) {
        rec.promptLogUnavailable = true;
      }
      if (p.lastProgressAt != null) rec.lastProgressAt = p.lastProgressAt;
    } catch {
      if (rec.lastPromptAt == null) rec.promptLogUnavailable = true;
    }
    return rec;
  }

  async fetchAgent(id) {
    const rec = await this.rc.request("GET", `/agents/${encodeURIComponent(id)}`);
    return { agent: toAgent(this.progressFor(rec, { all: true })), project: null };
  }

  async getAgent(id) {
    return (await this.fetchAgent(id)).agent;
  }

  /** Connect-only gate for MCP/CLI/API callers: throws RUNNER_DOWN when the runner is not up, never starts it. */
  requireRunning() {
    return this.rc.requireRunning();
  }

  /**
   * OWNER ONLY (the VS server's runner supervisor): start the runner if it is down. Single-flight, and not again for a while
   * after a failed start. Resolves true when a runner is up afterwards.
   */
  startOwned({ force = false } = {}) {
    // force (explicit owner-confirmed restart): drop the failure cooldown and any in-flight start, which may be waiting on a runner we just killed.
    if (force) {
      this.ensureFailedAt = 0;
      this.ensuring = null;
      this.rc.starting = null;
    }
    if (this.ensuring) return this.ensuring;
    if (Date.now() - (this.ensureFailedAt ?? 0) < ENSURE_COOLDOWN_MS) return Promise.resolve(false);
    const p = Promise.resolve()
      .then(() => this.rc.startOwned())
      .then(
        () => true,
        () => {
          this.ensureFailedAt = Date.now();
          return false;
        },
      )
      .finally(() => {
        if (this.ensuring === p) this.ensuring = null;
      });
    this.ensuring = p;
    return p;
  }

  /** Memoized { agent, project: null } for a runner record. Bypasses cache when lastSeq is absent (e.g. minimal test fakes). */
  _entryFor(r) {
    if (r?.id && Number.isFinite(r.lastSeq)) {
      const key = recCacheKey(r);
      const hit = this.agentCache.get(r.id);
      if (hit && hit.key === key) return hit.entry;
      const entry = { agent: toAgent(r), project: null };
      if (this.agentCache.size >= AGENT_CACHE_MAX) this.agentCache.clear();
      this.agentCache.set(r.id, { key, entry });
      return entry;
    }
    return { agent: toAgent(r), project: null };
  }

  async fetchAgents(opts = {}) {
    const includeArchived = opts?.filter?.includeArchived;
    const recs = await this.fetchAllRecs(undefined, { archived: !!includeArchived });
    // Archived records are dropped before toAgent (most of a long-lived roster is archived; converting them all on every
    // read was a hot spot on the server loop). Same result: toAgent's archivedAt is set exactly when rec.archivedAt is a number.
    const entries = [];
    for (let i = 0; i < recs.length; i++) {
      const r = recs[i];
      if (!r || (!includeArchived && Number.isFinite(r.archivedAt))) continue;
      entries.push(this._entryFor(r));
    }
    return { entries, writeSeq: this.rosterSeqOf.get(recs) };
  }

  async listAgents(opts) {
    const { entries, writeSeq } = await this.fetchAgents(opts);
    const agents = entries.map((e) => e.agent);
    if (writeSeq) this.rosterSeqOf.set(agents, writeSeq);
    return agents;
  }

  listUndeliveredOwnerInputs(team, lane) {
    return this.rc.request("GET", `/undelivered-owner-inputs?${new URLSearchParams({ team, lane })}`);
  }

  dismissOwnerInput(input) {
    return this.rc.request("POST", "/undelivered-owner-inputs", input);
  }

  /**
   * opts: { senderId (calling agent, for the retired-lead redirect), images: [{ data (base64), mimeType }], activeTurnBehavior:
   * 'steer' (default) | 'interrupt', owner (a human UI/`vs send` turn that jumps the queue), caller ({ id, token }: forwarded to
   * the runner, which then sets owner/senderId from the verified caller and scopes the send; see X1a), steerOnly (idea-169: join
   * the agent's open turn or drop it; never starts, resumes or revives a turn), clientMsgId (optional retry key) }.
   * Returns the runner's answer: { delivered, reason? } for a steerOnly send (so the caller learns whether it was dropped), else
   * { ok, queued, ahead? } (queued: the turn waits for a family slot), or { redirectedTo } for a retired-lead redirect.
   */
  async sendAgentPrompt(id, text, opts = {}) {
    // M1: validate explicitly supplied compactGuard BEFORE redirect hook, steerOnly, or send.
    let validatedGuard = null;
    if (Object.hasOwn(opts, "compactGuard") && opts.compactGuard !== undefined) {
      if (opts.steerOnly === true) throw Object.assign(new Error("compactGuard cannot be combined with steerOnly"), { status: 400 });
      const checked = validateCompactGuard(opts.compactGuard);
      if (!checked.ok) throw Object.assign(new Error(checked.error), { status: 400 });
      validatedGuard = checked.guard;
    }
    // Scoped live steers still go through runner agentMay. An admin send
    // can implicitly resume a parked session even without serverPing.
    const scopedCaller = "caller" in opts ? opts.caller : this.selfAgentCaller?.();
    if (opts.serverPing || !scopedCaller) requireWake(opts);
    const as = asCaller(opts);
    const isAutoWake = opts.serverPing === true;
    const isOwnerSend = opts.owner === true && !isAutoWake && (!scopedCaller || scopedCaller.kind === "owner");
    let ownerResumeSeq = 0;
    let sharedOwnerOrder = false;
    if (isOwnerSend && !opts.steerOnly) {
      const order = await this._beginOwnerAction(id, "resume");
      ownerResumeSeq = order.seq;
      sharedOwnerOrder = order.shared;
    }
    const ownerStoppedByNewerStopError = () => Object.assign(
      new Error(`cannot deliver owner input to ${id}: superseded by newer owner Stop`),
      { code: "OWNER_STOPPED", status: 409, supersededByStop: true },
    );
    const assertNotSupersededByStop = () => {
      if (ownerResumeSeq && this._hasLaterOwnerStop(id, ownerResumeSeq)) {
        throw ownerStoppedByNewerStopError();
      }
    };
    const assertNotOwnerStopped = async (targetId, { redirectedTo } = {}) => {
      if (!isAutoWake) return;
      if (scopedCaller && scopedCaller.kind !== "owner" && scopedCaller.kind !== "admin") {
        // Preserve runner denial rules: verify caller and agentMay before checking or disclosing owner-stopped state.
        const [verified, targetRes] = await Promise.all([
          this.rc.request("GET", "/verify-agent", undefined, { caller: scopedCaller }),
          this.fetchAgent(targetId).catch(() => null),
        ]);
        const target = targetRes && typeof targetRes === "object" ? ("agent" in targetRes ? targetRes.agent : targetRes) : null;
        const targetMeta = target
          ? {
              id: target.id,
              status: target.status,
              exit: target.exit,
              archivedAt: target.archivedAt,
              meta: {
                labels: target.labels ?? {},
                team: target.labels?.team,
                squad: target.labels?.squad,
                lane: target.labels?.lane,
                role: target.labels?.role,
                profile: target.labels?.profile,
              },
            }
          : null;
        if (!verified || !targetMeta || !agentMay(verified, "input", targetMeta)) {
          throw new RunnerHttpError(403, `${verified?.id ?? scopedCaller.id ?? "agent"} may not send input to ${targetId}`);
        }
        if (String(target?.labels?.[OWNER_STOPPED_LABEL] ?? "").trim() || this._hasUnconfirmedOwnerResume(targetId)) {
          throw Object.assign(
            new Error(
              redirectedTo
                ? `cannot redirect serverPing to ${redirectedTo}: target is owner-stopped`
                : `cannot deliver serverPing to ${targetId}: target is owner-stopped`,
            ),
            {
              code: "OWNER_STOPPED",
              status: 409,
              ...(redirectedTo ? { redirectedTo } : {}),
            },
          );
        }
        return;
      }
      let targetAgent = null;
      let lookupCause = null;
      try {
        const r = await this.fetchAgent(targetId);
        targetAgent = r && typeof r === "object" ? ("agent" in r ? r.agent : r) : null;
      } catch (err) {
        lookupCause = err;
      }
      if (!targetAgent || typeof targetAgent !== "object") {
        if (!redirectedTo && lookupCause?.status === 404) throw lookupCause;
        throw Object.assign(
          new Error(
            redirectedTo
              ? `cannot redirect serverPing to ${redirectedTo}: target lookup unavailable`
              : `cannot deliver serverPing to ${targetId}: target lookup unavailable`,
          ),
          {
            code: "TARGET_LOOKUP_UNAVAILABLE",
            status: 503,
            ...(redirectedTo ? { redirectedTo } : {}),
            ...(lookupCause ? { cause: lookupCause } : {}),
          },
        );
      }
      if (String(targetAgent?.labels?.[OWNER_STOPPED_LABEL] ?? "").trim() || this._hasUnconfirmedOwnerResume(targetId)) {
        throw Object.assign(
          new Error(
            redirectedTo
              ? `cannot redirect serverPing to ${redirectedTo}: target is owner-stopped`
              : `cannot deliver serverPing to ${targetId}: target is owner-stopped`,
          ),
          {
            code: "OWNER_STOPPED",
            status: 409,
            ...(redirectedTo ? { redirectedTo } : {}),
          },
        );
      }
    };
    // An agent (opts.senderId) writing to a retired Lead/Buddy is redirected to the live one (plugin handleSendAgentPrompt).
    if (opts.senderId && !opts.skipRedirect) {
      const host = await this.hookHost();
      if (host) {
        let allowRedirect = true;
        let redirectSenderId = opts.senderId;
        let verified = null;
        if (opts.caller) {
          // Verify caller and target scope before invoking the admin-privileged redirect hook so a cross-Squad
          // or spoofed caller falls through to the runner's scoped('input') check (403) instead of redirecting.
          redirectSenderId = opts.caller.id;
          const [verifiedRes, targetRes] = await Promise.all([
            this.rc.request("GET", "/verify-agent", undefined, { caller: opts.caller }),
            this.fetchAgent(id).catch(() => null),
          ]);
          verified = verifiedRes;
          const target = targetRes?.agent;
          const targetMeta = target
            ? {
                id: target.id,
                status: target.status,
                exit: target.exit,
                archivedAt: target.archivedAt,
                meta: {
                  labels: target.labels ?? {},
                  team: target.labels?.team,
                  squad: target.labels?.squad,
                  lane: target.labels?.lane,
                  role: target.labels?.role,
                  profile: target.labels?.profile,
                },
              }
            : null;
          allowRedirect = Boolean(verified && targetMeta && agentMay(verified, "input", targetMeta));
        }
        if (allowRedirect) {
          // A scoped send may lead to an admin notice or a redirect inside the hook.
          const res = await withWakeOrigins(opts, () => host.before("send_agent_prompt", {
            agentId: id,
            senderAgentId: redirectSenderId,
            prompt: text,
            ...(verified ? { verifiedCaller: verified } : {}),
            ...(opts.caller ? { caller: opts.caller } : {}),
          })).catch((err) => {
            // Preserve "no live lead", scope refusals (403), and owner-stopped/lookup-unavailable guards: never fall through to deliver to the original target.
            if (err?.status === 403 || err?.code === "OWNER_STOPPED" || err?.code === "TARGET_LOOKUP_UNAVAILABLE" || /is retired and no live/.test(String(err?.message ?? err))) throw err;
          });
          if (res?.redirected) return { redirectedTo: res.targetAgentId ?? res.agentId }; // the sender must learn the message went to the successor
        }
      }
    }
    const body = { text };
    if (isClientMsgId(opts.clientMsgId)) body.clientMsgId = opts.clientMsgId;
    if (opts.images?.length) body.images = opts.images;
    if (opts.activeTurnBehavior) body.activeTurnBehavior = opts.activeTurnBehavior;
    if (opts.owner) {
      body.owner = true;
      if (typeof opts.ownerText === "string") body.ownerText = opts.ownerText;
      if (opts.queueAfterTurn) body.queueAfterTurn = true;
      if (opts.resendOwnerInput) body.resendOwnerInput = opts.resendOwnerInput;
      if (sharedOwnerOrder && ownerResumeSeq > 0) body.ownerActionSeq = ownerResumeSeq;
    }
    else if (opts.owner === false) body.owner = false;
    if (opts.senderId) body.senderId = opts.senderId;
    if (opts.redirectGuard) body.redirectGuard = opts.redirectGuard;
    if (opts.serverPing === true) body.serverPing = true;
    if (validatedGuard) body.compactGuard = validatedGuard;
    if (opts.pilotDelivery) body.pilotDelivery = opts.pilotDelivery;
    if (opts.steerOnly) {
      await assertNotOwnerStopped(id);
      body.steerOnly = true;
      // No revive (an archived worker is not in a turn) and no retry: a steer-only input never brings an agent back.
      return await this.rc.request("POST", `/agents/${encodeURIComponent(id)}/input`, body, as);
    }
    // idea-3484b: a wake while the worktree sweep holds the run lock gets 409 WORKTREE_CLEANUP_BUSY before any write: retried.
    const post = () => retryWorktreeCleanup(() => {
      assertNotSupersededByStop();
      return this.rc.request("POST", `/agents/${encodeURIComponent(id)}/input`, body, as);
    });
    // An agent closed by the server auto-archive path (vs.auto-archived=1 on role=worker, a retired role like former-lead,
    // or an aged lead/Buddy) is archived but resumable: a follow-up brings it back first, because the runner refuses to resume
    // an archived agent. Overlords and manually archived (unmarked) agents are never revived.
    // H3: try post() FIRST so the runner's `scoped('input')` check gates the send before any server-level unarchive runs.
    // Only when the send itself was already allowed (it reached runner.send and threw `not running`) and the target carries
    // the admin-only vs.auto-archived=1 marker does this backend perform that one unarchive as the server.
    const withReviveLock = async (key, fn) => {
      const locks = (this._reviveLocks ??= new Map());
      const prev = locks.get(key) ?? Promise.resolve();
      let release;
      const gate = new Promise((r) => { release = r; });
      const chain = prev.then(() => gate);
      locks.set(key, chain);
      await prev;
      try {
        return await fn();
      } finally {
        release();
        if (locks.get(key) === chain) locks.delete(key);
      }
    };
    const holderRoleOf = (agent) => {
      const r = String(agent?.labels?.role ?? "").trim().toLowerCase();
      if (r === "lead") return "lead";
      if (r === "brainstorm" || r === "buddy") return "brainstorm";
      return "";
    };
    // Recheck the effective runner identity both on entry and after any lock/list
    // waits, immediately before using admin credentials on the caller's behalf.
    const authorizeRevive = async (target, redirect = false) => {
      const caller = "caller" in opts ? opts.caller : this.selfAgentCaller();
      if (caller == null && !opts.redirectGuard) return requireWake(opts);
      let verified;
      try { if (caller) verified = await this.verifyAgent(caller); } catch { /* refuse below */ }
      const origins = wakeFields(opts).wakeOrigins ?? [];
      // Only a freshly verified Painter sending to its own Director may use
      // target-specific authority. A mixed source still needs ordinary authority.
      const paired = verified?.id && verifiedReadOnlySpawnCaller(verified)
        && origins.every(o => o?.id === verified.id && o.profile === verified.profile && o.role === verified.role);
      if (!paired) requireWake(opts);
      if (!verified?.id || verified.id !== caller.id || verifiedReadOnlySpawnCaller(verified, target?.labels)) {
        throw Object.assign(new Error(READ_ONLY_SPAWN_ERROR), { status: 403 });
      }
      if (redirect && !agentMay(verified, "input", { ...target, meta: { labels: target.labels } })) {
        throw new RunnerHttpError(403, `${verified.id} may not redirect input from ${id}`);
      }
      return paired;
    };
    const reviveHolderGuard = async (target, holderRole) => {
      const teams = loadTeamsRegistry();
      const laneOf = (agent) => {
        const idn = resolveAgentIdentity(agent?.labels ?? {}, { cwd: agent?.cwd, teams });
        const team = String((idn.isOrphan ? "" : idn.teamId) || agent?.labels?.team || "").trim().toLowerCase();
        const lane = String(idn.laneId || agent?.labels?.lane || agent?.labels?.lead || "").trim().toLowerCase();
        return { team, lane };
      };
      const mine = laneOf(target);
      const lockKey = `${mine.team}\0${mine.lane}\0${holderRole}`;
      const isBuddy = holderRole === "brainstorm";
      const label = isBuddy ? "Buddy" : "lead";
      const alreadyLiveCode = isBuddy ? "BUDDY_ALREADY_LIVE" : "LEAD_ALREADY_LIVE";
      const loserCode = isBuddy ? "BUDDY_REVIVE_LOSER" : "LEAD_REVIVE_LOSER";
      return await withReviveLock(lockKey, async () => {
        const fresh = (await this.fetchAgent(id)).agent;
        // Target was auto-archived before acquiring the lock; if a concurrent send just unarchived it, retry post().
        if (!fresh?.archivedAt && isLiveAgent(fresh)) return true;
        if (!isAutoArchivedAgent(fresh)) return false;
        const all = await this.listAgents({ filter: { includeArchived: true } });
        const isSameLaneHolder = (x) => {
          if (!x || holderRoleOf(x) !== holderRole) return false;
          if (/^\s*\(old\)/i.test(String(x.title ?? ""))) return false;
          const k = laneOf(x);
          return k.team === mine.team && k.lane === mine.lane;
        };
        const liveSame = all.filter((x) => x.id !== id && isLiveAgent(x) && isSameLaneHolder(x));
        const liveWinner = resolveLeadWinner(liveSame).winner;
        if (liveWinner) {
          const err = new Error(`cannot revive ${id}: ${liveWinner.id} is already the live ${label} for ${mine.team}/${mine.lane}`);
          err.code = alreadyLiveCode;
          await authorizeRevive(liveWinner, true);
          err.winnerId = liveWinner.id;
          throw err;
        }
        const archivedSame = all
          .filter((x) => isAutoArchivedAgent(x) && isSameLaneHolder(x))
          .map((x) => ({ ...x, archivedAt: null, archived: false, status: "idle", lost: false }));
        const autoWinner = resolveLeadWinner(archivedSame).winner;
        if (autoWinner && autoWinner.id !== id) {
          const err = new Error(`cannot revive ${id}: ${autoWinner.id} is the winning ${label} for ${mine.team}/${mine.lane}`);
          err.code = loserCode;
          await authorizeRevive(autoWinner, true);
          err.winnerId = autoWinner.id;
          throw err;
        }
        if (/^\s*\(old\)/i.test(String(fresh.title ?? ""))) return false;
        await authorizeRevive(fresh);
        await this.unarchiveAgent(id, { caller: null, authorizeRevive, ...wakeFields(opts) });
        await this.updateAgent(id, { labels: { "vs.auto-archived": "" } }, { caller: null }).catch(() => {});
        return true;
      });
    };
    const revive = async (a) => {
      // A manually closed worker can point to a replacement, but never wake it in place.
      if (!hasAutoArchiveMarker(a)) {
        if (successorLabel(id, a?.labels)) await this.assertWorkerNotSuperseded(a, authorizeRevive);
        return false;
      }
      const holderRole = holderRoleOf(a);
      if (holderRole) return await reviveHolderGuard(a, holderRole);
      const paired = await authorizeRevive(a);
      await this.unarchiveAgent(id, { caller: null, authorizeRevive, [pairedInputRevive]: paired, ...wakeFields(opts) });
      await this.updateAgent(id, { labels: { "vs.auto-archived": "" } }, { caller: null }).catch(() => {});
      return true;
    };
    // The runner's answer ({ ok, queued, ahead? }) goes back: the compact step (K2a) must know whether its /compact is waiting in the queue.
    const REDIRECT_REVIVE_CODES = new Set(["LEAD_ALREADY_LIVE", "LEAD_REVIVE_LOSER", "BUDDY_ALREADY_LIVE", "BUDDY_REVIVE_LOSER", "WORKER_SUPERSEDED"]);
    const postOrRevive = async (postFn) => {
      assertNotSupersededByStop();
      try {
        return await postFn();
      } catch (err) {
        if (opts.resendOwnerInput || !/not running/.test(String(err?.message ?? err))) throw err;
        assertNotSupersededByStop();
        let revived;
        try {
          const target = (await this.fetchAgent(id)).agent;
          await authorizeRevive(target);
          revived = await revive(target);
        } catch (revErr) {
          const redirectedTo = revErr?.successorId ?? revErr?.winnerId;
          if (REDIRECT_REVIVE_CODES.has(revErr?.code) && redirectedTo && !opts.senderId && !opts.caller && !opts.skipRedirect) {
            if (isAutoWake) await assertNotOwnerStopped(redirectedTo, { redirectedTo });
            try {
              const delivered = await this.sendAgentPrompt(redirectedTo, text, { ...opts, skipRedirect: true });
              return { ...(delivered && typeof delivered === "object" ? delivered : {}), redirectedTo };
            } catch (redirErr) {
              if (isAutoWake && (redirErr?.code === "OWNER_STOPPED" || redirErr?.code === "TARGET_LOOKUP_UNAVAILABLE") && !redirErr.redirectedTo) {
                redirErr.redirectedTo = redirectedTo;
              }
              throw redirErr;
            }
          }
          throw revErr;
        }
        if (!revived) throw err;
        assertNotSupersededByStop();
        return await postFn();
      }
    };
    const resolvePrevOwnerStopped = async () => {
      if (!isOwnerSend || opts.steerOnly) return "";
      const cached = this.live?.known?.get?.(id);
      let prev = String(cached?.labels?.[OWNER_STOPPED_LABEL] ?? "").trim();
      if (!prev && (!cached || this._ownerStoppedIds?.has(id))) {
        const fetched = (await this.fetchAgent(id).catch(() => null))?.agent ?? null;
        prev = String(fetched?.labels?.[OWNER_STOPPED_LABEL] ?? "").trim();
      }
      return prev;
    };
    const isAcceptedResult = (result) =>
      result?.ok !== false && result?.delivered !== false && result?.undelivered !== true && result?.rejected !== true && !result?.redirectedTo;
    const isDeliveredResult = (result) => isAcceptedResult(result) && result?.queued !== true;
    const isConfirmedOwnerDelivery = (result) =>
      isDeliveredResult(result) && (sharedOwnerOrder ? result?.ownerDeliveryConfirmed === true : result?.ownerDeliveryConfirmed !== false);
    const deliverWithStopGuard = async (deliverFn) => {
      assertNotSupersededByStop();
      const result = await deliverFn();
      const latestStopSeq = this._latestOwnerStopSeq?.get(id) ?? 0;
      if (ownerResumeSeq && latestStopSeq > ownerResumeSeq) {
        if (isAcceptedResult(result) && !this._hasLaterOwnerResume(id, latestStopSeq)) {
          try {
            await this.rc.request(
              "POST",
              `/agents/${encodeURIComponent(id)}/cancel`,
              { owner: true, ...(sharedOwnerOrder ? { ownerActionSeq: latestStopSeq } : {}) },
              { ...mergeWakeFields(opts), caller: scopedCaller },
            );
          } catch (cancelErr) {
            if (!/is not running/i.test(String(cancelErr?.message ?? cancelErr))) {
              throw Object.assign(
                new Error(`owner input to ${id} was superseded by newer owner Stop, but corrective cancel failed: ${cancelErr?.message ?? cancelErr}`, { cause: cancelErr }),
                { code: "OWNER_STOP_CANCEL_FAILED", status: 503, supersededByStop: true },
              );
            }
          }
        }
        throw ownerStoppedByNewerStopError();
      }
      // rn-0cb7ae916d6a M1 + rn-04785d96ee6a H1: confirm resume ordering ONLY after actual delivery is confirmed,
      // never on queue acceptance or unqueued-but-unconfirmed (pending receipt) acceptance.
      if (ownerResumeSeq && isConfirmedOwnerDelivery(result)) {
        this._noteOwnerResumeAction(id, ownerResumeSeq);
        this._ownerStoppedIds?.delete(id);
      }
      return result;
    };
    const detachSupersededResumeEntry = () => {
      const existing = this._pendingOwnerResumes?.get(id);
      if (existing && this._hasLaterOwnerStop(id, existing.maxResumeSeq ?? 0)) {
        this._pendingOwnerResumes.delete(id);
        existing.resolve();
        return null;
      }
      return existing ?? null;
    };
    const withOwnerStopCleared = async (deliverFn) => {
      if (!isOwnerSend || opts.steerOnly) return await deliverFn();
      // rn-04785d96ee6a H1: when runner-authoritative shared owner ordering is active, never clear durable
      // vs.owner-stopped ahead of POST /input or on queue/unqueued acceptance. The runner confirms actual
      // delivery in _deliverWithOwnerConfirm / _confirmOrderedOwnerDelivery and clears Stop atomically there.
      if (sharedOwnerOrder) return await deliverWithStopGuard(deliverFn);
      assertNotSupersededByStop();
      this._pendingOwnerResumes ??= new Map();
      while (detachSupersededResumeEntry()?.restoring) {
        await this._pendingOwnerResumes.get(id).promise;
        assertNotSupersededByStop();
      }
      let entry = detachSupersededResumeEntry();
      let createdEntry = false;
      if (!entry) {
        const prevOwnerStopped = await resolvePrevOwnerStopped();
        assertNotSupersededByStop();
        while (detachSupersededResumeEntry()?.restoring) {
          await this._pendingOwnerResumes.get(id).promise;
          assertNotSupersededByStop();
        }
        entry = detachSupersededResumeEntry();
        if (!entry) {
          if (!prevOwnerStopped) return await deliverWithStopGuard(deliverFn);
          let resolve;
          const promise = new Promise((r) => { resolve = r; });
          entry = {
            prevOwnerStopped,
            maxResumeSeq: ownerResumeSeq,
            count: 0,
            anyDelivered: false,
            clearedByEntry: false,
            restoring: false,
            clearPromise: null,
            promise,
            resolve,
          };
          this._pendingOwnerResumes.set(id, entry);
          createdEntry = true;
        }
      }
      if (ownerResumeSeq > (entry.maxResumeSeq ?? 0)) entry.maxResumeSeq = ownerResumeSeq;
      entry.count += 1;
      let settled = false;
      const settleEntry = async (delivered) => {
        if (settled) return;
        settled = true;
        if (delivered) {
          entry.anyDelivered = true;
          if (this._pendingOwnerResumes.get(id) === entry) {
            this._pendingOwnerResumes.delete(id);
          }
          entry.resolve();
        }
        entry.count -= 1;
        if (entry.count <= 0) {
          const shouldRestore = entry.clearedByEntry
            && !entry.anyDelivered
            && !this._hasLaterOwnerResume(id, entry.maxResumeSeq ?? 0);
          if (shouldRestore) {
            entry.restoring = true;
            try {
              const restored = await this.updateLabelsIf(id, {
                labels: { [OWNER_STOPPED_LABEL]: entry.prevOwnerStopped },
                ifLabels: { [OWNER_STOPPED_LABEL]: [""] },
                ...(sharedOwnerOrder && entry.maxResumeSeq > 0 ? { ownerAction: { kind: "restore-stop", seq: entry.maxResumeSeq } } : {}),
              }).catch((e) => {
                console.warn(`[vibesquad] restore owner-stopped ${id}: ${e?.message ?? e}`);
                return null;
              });
              this._syncOwnerOrder(id, restored);
              if (restored?.applied) (this._ownerStoppedIds ??= new Set()).add(id);
            } finally {
              entry.restoring = false;
            }
          }
          if (this._pendingOwnerResumes.get(id) === entry) {
            this._pendingOwnerResumes.delete(id);
          }
          entry.resolve();
        }
      };
      if (createdEntry) {
        entry.clearPromise = this.updateLabelsIf(id, {
          labels: { [OWNER_STOPPED_LABEL]: "" },
          ifLabels: { [OWNER_STOPPED_LABEL]: [entry.prevOwnerStopped] },
          ...(sharedOwnerOrder ? { ownerAction: { kind: "resume", seq: entry.maxResumeSeq } } : {}),
        }).catch((e) => {
          console.warn(`[vibesquad] clear owner-stopped ${id}: ${e?.message ?? e}`);
          return null;
        }).then((cleared) => {
          this._syncOwnerOrder(id, cleared);
          entry.clearedByEntry = Boolean(cleared?.applied);
          if (cleared?.superseded) entry.supersededByStop = true;
          if (entry.clearedByEntry) {
            this._ownerStoppedIds?.delete(id);
            (this._lastOwnerStopClear ??= new Map()).set(id, { seq: entry.maxResumeSeq, prev: entry.prevOwnerStopped });
          } else if (this._pendingOwnerResumes.get(id) === entry) {
            this._pendingOwnerResumes.delete(id);
            entry.resolve();
          }
          return entry.clearedByEntry;
        });
      }
      let delivered = false;
      try {
        if (entry.clearPromise) await entry.clearPromise;
        if (entry.supersededByStop) throw ownerStoppedByNewerStopError();
        const result = await deliverWithStopGuard(deliverFn);
        delivered = isConfirmedOwnerDelivery(result);
        return result;
      } finally {
        await settleEntry(delivered);
      }
    };
    const sendWithRulesRefresh = async () => {
      await assertNotOwnerStopped(id);
      assertNotSupersededByStop();
      const refresh = await this._prepareRulesRefresh(id, text, opts);
      assertNotSupersededByStop();
      const originalDisplayText = typeof body.ownerText === "string" ? body.ownerText : text;
      const bodyToSend = refresh.inject
        ? {
            ...body,
            text: refresh.text,
            ...(opts.owner && typeof body.ownerText !== "string" ? { ownerText: text } : {}),
            displayText: originalDisplayText,
          }
        : body;
      const result = await withOwnerStopCleared(() => postOrRevive(() => retryWorktreeCleanup(() => {
        assertNotSupersededByStop();
        return this.rc.request("POST", `/agents/${encodeURIComponent(id)}/input`, bodyToSend, as);
      })));
      // L1: only stamp vs.rules-hash when the runner accepted delivery to this agent (never on undelivered/dropped/redirected sends).
      const delivered = isAcceptedResult(result);
      if (refresh.inject && delivered) {
        if (refresh.compactSeq !== undefined) {
          const prevInvalidated = this._rulesCompactInvalidatedSeq.get(id);
          if (prevInvalidated === undefined || refresh.compactSeq > prevInvalidated) {
            this._rulesCompactInvalidatedSeq.set(id, refresh.compactSeq);
          }
        }
        try {
          await this.updateAgent(id, { labels: { [RULES_HASH_LABEL]: refresh.hash } }, { caller: null });
          this._rulesHashFallback.delete(id);
        } catch (err) {
          this._rulesHashFallback.set(id, { prevHash: refresh.prevHash, sentHash: refresh.hash, compactSeq: refresh.compactSeq });
          console.warn(`[vibesquad] rules-hash update failed for ${id}: ${err?.message ?? err}`);
        }
      }
      return result;
    };
    if (opts.steerOnly || opts.resendOwnerInput || !shouldRefreshRules({ labels: { role: "lead" } }, text, opts)) {
      await assertNotOwnerStopped(id);
      return await withOwnerStopCleared(() => postOrRevive(post));
    }
    return await this._withRulesRefreshLock(id, sendWithRulesRefresh);
  }

  _syncOwnerOrder(id, meta) {
    if (!meta || typeof meta !== "object") return;
    if (Number.isSafeInteger(meta.seq) && meta.seq > 0) {
      this._ownerActionSeq ??= new Map();
      if (meta.seq > (this._ownerActionSeq.get(id) ?? 0)) this._ownerActionSeq.set(id, meta.seq);
    }
    if (Number.isSafeInteger(meta.latestStopSeq) && meta.latestStopSeq > 0) {
      this._noteOwnerStopAction(id, meta.latestStopSeq);
    }
    if (Number.isSafeInteger(meta.latestResumeSeq) && meta.latestResumeSeq > 0) {
      this._noteOwnerResumeAction(id, meta.latestResumeSeq);
    }
  }

  async _beginOwnerAction(id, kind) {
    if (typeof this.rc?.beginOwnerAction === "function") {
      const minExpectedSeq = Math.max(
        this._ownerActionSeq?.get(id) ?? 0,
        this._latestOwnerStopSeq?.get(id) ?? 0,
        this._latestOwnerResumeSeq?.get(id) ?? 0,
      );
      const res = await this.rc.beginOwnerAction(id, kind);
      if (!res || !Number.isSafeInteger(res.seq) || res.seq <= 0) {
        throw Object.assign(
          new Error(`invalid runner owner-action response for ${id}`),
          { status: 503, code: "OWNER_ORDER_UNAVAILABLE" },
        );
      }
      if (res.seq <= minExpectedSeq) {
        throw Object.assign(
          new Error(`non-monotonic runner owner-action sequence for ${id}: got ${res.seq}, expected > ${minExpectedSeq}`),
          { status: 503, code: "OWNER_ORDER_REGRESSED" },
        );
      }
      this._syncOwnerOrder(id, res);
      return { seq: res.seq, shared: true };
    }
    const localSeq = kind === "stop" ? this._noteOwnerStopAction(id) : this._nextOwnerActionSeq(id);
    return { seq: localSeq, shared: false };
  }

  _nextOwnerActionSeq(id) {
    this._ownerActionSeq ??= new Map();
    const next = (this._ownerActionSeq.get(id) ?? 0) + 1;
    this._ownerActionSeq.set(id, next);
    return next;
  }

  _noteOwnerResumeAction(id, seq = this._nextOwnerActionSeq(id)) {
    this._latestOwnerResumeSeq ??= new Map();
    const prev = this._latestOwnerResumeSeq.get(id) ?? 0;
    if (seq > prev) this._latestOwnerResumeSeq.set(id, seq);
    return seq;
  }

  _noteOwnerStopAction(id, seq = this._nextOwnerActionSeq(id)) {
    this._latestOwnerStopSeq ??= new Map();
    const prev = this._latestOwnerStopSeq.get(id) ?? 0;
    if (seq > prev) this._latestOwnerStopSeq.set(id, seq);
    return seq;
  }

  _hasLaterOwnerResume(id, sinceSeq) {
    return (this._latestOwnerResumeSeq?.get(id) ?? 0) > sinceSeq;
  }

  _hasLaterOwnerStop(id, sinceSeq) {
    return (this._latestOwnerStopSeq?.get(id) ?? 0) > sinceSeq;
  }

  _hasUnconfirmedOwnerResume(id) {
    const entry = this._pendingOwnerResumes?.get(id);
    return Boolean(entry && (entry.count > 0 || entry.restoring) && !entry.anyDelivered);
  }

  waitOwnerResumePending(id) {
    const entry = this._pendingOwnerResumes?.get(id);
    return entry && !entry.anyDelivered ? entry.promise : Promise.resolve();
  }

  _rulesRefreshEnabled() {
    return typeof this.rulesRenderer === "function" || !this.hooksState.off;
  }

  async _withRulesRefreshLock(id, fn) {
    const prevLock = this._rulesRefreshLocks.get(id) ?? Promise.resolve();
    let releaseLock;
    const gate = new Promise((r) => { releaseLock = r; });
    const chain = prevLock.then(() => gate);
    this._rulesRefreshLocks.set(id, chain);
    await prevLock;
    try {
      return await fn();
    } finally {
      releaseLock();
      if (this._rulesRefreshLocks.get(id) === chain) this._rulesRefreshLocks.delete(id);
    }
  }

  _noteCompactSeen(id, e) {
    if (!id || e?.type !== "compacted" || !Number.isInteger(e.seq)) return;
    const prevSeen = this._rulesCompactSeenSeq.get(id);
    if (prevSeen === undefined || e.seq > prevSeen) this._rulesCompactSeenSeq.set(id, e.seq);
  }

  _withCompactionRulesInvalidation(id, labels) {
    if (!this._rulesRefreshEnabled() || !labels || typeof labels !== "object") return labels;
    if (!Object.prototype.hasOwnProperty.call(labels, COMPACTED_AT)) return labels;
    const nextCompactedAt = String(labels[COMPACTED_AT] ?? "").trim();
    if (!nextCompactedAt || Object.prototype.hasOwnProperty.call(labels, RULES_HASH_LABEL)) return labels;
    const seenSeq = this._rulesCompactSeenSeq.get(id);
    const invalidatedSeq = this._rulesCompactInvalidatedSeq.get(id);
    if (seenSeq !== undefined && invalidatedSeq !== undefined && seenSeq <= invalidatedSeq) return labels;
    return { ...labels, [RULES_HASH_LABEL]: "" };
  }

  async _invalidateRulesForCompaction(id, seq) {
    if (!this._rulesRefreshEnabled()) return;
    const known = this.live?.known?.get?.(id);
    if (known && !shouldRefreshRulesForRole({ role: known.labels?.role ?? known.role, profile: known.labels?.profile ?? known.profile, labels: known.labels ?? {} })) {
      return;
    }
    await this._withRulesRefreshLock(id, async () => {
      const invalidated = this._rulesCompactInvalidatedSeq.get(id);
      if (Number.isInteger(seq) && invalidated !== undefined && seq <= invalidated) return;
      try {
        await this.rc.request("POST", `/agents/${encodeURIComponent(id)}/meta`, { labels: { [RULES_HASH_LABEL]: "" } });
        this._rulesHashFallback.delete(id);
        if (Number.isInteger(seq)) this._rulesCompactInvalidatedSeq.set(id, seq);
      } catch (err) {
        console.warn(`[vibesquad] rules-hash compaction clear failed for ${id}: ${err?.message ?? err}`);
      }
    });
  }

  /**
   * idea-3938: check whether `id`'s stamped `vs.rules-hash` differs from the current rendered shared-rules block
   * or a compaction happened since the last refresh.
   * Fail open if the agent or renderer is unavailable; never injects into Review/Pre-check/slash/steer-only sends.
   */
  async _prepareRulesRefresh(id, text, opts = {}) {
    if (opts.steerOnly || opts.resendOwnerInput) return { inject: false, text };
    if (!this._rulesRefreshEnabled()) return { inject: false, text };
    let agent;
    try {
      agent = (await this.fetchAgent(id))?.agent;
    } catch {
      return { inject: false, text };
    }
    if (!shouldRefreshRules(agent, text, opts)) return { inject: false, text };
    let currentBlock = "";
    try {
      if (typeof this.rulesRenderer === "function") {
        currentBlock = String(await this.rulesRenderer(agent) ?? "");
      } else {
        promptModule ??= await import("../hooks/agent-duties.ts");
        if (typeof promptModule?.renderSharedRulesForAgent !== "function") return { inject: false, text };
        currentBlock = String(promptModule.renderSharedRulesForAgent(agent) ?? "");
      }
    } catch {
      return { inject: false, text };
    }
    if (!currentBlock.trim()) return { inject: false, text };
    const currentHash = hashRulesBlock(currentBlock);
    const labels = agent.labels && typeof agent.labels === "object" ? agent.labels : {};
    const hasRulesHash = Object.prototype.hasOwnProperty.call(labels, RULES_HASH_LABEL);
    const stampedHash = String(labels[RULES_HASH_LABEL] ?? "").trim();
    const compactSeq = this._rulesCompactSeenSeq.get(id);
    const invalidatedSeq = this._rulesCompactInvalidatedSeq.get(id);
    const compactPending = compactSeq !== undefined && (invalidatedSeq === undefined || compactSeq > invalidatedSeq);
    // Unstamped agents with VS role labels (e.g. live leads/buddies/workers spawned before vs.rules-hash existed)
    // count as stale so they refresh once and get stamped on delivery. Unhooked/test agents without VS role labels
    // keep skipping unless a compaction happened.
    const hasRefreshableRoleLabel = shouldRefreshRulesForRole({
      role: labels.role,
      profile: labels.profile ?? agent.profile,
      labels,
    });
    if (!hasRulesHash && !compactPending && !hasRefreshableRoleLabel) {
      return { inject: false, text };
    }
    if (!compactPending && stampedHash === currentHash) {
      this._rulesHashFallback.delete(id);
      return { inject: false, text };
    }
    const fb = this._rulesHashFallback.get(id);
    if (fb && fb.prevHash === stampedHash && fb.sentHash === currentHash && fb.compactSeq === compactSeq) {
      return { inject: false, text };
    }
    return {
      inject: true,
      hash: currentHash,
      prevHash: stampedHash,
      compactSeq,
      text: prependRulesRefreshNote(text, currentBlock),
    };
  }

  /**
   * idea-308: the raw events a `before` page needs, without reading the log to its end. Rows below the cursor can change from
   * later events in two ways: a reply absorbs later output until a barrier row (input / tool call / error) at or past the
   * cursor, and a tool call below the cursor resolves at a later tool result. So: a bounded window [before - w, before + ext)
   * that grows until it holds such a barrier (or the log end), plus every later tool event (a small, runner-filtered read).
   */
  async _beforeWindow(path, before, w, get = (p) => this.rc.request("GET", p)) {
    const start = Math.max(0, before - w);
    for (let ext = 400; ; ext *= 4) {
      const until = before + ext;
      const r = await get(`${path}?after=${start}&until=${until}`);
      const complete = r.total == null || r.total <= until; // an older runner ignores until and sent the whole tail
      if (!complete && !toTimeline(r.events).some((e) => e.seqStart >= before && e.item.type !== "assistant_message" && e.item.type !== "reasoning")) continue;
      if (complete) return r;
      const t = await get(`${path}?after=${until}&types=tool`);
      return { ...r, events: [...r.events, ...t.events] };
    }
  }

  /**
   * @Dra M3b fix5 H1: the one server-side reader of runner timelines. A mock seat's transcript is owner-only
   * (runner/seat-transcript.mjs), so every page of a seat is stubbed (redactSeatTimeline) unless the caller passes
   * opts.seatOwner === SEAT_OWNER_READ (only server/mock-seat.mjs and the owner runner route do). A seat is known from the
   * runner's `seat: true` on any timeline response (its own fold, every caller) or from the last known labelled record.
   */
  async fetchAgentTimeline(id, opts = {}) {
    let seat = false;
    const get = async (p) => {
      const r = await this.rc.request("GET", p);
      if (r?.seat === true || r?.redacted === true) seat = true;
      return r;
    };
    const page = await this._timelinePage(id, opts, get);
    if (opts.seatOwner === SEAT_OWNER_READ) return page;
    return seat || isSeatTranscript(this.live?.known?.get?.(id)) ? redactSeatTimeline(page) : page;
  }

  async _timelinePage(id, opts, get) {
    const path = `/agents/${encodeURIComponent(id)}/timeline`;
    const before = opts.direction === "before" && opts.cursor ? opts.cursor.seq : null;
    const limit = Number(opts.limit) > 0 ? Number(opts.limit) : 0;
    // The newest row can be a thought while the reply it belongs to grew in an earlier row, so change-detection
    // (runnerBridge poll) reads the highest seq across all rows, not the last row's.
    const finish = (entries, lastSeq) => {
      if (before != null) entries = entries.filter((e) => e.seqStart < before);
      const n = limit || entries.length;
      lastSeq ??= entries.reduce((m, e) => Math.max(m, e.seqEnd ?? -1), -1);
      const hasOlder = entries.length > n;
      entries = entries.slice(-n);
      const first = entries[0];
      return { entries, hasOlder, lastSeq, startCursor: first ? { epoch: "runner", seq: first.seqStart } : null };
    };
    if (!limit) return finish(toTimeline((await get(path)).events));
    // idea-308: a windowed read (tail, or a window below the cursor) instead of the whole log; grow x4 until it settles.
    for (let w = Math.max(limit * 4, 400); ; w *= 4) {
      const r = before == null ? await get(`${path}?tail=${w}`) : await this._beforeWindow(path, before, w, get);
      const from = r.from ?? (before == null ? 0 : Math.max(0, before - w));
      const entries = toTimeline(r.events, { windowStart: from });
      if (from <= 0) return finish(entries); // the window holds the whole log: exactly the full read
      // Rows from the first barrier (anything but an assistant reply / thought) on are what a full read would build: nothing
      // joins across a barrier, so the cut-off head of the window cannot change them.
      const b = entries.findIndex((e) => e.item.type !== "assistant_message" && e.item.type !== "reasoning");
      if (b < 0) continue;
      // Only a full turn-ending event (isCleanTurnBoundary: excludes status: "lost", which carries lostOwner into a following
      // resume turn, and status: "parked", which may hold an owed prompt on older runners) resets all ownership state.
      // A queued owner input consumed after it but logged before the window is unknown too; an inputs-consumed with no upTo
      // consumes all queued (the full rebuild's rule). Also regrow if an ownTurn input sits before the boundary and a later
      // inputs-consumed covers it, because the window could not tell whether a turn was already open at that input (idea-2842).
      const found = findCleanTurnBoundary(r.events);
      if (!found) continue;
      const { boundary, index: boundaryIdx, knownNotQueued } = found;
      if (boundary.type === "turn_done" && !knownNotQueued) {
        // A status: "queued" before this window could survive turn_done and turn a later untagged park into an owed park.
        let unresetUntaggedPark = false;
        for (let i = boundaryIdx + 1; i < r.events.length; i++) {
          const e = r.events[i];
          if (e.type === "exit" || (e.type === "status" && e.status !== "queued" && e.status !== "parked")) break;
          if (e.type === "status" && e.status === "parked" && e.queued !== true) { unresetUntaggedPark = true; break; }
        }
        if (unresetUntaggedPark) continue;
      }
      let earlyOwnSeq = Infinity;
      let hasUnsafeEarlyOwn = false;
      for (const e of r.events) {
        if (e.type === "input" && e.ownTurn === true && e.seq < boundary.seq) {
          if (Number.isSafeInteger(e.seq)) earlyOwnSeq = Math.min(earlyOwnSeq, e.seq);
          else hasUnsafeEarlyOwn = true;
        }
      }
      if (r.events.some((e) => e.type === "inputs-consumed" && e.seq > boundary.seq && (!Number.isSafeInteger(e.upTo) || e.upTo < from || hasUnsafeEarlyOwn || e.upTo >= earlyOwnSeq))) continue;
      const cand = entries.slice(b).filter((e) => e.seqStart >= boundary.seq && (before == null || e.seqStart < before));
      if (cand.length <= limit) continue; // may still have older rows (hasOlder / startCursor need one more)
      if (boundary.type === "turn_done") {
        const firstCandSeq = cand[0].seqStart;
        const hasReducerResetBeforeCand = r.events.some(
          (e) => e.seq >= boundary.seq && e.seq <= firstCandSeq && (e.type === "exit" || (e.type === "status" && e.status === "idle")),
        );
        if (!hasReducerResetBeforeCand && hasPossibleCompletion(r.events, firstCandSeq)) continue;
      }
      // A tool result whose call sits before the window still counts toward lastSeq.
      const calls = new Set(r.events.filter((e) => e.type === "tool" && e.phase === "call").map((e) => e.id));
      let lastSeq = -1;
      for (const e of entries) if (before == null || e.seqStart < before) lastSeq = Math.max(lastSeq, e.seqEnd ?? -1);
      for (const e of r.events) if (e.type === "tool" && e.phase !== "call" && !calls.has(e.id)) lastSeq = Math.max(lastSeq, e.seq);
      return { ...finish(cand, lastSeq), hasOlder: true };
    }
  }

  async getAgentTimeline(id) {
    return (await this.fetchAgentTimeline(id)).entries;
  }

  async cancelAgent(id, opts = {}) {
    const caller = opts.caller !== undefined ? opts.caller : (this.selfAgentCaller?.() ?? null);
    if (!caller) requireWake(opts);
    const isOwnerStop = opts.owner === true || caller?.kind === "owner";
    const ownerOrAdmin = !caller || caller.kind === "owner" || caller.kind === "admin";
    let stopSeq = 0;
    let sharedOwnerOrder = false;
    let beginOrderErr = null;
    const ensureOwnerStopOrder = async () => {
      if (!isOwnerStop || stopSeq > 0) return true;
      try {
        const order = await this._beginOwnerAction(id, "stop");
        stopSeq = order.seq;
        sharedOwnerOrder = order.shared;
        beginOrderErr = null;
        return true;
      } catch (err) {
        beginOrderErr = err;
        return false;
      }
    };
    if (isOwnerStop) await ensureOwnerStopOrder();
    const stopStamp = isOwnerStop ? new Date().toISOString() : "";

    const isNonRetryablePersistErr = (err) => {
      const status = Number(err?.status ?? 0);
      if (status === 400 || status === 401 || status === 403 || status === 404) return true;
      return /no such agent/i.test(String(err?.message ?? ""));
    };
    const isNonArchivedLead = (a) =>
      Boolean(a && !a.archivedAt && effectiveAgentRole({ labels: a.labels ?? {} }) === "lead");

    let agent = null;
    let ownerStopRecorded = false;
    let confirmedNonLead = false;
    let supersededByLaterOwnerAction = false;
    let sawPrevStopped = "";
    let lastRunnerClear = null;
    let lastPersistErr = beginOrderErr;

    const persistOwnerStop = async ({ maxAttempts, retryDelayMs, stopOnTransportError }) => {
      let lastWasTransportErr = false;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (stopSeq === 0) {
          const ok = await ensureOwnerStopOrder();
          if (!ok) {
            lastPersistErr = beginOrderErr;
            lastWasTransportErr = true;
            if (stopOnTransportError || isNonRetryablePersistErr(beginOrderErr)) return;
            continue;
          }
        }
        if (stopSeq > 0 && this._hasLaterOwnerResume(id, stopSeq)) {
          supersededByLaterOwnerAction = true;
          return;
        }
        if (attempt > 0 && lastWasTransportErr && retryDelayMs > 0) {
          await delay(retryDelayMs);
          if (stopSeq > 0 && this._hasLaterOwnerResume(id, stopSeq)) {
            supersededByLaterOwnerAction = true;
            return;
          }
        }
        lastWasTransportErr = false;
        let current = null;
        try {
          current = (await this.fetchAgent(id))?.agent ?? null;
          agent = current;
        } catch (err) {
          lastPersistErr = err;
          lastWasTransportErr = true;
          console.warn(`[vibesquad] cancel lead fetch ${id}: ${err?.message ?? err}`);
          if (stopOnTransportError || isNonRetryablePersistErr(err)) return;
          continue;
        }
        if (!isNonArchivedLead(current)) {
          confirmedNonLead = true;
          return;
        }
        const currentStopped = String(current.labels?.[OWNER_STOPPED_LABEL] ?? "").trim();
        if (sawPrevStopped && !currentStopped) {
          const lastClear = lastRunnerClear ?? this._lastOwnerStopClear?.get(id);
          const clearedByEarlierResume = Boolean(
            lastClear && lastClear.prev === sawPrevStopped && lastClear.seq < stopSeq
          );
          if (!clearedByEarlierResume) {
            // A concurrent owner resume cleared the previously observed Stop marker; never clobber it.
            supersededByLaterOwnerAction = true;
            return;
          }
        }
        const newerStopAlreadyLanded = Boolean(currentStopped && sawPrevStopped !== currentStopped && (attempt > 0 || !stopOnTransportError));
        if (!sawPrevStopped && currentStopped) sawPrevStopped = currentStopped;
        if (stopSeq > 0 && this._hasLaterOwnerResume(id, stopSeq)) {
          supersededByLaterOwnerAction = true;
          return;
        }
        const currentRetryAt = String(current.labels?.["handoff-capped-retry-at"] ?? "").trim();
        if (newerStopAlreadyLanded && !currentRetryAt) {
          (this._ownerStoppedIds ??= new Set()).add(id);
          ownerStopRecorded = true;
          return;
        }
        // Clear any pending capped-retry intent atomically with vs.owner-stopped without gating on
        // handoff-capped-retry-* values so concurrent retry label churn cannot cause Stop loss.
        const patch = {
          ...(newerStopAlreadyLanded ? {} : { [OWNER_STOPPED_LABEL]: stopStamp }),
          "handoff-capped-retry-at": "",
          "handoff-capped-retry-count": "",
          "handoff-capped-retry-next": "",
        };
        let applied = null;
        try {
          applied = await this.updateLabelsIf(id, {
            labels: patch,
            ifLabels: { [OWNER_STOPPED_LABEL]: [currentStopped] },
            ifArchived: false,
            ...(sharedOwnerOrder ? { ownerAction: { kind: "stop", seq: stopSeq } } : {}),
          });
        } catch (err) {
          lastPersistErr = err;
          lastWasTransportErr = true;
          console.warn(`[vibesquad] cancel lead stop/retry update ${id}: ${err?.message ?? err}`);
          if (stopOnTransportError || isNonRetryablePersistErr(err)) return;
          continue;
        }
        this._syncOwnerOrder(id, applied);
        if (applied?.lastClear) lastRunnerClear = applied.lastClear;
        if (applied?.superseded) {
          supersededByLaterOwnerAction = true;
          return;
        }
        if (applied?.applied) {
          (this._ownerStoppedIds ??= new Set()).add(id);
          ownerStopRecorded = true;
          return;
        }
        lastPersistErr = null;
      }
    };

    // M1 / L1 / L3: for an explicit owner Stop on a non-archived lead, durably record vs.owner-stopped
    // (and atomically clear any pending capped-retry intent) BEFORE cancelling the turn so there is no
    // race window where the lead goes idle or mid-spawn automation proceeds before the stop marker lands.
    // Agent callers never enter this branch and always hit the runner's scoped cancel check first.
    if (isOwnerStop) {
      const preMax = Math.max(1, Number(this.ownerStopPreCancelAttempts ?? 3));
      await persistOwnerStop({ maxAttempts: preMax, retryDelayMs: 0, stopOnTransportError: true });
      // L1 (rn-3a9547136e68): if a later owner resume started (or was detected) while persisting Stop,
      // never send a delayed /cancel that would kill the newer resumed turn.
      if (supersededByLaterOwnerAction || (stopSeq > 0 && this._hasLaterOwnerResume(id, stopSeq))) {
        return;
      }
    } else {
      agent = (await this.fetchAgent(id).catch(() => null))?.agent ?? null;
    }

    let cancelErr = null;
    let cancelRes = null;
    try {
      const cancelBody = isOwnerStop
        ? { owner: true, ...(sharedOwnerOrder && stopSeq > 0 ? { ownerActionSeq: stopSeq } : {}) }
        : {};
      cancelRes = await this.rc.request("POST", `/agents/${encodeURIComponent(id)}/cancel`, cancelBody, { ...mergeWakeFields(opts), caller });
    } catch (err) {
      cancelErr = err;
    }
    if (cancelRes?.superseded) {
      supersededByLaterOwnerAction = true;
    }
    const notRunning = Boolean(cancelErr && /is not running/i.test(String(cancelErr.message ?? "")));

    // If pre-cancel persistence could not complete (e.g. transient initial fetch/update failure),
    // preserve immediate /cancel above and perform bounded post-cancel persistence recovery.
    if (isOwnerStop && !ownerStopRecorded && !confirmedNonLead && !supersededByLaterOwnerAction && (!cancelErr || notRunning)) {
      const postMax = Math.max(1, Number(this.ownerStopPostCancelAttempts ?? 3));
      const retryDelayMs = Math.max(0, Number(this.ownerStopRetryDelayMs ?? 25));
      await persistOwnerStop({ maxAttempts: postMax, retryDelayMs, stopOnTransportError: false });
    }

    if (isOwnerStop && !ownerStopRecorded && !confirmedNonLead && !supersededByLaterOwnerAction && !(stopSeq > 0 && this._hasLaterOwnerResume(id, stopSeq)) && (!cancelErr || notRunning)) {
      const detail = lastPersistErr?.message ?? "compare-and-set did not apply";
      const err = new Error(
        cancelErr
          ? `failed to persist ${OWNER_STOPPED_LABEL} for ${id}: ${detail}`
          : `cancelled ${id}, but failed to persist ${OWNER_STOPPED_LABEL}: ${detail}`,
        lastPersistErr ? { cause: lastPersistErr } : undefined,
      );
      err.code = "OWNER_STOP_PERSIST_FAILED";
      err.status = 503;
      err.cancelled = !cancelErr;
      err.notRunning = notRunning;
      throw err;
    }

    if (notRunning && (ownerStopRecorded || supersededByLaterOwnerAction)) return;
    const retryAt = String(agent?.labels?.["handoff-capped-retry-at"] ?? "").trim();
    if (!ownerStopRecorded && !supersededByLaterOwnerAction && retryAt) {
      // L1: explicit stop of an agent with pending durable capped-retry intent cancels the intent across restarts.
      // Only clear when the runner accepted the cancel, OR when the lead simply wasn't running (closed/error
      // waiting on retry) and an owner/admin initiated the stop (never bypass runner-side agent scope checks).
      if (!cancelErr || (notRunning && ownerOrAdmin)) {
        const clearPatch = {
          "handoff-capped-retry-at": "",
          "handoff-capped-retry-count": "",
          "handoff-capped-retry-next": "",
        };
        const cleared = await this.updateLabelsIf(id, {
          labels: clearPatch,
          ifLabels: {
            "handoff-capped-retry-at": [retryAt],
            "handoff-capped-retry-count": [String(agent?.labels?.["handoff-capped-retry-count"] ?? "").trim()],
            "handoff-capped-retry-next": [String(agent?.labels?.["handoff-capped-retry-next"] ?? "").trim()],
          },
        }).catch((e) => {
          console.warn(`[vibesquad] cancel capped-retry clear ${id}: ${e?.message ?? e}`);
          return null;
        });
        if (notRunning && cleared?.applied) return;
      }
    }
    if (cancelErr) throw cancelErr;
  }

  /** idea-230: kill an idle agent's held background shells (runner POST stop-background); { stopped: [{pid,name,cmd}] }. */
  async stopBackground(id, opts = {}) {
    const caller = opts.caller !== undefined ? opts.caller : (this.selfAgentCaller?.() ?? null);
    if (!caller) requireWake(opts);
    const r = await this.rc.request("POST", `/agents/${encodeURIComponent(id)}/stop-background`, {}, { ...mergeWakeFields(opts), caller });
    return { stopped: Array.isArray(r?.stopped) ? r.stopped : [] };
  }

  async archiveAgent(id, opts = {}) {
    const caller = opts.caller !== undefined ? opts.caller : (this.selfAgentCaller?.() ?? null);
    if (!caller) requireWake(opts);
    const agent = (await this.fetchAgent(id).catch(() => null))?.agent;
    const lane = agent?.labels?.lane;
    const hasGuard = opts.ifTurns !== undefined || opts.ifLastSeq !== undefined || opts.autoArchived !== undefined;
    const body = hasGuard
      ? {
          ...(opts.ifTurns !== undefined ? { ifTurns: opts.ifTurns } : {}),
          ...(opts.ifLastSeq !== undefined ? { ifLastSeq: opts.ifLastSeq } : {}),
          ...(opts.autoArchived !== undefined ? { autoArchived: opts.autoArchived } : {}),
        }
      : {};
    const r = await this.rc.request("POST", `/agents/${encodeURIComponent(id)}/archive`, body, { ...mergeWakeFields(opts), caller });
    if (r?.applied === false) return { archivedAt: null, applied: false };
    // Older runners ignore `autoArchived` and omit `applied`; keep the marker best-effort so auto-archived workers stay revivable.
    if (opts.autoArchived === true && r?.applied === undefined) {
      await this.updateAgent(id, { labels: { "vs.auto-archived": "1" } }, { caller: null }).catch(() => {});
    }
    // idea-2821: an archived agent keeps no token-flag needs-you card. Server-side compare-and-clear (no caller): the runner
    // clears only if the label is still token-flag text when it writes, so an owner ask set since the snapshot above survives,
    // and only while the agent is still archived (an unarchive since keeps its labels). Best effort, never blocks the archive.
    for (const op of tokenFlagClearOps(agent, { retiredPin: { ifArchived: true } })) {
      await this.updateLabelsIf(id, op).catch((e) => console.warn(`[vibesquad] archive token-flag clear ${id}: ${e?.message ?? e}`));
    }
    await this.deleteHeartbeat(id).catch(() => {}); // an archived agent's self-heartbeats would otherwise fire at it forever
    await this.refreshLaneWhosHere(lane);
    return { archivedAt: new Date().toISOString(), ...(r?.applied !== undefined ? { applied: r.applied } : {}) };
  }

  /** Compare-and-archive wrapper: archives only if runner-side turns/lastSeq still match and no prompt/turn is active/queued. */
  async archiveAgentIf(id, opts = {}) {
    return this.archiveAgent(id, opts);
  }

  async assertWorkerNotSuperseded(target, authorizeRevive) {
    if (!scopedWorker(target)) return authorizeRevive?.(target);
    const { id, labels } = target;
    const next = successorLabel(id, labels);
    const all = await this.listAgents({ filter: { includeArchived: true } }).catch((cause) => {
      throw new Error(`cannot revive ${id}: could not check for a successor`, { cause });
    });
    // Older records can carry caller-written edges. Require both endpoints in the
    // same worker scope, even when the predecessor already names its replacement.
    const eligible = (x) => x?.id && x.id !== id && scopedWorker(x) &&
      x.labels.team === labels.team && (x.labels.lane || x.labels.team) === (labels.lane || labels.team);
    // The replacement can appear before the predecessor's backlink is stamped.
    const successor = (next && all.find(x => x?.id === next && eligible(x))) ||
      all.find(x => eligible(x) && String(x.labels?.respawnOf ?? "").trim() === id);
    // Recheck after the roster read, against the actual destination before disclosing a redirect.
    if (authorizeRevive) await authorizeRevive(successor ?? target, Boolean(successor));
    if (successor) throw workerSuperseded(id, successor.id);
  }

  /** Brings an archived agent back to the roster as it was (closed/idle history, no resume). A superseded agent requires force: true (owner/admin only; ignored for agent callers). */
  async unarchiveAgent(id, opts = {}) {
    if (!opts[pairedInputRevive]) requireWake(opts);
    await retryWorktreeCleanup(async () => {
      const self = this.selfAgentCaller();
      const caller = opts.caller !== undefined ? opts.caller : self;
      const force = opts.force === true && caller == null && self == null;
      if (!force) {
        // Match runner scoped() before exposing successor information. Verify first so
        // even a missing target cannot be distinguished with a revoked token.
        const verified = caller != null
          ? await this.rc.request("GET", "/verify-agent", undefined, { caller })
          : null;
        const target = await this.rc.request("GET", `/agents/${encodeURIComponent(id)}`);
        if (caller != null && !agentMay(verified, "unarchive", target)) {
          throw new RunnerHttpError(403, `${verified?.id} may not unarchive ${id}`);
        }
        await this.assertWorkerNotSuperseded(toAgent(target), opts.authorizeRevive);
      }
      if (!opts[pairedInputRevive]) requireWake(opts);
      return this.rc.request(
        "POST",
        `/agents/${encodeURIComponent(id)}/unarchive`,
        {},
        { ...mergeWakeFields(opts), caller },
      );
    });
    await this.refreshLaneWhosHere((await this.fetchAgent(id).catch(() => null))?.agent.labels?.lane);
    return { archivedAt: null };
  }

  /**
   * idea-2821 compare-and-set (server-side cleanup only, no caller): the runner applies `labels` only if each `ifLabels[key]`
   * list holds that label's current trimmed value (and, with `ifArchived` / `ifClosed`, the archived / closed-for-good state
   * matches), in the same step as the
   * write. Resolves { applied }. A runner without the route answers 404 and nothing is written.
   */
  async updateLabelsIf(id, { labels, ifLabels, ifArchived, ifClosed, ownerAction } = {}) {
    const nextLabels = typeof this._withCompactionRulesInvalidation === "function"
      ? this._withCompactionRulesInvalidation(id, labels)
      : labels;
    const r = await this.rc.request("POST", `/agents/${encodeURIComponent(id)}/labels-if`, {
      labels: nextLabels,
      ifLabels,
      ...(ifArchived !== undefined ? { ifArchived } : {}),
      ...(ifClosed !== undefined ? { ifClosed } : {}),
      ...(ownerAction !== undefined ? { ownerAction } : {}),
    });
    if (nextLabels !== labels && r?.applied === true) this._rulesHashFallback?.delete?.(id);
    return {
      applied: r?.applied === true,
      ...(r?.superseded ? { superseded: true } : {}),
      ...(Number.isSafeInteger(r?.seq) ? { seq: r.seq } : {}),
      ...(Number.isSafeInteger(r?.latestStopSeq) ? { latestStopSeq: r.latestStopSeq } : {}),
      ...(Number.isSafeInteger(r?.latestResumeSeq) ? { latestResumeSeq: r.latestResumeSeq } : {}),
      ...(r?.lastClear ? { lastClear: r.lastClear } : {}),
    };
  }

  /** opts.caller: an agent caller may not set protected keys (role/lane/team/ord/profile, digestFor, vs.parent, ...): 403 before any request. */
  async updateAgent(id, { name, labels } = {}, opts = {}) {
    const patch = {};
    if (name) patch.title = name;
    if (labels) {
      patch.labels = {};
      for (const [k, v] of Object.entries(labels)) {
        if (FIRST_CLASS.includes(k)) patch[k] = v;
        else patch.labels[k] = String(v);
      }
    }
    if (opts.caller?.id) {
      const hit = protectedMetaIn(patch);
      if (hit) throw new RunnerHttpError(403, `an agent may not set ${hit.join(", ")} (admin only)`);
    }
    let invalidatedRules = false;
    if (!opts.caller?.id && patch.labels && typeof this._withCompactionRulesInvalidation === "function") {
      const nextLabels = this._withCompactionRulesInvalidation(id, patch.labels);
      if (nextLabels !== patch.labels) {
        patch.labels = nextLabels;
        invalidatedRules = true;
      }
    }
    // role / lane changes (a Lead or Buddy retiring to former-*) change who is listed
    const mayMove = patch.role !== undefined || patch.lane !== undefined || patch.labels?.role !== undefined;
    // Callers often re-send the full label set with role/lane unchanged (a lead handoff re-points every open worker this
    // way): only a write that changes what Who's here reads pays for the full-roster re-read (unit-loop-stall: repoint 41s).
    const before = mayMove ? whosHereKey((await this.fetchAgent(id).catch(() => null))?.agent) : null;
    await this.rc.request("POST", `/agents/${encodeURIComponent(id)}/meta`, patch, asCaller(opts));
    if (invalidatedRules) this._rulesHashFallback?.delete?.(id);
    if (mayMove) {
      const after = (await this.fetchAgent(id).catch(() => null))?.agent;
      if (before === null || before !== whosHereKey(after)) await this.refreshLaneWhosHere(after?.labels?.lane);
    }
  }

  /**
   * Live model / mode / thinking change: a meta patch the runner folds into the NEXT turn's process args (process per turn).
   * Resolves { appliesFrom: "next-turn", busy } (busy = a turn is running now and keeps its old settings); the runner
   * rejects values the provider cannot take (400 -> thrown here with its message).
   */
  async setAgentConfig(id, { model, modeId, thinkingOptionId, source } = {}, opts = {}) {
    const body = {};
    if (typeof source === "string" && source) body.source = source; // idea-2850: who asked; the runner defaults it to "unknown"
    if (model !== undefined) body.model = model;
    if (modeId !== undefined) body.modeId = modeId;
    if (thinkingOptionId !== undefined) body.thinkingOptionId = thinkingOptionId;
    const r = await this.rc.request("POST", `/agents/${encodeURIComponent(id)}/config`, body, asCaller(opts));
    return { appliesFrom: r?.appliesFrom ?? "next-turn", busy: !!r?.busy };
  }

  /** Reopens a closed agent in place when the runner can resume it (lost or parked with a saved session): same id, same history. */
  async refreshAgent(id, opts = {}) {
    requireWake(opts);
    const isOwnerResume = opts.owner === true || opts.caller?.kind === "owner";
    let ownerResumeSeq = 0;
    let sharedOwnerOrder = false;
    if (isOwnerResume) {
      const order = await this._beginOwnerAction(id, "resume");
      ownerResumeSeq = order.seq;
      sharedOwnerOrder = order.shared;
    }
    const agent = (await this.fetchAgent(id)).agent;
    const prevStopped = String(agent?.labels?.[OWNER_STOPPED_LABEL] ?? "").trim();
    if (agent.status !== "closed" || agent.archivedAt) {
      if (isOwnerResume && prevStopped && !agent.archivedAt && !this._hasLaterOwnerStop(id, ownerResumeSeq)) {
        const cleared = await this.updateLabelsIf(id, {
          labels: { [OWNER_STOPPED_LABEL]: "" },
          ifLabels: { [OWNER_STOPPED_LABEL]: [prevStopped] },
          ...(sharedOwnerOrder ? { ownerAction: { kind: "resume", seq: ownerResumeSeq, confirm: true } } : {}),
        }).catch((e) => {
          console.warn(`[vibesquad] resume clear owner-stopped ${id}: ${e?.message ?? e}`);
          return null;
        });
        this._syncOwnerOrder(id, cleared);
        if (cleared?.applied) {
          this._noteOwnerResumeAction(id, ownerResumeSeq);
          this._ownerStoppedIds?.delete(id);
          return (await this.fetchAgent(id)).agent;
        }
      }
      return agent;
    }
    if (ownerResumeSeq && this._hasLaterOwnerStop(id, ownerResumeSeq)) {
      return agent;
    }
    let resumeRes = null;
    try {
      const resumeBody = sharedOwnerOrder && ownerResumeSeq > 0 ? { ownerActionSeq: ownerResumeSeq } : {};
      resumeRes = await retryWorktreeCleanup(() => this.rc.request("POST", `/agents/${encodeURIComponent(id)}/resume`, resumeBody, asCaller(opts)), this.busyRetryMs); // idea-3484b
    } catch (err) {
      // idea-3525 (Bug176 M1): the worktree sweep still holding the lock after the retry budget is retryable (503), never
      // "not resumable": the agent may well be resumable, and a caller reading 409 would replace a resumable Buddy.
      if (isWorktreeCleanupBusy(err)) throw Object.assign(new RunnerHttpError(503, WORKTREE_CLEANUP_BUSY), { code: "WORKTREE_CLEANUP_BUSY" });
      if (err?.status === 409) return agent; // not resumable (exited, no session) or superseded by newer Stop
      throw err; // runner down / agent cap / IPC failure: surface it, don't replace a resumable Buddy
    }
    this._syncOwnerOrder(id, resumeRes);
    if (ownerResumeSeq && !this._hasLaterOwnerStop(id, ownerResumeSeq)) this._noteOwnerResumeAction(id, ownerResumeSeq);
    if (isOwnerResume && prevStopped && !this._hasLaterOwnerStop(id, ownerResumeSeq)) {
      const cleared = await this.updateLabelsIf(id, {
        labels: { [OWNER_STOPPED_LABEL]: "" },
        ifLabels: { [OWNER_STOPPED_LABEL]: [prevStopped] },
        ...(sharedOwnerOrder ? { ownerAction: { kind: "resume", seq: ownerResumeSeq, confirm: true } } : {}),
      }).catch((e) => {
        console.warn(`[vibesquad] resume clear owner-stopped ${id}: ${e?.message ?? e}`);
        return null;
      });
      this._syncOwnerOrder(id, cleared);
      if (cleared?.applied) this._ownerStoppedIds?.delete(id);
    }
    return (await this.fetchAgent(id)).agent;
  }

  async detachAgent() {}
  /** Heartbeats are VS schedules with a self target; the runner has no daemon-side store, so drop them from schedules.json. */
  async deleteHeartbeat(agentId) {
    const { sharedSchedules } = await import("../schedules.mjs");
    (await sharedSchedules()).deleteHeartbeat(agentId);
  }

  /**
   * Live runner events (one shared SSE stream, opened on the first listener and closed with the last):
   *   { kind: 'connected' | 'disconnected' }
   *   { kind: 'roster', agents }                      full roster, on every (re)connect
   *   { kind: 'agent', agent }                        roster upsert
   *   { kind: 'remove', agentId }                     archived
   *   { kind: 'status', agentId, from, to, agent }    e.g. running -> idle | error
   *   { kind: 'permission', agentId, request }
   *   { kind: 'timeline', agentId, seq, type }        a timeline entry was appended
   *   { kind: 'created' | 'turn_started', agentId, agent }
   *   { kind: 'turn_ended', agentId, agent, turnId, outcome }   outcome: { kind: 'completed' | 'cancelled' } | { kind: 'failed', error: { message } }
   *   { kind: 'abandoned', agentId, agent }   an unwedge closed a stuck resume
   *   { kind: 'closed', agentId, agent }   the agent exited cleanly outside a turn
   *   { kind: 'upstream_exit', agentId, agent, error, ts }   the agent exited on an upstream model-API failure (idea-442/504)
   *     (+ quota: true: its turn ended on agy's quota notice instead, the agent is parked, not exited; idea-1077)
   * Returns the unsubscribe.
   */
  subscribeEvents(listener) {
    this.listeners.add(listener);
    if (!this.live.stream) {
      this.live.stream = withoutWakeOrigins(() => this.rc.stream({
        onOpen: () => {
          clearTimeout(this.live.retry.timer); // a fresh open seeds at once and restarts the backoff
          this.live.retry.n = 0;
          this.enqueue((gen) => this.seedRoster(gen));
        },
        onClose: () => this.emitEvent({ kind: "disconnected" }),
        // The timeline emit never waits behind roster fetches on the chain: the browser refetches on it, so it goes out at once.
        onMessage: (m) => {
          this.emitTimeline(m);
          this.enqueue((gen) => this.handleLogEvent(m, gen));
        },
      }));
    }
    // The first roster a listener sees comes through the same chain as live events, so a slow listAgents() can never
    // land after a newer agent event. Runner unreachable = "disconnected", never an empty roster (clients keep their agents).
    this.enqueue((gen) => this.seedListener(listener, gen));
    return () => {
      this.listeners.delete(listener);
      clearTimeout(this.live.seedTimers.get(listener));
      this.live.seedTimers.delete(listener);
      this.live.seeded.delete(listener);
      if (!this.listeners.size && this.live.stream) {
        this.live.stream.close();
        this.live.stream = null;
        this.invalidateRosterCache();
        clearTimeout(this.live.retry.timer);
        this.live.retry.n = 0;
        for (const t of this.live.seedTimers.values()) clearTimeout(t);
        this.live.seedTimers.clear();
        this.live.seeded.clear();
        this.live.gen++; // work already queued on the chain belongs to the closed stream: drop its results
        this.live.turn.clear();
        this.live.tools.clear();
        this.lastMessageCache.clear();
      }
    };
  }

  enqueue(fn) {
    const gen = this.live.gen;
    this.live.chain = this.live.chain.then(() => (gen === this.live.gen ? fn(gen) : undefined)).catch(() => {});
  }

  /** Emits the { kind: 'timeline' } event for a log message once (live path emits it ahead of the chain; handleLogEvent then skips it). */
  emitTimeline({ id, event: e }) {
    if (!id || !e || this.live.emitted.has(e)) return;
    this.live.emitted.add(e);
    if (e.type === "compacted" && (!this.live.hwm || !Number.isInteger(e.seq) || e.seq > (this.live.hwm.get(id) ?? -1))) {
      this._noteCompactSeen(id, e);
    }
    const extra =
      e.type === "compacted"
        ? {
            ...(Number.isFinite(e.before) ? { before: e.before } : {}),
            ...(Number.isFinite(e.after) ? { after: e.after } : {}),
            ...(typeof e.trigger === "string" && e.trigger ? { trigger: e.trigger } : {}),
            ...(Number.isFinite(e.durationMs) ? { durationMs: e.durationMs } : {}),
            ...(typeof e.sessionId === "string" && e.sessionId ? { sessionId: e.sessionId } : {}),
            ...(Number.isSafeInteger(e.compactInputSeq) ? { compactInputSeq: e.compactInputSeq } : {}),
          }
        : e.type === "compacting"
          ? {
              active: Boolean(e.active),
              ...(typeof e.result === "string" && e.result ? { result: e.result } : {}),
              ...(typeof e.trigger === "string" && e.trigger ? { trigger: e.trigger } : {}),
              ...(e.preDelivery === true ? { preDelivery: true } : {}),
              ...(typeof e.reason === "string" && e.reason ? { reason: e.reason } : {}),
              ...(typeof e.sessionId === "string" && e.sessionId ? { sessionId: e.sessionId } : {}),
              ...(Number.isSafeInteger(e.compactInputSeq) ? { compactInputSeq: e.compactInputSeq } : {}),
              ...(typeof e.error === "string" && e.error ? { error: e.error } : {}),
            }
          : {};
    this.emitEvent({ kind: "timeline", agentId: id,
      ...(((e.type === "input" && e.ownTurn !== true) || e.type === "compacting" || e.type === "compacted") ? eventOrigin(e) : {}),
      seq: e.seq, type: e.type, ...(Number.isFinite(e.ts) ? { ts: e.ts } : {}), ...extra });
  }

  emitEvent(ev) {
    for (const fn of [...this.listeners]) {
      try { fn(ev); } catch { /* a bad listener must not stop the others */ }
    }
  }

  /** Sink for per-listener seed retry lines (server log + team-log metric under the backend home); tests may replace it. */
  seedLog(msg) { logRunnerMetric(msg, path.dirname(this.rc.home)); } // rc.home is <vibesquad home>/runner

  /** Attach clipped, redacted lastMessage only for agents whose card can show it (never seat transcripts; fail closed if known map or labels unknown). */
  _withLastMessage(agent, fallbackError) {
    const known = this.live?.known;
    if (!agent || typeof known?.get !== "function" || isSeatTranscript(agent) || isSeatTranscript(known.get(agent.id)) || !seatLabelsKnown(agent) || !needsLastMessage(agent)) return agent;
    if (typeof agent.lastMessage === "string" && agent.lastMessage) {
      const clean = clipRosterMessage(redactRosterText(agent.lastMessage));
      if (!clean) {
        const { lastMessage: _drop, ...rest } = agent;
        return rest;
      }
      return clean === agent.lastMessage ? agent : { ...agent, lastMessage: clean };
    }
    // While the live stream is open, handleLogEvent invalidates lastMessageCache on message-changing events,
    // so usage/meta/status events do not trigger a synchronous 64-320 KB log read. Without a stream, include updatedAt.
    const key = `${agent.status ?? ""}|${agent.errorTurnId ?? ""}|${agent.turns ?? ""}|${agent.lastPromptAt ?? ""}|${fallbackError ?? ""}${this.live.stream ? "" : `|${agent.updatedAt ?? ""}`}`;
    let text;
    const hit = this.lastMessageCache.get(agent.id);
    if (hit && hit.key === key) {
      text = hit.text;
    } else {
      text = "";
      try {
        const file = path.join(this.rc.home, "agents", `${agent.id}.jsonl`);
        text = scanLastMessage(file, { preferError: agent.status === "error" });
      } catch { /* missing/unreadable log: fall through to in-memory error */ }
      if (!text && fallbackError) text = clipRosterMessage(redactRosterText(fallbackError));
      if (this.lastMessageCache.size >= AGENT_CACHE_MAX) this.lastMessageCache.clear();
      this.lastMessageCache.set(agent.id, { key, text });
    }
    return text ? { ...agent, lastMessage: text } : agent;
  }

  /** A listed agent with the in-memory "error" overlay (the runner log itself only knows running/idle). */
  overlay(agent) {
    const t = this.live.turn.get(agent.id);
    const overlaid = t?.errored && agent.status !== "running" ? { ...agent, status: "error", ...(t.failedTurn ? { errorTurnId: t.failedTurn } : {}) } : agent;
    return this._withLastMessage(overlaid, t?.error);
  }

  /** Initial roster for one new listener (the stream's shared status map is seeded by seedRoster on open).
   *  A failed first fetch is retried for this listener alone (1s..10s backoff) until it gets roster + connected; leaving or a gen change cancels it. */
  async seedListener(listener, gen, attempt = 0, started = Date.now()) {
    let agents;
    try { agents = await bounded(this.listAgents()); } catch { agents = null; }
    if (gen !== this.live.gen || !this.listeners.has(listener) || this.live.seeded.has(listener)) return; // seedRoster may have seeded it meanwhile
    if (agents) this.live.seeded.add(listener);
    try {
      if (agents) {
        listener({ kind: "roster", agents: agents.map((a) => this.overlay(a)) });
        listener({ kind: "connected" });
      } else listener({ kind: "disconnected" });
    } catch { /* a bad listener must not stop the chain */ }
    if (agents) {
      if (attempt > 0) this.seedLog(`seed recovered: attempts=${attempt + 1} elapsed=${Date.now() - started}ms`);
      return;
    }
    const base = this.live.retry.base ?? SEED_RETRY_BASE_MS; // tests shrink it
    const delay = Math.min(this.live.retry.base ? base * 8 : SEED_RETRY_MAX_MS, base * 2 ** attempt);
    clearTimeout(this.live.seedTimers.get(listener));
    const t = setTimeout(() => {
      this.live.seedTimers.delete(listener);
      if (gen === this.live.gen && this.listeners.has(listener) && !this.live.seeded.has(listener)) {
        this.seedLog(`seed retry: attempt=${attempt + 1} elapsed=${Date.now() - started}ms`);
        this.enqueue((g) => this.seedListener(listener, g, attempt + 1, started));
      }
    }, delay);
    t.unref?.();
    this.live.seedTimers.set(listener, t);
  }

  /** On (re)connect: remember every agent's status (so the first transition after it is detected) and publish the full roster. */
  async seedRoster(gen) {
    this.invalidateRosterCache();
    let agents;
    let recs = null;
    try {
      if (this.live.hwm) {
        recs = await bounded(this.fetchRecs());
        agents = recs.filter((r) => !r.archivedAt).map((r) => toAgent(r));
      } else agents = await bounded(this.listAgents());
    } catch { agents = null; }
    if (gen !== this.live.gen) return;
    if (!agents) {
      this.emitEvent({ kind: "disconnected" });
      return this.scheduleSeedRetry(gen);
    }
    this.live.retry.n = 0;
    // R4-1: without lifecycle replay the events of the gap are gone, so every open-tool tracker is unknown again (see trackTools).
    if (!this.live.hwm) this.live.tools.clear();
    // Lifecycle mode keeps turn state purely from the events it has consumed (baseline scan + replay): never re-seeded from tail-of-log status.
    if (!this.live.hwm) {
      const next = new Map();
      for (const a of agents) {
        const prev = this.live.turn.get(a.id);
        const errored = !!prev?.errored && a.status !== "running";
        next.set(a.id, { status: a.status, errored, queued: a.queued, ...(errored && prev?.failedTurn ? { failedTurn: prev.failedTurn } : {}) });
      }
      this.live.turn = next;
    } else for (const a of agents) this.live.known.set(a.id, a);
    for (const t of this.live.seedTimers.values()) clearTimeout(t); // every listener gets this roster: their own retries are moot
    this.live.seedTimers.clear();
    for (const l of this.listeners) this.live.seeded.add(l);
    this.emitEvent({ kind: "roster", agents: agents.map((a) => this.overlay(a)) });
    this.emitEvent({ kind: "connected" });
    if (recs) await this.catchUp(gen, recs);
  }

  /** A failed seed on an open stream is retried (1s, 2s, 4s ... capped at 10s) until it lands; closing the stream cancels it. */
  scheduleSeedRetry(gen) {
    const r = this.live.retry;
    clearTimeout(r.timer);
    const base = r.base ?? SEED_RETRY_BASE_MS; // tests shrink it
    const delay = Math.min(r.base ? base * 8 : SEED_RETRY_MAX_MS, base * 2 ** r.n);
    r.n++;
    r.timer = setTimeout(() => {
      r.timer = null;
      if (gen === this.live.gen && this.live.stream) this.enqueue((g) => this.seedRoster(g));
    }, delay);
    r.timer.unref?.();
  }

  /** Raw runner records, skipping agents the baseline saw archived (their logs are never read again). */
  async fetchRecs() {
    return this.fetchAllRecs(this.live.archived);
  }

  /**
   * Every runner record in one call (GET /agents?full=1); a runner without it only answers { ids }, so fall back to one GET per id.
   * archived: false asks the runner to leave archived records out (archived=0; an older runner ignores it and callers filter anyway).
   * Records are shared by concurrent callers (see rosterGet): treat them as read-only.
   */
  async fetchAllRecs(skip = new Set(), { archived = true } = {}) {
    const recs = await this.rosterGet(archived ? "/agents?full=1" : "/agents?full=1&archived=0");
    return skip.size ? recs.filter((r) => !skip.has(r.id)) : recs;
  }

  /**
   * One roster read in flight per route: callers that arrive while it runs share its parsed answer instead of each paying the
   * runner's serialise + this loop's JSON.parse of the whole roster (a spawn reads it 4-6 times; many at once stalled the server
   * loop for seconds, unit-loop-stall). A caller only joins a read that started after the last write through this client
   * settled (rc.writeSeq), so a caller always sees its own create/archive/meta change. No caching once the read has answered.
   * Writes from other processes (an agent sidecar, a CLI: idea-233 d) never touch rc.writeSeq, so a joiner also probes the
   * runner's own settled-write count (GET /write-seq, tiny) and keeps the shared answer only if that read's stamp covers it
   * (rosterCovers); otherwise it takes a newer read. The answer's runner stamp is kept in rosterSeqOf.
   */
  rosterGet(route) {
    const seq = this.rc.writeSeq;
    const cur = this.rosterFlights.get(route);
    if (cur && seq !== undefined && cur.seq === seq) {
      const probe = this.rc.runnerWriteSeq?.();
      return probe ? this.joinRosterRead(route, cur, probe) : cur.p;
    }
    const cached = this.live.stream ? this.rosterCache.get(route) : null;
    if (cached && seq !== undefined && cached.clientSeq === seq && Date.now() - cached.at < ROSTER_CACHE_TTL_MS) {
      const probe = this.rc.runnerWriteSeq?.();
      if (probe) {
        return probe.then((now) => (rosterCovers(cached.runnerSeq, now) ? cached.recs : this.rosterRead(route)));
      }
    }
    return this.rosterRead(route);
  }

  /** Keep `cur`'s answer only if it covers the runner's writes at `probe`; else a newer flight that does, else a fresh read. */
  async joinRosterRead(route, cur, probe) {
    const [recs, now] = await Promise.all([cur.p, probe]);
    if (rosterCovers(cur.runnerSeq, now)) return recs;
    const next = this.rosterFlights.get(route);
    if (next && next !== cur) {
      const again = await next.p.catch(() => null);
      if (again && rosterCovers(next.runnerSeq, now)) return again;
    }
    return this.rosterRead(route);
  }

  invalidateRosterCache() {
    this.rosterCache.clear();
    this.rosterCacheState.gen += 1;
  }

  /** Start a roster read and publish it as the in-flight read for `route`. */
  rosterRead(route) {
    const flights = this.rosterFlights;
    const flight = { seq: this.rc.writeSeq, cacheGen: this.rosterCacheState.gen, p: null, runnerSeq: undefined };
    flight.p = (async () => {
      const res = await this.rc.request("GET", route);
      let recs;
      if (Array.isArray(res.agents)) {
        recs = [];
        for (let i = 0; i < res.agents.length; i++) {
          const r = res.agents[i];
          if (!r) continue;
          if (r.status === "starting" || r.status === "queued") this.progressFor(r);
          recs.push(r);
        }
      } else {
        const one = await Promise.all((res.ids ?? []).map((id) => this.rc.request("GET", `/agents/${encodeURIComponent(id)}`).catch(() => null)));
        recs = [];
        for (let i = 0; i < one.length; i++) {
          const r = one[i];
          if (!r) continue;
          if (r.status === "starting" || r.status === "queued") this.progressFor(r);
          recs.push(r);
        }
      }
      if (res.writeSeq) {
        flight.runnerSeq = res.writeSeq;
        this.rosterSeqOf.set(recs, res.writeSeq);
        if (this.live.stream && flight.seq !== undefined && flight.cacheGen === this.rosterCacheState.gen) {
          this.rosterCache.set(route, { clientSeq: flight.seq, runnerSeq: res.writeSeq, recs, at: Date.now() });
        }
      }
      return recs;
    })();
    flights.set(route, flight);
    const done = () => { if (flights.get(route) === flight) flights.delete(route); };
    flight.p.then(done, done);
    return flight.p;
  }

  /**
   * Lifecycle catch-up (server process only). A tail scan of every agent's log gives its turn state and high-water mark (history is
   * never replayed, so a server restart does not re-fire digests, handoffs or wakeups); from then on each event is handled once
   * (live or replayed) and every (re)connect of the event stream replays what was appended while it was not connected (the
   * cold-start race: the runner boots and the first agent's created / input / status events land before /events connects).
   * Turn state survives reconnects: it only ever advances by consuming events.
   * History ends where the previous server stopped handling events (<runner home>/server-seen.json, written as events are
   * handled), not at boot: events from the restart gap replay once (idea-88: a worker that finished while the server was down
   * got no digest and its lead no wake). A gap over CATCHUP_MAX_GAP_MS, or no file, falls back to "everything is history".
   */
  enableCatchUp({ now = Date.now(), maxGapMs = CATCHUP_MAX_GAP_MS } = {}) {
    const hwm = new Map();
    const turn = new Map();
    const archived = new Set();
    this.live.hwm = hwm;
    this.live.turn = turn;
    this.live.archived = archived;
    this.live.known = new Map();
    this.live.tools = new Map(); // history is never replayed: every agent's open-tool tracker starts unknown
    this.lastMessageCache.clear();
    const seen = typeof this.rc?.home === "string" ? readSeen(this.rc.home) : null;
    const cutoff = seen && seen.aliveAt <= now && now - seen.aliveAt <= maxGapMs ? seen.ts : null;
    this.live.seenTs = cutoff ?? 0;
    // A re-init on the same instance (stopRunnerLifecycle + startRunnerLifecycle) starts from this baseline only: a throttled
    // write of the previous run must not land later, and noteSeen must not compare with the previous run's last write.
    clearTimeout(this.live.seenTimer);
    this.live.seenTimer = null;
    this.live.seenFlushed = 0;
    if (!this.live.seenAlive) {
      this.live.seenAlive = setInterval(() => this.flushSeen(), SEEN_ALIVE_MS);
      this.live.seenAlive.unref?.();
    }
    // The tail scan is async and batched (it ran sync over every log at boot and stalled the loop); `ready` settles when the
    // baseline is complete. Callers that need it (startRunnerLifecycle) await it before opening the event stream.
    const dir = path.join(this.rc.home, "agents");
    // Sizes are taken in quick batches of concurrent stats at the very start (tens of ms in total, yielding between batches): the batched scan below reads each log
    // only up to that size, so an event appended during the ~second-long scan stays a live/replayed event instead of becoming history.
    // A log created after its stat has no hwm entry and replays from seq 0.
    this.live.baseline = (async () => {
      const sizes = new Map();
      try {
        const names = (await fs.promises.readdir(dir)).filter((f) => f.endsWith(".jsonl"));
        for (let i = 0; i < names.length; i += 128) {
          await Promise.all(names.slice(i, i + 128).map((f) => fs.promises.stat(path.join(dir, f)).then((st) => sizes.set(f, st.size), () => {})));
          await new Promise((r) => setImmediate(r));
        }
      } catch { /* no runner dir yet: every agent is new */ }
      const files = [...sizes.keys()];
      for (let i = 0; i < files.length; i += 16) {
        await Promise.all(files.slice(i, i + 16).map(async (f) => {
          const id = f.slice(0, -6);
          let r;
          try { r = await scanTail(path.join(dir, f), sizes.get(f), cutoff); } catch { return; }
          hwm.set(id, r.seq);
          if (r.ts !== null && r.ts > this.live.seenTs) this.live.seenTs = r.ts; // the newest history event: what this server starts from
          if (r.archived) archived.add(id);
          else if (r.t) turn.set(id, r.t);
        }));
        await new Promise((r) => setImmediate(r));
      }
      this.flushSeen();
    })();
    // Everything that reads hwm/turn/archived (seed, replay, live events) runs on the chain: hold it until the baseline is complete.
    this.live.chain = this.live.chain.then(() => this.live.baseline).catch(() => {});
    return this.live.baseline;
  }

  /**
   * Records the newest handled event's ts for the next boot's baseline (enableCatchUp); written at most every SEEN_FLUSH_MS.
   * sync: a turn-edge event (status / exit / archive: the only ones that open or close a turn) is written at once, BEFORE
   * its lifecycle events reach the hooks, so a hard kill right after a digest/wake was dispatched can never replay that
   * turn_ended into a second digest. The cost is at-most-once: a kill between this write and the dispatch drops it.
   */
  noteSeen(ts, { sync = false } = {}) {
    if (Number.isFinite(ts) && ts > (this.live.seenTs ?? 0)) this.live.seenTs = ts;
    // Compare with what is ON DISK, not with seenTs: a throttled event in the same ms (turn_done right before its idle)
    // already raised seenTs, and returning on ts <= seenTs then skipped the idle's sync write (the cold-start replay).
    if ((this.live.seenTs ?? 0) <= (this.live.seenFlushed ?? 0)) return;
    if (sync) {
      clearTimeout(this.live.seenTimer);
      this.live.seenTimer = null;
      this.flushSeen();
      return;
    }
    if (this.live.seenTimer) return;
    this.live.seenTimer = setTimeout(() => { this.live.seenTimer = null; this.flushSeen(); }, SEEN_FLUSH_MS);
    this.live.seenTimer.unref?.();
  }

  flushSeen() {
    const home = this.rc?.home;
    if (!this.live.seenTs || typeof home !== "string" || !home) return; // an injected client without a home has nowhere to keep it
    if (isForbiddenRealHome(home)) return; // a test that forgot a temp home must not move the live server's cutoff
    const file = path.join(home, SEEN_FILE);
    try {
      fs.writeFileSync(`${file}.tmp`, JSON.stringify({ ts: this.live.seenTs, aliveAt: Date.now(), pid: process.pid }));
      fs.renameSync(`${file}.tmp`, file);
      this.live.seenFlushed = this.live.seenTs;
    } catch { /* best effort: a missing file only means the next boot treats the gap as history (the old behaviour) */ }
  }

  /** Replay events newer than the high-water mark, agents in creation order (new agents replay from seq 0). */
  async catchUp(gen, recs) {
    const hwm = this.live.hwm;
    if (!hwm) return;
    const todo = recs.filter((r) => r.lastSeq > (hwm.get(r.id) ?? -1)).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.id < b.id ? -1 : 1));
    for (const rec of todo) {
      if (gen !== this.live.gen) return;
      const id = rec.id;
      let events;
      try { ({ events } = await bounded(this.rc.request("GET", `/agents/${encodeURIComponent(id)}/timeline?after=${(hwm.get(id) ?? -1) + 1}`))); } catch { continue; }
      for (const event of events) await this.handleLogEvent({ id, event }, gen);
    }
  }

  /**
   * The shown status comes from the log events themselves, applied in log order on the serialized chain, never from
   * fetchAgent's tail-of-log status (which may already include events still queued behind this one).
   */
  async handleLogEvent({ id, event: e }, gen = this.live.gen) {
    if (!id || !e) return;
    const hwm = this.live.hwm;
    if (hwm) {
      if (e.seq <= (hwm.get(id) ?? -1)) return; // already handled (replayed at connect, or history before startup)
      hwm.set(id, e.seq);
      this.noteSeen(e.ts, { sync: TURN_EDGE_EVENTS.has(e.type) });
    }
    this.emitTimeline({ id, event: e });
    if (ROSTER_MSG_CHANGING_EVENTS.has(e.type)) this.lastMessageCache.delete(id);
    if (e.type === "compacted") {
      logRunnerMetric(`compacted agent=${id} before=${e.before ?? "?"} after=${e.after ?? "?"}${e.trigger ? ` trigger=${e.trigger}` : ""}`); // once per event: the hwm gate above drops replays
      this._noteCompactSeen(id, e);
      await this._invalidateRulesForCompaction(id, e.seq);
    }
    const t0 = this.live.turn.get(id);
    const from = t0 && viewStatus(t0);
    // idea-3453: an unarchive (a follow-up reviving an auto-archived worker, sendInput's revive) re-opens the agent's stream.
    // It must run before the archived gate below, or the revived worker's events (status running, turn edges) stay swallowed
    // and subscribers (the watch engine, push) keep reading it as archived with its previous turn's final message.
    if (e.type === "unarchive") {
      this.invalidateRosterCache();
      this.live.archived.delete(id);
      const agent = (await bounded(this.fetchAgent(id)).catch(() => null))?.agent;
      if (agent) {
        this.live.known.set(id, agent);
        this.emitEvent({ kind: "agent", agent: this.overlay(agent) });
      }
      return;
    }
    // Archive is terminal. The killed child's exit / error / idle land AFTER the archive event: they must not resurrect the roster
    // row, but they may still close a turn that was open when the agent was archived (once).
    if (this.live.archived.has(id) && e.type !== "archive") {
      const closing = t0 ? reduceTurn(t0, e) : null;
      if (closing) {
        this.live.turn.delete(id);
        this.emitEvent({
          ...closing,
          agentId: id,
          agent: await this.snapshotFor(id, e),
          ...(Number.isFinite(e.ts) && e.ts > 0 ? { ts: e.ts } : {}),
        });
      }
      return;
    }
    await this.trackTools(id, e, gen);
    if (!ROSTER_EVENTS.has(e.type)) {
      if (t0) reduceTurn(t0, e); // input / error / cancel only move turn state
      // G1 r2: scoped by the run's family when the agent is known (a Go run's notice must be read as Go's, not Claude's).
      const knownAgent = this.live.known.get(id);
      const fault = e.type === "error" || e.type === "output" ? providerFaultOf(e, { family: knownAgent ? normalizeProviderFamily(capFamilyOf(knownAgent)) : undefined }) : null;
      if (fault?.kind === "quota" || fault?.kind === "balance") await this.noteQuotaNotice(id, t0, e, fault); // idea-1077 + idea-1101: quota/credit walls across all providers
      else if (fault?.kind === "transient-rate-limit" && t0?.errSinceInput) t0.rateLimited = true;
      else if (fault?.kind === "binary-missing") await this.capOnProviderError(id, e); // idea-826: binary-missing on error
      return;
    }
    this.invalidateRosterCache();
    if (e.type === "archive") {
      this.live.archived.add(id);
      if (t0) t0.cancelOrigin = eventOrigin(t0.cancelOrigin, e);
      if (t0 && !(t0.status === "running" || t0.status === "initializing" || t0.awaiting)) this.live.turn.delete(id); // an open turn is kept until its exit closes it
      this.emitEvent({ kind: "archived", agentId: id, ...eventOrigin(e) });
      this.emitEvent({ kind: "remove", agentId: id, ...eventOrigin(e) });
      return;
    }
    // A new agent is seeded from its own "created" event, never from a fetch (which already shows later log state), so its
    // first status event is seen as the transition it is. Turn state advances before the fetch so a failed fetch loses nothing.
    let t = e.type === "created" ? { status: "initializing", errored: false } : t0;
    let lifecycle = null;
    if (t) {
      lifecycle = reduceTurn(t, e);
      this.live.turn.set(id, t);
    }
    let agent;
    try {
      agent = (await bounded(this.fetchAgent(id))).agent;
      if (hwm) this.live.known.set(id, agent);
    } catch {
      // Runner hiccup. In lifecycle mode this event's seq is already consumed, so the transition must still be emitted: with the
      // best snapshot we have (never a label-less one if any source knows the labels). Elsewhere the next event resyncs.
      if (!hwm) return;
      agent = await this.snapshotFor(id, e);
    }
    if (gen !== this.live.gen) return;
    if (!t) {
      // A non-status event (meta/usage/session/permission) with no prior turn state: seed the turn from the fetch,
      // but keep the fetch's `queued` so a queued agent read here is not stripped below (the log's own status events
      // set t.queued; a meta/usage event before any status would otherwise wipe it).
      t = { status: agent.status, errored: false, ...(agent.queued ? { queued: agent.queued } : {}) };
      lifecycle = reduceTurn(t, e);
      this.live.turn.set(id, t);
    }
    const to = viewStatus(t);
    const { queued: _fetchedQueue, ...agentNoQueue } = agent; // the event stream, not the (possibly newer) fetch, decides the queued label
    // The open-tool fields follow the event-stream fold at e.seq too, never a (possibly newer) fetch or a stale live.known:
    // not running = no open tool; a known open set = its oldest; unknown (mid-turn at boot) = the runner's own fold (the fetch).
    const tracked = this.live.tools.get(id);
    const toolFields = to !== "running" ? openToolFields(null) : tracked ? openToolFields(oldestOpenTool(tracked)) : null;
    const { errorTurnId: _fetchedErrTurn, ...agentNoErrTurn } = agentNoQueue; // the turn fold, never a fetch, names the failed turn
    const shown = this._withLastMessage(
      { ...agentNoErrTurn, status: to, ...(t.queued ? { queued: t.queued } : {}), ...(toolFields ?? {}), ...errorTurnFields(t) },
      t.error,
    );
    this.emitEvent({ kind: "agent", agent: shown });
    if (e.type === "created") this.emitEvent({ kind: "created", agentId: id, agent: shown, ...eventOrigin(e) });
    const failedError = lifecycle?.kind === "turn_ended" && lifecycle.outcome?.kind === "failed" ? lifecycle.outcome.error : null;
    const regionBlocked = failedError?.regionBlocked === true || REGION_BLOCKED_RE.test(failedError?.message ?? "")
      || (e.type === "exit" && (e.regionBlocked === true || REGION_BLOCKED_RE.test(e.error ?? "")));
    const pool = e.type === "exit" ? capFamilyOf(agent) : null;
    const exitFault = e.type === "exit" ? providerFaultOf(e, { cwd: agent.cwd, family: normalizeProviderFamily(pool) }) : null;
    const exitQuota = exitFault?.classification === "confirmed-quota-exhausted" && faultMatchesFamily(exitFault, normalizeProviderFamily(pool));
    // Cap before publishing a task boundary so the next route sees it.
    if (exitQuota) capProviderOnUpstreamExit(pool, e, { cwd: agent.cwd, agentId: id, seat: isSeatTranscript(agent) });
    if (exitQuota && failedError) {
      t.quotaExhausted ??= quotaBoundaryState(agent, exitFault.resetParsed ? (e.ts ?? Date.now()) + exitFault.ttlMs : null);
    }
    const rateLimited = t.rateLimited || exitFault?.kind === "transient-rate-limit";
    const quotaExhausted = t.quotaExhausted;
    if (failedError && !regionBlocked && !t.cancelled) {
      if (quotaExhausted) Object.assign(failedError, { quota: true, quotaExhausted });
      else if (rateLimited) Object.assign(failedError, { kind: "transient-rate-limit", at: e.ts });
    }
    if (lifecycle) {
      this.emitEvent({
        ...lifecycle,
        agentId: id,
        agent: shown,
        ...(Number.isSafeInteger(e.seq) ? { seq: e.seq } : {}),
        ...(Number.isSafeInteger(e.compactInputSeq) ? { compactInputSeq: e.compactInputSeq } : {}),
        ...(Number.isFinite(e.ts) && e.ts > 0 ? { ts: e.ts } : {}),
      });
    }
    // Retain the diagnostic event for subscribers. The lifecycle bridge only
    // forwards non-quota exits to the automatic respawn hook.
    if (failedError?.quotaExhausted) {
      this.emitEvent({ ...eventOrigin(lifecycle, e), kind: "upstream_exit", agentId: id, agent: shown, error: t.quotaFault ?? failedError.message, ts: e.ts, quota: true, quotaExhausted });
    }
    const spawnOutcome = spawnOutcomeOf(shown, lifecycle, Number.isFinite(e.ts) ? { at: e.ts } : undefined);
    if (spawnOutcome) void this._noteSpawnOutcome(spawnOutcome); // idea-820, idea-4638
    if (from !== undefined && from !== to) this.emitEvent({ kind: "status", agentId: id, from, to, agent: shown });
    if (e.type === "permission" && e.phase === "request") this.emitEvent({ kind: "permission", agentId: id, agent: shown, request: { id: e.id, toolName: e.toolName } }); // snapshot lets watch-sets see an already auto-resolved request (ACP) is not pending
    if (e.type === "exit") {
      if (Number.isSafeInteger(e.compactInputSeq)) {
        // H3: emit exact tagged process exit on the timeline stream so managed compaction settles without borrowing another turn.
        this.emitEvent({ kind: "timeline", agentId: id, seq: e.seq, type: "exit", compactInputSeq: e.compactInputSeq, ...(Number.isFinite(e.ts) ? { ts: e.ts } : {}) });
      }
      const fam = pool;
      if (fam === OPENCODE_GO_POOL) noteGoRunEnded();
      if (fam === GROK_SUB_POOL) void noteGrokRunEnded();
      // A generic upstream flag following a classified error cannot override it.
      if (!rateLimited && !quotaExhausted && !exitQuota) capProviderOnUpstreamExit(fam, e, { cwd: agent.cwd, agentId: id, seat: isSeatTranscript(agent) });
      // flash-gone r2: a model-unavailable start (acp guard) fails over THIS spawn only (upstream_exit respawn), logged once; no provider cap above.
      const modelUnavailable = e.modelUnavailable === true || MODEL_UNAVAILABLE_RE.test(e.error ?? "");
      if (modelUnavailable && !t?.cancelled) logRunnerMetric(`model-unavailable: ${id} (${fam}) respawn only, no provider cap: ${isSeatTranscript(agent) ? SEAT_CAP_DIAGNOSTIC : String(e.error ?? "").slice(0, 200)}`);
      if (!regionBlocked && !quotaExhausted && !exitQuota && !rateLimited && (e.upstream === true || modelUnavailable || exitFault?.kind === "binary-missing") && !t?.cancelled) {
        this.emitEvent({ ...eventOrigin(lifecycle, e), kind: "upstream_exit", agentId: id, agent: shown, error: String(e.error ?? ""), ts: e.ts });
      } else if (!lifecycle) {
        this.emitEvent({ ...eventOrigin(lifecycle, e), kind: "closed", agentId: id, agent: shown, failed: Boolean(e.error || e.signal || (e.code ?? 0) !== 0) });
      }
    }
    if (e.type === "exit") await this.refreshLaneWhosHere(agent.labels?.lane);
  }

  /**
   * idea-820 + idea-4638 + idea-4642 + idea-4643: fold one worker spawn outcome into the lane streak store, and when a
   * completed outcome sees pending money needs-you notices to close, claim them atomically (prevents concurrent
   * double-closes, bounds retries) and close each Decision Desk card. Non-agent askers close as "vibesquad-server",
   * never the owner. Never throws.
   */
  async _noteSpawnOutcome(spawnOutcome) {
    try {
      const fileOpts = this.spawnStreakFile ? { file: this.spawnStreakFile } : undefined;
      const out = await noteLaneSpawnOutcome(spawnOutcome, fileOpts);
      if (spawnOutcome.outcome !== "completed") return;
      if (!Array.isArray(out?.rec?.pendingCloses) || !out.rec.pendingCloses.length) return;
      const homeDir = this.homeDir ?? (typeof this.rc?.home === "string" && this.rc.home ? path.dirname(this.rc.home) : undefined);
      if (!homeDir || isForbiddenRealHome(homeDir)) return;
      let appendLog = this.appendLog;
      if (!appendLog) {
        ({ appendVsLogEntry: appendLog } = await import("../brainstorm.mjs"));
      }
      const claimed = await claimPendingHoldCloses({ team: spawnOutcome.team, lane: spawnOutcome.lane }, fileOpts);
      if (!claimed.length) return;
      for (const n of claimed) {
        if (!n?.decisionId || !n?.agent) continue;
        try {
          const laneId = n.lane || spawnOutcome.lane;
          const teamId = n.team || spawnOutcome.team;
          const closeAgent = /^rn-/.test(String(n.agent)) ? n.agent : "vibesquad-server";
          appendLog({
            teamId,
            laneId,
            agent: closeAgent,
            type: "decision",
            text: `Spawn hold cleared for lane ${laneId}: worker ${spawnOutcome.agentId} completed a turn.`,
            closes: [n.decisionId],
          }, { homeDir });
          await markHoldNoticeClosed({ team: spawnOutcome.team, lane: spawnOutcome.lane, decisionId: n.decisionId }, fileOpts);
        } catch (err) {
          const errText = String(err?.message ?? err).replace(/\s+/g, " ").slice(0, 160);
          const exhausted = (Number(n.attempts) || 0) >= HOLD_CLOSE_MAX_ATTEMPTS;
          await releaseHoldNoticeClose({ team: spawnOutcome.team, lane: spawnOutcome.lane, decisionId: n.decisionId, error: errText, ...(exhausted ? { prune: true } : {}) }, fileOpts);
          if (exhausted) {
            const laneId = n.lane || spawnOutcome.lane;
            const teamId = n.team || spawnOutcome.team;
            const blockerText = `Spawn hold close gave up for ${n.decisionId} on lane ${laneId} after ${HOLD_CLOSE_MAX_ATTEMPTS} attempts (last error: ${errText || "unknown"}). Close the Decision Desk card manually.`;
            console.warn(`[vibesquad] ${blockerText}`);
            try {
              appendLog({
                teamId,
                laneId,
                agent: "vibesquad-server",
                type: "blocker",
                text: blockerText,
              }, { homeDir });
            } catch { /* log itself may be unwritable; console.warn already fired */ }
          }
        }
      }
    } catch { /* best effort: never break handleLogEvent */ }
  }

  /**
   * idea-1077 + idea-1101: a provider quota or credit/balance wall (agy third-party quota, Claude 5h/weekly limit,
   * Gemini quota, OpenCode/DeepSeek credit). When the fault matches the agent's own provider family, its open turn is
   * marked failed with the notice (markQuotaTurn) so turn_ended emits upstream_exit(quota:true), and that provider family
   * is capped (capProviderOnUpstreamExit: keep-longer, so an owner `vs cap` is never touched). Never throws.
   */
  async noteQuotaNotice(id, t, e, fault = providerFaultOf(e)) {
    try {
      const agent = this.live.known.get(id) ?? (await bounded(this.fetchAgent(id))).agent;
      const family = capFamilyOf(agent);
      if (fault) fault = providerFaultOf(e, { family: normalizeProviderFamily(family) }); // L1: re-read with the run's family (the placeholder never claims another family's notice)
      if (fault?.classification !== "confirmed-quota-exhausted" || !faultMatchesFamily(fault, normalizeProviderFamily(family))) return;
      if (t && markQuotaTurn(t, fault.msg)) {
        t.quotaExhausted = quotaBoundaryState(agent, fault.resetParsed ? (e.ts ?? Date.now()) + fault.ttlMs : null);
      }
      capProviderOnUpstreamExit(family, e, { cwd: agent?.cwd, agentId: id, seat: isSeatTranscript(agent) });
    } catch { /* best effort: the notice is still in the agent's output */ }
  }

  /** idea-826: a provider fault reported as an `error` event (the agent stays parked) trips the provider cap. Never throws. */
  async capOnProviderError(id, e) {
    try {
      const agent = this.live.known.get(id) ?? (await bounded(this.fetchAgent(id))).agent;
      capProviderOnUpstreamExit(capFamilyOf(agent), e, { cwd: agent?.cwd, agentId: id, seat: isSeatTranscript(agent) });
    } catch { /* best effort: the error event already carries the reason */ }
  }

  /**
   * R4-1 live path for the open-tool fields. Tool events are not roster events (no fetch, no `agent` upsert: those would wake
   * every agent-upsert consumer on each tool call), so a change of the oldest open call goes out as a small delta:
   *   { kind: 'tools', agentId, openToolSince, openToolName, openToolTimeoutMs, updatedAt }
   * Roster events (status / exit / archive / ...) need none: their `agent` upsert carries the fields, taken from this same fold
   * (handleLogEvent's `shown`), and a non-roster clearing event on a not-yet-known agent emits a clearing delta.
   * live.tools: agentId -> Map (the runner fold's reducer, fed the same ordered events) once the agent's open set is KNOWN, i.e.
   * after its created event or any event that clears every call (turn end, idle, error, cancel, restart). Until then (an agent
   * mid-turn at server boot or after a non-replayed reconnect) a tool event reads the runner's authoritative fold instead.
   * Replay never double-counts: handleLogEvent's hwm gate hands each seq here at most once, and the reducer is idempotent per
   * call id anyway. Archive / exit drop the agent's entry, so archived agents leave nothing behind.
   */
  async trackTools(id, e, gen) {
    const tools = this.live.tools;
    if (e.type === "archive" || e.type === "exit") { tools.delete(id); return; }
    let open = tools.get(id);
    if (!open && clearsOpenTools(e)) {
      tools.set(id, (open = new Map()));
      // Clients may hold this agent's openToolSince from the seed / a fetch fallback; a roster event's upsert clears it, any
      // other clearing event (turn_done / error / cancel / parked) must say so itself.
      if (!ROSTER_EVENTS.has(e.type)) return this.emitTools(id, e, openToolFields(null));
    } else if (open) {
      if (!applyToolEvent(open, e) || ROSTER_EVENTS.has(e.type)) return;
      return this.emitTools(id, e, openToolFields(oldestOpenTool(open)));
    }
    if (open || e.type !== "tool") return;
    let agent;
    try { agent = (await bounded(this.fetchAgent(id))).agent; } catch { return; } // the next roster event resyncs
    if (gen !== this.live.gen) return;
    this.emitTools(id, e, { openToolSince: agent.openToolSince ?? null, openToolName: agent.openToolName ?? null, openToolTimeoutMs: agent.openToolTimeoutMs ?? null });
  }

  emitTools(id, e, fields) {
    const known = this.live.known.get(id); // keep the fetch-failure fallback (snapshotFor) from resurrecting a closed tool
    if (known) this.live.known.set(id, { ...known, ...fields });
    this.emitEvent({ kind: "tools", agentId: id, ...fields, ...(Number.isFinite(e.ts) ? { updatedAt: iso(e.ts) } : {}) });
  }

  /** Best available snapshot when the roster fetch failed: last known, else the log itself, else one built from the created event (cached). */
  async snapshotFor(id, e) {
    const known = this.live.known.get(id);
    if (known) return known;
    try {
      const fresh = (await bounded(this.fetchAgent(id))).agent;
      this.live.known.set(id, fresh);
      return fresh;
    } catch { /* fall through */ }
    let agent = await readRunnerAgent(id, { home: this.rc.home });
    if (!agent && e?.type === "created") agent = toAgent({ id, provider: e.provider, model: e.model, cwd: e.cwd, meta: e.meta, status: "starting", createdAt: e.ts, updatedAt: e.ts });
    if (agent) this.live.known.set(id, agent);
    return agent ?? { id, title: id, labels: { backend: "runner" }, status: "idle", backend: "runner" };
  }

  /** AgentBackend.subscribe shape (what server/push.mjs reads): agent_update / agent_permission_request / agent_deleted. */
  subscribe(cb) {
    return this.subscribeEvents((ev) => {
      if (ev.kind === "agent") cb({ type: "agent_update", agentId: ev.agent.id, payload: { agent: ev.agent } });
      else if (ev.kind === "permission") cb({ type: "agent_permission_request", agentId: ev.agentId, request: ev.request });
      else if (ev.kind === "remove") cb({ type: "agent_deleted", agentId: ev.agentId });
    });
  }

  subscribeConnectionStatus(cb) {
    return this.subscribeEvents((ev) => {
      if (ev.kind === "connected") cb({ status: "connected" });
      else if (ev.kind === "disconnected") cb({ status: "disconnected" });
    });
  }

  /** Polls the log-derived status; resolves like DaemonClient.waitForFinish (status idle | timeout | error). */
  async waitForFinish(id, timeoutMs = 0) {
    const start = Date.now();
    const deadline = timeoutMs > 0 ? start + timeoutMs : Infinity;
    const NOT_FINISHED_AFTER_MS = 60_000;
    const seqOf = (e) => e.seqEnd ?? e.seqStart;
    const readTurn = async (floor) => {
      const page = await this.fetchAgentTimeline(id, { limit: 50 }).catch(() => null);
      if (!page || !Array.isArray(page.entries)) return null;
      const entries = page.entries;
      const lastSeq = entries.reduce((m, e) => Math.max(m, seqOf(e) ?? -1), -1);
      if (floor === null) {
        const last = entries[entries.length - 1];
        const pendingPrompt = last?.item?.type === "user_message";
        const promptSeq = pendingPrompt ? (seqOf(last) ?? -1) : -1;
        return { pendingPrompt, promptSeq, any: false, error: null, lastSeq };
      }
      const fresh = entries.filter((e) => e.item?.type !== "user_message" && (seqOf(e) ?? Infinity) > floor);
      const err = fresh.findLast((e) => e.item?.type === "error");
      return {
        pendingPrompt: false,
        promptSeq: floor,
        any: fresh.length > 0,
        error: err ? String(err.item.message ?? "turn failed") : null,
        lastSeq,
      };
    };

    let sawRunning = false;
    let sawPending = false;
    let floor = null;
    for (;;) {
      const { agent } = await this.fetchAgent(id);
      if (agent.status === "running") sawRunning = true;
      if (agent.status === "idle") return { status: "idle", agent };
      if (agent.status === "error") {
        // Keep waiting when a newer prompt is pending so the previous turn's error is never returned (like runner-hooks.mjs).
        const t = this.live.turn.get(id);
        const livePending = Boolean(t?.awaiting && !t.errSinceInput);
        const turn = await readTurn(floor);
        if (!sawPending && (livePending || turn?.pendingPrompt)) {
          sawPending = true;
          floor = turn ? (turn.pendingPrompt ? turn.promptSeq : turn.lastSeq) : -1;
        }
        if (sawPending) {
          if (turn?.error) return { status: "error", error: turn.error, agent };
          if (!livePending && (sawRunning || Date.now() - start > NOT_FINISHED_AFTER_MS)) {
            return { status: "error", error: String(agent.error || agent.lastMessage || "agent error"), agent };
          }
        } else {
          return { status: "error", error: String(agent.error || agent.lastMessage || "agent error"), agent };
        }
      }
      if (agent.status === "closed") return { status: "error", error: "agent exited", agent };
      if (Date.now() >= deadline) return { status: "timeout", agent };
      await new Promise((r) => setTimeout(r, 500));
    }
  }
}
