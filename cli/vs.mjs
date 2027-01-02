#!/usr/bin/env node
// vs — VibeSquad team log and handoff packet CLI.
//
// Writes tiny typed state once (~/.vibesquad/teams/<team>/log.jsonl) and reads
// only the slice a caller needs. Node built-ins only; no install step.
//
//   vs log <type> "<text>" [--ref <ref>...]
//   vs log --since-me [--limit <N>] [--peek]
//   vs handoff [--out <path>]
//
// Caller identity comes from VS_AGENT_ID (PASEO_AGENT_ID is still read: the runner exports both, old prompts use it) or --agent.
// Labels are read from the runner's own agent log; teams.json path rules decide the team/lane for everything else.
// X1b (docs/PLAN_X1_IDENTITY.md): with VS_AGENT_TOKEN set, every write goes to the VS server with x-vs-agent-id +
// x-vs-agent-token (never the owner's local token) and the server resolves the caller from runner memory; owner verbs
// (`vs restart`, the owner turn of `vs send`) need owner proof (no agent id + a readable ~/.vibesquad/local-token).

import fs from "node:fs";
import { BUILTIN_SKILLS_PATH, confinedSkillFiles } from "../server/vs-skills.mjs";
import { createHash } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { execFileSync, spawn, spawnSync } from "node:child_process";

if (process.platform === "win32") {
  process.stdout.setDefaultEncoding?.("utf8");
  process.stderr.setDefaultEncoding?.("utf8");
}
import {
  addInboxCards,
  INBOX_STATUSES,
  listInboxCards,
  parkedByTriage,
  triageInboxCards,
} from "../server/inbox.mjs";
import { moveInboxCard } from "../server/inbox-move.mjs";
import { validatePlanPath } from "../server/plan-log.mjs";
import { isNeedsYouType, namesLetteredOptions, NEEDS_YOU_NO_CARD_NOTICE, needsYouWarnings, validateNeedsYouFields, validateNeedsYouSlot } from "../server/needs-you-fields.mjs";

export { namesLetteredOptions };
import { createAgentClient, readBrainstormSummary, writeBrainstormSummary } from "../server/brainstorm.mjs";
import { agentDisplayStatus } from "../server/agent-display-status.mjs";
import { getBackend, isRunnerId, listRunnerAgentsLive, listRunnerAgentsSync, readRunnerAgentSync, readRunnerCwdSync, sharedRunnerBackend } from "../server/backend/index.mjs";
import { agentCallerOf, callTool, createContext, getFromVsServer, hasOwnerProof, patchToVsServer, postToVsServer, renderUnitArtGallery, verifyCaller } from "../server/mcp/tools.mjs";
import { historyWaiverAudited, waiverAudited } from "../server/review-waiver.mjs";
import { canonicalOverrideLane, formatReviewOverrideAuth, formatReviewOverrideWindowAuth, resolveOverrideUntil } from "../server/route-override.mjs";
import { verifyPairReview, verifyReview } from "../server/review-risk.mjs";
import { CROSS_LABEL, evaluateVerdictGate, GATE_EXIT, parseCrossStamp, reviewTurnText, verifyReviewerChainScope } from "../server/verdict.mjs";
import { reviewCoversTip, reviewPatchEquivalent } from "../server/review-equivalence.mjs";
import { bestOverlap, newPinBrief, slugLaneId, takenLaneIds, uniqueLaneId } from "../server/pin-ideas.mjs";
import { resolveTeamsFilePath as resolveSharedTeamsFilePath, teamsRevision, writeTeamsRegistry } from "../server/teams-file.mjs";
import { isForbiddenRealHome } from "../server/test-guard.mjs";
import { resolveTeam as resolveRegistryTeam } from "../server/registry-resolve.mjs";
import {
  addTimelinePromisePiece,
  importTimelinePromise,
  isValidTeamId,
  listTimelinePromisesWithGit,
  parsePromiseRef,
  setTimelinePromisePartLinks,
  setTimelinePromisePiece,
  timelinePromisesHome,
} from "../server/timeline-promises.mjs";
import {
  UNASSIGNED_TEAM_ID,
  effectiveAgentRole as resolveEffectiveAgentRole,
  findBugLane,
  findLaneInRegistry,
  hubLeadSeat,
  findTeamInRegistry,
  isHubLane,
  isHiddenLane,
  isLiveAgent,
  isDigestAgent,
  DIGEST_PROFILE,
  freezeLaneCodes,
  isRetiredRole,
  normalizeRoleLabel,
  ordStringOf,
  resolveAgentIdentity,
  resolveLeadWinner,
  resolveWorktreeRootPath,
  whoCandidate,
} from "../server/identity.mjs";
import { DEFAULT_PACK_PROFILES, findProfile, legacyProfileRole, loadProfiles, providerModesView } from "../server/profiles.mjs";
import { liveRoles, roleProfileLabel } from "../server/spawn-route.mjs";
import { isHiddenRole } from "../server/role-route.mjs";
import { isRegistryOrder, rankRoleWalk, roleRungs as rankedRungs } from "../server/headroom-spill.mjs";
import { effectiveRoleScore, registryRow, modelRows, rungModels, modeRow, poolOfKey, providerModeKey } from "../server/provider-registry.mjs";
import { loadTierLadder } from "../server/stakes-ladder.mjs";
import { activeCoordinatorProviderIds, capKin, normalizeProviderFamily, quotaWindowCaps, readLiveCapDoc, setProviderCapped } from "../server/provider-failover.mjs";
import { liveQuotaUsage } from "../server/limits-read.mjs";
import { createAgyUsagePoller, LimitStore, usageTableProviders } from "../runner/limits.mjs";
import { staleWarning } from "../server/stale-runtime.mjs";
import { linkNodeModules } from "../server/runtime-dir.mjs";
import { fetchWithLocalToken, localTokenPath, makeServerPortResolver, readLocalToken, requestLocalLoginUrl } from "../server/local-token.mjs";
import {
  readLaneSpec,
  writeLaneSpec,
  laneArtifactWorktree,
  readLaneTasks,
  upsertLaneTask,
  renderLaneArtifactBlock,
} from "../server/lane-spec.mjs";
import {
  createManagedWorktree,
  discoverSanctuaryRepos,
  resolveWorktreeBase,
  sweepAllRepos,
  throttledLiveCwds,
  throttledSweepLiveAgentIds,
  throttledSweepLiveCwds,
  landOrDropReport,
  formatLandOrDrop,
  throttledHoldCwds,
  worktreeInUse,
  liveAgentCwds,
  sweepLiveAgentCwds,
  sweepLiveAgentIds,
  holdAgentCwds,
  cleanupProjectsFolder,
  resolveManagedWorktreeRoot,
  retentionSweep,
  restoreArchivedWorktree,
  RETENTION_DAYS,
} from "../server/team-worktrees.mjs";
import { appendLesson, readLessons, retireLesson } from "../server/lessons.mjs";
import * as slotPool from "./slot-pool.mjs";
import * as remoteExec from "./remote.mjs";
import {
  createLocalScratch,
  createRemoteScratch,
  formatScratchList,
  inferScratchKey,
  isReviewScratch,
  listLocalScratch,
  listRemoteScratch,
  readScratchRecords,
  recordScratch,
  resolveManagedScratchRoot,
  scratchRepoRootFor,
  sweepRemoteScratchPhase,
  sweepScratch,
} from "../server/managed-scratch.mjs";
import {
  LEGACY_NEEDS_LABEL,
  LEGACY_USER_TYPE,
  loadUserSettings,
  parseJsonWithBom,
  readJsonFileWithBom,
  stripBom,
} from "../server/user-settings.mjs";
import { ownerNeedsYouOf } from "../server/token-flag-text.mjs";

const LOG_TYPES = [
  "done",
  "decision",
  "blocker",
  "needs-you",
  "handoff",
  "you",
  LEGACY_NEEDS_LABEL,
  LEGACY_USER_TYPE,
  "metric",
  "tokens-per-plan",
  "restart-feedback",
  "audit-delta",
];
const LOG_TYPE_SET = new Set(LOG_TYPES);
const HIGH_PRIORITY = new Set(["decision", "you", "needs-you", LEGACY_USER_TYPE, LEGACY_NEEDS_LABEL]);
const MAX_TEXT = 240;
const MAX_READ_LINES = 40;
const MAX_HANDOFF_LOG_LINES = 20;
const GH_TIMEOUT_MS = 2000;

const BASE_DIR = path.resolve(process.env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad"));
// Root dir the lane-spec artifacts resolve against. VIBESQUAD_ROOT lets tests (and the installed
// runtime) point the durable docs/lanes/<lane>/ tree at a specific checkout.
const LANE_SPEC_ROOT = path.resolve(process.env.VIBESQUAD_ROOT || path.resolve(import.meta.dirname, ".."));

// ---------------------------------------------------------------------------
// teams.json
// ---------------------------------------------------------------------------

function resolveTeamsFilePath() {
  return resolveSharedTeamsFilePath(path.resolve(import.meta.dirname, ".."));
}

function loadTeamsFile() {
  const candidates = [resolveTeamsFilePath()];
  for (const file of candidates) {
    const { value: parsed } = readJsonFileWithBom(file, { fallback: null, label: "teams.json" });
    if (Array.isArray(parsed?.teams)) return parsed;
  }
  return { teams: [] };
}

const TEAMS_FILE = loadTeamsFile();
const TEAM_DEFS = TEAMS_FILE.teams;

function safeSegment(value) {
  return String(value || "").replace(/[^A-Za-z0-9_-]+/g, "_");
}

// CLI sugar that ends in a registry row: an exact id first (VS_TEAM and labels carry ids), then the registry resolver
// (case-insensitive id; an ambiguous id never guesses), then a display name. An id always beats another Squad's name.
function findTeamDef(value) {
  if (!value) return null;
  const raw = String(value);
  const exact = TEAM_DEFS.find((t) => String(t.id) === raw);
  if (exact) return exact;
  const hit = resolveRegistryTeam(TEAM_DEFS, raw);
  if (hit.kind === "found") return hit.team;
  if (hit.kind === "ambiguous") return null;
  const needle = raw.toLowerCase();
  return TEAM_DEFS.find((t) => String(t.name).toLowerCase() === needle) ?? null;
}

const teamFromDef = (def) => ({ id: safeSegment(def.id), name: def.name ?? def.id, lanes: def.lanes ?? [], paths: def.paths ?? [], known: true });

function resolveTeam(value) {
  const raw = String(value ?? "").trim() || "VibeSquad";
  const def = findTeamDef(raw);
  if (def) return teamFromDef(def);
  return { id: safeSegment(raw.toLowerCase()), name: raw, lanes: [], paths: [], known: false };
}

function findLane(value, preferTeamId = "") {
  if (!value) return null;
  const stripped = String(value).trim().replace(/^@+/, "");
  const needle = stripped.toLowerCase();
  const liveTeams = loadTeamsFile().teams; // live read: TEAM_DEFS is a module-load snapshot, stale after a lane add/rename
  for (const team of liveTeams) {
    for (const lane of team.lanes ?? []) {
      if (String(lane.id).toLowerCase() === needle || (lane.aliases ?? []).some((a) => String(a).toLowerCase() === needle)) {
        return { team, lane };
      }
    }
  }
  // `@<code>` / `<code>` handles (e.g. @bug -> bug-chaser) and name matches.
  return findLaneInRegistry(value, liveTeams, preferTeamId);
}

function matchTeamBySegments(targetPath) {
  if (!targetPath) return null;
  const segs = String(targetPath).toLowerCase().split(/[\\/]+/);
  for (const team of TEAM_DEFS) {
    for (const entry of team.paths ?? []) {
      const needle = String(entry).toLowerCase();
      if (segs.some((s) => (needle.endsWith("-") ? s.startsWith(needle) : s === needle))) return team;
    }
  }
  return null;
}

function normalizePathKey(p) {
  if (!p) return "";
  const resolved = path.resolve(String(p)).replace(/[\\/]+$/, "");
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function teamByPath(cwd) {
  if (!cwd) return null;
  const direct = matchTeamBySegments(cwd);
  if (direct) return direct;

  try {
    let dir = path.resolve(String(cwd));
    for (let i = 0; i < 16; i++) {
      const dotGit = path.join(dir, ".git");
      try {
        const st = fs.statSync(dotGit);
        if (st.isFile()) {
          const raw = fs.readFileSync(dotGit, "utf8");
          const m = /^\s*gitdir:\s*(.+?)\s*$/im.exec(raw);
          if (m && m[1]) {
            const gitdirRaw = m[1].trim();
            const gitdirResolved = path.resolve(dir, gitdirRaw);
            const byGitdir = matchTeamBySegments(gitdirResolved) || matchTeamBySegments(gitdirRaw);
            if (byGitdir) return byGitdir;
          }
        }
        break;
      } catch {
        // continue walking up
      }
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // ignore filesystem errors
  }

  return null;
}

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

const PROMISE_CAPS = ["maxUnits", "maxTokens", "maxUsd", "maxMinutes"];
const PROPOSAL_WRITES = {
  promise: { action: "set-promise", record: "proposal", fields: [
    "kind", "curiosity", "experiment", "direction", "lead", "acceptance", "completion", "deadline", ...PROMISE_CAPS,
  ] },
  choice: { action: "record-choice", record: "choice", fields: ["summary", "rationale", "category", "reversible", "withinBudget"] },
  set: { record: "proposal", fields: ["title", "summary", "status", "ref"] },
  compare: { record: "comparison", fields: ["id", "label", "today", "proposed", "impact"] },
  assume: { record: "assumption", fields: ["id", "text", "status", "evidence"] },
  dissent: { record: "dissent", fields: ["id", "position", "rationale", "status", "resolution"] },
};
const PROPOSAL_FIELDS = new Set(Object.values(PROPOSAL_WRITES).flatMap(({ fields }) => fields));

export function parseArgs(argv) {
  const flags = { _: [], ref: [], alt: [] };
  let reasonConsumedOption = false;
  const valued = new Set([
    "reason",
    "toSquad",
    "steer",
    "agent",
    "team",
    "lane",
    "role",
    "name",
    "ord",
    "limit",
    "out",
    "outDir",
    "ref",
    "merge",
    "bounce",
    "status",
    "scope",
    "delete",
    "archive",
    "park",
    "waitForEvidence",
    "accept",
    "ownerGo",
    "reject",
    "setStatus",
    "card",
    "note",
    "binDir",
    "base",
    "brief",
    "timeout",
    "deadline",
    "requester",
    "needs",
    "file",
    "goal",
    "files",
    "doneCheck",
    "feature",
    "features",
    "paths",
    "branch",
    "commit",
    "projectsDir",
    "host",
    "project",
    "label",
    "path",
    "launchScript",
    "object",
    "version",
    "preferredOver",
    "evidence", "context", "cursor", "extraVersions", "promise",
    "domain", "uri", "fidelity", "draftCap", "artBudget",
    "alternativeMode", "dualCostRatio", "dualOverrideReason",
    "id",
    "keep",
    "category",
    "cause",
    "rule",
    "query",
    "profile",
    "provider",
    "model",
    "stakes",
    "stakesReason",
    "overrideReason",
    "overrideAuthRef",
    "overrideCaller",
    "overrideLane",
    "overrideLanes",
    "overrideUntil",
    "overrideModel",
    "cwd",
    "prompt",
    "promptFile",
    "title",
    "note",
    "since",
    "source", "requestId", "expectedCommit", "cardType", "payload",
    "until",
    "revision",
    "stall",
    "owner",
    "judgment",
    "judgmentFile",
    "days",
    "repo",
    "sample",
    "checkpoint",
    "plan",
    "decides",
    "lean",
    "alt",
    "kind",
    "gate",
    "verb",
    "args",
    "closes",
    "dupOf",
    "slot",
    "replaces",
    "stepTimeout",
    "hit",
    "reproJson",
    "fixed",
    "buildRevision",
  ]);
  const schedulerFields = new Set(["targetBranch", "retries", "attempt", "workId", "idempotencyKey", "nextAction", "lastPlayableRef", "directionRef", "verificationSha", "publishState", "summary",
    "deliverSlots", "exploreSlots", "maxDeliverPerProject", "spendCapUsd", "projectSpendCapUsd",
    "deadlinePreemptWindowMs", "evidenceRefs", "reaction", "usd", "tokens", "units", "minutes", "runId", "quote", "by"]);
  const commitmentFields = new Set([
    "sourceMsgId", "sourceIndex", "state", "waitReason", "waitNext", "workId", "sha", "previewRef",
    "expectedRevision", "buildRevision", "stampCommit", "currentStampCommit", "by", "supersededBy",
    "limit", "nextAction", "note",
  ]);
  const booleans = new Set([
    "part",
    "done",
    "clearBrief",
    "ownerPrinciple",
    "protected", "allowDomainMismatch", "dualExperiential", "dualHighReversal",
    "sinceMe",
    "quiet",
    "peek",
    "pass",
    "digest",
    "digestHook",
    "reviewOverrideAsk",
    "help",
    "fromBrainstorm",
    "splitDump",
    "json",
    "notes",
    "roles",
    "aliases",
    "dryRun",
    "stop",
    "noForce",
    "noCheck",
    "killBackground",
    "serverOnly",
    "forceFull",
    "teamOnly",
    "urgent",
    "window",
    "background",
    "serverPing",
    "full",
    "orphan",
    "force",
    "print",
    "stdin",
    "apply",
    "sweep",
    "suite",
    "all",
    "restart",
    "keepDevices",
    "yes",
    "sizes",
    "keeps",
    "here",
    "summary",
    "catchUp",
    "open",
    "closed",
    "replace",
  ]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      flags._.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith("--")) {
      flags._.push(arg);
      continue;
    }

    const eq = arg.indexOf("=");
    const rawKey = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    const inline = eq >= 0 ? arg.slice(eq + 1) : undefined;
    const key = rawKey.replace(/-([a-z])/g, (_, c) => c.toUpperCase());

    if (flags._[0] === "review-waiver" && Object.hasOwn(flags, key)) throw new Error(`duplicate option --${rawKey}`);
    const proposal = flags._[0] === "proposal";
    const pref = flags._[0] === "pref";
    const review = ["evidence", "version", "judgment", "review-waiver"].includes(flags._[0]);
    const logFlagNeedsValue = flags._[0] === "log" && (key === "slot" || key === "replaces" || key === "gate");
    if (pref && key === "force" && inline !== undefined) throw new Error("--force takes no value");
    const commandValue = (proposal && (PROPOSAL_FIELDS.has(key) || key === "sha"))
      || (flags._[0] === "scheduler" && schedulerFields.has(key))
      || (flags._[0] === "commitment" && commitmentFields.has(key))
      || (flags._[0] === "evidence" && key === "summary")
      || (flags._[0] === "review-waiver" && (key === "commit" || key === "writer"))
      || (pref && (key === "value" || key === "mode"));
    // Only consume the literal opt-out. A following runner id is still a positional watch target.
    if (key === "suite" && (inline !== undefined || argv[i + 1] === "any")) {
      if (inline !== undefined && inline !== "any") throw new Error("--suite accepts only the optional value any");
      if (inline === undefined) i++;
      flags.suite = "any";
      continue;
    }
    // TS7: `vs version preview <branch> --status|--refresh|--verify` are switches (--status is a valued filter elsewhere).
    if (flags._[0] === "version" && flags._[1] === "preview" && (key === "status" || key === "refresh" || key === "verify") && inline === undefined) {
      flags[key] = true;
      continue;
    }
    if (booleans.has(key) && !commandValue) {
      flags[key] = true;
      continue;
    }
    if (!valued.has(key) && !commandValue) throw new Error(`unknown option "--${rawKey}"`);
    let value = inline;
    if (value === undefined) {
      value = argv[++i];
      if (value === undefined || ((proposal || pref || review || logFlagNeedsValue || flags._[0] === "scheduler" || flags._[0] === "worktree" || flags._[0] === "commitment" || (flags._[0] === "task" && key === "reason")) && value.startsWith("--"))) {
        throw new Error(flags._[0] === "task" && key === "reason" ? '--reason needs a value (use --reason "" to clear)' : `--${rawKey} needs a value`);
      }
    }
    if (key === "ownerGo" && (!value.trim() || (inline === undefined && value.startsWith("--")))) {
      throw new Error("--owner-go needs a non-empty approval reference");
    }
    if (key === "reason" && inline === undefined && value.startsWith("--")) reasonConsumedOption = true;
    if (flags._[0] === "review-waiver" && key === "branch") (flags.branches ??= []).push(value);
    else if (flags._[0] === "review-waiver" && key === "commit") (flags.commits ??= []).push(value);
    else if (flags._[0] === "review-waiver" && key === "writer") (flags.writers ??= []).push(...value.split("+").filter(Boolean));
    else if (flags._[0] === "commitment" && flags._[1] === "split" && key === "kind") {
      (flags.splitKinds ??= []).push(value);
      flags.kind = value;
    }
    else if (key === "ref") flags.ref.push(value);
    else if (key === "alt") flags.alt.push(value);
    else flags[key] = value;
    if (key === "team") (flags.teamList ??= []).push(value); // E6c: `vs pair --team a --team b,c`
  }
  if (flags._[0] === "lead" && flags._[1]?.toLowerCase() === "handoff" && reasonConsumedOption) {
    throw new Error("--reason needs a value");
  }
  if (flags._[0] === "review-waiver" && flags.all && argv.some(arg => arg.startsWith("--all=")))
    throw new Error("--all takes no value");
  return flags;
}

const UNASSIGNED_LANE = "unassigned";

export function resolveIdentity(flags = {}, { recordWins = false } = {}) {
  const envAgentId = recordWins
    ? (process.env.VS_AGENT_ID || process.env.PASEO_AGENT_ID)
    : (String(process.env.PASEO_AGENT_ID ?? "").trim() || process.env.VS_AGENT_ID); // R1 M1: an empty PASEO_AGENT_ID never masks VS_AGENT_ID
  // A caller that is a runner agent with a record is who its labels say: --agent/--role/--ord are claims, never overrides
  // (a worker passing `--role lead` or `--agent <lead>` must not pass a lead gate). --lane/--team still aim the verb.
  const envId = String(envAgentId ?? "").trim();
  const callerRecord = envId && isRunnerId(envId) ? readRunnerAgentSync(envId) : null;
  const agentId = String((recordWins || callerRecord ? envAgentId : (flags.agent ?? envAgentId)) ?? "").trim();

  // rn- ids belong to the runner: read its log (labels/role/lane).
  let record = isRunnerId(agentId) ? readRunnerAgentSync(agentId) : null;

  const labels = record?.labels ?? {};
  const title = record?.title ?? "";
  const cwd = record?.cwd || process.cwd();

  const pick = (flagName, envName) => {
    // recordWins (handoff_lead, spawn): a runner record's labels are the caller's identity; CLI flags never override it and VS_* env only fills in when there is no record.
    const claim = flagName === "role" || flagName === "ord";
    if (callerRecord && claim) return ""; // the record's labels supply role/ord
    const value = (recordWins ? undefined : flags[flagName]) ?? (recordWins && record ? undefined : process.env[envName]);
    return typeof value === "string" && value.trim() ? value.trim() : "";
  };

  const laneFromFlag = pick("lane", "VS_LANE");
  const laneFromLabels = labels.lane || labels.lead || "";
  const teamFromFlag = pick("team", "VS_TEAM");
  const laneRaw = laneFromFlag || (!teamFromFlag ? laneFromLabels : "");
  const laneHit = findLane(laneRaw, teamFromFlag || labels.team || "");

  // Team: explicit flag/env wins, then the lane's owning team, then the label,
  // then the folder. A --lane alone is enough to land in the right team.
  let teamRaw = teamFromFlag;
  if (!teamRaw && laneHit && laneRaw) teamRaw = laneHit.team.id;
  if (!teamRaw) teamRaw = labels.team || "";

  let team = resolveTeam(teamRaw);
  if (!teamRaw) {
    // The path match IS the Squad; re-resolving its display name could land on another Squad.
    const byPath = teamByPath(cwd);
    if (byPath) team = teamFromDef(byPath);
  }

  let lane = laneHit ? laneHit.lane.id : laneRaw;
  if (!lane && teamFromFlag && laneFromLabels) {
    const labelLaneHit = findLane(laneFromLabels);
    if (labelLaneHit && labelLaneHit.team.id === team.id) lane = labelLaneHit.lane.id;
  }
  // No lane label: a one-lane squad is unambiguous; otherwise don't guess lanes[0].
  if (!lane && team.lanes.length === 1) lane = team.lanes[0].id;
  if (!lane && team.lanes.length > 1) lane = UNASSIGNED_LANE;
  if (!lane) lane = team.id || "vibesquad";

  const role = normalizeRoleLabel(
    {
      ...labels,
      ...(pick("role", "VS_ROLE") ? { role: pick("role", "VS_ROLE") } : {}),
    },
    "worker",
  );

  const ord = pick("ord", "VS_ORD") || ordStringOf(labels);

  const profile = labels.profile || "";
  // X1b: digest identity is the agent record's (Pre-check - Flash + digestFor), never --digest / VS_DIGEST.
  const digest = isDigestAgent(labels);

  return {
    agentId,
    // X1b: the per-agent token is the identity; the server/runner verify (id, token) and ignore the env's role/lane/team claim.
    token: String(process.env.VS_AGENT_TOKEN ?? "").trim(),
    agent: agentId || loadUserSettings(BASE_DIR).userName,
    title,
    cwd,
    labels,
    profile,
    digest,
    digestFor: labels.digestFor ? String(labels.digestFor) : null,
    // idea-629: a schedule-spawned agent, from its runner record's protected label (runner/runner.mjs scheduleOf), not the env.
    schedule: /^sch-[A-Za-z0-9_-]{1,64}$/.test(String(labels.schedule ?? "").trim()) ? String(labels.schedule).trim() : null,
    role,
    ord,
    team,
    // The unresolved team id this identity came from (flag/env, --lane owner or runner label; "" = cwd/default).
    teamRaw,
    lane,
    teamDir: path.join(BASE_DIR, "teams", team.id),
  };
}

// ---------------------------------------------------------------------------
// Log storage
// ---------------------------------------------------------------------------

function logFile(identity) {
  return path.join(identity.teamDir, "log.jsonl");
}

function laneLogFile(identity) {
  return path.join(BASE_DIR, "logs", `${safeSegment(identity.team.id)}--${safeSegment(identity.lane)}.jsonl`);
}

function cursorFile(identity) {
  return path.join(identity.teamDir, "cursors.json");
}

function readLog(identity) {
  const file = logFile(identity);
  let raw = "";
  try {
    raw = stripBom(fs.readFileSync(file, "utf8"));
  } catch {
    return [];
  }
  const entries = [];
  for (const line of raw.split(/\r?\n/)) {
    const clean = stripBom(line).trim();
    if (!clean) continue;
    try {
      entries.push(JSON.parse(clean));
    } catch {
      // leave malformed lines out of the view; don't rewrite them
    }
  }
  return entries;
}

function appendLog(identity, entry) {
  const teamFile = logFile(identity);
  const laneFile = laneLogFile(identity);
  if (isForbiddenRealHome(teamFile) || isForbiddenRealHome(laneFile)) return;
  fs.mkdirSync(identity.teamDir, { recursive: true });
  const line = JSON.stringify(entry) + "\n";
  fs.appendFileSync(teamFile, line, "utf8");
  try {
    fs.mkdirSync(path.dirname(laneFile), { recursive: true });
    fs.appendFileSync(laneFile, line, "utf8");
  } catch {
    // non-fatal
  }
  return line;
}

function readCursors(identity) {
  const { value: parsed } = readJsonFileWithBom(cursorFile(identity), { fallback: {} });
  return parsed && typeof parsed === "object" ? parsed : {};
}

function writeCursors(identity, cursors) {
  fs.mkdirSync(identity.teamDir, { recursive: true });
  fs.writeFileSync(cursorFile(identity), JSON.stringify(cursors, null, 2) + "\n", "utf8");
}

// Re-read just before writing so two agents reading at once don't clobber each
// other's cursor.
function setCursor(identity, key, cursor) {
  const cursors = readCursors(identity);
  cursors[key] = cursor;
  writeCursors(identity, cursors);
}

function cursorKey(identity) {
  return identity.agentId || `${identity.lane}:${identity.role}`;
}

function formatEntry(entry) {
  const refs = Array.isArray(entry.refs) && entry.refs.length ? `  [refs: ${entry.refs.join(", ")}]` : "";
  const type = String(entry.type ?? "?").padEnd(9);
  const lane = String(entry.lane ?? "?").padEnd(10);
  const body = String(entry.text ?? "");
  const plan = entry.plan && !body.includes(`plan=${entry.plan}`) ? ` plan=${entry.plan}${entry.pass ? " PASS" : ""}` : ""; // idea-454
  return `${entry.ts ?? "?"}  ${type} ${lane} ${entry.agent ?? "?"}: ${body}${plan}${refs}`;
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

const buddyRestartUsage = () => `vs buddy restart --lane <code> [--reason "<why>"] [--profile "<Brainstorm profile>" | --provider <id>] (active providers: ${activeCoordinatorProviderIds().join(", ") || "none"})`;

const leadUsage = `vs lead handoff [--lane <code>] [--steer "<note>"] [--reason "<why>"] [--force] [--profile "<Lead profile>"] | vs lead retire [--lane <code>] [--force]`;
const leadHandoffHelp = 'Pass --reason "<why>" if wedged or the owner asked. For a healthy self-handoff, --force still requires --reason.';

const usage = () => `vs — VibeSquad team log, live roster, profiles, handoff packet, and idea inbox

Usage:
  vs whoami [--agent <id>] [--lane <lane>] [--json]
  vs who [lead|brainstorm|buddy|workers|all] [--team <team>] [--lane <lane>] [--json]
  vs profiles [--roles] [--aliases] [--role <role>] [--name <name>] [--notes] [--json]  (no filter: roles + tier ladder; spawn by role name, stakes picks the model; --aliases also lists the old model-named profiles)
  vs profiles chain set <role[,role...]> <provider> [<provider> ...] [--json]   replace global order for one or more role keys (owner or Overlord). Custom order overrides capability rank. Registry order restores ranking.
  vs log <type> "<text>" [--ref <ref>...]
  vs log --since-me [--limit <N>] [--peek]
  vs log handoff|done "<text>" --plan docs/PLAN_<x>.md [--pass]  (plan lifecycle for @usage: stored as plan=<path> on the entry; --pass only on done, when the whole plan passed; text naming a PLAN path auto-fills it)
  vs log needs-you "<ask>" [--gate secrets|delete|money|tierA-security|irreversible|public-outward|none] [--decides "<what it changes>"] [--lean "<option>"] [--alt "<opt>"...] [--kind yesno|answer|offscreen]  (Use plain chat for ordinary reversible work. To log an ordinary FYI, explicitly pass \`--gate none\`. Asks with omitted or ambiguous gate metadata, or with any of the six hard gates, stay visible in Decide. Explicit --gate none on an ordinary ask (no protected topic/refs, no typed action/slot/replaces) routes to a team-log FYI decision with no card and no warning; omitted, invalid, or legacy --gate or protected topics fail safe to a card and warn; legacy master-push/scope-change stay readable on old logs; free-text without flags still works; prints the Decision Desk id or FYI notice)
  vs log needs-you "<ask>" --kind action --verb <verb> [--args '<json-object>']  (typed owner action)
    [--slot <key>] [--replaces <id>]   supersede open asks in the same Squad by slot key (1–64 characters from a-z, 0-9, ".", "_" and "-") or Decision Desk id, subject to --closes authorization
  vs log decision ["<why>"] --closes <decision-id|last> [--dup-of <decision-id>]   withdraw/close a Decision Desk card that is duplicate or obsolete (never counts as an owner answer/approval; last = your own newest open needs-you); the server honours it only from the card's asker, its lane's live lead or Buddy, the Squad's Overlord, or the owner
  vs log decision ["<note>"] --override-caller <agent-id> --override-lane <lane-id>   issue a 15-min caller-bound Review-pin authorization record (owner or Squad Overlord; overrideAuthRef authorizes a provider/model pin only, never waives writer-family or Tier A checks): logs "review-override-auth caller=<id> lane=<id>[; <note>]" and prints the --override-auth-ref timestamp
  vs log decision ["<note>"] --override-lanes <prefix*> --override-until <ISO|+Nh|+Nm> [--override-model <id>]   issue a standing lane-scoped Review-pin window (owner or Squad Overlord, max 12h; overrideAuthRef authorizes a provider/model pin only, never waives writer-family or Tier A checks): logs "review-override-auth lanes=<prefix*> until=<ISO UTC> [model=<id>][; <note>]" and prints the --override-auth-ref timestamp
  vs handoff [--out <path>] [--judgment-file <path> | --judgment -]  (writes the packet only — does NOT start a successor; run \`vs lead handoff\` to transfer the lane; Judgment max 40 lines; never hand-edit the packet)
  vs inbox add "<idea 1>" ["<idea 2>" ...] [--lane <lane>|bug] [--from-brainstorm] [--source <tag>] [--request-id <id>] [--card-type bug|pref|owner-confirm --payload <json>] [--owner-principle]  (retry with the same id is a no-op; --lane bug = your Squad's Bug Runner lane; owner-confirm requires payload.gate in secrets|delete|money|tierA-security|irreversible|public-outward)
    Adds untriaged cards eligible for idle kicks (JSON status "parked", no parkedAt).
  vs inbox list [--lane <lane>|bug] [--status <status>] [--request-id <id>] [--card-type <type>|untyped] [--json]
    JSON includes held. The held flag is true for status "parked" with a parkedAt stamp.
  vs inbox reply <idea-N> "<text>"   answer an alpha tester on their card (the only agent text a tester sees; leads/Buddies of the card's Squad)
  vs inbox move <idea-N> --to-squad <squad id or name> [--reason "<why>"] [--dry-run]   owner or live Overlord of the card's Squad: move an open card to another Squad's inbox
  vs inbox triage --accept <cardId> [--owner-go "<ref>"] | --reject <cardId>
  vs inbox triage --wait-for-evidence <cardId>   hold an accepted card from idle kicks until a newer evidence entry in its lane
    Record qualifying evidence with vs log done "<evidence>" --ref evidence:<cardId>.
  vs inbox triage --merge <targetId> <sourceId...> | --bounce <cardId> --lane <newLane> | --archive|--park <cardId...> [--until <YYYY-MM-DD|ISO>] [--owner-principle]
    --park sets parkedAt and holds the card out of idle kicks. --accept makes it actionable again. Owner-principle cards require --until.
    Triage is available to the card's Squad leads/Buddies and the owner.
  vs pin new "<name>" --brief "<idea>" [--team <squad>] [--force]
  vs pin merge <from-lane> <into-lane> [--note "<shared contract>"] [--team <squad>]   owner, the same-Squad Overlord or hub Buddy only
  vs pin hide|unhide|remove <lane> [--team <squad>] [--force] [--json]   owner or the same-Squad Overlord only (idea-632): hide sets hidden (unhide reverses), remove sets state removed (vs pin new "<name>" reopens it); refuses the hub lane, and a lane with live agents unless --force (agents are never archived)
  vs evidence <register|list|protect|unprotect|prune> [--project <p>] [--json]
    register --kind <capture|recording|playable|repro> [--domain <appearance|motion|interaction|technical-failure>]
      [--object <ref>] [--version <pv_id>] [--uri <path>] [--summary <text>] [--context <ref>] [--allow-domain-mismatch]
      [--fidelity <placeholder|draft-sample|production>] [--draft-cap <n>] [--promise <ref>] [--art-budget <id>]
      [--alternative-mode <shared-parameterized|dual-build>] [--dual-experiential] [--dual-high-reversal]
      [--dual-cost-ratio <num>] [--dual-override-reason <text>]
    list [--kind <k>] [--domain <d>] [--object <ref>] [--version <pv_id>] [--promise <ref>] [--fidelity <f>] [--status <s>] [--protected]
    protect|unprotect <evd_id> <ref> | prune [--keep <n>] [--apply]
  vs judgment <record|list|summary|revoke|scope> [--project <p>] [--json]   owner judgments on playable versions
    record --object <ref> --version <pv_id> --kind <keep|prefer|protect|reject> [--note <text>] [--preferred-over <pv1,pv2>]
      [--evidence <evd_id,evidence:evd_id>] [--context <ref>]
    list [--object <ref>] [--version <pv_id>] [--kind <k>] [--status <s>]
    summary --object <ref> | revoke <judgmentId> | scope <judgmentId> <local|broad>
  vs controller revert-all [--team <id>] [--revision <rev>] [--json]   owner: every lane of the Squad (default: yours) back to
    classic in one registry write (project default classic, lane overrides cleared); idle leads re-prime from their latest
    checkpoint. A repeat reverts 0 lanes.
  vs controller set-project <classic|one-chat> [--team <id>] [--revision <rev>] [--json]   owner: the Squad's project default
    controller in one registry write. Lanes without their own controller (and new lanes) follow it; a lane override still
    wins and is listed. Lanes that become classic re-prime like revert-all. Other Squads stay as they are.
  vs controller set-lane <lane> <classic|one-chat|inherit> [--team <id>] [--revision <rev>] [--json]
    Or use set-lane <mode> --lane <id>. Inherit clears the lane override.
  vs scheduler status [<project>] | posture <project> push|maintain|park | resume <project> [push|maintain] [--json]
  vs scheduler hold|unhold <project> [--work-id <id>] [--reason <text>] [--json]
  vs scheduler work list [--project <p>] [--lane <l>] | work show <id> | work checkpoint <id> [--summary <text>] [--next-action <text>] [--last-playable-ref <ref>] [--direction-ref <ref>] [--verification-sha <sha>] [--publish-state in-flight|published|failed] [--json]
  vs scheduler slots | allocate | caps [--deliver-slots N] [--explore-slots N] [--max-deliver-per-project N]
    [--spend-cap-usd N] [--project-spend-cap-usd N] [--deadline-preempt-window-ms N] [--json]
  vs scheduler caps --project <project> --spend-cap-usd N
  vs scheduler work dispatch <id> --cwd <unit-worktree> --target-branch <feature> [--retries 0..2] [--stakes <s> --stakes-reason <text>] [--run-id <id>]
    One-chat only. Run Implement and Review, then gate the exact branch pair without moving refs. Repeat to recheck.
  vs scheduler work reset-dispatch <id> --attempt <last-attempt-id>  Owner abandons a stalled attempt. Redispatch from a clean base.
    Find the attempt with work show <id>. Reset preserves the retry cap. Exhaustion requires a new authorized revision.
  vs scheduler wave status|create|start|tick|remove <project> [--file <wave.json>] | add-unit <project> [<unit>] [--file <unit.json>] [--goal <text> --branch <branch>] [--brief <docs/...>] | edit-unit <project> <unit> [--brief <docs/...>|--clear-brief] [--goal <text>] | ok <project> <unit> --quote <text> [--by <name>] | unok <project> <unit> | reset <project> <unit> --branch <new>
    Owner: feature-wave loop (F1). Units run one at a time on integration/<wave>, ff-only, never master; ok/unok/reset are owner-only; reset moves the unit to a new branch.
  vs scheduler work block|unblock|close <id> [--reason <text>] [--next-action <text>]
  vs scheduler work evidence-ready <id> [--summary <text>] [--evidence-refs <ref,ref>]
  vs scheduler work reaction <id> --reaction <text> [--note <text>]
  vs scheduler work spend <id> [--units N] [--tokens N] [--usd N] [--minutes N]
  All scheduler writes accept --idempotency-key <key> and --json.
  vs commitment add "<title>" --kind <feedback|bug|idea|work> --source-msg-id <id> [--source-index <n>] [--work-id <id>] [--ref <ref>] [--sha <sha>] [--preview-ref <ref>] [--wait-reason <text>] [--wait-next <text>] [--team <t>] [--lane <l>] [--json]
  vs commitment set <id> [--state <s>] [--title <t>] [--kind <k>] [--wait-reason <text>] [--wait-next <text>] [--work-id <id>] [--ref <ref>] [--sha <sha>] [--preview-ref <ref>] [--expected-revision <n>] [--build-revision <n>] [--stamp-commit <sha>] [--by <id>] [--team <t>] [--lane <l>] [--json]
  vs commitment split <id> "<title>" --kind <feedback|bug|idea|work> ["<title2>" --kind <feedback|bug|idea|work> ...] [--expected-revision <n>] [--team <t>] [--lane <l>] [--json]
  vs commitment list [--state <s1,s2>] [--kind <k1,k2>] [--source-msg-id <id>] [--work-id <id>] [--open|--closed] [--limit <n>] [--team <t>] [--lane <l>] [--json]
  vs commitment hold <id> [--wait-reason <text>|--reason <text>] [--wait-next <text>] [--expected-revision <n>] [--team <t>] [--lane <l>] [--json]
  vs commitment release <id> [--state <s>] [--wait-reason <text>] [--wait-next <text>] [--expected-revision <n>] [--team <t>] [--lane <l>] [--json]
  vs commitment supersede <id> <byId> [--expected-revision <n>] [--team <t>] [--lane <l>] [--json]
  vs commitment answered <id> [--note "<text>"] [--expected-revision <n>] [--team <t>] [--lane <l>] [--json]
  vs version <register|list|session|pin|unpin|played|position|park|resume|protect|unprotect|prune|preview> [--project <p>] [--json]   playable builds and judging session (prune previews unless --apply)
    position|park [--object <ref>] [--evidence <evd_id>] [--promise <ref>] [--cursor <text>] [--note <text>] [--context <ref1,ref2>]
    park also accepts --extra-versions <pv1,pv2>. Use resume to return to the saved position.
    preview <branch> [--stop|--refresh|--status|--hit "<text>" [--repro-json '["node","x"]']|--verify]: pinned preview (advances only on --refresh; badge N commits behind, M hits resolved); build the branch in a managed scratch worktree and serve it on its own 127.0.0.1 port (no live restart), registered as a playable version at its SHA. NOTE: building a branch runs that branch's own vite config (same trust as running its tests); the build env is scrubbed (no VIBESQUAD_*/tokens, HOME/TMPDIR in the scratch) and sync-runtime is never run. Hit repros are limited to node <script in the branch> or npm test|run <script>
  vs spec [show] [--lane <lane>] [--team <team>]
  vs spec write "<markdown>" | --stdin | --file <path> [--lane <lane>] [--team <team>]
  vs task list [@<lane>] [--lane <lane>] [--json]
  vs task add [@<lane>] <unit-id> [--goal <g>] [--files <f1,f2>] [--done-check <cmd>] [--status <todo|running|done|blocked>] [--branch <b>] [--commit <sha>] [--feature "<title>"] [--reason "<text>"]
    A new unit; refuses an id that exists.
  vs task set [@<lane>] <unit-id> [--goal <g>] [--files <f1,f2>] [--done-check <cmd>] [--status <todo|running|done|blocked>] [--branch <b>] [--commit <sha>] [--feature "<title>"] [--reason "<text>"]
    --feature: the feature this unit is a piece of. Units with the same title share one Timeline row. --feature "" clears it.
    --reason: why a blocked unit is blocked (cleared when leaving blocked or with --reason "").
    vs task @<lane> list|add|set ... and vs task list|add|set @<lane> ... are short for --lane <lane>.
  vs promise list [--team <team>] [--repo <dir>] [--json]
  vs promise import <file.json> [--replace] [--team <team>] [--json]
  vs promise part <promiseId>/<partId> [--features "<a>,<b>"] [--paths "<p>,<q>"] [--team <team>] [--json]
  vs promise piece <promiseId>/<partId>/<pieceId> --done|--open [--team <team>] [--json]
  vs promise piece-add <promiseId>/<partId> "<text>" [--team <team>] [--json]
    Lead/Overlord/owner only. Stores Timeline promises separately from proposal promises (vs proposal promise).
    Merge trailer Promise-Piece: <promiseId>/<partId>/<pieceId> on origin/master ticks pieces with merge evidence.
  vs pref list [--team <team>] [--scope effective|studio|project] [--json]
  vs pref show <key> [--team <team>] [--json]
  vs pref set <key> --category <cat> --value <val> [--mode auto|ask-first|require-owner] [--scope project|studio] [--team <team>] [--json]
  vs pref promote <key> [--team <team>] [--force] [--json]
  vs proposal list [--lane <lane>] [--team <team>] [--json]
  vs proposal auth-status [<proposalId>] [--lane <lane>] [--team <team>] [--json]
  vs proposal show <proposalId> [--lane <lane>] [--team <team>] [--json]
  vs proposal set [<proposalId>] [--title <title>] [--summary <text>] [--status <draft|open|accepted|rejected|superseded>] [--ref <prefix:id>...] [--lane <lane>] [--team <team>] [--json]
  vs proposal promise <proposalId> --kind <explore|deliver> [--curiosity <text>] [--experiment <text>] [--direction <text>] [--lead <id>] [--acceptance <text>] [--completion <text>] [--max-units <n>] [--max-tokens <n>] [--max-usd <n>] [--max-minutes <n>] [--deadline <ISO-UTC>] [--lane <lane>] [--team <team>] [--json]
  vs proposal choice <proposalId> --summary <text> --rationale <text> [--category <text>] --reversible <true|false> --within-budget <true|false> [--lane <lane>] [--team <team>] [--json]
  vs proposal compare <proposalId> [--id <cmpId>] [--label <label>] [--today <text>] [--proposed <text>] [--impact <text>] [--lane <lane>] [--team <team>] [--json]
  vs proposal assume <proposalId> [--id <asmId>] [--text <text>] [--status <unverified|verified|invalidated>] [--evidence <text>] [--lane <lane>] [--team <team>] [--json]
  vs proposal landed <proposalId> --sha <merge-sha> [--part] [--lane <lane>] [--team <team>] [--json]   lead/Overlord/owner: stamp an authorized Promise landed (or part-landed); the merge must be on origin/master
  vs proposal unland <proposalId> [--lane <lane>] [--team <team>] [--json]   clear the landing stamp (kept in the proposal's landingLog)
  vs proposal dissent <proposalId> [--id <disId>] [--position <text>] [--rationale <text>] [--status <open|addressed|overruled>] [--resolution <text>] [--lane <lane>] [--team <team>] [--json]
  vs provider list [<id>] | vs provider mode <id> <active|manual-only|off>   show or set routing modes for providers, pools and models
  vs provider reconcile <pool> <additional-usd>   record missing spend for this UTC month after all turns stop (owner only)
  vs provider budget set <pool> <usd>   monthly UTC spend limit (0 disables spending, owner or Overlord only)
  vs provider disable <id> | vs provider enable <id>   provider or pool mode aliases for off and active (writes require owner or Overlord)
  vs cap [list | add <provider> | clear <provider> | refresh [<pool>]]
  vs lesson add "<title>" "<rule>" [--category <cat>] [--scope <lane|team>] [--team <team>] [--cause <c>] | list [query] | retire <title|id> [--reason "<why>"]   --category defaults to caller's VS_LANE; --scope team requires --team or VS_TEAM and shows up to 2 recent team lessons on matching team spawns; retire keeps the line in lessons.jsonl (audit trail) but drops it from the boot "Recent lessons" digest
  vs art gallery <unit> <sprite...> [--out <path> | --out-dir <dir>]   render a 2x gallery of 1–3 PNGs, up to 1024px wide
  vs spawn --title "<t>" --profile "<profile>" --prompt "<text>" | --prompt-file <path|-> [--cwd <dir>] [--provider <p>] [--model <m>] [--override-reason <text>] [--override-auth-ref <decision ISO timestamp>] [--promise proposal:<id>] [--stakes-reason <text>] [--stakes <tierA-security|tierA-invariant|normal|mechanical>] [--kind <docs|audit|spike|pre-check|...>] [--feature "<title>"]   start a worker in your lane (long brief: --prompt-file <path>, or "-" for stdin)
    Review pins require --override-reason. Callers without owner or Overlord authority also need --override-auth-ref with the ISO timestamp of a Squad owner or Overlord decision (authorizes a provider/model pin only, never waives writer-family or Tier A checks): either a 15-min caller-bound record (vs log decision ["<note>"] --override-caller <agent-id> --override-lane <lane-id>) or a standing lane-scoped window up to 12h (vs log decision ["<note>"] --override-lanes <prefix*> --override-until <ISO|+Nh|+Nm> [--override-model <id>]). Text after the first ";", " -- " or newline is an annotation, ignored for matching.
  ${leadUsage}   hand the lane's lead to a successor (${leadHandoffHelp} --profile: a role=lead profile, see \`vs profiles --role lead\`; default inherits the old lead's), or retire stale predecessor leads to former-lead (owner/Overlord/lane lead/Buddy; --force also retires the live lead: Overlord on another lane or owner only, logged as a decision)
  vs restart [--dry-run] [--server-only] [--timeout <sec>] [--no-force] [--kill-background]   OWNER/Overlord only, never from a worker: restart the runner + VS server detached, once idle (waits for running:0 and no held background work, default 600s). --server-only bounces serve.mjs only (zero drain on POSIX when runner closure + pending["runner-restart"] are clean; refused when server-only is not possible—run vs restart request for a full restart with a drain). Background work still running defers it and names the holders' leads with a ready-to-send drain ask; no timer retries: within 30 min it refuses until each named lead logged restart-feedback 'drained restart', and a successful restart sends them 'restart-done'. --kill-background: the owner's shell only (per-run OK). Result in ~/.vibesquad/restart-<ts>.json
  vs restart request <tip> [--deadline <min, default 30>] [--needs <Live-Needs tokens>] [--team-only] [--window] [--reason "<why>"] [--urgent] [--force-full] | vs restart status [--json] | vs restart abort [--reason "<why>"] | vs restart extend <min>   request/abort/extend: OWNER/Overlord only. extend (idea-673) pushes an open request's drain deadline out, or a vs restart still waiting for runner idle (its wait deadline and drain); abort while vs restart waits stops it before anything is stopped. Requests drain immediately after a quiet period. A successful restart queues normal requests for 15 minutes from its finish. --urgent bypasses the cooldown. --force-full skips the server-only fast path and runs a full drain + runner restart. Later tips join the current drain or chain after a ready/firing restart succeeds. Abort or failure cancels the chain.
    Only if the owner asks, --window queues for the next fixed UTC window (13:00Z / 21:00Z; VS_RESTART_WINDOWS="HH:MM,HH:MM" overrides). Window requests batch while queued and are refused during a drain or fire. An immediate request promotes queued tips.
    When draining, the server asks every live lead of every Squad (--team-only: yours only; the restart is machine-wide) to drain (naming held background work), marks each lead drained on vs log restart-feedback 'drained restart <tip>' (dead leads count as drained), then fires vs restart once (all drained, or the deadline with the laggards logged) and logs restart-done. No agent turn holds the timer
  ${buddyRestartUsage()}   restart a lane's Buddy via the brainstorm-restart path, or start its first one if it has none (lane lead: its own lane; Overlord: any lane in its Squad; hub Buddy: only a Buddy-less lane's first Buddy in its Squad; owner: any)
  vs send <agent> "<text>" | --prompt-file <path|->   message an agent (long text: --prompt-file <path>, or "-" for stdin)
  vs status <agent> [--full]   status + last assistant message (compact head+tail by default; --full up to 64KB)
  vs ls [--lane <lane>] [--team <team>]   list live agents in your lane
  vs logs <agent> [--limit <N>]   agent timeline entries
  vs inspect <agent>   full agent record
  vs verdict <reviewerAgentId> --branch <branch> [--cwd <dir>] [--json]   merge gate: PASS H/M/L <tip> or <base>..<tip> on the exact branch tip
  vs verdict <id1> <id2> --branch <b> --cwd <w> [--json]   pair review merge gate (non-tierA-security mixed-writer branches): one full base..tip PASS per writer family present on the same tip
  vs verdict <reviewerAgentId> --plan <file> [--cwd <dir>] [--json]   plan gate: PASS H/M/L plan:<SHA-256 of file bytes>. Both gates require numeric counts (0 PASS, 1 FAIL, 2 unparseable, 3 stale, 4 ineligible, 5 target unresolved)
  vs push-guard check [remote] | install [--force]   shared-master push guard (idea-452): check = would pushing HEAD to <remote>/master pass (exit 1 when it carries another lane's or an untagged merge); install = core.hooksPath=.githooks (pre-push, pre-merge-commit, pre-commit, post-merge) so every git push of master runs it. Override one merge: git -c vs.pushInclude=<sha> push ... Verdict gate (idea-883): a unit merge into master/main (git merge, and push) needs a reviewer's recorded PASS on the merged tip in this repo's Squad log; docs-only/lead-checked units: the lead overrides with git -c vs.verdictOverride=<tip> on the merge AND the push (each use is logged). Syntax gate (idea-2854): every changed .mjs/.js/.cjs in a master/main push or merge must pass node --check (refusal names file:line; a failing fast-forward is undone by post-merge; no override)
  vs slot run --pool <name> [--max <N>] [--timeout <sec>] [--squad <id>] -- <cmd> [args...]   run <cmd> in a machine-wide N-slot pool (idea-267): waits FIFO for a free slot ("waiting for <pool> slot (N ahead)" every ~30s; N counts only waiters that can block you), passes the exit code through; a dead or silent holder is reclaimed. Godot suites: --pool godot (3 slots; VS_SLOT_MAX_GODOT overrides). --timeout: max wait for a slot, then exit 124. Reservations (idea-578): VS_SLOT_RESERVE_<POOL>=<squad>:<n>[,<squad>:<n>] or none; godot defaults to efi:2, so Squad efi may use all 3 slots and every other Squad together at most 1 (a caller takes a slot only if the unused part of each other Squad's reservation stays free). Your Squad is your agent's team label (VS_AGENT_ID); no agent or an unknown one = shared slots only; --squad <id> sets it. FIFO within each class; a waiter the rule blocks never holds up the waiters behind it
  vs skill list [--json] | show <name> [--no-check] [--json]   open a workflow recipe with live preflight
  vs story init [--starter generic|rpg|action|empty]   initialize Studio in this worktree
  vs story new <quest|dialogue|entity|flag> <id>     scaffold Studio content
  vs story lint [--rule NAR001]                     check narrative and fail on errors
  vs story query <id> | refs <id> | find <text>      inspect content and references
  vs story flags [<flag>]                           show flag declarations, reads and writes
  vs story path --to <id> [--from <id>] [--flags k=v,...]  shortest walk to a node/quest/outcome
  vs story build [--out <file.json>]                compile narrative for Godot
  vs story import efi --repo <path> [--ref <ref>] [--out <worktree>] [--dry-run]  one-way EFI data import into Studio files (--out must be a linked worktree on a storybook/studio-import-* branch; re-import never deletes stale files; run it only in a worktree no other process is writing, since a concurrent directory swap can redirect a write)
  Every vs story command accepts --json.
  vs storybook check <project> [--json]   report-only Storybook consistency check of a project (Squad id, e.g. efi) at origin/<default>: prints [STORYBOOK] sha=<short> #<check>=<n> ... total=<n> (--json: the snapshot); never gates, exit 0
  vs slot status [--pool <name>] [--json]   holders and waiters of a pool (default godot), with their Squads and the pool's reservations
  vs remote <host> [--ps|--sh] [--timeout <s>] [--wait <s>] [--scratch] [--status] [--json] -- <cmd>   run a one-shot command on a configured remote Windows host (hosts from <VIBESQUAD_HOME>/remote-hosts.json or VS_REMOTE_HOSTS; none built in) over SSH (idea-1395): PowerShell EncodedCommand by default (strips CLIXML & PQ warnings), --sh raw, per-host slot lock (exit 75 busy, --wait queues, --status shows holder/idle), --timeout kills remote process tree (exit 124), --scratch uses %USERPROFILE%\vs-scratch\<agent-id>\, no env/secrets passed through
  vs stop <agent> [--background]   interrupt an agent's current turn; --background instead stops an IDLE agent's held background shells (whole process trees; it gets a notice on its next input)
  vs worker-prefix-trial on|off|status   owner shell only: E4 core worker prefix for mechanical Implement spawns now (bypasses the 2027-01-02 date gate only; default off; trial label vs.worker_prefix_trial=owner, never the formal cohort labels)
  vs review-waiver list [--json]   owner only, pending and reserved grants
  vs review-waiver revoke <grant-id>   owner only, use the ID from list
  vs review-waiver revoke --all [--lane <id>]   owner only, across all teams
    If an interrupted dispatch leaves a reserved grant while the server is running, check the runner, revoke the grant by ID, then grant again if needed (restarting the server also clears pending and reserved grants).
  vs review-waiver --team <id> --lane <id> --branch <name> [--promise proposal:<id> [--branch <name>...]] --reason "<why>"
  vs review-waiver --team <id> --lane <id> --branch <name> --commit <sha> [--commit <sha>...] --writer <family> [--writer <family>...] --reason "<why>"
    Owner shell only. Branch/promise grants allow same-family Tier A Review dispatch (1 per branch, 3 per promise).
    With --commit, grants a per-commit writer-history waiver for unexplained/cherry-picked commits while preserving Tier A reviewer independence (--writer names the waived commit's writer family/families to exclude from reviewers).
    Held in server memory (cleared on server restart) and expires after 7 days.
    Use the branch checkout. With --promise, repeat --branch to list every allowed branch. The Review must name the same promise.
    Keep both the owner decision and the use metric in the Squad log. A waived verdict requires both records.
    Pins still need override authorization. A waived review queues a Gemini spot-check for after merge.
  vs archive <agent>   archive a single agent
  vs worktree create <unit> [<base-ref> | --base <ref>] [--branch <name>] [--orphan] [--full] [--json] | sweep [--apply] [--here] [--keeps [--json]] | retention [--apply] [--days N] [--summary] [--here] | restore <unit> [--repo <path>] | cleanup-projects [--apply] | root   managed git worktrees in the sanctuary (default base: origin/<default> after a bounded fetch; pass <base-ref> or --base <ref> to branch from a specific commit, tag, or branch; --orphan creates an unborn branch, also auto-selected when the repo has no commits yet; default sparse checkout omits root /docs/shots, /docs/ux-*, /artifacts, /scratch when present, pass --full for the whole tree; --branch uses the named branch in the unit folder)
  vs scratch create [<unit>] [--host <h>] [--branch <b>] [--project <p>] [--json] | list [--host <h>] [--json] | root   managed scratch keyed by unit (idea-2040): <scratch root>/<project>/<unit> on forge or %USERPROFILE%\\vs-scratch\\<project>\\<unit> on a remote host; the unit defaults to the managed worktree the cwd is in; swept by vs worktree sweep (and the auto-sweep) once the unit's branch merges and its worktree is gone; place .vs-keep at the unit directory root to pin it; each lane owns cleanup when its units close, merge, or are abandoned
  vs temp-ttl --catch-up [--apply] [--days N] [--sample N | --checkpoint <file> [--timeout <sec>]] [--limit N] [--json]   one-time sweep of expired VS scratch dirs (vs-<name>-XXXXXX) in the temp dir: dry run by default (count + bytes by prefix and age); --sample N estimates bytes cheaply, --checkpoint resumes a long exact scan; --apply deletes (owner shell only)
  vs archive --sweep [--apply]   long-done worker sweep across all Squads (same predicate as the 5-min sweep): dry run by default, --apply archives; needs the running server
  vs wait <agent> [--timeout <seconds>]   block until idle (exit 0), error or blocked (1), timeout (2); no limit by default
  vs watch add [agent...] [--suite [any]] [--restart] [--stall <min>] [--owner <agent>]   register a watch set (agents + your full suite run + a restart, --suite any accepts any caller) and end your turn; one ping when it completes or stalls (--stall default 15 min)
  vs watch list [--all] | vs watch cancel <id>   list (armed only; --all adds fired/cancelled) or cancel your watch sets (only the same-Squad Overlord may name another owner via --owner)
  vs mcp alias-report [--since <30m|12h|7d>] [--json]   Paseo-name alias hits per alias + caller
  vs install-shim [--bin-dir <dir>] [--force]
  vs open [--print]   open the local web UI with owner access (sets the vs_local cookie); --print shows a one-time URL (60 s)
  vs pair [--role <owner|bug-tester>] [--team <id[,id]>] [--json]   mint a pairing code on the running local server (headless/SSH): prints the link, 6-digit code, CA fingerprint and an ASCII QR; --role bug-tester --team <squad> mints a scoped alpha-tester invite (Log Bug + Bug Desk chat only)
  vs devices list [--json] | vs devices revoke <id|--all>   paired devices in ~/.vibesquad/devices.json; revoke drops the token (lost phone)
  vs host-key show [--json] | vs host-key rotate [--keep-devices]   E5 relay host key (~/.vibesquad/host-keypair.json): show id + fingerprint; rotate replaces it (relay clients need a new link) and revokes every paired device unless --keep-devices
  vs tls show [--json] | vs tls renew [--yes]   local TLS CA (~/.vibesquad/tls/ca.crt): show fingerprint, constraints, stored vs live addresses; renew replaces it for current addresses (paired phones must pair again; restart required)

Types: ${LOG_TYPES.join(", ")} (text 1..${MAX_TEXT} chars)

Identity: VS_AGENT_ID + VS_AGENT_TOKEN (the runner verifies the pair; --team/--lane aim a verb, --role/--ord are claims).
Storage:  VIBESQUAD_HOME (default ~/.vibesquad)

Team log: the Owner writes "you"; leads and Buddies write every other type; a worker writes
metric, or done/blocker as a self-report (refs = itself); the ${DIGEST_PROFILE} digest (per its
record, never --digest) writes done/metric for the worker it digests; a schedule-spawned worker
(runner-verified schedule label) may also write needs-you.`;

export const isOverrideAuthorityStamped = (entry) => entry?.reviewOverrideAuthority === "owner" || entry?.reviewOverrideAuthority === "overlord";

async function commandLog(flags) {
  const identity = resolveIdentity(flags);

  if (flags.sinceMe) return readSinceMe(flags, identity);

  if (!flags._.length) throw new Error(`log needs a type. Types: ${LOG_TYPES.join(", ")}`);
  const rawType = flags._[0];
  let textRaw = flags._.slice(1).join(" ");
  // idea-2947 / idea-2992: emit the typed Review-pin authorization record; positional text becomes its annotation.
  const overrideCallerAuth = flags.overrideCaller !== undefined || flags.overrideLane !== undefined;
  const overrideWindowAuth = flags.overrideLanes !== undefined || flags.overrideUntil !== undefined || flags.overrideModel !== undefined;
  let overrideWindowUntil = "";
  if (overrideCallerAuth && overrideWindowAuth) {
    throw new Error("cannot mix --override-caller/--override-lane with --override-lanes/--override-until/--override-model");
  }
  if (overrideCallerAuth) {
    if (rawType !== "decision") throw new Error("--override-caller/--override-lane apply to decision entries only");
    if (typeof flags.overrideCaller !== "string" || typeof flags.overrideLane !== "string") {
      throw new Error('usage: vs log decision ["<note>"] --override-caller <agent-id> --override-lane <lane-id>');
    }
    textRaw = formatReviewOverrideAuth({
      caller: flags.overrideCaller,
      lane: flags.overrideLane,
      note: textRaw,
      canonicalizeLane: (raw) => canonicalOverrideLane(raw, loadTeamsFile().teams, identity.team?.id ?? identity.team),
    });
  }
  if (overrideWindowAuth) {
    if (rawType !== "decision") throw new Error("--override-lanes/--override-until/--override-model apply to decision entries only");
    if (typeof flags.overrideLanes !== "string" || typeof flags.overrideUntil !== "string") {
      throw new Error('usage: vs log decision ["<note>"] --override-lanes <prefix*> --override-until <ISO|+Nh|+Nm> [--override-model <id>]');
    }
    if (flags.overrideModel !== undefined && typeof flags.overrideModel !== "string") {
      throw new Error("--override-model requires a model id");
    }
    overrideWindowUntil = resolveOverrideUntil(flags.overrideUntil);
    textRaw = formatReviewOverrideWindowAuth({
      lanes: flags.overrideLanes,
      until: overrideWindowUntil,
      model: flags.overrideModel,
      note: textRaw,
    });
  }

  // G2 / idea-1674: --closes <id|last> [--dup-of <id>] on `vs log decision` only; the VS server checks the verified caller or owner (no disk fallback).
  const closes = flags.closes === undefined ? "" : flags.closes === true ? "" : String(flags.closes).trim();
  if (flags.closes !== undefined) {
    if (rawType !== "decision") throw new Error('--closes applies to decision entries only: vs log decision ["<why>"] --closes <decision-id|last> [--dup-of <decision-id>]');
    if (closes !== "last" && !DECISION_ID_SHAPE.test(closes)) throw new Error('--closes needs a Decision Desk id (ny-… / nl-…) or "last"');
    if (closes === "last" && !String(identity.agentId ?? "").trim()) throw new Error('--closes last needs an agent identity; pass an explicit decision id as the owner');
  }
  const dupOf = flags.dupOf === undefined ? "" : flags.dupOf === true ? "" : String(flags.dupOf).trim();
  if (flags.dupOf !== undefined) {
    if (rawType !== "decision" || flags.closes === undefined) throw new Error('--dup-of applies to decision entries with --closes only: vs log decision ["<why>"] --closes <id> --dup-of <other-id>');
    if (!DECISION_ID_SHAPE.test(dupOf)) throw new Error("--dup-of needs a Decision Desk id (ny-… / nl-…)");
    if (dupOf === closes) throw new Error("--dup-of must name a different card than --closes");
  }
  if (!textRaw.trim() && rawType === "decision" && flags.closes !== undefined) {
    textRaw = dupOf ? `duplicate of ${dupOf}` : "withdrawn";
  }

  if (!LOG_TYPE_SET.has(rawType)) {
    throw new Error(`unknown log type "${rawType}". Allowed: ${LOG_TYPES.join(", ")}`);
  }
  const isMetricSubtype = rawType === "tokens-per-plan" || rawType === "restart-feedback" || rawType === "audit-delta";
  const type = isMetricSubtype ? "metric" : rawType;
  if ((flags.slot !== undefined || flags.replaces !== undefined) && type !== "needs-you") {
    throw new Error("--slot and --replaces apply to needs-you entries only");
  }
  const slot = validateNeedsYouSlot(flags.slot);
  const replaces = flags.replaces?.trim();
  if (flags.replaces !== undefined && !DECISION_ID_SHAPE.test(replaces)) {
    throw new Error("--replaces needs a Decision Desk id (ny-… / nl-…)");
  }
  const text = isMetricSubtype && !textRaw.startsWith(`${rawType}:`) ? `${rawType}: ${textRaw}` : textRaw;

  const trimmed = textRaw.trim();
  if (trimmed.length === 0) {
    throw new Error(`log text must be 1..${MAX_TEXT} chars (got 0)`);
  }
  if (text.length > MAX_TEXT) {
    throw new Error(`log text must be 1..${MAX_TEXT} chars (got ${text.length})`);
  }

  const digestFlag = Boolean(flags.digest || flags.digestHook) || process.env.VS_DIGEST === "1";
  const who = clientLogFields(identity, { type, refs: flags.ref, digestFlag, closes });
  // X1b: the entry goes to the VS server as this caller (agent headers, or the owner's local token); the server
  // re-attributes it from the verified caller. Direct disk append only for a caller without agent proof when the
  // server is down or there is no local token to present (createContext().writeLog).
  const ctx = createContext({ env: process.env, identity: callerIdentity(identity) });
  const plan = flags.plan === undefined ? "" : validatePlanPath(flags.plan === true ? "" : flags.plan);
  if (flags.plan !== undefined && !plan) throw new Error("--plan needs a docs/PLAN_*.md path");
  if (plan && type !== "handoff" && type !== "done") throw new Error("--plan applies to handoff and done entries only");
  if (flags.pass && type !== "done") throw new Error("--pass applies to done entries only");
  if (flags.reviewOverrideAsk === true) {
    throw new Error("Reviews never need the owner: --review-override-ask is removed. Fix and spawn the next Review.");
  }
  const hasActionFlags = flags.verb !== undefined || flags.args !== undefined;
  const hasNeedsYouFlags = flags.decides !== undefined || flags.lean !== undefined || flags.alt.length > 0 || flags.kind !== undefined || hasActionFlags || flags.gate !== undefined;
  if (hasNeedsYouFlags && !isNeedsYouType(type)) throw new Error("--gate, --decides, --lean, --alt, --kind, --verb and --args apply to needs-you entries only");
  let action;
  if (hasActionFlags) {
    if (typeof flags.verb !== "string") throw new Error("--verb requires an owner action verb");
    let args = {};
    if (flags.args !== undefined) {
      try {
        args = JSON.parse(flags.args);
      } catch {
        throw new Error("--args requires a JSON object");
      }
    }
    action = { verb: flags.verb, args };
  }
  const needsYou = isNeedsYouType(type)
    ? validateNeedsYouFields(type, text, {
        ...(hasNeedsYouFlags ? { decides: flags.decides, do: flags.lean, alt: flags.alt.length ? flags.alt : undefined, kind: flags.kind, action } : {}),
        // Preserve omitted --gate as undefined so missing gates fail closed on the server instead of fabricating gate="none".
        ...(flags.gate !== undefined ? { gate: String(flags.gate) } : {}),
      })
    : null;
  const entry = await ctx.writeLog({
    type: who.type,
    text,
    refs: who.refs,
    agent: who.agent,
    ...(plan ? { plan } : {}),
    ...(flags.pass ? { pass: true } : {}),
    ...(needsYou ?? {}),
    // Preserve raw --gate value so invalid/ambiguous/blank gates fail closed on the server instead of pre-flattening to "none".
    ...(isNeedsYouType(type) && flags.gate !== undefined ? { gate: String(flags.gate) } : {}),
    ...(closes ? { closes } : {}),
    ...(dupOf ? { duplicateOf: dupOf } : {}),
    slot,
    replaces,
  });
  if (!entry?.chatFyi) {
    for (const w of needsYouWarnings(type, text, needsYou)) {
      process.stderr.write(`warning: ${w} (logged anyway)\n`);
    }
  }
  const { warnings: serverWarnings, ...logged } = entry ?? {};
  for (const warning of serverWarnings ?? []) process.stderr.write(`warning: ${warning}\n`);
  process.stdout.write(JSON.stringify(entry ? logged : entry) + "\n");
  // idea-2958: print the ref only when the server stamped the row with verified owner/Overlord authority; the Review-pin gate
  // refuses any other issuer, so a ref for an ordinary lead's record would only fail later.
  if ((overrideCallerAuth || overrideWindowAuth) && entry?.ts && !isOverrideAuthorityStamped(entry)) {
    process.stderr.write(`warning: no override-auth-ref: this record was not stamped with owner/Overlord authority (only the owner or the Squad Overlord can issue one), so the Review-pin gate will refuse it\n`);
  } else {
    if (overrideCallerAuth && entry?.ts) process.stderr.write(`override-auth-ref: ${entry.ts} (the caller passes --override-auth-ref ${entry.ts} within 15 minutes)\n`);
    if (overrideWindowAuth && entry?.ts) process.stderr.write(`override-auth-ref: ${entry.ts} (matching lanes pass --override-auth-ref ${entry.ts} until ${overrideWindowUntil})\n`);
  }
  if (entry?.decisionId) process.stderr.write(`decision id: ${entry.decisionId} (no longer needed? vs log decision "<why>" --closes ${entry.decisionId})\n`);
  else if (entry?.chatFyi) process.stderr.write(`${NEEDS_YOU_NO_CARD_NOTICE}\n`);
  if (entry?.close) {
    const c = entry.close;
    const dupNote = c.closed && entry.duplicateOf ? ` (duplicate of ${entry.duplicateOf})` : "";
    process.stderr.write(c.closed ? `closed ${c.id} (as ${c.as})${dupNote}\n` : `warning: close not honoured${c.id ? ` for ${c.id}` : ""}: ${c.reason} (decision logged anyway)\n`);
  }
  return 0;
}

/** G2: the Decision Desk id shape (server/decisions.mjs DECISION_ID_RE; the server re-checks every value). */
const DECISION_ID_SHAPE = /^n[yl]-[0-9a-f]{20}$/;

/** The tools.mjs identity for a resolved CLI identity: the agent id + token (X1b), team/lane/role as the claim to verify. */
function callerIdentity(identity) {
  return { agentId: identity.agentId, token: identity.token, team: identity.team.id, lane: identity.lane, role: identity.role };
}

/**
 * X1b client-side mirror of the server's log attribution (server/vibesquad-api.mjs agentLogFields), so an agent gets a
 * clear error instead of a bare 403 and the disk fallback writes what the server would: `you` is the owner's; a lead/Buddy
 * keeps today's types; a plain worker logs `metric`, or `done`/`blocker` with refs forced to itself; a digest worker
 * (per its record, never --digest / VS_DIGEST) logs `done`/`metric` with refs forced to the worker it digests.
 */
export function clientLogFields(identity, { type, refs, digestFlag = false, closes = "" } = {}) {
  const list = Array.isArray(refs) ? refs.map(String) : refs !== undefined && refs !== null ? [String(refs)] : [];
  const id = String(identity.agentId ?? "").trim();
  if (!id) return { agent: identity.agent, type, refs: list };
  if (type === "you" || type === LEGACY_USER_TYPE) throw new Error(`log type "${type}" is the owner's; an agent cannot write it`);
  if (digestFlag && !identity.digest) {
    throw new Error(`--digest / VS_DIGEST is ignored: digest identity comes from your agent record (${DIGEST_PROFILE} with digestFor), and ${id} is a ${identity.role || "worker"}`);
  }
  if (identity.role === "lead" || identity.role === "brainstorm") return { agent: id, type, refs: list };
  if (identity.digest) {
    if (type !== "done" && type !== "metric") throw new Error(`a digest worker may only log done or metric, not ${type}`);
    return { agent: id, type, refs: identity.digestFor ? [identity.digestFor] : list };
  }
  if (type === "done" || type === "blocker") return { agent: id, type, refs: [id] };
  if (type === "metric") return { agent: id, type, refs: list.filter((r) => !isRunnerId(r) || r === id) };
  // idea-629 mirror of agentLogFields: a schedule-spawned worker (protected `schedule` label on its runner record) may raise
  // needs-you as itself. The server re-checks against the runner's verified record; this only gives a clear error earlier.
  if (type === "needs-you" && identity.schedule) return { agent: id, type, refs: [id, ...list.filter((r) => !isRunnerId(r) && r !== id)] };
  // G2 mirror: that schedule-spawned worker may close its own needs-you with `vs log decision "<why>" --closes`.
  if (type === "decision" && identity.schedule && closes) return { agent: id, type, refs: [id] };
  throw new Error(`role=worker cannot write ${type} to the team log (only done, blocker or metric, as a self-report; needs-you only from a schedule-spawned agent); put it in your final message for your lead.`);
}

function readSinceMe(flags, identity) {
  let limit = MAX_READ_LINES;
  if (flags.limit !== undefined) {
    const parsed = Number(flags.limit);
    if (!Number.isInteger(parsed) || parsed < 1) throw new Error(`--limit must be a positive integer (got "${flags.limit}")`);
    limit = Math.min(parsed, MAX_READ_LINES);
  }

  const entries = readLog(identity);
  const cursors = readCursors(identity);
  const key = cursorKey(identity);
  const rawStart = Number(cursors[key]?.line ?? 0);
  const start = Number.isInteger(rawStart) && rawStart >= 0 ? Math.min(rawStart, entries.length) : 0;

  const unread = entries.slice(start);
  const matching = unread
    .filter((e) => e?.lane === identity.lane || HIGH_PRIORITY.has(e?.type))
    .slice(-limit);

  // Owner's entries come first when they are unread, then the rest in order.
  const isOwner = (e) => e?.type === "you" || e?.type === LEGACY_USER_TYPE;
  const owner = matching.filter(isOwner);
  const rest = matching.filter((e) => !isOwner(e));
  const ordered = [...owner, ...rest];

  if (ordered.length) process.stdout.write(ordered.map(formatEntry).join("\n") + "\n");

  if (!flags.peek) {
    setCursor(identity, key, { line: entries.length, ts: new Date().toISOString() });
  }
  return 0;
}

function lastHandoffIndex(entries, lane) {
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i]?.type === "handoff" && entries[i]?.lane === lane) return i;
  }
  return -1;
}

function laneMembers(agents, team) {
  return agents.filter((a) => {
    const labels = a.labels ?? {};
    if (labels.team) return resolveTeam(labels.team).id === team.id;
    const byPath = teamByPath(a.cwd);
    return byPath ? safeSegment(byPath.id) === team.id : false;
  });
}

// Runner agents live in the runner's own logs: shape them as agent rows.
function listAgentsViaRunner(env = process.env) {
  return listRunnerAgentsSync({ env }).map(agentRow);
}

function agentRow(a) {
  return {
    id: a.id,
    name: a.title,
    title: a.title,
    status: a.status,
    queued: a.queued ?? null,
    cwd: a.cwd ?? "",
    archivedAt: a.archivedAt ?? null,
    archived: Boolean(a.archivedAt),
    internal: false,
    labels: a.labels ?? {},
    requiresAttention: false,
    attentionReason: null,
    pendingPermissions: [],
    usage: null,
    lastUsage: a.lastUsage ?? null,
    resumable: a.resumable === true,
    lost: a.lost === true,
    exited: a.exited === true,
    createdAt: a.createdAt ?? null,
    updatedAt: a.updatedAt ?? null,
  };
}

// The live runner already holds every agent folded: ask it (the caller's agent token, or the owner's bearer) instead of
// re-folding every log here. Runner down, booting or refusing: the log fold, which only parses bytes appended since the last
// read (roster-index.mjs). unit-roster-no-refold: the per-call full fold was 7-11s of CPU and slowed the runner's own boot.
async function collectAgents(env = process.env) {
  return { agents: (await listRunnerAgentsLive({ env })).map(agentRow), source: "runner" };
}

function resolveCallerUsage(identity) {
  if (!identity.agentId) return null;
  if (isRunnerId(identity.agentId)) {
    const u = readRunnerAgentSync(identity.agentId)?.lastUsage;
    if (!u) return null;
    return { input: Number(u.inputTokens ?? 0), output: Number(u.outputTokens ?? 0), cached: 0 };
  }
  return null;
}

/** spawnSync wrapper for git / gh probes: never throws, always returns a result object. */
function run(command, args, timeoutMs) {
  try {
    return spawnSync(command, args, { encoding: "utf8", timeout: timeoutMs, windowsHide: true });
  } catch (err) {
    return { status: null, stdout: "", stderr: String(err?.message ?? err), error: err };
  }
}

function openPrs(cwd) {
  const remote = run("git", ["remote"], 1500);
  if (remote.error || remote.status !== 0 || !String(remote.stdout ?? "").trim()) return ["none (local repo)"];

  const gh = run("gh", ["pr", "list", "--limit", "5", "--json", "number,title,state,isDraft,headRefName"], GH_TIMEOUT_MS);
  if (gh.error || gh.status !== 0 || !String(gh.stdout ?? "").trim()) return ["none (local repo)"];

  try {
    const prs = JSON.parse(gh.stdout);
    if (!Array.isArray(prs) || prs.length === 0) return ["none (local repo)"];
    return prs.map((pr) => {
      const draft = pr.isDraft ? " (draft)" : "";
      return `#${pr.number} ${pr.title} — ${pr.state}${draft} — ${pr.headRefName}`;
    });
  } catch {
    return ["none (local repo)"];
  }
}

export const MAX_JUDGMENT_LINES = 40;

/** Validates lead-supplied Judgment text: non-empty, at most MAX_JUDGMENT_LINES lines. Throws (never truncates). */
export function validateJudgment(text) {
  const body = String(text ?? "").replace(/\r\n/g, "\n").replace(/\s+$/, "").replace(/^\s*\n/, "");
  if (!body.trim()) throw new Error("judgment is empty; write your Decisions/Gotchas/Next 3 Steps/Don't-Do");
  const count = body.split("\n").length;
  if (count > MAX_JUDGMENT_LINES) {
    throw new Error(`judgment is ${count} lines; the cap is ${MAX_JUDGMENT_LINES}. Shorten it and rerun (nothing was written).`);
  }
  return body;
}

function buildHandoffPacket(identity, agents, source, judgment) {
  const entries = readLog(identity);
  const lines = [];
  const now = new Date().toISOString();

  lines.push(`# Handoff — ${identity.team.name} / ${identity.lane} / ord${identity.ord}`);
  lines.push("");
  lines.push("## Auto State");
  lines.push("");
  lines.push(`- **Team / Lane / Ord:** ${identity.team.name} / ${identity.lane} / ord${identity.ord}`);
  lines.push(`- **Generated:** ${now}`);

  const usage = resolveCallerUsage(identity);
  if (usage) {
    lines.push(
      `- **Context Usage:** ~${Math.round(usage.input / 1000)}k tokens (last turn: ${usage.input} in / ${usage.output} out; ${usage.cached} cached read tokens this session)`,
    );
  } else {
    lines.push("- **Context Usage:** unknown (no usage recorded for this agent)");
  }

  const members = laneMembers(agents, identity.team);
  const inFlight = members.filter((a) => {
    const role = a.labels?.role ?? "";
    const status = String(a.status ?? "").toLowerCase();
    return role === "worker" && !["idle", "closed", "done"].includes(status);
  });

  lines.push("- **Workers in Flight:**");
  if (!inFlight.length) {
    lines.push("  - none");
  } else {
    for (const worker of inFlight) {
      const last = [...entries].reverse().find((e) => e?.agent === worker.id);
      const task = worker.labels?.task || worker.name || worker.id;
      const lastLine = last ? `last log: ${last.type} — ${last.text}` : "last log: none (workers report via digest)";
      lines.push(`  - ${task} (${worker.id.slice(0, 8)}) — ${worker.status || "unknown"} — ${lastLine}`);
    }
  }

  // idea-2821: the shared owner needs-you reader (unsnoozed); an older build's lead token flag is never listed as an owner ask.
  const needsYou = members.filter((a) => {
    const ny = ownerNeedsYouOf(a);
    return !!ny && !ny.snoozed;
  });
  const attention = members.filter((a) => a.requiresAttention);
  const perms = members.filter((a) => Array.isArray(a.pendingPermissions) && a.pendingPermissions.length > 0);

  lines.push("- **Pending Permissions & needs-you:**");
  if (!needsYou.length && !attention.length && !perms.length) {
    lines.push("  - none");
  } else {
    for (const a of perms) lines.push(`  - permission: ${a.name || a.id} (${a.pendingPermissions.length} pending)`);
    for (const a of needsYou) {
      lines.push(`  - needs-you: ${a.name || a.id} — ${ownerNeedsYouOf(a)?.reason}`);
    }
    for (const a of attention) {
      const alreadyListed = needsYou.includes(a) || perms.includes(a);
      if (!alreadyListed) lines.push(`  - attention: ${a.name || a.id} — ${a.attentionReason || "needs attention"}`);
    }
  }

  lines.push("- **Recent Team Log (since last handoff):**");
  const start = lastHandoffIndex(entries, identity.lane) + 1;
  const recent = entries
    .slice(start)
    .filter((e) => e?.lane === identity.lane || HIGH_PRIORITY.has(e?.type))
    .slice(-MAX_HANDOFF_LOG_LINES);
  if (!recent.length) {
    lines.push("  - none");
  } else {
    for (const entry of recent) {
      const refs = Array.isArray(entry.refs) && entry.refs.length ? ` [refs: ${entry.refs.join(", ")}]` : "";
      lines.push(`  - [${entry.ts}] ${entry.type} ${entry.agent}: ${entry.text}${refs}`);
    }
  }

  lines.push("- **Open PRs:**");
  for (const pr of openPrs(identity.cwd)) lines.push(`  - ${pr}`);

  lines.push("");
  if (judgment) {
    lines.push("## Judgment (max 40 lines)");
    lines.push("");
    lines.push(judgment);
    lines.push("");
  } else {
    lines.push("## Judgment (rerun `vs handoff --judgment-file <file>` or `--judgment -`; max 40 lines)");
    lines.push("");
    lines.push("### Decisions");
    lines.push("");
    lines.push("### Gotchas");
    lines.push("");
    lines.push("### Next 3 Steps");
    lines.push("");
    lines.push("### Don't-Do");
    lines.push("");
  }

  return lines.join("\n");
}

export function readJudgmentInput(flags, io = {}) {
  const isTTY = io.isTTY ?? (() => Boolean(process.stdin.isTTY));
  const readStdin = io.readStdin ?? (() => fs.readFileSync(0, "utf8"));
  if (flags.judgmentFile !== undefined && flags.judgment !== undefined) {
    throw new Error("pass only one of --judgment-file and --judgment -");
  }
  if (flags.judgmentFile !== undefined) {
    const file = path.resolve(String(flags.judgmentFile));
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (err) {
      throw new Error(`cannot read --judgment-file ${file}: ${err.message}`);
    }
    return validateJudgment(text);
  }
  if (flags.judgment !== undefined) {
    if (flags.judgment !== "-") throw new Error('--judgment takes "-" (read stdin); use --judgment-file <path> for a file');
    if (isTTY()) throw new Error("--judgment - needs piped stdin; use --judgment-file <path>");
    return validateJudgment(readStdin());
  }
  return null;
}

async function commandHandoff(flags) {
  const judgment = readJudgmentInput(flags); // validate before any write
  const identity = resolveIdentity(flags);
  const { agents, source } = await collectAgents();
  const packet = buildHandoffPacket(identity, agents, source, judgment);

  fs.mkdirSync(identity.teamDir, { recursive: true });
  const out = flags.out
    ? path.resolve(String(flags.out))
    : path.join(identity.teamDir, `packet-${safeSegment(identity.lane)}.md`);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, packet, "utf8");

  // Keep an ord-stamped snapshot too, so old packets stay readable after handoff.
  const snapshot = path.join(identity.teamDir, `handoff-${safeSegment(identity.lane)}-ord${safeSegment(identity.ord)}.md`);
  if (path.resolve(snapshot) !== path.resolve(out)) fs.writeFileSync(snapshot, packet, "utf8");

  process.stdout.write(out + "\n");
  if (!judgment) {
    process.stderr.write("Judgment not filled: rerun with `vs handoff --judgment-file <file>` or `vs handoff --judgment -` (never hand-edit the packet).\n");
  }
  process.stderr.write("Packet written. This does NOT start a successor: run `vs lead handoff` (pass `--reason \"<why>\"` if wedged) or `handoff_lead` to transfer the lane.\n");
  return 0;
}

function formatInboxCardLine(card) {
  const related = card.relatedCardId ? ` (goes with ${card.relatedCardId})` : "";
  const status = card.status === "parked" ? (parkedByTriage(card) ? " [held]" : " [untriaged]") : "";
  return `[${card.id}] ${card.laneId} · ${card.scope} — ${card.title}${related}${status}`;
}

/** `--lane bug` means the calling agent's own Squad bug lane (each Squad has its own); any other value is a lane id as typed. Returns { laneId, teamId }: a lane that resolves to a known Squad carries that Squad's id (never a conflicting --team). */
function resolveInboxScope(flags) {
  const raw = flags.lane ? String(flags.lane).trim() : "";
  const flagTeam = flags.team ? String(flags.team) : undefined;
  if (!raw) return { laneId: undefined, teamId: flagTeam };
  if (raw.replace(/^@+/, "").toLowerCase() !== "bug") {
    const hit = findLane(raw, flagTeam || "");
    return { laneId: raw, teamId: hit ? hit.team.id : flagTeam };
  }
  const me = resolveIdentity({ ...flags, lane: undefined }, { recordWins: true });
  const lane = findBugLane(me.team);
  if (!lane) throw new Error(`Squad ${me.team?.id || "(unknown)"} has no bug lane; pass the lane id explicitly`);
  return { laneId: lane.id, teamId: me.team.id };
}

async function commandInbox(flags) {
  const sub = String(flags._.shift() ?? "list").toLowerCase();
  const baseHome = path.resolve(process.env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad"));

  if (sub === "add") {
    const ideas = flags._.map((s) => String(s).trim()).filter(Boolean);
    if (!ideas.length) {
      throw new Error('inbox add needs at least one idea: vs inbox add "<idea 1>" ["<idea 2>" ...]');
    }
    const res = addInboxCards({
      ideas,
      ...resolveInboxScope(flags),
      source: flags.source ? String(flags.source) : flags.fromBrainstorm ? "brainstorm-dump" : "cli",
      splitDump: Boolean(flags.splitDump),
      requestId: flags.requestId ? String(flags.requestId) : undefined,
      cardType: flags.cardType ? String(flags.cardType) : undefined,
      payload: flags.payload ? JSON.parse(String(flags.payload)) : undefined,
      ownerPrinciple: flags.ownerPrinciple ? true : undefined,
      baseHome,
    });
    process.stdout.write(`${res.replayed ? "replayed" : "added"} ${res.added.length} untriaged ideas → Inbox (request ${res.requestId})\n`);
    for (const c of res.added) {
      process.stdout.write(`${formatInboxCardLine(c)}\n`);
    }
    return 0;
  }

  if (sub === "list" || sub === "ls") {
    const listRequestId = flags.requestId ? String(flags.requestId) : "";
    const listStatus = flags.status ? String(flags.status) : listRequestId ? "all" : "open";
    if (listStatus !== "all" && listStatus !== "open" && !INBOX_STATUSES.includes(listStatus)) {
      throw new Error(`inbox list --status must be one of: open, all, ${INBOX_STATUSES.join(", ")}`);
    }
    const cards = listInboxCards({
      ...resolveInboxScope(flags),
      status: listStatus,
      requestId: listRequestId,
      cardType: flags.cardType ? String(flags.cardType) : "",
      baseHome,
    });
    if (flags.json) {
      process.stdout.write(JSON.stringify(cards.map((card) => ({ ...card, held: parkedByTriage(card) })), null, 2) + "\n");
      return 0;
    }
    if (!cards.length) {
      process.stdout.write("(0 ideas in Inbox)\n");
      return 0;
    }
    // Held cards (triage --park stamps parkedAt) are listed after the queued ones, under their own header.
    const queued = cards.filter((c) => !parkedByTriage(c));
    const held = cards.filter(parkedByTriage);
    for (const c of queued) process.stdout.write(`${formatInboxCardLine(c)}\n`);
    if (held.length) {
      process.stdout.write(`-- held (${held.length}): parked on purpose, never kicked --\n`);
      for (const c of held) process.stdout.write(`${formatInboxCardLine(c)}\n`);
    }
    return 0;
  }

  if (sub === "triage") {
    // X1b + idea-137: the role check runs first, before any card id or action validation. An agent (id + token) is
    // verified with the runner and triages through POST /__vibesquad/inbox/triage, where the server re-checks role, Squad
    // and cards; an id without its token is a 403 and nothing is sent (X1d: no record-based local gate). The owner's shell
    // goes through the server too when it holds the local token, and writes directly only when the server is down.
    const me = resolveIdentity(flags, { recordWins: true });
    const ctx = createContext({ env: process.env, identity: callerIdentity(me) });
    const caller = agentCallerOf(ctx);
    if (caller) {
      await verifyCaller(ctx); // 403 on a wrong/missing token
      const role = ctx.identity.role;
      if (flags.delete) throw new Error("deleting cards is owner-only; use --archive");
      if (role !== "lead" && role !== "brainstorm") {
        throw new Error(`inbox archive/park is for leads and Buddies of the card's Squad; ${caller.id} is a ${role}. Put it in your final message for your lead to run.`);
      }
    } else if (!(await hasOwnerProof(ctx))) {
      // R1 H1: an empty agent id is the owner only with the local token in hand; a scrubbed shell is nobody.
      throw new Error("vs inbox triage: no owner proof; only the owner's shell or a lead/Buddy of the card's Squad may triage. Agents should use the vs CLI or VibeSquad MCP tools and must not use the owner's token.");
    }
    const viaServer = async (body) => {
      if (caller) return postToVsServer(ctx, "/__vibesquad/inbox/triage", body);
      try {
        return await postToVsServer(ctx, "/__vibesquad/inbox/triage", body);
      } catch (e) {
        if (e?.unreachable) return triageInboxCards({ ...body, baseHome });
        throw e;
      }
    };
    if (flags.merge) {
      const mergeStr = String(flags.merge).trim();
      let targetId = mergeStr;
      let sourceIds = flags._.map((s) => String(s).trim()).filter(Boolean);
      if (mergeStr.includes(",")) {
        const parts = mergeStr.split(",").map((s) => s.trim()).filter(Boolean);
        targetId = parts[0];
        sourceIds = [...parts.slice(1), ...sourceIds];
      }
      const res = await viaServer({ action: "merge", targetId, sourceIds });
      process.stdout.write(`merged [${res.mergedIds.join(", ")}] → ${res.card.id} (${res.card.title})\n`);
      return 0;
    }
    if (flags.bounce) {
      const cardId = String(flags.bounce).trim();
      const laneId = String(flags.lane || flags._[0] || "").trim();
      if (!laneId) throw new Error("inbox triage --bounce <cardId> requires --lane <newLane>");
      const res = await viaServer({
        action: "bounce",
        cardId,
        laneId,
        teamId: flags.team ? String(flags.team) : undefined,
        scope: flags.scope ? String(flags.scope) : undefined,
      });
      process.stdout.write(`bounced ${res.card.id} → ${res.card.laneId} (${res.card.teamId})\n`);
      return 0;
    }
    if (flags.accept || flags.reject || flags.setStatus) {
      const cardId = String(flags.accept || flags.reject || flags.setStatus).trim();
      const status = flags.accept ? "accepted" : flags.reject ? "rejected" : String(flags.status || "").trim();
      if (!INBOX_STATUSES.includes(status)) {
        throw new Error(`inbox triage status must be one of: ${INBOX_STATUSES.join(", ")}`);
      }
      const ownerGo = status === "accepted" ? flags.ownerGo?.trim() : undefined;
      const patch = { status };
      if (flags.until !== undefined) patch.parkUntil = String(flags.until);
      if (flags.ownerPrinciple) patch.ownerPrinciple = true;
      const res = await viaServer({ action: "update", cardId, patch, ownerGo });
      process.stdout.write(`${res.card.id} → ${res.card.status}
`);
      return 0;
    }
    if (flags.waitForEvidence) {
      const cardId = String(flags.waitForEvidence).trim();
      const { card } = await viaServer({ action: "update", cardId, patch: { waitForEvidence: true } });
      process.stdout.write(`waiting for evidence on ${card.id}\n`);
      return 0;
    }
    if (flags.archive || flags.park) {
      const verb = flags.archive ? "archive" : "park";
      const cardIds = [String(flags.archive || flags.park), ...flags._].map((s) => String(s).trim()).filter(Boolean);
      const parkPatch = { status: "parked" };
      if (flags.until !== undefined) parkPatch.parkUntil = String(flags.until);
      if (flags.ownerPrinciple) parkPatch.ownerPrinciple = true;
      for (const cardId of cardIds) {
        const res = verb === "archive"
          ? await viaServer({ action: "archive", cardId })
          : await viaServer({ action: "update", cardId, patch: parkPatch });
        process.stdout.write(`${verb === "archive" ? "archived" : "parked"} ${res.card.id}
`);
      }
      return 0;
    }
    if (flags.delete) {
      const res = await viaServer({ action: "delete", cardId: String(flags.delete).trim() });
      process.stdout.write(`deleted ${res.card.id}
`);
      return 0;
    }
    throw new Error("inbox triage needs --merge <targetId> <sourceId...>, --bounce <cardId> --lane <newLane>, --accept|--reject <cardId>, --archive|--park <cardId...>, --wait-for-evidence <cardId>, or --set-status <cardId> --status <status>");
  }

  if (sub === "reply") {
    // PTO v1.2 T: the bug-intake agent's answer to an alpha tester's card, the only agent output a tester reads (its thread).
    // Agents only (id + token, verified by the server: a lead/Buddy of the card's Squad, tester cards only); never the owner.
    const cardId = String(flags._.shift() ?? "").trim();
    const text = flags._.map((s) => String(s)).join(" ").trim();
    if (!/^idea-\d{1,12}$/.test(cardId) || !text) throw new Error('inbox reply needs a card id and text: vs inbox reply <idea-N> "<text>"');
    const me = resolveIdentity(flags, { recordWins: true });
    const ctx = createContext({ env: process.env, identity: callerIdentity(me) });
    if (!agentCallerOf(ctx)) throw new Error("vs inbox reply is for the Squad's bug-intake agent (needs VS_AGENT_ID + VS_AGENT_TOKEN); the owner answers in the app.");
    await verifyCaller(ctx);
    const res = await postToVsServer(ctx, "/__vibesquad/inbox/reply", { cardId, text });
    process.stdout.write(`replied on ${res.cardId} (tester thread line ${res.seq})\n`);
    return 0;
  }

  if (sub === "move") {
    const cardId = String(flags._.shift() ?? "").trim();
    const toSquad = String(flags.toSquad ?? "").trim();
    const reason = flags.reason ? String(flags.reason).trim() : undefined;
    const dryRun = Boolean(flags.dryRun);
    if (!cardId || !toSquad) {
      throw new Error('inbox move needs a card id and target Squad: vs inbox move <idea-N> --to-squad <squad id or name> [--reason "<why>"] [--dry-run]');
    }
    const me = resolveIdentity(flags, { recordWins: true });
    const ctx = createContext({ env: process.env, identity: callerIdentity(me) });
    const caller = agentCallerOf(ctx);
    if (caller) {
      await verifyCaller(ctx);
    } else if (!(await hasOwnerProof(ctx))) {
      throw new Error("vs inbox move: no owner proof; only the owner's shell or the card's Squad Overlord may move a card between Squads.");
    }
    const body = { cardId, toSquad, ...(reason ? { reason } : {}), ...(dryRun ? { dryRun: true } : {}) };
    let res;
    if (caller) {
      res = await postToVsServer(ctx, "/__vibesquad/inbox/move", body);
    } else {
      try {
        res = await postToVsServer(ctx, "/__vibesquad/inbox/move", body);
      } catch (e) {
        if (e?.unreachable) {
          let agents = null;
          try {
            agents = await listRunnerAgentsLive({ env: process.env });
          } catch {
            agents = null;
          }
          if (!Array.isArray(agents)) {
            process.stderr.write("note: server and runner unreachable; live-agent label check skipped\n");
          }
          res = await moveInboxCard({ ...body, baseHome }, undefined, {
            caller: { kind: "owner" },
            ...(Array.isArray(agents) ? { agents } : {}),
          });
        } else {
          throw e;
        }
      }
    }
    if (res.dryRun) {
      process.stdout.write(`[dry-run] would move ${res.oldCardId} (${res.fromSquad.id}) → Squad ${res.toSquad.name} (${res.toSquad.id}, _unassigned)${reason ? ` — ${reason}` : ""}\n`);
    } else {
      process.stdout.write(`moved ${res.oldCardId} → ${res.newCardId} in Squad ${res.toSquad.name} (${res.toSquad.id})\n`);
    }
    return 0;
  }

  throw new Error(`unknown inbox subcommand "${sub}". Use: vs inbox add | list | triage | reply | move`);
}

const WHO_TARGETS = new Set(["lead", "brainstorm", "buddy", "workers", "worker", "all"]);

function isRetiredAgent(labels) {
  return isRetiredRole(labels?.role);
}

function isDigestAgentRecord(labels) {
  return isDigestAgent(labels);
}

function effectiveAgentRole(a) {
  return resolveEffectiveAgentRole(a);
}

function resolveAgentTeamAndLane(a) {
  const resolved = resolveAgentIdentity(a, {
    teams: TEAM_DEFS,
    cwd: a.cwd,
  });
  if (!resolved.isOrphan) {
    return { teamId: resolved.teamId, lane: resolved.laneId, isOrphan: false };
  }
  return { teamId: "", lane: "", isOrphan: true };
}

function extractAgentTokens(a) {
  const usage = a?.lastUsage ?? a?.usage ?? a?.LastUsage ?? null;
  const candidates = [
    a?.labels?.["vs.mock-tokens"],
    a?.contextUsage?.usedTokens,
    a?.contextWindowUsedTokens,
    usage?.contextWindowUsedTokens ?? usage?.ContextWindowUsedTokens,
    usage?.usedTokens ?? usage?.UsedTokens,
    a?.inputTokens,
    usage?.inputTokens ?? usage?.InputTokens,
    usage?.cachedInputTokens ?? usage?.CachedTokens,
  ];
  let tokens = 0;
  for (const c of candidates) {
    const num = Number(c);
    if (Number.isFinite(num) && num > 0) {
      tokens = num;
      break;
    }
  }
  const tokensLabel = tokens > 0 && tokens < 1000 ? "1k" : `${Math.round(tokens / 1000)}k`;
  return { tokens, tokensLabel };
}

function formatWhoLine(entry) {
  const status = entry.queued ? `queued(${entry.queued.ahead})` : entry.status;
  return `${entry.title} · ${entry.id} · ${status} · ${entry.tokensLabel}`;
}

async function commandWho(flags) {
  const rawTarget = String(flags._[0] ?? "all").trim().toLowerCase();
  if (!WHO_TARGETS.has(rawTarget)) {
    throw new Error(`unknown who target "${rawTarget}". Use: lead | brainstorm | buddy | workers | all`);
  }
  const target =
    rawTarget === "buddy"
      ? "brainstorm"
      : rawTarget === "worker"
        ? "workers"
        : rawTarget;

  const identity = resolveIdentity(flags);
  const wantTeamId = identity.team.id.toLowerCase();
  // `who all` without --lane lists the whole squad, grouped by lane.
  const explicitLane = flags.lane ?? process.env.VS_LANE;
  // `who lead --team <other Squad>` with no --lane is that Squad's Overlord (its hub lane), the seat another Squad's
  // Overlord messages (cross-Squad input, runner crossSquadInput): the caller's own lane (label / VS_LANE) is not a lane
  // of that Squad. A lane of the named Squad, or a Squad without a hub lane, is unchanged (no guess).
  const teamLanes = identity.team.lanes ?? [];
  const hubLane = target === "lead" && flags.team && !flags.lane && !teamLanes.some((l) => String(l.id).toLowerCase() === identity.lane.toLowerCase())
    ? teamLanes.find((l) => isHubLane(identity.team, l))
    : null;
  const wantLane = (hubLane ? String(hubLane.id) : identity.lane).toLowerCase();
  const squadWide = target === "all" && !(typeof explicitLane === "string" && explicitLane.trim());

  const { agents } = await collectAgents();
  const rawMatched = [];
  // Removed teams (Remove team in the UI) are hidden; a leftover agent labelled with one is not listed.
  const removedLanes = new Set((identity.team.lanes ?? []).filter((l) => l.state === "removed").map((l) => String(l.id).toLowerCase()));

  for (const a of agents) {
    const hit = whoCandidate(a, { teams: TEAM_DEFS, wantTeamId, wantLane, squadWide, removedLanes });
    if (!hit) continue;
    const { teamId, lane, role } = hit;
    const status = agentDisplayStatus(a);
    const title = String(a.title ?? a.name ?? "").trim();

    if (target === "lead" && role !== "lead") continue;
    if (target === "brainstorm" && role !== "brainstorm") continue;
    if (target === "workers" && role !== "worker") continue;
    if (target === "all" && role !== "lead" && role !== "brainstorm" && role !== "worker") continue;

    rawMatched.push({ agent: a, title: title || a.id, role, status, teamId, lane, queued: a.queued ?? null });
  }

  if (squadWide) {
    const order = new Map(identity.team.lanes.map((l, i) => [String(l.id).toLowerCase(), i]));
    const rank = (m) => order.get(m.lane.toLowerCase()) ?? order.size;
    rawMatched.sort((x, y) => rank(x) - rank(y) || x.lane.localeCompare(y.lane));
  }

  const matched = rawMatched.map(({ agent: a, title, role, status, teamId, lane, queued }) => {
    const { tokens, tokensLabel } = extractAgentTokens(a);
    const entry = {
      id: a.id,
      title,
      role,
      status,
      queued,
      team: teamId,
      lane,
      tokens,
      tokensLabel,
    };
    return { ...entry, line: formatWhoLine(entry) };
  });

  // idea-3680: when no live lead/Buddy exists, find wakeable auto-archived lead/Buddy holders (never manually archived,
  // (old), former-*, or respawnedAs) so `vs who` shows ASLEEP (still exit 1 so callers never mistake asleep for live).
  const findAsleepEntries = (roleFilter) => {
    const wakeable = [];
    for (const a of agents) {
      if (!a?.archivedAt || a.labels?.["vs.auto-archived"] !== "1") continue;
      if (String(a.labels?.respawnedAs ?? "").trim()) continue;
      if (/^\s*\(old\)/i.test(String(a.title ?? a.name ?? ""))) continue;
      const proj = { ...a, archivedAt: null, archived: false, status: "idle", lost: false };
      const hit = whoCandidate(proj, { teams: TEAM_DEFS, wantTeamId, wantLane, squadWide, removedLanes });
      if (!hit) continue;
      const { teamId, lane, role } = hit;
      if (roleFilter === "all" ? role !== "lead" && role !== "brainstorm" : role !== roleFilter) continue;
      wakeable.push({ agent: proj, raw: a, title: String(a.title ?? a.name ?? "").trim() || a.id, role, teamId, lane });
    }
    if (!wakeable.length) return [];
    const topicOf = (m) => String(m.raw.labels?.topic ?? m.raw.labels?.["vs.inbox-card-id"] ?? "").trim().toLowerCase();
    const groups = new Map();
    for (const m of wakeable) {
      const k = `${m.lane.toLowerCase()}\0${m.role}\0${m.role === "lead" ? "" : topicOf(m)}`;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(m);
    }
    const picked = [];
    for (const group of groups.values()) {
      const { winner } = resolveLeadWinner(group.map((m) => m.agent));
      if (!winner) continue;
      const m = group.find((x) => x.raw.id === winner.id);
      if (m) picked.push(m);
    }
    if (squadWide) {
      const order = new Map(identity.team.lanes.map((l, i) => [String(l.id).toLowerCase(), i]));
      const rank = (m) => order.get(m.lane.toLowerCase()) ?? order.size;
      picked.sort((x, y) => rank(x) - rank(y) || x.lane.localeCompare(y.lane));
    }
    return picked.map(({ raw: a, title, role, teamId, lane }) => {
      const { tokens, tokensLabel } = extractAgentTokens(a);
      const entry = { id: a.id, title, role, status: "asleep", queued: null, team: teamId, lane, tokens, tokensLabel };
      return { ...entry, line: formatWhoLine(entry) };
    });
  };

  // Single-role seats resolve a winner (docs/PLAN_BUGS_BATCH2.md block 0 for Buddies): a closed-but-resumable holder
  // (a lost lead/Buddy) loses to a live one, and 2+ live holders of the same seat is a conflict. Buddies are one seat per topic.
  if (target === "lead" || target === "brainstorm") {
    const topicKey = (m) =>
      String(m.agent.labels?.topic ?? m.agent.labels?.["vs.inbox-card-id"] ?? "").trim().toLowerCase();
    const groups = new Map();
    for (const m of rawMatched) {
      const k = target === "lead" ? "" : topicKey(m);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(m);
    }
    const winners = [];
    const conflictRows = [];
    const handoffPending = new Map(); // winner id -> successor short name
    const staleByWinner = new Map(); // winner id -> stale entries
    const shortTitle = (t) => String(t).split(" · ")[0].trim() || String(t);
    for (const group of groups.values()) {
      const { winner, conflict, pending, stale = [], contenders = [] } = resolveLeadWinner(group.map((m) => m.agent));
      if (conflict) {
        const contenderSet = new Set(contenders);
        conflictRows.push(...group.filter((m) => (contenderSet.size ? contenderSet.has(m.agent.id) : !m.agent.lost)));
      } else if (winner) {
        winners.push(winner);
        if (pending.length) {
          const succ = group.find((m) => m.agent.id === pending[pending.length - 1]);
          handoffPending.set(winner.id, succ ? shortTitle(succ.title) : pending[0]);
        }
        if (stale.length) {
          const staleSet = new Set(stale);
          const byId = new Map(group.map((m) => [m.agent.id, m]));
          const staleItems = stale
            .map((id) => byId.get(id))
            .filter(Boolean)
            .filter((m) => staleSet.has(m.agent.id))
            .map((m) => ({ id: m.agent.id, title: shortTitle(m.title) }));
          if (staleItems.length) staleByWinner.set(winner.id, staleItems);
        }
      }
    }
    const conflictIds = new Set(conflictRows.map((m) => m.agent.id));
    const entries = (conflictIds.size
      ? matched.filter((m) => conflictIds.has(m.id))
      : matched.filter((m) => winners.some((w) => w.id === m.id))
    ).map((m) => {
      let next = m;
      if (handoffPending.has(m.id)) {
        const hp = handoffPending.get(m.id);
        next = { ...next, handoffPending: hp, line: `${next.line} · handoff pending → ${hp}` };
      }
      if (staleByWinner.has(m.id)) {
        const st = staleByWinner.get(m.id);
        const label = st.map((s) => `${s.title} (${s.id})`).join(", ");
        next = { ...next, staleLeads: st.map((s) => s.id), line: `${next.line} · stale: ${label}` };
      }
      return next;
    });
    if (!entries.length) {
      const asleep = findAsleepEntries(target);
      if (asleep.length) {
        if (flags.json) {
          process.stdout.write(JSON.stringify({ status: "asleep", entries: asleep }, null, 2) + "\n");
          return 1;
        }
        process.stdout.write("ASLEEP\n");
        for (const item of asleep) process.stdout.write(`${item.line}\n`);
        return 1;
      }
    }
    const status = conflictIds.size ? "conflict" : entries.length ? "ok" : "none";
    const exitCode = conflictIds.size ? 2 : entries.length ? 0 : 1;
    if (flags.json) {
      process.stdout.write(JSON.stringify({ status, entries }, null, 2) + "\n");
      return exitCode;
    }
    if (!entries.length) {
      process.stdout.write("NONE\n");
      return 1;
    }
    if (conflictIds.size) {
      process.stdout.write("CONFLICT\n");
      for (const item of entries) process.stdout.write(`${item.line}\n`);
      return 2;
    }
    for (const item of entries) process.stdout.write(`${item.line}\n`);
    return 0;
  }

  if (matched.length === 0 && target === "all") {
    const asleep = findAsleepEntries("all");
    if (asleep.length) {
      if (flags.json) {
        process.stdout.write(JSON.stringify({ status: "asleep", entries: asleep }, null, 2) + "\n");
        return 1;
      }
      process.stdout.write("ASLEEP\n");
      let lastLane = null;
      for (const item of asleep) {
        if (squadWide && item.lane !== lastLane) {
          process.stdout.write(`[${item.lane}]\n`);
          lastLane = item.lane;
        }
        process.stdout.write(`${item.line}\n`);
      }
      return 1;
    }
  }
  const status = matched.length > 0 ? "ok" : "none";
  const exitCode = matched.length > 0 ? 0 : 1;
  if (flags.json) {
    process.stdout.write(JSON.stringify({ status, entries: matched }, null, 2) + "\n");
    return exitCode;
  }
  if (matched.length === 0) {
    process.stdout.write("NONE\n");
    return 1;
  }
  let lastLane = null;
  for (const item of matched) {
    if (squadWide && item.lane !== lastLane) {
      process.stdout.write(`[${item.lane}]\n`);
      lastLane = item.lane;
    }
    process.stdout.write(`${item.line}\n`);
  }
  return 0;
}

async function commandWhoami(flags) {
  const agentId = String(flags.agent ?? process.env.PASEO_AGENT_ID ?? process.env.VS_AGENT_ID ?? "").trim();
  // `--agent` names a specific target: resolve it strictly from that agent's own record.
  // The caller's VS_LANE / VS_TEAM / VS_ROLE / VS_ORD env describe the *caller*, and must not
  // leak onto a different agent's identity (e.g. a worker's VS_ROLE=worker overriding a lead).
  const explicitTarget = typeof flags.agent === "string" && flags.agent.trim() !== "";
  let record = isRunnerId(agentId) ? readRunnerAgentSync(agentId) : null;

  const labels = record?.labels ?? {};
  const cwd = record?.cwd || process.cwd();

  const pick = (flagName, envName) => {
    const value = flags[flagName] ?? (explicitTarget ? "" : process.env[envName]);
    return typeof value === "string" && value.trim() ? value.trim() : "";
  };

  const laneOverride = pick("lane", "VS_LANE");
  const teamOverride = pick("team", "VS_TEAM");
  const roleOverride = pick("role", "VS_ROLE");
  const ordOverride = pick("ord", "VS_ORD");

  const { agents } = await collectAgents();
  const agentsById = new Map(agents.map((a) => [a.id, a]));

  const resolved = resolveAgentIdentity(
    {
      ...(record ?? {}),
      cwd,
      labels: {
        ...labels,
        ...(laneOverride ? { lane: laneOverride } : {}),
        ...(teamOverride ? { team: teamOverride } : {}),
        ...(roleOverride ? { role: roleOverride } : {}),
        ...(ordOverride ? { ord: ordOverride } : {}),
      },
    },
    {
      teams: TEAM_DEFS,
      cwd,
      lane: laneOverride || undefined,
      team: teamOverride || undefined,
      fallbackRole: roleOverride || labels.role || "worker",
      recomputeOrphan: Boolean(laneOverride || teamOverride),
      agentsById,
    },
  );

  let currentLead = null;
  if (!resolved.isOrphan && resolved.laneId && resolved.teamId) {
    const wantTeamId = resolved.teamId.toLowerCase();
    const wantLane = resolved.laneId.toLowerCase();
    const leadCandidates = [];
    for (const a of agents) {
      const status = String(a.status ?? "unknown").trim();
      if (a.archivedAt || a.archived || a.internal || (status.toLowerCase() === "closed" && a.resumable !== true)) continue;
      if (isRetiredAgent(a.labels ?? {})) continue;
      const aResolved = resolveAgentIdentity(a, { teams: TEAM_DEFS, cwd: a.cwd, agentsById });
      if (aResolved.isOrphan) continue;
      if (aResolved.teamId.toLowerCase() !== wantTeamId || aResolved.laneId.toLowerCase() !== wantLane) continue;
      if (effectiveAgentRole(a) !== "lead") continue;
      leadCandidates.push(a);
    }
    if (leadCandidates.length > 0) {
      const { winner } = resolveLeadWinner(leadCandidates);
      const lead = winner;
      const { tokens, tokensLabel } = extractAgentTokens(lead);
      const title = String(lead.title ?? lead.name ?? lead.id).trim();
      const status = agentDisplayStatus(lead);
      const line = formatWhoLine({ id: lead.id, title, status, tokensLabel });
      currentLead = {
        id: lead.id,
        title,
        status,
        ord: ordStringOf(lead.labels ?? {}),
        tokens,
        tokensLabel,
        line,
        summary: `${title} (${lead.id})`,
      };
    }
  }

  // Lane-less is orphan: JSON says lane: null + orphan: true, never lane: "".
  const orphan = Boolean(resolved.isOrphan || !resolved.laneId);
  const exitCode = orphan ? 1 : 0;
  if (flags.json) {
    const out = {
      agentId: agentId || null,
      lane: orphan ? null : resolved.laneId,
      squad: resolved.teamId,
      squadName: resolved.teamName,
      team: resolved.teamId,
      teamName: resolved.teamName,
      role: resolved.role,
      ord: resolved.ord,
      orphan,
      source: resolved.source,
      currentLead,
    };
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    return exitCode;
  }

  const ordPart =
    resolved.role === "lead" || resolved.role === "former-lead" ? ` · ord: ord${resolved.ord}` : "";
  const leadSummary = currentLead ? `${currentLead.title} (${currentLead.id})` : "NONE";
  process.stdout.write(
    `lane: ${resolved.laneId || "unassigned"} · squad: ${resolved.teamId} (${resolved.teamName}) · role: ${resolved.role}${ordPart} · lead: ${leadSummary}\n`,
  );
  return exitCode;
}

export async function commandProfileChain(flags, ctx = createContext(), out = s => process.stdout.write(s)) {
  const [noun, action, keys, ...ids] = flags._;
  if (noun !== "chain" || action !== "set" || !keys || !ids.length || flags.ref?.length || flags.alt?.length
    || Object.keys(flags).some(k => !["_", "ref", "alt", "json"].includes(k))) {
    throw new Error("usage: vs profiles chain set <role[,role...]> <provider> [<provider> ...] [--json]");
  }
  const result = await postToVsServer(ctx, "/__vibesquad/providers/chain", {
    roles: keys.split(","), providers: ids.flatMap(id => id.split(",")),
  });
  if (flags.json) out(JSON.stringify(result, null, 2) + "\n");
  else {
    for (const [role, chain] of Object.entries(result.chains)) out(`${role}: ${chain.join(" -> ")}\n`);
    for (const w of result.reviewCoverageWarnings) out(`Warning: ${w.writerFamily} (${w.stakes}) ${w.reason}\n`);
  }
  return 0;
}

function commandProfiles(flags) {
  if (flags._.length) return commandProfileChain(flags);
  const { profiles } = loadProfiles(undefined, { autoSeed: false, listBuiltins: true }); // idea-732: same set GET /api/profiles (and spawn_worker) accepts, read from the same file, so no server needed
  const rawRole = flags.role ? String(flags.role).trim().toLowerCase() : "";
  const wantRole =
    rawRole === "buddy"
      ? "brainstorm"
      : rawRole === "workers"
        ? "worker"
        : rawRole;
  const wantName = flags.name ? String(flags.name).trim().toLowerCase() : "";
  const includeNotes = Boolean(flags.notes);

  // P5c (idea-77) + R1 (PLAN_PER_ROLES_LADDER_1125): the roles (built live from the profiles, as the spawn hook routes
  // them) + the tier ladder. Old model-named profiles are hidden aliases (one count line; --aliases lists them) until R5.
  // Hidden roles (work-order) still route but are left out of the text listing; --json keeps them with hidden=true.
  // Filtered (--role/--name) and --json output keep today's profile shape.
  const roles = liveRoles(profiles);
  const ladder = loadTierLadder();
  const roleRows = Object.entries(roles).map(([key, r]) => ({
    key,
    name: r.name,
    label: roleProfileLabel(key, roles),
    tier: r.tier,
    providers: [...(r.providers ?? [])],
    ...roleRungView(key, r, ladder, flags.roles),
    ...(isHiddenRole(key, roles) ? { hidden: true } : {}),
  }));
  const listedRows = roleRows.filter((r) => !r.hidden);
  if (flags.roles) {
    if (flags.json) {
      process.stdout.write(JSON.stringify({ roles: roleRows, ladder, models: modelRows().map(({ id, pool, status }) => ({ id, pool, status })) }, null, 2) + "\n");
      return 0;
    }
    writeRoleRows(listedRows, ladder, true);
    return 0;
  }

  const matched = profiles.filter((p) => {
    if (wantRole && String(p.role ?? "").toLowerCase() !== wantRole) return false;
    if (wantName && !String(p.name ?? "").toLowerCase().includes(wantName)) return false;
    return true;
  });
  const aliasOf = (p) => legacyProfileRole(p.name)?.role ?? "";

  if (flags.json) {
    const out = matched.map((p) => {
      const item = {
        id: p.id ?? "",
        name: p.name,
        role: p.role,
        provider: p.provider,
        model: p.model,
        modeId: p.modeId ?? "default",
        ...(p.thinkingOptionId ? { thinkingOptionId: p.thinkingOptionId } : {}),
        ...(aliasOf(p) ? { aliasOf: aliasOf(p) } : {}),
        ...(includeNotes ? { notes: p.notes ?? "" } : {}),
      };
      return item;
    });
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    return matched.length > 0 ? 0 : 1;
  }

  const unfiltered = !wantRole && !wantName;
  let shown = matched;
  if (unfiltered) {
    writeRoleRows(listedRows, ladder);
    if (!flags.aliases) {
      // Roles only: custom (non-legacy) profiles are still spawnable by name, so they stay listed; old names are counted.
      // R1 fu: UX Reviewer - Opus is now a hidden alias of the UX Review role (was listed by name, idea-732).
      const legacy = matched.filter((p) => aliasOf(p));
      const builtinNames = new Set(DEFAULT_PACK_PROFILES.map((d) => String(d.name).toLowerCase()));
      const isBuiltin = (p) => builtinNames.has(String(p.name).toLowerCase());
      // Explicit coordinator picks already have a role row. Keep them in --role, --name and --json.
      shown = matched.filter(p => !aliasOf(p) && !(isBuiltin(p) && (p.role === "lead" || p.role === "brainstorm")));
      if (shown.length) process.stdout.write("\nOther profiles (spawn by exact name; [built-in] ships with the server, no role label):\n");
      for (const p of shown) writeProfileRow(p, isBuiltin(p) ? " [built-in]" : "", includeNotes);
      process.stdout.write(`\n${legacy.length} legacy alias${legacy.length === 1 ? "" : "es"} hidden (--aliases)\n`);
      return 0;
    }
    process.stdout.write("\nAliases (old profile names, routed as today until R5):\n");
  }

  if (shown.length === 0) {
    process.stdout.write("NONE\n");
    return unfiltered ? 0 : 1;
  }

  for (const p of shown) writeProfileRow(p, unfiltered && aliasOf(p) ? ` · alias of ${aliasOf(p)}` : "", includeNotes);
  return 0;
}

/** One `vs profiles` profile line (+ notes line with --notes). */
function writeProfileRow(p, suffix, includeNotes) {
  const id = p.id || "-";
  const mode = p.modeId || "default";
  process.stdout.write(`${p.name} · ${id} · ${p.provider}/${p.model} · mode=${mode}${suffix}\n`);
  if (includeNotes && p.notes) {
    process.stdout.write(`  notes: ${p.notes}\n`);
  }
}

/** idea-732: a role's model per provider, from the same tier ladder spawn routing reads (role tier -> ladder rung). */
function roleRungView(key, r, ladder, includeCapabilities) {
  const picks = new Map();
  for (const prov of r.providers ?? []) {
    const [x] = rankedRungs(prov, r.tier, key, ladder[prov]?.[r.tier], { stakes: "normal" });
    if (x?.model) picks.set(prov, x);
  }
  const rungs = Object.fromEntries([...picks].map(([pool, x]) => [pool, `${x.model}${x.effort ? `/${x.effort}` : ""}`]));
  if (!includeCapabilities) return { rungs };

  // Apply the same reordering condition as the role walk to the displayed tier and rungs.
  const customOrder = r.providersExplicit ?? !isRegistryOrder(key, r.providers);
  const ranked = !customOrder && [...picks.values()].every(x => x.row)
    ? rankRoleWalk([...picks.keys()], key, pool => picks.get(pool))
    : [];
  const positions = new Map(ranked.map((pool, index) => [pool, index + 1]));
  const capabilities = Object.fromEntries([...picks].map(([pool, pick]) => {
    const scoreSource = effectiveRoleScore(pick.row, key, pick)?.scoreSource ?? null;
    return [pool, { rank: scoreSource ? positions.get(pool) ?? null : null, scoreSource }];
  }));
  return { rungs, capabilities };
}

/** `vs profiles` roles block: one line per role (label, default tier, provider order), then the tier ladder. */
function writeRoleRows(roleRows, ladder, showCapabilities = false) {
  process.stdout.write("Roles (spawn with profile=<label>; stakes picks the model: tierA-* -> top, mechanical -> cheap; provider/model to override):\n");
  if (showCapabilities) {
    process.stdout.write("Capability ranks preview the listed tier at normal stakes. Live routing also considers modes, quotas, and Review writer lineage.\n");
  }
  for (const r of roleRows) {
    const rungs = Object.entries(r.rungs).map(([pool, model]) => {
      const capability = r.capabilities?.[pool];
      const source = capability?.scoreSource ? ` · scoreSource=${capability.scoreSource}` : "";
      return `${pool}=${model}${capability ? ` [rank=${capability.rank ?? "-"}${source}]` : ""}`;
    });
    process.stdout.write(`${r.name} · label=${r.label} · tier=${r.tier} · ${rungs.join(" > ")}\n`);
  }
  const trials = modelRows().filter(row => row.status === "trial").map(row => row.id);
  if (trials.length) process.stdout.write("\nTrial (explicit picks only) · " + trials.join(", ") + "\n");
  process.stdout.write("\nTier ladder (provider: top | mid | cheap):\n");
  const formatModel = (x) => (x?.model ? `${x.model}${x.effort ? `/${x.effort}` : ""} [${registryRow(x.model)?.status ?? "custom"}]` : "-");
  const rung = x => rungModels(x).map(formatModel).join(", ") || "-";
  for (const [fam, rungs] of Object.entries(ladder)) {
    process.stdout.write(`${fam}: ${rung(rungs.top)} | ${rung(rungs.mid)} | ${rung(rungs.cheap)}\n`);
  }
}

/**
 * Main checkout for `dir`: parent of `git rev-parse --git-common-dir`. For a linked worktree this is the
 * primary checkout, not the worktree itself. Falls back to `dir` when git fails or `dir` is not a repo.
 */
export function resolveMainCheckout(dir) {
  const start = path.resolve(dir);
  try {
    const r = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: start, encoding: "utf8" });
    const out = r.status === 0 ? String(r.stdout || "").trim() : "";
    if (out && path.basename(out) === ".git") return path.dirname(path.resolve(out));
  } catch {
    // fall through
  }
  return start;
}

const SHIM_MARKER_SH = "# Generated by VibeSquad installVsShim";
const SHIM_MARKER_CMD = "rem Generated by VibeSquad installVsShim";
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const SHIM_P = '([^"]+)';

function normalizeShimPath(p, platform = process.platform) {
  const slash = String(p).replace(/\\/g, "/");
  return platform === "win32" || /^[A-Za-z]:\//.test(slash)
    ? path.win32.normalize(slash).replace(/\\/g, "/").toLowerCase()
    : path.posix.normalize(slash);
}

function shimPathsEqual(a, b, platform = process.platform) {
  if (normalizeShimPath(a, platform) === normalizeShimPath(b, platform)) return true;
  try {
    if (fs.existsSync(a) && fs.existsSync(b)) {
      return normalizeShimPath(fs.realpathSync(a), platform) === normalizeShimPath(fs.realpathSync(b), platform);
    }
  } catch {}
  return false;
}

function isStaticAbsPath(p) {
  if (!p || /["'`$~\r\n\0%]/.test(p) || p.split(/[\\/]/).includes("..")) return false;
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) || /^\\\\[^\\/]+[\\/]/.test(p);
}

function expandKnownFallback(raw, env = process.env, homedir = os.homedir()) {
  const home = env.HOME || homedir;
  const m = raw.match(/^(?:\$(HOME|USERPROFILE)|%(USERPROFILE)%)[\\/]\.vibesquad[\\/]runtime[\\/]cli[\\/]vs\.mjs$/i);
  if (m) {
    const base = (m[1] || m[2]).toUpperCase() === "USERPROFILE" ? (env.USERPROFILE || home) : home;
    return base ? path.join(base, ".vibesquad", "runtime", "cli", "vs.mjs") : null;
  }
  return isStaticAbsPath(raw) ? raw : null;
}

function targetExistsState(p) {
  try {
    fs.statSync(p);
    return "exists";
  } catch (err) {
    return err?.code === "ENOENT" || err?.code === "ENOTDIR" ? "missing" : "unknown";
  }
}

// Match the full file against exact templates ever written by cli/vs.mjs or src-tauri/nsis/installer-hooks.nsh.
// A marker on an edited body never matches.
function matchGeneratedShim(content, kind, env = process.env) {
  const text = String(content).replace(/\r\n/g, "\n").replace(/\n$/, "");
  if (!text) return null;
  const groups = [];
  const add = (primary, requires = [primary]) =>
    requires.every(isStaticAbsPath) ? (groups.push({ primary, requires }), true) : false;
  const addFb = (raw) => {
    const p = expandKnownFallback(raw, env);
    return p ? (groups.push({ primary: p, requires: [p] }), true) : false;
  };
  const checkPairs = (m, n, fb) =>
    Array.from({ length: n }, (_, i) => [m[1 + i * 2], m[2 + i * 2]]).every(([a, b]) => a === b && add(a)) && addFb(fb) ? groups : null;
  const checkNsis = (m) =>
    m[1] === m[3] && m[2] === m[4] && m[5] === m[7] && m[6] === m[8] && m[9] === m[10] &&
    add(m[2], [m[1], m[2]]) && add(m[6], [m[5], m[6]]) && add(m[9]) && addFb(m[11]) ? groups : null;

  if (kind === "sh") {
    const mk = `(?:${escRe(SHIM_MARKER_SH)}\\n)?`;
    const fb = "$HOME/.vibesquad/runtime/cli/vs.mjs";
    for (const n of [1, 2, 3]) {
      const b = Array.from({ length: n }, (_, i) => `${i ? "elif" : "if"} \\[ -f "${SHIM_P}" \\]; then\\n  exec node "${SHIM_P}" "\\$@"\\n`).join("");
      const m = text.match(new RegExp(`^#!/bin/sh\\n${mk}${b}else\\n  exec node "${escRe(fb)}" "\\$@"\\nfi$`));
      if (m) return checkPairs(m, n, fb);
    }
    return null;
  }
  if (kind === "cmd") {
    const mk = `(?:${escRe(SHIM_MARKER_CMD)}\\n)?`;
    const fb = "%USERPROFILE%\\.vibesquad\\runtime\\cli\\vs.mjs";
    for (const n of [1, 2, 3]) {
      const b = Array.from({ length: n }, (_, i) => `${i ? "\\) else " : ""}if exist "${SHIM_P}" \\(\\n  node "${SHIM_P}" %\\*\\n`).join("");
      const m = text.match(new RegExp(`^@echo off\\n@chcp 65001 >nul 2>nul\\n${mk}${b}\\) else \\(\\n  node "${escRe(fb)}" %\\*\\n\\)$`));
      if (m) return checkPairs(m, n, fb);
    }
    const pair = `if exist "${SHIM_P}" if exist "${SHIM_P}" \\(\\n  "${SHIM_P}" "${SHIM_P}" %\\*\\n  exit /b %ERRORLEVEL%\\n\\)\\n`;
    let m = text.match(new RegExp(`^@chcp 65001 >nul 2>nul\\n@echo off\\n${pair}${pair}if exist "${SHIM_P}" \\(\\n  node "${SHIM_P}" %\\*\\n\\) else \\(\\n  node "${SHIM_P}" %\\*\\n\\)$`));
    if (m) return checkNsis(m);
    m = text.match(new RegExp(`^@echo off\\nif exist "${SHIM_P}" \\(\\n  node "${SHIM_P}" %\\*\\n\\) else \\(\\n  node "${SHIM_P}" %\\*\\n\\)$`));
    return m && m[1] === m[2] && add(m[1]) && addFb(m[3]) ? groups : null;
  }
  if (kind === "ps1") {
    const mk = `(?:${escRe(SHIM_MARKER_SH)}\\n)?`;
    const fb = "$HOME\\.vibesquad\\runtime\\cli\\vs.mjs";
    const utf8 = `${escRe("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8")}\\n${escRe("$OutputEncoding = [System.Text.Encoding]::UTF8")}\\n`;
    const vars = ["primary", "mainRepo", "fallback"];
    for (const n of [1, 2, 3]) {
      const decls = vars.slice(0, n).map((v) => `\\$${v} = "${SHIM_P}"\\n`).join("");
      const b = vars.slice(0, n).map((v, i) => `${i ? "\\} elseif" : "if"} \\(Test-Path -LiteralPath \\$${v}\\) \\{\\n  & node \\$${v} @args\\n  exit \\$LASTEXITCODE\\n`).join("");
      const m = text.match(new RegExp(`^#!/usr/bin/env pwsh\\n${mk}${utf8}${decls}${b}\\} else \\{\\n  & node "${escRe(fb)}" @args\\n  exit \\$LASTEXITCODE\\n\\}$`));
      if (m) return m.slice(1).every((p) => add(p)) && addFb(fb) ? groups : null;
    }
    const pair = `if \\(\\(Test-Path -LiteralPath "${SHIM_P}"\\) -and \\(Test-Path -LiteralPath "${SHIM_P}"\\)\\) \\{\\n  & "${SHIM_P}" "${SHIM_P}" @args\\n  exit \\$LASTEXITCODE\\n\\}\\n`;
    let m = text.match(new RegExp(`^${utf8}${pair}${pair}if \\(Test-Path -LiteralPath "${SHIM_P}"\\) \\{\\n  & node "${SHIM_P}" @args\\n\\} else \\{\\n  & node "${SHIM_P}" @args\\n\\}\\nexit \\$LASTEXITCODE$`));
    if (m) return checkNsis(m);
    m = text.match(new RegExp(`^if \\(Test-Path -LiteralPath "${SHIM_P}"\\) \\{\\n  & node "${SHIM_P}" @args\\n  exit \\$LASTEXITCODE\\n\\} else \\{\\n  & node "${SHIM_P}" @args\\n  exit \\$LASTEXITCODE\\n\\}$`));
    return m && m[1] === m[2] && add(m[1]) && addFb(m[3]) ? groups : null;
  }
  return null;
}

function inspectExistingShimFile(filePath, kind, ownTargets, { platform = process.platform, env = process.env } = {}) {
  let st;
  try { st = fs.lstatSync(filePath); } catch (err) {
    return err?.code === "ENOENT"
      ? { status: "missing" }
      : { status: "other", target: filePath, reason: `cannot inspect existing ${filePath}: ${err?.message ?? err}` };
  }
  if (st.isSymbolicLink()) {
    let target = filePath;
    try { target = path.resolve(path.dirname(filePath), fs.readlinkSync(filePath)); } catch {}
    const state = targetExistsState(filePath);
    return state === "missing"
      ? { status: "broken", target }
      : { status: "other", target, reason: state === "unknown" ? `cannot check symlink target ${target}` : undefined };
  }
  if (!st.isFile()) return { status: "other", target: filePath, reason: "not a regular file" };
  let content;
  try { content = fs.readFileSync(filePath, "utf8"); } catch (err) {
    return { status: "other", target: filePath, reason: `cannot read existing ${filePath}: ${err?.message ?? err}` };
  }
  if (!content.trim()) return { status: "broken", target: filePath };
  const groups = matchGeneratedShim(content, kind, env);
  if (!groups) return { status: "other", target: null, reason: "not a VS-generated shim" };
  for (const g of groups) {
    const states = g.requires.map(targetExistsState);
    if (states.includes("unknown")) return { status: "other", target: g.primary, reason: `cannot check target ${g.primary}` };
    if (states.every((s) => s === "exists")) {
      return ownTargets.some((t) => shimPathsEqual(g.primary, t, platform))
        ? { status: "same", target: g.primary }
        : { status: "other", target: g.primary };
    }
  }
  return { status: "broken", target: groups[0].primary };
}

export function installVsShim({ binDirs, targetScript, baseHome, force = false, repoint = true, platform = process.platform } = {}) {
  const resolvedBaseHome = path.resolve(
    baseHome || process.env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad"),
  );
  const defaultBaseHome = path.resolve(os.homedir(), ".vibesquad");
  const hasExplicitBinDirs = Array.isArray(binDirs) && binDirs.length > 0;
  const sameBaseHome = process.platform === "win32"
    ? resolvedBaseHome.toLowerCase() === defaultBaseHome.toLowerCase()
    : resolvedBaseHome === defaultBaseHome;
  const ownRoot = path.resolve(import.meta.dirname, "..");
  // A linked worktree must never be pinned into a shim: point at the main checkout instead (--force opts out).
  const mainRoot = resolveMainCheckout(ownRoot);
  const inLinkedWorktree = path.resolve(mainRoot) !== ownRoot;
  const repoRoot = inLinkedWorktree && !force ? mainRoot : ownRoot;
  const runtimeDir = path.join(resolvedBaseHome, "runtime");
  // The default global shim is the machine's `vs`: a linked worktree (a unit branch) must not rewrite it.
  if (inLinkedWorktree && !force && !hasExplicitBinDirs) {
    throw new Error(`refusing to write the default global shim from a linked worktree (${ownRoot}); run install-shim from the main checkout (${mainRoot}), or pass --bin-dir <dir> or --force`);
  }
  // Default global bin dirs must only be written for the default VS home (~/.vibesquad), never an overridden clone home.
  if (!hasExplicitBinDirs && !force && !sameBaseHome) {
    throw new Error(`refusing to write the default global shim with a non-default VS home (${resolvedBaseHome}); expected ${defaultBaseHome}, or pass --bin-dir <dir> or --force`);
  }
  // Default global bin dirs must not get a fallback runtime that lives under the temp dir (test HOME leak).
  if (!hasExplicitBinDirs && !force) {
    const rel = path.relative(path.resolve(os.tmpdir()), runtimeDir);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      throw new Error(`refusing to write the default global shim with a runtime under the temp dir (${runtimeDir}); pass --bin-dir <dir> or --force`);
    }
  }

  const primaryScript = path.resolve(targetScript || path.join(repoRoot, "cli", "vs.mjs"));
  const mainRepoScript = path.join(mainRoot, "cli", "vs.mjs");
  const fallbackScript = path.join(runtimeDir, "cli", "vs.mjs");
  const ownTargets = targetScript ? [primaryScript] : [primaryScript, mainRepoScript];

  const resolvedBinDirs = hasExplicitBinDirs
    ? binDirs.map((d) => path.resolve(String(d)))
    : platform === "win32"
      ? [
          path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "npm"),
          path.join(os.homedir(), ".local", "bin"),
        ]
      : [path.join(os.homedir(), ".local", "bin")];

  const skipped = [];
  let writableDirs = resolvedBinDirs;
  if (!repoint && !force) {
    const checkEntries = platform === "win32"
      ? [["vs", "sh"], ["vs.cmd", "cmd"], ["vs.ps1", "ps1"]]
      : [["vs", "sh"]];
    writableDirs = [];
    for (const dir of resolvedBinDirs) {
      let dirSkip = null;
      for (const [name, kind] of checkEntries) {
        const filePath = path.join(dir, name);
        const info = inspectExistingShimFile(filePath, kind, ownTargets, { platform });
        if (info.status === "other") {
          const who = info.target ? `points to ${info.target}` : (info.reason || "points elsewhere");
          dirSkip = {
            dir,
            file: filePath,
            target: info.target ?? null,
            reason: `leaving existing vs command in ${dir} unchanged (${who}; this install is ${primaryScript})`,
          };
          break;
        }
      }
      if (dirSkip) skipped.push(dirSkip);
      else writableDirs.push(dir);
    }
    if (!writableDirs.length || (!hasExplicitBinDirs && skipped.length)) {
      // sync-runtime owns refreshing ~/.vibesquad/runtime when start-up skips writing the shim.
      return {
        ok: true,
        runtimeDir,
        targetScript: primaryScript,
        fallbackScript,
        binDirs: resolvedBinDirs,
        files: [],
        skipped,
      };
    }
  }

  const skillDir = path.join(repoRoot, BUILTIN_SKILLS_PATH);
  const skillFiles = confinedSkillFiles(repoRoot, skillDir);
  const runtimeFiles = [
    ...skillFiles.map(file => path.join(BUILTIN_SKILLS_PATH, file.name)),
    "cli/vs.mjs",
    "teams.json",
    "teams.example.json",
    "server/teams-file.mjs",
    "server/runtime-dir.mjs", // scripts/restart-runtime.mjs imports it
    "server/user-settings.mjs",
    "server/identity.mjs",
    "server/inbox.mjs",
    "server/profiles.mjs",
    "server/brainstorm.mjs",
    "server/brief-path.mjs",
    "server/whos-here.mjs",
    "server/stale-runtime.mjs",
    "server/pin-ideas.mjs",
    "docs/profiles/DEFAULT_PACK.md",
    "scripts/restart-runtime.mjs", // `vs restart` launches it from beside cli/
    "scripts/remote/gui-wrapper.ps1", // `vs remote --gui` stages it on the remote Windows host
    ...vsImportClosure(repoRoot),
  ];

  if (path.resolve(repoRoot) !== path.resolve(runtimeDir)) {
    for (const rel of runtimeFiles) {
      const src = path.join(repoRoot, rel);
      const dst = path.join(runtimeDir, rel);
      try {
        if (fs.existsSync(src)) { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); } else if (rel === "teams.json" && !fs.existsSync(dst)) { const ex = path.join(repoRoot, "teams.example.json"); if (fs.existsSync(ex)) { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(ex, dst); } }
      } catch {
        // best-effort copy
      }
    }
    linkNodeModules(repoRoot, runtimeDir);
  }

  const uniqueScripts = [];
  const seenScripts = new Set();
  for (const s of [primaryScript, mainRepoScript, fallbackScript]) {
    const key = platform === "win32" ? s.replace(/\\/g, "/").toLowerCase() : s.replace(/\\/g, "/");
    if (seenScripts.has(key)) continue;
    seenScripts.add(key);
    uniqueScripts.push(s);
  }
  const uniquePosix = uniqueScripts.map((s) => s.replace(/\\/g, "/"));

  const shLines = ["#!/bin/sh", SHIM_MARKER_SH];
  uniquePosix.forEach((p, i) => {
    shLines.push(`${i === 0 ? "if" : "elif"} [ -f "${p}" ]; then`);
    shLines.push(`  exec node "${p}" "$@"`);
  });
  shLines.push("else", '  exec node "$HOME/.vibesquad/runtime/cli/vs.mjs" "$@"', "fi", "");
  const shContent = shLines.join("\n");

  const cmdLines = ["@echo off", "@chcp 65001 >nul 2>nul", SHIM_MARKER_CMD];
  uniqueScripts.forEach((s, i) => {
    cmdLines.push(`${i === 0 ? "if" : ") else if"} exist "${s}" (`);
    cmdLines.push(`  node "${s}" %*`);
  });
  cmdLines.push(") else (", '  node "%USERPROFILE%\\.vibesquad\\runtime\\cli\\vs.mjs" %*', ")", "");
  const cmdContent = cmdLines.join("\r\n");

  const ps1Vars = ["primary", "mainRepo", "fallback"];
  const ps1Lines = [
    "#!/usr/bin/env pwsh",
    SHIM_MARKER_SH,
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$OutputEncoding = [System.Text.Encoding]::UTF8",
    ...uniqueScripts.map((s, i) => `$${ps1Vars[i]} = "${s}"`),
  ];
  uniqueScripts.forEach((_, i) => {
    const v = `$${ps1Vars[i]}`;
    ps1Lines.push(`${i === 0 ? "if" : "} elseif"} (Test-Path -LiteralPath ${v}) {`);
    ps1Lines.push(`  & node ${v} @args`);
    ps1Lines.push("  exit $LASTEXITCODE");
  });
  ps1Lines.push("} else {", '  & node "$HOME\\.vibesquad\\runtime\\cli\\vs.mjs" @args', "  exit $LASTEXITCODE", "}", "");
  const ps1Content = ps1Lines.join("\n");

  const writeShim = (filePath, content) => {
    try {
      if (fs.lstatSync(filePath).isSymbolicLink()) fs.unlinkSync(filePath);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    fs.writeFileSync(filePath, content, "utf8");
  };
  const files = [];
  for (const dir of writableDirs) {
    fs.mkdirSync(dir, { recursive: true });
    const shFile = path.join(dir, "vs");
    const cmdFile = path.join(dir, "vs.cmd");
    const ps1File = path.join(dir, "vs.ps1");
    writeShim(shFile, shContent);
    // The .cmd/.ps1 launchers are Windows-only; off win32 only the POSIX `vs` script is written (audit R9).
    if (platform !== "win32") {
      try {
        fs.chmodSync(shFile, 0o755);
      } catch {
        // best effort
      }
      files.push(shFile);
      continue;
    }
    writeShim(cmdFile, cmdContent);
    writeShim(ps1File, ps1Content);
    try {
      fs.chmodSync(shFile, 0o755);
      fs.chmodSync(ps1File, 0o755);
    } catch {
      // ignore chmod on Windows
    }
    files.push(shFile, cmdFile, ps1File);
  }

  return {
    ok: true,
    runtimeDir,
    targetScript: primaryScript,
    fallbackScript,
    binDirs: resolvedBinDirs,
    files,
    skipped,
  };
}

// ---------------------------------------------------------------------------
// vs pin new: a pinned Team from an idea (docs/PLAN_PINNED_FEATURES.md §5). Writes the lane to
// teams.json and the brief; never spawns an agent (`vs buddy restart --lane <id>` or the pin's Spin Up button starts its Brainstorm).
// ---------------------------------------------------------------------------

function extractBriefBullets(markdown, heading) {
  const lines = String(markdown ?? "").replace(/\r\n/g, "\n").split("\n");
  const headIdx = lines.findIndex((l) => new RegExp(`^##\\s+${heading}\\b`, "i").test(l.trim()));
  if (headIdx < 0) return [];
  const out = [];
  for (let i = headIdx + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i].trim())) break;
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (/^[-*]\s+\((?:none|what makes|VibeSquad)/i.test(trimmed)) continue;
    out.push(lines[i]);
  }
  return out;
}

function appendBulletsToSection(markdown, heading, bullets) {
  if (!bullets.length) return markdown;
  const lines = String(markdown ?? "").replace(/\r\n/g, "\n").split("\n");
  const headIdx = lines.findIndex((l) => new RegExp(`^##\\s+${heading}\\b`, "i").test(l.trim()));
  if (headIdx < 0) {
    return [...lines, "", `## ${heading}`, ...bullets].join("\n");
  }
  let endIdx = headIdx + 1;
  while (endIdx < lines.length && !/^##\s+/.test(lines[endIdx].trim())) endIdx++;
  // Remove placeholder "(none recorded yet)" or "None." if present in this section
  for (let i = endIdx - 1; i > headIdx; i--) {
    if (/^[-*]\s+\(?(?:none|nothing)(?: recorded)?(?: yet)?\)?\.?$/i.test(lines[i].trim())) {
      lines.splice(i, 1);
      endIdx--;
    }
  }
  while (endIdx > headIdx + 1 && !lines[endIdx - 1].trim()) endIdx--;
  lines.splice(endIdx, 0, ...bullets);
  return lines.join("\n");
}

function matchLaneRef(lanes, rawRef) {
  const clean = String(rawRef ?? "").trim().replace(/^@+/, "").toLowerCase();
  if (!clean) return null;
  return (
    lanes.find((l) => String(l.id).toLowerCase() === clean) ??
    lanes.find((l) => String(l.name ?? "").toLowerCase() === clean) ??
    lanes.find((l) => String(l.code ?? "").toLowerCase() === clean) ??
    lanes.find((l) => (l.aliases ?? []).some((a) => String(a).toLowerCase() === clean)) ??
    null
  );
}

function loadPinTeamsSnapshot(flags) {
  const file = resolveTeamsFilePath();
  const revision = String(flags?.revision ?? flags?.base ?? process.env.VS_TEAMS_REVISION ?? teamsRevision(file));
  const { value: cur } = readJsonFileWithBom(file, { fallback: null, label: "teams.json" });
  const prevDoc = Array.isArray(cur?.teams) ? structuredClone(cur) : null;
  const doc = prevDoc ? structuredClone(prevDoc) : structuredClone(TEAMS_FILE);
  return { file, revision, prevDoc, doc };
}

function findSquadInDoc(doc, value) {
  if (!value) return null;
  const needle = String(value).toLowerCase();
  return (
    (doc.teams ?? []).find((t) => String(t.id).toLowerCase() === needle || String(t.name).toLowerCase() === needle) ??
    findTeamDef(value)
  );
}

function savePinTeams(doc, revision, flags, { prevDoc = null, writeBrief } = {}) {
  if (typeof flags?.beforeWrite === "function") flags.beforeWrite();
  const res = writeTeamsRegistry({ ...doc, teams: doc.teams, revision });
  if (res.status === 409) {
    process.stderr.write(
      `Error: teams.json changed (stale revision ${revision}, current ${res.body?.revision ?? "unknown"}); re-read teams.json and retry.\n`,
    );
    return { ok: false, status: 409, revision: res.body?.revision };
  }
  let written;
  if (typeof writeBrief === "function") {
    try {
      written = writeBrief();
    } catch (err) {
      if (prevDoc && Array.isArray(prevDoc.teams)) {
        try {
          writeTeamsRegistry({ ...prevDoc, teams: prevDoc.teams, revision: res.body?.revision });
        } catch {}
      }
      throw err;
    }
  }
  return { ok: true, status: res.status, file: res.file, revision: res.body?.revision, written };
}

/**
 * `vs pin merge <from> <into>`: folds <from>'s brief into <into> and marks <from> removed. Owner, the same-Squad Overlord or
 * the same-Squad hub Buddy only (assertPinAdminCaller allowHubBuddy): before the gate any agent could remove a lane by merging it.
 */
export async function commandPinMerge(flags, { env = process.env, ...gateOpts } = {}) {
  const fromRaw = String(flags._[0] ?? "").trim();
  const intoRaw = String(flags._[1] ?? "").trim();
  if (!fromRaw || !intoRaw) {
    throw new Error('usage: vs pin merge <from-lane> <into-lane> [--note "<shared contract>"] [--team <squad>]');
  }
  const note = String(flags.note ?? flags.brief ?? "").trim();
  const { file, revision, prevDoc, doc } = loadPinTeamsSnapshot(flags);
  const identity = resolveIdentity({ ...flags, lane: undefined });
  const squadDef = findSquadInDoc(doc, flags.team ? String(flags.team) : identity.team.id) ?? findSquadInDoc(doc, identity.team.name);
  if (!squadDef) throw new Error(`unknown squad "${flags.team ?? identity.team.name}". Pass --team <squad>.`);

  const target = doc.teams.find((t) => t.id === squadDef.id);
  if (!target) throw new Error(`squad "${squadDef.id}" is not in ${file}`);

  // Gate before lane lookup: an unauthorized caller gets 403, not an "unknown lane" probe of the Squad's lanes.
  const caller = await assertPinAdminCaller("merge", target.id, doc.teams, env, { ...gateOpts, allowHubBuddy: true });
  const lanes = target.lanes ?? [];
  const fromLane = matchLaneRef(lanes, fromRaw);
  const intoLane = matchLaneRef(lanes, intoRaw);
  if (!fromLane) throw new Error(`unknown source lane "${fromRaw}" in ${squadDef.name}`);
  if (!intoLane) throw new Error(`unknown target lane "${intoRaw}" in ${squadDef.name}`);
  if (fromLane.id === intoLane.id) throw new Error("source and target lanes must be different");
  // Merging marks <from> removed, so the hub lane is refused as the source for everyone, same as `vs pin remove`.
  if (isHubLane(target, fromLane)) {
    throw new Error(`vs pin merge: ${fromLane.id} is ${squadDef.name}'s hub lane (the Overlord's); it cannot be merged away. Merge a feature lane into it instead.`);
  }

  const briefRoot = process.env.VIBESQUAD_ROOT ? path.resolve(process.env.VIBESQUAD_ROOT) : undefined;
  const fromBrief = readBrainstormSummary(fromLane.id, briefRoot, { teamId: squadDef.id }).content;
  const intoSummary = readBrainstormSummary(intoLane.id, briefRoot, { teamId: squadDef.id });
  let merged = intoSummary.content.includes("## Open")
    ? intoSummary.content
    : newPinBrief(intoLane.id, intoLane.name || intoLane.id, "");

  const tagBullet = (line) =>
    /^\s*[-*]\s+/.test(line) ? line.replace(/^(\s*[-*]\s+)/, `$1[from ${fromLane.name || fromLane.id}] `) : line;

  const decidedBullets = [
    ...(note ? [`- [Merged ${fromLane.name || fromLane.id} -> ${intoLane.name || intoLane.id}] ${note}`] : []),
    ...extractBriefBullets(fromBrief, "Decided").map(tagBullet),
  ];
  const openBullets = extractBriefBullets(fromBrief, "Open").map(tagBullet);

  merged = appendBulletsToSection(merged, "Decided", decidedBullets);
  merged = appendBulletsToSection(merged, "Open", openBullets);

  const nowIso = new Date().toISOString();
  const existingAliases = Array.isArray(intoLane.aliases) ? intoLane.aliases.map((a) => String(a).trim()).filter(Boolean) : [];
  const seenAliases = new Set([
    String(intoLane.id ?? "").toLowerCase(),
    ...(intoLane.code ? [String(intoLane.code).toLowerCase()] : []),
    ...existingAliases.map((a) => a.toLowerCase()),
  ]);
  const mergedAliases = [...existingAliases];
  for (const rawAlias of [
    fromLane.id,
    fromLane.code ? String(fromLane.code).toLowerCase() : null,
    ...(fromLane.aliases ?? []),
  ]) {
    const cleanAlias = String(rawAlias ?? "").trim();
    if (!cleanAlias) continue;
    const key = cleanAlias.toLowerCase();
    if (seenAliases.has(key)) continue;
    seenAliases.add(key);
    mergedAliases.push(cleanAlias);
  }
  target.lanes = lanes.map((l) => {
    if (l.id === fromLane.id) {
      const { doneAt, ...rest } = l;
      return { ...rest, state: "removed", removedAt: nowIso };
    }
    if (l.id === intoLane.id && mergedAliases.length > 0) {
      return { ...l, aliases: mergedAliases };
    }
    return l;
  });
  const saved = savePinTeams(doc, revision, flags, {
    prevDoc,
    writeBrief: () => writeBrainstormSummary(intoLane.id, merged, briefRoot, { teamId: squadDef.id }),
  });
  if (!saved.ok) return 1;
  const written = saved.written;

  const logEntry = {
    ts: nowIso,
    agent: caller.owner ? identity.agent || "RiffBot" : caller.id,
    lane: intoLane.id,
    type: "decision",
    text: `Merged ${fromLane.name || fromLane.id} (${fromLane.id}) -> ${intoLane.name || intoLane.id} (${intoLane.id})${note ? `: ${note}` : ""}`.slice(0, MAX_TEXT),
    refs: [fromLane.id, intoLane.id, written.path],
  };
  const homeDir = path.resolve(process.env.VIBESQUAD_HOME || BASE_DIR);
  appendLog({ ...identity, team: squadDef, lane: intoLane.id, teamDir: path.join(homeDir, "teams", squadDef.id) }, logEntry);

  if (flags.json) {
    process.stdout.write(
      JSON.stringify({ ok: true, squad: squadDef.id, from: fromLane.id, into: intoLane.id, brief: written.path, revision: saved.revision }, null, 2) + "\n",
    );
    return 0;
  }
  process.stdout.write(
    `Merged ${fromLane.name} (${fromLane.id}) into ${intoLane.name} (${intoLane.id}). Updated ${written.path} and marked ${fromLane.id} removed.\n`,
  );
  return 0;
}

/**
 * idea-632: who may hide, unhide or remove a pinned lane. The owner's shell (owner proof: no agent id + the local token), or
 * the Overlord (a live lead on the hub lane) of the lane's OWN Squad, with the Overlord identified by its token (/verify-agent,
 * the vs restart proofs). The VS_ROLE/VS_LANE/VS_TEAM env are never read. Any other agent, or another Squad's Overlord, is
 * refused. `allowHubBuddy` also lets that Squad's hub Buddy (role brainstorm on the hub lane) through: `vs pin merge` only,
 * since HUB_BUDDY_RULES (server/hooks/agent-duties.ts) has the hub Buddy fold lanes after the user confirms.
 * `identity` is a DI shortcut for tests ({ role, team: { id }, lane }); `hasOwnerProof` / `verify` inject the proofs.
 */
export async function assertPinAdminCaller(verb, squadId, teams, env = process.env, { identity = null, hasOwnerProof = ownerProofFromEnv, verify = (c) => verifyAgentForRestart(c, env), allowHubBuddy = false } = {}) {
  const id = String(env.VS_AGENT_ID ?? "").trim() || String(env.PASEO_AGENT_ID ?? "").trim();
  if (!id || !isRunnerId(id)) {
    if (!hasOwnerProof(env)) throw new Error(`vs pin ${verb}: no owner proof; only the owner's shell or the Squad's Overlord may ${verb} a lane. Agents should use the vs CLI or VibeSquad MCP tools and must not use the owner's token.`);
    return { owner: true, id: "owner" };
  }
  let who = identity;
  if (!who) {
    const token = String(env.VS_AGENT_TOKEN ?? "").trim();
    if (!token) throw new Error(`vs pin ${verb}: 403: ${id} has no VS_AGENT_TOKEN, so it cannot be verified; refusing.`);
    let rec;
    try {
      rec = await verify({ id, token });
    } catch (e) {
      if (e?.status === 403) throw new Error(`vs pin ${verb}: 403: ${id}'s token does not match the runner's (or the agent is gone/retired); refusing.`);
      throw new Error(`vs pin ${verb}: could not verify ${id} with the runner: ${e?.message ?? e}`);
    }
    rec = rec?.agent ?? rec;
    if (!rec || String(rec.id ?? "") !== id) throw new Error(`vs pin ${verb}: 403: the runner does not know ${id}; refusing.`);
    who = { role: String(rec.role ?? "").trim().toLowerCase(), team: { id: rec.team ?? "" }, lane: rec.lane ?? "" };
  }
  const want = String(squadId ?? "").toLowerCase();
  const teamHit = resolveRegistryTeam(teams, who.team?.id); // an ambiguous Squad id authorizes nothing
  const team = teamHit.kind === "found" ? teamHit.team : null;
  const lane = team ? findLaneInRegistry(who.lane, teams, team.id)?.lane : null;
  const roleOk = who.role === "lead" || (allowHubBuddy && who.role === "brainstorm");
  if (!roleOk || !team || !lane || !isHubLane(team, lane) || String(team.id).toLowerCase() !== want) {
    const allowed = allowHubBuddy ? "the owner, the Overlord or the hub Buddy" : "the owner or the Overlord";
    throw new Error(`vs pin ${verb}: ${id} is a ${who.role || "worker"}${team && String(team.id).toLowerCase() !== want ? ` of Squad ${team.id}` : ""}; only ${allowed} of Squad ${squadId} may ${verb} its lanes. Ask your lead.`);
  }
  return { owner: false, id };
}

/** Live agents (not archived/retired/exited) in a lane of a Squad: label team + lane (or lead) on the lane's id or aliases. */
function liveLaneAgents(agents, squadId, lane) {
  const keys = new Set([lane.id, ...(lane.aliases ?? [])].map((x) => String(x).toLowerCase()));
  const sq = String(squadId).toLowerCase();
  return (agents ?? []).filter((a) => {
    const l = a?.labels ?? {};
    return String(l.team ?? "").toLowerCase() === sq && keys.has(String(l.lane || l.lead || "").toLowerCase()) && isLiveAgent(a);
  });
}

/**
 * idea-632: `vs pin hide|unhide|remove <lane> [--team <squad>] [--force] [--json]`. Owner / same-Squad Overlord only
 * (assertPinAdminCaller). hide sets `hidden: true` (the pin grid, focus rail and Buddy roster skip it: src/pins.ts,
 * server/lane-pure.mjs isHiddenLane); unhide sets `hidden: false`. remove sets state "removed" like the UI's Remove team
 * (src/pinRemoveLogic.ts) but archives nothing and deletes no worktree; `vs pin new "<name>"` reopens it. hide/remove refuse
 * a lane with live agents unless --force (an unreadable roster refuses too), and always refuse the hub lane. Logged as a
 * decision by the verified caller.
 */
export async function commandPinHide(verb, flags, { env = process.env, listAgents = (e) => listRunnerAgentsLive({ env: e }), ...gateOpts } = {}) {
  const laneRaw = String(flags._[0] ?? "").trim();
  if (!laneRaw || flags._.length > 1) throw new Error(`usage: vs pin ${verb} <lane> [--team <squad>]${verb === "unhide" ? "" : " [--force]"} [--json]`);
  const { file, revision, doc } = loadPinTeamsSnapshot(flags);
  const identity = resolveIdentity({ ...flags, lane: undefined });
  const squadDef = findSquadInDoc(doc, flags.team ? String(flags.team) : identity.team.id) ?? findSquadInDoc(doc, identity.team.name);
  if (!squadDef) throw new Error(`unknown squad "${flags.team ?? identity.team.name}". Pass --team <squad>.`);
  const target = doc.teams.find((t) => t.id === squadDef.id);
  if (!target) throw new Error(`squad "${squadDef.id}" is not in ${file}`);
  const caller = await assertPinAdminCaller(verb, target.id, doc.teams, env, gateOpts);
  const lane = matchLaneRef(target.lanes ?? [], laneRaw);
  if (!lane) throw new Error(`unknown lane "${laneRaw}" in ${squadDef.name}`);
  if (isHubLane(target, lane)) throw new Error(`vs pin ${verb}: ${lane.id} is ${squadDef.name}'s hub lane (the Overlord's); it cannot be hidden or removed.`);

  const already =
    (verb === "hide" && lane.hidden === true) || (verb === "unhide" && !isHiddenLane(target, lane)) || (verb === "remove" && lane.state === "removed");
  if (already) {
    const out = { ok: true, squad: target.id, lane: lane.id, verb, changed: false };
    process.stdout.write(flags.json ? JSON.stringify(out, null, 2) + "\n" : `${lane.name || lane.id} (${lane.id}) is already ${verb === "hide" ? "hidden" : verb === "unhide" ? "shown" : "removed"}; nothing changed.\n`);
    return 0;
  }

  let live = [];
  if (verb !== "unhide") {
    let agents;
    try {
      agents = await listAgents(env);
    } catch (e) {
      if (!flags.force) throw new Error(`vs pin ${verb}: could not read the agent roster (${e?.message ?? e}), so live agents in ${lane.id} are unknown; refusing. Re-run with --force to ${verb} it anyway.`);
      agents = [];
    }
    live = liveLaneAgents(agents, target.id, lane);
    if (live.length && !flags.force) {
      const names = live.map((a) => `${a.title || a.name || a.id} (${a.id}, ${a.labels?.role || "worker"})`).join(", ");
      process.stderr.write(`vs pin ${verb}: ${lane.id} has ${live.length} live agent(s): ${names}. Retire or archive them first, or re-run with --force (they keep running).\n`);
      return 1;
    }
  }

  const nowIso = new Date().toISOString();
  target.lanes = target.lanes.map((l) => {
    if (l.id !== lane.id) return l;
    if (verb === "hide") return { ...l, hidden: true, hiddenAt: nowIso };
    if (verb === "unhide") {
      const { hiddenAt, ...rest } = l;
      return { ...rest, hidden: false };
    }
    const { doneAt, ...rest } = l;
    return { ...rest, state: "removed", removedAt: nowIso };
  });
  const saved = savePinTeams(doc, revision, flags);
  if (!saved.ok) return 1;

  const undo = verb === "hide" ? `vs pin unhide ${lane.id}` : verb === "unhide" ? `vs pin hide ${lane.id}` : `vs pin new "${lane.name || lane.id}" --team ${target.id}`;
  const forced = live.length ? ` with --force over ${live.length} live agent(s)` : "";
  const homeDir = path.resolve(process.env.VIBESQUAD_HOME || BASE_DIR);
  appendLog({ ...identity, team: squadDef, lane: lane.id, teamDir: path.join(homeDir, "teams", squadDef.id) }, {
    ts: nowIso,
    agent: caller.owner ? identity.agent || "owner" : caller.id,
    lane: lane.id,
    type: "decision",
    text: `vs pin ${verb} ${lane.name || lane.id} (${lane.id})${forced}; undo: ${undo}`.slice(0, MAX_TEXT),
    refs: [lane.id],
  });
  if (flags.json) {
    process.stdout.write(JSON.stringify({ ok: true, squad: target.id, lane: lane.id, verb, changed: true, live: live.map((a) => a.id), undo, revision: saved.revision }, null, 2) + "\n");
    return 0;
  }
  const done = verb === "hide" ? "Hid" : verb === "unhide" ? "Unhid" : "Removed";
  process.stdout.write(`${done} ${lane.name || lane.id} (${lane.id}) in ${squadDef.name}${forced}. Undo: ${undo}\n`);
  return 0;
}

// idea-1765: with an explicit --team, a brief that mentions the squad by name must not match the squad's own same-named hub lane.
function isSquadNamedLane(lane, squad) {
  const norm = (v) => String(v ?? "").trim().toLowerCase();
  const keys = new Set([squad.id, squad.name].map(norm).filter(Boolean));
  if (!keys.size) return false;
  return [lane.id, lane.name, ...(lane.aliases ?? [])].map(norm).some((v) => v && keys.has(v));
}

export function commandPin(flags) {
  const sub = String(flags._.shift() ?? "").toLowerCase();
  if (sub === "merge") return commandPinMerge(flags);
  if (sub === "hide" || sub === "unhide" || sub === "remove") return commandPinHide(sub, flags);
  if (sub !== "new") throw new Error('usage: vs pin new "<name>" --brief "<idea>" [--team <squad>] [--force] | vs pin merge <from-lane> <into-lane> [--note "<contract>"] | vs pin hide|unhide|remove <lane> [--team <squad>] [--force]');
  const name = flags._.join(" ").trim();
  if (!name) throw new Error('pin new needs a name: vs pin new "<name>" --brief "<idea>"');
  const brief = String(flags.brief ?? "").trim() || name;

  const { file, revision, prevDoc, doc } = loadPinTeamsSnapshot(flags);
  const identity = resolveIdentity({ ...flags, lane: undefined });
  const squadDef = findSquadInDoc(doc, flags.team ? String(flags.team) : identity.team.id) ?? findSquadInDoc(doc, identity.team.name);
  if (!squadDef) throw new Error(`unknown squad "${flags.team ?? identity.team.name}". Pass --team <squad>.`);
  const target = doc.teams.find((t) => t.id === squadDef.id);
  if (!target) throw new Error(`squad "${squadDef.id}" is not in ${file}`);
  const lanes = target.lanes ?? [];

  // Done and removed teams never count as a match; --force skips the refusal entirely (ids still dedupe below).
  const live = lanes.filter((l) => l.state !== "done" && l.state !== "removed");
  const nameLower = name.toLowerCase();
  const nameSlug = slugLaneId(name);
  const same = live.find(
    (l) =>
      String(l.name ?? "").toLowerCase() === nameLower ||
      String(l.id ?? "").toLowerCase() === nameSlug ||
      (l.aliases ?? []).some((a) => String(a ?? "").toLowerCase() === nameLower || slugLaneId(String(a ?? "")) === nameSlug),
  );
  const hit = flags.force ? null : same ? { lane: same } : bestOverlap(`${name}
${brief}`, flags.team ? live.filter((l) => !isSquadNamedLane(l, squadDef)) : live);
  if (hit) {
    process.stderr.write(`Sounds like ${hit.lane.name} (${hit.lane.id}) in ${squadDef.name}. Use that Team${same ? "" : ", or re-run with --force to pin a new one"}.\n`);
    return 1;
  }

  const briefRoot = process.env.VIBESQUAD_ROOT ? path.resolve(process.env.VIBESQUAD_ROOT) : undefined;
  const slug = slugLaneId(name);
  const reopenTarget = lanes.find(
    (l) =>
      (l.state === "done" || l.state === "removed") &&
      (String(l.name ?? "").toLowerCase() === name.toLowerCase() || String(l.id).toLowerCase() === slug),
  );
  if (reopenTarget) {
    const curSummary = readBrainstormSummary(reopenTarget.id, briefRoot, { teamId: squadDef.id });
    const updatedBrief = curSummary.content.includes("## Open")
      ? appendBulletsToSection(curSummary.content, "Open", [`- ${brief.replace(/\r?\n/g, "\n  ")}`])
      : newPinBrief(reopenTarget.id, name, brief);
    target.lanes = freezeLaneCodes(
      (target.lanes ?? []).map((l) => {
        if (l.id !== reopenTarget.id) return l;
        const { doneAt, removedAt, ...rest } = l;
        return { ...rest, name, state: "pinned" };
      }),
    );
    const saved = savePinTeams(doc, revision, flags, {
      prevDoc,
      writeBrief: () => writeBrainstormSummary(reopenTarget.id, updatedBrief, briefRoot, { teamId: squadDef.id }),
    });
    if (!saved.ok) return 1;
    const written = saved.written;

    if (flags.json) {
      process.stdout.write(
        JSON.stringify({ ok: true, squad: squadDef.id, laneId: reopenTarget.id, name, brief: written.path, teamsFile: saved.file, revision: saved.revision }, null, 2) + "\n",
      );
      return 0;
    }
    process.stdout.write(
      `Pinned ${name} (${reopenTarget.id}) in ${squadDef.name}. Brief: ${written.path}. No agent started; use 'vs buddy restart --lane ${reopenTarget.id}' or click Spin Up on the pin to start its Brainstorm.\n`,
    );
    return 0;
  }

  const taken = new Set(takenLaneIds((doc.teams ?? []).flatMap((t) => t.lanes ?? [])));
  let id = uniqueLaneId(slugLaneId(name), taken);
  // Lane ids and brief files are global: skip ids that still have a brief on disk.
  while (fs.existsSync(readBrainstormSummary(id, briefRoot, { teamId: squadDef.id }).fullPath)) {
    taken.add(id);
    id = uniqueLaneId(slugLaneId(name), taken);
  }

  // Freeze: persist generated codes on every lane of the Squad that lacks one, plus the new lane's.
  target.lanes = freezeLaneCodes([...freezeLaneCodes(target.lanes ?? []), { id, name, state: "pinned" }]);
  const saved = savePinTeams(doc, revision, flags, {
    prevDoc,
    writeBrief: () => writeBrainstormSummary(id, newPinBrief(id, name, brief), briefRoot, { teamId: squadDef.id }),
  });
  if (!saved.ok) return 1;
  const written = saved.written;

  if (flags.json) {
    process.stdout.write(JSON.stringify({ ok: true, squad: squadDef.id, laneId: id, name, brief: written.path, teamsFile: saved.file, revision: saved.revision }, null, 2) + "\n");
    return 0;
  }
  process.stdout.write(`Pinned ${name} (${id}) in ${squadDef.name}. Brief: ${written.path}. No agent started; use 'vs buddy restart --lane ${id}' or click Spin Up on the pin to start its Brainstorm.\n`);
  return 0;
}

/** Maps a waitForFinish result to the CLI exit code and a one-line summary. */
export function summarizeWait(agentId, result) {
  const status = result?.status ?? "error";
  const code = status === "idle" ? 0 : status === "timeout" ? 2 : 1;
  const extra = status === "error" && result?.error ? ` (${result.error})` : "";
  return { code, line: `${agentId}: ${status}${extra}` };
}

/** vs wait <agent> [--timeout s]: waits on the runner (waitForFinish). Injectable client for tests. */
export async function runWait(client, agentId, timeoutSec) {
  const backend = getBackend(client);
  const timeoutMs = timeoutSec === undefined ? 0 : Math.round(timeoutSec * 1000);
  return summarizeWait(agentId, await backend.waitForFinish(agentId, timeoutMs));
}

async function commandWait(flags) {
  const agentId = flags._[0] ?? "";
  if (!agentId) throw new Error("usage: vs wait <agent> [--timeout <seconds>]");
  let timeoutSec;
  if (flags.timeout !== undefined) {
    timeoutSec = Number(flags.timeout);
    if (!Number.isFinite(timeoutSec) || timeoutSec <= 0) throw new Error("--timeout must be a positive number of seconds");
  }
  if (isRunnerId(agentId)) {
    const { code, line } = await runWait(sharedRunnerBackend(), agentId, timeoutSec);
    process.stdout.write(line + "\n");
    return code;
  }
  const backend = getBackend(createAgentClient());
  try {
    await backend.connect();
    const { code, line } = await runWait(backend, agentId, timeoutSec);
    process.stdout.write(line + "\n");
    return code;
  } finally {
    await Promise.resolve(backend.close?.()).catch(() => {});
  }
}

// vs spawn / send / status / ls / logs / inspect / stop / archive / lead share server/mcp/tools.mjs + backend with the VS MCP server. Injectable ctx for tests.
export async function runAgentVerb(verb, flags, ctx) {
  const id = String(flags._[0] ?? "").trim();
  if (verb === "stop" || verb === "archive") {
    if (!id || flags._.length > 1) throw new Error(`usage: vs ${verb} <agent>`);
  }
  if (verb === "inspect") {
    if (!id || flags._.length > 1) throw new Error("usage: vs inspect <agent>");
    const res = await ctx.withBackend({ id }, (b) => (b.fetchAgent ?? b.getAgent).call(b, id));
    return res?.agent ?? res;
  }
  if (verb === "logs") {
    if (!id || flags._.length > 1) throw new Error("usage: vs logs <agent> [--limit <N>]");
    let limit;
    if (flags.limit !== undefined) {
      limit = Number(flags.limit);
      if (!Number.isInteger(limit) || limit < 1) throw new Error(`--limit must be a positive integer (got "${flags.limit}")`);
    }
    const opts = { direction: "tail", ...(limit ? { limit } : {}) };
    const res = await ctx.withBackend({ id }, (b) => (b.fetchAgentTimeline ?? b.getAgentTimeline).call(b, id, opts));
    const entries = Array.isArray(res) ? res : Array.isArray(res?.entries) ? res.entries : [];
    return { ...(res && typeof res === "object" && !Array.isArray(res) ? res : {}), id, entries };
  }
  if (verb === "archive") {
    await verifyCaller(ctx); // X1d R1 H1: a mutating verb verifies the caller first (403 in-process for an incomplete pair); the runner then scopes the archive
    const res = await ctx.withBackend({ id }, (b) => b.archiveAgent(id));
    return { id, archived: true, ...(res?.archivedAt ? { archivedAt: res.archivedAt } : {}) };
  }
  let args;
  if (verb === "spawn") {
    args = {
      title: flags.title,
      profile: flags.profile,
      prompt: flags.prompt ?? flags._.join(" "),
      ...(flags.cwd ? { cwd: path.resolve(String(flags.cwd)) } : {}),
      ...(flags.provider !== undefined && String(flags.provider).trim() ? { provider: String(flags.provider).trim() } : {}),
      ...(flags.model !== undefined && String(flags.model).trim() ? { model: String(flags.model).trim() } : {}),
      ...(flags.overrideReason !== undefined ? { overrideReason: flags.overrideReason } : {}),
      ...(flags.promise !== undefined ? { promiseRef: flags.promise } : {}),
      ...(flags.overrideAuthRef !== undefined ? { overrideAuthRef: flags.overrideAuthRef } : {}),
      ...(flags.stakesReason !== undefined ? { stakesReason: flags.stakesReason } : {}),
      ...(flags.stakes !== undefined ? { stakes: String(flags.stakes) } : {}),
      // C fu1 L5 (@per PLAN_PER_QUOTA_FIT_1126): labels.kind; docs/audit/spike/pre-check may run on a pool past its soft line.
      ...(flags.kind !== undefined && String(flags.kind).trim() ? { kind: String(flags.kind).trim() } : {}),
      ...(flags.feature !== undefined && String(flags.feature).trim() ? { labels: { feature: String(flags.feature).trim() } } : {}),
    };
  } else if (verb === "handoff_lead") {
    args = {
      ...(flags.leadAction === "retire" ? { action: "retire" } : {}),
      ...(flags.lane ? { lane: String(flags.lane) } : {}),
      ...(flags.steer ? { steer: String(flags.steer) } : {}),
      ...(flags.reason ? { reason: String(flags.reason) } : {}),
      ...(flags.force ? { force: true } : {}),
      ...(flags.profile !== undefined ? { profile: String(flags.profile) } : {}),
    };
  } else if (verb === "restart_buddy") {
    args = { lane: String(flags.lane), ...(flags.reason ? { reason: String(flags.reason) } : {}), ...(flags.profile ? { profile: String(flags.profile) } : {}), ...(flags.provider ? { provider: String(flags.provider) } : {}) };
  } else if (verb === "watch") {
    args = { action: flags.watchAction };
    if (flags.watchAction === "add") {
      args.agents = [...new Set(flags._.map((s) => String(s).trim()).filter(Boolean))];
      if (flags.suite) args.suite = true;
      if (flags.suite === "any") args.suiteAny = true;
      if (flags.restart) args.restart = true;
      if (flags.stall !== undefined) args.stallMin = flags.stall;
      if (flags.owner !== undefined) args.owner = String(flags.owner);
    } else if (flags.watchAction === "list") {
      if (flags.all) args.all = true;
    } else if (flags.watchAction === "cancel") {
      args.id = String(flags._[0] ?? "").trim();
    }
  } else if (verb === "stop") {
    args = { id, ...(flags.background ? { background: true } : {}) };
  } else if (verb === "send") {
    args = { id, text: flags._.slice(1).join(" "), ...(flags.serverPing === true ? { serverPing: true } : {}) };
  } else if (verb === "ls") {
    args = {};
  } else if (verb === "status") {
    args = { id, ...(flags.full ? { full: true } : {}) };
  } else {
    args = { id };
  }
  const tool = verb === "spawn" ? "spawn_worker" : verb === "ls" ? "list" : verb === "stop" ? "cancel" : verb;
  return callTool(ctx, tool, args);
}

// Long text must not ride on argv (Windows caps a command line at 32,767 chars): --prompt-file <path>, or "-" /
// --prompt-file - for stdin. Fills flags.prompt (spawn) or the text positional (send) in place.
export function loadPromptInput(verb, flags, readStdin = () => fs.readFileSync(0, "utf8")) {
  if (verb !== "spawn" && verb !== "send") return flags;
  let text;
  if (flags.promptFile !== undefined) {
    const src = String(flags.promptFile);
    text = src === "-" ? readStdin() : fs.readFileSync(path.resolve(src), "utf8");
  } else if (verb === "spawn" && flags.prompt === "-") {
    text = readStdin();
  } else if (verb === "spawn" && flags.prompt === undefined && flags._.length === 1 && flags._[0] === "-") {
    text = readStdin();
  } else if (verb === "send" && flags._.length === 2 && flags._[1] === "-") {
    text = readStdin();
  }
  if (text === undefined) return flags;
  if (!text.trim()) throw new Error("prompt input is empty");
  if (verb === "spawn") {
    flags.prompt = text;
    flags._ = [];
  } else {
    flags._ = [flags._[0], text];
  }
  return flags;
}

export async function commandWorkerPrefixTrial(flags, out = s => process.stdout.write(s), request = fetchWithLocalToken) {
  assertOwnerShell("vs worker-prefix-trial");
  const action = String(flags._[0] ?? "");
  if (!["on", "off", "status"].includes(action)) throw new Error("Use vs worker-prefix-trial on|off|status");
  const write = action !== "status";
  const data = JSON.stringify({ enabled: action === "on" });
  const resolvePort = makeServerPortResolver({ home: BASE_DIR });
  const res = await request("/__vibesquad/runner/worker-prefix-trial", {
    port: resolvePort(), resolvePort, retry: true, file: localTokenPath(BASE_DIR),
    method: write ? "POST" : "GET",
    ...(write ? { headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(data)) }, body: data } : {}),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`worker-prefix-trial refused (${res.status}): ${body.error ?? "check the server version"}`);
  out(`worker prefix owner trial: ${body.enabled ? "ON (new mechanical Implement spawns get the core prefix)" : "OFF (full prompt)"}\n`);
  return 0;
}

export async function commandReviewWaiver(flags, out = s => process.stdout.write(s), request = fetchWithLocalToken) {
  assertOwnerShell("vs review-waiver");
  const list = flags._[0] === "list";
  const revoke = flags._[0] === "revoke";
  let payload;
  if (list) {
    if (flags._.length !== 1 || Object.keys(flags).some(k => !["_", "ref", "alt", "json"].includes(k)))
      throw new Error("Use vs review-waiver list [--json]");
  } else if (revoke) {
    const allowed = ["_", "ref", "alt", "all", "lane"];
    const single = flags._.length === 2 && flags._[1] && !flags.all && flags.lane === undefined;
    const bulk = flags._.length === 1 && flags.all === true && (flags.lane === undefined || flags.lane.trim());
    if ((!single && !bulk) || Object.keys(flags).some(k => !allowed.includes(k)))
      throw new Error("Use vs review-waiver revoke <grant-id> or vs review-waiver revoke --all [--lane <id>]");
    payload = single ? { id: flags._[1] } : { all: true, lane: flags.lane };
  } else {
    const allowed = new Set(["_", "ref", "alt", "team", "teamList", "lane", "branches", "commits", "writers", "promise", "reason"]);
    const isHistory = Boolean(flags.commits?.length || flags.writers?.length);
    if (isHistory) {
      if (flags._.length || Object.keys(flags).some(k => !allowed.has(k)) || flags.branches?.length !== 1 || !flags.commits?.length || !flags.writers?.length || flags.promise)
        throw new Error("Use --team --lane --branch <name> --commit <sha>... --writer <family>... --reason \"<why>\"");
      payload = {
        kind: "writer-history", team: flags.team, lane: flags.lane, branch: flags.branches[0],
        commits: flags.commits, writers: flags.writers, reason: flags.reason,
      };
    } else {
      if (flags._.length || Object.keys(flags).some(k => !allowed.has(k)) || !flags.branches?.length ||
          (!flags.promise && flags.branches.length !== 1))
        throw new Error("Use --team --lane --reason --branch. Multiple branches require --promise proposal:<id>");
      payload = { team: flags.team, lane: flags.lane, branches: flags.branches, promiseRef: flags.promise, reason: flags.reason };
    }
  }
  const data = JSON.stringify(payload);
  const resolvePort = makeServerPortResolver({ home: BASE_DIR });
  const res = await request("/__vibesquad/runner/review-waiver", {
    port: resolvePort(), resolvePort, retry: true, file: localTokenPath(BASE_DIR),
    ...(list ? { method: "GET" } : {
      method: revoke ? "DELETE" : "POST",
      // The local token client uses node:http, which doesn't auto-frame DELETE bodies.
      headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(data)) },
      body: data,
    }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`review-waiver refused (${res.status}): ${body.error ?? "check the server version"}`);
  if (list && !Array.isArray(body.grants)) throw new Error("Invalid review-waiver list response");
  if (list && !flags.json) {
    const et = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" });
    if (!body.grants.length) out("No pending or reserved review waivers.\n");
    for (const grant of body.grants) {
      out(`${grant.status}  ${grant.id}  ${grant.team}/${grant.lane}  ${grant.target}  ${grant.usesLeft}/${grant.maxUses} uses left  expires ${et.format(grant.expires)} ET  ${JSON.stringify(grant.reason)}\n`);
    }
    return 0;
  }
  out(JSON.stringify(body) + "\n");
  return 0;
}

// B3 (lean boot): one-time sweep of long-done workers over the running server's runner route (the hook host lives there).
export async function requestWorkerSweep({ apply = false, port, file = localTokenPath(BASE_DIR), fetchImpl } = {}) {
  // X1 E4a L3: the listener proves it holds this install's token before the token leaves this process.
  const resolvePort = makeServerPortResolver({ port, home: BASE_DIR });
  const res = await fetchWithLocalToken("/__vibesquad/runner/sweep", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ apply }),
    port: resolvePort(),
    resolvePort,
    retry: true,
    file,
    fetchImpl,
    timeoutMs: 120_000,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`sweep refused (${res.status}): ${body?.error ?? "is the server running this version?"}`);
  return body;
}

export async function commandAgentVerb(verb, flags, makeContext = createContext, out = (s) => process.stdout.write(s), readStdin) {
  if (verb === "archive" && flags.sweep) {
    if (flags._.length) throw new Error("usage: vs archive --sweep [--apply]");
    assertOwnerShell("vs archive --sweep"); // X1b: the sweep route is owner-only and rides the local token
    const report = await requestWorkerSweep({ apply: Boolean(flags.apply) });
    out(JSON.stringify(report, null, 2) + "\n");
    if (report?.busy) process.stderr.write("Warning: the 5-min sweep is running right now; nothing was evaluated. Retry in a moment.\n");
    else if (report?.truncated) process.stderr.write("Warning: the agent list was incomplete. The sweep skipped all workers.\n");
    return 0;
  }
  loadPromptInput(verb, flags, readStdin);
  if (verb === "lead") {
    const sub = String(flags._.shift() ?? "").toLowerCase();
    if (sub !== "handoff" && sub !== "retire") {
      throw new Error(`usage: ${leadUsage}. ${leadHandoffHelp}`);
    }
    if (sub === "handoff" && flags.reason !== undefined && (typeof flags.reason !== "string" || !flags.reason.trim())) {
      throw new Error("vs lead handoff --reason needs a non-empty explanation");
    }
    if (flags.profile === true || (flags.profile !== undefined && !String(flags.profile).trim())) throw new Error('vs lead handoff --profile needs a lead profile name (see `vs profiles --role lead`)');
    if (sub === "retire" && flags.profile !== undefined) throw new Error("vs lead retire does not take --profile (it only applies to vs lead handoff)");
    flags.leadAction = sub;
    verb = "handoff_lead";
  }
  if (verb === "buddy") {
    if (flags._.shift() !== "restart" || !flags.lane || flags._.length) throw new Error(`usage: ${buddyRestartUsage()}`);
    verb = "restart_buddy";
  }
  if (verb === "watch") {
    let sub = String(flags._.shift() ?? "").toLowerCase();
    if (sub === "ls") sub = "list";
    if (sub !== "add" && sub !== "list" && sub !== "cancel") {
      throw new Error("usage: vs watch add [agent...] [--suite [any]] [--restart] [--stall <min>] | vs watch list | vs watch cancel <id>");
    }
    flags.watchAction = sub;
  }
  if (verb === "spawn" && (!flags.profile || !(flags.prompt ?? flags._.length))) {
    throw new Error('usage: vs spawn --title "<t>" --profile "<profile>" --prompt "<text>" | --prompt-file <path|-> [--cwd <dir>] [--provider <p>] [--model <m>] [--override-reason <text>] [--override-auth-ref <decision ISO timestamp>] [--promise proposal:<id>] [--stakes-reason <text>] [--stakes <v>] [--kind <k>] [--feature "<title>"]');
  }
  // A role=lead profile must never be silently spawned as a worker (that leaves the lane with no lead and `vs who lead`
  // returns NONE): refuse and point at `vs lead handoff --profile <name>` instead (idea-376).
  if (verb === "spawn" && flags.profile) {
    const spawnProfile = String(flags.profile).trim();
    if (spawnProfile) {
      const resolved = findProfile(spawnProfile, undefined);
      if (resolved?.role === "lead") {
        throw new Error(
          `vs spawn refuses the role=lead profile "${spawnProfile}" (it would spawn a role=worker agent, leaving the lane with no lead); use \`vs lead handoff --profile "${spawnProfile}"\` to hand the lane's lead to a successor`,
        );
      }
    }
  }
  if (verb === "send" && (!flags._[0] || flags._.length < 2)) throw new Error('usage: vs send <agent> "<text>" | --prompt-file <path|->');
  if (verb === "status" && !flags._[0]) throw new Error("usage: vs status <agent>");
  if ((verb === "inspect" || verb === "stop" || verb === "archive") && (!String(flags._[0] ?? "").trim() || flags._.length > 1)) {
    throw new Error(`usage: vs ${verb} <agent>`);
  }
  if (verb === "logs" && (!String(flags._[0] ?? "").trim() || flags._.length > 1)) {
    throw new Error("usage: vs logs <agent> [--limit <N>]");
  }
  if (verb === "watch") {
    if (flags.watchAction === "add") {
      if (!flags._.length && !flags.suite && !flags.restart) throw new Error("vs watch add needs at least one agent, --suite or --restart");
      for (const a of flags._) {
        const ref = String(a).trim();
        if (ref && !isRunnerId(ref)) throw new Error(`watch agents must be runner ids (rn-...), got "${ref}"`);
      }
      if (flags.stall !== undefined) {
        const stall = Number(flags.stall);
        if (!Number.isFinite(stall) || stall <= 0) throw new Error("--stall must be a positive number of minutes");
      }
    } else if (flags.watchAction === "cancel" && (!String(flags._[0] ?? "").trim() || flags._.length > 1)) {
      throw new Error("usage: vs watch cancel <id>");
    }
  }
  // handoff_lead / spawn: --lane (for handoff_lead) names only the TARGET lane (runAgentVerb reads it); the caller's
  // identity comes from VS_AGENT_ID -> its record labels / VS_* env, never from --agent/--role/--team/--lane/--ord.
  if (verb === "spawn" && (flags.agent || flags.role || flags.team || flags.lane || flags.ord)) {
    process.stderr.write("Warning: vs spawn ignores --agent/--role/--team/--lane/--ord; caller identity comes from VS_AGENT_ID.\n");
  }
  const { agent: _a, role: _r, team: _t, lane: _l, ord: _o, ...callerFlags } = flags;
  const identity =
    verb === "handoff_lead" || verb === "spawn" || verb === "restart_buddy" || verb === "watch"
      ? resolveIdentity(callerFlags, { recordWins: true })
      : resolveIdentity(flags);
  const lane = verb === "ls" && identity.lane === UNASSIGNED_LANE && !flags.lane && !process.env.VS_LANE ? "" : identity.lane;
  const ctx = makeContext({
    identity: { agentId: identity.agentId, token: identity.token, team: identity.team.id, lane, role: identity.role },
  });
  const result = await runAgentVerb(verb, flags, ctx);
  out(JSON.stringify(result, null, 2) + "\n");
  return 0;
}

/** `git rev-parse --verify <branch>^{commit}` in `cwd`: the full tip hash, or "" when it does not resolve. */
function gitRevParse(branch, cwd) {
  const r = spawnSync("git", ["rev-parse", "--verify", "--quiet", `${branch}^{commit}`], { cwd, encoding: "utf8", windowsHide: true, timeout: 15_000 });
  return r.status === 0 ? String(r.stdout ?? "").trim() : "";
}

/** Plan files may be untracked. Bind the review to the file bytes, independent of HEAD. */
function planDigest(file) {
  try {
    if (fs.statSync(file).isFile()) return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch { /* missing or unreadable target */ }
  return "";
}

/** Only assistant messages in the reviewer's final turn are evidence. JSON includes the gate
 * decision separately because a typed PASS can still be stale or ineligible. */
export async function commandVerdict(flags, makeContext = createContext, { out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s), revParse = gitRevParse } = {}) {
  const ids = flags._.map((x) => String(x ?? "").trim()).filter(Boolean);
  const id = ids[0] ?? "";
  const branch = flags.branch === undefined || flags.branch === true ? "" : String(flags.branch).trim();
  const plan = typeof flags.plan === "string" ? flags.plan.trim() : "";
  if (!ids.length || (flags.plan !== undefined ? ids.length > 1 || !plan || flags.branch !== undefined : !branch)) {
    throw new Error("usage: vs verdict <reviewerAgentId> [<reviewerAgentId2> ...] (--branch <branch> | --plan <file>) [--cwd <dir>] [--json]");
  }
  if (branch.startsWith("-")) throw new Error(`--branch must name a branch or commit, got "${branch}"`);
  const identity = resolveIdentity(flags);
  const ctx = makeContext({ identity: { agentId: identity.agentId, token: identity.token, team: identity.team.id, lane: identity.lane, role: identity.role } });
  const cwd = flags.cwd ? path.resolve(String(flags.cwd)) : process.cwd();
  const fetchOne = async (targetId) => ctx.withBackend({ id: targetId }, async (b) => {
    // idea-1101 L2: a reviewer cut by a quota wall mid-run was resumed as another agent (labels.respawnedAs): its verdict is the
    // successor's. Follow the chain (bounded); the successor passes the same reviewer + hash checks as any other.
    // W1 H1: verify the full replacement history via the shared chain-scope verifier so scoped, incomplete, or ambiguous
    // histories can never attest ordinary approval.
    const loadAgent = async (aid) => {
      const r = await (b.fetchAgent ?? b.getAgent).call(b, aid);
      return r?.agent ?? r;
    };
    let cur = targetId;
    let curAgent = await loadAgent(cur);
    const forwardVisited = new Set([cur]);
    const forwardNodes = [{ id: cur, agent: curAgent }];
    const knownAgents = new Map();
    if (curAgent && typeof curAgent === "object") knownAgents.set(cur, curAgent);
    let forwardScopeError = null;
    for (let hop = 0; hop < 3; hop++) {
      const rawNext = curAgent?.labels?.respawnedAs;
      if (rawNext == null || rawNext === "") break;
      if (typeof rawNext !== "string" || !rawNext.trim()) {
        forwardScopeError = { ok: false, reason: "ambiguous", detail: `malformed respawnedAs label on ${cur}` };
        break;
      }
      const next = rawNext.trim();
      if (next === cur || forwardVisited.has(next)) {
        forwardScopeError = { ok: false, reason: "ambiguous", detail: `respawnedAs cycle at ${next}` };
        break;
      }
      forwardVisited.add(next);
      err(`vs verdict: ${cur} was resumed as ${next} (respawnedAs); reading ${next}\n`);
      const prev = cur;
      cur = next;
      curAgent = await loadAgent(cur);
      forwardNodes.push({ id: cur, agent: curAgent });
      if (curAgent && typeof curAgent === "object") knownAgents.set(cur, curAgent);
      if (!curAgent || typeof curAgent !== "object") {
        if (!forwardScopeError) forwardScopeError = { ok: false, reason: "incomplete", detail: `missing respawnedAs successor ${cur}` };
        break;
      }
      if (String(curAgent?.labels?.respawnOf ?? "").trim() !== prev && !forwardScopeError) {
        forwardScopeError = { ok: false, reason: "ambiguous", detail: `uncorroborated respawnedAs link (${prev} -> ${cur})` };
      }
    }
    if (!forwardScopeError && curAgent?.labels?.respawnedAs != null && curAgent.labels.respawnedAs !== "") {
      forwardScopeError = { ok: false, reason: "incomplete", detail: `respawnedAs chain exceeds 3 hops at ${cur}` };
    }
    const verified = await verifyReviewerChainScope({
      id: cur,
      agent: curAgent,
      loadAgent,
      knownAgents,
      extraRoots: forwardNodes,
    });
    const chainScope = verified.ok && forwardScopeError ? forwardScopeError : verified;
    const tl = await (b.fetchAgentTimeline ?? b.getAgentTimeline).call(b, cur, { direction: "tail", projection: "projected" }); // no limit (as the digest path): a long tool tail must not hide the verdict message
    return { agent: curAgent, lastMessage: reviewTurnText(tl) ?? "", readId: cur, chainScope };
  });
  if (ids.length >= 2) {
    const tip = revParse(branch, cwd);
    const fetched = [];
    for (const targetId of ids) fetched.push(await fetchOne(targetId));
    const readIds = fetched.map((f) => f.readId);
    const finishPair = (code, reason, extra = {}) => {
      const ok = code === GATE_EXIT.pass;
      if (flags.json) {
        out(JSON.stringify({ ok, code, reason, reviewers: readIds, target: tip, ...extra }) + "\n");
      } else {
        for (const r of extra.results ?? []) if (r.line) out(`${r.line}\n`);
        if (ok) out(`vs verdict: ${reason}\n`);
        else err(`vs verdict: REFUSED: ${reason}\n`);
      }
      return code;
    };
    if (new Set(readIds).size !== readIds.length) {
      return finishPair(GATE_EXIT.notReviewer, "pair review requires distinct reviewer agents");
    }
    const results = fetched.map(({ agent, lastMessage, readId, chainScope }) =>
      evaluateVerdictGate({ agent: { id: readId, ...(agent ?? {}) }, lastMessage, tip, branch, chainScope }),
    );
    const failed = results.find((r) => r.code === GATE_EXIT.fail);
    if (failed) return finishPair(GATE_EXIT.fail, failed.reason, { results });
    const rejected = results.find((r) => !r.ok);
    if (rejected) return finishPair(rejected.code, rejected.reason, { results });
    const { resolveInRepo } = await import("../server/push-guard.mjs");
    const entries = [];
    for (let i = 0; i < fetched.length; i++) {
      const { sha, base } = results[i].review;
      const reviewed = resolveInRepo({ cwd })(sha, base);
      if (!reviewed || reviewed !== tip) {
        return finishPair(GATE_EXIT.staleHash, "stale review: pair review requires every reviewer to pass the exact tip", { results });
      }
      entries.push({ id: readIds[i], agent: { id: readIds[i], ...(fetched[i].agent ?? {}) }, reviewed });
    }
    const loadAgent = (aid) =>
      ctx.withBackend({ id: aid }, async (b) => {
        const r = await (b.fetchAgent ?? b.getAgent).call(b, aid);
        return r?.agent ?? r;
      });
    let pair;
    try {
      pair = await verifyPairReview(cwd, tip, entries, () =>
        ctx.withBackend({ id: readIds[0] }, async (b) => {
          const roster = await (b.listAgents ?? b.fetchAgents).call(b, { filter: { includeArchived: true, includeBackground: true } });
          return (Array.isArray(roster) ? roster : (roster?.entries ?? [])).map((e) => e?.agent ?? e);
        }),
        { loadAgent },
      );
    } catch (error) {
      return finishPair(GATE_EXIT.notReviewer, error.message, { results });
    }
    if (revParse(branch, cwd) !== tip) {
      return finishPair(GATE_EXIT.staleHash, "stale review: branch moved during verification", { results });
    }
    return finishPair(GATE_EXIT.pass, `PASS (pair: ${pair.reviewers.join("+")}) on ${branch} tip ${tip.slice(0, 12)}`, { pair, results });
  }
  const { agent, lastMessage, readId, chainScope } = await fetchOne(id);
  const tip = plan ? "" : revParse(branch, cwd);
  const planSha = plan ? planDigest(path.resolve(cwd, plan)) : undefined;
  // idea-2834: a review of an earlier commit still covers the tip after a fast-forward or a clean upstream merge, by the same
  // rule as the hooks (server/review-equivalence.mjs reviewCoversTip). Upstream is origin's master/main only (already gated),
  // never a flag, the verdict or the local master.
  // idea-2946: below Tier A, a review also holds for a cherry-pick/rebase of the reviewed change onto a newer base
  // (reviewPatchEquivalent). A tierA-* reviewer never takes that path, and verifyReview refuses it for an elevated tip.
  const { resolveInRepo } = await import("../server/push-guard.mjs");
  const tierA = String(agent?.labels?.stakes ?? "").startsWith("tierA-");
  const covers = (sha, base) => {
    if (!tip) return { ok: false, reason: "" };
    const reviewed = resolveInRepo({ cwd })(sha, base || undefined);
    if (!reviewed) return { ok: false, reason: "ambiguous SHA or invalid base..tip range" };
    const upstream = ["refs/remotes/origin/master", "refs/remotes/origin/main"].map((r) => gitRevParse(r, cwd)).find(Boolean) ?? "";
    const direct = reviewCoversTip({ reviewed, candidate: tip, base, upstream, cwd });
    if (direct.ok || tierA) return direct;
    // idea-2946 M1: the carry-forward names a commit that is not an ancestor of the tip, so it needs a 12+ hex id (a 7-char
    // prefix is easy to collide with an unrelated object).
    if (!/^(?:[0-9a-f]{12,40}|[0-9a-f]{64})$/.test(String(sha).toLowerCase()) || (base && !/^(?:[0-9a-f]{12,40}|[0-9a-f]{64})$/.test(String(base).toLowerCase()))) {
      return { ...direct, reason: `${direct.reason}; a patch-equivalent carry-forward needs a 12+ hex SHA` };
    }
    const equivalent = reviewPatchEquivalent({ reviewed, candidate: tip, base, upstream, cwd });
    return equivalent.ok ? equivalent : { ...direct, reason: `${direct.reason}; ${equivalent.reason}` };
  };
  const res = evaluateVerdictGate({ agent: { id: readId, ...(agent ?? {}) }, lastMessage, tip, branch, planSha, covers, chainScope });
  const finish = (code, reason) => {
    const ok = code === GATE_EXIT.pass;
    if (flags.json) {
      out(JSON.stringify({ ok, code, reason, reviewer: readId, target: planSha ?? tip, review: res.review }) + "\n");
    } else {
      if (ok || code === GATE_EXIT.fail) out(`${res.line}\n`);
      if (ok) out(`vs verdict: ${reason}\n`);
      else err(`vs verdict: REFUSED: ${reason}\n`);
    }
    return code;
  };
  if (res.ok && parseCrossStamp(agent?.labels?.[CROSS_LABEL])?.mode === "pair") {
    return finish(GATE_EXIT.notReviewer, "pair review requires a second reviewer from another writer family (usage: vs verdict <id1> <id2> --branch <b>)");
  }
  if (res.ok && !plan) {
    const { sha, base } = res.review;
    const reviewed = resolveInRepo({ cwd })(sha, base);
    if (!reviewed || (reviewed !== tip && !res.covered)) return finish(GATE_EXIT.staleHash, "stale review: ambiguous SHA or invalid base..tip range");
    try {
      const loadAgent = (aid) =>
        ctx.withBackend({ id: aid }, async (b) => {
          const r = await (b.fetchAgent ?? b.getAgent).call(b, aid);
          return r?.agent ?? r;
        });
      await verifyReview(cwd, tip, agent, () =>
        ctx.withBackend({ id }, async b => {
          const roster = await (b.listAgents ?? b.fetchAgents).call(b, { filter: { includeArchived: true, includeBackground: true } });
          return (Array.isArray(roster) ? roster : (roster?.entries ?? [])).map(e => e?.agent ?? e);
        }), (waiverId, review, family) => waiverAudited(readLog(identity), {
          id: waiverId, reviewerId: readId, review, family, branch, labels: agent.labels, team: identity.team.id, lane: identity.lane,
        }), {
          reviewed,
          loadAgent,
          historyWaiverAudit: (hw, review) => historyWaiverAudited(readLog(identity), {
            id: hw.id, reviewerId: readId, review, branch, labels: agent.labels, team: identity.team.id, lane: identity.lane,
            commits: hw.commits, writers: hw.writers,
          }),
        }); // idea-2834 L1: a covered tip's stamp names the reviewed commit; writers are still checked on tip
    } catch (error) {
      return finish(GATE_EXIT.notReviewer, error.message);
    }
    if (revParse(branch, cwd) !== tip) return finish(GATE_EXIT.staleHash, "stale review: branch moved during verification");
  }
  return finish(res.code, res.reason);
}

// Every repo file cli/vs.mjs can reach through relative imports (static or dynamic), so the runtime copy stays complete.
export function vsImportClosure(repoRoot) {
  const seen = new Set();
  const walk = (rel) => {
    if (seen.has(rel)) return;
    let text;
    try { text = fs.readFileSync(path.join(repoRoot, rel), "utf8"); } catch { return; }
    seen.add(rel);
    for (const m of text.matchAll(/(?:from\s+|import\(\s*)["'](\.{1,2}\/[^"']+\.(?:mjs|js|cjs|ts))["']/g)) {
      walk(path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1])));
    }
    // JSON data files a module loads from beside itself via a URL relative to import.meta.url (idea-772). Kept inside
    // repoRoot and only when the file exists, so a stray match never yields a bogus or escaping entry.
    for (const m of text.matchAll(/new\s+URL\(\s*["'](\.{1,2}\/[^"']+\.json)["']\s*,\s*import\.meta\.url/g)) {
      const dataRel = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]));
      if (dataRel === ".." || dataRel.startsWith("../") || path.posix.isAbsolute(dataRel)) continue;
      if (fs.existsSync(path.join(repoRoot, dataRel))) seen.add(dataRel);
    }
    // The plugin imports the server package by name: @vibesquad/server/x.mjs -> server/x.mjs.
    for (const m of text.matchAll(/(?:from\s+|import\(\s*)["']@vibesquad\/server\/([^"']+\.(?:mjs|js|cjs|ts))["']/g)) walk(path.posix.join("server", m[1]));
  };
  walk("cli/vs.mjs");
  // The MCP server is spawned by path (not imported) and loads these lazily.
  for (const entry of ["server/mcp/server.mjs", "server/backend/index.mjs"]) walk(entry);
  return [...seen];
}

function commandInstallShim(flags) {
  const binDirs = flags.binDir ? [path.resolve(String(flags.binDir))] : undefined;
  const res = installVsShim({ binDirs, baseHome: BASE_DIR, force: Boolean(flags.force) });
  if (flags.json) {
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    return 0;
  }
  for (const f of res.files) {
    process.stdout.write(`${f}\n`);
  }
  return 0;
}

// The launcher-only bootstrap: the server hands out a single-use nonce URL (the master token never goes on a
// command line); /__vibesquad/local-login checks it, sets the vs_local cookie and redirects to /.
async function commandOpen(flags) {
  const url = await requestLocalLoginUrl({ file: localTokenPath(BASE_DIR), resolvePort: makeServerPortResolver({ home: BASE_DIR }), retry: true });
  if (flags.print) {
    process.stdout.write(url + "\n");
    return 0;
  }
  const [cmd, args] =
    process.platform === "win32" ? ["cmd.exe", ["/c", "start", "", url]] : [process.platform === "darwin" ? "open" : "xdg-open", [url]];
  const r = spawnSync(cmd, args, { stdio: "ignore", windowsHide: true });
  if (r.error || r.status !== 0) throw new Error(`could not open a browser (${r.error?.message ?? `exit ${r.status}`}); run vs open --print and paste the URL`);
  process.stdout.write("Opened VibeSquad with owner access.\n");
  return 0;
}

// ---------------------------------------------------------------------------
// vs pair / vs devices — headless pairing + lost-phone revocation (PLAN_ANDROID_END_STATE.md E4a)
// Both need the local filesystem: `vs pair` sends ~/.vibesquad/local-token to the running server's loopback
// listener (the same POST /__vibesquad/pair/start the desktop dialog uses; codes live in that process), and
// `vs devices` edits ~/.vibesquad/devices.json through auth.mjs's own revoke path (the server re-reads it).
// ---------------------------------------------------------------------------

/** The text `vs pair` prints: link, code, CA fingerprint, QR. Pure, for tests. */
export function formatPairOutput(p, qr = "", { port = 4180 } = {}) {
  const lines = [];
  const code = String(p.code ?? "");
  const hasDirect = typeof p.pairUrl === "string" && p.pairUrl.length > 0;
  const relayLink = typeof p.relay?.link === "string" && p.relay.link.length > 0 ? p.relay.link : "";
  lines.push(`Pairing code:   ${code.slice(0, 3)} ${code.slice(3)}   (expires ${p.expiresAt ? new Date(p.expiresAt).toLocaleTimeString() : "in 5 min"})`);
  if (p.role === "bug-tester") lines.push(`Role:           bug-tester [${(p.allowedTeams ?? []).join(", ")}]  (Log Bug + Bug Desk chat only)`);
  if (hasDirect) lines.push(`Pairing link:   ${p.pairUrl}`);
  else if (relayLink) lines.push(`Direct pairing: unavailable (using relay)`);
  if (relayLink) lines.push(`Relay link:     ${relayLink}`);
  if (p.relay?.browserLink) lines.push(`Relay browser:  ${p.relay.browserLink}`);
  if (p.lanPairUrl && p.lanPairUrl !== p.pairUrl) lines.push(`LAN link:       ${p.lanPairUrl}`);
  const lanFp = p.lanCaFingerprint?.full || p.lanCaFingerprint?.short || "";
  if (p.lanPairUrl && lanFp && (p.lanCaMode === "lan" || lanFp !== (p.caFingerprint?.full || p.caFingerprint?.short || ""))) {
    lines.push(`LAN CA fingerprint: ${lanFp}`);
  }
  if (p.lanCertCovered === false && p.lanCertReason) lines.push(`Home LAN:       unavailable — ${p.lanCertReason}`);
  if (p.pairIpUrl && p.pairIpUrl !== p.pairUrl && p.pairIpUrl !== p.lanPairUrl) lines.push(`IP link:        ${p.pairIpUrl}`);
  if (hasDirect || p.caFingerprint?.full || p.caFingerprint?.short) {
    lines.push(`CA fingerprint: ${p.caFingerprint?.full || p.caFingerprint?.short || "(no CA yet)"}`);
  }
  const hostId = p.hostId || p.relay?.hostId;
  if (hostId) lines.push(`Host id:        ${hostId}`);
  if (p.caHttpUrl) lines.push(`CA download:    ${p.caHttpUrl}`);
  const apkShaFull = typeof p.androidApkSha256?.full === "string" && /^[0-9a-f]{64}$/i.test(p.androidApkSha256.full) ? p.androidApkSha256.full : "";
  if (p.androidApkAvailable && p.androidApkHttpUrl && apkShaFull) {
    lines.push(`Android APK:    ${p.androidApkHttpUrl}`);
    lines.push(`APK SHA-256:    ${apkShaFull}`);
  }
  lines.push("");
  if (hasDirect) {
    lines.push("Scan with the VibeSquad app (or open the link and type the code), then install the CA if asked.");
  } else {
    lines.push("Scan with the VibeSquad app (or open the relay link) to pair over the relay.");
  }
  lines.push(`Paired devices: vs devices list   ·   lost phone: vs devices revoke <id|--all>   (port ${port})`);
  return lines.join("\n") + "\n" + (qr ? "\n" + qr : "");
}

/** Mints a code on the running local server. Throws when the server is down or has no LAN/Meshnet/relay address. */
export async function requestPairStart({ port, file = localTokenPath(BASE_DIR), fetchImpl, role, allowedTeams, onPort } = {}) {
  // X1 E4a L3: whatever listens on the port must prove it holds this install's token before the token leaves this process.
  const scoped = role === "bug-tester" || role === "owner";
  const headers = { "x-vs-pair-source": "cli", ...(scoped ? { "content-type": "application/json" } : {}) };
  const resolvePort = makeServerPortResolver({ port, home: BASE_DIR });
  const trackPort = () => {
    const targetPort = resolvePort();
    onPort?.(targetPort);
    return targetPort;
  };
  const res = await fetchWithLocalToken("/__vibesquad/pair/start", {
    method: "POST",
    resolvePort: trackPort,
    retry: true,
    file,
    fetchImpl,
    timeoutMs: 15_000,
    headers,
    ...(scoped ? { body: JSON.stringify(role === "bug-tester" ? { role, allowedTeams } : { role }) } : {}),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`pairing refused (${res.status}): ${body?.error ?? "is the server running this version?"}`);
  const hasDirect = typeof body?.pairUrl === "string" && body.pairUrl.length > 0;
  const hasRelay = typeof body?.relay?.link === "string" && body.relay.link.length > 0;
  if (typeof body?.code !== "string" || (!hasDirect && !hasRelay)) throw new Error("unexpected pair/start response");
  return body;
}

const PAIR_USAGE = "usage: vs pair [--role <owner|bug-tester>] [--team <teamId[,teamId...]>] [--json]   (--role bug-tester needs --team)";

/** `vs pair` role/scope flags -> { role, allowedTeams }. Pure, for tests; throws the usage error. */
export function parsePairScope(flags) {
  const role = flags.role === undefined ? undefined : String(flags.role).trim().toLowerCase();
  if (role !== undefined && role !== "owner" && role !== "bug-tester") throw new Error(`unknown --role "${flags.role}". ${PAIR_USAGE}`);
  const teams = [...new Set((flags.teamList ?? (flags.team ? [flags.team] : [])).flatMap((v) => String(v).split(",")).map((t) => t.trim()).filter(Boolean))];
  if (role === "bug-tester" && !teams.length) throw new Error(`--role bug-tester needs --team <teamId[,teamId...]>. ${PAIR_USAGE}`);
  if (role !== "bug-tester" && teams.length) throw new Error(`--team only applies with --role bug-tester. ${PAIR_USAGE}`);
  return role === "bug-tester" ? { role, allowedTeams: teams } : role ? { role } : {};
}

async function commandPair(flags) {
  if (flags._.length) throw new Error(PAIR_USAGE);
  const scope = parsePairScope(flags);
  let usedPort = 4180;
  const p = await requestPairStart({ ...scope, onPort: (port) => { usedPort = port; } });
  // Never echo the SVGs; the terminal gets its own rendering of the same link.
  const { qrSvg: _svg, qrSvgIp: _svgIp, lanQrSvg: _svgLan, relay, ...rest } = p;
  const plain = {
    ...rest,
    ...(relay ? { relay: (({ qrSvg: _rSvg, ...r }) => r)(relay) } : relay === null ? { relay: null } : {}),
  };
  if (flags.json) {
    process.stdout.write(JSON.stringify(plain, null, 2) + "\n");
    return 0;
  }
  const { qrTerminal } = await import("../server/qr.mjs");
  const qrTarget = plain.pairUrl || plain.relay?.link || "";
  const qr = qrTarget ? await qrTerminal(qrTarget).catch(() => "") : "";
  process.stdout.write(formatPairOutput(plain, qr, { port: usedPort }));
  return 0;
}

const DEVICES_USAGE = "usage: vs devices list [--json] | vs devices revoke <id|--all>";

/** `vs devices …` argv with `--all` folded into a positional, so the shared parser (which rejects unknown flags) stays untouched. */
export function foldDevicesArgv(argv) {
  return argv[0] === "devices" ? argv.map((a) => (a === "--all" ? "all" : a)) : argv;
}

function formatDeviceLine(d) {
  const seen = d.lastSeenAt ? d.lastSeenAt.replace("T", " ").slice(0, 16) : "never";
  const scope = d.role === "bug-tester" ? `  bug-tester [${(d.allowedTeams ?? []).join(",")}]` : "";
  return `${d.id}  ${String(d.name ?? "").padEnd(24).slice(0, 24)}  paired ${String(d.createdAt ?? "").slice(0, 10)}  seen ${seen}${scope}`;
}

async function commandDevices(flags) {
  const sub = String(flags._.shift() ?? "");
  const auth = await import("../server/auth.mjs");
  if (sub === "list" || sub === "ls" || sub === "") {
    if (flags._.length) throw new Error(DEVICES_USAGE);
    const devices = auth.listDevices();
    if (flags.json) {
      process.stdout.write(JSON.stringify({ devices }, null, 2) + "\n");
      return 0;
    }
    if (!devices.length) {
      process.stdout.write("No paired devices. Pair one with: vs pair\n");
      return 0;
    }
    process.stdout.write(devices.map(formatDeviceLine).join("\n") + "\n");
    return 0;
  }
  if (sub === "revoke") {
    const target = String(flags._.shift() ?? "");
    if (!target || flags._.length) throw new Error(DEVICES_USAGE);
    if (target === "all") {
      const n = auth.revokeAllDevices();
      process.stdout.write(n ? `Revoked ${n} device${n === 1 ? "" : "s"}; their next request is refused.\n` : "No paired devices to revoke.\n");
      return 0;
    }
    const known = auth.listDevices();
    // A unique id prefix is enough (ids are UUIDs; typing one over SSH is the common case).
    const matches = known.filter((d) => d.id === target || (target.length >= 8 && d.id.startsWith(target)));
    if (!matches.length) throw new Error(`no paired device matches "${target}" (vs devices list)`);
    if (matches.length > 1) throw new Error(`"${target}" matches ${matches.length} devices; give more of the id`);
    const removed = auth.revokeDevice(matches[0].id); // E4b: cascades over the devices it minted, in one locked write
    if (!removed.length) throw new Error(`no paired device matches "${target}" (vs devices list)`);
    const cascade = removed.filter((id) => id !== matches[0].id);
    const names = cascade.map((id) => known.find((d) => d.id === id)?.name ?? id.slice(0, 8));
    process.stdout.write(`Revoked ${matches[0].id} (${matches[0].name}); its next request is refused.\n`);
    if (cascade.length) process.stdout.write(`Also revoked ${cascade.length} device${cascade.length === 1 ? "" : "s"} it paired: ${names.join(", ")}.\n`);
    return 0;
  }
  throw new Error(DEVICES_USAGE);
}

// vs host-key — the E5 relay host identity (PLAN_ANDROID_END_STATE.md E5, threat model T11 / §7 item 3).
// `show` prints only public material (self-certifying host id, fingerprint, public key). `rotate` replaces the keypair
// atomically; the running server notices within ~10 s, drops every relay session and re-dials under the new id, so every
// relay-paired client needs a fresh pairing link. A leaked host key may have been used to phish device tokens, so rotate
// also revokes every paired device (LAN ones included) unless --keep-devices says the tokens are known good.
const HOST_KEY_USAGE = "usage: vs host-key show [--json] | vs host-key rotate [--keep-devices]";

/** The text `vs host-key show|rotate` prints. Pure, for tests; never includes the private half. */
export function formatHostKey({ hostId, fingerprint, pub, file, rotated = false, revoked = null }) {
  const lines = [];
  if (rotated) lines.push("Host key rotated. Relay clients pinned to the old key will fail their next handshake: share a new pairing link (vs pair).");
  lines.push(`Host id:        ${hostId}`);
  lines.push(`Fingerprint:    ${fingerprint}`);
  lines.push(`Public key:     ${pub}`);
  lines.push(`File:           ${file}`);
  if (rotated) lines.push(revoked === null ? "Paired devices kept (--keep-devices)." : `Revoked ${revoked} paired device${revoked === 1 ? "" : "s"}; every device must pair again.`);
  return lines.join("\n") + "\n";
}

async function commandHostKey(flags) {
  const sub = String(flags._.shift() ?? "");
  if (flags._.length) throw new Error(HOST_KEY_USAGE);
  const relay = await import("../server/relay-tunnel.mjs");
  const file = path.join(BASE_DIR, "host-keypair.json");
  const describe = (key) => ({ hostId: relay.selfCertifyingHostId(key.publicRaw), fingerprint: relay.hostFingerprint(key.publicRaw), pub: key.pubB64, file });
  if (sub === "show" || sub === "") {
    if (!fs.existsSync(file)) {
      if (flags.json) process.stdout.write(JSON.stringify({ hostId: null, file }) + "\n");
      else process.stdout.write(`No host key yet at ${file}. The server creates one when settings.json has relay.endpoint; vs host-key rotate creates one now.\n`);
      return 0;
    }
    const info = describe(relay.loadOrCreateHostKeypair(file));
    process.stdout.write(flags.json ? JSON.stringify(info) + "\n" : formatHostKey(info));
    return 0;
  }
  if (sub === "rotate") {
    const info = describe(relay.rotateHostKeypair(file));
    let revoked = null;
    if (!flags.keepDevices) {
      const auth = await import("../server/auth.mjs");
      revoked = auth.revokeAllDevices();
    }
    process.stdout.write(formatHostKey({ ...info, rotated: true, revoked }));
    return 0;
  }
  throw new Error(HOST_KEY_USAGE);
}

// vs tls — owner-only inspection and explicit renewal of ~/.vibesquad/tls/{ca,server}.{crt,key} (idea-3775).
// Never prints key material.
const TLS_USAGE = "usage: vs tls show [--json] | vs tls renew [--yes]";

/** Pure formatter for `vs tls show|renew`; never includes private key material. */
export function formatTlsInfo(info, { renewed = false } = {}) {
  const fmt = (v) => (v ? String(v) : "-");
  if (!info.exists) {
    return `No TLS CA yet at ${info.caFile}. VibeSquad creates one when LAN/Meshnet is enabled, or run: vs tls renew\n`;
  }
  const lines = [];
  if (renewed) {
    lines.push("TLS CA renewed.");
    lines.push("Every phone paired over Meshnet or home Wi-Fi must pair again (vs pair).");
    lines.push("Restart VibeSquad so listeners pick up the new certificate.");
  }
  lines.push(`CA fingerprint: ${info.fingerprint?.full ?? "(unreadable)"}`);
  lines.push(`Short:          ${info.fingerprint?.short ?? "(unreadable)"}`);
  lines.push(`Status:         ${info.drift?.length ? info.drift.join(", ") : "ok"}`);
  lines.push(`Stored (${info.metaStatus}): host=${fmt(info.stored?.host)} ip=${fmt(info.stored?.ip)} lanIp=${fmt(info.stored?.lanIp)} v=${info.stored?.v ?? "-"}`);
  lines.push(`Live now:       host=${fmt(info.live?.host)} ip=${fmt(info.live?.ip)} lanIp=${fmt(info.live?.lanIp)}`);
  if (info.constraints) {
    const entries = [...info.constraints.dns.map((d) => `DNS:${d}`), ...info.constraints.ips.map((i) => `IP:${i}/32`)];
    lines.push(`Constraints:    ${entries.join(", ")}`);
  }
  if (info.validTo) lines.push(`Valid until:    ${info.validTo}`);
  if (info.leaf?.san) lines.push(`Leaf SAN:       ${info.leaf.san}`);
  lines.push(`File:           ${info.caFile}`);
  return lines.join("\n") + "\n";
}

async function commandTls(flags) {
  const sub = String(flags._.shift() ?? "");
  if (flags._.length) throw new Error(TLS_USAGE);
  const auth = await import("../server/auth.mjs");
  if (sub === "show" || sub === "") {
    const info = auth.inspectTls();
    process.stdout.write(flags.json ? JSON.stringify(info, null, 2) + "\n" : formatTlsInfo(info));
    return 0;
  }
  if (sub === "renew") {
    const before = auth.inspectTls();
    const { host, ip, lanIp } = before.live;
    if (!ip && !lanIp) {
      throw new Error("Cannot replace the phone security certificate right now: no Meshnet or home-network address was detected. Connect to Meshnet or Wi-Fi and try again.");
    }
    const fmt = (v) => (v ? String(v) : "-");
    process.stderr.write(
      [
        "WARNING: Renewing the TLS CA replaces ca.crt and ca.key.",
        "Every phone paired over Meshnet or home Wi-Fi must pair again (vs pair).",
        "VibeSquad must be restarted after renewing so listeners serve the new certificate.",
        `New addresses: host=${fmt(host)} ip=${fmt(ip)} lanIp=${fmt(lanIp)}`,
        before.fingerprint?.short ? `Current CA:    ${before.fingerprint.short}` : "Current CA:    (none)",
        "",
      ].join("\n"),
    );
    if (!flags.yes) {
      if (!process.stdin.isTTY) {
        throw new Error("vs tls renew replaces the pinned CA and breaks paired phones; re-run interactively or pass --yes");
      }
      const { createInterface } = await import("node:readline/promises");
      const rl = createInterface({ input: process.stdin, output: process.stderr });
      let answer = "";
      try {
        answer = (await rl.question("Type 'yes' to renew the TLS CA: ")).trim().toLowerCase();
      } finally {
        rl.close();
      }
      if (answer !== "yes" && answer !== "y") {
        process.stderr.write("Cancelled. Existing TLS CA was not changed.\n");
        return 1;
      }
    }
    const info = auth.renewTls();
    process.stdout.write(formatTlsInfo(info, { renewed: true }));
    return 0;
  }
  throw new Error(TLS_USAGE);
}

// ---------------------------------------------------------------------------
// vs spec / vs task / vs cap — durable lane artifacts (docs/lanes/<lane>/)
// ---------------------------------------------------------------------------

function specLine(unit) {
  const files = Array.isArray(unit.files) ? unit.files.map(String).join(", ") : "";
  return `- ${unit.id} [${unit.status}] goal="${unit.goal ?? ""}" files=[${files}] doneCheck="${unit.doneCheck ?? ""}"${unit.feature ? ` feature="${unit.feature}"` : ""}`;
}

export function laneArtifactBase(identity, rootDir, cwd = process.cwd()) {
  return laneArtifactWorktree(identity.team.id, identity.lane, rootDir, cwd);
}

function commandSpec(flags) {
  const identity = resolveIdentity(flags);
  const rootDir = LANE_SPEC_ROOT;
  const baseDir = laneArtifactBase(identity, rootDir);
  const sub = String(flags._[0] ?? "").toLowerCase();

  if (sub === "" || sub === "show" || sub === "read") {
    const spec = readLaneSpec(identity.team.id, identity.lane, rootDir, baseDir);
    const content = spec.exists ? spec.content : "(no lane spec yet)";
    process.stdout.write(content.endsWith("\n") ? content : content + "\n");
    return 0;
  }

  if (sub === "write") {
    let content = "";
    if (flags.stdin) {
      content = fs.readFileSync(0, "utf8");
    } else if (flags.file) {
      content = fs.readFileSync(path.resolve(String(flags.file)), "utf8");
    } else {
      content = flags._.slice(1).join(" ").trim();
      if (!content) {
        throw new Error('spec write needs markdown: vs spec write "<markdown>" (or --stdin / --file <path>)');
      }
    }
    const written = writeLaneSpec(identity.team.id, identity.lane, content, rootDir, baseDir);
    process.stdout.write(written.fullPath + "\n");
    return 0;
  }

  throw new Error(`unknown spec subcommand "${sub}". Use: vs spec show | write`);
}

const TASK_UNIT_OPTS = '[--goal <g>] [--files <f1,f2>] [--done-check <cmd>] [--status <todo|running|done|blocked>] [--branch <b>] [--commit <sha>] [--feature "<title>"] [--reason "<text>"]';

function sameTaskLane(a, b, preferTeamId = "") {
  const hitA = findLane(a, preferTeamId);
  const hitB = findLane(b, preferTeamId);
  if (hitA && hitB) return hitA.team.id === hitB.team.id && hitA.lane.id === hitB.lane.id;
  if (hitA || hitB) return false;
  return String(a).trim().replace(/^@+/, "").toLowerCase() === String(b).trim().replace(/^@+/, "").toLowerCase();
}

function commandTask(flags) {
  let args = flags._;
  let laneHandle;
  if (/^@./.test(args[0] ?? "")) {
    [laneHandle, ...args] = args;
  }
  const sub = String(args[0] ?? "list").toLowerCase();
  if (!laneHandle && ["list", "ls", "set", "add"].includes(sub) && /^@./.test(args[1] ?? "")) {
    laneHandle = args[1];
    args = [args[0], ...args.slice(2)];
  }
  if (laneHandle !== undefined) {
    if (flags.lane !== undefined && !sameTaskLane(laneHandle, flags.lane, flags.team || "")) {
      throw new Error(`conflicting lane "${laneHandle}" and --lane "${flags.lane}". Use only one.`);
    }
    flags = { ...flags, _: args, lane: laneHandle };
  } else {
    flags = { ...flags, _: args };
  }

  if (sub === "list" || sub === "ls") {
    const extra = args.slice(1);
    if (extra.length) {
      throw new Error(`unexpected argument(s) for task ${sub}: ${extra.join(" ")}. Use: vs task [@<lane>] list [--lane <lane>] [--json]`);
    }
    const identity = resolveIdentity(flags);
    const rootDir = LANE_SPEC_ROOT;
    const baseDir = laneArtifactBase(identity, rootDir);
    const board = readLaneTasks(identity.team.id, identity.lane, rootDir, baseDir);
    if (flags.json) {
      process.stdout.write(JSON.stringify(board, null, 2) + "\n");
      return 0;
    }
    if (!board.units.length) {
      process.stdout.write("(no tasks)\n");
      return 0;
    }
    for (const unit of board.units) process.stdout.write(specLine(unit) + "\n");
    return 0;
  }

  if (sub === "set" || sub === "add") {
    const id = String(args[1] ?? "").trim();
    if (!id) throw new Error(`task ${sub} needs a unit id: vs task ${sub} [@<lane>] <unit-id> ${TASK_UNIT_OPTS}`);
    const extra = args.slice(2);
    if (extra.length) {
      throw new Error(`unexpected argument(s) for task ${sub}: ${extra.join(" ")}. Use: vs task ${sub} [@<lane>] <unit-id> ${TASK_UNIT_OPTS}`);
    }
    const status = flags.status !== undefined ? String(flags.status) : undefined;
    if (status && !["todo", "running", "done", "blocked"].includes(status)) {
      throw new Error(`--status must be todo|running|done|blocked (got "${status}")`);
    }
    const patch = { id };
    if (flags.goal !== undefined) patch.goal = String(flags.goal);
    if (flags.doneCheck !== undefined) patch.doneCheck = String(flags.doneCheck);
    if (flags.files !== undefined) patch.files = String(flags.files).split(",").map((s) => s.trim()).filter(Boolean);
    if (status !== undefined) patch.status = status;
    if (flags.branch !== undefined) patch.branch = String(flags.branch);
    if (flags.commit !== undefined) patch.commit = String(flags.commit);
    if (flags.feature !== undefined) patch.feature = String(flags.feature);
    if (flags.reason !== undefined) {
      if (flags.reason === true) {
        throw new Error(`task ${sub}: --reason needs a value (use --reason "" to clear)`);
      }
      patch.reason = String(flags.reason);
    }

    const identity = resolveIdentity(flags);
    const rootDir = LANE_SPEC_ROOT;
    const baseDir = laneArtifactBase(identity, rootDir);
    const res = upsertLaneTask(identity.team.id, identity.lane, patch, rootDir, baseDir, { create: sub === "add" });
    if (status === "blocked" && !flags.reason && !res.unit.reason && !res.unit.blockedReason && !res.unit.blocker && res.unit.needsOwner !== true) {
      process.stderr.write(`note: "${id}" has no --reason, so it will show as on hold; use --reason "<CODE: why>" if something is wrong.\n`);
    }
    if (flags.json) {
      process.stdout.write(JSON.stringify(res.unit, null, 2) + "\n");
      return 0;
    }
    process.stdout.write(specLine(res.unit) + "\n");
    process.stderr.write(`wrote ${res.fullPath}\n`);
    return 0;
  }

  throw new Error(`unknown task subcommand "${sub}". Use: vs task [@<lane>] list | add | set`);
}

const PROMISE_USAGE = [
  "usage: vs promise list [--team <team>] [--repo <dir>] [--json]",
  "       vs promise import <file.json> [--replace] [--team <team>] [--json]",
  '       vs promise part <promiseId>/<partId> [--features "<a>,<b>"] [--paths "<p>,<q>"] [--team <team>] [--json]',
  "       vs promise piece <promiseId>/<partId>/<pieceId> --done|--open [--team <team>] [--json]",
  '       vs promise piece-add <promiseId>/<partId> "<text>" [--team <team>] [--json]',
].join("\n");

const PROMISE_READ_SUBS = new Set(["list", "ls"]);

/**
 * Caller check for `vs promise`: lead, Overlord (hub lead) of the target Squad, or owner shell (owner proof, no agent env).
 * Read-only `list`/`ls` also allows verified same-Squad workers and Buddies (idea-3712).
 * Uses the same verified-token pattern as assertPinAdminCaller / assertRestartCaller (never trusts VS_ROLE/VS_LANE/VS_TEAM).
 */
export async function assertPromiseCaller(sub, teamId, teams = TEAM_DEFS, env = process.env, { identity = null, hasOwnerProof = ownerProofFromEnv, verify = (c) => verifyAgentForRestart(c, env) } = {}) {
  const isRead = PROMISE_READ_SUBS.has(String(sub ?? "").toLowerCase());
  const id = String(env.VS_AGENT_ID ?? "").trim() || String(env.PASEO_AGENT_ID ?? "").trim();
  const hasToken = Boolean(String(env.VS_AGENT_TOKEN ?? "").trim());
  if (!id || !isRunnerId(id)) {
    if (id || hasToken) {
      throw new Error(`vs promise ${sub}: 403: unverified agent shell (${id || "token set"}); refusing.`);
    }
    if (!hasOwnerProof(env)) {
      throw new Error(`vs promise ${sub}: no owner proof (no agent id and no readable local token under the VibeSquad home); only the owner's shell, a Squad lead or the Overlord may run vs promise.`);
    }
    return { owner: true, id: "owner", team: teamId || "" };
  }
  let who = identity;
  if (!who) {
    const token = String(env.VS_AGENT_TOKEN ?? "").trim();
    if (!token) throw new Error(`vs promise ${sub}: 403: ${id} has no VS_AGENT_TOKEN, so it cannot be verified; refusing.`);
    let rec;
    try {
      rec = await verify({ id, token });
    } catch (e) {
      if (e?.status === 403) throw new Error(`vs promise ${sub}: 403: ${id}'s token does not match the runner's (or the agent is gone/retired); refusing.`);
      throw new Error(`vs promise ${sub}: could not verify ${id} with the runner: ${e?.message ?? e}`);
    }
    rec = rec?.agent ?? rec;
    if (!rec || String(rec.id ?? "") !== id) throw new Error(`vs promise ${sub}: 403: the runner does not know ${id}; refusing.`);
    who = { role: String(rec.role ?? "").trim().toLowerCase(), team: { id: rec.team ?? "" }, lane: rec.lane ?? "" };
  }
  const role = String(who.role ?? "").trim().toLowerCase();
  const callerTeam = String(who.team?.id ?? "").trim();
  if (!isRead && role !== "lead") {
    throw new Error(`vs promise ${sub}: ${id} is a ${role || "worker"}; only a lead, the Overlord or the owner may run vs promise.`);
  }
  const wantTeam = String(teamId ?? "").trim();
  if (wantTeam) {
    const wantHit = resolveRegistryTeam(teams, wantTeam);
    const callerHit = resolveRegistryTeam(teams, callerTeam);
    const wantCanon = wantHit.kind === "found" ? wantHit.team.id : wantTeam;
    const callerCanon = callerHit.kind === "found" ? callerHit.team.id : callerTeam;
    if (!callerCanon || callerCanon.toLowerCase() !== wantCanon.toLowerCase()) {
      const whoLabel = role === "lead" ? "lead" : role || "worker";
      throw new Error(`vs promise ${sub}: ${id} is a ${whoLabel} of Squad "${callerTeam || "?"}", not "${wantTeam}"; refusing cross-Squad promise access.`);
    }
  }
  return { owner: false, id, role, team: callerTeam, lane: who.lane ?? "" };
}

function formatPromiseEvidence(evidence) {
  if (!evidence) return "";
  const commit = evidence.commit ? ` ${evidence.commit.slice(0, 9)}` : "";
  return ` (${evidence.kind}${commit} ${evidence.at})`;
}

function formatPromiseList(promises) {
  if (!promises.length) return "(no promises)\n";
  const lines = [];
  for (const p of promises) {
    const readyCount = p.parts.filter((part) => part.ready).length;
    lines.push(`${p.id} — ${p.title} (${readyCount} of ${p.parts.length} parts ready)`);
    for (const part of p.parts) {
      const doneCount = part.pieces.filter((pc) => pc.done).length;
      const badge = part.ready ? "[ready]" : `[open ${doneCount}/${part.pieces.length}]`;
      lines.push(`  - ${part.id} ${badge} ${part.title}`);
      if (part.features?.length) lines.push(`      features: ${part.features.join(", ")}`);
      if (part.paths?.length) lines.push(`      paths: ${part.paths.join(", ")}`);
      if (part.lastChange) {
        const shortSha = part.lastChange.commit.slice(0, 9);
        lines.push(`      last: ${shortSha} ${part.lastChange.at} ${part.lastChange.title}`);
      }
      if (part.working?.length) {
        lines.push(`      working: ${part.working.map((w) => `${w.title} (${w.agentId})`).join(", ")}`);
      }
      for (const pc of part.pieces) {
        lines.push(`      ${pc.done ? "[x]" : "[ ]"} ${pc.id}: ${pc.text}${formatPromiseEvidence(pc.evidence)}`);
      }
    }
  }
  return lines.join("\n") + "\n";
}

function parseCsvFlag(raw) {
  if (raw === undefined) return undefined;
  return String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function commandPromise(flags, { env = process.env, teams = TEAM_DEFS, homeDir, agents, repoDir, gitFn, gitCache, out = (s) => process.stdout.write(s), ...gateOpts } = {}) {
  const sub = String(flags._[0] ?? "list").toLowerCase();
  if (!["list", "ls", "import", "part", "piece", "piece-add"].includes(sub)) {
    throw new Error(`unknown promise subcommand "${sub}".\n${PROMISE_USAGE}`);
  }
  if (flags.team !== undefined && !String(flags.team).trim()) {
    throw new Error(`vs promise ${sub}: --team needs a value`);
  }
  const explicitTeam = flags.team !== undefined ? String(flags.team).trim() : "";
  const caller = await assertPromiseCaller(sub, explicitTeam, teams, env, gateOpts);
  let rawTeam = explicitTeam || (caller.owner ? resolveIdentity(flags).team.id : caller.team);
  const teamHit = resolveRegistryTeam(teams, rawTeam);
  const teamId = teamHit.kind === "found" ? teamHit.team.id : String(rawTeam ?? "").trim();
  if (!teamId || !isValidTeamId(teamId)) {
    throw new Error(`vs promise ${sub}: valid --team <id> is required (got "${rawTeam}")`);
  }
  const storeOpts = { homeDir: homeDir ?? timelinePromisesHome({ env }) };

  if (sub === "list" || sub === "ls") {
    let liveAgents = agents;
    if (liveAgents === undefined) {
      try {
        liveAgents = listAgentsViaRunner(env);
      } catch {
        liveAgents = [];
      }
    }
    const targetRepo = repoDir !== undefined ? repoDir : (flags.repo ? path.resolve(flags.repo) : process.cwd());
    const promises = await listTimelinePromisesWithGit(teamId, {
      ...storeOpts,
      agents: liveAgents,
      repoDir: targetRepo,
      ...(gitFn ? { gitFn } : {}),
      ...(gitCache ? { gitCache } : {}),
    });
    if (flags.json) {
      out(JSON.stringify({ promises }, null, 2) + "\n");
      return 0;
    }
    out(formatPromiseList(promises));
    return 0;
  }

  if (sub === "part") {
    const ref = String(flags._[1] ?? "").trim();
    if (!ref || flags._.length > 2) {
      throw new Error('usage: vs promise part <promiseId>/<partId> [--features "<a>,<b>"] [--paths "<p>,<q>"] [--team <team>] [--json]');
    }
    const features = parseCsvFlag(flags.features);
    const paths = parseCsvFlag(flags.paths);
    if (features === undefined && paths === undefined) {
      throw new Error("vs promise part requires --features and/or --paths");
    }
    const [promiseId, partId] = parsePromiseRef(ref, 2);
    const res = setTimelinePromisePartLinks(teamId, promiseId, partId, { features, paths }, storeOpts);
    if (flags.json) {
      out(JSON.stringify(res, null, 2) + "\n");
      return 0;
    }
    const fText = res.part.features?.length ? res.part.features.join(", ") : "(none)";
    const pText = res.part.paths?.length ? res.part.paths.join(", ") : "(none)";
    out(`${promiseId}/${partId} -> features: ${fText}; paths: ${pText}\n`);
    return 0;
  }

  if (sub === "import") {
    const fileArg = String(flags._[1] ?? "").trim();
    if (!fileArg || flags._.length > 2) throw new Error(`usage: vs promise import <file.json> [--replace] [--team <team>] [--json]`);
    const fullPath = path.resolve(fileArg);
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(fullPath, "utf8").replace(/^\uFEFF/, ""));
    } catch (e) {
      throw new Error(`failed to read promise JSON "${fileArg}": ${e?.message ?? e}`);
    }
    const res = importTimelinePromise(teamId, parsed, { ...storeOpts, replace: Boolean(flags.replace) });
    if (flags.json) {
      out(JSON.stringify(res, null, 2) + "\n");
      return 0;
    }
    const verb = res.merged ? "merged" : res.replaced ? "replaced" : "imported";
    const kept = res.merged || res.replaced ? `, ${res.keptPieces} pieces kept` : "";
    out(`${verb} ${res.promise.id} (${res.promise.parts.length} parts${kept}) in ${res.file}\n`);
    return 0;
  }

  if (sub === "piece") {
    const ref = String(flags._[1] ?? "").trim();
    if (!ref || flags._.length > 2) throw new Error(`usage: vs promise piece <promiseId>/<partId>/<pieceId> --done|--open [--team <team>] [--json]`);
    const wantDone = Boolean(flags.done);
    const wantOpen = Boolean(flags.open);
    if (wantDone === wantOpen) throw new Error("vs promise piece requires exactly one of --done or --open");
    const [promiseId, partId, pieceId] = parsePromiseRef(ref, 3);
    const res = setTimelinePromisePiece(teamId, promiseId, partId, pieceId, wantDone, storeOpts);
    if (flags.json) {
      out(JSON.stringify(res, null, 2) + "\n");
      return 0;
    }
    out(`${promiseId}/${partId}/${pieceId} -> ${wantDone ? "done" : "open"}\n`);
    return 0;
  }

  // piece-add
  const ref = String(flags._[1] ?? "").trim();
  const text = flags._.slice(2).join(" ").trim();
  if (!ref || !text) throw new Error('usage: vs promise piece-add <promiseId>/<partId> "<text>" [--team <team>] [--json]');
  const [promiseId, partId] = parsePromiseRef(ref, 2);
  const res = addTimelinePromisePiece(teamId, promiseId, partId, text, storeOpts);
  if (flags.json) {
    out(JSON.stringify(res, null, 2) + "\n");
    return 0;
  }
  out(`added ${promiseId}/${partId}/${res.piece.id}: ${res.piece.text}\n`);
  return 0;
}

async function commandPref(flags) {
  const [sub, key, ...extra] = flags._;
  const fields = { list: ["scope"], show: [], set: ["category", "value", "mode", "scope"], promote: ["force"] };
  if (!Object.hasOwn(fields, sub) || extra.length || (sub === "list" ? key !== undefined : !key)) {
    throw new Error("usage: vs pref list | show <key> | set <key> | promote <key> (see vs --help)");
  }
  const allowed = new Set(["_", "team", "teamList", "json", ...fields[sub]]);
  for (const [name, value] of Object.entries(flags)) {
    if (!allowed.has(name) && !(Array.isArray(value) && !value.length)) throw new Error(`--${name} is not supported by vs pref ${sub}`);
  }
  const ctx = createContext();
  const target = flags.team ?? ctx.identity.team;
  const team = target ? findTeamDef(target)?.id ?? target : teamByPath(ctx.cwd)?.id ?? "vibesquad";
  const route = "/__vibesquad/preferences";
  let result;
  if (sub === "set") {
    if (!flags.category || flags.value === undefined) throw new Error("vs pref set requires --category and --value");
    let value = flags.value;
    try { value = JSON.parse(value); } catch { /* Unquoted text is a string. */ }
    result = await postToVsServer(ctx, route, { team, key, category: flags.category, value, mode: flags.mode, scope: flags.scope });
  } else if (sub === "promote") {
    try {
      result = await postToVsServer(ctx, route + "/promote", { team, key, force: flags.force });
    } catch (error) {
      if (!error.body?.conflicts) throw error;
      if (flags.json) process.stdout.write(JSON.stringify(error.body, null, 2) + "\n");
      else process.stderr.write(`Conflicting projects: ${error.body.conflicts.map(c => c.teamId).join(", ")}\n`);
      return 1;
    }
  } else {
    const query = new URLSearchParams({ team, scope: flags.scope ?? "effective" });
    result = await getFromVsServer(ctx, route + "?" + query);
    if (sub === "show") {
      const preference = result.preferences.find(item => item.key === key);
      if (!preference) throw new Error(`Unknown preference ${key}`);
      result = { ok: true, preference };
    }
  }
  const lines = (result.preferences ?? [result.preference]).map(item =>
    `${item.key} [${item.category}, ${item.mode}, ${item.source}${item.protected ? ", protected" : ""}] ${JSON.stringify(item.value)}`);
  process.stdout.write((flags.json ? JSON.stringify(result, null, 2) : lines.join("\n") || "(no preferences)") + "\n");
  return 0;
}

function proposalLine(proposal) {
  const lane = proposal.laneId ? `${proposal.laneId} · ` : "";
  return `${lane}${proposal.id} [${proposal.status}, revision ${proposal.revision}] ${proposal.title}`;
}

function proposalDetails(proposal) {
  const lines = [proposalLine(proposal)];
  if (proposal.summary) lines.push(proposal.summary);
  for (const item of proposal.comparisons) {
    lines.push(`  Comparison ${item.id} — ${item.label}`, `    Today: ${item.today}`, `    Proposed: ${item.proposed}`);
    if (item.impact) lines.push(`    Impact: ${item.impact}`);
  }
  for (const item of proposal.assumptions) {
    lines.push(`  Assumption ${item.id} [${item.status}] ${item.text}`);
    if (item.evidence) lines.push(`    Evidence: ${item.evidence}`);
  }
  for (const item of proposal.dissents) {
    lines.push(`  Dissent ${item.id} [${item.status}] ${item.position}`, `    Rationale: ${item.rationale}`);
    if (item.resolution) lines.push(`    Resolution: ${item.resolution}`);
  }
  if (proposal.refs.length) lines.push(`  References: ${proposal.refs.join(", ")}`);
  return lines.join("\n");
}

function proposalAuthStatus(result) {
  const eastern = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", dateStyle: "medium", timeStyle: "short" });
  const proposals = result.proposals ?? [result.proposal];
  const lines = [result.scope === "team" ? "Project proposals" : `Lane ${result.laneId} · stage ${result.stage}`];
  if (result.unreadableLanes?.length) lines.push(`Could not load proposals for ${result.unreadableLanes.join(", ")}.`);
  for (const proposal of proposals) {
    lines.push(`${proposalLine(proposal)} · ${proposal.authorizationState}`);
    const auth = proposal.buildAuthorization;
    if (!auth) continue;
    lines.push(`  Authorized revision ${auth.revision} by ${auth.authorizedBy.id} at ${eastern.format(new Date(auth.authorizedAt))} ET`);
    if (auth.revokedAt) lines.push(`  Revoked by ${auth.revokedBy.id} at ${eastern.format(new Date(auth.revokedAt))} ET`);
    if (auth.note) lines.push(`  ${auth.note}`);
  }
  return lines.join("\n");
}

// idea-3479: the landing lead stamps an authorized Promise landed (or part-landed) with its merge commit on origin/master.
async function commandProposalLanding(sub, id, extra, flags) {
  if (extra.length) throw new Error(`vs proposal ${sub} got unexpected arguments`);
  if (!id?.trim()) throw new Error(`vs proposal ${sub} needs a proposal id`);
  const allowed = new Set(["_", "lane", "team", "teamList", "json", ...(sub === "landed" ? ["sha", "part"] : [])]);
  for (const [key, value] of Object.entries(flags)) {
    if (!allowed.has(key) && !(Array.isArray(value) && value.length === 0)) throw new Error(`--${key} is not supported by vs proposal ${sub}`);
  }
  if (sub === "landed" && !flags.sha?.trim()) throw new Error("usage: vs proposal landed <proposalId> --sha <merge-sha> [--part]");
  const body = { action: sub === "landed" ? "land-promise" : "unland-promise", proposalId: id };
  if (flags.lane !== undefined) body.lane = flags.lane;
  if (flags.team !== undefined) body.team = flags.team;
  if (sub === "landed") Object.assign(body, { sha: flags.sha.trim(), ...(flags.part && { part: true }) });
  const result = await postToVsServer(createContext(), "/__vibesquad/proposals", body);
  const l = result.landing;
  process.stdout.write((flags.json ? JSON.stringify(result, null, 2)
    : l ? `Stamped ${result.proposal.id} ${l.kind} at ${l.sha.slice(0, 12)} (revision ${l.revision})`
      : `Cleared the landing stamp on ${result.proposal.id}`) + "\n");
  return 0;
}

async function commandProposal(flags) {
  const [sub, id, ...extra] = flags._;
  if (sub === "landed" || sub === "unland") return commandProposalLanding(sub, id, extra, flags);
  const write = Object.hasOwn(PROPOSAL_WRITES, sub) ? PROPOSAL_WRITES[sub] : null;
  if (!write && !["list", "show", "auth-status"].includes(sub)) {
    throw new Error("usage: vs proposal list | show | auth-status | set | promise | choice | compare | assume | dissent | landed | unland (see vs --help)");
  }
  if (extra.length || (sub === "list" && id !== undefined)) throw new Error(`vs proposal ${sub} got unexpected arguments`);
  if (!["list", "set", "auth-status"].includes(sub) && !id?.trim()) throw new Error(`vs proposal ${sub} needs a proposal id`);

  const fields = write?.fields ?? [];
  const allowed = new Set(["_", "lane", "team", "teamList", "json", ...fields]);
  for (const [key, value] of Object.entries(flags)) {
    if (!allowed.has(key) && !(Array.isArray(value) && value.length === 0)) {
      throw new Error(`--${key} is not supported by vs proposal ${sub}`);
    }
  }

  const scope = {};
  if (flags.lane !== undefined) scope.lane = flags.lane;
  if (flags.team !== undefined) scope.team = flags.team;
  const ctx = createContext();
  const route = "/__vibesquad/proposals";
  let result;
  if (write) {
    const patch = sub === "promise" ? { spendingLimit: {} } : {};
    const names = { lead: "accountableLead", acceptance: "acceptanceScene", completion: "completionCondition", deadline: "deadlineAt" };
    for (const field of fields) {
      if (field === "ref") {
        if (flags.ref.length) patch.refs = flags.ref;
      } else if (field === "reversible" || field === "withinBudget") {
        if (!["true", "false"].includes(flags[field])) throw new Error(`--${field === "withinBudget" ? "within-budget" : field} requires true or false`);
        patch[field] = flags[field] === "true";
      } else if (flags[field] !== undefined) {
        if (PROMISE_CAPS.includes(field)) patch.spendingLimit[field] = Number(flags[field]);
        else patch[names[field] ?? field] = flags[field];
      }
    }
    const body = { ...scope, action: write.action ?? `upsert-${write.record}`, patch };
    if (sub === "set") {
      if (id !== undefined) patch.id = id;
    } else body.proposalId = id;
    result = await postToVsServer(ctx, route, body);
  } else {
    const query = new URLSearchParams(scope);
    if (id !== undefined) query.set("id", id);
    result = await getFromVsServer(ctx, query.size ? `${route}?${query}` : route);
  }

  let output;
  if (flags.json) output = JSON.stringify(result, null, 2);
  else if (sub === "auth-status") output = proposalAuthStatus(result);
  else if (sub === "list") output = result.proposals.map(proposalLine).join("\n") || "(no proposals)";
  else if (sub === "show") output = proposalDetails(result.proposal);
  else output = `Saved ${write.record} ${result[write.record].id}\n${proposalLine(result.proposal)}`;
  process.stdout.write(output + "\n");
  return 0;
}

function cappedProvidersFile() {
  return path.join(BASE_DIR, "capped-providers.json");
}

function readCappedProviders() {
  return readLiveCapDoc({ cappedProvidersPath: cappedProvidersFile() });
}

// ---------------------------------------------------------------------------
// vs mcp alias-report: the VS MCP logs every Paseo-name alias hit as a metric
// ("mcp-alias: tool=<name> caller=<id> lane=<lane>"). Group them so the 7-day zero-hit removal check is one command.
// ---------------------------------------------------------------------------

const ALIAS_HIT_RE = /^mcp-alias:\s+tool=(\S+)\s+caller=(\S+)(?:\s+lane=(\S+))?/;

export function parseDuration(text) {
  const m = /^(\d+(?:\.\d+)?)\s*([smhdw])$/i.exec(String(text).trim());
  if (!m) throw new Error(`--since must look like 30m, 12h or 7d (got "${text}")`);
  return Number(m[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5, w: 6048e5 }[m[2].toLowerCase()];
}

/** Groups alias-hit metric entries by alias + caller. An entry is mirrored into a lane log and a team log; identical ts+agent+text counts once. */
export function aliasReport(entries, { sinceMs, now = Date.now() } = {}) {
  const seen = new Set();
  const groups = new Map();
  for (const e of entries) {
    if (e?.type !== "metric") continue;
    const m = ALIAS_HIT_RE.exec(String(e.text ?? ""));
    if (!m) continue;
    const t = Date.parse(e.ts);
    if (sinceMs !== undefined && !(t >= now - sinceMs)) continue;
    const dedupe = `${e.ts}|${e.agent}|${e.text}`;
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const [, alias, caller, lane] = m;
    const key = `${alias}\u0000${caller}`;
    const g = groups.get(key) ?? { alias, caller, lane: lane ?? "unknown", hits: 0, lastSeen: e.ts };
    g.hits += 1;
    if (t > Date.parse(g.lastSeen)) {
      g.lastSeen = e.ts;
      g.lane = lane ?? g.lane;
    }
    groups.set(key, g);
  }
  return [...groups.values()].sort((a, b) => b.hits - a.hits || a.alias.localeCompare(b.alias) || a.caller.localeCompare(b.caller));
}

function readAllTeamLogs() {
  const out = [];
  const teamsDir = path.join(BASE_DIR, "teams");
  let dirs = [];
  try {
    dirs = fs.readdirSync(teamsDir);
  } catch {
    return out;
  }
  for (const d of dirs) {
    let raw = "";
    try {
      raw = stripBom(fs.readFileSync(path.join(teamsDir, d, "log.jsonl"), "utf8"));
    } catch {
      continue;
    }
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        out.push(JSON.parse(stripBom(line)));
      } catch {
        // skip malformed lines
      }
    }
  }
  return out;
}

function commandMcp(flags) {
  if (String(flags._[0] ?? "") !== "alias-report") throw new Error("usage: vs mcp alias-report [--since <dur>] [--json]");
  const sinceMs = flags.since !== undefined ? parseDuration(flags.since) : undefined;
  const rows = aliasReport(readAllTeamLogs(), { sinceMs });
  const total = rows.reduce((n, r) => n + r.hits, 0);
  if (flags.json) {
    process.stdout.write(JSON.stringify({ since: flags.since ?? null, total, groups: rows }, null, 2) + "\n");
    return 0;
  }
  const window = flags.since ? `last ${flags.since}` : "all time";
  if (!rows.length) {
    process.stdout.write(`No Paseo-name alias hits (${window}).\n`);
    return 0;
  }
  process.stdout.write(`Paseo-name alias hits (${window}): ${total}\n`);
  for (const r of rows) process.stdout.write(`${String(r.hits).padStart(5)}  ${r.alias.padEnd(18)} ${r.caller}  lane=${r.lane}  last=${r.lastSeen}\n`);
  return 0;
}

/** Who may restart the runtime: the owner's own shell (no runner agent id) or the Squad's hub lead (Overlord). Any other runner agent is refused. */
/**
 * Owner proof for an owner verb run from a shell (X1b): no agent id, and the per-install local token is readable from
 * the env's home (VIBESQUAD_HOME, else USERPROFILE/HOME + .vibesquad). The env is the only source: an empty env has none.
 */
export function ownerProofFromEnv(env = process.env) {
  if (String(env.VS_AGENT_ID ?? "").trim() || String(env.PASEO_AGENT_ID ?? "").trim()) return false;
  if (String(env.VS_AGENT_TOKEN ?? "").trim()) return false; // R1 M1: a leftover token with the id cleared is still an agent shell
  const base = String(env.VIBESQUAD_HOME || "").trim() || (env.USERPROFILE || env.HOME ? path.join(String(env.USERPROFILE || env.HOME), ".vibesquad") : "");
  if (!base) return false;
  return Boolean(readLocalToken(localTokenPath(base)));
}

/** Default verifier for `assertRestartCaller`: GET /verify-agent on the runner as (id, token) (RunnerBackend.verifyAgent). */
async function verifyAgentForRestart({ id, token }, env = process.env) {
  const { RunnerClient } = await import("../server/backend/runner-client.mjs");
  return new RunnerClient({ env, caller: { id, token } }).verifyAgent({ id, token });
}

/**
 * Who may run `vs restart`: the owner's shell (owner proof: no agent id + the local token), or the Overlord (role lead on
 * the Squad's hub lane). An agent is who its token says (X1b: /verify-agent): an id without a token, a wrong token or an
 * unknown/retired agent is a 403. The disk record and the VS_ROLE/VS_LANE/VS_TEAM env are never consulted (X1d removed
 * the rollout fallback). `identity` is a DI shortcut for tests; `opts.hasOwnerProof(env)` / `opts.verify({ id, token })`
 * inject the proofs.
 */
export async function assertRestartCaller(identity, teams = TEAM_DEFS, env = process.env, { hasOwnerProof = ownerProofFromEnv, verify = (c) => verifyAgentForRestart(c, env) } = {}) {
  const id = String(env.VS_AGENT_ID ?? "").trim() || String(env.PASEO_AGENT_ID ?? "").trim();
  if (!id || !isRunnerId(id)) {
    if (!hasOwnerProof(env)) throw new Error("vs restart: no owner proof; only the owner's shell or the Overlord may restart the runtime. Agents should use the vs CLI or VibeSquad MCP tools and must not use the owner's token.");
    return { owner: true, id: "owner", team: "", lane: "" };
  }
  let who = identity;
  if (!who) {
    const token = String(env.VS_AGENT_TOKEN ?? "").trim();
    if (!token) throw new Error(`vs restart: 403: ${id} has no VS_AGENT_TOKEN, so it cannot be verified; refusing.`);
    let rec;
    try {
      rec = await verify({ id, token });
    } catch (e) {
      if (e?.status === 403) throw new Error(`vs restart: 403: ${id}'s token does not match the runner's (or the agent is gone/retired); refusing.`);
      throw new Error(`vs restart: could not verify ${id} with the runner: ${e?.message ?? e}`);
    }
    rec = rec?.agent ?? rec;
    if (!rec || String(rec.id ?? "") !== id) throw new Error(`vs restart: 403: the runner does not know ${id}; refusing.`);
    who = { role: String(rec.role ?? "").trim().toLowerCase(), team: { id: rec.team ?? "" }, lane: rec.lane ?? "" };
  }
  const seat = hubLeadSeat({ role: who.role, team: who.team?.id, lane: who.lane }, teams);
  if (!seat) {
    throw new Error(`vs restart: ${id} is a ${who.role || "worker"}; restarting the runtime cuts every agent's turn, so only the owner or the Overlord (hub lead) may. Ask your lead.`);
  }
  return { owner: false, id, team: seat.team.id, lane: seat.lane.id };
}

/**
 * --kill-background kills suites and builds other agents left running, so it needs the owner's per-run OK: only the
 * owner's shell (owner proof, no agent identity) may pass it. The Overlord may restart, but not with it.
 */
export function assertKillBackgroundOwner(env = process.env, hasOwnerProof = ownerProofFromEnv) {
  // R2 L1: trim each var before ||, so a blank VS_AGENT_ID (" ") cannot mask PASEO_AGENT_ID or VS_AGENT_TOKEN.
  const agentShell = ["VS_AGENT_ID", "PASEO_AGENT_ID", "VS_AGENT_TOKEN"].some((k) => String(env[k] ?? "").trim());
  if (agentShell || !hasOwnerProof(env)) {
    throw new Error("vs restart --kill-background: needs the owner's per-run OK; only the owner's shell may pass it (an Overlord may not). Ask the holders' leads to drain instead, or ask the owner to run it.");
  }
}

/** X1b: an owner verb (pair, devices, open, archive --sweep, restart) never runs from an agent shell: an agent must not present the owner's local token. */
export function assertOwnerShell(what, env = process.env) {
  const id = String(env.VS_AGENT_ID ?? "").trim() || String(env.PASEO_AGENT_ID ?? "").trim();
  if (id) throw new Error(`${what} is an owner verb; it never runs from an agent shell (VS_AGENT_ID=${id}). Ask the owner.`);
  if (String(env.VS_AGENT_TOKEN ?? "").trim()) throw new Error(`${what} is an owner verb; it never runs from an agent shell (VS_AGENT_TOKEN is set). Ask the owner.`);
}

/** X1b: the agent identity keys a relaunched runtime must never inherit (mirrors scripts/restart-runtime.mjs AGENT_ENV_KEYS; not imported: the shim ships cli/ + server/ only). */
export const AGENT_ENV_KEYS = ["VS_AGENT_ID", "PASEO_AGENT_ID", "VS_AGENT_TOKEN", "VS_ROLE", "VS_LANE", "VS_TEAM", "VS_ORD", "VS_PROFILE"];
export function stripAgentEnv(env = process.env) {
  const out = { ...env };
  for (const k of AGENT_ENV_KEYS) delete out[k];
  return out;
}

/** One launch arg may not carry a quote or control character: it is joined into a single Win32_Process.Create CommandLine. */
function assertSafeLaunchArg(a) {
  if (/["\p{Cc}]/u.test(String(a))) throw new Error(`vs restart: refusing a launch argument with a quote or control character: ${JSON.stringify(String(a))}`);
}

/**
 * vs restart: start scripts/restart-runtime.mjs detached and return at once. Every agent runs on the runner, so the script
 * must not be in the runner's process tree (the shutdown kills agent trees). On Windows it is created through WMI
 * (Win32_Process.Create: parented to the WMI service, hidden, and it does NOT inherit our env, so the relevant
 * VIBESQUAD_* values are passed as flags); elsewhere a detached child.
 */
/** First line restart-runtime appends to its --log (mirrors scripts/restart-runtime.mjs STARTED_LINE; not imported, see above). */
export const RESTART_STARTED_LINE = "restart-runtime started";
/** Machine-readable guard outcome line emitted by scripts/restart-runtime.mjs after its pre-stop guard phase (mirrors GUARD_OUTCOME_PREFIX). */
export const RESTART_GUARD_PREFIX = "restart-runtime guard: ";
/** Machine-readable lock-wait marker emitted by scripts/restart-runtime.mjs when waiting on sync.lock (mirrors LOCK_WAIT_PREFIX, idea-4011). */
export const RESTART_LOCK_WAIT_PREFIX = "restart-runtime lock-wait: ";
/** Distinct exit code when vs restart started the helper but the pre-stop guard outcome is still pending (idea-4011 M1). */
export const RESTART_PENDING_EXIT_CODE = 75;

function parseRestartGuardOutcome(text) {
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const idx = line.indexOf(RESTART_GUARD_PREFIX);
    if (idx < 0) continue;
    try {
      const parsed = JSON.parse(line.slice(idx + RESTART_GUARD_PREFIX.length));
      if (parsed && typeof parsed === "object" && typeof parsed.ok === "boolean") return parsed;
    } catch { /* ignore partial/garbled line */ }
  }
  return null;
}

/**
 * idea-355: a `vs restart` that could not get the script going leaves a failed restart-<ts>.json, the same file a real run
 * writes, so `vs watch --restart` and the drain guard see it (ok:false, launchFailed) even when nobody saw our stderr
 * (a detached Start-Process). Best effort: returns the file or null.
 */
export function writeRestartLaunchFailure(vsHome, error, extra = {}) {
  const at = new Date().toISOString();
  const file = path.join(vsHome, `restart-${at.replace(/[:.]/g, "-")}.json`);
  const rec = { startedAt: at, finishedAt: at, dryRun: false, ok: false, launchFailed: true, steps: [], cutAgents: [], resumedAgents: [], resumeFailed: [], forced: [], errors: [`launch: ${error}`], cliPid: process.pid, ...extra };
  try { fs.mkdirSync(vsHome, { recursive: true }); fs.writeFileSync(file, JSON.stringify(rec, null, 2)); return file; } catch { return null; }
}

/**
 * idea-355 / S4 M1 / Solid457 M1, L1: wait (up to timeoutMs) for the launched script to start and (when `waitForGuard`
 * is true) report its pre-stop guard outcome. Returns:
 * - `"started"`: script started (and guard passed when `waitForGuard` is true)
 * - `{ status: "refused", reason, message, resultFile }`: pre-stop guard (e.g. D2 drainGuard) refused in the child
 * - `"guard_pending"`: script wrote RESTART_STARTED_LINE and is still alive, but guard outcome did not arrive within timeoutMs
 * - `"exited_before_guard"`: script wrote RESTART_STARTED_LINE and exited before writing a guard outcome
 * - `"exited"`: pid exited without writing RESTART_STARTED_LINE
 * - `"unconfirmed"`: pid is still alive after timeoutMs and never wrote RESTART_STARTED_LINE
 */
export async function confirmRestartStarted(logFile, pid, { timeoutMs, lockWaitMs, waitForGuard = false, alive = (p) => { try { process.kill(p, 0); return true; } catch (e) { return e.code === "EPERM"; } }, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now } = {}) {
  const effectiveTimeoutMs = timeoutMs ?? (waitForGuard ? 30000 : 10000);
  const effectiveLockWaitMs = lockWaitMs ?? (waitForGuard ? 35000 : 0);
  const readLog = () => { try { return fs.readFileSync(logFile, "utf8"); } catch { return ""; } };
  const check = (text) => {
    const guard = parseRestartGuardOutcome(text);
    if (guard) {
      if (guard.ok === true) return "started";
      return { status: "refused", reason: guard.reason ?? "refused", message: guard.message ?? "vs restart: refused", resultFile: guard.resultFile ?? null };
    }
    if (!waitForGuard && text.includes(RESTART_STARTED_LINE)) return "started";
    return null;
  };
  const end = now() + effectiveTimeoutMs;
  const maxEnd = end + Math.max(0, effectiveLockWaitMs);
  for (;;) {
    const text = readLog();
    const res = check(text);
    if (res) return res;
    if (!(Number.isInteger(pid) && pid > 0 && alive(pid))) {
      const after = readLog();
      const afterRes = check(after);
      if (afterRes) return afterRes;
      return waitForGuard && after.includes(RESTART_STARTED_LINE) ? "exited_before_guard" : "exited";
    }
    const deadline = waitForGuard && text.includes(RESTART_LOCK_WAIT_PREFIX) ? maxEnd : end;
    if (now() >= deadline) {
      return waitForGuard && text.includes(RESTART_STARTED_LINE) ? "guard_pending" : "unconfirmed";
    }
    await sleep(250);
  }
}

async function findChildRestartResultFile(vsHome, logFile, { requestId = null, sinceMs = 0 } = {}) {
  let coord;
  try { coord = await import("../server/restart-coord.mjs"); } catch { return null; }
  try {
    const logText = fs.readFileSync(logFile, "utf8");
    const matches = [...logText.matchAll(/^result:\s*(.+)$/gm)];
    const last = matches.at(-1)?.[1]?.trim();
    if (last) {
      const resolved = coord.resolveContainedRestartFile(vsHome, last);
      if (resolved?.file) return resolved.file;
    }
  } catch { /* log unreadable */ }
  try {
    const records = coord.listRestartRecords(vsHome, { max: 10 });
    for (const r of records) {
      if (!r || !r.file || !r.rec || r.rec.launchFailed) continue;
      if (requestId && r.rec.requestId === requestId) return r.file;
      if (!requestId && r.mtimeMs >= sinceMs - 1000) return r.file;
    }
  } catch { /* home unreadable */ }
  return null;
}

/** The owner's log lane for restart-feedback lines: the vibesquad Squad's hub lane (else the first hub lane). */
function ownerHubLane(teams) {
  const order = [...teams].sort((a, b) => (a.id === "vibesquad" ? -1 : b.id === "vibesquad" ? 1 : 0));
  for (const t of order) {
    const hub = (t.lanes ?? []).find((l) => isHubLane(t, l));
    if (hub) return { team: t.id, lane: hub.id };
  }
  return { team: "", lane: "" };
}

/**
 * idea-347: `vs restart request <tip> [--deadline <min>] [--needs <tokens>]` | `vs restart status [--json]` | `vs restart abort
 * [--reason <why>]`. Request and abort are the owner's or the Overlord's (the vs restart gate); status is read-only. The server
 * loop (server/restart-request.mjs) sends the drain asks, collects 'drained restart <tip>', and fires vs restart once.
 */
export async function commandRestartRequest(flags, { identity = null, teams = TEAM_DEFS, env = process.env, hasOwnerProof, verify, now = Date.now, alive, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), ackMs = 15_000 } = {}) {
  const sub = String(flags._[0] ?? "");
  const vsHome = env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad");
  // idea-3893: a broken restart-coord.mjs refuses with the repair steps (as vs restart does), not a raw SyntaxError.
  // A missing named export fails restart-request.mjs but not a namespace import of restart-coord.mjs; its message names the file.
  const rr = await import("../server/restart-request.mjs").catch((e) => (/restart-coord\.mjs/.test(String(e?.message ?? "")) ? Promise.reject(e) : import("../server/restart-coord.mjs")).then(() => { throw e; },
    async (ce) => { process.stderr.write(`${(await import("../scripts/restart-runtime.mjs")).coordLoadRefusal(ce)}\n`); return null; }));
  if (!rr) return 1;
  if (sub === "status") {
    if (flags._.length > 1) throw new Error("usage: vs restart status [--json]");
    const cur = rr.readRestartRequest(vsHome);
    // idea-653: a firing request shows what its vs restart script is doing (waiting for idle, its deadline, who holds it).
    const progress = cur?.state === "firing" ? rr.readRestartProgress(vsHome, cur) : null;
    process.stdout.write((flags.json ? JSON.stringify(progress ? { ...cur, progress } : cur, null, 2) : rr.formatRequestStatus(cur, now(), { progress })) + "\n");
    return 0;
  }
  const caller = await assertRestartCaller(identity, teams, env, { ...(hasOwnerProof ? { hasOwnerProof } : {}), ...(verify ? { verify } : {}) });
  const by = caller?.owner === false ? caller.id : "owner";
  // idea-673: a vs restart script still in its idle wait (a fired request's, or a direct run) is extended or aborted through
  // its control file; the CLI waits (ackMs) for the script to read it, so the reply says what actually happened.
  const scriptControl = async (opts) => {
    const ctl = rr.controlWaitingScript(vsHome, { by, now: now(), ...(alive ? { alive } : {}), ...opts });
    const end = now() + ackMs;
    let ack = rr.controlAcked(vsHome, ctl, alive ? { alive } : {});
    for (let i = 0; !ack.acked && now() < end && i < ackMs / 500; i++) { await sleep(500); ack = rr.controlAcked(vsHome, ctl, alive ? { alive } : {}); }
    return { ctl, ack };
  };
  if (sub === "extend") {
    if (flags._.length !== 2 || !/^\d+$/.test(String(flags._[1]))) throw new Error("usage: vs restart extend <min>");
    const minutes = Number(flags._[1]);
    let req;
    try { req = rr.extendRestartRequest(vsHome, { by, minutes, now: now() }); } catch (e) {
      if (e?.code !== "FIRING" && e?.code !== "NONE") throw e;
      const fired = e.code === "FIRING" ? rr.readRestartRequest(vsHome) : null;
      const { ctl, ack } = await scriptControl({ kind: "extend", minutes, req: fired });
      const p = ack.progress;
      if (ack.confirmed) {
        const deadline = (ack.ack?.pid === ctl.pid && ack.ack?.nonce === ctl.nonce && ack.ack?.waitDeadline)
          || (p?.pid === ctl.pid && p?.control?.nonce === ctl.nonce && p?.waitDeadline)
          || new Date(ctl.extendUntil).toISOString();
        process.stdout.write(`vs restart (pid ${ctl.pid}) now waits for runner idle until ${deadline}${fired ? ` (${fired.id})` : ""}; the drain was refreshed to cover it.\n`);
      } else {
        const phase = p && p.pid === ctl.pid ? p.phase : "exited";
        process.stdout.write(ack.acked
          ? `vs restart (pid ${ctl.pid}) left its idle wait before reading the extend (${phase}); see vs restart status.\n`
          : `extend to ${new Date(ctl.extendUntil).toISOString()} written for vs restart pid ${ctl.pid}; it reads it on its next 2 s poll (vs restart status shows the new wait deadline).\n`);
      }
      return 0;
    }
    process.stdout.write(`${rr.formatRequestStatus(req, now())}\n`);
    return 0;
  }
  if (sub === "abort") {
    if (flags._.length > 1) throw new Error('usage: vs restart abort [--reason "<why>"]');
    let req;
    try { req = rr.abortRestartRequest(vsHome, { by, reason: flags.reason ?? "", now: now() }); } catch (e) {
      if (e?.code !== "FIRING" && e?.code !== "NONE") throw e;
      let res;
      try { res = await scriptControl({ kind: "abort", reason: flags.reason ?? "", req: e.req ?? null }); } catch (e2) { throw e.code === "NONE" ? e : e2; } // no request and no waiting script: the old error
      const p = res.ack.progress;
      if (res.ack.confirmed) {
        process.stdout.write(`vs restart (pid ${res.ctl.pid}) aborted in its idle wait: nothing was stopped${e.req ? `; ${e.req.id} ends as aborted on the server's next tick` : ""}.\n`);
        return 0;
      }
      if (p && p.pid === res.ctl.pid && p.phase !== "waiting") {
        process.stdout.write(`vs restart (pid ${res.ctl.pid}) left its idle wait before reading the abort (${p.phase}); could not confirm cancel; restart may still run (see vs restart status).\n`);
        return 1;
      }
      process.stdout.write(`vs restart (pid ${res.ctl.pid}): could not confirm cancel; restart may still run (abort control written, no acknowledgment received; see vs restart status).\n`);
      return 1;
    }
    process.stdout.write(`${rr.formatRequestStatus(req, now())}\n`);
    return 0;
  }
  if (flags._.length !== 2) throw new Error('usage: vs restart request <tip> [--deadline <min>] [--needs <Live-Needs tokens>] [--team-only] [--window] [--reason "<why>"] [--urgent] [--force-full]');
  if (flags.reason !== undefined && !String(flags.reason).trim()) throw new Error("vs restart request: --reason needs text");
  // idea-3893 (Solid971 M1): restart-request.mjs loading is not enough (it does not import drainGuard). Check the exports the
  // fired restart needs (checkCoord: detectRunnerState + drainGuard, callable) before any request is saved. drainGuard stays
  // required here even though a --server-only run skips it (Solid973 M1): the request loop picks server-only or full at fire
  // time, so a request saved now may still become a full restart that drains.
  {
    const rt = await import("../scripts/restart-runtime.mjs");
    try { await rt.checkCoord({ coord: () => import("../server/restart-coord.mjs") }); } catch (e) {
      process.stderr.write(`${rt.coordLoadRefusal(e)}\n`);
      return 1;
    }
  }
  const where = caller?.owner === false && caller.team ? { team: caller.team, lane: caller.lane } : ownerHubLane(teams);
  const deadlineMin = flags.deadline === undefined ? rr.DEFAULT_DEADLINE_MIN : /^\d+$/.test(String(flags.deadline)) ? Number(flags.deadline) : NaN;
  if (flags.window && env.VS_RESTART_WINDOWS && !rr.parseRestartWindows(env.VS_RESTART_WINDOWS)) process.stderr.write(`vs restart request: warning: VS_RESTART_WINDOWS=${JSON.stringify(String(env.VS_RESTART_WINDOWS).slice(0, 80))} is not a comma list of HH:MM UTC times; using the default windows ${rr.DEFAULT_WINDOWS_UTC.join(", ")}Z\n`);
  const req = rr.createRestartRequest(vsHome, { tip: flags._[1], requestedBy: by, ...where, needs: flags.needs ?? "", deadlineMin, scope: flags.teamOnly ? "team" : "all", window: Boolean(flags.window), urgent: Boolean(flags.urgent), forceFull: Boolean(flags.forceFull), reason: flags.reason ?? "", env, now: now() });
  // Calm Restarts S5 (RC7): all CLI request replies format through rr.formatRequestStatus() so copy never contradicts the state machine.
  process.stdout.write(`${rr.formatRequestStatus(req, now())}\nProgress: vs restart status\n`);
  return 0;
}

/** Walk Linux /proc/<ppid> ancestors so a detached restart child still knows it was launched from a test run even if env was cleaned. */
function hasTestRunnerAncestor(startPid = process.ppid) {
  if (process.platform !== "linux") return false;
  let pid = Number(startPid);
  for (let i = 0; i < 8 && Number.isInteger(pid) && pid > 1; i++) {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
      const argv = raw.split("\0").filter(Boolean);
      if (argv.length >= 2 && /(^|[\\/])node(\.exe)?$/i.test(argv[0])) {
        for (let j = 1; j < argv.length; j++) {
          const a = argv[j];
          if (a === "-e" || a === "--eval" || a === "--") break;
          if (/^--test(=|-|$)/.test(a) || /live-server-guard-preload\.mjs|test[\\/]setup[\\/]hermetic\.mjs/.test(a) || /(^|[\\/])[^\\/]+\.test\.[cm]?[jt]sx?$/.test(a)) {
            return true;
          }
        }
      }
      const status = fs.readFileSync(`/proc/${pid}/status`, "utf8");
      const m = /^PPid:\s*(\d+)/m.exec(status);
      pid = m ? Number(m[1]) : 0;
    } catch { break; }
  }
  return false;
}

export async function commandRestart(flags, { spawnFn = null, identity = null, teams = TEAM_DEFS, env = process.env, hasOwnerProof, verify, confirmStart = spawnFn ? null : (logFile, pid) => confirmRestartStarted(logFile, pid, { waitForGuard: true }) } = {}) {
  if (flags.timeout !== undefined && !/^[1-9]\d{0,6}$/.test(String(flags.timeout))) throw new Error("vs restart: --timeout must be a positive integer (seconds)");
  const caller = flags.dryRun ? null : await assertRestartCaller(identity, teams, env, { ...(hasOwnerProof ? { hasOwnerProof } : {}), ...(verify ? { verify } : {}) });
  if (flags.killBackground && !flags.dryRun) assertKillBackgroundOwner(env, hasOwnerProof ?? ownerProofFromEnv);
  // idea-695: the requester's own held background work (e.g. its vs restart status poll loop) never holds or defers its
  // restart. An agent is always its own requester; the owner (and the server's restart-request fire) may name one.
  if (flags.requester !== undefined && !/^[A-Za-z0-9][\w.-]{0,63}$/.test(String(flags.requester))) throw new Error("vs restart: --requester must be an agent id");
  if (caller?.owner === false && flags.requester !== undefined && flags.requester !== caller.id) throw new Error(`vs restart: --requester is your own id (${caller.id}) when an agent runs it`);
  const requester = caller?.owner === false ? caller.id : flags.requester !== undefined ? String(flags.requester) : null;
  if (flags.requestId !== undefined && !/^[A-Za-z0-9][\w.-]{0,127}$/.test(String(flags.requestId))) throw new Error("vs restart: --request-id must be a request id");
  const requestId = flags.requestId !== undefined ? String(flags.requestId) : null;
  if (flags.expectedCommit !== undefined && !/^[0-9a-f]{7,40}$/i.test(String(flags.expectedCommit))) throw new Error("vs restart: --expected-commit must be a commit sha (7-40 hex chars)");
  const expectedCommit = flags.expectedCommit !== undefined ? String(flags.expectedCommit).trim().toLowerCase() : null;
  const script = path.resolve(import.meta.dirname, "..", "scripts", "restart-runtime.mjs");
  if (!fs.existsSync(script)) throw new Error(`restart script not found: ${script}`);
  // idea-355: a detached launch (e.g. PowerShell Start-Process) may come without a usable cwd or home: say so, never vanish.
  try { process.cwd(); } catch (e) { throw new Error(`vs restart: the working directory is unusable (${e.code || e.message}); run it from an existing folder`); }
  const homeDir = (() => { try { return os.homedir(); } catch { return ""; } })();
  if (!env.VIBESQUAD_HOME && !homeDir) throw new Error("vs restart: no home directory (USERPROFILE/HOME unset) and no VIBESQUAD_HOME: cannot find ~/.vibesquad");
  const vsHome = env.VIBESQUAD_HOME || path.join(homeDir, ".vibesquad");
  // Calm Restarts S4 (RC5): D2 drainGuard is enforced once inside scripts/restart-runtime.mjs under restart-runtime.lock.
  // idea-370: a plain `vs restart` while a server-side request is open (requested/draining/ready) is not blocked, only flagged:
  // the request's drain asks and its single fire are the intended path (vs restart status / vs restart abort).
  if (!flags.dryRun) {
    try {
      const open = (await import("../server/restart-request.mjs")).readRestartRequest(vsHome);
      if (open?.state === "queued" && open.cooldownUntil) {
        process.stderr.write(`vs restart: warning: restart request ${open.id} (tip ${open.tip}) is queued until ${open.cooldownUntil}; this manual restart goes ahead now, and the queued request will still drain and restart again unless you vs restart abort it.\n`);
      } else if (open?.state === "queued") {
        // idea-674: the queued request still fires its own restart at its window unless aborted.
        process.stderr.write(`vs restart: warning: restart request ${open.id} (tip ${open.tip}) is queued for the restart window ${open.windowAt}; this manual restart goes ahead now, and the window will still drain and restart again unless you vs restart abort it.
`);
      } else if (open && ["requested", "draining", "ready"].includes(open.state)) {
        process.stderr.write(`vs restart: warning: restart request ${open.id} (tip ${open.tip}) is ${open.state}; the server will fire its own restart once the leads drain. This manual restart goes ahead anyway; see vs restart status, or vs restart abort first if you did not mean both.
`);
      }
    } catch { /* an unreadable request file never blocks a restart */ }
  }
  const logFile = path.join(vsHome, "logs", `restart-${new Date().toISOString().replace(/[:.]/g, "-")}.log`);
  const args = [script, "--log", logFile];
  if (env.VIBESQUAD_HOME) args.push("--vs-home", vsHome, "--home", path.join(vsHome, "runner"), "--out-dir", vsHome);
  if (env.VIBESQUAD_DESKTOP_CONFIG_DIR?.trim()) args.push("--config-dir", env.VIBESQUAD_DESKTOP_CONFIG_DIR.trim());
  if (env.VIBESQUAD_PORT && /^\d+$/.test(env.VIBESQUAD_PORT)) args.push("--port", env.VIBESQUAD_PORT);
  if (flags.dryRun) args.push("--dry-run");
  if (flags.serverOnly) args.push("--server-only");
  if (flags.noForce) args.push("--no-force");
  if (flags.killBackground) args.push("--kill-background");
  if (flags.timeout) args.push("--wait-timeout", String(flags.timeout));
  if (requester) args.push("--requester", requester);
  if (requestId) args.push("--request-id", requestId);
  if (expectedCommit) args.push("--expected-commit", expectedCommit);
  for (const a of [process.execPath, ...args]) assertSafeLaunchArg(a);
  fs.mkdirSync(path.dirname(logFile), { recursive: true });
  if (flags.dryRun) {
    const r = spawnSync(process.execPath, args, { encoding: "utf8", windowsHide: true });
    process.stdout.write(r.stdout || "");
    if (r.stderr) process.stderr.write(r.stderr);
    return r.status ?? 1;
  }
  // idea-355: every way the detached launch can fail is loud: non-zero exit, a message, a line in the log, and a failed
  // restart-<ts>.json (stderr is invisible when `vs restart` itself was started detached).
  const launchFail = (why) => {
    try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] vs restart: ${why}\n`); } catch { /* the log may be what failed */ }
    const file = writeRestartLaunchFailure(vsHome, why, { log: logFile, ...(requestId ? { requestId } : {}) });
    return new Error(`vs restart: ${why}\nlog: ${logFile}${file ? `\nresult: ${file}` : ""}`);
  };
  // A real launch heads the log (tests inject spawnFn and must not write into the owner's ~/.vibesquad/logs).
  if (!spawnFn) { try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] vs restart (cli pid ${process.pid}, cwd ${process.cwd()}): launching ${script}\n`); } catch (e) { throw launchFail(`cannot write the restart log (${e.code || e.message})`); } }
  const launchedAtMs = Date.now();
  let pid = null;
  if (spawnFn) pid = spawnFn(process.execPath, args);
  else if (process.platform === "win32") {
    const q = (x) => `'${String(x).replace(/'/g, "''")}'`;
    const cmdline = [process.execPath, ...args].map((a) => `"${a}"`).join(" ");
    const ps = `$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ShowWindow=[uint16]0}; $r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{CommandLine=${q(cmdline)}; ProcessStartupInformation=$si}; if ($r.ReturnValue -ne 0) { exit 1 }; $r.ProcessId`;
    const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { encoding: "utf8", windowsHide: true, timeout: 60000 });
    if (r.status !== 0) throw launchFail(`could not launch the restart script detached: ${(r.error?.message || r.stderr || r.stdout || `powershell exit ${r.status}`).trim()}`);
    pid = Number(String(r.stdout).trim());
  } else {
    // X1b: the relaunched server/runner must never inherit this shell's agent identity (VS_AGENT_ID / PASEO_AGENT_ID /
    // VS_AGENT_TOKEN), or the new server would call the runner as that agent. (WMI above never inherits our env.)
    // Propagate VS_TEST_RUN=1 when launched under a test runner ancestor so a detached grandchild with a cleaned env still refuses unit ops.
    try {
      const childEnv = stripAgentEnv(env);
      if (childEnv.VS_TEST_RUN !== "1" && hasTestRunnerAncestor()) childEnv.VS_TEST_RUN = "1";
      const child = spawn(process.execPath, args, { detached: true, stdio: "ignore", env: childEnv });
      child.on("error", () => { /* surfaced below: no pid, or it never writes the started line */ });
      child.unref();
      pid = child.pid;
    } catch (e) { throw launchFail(`could not launch the restart script detached: ${e.message}`); }
  }
  if (!Number.isInteger(pid) || pid <= 0) throw launchFail(`the detached launch returned no pid (${JSON.stringify(pid)})`);
  if (confirmStart) {
    const st = await confirmStart(logFile, pid);
    if (st && typeof st === "object" && st.status === "refused") {
      const parts = [st.message || "vs restart: refused", `log: ${logFile}`];
      if (st.resultFile) parts.push(`result: ${st.resultFile}`);
      throw new Error(parts.join("\n"));
    }
    if (st === "exited_before_guard") {
      const childResult = await findChildRestartResultFile(vsHome, logFile, { requestId, sinceMs: launchedAtMs });
      if (childResult) {
        throw new Error(`vs restart: restart script pid ${pid} exited before guard result\nlog: ${logFile}\nresult: ${childResult}`);
      }
      throw launchFail(`restart script pid ${pid} exited before guard result`);
    }
    if (st === "exited") throw launchFail(`restart script pid ${pid} exited without starting (it never wrote "${RESTART_STARTED_LINE}" to the log)`);
    if (st === "guard_pending") {
      if (requestId) {
        process.stdout.write(`vs restart: still pending: ${requestId}, check vs restart status (pid ${pid} started, pre-stop guard outcome has not been logged yet).\nlog: ${logFile}\nresult: ${vsHome}/restart-<ts>.json\n`);
      } else {
        process.stdout.write(`vs restart: still pending: pid ${pid} (pre-stop guard outcome has not been logged yet). Check ${path.join(vsHome, "vs-restart-progress.json")}, the log below, or whether pid ${pid} is still running.\nlog: ${logFile}\nresult: ${vsHome}/restart-<ts>.json\n`);
      }
      return RESTART_PENDING_EXIT_CODE;
    }
    if (st !== "started") process.stdout.write(`vs restart: pid ${pid} is alive but has not logged its start yet; check the log below.\n`);
  }
  const modeNote = flags.serverOnly
    ? "requested --server-only (zero-drain server bounce when eligible; refused if server-only is not possible)"
    : "it waits for the runner to go idle (no open turns, no background work), then restarts runner + server. If background work outlasts the wait it defers instead (exit 4, nothing stopped)";
  process.stdout.write(`restart launched (pid ${pid}); ${modeNote}.
log: ${logFile}
result: ${vsHome}/restart-<ts>.json (also check: vs restart --dry-run)
`);
  return 0;
}

function versionProject(ctx, flags) {
  const team = ctx.identity.team;
  return flags.project ?? (team ? findTeamDef(team)?.id ?? team : teamByPath(ctx.cwd)?.id)
    ?? path.basename(resolveMainCheckout(ctx.cwd));
}

const reviewRefs = value => value?.split(",").map(ref => ref.trim());

function pruneOptions(flags, usage) {
  const keepUnprotected = flags.keep === undefined ? undefined : Number(flags.keep);
  if (flags._.length !== 1 || (flags.keep !== undefined && (!/^\d+$/.test(flags.keep) || !Number.isSafeInteger(keepUnprotected)))) {
    usage("prune [--keep <N>] [--apply]");
  }
  return { keepUnprotected, apply: Boolean(flags.apply) };
}

async function commandEvidence(flags) {
  const [action, id, ref] = flags._;
  const ctx = createContext();
  const project = versionProject(ctx, flags);
  const base = "/__vibesquad/evidence";
  const post = (route, data) => postToVsServer(ctx, base + route, { project, ...data });
  const usage = args => { throw new Error(`usage: vs evidence ${args} [--project <p>] [--json]`); };
  if (flags.apply && (action !== "prune" || flags.dryRun)) usage("prune [--keep <N>] [--apply]");
  const fields = { kind: flags.kind, domain: flags.domain, objectRef: flags.object, versionId: flags.version,
    promiseRef: flags.promise, fidelity: flags.fidelity };
  let result;
  switch (action) {
    case "register": {
      if (!flags.kind || id) usage("register --kind <capture|recording|playable|repro>");
      const draftSampleCap = flags.draftCap === undefined ? undefined : Number(flags.draftCap);
      if (draftSampleCap !== undefined && (!Number.isSafeInteger(draftSampleCap) || draftSampleCap <= 0)) usage("register --kind <k> --draft-cap <n>");
      const dualBuildAuth = flags.alternativeMode === "dual-build" ? {
        authorizedBy: "owner", experiential: flags.dualExperiential, highReversalCost: flags.dualHighReversal,
        incrementalCostRatio: flags.dualCostRatio?.trim() ? Number(flags.dualCostRatio) : undefined,
        overrideReason: flags.dualOverrideReason,
      } : undefined;
      result = await post("", { ...fields, uri: flags.uri, summary: flags.summary, contextRef: flags.context,
        draftSampleCap, artBudgetId: flags.artBudget, allowDomainMismatch: flags.allowDomainMismatch,
        alternativeMode: flags.alternativeMode, dualBuildAuth });
      break;
    }
    case "list": {
      if (id) usage("list");
      const query = new URLSearchParams({ project });
      for (const [key, value] of Object.entries({ ...fields, status: flags.status, protectedOnly: flags.protected })) {
        if (value !== undefined) query.set(key, String(value));
      }
      result = await getFromVsServer(ctx, base + "?" + query);
      break;
    }
    case "protect":
    case "unprotect":
      if (!id || !ref || flags._.length !== 3) usage(action + " <evd_id> <ref>");
      result = await post(`/${encodeURIComponent(id)}/${action}`, { ref });
      break;
    case "prune":
      result = await post("/prune", pruneOptions(flags, usage));
      break;
    default:
      usage("<register|list|protect|unprotect|prune>");
  }
  process.stdout.write((flags.json ? JSON.stringify(result) : formatEvidenceResult(result)) + "\n");
  return 0;
}

function formatEvidenceResult(result) {
  if (result.pruned) return formatVersionResult(result);
  const records = Array.isArray(result.evidence) ? result.evidence : [result.evidence];
  return records.map(e => [e.evidenceId, e.kind, e.objectRef, e.versionId, e.fidelity, e.status, ...e.protectedBy,
    e.summary, e.uri].filter(Boolean).join("  ")).join("\n") || "No evidence";
}

async function commandJudgment(flags) {
  const [action, id, positionalScope] = flags._;
  const ctx = createContext();
  const project = versionProject(ctx, flags);
  const base = "/__vibesquad/judgments";
  const post = (route, data = {}) => postToVsServer(ctx, base + route, { project, ...data });
  const usage = args => { throw new Error(`usage: vs judgment ${args} [--project <p>] [--json]`); };
  const objectRef = flags.object;
  const versionId = flags.version;
  const query = new URLSearchParams({ project });
  let result;
  switch (action) {
    case "record":
      if (!objectRef || !versionId || !flags.kind || flags._.length !== 1) {
        usage("record --object <ref> --version <pv_id> --kind keep|prefer|protect|reject [--note <text>] [--preferred-over <pv1,pv2>] [--evidence <ref1,ref2>] [--context <ref>]");
      }
      result = await post("", {
        objectRef, versionId, kind: flags.kind, note: flags.note,
        preferredOver: reviewRefs(flags.preferredOver), contextRef: flags.context,
        evidenceRefs: reviewRefs(flags.evidence)?.map(ref => ref.startsWith("evd_") ? "evidence:" + ref : ref),
      });
      break;
    case "list":
      if (flags._.length !== 1) usage("list [--object <ref>] [--version <pv_id>] [--kind <k>] [--status <s>]");
      for (const [key, value] of Object.entries({ objectRef, versionId, kind: flags.kind, status: flags.status })) {
        if (value !== undefined) query.set(key, value);
      }
      result = await getFromVsServer(ctx, base + "?" + query);
      break;
    case "summary":
      if (!(objectRef ?? id) || flags._.length !== (objectRef ? 1 : 2)) usage("summary --object <ref>");
      query.set("objectRef", objectRef ?? id);
      result = await getFromVsServer(ctx, base + "/summary?" + query);
      break;
    case "revoke":
      if (!id || flags._.length !== 2) usage("revoke <judgmentId>");
      result = await post(`/${encodeURIComponent(id)}/revoke`);
      break;
    case "scope": {
      const scope = flags.scope ?? positionalScope;
      if (!id || !["local", "broad"].includes(scope) || flags._.length !== (flags.scope ? 2 : 3)) usage("scope <judgmentId> <local|broad>");
      result = await post(`/${encodeURIComponent(id)}/scope`, { scope });
      break;
    }
    default:
      usage("<record|list|summary|revoke|scope>");
  }
  process.stdout.write((flags.json ? JSON.stringify(result) : formatJudgmentResult(result)) + "\n");
  return 0;
}

function formatJudgmentResult({ judgment, judgments, active }) {
  const row = j => [j.judgmentId, j.objectRef, j.versionId, j.kind, j.scope, j.status, j.note].filter(Boolean).join("  ");
  if (judgment) return row(judgment);
  const rows = judgments ?? Object.values(active).filter(Boolean);
  return rows.length ? rows.map(row).join("\n") : active ? "No active judgments" : "No judgments";
}

async function commandVersion(flags) {
  const [action, id, positionalRef] = flags._;
  const ctx = createContext();
  const project = versionProject(ctx, flags);
  const base = "/__vibesquad/versions";
  const post = (route, data = {}) => postToVsServer(ctx, base + route, { project, ...data });
  const usage = (args) => { throw new Error(`usage: vs version ${args} [--project <p>] [--json]`); };
  if (flags.apply && (action !== "prune" || flags.dryRun)) usage("prune [--keep <N>] [--apply]");
  let result;
  switch (action) {
    case "list":
    case "session":
      if (id) usage(action);
      result = await getFromVsServer(ctx, base + (action === "session" ? "/session" : "") + "?project=" + encodeURIComponent(project));
      break;
    case "register":
      if (!flags.commit || id) usage("register --commit <sha> [--branch <b>] [--label <l>] [--kind worktree|artifact|ref] [--path <path>] [--launch-script <s>] [--id <versionId>]");
      result = await post("", {
        commit: flags.commit, branch: flags.branch, label: flags.label, kind: flags.kind,
        runnablePath: flags.path, launchScript: flags.launchScript, versionId: flags.id,
      });
      break;
    case "pin":
    case "played":
      if (!id || positionalRef) usage(action + " <versionId>");
      result = await post("/session/" + action, { versionId: id });
      break;
    case "position":
    case "park": {
      if (id || (action !== "park" && flags.extraVersions !== undefined)) usage(action);
      const position = { objectRef: flags.object, evidenceId: flags.evidence, promiseRef: flags.promise,
        cursor: flags.cursor, note: flags.note };
      result = await post("/session/" + action, {
        reviewPosition: Object.values(position).some(value => value !== undefined) ? position : undefined,
        contextRefs: reviewRefs(flags.context), extraVersionIds: reviewRefs(flags.extraVersions),
      });
      break;
    }
    case "resume":
    case "unpin":
      if (id) usage(action);
      result = await post("/session/" + action);
      break;
    case "protect":
    case "unprotect": {
      const refs = [...flags._.slice(2), ...flags.ref];
      if (!id || refs.length !== 1 || !refs[0]) usage(action + " <versionId> --ref <ref>");
      result = await post(`/${encodeURIComponent(id)}/${action}`, { ref: refs[0] });
      break;
    }
    case "prune":
      result = await post("/prune", pruneOptions(flags, usage));
      break;
    case "preview": {
      // TS2: build + serve a branch on its own port; local (no server route): the live runtime is never touched.
      if (!id || positionalRef) usage("preview <branch> [--stop|--refresh|--status|--hit <text> [--repro-json <argv-json>]|--verify|--fixed <card-id>]");
      const bp = await import("../server/branch-preview.mjs");
      const ph = await import("../server/preview-hits.mjs");
      const repoRoot = resolveMainCheckout(ctx.cwd);
      const previewLane = (flags.lane ?? ctx.env?.VS_LANE ?? (ctx.identity?.lane && ctx.identity.lane !== UNASSIGNED_LANE ? ctx.identity.lane : undefined)) || undefined;
      let line;
      if (flags.stop) { result = await bp.stopPreview({ project, ref: id, repoRoot }); line = result.stopped ? `stopped (port ${result.port} freed)` : "no preview running for that branch"; }
      else if (flags.status) { result = bp.previewStatus({ project, ref: id }); line = result ? `pinned ${result.pinnedSha.slice(0, 8)}  tip ${(result.tipSha ?? "?").slice(0, 8)}  ${result.behind ?? "?"} commits behind, ${result.resolved} hits resolved${result.running ? "" : "  (not running)"}` : "no preview for that branch"; }
      else if (flags.hit !== undefined) {
        let repro = null;
        if (flags.reproJson !== undefined) { try { repro = JSON.parse(flags.reproJson); } catch { throw new Error("--repro-json must be a JSON array of strings"); } }
        const pv = bp.readPreview(project, id);
        if (!pv) throw new Error("no preview for that branch: start it first (vs version preview <branch>)");
        result = await ph.addHit({ project, ref: id, sha: pv.pinnedSha, text: flags.hit, repro, ...(previewLane ? { lane: previewLane } : {}) });
        line = `hit ${result.id} at ${result.sha.slice(0, 8)} (${result.status})`;
      } else if (flags.fixed !== undefined) {
        // The fix is the branch tip. The Try page then says which mark the next build fixes.
        const card = String(flags.fixed).replace(/^(?:card:|#)/, "");
        const hits = ph.listHits(project, { ref: id }).filter((h) => h.status === "open" && h.meta?.reportId === card);
        if (!hits.length) throw new Error(`no open mark for card ${card} on ${id}`);
        const tip = execFileSync("git", ["rev-parse", "--verify", `refs/heads/${bp.checkRef(id)}^{commit}`], { cwd: repoRoot, encoding: "utf8" }).trim();
        if (hits.some((h) => h.sha === tip)) throw new Error("the branch has no commit newer than the build the mark was made on: commit the fix first");
        result = [];
        for (const h of hits) result.push(await ph.resolveHit({ project, id: h.id, resolvedSha: tip, ...(previewLane ? { lane: previewLane } : {}) }));
        line = `card ${card} fixed at ${tip.slice(0, 8)}: the owner's Try page now offers the newer build`;
      } else if (flags.verify) {
        const buildRevision = flags.buildRevision !== undefined ? parseNonNegInt(flags.buildRevision, "--build-revision") : undefined;
        result = await ph.verifyOpenHits({
          project,
          ref: id,
          repoRoot,
          ...(previewLane ? { lane: previewLane } : {}),
          ...(buildRevision !== undefined ? { buildRevision } : {}),
        });
        line = result.map((r) => `${r.id} ${r.status}${r.lastVerify?.timedOut ? " (timeout)" : ""}`).join("\n") || "no open hits";
      }
      else { result = await bp.startPreview({ project, ref: id, repoRoot, refresh: !!flags.refresh, createdBy: ctx.identity?.agentId ?? null }); line = `${result.url}  pinned ${result.sha.slice(0, 8)}  ${result.versionId}${result.reused ? "  (already running)" : ""}`; }
      process.stdout.write((flags.json ? JSON.stringify(result) : line) + "\n");
      return 0;
    }
    default:
      usage("<register|list|session|pin|unpin|played|position|park|resume|protect|unprotect|prune|preview>");
  }
  process.stdout.write((flags.json ? JSON.stringify(result) : formatVersionResult(result)) + "\n");
  return 0;
}

function formatVersionResult({ project, versions, version, session, applied, pruned, keptProtected }) {
  const row = v => [v.versionId, v.commit, v.kind, v.status, v.label, ...v.protectedBy].filter(Boolean).join("  ");
  if (version) return row(version);
  if (pruned) return `${project}  ${applied ? "pruned" : "would prune"} ${pruned.length}  protected ${keptProtected.length}\n${pruned.join("\n")}`.trimEnd();
  const summary = `${project}  pinned ${session.pinnedVersionId ?? "none"}  last played ${session.lastPlayedVersionId ?? "none"}  incoming ${session.incomingVersionIds.join(", ") || "none"}`;
  const position = session.reviewPosition;
  const review = [session.parked?.active && "parked", position?.objectRef, position?.evidenceId, position?.promiseRef,
    position?.cursor, position?.note, ...(session.contextRefs ?? [])].filter(Boolean).join("  ");
  return [summary, review, ...(versions ?? []).map(row)].filter(Boolean).join("\n");
}

function modeLabel(configured, effective) {
  return configured === effective ? configured : `${configured} (effective: ${effective})`;
}

export async function commandProvider(flags, ctx = createContext(), out = (s) => process.stdout.write(s)) {
  const [action = "list", rawId, rawMode] = flags._;
  if (action === "budget" || action === "reconcile") {
    const reconcile = action === "reconcile";
    const [pool, amount] = flags._.slice(reconcile ? 1 : 2);
    if ((!reconcile && flags._[1] !== "set") || flags._.length !== (reconcile ? 3 : 4) || flags.ref?.length || flags.alt?.length
      || Object.keys(flags).some(k => !["_", "ref", "alt", "json"].includes(k))
      || !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(amount) || !Number.isFinite(Number(amount)))
      throw new Error(reconcile ? "usage: vs provider reconcile <pool> <additional-usd>" : "usage: vs provider budget set <pool> <usd>");
    if (reconcile) {
      const result = await postToVsServer(ctx, "/__vibesquad/providers/reconcile", { pool, usd: Number(amount) });
      out((flags.json ? JSON.stringify(result) : pool + " " + result.month + " UTC spend USD " + result.spentUsd) + "\n");
      return 0;
    }
    const result = await postToVsServer(ctx, "/__vibesquad/providers/budget", { pool, usdMonth: Number(amount) });
    out((flags.json ? JSON.stringify(result) : pool + " monthly budget USD " + result.budgets[pool].usdMonth) + "\n");
    return 0;
  }
  const id = String(rawId ?? "").trim().toLowerCase();
  const mode = action === "disable" ? "off" : action === "enable" ? "active" : rawMode;
  const list = action === "list";
  if (!["list", "mode", "disable", "enable"].includes(action)
    || flags._.length > (action === "mode" ? 3 : 2) || (!list && !id)) {
    throw new Error("usage: vs provider list [<id>] | mode <id> <active|manual-only|off> | disable <id> | enable <id>");
  }
  if (!list && !["active", "manual-only", "off"].includes(mode)) {
    throw new Error("routing mode must be active, manual-only or off");
  }
  const route = "/__vibesquad/providers/modes";
  if (action === "mode" && !providerModeKey(id)) {
    const row = modeRow(id);
    if (row) {
      const { providers } = await postToVsServer(ctx, route, { target: "model", id: row.id, mode });
      const model = providers.find(p => p.id === (row.pool ?? row.provider))?.models.find(m => m.id === row.id);
      out(`${row.id}: ${modeLabel(model.configuredMode, model.effectiveMode)}\n`);
      return 0;
    }
  }
  const key = providerModeKey(id) || id;
  const state = list
    ? await getFromVsServer(ctx, route).catch(err => {
      if (!err?.unreachable) throw err;
      return providerModesView();
    })
    : await postToVsServer(ctx, route, { target: "provider", id: key, mode });
  const providers = id ? state.providers.filter(p => p.id === key) : state.providers;
  if (!providers.length) throw new Error(`unknown provider or route pool "${id}". See vs provider list`);
  for (const provider of providers) {
    out(`${provider.id}: ${modeLabel(provider.mode, provider.effectiveMode)}\n`);
    if (!list) continue;
    for (const model of provider.models) {
      if (id || Object.hasOwn(state.modelModes, model.id)) {
        out(`  ${model.id}: ${modeLabel(model.configuredMode, model.effectiveMode)}\n`);
      }
    }
  }
  return 0;
}

function formatPoolWindows(windows) {
  if (!windows?.length) return "(none)";
  return windows.map((w) => `${w.window} ${w.usedPct}%`).join(", ");
}

async function refreshPoolUsage({ pool, home = BASE_DIR, runAgy } = {}) {
  if (!runAgy) {
    try {
      const { RunnerClient } = await import("../server/backend/runner-client.mjs");
      const client = new RunnerClient({ home: path.join(home, "runner") });
      await client.request("POST", "/usage/refresh", pool ? { pool } : {});
      return;
    } catch (err) {
      if (err?.code !== "RUNNER_DOWN") throw err;
    }
  }
  const store = new LimitStore(path.join(home, "runner", "limits.jsonl"));
  const matching = usageTableProviders.filter(([provider, usageProvider]) => {
    if (!pool) return true;
    const pools = new Set([provider, ...Object.values(usageProvider?.usageTable?.pools ?? {}).map((k) => poolOfKey(String(k).toLowerCase()) || k)]);
    return pools.has(pool);
  });
  for (const [, usageProvider] of matching) {
    const poll = createAgyUsagePoller({ store, usageProvider, ...(runAgy ? { run: runAgy } : {}) });
    await poll(null, { force: true });
  }
}

export async function commandCap(flags, deps = {}) {
  const sub = String(flags._[0] ?? "list").toLowerCase();

  if (sub === "list" || sub === "ls") {
    const doc = readCappedProviders();
    // idea-1713/1660: live quota-window caps are not manual caps; list them separately and read-only.
    let quota = [];
    try { quota = quotaWindowCaps(liveQuotaUsage()); } catch { quota = []; }
    // cap-alias-pools: the other keys each cap also stops (registry cap kin: qwen <-> opencode-qwen, deepseek <-> opencode).
    const sameCap = {};
    for (const key of Object.keys(doc.capped)) {
      const fam = normalizeProviderFamily(key);
      const kin = capKin(fam).filter((k) => k !== fam);
      if (kin.length) sameCap[key] = kin;
    }
    if (flags.json) {
      process.stdout.write(JSON.stringify({ ...doc, quota, sameCap }, null, 2) + "\n");
      return 0;
    }
    const entries = Object.entries(doc.capped);
    if (!entries.length && !quota.length) {
      process.stdout.write("(no capped providers)\n");
      return 0;
    }
    for (const [provider, info] of entries) {
      const kin = sameCap[provider] ? ` [same cap as ${sameCap[provider].join(", ")}]` : "";
      process.stdout.write(`${provider}: ${info?.reason ?? ""} (${info?.updatedAt ?? ""})${kin}\n`);
    }
    for (const q of quota) {
      process.stdout.write(`${q.family}: quota cap, ${q.summary} [quota, read-only; lifts at reset, not clearable]\n`);
    }
    return 0;
  }

  if (sub === "add" || sub === "set") {
    const provider = String(flags._[1] ?? "").trim().toLowerCase();
    if (!provider) throw new Error("cap add needs a provider: vs cap add <provider>");
    setProviderCapped(provider, true, {
      reason: "cli cap",
      cappedProvidersPath: cappedProvidersFile(),
      normalizeKey: false,
    });
    process.stdout.write(`capped ${provider}\n`);
    return 0;
  }

  // R10: `off` = clear (the agy-claude kill switch reads `vs cap add agy-claude` / `vs cap off agy-claude`).
  if (sub === "clear" || sub === "off") {
    const provider = String(flags._[1] ?? "").trim().toLowerCase();
    if (!provider) throw new Error("cap clear needs a provider: vs cap clear <provider>");
    setProviderCapped(provider, false, {
      cappedProvidersPath: cappedProvidersFile(),
      normalizeKey: false,
    });
    process.stdout.write(`cleared ${provider}\n`);
    return 0;
  }

  if (sub === "refresh") {
    const rawPool = flags._[1] ? String(flags._[1]).trim() : "";
    const targetPool = rawPool ? (normalizeProviderFamily(rawPool) || rawPool.toLowerCase()) : "";
    const supportedPools = [];
    for (const [provider, usageProvider] of usageTableProviders) {
      const pools = [provider, ...Object.values(usageProvider?.usageTable?.pools ?? {}).map((k) => poolOfKey(String(k).toLowerCase()) || k)];
      for (const p of pools) if (!supportedPools.includes(p)) supportedPools.push(p);
    }
    if (targetPool && !supportedPools.includes(targetPool)) {
      throw new Error(`no usage poller for pool "${rawPool}". Supported: ${supportedPools.join(", ")}`);
    }
    const home = deps.home ?? BASE_DIR;
    const beforeUsage = liveQuotaUsage({ home });
    const beforeCaps = new Set(quotaWindowCaps(beforeUsage).map((c) => c.family));
    await (deps.refresh ?? refreshPoolUsage)({ pool: targetPool || undefined, home, runAgy: deps.runAgy });
    const afterUsage = liveQuotaUsage({ home });
    const afterCaps = new Set(quotaWindowCaps(afterUsage).map((c) => c.family));
    const manual = readLiveCapDoc({ cappedProvidersPath: path.join(home, "capped-providers.json") }).capped ?? {};
    const pools = targetPool ? [targetPool] : supportedPools;
    const rows = pools.map((pool) => {
      const before = beforeUsage.find((u) => u.id === pool)?.windows ?? [];
      const after = afterUsage.find((u) => u.id === pool)?.windows ?? [];
      return {
        pool,
        before,
        after,
        wasCapped: beforeCaps.has(pool),
        isCapped: afterCaps.has(pool),
        manualCap: !!manual[pool],
      };
    });
    if (flags.json) {
      process.stdout.write(JSON.stringify({ ok: true, pools: rows }, null, 2) + "\n");
      return 0;
    }
    for (const r of rows) {
      const tags = [];
      if (r.wasCapped && !r.isCapped) tags.push("uncapped");
      else if (r.isCapped) tags.push("capped");
      if (r.manualCap) tags.push("manual cap still active");
      const suffix = tags.length ? ` [${tags.join("; ")}]` : "";
      process.stdout.write(`${r.pool}: ${formatPoolWindows(r.before)} -> ${formatPoolWindows(r.after)}${suffix}\n`);
    }
    return 0;
  }

  throw new Error(`unknown cap subcommand "${sub}". Use: vs cap list | add | clear (off) | refresh [<pool>]`);
}

export function defaultBaseRef(repoRoot, opts) {
  return resolveWorktreeBase(repoRoot, opts).baseRef;
}

function scratchCreatorCwds(agents) {
  return new Map(agents.map(a => [a.id, a.cwd ?? a.config?.cwd]));
}

function commandWorktree(flags) {
  const sub = String(flags._[0] ?? "root").toLowerCase();
  // Main checkout of the caller's cwd (so a worktree-pinned script still targets the real repo); outside a
  // repo, fall back to the main checkout of this script.
  const scriptRoot = path.resolve(import.meta.dirname, "..");
  const cwdRoot = resolveMainCheckout(process.cwd());
  const cwdIsRepo = spawnSync("git", ["rev-parse", "--git-common-dir"], { cwd: process.cwd(), encoding: "utf8" }).status === 0;
  const repoRoot = cwdIsRepo ? cwdRoot : resolveMainCheckout(scriptRoot);
  const apply = Boolean(flags.apply);

  if (sub === "help" || sub === "-h") {
    process.stdout.write(
      "Usage:\n" +
      "  vs worktree create <unit> [<base-ref> | --base <ref>] [--branch <name>] [--orphan] [--full] [--json]\n" +
      "  vs worktree sweep [--apply] [--here] [--keeps [--json]]\n" +
      "  vs worktree retention [--apply] [--days N] [--summary] [--here]\n" +
      "  vs worktree restore <unit> [--repo <path>]\n" +
      "  vs worktree cleanup-projects [--apply]\n" +
      "  vs worktree root\n",
    );
    return 0;
  }

  if (sub === "create" || sub === "add") {
    const allowedCreateFlags = new Set(["_", "base", "branch", "full", "json", "orphan", "ref", "alt"]);
    for (const [k, v] of Object.entries(flags)) {
      if (!allowedCreateFlags.has(k) || ((k === "ref" || k === "alt") && Array.isArray(v) && v.length > 0)) {
        const cliFlag = "--" + k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
        throw new Error(`unknown option "${cliFlag}" for worktree create. Usage: vs worktree create <unit> [<base-ref> | --base <ref>] [--branch <name>] [--orphan] [--full] [--json]`);
      }
    }
    const posUnit = flags._[1]?.trim();
    const hasFlagBranch = Object.hasOwn(flags, "branch");
    const flagBranch = hasFlagBranch ? String(flags.branch ?? "").trim() : "";
    if (hasFlagBranch && !flagBranch) {
      throw new Error("worktree create: --branch requires a non-empty branch name");
    }
    const branch = flagBranch || posUnit || "";
    if (!branch) {
      throw new Error("worktree create needs a branch: vs worktree create <unit> [<base-ref> | --base <ref>] [--branch <name>] [--orphan] [--full] [--json]");
    }
    const unexpectedOption = [posUnit, branch].find((value) => value?.startsWith("-"));
    if (unexpectedOption) {
      throw new Error(`unknown option "${unexpectedOption}" for worktree create. Usage: vs worktree create <unit> [<base-ref> | --base <ref>] [--branch <name>] [--orphan] [--full] [--json]`);
    }
    const posBase = flags._[2] !== undefined ? String(flags._[2]).trim() : "";
    if (flags._[2] !== undefined && !posBase) {
      throw new Error("worktree create: base ref cannot be empty");
    }
    if (posBase.startsWith("-")) {
      throw new Error(`unknown option "${posBase}" for worktree create. Usage: vs worktree create <unit> [<base-ref> | --base <ref>] [--branch <name>] [--orphan] [--full] [--json]`);
    }
    if (flags._.length > 3) {
      throw new Error(
        `unexpected extra argument(s) for worktree create: ${flags._.slice(3).join(" ")}. Usage: vs worktree create <unit> [<base-ref> | --base <ref>] [--branch <name>] [--orphan] [--full] [--json]`,
      );
    }
    const hasFlagBase = Object.hasOwn(flags, "base");
    const flagBase = hasFlagBase ? String(flags.base ?? "").trim() : "";
    if (hasFlagBase && !flagBase) {
      throw new Error("worktree create: --base requires a non-empty ref");
    }
    if (posBase && flagBase) {
      throw new Error(`worktree create: pass either positional <base-ref> (${posBase}) or --base (${flagBase}), not both`);
    }
    // idea-1376 + idea-3000: base new units on origin/<default> after a bounded fetch, or an explicit <base-ref> / --base <ref>.
    // idea-3483 + idea-3526: omit heavy root review/media dirs by default via per-worktree sparse checkout; --full opts out.
    // idea-561: --orphan creates an unborn branch (also auto-selected when the repo has no commits yet).
    const explicitBase = flagBase || posBase;
    if (flags.orphan && explicitBase) {
      throw new Error("worktree create: cannot pass both --orphan and a base ref");
    }
    const res = createManagedWorktree(repoRoot, branch, {
      ...(flagBranch && posUnit !== undefined ? { unit: posUnit } : {}),
      ...(explicitBase ? { baseRef: explicitBase } : {}),
      ...(flags.orphan ? { orphan: true } : {}),
      ...(flags.full ? { full: true } : {}),
      warn: (line) => process.stderr.write(`${String(line).replace(/[\r\n]+/g, " ").trim()}\n`),
    });
    if (flags.json) {
      process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    } else {
      process.stdout.write(res.path + "\n");
    }
    return 0;
  }

  if (sub === "sweep") {
    if (apply) assertOwnerShell("vs worktree sweep --apply");
    if (apply && flags.keeps) throw new Error("worktree sweep: --keeps is a read-only report; drop --apply");
    // W1 (PLAN_DISK_LIFECYCLE_1121): every repo with worktrees in the sanctuary, each against its own default branch
    // (--here: only the cwd's repo). Merged = ancestor | git cherry | tree match; untracked build output is not dirt.
    // Branch refs are never deleted. --apply needs the agent roster for the live-cwd guard: unreadable roster, nothing removed.
    let liveCwds = null;
    let liveIds = null;
    let wtLiveCwds = null;
    let holdCwds = null;
    let creatorCwds = null;
    let roster = [];
    try {
      const agents = listRunnerAgentsSync();
      roster = agents;
      // [] also means "runner logs unreadable" (the fold returns [] then): treat it as unknown, so --apply removes nothing.
      if (agents.length) {
        liveCwds = liveAgentCwds(agents);
        liveIds = sweepLiveAgentIds(agents);
        // idea-3484 + idea-3793: worktrees honour the sweep rule (a worker idle past VS_SWEEP_IDLE_WORKER_HOURS does not hold); scratch cwd holds keep the full liveCwds set, while scratch holder IDs use sweepLiveAgentIds.
        wtLiveCwds = sweepLiveAgentCwds(agents);
        creatorCwds = scratchCreatorCwds(agents);
        holdCwds = holdAgentCwds(agents); // idea-1043: + agents archived < 24h, for worktrees with no commit of their own
      }
    } catch {}
    const here = path.resolve(repoRoot).toLowerCase();
    // idea-1059: progress on stderr (stdout stays the JSON report), so a long sweep shows where it is; --quiet silences it.
    const t0 = Date.now();
    const secs = (ms) => `${(ms / 1000).toFixed(1)}s`;
    const progress = flags.quiet
      ? null
      : (ev) => {
          if (ev.type === "start") process.stderr.write(`sweep ${path.basename(ev.repoRoot)} [${secs(Date.now() - t0)}]\n`);
          else if (ev.type === "repo") process.stderr.write(`  ${ev.worktrees} worktree(s) vs ${ev.defaultBranch ?? "?"}\n`);
          else if (ev.type === "result" && (ev.action !== "kept" || ev.ms >= 2000 || ev.reason === "step-timeout"))
            process.stderr.write(`  ${ev.index}/${ev.total} ${ev.branch ?? path.basename(ev.path)}: ${ev.action}${ev.reason ? ` (${ev.reason})` : ""} ${secs(ev.ms)}\n`);
        };
    const stepTimeoutMs = flags.stepTimeout === undefined ? undefined : Number(flags.stepTimeout) * 1000;
    if (stepTimeoutMs !== undefined && !(stepTimeoutMs > 0)) throw new Error("--step-timeout must be a number of seconds > 0");
    // idea-2040: managed scratch is judged in the same pass under the same lock (forge dirs); remote records that pass every
    // forge-side check go to the host afterwards (sweepRemoteScratchPhase re-takes the lock and re-judges on apply).
    const scratchRoot = resolveManagedScratchRoot();
    const refreshScratchCwds = apply ? throttledLiveCwds(() => listRunnerAgentsSync({ requireComplete: true }), { intervalMs: 0 }) : null;
    const refreshScratchIds = apply ? throttledSweepLiveAgentIds(() => listRunnerAgentsSync({ requireComplete: true }), { intervalMs: 0 }) : null;
    const res = sweepAllRepos({
      apply,
      liveCwds: wtLiveCwds,
      holdCwds,
      scratchSweep: flags.here || flags.keeps
        ? null
        : ({ heartbeat, report }) =>
            sweepScratch({
              root: scratchRoot,
              apply,
              liveCwds,
              liveAgentIds: liveIds,
              creatorCwds,
              // idea-2758: skip the read-only TTL inventory while --apply holds the sanctuary sweep lock.
              reportTtl: !apply,
              refreshLiveCwds: refreshScratchCwds,
              refreshLiveAgentIds: refreshScratchIds,
              heartbeat,
              dryRunGoneBranches: apply ? null : new Set((report?.repos ?? []).flatMap((r) => (r.results ?? []).filter((x) => x.action === "would-remove" && x.branch).map((x) => x.branch))),
            }),
      onProgress: progress,
      ...(stepTimeoutMs ? { stepTimeoutMs } : {}),
      // A full sweep runs for minutes: re-read the roster (at most every 30s) right before each removal.
      refreshLiveCwds: apply ? throttledSweepLiveCwds(() => listRunnerAgentsSync()) : null,
      // idea-1043: and the hold set (live + archived < 24h) before removing a tree with no commit of its own.
      refreshHoldCwds: apply ? throttledHoldCwds(() => listRunnerAgentsSync()) : null,
      // idea-2253: on apply, the same in-use probe as the server auto-sweep (live process cwd, git op in progress, recent
      // git activity) right before each removal. The dry-run report stays the plain merged/clean/live-cwd verdict.
      inUseProbe: apply ? (p) => worktreeInUse(p) : null,
      sizes: Boolean(flags.sizes),
      repoFilter: flags.here ? (r) => path.resolve(r.repoRoot).toLowerCase() === here : null,
    });
    if (apply && !liveCwds && !res.busy) process.stderr.write("Warning: agent roster unreadable; nothing removed (live-cwd guard fails closed).\n");
    if (res.busy) process.stderr.write(`Warning: another worktree sweep holds the sanctuary lock; busy, nothing removed (exit ${remoteExec.EXIT_BUSY}).\n`);
    if (flags.keeps) {
      // idea-3484: the land-or-drop list (kept unmerged / dirty trees by lane). Read-only; removes nothing.
      const rep = landOrDropReport(res, roster);
      process.stdout.write(flags.json ? JSON.stringify(rep, null, 2) + "\n" : formatLandOrDrop(rep) + "\n");
      return 0;
    }
    return (async () => {
      if (res.scratch?.remote?.length && !res.busy) {
        if (!flags.quiet) process.stderr.write(`scratch: ${res.scratch.remote.length} remote unit dir(s) to check on host\n`);
        // H4: the apply re-judge needs the roster (a live cwd in the unit's worktree keeps its remote dir); re-read it now.
        let remoteLiveCwds = null;
        let remoteLiveIds = null;
        try {
          const agents = listRunnerAgentsSync({ requireComplete: true });
          if (agents.length) {
            remoteLiveCwds = liveAgentCwds(agents);
            remoteLiveIds = sweepLiveAgentIds(agents);
          }
        } catch {}
        const remote = await sweepRemoteScratchPhase({ candidates: res.scratch.remote, apply, root: scratchRoot, liveCwds: remoteLiveCwds, liveAgentIds: remoteLiveIds });
        res.scratch = { ...res.scratch, remoteResults: remote.results, ...(remote.busy ? { remoteBusy: true } : {}) };
        const s = res.summary?.scratch;
        if (s) {
          for (const x of remote.results) {
            if (x.action === "would-remove" || x.action === "removed" || x.action === "trashed") {
              s.remove++;
              s.bytes += x.bytes ?? 0;
            } else if (x.action === "kept") s.kept[x.reason] = (s.kept[x.reason] ?? 0) + 1;
          }
          s.remotePending = 0;
        }
      }
      const out = flags.summary ? { root: res.root, apply, ...(res.busy ? { busy: true } : {}), summary: res.summary, dangling: res.dangling.length } : res;
      process.stdout.write(JSON.stringify(out, null, 2) + "\n");
      return res.busy ? remoteExec.EXIT_BUSY : 0;
    })();
  }

  if (sub === "retention") {
    if (apply) assertOwnerShell("vs worktree retention --apply");
    // R1 (PLAN_DISK_LIFECYCLE_1121): unmerged worktrees whose owner is archived or lost and untouched for --days (7).
    // Dry run by default (report only). --apply archives WIP to refs/vs-archive/<unit> (branch kept) and removes the tree;
    // the first real apply needs the owner's OK. The roster includes archived agents; unreadable roster = nothing archived.
    const days = flags.days === undefined ? RETENTION_DAYS : Number(flags.days);
    if (!Number.isFinite(days) || days < 1) throw new Error("--days must be a number >= 1");
    let agents = [];
    try {
      agents = listRunnerAgentsSync();
    } catch {}
    const here = path.resolve(repoRoot).toLowerCase();
    const res = retentionSweep({
      apply,
      agents,
      refreshAgents: apply ? () => listRunnerAgentsSync() : null,
      days,
      repoFilter: flags.here ? (r) => path.resolve(r.repoRoot).toLowerCase() === here : null,
    });
    if (apply && !res.rosterKnown && !res.busy) process.stderr.write("Warning: agent roster unreadable; nothing archived (owner check fails closed).\n");
    if (res.busy) process.stderr.write("Warning: another worktree sweep holds the sanctuary lock; nothing archived.\n");
    process.stdout.write(JSON.stringify(flags.summary ? retentionReport(res, Number(flags.limit) || 10) : res, null, 2) + "\n");
    return res.busy ? remoteExec.EXIT_BUSY : 0; // same code as `vs worktree sweep` (75): nothing ran, retry later
  }

  if (sub === "restore") {
    const unit = String(flags._[1] ?? "").trim();
    if (!unit) throw new Error("worktree restore needs a unit: vs worktree restore <unit> [--repo <path>]");
    const res = restoreArchivedWorktree(unit, { repoRoot: flags.repo ? path.resolve(String(flags.repo)) : null });
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    return res.ok ? 0 : 1;
  }

  if (sub === "cleanup-projects") {
    if (apply) assertOwnerShell("vs worktree cleanup-projects --apply");
    const projectsDir = flags.projectsDir ? path.resolve(String(flags.projectsDir)) : path.dirname(repoRoot);
    const res = cleanupProjectsFolder(projectsDir, { apply });
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    return 0;
  }

  if (sub === "root" || sub === "path") {
    process.stdout.write(resolveManagedWorktreeRoot() + "\n");
    return 0;
  }

  throw new Error(`unknown worktree subcommand "${sub}". Use: vs worktree create | sweep | retention | restore | cleanup-projects | root`);
}

/**
 * `vs temp-ttl --catch-up` (idea-478): one pass over the whole temp dir with the B1 TTL guards and no per-pass cap.
 * Dry run unless --apply, and --apply is an owner verb (it deletes), so it never runs from an agent shell.
 * --sample N: cheap estimate (top-level lstat for every dir, full walk of N per stratum). --checkpoint <file> with
 * --timeout <sec>: exact scan in resumable chunks.
 */
export async function commandTempTtl(flags, { env = process.env, tempDir = os.tmpdir(), write = (t) => process.stdout.write(t), progress = (t) => process.stderr.write(t) } = {}) {
  if (!flags.catchUp || flags._.length) throw new Error("usage: vs temp-ttl --catch-up [--apply] [--days N] [--sample N | --checkpoint <file> [--timeout <sec>]] [--limit N] [--json]");
  if (flags.apply) assertOwnerShell("vs temp-ttl --catch-up --apply", env);
  const { TEMP_TTL_DAYS, catchUpTempScratch, formatCatchUpReport } = await import("../server/disk-dedupe.mjs");
  const ttlDays = flags.days === undefined ? (env.VS_TEMP_TTL_DAYS ? Number(env.VS_TEMP_TTL_DAYS) : TEMP_TTL_DAYS) : Number(flags.days);
  if (!Number.isFinite(ttlDays) || ttlDays < 1) throw new Error("--days must be a number >= 1");
  const limit = flags.limit === undefined ? 30 : Number(flags.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new Error("--limit must be a positive integer");
  const sample = flags.sample === undefined ? 0 : Number(flags.sample);
  if (!Number.isInteger(sample) || sample < 0) throw new Error("--sample must be a whole number");
  const budgetSec = flags.timeout === undefined ? Infinity : Number(flags.timeout);
  if (!(budgetSec > 0)) throw new Error("--timeout must be a number of seconds > 0");
  if (flags.timeout !== undefined && !flags.checkpoint) throw new Error("--timeout needs --checkpoint <file> so the next run can resume");
  const r = await catchUpTempScratch({
    tempDir,
    ttlDays,
    apply: flags.apply === true,
    sample,
    checkpoint: flags.checkpoint ? path.resolve(flags.checkpoint) : null,
    budgetMs: budgetSec * 1000,
    onProgress: flags.json ? undefined : (o) => progress(`... scanned=${o.scanned} matched=${o.matched} pastTTL=${o.eligible}${o.apply ? ` removed=${o.removed}` : ""}\n`),
  });
  write((flags.json ? JSON.stringify(r) : formatCatchUpReport(r, { limit })) + "\n");
  return 0; // locked/denied trees are counted in errors= and left for the sweep
}

/** `vs worktree retention --summary`: totals plus the top `limit` candidates by size (one flat row each). */
export function retentionReport(res, limit = 10) {
  const top = [...(res.candidates ?? [])]
    .sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0))
    .slice(0, limit)
    .map((c) => ({
      repo: c.repo,
      unit: c.unit,
      ownerState: c.ownerState,
      ageDays: c.lastTouchAgeDays,
      bytes: c.bytes,
      buildShare: c.bytes ? Math.round(((c.buildBytes ?? 0) / c.bytes) * 100) / 100 : 0,
      dirtyFiles: c.dirtyFiles,
      ignoredLost: c.ignoredLost,
      ...(c.action === "archived" ? { action: c.action, ref: c.ref, removed: c.removed } : {}),
    }));
  return { root: res.root, apply: res.apply, days: res.days, rosterKnown: res.rosterKnown, busy: Boolean(res.busy), summary: res.summary, top };
}

/** idea-452 shared-master push guard: `vs push-guard check [remote]` dry-runs the pre-push hook for HEAD; `install` sets core.hooksPath. */
export async function commandPushGuard(flags, { cwd = process.cwd(), env = process.env, out = (s) => process.stdout.write(s), registry } = {}) {
  const sub = String(flags._[0] ?? "check").toLowerCase();
  const guard = await import("../server/push-guard.mjs");
  if (sub === "check") {
    const remote = String(flags._[1] ?? "origin");
    const res = await guard.checkHead({ remote, cwd, env, registry });
    out(res.ok ? `vs push-guard: OK to push HEAD to ${remote}/master\n${guard.summarize(res.results)}` : res.message);
    return res.ok ? 0 : 1;
  }
  if (sub === "install") {
    const res = guard.installHooks({ cwd, force: Boolean(flags.force) });
    const was = res.previous ? ` (was ${res.previous})` : "";
    const hooks = guard.hookNames({ cwd });
    const active = hooks.length ? `; hooks: ${hooks.join(", ")}` : "";
    out(res.changed ? `vs push-guard: core.hooksPath=${res.hooksPath}${was}${active}\n` : `vs push-guard: already installed (core.hooksPath=${res.hooksPath})${active}\n`);
    return 0;
  }
  throw new Error(`unknown push-guard subcommand "${sub}". Use: vs push-guard check [remote] | install [--force]`);
}

function commandLesson(flags) {
  const sub = String(flags._[0] ?? "list").toLowerCase();
  if (sub === "add") {
    const title = String(flags._[1] ?? flags.title ?? "").trim();
    const rule = String(flags._[2] ?? flags.rule ?? "").trim();
    const scope = flags.scope === undefined ? "" : String(flags.scope).trim().toLowerCase();
    if (scope && scope !== "team" && scope !== "lane") {
      throw new Error('lesson add --scope must be "lane" or "team"');
    }
    const rawCat = flags.category === undefined ? "" : String(flags.category).trim();
    const category = rawCat || String(process.env.VS_LANE ?? "").trim() || "general";
    const rawTeam = flags.team === true ? "" : (flags.team ?? process.env.VS_TEAM ?? "");
    const team = scope === "team" ? String(rawTeam).trim() : "";
    if (scope === "team" && !team) {
      throw new Error('lesson add --scope team requires --team <team> or VS_TEAM');
    }
    const cause = String(flags.cause ?? title).trim();
    if (!title || !rule) {
      throw new Error('lesson add needs title and rule: vs lesson add "<title>" "<rule>" [--category <cat>] [--scope <lane|team>] [--cause <cause>]');
    }
    const saved = appendLesson({
      category,
      title,
      cause,
      rule,
      ...(scope ? { scope } : {}),
      ...(team ? { team } : {}),
    });
    if (flags.json) {
      process.stdout.write(JSON.stringify(saved, null, 2) + "\n");
    } else {
      process.stdout.write(`Logged lesson ${saved.id}: ${saved.title}\n`);
    }
    return 0;
  }

  if (sub === "retire") {
    const key = String(flags._[1] ?? flags.title ?? flags.id ?? "").trim();
    if (!key) throw new Error('lesson retire needs a title or id: vs lesson retire <title|id> [--reason "<why>"]');
    const res = retireLesson(key, { reason: flags.reason === undefined ? "" : String(flags.reason) });
    if (flags.json) process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    else process.stdout.write(`Retired lesson ${res.id}: ${res.title}\n`);
    return 0;
  }

  const query = sub === "list" || sub === "ls" ? (flags._[1] ?? flags.query) : (flags._[0] ?? flags.query);
  const items = readLessons({ category: flags.category, query });
  if (flags.json) {
    process.stdout.write(JSON.stringify(items, null, 2) + "\n");
  } else if (!items.length) {
    process.stdout.write("(no logged lessons in JSONL store; see docs/LESSONS.md)\n");
  } else {
    for (const l of items) process.stdout.write(`- [${l.category}] ${l.title}: ${l.rule}\n`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function dispatchLines(w) {
  const { dispatch: d, dispatchReset: reset } = w;
  if (!d) {
    return reset && reset.revision === w.authRevision && reset.targetSha === w.targetSha && reset.spent > reset.retryCap
      ? ["  needs-owner RETRY_CAP  Authorize a new revision before dispatch."] : [];
  }
  const last = d.attempts.at(-1);
  const state = d.status ? `${d.status} ${d.reason}` : `dispatch ${last.profile} ${last.outcome ?? last.agentId ?? "unconfirmed"}`;
  return [`  ${state}  vs scheduler work reset-dispatch ${w.workId} --attempt ${last.id}`];
}

/**
 * One Chat W2-1: `vs controller revert-all [--team <id>] [--revision <rev>] [--json]`. Owner verb: every lane of the team
 * (default: the caller's team) ends effectively classic in one registry write on the server (W2-2: team default -> classic,
 * lane overrides cleared), which re-primes each idle lead. Idempotent: a repeat reverts 0 lanes and writes nothing.
 * One Chat W2-2: `vs controller set-project <classic|one-chat> [--team <id>] [--revision <rev>] [--json]` sets the team's
 * project default in one write; lanes with their own override keep it (listed); new lanes inherit the default.
 */
/**
 * Strict Squad lookup for owner controller verbs (live registry): exact id, then case-insensitive id, then a display-name
 * match only when it is unique. Ambiguity throws with the candidates; no match passes the raw id through (server 404s).
 */
function resolveControllerTeamId(value) {
  const raw = String(value ?? "").trim();
  const teams = loadTeamsFile().teams.filter(t => t && typeof t.id === "string");
  const label = (rows) => rows.map(t => `${t.id}${t.name ? ` ("${t.name}")` : ""}`).join(", ");
  // CLI sugar: an exact id wins outright (a faulted registry is then refused by the server, 409 REGISTRY_AMBIGUOUS).
  const exact = teams.find(t => t.id === raw);
  if (exact) return exact.id;
  const hit = resolveRegistryTeam(teams, raw);
  if (hit.kind === "found") return hit.team.id;
  if (hit.kind === "ambiguous") {
    throw new Error(`--team ${raw} matches several Squads by id: ${label(teams.filter(t => hit.ids.includes(t.id)))}; pass the exact Squad id`);
  }
  const byName = teams.filter(t => typeof t.name === "string" && t.name.trim().toLowerCase() === raw.toLowerCase());
  if (byName.length > 1) throw new Error(`--team ${raw} matches several Squads by name: ${label(byName)}; pass the exact Squad id`);
  return byName[0]?.id ?? raw;
}

const CONTROLLER_USAGE = "usage: vs controller revert-all [--team <id>] [--revision <rev>] [--json]\n" +
  "       vs controller set-project <classic|one-chat> [--team <id>] [--revision <rev>] [--json]\n" +
  "       vs controller set-lane <lane> <classic|one-chat|inherit> [--team <id>] [--revision <rev>] [--json]";
export async function commandController(flags, ctx = createContext(), out = s => process.stdout.write(s)) {
  const [action, value, extra, ...rest] = flags._;
  const setProject = action === "set-project";
  const setLane = action === "set-lane";
  const laneArg = setLane && (flags.lane ?? value);
  const laneId = typeof laneArg === "string" ? laneArg.trim().replace(/^@/, "") : "";
  const mode = flags.lane === undefined ? extra : value;
  if (setLane) {
    if (!laneId || rest.length || (flags.lane !== undefined && extra !== undefined)
      || !["classic", "one-chat", "one_chat", "inherit"].includes(mode)) {
      throw new Error(CONTROLLER_USAGE);
    }
  } else if (setProject ? (!["classic", "one-chat"].includes(value) || extra) : (action !== "revert-all" || value)) {
    throw new Error(CONTROLLER_USAGE);
  }
  assertOwnerShell(`vs controller ${action}`, ctx.env);
  // An explicit --team must name a Squad (`--team=` / bare `--team` is an error, never "my Squad"); the implicit Squad
  // (VS_TEAM / --lane owner / runner label: all ids) goes through the same exact-id-first lookup.
  if (flags.team !== undefined && (typeof flags.team !== "string" || !flags.team.trim())) {
    throw new Error("--team needs a Squad id\n" + CONTROLLER_USAGE);
  }
  const identity = flags.team === undefined ? resolveIdentity({}) : null;
  const teamId = identity
    ? (identity.teamRaw ? resolveControllerTeamId(identity.teamRaw) : identity.team.id)
    : resolveControllerTeamId(flags.team);
  let revision = {};
  if (flags.revision !== undefined) {
    // An empty or bare `--revision` must never silently drop the stale-write guard.
    const rev = typeof flags.revision === "string" ? flags.revision.trim() : "";
    if (!/^(?:[0-9a-f]{40}|none)$/i.test(rev)) {
      throw new Error(`--revision needs a teams.json revision (40-char hex sha1 or "none"), got ${JSON.stringify(flags.revision)}`);
    }
    revision = { revision: rev.toLowerCase() };
  }
  if (setLane) {
    const controller = mode === "inherit" ? null : mode === "one_chat" ? "one-chat" : mode;
    const result = await patchToVsServer(ctx, "/api/teams", { op: "setLaneController", teamId, laneId, controller, ...revision });
    if (flags.json) out(JSON.stringify({ teamId, laneId, controller, revision: result.revision, ...(result.runId && { runId: result.runId }) }) + "\n");
    else out(`${teamId}/${laneId}: ${controller ?? "inherits project default"}${result.runId ? `; run ${result.runId}` : ""}\n`);
    return 0;
  }
  if (setProject) {
    const result = await patchToVsServer(ctx, "/api/teams", { op: "setProjectController", teamId, controller: value, ...revision });
    const changed = Array.isArray(result.changed) ? result.changed : [];
    const overrides = Array.isArray(result.overrides) ? result.overrides : [];
    const id = result.teamId ?? teamId;
    if (flags.json) out(JSON.stringify({ teamId: id, controller: value, changed, overrides, revision: result.revision, ...(result.runId && { runId: result.runId }) }) + "\n");
    else out(`${id}: project default ${value}; ${changed.length} lane(s) changed${changed.length ? `: ${changed.join(", ")}` : ""}` +
      (overrides.length ? `; kept own override: ${overrides.join(", ")}` : "") + (result.runId ? `; run ${result.runId}` : "") + "\n");
    return 0;
  }
  const body = { op: "revertAllControllers", teamId, ...revision };
  const result = await patchToVsServer(ctx, "/api/teams", body);
  const reverted = Array.isArray(result.reverted) ? result.reverted : [];
  if (flags.json) out(JSON.stringify({ teamId: result.teamId ?? teamId, reverted, revision: result.revision }) + "\n");
  else out(reverted.length
    ? `${result.teamId ?? teamId}: ${reverted.length} lane(s) back to classic: ${reverted.join(", ")}\n`
    : `${result.teamId ?? teamId}: no one-chat lanes; nothing to revert\n`);
  return 0;
}

const SCHEDULER_WORK_ID_RE = /^wrk_[a-z0-9]+_[a-f0-9]{6}$/;

/** Explicit allowlist of read-only `vs scheduler` actions agents may run; everything else stays owner-only. */
export function isSchedulerReadAction(flags) {
  const [action = "status", target, value, extra] = flags._;
  if (extra || flags.workId) return false;
  if (action === "slots") return !target;
  if (action === "status") return !value;
  if (action === "work" && target === "list") return !value;
  if (action === "work" && target === "show") return SCHEDULER_WORK_ID_RE.test(value);
  return false;
}

export async function commandScheduler(flags, ctx = createContext(), out = s => process.stdout.write(s)) {
  if (!isSchedulerReadAction(flags)) assertOwnerShell("vs scheduler", ctx.env);
  // Ensure a partial ctx ({ env, fetch }) still resolves agent identity from ctx.env so an agent shell never falls back to owner auth.
  if (ctx?.identity === undefined) ctx = { ...ctx, identity: createContext({ env: ctx?.env }).identity };
  const [action = "status", target, value, extra] = flags._;
  const base = "/__vibesquad/scheduler";
  const { reason, workId, idempotencyKey, summary, nextAction, lastPlayableRef, directionRef, verificationSha } = flags;
  const usage = () => { throw new Error("usage: vs scheduler status|slots|allocate|caps|posture|hold|unhold|resume|work|wave (vs --help)"); };
  if (action === "wave") return commandSchedulerWave(flags, ctx, out);
  if (extra || (workId && !["hold", "unhold"].includes(action))) usage();
  let result;
  function numbers(keys) {
    const fields = {};
    for (const k of keys) if (flags[k] != null) {
      const n = Number(flags[k]);
      if (!String(flags[k]).trim() || !Number.isFinite(n) || n < 0) usage();
      fields[k] = n;
    }
    return fields;
  }
  if (action === "slots" && !target) {
    const query = new URLSearchParams();
    if (flags.project) query.set("project", flags.project);
    result = await getFromVsServer(ctx, base + "/slots" + (query.size ? "?" + query : ""));
  }
  else if (action === "allocate" && !target) result = await postToVsServer(ctx, base + "/allocate", { idempotencyKey });
  else if (action === "caps" && !target) {
    const patch = numbers(["deliverSlots", "exploreSlots", "maxDeliverPerProject", "spendCapUsd", "projectSpendCapUsd", "deadlinePreemptWindowMs"]);
    result = Object.keys(patch).length ? await postToVsServer(ctx, base + "/caps", { ...patch, project: flags.project, idempotencyKey })
      : await getFromVsServer(ctx, base + "/slots");
  } else if ((action === "status" || (action === "work" && target === "list")) && !value) {
    const query = new URLSearchParams();
    const project = action === "status" ? target ?? flags.project : flags.project;
    if (project) query.set("project", project);
    if (flags.lane) query.set("lane", flags.lane);
    result = await getFromVsServer(ctx, base + "/" + action + (query.size ? "?" + query : ""));
  } else if (action === "work" && SCHEDULER_WORK_ID_RE.test(value)) {
    const path = base + "/work/" + value;
    if (target === "dispatch" || target === "reset-dispatch") {
      const reset = target === "reset-dispatch";
      if (reset ? !flags.attempt : !flags.cwd || !flags.targetBranch || (flags.retries != null && !/^[012]$/.test(flags.retries))) usage();
      if (flags.model || flags.provider) throw new Error("scheduler dispatch does not accept routing overrides");
      if (reset) {
        result = await postToVsServer(ctx, path + "/reset-dispatch", { attempt: flags.attempt });
      } else {
        const cwd = fs.realpathSync.native(flags.cwd);
        const input = { cwd, targetBranch: flags.targetBranch, action: flags.action, kind: flags.kind,
          retryCap: Number(flags.retries ?? 1), stakes: flags.stakes, stakesReason: flags.stakesReason,
          ...(flags.runId !== undefined && { runId: String(flags.runId) }) };
        result = await slotPool.withDispatchSlot(cwd, () => postToVsServer(ctx, path + "/dispatch", input), ctx.env);
      }
      if (flags.json) out(JSON.stringify(result) + "\n");
      return 0;
    }
    if (target === "show") result = await getFromVsServer(ctx, path);
    else if (["block", "unblock", "evidence-ready", "reaction", "spend"].includes(target)) {
      const fields = {
        block: { reason, nextAction, lastPlayableRef, directionRef }, unblock: { reason },
        "evidence-ready": { summary, evidenceRefs: flags.evidenceRefs?.split(",").map(r => r.trim()) },
        reaction: { reaction: flags.reaction, note: flags.note }, spend: numbers(["units", "tokens", "usd", "minutes"]),
      };
      result = await postToVsServer(ctx, path + "/" + target, { ...fields[target], idempotencyKey });
    }
    else if (target === "close") result = await postToVsServer(ctx, path + "/close", { reason: reason ?? "superseded", idempotencyKey });
    else if (target === "checkpoint") result = await postToVsServer(ctx, path + "/checkpoint",
      { idempotencyKey, summary, nextAction, lastPlayableRef, directionRef, verificationSha, publishState: flags.publishState });
    else usage();
  } else if (["posture", "hold", "unhold", "resume"].includes(action) && (target || workId)) {
    if ((action === "posture" && !value) || (["hold", "unhold"].includes(action) && value)) usage();
    result = await postToVsServer(ctx, base + "/" + action, { project: target, posture: value, reason, workId, idempotencyKey });
  } else usage();
  if (flags.json) out(JSON.stringify(result) + "\n");
  else {
    const projects = result.project ? [result.project] : Object.values(result.projects ?? {});
    const work = result.slots ?? (Array.isArray(result.work) ? result.work : result.work ? [result.work] : []);
    const lines = [
      ...(result.slots ? [`Deliver ${work.filter(w => w.kind === "deliver").length}/${result.config.deliverSlots}  Explore ${work.filter(w => w.kind === "explore").length}/${result.config.exploreSlots}  USD ${result.spend.usd}/${result.config.spendCapUsd ?? "unlimited"}`,
        `Per project  Deliver ${result.config.maxDeliverPerProject}  USD ${result.config.projectSpendCapUsd ?? "unlimited"}`] : []),
      ...projects.map(p => [p.project, p.posture, p.held && "held", p.asleep && "asleep"].filter(Boolean).join(" ")),
      ...work.flatMap(w => [
        [w.workId, w.project + "/" + w.lane, w.kind, w.state, w.nextAction,
          w.promiseRef, w.authRevision != null && "rev " + w.authRevision, w.targetSha,
          w.staleAuthRevision != null && "stale", w.supersession && "superseded",
          w.publish && `publish ${w.publish.state} @ ${w.publish.sha}`].filter(Boolean).join(" "),
        ...dispatchLines(w),
        ...(w.corrections ?? []).map(c => `  correction rev ${c.revision} ${JSON.stringify(c.text)}`),
      ]),
    ];
    out((lines.join("\n") || "No scheduler work") + "\n");
  }
  return 0;
}

// Feature waves F1: `vs scheduler wave ...`. Owner shell only (commandScheduler's assertOwnerShell), routed as a
// pure HTTP client over `/__vibesquad/scheduler/waves/...` (M2: CLI never imports studio-scheduler or wave-loop).
async function commandSchedulerWave(flags, ctx, out) {
  const [, sub = "status", project, unit, extra] = flags._;
  const usage = () => { throw new Error("usage: vs scheduler wave status|create|start|tick|remove <project> [--file <wave.json>] | add-unit <project> [<unit>] [--file <unit.json>] [--goal <text> --branch <branch>] [--brief <docs/...>] | edit-unit <project> <unit> [--brief <docs/...>|--clear-brief] [--goal <text>] | ok <project> <unit> --quote <owner words> [--by <name>] | unok <project> <unit> | reset <project> <unit> --branch <new>"); };
  const withUnit = ["ok", "unok", "reset", "edit-unit"].includes(sub);
  const optionalUnit = sub === "add-unit";
  if (!project || extra || (!optionalUnit && Boolean(unit) !== withUnit)) usage();
  const waveBase = "/__vibesquad/scheduler/waves/" + encodeURIComponent(project);
  let result;
  if (sub === "status") result = await getFromVsServer(ctx, waveBase);
  else if (sub === "create") {
    if (!flags.file) usage();
    result = await postToVsServer(ctx, waveBase + "/create", { ...JSON.parse(fs.readFileSync(flags.file, "utf8")), project });
  } else if (sub === "add-unit") {
    const base = flags.file ? JSON.parse(fs.readFileSync(flags.file, "utf8")) : {};
    const body = {
      ...base,
      ...(unit ? { id: unit } : {}),
      ...(flags.goal !== undefined ? { goal: flags.goal } : {}),
      ...(flags.branch !== undefined ? { branch: flags.branch } : {}),
      ...(flags.brief !== undefined ? { brief: flags.brief } : {}),
      ...(flags.doneCheck !== undefined ? { doneCheck: flags.doneCheck } : {}),
      ...(flags.files !== undefined ? { files: String(flags.files).split(",").map(s => s.trim()).filter(Boolean) } : {}),
    };
    if (!body.id || !body.goal || !body.branch) usage();
    result = await postToVsServer(ctx, waveBase + "/units/add", body);
  } else if (sub === "edit-unit") {
    const patch = {
      ...(flags.clearBrief ? { brief: null } : flags.brief !== undefined ? { brief: flags.brief } : {}),
      ...(flags.goal !== undefined ? { goal: flags.goal } : {}),
    };
    if (!Object.keys(patch).length) usage();
    result = await postToVsServer(ctx, waveBase + "/units/" + encodeURIComponent(unit) + "/edit", patch);
  } else if (sub === "start") result = await postToVsServer(ctx, waveBase + "/start", {});
  else if (sub === "remove") result = await postToVsServer(ctx, waveBase + "/remove", {});
  else if (sub === "ok") {
    if (!flags.quote) usage();
    result = await postToVsServer(ctx, waveBase + "/units/" + encodeURIComponent(unit) + "/ok", { by: flags.by ?? "owner", quote: flags.quote });
  } else if (sub === "unok") result = await postToVsServer(ctx, waveBase + "/units/" + encodeURIComponent(unit) + "/unok", {});
  else if (sub === "reset") {
    if (typeof flags.branch !== "string" || !flags.branch) usage();
    result = await postToVsServer(ctx, waveBase + "/units/" + encodeURIComponent(unit) + "/reset", { branch: flags.branch });
  }
  else if (sub === "tick") result = await postToVsServer(ctx, waveBase + "/tick", {});
  else usage();
  if (flags.json) out(JSON.stringify(result) + "\n");
  else if (result?.units) {
    out([`${result.wave} ${result.project} -> ${result.integrationBranch} run ${result.runId ?? "none"}`,
      ...result.units.map(u => `  ${u.id} ${u.status}${u.waiting ? " " + u.waiting : ""}${u.reason ? " " + u.reason : ""}` +
        `${u.ownerOk ? " ok:" + u.ownerOk.by : ""}${u.brief ? " brief:" + u.brief : ""} ${u.branch}`),
      ...(result.lastStop ? [`  stopped ${result.lastStop.code}${result.lastStop.hint ? ": " + result.lastStop.hint : ""}`] : [])].join("\n") + "\n");
  } else out(JSON.stringify(result) + "\n");
  return 0;
}

export async function commandCommitment(flags, ctx = createContext(), out = s => process.stdout.write(s)) {
  const [sub = "list", first, second] = flags._;
  const route = "/api/commitments";
  const identity = resolveIdentity(flags);
  const team = String(flags.team ?? ctx.env?.VS_TEAM ?? identity.team.id ?? "").trim();
  const lane = String(flags.lane ?? ctx.env?.VS_LANE ?? identity.lane ?? "").trim();
  const parseNonNegInt = (raw, label) => {
    const s = String(raw ?? "").trim();
    if (!/^\d+$/.test(s)) throw new Error(`${label} must be a non-negative integer`);
    const n = Number(s);
    if (!Number.isSafeInteger(n)) throw new Error(`${label} must be a non-negative integer`);
    return n;
  };
  const parsePosInt = (raw, label) => {
    const n = parseNonNegInt(raw, label);
    if (n < 1) throw new Error(`${label} must be a positive integer`);
    return n;
  };
  const optionalFields = () => {
    const body = {};
    if (flags.waitReason !== undefined || flags.reason !== undefined) body.waitReason = flags.waitReason ?? flags.reason;
    if (flags.waitNext !== undefined || flags.nextAction !== undefined) body.waitNext = flags.waitNext ?? flags.nextAction;
    if (flags.workId !== undefined) body.workId = flags.workId;
    if (Array.isArray(flags.ref) && flags.ref.length) body.ref = flags.ref[0];
    if (flags.sha !== undefined) body.sha = flags.sha;
    if (flags.previewRef !== undefined) body.previewRef = flags.previewRef;
    if (flags.expectedRevision !== undefined) body.expectedRevision = parsePosInt(flags.expectedRevision, "--expected-revision");
    return body;
  };
  const formatLine = (c) => [
    c.id,
    `[${c.kind}]`,
    c.state,
    `r${c.revision}`,
    c.title,
    c.workId && `work=${c.workId}`,
    c.ref && `ref=${c.ref}`,
    c.sha && `sha=${c.sha.slice(0, 7)}`,
    c.supersededBy && `-> ${c.supersededBy}`,
    c.waitReason && `wait=${c.waitReason}`,
    c.note && `note=${c.note}`,
  ].filter(Boolean).join(" ");

  let result;
  if (sub === "list" || sub === "ls") {
    const query = new URLSearchParams();
    if (team) query.set("team", team);
    if (lane) query.set("lane", lane);
    if (flags.state) query.set("state", flags.state);
    if (flags.kind) query.set("kind", flags.kind);
    if (flags.sourceMsgId) query.set("sourceMsgId", flags.sourceMsgId);
    if (flags.workId) query.set("workId", flags.workId);
    if (flags.open && flags.closed) throw new Error("use --open or --closed, not both");
    if (flags.open) query.set("open", "true");
    if (flags.closed) query.set("open", "false");
    if (flags.limit !== undefined) query.set("limit", String(parseNonNegInt(flags.limit, "--limit")));
    result = await getFromVsServer(ctx, `${route}?${query.toString()}`);
    if (flags.json) out(JSON.stringify(result) + "\n");
    else {
      const items = result.commitments ?? [];
      out((items.length ? items.map(formatLine).join("\n") : "No commitments") + "\n");
    }
    return 0;
  }

  if (sub === "add") {
    const title = flags.title ?? first;
    if (!title || !String(title).trim()) throw new Error('usage: vs commitment add "<title>" --kind <feedback|bug|idea|work> --source-msg-id <id> [--source-index <n>]');
    if (!flags.kind) throw new Error("commitment add requires --kind <feedback|bug|idea|work>");
    if (String(flags.kind).trim() === "ask") {
      throw new Error("commitment add cannot use --kind ask (asks are created by owner intake only)");
    }
    if (!flags.sourceMsgId) throw new Error("commitment add requires --source-msg-id <id>");
    const sourceIndex = flags.sourceIndex !== undefined ? parseNonNegInt(flags.sourceIndex, "--source-index") : 0;
    result = await postToVsServer(ctx, route, {
      action: "add",
      team,
      lane,
      kind: flags.kind,
      title,
      sourceMsgId: flags.sourceMsgId,
      sourceIndex,
      ...optionalFields(),
    });
  } else if (sub === "set") {
    const id = first;
    if (!id) throw new Error("usage: vs commitment set <id> [--state <s>] [--title <t>] [--kind <k>] ...");
    const body = {
      action: "set",
      team,
      lane,
      id,
      ...optionalFields(),
    };
    if (flags.state !== undefined) body.state = flags.state;
    if (flags.title !== undefined) body.title = flags.title;
    if (flags.kind !== undefined) body.kind = flags.kind;
    if (flags.buildRevision !== undefined) body.buildRevision = parseNonNegInt(flags.buildRevision, "--build-revision");
    if (flags.stampCommit !== undefined || flags.currentStampCommit !== undefined) {
      body.currentStampCommit = flags.currentStampCommit ?? flags.stampCommit;
    }
    if (flags.by !== undefined || flags.supersededBy !== undefined) {
      body.supersededBy = flags.supersededBy ?? flags.by;
    }
    result = await postToVsServer(ctx, route, body);
  } else if (sub === "hold") {
    const id = first;
    if (!id) throw new Error("usage: vs commitment hold <id> [--wait-reason <text>] [--wait-next <text>]");
    result = await postToVsServer(ctx, route, {
      action: "hold",
      team,
      lane,
      id,
      ...optionalFields(),
    });
  } else if (sub === "release") {
    const id = first;
    if (!id) throw new Error("usage: vs commitment release <id> [--state <s>]");
    const body = {
      action: "release",
      team,
      lane,
      id,
      ...optionalFields(),
    };
    if (flags.state !== undefined) body.state = flags.state;
    result = await postToVsServer(ctx, route, body);
  } else if (sub === "supersede") {
    const id = first;
    const byId = second ?? flags.by ?? flags.supersededBy;
    if (!id || !byId) throw new Error("usage: vs commitment supersede <id> <byId>");
    result = await postToVsServer(ctx, route, {
      action: "supersede",
      team,
      lane,
      id,
      byId,
      ...(flags.expectedRevision !== undefined ? { expectedRevision: parsePosInt(flags.expectedRevision, "--expected-revision") } : {}),
    });
  } else if (sub === "split") {
    const id = first;
    const titles = flags._.slice(2).length ? flags._.slice(2) : (flags.title !== undefined ? [flags.title] : []);
    const kinds = Array.isArray(flags.splitKinds) && flags.splitKinds.length
      ? flags.splitKinds
      : (flags.kind !== undefined ? [flags.kind] : []);
    if (!id || !titles.length || !kinds.length) {
      throw new Error('usage: vs commitment split <id> "<title>" --kind <feedback|bug|idea|work> ["<title2>" --kind <feedback|bug|idea|work> ...]');
    }
    if (kinds.length !== titles.length && kinds.length !== 1) {
      throw new Error(`commitment split: expected 1 or ${titles.length} --kind flags, got ${kinds.length}`);
    }
    if (kinds.some((k) => String(k).trim() === "ask")) {
      throw new Error("commitment split cannot use --kind ask (asks are created by owner intake only)");
    }
    const children = titles.map((title, idx) => ({
      title,
      kind: kinds.length === 1 ? kinds[0] : kinds[idx],
    }));
    result = await postToVsServer(ctx, route, {
      action: "split",
      team,
      lane,
      id,
      children,
      ...(flags.expectedRevision !== undefined ? { expectedRevision: parsePosInt(flags.expectedRevision, "--expected-revision") } : {}),
    });
  } else if (sub === "answered") {
    const id = first;
    if (!id) throw new Error('usage: vs commitment answered <id> [--note "<text>"]');
    result = await postToVsServer(ctx, route, {
      action: "answered",
      team,
      lane,
      id,
      ...(flags.note !== undefined ? { note: flags.note } : {}),
      ...(flags.expectedRevision !== undefined ? { expectedRevision: parsePosInt(flags.expectedRevision, "--expected-revision") } : {}),
    });
  } else {
    throw new Error(`unknown commitment subcommand "${sub}". Use: vs commitment add | set | split | answered | list | hold | release | supersede`);
  }

  // L1 (idea-3093): non-zero exit + reason text on readiness refusal.
  if (result?.ready === false) {
    const reason = result.reason || "refused";
    if (flags.json) out(JSON.stringify(result) + "\n");
    else if (result?.commitment) out(`not ready (${reason}): ${formatLine(result.commitment)}\n`);
    else out(`not ready (${reason})\n`);
    return 1;
  }

  if (flags.json) out(JSON.stringify(result) + "\n");
  else if (result?.parent && Array.isArray(result.commitments)) {
    out([result.parent, ...result.commitments].map(formatLine).join("\n") + "\n");
  } else if (result?.commitment) out(formatLine(result.commitment) + "\n");
  else out(JSON.stringify(result) + "\n");
  return 0;
}

export const KNOWN_VERBS = [
  "commitment",
  "skill",
  "scheduler",
  "controller",
  "art",
  "whoami",
  "who",
  "profiles",
  "log",
  "handoff",
  "inbox",
  "pin",
  "spec",
  "task",
  "promise",
  "pref",
  "proposal",
  "cap",
  "worktree",
  "lesson",
  "lessons",
  "wait",
  "watch",
  "spawn",
  "send",
  "status",
  "lead",
  "buddy",
  "restart",
  "ls",
  "logs",
  "inspect",
  "verdict",
  "review-waiver",
  "worker-prefix-trial",
  "stop",
  "archive",
  "mcp",
  "install-shim",
  "temp-ttl",
  "scratch",
  "slot",
  "remote",
  "story",
  "storybook",
  "open",
  "tls",
  "help",
];

const STORYBOOK_USAGE = "usage: vs storybook check <project> [--json]";

/** `vs storybook check <project> [--json]`: in-process, report-only. Exit 0 always except wrong usage (2). */
export async function commandStorybook(flags, { out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s), build } = {}) {
  const [sub, project, ...rest] = flags._;
  if (sub !== "check" || !project || rest.length) { err(`${STORYBOOK_USAGE}\n`); return 2; }
  const api = await import("../server/storybook/api.mjs");
  try {
    const snap = await (build ?? ((k) => api.buildSnapshot(k, { rootDir: LANE_SPEC_ROOT })))(project);
    if (flags.json) out(JSON.stringify(snap, null, 2) + "\n");
    else {
      out(`${api.summaryLine(snap)}\n`);
      const al = api.auditLine(snap);
      if (al) out(`${al}\n`);
    }
  } catch (e) {
    err(`[STORYBOOK] ${project}: ${e?.message ?? e}\n`); // report-only: a failure is reported, never gated
  }
  return 0;
}

const SLOT_USAGE = "usage: vs slot run --pool <name> [--max <N>] [--timeout <sec>] [--squad <id>] -- <cmd> [args...] | vs slot status [--pool <name>] [--json]";

/**
 * idea-578: the Squad a `vs slot run` caller is reserved under: its runner agent's `team` label (VS_AGENT_ID, else
 * PASEO_AGENT_ID, as the slot's agentId), mapped through teams.json like resolveIdentity does ("Escape From Idle" -> efi).
 * Null (shared slots only) when there is no agent id, it is not a runner agent, its record is unreadable, or it has no
 * team label: no VS_TEAM / cwd fallback, so a reservation is never granted on a guess. `--squad` overrides.
 */
export function slotCallerSquad(env = process.env, { flag, readAgent = readRunnerAgentSync } = {}) {
  if (flag !== undefined) {
    if (!String(flag).trim()) throw new Error("--squad needs a Squad id (e.g. efi)");
    return resolveTeam(flag).id.toLowerCase();
  }
  const id = String(env.VS_AGENT_ID || env.PASEO_AGENT_ID || "").trim();
  if (!id || !isRunnerId(id)) return null;
  let team;
  try {
    team = String(readAgent(id, { env })?.labels?.team ?? "").trim();
  } catch {
    return null;
  }
  return team ? resolveTeam(team).id.toLowerCase() : null;
}

/** `vs slot` argv -> { sub, pool, max, timeout, squad, json, cmd, args }. Options stop at "--" (or the first non-option for run). */
export function parseSlotArgs(argv) {
  const [sub, ...rest] = argv;
  if (sub === "--help" || sub === "-h" || sub === "help") return { sub: "help" };
  if (sub !== "run" && sub !== "status") throw new Error(SLOT_USAGE);
  const out = { sub, pool: sub === "status" ? "godot" : undefined, max: undefined, timeout: undefined, squad: undefined, json: false, cmd: undefined, args: [] };
  let i = 0;
  for (; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--") { i++; break; }
    if (!a.startsWith("--")) break;
    const eq = a.indexOf("=");
    const key = eq >= 0 ? a.slice(2, eq) : a.slice(2);
    if (key === "json" && eq < 0) { out.json = true; continue; }
    if (key === "help" && eq < 0) return { ...out, sub: "help" };
    if (!["pool", "max", "timeout", ...(sub === "run" ? ["squad"] : [])].includes(key)) throw new Error(`unknown option "--${key}" for vs slot (put the command after --). ${SLOT_USAGE}`);
    const v = eq >= 0 ? a.slice(eq + 1) : rest[++i];
    if (v === undefined) throw new Error(`--${key} needs a value`);
    out[key] = v;
  }
  if (sub === "run") {
    [out.cmd, ...out.args] = rest.slice(i);
    if (!out.pool || !out.cmd) throw new Error(SLOT_USAGE);
    const secs = Number(out.timeout);
    if (out.timeout !== undefined && (!String(out.timeout).trim() || !Number.isFinite(secs) || secs < 0)) throw new Error(`--timeout must be seconds >= 0 (got "${out.timeout}")`);
  } else if (rest.length > i) throw new Error(SLOT_USAGE);
  return out;
}

async function commandSlot(argv) {
  const opts = parseSlotArgs(argv);
  if (opts.sub === "help") {
    process.stdout.write(SLOT_USAGE + "\n");
    return 0;
  }
  const pool = slotPool.validatePool(opts.pool);
  const max = slotPool.poolMax(pool, { flag: opts.max });
  const reserve = slotPool.poolReserve(pool, { max });
  if (opts.sub === "status") {
    const st = slotPool.poolStatus(pool, { max, reserve });
    if (opts.json) {
      process.stdout.write(JSON.stringify(st, null, 2) + "\n");
      return 0;
    }
    const held = st.holders.filter((h) => h.fresh);
    const sq = (x) => `${x.agentId ? ` agent ${x.agentId}` : ""}${Object.keys(reserve).length ? ` squad ${x.squad ?? "(shared)"}` : ""}`;
    process.stdout.write(`${pool}: ${held.length}/${max} busy, ${st.waiting.length} waiting, reserved ${slotPool.formatReserve(reserve)} (${st.dir})\n`);
    for (const h of held) process.stdout.write(`  slot ${h.index}: pid ${h.pid}${sq(h)} since ${new Date(h.startedAt).toISOString()}  ${h.cmd ?? ""}\n`);
    for (const [n, w] of st.waiting.entries()) process.stdout.write(`  #${n + 1} waiting: pid ${w.pid}${sq(w)}\n`);
    return 0;
  }
  const squad = slotCallerSquad(process.env, { flag: opts.squad });
  return slotPool.runInSlot({ pool, max, reserve, squad, timeoutSec: Number(opts.timeout ?? 0), cmd: opts.cmd, args: opts.args });
}

/**
 * `vs scratch create|list|root` (idea-2040, PLAN_INBOX_1211A A): managed scratch keyed by unit. The unit and branch default
 * to the managed worktree the cwd is in; the project to the main checkout's folder name (same as the sanctuary).
 */
async function commandScratch(flags) {
  const sub = String(flags._[0] ?? "list").toLowerCase();
  const root = resolveManagedScratchRoot();
  if (sub === "root" || sub === "path") {
    process.stdout.write(root + "\n");
    return 0;
  }
  const host = flags.host ? String(flags.host).trim().toLowerCase() : null;
  const isLocal = !host || host === "local" || host === "forge";
  if (sub === "create") {
    const cwd = process.cwd();
    const cwdIsRepo = spawnSync("git", ["rev-parse", "--git-common-dir"], { cwd, encoding: "utf8" }).status === 0;
    // M1: the project comes from --project, else the cwd's repo, else the managed worktree the cwd is in (never VibeSquad's
    // own checkout); the recorded repo is the one named for that project (scratchRepoRootFor), or null (kept).
    const cwdRepoRoot = cwdIsRepo ? resolveMainCheckout(cwd) : null;
    const fromCwd = inferScratchKey({ cwd, worktreeRoot: resolveManagedWorktreeRoot() });
    const unit = flags._[1] ?? fromCwd?.unit;
    if (!unit) throw new Error("usage: vs scratch create <unit> [--host <h>] [--branch <b>] [--project <p>] [--json] (no unit given and the cwd is not in a managed worktree)");
    const key = inferScratchKey({ cwd, unit: String(unit), project: flags.project ? String(flags.project) : undefined, mainCheckout: cwdRepoRoot, worktreeRoot: resolveManagedWorktreeRoot() });
    if (!key) throw new Error("vs scratch create: could not work out the project; pass --project <p>");
    const repoRoot = scratchRepoRootForCli(key.project, cwdRepoRoot);
    let branch = flags.branch ? String(flags.branch).trim() : "";
    if (!branch && isLocal && isReviewScratch(key.unit) && fromCwd?.unit !== key.unit) {
      // Keep a prior registration idempotent. New reviews in a source worktree
      // record its actual branch, which can differ from the directory name.
      const prior = readScratchRecords(root).find(r => r.host === "local" && r.project === key.project && r.unit === key.unit);
      branch = prior?.branch || (fromCwd?.project === key.project && scratchBranchFromCwd({ cwd, cwdIsRepo, fromCwd, key: fromCwd })) || "";
    }
    if (!branch) branch = scratchBranchFromCwd({ cwd, cwdIsRepo, fromCwd, key }) || "";
    const base = { root, project: key.project, unit: key.unit, branch: branch || key.unit, repoRoot, agentId: process.env.VS_AGENT_ID || null };
    if (!repoRoot) process.stderr.write(`Warning: no repo named ${key.project} found (cwd or worktree sanctuary); the scratch is recorded without one and the sweep keeps it.\n`);
    const res = isLocal ? createLocalScratch(base) : await createRemoteScratch({ ...base, host });
    process.stdout.write(flags.json ? JSON.stringify(res, null, 2) + "\n" : res.path + "\n");
    return 0;
  }
  if (sub === "list" || sub === "ls") {
    // Only legacy review rows need the creator's cwd. Resolve it on demand within the listing budget.
    const creatorCwds = { get(id) {
      try { return readRunnerCwdSync(id); } catch { return null; }
    } };
    const rows = isLocal ? listLocalScratch({ root, creatorCwds }) : await listRemoteScratch({ root, host });
    process.stdout.write(flags.json ? JSON.stringify(rows, null, 2) + "\n" : formatScratchList(rows));
    return 0;
  }
  throw new Error(`unknown scratch subcommand "${sub}". Use: vs scratch create | list | root`);
}

/**
 * idea-2040: `vs remote --scratch` keyed by unit (--unit/--project, else the managed worktree the cwd is in), recorded on
 * forge so the merged-unit sweep can judge it. No key: the legacy agent-id dir. A record that cannot be written only warns
 * (the dir stays unregistered, which the sweep never removes).
 */
/** M1: the repo a scratch record names: the cwd's repo only when named for the project, else the sanctuary repo of that name, else null. */
function scratchRepoRootForCli(project, cwdRepoRoot) {
  let sanctuaryRepos = [];
  try {
    sanctuaryRepos = discoverSanctuaryRepos(resolveManagedWorktreeRoot()).repos;
  } catch {}
  return scratchRepoRootFor({ project, cwdRepoRoot, sanctuaryRepos });
}

/**
 * The branch a scratch record takes from the cwd: only when the cwd is that same unit's worktree, i.e. both the project
 * and the unit match (review rn-7d380052aabd L1: unit alone let project A's u1 move project B's u1 record onto A's branch).
 * Else null, and the caller uses --branch / the unit name / the existing record.
 */
function scratchBranchFromCwd({ cwd, cwdIsRepo, fromCwd, key }) {
  if (!cwdIsRepo || !fromCwd || !key || fromCwd.unit !== key.unit || fromCwd.project !== key.project) return null;
  const b = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, encoding: "utf8" });
  const out = b.status === 0 ? b.stdout.trim() : "";
  return out && out !== "HEAD" ? out : null;
}

function remoteScratchKey(opts) {
  if (!opts.scratch || opts.gui || opts.status) return null;
  const cwd = process.cwd();
  const cwdIsRepo = spawnSync("git", ["rev-parse", "--git-common-dir"], { cwd, encoding: "utf8" }).status === 0;
  const cwdRepoRoot = cwdIsRepo ? resolveMainCheckout(cwd) : null;
  const fromCwd = inferScratchKey({ cwd, worktreeRoot: resolveManagedWorktreeRoot() });
  let key = null;
  try {
    key = opts.scratchUnit ? inferScratchKey({ cwd, unit: opts.scratchUnit, project: opts.scratchProject, mainCheckout: cwdRepoRoot, worktreeRoot: resolveManagedWorktreeRoot() }) : fromCwd && opts.scratchProject ? { ...fromCwd, project: opts.scratchProject } : fromCwd;
  } catch (e) {
    throw new Error(`vs remote --scratch: ${e.message}`);
  }
  if (!key) {
    if (opts.scratchUnit) throw new Error("vs remote --scratch --unit: could not work out the project; pass --project <p>");
    return null;
  }
  const repoRoot = scratchRepoRootForCli(key.project, cwdRepoRoot);
  const cwdBranch = scratchBranchFromCwd({ cwd, cwdIsRepo, fromCwd, key });
  const branch = cwdBranch || key.unit;
  const branchKnown = Boolean(cwdBranch); // read from the unit's own worktree, not the unit-name fallback
  try {
    const host = String(opts.host).trim().toLowerCase();
    // H4: a unit now on another branch moves its record to that branch (the sweep judges the branch in use).
    const prev = readScratchRecords(resolveManagedScratchRoot()).find((r) => !r.error && r.host === host && r.project === key.project && r.unit === key.unit);
    const rec = recordScratch(resolveManagedScratchRoot(), { host, project: key.project, unit: key.unit, branch: branchKnown || !prev ? branch : prev.branch, repoRoot, agentId: process.env.VS_AGENT_ID || null, onBranchChange: "update" });
    if (prev && prev.branch !== rec.branch) process.stderr.write(`scratch ${key.project}/${key.unit} on ${host}: record moved from branch ${prev.branch} to ${rec.branch}\n`);
  } catch (e) {
    process.stderr.write(`Warning: scratch record not updated (${e.message}); an earlier record for this unit, if any, still decides when the dir is swept; with none, it is never swept automatically.\n`);
  }
  return key;
}

export async function commandRemote(argv, { logMetric: logMetricOpt } = {}) {
  const logMetric = logMetricOpt ?? (async (text) => {
    try {
      const identity = resolveIdentity({ _: [] });
      const who = clientLogFields(identity, { type: "metric", refs: [] });
      const ctx = createContext({ env: process.env, identity: callerIdentity(identity) });
      await ctx.writeLog({ type: "metric", text, refs: who.refs, agent: who.agent });
    } catch {
      // Best-effort telemetry: never fail a remote command if the VS server/log is unavailable.
    }
  });
  let opts;
  try {
    opts = remoteExec.parseRemoteArgs(argv);
  } catch (err) {
    if (err?.remoteGuiMode) {
      try {
        const { formatGuiMetricLine } = await import("./remote-gui.mjs");
        await logMetric(formatGuiMetricLine({ host: "unknown", mode: err.remoteGuiMode, outcome: "invalid-request" }));
      } catch {
        // Best-effort telemetry: never mask the parse error.
      }
    }
    throw err;
  }
  const scratchKey = remoteScratchKey(opts);
  if (scratchKey) opts.scratchKey = scratchKey;
  // idea-1395 B4: --gui asks the owner through the VS server as this agent (server/remote-gui-approvals.mjs).
  const guiApi = {
    post: (action, body) => {
      const ctx = createContext({ env: process.env, identity: callerIdentity(resolveIdentity({ _: [] }, { recordWins: true })) });
      if (!agentCallerOf(ctx)) throw Object.assign(new Error("403: vs remote --gui needs an agent identity (VS_AGENT_ID + VS_AGENT_TOKEN)"), { status: 403 });
      return postToVsServer(ctx, `/__vibesquad/remote-gui/${action}`, body);
    },
  };
  return remoteExec.runRemote(opts, { logMetric, guiDeps: { guiApi } });
}

const VERB_HINTS = {
  list: "ls",
  ps: "ls",
  run: "spawn",
  create: "spawn",
  start: "spawn",
  cancel: "stop",
  kill: "stop",
  rm: "archive",
  delete: "archive",
  close: "archive",
  tail: "logs",
  show: "inspect",
  get: "inspect",
  info: "inspect",
};

function editDistance(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        dp[i][j] = Math.min(dp[i][j], dp[i - 2][j - 2] + 1);
      }
    }
  }
  return dp[m][n];
}

export function suggestVerb(raw, verbs = KNOWN_VERBS) {
  const needle = String(raw ?? "").trim().toLowerCase();
  if (!needle) return null;
  if (VERB_HINTS[needle] && verbs.includes(VERB_HINTS[needle])) return VERB_HINTS[needle];
  let best = null;
  let bestScore = Infinity;
  for (const v of verbs) {
    const cand = v.toLowerCase();
    if (cand === needle) return v;
    const d = editDistance(needle, cand);
    const maxDist = Math.max(2, Math.floor(Math.max(needle.length, cand.length) / 2));
    const prefixBonus = cand.startsWith(needle) || needle.startsWith(cand) ? 0.5 : 0;
    const score = d - prefixBonus;
    if (d <= maxDist && score < bestScore) {
      bestScore = score;
      best = v;
    }
  }
  return best;
}

async function commandSkill(flags) {
  const [action, name, ...extra] = flags._;
  const { formatPreferredLine, getSkill, listSkills, preflightSkill } = await import("../server/vs-skills.mjs");
  const opts = { vibesquadHome: BASE_DIR };
  if (action === "list" && !name) {
    const skills = listSkills(opts).map(({ body, ...skill }) => skill);
    const lines = skills.map(skill => `${skill.name} — ${skill.trigger}`);
    console.log(flags.json ? JSON.stringify(skills) : lines.join("\n"));
    return 0;
  }
  if (action !== "show" || !name || extra.length) {
    throw new Error("usage: vs skill list [--json] | show <name> [--no-check] [--json]");
  }
  const skill = getSkill(name, opts);
  if (!skill) throw new Error(`unknown skill "${name}". See vs skill list.`);
  const preflight = flags.noCheck ? null : await preflightSkill(skill, { baseHome: BASE_DIR });
  if (flags.json) {
    console.log(JSON.stringify({ ...skill, preflight }));
    return 0;
  }
  console.log(skill.body);
  for (const [capability, check] of Object.entries(preflight ?? {})) {
    console.log(`\n${capability} preflight`);
    if (check.preferred) {
      const { preferred, recommendedSeats } = check;
      console.log(formatPreferredLine(check));
      console.log(`Recommended models (critic first): ${recommendedSeats.map(seat => seat.model).join(", ") || "none available"}`);
    } else {
      console.log(check.reason);
    }
  }
  return 0;
}

async function commandArt(flags) {
  const [action, unit, ...sprites] = flags._;
  if (action !== "gallery" || !unit) throw new Error("usage: vs art gallery <unit> <sprite...> [--out <path> | --out-dir <dir>]");
  const gallery = await renderUnitArtGallery({ lane: flags.lane ?? process.env.VS_LANE, unit, sprites, out: flags.out, outDir: flags.outDir });
  process.stdout.write((flags.json ? JSON.stringify(gallery) : gallery.path) + "\n");
  return 0;
}

export function main(argv) {
  if (argv[0] === "story") return import("./story.mjs").then(({ commandStory }) => commandStory(argv.slice(1)));
  // `vs slot run ... -- <cmd> [args]` and `vs remote <host> ... -- <cmd>` parse their own argv so wrapped command flags never reach the shared parser.
  if (argv[0] === "slot") {
    return commandSlot(argv.slice(1)).catch((err) => {
      process.stderr.write(`Error: ${err.message}\n`);
      return 1;
    });
  }
  if (argv[0] === "remote") {
    return commandRemote(argv.slice(1)).catch((err) => {
      process.stderr.write(`Error: ${err.message}\n`);
      return 1;
    });
  }
  let flags;
  try {
    flags = parseArgs(foldDevicesArgv(argv));
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    return 1;
  }

  const command = flags._.shift() ?? "";

  if (flags.help || command === "" || command === "help" || command === "-h") {
    process.stdout.write(usage() + "\n");
    return 0;
  }

  try {
    if (command === "skill") return commandSkill(flags);
    if (command === "art") return commandArt(flags);
    if (command === "whoami") return commandWhoami(flags);
    if (command === "who") return commandWho(flags);
    if (command === "profiles") return commandProfiles(flags);
    if (command === "log") return commandLog(flags);
    if (command === "handoff") return commandHandoff(flags);
    if (command === "inbox") return commandInbox(flags);
    if (command === "pin") return commandPin(flags);
    if (command === "evidence") return commandEvidence(flags);
    if (command === "judgment") return commandJudgment(flags);
    if (command === "scheduler") return commandScheduler(flags);
    if (command === "commitment") return commandCommitment(flags);
    if (command === "controller") return commandController(flags);
    if (command === "version") {
      if (flags.apply && argv.some(arg => arg.startsWith("--apply="))) throw new Error("use --apply without a value, or omit it for a dry run");
      return commandVersion(flags);
    }
    if (command === "spec") return commandSpec(flags);
    if (command === "task") return commandTask(flags);
    if (command === "promise") return commandPromise(flags);
    if (command === "pref") return commandPref(flags);
    if (command === "proposal") return commandProposal(flags);
    if (command === "provider") return commandProvider(flags);
    if (command === "cap") return commandCap(flags);
    if (command === "restart") return ["request", "status", "abort", "extend"].includes(String(flags._[0] ?? "")) ? commandRestartRequest(flags) : commandRestart(flags);
    if (command === "worktree") return commandWorktree(flags);
    if (command === "lesson" || command === "lessons") return commandLesson(flags);
    if (command === "wait") return commandWait(flags);
    if (command === "review-waiver") return commandReviewWaiver(flags);
    if (command === "worker-prefix-trial") return commandWorkerPrefixTrial(flags);
    if (command === "verdict") return commandVerdict(flags);
    if (command === "storybook") return commandStorybook(flags);
    if (command === "push-guard") return commandPushGuard(flags);
    if (command === "temp-ttl") return commandTempTtl(flags);
    if (command === "scratch") return commandScratch(flags);
    if (
      command === "spawn" ||
      command === "send" ||
      command === "status" ||
      command === "lead" ||
      command === "buddy" ||
      command === "watch" ||
      command === "ls" ||
      command === "logs" ||
      command === "inspect" ||
      command === "stop" ||
      command === "archive"
    ) {
      return commandAgentVerb(command, flags);
    }
    if (command === "mcp") return commandMcp(flags);
    if (command === "install-shim") return commandInstallShim(flags);
    // X1b: owner verbs present the local token to the server; they never run from an agent shell.
    if (command === "open" || command === "pair" || command === "devices" || command === "host-key" || command === "tls") assertOwnerShell(`vs ${command}`); // host-key: R2 L1
    if (command === "open") return commandOpen(flags);
    if (command === "pair") return commandPair(flags);
    if (command === "devices") return commandDevices(flags);
    if (command === "host-key") return commandHostKey(flags);
    if (command === "tls") return commandTls(flags);
    const hint = suggestVerb(command);
    const didYouMean = hint ? `, did you mean "${hint}"?` : ".";
    process.stderr.write(`Error: unknown verb "${command}"${didYouMean} Try "vs --help".\n`);
    return 1;
  } catch (err) {
    process.stderr.write(`Error: ${err.message}\n`);
    return 1;
  }
}

/** idea-2678: ignore EPIPE when a downstream reader closes early; keep all other stdout errors visible. */
export function installStdoutEpipeGuard(stream = process.stdout) {
  if (typeof stream?.on !== "function") return;
  const onError = (err) => {
    if (err?.code === "EPIPE") return;
    // Remove and re-emit when we are the sole listener so Node preserves the original error object, stack, and unhandled-error trace.
    if (typeof stream.removeListener === "function" && typeof stream.emit === "function" && stream.listenerCount?.("error") === 1) {
      stream.removeListener("error", onError);
      try {
        stream.emit("error", err);
      } finally {
        stream.on("error", onError);
      }
      return;
    }
    throw err;
  };
  stream.on("error", onError);
}

const invokedArg = process.argv[1] ? path.resolve(process.argv[1]) : "";
const selfFile = path.resolve(import.meta.filename);
const invokedBase = path.basename(invokedArg, path.extname(invokedArg)).toLowerCase();
if (invokedArg === selfFile || invokedBase === "vs") {
  installStdoutEpipeGuard(process.stdout);
  const warning = staleWarning();
  if (warning) process.stderr.write(`${warning}
`);
  const result = main(process.argv.slice(2));
  if (result && typeof result.then === "function") {
    result.then(
      (code) => {
        process.exitCode = typeof code === "number" ? code : 0;
      },
      (err) => {
        process.stderr.write(`Error: ${err.message}\n`);
        process.exitCode = 1;
      },
    );
  } else {
    process.exitCode = result;
  }
}
