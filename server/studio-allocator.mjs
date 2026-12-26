import { studioSpendCapReached as overBudget, studioMaxTier, studioTierExceeded, SPEND_DIMENSIONS as dimensions } from "./credit-guard.mjs";
import { TIERS } from "./provider-registry.mjs";
import { randomUUID } from "node:crypto";
import { directionOf, laneControllerOf } from "./teams-file.mjs";
import { findBugLane, findLaneInRegistry, isHubLane } from "./identity.mjs";
import { isWriterRole, lookupRole } from "./role-route.mjs";
import { assertAuthorizedPromise } from "./proposals.mjs";
import { assertWaveWorkPromise, checkpoint, emit, fail, findWork, isWaveWork, mutate, projectInfo, projectPause, readSchedulerState, same, storedRunId, teams } from "./studio-scheduler.mjs";
import { loadRegistry, registryFault, resolveLane, resolveTeam } from "./registry-resolve.mjs";

export const AUTONOMY_LIVE = true;
export const DEFAULT_DELIVER_SLOTS = 3;
export const DEFAULT_EXPLORE_SLOTS = 2;
export const DEFAULT_MAX_DELIVER_PER_PROJECT = 1;
export const DEFAULT_DEADLINE_PREEMPT_WINDOW_MS = 2 * 60 * 60 * 1000;
const defaults = {
  deliverSlots: DEFAULT_DELIVER_SLOTS, exploreSlots: DEFAULT_EXPLORE_SLOTS,
  maxDeliverPerProject: DEFAULT_MAX_DELIVER_PER_PROJECT, deadlinePreemptWindowMs: DEFAULT_DEADLINE_PREEMPT_WINDOW_MS,
  spendCapUsd: null, projectSpendCapUsd: null,
};

const emptySpend = () => ({ units: 0, tokens: 0, usd: 0, minutes: 0 });
const record = x => x && typeof x === "object" && !Array.isArray(x);
const amount = x => Number.isFinite(x) && x >= 0;
const validDeadline = x => typeof x === "string" && /^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?Z$/.test(x) && Number.isFinite(Date.parse(x)) &&
  new Date(x).toISOString().slice(0, 16) === x.slice(0, 16);

export function validateWorkLimits({ spendingLimit, deadlineAt }) {
  if (deadlineAt != null && !validDeadline(deadlineAt)) fail("invalid deadlineAt");
  if (spendingLimit != null && (!record(spendingLimit) || Object.entries(spendingLimit)
    .some(([k, v]) => k === "maxTier" ? !TIERS.includes(v) : !Object.values(dimensions).includes(k) || !amount(v)))) fail("invalid spendingLimit");
}

function validateConfig(config) {
  if (!record(config)) fail("invalid config");
  for (const [k, v] of Object.entries(config)) {
    if (["spendingLimit", "projectSpendingLimit"].includes(k)) validateWorkLimits({ spendingLimit: v });
    else if (!Object.hasOwn(defaults, k) || (defaults[k] === null ? v !== null && !amount(v)
      : !Number.isSafeInteger(v) || v < 0)) fail("invalid " + k);
  }
}

export function studioConfigWithEnv(savedConfig, env = process.env) {
  const config = { ...defaults, ...savedConfig };
  for (const key of Object.keys(defaults)) {
    const raw = env["VS_STUDIO_" + key.replace(/[A-Z]/g, c => "_" + c).toUpperCase()];
    if (raw !== undefined) config[key] = raw.trim() ? Number(raw) : NaN;
  }
  return config;
}

function limits(state) {
  if (state.config !== undefined) validateConfig(state.config);
  const config = studioConfigWithEnv(state.config);
  validateConfig(config);
  return config;
}

// Authorization is a synchronous artifact read. No runner or registry writes
// are allowed inside a scheduler transaction.
function authorization(w, opts, cfg) {
  if (!w.promiseRef) return {};
  const denied = { code: "PROMISE_NOT_AUTHORIZED" };
  const stale = { code: "PROMISE_STALE" };
  try {
    const id = w.promiseRef.slice("proposal:".length);
    const hit = resolveTeam(cfg, w.project);
    const team = hit.kind === "found" ? hit.team : null;
    const l = team ? resolveLane(cfg, team.id, w.lane) : null;
    const lane = l?.kind === "found" ? l.lane.id : w.lane;
    const check = opts.authorizePromiseFn ?? assertAuthorizedPromise;
    const result = check(team?.id ?? w.project, lane, id, opts.rootDir, opts.baseDir);
    if (result?.authorized !== true) return result?.reason === "authorization_stale" ? stale : denied;
    const { revision, kind, spendingLimit, deadlineAt } = result;
    if (!["deliver", "explore"].includes(kind) || (w.kind != null && kind !== w.kind) ||
        !Number.isSafeInteger(revision) || revision < 1) return denied;
    // Drain the previous grant before picking up a newly authorized revision.
    const drained = w.state === "queued" && w.staleAuthRevision === w.authRevision;
    if (w.authRevision != null && w.authRevision !== revision && !drained) return stale;
    const promise = { spendingLimit, deadlineAt };
    validateWorkLimits(promise);
    return { promise, revision, kind, maintenance: result.maintenance === true || result.promise?.maintenance === true };
  } catch (e) {
    return e.code === stale.code ? stale : denied;
  }
}

// Direction lives only in the team registry. A caller-supplied kind is never
// proof of an authorized experiment, nor can spawn labels mark maintenance.
// Pausing is not decided here: every reader asks projectPause (W2-2 R5).
function projectPolicy(cfg, project) {
  const hit = resolveTeam(cfg, project);
  const team = hit.kind === "found" ? hit.team : null;
  return { team, autonomy: directionOf(team).autonomy };
}

function autonomyRefusal({ team, autonomy }, w, auth) {
  if (autonomy === "leave") return "AUTONOMY_LEAVE";
  if (autonomy === "explore" && auth.kind !== "explore") return "AUTONOMY_EXPLORE_ONLY";
  if (autonomy === "health") {
    // Deadlines affect priority only. Even on a bug lane, Explore is never maintenance.
    if ((auth.kind ?? w.kind) === "explore") return "AUTONOMY_HEALTH_ONLY";
    const registered = !team.lanes?.length || team.lanes.some(l => same(l.id, w.lane));
    const maintenanceLane = same(findBugLane(team)?.id, w.lane) ||
      (registered && ["bug", "health", "maintenance"].some(id => same(id, w.lane)));
    if (!maintenanceLane && w.maintenance !== true && !auth.maintenance)
      return "AUTONOMY_HEALTH_ONLY";
  }
}

function fits(active, w, config) {
  const peers = active.filter(a => a.kind === w.kind);
  return peers.length < config[w.kind + "Slots"] && (w.kind !== "deliver" ||
    peers.filter(a => same(a.project, w.project)).length < config.maxDeliverPerProject);
}

function refuseSpendCap() {
  throw Object.assign(new Error("studio spend cap"), { code: "SPEND_CAP", status: 409 });
}

export function checkActiveCapacity(state, w, opts, cfg) {
  const config = limits(state);
  const active = Object.values(state.work).filter(a => a.state === "active");
  if (!fits(active, w, config)) fail("studio capacity exhausted", 409);
  if (overBudget(state, config, w.project, w)) refuseSpendCap();
  const policy = projectPolicy(cfg, w.project);
  if (projectPause(state, cfg, w.project).paused) fail("project cannot wake", 409);
  if (policy.autonomy || opts.manageSlots || state.slots || opts.authorizePromiseFn) {
    const auth = authorization(w, opts, cfg);
    const code = auth.code ?? autonomyRefusal(policy, w, auth);
    if (overBudget(state, config, w.project, w, auth.promise)) refuseSpendCap();
    if (code) throw Object.assign(new Error(code), { code, status: 409 });
  } else if (w.promiseRef) {
    const auth = authorization(w, opts, cfg);
    if (!auth.code && overBudget(state, config, w.project, w, auth.promise)) refuseSpendCap();
  }
}

function release(state, w, event, opts) {
  if (!opts.backend && !opts.releaseWorkersFn) return;
  const key = w.project.toLowerCase();
  if (!Object.hasOwn(state.pending, key)) state.pending[key] = { id: randomUUID(), project: w.project, fresh: true };
  const job = state.pending[key];
  if (!job.fresh) fail("project has pending effects", 409);
  // A work-level hold and a sibling stop can share this transaction.
  // Preserve the original hold when upgrading it to a batch.
  if (job.release && !job.effects) {
    if (!job.workId) {
      // A project hold/park releases only its frozen scope, so a stop in the same transaction joins that scope.
      if (Array.isArray(job.workIds) && !job.workIds.includes(w.workId)) job.workIds.push(w.workId);
      if (Array.isArray(job.lanes) && w.lane && !job.lanes.includes(w.lane.toLowerCase())) job.lanes.push(w.lane.toLowerCase());
      return;
    }
    if (job.workId === w.workId) return;
    job.effects = [{ id: job.id, project: job.project, workId: job.workId, event: job.event }];
  }
  job.release = true;
  (job.effects ??= []).push({ id: randomUUID(), project: w.project, workId: w.workId, event });
}

function stop(state, w, ts, reason, opts, summary = "", evidenceRefs = []) {
  checkpoint(w, { summary: summary || reason, actor: "scheduler" }, ts);
  w.stopReason = reason;
  if (w.kind === "explore") {
    w.state = "evidence-ready";
    w.exploreOutcome = { summary, evidenceRefs, stopReason: reason, recordedAt: ts };
    w.ownerReaction = null;
  } else w.state = "held";
  release(state, w, reason, opts);
  emit(state, reason, ts, w.project, w);
}

// The ONE eligibility rule for a slot: allocation (reconcileSlots), slot pressure (hasStudioSlotPressure, which drives
// warm-lead release in restart-coord) and the spawn gate judge a candidate here.
function eligible(state, w, cfg, config, opts, { incumbent = false, readOnly = false } = {}) {
  const policy = projectPolicy(cfg, w.project);
  if (projectPause(state, cfg, w.project).paused) return { code: "PROJECT_PAUSED" };
  const p = projectInfo(w.project, state, cfg);
  const auth = authorization(w, opts, cfg);
  if (overBudget(state, config, w.project, w, auth.promise)) return { code: "SPEND_CAP" };
  if (auth.code) return auth;
  // Let running workers checkpoint before releasing a newly restricted slot.
  if (!incumbent && !readOnly) {
    const code = autonomyRefusal(policy, w, auth);
    if (code) return { code };
  }
  if (w.dependencies.some(id => state.work[id]?.state !== "done")) return { code: "DEPENDENCY_PENDING" };
  return { ...auth, push: p.posture === "push",
    deadline: Math.min(...[auth.promise?.deadlineAt, w.deadlineAt].filter(Boolean).map(Date.parse)) };
}

// A project with an earlier (already committed) job still pending is frozen for allocation until it drains: its
// incumbents keep their slots and its queued work is not a candidate. Shared by reconcileSlots and slot pressure.
function drainPending(state, w) {
  const key = w.project.toLowerCase();
  const job = Object.hasOwn(state.pending ?? {}, key) && state.pending[key];
  return Boolean(job && !job.fresh);
}

// Read-only: a queue in another pool, or work that still couldn't run in
// this slot (including the per-project Deliver cap), isn't pressure here.
// A faulted registry grants nothing, so it is never pressure either.
export function hasStudioSlotPressure(state, incumbent, opts = {}) {
  const config = limits(state);
  const work = Object.values(state.work);
  const peers = work.filter(w => w.state === "active" && w.kind === incumbent.kind);
  if (peers.length < config[incumbent.kind + "Slots"]) return false;
  const remaining = peers.filter(w => w.workId !== incumbent.workId);
  const cfg = loadRegistry(teams(opts));
  if (cfg.faulted) return false;
  return work.some(w => w.state === "queued" && w.kind === incumbent.kind &&
    !drainPending(state, w) && fits(remaining, w, config) &&
    !eligible(state, w, cfg, config, opts).code);
}

// Retain all valid incumbents except the single work item checkpointing
// in this transaction. Old checkpoints never confer permission to preempt.
// `scope` (a project id, set by project/work lifecycle ops) limits demotion and release to that project: another
// project's active work stays an incumbent as-is, never re-judged, queued or released here. Its queued work may still
// take a slot the op freed (the slot transfer); if not granted it is not written. `before` (workIds active before the
// op ran; defaults to state.slots) bounds that transfer: another Squad is granted at most as many slots per pool as the
// scoped project vacated there NET of its own refills, so an op that freed nothing grants nothing outside its Squad.
// A faulted registry (case-colliding ids) grants nothing and changes nothing: incumbents keep running.
export function reconcileSlots(state, cfg, ts, opts, boundary = null, scope = null, before = null) {
  cfg = loadRegistry(cfg);
  if (cfg.faulted) return;
  const config = limits(state);
  const active = [], waiting = [], denied = [];
  const now = Date.parse(ts);
  for (const w of Object.values(state.work)) {
    if (!["active", "queued"].includes(w.state)) continue;
    if (w.superseded === true) {
      w.state = "parked";
      w.parkedAt ??= ts;
      continue;
    }
    const outside = scope != null && !same(w.project, scope);
    if (outside && w.state === "active") {
      active.push(w);
      continue;
    }
    if (drainPending(state, w)) {
      if (w.state === "active") active.push(w);
      continue;
    }
    const retaining = w.state === "active" && w.workId !== boundary;
    const decision = eligible(state, w, cfg, config, opts, { incumbent: retaining });
    // Another Squad's queued work is only a candidate for a slot this op freed. Not granted = not written.
    if (outside && decision.code) continue;
    if (decision.code) {
      denied.push({ workId: w.workId, code: decision.code });
      if (decision.code === "PROMISE_STALE" && w.authRevision != null) w.staleAuthRevision = w.authRevision;
      if (decision.code === "SPEND_CAP" && (w.state === "active" || w.workId === opts.spentWorkId))
        stop(state, w, ts, "spend-cap", opts);
      else if (w.state === "active") {
        w.state = "queued";
        release(state, w, decision.code, opts);
      }
      continue;
    }
    if (retaining) active.push(w);
    else waiting.push({ w, ...decision });
    if (w.state === "active" && decision.revision != null) w.authRevision = decision.revision;
  }
  // A capacity reduction cannot silently evict an editor.
  // A scoped lifecycle op only removes or queues its own work, so another project's over-cap incumbents are not its call.
  if (active.some((w, i) => (scope == null || same(w.project, scope)) && !fits(active.slice(0, i), w, config)))
    fail("capacity below active slots", 409);
  const outsideOf = w => scope != null && !same(w.project, scope);
  // Slots the scoped project vacated per pool: its pre-op actives that are not retained incumbents.
  const vacated = {};
  if (scope != null) {
    for (const id of before ?? state.slots ?? []) {
      const w = state.work[id];
      if (w && same(w.project, scope) && !active.includes(w)) vacated[w.kind] = (vacated[w.kind] ?? 0) + 1;
    }
  }
  const incumbent = waiting.find(entry => entry.w.workId === boundary && entry.w.state === "active");
  const priority = entry => {
    const competing = incumbent && entry.w.kind === incumbent.w.kind;
    if (entry.deadline <= now + config.deadlinePreemptWindowMs ||
        (competing && Number.isFinite(incumbent.deadline) && entry.deadline < incumbent.deadline)) return 2;
    return entry.push ? 1 : 0;
  };
  waiting.sort((a, b) => priority(b) - priority(a) || a.deadline - b.deadline ||
    Number(b === incumbent) - Number(a === incumbent) || a.w.createdAt.localeCompare(b.w.createdAt));
  // Pick grants in priority order. Another Squad's grants per pool are bounded by the NET slots the scoped project
  // freed there (vacated minus its own refills), whatever order they were picked in. A pick that breaks the bound is
  // dropped (lowest priority first) and the pass re-run.
  const plan = excluded => {
    const taken = [...active], picks = [];
    for (const entry of waiting) {
      if (excluded.has(entry) || (outsideOf(entry.w) && !(vacated[entry.w.kind] > 0)) || !fits(taken, entry.w, config)) continue;
      taken.push(entry.w);
      picks.push(entry);
    }
    return picks;
  };
  const excluded = new Set();
  let picks = plan(excluded);
  for (let victim; scope != null; picks = plan(excluded)) {
    const count = (kind, out) => picks.filter(e => e.w.kind === kind && outsideOf(e.w) === out).length;
    victim = picks.findLast(e => outsideOf(e.w) &&
      count(e.w.kind, true) > Math.max(0, (vacated[e.w.kind] ?? 0) - count(e.w.kind, false)));
    if (!victim) break;
    excluded.add(victim);
  }
  const grants = [];
  for (const { w, revision } of picks) {
    active.push(w);
    if (revision != null) w.authRevision = revision;
    delete w.staleAuthRevision;
    if (w.state !== "active") {
      w.state = "active";
      w.updatedAt = ts;
      grants.push(w);
      emit(state, "grant", ts, w.project, w);
    }
  }
  const old = state.work[boundary];
  if (old?.state === "active" && !active.includes(old)) {
    const peers = grants.filter(w => w.kind === old.kind);
    const by = peers.find(w => w.kind === "deliver" && same(w.project, old.project)) ?? peers.at(-1);
    if (!by) fail("capacity below active slots", 409);
    old.state = "queued";
    old.displacedBy = by.workId;
    old.displacedAt = ts;
    (state.displacements ??= []).push({ workId: old.workId, displacedBy: by.workId, displacedAt: ts,
      checkpoint: old.checkpoints.at(-1), nextAction: old.nextAction });
    state.displacements = state.displacements.slice(-256);
    emit(state, "displaced", ts, old.project, old);
    release(state, old, "displaced", opts);
  }
  state.slots = active.map(w => w.workId);
  // A scoped op re-judges only its own project, so another project's denials stand as they were (unless just granted).
  state.denied = scope == null ? denied : [...(state.denied ?? []).filter(d => {
    const w = state.work[d.workId];
    return w && !same(w.project, scope) && w.state !== "active";
  }), ...denied];
}

function snapshot(state, project = null) {
  const inProject = id => {
    const w = state.work?.[id];
    return Boolean(w && same(w.project, project));
  };
  const allSlots = (state.slots ?? []).map(id => findWork(state, id));
  const slots = project ? allSlots.filter(w => same(w.project, project)) : allSlots;
  const denied = project ? (state.denied ?? []).filter(d => inProject(d.workId)) : (state.denied ?? []);
  const displacements = project ? (state.displacements ?? []).filter(d => inProject(d.workId)) : (state.displacements ?? []);
  const projects = project
    ? Object.fromEntries(Object.entries(state.projects ?? {}).filter(([k]) => same(k, project)))
    : state.projects;
  const projectRow = project ? Object.values(projects)[0] : null;
  const spend = project ? (projectRow?.spend ?? emptySpend()) : (state.spend ?? emptySpend());
  return { config: limits(state), slots, denied, displacements, spend, projects };
}
export const studioSlots = (opts = {}) => snapshot(readSchedulerState(opts), opts.project ?? null);

// Keep injected dependencies out of the operation fingerprint and HTTP payload.
function split(input, options) {
  if (options) return [input, options];
  const { homeDir, rootDir, baseDir, backend, appendLog, releaseWorkersFn, authorizePromiseFn, teamsConfig, now, ...body } = input;
  return [body, { homeDir, rootDir, baseDir, backend, appendLog, releaseWorkersFn, authorizePromiseFn, teamsConfig, now }];
}

export function allocateSlots(input = {}, options) {
  const [body, opts] = split(input, options);
  return mutate("allocate", body, opts, (state, cfg, ts) => {
    reconcileSlots(state, cfg, ts, opts);
    return snapshot(state);
  }, true);
}

export function setStudioCaps(input, options) {
  const [body, opts] = split(input, options);
  return mutate("caps", body, opts, (state, cfg, ts) => {
    const { idempotencyKey, project, ...patch } = body;
    if (project != null) {
      const p = projectInfo(project, state, cfg);
      if (Object.keys(patch).length !== 1 || Object.keys(patch).some(k => !["spendingLimit", "spendCapUsd"].includes(k))) fail("invalid project cap");
      const limit = patch.spendingLimit ?? (patch.spendCapUsd == null ? null : { maxUsd: patch.spendCapUsd });
      validateWorkLimits({ spendingLimit: limit });
      delete p.asleep;
      state.projects[project.toLowerCase()] = { ...p, spendingLimit: limit };
    } else {
      validateConfig(patch);
      state.config = { ...state.config, ...patch };
    }
    reconcileSlots(state, cfg, ts, opts);
    return snapshot(state);
  }, true);
}

function addSpend(target, delta) {
  const spend = target.spend ??= emptySpend();
  for (const [k, v] of Object.entries(delta)) {
    if (!Object.hasOwn(dimensions, k) || !amount(v) || !amount(spend[k] + v)) fail("invalid spend delta");
    spend[k] += v;
  }
}

function changeWork(op, workId, input, options) {
  const [body, opts] = split(input, options);
  return mutate(op, { ...body, workId }, opts, (state, cfg, ts) => {
    const w = findWork(state, workId);
    const { reason = op, summary = "", evidenceRefs = [], reaction, note = "" } = body;
    if (typeof reason !== "string") fail("invalid reason");
    if (op === "block") {
      if (!["queued", "active"].includes(w.state)) fail("cannot block work", 409);
      const position = Object.fromEntries(["nextAction", "lastPlayableRef", "directionRef"].filter(k => Object.hasOwn(body, k)).map(k => [k, body[k]]));
      checkpoint(w, { ...position, summary: reason, actor: "scheduler" }, ts);
      w.state = "blocked";
      w.blockReason = reason;
      release(state, w, op, opts);
    } else if (op === "unblock") {
      if (w.state !== "blocked") fail("work is not blocked", 409);
      w.state = "queued";
      w.blockReason = null;
      w.unblockReason = reason;
    } else if (op === "evidence-ready") {
      if (w.kind !== "explore" || !["active", "queued", "blocked"].includes(w.state)) fail("cannot stop exploration", 409);
      if (typeof summary !== "string" || !Array.isArray(evidenceRefs) || evidenceRefs.some(r => typeof r !== "string" || !r.trim()))
        fail("invalid evidence");
      stop(state, w, ts, op, opts, summary, evidenceRefs);
    } else if (op === "reaction") {
      if (!w.exploreOutcome) fail("no explore outcome", 409);
      if (typeof reaction !== "string" || !reaction.trim() || typeof note !== "string") fail("invalid reaction");
      w.ownerReaction = { reaction, note, recordedAt: ts };
    } else if (op === "spend") {
      const { idempotencyKey, ...fields } = body;
      const delta = fields.delta ?? fields;
      if (!record(delta) || !Object.keys(delta).length) fail("invalid spend delta");
      for (const target of [w, state.projects[w.project.toLowerCase()], state]) addSpend(target, delta);
    }
    w.updatedAt = ts;
    if (op !== "evidence-ready") emit(state, op, ts, w.project, w);
    if (op !== "reaction") reconcileSlots(state, cfg, ts, { ...opts, spentWorkId: op === "spend" ? workId : null });
    return w;
  }, true);
}

export const markWorkBlocked = (id, input = {}, opts) => changeWork("block", id, input, opts);
export const unblockWork = (id, input = {}, opts) => changeWork("unblock", id, input, opts);
export const markExploreEvidenceReady = (id, input = {}, opts) => changeWork("evidence-ready", id, input, opts);
export const recordOwnerReaction = (id, input, opts) => changeWork("reaction", id, input, opts);
export const recordWorkSpend = (id, input, opts) => changeWork("spend", id, input, opts);

const allow = Object.freeze({ ok: true, allowed: true });
const refuse = code => ({ ok: false, allowed: false, code });
const isClosedWork = w => Boolean(w && (w.state === "done" || w.state === "parked" || w.superseded === true));
const isOwnerParkedWaveWork = w => Boolean(
  w && w.state === "parked" && w.superseded !== true &&
  (w.retired?.outcome === "needs-owner" || w.retired?.reason === "RETRY_CAP" || w.retired?.reasonCode === "RETRY_CAP"),
);
const workHolder = w => ({
  workId: w.workId,
  title: String(w.title || w.nextAction || w.waveRef || w.lane || w.workId).trim(),
  project: w.project,
  lane: w.lane,
  kind: w.kind,
  state: w.state,
});

function refuseNoStudioSlot({ active, blocked, team, lane, kind, config, workId }) {
  const poolKind = kind ?? "deliver";
  const sameKind = active.filter(a => a.kind === poolKind);
  const projectHolders = poolKind === "deliver" ? sameKind.filter(a => same(a.project, team)) : [];
  const capFull = !fits(active, { project: team, kind: poolKind }, config);
  const blockedOwn = blocked && blocked.state !== "queued";
  const partition = rows => {
    const own = [];
    let other = 0;
    for (const h of rows) {
      if (same(h.project, team)) own.push(h);
      else other += 1;
    }
    return { own, other };
  };
  let holders = [];
  let otherCount = 0;
  let hint;
  if (blockedOwn) {
    holders = [workHolder(blocked)];
    if (capFull) {
      const raw = poolKind === "deliver" && projectHolders.length >= config.maxDeliverPerProject ? projectHolders : sameKind;
      const part = partition(raw.filter(h => h.workId !== blocked.workId));
      for (const h of part.own) holders.push(workHolder(h));
      otherCount = part.other;
    }
    if (blocked.state === "held") {
      hint = `ask the owner to resume (vs scheduler unhold ${blocked.project} --work-id ${blocked.workId}) or close (vs scheduler work close ${blocked.workId} --reason superseded)`;
    } else if (blocked.state === "blocked") {
      hint = `ask the owner to unblock (vs scheduler work unblock ${blocked.workId}) or close (vs scheduler work close ${blocked.workId} --reason superseded)`;
    } else if (isOwnerParkedWaveWork(blocked) && !workId) {
      const why = blocked.retired?.reason || blocked.retired?.outcome || "needs-owner";
      hint = `work ${blocked.workId} is parked (${why}); ask the owner to reset the wave unit or close it (vs scheduler work close ${blocked.workId} --reason superseded)`;
    } else if (isClosedWork(blocked)) {
      hint = `work ${blocked.workId} is ${blocked.state}; start a fresh work row or omit the closed workId`;
    } else {
      hint = `inspect with vs scheduler slots`;
    }
  } else if (capFull) {
    const raw = poolKind === "deliver" && projectHolders.length >= config.maxDeliverPerProject ? projectHolders : sameKind;
    const part = partition(raw);
    holders = part.own.map(workHolder);
    otherCount = part.other;
    const ids = holders.map(h => h.workId).join(", ");
    if (holders.length > 1) {
      hint = `ask the owner to free one of ${ids} via vs scheduler hold / vs scheduler work close --reason superseded; inspect with vs scheduler slots`;
    } else if (holders.length === 1) {
      hint = `free slot by finishing, or ask the owner to hold (vs scheduler hold ${holders[0].project} --work-id ${holders[0].workId}) or close superseded work (vs scheduler work close ${holders[0].workId} --reason superseded); inspect with vs scheduler slots`;
    } else if (otherCount > 0) {
      hint = `wait for a slot to free or ask the owner to adjust caps; inspect with vs scheduler slots`;
    } else {
      hint = `capacity ${poolKind} is 0; ask the owner to raise caps or inspect with vs scheduler slots`;
    }
  } else if (blocked) {
    holders = [workHolder(blocked)];
    hint = `ask the owner to run vs scheduler allocate to grant a slot (or inspect with vs scheduler slots)`;
  } else {
    const part = partition(projectHolders.length ? projectHolders : sameKind);
    holders = part.own.map(workHolder);
    otherCount = part.other;
    hint = workId
      ? `work ${workId} is not active; ask the owner to run vs scheduler allocate or inspect with vs scheduler slots`
      : `no active allocated work row for ${team}/${lane}; ask the owner to run vs scheduler allocate or inspect with vs scheduler slots`;
  }
  const parts = [];
  if (holders.length) parts.push(`held by ${holders.map(h => `${h.workId} (${h.title}, ${h.state})`).join(", ")}`);
  if (otherCount > 0) parts.push(`other Squads hold ${otherCount} slot${otherCount === 1 ? "" : "s"}`);
  const detail = parts.length ? `${parts.join("; ")}; ${hint}` : hint;
  return { ok: false, allowed: false, code: "NO_STUDIO_SLOT", holders, hint, detail };
}

// Use the caller's registry seat, even when the requested work is in another lane.
export function studioHubCaller(opts) {
  const { callerRole, callerTeam, callerLane, callerIsHub, team } = opts;
  if (!["brainstorm", "lead"].includes(callerRole)) return false;
  if (callerIsHub != null) return callerIsHub;
  if (!callerLane) return false;
  const registry = opts.callerTeams ?? teams(opts).teams ?? [];
  const squad = callerTeam ?? team;
  const own = squad ? resolveTeam(registry, squad) : null;
  const hit = findLaneInRegistry(callerLane, own ? (own.kind === "found" ? [own.team] : []) : registry);
  return !!hit && isHubLane(hit.team, hit.lane);
}

function isWorkDispatch({ profile, targetRole, role }) {
  // A raw provider/model or an unknown profile is not evidence of a read-only job.
  // Check both names so a writer can't hide behind a conflicting role hint.
  const names = [profile, targetRole, role];
  if (names.some(name => isWriterRole(name))) return true;
  return !names.some(name => {
    const key = lookupRole(name)?.key ?? String(name ?? "").trim().toLowerCase();
    return ["research", "pre-check", "review", "ux-review", "planner", "art-director",
      "brainstorm", "buddy", "lead", "utility", "digest"].includes(key);
  });
}

const validPromiseRef = ref => typeof ref === "string" && /^proposal:[\w.-]+$/.test(ref);
// idea-3135 M2: a promiseRef is absent ONLY when undefined, null or "". Any other value (false, 0,
// "   ", an array, a malformed string) is a supplied promiseRef and must be valid (fail-closed).
export const promiseRefSupplied = raw => !(raw === undefined || raw === null || raw === "");
// idea-3135 r2 M1: the MCP preflight marks a workId it inferred for a plain dispatch (no caller workId,
// no promiseRef). The final spawn hook then re-runs the plain-dispatch check rather than treating it as
// an explicit, slot-gated workId. Callers cannot set it (the preflight strips it). Mirrored in mcp/tools.mjs.
export const WORK_ID_INFERRED_LABEL = "vs.work-id-inferred";
export const WORK_ID_INFERRED_ENV = "VS_WORK_ID_INFERRED";

// Work authorization never confers owner, Release Desk or mainline authority.
// Leave these operations to their existing authenticated entry points. A generic
// merge without a known feature target cannot establish that it is safe.
export function requiresSeparateAuthority({ action, kind, targetBranch }) {
  return [action, kind].some(value => {
    const op = String(value ?? "").trim().toLowerCase().replace(/[-_ ]+/g, "");
    if (op === "merge") {
      const branch = String(targetBranch ?? "").replace(/^refs\/heads\//, "");
      return !/^[\w-][\w.-]*(\/[\w-][\w.-]*)*$/.test(branch) || /^refs\/|(?:^|\/)(?:HEAD|master|main)$/i.test(branch);
    }
    return ["hold", "unhold", "release", "publish", "mastermerge", "mergemaster", "mainmerge", "mergemain", "delete"].includes(op);
  });
}

export function checkStudioSpawnGate(opts = {}) {
  const { lane, role } = opts;
  try {
    if (requiresSeparateAuthority(opts)) return refuse("AUTHORITY_REQUIRED");
    const readOnly = role !== "kick" && !isWorkDispatch(opts);
    // idea-3135 (owner 12-21): the promise gate applies only to promise builds. A hub or lane seat's
    // plain dispatch (no promiseRef) spawns like any lead's; a supplied promiseRef must be a valid,
    // currently authorized proposal (checked fail-closed below).
    const suppliedRef = promiseRefSupplied(opts.promiseRef);
    if (suppliedRef && !validPromiseRef(opts.promiseRef)) return refuse("PROMISE_NOT_AUTHORIZED");
    const requiresPromise = studioHubCaller(opts) && !readOnly && suppliedRef;
    // idea-3135 H1: a plain dispatch (no promiseRef, no workId) never matches or attaches a lane's
    // promise work, so promise/slot checks (PROMISE_*, NO_STUDIO_SLOT) never refuse it.
    const plainDispatch = role !== "kick" && !suppliedRef && !opts.workId && !opts.dispatchAttempt;
    // Handoffs and restart wakes carry the lane work ID for continuity.
    if (readOnly && !opts.action && !suppliedRef &&
        ["brainstorm", "buddy", "lead", "utility", "digest"].includes(role)) return allow;
    const cfg = teams(opts);
    // Whole-registry fault (W2-2 rebuild note §2, I4): a case collision makes resolveTeam "ambiguous", so projectPause
    // and direction can't be read for the colliding Squad. Fail closed before the idea and unmanaged-grant allows: grant
    // nothing that can write. Read-only roles stay allowed (they can't write; the fault freezes allocation, not reading).
    const fault = !readOnly && registryFault(cfg);
    if (fault) return { ...refuse(fault.code), error: fault.error, collisions: fault.collisions };
    const team = opts.team || opts.callerTeam;
    const policy = projectPolicy(cfg, team);
    // One pause rule (projectPause). A corrupt state file still lets the registry's own pause reasons refuse.
    let state = opts.state ?? null;
    if (!state) {
      try { state = readSchedulerState(opts); } catch { /* refused below as STUDIO_STATE_INVALID */ }
    }
    if (team && projectPause(record(state?.projects) ? state : { projects: {} }, cfg, team).paused) return refuse("PROJECT_PAUSED");
    // Legacy lanes kick by lane alone. With direction set, bind a TASKS or
    // inbox item to its own work rather than a sibling's eligible slot.
    const kickItem = role === "kick" && policy.autonomy ? opts.kickItem : null;
    const { workId, kind, promiseRef } = kickItem ?? opts;
    if (!requiresPromise && kind === "idea" && !workId && !promiseRef && !policy.autonomy) return allow;
    if (!state || !record(state.projects) || !record(state.work) || !record(state.pending) ||
        (state.slots !== undefined && !Array.isArray(state.slots)) ||
        (state.waves !== undefined && !record(state.waves))) return refuse("STUDIO_STATE_INVALID");
    for (const [id, w] of Object.entries(state.work)) {
      if (w?.workId !== id || !["deliver", "explore"].includes(w.kind) || typeof w.lane !== "string" ||
          !record(state.projects[w.project.toLowerCase()])) return refuse("STUDIO_STATE_INVALID");
      validateWorkLimits(w);
    }
    for (const target of [state, ...Object.values(state.projects), ...Object.values(state.work)]) {
      if (!record(target) || (target.spend !== undefined && (!record(target.spend) ||
          !Object.values(target.spend).every(amount)))) return refuse("STUDIO_STATE_INVALID");
    }
    for (const project of Object.values(state.projects)) validateWorkLimits({ spendingLimit: project.spendingLimit });
    const config = limits(state);
    const grant = (w, promise) => {
      const maxTier = studioMaxTier(state, config, team, w, promise);
      if (studioTierExceeded(maxTier, opts)) return refuse("TIER_CAP");
      return { ...allow, ...(w && { workId: w.workId }), ...(maxTier && { maxTier }) };
    };
    if (overBudget(state, config, team)) return refuse("SPEND_CAP");
    if (policy.autonomy === "leave") return refuse("AUTONOMY_LEAVE");
    const governed = policy.autonomy != null && !readOnly;
    const all = Object.values(state.work);
    const active = state.slots ? state.slots.map(id => findWork(state, id)) : all.filter(w => w.state === "active");
    if (state.slots && (new Set(state.slots).size !== active.length ||
        active.some(w => w.state !== "active") || all.filter(w => w.state === "active").length !== active.length))
      return refuse("STUDIO_STATE_INVALID");
    const requestedKind = ["deliver", "explore"].includes(kind) ? kind : null;
    const matches = w => same(w.project, team) && same(w.lane, lane) &&
      (!workId || w.workId === workId) && (!promiseRef || w.promiseRef === promiseRef) &&
      (!requestedKind || w.kind === requestedKind);
    if (plainDispatch) {
      // Owner direction still applies to plain dispatches, judged on the request alone (no promise).
      if (governed) {
        const code = autonomyRefusal(policy, { project: team, lane, kind: requestedKind }, {});
        if (code) return refuse(code);
      }
      // Attach only the lane's active non-promise work (spend tracking); promise work is never inherited
      // and no slot is required.
      const own = active.filter(w => !w.promiseRef && matches(w));
      if (own.length > 1) return refuse("WORK_ID_REQUIRED");
      // idea-3135 r2 H1: non-promise work that hit its spend cap leaves `active` (stop -> held /
      // evidence-ready). A plain dispatch into that lane still refuses SPEND_CAP, as it did before r1.
      if (all.some(w => !w.promiseRef && w.state !== "done" && matches(w) && overBudget(state, config, team, w)))
        return refuse("SPEND_CAP");
      return grant(own[0]);
    }
    // Recheck the outstanding reservation in the final runner
    // hook too, after route selection, against the live controller and grant.
    if (opts.dispatchAttempt) {
      const w = findWork(state, workId);
      const d = w.dispatch;
      if (isWaveWork(state, w, { targetBranch: d?.targetBranch })) {
        try {
          assertWaveWorkPromise(state, w, undefined, { targetBranch: d?.targetBranch, attemptId: opts.dispatchAttempt, homeDir: opts.homeDir, requireOwnerOk: true });
        } catch (err) {
          return refuse(err?.code || "WAVE_EPOCH_STALE");
        }
      }
      const step = d?.attempts.at(-1);
      if (!matches(w) || !w.promiseRef || !w.authRevision || d?.revision !== w.authRevision || d.status === "needs-owner" ||
          step?.id !== opts.dispatchAttempt || step.agentId || step.outcome || w.nextAction !== d.nextAction ||
          w.targetSha !== d.targetSha ||
          !["Implement", "Review"].includes(step.profile) ||
          lookupRole(opts.profile)?.key !== lookupRole(step.profile)?.key ||
          laneControllerOf(team, lane, cfg) !== "one-chat") return refuse("DISPATCH_STALE");
      if (requiresSeparateAuthority({ action: "merge", targetBranch: d.targetBranch })) return refuse("AUTHORITY_REQUIRED");
      // F2 r1 (H1): the grant ran under the state lock, the spawn runs later outside it. Refuse when the project's
      // controller run moved since the grant (a re-flip minted a new id, or revert-all cleared it), or when the spawn's
      // label disagrees with the run the attempt recorded. No stored id and none granted keeps the pre-F2 behavior.
      const granted = step.runId ?? null;
      if (granted !== storedRunId(state, team) ||
          (opts.controllerRun !== undefined && (opts.controllerRun || null) !== granted)) return refuse("CONTROLLER_STALE");
    } else if (workId && Object.hasOwn(state.work, workId)) {
      const explicitWork = state.work[workId];
      const targetBranch = opts.targetBranch ?? explicitWork.dispatch?.targetBranch;
      if (isWaveWork(state, explicitWork, { targetBranch })) {
        try {
          assertWaveWorkPromise(state, explicitWork, undefined, { targetBranch, homeDir: opts.homeDir, requireOwnerOk: true });
        } catch (err) {
          return refuse(err?.code || "WAVE_EPOCH_STALE");
        }
      }
    }
    const candidates = active.filter(matches);
    if (candidates.length > 1 && role !== "kick") return refuse("WORK_ID_REQUIRED");
    if (!candidates.length) {
      // Unmanaged S1 lanes may still wake before the first allocation.
      // idea-2873/2977: finished, parked or superseded work rows never block a fresh spawn unless explicitly targeted by workId.
      const blocked = workId ? all.find(matches) : all.find(w => (!isClosedWork(w) || (role === "kick" && isOwnerParkedWaveWork(w))) && matches(w));
      // Before allocation, only a verified proposal can establish the kind
      // of unregistered work. TASKS and inbox items can identify work,
      // but cannot grant maintenance status unavailable to the spawn.
      const proposal = !blocked && Boolean(promiseRef);
      if (blocked && overBudget(state, config, team, blocked)) return refuse("SPEND_CAP");
      let authorizedPromise;
      let capacityKind = requestedKind ?? "deliver";
      if (governed || proposal) {
        if (proposal && !validPromiseRef(promiseRef)) return refuse("PROMISE_NOT_AUTHORIZED");
        const work = blocked ?? { project: team, lane, kind: requestedKind, promiseRef };
        const auth = authorization(work, opts, cfg);
        if (auth.code) return refuse(auth.code);
        if (overBudget(state, config, team, work, auth.promise)) return refuse("SPEND_CAP");
        if (!readOnly) {
          const code = autonomyRefusal(policy, work, auth);
          if (code) return refuse(code);
        }
        authorizedPromise = auth.promise;
        capacityKind = auth.kind ?? work.kind ?? capacityKind;
      } else if (blocked?.promiseRef && (state.slots || workId || promiseRef)) {
        const auth = authorization(blocked, opts, cfg);
        if (auth.code) return refuse(auth.code);
        if (overBudget(state, config, team, blocked, auth.promise)) return refuse("SPEND_CAP");
        authorizedPromise = auth.promise;
      }
      if (state.slots || workId || (promiseRef && !proposal) ||
          (blocked && !(role === "kick" && blocked.state === "queued")) ||
          !fits(active, { project: team, kind: capacityKind }, config)) {
        return refuseNoStudioSlot({ active, blocked, team, lane, kind: capacityKind, config, workId });
      }
      return grant(undefined, authorizedPromise);
    }
    let code;
    for (const w of candidates) {
      if (w.state !== "active" || !fits(active.filter(a => a !== w), w, config)) {
        return refuseNoStudioSlot({ active: active.filter(a => a !== w), blocked: w.state !== "active" ? w : null, team, lane, kind: w.kind, config, workId: w.workId });
      }
      const job = state.pending[w.project.toLowerCase()];
      if (job?.release && (job.effects ?? [job]).some(e => !e.workId || e.workId === w.workId)) return refuse("RELEASE_PENDING");
      const decision = eligible(state, w, cfg, config, opts, { readOnly });
      if (!decision.code) return grant(w, decision.promise);
      code = decision.code;
    }
    return refuse(code);
  } catch {
    return refuse("STUDIO_STATE_INVALID");
  }
}

/**
 * State-locked spawn gate check (M1): used by before("agent.create") so wave epoch / spawnClaim re-checks
 * serialize through mutate() (studio-scheduler state file lock) without ever entering withWaveMutex.
 */
export function checkStudioSpawnGateLocked(opts = {}) {
  return mutate("spawn-check", { project: opts.team || opts.callerTeam || null, workId: opts.workId }, opts, state =>
    checkStudioSpawnGate({ ...opts, state }));
}
