import { verifiedReadOnlySpawnCaller, READ_ONLY_SPAWN_ERROR } from "./spawn-caller.mjs";
// /__vibesquad/runner/* : the UI's window onto the agent runner (the browser reaches agents only through these routes).
// Writes are gated by the caller (vibesquad-api.mjs: owner, or an allow-listed verified agent forwarded to the runner's scope rules).
import { budgetPool, checkPoolBudget } from "./provider-budget.mjs";
import { sharedRunnerBackend } from "./backend/index.mjs";
import { CROSS_SITE_ERROR, callerOf, cookieReadOriginRefusal } from "./auth.mjs";
import { assertTeamCanStart, resolveTeamsRegistry } from "./teams-file.mjs";
import { loadRegistry, resolveTeam } from "./registry-resolve.mjs";
import { readJsonFileWithBom } from "./user-settings.mjs";
import { pickBugIntakeAgent, readInboxCards } from "./inbox.mjs";
import { appendTesterThreadLine, onTesterThreadLine, testerThreadLines } from "./tester-thread.mjs";
import { redactHostPathTokens } from "./redact-host-paths.mjs";
import { defangPromptFences } from "./write-guards.mjs";
import { hasPilotLanes, isPilotLead, sendPilotChat } from "./lead-handoff.mjs";
import { ownerReviewWaiver } from "./review-waiver.mjs";
import { SEAT_OWNER_READ, isSeatTranscript, redactSeatStreamEvent, redactSeatTimeline, seatOfStreamEvent } from "../runner/seat-transcript.mjs";
import { addCommitment, clientCollisionSourceId, formatAutoIntakeTitle, onCommitmentChange } from "./commitments.mjs";
import { recordReplySourceMsgId } from "./owner-replies.mjs";
import { isClientMsgId, protectedMetaIn } from "../runner/runner.mjs";
import { ownerWorkerPrefixTrial } from "./exp-worker-prefix.mjs";
import { OWNER_RESEND_CONFLICT } from "./input-provenance.mjs";
import { loadTeamsRegistry } from "./identity.mjs";
import { annotateOwnerChatForOpenDecisions } from "./decisions.mjs";
import { createSuiteProgressReader } from "./suite-progress.mjs";

const PREFIX = "/__vibesquad/runner/";
const ID_RE = /^rn-[A-Za-z0-9_-]{1,64}$/;

const HEARTBEAT_MS = 15000;

const SUITE_PROGRESS_PATH = `${PREFIX}suite-progress`;
const SUITE_PROGRESS_KEY_RE = /^[wr]_[0-9a-f]{16}$/;
const SUITE_PROGRESS_AGENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const SUITE_PROGRESS_TEAM_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SUITE_PROGRESS_PHASES = new Set(["waiting", "acquired", "running", "finished", "stale"]);
const SUITE_PROGRESS_ARCHIVED_PHASES = new Set(["finished", "stale"]);
const SUITE_PROGRESS_STALE_REASONS = new Set([
  "waiter-dead",
  "waiter-expired",
  "holder-dead",
  "holder-stale",
  "holder-died",
  "pid-reused",
]);
const SUITE_PROGRESS_UNAVAILABLE_REASONS = new Set([
  "unsafe-lock-dir",
  "read-error",
  "lock-unsafe",
  "result-unsafe",
  "queue-unsafe",
  "roster-unavailable",
  "source-unavailable",
]);
const SUITE_PROGRESS_SIGNAL_RE = /^[A-Z0-9_]{1,16}$/;

let defaultSuiteProgressReader = null;
function sharedSuiteProgressReader() {
  if (!defaultSuiteProgressReader) defaultSuiteProgressReader = createSuiteProgressReader();
  return defaultSuiteProgressReader;
}

const suiteFiniteNum = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const suiteNonNegInt = (v) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : 0);
const suiteCleanLabel = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);
const suiteNormLabel = (v) => (typeof v === "string" && v.trim() ? v.trim().toLowerCase() : null);

function projectSuiteResult(r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return null;
  const signal = typeof r.signal === "string" && SUITE_PROGRESS_SIGNAL_RE.test(r.signal) ? r.signal : null;
  return {
    tests: suiteFiniteNum(r.tests),
    pass: suiteFiniteNum(r.pass),
    fail: suiteFiniteNum(r.fail),
    failingFileCount: suiteNonNegInt(r.failingFileCount),
    exitCode: suiteFiniteNum(r.exitCode),
    signal,
    incomplete: r.incomplete === true,
    orphaned: r.orphaned === true,
    died: r.died === true,
  };
}

function unavailableSuiteProgressResponse(observedAt, reason) {
  const safeReason =
    typeof reason === "string" && SUITE_PROGRESS_UNAVAILABLE_REASONS.has(reason)
      ? reason
      : "source-unavailable";
  return {
    available: false,
    observedAt: suiteFiniteNum(observedAt) ?? Date.now(),
    unavailableReason: safeReason,
    queueTotal: 0,
    items: [],
  };
}

function indexRegisteredTeams(validTeams) {
  const uniqueTeams = new Set();
  if (!Array.isArray(validTeams) || validTeams.length === 0) return uniqueTeams;
  const idOwners = new Map();
  const aliasOwners = new Map();
  const poisonedNorms = new Set();

  const recordOwner = (map, key, ownerIdx) => {
    let owners = map.get(key);
    if (!owners) {
      owners = new Set();
      map.set(key, owners);
    }
    owners.add(ownerIdx);
  };

  try {
    for (let i = 0; i < validTeams.length; i++) {
      const entry = validTeams[i];
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return new Set();
      if (typeof entry.id !== "string") return new Set();
      const rawId = entry.id;
      let aliases = null;
      if (entry.aliases !== undefined) {
        if (!Array.isArray(entry.aliases)) return new Set();
        aliases = entry.aliases;
      }
      const trimmed = rawId.trim();
      if (trimmed) {
        const norm = trimmed.toLowerCase();
        if (rawId !== trimmed || norm === "_unassigned" || !SUITE_PROGRESS_TEAM_RE.test(norm)) {
          poisonedNorms.add(norm);
        } else {
          recordOwner(idOwners, norm, i);
        }
      }
      if (aliases) {
        for (let j = 0; j < aliases.length; j++) {
          const rawAlias = aliases[j];
          if (typeof rawAlias !== "string") continue;
          const trimmedAlias = rawAlias.trim();
          if (!trimmedAlias) continue;
          const normAlias = trimmedAlias.toLowerCase();
          if (rawAlias !== trimmedAlias || normAlias === "_unassigned" || !SUITE_PROGRESS_TEAM_RE.test(normAlias)) {
            poisonedNorms.add(normAlias);
          } else {
            recordOwner(aliasOwners, normAlias, i);
          }
        }
      }
    }

    const reg = loadRegistry(validTeams);
    for (const [norm, owners] of idOwners.entries()) {
      if (poisonedNorms.has(norm)) continue;
      if (owners.size !== 1) continue;
      const [soleOwner] = owners;
      const resolved = resolveTeam(reg, norm);
      if (resolved.kind !== "found" || resolved.team !== validTeams[soleOwner]) continue;
      const aOwners = aliasOwners.get(norm);
      if (aOwners && (aOwners.size > 1 || (aOwners.size === 1 && !aOwners.has(soleOwner)))) continue;
      uniqueTeams.add(norm);
    }
  } catch {
    return new Set();
  }

  return uniqueTeams;
}

/**
 * Project a read-only suite-progress snapshot onto the owner-only minimal allowlist DTO (idea-4491).
 * - Opaque reader keys only; never raw PIDs, queue IDs, host paths, filenames, commands, or output.
 * - Attributes per-job items strictly against a unique canonical verified roster agent with exactly one
 *   registered normalized team match (even without `?team`); rejects ambiguous/duplicate, non-canonical,
 *   unverified, teamless, and unavailable/empty-registry attribution, and limits archived attribution to
 *   `finished`/`stale` while keeping global machine `queueTotal` and per-waiter `position`/`total` intact.
 */
export function projectSuiteProgressSnapshot(snapshot, agents, { team = null, lane = null, validTeams = null } = {}) {
  if (!snapshot || snapshot.available !== true) {
    return unavailableSuiteProgressResponse(snapshot?.observedAt, snapshot?.unavailableReason);
  }
  const validTeamSet = indexRegisteredTeams(validTeams);
  const rosterById = new Map();
  const rosterByNormId = new Map();
  const ambiguousNormIds = new Set();
  if (Array.isArray(agents)) {
    for (let i = 0; i < agents.length; i++) {
      const rec = agents[i]?.agent ?? agents[i];
      if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
      const rawId = typeof rec.id === "string" ? rec.id : null;
      const trimmed = rawId ? rawId.trim() : "";
      if (!trimmed) continue;
      const norm = trimmed.toLowerCase();
      if (ambiguousNormIds.has(norm)) continue;
      if (rosterByNormId.has(norm)) {
        const prev = rosterByNormId.get(norm);
        if (prev) rosterById.delete(prev);
        rosterByNormId.delete(norm);
        ambiguousNormIds.add(norm);
        continue;
      }
      if (rawId !== trimmed || !SUITE_PROGRESS_AGENT_ID_RE.test(rawId)) {
        ambiguousNormIds.add(norm);
        continue;
      }
      rosterByNormId.set(norm, rawId);
      rosterById.set(rawId, rec);
    }
  }
  const scopeTeam = suiteNormLabel(team);
  const scopeLane = suiteNormLabel(lane);
  const rawItems = Array.isArray(snapshot.items) ? snapshot.items : [];
  const items = [];
  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    if (!item || typeof item !== "object") continue;
    if (typeof item.key !== "string" || !SUITE_PROGRESS_KEY_RE.test(item.key)) continue;
    if (typeof item.phase !== "string" || !SUITE_PROGRESS_PHASES.has(item.phase)) continue;
    if (typeof item.agentId !== "string" || !SUITE_PROGRESS_AGENT_ID_RE.test(item.agentId)) continue;
    if (ambiguousNormIds.has(item.agentId.toLowerCase())) continue;
    const verified = rosterById.get(item.agentId) ?? null;
    if (!verified) continue;
    const labels =
      verified.labels && typeof verified.labels === "object" && !Array.isArray(verified.labels)
        ? verified.labels
        : null;
    if (!labels) continue;
    const agentTeam = suiteNormLabel(labels.team);
    if (!agentTeam || agentTeam === "_unassigned" || !SUITE_PROGRESS_TEAM_RE.test(agentTeam)) continue;
    if (!validTeamSet.has(agentTeam)) continue;
    const archived = Boolean(verified.archivedAt);
    if (archived && !SUITE_PROGRESS_ARCHIVED_PHASES.has(item.phase)) continue;
    const agentLane = suiteNormLabel(labels.lane || labels.lead);
    if (scopeTeam && agentTeam !== scopeTeam) continue;
    if (scopeLane && agentLane !== scopeLane) continue;
    const base = {
      key: item.key,
      phase: item.phase,
      agentId: verified.id,
      team: agentTeam,
      lane: agentLane,
      workId: suiteCleanLabel(labels["vs.work-id"]),
      archived,
      full: typeof item.full === "boolean" ? item.full : null,
    };
    if (item.phase === "waiting") {
      items.push({
        ...base,
        joinedAt: suiteFiniteNum(item.joinedAt),
        beatAt: suiteFiniteNum(item.beatAt),
        position: suiteFiniteNum(item.position),
        total: suiteFiniteNum(item.total),
      });
    } else if (item.phase === "acquired") {
      items.push({
        ...base,
        startedAt: suiteFiniteNum(item.startedAt),
      });
    } else if (item.phase === "running") {
      const filesSeenIncomplete = item.filesSeenIncomplete === true;
      items.push({
        ...base,
        startedAt: suiteFiniteNum(item.startedAt),
        lastEventAt: suiteFiniteNum(item.lastEventAt),
        filesSeen: filesSeenIncomplete ? null : suiteFiniteNum(item.filesSeen),
        filesSeenIncomplete,
      });
    } else if (item.phase === "finished") {
      items.push({
        ...base,
        startedAt: suiteFiniteNum(item.startedAt),
        finishedAt: suiteFiniteNum(item.finishedAt),
        result: projectSuiteResult(item.result),
      });
    } else if (item.phase === "stale") {
      const reason =
        typeof item.reason === "string" && SUITE_PROGRESS_STALE_REASONS.has(item.reason)
          ? item.reason
          : null;
      const staleItem = { ...base, reason };
      const joinedAt = suiteFiniteNum(item.joinedAt);
      const beatAt = suiteFiniteNum(item.beatAt);
      const startedAt = suiteFiniteNum(item.startedAt);
      const finishedAt = suiteFiniteNum(item.finishedAt);
      const result = projectSuiteResult(item.result);
      if (joinedAt !== null || beatAt !== null) {
        staleItem.joinedAt = joinedAt;
        staleItem.beatAt = beatAt;
      }
      if (startedAt !== null) staleItem.startedAt = startedAt;
      if (finishedAt !== null) staleItem.finishedAt = finishedAt;
      if (result !== null) staleItem.result = result;
      items.push(staleItem);
    }
  }
  return {
    available: true,
    observedAt: suiteFiniteNum(snapshot.observedAt) ?? Date.now(),
    queueTotal: suiteNonNegInt(snapshot.queueTotal),
    items,
  };
}

export const SLIM_ARCHIVED_LABEL_KEYS = Object.freeze([
  "team", "lane", "lead", "role", "topic", "ord", "job", "squad", "orphan",
  "profile", "digestFor", "vs.parent", "paseo.parent-agent-id", "vs.inbox-card-id",
  "vs.model", "vs.handoff-from", "vs.auto-archived", "backend",
]);
const SLIM_ARCHIVED_LABEL_SET = new Set(SLIM_ARCHIVED_LABEL_KEYS);
const ARCHIVED_QUERY_KEYS = ["slim", "limit", "offset", "q", "team", "teamLanes", "lane", "since", "until", "includeUndated", "sort"];

export const hasArchivedQueryParams = (searchParams) => ARCHIVED_QUERY_KEYS.some((k) => searchParams.has(k));

export function slimArchivedAgent(a) {
  const labels = {};
  const src = a?.labels && typeof a.labels === "object" ? a.labels : null;
  if (src) {
    for (const [k, v] of Object.entries(src)) {
      if (SLIM_ARCHIVED_LABEL_SET.has(k) && v !== undefined && v !== null) labels[k] = v;
    }
  }
  return {
    id: a.id,
    provider: a.provider,
    model: a.model ?? null,
    cwd: a.cwd,
    title: a.title,
    status: a.status,
    ...(a.createdAt ? { createdAt: a.createdAt } : {}),
    ...(a.updatedAt ? { updatedAt: a.updatedAt } : {}),
    archivedAt: a.archivedAt,
    labels,
    ...(a.backend ? { backend: a.backend } : {}),
  };
}

const parseListParam = (raw) => {
  if (!raw) return null;
  const set = new Set(String(raw).split(",").map((s) => s.trim().toLowerCase()).filter(Boolean));
  return set.size ? set : null;
};

/**
 * Filter, sort (newest first), page, and optionally slim archived agents from a roster snapshot.
 * Called only when query params are present on GET /__vibesquad/runner/agents?archived=1, keeping
 * the bare ?archived=1 response shape unchanged.
 */
export function queryArchivedAgents(all, searchParams) {
  const slim = searchParams.get("slim") === "1";
  const sort = searchParams.get("sort") === "updated" ? "updated" : "archived";
  const team = (searchParams.get("team") ?? "").trim().toLowerCase();
  const teamLanes = parseListParam(searchParams.get("teamLanes"));
  const lanes = parseListParam(searchParams.get("lane"));
  const qTerms = (searchParams.get("q") ?? "").trim().toLowerCase().split(/\s+/).filter(Boolean);
  const rawSince = searchParams.get("since");
  const rawUntil = searchParams.get("until");
  const since = rawSince != null && rawSince !== "" ? Number(rawSince) : NaN;
  const until = rawUntil != null && rawUntil !== "" ? Number(rawUntil) : NaN;
  const hasSince = Number.isFinite(since);
  const hasUntil = Number.isFinite(until);
  const includeUndated = searchParams.get("includeUndated") === "1";
  const offset = Math.max(0, Number.parseInt(searchParams.get("offset") ?? "0", 10) || 0);
  const limit = searchParams.has("limit")
    ? Math.min(200, Math.max(0, Number.parseInt(searchParams.get("limit") ?? "50", 10) || 0))
    : 50;

  const matched = [];
  for (let i = 0; i < all.length; i++) {
    const a = all[i];
    if (!a?.archivedAt) continue;
    if (team || lanes || teamLanes) {
      const lb = a.labels && typeof a.labels === "object" ? a.labels : {};
      const aTeam = String(lb.team ?? "").trim().toLowerCase();
      const aLane = String(lb.lane || lb.lead || "").trim().toLowerCase();
      if (lanes) {
        if ((team && aTeam !== team) || !lanes.has(aLane)) continue;
      } else if (team) {
        if (aTeam !== team && !(aTeam === "" && teamLanes?.has(aLane))) continue;
      } else if (teamLanes && !teamLanes.has(aLane)) {
        continue;
      }
    }
    if (hasSince || hasUntil) {
      const t = a.updatedAt ? Date.parse(a.updatedAt) : NaN;
      if (!Number.isFinite(t)) {
        if (!includeUndated) continue;
      } else {
        if (hasSince && t < since) continue;
        if (hasUntil && t >= until) continue;
      }
    }
    if (qTerms.length) {
      const lb = a.labels && typeof a.labels === "object" ? a.labels : {};
      const parts = [a.title, a.id, a.model, a.provider, a.cwd];
      for (const [k, v] of Object.entries(lb)) parts.push(`${k}=${v}`);
      const hay = parts.filter(Boolean).join("\n").toLowerCase();
      let ok = true;
      for (let j = 0; j < qTerms.length; j++) {
        if (!hay.includes(qTerms[j])) { ok = false; break; }
      }
      if (!ok) continue;
    }
    matched.push(a);
  }

  const total = matched.length;
  if (limit === 0) {
    return { enabled: true, ...(slim ? { slim: true } : {}), agents: [], total, hasMore: total > offset, nextOffset: total > offset ? offset : null };
  }

  const tsOf = (a) => {
    const raw = sort === "updated" ? (a.updatedAt ?? a.archivedAt) : a.archivedAt;
    const t = raw ? Date.parse(raw) : NaN;
    return Number.isFinite(t) ? t : 0;
  };
  matched.sort((a, b) => (tsOf(b) - tsOf(a)) || String(b.id ?? "").localeCompare(String(a.id ?? "")));
  const slice = matched.slice(offset, offset + limit);
  const agents = slim ? slice.map(slimArchivedAgent) : slice;
  const hasMore = offset + slice.length < total;
  return {
    enabled: true,
    ...(slim ? { slim: true } : {}),
    agents,
    total,
    hasMore,
    nextOffset: hasMore ? offset + slice.length : null,
  };
}

/**
 * GET /__vibesquad/runner/events: SSE of roster upserts, timeline appends and status transitions (RunnerBackend.subscribeEvents).
 * The backend starts it with the full roster; the listener, heartbeat and runner stream are released when the client goes away.
 */
function streamEvents(req, res, backend, heartbeatMs = HEARTBEAT_MS, filter = null, extra = null) {
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache, no-transform", connection: "keep-alive", "x-accel-buffering": "no" });
  res.write(": ok\n\n");
  const write = (ev) => { if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify(ev)}\n\n`); };
  // E6a: a filter maps one backend event to the events this client may see (0..n); without one every event goes out as is.
  const send = filter ? (ev) => { for (const out of filter(ev)) write(out); } : write;
  let off = null;
  let offExtra = null;
  let closed = false;
  const beat = setInterval(() => { if (!res.writableEnded && !res.destroyed) res.write(': hb\n\ndata: {"kind":"hb"}\n\n'); }, heartbeatMs); // comment for proxies; data event so the browser watchdog sees activity
  beat.unref?.();
  const cleanup = () => {
    if (closed) return;
    closed = true;
    clearInterval(beat);
    off?.();
    offExtra?.();
  };
  req.on("close", cleanup);
  res.on("close", cleanup);
  // The backend delivers the initial roster itself, in order with live events. A runner that is down yields
  // { kind: "disconnected" } (never an empty roster), so the browser keeps the agents it has.
  off = backend.subscribeEvents(send);
  // L1: `extra(write)` subscribes a side source written as is (never through `filter`), e.g. a tester's own thread ticks.
  if (extra) offExtra = extra(write);
  if (closed) {
    off();
    offExtra?.();
  }
}

/** What the browser reads on boot: the runner is always on (every lane runs on it). */
export async function runnerStatus() {
  return { enabled: true };
}

/**
 * `caller` (X1c): the middleware's resolved caller. The middleware admits only the owner and allow-listed agent routes here.
 * An agent caller is forwarded to the runner as that agent ({ id, token }), so the runner's scope rules decide (team, parent,
 * role, protected meta); `owner: true` on input is only ever set for the owner. The body can never name the caller.
 */
export async function handleRunnerApi(req, res, { readBody, sendJson, backend = sharedRunnerBackend(), status = runnerStatus, caller = callerOf(req), testerTeams = null, rootDir, appendLog, homeDir, suiteProgressReader = null, teamsRegistryReader = null }) {
  // E6a: a bug-tester device never reaches the owner/agent code below (deny-by-default, its own scoped handler).
  if (caller?.kind === "tester") return handleTesterRunnerApi(req, res, { readBody, sendJson, backend, caller, testerTeams });
  const agent = caller?.kind === "agent" ? { id: caller.id, token: caller.token } : null;
  const as = agent ? { caller: agent } : {};
  try {
    const rawPathname = (req.url ?? "").split("?")[0];
    const parts = rawPathname.slice(PREFIX.length).split("/").filter(Boolean);
    const url = new URL(req.url, "http://x");
    if (rawPathname === SUITE_PROGRESS_PATH) {
      res.setHeader?.("Cache-Control", "no-store");
      if (caller?.kind !== "owner") return sendJson(res, 403, { error: "owner-only" });
      if (cookieReadOriginRefusal(req)) return sendJson(res, 403, { error: CROSS_SITE_ERROR });
      if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
      let snapshot;
      try {
        const reader = suiteProgressReader ?? sharedSuiteProgressReader();
        snapshot =
          typeof reader === "function"
            ? await reader()
            : typeof reader.readAsync === "function"
              ? await reader.readAsync()
              : await reader.read();
      } catch {
        return sendJson(res, 503, unavailableSuiteProgressResponse(Date.now(), "read-error"));
      }
      if (!snapshot || snapshot.available !== true) {
        return sendJson(
          res,
          503,
          unavailableSuiteProgressResponse(snapshot?.observedAt, snapshot?.unavailableReason),
        );
      }
      const rawItems = Array.isArray(snapshot.items) ? snapshot.items : [];
      let agents = [];
      if (rawItems.some((it) => typeof it?.agentId === "string" && it.agentId.trim())) {
        try {
          const listed = await backend.listAgents({ filter: { includeArchived: true } });
          agents = Array.isArray(listed) ? listed : [];
        } catch {
          return sendJson(res, 503, unavailableSuiteProgressResponse(snapshot.observedAt, "roster-unavailable"));
        }
      }
      let validTeams = [];
      if (agents.length > 0) {
        try {
          let registered = null;
          if (typeof teamsRegistryReader === "function") {
            registered = await teamsRegistryReader(rootDir);
          } else if (typeof rootDir === "string" && rootDir) {
            const resolved = resolveTeamsRegistry(rootDir);
            if (resolved && !resolved.example && typeof resolved.file === "string" && resolved.file) {
              const res = readJsonFileWithBom(resolved.file, {
                label: "teams.json",
                fallback: null,
                recordWarning: true,
                rewriteBom: false,
              });
              registered = res.ok && Array.isArray(res.data?.teams) ? res.data.teams : [];
            }
          }
          if (Array.isArray(registered)) validTeams = registered;
        } catch {
          validTeams = [];
        }
      }
      const team = url.searchParams.get("team");
      const lane = url.searchParams.get("lane");
      return sendJson(res, 200, projectSuiteProgressSnapshot(snapshot, agents, { team, lane, validTeams }));
    }
    if (parts[0] === "undelivered-owner-inputs" && parts.length === 1) {
      if (caller?.kind !== "owner") return sendJson(res, 403, { error: "owner-only" });
      res.setHeader?.("Cache-Control", "no-store");
      if (req.method === "GET") {
        const team = url.searchParams.get("team")?.trim().toLowerCase();
        const lane = url.searchParams.get("lane")?.trim().toLowerCase();
        if (!team || !lane) return sendJson(res, 400, { error: "Squad and lane are required" });
        return sendJson(res, 200, await backend.listUndeliveredOwnerInputs(team, lane));
      }
      if (req.method === "POST") {
        const body = await readBody(req);
        if (typeof body?.agentId !== "string" || !ID_RE.test(body.agentId) || !Number.isSafeInteger(body.seq)) return sendJson(res, 400, { error: "Invalid owner message reference" });
        return sendJson(res, 200, await backend.dismissOwnerInput({ agentId: body.agentId, seq: body.seq }));
      }
    }
    if (parts[0] === "status") return sendJson(res, 200, await status());
    if (parts[0] === "events" && parts.length === 1 && req.method === "GET") {
      // Connect-only: the VS server's supervisor owns the runner; the stream retries until it is up.
      // @Dra M3b fix4 H1: only the owner sees a mock seat's lifecycle text (a failed turn's error can be the next mock).
      if (caller?.kind === "owner") {
        return streamEvents(
          req,
          res,
          backend,
          HEARTBEAT_MS,
          null,
          (write) => onCommitmentChange(({ teamId, laneId, updatedAt }) => write({ kind: "commitments", teamId, laneId, updatedAt }), homeDir ? { rootDir: homeDir } : undefined),
        );
      }
      // @Dra M3b fix5 M1: an unlabelled ev.agent (snapshotFor placeholder) falls through to the known record; neither labelled
      // = a seat for turn_ended / upstream_exit (seatOfStreamEvent fails closed).
      const seatOf = (ev) => seatOfStreamEvent(ev, backend.live?.known?.get?.(ev.agentId));
      return streamEvents(req, res, backend, HEARTBEAT_MS, (ev) => [redactSeatStreamEvent(ev, seatOf)]);
    }
    if (parts[0] === "agents" && parts.length === 1 && req.method === "GET") {
      if (url.searchParams.get("archived") === "1") {
        const all = await backend.listAgents({ filter: { includeArchived: true } }).catch(() => []);
        if (hasArchivedQueryParams(url.searchParams)) {
          return sendJson(res, 200, queryArchivedAgents(all, url.searchParams));
        }
        return sendJson(res, 200, { enabled: true, agents: all.filter((a) => a.archivedAt) });
      }
      const agents = await backend.listAgents().catch(() => []); // runner not started yet = no agents
      return sendJson(res, 200, { enabled: true, agents: backend.overlay ? agents.map((a) => backend.overlay(a)) : agents });
    }
    if (parts[0] === "review-waiver" && parts.length === 1 && ["GET", "POST", "DELETE"].includes(req.method)) {
      const result = await ownerReviewWaiver(req.method, { caller, backend, readInput: () => readBody(req) });
      if (req.method === "GET") res.setHeader?.("Cache-Control", "no-store");
      return sendJson(res, req.method === "POST" ? 201 : 200, result);
    }
    if (parts[0] === "worker-prefix-trial" && parts.length === 1 && ["GET", "POST"].includes(req.method)) {
      const body = req.method === "POST" ? await readBody(req) : undefined;
      res.setHeader?.("Cache-Control", "no-store");
      return sendJson(res, 200, ownerWorkerPrefixTrial(req.method, { caller, body }));
    }
    if (parts[0] === "sweep" && parts.length === 1 && req.method === "POST") {
      // B3: the 5-min long-done worker sweep, run once over every Squad. Dry run unless the body says apply:true.
      const body = await readBody(req);
      const host = await backend.hookHost();
      if (!host?.sweepDoneWorkersReport) return sendJson(res, 503, { error: "hooks are not running on this server" });
      return sendJson(res, 200, await host.sweepDoneWorkersReport({ apply: body?.apply === true }));
    }
    if (parts[0] === "spawn" && req.method === "POST") {
      if (agent && verifiedReadOnlySpawnCaller(caller)) return sendJson(res, 403, { error: READ_ONLY_SPAWN_ERROR });
      // idea-1214: every agent spawn lands here (RunnerBackend.createAgent in an agent process delegates to this route). The
      // backend runs before("agent.create") in this server, then calls the runner with the bearer + the verified agent's
      // headers, the only agent POST /agents the runner accepts. A body `caller` is never read; only the known keys pass.
      const { config, initialPrompt, prompt, labels, env, serverPing } = (await readBody(req)) ?? {};
      const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
      for (const [k, v] of Object.entries({ config, labels, env })) if (v !== undefined && !isObj(v)) return sendJson(res, 400, { error: `spawn: ${k} must be an object` });
      const stripRestartLabels = (src) => {
        if (!src) return src;
        const out = { ...src };
        for (const k of Object.keys(out)) if (/^(vs\.restarted-|vs\.restart-)/i.test(k)) delete out[k];
        return out;
      };
      const spawnReq = {
        config: agent && config?.labels ? { ...config, labels: stripRestartLabels(config.labels) } : config,
        initialPrompt,
        prompt,
        labels: agent && labels ? stripRestartLabels(labels) : labels,
        env,
        ...(!agent && serverPing === true ? { serverPing: true } : {}),
      };
      for (const k of Object.keys(spawnReq)) if (spawnReq[k] === undefined) delete spawnReq[k];
      return sendJson(res, 201, { agent: await backend.createAgent({ ...spawnReq, ...as }) });
    }
    if (parts[0] === "agents" && ID_RE.test(parts[1] ?? "")) {
      const id = parts[1];
      const action = parts[2];
      if (req.method === "GET" && action === "timeline") {
        const limit = Number(url.searchParams.get("limit") ?? 0) || undefined;
        const before = url.searchParams.get("direction") === "before" ? Number(url.searchParams.get("cursor")) : NaN;
        const opts = Number.isFinite(before) ? { limit, direction: "before", cursor: { epoch: "runner", seq: before } } : { limit };
        // @Dra M3b fix5 H1: the backend stubs a seat for everyone; only the owner's own read carries the owner capability.
        if (caller?.kind === "owner") opts.seatOwner = SEAT_OWNER_READ;
        const page = await backend.fetchAgentTimeline(id, opts);
        // @Dra M3b fix2 H1: a mock seat's transcript (owner HTML / spec in, next mock out) is owner-only. Any other caller
        // (read-only loopback, verified agent) gets the redacted stub. Only non-owners pay the record read.
        if (caller?.kind !== "owner" && isSeatTranscript(backend.live?.known?.get?.(id) ?? (await backend.fetchAgent(id))?.agent)) return sendJson(res, 200, redactSeatTimeline(page));
        return sendJson(res, 200, page);
      }
      if (req.method === "GET" && !action) return sendJson(res, 200, await backend.fetchAgent(id));
      if (req.method === "POST") {
        if (agent && (action === "resume" || action === "unarchive") && verifiedReadOnlySpawnCaller(caller)) {
          return sendJson(res, 403, { error: READ_ONLY_SPAWN_ERROR });
        }
        const body = await readBody(req);
        if (action === "input") {
          // steerOnly (idea-169/214): join the agent's open turn or drop; never starts, resumes or revives a turn. The runner's
          // answer ({ delivered, reason? }) goes back to the caller so it learns whether the steer was dropped.
          const steerOnly = body?.steerOnly === true;
          const inputText = String(body?.text ?? "");
          const trimmedInput = inputText.trim();
          const isOwnerChat = caller?.kind === "owner" && !agent && !steerOnly && Boolean(trimmedInput);
          const resend = body?.resendOwnerInput;
          if (resend !== undefined && (!isOwnerChat || typeof resend?.agentId !== "string" || !ID_RE.test(resend.agentId) || !Number.isSafeInteger(resend.seq))) {
            return sendJson(res, 400, { error: "Invalid owner message reference" });
          }
          let targetAgent = null;
          let targetFetched = false;
          const resolveTargetAgent = async () => {
            if (targetFetched) return targetAgent;
            targetFetched = true;
            targetAgent = backend.live?.known?.get?.(id) ?? null;
            if (!targetAgent && typeof backend.fetchAgent === "function") {
              targetAgent = (await backend.fetchAgent(id).catch(() => null))?.agent ?? null;
            }
            return targetAgent;
          };
          // Only owner text directed to a pilot lead participates in reply delivery.
          let pilot = null;
          const pilotRootOpts = rootDir ? { rootDir } : undefined;
          if (!agent && !steerOnly && inputText && hasPilotLanes(pilotRootOpts)) {
            // Local registry check first: with no one-chat lane configured a Classic send makes no runner read at all (pre-B7
            // baseline). Pilot-ness needs the agent's lane labels, so with pilot lanes present use the backend's known-agent
            // snapshot and fetch only on a miss; only a pilot lead pays for the roster read.
            const target = await resolveTargetAgent();
            if (isPilotLead(target, pilotRootOpts)) pilot = target;
          }
          let verifiedRosterPromise = null;
          const readVerifiedRoster = () => {
            if (!verifiedRosterPromise) {
              verifiedRosterPromise = Promise.resolve().then(() => backend.listAgents());
            }
            return verifiedRosterPromise;
          };
          // w2-chat-answer-names-card: when the owner chats with an agent that has open non-action needs-you card(s)
          // in its lane/context, annotate the delivered prompt with card IDs and `vs log decision "<why>" --closes <id>`.
          // Button-only approval cards are never annotated or closable by chat.
          let deliveredText = inputText;
          if (isOwnerChat && !trimmedInput.startsWith("/")) {
            try {
              const teams = loadTeamsRegistry(rootDir);
              if (teams.length > 0) {
                const target = await resolveTargetAgent();
                if (target?.id) {
                  const roster = backend.live?.known instanceof Map && backend.live.known.size > 0
                    ? (backend.live.known.has(target.id) ? [...backend.live.known.values()] : [...backend.live.known.values(), target])
                    : [target];
                  deliveredText = await annotateOwnerChatForOpenDecisions({
                    text: inputText,
                    target,
                    agents: roster,
                    listAgents: readVerifiedRoster,
                    teams,
                    ...(homeDir ? { homeDir } : {}),
                  });
                }
              }
            } catch (err) {
              console.warn(`[vibesquad] open-decision chat annotation failed for ${id}: ${err?.message ?? err}`);
            }
          }
          let sendResult = null;
          const send = async (text, opts) => {
            sendResult = await backend.sendAgentPrompt(id, text, {
              ...opts,
              clientMsgId: body?.clientMsgId,
              images: Array.isArray(body?.images) ? body.images : undefined,
              activeTurnBehavior: !steerOnly && body?.activeTurnBehavior === "interrupt" ? "interrupt" : undefined,
              // Only the owner's composer is a human send; an agent's send is forwarded as that agent (the runner sets
              // senderId from the verified caller, ignores a body `owner`, and downgrades an interrupt it may not cancel).
              // Also pass the verified agent id as senderId on non-steerOnly sends so same-Squad sends redirect like MCP.
              owner: !agent,
              ...(isOwnerChat && text !== inputText ? { ownerText: inputText } : {}),
              ...(isOwnerChat && body?.queueAfterTurn === true ? { queueAfterTurn: true } : {}),
              ...(resend ? { resendOwnerInput: resend } : {}),
              ...(agent && !steerOnly ? { senderId: agent.id } : {}),
              ...(steerOnly ? { steerOnly: true } : {}),
              ...as,
            });
            return sendResult;
          };
          const pilotChatOpts = {
            ...(rootDir ? { rootDir } : {}),
            ...(homeDir ? { baseHome: homeDir } : {}),
            clientMsgId: body?.clientMsgId,
          };
          let r;
          if (pilot) {
            try {
              r = await sendPilotChat(pilot, readVerifiedRoster, deliveredText, send, pilotChatOpts);
            } catch (err) {
              if (!isOwnerChat || err?.code !== "PILOT_LEAD_CHANGED") throw err;
              // The roster changed before any pilot ticket was opened. Let the normal send record the stale input.
              pilot = null;
              r = await send(deliveredText);
            }
          } else {
            r = await send(deliveredText);
          }
          if (pilot && !r?.ok) return sendJson(res, 503, { error: "Pilot input was not accepted" });
          // One Chat K6: auto-create one "ask" commitment per owner message to a lane coordinator.
          // Idempotent on sourceMsgId; skips agent-to-agent sends, slash commands, and empty text.
          // A store failure logs a warning and never blocks delivery.
          if (caller?.kind === "owner" && pilot && r?.ok && r.scope && trimmedInput && !trimmedInput.startsWith("/")) {
            try {
              const replyFallback = r.replySourceMsgId || `r:${r.seq}`;
              const rawClientMsgId = typeof body?.clientMsgId === "string" ? body.clientMsgId.trim() : "";
              const sourceMsgId = r.sourceMsgId
                || (isClientMsgId(rawClientMsgId) ? `c:${rawClientMsgId}` : replyFallback);
              const fallbackSourceMsgId = sourceMsgId.startsWith("c:")
                ? clientCollisionSourceId(sourceMsgId, trimmedInput)
                : undefined;
              const added = await addCommitment(
                r.scope,
                {
                  kind: "ask",
                  title: formatAutoIntakeTitle(trimmedInput),
                  sourceMsgId,
                  ...(fallbackSourceMsgId && fallbackSourceMsgId !== sourceMsgId ? { fallbackSourceMsgId } : {}),
                  sourceText: trimmedInput,
                  sourceIndex: 0,
                  origin: "owner-intake",
                },
                homeDir ? { rootDir: homeDir } : {},
              );
              if (
                added?.commitment?.sourceMsgId
                && added.commitment.sourceMsgId !== sourceMsgId
                && Number.isSafeInteger(r.seq)
              ) {
                await recordReplySourceMsgId(
                  { ...r.scope, ...(homeDir ? { baseHome: homeDir } : {}) },
                  r.seq,
                  added.commitment.sourceMsgId,
                );
              }
            } catch (err) {
              console.warn(`[vibesquad] auto-intake commitment failed for ${id}: ${err?.message ?? err}`);
            }
          }
          if (steerOnly) return sendJson(res, 200, { ok: true, delivered: r?.delivered === true, ...(r?.reason ? { reason: r.reason } : {}) });
          const ack = pilot ? sendResult : r;
          const hasWaitMeta = ack && typeof ack === "object" && (ack.queued === true || ack.deliveryBlocked === true || ack.waitReason != null);
          return sendJson(res, 200, {
            ok: true,
            ...(ack?.redirectedTo ? { redirectedTo: ack.redirectedTo } : {}),
            ...(hasWaitMeta ? {
              ...(ack.queued !== undefined ? { queued: ack.queued } : {}),
              ...(ack.ahead !== undefined ? { ahead: ack.ahead } : {}),
              ...(ack.waitReason !== undefined ? { waitReason: ack.waitReason } : {}),
              ...(ack.waitNext !== undefined ? { waitNext: ack.waitNext } : {}),
              ...(ack.steerEffect !== undefined ? { steerEffect: ack.steerEffect } : {}),
              ...(ack.deliveryBlocked !== undefined ? { deliveryBlocked: ack.deliveryBlocked } : {}),
            } : {}),
          });
        }
        else if (action === "cancel") await backend.cancelAgent(id, caller?.kind === "owner" ? { ...as, owner: true } : as);
        else if (action === "archive") await backend.archiveAgent(id, as);
        else if (action === "unarchive") {
          const force = caller?.kind === "owner" && body?.force === true;
          await backend.unarchiveAgent(id, force ? { ...as, force: true } : as);
        }
        else if (action === "resume") {
          if (agent) {
            const { agent: target } = await backend.fetchAgent(id);
            if (!target) return sendJson(res, 404, { error: "no such agent" });
            const targetTeam = target.labels?.team;
            if (caller.team) assertTeamCanStart(caller.team, rootDir);
            if (targetTeam && targetTeam !== caller.team) assertTeamCanStart(targetTeam, rootDir);
          }
          // Reopens a lost/parked agent in place (same id and history); status stays "closed" when it is not resumable.
          const resumeAs = agent ? { caller: { ...as.caller, viaServer: true } } : (caller?.kind === "owner" ? { ...as, owner: true } : as);
          return sendJson(res, 200, { ok: true, agent: await backend.refreshAgent(id, resumeAs) });
        }
        else if (action === "meta") {
          // Check before updateAgent projects the body onto name and labels.
          const hit = agent && protectedMetaIn(body);
          if (hit) return sendJson(res, 403, { error: `an agent may not set ${hit.join(", ")} (admin only)` });
          await backend.updateAgent(id, body, as);
        }
        else if (action === "config") {
          if (agent) return sendJson(res, 403, { error: "config is owner-only" }); // not on AGENT_WRITE_ALLOWLIST; belt and braces
          if (body?.model) await checkPoolBudget(budgetPool(null, body.model), undefined, body.model);
          return sendJson(res, 200, { ok: true, ...(await backend.setAgentConfig(id, body ?? {})) }); // model / mode / thinking: applies from the next turn
        }
        else return sendJson(res, 404, { error: "not found" });
        return sendJson(res, 200, { ok: true });
      }
    }
    return sendJson(res, 404, { error: "not found" });
  } catch (err) {
    return sendJson(res, err?.status && err.status >= 400 ? err.status : 500, { error: String(err?.message ?? err), ...((err?.spawnRefused && err.code) || (err?.status === 409 && (err.code === OWNER_RESEND_CONFLICT || err.code === "OWNER_STOPPED")) ? { code: err.code } : {}) });
  }
}

// ---- E6a: the bug-tester's window onto the runner (docs/PLAN_E6_TESTER_ROLES.md) ----
// A bug-tester device sees exactly the bug-intake agent (pickBugIntakeAgent: the bug lane's front-door Buddy, else its Lead)
// of each Squad on its allowedTeams, as a stripped record; reads only messages; writes only plain, non-owner input to that
// agent. Every other runner route is 403. Deny-by-default: a route is answered only when it matches a case below exactly.

export const TESTER_MESSAGE_TYPES = Object.freeze(["user_message", "assistant_message"]);
const TESTER_INPUT_MAX_CHARS = 8000;
const TESTER_TIMELINE_MAX = 200;
const testerForbidden = (why = "forbidden: bug-tester device cannot access this route") => Object.assign(new Error(why), { status: 403 });

/**
 * The chat prefix every tester message carries (server-stamped; a body can never drop or change it): `[Alpha Tester · <name>] `,
 * or `[Alpha Tester · <name> · card:<cardId>] ` for a line about one of the caller's cards (the handler checks ownership).
 * Brackets, line breaks and "·" are blanked out of the name so a device name can never forge a card tag or close the stamp.
 */
export const testerChatPrefix = (name, cardId = null) => {
  const n = String(name ?? "").replace(/[\r\n[\]·]/g, " ").replace(/\s+/g, " ").trim() || "tester";
  const card = typeof cardId === "string" && /^idea-\d{1,12}$/.test(cardId) ? ` · card:${cardId}` : "";
  return `[Alpha Tester · ${n}${card}] `;
};

/** `text` with the caller's prefix in front (once). */
export function stampTesterText(caller, text, { cardId = null } = {}) {
  const prefix = testerChatPrefix(caller?.name, cardId);
  const t = String(text ?? "").trim();
  return t.startsWith(prefix) ? t : `${prefix}${t}`;
}

/** The team records a tester may reach: `testerTeams` (array or () => array), filtered again to caller.allowedTeams. */
export function testerTeamRecords(caller, testerTeams) {
  let list = typeof testerTeams === "function" ? testerTeams() : testerTeams;
  if (!Array.isArray(list)) list = [];
  const allowed = new Set((caller?.allowedTeams ?? []).map((t) => String(t).trim().toLowerCase()));
  return list.filter((t) => t && allowed.has(String(t.id ?? "").trim().toLowerCase()));
}

/** id -> agent record of the allowed bug-intake agent(s) among `agents`, one per allowed Squad at most. */
export function testerIntakeAgents(agents, teams) {
  const out = new Map();
  const list = Array.isArray(agents) ? agents.map((a) => a?.agent ?? a).filter(Boolean) : [];
  for (const team of teams) {
    const a = pickBugIntakeAgent(list, team);
    if (a?.id && !a.archivedAt) out.set(a.id, a);
  }
  return out;
}

const redactText = (t) => redactHostPathTokens(String(t ?? ""));

/** The only agent fields a tester sees: id, title, status, team/lane/role labels, timestamps. No cwd, prompt, provider, paths. */
export function testerAgentView(a) {
  if (!a || typeof a !== "object") return null;
  const labels = {};
  for (const k of ["team", "lane", "role"]) if (typeof a.labels?.[k] === "string") labels[k] = a.labels[k];
  return {
    id: String(a.id ?? ""),
    title: redactText(a.title ?? ""),
    status: typeof a.status === "string" ? a.status : "unknown",
    labels,
    ...(typeof a.createdAt === "string" ? { createdAt: a.createdAt } : {}),
    ...(typeof a.updatedAt === "string" ? { updatedAt: a.updatedAt } : {}),
  };
}

/** Timeline entries a tester may read: user/assistant messages only, text redacted, no images or other item fields. */
export function testerTimelineEntries(entries) {
  return (Array.isArray(entries) ? entries : [])
    .filter((e) => TESTER_MESSAGE_TYPES.includes(e?.item?.type))
    .map((e) => ({
      ...(typeof e.timestamp === "string" ? { timestamp: e.timestamp } : {}),
      ...(Number.isFinite(e.seqStart) ? { seqStart: e.seqStart } : {}),
      ...(Number.isFinite(e.seqEnd) ? { seqEnd: e.seqEnd } : {}),
      item: { type: e.item.type, text: redactText(e.item.text) },
    }));
}

/** A tester-safe window of `id`'s timeline: `{ entries, hasOlder, lastSeq?, startCursor }`, messages only. */
export async function fetchTesterTimeline(backend, id, { limit, before } = {}) {
  const n = Math.min(Math.max(Number(limit) || 0, 0), TESTER_TIMELINE_MAX) || TESTER_TIMELINE_MAX;
  const opts = Number.isFinite(before) ? { limit: n, direction: "before", cursor: { epoch: "runner", seq: before } } : { limit: n };
  const t = (await backend.fetchAgentTimeline(id, opts)) ?? {};
  return {
    entries: testerTimelineEntries(t.entries),
    hasOlder: t.hasOlder === true,
    ...(Number.isFinite(t.lastSeq) ? { lastSeq: t.lastSeq } : {}),
    startCursor: t.startCursor && Number.isFinite(t.startCursor.seq) ? { epoch: "runner", seq: t.startCursor.seq } : null,
  };
}

/**
 * PTO v1.2 T: the tester's own thread on `teamId`, in the runner timeline shape (so the Tester Desk's AgentDrawer keeps
 * working): `seqStart`/`seqEnd` are the per-device thread seq, not the agent's. Never the agent's raw timeline.
 */
export function testerOwnTimeline(caller, teamId, { limit, before } = {}) {
  const n = Math.min(Math.max(Number(limit) || 0, 0), TESTER_TIMELINE_MAX) || TESTER_TIMELINE_MAX;
  let lines = testerThreadLines(String(caller?.id ?? ""), teamId, readInboxCards());
  if (Number.isFinite(before)) lines = lines.filter((l) => l.seq < before);
  const page = lines.slice(-n);
  const entries = page.map((l) => ({
    ...(typeof l.ts === "string" ? { timestamp: l.ts } : {}),
    seqStart: l.seq,
    seqEnd: l.seq,
    item: { type: l.role === "user" ? "user_message" : "assistant_message", text: redactText(l.text) },
  }));
  return {
    entries,
    hasOlder: lines.length > page.length,
    ...(page.length ? { lastSeq: page[page.length - 1].seq } : {}),
    startCursor: page.length ? { epoch: "runner", seq: page[0].seq } : null,
  };
}

/** The allowed Squad whose bug-intake agent is `id` (one of `teams`), or null. */
const intakeTeamOf = (agents, teams, id) => teams.find((t) => pickBugIntakeAgent(agents, t)?.id === id) ?? null;

/** C0 controls and DEL out; \t and \n stay (a tester's line may be multi-line); \r goes too, so \r\n collapses to \n. */
const stripTesterControl = (s) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
/** A tester's chat text, sanitized: control chars stripped, prompt fences defanged, ``` runs broken (no fake code blocks). */
export function sanitizeTesterInput(text) {
  const t = stripTesterControl(text).trim();
  return defangPromptFences(t).replace(/`{3,}/g, (m) => "ʼ".repeat(m.length));
}

/** Send a tester's chat line to an allowed agent: prefixed, never owner, never interrupt / steer-only, no images. */
export async function sendTesterInput(backend, caller, id, text, { cardId = null } = {}) {
  if (typeof text !== "string") throw Object.assign(new Error("text must be a string"), { status: 400 });
  const t = sanitizeTesterInput(text);
  if (!t) throw Object.assign(new Error("text is required"), { status: 400 });
  if (t.length > TESTER_INPUT_MAX_CHARS) throw Object.assign(new Error(`text too long (${TESTER_INPUT_MAX_CHARS} chars max)`), { status: 413 });
  await backend.sendAgentPrompt(id, stampTesterText(caller, t, { cardId }), { owner: false });
}

const TESTER_PASS_EVENTS = new Set(["connected", "disconnected", "hb"]);

/**
 * The SSE filter for a tester: keeps its own id -> agent map from roster/agent/remove, re-derives the allowed bug-intake
 * set after each, and emits a fresh filtered roster whenever that set changes. Forwards connected/disconnected/hb, and
 * agent/remove/created/status only for an allowed id; drops permission, tools and any kind it does not know.
 * L1 (review rn-b4d883e5fad2): raw `timeline` events are dropped too, even for an allowed id. The bug-intake agent is shared
 * (owner chat, lane work, other testers), so its seq/type would leak their activity and turn counts. A tester's timeline
 * refetch is driven by { kind: "tester-thread", seq } instead, sent only for lines stored under its own device id.
 */
export function createTesterEventFilter(teamsOf) {
  const all = new Map();
  let allowed = new Map();
  let key = null;
  const recompute = () => {
    allowed = testerIntakeAgents([...all.values()], teamsOf());
    const k = [...allowed.keys()].sort().join(",");
    const changed = k !== key;
    key = k;
    return changed;
  };
  const roster = () => ({ kind: "roster", agents: [...allowed.values()].map(testerAgentView) });
  return (ev) => {
    const kind = ev?.kind;
    if (TESTER_PASS_EVENTS.has(kind)) return [{ kind }];
    if (kind === "roster") {
      all.clear();
      for (const a of Array.isArray(ev.agents) ? ev.agents : []) if (a?.id) all.set(a.id, a);
      recompute();
      return [roster()];
    }
    if (kind === "agent") {
      const a = ev.agent;
      if (!a?.id) return [];
      all.set(a.id, a);
      if (recompute()) return [roster()];
      return allowed.has(a.id) ? [{ kind: "agent", agent: testerAgentView(a) }] : [];
    }
    if (kind === "remove") {
      const id = ev.agentId;
      const was = allowed.has(id);
      all.delete(id);
      const changed = recompute();
      const out = was ? [{ kind: "remove", agentId: id }] : [];
      return changed ? [...out, roster()] : out;
    }
    if (kind === "created" || kind === "status") {
      if (!allowed.has(ev.agentId)) return [];
      const agent = testerAgentView(allowed.get(ev.agentId));
      return [kind === "status" ? { kind, agentId: ev.agentId, from: ev.from, to: ev.to, agent } : { kind, agentId: ev.agentId, agent }];
    }
    return [];
  };
}

/**
 * Review rn-630d32bc8390: concurrent GET /runner/events streams one tester device id may hold. Past it a new stream is
 * refused with 429 (the open ones are never touched): the Tester Desk's runnerBridge recreates a stream after any close with
 * backoff, so evicting the oldest instead would make a device with cap+1 tabs churn its streams forever, while a refusal
 * just backs the extra tab off until a slot frees. Owner streams are not counted; owner-playtest devices never stream.
 */
export const TESTER_STREAMS_PER_DEVICE = 4;
const testerStreams = new Map(); // deviceId -> open stream count
/** Open tester event streams for `deviceId` (tests and diagnostics). */
export const testerStreamCount = (deviceId) => testerStreams.get(deviceId) ?? 0;
/** Take one stream slot for `deviceId`: an idempotent release function, or null when the device is at the cap. */
function takeTesterStreamSlot(deviceId) {
  const n = testerStreamCount(deviceId);
  if (n >= TESTER_STREAMS_PER_DEVICE) return null;
  testerStreams.set(deviceId, n + 1);
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    const left = testerStreamCount(deviceId) - 1;
    if (left > 0) testerStreams.set(deviceId, left);
    else testerStreams.delete(deviceId);
  };
}

/** L1: the SSE side source for tester `deviceId`: { kind: "tester-thread", seq } per line stored under that device only. */
export const testerThreadTicks = (deviceId) => (write) =>
  onTesterThreadLine(deviceId, ({ seq }) => write({ kind: "tester-thread", ...(Number.isSafeInteger(seq) ? { seq } : {}) }));

/** E6a: handleRunnerApi for a bug-tester caller (see the block comment above). Never reaches the owner/agent branches. */
async function handleTesterRunnerApi(req, res, { readBody, sendJson, backend, caller, testerTeams }) {
  try {
    const path = (req.url ?? "").split("?")[0];
    if (!path.startsWith(PREFIX)) throw testerForbidden();
    const parts = path.slice(PREFIX.length).split("/"); // exact shape: an empty segment never matches below
    const url = new URL(req.url, "http://x");
    const teamsOf = () => testerTeamRecords(caller, testerTeams);
    const agentsNow = async () => {
      const list = await backend.listAgents().catch(() => []);
      return Array.isArray(list) ? list.map((a) => a?.agent ?? a).filter(Boolean) : [];
    };
    const allowedNow = async () => testerIntakeAgents(await agentsNow(), teamsOf());
    if (req.method === "GET" && parts.length === 1 && parts[0] === "status") return sendJson(res, 200, { enabled: true });
    if (req.method === "GET" && parts.length === 1 && parts[0] === "events") {
      const deviceId = String(caller.id);
      const release = takeTesterStreamSlot(deviceId);
      if (!release) {
        res.setHeader?.("retry-after", "15");
        throw Object.assign(new Error(`too many open event streams for this device (max ${TESTER_STREAMS_PER_DEVICE})`), { status: 429 });
      }
      // The slot rides on the side source: streamEvents' close cleanup (req or res close) unsubscribes the ticks and frees it.
      const ticks = testerThreadTicks(deviceId);
      const extra = (write) => {
        const off = ticks(write);
        return () => {
          off();
          release();
        };
      };
      try {
        return streamEvents(req, res, backend, HEARTBEAT_MS, createTesterEventFilter(teamsOf), extra);
      } catch (err) {
        release(); // idempotent: never leak a slot if the stream failed to start
        throw err;
      }
    }
    if (req.method === "GET" && parts.length === 1 && parts[0] === "agents") {
      if (url.searchParams.has("archived")) throw testerForbidden("forbidden: bug-tester device cannot list archived agents");
      return sendJson(res, 200, { enabled: true, agents: [...(await allowedNow()).values()].map(testerAgentView) });
    }
    if (parts[0] === "agents" && ID_RE.test(parts[1] ?? "") && parts.length <= 3) {
      const id = parts[1];
      const action = parts[2];
      const isRead = req.method === "GET" && (parts.length === 2 || action === "timeline");
      const isInput = req.method === "POST" && action === "input";
      if (!isRead && !isInput) throw testerForbidden();
      const agents = await agentsNow();
      const allowed = testerIntakeAgents(agents, teamsOf());
      if (!allowed.has(id)) throw testerForbidden("forbidden: not a bug-intake agent of your Squads");
      if (parts.length === 2) return sendJson(res, 200, { agent: testerAgentView(allowed.get(id)) });
      const team = intakeTeamOf(agents, teamsOf(), id);
      if (!team) throw testerForbidden("forbidden: not a bug-intake agent of your Squads");
      if (action === "timeline") {
        // PTO v1.2 T: the caller's own thread on that Squad, never the agent's raw timeline (owner chat, other testers).
        const before = url.searchParams.get("direction") === "before" ? Number(url.searchParams.get("cursor")) : NaN;
        return sendJson(res, 200, testerOwnTimeline(caller, team.id, { limit: url.searchParams.get("limit"), before }));
      }
      const body = (await readBody(req)) ?? {};
      await sendTesterInput(backend, caller, id, body?.text); // only `text` is read: owner / interrupt / steerOnly / images never pass
      await appendTesterThreadLine(String(caller.id), { role: "user", kind: "chat", teamId: team.id, cardId: null, text: stampTesterText(caller, sanitizeTesterInput(body.text)) });
      return sendJson(res, 200, { ok: true });
    }
    throw testerForbidden();
  } catch (err) {
    const status = err?.status && err.status >= 400 && err.status < 600 ? err.status : 500;
    if (status === 500) console.warn(`[vibesquad] tester runner request failed: ${err?.message ?? err}`);
    return sendJson(res, status, { error: status === 500 ? "runner request failed; see the server log" : redactText(err?.message ?? err) });
  }
}
