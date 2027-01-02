import { mergeWakeFields, resolveFoldWake, stampWakeEvent, wakeRecord } from "./wake-record.mjs";
import { agentWakeFields, mayWake } from "../server/wake-origin.mjs";
import { painterDirectorKey, profileKey, restrictedSpawnMeta, verifiedReadOnlySpawnCaller, READ_ONLY_SPAWN_ERROR } from "../server/spawn-caller.mjs";
// Agent supervisor: one child and one JSONL log per agent.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, watch as fsWatch, writeFileSync } from 'node:fs';
import os from 'node:os';
import { stat as fspStat } from 'node:fs/promises';
import { createClaudeAdapter, CLAUDE_PERMISSION_MODES, CLAUDE_EFFORTS, canonicalClaudeEffort, isTextOnlyAgent, TEXT_ONLY_LABEL } from './adapters/claude.mjs';
import { SEAT_LABEL, isSeatTranscript, redactSeatEvent } from './seat-transcript.mjs';
import { createAcpAdapter, stripProviderEnv, acpProviderIds, PROVIDER_ALIASES, pickModel } from './adapters/acp.mjs';
import { providerLimitKind } from './provider-limit.mjs';
import { LogStore } from './log.mjs';
import { LimitStore, createAgyUsagePoller, agyPollConfigFromEnv, usageTableProviders, createCodexUsagePoller, CODEX_LIMITS_PROVIDER } from './limits.mjs';
import { createBackgroundProbe, shellCmdTail } from './background.mjs';
import { killPidTree } from './spawn.mjs';
import { sha256 } from './reap.mjs';
import { readDetachedLedger, writeDetachedLedger } from './detached.mjs';
import { acquireWorktreeRunLock, hasWorktreeTrash, pidAlive as defaultPidAlive, WORKTREE_CLEANUP_BUSY } from './lock.mjs';
import { MAX_OPEN_TOOLS, oldestOpenTool } from './open-tools.mjs';
import { maskCommandSecrets } from './mask-cmd.mjs';
export { maskCommandSecrets };
import { applyEnvRedactShim, applyGitShim, GIT_READ_ONLY_ENV, isReviewProfile, isWorkerAgent } from './git-guard.mjs';
import { applyBrowserShim, BROWSER_SHIM_DIR, workerBrowserEnv } from './browser-env.mjs';
import { applyShellGate } from './shell-gate.mjs';
import { buildCacheEnv } from '../server/build-caches.mjs';
import { isRetiredRole, loadTeamsRegistry, resolveLeadWinner } from '../server/identity.mjs';
import { isOwnerInputRow, OWNER_RESEND_CONFLICT } from '../server/input-provenance.mjs';
import { legacyProfileRole } from '../server/legacy-profile-roles.mjs';
import { LEAD_PIN_LABEL, isLeadHydrogen, leadLaunchGuard } from '../server/lead-model-guard.mjs';
import { LEAD_MODEL_PICK_LABEL } from '../server/coordinator-profiles.mjs';
import { RULES_HASH_LABEL } from '../server/rules-refresh.mjs';
import { NEEDS_YOU_LABEL_KEYS } from '../server/token-flag.mjs';
import { LEGACY_PROFILE_ALIASES } from '../server/profile-aliases.mjs';
import { budgetPool, checkPoolBudget } from '../server/provider-budget.mjs';
import { liveQuotaUsage } from '../server/limits-read.mjs';
import { normalizeProviderFamily, quotaWindowCaps } from '../server/provider-failover.mjs';
import { customProviders, poolOfKey, PROVIDERS, providerOfRouteName, providerUsesThinkingSuffixes, resolveUsageContextMax, splitThinkingSuffix } from '../server/provider-registry.mjs';
import '../server/provider-failover.mjs'; // installs the providers.custom reader customProviders() uses
import { foldEvent, newFold, probe, probeWith, racy, RACY_MS, readFoldIndexInfo, saveFold, seedFromEntry, serializeFoldIndex, writeFoldIndex } from './fold-index.mjs';
import { COLD_FOLD_MIN, coldFoldEntries, coldFoldWorkersFromEnv } from './fold-cold.mjs';
import path from 'node:path';

// squad/team/lane/role/ord/profile are plain meta fields, first-class on the agent record.
const META_FIELDS = ['squad', 'team', 'lane', 'role', 'ord', 'profile', 'title', 'permissionMode', 'acpMode', 'thinkingOptionId', 'featureValues', 'labels', 'model'];

// Retry receipts are scoped to this runner process and expire from the original send.
const INPUT_RECEIPT_TTL_MS = 10 * 60_000;
const MAX_INPUT_RECEIPTS = 4096;

const OWNER_COORDINATOR_ROLES = ['lead', 'overlord'];
const RETIRED_LEAD_ROLES = ['former-lead', 'old-lead', 'retired', 'old'];
const RETIRED_COORDINATOR_ROLES = [...RETIRED_LEAD_ROLES, 'former-overlord'];
const scopeKey = value => String(value ?? '').trim().toLowerCase();
function ownerLaneInTeam(team, lane, teams) {
  if (!team || !lane) return lane;
  const lanes = teams.find(row => scopeKey(row?.id) === team)?.lanes;
  if (!Array.isArray(lanes) || lanes.some(row => scopeKey(row?.id) === lane)) return lane;
  const matches = lanes.filter(row => Array.isArray(row?.aliases) && row.aliases.some(alias => scopeKey(alias) === lane));
  return matches.length === 1 ? scopeKey(matches[0].id) : lane;
}
const resendConflict = () => Object.assign(
  new Error('The message or current coordinator changed. Refresh One Chat and try again.'),
  { status: 409, code: OWNER_RESEND_CONFLICT },
);

export function isClientMsgId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && !/[^\w-]/.test(value);
}

const COMPACT_GUARD_KEYS = new Set([
  'requireIdle',
  'requireCompactSupported',
  'expectedSessionId',
  'expectedRole',
  'expectedTeam',
  'expectedLane',
  'expectedArchived',
]);
const COMPACT_OWNED_LABEL_KEYS = new Set([
  'vs.compacted-at',
  'vs.compact-attempt-id',
  'vs.compact-attempt-at',
  'vs.compact-count',
  'vs.compact-stage',
  'vs.compact-outcome',
]);

/**
 * M2: strictly validate an explicitly supplied compactGuard before dispatch.
 * Accepts string | null for expectedRole/expectedTeam/expectedLane (null or "" explicitly means expected absence).
 * When requireCompactSupported === true, requires non-empty expectedSessionId and explicit expectedRole/expectedTeam/expectedLane/expectedArchived.
 */
export function validateCompactGuard(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'compactGuard must be a plain object' };
  }
  const keys = Object.keys(raw);
  if (!keys.length) return { ok: false, error: 'compactGuard must not be empty' };
  for (const k of keys) {
    if (!COMPACT_GUARD_KEYS.has(k)) return { ok: false, error: `compactGuard has unknown field: ${k}` };
  }
  if (raw.requireIdle !== undefined && typeof raw.requireIdle !== 'boolean') {
    return { ok: false, error: 'compactGuard.requireIdle must be a boolean' };
  }
  if (raw.requireCompactSupported !== undefined && typeof raw.requireCompactSupported !== 'boolean') {
    return { ok: false, error: 'compactGuard.requireCompactSupported must be a boolean' };
  }
  if (raw.expectedSessionId !== undefined && (typeof raw.expectedSessionId !== 'string' || !raw.expectedSessionId.trim())) {
    return { ok: false, error: 'compactGuard.expectedSessionId must be a non-empty string' };
  }
  for (const k of ['expectedRole', 'expectedTeam', 'expectedLane']) {
    if (raw[k] !== undefined && raw[k] !== null && typeof raw[k] !== 'string') {
      return { ok: false, error: `compactGuard.${k} must be a string or null` };
    }
  }
  if (raw.expectedArchived !== undefined && typeof raw.expectedArchived !== 'boolean') {
    return { ok: false, error: 'compactGuard.expectedArchived must be a boolean' };
  }
  const managed = raw.requireCompactSupported === true;
  if (managed) {
    if (typeof raw.expectedSessionId !== 'string' || !raw.expectedSessionId.trim()) {
      return { ok: false, error: 'compactGuard requires non-empty expectedSessionId' };
    }
    if (!Object.hasOwn(raw, 'expectedRole') || raw.expectedRole === undefined) {
      return { ok: false, error: 'compactGuard requires explicit expectedRole (string or null)' };
    }
    if (!Object.hasOwn(raw, 'expectedTeam') || raw.expectedTeam === undefined) {
      return { ok: false, error: 'compactGuard requires explicit expectedTeam (string or null)' };
    }
    if (!Object.hasOwn(raw, 'expectedLane') || raw.expectedLane === undefined) {
      return { ok: false, error: 'compactGuard requires explicit expectedLane (string or null)' };
    }
    if (typeof raw.expectedArchived !== 'boolean') {
      return { ok: false, error: 'compactGuard requires boolean expectedArchived' };
    }
  }
  const guard = {
    ...(typeof raw.requireIdle === 'boolean' ? { requireIdle: raw.requireIdle } : {}),
    ...(typeof raw.requireCompactSupported === 'boolean' ? { requireCompactSupported: raw.requireCompactSupported } : {}),
    ...(typeof raw.expectedSessionId === 'string' && raw.expectedSessionId.trim() ? { expectedSessionId: raw.expectedSessionId.trim() } : {}),
    ...(Object.hasOwn(raw, 'expectedRole') && raw.expectedRole !== undefined ? { expectedRole: raw.expectedRole === null ? null : raw.expectedRole } : {}),
    ...(Object.hasOwn(raw, 'expectedTeam') && raw.expectedTeam !== undefined ? { expectedTeam: raw.expectedTeam === null ? null : raw.expectedTeam } : {}),
    ...(Object.hasOwn(raw, 'expectedLane') && raw.expectedLane !== undefined ? { expectedLane: raw.expectedLane === null ? null : raw.expectedLane } : {}),
    ...(typeof raw.expectedArchived === 'boolean' ? { expectedArchived: raw.expectedArchived } : {}),
  };
  return { ok: true, guard };
}

// Child/provider noise that is not turn progress: it must not refresh `lastEvent` or clear `quiet` (only assistant
// output, tool activity, status and the like count as a turn still making progress).
const NON_PROGRESS_EVENTS = new Set(['stderr', 'raw', 'limit', 'steer_dropped']);

// Seqs of steer-only inputs that were dropped (idea-169/214). A `steer_dropped` names its input (`input`: the input's seq);
// one logged before that field existed falls back to position: an adapter drop at turn end ('turn-ended') takes the oldest
// steer since the last real input (ACP drops its queue in order), a runner-side drop the newest (it follows its own input).
// A real input clears the pending steers: anything queued ahead of it rode along with it.
export function droppedSteerSeqs(events) {
  const dropped = new Set();
  let pending = [];
  for (const e of events) {
    if (e.type === 'input') { if (e.steerOnly) pending.push(e.seq); else pending = []; }
    else if (e.type === 'steer_dropped') {
      const seq = Number.isInteger(e.input) ? e.input : e.reason === 'turn-ended' ? pending[0] : pending.at(-1);
      if (seq === undefined) continue;
      dropped.add(seq);
      pending = pending.filter((s) => s !== seq);
    }
  }
  return dropped;
}

// idea-869: a slash command (`/compact`, `/compact <focus>`, `/clear`) only works as a turn's WHOLE text: the CLI parses the
// prompt's first token. Joined to other text (either side) it reaches the model as plain text. A path ("/home/x") is not one.
const SLASH_RE = /^\s*\/[A-Za-z][\w:.-]*(?=\s|$)/;
export const isSlashText = (text) => typeof text === 'string' && SLASH_RE.test(text);

// idea-869: texts (in order) grouped into turns: plain texts join with a blank line (one turn, as a coalesced queue job always
// did), a slash command is always a turn of its own. Returns [{ text, slash }]. An item may be { text, seq, own, resume } (a
// logged input, from the fold's pending): its group then lists it in `inputs` ([{ seq, own }]) for the delivery bookkeeping
// (_turnJob). A `resume` item (a cut turn's continue) never joins a group carrying an earlier input (only a notice), and an
// `own` input (owed a turn of its own) never joins the continue's group: the continue stays its own turn, as resume() queued it.
export function turnGroups(items) {
  const out = [];
  for (const item of items) {
    const { text, seq, own, resume, serverPing, bgWake } = typeof item === 'string' ? { text: item } : item;
    const slash = isSlashText(text);
    let last = out.at(-1);
    const joins = last
      && !slash
      && !last.slash
      && !(resume === true && last.inputs?.length)
      && !(own === true && last.resume)
      && Boolean(last.serverPing) === Boolean(serverPing === true)
      && Boolean(last.bgWake) === Boolean(bgWake === true);
    if (!joins) {
      last = { text, slash, ...(serverPing === true ? { serverPing: true } : {}), ...(bgWake === true ? { bgWake: true } : {}) };
      out.push(last);
    } else last.text = `${last.text}\n\n${text}`;
    if (resume === true) last.resume = true;
    if (Number.isSafeInteger(seq)) (last.inputs ??= []).push({ seq, own: own === true, ...mergeWakeFields(item) });
  }
  return out;
}

// Values that reach a CLI as an argument must never look like a flag.
export function validateCreate({ model, cwd, meta = {} }) {
  for (const [name, v] of [['model', model], ['permissionMode', meta.permissionMode]]) {
    if (v !== undefined && v !== null && (typeof v !== 'string' || v.startsWith('-'))) throw new Error(`invalid ${name}`);
  }
  if (typeof cwd !== 'string' || !cwd) throw new Error('cwd is required');
  let st;
  try { st = statSync(cwd); } catch { throw new Error(`cwd does not exist: ${cwd}`); }
  if (!st.isDirectory()) throw new Error(`cwd is not a directory: ${cwd}`);
}

export const WORKER_TMP_PREFIX = 'vs-w-';
const safeWorkerTmpId = (id) => String(id ?? 'worker').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32) || 'worker';
const workerTmpBase = (baseEnv = process.env) => baseEnv?.TMPDIR || baseEnv?.TMP || baseEnv?.TEMP || os.tmpdir();

/**
 * idea-1842: create a per-run temp directory for a worker under the runner's temp base (never inside ~/.vibesquad if
 * TMPDIR is already outside it, e.g. ~/.cache/vibesquad-tmp). Only this exact vs-w-* dir is removed when the run exits.
 */
export function createWorkerTempDir(id, baseEnv = process.env) {
  const base = workerTmpBase(baseEnv);
  if (!base) return null;
  const safeId = safeWorkerTmpId(id);
  try {
    mkdirSync(base, { recursive: true });
    return mkdtempSync(path.join(base, `${WORKER_TMP_PREFIX}${safeId}-`));
  } catch {
    return null;
  }
}

/**
 * Remove a per-worker temp dir created by createWorkerTempDir.
 * Proves the target is a real directory (not a symlink), resolves its real path, verifies it is strictly inside the
 * expected temp root (not the root itself, no symlink escape), and matches the worker's vs-w-[<id>-] prefix.
 */
export function removeWorkerTempDir(dir, { root, id, baseEnv = process.env } = {}) {
  if (typeof dir !== 'string' || !dir) return false;
  const prefix = id != null ? `${WORKER_TMP_PREFIX}${safeWorkerTmpId(id)}-` : WORKER_TMP_PREFIX;
  if (!path.basename(dir).startsWith(prefix)) return false;
  const rawRoot = root ?? workerTmpBase(baseEnv);
  if (typeof rawRoot !== 'string' || !rawRoot) return false;
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
    const realRoot = realpathSync(rawRoot);
    const realDir = realpathSync(dir);
    if (!path.basename(realDir).startsWith(prefix)) return false;
    const rel = path.relative(realRoot, realDir);
    if (!rel || rel === '.' || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) return false;
    if (root != null && path.dirname(realDir) !== realRoot) return false;
    rmSync(realDir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

// Env a child gets: the runner's own env is stale for identity (it carries whichever lead started the runner),
// so every agent id/team/lane/role is overwritten from its own meta. The per-agent token (X1a) is set from the runner's
// memory only, and an inherited one (the runner was started from an agent's shell) is always dropped first: a child
// never carries another agent's token. Workers also get the provider-neutral git gate on PATH (idea-888).
export function agentEnv(id, meta = {}, base = process.env, { token, cwd, agentDir, provider = meta.provider, envRedactShimOpts, workerTmpDir } = {}) {
  const env = { ...base, VS_AGENT_ID: id, PASEO_AGENT_ID: id };
  stripProviderEnv(provider, env);
  delete env.VS_AGENT_TOKEN;
  // --dir can put the authoritative agent logs outside the default runner home.
  if (agentDir) env.VS_RUNNER_AGENT_DIR = path.resolve(agentDir);
  else delete env.VS_RUNNER_AGENT_DIR;
  delete env.VS_PLUGIN_LOG; // a polluted parent must not make an agent's own plugin log to stderr
  // @Dra M3b fix H1: a text-only seat (vs.tools=none) carries no agent credential: it has no tool or MCP to use one with.
  if (typeof token === 'string' && token && !isTextOnlyAgent(meta)) env.VS_AGENT_TOKEN = token;
  for (const [k, v] of [['VS_TEAM', meta.team], ['VS_LANE', meta.lane], ['VS_ROLE', meta.role ?? meta.labels?.role], ['VS_ORD', meta.ord], ['VS_PROFILE', meta.profile]]) {
    if (v !== undefined && v !== null && v !== '') env[k] = String(v);
    else delete env[k];
  }
  // idea-2040 C: shared per-project build caches (server/build-caches.mjs).
  if (cwd) Object.assign(env, buildCacheEnv(env, { cwd }));
  // acp-mid-turn-drain-gate: drop an inherited $SHELL gate (SHELL=<shim>, VS_SHELL_GATE=1); the ACP adapter installs its own.
  applyShellGate(env, { gate: false });
  // idea-888: a worker gets the git shim first on PATH, whatever its provider (runner/git-guard.mjs applyGitShim).
  const worker = isWorkerAgent(meta, env);
  if (worker && workerTmpDir) {
    env.TMPDIR = workerTmpDir;
    if (process.platform === 'win32') { env.TMP = workerTmpDir; env.TEMP = workerTmpDir; }
  }
  // idea-3031: Linux workers get the snap-safe Chromium shim on PATH + durable Playwright defaults (never shadows macOS or leads).
  applyBrowserShim(env, { worker });
  applyGitShim(env, { worker });
  if (worker) Object.assign(env, workerBrowserEnv(env, { shimDir: BROWSER_SHIM_DIR }));
  // idea-2832: a Review / UX Review worker of any family gets the env/printenv redaction shims first on PATH
  // (without VS_GIT_READ_ONLY so tests that run git init/commit in temp dirs succeed; readOnlyWorker in acp.mjs
  // installs applyReadOnlyGitShim separately). R0 gate: secrets. Throws when the shim cannot be written (fail closed).
  delete env[GIT_READ_ONLY_ENV];
  if (worker && isReviewProfile(meta.profile ?? meta.labels?.profile)) {
    env.GIT_OPTIONAL_LOCKS = '0';
    applyEnvRedactShim(env, envRedactShimOpts);
  }
  return env;
}

// ---- Per-agent identity (PLAN_X1_IDENTITY X1a) ---------------------------------------------------------------------
// The runner mints one secret per agent id, once per runner process lifetime, held in memory only (never in the JSONL,
// runner.json, a prompt file or a log line: LogStore.secrets redacts it) and exported into that agent's child env as
// VS_AGENT_TOKEN. A caller is (id, token): a mismatch is refused and the claimed id is ignored. Same-user memory reads stay
// the accepted limit (SECURITY.md).

const DIGEST_PROFILE = 'Pre-check - Flash'; // server/hooks/agent-duties.ts DIGEST_PROFILE: a digest is this profile + labels.digestFor
// Spawning these needs the VS server (admin): a Buddy or a digest is never created by an agent caller (idea-1046). Keyed on
// what marks them, never a role-name prefix (the old /^(brainstorm|pre-check)\b/ refused the R1 Pre-check role and let its
// legacy names such as "Scout - Flash" through): a digest is DIGEST_PROFILE (server/identity.mjs isDigestAgent counts the
// profile alone as a digest) or a digest label; a Buddy is role brainstorm/buddy or a Brainstorm profile.
// Labels that mark a digest (server/hooks/agent-duties.ts stamps digestFor + DIGEST_TURN_LABEL): an agent spawn carrying one is refused.
const DIGEST_SPAWN_LABELS = ['digestFor', 'digestTurn'];
// @Dra M3b fix2 M1: mock seat markers, set only by the VS server's seat spawn (spawnMetaForAgent refuses them).
const SEAT_SPAWN_LABELS = [TEXT_ONLY_LABEL, SEAT_LABEL];
// Legacy aliases resolved before the check (server/profile-aliases.mjs, the one alias table), so "Fast" is the digest profile
// and "Buddy" / "RiffBot" / "Brainstorm - Opus" are Brainstorm profiles in any case or spacing.
const ALIAS_BY_KEY = new Map(Object.entries(LEGACY_PROFILE_ALIASES).map(([alias, target]) => [profileKey(alias), target]));
const DIGEST_PROFILE_KEY = profileKey(DIGEST_PROFILE);
// idea-1707: the hook now spawns a digest by its ROLE ("pre-check"; the hook relabels it "Pre-check"). The profile label of a
// digest is therefore the legacy name OR the role name; every check below still needs labels.digestFor (protected meta).
const DIGEST_ROLE_KEY = profileKey('pre-check');
const isDigestProfileLabel = (profile) => {
  const k = profileKey(profile);
  return k === DIGEST_PROFILE_KEY || k === DIGEST_ROLE_KEY;
};
// Brainstorm role (server/role-route.mjs ROLE_TABLE.brainstorm) and its legacy profiles (server/profiles.mjs
// LEGACY_PROFILE_ROLES "Brainstorm - Claude" / "Brainstorm - Gemini"): any name whose key starts with "brainstorm"; plus the
// Buddy spellings identity.mjs reads as the brainstorm role.
const BUDDY_PROFILE_KEYS = new Set(['buddy', 'riffbot']);
/** 'digest' | 'buddy' | null: what an agent-requested profile name resolves to, after the legacy alias table. */
export function adminOnlyProfile(name) {
  const raw = profileKey(name);
  if (!raw) return null;
  const key = ALIAS_BY_KEY.has(raw) ? profileKey(ALIAS_BY_KEY.get(raw)) : raw;
  if (key === DIGEST_PROFILE_KEY) return 'digest';
  if (key.startsWith('brainstorm') || BUDDY_PROFILE_KEYS.has(key)) return 'buddy';
  return null;
}
// Meta an agent caller may never set, on `meta.*` or `meta.labels.*` (every key server/identity.mjs, lead-handoff.mjs and
// agent-duties.ts read for privilege: role, lane, team, ord, parent, digest, orphan, retirement markers).
const MODE_KEYS = ['permissionMode', 'acpMode', 'modeId', 'readOnlyWorker', 'readOnlySpawn'];
export const PROTECTED_META_KEYS = [...MODE_KEYS, 'model', 'role', 'lane', 'team', 'squad', 'ord', 'profile'];
// idea-629: `schedule` / `scheduleName` mark a schedule-spawned agent (server/schedules.mjs execute); only the VS server sets them.
// idea-1046: digestTurn (agent-duties.ts DIGEST_TURN_LABEL) is a digest marker like digestFor, so a meta patch may not set it either.
// idea-1205: vs.route (the spawn hook's route, server/hooks/agent-duties.ts ROUTE_LABEL) is read by server/verdict.mjs
// isReviewerAgent (role=) and the usage fold (family=); no agent may rewrite it after spawn.
// idea-1381: vs.spawn-configured likewise (enforceProfileAfterSpawn, server/hooks/agent-duties.ts agent.created: a patched "1"
// skips its model/mode backstop). Its only writers are the spawn hook path (createAgent) and admin label writes (no caller).
// idea-1798: vs.claude-cross (review-writer.mjs CLAUDE_CROSS_LABEL) likewise: the hook's record that a Claude reviewer was
// allowed on Claude-written work; agent.created queues the Gemini spot-check from it.
// W3: vs verdict trusts only a spawn hook's immutable full-promise record.
// idea-3109 r16 H1: Lead routing provenance. vs.profile-auto (automatic default-chain pick), vs.profile-owner (r18 H2: the
// owner's explicit choice), vs.failover-from (the owner choice a
// fallback stood in for) and vs.route-override (an explicit provider/model pin) are written by the VS server (lead-handoff,
// brainstorm, failover respawn, the spawn hook) and the owner UI. vs.route-override on a Lead may come only from the owner or the
// Squad's Overlord: a Buddy-spawned Lead has it stripped (spawnMetaForAgent); the hook sanitizes the other two. No agent patches them later.
export const LEAD_ROUTING_LABELS = ['vs.profile-auto', 'vs.failover-from', 'vs.route-override', 'vs.profile-owner', LEAD_MODEL_PICK_LABEL];
const LEAD_PIN_CARRIERS = ['vs.route-override', LEAD_PIN_LABEL];
export const REVIEW_STAMPS = ['vs.review-base', 'vs.review-tip', 'vs.review-branch', 'vs.review-writers', 'vs.risk', 'vs.review-evidence', 'vs.review-history-waiver', 'vs.review-target', 'vs.review-git-common-dir'];
// Shadow reviews are excluded from earned trust. A caller must never be able
// to hide the first attempt, either at spawn or with a later metadata patch.
const SHADOW_LABELS = ['vs.shadow-trial', 'vs.shadow', 'shadow'];
// idea-3140 Q1 (rn-34151678335c H2): the VS server's "this worker failure reached its live lead" stamp (agent-duties relayWorkerFailure).
// The owner's Needs-you hides a worker error that carries it, so no caller may spawn with it or patch it on (forged owner-hide).
export const ERR_RELAYED_LABEL = 'vs.err-relayed';
// Explicit owner Stop marker on a lead: durable across retries and restarts, cleared only by explicit owner resume.
export const OWNER_STOPPED_LABEL = 'vs.owner-stopped';
// Monotonic per-agent owner action sequence (shared runner-authoritative ordering for Stop/Resume/Input across processes).
export const OWNER_ACTION_SEQ_LABEL = 'vs.owner-action-seq';
// Branch matching and lineage fallback in review-writer.mjs trust these spawn labels.
// idea-4629: needs-you (and its reason/at/until + legacy siblings) is an owner/server-only Decide flag;
// the owner UI (src/paseo.ts) writes as owner/admin, while agents are blocked from patching or spawn-stamping it.
export const PROTECTED_LABEL_KEYS = [...MODE_KEYS, ...REVIEW_STAMPS, ...SHADOW_LABELS, TEXT_ONLY_LABEL, SEAT_LABEL, 'stakes', 'vs.min-stakes', 'unit', 'branch', 'provider', 'model', 'vs.model', 'vs.writer-family', 'vs.writer-source', 'role', 'lane', 'team', 'squad', 'ord', 'profile', 'lead', 'digestFor', 'digestTurn', 'orphan', 'topic', 'vs.parent', 'paseo.parent-agent-id', 'respawnOf', 'respawnedAs', 'vs.auto-archived', ERR_RELAYED_LABEL, OWNER_STOPPED_LABEL, OWNER_ACTION_SEQ_LABEL, RULES_HASH_LABEL, 'schedule', 'scheduleName', 'vs.route', 'vs.spawn-configured', 'vs.claude-cross', 'vs.dispatch-lease', 'vs.override-team', 'vs.override-lane', 'vs.attested-model', 'vs.attested-effort', 'vs.attested-tier-a', LEAD_PIN_LABEL, ...LEAD_ROUTING_LABELS, ...NEEDS_YOU_LABEL_KEYS];
/**
 * idea-1205: labels only the before("agent.create") spawn hook writes. Not in STRIPPED_SPAWN_LABELS: an agent's spawn reaches
 * this runner only from the VS server after the hook ran there (idea-1214: bearer + agent headers, server.mjs POST /agents),
 * and the hook's own value must survive. RunnerBackend.createAgent drops any caller-supplied value BEFORE the hook runs
 * (server/backend/runner-backend.mjs), and the meta patch 403 above (PROTECTED_LABEL_KEYS) keeps both from being rewritten later.
 * idea-1214: vs.spawn-configured ("before() already enforced the profile") is the same kind: a forged one would make
 * enforceProfileAfterSpawn (server/hooks/agent-duties.ts) skip its role re-route and model/mode backstop.
 */
export const HOOK_ONLY_SPAWN_LABELS = [...REVIEW_STAMPS, ...SHADOW_LABELS, 'vs.route', 'vs.spawn-configured', 'vs.claude-cross', 'vs.dispatch-lease', 'vs.override-team', 'vs.override-lane', 'vs.attested-model', 'vs.attested-effort', 'vs.attested-tier-a', LEAD_PIN_LABEL];
const isHandoffKey = (k) => k.startsWith('vs.handoff') || k.startsWith('handoff-');
const isRestartKey = (k) => /^(?:vs\.restarted-|vs\.restart-)/i.test(k);
const isProtectedLabel = (k) => PROTECTED_LABEL_KEYS.includes(k) || isHandoffKey(k) || isRestartKey(k);
// Labels an agent spawn may never pass: ownership, ordinal, digest and handoff markers are stamped by the runner / the VS server.
const STRIPPED_SPAWN_LABELS = new Set(['ord', 'digestFor', 'digestTurn', 'respawnOf', 'respawnedAs', 'vs.auto-archived', ERR_RELAYED_LABEL, OWNER_STOPPED_LABEL, OWNER_ACTION_SEQ_LABEL, 'vs.parent', 'paseo.parent-agent-id', 'lead', 'orphan', 'schedule', 'scheduleName', LEAD_MODEL_PICK_LABEL, ...NEEDS_YOU_LABEL_KEYS]);

function parseOwnerActionSeq(v) {
  const n = Number(String(v ?? '').trim());
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function ownerStoppedSupersedeError(id, action = 'deliver owner input to') {
  return Object.assign(
    new Error(`cannot ${action} ${id}: superseded by newer owner Stop`),
    { status: 409, code: 'OWNER_STOPPED', supersededByStop: true },
  );
}

export function secretEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// Normalised identity fields of a status record / fold meta: first-class meta wins, labels fill in (runner-backend toAgent folds both).
// idea-2850: provenance string for a config change: C0/C1 control chars (newlines too) stripped, trimmed, capped; empty -> 'unknown'.
export function sanitizeSource(v) {
  const t = typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, 80) : '';
  return t || 'unknown';
}

// idea-2992 H1 / idea-3024: server-attested model + effort carried on Review spawn records (hook-only protected labels).
const attestedModelOf = (meta) => {
  const m = String(meta?.labels?.['vs.attested-model'] ?? '').trim();
  return m || null;
};
// idea-3024 M1: when vs.attested-effort is absent on a legacy attested Review, lock the effort to
// the record's spawn-time thinkingOptionId (from the created event) if present. If neither is set,
// keep the idea-2992 model-only behavior (no effort lock).
const attestedEffortOf = (meta, createdMeta = null) => {
  const e = String(meta?.labels?.['vs.attested-effort'] ?? '').trim().toLowerCase();
  if (e) return e;
  const spawnEffort = String(createdMeta?.thinkingOptionId ?? '').trim().toLowerCase();
  return spawnEffort || null;
};
const isAttestedTierA = (meta) => String(meta?.labels?.['vs.attested-tier-a'] ?? '').trim().toLowerCase() === 'pass';
const normalizeEffort = (e) => String(e ?? '').trim().toLowerCase() || null;
const canonicalProviderOf = (provider = '') => {
  const p = String(provider ?? '').trim();
  if (!p) return '';
  return PROVIDER_ALIASES[p] ?? providerOfRouteName(p) ?? p;
};
const usesNativeCliEffort = (provider = '') => {
  const canon = canonicalProviderOf(provider);
  return Object.hasOwn(PROVIDERS, canon) && Boolean(PROVIDERS[canon]?.nativePermissionConfig);
};
const parseAttestedModel = (m, provider = '') => {
  let s = String(m ?? '').trim();
  if (!s) return { base: '', effort: null };
  const p = String(provider ?? '').trim();
  const canon = canonicalProviderOf(p);
  if (p && s.startsWith(`${p}/`)) s = s.slice(p.length + 1).trim();
  else if (canon && canon !== p && s.startsWith(`${canon}/`)) s = s.slice(canon.length + 1).trim();
  if (providerUsesThinkingSuffixes(canon)) {
    return splitThinkingSuffix(s);
  }
  const bracket = /^(.+)\[([^[\]\s]+)\]$/.exec(s);
  if (bracket) return { base: bracket[1].trim(), effort: bracket[2].toLowerCase() };
  return { base: s, effort: null };
};
export const attestedModelMatches = (attested, actual, provider = '', { attestedEffort = null, actualEffort = null, session = false, tierA = false } = {}) => {
  const canon = canonicalProviderOf(provider);
  const usesNativeEffort = usesNativeCliEffort(provider);
  const usesDash = providerUsesThinkingSuffixes(canon);
  const want = parseAttestedModel(attested, provider);
  const got = parseAttestedModel(actual, provider);
  if (!want.base || want.base !== got.base) return false;
  const expectedEffort = normalizeEffort(attestedEffort) ?? want.effort ?? null;
  // idea-3024 r3 H2: native Claude CLI only passes --effort for a canonical CLAUDE_EFFORTS value;
  // refuse any attested Claude Review whose effort the adapter would not pass through.
  if (usesNativeEffort && expectedEffort !== null) {
    const expectedClaude = canonicalClaudeEffort(expectedEffort);
    if (!expectedClaude) return false;
    if (session) {
      if (got.effort !== null) return got.effort === expectedClaude;
      const eff = normalizeEffort(actualEffort);
      return eff === null ? true : canonicalClaudeEffort(eff) === expectedClaude;
    }
    const eff = canonicalClaudeEffort(actualEffort);
    if (eff !== expectedClaude) return false;
    if (got.effort && got.effort !== expectedClaude) return false;
    return true;
  }
  if (session) {
    if (expectedEffort === null) {
      // Cold-catalog / legacy model-only fallback (non-Tier-A only): accept any single effort suffix or bracket on the same base.
      return tierA ? got.effort === null : true;
    }
    if (usesDash) return got.effort === expectedEffort;
    if (got.effort !== null) return got.effort === expectedEffort;
    const eff = normalizeEffort(actualEffort);
    if (eff !== null) return eff === expectedEffort;
    // Native Claude CLI pins --effort via argv and system/init does not report an effort field.
    return usesNativeEffort;
  }
  const eff = normalizeEffort(actualEffort);
  if (expectedEffort) {
    if (eff && eff !== expectedEffort) return false;
    if (got.effort && got.effort !== expectedEffort && !(got.effort === want.effort && eff === expectedEffort)) return false;
    if (!eff && got.effort !== expectedEffort) return false;
    return true;
  }
  return tierA ? got.effort === null : true;
};

export function identityOf(meta = {}) {
  const labels = meta?.labels ?? {};
  const pick = (k) => { const v = meta?.[k] ?? labels[k]; return v === undefined || v === null || v === '' ? null : String(v); };
  const rawRole = String(pick('role') ?? '').trim().toLowerCase();
  const role = rawRole === 'buddy' ? 'brainstorm' : rawRole;
  return { role, lane: pick('lane'), team: pick('team'), profile: pick('profile'), labels };
}

// Share wake authorization evidence with the hook's tokenless turn_started snapshot.
// The runner additionally checks immutable creation metadata at delivery.
export function callerSpawnFields(meta, provider, createdMeta = null) {
  const { role, profile, labels } = identityOf(meta);
  return {
    profile,
    ...(painterDirectorKey(profile) ? { duetJob: labels.job } : {}),
    ...(labels["vs.route"] ? { spawnRoute: labels["vs.route"] } : {}),
    ...(role !== "lead" && PROVIDERS[adapterProvider(provider)]?.readOnlyWorker ? { readOnlyWorker: true } : {}),
    ...(restrictedSpawnMeta(createdMeta) || restrictedSpawnMeta(meta) ? { readOnlySpawn: true } : {}),
  };
}

/**
 * idea-629: the schedule id of a schedule-spawned agent, or null. Trusted because `schedule` is a protected label: an agent
 * spawn has it stripped (STRIPPED_SPAWN_LABELS) and an agent meta patch setting it is a 403 (protectedMetaIn), so only the
 * VS server's admin spawn (server/schedules.mjs execute) or the owner can put it on a record. Never read from the env.
 */
export function scheduleOf(meta = {}) {
  const v = String(meta?.labels?.schedule ?? '').trim();
  return /^sch-[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null; // server/schedules.mjs ID_RE
}

// The protected part of a meta patch (what an agent caller is refused for), or null when the patch touches none of it.
export function protectedMetaIn(patch = {}) {
  const hit = [];
  for (const k of Object.keys(patch ?? {})) if (PROTECTED_META_KEYS.includes(k) || isHandoffKey(k) || isRestartKey(k)) hit.push(k);
  // A falsy labels patch replaces the entire map instead of merging it.
  if (Object.hasOwn(patch ?? {}, 'labels') && (!patch.labels || typeof patch.labels !== 'object' || Array.isArray(patch.labels))) hit.push('labels');
  for (const k of Object.keys(patch?.labels ?? {})) if (isProtectedLabel(k)) hit.push(`labels.${k}`);
  return hit.length ? hit : null;
}

/**
 * Whether a verified agent caller may run `action` on `target` (a status record with meta, or null). Pure: the runner
 * resolves caller and target, this is the rule table of PLAN_X1_IDENTITY "Runner scope for agent callers".
 *   input: any agent of the caller's Squad; the Overlord also reaches another Squad's live leads (crossSquadInput).
 *   cancel: self; own children; lane workers for a lead; any Squad agent for the Overlord; never a lead/Buddy from a worker.
 *   archive/unarchive/resume/meta: own children; lane workers for a lead; Squad workers for the Overlord. config: also self.
 */
export function agentMay(caller, action, target) {
  if (!caller || !target?.meta) return false;
  // Sending to a lost or parked session implicitly resumes it.
  const wakes = action === 'input' && (target.archivedAt || target.exit || ['parked', 'lost', 'exited', 'closed'].includes(target.status));
  const t = identityOf(target.meta);
  if (wakes && verifiedReadOnlySpawnCaller(caller, { ...t, job: t.labels.job })) return false;
  if ((action === 'resume' || action === 'unarchive') && verifiedReadOnlySpawnCaller(caller)) return false;
  const sameSquad = !!caller.team && t.team === caller.team;
  const self = target.id === caller.id;
  // Stopping another session can trip its owner’s watch even without direct input.
  if (!self && ["archive", "cancel", "stop-background"].includes(action) && verifiedReadOnlySpawnCaller(caller)) return false;
  const child = String(t.labels['vs.parent'] ?? '') === caller.id;
  const laneWorker = sameSquad && t.role === 'worker' && !!caller.lane && t.lane === caller.lane;
  const squadWorker = sameSquad && t.role === 'worker';
  const isLead = caller.role === 'lead';
  switch (action) {
    case 'input': return sameSquad || crossSquadInput(caller, target);
    case 'stop-background':
      // idea-474: a lead takes over its lane's leftovers. Its retired predecessor lead (former-lead / old-lead, same Squad AND
      // same lane) still holds the background shells it started, and nobody else in the lane could stop them. The predecessor's
      // workers are lane workers, which 'cancel' below already covers. A live lead, a Buddy, another lane or Squad: as cancel.
      if (isLead && sameSquad && !!caller.lane && t.lane === caller.lane && !self && isRetiredLeadMeta(target.meta)) return true;
      // falls through: otherwise exactly the cancel scope
    case 'cancel':
      if (self || child) return true;
      if (caller.overlord && sameSquad) return true;
      if (isLead && laneWorker) return true;
      return false;
    case 'config':
      if (self) return true;
      // falls through: otherwise like archive
    case 'archive': case 'unarchive': case 'resume': case 'meta':
      if (child) return true;
      if (caller.overlord && squadWorker) return true;
      if (isLead && laneWorker) return true;
      return false;
    default: return false;
  }
}

/**
 * The one cross-Squad grant: a Squad's Overlord may send input to a live lead of another Squad (that Squad's Overlord or
 * a lane lead), so Overlords coordinate without the owner relaying. Never a worker or Buddy, never an exited, archived,
 * retired or orphan lead, and never anything but input (cancel/archive/config/meta stay same-Squad). The runner logs
 * every use in the sender's team log. Pure, like agentMay.
 */
export function crossSquadInput(caller, target) {
  if (caller?.overlord !== true || !caller.team || !target?.meta) return false;
  const t = identityOf(target.meta);
  if (!t.team || t.team === caller.team || t.role !== 'lead') return false;
  if (target.status === 'exited' || target.exit || target.archivedAt || isRetiredMeta(target.meta)) return false;
  const orphan = String(t.labels.orphan ?? '').trim().toLowerCase();
  return orphan !== '1' && orphan !== 'true';
}

/**
 * The meta an agent caller's spawn request actually gets. Throws a 403-tagged error when the requested role is not
 * allowed (never a silent downgrade, tools.mjs rule): role `brainstorm`, a Brainstorm/Buddy profile, the digest profile or a
 * digest label (adminOnlyProfile, DIGEST_SPAWN_LABELS; aliases and case resolved first) need the VS server; Pre-check is a worker role;
 * `lead` only for a Buddy on its own lane or the Overlord inside its Squad, and only when that lane has no live lead.
 * Anything else becomes `worker` in the caller's lane (the Overlord may name another lane of its Squad). Team + parent are
 * always the caller's. Enforced on both meta.* and meta.labels.* (runner-backend folds them together).
 */
export function spawnMetaForAgent(caller, meta = {}, { laneHasLiveLead = () => false } = {}) {
  const forbid = (m) => { const e = new Error(m); e.status = 403; return e; };
  if (verifiedReadOnlySpawnCaller(caller)) throw forbid(READ_ONLY_SPAWN_ERROR);
  const want = identityOf(meta);
  const labels = { ...(meta.labels ?? {}) };
  for (const k of Object.keys(labels)) if (STRIPPED_SPAWN_LABELS.has(k) || isHandoffKey(k) || isRestartKey(k)) delete labels[k];
  const out = { ...meta, labels };
  for (const k of ['ord', 'squad', ...DIGEST_SPAWN_LABELS]) delete out[k];
  // Every carrier of the profile (meta.profile wins in identityOf, but labels.profile is folded too): none may be admin-only.
  for (const name of new Set([meta.profile, meta.labels?.profile].filter((v) => v !== undefined && v !== null && v !== '').map(String))) {
    const kind = adminOnlyProfile(name);
    if (kind) throw forbid(`an agent may not spawn profile "${name}" (${kind === 'digest' ? 'a digest' : 'a Buddy'}: the VS server spawns Buddies and digests)`);
  }
  for (const k of DIGEST_SPAWN_LABELS) {
    for (const v of [meta.labels?.[k], meta[k]]) {
      if (v !== undefined && v !== null && String(v).trim() !== '') throw forbid(`an agent may not spawn a digest (${k}): the VS server spawns digests`);
    }
  }
  // @Dra M3b fix2 M1: the mock seat markers (vs.tools, mockSeat: owner-only transcript, no token, no tools) belong to the VS
  // server's own seat spawn (server/mock-seat.mjs, an admin spawn with no caller). An agent spawn naming either is refused,
  // whatever the value, on labels or top-level meta: a child could otherwise hide its transcript from its lead.
  for (const k of SEAT_SPAWN_LABELS) {
    for (const v of [meta.labels?.[k], meta[k]]) {
      if (v !== undefined && v !== null) throw forbid(`an agent may not spawn with label "${k}": only the VS server's mock seat sets it`);
    }
  }
  if (want.role === 'brainstorm') throw forbid('an agent may not spawn a brainstorm (Buddy)');
  let role = 'worker';
  let lane = caller.lane ?? null;
  if (want.role === 'lead') {
    const targetLane = want.lane ?? caller.lane ?? null;
    const asBuddy = caller.role === 'brainstorm' && !!caller.lane && targetLane === caller.lane;
    const asOverlord = caller.overlord === true && !!targetLane;
    if (!asBuddy && !asOverlord) throw forbid(`${caller.id} (${caller.role || 'worker'}) may not spawn a lead${targetLane ? ` on lane "${targetLane}"` : ''}: only that lane's Buddy or the Squad's Overlord may`);
    if (laneHasLiveLead(caller.team, targetLane)) throw forbid(`lane "${targetLane}" already has a live lead`);
    role = 'lead';
    lane = targetLane;
    if (!asOverlord) {
      // r16 H3: only the pin carriers. vs.profile-auto / vs.failover-from reach here after the spawn hook, which drops a
      // Buddy's own values and stamps the live failover's (server/hooks/agent-duties.ts final Lead chokepoint).
      for (const k of LEAD_PIN_CARRIERS) delete out.labels[k];
      if (out.env && typeof out.env === 'object') delete out.env.VS_ROUTE_OVERRIDE;
    }
  } else if (want.role && want.role !== 'worker') {
    throw forbid(`an agent may not spawn role "${want.role}"`);
  } else if (caller.overlord && want.lane) {
    lane = want.lane; // the Overlord may place a worker on any lane of its Squad
  }
  out.role = role;
  out.labels.role = role;
  // idea-2992 M2: refuse if the caller's runner-assigned team/lane differs from the scope checked by the spawn hook.
  if (Object.hasOwn(labels, 'vs.override-team') || Object.hasOwn(labels, 'vs.override-lane')) {
    const checkedTeam = String(labels['vs.override-team'] ?? '').trim();
    const checkedLane = String(labels['vs.override-lane'] ?? '').trim();
    const assignedTeam = String(caller.team ?? '').trim();
    const assignedLane = String(lane ?? '').trim();
    if (checkedTeam !== assignedTeam || checkedLane !== assignedLane) {
      throw forbid(`review override scope mismatch: hook checked ${checkedTeam || '(none)'}/${checkedLane || '(none)'}, runner assigned ${assignedTeam || '(none)'}/${assignedLane || '(none)'}`);
    }
  }
  if (lane) { out.lane = lane; out.labels.lane = lane; } else { delete out.lane; delete out.labels.lane; }
  if (caller.team) { out.team = caller.team; out.labels.team = caller.team; } else { delete out.team; delete out.labels.team; }
  out.labels['vs.parent'] = caller.id;
  return out;
}

export function defaultAdapters(opts = {}) {
  const nativeAdapter = createClaudeAdapter(opts);
  const adapters = { [nativeAdapter.name]: nativeAdapter };
  for (const provider of acpProviderIds()) adapters[provider] = createAcpAdapter({ ...opts, provider });
  for (const [alias, target] of Object.entries(PROVIDER_ALIASES)) adapters[alias] = adapters[target];
  return withCustomAdapters(adapters, opts);
}

/**
 * custom-provider-adapters: a provider registered in profiles.json `providers.custom` with a `command` runs through the same
 * ACP adapter as opencode / codex. Looked up lazily per id (the owner may add an entry while the server runs), built once per
 * launch signature, spawned as an argv array (spawnNoShell). A built-in id never reaches this: registerCustomProvider refuses
 * built-in names, and an own key of `adapters` always wins.
 */
export function withCustomAdapters(adapters, opts = {}, customLookup = customProviders) {
  const built = new Map(); // id -> { sig, adapter }
  const customFor = (key) => {
    if (typeof key !== 'string' || Object.hasOwn(adapters, key)) return undefined;
    const launch = customLookup().get(key.trim().toLowerCase())?.launch;
    if (!launch) return undefined;
    const sig = JSON.stringify([launch.command, launch.args]);
    const hit = built.get(key);
    if (hit?.sig === sig) return hit.adapter;
    const adapter = createAcpAdapter({ ...opts, provider: key, name: key, command: launch.command, args: launch.args });
    built.set(key, { sig, adapter });
    return adapter;
  };
  return new Proxy(adapters, {
    get: (t, key, recv) => (typeof key === 'string' && !Reflect.has(t, key) ? customFor(key) : Reflect.get(t, key, recv)),
    has: (t, key) => Reflect.has(t, key) || customFor(key) !== undefined,
  });
}

// Overall safety ceiling on live agent processes. Process-per-turn keeps the real count near the running turns
// (idle agents are parked right after their turn), so this is only a backstop. Each claude is ~0.4 GB with its MCP sidecars.
export const DEFAULT_MAX_LIVE = 16;
export function maxLiveFromEnv(env = process.env) {
  const n = Number(env.VS_RUNNER_MAX_LIVE);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_MAX_LIVE;
}

// Solid867 M1: a create that failed after its `created` record was (or may have been) written: the agent exists, so the
// answer is a 5xx (the server's dispatch settlement reads 4xx as "nothing was created"). Code and message are kept.
const postCreateFailure = (err) => {
  try {
    if (err && typeof err === 'object' && !Object.isFrozen(err)) { err.status = 500; return err; }
  } catch { /* fall through to a wrapper */ }
  return Object.assign(new Error(err?.message ?? String(err), { cause: err }), { status: 500, ...(err?.code ? { code: err.code } : {}) });
};
const adapterProvider = (provider) => PROVIDER_ALIASES[provider] ?? provider;

// Concurrent RUNNING TURNS per provider family. Over the cap a send/create is queued (FIFO), never refused.
const turnProviders = Object.entries(PROVIDERS);
export const DEFAULT_TURN_CAPS = {
  other: 4,
  ...Object.fromEntries(turnProviders.map(([, p]) => [p.family, p.turnCap ?? 4])),
};
// Owner turns (a human send from the UI / `vs send`) may run over a family's cap: at most this many extra
// owner turns per family at once, so an owner message to a busy Buddy starts within seconds instead of
// waiting behind the worker backlog. The count is released as each over-cap owner turn ends. idea-896: the same number is the
// owner allowance over maxLive (extra live processes, machine-wide; see _makeRoom).
export const OWNER_OVER_CAP = 2;
// idea-203: a worker digest (DIGEST_PROFILE + labels.digestFor, both protected meta an agent caller can't set) is a short
// read-and-log turn the lead's verdict waits on. It is admitted ahead of non-owner, non-digest jobs, and over its family's
// cap it may start within this many extra digest turns per family (a reserve separate from OWNER_OVER_CAP), so a digest
// never waits behind a long worker backlog. 0 keeps the priority ordering but no reserve. Released as each such turn ends.
export const DEFAULT_DIGEST_RESERVE = 1;
export function digestReserveFromEnv(env = process.env) {
  const raw = env.VS_RUNNER_DIGEST_RESERVE;
  const n = Number(raw);
  return raw !== undefined && raw !== '' && Number.isInteger(n) && n >= 0 ? n : DEFAULT_DIGEST_RESERVE;
}
// Queue accounting uses registry families. Accept runner ids and the old
// environment/constructor keys too, so existing cap overrides keep working.
function familyTurnCaps(input) {
  const caps = { ...DEFAULT_TURN_CAPS, ...input };
  for (const [id, p] of turnProviders) {
    const n = input[id] ?? input[p.family] ?? (p.legacyTurnCap && input[p.legacyTurnCap]);
    if (n != null) caps[p.family] = n;
  }
  return caps;
}

export function turnCapsFromEnv(env = process.env) {
  const overrides = {};
  const keys = new Set(Object.keys(DEFAULT_TURN_CAPS));
  for (const [id, p] of turnProviders) {
    keys.add(id);
    if (p.legacyTurnCap) keys.add(p.legacyTurnCap);
  }
  for (const key of keys) {
    const n = Number(env[`VS_RUNNER_TURN_CAP_${key.toUpperCase().replaceAll('-', '_')}`]);
    if (Number.isInteger(n) && n >= 1) overrides[key] = n;
  }
  return familyTurnCaps(overrides);
}
// A finished agent keeps its process this long so a quick follow-up (a lead's reply, the user's next line) skips the
// resume cost (CLI boot + MCP sidecars + session reload); past it the process is parked. 0 parks on the next tick.
export const DEFAULT_PARK_GRACE_MS = 3000;
export function parkGraceFromEnv(env = process.env) {
  const n = Number(env.VS_RUNNER_PARK_GRACE_MS);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_PARK_GRACE_MS;
}
// The after-turn park is held while the agent has background work (a shell its CLI left running: a test suite, a build;
// see background.mjs), re-checked every poll (unless a restart drain refuses a new hold: see Runner.setDrain), and forced (logged as park-forced, with what was killed) past the max hold
// so a held agent cannot keep its live slot forever. A max hold of 0 turns the hold off (park kills the tree at once).
// idea-312: the max hold is a hard ceiling, not the slot policy. At 60 min it force-parked EFI Godot suites (66 min, run with
// --timeout 7000) that nothing needed the slot from, silently: the CLI died with the work and nobody woke the agent. Holding
// costs nothing while the live cap has room, so the hard ceiling is 4 h (past any suite's own timeout) and the yield age below
// is what frees a slot for the queue.
export const DEFAULT_PARK_HOLD_MAX_MS = 4 * 60 * 60 * 1000;
// idea-146: a hold older than this gives its live slot up when the queue needs one (Runner._makeRoom: idle agents first, then
// the oldest such hold; park-forced reason 'room'). Younger holds, and any hold while the live cap has room, keep running.
export const DEFAULT_PARK_HOLD_YIELD_MS = 60 * 60 * 1000;
export function parkHoldYieldFromEnv(env = process.env) {
  const n = Number(env.VS_RUNNER_PARK_HOLD_YIELD_MS);
  return env.VS_RUNNER_PARK_HOLD_YIELD_MS !== undefined && env.VS_RUNNER_PARK_HOLD_YIELD_MS !== '' && Number.isInteger(n) && n >= 0 ? n : DEFAULT_PARK_HOLD_YIELD_MS;
}
// A restart drain's TTL ceiling: `vs restart` asks for its wait timeout + stop timeout + a margin.
export const DRAIN_TTL_MAX_MS = 2 * 60 * 60 * 1000;
const REQUEST_DRAIN_ID_RE = /^rr-[\w-]{1,60}$/;
function drainTtl(ttlMs) {
  const ttl = Number(ttlMs);
  if (!Number.isInteger(ttl) || ttl < 1000 || ttl > DRAIN_TTL_MAX_MS) throw Object.assign(new Error(`ttlMs must be an integer from 1000 to ${DRAIN_TTL_MAX_MS}`), { status: 400 });
  return ttl;
}
// What an agent whose new background work a drain refused reads at the start of its next input.
export function drainNoticeText(drain, work) {
  const cmds = work.map((w) => String(w.cmd ?? w.name ?? '').trim().slice(-120)).filter(Boolean).join('; ');
  if (drain?.detached) { // idea-697: it left the shell at once (nohup / & / setsid), so no hold ever saw it; refused by the drain scan
    const why = drain.kind === 'request' ? `a restart drain was open (${drain.reason || `restart request ${drain.request?.id ?? ''}`.trim()})` : `the runtime was draining for a restart (${drain.reason || 'vs restart'})`;
    return `[VibeSquad runtime] Detached background work you started (${cmds || 'a shell'}: nohup / & / setsid) was stopped: ${why}, which refuses new background work, detached or not. Run it in the foreground (no &, no nohup) only if it is short; otherwise rerun it after restart-done.`;
  }
  if (drain?.kind === 'request') { // idea-476: a restart request is (or was) open; a background rerun is refused until restart-done
    return `[VibeSquad runtime] Background work you started (${cmds || 'a shell'}) was stopped when your turn ended: a restart drain was open (${drain.reason || `restart request ${drain.request?.id ?? ''}`.trim()}), which refuses new background work. If it is still needed, run it in the foreground, or rerun it in the background after restart-done.`;
  }
  return `[VibeSquad runtime] Background work you started (${cmds || 'a shell'}) was stopped when your turn ended: the runtime was draining for a restart (${drain.reason || 'vs restart'}), which refuses new background work. Rerun it now if it is still needed.`;
}
// idea-230: what an agent reads at the start of its next input after someone stopped its background work (vs stop --background).
export function bgStopNoticeText(work) {
  const cmds = work.map((w) => String(w.cmd ?? w.name ?? '').trim().slice(-120)).filter(Boolean).join('; ');
  return `[VibeSquad runtime] Background work you started (${cmds || 'a shell'}) was stopped on purpose (vs stop --background, e.g. to free the runtime for a restart); it did not finish and has no output to read. Rerun it only if it is still needed.`;
}
// idea-112: what a held agent reads when the background work it ended its turn on has exited and nothing woke it (ACP has
// no agent-initiated turn; a Claude CLI that self-started one never reaches this). The work runs `2>&1 | tail`-style, so
// the agent is told to read its output, not to rerun it.
export function bgWakeText(work) {
  const cmds = work.map((w) => String(w.cmd ?? w.name ?? '').trim().slice(-120)).filter(Boolean).join('; ');
  return `[VibeSquad runtime] Background work you started before your turn ended (${cmds || 'a shell'}) has finished. Read its output (task output / log file; do not rerun it unless the output is gone) and continue your task. If you were waiting on it to finish your work, report your result now.`;
}
// u8-followups M2: what a live successor lead reads when a background shell started by its retired predecessor finishes.
export function bgWakeRelayText(predecessorId, work, predecessorTitle = null) {
  const cmds = (Array.isArray(work) ? work : []).map((w) => String(w.cmd ?? w.name ?? '').trim().slice(-120)).filter(Boolean).join('; ');
  const who = predecessorTitle ? `${predecessorTitle} (${predecessorId})` : predecessorId;
  return `[VibeSquad runtime] Background work started by your retired predecessor ${who} (${cmds || 'a shell'}) has finished. Check its output (task output / log file) if it is still relevant to your lane.`;
}
// u8-followups M1: upper bound on how long a vs.swap-if-idle swap can stay in-flight without retiring its predecessor.
export const DEFAULT_SWAP_IN_FLIGHT_MAX_MS = 60_000;
// idea-312: what a held agent reads after a forced park stopped the background work it ended its turn on ('room': the live
// cap needed its slot past the yield age; 'max': the hard max hold). The tree kill may miss detached children, so the work
// may or may not have finished: the agent checks its output before rerunning, and reruns in the foreground (a live turn is
// never parked).
export function bgForcedText(work, heldMs, reason) {
  const cmds = work.map((w) => String(w.cmd ?? w.name ?? '').trim().slice(-120)).filter(Boolean).join('; ');
  const mins = Math.max(1, Math.round((Number(heldMs) || 0) / 60_000));
  const why = reason === 'room' ? 'the runtime needed its live slot for queued agents' : "it reached the runtime's max hold";
  return `[VibeSquad runtime] Background work you started before your turn ended (${cmds || 'a shell'}) was still running after ${mins} min and was stopped (${why}). It may not have finished: check its output or log first. If it is incomplete, rerun it in the FOREGROUND with a timeout (a running turn is never stopped), then continue your task and report.`;
}
export function parkHoldMaxFromEnv(env = process.env) {
  const n = Number(env.VS_RUNNER_PARK_HOLD_MAX_MS);
  return env.VS_RUNNER_PARK_HOLD_MAX_MS !== undefined && env.VS_RUNNER_PARK_HOLD_MAX_MS !== '' && Number.isInteger(n) && n >= 0 ? n : DEFAULT_PARK_HOLD_MAX_MS;
}
export const DEFAULT_PARK_HOLD_POLL_MS = 15_000;
export function parkHoldPollFromEnv(env = process.env) {
  const n = Number(env.VS_RUNNER_PARK_HOLD_POLL_MS);
  return Number.isInteger(n) && n >= 1 ? n : DEFAULT_PARK_HOLD_POLL_MS;
}
// Held-park back-off (cpu-profile-1114 fix 1): each snapshot is a whole process-table query (Windows: a powershell CIM
// spawn). A hold snapshots every parkHoldPollMs for its first parkHoldSlowAfterMs, then every parkHoldSlowPollMs (default
// 4 x poll = 60 s); the poll ticks between are a pid liveness check only (Runner._heldTickCheap).
export const DEFAULT_PARK_HOLD_SLOW_AFTER_MS = 60_000;
// idea-1408: a running turn whose in-flight shell tool is a git push, git merge, or gh pr create|merge is exposed in
// /health `critical` (separate from heldIds/heldWork) so restart-runtime can grant a short bounded grace instead of cutting
// mid-push. Bounded by this cap so a hung tool call can never hold the grace forever.
export const DEFAULT_CRITICAL_TOOL_HOLD_MAX_MS = 15 * 60 * 1000;
const CRITICAL_TOOL_TERMINAL = new Set(['completed', 'failed', 'cancelled', 'canceled', 'error']);
const CRITICAL_TOOL_CLEAR = new Set(['turn_done', 'error', 'cancel', 'exit', 'archive', 'unarchive', 'parked']);
const QUOTED_OR_WORD = String.raw`(?:"[^"]*"|'[^']*'|\S+)`;
const CMD_PREFIX = String.raw`(?:^|&&|\|\||;)\s*(?:(?:then|do|else|exec|command|time|env)\s+|nice(?:\s+(?:-n\s*-?\d+|--adjustment=-?\d+|-\d+))?\s+|timeout(?:\s+(?:--[a-z-]+(?:=\S+|\s+\S+)|-[a-zA-Z](?:\s+\S+)?))*\s+\d+(?:\.\d+)?[smhd]?\s+|[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S*)\s+)*`;
const GIT_BIN = String.raw`(?:[^\s;&|]*[/\\])?git(?:\.exe)?`;
const GH_BIN = String.raw`(?:[^\s;&|]*[/\\])?gh(?:\.exe)?`;
const GIT_OPTS = String.raw`(?:(?:-(?:C|c)|--(?:git-dir|work-tree|namespace|super-prefix|config-env))\s+${QUOTED_OR_WORD}\s+|--[a-z-]+(?:=${QUOTED_OR_WORD})?\s+|-p\s+)*`;
const GH_OPTS = String.raw`(?:-[A-Za-z]\s+${QUOTED_OR_WORD}\s+|--[a-z-]+(?:=${QUOTED_OR_WORD}|\s+(?!pr(?=$|[\s;&|]))${QUOTED_OR_WORD})?\s+)*`;
const CRITICAL_CMD_PATTERNS = [
  new RegExp(CMD_PREFIX + GIT_BIN + String.raw`\s+` + GIT_OPTS + String.raw`(?:push|merge)(?=$|[\s;&|])`),
  new RegExp(CMD_PREFIX + GH_BIN + String.raw`\s+` + GH_OPTS + String.raw`pr\s+(?:create|merge)(?=$|[\s;&|])`),
];
export function isCriticalDrainCommand(cmd) {
  const raw = String(cmd ?? '');
  const firstLine = raw.split(/\r?\n/, 1)[0];
  if (!firstLine.trim()) return false;
  return CRITICAL_CMD_PATTERNS.some((re) => re.test(firstLine));
}
export function criticalToolCommand(data) {
  if (!data || typeof data !== 'object') return null;
  let cmd = null;
  if (typeof data.command === 'string') cmd = data.command;
  else if (data.input && typeof data.input === 'object') {
    const c = data.input.command ?? data.input.CommandLine ?? data.input.cmd;
    if (typeof c === 'string') cmd = c;
  } else if (data.kind === 'execute' && typeof data.name === 'string') {
    cmd = data.name;
  }
  return cmd && isCriticalDrainCommand(cmd) ? cmd.trim() : null;
}
// An archived agent that is mid-turn gets a cancel; if it has not stopped by then it is killed (session kept).
export const DEFAULT_ARCHIVE_KILL_MS = 10_000;
// Shutdown fold-index save budget (saveFoldIndexSync): logs still unprobed after this are left out of the index.
export const SHUTDOWN_SAVE_BUDGET_MS = 3000;
const RESAVE_ROUNDS = 3;
export function archiveKillFromEnv(env = process.env) {
  const n = Number(env.VS_RUNNER_ARCHIVE_KILL_MS);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_ARCHIVE_KILL_MS;
}
const REVIEW_TIMEOUT_MS = 60 * 60 * 1000;

// idea-2771: Review is a spawn profile on a worker. Require affirmative
// identity, never a title match. Reject conflicting first-class / nested labels.
function reviewWorker(meta) {
  const { role, labels } = identityOf(meta);
  const roles = [role, String(labels.role ?? '').trim().toLowerCase()].filter(Boolean);
  if (!roles.length || roles.some((r) => r !== 'worker' && r !== 'review')) return false;
  const profiles = [meta.profile, labels.profile].map((p) => String(p ?? '').trim()).filter(Boolean);
  const route = /(?:^|\s)role=(\S+)/i.exec(String(labels['vs.route'] ?? ''))?.[1]?.toLowerCase();
  if (route && route !== 'review') return false;
  if (profiles.length) return profiles.every((p) => p.toLowerCase() === 'review' || legacyProfileRole(p)?.role === 'review');
  return route === 'review' || roles.includes('review');
}

// A running turn that has produced no log events for this long is flagged `quiet` and stops counting toward its family
// turn cap (its process keeps running; its next event counts it again). 0 flags immediately (dev/test only).
export const DEFAULT_QUIET_MS = 600000;
export function quietFromEnv(env = process.env) {
  const n = Number(env.VS_RUNNER_QUIET_MS);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_QUIET_MS;
}
// idea-126: what a turn the runner going away cut (a `vs restart` whose idle wait timed out, a crash) is resumed with, so
// the agent finishes its work instead of resuming to idle. Logged as an `input` tagged `resume: true` (not an owner line).
export const CONTINUE_PROMPT = '[VibeSquad runtime] Your previous turn was interrupted by a runtime restart before it finished. Continue where you left off: check what was already done before redoing anything.';
// A worker digest by its (protected) meta: the same test verifyAgent uses for the digest caller shape.
export function isDigestMeta(meta) {
  const { profile, labels } = identityOf(meta ?? {});
  return isDigestProfileLabel(profile) && !!String(labels?.digestFor ?? '').trim();
}
export function providerFamily(provider) {
  const id = PROVIDER_ALIASES[provider] ?? provider;
  return PROVIDERS[providerOfRouteName(String(id))]?.family ?? 'other';
}

// Project raw folded usage through the shared context-window resolver so runner and roster agree without baking registry defaults into fold-index.json.
function projectUsage(u) {
  if (!u || typeof u !== 'object') return u;
  const contextMax = resolveUsageContextMax(u);
  if (contextMax !== null) return u.contextMax === contextMax ? u : { ...u, contextMax };
  // Preserve explicit non-positive contextMax (e.g. 0) so HTTP toAgent() stays suppressed instead of falling back.
  return u;
}

// The status record of a fold state (no liveness: status() adds that).
function foldRecord(id, st) {
  // Match agentCallerRecord even if a later config change replaced plan mode.
  const restricted = restrictedSpawnMeta(st.created.meta) || restrictedSpawnMeta(st.meta);
  const cp = st.chainProvenance;
  const chainProvenance = cp ? {
    createdRespawnOf: cp.createdRespawnOf ?? null,
    respawnOfMalformed: cp.respawnOfMalformed === true,
    respawnOfMutated: cp.respawnOfMutated === true,
    createdRespawnedAs: cp.createdRespawnedAs === true,
    respawnedAsMutated: cp.respawnedAsMutated === true,
    targetStampSeen: cp.targetStampSeen === true,
  } : undefined;
  return { ...resolveFoldWake(id, st, restricted), ...(restricted ? { readOnlySpawn: true } : {}), id, provider: st.created.provider, model: st.meta.model ?? st.created.model, cwd: st.created.cwd, meta: { ...st.meta }, turns: st.turns ?? 0, usage: projectUsage(st.usage), lastSeq: st.lastSeq, createdAt: st.created.ts, updatedAt: st.lastTs, ...(st.offered ? { offered: st.offered } : {}), ...(typeof st.sessionId === 'string' && st.sessionId ? { sessionId: st.sessionId } : {}), ...(typeof st.compactSupported === 'boolean' ? { compactSupported: st.compactSupported } : {}), archivedAt: st.archivedAt, exit: st.exit, ...(st.status === 'queued' ? { queued: { ahead: st.ahead ?? 0 } } : {}), openTool: oldestOpenTool(st.tools), ...(chainProvenance ? { chainProvenance } : {}) };
}

// idea-1144: watch-open errors that are transient (inotify instance/watch budget exhausted): retried with a capped backoff.
const ROSTER_WATCH_TRANSIENT = new Set(['EMFILE', 'ENOSPC']);
const ROSTER_WATCH_BACKOFF_MAX_MS = 60_000;
// How often the roster-watch guard stats the agents dir (idea-594). One async stat per tick, unref'd; see _ensureRosterWatchGuard.
const DEFAULT_ROSTER_WATCH_GUARD_MS = 5000;

const DEFAULT_CAP_POLL_INTERVAL_MS = 10 * 60_000;
function capPollIntervalFromEnv(env = process.env) {
  const n = Number(String(env.VS_CAP_REFRESH_POLL_MS ?? '').trim());
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_CAP_POLL_INTERVAL_MS;
}
function usageTablePools(provider, usageProvider) {
  const pools = new Set([provider]);
  for (const key of Object.values(usageProvider?.usageTable?.pools ?? {})) {
    pools.add(poolOfKey(String(key).toLowerCase()) || key);
  }
  return pools;
}

const parkedRulesField = (handle) => ({
  ...(typeof handle?.rulesPending === 'boolean' ? { resendRules: handle.rulesPending } : {}),
  ...(handle?.primerPending === true ? { resendPrimer: true } : {}),
});

export class Runner {
  #inputReceipts = new Map();

  // limitsFile: where limit-window records go (default: limits.jsonl next to the agents dir, i.e. the runner home).
  // pollAgy: after antigravity-cli turns, poll `agy -p /usage` (ACP carries no quota); only the real server turns it on.
  // codexUsage: local rollout polling options. Only the real server enables it by default.
  // hubLane: (team) -> the Squad's hub lane id (its Overlord's lane). Default: the lane whose id is the team id, the
  // registry rule when no lane is flagged hub (server/lane-pure.mjs isHubLane); the real server reads teams.json.
  // drainFile: where the restart drain is mirrored for the claude PreToolUse hook (runner/drain-hook.mjs); the real server
  // passes <runner home>/drain.json. Null (tests): the drain lives in memory only and no hook is installed.
  constructor({ dir, worktreeRunLockDir = dir, drainFile = null, adapters = defaultAdapters({ promptsDir: path.join(path.dirname(dir), 'prompts'), drainFile }), maxLive = maxLiveFromEnv(), turnCaps = turnCapsFromEnv(), parkGraceMs = parkGraceFromEnv(), archiveKillMs = archiveKillFromEnv(), quietMs = quietFromEnv(), limitsFile = path.join(path.dirname(dir), 'limits.jsonl'), pollAgy = false, agyUsage, codexUsage = null, capPollIntervalMs = capPollIntervalFromEnv(), now = Date.now, queueMaxAgeMs = queueMaxAgeFromEnv(), parkHoldMaxMs = parkHoldMaxFromEnv(), parkHoldYieldMs = parkHoldYieldFromEnv(), parkHoldPollMs = parkHoldPollFromEnv(), parkHoldSlowAfterMs = DEFAULT_PARK_HOLD_SLOW_AFTER_MS, parkHoldSlowPollMs = 4 * parkHoldPollMs, criticalToolHoldMaxMs = DEFAULT_CRITICAL_TOOL_HOLD_MAX_MS, swapInFlightMaxMs = DEFAULT_SWAP_IN_FLIGHT_MAX_MS, bgProbe, pidAlive, killPid = killPidTree, reaper = null, reapDelayMs = 3000, onReap = null, teamLog = null, hubLane = (team) => team, digestReserve = digestReserveFromEnv(), foldIndexFile = null, rosterWatchGuardMs = DEFAULT_ROSTER_WATCH_GUARD_MS, detachedProbe = null, detachedFile = null, detachedScanMs = 15_000, onDetached = null, bgWakeRetryMs = 10_000 }) {
    // The runner may be launched with --home independent of VIBESQUAD_HOME.
    this.budgetHome = path.basename(path.dirname(dir)) === 'runner' ? path.dirname(path.dirname(dir)) : undefined;
    this.store = new LogStore(dir);
    this.worktreeRunLockDir = worktreeRunLockDir;
    this.bgWakeRetryMs = bgWakeRetryMs; // a forced park's wake retries a busy worktree-run lock this long (_forcedWake)
    this._bgWakeTimers = new Map(); // id -> retry timer for a forced park's bg-wake (idea-3532)
    this._bgWakeGen = new Map(); // id -> own generation counter for forced-park wakes so archive() never breaks _startGen/reap
    this._tokenAt = new Map(); // id -> when its token was minted: nothing older can carry it (the reap's lower bound)
    this._startGen = new Map(); // id -> how many processes this runner started for it (idea-1140 review L2: a reap armed before a restart of the agent never fires)
    this._workerTmpById = new Map(); // id -> per-run worker temp dir (idea-1842), removed on exit/archive after reap
    this._workerTmpRootById = new Map(); // id -> expected temp root at creation time
    this.tokensById = new Map(); // id -> per-agent token, memory only (see agentEnv / verifyAgent); minted once per id per runner lifetime
    this.store.secrets = () => this.tokensById.values(); // every append (and SSE tail) is scrubbed of every live token
    // @Dra M3b fix2 H1: archived mock seats whose log was scrubbed (scrubSeatTranscript): later appends are scrubbed at write time.
    // Memory only, accepted residual: after a runner restart an archived seat is not re-sealed, so an unarchive+resume of it
    // (nothing in the product does that; a seat is one turn then archived) would append unscrubbed text. The log already on
    // disk stays scrubbed, and the live-read stubs (runner/server.mjs, server/runner-api.mjs) key off the labels, not this set.
    this._sealedSeats = new Set();
    this.store.transform = (id, ev) => {
      const row = this._sealedSeats.has(id) ? redactSeatEvent(ev) : ev;
      return stampWakeEvent(id, row, key => {
        const f = this._fold(key);
        if (!f) return null;
        const restricted = restrictedSpawnMeta(f.created?.meta) || restrictedSpawnMeta(f.meta);
        return { wake: resolveFoldWake(key, f, restricted) };
      });
    };
    this.hubLane = hubLane;
    this.folds = new Map(); // id -> log-derived status (no liveness), valid while the log file's size + mtime are unchanged
    // Roster scans (statusAll*, laneHasLiveLead) skip the per-log stat for ids in _foldClean (idea-233: ~4133 stats a pass).
    // An id is clean only while a watch on the agents dir is up and no change was seen since its fold was stat-validated;
    // every append through this store, a watch event for its file, a nameless event (overflow) or a watch error drops it.
    this.rosterWatchFactory = (dir, onChange) => fsWatch(dir, { persistent: false }, onChange);
    this.rosterWatchStat = (dir) => fspStat(dir, { bigint: true }); // overridable in tests (idea-594); bigint: 64-bit NTFS ino is exact
    this._rosterWatch = null;
    this._rosterWatchFailed = false;
    // idea-594: a cheap unref'd guard that stats the agents dir every rosterWatchGuardMs and closes the watcher when the
    // dir is deleted under it (fs.watch on a removed dir spins libuv in kernel mode on Windows and never fires 'error',
    // idea-571/590) or its identity changed, then reopens it when the dir exists again. A self-rescheduling setTimeout
    // keeps at most one tick in flight, so a stale stat can never act on a dir that was removed meanwhile.
    this._rosterWatchGuard = null; // the guard setTimeout (null when not scheduled); stopped by closeRosterWatch/shutdown
    this._rosterWatchGuardMs = rosterWatchGuardMs;
    this._rosterWatchGuardGen = 0; // bumped on every guard stop; an in-flight tick bails when it changes (H1/M1)
    this._rosterWatchIdentity = null; // `${ino}:${birthtimeNs}` (bigint; ns because ms collides on ino reuse) of the watched dir, captured when the watch opens
    this._rosterWatchBackoff = 0; // consecutive transient (EMFILE/ENOSPC) failures: scales the guard retry delay (idea-1144)
    this._rosterWatchRetryAt = 0; // epoch ms before which _ensureRosterWatch will not retry the open
    this._rosterWatchReopen = false; // a reopen is pending: the guard closed the watch (missing/replaced dir) and reopens once it returns
    this._foldClean = new Set();
    this.store.onWrite = (id) => this._foldClean.delete(id); // not onAppend: that set is the SSE subscribers
    this.limits = new LimitStore(limitsFile);
    this._now = now;
    this.capPollIntervalMs = capPollIntervalMs;
    this._capPollTimers = new Map();
    this._usagePollPools = new Map(pollAgy ? usageTableProviders.map(([provider, usageProvider]) => [
      provider,
      usageTablePools(provider, usageProvider),
    ]) : []);
    // idea-701: the default poller runs `agy -p /usage` in an isolated HOME, so it needs no busy guard; an injected run (tests) keeps the idea-349 guard.
    this._usagePolls = new Map(pollAgy ? usageTableProviders.map(([provider, usageProvider]) => [
      provider,
      createAgyUsagePoller({
        store: this.limits,
        usageProvider,
        ...agyPollConfigFromEnv(),
        now,
        ...(agyUsage ? { run: agyUsage, canRun: () => !this._agyBusy(provider) } : {}),
      }),
    ]) : []);
    this._pollCodex = codexUsage ? createCodexUsagePoller({ ...codexUsage, limitStore: this.limits, watch: true }) : null;
    this.adapters = adapters;
    this.maxLive = maxLive;
    this.turnCaps = familyTurnCaps(turnCaps);
    this.parkGraceMs = parkGraceMs;
    this.parkHoldMaxMs = parkHoldMaxMs;
    this.parkHoldYieldMs = parkHoldYieldMs;
    this.parkHoldPollMs = parkHoldPollMs;
    this.parkHoldSlowAfterMs = parkHoldSlowAfterMs;
    this.parkHoldSlowPollMs = Math.max(parkHoldPollMs, parkHoldSlowPollMs);
    this.criticalToolHoldMaxMs = Number.isFinite(criticalToolHoldMaxMs) && criticalToolHoldMaxMs >= 0 ? criticalToolHoldMaxMs : DEFAULT_CRITICAL_TOOL_HOLD_MAX_MS;
    this.swapInFlightMaxMs = Number.isFinite(swapInFlightMaxMs) && swapInFlightMaxMs >= 0 ? swapInFlightMaxMs : DEFAULT_SWAP_IN_FLIGHT_MAX_MS;
    this.bgProbe = bgProbe === undefined ? createBackgroundProbe() : bgProbe; // (pid) -> Promise<[{ pid, name, cmd }]>: background shells under an agent's CLI; null = no hold
    // (pid) -> bool: the held reality check (heldIds). Real pids only: a test that fakes the probe's pids fakes this too, or
    // gets no check (its fake pids are not real processes).
    this.pidAlive = pidAlive !== undefined ? pidAlive : (bgProbe === undefined ? defaultPidAlive : null);
    this.killPid = killPid; // (pid) -> tree kill of one background shell (stopBackground): taskkill /pid <pid> /T /F on Windows
    this.archiveKillMs = archiveKillMs;
    // idea-515 (Z1): (job) -> Promise<{ reaped, skipped, error? }> (runner/reap.mjs createDevServerReaper); null = off (tests,
    // unsupported hosts). Run reapDelayMs after a WORKER's process ends (park, archive stop, exit) so the tree kill has landed;
    // onReap(report) gets what was reaped/skipped (runner.log line + team-log metric in runner/server.mjs).
    this.reaper = reaper;
    this.reapDelayMs = reapDelayMs;
    this.onReap = onReap;
    this.teamLog = teamLog;
    this.queueMaxAgeMs = queueMaxAgeMs; // recoverQueued ignores inputs queued longer ago than this (0 = no bound)
    this.quietMs = quietMs;
    this._quietSweep = setInterval(() => this._sweepQuiet(), Math.max(25, Math.min(this.quietMs, 1000)));
    this._quietSweep.unref?.(); // never keeps the process alive (tests exit without clearing it)
    this.queue = []; // FIFO of jobs waiting for a turn slot or a live-process slot: { id, family, needsTurn, run, ahead }
    this.live = new Map(); // id -> { handle, status, ... } for agents running in THIS process only
    this._ownerOrder = new Map(); // id -> { seq, latestStopSeq, latestResumeSeq, lastClear } (seeded from durable labels)
    this.overCapOwner = new Map(); // family -> count of owner turns currently running OVER that family's turn cap (released on turn end)
    this.digestReserve = digestReserve;
    this.overCapDigest = new Map(); // family -> count of digest turns currently running over that family's turn cap (idea-203)
    this.drainFile = drainFile;
    this._drain = null; // { since, until, reason } while a `vs restart` drains (see setDrain); memory only, so a runner start clears it
    this._drainTimer = null;
    this._reqDrain = null; // { id, tip, since, until, reason } while a restart request is open (see setRequestDrain); memory only too
    this._reqDrainTimer = null;
    this._restartGate = null; // idea-870: { until } while the VS server holds the restart gate (POST /restart-gate); new turns queue
    this._restartGateTimer = null;
    this._removeDrainFile(); // a drain file a crashed runner left behind
    // idea-697: detached background work (runner/detached.mjs): work an agent's tool call started that left its CLI's tree at
    // once (`nohup x &`, setsid). detachedProbe null (tests, non-Linux) = off. While a drain is open it is scanned every
    // detachedScanMs: work started after the drain began is refused (killed, the agent told), and what is left is kept in
    // detachedFile (<runner home>/detached.json), which the NEXT runner reaps after its boot grace (reapBootLedger).
    this.detachedProbe = detachedProbe;
    this.detachedFile = detachedFile;
    this.detachedScanMs = detachedScanMs;
    this.onDetached = onDetached; // (report) -> runner.log line + team-log metric (runner/server.mjs detachedReporter)
    this.detached = []; // the last scan's detached work (what the ledger holds)
    this._detachedTimer = null;
    this._detachedScan = null; // the scan in flight (scans never overlap)
    this._detachedSeen = new Set(); // roots already reported (a drain scan reports each root once)
    this._ledgerWritten = false;
    this._bootLedger = detachedProbe ? readDetachedLedger(detachedFile) : []; // the previous lifetime's ledger, read before any scan of ours rewrites it
    this._bootReapTimer = null;
    // Persisted boot fold (runner/fold-index.mjs): the real server passes <runner home>/fold-index.json; null (tests) = none.
    this.foldIndexFile = foldIndexFile;
    this._foldSeed = null; // id -> saved entry, only during recoverQueued's boot pass
    this._foldPins = new Map(); // id -> { offset, headLen, head, tail }: probes of the last loaded/saved entry, reused while the offset holds
    this.foldIndexStats = null; // the boot pass's index counts, for the {boot:...} line
    // Where the boot's fold phase (prefoldCold + recoverQueued) spent its ms (idea-337), for the {boot:...} line's bootFoldMs (and /health): prefold,
    // load (the index read; 0 when prefold handed it over), pass (folding every log: of it, stat, seed = validating a saved
    // entry, read = reading + folding log bytes), tokens (mintBootTokens), plans (the unstarted-turn scan), admit. Floats.
    this.bootFoldMs = null;
    this._prefoldMs = 0;
    this._uncreated = new Map(); // id -> stamp of a log with no created event: folded once per stamp, not on every _fold (idea-340)
    this._passMs = null; // = bootFoldMs during recoverQueued's pass only (_fold adds stat/seed/read to it)
    this._coldSeed = null; // prefoldCold's index read + worker-folded entries, taken by the next _loadFoldIndex
    this._coldAbort = null; // AbortController of an in-flight prefoldCold: shutdown() terminates its workers
    this.refoldSliceBytes = 1 << 20; // a settled racy log is refolded in slices of this size, yielding between them (_refoldSettled)
    this.resaveDelayMs = RACY_MS + 1500; // saveFoldIndex re-runs this long after a save that left racy entries (their logs may settle)
    this._resaveTimer = null;
    this._syncCapRefreshTimers();
  }

  _limitsHome() {
    const parent = path.dirname(this.limits.file);
    return path.basename(parent) === 'runner' ? path.dirname(parent) : this.budgetHome;
  }

  _cappedUsagePollProviders() {
    const home = this._limitsHome();
    if (!home) return new Set();
    const caps = quotaWindowCaps(liveQuotaUsage({ home, now: this._now() }));
    const cappedFamilies = new Set(caps.map((c) => c.family));
    const out = new Set();
    for (const [provider, pools] of this._usagePollPools) {
      for (const p of pools) {
        if (cappedFamilies.has(p)) { out.add(provider); break; }
      }
    }
    return out;
  }

  _syncCapRefreshTimers() {
    if (!this._usagePolls.size || this._shutDown) return;
    const capped = this._cappedUsagePollProviders();
    for (const provider of this._usagePolls.keys()) {
      const existing = this._capPollTimers.get(provider);
      if (capped.has(provider)) {
        if (!existing) {
          const timer = setInterval(() => { this._runCapRefreshTick(provider); }, this.capPollIntervalMs);
          timer.unref?.();
          this._capPollTimers.set(provider, timer);
        }
      } else if (existing) {
        clearInterval(existing);
        this._capPollTimers.delete(provider);
      }
    }
  }

  async _runCapRefreshTick(provider) {
    if (this._shutDown) return;
    const poll = this._usagePolls.get(provider);
    if (!poll) return;
    if (!this._cappedUsagePollProviders().has(provider)) {
      this._syncCapRefreshTimers();
      return;
    }
    if (poll.busy?.()) return;
    await this._triggerUsagePoll(provider, null, { force: true });
  }

  _triggerUsagePoll(provider, agentId, opts) {
    const poll = this._usagePolls.get(provider);
    if (!poll) return Promise.resolve([]);
    return Promise.resolve(poll(agentId, opts)).finally(() => {
      this._syncCapRefreshTimers();
    });
  }

  /** Triggers an immediate usage poll for `pool` (or all polled providers when omitted). */
  async refreshUsage({ pool } = {}) {
    let providers = [...this._usagePolls.keys()];
    if (pool) {
      const norm = normalizeProviderFamily(pool) || String(pool).trim().toLowerCase();
      providers = providers.filter((p) => this._usagePollPools.get(p)?.has(norm));
      if (!providers.length) throw new Error(`no usage poller for pool "${pool}"`);
    }
    const records = [];
    for (const provider of providers) {
      const added = await this._triggerUsagePoll(provider, null, { force: true });
      records.push(...added);
    }
    return { ok: true, providers, records };
  }

  // ---- Restart gate (idea-870) ----
  // The VS server's owner/RR1 runner restart checks idle and then hard-kills the runner; a turn starting between the two was
  // cut. runner/server.mjs POST /restart-gate checks idle and closes this gate in one synchronous step: from then on a job
  // that needs a NEW turn queues (_fits), and recoverQueued replays it on the next runner. A turn already open is never
  // touched. TTL-bound (a server that dies before its kill cannot leave the runner gated); DELETE /restart-gate reopens it.
  setRestartGate(ttlMs) {
    const ttl = Math.min(120_000, Math.max(1000, Number(ttlMs) || 30_000));
    this._restartGate = { until: Date.now() + ttl };
    clearTimeout(this._restartGateTimer);
    this._restartGateTimer = setTimeout(() => this.clearRestartGate(), ttl);
    this._restartGateTimer.unref?.();
    return this._restartGate;
  }

  clearRestartGate() {
    const was = this._restartGate !== null;
    clearTimeout(this._restartGateTimer);
    this._restartGateTimer = null;
    this._restartGate = null;
    if (was) this._pump();
    return was;
  }

  /** { until } while the restart gate is closed (unexpired), else null. Checks expiry lazily like drainState(). */
  restartGateState() {
    if (this._restartGate && Date.now() >= this._restartGate.until) this.clearRestartGate();
    return this._restartGate;
  }

  // ---- Restart drain (ideas 198 + 186) ----
  // While `vs restart` waits for running:0 + held:0 (scripts/restart-runtime.mjs sets this over the admin-only POST /drain),
  // NEW background work is refused machine-wide: claude agents' run_in_background Bash/PowerShell is blocked in-turn by the
  // drain hook (adapters/claude.mjs, drain-hook.mjs), and for every provider a park hold whose background shells were all
  // started after the drain began is refused at turn end (the agent is parked, the work stopped, and its next input says
  // why). Work that predates the drain keeps holding as before. Expires on its own after ttlMs (a crashed restart cannot
  // leave the runner draining) and never survives a runner start.
  setDrain({ ttlMs, reason = '' } = {}) {
    const ttl = drainTtl(ttlMs);
    const now = Date.now();
    const since = this._restartDrain()?.since ?? now; // a refresh extends the drain; work started since the first set is still new
    this._drain = { since, until: now + ttl, reason: String(reason ?? '').slice(0, 200) };
    clearTimeout(this._drainTimer);
    this._drainTimer = setTimeout(() => this.clearDrain(), ttl);
    this._drainTimer.unref?.();
    this._writeDrainFile();
    this._armDetachedScan();
    return this.drainState();
  }

  /** Ends a `vs restart` drain (an open restart request's drain stays). True when one was active (an expired one counts as already ended). */
  clearDrain() {
    const was = this._drain !== null && Date.now() < this._drain.until;
    clearTimeout(this._drainTimer);
    this._drainTimer = null;
    this._drain = null;
    this._writeDrainFile();
    if (!this._reqDrain) this._disarmDetachedScan();
    return was;
  }

  // idea-476 (1): an open server-side restart request (server/restart-request.mjs, idea-347) drains too, from the moment its
  // drain asks go out, not only once `vs restart` itself runs: NEW background shells are refused (claude: the drain hook
  // in-turn; every provider: _drainRefusesHold at turn end), foreground work and work already running are untouched. The
  // VS server's request loop sets it over the admin-only POST /drain/request each tick with a short TTL (a dead server
  // stops refreshing and it lapses) and ends it on DELETE when the request finishes. Kept apart from setDrain's: the
  // restart script's DELETE /drain ends its own drain only, never the request's.
  setRequestDrain({ id, tip = '', ttlMs, reason = '' } = {}) {
    const rid = String(id ?? '').trim();
    if (!REQUEST_DRAIN_ID_RE.test(rid)) throw Object.assign(new Error('id must be a restart request id (rr-...)'), { status: 400 });
    const ttl = drainTtl(ttlMs);
    const now = Date.now();
    const prev = this._requestDrainState();
    const since = prev?.id === rid ? prev.since : now; // a refresh of the same request keeps its window
    this._reqDrain = { id: rid, tip: String(tip ?? '').slice(0, 64), since, until: now + ttl, reason: String(reason ?? '').slice(0, 200) };
    clearTimeout(this._reqDrainTimer);
    this._reqDrainTimer = setTimeout(() => this.clearRequestDrain({ id: rid }), ttl);
    this._reqDrainTimer.unref?.();
    this._writeDrainFile();
    this._armDetachedScan();
    return this.drainState();
  }

  /** Ends the restart request's drain; with `id`, only that request's; with no `id`, only an id-less legacy drain. True when one was active and ended. */
  clearRequestDrain({ id = null } = {}) {
    const cur = this._reqDrain;
    if (!cur) return false;
    const target = typeof id === 'string' && id.trim() ? id.trim() : null;
    if (target ? cur.id !== target : Boolean(cur.id)) return false;
    const was = Date.now() < cur.until;
    clearTimeout(this._reqDrainTimer);
    this._reqDrainTimer = null;
    this._reqDrain = null;
    this._writeDrainFile();
    if (!this._drain) this._disarmDetachedScan();
    return was;
  }

  _restartDrain() {
    if (this._drain && Date.now() >= this._drain.until) this.clearDrain();
    return this._drain;
  }

  _requestDrainState() {
    if (this._reqDrain && Date.now() >= this._reqDrain.until) this.clearRequestDrain({ id: this._reqDrain.id || null });
    return this._reqDrain;
  }

  /**
   * { since, until, reason, kind } while draining, else null. kind 'restart' while `vs restart` itself drains (it wins the
   * reason), 'request' while only a restart request is open (plus request: { id, tip }). Two drains: the earlier `since`
   * (work started after either began is new) and the later `until`. Expiry is checked here too, not only by the timers.
   */
  drainState() {
    const r = this._restartDrain();
    const q = this._requestDrainState();
    if (!r && !q) return null;
    const request = q ? { request: { id: q.id, tip: q.tip } } : {};
    if (r) return { since: q ? Math.min(r.since, q.since) : r.since, until: q ? Math.max(r.until, q.until) : r.until, reason: r.reason, kind: 'restart', ...request };
    return { since: q.since, until: q.until, reason: q.reason, kind: 'request', ...request };
  }

  // The hook's mirror of drainState(): rewritten on every change, removed once neither drain is active.
  _writeDrainFile() {
    if (!this.drainFile) return;
    const d = (this._drain || this._reqDrain) ? this.drainState() : null;
    if (!d) { this._removeDrainFile(); return; }
    try {
      mkdirSync(path.dirname(this.drainFile), { recursive: true });
      const tmp = `${this.drainFile}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(d));
      renameSync(tmp, this.drainFile); // the hook never reads a half-written file
    } catch (err) { console.error('drain file write failed', err); } // the runner-side refusal still applies
  }

  _removeDrainFile() {
    if (!this.drainFile) return;
    try { rmSync(this.drainFile, { force: true }); } catch { /* the hook checks `until` itself */ }
  }

  // A hold the drain refuses: every background shell was started after the drain began. A shell without a start time
  // (macOS ps; Linux ps carries etimes since idea-697) is treated as older work and keeps holding: the drain never stops what it cannot date.
  _drainRefusesHold(work) {
    const d = this.drainState();
    return !!d && work.length > 0 && work.every((w) => Number.isFinite(w.createdMs) && w.createdMs >= d.since);
  }

  // ---- Detached background work (idea-697, runner/detached.mjs) ----
  _armDetachedScan() {
    if (!this.detachedProbe || this._shutDown || this._detachedTimer) return;
    this._detachedTimer = setInterval(() => this._detachedTick(), this.detachedScanMs);
    this._detachedTimer.unref?.();
    this._detachedTick();
  }

  _disarmDetachedScan() {
    clearInterval(this._detachedTimer);
    this._detachedTimer = null;
  }

  _detachedTick() {
    if (!this.drainState()) { this._disarmDetachedScan(); return; }
    this.scanDetached({ why: 'drain' }).catch((err) => console.error('detached scan failed', err));
  }

  _liveCliPids() { return [...this.live.values()].map((e) => e.handle?.pid).filter((p) => Number.isInteger(p) && p > 0); }

  _teamLane(id) {
    const e = this.live.get(id);
    if (e) return { team: e.team ?? null, lane: e.lane ?? null };
    try { const m = this._fold(id)?.meta ?? {}; return { team: m.team ?? m.labels?.team ?? null, lane: m.lane ?? m.labels?.lane ?? null }; } catch { return { team: null, lane: null }; }
  }

  _reportDetached(rep) { try { this.onDetached?.(rep); } catch { /* reporting is best effort */ } }

  /**
   * One scan for detached work of this lifetime's agents (outside every live CLI tree, carrying a current token). why 'drain':
   * work started after the drain began is refused like a new hold (_drainRefusesHold): killed, logged as park-drain-refused
   * (drain.detached) and the agent told on its next input. ps dates to the second, so only work started 1 s or more after
   * the drain began is refused: what may predate the drain keeps running. Everything still running goes to the ledger.
   * Scans never overlap (a second caller shares the one in flight). Resolves { why, found, refused, skipped } or null (off).
   */
  async scanDetached({ why = 'drain' } = {}) {
    if (!this.detachedProbe) return null;
    if (this._detachedScan) return this._detachedScan;
    const doScan = async () => {
      const startDrain = why === 'drain' && !this._shutDown ? this.drainState() : null;
      const sameDrain = (a, b) => {
        if (!a || !b) return false;
        if (a.kind === 'restart' || b.kind === 'restart') return a.kind === 'restart' && b.kind === 'restart';
        return Boolean(a.request?.id && b.request?.id && a.request.id === b.request.id);
      };
      const agents = new Map();
      let since = Infinity;
      for (const [id, tok] of this.tokensById) { agents.set(sha256(tok), id); since = Math.min(since, this._tokenAt.get(id) ?? 0); }
      if (!agents.size) return { why, found: [], refused: [], skipped: [] };
      const rawFound = await this.detachedProbe.scan({ agents, cliPids: this._liveCliPids(), protectedPids: [process.pid, process.ppid], selfPid: process.pid, since: Number.isFinite(since) ? since : 0 });
      const found = Array.isArray(rawFound) ? rawFound.map((w) => (w && typeof w.cmd === 'string' ? { ...w, cmd: maskCommandSecrets(w.cmd) } : w)) : [];
      const d = why === 'drain' && !this._shutDown ? this.drainState() : null;
      const drainActive = Boolean(d && startDrain && sameDrain(startDrain, d));
      const late = drainActive ? found.filter((w) => Number.isFinite(w.createdMs) && w.createdMs >= d.since + 1000) : [];
      let refused = [];
      let skipped = [];
      if (late.length && sameDrain(d, this.drainState())) ({ killed: refused, skipped } = await this.detachedProbe.kill(late));
      const reportDrain = refused.length || drainActive ? d : null;
      for (const e of refused) this._noticeDetachedRefused(e, reportDrain);
      const keep = found.filter((w) => !refused.includes(w));
      this.detached = keep;
      try { await writeDetachedLedger(this.detachedFile, keep); this._ledgerWritten = true; } catch (err) { console.error('detached ledger write failed', err); }
      const fresh = keep.filter((w) => !this._detachedSeen.has(`${w.root}:${w.createdMs}`));
      for (const w of fresh) this._detachedSeen.add(`${w.root}:${w.createdMs}`);
      const tag = (w) => ({ ...w, ...this._teamLane(w.agentId) });
      if (refused.length || skipped.length || fresh.length) this._reportDetached({ why, refused: refused.map(tag), found: fresh.map(tag), skipped, ...(reportDrain ? { drain: reportDrain } : {}) });
      return { why, found: keep, refused, skipped };
    };
    let start;
    const run = new Promise((resolve, reject) => { start = () => doScan().then(resolve, reject); });
    this._detachedScan = run;
    start();
    try { return await run; } finally { if (this._detachedScan === run) this._detachedScan = null; }
  }

  // A refused detached launch: the log keeps it (the parked path's notice reads park-drain-refused from the fold), and a live
  // agent carries the notice on its entry for its next input (as bgStopNotice), the same way a stopped hold is told.
  _noticeDetachedRefused(e, d) {
    const work = [{ pid: e.root, name: 'detached', cmd: typeof e.cmd === 'string' ? maskCommandSecrets(e.cmd) : e.cmd, createdMs: e.createdMs }];
    const drain = { ...d, detached: true };
    try { this.store.append(e.agentId, 'park-drain-refused', { work, drain }); } catch { /* log gone */ }
    const live = this.live.get(e.agentId);
    if (live) { const t = drainNoticeText(drain, work); live.bgStopNotice = live.bgStopNotice ? `${live.bgStopNotice}\n\n${t}` : t; }
  }

  /** Right before a /shutdown: one last scan into the ledger (no refusal), bounded by timeoutMs. Never rejects. */
  recordDetached(timeoutMs = 5000) {
    if (!this.detachedProbe || this._shutDown) return Promise.resolve(null);
    let t;
    const cap = new Promise((resolve) => { t = setTimeout(() => resolve(null), timeoutMs); t.unref?.(); });
    return Promise.race([this.scanDetached({ why: 'shutdown' }).catch(() => null), cap]).finally(() => clearTimeout(t));
  }

  /** Boot: reap the previous lifetime's ledger reapBootLedger(), graceMs from now (runner/server.mjs, after listen). */
  armBootReap(graceMs) {
    if (!this.detachedProbe || this._shutDown) return;
    clearTimeout(this._bootReapTimer);
    this._bootReapTimer = setTimeout(() => { this._bootReapTimer = null; this.reapBootLedger().catch((err) => console.error('detached boot reap failed', err)); }, graceMs);
    this._bootReapTimer.unref?.();
  }

  /**
   * The orphan rule for a restart: the previous runner's ledger entries still provably that work (same root pid, same start
   * time, env still that agent id + token sha) are tree-killed; anything else outside every live CLI tree that carries one
   * of this store's agent ids but no current token is logged as `left`, never killed. Once per boot.
   */
  async reapBootLedger() {
    const ledger = this._bootLedger ?? [];
    this._bootLedger = null;
    if (!this.detachedProbe || this._shutDown) return null;
    const currentShas = new Set([...this.tokensById.values()].map((t) => sha256(t)));
    let knownIds = null;
    try { knownIds = new Set(this.store.ids()); } catch { /* unknown: any agent id counts */ }
    const res = await this.detachedProbe.reapLedger({ ledger, cliPids: this._liveCliPids(), protectedPids: [process.pid, process.ppid], selfPid: process.pid, currentShas, knownIds });
    if (!this._ledgerWritten) { try { await writeDetachedLedger(this.detachedFile, []); } catch { /* the next boot re-verifies it */ } }
    const tag = (w) => ({ ...w, ...this._teamLane(w.agentId) });
    if (res.reaped.length || res.skipped.length || res.left.length) this._reportDetached({ why: 'boot', reaped: res.reaped.map(tag), skipped: res.skipped, left: res.left.map(tag) });
    return res;
  }

  create({ provider, model, cwd, prompt, systemPrompt, meta = {}, serverPing, senderId, ...source }) {
    if (!this.adapters[provider]) throw new Error(`unknown provider "${provider}"`);
    requireTextOnlySupport(this.adapters[provider], provider, meta);
    const id = `rn-${randomBytes(6).toString('hex')}`; // rn- prefix: the VS router tells runner ids from Paseo uuids without a lookup
    const cleanMeta = pickMeta(meta);
    if (usesNativeCliEffort(provider) && cleanMeta.thinkingOptionId !== undefined && cleanMeta.thinkingOptionId !== null) {
      const canonEffort = canonicalClaudeEffort(cleanMeta.thinkingOptionId);
      if (canonEffort) cleanMeta.thinkingOptionId = canonEffort;
    }
    // idea-3233: server-side in-flight-Send guard for One Chat swap (vs.swap-if-idle=1 + vs.handoff-from).
    // Checked synchronously before creating the successor so a Send arriving during packet/budget load aborts the swap.
    const swapIfIdle = cleanMeta.labels?.['vs.swap-if-idle'] === '1';
    let swapPredId = null;
    if (swapIfIdle) {
      delete cleanMeta.labels['vs.swap-if-idle'];
      swapPredId = String(cleanMeta.labels?.['vs.handoff-from'] ?? '').trim();
      const pred = swapPredId && this.store.exists(swapPredId) ? this.status(swapPredId) : null;
      const predLive = swapPredId ? this.live.get(swapPredId) : null;
      const denySwap = (msg, code = 'PREDECESSOR_BUSY') => { const e = new Error(msg); e.status = 409; e.code = code; throw e; };
      if (!pred) denySwap("Can't switch: predecessor lead not found.", 'PREDECESSOR_NOT_FOUND');
      if (isRetiredMeta(pred.meta)) denySwap("Can't switch: this lead was already retired.", 'PREDECESSOR_RETIRED');
      if (pred.status === 'running' || pred.status === 'starting' || pred.status === 'queued'
        || (predLive?.inflight ?? 0) > 0 || this.queue.some((j) => j.id === swapPredId)) {
        denySwap("Can't switch while a turn or send is in flight on the current lead.");
      }
      if (pred.status === 'error') denySwap("Can't switch while this lead is in an error state. Get it back to idle first.");
      if (pred.status === 'exited' || pred.archivedAt) denySwap("Can't switch: this lead's session is closed.");
      if ((pred.pendingPermissions?.length ?? 0) > 0 || (predLive?.pendingPermissions?.size ?? 0) > 0) {
        denySwap('Answer the open permission request before switching.');
      }
    }
    // idea-3233: a worker joining after its parent lead retired (or mid-swap) is automatically re-pointed to the live successor.
    if (identityOf(cleanMeta).role === 'worker' && cleanMeta.labels?.['vs.parent']) {
      const parentId = String(cleanMeta.labels['vs.parent']).trim();
      const parentRes = parentId ? this._resolveRetiredLeadTarget(parentId) : null;
      if (parentRes?.targetId) cleanMeta.labels['vs.parent'] = parentRes.targetId;
    }
    let createdWrite = false;
    try {
      this._registerWorktreeRun(() => {
        validateCreate({ model, cwd, meta: cleanMeta });
        cwd = path.resolve(cwd);
        this.tokenFor(id); // minted before anything is logged: the log store redacts it from this agent's first line on
        createdWrite = true;
        this.store.append(id, 'created', { ...wakeRecord(source), provider, model: model ?? null, cwd, meta: cleanMeta, ...(systemPrompt ? { systemPrompt } : {}) }); // kept so a lost resume restores the role prompt
      });
    } catch (err) {
      throw createdWrite ? postCreateFailure(err) : err;
    }
    try {
      return this._createAfterRecord(id, { ...wakeRecord(source), provider, model, cwd, prompt, systemPrompt, meta, serverPing, senderId, swapIfIdle, swapPredId });
    } catch (err) {
      throw postCreateFailure(err);
    }
  }

  // Solid867 M1: everything after the `created` record. A failure here answers 500 (postCreateFailure), never the 4xx a
  // pre-record refusal gets, so the VS server keeps the dispatch's waiver and slot reserved for the agent that may exist.
  _createAfterRecord(id, { provider, model, cwd, prompt, systemPrompt, meta, serverPing, senderId, swapIfIdle, swapPredId, ...source }) {
    if (swapIfIdle && swapPredId) (this._swapInFlight ??= new Map()).set(swapPredId, { successorId: id, startedAt: this._now() });
    const createProvenance = typeof senderId === 'string' && senderId ? { senderId } : {};
    Object.assign(createProvenance, wakeRecord(source));
    if (serverPing === true) createProvenance.serverPing = true;
    if (prompt) this._appendInput(id, prompt, [], {}, createProvenance);
    // Over a cap the agent still exists (its log says queued, N ahead) and starts when its turn comes: never refused.
    const job = {
      ...wakeRecord(source), id, family: providerFamily(provider), needsTurn: !!prompt, kind: 'create', text: prompt, images: [], digest: isDigestMeta(meta), ...(isSlashText(prompt) ? { slash: true } : {}),
      run: () => {
        const cur = this._fold(id)?.meta ?? meta; // a config change while this create sat queued must apply
        const launchModel = cur.model ?? model;
        const launchEffort = Object.hasOwn(cur ?? {}, 'thinkingOptionId') ? cur.thinkingOptionId : (meta?.thinkingOptionId ?? null);
        const attested = attestedModelOf(cur) ?? attestedModelOf(meta);
        const attestedEffort = attestedEffortOf(cur) ?? attestedEffortOf(meta, meta);
        const tierA = isAttestedTierA(cur) || isAttestedTierA(meta);
        if (attested && !attestedModelMatches(attested, launchModel, provider, { attestedEffort, actualEffort: launchEffort, tierA })) {
          const msg = `refused queued launch: model "${launchModel || '(none)'}"${launchEffort ? ` (effort="${launchEffort}")` : ''} does not match server-attested model "${attested}"${attestedEffort ? ` (effort="${attestedEffort}")` : ''}`;
          this.store.append(id, 'error', { message: msg, code: 'ATTESTED_MODEL_MISMATCH' });
          this.store.append(id, 'exit', { code: null, error: msg });
          this._pump();
          return;
        }
        this._requireCwd(cwd); // idea-1198: before _makeRoom, so a doomed create never parks another agent for a slot it cannot use
        this._makeRoom(id, { owner: job.owner === true }); // a coalesced owner send makes the queued create an owner job
        const entry = this._start(id, { provider, model: launchModel, cwd, meta: cur, systemPrompt });
        if (job.text && !entry.killOnStart) { this._noteOverCap(job, entry); this._deliverWithOwnerConfirm(job, entry, job.text, job.images ?? []); } // job.text: a send may have coalesced into the queued create
      },
    };
    this._admit(job);
    return id;
  }

  // The agent's token: minted on first use, then the same for the rest of this runner process (park/resume and every
  // later turn reuse it, so a running `vs` shell keeps working across turns). Never persisted.
  tokenFor(id) {
    let t = this.tokensById.get(id);
    if (!t) { t = randomBytes(32).toString('hex'); this.tokensById.set(id, t); this._tokenAt.set(id, Date.now()); }
    return t;
  }

  // Boot: a token for every agent that may still act (non-exited, non-archived), so agents alive across a runner restart
  // verify from the first request (their shells pick the token up on their next turn's fresh child; see the plan's migration note).
  mintBootTokens() {
    const minted = [];
    for (const id of this.store.ids()) {
      let f = null;
      try { f = this.folds.get(id) ?? this._fold(id); } catch { continue; }
      if (!f?.created || f.exit || f.archivedAt) continue;
      if (!this.tokensById.has(id)) minted.push(id);
      this.tokenFor(id);
    }
    return minted;
  }

  /**
   * The verified caller for (id, token), or null (→ 403). Constant-time token compare, then the agent's folded status
   * (never `live`: a parked agent left `live` seconds after its turn and is still that agent). Refused when the agent is
   * gone (no status, exited, archived), retired (former-* / old-lead / retired role: a former lead keeps its process for a
   * while but no longer speaks for the lane) or flagged orphan. `digest` is the shape spawnWorkerDigest writes.
   * `overlord` = a lead on its Squad's hub lane.
   */
  verifyAgent(id, token) {
    if (typeof id !== 'string' || !id) return null;
    const want = this.tokensById.get(id);
    if (!want || !secretEquals(token, want)) return null;
    return this.agentCallerRecord(id);
  }

  /**
   * Caller scope record derived strictly from runner state (no token check).
   * ONLY for admin-authenticated delivery guards (e.g. redirectGuard on POST /agents/:id/input),
   * never for caller authentication.
   */
  agentCallerRecord(id) {
    if (typeof id !== 'string' || !id) return null;
    let s = null;
    try { s = this.status(id); } catch { return null; }
    if (!s || s.status === 'exited' || s.exit || s.archivedAt) return null;
    const meta = s.meta ?? {};
    const createdMeta = this.folds?.get(id)?.created?.meta; // status() populated the fold.
    if (isRetiredMeta(meta)) return null;
    const { role, lane, team, profile, labels } = identityOf(meta);
    const orphan = String(labels.orphan ?? '').trim().toLowerCase();
    if (orphan === '1' || orphan === 'true') return null; // idea-134: both spellings mark an orphan
    const digestFor = labels.digestFor ? String(labels.digestFor) : null;
    const digest = isDigestProfileLabel(profile) && !!digestFor;
    const overlord = role === 'lead' && !!lane && !!team && this.hubLane(team) === lane;
    const schedule = scheduleOf(meta); // idea-629: a schedule-spawned agent (trusted label, see scheduleOf)
    return { id, role, lane, team, digest, digestFor, status: s.status, overlord, schedule,
      ...callerSpawnFields(meta, s.provider, createdMeta) };
  }

  // A lead that still counts for the lane: created, not exited, not archived, not retired, role lead, same team + lane.
  // Same liveness as verifyAgent (a lost-but-resumable lead is still the lane's lead: server/identity.mjs isLiveAgent).
  laneHasLiveLead(team, lane) {
    if (!lane) return false;
    for (const id of this.store.ids()) {
      let f = null;
      try { f = this._foldScan(id); } catch { continue; }
      if (!f?.created || f.exit || f.archivedAt || isRetiredMeta(f.meta)) continue;
      const t = identityOf(f.meta);
      if (t.role === 'lead' && t.lane === lane && (t.team ?? null) === (team ?? null)) return true;
    }
    return false;
  }

  /**
   * idea-3581: allow a lane's live lead to archive ONLY its own direct predecessor (former-lead / old-lead on the
   * same Squad & lane) when all strict safety preconditions hold (fail closed on any violation):
   *   a. caller is a live lead of that Squad & lane.
   *   b. target is caller's direct predecessor (retired lead on same Squad & lane, with both
   *      caller.labels['vs.handoff-from'] === targetId and target.labels['handoff-successor'] === caller.id).
   *   c. target is idle (not running/starting/queued, no active turn or pending permissions).
   *   d. target has no unfinished workers still parented to it and no active background shells.
   *   e. target has no undelivered messages waiting for it (queued jobs or folded pending inputs).
   * Returns null if target is not a direct-predecessor candidate (normal scope refusal applies),
   * { allowed: true } when all preconditions hold, or { allowed: false, reason } when blocked.
   */
  canArchiveDirectPredecessor(caller, targetId) {
    if (verifiedReadOnlySpawnCaller(caller)) return null;
    if (!caller || caller.role !== 'lead' || !caller.team || !caller.lane) return null;
    if (!targetId || targetId === caller.id) return null;
    let callerSt = null;
    let target = null;
    try {
      callerSt = this.status(caller.id);
      target = this.status(targetId);
    } catch {
      return null;
    }
    if (!callerSt || callerSt.exit || callerSt.archivedAt || isRetiredMeta(callerSt.meta)) return null;
    const c = identityOf(callerSt.meta);
    if (c.role !== 'lead' || c.team !== caller.team || c.lane !== caller.lane) return null;
    if (!target?.meta || !isRetiredLeadMeta(target.meta)) return null;
    const t = identityOf(target.meta);
    if (t.team !== caller.team || t.lane !== caller.lane) return null;
    const callerFrom = String(c.labels['vs.handoff-from'] ?? '').trim();
    const targetSucc = String(t.labels['handoff-successor'] ?? '').trim();
    if (callerFrom !== targetId || targetSucc !== caller.id) return null;

    // (c) Target must be idle: no active/starting/queued turn and no pending permissions.
    const liveEntry = this.live.get(targetId);
    const IDLE_STATUSES = new Set(['idle', 'parked', 'lost', 'exited', 'closed', 'error']);
    if (!IDLE_STATUSES.has(target.status)) {
      return { allowed: false, reason: `target ${targetId} is ${target.status} (must be idle)` };
    }
    if (liveEntry && (liveEntry.inflight > 0 || liveEntry.status === 'running' || liveEntry.status === 'starting' || liveEntry.status === 'queued')) {
      return { allowed: false, reason: `target ${targetId} has an active turn` };
    }
    if ((target.pendingPermissions?.length ?? 0) > 0 || (liveEntry?.perms?.size ?? 0) > 0) {
      return { allowed: false, reason: `target ${targetId} has pending permissions` };
    }

    // (e) Target must have no undelivered messages waiting for it.
    if (this.queue.some((j) => j.id === targetId)) {
      return { allowed: false, reason: `target ${targetId} has queued undelivered messages` };
    }
    let fold = null;
    try { fold = this._fold(targetId); } catch {
      return { allowed: false, reason: `target ${targetId} log is unreadable` };
    }
    if (!fold) return { allowed: false, reason: `target ${targetId} state is unreadable` };
    if ((fold.pending?.length ?? 0) > 0) {
      return { allowed: false, reason: `target ${targetId} has ${fold.pending.length} undelivered message(s)` };
    }

    // (d1) Target must have no active background shells or pending background wake.
    if (liveEntry) {
      this._reconcileHeld();
      if (liveEntry.heldSince !== null && liveEntry.heldSince !== undefined) {
        return { allowed: false, reason: `target ${targetId} has active background work` };
      }
      if (this._wakeOwed(liveEntry)) {
        return { allowed: false, reason: `target ${targetId} has pending background wake` };
      }
      const aliveWork = (arr) => Array.isArray(arr) && arr.some((w) => !this.pidAlive || this.pidAlive(w.pid));
      if (aliveWork(liveEntry.heldNow) || aliveWork(liveEntry.heldWork)) {
        return { allowed: false, reason: `target ${targetId} has active background shells` };
      }
      if (this._bgHeldNow(targetId)) {
        return { allowed: false, reason: `target ${targetId} may still hold background work` };
      }
    }

    // (d2) Target must have no unfinished workers still parented to it.
    const unfinished = [];
    for (const otherId of this.store.ids()) {
      if (otherId === targetId || otherId === caller.id) continue;
      let otherFold = null;
      try { otherFold = this._foldScan(otherId); } catch {
        return { allowed: false, reason: `cannot verify workers of ${targetId} (unreadable agent ${otherId})` };
      }
      if (!otherFold?.created || otherFold.archivedAt || otherFold.archived || otherFold.exit) continue;
      const om = otherFold.meta ?? {};
      const ol = om.labels ?? {};
      const parentId = String(ol['vs.parent'] ?? ol['paseo.parent-agent-id'] ?? ol.lead ?? '').trim();
      if (parentId !== targetId) continue;
      let otherSt = null;
      try { otherSt = this.status(otherId, { scan: true }); } catch {
        return { allowed: false, reason: `cannot verify worker ${otherId} of ${targetId}` };
      }
      if (!otherSt || otherSt.archivedAt || otherSt.status === 'exited' || otherSt.status === 'closed') continue;
      unfinished.push(otherId);
    }
    if (unfinished.length > 0) {
      return { allowed: false, reason: `target ${targetId} has unfinished worker(s): ${unfinished.join(', ')}` };
    }

    return { allowed: true };
  }

  // Where a request landed: { queued: false } or { queued: true, ahead } (jobs of the same family ahead of it).
  queuePosition(id) {
    const job = this.queue.find((j) => j.id === id);
    return job ? { queued: true, ahead: job.ahead } : { queued: false };
  }

  _canSafeYield(id) {
    const live = this.live.get(id);
    if (!live?.handle || live.parked || live.status === 'exited' || live.cancelled) return { ok: false, reason: 'not-running' };
    if (!(live.inflight > 0)) return { ok: false, reason: 'idle' };
    if (live.slashTurn === true) return { ok: false, reason: 'slash-turn' };
    if (this.drainState()) return { ok: false, reason: 'restart-drain' };
    if (this._restartGate && Date.now() < this._restartGate.until) return { ok: false, reason: 'restart-gate' };
    if (live.criticalTools?.size > 0) return { ok: false, reason: 'critical-tool' };
    if (typeof live.handle.steerable === 'function' && !live.handle.steerable()) return { ok: false, reason: 'not-steerable' };
    return { ok: true };
  }

  // Internal-only safe yield: lets an active turn yield cleanly for steering/notes without bypassing
  // genuine exclusive slash/compact or restart drain blocks.
  safeYield(id) {
    const check = this._canSafeYield(id);
    if (!check.ok) {
      const deliveryBlocked = check.reason === 'slash-turn' || check.reason === 'restart-drain' || check.reason === 'restart-gate';
      return { yielded: false, reason: check.reason, deliveryBlocked };
    }
    const live = this.live.get(id);
    if (typeof live.handle.yield !== 'function') return { yielded: false, reason: 'no-yield-hook', deliveryBlocked: false };
    live.handle.yield();
    return { yielded: true, deliveryBlocked: false };
  }

  _deliveryMeta(pre, pos) {
    const { wasInflight, wasSlashTurn, hadMine, isSlashInput, drain, restartGate, interrupted } = pre;
    const drainReason = drain
      ? (drain.kind === 'request'
        ? 'Restart drain active (restart request open)'
        : (drain.reason ? `Restart drain active: ${drain.reason}` : 'Restart drain active'))
      : null;
    if (pos.queued && restartGate) {
      return {
        waitReason: drainReason ?? 'Restart gate active',
        waitNext: 'Will deliver after the restart completes',
        steerEffect: interrupted ? 'interrupt' : 'new',
        deliveryBlocked: true,
      };
    }
    if (wasSlashTurn) {
      return {
        waitReason: 'Exclusive slash/compact turn in progress',
        waitNext: 'Queued as a new turn; will deliver when the slash/compact turn finishes',
        steerEffect: 'new',
        deliveryBlocked: true,
      };
    }
    if (pos.queued && drain) {
      return {
        waitReason: drainReason,
        waitNext: 'Will deliver after the restart completes',
        steerEffect: interrupted ? 'interrupt' : 'new',
        deliveryBlocked: true,
      };
    }
    if (interrupted) {
      return {
        waitReason: 'Interrupting active turn',
        waitNext: pos.queued ? 'Cancelling active turn; queued behind earlier turn' : 'Cancelling active turn and delivering now',
        steerEffect: 'interrupt',
        deliveryBlocked: false,
      };
    }
    if (wasInflight && !hadMine && !isSlashInput && !pos.queued) {
      return {
        waitReason: 'Active turn running',
        waitNext: 'Delivered as a note into the active turn',
        steerEffect: 'note',
        deliveryBlocked: false,
      };
    }
    if (wasInflight && pos.queued) {
      return {
        waitReason: isSlashInput ? 'Active turn running (slash command requires its own turn)' : 'Active turn running',
        waitNext: pos.ahead > 0
          ? `Queued behind ${pos.ahead} turn${pos.ahead === 1 ? '' : 's'}; will start a new turn when ready`
          : 'Queued; will start a new turn when the active turn finishes',
        steerEffect: 'new',
        deliveryBlocked: false,
      };
    }
    if (pos.queued) {
      return {
        waitReason: pos.ahead > 0 ? `Queued behind ${pos.ahead} turn${pos.ahead === 1 ? '' : 's'} in family` : 'Waiting for an available turn slot',
        waitNext: 'Will start a new turn automatically when a slot opens',
        steerEffect: 'new',
        deliveryBlocked: false,
      };
    }
    return {
      waitReason: null,
      waitNext: 'Delivered immediately as a new turn',
      steerEffect: 'new',
      deliveryBlocked: false,
    };
  }

  // idea-1195/1198: refuses a missing cwd (a swept worktree). Callers check it before making room; _start keeps it as a backstop.
  _requireCwd(cwd) {
    if (typeof cwd === 'string' && cwd && !existsSync(cwd)) throw new Error(`worktree removed: ${cwd}`);
  }

  // The only place an agent process is started (create and resume-from-park).
  _start(id, { provider, model, cwd, meta, systemPrompt, resume, resendRules, resendPrimer }) {
    // idea-3109 r16 H2: every launch (fresh, queued, parked resume, lost / restart rehydrate) funnels here: the Lead model
    // rule (server/lead-model-guard.mjs, the same one the spawn hook runs last) re-checks the folded model. A Hydrogen Lead
    // with no recorded owner pin (LEAD_PIN_LABEL; e.g. a pre-upgrade Lead) launches the default chain's Gemini rung, and
    // the fold records it so the drawer, usage and the next resume agree.
    const leadFix = leadLaunchGuard({ meta, model });
    if (leadFix) {
      model = leadFix.model;
      meta = { ...(meta ?? {}), model: leadFix.model, thinkingOptionId: leadFix.effort };
      try { this.store.append(id, 'meta', { patch: { model: leadFix.model, thinkingOptionId: leadFix.effort }, source: 'lead-guard' }); } catch { /* log gone */ }
    }
    // idea-1195: never spawn into a missing cwd (a swept worktree). Fail before the live entry exists, with a plain reason:
    // a resume re-parks (_failJob) and the log carries the error, not a spawn ENOENT that reads as a provider/binary fault.
    // Not recreated here: the runner does not know whether the worktree is a managed one whose branch still exists.
    this._requireCwd(cwd);
    requireTextOnlySupport(this.adapters[provider], provider, meta); // fail closed: a resume never starts a text-only agent with tools
    // inflight: OPEN TURNS, not prompts (each adapter emits one idle per finished turn); > 0 means this agent holds a
    // turn slot. A steer into a turn already running merges into it (one idle), so it must not open a second slot.
    this._clearBgWake(id);
    this._bgWakeGen.set(id, (this._bgWakeGen.get(id) ?? 0) + 1);
    this._startGen.set(id, (this._startGen.get(id) ?? 0) + 1); // before the start: a reap armed by an earlier end sees it at once
    const entry = { status: 'starting', handle: null, provider, family: providerFamily(provider), systemPrompt, sessionId: resume ?? null, parked: false, lastActive: Date.now(), lastEvent: Date.now(), quiet: false, inflight: 0, turns: resume ? 1 : 0, perms: new Set(), criticalTools: new Map(), parkTimer: null, progress: 0, idleProgress: 0, turnGen: 0, work: null, heldSince: null, role: roleOf(meta), profile: (typeof meta?.profile === 'string' && meta.profile.trim()) ? meta.profile.trim() : ((typeof meta?.labels?.profile === 'string' && meta.labels.profile.trim()) ? meta.labels.profile.trim() : null), stopCause: null, stopKilling: false, team: meta?.team ?? meta?.labels?.team ?? null, lane: meta?.lane ?? meta?.labels?.lane ?? null };
    this.live.set(id, entry);
    const emit = (type, data) => {
      // A late event from a child that was just parked/killed (killTree is async on Windows) must not touch a dead
      // entry: a stray 'running' after 'parked' would corrupt _parkedSpec (the agent reads 'lost') or re-take inflight.
      if (entry.parked || entry.status === 'exited' || this.live.get(id) !== entry) return;
      if (!NON_PROGRESS_EVENTS.has(type)) { // only turn-progress events count: stderr/raw/limit are noise
        entry.lastEvent = Date.now();
        entry.progress++;
        if (entry.quiet) entry.quiet = false; // a real event ends a quiet turn's quiet period: it counts again
      }
      if (type === 'error' && !/^error_/i.test(data.subtype ?? '') && entry.limit !== 'confirmed-quota-exhausted') {
        entry.limit = providerLimitKind(data.message) ?? entry.limit;
      }
      let turnEnded = false;
      let permResolved = false;
      const activeCompactSeq = Number.isSafeInteger(entry.activeCompactInputSeq) ? entry.activeCompactInputSeq : null;
      if (type === 'status') {
        entry.status = data.status;
        if (data.status === 'idle' || data.status === 'running') entry.lastActive = Date.now();
        if (data.status === 'running') {
          // Mirror the adapter's real turn state: a follow-up turn (an ACP steer, a claude interrupt) re-takes the
          // slot after the previous idle cleared it. Over-cap is allowed (like OWNER_OVER_CAP / a quiet turn): the
          // agent was already admitted, so it is never re-queued or cancelled for a turn it is already running.
          if (entry.inflight === 0) entry.inflight = 1;
          // A fresh turn starting after an earlier turn interrupt must not blame that old cause on a later exit.
          if (!entry.stopKilling) entry.stopCause = null;
          this._turnStarted(entry);
        }
        if (data.status === 'idle') {
          entry.inflight = 0;
          entry.slashTurn = false; // idea-869: the slash-command turn (if it was one) is over
          entry.activeCompactInputSeq = null;
          entry.turns++;
          entry.idleProgress = entry.progress;
          // A completed turn ends a plain cancel interrupt; keep review-timeout until a fresh turn starts, and keep process-killing stops.
          if (!entry.stopKilling && entry.stopCause !== 'review-timeout') entry.stopCause = null;
          turnEnded = true;
          this._releaseOverCap(entry, 1); // an owner/digest turn that was running over the cap just ended
        }
        if (data.status !== 'running') entry.criticalTools.clear();
      } else if (type === 'tool') {
        if (data?.id != null) {
          const callId = String(data.id);
          const done = data.phase === 'result' || data.isError === true || CRITICAL_TOOL_TERMINAL.has(String(data.status ?? ''));
          if (done) entry.criticalTools.delete(callId);
          else if (data.phase === 'call' && !entry.criticalTools.has(callId) && entry.criticalTools.size < MAX_OPEN_TOOLS) {
            const cmd = criticalToolCommand(data);
            if (cmd) {
              const name = String(data.kind || data.name || 'tool').trim().split(/\s+/)[0].slice(0, 24) || 'tool';
              entry.criticalTools.set(callId, { name, cmd: maskCommandSecrets(cmd).slice(0, 512), since: Date.now() });
            }
          }
        }
      } else if (type === 'permission') { if (data.phase === 'request') entry.perms.add(data.id); else { entry.perms.delete(data.id); permResolved = entry.perms.size === 0; } }
      else if (type === 'session' && !data.sessionId && entry.configStale) return;
      else if (type === 'session' && data.sessionId) {
        entry.sessionId = data.sessionId;
        entry.setupText = undefined;
        const attested = attestedModelOf(meta);
        const createdMeta = this._specFold(id)?.created?.meta ?? meta;
        const attestedEffort = attestedEffortOf(meta, createdMeta);
        const reportedModel = String(data.model ?? '').trim();
        const reportedEffort = normalizeEffort(data.effort);
        const tierA = isAttestedTierA(meta);
        // idea-3109 r17 H1: the adapter replaced its catalog pick under the Lead rule; fold the model it actually set.
        if (data.leadGuard && reportedModel) {
          const effort = normalizeEffort(data.leadGuard.effort) || undefined;
          try { this.store.append(id, 'meta', { patch: { model: reportedModel, ...(effort ? { thinkingOptionId: effort } : {}) }, source: 'lead-guard' }); } catch { /* log gone */ }
        }
        if (attested && (!reportedModel ? tierA : !attestedModelMatches(attested, reportedModel, provider, { attestedEffort, actualEffort: reportedEffort, session: true, tierA }))) {
          const missing = !reportedModel;
          const code = missing ? 'ATTESTED_MODEL_UNVERIFIED' : 'ATTESTED_MODEL_MISMATCH';
          const msg = missing
            ? `refused session start: adapter omitted session model for attested Tier A Review (attested="${attested}")`
            : `refused session start: adapter selected model "${reportedModel}"${reportedEffort ? ` (effort="${reportedEffort}")` : ''} does not match server-attested model "${attested}"${attestedEffort ? ` (effort="${attestedEffort}")` : ''}`;
          entry.cancelled = true;
          entry.stopCause = 'attested-mismatch';
          entry.stopKilling = true;
          this.store.append(id, 'error', { message: msg, code });
          if (entry.handle) { try { entry.handle.kill(); } catch { /* best effort */ } }
          else entry.killOnStart = true;
          return;
        }
      }
      else if (type === 'limit') {
        try {
          this.limits.record({ ...data, agentId: id }, this._now());
          this._syncCapRefreshTimers();
        } catch { /* limits are best-effort */ }
      }
      else if (type === 'turn_done') {
        this._clearSwapForSuccessor(id);
        const canonical = adapterProvider(provider);
        this._triggerUsagePoll(canonical, id);
        if (canonical === CODEX_LIMITS_PROVIDER) this._pollCodex?.onTurnEnd();
      }
      if (CRITICAL_TOOL_CLEAR.has(type)) entry.criticalTools.clear();
      const stamped = activeCompactSeq !== null && (type === 'status' || type === 'compacting' || type === 'compacted' || type === 'usage' || type === 'turn_done' || type === 'error' || type === 'output')
        ? { ...data, compactInputSeq: activeCompactSeq }
        : data;
      this.store.append(id, type === 'status' ? 'status' : type, stamped);
      // idea-230: _armPark's timer skips an agent with a pending permission and never re-arms; a permission that resolves while
      // the agent is idle (no turn left to end and re-arm) would leave it unparked forever, so re-arm when the last one clears.
      if (permResolved && !turnEnded && entry.inflight === 0 && entry.turns >= 1 && this._parkable(entry)) this._scheduleParkAfterTurn(id, entry);
      if (turnEnded) { // after the idle is logged, so a queued follow-up for this same agent logs its running after it
        this._clearSwapForSuccessor(id);
        if (entry.archiveWhenIdle) this._stopKeepingSession(id, entry, 'archive'); // archived mid-turn: stop now (any prompts still queued in the child are moot)
        else this._scheduleParkAfterTurn(id, entry);
        this._pump(); // a turn slot just freed
      }
    };
    if (isWorkerAgent(meta)) {
      const prevTmp = this._workerTmpById.get(id);
      const reusePrev = prevTmp && existsSync(prevTmp);
      const tmpDir = reusePrev ? prevTmp : createWorkerTempDir(id, process.env);
      if (tmpDir) {
        entry.workerTmpDir = tmpDir;
        this._workerTmpById.set(id, tmpDir);
        if (!reusePrev) {
          const base = workerTmpBase(process.env);
          if (base) this._workerTmpRootById.set(id, base);
        }
      }
    }
    let afterCompact = false;
    try { afterCompact = Boolean(resume && this._fold(id)?.usage?.compacted === true); } catch { /* unreadable log: resume without the compaction hint */ }
    const shouldResendRules = resume ? (typeof resendRules === 'boolean' ? resendRules : afterCompact) : undefined;
    const shouldResendPrimer = resume && resendPrimer === true ? true : undefined;
    try {
      entry.handle = this.adapters[provider].start({
        id, env: agentEnv(id, meta, process.env, { provider, token: this.tokenFor(id), cwd, agentDir: this.store.dir, workerTmpDir: entry.workerTmpDir }), model, cwd, meta, systemPrompt, emit, resume, ...(afterCompact ? { afterCompact: true } : {}), ...(typeof shouldResendRules === 'boolean' ? { resendRules: shouldResendRules } : {}), ...(shouldResendPrimer ? { resendPrimer: true } : {}), budgetHome: this.budgetHome, history: () => this._primer(id), currentMeta: () => { if (entry.stopKilling || entry.parked || this.live.get(id) !== entry) return undefined; const fold = this._fold(id); return fold?.archivedAt ? undefined : fold?.meta; },
        onExit: (info) => {
          this._clearSwapForSuccessor(id);
          if (entry.parked) return; // stopped on purpose; the log already says parked
          this._failOwnerInputs(id);
          entry.status = 'exited';
          entry.inflight = 0;
          entry.criticalTools.clear();
          this._releaseOverCap(entry, Infinity); // any owner/digest over-cap turns end with the process
          clearTimeout(entry.parkTimer);
          const archiving = entry.archiveWhenIdle;
          this._clearArchive(entry);
          // An exit is terminal in the fold. A throttled CLI may exit just
          // after idle, before the same-agent retry arrives. Preserve its
          // session (or the undelivered first prompt if setup failed).
          const limit = entry.limit === 'confirmed-quota-exhausted' ? entry.limit : providerLimitKind(info?.error) ?? entry.limit;
          const rateLimitParked = limit === 'transient-rate-limit' && !entry.cancelled && !archiving && !info?.regionBlocked && !info?.modelUnavailable &&
              this.adapters[provider].canPark && (entry.sessionId || entry.setupText);
          if (rateLimitParked) {
            // H3: if a managed compaction turn was actively running when the child exited on rate limit,
            // emit a tagged terminal failure for that active attempt even though the session parks.
            // Queued managed jobs are NOT in entry.activeCompactInputSeq and are never conflated here.
            if (Number.isSafeInteger(entry.activeCompactInputSeq)) {
              const failedSeq = entry.activeCompactInputSeq;
              entry.activeCompactInputSeq = null;
              this.store.append(id, 'compacting', {
                active: false,
                result: 'failed',
                trigger: 'manual',
                reason: 'rate-limit-exit',
                compactInputSeq: failedSeq,
                ...(entry.sessionId ? { sessionId: entry.sessionId } : {}),
              });
            }
            if (!entry.limit) this.store.append(id, 'error', { message: info.error });
            this.store.append(id, 'parked', { sessionId: entry.sessionId, systemPrompt: systemPrompt ?? null,
              ...parkedRulesField(entry.handle),
              ...(!entry.sessionId ? { retryText: entry.setupText } : {}) });
            this.store.append(id, 'status', { status: 'parked' });
          } else {
            const isNotableExit = Boolean(info?.error || info?.signal || (info?.code != null && info.code !== 0));
            const exitEvent = {
              ...info,
              ...(entry.stopCause ? { stoppedBy: entry.stopCause } : {}),
              ...(isNotableExit && entry.profile ? { profile: entry.profile } : {}),
              ...(Number.isSafeInteger(entry.activeCompactInputSeq) ? { compactInputSeq: entry.activeCompactInputSeq } : {}),
            };
            entry.activeCompactInputSeq = null;
            this.store.append(id, 'exit', exitEvent);
          }
          if (this.live.get(id) === entry) this.live.delete(id);
          this._reapAfterEnd(id, entry, 'exit', { keepTmp: rateLimitParked });
          this._pump();
        },
      });
      if (entry.killOnStart) { try { entry.handle?.kill?.(); } catch { /* best effort */ } }
    } catch (err) {
      this._clearSwapForSuccessor(id);
      if (this.live.get(id) === entry) this.live.delete(id);
      if (!resume) {
        this._cleanupWorkerTempDir(id, entry.workerTmpDir);
        entry.workerTmpDir = null;
      }
      if (resume) this.store.append(id, 'error', { message: err.message }); // a failed resume must not end the agent: _failJob re-parks it
      else this.store.append(id, 'exit', { code: null, error: err.message });
      throw err;
    }
    return entry;
  }

  // Short recap of the conversation so far (from the log) to prime a fresh session when a provider cannot resume the old one.
  // A steer-only input that was dropped (a `steer_dropped` after it) never reached the agent, so it is not part of the recap.
  // Async: a full read of a big log is seconds of JSON.parse, so it is read in yielding slices (readAsync, idea-307).
  async _primer(id, maxChars = 8000) {
    const events = await this.store.readAsync(id);
    const dropped = droppedSteerSeqs(events);
    const deliveredOwnerInputs = new Set(events.filter((e) => e.type === 'owner-input-delivery' && e.outcome === 'delivered').map((e) => e.input));
    // M3: exclude dropped managed compaction input sequences from fresh session primers while preserving ordinary history.
    for (const e of events) {
      if (e?.type === 'compacting' && e.preDelivery === true && Number.isSafeInteger(e.compactInputSeq)) {
        dropped.add(e.compactInputSeq);
      } else if (e?.type === 'inputs-consumed' && Array.isArray(e.seqs) && (e.how === 'dropped' || e.how === 'dropped-recovery')) {
        for (const s of e.seqs) if (Number.isSafeInteger(s)) dropped.add(s);
      }
    }
    const turns = [];
    for (const e of events) {
      if (e.type === 'input' && typeof e.text === 'string') { if (!dropped.has(e.seq) && (!e.ownerInput || deliveredOwnerInputs.has(e.seq))) turns.push({ who: 'User', text: e.text }); }
      else if (e.type === 'output' && typeof e.text === 'string') {
        if (turns.at(-1)?.who === 'Assistant') turns.at(-1).text += e.text; else turns.push({ who: 'Assistant', text: e.text });
      }
    }
    if (turns.at(-1)?.who === 'User') turns.pop(); // the prompt that triggered this resume: it is sent right after the primer
    const kept = [];
    let size = 0;
    for (const t of turns.reverse()) {
      const line = `${t.who}: ${t.text}`.slice(-Math.max(200, maxChars - size));
      if (size + line.length > maxChars) break;
      kept.unshift(line);
      size += line.length + 2;
    }
    return kept.length ? `[Context: your previous session could not be restored. Recent conversation so far, oldest first:]\n\n${kept.join('\n\n')}\n\n[End of earlier context. Continue from here.]` : '';
  }

  _parkable(e) { return e.status === 'idle' && e.handle && e.sessionId && e.inflight === 0 && !e.handle.configPending && this.adapters[e.provider]?.canPark; }

  // A turn opened: what the last probe saw (and any hold) no longer applies; the turn's own idle re-checks.
  // heldWork: what the last hold held; cleared here because a turn that ran after the work started (self-woken or prompted)
  // already had the chance to read it, so no runtime wake is owed.
  _turnStarted(e) { e.turnGen++; e.work = null; e.heldSince = null; e.heldWork = null; e.heldNow = null; e.heldProbedAt = null; }

  // Background work is only possible after a turn ran in this process, and only checkable with a pid and the hold on.
  _mayHoldWork(e) { return this.parkHoldMaxMs > 0 && !!this.bgProbe && Number.isInteger(e.handle?.pid) && e.turnGen > 0; }

  // Parkable without killing background work: nothing to check, or the last probe since the turn ended saw none.
  _parkableNow(e) { return this._parkable(e) && (!this._mayHoldWork(e) || e.work?.length === 0); }

  // Probes the agent's tree once (deduped per entry), with a process snapshot started after its turn ended. Resolves to the work list, or null when a turn started meanwhile
  // (the snapshot predates it). A failing probe resolves to [] (the old park) and logs park-probe-error.
  // idea-305: the dedupe is per turn. A probe started before a turn that has since started AND ended settles to null (its
  // snapshot predates that turn), so the ended turn's own park check must get a fresh probe, not that stale promise: it
  // would read null as "a turn started, its idle re-arms" and return, while the idle that re-arms was this very check.
  // The agent then sat idle, never probed (work null), and heldIds listed it for 87 min with no shell behind it.
  _probeWork(id, e) {
    if (e.probing && e.probingGen === e.turnGen) return e.probing;
    const gen = e.turnGen;
    let p = null;
    const settle = (work) => { if (e.probing === p) e.probing = null; if (e.turnGen !== gen) return null; e.work = work; return work; };
    p = Promise.resolve().then(() => this.bgProbe(e.handle.pid, e.lastActive)).then( // lastActive = the turn end: no snapshot from before it
      (work) => settle(Array.isArray(work) ? work.map((w) => (w && typeof w.cmd === 'string' ? { ...w, cmd: maskCommandSecrets(w.cmd) } : w)) : []),
      (err) => { try { this.store.append(id, 'park-probe-error', { message: String(err?.message ?? err) }); } catch { /* log gone */ } return settle([]); },
    );
    e.probing = p;
    e.probingGen = gen;
    return p;
  }

  // Room for one more live process (the safety ceiling): parks the oldest idle agent if needed. False when nothing can be parked.
  // idea-146: only a live turn or running background work keeps a slot. Idle agents with no work go first (oldest first); then
  // holds past parkHoldYieldMs (oldest hold first), force-parked and told why (_forcePark). Never for room: a hold younger than
  // that, or an agent whose held work just exited and whose wake check is pending (idea-312: parking it now would drop the
  // wake; it runs a turn within one grace). yieldHolds false (a forced park's stopped-work notice, _forcePark): idle agents only,
  // never another hold, so one yield for room never cascades into the next (the notice waits for a slot like any send).
  // idea-896 owner: an owner job (job.owner) may start over maxLive by up to OWNER_OVER_CAP extra live processes, machine-wide.
  // It still parks idle agents first (down to maxLive), and yields a hold only for what the allowance does not cover. The
  // allowance in use is the live count over maxLive itself, so nothing is tagged or double-counted: it frees when an over
  // process leaves live (parked after its turn, crash, stop) and, once its turn ends or is cancelled, that idle process is the
  // first room parked for the next job. Non-owner jobs still need live below maxLive.
  _makeRoom(except, { dryRun = false, yieldHolds = true, owner = false } = {}) {
    const others = [...this.live.entries()].filter(([k]) => k !== except);
    if (others.length < this.maxLive) return true;
    // A held or unprobed idle agent is probed now (one not yet probed may have nothing); the result re-pumps. A hold this probe
    // finds empty runs its after-hold check at once (the wake), instead of at the next hold poll.
    for (const [k, e] of others) {
      if (!(this._parkable(e) && !this._parkableNow(e) && e.work === null)) continue;
      this._probeWork(k, e).then((w) => {
        if (Array.isArray(w) && !w.length && e.heldSince !== null && e.heldSince !== undefined && this.live.get(k) === e) this._armPark(k, e, 0);
        this._pump();
      });
    }
    const idle = others.filter(([, e]) => this._parkableNow(e) && !this._wakeOwed(e)).sort((a, b) => a[1].lastActive - b[1].lastActive);
    const now = Date.now();
    // A hold yields on a fresh probe that still sees its work (e.work: this round's probe above, which re-pumps), never on a
    // stale one: work that already exited is owed the finished-work wake, not the stopped-work notice.
    const yieldable = !yieldHolds ? [] : others.filter(([, e]) => this._parkable(e) && e.work?.length > 0 && e.heldSince !== null && e.heldSince !== undefined && now - e.heldSince >= this.parkHoldYieldMs)
      .sort((a, b) => a[1].heldSince - b[1].heldSince);
    const need = others.length - this.maxLive + 1;
    const mustFree = owner ? Math.max(0, others.length - (this.maxLive + OWNER_OVER_CAP) + 1) : need; // owner: below maxLive + OWNER_OVER_CAP
    if (dryRun) return idle.length + yieldable.length >= mustFree; // enough parkable agents to get below the ceiling
    let freed = 0;
    for (; freed < need && idle.length; freed++) this.park(idle.shift()[0]);
    for (; freed < mustFree; freed++) {
      if (!yieldable.length) return false;
      const [k, e] = yieldable.shift();
      this._forcePark(k, e, 'room');
    }
    // idea-975: an owner job starting over maxLive through the OWNER_OVER_CAP allowance leaves one log line (live after this start, maxLive, allowance used).
    const liveAfter = others.length - freed + 1;
    if (owner && liveAfter > this.maxLive) {
      try { this.store.append(except, 'owner-over-cap', { live: liveAfter, maxLive: this.maxLive, allowanceUsed: liveAfter - this.maxLive, allowance: OWNER_OVER_CAP }); } catch { /* log gone */ }
    }
    return true;
  }

  // A held agent (heldWork: what its hold is on) whose work a probe just saw exit, with its hold check armed or probing: the
  // agent is about to be woken (_wakeAfterBackground), so room never parks it into silence. With no check pending nothing would
  // wake it, so it is not protected (never pinned to its slot).
  _wakeOwed(e) { return !!e.heldWork && (e.parkTimer !== null || !!e.probing); }

  // Parks a held agent whose background work is still running (the hard max hold, or a yield for room) and tells it, once:
  // the wake is a normal send, admitted after the current job (setImmediate: never ahead of the job this slot was freed for).
  _forcePark(id, entry, reason) {
    const work = entry.work?.length ? entry.work : (entry.heldNow?.length ? entry.heldNow : (entry.heldWork ?? [])); // the fresh snapshot this park acts on
    const heldMs = Date.now() - (entry.heldSince ?? Date.now());
    this.store.append(id, 'park-forced', { heldMs, work, reason });
    entry.heldWork = null;
    const wakeGen = this._bgWakeGen.get(id) ?? 0;
    const stopped = this._isOwnerStopped(id, { failClosed: true });
    this.park(id);
    if (!stopped) setImmediate(() => this._forcedWake(id, work, heldMs, reason, null, wakeGen));
  }

  _clearBgWake(id) {
    const t = this._bgWakeTimers?.get(id);
    if (t) { clearTimeout(t); this._bgWakeTimers.delete(id); }
  }

  // idea-4781: durable owner Stop invalidates pending/retrying forced-park wakes and clears stale heldWork
  // so pre-Stop background work never triggers an automated wake (even across a later resume), while keeping
  // heldSince/heldNow intact so running background processes are not killed prematurely and retain results.
  _suppressPendingBgWakes(id) {
    this._clearBgWake(id);
    this._bgWakeGen.set(id, (this._bgWakeGen.get(id) ?? 0) + 1);
    const entry = this.live.get(id);
    if (entry && entry.heldWork) {
      entry.heldWork = null;
      if (entry.heldSince === null && entry.inflight === 0 && entry.status === 'idle' && this._parkable(entry)) {
        this._scheduleParkAfterTurn(id, entry);
      }
    }
  }

  // idea-3525 (Bug176 M2): the forced park's wake. A send refused 409 WORKTREE_CLEANUP_BUSY (the sweep holds the worktree-run
  // lock; nothing was written) is retried every 250ms for bgWakeRetryMs, as the server retries its own wakes. A swept tree
  // (410), an exhausted retry or any other refusal logs why the notice was not delivered, never drops it silently.
  _forcedWake(id, work, heldMs, reason, deadline, wakeGen = this._bgWakeGen.get(id) ?? 0) {
    let archived = false;
    try { archived = Boolean(this._fold(id)?.archived); } catch { this._clearBgWake(id); return; }
    if (this._shutDown || this.live.has(id) || this.queue.some((j) => j.id === id) || (this._bgWakeGen.get(id) ?? 0) !== wakeGen || archived || this._isOwnerStopped(id, { failClosed: true })) {
      this._clearBgWake(id);
      return; // a send, restart, archive, or durable owner Stop superseded this wake
    }
    if (deadline === null) {
      this.store.append(id, 'bg-wake', { work, forced: reason });
      deadline = performance.now() + this.bgWakeRetryMs;
    }
    const fail = (message, extra = {}) => { try { this.store.append(id, 'error', { message: `bg-wake: ${message}`, ...extra }); } catch { /* log gone */ } };
    try { this.send(id, bgForcedText(work, heldMs, reason), { origin: 'bg-wake', yieldHolds: false }); } catch (err) {
      if (err?.code === 'OWNER_STOPPED' || err?.ownerStopped === true || err?.code === 'OWNER_STOP_STATE_UNREADABLE') {
        this._clearBgWake(id);
        return;
      }
      if (err?.status === 409 && (err.message === WORKTREE_CLEANUP_BUSY || err.inSwap)) {
        const remaining = deadline - performance.now();
        if (remaining > 0) {
          this._clearBgWake(id);
          const t = setTimeout(() => { if (this._bgWakeTimers.get(id) === t) this._bgWakeTimers.delete(id); this._forcedWake(id, work, heldMs, reason, deadline, wakeGen); }, Math.min(250, remaining));
          t.unref?.();
          this._bgWakeTimers.set(id, t);
          return;
        }
        return fail(`not delivered: ${err.message} (gave up after ${this.bgWakeRetryMs}ms)`, { status: 409, dropped: true });
      }
      if (err?.status === 410) return fail(`not delivered: ${err.message}`, { status: 410, dropped: true });
      fail(err?.message ?? String(err));
    }
  }

  // Running turns of one provider family (agents holding a turn slot), not live processes. A quiet turn (see _sweepQuiet)
  // does not count: its process keeps running but it yields its family slot so the queue can advance.
  _running(family) {
    let n = 0;
    for (const e of this.live.values()) if (e.family === family && e.inflight > 0 && !e.quiet) n++;
    return n;
  }

  // Flags running turns that have produced no log events for quietMs as `quiet`: they stop counting toward their
  // family turn cap (see _running) so the queue can advance, but the process keeps running (never cancel/park/requeue).
  // Its next event clears the flag (see emit); it may then sit over the cap, which is allowed.
  _sweepQuiet() {
    let changed = false;
    const now = Date.now();
    for (const [id, e] of this.live.entries()) {
      if (e.inflight > 0 && e.status === 'running' && now - e.lastEvent > REVIEW_TIMEOUT_MS && now > (e.reviewCheckAt ?? 0)) {
        e.reviewCheckAt = now + 30_000;
        try { this._timeoutReview(id, now, e); } catch (err) { console.error('running review timeout failed', id, err); }
      }
      if (e.inflight > 0 && !e.quiet && now - e.lastEvent >= this.quietMs) {
        e.quiet = true;
        try { this.store.append(id, 'turn-quiet', { since: e.lastEvent }); } catch { /* best effort */ }
        changed = true;
      }
    }
    if (changed || this.queue.some((job) => now > job.reviewCheckAt && !this.live.get(job.id)?.inflight)) this._pump();
  }

  // Synchronous from the last log read through the action. Only the runner owns
  // both the queue and the child. A VS server restart changes neither.
  _timeoutReview(id, now, entry = null, f = this._fold(id)) {
    if (!f || f.archived || f.exit || !reviewWorker(f.meta) || f.lastStatus?.reviewTimedOut) return false;
    const ageMs = now - f.lastActivityTs;
    if (!Number.isFinite(ageMs) || ageMs <= REVIEW_TIMEOUT_MS) return false;
    const reason = entry ? 'running-no-progress' : 'queued-no-progress';
    const message = `Review timed out after ${Math.floor(ageMs / 60000)} min without progress (${reason})`;
    if (entry) {
      // Interrupt just the open turn. Archive arms a hard kill, unsafe here.
      if (f.status !== 'running' || entry.limit === 'confirmed-quota-exhausted' || entry.cancelled || entry.archiveWhenIdle) return false;
      this.store.append(id, 'error', { message, code: 'REVIEW_TIMEOUT' });
      try { this.cancel(id, 'review-timeout'); } catch (err) { console.error('review interrupt failed', id, err); }
    } else {
      if (f.lastState !== 'queued' || this.live.get(id)?.inflight) return false;
      // All queued inputs are stale (a new input advances lastActivityTs).
      // Consume even own-turn groups, then use the normal recoverable failure.
      this.store.append(id, 'inputs-consumed', { how: 'failed', ...wakeRecord(f.wake, ...(f.pending ?? [])) });
      this.queue = this.queue.filter((job) => job.id !== id);
      this._failJob({ id }, new Error(message));
    }
    const { team, lane } = identityOf(f.meta);
    this.teamLog?.({ team, lane, agent: 'runner', type: 'metric', refs: [id],
      text: `review-timeout id=${id} ageMs=${ageMs} reason=${reason}` });
    return true;
  }

  _expireReviewQueue(now) {
    for (const job of this.queue) {
      if (now <= job.reviewCheckAt || this.live.get(job.id)?.inflight) continue;
      job.reviewCheckAt = now + 30_000;
      try {
        const f = this._fold(job.id);
        // A late input can move the deadline even on a coalesced job.
        const deadline = f?.lastActivityTs + REVIEW_TIMEOUT_MS;
        if (now <= deadline) job.reviewCheckAt = deadline;
        else this._timeoutReview(job.id, now, null, f);
      } catch (err) { console.error('queued review timeout failed', job.id, err); }
    }
  }

  // Releases up to `n` of an entry's over-cap turns (digest reserve first, then owner) from its family's over-cap budgets.
  // Idempotent: an entry with no over-cap turns (or a normal turn ending) releases nothing. n = Infinity releases all.
  _releaseOverCap(entry, n) {
    if (!entry || !(n > 0)) return;
    const f = entry.family;
    for (const [key, budget] of [['digestOverCap', this.overCapDigest], ['ownerOverCap', this.overCapOwner]]) {
      const have = entry[key] ?? 0;
      if (have <= 0) continue;
      const take = Math.min(have, n);
      entry[key] = have - take;
      budget.set(f, Math.max(0, (budget.get(f) ?? 0) - take));
      n -= take;
      if (n <= 0) return;
    }
  }

  _fits(job) {
    const entry = this.live.get(job.id);
    if (job.needsTurn && !(entry?.inflight > 0) && this._restartGate && Date.now() < this._restartGate.until) return false; // idea-870: gated for a restart
    if (job.needsTurn && !(entry?.inflight > 0)) {
      const cap = this.turnCaps[job.family] ?? this.turnCaps.other;
      const running = this._running(job.family);
      // Over the cap only an OWNER job (within the +OWNER_OVER_CAP budget) or a DIGEST (within the +digestReserve
      // budget) may start: the family never starts more than cap + OWNER_OVER_CAP + digestReserve turns at once.
      if (running >= cap && !this._overCapKind(job)) return false;
    }
    return !!entry || this._makeRoom(job.id, { dryRun: true, yieldHolds: job.yieldHolds !== false, owner: job.owner === true });
  }

  // idea-146: a queued job that may not yield a hold (a stopped-work notice) and waits only for that reason: with yields it
  // would fit. It does not hold up later jobs of its family that may yield (else every live slot held past its yield age plus
  // one such notice at the family head would stall that family until some hold ended on its own).
  _waitsOnYieldOnly(job) { return job.yieldHolds === false && !this._fits(job) && this._fits({ ...job, yieldHolds: true }); }

  // Which over-cap budget a job may start from when its family is at the cap: 'owner', 'digest' or null (none left / neither).
  _overCapKind(job) {
    if (job.owner && (this.overCapOwner.get(job.family) ?? 0) < OWNER_OVER_CAP) return 'owner';
    if (job.digest && (this.overCapDigest.get(job.family) ?? 0) < this.digestReserve) return 'digest';
    return null;
  }

  // Queue rank within a family: owner jobs first, then digests, then everything else (FIFO within each rank).
  _rank(job) { return job.owner ? 0 : job.digest ? 1 : 2; }

  // Runs the job now when it fits and nothing of its family should run first; otherwise queues it and says so in the log.
  // An owner job jumps non-owner jobs of its family (FIFO among owner jobs), so it can start over the cap immediately;
  // a digest likewise jumps every non-owner job of its family (idea-203).
  _admit(job) {
    // A job that would run ahead of this one in the queue: a same-family job of the same or a higher rank.
    // idea-146/312: a runtime wake into the live process that held its slot for that work (job.inPlace) needs a turn slot only;
    // FIFO behind a queued job that waits for a LIVE slot would deadlock (that job waits on this agent's slot, this turn on it).
    // A job that waits only for its own agent's open turn to end (idea-869) holds nobody else up.
    const familyQueued = !job.inPlace && this.queue.some((j) => j.family === job.family && this._rank(j) <= this._rank(job) && !this._waitsOnYieldOnly(j) && !this._waitsOnOwnTurn(j));
    // idea-869: one agent's jobs run in order: never ahead of an earlier job of the same agent, never into its open turn when
    // the job must be a turn of its own (ownTurn).
    const sameAgent = this.queue.some((j) => j.id === job.id);
    if (!familyQueued && !sameAgent && !this._waitsOnOwnTurn(job) && this._fits(job)) {
      try { job.run(); } catch (err) { this._failJob(job, err); }
      return;
    }
    this._enqueue(job);
    if (job.digest) this._pump(); // only queued owner jobs (budget spent) may be ahead of it: its own reserve may still fit
  }

  // idea-869: a job that must be a turn of its own (a slash command's later messages, the next of several jobs of one agent)
  // waits while its agent's current turn is open; it is never steered into that turn.
  _waitsOnOwnTurn(job) { return job.ownTurn === true && this.live.get(job.id)?.inflight > 0; }

  // Owner jobs sit ahead of non-owner jobs of the same family (FIFO within each group). A digest sits after every queued
  // owner/digest job of its family and ahead of the first plain job of ANY family, so it also wins a freed live-process
  // slot (the maxLive ceiling is shared across families). Everything else appends FIFO. Never ahead of a job of the same
  // agent (idea-869: its jobs run in send order).
  _enqueue(job) {
    job.reviewCheckAt ??= Date.now() + REVIEW_TIMEOUT_MS;
    job.ahead = -1;
    job.logged = undefined; // announced afresh at its new place
    let idx = -1;
    if (job.owner) {
      idx = this.queue.findIndex((j) => j.family === job.family && !j.owner);
    } else if (job.digest) {
      let floor = 0;
      this.queue.forEach((j, i) => { if (j.family === job.family && this._rank(j) <= 1) floor = i + 1; });
      idx = this.queue.findIndex((j, i) => i >= floor && this._rank(j) === 2);
    }
    const lastSame = this.queue.findLastIndex((j) => j.id === job.id);
    if (idx !== -1 && idx <= lastSame) idx = lastSame + 1 < this.queue.length ? lastSame + 1 : -1;
    if (idx === -1) this.queue.push(job);
    else this.queue.splice(idx, 0, job);
    this._announceQueue();
  }

  // Starts every queued job that now fits. A job that does not fit blocks later jobs of its family (FIFO); a missing
  // live-process slot blocks everything. Called whenever a turn ends, an agent exits or is parked.
  _pump() {
    if (this._pumping) return;
    this._pumping = true;
    try {
      // A slot may open between quiet sweeps. Expire waits before admitting any
      // job or announcing a new position (which itself advances the timeline).
      this._expireReviewQueue(Date.now());
      // family -> highest rank that did not fit. An owner that did not fit (its over-cap budget is spent) still lets a
      // digest try its own reserve; a digest or plain job that did not fit blocks every later non-owner job of its family.
      const blocked = new Map();
      const held = new Set(); // idea-869: agents with a job left in the queue earlier in this pass: their later jobs wait for it
      for (let i = 0; i < this.queue.length;) {
        const job = this.queue[i];
        if (held.has(job.id) || this._waitsOnOwnTurn(job)) { held.add(job.id); i++; continue; } // waits on its own agent only: blocks no one else
        const b = blocked.get(job.family);
        if (b !== undefined && (b > 0 || this._rank(job) === 0)) { held.add(job.id); i++; continue; }
        if (!this._fits(job)) { if (!this._waitsOnYieldOnly(job)) blocked.set(job.family, Math.max(b ?? 0, this._rank(job))); held.add(job.id); i++; continue; }
        this.queue.splice(i, 1);
        try { job.run(); } catch (err) { this._failJob(job, err); }
        i = 0; // running it may have changed what fits (a park, a new turn): rescan from the head
        held.clear();
      }
    } finally { this._pumping = false; }
    this._announceQueue();
  }

  // A job that cannot run must leave its agent recoverable: a live agent goes back to idle, a parked/lost one is put back
  // to parked (same session, so the next send resumes it), and a create that never started gets a clear exit with the error.
  _failJob(job, err) {
    if (job && typeof job === 'object') job.deliveryResult = 'failed';
    try {
      const id = job.id;
      if (job.ownerInput !== undefined) this._settleOwnerInput(id, job.ownerInput, false);
      this.store.append(id, 'error', { message: err.message });
      this._consumed(job, 'failed'); // idea-869: a job that failed to start owes nothing after a restart (the status below says so for untagged inputs)
      // idea-1198: a send queued while the agent was live has no job.spec; a parked/lost agent is re-parked from its log all the same.
      const reparkSpec = this.live.get(id) ? null : job.spec?.resume ? job.spec : (this._parkedSpec(id) ?? this._lostSpec(id));
      if (this.live.get(id)) this.store.append(id, 'status', { status: 'idle' });
      else if (reparkSpec?.resume) {
        this.store.append(id, 'parked', { sessionId: reparkSpec.resume, systemPrompt: reparkSpec.systemPrompt ?? null, ...(typeof reparkSpec.resendRules === 'boolean' ? { resendRules: reparkSpec.resendRules } : {}), ...(reparkSpec.resendPrimer === true ? { resendPrimer: true } : {}) });
        this.store.append(id, 'status', { status: 'parked' });
      } else if (!this._fold(id)?.exit) this.store.append(id, 'exit', { code: null, error: err.message });
    } catch { /* log gone */ }
  }

  // Tells each queued agent where it stands: a `queued` status event with `ahead` (same-family jobs in front), only when it changed.
  // idea-869: one line per agent (its first job), and none for a job that waits on its own agent's open turn: that agent's log
  // must keep saying running until the turn's idle (its next job is announced then, if it still has to wait).
  _announceQueue() {
    const seen = {};
    const told = new Set();
    for (const job of this.queue) {
      const ahead = seen[job.family] ?? 0;
      seen[job.family] = ahead + 1;
      job.ahead = ahead;
      const first = !told.has(job.id);
      told.add(job.id);
      if (!first || this._waitsOnOwnTurn(job) || job.logged === ahead) continue;
      job.logged = ahead;
      try { this.store.append(job.id, 'status', { status: 'queued', ahead, family: job.family }); } catch { /* log gone */ }
    }
  }

  // After a turn ends, park the agent once it has stayed idle for the grace period (process per turn).
  _scheduleParkAfterTurn(id, entry) {
    clearTimeout(entry.parkTimer);
    entry.parkTimer = null; // null = nothing armed (heldIds' idea-305 re-arm reads it)
    if (entry.inflight > 0 || entry.turns < 1) return;
    this._armPark(id, entry, entry.configStale ? 0 : this.parkGraceMs); // a pending config change must not be served by the old process
  }

  // idea-349: true unless every live antigravity-cli agent is provably clean: no turn running, no held work, and (where
  // background work can exist) a post-turn probe that saw none. An agent still waiting on that probe (or parked-grace with an
  // unknown work state) counts as busy: its shell may be alive and the spawned `agy -p /usage` would announce its death.
  // The caller is not exempt: park() re-polls once a process is gone, so a refused poll is retried, never lost.
  _agyBusy(provider) {
    for (const e of this.live.values()) {
      const source = adapterProvider(e.provider);
      if (!PROVIDERS[source]?.usageTable || (provider !== undefined && source !== provider)) continue;
      if (e.inflight > 0 || (e.heldSince !== null && e.heldSince !== undefined)) return true;
      if (this._mayHoldWork(e) && e.work?.length !== 0) return true;
    }
    return false;
  }

  _armPark(id, entry, ms) {
    clearTimeout(entry.parkTimer);
    entry.parkTimer = setTimeout(() => {
      entry.parkTimer = null;
      if (this._shutDown || this.live.get(id) !== entry || entry.perms.size > 0 || !this._parkable(entry)) return;
      this._parkWhenClear(id, entry);
    }, ms);
    entry.parkTimer.unref?.();
  }

  // park() kills the whole tree, so a background shell the CLI left running (run_in_background: a full test suite, a
  // build) would die with no exit notice to the agent. Hold the park while one lives, re-check every parkHoldPollMs, and
  // act once it is gone (after one more grace, so the CLI can open its own turn on the finished task first): park, or, if the
  // agent ended its turn on that work and no turn ran since, wake it (_wakeAfterBackground, idea-112). Past parkHoldMaxMs the
  // park is forced and logged with what it kills (park-forced), so a held agent cannot keep its live slot forever.
  // Explicit stops (archive, shutdown, kill) still kill at once.
  _parkWhenClear(id, entry) {
    if (!this._mayHoldWork(entry)) { this.park(id); this._pump(); return; }
    if (this._heldTickCheap(id, entry)) return;
    this._probeWork(id, entry).then((work) => {
      if (work === null || this._shutDown || this.live.get(id) !== entry || entry.perms.size > 0 || !this._parkable(entry)) return; // a turn started or the agent went: its own idle re-arms
      if (entry.progress !== entry.idleProgress) { // events since the idle with no new turn (the CLI reporting a finished task on its own)
        entry.idleProgress = entry.progress;
        entry.work = null;
        this._scheduleParkAfterTurn(id, entry);
        return;
      }
      if (!work.length) {
        if (entry.heldSince === null) {
          if (entry.heldWork) { this._wakeAfterBackground(id, entry); return; } // idea-112: it ended its turn waiting on that work
          this.park(id); this._pump(); return;
        }
        entry.heldSince = null;
        entry.heldNow = null;
        entry.work = null;
        this._scheduleParkAfterTurn(id, entry);
        return;
      }
      const now = Date.now();
      if (entry.heldSince === null && this._drainRefusesHold(work)) { // a restart is draining: no NEW hold (ideas 198 + 186)
        const drain = this.drainState();
        this.store.append(id, 'park-drain-refused', { work, drain }); // the next send reads it (_parkedSpec) and tells the agent
        this.park(id);
        this._pump();
        return;
      }
      if (entry.heldSince === null) {
        entry.heldSince = now;
        entry.heldWork = work;
        this.store.append(id, 'park-held', { work, maxHoldMs: this.parkHoldMaxMs });
      }
      entry.heldProbedAt = now; // the back-off's last snapshot (_heldTickCheap)
      entry.heldNow = work; // what holds it NOW (heldWork keeps what the hold started on, for the wake text): heldIds' reality check
      const heldMs = now - entry.heldSince;
      if (heldMs >= this.parkHoldMaxMs) {
        this._forcePark(id, entry, 'max'); // logs and reports what this FRESH snapshot sees (entry.work, just settled)
        this._pump();
        return;
      }
      entry.work = null; // the next check takes a fresh snapshot
      this._armPark(id, entry, Math.min(this.parkHoldPollMs, this.parkHoldMaxMs - heldMs));
    }).catch((err) => { try { this.store.append(id, 'error', { message: `park: ${err.message}` }); } catch { /* log gone */ } }); // never an unhandled rejection in the runner
  }

  // The held-park back-off (cpu-profile-1114 fix 1). A hold past its first parkHoldSlowAfterMs takes a fresh snapshot
  // only every parkHoldSlowPollMs; the parkHoldPollMs ticks between check the pids of the shells the last snapshot saw
  // (the same reality check heldIds runs). All dead: the hold drops at once (park-held-dead, then one grace, a fresh
  // probe and the idea-112 wake or the park), so finished work is still noticed within one fast poll. Still alive:
  // re-armed, no snapshot. Falls through to the full probe when a snapshot is due, the hold is at parkHoldMaxMs (the
  // forced park kills what a FRESH snapshot sees), or the CLI emitted events while idle. The back-off resets with the hold:
  // heldSince is per hold (cleared by a new turn, a clean probe, the reality check and stopBackground). No pid check
  // (pidAlive null) or no known pid: the hold stands until the next snapshot. True when this tick needed no snapshot.
  _heldTickCheap(id, entry) {
    if (entry.heldSince === null || entry.heldSince === undefined || !Number.isFinite(entry.heldProbedAt)) return false;
    if (entry.progress !== entry.idleProgress) return false;
    const now = Date.now();
    const heldMs = now - entry.heldSince;
    const snapAt = entry.heldProbedAt + this.parkHoldSlowPollMs;
    if (heldMs < this.parkHoldSlowAfterMs || heldMs >= this.parkHoldMaxMs || now >= snapAt) return false;
    if (this._reconcileHeldEntry(id, entry)) return true; // its shells all died: dropped, the after-hold flow is armed
    this._armPark(id, entry, Math.min(this.parkHoldPollMs, snapAt - now, this.parkHoldMaxMs - heldMs));
    return true;
  }

  // idea-112: held background work exited, one more grace passed and no turn ran since (the CLI did not start one on its
  // own: ACP agents never can, a Claude CLI normally does and its 'running' clears heldWork first). The agent ended its turn
  // waiting on that work, so it is woken with a normal input (a real turn: the server sees turn_started/turn_ended, the lead
  // is told) instead of parked into silence. Not a hold: a draining runner still refuses any NEW background work the woken
  // turn starts (drain hook in-turn, _drainRefusesHold at its end). A send that throws falls back to the old park.
  _wakeAfterBackground(id, entry) {
    const work = entry.heldWork;
    const resolved = this._resolveRetiredLeadTarget(id);
    // M1: while a swap is in flight (predecessor not yet retired), defer the bg-wake instead of dropping it so an
    // abandoned swap (e.g. tab closed before retirement) never loses the old lead's background-shell wake.
    // Bounded by swapInFlightMaxMs via _resolveRetiredLeadTarget so polling terminates cleanly.
    if (resolved.inSwap) {
      clearTimeout(entry.parkTimer);
      const baseDelay = this.parkGraceMs > 0 ? Math.min(250, this.parkGraceMs) : 250;
      const delay = Number.isFinite(resolved.swapRemainingMs) ? Math.min(baseDelay, Math.max(10, resolved.swapRemainingMs)) : baseDelay;
      entry.parkTimer = setTimeout(() => {
        entry.parkTimer = null;
        if (this._shutDown || this.live.get(id) !== entry || !entry.heldWork) return;
        this._wakeAfterBackground(id, entry);
      }, delay);
      entry.parkTimer.unref?.();
      return;
    }
    clearTimeout(entry.parkTimer);
    entry.parkTimer = null;
    entry.heldWork = null;
    // u8-followups M2: if this lead was retired while holding background work, relay the completion notice to its live
    // successor instead of only logging RETIRED_BG_WAKE and dropping it. Degrade safely if no live successor exists.
    if (resolved.retired) {
      if (resolved.targetId) {
        if (this._isOwnerStopped(resolved.targetId, { failClosed: true })) {
          if (this.live.get(id) === entry && this._parkable(entry)) this.park(id);
          this._pump();
          return;
        }
        let predTitle = null;
        try { predTitle = this.status(id)?.meta?.title ?? null; } catch { /* best effort */ }
        this.store.append(id, 'bg-wake', { work, relayedTo: resolved.targetId });
        try {
          this.send(resolved.targetId, bgWakeRelayText(id, work, predTitle), { origin: 'bg-wake', backgroundFrom: id });
        } catch (err) {
          if (err?.code !== 'OWNER_STOPPED' && err?.ownerStopped !== true && err?.code !== 'OWNER_STOP_STATE_UNREADABLE') {
            try { this.store.append(id, 'error', { message: `bg-wake relay to ${resolved.targetId}: ${err.message}` }); } catch { /* log gone */ }
          }
        }
      } else {
        try { this.store.append(id, 'error', { message: `bg-wake: retired lead ${id} has no live successor; dropping background completion` }); } catch { /* log gone */ }
      }
      if (this.live.get(id) === entry && this._parkable(entry)) this.park(id);
      this._pump();
      return;
    }
    if (this._isOwnerStopped(id, { failClosed: true })) {
      if (this.live.get(id) === entry && this._parkable(entry)) this.park(id);
      this._pump();
      return;
    }
    this.store.append(id, 'bg-wake', { work });
    try { this.send(id, bgWakeText(work), { origin: 'bg-wake' }); this._pump(); } catch (err) { // pump: a wake queued behind a turn cap leaves this agent idle-parkable, so a job waiting for room may now fit
      if (err?.code !== 'OWNER_STOPPED' && err?.ownerStopped !== true && err?.code !== 'OWNER_STOP_STATE_UNREADABLE') {
        try { this.store.append(id, 'error', { message: `bg-wake: ${err.message}` }); } catch { /* log gone */ }
      }
      if (this.live.get(id) === entry && this._parkable(entry)) { this.park(id); this._pump(); }
    }
  }

  // Stops an idle agent's process tree but keeps its transcript; the next send() resumes it with --resume.
  park(id) {
    const entry = this.live.get(id);
    if (!entry?.handle) throw new Error(`agent ${id} is not running`);
    if (entry.status !== 'idle') throw new Error(`agent ${id} is ${entry.status}, only idle agents can be parked`);
    if (!entry.sessionId || !this.adapters[entry.provider]?.canPark) throw new Error(`agent ${id} cannot be parked`);
    entry.parked = true;
    clearTimeout(entry.parkTimer);
    entry.parkTimer = null;
    this._clearArchive(entry);
    this.store.append(id, 'parked', { sessionId: entry.sessionId, systemPrompt: entry.systemPrompt ?? null, ...parkedRulesField(entry.handle) });
    // idea-868: a park that only frees the live slot of an agent whose next prompt waits in the queue (_makeRoom) is tagged
    // `queued: true` (the server must not read it as a turn end; the fold keeps the pending inputs) and the log goes back to
    // `queued`, so status() still says queued and a runner restart re-enqueues that prompt (recoverQueued).
    const waiting = this.queue.find((j) => j.id === id);
    this.store.append(id, 'status', { status: 'parked', ...(waiting ? { queued: true } : {}) });
    if (waiting) {
      const ahead = Number.isInteger(waiting.ahead) && waiting.ahead >= 0 ? waiting.ahead : 0;
      waiting.logged = ahead;
      this.store.append(id, 'status', { status: 'queued', ahead, family: waiting.family });
    }
    this.live.delete(id);
    entry.handle.kill();
    this._reapAfterEnd(id, entry, 'park');
    this._triggerUsagePoll(adapterProvider(entry.provider), id); // idea-349: the retry a busy turn_done poll was refused for
  }

  // Drops a pending archive-stop (flag + kill timer): unarchive, park and exit all end that window.
  _clearArchive(entry) {
    if (!entry) return;
    entry.archiveWhenIdle = false;
    clearTimeout(entry.archiveTimer);
    entry.archiveTimer = null;
  }

  // idea-515 (Z1): a worker's process just ended (park, archive stop, exit). Listeners it leaked out of its tree (a dev server
  // started with `&` / Start-Process: the tool shell died, so the tree kill never reached it) are reaped reapDelayMs later by
  // this.reaper (runner/reap.mjs: env-token proof, never held work, never another agent's, fail closed). Protected: every live
  // agent's last-probed shells (held or not) and this entry's own last hold, the runner and its parent. Nothing is killed once
  // the agent is live again or the runner is shutting down. One reap per process (entry.reapArmed).
  // idea-1140: when the worker is really done (why 'exit' or 'stop' = archive), the job also asks for its leftovers: every
  // non-listener process still carrying its id + token outside every live CLI tree (headless Chromium's crashpad and helpers,
  // reparented to the subreaper), created before the end (runner/detached.mjs createLeftoverReaper). Not on 'park': a parked
  // worker resumes with the same token, and work it detached on purpose (`nohup suite &`, checked next turn) is still its
  // work; only its leaked listeners are reaped there, as before. If such work outlives a later exit or archive, that end reaps it
  // (an archive of the already-parked worker too: _reapArchivedNotLive).
  _cleanupWorkerTempDir(id, dir = this._workerTmpById.get(id)) {
    if (!dir) return;
    const root = this._workerTmpRootById.get(id);
    if (this._workerTmpById.get(id) === dir) {
      this._workerTmpById.delete(id);
      this._workerTmpRootById.delete(id);
    }
    removeWorkerTempDir(dir, { id, ...(root ? { root } : {}) });
  }

  _reapAfterEnd(id, entry, why, { keepTmp = false } = {}) {
    const leftovers = why === 'exit' || why === 'stop';
    const cleanTmp = leftovers && !keepTmp;
    const tmpDir = entry.workerTmpDir ?? (cleanTmp ? this._workerTmpById.get(id) : null);
    if (!this.reaper || entry.reapArmed || entry.role !== 'worker' || this._shutDown) {
      if (cleanTmp && tmpDir && entry.role === 'worker') {
        entry.workerTmpDir = null;
        this._cleanupWorkerTempDir(id, tmpDir);
      }
      return;
    }
    const token = this.tokensById.get(id);
    if (!token) {
      if (cleanTmp && tmpDir) {
        entry.workerTmpDir = null;
        this._cleanupWorkerTempDir(id, tmpDir);
      }
      return;
    }
    entry.reapArmed = true;
    const endedAt = Date.now();
    const cliPid = Number.isInteger(entry.handle?.pid) ? entry.handle.pid : null;
    const shellPids = (e) => [e.heldNow, e.heldWork, e.work].flatMap((w) => (Array.isArray(w) ? w : [])).map((w) => w?.pid);
    const own = shellPids(entry);
    // Review L2: not live is not enough: the agent may have been started again since this end (resumed, then parked or exited
    // again inside reapDelayMs). That later process's end arms its own reap; this one never kills.
    const gen = this._startGen.get(id) ?? 0;
    const stillOk = () => !this._shutDown && !this.live.has(id) && (this._startGen.get(id) ?? 0) === gen;
    const report = (res) => {
      const lo = res.leftovers;
      const loAny = !!lo && (lo.reaped?.length || lo.skipped?.length || lo.error);
      if (!(res.reaped?.length || res.skipped?.length || res.error || loAny)) return;
      try { this.onReap?.({ id, why, team: entry.team, lane: entry.lane, reaped: res.reaped ?? [], skipped: res.skipped ?? [], ...(res.error ? { error: res.error } : {}), ...(loAny ? { leftovers: { reaped: lo.reaped ?? [], skipped: lo.skipped ?? [], ...(lo.error ? { error: lo.error } : {}) } } : {}) }); } catch { /* reporting is best effort */ }
    };
    const t = setTimeout(() => {
      if (!stillOk()) return; // resumed (its new process owns the tree now) or shutting down: nothing to reap
      const protectedPids = [...own, ...[...this.live.values()].flatMap(shellPids), process.pid, process.ppid].filter((p) => Number.isInteger(p) && p > 0);
      const job = { agentId: id, token, since: this._tokenAt.get(id) ?? 0, endedAt, protectedPids, cliPid, stillOk, ...(leftovers ? { leftovers: true, liveCliPids: this._liveCliPids(), selfPid: process.pid } : {}) };
      Promise.resolve().then(() => this.reaper(job)).then(report, (err) => report({ error: String(err?.message ?? err) })).finally(() => {
        if (cleanTmp && tmpDir && stillOk()) {
          entry.workerTmpDir = null;
          this._cleanupWorkerTempDir(id, tmpDir);
        }
      });
    }, this.reapDelayMs);
    t.unref?.();
  }

  // Review M2: archiving a worker that is not live (it auto-parked, or exited) reaches no _stopKeepingSession, so its
  // leftovers are reaped from here: this runner lifetime still holds its token, the folded role says worker. endedAt = now.
  _reapArchivedNotLive(id) {
    if (this._shutDown || this.live.has(id)) return;
    if (!this.reaper || !this.tokensById.has(id)) {
      this._cleanupWorkerTempDir(id);
      return;
    }
    let fold = null;
    try { fold = this._fold(id); } catch { this._cleanupWorkerTempDir(id); return; }
    const meta = fold?.meta ?? {};
    const stub = { handle: null, role: roleOf(meta), team: meta.team ?? meta.labels?.team ?? null, lane: meta.lane ?? meta.labels?.lane ?? null };
    this._reapAfterEnd(id, stub, 'stop');
  }

  // Ends an agent's process for good measure but leaves it resumable: with a session it is logged as parked (so unarchive + send
  // resumes it) even when mid-turn or still starting; without one the kill logs a plain exit. Frees its live and turn slots.
  _stopKeepingSession(id, entry, cause = 'stop') {
    clearTimeout(entry.parkTimer);
    this._clearArchive(entry);
    this._releaseOverCap(entry, Infinity); // any owner/digest over-cap turns end with the session stop
    if (!entry.handle || this.live.get(id) !== entry) return;
    entry.stopCause = cause;
    entry.stopKilling = true;
    entry.killSent = true;
    if (entry.sessionId && this.adapters[entry.provider]?.canPark) {
      entry.parked = true;
      this.store.append(id, 'parked', { sessionId: entry.sessionId, systemPrompt: entry.systemPrompt ?? null, ...parkedRulesField(entry.handle) });
      this.store.append(id, 'status', { status: 'parked' });
      this.live.delete(id);
      entry.handle.kill();
      this._reapAfterEnd(id, entry, 'stop');
    } else entry.handle.kill(); // onExit logs the exit and frees the slot (and arms the reap)
  }

  // The current fold of a log for the resume paths (idea-307): _parkedSpec / _lostSpec / _unstartedPlan / _cutTurn used to parse
  // the whole log synchronously on every send/resume (loop-lag 302). _fold is stat-validated and incremental (only bytes appended
  // since the last fold are read; after a boot, since the fold index's offset), and its spec fields (fold-index.mjs newSpecFold)
  // fold exactly what those loops computed. Same complete lines as store.read: a partial last line is in neither.
  _specFold(id) { return this.store.exists(id) ? this._fold(id) : null; }

  // A copy of the folded meta: a spec's meta goes to callers (entries, jobs) and must never alias the cached fold.
  static _metaCopy(f) { return structuredClone(f.meta ?? {}); }

  // The created event's systemPrompt (the fold drops role prompts): the log's first event only, i.e. a full read's events[0].
  // Read in 64KB slices until that event (each slice completes at least one line, however long): store.read(id, 0, 1) would
  // read and copy a whole 1MB chunk to parse one line (4ms a call on a big log). Same event: the first complete line with seq >= 0.
  _createdPrompt(id) {
    for (let off = 0; ;) {
      const r = this.store.readFrom(id, off, 0, 1, null, 1 << 16);
      if (r.events.length) return r.events[0].systemPrompt;
      if (r.end <= off) return undefined; // end of the complete lines: no such event
      off = r.end;
    }
  }

  // The parked event the fold picked: that one line, read by seq via the store's sparse index. Trusted only
  // when every seq in the log rose strictly (f.seqMono: the event with that seq is unique) and the line read is that same event;
  // anything else (a hand-edited log: duplicate, missing or gapped seqs) falls back to the full scan the fold replaced.
  _parkedEvent(id, f) {
    const park = f.park;
    if (f.seqMono && Number.isSafeInteger(park.seq) && park.seq >= 0) {
      const e = this.store.read(id, park.seq, 1)[0];
      if (e?.type === 'parked' && e.seq === park.seq && e.ts === park.ts && e.sessionId === park.sessionId) return e;
    }
    let parked = null;
    for (const e of this.store.read(id)) {
      if (e.type === 'parked') parked = e;
      else if (e.type === 'status' && e.status !== 'parked' && e.status !== 'queued') parked = null;
    }
    return parked;
  }

  // Resume spec for a parked agent, read from its log so it survives a runner restart. Null if not parked.
  // Meta: the created meta with every later meta patch folded in (labels merged), the same way the summary does, so a resume
  // uses the current meta. A park-drain-refused / bg-stopped no (non-steer-only) input has seen yet: the next send tells the agent.
  _parkedSpec(id) {
    const f = this._specFold(id);
    if (!f || f.exit || f.archived) return null;
    const parked = f.park;
    if (parked?.sessionId === null && Number.isSafeInteger(parked.seq)) {
      const event = this.store.read(id, parked.seq, 1)[0];
      if (event?.type === 'parked' && event.seq === parked.seq && event.ts === parked.ts && typeof event.retryText === 'string') {
        const meta = Runner._metaCopy(f);
        return { provider: f.created.provider, model: effModel(f.created, meta), cwd: f.created.cwd, meta, systemPrompt: event.systemPrompt, retryText: event.retryText };
      }
    }
    if (!parked || typeof parked.sessionId !== 'string' || !parked.sessionId || parked.sessionId.startsWith('-')) return null;
    const c = f.created;
    const meta = Runner._metaCopy(f);
    const { refused, stopped } = f;
    const parkedEv = parked.prompt ? this._parkedEvent(id, f) : null;
    const resendRules = typeof parked.resendRules === 'boolean' ? parked.resendRules : (typeof parkedEv?.resendRules === 'boolean' ? parkedEv.resendRules : undefined);
    const resendPrimer = parked.resendPrimer === true || parkedEv?.resendPrimer === true;
    return { provider: c.provider, model: effModel(c, meta), cwd: c.cwd, meta, systemPrompt: parkedEv?.systemPrompt ?? undefined, resume: parked.sessionId, ...(resendRules !== undefined ? { resendRules } : {}), ...(resendPrimer ? { resendPrimer: true } : {}), ...(refused ? { drainNotice: drainNoticeText(refused.drain ?? {}, Array.isArray(refused.work) ? refused.work : []) } : {}), ...(stopped?.work?.length ? { bgStopNotice: bgStopNoticeText(stopped.work) } : {}) };
  }

  // idea-2821: closed and cannot come back in place (server toAgent: exited/lost -> "closed", and resumable false), read now.
  _closedForGood(id) {
    const st = this.status(id);
    return !!st && (st.status === 'exited' || st.status === 'lost') && st.resumable !== true;
  }

  // Whether a closed agent can come back in place (same id + session). Mirrors the resume endpoint's 409 condition
  // (_lostSpec/_parkedSpec): a saved session event, no exit, no archive, and an adapter that can resume. Exposed on the
  // status record so the server can tell "closed (resumable, live)" from "closed (retired, replace it)".
  _resumable(f) {
    if (!f || f.exit || f.archivedAt) return false;
    const sid = f.sessionId;
    if (!sid || typeof sid !== 'string' || sid.startsWith('-')) return false;
    return !!this.adapters[f.created?.provider]?.canPark;
  }

  // Resume spec for a lost agent (runner restarted while it was idle/running): the log's last session id, if no exit/archive.
  _lostSpec(id) {
    if (!this.store.exists(id) || this.live.has(id)) return null;
    const f = this._fold(id);
    if (!f || f.exit) return null;
    const sessionId = f.sessionId ?? null;
    const c = f.created;
    if (f.archived || !sessionId || typeof sessionId !== 'string' || sessionId.startsWith('-') || !this.adapters[c?.provider]?.canPark) return null;
    const meta = Runner._metaCopy(f);
    return { provider: c.provider, model: effModel(c, meta), cwd: c.cwd, meta, systemPrompt: this._createdPrompt(id) ?? undefined, resume: sessionId };
  }

  // H2: single atomic durable event that both consumes the exact managed input seq in foldEvent and settles pre-delivery cancellation.
  _dropManagedCompactPreDelivery(id, { seq, sessionId = null, reason = 'pre-delivery-drop' }) {
    if (!Number.isSafeInteger(seq)) return false;
    this.store.append(id, 'compacting', {
      active: false,
      result: 'cancelled',
      trigger: 'manual',
      preDelivery: true,
      reason,
      compactInputSeq: seq,
      ...(sessionId ? { sessionId } : {}),
    });
    return true;
  }

  // H1 (idea-4285): transient server-managed /compact inputs never replay unguarded across a runner restart.
  // Drop only `compactManaged: true` pending entries with a single atomic durable event while leaving ordinary queued work untouched.
  _cancelManagedCompactsOnRecovery(id) {
    if (!this.store.exists(id) || this.live.has(id) || this.queue.some((j) => j.id === id)) return 0;
    const f = this._fold(id);
    const managed = (f?.pending ?? []).filter((p) => p.compactManaged === true && Number.isSafeInteger(p.seq));
    if (!managed.length) return 0;
    for (const p of managed) {
      this._dropManagedCompactPreDelivery(id, { seq: p.seq, sessionId: p.compactSessionId, reason: 'runner-recovery' });
    }
    return managed.length;
  }

  // An agent whose log ends in a `queued` status never got its turn: nothing was delivered after the queued events. The runner's
  // queue is in memory, so a runner restart drops the job while the log still says queued. Returns the spec to start it (fresh
  // or, when a session was recorded, resumed) and the inputs logged since the last real status, or null if it is not that case.
  _unstartedPlan(id) {
    if (!this.store.exists(id) || this.live.has(id) || this.queue.some((j) => j.id === id)) return null; // a queued job already owns these inputs
    this._cancelManagedCompactsOnRecovery(id);
    // From the fold (idea-307): lastState = the last status, or 'exited' after an exit; pending = the text inputs (not steer-only:
    // those never start a turn) after the last non-queued status (inputs before it were delivered).
    const f = this._fold(id);
    const c = f?.created;
    if (c?.type !== 'created' || !this.adapters[c.provider]) return null;
    if (f.lastState !== 'queued' || f.archived) return null;
    const inputs = f.pending;
    if (!inputs.length) return null;
    const meta = Runner._metaCopy(f);
    if (isRetiredMeta(meta)) return null; // retirePredecessors / confirmTakeover only relabel the role (never archive): a former-lead stays dead
    const statusTs = f.lastStatus?.ts ?? 0;
    if (this.queueMaxAgeMs > 0 && Date.now() - statusTs > this.queueMaxAgeMs) return null; // stale: a days-old input must not run on a whim
    const supersededBy = this._successorOf(id, meta);
    const sessionId = f.sessionId ?? null;
    const resumable = sessionId && !sessionId.startsWith('-') && this.adapters[c.provider]?.canPark;
    return {
      spec: { provider: c.provider, model: effModel(c, meta), cwd: c.cwd, meta, systemPrompt: this._createdPrompt(id) ?? undefined, ...(resumable ? { resume: sessionId } : {}) },
      text: inputs.map((e) => e.text).join('\n\n'),
      owner: inputs.some((e) => isOwnerInputRow({ ...e, type: 'input' })),
      ts: inputs[0].ts ?? 0,
      supersededBy,
    };
  }

  // idea-869: the unstarted inputs of `plan` (_unstartedPlan, same fold) one by one as { text, seq, own }, for turnGroups: a
  // slash command among them must stay a turn of its own, and each turn's job must know which logged inputs it delivers.
  // plan.text keeps its full-read shape (idea-307's legacy-spec invariant); this falls back to it (no seqs: legacy bookkeeping).
  // A cut turn's continue (`resume`) goes first: resume() queued it ahead of the owed inputs logged before it (lower seq), so
  // a restart while both sit queued must not run an owed input (or a /compact) before the interrupted turn is continued.
  _pendingTexts(id, plan) {
    const inputs = this._fold(id)?.pending;
    const items = Array.isArray(inputs)
      ? inputs.map((e) => ({
          ...mergeWakeFields(e),
          text: e.text,
          seq: e.seq,
          own: e.own === true,
          ...(e.resume === true ? { resume: true } : {}),
          ...(e.serverPing === true ? { serverPing: true } : {}),
          ...(e.origin === 'bg-wake' ? { bgWake: true } : {}),
        }))
      : [];
    if (!items.length || items.map((e) => e.text).join('\n\n') !== plan.text) return [plan.text];
    return [...items.filter((e) => e.resume), ...items.filter((e) => !e.resume)];
  }

  // idea-869: the delivery bookkeeping of one turn group's job. A job that is a turn of its own (ownTurn), or that carries an
  // input logged as owed to one (`own`), names the last input seq it delivers (`upTo`): _deliverJob/_failJob log an
  // `inputs-consumed` marker for it, the only thing that takes such inputs off the fold's pending (a status of another turn
  // never does). Untagged inputs re-admitted as a later turn of their own (an older runner's coalesced queue split here)
  // are tagged now with one `inputs-held` line, so the turn before them does not read as their delivery.
  _turnJob(id, g, ownTurn) {
    const inputs = g.inputs ?? [];
    const origin = wakeRecord(...inputs);
    if (!inputs.length || !(ownTurn || inputs.some((i) => i.own))) return origin;
    const untagged = ownTurn ? inputs.filter((i) => !i.own).map((i) => i.seq) : [];
    if (untagged.length) this.store.append(id, 'inputs-held', { seqs: untagged });
    return { ...origin, upTo: Math.max(...inputs.map((i) => i.seq)) };
  }

  // idea-869: logs that the job's inputs left the queue (delivered, failed or dropped), for the fold's pending (_turnJob).
  _consumed(job, how) {
    if (job.upTo === undefined) return;
    try { this.store.append(job.id, 'inputs-consumed', { ...wakeRecord(job), upTo: job.upTo, ...(how ? { how } : {}) }); } catch { /* log gone */ }
  }

  // idea-869: the inputs still owed to turns of their own (the fold's pending tagged `own`) that no job carries: the previous
  // runner went away while they waited behind their agent's OPEN turn. Such a job logs no `queued` line (_announceQueue), so
  // the log ends running/starting and _unstartedPlan (queued logs only) never sees them. Every path that brings the agent back
  // takes them over (resume: behind a cut turn's continue; send: ahead of its text): queued again as jobs that consume them
  // (deliverable), or dropped with an `inputs-consumed` marker (_dropOwed) when the agent may not act on them (exited,
  // archived, retired, superseded, or stale: the bounds of _unstartedPlan/_cutTurn). Either way none stays in the fold's
  // pending, where a later queued restart would replay it. Null: nothing owed, or a live process / queued job has them.
  _owedOwn(id) {
    if (!this.store.exists(id) || this.live.has(id) || this.queue.some((j) => j.id === id)) return null;
    this._cancelManagedCompactsOnRecovery(id);
    this._discardPreStopAutoWakes(id);
    const f = this._fold(id);
    const own = (f?.pending ?? []).filter((p) => p.own === true && Number.isSafeInteger(p.seq));
    if (!own.length) return null;
    const meta = f.meta ?? {};
    const stale = this.queueMaxAgeMs > 0 && Date.now() - (f.lastStatus?.ts ?? 0) > this.queueMaxAgeMs;
    return {
      items: own.map((p) => ({
        ...mergeWakeFields(p),
        text: p.text,
        seq: p.seq,
        own: true,
        ...(p.serverPing === true ? { serverPing: true } : {}),
        ...(p.origin === 'bg-wake' ? { bgWake: true } : {}),
      })),
      upTo: Math.max(...own.map((p) => p.seq)),
      owner: own.some((p) => isOwnerInputRow({ ...p, type: 'input' })),
      deliverable: !f.exit && !f.archived && !stale && !isRetiredMeta(meta) && !this._successorOf(id, meta),
    };
  }

  _dropOwed(id, owed) {
    try { this.store.append(id, 'inputs-consumed', { upTo: owed.upTo, how: 'dropped' }); } catch { /* log gone */ }
  }

  // idea-869: queues owed inputs (_owedOwn) as one job per turn group, in input order. behind: after a job of this agent (a cut
  // turn's continue), so every group is a turn of its own. Each job names its inputs (_turnJob: upTo) and consumes them.
  _admitOwed(id, spec, owed, behind) {
    const admittedStopSeq = this._getOwnerOrder(id).latestStopSeq;
    turnGroups(owed.items).forEach((g, i) => {
      const ownTurn = behind || i > 0;
      const isAutoWake = g.serverPing === true || g.bgWake === true;
      const maxSeq = g.inputs?.length ? Math.max(...g.inputs.map((x) => x.seq)) : undefined;
      const job = {
        id, spec, family: providerFamily(spec.provider), needsTurn: true, kind: 'send', owner: owed.owner, digest: this._isDigest(id, spec), text: g.text, images: [],
        run: () => this._deliverJob(job), ...(g.slash ? { slash: true } : {}), ...(ownTurn ? { ownTurn: true } : {}), ...(g.serverPing ? { serverPing: true } : {}), ...(g.bgWake ? { bgWake: true } : {}), ...(Number.isSafeInteger(maxSeq) ? { inputSeq: maxSeq } : {}), ...(isAutoWake ? { admittedStopSeq } : {}), ...this._turnJob(id, g, ownTurn),
      };
      this._admit(job);
    });
  }

  // A lead/Buddy whose replacement was spawned while it sat queued is superseded, whatever became of the replacement (it may have
  // exited, been archived or itself retired by the time of a restart). Reviving the old one would make `vs who lead` CONFLICT.
  // Superseded = any NEWER agent (created later; id breaks a tie) in the same team + lane + role family (lead/former-lead,
  // brainstorm/former-brainstorm; Buddies also the same topic). Workers and lane-less agents have no successor. Returns its id or null.
  _successorOf(id, meta) {
    const family = roleFamily(meta);
    const lane = meta?.lane;
    if ((family !== 'lead' && family !== 'brainstorm') || !lane) return null;
    const team = meta.team ?? null;
    const topic = family === 'brainstorm' ? (meta.labels?.topic ?? meta.topic ?? null) : null;
    const mine = this._fold(id)?.created?.ts ?? 0;
    for (const other of this.store.ids()) {
      if (other === id) continue;
      let f = null;
      // Warm after recoverQueued's boot pass: use the cached fold (no stat, no log read); only an agent never folded is read.
      try { f = this._foldsWarm ? (this.folds.get(other) ?? this._fold(other)) : this._fold(other); } catch { continue; }
      if (!f?.created) continue;
      const ts = f.created.ts ?? 0;
      if (ts < mine || (ts === mine && other < id)) continue;
      const m = f.meta ?? {};
      if (roleFamily(m) !== family || m.lane !== lane || (m.team ?? null) !== team) continue;
      if (family === 'brainstorm' && (m.labels?.topic ?? m.topic ?? null) !== topic) continue;
      return other;
    }
    return null;
  }

  // Runner boot: re-enqueues every agent that was queued (turn cap) when the previous runner went away, in their original
  // order (oldest unstarted input first; owner jobs still jump non-owner ones). Idempotent: the job's start logs a
  // non-queued status, which moves the log's cut past the input, so a second boot never replays it. Returns the ids re-enqueued.
  // `shouldAdmit()` is asked once, after the fold pass (the slow part of a boot): false (this runner lost runner.lock while it
  // folded, P0 11-15) admits nothing, so two runners never start the same queued turn.
  recoverQueued({ shouldAdmit } = {}) {
    const plans = [];
    this._foldsWarm = false;
    const tm = this.bootFoldMs = { prefold: this._prefoldMs, load: 0, pass: 0, stat: 0, seed: 0, read: 0, tokens: 0, plans: 0, admit: 0 };
    this._prefoldMs = 0;
    let t = performance.now();
    const lap = (k) => { const now = performance.now(); tm[k] += now - t; t = now; };
    this._loadFoldIndex(); // each log's fold resumes from the last saved one (fold-index.mjs): only bytes appended since are read
    lap('load');
    this._passMs = tm;
    try {
      for (const id of this.store.ids()) { try { this._fold(id); } catch { /* unreadable log: skipped below too */ } } // one boot pass; later successor checks read the cache
    } finally { this._foldSeed = null; this._passMs = null; } // entries of logs that are gone are dropped; no later _fold reads a seed
    lap('pass');
    this._foldsWarm = true;
    if (shouldAdmit && !shouldAdmit()) return [];
    const seats = this._recoverSeats(); // before tokens and plans: a seat is never replayed, re-tokened or resumed by a restart
    this.mintBootTokens(); // from the same pass: every agent that may still act verifies from the first request after a restart
    lap('tokens');
    for (const id of this.store.ids()) {
      let plan = null;
      try {
        // Before the generic age cutoff or a fresh slot can hide an expired wait.
        if (seats.has(id)) continue;
        if (this.folds.get(id)?.ownerInputs.size) this._failOwnerInputs(id);
        this._cancelManagedCompactsOnRecovery(id);
        this._discardPreStopAutoWakes(id);
        if (this.folds.get(id)?.lastState === 'queued' && this._timeoutReview(id, Date.now())) continue;
        plan = this._unstartedPlan(id);
      } catch (err) { console.error('queue recovery failed', id, err); }
      if (!plan) continue;
      if (plan.supersededBy) continue;
      plans.push({ id, plan });
    }
    lap('plans');
    // Owner inputs take the free slots first (they would have jumped the queue), then oldest first.
    // Digests next (idea-203): they keep their queue priority across a runner restart.
    const rank = (p) => (p.plan.owner ? 0 : isDigestMeta(p.plan.spec.meta) ? 1 : 2);
    plans.sort((a, b) => rank(a) - rank(b) || a.plan.ts - b.plan.ts);
    for (const { id, plan } of plans) {
      // idea-869: one job per turn group, in input order (a queued /compact stays its own turn after the restart too).
      // A cut turn's continue (g.resume, first: _pendingTexts) keeps _continueJob's unwedge retry, as resume() queued it.
      let admittedStopSeq = 0;
      let stopEventSeq = 0;
      let stoppedNow = false;
      try {
        admittedStopSeq = this._getOwnerOrder(id).latestStopSeq;
        stopEventSeq = this._fold(id)?.ownerStopEventSeq ?? 0;
        stoppedNow = this._isOwnerStopped(id, { failClosed: true });
      } catch (err) {
        console.error('queue recovery stop-state read failed', id, err);
        continue;
      }
      let admittedIdx = 0;
      turnGroups(this._pendingTexts(id, plan)).forEach((g) => {
        const isAutoWake = g.serverPing === true || g.bgWake === true;
        const isStopSuppressed = isAutoWake || g.resume === true;
        const maxSeq = g.inputs?.length ? Math.max(...g.inputs.map((x) => x.seq)) : undefined;
        if (isStopSuppressed && (stoppedNow || (stopEventSeq > 0 && (!Number.isSafeInteger(maxSeq) || maxSeq <= stopEventSeq)))) {
          const seqs = (g.inputs ?? []).map((x) => x.seq).filter(Number.isSafeInteger);
          try { this.store.append(id, 'inputs-consumed', { ...(seqs.length ? { upTo: Math.max(...seqs), seqs } : {}), how: 'dropped', ...wakeRecord(...(g.inputs ?? [])) }); } catch { /* log gone */ }
          this._restoreStatusAfterDrop(id);
          return;
        }
        const i = admittedIdx++;
        const job = { id, spec: plan.spec, family: providerFamily(plan.spec.provider), needsTurn: true, kind: 'send', owner: plan.owner, digest: isDigestMeta(plan.spec.meta), text: g.text, images: [], run: () => { this._deliverJob(job); if (job.deliveryResult === 'dropped') return; const e = g.resume ? this.live.get(id) : null; if (e) e.continueJob = job; }, ...(g.slash ? { slash: true } : {}), ...(i > 0 ? { ownTurn: true } : {}), ...(g.resume === true ? { resume: true } : {}), ...(g.serverPing ? { serverPing: true } : {}), ...(g.bgWake ? { bgWake: true } : {}), ...(Number.isSafeInteger(maxSeq) ? { inputSeq: maxSeq } : {}), ...(isStopSuppressed ? { admittedStopSeq } : {}), ...this._turnJob(id, g, i > 0) };
        job.reviewCheckAt = plan.ts + REVIEW_TIMEOUT_MS;
        this._admit(job);
      });
    }
    lap('admit');
    return plans.map((p) => p.id);
  }

  // @Dra seat fix4 M2: a mock seat (runner/seat-transcript.mjs) is one owner request: the VS server's dispatch for it died with
  // the previous runner (its waitForFinish failed or will), and its scrub may arrive late or never. Replaying its queued prompt
  // here would start Claude on an abandoned request, after which a delayed server scrub races the turn. So the boot pass never
  // replays a seat: every unarchived seat is archived (= its queue and pending inputs dropped, its log scrubbed and sealed) and
  // every archived one re-sealed (later appends scrubbed at write time). Returns the ids of every seat (the plan loop skips them).
  _recoverSeats() {
    const seats = new Set();
    for (const id of this.store.ids()) {
      let f = null;
      try { f = this.folds.get(id) ?? this._fold(id); } catch { continue; }
      if (!f?.created || !isSeatTranscript(f.meta)) continue;
      seats.add(id);
      if (f.archived) { this._sealedSeats.add(id); continue; }
      try { this.archive(id); } catch (err) { console.error('seat recovery: archive failed', id, err?.message ?? err); }
    }
    return seats;
  }

  // Brings a parked or lost agent back in place (same id, same log), sending nothing but a cut turn's continue. False if it can't be resumed.
  // A resume needs no turn slot, only a live-process slot; it may queue like a send.
  // A queued job for it (recoverQueued's, a continue, a send) already brings it back: a second resume adds nothing.
  // A turn the previous runner cut continues (idea-126). Otherwise, for an adapter with lazyResume (claude, idea-122), there is
  // nothing to start: it is marked parked and the next send resumes the session.
  resume(id, origin = {}, opts = {}) {
    if (opts.ownerActionSeq !== undefined) {
      if (!Number.isSafeInteger(opts.ownerActionSeq) || opts.ownerActionSeq <= 0) {
        throw Object.assign(new Error('ownerActionSeq must be a positive integer'), { status: 400 });
      }
      if (this.store.exists(id)) {
        const st = this._getOwnerOrder(id);
        if (st.latestStopSeq > opts.ownerActionSeq) throw ownerStoppedSupersedeError(id, 'resume');
        if (opts.ownerActionSeq > st.seq) {
          this._persistOwnerOrder(id, { seq: opts.ownerActionSeq, latestStopSeq: st.latestStopSeq, latestResumeSeq: st.latestResumeSeq }, 'resume');
          st.seq = opts.ownerActionSeq;
        }
      }
    }
    return this._withBudget(id, undefined, () => {
      if (Number.isSafeInteger(opts.ownerActionSeq) && this.store.exists(id)) {
        const st = this._getOwnerOrder(id);
        if (st.latestStopSeq > opts.ownerActionSeq) throw ownerStoppedSupersedeError(id, 'resume');
      }
      const ok = this._resumeAgent(id, origin);
      if (ok && Number.isSafeInteger(opts.ownerActionSeq) && this.store.exists(id)) {
        const st = this._getOwnerOrder(id);
        if (st.latestStopSeq > opts.ownerActionSeq) throw ownerStoppedSupersedeError(id, 'resume');
        const nextSeq = Math.max(st.seq, opts.ownerActionSeq);
        const nextResumeSeq = Math.max(st.latestResumeSeq, opts.ownerActionSeq);
        if (nextSeq > st.seq || nextResumeSeq > st.latestResumeSeq) {
          this._persistOwnerOrder(id, { seq: nextSeq, latestStopSeq: st.latestStopSeq, latestResumeSeq: nextResumeSeq }, 'resume-commit');
          st.seq = nextSeq;
          st.latestResumeSeq = nextResumeSeq;
        }
        const cur = projectedLabels(this._fold(id)?.meta);
        const prevStopped = String(cur[OWNER_STOPPED_LABEL] ?? '').trim();
        const prevSeq = parseOwnerActionSeq(cur[OWNER_ACTION_SEQ_LABEL]);
        const nextLabelSeq = Math.max(opts.ownerActionSeq, prevSeq);
        if (!prevStopped && nextLabelSeq > prevSeq) {
          this.store.append(id, 'meta', {
            patch: { labels: { [OWNER_ACTION_SEQ_LABEL]: String(nextLabelSeq) } },
          });
        }
      }
      return ok;
    });
  }

  _resumeAgent(id, origin = {}) {
    if (this.live.has(id) || this.queue.some((j) => j.id === id)) return true;
    // idea-3186 Race 2 (H3): refuse resume only for a lead caught mid-swap, not every retired lead.
    if (this._resolveRetiredLeadTarget(id).inSwap) return false;
    const parked = this._parkedSpec(id);
    const spec = parked ?? this._lostSpec(id);
    if (!spec) return false;
    return this._wakeLocked(id, spec.cwd, () => this._resumeSpec(id, parked, spec, origin)); // idea-3484b: never into a tree mid-sweep
  }

  _resumeSpec(id, parked, spec, origin) {
    if (origin?.wakeOrigins?.length) this.store.append(id, 'resume-origin', wakeRecord(origin));
    // idea-869: inputs owed to turns of their own that waited behind the turn the restart cut (_owedOwn), read before anything
    // below is logged. A fresh queued log is recoverQueued's/the next send's (_unstartedPlan carries all its inputs).
    const owed = this._unstartedPlan(id) ? null : this._owedOwn(id);
    if (!parked && this._cutTurn(id, spec.meta)) {
      // The cut turn is closed first (tagged: never a completed turn on the server): the inputs before it were delivered, so
      // a runner restart while the continue sits queued replays only what comes after it (recoverQueued's cut).
      this.store.append(id, 'status', { status: 'lost', resume: true, reason: 'turn cut by a runner restart; continuing' });
      const contEv = this.store.append(id, 'input', { text: CONTINUE_PROMPT, resume: true });
      this._admit(this._continueJob(id, spec, CONTINUE_PROMPT, false, { inputSeq: contEv?.seq }));
      if (owed?.deliverable) this._admitOwed(id, spec, owed, true); // each its own turn after the continue (as they were queued)
      else if (owed) this._dropOwed(id, owed);
      return true;
    }
    if (owed?.deliverable) { this._admitOwed(id, spec, owed, false); return true; } // they bring the agent back, as a send would
    if (owed) this._dropOwed(id, owed); // the turn is not continued (stale, retired, superseded): neither are they
    if (this.adapters[spec.provider]?.lazyResume) {
      if (!parked) {
        this.store.append(id, 'parked', { sessionId: spec.resume, systemPrompt: spec.systemPrompt ?? null });
        this.store.append(id, 'status', { status: 'parked', resume: true });
      }
      return true;
    }
    this._admit({ id, spec, family: providerFamily(spec.provider), needsTurn: false, run: () => { const e = this._resume(id, spec, { promptless: true }); if (e) this._settleResume(id, e); } });
    return true;
  }

  // A send job carrying a cut turn's continue. Its entry keeps the job, so an unwedge retry of a continue stuck in its resume
  // handshake re-delivers the same text (a send coalesced into it included) instead of dropping it.
  _continueJob(id, spec, text, owner = false, extra = {}) {
    const admittedStopSeq = Number.isSafeInteger(extra.admittedStopSeq)
      ? extra.admittedStopSeq
      : this._getOwnerOrder(id).latestStopSeq;
    const job = {
      ...wakeRecord(this._fold(id)?.wake), id, spec, family: providerFamily(spec.provider), needsTurn: true, kind: 'send', owner, resume: true, admittedStopSeq,
      ...(Number.isSafeInteger(extra.inputSeq) ? { inputSeq: extra.inputSeq } : {}),
      text, images: [],
      run: () => { this._deliverJob(job); if (job.deliveryResult === 'dropped') return; const e = this.live.get(id); if (e) e.continueJob = job; },
    };
    return job;
  }

  // Whether the log says a turn was open when the previous runner went away: its last status is `running`, or an untagged
  // `starting` (a send's resume had taken the turn slot). Never for an agent that may no longer act (retired, superseded),
  // an owner-stopped lead (or a turn cut before a durable Stop), or a turn older than queueMaxAgeMs (same bound as recoverQueued).
  _cutTurn(id, meta) {
    const fold = this._fold(id);
    const last = fold?.lastStatus ?? null; // the log's last status event (fold, idea-307)
    if (!last || last.reviewTimedOut || !(last.status === 'running' || (last.status === 'starting' && last.resume !== true))) return false;
    if (this.queueMaxAgeMs > 0 && Date.now() - (last.ts ?? 0) > this.queueMaxAgeMs) return false;
    if (this._isOwnerStopped(id, { failClosed: true })) return false;
    const stopEventSeq = fold?.ownerStopEventSeq ?? 0;
    if (stopEventSeq > 0 && (!Number.isSafeInteger(last.seq) || last.seq <= stopEventSeq)) return false;
    return !isRetiredMeta(meta) && !this._successorOf(id, meta);
  }

  // A resume sends nothing, so no adapter ever reports a turn: the agent would read `starting` forever and, never idle, would
  // never park (idea-109). Once the adapter is ready (ACP: its session handshake resolved; claude: survived its settle window)
  // it is idle, as after a turn, and the normal after-turn park takes over. Its `starting` and `idle` carry `resume: true`:
  // process lifecycle, not a turn, so the server never reads them as a completed turn (no digest, no takeover confirm).
  // A send that arrived meanwhile owns the status instead: delivered (a turn is open) or queued behind a turn cap (its
  // `queued` must stay the log's last status, or a runner restart would drop the prompt and the park would kill the agent).
  _settleResume(id, entry) {
    Promise.resolve(entry.handle?.ready).then(() => {
      if (this.live.get(id) !== entry || entry.parked || entry.status !== 'starting' || entry.inflight > 0) return; // shutdown clears live
      if (this.queue.some((j) => j.id === id)) return; // a queued send: its job delivers into this live process when it runs
      entry.status = 'idle';
      entry.lastActive = Date.now();
      this.store.append(id, 'status', { status: 'idle', resume: true });
      this._scheduleParkAfterTurn(id, entry);
      this._pump();
    }, () => {}); // a failed handshake ends the process: its onExit logs that
  }

  // A resume stuck in `starting` (its handshake never finished): stops that child. retry: resume it again at once (the log
  // is left as is). Otherwise log why plus a terminal `lost` status, so every reader (vs who, the server's roster/turn state)
  // shows it closed+lost (still resumable by a send) instead of "initializing" with a live slot. Anything not stuck (a turn
  // open, already idle, not live) is left alone, except a continue (idea-126) whose handshake hangs: its turn is open but
  // never ran, so the retry re-delivers the same job and the failure closes it like any stuck resume.
  unwedge(id, { retry = false, reason = '' } = {}) {
    const run = () => this._unwedge(id, retry, reason);
    return retry ? this._withBudget(id, undefined, run) : run();
  }

  _unwedge(id, retry, reason) {
    if (!this.store.exists(id)) throw new Error(`no such agent ${id}`);
    const e = this.live.get(id);
    const cont = e?.continueJob ?? null;
    if (!e || e.status !== 'starting' || (e.inflight > 0 && !cont)) return { action: 'not-wedged', status: this.status(id)?.status ?? null };
    this._failOwnerInputs(id);
    e.parked = true; // onExit / late emits log nothing for this child
    clearTimeout(e.parkTimer);
    this._clearArchive(e);
    this._releaseOverCap(e, Infinity);
    this.live.delete(id);
    try { e.handle?.kill(); } catch { /* already gone */ }
    if (retry && cont && !this._isOwnerStopped(id, { failClosed: true }) && !this._isPreStopAutoWake(cont, { failClosed: true })) {
      this._admit(this._continueJob(id, cont.spec, cont.text, cont.owner === true, { inputSeq: cont.inputSeq, admittedStopSeq: cont.admittedStopSeq }));
      this._pump();
      return { action: 'retried' };
    }
    let retryErr = null;
    if (retry) {
      try { if (this._resumeAgent(id)) { this._pump(); return { action: 'retried' }; } } catch (err) { retryErr = err; } // idea-3484b: a swept tree (410) or a sweep mid-removal (409) closes it below
    }
    const why = [reason, retryErr?.message].filter(Boolean).join('; ');
    const message = `resume did not finish starting${why ? `: ${why}` : ''}`;
    this.store.append(id, 'error', { message });
    this.store.append(id, 'status', { status: 'lost', resume: true, abandoned: true, reason: message });
    this._pump();
    return { action: 'failed', status: this.status(id)?.status ?? null };
  }

  // Idle agents a restart would cut background work under: held parks, AND every parkable idle agent whose after-turn probe
  // has not yet come back clean. Right after a turn ends the park grace + the first probe take seconds with heldSince still
  // null, and a suite started with run_in_background is already running then. Only a probe that saw nothing clears it.
  // Ideas 228 + 229: held is checked against reality first (_reconcileHeld), so /health, the restart wait and its deferral
  // never report a hold whose shells are all dead (it would otherwise stand until the next poll, up to parkHoldPollMs).
  // idea-305: "held until its first probe" is only true while that probe is coming (a park timer armed or a probe in flight).
  // An idle agent left unprobed with neither (a lost re-arm) would be listed forever while vs stop --background finds no
  // shell, so the park check is re-armed here (logged park-rearm): listed this once, dropped within one grace + probe.
  // idea-1408: in-flight critical shell tool calls (git push, git merge, gh pr create|merge) on a running turn.
  // Reported separately from heldIds/heldWork on /health so restart-runtime can grant a short bounded grace without
  // triggering background-work deferral or auto-drain withdrawal. Bounded by criticalToolHoldMaxMs.
  _activeCriticalTools(e, now = Date.now()) {
    if (!e || !(e.inflight > 0) || !e.criticalTools?.size || !(this.criticalToolHoldMaxMs > 0)) return [];
    const out = [];
    for (const [callId, t] of e.criticalTools) {
      if (now - t.since >= this.criticalToolHoldMaxMs) { e.criticalTools.delete(callId); continue; }
      out.push(t);
    }
    return out;
  }

  criticalCalls(now = Date.now()) {
    const out = [];
    for (const [id, e] of this.live) {
      for (const t of this._activeCriticalTools(e, now)) {
        out.push({ id, tool: t.name, cmd: shellCmdTail(t.cmd, 160), since: t.since });
      }
    }
    return out;
  }

  heldIds() {
    this._reconcileHeld();
    const ids = [];
    for (const [id, e] of this.live) {
      if (e.heldSince !== null && e.heldSince !== undefined) ids.push(id);
      else if (this._parkable(e) && this._mayHoldWork(e) && e.work?.length !== 0) {
        ids.push(id);
        if (e.work == null && !e.parkTimer && !e.probing && e.perms.size === 0 && !this._shutDown) {
          try { this.store.append(id, 'park-rearm', { reason: 'held unprobed with no park check pending' }); } catch { /* log gone */ }
          this._scheduleParkAfterTurn(id, e);
        }
      }
    }
    return ids;
  }

  // What each held agent's hold is on right now: id -> [{ pid, name, cmd, createdMs? }] (the latest probe's shells that are still
  // alive; [] for an agent held only until its first probe). For /health, so a deferral can name the actual command.
  heldWork() {
    const out = {};
    for (const id of this.heldIds()) {
      const work = Array.isArray(this.live.get(id)?.heldNow) ? this.live.get(id).heldNow : [];
      out[id] = work.filter((w) => !this.pidAlive || this.pidAlive(w.pid)).map((w) => ({ pid: w.pid, name: w.name, cmd: shellCmdTail(maskCommandSecrets(w.cmd), 160), ...(Number.isFinite(w.createdMs) ? { createdMs: w.createdMs } : {}) })); // idea-475: createdMs dates each shell in a deferral
    }
    return out;
  }

  // The reality check: a held park whose known shells (the latest probe's) are all dead is no hold. It is dropped at once
  // (logged park-held-dead) and the after-hold flow runs as if the poll had seen it: one grace, a fresh probe, then the
  // idea-112 wake (heldWork is kept) or the park. No pid known (or no liveness check): kept, the poll stays the authority.
  _reconcileHeld() {
    if (!this.pidAlive) return;
    for (const [id, e] of this.live) this._reconcileHeldEntry(id, e);
  }

  // One entry's reality check; true when its hold was dropped.
  _reconcileHeldEntry(id, e) {
    if (!this.pidAlive || e.heldSince === null || e.heldSince === undefined) return false;
    const pids = (Array.isArray(e.heldNow) ? e.heldNow : Array.isArray(e.heldWork) ? e.heldWork : []).map((w) => w?.pid).filter((p) => Number.isInteger(p) && p > 0);
    if (!pids.length || pids.some((p) => this.pidAlive(p))) return false;
    e.heldSince = null;
    e.heldNow = null;
    e.work = []; // known clean: not "held until the first probe" either
    try { this.store.append(id, 'park-held-dead', { pids }); } catch { /* log gone */ }
    this._scheduleParkAfterTurn(id, e);
    return true;
  }

  // Stops an idle agent's background work (ideas 228 + 229): every shell a FRESH probe sees under its CLI is killed with
  // its whole tree (killPidTree: taskkill /pid <pid> /T /F), so bash -> timeout.exe -> Godot dies together instead of
  // leaving the native children orphaned. Only pids that probe saw under this agent are touched (never a remembered pid,
  // which Windows may have reused). The hold is dropped without the idea-112 wake (stopped on purpose, not finished) and
  // the agent goes through the normal after-turn park. Throws 404 (unknown), 409 (not live, mid-turn, no probe).
  async stopBackground(id, { by = null, ...source } = {}) {
    const fail = (status, message) => Object.assign(new Error(message), { status });
    const entry = this.live.get(id);
    if (!entry) throw fail(this.store.exists(id) ? 409 : 404, this.store.exists(id) ? `agent ${id} is not live (no process tree)` : 'no such agent');
    if (!entry.handle || !Number.isInteger(entry.handle.pid)) throw fail(409, `agent ${id} has no process to probe`);
    if (!this.bgProbe) throw fail(409, 'background probe is off');
    if (entry.inflight > 0 || entry.status === 'running') return this._refreshHeldMidTurn(id, entry); // idea-315
    const gen = entry.turnGen; // idea-231: a turn that starts while the probe runs owns the tree now
    const work = await this.bgProbe(entry.handle.pid, Date.now()); // a snapshot started now: nothing stale
    // A turn started (or started and ended) during the probe: the snapshot may hold that turn's own shell, and its work
    // must not be wiped. Nothing is killed; the caller retries once the agent is idle again.
    if (this.live.get(id) === entry && (entry.turnGen !== gen || entry.inflight > 0 || entry.status === 'running')) throw fail(409, `agent ${id} started a turn while its background work was probed: nothing stopped`);
    const list = Array.isArray(work) ? work : [];
    for (const w of list) { try { this.killPid(w.pid); } catch { /* gone */ } }
    if (this.live.get(id) !== entry) return { stopped: list };
    entry.heldSince = null;
    entry.heldNow = null;
    entry.heldWork = null; // no "your work finished" wake for work that was stopped
    entry.work = []; // just killed: not held (the after-turn park still probes fresh; a tree still dying re-holds, and the reality check drops it once dead)
    if (list.length) {
      try { this.store.append(id, 'bg-stopped', { ...wakeRecord(source), work: list, ...(by ? { by } : {}) }); } catch { /* log gone */ }
      entry.bgStopNotice = bgStopNoticeText(list); // idea-230: if it stays live, its next send carries the notice (parked: folded from the log)
    }
    if (this._parkable(entry)) this._scheduleParkAfterTurn(id, entry);
    return { stopped: list };
  }

  // idea-315: `vs stop <id> --background` while the agent is running a turn. The process tree cannot tell a running foreground
  // tool shell from a background one, so this KILLS NOTHING and never touches the turn or entry.work (idea-231). It only
  // re-probes and drops a STALE held entry (heldSince set, but none of the held pids is under the CLI any more), which is
  // what a restart drain needs. Returns the shells it saw as `spared` and the resulting hold state as `held`.
  async _refreshHeldMidTurn(id, entry) {
    const gen = entry.turnGen;
    const seen = await this.bgProbe(entry.handle.pid, Date.now());
    const spared = Array.isArray(seen) ? seen : [];
    if (this.live.get(id) !== entry || entry.turnGen !== gen) return { stopped: [], spared, held: false }; // the turn moved on: it owns the entry now
    let held = entry.heldSince !== null && entry.heldSince !== undefined;
    if (held) {
      const heldPids = (Array.isArray(entry.heldNow) ? entry.heldNow : Array.isArray(entry.heldWork) ? entry.heldWork : []).map((w) => w?.pid);
      const present = new Set(spared.map((w) => w.pid));
      if (!heldPids.some((p) => present.has(p))) {
        entry.heldSince = null; entry.heldNow = null; entry.heldWork = null; entry.heldProbedAt = null;
        try { this.store.append(id, 'held-cleared', { midTurn: true, pids: heldPids }); } catch { /* log gone */ }
        held = false;
      }
    }
    return { stopped: [], spared, held };
  }

  // Starts the parked/lost agent's process in place. Callers have checked the room (_fits); false if there is no spec.
  // promptless: a bare resume (no send behind it), whose `starting` is tagged `resume: true` (see _settleResume).
  _resume(id, fallbackSpec = null, { promptless = false, yieldHolds = true, owner = false } = {}) {
    const spec = this._parkedSpec(id) ?? this._lostSpec(id) ?? this._unstartedPlan(id)?.spec ?? fallbackSpec; // fresh from the log: picks up a config change made while the job waited
    if (!spec) return null;
    // idea-3024 H2: enforce attested (model, effort) on both resumed and unstarted launches.
    const attested = attestedModelOf(spec.meta);
    const createdMeta = this._specFold(id)?.created?.meta ?? spec.meta;
    const attestedEffort = attestedEffortOf(spec.meta, createdMeta);
    const launchEffort = spec.meta?.thinkingOptionId ?? null;
    const tierA = isAttestedTierA(spec.meta);
    if (attested && !attestedModelMatches(attested, spec.model, spec.provider, { attestedEffort, actualEffort: launchEffort, tierA })) {
      const msg = `refused ${spec.resume ? 'resumed' : 'unstarted'} launch: model "${spec.model || '(none)'}"${launchEffort ? ` (effort="${launchEffort}")` : ''} does not match server-attested model "${attested}"${attestedEffort ? ` (effort="${attestedEffort}")` : ''}`;
      this.store.append(id, 'error', { message: msg, code: 'ATTESTED_MODEL_MISMATCH' });
      this.store.append(id, 'exit', { code: null, error: msg });
      return null;
    }
    this._requireCwd(spec.cwd); // idea-1198: before _makeRoom and the 'starting' status
    if (!this._makeRoom(id, { yieldHolds, owner })) throw new Error('no live process slot free');
    this.store.append(id, 'status', { status: 'starting', ...(promptless ? { resume: true } : {}) });
    return this._start(id, spec);
  }

  // Hands a prompt to a live agent: from now it holds a turn slot until its turn's idle.
  _deliver(entry, text, images = [], ownerReceipt) {
    if (!entry?.handle) throw new Error('agent is not running');
    if (entry.killOnStart) { ownerReceipt?.settle(false); return false; }
    clearTimeout(entry.parkTimer);
    entry.parkTimer = null;
    // inflight counts OPEN TURNS (one per agent at a time), not prompts. A fresh turn takes its slot here — and marks
    // itself active — immediately, without waiting for the adapter's (possibly async, e.g. ACP ready.then) 'running'.
    const fresh = entry.inflight === 0;
    if (fresh) {
      entry.inflight = 1;
      entry.limit = null;
      entry.cancelled = false;
      if (!entry.sessionId) entry.setupText = ownerReceipt ? undefined : text;
      entry.slashTurn = isSlashText(text); // idea-869: a slash-command turn takes no steer; later sends queue behind it (send)
      entry.lastEvent = Date.now();
      entry.quiet = false;
      this._turnStarted(entry);
    }
    try {
      const sent = entry.handle.send(text, ownerReceipt ? { images, ownerReceipt } : images.length ? { images } : undefined);
      if (sent === false) {
        if (ownerReceipt) throw new Error('adapter refused owner input');
        if (fresh) { entry.inflight = 0; entry.slashTurn = false; this._releaseOverCap(entry, 1); }
        return false;
      }
      return true;
    } catch (err) {
      ownerReceipt?.settle(false);
      // The turn never opened: give back its slot and any over-cap owner/digest mark _noteOverCap took for it (marks are
      // only taken for a fresh turn, so this releases exactly that one; every deliver path comes through here).
      if (fresh) { entry.inflight = 0; entry.slashTurn = false; this._releaseOverCap(entry, 1); }
      throw err;
    }
  }

  // opts.images: [{ data (base64), mimeType }]; opts.activeTurnBehavior: 'steer' (default, queue behind/into the turn)
  // or 'interrupt' (cancel the active turn first). opts.owner marks a human (UI / `vs send`) turn: it jumps the family
  // queue and may run over the turn cap (see _fits). opts.senderId: the verified agent that sent it (logged on the input
  // event; the HTTP layer sets it from the caller, never from the body). The log keeps the image count, never the base64 payload.
  // Returns { queued, ahead? }: over the family's turn cap the prompt is logged now and delivered FIFO when a slot frees.
  // opts.steerOnly: see _sendSteerOnly (never starts, resumes or queues a turn; returns { queued: false, delivered, reason? }).
  // idea-2491: when `id` is a retired lead (former-lead / old-lead / retired / old), walk its handoff-successor chain
  // (cycle-guarded, same Squad + lane) and fall back to any live lead in the same (team, lane).
  _clearSwapForSuccessor(successorId) {
    if (!this._swapInFlight?.size) return;
    for (const [predId, swap] of this._swapInFlight) {
      if (swap?.successorId === successorId) this._swapInFlight.delete(predId);
    }
  }

  _resolveRetiredLeadTarget(id) {
    if (!this.store.exists(id)) return { retired: false };
    let st = null;
    try { st = this.status(id); } catch { return { retired: false }; }
    if (!st) return { retired: false };
    const orig = identityOf(st.meta);
    const sameLane = (meta) => {
      const t = identityOf(meta);
      return (t.team ?? null) === (orig.team ?? null) && (t.lane ?? null) === (orig.lane ?? null);
    };
    const isLiveLead = (candSt) => (
      Boolean(candSt)
      && candSt.status !== 'exited'
      && candSt.status !== 'error'
      && !candSt.exit
      && !candSt.archivedAt
      && !isRetiredMeta(candSt.meta)
      && identityOf(candSt.meta).role === 'lead'
      && sameLane(candSt.meta)
    );
    const retired = isRetiredLeadMeta(st.meta);
    if (retired) {
      this._swapInFlight?.delete(id);
    } else {
      // idea-3233 / u8-followups (M1): between vs.swap-if-idle successor spawn and predecessor retirement, a swap is only
      // in-flight while the successor is still live and booting its first turn, and within swapInFlightMaxMs. Once the
      // successor finishes its first turn (turn_done/idle), exceeds swapInFlightMaxMs, or enters error/exited/archived,
      // the in-flight mark ends permanently so routing never flips on later turns and bg-wake polling terminates cleanly.
      const swap = this._swapInFlight?.get(id);
      if (!swap) return { retired: false, inSwap: false };
      const swapSucc = swap.successorId;
      const elapsed = this._now() - swap.startedAt;
      if (elapsed >= this.swapInFlightMaxMs) {
        this._swapInFlight.delete(id);
        return { retired: false, inSwap: false };
      }
      let succSt = null;
      try { succSt = this.store.exists(swapSucc) ? this.status(swapSucc) : null; } catch { succSt = null; }
      const succLive = this.live.get(swapSucc);
      const succBooting = succSt && (succSt.status === 'queued' || succSt.status === 'starting' || succSt.status === 'running') && (succLive?.turns ?? 0) === 0;
      if (isLiveLead(succSt) && succBooting) {
        const swapRemainingMs = Math.max(0, this.swapInFlightMaxMs - elapsed);
        return { retired: true, inSwap: true, targetId: swapSucc, swapRemainingMs, autoArchived: false, revived: false };
      }
      this._swapInFlight.delete(id);
      return { retired: false, inSwap: false };
    }
    const visited = new Set([id]);
    let curMeta = st.meta;
    while (curMeta?.labels?.['handoff-successor']) {
      const nextId = String(curMeta.labels['handoff-successor']).trim();
      if (!nextId || visited.has(nextId)) break;
      visited.add(nextId);
      if (!this.store.exists(nextId)) break;
      let nextSt = null;
      try { nextSt = this.status(nextId); } catch { break; }
      if (!nextSt || !sameLane(nextSt.meta)) break;
      if (isLiveLead(nextSt)) return { retired: true, inSwap: false, targetId: nextId, autoArchived: false, revived: false };
      if (isRetiredLeadMeta(nextSt.meta)) { curMeta = nextSt.meta; continue; }
      break;
    }
    if (orig.lane) {
      let best = null;
      for (const other of this.store.ids()) {
        if (visited.has(other)) continue;
        let candSt = null;
        try { candSt = this.status(other); } catch { continue; }
        if (!isLiveLead(candSt)) continue;
        const ordRaw = candSt.meta?.labels?.ord ?? candSt.meta?.ord;
        const ord = Number.isFinite(Number(ordRaw)) && String(ordRaw ?? '').trim() !== '' ? Number(ordRaw) : -1;
        const ts = this._fold(other)?.created?.ts ?? 0;
        if (!best || ord > best.ord || (ord === best.ord && (ts > best.ts || (ts === best.ts && other > best.id)))) {
          best = { id: other, ord, ts };
        }
      }
      if (best) return { retired: true, inSwap: false, targetId: best.id, autoArchived: false, revived: false };
    }
    const autoArchived = Boolean(st.archivedAt && st.meta?.labels?.['vs.auto-archived'] === '1');
    const revived = Boolean(!st.archivedAt && (this._revivedRetired?.has(id) || st.meta?.labels?.['vs.auto-archived'] === ''));
    return { retired: true, inSwap: false, targetId: null, autoArchived, revived };
  }

  send(id, text, opts = {}) {
    const source = opts.resendOwnerInput;
    if (source && (opts.owner !== true || opts.senderId || opts.serverPing || opts.steerOnly || opts.origin === 'bg-wake')) {
      throw resendConflict();
    }
    // M1: validate explicitly supplied compactGuard BEFORE redirect or clientMsgId receipt reuse.
    if (Object.hasOwn(opts, 'compactGuard') && opts.compactGuard !== undefined) {
      if (opts.steerOnly === true) throw new Error('compactGuard cannot be combined with steerOnly');
      const checked = validateCompactGuard(opts.compactGuard);
      if (!checked.ok) throw new Error(checked.error);
      opts = { ...opts, compactGuard: checked.guard };
    }
    let targetId = id;
    let redirectedTo = null;
    if (opts.origin === 'bg-wake') {
      // idea-3186 Race 1: a background-shell exit wake must never start a new turn on a retired or mid-swap lead.
      const resolved = this._resolveRetiredLeadTarget(id);
      if (resolved.retired) {
        const err = new Error(`agent ${id} is retired/swapping; skipping bg-wake`);
        err.status = 409;
        err.code = 'RETIRED_BG_WAKE';
        if (resolved.inSwap) err.inSwap = true;
        throw err;
      }
    } else if (opts.steerOnly !== true && opts.senderId) {
      // H1: only another agent's send to a retired (or mid-swap) lead is redirected; owner and server sends stay on `id`.
      const resolved = this._resolveRetiredLeadTarget(id);
      if (resolved.retired) {
        if (resolved.targetId) {
          // A live successor asking its own retired predecessor a handoff question stays on the predecessor.
          if (opts.senderId !== resolved.targetId) {
            targetId = resolved.targetId;
            redirectedTo = resolved.targetId;
          }
        } else if (!resolved.autoArchived && !resolved.revived) {
          const err = new Error(`agent ${id} is retired and has no live successor`);
          err.status = 409;
          err.code = 'RETIRED_NO_SUCCESSOR';
          throw err;
        }
      }
    }
    if (Object.hasOwn(opts, 'ownerActionSeq') && opts.ownerActionSeq !== undefined) {
      if (!Number.isSafeInteger(opts.ownerActionSeq) || opts.ownerActionSeq <= 0) {
        throw Object.assign(new Error('ownerActionSeq must be a positive integer'), { status: 400 });
      }
    }
    const { clientMsgId } = opts;
    // Scope follows the final destination, including guarded sends on behalf of an agent.
    if (opts.verifiedCaller) {
      const target = this.status(targetId);
      if (!agentMay(opts.verifiedCaller, "input", target)) {
        throw Object.assign(new Error(`${opts.verifiedCaller.id} may not input ${targetId}`), { status: 403 });
      }
      if (opts.activeTurnBehavior === "interrupt" && !agentMay(opts.verifiedCaller, "cancel", target)) {
        opts = { ...opts, activeTurnBehavior: "steer" };
      }
    }
    // rn-0cb7ae916d6a H1 + idea-4781 + rn-f439358d9cea M2: enforce durable vs.owner-stopped for automated wakes
    // (serverPing & bg-wake) at runner admission BEFORE clientMsgId receipt reuse, steerOnly, or queueing; fail closed
    // when the target fold is unreadable.
    if (opts.serverPing === true || opts.origin === 'bg-wake') {
      const stopCheck = this._checkOwnerStoppedState(targetId);
      if (stopCheck.unreadable) {
        throw Object.assign(
          new Error(`cannot wake ${targetId}: unable to verify ${OWNER_STOPPED_LABEL} state: ${stopCheck.error?.message ?? stopCheck.error}`),
          { status: 503, code: 'OWNER_STOP_STATE_UNREADABLE', cause: stopCheck.error },
        );
      }
      if (stopCheck.stopped) {
        throw Object.assign(
          new Error(`cannot wake ${targetId}: lead is explicitly stopped by owner (${OWNER_STOPPED_LABEL})`),
          { status: 409, code: 'OWNER_STOPPED', ownerStopped: true },
        );
      }
    }
    // idea-4778 M2 + rn-0cb7ae916d6a M1 + rn-2f620f2cf8e9 H1/M1: enforce runner-authoritative owner Stop ordering BEFORE
    // clientMsgId receipt reuse or input admission; latestResumeSeq is confirmed ONLY in _deliverWithOwnerConfirm after
    // actual delivery succeeds (never while queued/pending or on failed/undelivered owner sends).
    const isOrderedOwnerSend = opts.owner === true && !opts.senderId && !opts.serverPing && opts.steerOnly !== true && Number.isSafeInteger(opts.ownerActionSeq);
    if (isOrderedOwnerSend && this.store.exists(targetId)) {
      const st = this._getOwnerOrder(targetId);
      if (st.latestStopSeq > opts.ownerActionSeq) throw ownerStoppedSupersedeError(targetId);
      if (opts.ownerActionSeq > st.seq) {
        this._persistOwnerOrder(targetId, { seq: opts.ownerActionSeq, latestStopSeq: st.latestStopSeq, latestResumeSeq: st.latestResumeSeq }, 'resume');
        st.seq = opts.ownerActionSeq;
      }
    }
    const withRedirect = (ack) => (redirectedTo ? { ...ack, redirectedTo } : ack);
    const sendInput = () => {
      if (!source) return this._sendInput(targetId, text, opts);
      const sourceInput = this._fold(source.agentId)?.ownerInputs.get(source.seq);
      if (sourceInput?.undelivered !== true || sourceInput.text !== (opts.ownerText ?? text) ||
        !this._isCurrentOwnerCoordinator(targetId, sourceInput)) throw resendConflict();
      const ack = this._sendInput(targetId, text, opts);
      if (ack && ack.ok !== false && ack.delivered !== false && ack.undelivered !== true) {
        this.dismissOwnerInput(source.agentId, source.seq);
      }
      return ack;
    };
    if (!isClientMsgId(clientMsgId)) return withRedirect(sendInput());

    // An authenticated agent's IDs cannot collide with the owner's or another sender's.
    const receipts = this.#inputReceipts;
    const now = performance.now();
    const key = JSON.stringify([id, opts.senderId ?? null, clientMsgId, ...(source ? [source.agentId, source.seq] : [])]);
    const targetKey = redirectedTo ? JSON.stringify([targetId, opts.senderId ?? null, clientMsgId]) : key;
    const previous = receipts.get(key) ?? (targetKey !== key ? receipts.get(targetKey) : undefined);
    if (previous && previous.expiresAt > now) return withRedirect({ ...previous.ack });

    // Admission and receipt storage are synchronous, so concurrent HTTP retries see the completed receipt.
    const ack = sendInput();
    const expiresAt = performance.now() + INPUT_RECEIPT_TTL_MS;
    const storeReceipt = (k, v) => {
      receipts.delete(k); // A reused, expired key goes to the back of the eviction order.
      receipts.set(k, { ack: { ...v }, expiresAt });
      if (receipts.size > MAX_INPUT_RECEIPTS) receipts.delete(receipts.keys().next().value);
    };
    storeReceipt(targetKey, ack);
    if (targetKey !== key) storeReceipt(key, { ...ack, redirectedTo });
    return withRedirect(ack);
  }

  _sendInput(id, text, opts) {
    const provenance = typeof opts.senderId === 'string' && opts.senderId ? { senderId: opts.senderId } : opts.origin === 'bg-wake' ? { origin: 'bg-wake' } : {}; // origin: a runtime wake (idea-112), never a caller's
    // Internal continuations inherit the source turn. Fresh RPC inputs carry
    // an explicit wake record, including an empty one for owner/server work.
    const background = opts.origin === 'bg-wake';
    const sourceId = background ? opts.backgroundFrom ?? id : id;
    const source = background || (opts.wakeVersion == null && !opts.verifiedCaller)
      ? this._fold(sourceId) : null;
    let inherited = source?.wake;
    if (background && sourceId !== id) {
      if (!source?.created) throw Object.assign(new Error(READ_ONLY_SPAWN_ERROR), { status: 403 });
      if (restrictedSpawnMeta(source.created.meta) || restrictedSpawnMeta(source.meta)) {
        inherited = wakeRecord(inherited, agentWakeFields({ id: sourceId, readOnlySpawn: true }));
      }
      // A restricted relay can steer a live successor, never revive one.
      const target = this.status(id);
      if (!mayWake(inherited, opts) && (!this.live.has(id) || target?.archivedAt || target?.exit ||
          !['running', 'idle'].includes(target?.status))) {
        throw Object.assign(new Error(READ_ONLY_SPAWN_ERROR), { status: 403 });
      }
    }
    Object.assign(provenance, wakeRecord(inherited, opts, opts.verifiedCaller && agentWakeFields(opts.verifiedCaller)));
    if (opts.serverPing === true) provenance.serverPing = true;
    // Persist the validated retry key so clients reconcile by exact identity even across restarts/chip rewrites.
    if (isClientMsgId(opts.clientMsgId)) provenance.clientMsgId = opts.clientMsgId;
    // M2: validate explicitly supplied compactGuard BEFORE steerOnly or admission; no silent drop.
    if (Object.hasOwn(opts, 'compactGuard') && opts.compactGuard !== undefined) {
      if (opts.steerOnly === true) throw new Error('compactGuard cannot be combined with steerOnly');
      const checked = validateCompactGuard(opts.compactGuard);
      if (!checked.ok) throw new Error(checked.error);
      opts = { ...opts, compactGuard: checked.guard };
      const deny = this._checkCompactGuard(id, checked.guard);
      if (deny) return { queued: false, rejected: true, reason: deny.reason };
    }
    if (opts.steerOnly === true) return this._sendSteerOnly(id, text, opts, provenance);
    // Persist the receipt in the very same event as the accepted input.
    if (opts.pilotReceipt) provenance.pilotReceipt = opts.pilotReceipt;
    const fold = opts.owner === true && !opts.senderId && !opts.serverPing ? this._fold(id) : null;
    const { role, team, lane, labels } = identityOf(fold?.meta);
    const retired = isRetiredMeta(fold?.meta);
    const tracked = !!fold && (OWNER_COORDINATOR_ROLES.includes(role) || hasRole(fold.meta, RETIRED_COORDINATOR_ROLES));
    if (tracked) provenance.ownerInput = { text: typeof opts.ownerText === 'string' ? opts.ownerText : text, team: scopeKey(team), lane: scopeKey(lane) };
    if (typeof opts.displayText === 'string' && opts.displayText !== text) provenance.displayText = opts.displayText;
    const recordUndelivered = () => {
      if (opts.resendOwnerInput) throw resendConflict();
      // Pilot recovery treats a persisted receipt as proof of admission.
      delete provenance.pilotReceipt;
      const input = this._appendInput(id, text, [], opts, provenance).seq;
      this._settleOwnerInput(id, input, false);
      return { queued: false, undelivered: true };
    };
    // Keep ordinary owner sends on the existing revive path for auto-archived lane holders.
    // Explicit resend checks the live coordinator before reaching this point.
    if (tracked && fold.archived && role === 'lead' && !retired && labels['vs.auto-archived'] === '1') {
      throw new Error(`agent ${id} is not running`);
    }
    if (tracked && (fold.archived || retired)) return recordUndelivered();
    let live = this.live.get(id);
    if (live?.configStale && live.inflight === 0 && this._parkableNow(live)) { this.park(id); live = undefined; } // new model/mode/thinking: the next turn runs in a fresh process (one with background work keeps serving: never killed for a config change)
    // A lost agent (its process died in a runner restart) resumes in place on the next send, same id + session.
    // Coalesce into a job still waiting in this process's queue first (a queued create or send): one entry, one turn.
    // idea-869: only into the agent's LAST queued job, and never when either side is a slash command (`/compact` joined to a
    // wake, or a wake joined to `/compact`, reaches the CLI as plain text): that send becomes its own job behind the others.
    const mine = this.queue.filter((j) => j.id === id);
    const tail = mine.at(-1);
    const slash = isSlashText(text);
    const staleResumeTail = tail?.resume === true && (this._isOwnerStopped(id, { failClosed: true }) || this._isPreStopAutoWake(tail, { failClosed: true }));
    const queued = tail && !staleResumeTail && (tail.kind === 'send' || tail.kind === 'create') && !tail.slash && !slash && !tracked && tail.ownerInput === undefined && Boolean(tail.serverPing) === Boolean(opts.serverPing === true) && Boolean(tail.bgWake) === Boolean(opts.origin === 'bg-wake') ? tail : null;
    let spec = null;
    let pending = null; // inputs queued before a runner restart that this send must carry along (they never ran)
    if (!live && !mine.length) {
      this._discardPreStopAutoWakes(id);
      pending = this._unstartedPlan(id); // checked even when the agent has a session: those inputs are not in the session yet
      if (pending?.supersededBy && tracked) return recordUndelivered();
      if (pending?.supersededBy) throw new Error(`agent ${id} is superseded by ${pending.supersededBy}; send to the successor`);
      spec = this._parkedSpec(id) ?? this._lostSpec(id) ?? pending?.spec ?? null;
    }
    if (!live?.handle && !spec && !mine.length) {
      if (tracked) return recordUndelivered();
      throw new Error(`agent ${id} is not running`);
    }
    const ctx = { live, mine, tail, slash, queued, spec, pending };
    // idea-3484b: a wake (no live process, nothing queued) runs under the worktree-run lock, its input logged before release.
    if (!live && !mine.length) return this._wakeLocked(id, spec.cwd, () => this._sendQueued(id, text, opts, provenance, ctx));
    return this._sendQueued(id, text, opts, provenance, ctx);
  }

  _sendQueued(id, text, opts, provenance, { live, mine, tail, slash, queued, spec, pending }) {
    // idea-869: inputs owed to turns of their own that a restart left behind a cut turn (_owedOwn) ride ahead of this text, as
    // queued inputs that never ran do; ones the agent may no longer act on are dropped, never left to resurrect.
    let owed = !live && !mine.length && !pending ? this._owedOwn(id) : null;
    if (owed && !owed.deliverable) { this._dropOwed(id, owed); owed = null; }
    const images = (Array.isArray(opts.images) ? opts.images : []).filter((i) => i && typeof i.data === 'string' && typeof i.mimeType === 'string');
    const yieldCheck = opts.internalYield === true ? this._canSafeYield(id) : null;
    const canInterrupt = opts.activeTurnBehavior === 'interrupt' && live?.status === 'running' && (!yieldCheck || yieldCheck.ok);
    const preDelivery = opts.includeDeliveryMeta === true ? {
      wasInflight: (live?.inflight ?? 0) > 0,
      wasSlashTurn: live?.slashTurn === true,
      hadMine: mine.length > 0,
      isSlashInput: slash,
      drain: this.drainState(),
      restartGate: Boolean(this._restartGate && Date.now() < this._restartGate.until),
      interrupted: canInterrupt,
    } : null;
    const finish = (inputSeq, job) => {
      const pos = this.queuePosition(id);
      const failed = job && (job.deliveryResult === 'failed' || job.deliveryResult === 'dropped');
      const base = failed ? { ...pos, delivered: false, undelivered: true } : pos;
      const withOwnerConfirm = job && job.owner === true && Number.isSafeInteger(job.ownerActionSeq)
        ? { ...base, ownerDeliveryConfirmed: job.ownerDeliveryConfirmed === true }
        : base;
      // M3: omit inputSeq on ordinary receipts to preserve the exact legacy response contract;
      // attach it only for guarded server-managed compaction invocations.
      const withSeq = opts.compactGuard && Number.isSafeInteger(inputSeq) ? { ...withOwnerConfirm, inputSeq } : withOwnerConfirm;
      return preDelivery ? { ...withSeq, ...this._deliveryMeta(preDelivery, pos) } : withSeq;
    };
    if (yieldCheck?.ok && opts.activeTurnBehavior !== 'interrupt' && typeof live?.handle?.yield === 'function') live.handle.yield();
    if (canInterrupt) this.cancel(id, "cancel", wakeRecord(provenance), { dropQueuedOwner: false });
    const isServerPing = provenance.serverPing === true;
    const isBgWake = provenance.origin === 'bg-wake';
    const owner = !isServerPing && !isBgWake && opts.owner === true;
    const family = live?.family ?? tail?.family ?? providerFamily(spec.provider);

    // Texts join in order with a blank line, images append, and the owner flag is the OR (an owner line makes the merged job owner).
    if (queued) {
      // idea-869: a text joining a job that tracks its inputs (_turnJob) is owed to that job's turn: tagged, and the job's upTo moves.
      const tracked = queued.ownTurn === true || queued.upTo !== undefined;
      const seq = this._appendInput(id, text, images, opts, provenance, tracked ? { ownTurn: true } : {}).seq;
      if (tracked && Number.isSafeInteger(seq)) queued.upTo = seq;
      if (Number.isSafeInteger(seq)) queued.inputSeq = seq;
      if (owner && Number.isSafeInteger(opts.ownerActionSeq)) {
        queued.ownerActionSeq = Math.max(queued.ownerActionSeq ?? 0, opts.ownerActionSeq);
      }
      queued.text = queued.text ? `${queued.text}\n\n${text}` : text;
      Object.assign(queued, wakeRecord(queued, provenance));
      queued.needsTurn = true; // a create without a prompt now has one
      queued.images = [...(queued.images ?? []), ...images];
      if (owner && !queued.owner) {
        queued.owner = true;
        this._reinsertOwner(queued); // move it ahead of non-owner jobs of its family
        this._pump(); // as an owner job it may now start over the cap
      }
      return finish(seq, queued);
    }

    if (spec?.drainNotice) this.store.append(id, 'drain-notice', { text: spec.drainNotice });
    const bgStopNotice = spec?.bgStopNotice ?? live?.bgStopNotice ?? null; // idea-230: a live idle agent carries it on its entry, a parked one folds it from the log
    if (live) live.bgStopNotice = null;
    if (bgStopNotice) this.store.append(id, 'bg-stop-notice', { text: bgStopNotice });
    const lead = [spec?.retryText, spec?.drainNotice, bgStopNotice, ...(pending ? this._pendingTexts(id, pending) : owed ? owed.items : [])].filter(Boolean); // a drain refusal notice, then inputs that never ran, then this text
    // idea-869: one job per turn: plain texts join as always, a slash command is a job of its own (images ride with this text).
    // A job behind another job of this agent, or sent while its agent's turn is open and either side is a slash command (a
    // running /compact takes no other text; a /compact is never steered into a running plain turn), must be a turn of its own.
    const groups = turnGroups([...lead, text]);
    const hasNotice = !!(spec?.retryText || spec?.drainNotice || bgStopNotice);
    const behind = mine.length > 0 || (live?.inflight > 0 && (live.slashTurn === true || slash || opts.queueAfterTurn === true));
    const mineAt = groups.length - 1; // the group this text lands in
    // An input that waits for a turn of its own is tagged (the fold keeps it owed through the turn before it: _turnJob).
    // H2: managed compaction inputs always own their turn so status transitions never silently consume them.
    const own = behind || mineAt > 0 || Boolean(opts.compactGuard);
    const compactInputExtra = opts.compactGuard
      ? { compactManaged: true, ...(opts.compactGuard.expectedSessionId ? { compactSessionId: opts.compactGuard.expectedSessionId } : {}) }
      : {};
    const seq = this._appendInput(id, text, images, opts, provenance, { ...(own ? { ownTurn: true } : {}), ...compactInputExtra }).seq;
    if (!provenance.ownerInput && Number.isSafeInteger(seq)) (groups[mineAt].inputs ??= []).push({ seq, own, ...mergeWakeFields(provenance) });
    const admittedStopSeq = this._getOwnerOrder(id).latestStopSeq;
    const jobs = groups.map((g, i) => {
      const ownTurn = i > 0 || behind;
      const jobServerPing = i === mineAt ? isServerPing : g.serverPing === true;
      const jobBgWake = i === mineAt ? isBgWake : g.bgWake === true;
      const job = {
        id, spec, family, needsTurn: true, kind: 'send', owner: owner || pending?.owner === true || owed?.owner === true, digest: this._isDigest(id, spec), text: g.text, images: i === groups.length - 1 ? images : [],
        run: () => this._deliverJob(job),
        ...(g.slash ? { slash: true } : {}),
        ...(ownTurn ? { ownTurn: true } : {}),
        ...(jobServerPing ? { serverPing: true } : {}),
        ...(jobBgWake ? { bgWake: true } : {}),
        ...((jobServerPing || jobBgWake) ? { admittedStopSeq } : {}),
        ...(Number.isSafeInteger(seq) && i === mineAt ? { inputSeq: seq } : {}),
        ...(owner && Number.isSafeInteger(opts.ownerActionSeq) && i === mineAt ? { ownerActionSeq: opts.ownerActionSeq } : {}),
        ...(provenance.ownerInput && i === mineAt ? { ownerInput: seq, ...(opts.resendOwnerInput ? { ownerResend: true } : {}) } : {}),
        ...this._turnJob(id, g, ownTurn),
        // A leading notice runs because of this send, even when a slash keeps its input owed.
        ...(i < mineAt && hasNotice && (i === 0 || !g.inputs?.length)
          ? { noticeOrigin: wakeRecord(provenance), ...wakeRecord(...(g.inputs ?? []), provenance) } : {}),
        ...(i === 0 && opts.origin === 'bg-wake' && live?.handle ? { inPlace: true } : {}), // a runtime wake into its held live process (_admit)
        ...(opts.yieldHolds === false ? { yieldHolds: false } : {}), // internal (_forcePark's notice; the HTTP layer never passes it): makes room from idle agents only
        ...(opts.compactGuard && i === mineAt ? { compactGuard: opts.compactGuard, ...(Number.isSafeInteger(seq) ? { compactInputSeq: seq } : {}) } : {}), // H1/H2: re-verified on dequeue and stamps durable turn identity
      };
      return job;
    });
    const [first, ...rest] = jobs;
    if (live?.inflight > 0 && !behind) {
      try { first.run(); } catch (err) {
        first.deliveryResult = 'failed';
        if (first.ownerInput === undefined) throw err;
        this._settleOwnerInput(id, first.ownerInput, false);
        this.store.append(id, 'error', { message: err.message });
      }
    } // steering a running turn: it already holds its slot
    else this._admit(first);
    for (const job of rest) this._admit(job); // queued behind `first` (same agent): each waits for the turn before it to end
    return finish(seq, jobs[mineAt]);
  }

  _compactGuardAuthorityOk(fold, guard) {
    if (!fold) return false;
    if (guard.expectedArchived !== undefined && Boolean(fold.archivedAt) !== Boolean(guard.expectedArchived)) return false;
    const ident = identityOf(fold.meta);
    const curLabels = projectedLabels(fold.meta);
    const canonRole = (v) => {
      const r = String(v ?? '').trim().toLowerCase();
      return r === 'buddy' ? 'brainstorm' : r;
    };
    const curRole = canonRole(ident.role || curLabels.role);
    const curTeam = String(ident.team || curLabels.team || curLabels.squad || '').trim();
    const curLane = String(ident.lane || curLabels.lane || '').trim();
    if (guard.expectedRole !== undefined) {
      const expRole = canonRole(guard.expectedRole ?? '');
      if (curRole !== expRole) return false;
      if (expRole && isRetiredMeta(fold.meta)) return false;
    }
    if (guard.expectedTeam !== undefined && curTeam !== String(guard.expectedTeam ?? '').trim()) return false;
    if (guard.expectedLane !== undefined && curLane !== String(guard.expectedLane ?? '').trim()) return false;
    return true;
  }

  _checkCompactGuard(id, guard) {
    if (!guard || typeof guard !== 'object') return null;
    const live = this.live.get(id);
    const fold = this._fold(id);
    if (!this._compactGuardAuthorityOk(fold, guard)) return { reason: 'role-changed' };
    const queued = this.queue.some((j) => j.id === id);
    if (guard.requireIdle === true) {
      const idle = Boolean(live?.handle) && live.inflight === 0 && !live.configStale && !queued && (live.status === 'idle' || live.status === 'ready');
      if (!idle) return { reason: 'busy' };
    }
    const currentSid = live?.sessionId ?? fold?.sessionId ?? null;
    if (typeof guard.expectedSessionId === 'string' && guard.expectedSessionId) {
      if (!currentSid || currentSid !== guard.expectedSessionId) return { reason: 'session-changed' };
    }
    if (guard.requireCompactSupported === true) {
      if (fold?.compactSupported !== true) return { reason: 'no-compact' };
    }
    return null;
  }

  // A steer-only send (idea-169: guard/nudge inputs): it joins the agent's OPEN turn or is dropped. It never starts, resumes,
  // queues or coalesces a turn, never parks for a config change and never interrupts. Dropped -> { queued: false, delivered:
  // false, reason }: 'not-running' (no live process: parked, lost, exited), 'queued' (its next turn waits in the queue),
  // 'idle' (no open turn), 'turn-ending' (the adapter has no turn left to join, e.g. after an interrupt). Joined -> { queued:
  // false, delivered: true, steer: true }. An ACP adapter cannot inject into a running prompt: the steer rides along with the
  // next real prompt if one is queued, else the adapter drops it when the turn ends (a `steer_dropped` event in the log).
  // H3: single write rule for input rows — a row is either serverPing or owner, never both.
  _appendInput(id, text, images, opts, provenance, extra = {}) {
    const isServerPing = provenance.serverPing === true;
    const isBgWake = provenance.origin === 'bg-wake';
    const isOwner = !isServerPing && !isBgWake && opts.owner === true;
    const ownerField = isOwner ? { owner: true } : !isServerPing && !isBgWake && opts.owner === false ? { owner: false } : {};
    return this.store.append(id, 'input', {
      text,
      ...(images.length ? { images: images.length } : {}),
      ...ownerField,
      ...extra,
      ...provenance,
    });
  }

  _sendSteerOnly(id, text, opts, provenance) {
    const drop = (reason) => ({ queued: false, delivered: false, reason });
    const live = this.live.get(id);
    if (!live && !this.store.exists(id)) throw new Error(`agent ${id} is not running`); // unknown id: same answer as a plain send
    if (this.queue.some((j) => j.id === id)) return drop('queued');
    if (!live?.handle) return drop('not-running');
    if (!(live.inflight > 0)) return drop('idle');
    if (live.slashTurn === true) return drop('slash-turn'); // idea-869: a slash command's turn takes no other text
    if (typeof live.handle.steerable === 'function' && !live.handle.steerable()) return drop('turn-ending');
    const images = (Array.isArray(opts.images) ? opts.images : []).filter((i) => i && typeof i.data === 'string' && typeof i.mimeType === 'string');
    // The input's seq rides along (inputSeq) so every steer_dropped names the input it drops; the fresh-session primer skips those.
    const input = this._appendInput(id, text, images, { owner: opts.owner === false ? false : undefined }, provenance, { steerOnly: true }).seq;
    let joined;
    try { joined = live.handle.send(text, { ...(images.length ? { images } : {}), steerOnly: true, inputSeq: input }); } catch (err) {
      this.store.append(id, 'steer_dropped', { reason: 'send-failed', input, message: String(err?.message ?? err) });
      return drop('send-failed');
    }
    if (joined === false) { // steerable() said yes in this same tick; kept as a backstop for adapters without it
      this.store.append(id, 'steer_dropped', { reason: 'turn-ending', input });
      return drop('turn-ending');
    }
    return { queued: false, delivered: true, steer: true };
  }

  // Starts (or resumes) the job's agent and delivers its text, marking an owner job that begins a fresh turn over the
  // family cap as an over-cap owner turn (tracked for the +OWNER_OVER_CAP budget).
  _deliverJob(job) {
    const ownerReceipt = job.ownerInput === undefined ? undefined : {
      pending: () => this._fold(job.id)?.ownerInputs.get(job.ownerInput)?.undelivered === false,
      settle: (delivered) => this._settleOwnerInput(job.id, job.ownerInput, delivered),
    };
    if (ownerReceipt && !ownerReceipt.pending()) { job.deliveryResult = 'dropped'; return; }
    if (job.serverPing === true || job.bgWake === true || job.resume === true) {
      const stopCheck = this._checkOwnerStoppedState(job.id);
      const preStopCheck = stopCheck.stopped || stopCheck.unreadable
        ? { stale: false, unreadable: false }
        : this._checkPreStopAutoWakeState(job);
      if (stopCheck.unreadable || preStopCheck.unreadable) {
        // rn-f439358d9cea M2: fail closed on unreadable fold at dispatch (never deliver the automated wake),
        // while preserving queued log work (do not mark inputs-consumed as dropped/failed).
        job.deliveryResult = 'dropped';
        return;
      }
      if (stopCheck.stopped || preStopCheck.stale) {
        if (job.upTo !== undefined) this._consumed(job, 'dropped');
        else if (Number.isSafeInteger(job.inputSeq)) {
          try { this.store.append(job.id, 'inputs-consumed', { upTo: job.inputSeq, seqs: [job.inputSeq], how: 'dropped', ...wakeRecord(job) }); } catch { /* log gone */ }
        }
        this._restoreStatusAfterDrop(job.id);
        job.deliveryResult = 'dropped';
        return;
      }
    }
    if (this._isQueuedOwnerJobSupersededByStop(job)) {
      if (ownerReceipt) ownerReceipt.settle(false);
      if (job.upTo !== undefined) this._consumed(job, 'dropped');
      else if (job.ownerInput === undefined && Number.isSafeInteger(job.inputSeq)) {
        try { this.store.append(job.id, 'inputs-consumed', { upTo: job.inputSeq, seqs: [job.inputSeq], how: 'dropped', ...wakeRecord(job) }); } catch { /* log gone */ }
      }
      this._restoreStatusAfterDrop(job.id);
      job.deliveryResult = 'dropped';
      return;
    }
    if (ownerReceipt) {
      const current = this._fold(job.id);
      if (current.exit || current.archived || isRetiredMeta(current.meta) ||
        (job.ownerResend && !this._isCurrentOwnerCoordinator(job.id, current.ownerInputs.get(job.ownerInput), { dispatching: true }))) {
        ownerReceipt.settle(false);
        job.deliveryResult = 'dropped';
        return;
      }
    }
    if (job.compactGuard) {
      // H1 + H2: stale queued /compact must never cross a session replacement, dead process, withdrawn capability,
      // or retired/reassigned role authority (even with an unchanged session).
      const live = this.live.get(job.id);
      const fold = this._fold(job.id);
      const sidOk = !job.compactGuard.expectedSessionId || (live?.sessionId && live.sessionId === job.compactGuard.expectedSessionId);
      const capOk = job.compactGuard.requireCompactSupported !== true || fold?.compactSupported === true;
      const authOk = this._compactGuardAuthorityOk(fold, job.compactGuard);
      if (!live?.handle || live.configStale || !sidOk || !capOk || !authOk) {
        const dropReason = !authOk ? 'role-changed' : !sidOk ? 'session-changed' : !capOk ? 'no-compact' : 'pre-delivery-drop';
        if (Number.isSafeInteger(job.compactInputSeq)) {
          try {
            this._dropManagedCompactPreDelivery(job.id, { seq: job.compactInputSeq, sessionId: job.compactGuard.expectedSessionId, reason: dropReason });
          } catch { /* log gone */ }
        } else {
          this._consumed(job, 'dropped');
          this.store.append(job.id, 'compacting', {
            active: false,
            result: 'cancelled',
            trigger: 'manual',
            preDelivery: true,
            reason: dropReason,
            ...(job.compactGuard.expectedSessionId ? { sessionId: job.compactGuard.expectedSessionId } : {}),
          });
        }
        // Restore visible status when no queued job remains for this agent (ordinary queued jobs are pumped next untouched).
        if (!this.queue.some((j) => j.id === job.id) && this._fold(job.id)?.lastStatus?.status === 'queued') {
          if (live?.handle && !live.parked && live.status !== 'exited') {
            this.store.append(job.id, 'status', { status: live.status === 'running' ? 'running' : 'idle' });
          } else if (fold?.park) {
            this.store.append(job.id, 'status', { status: 'parked' });
          }
        }
        return;
      }
    }
    if (job.noticeOrigin?.wakeOrigins.length) this.store.append(job.id, 'resume-origin', job.noticeOrigin);
    const entry = this.live.get(job.id) ?? this._resume(job.id, job.spec, { yieldHolds: job.yieldHolds !== false, owner: job.owner === true });
    this._noteOverCap(job, entry);
    this._consumed(job); // idea-869: before the hand-off (a send that throws goes to _failJob, which drops them all the same)
    if (entry && Number.isSafeInteger(job.compactInputSeq)) entry.activeCompactInputSeq = job.compactInputSeq;
    try {
      const delivered = this._deliverWithOwnerConfirm(job, entry, job.text, job.images ?? [], ownerReceipt);
      if (!delivered && entry && Number.isSafeInteger(job.compactInputSeq) && entry.activeCompactInputSeq === job.compactInputSeq) {
        entry.activeCompactInputSeq = null;
      }
    } catch (err) {
      if (entry && Number.isSafeInteger(job.compactInputSeq) && entry.activeCompactInputSeq === job.compactInputSeq) {
        entry.activeCompactInputSeq = null;
      }
      throw err;
    }
  }

  _confirmOrderedOwnerDelivery(id, orderedOwnerSeq) {
    if (!Number.isSafeInteger(orderedOwnerSeq) || !this.store.exists(id)) return false;
    const st = this._getOwnerOrder(id);
    if (st.latestStopSeq > orderedOwnerSeq) return false;
    const nextOrderSeq = Math.max(st.seq, orderedOwnerSeq);
    const nextResumeSeq = Math.max(st.latestResumeSeq, orderedOwnerSeq);
    if (nextOrderSeq > st.seq || nextResumeSeq > st.latestResumeSeq) {
      this._persistOwnerOrder(id, { seq: nextOrderSeq, latestStopSeq: st.latestStopSeq, latestResumeSeq: nextResumeSeq }, 'resume-commit');
      st.seq = nextOrderSeq;
      st.latestResumeSeq = nextResumeSeq;
    }
    const cur = projectedLabels(this._fold(id)?.meta);
    const prevStopped = String(cur[OWNER_STOPPED_LABEL] ?? '').trim();
    const prevSeqRaw = String(cur[OWNER_ACTION_SEQ_LABEL] ?? '').trim();
    const prevSeq = parseOwnerActionSeq(prevSeqRaw);
    const nextSeq = Math.max(orderedOwnerSeq, prevSeq);
    if (prevStopped) {
      this.store.append(id, 'meta', {
        patch: { labels: { [OWNER_STOPPED_LABEL]: '', [OWNER_ACTION_SEQ_LABEL]: String(nextSeq) } },
      });
      st.lastClear = { seq: orderedOwnerSeq, prev: prevStopped };
    } else if (nextSeq > prevSeq) {
      this.store.append(id, 'meta', {
        patch: { labels: { [OWNER_ACTION_SEQ_LABEL]: String(nextSeq) } },
      });
    }
    return true;
  }

  _deliverWithOwnerConfirm(job, entry, text, images = [], ownerReceipt) {
    const orderedOwnerSeq = job.owner === true && Number.isSafeInteger(job.ownerActionSeq) ? job.ownerActionSeq : null;
    if (orderedOwnerSeq !== null && this.store.exists(job.id)) {
      const st = this._getOwnerOrder(job.id);
      if (st.latestStopSeq > orderedOwnerSeq) {
        ownerReceipt?.settle(false);
        job.deliveryResult = 'dropped';
        return false;
      }
    }
    const trackedReceipt = ownerReceipt && orderedOwnerSeq !== null ? {
      pending: () => ownerReceipt.pending(),
      settle: (confirmed) => {
        const wasPending = ownerReceipt.pending();
        ownerReceipt.settle(confirmed);
        if (confirmed === true && wasPending) {
          if (this._confirmOrderedOwnerDelivery(job.id, orderedOwnerSeq)) {
            job.ownerDeliveryConfirmed = true;
          }
        }
      },
    } : ownerReceipt;
    let delivered;
    try {
      delivered = this._deliver(entry, text, images, trackedReceipt);
    } catch (err) {
      job.deliveryResult = 'failed';
      throw err;
    }
    if (!delivered) {
      trackedReceipt?.settle(false);
      job.deliveryResult = 'failed';
      return false;
    }
    if (trackedReceipt && job.ownerInput !== undefined && this._fold(job.id)?.ownerInputs.get(job.ownerInput)?.undelivered === true) {
      job.deliveryResult = 'failed';
      return false;
    }
    job.deliveryResult = 'delivered';
    if (!trackedReceipt && orderedOwnerSeq !== null) {
      if (this._confirmOrderedOwnerDelivery(job.id, orderedOwnerSeq)) {
        job.ownerDeliveryConfirmed = true;
      }
    }
    return true;
  }

  _checkPreStopAutoWakeState(job) {
    if (!job || (job.serverPing !== true && job.bgWake !== true && job.resume !== true)) {
      return { stale: false, unreadable: false };
    }
    if (!this.store.exists(job.id)) return { stale: false, unreadable: false };
    let fold = null;
    let st = null;
    try {
      fold = this._fold(job.id);
      st = this._getOwnerOrder(job.id);
    } catch (error) {
      return { stale: false, unreadable: true, error };
    }
    const stopEventSeq = fold?.ownerStopEventSeq ?? 0;
    if (stopEventSeq > 0) {
      const wakeSeq = Number.isSafeInteger(job.inputSeq) ? job.inputSeq : (Number.isSafeInteger(job.upTo) ? job.upTo : null);
      if (wakeSeq === null || wakeSeq <= stopEventSeq) return { stale: true, unreadable: false };
    }
    if (Number.isSafeInteger(job.admittedStopSeq) && st.latestStopSeq > job.admittedStopSeq) {
      return { stale: true, unreadable: false };
    }
    return { stale: false, unreadable: false };
  }

  _isPreStopAutoWake(job, { failClosed = false } = {}) {
    const state = this._checkPreStopAutoWakeState(job);
    return state.unreadable ? Boolean(failClosed) : state.stale;
  }

  _discardPreStopAutoWakes(id) {
    if (!this.store.exists(id)) return 0;
    let f = null;
    try { f = this._fold(id); } catch { return 0; }
    const pending = f?.pending;
    if (!Array.isArray(pending) || !pending.length) return 0;
    const stopped = this._isOwnerStopped(id);
    const stopEventSeq = f?.ownerStopEventSeq ?? 0;
    if (!stopped && stopEventSeq <= 0) return 0;
    const stale = pending.filter((p) => (p.serverPing === true || p.origin === 'bg-wake' || p.resume === true) && (stopped || !Number.isSafeInteger(p.seq) || p.seq <= stopEventSeq));
    if (!stale.length) return 0;
    const seqs = stale.map((p) => p.seq).filter(Number.isSafeInteger);
    try {
      if (seqs.length === stale.length) {
        this.store.append(id, 'inputs-consumed', { upTo: Math.max(...seqs), seqs, how: 'dropped', ...wakeRecord(...stale) });
      } else if (stale.length === pending.length) {
        this.store.append(id, 'inputs-consumed', { how: 'dropped', ...wakeRecord(...stale) });
      } else if (seqs.length) {
        this.store.append(id, 'inputs-consumed', { upTo: Math.max(...seqs), seqs, how: 'dropped', ...wakeRecord(...stale) });
      }
    } catch { /* log gone */ }
    if ((this._fold(id)?.pending?.length ?? 0) === 0) this._restoreStatusAfterDrop(id);
    return stale.length;
  }

  _settleOwnerInput(id, input, delivered) {
    if (this._fold(id)?.ownerInputs.get(input)?.undelivered !== false) return;
    this.store.append(id, 'owner-input-delivery', { input, outcome: delivered ? 'delivered' : 'undelivered' });
  }

  _failOwnerInputs(id) {
    const inputs = this._fold(id)?.ownerInputs;
    if (!inputs?.size) return;
    for (const [seq] of inputs) this._settleOwnerInput(id, seq, false);
    this.queue = this.queue.filter((job) => job.id !== id || job.ownerInput === undefined);
  }

  _isCurrentOwnerCoordinator(id, input, { dispatching = false } = {}) {
    if (!input.team || !input.lane) return false;
    const teams = loadTeamsRegistry(undefined, { rewriteBom: false });
    const inputLane = ownerLaneInTeam(input.team, input.lane, teams);
    const candidates = [];
    for (const other of this.store.ids()) {
      let fold;
      try { fold = this._foldScan(other); } catch { continue; }
      if (!fold?.created || fold.exit || fold.archived || isRetiredMeta(fold.meta)) continue;
      const { role, team, lane, labels } = identityOf(fold.meta);
      const teamKey = scopeKey(team);
      if (!OWNER_COORDINATOR_ROLES.includes(role) || teamKey !== input.team ||
        ownerLaneInTeam(teamKey, scopeKey(lane), teams) !== inputLane ||
        /^(1|true)$/i.test(String(labels.orphan ?? '').trim()) || /^\s*\(old\)/i.test(fold.meta?.title ?? '') ||
        labels['handoff-successor']) continue;
      // The pump removes this job from the queue just before calling _deliverJob.
      const active = this.live.has(other) || fold.status === 'parked' ||
        (dispatching && other === id) || this.queue.some(j => j.id === other);
      const resumable = this._resumable(fold);
      if ((!active && !resumable) || fold.status === 'error') continue;
      candidates.push({
        id: other, status: active ? fold.status : 'lost', resumable, labels: projectedLabels(fold.meta), title: fold.meta?.title,
        createdAt: new Date(Number.isFinite(fold.created.ts) ? fold.created.ts : 0).toISOString(),
      });
    }
    const { winner, conflict } = resolveLeadWinner(candidates);
    return !conflict && winner?.id === id && !this._resolveRetiredLeadTarget(id).inSwap;
  }

  undeliveredOwnerInputs(team, lane) {
    const rows = [];
    const teams = loadTeamsRegistry(undefined, { rewriteBom: false });
    const teamKey = scopeKey(team);
    const wantLane = ownerLaneInTeam(teamKey, scopeKey(lane), teams);
    // Boot folds all logs. A delivery write also folds the source before appending its outcome.
    const ids = this._foldsWarm ? this.folds.keys() : this.store.ids();
    for (const id of ids) {
      if (this._foldsWarm && !this.folds.get(id)?.ownerInputs.size) continue;
      let fold;
      try { fold = this._foldScan(id); } catch { continue; }
      for (const [seq, input] of fold?.ownerInputs ?? []) {
        if (!input.undelivered || (team !== undefined && teamKey !== input.team)) continue;
        const inputLane = ownerLaneInTeam(input.team, input.lane, teams);
        if (lane === undefined || wantLane === inputLane) {
          rows.push({ agentId: id, seq, text: input.text, team: input.team, lane: inputLane, ts: input.ts });
        }
      }
    }
    return rows.sort((a, b) => a.ts - b.ts);
  }

  dismissOwnerInput(id, input) {
    if (this._fold(id)?.ownerInputs.get(input)?.undelivered !== true) return false;
    this.store.append(id, 'owner-input-delivery', { input, outcome: 'dismissed' });
    return true;
  }

  // An owner/digest job that begins a fresh turn over the family cap is tracked against its over-cap budget
  // (+OWNER_OVER_CAP / +digestReserve) until that turn ends.
  _noteOverCap(job, entry) {
    if (!entry || entry.inflight > 0 || this._running(job.family) < (this.turnCaps[job.family] ?? this.turnCaps.other)) return;
    const kind = this._overCapKind(job);
    if (!kind) return;
    const [key, budget] = kind === 'owner' ? ['ownerOverCap', this.overCapOwner] : ['digestOverCap', this.overCapDigest];
    entry[key] = (entry[key] ?? 0) + 1;
    budget.set(job.family, (budget.get(job.family) ?? 0) + 1);
  }

  // A send to a digest agent (a transient-error retry, a coalesced follow-up) keeps the digest's queue priority.
  _isDigest(id, spec) {
    if (spec?.meta) return isDigestMeta(spec.meta);
    try { return isDigestMeta(this._fold(id)?.meta); } catch { return false; }
  }

  // Moves a queued job (that just became owner via coalesce) to the owner segment of its family's queue.
  _reinsertOwner(job) {
    const idx = this.queue.indexOf(job);
    if (idx === -1) return;
    this.queue.splice(idx, 1);
    this._enqueue(job);
  }

  // Live tail of every log append: fn(id, event). Returns the unsubscribe.
  subscribe(fn) { return this.store.onAppend(fn); }

  _checkOwnerStoppedState(id) {
    if (!this.store.exists(id)) return { stopped: false, unreadable: false };
    let fold = null;
    try {
      fold = this._fold(id);
    } catch (error) {
      return { stopped: false, unreadable: true, error };
    }
    return {
      stopped: Boolean(String(projectedLabels(fold?.meta)?.[OWNER_STOPPED_LABEL] ?? '').trim()),
      unreadable: false,
    };
  }

  _isOwnerStopped(id, { failClosed = false } = {}) {
    const state = this._checkOwnerStoppedState(id);
    return state.unreadable ? Boolean(failClosed) : state.stopped;
  }

  _persistOwnerOrder(id, next, kind) {
    if (!this.store.exists(id)) return;
    this.store.append(id, 'owner-action', {
      kind,
      actionSeq: next.seq,
      latestStopSeq: next.latestStopSeq,
      latestResumeSeq: next.latestResumeSeq,
    });
  }

  _getOwnerOrder(id) {
    let st = this._ownerOrder.get(id);
    if (st) return st;
    const fold = this.store.exists(id) ? this._fold(id) : null;
    const labels = projectedLabels(fold?.meta);
    const persistedSeq = parseOwnerActionSeq(labels[OWNER_ACTION_SEQ_LABEL]);
    const stopped = Boolean(String(labels[OWNER_STOPPED_LABEL] ?? '').trim());
    const foldSeq = Number.isSafeInteger(fold?.ownerOrderSeq) ? fold.ownerOrderSeq : 0;
    const foldStopSeq = Number.isSafeInteger(fold?.ownerStopSeq) ? fold.ownerStopSeq : 0;
    const foldResumeSeq = Number.isSafeInteger(fold?.ownerResumeSeq) ? fold.ownerResumeSeq : 0;
    const latestStopSeq = Math.max(foldStopSeq, stopped ? persistedSeq : 0);
    const latestResumeSeq = Math.max(foldResumeSeq, !stopped && persistedSeq > 0 ? persistedSeq : 0);
    const seq = Math.max(foldSeq, persistedSeq, latestStopSeq, latestResumeSeq);
    st = {
      seq,
      latestStopSeq,
      latestResumeSeq,
      lastClear: null,
    };
    this._ownerOrder.set(id, st);
    return st;
  }

  beginOwnerAction(id, kind) {
    if (!this.store.exists(id)) throw Object.assign(new Error(`no such agent ${id}`), { status: 404 });
    if (kind !== 'stop' && kind !== 'resume') throw Object.assign(new Error('invalid owner action kind'), { status: 400 });
    const st = this._getOwnerOrder(id);
    const seq = st.seq + 1;
    // Stops immediately advance latestStopSeq (fail-safe). Resumes only advance latestResumeSeq when
    // delivery/resume actually commits (rn-0cb7ae916d6a M1: a failed owner send must never supersede Stop).
    const nextStopSeq = kind === 'stop' ? Math.max(st.latestStopSeq, seq) : st.latestStopSeq;
    this._persistOwnerOrder(id, { seq, latestStopSeq: nextStopSeq, latestResumeSeq: st.latestResumeSeq }, kind);
    st.seq = seq;
    st.latestStopSeq = nextStopSeq;
    return {
      seq,
      latestStopSeq: st.latestStopSeq,
      latestResumeSeq: st.latestResumeSeq,
    };
  }

  _isQueuedOwnerJobSupersededByStop(job) {
    if (!job || job.kind !== 'send' || (job.owner !== true && job.ownerInput === undefined)) return false;
    if (!this.store.exists(job.id)) return false;
    const st = this._getOwnerOrder(job.id);
    if (Number.isSafeInteger(job.ownerActionSeq)) return st.latestStopSeq > job.ownerActionSeq;
    return st.latestStopSeq > 0 && st.latestStopSeq > st.latestResumeSeq;
  }

  _restoreStatusAfterDrop(id) {
    if (this.queue.some((j) => j.id === id)) return;
    let fold = null;
    try { fold = this._fold(id); } catch { return; }
    if (fold?.lastStatus?.status !== 'queued') return;
    const live = this.live.get(id);
    if (live?.handle && !live.parked && live.status !== 'exited') {
      this.store.append(id, 'status', { status: live.status === 'running' ? 'running' : 'idle' });
    } else if (fold?.park) {
      this.store.append(id, 'status', { status: 'parked' });
    } else {
      this.store.append(id, 'status', { status: 'idle' });
    }
  }

  cancel(id, reason = 'cancel', origin = {}, opts = {}) {
    if (opts.ownerActionSeq !== undefined) {
      if (!Number.isSafeInteger(opts.ownerActionSeq) || opts.ownerActionSeq <= 0) {
        throw Object.assign(new Error('ownerActionSeq must be a positive integer'), { status: 400 });
      }
      if (this.store.exists(id)) {
        const st = this._getOwnerOrder(id);
        if (st.latestResumeSeq > opts.ownerActionSeq) {
          return { superseded: true, cancelledRunning: false, droppedQueued: 0 };
        }
        if (opts.ownerActionSeq > st.seq || opts.ownerActionSeq > st.latestStopSeq) {
          const nextSeq = Math.max(st.seq, opts.ownerActionSeq);
          const nextStopSeq = Math.max(st.latestStopSeq, opts.ownerActionSeq);
          this._persistOwnerOrder(id, { seq: nextSeq, latestStopSeq: nextStopSeq, latestResumeSeq: st.latestResumeSeq }, 'stop');
          st.seq = nextSeq;
          st.latestStopSeq = nextStopSeq;
        }
      }
    }
    const isOwnerStopCancel = opts.owner === true || opts.ownerActionSeq !== undefined || this._isOwnerStopped(id);
    if (isOwnerStopCancel) this._suppressPendingBgWakes(id);
    let droppedQueued = 0;
    if (opts.dropQueuedOwner !== false) {
      const dropQueuedAutoWakes = isOwnerStopCancel;
      const keep = [];
      for (const job of this.queue) {
        const isTargetOwnerSend = job.id === id
          && job.kind === 'send'
          && (job.owner === true || job.ownerInput !== undefined)
          && (opts.ownerActionSeq === undefined || !Number.isSafeInteger(job.ownerActionSeq) || job.ownerActionSeq <= opts.ownerActionSeq);
        const isTargetAutoWake = dropQueuedAutoWakes
          && job.id === id
          && job.kind === 'send'
          && (job.serverPing === true || job.bgWake === true || job.resume === true);
        if (!isTargetOwnerSend && !isTargetAutoWake) {
          keep.push(job);
          continue;
        }
        droppedQueued += 1;
        if (job.ownerInput !== undefined) this._settleOwnerInput(id, job.ownerInput, false);
        if (job.upTo !== undefined) this._consumed(job, 'dropped');
        else if (job.ownerInput === undefined) {
          try {
            this.store.append(id, 'inputs-consumed', {
              ...(Number.isSafeInteger(job.inputSeq) ? { upTo: job.inputSeq, seqs: [job.inputSeq] } : {}),
              how: 'dropped',
              ...wakeRecord(job),
            });
          } catch { /* log gone */ }
        }
      }
      if (droppedQueued > 0) {
        this.queue = keep;
        this._announceQueue();
        this._restoreStatusAfterDrop(id);
      }
    }
    const entry = this.live.get(id);
    if (!entry?.handle) {
      if (droppedQueued > 0) {
        this.store.append(id, 'cancel', { ...origin, ...(reason && reason !== 'cancel' ? { reason } : {}), droppedQueued });
        return { superseded: false, cancelledRunning: false, droppedQueued };
      }
      throw new Error(`agent ${id} is not running`);
    }
    entry.cancelled = true;
    if (!entry.stopKilling && (!entry.stopCause || entry.stopCause === 'cancel')) entry.stopCause = reason;
    this.store.append(id, 'cancel', { ...origin, ...(reason && reason !== 'cancel' ? { reason } : {}), ...(droppedQueued ? { droppedQueued } : {}) });
    entry.handle.cancel();
    return { superseded: false, cancelledRunning: true, droppedQueued };
  }

  kill(id, cause = 'kill') {
    const entry = this.live.get(id);
    if (!entry?.handle) return;
    entry.stopCause = cause;
    entry.stopKilling = true;
    entry.killSent = true;
    entry.handle.kill();
  }

  // Meta changes (rename, labels) are events too, so the log stays the single source of truth.
  updateMeta(id, patch = {}) {
    if (!this.store.exists(id)) throw new Error(`no such agent ${id}`);
    const clean = pickMeta(patch);
    // idea-3024 H2: canonicalize native Claude effort once before validating/persisting, and refuse (403)
    // a meta write that changes thinkingOptionId or model incompatibly on an attested record.
    if (clean.model !== undefined || clean.thinkingOptionId !== undefined) {
      const f = this._fold(id);
      const provider = f?.created?.provider;
      if (clean.thinkingOptionId !== undefined && clean.thinkingOptionId !== null && usesNativeCliEffort(provider)) {
        const canonEffort = canonicalClaudeEffort(clean.thinkingOptionId);
        if (canonEffort) clean.thinkingOptionId = canonEffort;
      }
      const attested = attestedModelOf(f?.meta);
      if (attested) {
        const attestedEffort = attestedEffortOf(f?.meta, f?.created?.meta);
        const nextModel = clean.model !== undefined ? clean.model : (f.meta?.model ?? f.created?.model);
        const nextEffort = clean.thinkingOptionId !== undefined ? clean.thinkingOptionId : (f.meta?.thinkingOptionId ?? null);
        if (!attestedModelMatches(attested, nextModel, provider, { attestedEffort, actualEffort: nextEffort, tierA: isAttestedTierA(f?.meta) })) {
          throw Object.assign(
            new Error(`cannot change model/effort via meta for attested Review agent (attested=${attested}${attestedEffort ? `, effort=${attestedEffort}` : ''}, requested=${nextModel}${nextEffort ? `, effort=${nextEffort}` : ''})`),
            { status: 403 },
          );
        }
      }
    }
    // idea-3109 r16 gap 4b: an admin meta patch is held to the Lead model rule at write time (the same check _start runs):
    // an unpinned Lead patched to Hydrogen records the default chain's Gemini rung instead. The pin comes from the record or
    // this patch's own labels (an admin write may record one).
    if (clean.model) {
      const f = this._fold(id);
      const meta = { ...(f?.created?.meta ?? {}), ...(f?.meta ?? {}), ...clean, labels: { ...(f?.created?.meta?.labels ?? {}), ...(f?.meta?.labels ?? {}), ...(clean.labels ?? {}) } };
      const fix = leadLaunchGuard({ meta, model: clean.model });
      if (fix) { clean.model = fix.model; clean.thinkingOptionId = fix.effort; }
    }
    const apply = () => {
      const event = this.store.append(id, 'meta', { patch: clean });
      if (clean.role !== undefined || clean.labels?.role !== undefined) {
        if (isRetiredMeta(this._fold(id)?.meta)) this._failOwnerInputs(id);
      }
      return event;
    };
    return clean.model ? this._withBudget(id, clean.model, apply) : apply();
  }

  /**
   * idea-2821 compare-and-set on labels: append `labels` only when, for every key in `ifLabels`, the current label value
   * (trimmed; absent reads as "") is one of the listed strings. The check and the append are one synchronous step, so no other
   * write can land between them. `ifArchived` (optional boolean) also requires the agent's archived state to match at write time
   * (the token-flag sweep of an archived agent never clears one that was unarchived since it listed). Returns { applied }.
   * The compare reads the labels the server projects (toAgent): a non-empty first-class meta field (role, lane, ...) wins over a
   * stale nested `labels.<key>`, so a role written as meta.role (the normal path) is the role checked. `labels` may not write a
   * first-class key (it would land in the shadowed nested copy). `ifClosed` (optional boolean) requires the agent's closed-for-good
   * state at write time (status exited/lost with no resumable session: what the server lists as closed and isRetiredAgent
   * counts retired), so a queued or lost agent that came back since the listing is never treated as retired.
   */
  updateLabelsIf(id, { labels, ifLabels, ifArchived, ifClosed, ownerAction } = {}) {
    if (!this.store.exists(id)) throw new Error(`no such agent ${id}`);
    const isMap = (v) => v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0;
    if (!isMap(labels)) throw new Error('labels required');
    if (!isMap(ifLabels) || !Object.values(ifLabels).every(Array.isArray)) throw new Error('ifLabels must map label keys to lists');
    if (ifArchived !== undefined && typeof ifArchived !== 'boolean') throw new Error('ifArchived must be a boolean');
    if (ifClosed !== undefined && typeof ifClosed !== 'boolean') throw new Error('ifClosed must be a boolean');
    if (ownerAction !== undefined) {
      if (!ownerAction || typeof ownerAction !== 'object' || Array.isArray(ownerAction)
        || (ownerAction.kind !== 'stop' && ownerAction.kind !== 'resume' && ownerAction.kind !== 'restore-stop')
        || !Number.isSafeInteger(ownerAction.seq) || ownerAction.seq <= 0) {
        throw Object.assign(new Error('ownerAction must be { kind: "stop" | "resume" | "restore-stop", seq: positive integer }'), { status: 400 });
      }
    }
    const firstClass = Object.keys(labels).filter((k) => FIRST_CLASS_LABELS.includes(k));
    if (firstClass.length) throw new Error(`labels-if may not write ${firstClass.join(', ')}`);
    const st = ownerAction ? this._getOwnerOrder(id) : null;
    const ownerMeta = () => (st ? {
      latestStopSeq: st.latestStopSeq,
      latestResumeSeq: st.latestResumeSeq,
      ...(st.lastClear ? { lastClear: st.lastClear } : {}),
    } : {});
    if (ownerAction) {
      if ((ownerAction.kind === 'stop' && st.latestResumeSeq > ownerAction.seq)
        || (ownerAction.kind === 'resume' && st.latestStopSeq > ownerAction.seq)
        || (ownerAction.kind === 'restore-stop' && st.latestResumeSeq >= ownerAction.seq)) {
        return { applied: false, superseded: true, ...ownerMeta() };
      }
      const nextSeq = Math.max(st.seq, ownerAction.seq);
      const nextStopSeq = ownerAction.kind === 'stop' ? Math.max(st.latestStopSeq, ownerAction.seq) : st.latestStopSeq;
      if (nextSeq > st.seq || nextStopSeq > st.latestStopSeq) {
        this._persistOwnerOrder(id, { seq: nextSeq, latestStopSeq: nextStopSeq, latestResumeSeq: st.latestResumeSeq }, ownerAction.kind);
        st.seq = nextSeq;
        st.latestStopSeq = nextStopSeq;
      }
    }
    const fold = this._fold(id);
    if (ifArchived !== undefined && Boolean(fold?.archivedAt) !== ifArchived) return { applied: false, ...(ownerAction ? { superseded: false, ...ownerMeta() } : {}) };
    if (ifClosed !== undefined && this._closedForGood(id) !== ifClosed) return { applied: false, ...(ownerAction ? { superseded: false, ...ownerMeta() } : {}) };
    const cur = projectedLabels(fold?.meta);
    for (const [k, allowed] of Object.entries(ifLabels)) {
      if (!allowed.map(String).includes(String(cur[k] ?? '').trim())) return { applied: false, ...(ownerAction ? { superseded: false, ...ownerMeta() } : {}) };
    }
    // H1: for managed compaction attempt stamps (non-empty vs.compact-attempt-id), atomically persist exact raw prior values
    // ONLY for compact-owned keys on the durable meta event itself; preserve exact legacy CAS return shape { applied: true }.
    const prevLabels = fold?.meta?.labels && typeof fold.meta.labels === 'object' ? fold.meta.labels : {};
    const stampAttemptId = typeof labels['vs.compact-attempt-id'] === 'string' && labels['vs.compact-attempt-id'].trim()
      ? labels['vs.compact-attempt-id'].trim()
      : null;
    const compactReplaced = stampAttemptId
      ? Object.fromEntries(
          Object.keys(labels)
            .filter((k) => COMPACT_OWNED_LABEL_KEYS.has(k))
            .map((k) => [k, prevLabels[k] === undefined || prevLabels[k] === null ? '' : String(prevLabels[k])])
        )
      : null;
    const nextPatchLabels = Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, String(v)]));
    if (ownerAction && ownerAction.kind !== 'restore-stop') {
      const nextSeq = Math.max(ownerAction.seq, parseOwnerActionSeq(cur[OWNER_ACTION_SEQ_LABEL]));
      nextPatchLabels[OWNER_ACTION_SEQ_LABEL] = String(nextSeq);
      if (ownerAction.kind === 'resume') {
        if (ownerAction.confirm === true && ownerAction.seq > st.latestResumeSeq) {
          this._persistOwnerOrder(id, { seq: Math.max(st.seq, ownerAction.seq), latestStopSeq: st.latestStopSeq, latestResumeSeq: ownerAction.seq }, 'resume-commit');
          st.latestResumeSeq = ownerAction.seq;
        }
        if (Object.hasOwn(labels, OWNER_STOPPED_LABEL) && String(labels[OWNER_STOPPED_LABEL] ?? '').trim() === '') {
          const prevStopped = String(cur[OWNER_STOPPED_LABEL] ?? '').trim();
          if (prevStopped) st.lastClear = { seq: ownerAction.seq, prev: prevStopped };
        }
      }
    }
    this.store.append(id, 'meta', {
      patch: { labels: nextPatchLabels },
      ...(compactReplaced ? { compactReplaced } : {}),
    });
    if (Object.hasOwn(labels, OWNER_STOPPED_LABEL) && String(labels[OWNER_STOPPED_LABEL] ?? '').trim() !== '') {
      this._suppressPendingBgWakes(id);
    }
    return { applied: true, ...(ownerAction ? { seq: ownerAction.seq, ...ownerMeta() } : {}) };
  }

  // Only metered models need an asynchronous usage fold. Keep ordinary runner
  // operations synchronous and read live state again after that fold settles.
  _withBudget(id, model, apply) {
    const f = this._specFold(id);
    if (!f?.created) return apply();
    const target = model ?? effModel(f.created, f.meta);
    const pool = budgetPool(adapterProvider(f.created.provider), target);
    if (!pool) return apply();
    return checkPoolBudget(pool, this.budgetHome, target).then(apply);
  }

  // ACP effort-only changes go directly to the session between prompts. Model, mode and Claude CLI settings
  // are meta patches read at process start. A running prompt keeps the settings it started with.
  setConfig(id, config = {}) {
    return this._withBudget(id, config.model, () => this._setConfig(id, config));
  }

  // idea-2850: `source` records who asked (ui-picker / profile-enforce / api / a caller agent id); absent = 'unknown'. Pure provenance on
  // the meta event next to the patch (never inside it): it changes nothing about the config.
  _setConfig(id, { model, modeId, thinkingOptionId, source, ownerPin = false }) {
    source = sanitizeSource(source);
    if (!this.store.exists(id)) throw new Error(`no such agent ${id}`);
    const f = this._fold(id);
    const isLead = String(f.meta?.role ?? f.meta?.labels?.role ?? f.created?.meta?.role ?? '').trim().toLowerCase() === 'lead';
    // idea-3109 r16 H2: a Lead goes to gemini-4-hydrogen-* only on an owner config change (ownerPin: admin caller, not the
    // server's profile-enforce), which records the pin; an agent (the Lead itself, its Buddy) is refused.
    let leadPin;
    if (model !== undefined && isLeadHydrogen(model) && isLead) {
      if (!ownerPin) throw Object.assign(new Error(`a Lead runs ${model} only on an owner pin (the default Lead chain is Opus -> Sol -> Neon)`), { status: 403 });
      leadPin = String(model).split('/').pop();
    }
    const provider = f.created.provider;
    const e = this.live.get(id);
    // idea-2992 / idea-3024: block incompatible model or effort changes for a Review agent with a server-attested model/effort at any time.
    if (model !== undefined || thinkingOptionId !== undefined) {
      const attested = attestedModelOf(f.meta);
      const attestedEffort = attestedEffortOf(f.meta, f.created?.meta);
      if (attested) {
        const nextModel = model !== undefined ? model : (f.meta?.model ?? f.created?.model);
        const nextEffort = thinkingOptionId !== undefined ? thinkingOptionId : (f.meta?.thinkingOptionId ?? null);
        if (!attestedModelMatches(attested, nextModel, provider, { attestedEffort, actualEffort: nextEffort, tierA: isAttestedTierA(f.meta) })) {
          throw Object.assign(
            new Error(`cannot change model/effort for attested Review agent (attested=${attested}${attestedEffort ? `, effort=${attestedEffort}` : ''}, requested=${nextModel}${nextEffort ? `, effort=${nextEffort}` : ''})`),
            { status: 403 },
          );
        }
      }
    }
    const handle = e?.handle;
    const offered = f.offered;
    const currentModel = effModel(f.created, f.meta);
    // Parked sessions retain the last advertised levels for the same model.
    const validateParkedEffort = offered?.efforts?.length && ((effort, targetModel) => {
      if (targetModel !== undefined && targetModel !== currentModel) {
        throw new Error(`${provider}: thinking levels for "${targetModel}" are not known until it starts`);
      }
      if (!offered.efforts.includes(effort)) {
        throw new Error(`${provider}: reasoning effort "${effort}" is not offered (one of ${offered.efforts.join(', ')})`);
      }
    });
    const patch = configPatch(PROVIDER_ALIASES[provider] ?? provider, { model, modeId, thinkingOptionId },
      handle?.validateEffort
        ? (effort, targetModel) => handle.validateEffort(effort, targetModel ?? (e.configStale ? f.meta?.model : undefined))
        : validateParkedEffort);
    // An ACP agent that has told us what it offers: anything else is refused here (HTTP 400), not skipped at the next start.
    if (offered && patch.acpMode !== undefined && offered.modes.length && !offered.modes.includes(patch.acpMode)) throw new Error(`${provider}: mode "${patch.acpMode}" is not offered (one of ${offered.modes.join(', ')})`);
    if (offered && patch.model !== undefined && offered.models.length && pickModel(patch.model, offered.models.map((m) => ({ modelId: m }))) === null && !this.adapters[provider]?.allowsUnlistedModel) throw new Error(`${provider}: model "${patch.model}" is not offered (one of ${offered.models.join(', ')})`);
    if (!Object.keys(patch).length) throw new Error('nothing to change');
    const busy = !!handle && (e.inflight > 0 || e.status === 'running');
    if (handle?.setEffort && thinkingOptionId != null && Object.keys(patch).length === 1 && !e.configStale) {
      const revision = e.effortPatchRevision;
      handle.setEffort(thinkingOptionId).then(() => {
        if (this.live.get(id) === e && e.effortPatchRevision === revision) this.store.append(id, 'meta', { patch, source });
      }).catch((error) => {
        if (this.live.get(id) === e) this.store.append(id, 'stderr', { line: `set reasoning effort ${thinkingOptionId} failed: ${error.message}` });
      }).finally(() => {
        if (this.live.get(id) === e && this._parkable(e)) this._scheduleParkAfterTurn(id, e);
      });
      return { appliesFrom: 'next-turn', busy };
    }
    if (isLead && ownerPin && source !== 'profile-enforce' && patch.model !== undefined) {
      const pick = patch.model.split('/').pop();
      if (pick.startsWith('claude-')) {
        this.store.append(id, 'meta', { patch: { labels: { [LEAD_MODEL_PICK_LABEL]: pick } }, source });
      }
    }
    if (leadPin !== undefined) patch.labels = { ...patch.labels, [LEAD_PIN_LABEL]: leadPin };
    this.store.append(id, 'meta', { patch, source });
    if (handle) {
      if (patch.thinkingOptionId !== undefined) e.effortPatchRevision = (e.effortPatchRevision ?? 0) + 1;
      e.configStale = true;
      if (!busy && this._parkableNow(e)) { this.park(id); this._pump(); } // idle process (park grace window): drop it so the next send resumes with the new args
      else if (!busy && this._parkable(e)) this._scheduleParkAfterTurn(id, e); // may have background work: the held park runs now (configStale: no grace)
    }
    return { appliesFrom: 'next-turn', busy };
  }

  // Archive keeps the agent revivable (unarchive + send): an idle parkable agent is parked first, a running one gets a
  // cancel and parks as soon as its turn ends. kill() (which logs an exit) is only for agents that can't park.
  // Conditional archive (`ifTurns` / `ifLastSeq`): verified synchronously against the fold, queue, pending inputs, and live
  // inflight count before touching queues, live handles, labels, or log. Returns `{ applied: false }` if state moved or a
  // prompt/turn is active/queued (or if already archived); otherwise marks `vs.auto-archived=1` (when `autoArchived: true`),
  // archives, and returns `{ applied: true }`.
  archive(id, { ifTurns, ifLastSeq, autoArchived } = {}, origin = {}) {
    if (!this.store.exists(id)) throw new Error(`no such agent ${id}`);
    const guarded = ifTurns !== undefined || ifLastSeq !== undefined;
    if (ifTurns !== undefined && !(Number.isSafeInteger(ifTurns) && ifTurns >= 0)) throw new Error('ifTurns must be a non-negative integer');
    if (ifLastSeq !== undefined && !(Number.isSafeInteger(ifLastSeq) && ifLastSeq >= 0)) throw new Error('ifLastSeq must be a non-negative integer');
    if (autoArchived !== undefined && typeof autoArchived !== 'boolean') throw new Error('autoArchived must be a boolean');
    if (guarded) {
      const fold = this._fold(id);
      if (fold?.archivedAt) return { applied: false };
      if (ifTurns !== undefined && (fold?.turns ?? 0) !== ifTurns) return { applied: false };
      if (ifLastSeq !== undefined && (fold?.lastSeq ?? null) !== ifLastSeq) return { applied: false };
      if (this.queue.some((j) => j.id === id) || (fold?.pending?.length ?? 0) > 0 || (this.live.get(id)?.inflight ?? 0) > 0) {
        return { applied: false };
      }
    }
    const droppedManagedSeqs = new Set();
    for (const j of this.queue) {
      if (j.id !== id) continue;
      if (j.compactGuard && Number.isSafeInteger(j.compactInputSeq)) {
        // H2: single atomic durable event consumes the managed input and settles pre-delivery cancellation on archive.
        try { this._dropManagedCompactPreDelivery(id, { seq: j.compactInputSeq, sessionId: j.compactGuard.expectedSessionId, reason: 'archived' }); } catch { /* log gone */ }
        droppedManagedSeqs.add(j.compactInputSeq);
      } else {
        this._consumed(j, 'dropped'); // idea-869: never replayed after an unarchive + restart
      }
    }
    this.queue = this.queue.filter((j) => j.id !== id); // an archived agent's waiting prompts are dropped
    // idea-869: so are the inputs no job of this runner carries (owed `own` inputs a restart left behind a cut turn, a queued
    // log's unstarted ones): drop any remaining managed compact entries via single durable event first, then clear ordinary pending.
    let left = [];
    try { left = this._fold(id)?.pending ?? []; } catch { /* unreadable log */ }
    for (const p of left) {
      if (p.compactManaged === true && Number.isSafeInteger(p.seq) && !droppedManagedSeqs.has(p.seq)) {
        try { this._dropManagedCompactPreDelivery(id, { seq: p.seq, sessionId: p.compactSessionId, reason: 'archived' }); } catch { /* log gone */ }
        droppedManagedSeqs.add(p.seq);
      }
    }
    const leftOrdinary = left.filter((p) => !droppedManagedSeqs.has(p.seq));
    if (leftOrdinary.length) { try { this.store.append(id, 'inputs-consumed', { how: 'dropped' }); } catch { /* log gone */ } }
    this._announceQueue();
    const e = this.live.get(id);
    if (e?.handle) {
      if (e.inflight === 0) this._stopKeepingSession(id, e, 'archive'); // idle or starting, no turn open: nothing to wait for
      else {
        e.archiveWhenIdle = true;
        e.stopCause = 'archive';
        e.stopKilling = true;
        try { this.cancel(id, 'archive', origin); } catch { /* already ending */ }
        e.archiveTimer = setTimeout(() => { if (this.live.get(id) === e) this._stopKeepingSession(id, e, 'archive'); this._pump(); }, this.archiveKillMs); // hung or ignoring cancel
        e.archiveTimer.unref?.();
      }
    } else this._reapArchivedNotLive(id);
    this._clearBgWake(id);
    this._bgWakeGen.set(id, (this._bgWakeGen.get(id) ?? 0) + 1); // invalidate pending forced-park wakes even after unarchive (without touching _startGen used by _reapAfterEnd)
    this._revivedRetired?.delete(id);
    if (autoArchived === true) {
      this.store.append(id, 'meta', { patch: { labels: { 'vs.auto-archived': '1' } } });
    }
    this._failOwnerInputs(id);
    this.store.append(id, 'archive', origin);
    for (const a of new Set(Object.values(this.adapters))) a.cleanup?.(id); // drop per-agent prompt file; a resume rewrites it
    let seat = false;
    try { seat = isSeatTranscript(this._fold(id)?.meta); } catch { /* unreadable log: nothing to scrub */ }
    if (seat) this.scrubSeatTranscript(id);
    this._pump();
    return { applied: true };
  }

  // @Dra M3b fix2 H1: retention for a mock seat (owner-only transcript, runner/seat-transcript.mjs). Its server dispatcher
  // archives it once the reply is read; the archive rewrites its log with input/reply/thought/error text scrubbed and seals
  // the id so anything appended later (a cancelled turn's tail, the park/exit records) is scrubbed at write time. Refuses
  // an agent that is not a seat. The fold caches are dropped so the next read refolds the scrubbed file.
  scrubSeatTranscript(id) {
    const meta = this._fold(id)?.meta;
    if (!isSeatTranscript(meta)) throw Object.assign(new Error(`${id} is not a mock seat`), { status: 400 });
    this._sealedSeats.add(id);
    const n = this.store.rewrite(id, redactSeatEvent);
    this.folds.delete(id);
    this._foldClean.delete(id);
    this._foldPins?.delete?.(id);
    // M1: fold-index.json never holds a seat this runner folded; one an older runner indexed is rewritten out now (deferred past
    // a boot pass that archives it: the post-listen save of runner/server.mjs then shares this save).
    if (this._indexedSeats?.delete(id)) setImmediate(() => { this.saveFoldIndex().catch(() => {}); });
    return n;
  }

  // Undoes archive (an agent archived by mistake): the log keeps the archive event, `unarchive` supersedes it. Never resumes anything.
  unarchive(id, origin = {}) {
    if (!this.store.exists(id)) throw new Error(`no such agent ${id}`);
    this._registerWorktreeRun(() => {
      const cwd = this._fold(id)?.created?.cwd;
      let isDirectory;
      try {
        isDirectory = cwd && statSync(cwd).isDirectory();
      } catch (err) {
        if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err;
      }
      if (!isDirectory) {
        if (hasWorktreeTrash(cwd)) throw Object.assign(new Error(WORKTREE_CLEANUP_BUSY), { status: 409 });
        throw Object.assign(new Error('worktree swept; spawn a fresh worker'), { status: 410 });
      }
      const wasAutoArchived = this._fold(id)?.meta?.labels?.['vs.auto-archived'] === '1';
      const live = this.live.get(id);
      this._clearArchive(live);
      if (live && live.stopCause === 'archive' && !live.killSent) { live.stopCause = null; live.stopKilling = false; }
      this.store.append(id, 'unarchive', wakeRecord(origin));
      if (wasAutoArchived) (this._revivedRetired ??= new Set()).add(id);
    });
  }

  _registerWorktreeRun(write) {
    const release = acquireWorktreeRunLock(this.worktreeRunLockDir);
    if (!release) throw Object.assign(new Error(WORKTREE_CLEANUP_BUSY), { status: 409 });
    try { write(); } finally { release(); }
  }

  // idea-3484b (Bug172 H1/M1): waking a parked/lost agent (send, resume) takes the worktree-run lock the sweep holds across
  // its roster re-read and removal, checks the cwd is still a directory, and writes the wake's first event before letting go.
  // So the sweep either sees the wake (a fresh input / non-idle status: the tree is held) or removed the tree first (410
  // here, nothing spawned). Busy lock: 409 WORKTREE_CLEANUP_BUSY before any write (the server retries it, as for unarchive).
  _wakeLocked(id, cwd, write) {
    // A wake nested in one already holding the lock (a job its _admit runs that sends again) keeps it: the lock is not re-entrant.
    const release = this._wakeLockHeld ? () => {} : acquireWorktreeRunLock(this.worktreeRunLockDir);
    if (!release) throw Object.assign(new Error(WORKTREE_CLEANUP_BUSY), { status: 409 });
    const outer = !this._wakeLockHeld;
    this._wakeLockHeld = true;
    try {
      if (typeof cwd === 'string' && cwd) {
        let isDirectory = false;
        try { isDirectory = statSync(cwd).isDirectory(); } catch (err) { if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err; }
        if (!isDirectory) {
          // idea-2785 M1 / idea-3484b: a missing cwd with a sibling `.vs-trash-<unit>-<pid>-<ts>` dir means removal is
          // in its post-move window and may still restore on failure; return retryable 409 without writing a permanent 410.
          if (hasWorktreeTrash(cwd)) {
            throw Object.assign(new Error(WORKTREE_CLEANUP_BUSY), { status: 409 });
          }
          // Re-check once in case a fallback restore moved the checkout back between statSync and the trash scan.
          try { isDirectory = statSync(cwd).isDirectory(); } catch (err) { if (err.code !== 'ENOENT' && err.code !== 'ENOTDIR') throw err; }
        }
        if (!isDirectory) {
          const message = `worktree removed: ${cwd}`;
          try { this.store.append(id, 'error', { message }); } catch { /* log gone */ }
          throw Object.assign(new Error(message), { status: 410 });
        }
      }
      return write();
    } finally {
      if (outer) this._wakeLockHeld = false;
      release();
    }
  }

  // Reads only this agent's log (lazy: no other file is touched).
  status(id, { scan = false } = {}) {
    const f = scan ? this._foldScan(id) : this._fold(id);
    if (!f) return null;
    let status = f.status;
    if (f.exit) status = 'exited';
    else if (!this.live.has(id) && status !== 'parked' && !this.queue.some((j) => j.id === id)) status = 'lost'; // log says running but no child in this process
    const { queued, ...rec } = f.rec;
    // R4-1: a tool can only be in flight in a running agent with a child; a lost/exited/parked log that ended mid-call has none.
    const openTool = status === 'running' ? rec.openTool ?? null : null;
    return { ...rec, ...(status === 'queued' && queued ? { queued } : {}), status, resumable: this._resumable(f), pendingPermissions: [...f.perms.values()], openTool, ...(status === 'idle' && this._bgHeldNow(id) ? { bgHeld: true } : {}) };
  }

  // idea-631: an idle live agent whose park the runner is holding on its own background work, OR that is still in the post-turn
  // grace + first probe (heldIds' rule, without its re-arm side effect): its turn end is not a report yet. False once the probe saw
  // no shell (it parks, leaving live) or the hold dropped (bg-stopped / held-dead clear heldSince).
  _bgHeldNow(id) {
    const e = this.live.get(id);
    if (!e || e.status !== 'idle' || e.perms.size > 0) return false; // a pending permission reads blocked (permission), not waiting-bg
    if (e.heldSince !== null && e.heldSince !== undefined) return true;
    if (this._wakeOwed(e)) return true; // the hold's shells exited (held-dead / probe saw none): the bg-wake turn is coming, not a report
    return !!(this._parkable(e) && this._mayHoldWork(e) && e.work?.length !== 0 && (e.parkTimer !== null || e.probing)); // post-turn window, only while a park check is coming
  }

  // Every agent's status in one call (roster seed): one pass over the logs, then served from the fold cache.
  statusAll() {
    const out = [];
    for (const id of this.store.ids()) {
      let s = null;
      try { s = this.status(id, { scan: true }); } catch { /* unreadable log: left out, like a failed per-id GET */ }
      if (s) out.push(s);
    }
    return out;
  }

  // Same result as statusAll(), but yields to the event loop whenever a slice has run for sliceMs, so a cold roster
  // scan (every log folded from byte 0) never blocks POST /agents, input, SSE or health behind it. Concurrent callers
  // share one in-flight scan. Returns { ids, agents }: ids is re-read after the scan and any agent created mid-scan is
  // folded in, so the two can't diverge.
  statusAllAsync(sliceMs = 8, { includeArchived = true } = {}) {
    const slot = includeArchived ? '_scan' : '_scanLive';
    if (this[slot]) return this[slot];
    this[slot] = (async () => {
      const agents = [];
      const seen = new Set();
      let t0 = Date.now();
      const visit = (id) => {
        seen.add(id);
        if (!includeArchived && this._foldClean.has(id) && this._rosterWatch && this.folds.get(id)?.archivedAt) return;
        let s = null;
        try { s = this.status(id, { scan: true }); } catch { /* unreadable log: left out, like a failed per-id GET */ }
        if (s && (includeArchived || !s.archivedAt)) agents.push(s);
      };
      for (const id of this.store.ids()) {
        visit(id);
        if (Date.now() - t0 >= sliceMs) { await new Promise((r) => setImmediate(r)); t0 = Date.now(); }
      }
      const ids = this.store.ids();
      for (const id of ids) if (!seen.has(id)) visit(id); // created during the scan (cheap: new logs are tiny)
      return { ids, agents };
    })().finally(() => { this[slot] = null; });
    return this[slot];
  }

  // Roster-scan fold: the cached fold without a stat while the agents-dir watch vouches the log is unchanged, else _fold.
  _foldScan(id) {
    if (this._foldClean.has(id) && this._rosterWatch) { const f = this.folds.get(id); if (f) return f; }
    this._ensureRosterWatch();
    return this._fold(id);
  }

  // Starts the agents-dir watch once. The watch must be up BEFORE a fold is stat-validated for that fold to count as clean.
  // No watch (unsupported fs, a throwing factory) or a failed one: every scan stats, as before. A missing dir is NOT a
  // permanent failure: _ensureRosterWatch just returns and the guard retries once the dir is recreated.
  _ensureRosterWatch() {
    if (this._rosterWatch || this._rosterWatchFailed || this._shutDown) return;
    if (this._rosterWatchRetryAt && Date.now() < this._rosterWatchRetryAt) return; // transient-failure backoff (idea-1144)
    let identity = null;
    try { const st = statSync(this.store.dir, { bigint: true }); identity = `${st.ino}:${st.birthtimeNs ?? st.birthtimeMs}`; } catch { return; } // dir gone: retry later, not a failure
    let w;
    try {
      w = this.rosterWatchFactory(this.store.dir, (_event, name) => {
        const file = name == null ? '' : String(name);
        if (!file) { this._foldClean.clear(); return; } // overflow / unknown file: trust nothing
        if (file.endsWith('.jsonl')) this._foldClean.delete(file.slice(0, -6));
      });
    } catch (err) {
      // The dir vanished between the stat above and the watch open (ENOENT): a missing dir, not a permanent failure (L2).
      if (err?.code === 'ENOENT') return;
      // EMFILE/ENOSPC: inotify budget exhausted, usually briefly. Not permanent: retry on the guard with a bounded backoff (idea-1144).
      if (ROSTER_WATCH_TRANSIENT.has(err?.code)) { this._rosterWatchTransientFailure(); return; }
      this._rosterWatchFailed = true; this._stopRosterWatchGuard(); return;
    }
    if (!w) { this._rosterWatchFailed = true; this._stopRosterWatchGuard(); return; }
    w.on?.('error', (err) => {
      if (this._rosterWatch !== w || this._shutDown) return; // a replaced/closed handle's late error must not touch the live watch
      if (ROSTER_WATCH_TRANSIENT.has(err?.code)) {
        this._closeRosterWatchHandle();
        this._rosterWatchIdentity = null;
        this._rosterWatchTransientFailure();
        return;
      }
      this.closeRosterWatch(); this._rosterWatchFailed = true;
    });
    this._rosterWatch = w;
    this._rosterWatchBackoff = 0; this._rosterWatchRetryAt = 0; // a successful open resets the backoff
    this._rosterWatchIdentity = identity; // captured now, not on the first guard tick (M3)
    this._rosterWatchReopen = false;
    this._ensureRosterWatchGuard();
  }

  // A transient open/runtime failure (EMFILE/ENOSPC): keep the reopen pending, back off exponentially from the guard interval
  // (capped), and (re)arm the guard so it retries. Never sets _rosterWatchFailed, so the roster is not abandoned for good.
  _rosterWatchTransientFailure() {
    if (this._shutDown) return;
    this._rosterWatchBackoff = Math.min((this._rosterWatchBackoff || 0) + 1, 10);
    this._rosterWatchReopen = true;
    this._rosterWatchRetryAt = Date.now() + this._rosterWatchBackoffMs();
    this._stopRosterWatchGuard(); // re-arm below with the backoff delay
    this._ensureRosterWatchGuard();
  }

  _rosterWatchGuardIntervalMs() {
    const ms = Number(this._rosterWatchGuardMs);
    return Number.isFinite(ms) && ms >= 25 ? ms : DEFAULT_ROSTER_WATCH_GUARD_MS;
  }

  // interval * 2^(n-1), capped at ROSTER_WATCH_BACKOFF_MAX_MS; the plain guard interval when no transient failure is pending.
  _rosterWatchBackoffMs() {
    const n = this._rosterWatchBackoff || 0;
    const base = this._rosterWatchGuardIntervalMs();
    return n > 0 ? Math.min(base * 2 ** (n - 1), Math.max(base, ROSTER_WATCH_BACKOFF_MAX_MS)) : base;
  }

  // Closes only the fs.watch handle and forgets every clean mark. Used by the guard when it detects a missing/replaced
  // dir (it keeps polling to reopen), so it does NOT stop the guard or touch the reopen flag.
  _closeRosterWatchHandle() {
    const w = this._rosterWatch;
    this._rosterWatch = null;
    this._foldClean.clear();
    try { w?.close(); } catch { /* already closed */ }
  }

  // Stops the agents-dir watch and forgets every clean mark (the next scan stats; a later scan may watch again).
  // This is an explicit close (shutdown, a test before rmSync, or the watch's 'error' handler): it stops the guard and
  // drops the reopen flag, so the guard never reopens a watch the caller closed (M2).
  closeRosterWatch() {
    this._closeRosterWatchHandle();
    this._rosterWatchFailed = false;
    this._rosterWatchIdentity = null;
    this._rosterWatchReopen = false;
    this._rosterWatchBackoff = 0; this._rosterWatchRetryAt = 0;
    this._stopRosterWatchGuard();
  }

  // Schedules the next guard stat. Self-rescheduling setTimeout: at most one tick is ever in flight, so a stale stat can
  // never act on a dir that was removed meanwhile (M1). Unref'd: it never keeps the process alive (tests exit without
  // clearing it), and closeRosterWatch/shutdown clear it. No sync fs on the hot scan path.
  _ensureRosterWatchGuard() {
    if (this._rosterWatchGuard || this._shutDown || this._rosterWatchFailed || !(this._rosterWatch || this._rosterWatchReopen)) return;
    const interval = this._rosterWatchBackoffMs();
    this._rosterWatchGuard = setTimeout(() => { this._rosterWatchGuardTick(); }, interval);
    this._rosterWatchGuard.unref?.();
  }

  // Stops the guard timer and bumps the generation: an in-flight tick that is awaiting its stat bails on the next check
  // (H1), so it can never resurrect a watch or a timer after a close/shutdown/permanent-failure.
  _stopRosterWatchGuard() {
    this._rosterWatchGuardGen++;
    if (this._rosterWatchGuard) { clearTimeout(this._rosterWatchGuard); this._rosterWatchGuard = null; }
  }

  // idea-594: the watch must never stay open on a directory that was deleted or replaced under it — fs.watch on a removed
  // dir spins libuv in kernel mode on Windows and never fires 'error' (idea-571/590). Each tick stats the agents dir once
  // (async): gone -> close and keep polling; identity (ino/birthtime) changed -> close and reopen on the new dir; gone
  // then back -> reopen. The poll bounds the spin to at most one interval, it cannot prevent a deletion that already won.
  async _rosterWatchGuardTick() {
    const gen = this._rosterWatchGuardGen;
    this._rosterWatchGuard = null; // the timer that fired is gone; the tick reschedules itself at the end
    if (this._shutDown) return;
    let st = null;
    try { st = await this.rosterWatchStat(this.store.dir); } catch { /* gone or unreadable: treat as gone */ }
    if (this._shutDown || this._rosterWatchGuardGen !== gen) return; // shutdown/close/error landed mid-stat (H1)
    const identity = st ? `${st.ino}:${st.birthtimeNs ?? st.birthtimeMs}` : null;
    if (this._rosterWatch) {
      if (!st) {
        // deleted under the watch: drop the handle and keep polling so the dir's return reopens it.
        this._closeRosterWatchHandle();
        this._rosterWatchIdentity = null;
        this._rosterWatchReopen = true;
      } else if (this._rosterWatchIdentity !== identity) {
        this._closeRosterWatchHandle(); // replaced (new ino/birthtime) under the watch: watch the new dir
        this._rosterWatchReopen = true; // keep the guard armed if the reopen races the dir away (L1)
        this._ensureRosterWatch();
      }
    } else if (this._rosterWatchReopen && st) {
      this._rosterWatchRetryAt = 0; // the tick IS the scheduled retry: the monotonic timer may fire ~1ms before the wall-clock gate
      this._ensureRosterWatch(); // the dir is back: reopen on it; the reopen flag clears only on success (L1)
    }
    this._ensureRosterWatchGuard(); // reschedule only while the watch (or a pending reopen) is still live
  }

  // Incremental: the folded state keeps the byte offset it has consumed, so a changed log only folds its new tail.
  // Boot: a log not yet folded in this process starts from its saved entry (_seedFold) when that entry is valid.
  _fold(id) {
    let stamp = null;
    let size = 0;
    let stat = null;
    const tm = this._passMs; // recoverQueued's boot pass timing, else null
    const t0 = tm ? performance.now() : 0;
    const statAt = Date.now(); // before the stat: an mtime written meanwhile still counts as racy (fold-index.mjs)
    try { const st = statSync(this.store.file(id)); size = st.size; stamp = `${st.size}:${st.mtimeMs}`; stat = { size: st.size, mtimeMs: st.mtimeMs, at: statAt }; } catch { this.folds.delete(id); this._foldClean.delete(id); this._uncreated.delete(id); return null; } finally { if (tm) tm.stat += performance.now() - t0; }
    // Clean = validated by this stat while the watch is up. Synchronous from the stat to the mark: a change after the stat
    // reaches the watch callback later and unmarks it.
    const watched = !!this._rosterWatch;
    this._foldClean.delete(id);
    let st = this.folds.get(id);
    if (st?.stamp === stamp) { if (watched) this._foldClean.add(id); return st; }
    if (!st && this._uncreated.get(id) === stamp) return null; // already folded at this stamp: no created event (idea-340)
    if (!st && this._foldSeed) {
      const t1 = tm ? performance.now() : 0;
      st = this._seedFold(id, stat);
      if (tm) tm.seed += performance.now() - t1;
      if (st?.stamp === stamp) { this.folds.set(id, st); if (watched) this._foldClean.add(id); return st; }
    }
    if (!st || size < st.offset) st = newFold();
    if (this._foldSeed && this.foldIndexStats) this.foldIndexStats.bytes += Math.max(0, size - st.offset);
    // With the index on, the head/tail probes for the new offset are taken on the fd this read used (no open per log at save).
    const pinAt = this._foldIndexOn() ? (pread, end) => {
      const p = probeWith(pread, end);
      if (p) this._foldPins.set(id, { offset: end, ...p }); else this._foldPins.delete(id);
    } : null;
    const t2 = tm ? performance.now() : 0;
    const { events, end } = this.store.readFrom(id, st.offset, 0, Infinity, pinAt);
    for (const e of events) foldEvent(st, e);
    if (tm) tm.read += performance.now() - t2;
    st.offset = end;
    st.stamp = stamp;
    st.stat = stat;
    if (!st.created) { this.folds.delete(id); this._uncreated.set(id, stamp); return null; }
    this._uncreated.delete(id);
    this.folds.set(id, st);
    if (watched) this._foldClean.add(id);
    st.rec = foldRecord(id, st);
    return st;
  }

  // Loads <foldIndexFile> for the boot pass. Missing, corrupt or another fold version: an empty seed, i.e. a full fold.
  // VS_RUNNER_FOLD_INDEX=0 turns the index off (every boot folds from byte 0 and nothing is saved).
  // A prefoldCold just before (the server's boot) hands over its read of the index plus the entries its workers folded for
  // the logs the index had none for: those join the seed and are validated like any saved entry (seedFromEntry).
  _loadFoldIndex() {
    this._foldSeed = null;
    const pre = this._coldSeed;
    this._coldSeed = null;
    if (!this._foldIndexOn()) return;
    const t0 = Date.now();
    const info = pre ? pre.info : readFoldIndexInfo(this.foldIndexFile);
    const seed = info.entries;
    // saved = entries read from the file; entries = what the pass could seed from (saved + the cold workers'), so trusted +
    // resumed <= entries and trusted + resumed + full = the logs folded (idea-337: the 11-18 line read entries=5457 next to
    // trusted=5600, its 189 cold entries counted in trusted but not in entries).
    const saved = seed.size;
    // @Dra seat fix4 M1: seat entries an older runner saved (this one never writes one, _foldEntry): the next save drops them;
    // archiving one of them saves at once (scrubSeatTranscript) so its content leaves the file with the log's.
    this._indexedSeats = new Set();
    for (const [id, e] of seed) { try { if (isSeatTranscript(e?.state?.meta)) this._indexedSeats.add(id); } catch { /* not an entry */ } }
    if (pre) for (const [id, e] of pre.entries) if (!seed.has(id)) seed.set(id, e);
    this.foldIndexStats = { entries: seed.size, saved, trusted: 0, resumed: 0, full: 0, bytes: 0, loadMs: pre ? pre.loadMs : Date.now() - t0 };
    if (info.discardReason) { // the file gave nothing: say why, so a full fold explains itself (idea-328)
      this.foldIndexStats.discardReason = info.discardReason;
      if (info.foldWas !== undefined) Object.assign(this.foldIndexStats, { foldWas: info.foldWas, foldNow: info.foldNow });
    }
    if (pre) this.foldIndexStats.cold = { logs: pre.logs, folded: pre.entries.size, workers: pre.workers, ms: pre.ms };
    this._foldSeed = seed;
  }

  // Boot, before recoverQueued (runner/fold-cold.mjs): the logs the fold index has no entry for (all of them after a fold-code
  // change, which drops the index) are folded on worker threads, so the boot pass serves them as trusted entries instead of
  // folding each from byte 0 on the main thread. Fewer than COLD_FOLD_MIN such logs, no index, or no workers: nothing to do.
  // shutdown() during the prefold terminates its workers (and the prefold then hands nothing over).
  async prefoldCold({ workers = coldFoldWorkersFromEnv(), min = COLD_FOLD_MIN, ...opts } = {}) {
    this._coldSeed = null;
    this._prefoldMs = 0;
    if (this._shutDown || !this._foldIndexOn() || !(workers > 0)) return null;
    const t0 = Date.now();
    const p0 = performance.now();
    const info = readFoldIndexInfo(this.foldIndexFile);
    const seed = info.entries;
    const loadMs = Date.now() - t0;
    const missing = this.store.ids().filter((id) => !seed.has(id));
    let entries = new Map();
    if (missing.length >= min) {
      const ac = new AbortController();
      this._coldAbort = ac;
      try { entries = await coldFoldEntries(this.store.dir, missing, { ...opts, workers, signal: ac.signal }); } finally { if (this._coldAbort === ac) this._coldAbort = null; }
    }
    this._prefoldMs = performance.now() - p0;
    if (this._shutDown) return null;
    this._coldSeed = { info, loadMs, entries, logs: missing.length, workers: entries.size ? Math.min(workers, missing.length) : 0, ms: Date.now() - t0 };
    return { logs: missing.length, folded: entries.size, ms: this._coldSeed.ms };
  }

  _foldIndexOn() { return !!this.foldIndexFile && process.env.VS_RUNNER_FOLD_INDEX !== '0'; }

  // bootFoldMs rounded for the {boot:...} line, or null before recoverQueued. With `phaseMs` (the server's whole 'fold' phase),
  // `rest` is what the named parts leave of it (event-loop turns, GC), so the line accounts for the whole phase. stat/seed/read
  // are parts of pass, not added to it.
  bootFoldReport(phaseMs) {
    const m = this.bootFoldMs;
    if (!m) return null;
    const out = Object.fromEntries(Object.entries(m).map(([k, v]) => [k, Math.round(v)]));
    if (Number.isFinite(phaseMs)) out.rest = Math.max(0, Math.round(phaseMs - (m.prefold + m.load + m.pass + m.tokens + m.plans + m.admit)));
    return out;
  }

  // The fold state saved for a log not yet folded in this process, or null (fold from byte 0). A trusted seed (log unchanged)
  // gets the current stamp, so _fold serves it as is; a resumed one has none, so _fold reads only the bytes after its offset.
  // The store's line index is seeded too, so that read (and every append after it) never recounts the lines before the offset.
  _seedFold(id, stat) {
    const e = this._foldSeed.get(id);
    this._foldSeed.delete(id);
    const r = e ? seedFromEntry(this.store.file(id), e, stat) : null;
    const s = this.foldIndexStats;
    if (!r) { if (s) s.full++; return null; }
    const st = r.state;
    this._foldPins.set(id, { offset: r.offset, headLen: e.headLen, head: e.head, tail: e.tail });
    if (r.ix && !this.store.idx.has(id)) this.store.idx.set(id, { size: r.offset, count: r.ix.count, offs: r.ix.offs.slice() });
    if (r.trusted) {
      st.stamp = `${stat.size}:${stat.mtimeMs}`;
      st.stat = stat;
      st.rec = foldRecord(id, st);
      if (s) s.trusted++;
    } else if (s) s.resumed++;
    return st;
  }

  // The index entry of a cached fold, or null (nothing worth saving: no fold, or the log is gone / shorter than the fold; or,
  // with noIo, no probe pinned yet at the fold's offset).
  _foldEntry(id, st, noIo = false) {
    if (!st?.stat || !st.created || !(st.offset > 0) || st.stat.size < st.offset) return null;
    // @Dra seat fix4 M1: a mock seat's fold holds its owner-only content (pending prompt text, exit details): it is never written
    // to fold-index.json, so the index has nothing to scrub at archive. A seat log is one short turn, folded from byte 0 at boot.
    // An entry an older runner saved for one is dropped by the next save (every save writes the whole index from these entries).
    if (isSeatTranscript(st.meta)) return null;
    let pin = this._foldPins.get(id);
    if (!pin || pin.offset !== st.offset) {
      if (noIo) return null;
      const p = probe(this.store.file(id), st.offset);
      if (!p) return null;
      pin = { offset: st.offset, ...p };
      this._foldPins.set(id, pin);
    }
    const ix = this.store.idx.get(id);
    return {
      size: st.stat.size, mtimeMs: st.stat.mtimeMs, statAt: st.stat.at, offset: st.offset, headLen: pin.headLen, head: pin.head, tail: pin.tail,
      ix: ix && ix.size === st.offset ? { count: ix.count, offs: ix.offs } : null,
      state: saveFold(st),
    };
  }

  // Folds a racy log again from byte 0, in refoldSliceBytes slices (yielding between them, so the loop never stalls on a big
  // log), into a private state; returns it (published to this.folds) or `st` unchanged. Sound only because:
  //   - it starts only when the log's mtime is older than RACY_MS + 1s, and takes ITS OWN stat first (pre): the new fold carries
  //     that stat, whose mtime then clears the racy test, and the read never goes past pre.size (endCap);
  //   - a restat after the read must equal pre (size AND mtime), else something wrote the log meanwhile: the result is dropped
  //     and the old (racy) fold kept; likewise if another _fold replaced or advanced the cached fold during a yield;
  //   - the line index is dropped first and rebuilt from the bytes (a racy log is the one whose cached count is least trusted).
  // Never throws: any error keeps `st`.
  *_refoldSettled(id, st) {
    try {
      const file = this.store.file(id);
      const at = Date.now();
      const pre = statSync(file);
      if (!(pre.size > 0) || at - pre.mtimeMs <= RACY_MS + 1000) return st;
      const stamp0 = st.stamp;
      this.store.idx.delete(id);
      const nf = newFold();
      let pin = null;
      const pinAt = (pread, end) => { const p = probeWith(pread, end); pin = p ? { offset: end, ...p } : null; };
      for (;;) {
        const { events, end } = this.store.readFrom(id, nf.offset, 0, Infinity, pinAt, this.refoldSliceBytes, pre.size);
        for (const e of events) foldEvent(nf, e);
        if (end <= nf.offset) break; // nothing complete left before pre.size
        nf.offset = end;
        if (end >= pre.size) break;
        yield;
      }
      const post = statSync(file);
      if (post.size !== pre.size || post.mtimeMs !== pre.mtimeMs) return st;
      if (this.folds.get(id) !== st || st.stamp !== stamp0 || !nf.created) return st;
      nf.stamp = `${pre.size}:${pre.mtimeMs}`;
      nf.stat = { size: pre.size, mtimeMs: pre.mtimeMs, at };
      nf.rec = foldRecord(id, nf);
      this.folds.set(id, nf);
      if (this._rosterWatch) this._foldClean.add(id);
      if (pin && pin.offset === nf.offset) this._foldPins.set(id, pin); else this._foldPins.delete(id);
      return nf;
    } catch { return st; }
  }

  // A save, one log per step (a generator: the async save yields between steps). A log appended to since its last fold is
  // folded first (a tail read), so the entry covers what this runner wrote. Past `deadline` (Date.now() ms) no log is read
  // any more: a fold already pinned at its offset is still saved (no I/O; one behind its log keeps its pinned offset and the
  // next boot resumes it), the rest are left out (the next boot folds them from 0). Returns { entries, skipped }.
  *_foldIndexSteps(deadline = Infinity, refold = false) {
    const entries = new Map();
    let n = 0;
    let skipped = 0;
    let racyPending = 0;
    for (const id of this.store.ids()) {
      const late = Date.now() > deadline;
      let st = this.folds.get(id);
      const ix = this.store.idx.get(id);
      const behind = !!(st && ix && ix.size !== st.offset);
      if (behind && !late) { try { st = this._fold(id); } catch { st = null; } }
      // Racy fold (its log's mtime sat within RACY_MS of the stat that recorded it: a live agent was writing as the cold boot
      // folded it): saved as is, the next boot cannot trust it and folds the log from 0 (idea-316: 126 of 5418 logs, the
      // biggest, were 8s of a warm boot). Once the log has settled, fold it again from 0 here, off the boot path, under a stat
      // older than RACY_MS: its entry is then trusted. Async saves only (the shutdown save cannot yield, and is budgeted).
      else if (refold && !late && st?.stat && racy({ mtimeMs: st.stat.mtimeMs, statAt: st.stat.at })) st = yield* this._refoldSettled(id, st);
      let e = null;
      try { e = this._foldEntry(id, st, late); } catch { e = null; }
      if (e) { entries.set(id, e); if (racy(e)) racyPending++; }
      else if (late && st) skipped++;
      if (++n % 32 === 0) yield;
    }
    for (const id of [...this._foldPins.keys()]) if (!entries.has(id)) this._foldPins.delete(id);
    return { entries, skipped, racyPending };
  }

  // Saves every cached fold to foldIndexFile, synchronously (shutdown: the runner lock, and so the next runner's start, waits
  // on it). Bounded: logs not yet probed after budgetMs are left out (a restart inside a cold boot's first async save would
  // otherwise probe every log here). Returns { entries, skipped, result, ms } or null (no index).
  saveFoldIndexSync({ budgetMs = SHUTDOWN_SAVE_BUDGET_MS } = {}) {
    if (!this._foldIndexOn()) return null;
    const t0 = Date.now();
    const g = this._foldIndexSteps(t0 + budgetMs);
    let r = g.next();
    while (!r.done) r = g.next();
    const { entries, skipped } = r.value;
    const result = writeFoldIndex(this.foldIndexFile, serializeFoldIndex(entries));
    return { entries: entries.size, ...(skipped ? { skipped } : {}), result, ms: Date.now() - t0 };
  }

  // saveFoldIndexSync for after boot: yields to the event loop whenever a slice has run for sliceMs (a cold index probes every
  // log once: thousands of opens). Concurrent callers share one save; one that ends after shutdown() writes nothing (shutdown did).
  saveFoldIndex(sliceMs = 8, round = 0) {
    if (!this._foldIndexOn()) return Promise.resolve(null);
    if (this._foldSave) return this._foldSave;
    this._foldSave = (async () => {
      const t0 = Date.now();
      const g = this._foldIndexSteps(Infinity, true);
      let t = Date.now();
      let r = g.next();
      while (!r.done) {
        if (Date.now() - t >= sliceMs) { await new Promise((res) => setImmediate(res)); t = Date.now(); }
        r = g.next();
      }
      const { entries, racyPending } = r.value;
      const result = this._shutDown ? 'shutdown' : writeFoldIndex(this.foldIndexFile, serializeFoldIndex(entries));
      if (result === 'written') this._indexedSeats?.clear(); // no seat entry is ever written (_foldEntry)
      // Entries saved racy whose logs have not settled yet (written within the last seconds, e.g. every agent parked by the
      // previous shutdown): nothing else would save again, so look again once the window has passed. A log still being written
      // stays racy, hence the bounded rounds.
      if (racyPending > 0 && round < RESAVE_ROUNDS && !this._shutDown) {
        clearTimeout(this._resaveTimer);
        this._resaveTimer = setTimeout(() => { this._resaveTimer = null; this.saveFoldIndex(sliceMs, round + 1).catch(() => {}); }, this.resaveDelayMs);
        this._resaveTimer.unref?.();
      }
      return { entries: entries.size, result, ms: Date.now() - t0 };
    })().finally(() => { this._foldSave = null; });
    return this._foldSave;
  }

  timeline(id, after = 0, limit = Infinity) { return this.store.read(id, after, limit); }
  timelineAsync(id, after = 0, limit = Infinity) { return this.store.readAsync(id, after, limit); } // HTTP path: yields between 1 MB slices

  list() { return this.store.ids(); } // names only; use status(id) for details

  // Marks every live agent as exited by the runner, then kills its process tree. Idempotent.
  // keepResumable (the restart script's POST /shutdown): NO exit event, so the next runner can resume every agent. An idle agent
  // with a session is parked (logged); a mid-turn/starting one is stopped with entry.parked=true and its log left as-is, so it
  // reads "lost" afterwards and POST /agents/:id/resume brings it back from its last session id.
  // keepDrainFile: this runner no longer holds runner.lock, so drain.json belongs to the holder: end only this runner's drain.
  shutdown({ keepResumable = false, keepDrainFile = false } = {}) {
    if (this._shutDown) return;
    this._shutDown = true;
    for (const t of this._bgWakeTimers?.values() ?? []) clearTimeout(t);
    this._bgWakeTimers?.clear();
    clearTimeout(this._resaveTimer);
    this._resaveTimer = null;
    this._coldAbort?.abort(); // a boot's prefold still folding: its worker threads are terminated
    this._coldAbort = null;
    for (const timer of this._capPollTimers.values()) clearInterval(timer);
    this._capPollTimers.clear();
    for (const poll of this._usagePolls.values()) poll.shutdown();
    this._pollCodex?.shutdown();
    this.closeRosterWatch(); // closes the handle and stops the guard timer (idea-594)
    clearInterval(this._quietSweep);
    this._disarmDetachedScan();
    clearTimeout(this._bootReapTimer);
    this._bootReapTimer = null;
    if (keepDrainFile) {
      clearTimeout(this._drainTimer);
      this._drainTimer = null;
      this._drain = null;
      clearTimeout(this._reqDrainTimer);
      this._reqDrainTimer = null;
      this._reqDrain = null;
    } else { this.clearDrain(); if (this._reqDrain) this.clearRequestDrain({ id: this._reqDrain.id || null }); } // the drains end with this runner (their timers and the hook's file)
    const waiting = new Set(this.queue.map((j) => j.id)); // agents with a queued, unstarted input: their log must keep ending in `queued` so the next boot re-enqueues them
    this.queue.length = 0;
    for (const e of this.live.values()) {
      clearTimeout(e.parkTimer);
      this._clearArchive(e);
      // keepResumable suppresses adapter events once parked, including kill().
      try { e.handle?.interruptMeter?.(); } catch { /* unmatched meter_start still fails closed */ }
    }
    for (const id of [...this.live.keys()]) {
      if (waiting.has(id)) { const e = this.live.get(id); if (e) e.parked = true; this.kill(id, 'runner-shutdown'); continue; } // parked flag: onExit logs nothing
      if (keepResumable) {
        const e = this.live.get(id);
        if (e) e.parked = true; // onExit/emit log nothing, even for a child still starting
        if (e?.handle) {
          if (e.status === 'idle' && e.sessionId && this.adapters[e.provider]?.canPark) {
            this.store.append(id, 'parked', { sessionId: e.sessionId, systemPrompt: e.systemPrompt ?? null, ...parkedRulesField(e.handle) });
            this.store.append(id, 'status', { status: 'parked' });
          }
          try { e.handle.kill(); } catch { /* best effort */ }
        }
        continue;
      }
      try { this.store.append(id, 'exit', { code: null, reason: 'runner-shutdown' }); } catch { /* best effort */ }
      this.kill(id, 'runner-shutdown');
    }
    this.live.clear();
    try { this.foldIndexSave = this.saveFoldIndexSync(); } catch { /* only a cache: the next boot folds what it lacks */ }
  }
}

function queueMaxAgeFromEnv(env = process.env) {
  const raw = env.VS_RUNNER_QUEUE_MAX_AGE_MS;
  const n = Number(raw);
  return raw !== undefined && raw !== '' && Number.isFinite(n) && n >= 0 ? n : 24 * 60 * 60 * 1000;
}

// Labels as the server sees them (server/backend/runner-backend.mjs toAgent FIRST_CLASS): a non-empty first-class meta field
// overrides the nested label of the same key.
const FIRST_CLASS_LABELS = ['squad', 'team', 'lane', 'role', 'ord', 'profile'];
function projectedLabels(meta) {
  const out = { ...(meta?.labels ?? {}) };
  for (const k of FIRST_CLASS_LABELS) if (meta?.[k] !== undefined && meta[k] !== null && meta[k] !== '') out[k] = String(meta[k]);
  return out;
}

function roleOf(meta) { return scopeKey(meta?.role ?? meta?.labels?.role); }
function roleFamily(meta) { return roleOf(meta).replace(/^former-/, ''); }
function hasRole(meta, roles) {
  return [meta?.role, meta?.labels?.role].some(role => roles.includes(scopeKey(role)));
}
function isRetiredMeta(meta) {
  return hasRole(meta, RETIRED_COORDINATOR_ROLES) || [meta?.role, meta?.labels?.role].some(isRetiredRole);
}
// Agent redirects target retired leads, not Overlords or other former roles.
function isRetiredLeadMeta(meta) {
  return hasRole(meta, RETIRED_LEAD_ROLES);
}

const effModel = (created, meta) => meta?.model ?? created.model ?? undefined;

// Validate Claude CLI values and defer ACP effort validation to the session's advertised options.
export { CLAUDE_PERMISSION_MODES, CLAUDE_EFFORTS, canonicalClaudeEffort };
export function configPatch(provider, { model, modeId, thinkingOptionId } = {}, validateEffort) {
  const patch = {};
  const nativeConfig = PROVIDERS[provider]?.nativePermissionConfig;
  const bad = (what, v) => new Error(`${provider}: unsupported ${what} "${v}"`);
  if (model !== undefined) {
    if (typeof model !== 'string' || !model.trim() || model.startsWith('-')) throw bad('model', model);
    patch.model = model.trim();
  }
  if (modeId !== undefined) {
    if (typeof modeId !== 'string' || !modeId || modeId.startsWith('-')) throw bad('mode', modeId);
    if (nativeConfig) {
      if (!CLAUDE_PERMISSION_MODES.includes(modeId)) throw new Error(`${provider}: unsupported mode "${modeId}" (one of ${CLAUDE_PERMISSION_MODES.join(', ')})`);
      patch.permissionMode = modeId;
    } else patch.acpMode = modeId;
  }
  if (thinkingOptionId !== undefined) {
    if (nativeConfig) {
      if (thinkingOptionId !== null) {
        const canon = canonicalClaudeEffort(thinkingOptionId);
        if (!canon) throw new Error(`${provider}: unsupported thinking "${thinkingOptionId}" (one of ${CLAUDE_EFFORTS.join(', ')})`);
        patch.thinkingOptionId = canon;
      } else patch.thinkingOptionId = null;
    } else if (thinkingOptionId === null) patch.thinkingOptionId = null;
    else {
      if (!validateEffort) throw new Error(`${provider}: thinking level is not supported without a live session advertising effort`);
      if (typeof thinkingOptionId !== 'string' || !thinkingOptionId.trim()) throw bad('thinking', thinkingOptionId);
      validateEffort(thinkingOptionId, patch.model);
      patch.thinkingOptionId = thinkingOptionId;
    }
  }
  return patch;
}

// @Dra M3b fix H1: vs.tools=none is fail-closed. A provider whose adapter has no tool-less mode refuses the agent
// instead of starting it with its normal tools.
export function requireTextOnlySupport(adapter, provider, meta) {
  if (isTextOnlyAgent(meta) && adapter?.textOnly !== true) throw new Error(`${provider} has no text-only (${TEXT_ONLY_LABEL}=none) mode`);
}
function pickMeta(meta) {
  const out = {};
  for (const k of META_FIELDS) if (meta[k] !== undefined) out[k] = meta[k];
  return out;
}
