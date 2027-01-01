// Self-closing specialist team lifecycle for One Chat (no persistent lanes).
// Lets one conversation dispatch multiple concurrent specialist teams under its own
// (teamId, laneId) scope, track member completions independently, auto-close each team
// on completion (archiving its workers and recording history), and preserve both history
// and unrelated/pending work without adding persistent lanes to teams.json.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { writeFileAtomic } from "./brief-write.mjs";
import { withFileLock } from "./file-lock.mjs";
import { loadRegistry, resolveLane, resolveTeam } from "./registry-resolve.mjs";
import { effectiveLaneController, laneControllerOf, vibesquadHome } from "./teams-file.mjs";

export const SPECIALIST_TEAM_SCHEMA_VERSION = 1;
export const SPECIALIST_RECOVERY_SCHEMA_VERSION = 1;
export const SPECIALIST_TEAM_STATES = Object.freeze(["open", "closed"]);
export const SPECIALIST_TEAM_OUTCOMES = Object.freeze(["completed", "failed", "cancelled"]);
export const SPECIALIST_MEMBER_STATES = Object.freeze(["running", "done", "failed", "blocked", "cancelled"]);
export const SPECIALIST_TEAM_ID_RE = /^stm_[0-9a-z]+_[0-9a-f]{6}$/;

/**
 * True when (teamId, laneId) is governed by One Chat — either via an explicit lane controller
 * or via project-only One Chat (zero manual lanes, or laneId omitted / equal to project id
 * with no explicit classic lane override). Fails closed on faulted/unknown registries.
 */
export function isOneChatSpecialistScope(teamId, laneId, teamsConfig) {
  const reg = loadRegistry(teamsConfig);
  if (reg.faulted) return false;
  const tId = lower(teamId);
  const lId = lower(laneId);
  if (!tId) return false;
  if (lId && laneControllerOf(tId, lId, reg) === "one-chat") return true;
  const teamHit = resolveTeam(reg, tId);
  if (teamHit.kind !== "found" || teamHit.team.controller !== "one-chat") return false;
  const lanes = Array.isArray(teamHit.team.lanes) ? teamHit.team.lanes : [];
  // Synthetic project-only scope (omitted laneId or laneId === team.id) is only valid for teams with zero manual lanes.
  if (lanes.length === 0) return !lId || lId === lower(teamHit.team.id);
  if (!lId) return false;
  const laneHit = resolveLane(reg, tId, lId);
  if (laneHit.kind === "found") return effectiveLaneController(laneHit.team, laneHit.lane) === "one-chat";
  return false;
}

const SCOPE_PART_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const MAX_NAME_LEN = 120;
const MAX_SUMMARY_LEN = 500;
const MAX_MEMBERS = 16;

export const SPECIALIST_TEAM_ERROR_CODES = Object.freeze({
  INVALID: "SPECIALIST_TEAM_INVALID",
  NOT_FOUND: "SPECIALIST_TEAM_NOT_FOUND",
  CONFLICT: "SPECIALIST_TEAM_CONFLICT",
  CLOSED: "SPECIALIST_TEAM_CLOSED",
  CORRUPT: "SPECIALIST_TEAM_CORRUPT",
  SPAWN_FAILED: "SPECIALIST_TEAM_SPAWN_FAILED",
});

export class SpecialistTeamError extends Error {
  constructor(message, code = SPECIALIST_TEAM_ERROR_CODES.INVALID, statusCode = 400, details = undefined) {
    super(message);
    this.name = "SpecialistTeamError";
    this.code = code;
    this.statusCode = statusCode;
    this.status = statusCode;
    if (details !== undefined) this.details = details;
  }
}

function fail(message, code = SPECIALIST_TEAM_ERROR_CODES.INVALID, statusCode = 400, details = undefined) {
  throw new SpecialistTeamError(message, code, statusCode, details);
}

const clean = (v) => String(v ?? "").trim();
const lower = (v) => clean(v).toLowerCase();
const nowIso = (opts) => new Date(typeof opts?.now === "function" ? opts.now() : opts?.now ?? Date.now()).toISOString();
const clone = (v) => JSON.parse(JSON.stringify(v));

export function createSpecialistTeamId(nowMs = Date.now()) {
  const ts = Math.max(0, Math.floor(nowMs)).toString(36);
  const rand = randomBytes(3).toString("hex");
  return `stm_${ts}_${rand}`;
}

function resolveScope(scope, opts = {}) {
  if (!scope || typeof scope !== "object" || Array.isArray(scope)) {
    fail("specialist team scope must be an object with teamId");
  }
  const teamId = lower(scope.teamId);
  if (!teamId || !SCOPE_PART_RE.test(teamId)) fail(`invalid teamId "${scope.teamId ?? ""}"`);
  // Project-level One Chat requires no manual lane setup: omit laneId to scope directly to the project chat.
  const rawLaneId = clean(scope.laneId);
  const laneId = rawLaneId ? lower(rawLaneId) : teamId;
  if (!SCOPE_PART_RE.test(laneId)) fail(`invalid laneId "${scope.laneId ?? ""}"`);
  const rootDir = resolve(opts.homeDir || opts.rootDir || vibesquadHome());
  return { teamId, laneId, rootDir };
}

export function specialistTeamsStorePath(scope, opts = {}) {
  const { teamId, laneId, rootDir } = resolveScope(scope, opts);
  return join(rootDir, "specialist-teams", teamId, `${laneId}.json`);
}

export function specialistTeamsRecoveryPath(scope, opts = {}) {
  const { teamId, laneId, rootDir } = resolveScope(scope, opts);
  return join(rootDir, "specialist-teams", teamId, `${laneId}.recovery.json`);
}

function emptyStore(teamId, laneId) {
  return {
    schemaVersion: SPECIALIST_TEAM_SCHEMA_VERSION,
    teamId,
    laneId,
    teams: [],
  };
}

function readStoreRaw(file, teamId, laneId) {
  if (!existsSync(file)) return emptyStore(teamId, laneId);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    fail(`corrupt specialist teams store (${file}): ${err?.message ?? err}`, SPECIALIST_TEAM_ERROR_CODES.CORRUPT, 500);
  }
  if (!parsed || typeof parsed !== "object" || parsed.schemaVersion !== SPECIALIST_TEAM_SCHEMA_VERSION || !Array.isArray(parsed.teams)) {
    fail(`invalid specialist teams store schema (${file})`, SPECIALIST_TEAM_ERROR_CODES.CORRUPT, 500);
  }
  return parsed;
}

function writeStoreAtomic(file, store) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(store, null, 2) + "\n");
}

function normalizeStringList(items, { maxItems = 32, maxLen = 120, field = "list" } = {}) {
  if (items === undefined || items === null) return [];
  if (!Array.isArray(items)) fail(`${field} must be an array`);
  const out = [];
  const seen = new Set();
  for (const raw of items) {
    const s = clean(raw);
    if (!s) continue;
    if (s.length > maxLen) fail(`${field} entry exceeds ${maxLen} chars`);
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
    if (out.length > maxItems) fail(`${field} exceeds ${maxItems} entries`);
  }
  return out;
}

function normalizeMemberInput(raw, idx) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    fail(`member[${idx}] must be an object`);
  }
  const role = clean(raw.role) || "specialist";
  const profile = clean(raw.profile);
  if (!profile) fail(`member[${idx}].profile is required`);
  const title = clean(raw.title) || `${profile} (${role})`;
  const prompt = raw.prompt === undefined ? "" : String(raw.prompt);
  const agentId = clean(raw.agentId) || null;
  const memberId = clean(raw.memberId) || `m_${idx + 1}_${randomBytes(2).toString("hex")}`;
  const supersedesAgentId = clean(raw.supersedesAgentId) || null;
  const supersedesMemberId = clean(raw.supersedesMemberId) || null;
  const job = clean(raw.job).slice(0, MAX_NAME_LEN) || null;
  const unit = clean(raw.unit).slice(0, MAX_NAME_LEN) || null;
  const branch = clean(raw.branch).slice(0, MAX_NAME_LEN) || null;
  const workId = clean(raw.workId).slice(0, MAX_NAME_LEN) || null;
  return {
    memberId,
    role: role.slice(0, 64),
    profile: profile.slice(0, 80),
    title: title.slice(0, MAX_NAME_LEN),
    prompt,
    agentId,
    ...(supersedesAgentId ? { supersedesAgentId } : {}),
    ...(supersedesMemberId ? { supersedesMemberId } : {}),
    ...(job ? { job } : {}),
    ...(unit ? { unit } : {}),
    ...(branch ? { branch } : {}),
    ...(workId ? { workId } : {}),
  };
}

function findMember(team, memberRef) {
  const ref = clean(memberRef);
  if (!ref) return null;
  return team.members.find((m) => m.memberId === ref || (m.agentId && m.agentId === ref)) ?? null;
}

const TERMINAL_MEMBER_STATES = new Set(["done", "failed", "cancelled"]);
const WORK_IDENTITY_KEYS = Object.freeze(["workId", "job", "unit", "branch"]);

function normalizedSpecificTitle(member) {
  const title = lower(member?.title);
  if (!title) return "";
  const profile = lower(member?.profile);
  const role = lower(member?.role);
  if (title === profile || title === role || (profile && role && title === `${profile} (${role})`)) {
    return "";
  }
  return title;
}

function isAddedAfterFailure(failedMember, candidate) {
  if (!failedMember || !candidate) return false;
  if (Array.isArray(candidate.priorFailedMemberIds)) {
    return candidate.priorFailedMemberIds.includes(failedMember.memberId);
  }
  const failedAt = Date.parse(failedMember.completedAt || "");
  const startedAt = Date.parse(candidate.startedAt || "");
  return Number.isFinite(failedAt) && Number.isFinite(startedAt) && startedAt > failedAt;
}

/**
 * Positive evidence that a completed (`done`) member added after a failed member replaced
 * that failed member's same work/review without `respawnOf`. Never infers from array order
 * alone and never allows parallel peers or conflicting work scopes to clear a failure.
 */
function sameWorkOrReviewReplacement(failedMember, candidate) {
  if (!failedMember || !candidate) return false;
  if (failedMember.memberId === candidate.memberId) return false;
  if (failedMember.status !== "failed" || candidate.status !== "done") return false;
  if (!isAddedAfterFailure(failedMember, candidate)) return false;

  const failedRole = lower(failedMember.role);
  const candRole = lower(candidate.role);
  if (!failedRole || failedRole !== candRole) return false;

  let hasSharedWorkKey = false;
  for (const key of WORK_IDENTITY_KEYS) {
    const a = lower(failedMember[key]);
    const b = lower(candidate[key]);
    if (a && b) {
      if (a !== b) return false;
      hasSharedWorkKey = true;
    }
  }
  if (hasSharedWorkKey) return true;

  if (Array.isArray(candidate.refs) && candidate.refs.length > 0) {
    const refSet = new Set(candidate.refs.map(clean).filter(Boolean));
    if (refSet.has(failedMember.memberId) || (failedMember.agentId && refSet.has(failedMember.agentId))) {
      return true;
    }
  }

  const failedSha = lower(failedMember.sha);
  const candSha = lower(candidate.sha);
  if (failedSha && candSha && failedSha === candSha) {
    return true;
  }

  const failedTitle = normalizedSpecificTitle(failedMember);
  const candTitle = normalizedSpecificTitle(candidate);
  if (failedTitle && candTitle && failedTitle === candTitle) {
    return true;
  }

  return false;
}

function activeTeamMembers(team) {
  if (!Array.isArray(team.members) || team.members.length === 0) return [];
  const superseded = new Set();
  for (const m of team.members) {
    if (m.supersedesAgentId) superseded.add(m.supersedesAgentId);
    if (m.supersedesMemberId) superseded.add(m.supersedesMemberId);
  }
  const notExplicitlySuperseded = team.members.filter(
    (m) => !superseded.has(m.memberId) && !(m.agentId && superseded.has(m.agentId)),
  );
  const doneCandidates = notExplicitlySuperseded.filter((m) => m.status === "done");
  if (doneCandidates.length > 0) {
    for (const m of notExplicitlySuperseded) {
      if (m.status !== "failed") continue;
      if (doneCandidates.some((cand) => sameWorkOrReviewReplacement(m, cand))) {
        superseded.add(m.memberId);
      }
    }
  }
  return notExplicitlySuperseded.filter(
    (m) => !superseded.has(m.memberId) && !(m.agentId && superseded.has(m.agentId)),
  );
}

function allMembersDone(team) {
  const activeMembers = activeTeamMembers(team);
  return activeMembers.length > 0 && activeMembers.every((m) => m.status === "done");
}

function isSettledMember(member) {
  if (!member) return false;
  if (member.status === "done") return true;
  return (member.status === "failed" || member.status === "cancelled") && member.final === true;
}

/**
 * When every active (non-superseded) member has reached a settled state (done, or a non-resumable
 * final failed/cancelled outcome), returns the settled team outcome and closeReason; otherwise null
 * so active resumable work keeps the team open for resume, later done, or replacement.
 */
function terminalTeamOutcome(team) {
  const activeMembers = activeTeamMembers(team);
  if (activeMembers.length === 0) return null;
  if (!activeMembers.every(isSettledMember)) return null;
  if (activeMembers.every((m) => m.status === "done")) {
    return { outcome: "completed", closeReason: "all-members-done" };
  }
  if (activeMembers.some((m) => m.status === "failed")) {
    return { outcome: "failed", closeReason: "all-members-terminal-failed" };
  }
  return { outcome: "cancelled", closeReason: "all-members-cancelled" };
}

function buildCloseSummary(team, outcome, reason) {
  const parts = team.members.map((m) => {
    const sha = m.sha ? `@${m.sha.slice(0, 10)}` : "";
    return `${m.role}/${m.profile}=${m.status}${sha}`;
  });
  const suffix = reason ? ` (${reason})` : "";
  return `specialist-team ${team.id} "${team.name}" closed [${outcome}]${suffix}: ${parts.join(", ")}`.slice(0, MAX_SUMMARY_LEN);
}

async function archiveTeamWorkers(team, opts = {}) {
  if (opts.archiveWorkers === false) return { archived: [], skipped: [], errors: [] };
  const archiveAgent = typeof opts.archiveAgent === "function" ? opts.archiveAgent : null;
  const archived = [];
  const skipped = [];
  const errors = [];
  if (!archiveAgent) return { archived, skipped, errors };
  for (const m of team.members) {
    if (!m.agentId || m.archivedAt) continue;
    if (opts.onlyDoneMembers && m.status !== "done") {
      skipped.push(m.agentId);
      continue;
    }
    try {
      const res = await archiveAgent(m.agentId, { specialistTeamId: team.id, teamId: team.teamId, laneId: team.laneId, autoArchived: true });
      if (res === false || (res && typeof res === "object" && res.archived === false)) {
        skipped.push(m.agentId);
      } else {
        archived.push(m.agentId);
      }
    } catch (err) {
      errors.push({ agentId: m.agentId, error: String(err?.message ?? err) });
    }
  }
  return { archived, skipped, errors };
}

async function emitHistoryLog(opts, entry) {
  if (typeof opts?.appendLog !== "function") return;
  await opts.appendLog(entry);
}

/**
 * Dispatch a self-closing specialist team under the conversation's (teamId, laneId) scope.
 * Never creates persistent lanes in teams.json. Idempotent on `input.dispatchKey`.
 */
export async function dispatchSpecialistTeam(scope, input, opts = {}) {
  const { teamId, laneId } = resolveScope(scope, opts);
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    fail("specialist team input must be an object");
  }
  const name = clean(input.name);
  if (!name || name.length > MAX_NAME_LEN) fail(`name is required (1..${MAX_NAME_LEN} chars)`);
  const goal = clean(input.goal).slice(0, MAX_SUMMARY_LEN);
  const dispatchKey = clean(input.dispatchKey) || null;
  const supersedesTeamId = clean(input.supersedesTeamId) || null;
  const commitmentIds = normalizeStringList(input.commitmentIds, { field: "commitmentIds" });
  if (!Array.isArray(input.members) || input.members.length === 0) {
    fail("members must be a non-empty array");
  }
  if (input.members.length > MAX_MEMBERS) {
    fail(`members exceeds max of ${MAX_MEMBERS}`);
  }
  const normalizedMembers = input.members.map(normalizeMemberInput);
  const file = specialistTeamsStorePath(scope, opts);

  // Fast idempotency check under lock before spawning any workers.
  if (dispatchKey) {
    const existing = await withFileLock(file, () => {
      const store = readStoreRaw(file, teamId, laneId);
      return store.teams.find((t) => t.dispatchKey === dispatchKey) ?? null;
    });
    if (existing) return { team: clone(existing), created: false };
  }

  const ts = nowIso(opts);
  const specialistTeamId = createSpecialistTeamId(Date.parse(ts));
  const spawnWorker = typeof opts.spawnWorker === "function" ? opts.spawnWorker : null;
  const spawnedIds = [];
  const members = [];

  try {
    for (const m of normalizedMembers) {
      let agentId = m.agentId;
      if (!agentId && spawnWorker) {
        const res = await spawnWorker({
          teamId,
          laneId,
          specialistTeamId,
          specialistTeamName: name,
          memberId: m.memberId,
          role: m.role,
          profile: m.profile,
          title: m.title,
          prompt: m.prompt,
          commitmentIds: [...commitmentIds],
          labels: {
            team: teamId,
            lane: laneId,
            role: "worker",
            profile: m.profile,
            specialistTeam: specialistTeamId,
            specialistRole: m.role,
          },
        });
        agentId = clean(res?.id ?? res?.agentId);
        if (!agentId) fail(`spawnWorker returned no agent id for member ${m.memberId}`, SPECIALIST_TEAM_ERROR_CODES.SPAWN_FAILED, 502);
        spawnedIds.push(agentId);
      }
      members.push({
        memberId: m.memberId,
        role: m.role,
        profile: m.profile,
        title: m.title,
        agentId: agentId || null,
        ...(m.supersedesAgentId ? { supersedesAgentId: m.supersedesAgentId } : {}),
        ...(m.supersedesMemberId ? { supersedesMemberId: m.supersedesMemberId } : {}),
        ...(m.job ? { job: m.job } : {}),
        ...(m.unit ? { unit: m.unit } : {}),
        ...(m.branch ? { branch: m.branch } : {}),
        ...(m.workId ? { workId: m.workId } : {}),
        priorFailedMemberIds: [],
        status: "running",
        summary: "",
        sha: null,
        refs: [],
        verdict: null,
        startedAt: ts,
        completedAt: null,
        archivedAt: null,
      });
    }
  } catch (err) {
    // Roll back any workers spawned before the failure so no orphan live workers remain.
    if (spawnedIds.length && typeof opts.archiveAgent === "function") {
      await Promise.allSettled(
        spawnedIds.map((id) => opts.archiveAgent(id, { specialistTeamId, teamId, laneId, autoArchived: true, rollback: true })),
      );
    }
    if (err instanceof SpecialistTeamError) throw err;
    fail(`specialist team spawn failed: ${err?.message ?? err}`, SPECIALIST_TEAM_ERROR_CODES.SPAWN_FAILED, 502);
  }

  const record = {
    id: specialistTeamId,
    teamId,
    laneId,
    name,
    goal,
    dispatchKey,
    ...(supersedesTeamId ? { supersedesTeamId } : {}),
    commitmentIds,
    state: "open",
    outcome: null,
    closeReason: null,
    summary: "",
    members,
    createdAt: ts,
    updatedAt: ts,
    closedAt: null,
  };

  let created = true;
  let saved = record;
  await withFileLock(file, () => {
    const store = readStoreRaw(file, teamId, laneId);
    if (dispatchKey) {
      const hit = store.teams.find((t) => t.dispatchKey === dispatchKey);
      if (hit) {
        created = false;
        saved = hit;
        return;
      }
    }
    store.teams.push(record);
    writeStoreAtomic(file, store);
  });

  if (!created && spawnedIds.length && typeof opts.archiveAgent === "function") {
    await Promise.allSettled(
      spawnedIds.map((id) => opts.archiveAgent(id, { specialistTeamId, teamId, laneId, autoArchived: true, duplicateDispatch: true })),
    );
  }

  if (created) {
    await emitHistoryLog(opts, {
      ts,
      team: teamId,
      lane: laneId,
      type: "specialist-team-opened",
      specialistTeamId: saved.id,
      name: saved.name,
      commitmentIds: [...saved.commitmentIds],
      refs: saved.members.map((m) => m.agentId).filter(Boolean),
      text: `specialist-team ${saved.id} "${saved.name}" opened (${saved.members.length} specialist${saved.members.length === 1 ? "" : "s"})`,
    });
  }

  return { team: clone(saved), created };
}

/**
 * Add an additional specialist member (e.g. rework fixer) to an open specialist team.
 */
export async function addSpecialistMember(scope, teamRecordId, memberInput, opts = {}) {
  const { teamId, laneId } = resolveScope(scope, opts);
  const id = clean(teamRecordId);
  const file = specialistTeamsStorePath(scope, opts);
  const ts = nowIso(opts);

  const precheck = await withFileLock(file, () => {
    const store = readStoreRaw(file, teamId, laneId);
    const team = store.teams.find((t) => t.id === id);
    if (!team) fail(`specialist team "${id}" not found`, SPECIALIST_TEAM_ERROR_CODES.NOT_FOUND, 404);
    if (team.state === "closed") fail(`specialist team "${id}" is already closed`, SPECIALIST_TEAM_ERROR_CODES.CLOSED, 409);
    if (team.members.length >= MAX_MEMBERS) fail(`members exceeds max of ${MAX_MEMBERS}`);
    return { name: team.name, commitmentIds: [...team.commitmentIds], count: team.members.length };
  });

  const m = normalizeMemberInput(memberInput, precheck.count);
  const existingPre = await withFileLock(file, () => {
    const store = readStoreRaw(file, teamId, laneId);
    const team = store.teams.find((t) => t.id === id);
    if (!team) return null;
    const hit = team.members.find((row) => row.memberId === m.memberId || (m.agentId && row.agentId === m.agentId));
    return hit ? { team: clone(team), member: clone(hit) } : null;
  });
  if (existingPre) return { ...existingPre, added: false };
  let agentId = m.agentId;
  if (!agentId && typeof opts.spawnWorker === "function") {
    const res = await opts.spawnWorker({
      teamId,
      laneId,
      specialistTeamId: id,
      specialistTeamName: precheck.name,
      memberId: m.memberId,
      role: m.role,
      profile: m.profile,
      title: m.title,
      prompt: m.prompt,
      commitmentIds: precheck.commitmentIds,
      labels: {
        team: teamId,
        lane: laneId,
        role: "worker",
        profile: m.profile,
        specialistTeam: id,
        specialistRole: m.role,
      },
    });
    agentId = clean(res?.id ?? res?.agentId);
    if (!agentId) fail(`spawnWorker returned no agent id for member ${m.memberId}`, SPECIALIST_TEAM_ERROR_CODES.SPAWN_FAILED, 502);
  }

  const nextMember = {
    memberId: m.memberId,
    role: m.role,
    profile: m.profile,
    title: m.title,
    agentId: agentId || null,
    ...(m.supersedesAgentId ? { supersedesAgentId: m.supersedesAgentId } : {}),
    ...(m.supersedesMemberId ? { supersedesMemberId: m.supersedesMemberId } : {}),
    ...(m.job ? { job: m.job } : {}),
    ...(m.unit ? { unit: m.unit } : {}),
    ...(m.branch ? { branch: m.branch } : {}),
    ...(m.workId ? { workId: m.workId } : {}),
    priorFailedMemberIds: [],
    status: "running",
    summary: "",
    sha: null,
    refs: [],
    verdict: null,
    startedAt: ts,
    completedAt: null,
    archivedAt: null,
  };

  let savedTeam;
  let savedMember = nextMember;
  let added = true;
  await withFileLock(file, () => {
    const store = readStoreRaw(file, teamId, laneId);
    const team = store.teams.find((t) => t.id === id);
    if (!team) fail(`specialist team "${id}" not found`, SPECIALIST_TEAM_ERROR_CODES.NOT_FOUND, 404);
    if (team.state === "closed") fail(`specialist team "${id}" is already closed`, SPECIALIST_TEAM_ERROR_CODES.CLOSED, 409);
    const existing = team.members.find((row) => row.memberId === nextMember.memberId || (nextMember.agentId && row.agentId === nextMember.agentId));
    if (existing) {
      savedTeam = clone(team);
      savedMember = clone(existing);
      added = false;
      return;
    }
    nextMember.priorFailedMemberIds = team.members
      .filter((row) => row.status === "failed" && row.memberId)
      .map((row) => row.memberId);
    team.members.push(nextMember);
    team.updatedAt = ts;
    writeStoreAtomic(file, store);
    savedTeam = clone(team);
  });

  return { team: savedTeam, member: clone(savedMember), added };
}

/**
 * Record a specialist member's outcome. When every member of the specialist team has
 * status "done", the team automatically closes, archives its workers, and writes a
 * durable history log entry while preserving other teams and pending commitments.
 */
export async function recordSpecialistMemberOutcome(scope, teamRecordId, memberRef, outcomeInput = {}, opts = {}) {
  const { teamId, laneId } = resolveScope(scope, opts);
  const id = clean(teamRecordId);
  const status = clean(outcomeInput.status);
  if (!SPECIALIST_MEMBER_STATES.includes(status) || status === "running") {
    fail(`member outcome status must be one of: done, failed, blocked, cancelled (got "${status}")`);
  }
  const sha = outcomeInput.sha === undefined || outcomeInput.sha === null ? null : clean(outcomeInput.sha);
  if (sha !== null && sha !== "" && !SHA_RE.test(sha)) {
    fail(`invalid sha "${sha}"`);
  }
  const summary = outcomeInput.summary === undefined ? undefined : clean(outcomeInput.summary).slice(0, MAX_SUMMARY_LEN);
  const verdict = outcomeInput.verdict === undefined || outcomeInput.verdict === null ? undefined : clean(outcomeInput.verdict).slice(0, 80);
  const refs = outcomeInput.refs === undefined ? undefined : normalizeStringList(outcomeInput.refs, { field: "refs" });

  const inputTs = extractReportTimestamp(outcomeInput);
  if (inputTs.state === "ambiguous") {
    fail("invalid or conflicting outcome timestamp");
  }

  const file = specialistTeamsStorePath(scope, opts);
  const ts = nowIso(opts);
  const outcomeTs = inputTs.state === "valid" ? new Date(inputTs.ms).toISOString() : ts;
  let shouldAutoClose = false;
  let pendingSettled = null;
  let alreadyClosed = false;
  let stale = false;
  let snapshot = null;

  await withFileLock(file, () => {
    const store = readStoreRaw(file, teamId, laneId);
    const team = store.teams.find((t) => t.id === id);
    if (!team) fail(`specialist team "${id}" not found`, SPECIALIST_TEAM_ERROR_CODES.NOT_FOUND, 404);
    const member = findMember(team, memberRef);
    if (!member) fail(`member "${memberRef}" not found in specialist team "${id}"`, SPECIALIST_TEAM_ERROR_CODES.NOT_FOUND, 404);

    if (team.state === "closed") {
      alreadyClosed = true;
      snapshot = clone(team);
      return;
    }

    if (isStaleLiveOutcome(member, outcomeInput)) {
      stale = true;
      snapshot = clone(team);
      return;
    }

    const preserveCompletedAt = inputTs.state === "missing"
      && member.status === status
      && member.status !== "running"
      && parseStrictTimestampMs(member.completedAt) !== null;

    member.status = status;
    if (summary !== undefined) member.summary = summary;
    if (sha) member.sha = sha;
    if (verdict !== undefined) member.verdict = verdict;
    if (refs !== undefined) member.refs = refs;
    if (status === "done") {
      if ("final" in member) delete member.final;
    } else if (outcomeInput.final === true) {
      member.final = true;
    } else {
      if ("final" in member) delete member.final;
    }
    if (!preserveCompletedAt) {
      member.completedAt = outcomeTs;
    }
    team.updatedAt = ts;

    if (opts.autoClose !== false) {
      const settled = opts.settleTerminal !== false
        ? terminalTeamOutcome(team)
        : (allMembersDone(team) ? { outcome: "completed", closeReason: "all-members-done" } : null);
      const blockedByPendingFail = settled?.outcome === "completed"
        && checkPendingSchedulerFailForTeam(scope, team, opts).blocked;
      if (settled && !blockedByPendingFail) {
        if (typeof opts.getAgent === "function") {
          pendingSettled = settled;
        } else {
          team.state = "closed";
          team.outcome = settled.outcome;
          team.closeReason = settled.closeReason;
          team.closedAt = ts;
          team.summary = buildCloseSummary(team, settled.outcome, null);
          shouldAutoClose = true;
        }
      }
    }

    writeStoreAtomic(file, store);
    snapshot = clone(team);
  });

  if (alreadyClosed) {
    return { team: snapshot, autoClosed: false, archivedAgents: [], archiveErrors: [] };
  }
  if (stale) {
    return { team: snapshot, autoClosed: false, stale: true, archivedAgents: [], archiveErrors: [] };
  }

  if (pendingSettled) {
    const reworkCheck = await checkActiveDoneMembersForClosure(snapshot, opts);
    if (!reworkCheck.blocked) {
      await withFileLock(file, () => {
        const store = readStoreRaw(file, teamId, laneId);
        const team = store.teams.find((t) => t.id === id);
        if (!team || team.state === "closed") {
          if (team) snapshot = clone(team);
          return;
        }
        const latestSettled = opts.settleTerminal !== false
          ? terminalTeamOutcome(team)
          : (allMembersDone(team) ? { outcome: "completed", closeReason: "all-members-done" } : null);
        const latestBlockedByPendingFail = latestSettled?.outcome === "completed"
          && checkPendingSchedulerFailForTeam(scope, team, opts).blocked;
        if (!latestSettled || latestBlockedByPendingFail) {
          snapshot = clone(team);
          return;
        }
        const verified = reworkCheck.verified;
        const allVerified = activeTeamMembers(team).every((m) => {
          if (m.status !== "done" || !m.agentId) return true;
          return verified.has(doneMemberVerificationKey(m));
        });
        if (!allVerified) {
          snapshot = clone(team);
          return;
        }
        team.state = "closed";
        team.outcome = latestSettled.outcome;
        team.closeReason = latestSettled.closeReason;
        team.closedAt = ts;
        team.updatedAt = ts;
        team.summary = buildCloseSummary(team, latestSettled.outcome, null);
        shouldAutoClose = true;
        writeStoreAtomic(file, store);
        snapshot = clone(team);
      });
    }
  }

  let archivedAgents = [];
  let archiveErrors = [];
  if (shouldAutoClose) {
    const autoArchiveWorkers = snapshot.outcome === "failed"
      ? opts.archiveWorkers === true
      : opts.archiveWorkers !== false;
    const arch = await archiveTeamWorkers(snapshot, { ...opts, archiveWorkers: autoArchiveWorkers, onlyDoneMembers: true });
    archivedAgents = arch.archived;
    archiveErrors = arch.errors;
    if (archivedAgents.length || archiveErrors.length) {
      const archivedSet = new Set(archivedAgents);
      await withFileLock(file, () => {
        const store = readStoreRaw(file, teamId, laneId);
        const team = store.teams.find((t) => t.id === id);
        if (!team) return;
        for (const m of team.members) {
          if (m.agentId && archivedSet.has(m.agentId) && !m.archivedAt) m.archivedAt = ts;
        }
        if (archiveErrors.length) team.archiveErrors = archiveErrors;
        else if ("archiveErrors" in team) delete team.archiveErrors;
        team.updatedAt = ts;
        writeStoreAtomic(file, store);
        snapshot = clone(team);
      });
    }
    for (const errRow of archiveErrors) {
      await recordSpecialistSyncFailure(
        scope,
        {
          op: "archive",
          specialistTeamId: snapshot.id,
          agentId: errRow.agentId,
          error: errRow.error,
          payload: { specialistTeamId: snapshot.id, agentId: errRow.agentId },
        },
        opts,
      ).catch(() => {});
    }
    const historyType = snapshot.outcome === "completed" ? "done" : "metric";
    try {
      await emitHistoryLog(opts, {
        ts,
        team: teamId,
        lane: laneId,
        type: historyType,
        specialistTeamId: snapshot.id,
        name: snapshot.name,
        outcome: snapshot.outcome,
        commitmentIds: [...snapshot.commitmentIds],
        refs: snapshot.members.map((m) => m.agentId).filter(Boolean),
        shas: snapshot.members.map((m) => m.sha).filter(Boolean),
        text: snapshot.summary,
      });
    } catch (logErr) {
      await recordSpecialistSyncFailure(
        scope,
        {
          op: "history-log",
          specialistTeamId: snapshot.id,
          error: logErr?.message ?? String(logErr),
          code: logErr?.code,
          payload: { specialistTeamId: snapshot.id, type: historyType, text: snapshot.summary },
        },
        { ...opts, appendLog: undefined },
      ).catch(() => {});
    }
  }

  return { team: snapshot, autoClosed: shouldAutoClose, archivedAgents, archiveErrors };
}

/**
 * Explicitly close an open specialist team (e.g. cancelled or failed after blocker).
 * Idempotent on already-closed teams. Archives its workers and preserves full history.
 */
export async function closeSpecialistTeam(scope, teamRecordId, closeInput = {}, opts = {}) {
  const { teamId, laneId } = resolveScope(scope, opts);
  const id = clean(teamRecordId);
  const outcome = clean(closeInput.outcome) || "cancelled";
  if (!SPECIALIST_TEAM_OUTCOMES.includes(outcome)) {
    fail(`close outcome must be one of: ${SPECIALIST_TEAM_OUTCOMES.join(", ")}`);
  }
  const reason = clean(closeInput.reason).slice(0, MAX_SUMMARY_LEN) || null;
  const file = specialistTeamsStorePath(scope, opts);
  const ts = nowIso(opts);

  if (opts._skipSchedulerFlush !== true) {
    const existing = getSpecialistTeam(scope, id, opts);
    if (existing && existing.state === "open" && classifySpecialistTeamOwner(existing) === "scheduler") {
      await flushPendingSchedulerSyncFailures(
        scope,
        {
          specialistTeamId: existing.id,
          dispatchKey: existing.dispatchKey,
          workId: parseWorkIdFromDispatchKey(existing.dispatchKey),
        },
        { ...opts, _skipSchedulerFlush: true },
      ).catch(() => {});
    }
  }

  let closedNow = false;
  let snapshot = null;

  await withFileLock(file, () => {
    const store = readStoreRaw(file, teamId, laneId);
    const team = store.teams.find((t) => t.id === id);
    if (!team) fail(`specialist team "${id}" not found`, SPECIALIST_TEAM_ERROR_CODES.NOT_FOUND, 404);
    if (team.state === "closed") {
      snapshot = clone(team);
      return;
    }
    const pendingFailCheck = checkPendingSchedulerFailForTeam(scope, team, opts, {
      allowRecordedFailForFailedClose: outcome === "failed",
    });
    if (pendingFailCheck.blocked) {
      if (pendingFailCheck.reason === "unreadable-state") {
        fail(
          `cannot close scheduler team "${team.id}" as ${outcome}: ${pendingFailCheck.error}`,
          SPECIALIST_TEAM_ERROR_CODES.CORRUPT,
          500,
        );
      }
      fail(
        `cannot close scheduler team "${team.id}" as ${outcome} while earlier FAIL outcome is still pending`,
        SPECIALIST_TEAM_ERROR_CODES.CONFLICT,
        409,
      );
    }
    for (const m of team.members) {
      if (m.status === "running") {
        m.status = outcome === "completed" ? "done" : "cancelled";
        m.completedAt = ts;
      }
    }
    team.state = "closed";
    team.outcome = outcome;
    team.closeReason = reason || `explicit-${outcome}`;
    team.closedAt = ts;
    team.updatedAt = ts;
    team.summary = buildCloseSummary(team, outcome, reason);
    writeStoreAtomic(file, store);
    snapshot = clone(team);
    closedNow = true;
  });

  if (!closedNow) {
    return { team: snapshot, closed: false, archivedAgents: [], archiveErrors: [] };
  }

  // Separate team record closure from worker archiving: failed closures retain workers for inspection
  // unless archiveWorkers: true is explicitly requested; callers may also pass archiveWorkers: false.
  const archiveWorkers = opts.archiveWorkers !== undefined
    ? opts.archiveWorkers
    : closeInput.archiveWorkers !== undefined
      ? closeInput.archiveWorkers
      : outcome !== "failed";
  const arch = await archiveTeamWorkers(snapshot, { ...opts, archiveWorkers });
  if (arch.archived.length || arch.errors.length) {
    const archivedSet = new Set(arch.archived);
    await withFileLock(file, () => {
      const store = readStoreRaw(file, teamId, laneId);
      const team = store.teams.find((t) => t.id === id);
      if (!team) return;
      for (const m of team.members) {
        if (m.agentId && archivedSet.has(m.agentId) && !m.archivedAt) m.archivedAt = ts;
      }
      if (arch.errors.length) team.archiveErrors = arch.errors;
      else if ("archiveErrors" in team) delete team.archiveErrors;
      team.updatedAt = ts;
      writeStoreAtomic(file, store);
      snapshot = clone(team);
    });
  }
  for (const errRow of arch.errors) {
    await recordSpecialistSyncFailure(
      scope,
      {
        op: "archive",
        specialistTeamId: snapshot.id,
        agentId: errRow.agentId,
        error: errRow.error,
        payload: { specialistTeamId: snapshot.id, agentId: errRow.agentId },
      },
      opts,
    ).catch(() => {});
  }

  const closeHistoryType = outcome === "completed" ? "done" : "metric";
  try {
    await emitHistoryLog(opts, {
      ts,
      team: teamId,
      lane: laneId,
      type: closeHistoryType,
      specialistTeamId: snapshot.id,
      name: snapshot.name,
      outcome: snapshot.outcome,
      commitmentIds: [...snapshot.commitmentIds],
      refs: snapshot.members.map((m) => m.agentId).filter(Boolean),
      shas: snapshot.members.map((m) => m.sha).filter(Boolean),
      text: snapshot.summary,
    });
  } catch (logErr) {
    await recordSpecialistSyncFailure(
      scope,
      {
        op: "history-log",
        specialistTeamId: snapshot.id,
        error: logErr?.message ?? String(logErr),
        code: logErr?.code,
        payload: { specialistTeamId: snapshot.id, type: closeHistoryType, text: snapshot.summary },
      },
      { ...opts, appendLog: undefined },
    ).catch(() => {});
  }

  return { team: snapshot, closed: true, archivedAgents: arch.archived, archiveErrors: arch.errors };
}

export function getSpecialistTeam(scope, teamRecordId, opts = {}) {
  const { teamId, laneId } = resolveScope(scope, opts);
  const id = clean(teamRecordId);
  const file = specialistTeamsStorePath(scope, opts);
  const store = readStoreRaw(file, teamId, laneId);
  const hit = store.teams.find((t) => t.id === id);
  return hit ? clone(hit) : null;
}

export function listSpecialistTeams(scope, filter = {}, opts = {}) {
  const { teamId, laneId } = resolveScope(scope, opts);
  const file = specialistTeamsStorePath(scope, opts);
  const store = readStoreRaw(file, teamId, laneId);
  let rows = store.teams;
  if (filter.open === true) rows = rows.filter((t) => t.state === "open");
  if (filter.open === false) rows = rows.filter((t) => t.state === "closed");
  if (filter.state) rows = rows.filter((t) => t.state === filter.state);
  if (filter.commitmentId) {
    const cid = clean(filter.commitmentId);
    rows = rows.filter((t) => Array.isArray(t.commitmentIds) && t.commitmentIds.includes(cid));
  }
  return rows.map(clone);
}

export function summarizeSpecialistTeams(scope, opts = {}) {
  const all = listSpecialistTeams(scope, {}, opts);
  const openTeams = all.filter((t) => t.state === "open");
  const closedTeams = all.filter((t) => t.state === "closed");
  const limit = Number.isInteger(opts.recentLimit) && opts.recentLimit > 0 ? opts.recentLimit : 10;
  return {
    openCount: openTeams.length,
    closedCount: closedTeams.length,
    openTeams,
    recentClosed: closedTeams.slice(-limit),
  };
}

export function findOpenSpecialistTeamForAgent(scope, agentId, opts = {}) {
  const id = clean(agentId);
  if (!id) return null;
  const open = listSpecialistTeams(scope, { open: true }, opts);
  return open.find((t) => t.members.some((m) => m.agentId === id)) ?? null;
}

function findLatestSpecialistTeamForAgent(scope, agentId, opts = {}) {
  const id = clean(agentId);
  if (!id) return null;
  const matching = listSpecialistTeams(scope, {}, opts).filter((t) => t.members.some((m) => m.agentId === id));
  if (!matching.length) return null;
  let latest = matching[0];
  let latestTs = Date.parse(latest.createdAt || "") || 0;
  for (let i = 1; i < matching.length; i += 1) {
    const ts = Date.parse(matching[i].createdAt || "") || 0;
    if (ts >= latestTs) {
      latest = matching[i];
      latestTs = ts;
    }
  }
  return latest;
}

// ---- Durable, observable failure recovery journal ---------------------------

function emptyRecoveryStore(teamId, laneId) {
  return {
    schemaVersion: SPECIALIST_RECOVERY_SCHEMA_VERSION,
    teamId,
    laneId,
    failures: [],
  };
}

function readRecoveryRaw(file, teamId, laneId) {
  if (!existsSync(file)) return emptyRecoveryStore(teamId, laneId);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (err) {
    fail(`corrupt specialist recovery store (${file}): ${err?.message ?? err}`, SPECIALIST_TEAM_ERROR_CODES.CORRUPT, 500);
  }
  if (!parsed || typeof parsed !== "object" || parsed.schemaVersion !== SPECIALIST_RECOVERY_SCHEMA_VERSION || !Array.isArray(parsed.failures)) {
    fail(`invalid specialist recovery store schema (${file})`, SPECIALIST_TEAM_ERROR_CODES.CORRUPT, 500);
  }
  return parsed;
}

/**
 * Durably record a specialist-team lifecycle sync failure (open, add-member, outcome, close, archive, history-log)
 * so failures survive restarts and are observable via listSpecialistSyncFailures and the team log.
 */
export async function recordSpecialistSyncFailure(scope, failure = {}, opts = {}) {
  const { teamId, laneId } = resolveScope(scope, opts);
  const file = specialistTeamsRecoveryPath(scope, opts);
  const ts = nowIso(opts);
  const op = clean(failure.op) || "sync";
  const specialistTeamId = clean(failure.specialistTeamId) || null;
  const agentId = clean(failure.agentId) || null;
  const error = clean(failure.error || failure.message || "unknown error").slice(0, MAX_SUMMARY_LEN);
  const code = clean(failure.code) || null;
  const dedupeKey = clean(failure.dedupeKey) || `${op}:${specialistTeamId || "-"}:${agentId || "-"}`;

  let saved;
  await withFileLock(file, () => {
    const store = readRecoveryRaw(file, teamId, laneId);
    const existing = store.failures.find((f) => f.status === "pending" && f.dedupeKey === dedupeKey);
    if (existing) {
      existing.attempts = (existing.attempts || 1) + 1;
      existing.error = error;
      if (code) existing.code = code;
      if (failure.payload !== undefined) existing.payload = clone(failure.payload);
      existing.lastFailedAt = ts;
      writeStoreAtomic(file, store);
      saved = clone(existing);
      return;
    }
    const next = {
      id: `stf_${Math.max(0, Math.floor(Date.parse(ts))).toString(36)}_${randomBytes(3).toString("hex")}`,
      dedupeKey,
      op,
      specialistTeamId,
      agentId,
      error,
      code,
      payload: failure.payload === undefined ? null : clone(failure.payload),
      status: "pending",
      attempts: 1,
      firstFailedAt: ts,
      lastFailedAt: ts,
      recoveredAt: null,
    };
    store.failures.push(next);
    // Bound historical recovered entries so the file stays compact while keeping all pending records.
    if (store.failures.length > 200) {
      const pending = store.failures.filter((f) => f.status === "pending");
      const recovered = store.failures.filter((f) => f.status !== "pending").slice(-100);
      store.failures = [...recovered, ...pending];
    }
    writeStoreAtomic(file, store);
    saved = clone(next);
  });

  if (op !== "history-log" && typeof opts?.appendLog === "function") {
    try {
      await opts.appendLog({
        ts,
        team: teamId,
        lane: laneId,
        type: "metric",
        specialistTeamId,
        refs: [agentId, specialistTeamId].filter(Boolean),
        text: `specialist-team-sync-error: op=${op} team=${specialistTeamId || "-"} agent=${agentId || "-"} attempts=${saved.attempts} err=${error}`.slice(0, MAX_SUMMARY_LEN),
      });
    } catch {
      /* recovery record is already persisted on disk */
    }
  }

  return saved;
}

export function listSpecialistSyncFailures(scope, filter = {}, opts = {}) {
  const { teamId, laneId } = resolveScope(scope, opts);
  const file = specialistTeamsRecoveryPath(scope, opts);
  const store = readRecoveryRaw(file, teamId, laneId);
  let rows = store.failures;
  if (filter.status) rows = rows.filter((f) => f.status === filter.status);
  if (filter.pending === true) rows = rows.filter((f) => f.status === "pending");
  if (filter.op) rows = rows.filter((f) => f.op === filter.op);
  return rows.map(clone);
}

// ---- High-level One Chat lead delegation & restart reconciliation -----------

function inferSpecialistRole(profile, labels = {}) {
  const explicit = clean(labels.specialistRole);
  if (explicit) return explicit;
  const p = lower(profile);
  if (p.includes("review")) return "reviewer";
  if (p.includes("pre-check") || p.includes("precheck")) return "pre-check";
  if (p.includes("test") || p.includes("qa")) return "tester";
  if (p.includes("implement") || p.includes("fix") || p.includes("rework")) return "implementer";
  return "specialist";
}

function collectCommitmentIds(labels = {}, extra = []) {
  const ids = [];
  for (const raw of [labels["vs.promise-ref"], labels["vs.commitment-id"], ...(Array.isArray(extra) ? extra : [])]) {
    const s = clean(raw);
    if (s && !ids.includes(s)) ids.push(s);
  }
  return ids;
}

/**
 * Record an already-spawned authorized One Chat lead worker delegation into a temporary specialist team.
 * Never spawns duplicate workers and skips scheduler-managed spawns (`vs.scheduler-attempt`).
 * Idempotent on agentId across spawn_worker + agent.created + retries.
 */
export async function recordChatDelegationSpawn(scope, input = {}, opts = {}) {
  const labels = input.labels && typeof input.labels === "object" ? input.labels : {};
  // Avoid duplicating scheduler-managed jobs: studio-scheduler owns vs.scheduler-attempt dispatches.
  if (clean(labels["vs.scheduler-attempt"])) {
    return { skipped: true, reason: "scheduler-managed", team: null };
  }
  const agentId = clean(input.agentId);
  if (!agentId) fail("recordChatDelegationSpawn requires agentId");
  const profile = clean(input.profile || labels.profile) || "Worker";
  const title = clean(input.title || labels.job) || `${profile} (${agentId})`;
  const role = inferSpecialistRole(profile, labels);
  const respawnOf = clean(input.respawnOf || labels.respawnOf) || null;
  const supersedesAgentId = clean(input.supersedesAgentId || labels.supersedesAgentId || respawnOf) || null;
  const supersedesMemberId = clean(input.supersedesMemberId || labels.supersedesMemberId) || null;
  const explicitTeamId = clean(input.specialistTeamId || labels.specialistTeam) || null;
  const job = clean(input.job || labels.job) || null;
  const unit = clean(input.unit || labels.unit) || null;
  const branch = clean(input.branch || labels.branch) || null;
  const workId = clean(input.workId || labels["vs.work-id"]) || null;
  const commitmentIds = collectCommitmentIds(labels, input.commitmentIds);

  try {
    // 1. Already tracked in an open team? Return idempotently.
    const existingForAgent = findOpenSpecialistTeamForAgent(scope, agentId, opts);
    if (existingForAgent) {
      return { team: existingForAgent, created: false, joined: false };
    }

    // 2. Join an explicitly named open team or the open team of a failed/respawned worker.
    let targetTeamId = null;
    if (explicitTeamId) {
      const target = getSpecialistTeam(scope, explicitTeamId, opts);
      if (target && target.state === "open") targetTeamId = target.id;
    }
    if (!targetTeamId && supersedesAgentId) {
      const prevTeam = findOpenSpecialistTeamForAgent(scope, supersedesAgentId, opts);
      if (prevTeam && prevTeam.state === "open") targetTeamId = prevTeam.id;
    }

    const memberSpec = {
      memberId: agentId,
      role,
      profile,
      title,
      agentId,
      ...(supersedesAgentId ? { supersedesAgentId } : {}),
      ...(supersedesMemberId ? { supersedesMemberId } : {}),
      ...(job ? { job } : {}),
      ...(unit ? { unit } : {}),
      ...(branch ? { branch } : {}),
      ...(workId ? { workId } : {}),
    };

    if (targetTeamId) {
      const res = await addSpecialistMember(scope, targetTeamId, memberSpec, {
        ...opts,
        spawnWorker: undefined, // Never spawn a duplicate worker
      });
      return { team: res.team, created: false, joined: res.added !== false };
    }

    // 3. Otherwise open a new temporary specialist team for this delegation.
    //    If respawning a worker whose prior team already settled closed, preserve linkage + commitments
    //    without mutating or deleting the closed team's durable failed/cancelled history.
    const prevClosedTeam = supersedesAgentId ? findLatestSpecialistTeamForAgent(scope, supersedesAgentId, opts) : null;
    const inheritedCommitments = prevClosedTeam?.commitmentIds?.length
      ? normalizeStringList([...commitmentIds, ...prevClosedTeam.commitmentIds], { field: "commitmentIds" })
      : commitmentIds;
    const name = (clean(input.name || labels.specialistTeamName || labels.job) || title).slice(0, MAX_NAME_LEN);
    const goal = (clean(input.goal || labels.doing || labels.feature) || title).slice(0, MAX_SUMMARY_LEN);
    const opened = await dispatchSpecialistTeam(
      scope,
      {
        name,
        goal,
        dispatchKey: `chat:${agentId}`,
        ...(prevClosedTeam ? { supersedesTeamId: prevClosedTeam.id } : {}),
        commitmentIds: inheritedCommitments,
        members: [memberSpec],
      },
      {
        ...opts,
        spawnWorker: undefined, // Never spawn a duplicate worker
      },
    );
    return { team: opened.team, created: opened.created, joined: false };
  } catch (err) {
    const failure = await recordSpecialistSyncFailure(
      scope,
      {
        op: "chat-spawn",
        specialistTeamId: explicitTeamId,
        agentId,
        error: err?.message ?? String(err),
        code: err?.code,
        payload: {
          agentId,
          profile,
          title,
          labels: {
            job: labels.job,
            unit: labels.unit,
            branch: labels.branch,
            feature: labels.feature,
            doing: labels.doing,
            profile: labels.profile,
            respawnOf: respawnOf || undefined,
            supersedesAgentId: supersedesAgentId || undefined,
            supersedesMemberId: supersedesMemberId || undefined,
            specialistTeam: explicitTeamId || undefined,
            specialistTeamName: labels.specialistTeamName,
            "vs.work-id": labels["vs.work-id"],
            "vs.promise-ref": labels["vs.promise-ref"],
            "vs.commitment-id": labels["vs.commitment-id"],
          },
          commitmentIds,
        },
      },
      opts,
    ).catch(() => null);
    return { error: err, failure, team: null };
  }
}

/**
 * Record a durable worker outcome (done / failed / blocked / cancelled) for a One Chat specialist worker.
 * Auto-closes the temporary team when all active (non-superseded) members are done, archiving workers and
 * writing durable history. Keeps the team open on failed/blocked for rework or explicit closure.
 */
export async function recordChatDelegationOutcome(scope, agentId, outcomeInput = {}, opts = {}) {
  const id = clean(agentId);
  if (!id) return { skipped: true, reason: "no-agent-id", team: null };
  const explicitTeamId = clean(opts.specialistTeamId) || null;
  try {
    const team = (explicitTeamId ? getSpecialistTeam(scope, explicitTeamId, opts) : null)
      ?? findOpenSpecialistTeamForAgent(scope, id, opts);
    if (!team) return { skipped: true, reason: "not-tracked", team: null };
    if (team.state === "closed") return { team, autoClosed: false, alreadyClosed: true };
    const member = findMember(team, id);
    if (!member) return { skipped: true, reason: "member-not-found", team };
    const outcomeTs = extractReportTimestamp(outcomeInput);
    if (outcomeTs.state === "ambiguous") {
      fail("invalid or conflicting outcome timestamp");
    }
    const existingCompletedMs = parseStrictTimestampMs(member.completedAt);
    const hasStrictlyNewerTs = outcomeTs.state === "valid"
      && existingCompletedMs !== null
      && outcomeTs.ms > existingCompletedMs;
    const wantFinal = outcomeInput.final === true;
    const sameStatus = member.status === outcomeInput.status && member.status !== "running";
    const sameFinal = Boolean(member.final) === wantFinal;
    const canAutoSettle = opts.autoClose !== false
      && (opts.settleTerminal !== false ? Boolean(terminalTeamOutcome(team)) : allMembersDone(team));
    if (sameStatus && sameFinal && !hasStrictlyNewerTs && !canAutoSettle) {
      return { team, autoClosed: false, idempotent: true };
    }
    if (isStaleLiveOutcome(member, outcomeInput)) {
      return { team, autoClosed: false, stale: true };
    }
    return await recordSpecialistMemberOutcome(scope, team.id, id, outcomeInput, {
      ...opts,
      autoClose: opts.autoClose !== false,
      settleTerminal: opts.settleTerminal !== false,
    });
  } catch (err) {
    const failure = await recordSpecialistSyncFailure(
      scope,
      {
        op: "chat-outcome",
        specialistTeamId: explicitTeamId,
        agentId: id,
        error: err?.message ?? String(err),
        code: err?.code,
        payload: { agentId: id, specialistTeamId: explicitTeamId, outcomeInput },
      },
      opts,
    ).catch(() => null);
    return { error: err, failure, team: null };
  }
}

function isSchedulerAgentSnapshot(agent) {
  const labels = agent && typeof agent === "object" ? agent.labels : null;
  if (!labels || typeof labels !== "object") return false;
  const attempt = labels["vs.scheduler-attempt"];
  return attempt !== false && Boolean(clean(attempt));
}

function classifySpecialistTeamOwner(team) {
  const key = clean(team?.dispatchKey);
  if (!key) return "unknown";
  if (key.startsWith("work:") && key.length > 5) return "scheduler";
  if (key.startsWith("chat:") && key.length > 5) return "chat";
  return "unknown";
}

async function inspectTeamForBootReconcile(team, opts) {
  const owner = classifySpecialistTeamOwner(team);
  if (owner !== "chat") {
    return { eligible: false, owner, snapshots: new Map() };
  }
  const snapshots = new Map();
  if (typeof opts.getAgent === "function") {
    for (const m of team.members) {
      if (!m.agentId || snapshots.has(m.agentId)) continue;
      try {
        const agent = await opts.getAgent(m.agentId);
        if (agent === undefined || isUnresolvedAgentSnapshot(agent)) {
          return { eligible: false, owner: "unknown", snapshots };
        }
        if (isSchedulerAgentSnapshot(agent)) {
          return { eligible: false, owner: "mixed", snapshots };
        }
        snapshots.set(m.agentId, { ok: true, agent });
      } catch {
        // Cannot verify member ownership while runner lookup fails: fail closed so
        // boot reconcile never closes or archives a potentially scheduler-owned/mixed team.
        return { eligible: false, owner: "unknown", snapshots };
      }
    }
  }
  return { eligible: true, owner: "chat", snapshots };
}

const STRICT_ISO_TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|([+-])(\d{2}):(\d{2}))$/i;

export function parseStrictTimestampMs(value) {
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value !== "string") return null;
  const s = value.trim();
  const m = STRICT_ISO_TS_RE.exec(s);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  if (m[9]) {
    const tzHour = Number(m[10]);
    const tzMin = Number(m[11]);
    if (tzHour > 23 || tzMin > 59) return null;
  }
  // Reject calendar rollovers such as 2027-02-31.
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
    return null;
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}

function extractReportTimestamp(report) {
  if (!report || typeof report !== "object") return { state: "missing", ms: null };
  const fields = ["ts", "reportedAt", "completedAt", "timestamp"];
  let foundAny = false;
  let resolvedMs = null;
  for (const key of fields) {
    if (!(key in report) || report[key] === undefined || report[key] === null) continue;
    foundAny = true;
    const ms = parseStrictTimestampMs(report[key]);
    if (ms === null) return { state: "ambiguous", ms: null };
    if (resolvedMs !== null && resolvedMs !== ms) return { state: "ambiguous", ms: null };
    resolvedMs = ms;
  }
  if (!foundAny) return { state: "missing", ms: null };
  return { state: "valid", ms: resolvedMs };
}

/**
 * Guard boot/recovery replay of a member outcome against overriding a newer recorded outcome:
 * - Reject any explicit but unparseable, timezone-less, rollover, or conflicting timestamp.
 * - When the member already has a non-running recorded outcome (done/failed/cancelled/blocked),
 *   require a valid replay timestamp strictly newer than the member's recorded baseline
 *   (fail closed on older, equal, missing, or ambiguous timestamps).
 * - When the member is still running, reject replays with a valid timestamp predating
 *   member.startedAt while preserving legacy untimestamped running-member replays.
 */
/**
 * Guard live outcome updates against stale or undated regressions:
 * - Fail closed on ambiguous/invalid timestamps.
 * - When a member is already "done" and the incoming status is not "done"
 *   (failed/cancelled/blocked), require a valid timestamp strictly newer than
 *   the recorded baseline (completedAt / startedAt); undated events never invent
 *   freshness to regress "done".
 * - When a member already has a non-running outcome (failed/cancelled/blocked)
 *   and the incoming status is "done", require a valid timestamp at or after
 *   the recorded baseline (undated "done" never overwrites failure).
 * - When a member has any non-running outcome and a valid timestamp is supplied,
 *   reject timestamps older than the recorded baseline.
 * - When a member is still running, reject valid timestamps predating startedAt
 *   while preserving legacy undated running-member transitions.
 */
function isStaleLiveOutcome(member, outcomeInput) {
  const reportTs = extractReportTimestamp(outcomeInput);
  if (reportTs.state === "ambiguous") return true;

  const nextStatus = clean(outcomeInput?.status);
  const startedMs = member.startedAt ? parseStrictTimestampMs(member.startedAt) : null;
  if (member.startedAt && startedMs === null) {
    return reportTs.state === "valid" || member.status === "done" || (member.status !== "running" && nextStatus === "done");
  }

  if (member.status === "done") {
    if (nextStatus && nextStatus !== "done") {
      if (reportTs.state !== "valid") return true;
      const completedMs = parseStrictTimestampMs(member.completedAt);
      if (completedMs === null) return true;
      const baselineMs = startedMs !== null ? Math.max(completedMs, startedMs) : completedMs;
      return reportTs.ms <= baselineMs;
    }
    if (reportTs.state === "valid") {
      const completedMs = parseStrictTimestampMs(member.completedAt);
      if (completedMs === null) return true;
      const baselineMs = startedMs !== null ? Math.max(completedMs, startedMs) : completedMs;
      return reportTs.ms < baselineMs;
    }
    return false;
  }

  if (member.status !== "running") {
    if (nextStatus === "done" && reportTs.state !== "valid") {
      return true;
    }
    if (reportTs.state === "valid") {
      const completedMs = parseStrictTimestampMs(member.completedAt);
      if (completedMs === null) return true;
      const baselineMs = startedMs !== null ? Math.max(completedMs, startedMs) : completedMs;
      return reportTs.ms < baselineMs;
    }
    return false;
  }

  if (reportTs.state === "valid" && startedMs !== null && reportTs.ms < startedMs) {
    return true;
  }
  return false;
}

function hasMalformedPromptTimestamp(agent) {
  if (!agent || typeof agent !== "object") return false;
  if (agent.lastPromptAt === undefined || agent.lastPromptAt === null) return false;
  if (typeof agent.lastPromptAt === "string" && agent.lastPromptAt.trim() === "") return false;
  return parseStrictTimestampMs(agent.lastPromptAt) === null;
}

function isUnresolvedAgentSnapshot(agent) {
  return Boolean(agent && typeof agent === "object" && agent.unresolved === true);
}

function isPromptEvidenceUnavailable(agent) {
  return Boolean(agent && typeof agent === "object" && agent.promptLogUnavailable === true);
}

const ACTIVE_OR_NON_DONE_AGENT_STATUSES = new Set([
  "running",
  "initializing",
  "starting",
  "working",
  "busy",
  "error",
  "failed",
  "abandoned",
  "cancelled",
  "canceled",
]);

function doneMemberVerificationKey(member) {
  return `${clean(member?.memberId)}\0${clean(member?.agentId)}\0${clean(member?.completedAt)}`;
}

/**
 * Guard team auto-closure against a previously "done" active member that has been sent back
 * for rework (`lastPromptAt > completedAt`), is currently active/non-done on the runner, or
 * has unknown/unverifiable live state (unresolved snapshot, missing/malformed prompt evidence).
 * Real runner absence (`agent === null`) is treated as not blocked so already-removed done
 * workers do not wedge closure.
 */
function checkDoneMemberReworkBlock(member, agent) {
  if (agent === null) return { blocked: false };
  if (agent === undefined || typeof agent !== "object" || Array.isArray(agent)) {
    return { blocked: true, reason: "unresolved" };
  }
  if (isUnresolvedAgentSnapshot(agent)) return { blocked: true, reason: "unresolved" };
  if (isPromptEvidenceUnavailable(agent)) return { blocked: true, reason: "prompt-log-unavailable" };
  if (hasMalformedPromptTimestamp(agent)) return { blocked: true, reason: "malformed-prompt-ts" };
  const st = lower(agent.status);
  if (st && ACTIVE_OR_NON_DONE_AGENT_STATUSES.has(st)) {
    return { blocked: true, reason: `agent-status:${st}` };
  }
  const promptMs = parseStrictTimestampMs(agent.lastPromptAt);
  if (promptMs !== null) {
    const completedMs = parseStrictTimestampMs(member?.completedAt);
    if (completedMs === null) {
      return { blocked: true, reason: "unverified-completed-at" };
    }
    if (promptMs > completedMs) {
      return { blocked: true, reason: "fresh-rework" };
    }
  }
  return { blocked: false };
}

async function checkActiveDoneMembersForClosure(team, opts = {}) {
  const verified = new Set();
  if (!team || typeof opts.getAgent !== "function") {
    return { blocked: false, verified };
  }
  const activeMembers = activeTeamMembers(team);
  for (const m of activeMembers) {
    if (m.status !== "done" || !m.agentId) continue;
    let agent;
    try {
      agent = await opts.getAgent(m.agentId);
    } catch (err) {
      return {
        blocked: true,
        reason: "lookup-failed",
        memberId: m.memberId,
        agentId: m.agentId,
        error: String(err?.message ?? err),
        verified,
      };
    }
    const check = checkDoneMemberReworkBlock(m, agent);
    if (check.blocked) {
      return {
        blocked: true,
        reason: check.reason,
        memberId: m.memberId,
        agentId: m.agentId,
        verified,
      };
    }
    verified.add(doneMemberVerificationKey(m));
  }
  return { blocked: false, verified };
}

function isStaleAgainstPrompt(report, agent) {
  if (isUnresolvedAgentSnapshot(agent)) return true;
  if (isPromptEvidenceUnavailable(agent)) return true;
  if (!agent || typeof agent !== "object") return false;
  if (hasMalformedPromptTimestamp(agent)) return true;
  const promptMs = parseStrictTimestampMs(agent.lastPromptAt);
  if (promptMs === null) return false;
  const reportTs = extractReportTimestamp(report);
  if (reportTs.state !== "valid") return true;
  return promptMs > reportTs.ms;
}

export function isFreshOutcomeReplay(member, report, agent = null) {
  if (isUnresolvedAgentSnapshot(agent)) return false;
  const reportTs = extractReportTimestamp(report);
  if (reportTs.state === "ambiguous") return false;
  if (isStaleAgainstPrompt(report, agent)) return false;

  if (member.status !== "running") {
    if (reportTs.state !== "valid") return false;
    const completedMs = parseStrictTimestampMs(member.completedAt);
    if (completedMs === null) return false;
    const startedMs = member.startedAt ? parseStrictTimestampMs(member.startedAt) : null;
    if (member.startedAt && startedMs === null) return false;
    const baselineMs = startedMs !== null ? Math.max(completedMs, startedMs) : completedMs;
    return reportTs.ms > baselineMs;
  }

  if (reportTs.state === "valid") {
    const startedMs = parseStrictTimestampMs(member.startedAt);
    if (startedMs !== null && reportTs.ms < startedMs) return false;
  }
  return true;
}

/**
 * Guard boot/recovery replay of a "done" report against overriding a newer failure or rework prompt:
 * - Reject when the live runner snapshot is unresolved or currently in error/failed/abandoned/cancelled.
 * - Reject when the report predates (or cannot be verified against) agent.lastPromptAt.
 * - Enforce the same strict freshness baseline as isFreshOutcomeReplay.
 * @param {any} member
 * @param {any} report
 * @param {any} [agent]
 */
export function isFreshDoneReplay(member, report, agent = null) {
  if (isUnresolvedAgentSnapshot(agent)) return false;
  if (agent && typeof agent === "object") {
    const st = lower(agent.status);
    if (st === "error" || st === "failed" || st === "abandoned" || st === "cancelled" || st === "canceled") {
      return false;
    }
  }
  return isFreshOutcomeReplay(member, report, agent);
}

function isValidSchedulerDispatchKey(value) {
  const key = clean(value);
  return key.startsWith("work:") && key.length > 5;
}

function parseWorkIdFromDispatchKey(dispatchKey) {
  const key = clean(dispatchKey);
  if (!key.startsWith("work:")) return "";
  const rest = key.slice(5);
  const sep = rest.lastIndexOf(":");
  return sep > 0 ? rest.slice(0, sep) : "";
}

function readPersistedSchedulerState(rootDir) {
  const file = join(rootDir, "studio-scheduler", "state.json");
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") {
      return { status: "missing", state: null, file };
    }
    return {
      status: "unreadable",
      state: null,
      file,
      code: err?.code || "READ_ERROR",
      error: `failed to read persisted scheduler state (${file}): ${err?.message ?? err}`,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (err) {
    return {
      status: "unreadable",
      state: null,
      file,
      code: "PARSE_ERROR",
      error: `failed to parse persisted scheduler state (${file}): ${err?.message ?? err}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !parsed.work || typeof parsed.work !== "object" || Array.isArray(parsed.work)) {
    return {
      status: "unreadable",
      state: null,
      file,
      code: "INVALID_SCHEMA",
      error: `invalid persisted scheduler state schema (${file})`,
    };
  }
  return { status: "ok", state: parsed, file };
}

function lookupVerifiedSchedulerAttempt(scope, query = {}, opts = {}) {
  const { teamId, laneId, rootDir } = resolveScope(scope, opts);
  const workId = clean(query.workId);
  if (!workId) {
    return { ok: false, reason: "missing workId for persisted scheduler attempt verification" };
  }
  const stateRes = readPersistedSchedulerState(rootDir);
  if (stateRes.status === "missing") {
    return { ok: false, reason: `persisted scheduler state unavailable for work "${workId}"` };
  }
  if (stateRes.status !== "ok") {
    return { ok: false, reason: `persisted scheduler state unreadable for work "${workId}": ${stateRes.error}` };
  }
  const state = stateRes.state;
  const work = Object.hasOwn(state.work, workId) ? state.work[workId] : null;
  if (!work || typeof work !== "object") {
    return { ok: false, reason: `persisted scheduler work "${workId}" not found` };
  }
  const workProject = lower(work.project);
  const workLane = lower(work.lane) || workProject;
  if (!workProject || workProject !== teamId || workLane !== laneId) {
    return { ok: false, reason: `persisted scheduler work "${workId}" scope mismatch` };
  }
  const candidates = [];
  if (work.dispatch && typeof work.dispatch === "object") {
    candidates.push(work.dispatch);
  }
  if (Array.isArray(work.dispatchHistory)) {
    for (let i = work.dispatchHistory.length - 1; i >= 0; i -= 1) {
      const entry = work.dispatchHistory[i];
      if (entry && typeof entry === "object") candidates.push(entry);
    }
  }
  if (!candidates.length) {
    return { ok: false, reason: `persisted scheduler work "${workId}" has no active or archived dispatch attempts` };
  }

  const wantDispatchKey = clean(query.dispatchKey);
  const wantExplicitTeamId = clean(query.explicitTeamId);
  const wantStepId = clean(query.stepId);
  const wantAgentId = clean(query.agentId);
  if (!wantStepId && !wantAgentId) {
    return { ok: false, reason: "missing attempt identity (stepId/agentId) for persisted scheduler verification" };
  }

  const matches = [];
  let lastMismatchReason = null;

  for (const dispatch of candidates) {
    const attempts = Array.isArray(dispatch.attempts) ? dispatch.attempts : [];
    const firstAttemptId = clean(attempts[0]?.id);
    const verifiedDispatchKey = clean(dispatch.dispatchKey) || (firstAttemptId ? `work:${workId}:${firstAttemptId}` : "");
    if (!verifiedDispatchKey) continue;
    if (wantDispatchKey && wantDispatchKey !== verifiedDispatchKey) {
      lastMismatchReason = `dispatchKey mismatch against persisted scheduler work "${workId}"`;
      continue;
    }
    const persistedTeamId = clean(dispatch.specialistTeamId) || null;
    if (wantExplicitTeamId && persistedTeamId && wantExplicitTeamId !== persistedTeamId) {
      lastMismatchReason = `specialistTeamId mismatch against persisted scheduler work "${workId}"`;
      continue;
    }

    if (wantStepId) {
      const attempt = attempts.find((a) => clean(a?.id) === wantStepId) ?? null;
      if (!attempt) continue;
      const attAgentId = clean(attempt.agentId);
      if (!attAgentId) {
        lastMismatchReason = `persisted scheduler attempt "${wantStepId}" missing agentId`;
        continue;
      }
      if (wantAgentId && attAgentId !== wantAgentId) {
        lastMismatchReason = `persisted scheduler attempt "${wantStepId}" agentId mismatch`;
        continue;
      }
      matches.push({ dispatch, attempts, verifiedDispatchKey, persistedTeamId, attempt });
    } else {
      for (const attempt of attempts) {
        if (clean(attempt?.agentId) !== wantAgentId) continue;
        if (!clean(attempt.id)) {
          lastMismatchReason = `persisted scheduler attempt for agent "${wantAgentId}" missing id`;
          continue;
        }
        matches.push({ dispatch, attempts, verifiedDispatchKey, persistedTeamId, attempt });
      }
    }
  }

  if (matches.length === 0) {
    return {
      ok: false,
      reason: lastMismatchReason || (
        wantStepId
          ? `persisted scheduler attempt "${wantStepId}" not found on work "${workId}"`
          : `persisted scheduler attempt for agent "${wantAgentId}" not uniquely verified`
      ),
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      reason: `persisted scheduler attempt for ${wantStepId ? `step "${wantStepId}"` : `agent "${wantAgentId}"`} not uniquely verified`,
    };
  }

  const { dispatch, attempts, verifiedDispatchKey, persistedTeamId, attempt } = matches[0];

  const expectedOutcome = clean(query.expectedOutcome);
  const persistedOutcome = clean(attempt.outcome);
  if (expectedOutcome && persistedOutcome && expectedOutcome !== persistedOutcome) {
    return { ok: false, reason: `persisted scheduler attempt "${attempt.id}" outcome mismatch` };
  }

  const profile = clean(attempt.profile);
  const role = profile ? lower(profile) : "";
  const branch = clean(dispatch.branch);
  const name = branch ? `${clean(work.project)}/${branch}` : clean(work.project);
  const goal = clean(dispatch.nextAction || work.nextAction);
  const commitmentIds = clean(work.promiseRef) ? [clean(work.promiseRef)] : [];
  const hitRetryCap = dispatch.status === "needs-owner"
    && dispatch.reason === "RETRY_CAP"
    && clean(attempts.at(-1)?.id) === clean(attempt.id);

  return {
    ok: true,
    dispatchKey: verifiedDispatchKey,
    persistedTeamId,
    name,
    goal,
    commitmentIds,
    branch,
    hitRetryCap,
    attempt: {
      id: clean(attempt.id),
      agentId: clean(attempt.agentId),
      profile,
      role,
      ts: attempt.ts ?? null,
      tip: clean(attempt.tip) || null,
      outcome: persistedOutcome || null,
      reviewLine: clean(attempt.review?.line) || null,
    },
  };
}

function isPendingSchedulerFailOutcome(item) {
  const payload = item?.payload && typeof item.payload === "object" ? item.payload : {};
  const outcomeInput = payload.outcomeInput && typeof payload.outcomeInput === "object" ? payload.outcomeInput : null;
  if (outcomeInput) {
    return clean(outcomeInput.status) === "failed";
  }
  const rawOutcome = clean(payload.outcome);
  return rawOutcome === "failed" || rawOutcome === "unparseable";
}

function isSchedulerSyncIntentAlreadySettled(scope, item, opts, extra = {}) {
  const payload = item?.payload && typeof item.payload === "object" ? item.payload : {};
  const resolved = resolveSchedulerReplayTeam(scope, item.specialistTeamId, payload.dispatchKey, opts);
  if (item.op === "close") {
    if (resolved.status === "found") {
      return resolved.team.state === "closed";
    }
    if (resolved.status === "not-found") {
      if (extra.hasPendingDispatchIntents) return false;
      const closeTarget = {
        specialistTeamId: item.specialistTeamId,
        dispatchKey: payload.dispatchKey,
        workId: payload.workId || parseWorkIdFromDispatchKey(payload.dispatchKey),
      };
      const hasPendingRecovery = listSpecialistSyncFailures(scope, { pending: true }, opts).some(
        (f) => (f.op === "scheduler-spawn" || f.op === "scheduler-outcome") && schedulerFailureMatchesTarget(f, closeTarget),
      );
      return !hasPendingRecovery;
    }
    return true;
  }
  if (resolved.status !== "found") return false;
  const team = resolved.team;
  if (item.op === "scheduler-spawn") {
    const memberRef = payload.stepId || payload.member?.memberId || payload.agentId;
    if (!memberRef) return false;
    return Boolean(findMember(team, memberRef));
  }
  const spec = buildSchedulerReplayOutcome(payload, null);
  if (!spec) return false;
  const wantStatus = clean(spec.outcomeInput.status);
  if (team.state === "closed" && wantStatus !== "failed") return true;
  const member = findMember(team, payload.stepId || payload.agentId);
  if (!member) return false;
  if (member.status !== wantStatus) return false;
  if (spec.closeInput && team.state !== "closed") return false;
  return true;
}

function listPersistedSchedulerSyncIntents(scope, target = null, opts = {}) {
  const { teamId, laneId, rootDir } = resolveScope(scope, opts);
  const includeClose = opts.includeClose === true;
  const stateRes = readPersistedSchedulerState(rootDir);
  if (stateRes.status === "missing") {
    return { ok: true, items: [], status: "missing" };
  }
  if (stateRes.status !== "ok") {
    return { ok: false, items: [], status: "unreadable", code: stateRes.code, error: stateRes.error };
  }
  const state = stateRes.state;
  const out = [];
  for (const [workId, work] of Object.entries(state.work)) {
    if (!work || typeof work !== "object") continue;
    const workProject = lower(work.project);
    const workLane = lower(work.lane) || workProject;
    if (!workProject || workProject !== teamId || workLane !== laneId) continue;
    const dispatches = [];
    if (work.dispatch && typeof work.dispatch === "object") dispatches.push({ d: work.dispatch, fromHistory: false });
    if (Array.isArray(work.dispatchHistory)) {
      for (const h of work.dispatchHistory) {
        if (h && typeof h === "object") dispatches.push({ d: h, fromHistory: true });
      }
    }
    for (const { d, fromHistory } of dispatches) {
      const attempts = Array.isArray(d.attempts) ? d.attempts : [];
      const firstAttemptId = clean(attempts[0]?.id);
      const fallbackKey = clean(d.dispatchKey) || (firstAttemptId ? `work:${workId}:${firstAttemptId}` : "");
      let hasPendingDispatchIntents = false;
      for (const attempt of attempts) {
        const spawnIntent = attempt?.specialistSpawnSync;
        if (spawnIntent && typeof spawnIntent === "object" && spawnIntent.status === "pending") {
          const dispatchKey = clean(spawnIntent.dispatchKey) || fallbackKey || null;
          const stepId = clean(spawnIntent.stepId || attempt.id) || null;
          const agentId = clean(spawnIntent.agentId || attempt.agentId) || null;
          const specialistTeamId = clean(spawnIntent.specialistTeamId || d.specialistTeamId) || null;
          const dedupeKey = clean(spawnIntent.dedupeKey)
            || `scheduler-spawn:${dispatchKey || workId}:${stepId || agentId || "-"}`;
          const spawnItem = {
            id: `intent:${dedupeKey}`,
            op: "scheduler-spawn",
            dedupeKey,
            specialistTeamId,
            agentId,
            status: "pending",
            firstFailedAt: spawnIntent.ts ?? attempt.ts ?? null,
            lastFailedAt: spawnIntent.ts ?? attempt.ts ?? null,
            attempts: 0,
            error: "persisted scheduler spawn intent pending",
            fromSchedulerState: true,
            payload: {
              workId,
              stepId,
              agentId,
              specialistTeamId,
              dispatchKey,
              name: clean(spawnIntent.name) || (clean(d.branch) ? `${clean(work.project)}/${clean(d.branch)}` : clean(work.project)),
              goal: clean(spawnIntent.goal || d.nextAction || work.nextAction),
              commitmentIds: Array.isArray(spawnIntent.commitmentIds)
                ? spawnIntent.commitmentIds
                : (clean(work.promiseRef) ? [clean(work.promiseRef)] : []),
              member: spawnIntent.member && typeof spawnIntent.member === "object"
                ? spawnIntent.member
                : {
                    memberId: stepId,
                    role: clean(attempt.profile) ? lower(attempt.profile) : "",
                    profile: clean(attempt.profile),
                    title: clean(d.branch) && clean(attempt.profile) ? `${clean(attempt.profile)} · ${clean(d.branch)}` : undefined,
                    agentId,
                  },
              ts: spawnIntent.ts ?? attempt.ts ?? null,
            },
          };
          if ((!target || schedulerFailureMatchesTarget(spawnItem, target)) && !isSchedulerSyncIntentAlreadySettled(scope, spawnItem, opts)) {
            hasPendingDispatchIntents = true;
            out.push(spawnItem);
          }
        }

        const intent = attempt?.specialistSync;
        if (!intent || typeof intent !== "object" || intent.status !== "pending") continue;
        const dispatchKey = clean(intent.dispatchKey) || fallbackKey || null;
        const stepId = clean(intent.stepId || attempt.id) || null;
        const agentId = clean(intent.agentId || attempt.agentId) || null;
        const specialistTeamId = clean(intent.specialistTeamId || d.specialistTeamId) || null;
        const dedupeKey = clean(intent.dedupeKey)
          || `scheduler-outcome:${dispatchKey || workId}:${stepId || agentId || "-"}`;
        const item = {
          id: `intent:${dedupeKey}`,
          op: "scheduler-outcome",
          dedupeKey,
          specialistTeamId,
          agentId,
          status: "pending",
          firstFailedAt: intent.ts ?? attempt.ts ?? null,
          lastFailedAt: intent.ts ?? attempt.ts ?? null,
          attempts: 0,
          error: "persisted scheduler sync intent pending",
          fromSchedulerState: true,
          payload: {
            workId,
            stepId,
            agentId,
            specialistTeamId,
            dispatchKey,
            outcome: clean(intent.outcome || attempt.outcome) || null,
            outcomeInput: intent.outcomeInput ?? null,
            autoClose: intent.autoClose === true,
            closeInput: intent.closeInput ?? null,
            ...(intent.archiveWorkers !== undefined ? { archiveWorkers: intent.archiveWorkers } : {}),
            ts: intent.ts ?? attempt.ts ?? null,
          },
        };
        if (target && !schedulerFailureMatchesTarget(item, target)) continue;
        if (isSchedulerSyncIntentAlreadySettled(scope, item, opts)) continue;
        hasPendingDispatchIntents = true;
        out.push(item);
      }

      if (includeClose) {
        const explicitClose = d.specialistCloseSync && typeof d.specialistCloseSync === "object" && d.specialistCloseSync.status === "pending"
          ? d.specialistCloseSync
          : null;
        let closeSpec = null;
        if (explicitClose) {
          closeSpec = {
            dispatchKey: clean(explicitClose.dispatchKey) || fallbackKey || null,
            specialistTeamId: clean(explicitClose.specialistTeamId || d.specialistTeamId) || null,
            dedupeKey: clean(explicitClose.dedupeKey) || null,
            closeInput: explicitClose.closeInput && typeof explicitClose.closeInput === "object"
              ? explicitClose.closeInput
              : { outcome: "cancelled", reason: "dispatch-closed" },
            archiveWorkers: explicitClose.archiveWorkers,
            ts: explicitClose.ts ?? null,
          };
        } else if (fromHistory && d.resetAt) {
          closeSpec = {
            dispatchKey: fallbackKey || null,
            specialistTeamId: clean(d.specialistTeamId) || null,
            dedupeKey: null,
            closeInput: { outcome: "cancelled", reason: "dispatch-reset" },
            archiveWorkers: false,
            ts: d.resetAt ?? null,
          };
        } else if (!fromHistory && (work.state === "done" || work.state === "parked") && work.retired && typeof work.retired === "object") {
          const retOutcome = clean(work.retired.outcome);
          const spOutcome = retOutcome === "merged" ? "completed" : retOutcome === "needs-owner" ? "failed" : "cancelled";
          closeSpec = {
            dispatchKey: fallbackKey || null,
            specialistTeamId: clean(d.specialistTeamId) || null,
            dedupeKey: null,
            closeInput: { outcome: spOutcome, reason: clean(work.retired.reason) || (retOutcome ? `work-${retOutcome}` : "work-closed") },
            archiveWorkers: spOutcome === "completed",
            ts: work.retired.ts ?? work.closedAt ?? work.parkedAt ?? null,
          };
        }
        if (closeSpec && (closeSpec.specialistTeamId || closeSpec.dispatchKey)) {
          const closeDedupeKey = closeSpec.dedupeKey
            || `scheduler-close:${closeSpec.dispatchKey || closeSpec.specialistTeamId}`;
          const closeItem = {
            id: `intent:${closeDedupeKey}`,
            op: "close",
            dedupeKey: closeDedupeKey,
            specialistTeamId: closeSpec.specialistTeamId,
            agentId: null,
            status: "pending",
            firstFailedAt: closeSpec.ts,
            lastFailedAt: closeSpec.ts,
            attempts: 0,
            error: "persisted scheduler close intent pending",
            fromSchedulerState: true,
            payload: {
              workId,
              specialistTeamId: closeSpec.specialistTeamId,
              dispatchKey: closeSpec.dispatchKey,
              closeInput: closeSpec.closeInput,
              ...(closeSpec.archiveWorkers !== undefined ? { archiveWorkers: closeSpec.archiveWorkers } : {}),
              ts: closeSpec.ts,
            },
          };
          if (!isSchedulerSyncIntentAlreadySettled(scope, closeItem, opts, { hasPendingDispatchIntents })) {
            out.push(closeItem);
          }
        }
      }
    }
  }
  return { ok: true, items: out, status: "ok" };
}

function isFailAlreadyRecordedOnTeam(team, item) {
  const payload = item?.payload && typeof item.payload === "object" ? item.payload : {};
  const memberRef = clean(payload.stepId || payload.memberId || payload.agentId || item?.agentId);
  if (!memberRef) return false;
  const member = findMember(team, memberRef);
  return Boolean(member && member.status === "failed");
}

function checkPendingSchedulerFailForTeam(scope, team, opts, { allowRecordedFailForFailedClose = false } = {}) {
  if (!team || classifySpecialistTeamOwner(team) !== "scheduler") {
    return { blocked: false };
  }
  const target = {
    specialistTeamId: team.id,
    dispatchKey: team.dispatchKey,
    workId: parseWorkIdFromDispatchKey(team.dispatchKey),
  };
  const pendingRows = listSpecialistSyncFailures(scope, { pending: true }, opts);
  for (const item of pendingRows) {
    if (
      item.op === "scheduler-outcome"
      && schedulerFailureMatchesTarget(item, target)
      && isPendingSchedulerFailOutcome(item)
    ) {
      if (allowRecordedFailForFailedClose && isFailAlreadyRecordedOnTeam(team, item)) continue;
      return { blocked: true, reason: "pending-fail" };
    }
  }
  const intentsRes = listPersistedSchedulerSyncIntents(scope, target, opts);
  if (!intentsRes.ok) {
    return { blocked: true, reason: "unreadable-state", code: intentsRes.code, error: intentsRes.error };
  }
  for (const item of intentsRes.items) {
    if (item.op === "scheduler-outcome" && isPendingSchedulerFailOutcome(item)) {
      if (allowRecordedFailForFailedClose && isFailAlreadyRecordedOnTeam(team, item)) continue;
      return { blocked: true, reason: "pending-fail" };
    }
  }
  return { blocked: false };
}

function schedulerFailureMatchesTarget(item, target = {}) {
  if (!item || (item.op !== "scheduler-spawn" && item.op !== "scheduler-outcome")) return false;
  const payload = item.payload && typeof item.payload === "object" ? item.payload : {};
  const itemTeamId = clean(payload.specialistTeamId || item.specialistTeamId);
  const itemKey = clean(payload.dispatchKey);
  const itemWorkId = clean(payload.workId);
  const targetTeamId = clean(target.specialistTeamId);
  const targetKey = clean(target.dispatchKey);
  const targetWorkId = clean(target.workId) || parseWorkIdFromDispatchKey(targetKey);
  if (targetTeamId && itemTeamId && itemTeamId === targetTeamId) return true;
  if (targetKey && itemKey && itemKey === targetKey) return true;
  if (targetWorkId && !itemKey && !itemTeamId && itemWorkId === targetWorkId) return true;
  return false;
}

function resolveSchedulerReplayTeam(scope, specialistTeamId, dispatchKey, opts) {
  const explicitId = clean(specialistTeamId) || null;
  const key = clean(dispatchKey) || null;
  if (key && !isValidSchedulerDispatchKey(key)) {
    return { status: "invalid", reason: `invalid scheduler dispatchKey "${key}"` };
  }
  if (!explicitId && !key) {
    return { status: "invalid", reason: "missing scheduler team identity (specialistTeamId or work: dispatchKey)" };
  }
  if (explicitId) {
    const byId = getSpecialistTeam(scope, explicitId, opts);
    if (!byId) {
      return { status: "missing", reason: `specialist team "${explicitId}" not found` };
    }
    if (classifySpecialistTeamOwner(byId) !== "scheduler") {
      return { status: "invalid", reason: `specialist team "${explicitId}" is not scheduler-owned` };
    }
    if (key && clean(byId.dispatchKey) !== key) {
      return { status: "invalid", reason: `specialist team "${explicitId}" dispatchKey mismatch` };
    }
    return { status: "found", team: byId };
  }
  const byKey = listSpecialistTeams(scope, {}, opts).find((t) => t.dispatchKey === key) ?? null;
  if (!byKey) {
    return { status: "not-found", team: null };
  }
  if (classifySpecialistTeamOwner(byKey) !== "scheduler") {
    return { status: "invalid", reason: `specialist team for "${key}" is not scheduler-owned` };
  }
  return { status: "found", team: byKey };
}

function schedulerReplayTeamKey(item) {
  const payload = item?.payload && typeof item.payload === "object" ? item.payload : {};
  const explicit = clean(payload.dispatchKey) || clean(payload.specialistTeamId || item?.specialistTeamId);
  if (explicit) return explicit;
  const workId = clean(payload.workId);
  return workId ? `work-id:${workId}` : "";
}

function schedulerReplayStepKey(item) {
  const payload = item?.payload && typeof item.payload === "object" ? item.payload : {};
  const member = payload.member && typeof payload.member === "object" ? payload.member : {};
  return clean(member.memberId || payload.stepId || payload.memberId || member.agentId || payload.agentId || item?.agentId) || "";
}

function schedulerReplayEventTsMs(item) {
  const payload = item?.payload && typeof item.payload === "object" ? item.payload : {};
  const outcomeInput = payload.outcomeInput && typeof payload.outcomeInput === "object" ? payload.outcomeInput : null;
  if (outcomeInput) {
    const outTs = extractReportTimestamp(outcomeInput);
    if (outTs.state === "valid") return outTs.ms;
  }
  return parseStrictTimestampMs(payload.ts) ?? parseStrictTimestampMs(item?.firstFailedAt);
}

function schedulerOutcomeClosePriority(item) {
  if (item?.op !== "scheduler-outcome") return 0;
  const payload = item?.payload && typeof item.payload === "object" ? item.payload : {};
  return Boolean(payload.closeInput) || payload.autoClose === true || clean(payload.outcome) === "passed" ? 1 : 0;
}

function orderPendingSyncFailuresForReplay(pending) {
  const schedIndices = [];
  for (let i = 0; i < pending.length; i += 1) {
    const op = pending[i]?.op;
    if (op === "scheduler-spawn" || op === "scheduler-outcome" || op === "close") {
      schedIndices.push(i);
    }
  }
  if (schedIndices.length <= 1) return pending;

  const minOutcomeTsByStep = new Map();
  for (const idx of schedIndices) {
    const item = pending[idx];
    if (item.op !== "scheduler-outcome") continue;
    const teamKey = schedulerReplayTeamKey(item);
    const stepKey = schedulerReplayStepKey(item);
    const tsMs = schedulerReplayEventTsMs(item);
    if (!teamKey || !stepKey || tsMs === null) continue;
    const k = `${teamKey}\0${stepKey}`;
    const prev = minOutcomeTsByStep.get(k);
    if (prev === undefined || tsMs < prev) minOutcomeTsByStep.set(k, tsMs);
  }

  const decorated = schedIndices.map((origIdx) => {
    const item = pending[origIdx];
    const opPriority = item.op === "scheduler-spawn" ? 0 : item.op === "scheduler-outcome" ? 1 : 2;
    const closePriority = item.op === "close" ? 2 : schedulerOutcomeClosePriority(item);
    let tsMs = item.op === "close" ? null : schedulerReplayEventTsMs(item);
    if (item.op === "scheduler-spawn") {
      const teamKey = schedulerReplayTeamKey(item);
      const stepKey = schedulerReplayStepKey(item);
      if (teamKey && stepKey) {
        const matchOut = minOutcomeTsByStep.get(`${teamKey}\0${stepKey}`);
        if (matchOut !== undefined) {
          tsMs = tsMs === null ? matchOut : Math.min(tsMs, matchOut);
        }
      }
    }
    return {
      item,
      origIdx,
      opPriority,
      closePriority,
      sortTs: tsMs === null ? Number.MAX_SAFE_INTEGER : tsMs,
    };
  });

  decorated.sort(
    (a, b) => (a.sortTs - b.sortTs)
      || (a.opPriority - b.opPriority)
      || (a.closePriority - b.closePriority)
      || (a.origIdx - b.origIdx),
  );

  const out = pending.slice();
  for (let i = 0; i < schedIndices.length; i += 1) {
    out[schedIndices[i]] = decorated[i].item;
  }
  return out;
}

function buildSchedulerReplayOutcome(payload, verified = null) {
  if (payload.outcomeInput && typeof payload.outcomeInput === "object") {
    const status = clean(payload.outcomeInput.status);
    if (!SPECIALIST_MEMBER_STATES.includes(status) || status === "running") {
      return null;
    }
    return {
      outcomeInput: payload.outcomeInput,
      autoClose: payload.autoClose === true,
      closeInput: payload.closeInput && typeof payload.closeInput === "object" ? payload.closeInput : null,
      archiveWorkers: payload.archiveWorkers,
    };
  }
  const rawOutcome = clean(payload.outcome);
  const agentLabel = clean(payload.agentId || verified?.attempt?.agentId) || "worker";
  const verifiedTip = verified?.attempt?.tip && SHA_RE.test(verified.attempt.tip) ? verified.attempt.tip : null;
  const verifiedVerdict = clean(verified?.attempt?.reviewLine) || null;
  if (rawOutcome === "written") {
    return {
      outcomeInput: {
        status: "done",
        ...(verifiedTip ? { sha: verifiedTip } : {}),
        summary: `Implement ${agentLabel} written${verifiedTip ? ` @ ${verifiedTip}` : ""}`,
      },
      autoClose: false,
      closeInput: null,
      archiveWorkers: undefined,
    };
  }
  if (rawOutcome === "passed") {
    return {
      outcomeInput: {
        status: "done",
        ...(verifiedTip ? { sha: verifiedTip } : {}),
        verdict: verifiedVerdict || "PASS",
        summary: `Review ${agentLabel} passed${verifiedTip ? ` @ ${verifiedTip}` : ""}`,
      },
      autoClose: true,
      closeInput: { outcome: "completed", reason: "review-passed" },
      archiveWorkers: undefined,
    };
  }
  if (rawOutcome === "failed" || rawOutcome === "unparseable") {
    const hitRetryCap = Boolean(verified?.hitRetryCap);
    return {
      outcomeInput: {
        status: "failed",
        ...(verifiedTip ? { sha: verifiedTip } : {}),
        verdict: verifiedVerdict || rawOutcome,
        summary: `Review ${agentLabel} ${rawOutcome}${verifiedTip ? ` @ ${verifiedTip}` : ""}`,
      },
      autoClose: false,
      closeInput: hitRetryCap ? { outcome: "failed", reason: "RETRY_CAP" } : null,
      archiveWorkers: hitRetryCap ? false : undefined,
    };
  }
  return null;
}

async function replaySchedulerSpawn(scope, item, opts) {
  const payload = item.payload && typeof item.payload === "object" ? item.payload : null;
  if (!payload) return { ok: false, error: new Error("scheduler-spawn missing payload") };

  const explicitTeamId = clean(payload.specialistTeamId || item.specialistTeamId) || null;
  let dispatchKey = clean(payload.dispatchKey) || null;
  if (dispatchKey && !isValidSchedulerDispatchKey(dispatchKey)) {
    return { ok: false, error: new Error(`invalid scheduler dispatchKey "${dispatchKey}"`) };
  }
  const rawMember = payload.member && typeof payload.member === "object" ? payload.member : null;
  const memberId = clean(rawMember?.memberId || payload.stepId);
  const agentId = clean(rawMember?.agentId || payload.agentId || item.agentId);
  let profile = clean(rawMember?.profile || payload.profile);
  let role = clean(rawMember?.role || (profile ? lower(profile) : ""));
  let title = clean(rawMember?.title || payload.title);
  let name = clean(payload.name);
  let goal = clean(payload.goal);
  let commitmentIds = Array.isArray(payload.commitmentIds) ? payload.commitmentIds : null;
  let verifiedAttemptTs = null;

  if (!memberId || !agentId) {
    return { ok: false, error: new Error("scheduler-spawn missing required member identity (stepId, agentId)") };
  }

  const needsPersistedVerification = !profile || !role || (!explicitTeamId && !dispatchKey) || (!name && !explicitTeamId);
  if (needsPersistedVerification) {
    const verified = lookupVerifiedSchedulerAttempt(
      scope,
      { workId: payload.workId, stepId: memberId, agentId, explicitTeamId, dispatchKey },
      opts,
    );
    if (verified.ok) {
      if (profile && verified.attempt.profile && profile !== verified.attempt.profile) {
        return { ok: false, error: new Error(`scheduler-spawn profile mismatch against persisted attempt "${memberId}"`) };
      }
      if (role && verified.attempt.role && lower(role) !== verified.attempt.role) {
        return { ok: false, error: new Error(`scheduler-spawn role mismatch against persisted attempt "${memberId}"`) };
      }
      if (!profile) profile = verified.attempt.profile;
      if (!role) role = verified.attempt.role;
      if (!dispatchKey) dispatchKey = verified.dispatchKey;
      if (!name) name = verified.name;
      if (!goal) goal = verified.goal;
      if (!commitmentIds) commitmentIds = verified.commitmentIds;
      if (!title && profile) {
        title = verified.branch ? `${profile} · ${verified.branch}` : `${profile} (${agentId})`;
      }
      verifiedAttemptTs = verified.attempt.ts;
    } else if (!profile || !role || (!explicitTeamId && !dispatchKey)) {
      return { ok: false, error: new Error(verified.reason) };
    }
  }

  if (!profile || !role) {
    return { ok: false, error: new Error("scheduler-spawn missing required member identity (stepId, agentId, profile)") };
  }
  if (!title) title = `${profile} (${agentId})`;

  const resolved = resolveSchedulerReplayTeam(scope, explicitTeamId, dispatchKey, opts);
  if (resolved.status === "invalid" || resolved.status === "missing") {
    return { ok: false, error: new Error(resolved.reason) };
  }

  const memberSpec = {
    memberId,
    role,
    profile,
    title,
    agentId,
  };

  const spawnTsMs = parseStrictTimestampMs(payload.ts)
    ?? parseStrictTimestampMs(verifiedAttemptTs)
    ?? parseStrictTimestampMs(item.firstFailedAt);
  const replayOpts = {
    ...opts,
    spawnWorker: undefined, // Never spawn a duplicate worker during replay.
    ...(spawnTsMs !== null ? { now: () => spawnTsMs } : {}),
  };

  if (resolved.status === "found") {
    const team = resolved.team;
    const existingMember = team.members.find((m) => m.memberId === memberId || (agentId && m.agentId === agentId));
    if (existingMember) {
      if (existingMember.memberId !== memberId || (existingMember.agentId && existingMember.agentId !== agentId)) {
        return { ok: false, error: new Error(`scheduler-spawn member identity conflict on team "${team.id}"`) };
      }
      return { ok: true };
    }
    if (team.state === "closed") {
      const closedMs = parseStrictTimestampMs(team.closedAt);
      const isPostClosureLate = spawnTsMs !== null && closedMs !== null && spawnTsMs > closedMs;
      if (!isPostClosureLate) {
        return {
          ok: false,
          error: new Error(`scheduler-spawn earlier member "${memberId}" missing from closed team "${team.id}"`),
        };
      }
      // Stale terminal protection: never mutate or reopen an already-closed scheduler team.
      return { ok: true, staleTerminal: true };
    }
    await addSpecialistMember(scope, team.id, memberSpec, replayOpts);
    return { ok: true };
  }

  const finalName = name || clean(payload.workId);
  if (!finalName) {
    return { ok: false, error: new Error("scheduler-spawn missing team name for initial team creation") };
  }
  const opened = await dispatchSpecialistTeam(
    scope,
    {
      name: finalName,
      goal,
      dispatchKey,
      commitmentIds: commitmentIds ?? [],
      members: [memberSpec],
    },
    replayOpts,
  );
  if (!opened.created) {
    const team = opened.team;
    const existingMember = team.members.find((m) => m.memberId === memberId || (agentId && m.agentId === agentId));
    if (existingMember) {
      if (existingMember.memberId !== memberId || (existingMember.agentId && existingMember.agentId !== agentId)) {
        return { ok: false, error: new Error(`scheduler-spawn member identity conflict on team "${team.id}"`) };
      }
      return { ok: true };
    }
    if (team.state === "closed") {
      const closedMs = parseStrictTimestampMs(team.closedAt);
      const isPostClosureLate = spawnTsMs !== null && closedMs !== null && spawnTsMs > closedMs;
      if (!isPostClosureLate) {
        return {
          ok: false,
          error: new Error(`scheduler-spawn earlier member "${memberId}" missing from closed team "${team.id}"`),
        };
      }
      return { ok: true, staleTerminal: true };
    }
    await addSpecialistMember(scope, team.id, memberSpec, replayOpts);
  }
  return { ok: true };
}

async function replaySchedulerOutcome(scope, item, opts) {
  const payload = item.payload && typeof item.payload === "object" ? item.payload : null;
  if (!payload) return { ok: false, error: new Error("scheduler-outcome missing payload") };

  const explicitTeamId = clean(payload.specialistTeamId || item.specialistTeamId) || null;
  let dispatchKey = clean(payload.dispatchKey) || null;
  if (dispatchKey && !isValidSchedulerDispatchKey(dispatchKey)) {
    return { ok: false, error: new Error(`invalid scheduler dispatchKey "${dispatchKey}"`) };
  }
  let stepId = clean(payload.stepId || payload.memberId) || null;
  let agentId = clean(payload.agentId || item.agentId) || null;
  if (!stepId && !agentId) {
    return { ok: false, error: new Error("scheduler-outcome missing member identity (stepId/agentId)") };
  }

  let verified = null;
  if (!explicitTeamId && !dispatchKey) {
    verified = lookupVerifiedSchedulerAttempt(
      scope,
      {
        workId: payload.workId,
        stepId,
        agentId,
        explicitTeamId,
        dispatchKey,
        expectedOutcome: payload.outcome,
      },
      opts,
    );
    if (!verified.ok) {
      return { ok: false, error: new Error(verified.reason) };
    }
    dispatchKey = verified.dispatchKey;
    if (!stepId) stepId = verified.attempt.id;
    if (!agentId) agentId = verified.attempt.agentId;
  }

  const spec = buildSchedulerReplayOutcome(payload, verified);
  if (!spec) {
    return { ok: false, error: new Error("scheduler-outcome missing valid outcomeInput") };
  }

  const resolved = resolveSchedulerReplayTeam(scope, explicitTeamId, dispatchKey, opts);
  if (resolved.status !== "found") {
    return { ok: false, error: new Error(resolved.reason || `scheduler team not found for dispatchKey "${dispatchKey || "-"}"`) };
  }

  const team = resolved.team;
  const outcomeInput = spec.outcomeInput;
  const hasOwnTs = ["ts", "reportedAt", "completedAt", "timestamp"].some(
    (k) => k in outcomeInput && outcomeInput[k] !== undefined && outcomeInput[k] !== null,
  );
  const replayReport = hasOwnTs
    ? outcomeInput
    : { ...outcomeInput, ts: payload.ts ?? item.firstFailedAt };
  const replayTs = extractReportTimestamp(replayReport);

  if (team.state === "closed") {
    if (clean(outcomeInput.status) === "failed") {
      const closedMs = parseStrictTimestampMs(team.closedAt);
      const isPostClosureLate = replayTs.state === "valid" && closedMs !== null && replayTs.ms > closedMs;
      if (!isPostClosureLate) {
        const memberRef = stepId || agentId;
        const existingMember = findMember(team, memberRef);
        const alreadyRecordedFail = Boolean(
          existingMember
          && existingMember.status === "failed"
          && (!stepId || existingMember.memberId === stepId)
          && (!agentId || !existingMember.agentId || existingMember.agentId === agentId),
        );
        if (!alreadyRecordedFail) {
          return {
            ok: false,
            error: new Error(`scheduler-outcome earlier FAIL for "${memberRef}" not recorded in closed team "${team.id}"`),
          };
        }
      }
    }
    // Stale terminal protection: never mutate or reopen an already-closed scheduler team.
    return { ok: true, staleTerminal: true };
  }

  const memberRef = stepId || agentId;
  const targetMember = findMember(team, memberRef);
  if (!targetMember) {
    return { ok: false, error: new Error(`member "${memberRef}" not found in scheduler team "${team.id}"`) };
  }
  if (stepId && targetMember.memberId !== stepId) {
    return { ok: false, error: new Error(`scheduler-outcome stepId mismatch on team "${team.id}"`) };
  }
  if (agentId && targetMember.agentId && targetMember.agentId !== agentId) {
    return { ok: false, error: new Error(`scheduler-outcome agentId mismatch on team "${team.id}"`) };
  }

  if (!isFreshOutcomeReplay(targetMember, replayReport)) {
    const existingCompletedMs = parseStrictTimestampMs(targetMember.completedAt);
    const sameExactOutcomeNeedsClose = Boolean(spec.closeInput)
      && team.state === "open"
      && targetMember.status === clean(outcomeInput.status)
      && replayTs.state === "valid"
      && existingCompletedMs !== null
      && replayTs.ms === existingCompletedMs;
    if (sameExactOutcomeNeedsClose) {
      await closeSpecialistTeam(
        scope,
        team.id,
        spec.closeInput,
        spec.archiveWorkers !== undefined
          ? { ...opts, archiveWorkers: spec.archiveWorkers, _skipSchedulerFlush: true }
          : { ...opts, _skipSchedulerFlush: true },
      );
      return { ok: true };
    }
    return { ok: true, staleTerminal: true };
  }

  let replayOutcomeInput = outcomeInput;
  if (!hasOwnTs && replayTs.state === "valid") {
    replayOutcomeInput = {
      ...outcomeInput,
      ts: new Date(replayTs.ms).toISOString(),
    };
  }

  const rec = await recordSpecialistMemberOutcome(
    scope,
    team.id,
    targetMember.memberId,
    replayOutcomeInput,
    { ...opts, autoClose: spec.autoClose },
  );
  if (!rec.stale && spec.closeInput && !rec.autoClosed && rec.team.state !== "closed") {
    await closeSpecialistTeam(
      scope,
      team.id,
      spec.closeInput,
      spec.archiveWorkers !== undefined
        ? { ...opts, archiveWorkers: spec.archiveWorkers, _skipSchedulerFlush: true }
        : { ...opts, _skipSchedulerFlush: true },
    );
  }
  return { ok: true };
}

/**
 * Flush pending scheduler-spawn and scheduler-outcome sync failures for a single scheduler
 * team/dispatch before recording a subsequent spawn, outcome, or team closure so earlier
 * journaled history (especially earlier FAIL outcomes) is preserved in causal order.
 */
export async function flushPendingSchedulerSyncFailures(scope, target = {}, opts = {}) {
  const { teamId, laneId } = resolveScope(scope, opts);
  const pendingFromRecovery = listSpecialistSyncFailures(scope, { pending: true }, opts).filter((item) =>
    schedulerFailureMatchesTarget(item, target),
  );
  const seenDedupe = new Set(pendingFromRecovery.map((item) => clean(item.dedupeKey)).filter(Boolean));
  const intentsRes = listPersistedSchedulerSyncIntents(scope, target, opts);
  const schedulerIntentError = intentsRes.ok
    ? null
    : { code: intentsRes.code, error: intentsRes.error };
  const pendingFromState = intentsRes.ok
    ? intentsRes.items.filter((item) => !item.dedupeKey || !seenDedupe.has(item.dedupeKey))
    : [];
  const matching = orderPendingSyncFailuresForReplay([
    ...pendingFromRecovery,
    ...pendingFromState,
  ]);
  if (!matching.length) {
    return { recovered: [], stillPending: [], schedulerIntentError };
  }

  const recoveryFile = specialistTeamsRecoveryPath(scope, opts);
  const ts = nowIso(opts);
  const recovered = [];
  const stillPending = [];

  for (const item of matching) {
    let ok = false;
    let lastErr = null;
    try {
      const res = item.op === "scheduler-spawn"
        ? await replaySchedulerSpawn(scope, item, opts)
        : await replaySchedulerOutcome(scope, item, opts);
      if (res.ok) ok = true;
      else lastErr = res.error ?? new Error(`${item.op} replay unresolved`);
    } catch (err) {
      lastErr = err;
    }

    if (item.fromSchedulerState) {
      if (ok) {
        recovered.push(clone({ ...item, status: "recovered", recoveredAt: ts }));
      } else {
        const recorded = await recordSpecialistSyncFailure(
          scope,
          {
            op: item.op,
            dedupeKey: item.dedupeKey,
            specialistTeamId: item.specialistTeamId,
            agentId: item.agentId,
            error: clean(lastErr?.message ?? String(lastErr ?? "scheduler intent replay failed")),
            code: lastErr?.code,
            payload: item.payload,
          },
          opts,
        );
        stillPending.push(clone(recorded));
      }
    } else {
      await withFileLock(recoveryFile, () => {
        const store = readRecoveryRaw(recoveryFile, teamId, laneId);
        const row = store.failures.find((f) => f.id === item.id);
        if (!row || row.status === "recovered") return;
        if (ok) {
          row.status = "recovered";
          row.recoveredAt = ts;
          recovered.push(clone(row));
        } else {
          row.attempts = (row.attempts || 1) + 1;
          row.lastFailedAt = ts;
          if (lastErr) row.error = clean(lastErr?.message ?? String(lastErr)).slice(0, MAX_SUMMARY_LEN);
          stillPending.push(clone(row));
        }
        writeStoreAtomic(recoveryFile, store);
      });
    }

    if (ok && typeof opts.appendLog === "function") {
      try {
        await opts.appendLog({
          ts,
          team: teamId,
          lane: laneId,
          type: "metric",
          specialistTeamId: item.specialistTeamId,
          refs: [item.agentId, item.specialistTeamId].filter(Boolean),
          text: `specialist-team-sync-recovered: op=${item.op} id=${item.id} team=${item.specialistTeamId || "-"} agent=${item.agentId || "-"}`,
        });
      } catch {
        /* best effort */
      }
    }
  }

  return { recovered, stillPending, schedulerIntentError };
}

/**
 * Restart & failure recovery for a One Chat scope:
 * 1. Replays pending durable recovery entries (chat-spawn, chat-outcome, scheduler-spawn, scheduler-outcome, close, archive, history-log).
 * 2. Reconciles any still-open chat-owned specialist teams against current agent snapshots (e.g. a worker
 *    that finished, errored, or was archived while the server was restarting) and auto-closes completed teams,
 *    skipping scheduler-owned, mixed-ownership, and unknown-ownership teams.
 */
export async function reconcileSpecialistTeams(scope, opts = {}) {
  const { teamId, laneId } = resolveScope(scope, opts);
  const recoveryFile = specialistTeamsRecoveryPath(scope, opts);
  const storeFile = specialistTeamsStorePath(scope, opts);
  const ts = nowIso(opts);
  const recovered = [];
  const stillPending = [];
  const reconciled = [];

  // 1. Replay pending durable sync failures (plus any persisted scheduler sync intents).
  const pendingFromRecovery = listSpecialistSyncFailures(scope, { pending: true }, opts);
  const seenDedupe = new Set(pendingFromRecovery.map((item) => clean(item.dedupeKey)).filter(Boolean));
  const intentsRes = listPersistedSchedulerSyncIntents(scope, null, { ...opts, includeClose: true });
  const schedulerIntentError = intentsRes.ok
    ? null
    : { code: intentsRes.code, error: intentsRes.error };
  const pendingFromState = intentsRes.ok
    ? intentsRes.items.filter((item) => !item.dedupeKey || !seenDedupe.has(item.dedupeKey))
    : [];
  const pending = orderPendingSyncFailuresForReplay([
    ...pendingFromRecovery,
    ...pendingFromState,
  ]);
  for (const item of pending) {
    if (!item.fromSchedulerState) {
      const currentPending = listSpecialistSyncFailures(scope, { pending: true }, opts);
      if (!currentPending.some((f) => f.id === item.id)) continue;
    }
    let ok = false;
    let lastErr = null;
    try {
      if (item.op === "chat-spawn" && item.payload?.agentId) {
        const res = await recordChatDelegationSpawn(scope, item.payload, { ...opts, appendLog: opts.appendLog });
        if (!res.error) ok = true;
        else lastErr = res.error;
      } else if (item.op === "scheduler-spawn") {
        const res = await replaySchedulerSpawn(scope, item, opts);
        if (res.ok) ok = true;
        else lastErr = res.error ?? new Error("scheduler-spawn replay unresolved");
      } else if (item.op === "scheduler-outcome") {
        const res = await replaySchedulerOutcome(scope, item, opts);
        if (res.ok) ok = true;
        else lastErr = res.error ?? new Error("scheduler-outcome replay unresolved");
      } else if (item.op === "chat-outcome" && item.payload?.agentId) {
        const rawOutcomeInput = item.payload.outcomeInput;
        if (!rawOutcomeInput || typeof rawOutcomeInput !== "object" || Array.isArray(rawOutcomeInput)) {
          lastErr = new SpecialistTeamError(
            "malformed chat-outcome recovery payload: missing outcomeInput",
            SPECIALIST_TEAM_ERROR_CODES.INVALID,
            400,
          );
        } else {
          const outcomeStatus = clean(rawOutcomeInput.status);
          if (!SPECIALIST_MEMBER_STATES.includes(outcomeStatus) || outcomeStatus === "running") {
            lastErr = new SpecialistTeamError(
              `malformed chat-outcome recovery payload: invalid status "${outcomeStatus}"`,
              SPECIALIST_TEAM_ERROR_CODES.INVALID,
              400,
            );
          } else {
            const targetTeamId = item.payload.specialistTeamId || item.specialistTeamId || null;
            const targetTeam = (targetTeamId ? getSpecialistTeam(scope, targetTeamId, opts) : null)
              ?? findOpenSpecialistTeamForAgent(scope, item.payload.agentId, opts);
            const targetMember = targetTeam && targetTeam.state === "open"
              ? findMember(targetTeam, item.payload.agentId)
              : null;
            let replayOutcomeInput = rawOutcomeInput;
            let agentLookupFailed = false;
            if (targetMember) {
              let agentSnap = null;
              if (typeof opts.getAgent === "function") {
                try {
                  agentSnap = await opts.getAgent(item.payload.agentId);
                  if (agentSnap === undefined || isUnresolvedAgentSnapshot(agentSnap) || isPromptEvidenceUnavailable(agentSnap)) {
                    agentLookupFailed = true;
                    lastErr = new Error(
                      isPromptEvidenceUnavailable(agentSnap)
                        ? `unavailable prompt log evidence for ${item.payload.agentId}`
                        : `unresolved agent snapshot for ${item.payload.agentId}`,
                    );
                  }
                } catch (err) {
                  agentLookupFailed = true;
                  lastErr = err;
                }
              }
              if (!agentLookupFailed) {
                const hasOwnTs = ["ts", "reportedAt", "completedAt", "timestamp"].some(
                  (k) => k in rawOutcomeInput && rawOutcomeInput[k] !== undefined && rawOutcomeInput[k] !== null,
                );
                const replayReport = hasOwnTs
                  ? rawOutcomeInput
                  : { ...rawOutcomeInput, ts: item.payload.ts ?? item.firstFailedAt };
                const fresh = outcomeStatus === "done"
                  ? isFreshDoneReplay(targetMember, replayReport, agentSnap)
                  : isFreshOutcomeReplay(targetMember, replayReport, agentSnap);
                if (!fresh) {
                  ok = true;
                } else {
                  const replayTs = extractReportTimestamp(replayReport);
                  if (!hasOwnTs && replayTs.state === "valid") {
                    replayOutcomeInput = {
                      ...rawOutcomeInput,
                      ts: new Date(replayTs.ms).toISOString(),
                    };
                  }
                }
              }
            }
            if (!ok && !agentLookupFailed) {
              const res = await recordChatDelegationOutcome(
                scope,
                item.payload.agentId,
                replayOutcomeInput,
                { ...opts, specialistTeamId: targetTeamId },
              );
              if (!res.error) ok = true;
              else lastErr = res.error;
            }
          }
        }
      } else if (item.op === "close") {
        const closePayload = item.payload && typeof item.payload === "object" ? item.payload : {};
        const explicitTeamId = clean(item.specialistTeamId || closePayload.specialistTeamId) || null;
        const closeDispatchKey = clean(closePayload.dispatchKey) || null;
        const closeOpts = closePayload.archiveWorkers !== undefined
          ? { ...opts, archiveWorkers: closePayload.archiveWorkers }
          : opts;
        if (explicitTeamId) {
          await closeSpecialistTeam(scope, explicitTeamId, closePayload.closeInput ?? { outcome: "cancelled" }, closeOpts);
          ok = true;
        } else if (closeDispatchKey) {
          const resolved = resolveSchedulerReplayTeam(scope, null, closeDispatchKey, opts);
          if (resolved.status === "found") {
            await closeSpecialistTeam(scope, resolved.team.id, closePayload.closeInput ?? { outcome: "cancelled" }, closeOpts);
            ok = true;
          } else if (resolved.status === "not-found") {
            const closeTarget = {
              dispatchKey: closeDispatchKey,
              workId: clean(closePayload.workId) || parseWorkIdFromDispatchKey(closeDispatchKey),
            };
            const hasPendingRecoverySpawn = listSpecialistSyncFailures(scope, { pending: true }, opts).some(
              (f) => f.id !== item.id
                && (f.op === "scheduler-spawn" || f.op === "scheduler-outcome")
                && schedulerFailureMatchesTarget(f, closeTarget),
            );
            const stateIntents = listPersistedSchedulerSyncIntents(scope, closeTarget, opts);
            const hasPendingStateSpawn = !stateIntents.ok || stateIntents.items.some(
              (f) => f.op === "scheduler-spawn" || f.op === "scheduler-outcome",
            );
            if (hasPendingRecoverySpawn || hasPendingStateSpawn) {
              lastErr = new Error(
                !stateIntents.ok
                  ? `cannot settle close for "${closeDispatchKey}": ${stateIntents.error}`
                  : `scheduler team not found yet for dispatchKey "${closeDispatchKey}"`,
              );
            } else {
              ok = true;
            }
          } else {
            lastErr = new Error(resolved.reason || `invalid close dispatchKey "${closeDispatchKey}"`);
          }
        } else {
          lastErr = new Error("close recovery entry missing specialistTeamId and dispatchKey");
        }
      } else if (item.op === "archive" && item.agentId && typeof opts.archiveAgent === "function") {
        const res = await opts.archiveAgent(item.agentId, {
          specialistTeamId: item.specialistTeamId,
          teamId,
          laneId,
          autoArchived: true,
          recovery: true,
        });
        const guardedSkip = res === false || (res && typeof res === "object" && res.archived === false);
        const alreadyArchived = Boolean(res && typeof res === "object" && res.reason === "already-archived");
        if ((!guardedSkip || alreadyArchived) && item.specialistTeamId) {
          await withFileLock(storeFile, () => {
            const store = readStoreRaw(storeFile, teamId, laneId);
            const team = store.teams.find((t) => t.id === item.specialistTeamId);
            if (!team) return;
            for (const m of team.members) {
              if (m.agentId === item.agentId && !m.archivedAt) m.archivedAt = ts;
            }
            if (Array.isArray(team.archiveErrors)) {
              team.archiveErrors = team.archiveErrors.filter((e) => e.agentId !== item.agentId);
              if (!team.archiveErrors.length) delete team.archiveErrors;
            }
            team.updatedAt = ts;
            writeStoreAtomic(storeFile, store);
          });
        }
        if (!guardedSkip || alreadyArchived) ok = true;
      } else if (item.op === "history-log" && typeof opts.appendLog === "function" && item.payload?.text) {
        await opts.appendLog({
          ts,
          team: teamId,
          lane: laneId,
          type: item.payload.type || "done",
          specialistTeamId: item.specialistTeamId,
          refs: [item.agentId, item.specialistTeamId].filter(Boolean),
          text: item.payload.text,
        });
        ok = true;
      }
    } catch (err) {
      lastErr = err;
    }

    if (item.fromSchedulerState) {
      if (ok) {
        recovered.push(clone({ ...item, status: "recovered", recoveredAt: ts }));
      } else {
        const recorded = await recordSpecialistSyncFailure(
          scope,
          {
            op: item.op,
            dedupeKey: item.dedupeKey,
            specialistTeamId: item.specialistTeamId,
            agentId: item.agentId,
            error: clean(lastErr?.message ?? String(lastErr ?? "scheduler intent replay failed")),
            code: lastErr?.code,
            payload: item.payload,
          },
          opts,
        );
        stillPending.push(clone(recorded));
      }
    } else {
      await withFileLock(recoveryFile, () => {
        const store = readRecoveryRaw(recoveryFile, teamId, laneId);
        const row = store.failures.find((f) => f.id === item.id);
        if (!row || row.status === "recovered") return;
        if (ok) {
          row.status = "recovered";
          row.recoveredAt = ts;
          recovered.push(clone(row));
        } else {
          row.attempts = (row.attempts || 1) + 1;
          row.lastFailedAt = ts;
          if (lastErr) row.error = clean(lastErr?.message ?? String(lastErr)).slice(0, MAX_SUMMARY_LEN);
          stillPending.push(clone(row));
        }
        writeStoreAtomic(recoveryFile, store);
      });
    }

    if (ok && typeof opts.appendLog === "function") {
      try {
        await opts.appendLog({
          ts,
          team: teamId,
          lane: laneId,
          type: "metric",
          specialistTeamId: item.specialistTeamId,
          refs: [item.agentId, item.specialistTeamId].filter(Boolean),
          text: `specialist-team-sync-recovered: op=${item.op} id=${item.id} team=${item.specialistTeamId || "-"} agent=${item.agentId || "-"}`,
        });
      } catch {
        /* best effort */
      }
    }
  }

  // 2. Reconcile open chat-owned teams against authoritative completion reports and agent snapshots.
  //    Never infer success ("done") from idle, closed, or archived status without an authoritative done report.
  //    Never settle active resumable failed/cancelled workers; settle only when non-done members are unattended/final
  //    (archived, abandoned, or missing after already reaching a terminal state).
  //    Skip scheduler-owned ("work:..."), mixed-ownership, and unknown-ownership teams so boot reconcile
  //    never closes or archives them ahead of the scheduler.
  if (typeof opts.getDoneReport === "function" || typeof opts.getAgent === "function") {
    const openTeams = listSpecialistTeams(scope, { open: true }, opts);
    for (const team of openTeams) {
      const inspection = await inspectTeamForBootReconcile(team, opts);
      if (!inspection.eligible) continue;
      for (const m of team.members) {
        if (!m.agentId || m.final === true) continue;

        const cachedSnap = inspection.snapshots.get(m.agentId);
        const agent = cachedSnap ? cachedSnap.agent : null;
        const agentLookupSucceeded = Boolean(cachedSnap?.ok);
        if (m.status === "done") {
          const reworkCheck = agentLookupSucceeded ? checkDoneMemberReworkBlock(m, agent) : { blocked: false };
          if (!reworkCheck.blocked) continue;
        }

        let report = null;
        if (typeof opts.getDoneReport === "function") {
          try {
            report = await opts.getDoneReport(m.agentId, { teamId, laneId, team, member: m });
          } catch {
            report = null;
          }
        }
        if (isPromptEvidenceUnavailable(agent)) continue;

        if (report && report.status === "done" && isFreshDoneReplay(m, report, agent)) {
          const reportTs = extractReportTimestamp(report);
          const res = await recordChatDelegationOutcome(
            scope,
            m.agentId,
            {
              status: "done",
              summary: clean(report.summary || "reconciled completed worker"),
              ...(report.sha ? { sha: report.sha } : {}),
              ...(report.verdict ? { verdict: report.verdict } : {}),
              ...(reportTs.state === "valid" ? { ts: new Date(reportTs.ms).toISOString() } : {}),
            },
            { ...opts, specialistTeamId: team.id },
          );
          if (res?.team) {
            reconciled.push({ teamId: team.id, agentId: m.agentId, status: "done", autoClosed: Boolean(res.autoClosed) });
          }
          continue;
        }

        if (report && report.status === "failed" && isFreshOutcomeReplay(m, report, agent)) {
          const reportTs = extractReportTimestamp(report);
          const st = agent ? lower(agent.status) : "";
          const unattendedFinal = agentLookupSucceeded && (!agent || Boolean(agent.archivedAt) || st === "abandoned");
          const res = await recordChatDelegationOutcome(
            scope,
            m.agentId,
            {
              status: "failed",
              summary: clean(report.summary || "worker reported failure"),
              ...(report.sha ? { sha: report.sha } : {}),
              ...(report.verdict ? { verdict: report.verdict } : {}),
              ...(unattendedFinal ? { final: true } : {}),
              ...(reportTs.state === "valid" ? { ts: new Date(reportTs.ms).toISOString() } : {}),
            },
            { ...opts, specialistTeamId: team.id },
          );
          if (res?.team) {
            reconciled.push({ teamId: team.id, agentId: m.agentId, status: "failed", autoClosed: Boolean(res.autoClosed) });
          }
          continue;
        }

        if (!agentLookupSucceeded) continue;
        if (!agent) {
          // Do not cancel a running/blocked worker on a null lookup (transient runner unavailability).
          // Only settle members that were already recorded failed/cancelled and are now absent from the runner.
          if (m.status === "failed" || m.status === "cancelled") {
            const res = await recordChatDelegationOutcome(
              scope,
              m.agentId,
              {
                status: m.status,
                summary: clean(m.summary || `agent missing after ${m.status}`),
                final: true,
              },
              { ...opts, specialistTeamId: team.id },
            );
            if (res?.team) reconciled.push({ teamId: team.id, agentId: m.agentId, status: m.status, autoClosed: Boolean(res.autoClosed) });
          }
          continue;
        }
        const st = lower(agent.status);
        const archived = Boolean(agent.archivedAt);
        const abandoned = st === "abandoned";
        const failed = st === "error" || st === "failed";
        const cancelled = st === "cancelled" || st === "canceled";
        if (abandoned) {
          const res = await recordChatDelegationOutcome(
            scope,
            m.agentId,
            { status: "failed", summary: clean(agent.lastError || "agent abandoned before restart"), final: true },
            { ...opts, specialistTeamId: team.id },
          );
          if (res?.team) reconciled.push({ teamId: team.id, agentId: m.agentId, status: "failed", autoClosed: Boolean(res.autoClosed) });
        } else if (archived) {
          // An archived worker without an authoritative done report cannot be marked "done" (success).
          // Preserve a prior failed status if the worker failed before being archived.
          const archivedStatus = m.status === "failed" || failed ? "failed" : "cancelled";
          const res = await recordChatDelegationOutcome(
            scope,
            m.agentId,
            {
              status: archivedStatus,
              summary: archivedStatus === "failed"
                ? clean(agent.lastError || m.summary || "reconciled archived failed worker")
                : "reconciled archived worker without done report",
              final: true,
            },
            { ...opts, specialistTeamId: team.id },
          );
          if (res?.team) reconciled.push({ teamId: team.id, agentId: m.agentId, status: archivedStatus, autoClosed: Boolean(res.autoClosed) });
        } else if (failed) {
          // Live unarchived worker remains resumable: record failed without settling the team.
          const res = await recordChatDelegationOutcome(
            scope,
            m.agentId,
            { status: "failed", summary: clean(agent.lastError || "agent failed before restart") },
            { ...opts, specialistTeamId: team.id },
          );
          if (res?.team) reconciled.push({ teamId: team.id, agentId: m.agentId, status: "failed", autoClosed: Boolean(res.autoClosed) });
        } else if (cancelled) {
          // Live unarchived worker remains resumable: record cancelled without settling the team.
          const res = await recordChatDelegationOutcome(
            scope,
            m.agentId,
            { status: "cancelled", summary: "agent cancelled before restart" },
            { ...opts, specialistTeamId: team.id },
          );
          if (res?.team) reconciled.push({ teamId: team.id, agentId: m.agentId, status: "cancelled", autoClosed: Boolean(res.autoClosed) });
        }
      }
      // Settle any still-open team whose active members are all settled (done, or unattended final failed/cancelled).
      const latest = getSpecialistTeam(scope, team.id, opts);
      if (latest && latest.state === "open") {
        const settled = terminalTeamOutcome(latest);
        const reworkBlock = settled ? await checkActiveDoneMembersForClosure(latest, opts) : { blocked: false };
        if (settled && !reworkBlock.blocked) {
          const closed = await closeSpecialistTeam(
            scope,
            latest.id,
            { outcome: settled.outcome, reason: settled.closeReason },
            {
              ...opts,
              archiveWorkers: settled.outcome === "failed" ? opts.archiveWorkers === true : opts.archiveWorkers !== false,
              onlyDoneMembers: true,
            },
          );
          if (closed?.closed) {
            reconciled.push({ teamId: latest.id, agentId: null, status: settled.outcome, autoClosed: true });
          }
        }
      }
    }
  }

  return { recovered, stillPending, reconciled, schedulerIntentError };
}
