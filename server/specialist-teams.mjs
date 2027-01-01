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
import { vibesquadHome } from "./teams-file.mjs";

export const SPECIALIST_TEAM_SCHEMA_VERSION = 1;
export const SPECIALIST_TEAM_STATES = Object.freeze(["open", "closed"]);
export const SPECIALIST_TEAM_OUTCOMES = Object.freeze(["completed", "failed", "cancelled"]);
export const SPECIALIST_MEMBER_STATES = Object.freeze(["running", "done", "failed", "blocked", "cancelled"]);
export const SPECIALIST_TEAM_ID_RE = /^stm_[0-9a-z]+_[0-9a-f]{6}$/;

const SCOPE_PART_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SHA_RE = /^[0-9a-f]{7,40}$/i;
const MAX_NAME_LEN = 120;
const MAX_SUMMARY_LEN = 500;
const MAX_MEMBERS = 16;

export const SPECIALIST_TEAM_ERROR_CODES = Object.freeze({
  INVALID: "SPECIALIST_TEAM_INVALID",
  NOT_FOUND: "SPECIALIST_TEAM_NOT_FOUND",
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
  return {
    memberId,
    role: role.slice(0, 64),
    profile: profile.slice(0, 80),
    title: title.slice(0, MAX_NAME_LEN),
    prompt,
    agentId,
  };
}

function findMember(team, memberRef) {
  const ref = clean(memberRef);
  if (!ref) return null;
  return team.members.find((m) => m.memberId === ref || (m.agentId && m.agentId === ref)) ?? null;
}

function allMembersDone(team) {
  return Array.isArray(team.members) && team.members.length > 0 && team.members.every((m) => m.status === "done");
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
  const archiveAgent = typeof opts.archiveAgent === "function" ? opts.archiveAgent : null;
  const archived = [];
  const errors = [];
  if (!archiveAgent) return { archived, errors };
  for (const m of team.members) {
    if (!m.agentId || m.archivedAt) continue;
    try {
      await archiveAgent(m.agentId, { specialistTeamId: team.id, teamId: team.teamId, laneId: team.laneId, autoArchived: true });
      archived.push(m.agentId);
    } catch (err) {
      errors.push({ agentId: m.agentId, error: String(err?.message ?? err) });
    }
  }
  return { archived, errors };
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

  const file = specialistTeamsStorePath(scope, opts);
  const ts = nowIso(opts);
  let shouldAutoClose = false;
  let alreadyClosed = false;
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

    member.status = status;
    if (summary !== undefined) member.summary = summary;
    if (sha) member.sha = sha;
    if (verdict !== undefined) member.verdict = verdict;
    if (refs !== undefined) member.refs = refs;
    if (!member.completedAt) member.completedAt = ts;
    team.updatedAt = ts;

    if (opts.autoClose !== false && allMembersDone(team)) {
      team.state = "closed";
      team.outcome = "completed";
      team.closeReason = "all-members-done";
      team.closedAt = ts;
      team.summary = buildCloseSummary(team, "completed", null);
      shouldAutoClose = true;
    }

    writeStoreAtomic(file, store);
    snapshot = clone(team);
  });

  if (alreadyClosed) {
    return { team: snapshot, autoClosed: false, archivedAgents: [], archiveErrors: [] };
  }

  let archivedAgents = [];
  let archiveErrors = [];
  if (shouldAutoClose) {
    const arch = await archiveTeamWorkers(snapshot, opts);
    archivedAgents = arch.archived;
    archiveErrors = arch.errors;
    if (archivedAgents.length) {
      const archivedSet = new Set(archivedAgents);
      await withFileLock(file, () => {
        const store = readStoreRaw(file, teamId, laneId);
        const team = store.teams.find((t) => t.id === id);
        if (!team) return;
        for (const m of team.members) {
          if (m.agentId && archivedSet.has(m.agentId) && !m.archivedAt) m.archivedAt = ts;
        }
        team.updatedAt = ts;
        writeStoreAtomic(file, store);
        snapshot = clone(team);
      });
    }
    await emitHistoryLog(opts, {
      ts,
      team: teamId,
      lane: laneId,
      type: "done",
      specialistTeamId: snapshot.id,
      name: snapshot.name,
      outcome: snapshot.outcome,
      commitmentIds: [...snapshot.commitmentIds],
      refs: snapshot.members.map((m) => m.agentId).filter(Boolean),
      shas: snapshot.members.map((m) => m.sha).filter(Boolean),
      text: snapshot.summary,
    });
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

  const arch = await archiveTeamWorkers(snapshot, opts);
  if (arch.archived.length) {
    const archivedSet = new Set(arch.archived);
    await withFileLock(file, () => {
      const store = readStoreRaw(file, teamId, laneId);
      const team = store.teams.find((t) => t.id === id);
      if (!team) return;
      for (const m of team.members) {
        if (m.agentId && archivedSet.has(m.agentId) && !m.archivedAt) m.archivedAt = ts;
      }
      team.updatedAt = ts;
      writeStoreAtomic(file, store);
      snapshot = clone(team);
    });
  }

  await emitHistoryLog(opts, {
    ts,
    team: teamId,
    lane: laneId,
    type: outcome === "completed" ? "done" : "decision",
    specialistTeamId: snapshot.id,
    name: snapshot.name,
    outcome: snapshot.outcome,
    commitmentIds: [...snapshot.commitmentIds],
    refs: snapshot.members.map((m) => m.agentId).filter(Boolean),
    shas: snapshot.members.map((m) => m.sha).filter(Boolean),
    text: snapshot.summary,
  });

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
