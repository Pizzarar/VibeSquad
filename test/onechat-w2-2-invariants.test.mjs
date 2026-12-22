// One Chat W2-2 R7: seeded property harness for the rebuild invariants I1-I9 (docs/lanes/studio-scheduler/W2_2_REBUILD.md §4).
//
// Random registry (Squad + lane ids with case variants b1/B1, beta/BETA; several Squads; lane controllers; project controller
// defaults when the module supports them; direction holds/parks; asleep folders; legacy `posture`; random file formatting)
// x random scheduler state (work records in every state, slots, frozen-scope and legacy pending release jobs, live workers)
// x random op sequences (hold/unhold/park/resume/posture, work hold/unhold, work release via block, controller PATCH,
// revert-all), asserted ONLY through the public surfaces of studio-scheduler, studio-allocator and teams-file.
//
// Knobs (all optional):
//   VS_TEST_INV_SEED=<n>        base seed (default below; printed with every failure)
//   VS_TEST_INV_CASES=<n>       cases per property invariant (default 500; lower only for local iteration)
//   VS_TEST_INV_CASE=<i>        run one case only (repro)
//   VS_TEST_INV_ONLY=I1,I3      run only these invariants;  VS_TEST_INV_SKIP=I5  skip these
//   VS_TEST_INV_ALL=1           print the first line of every violation (triage)
//   VS_TEST_INV_FORCE=1         run the block-gated invariants against code that lacks the block (diagnostics; they will fail)
//   VS_TEST_INV_ALLOW_VACUOUS=1 let a property pass with zero non-vacuous cases (tiny debug runs only; default: FAIL)
// Gated invariants (I4, I6, I9a) auto-enable when server/registry-resolve.mjs / projectPause exist. Until then they are
// reported as `SKIPPED-UNTIL-BLOCK <block>` (a visible TAP skip with the reason), never a silent pass.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import * as scheduler from "../server/studio-scheduler.mjs";
import * as allocator from "../server/studio-allocator.mjs";
import * as teamsFile from "../server/teams-file.mjs";
import { createRestartRequest, createRestartRequestLoop } from "../server/restart-request.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const SEED = Number(process.env.VS_TEST_INV_SEED ?? 0x5eed1218) >>> 0;
const ONE = process.env.VS_TEST_INV_CASE != null ? Number(process.env.VS_TEST_INV_CASE) : null;
const CASES = Number(process.env.VS_TEST_INV_CASES ?? 500); // default 500 per property invariant (spec: >= 500)
const FORCE = process.env.VS_TEST_INV_FORCE === "1";
const ALL = process.env.VS_TEST_INV_ALL === "1"; // print the first line of every violation (triage)
const ALLOW_VACUOUS = process.env.VS_TEST_INV_ALLOW_VACUOUS === "1";
const ids = v => new Set(String(v ?? "").split(",").map(s => s.trim().toUpperCase()).filter(Boolean));
const ONLY = ids(process.env.VS_TEST_INV_ONLY);
const SKIP = ids(process.env.VS_TEST_INV_SKIP);
const FILE = "test/onechat-w2-2-invariants.test.mjs";

// ---- block detection (never guesses: a missing block is a visible skip) ----
const RESOLVER_FILE = path.join(ROOT, "server", "registry-resolve.mjs");
const resolver = fs.existsSync(RESOLVER_FILE) ? await import(pathToFileURL(RESOLVER_FILE).href) : null;
const PAUSE_FILE = path.join(ROOT, "server", "project-pause.mjs");
const pauseModule = fs.existsSync(PAUSE_FILE) ? await import(pathToFileURL(PAUSE_FILE).href) : null;
const projectPause = [scheduler, allocator, resolver, pauseModule].map(m => m?.projectPause).find(f => typeof f === "function");
const HAS_PROJECT_CONTROLLER = typeof teamsFile.effectiveLaneController === "function";
const resolverReady = !!(resolver && ["loadRegistry", "resolveTeam", "resolveLane"].every(k => typeof resolver[k] === "function"));

function selected(id) {
  const key = id.toUpperCase();
  const base = key.replace(/[A-Z]$/, "");
  if (ONLY.size && !ONLY.has(key) && !ONLY.has(base)) return false;
  return !SKIP.has(key) && !SKIP.has(base);
}
const opt = id => selected(id) ? {} : { skip: `${id} deselected by VS_TEST_INV_ONLY/VS_TEST_INV_SKIP` };

/** Gate: returns true (and records a visible skip) when `ready` is false and VS_TEST_INV_FORCE is off. */
function gated(t, id, ready, block, diag = "") {
  if (ready || FORCE) return false;
  const msg = `SKIPPED-UNTIL-BLOCK ${block}${diag ? ` (${diag})` : ""}`;
  console.log(`# ${id}: ${msg}`);
  t.skip(msg);
  return true;
}

// ---- seeded randomness ----
function mulberry32(a) {
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function hashSeed(...parts) {
  let h = 2166136261 >>> 0;
  for (const ch of parts.join("|")) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return h;
}
function gen(salt, i) {
  const r = mulberry32(hashSeed(SEED, salt, i));
  const g = {
    r,
    int: (a, b) => a + Math.floor(r() * (b - a + 1)),
    chance: p => r() < p,
    pick: arr => arr[Math.floor(r() * arr.length)],
    shuffle: arr => { const a = arr.slice(); for (let k = a.length - 1; k > 0; k--) { const j = Math.floor(r() * (k + 1)); [a[k], a[j]] = [a[j], a[k]]; } return a; },
    // A random letter-case variant: b1 -> b1 | B1, beta -> beta | BETA | Beta.
    variant: id => g.pick([id, id.toUpperCase(), id[0].toUpperCase() + id.slice(1), id.toLowerCase()]),
  };
  return g;
}
/** A different-case spelling of `id` (a case-insensitive collision with it). */
function collide(id) {
  const i = [...id].findIndex(c => /[a-z]/i.test(c));
  const c = id[i];
  return id.slice(0, i) + (c === c.toUpperCase() ? c.toLowerCase() : c.toUpperCase()) + id.slice(i + 1);
}
const same = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

/**
 * Run `cases` seeded cases; collect every violation (first few printed) and fail once with the seed + repro line.
 * A body returns "vacuous" when its case proved nothing; a property with ZERO non-vacuous cases fails (review L1): a
 * harness that never exercised the invariant is not a pass. VS_TEST_INV_ALLOW_VACUOUS=1 bypasses that for tiny runs.
 */
async function property(id, salt, body, cases = CASES) {
  const range = ONE != null ? [ONE] : Array.from({ length: cases }, (_, i) => i);
  const violations = [];
  let ran = 0;
  for (const i of range) {
    const g = gen(salt, i);
    try {
      const out = await body(g, i);
      if (out !== "vacuous") ran++;
    } catch (e) {
      ran++;
      violations.push({ i, message: String(e?.stack ?? e).split("\n").slice(0, 6).join("\n") });
    }
  }
  console.log(`# ${id}: seed=${SEED} cases=${range.length} checked=${ran} vacuous=${range.length - ran} violations=${violations.length}`);
  if (ALL) for (const v of violations) console.log(`# ${id} case ${v.i}: ${v.message.split("\n")[0].slice(0, 400)}`);
  if (violations.length) {
    const first = violations.slice(0, 3).map(v =>
      `  case ${v.i}: VS_TEST_INV_SEED=${SEED} VS_TEST_INV_CASE=${v.i} node --test --test-name-pattern="^${id} " ${FILE}\n    ${v.message.replace(/\n/g, "\n    ")}`);
    assert.fail(`${id} violated in ${violations.length}/${range.length} cases (seed=${SEED})\n${first.join("\n")}`);
  }
  if (ran === 0 && !ALLOW_VACUOUS) {
    assert.fail(`${id}: all ${range.length} cases were vacuous (seed=${SEED}); the invariant was never exercised. ` +
      "Fix the generator, or set VS_TEST_INV_ALLOW_VACUOUS=1 for a tiny debug run.");
  }
}

// ---- registry text: random formatting, single top-level `teams` array (or a duplicated key: not splice-eligible) ----
function formatRegistry(g, obj, { allowDupKey = false } = {}) {
  const style = g.pick(["pretty2", "pretty4", "tabs", "rows", "min", "rows-teams-last"]);
  if (allowDupKey && g.chance(0.1)) {
    // JSON.parse keeps the last `teams`: a hand-edited file whose rows are not uniquely addressable.
    return { text: `{"teams": [], ${JSON.stringify(obj, null, 2).slice(1)}`, style: "dup-teams-key" };
  }
  if (style === "pretty2") return { text: JSON.stringify(obj, null, 2) + "\n", style };
  if (style === "pretty4") return { text: JSON.stringify(obj, null, 4) + "\n", style };
  if (style === "tabs") return { text: JSON.stringify(obj, null, "\t"), style };
  if (style === "min") return { text: JSON.stringify(obj), style };
  const { teams, ...rest } = obj;
  const rows = `"teams": [\n${teams.map(t => "    " + JSON.stringify(t)).join(",\n")}\n  ]`;
  const others = Object.entries(rest).map(([k, v]) => `${JSON.stringify(k)}: ${JSON.stringify(v)}`);
  const parts = style === "rows" ? [rows, ...others] : [...others, rows];
  return { text: `{\n  ${parts.join(",\n  ")}\n}\n`, style };
}

const TEAM_BASES = ["b1", "beta", "site", "mod"];
const LANE_BASES = ["art", "bug", "main", "ui", "b1"];

/** Random registry. `fault` injects one case-insensitive Squad or lane id collision (a hand-edited legacy file). */
function genRegistry(g, { fault = false } = {}) {
  const teams = g.shuffle(TEAM_BASES).slice(0, g.int(1, 4)).map(base => {
    const team = { id: g.variant(base) };
    const lanes = g.shuffle(LANE_BASES).slice(0, g.int(0, 3)).map(l => {
      const lane = { id: g.variant(l) };
      const c = g.pick([undefined, undefined, "classic", "one-chat", "one-chat"]);
      if (c) lane.controller = c;
      return lane;
    });
    if (lanes.length || g.chance(0.5)) team.lanes = lanes;
    if (HAS_PROJECT_CONTROLLER && g.chance(0.35)) team.controller = g.pick(["classic", "one-chat"]);
    const d = g.r();
    if (d < 0.12) team.direction = { hold: { at: "2026-12-18T12:00:00.000Z", by: "owner" } };
    else if (d < 0.22) team.direction = { priority: "park" };
    else if (d < 0.3) team.direction = { priority: g.pick(["push", "maintain"]) };
    if (g.chance(0.15)) team.posture = g.pick(["park", "push", "maintain"]); // legacy mirror value: read-only seed
    if (g.chance(0.2)) team.folder = g.pick(["Backlog", "Studio"]);
    return team;
  });
  if (fault) {
    const t = g.pick(teams);
    if (g.chance(0.5) || !t.lanes?.length) teams.splice(g.int(0, teams.length), 0, { id: collide(t.id), lanes: [{ id: "art", controller: g.pick(["classic", "one-chat"]) }] });
    else t.lanes.push({ id: collide(g.pick(t.lanes).id), controller: g.pick(["classic", "one-chat"]) });
  }
  const obj = { teams };
  if (g.chance(0.5)) obj.folders = [{ name: "Backlog", asleep: true }, { name: "Studio", asleep: g.chance(0.3) }];
  else if (teams.some(t => t.folder === "Studio")) obj.folders = [{ name: "Backlog", asleep: true }, { name: "Studio", asleep: false }];
  if (g.chance(0.3)) obj.leadFlagTokens = 100000;
  return obj;
}
const faulted = reg => {
  const dup = rows => new Set((rows ?? []).map(r => String(r?.id).toLowerCase())).size !== (rows ?? []).length;
  return dup(reg.teams) || reg.teams.some(t => dup(t.lanes));
};

// ---- scheduler state ----
const ISO = ms => new Date(ms).toISOString();
const T0 = Date.parse("2026-12-18T15:00:00.000Z");
const WORK_STATES = ["queued", "queued", "active", "active", "active", "held", "parked", "blocked", "done", "evidence-ready"];

function genState(g, reg, { pendingJobs = true } = {}) {
  const config = { deliverSlots: g.int(1, 3), exploreSlots: g.int(1, 2), maxDeliverPerProject: 1 };
  const projectNames = [...reg.teams.map(t => t.id), ...(g.chance(0.4) ? ["orphan"] : [])];
  const work = {};
  const n = g.int(1, 8);
  for (let k = 0; k < n; k++) {
    const pname = g.pick(projectNames);
    const team = reg.teams.find(t => t.id === pname);
    const lane = team?.lanes?.length ? g.variant(g.pick(team.lanes).id) : g.pick(["art", "main"]);
    const st = g.pick(WORK_STATES);
    const workId = `wrk_inv${k}_${g.int(0x100000, 0xffffff).toString(16)}`;
    work[workId] = {
      workId, project: g.variant(pname), lane, kind: g.pick(["deliver", "deliver", "explore"]), promiseRef: null,
      authRevision: null, dependencies: [], checkpoints: [], writerProvenance: [], state: st,
      displacedBy: null, displacedAt: null, createdAt: ISO(T0 - (n - k) * 60000), parkedAt: null, resumedAt: null,
      heldAt: st === "held" ? ISO(T0 - 1000) : null, nextAction: null, lastPlayableRef: null, directionRef: null,
      verificationSha: null, updatedAt: ISO(T0 - 1000),
    };
  }
  // Respect capacity so allocation starts from a valid slot set.
  const active = [];
  for (const w of Object.values(work)) {
    if (w.state !== "active") continue;
    const peers = active.filter(a => a.kind === w.kind);
    const fits = peers.length < config[w.kind + "Slots"] &&
      (w.kind !== "deliver" || peers.filter(a => same(a.project, w.project)).length < config.maxDeliverPerProject);
    if (fits) active.push(w); else w.state = "queued";
  }
  const projects = {};
  for (const name of new Set([...Object.values(work).map(w => w.project), ...(g.chance(0.5) ? [g.pick(projectNames)] : [])])) {
    const key = name.toLowerCase();
    if (projects[key]) continue;
    const p = { project: name, held: false, parkedAt: null, resumedAt: null, heldAt: null };
    if (g.chance(0.5)) p.posture = g.pick(["push", "maintain", "maintain", "park"]);
    if (p.posture === "park") p.parkedAt = ISO(T0 - 5000);
    if (g.chance(0.15)) { p.held = true; p.heldAt = ISO(T0 - 4000); }
    projects[key] = p;
  }
  const state = { projects, work, events: [], opLog: {}, opOrder: [], pending: {}, config };
  if (g.chance(0.6)) state.slots = active.map(w => w.workId);
  const legacyJobs = new Set();
  if (pendingJobs) {
    for (const key of Object.keys(projects)) {
      const r = g.r();
      if (r > 0.2) continue;
      const mine = Object.values(work).filter(w => w.project.toLowerCase() === key && w.state === "active");
      const job = { id: `job_${key}_${g.int(1000, 9999)}`, project: projects[key].project, event: "hold", workId: null, release: true };
      if (r < 0.15) Object.assign(job, { workIds: mine.map(w => w.workId), lanes: [...new Set(mine.map(w => w.lane.toLowerCase()))] });
      else legacyJobs.add(job.id); // written before W2-2: no frozen scope
      projects[key].held = true;
      projects[key].heldAt = ISO(T0 - 3000);
      state.pending[key] = job;
    }
  }
  return { state, legacyJobs };
}

/** Live workers (and a few non-workers) labelled the way the runner labels them, incl. stale / foreign labels. */
function genAgents(g, reg, state) {
  const agents = [];
  let n = 0;
  const add = labels => agents.push({ id: `ag_${n++}`, status: "running", labels: { role: "worker", ...labels } });
  for (const w of Object.values(state.work)) {
    if (w.state !== "done" && g.chance(0.6)) add({ team: g.variant(w.project), lane: g.chance(0.1) ? "elsewhere" : g.variant(w.lane), "vs.work-id": w.workId });
    if (w.state !== "done" && g.chance(0.2)) {
      add({ team: g.variant(w.project), lane: g.variant(w.lane) });
      w.writerProvenance.push({ agentId: agents.at(-1).id, model: null, family: null, branch: null, sha: null, ts: ISO(T0 - 2000) });
    }
    if (w.state === "done" && g.chance(0.5)) add({ team: w.project, lane: w.lane, "vs.work-id": w.workId });
  }
  for (const t of reg.teams) {
    if (g.chance(0.4)) add({ team: g.variant(t.id), lane: g.variant(t.lanes?.[0]?.id ?? "art") }); // no work provenance
    if (g.chance(0.3)) add({ team: t.id, lane: t.lanes?.[0]?.id ?? "art", role: "lead" });
  }
  return agents;
}

function fakeBackend(agents, g) {
  const log = { cancels: [], violations: [] };
  const backend = {
    failRate: 0,
    async listAgents() { return agents.filter(a => !a.archivedAt).map(a => structuredClone(a)); },
    async cancelAgent(id) {
      if (g.r() < backend.failRate) throw Object.assign(new Error("runner offline (injected)"), { code: "RUNNER_OFFLINE", status: 503 });
      const a = agents.find(x => x.id === id);
      if (!a) log.violations.push(`cancel of unknown agent ${id}`);
      else if (a.archivedAt || a.cancelled) log.violations.push(`agent ${id} cancelled again or after it stopped`);
      if (a) a.cancelled = true;
      log.cancels.push({ id, op: backend.opIndex });
    },
    async updateAgent(id, patch) { const a = agents.find(x => x.id === id); if (a) a.labels = { ...a.labels, ...patch.labels }; },
    async archiveAgent(id) { const a = agents.find(x => x.id === id); if (a) a.archivedAt = "x"; },
  };
  return { backend, log };
}

// ---- write spy: every atomic rename / direct write onto the two watched files, with the bytes written ----
const realRename = fs.renameSync;
const realWrite = fs.writeFileSync;
const realRead = fs.readFileSync;
async function spyWrites(files, fn) {
  const watched = new Set(files.map(f => path.resolve(f)));
  const writes = [];
  fs.renameSync = function (src, dest, ...rest) {
    const d = path.resolve(String(dest));
    if (watched.has(d)) writes.push({ file: d, text: realRead(src, "utf8") });
    return realRename.call(fs, src, dest, ...rest);
  };
  fs.writeFileSync = function (dest, data, ...rest) {
    if (typeof dest === "string" && watched.has(path.resolve(dest))) writes.push({ file: path.resolve(dest), text: String(data) });
    return realWrite.call(fs, dest, data, ...rest);
  };
  syncBuiltinESMExports();
  try { return { value: await fn(), writes }; }
  catch (error) { return { error, writes }; }
  finally {
    fs.renameSync = realRename;
    fs.writeFileSync = realWrite;
    syncBuiltinESMExports();
  }
}

// ---- worlds + op sequences ----
const LIFECYCLE = ["hold", "unhold", "park", "resume", "posture", "work-hold", "work-unhold", "release"];
const CONTROLLER = ["setLaneController", "setProjectController", "revertAllControllers"];
const readText = f => { try { return realRead(f, "utf8"); } catch { return null; } };
// F2 r1 (L3): scheduler state minus every project's controllerRun (the one field a controller op may write).
const withoutRuns = text => {
  if (text == null) return null;
  const s = JSON.parse(text);
  for (const p of Object.values(s.projects ?? {})) delete p?.controllerRun;
  return JSON.stringify(s);
};
const core = text => {
  if (text == null) return null;
  const s = JSON.parse(text);
  return JSON.stringify({ projects: s.projects, work: s.work, slots: s.slots ?? null, config: s.config ?? null });
};

function makeWorld(g, { fault = false } = {}) {
  const home = fs.mkdtempSync(path.join(tmpdir(), "w2inv-"));
  const reg = genRegistry(g, { fault });
  const teamsPath = path.join(home, "teams.json");
  const { text } = formatRegistry(g, reg);
  realWrite(teamsPath, text);
  const { state, legacyJobs } = genState(g, reg);
  const agents = genAgents(g, reg, state);
  const statePath = path.join(home, "studio-scheduler", "state.json");
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  realWrite(statePath, JSON.stringify(state) + "\n");
  const { backend, log } = fakeBackend(agents, g);
  let clock = T0;
  const opts = { homeDir: home, rootDir: home, appendLog: () => {}, backend, now: () => (clock += 1000) };
  return { home, reg, teamsPath, statePath, state, legacyJobs, agents, backend, log, opts };
}

function genOps(g, world) {
  const workIds = Object.keys(world.state.work);
  const projects = [...world.reg.teams.map(t => t.id), "orphan", ...Object.values(world.state.work).map(w => w.project)];
  const ops = [];
  for (let k = g.int(1, 5); k > 0; k--) {
    const kind = g.pick([...LIFECYCLE, ...LIFECYCLE, ...CONTROLLER]);
    const op = { kind, key: `k${ops.length}_${g.int(0, 1e6)}` };
    if (["work-hold", "work-unhold", "release"].includes(kind)) op.workId = g.chance(0.9) && workIds.length ? g.pick(workIds) : "wrk_missing";
    else if (CONTROLLER.includes(kind)) {
      const team = g.pick(world.reg.teams);
      op.teamId = g.chance(0.85) ? g.variant(team.id) : "nosuch";
      op.laneId = team.lanes?.length ? g.variant(g.pick(team.lanes).id) : "art";
      op.controller = g.pick(["classic", "one-chat"]);
    } else op.project = g.variant(g.pick(projects));
    if (kind === "posture") op.posture = g.pick(["push", "maintain", "park"]);
    if (kind === "resume" && g.chance(0.5)) op.posture = g.pick(["push", "maintain"]);
    op.failRate = g.pick([0, 0, 0, 0.5, 1]);
    ops.push(op);
  }
  return ops;
}

async function invoke(op, world) {
  const { opts } = world;
  const base = { idempotencyKey: op.key };
  switch (op.kind) {
    case "hold": return scheduler.holdHere({ ...base, project: op.project }, opts);
    case "unhold": return scheduler.unhold({ ...base, project: op.project }, opts);
    case "park": return scheduler.parkProject({ ...base, project: op.project }, opts);
    case "resume": return scheduler.resumeProject({ ...base, project: op.project, ...(op.posture && { posture: op.posture }) }, opts);
    case "posture": return scheduler.setProjectPosture({ ...base, project: op.project, posture: op.posture }, opts);
    case "work-hold": return scheduler.holdHere({ ...base, workId: op.workId }, opts);
    case "work-unhold": return scheduler.unhold({ ...base, workId: op.workId }, opts);
    case "release": return allocator.markWorkBlocked(op.workId, { ...base, reason: "inv-release" }, opts);
    default: {
      const body = { op: op.kind, teamId: op.teamId, ...(op.kind === "setLaneController" && { laneId: op.laneId }),
        ...(op.kind !== "revertAllControllers" && { controller: op.controller }) };
      // F2 r1 (L3): the production PATCH hook (vibesquad-api handleTeamsPatch) mints / clears the controller-run id.
      const r = await teamsFile.patchTeamsRegistryAsync(body, world.home, world.teamsPath, {
        controllerRun: (action, teamId) => scheduler.setControllerRun(teamId, action, opts) });
      if (r.status !== 200) throw Object.assign(new Error(r.body?.error ?? "refused"), { status: r.status, body: r.body });
      return r.body;
    }
  }
}

/**
 * I3 forced share (review L1): give the world an active work item of an unpaused Squad with a live worker labelled for
 * it, and lead the op sequence with a healthy-runner hold of that Squad, so the release path really cancels a worker.
 */
function forceCancellable(g, world, ops) {
  const { state, reg } = world;
  const team = g.pick(reg.teams);
  const key = team.id.toLowerCase();
  // An unpaused Squad: the hold op is what releases its work (a paused Squad's hold may be a no-op).
  delete team.direction;
  delete team.posture;
  delete team.folder;
  realWrite(world.teamsPath, formatRegistry(g, reg).text);
  const lane = team.lanes?.length ? team.lanes[0].id : "art";
  const kind = "explore"; // no per-project cap: one more slot keeps the slot set valid
  const workId = `wrk_force_${g.int(0x100000, 0xffffff).toString(16)}`;
  state.work[workId] = {
    ...structuredClone(Object.values(state.work)[0]), workId, project: team.id, lane, kind, state: "active",
    promiseRef: null, authRevision: null, dependencies: [], checkpoints: [], writerProvenance: [], heldAt: null,
    displacedBy: null, displacedAt: null, createdAt: ISO(T0 - 30000), updatedAt: ISO(T0 - 1000),
  };
  state.config.exploreSlots = Object.values(state.work).filter(w => w.state === "active" && w.kind === "explore").length;
  if (state.slots) state.slots.push(workId);
  state.projects[key] = { project: team.id, held: false, parkedAt: null, resumedAt: null, heldAt: null, posture: "maintain" };
  delete state.pending[key];
  realWrite(world.statePath, JSON.stringify(state) + "\n");
  world.forced = { workId, agentId: `ag_force_${workId}` };
  world.agents.push({ id: world.forced.agentId, status: "running", labels: { role: "worker", team: g.variant(team.id), lane: g.variant(lane), "vs.work-id": workId } });
  ops.unshift({ kind: "hold", key: `force_${g.int(0, 1e6)}`, project: g.variant(team.id), failRate: 0 });
}

/** Run one random world + op sequence; return the per-op trace (bytes before/after, writes, outcome, cancels). */
async function simulate(g, { fault = false, forceCancel = false } = {}) {
  const world = makeWorld(g, { fault });
  const ops = genOps(g, world);
  if (forceCancel) forceCancellable(g, world, ops);
  const trace = [];
  for (const [index, op] of ops.entries()) {
    world.backend.failRate = op.failRate;
    world.backend.opIndex = index;
    const before = { state: readText(world.statePath), teams: readText(world.teamsPath) };
    const cancelsBefore = world.log.cancels.length;
    const { value, error, writes } = await spyWrites([world.statePath, world.teamsPath], () => invoke(op, world));
    const after = { state: readText(world.statePath), teams: readText(world.teamsPath) };
    trace.push({ index, op, before, after, value, error, writes, cancels: world.log.cancels.slice(cancelsBefore) });
  }
  return { world, ops, trace };
}

// Shared across I1/I2/I3/I8: one simulation per case, computed lazily by whichever of them runs first. A forced
// (cancellable-worker) simulation is its own seed stream, so the unforced cases stay as they were.
const simCache = new Map();
function sim(i, fault = false, forceCancel = false) {
  const k = `${i}:${fault}:${forceCancel}`;
  if (!simCache.has(k)) {
    simCache.set(k, simulate(gen(`${fault ? "sim-fault" : "sim"}${forceCancel ? "-force" : ""}`, i), { fault, forceCancel }));
  }
  return simCache.get(k);
}
// I3: every FORCE_SHARE-th case is a forced cancellable-worker world (>= 1 forced case in any run of >= 1 case).
const FORCE_SHARE = 3;
const opProject = (t, before) => {
  if (t.op.project) return t.op.project;
  const s = before && JSON.parse(before);
  return s?.work?.[t.op.workId]?.project ?? null;
};
const isLifecycle = t => LIFECYCLE.includes(t.op.kind);
const where = t => `op#${t.index} ${JSON.stringify(t.op)} -> ${t.error ? `threw ${t.error.status ?? ""} ${t.error.message}` : "ok"}`;

/**
 * I7 forced share (review L1): real slot pressure. A clean Squad (no direction, not asleep, unheld, no pending job) gets
 * an active Explore item if the pool has none, the Explore pool is made exactly full, and a queued Explore item of that
 * Squad waits. Explore has no per-project cap, so the queued item fits the pool once any incumbent yields.
 */
function forcePressure(g, reg, state) {
  const id = `free${g.int(0, 99)}`;
  reg.teams.push({ id, lanes: [{ id: "art" }] });
  const key = id.toLowerCase();
  state.projects[key] = { project: id, held: false, parkedAt: null, resumedAt: null, heldAt: null, posture: "maintain" };
  delete state.pending[key];
  const make = (suffix, st) => {
    const workId = `wrk_press_${suffix}_${g.int(0x100000, 0xffffff).toString(16)}`;
    state.work[workId] = {
      ...structuredClone(Object.values(state.work)[0]), workId, project: id, lane: "art", kind: "explore", state: st,
      promiseRef: null, authRevision: null, dependencies: [], checkpoints: [], writerProvenance: [], heldAt: null,
      displacedBy: null, displacedAt: null, createdAt: ISO(T0 - 20000), updatedAt: ISO(T0 - 1000),
    };
    return workId;
  };
  const active = () => Object.values(state.work).filter(w => w.state === "active" && w.kind === "explore");
  if (!active().length) {
    const w = make("a", "active");
    if (state.slots) state.slots.push(w);
  }
  state.config.exploreSlots = active().length;
  make("q", "queued");
}

// ---- I3 oracle: the frozen release scope of every committed op (and of the generated pending jobs) ----
/** Work records an accepted op released at its commit: checkpointed by the scheduler, or moved out of `active`. */
function releasedAtCommit(beforeText, afterText) {
  if (!beforeText || !afterText) return [];
  const b = JSON.parse(beforeText).work, a = JSON.parse(afterText).work;
  const out = [];
  for (const [id, w] of Object.entries(b)) {
    const x = a[id];
    if (!x || w.state === "done") continue;
    const checkpointed = (x.checkpoints?.length ?? 0) > (w.checkpoints?.length ?? 0) && x.checkpoints.at(-1)?.actor === "scheduler";
    const demoted = w.state === "active" && x.state !== "active";
    if (checkpointed || demoted) out.push(w);
  }
  return out;
}
function provenance(agent, works) {
  const label = agent.labels?.["vs.work-id"];
  if (label) return works[label] ?? null;
  return Object.values(works).find(w => w.writerProvenance?.some(p => p.agentId === agent.id)) ?? null;
}

// =====================================================================================================================
describe("One Chat W2-2 invariants (seeded property harness)", () => {
  it("I1 atomic op: a lifecycle op never writes teams.json, a controller op never writes state.json, one committing write", opt("I1"), async () => {
    await property("I1", "I1", async (_g, i) => {
      const { trace } = await sim(i);
      for (const t of trace) {
        const stateChanged = t.before.state !== t.after.state;
        const teamsChanged = t.before.teams !== t.after.teams;
        if (isLifecycle(t)) {
          assert.ok(!teamsChanged, `${where(t)}: lifecycle op changed teams.json`);
          assert.equal(t.writes.filter(w => w.file.endsWith("teams.json")).length, 0, `${where(t)}: lifecycle op wrote teams.json`);
          // Exactly one write carries the op's state change (later writes may only settle pending effects).
          let prev = t.before.state, changing = 0;
          for (const w of t.writes.filter(w => w.file.endsWith("state.json"))) {
            if (core(w.text) !== core(prev)) changing++;
            prev = w.text;
          }
          assert.ok(changing <= 1, `${where(t)}: ${changing} state.json writes changed scheduler state`);
        } else {
          // F2 r1 (L3): a controller op touches state.json only to mint / clear its own project's controllerRun, in at
          // most one write; every other scheduler field stays byte-for-byte as it was.
          assert.equal(withoutRuns(t.after.state), withoutRuns(t.before.state), `${where(t)}: controller op changed scheduler state beyond controllerRun`);
          const runWrites = t.writes.filter(w => w.file.endsWith("state.json"));
          assert.ok(runWrites.length <= 1, `${where(t)}: controller op wrote state.json ${runWrites.length} times`);
          if (stateChanged) {
            const b = JSON.parse(t.before.state).projects, a = JSON.parse(t.after.state).projects;
            const moved = Object.keys({ ...b, ...a }).filter(k => JSON.stringify(b[k]?.controllerRun) !== JSON.stringify(a[k]?.controllerRun));
            assert.deepEqual(moved, [String(t.op.teamId).toLowerCase()], `${where(t)}: controller op moved another project's run`);
          }
          assert.ok(t.writes.filter(w => w.file.endsWith("teams.json")).length <= 1, `${where(t)}: controller op wrote teams.json twice`);
          if (t.error) assert.ok(!teamsChanged, `${where(t)}: refused controller op changed teams.json`);
        }
      }
    });
  });

  it("I2 accepted means committed: ok => on disk; a throw never follows a commit; effects retry once, live workers only", opt("I2"), async () => {
    await property("I2", "I2", async (_g, i) => {
      const { world, trace } = await sim(i);
      for (const t of trace.filter(isLifecycle)) {
        if (t.error) {
          assert.equal(core(t.after.state), core(t.before.state),
            `${where(t)}: op threw after its state change was committed (effect failure reported as op failure)`);
          continue;
        }
        const s = JSON.parse(t.after.state);
        const project = opProject(t, t.before.state);
        const p = project && s.projects[project.toLowerCase()];
        const w = t.op.workId && s.work[t.op.workId];
        const k = t.op.kind;
        if (k === "hold") assert.equal(p?.held, true, `${where(t)}: ok hold not on disk`);
        if (k === "unhold") assert.equal(p?.held, false, `${where(t)}: ok unhold not on disk`);
        if (k === "park") assert.equal(p?.posture, "park", `${where(t)}: ok park not on disk`);
        if (k === "posture") assert.equal(p?.posture, t.op.posture, `${where(t)}: ok posture not on disk`);
        if (k === "resume") assert.ok(p && p.posture !== "park" && !p.held, `${where(t)}: ok resume not on disk`);
        if (k === "work-hold") assert.equal(w?.state, "held", `${where(t)}: ok work hold not on disk`);
        // R7 triage: the unheld item may be granted a free slot in the same commit (queued -> active).
        if (k === "work-unhold") assert.ok(["queued", "blocked", "active"].includes(w?.state), `${where(t)}: ok work unhold not on disk (${w?.state})`);
        if (k === "release") assert.equal(w?.state, "blocked", `${where(t)}: ok release not on disk`);
      }
      assert.deepEqual(world.log.violations, [], "release cancelled a worker twice or after it stopped");
      // A later op (healthy runner) retries what is still pending: replay each op, then touch every pending project.
      world.backend.failRate = 0;
      for (const t of trace) await invoke(t.op, world).catch(() => {});
      for (const key of Object.keys(JSON.parse(readText(world.statePath)).pending ?? {})) {
        await scheduler.unhold({ project: key, idempotencyKey: `sweep-${key}` }, world.opts).catch(() => {});
      }
      assert.deepEqual(world.log.violations, [], "retry cancelled a worker twice or after it stopped");
      const left = Object.values(JSON.parse(readText(world.statePath)).pending ?? {})
        .filter(job => ![...world.legacyJobs].some(id => JSON.stringify(job).includes(id)));
      assert.deepEqual(left, [], "effects still pending after a healthy retry");
    });
  });

  it("I3 release scope frozen: cancels ⊆ committed {workIds, lanes}; never another Squad, a done record or a non-worker", opt("I3"), async () => {
    await property("I3", "I3", async (_g, i) => {
      const { world, trace } = await sim(i, false, i % FORCE_SHARE === 0);
      // Generated pending jobs: frozen scope = their workIds x lanes; legacy (scope-less) jobs cancel nothing.
      const initial = world.state.work;
      const allowed = new Set();
      for (const job of Object.values(world.state.pending)) {
        if (!Array.isArray(job.workIds)) continue;
        for (const id of job.workIds) if (initial[id] && job.lanes.includes(initial[id].lane.toLowerCase())) allowed.add(id);
      }
      const byId = new Map(world.agents.map(a => [a.id, a]));
      for (const t of trace) {
        for (const w of releasedAtCommit(t.before.state, t.after.state)) allowed.add(w.workId);
        const works = JSON.parse(t.before.state ?? "{}").work ?? {};
        for (const c of t.cancels) {
          const a = byId.get(c.id);
          assert.equal(a.labels.role, "worker", `${where(t)}: cancelled non-worker ${c.id}`);
          const w = provenance(a, { ...initial, ...works });
          assert.ok(w, `${where(t)}: cancelled ${c.id} ${JSON.stringify(a.labels)} with no work provenance`);
          assert.ok(same(a.labels.team, w.project), `${where(t)}: cancelled ${c.id} of another Squad`);
          assert.notEqual(w.state, "done", `${where(t)}: cancelled ${c.id} of done record ${w.workId}`);
          assert.ok(allowed.has(w.workId), `${where(t)}: cancelled ${c.id} (work ${w.workId}) outside every committed release scope`);
          assert.ok(same(a.labels.lane, w.lane), `${where(t)}: cancelled ${c.id} in lane ${a.labels.lane}, work ${w.workId} is in ${w.lane}`);
        }
      }
      // A forced case must really exercise the release: the leading healthy hold cancels the forced worker.
      if (world.forced) {
        assert.ok(trace[0].cancels.some(c => c.id === world.forced.agentId),
          `forced case: ${where(trace[0])} did not cancel its live worker ${world.forced.agentId} (work ${world.forced.workId})`);
      }
      // checked = cases where some worker was actually cancelled (a case with no cancel proves nothing here).
      return trace.some(t => t.cancels.length) ? undefined : "vacuous";
    });
  });

  describe("I4 one resolver", () => {
    it("I4 grep: no teams.find / lanes.find / same(t.id outside registry-resolve.mjs", opt("I4"), t => {
      const files = ["studio-scheduler.mjs", "studio-allocator.mjs", "restart-request.mjs", "return-digest.mjs", "identity.mjs"];
      const re = /\b(?:teams|lanes)\??\.find\s*\(|\bsame\(\s*t\.id\b/;
      const hits = [];
      for (const f of files) {
        realRead(path.join(ROOT, "server", f), "utf8").split("\n").forEach((line, n) => {
          const s = line.trim();
          if (s.startsWith("//") || s.startsWith("*")) return;
          if (re.test(line)) hits.push(`server/${f}:${n + 1}: ${s.slice(0, 100)}`);
        });
      }
      if (gated(t, "I4 grep", resolverReady, "R1 server/registry-resolve.mjs", `${hits.length} lookups today: ${hits.map(h => h.split(": ")[0]).join(", ")}`)) return;
      assert.deepEqual(hits, [], "registry lookups outside registry-resolve.mjs");
    });

    it("I4 fault: a case-colliding registry refuses every write entry with 409 REGISTRY_AMBIGUOUS and grants nothing", opt("I4"), async t => {
      if (gated(t, "I4 fault", resolverReady, "R1 server/registry-resolve.mjs")) return;
      await property("I4", "I4-fault", async g => {
        const world = makeWorld(g, { fault: true });
        const activeBefore = new Set(Object.values(world.state.work).filter(w => w.state === "active").map(w => w.workId));
        const anyWork = Object.keys(world.state.work)[0] ?? "wrk_missing";
        const team = g.pick(world.reg.teams);
        const entries = [
          ...genOps(g, world).map(op => ["op " + op.kind, () => invoke(op, world)]),
          ["createWork", () => scheduler.createWork({ project: team.id, lane: "art", kind: "deliver" }, world.opts)],
          ["allocateSlots", () => allocator.allocateSlots({}, world.opts)],
          ["setStudioCaps", () => allocator.setStudioCaps({ deliverSlots: 3 }, world.opts)],
          ["unblockWork", () => allocator.unblockWork(anyWork, {}, world.opts)],
          ["setDirection", () => invokePatch(world, { op: "setDirection", teamId: team.id, direction: { priority: "push" } })],
        ];
        for (const [name, run] of entries) {
          const before = { s: readText(world.statePath), t: readText(world.teamsPath) };
          let err = null;
          try { await run(); } catch (e) { err = e; }
          const text = `${err?.code ?? ""} ${err?.message ?? ""} ${JSON.stringify(err?.body ?? {})}`;
          assert.ok(err && err.status === 409 && /REGISTRY_AMBIGUOUS/.test(text), `${name}: expected 409 REGISTRY_AMBIGUOUS, got ${err ? `${err.status} ${text}` : "ok"}`);
          assert.equal(readText(world.statePath), before.s, `${name}: refused write changed state.json`);
          assert.equal(readText(world.teamsPath), before.t, `${name}: refused write changed teams.json`);
        }
        const granted = Object.values(JSON.parse(readText(world.statePath)).work).filter(w => w.state === "active" && !activeBefore.has(w.workId));
        assert.deepEqual(granted.map(w => w.workId), [], "a faulted registry granted work");
      });
    });
  });

  it("I5 PATCH bytes: untouched rows byte-identical (else canonical); JSON.parse(out) equals the planned next", opt("I5"), async () => {
    const plan = typeof teamsFile.planTeamsPatch === "function" ? teamsFile.planTeamsPatch : null;
    await property("I5", "I5", async g => {
      const home = fs.mkdtempSync(path.join(tmpdir(), "w2inv5-"));
      const file = path.join(home, "teams.json");
      const reg = genRegistry(g, { fault: g.chance(0.1) });
      const { text, style } = formatRegistry(g, reg, { allowDupKey: true });
      realWrite(file, text);
      const team = g.pick(reg.teams);
      const op = g.pick([
        { op: "setLaneController", teamId: g.variant(team.id), laneId: g.variant(team.lanes?.[0]?.id ?? "art"), controller: g.pick(["classic", "one-chat"]) },
        { op: "setProjectController", teamId: g.variant(team.id), controller: g.pick(["classic", "one-chat"]) },
        { op: "revertAllControllers", teamId: g.variant(team.id) },
        { op: "setDirection", teamId: team.id, direction: { priority: g.pick(["push", "maintain", "park"]) } },
        { op: "setTeamFolder", teamId: team.id, folder: g.pick([null, "Backlog"]) },
        { op: "createFolder", name: `F${g.int(0, 99)}`, asleep: g.chance(0.5) },
      ]);
      const r = await teamsFile.patchTeamsRegistryAsync(op, home, file);
      const out = readText(file);
      if (process.env.VS_TEST_INV_DEBUG === "1") console.log(`# I5 debug ${JSON.stringify({ op, status: r.status, text, out })}`);
      if (r.status !== 200 || out === text) {
        assert.equal(out, text, `${op.op} -> ${r.status}: refused or no-op PATCH changed bytes`);
        return r.status === 400 && /unknown op/.test(r.body?.error ?? "") ? "vacuous" : undefined;
      }
      const cur = JSON.parse(text);
      const planned = plan ? plan(op, cur) : modelPatch(op, cur);
      if (!planned || planned.error || planned.noop) return "vacuous"; // model cannot judge this op on this code
      const next = JSON.parse(out);
      assert.deepEqual(next.teams, planned.teams, `${op.op}: written teams differ from the planned next`);
      if (planned.folders) assert.deepEqual(next.folders, planned.folders, `${op.op}: written folders differ from the planned next`);
      const a = rowSpans(text), b = rowSpans(out);
      if (a && b && a.length === b.length && a.length === planned.teams.length) {
        a.forEach((span, k) => {
          // R7 triage: the row the op addresses is "touched" even when its value comes out equal (a setLaneController to
          // the value it already has, setTeamFolder null on a folderless row): the splicer may re-serialize it.
          const addressed = typeof op.teamId === "string" && same(cur.teams[k]?.id, op.teamId);
          const untouched = !addressed && JSON.stringify(cur.teams[k]) === JSON.stringify(planned.teams[k]);
          if (untouched) assert.equal(out.slice(...b[k]), text.slice(...span), `${JSON.stringify(op)}: untouched row ${k} (${cur.teams[k].id}) changed bytes [${style}] ${JSON.stringify(text.slice(...span)).slice(0, 160)} -> ${JSON.stringify(out.slice(...b[k])).slice(0, 160)}`);
        });
      } else {
        assert.equal(out, JSON.stringify(next, null, 2) + "\n", `${op.op}: non-splice output is not canonical`);
      }
    });
  });

  describe("I6 one pause rule", () => {
    it("I6 static: restart-request and return-digest do not re-derive the pause rule", opt("I6"), t => {
      const hits = [];
      for (const f of ["restart-request.mjs", "return-digest.mjs"]) {
        realRead(path.join(ROOT, "server", f), "utf8").split("\n").forEach((line, n) => {
          if (!/^\s*(\/\/|\*)/.test(line) && /posture\s*===\s*["']park["']/.test(line)) hits.push(`server/${f}:${n + 1}: ${line.trim().slice(0, 100)}`);
        });
      }
      if (gated(t, "I6 static", !!projectPause, "R5 projectPause()", `${hits.length} re-derivations today`)) return;
      assert.deepEqual(hits, [], "the pause rule is re-derived outside projectPause");
    });

    it("I6 agree: eligible, spawn gate, isWorkWakeBlocked, restart-request and return-digest agree with projectPause", opt("I6"), async t => {
      if (gated(t, "I6 agree", !!projectPause, "R5 projectPause()")) return;
      // VS_TEST_INV_FORCE on code without projectPause judges the readers against the §2 model (diagnostics).
      const pause = projectPause ?? modelProjectPause;
      const rr = { skipped: 0, asked: 0 };
      await property("I6", "I6", async (g, i) => {
        const world = makeWorld(g);
        const state = JSON.parse(readText(world.statePath));
        state.pending = {}; // a pending job hides a project from allocation; pause agreement is judged without one
        realWrite(world.statePath, JSON.stringify(state) + "\n");
        const cfg = { teams: world.reg.teams, folders: world.reg.folders ?? teamsFile.foldersOf({}) };
        const reg = resolver?.loadRegistry ? resolver.loadRegistry(cfg) : cfg;
        const projects = [...new Set([...world.reg.teams.map(x => g.variant(x.id)), ...Object.keys(state.projects)])];
        // restart-request (review L1): the real loop path (createRestartRequestLoop tick -> projectPause at
        // server/restart-request.mjs run()) must skip exactly the paused Squads' idle leads, and ask every other one.
        // Its own asleep-folder read is stubbed empty so only its projectPause call can skip a lead.
        const leadRows = world.reg.teams.filter(x => x.lanes?.length);
        if (leadRows.length) {
          const leads = leadRows.map((x, k) => ({ id: `rn-inv-lead${k}`, title: `rn-inv-lead${k} · t`, status: "idle", cwd: "",
            labels: { team: x.id, lane: x.lanes[0].id, role: "lead" }, createdAt: "2026-12-18T00:00:00Z" }));
          const sends = [];
          createRestartRequest(world.home, { tip: "abc1234def", requestedBy: "rn-inv-requester", needs: "server-restart", now: T0 });
          const loop = createRestartRequestLoop({
            home: world.home, rootDir: world.home, teams: () => world.reg.teams, now: () => T0,
            listAgents: async () => leads, heldList: async () => null, asleepTeams: () => [], pauseRegistry: () => reg,
            runVs: async args => { if (args[0] === "send") sends.push(args[1]); return { ok: true }; },
            sync: async req => ({ ok: true, commit: req?.tip ?? null, built: true }), fire: async () => ({ ok: true }),
          });
          await loop.tick();
          for (const [k, x] of leadRows.entries()) {
            const { paused, reasons } = pause(state, reg, x.id);
            rr[paused ? "skipped" : "asked"]++;
            assert.equal(!sends.includes(`rn-inv-lead${k}`), paused,
              `restart-request disagrees for ${x.id} (projectPause ${paused}${reasons?.length ? ` ${reasons.join("+")}` : ""}): lead ${sends.includes(`rn-inv-lead${k}`) ? "asked" : "skipped"}`);
          }
        }
        for (const project of projects) {
          const { paused: want, reasons } = pause(state, reg, project);
          const row = world.reg.teams.find(x => same(x.id, project));
          const facts = JSON.stringify({ direction: row?.direction, teamPosture: row?.posture, folder: row?.folder,
            saved: state.projects[project.toLowerCase()] && (({ posture, held }) => ({ posture, held }))(state.projects[project.toLowerCase()]) });
          const why = `${project} (projectPause ${want}${reasons?.length ? ` ${reasons.join("+")}` : ""}) ${facts}`;
          // R7 triage: every reader gets the generated registry (teamsConfig); world.opts alone reads no teams file.
          const opts = { ...world.opts, teamsConfig: cfg };
          // eligible: a queued item of the project, unscoped allocation on a clone
          const clone = structuredClone(state);
          const probe = `wrk_probe_${project}`;
          clone.work[probe] = { ...Object.values(state.work)[0], workId: probe, project, lane: "art", kind: "explore", state: "queued", dependencies: [], checkpoints: [], writerProvenance: [], createdAt: ISO(T0) };
          clone.projects[project.toLowerCase()] ??= { project, held: false };
          let error = null;
          try { allocator.reconcileSlots(clone, cfg, ISO(T0), opts); } catch (e) { error = e; }
          const code = (clone.denied ?? []).find(d => d.workId === probe)?.code;
          assert.equal(code === "PROJECT_PAUSED", want, `eligible disagrees for ${why}: ${code ?? (error ? `threw ${error.message}` : "granted")}`);
          const gate = allocator.checkStudioSpawnGate({ ...opts, team: project, lane: "art", role: "worker", profile: "Implement" });
          assert.equal(gate.code === "PROJECT_PAUSED", want, `spawn gate disagrees for ${why}: ${gate.code ?? "allowed"}`);
          const items = Object.values(state.work).filter(w => same(w.project, project));
          if (!items.some(w => w.state === "held")) {
            assert.equal(scheduler.isWorkWakeBlocked({ project }, { ...opts, state }), want, `isWorkWakeBlocked disagrees for ${why}`);
          }
          if (i % 25 === 0 && world.reg.teams.some(x => same(x.id, project))) {
            const { buildReturnDigest } = await import("../server/return-digest.mjs");
            const prev = process.env.VIBESQUAD_TEAMS_FILE;
            process.env.VIBESQUAD_TEAMS_FILE = world.teamsPath;
            try {
              const digest = await buildReturnDigest({ project, rootDir: world.home, homeDir: world.home, backend: { listAgents: async () => [] }, now: T0 });
              const s = digest.projects[0].status;
              const shown = s.paused ?? (s.posture === "park" || s.held || s.asleep);
              if (s.paused !== undefined || !items.some(w => w.state === "held")) assert.equal(Boolean(shown), want, `return-digest disagrees for ${why}: ${JSON.stringify(s)}`);
            } finally {
              if (prev === undefined) delete process.env.VIBESQUAD_TEAMS_FILE; else process.env.VIBESQUAD_TEAMS_FILE = prev;
            }
          }
        }
      });
      console.log(`# I6 restart-request leg: seed=${SEED} leads skipped(paused)=${rr.skipped} asked(unpaused)=${rr.asked}`);
      if (ONE == null && !ALLOW_VACUOUS) assert.ok(rr.skipped > 0 && rr.asked > 0, `I6 restart-request leg saw no ${rr.skipped ? "unpaused" : "paused"} Squad lead`);
    });
  });

  it("I7 pressure => allocation: hasStudioSlotPressure(w) implies an unscoped reconcile grants a queued item in w's pool once w yields", opt("I7"), async () => {
    await property("I7", "I7", async (g, i) => {
      const forced = i % FORCE_SHARE === 0;
      const reg = genRegistry(g, { fault: !forced && g.chance(0.1) });
      const { state } = genState(g, reg);
      for (const job of Object.values(state.pending)) delete job.fresh;
      if (forced) forcePressure(g, reg, state);
      const cfg = { teams: reg.teams, folders: reg.folders ?? teamsFile.foldersOf({}) };
      const opts = { teamsConfig: cfg, homeDir: tmpdir() };
      let checked = 0;
      for (const w of Object.values(state.work).filter(x => x.state === "active")) {
        if (!allocator.hasStudioSlotPressure(structuredClone(state), w, opts)) continue;
        checked++;
        const clone = structuredClone(state);
        clone.work[w.workId].state = "blocked"; // the incumbent yields its slot
        const queued = new Set(Object.values(clone.work).filter(x => x.state === "queued" && x.kind === w.kind).map(x => x.workId));
        let error = null;
        try { allocator.reconcileSlots(clone, cfg, ISO(T0), opts); } catch (e) { error = e; }
        const granted = [...queued].filter(id => clone.work[id].state === "active");
        assert.ok(!error && granted.length > 0,
          `pressure on ${w.workId} (${w.kind} ${w.project}) but allocation granted nothing in its pool${error ? `: ${error.message}` : ""}`);
      }
      if (forced) assert.ok(checked > 0, "forced case: a full Explore pool with an eligible queued item showed no pressure");
      return checked ? undefined : "vacuous";
    });
  });

  it("I8 scoped ops stay in scope: other Squads' work byte-identical except grants within A's net vacated slots", opt("I8"), async () => {
    await property("I8", "I8", async (_g, i) => {
      const { trace } = await sim(i);
      // R7 triage: `release` (allocator markWorkBlocked) is a work op with an UNSCOPED reconcile by design (like
      // allocateSlots: it re-judges every Squad), not one of the scoped lifecycle ops (§2: hold/unhold/park/posture/resume).
      for (const t of trace.filter(t => isLifecycle(t) && t.op.kind !== "release")) {
        if (!t.before.state || !t.after.state) continue;
        const A = opProject(t, t.before.state);
        if (!A) continue;
        const b = JSON.parse(t.before.state).work, a = JSON.parse(t.after.state).work;
        const mine = w => same(w.project, A);
        const net = {};
        for (const [id, w] of Object.entries(b)) {
          if (!mine(w) || !a[id]) continue;
          if (w.state === "active" && a[id].state !== "active") net[w.kind] = (net[w.kind] ?? 0) + 1;
          if (w.state !== "active" && a[id].state === "active") net[w.kind] = (net[w.kind] ?? 0) - 1;
        }
        const grants = {};
        for (const [id, w] of Object.entries(b)) {
          if (mine(w)) continue;
          const x = a[id];
          if (JSON.stringify(x) === JSON.stringify(w)) continue;
          const { state: _s, updatedAt: _u, authRevision: _r, staleAuthRevision: _st, ...restB } = w;
          const { state: _s2, updatedAt: _u2, authRevision: _r2, staleAuthRevision: _st2, ...restA } = x ?? {};
          const isGrant = w.state === "queued" && x?.state === "active" && JSON.stringify(restA) === JSON.stringify(restB);
          assert.ok(isGrant, `${where(t)}: op on ${A} changed ${w.project}'s work ${id} (${w.state} -> ${x?.state})`);
          grants[w.kind] = (grants[w.kind] ?? 0) + 1;
        }
        for (const [kind, n] of Object.entries(grants)) {
          assert.ok(n <= Math.max(0, net[kind] ?? 0), `${where(t)}: op on ${A} granted ${n} ${kind} slot(s) to other Squads, net vacated ${net[kind] ?? 0}`);
        }
      }
    });
  });

  describe("I9 controller derived", () => {
    it("I9a laneControllerOf === effectiveLaneController(resolveLane(...)), case variants and faulted registries", opt("I9"), async t => {
      if (gated(t, "I9a", resolverReady && HAS_PROJECT_CONTROLLER, "R1 server/registry-resolve.mjs loadRegistry/resolveTeam/resolveLane")) return;
      const res = resolverReady ? resolver : modelResolver; // model = VS_TEST_INV_FORCE diagnostics on code without R1
      await property("I9", "I9a", async g => {
        const cfg = genRegistry(g, { fault: g.chance(0.25) });
        const reg = res.loadRegistry(cfg);
        if (faulted(cfg)) assert.ok(reg.faults?.length > 0, "a case-colliding registry loaded without faults");
        for (let k = 0; k < 6; k++) {
          const team = g.pick(cfg.teams);
          const teamId = g.chance(0.9) ? g.variant(team.id) : "nosuch";
          const laneId = team.lanes?.length && g.chance(0.85) ? g.variant(g.pick(team.lanes).id) : "nolane";
          const r = res.resolveLane(reg, teamId, laneId);
          const want = faulted(cfg) || r.kind !== "found" ? "classic" : teamsFile.effectiveLaneController(r.team, r.lane);
          assert.equal(teamsFile.laneControllerOf(teamId, laneId, cfg), want, `laneControllerOf(${teamId}, ${laneId}) ${JSON.stringify(r.kind)} registryFaulted=${faulted(cfg)}`);
        }
      });
    });

    it("I9b revert-all: every lane ends classic in one write; the listener fires once per lane that was effectively one-chat", opt("I9"), async t => {
      const probe = await probeOp({ op: "revertAllControllers", teamId: "x" });
      if (gated(t, "I9b", probe, "W2-1 revertAllControllers PATCH op")) return;
      const effective = (team, lane) => HAS_PROJECT_CONTROLLER ? teamsFile.effectiveLaneController(team, lane) : (lane?.controller === "one-chat" ? "one-chat" : "classic");
      await property("I9", "I9b", async g => {
        const home = fs.mkdtempSync(path.join(tmpdir(), "w2inv9-"));
        const file = path.join(home, "teams.json");
        const reg = genRegistry(g);
        realWrite(file, formatRegistry(g, reg).text);
        const team = g.pick(reg.teams);
        const expected = (team.lanes ?? []).filter(l => effective(team, l) === "one-chat").map(l => `${team.id}/${l.id}`).sort();
        const fired = [];
        const off = teamsFile.onClassicRestored((_f, teamId, laneId) => fired.push(`${teamId}/${laneId}`));
        let r, writes;
        try {
          ({ value: r, writes } = await spyWrites([file], () => teamsFile.patchTeamsRegistryAsync({ op: "revertAllControllers", teamId: g.variant(team.id) }, home, file)));
        } finally { off(); }
        assert.equal(r?.status, 200, `revert-all refused: ${JSON.stringify(r?.body)}`);
        assert.ok(writes.length <= 1, `revert-all wrote ${writes.length} times`);
        const after = JSON.parse(readText(file));
        const row = after.teams.find(x => x.id === team.id);
        for (const l of row.lanes ?? []) assert.equal(teamsFile.laneControllerOf(team.id, l.id, after), "classic", `lane ${l.id} not classic after revert-all`);
        assert.deepEqual(fired.sort(), expected, "restore listener calls");
      });
    });
  });
});

// ---- helpers used above ----
/** §2 pause predicate, written from the note (used only under VS_TEST_INV_FORCE when the code has no projectPause). */
function modelProjectPause(state, cfg, project) {
  const rows = (cfg.teams ?? []).filter(t => same(t?.id, project));
  const team = rows.length === 1 ? rows[0] : null;
  const key = project.toLowerCase();
  const saved = Object.hasOwn(state.projects ?? {}, key) ? state.projects[key] : {};
  const dir = teamsFile.directionOf(team);
  const reasons = [];
  if (dir.hold != null) reasons.push("direction-hold");
  if (dir.priority === "park") reasons.push("direction-park");
  if (saved.held) reasons.push("held");
  if ((saved.posture ?? team?.posture) === "park") reasons.push("posture-park"); // legacy team.posture = read-only seed
  if (team && teamsFile.isTeamAsleep(team, cfg)) reasons.push("asleep");
  return { paused: reasons.length > 0, reasons };
}

/** §2 resolver, written from the note (used only under VS_TEST_INV_FORCE when server/registry-resolve.mjs is absent). */
const modelResolver = {
  loadRegistry: cfg => ({ ...cfg, faults: faulted(cfg) ? [{ scope: "model" }] : [] }),
  resolveLane(reg, teamId, laneId) {
    const one = (rows, id) => { const m = (rows ?? []).filter(r => same(r?.id, id)); return m.length > 1 ? "ambiguous" : m[0] ?? null; };
    const team = one(reg.teams, teamId);
    if (team === "ambiguous") return { kind: "ambiguous" };
    const lane = team && one(team.lanes, laneId);
    if (lane === "ambiguous") return { kind: "ambiguous" };
    return lane ? { kind: "found", team, lane } : { kind: "missing" };
  },
};

async function invokePatch(world, op) {
  const r = await teamsFile.patchTeamsRegistryAsync(op, world.home, world.teamsPath);
  if (r.status !== 200) throw Object.assign(new Error(r.body?.error ?? "refused"), { status: r.status, body: r.body, code: r.body?.code });
  return r.body;
}

/** True when this checkout's PATCH knows `op.op` (a 400 "unknown op" means the block is not here yet). */
async function probeOp(op) {
  const home = fs.mkdtempSync(path.join(tmpdir(), "w2probe-"));
  const file = path.join(home, "teams.json");
  realWrite(file, JSON.stringify({ teams: [{ id: "x", lanes: [{ id: "a", controller: "one-chat" }] }] }));
  const r = await teamsFile.patchTeamsRegistryAsync(op, home, file);
  return !(r.status === 400 && /unknown op/.test(r.body?.error ?? ""));
}

/** Independent model of the PATCH ops for code without planTeamsPatch (case-insensitive unique match, else no judgement). */
function modelPatch(op, cur) {
  const teams = cur.teams;
  const one = (rows, id) => { const m = (rows ?? []).filter(r => same(r.id, id)); return m.length === 1 ? m[0] : null; };
  if (op.op === "setLaneController") {
    const t = one(teams, op.teamId), l = t && one(t.lanes, op.laneId);
    if (!l) return null;
    return { teams: teams.map(x => x !== t ? x : { ...x, lanes: x.lanes.map(y => y !== l ? y : { ...y, controller: op.controller }) }) };
  }
  if (op.op === "setDirection") {
    if (!teams.some(t => t.id === op.teamId)) return null;
    return { teams: teams.map(t => t.id === op.teamId ? { ...t, direction: op.direction } : t) };
  }
  if (["setTeamFolder", "createFolder"].includes(op.op)) {
    const r = teamsFile.applyFolderOp(op, teams, teamsFile.foldersOf(cur));
    return r.error ? null : r;
  }
  return null; // setProjectController / revertAllControllers need planTeamsPatch to judge
}

/** Byte spans of the rows of the single top-level `teams` array, or null (no / several top-level `teams` keys). */
function rowSpans(text) {
  let i = 0;
  const ws = () => { while (i < text.length && /[\s﻿]/.test(text[i])) i++; };
  const str = () => { const s = i++; while (text[i] !== '"') i += text[i] === "\\" ? 2 : 1; i++; return JSON.parse(text.slice(s, i)); };
  const value = () => {
    ws();
    const c = text[i];
    if (c === '"') return str();
    if (c === "{" || c === "[") {
      const close = c === "{" ? "}" : "]";
      i++; ws();
      while (text[i] !== close) {
        if (c === "{") { ws(); str(); ws(); i++; }
        value(); ws();
        if (text[i] === ",") { i++; ws(); }
      }
      i++;
      return null;
    }
    while (i < text.length && !/[\s,}\]]/.test(text[i])) i++;
    return null;
  };
  ws();
  if (text[i] !== "{") return null;
  i++;
  let spans = null, count = 0;
  for (ws(); text[i] !== "}"; ws()) {
    const key = str(); ws(); i++; ws();
    if (key === "teams" && text[i] === "[") {
      count++;
      spans = [];
      i++; ws();
      while (text[i] !== "]") {
        const s = i; value(); spans.push([s, i]); ws();
        if (text[i] === ",") { i++; ws(); }
      }
      i++;
    } else value();
    ws();
    if (text[i] === ",") i++;
  }
  return count === 1 ? spans : null;
}
