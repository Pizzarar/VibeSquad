import { agentWakeFields, withWakeOrigins } from "../wake-origin.mjs";
import { verifiedReadOnlySpawnCaller, READ_ONLY_SPAWN_ERROR } from "../spawn-caller.mjs";
import { PARALLEL_DISPATCH_GUIDANCE, REVIEW_REPAIR_GUIDANCE } from "../dispatch-guidance.mjs";
import { activeCoordinatorProviderIds, coordinatorProfileForProvider } from "../provider-failover.mjs";
// VS agent tools, shared by the VS MCP server (server/mcp/server.mjs) and the vs CLI (spawn/send/status/wait).
// Every tool takes plain args and a context, and returns a plain object. Every agent is a runner agent (rn- id); the
// runner is the only backend (server/backend/index.mjs).
//
// X1b (docs/PLAN_X1_IDENTITY.md): the caller is (VS_AGENT_ID, VS_AGENT_TOKEN), verified against runner memory with
// GET /verify-agent (verifyCaller) before every tool that acts on identity; the env's VS_ROLE/VS_LANE/VS_TEAM are only
// a claim until then. Calls to the VS server carry x-vs-agent-id + x-vs-agent-token and never the owner's local token.
// X1d: an agent id without its token is a 403 before any request leaves the process; there is no fallback to the env
// identity, the disk record or the owner header (the X1a-X1b rollout flag VS_AGENT_TOKEN_REQUIRED is gone).
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";
import { VS_SERVER_SPAWN_ROUTE, VS_SERVER_SPAWN_TIMEOUT_MS, isRunnerId } from "../backend/runner-backend.mjs";
import { underTestRunner } from "../test-guard.mjs";
import { isSeatTranscript } from "../../runner/seat-transcript.mjs";
import { vibesquadHome } from "../teams-file.mjs";
import { SERVER_DISCOVERY_FILE, SERVER_RECONNECT_DELAYS_MS, fetchWithLocalToken, localTokenPath, makeServerPortResolver, readLocalToken, readServerPort, retryOnConnRefused } from "../local-token.mjs";
import { coalesceReplies } from "../reply-coalesce.mjs";
import { agentDisplayStatus } from "../agent-display-status.mjs";
import { effectiveAgentRole, findLaneInRegistry, findTeamInRegistry, isHubLane, isLiveAgent, isRetiredAgent, loadTeamsRegistry, resolveLeadWinner, whoCandidate } from "../identity.mjs";
import { assertBuddyRestartAllowed } from "../buddy-restart-auth.mjs";
import { NON_CLAUDE_LEAD_CAP_RULES, isNonClaudeProvider } from "../lead-handoff.mjs";
import { planPathInText } from "../plan-log.mjs";
import { redactErrorSecrets, redactHostPaths } from "../redact-host-paths.mjs";
import { STAKES_VALUES } from "../stakes-ladder.mjs";
import { UI_PHASE_LABEL, isUiPhaseLabel } from "../provider-registry.mjs";
import { ARM_LABEL, ARM_REASON_LABEL, MODEL_LABEL, armOfProfile, armProvider, decideArm, readArmCaps } from "../exp6-arm.mjs";
import { CTX_LABEL, CTX_REASON_LABEL, decideCtx, isCtxModel } from "../exp14-ctx.mjs";
import { claimHoldNotice, holdText, laneSpawnHold, recordHoldNotice, releaseHoldNotice, spawnStreakPath } from "../spawn-streak.mjs";
import { quietHoursRefusal } from "../quiet-hours.mjs";
import { OVERRIDE_REASON, OVERRIDE_AUTH_REF, PROVIDER_PIN_ENV, PROVIDER_PIN_LABEL, ROUTE_OVERRIDE_ENV, ROUTE_OVERRIDE_LABEL, routeOverrideLabel } from "../route-override.mjs";
import { WRITER_FAMILY_ENV, WRITER_FAMILY_LABEL, WRITER_SOURCE_ENV, WRITER_SOURCE_LABEL, writerStampOf } from "../review-writer.mjs";
import { ALLOW_MAIN_CHECKOUT_ENV, ALLOW_MAIN_CHECKOUT_LABEL, formatMainCheckoutWriterRefusal, hasMainCheckoutOptOut, isReviewRole, isWriterRole, lookupRole } from "../role-route.mjs";
import { isManagedScratchCheckout, gitCheckoutKind } from "../git-refs-fs.mjs";
import { SPAWN_REASON, formatSoftReason, routeSoftReason, routeWhy, shownSpawnReason, spawnShownLine } from "../spawn-reason.mjs";
import { ART_DUET, ART_PAINTERS, isLiveDuetMember, normalizeDuetJob } from "../art-duet.mjs";
import { MAX_ART_SPRITES, renderArtGallery } from "../art-gallery.mjs";
import { resolveCanonicalFeature } from "../feature-aliases.mjs";
import { checkTimelinePromisePartLabel } from "../timeline-promises.mjs";
import { NEEDS_YOU_KINDS, NEEDS_YOU_NO_CARD_NOTICE, needsYouWarnings, validateNeedsYouFields, validateNeedsYouSlot } from "../needs-you-fields.mjs";
import { NEEDS_YOU_LABEL_KEYS } from "../token-flag.mjs";
import { isOneChatSpecialistScope, recordChatDelegationSpawn } from "../specialist-teams.mjs";

export const MAX_LAST_MESSAGE = 2000;
/** G2: status/wait return a compact lastMessage by default (a lead polling 26x paid ~20k tokens); `full: true` returns the whole message up to a hard 64KB cap (idea-466 M1). */
export const COMPACT_LAST_MESSAGE = 600;
/** idea-466 M1: `full: true` is generous but bounded (64KB); a longer message is clipped keeping the head plus an explicit marker. */
export const MAX_FULL_LAST_MESSAGE = 65536;
export const REPORT_TYPES = ["done", "decision", "blocker", "needs-you"];
/** G2: the Decision Desk id shape (server/decisions.mjs DECISION_ID_RE; not imported, decisions.mjs imports this file). */
const DECISION_ID_SHAPE = /^n[yl]-[0-9a-f]{20}$/;
const WORKER_ROLE = "worker";
const LEAD_ROLE = "lead";
const LEAD_PROFILE_PREFIX = "Lead - ";
const clean = (v) => String(v ?? "").trim();
const forbidden = (why) => Object.assign(new Error(why.startsWith("403") ? why : `403: ${why}`), { status: 403 });

/** Caller identity from env: VS_AGENT_ID (fallback PASEO_AGENT_ID) + VS_AGENT_TOKEN, VS_TEAM, VS_LANE, VS_ROLE. */
export function identityFromEnv(env = process.env) {
  return {
    agentId: clean(env.VS_AGENT_ID) || clean(env.PASEO_AGENT_ID),
    token: clean(env.VS_AGENT_TOKEN),
    team: clean(env.VS_TEAM),
    lane: clean(env.VS_LANE),
    role: clean(env.VS_ROLE),
  };
}

/**
 * The agent this context calls as, from its identity (the token is the identity's own field; the CLI copies it from
 * VS_AGENT_TOKEN): null when there is neither an agent id nor a token (the owner's shell, or unknown); `{ id, token }`
 * otherwise. An agent caller is always verified (verifyCaller / agentHeaders): an id without its token, or a token
 * without an id, is a 403, never a claim (X1d removed the rollout fallback).
 */
export function agentCallerOf(ctx) {
  const id = clean(ctx?.identity?.agentId);
  const token = clean(ctx?.identity?.token);
  // R1 M1: a token with the id cleared is still an agent shell, never the owner: it verifies (and fails closed).
  if (!id && !token) return null;
  return { id, token };
}

const MISSING_TOKEN = (id) => `403: agent token invalid for ${id || "(no VS_AGENT_ID)"} (VS_AGENT_TOKEN does not match the runner's token for VS_AGENT_ID, or the agent is gone/retired)`;

/** The headers an agent caller presents to the VS server. Throws 403 when the (id, token) pair is incomplete: nothing is sent. */
export function agentHeaders(caller) {
  if (!caller?.id || !caller?.token) throw forbidden(MISSING_TOKEN(caller?.id));
  return { "x-vs-agent-id": caller.id, "x-vs-agent-token": caller.token };
}

/**
 * The caller's own agent record. A missing record reads as null (the tool then refuses as "not a live ..."); any other
 * failure (a 403 from the runner, a transport error) propagates: the caller lookup is never swallowed into null (X1b).
 */
async function fetchCallerRecord(ctx, id) {
  try {
    const a = agentOf(await ctx.withBackend({ id }, (b) => b.fetchAgent(id)));
    return a && a.id ? a : null;
  } catch (e) {
    if (e?.status === 404 || String(e?.message ?? "").toLowerCase().includes("not found")) return null;
    throw e;
  }
}

/** The agent id to stamp as spawn parent / message sender: the verified caller (every identity tool verifies first). */
const callerAgentId = (ctx) => agentCallerOf(ctx)?.id ?? "";

/**
 * Resolve the caller from its token: GET /verify-agent through the backend (RunnerBackend.verifyAgent). On success the
 * context's identity is overwritten with the runner's record (role/lane/team/profile/digest/digestFor/overlord) and
 * `verified: true`; a wrong/missing token, or a gone/retired agent, throws a 403-tagged error (never swallowed).
 * Returns null when there is nothing to verify: no agent id and no token (owner / unknown).
 */
export async function verifyCaller(ctx) {
  const caller = agentCallerOf(ctx);
  if (!caller) return null;
  const bad = MISSING_TOKEN(caller.id);
  if (!caller.token || !caller.id) throw forbidden(bad);
  // Verified once per context: a tool that is reached through callTool (alias metric) and its own gate does one runner call.
  const done = ctx[VERIFIED];
  if (done && done.id === caller.id && done.token === caller.token) return done.rec;
  let who;
  try {
    who = ctx.verifyAgent
      ? await ctx.verifyAgent({ id: caller.id, token: caller.token })
      : await ctx.withBackend({ id: caller.id, verify: true }, (b) => {
        if (typeof b.verifyAgent !== "function") throw new Error("backend cannot verify agent callers (no verifyAgent)");
        return b.verifyAgent({ id: caller.id, token: caller.token });
      });
  } catch (e) {
    if (e?.status === 403) throw forbidden(bad);
    throw e;
  }
  const rec = who?.agent ?? who;
  if (!rec || typeof rec !== "object" || clean(rec.id) !== caller.id) throw forbidden(bad);
  ctx.identity = {
    ...ctx.identity,
    agentId: caller.id,
    token: caller.token,
    role: clean(rec.role).toLowerCase() || WORKER_ROLE,
    lane: clean(rec.lane),
    team: clean(rec.team),
    profile: clean(rec.profile),
    digest: rec.digest === true,
    digestFor: rec.digestFor ? String(rec.digestFor) : null,
    overlord: rec.overlord === true,
    schedule: rec.schedule ? String(rec.schedule) : null, // idea-629: runner-verified (protected label), never the env
    verified: true,
  };
  Object.defineProperty(ctx, VERIFIED, { value: { id: caller.id, token: caller.token, rec }, enumerable: false, configurable: true });
  return rec;
}
const VERIFIED = Symbol("vibesquad.verifiedCaller");

const homeOf = (env = {}) => clean(env.VIBESQUAD_HOME) || null;

/** Owner proof for a CLI/MCP process: no agent id and the per-install local token (~/.vibesquad/local-token) is readable. */
export async function hasOwnerProof(ctx) {
  if (agentCallerOf(ctx)) return false;
  return localTokenAvailable(ctx);
}

/** The per-install local token file is readable for this context's home (the owner's proof; never read by an agent path). */
const localTokenAvailable = (ctx) => {
  const home = homeOf(ctx?.env);
  return Boolean(readLocalToken(home ? localTokenPath(home) : undefined));
};
const localTokenFile = (ctx) => { const home = homeOf(ctx?.env); return home ? { file: localTokenPath(home) } : {}; };

/**
 * Auth headers for a call to the VS server: an agent sends x-vs-agent-id + x-vs-agent-token and nothing else (an agent
 * never presents the owner's local token; an incomplete pair throws 403); the owner's shell (no agent id, no token)
 * sends the local-token header when the file is readable (empty headers otherwise: the server treats that as unknown).
 */
export async function vsServerHeaders(ctx) {
  const caller = agentCallerOf(ctx);
  if (caller) return agentHeaders(caller);
  return {}; // the owner header is minted only inside fetchWithLocalToken, after the listener proved it holds the token
}

function requestAsAgent(ctx, route, { method, body, headers, port, timeoutMs }) {
  return (ctx.fetch ?? fetch)(`http://127.0.0.1:${port}${route}`, {
    method, body, headers, redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
}

/**
 * Request as this caller. Agents send their own credentials. Owners use the local-token proof before
 * sending that token. A failed proof or incomplete agent credentials must never trigger a disk fallback.
 */
async function requestAsCaller(ctx, route, { method, body, timeoutMs, resolvePort, retryDelaysMs }) {
  const caller = agentCallerOf(ctx);
  const agentAuth = caller ? agentHeaders(caller) : null;
  const portFn = typeof resolvePort === "function"
    ? resolvePort
    : makeServerPortResolver({
      env: ctx?.env,
      home: homeOf(ctx?.env) || homeOf(process.env),
      readDiscovery: !underTestRunner() || ctx?.env !== process.env,
    });
  const headers = body === undefined ? {} : { "content-type": "application/json" };
  try {
    return await retryOnConnRefused(async () => {
      const port = portFn();
      return agentAuth
        ? await requestAsAgent(ctx, route, {
          method, body, headers: { ...headers, ...agentAuth }, port, timeoutMs,
        })
        : await fetchWithLocalToken(route, {
          method, body, headers, port, ...localTokenFile(ctx), fetchImpl: ctx.fetch, timeoutMs, tokenOptional: true,
        });
    }, retryDelaysMs ? { delaysMs: retryDelaysMs } : undefined);
  } catch (e) {
    if (e?.proofFailed) throw e;
    throw Object.assign(new Error(`VS server unreachable: ${e?.message ?? e}`), {
      unreachable: true,
      ...(e?.timedOut ? { timedOut: true } : {}),
      ...(e?.mayHaveBeenSent ? { mayHaveBeenSent: true } : {}),
    });
  }
}

function postAsCaller(ctx, route, body, timeoutMs, resolvePort, retryDelaysMs) {
  return requestAsCaller(ctx, route, { method: "POST", body, timeoutMs, resolvePort, retryDelaysMs });
}

async function readVsServerJson(r) {
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`${r.status}: ${json?.error ?? `server answered ${r.status}`}`), {
    status: r.status,
    body: json,
    ...(typeof json?.code === "string" && json.code ? { code: json.code } : {}),
  });
  return json;
}

/**
 * Call the local VS server as this caller. Connection failures carry `unreachable: true` and non-2xx
 * responses carry `status`. Returns the JSON body.
 */
export async function postToVsServer(ctx, route, body, { timeoutMs = 20_000, resolvePort, retryDelaysMs } = {}) {
  return readVsServerJson(await postAsCaller(ctx, route, JSON.stringify(body ?? {}), timeoutMs, resolvePort, retryDelaysMs));
}

export async function patchToVsServer(ctx, route, body, { timeoutMs = 20_000, resolvePort, retryDelaysMs } = {}) {
  return readVsServerJson(await requestAsCaller(ctx, route, { method: "PATCH", body: JSON.stringify(body ?? {}), timeoutMs, resolvePort, retryDelaysMs }));
}

export async function getFromVsServer(ctx, route, { timeoutMs = 20_000, resolvePort, retryDelaysMs } = {}) {
  return readVsServerJson(await requestAsCaller(ctx, route, { method: "GET", timeoutMs, resolvePort, retryDelaysMs }));
}

/**
 * Default context. Heavy modules (profiles, Paseo daemon client, log writer) load lazily so `initialize` and
 * `tools/list` stay instant. Every piece is injectable for tests and for the CLI, which passes its own identity.
 */
export function createContext({ env = process.env, identity, ...overrides } = {}) {
  const ctx = {
    env,
    identity: identity ?? identityFromEnv(env),
    cwd: process.cwd(),
    async loadProfiles() {
      const { loadProfiles } = await import("../profiles.mjs");
      return loadProfiles(undefined, { autoSeed: false }).profiles;
    },
    async resolveProfile(name, profiles, { lane, stakes, kind, prefer, tier, armModel, uiPhase, override } = {}) {
      const { findProfile, toPaseoSpawnConfig } = await import("../profiles.mjs");
      // P5c (idea-77): a ROLE name ("Implement", "Review", lowercase "lead") with no stored profile of that name spawns
      // as the role (labels.profile = the role, which the spawn hook routes through resolveRoute). Checked before
      // findProfile, whose alias lookup can pick a named Claude coordinator profile (same order as lead-handoff resolveLeadProfile).
      // Old names + aliases ("Lead", "Implement - Sonnet") are never role hits: they keep today's findProfile path.
      if (!storedSpawnProfile(name, profiles)) {
        const { roleSpawnConfig } = await import("../spawn-route.mjs");
        // prefer: R1 arm provider for a role spawn; tier: R8 opt-in arm tier; armModel: X2 arm model (carbon).
        // override: the caller's own provider/model (H1), which win.
        const roleCfg = roleSpawnConfig(name, { profiles, lane, stakes, kind, prefer, tier, armModel, uiPhase, override });
        if (roleCfg) return { profile: roleCfg.profile, spawn: toPaseoSpawnConfig(roleCfg.profile, {}, profiles) };
      }
      const profile = findProfile(name, profiles, lane);
      if (!profile) return null;
      return { profile, spawn: toPaseoSpawnConfig(profile, {}, profiles) };
    },
    // X1b: the log entry goes to the VS server (POST /__vibesquad/vs-log), which attributes it to the verified caller
    // (worker/digest/lead rules, `you` owner-only). An agent id without its token is a 403 before anything is sent (X1d).
    // Direct disk append only for the owner's shell (local token in hand) when the server is down. Returns the entry.
    // G2: `closes` (decision id or "last") goes to the server, which checks it against the verified caller; the returned entry
    // carries the answer's `decisionId` (needs-you) and `close` result next to the stored fields.
    async writeLog({ type, text, refs, agent, plan, pass, team, lane, summary, decides, do: leanDo, alt, kind, gate, action, closes, duplicateOf, slot, replaces }) {
      // `agent` names the owner's entry only (the CLI passes the configured user name); the server ignores it for an agent.
      const name = ctx.identity.agentId || clean(agent);
      // `team`/`lane` override the target only for the owner's shell (no lane identity); an agent always logs to its own.
      const owner = !agentCallerOf(ctx);
      const structured = {
        ...(summary !== undefined ? { summary } : {}),
        ...(decides !== undefined ? { decides } : {}),
        ...(leanDo !== undefined ? { do: leanDo } : {}),
        ...(alt !== undefined ? { alt } : {}),
        ...(kind !== undefined ? { kind } : {}),
        ...(gate !== undefined ? { gate } : {}),
        ...(action !== undefined ? { action } : {}),
      };
      const body = { teamId: (owner && clean(team)) || ctx.identity.team, laneId: (owner && clean(lane)) || ctx.identity.lane, type, text, refs, ...(plan ? { plan } : {}), ...(pass ? { pass: true } : {}), ...structured, ...(closes ? { closes } : {}), ...(duplicateOf ? { duplicateOf } : {}), ...(name ? { agent: name } : {}), ...(slot !== undefined ? { slot } : {}), replaces };
      const withMeta = (r) => (r?.entry && typeof r.entry === "object" ? { ...r.entry, ...(r.decisionId ? { decisionId: r.decisionId } : {}), ...(r.close ? { close: r.close } : {}), ...(Array.isArray(r.warnings) ? { warnings: r.warnings } : {}) } : r?.entry);
      if (agentCallerOf(ctx)) return withMeta(await postToVsServer(ctx, "/__vibesquad/vs-log", body));
      // R1 H1: the owner's shell must hold the local token; a scrubbed shell (no id, no token) is nobody and writes nothing.
      if (!(await hasOwnerProof(ctx))) throw new Error("vs log: no owner proof; only the owner's shell (open VibeSquad from its launcher or run `vs open`) or an agent using the vs CLI / VibeSquad MCP tools may write the log. Agents must not use the owner's token.");
      try {
        return withMeta(await postToVsServer(ctx, "/__vibesquad/vs-log", body));
      } catch (e) {
        if (!e?.unreachable) throw e;
        if (slot || replaces) throw new Error("vs log --slot/--replaces: the VS server is not reachable; supersession requires the server");
        if (closes || duplicateOf) throw new Error("vs log --closes: the VS server is not reachable; a close is only checked and written by the server");
        const { appendVsLogEntry } = await import("../brainstorm.mjs");
        return appendVsLogEntry({
          teamId: ctx.identity.team, laneId: ctx.identity.lane, agent: name || "you", type, text, refs, plan, pass, ...structured,
          reviewOverrideAuthority: type === "decision" ? "owner" : undefined,
        }).entry;
      }
    },
    // fn(backend) runs against the runner. Connect-only: with the runner down this is RUNNER_DOWN. The VS server owns starting it.
    // opts.verify (verifyCaller): skip the /health probe, which an agent with a wrong token cannot pass either (the
    // runner answers 403 to every route for it); the verify call itself then reports the 403 instead of RUNNER_DOWN.
    async withBackend(opts, fn) {
      const { sharedRunnerBackend } = await import("../backend/index.mjs");
      const runner = sharedRunnerBackend();
      if (!opts?.verify) await runner.requireRunning?.();
      return fn(runner);
    },
    // Live leads in (team, lane): the exact `vs who lead` filter (whoCandidate), over the agent list. Fails closed:
    // an unreadable list (runner down) throws instead of reading as "none".
    async findLiveLeads({ team, lane }) {
      const res = await ctx.withBackend({ lane, requireRunner: true }, (b) => (b.fetchAgents ?? b.listAgents).call(b, {}));
      const list = Array.isArray(res) ? res : Array.isArray(res?.entries) ? res.entries : Array.isArray(res?.agents) ? res.agents : null;
      if (!list) throw new Error(`can't verify the lane has no live lead: agent list unreadable`);
      const teams = ctx.teams ?? loadTeamsRegistry();
      return list.map((e) => e?.agent ?? e).filter((a) => a && whoCandidate(a, { teams, wantTeamId: team, wantLane: lane })?.role === "lead");
    },
    // Solid205 L1: owner-shell spawns go through the running VS server's /spawn so they use its single
    // in-memory review-waiver store instead of building an empty local hook host. Skipped when a caller
    // overrides withBackend (tests).
    ...(!overrides.withBackend ? {
      async spawnViaServer(body) {
        const testRun = underTestRunner();
        const portVar = String((testRun && ctx?.env === process.env ? "" : ctx?.env?.VIBESQUAD_PORT) || (testRun ? "" : process.env.VIBESQUAD_PORT) || "").trim();
        const homeVar = String((testRun && ctx?.env === process.env ? "" : ctx?.env?.VIBESQUAD_HOME) || (testRun ? "" : process.env.VIBESQUAD_HOME) || "").trim();
        const defaultHome = path.resolve(path.join(homedir(), ".vibesquad"));
        const isCustomHome = Boolean(homeVar) && path.resolve(homeVar) !== defaultHome;
        const portOk = /^[0-9]{1,5}$/.test(portVar) && Number(portVar) >= 1 && Number(portVar) <= 65535;
        const delays = SERVER_RECONNECT_DELAYS_MS;
        let usedDelays = 0;
        let resolvedPort = portVar ? (portOk ? Number(portVar) : NaN) : null;
        if (!portVar && !testRun && isCustomHome) {
          resolvedPort = readServerPort(homeVar);
          while (!resolvedPort && usedDelays < delays.length) {
            await new Promise((r) => setTimeout(r, delays[usedDelays++]));
            resolvedPort = readServerPort(homeVar);
          }
        }
        const displayPort = portVar
          ? (portOk ? resolvedPort : "(invalid port)")
          : (resolvedPort ?? (isCustomHome ? "(unknown port)" : 4180));
        let url = `http://127.0.0.1:${displayPort}${VS_SERVER_SPAWN_ROUTE}`;
        const down = (why) => Object.assign(
          new Error(`VS server unreachable at ${url} (${why}): owner-shell spawns run through the VibeSquad server so they see its in-memory review waivers; nothing was spawned. Start or restart VibeSquad, then retry.`),
          { code: "VS_SERVER_DOWN", status: 503, unreachable: true },
        );
        if (!portVar && testRun) throw down("no explicit VIBESQUAD_PORT under a test runner");
        if (portVar && !portOk) throw down(`VIBESQUAD_PORT ${JSON.stringify(portVar.slice(0, 32))} is not a port number (1-65535)`);
        if (!resolvedPort && isCustomHome) {
          throw down(`VIBESQUAD_HOME is set (${homeVar}) without VIBESQUAD_PORT and no live ${SERVER_DISCOVERY_FILE} port was found for that home; refusing to fall back to 127.0.0.1:4180`);
        }
        const port = resolvedPort ?? 4180;
        const innerResolvePort = makeServerPortResolver({
          port: portVar ? port : undefined,
          home: isCustomHome ? homeVar : null,
          fallbackPort: port,
          allowEnvPort: false,
          readDiscovery: !portVar && !testRun && isCustomHome,
        });
        const resolvePort = () => {
          const next = innerResolvePort();
          url = `http://127.0.0.1:${next}${VS_SERVER_SPAWN_ROUTE}`;
          return next;
        };
        const callCtx = portVar ? { ...ctx, env: { ...ctx.env, VIBESQUAD_PORT: String(port) } } : ctx;
        let json;
        try {
          json = await postToVsServer(callCtx, VS_SERVER_SPAWN_ROUTE, body, {
            timeoutMs: VS_SERVER_SPAWN_TIMEOUT_MS,
            resolvePort,
            retryDelaysMs: delays.slice(usedDelays),
          });
        } catch (e) {
          if (e?.timedOut) {
            throw Object.assign(
              new Error(`VS server did not answer the spawn in ${Math.round(VS_SERVER_SPAWN_TIMEOUT_MS / 1000)}s (${url}): the spawn may still land; check vs who before retrying.`),
              { code: "VS_SERVER_TIMEOUT", status: 504 },
            );
          }
          if (e?.mayHaveBeenSent) {
            throw Object.assign(
              new Error(`VS server reply was lost after sending the spawn (${url}): the spawn may still land; check vs who before retrying.`),
              { code: "VS_SERVER_REPLY_LOST", status: 502 },
            );
          }
          if (e?.unreachable) throw down(e.message);
          throw e;
        }
        if (!json?.agent || typeof json.agent !== "object" || !json.agent.id) {
          throw Object.assign(new Error(`VS server spawn answered without an agent (${url})`), { status: 502 });
        }
        return json.agent;
      },
    } : {}),
    ...overrides,
  };
  return ctx;
}

const entriesOf = (res) => (Array.isArray(res) ? res : Array.isArray(res?.entries) ? res.entries : Array.isArray(res?.agents) ? res.agents : []);

/**
 * Clip to `cap` chars. Above the compact cap the message is long-form: keep the head (the verdict / root cause / report
 * header sits at the top) and append an explicit truncation marker. At the compact cap: head + tail, because a line-1
 * verdict or report header is dropped by a tail-only clip (G2 review H1).
 */
const COMPACT_ELLIPSIS = " ...[clipped; full:true for more]... ";
const truncationMarker = (cap) => `…[truncated at ${cap >= 1024 && cap % 1024 === 0 ? `${cap / 1024}KB` : `${cap} chars`}]`;
export function clipText(t, cap) {
  if (cap > COMPACT_LAST_MESSAGE) {
    const marker = truncationMarker(cap); // the real cap, not a fixed "64KB" (lastAssistantText's default cap is 2000)
    return t.slice(0, cap - marker.length) + marker;
  }
  const head = Math.round(cap * 0.42); // ~250 of 600
  const tail = cap - head - COMPACT_ELLIPSIS.length;
  return t.slice(0, head) + COMPACT_ELLIPSIS + t.slice(-tail);
}

/** Last assistant text from a timeline, tail-capped (conclusions sit at the end). */
export function lastAssistantText(timeline, cap = MAX_LAST_MESSAGE) {
  const entries = coalesceReplies(entriesOf(timeline)); // Paseo projections can split one reply around a thought
  let failure = "";
  let crossedTurn = false;
  const clip = (t) => (t.length > cap ? clipText(t, cap) : t);
  for (let i = entries.length - 1; i >= 0; i--) {
    const item = entries[i]?.item ?? entries[i];
    if (item?.type === "assistant_message" && item.text) {
      const t = String(item.text);
      return t.length > cap ? clipText(t, cap) : t;
    }
    // The turn boundary stops only the error fallback, never the reply lookup: an older turn's reply is still the last message.
    if (item?.type === "user_message") { if (failure) return clip(failure); crossedTurn = true; continue; }
    if (!crossedTurn && !failure && item?.type === "error" && item.message) failure = `[agent error] ${item.message}`;
  }
  return clip(failure); // never a silent empty lastMessage when the agent died with a reason (idea-442)
}

const agentOf = (res) => res?.agent ?? res;

// idea-454: a Buddy -> lead plan handoff logs `handoff plan=<path>`. Dedupe is server-side (appendVsLogEntry checks the lane log for
// the same agent + plan inside the window), so CLI/MCP processes, spawn + send and an explicit `vs log handoff --plan` log one entry.
async function logPlanHandoff(ctx, text, how) {
  try {
    const plan = planPathInText(text);
    if (!plan) return;
    await ctx.writeLog({ type: "handoff", text: `buddy -> lead plan handoff (${how})`, plan });
  } catch { /* metrics are best effort: never fail the spawn/send */ }
}

/** True when `id` is a live lead of the sender's own team + lane (a Buddy's note to a Buddy or worker is not a lead handoff). */
async function isOwnLaneLead(ctx, id) {
  try {
    const rec = await fetchCallerRecord(ctx, id);
    if (!rec || effectiveAgentRole(rec) !== LEAD_ROLE || isRetiredAgent(rec) || rec.archivedAt) return false;
    const teams = ctx.teams ?? loadTeamsRegistry();
    const mine = findLaneInRegistry(clean(ctx.identity.lane), teams);
    const theirs = findLaneInRegistry(clean(rec.labels?.lane || rec.labels?.lead), teams);
    return Boolean(mine && theirs && mine.lane.id === theirs.lane.id && mine.team.id === theirs.team.id);
  } catch { return false; }
}

async function snapshot(ctx, id, cap) {
  return ctx.withBackend({ id }, async (b) => {
    const agent = agentOf(await b.fetchAgent(id));
    const tl = await (b.fetchAgentTimeline ?? b.getAgentTimeline)?.call(b, id, { direction: "tail", limit: 50, projection: "projected" });
    // A queued agent reads "initializing" (STATUS map, runner-backend.mjs) but is not stuck — it is waiting its turn. Surface
    // the queue position (same convention as `vs who` / the pin UI) so `vs status` / get_agent_status can say "queued(N ahead)"
    // instead of a bare "initializing" for a slow provider (agy) that sits in the queue for a while.
    // idea-783: an archived agent reads "archived", never its last log status (a parked one read "idle" while send answered
    // "not running"): status and send must agree. The runner refuses to resume an archived agent until it is unarchived.
    return { id, status: agentDisplayStatus(agent), title: agent?.title ?? "", lastMessage: lastAssistantText(tl, cap), ...(agent?.queued ? { queued: { ahead: agent.queued.ahead } } : {}) };
  });
}

function need(args, ...names) {
  for (const n of names) if (args?.[n] !== undefined && clean(args[n]) !== "") return String(args[n]);
  throw new Error(`${names[0]} is required`);
}
const pick = (args, ...names) => {
  for (const n of names) if (args?.[n] !== undefined && args[n] !== null && clean(args[n]) !== "") return args[n];
  return undefined;
};

// One in-flight lead spawn per (team, lane) in this process: a retried or double-fired call must not pass the live-lead check
// while the first create is still in flight (that mints two leads, a `vs who lead` CONFLICT).
const leadSpawnLeases = new Set();

async function spawnWorker(ctx, args = {}) {
  const lease = { key: "" };
  try {
    return await spawnWorkerOnce(ctx, args, lease);
  } finally {
    if (lease.key) leadSpawnLeases.delete(lease.key);
  }
}

// idea-820 (dups 660/825): a lane whose last FAIL_STREAK_MAX worker spawns failed at start is held (server/spawn-streak.mjs,
// recorded by runner-backend handleLogEvent). A worker spawn into a held lane is refused; the first refused caller of each hold
// writes one notice (claimHoldNotice): owner needs-you with gate "money" when the hold was classified as a billing/credit/payment
// failure at failure time (idea-4630 M1, idea-4638), otherwise a non-owner blocker to wake the lane's lead. Later callers only get
// the error. Lead/Buddy spawns never reach this (exempt).
async function refuseOnLaneHold(ctx, { team, lane }) {
  const file = spawnStreakPath(ctx.env ?? process.env);
  const hold = laneSpawnHold({ team, lane }, { file });
  if (!hold) return;
  const text = holdText(lane, hold);
  // Only a caller that may write lane-level hold notices (lead, Buddy, owner shell) may claim the one notice:
  // workers must not spend the claim before a lead/Buddy/owner refusal records it.
  // Use the classification stored on the hold record at failure time (never re-match the truncated lastError text).
  const callerRole = clean(ctx.identity.role).toLowerCase();
  const canNotify = !callerAgentId(ctx) || callerRole === LEAD_ROLE || callerRole === "brainstorm";
  const isBillingHold = hold.billing === true;
  const notice = isBillingHold ? { type: "needs-you", text, gate: "money" } : { type: "blocker", text };
  if (canNotify && (await claimHoldNotice({ team, lane }, { file }))) {
    // The owner's shell has no lane of its own: log against the held lane as "vibesquad-server" (never the owner).
    // (An agent's entry is attributed by the server to its verified id.)
    const callerId = callerAgentId(ctx);
    let saved;
    try { saved = await ctx.writeLog({ ...notice, ...(callerId ? {} : { team, lane, agent: "vibesquad-server" }) }); }
    catch { await releaseHoldNotice({ team, lane }, { file }); } // L1: an unsent notice must not burn the hold's one claim; the refusal below still carries the reason
    if (isBillingHold && saved && typeof saved === "object") {
      try {
        const teamId = clean(saved.team) || team;
        const laneId = clean(saved.lane) || lane;
        const closeAgent = callerId ? (clean(saved.agent) || callerId) : "vibesquad-server";
        let decisionId = typeof saved.decisionId === "string" ? saved.decisionId.trim() : "";
        if (!decisionId && saved.ts && saved.agent && saved.text) {
          const { logItemId } = await import("../decisions.mjs");
          decisionId = logItemId(teamId, saved);
        }
        if (decisionId) await recordHoldNotice({ team, lane, decisionId, agent: closeAgent, teamId, laneId, holdUntil: hold.until }, { file });
      } catch { /* best effort: the needs-you was already logged */ }
    }
  }
  throw new Error(text);
}

// idea-2153: overnight quiet hours (server/quiet-hours.mjs, settings.json runner.quietHours). In the window a spawn from a
// non-exempt Squad is refused; in-flight runs, sends and resumes are untouched. Exempt callers: the owner's shell (no agent id),
// a lead spawn (the lane has no live lead, checked above), and the Squad's hub Overlord (runner record overlord) or hub Buddy.
// Handoff successors and Buddy restarts go through handoff_lead / restart_buddy, never here. Fail open on unreadable config.
async function refuseOnQuietHours(ctx, { team, asLead }) {
  const nowMs = typeof ctx.now === "function" ? ctx.now() : Date.now();
  const text = quietHoursRefusal({ squad: team, nowMs, env: ctx.env ?? process.env, ...(ctx.quietHoursWarn ? { warn: ctx.quietHoursWarn } : {}) });
  if (!text || !callerAgentId(ctx) || asLead || ctx.identity.overlord === true) return;
  if (clean(ctx.identity.role).toLowerCase() === "brainstorm") {
    const teams = ctx.teams ?? loadTeamsRegistry();
    const callerTeam = findTeamInRegistry(clean(ctx.identity.team), teams);
    const callerLane = callerTeam ? findLaneInRegistry(clean(ctx.identity.lane), teams, callerTeam.id) : null;
    if (callerTeam && callerLane && isHubLane(callerTeam, callerLane.lane)) return;
  }
  throw Object.assign(new Error(text), { spawnRefused: true, code: "QUIET_HOURS", status: 409 });
}

const REWORK_SPAWN_RE = /\b(rework|fixer|review[- ]?fix|delta[- ]?fix)\b/i;
export const MIN_STAKES_REASON_LEN = 8;

/** True when spawn args/labels/title identify a fixer or rework respawn. */
export function isReworkSpawn(args = {}, labels = args?.labels ?? {}, title = args?.title) {
  if (args?.rework === true) return true;
  const rw = clean(labels?.rework);
  if (rw === "1" || rw.toLowerCase() === "true") return true;
  if (Boolean(clean(labels?.respawnOf))) return true;
  if (REWORK_SPAWN_RE.test(clean(title)) || REWORK_SPAWN_RE.test(clean(labels?.job))) return true;
  return false;
}

/**
 * Normalize `labels.stakes` + `labels.stakesReason` on a spawn:
 * - tierA-security / tierA-invariant require a `stakesReason` (>= 8 chars), unless this is a non-Review rework/fixer respawn
 *   with no `stakesReason`, which downgrades `labels.stakes` to `"normal"`.
 * - Rework/fixer respawns with no explicit `stakes` also default `labels.stakes` to `"normal"`.
 */
export function normalizeSpawnStakes(args = {}, labels = { ...(args?.labels ?? {}) }, title = args?.title) {
  const stakesArg = clean(args?.stakes);
  if (stakesArg) {
    if (!STAKES_VALUES.includes(stakesArg)) throw new Error(`unknown stakes "${stakesArg}". Known: ${STAKES_VALUES.join(", ")}`);
    if (!clean(labels.stakes)) labels.stakes = stakesArg;
  }
  const stakesReason = clean(labels.stakesReason) || clean(args?.stakesReason);
  if (stakesReason) labels.stakesReason = stakesReason;
  else if ("stakesReason" in labels) delete labels.stakesReason;

  const rework = isReworkSpawn(args, labels, title);
  const effectiveStakes = clean(labels.stakes);
  if (effectiveStakes === "tierA-security" || effectiveStakes === "tierA-invariant") {
    // A Review retry cannot silently turn an explicit Tier A request into normal work.
    const review = isReviewRole(clean(args.profile || args.profileId || labels.profile));
    if (rework && !stakesReason && !review) {
      labels.stakes = "normal";
    } else if (!stakesReason || stakesReason.length < MIN_STAKES_REASON_LEN) {
      throw new Error(
        `${effectiveStakes} spawns require stakesReason naming the auth/crypto/relay/remote-proxy or state-machine/lock/migration invariant (min ${MIN_STAKES_REASON_LEN} chars), or use stakes="normal"`,
      );
    } else {
      labels.stakes = effectiveStakes;
    }
  } else if (!effectiveStakes && rework) {
    labels.stakes = "normal";
  }
  return { stakes: clean(labels.stakes), stakesReason, rework, labels };
}

function storedSpawnProfile(name, profiles) {
  const key = clean(name).toLowerCase();
  return Array.isArray(profiles) && profiles.find(p => clean(p?.name).toLowerCase() === key || (p?.id && p.id === clean(name)));
}

// Check both the requested route and the resolved profile. A profile ID or arm swap can hide a coordinator name.
function checkedSpawnRole(name, profile, routeKey = lookupRole(name)?.key) {
  const lower = clean(name).toLowerCase();
  const keys = [routeKey, profile?.roleKey, profile?.role];
  if (keys.includes("brainstorm") || lower.startsWith("brainstorm - ")) {
    throw new Error("spawn_worker cannot start a Brainstorm Buddy. Use restart_buddy or vs buddy restart.");
  }
  return keys.includes(LEAD_ROLE) || lower.startsWith(LEAD_PROFILE_PREFIX.toLowerCase()) ? LEAD_ROLE : WORKER_ROLE;
}

async function requestedSpawnRole(name, profiles) {
  if (!name) return WORKER_ROLE;
  const route = lookupRole(name);
  const role = checkedSpawnRole(name, null, route?.key ?? null);
  if (role === LEAD_ROLE) return role;
  const stored = storedSpawnProfile(name, profiles);
  if (stored) return checkedSpawnRole(stored.name, stored);
  if (route) return role;
  // A renamed v2 role can be absent from the shipped table. Use the same lookup as roleSpawnConfig.
  const { liveRoles, roleNameHit } = await import("../spawn-route.mjs");
  return checkedSpawnRole(roleNameHit(name, liveRoles(profiles))?.key);
}

async function spawnWorkerOnce(ctx, args = {}, lease = { key: "" }) {
  if (verifiedReadOnlySpawnCaller(await verifyCaller(ctx))) throw forbidden(READ_ONLY_SPAWN_ERROR);
  const prompt = need(args, "prompt", "initialPrompt");
  const profileName = clean(pick(args, "profile", "profileId") ?? args.labels?.profile);
  const given = { provider: clean(args.provider), model: clean(args.model), modeId: clean(pick(args, "modeId", "mode")) };
  const { team, lane } = ctx.identity;
  const title = clean(args.title) || `Worker ${new Date().toISOString().slice(11, 19)}`;
  const labels = { ...(args.labels ?? {}) };
  // Convenience for labels.stakes (the ladder reads the label); an explicit labels.stakes wins.
  // SPAWN_LEAKS_1213 #3: tierA-* requires stakesReason; rework/fixer respawns default to normal.
  normalizeSpawnStakes(args, labels, title);
  const requestedRole = clean(labels.role).toLowerCase();
  const requestedTeam = clean(labels.team);
  const requestedLane = clean(labels.lane);
  // Identity-affecting labels (everything effectiveAgentRole / resolveAgentIdentity read) and owner/server-only needs-you labels (idea-4629) are never caller-supplied.
  for (const k of ["role", "digestFor", "lead", "orphan", "topic", "ord", "schedule", "scheduleName", "vs.err-relayed", ...NEEDS_YOU_LABEL_KEYS]) delete labels[k]; // idea-629: schedule marks are the server's
  // Handoff and restart bookkeeping are written only by the lead-handoff / Buddy-restart / owner flows; a caller-supplied one could forge a takeover or adopt another agent's open Decide questions.
  for (const k of Object.keys(labels)) if (/^(vs\.handoff|handoff-|vs\.restarted-|vs\.restart-)/i.test(k)) delete labels[k];
  // A Buddy or hub lead may start a lane's lead. Any failed condition is an error, never a downgrade.
  const profiles = profileName ? await ctx.loadProfiles() : [];
  const profileRole = await requestedSpawnRole(profileName, profiles);
  const asLead = requestedRole === LEAD_ROLE || profileRole === LEAD_ROLE;
  let partWarning = "";
  let featureWarning = "";
  let doingWarning = "";
  if (asLead) {
    const callerRole = clean(ctx.identity.role).toLowerCase();
    if (callerRole !== "brainstorm" && callerRole !== LEAD_ROLE) throw new Error(`cannot spawn a lead: caller role is "${callerRole || "none"}", only a brainstorm (Buddy) or the Squad's hub lead may`);
    if (!team || !lane) throw new Error("cannot spawn a lead: caller has no team and lane");
    // Canonical ids from the registry, the same resolution `vs who` applies; an unregistered team/lane cannot be verified.
    const teams = ctx.teams ?? loadTeamsRegistry();
    const callerLane = findLaneInRegistry(lane, teams);
    const callerTeam = findTeamInRegistry(team, teams);
    if (!callerLane || !callerTeam || callerLane.team.id !== callerTeam.id) throw new Error(`cannot spawn a lead: caller team "${team}" / lane "${lane}" is not in the team registry`);
    const canonTeam = callerTeam.id;
    const callerIsHub = isHubLane(callerTeam, callerLane.lane);
    // A lead may only spawn from the hub lane (the Overlord); a Buddy only for its own lane. The hub Overlord may name any lane of its own Squad.
    if (callerRole === LEAD_ROLE && !callerIsHub) throw new Error(`cannot spawn a lead: a lead on non-hub lane "${callerLane.lane.id}" may not spawn leads; only a brainstorm (Buddy) or the Squad's hub lead (Overlord) may`);
    if (callerRole === LEAD_ROLE) {
      // Cross-lane power is never granted from env alone: the caller's own agent record must say it is a live lead on this hub lane.
      const callerId = clean(ctx.identity.agentId);
      const rec = callerId ? await fetchCallerRecord(ctx, callerId) : null; // X1b: a failed caller lookup propagates (missing = null)
      const recLane = rec ? findLaneInRegistry(clean(rec.labels?.lane || rec.labels?.lead), teams) : null;
      const recTeam = rec ? findTeamInRegistry(clean(rec.labels?.team), teams) : null;
      if (!rec || effectiveAgentRole(rec) !== LEAD_ROLE || isRetiredAgent(rec) || rec.archivedAt || (rec.status === "closed" && rec.resumable !== true) || recLane?.lane.id !== callerLane.lane.id || recTeam?.id !== canonTeam) {
        throw new Error(`cannot spawn a lead: ${callerId || "caller"} is not a live lead of hub lane "${callerLane.lane.id}" per its agent record`);
      }
    }
    let canonLane = callerLane.lane.id;
    if (callerRole === LEAD_ROLE && requestedLane) {
      const target = findLaneInRegistry(requestedLane, teams);
      if (!target || target.team.id !== canonTeam) throw new Error(`cannot spawn a lead: target lane "${requestedLane}" is not in the caller's Squad "${canonTeam}"`);
      canonLane = target.lane.id;
    } else if (requestedLane && findLaneInRegistry(requestedLane, teams)?.lane.id !== canonLane) {
      throw new Error(`cannot spawn a lead: target lane "${requestedLane}" is not the caller's lane "${canonLane}"`);
    }
    if (requestedTeam && findTeamInRegistry(requestedTeam, teams)?.id !== canonTeam) throw new Error(`cannot spawn a lead: target team "${requestedTeam}" is not the caller's team "${canonTeam}"`);
    labels.lead = canonLane;
    labels.team = canonTeam;
    labels.lane = canonLane;
  } else {
    if (team || labels.team) labels.team = team || labels.team;
    if (lane || labels.lane) labels.lane = lane || labels.lane;
    // Project-only One Chat (zero manual lanes) scopes directly to the project without requiring a manual lane.
    if (labels.team && !labels.lane && clean(ctx.identity.role).toLowerCase() === LEAD_ROLE) {
      const regForScope = ctx.teams ?? loadTeamsRegistry(ctx.rootDir);
      if (isOneChatSpecialistScope(labels.team, "", regForScope)) {
        labels.lane = labels.team;
      }
    }
    // Store the canonical feature name when known so new spawns do not create duplicate rows; unknown names pass through.
    if (typeof labels.feature === "string" && labels.feature.trim()) {
      const canonFeature = resolveCanonicalFeature(clean(labels.team), labels.feature);
      if (canonFeature) labels.feature = canonFeature;
    }
    if ("doing" in labels) {
      const normDoing = normalizeDoingLabel(labels.doing);
      if (normDoing) labels.doing = normDoing;
      else delete labels.doing;
    }
    if (typeof labels.part === "string" && labels.part.trim()) {
      labels.part = labels.part.trim();
      const partCheck = checkTimelinePromisePartLabel(clean(labels.team), labels.part, { homeDir: homeOf(ctx.env) });
      if (!partCheck.ok) partWarning = partCheck.warning;
    }
    if (clean(ctx.identity.role).toLowerCase() === LEAD_ROLE && !clean(labels.feature)) {
      featureWarning = 'missing labels.feature="<plain title>" (Timeline groups workers by it)';
    }
    if (clean(ctx.identity.role).toLowerCase() === LEAD_ROLE && !clean(labels.doing)) {
      doingWarning = 'missing labels.doing="<1-2 plain sentences>" (Floor moving cards show it above the bar)';
    }
  }
  let spawn = {};
  let profile = null;
  // R0 (PLAN_PER_ROLES_LADDER_1125): stakes=normal implementer spawns alternate per lane between the Sonnet and Neon arms
  // (exp6-arm.mjs decideArm); DSP is never an arm (explicit request or failover only). A capped arm is never picked
  // (idea-703). ab=pin / wf=<arm> / an explicit provider/model opt out. Every outcome is visible: result.ab carries
  // arm + reason + model and the spawn labels carry vs.arm / vs.arm-reason / vs.model (no silent swap).
  // ctx.implementerArms overrides the arm set (tests; R3/R8 seam); unset = registry for plain role spawns, IMPLEMENTER_ARMS for legacy names.
  // R1: the role name `Implement` alternates too, but keeps profile=Implement: the arm only sets the provider the role
  // route tries first (ab.provider -> resolveProfile prefer; the hook re-reads it from vs.arm), the ladder names the model.
  let ab = null;
  let pickedProfile = profileName;
  const stakesNow = clean(labels.stakes);
  // C fu1 L5: kind (docs | audit | spike | pre-check = interruptible past the soft line), like stakes: labels.kind wins.
  const kindNow = clean(args.labels?.kind) || clean(args.kind);
  if (kindNow && !clean(labels.kind)) labels.kind = kindNow;
  // An explicit provider/model is the caller's choice: no pick. VS_STAKES is not forwarded by this tool, so only args stakes count.
  if (profileName && (given.provider || given.model)) {
    const asked = armOfProfile(profileName);
    if (asked && (stakesNow || "normal").toLowerCase() === "normal" && !asLead) {
      // A role-name hit (`Implement`) keeps role: true like decideArm's, so result.ab still reports the provider it ran on.
      ab = { mode: "arm", arm: null, requestedArm: asked.wf, swapped: false, reason: "override", counts: null, profile: profileName, ...(asked.role ? { role: true } : {}) };
    }
  } else if (profileName) {
    const abLane = clean(labels.lane);
    const abTeam = clean(labels.team);
    ab = await decideArm({
      profile: profileName, stakes: stakesNow, asLead, labels: { ...(args.labels ?? {}), ...(stakesNow ? { stakes: stakesNow } : {}), ...(kindNow ? { kind: kindNow } : {}) }, lane: abLane, team: abTeam,
      arms: ctx.implementerArms,
      capProbe: () => (ctx.readCaps ? ctx.readCaps() : readArmCaps({ env: ctx.env, stakes: stakesNow, kind: kindNow, role: profileName })),
      listAgents: async () => entriesOf(await ctx.withBackend({ lane: abLane }, (b) => (b.fetchAgents ?? b.listAgents).call(b, { filter: { includeArchived: true } }))).map((e) => e?.agent ?? e),
    });
    if (ab?.swapped && !ab.role) pickedProfile = ab.profile;
  }
  if (profileName) {
    const stk = {
      lane: clean(labels.lane),
      stakes: stakesNow,
      ...(kindNow ? { kind: kindNow } : {}),
      ...(isUiPhaseLabel(labels[UI_PHASE_LABEL]) ? { uiPhase: true } : {}),
      ...(ab?.role && ab.arm && !["pin", "wf"].includes(ab.reason) ? { prefer: ab.provider || armProvider(ab.arm) } : {}),
      ...(ab?.role && ab.tier ? { tier: ab.tier } : {}),
      ...(ab?.role && ab.armModel ? { armModel: ab.armModel } : {}),
      ...(given.provider || given.model ? { override: { provider: given.provider, model: given.model } } : {}),
    };
    let hit;
    try {
      hit = await ctx.resolveProfile(pickedProfile, profiles, stk);
    } catch (error) {
      // A local preview cannot authorize or audit a Review. Forward even a
      // tier/disabled refusal so the server checks authorization first, then
      // independently re-runs admission with the actual writer and caps.
      // A verified agent also needs the live hook to check owner-granted
      // coverage. Never forward an unknown lineage as a capacity shortage.
      const deferCoverage = callerAgentId(ctx) && error?.code === "NO_ELIGIBLE_REVIEWER" &&
        error.reason === "no-independent-reviewer" && isWriterRole(pickedProfile);
      if (!error?.spawnRefused || !(deferCoverage || (stk.override && isReviewRole(pickedProfile)))) throw error;
      if (deferCoverage) labels["vs.require-review-coverage"] = "1";
      hit = { profile: { name: pickedProfile, roleKey: lookupRole(pickedProfile)?.key }, spawn: {} };
    }
    if (!hit && ab?.swapped) { // fail open: the swapped-to profile is not installed, keep the requested one
      hit = await ctx.resolveProfile(profileName, profiles, stk);
      ab = { ...ab, arm: ab.requestedArm, swapped: false, failOpen: true, reason: "fail-open:not-installed" };
    }
    if (!hit) {
      const known = profiles.map((p) => p.name).join(", ");
      throw new Error(`unknown profile "${profileName}". Known: ${known}`);
    }
    ({ profile, spawn } = hit);
  } else if (!given.provider) {
    throw new Error("profile is required (or provider + model)");
  }
  const resolvedLead = checkedSpawnRole(profile?.name || profile?.id, profile) === LEAD_ROLE;
  if (!asLead && resolvedLead) throw new Error(`cannot spawn a lead: profile "${profileName}" resolved to a lead after authorization`);
  if (asLead && !resolvedLead) throw new Error(`cannot spawn a lead: profile "${clean(profile?.name) || profileName || "none"}" is not a "${LEAD_PROFILE_PREFIX}" profile`);
  const isPainter = !asLead && lookupRole(profile?.roleKey || profile?.name || profileName)?.key === "art-painter";
  const startsPainter = !asLead && !args._duetPartner && ART_PAINTERS.has(ART_DUET[profile?.name]);
  if (isPainter || startsPainter) {
    validatePainterBatch(args.sprites, prompt);
  }
  const initialPrompt = isPainter && args.sprites?.length
    ? `${prompt}\n\nSprites in this batch:\n${args.sprites.map((sprite) => `- ${sprite}`).join("\n")}`
    : prompt;
  const provider = given.provider || spawn.provider;
  const model = given.model || (given.provider && given.provider !== spawn.provider ? "" : spawn.model);
  const modeId = given.modeId || spawn.modeId;
  const givenThinking = clean(pick(args, "thinkingOptionId", "thinking"));
  const thinkingOptionId = givenThinking || (given.provider && given.provider !== spawn.provider ? "" : clean(spawn.thinkingOptionId));
  if (asLead) {
    const { team: canonTeam, lane: canonLane } = labels;
    const leaseKey = `${canonTeam}:${canonLane}`;
    if (leadSpawnLeases.has(leaseKey)) throw new Error(`cannot spawn a lead: a lead spawn for lane "${canonLane}" is already in flight`);
    leadSpawnLeases.add(leaseKey);
    lease.key = leaseKey;
    let live;
    try {
      live = await ctx.findLiveLeads({ team: canonTeam, lane: canonLane });
    } catch (e) {
      throw new Error(e?.message?.startsWith("can't verify") ? e.message : `can't verify the lane has no live lead: ${e?.message ?? e}`);
    }
    if (live.length) throw new Error(`cannot spawn a lead: lane "${canonLane}" already has a live lead (${live.map((a) => a.id).join(", ")})`);
  }
  const role = asLead ? LEAD_ROLE : WORKER_ROLE;
  labels.role = role;
  if (profile) labels.profile = profile.name || profile.id; // by name: the plugin, failover and digest identity all match names
  else delete labels.profile; // a caller-supplied profile label can make the agent read as a digest
  if (callerAgentId(ctx)) labels["vs.parent"] = callerAgentId(ctx); // the verified caller (or the claimed id under the fallback)
  delete labels.ord; // ordinals are assigned by the squad, never by a spawn arg
  labels.job = clean(labels.job) || title;
  // Which of model/thinking came from the profile rather than the caller: the before.agent.create hook must not read those as an explicit override of the stakes ladder.
  delete labels["vs.profile-derived"];
  const reviewStamp = [profile?.roleKey, profile?.name, profileName].some(name => name && isReviewRole(name));
  if (reviewStamp) {
    if (args.overrideReason !== undefined) labels[OVERRIDE_REASON] = args.overrideReason;
    if (args.overrideAuthRef !== undefined) labels[OVERRIDE_AUTH_REF] = args.overrideAuthRef;
  }
  const derived = [reviewStamp && !given.provider ? "provider" : "", !given.model && model ? "model" : "", !givenThinking && thinkingOptionId ? "thinking" : ""].filter(Boolean);
  if (derived.length) labels["vs.profile-derived"] = derived.join(",");
  // H1 (idea-974): a ROLE-name spawn's caller provider/model win in the spawn hook (resolveRoute `explicit`); the hook can't
  // tell them from a filled-in default by config alone, so name them here.
  // Forward label-only Review attempts for server authorization and audit.
  if (!reviewStamp || given.provider || given.model) {
    delete labels[ROUTE_OVERRIDE_LABEL];
    delete labels[PROVIDER_PIN_LABEL];
  }
  if (profile?.roleKey && (given.provider || given.model)) {
    const ov = routeOverrideLabel({ provider: given.provider, model: given.model });
    if (ov) labels[ROUTE_OVERRIDE_LABEL] = ov;
  } else if (!profile?.roleKey && isReviewRole(profile?.name || profileName) && (given.provider || given.model)) {
    // idea-1414: legacy review profiles never carry vs.route-override, so mark an explicit pin separately.
    labels[PROVIDER_PIN_LABEL] = "1";
  }
  // R0 arm stamps are written only by this tool (a caller-supplied vs.arm would skew the per-lane counts).
  for (const k of [ARM_LABEL, ARM_REASON_LABEL, MODEL_LABEL]) delete labels[k];
  if (ab) {
    const opted = ["pin", "wf", "override"].includes(ab.reason);
    if (!opted && ab.arm) labels[ARM_LABEL] = ab.arm; // only alternation members count toward the next pick
    labels[ARM_REASON_LABEL] = ab.reason;
  }
  // R2: every spawn names its model (not only arm picks); the spawn hook re-syncs it to the final model after failover /
  // the stakes ladder, or drops it when the provider's own default runs.
  if (model) labels[MODEL_LABEL] = model;
  // EXP14 (@per idea-1518): an Opus/Sonnet WORKER spawn alternates per lane between the vs.ctx=120 (today's ladder) and
  // vs.ctx=160 worker context arms (exp14-ctx.mjs); the worker guard reads vs.ctx back at runtime. Only this tool writes the
  // stamps: a caller's valid vs.ctx is kept as an override (vs.ctx-reason=override, never counted); leads, other models and
  // a failed agent-list read get none. ctx.exp14 === false turns it off (tests / kill switch).
  const askedCtx = labels[CTX_LABEL];
  delete labels[CTX_LABEL];
  delete labels[CTX_REASON_LABEL];
  const ctxArm = await decideCtx({
    asLead, role, model, labels: { [CTX_LABEL]: askedCtx }, lane: labels.lane, team: labels.team, enabled: ctx.exp14 !== false,
    listAgents: async () => entriesOf(await ctx.withBackend({ lane: labels.lane }, (b) => (b.fetchAgents ?? b.listAgents).call(b, { filter: { includeArchived: true } }))).map((e) => e?.agent ?? e),
  });
  if (ctxArm?.ctx) {
    labels[CTX_LABEL] = ctxArm.ctx;
    labels[CTX_REASON_LABEL] = ctxArm.reason;
  }
  const spawnCwd = clean(args.cwd) || ctx.cwd;
  const allowMainCheckout = hasMainCheckoutOptOut(labels);
  if (allowMainCheckout) labels[ALLOW_MAIN_CHECKOUT_LABEL] = "1";
  const writerTarget = profileName || profile?.roleKey || profile?.name || labels.profile || "";
  if (!asLead && !allowMainCheckout && writerTarget && isWriterRole(writerTarget)) {
    const ck = await gitCheckoutKind(spawnCwd, {
      git: async (dir, gitArgs) => {
        const { gitExecOffLoop } = await import("../git-spawn.mjs");
        const r = await gitExecOffLoop(dir, gitArgs, 4000);
        return r.ok ? r.out : null;
      },
    });
    if (ck.kind === "main-checkout" && !(await isManagedScratchCheckout(spawnCwd, ck))) {
      throw Object.assign(
        new Error(formatMainCheckoutWriterRefusal(profile?.name || profileName || writerTarget, ck.repoRoot)),
        { spawnRefused: true, code: "MAIN_CHECKOUT_WRITER", status: 400 },
      );
    }
  }
  // idea-1517 (@per V1): a Review spawn forwards only the caller's explicit writer label(s) (writer / writer-family /
  // writerFamily / vs.writer-family) as the vs.writer-family stamp + env twin. The spawn hook always re-reads the branch
  // record itself (labels.branch/unit and the worktree cwd -> implementer runs, archived too) and unions it, so no roster
  // fetch here (L4 rn-946125579299). A label can add a family, never hide the real writer's; non-Review spawns drop it.
  // r2 (rn-919b2d98d937 H2): invalid explicit tokens ("mistral", an empty label) stay in the stamp ("?" for an empty one) so
  // the spawn hook refuses them; dropping them here would erase a caller's vs.writer-family before the gate saw it.
  const writerStamp = reviewStamp ? writerStampOf(labels) : []; // r3 H1: one parser (array labels keep their families)
  delete labels[WRITER_FAMILY_LABEL];
  delete labels[WRITER_SOURCE_LABEL];
  if (writerStamp.length) {
    labels[WRITER_FAMILY_LABEL] = writerStamp.join("+");
    labels[WRITER_SOURCE_LABEL] = "label";
  }
  await refuseOnQuietHours(ctx, { team: labels.team, asLead }); // idea-2153: before createAgent (and before a lane-hold notice is claimed)
  if (!asLead && labels.lane) await refuseOnLaneHold(ctx, { team: labels.team, lane: labels.lane }); // idea-820: before createAgent
  // idea-3135 M1/M2: undefined, null and "" mean no promiseRef (a plain dispatch); anything else is a
  // supplied ref that must be valid (false, 0, "   " and non-strings fail closed).
  delete labels[WORK_ID_INFERRED_LABEL]; // set only by the preflight below, never by a caller
  const explicitRef = Object.hasOwn(labels, "vs.promise-ref");
  const rawRef = explicitRef ? labels["vs.promise-ref"] : args.promiseRef;
  const promiseRef = rawRef === undefined || rawRef === null || rawRef === "" ? undefined : rawRef;
  if (explicitRef && promiseRef === undefined) delete labels["vs.promise-ref"];
  if (role === "worker") {
    const { assertStudioSpawn, studioHubCaller } = await import("../spawn-route.mjs");
    const caller = { callerRole: clean(ctx.identity.role).toLowerCase(), callerTeam: team, callerLane: lane };
    const homeDir = homeOf(ctx.env);
    const rootDir = ctx.rootDir ?? ctx.env?.VIBESQUAD_ROOT ?? path.resolve(import.meta.dirname, "../..");
    const callerIsHub = ctx.identity.overlord === true ||
      studioHubCaller({ ...caller, callerTeams: ctx.teams, homeDir, rootDir });
    const callerWorkId = labels["vs.work-id"];
    const workId = assertStudioSpawn({ team: labels.team, lane: labels.lane, role, kind: labels.kind,
      ...caller, callerIsHub, profile: labels.profile, targetRole: profile?.roleKey || profile?.role,
      workId: callerWorkId, promiseRef, homeDir, rootDir, baseDir: ctx.baseDir });
    if (workId) labels["vs.work-id"] = workId;
    // idea-3135 r2 M1: a plain dispatch's workId is inferred, not caller-supplied. Mark it so the final
    // hook re-runs the plain-dispatch check instead of treating it as an explicit, slot-gated workId.
    if (workId && !callerWorkId && promiseRef === undefined) labels[WORK_ID_INFERRED_LABEL] = "1";
  }
  // Preserve the gate's refusal codes above. Optional routes still need a well-formed ref.
  if (promiseRef !== undefined) {
    if (typeof promiseRef !== "string" || !PROMISE_REF_RE.test(promiseRef))
      throw Object.assign(new Error("Invalid promiseRef, expected proposal:<id>"), { code: "PROMISE_NOT_AUTHORIZED", status: 409 });
    labels["vs.promise-ref"] = promiseRef;
  }
  const env = {
    VS_ROLE: role,
    ...(labels["vs.work-id"] ? { VS_WORK_ID: labels["vs.work-id"] } : {}),
    ...(labels[WORK_ID_INFERRED_LABEL] ? { [WORK_ID_INFERRED_ENV]: "1" } : {}),
    ...(labels["vs.promise-ref"] ? { VS_PROMISE_REF: labels["vs.promise-ref"] } : {}),
    ...(labels.kind ? { VS_KIND: labels.kind } : {}),
    ...(labels.profile ? { VS_PROFILE: labels.profile } : {}),
    ...(labels[ROUTE_OVERRIDE_LABEL] ? { [ROUTE_OVERRIDE_ENV]: labels[ROUTE_OVERRIDE_LABEL] } : {}),
    ...(reviewStamp && labels["vs.profile-derived"] ? { VS_PROFILE_DERIVED: labels["vs.profile-derived"] } : {}),
    ...(reviewStamp && labels[OVERRIDE_REASON] ? { VS_OVERRIDE_REASON: labels[OVERRIDE_REASON] } : {}),
    ...(reviewStamp && labels[OVERRIDE_AUTH_REF] ? { VS_OVERRIDE_AUTH_REF: labels[OVERRIDE_AUTH_REF] } : {}),
    ...(labels[PROVIDER_PIN_LABEL] ? { [PROVIDER_PIN_ENV]: labels[PROVIDER_PIN_LABEL] } : {}),
    ...(allowMainCheckout ? { [ALLOW_MAIN_CHECKOUT_ENV]: "1" } : {}),
    ...(labels[WRITER_FAMILY_LABEL] ? { [WRITER_FAMILY_ENV]: labels[WRITER_FAMILY_LABEL], [WRITER_SOURCE_ENV]: labels[WRITER_SOURCE_LABEL] || "label" } : {}),
    ...(labels.lane ? { VS_LANE: labels.lane } : {}),
    ...(labels.team ? { VS_TEAM: labels.team } : {}),
  };
  const spawnBody = {
    config: {
      provider, model, cwd: spawnCwd, title,
      ...(modeId ? { modeId } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(spawn.systemPrompt ? { systemPrompt: spawn.systemPrompt } : {}),
    },
    // G2: a non-Claude lead cannot cap its own tool output; first boot gets the rule line the successor prompt carries.
    initialPrompt: asLead && isNonClaudeProvider(provider) ? `${prompt}

${NON_CLAUDE_LEAD_CAP_RULES}` : initialPrompt,
    labels,
    env,
  };
  const created = !agentCallerOf(ctx) && typeof ctx.spawnViaServer === "function"
    ? await ctx.spawnViaServer(spawnBody)
    : await ctx.withBackend({ lane: labels.lane, requireRunner: true }, (b) => b.createAgent(spawnBody));
  const agent = agentOf(created);
  const result = { id: agent?.id ?? created?.agentId ?? created?.id, title: agent?.title || title };
  // Record ordinary One Chat lead worker delegations into self-closing temporary specialist teams.
  // Skips scheduler-managed spawns (vs.scheduler-attempt) so scheduler jobs are never duplicated,
  // and passes the already-created agentId so no duplicate worker is ever spawned.
  if (
    !asLead
    && role === WORKER_ROLE
    && result.id
    && clean(ctx.identity.role).toLowerCase() === LEAD_ROLE
    && !clean(labels["vs.scheduler-attempt"])
    && labels.team
  ) {
    const teamsForScope = ctx.teams ?? loadTeamsRegistry(ctx.rootDir);
    if (isOneChatSpecialistScope(labels.team, labels.lane, teamsForScope)) {
      const spScope = { teamId: labels.team, laneId: labels.lane || labels.team };
      const spHome = homeOf(ctx.env) ?? undefined;
      const spRec = await recordChatDelegationSpawn(
        spScope,
        {
          agentId: result.id,
          profile: labels.profile || profileName || "Worker",
          title: result.title,
          labels,
          commitmentIds: Array.isArray(args.commitmentIds) ? args.commitmentIds : undefined,
        },
        {
          ...(spHome ? { homeDir: spHome } : {}),
          appendLog: async (entry) => {
            const { appendVsLogEntry } = await import("../brainstorm.mjs");
            await appendVsLogEntry(
              {
                teamId: entry.team,
                laneId: entry.lane,
                agent: callerAgentId(ctx) || "lead",
                type: entry.type === "specialist-team-opened" ? "metric" : entry.type,
                text: entry.text,
                refs: entry.refs ?? [],
              },
              spHome ? { homeDir: spHome } : {},
            );
          },
        },
      );
      if (spRec?.team?.id) {
        result.specialistTeamId = spRec.team.id;
      }
    }
  }
  const spawnWarnings = [featureWarning, doingWarning, partWarning].filter(Boolean);
  if (spawnWarnings.length) result.warning = spawnWarnings.join("; ");
  // R2 (PLAN_PER_ROLES_LADDER_1125): `Role · model · reason`, read back from the created agent (the runner returns it after
  // the spawn hook ran), so the result names what actually runs: the agent's model, else the hook's `vs.model`. The reason is
  // the hook's `why=` on `vs.route`. Only when the hook did not run (no `why=`) does this tool fall back to its own pre-hook
  // pick: after the hook, no model means the provider's own default runs, so the pre-hook `model` would name one that doesn't.
  const hookWhy = routeWhy(agent?.labels?.["vs.route"]);
  const actualModel = clean(agent?.model) || clean(agent?.labels?.[MODEL_LABEL]) || (hookWhy ? "" : model) || "";
  // C fu3: the provider the spawn actually landed on after the spawn hook ran (soft hop, hard-cap failover, or plain route).
  const actualProvider = clean(agent?.provider) || provider || "";
  let reasonShown =
    hookWhy ||
    shownSpawnReason({
      // A pre-R2 hook's `reason=` (no `why=`) still names a failover; so does an agent that came back on another provider
      // than this tool asked for.
      hookReason: /(?:^|\s)reason=(\S+)/.exec(String(agent?.labels?.["vs.route"] ?? ""))?.[1] ?? "",
      failover: Boolean(clean(agent?.provider) && provider && clean(agent?.provider) !== provider),
      override: Boolean(given.provider || given.model),
      arm: Boolean(labels[ARM_LABEL]),
      legacyName: Boolean(lookupRole(profile?.name || profileName)?.legacy),
      routed: Boolean(profile),
    });
  const roleName = lookupRole(profile?.name || profileName)?.role?.name || "";
  // C fu2 L1: an arm pick that skipped a family for its soft line shows `soft`, distinct from a hard cap skip (`capped`).
  if (ab?.soft) reasonShown = SPAWN_REASON.SOFT;
  result.spawned = spawnShownLine({ role: roleName, model: actualModel, reason: reasonShown });
  // C fu1 L3: name the soft line itself ("pool 78% >= soft 70: interruptible only -> antigravity-cli"), from the hook's
  // vs.route or an arm pick that skipped a soft pool; a soft skip is never reported as capped.
  const softShown = routeSoftReason(agent?.labels?.["vs.route"]) || (ab?.soft ? String(ab.reason ?? "") : "");
  if (softShown) result.soft = formatSoftReason(softShown); // machine text stays on result.ab.reason
  if (ab) {
    const shown = labels.profile ?? profileName;
    result.ab = {
      arm: ab.arm, reason: ab.reason, model: actualModel || null, profile: shown, swapped: ab.swapped, counts: ab.counts,
      ...(ab.swapped && !ab.role ? { requested: profileName } : {}), ...(ab.role ? { provider: actualProvider || null } : {}), ...(ab.capped ? { capped: true } : {}), ...(ab.soft ? { soft: true } : {}),
    };
    // One line a lead can read without digging: `arm=neon reason=alternation model=gemini-4-neon (Implement - Sonnet -> ...)`.
    // A role spawn keeps its name, so a swap shows the provider it moved to: `(Implement -> antigravity-cli)`.
    const moved = ab.role ? actualProvider : shown;
    result.route = `arm=${ab.arm ?? "none"} reason=${ab.reason} model=${actualModel || "?"}${ab.swapped ? ` (${profileName} -> ${moved})` : ""}`;
    const counts = ab.counts ? ` counts=${Object.entries(ab.counts).map(([k, v]) => `${k}:${v}`).join(",")}` : "";
    // idea-962: opt-outs (pin / wf / override) log too, so @per can count them; they never carry vs.arm, so they still
    // are not alternation data (countArms reads vs.arm only). refs = the new agent, so the metric joins its outcome.
    const metric = `implementer-arm: ${profileName} -> ${ab.role ? `${shown}@${actualProvider}` : shown} arm=${ab.arm ?? "none"} reason=${ab.reason} model=${actualModel || "?"} lane=${labels.lane ?? ""}${counts}`;
    try { await ctx.writeLog({ type: "metric", text: metric, ...(result.id ? { refs: [result.id] } : {}) }); } catch { /* metrics are best effort: never fail the spawn */ }
  }
  if (ctxArm) {
    // The hook failed over off Opus/Sonnet (or dropped vs.model): the guard ignores vs.ctx there (ctxOfAgent), so report
    // no arm (ctx=none reason=failover) and name only the model that runs, never the pre-hook pick.
    const lost = Boolean(ctxArm.ctx) && !isCtxModel(actualModel);
    const arm = lost ? null : ctxArm.ctx;
    const why = lost ? "failover" : ctxArm.reason;
    result.ctx = { arm, reason: why, counts: ctxArm.counts };
    const counts = ctxArm.counts ? ` counts=${Object.entries(ctxArm.counts).map(([k, v]) => `${k}:${v}`).join(",")}` : "";
    const metric = `worker-ctx-arm: ctx=${arm ?? "none"} reason=${why} model=${actualModel || "?"} lane=${labels.lane ?? ""}${counts}`;
    try { await ctx.writeLog({ type: "metric", text: metric, ...(result.id ? { refs: [result.id] } : {}) }); } catch { /* best effort: never fail the spawn */ }
  }
  if (asLead && clean(ctx.identity.role).toLowerCase() === "brainstorm") await logPlanHandoff(ctx, prompt, "spawn"); // a hub lead spawning another lane's lead is not a Buddy handoff
  const partnerName = !asLead && !args._duetPartner ? ART_DUET[labels.profile] : undefined;
  if (partnerName) {
    try {
      const partner = await spawnArtPartner(ctx, args, { partnerName, self: result, selfProfile: labels.profile, job: labels.job, lane: labels.lane });
      if (partner) result.partner = partner;
    } catch (e) {
      result.partnerError = String(e?.message ?? e); // the primary exists: return its id so a retry doesn't duplicate it
    }
  }
  return result;
}

function validatePainterBatch(sprites, prompt) {
  if (sprites !== undefined && (!Array.isArray(sprites) || sprites.some((sprite) => typeof sprite !== "string" || !sprite.trim()))) {
    throw new Error("Art Painter sprites must be an array of non-empty target paths.");
  }
  // Legacy callers name their PNG targets in the brief. An explicit list identifies the batch when the brief also names references.
  const paths = /["'`]([^"'`\r\n]+?\.png)["'`]|([^\s"'`<>()\[\]{};,]+?\.png)(?=$|[\s"'`<>()\[\]{}:;,.!?])/gi;
  const count = sprites?.length || new Set(Array.from(prompt.matchAll(paths), (match) => match[1] ?? match[2])).size;
  if (count > MAX_ART_SPRITES) {
    throw new Error(`Art Painter accepts at most ${MAX_ART_SPRITES} sprites per spawn. Split the work into batches of ≤${MAX_ART_SPRITES} sprites.`);
  }
}

// Art duet: spawning one half of Painter + Director starts the other (same job) unless that job already has a live partner.
// The profile pairs (ART_DUET / ART_PAINTERS) live in server/art-duet.mjs, shared with the worker auto-close (idea-783).

async function spawnArtPartner(ctx, args, { partnerName, self, selfProfile, job, lane }) {
  const live = await ctx.withBackend({ lane, requireRunner: true }, (b) => (b.fetchAgents ?? b.listAgents).call(b, {})).catch(() => null);
  const roster = entriesOf(live).map((e) => e?.agent ?? e).filter((a) => isLiveDuetMember(a) && a.id !== self.id);
  const laneKey = clean(lane).toLowerCase();
  const explicitId = clean(args.partnerId ?? args.labels?.partnerId);
  const isPainter = ART_PAINTERS.has(selfProfile);
  const painterId = isPainter ? self.id : null;
  const explicitPartner = explicitId && roster.find((a) => {
    const profile = clean(a.labels?.profile);
    const agentLane = clean(a.labels?.lane).toLowerCase();
    return a.id === explicitId
      && (!laneKey || !agentLane || agentLane === laneKey)
      && Object.hasOwn(ART_DUET, profile)
      && ART_PAINTERS.has(profile) !== isPainter;
  });
  const normJob = normalizeDuetJob(job);
  const existing = explicitPartner || (normJob && roster.find((a) =>
    clean(a.labels?.profile) === partnerName
    && clean(a.labels?.lane).toLowerCase() === laneKey
    && normalizeDuetJob(a.labels?.job) === normJob));
  const sendOpts = callerAgentId(ctx) ? { senderId: callerAgentId(ctx) } : { serverPing: true };
  if (existing) {
    const msg = painterId
      ? `Your Art Director is agent ${existing.id}. Send it each gallery PNG via \`send\`.`
      : `Your Art Painter is agent ${existing.id}; it will send you gallery PNGs. Judge them and reply with numbered fixes or PASS.`;
    await ctx.withBackend({ id: self.id }, (b) => b.sendAgentPrompt(self.id, msg, sendOpts)).catch(() => {});
    if (painterId) {
      const contMsg = `Your Art Painter continued as agent ${self.id}; it will send you gallery PNGs.`;
      await ctx.withBackend({ id: existing.id }, (b) => b.sendAgentPrompt(existing.id, contMsg, sendOpts)).catch(() => {});
    }
    return existing.id;
  }
  const brief = clean(args.prompt ?? args.initialPrompt);
  const prompt = painterId
    ? `You are the Art Director in a Painter + Director duet. Your Painter is agent ${painterId}; it will send you gallery PNG paths via \`send\`. Reply with numbered fixes or PASS (max round 4).\n\nBrief:\n${brief}`
    : `You are the Art Painter in a Painter + Director duet. Your Director is agent ${self.id}; send it each gallery PNG path via \`send\` and fix only its numbered items until PASS or round 4.\n\nBrief:\n${brief}`;
  // The partner is a different profile (often another provider): it never inherits the caller's provider/model/mode/thinking.
  const { provider: _p, model: _m, modeId: _mi, mode: _mo, thinkingOptionId: _t, thinking: _th, partnerId: _pid, ...partnerArgs } = args;
  const partnerLabels = { ...(args.labels ?? {}), job };
  delete partnerLabels.partnerId;
  const p = await spawnWorker(ctx, { ...partnerArgs, _duetPartner: true, profile: partnerName, prompt, title: `${partnerName} · ${job}`, labels: partnerLabels });
  const msg = painterId
    ? `Your Art Director is agent ${p.id}. Send it each gallery PNG via \`send\`.`
    : `Your Art Painter is agent ${p.id}; it will send you gallery PNGs. Judge them and reply with numbered fixes or PASS.`;
  await ctx.withBackend({ id: self.id }, (b) => b.sendAgentPrompt(self.id, msg, sendOpts)).catch(() => {});
  return p.id;
}

async function sendTool(ctx, args = {}) {
  const id = need(args, "id", "agentId");
  const text = need(args, "text", "prompt", "message");
  await verifyCaller(ctx); // X1b: a wrong/missing token is a 403 before anything is sent
  // Owner turns jump the queue: only a caller with no agent id AND owner proof (the local token) is the owner. An agent
  // carries senderId instead (the runner sets owner/senderId from the verified caller anyway); no proof = no opts.
  const sender = callerAgentId(ctx);
  const opts = sender ? { senderId: sender } : (await hasOwnerProof(ctx))
    ? (args.serverPing === true ? { serverPing: true } : { owner: true })
    : undefined;
  const res = await ctx.withBackend({ id }, (b) => b.sendAgentPrompt(id, text, opts));
  if (clean(ctx.identity.role).toLowerCase() === "brainstorm" && planPathInText(text) && (await isOwnLaneLead(ctx, res?.redirectedTo || id))) await logPlanHandoff(ctx, text, "send");
  return res?.redirectedTo ? { id, sent: true, redirectedTo: res.redirectedTo } : { id, sent: true };
}

async function waitTool(ctx, args = {}) {
  const id = need(args, "id", "agentId");
  const sec = Number(pick(args, "timeoutSec", "timeout") ?? 0);
  const res = await ctx.withBackend({ id }, (b) => b.waitForFinish(id, sec > 0 ? Math.round(sec * 1000) : 0));
  const snap = await snapshot(ctx, id, args.full === true ? MAX_FULL_LAST_MESSAGE : COMPACT_LAST_MESSAGE).catch(() => null);
  return { id, status: res?.status ?? "error", ...(res?.error ? { error: String(res.error) } : {}), lastMessage: snap?.lastMessage ?? "" };
}

const STATUS_POLL_WINDOW_MS = 60_000;
const STATUS_POLL_FIRM_AFTER = 5;
const STATUS_POLL_MAX_PAIRS = 1024;
const statusPolls = new Map();

async function statusTool(ctx, args = {}) {
  const id = need(args, "id", "agentId");
  const full = args.full === true;
  const snap = await snapshot(ctx, id, Infinity);
  const { status, title, queued, lastMessage } = snap;
  // Fingerprint the whole reply so a change outside the compact excerpt still resets the streak.
  const messageHash = createHash("sha256").update(lastMessage, "utf16le").digest("hex");
  const key = JSON.stringify([callerAgentId(ctx), id]);
  const now = ctx.now?.() ?? Date.now();
  const previous = statusPolls.get(key);
  const repeated = !full && previous && now >= previous.lastAt && now - previous.lastAt < STATUS_POLL_WINDOW_MS
    && previous.status === status && previous.title === title && previous.ahead === queued?.ahead
    && previous.wasQueued === Boolean(queued) && previous.messageHash === messageHash;
  const since = repeated ? previous.since : now;
  const repeats = repeated ? Math.min(previous.repeats + 1, STATUS_POLL_FIRM_AFTER) : 0;
  // Refresh the LRU on every read. The short window expires a pair's streak after a gap in polling.
  statusPolls.delete(key);
  statusPolls.set(key, { lastAt: now, since, repeats, status, title, ahead: queued?.ahead, wasQueued: Boolean(queued), messageHash });
  if (statusPolls.size > STATUS_POLL_MAX_PAIRS) statusPolls.delete(statusPolls.keys().next().value);

  const cap = full ? MAX_FULL_LAST_MESSAGE : COMPACT_LAST_MESSAGE;
  if (lastMessage.length > cap) snap.lastMessage = clipText(lastMessage, cap);
  if (repeated) {
    const watch = `watch (vs watch add ${id})`;
    const advice = repeats >= STATUS_POLL_FIRM_AFTER ? `stop polling and use ${watch}` : `use ${watch} instead of polling`;
    snap.hint = `unchanged since ${Math.floor((now - since) / 1000)}s ago; ${advice}`;
  }
  return snap;
}

async function cancelTool(ctx, args = {}) {
  const id = need(args, "id", "agentId");
  await verifyCaller(ctx); // X1b: the runner then scopes the cancel to the verified caller
  if (args.background === true) { // idea-230: stop an idle agent's held background shells (runner POST /agents/<id>/stop-background), not its turn
    const r = await ctx.withBackend({ id }, (b) => b.stopBackground(id));
    return { id, stoppedBackground: r?.stopped ?? [], ...(r?.spared ? { spared: r.spared, held: r.held } : {}) };
  }
  const sender = callerAgentId(ctx);
  const cancelOpts = !sender && (await hasOwnerProof(ctx)) ? { owner: true } : undefined;
  await ctx.withBackend({ id }, (b) => b.cancelAgent(id, cancelOpts));
  return { id, cancelled: true };
}

async function listTool(ctx) {
  const { team, lane } = ctx.identity;
  const res = await ctx.withBackend({ lane }, (b) => (b.fetchAgents ?? b.listAgents).call(b, {}));
  return entriesOf(res)
    .map((e) => e?.agent ?? e)
    .filter((a) => a && !a.archivedAt && (!lane || clean(a.labels?.lane).toLowerCase() === lane.toLowerCase()) && (!team || !a.labels?.team || clean(a.labels.team).toLowerCase() === team.toLowerCase()))
    .map((a) => ({ id: a.id, title: a.title ?? "", status: agentDisplayStatus(a), role: a.labels?.role ?? "", profile: a.labels?.profile ?? "" }));
}

async function reportTool(ctx, args = {}) {
  const type = clean(args.type);
  if (!REPORT_TYPES.includes(type)) throw new Error(`type must be one of: ${REPORT_TYPES.join(", ")}`);
  const text = clean(args.text);
  if (!text) throw new Error("text is required");
  if (args.reviewOverrideAsk === true) {
    throw new Error("Reviews never need the owner; fix and spawn the next Review instead of setting reviewOverrideAsk.");
  }
  // @desk D1: optional structured needs-you fields (decides / do = lean / alt / kind / gate), same validation as `vs log needs-you`.
  const structured = { decides: args.decides, do: args.do, alt: args.alt, kind: args.kind, gate: args.gate };
  const given = Object.entries(structured).filter(([, v]) => v !== undefined);
  if (given.length && type !== "needs-you") throw new Error(`${given.map(([k]) => k).join(", ")} only apply to type needs-you`);
  // Preserve omitted gate as undefined so missing gates fail closed on the server instead of fabricating gate="none".
  const fields = validateNeedsYouFields(type, text, structured);
  if ((args.slot !== undefined || args.replaces !== undefined) && type !== "needs-you") throw new Error("slot and replaces only apply to type needs-you");
  const slot = validateNeedsYouSlot(args.slot);
  const replaces = clean(args.replaces);
  if (args.replaces !== undefined && !DECISION_ID_SHAPE.test(replaces)) throw new Error("replaces must be a Decision Desk id (ny-… / nl-…)");
  // G2 / idea-1674: closes = a decision id or "last" (your own newest open needs-you), on a decision entry only; the server decides.
  const closes = args.closes === undefined || args.closes === null ? "" : clean(args.closes);
  if (closes && type !== "decision") throw new Error("closes only applies to type decision");
  if (closes && closes !== "last" && !DECISION_ID_SHAPE.test(closes)) throw new Error('closes must be a decision id (ny-… / nl-…) or "last"');
  const duplicateOf = args.duplicateOf === undefined || args.duplicateOf === null ? "" : clean(args.duplicateOf);
  if (duplicateOf && (type !== "decision" || !closes)) throw new Error("duplicateOf only applies to type decision with closes");
  if (duplicateOf && !DECISION_ID_SHAPE.test(duplicateOf)) throw new Error("duplicateOf must be a decision id (ny-… / nl-…)");
  if (duplicateOf && duplicateOf === closes) throw new Error("duplicateOf must name a different card than closes");
  await verifyCaller(ctx); // X1b: 403 on a bad token before the server is asked; the server re-attributes the entry
  const entry = await ctx.writeLog({
    type,
    text,
    refs: args.refs,
    ...(fields ?? {}),
    ...(type === "needs-you" && args.gate !== undefined ? { gate: args.gate } : {}),
    ...(closes ? { closes } : {}),
    ...(duplicateOf ? { duplicateOf } : {}),
    ...(slot !== undefined ? { slot } : {}),
    ...(replaces ? { replaces } : {}),
  });
  const chatFyi = entry?.chatFyi === true;
  const warning = chatFyi ? "" : needsYouWarnings(type, text, fields).join("; ");
  const meta = entry && typeof entry === "object" ? { agent: entry.agent, refs: entry.refs, ...(entry.decisionId ? { decisionId: entry.decisionId } : {}), ...(entry.close ? { close: entry.close } : {}) } : {};
  return {
    logged: true, type: entry?.type ?? type, ...meta,
    ...(chatFyi ? { chatFyi: true, note: NEEDS_YOU_NO_CARD_NOTICE } : {}),
    ...(entry?.slot ? { slot: entry.slot } : {}),
    ...(entry?.slotUpdate ? { slotUpdate: entry.slotUpdate } : {}),
    ...(warning ? { warning } : {}),
    ...(entry?.warnings ? { warnings: entry.warnings } : {}),
  };
}

const HANDOFF_DEDUPE_MS = 10 * 60_000;
const handoffView = (r, extra = {}) => ({
  id: r.successorId ?? r.id,
  title: r.title ?? r.successor?.title ?? "",
  oldLeadId: r.oldLeadId,
  ...(r.deduped ? { deduped: true } : {}),
  ...extra,
});

/** A lead's handoff request that names another agent or lane than itself (the Overlord's cross-lane form). */
async function isCrossLaneRequest(ctx, askedId, askedLane, callerId) {
  if (askedId && askedId !== callerId) return true;
  if (!askedLane) return false;
  const teams = ctx.teams ?? loadTeamsRegistry();
  const mine = findLaneInRegistry(clean(ctx.identity.lane), teams);
  return !mine || findLaneInRegistry(askedLane, teams)?.lane.id !== mine.lane.id;
}

/**
 * Hand a lane's lead over to a successor through the existing lead-handoff flow (server/lead-handoff.mjs): spawns the successor,
 * re-parents open workers, relabels the old lead former-lead. A Buddy may do it for its OWN lane's live lead (trigger "buddy"),
 * a lead only for itself (trigger "self"); the Squad's hub lead (Overlord) for any lane of its own Squad (trigger "overlord", optional steer);
 * nobody else. Idempotent: a second call returns the existing successor.
 */
async function handoffLead(ctx, args = {}) {
  if (verifiedReadOnlySpawnCaller(await verifyCaller(ctx))) throw forbidden(READ_ONLY_SPAWN_ERROR);
  const callerRole = clean(ctx.identity.role).toLowerCase();
  const callerId = clean(ctx.identity.agentId);
  const askedId = clean(pick(args, "id", "agentId"));
  const askedLane = clean(pick(args, "lane", "laneId"));
  const action = clean(args.action).toLowerCase();
  if (action && action !== "handoff" && action !== "retire") {
    throw new Error('handoff_lead action must be "handoff" or "retire"');
  }
  // idea-359: optional successor profile (a role=lead profile); validated by the shared lead-handoff path. Default: inherit.
  if (args.profile !== undefined && args.profile !== null && typeof args.profile !== "string") throw new Error("handoff_lead profile must be a string");
  if (args.reason !== undefined && args.reason !== null && typeof args.reason !== "string") throw new Error("handoff_lead reason must be a string");
  const profile = clean(args.profile).slice(0, 120);
  const reason = clean(args.reason).slice(0, 200);
  if (profile && action === "retire") throw new Error("handoff_lead profile applies to a handoff, not a retire (spawn the new lead with that profile instead)");
  const force = args.force === true;
  // A fresh successor already carrying the requested profile is the same request again; another profile is a real new handoff.
  const sameProfile = (t) => !profile || clean(t?.labels?.profile).toLowerCase() === profile.toLowerCase();
  // Targets may be missing (null); the caller's own lookup never swallows an error (X1b).
  const fetchAgent = async (id) => agentOf(await ctx.withBackend({ id }, (b) => b.fetchAgent(id)).catch(() => null));
  const fetchCaller = (id) => fetchCallerRecord(ctx, id);
  if (action === "retire") {
    const teams = ctx.teams ?? loadTeamsRegistry();
    let target;
    if (callerId) {
      const caller = await fetchCaller(callerId);
      const role = caller ? effectiveAgentRole(caller) : "";
      if (!caller || (role !== LEAD_ROLE && role !== "brainstorm") || isRetiredAgent(caller) || caller.archivedAt) {
        throw new Error(`cannot retire stale leads: caller role is "${callerRole || "none"}", only the owner, a brainstorm (Buddy) or a lead may`);
      }
      const callerLost = Boolean(caller.lost) || ["closed", "lost"].includes(clean(caller.status).toLowerCase());
      if (callerLost) {
        throw new Error(`cannot retire stale leads: ${callerId} is lost/closed, not the active live ${role === LEAD_ROLE ? "lead" : "Buddy"}`);
      }
      const callerTeam = findTeamInRegistry(clean(caller.labels?.team), teams);
      const callerLane = findLaneInRegistry(clean(caller.labels?.lane || caller.labels?.lead), teams, callerTeam?.id);
      if (!callerLane || !callerTeam || callerLane.team.id !== callerTeam.id) {
        throw new Error(`cannot retire stale leads: caller record team "${caller.labels?.team ?? ""}" / lane "${caller.labels?.lane ?? ""}" is not in the team registry`);
      }
      target = askedLane ? findLaneInRegistry(askedLane, teams, callerTeam.id) : callerLane;
      if (!target || target.team.id !== callerTeam.id) {
        throw new Error(`cannot retire stale leads: target lane "${askedLane}" is not in the caller's Squad "${callerTeam.id}"`);
      }
      // idea-360: --force retires a live lead: the Squad's Overlord only, and never in its own lane (the server re-checks).
      if (force && !(role === LEAD_ROLE && isHubLane(callerTeam, callerLane.lane))) {
        throw new Error("cannot force-retire a live lead: only the Squad's Overlord (hub lead) or the owner may");
      }
      if (force && target.lane.id === callerLane.lane.id) {
        throw new Error("cannot force-retire a live lead: the Overlord may not force-retire its own lane's lead (use `vs lead handoff`)");
      }
      if (target.lane.id !== callerLane.lane.id) {
        if (!(role === LEAD_ROLE && isHubLane(callerTeam, callerLane.lane))) {
          throw new Error("cannot retire stale leads: only the Squad's hub lead (Overlord) or the owner may retire stale leads in another lane");
        }
        const hubLeads = await ctx.findLiveLeads({ team: callerTeam.id, lane: callerLane.lane.id });
        const hubRes = resolveLeadWinner(hubLeads);
        if (hubRes.conflict || !hubRes.winner || hubRes.winner.id !== callerId) {
          throw new Error(`cannot retire stale leads: ${callerId} is not the active hub lead (Overlord) of Squad "${callerTeam.id}" (${hubRes.winner?.id || "conflict"})`);
        }
      }
    } else {
      if (!(await hasOwnerProof(ctx))) {
        throw new Error("cannot retire stale leads: no owner proof (only the owner, a brainstorm (Buddy) or a lead may)");
      }
      const teamHint = clean(args.team || args.teamId || ctx.identity.team);
      const laneHint = askedLane || clean(ctx.identity.lane) || teamHint || "vibesquad";
      target = findLaneInRegistry(laneHint, teams, teamHint);
      if (!target) throw new Error(`cannot retire stale leads: lane "${laneHint}" is not in the team registry`);
    }
    const body = { action: "retire", teamId: target.team.id, laneId: target.lane.id, ...(callerId ? { callerId } : {}), ...(force ? { force: true } : {}) };
    let res;
    let via = "server";
    if (ctx.performHandoff) {
      res = await ctx.performHandoff(body);
      via = "injected";
    } else {
      try {
        res = await postLeadHandoffToServer(body, ctx);
      } catch (e) {
        if (!e?.unreachable) throw e;
        via = "in-process (VS server unreachable)";
        const { baseHome, readCompactOutcome, agentsForTest, ...inProcBody } = ctx.inProcessDeps ?? {};
        res = await (await import("../lead-handoff.mjs")).performLeadHandoffHttp(
          { ...body, ...inProcBody },
          ctx.rootDir,
          { baseHome: baseHome ?? ctx.baseHome, readCompactOutcome, agentsForTest },
        );
      }
    }
    if (res?.ok === false || res?.error) throw new Error(`lead retire failed: ${res.error ?? "unknown"}`);
    const retired = Array.isArray(res?.retired) ? res.retired : [];
    return {
      id: res?.winnerId ?? null,
      title: res?.title ?? "",
      lane: res?.laneId ?? target.lane.id,
      team: res?.teamId ?? target.team.id,
      retired,
      retiredIds: retired.map((x) => x.id),
      ...(res?.forced ? { forced: true } : {}),
      via,
    };
  }
  let target;
  let trigger;
  let selfVerdict = null;
  if (callerRole === "brainstorm") {
    const { team, lane } = ctx.identity;
    if (!team || !lane) throw new Error("cannot hand off a lead: caller has no team and lane");
    if (!callerId) throw new Error("cannot hand off a lead: caller has no agent id");
    const caller = await fetchCaller(callerId);
    if (!caller || effectiveAgentRole(caller) !== "brainstorm" || isRetiredAgent(caller)) {
      throw new Error(`cannot hand off a lead: ${callerId} is not a live Buddy`);
    }
    const teams = ctx.teams ?? loadTeamsRegistry();
    const callerLane = findLaneInRegistry(lane, teams);
    const callerTeam = findTeamInRegistry(team, teams);
    if (!callerLane || !callerTeam || callerLane.team.id !== callerTeam.id) throw new Error(`cannot hand off a lead: caller team "${team}" / lane "${lane}" is not in the team registry`);
    if (askedLane && findLaneInRegistry(askedLane, teams)?.lane.id !== callerLane.lane.id) throw new Error(`cannot hand off a lead: target lane "${askedLane}" is not the caller's lane "${callerLane.lane.id}"`);
    const live = await ctx.findLiveLeads({ team: callerTeam.id, lane: callerLane.lane.id });
    if (!live.length) throw new Error(`cannot hand off a lead: lane "${callerLane.lane.id}" has no live lead`);
    target = resolveLeadWinner(live).winner;
    if (askedId && askedId !== target.id) throw new Error(`cannot hand off a lead: ${askedId} is not the live lead of lane "${callerLane.lane.id}" (${target.id})`);
    trigger = "buddy";
    // The live lead is already a fresh handoff successor: a repeated call (no explicit target id) returns it instead of
    // handing off again. An explicit id means "hand off that agent", so it never takes this short-circuit.
    const age = Date.now() - Date.parse(target.createdAt ?? "");
    if (!askedId && sameProfile(target) && target.labels?.["vs.handoff-from"] && age >= 0 && age < HANDOFF_DEDUPE_MS) {
      return handoffView({ successorId: target.id, title: target.title, oldLeadId: target.labels["vs.handoff-from"], deduped: true }, { trigger });
    }
  } else if (callerRole === LEAD_ROLE && (await isCrossLaneRequest(ctx, askedId, askedLane, callerId))) {
    // (c) The Squad's hub lead (Overlord) hands off any lane's live lead in its own Squad. Identity is the runner record's, never args.
    if (!callerId) throw new Error("cannot hand off a lead: caller has no agent id");
    const caller = await fetchCaller(callerId);
    if (!caller || effectiveAgentRole(caller) !== LEAD_ROLE || isRetiredAgent(caller) || caller.archivedAt || (caller.status === "closed" && caller.resumable !== true)) {
      throw new Error(`cannot hand off a lead: ${callerId} is not a live lead`);
    }
    // Lane and Squad come from the caller's own record, never from env (VS_LANE/VS_TEAM are spoofable).
    const teams = ctx.teams ?? loadTeamsRegistry();
    const callerLane = findLaneInRegistry(clean(caller.labels?.lane || caller.labels?.lead), teams);
    const callerTeam = findTeamInRegistry(clean(caller.labels?.team), teams);
    if (!callerLane || !callerTeam || callerLane.team.id !== callerTeam.id) throw new Error(`cannot hand off a lead: caller record team "${caller.labels?.team ?? ""}" / lane "${caller.labels?.lane ?? ""}" is not in the team registry`);
    if (!isHubLane(callerTeam, callerLane.lane)) throw new Error("cannot hand off a lead: a lead may only hand off itself unless it is the Squad's hub lead (Overlord)");
    if (!askedLane) throw new Error("cannot hand off a lead: the Overlord must name the target lane");
    const targetLane = findLaneInRegistry(askedLane, teams);
    if (!targetLane || targetLane.team.id !== callerTeam.id) throw new Error(`cannot hand off a lead: target lane "${askedLane}" is not in the caller's Squad "${callerTeam.id}"`);
    const live = await ctx.findLiveLeads({ team: callerTeam.id, lane: targetLane.lane.id });
    if (!live.length) throw new Error(`cannot hand off a lead: lane "${targetLane.lane.id}" has no live lead (spawn one instead)`);
    target = resolveLeadWinner(live).winner;
    if (askedId && askedId !== target.id) throw new Error(`cannot hand off a lead: ${askedId} is not the live lead of lane "${targetLane.lane.id}" (${target.id})`);
    if (target.id === callerId || targetLane.lane.id === callerLane.lane.id) throw new Error("cannot hand off a lead: the Overlord hands off other lanes' leads; use a plain handoff_lead for itself");
    trigger = "overlord";
    const age = Date.now() - Date.parse(target.createdAt ?? "");
    if (!askedId && sameProfile(target) && target.labels?.["vs.handoff-from"] && age >= 0 && age < HANDOFF_DEDUPE_MS) {
      return handoffView({ successorId: target.id, title: target.title, oldLeadId: target.labels["vs.handoff-from"], deduped: true }, { trigger });
    }
    // O6 floor (mirrored by the server re-check): a healthy lead under 100k is steered first; --force needs a steer.
    // The lane listing omits lastPromptAt/lastProgressAt, so read the lead itself before judging "wedged".
    const floor = (await import("../lead-handoff.mjs")).overlordFloorVerdict((await fetchAgent(target.id)) ?? target, { force: args.force === true, steer: clean(args.steer) });
    if (floor.refuse) throw new Error(`cannot hand off a lead: ${floor.message}`);
  } else if (callerRole === LEAD_ROLE) {
    if (!callerId) throw new Error("cannot hand off a lead: caller has no agent id");
    // The lane is canonicalised through the registry like the Buddy branch; an empty or unknown lane is refused.
    const rawLane = clean(ctx.identity.lane);
    if (!rawLane) throw new Error("cannot hand off a lead: caller has no lane");
    const callerLane = findLaneInRegistry(rawLane, ctx.teams ?? loadTeamsRegistry());
    if (!callerLane) throw new Error(`cannot hand off a lead: caller lane "${rawLane}" is not in the team registry`);
    if ((askedId && askedId !== callerId) || (askedLane && findLaneInRegistry(askedLane, ctx.teams ?? loadTeamsRegistry())?.lane.id !== callerLane.lane.id)) {
      throw new Error("cannot hand off a lead: a lead may only hand off itself");
    }
    target = await fetchCaller(callerId);
    const known = Boolean(target);
    if (!target) target = { id: callerId };
    trigger = "self";
    const successor = clean(target.labels?.["handoff-successor"]);
    if (successor) {
      const s = await fetchAgent(successor);
      return handoffView({ successorId: successor, title: s?.title ?? "", oldLeadId: callerId, deduped: true }, { trigger });
    }
    if (target.archivedAt || (target.status === "closed" && target.resumable !== true) || (known && (effectiveAgentRole(target) !== "lead" || isRetiredAgent(target)))) {
      throw new Error(`cannot hand off a lead: ${callerId} is not a live lead`);
    }
    const { checkLeadSelfHandoff, selfHandoffVerdict } = await import("../lead-handoff.mjs");
    if (!known) {
      selfVerdict = selfHandoffVerdict(target, { reason, force, stateUnreadable: true });
      console.warn(`[vibesquad] handoff_lead ${callerId}: caller state unreadable; allowing handoff`);
    } else {
      selfVerdict = checkLeadSelfHandoff(target, { reason, force, rootDir: ctx.rootDir, baseHome: ctx.baseHome });
    }
    if (selfVerdict.refuse) throw new Error(`cannot hand off a lead: ${selfVerdict.message}`);
  } else {
    throw new Error(`cannot hand off a lead: caller role is "${callerRole || "none"}", only a brainstorm (Buddy) or a lead may`);
  }
  const steer = clean(args.steer).slice(0, 2000);
  const forwardReason = trigger === "self" ? (reason || (selfVerdict?.allowReason === "state-unreadable" ? selfVerdict.logReason : "")) : "";
  const body = {
    trigger,
    agentId: target.id,
    callerId,
    retireImmediately: true,
    httpWaitMs: 180_000,
    ...(profile ? { profile } : {}),
    ...(trigger === "overlord" && steer ? { steer } : {}),
    ...((trigger === "overlord" || trigger === "self") && force ? { force: true } : {}),
    ...(forwardReason ? { reason: forwardReason } : {}),
  };
  let res;
  let via = "server";
  if (ctx.performHandoff) {
    res = await ctx.performHandoff(body);
    via = "injected";
  } else {
    // One process owns the dedupe slots: route through the VS server, in-process only when it is unreachable.
    try {
      res = await postLeadHandoffToServer(body, ctx);
    } catch (e) {
      if (!e?.unreachable) throw e;
      via = "in-process (VS server unreachable)";
      try {
        const { baseHome, readCompactOutcome, agentsForTest, ...inProcBody } = ctx.inProcessDeps ?? {};
        res = await (await import("../lead-handoff.mjs")).performLeadHandoffHttp(
          { ...body, ...inProcBody },
          ctx.rootDir,
          { baseHome: baseHome ?? ctx.baseHome, readCompactOutcome, agentsForTest },
        );
      } catch (inProcErr) {
        const safeInProc = redactHostPaths({ error: redactErrorSecrets(inProcErr?.message ?? inProcErr) }).error;
        throw new Error(`handoff failed: ${safeInProc}`);
      }
    }
  }
  if (res?.ok === false || res?.error) {
    const safeErr = redactHostPaths({ error: redactErrorSecrets(res.error ?? "unknown") }).error;
    throw new Error(`handoff failed: ${safeErr}`);
  }
  // A pre-H1 server doesn't know the route/shape and answers without a successor id: nothing was spawned.
  if (!clean(res?.successorId ?? res?.id)) throw new Error("handoff failed: the VS server returned no successor agent id (server too old for lead handoff, or no agent was created)");
  return handoffView(res, { trigger, via });
}

/**
 * POST the handoff to the running VS server's single /__vibesquad/lead-handoff endpoint as this caller (agent headers for an
 * agent, never the owner's local token; X1b). Connection failures carry `unreachable`; a refusal is returned as `{ error }`
 * (the caller reports it as a failed handoff), a 403 with its status in the text.
 */
async function postLeadHandoffToServer(body, ctx) {
  const r = await postAsCaller(ctx, "/__vibesquad/lead-handoff", JSON.stringify(body), 200_000);
  const json = await r.json().catch(() => ({}));
  return r.ok ? json : httpRefusal({ status: r.status, body: json });
}

/** A non-2xx answer as the `{ error }` the tools report: the server's own text, prefixed with the status only for a 403 (X1b). */
const httpRefusal = (e) => {
  const body = e.body && typeof e.body === "object" ? e.body : {};
  const text = String(body.error ?? `server answered ${e.status}`);
  return { ...body, error: e.status === 403 && !text.startsWith("403") ? `403: ${text}` : text };
};

/**
 * Restart a lane's Buddy through the existing /__vibesquad/brainstorm-restart path (archives the old Buddy, keeps its children, spawns a
 * fresh one from the brief). Allowed: the owner (a human `vs`, no agent id), that lane's live lead, and the Squad's hub lead (Overlord)
 * for any lane of its own Squad. The caller's role/lane/team are read from its runner record, never from env or args; the server
 * route re-checks callerId on its own (server/buddy-restart-auth.mjs). A lane with no Buddy yet (a new `vs pin new` lane) gets its
 * first one through the same start-brainstorm path the UI's first pin click uses (idea-95), with the same grants plus one more
 * (idea-1592): the Squad's live hub Buddy (RiffBot) may START the first Buddy of a Buddy-less lane in its own Squad, never restart one.
 */
async function restartBuddy(ctx, args = {}) {
  if (verifiedReadOnlySpawnCaller(await verifyCaller(ctx))) throw forbidden(READ_ONLY_SPAWN_ERROR);
  const callerId = clean(ctx.identity.agentId);
  const askedLane = clean(pick(args, "lane", "laneId"));
  const teams = ctx.teams ?? loadTeamsRegistry();
  const fetchAgent = async (id) => agentOf(await ctx.withBackend({ id }, (b) => b.fetchAgent(id)).catch(() => null));
  let teamId;
  let laneId;
  let caller = null;
  let callerIsHubBuddy = false;
  if (callerId) {
    caller = await fetchCallerRecord(ctx, callerId); // the caller's own lookup never swallows an error (X1b)
    const callerRole = caller ? effectiveAgentRole(caller) : "";
    const notAllowed = () => new Error(`cannot restart a Buddy: ${callerId} is not a live lead (only the owner, the lane's lead or the Squad's Overlord may; the Squad's hub Buddy may only start a lane's first Buddy)`);
    if (!caller || !isLiveAgent(caller) || (callerRole !== LEAD_ROLE && callerRole !== "brainstorm")) throw notAllowed();
    // Lane and Squad come from the caller's own record, never from env (VS_LANE/VS_TEAM are spoofable).
    const callerTeam = findTeamInRegistry(clean(caller.labels?.team), teams);
    const callerLane = findLaneInRegistry(clean(caller.labels?.lane || caller.labels?.lead), teams, callerTeam?.id);
    if (!callerLane || !callerTeam || callerLane.team.id !== callerTeam.id) throw new Error(`cannot restart a Buddy: caller record team "${caller.labels?.team ?? ""}" / lane "${caller.labels?.lane ?? ""}" is not in the team registry`);
    // idea-1592: a Buddy passes only as the Squad's hub Buddy (RiffBot), and only to start a Buddy-less lane's first Buddy (checked below).
    if (callerRole === "brainstorm" && !isHubLane(callerTeam, callerLane.lane)) throw notAllowed();
    callerIsHubBuddy = callerRole === "brainstorm";
    const target = askedLane ? findLaneInRegistry(askedLane, teams, callerTeam.id) : callerLane;
    if (!target) throw new Error(`cannot restart a Buddy: lane "${askedLane}" is not in the team registry`);
    if (target.team.id !== callerTeam.id) throw new Error(`cannot restart a Buddy: lane "${target.lane.id}" is in another Squad than the caller's "${callerTeam.id}"`);
    if (target.lane.id !== callerLane.lane.id && !isHubLane(callerTeam, callerLane.lane)) {
      throw new Error("cannot restart a Buddy: a lead may only restart its own lane's Buddy unless it is the Squad's hub lead (Overlord)");
    }
    teamId = callerTeam.id;
    laneId = target.lane.id;
  } else {
    if (!askedLane) throw new Error("cannot restart a Buddy: --lane is required");
    const target = findLaneInRegistry(askedLane, teams);
    if (!target) throw new Error(`cannot restart a Buddy: lane "${askedLane}" is not in the team registry`);
    teamId = target.team.id;
    laneId = target.lane.id;
  }
  const res = await ctx.withBackend({ lane: laneId, requireRunner: true }, (b) => (b.fetchAgents ?? b.listAgents).call(b, {}));
  const list = Array.isArray(res) ? res : Array.isArray(res?.entries) ? res.entries : Array.isArray(res?.agents) ? res.agents : null;
  if (!list) throw new Error("cannot restart a Buddy: agent list unreadable");
  const buddies = list.map((e) => e?.agent ?? e).filter((a) => a && whoCandidate(a, { teams, wantTeamId: teamId, wantLane: laneId })?.role === "brainstorm");
  // The lane's main Buddy (no topic label) restarts; a topic Buddy only when it is the sole one.
  const buddy = buddies.find((a) => !clean(a.labels?.topic)) ?? (buddies.length === 1 ? buddies[0] : null);
  if (!buddy && buddies.length) throw new Error(`cannot restart a Buddy: lane "${laneId}" has only topic Buddies`);
  // A hub Buddy never restarts (archives) an existing Buddy: that needs the owner, the lane's lead or the Squad's Overlord.
  if (buddy && callerIsHubBuddy) {
    throw Object.assign(new Error("cannot restart a Buddy: a hub Buddy may only start a lane's first Buddy; restarting an existing Buddy requires the owner, the lane's lead, or the Squad's Overlord"), { status: 403 });
  }
  const trigger = callerIsHubBuddy ? "hub-buddy" : callerId ? (caller && findLaneInRegistry(clean(caller.labels?.lane || caller.labels?.lead), teams)?.lane.id === laneId ? "lane-lead" : "overlord") : "owner";
  const send = async (body) => {
    const out = ctx.restartBuddyRequest ? await ctx.restartBuddyRequest(body) : await postBuddyRestartToServer(body, ctx);
    if (out?.ok === false || out?.error) throw new Error(`buddy restart failed: ${out.error ?? out.reason ?? "unknown"}`);
    return out;
  };
  const profileName = buddyProfileArg(args, { lane: laneId, profilesPath: ctx.profilesPath });
  const extra = { ...(callerId ? { callerId } : {}), ...(profileName ? { profileName } : {}) };
  if (!buddy) {
    // idea-95: no Buddy yet. The route's start path dedupes concurrent starts per lane and reuses (or reopens) any Buddy that appeared
    // meanwhile, so a race or a retry still leaves exactly one. The route re-checks the callerId grant for the target lane.
    const out = await send({ agentId: "start-brainstorm", reason: "start-brainstorm", laneId, teamId, ...extra });
    return { id: out.newAgentId ?? out.id ?? "", oldBuddyId: "", started: true, ...(out.reused ? { reused: true } : {}), lane: laneId, team: teamId, title: out.title ?? "", trigger };
  }
  if (callerId) assertBuddyRestartAllowed(caller, buddy, teams);
  // The route special-cases a few reason strings (start-brainstorm, auto*): the verb's free text is always prefixed.
  const why = clean(args.reason).slice(0, 200);
  const out = await send({ agentId: buddy.id, laneId, teamId, reason: why ? `buddy-restart-verb: ${why}` : "buddy-restart-verb", ...extra });
  return { id: out.newAgentId ?? out.id ?? "", oldBuddyId: buddy.id, lane: laneId, team: teamId, title: out.title ?? "", ...(out.skipped ? { skipped: true, reason: out.reason } : {}), trigger };
}

/** A named brainstorm profile takes precedence over a provider override. */
function buddyProfileArg(args, opts) {
  const profile = clean(args.profile).slice(0, 120);
  if (profile) return profile;
  const provider = clean(args.provider).toLowerCase();
  if (!provider) return "";
  const match = coordinatorProfileForProvider("brainstorm", provider, opts);
  if (match) return match.custom ? match.id : match.name;
  const ids = activeCoordinatorProviderIds(opts).join(", ") || "none";
  throw new Error(`cannot restart a Buddy: unavailable provider "${provider}" (active providers: ${ids})`);
}

/** The watch-set registry (server/watch-sets.mjs, W1). Injected via ctx.watchSets for tests; lazy-imported at runtime. */
async function getWatchSets(ctx) {
  if (ctx.watchSets) return ctx.watchSets;
  try {
    const load = ctx.loadWatchSets ?? (() => import("../watch-sets.mjs"));
    return await load();
  } catch {
    throw new Error("watch sets unavailable");
  }
}

/**
 * Register / list / cancel a watch set (W2). `vs watch add [agent...] [--suite [any]] [--restart] [--stall <min>]` lets a lead
 * register the agents + its suite run + a restart it is waiting on, then end its turn; a server-side watcher pings once when
 * the set completes or stalls. Auth mirrors handoff_lead / restart_buddy: the owner defaults to the resolved caller identity,
 * workers are refused, and only the same-Squad Overlord (role=lead on the hub lane) may name a different owner (and only an
 * agent of its own Squad). Identity is read from the runner record, never from env/args.
 */
async function watchTool(ctx, args = {}) {
  const action = clean(args.action);
  if (!["add", "list", "cancel"].includes(action)) throw new Error("watch action must be one of: add, list, cancel");
  const verified = await verifyCaller(ctx);
  const callerId = clean(ctx.identity.agentId);
  const callerRole = clean(ctx.identity.role).toLowerCase();
  const teams = ctx.teams ?? loadTeamsRegistry();
  // agentOf keeps a `{ agent: null }` wrapper when the backend has no record; normalize to null so a missing agent is detectable.
  const norm = (a) => (a && a.id ? a : null);
  const fetchAgent = async (id) => norm(agentOf(await ctx.withBackend({ id }, (b) => b.fetchAgent(id)).catch(() => null)));

  // Resolve the caller's identity from its runner record (never env/args), exactly like handoff_lead / restart_buddy.
  // The caller's own lookup never swallows an error (X1b).
  let caller = null;
  if (callerId) caller = await fetchCallerRecord(ctx, callerId);
  const recRole = caller ? effectiveAgentRole(caller) : "";
  // Workers and digest agents get no watch verb (a digest worker is not a lead/Buddy and must never register watches).
  if (recRole === "worker" || recRole === "digest" || (!caller && (!callerRole || callerRole === "worker"))) {
    throw new Error("workers may not use the watch verb");
  }
  // Only a live lead or Buddy may watch; retired/former-lead/closed/unknown callers are refused outright.
  if (!caller || !isLiveAgent(caller) || (recRole !== "lead" && recRole !== "brainstorm")) {
    throw new Error("only a live lead or Buddy may use the watch verb");
  }
  if (action === "add" && verifiedReadOnlySpawnCaller(verified)) throw forbidden(READ_ONLY_SPAWN_ERROR);
  // Lane and Squad come from the caller's own record, never from env (VS_LANE/VS_TEAM are spoofable).
  const callerTeam = findTeamInRegistry(clean(caller.labels?.team), teams);
  const callerLane = findLaneInRegistry(clean(caller.labels?.lane || caller.labels?.lead), teams, callerTeam?.id);
  if (!callerTeam || !callerLane || callerLane.team.id !== callerTeam.id) {
    throw new Error(`only a live lead or Buddy may use the watch verb: caller record team "${caller.labels?.team ?? ""}" / lane "${caller.labels?.lane ?? ""}" is not in the team registry`);
  }
  const team = callerTeam.id;
  let lane = callerLane.lane.id;
  const isOverlord = recRole === "lead" && isHubLane(callerTeam, callerLane.lane);

  // owner defaults to the caller; only the same-Squad Overlord may name a different one (and only a live lead/Buddy of its own Squad).
  let owner = callerId;
  const requestedOwner = clean(pick(args, "owner"));
  if (requestedOwner && requestedOwner !== callerId) {
    if (!isOverlord) throw new Error("only the same-Squad Overlord may set a different owner");
    const ownerRec = await fetchAgent(requestedOwner);
    if (!ownerRec) throw new Error(`cannot watch for an unknown agent "${requestedOwner}"`);
    if (!isLiveAgent(ownerRec) || !["lead", "brainstorm"].includes(effectiveAgentRole(ownerRec))) {
      throw new Error(`cannot watch for a retired, closed, worker or digest agent "${requestedOwner}"`);
    }
    const ownerTeam = findTeamInRegistry(clean(ownerRec.labels?.team), teams);
    if (!ownerTeam || ownerTeam.id !== team) throw new Error("only the same-Squad Overlord may set a different owner in its own Squad");
    owner = requestedOwner;
    const ownerLane = findLaneInRegistry(clean(ownerRec.labels?.lane || ownerRec.labels?.lead), teams, ownerTeam.id);
    if (ownerLane) lane = ownerLane.lane.id;
  }

  const ws = await getWatchSets(ctx);

  if (action === "cancel") {
    const id = clean(pick(args, "id"));
    if (!id) throw new Error("id is required to cancel a watch");
    // X1 F6: same rule as `add`'s owner: only the set's owner, or the same-Squad Overlord for a set of its own Squad, may
    // cancel. Ids are listable (`watch list` with any owner), so the id alone must never be the capability.
    const allow = (set) => set.owner === callerId || (isOverlord && String(set.team ?? "") === team);
    const out = await (ws.cancelWatchAsync ?? ws.cancelWatch)(id, callerId, { allow }); // async: never blocks the server loop on the lock (idea-227)
    if (out?.refused) throw new Error(out.error);
    return out;
  }
  if (action === "list") {
    const opts = {};
    if (owner) opts.owner = owner;
    if (team) opts.team = team;
    if (args.all) opts.all = true;
    return ws.listWatches(opts);
  }
  // add
  const items = [];
  const seen = new Set();
  const rawAgents = Array.isArray(args.agents) ? args.agents : args.agents !== undefined ? [args.agents] : [];
  for (const a of rawAgents) {
    const ref = clean(a);
    if (!ref) continue;
    if (!isRunnerId(ref)) throw new Error(`watch agents must be runner ids (rn-...), got "${ref}"`);
    if (seen.has(ref)) continue;
    seen.add(ref);
    // idea-742: an unknown id (a literal rn-PLACEHOLDER, a typo) would arm a watch that can only stall as "no-events" 15 min later.
    // A definite not-found rejects; a runner outage/timeout fails open (the watch engine's own poll tolerates hiccups).
    let rec = true;
    try {
      rec = norm(agentOf(await ctx.withBackend({ id: ref }, (b) => b.fetchAgent(ref))));
    } catch (e) {
      if (e?.status === 404 || /not[ _-]?found|no such agent|unknown agent|\b404\b/i.test(String(e?.message ?? e))) rec = null;
    }
    if (!rec) throw new Error(`cannot watch unknown agent "${ref}" (no runner record; check the id with \`vs list\`)`);
    // @Dra M3b fix5 H1: a mock seat's transcript is owner-only; a watch would carry its final text in the completion ping.
    // (A fail-open watch armed during a runner outage still only ever reads the stub: RunnerBackend.fetchAgentTimeline.)
    if (rec !== true && isSeatTranscript(rec)) throw new Error(`cannot watch "${ref}": it is a mock seat (owner-only transcript)`);
    items.push({ kind: "agent", ref });
  }
  // Bind to the verified caller even when a hub lead names a different notification owner.
  if (args.suite) items.push({ kind: "suite", ref: args.suiteAny === true ? "" : callerId });
  if (args.restart) items.push({ kind: "restart", ref: "" });
  if (!items.length) throw new Error("a watch set needs at least one item (agents, --suite or --restart)");
  const stallMin = args.stallMin === undefined ? 15 : Number(args.stallMin);
  if (!Number.isFinite(stallMin) || stallMin <= 0) throw new Error("stallMin must be a positive number of minutes");
  return (ws.addWatchAsync ?? ws.addWatch)({ owner, team, lane, items, stallMin });
}

/** POST /__vibesquad/brainstorm-restart as this caller (agent headers for an agent, never the owner's local token; X1b). */
async function postBuddyRestartToServer(body, ctx) {
  let r;
  try {
    r = await postAsCaller(ctx, "/__vibesquad/brainstorm-restart", JSON.stringify(body), 200_000);
  } catch (e) {
    if (!e?.unreachable) throw e;
    throw new Error(`${e.message} (a Buddy restart runs through the server so its archive/spawn budgets apply)`);
  }
  const json = await r.json().catch(() => ({}));
  return r.ok ? json : httpRefusal({ status: r.status, body: json });
}

const obj = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: true });
const S = { type: "string" };
const PROMISE_REF_RE = /^proposal:[\w.-]+$/;
// Mirrors studio-allocator.mjs (kept local: spawn-route/studio-allocator load lazily here). idea-3135 r2 M1.
const WORK_ID_INFERRED_LABEL = "vs.work-id-inferred";
const WORK_ID_INFERRED_ENV = "VS_WORK_ID_INFERRED";
// idea-3135 r2 M3: null is accepted as omitted by both handlers, so the schema says so too (pattern applies to strings only).
const PROMISE_REF_PARAM = { type: ["string", "null"], pattern: `^(?:${PROMISE_REF_RE.source.slice(1, -1)})?$`, description: "Authorized proposal reference (proposal:<id>); empty or omitted means a plain dispatch. An explicit vs.promise-ref label wins." };
const DOING_MAX_CHARS = 240;
function normalizeDoingLabel(raw) {
  if (typeof raw !== "string") return "";
  const flat = raw.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  if (flat.length <= DOING_MAX_CHARS) return flat;
  const head = flat.slice(0, DOING_MAX_CHARS);
  if (/\s/.test(flat[DOING_MAX_CHARS])) return head.trimEnd();
  const cut = head.lastIndexOf(" ");
  return (cut > 0 ? head.slice(0, cut) : head).trimEnd();
}

const SPAWN_LABELS = obj({
  [ALLOW_MAIN_CHECKOUT_LABEL]: {
    ...S,
    description: 'Set to "1" to permit a writer spawn in the shared main checkout for work that requires no git writes.',
  },
  part: {
    ...S,
    description: 'Optional Timeline promise part link ("<promiseId>/<partId>"). Unknown ids still spawn and return a warning.',
  },
  feature: {
    ...S,
    description: 'Plain feature title for Timeline grouping (lead worker spawns warn, never refuse, when omitted).',
  },
  doing: {
    ...S,
    description: 'One or two plain sentences for the owner describing what this worker is doing (trimmed, whitespace collapsed, cut at 240 chars on a word; lead worker spawns warn, never refuse, when omitted). Example: "Fixing the Floor lists so every card can be reached by scrolling. Next it takes before and after screenshots."',
  },
});
const KIND_PARAM = { type: "string", description: "Work kind; sets labels.kind (an explicit labels.kind wins). docs | audit | spike | pre-check are interruptible: they may still run on a pool past its soft quota line." };
const STAKES_PARAM = { type: "string", enum: STAKES_VALUES, description: "Routes the spawn's model + effort by stakes; sets labels.stakes (an explicit labels.stakes wins)." };
const SPRITE_PATHS = { type: "array", items: { type: "string" } };
const PAINTER_SPRITES = { ...SPRITE_PATHS, description: "Art Painter batch targets (at most 3). Include this list when the brief names other PNGs as references." };
const STAKES_REASON_PARAM = { type: "string", description: "Required when stakes is tierA-security or tierA-invariant: short reason naming the auth/crypto/relay/remote-proxy or state-machine/lock/migration invariant; sets labels.stakesReason." };
const REWORK_PARAM = { type: "boolean", description: "True for fixer/rework respawns; defaults stakes to normal unless an explicit tierA stakesReason is supplied." };

/** Shared by the CLI and MCP. Ad hoc calls without a lane keep the renderer's local default. */
export async function renderUnitArtGallery({ lane, env = process.env, cwd = process.cwd(), unit, sprites, out, outDir }) {
  const segment = /^[a-z0-9][a-z0-9._-]*$/i;
  let createOutputDir = false;
  if (out === undefined && outDir === undefined &&
      lane && lane !== "unassigned" && segment.test(lane) && unit && segment.test(unit)) {
    const { repoRoot } = await gitCheckoutKind(cwd);
    const project = path.basename(repoRoot ?? path.resolve(cwd));
    if (project && !project.startsWith(".") && !project.includes("..") &&
        !/[/\\:\p{Cc}]/u.test(project) && !/[. ]$/.test(project) && project === project.trim()) {
      const home = path.resolve(env.VIBESQUAD_HOME || vibesquadHome());
      out = path.join(home, "generated", project, lane, unit, "gallery.png");
      createOutputDir = true;
    }
  }
  return renderArtGallery({ unit, sprites, out, outDir, cwd, createOutputDir });
}

/** Canonical VS tools. */
export const VS_TOOLS = {
  spawn_worker: {
    description: "Start a worker agent in your lane. profile = a role name (Implement, Review, UX Review, Planner, Pre-check, Art Director, Art Painter; see `vs profiles`). stakes picks the model + effort from the role's tier ladder (tierA-security | tierA-invariant | normal | mechanical; same as labels.stakes, labels.stakes wins if both; tierA-* requires stakesReason naming the auth/crypto/relay/remote-proxy or state-machine/lock/migration invariant, and rework/fixer respawns default stakes to normal); pass provider/model only to override. Review pins require overrideReason plus either owner/Overlord authority or overrideAuthRef (authorizes a provider/model pin only, never waives writer-family or Tier A checks; ISO timestamp of a Squad owner/Overlord decision: either a 15-min caller-bound `review-override-auth caller=<agent-id> lane=<lane-id>` issued with `vs log decision --override-caller <id> --override-lane <lane>`, or a standing lane-scoped window `review-override-auth lanes=<prefix*> until=<ISO UTC> [model=<id>]` up to 12h issued with `vs log decision --override-lanes '<prefix*>' --override-until <ISO|+Nh> [--override-model <id>]`; optional `; <note>`). " +
      PARALLEL_DISPATCH_GUIDANCE + " " + REVIEW_REPAIR_GUIDANCE + " Returns {id, title}.",
    inputSchema: obj({ title: S, profile: S, prompt: S, cwd: S, provider: S, model: S, overrideReason: S, overrideAuthRef: S, thinkingOptionId: S, thinking: S, partnerId: S, sprites: PAINTER_SPRITES, labels: SPAWN_LABELS, stakes: STAKES_PARAM, stakesReason: STAKES_REASON_PARAM, rework: REWORK_PARAM, kind: KIND_PARAM, promiseRef: PROMISE_REF_PARAM }, ["title", "profile", "prompt"]),
    run: spawnWorker,
  },
  art_gallery: {
    description: "Render 1–3 sprite PNGs into one crisp 2x gallery (max 1024px wide). Defaults to generated/<project>/<lane>/<unit>/gallery.png under VibeSquad home when a lane is known. Relative paths resolve from the MCP working directory.",
    inputSchema: obj({ unit: S, sprites: SPRITE_PATHS, out: S, outDir: S }, ["unit", "sprites"]),
    run: async (ctx, args) => {
      const caller = await verifyCaller(ctx);
      return renderUnitArtGallery({
        lane: caller ? ctx.identity.lane : ctx.env.VS_LANE,
        env: ctx.env, cwd: ctx.cwd, unit: args.unit, sprites: args.sprites, out: args.out, outDir: args.outDir,
      });
    },
  },
  send: { description: "Send a follow-up message to an agent.", inputSchema: obj({ id: S, text: S }, ["id", "text"]), run: sendTool },
  wait: {
    description: "Block until an agent is idle, errored or the timeout hits. Returns {status, lastMessage} (lastMessage ~600 chars; full:true up to 64KB).",
    inputSchema: obj({ id: S, timeoutSec: { type: "number" }, full: { type: "boolean" } }, ["id"]),
    run: waitTool,
  },
  status: { description: "Agent status, title and its last assistant message (compact ~600 chars by default; full:true up to 64KB). To wait on many agents use watch, not repeated status.", inputSchema: obj({ id: S, full: { type: "boolean" } }, ["id"]), run: statusTool },
  report: {
    description: "Write a done/decision/blocker/needs-you entry to your team log as yourself. needs-you (lead/Buddy only) takes optional structured fields: gate (secrets|delete|money|tierA-security|irreversible|public-outward|none; explicit gate=none on an ordinary ask routes to a team-log FYI decision with chatFyi=true and no card; omitted, invalid, or legacy gates or protected topics fail safe to a card and warn), decides (what the answer changes), do (your lean), alt (other options, array), kind (yesno|answer|offscreen). Reviews never need the owner; do not log needs-you to repeat or approve a review. The VS server attributes it from your verified token (X1): a worker may only log done/blocker (refs forced to itself), a digest worker done (refs forced to the worker it digests), a lead/Buddy any type; decision from a worker is a 403. closes (type decision only): a Decision Desk id (ny-…/nl-…) or \"last\" (your own newest open needs-you) to withdraw/close that card because it is duplicate or obsolete (never counts as an owner answer/approval); optional duplicateOf names the card it duplicates; the server honours it only from the card's asker, its lane's live lead or Buddy, the Squad's Overlord, or the owner, else logs the decision and returns close.closed=false. Returns {logged, type, agent, refs} as recorded, plus decisionId on a needs-you, chatFyi/note when routed to FYI, and close on a close.",
    inputSchema: obj({
      type: { type: "string", enum: REPORT_TYPES }, text: S, decides: S, do: S,
      alt: { type: "array", items: S }, kind: { type: "string", enum: NEEDS_YOU_KINDS }, gate: S,
      closes: S, duplicateOf: S,
      slot: { ...S, description: "For needs-you, supersede open cards with this slot in the Squad when authorized." },
      replaces: { ...S, description: "For needs-you, supersede this open Decision Desk card when authorized." },
    }, ["type", "text"]),
    run: reportTool,
  },
  handoff_lead: {
    description: "Hand the lane's lead over to a successor (the lead-handoff flow: spawns it, re-parents workers, marks the old lead former-lead), or retire stale predecessor leads in the lane (action=\"retire\"). A Buddy hands off its own lane's live lead; a lead hands off itself only when compaction failed/stayed over, VS asked, or wedged with a non-empty reason (healthy leads compact in place; run `vs handoff --judgment-file <file>` first); the Squad's Overlord (hub lead) may hand off any lane's lead in its Squad with an optional steer note. Optional profile: the role name \"lead\" (the tier ladder picks the model, skipping capped providers) instead of inheriting the old lead's profile; an old lead alias from `vs profiles --role lead` pins its provider/model. Unknown or non-lead profiles are refused. action=\"retire\" with force=true retires a LIVE lead too (the Squad's Overlord on another lane, or the owner; logged as a decision). Returns {id, title, oldLeadId}.",
    inputSchema: obj({ action: { type: "string", enum: ["handoff", "retire"] }, lane: S, steer: S, reason: S, force: { type: "boolean" }, profile: S }),
    run: handoffLead,
  },
  restart_buddy: {
    description: "Restart a lane's Buddy (archives the old Buddy, keeps its children, spawns a fresh one from the brief), or start the lane's first Buddy when it has none (a new pinned lane). A lead restarts its own lane's Buddy; the Squad's Overlord (hub lead) any lane in its Squad; the Squad's hub Buddy (RiffBot) may only start the first Buddy of a lane in its Squad that has none (never restart one). Optional reason; optional profile (the role name \"brainstorm\"; the tier ladder picks the model) or an active registry provider id to override. Returns {id, oldBuddyId, lane, team, title, started?}.",
    inputSchema: obj({ lane: S, reason: S, profile: S, provider: S }),
    run: restartBuddy,
  },
  watch: {
    description: "Register, list or cancel a watch set: a lead registers the agents + its suite run + a restart it is waiting on and ends its turn; a server-side watcher pings once when the whole set completes or stalls (stallMin, default 15). Default owner is the caller; workers are refused; only the same-Squad Overlord may set a different owner (within its own Squad). Returns {id} for add, the watch list for list, and a cancel confirmation for cancel.",
    inputSchema: obj({ action: { type: "string", enum: ["add", "list", "cancel"] }, agents: { type: "array", items: S }, suite: { type: "boolean" }, suiteAny: { type: "boolean", description: "With suite enabled, accept a full run from any caller. Otherwise only the caller’s own run counts." }, restart: { type: "boolean" }, stallMin: { type: "number" }, id: S, owner: S, all: { type: "boolean" } }, ["action"]),
    run: watchTool,
  },
  list: { description: "Agents in your lane.", inputSchema: obj({}), run: listTool },
  cancel: { description: "Interrupt an agent's current turn; background:true instead stops an idle agent's held background shells (process trees).", inputSchema: obj({ id: S, background: { type: "boolean" } }, ["id"]), run: cancelTool },
};

/** Paseo-name aliases for prompts written against the Paseo MCP. Unchanged status polls skip the alias metric. */
export const ALIASES = {
  create_agent: "spawn_worker",
  send_agent_prompt: "send",
  get_agent_status: "status",
  list_agents: "list",
  cancel_agent: "cancel",
  wait_for_agent: "wait",
};

// Every alias result carries agentId next to id, so prompts written against Paseo's result shape keep working.
const aliasResult = (name, r) => {
  if (name === "list_agents") return { agents: r.map((a) => ({ ...a, agentId: a.id })) };
  return r?.id !== undefined ? { ...r, agentId: r.id } : r;
};

// Paseo-shaped inputs per alias (agentId, prompt/initialPrompt, mode/modeId); the canonical schemas stay VS-shaped.
const AGENT_ID = { agentId: S, id: S };
const ALIAS_SCHEMAS = {
  create_agent: obj({ title: S, provider: S, model: S, overrideReason: S, overrideAuthRef: S, modeId: S, mode: S, initialPrompt: S, prompt: S, cwd: S, labels: SPAWN_LABELS, profile: S, thinkingOptionId: S, thinking: S, sprites: PAINTER_SPRITES, stakes: STAKES_PARAM, stakesReason: STAKES_REASON_PARAM, rework: REWORK_PARAM, kind: KIND_PARAM, promiseRef: PROMISE_REF_PARAM }),
  send_agent_prompt: obj({ ...AGENT_ID, prompt: S, text: S }),
  get_agent_status: obj({ ...AGENT_ID, full: { type: "boolean" } }),
  list_agents: obj({}),
  cancel_agent: obj(AGENT_ID),
  wait_for_agent: obj({ ...AGENT_ID, timeout: { type: "number" }, timeoutSec: { type: "number" }, full: { type: "boolean" } }),
};

export const ALL_TOOLS = Object.fromEntries([
  ...Object.entries(VS_TOOLS),
  ...Object.entries(ALIASES).map(([alias, target]) => [alias, {
    ...VS_TOOLS[target],
    description: `Paseo-compatible alias of ${target}. ${VS_TOOLS[target].description}`,
    inputSchema: ALIAS_SCHEMAS[alias],
    alias: true,
  }]),
]);

/** Runs a tool by name (canonical or Paseo alias) and logs eligible alias hits. */
export async function callTool(ctx, name, args = {}) {
  const target = ALIASES[name] ?? name;
  const def = VS_TOOLS[target];
  if (!def) throw new Error(`unknown tool "${name}"`);
  const run = async () => {
    const fn = () => def.run(ctx, args ?? {});
    return agentCallerOf(ctx) ? await withWakeOrigins(agentWakeFields(await verifyCaller(ctx)), fn) : await fn();
  };
  if (!ALIASES[name]) return run();
  await verifyCaller(ctx); // R1 M2: the metric is logged as the verified caller (a bad token is a 403 before any log)
  const status = target === "status" ? await run() : null;
  if (!status?.hint) {
    const { agentId, lane } = ctx.identity;
    try {
      await ctx.writeLog({ type: "metric", text: `mcp-alias: tool=${name} caller=${agentId || "unknown"} lane=${lane || "unknown"}` });
    } catch { /* metrics are best effort */ }
  }
  return aliasResult(name, status ?? await run());
}
