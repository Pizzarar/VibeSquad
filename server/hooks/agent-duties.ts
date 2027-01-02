import { formatSkillIndex, listSkills } from "../vs-skills.mjs";
import { createOpenAskIndex } from "../decisions.mjs";
import { agentMay, callerSpawnFields, identityOf } from "../../runner/runner.mjs";
import { ownerNeedsYouOf } from "../token-flag-text.mjs";
import { WORKER_PREFIX_LABEL, WORKER_PREFIX_TRIAL_LABEL, WORKER_PREFIX_TRIAL_UNIT_LABEL, WORKER_PREFIX_TRIAL_VALUE, WORKER_PREFIX_UNIT_LABEL, coreWorkerRules, decideWorkerPrefix, readWorkerPrefixTrial, workerPrefixTrialUnit, workerPrefixUnit } from "../exp-worker-prefix.mjs";
import { MERGE_SUITE_GUIDANCE, OWNER_DECISION_GUIDANCE, PARALLEL_DISPATCH_GUIDANCE, REVIEW_REPAIR_GUIDANCE } from "../dispatch-guidance.mjs";
import { createDispatchSlots } from "../dispatch-slots.mjs";
import { isTemporaryExclusion, spillRefusal } from "../headroom-spill.mjs";
import { LEAD_MODEL_PICK_LABEL, LEAD_PROFILE_AUTO_LABEL, LEAD_PROFILE_OWNER_LABEL, coordinatorProfileAlias, currentShippedLeadModel, isShippedClaudeCoordinatorProfile } from "../coordinator-profiles.mjs";
import { kTokens, leadContextNote } from "../lead-thresholds.mjs";
import { RULES_HASH_LABEL, hashRulesBlock, shouldRefreshRulesForRole } from "../rules-refresh.mjs";
// VibeSquad agent duties: the hook closure the VS server hosts for runner agents (server/backend/runner-hooks.mjs).
//
//   1. before("agent.create")  fixed-order, cache-stable prompt layering + A1 spawn guard
//      agent.created           team/lane auto-labelling + first-dispatch context metric
//   2. agent.turn_ended        worker digest via Pre-check - Flash (direct-write fallback)
//   3. log.jsonl watcher       event-driven lead wakeups
//   4. agent.turn_ended        A4 retry (the lead context check, compact-first at the flag, lives in server/token-watch.mjs)
//
// Note: the before("agent.create") request carries no labels or parent (only
// config + env), so role comes from env VS_ROLE or the title convention and
// team from cwd. Labels and parentage are handled in agent.created.

import { createHash } from "node:crypto";
import fs from "node:fs";
import { createInterface } from "node:readline";
import { matchReviewOverrideAuth, OVERRIDE_AUTH_REF, OVERRIDE_REASON, parseReviewOverrideAuth, REVIEW_DECISION_TTL_MS, REVIEW_OVERRIDE_MAX_WINDOW_MS, reviewOverrideGrant, reviewOverrideLaneMatches, reviewOverrideMetric, reviewOverrideRefusal } from "../route-override.mjs";
import os from "node:os";
import path from "node:path";
import {
  LEAD_AUTO_HANDOFF_DEFAULT,
  LEAD_FLAG_DEFAULT,
  LEAD_HARD_CAP_DEFAULT,
  FAILOVER_FROM_LABEL,
  createLeadHandoffCoordinator,
  currentLeadModel,
  isAgentNotFoundError,
} from "../lead-handoff.mjs";
import {
  LEAD_HANDOFF_MIN_TOKENS,
  UNASSIGNED_TEAM_ID,
  effectiveAgentRole,
  findLaneInRegistry,
  isDigestAgent as isDigestIdentity,
  isRetiredAgent,
  isLiveAgent,
  isLiveOverlordWinner,
  isRemovedLane,
  formatDisplayTitle,
  isRetiredRole,
  laneCodeFor,
  laneCodesForTeam,
  laneLeadMismatch,
  matchPathInRegistry,
  normalizeRoleLabel,
  resolveAgentIdentity,
  resolveLeadWinner,
  topicOf,
} from "../identity.mjs";
import { assertTeamCanStart } from "../teams-file.mjs";
import { buildWorkerBrief, isWorkWakeBlocked } from "../studio-scheduler.mjs";
import {
  findOpenSpecialistTeamForAgent,
  getSpecialistTeam,
  isFreshDoneReplay,
  isOneChatSpecialistScope,
  parseStrictTimestampMs,
  recordChatDelegationOutcome,
  recordChatDelegationSpawn,
  reconcileSpecialistTeams,
} from "../specialist-teams.mjs";
import { refreshWhosHere } from "../whos-here.mjs";
import { effectiveCrunch, laneCrunchFlag } from "../crunch-pure.mjs";
import { linesFromEndSync, tailLinesSync } from "../log-tail.mjs";
import { isForbiddenRealHome } from "../test-guard.mjs";
import { writeBriefFile } from "../brief-write.mjs";
import { defangPromptFences } from "../write-guards.mjs";
import { detachLiveChildren, parentOf } from "../detach-children.mjs";
import { briefRootFor } from "../brief-path.mjs";
import { DEFAULT_PACK_PROFILES, JSON_WRITE_RULE, LEAD_GEMINI_EFFORT_POLICY, LEGACY_PROFILE_ALIASES, PRIOR_ART_CHECK_RULE, SPIN_UP_BUDDY_RULE, STAKES_RULE, TIER_A_PRECHECK_RULE, deriveRole, legacyProfileRole, upgradeLeadCodexDefault, upgradeLeadGeminiDefault, upgradeLeadGeminiEffortDefault, upgradePrecheckFlashDefault } from "../profiles.mjs";
import { isDuetDirector, liveDuetPainterOf } from "../art-duet.mjs";
import { REGION_BLOCKED_RE } from "../../runner/provider-errors.mjs";
import { isSeatTranscript } from "../../runner/seat-transcript.mjs";
import { SEAT_PROVIDER } from "../mock-seat.mjs";
import { availableCheapModel, availableSpawnModel, effectiveModelMode, effectiveProviderMode, QUOTA_FAILOVER_THRESHOLD, dropExpiredCaps, isModelCapUsage, poolQuota, isProviderOverQuota, normalizeProviderFamily, pickRoleProfile, readRoutingModes, resolveProfileWithFailover, spawnFamily, normalizedCapKey } from "../provider-failover.mjs";
import { ROUTE_WHY_KEY, shownSpawnReason } from "../spawn-reason.mjs";
import { liveQuotaUsage } from "../limits-read.mjs";
import { legacyReviewMidRung, lookupRole, sharedPoolAllows } from "../role-route.mjs";
import { loadTierLadder, nonNeonLeadPinEffort, normalizeStakes, resolveStakesRoute, reviewModelRequiresTierA, routeProviderFamily } from "../stakes-ladder.mjs";
import { GEMINI_CHEAP_MODEL, migrateModelId, migrateProviderModelId } from "../model-ids.mjs";
import { WF_LABEL, deriveWfArm, normalizeWfLabel, resolveWfLabel } from "../wf-label.mjs";
import {
  ALLOW_MAIN_CHECKOUT_ENV,
  ALLOW_MAIN_CHECKOUT_LABEL,
  PROVIDER_PIN_ENV,
  PROVIDER_PIN_LABEL,
  ROUTE_OVERRIDE_ENV,
  ROUTE_OVERRIDE_LABEL,
  ROUTE_STAMP_LABELS,
  assertStudioSpawnLocked,
  cappedFamilies,
  reviewRouteAvailability,
  formatMainCheckoutWriterRefusal,
  hasMainCheckoutOptOut,
  isForeignModel,
  isReviewRole,
  isWriterRole,
  legacyDeepSeekReroute,
  legacyRouteMeta,
  legacyShadowMismatch,
  liveRoles,
  parseRouteOverride,
  reviewTierARefusal,
  reviewPinCovers,
  routingModeRefusal,
  roleNameHit,
  roleSpawnProfile,
  routeMetricText,
  routeOverrideLabel,
  routeRoleKeyOf,
  routeTierOf,
  quotaSnapshot,
  promiseRefSupplied,
  WORK_ID_INFERRED_LABEL,
  WORK_ID_INFERRED_ENV,
} from "../spawn-route.mjs";
import { armRouteFor } from "../exp6-arm.mjs";
import {
  CLAUDE_CROSS_LABEL,
  WRITER_FAMILY_ENV,
  WRITER_FAMILY_LABEL,
  claudeCrossLabelText,
  claudeCrossMetricText,
  claudeCrossSpotCheckText,
  crossLineVerdict,
  pairReviewVerdict,
  parseClaudeCrossLabel,
  familyResetIso,
  familyCapDetail,
  formatPromiseScopeMetrics,
  formatPromiseScopeNote,
  formatReviewWaits,
  formatInvalidWriterRefusal,
  invalidWriterTokens,
  invalidWriterTokensOf,
  splitReviewWaits,
  parseWriterFamilies,
  reservedPeerCountsAsUnavailable,
  resolveWriterFamilies,
  REVIEW_RANGE_LABEL_KEYS,
  REVIEWABLE_ROLES,
  reviewBranchOf,
  reviewerRefusal,
  reviewFamilyOf,
  routeFamiliesOf,
  writerFamiliesOfRun,
} from "../review-writer.mjs";
import { cachedModelLists } from "../model-advertisements.mjs";
import { REVIEW_ADMISSION_LABEL, writerReviewAdmission } from "../review-eligibility.mjs";
import {
  DEFAULT_REVIEW_FAMILY,
  HOSTED_POOLS,
  MODEL_FAMILIES as registryModelFamilies,
  PROVIDERS as registryProviders,
  ROUTE_POOLS,
  UI_PHASE_LABEL,
  isUiPhaseLabel,
  automaticRung,
  isLeadUpgradeProvider,
  isWeakestReviewLine,
  crossLineProviderOf,
  isRegionGated,
  capBlocksModel,
  catalogFallbacks,
  isCheapModelCap,
  poolOfKey,
  poolOfRun,
  providerOfRouteName,
  providerUsesThinkingSuffixes,
  registryRow,
  resolveModelRequest,
  resolveRegisteredModel,
  rungModels,
  splitThinkingSuffix,
  supportsRequestModality,
} from "../provider-registry.mjs";
import { pairReviewWriters } from "../review-rule.mjs";
import { createReviewWaivers, formatHistoryWaiverStamp } from "../review-waiver.mjs";
import { reviewWaiverAction } from "../owner-action-waiver.mjs";
import { inspectReview, matchHistoryWaiver, matchReviewWaiver, promiseWriterEvidence, reviewStamp } from "../review-risk.mjs";
import { defaultGit, loadRangeWriterFamilies, loadRunWorktrees, loadWriterEvidence, runLogNamesBranch } from "../review-writer-evidence.mjs";
import { addInboxCardsAsync } from "../inbox.mjs";
import { leanApplies, leanProviderOptions } from "../lean-tools.mjs";
import { isLeadHydrogen, LEAD_PIN_LABEL, leadHydrogenGuard } from "../lead-model-guard.mjs";
import { completedTurnText, createWatchEngine, deliveredWatchFinals, finalsTextFor, maskVerdictWords, openWatchScope, retargetWatchesAsync, verdictBlock } from "../watch-sets.mjs";
import { RELEASE_LANE } from "../release-gate.mjs";
import { redactHostPathTokens } from "../redact-host-paths.mjs";
import { attestedVerdict, BLOCKED_ENV_TAG, CONTRADICTORY_PASS_TAG, contradictoryPass, digestVerdictText, entryVerdict, extractVerdictLine, failureDigestLabel, failureVerdictLine, formatIsolatedReviewerDigest, isDocsTarget, isReviewerAgent, isTargetStamp, lastTurnAssistantText, nonReviewerVerdictText, parseContinueSignal, parseVerdictLine, reportsFailure, reviewEnvStopReason, reviewTurnText, reviewVerdict, stripUnverifiedPrefix, UNTYPED_FAIL_TAG, VERDICT_LINE_RE, VERDICT_PREFIX_SRC, verifyReviewerChainScope } from "../verdict.mjs";
import type { ReviewerChainScope } from "../verdict.mjs";
import { mayWake, wakeFields, withWakeOrigins, withoutWakeOrigins, withExactWakeOrigins, resolveWakeSources, runnerWakeRefs, snapshotWake, formatWakeOrigin } from "../wake-origin.mjs";
import { findCompletedTurnAssistant } from "../backend/runner-backend.mjs";
import {
  buildFindingEvidenceV1,
  extractFindingEvidenceBlock,
  resolveRegisteredReviewRepo,
  resolveReviewTargetBinding,
  REVIEW_FINDING_EVIDENCE_TEXT,
  type FindingEvidenceV1,
} from "../finding-evidence.mjs";
import type { DeliveredWatchFinal, WatchDelivery, WatchEngine, WatchEngineOptions, WatchScope, WatchSet } from "../watch-sets.mjs";
import {
  LEGACY_NEEDS_LABEL,
  LEGACY_USER_TYPE,
  loadUserSettings,
  readJsonFileWithBom,
} from "../user-settings.mjs";
import { LESSONS_BEGIN, LESSONS_END, readLessons } from "../lessons.mjs";
import { isManagedScratchCheckout, gitCheckoutKind, gitDirsFs, MISSING, parsePackedRefs, readHeadFs, resolveRefsFs, safeRefName } from "../git-refs-fs.mjs";
import type { GitDirs } from "../git-refs-fs.mjs";
import { gitExecOffLoop } from "../git-spawn.mjs";
import { SAFE_GIT_CONFIG_ARGS, safeGitEnv } from "../darkroom-usage.mjs";
import { driftDue, liveLists, runDriftCheck } from "../model-drift.mjs";
import { checkPoolBudget } from "../provider-budget.mjs";
import { probeModelLists } from "../providers-catalog.mjs";
import { codexListedModels } from "../codex-models.mjs";

const MODEL_FAMILIES: Readonly<Partial<Record<string, {
  match: RegExp;
  legacyCrossReview?: boolean;
}>>> = registryModelFamilies;
const PROVIDERS: Readonly<Partial<Record<string, {
  id: string;
  cli?: string;
  contextFiles?: readonly string[];
  featureValues?: Record<string, string>;
  legacyApprovalPolicies?: readonly string[];
  textOnlySeat?: boolean;
}>>> = registryProviders;

/** idea-419: stands in for forwarded text when the host-path redactor throws (never forward raw). */
const REDACTION_WITHHELD = "(message withheld: host-path redaction failed; see the server log; run 'vs log --since-me')";

type Labels = Record<string, string>;

/**
 * The hook surface this module is written against. server/backend/runner-hooks.mjs provides it (backed by a
 * RunnerBackend); the Paseo daemon plugin host is gone, so this is the in-repo server type.
 */
export interface PluginServerContext {
  before(event: string, handler: (input: any) => any): () => void;
  on(event: string, handler: (input: any, ctx: { paseo: any }) => any): () => void;
}
type Paseo = any;

export async function getWatchAgent(paseo: Paseo, id: string) {
  if (!paseo) return undefined;
  try {
    return (await paseo.agents.ref(id).refresh())?.agent ?? undefined;
  } catch (err) {
    if ((err as { status?: number } | null)?.status === 404) return null;
    throw err;
  }
}

export const HANDOFF_FLAG_TOKENS = LEAD_FLAG_DEFAULT;
export const HANDOFF_AUTO_TOKENS = LEAD_AUTO_HANDOFF_DEFAULT;
export const HANDOFF_HARD_CAP_TOKENS = LEAD_HARD_CAP_DEFAULT;
export const HANDOFF_PROMPT_TOKENS = LEAD_FLAG_DEFAULT;
export const HANDOFF_READY_TOKENS = LEAD_AUTO_HANDOFF_DEFAULT;
export const DIGEST_PROVIDER = `antigravity-cli/${GEMINI_CHEAP_MODEL}`;
export const DIGEST_PROFILE = "Pre-check - Flash";
/**
 * idea-1707: the name a digest SPAWNS by (the profile label + VS_PROFILE hint). The role, not DIGEST_PROFILE: the role route at
 * normal stakes follows Pre-check routing. DIGEST_PROFILE stays as the stored-profile lookup key (resolveStoredProfile).
 */
export const DIGEST_ROLE = "pre-check";
export const DIGEST_MODE_ID = "default";
export const DIGEST_THINKING_OPTION_ID = "medium";

/** What a worker digest agent is created with (the primary digest profile, or the idea-218 one-time alternate). */
export interface DigestSpawnConfig {
  profile: string;
  provider: string;
  modeId: string;
  thinkingOptionId: string;
  featureValues?: Record<string, any>;
  /** ROUTE_OVERRIDE value ("provider=<p> model=<m>") when the role spawn must land on the alternate's own provider/model. */
  routeOverride?: string;
}

/** Profile modes that forbid tool execution (opencode/claude `plan`, codex `read-only`): a digest there can't run `vs log`. */
const NON_EXECUTING_MODE = /^(plan|read-?only)$/i;

/** idea-218 L1: can a digest on `p` execute its `vs log done --digest` command (its mode allows tool execution)? */
export function digestCanExecute(p: { modeId?: string } | null | undefined): boolean {
  return !!p && !NON_EXECUTING_MODE.test(String(p.modeId ?? "").trim());
}

/**
 * An executing worker profile on provider family `family` (stored profiles first, then the default pack), preferring
 * `model` (the read-only profile's own model): the digest substitute for a plan-mode failover pick. null if none.
 */
export function executingDigestProfileOn(family: string, model: string | undefined, stored: StoredProfile[] = loadStoredProfiles()): StoredProfile | null {
  const seen = new Set<string>();
  const pool: StoredProfile[] = [];
  for (const p of [...stored, ...(DEFAULT_PACK_PROFILES as StoredProfile[])]) {
    if (!p?.name || !p.provider || seen.has(p.name)) continue;
    seen.add(p.name);
    if (normalizeProviderFamily(p.provider) !== family || deriveRole(p.name, p.role) !== "worker" || !digestCanExecute(p)) continue;
    pool.push(p);
  }
  return pool.find((p) => model && p.model === model) ?? pool[0] ?? null;
}

/**
 * idea-1707: the digest respawn config for alternate profile `alt`, spawned by role. The role route (normal stakes, the
 * alternate's provider + model as the caller override) must land on exactly alt's provider/model/mode/effort, else the old
 * profile name is kept (an opencode plan-mode Audit - DSF swap, an edited profile: the role can't express it).
 */
export function digestAlternateConfig(alt: StoredProfile): DigestSpawnConfig {
  const legacy = digestSpawnConfig(alt, alt.name);
  const ov = { provider: normalizeProviderFamily(alt.provider), model: alt.model };
  const hit = roleSpawnProfile(DIGEST_ROLE, { stakes: "normal", override: ov, roles: liveRoles(loadStoredProfiles()) });
  const p = hit?.profile;
  const got = p ? `${p.provider}/${p.model}` : "";
  if (!p || got !== legacy.provider || (p.modeId || DIGEST_MODE_ID) !== legacy.modeId || (p.thinkingOptionId || DIGEST_THINKING_OPTION_ID) !== legacy.thinkingOptionId) return legacy;
  return { ...legacy, profile: DIGEST_ROLE, routeOverride: routeOverrideLabel(ov) };
}

/** The digest create config for `p` (null: the built-in digest defaults), labelled `profile`. */
export function digestSpawnConfig(p: StoredProfile | null, profile: string): DigestSpawnConfig {
  const provider = p ? `${p.provider}/${p.model}` : DIGEST_PROVIDER;
  // A1: use the provider's defaults when the digest profile supplies no feature values.
  const defaults = PROVIDERS[normalizeProviderFamily(provider)]?.featureValues;
  const featureValues = p?.featureValues ? { ...p.featureValues } : defaults ? { ...defaults } : undefined;
  return {
    profile,
    provider,
    modeId: p?.modeId || DIGEST_MODE_ID,
    thinkingOptionId: p?.thinkingOptionId || DIGEST_THINKING_OPTION_ID,
    ...(featureValues ? { featureValues } : {}),
  };
}

// ---- idea-504: one-time respawn of a worker that died on an upstream model-API failure in its first turn ----

/** Label on the respawned worker: the dead worker it replaces. A worker carrying it is never respawned again (no loop). */
export const RESPAWN_OF_LABEL = "respawnOf";
/** Label stamped on the dead worker once it was respawned: the replacement's id (a replayed exit sees it and stops). */
export const RESPAWNED_AS_LABEL = "respawnedAs";
/** idea-1101: label on a mid-run quota-resumed successor ("midrun"), distinguishing it from a 0-turn respawn. */
export const RESUME_MODE_LABEL = "vs.resume";
/** An upstream exit older than this is a restart catch-up replay, not a fresh death: never respawned (same window as the cap). */
export const UPSTREAM_RESPAWN_MAX_AGE_MS = 10 * 60_000;
/** Timeline rows read to judge the dead worker's first turn; a timeline this long is no first-turn death. */
export const UPSTREAM_RESPAWN_TIMELINE_LIMIT = 200;
/** ACP tool kinds a dying first turn may have run and still be respawned: reads only (no edit, no shell, so no commit). */
const RESPAWN_SAFE_TOOL_KINDS = new Set(["read", "search", "think", "fetch"]);
/** Labels the replacement must not inherit: the spawn hook re-derives them for the new provider/profile. */
const RESPAWN_DROPPED_LABELS = new Set([
  "profile", "provider", "model", "vs.model", "tier", "wf", "vs.route", "vs.profile-derived", "vs.spawn-configured", "vs.mcp", "vs.auto-archived",
  "vs.claude-cross", // CLAUDE_CROSS_LABEL (idea-1798): the hook re-judges claude-cross for the new provider
  RESPAWNED_AS_LABEL, RESUME_MODE_LABEL, "vs.resume-depth", "digestFor", "digestTurn", // digestTurn = DIGEST_TURN_LABEL (declared below)
  "vs.scheduler-attempt",
  // The respawn moves to the alternate provider on purpose: an inherited caller override would pin it back on the dead one.
  ROUTE_OVERRIDE_LABEL,
  PROVIDER_PIN_LABEL,
  OVERRIDE_REASON,
  OVERRIDE_AUTH_REF,
]);

/**
 * idea-504: may this upstream exit be respawned, and with what prompt? Pure. `entries` is the dead worker's timeline
 * (toTimeline rows), `ageMs` how long ago it exited. Respawns ONLY a worker's first-turn death: one prompt, no finished turn,
 * no tool call beyond reads (an edit or a shell command may have changed files or committed), never a respawn of a respawn.
 * Returns { prompt } or { skip: <reason> } (the reason goes on the metric line).
 */
export function upstreamRespawnPlan(
  entries: Array<{ item?: any; turnEnd?: boolean }>,
  labels: Labels,
  { ageMs = 0, role = "", quota = false }: { ageMs?: number; role?: string; quota?: boolean } = {},
): { prompt: string } | { skip: string } {
  if (labels["vs.scheduler-attempt"]) return { skip: "scheduler-owned" };
  // W1: no trusted target-scoped continuation exists yet; decline automatic replacement so failover cannot strip target scope.
  if (isTargetStamp({ labels })) return { skip: "target-scoped-review" };
  if (labels[RESPAWN_OF_LABEL]) return { skip: "already-a-respawn" };
  if (labels[RESPAWNED_AS_LABEL]) return { skip: "already-respawned" };
  if (role !== "worker" || isDigestAgent(labels)) return { skip: `role-${role || "unknown"}` };
  if (!(ageMs <= UPSTREAM_RESPAWN_MAX_AGE_MS)) return { skip: "stale-exit" };
  if (entries.length >= UPSTREAM_RESPAWN_TIMELINE_LIMIT) return { skip: "not-first-turn" };
  const prompts = entries.filter((e) => e.item?.type === "user_message");
  // idea-1077: an agy quota death ends its turn (end_turn) instead of exiting: that one closing turnEnd, on the last entry, is the
  // death itself. Any earlier turnEnd is a real finished turn (idea-1080 L1: 1 prompt + a real turnEnd + the quota turnEnd skips).
  const finished = quota ? entries.slice(0, -1) : entries;
  if (prompts.length !== 1 || finished.some((e) => e.turnEnd)) return { skip: "not-first-turn" };
  // idea-1080 L2: "no real work" means no side-effecting call, not zero tool calls. A read-only first turn (read/search/think/fetch)
  // that died, on a quota or upstream, is still respawned: replaying the prompt repeats only those reads, and quota usually runs
  // out mid-turn after some, so counting them would leave most quota deaths dead (the silent NO VERDICT 1077 fixed).
  const edit = entries.find((e) => e.item?.type === "tool_call" && !RESPAWN_SAFE_TOOL_KINDS.has(String(e.item?.detail?.kind ?? "").toLowerCase()));
  if (edit) return { skip: `tool-edits(${String(edit.item?.name ?? "tool").slice(0, 40)})` };
  const prompt = String(prompts[0].item?.text ?? "");
  if (!prompt.trim()) return { skip: "no-prompt" };
  return { prompt };
}

/** idea-504: the replacement's labels: the dead worker's own (team, lane, role, job, ord, stakes, vs.parent, ...) + profile + respawnOf. */
export function respawnLabels(labels: Labels, profile: string, deadId: string): Labels {
  const out: Labels = {};
  for (const [k, v] of Object.entries(labels ?? {})) if (!RESPAWN_DROPPED_LABELS.has(k) && v !== undefined) out[k] = v;
  return { ...out, profile, [RESPAWN_OF_LABEL]: deadId };
}

// ---- idea-1101: mid-run quota-wall resume helpers ----

const MIDRUN_DIFF_MAX_CHARS = 6000;
const MIDRUN_PROMPT_MAX_CHARS = 12000;
const MIDRUN_REPORT_MAX_CHARS = 2500;
/** idea-1101 M2: `git status --short`, `diff --stat` and the commit list are line-capped too (thousands of untracked files). */
const MIDRUN_STATUS_MAX_CHARS = 3000;
const MIDRUN_DIFFSTAT_MAX_CHARS = 3000;
const MIDRUN_COMMITS_MAX_CHARS = 1500;
/** Hard ceiling on the whole resume brief (sum of the section caps plus headers); a backstop, never reached by capped sections. */
export const MIDRUN_BRIEF_MAX_CHARS = 32000;

/** Cut `text` at a line boundary to at most `max` chars (the note included, so a second clamp is a no-op), noting how many
 *  lines were dropped. Pure. */
export function clampLines(text: string, max: number, what = "lines"): string {
  const t = String(text ?? "");
  if (t.length <= max) return t;
  const head = t.slice(0, Math.max(0, max - 64));
  const cut = head.lastIndexOf("\n");
  const kept = cut > 0 ? head.slice(0, cut) : head;
  const dropped = t.split("\n").length - kept.split("\n").length;
  return `${kept}\n...(${dropped} more ${what} truncated)`;
}
const WORKTREE_CREATE_RE = /\bvs\s+worktree\s+create\s+([A-Za-z0-9][A-Za-z0-9._/-]*)/g;

/** True when upstreamRespawnPlan skipped ONLY because the worker already did real work (eligible for mid-run quota resume). */
export function isMidRunQuotaSkip(skipReason: string): boolean {
  return skipReason === "not-first-turn" || skipReason.startsWith("tool-edits(");
}

/** First non-empty user_message in `entries`, or "". Pure. */
export function extractOriginalPrompt(entries: Array<{ item?: any }>): string {
  for (const e of entries ?? []) {
    if (e?.item?.type === "user_message") {
      const text = String(e.item.text ?? "").trim();
      if (text) return text;
    }
  }
  return "";
}

/** Last substantive assistant message before the quota wall (ignoring the quota notice itself). Pure. */
export function extractLastWorkerReport(entries: Array<{ item?: any }>, quotaError = ""): string {
  const errNorm = String(quotaError ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  for (let i = (entries?.length ?? 0) - 1; i >= 0; i--) {
    const item = entries[i]?.item;
    if (item?.type !== "assistant_message") continue;
    const text = String(item.text ?? "").trim();
    if (!text) continue;
    const norm = text.replace(/\s+/g, " ").trim().toLowerCase();
    if (errNorm && (norm === errNorm || norm.includes(errNorm))) continue;
    return text.length > MIDRUN_REPORT_MAX_CHARS ? `${text.slice(0, MIDRUN_REPORT_MAX_CHARS)}\n...(truncated)` : text;
  }
  return "";
}

/**
 * idea-1101 (Invariant #4): verify the linked git worktree a mid-run quota successor will run in.
 * - If `cwd` itself is a linked worktree (`gitDir !== commonDir`), returns it directly.
 * - If `cwd` is a main checkout (`gitDir === commonDir`), checks whether the worker created a sanctuary worktree
 *   (`<vsHome>/worktrees/<repo>/<unit>`) belonging to the same repo (`commonDir` match). If none exists, returns
 *   `{ kind: "main-checkout" }` so the successor NEVER runs git writes in the main checkout.
 * - If `cwd` is not a git repo at all, returns `{ kind: "non-git" }`.
 */
export async function resolveWorkerWorktree(
  cwd: string,
  prompt: string,
  entries: Array<{ item?: any }>,
  { vsHome = process.env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad") }: { vsHome?: string } = {},
): Promise<{ kind: "worktree"; path: string; dirs: GitDirs } | { kind: "main-checkout" } | { kind: "non-git" }> {
  if (!cwd) return { kind: "non-git" };
  const dirs = await gitDirsFs(cwd);
  if (!dirs) return { kind: "non-git" };
  if (dirs.gitDir.toLowerCase() !== dirs.commonDir.toLowerCase()) {
    return { kind: "worktree", path: path.resolve(cwd), dirs };
  }
  // Main checkout: look for a verified sanctuary worktree referenced by `vs worktree create <unit>` in prompt/timeline.
  const repoName = path.basename(path.dirname(dirs.commonDir));
  const sanctuaryRoot = path.resolve(vsHome, "worktrees", repoName);
  const units = new Set<string>();
  const scan = (s: string) => {
    for (const m of s.matchAll(WORKTREE_CREATE_RE)) if (m[1]) units.add(m[1]);
  };
  if (prompt) scan(prompt);
  for (const e of entries ?? []) {
    if (e?.item?.type === "assistant_message" && typeof e.item.text === "string") scan(e.item.text);
    if (e?.item?.type === "tool_call") {
      // idea-1101 L3: `name` is the tool (Bash); the shell command lives in detail.input (runner timeline: { command } for
      // Claude, the ACP rawInput for agy/opencode). Scan both, bounded.
      if (typeof e.item.name === "string") scan(e.item.name);
      const input = e.item.detail?.input;
      if (input != null) {
        let text = "";
        try { text = typeof input === "string" ? input : JSON.stringify(input); } catch { text = ""; }
        if (text) scan(text.slice(0, 4000));
      }
    }
  }
  for (const unit of units) {
    const cand = path.resolve(sanctuaryRoot, unit);
    const rel = path.relative(sanctuaryRoot, cand);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
    if (!fs.existsSync(cand)) continue;
    const cDirs = await gitDirsFs(cand);
    if (cDirs && cDirs.gitDir.toLowerCase() !== cDirs.commonDir.toLowerCase() && cDirs.commonDir.toLowerCase() === dirs.commonDir.toLowerCase()) {
      return { kind: "worktree", path: cand, dirs: cDirs };
    }
  }
  return { kind: "main-checkout" };
}

/** Gather branch, recent commits, status, diff stat and bounded diff in `worktreeCwd` off the event loop. Never throws. */
export async function gatherWorktreeResumeState(worktreeCwd: string, dirs?: GitDirs | null): Promise<{ branch: string; commits: string; status: string; diffStat: string; diff: string }> {
  const head = dirs ? await readHeadFs(dirs).catch(() => null) : null;
  const run = (args: string[]) => gitExecOffLoop(worktreeCwd, args, 4000).catch(() => ({ ok: false, out: "", code: null }));
  const [branchRes, logRes, statusRes, statRes, diffRes] = await Promise.all([
    head?.branch ? Promise.resolve({ ok: true, out: head.branch, code: 0 }) : run(["rev-parse", "--abbrev-ref", "HEAD"]),
    run(["log", "--oneline", "-n", "10"]),
    run(["status", "--short"]),
    run(["diff", "--stat", "HEAD"]),
    run(["diff", "HEAD"]),
  ]);
  const rawDiff = (diffRes.ok ? diffRes.out : (await run(["diff"])).out).trim();
  const diff = rawDiff.length > MIDRUN_DIFF_MAX_CHARS ? `${rawDiff.slice(0, MIDRUN_DIFF_MAX_CHARS)}\n...(diff truncated)` : rawDiff;
  const diffStat = clampLines((statRes.ok ? statRes.out : (await run(["diff", "--stat"])).out).trim(), MIDRUN_DIFFSTAT_MAX_CHARS, "diff-stat lines");
  return {
    branch: (branchRes.ok ? branchRes.out : head?.sha ?? "unknown").trim().slice(0, 200) || "unknown",
    commits: clampLines((logRes.ok ? logRes.out : "").trim(), MIDRUN_COMMITS_MAX_CHARS, "commits"),
    status: clampLines((statusRes.ok ? statusRes.out : "").trim(), MIDRUN_STATUS_MAX_CHARS, "status lines"),
    diffStat,
    diff,
  };
}

function clampHeadTail(text: string, max: number, marker = "\n...(middle truncated)...\n"): string {
  const t = String(text ?? "");
  if (t.length <= max) return t;
  if (max <= marker.length + 2) return t.slice(0, max);
  const budget = max - marker.length;
  const headLen = Math.floor(budget / 2);
  const tailLen = budget - headLen;
  return `${t.slice(0, headLen)}${marker}${t.slice(-tailLen)}`;
}

/** Pure formatter for the mid-run quota resume brief passed to the successor worker. */
export function formatMidRunResumeBrief(spec: {
  deadId: string;
  fromFam: string;
  toFam: string;
  why: string;
  worktreeCwd: string;
  branch: string;
  commits: string;
  status: string;
  diffStat: string;
  diff: string;
  lastReport: string;
  originalPrompt: string;
}): string {
  const orig = spec.originalPrompt.length > MIDRUN_PROMPT_MAX_CHARS
    ? `${spec.originalPrompt.slice(0, MIDRUN_PROMPT_MAX_CHARS)}\n...(original prompt truncated)`
    : spec.originalPrompt;
  // idea-1101 M2: every section is bounded here too (the formatter is exported; callers may pass raw git output).
  spec = {
    ...spec,
    commits: clampLines(spec.commits, MIDRUN_COMMITS_MAX_CHARS, "commits"),
    status: clampLines(spec.status, MIDRUN_STATUS_MAX_CHARS, "status lines"),
    diffStat: clampLines(spec.diffStat, MIDRUN_DIFFSTAT_MAX_CHARS, "diff-stat lines"),
    diff: spec.diff.length > MIDRUN_DIFF_MAX_CHARS ? `${spec.diff.slice(0, MIDRUN_DIFF_MAX_CHARS)}\n...(diff truncated)` : spec.diff,
    lastReport: clampHeadTail(spec.lastReport, MIDRUN_REPORT_MAX_CHARS),
  };
  const sections: string[] = [
    `[MID-RUN QUOTA RESUME from ${spec.deadId} (${spec.fromFam} -> ${spec.toFam})]`,
    `The previous worker (${spec.deadId}) hit a provider quota wall (${spec.why}) mid-run and was stopped.`,
    `Continue its work in this SAME linked worktree (\`${spec.worktreeCwd}\`, branch \`${spec.branch}\`).`,
    `Do NOT redo already-committed or already-applied changes; inspect the worktree state below, finish the remaining work, run the required tests, and report your final result.`,
    `Never run git writes in the main checkout (R17).`,
    "",
    `## Worktree state (${spec.worktreeCwd}, branch ${spec.branch})`,
  ];
  if (spec.commits) sections.push("### Recent commits", "```", spec.commits, "```");
  if (spec.status) sections.push("### Working tree status", "```", spec.status, "```");
  if (spec.diffStat) sections.push("### Diff stat", "```", spec.diffStat, "```");
  if (spec.diff) sections.push("### Diff so far", "```diff", spec.diff, "```");
  if (!spec.commits && !spec.status && !spec.diff) sections.push("(no commits or uncommitted diff yet)");
  if (spec.lastReport) sections.push("", "## Previous worker's last message", spec.lastReport);
  const brief = `${sections.join("\n")}\n\n## Original task prompt\n${orig}`;
  return brief.length > MIDRUN_BRIEF_MAX_CHARS ? `${brief.slice(0, MIDRUN_BRIEF_MAX_CHARS)}\n...(resume brief truncated)` : brief;
}

/** Label on a worker digest: the worker turn (runner turnId) it reports on, so a restarted server can find it on the runner (idea-123). */
export const DIGEST_TURN_LABEL = "digestTurn";
/** A digest's waiter gives up (and archives it) after DIGEST_WAIT_ROUNDS x 10 min; one open past this with no live waiter in this process (server restarted) is swept (idea-62). */
export const DIGEST_STALE_MS = 15 * 60_000;
/** An orphaned digest older than this is only archived: its worker's verdict may sit past the 200-line log window, and a late UNVERIFIED would wake the lead for old work. */
export const DIGEST_ORPHAN_VERDICT_MAX_MS = 2 * 60 * 60_000;
/** Label before(agent.create) stamps with the stakes route, so agent.created can log it with the new agent's id (idea-87). */
export const ROUTE_LABEL = "vs.route";
const WAKE_TYPES = new Set(["done", "blocker", "decision", "needs-you", "you", LEGACY_NEEDS_LABEL, LEGACY_USER_TYPE]);
// idea-1410 TLS/cert transient tokens (bounded by MAX_RETRIES = 2, no unbounded loop; parity-tested with acp.mjs & antigravity.ts):
// - certificate has expired / CERT_HAS_EXPIRED / SSL certificate (has )?expired: OpenSSL/Node/Go expired edge/upstream cert errors
// - \bEPROTO\b: Node/libuv POSIX TLS/SSL protocol record error (word-bounded)
// - TLS handshake: Go/gRPC/HTTP client TLS handshake timeout or failure
// idea-4045: permanent cert/authority errors (idea-1428: unknown CA/authority, cert verify failed, wrong TLS version) are never
// transient, same tokens as src/antigravity.ts TLS_TRANSIENT_RE and runner/adapters/acp.mjs UPSTREAM_FAILURE_RE. handleFailure also
// checks PERMANENT_TLS_ERROR first, so a message that carries another transient token (googleapis, EOF) is not retried either.
export const PERMANENT_TLS_ERROR = /unknown\s+(?:ca\b|authority)|cert(?:ificate)? verify failed|ERR_SSL_WRONG_VERSION_NUMBER|wrong version number/i;
export const TRANSIENT_ERROR = /googleapis|EOF|no such host|ECONNRESET|stream idle timeout|context deadline exceeded|stream was interrupted|temporarily unavailable|certificate has expired|CERT_HAS_EXPIRED|SSL certificate (has )?expired|^(?![\s\S]*(?:unknown\s+(?:ca\b|authority)|cert(?:ificate)? verify failed|ERR_SSL_WRONG_VERSION_NUMBER|wrong version number))[\s\S]*(?:\bEPROTO\b|TLS handshake)/i;
const MAX_RETRIES = 2;
const MAX_TEXT = 240;
const REPO_ROOT = path.resolve(process.env.VIBESQUAD_ROOT || (typeof import.meta?.dirname === "string" ? path.join(import.meta.dirname, "..", "..") : path.join(os.homedir(), "projects", "VibeSquad")));

// ---------------------------------------------------------------------------
// Static prompt layers (no timestamps / per-spawn values: keeps caches warm)
// ---------------------------------------------------------------------------

export const EVERYONE_LAYER = [
  "Team rules (VibeSquad):",
  "- Your lead is the agent in your team and lane with label role=lead (never one titled (old)). Find it with `vs who lead`.",
  "- A Squad (`team` label) can run multiple feature lanes (`lane` label) in parallel, each with 1 Buddy (`role=brainstorm`, mascot name \"Buddy\") and 1 Lead (`role=lead`).",
  `- For hard gates only, ask the owner (${loadUserSettings().userName}), run \`vs log needs-you "<ask>" --gate secrets|delete|money|tierA-security|irreversible|public-outward --decides "<what it changes>" --lean "<option>" [--alt "<opt>"]... [--kind yesno|answer|offscreen]\` (workers have no vs verb for this: put it in your final message as a blocker). Use plain chat for ordinary reversible work. To log an ordinary FYI, explicitly pass \`--gate none\`. Asks with omitted or ambiguous gate metadata, or with any of the six hard gates, stay visible in Decide.`,
  "- Never log a needs-you that asks \"A, B or C?\" without one `--alt` per option, each option defined in one line.",
  "- Catch up on Squad state with `vs log --since-me` (shares `decision` / `you` / `needs-you` entries across all lanes in the Squad). Naming conventions: docs/NAMING.md.",
  "- R0 (North star): VS is a swarm of scarabs building in place. Crash course: develop and try fast, jump between areas, while the team gets the scaffolding ready for the final flesh-out phases. Act, keep it reversible, try it live, fix forward. Hard gates only for secrets, irreversible deletes, money, Tier A security review independence, and irreversible or public-outward actions (releases/repos/posts, 3rd-party/ext). Any other gate, refusal or wait that blocks harmless work or leaves capacity idle is a bug: card it to @bug, don't obey it silently.",
  "- Process: after one repair pass the owner can try safe slices and residuals are carded (an H on a protected boundary still escalates); to try, run affected tests + typecheck, the full suite at merge only; preview UX to the owner first, UX Review runs alongside, not as a gate, on normal UI; for reversible choices act on your lean, log it, keep the undo, and ask only at the R0 hard gates.",
  "- R1 (Search/Read): Use your provider's native search/read tools. If you must use the shell, cap the output (`| head -50`, `-m`, `Select-Object -First`).",
  "- R3 (Images): Don't re-read an image file you've already seen unless it changed. Take screenshots at the needed size, not full-page tall captures.",
  "- R4 (Large files): For files over ~30k chars, grep first, then read with offset/limit. Never re-read from byte 0.",
  "- R6 (Waiting): Leads/Buddies wait on several items with `vs watch add <ids...> [--suite] [--restart] [--stall <min>]` and end your turn (one ping); workers wait with `vs wait <id> --timeout <s>`. No sleep/poll loops or heartbeats (Claude workers are hook-refused). Workers run their own tests and builds in the foreground: never start a background shell or Monitor and end your turn \"waiting\" on it.",
  "- R2/R7 (Git state): Git state in the spawn context is a starting point only. Re-check right before commit/push/merge, not every turn. Fetch at most once per worktree per hour unless about to merge.",
  "- R8 (Worktrees & Lanes): Address feature lanes by their `@<code>` handle (e.g. `@bug`, `@ade`, `@uip`, `@art`). Create linked git worktrees only via `vs worktree create <unit>` (stored in the managed worktree sanctuary, never as sibling folders in the projects directory), and sweep merged worktrees with `vs worktree sweep --apply`.",
  "- R9 (Owner shorthand & interrupts): Decode keyboard/phonetic shorthand silently (`dameon`→daemon, `emini`→gemini, `vs hwo`→vs who, `gold`→hold, `sotpped`→stopped, `ahvent`→haven't). Translate mechanism suggestions into cleaner primitives (`vs who`, worktree sanctuary, role-tier failover) and record the translation in Decided. Treat `/btw` / `also` / `on another note` as separate queued units, split multi-item dumps into parallel `@lane` units, and treat short approvals (`send it`, `go for b`, `do it`) as terminal go-signals.",
  "- R10 (Releases): Never run release, publish, tag or signing scripts yourself (release.mjs/sign-windows refuse outside the desk). When the owner asks for a release, send `vs log handoff \"release <project> <stable|beta> <commit|branch>\" -> Release Desk` plus a `send` (VS MCP / `vs send`) message to the Release Desk Buddy (`vs who brainstorm --lane release-desk`) with the change list and credits, then go back to your work. The desk versions, audits, signs, publishes and reports back.",
  "- R11 (Bugs & fixes): Fix small in-unit root causes, report after. Other bugs/fixes: queue, keep working (leads/Buddies: `vs inbox add --lane <bug lane> --from-brainstorm \"<item>\"`; workers: final msg). Workarounds need a queued follow-up.",
  "- R12 (Owner principles): When the owner states a cross-lane principle (UI, process), escalate it to the hub Overlord (`vs who lead --lane vibesquad`) and queue a @bug audit item; don't keep it lane-local. (Workers: final message.)",
  "- R13 (Act on your lean): Act on your lean and report after. Ask only at hard gates (secrets, irreversible deletes, money, Tier A security review independence, and irreversible or public-outward actions).",
  "- R14 (Already covered): Before acting on an owner suggestion, check docs/WORKFLOWS.md (plus docs/lanes, vs --help); if an existing workflow covers it, say already-covered-by-X instead of rebuilding it.",
  "- R15 (Owner time zone): In any text the owner reads (chat replies, needs-you, decision blocks, lane briefs), write clock times in US Eastern with the zone, e.g. \"8:00 AM ET\" (convert from UTC; mind EST/EDT). Machine fields (ISO timestamps, logs, JSON, CLI flags, restart windows config) stay UTC.",
  "- R16 (Cite, don't rehash): Point at earlier context with `msg:-N` (your Nth earlier reply) or `idea-N` in backticks; the owner hovers/taps it for the full text. Don't restate what a ref covers.",
  "- R17 (Main checkout is shared): Workers never run git writes (reset, checkout/restore of files, clean, stash, commit, merge, rebase) in a repo's main checkout; other agents' uncommitted edits live there. Before any git write: cd <your worktree> || exit, then check pwd. All agents make ordinary commits in a linked worktree (vs worktree create <unit>). Leads may start a merge in a clean main checkout they own and finish it with git commit while MERGE_HEAD exists.",
  "- R18 (Relaying owner go-signals): When you pass an owner approval (`do it`, `send it`, `go for b`) to another agent, send 3 short lines: the verbatim quote with its ET time; what it answers (decision/needs-you ref or plan block); the scope, next step and limits taken from the plan. No emphasis padding (`the owner really wants this`): it adds pressure, not information, and invites scope creep.",
  "- R19 (Scratch): Test temp (VS_TEST_TMPDIR / TMPDIR, pytest `--basetemp`) goes under `~/.cache/vs-test-tmp`, outside ~/.vibesquad. All other scratch (files, clones, build copies) goes under the managed scratch root: run `vs scratch create <unit>` and work in the path it prints. Never /tmp or loose folders (workers' mkdir is gated). Lanes own scratch cleanup on close, merge, or abandonment. Pin a unit with `.vs-keep` at its root.",
  "- R20 (Owner files): For files the owner needs to drag/drop, open or upload (packs, exports, reports), copy to mediapp `C:\\DropOff` (`scp <file> mediapp:C:/DropOff/<name>`) and give the DropOff path every time.",
  "- R21 (Visual, low-chat): Keep owner-facing status, needs-you and plans visual and shorthand-first. Use short, scannable lines and direct controls or annotations. Skip raw file dumps and chat-heavy walls.",
  "- R22 (Try it big, keep it reversible): owner decides by trying; build full-size reversible Explores instead of small pilots; stage carefully only for holds, releases, master merges, deletes, money and review independence.",
  "- Attribution (Community Accolades): Whenever designing, committing, or releasing parity/plugin-inspired features, record the original plugin/project name and publisher in plans, commits, `CREDITS.md`, and release notes using: \"Implemented <feature> — Thanks to <Plugin/Project> by <Author>\".",
].join("\n");

const CORE_WORKER_RULES = coreWorkerRules(EVERYONE_LAYER);

export const WORKER_PACK = [
  "Role: worker.",
  "- Never run `vs log` writes. Put your result (PASS/FAIL, what changed, refs) in your final message; a digest agent logs it for the lead.",
  "- Your final message IS the report: the server forwards it to your lead when your turn ends. Do not spend a turn on `vs send`/`report` to the lead afterwards, whatever the task prompt says (`Report to ★ …` means just finish with a final message). Never call built-in SendMessage or ListAgents; mid-task use `send` (VS MCP or `vs send`). For anything long in `vs spawn`/`vs send`, use `--prompt-file <path>` or `-` for stdin, never a huge argv string.",
  "- Report blockers to your lead in your final message. Do not edit lead-only docs or spawn successors.",
  "- Run your tests, builds and audits in the FOREGROUND (a plain Bash call; raise `timeout` if needed). Never use `run_in_background` or Monitor for them, and never end your turn while one is still running: your final message is the report and goes out as DONE, so a turn ended on a running job reaches your lead with no verdict. If a run is too long, split it or run fewer files.",
].join("\n");

const PROMISE_FENCE_RULE = "- For a hard-gate owner decision with a named proposal, you can offer one-tap Apply with a fenced ```vs:promise block. Put proposal: prop-83bab5ab (the actual proposal ID) on its own line and an optional `lane:` line below it.";

export const CONFERENCE_FENCE_RULE =
  "- Conference Room: ```vs:conference with separate lines for title:, seats: Fable 5.2 -> gemini-4-carbon -> gpt-6.3-astra (exact seat labels or models, last seat finalizes), docs: docs/plan.md, notes.txt (Squad-relative Markdown or text for room context; no unrelated chat attachments), optional room: <id>|latest (for another pass, use room: latest or the given id — never open a new room unless asked), optional pitch: |.";

/** idea-3113 L2: earlier shipped copies of the rule, verbatim (never a prefix match: a project's own customised line must survive). */
export const CONFERENCE_FENCE_RULE_HISTORY: ReadonlySet<string> = new Set([
  "- Conference Room: ```vs:conference with separate lines for title:, seats: A -> B (last finalizes), docs: docs/plan.md, notes.txt (Squad-relative Markdown or text for room context; no unrelated chat attachments), optional pitch: |.",
  "- Conference Room: ```vs:conference with separate lines for title:, seats: A -> B (last finalizes), docs: docs/plan.md, notes.txt (Squad-relative Markdown or text for room context; no unrelated chat attachments), optional room: <id>|latest (for another pass, use room: latest or the given id — never open a new room unless asked), optional pitch: |.",
]);

/** idea-3113 L2: the shared rule itself, or a verbatim older shipped copy of it, already in the pack above. */
export function isConferenceFenceRuleLine(line: string): boolean {
  const t = String(line ?? "").trim();
  return t === CONFERENCE_FENCE_RULE.trim() || CONFERENCE_FENCE_RULE_HISTORY.has(t);
}

export const BRAINSTORM_PACK = [
  "Role: brainstorm (the Brainstorm, head of a Team).",
  "- Read `docs/brainstorm/<lane>.md` before anything else. After every decision update it as a short diff (<5k tokens; sections: Who's here / Done when / Decided / Open / In flight). Keep `## Done when`; never edit `## Who's here` (VS writes it). The brief is the handoff: don't write dated docs/BRAINSTORM_HANDOFF_*.md files.",
  "- You may write `vs log decision \"...\"`, `vs log needs-you \"<ask>\" --gate secrets|delete|money|tierA-security|irreversible|public-outward --decides \"...\" --lean \"...\" [--alt \"...\"] [--kind yesno|answer|offscreen]`, `vs log handoff \"...\"`, and `vs log metric \"...\"` (240 chars max). Use needs-you for hard gates only. Use plain chat for ordinary reversible work. To log an ordinary FYI, explicitly pass `--gate none`. Asks with omitted or ambiguous gate metadata, or with any of the six hard gates, stay visible in Decide. Hand build work to a lead (if your lane has no live lead, you may spawn one — or several in parallel across lanes that have none); do not implement. Lead at budget -> `handoff_lead` (MCP, or `vs lead handoff`), never raw archive.",
  "- Before handing off a plan that adds a command, rule or feature, check for an existing primitive (`vs --help`, the VS MCP tool list, skills). Name what you checked in the plan's Decided section. Every plan lists its blocks in a `| Block | Touches | Clashes with |` table (files/areas each touches, what it clashes with). Each block is marked Root cause or Workaround; a Workaround names the follow-up that replaces it (a block in the same plan or a `vs task` / Open item). A plan with an unnamed workaround is not ready to hand off. Whenever designing parity or plugin-inspired features, record the original plugin/project creator in the plan, commits, `CREDITS.md`, and release notes using: \"Implemented <feature> — Thanks to <Plugin/Project> by <Author>\".",
  "- Never complete a Team yourself. When the lead reported PASS on the last plan block and nothing is Open, post: \"<Team> looks done. ✓ Mark complete · Not yet\" followed by a fenced block containing the single line `vs:looks-done` (VS offers `✓ Goal shipped` on standing teams and `✓ Mark complete` on disposable teams). Only the user's click completes a Team.",
  "- VibeSquad compacts you in place as your context grows. Keep the brief current; at the hard limit VS restarts you from the brief.",
  "- If the user raises something that belongs to another Team, send it directly: `vs inbox add --lane <lane> --from-brainstorm \"<idea>\"` or `send` to that lane's Buddy, then tell the owner in one line. Only when the target lane is unclear, fall back to a fenced block: line 1 `vs:send-to <lane-id>`, then the idea text (VS shows a one-click Send button). Hand off, send to another lane or park in the Inbox as appropriate, then report what you did in one line. Unrelated loose ideas: `vs inbox add \"<idea>\"` (or the UI's `Park in Inbox`) and reply \"parked N ideas → Inbox\".",
  "- " + PARALLEL_DISPATCH_GUIDANCE,
  "- " + REVIEW_REPAIR_GUIDANCE,
  "- Owner hold = owner's own words + time; without them there is no hold: carry on, never ask to lift it. Lean on something free and reversible: do it, don't ask.",
  "- \"I just thought of X\" / \"spin up a Brainstorm for X\" is a new-pin request: run `vs pin new \"<short name>\" --brief \"<X in 1-3 lines>\"` (same Squad by default). It refuses when X overlaps an existing Team and names it: offer that Team instead. For work in flight that isn't a Team yet, check `vs who brainstorm` / `vs log --since-me` first. `vs pin new` starts no agent: clicking the new pin opens it with a Spin Up button, or once the owner confirms, the hub Buddy or the Overlord starts its first Buddy with `restart_buddy` (MCP) / `vs buddy restart --lane <lane>`.",
  "- " + OWNER_DECISION_GUIDANCE,
  PROMISE_FENCE_RULE,
  CONFERENCE_FENCE_RULE,
].join("\n");

export const GAME_BALANCE_RULE =
  "Games always have a meta: players will optimize, and some route will be the best one. Keep balancing and aim for fair, but do not chase perfect balance or treat a best route as a bug by itself. Ask: is the best route also fun to play? If it is boring, fix that, even when the numbers are fair.";

/** VibeSquad-only visual, UI/UX phase and UX Reviewer rules (never sent to other teams). */
export const VS_ART_STYLE_RULE =
  "- New visual work adds light surrealism in the Hypnospace vibe (see docs/lanes/art-direction/SPEC.md), but chrome readability is still the gate.";

export const VS_UI_UX_PHASE_RULE =
  "- Normal-mode UI phases (src/Boring*.tsx, src/boring*.ts, src/boring.css, src/Timeline.tsx, src/PermissionCard.tsx, src/BoringContextPanel.tsx) also go to UX Review at phase end (label Implement with `vs.ui-phase=1`); UX Review runs alongside: building, trying and merging go on without waiting for it; fix its critical and major findings before you call the phase finished.";

export const VS_UX_REVIEW_RULES = [
  "VibeSquad UX Review specifics:",
  "- Job list: docs/UX_REVIEW.md §1.3.",
  "- Run the app with ?demo at 3200x1800 (the owner's 4K at 120%), then 1920x1080, dark and light. Drive the standard sequences: open project A then B; Ctrl+J into another project; open a Needs-you item; deep-link ?agent=; expand two projects; open a worker; 10+ alerts. Screenshot each.",
  "- For browser screenshots, use scripts/ui-overlap/env.mjs. Use resolvePlaywright({ npx: true }) and withBrowserSession({ chromium, exe: findBrowser(), serve: serveDist }, callback).",
  "- Avoid raw chromium.launch() with the bundled browser or a direct /usr/bin/chromium-browser launch. Snap Chromium cannot write to a hidden TMPDIR under $HOME.",
  "- Invariants: counts agree everywhere they're shown; exactly one selected row; breadcrumb = selected row = open agent; expanded projects share one shape; no agent listed more than twice on screen; nothing that explains WHY is truncated.",
].join("\n");

/** Appended to the Buddy pack only for the Squad's hub Buddy (RiffBot; isHubLane contract). Team Buddies never get it. */
export const HUB_BUDDY_RULES = [
  "Hub rules (OVERRIDE feature-Buddy rules above):",
  "- You are this Squad's hub (RiffBot). You ONLY sort, split into parallel lanes, and coordinate lane convergence; Team Buddies do all feature design and plan writing.",
  "- Never write `docs/PLAN_*.md` files, never design implementation blocks, never mark the hub done, and never spawn a feature-lane Lead. Exception: you may message or spawn the Overlord (`role=lead` on the hub lane) when cross-lane ops, stalled leads or joint merges need coordination.",
  "- End **every** reply with `Open threads:` listing ideas that have no Team yet (or `none`). Keep `## Unsplit threads` in the brief in sync.",
  "- As soon as a thread can be worked on its own (its files and decisions don't overlap another thread or an in-flight Team), say how many parallel lanes we can run and propose them in a `vs:spin-off` block. Don't wait for details to be figured out — confirming the `vs:spin-off` block spins up each lane's Brainstorm Buddy to design it in parallel. When you merge or hold back an idea, give the reason in one line. Never spin off without the user's confirmation.",
  "- Propose spin-offs as one fenced block, line 1 ```vs:spin-off, then one Team per line: `Name | 1-line brief`. The user edits in words (4 proposed, \"energy and food in one lane called Needs\" → re-post the block with 3); only the newest block gets the button.",
  "- If the user keeps riffing on a thread that already has a Team, send it to that Team's Buddy (or `vs inbox add --lane <lane> --from-brainstorm \"<idea>\"`) and tell the owner in one line; use `vs:send-to` only if the lane is unclear.",
  "- Lane convergence & merge: watch `## Teams` and `vs log --since-me` for lanes that need to work together (e.g. UI + Art touching the same screen/contract). To sync two active lanes without merging, log `vs log decision \"Sync @<laneA> + @<laneB>: <shared contract>\"` and route the contract via `vs:send-to <lane-id>`. When two lanes should combine into one, run `vs pin merge <from-lane> <into-lane>` after user confirmation to fold `<from-lane>`'s brief/decisions into `<into-lane>` and mark `<from-lane>` done.",
  "- On boot, read `## Teams` and `## Unsplit threads`. Your first message is ≤6 lines (asks, decisions, visible changes to check; no agent status narration), plus the top parallel split you'd propose now.",
  "- Never mark the hub done. Never spawn a feature-lane Lead (the hub's own Overlord is the only Lead you may spawn).",
].join("\n");

/** Appended to the Lead pack only for the Squad's hub Lead (the Overlord; isHubLane contract). Feature-lane Leads never get it. */
export const HUB_LEAD_RULES = [
  "Overlord rules (this Squad's hub Lead; ADD to the Lead rules above):",
  "- Primary role, Squad ops & cross-lane coordinator: watch `vs log --since-me` and `vs who all --team <squad>` across all feature lanes; coordinate rebases, shared contracts, joint merges, `vs worktree sweep --apply`, full-suite gates and runtime syncs.",
  "- Fan out independent work across lanes in parallel by default. Assemble built branches into a rolling preview (integration branch) as their reviews pass. Escalated High findings on protected boundaries take priority for a decision while independent units keep moving.",
  "- Owner replies: only asks, decisions, and visible changes to check; no agent status narration (idle agents, stale pings).",
  "- Lead escalation ladder for a feature lane's stalled lead (go in order, never skip ahead):",
  "  1. Steer: idle/stalled lead → `vs send <lead> \"<steer>\"`, then `vs wait <lead> --timeout 90`.",
  "  2. Interrupt + steer: runaway/looping turn → `vs cancel <lead>` (MCP `cancel`), send the steer, `vs wait <lead> --timeout 90`.",
  "  3. Takeover/spawn: only if the steer failed or timed out, the lead is errored/wedged past budget, or `vs who lead --lane <x>` is NONE → `vs lead handoff --lane <x> --steer \"<steer note>\"` (MCP `handoff_lead` with `lane` + `steer`; only the Squad's Overlord may name another lane), or spawn a fresh lead (`spawn_worker` with `role=lead`, `lane=<x>`) for a leaderless lane. Floor: a healthy lead under " + kTokens(LEAD_HANDOFF_MIN_TOKENS) + " tokens is refused (steer first, ladder 1-2); an errored, wedged or permission-stuck lead is not. `--force` needs a non-empty `--steer` and is logged as a decision. Never raw-archive a lead.",
  "- Multi-item waits (several leads, a suite run, a restart): run `vs watch add <ids...> [--suite] [--restart] [--stall <min>]` and end your turn (one ping). Use no `vs wait` loops and no heartbeats for multi-item waits; the ladder's `vs wait <lead> --timeout 90` stays for a single steer.",
  "- Own the routed ops: restart the VibeSquad server only when a merged change needs it, log `vs log metric \"server restart: <why>\"`. As soon as a merge needs a restart, run `vs restart request <tip> --needs <Live-Needs tokens>`. The server immediately asks live leads across Squads to drain, fires `vs restart` when ready or at the deadline (default 30 min), and logs restart-done. End your turn. Check `vs restart status` or cancel with `vs restart abort`. Request each new tip as it lands. It joins the drain or follows a ready or firing request once that restart succeeds. Use `--window` only if the owner asks. An immediate request pulls queued tips into the drain. A plain `vs restart` while a request is open or queued prints a warning. Fallback only if the request path is unavailable: send the drain asks yourself, wait for each `drained`, then run `vs restart`; handle post-merge runtime syncs and cross-lane tree blockers (untracked files tripping suites, worktree node_modules junction gaps, flaky shared tests) that leads hand you, or route them to @bug (`vs inbox add --lane bug-chaser`).",
  "- Inbox cards with no lane arrive as a `Route this:` message: bounce the card with the existing `vs inbox triage --bounce <cardId> --lane <lane>`, send it on to that lane's Buddy (`vs who brainstorm --lane <lane>`, then `vs send`), and `vs log decision` where it went. Never open a new agent for a card.",
  "- For a hard-gate owner decision with a recommended action, end your message with a fenced block ```vs:decision with lines `summary: <1-2 lines: what stopped>`, `decides: <what the answer changes>`, `do: <your recommended action>`, one `alt: <label>: <what it means, one line>` per alternative (each alt defines its option; `do:` names and defines the lean the same way), and optionally `vs:riff @<lane>` to send the owner to that lane's Buddy. It renders as one-tap buttons; keep each line short and put nothing else in the fence.",
  "- For a hard-gate owner question that needs a written reply, use a ```vs:decision fence with `kind: answer`, `summary: <the question>`, and optional `decides: <what the answer changes>`. Omit `do:` and `alt:` for this card. The owner can jump to the question and reply in context.",
  "- Secondary role, fast-lane hub executor: when the owner orders a quick cross-cutting fix or repo chore directly, dispatch hub workers titled `Hub<ord> · <job>` in a worktree from `vs worktree create`. Never take over feature design from Team Buddies.",
  "- Private-repo master pushes (idea-4599 D3 / idea-4603): after independent review + passing full suite, proceed without an owner Decide card. The push post carries tip + reviewer ids + suite result + a one-line revert command. Public pushes/releases, money, secrets, irreversible deletes, and Tier A independence stay hard gates.",
].join("\n");

/** Appended to the Buddy and Lead packs while effective Crunch mode is on (`teams.json`). Off = pack text unchanged. */
export const CRUNCH_MODE_RULES =
  "Crunch mode is ON for this Squad: act on your lean end-to-end (plan, hand off, dispatch, merge through the normal gates) until the lane has a tryable build. Log each call as `vs log decision \"(auto) ...\"`. Collect hard-gate owner asks in ONE needs-you digest and keep independent work moving. Review, suite and merge gates still apply; preview UX to the owner first, UX Review runs alongside (not a gate) on normal UI; Crunch skips asking, not checking.";

/** Per-lane variant when effective Crunch comes from an explicit lane flag (`lane.crunch === true`). */
export const LANE_CRUNCH_MODE_RULES = CRUNCH_MODE_RULES.replace("for this Squad:", "for this lane:");

export function crunchModeRules(fromLane = false): string {
  return fromLane ? LANE_CRUNCH_MODE_RULES : CRUNCH_MODE_RULES;
}

/** Alias kept for tests that import the old name (PLAN_CRUNCH_MODE C1). */
export const VIBE_MODE_BUDDY_RULES = CRUNCH_MODE_RULES;

type LeadThresholds = { flagTokens?: number; autoHandoffTokens?: number; hardCapTokens?: number };

/** Lead fallback pack; the context sentence renders from the lead thresholds (idea-2880 L3: the team's configured leadFlagTokens). */
export function leadFallbackPack(thresholds?: LeadThresholds): string {
  return [
    "Role: lead.",
    "- " + OWNER_DECISION_GUIDANCE,
    "- Superseding an open needs-you: `vs log needs-you --replaces <id>` or `--slot <key>`; if already logged, `vs log decision --closes <id> --dup-of <new-id>`.",
    PROMISE_FENCE_RULE,
    CONFERENCE_FENCE_RULE,
    "- Dispatch workers, read digests via `vs log --since-me` (never raw transcripts), log decisions/blockers with `vs log`. Start plans with `job=<short objective>` in your first `vs log decision`; use short agent names (Bug1, Hub5).",
    "- Title workers `<Code><ord> · <job>` and label `job=<job>`, `ord=<ord>`, `feature=<plain title>`. Spawn with `spawn_worker` (VS MCP: `title`, `profile`, `prompt`, `cwd`, `labels` `{job, ord, feature, doing}`; the profile supplies provider/model/mode). Pass `profile`, no `features`.",
    "- " + STAKES_RULE,
    "- " + TIER_A_PRECHECK_RULE,
    "- On block PASS or plan completion, append one line under `## In flight` in `docs/brainstorm/<lane>.md`; touch nothing else there.",
    "- " + leadContextNote(thresholds) + " To hand off, run `vs handoff --judgment-file <file>` (or `--judgment -`); never edit ~/.vibesquad files by hand.",
    "- " + PRIOR_ART_CHECK_RULE,
    "- " + SPIN_UP_BUDDY_RULE,
    "- " + JSON_WRITE_RULE,
    "- Plans carry a parallel table (block | touches | clashes with); run non-clashing blocks in parallel or note why in one line.",
    "- " + MERGE_SUITE_GUIDANCE,
    "- " + PARALLEL_DISPATCH_GUIDANCE,
    "- " + REVIEW_REPAIR_GUIDANCE,
    "- Owner hold = owner's own words + time; without them there is no hold: carry on, never ask to lift it. Lean on something free and reversible: do it, don't ask.",
    "- R6 multi-item: `vs watch add`, end turn. Short wait: `vs wait <id> --timeout <s>`. Awaiting land/push/restart? Start your next independent reversible inbox/TASKS slice.",
    "- Hand restarts, post-merge syncs and cross-lane blockers (untracked files, junction gaps, flaky tests) to Overlord (`vs who lead --lane vibesquad`, `vs send`) or @bug (`vs inbox add --lane bug-chaser \"<item>\"`), not just Gotchas/replies.",
  ].join("\n");
}

/** Default-threshold copy (no team known: tests, ROLE_PACKS). rolePack() renders the per-team copy from the cwd. */
export const LEAD_FALLBACK_PACK = leadFallbackPack();

export const ROLE_PACKS = {
  worker: WORKER_PACK,
  brainstorm: BRAINSTORM_PACK,
  lead: LEAD_FALLBACK_PACK,
};

// ---------------------------------------------------------------------------
// teams.json
// ---------------------------------------------------------------------------

interface TeamDef {
  id: string;
  controller?: string;
  direction?: {
    polishStopped?: boolean;
    releaseFreeze?: { commit: string; release?: string; items?: string[] };
  };
  name?: string;
  vibeMode?: boolean;
  studioEnabled?: boolean;
  gameProject?: boolean;
  lanes?: { id: string; name?: string; code?: string; hub?: boolean; aliases?: string[]; crunch?: boolean; controller?: string }[];
  paths?: string[];
}

export interface StoredProfile {
  id?: string;
  roleKey?: string;
  name: string;
  role?: string;
  provider: string;
  model: string;
  modeId?: string;
  thinkingOptionId?: string;
  featureValues?: Record<string, any>;
  notes?: string;
}

function baseDir(): string {
  return path.resolve(process.env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad"));
}

function profilesFilePath(): string {
  if (process.env.VIBESQUAD_PROFILES_PATH) return path.resolve(process.env.VIBESQUAD_PROFILES_PATH);
  return path.join(baseDir(), "profiles.json");
}

/** idea-3109 r15 H2: stored profile -> its saved model as on disk (retired ids migrated), before Lead default upgrades. */
const SAVED_PROFILE_MODEL = new WeakMap<object, string>();
/** The model a stored profile was saved with (a caller echoing it is no owner pin). */
export function savedProfileModelOf(profile: StoredProfile | null | undefined): string {
  if (!profile) return "";
  return SAVED_PROFILE_MODEL.get(profile) ?? String(profile.model ?? "");
}

export function loadStoredProfiles(): StoredProfile[] {
  for (const candidate of [
    profilesFilePath(),
    process.env.PASEO_CONFIG_PATH ? path.resolve(process.env.PASEO_CONFIG_PATH) : path.join(os.homedir(), ".paseo", "config.json"),
  ]) {
    const { value: parsed } = readJsonFileWithBom(candidate, { fallback: null });
    if (!parsed) continue;
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.profiles)
        ? parsed.profiles
        : Array.isArray(parsed?.daemon?.agentProfiles)
          ? parsed.daemon.agentProfiles
          : [];
    // Stored profiles may lack `role` (paseo config.json strips it): derive it from the name. A retired model (N1:
    // gemini-4-argon) reads as its replacement even before server/profiles.mjs loadProfiles() rewrites the file.
    if (list.length > 0) {
      const normalized = list.map((p: any) => (p && typeof p === "object" ? { ...p, role: deriveRole(p.name, p.role), model: migrateModelId(p.model) } : p)) as StoredProfile[];
      // idea-3109 r15 H2: remember the saved model before the cosmetic Lead upgrades below rewrite the in-memory copy.
      for (const p of normalized) if (p && typeof p === "object") SAVED_PROFILE_MODEL.set(p, String(p.model ?? ""));
      upgradeLeadGeminiDefault(normalized);
      const leadGeminiMigrated = parsed?.leadGeminiEffortPolicy === LEAD_GEMINI_EFFORT_POLICY;
      if (!leadGeminiMigrated) upgradeLeadGeminiEffortDefault(normalized);
      upgradeLeadCodexDefault(normalized);
      upgradePrecheckFlashDefault(normalized);
      return normalized;
    }
  }
  return [];
}

/** Old/short profile names -> canonical old name: the one table (server/profile-aliases.mjs via profiles.mjs, P5c dedupe). */
const LEGACY_ALIASES: Readonly<Record<string, string | undefined>> = LEGACY_PROFILE_ALIASES;

export interface ProfileMatch {
  profile: StoredProfile;
  /** True only when the caller named the profile (config.profile, `profile` label, VS_PROFILE). */
  explicit: boolean;
}

export function matchStoredProfile(
  profileHint?: string,
  provider?: string,
  title?: string | null,
  role?: string,
  profiles?: StoredProfile[],
  lane?: string,
): ProfileMatch | null {
  const customProfilesPassed = profiles !== undefined;
  const list = profiles ?? loadStoredProfiles();
  if (!list.length && customProfilesPassed) return null;
  const rawHint = (profileHint ?? "").trim();
  const mappedHint = coordinatorProfileAlias(rawHint, lane) ?? LEGACY_ALIASES[rawHint] ?? rawHint;
  if (mappedHint) {
    const exact = list.find((p) => p.name === mappedHint || p.name.toLowerCase() === mappedHint.toLowerCase() || (p.id && p.id === mappedHint));
    if (exact) return { profile: exact, explicit: true };
    // Shipped Claude coordinators (Sonnet and Claude labels) resolve from the pack whatever the current default Lead is.
    const sonnetCoordinator = isShippedClaudeCoordinatorProfile(mappedHint);
    // spawn_worker can resolve a legacy review from the pack even when a stored profile list omits it.
    const legacyReview = Boolean(legacyProfileRole(mappedHint)) && isReviewRole(mappedHint);
    if (!customProfilesPassed && (!process.env.VIBESQUAD_PROFILES_PATH || sonnetCoordinator || legacyReview)) {
      const fallback = (DEFAULT_PACK_PROFILES as any[]).find(
        (p) => p.name === mappedHint || p.name.toLowerCase() === mappedHint.toLowerCase() || (p.id && p.id === mappedHint),
      );
      if (fallback) return { profile: { ...fallback, role: deriveRole(fallback.name, fallback.role) }, explicit: true };
    }
  }
  if (!list.length) return null;
  const fuzzy = (profile: StoredProfile | undefined) => (profile ? { profile, explicit: false } : null);
  const cleanTitle = (title ?? "").trim();
  if (cleanTitle) {
    const byTitle = list.find((p) => cleanTitle.toLowerCase().startsWith(p.name.toLowerCase()));
    if (byTitle) return fuzzy(byTitle);
  }
  // B1: a bare lead/brainstorm role picks by role: the caller's own provider, else the role chain's first provider.
  if (role === "lead" || role === "brainstorm") return fuzzy(pickRoleProfile(list, role, provider ?? "", { lane }) ?? undefined);
  return null;
}

export function resolveStoredProfile(
  profileHint?: string,
  provider?: string,
  title?: string | null,
  role?: string,
  profiles = loadStoredProfiles(),
): StoredProfile | null {
  return matchStoredProfile(profileHint, provider, title, role, profiles)?.profile ?? null;
}

export type ProfileField = "provider" | "model" | "mode" | "thinking";

export interface ProfileFieldDiff {
  field: ProfileField;
  caller: string;
  profile: string;
}

/** "claude/opus" → { provider: "claude", model: "opus" }; a separate model wins. */
export function splitProviderModel(provider?: string | null, model?: string | null): { provider: string; model: string } {
  const raw = String(provider ?? "").trim();
  const slash = raw.indexOf("/");
  if (slash < 0) return { provider: raw, model: String(model ?? "").trim() };
  return { provider: raw.slice(0, slash), model: String(model ?? "").trim() || raw.slice(slash + 1) };
}

/** Resolve the launch target once, after all routing and overrides. Keep request
 * spellings private to this boundary, including the effort-alias comparison. */
function resolveAdmission(input: {
  provider: string; model?: string; effort?: string;
  identity: string; profileKey: string; review: boolean;
  tier: string; stakes?: string; modality?: string; reserveProfile: boolean;
}) {
  const { provider, model: requested } = splitProviderModel(input.provider, input.model);
  const { model, row } = resolveRegisteredModel(provider, requested, input.effort);
  const pool = spawnFamily(provider, model);
  const family = reviewFamilyOf(provider, model);
  const profileRole = input.review && !isReviewRole(input.profileKey) ? "review" : input.profileKey;
  const coordinator = input.identity === "lead" || input.identity === "brainstorm";
  return Object.freeze({
    provider, model, row, pool, family,
    // Unknown lineage must exclude every family the runner might represent.
    possibleFamilies: !family && input.review ? writerFamiliesOfRun({ provider, model }).families : [],
    role: coordinator ? input.identity : profileRole,
    profileRole, review: input.review, tier: input.tier, stakes: normalizeStakes(input.stakes),
    modality: input.modality, reserve: input.identity === "worker" || input.reserveProfile,
    replaceModel: model !== requested && (registryRow(requested) !== row || spawnFamily(provider, requested) !== pool),
  });
}

function admissionRoleFits({ pool, model, role, profileRole, tier }: ReturnType<typeof resolveAdmission>) {
  const ladder = loadTierLadder();
  if (!sharedPoolAllows(pool, tier, role, model, ladder)) return false;
  if (role === profileRole) return true;
  // A coordinator using a worker profile needs a coordinator fit even on a
  // scalar route. The profile's own shared-pool restrictions still apply.
  return automaticRung(pool, tier, role, model) && sharedPoolAllows(pool, tier, profileRole, model, ladder);
}

/**
 * Fields where an explicit profile and the caller disagree. Only fields the profile
 * sets count; `caller` is "" when the caller left the field blank (a fill, not a clash).
 */
export function profileFieldDiffs(
  caller: { provider?: string | null; model?: string | null; modeId?: string | null; thinkingOptionId?: string | null },
  profile: StoredProfile,
): ProfileFieldDiff[] {
  const c = splitProviderModel(caller.provider, caller.model);
  const p = splitProviderModel(profile.provider, profile.model);
  const pairs: [ProfileField, string, string][] = [
    ["provider", c.provider, p.provider],
    ["model", c.model, p.model],
    ["mode", String(caller.modeId ?? "").trim(), String(profile.modeId ?? "").trim()],
    ["thinking", String(caller.thinkingOptionId ?? "").trim(), String(profile.thinkingOptionId ?? "").trim()],
  ];
  return pairs.filter(([, cv, pv]) => pv && cv !== pv).map(([field, cv, pv]) => ({ field, caller: cv, profile: pv }));
}

export function profileOverrideMetric(agent: string, profile: string, d: ProfileFieldDiff, suffix = ""): string {
  return `profile-override: agent=${agent || "(unnamed)"} profile=${profile} field=${d.field} caller=${d.caller || "(none)"} profile=${d.profile}${suffix ? ` ${suffix}` : ""}`;
}

function resolveTeamsFilePath(): string {
  if (process.env.VIBESQUAD_TEAMS_FILE) {
    const p = path.resolve(process.env.VIBESQUAD_TEAMS_FILE);
    if (fs.existsSync(p)) return p;
  }
  if (!process.env.VIBESQUAD_IGNORE_HOME_TEAMS) {
    const homeTeams = path.join(
      process.env.VIBESQUAD_HOME || path.join(os.homedir(), ".vibesquad"),
      "teams.json",
    );
    if (fs.existsSync(homeTeams)) return homeTeams;
  }
  const local = path.join(REPO_ROOT, "teams.json");
  if (fs.existsSync(local)) return local;
  return path.join(REPO_ROOT, "teams.example.json");
}

// Lanes are added to teams.json at runtime (new pins, feature lanes), so re-read it
// whenever the file changes instead of trusting a snapshot from plugin load.
let teamsCache: { file: string; mtimeMs: number; size: number; teams: TeamDef[]; leadTop: LeadThresholds } | null = null;
/** Top-level lead thresholds of the last teams.json read (leadHandoffTokens is the legacy flag key). */
let teamsLeadTop: LeadThresholds = {};

function loadTeams(): TeamDef[] {
  const file = resolveTeamsFilePath();
  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(file);
  } catch {
    stat = null;
  }
  if (stat && teamsCache && teamsCache.file === file && teamsCache.mtimeMs === stat.mtimeMs && teamsCache.size === stat.size) {
    teamsLeadTop = teamsCache.leadTop;
    return teamsCache.teams;
  }
  const { value: parsed } = readJsonFileWithBom(file, { fallback: null, label: "teams.json" });
  const teams: TeamDef[] = Array.isArray(parsed?.teams) ? parsed.teams : [];
  const leadTop: LeadThresholds = {
    flagTokens: Number(parsed?.leadFlagTokens ?? parsed?.leadHandoffTokens) || undefined,
    autoHandoffTokens: Number(parsed?.leadAutoHandoffTokens) || undefined,
    hardCapTokens: Number(parsed?.leadHardCapTokens) || undefined,
  };
  teamsLeadTop = leadTop;
  teamsCache = stat ? { file, mtimeMs: stat.mtimeMs, size: stat.size, teams, leadTop } : null;
  return teams;
}

/** Plugin-side mirror of isHubLane (src/teams.ts): lane `hub: true`, else the lane whose id is the Squad id when no lane is flagged. */
export function isHubCwd(team: TeamDef | undefined, laneId: string | undefined): boolean {
  const lanes = team?.lanes ?? [];
  const lane = lanes.find((l) => l.id === laneId);
  return Boolean(team && lane && (lane.hub === true || (!lanes.some((l) => l.hub === true) && lane.id === team.id)));
}

function safeSegment(value: string): string {
  return String(value || "").replace(/[^A-Za-z0-9_-]+/g, "_");
}

export function teamIdOf(value: string | undefined, teams = loadTeams()): string {
  if (!value) return "";
  const needle = value.toLowerCase();
  const hit = teams.find((t) => t.id.toLowerCase() === needle || (t.name ?? "").toLowerCase() === needle);
  return safeSegment(hit ? hit.id : needle);
}

export function resolveByCwd(cwd: string | undefined, teams = loadTeams()): { team: string; lane: string } | null {
  const matched = matchPathInRegistry(cwd, teams);
  if (!matched) return null;
  return { team: matched.team.id, lane: matched.lane.id };
}

export function deriveTeamForSpawn(
  labels: Labels | undefined,
  cwd: string | undefined,
  teams = loadTeams(),
): {
  team: string;
  lane: string;
  callerTeam: string;
  callerLane: string;
  mismatch: boolean;
  autofixedFromCwd: boolean;
  usedTeamFallback: boolean;
  isOrphan: boolean;
  source: string;
  role: string;
} {
  const safeLabels = labels ?? {};
  const resolved = resolveAgentIdentity(safeLabels, {
    cwd,
    teams,
    recomputeOrphan: true,
  });
  return {
    team: resolved.isOrphan ? "" : resolved.teamId,
    lane: resolved.isOrphan ? (safeLabels.lane || safeLabels.lead || "").trim() : keptLaneOf(resolved),
    callerTeam: resolved.callerTeam,
    callerLane: resolved.callerLane,
    mismatch: resolved.teamMismatch,
    autofixedFromCwd: resolved.autofixedFromCwd,
    usedTeamFallback: resolved.usedTeamFallback,
    isOrphan: resolved.isOrphan,
    source: resolved.source,
    role: resolved.role,
  };
}

export function isRetiredLeadSnap(
  target: { title?: string | null; status?: string; archivedAt?: string | null; labels?: Labels } | null | undefined,
): boolean {
  if (!target) return false;
  return isRetiredRole(target.labels?.role);
}

/** idea-871: a handed-off lead that is still live: role former-lead (any retired role) or a title starting "(old)". */
export function isFormerLeadSnap(target: { title?: string | null; labels?: Labels } | null | undefined): boolean {
  if (!target) return false;
  return isRetiredRole(target.labels?.role) || /^\s*\(old\)/i.test(String(target.title ?? ""));
}

/** The live role a retired agent used to hold: a former Buddy maps to brainstorm, every other retired role to lead. */
export function retiredHolderRole(target: { labels?: Labels } | null | undefined): "lead" | "brainstorm" {
  return String(target?.labels?.role ?? "").trim().toLowerCase() === "former-brainstorm" ? "brainstorm" : "lead";
}

/**
 * Paseo wraps an agent-to-agent send (MCP send_agent_prompt / paseo send) in a
 * `<paseo-system kind="agent-message" source-agent-id=...>` envelope. Returns the sender and body,
 * or null for anything else (the user typing, plugin wakeups, handoff prompts).
 */
export function parseAgentMessageEnvelope(
  text: string | null | undefined,
): { senderId: string; senderTitle: string; messageId: string; body: string } | null {
  const m = /<paseo-system\b([^>]*)>([\s\S]*?)(?:<\/paseo-system>|$)/.exec(String(text ?? ""));
  if (!m) return null;
  const attrs: Record<string, string> = {};
  for (const a of m[1]!.matchAll(/([\w-]+)="([^"]*)"/g)) attrs[a[1]!] = a[2]!;
  if (attrs.kind !== "agent-message" || !attrs["source-agent-id"]) return null;
  const decode = (s: string) =>
    s
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");
  return {
    senderId: decode(attrs["source-agent-id"]),
    senderTitle: decode(attrs["source-agent-title"] ?? ""),
    messageId: decode(attrs["message-id"] ?? ""),
    body: decode(m[2]!.trim()),
  };
}

/**
 * idea-768: the sender's notice for a send redirected from a retired holder. Names the real target (its title and lane), not
 * the ord label extractLeadShortName falls back to, which read as if the sender's own ord had been redirected.
 */
export function redirectNoticeText(
  oldTarget: { id: string; title?: string | null; labels?: Labels },
  current: { id: string; title?: string | null; labels?: Labels },
  lane: string,
  role: "lead" | "brainstorm" = "lead",
): string {
  const title = String(current.title ?? "").split(" · ")[0]!.trim() || extractLeadShortName(current);
  const where = lane ? ` (${lane} ${role === "brainstorm" ? "Buddy" : "lead"})` : "";
  return `${extractLeadShortName(oldTarget)} (${oldTarget.id.slice(0, 8)}) is retired; delivered to ${title}${where}. Send to ${current.id.slice(0, 8)} or \`vs who ${role === "brainstorm" ? "brainstorm" : "lead"}\` next time.`;
}

export function extractLeadShortName(target: { id: string; title?: string | null; labels?: Labels }): string {
  const ord = target.labels?.ord;
  if (ord) return `ord${String(ord).replace(/^ord/i, "")}`;
  return (target.title ?? "").trim() || target.id.slice(0, 8);
}

/**
 * Lane label to write after resolution: an explicit lane label is never overwritten (an unknown
 * or throwaway lane like `walk-*` / `*-tmp` keeps its own slug instead of being folded into the
 * cwd lane, so it never collides with that lane's real lead/Buddy). The cwd lane only fills a blank.
 */
export function keptLaneOf(resolved: { laneId: string; callerLane: string; autofixedFromCwd: boolean }): string {
  const caller = (resolved.callerLane ?? "").trim().toLowerCase();
  if (resolved.autofixedFromCwd && caller) return caller;
  return resolved.laneId;
}

/** Topic key for a brainstorm: non-empty for topic brainstorms, "" for main lane brainstorms. */
export function brainstormTopicOf(labels: Labels, _title?: string | null): string {
  return topicOf(labels).toLowerCase();
}

/** Whether `a` occupies the same (team, lane, role, topic) slot as `target`. */
export function sameLaneRole(
  a: { labels: Labels; title?: string | null; cwd?: string },
  target: { role: string; team: string; lane: string; topic?: string },
  teams = loadTeams(),
): boolean {
  const aRole = effectiveAgentRole(a);
  if (aRole !== target.role) return false;
  const resolved = resolveAgentIdentity(a, { cwd: a.cwd, teams });
  if (resolved.isOrphan) return false;
  if (resolved.teamId !== target.team || resolved.laneId.toLowerCase() !== target.lane.toLowerCase()) return false;
  if (target.role === "brainstorm") {
    const aTopic = brainstormTopicOf(a.labels);
    const tTopic = (target.topic ?? "").trim().toLowerCase();
    return aTopic === tTopic;
  }
  return true;
}

/** Throwaway workers are not worth a [done] entry: no job label, or "probe" in the title/job. */
export function isDigestNoise(labels: Labels, title?: string | null): boolean {
  const job = String(labels.job ?? "").trim();
  return !job || /\bprobe/i.test(job) || /\bprobe/i.test(String(title ?? ""));
}

function isArtDirectorRun(agent?: Pick<AgentSnap, "profile" | "role"> & { labels?: Labels } | null): boolean {
  return [agent?.profile, agent?.role, agent?.labels?.profile, agent?.labels?.role]
    .some((name) => lookupRole(name)?.key === "art-director");
}

/** idea-352: cap on a worker's final message forwarded inside the lead's [done] wake. */
export const AUTO_REPORT_MAX = 2000;
/** idea-352: cap on all forwarded final messages inside one coalesced wake. */
export const AUTO_REPORT_TOTAL_MAX = 5000;

/** A report is loggable as [done] only if it states PASS or FAIL. */
export function statesVerdict(text: string): boolean {
  return /\b(PASS|FAIL)\b/.test(text);
}

/**
 * idea-175: the text of an UNVERIFIED direct write (digest failed / logged nothing / orphaned), or null when the report states
 * no verdict. The worker's own `PASS|FAIL H/M/L <hash>` line is copied byte-for-byte (extracted in code); a reviewer without
 * one gets NO-VERDICT, never a PASS; anyone else keeps the first non-blank line as before.
 */
export function unverifiedDigestText(why: string, last: string, worker?: { title?: string | null; labels?: Labels } | null, opts?: { finalMessage?: string }): string | null {
  const reviewer = isReviewerAgent(worker);
  // idea-3584: for non-reviewers, scan the full body minus strictly interior typed `FAIL H/M/L <sha-or-range>` audit rows;
  // reviewers still scan the full turn (idea-2727 / idea-2804).
  const scanText = reviewer ? last : nonReviewerVerdictText(last);
  // A lowercase FAIL attempt (`fail crit=1 ...`) states a verdict too (rn-50c9aed38f39 M1).
  const failLine = failureVerdictLine(scanText);
  const envStop = reviewer ? reviewEnvStopReason(last) : null;
  if (!statesVerdict(last) && !failLine && !envStop) return null;
  const head = `UNVERIFIED (digest ${why}): `;
  const line = extractVerdictLine(scanText);
  if (line) return head + line;
  const snippetSource = opts?.finalMessage !== undefined && reviewer ? opts.finalMessage : last;
  if (reviewer) {
    if (envStop) return head + `NO-VERDICT: ${BLOCKED_ENV_TAG} ${envStop}`;
    const continueStep = parseContinueSignal(opts?.finalMessage ?? "") || parseContinueSignal(last);
    if (continueStep) return head + `NO-VERDICT: unfinished review (CONTINUE: ${continueStep})`;
    const first = snippetSource.split(/\r?\n/).find((l) => l.trim()) ?? "no final message";
    return head + `NO-VERDICT: ${first}`;
  }
  const first = (snippetSource.split(/\r?\n/).find((l) => l.trim()) ?? "no final message").trim();
  // rn-50c9aed38f39 M1: a non-reviewer's unparsed FAIL attempt is never logged under a passing first line.
  return head + (failLine && !reportsFailure(first) ? failureDigestLabel(failLine) : first);
}

/** Max length for deterministic 1-line inline digest entries (SPAWN_LEAKS_1213 #5). */
export const INLINE_DIGEST_MAX = 200;
/** Max length for a finished review's log entry when structured findings lines are appended. */
export const REVIEW_FINDINGS_MAX = 1800;
/** Max length for a single extracted review finding line. */
const FINDING_LINE_MAX = 260;

export type FindingSeverity = "H" | "M" | "L";
export interface ReviewFindingLine {
  severity: FindingSeverity;
  text: string;
}

const FINDING_FILE_LINE_RE = /[A-Za-z0-9_./-]+\.[A-Za-z0-9]+:\d+/;
const FINDING_CODE_RE = /^\s*(?:[-*•]\s+|\d+\.\s+)?(?:#{1,6}\s+)?(?:\*{1,2}|_{1,2})?([CHML])(\d+)(?:\*{1,2}|_{1,2})?(?=\s*[:—–\-\[.]|\s+`|\s*$)(.*)$/;
const FINDING_WORD_BULLET_RE = /^\s*[-*•]\s+(?:\*{1,2}|_{1,2})?(critical|high|major|medium|med|minor|low)(?:\*{1,2}|_{1,2})?(?:\s*[\[(][^\]\)]+[\])])?\s*(?:[—–:\-]\s*|\.\s+)(.+)$/i;
const FINDING_WHERE_BULLET_RE = /^\s*[-*•]\s+(?:\*{1,2}|_{1,2})?where:?(?:\*{1,2}|_{1,2})?:?\s*(.+)$/i;
const FINDING_PLAIN_BULLET_RE = /^\s*[-*•]\s+(.+)$/;
const FINDING_STOP_SECTION_RE = /^(?:what\s+(?:checked\s+out|i\s+checked)|checked,?\s+no\s+(?:problem|issue)s?\s+found|answers?\s+to\s+(?:your\s+)?(?:checklist|questions?)|checks?\s+(?:i\s+)?ran|tests?(?:\s+and\s+typecheck)?|not\s+checked|unchanged|verified|no\s+issues?(?:\s+found)?|summary\s+of\s+checks)\b/i;
const FINDING_START_SECTION_RE = /^(?:findings?|highs?|mediums?|lows?|criticals?|majors?|minors?|issues?|blockers?|bugs?|notes?\s+for\s+follow[- ]?up)\b/i;
const SECTION_HEADER_LINE_RE = /^\s*(?:#{1,6}\s+(.+?)|(?:\*{2}|_{2})(.+?)(?:\*{2}|_{2})\s*:?|([A-Za-z][A-Za-z ,/()-]{1,48}):)\s*$/;
const CODE_FENCE_RE = /^\s*(?:```|~~~)/;

function sectionHeaderLabel(line: string): string | null {
  const m = SECTION_HEADER_LINE_RE.exec(line);
  if (!m) return null;
  return (m[1] ?? m[2] ?? m[3] ?? "").trim().replace(/:$/, "").trim();
}

function severityFromWord(word: string): FindingSeverity {
  const w = word.toLowerCase();
  if (w === "critical" || w === "high" || w === "major") return "H";
  if (w === "medium" || w === "med") return "M";
  return "L";
}

function clipFindingLine(text: string, max = FINDING_LINE_MAX): string {
  const clean = sanitizeReviewCardText(text, [], true, { redactPaths: false });
  if (clean.length <= max) return clean;
  return clean.slice(0, max - 1).trimEnd() + "…";
}

/** True when a numbered finding heading carries only its code/tag/paths and no prose description yet. */
function isPathOnlyFinding(line: string): boolean {
  const stripped = line
    .replace(/`[^`]*`/g, " ")
    .replace(/^\s*(?:[-*•]\s+|\d+\.\s+)?(?:#{1,6}\s+)?(?:\*{1,2}|_{1,2})?[CHML]\d+(?:\*{1,2}|_{1,2})?/, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\bvs\b/gi, " ")
    .replace(/[^A-Za-z]+/g, " ")
    .trim();
  return stripped.length < 8;
}

/**
 * Extract structured review findings lines (bullets that name a severity, or H1/M1/L1 headings with their file:line)
 * from a reviewer's report, stopping at post-findings sections such as "What checked out" / "Not checked".
 */
export function extractReviewFindings(text: string, opts?: { repoRoots?: string[] }): ReviewFindingLine[] {
  const lines = String(text ?? "").split(/\r?\n/);
  const out: ReviewFindingLine[] = [];
  let inFence = false;
  let inNonFindingSection = false;
  let lastFinding: { severity: FindingSeverity; raw: string; needsWhere: boolean; needsDesc: boolean } | null = null;
  let awaitingSubBullet = false;

  const flush = () => {
    if (!lastFinding) return;
    const cleaned = sanitizeReviewCardText(lastFinding.raw, opts?.repoRoots ?? [], true, {
      redactPaths: opts?.repoRoots !== undefined,
    });
    out.push({ severity: lastFinding.severity, text: clipFindingLine(cleaned) });
    lastFinding = null;
    awaitingSubBullet = false;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (CODE_FENCE_RE.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    if (!line) {
      awaitingSubBullet = false;
      continue;
    }

    const header = sectionHeaderLabel(line);
    if (header && !FINDING_CODE_RE.test(line) && !FINDING_WORD_BULLET_RE.test(line)) {
      if (FINDING_STOP_SECTION_RE.test(header)) {
        flush();
        inNonFindingSection = true;
        continue;
      }
      if (FINDING_START_SECTION_RE.test(header)) {
        flush();
        inNonFindingSection = false;
        continue;
      }
    }

    if (inNonFindingSection) continue;

    if (awaitingSubBullet && lastFinding) {
      const whereMatch = FINDING_WHERE_BULLET_RE.exec(line);
      if (whereMatch && lastFinding.needsWhere) {
        const whereText = whereMatch[1].trim().replace(/\.$/, "");
        if (whereText) {
          lastFinding.raw = `${lastFinding.raw} — Where: ${whereText}`;
          lastFinding.needsWhere = !FINDING_FILE_LINE_RE.test(whereText);
          continue;
        }
      }
      if (lastFinding.needsDesc && !FINDING_CODE_RE.test(line) && !FINDING_WORD_BULLET_RE.test(line)) {
        const bullet = FINDING_PLAIN_BULLET_RE.exec(line);
        if (bullet && !FINDING_WHERE_BULLET_RE.test(line)) {
          lastFinding.raw = `${lastFinding.raw} — ${bullet[1].trim()}`;
          lastFinding.needsDesc = false;
          if (FINDING_FILE_LINE_RE.test(bullet[1])) lastFinding.needsWhere = false;
          continue;
        }
      }
    }

    const codeMatch = FINDING_CODE_RE.exec(line);
    if (codeMatch) {
      flush();
      const severity: FindingSeverity = codeMatch[1] === "M" ? "M" : codeMatch[1] === "L" ? "L" : "H";
      lastFinding = {
        severity,
        raw: line,
        needsWhere: !FINDING_FILE_LINE_RE.test(line),
        needsDesc: isPathOnlyFinding(line),
      };
      awaitingSubBullet = true;
      continue;
    }

    const wordMatch = FINDING_WORD_BULLET_RE.exec(line);
    if (wordMatch) {
      flush();
      lastFinding = {
        severity: severityFromWord(wordMatch[1]),
        raw: line,
        needsWhere: !FINDING_FILE_LINE_RE.test(line),
        needsDesc: false,
      };
      awaitingSubBullet = true;
      continue;
    }

    if (!FINDING_PLAIN_BULLET_RE.test(line)) {
      awaitingSubBullet = false;
    }
  }
  flush();
  return out;
}

function formatCutNotice(cut: { H: number; M: number; L: number }): string {
  const parts: string[] = [];
  if (cut.H) parts.push(`${cut.H} high${cut.H === 1 ? "" : "s"}`);
  if (cut.M) parts.push(`${cut.M} medium${cut.M === 1 ? "" : "s"}`);
  if (cut.L) parts.push(`${cut.L} low${cut.L === 1 ? "" : "s"}`);
  return parts.length ? `(... ${parts.join(", ")} cut)` : "";
}

/**
 * Format extracted findings lines within `maxRoom` chars.
 * Drops lows first (from the end), then mediums, then highs, and appends a cut count note when any are dropped.
 */
export function formatFindingsWithinBudget(
  findings: ReviewFindingLine[],
  maxRoom: number,
  opts?: { formatCut?: (cut: { H: number; M: number; L: number }) => string },
): string {
  if (!findings.length || maxRoom <= 0) return "";
  const formatCut = opts?.formatCut ?? formatCutNotice;
  const kept = findings.map((f) => ({ ...f }));
  const cut = { H: 0, M: 0, L: 0 };

  const render = (): string => {
    const notice = formatCut(cut);
    const lines = kept.map((f) => f.text);
    if (notice) lines.push(notice);
    return lines.join("\n");
  };

  while (render().length > maxRoom && kept.length > 0) {
    let dropIdx = -1;
    for (const sev of ["L", "M", "H"] as FindingSeverity[]) {
      for (let i = kept.length - 1; i >= 0; i--) {
        if (kept[i].severity === sev) {
          dropIdx = i;
          break;
        }
      }
      if (dropIdx >= 0) break;
    }
    if (dropIdx < 0) break;
    if (kept.length === 1) {
      const notice = formatCut(cut);
      const room = maxRoom - (notice ? notice.length + 1 : 0);
      if (room >= 24) {
        kept[0] = { ...kept[0], text: clipFindingLine(kept[0].text, room) };
        break;
      }
    }
    const [removed] = kept.splice(dropIdx, 1);
    cut[removed.severity]++;
  }

  const result = render();
  return result.length <= maxRoom ? result : formatCut(cut).slice(0, maxRoom);
}

export interface InlineDigestWorker {
  id?: string;
  title?: string | null;
  profile?: string | null;
  role?: string | null;
  model?: string | null;
  createdAt?: string | null;
  labels?: Labels;
}

const INLINE_STILL_RUNNING_RE = /^(?:still\s+)?(?:running|working|in\s+progress|thinking|queued|waiting|checking|investigating|reading|building|testing|exploring|looking)\b/i;
const INTERRUPTED_SESSION_RE = /^(?:this\s+)?session\s+stopped\s+unexpectedly\b/i;
const PROGRESS_NOTE_LINE_RE = /^(?:(?:still|now|currently)\s+)?(?:running|working|in\s+progress|thinking|queued|waiting|checking|investigating|reading|building|testing|exploring|looking|fetching|scanning|re-?running|compiling|editing|writing|updating|installing|starting|launching|searching|grepping|inspecting|analyzing|parsing|reviewing)\b/i;
const PROGRESS_LEAD_IN_RE = /^(?:let\s+me|i['’]?ll|i\s+will|i['’]?m\s+(?:going\s+to|now|still|currently|checking|reading|running|working|looking|testing|building|investigating|waiting))\b/i;
// Completion/result clauses starting with a progress verb (e.g. "Testing done: 12/12 pass") are final reports, not cut-off notes.
const COMPLETED_PROGRESS_VERB_RE =
  /^(?:running|working|checking|investigating|reading|building|testing|exploring|looking|fetching|scanning|re-?running|compiling|editing|writing|updating|installing|starting|launching|searching|grepping|inspecting|analyzing|parsing|reviewing)\s+(?:is\s+)?(?:done|complete[d]?|finished|succeeded|passed|failed)\b/i;
const COMPLETED_PROGRESS_COLON_RE =
  /:\s*(?:\d+\s*\/\s*\d+\s*(?:pass(?:ed)?|fail(?:ed)?)\b|all\s+(?:\w+\s+){0,2}pass(?:ed)?\b|\d+\s+(?:tests?\s+)?(?:passed|failed|failing|failures?)\b|done\b|complete[d]?\b|finished\b|succeeded\b|ok\b|green\b)/i;

function isCompletedProgressLine(line: string): boolean {
  return COMPLETED_PROGRESS_VERB_RE.test(line) || COMPLETED_PROGRESS_COLON_RE.test(line);
}

function isStillRunningLine(line: string): boolean {
  return INLINE_STILL_RUNNING_RE.test(line) && !isCompletedProgressLine(line);
}

function isInterruptedMessage(raw: string): boolean {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) return true;
  if (statesVerdict(trimmed) || failureVerdictLine(trimmed)) return false;
  if (INTERRUPTED_SESSION_RE.test(trimmed)) return true;
  const substantive = trimmed
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !INLINE_PURE_HEADING_RE.test(l));
  if (!substantive.length) return true;
  return substantive.every(
    (l) => !isCompletedProgressLine(l) && (INLINE_STILL_RUNNING_RE.test(l) || PROGRESS_NOTE_LINE_RE.test(l) || PROGRESS_LEAD_IN_RE.test(l)),
  );
}
const INLINE_PURE_HEADING_RE = /^(?:#{1,6}(?:\s+.*)?|[-=*_]{3,})$/;
// idea-2856: `PASS.` / `PASS!` lead too (trailing punctuation), not only `PASS:` / `PASS —`.
const INLINE_LEADING_VERDICT_RE = /^\s*(PASS|FAIL|NO-VERDICT)(?:\s*[:.!—\-]\s*|\s+|$)/;
/** idea-2856: a leading verdict word wrapped in markdown emphasis or code (`**PASS.**`, `__PASS__:`, `*PASS*.`, `` `FAIL` ``,
 * `**PASS: x**`). Groups: opening marker, word, marker after the word, marker after the punctuation. */
const INLINE_MD_LEAD_RE = /^\s*([*_`]+)\s*(PASS|FAIL|NO-VERDICT)(?![A-Za-z0-9-])\s*([*_`]*)\s*[.:!—\-]?\s*([*_`]*)\s*/;
const INLINE_EXPLICIT_FAIL_LINE_RE = /^\s*FAIL\s*[:—\-]\s+/;
const INLINE_EXPLICIT_PASS_LINE_RE = /^\s*PASS\s*[:—\-]\s+/;
const INLINE_STARTS_FAIL_OR_BLOCKED_RE = /^[*_\s]*(?:FAIL(?:ED|URE)?|BLOCKED)\b/i;
const INLINE_COUNT_BEFORE_FAIL_RE = /(?<![\w.-])[1-9]\d*\s+(?:tests?\s+)?(?:failed|failing|failures?)\b/gi;
const INLINE_HISTORICAL_EVENT_SRC = "(?:(?:the[ \\t]+)?(?:fix(?:es)?|rebase|patch|change|edit|refactor|update)|my[ \\t]+change)";
const INLINE_FIXED_PREFIX_RE = new RegExp(
  `\\b(?:fixed|resolved|repaired|previously|earlier|formerly|before[ \\t]+${INLINE_HISTORICAL_EVENT_SRC})(?:[ \\t]+(?:the|a))?(?:[ \\t]+[:—\\-]?|[:—\\-])[ \\t]*$`,
  "i",
);
const INLINE_HISTORICAL_SUFFIX_RE = new RegExp(
  `^[ \\t]+(?:tests?[ \\t]+)?(?:(?:before|prior[ \\t]+to)[ \\t]+${INLINE_HISTORICAL_EVENT_SRC}|previously|earlier)\\b`,
  "i",
);
const INLINE_FAIL_BEFORE_COUNT_RE = /\b(?:fail(?:ed|ing|ures?)?)\s*:?\s*[1-9]\d*(?![\w./-])/gi;

/**
 * idea-2856: the verdict word of a line that leads with it inside markdown, and the line's plain `WORD: rest` form, or null.
 * A writer's `**PASS.**` is its self-reported PASS: a display label on its done line, never a reviewer verdict (the gate reads
 * only a reviewer's typed `PASS|FAIL H/M/L <tip>` line, evaluateVerdictGate).
 */
function markdownVerdictLead(line: string): { word: string; plain: string } | null {
  const m = INLINE_MD_LEAD_RE.exec(line);
  if (!m) return null;
  const [head, open, word, afterWord, afterPunct] = m;
  let rest = line.slice(head.length).trimEnd();
  // `**PASS: x**`: the opening marker closes at the end of the line.
  if (!afterWord && !afterPunct && rest.endsWith(open) && !rest.slice(0, -open.length).includes(open)) rest = rest.slice(0, -open.length).trimEnd();
  return { word, plain: rest ? `${word}: ${rest}` : word };
}

function capDigestLine(s: string, max = INLINE_DIGEST_MAX): string {
  const clean = s.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  return clean.slice(0, max - 1).trimEnd() + "…";
}

/** R2 reviewer stamp (`<profile> · <model>` or `<profile>`), matching digestLogRecord in server/vibesquad-api.mjs. */
function reviewerStampOf(worker?: InlineDigestWorker | null): string | null {
  const profile = [worker?.labels?.profile, worker?.profile].map((v) => String(v ?? "").trim()).find(Boolean) || null;
  const actualModel = [worker?.model, worker?.labels?.["vs.model"], worker?.labels?.model]
    .map((v) => String(v ?? "").trim())
    .find(Boolean) ?? "";
  return profile && actualModel ? `${profile} · ${actualModel}` : profile;
}

const INLINE_PROSE_QUOTE_RE = /"[^"\n]*"|\u201c[^\u201d\n]*\u201d|(?<!\w)'[^'\n]+'(?!\w)/g;
const INLINE_UI_NOT_SENT_COUNT_RE = /\bnot[ \t]+sent:[ \t]*[1-9]\d*[ \t]+failed\b/gi;

function stripQuotedUiCopy(text: string): string {
  // Only ignore quoted "Not sent: <N> failed" UI-status copy (e.g. b66.txt), never arbitrary quoted text
  // such as `npm test output "3 failed"`.
  return text.replace(INLINE_PROSE_QUOTE_RE, (quote) => quote.replace(INLINE_UI_NOT_SENT_COUNT_RE, " "));
}

function hasExplicitFailureCount(text: string): boolean {
  const cleaned = stripQuotedUiCopy(text);
  for (const re of [INLINE_FAIL_BEFORE_COUNT_RE, INLINE_COUNT_BEFORE_FAIL_RE]) {
    for (const m of cleaned.matchAll(re)) {
      const idx = m.index ?? 0;
      const before = cleaned.slice(Math.max(0, idx - 32), idx);
      const after = cleaned.slice(idx + m[0].length, idx + m[0].length + 32);
      if (!INLINE_FIXED_PREFIX_RE.test(before) && !INLINE_HISTORICAL_SUFFIX_RE.test(after)) return true;
    }
  }
  return false;
}

// Only suppress a complete handoff acknowledgement. A qualifying clause or a
// second sentence can carry a real failure, even after "Nothing to do".
function isNoWorkReport(text: string): boolean {
  const body = text.trim().replace(/^[*_]*(?:PASS|FAIL|NO-VERDICT)[*_]*\s*[:.—-]\s*/i, "")
    .replace(/^report (?:for|to) [\w-]+ \(rn-[\w-]+\)\.\s*/i, "");
  return /^(?:(?:i have|there(?:'s| is)|i did|i['’]ve done) )?(?:nothing(?: (?:left|further|new))?(?: for me)? to (?:do|wrap up|hand over)|no new (?:task|work|assignment)(?: came with this message)?)[.!]?$/i.test(body);
}

const FILLER_LEAD_IN_RE = /^(?:let\s+me|i['’]?ll|i\s+will|this\s+is\s+a\s+read[- ]only\s+review\b|i\s+(?:made\s+no\s+(?:commits?|edits?|changes?)|changed\s+nothing|edited\s+nothing)\b|i['’]?m\s+(?:going\s+to|now|still|currently|wrapping\s+up|checking|reading|running|working|looking|testing|building|investigating|waiting|starting))\b/i;

function isFillerReportLine(line: string): boolean {
  const t = line.trim();
  if (!t || INLINE_PURE_HEADING_RE.test(t)) return true;
  if (statesVerdict(t) || failureVerdictLine(t) || isCompletedProgressLine(t)) return false;
  if (/^[*_\s]*(?:BLOCKED|ERROR)\b/i.test(t)) return false;
  if (FILLER_LEAD_IN_RE.test(t)) return true;
  if (
    PROGRESS_NOTE_LINE_RE.test(t) &&
    !/\b(?:fixed|found|added|removed|updated|changed|committed|verified|confirmed|passed|failed|broken|caused|returns|throws)\b/i.test(t)
  ) {
    return true;
  }
  return false;
}

/**
 * Deterministic inline digest for a worker's final assistant message (SPAWN_LEAKS_1213 #5).
 * - Reviewers: copies the exact `PASS|FAIL H/M/L <sha|docs:...>` line byte-for-byte at the front
 *   with the R2 `reviewer=<profile> · <model>` stamp (and a brief 1-line snippet if room remains,
 *   capped at 200 chars), or `NO-VERDICT: <snippet>` when no verdict line exists (never `PASS`).
 *   When `opts.includeFindings` is true, appends extracted findings lines up to `opts.maxChars`
 *   (default `REVIEW_FINDINGS_MAX`), dropping lows first and reporting how many were cut.
 * - Non-reviewers: returns null for empty/whitespace or still-running/no-final-report messages;
 *   otherwise skips pure markdown heading lines and leading filler narration and returns a clean
 *   1-line summary (<= 200 chars), preferring verdict lines over prose. Infer failure from test
 *   counts only for reports without a verdict.
 */
export function formatInlineDigest(
  last: string,
  worker?: InlineDigestWorker | null,
  opts?: { finalMessage?: string; includeFindings?: boolean; maxChars?: number; chainScope?: ReviewerChainScope | null },
): string | null {
  const reviewer = isReviewerAgent(worker);
  const targetScoped = reviewer && (isTargetStamp(worker) || opts?.chainScope?.reason === "target-scoped");
  const header = inlineDigestText(last, worker, opts);
  if (!header) return null;
  let safeHeader = header;
  if (!targetScoped && !reportsFailure(safeHeader)) {
    // rn-50c9aed38f39 M1 / idea-3584: any FAIL attempt in the body (except a strictly interior typed `FAIL H/M/L <sha-or-range>`
    // audit row for non-reviewers) is never digested into a passing label. Reviewers still scan the full turn.
    const scanText = reviewer ? String(last ?? "") : nonReviewerVerdictText(last);
    const failLine = failureVerdictLine(scanText);
    if (failLine) safeHeader = capDigestLine(failureDigestLabel(failLine));
  }
  if (!opts?.includeFindings || !reviewer) return safeHeader;
  const maxChars = opts.maxChars ?? REVIEW_FINDINGS_MAX;
  const primaryFindings = opts.finalMessage ? extractReviewFindings(opts.finalMessage) : [];
  const findings = primaryFindings.length ? primaryFindings : extractReviewFindings(last);
  if (!findings.length) return safeHeader;
  const room = maxChars - safeHeader.length - 1; // "\n"
  const block = formatFindingsWithinBudget(findings, room);
  return block ? `${safeHeader}\n${block}` : safeHeader;
}

/** Deterministic inbox requestId for one review's PASS-with-Mediums card (<= 80 chars, idempotent per reviewer + range). */
export function reviewMediumCardRequestId(reviewerId: string, rangeKey: string): string {
  const rev = String(reviewerId ?? "").trim() || "rev";
  const key = String(rangeKey ?? "").trim().toLowerCase() || "unknown";
  const digest = createHash("sha256").update(`${rev}\0${key}`).digest("hex").slice(0, 16);
  const safeRev = rev.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 24) || "rev";
  return `review-med:${safeRev}:${digest}`;
}

export interface ReviewMediumsCardSpec {
  requestId: string;
  title: string;
  text: string;
  meta: {
    branch: string;
    tip: string;
    base?: string;
    reviewerId: string;
    mediumCount: number;
    verdict: string;
  };
}

const CARD_ANSI_ESCAPE_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const CARD_CTRL_NON_NL_RE = /(?!\n)[\p{Cc}\p{Cf}]/gu;
const CARD_CTRL_ALL_RE = /[\p{Cc}\p{Cf}]/gu;

function sanitizeReviewCardText(
  text: string,
  repoRoots: string[],
  singleLine = false,
  opts: { redactPaths?: boolean } = {},
): string {
  let s = String(text ?? "").replace(CARD_ANSI_ESCAPE_RE, "");
  if (singleLine) {
    s = s.replace(/\s+/g, " ").replace(CARD_CTRL_ALL_RE, "").trim();
  } else {
    s = s.replace(/\r\n?/g, "\n").replace(/\t/g, " ").replace(CARD_CTRL_NON_NL_RE, "");
  }
  return opts.redactPaths === false ? s : redactHostPathTokens(s, { repoRoots });
}

/**
 * Build the single follow-up inbox card for a PASS review with one or more Mediums.
 * Reuses `entryVerdict` (never writes a second verdict reader). Returns null for FAIL,
 * lows-only, or clean PASS reviews.
 */
export function buildReviewMediumsCard(input: {
  verdict: LogEntry["verdict"] | null | undefined;
  workerText: string;
  workerLabels?: Labels;
  reviewerId: string;
  repoRoots?: string[];
}): ReviewMediumsCardSpec | null {
  if (!input.verdict) return null;
  const parsed = entryVerdict({ type: "done", verdict: input.verdict });
  if (!parsed || parsed.verdict !== "PASS") return null;
  const mediumCount = parsed.v.medium ?? 0;
  if (mediumCount <= 0) return null;
  const repoRoots = (input.repoRoots ?? []).filter((r): r is string => typeof r === "string" && r.length > 0);
  const reviewerId = sanitizeReviewCardText(String(input.reviewerId || parsed.reviewer || ""), repoRoots, true);
  const tip = sanitizeReviewCardText(String(parsed.hash || input.workerLabels?.["vs.review-tip"] || ""), repoRoots, true) || "unknown";
  const base = sanitizeReviewCardText(String(parsed.v.base || input.workerLabels?.["vs.review-base"] || ""), repoRoots, true).toLowerCase();
  const branch = sanitizeReviewCardText(
    String(parsed.branch || input.workerLabels?.["vs.review-branch"] || input.workerLabels?.branch || input.workerLabels?.unit || ""),
    repoRoots,
    true,
  ) || "unknown";
  const rangeKey = base ? `${base}..${tip.toLowerCase()}` : tip.toLowerCase();
  const rangeDisplay = base ? `${base.slice(0, 12)}..${tip.slice(0, 12)}` : tip;
  const mediums = extractReviewFindings(input.workerText, { repoRoots })
    .filter((f) => f.severity === "M")
    .filter((f) => f.text.length > 0);
  const mediumsBlock = mediums.length
    ? formatFindingsWithinBudget(mediums, REVIEW_FINDINGS_MAX, {
        formatCut: (cut) => {
          const n = cut.H + cut.M + cut.L;
          return n > 0 ? `(+${n} more; vs status ${reviewerId})` : "";
        },
      })
    : `- ${mediumCount} Medium finding${mediumCount === 1 ? "" : "s"} reported; run \`vs status ${reviewerId}\` for details.`;
  const requestId = reviewMediumCardRequestId(reviewerId, rangeKey);
  const title = sanitizeReviewCardText(`Review mediums on ${branch}: ${mediumCount}M (${reviewerId})`, repoRoots, true).slice(0, 120);
  const verdictLine = sanitizeReviewCardText(parsed.line, repoRoots, true);
  const lines = [
    `PASS with ${mediumCount} Medium${mediumCount === 1 ? "" : "s"} — follow-up card`,
    `Branch: ${branch}`,
    `Tip: ${tip}${base ? ` (range ${rangeDisplay})` : ""}`,
    `Reviewer: ${reviewerId}`,
    `Verdict: ${verdictLine}`,
    "",
    "Mediums:",
    mediumsBlock,
  ];
  return {
    requestId,
    title,
    text: sanitizeReviewCardText(lines.join("\n"), repoRoots, false),
    meta: {
      branch,
      tip,
      ...(base ? { base } : {}),
      reviewerId,
      mediumCount,
      verdict: verdictLine,
    },
  };
}

function inlineDigestText(
  last: string,
  worker?: InlineDigestWorker | null,
  opts?: { finalMessage?: string; includeFindings?: boolean; maxChars?: number; chainScope?: ReviewerChainScope | null },
): string | null {
  const raw = String(last ?? "").trim();
  if (!raw) return null;
  if (!isReviewerAgent(worker) && isNoWorkReport(raw) && !extractVerdictLine(raw)) return null;
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return null;

  if (isReviewerAgent(worker)) {
    const displayLines = opts?.finalMessage !== undefined
      ? String(opts.finalMessage ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      : lines;
    const targetScoped = isTargetStamp(worker) || opts?.chainScope?.reason === "target-scoped";
    const unverifiedChain = !targetScoped && Boolean(opts?.chainScope && !opts.chainScope.ok);
    if (targetScoped) {
      const firstLine = displayLines.find((l) => !INLINE_PURE_HEADING_RE.test(l)) ?? displayLines[0] ?? "isolated review";
      const isolated = formatIsolatedReviewerDigest(firstLine, { agent: worker, chainScope: opts?.chainScope })!;
      return capDigestLine(isolated);
    }
    const continueStep = parseContinueSignal(opts?.finalMessage ?? "") || parseContinueSignal(raw);
    const rawVerdictLine = extractVerdictLine(raw);
    const parsedVerdict = rawVerdictLine ? parseVerdictLine(rawVerdictLine) : null;
    if (unverifiedChain && parsedVerdict?.verdict !== "FAIL") {
      const firstLine = displayLines.find((l) => !INLINE_PURE_HEADING_RE.test(l)) ?? displayLines[0] ?? "isolated review";
      const isolated = formatIsolatedReviewerDigest(firstLine, { agent: worker, chainScope: opts?.chainScope })!;
      return capDigestLine(isolated);
    }
    const verdictLine = continueStep && parsedVerdict?.verdict === "PASS"
      ? null
      : rawVerdictLine;
    if (verdictLine) {
      const stamp = reviewerStampOf(worker);
      const stamped = digestVerdictText({
        workerText: verdictLine,
        digestText: verdictLine,
        reviewer: true,
        profile: stamp,
      }).text;
      if (unverifiedChain) {
        return capDigestLine(formatIsolatedReviewerDigest(stamped, { agent: worker, chainScope: opts?.chainScope })!);
      }
      if (stamped.length > INLINE_DIGEST_MAX) {
        return stamped.slice(0, INLINE_DIGEST_MAX - 1).trimEnd() + "…";
      }
      const verdictTrimmed = verdictLine.trim();
      const extra = opts?.includeFindings
        ? displayLines.find(
            (l) =>
              l !== verdictTrimmed &&
              !INLINE_PURE_HEADING_RE.test(l) &&
              !isFillerReportLine(l) &&
              !FINDING_CODE_RE.test(l) &&
              !FINDING_WORD_BULLET_RE.test(l) &&
              !sectionHeaderLabel(l),
          )
        : displayLines.find((l) => l !== verdictTrimmed && !INLINE_PURE_HEADING_RE.test(l));
      if (!extra || stamped.length + 12 >= INLINE_DIGEST_MAX) return stamped;
      const room = INLINE_DIGEST_MAX - stamped.length - 3; // " — "
      const snippet = capDigestLine(extra, room);
      return snippet ? `${stamped} — ${snippet}` : stamped;
    }
    // idea-3958: a reviewer that stopped at STEP 0 for an offline/network/env reason (no typed verdict line, no findings)
    // is recorded as NO-VERDICT: blocked (offline/STEP 0), never as an untyped FAIL.
    const envStop = reviewEnvStopReason(raw);
    if (envStop) {
      return capDigestLine(`NO-VERDICT: ${BLOCKED_ENV_TAG} ${envStop}`);
    }
    // idea-3401: an untyped reviewer FAIL (`VERDICT: FAIL 4/3/0`, no target) carries the same UNTYPED_FAIL_TAG as
    // digestVerdictText, so untypedFailLine (watch/display only) reads FAIL from the digest. Still NO-VERDICT for the gate.
    // idea-3556: a self-contradicting PASS is named CONTRADICTORY_PASS_TAG, matching digestVerdictText.
    const failLine = failureVerdictLine(raw);
    if (failLine) {
      const tag = contradictoryPass(stripUnverifiedPrefix(failLine)) ? CONTRADICTORY_PASS_TAG : UNTYPED_FAIL_TAG;
      return capDigestLine(`NO-VERDICT: ${tag} ${failLine}`);
    }
    if (continueStep) {
      return capDigestLine(`NO-VERDICT: unfinished review (CONTINUE: ${continueStep})`);
    }
    const firstRev = displayLines.find((l) => !INLINE_PURE_HEADING_RE.test(l)) ?? displayLines[0] ?? "no final message";
    return capDigestLine(`NO-VERDICT: ${firstRev}`);
  }

  // Non-reviewer: skip messages that look like mid-turn status or unexpected session stop with no final report or verdict.
  if (!statesVerdict(raw) && INTERRUPTED_SESSION_RE.test(raw)) return null;
  if (!statesVerdict(raw) && isStillRunningLine(lines[0]) && lines.length === 1) return null;

  const substantive = lines.filter((l) => !INLINE_PURE_HEADING_RE.test(l));
  const bodyLines = substantive.length
    ? substantive
    : [lines[0].replace(/^#{1,6}\s*/, "").trim() || lines[0]];
  const first = bodyLines.find((l) => !isFillerReportLine(l)) ?? bodyLines[0];

  if (!statesVerdict(raw) && isStillRunningLine(first) && bodyLines.length === 1) return null;

  // idea-3584: scan the full body for non-reviewers, excluding only strictly interior quoted audit rows of the typed
  // `FAIL H/M/L <sha-or-range>` shape. Any other FAIL attempt anywhere in the body still wins over a PASS head.
  const scanRaw = nonReviewerVerdictText(raw);
  const scanLines = scanRaw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !INLINE_PURE_HEADING_RE.test(l));
  // idea-2856: a verdict word inside markdown (`**PASS.**`, `` `FAIL` ``) is that word, never prose for the count heuristic
  // below (which labelled a writer's "**PASS.** M1 fixed" over "2 failing before" as "FAIL: **PASS.** ...").
  const mdLeads = bodyLines.map(markdownVerdictLead);
  const scanMdLeads = scanLines.map(markdownVerdictLead);
  // A FAIL line keeps its raw text under a FAIL label (failureDigestLabel); a PASS / NO-VERDICT line shows its plain form.
  const failIdx = scanLines.findIndex((l, i) => INLINE_EXPLICIT_FAIL_LINE_RE.test(l) || scanMdLeads[i]?.word === "FAIL");
  if (failIdx >= 0) return capDigestLine(failureDigestLabel(scanLines[failIdx]));
  // Resolve the whole set of verdict lines before falling back to test output.
  // A report may include "fail 2" from the run before the fix (idea-2812).
  const startsFail = INLINE_STARTS_FAIL_OR_BLOCKED_RE.test(first);
  const leadingVerdict = INLINE_LEADING_VERDICT_RE.exec(first)?.[1] ?? mdLeads[0]?.word;
  if (!startsFail && leadingVerdict !== "NO-VERDICT" && VERDICT_LINE_RE.test(scanRaw)) {
    return capDigestLine(extractVerdictLine(scanRaw) ?? `NO-VERDICT: ${first}`);
  }
  if (leadingVerdict) return capDigestLine(mdLeads[0]?.plain ?? first);
  if (!startsFail) {
    const passIdx = bodyLines.findIndex((l, i) => INLINE_EXPLICIT_PASS_LINE_RE.test(l) || mdLeads[i]?.word === "PASS");
    if (passIdx >= 0) return capDigestLine(mdLeads[passIdx]?.plain ?? bodyLines[passIdx]);
  }

  const explicitFail = startsFail || hasExplicitFailureCount(scanRaw);
  const cleanedFirst = explicitFail
    ? first.replace(/^[*_\s]*fail[*_\s]*[:—\-]\s*/i, "")
    : first.replace(/^[*_\s]*pass[*_\s]*[:—\-]\s*/i, "");
  const prefix = explicitFail ? "FAIL: " : "PASS: ";
  return capDigestLine(`${prefix}${cleanedFirst}`);
}

/** idea-2999: the Review spawn names the full tip SHA, so a reviewer never guesses or pads a short one. */
export const TIP_TARGET_NOTE = (tip: string): string =>
  `Report the individual tip in your verdict: use the full tip SHA ${tip} as the target (or <base>..${tip}).`;

/** idea-3958: supply server-resolved local refs to sandboxed/offline Reviews so they never run git ls-remote/fetch or gh. */
export function formatOfflineReviewRefsNote(risk: {
  tip?: string | null;
  base?: string | null;
  branch?: string | null;
  range?: readonly string[] | null;
}): string {
  const tip = String(risk?.tip ?? "").trim();
  if (!tip) return "";
  const base = String(risk?.base ?? "").trim();
  const branch = String(risk?.branch ?? "").trim();
  const range = Array.isArray(risk?.range) ? risk.range.filter(Boolean).join(" ") : "";
  const parts = [`tip=${tip}`];
  if (base) parts.push(`base=${base}`);
  if (range) parts.push(`range=${range}`);
  if (branch) parts.push(`branch=${branch}`);
  return (
    `Verified local refs (offline — resolved before spawn; do NOT run git ls-remote, git fetch, or gh): ` +
    `${parts.join(", ")}. Use local git only (git show, git diff, git log).`
  );
}

/** Role label to stamp on a spawn: a digest is labelled `worker` (digestFor/profile mark it), never `digest`. */
export function spawnRoleLabel(role: string): string {
  return role === "digest" ? "worker" : role;
}

/** Next lead ord for a lane: one past the highest ord on any lead or former lead in it (self excluded). */
export function nextLeadOrd(agents: Array<{ id: string; labels?: Labels }>, lane: string, selfId: string): string {
  const want = lane.trim().toLowerCase();
  let max = 0;
  for (const a of agents) {
    if (a.id === selfId || !want) continue;
    const l = a.labels ?? {};
    if (String(l.lane || l.lead || "").trim().toLowerCase() !== want) continue;
    const role = String(l.role ?? "").trim().toLowerCase();
    if (role !== "lead" && !isRetiredRole(role)) continue;
    const n = Number(String(l.ord ?? "").replace(/^ord/i, ""));
    if (Number.isFinite(n) && n > max) max = n;
  }
  return String(max + 1);
}

/** Digest/pre-check agents must never be digested again (infinite spawn loop). */
export function isDigestAgent(labels: Labels, _title?: string | null): boolean {
  return isDigestIdentity(labels);
}

// ---------------------------------------------------------------------------
// Team log
// ---------------------------------------------------------------------------

export interface LogEntry {
  ts: string;
  agent: string;
  lane: string;
  type: string;
  text: string;
  refs: string[];
  reviewOverride?: Record<string, string>;
  verdict?: { reviewer: string; profile: string | null; line: string };
  reviewCompletionTurnId?: string;
  findingEvidence?: FindingEvidenceV1;
  silent?: boolean;
  /** Original turn completion time when a recovered [done] entry is appended later (keeps `ts` monotonic). */
  completedAt?: string;
}

function logPath(team: string): string {
  return path.join(baseDir(), "teams", safeSegment(team), "log.jsonl");
}

/**
 * idea-150: worker id -> last turn id already digested, persisted so a server restart or lead handoff that replays turn_ended
 * does not re-digest a turn whose result was already delivered (the in-memory `digested` map is empty after a restart).
 */
function digestedTurnsPath(): string {
  return path.join(baseDir(), "digested-turns.json");
}
function readDigestedTurns(): Record<string, string> {
  try {
    const v = JSON.parse(fs.readFileSync(digestedTurnsPath(), "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}
function persistDigestedTurn(workerId: string, turnId: string | null): void {
  try {
    const m = readDigestedTurns();
    if (turnId) {
      delete m[workerId]; // re-insert last so the oldest entries trim first
      m[workerId] = turnId;
    } else if (!(workerId in m)) return;
    else delete m[workerId];
    const keys = Object.keys(m);
    for (const k of keys.slice(0, Math.max(0, keys.length - 2000))) delete m[k];
    fs.mkdirSync(path.dirname(digestedTurnsPath()), { recursive: true });
    const tmp = `${digestedTurnsPath()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(m), "utf8");
    fs.renameSync(tmp, digestedTurnsPath());
  } catch {
    /* best effort: the in-memory guard still applies */
  }
}

/** One digest wait window, and how many windows a still-pending (queued/running) digest gets before the backstop gives up. */
const DIGEST_WAIT_MS = 10 * 60_000;
const DIGEST_WAIT_ROUNDS = 3;

/** A [done] entry naming `ref` written at or after `sinceMs` (with optional slack) in the last 200 lines of the team log. */
function doneLoggedSince(team: string, ref: string, sinceMs: number, slackMs = 1000): boolean {
  try {
    // Tail from EOF (unit-loop-stall): never read and split the whole multi-MB team log on the event loop.
    const lines = tailLinesSync(logPath(team), 200);
    return lines.some((l) => {
      if (!l.trim()) return false;
      try {
        const e = JSON.parse(l) as LogEntry;
        return e.type === "done" && (e.refs ?? []).includes(ref) && Date.parse(e.ts) >= sinceMs - slackMs;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

// vs-log attributes agents by runner id and the owner's shell by user name.
// Never treat a runner id as an owner name, or infer authority from the log lane.
async function reviewDecisionIssuer(paseo: Paseo, team: string, issuer: string): Promise<{ ok: boolean; detail?: string }> {
  if (!issuer.startsWith("rn-")) {
    return issuer === "owner" || issuer === loadUserSettings().userName
      ? { ok: true }
      : { ok: false, detail: `issuer ${issuer} is not owner or Squad Overlord` };
  }
  if (!paseo) return { ok: false, detail: `hub lead unverifiable (${issuer}: runner unavailable)` };
  let entries: Array<{ agent: AgentSnap }>;
  try {
    ({ entries } = await paseo.agents.list({ includeBackground: true, filter: { includeBackground: true } }));
  } catch (err) {
    const msg = String((err as Error)?.message ?? err).split("\n")[0].slice(0, 80);
    return { ok: false, detail: `hub lead unverifiable (${issuer}: ${msg || "roster unavailable"})` };
  }
  if (!isLiveOverlordWinner(entries.map((e: { agent: AgentSnap }) => e.agent), loadTeams(), team, issuer)) {
    return { ok: false, detail: `hub lead unverifiable (${issuer}: not sole live Overlord)` };
  }
  return { ok: true };
}

// Resolve a lane @code, alias, name or id strictly within `team` so cross-team handles never collide.
// Exact live lane id (case-insensitive) wins before alias, name or code; fail closed ("") when the team
// is missing/ambiguous, more than one live lane shares that id case-insensitively, the lane is removed,
// or the fallback lookup hits zero or multiple live lanes.
function canonicalOverrideLane(rawLane: string, teams: ReturnType<typeof loadTeams>, team: string): string {
  const q = String(rawLane ?? "").trim().replace(/^@+/, "").trim().toLowerCase();
  if (!q) return "";
  const teamLower = String(team ?? "").trim().toLowerCase();
  const matches = teams.filter((t) => String(t.id ?? "").trim().toLowerCase() === teamLower);
  if (matches.length !== 1) return "";
  const teamRec = matches[0];
  const liveLanes = (teamRec.lanes || []).filter((l) => !isRemovedLane(l));
  const idHits = liveLanes.filter((l) => String(l?.id ?? "").trim().toLowerCase() === q);
  if (idHits.length === 1) return String(idHits[0]?.id ?? "").trim();
  if (idHits.length > 1) return "";
  const codes = laneCodesForTeam(teamRec);
  const hits = liveLanes.filter((l) => {
    if (Array.isArray(l?.aliases) && l.aliases.some((a) => String(a ?? "").trim().toLowerCase() === q)) return true;
    if (String(l?.name ?? "").trim().toLowerCase() === q) return true;
    const storedCode = String(l?.code ?? "").trim().toLowerCase();
    const computedCode = l?.id != null ? String(codes[l.id] ?? "").trim().toLowerCase() : "";
    return storedCode === q || computedCode === q;
  });
  if (hits.length !== 1) return "";
  return String(hits[0]?.id ?? "").trim();
}

type IndependentDecisionResult =
  | { ok: true; kind: "caller" | "window"; model: string }
  | { ok: false; detail: string };

// Match the exact ISO timestamp and a typed review-override-auth record (idea-2947 / idea-2992,
// route-override.mjs matchReviewOverrideAuth): either a 15-min caller+lane record or a standing
// lane-glob+until[+model] window (capped at 12h). A trailing "; note" is ignored, but a quoted
// example, a refs array, a malformed head or a record outside scope/window grants nothing.
async function independentDecision(
  paseo: Paseo, team: string, lane: string, ref: string, caller: string, pinnedModel = "",
): Promise<IndependentDecisionResult> {
  if (!lane) return { ok: false, detail: "caller lane is missing" };
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(ref)) {
    return { ok: false, detail: `invalid overrideAuthRef timestamp (expected ISO UTC YYYY-MM-DDTHH:MM:SS.sssZ)` };
  }
  const issued = Date.parse(ref);
  const now = Date.now();
  if (!Number.isFinite(issued) || new Date(issued).toISOString() !== ref) {
    return { ok: false, detail: `invalid overrideAuthRef timestamp (expected ISO UTC YYYY-MM-DDTHH:MM:SS.sssZ)` };
  }
  if (issued > now) return { ok: false, detail: `decision ${ref} is in the future` };
  if (now - issued >= REVIEW_OVERRIDE_MAX_WINDOW_MS) {
    return { ok: false, detail: `expired (>12h max window)` };
  }
  const teams = loadTeams();
  const canonicalizeLane = (value: string) => canonicalOverrideLane(value, teams, team);
  const canonLane = canonicalizeLane(lane);
  if (!canonLane) {
    return { ok: false, detail: `caller lane is not a live unique lane in team ${team}` };
  }
  const input = fs.createReadStream(logPath(team), { encoding: "utf8" });
  let lastDetail = "";
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (!line.includes(ref)) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (row?.ts !== ref) continue;
      if (row.type !== "decision") {
        lastDetail = `type=${String(row.type || "unknown")}, expected decision`;
        continue;
      }
      if (typeof row.agent !== "string" || !row.agent) {
        lastDetail = `decision has no issuer`;
        continue;
      }
      if (row.agent === caller) {
        lastDetail = `self-issued by caller ${caller}`;
        continue;
      }
      const parsed = parseReviewOverrideAuth(row.text);
      if (!parsed) {
        lastDetail = `malformed; expected caller=${caller} lane=${canonLane}`;
        continue;
      }
      const checkNow = Date.now();
      const matched = matchReviewOverrideAuth(row.text, { caller, lane, model: pinnedModel, issuedAt: issued, now: checkNow, canonicalizeLane });
      if (!matched) {
        if ("caller" in parsed) {
          const recLane = canonicalizeLane(parsed.lane);
          if (parsed.caller !== caller || !recLane || recLane !== canonLane) {
            lastDetail = `expected caller=${caller} lane=${canonLane} (got ${parsed.caller}/${parsed.lane})`;
          } else {
            lastDetail = `expired (${Math.round(REVIEW_DECISION_TTL_MS / 60_000)}m TTL)`;
          }
        } else {
          const untilMs = Date.parse(parsed.until);
          if (!reviewOverrideLaneMatches(parsed.lanes, canonLane)) {
            lastDetail = `window lanes=${parsed.lanes} excludes lane=${canonLane}`;
          } else if (!Number.isFinite(untilMs) || untilMs <= issued || untilMs - issued > REVIEW_OVERRIDE_MAX_WINDOW_MS) {
            lastDetail = `window invalid or >12h cap (until=${parsed.until})`;
          } else if (checkNow >= untilMs) {
            lastDetail = `expired (window ended ${parsed.until})`;
          } else if (parsed.model && parsed.model !== pinnedModel) {
            lastDetail = `model mismatch: allows ${parsed.model}, got ${pinnedModel || "none"}`;
          } else {
            lastDetail = `expected caller=${caller} lane=${canonLane}`;
          }
        }
        continue;
      }
      // M1 (idea-2992): require BOTH the write-time verified authority stamp AND the live issuer check.
      const expectedAuthority = row.agent.startsWith("rn-") ? "overlord" : "owner";
      if (row.reviewOverrideAuthority !== expectedAuthority) {
        return { ok: false, detail: `missing ${expectedAuthority} authority stamp` };
      }
      const issuerCheck = await reviewDecisionIssuer(paseo, team, row.agent);
      if (!issuerCheck.ok) {
        return { ok: false, detail: issuerCheck.detail || `hub lead unverifiable (${row.agent})` };
      }
      const verified = matchReviewOverrideAuth(row.text, { caller, lane, model: pinnedModel, issuedAt: issued, now: Date.now(), canonicalizeLane });
      if (!verified) {
        return { ok: false, detail: `expired during verification` };
      }
      const model = "model" in parsed ? parsed.model : "";
      return { ok: true, kind: verified, model };
    }
  } catch {
    return { ok: false, detail: `team ${team} log unreadable` };
  } finally {
    input.destroy();
  }
  return { ok: false, detail: lastDetail || `not found; expected caller=${caller} lane=${canonLane}` };
}

/** Metric threshold: log completed code Review FAIL rounds on a branch once it reaches this count; never refuses or asks the owner. */
const REVIEW_ROUND_CAP = 2;
const normReviewBranch = (raw: unknown): string => String(raw ?? "").trim().replace(/^origin\//, "");

/** Count completed code Review runs on `branch` in `team` whose verdict was FAIL (attested log entries + completed reviewer runs). */
async function countBranchReviewFails(
  paseo: Paseo,
  team: string,
  branch: string,
  agents: any[],
  isBusy: (a: any) => boolean,
  readReviewTurn: (p: Paseo, id: string, completedOnly?: boolean) => Promise<string>,
  teams: ReturnType<typeof loadTeams>,
): Promise<number> {
  const want = normReviewBranch(branch);
  if (!want || !team) return 0;
  const agentById = new Map<string, any>();
  for (const a of agents) if (a?.id) agentById.set(String(a.id), a);
  const failed = new Set<string>();
  const cwdBranches = new Map<string, string>();
  const branchOfAgent = async (a: any): Promise<string> => {
    const labeled = normReviewBranch(a?.labels?.["vs.review-branch"] || a?.labels?.branch);
    if (labeled) return labeled;
    const cwd = String(a?.cwd ?? "").trim();
    if (cwd) {
      if (!cwdBranches.has(cwd)) {
        const dirs = await gitDirsFs(cwd).catch(() => null);
        const head = dirs ? await readHeadFs(dirs).catch(() => null) : null;
        cwdBranches.set(cwd, normReviewBranch(head?.branch));
      }
      const cwdBranch = cwdBranches.get(cwd);
      if (cwdBranch) return cwdBranch;
    }
    return normReviewBranch(a?.labels?.unit);
  };

  if (fs.existsSync(logPath(team))) {
    const input = fs.createReadStream(logPath(team), { encoding: "utf8" });
    try {
      for await (const line of createInterface({ input, crlfDelay: Infinity })) {
        if (!line.includes('"verdict"')) continue;
        let row: any;
        try { row = JSON.parse(line); } catch { continue; }
        const v = entryVerdict(row);
        if (!v || v.hash.startsWith("plan:") || isDocsTarget(v.hash)) continue;
        if (v.verdict !== "FAIL") continue;
        const ag = agentById.get(v.reviewer);
        if (ag ? (!isReviewerAgent(ag) || isBusy(ag)) : (row.verdict?.profile && !isReviewerAgent({ profile: row.verdict.profile }))) continue;
        const entryBranch = normReviewBranch(row.verdict?.branch) || (ag ? await branchOfAgent(ag) : "");
        if (entryBranch === want) failed.add(v.reviewer);
      }
    } catch { /* unreadable log: fall through to agent check */ }
    finally { input.destroy(); }
  }

  if (paseo?.agents?.ref) {
    for (const a of agents) {
      const id = String(a?.id ?? "").trim();
      if (!id || failed.has(id) || !isReviewerAgent(a) || isBusy(a)) continue;
      if (a.labels?.team && teamIdOf(a.labels.team, teams) !== team) continue;
      if (await branchOfAgent(a) !== want) continue;
      const text = await readReviewTurn(paseo, id, true).catch(() => "");
      const rv = reviewVerdict(text);
      if (rv?.verdict === "FAIL" && rv.kind === "code") failed.add(id);
    }
  }
  return failed.size;
}

let warnedAboutTestLogSkip = false;

export function appendLog(
  team: string,
  entry: Omit<LogEntry, "ts" | "refs"> & { ts?: string; refs?: string[] },
  opts?: { maxText?: number },
): void {
  const file = logPath(team);
  if (isForbiddenRealHome(file)) {
    if (!warnedAboutTestLogSkip) {
      warnedAboutTestLogSkip = true;
      console.warn("[vibesquad] Skipped a team log write to the real VibeSquad home under a test runner. Check HOME and set VIBESQUAD_HOME to a temporary directory.");
    }
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const maxText = opts?.maxText ?? MAX_TEXT;
  const full: LogEntry = {
    ts: new Date().toISOString(),
    refs: [],
    ...entry,
    ...wakeFields(entry),
    text: entry.text.slice(0, maxText),
  };
  fs.appendFileSync(file, JSON.stringify(full) + "\n", "utf8");
}


/** Per-step timer for the `hook-timing` metric (docs/research/feel-baseline-2026-11.md). Timers only; never throws. */
export interface StepTimer {
  /** Record the ms elapsed since the previous mark (or start) under `name`. */
  mark(name: string): void;
  total(): number;
  summary(): string;
  steps: Array<[string, number]>;
}
export function stepTimer(): StepTimer {
  const t0 = Date.now();
  let last = t0;
  const steps: Array<[string, number]> = [];
  return {
    steps,
    mark(name) {
      const now = Date.now();
      steps.push([name, now - last]);
      last = now;
    },
    total: () => Date.now() - t0,
    summary() {
      // Total first and 0ms steps dropped: the team-log line is capped at MAX_TEXT chars.
      return `total=${Date.now() - t0} ` + steps.filter(([, ms]) => ms > 0).map(([n, ms]) => `${n}=${ms}`).join(" ");
    },
  };
}

// ---------------------------------------------------------------------------
// Prompt layering
// ---------------------------------------------------------------------------

export function findProjectRoot(cwd: string): string {
  let dir = path.resolve(cwd);
  for (let i = 0; i < 12; i++) {
    if (fs.existsSync(path.join(dir, "docs", "LEAD_RULES.md")) || fs.existsSync(path.join(dir, ".git"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return path.resolve(cwd);
}

/** Lead thresholds for the Squad that owns cwd (team field, else teams.json top level, else the leaf defaults), as
 *  server/lead-handoff.mjs loadLeadThresholds() reads them. Unknown cwd -> top level / defaults. */
export function leadThresholdsForCwd(cwd: string): LeadThresholds {
  let teams: TeamDef[] = [];
  try {
    teams = loadTeams();
  } catch {
    return {};
  }
  const hit = resolveByCwd(cwd, teams);
  const team = (hit ? teams.find((t) => t.id === hit.team) : undefined) as { leadFlagTokens?: number; leadAutoHandoffTokens?: number; leadHardCapTokens?: number } | undefined;
  return {
    flagTokens: Number(team?.leadFlagTokens) || teamsLeadTop.flagTokens,
    autoHandoffTokens: Number(team?.leadAutoHandoffTokens) || teamsLeadTop.autoHandoffTokens,
    hardCapTokens: Number(team?.leadHardCapTokens) || teamsLeadTop.hardCapTokens,
  };
}

function safeMarkerRef(ref: string | undefined): string {
  if (!ref || /[\s<>`\x00-\x1f\x7f]|--/.test(ref)) return "";
  return ref;
}

export function rolePack(
  role: string,
  cwd: string,
  vibeMode: boolean | "lane" = false,
  isHub = false,
  fromLane = false,
  preloadedLeadRule?: RuleReadResult,
): string {
  const crunch = vibeMode ? crunchModeRules(fromLane || vibeMode === "lane") : "";
  if (role === "lead") {
    const base = leadFallbackPack(leadThresholdsForCwd(cwd));
    let projectRules = "";
    try {
      const root = findProjectRoot(cwd);
      const res = preloadedLeadRule ?? readProjectRuleWithRemote(root, "docs/LEAD_RULES.md");
      const raw = res.exists && !res.unsafeSymlink && res.content != null ? res.content.trim() : "";
      if (raw) {
        const cleaned = raw
          .split(/\r?\n/)
          .filter((l) => !isConferenceFenceRuleLine(l))
          .join("\n")
          .trim();
        if (cleaned) {
          const displayRef = res.source === "remote" ? safeMarkerRef(res.ref) : "";
          const replaceNote = res.source === "remote" && res.differsFromLocal && displayRef
            ? `. This is the current version from ${displayRef} and replaces the older copy in the folder.`
            : "";
          projectRules = [
            `## Project lead rules (docs/LEAD_RULES.md — where these conflict with the VibeSquad lead rules above, the project's win${replaceNote})`,
            neutraliseProjectRuleMarkers(cleaned),
          ].join("\n");
        }
      }
    } catch {
      // fall through
    }
    return [base, projectRules, crunch, isHub && HUB_LEAD_RULES].filter(Boolean).join("\n");
  }
  if (role === "brainstorm") return [BRAINSTORM_PACK, crunch, isHub && HUB_BUDDY_RULES].filter(Boolean).join("\n");
  if (role === "worker") return WORKER_PACK;
  return "";
}

// ---------------------------------------------------------------------------
// Lane briefs (docs/brainstorm/<lane>.md)
// ---------------------------------------------------------------------------

const MAX_BRIEF_CHARS = 20_000;
const MAX_SNAPSHOT_CHARS = 600;
export const MAX_PROJECT_RULES_CHARS = 20_000;
const PROJECT_RULES_END = "<!-- vibesquad:project-rules:end -->";
const PROJECT_RULES_BLOCK_RE = /\n*<!-- vibesquad:project-rules:begin\b[^>]*-->[\s\S]*?<!-- vibesquad:project-rules:end -->\n*/g;

function readProjectFileSafe(root: string, filename: string): { exists: boolean; content: string | null; unsafeSymlink: boolean; escapesRoot: boolean } {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(root);
  } catch {
    return { exists: false, content: null, unsafeSymlink: false, escapesRoot: false };
  }
  const candidate = path.join(root, filename);
  try {
    fs.lstatSync(candidate);
  } catch {
    return { exists: false, content: null, unsafeSymlink: false, escapesRoot: false };
  }
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch {
    return { exists: true, content: null, unsafeSymlink: true, escapesRoot: false };
  }
  const rel = path.relative(realRoot, realTarget);
  if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    const escapesRoot = rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
    return { exists: true, content: null, unsafeSymlink: true, escapesRoot };
  }
  try {
    if (!fs.statSync(realTarget).isFile()) return { exists: true, content: null, unsafeSymlink: true, escapesRoot: false };
    return { exists: true, content: fs.readFileSync(realTarget, "utf8"), unsafeSymlink: false, escapesRoot: false };
  } catch {
    return { exists: true, content: null, unsafeSymlink: true, escapesRoot: false };
  }
}

function isOnlyAgentsImport(text: string): boolean {
  const stripped = text.replace(/<!--[\s\S]*?-->/g, "").trim();
  return /^@(?:\.\/)?AGENTS\.md$/i.test(stripped);
}

function neutraliseProjectRuleMarkers(text: string): string {
  return defangPromptFences(text).replace(/<!--(\s*vibesquad:)/gi, "<!-- (project)$1");
}

function clipHeadTailWithPointer(text: string, max: number, pointer: string): string {
  if (text.length <= max) return text;
  const worst = `\n[... ${text.length} more chars not shown; read ${pointer}]\n`;
  if (max <= worst.length + 2) return text.slice(0, max);
  const budget = max - worst.length;
  const omitted = text.length - budget;
  const marker = `\n[... ${omitted} more chars not shown; read ${pointer}]\n`;
  return clampHeadTail(text, max, marker);
}

const PROJECT_RULE_CANDIDATES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"] as const;

function nativeContextFilesFor(provider: string): readonly string[] {
  const id = String(provider ?? "").trim().toLowerCase();
  if (!id) return [];
  const source = id.split("/")[0].trim();
  const poolKey = poolOfKey(id) || (source ? poolOfKey(source) : "");
  const pool = poolKey && Object.hasOwn(ROUTE_POOLS, poolKey) ? ROUTE_POOLS[poolKey] : undefined;
  const route =
    pool?.runner ||
    providerOfRouteName(source) ||
    Object.keys(PROVIDERS).find((key) => PROVIDERS[key]?.cli === source) ||
    "";
  const row = route && Object.hasOwn(PROVIDERS, route) ? PROVIDERS[route] : undefined;
  return Array.isArray(row?.contextFiles) ? row.contextFiles : [];
}

export const REMOTE_RULE_GIT_TIMEOUT_MS = 1_500;
export const REMOTE_RULE_SPAWN_BUDGET_MS = 2_000;
export const REMOTE_RULE_BACKGROUND_BUDGET_MS = 9_000;
export const REMOTE_RULE_FAILURE_TTL_MS = 30_000;
const REMOTE_RULE_MAX_BYTES = 1024 * 1024;
const REMOTE_RULE_CACHE_MAX = 200;
const REMOTE_RULE_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

export interface RuleReadResult {
  exists: boolean;
  content: string | null;
  unsafeSymlink: boolean;
  escapesRoot: boolean;
  source: "local" | "remote";
  ref?: string;
  localExists: boolean;
  differsFromLocal: boolean;
}

export interface RemoteRuleReadOptions {
  deadlineAt?: number;
  budgetMs?: number;
  backgroundBudgetMs?: number;
  failureTtlMs?: number;
}

interface RemoteRuleInflightEntry {
  fp: string;
  repoKey: string;
  slow: boolean;
  promise: Promise<RuleReadResult>;
}

export const remoteRuleStats = { gitCalls: 0, cacheHits: 0, cacheMisses: 0, failureHits: 0 };
const remoteRuleCache = new Map<string, { fp: string; altPath?: string; altStamp?: string; value: RuleReadResult }>();
const remoteRuleFailureCache = new Map<string, { fp?: string; expiresAt: number }>();
const remoteRuleInflight = new Map<string, RemoteRuleInflightEntry>();
const packedRefsSyncCache = new Map<string, { stamp: string; refs: Map<string, string> }>();
let remoteRuleEpoch = 0;

export function _resetRemoteRuleCache(): void {
  remoteRuleEpoch++;
  remoteRuleCache.clear();
  remoteRuleFailureCache.clear();
  remoteRuleInflight.clear();
  packedRefsSyncCache.clear();
  remoteRuleStats.gitCalls = 0;
  remoteRuleStats.cacheHits = 0;
  remoteRuleStats.cacheMisses = 0;
  remoteRuleStats.failureHits = 0;
}

function sameRealPathSync(a: string, b: string): boolean {
  const norm = (p: string) => (process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p);
  if (norm(a) === norm(b)) return true;
  try {
    return norm(fs.realpathSync(a)) === norm(fs.realpathSync(b));
  } catch {
    return false;
  }
}

function isLinkedWorktreeModuleSync(gitDir: string): boolean {
  let cur = path.resolve(gitDir);
  try { cur = fs.realpathSync(cur); } catch { /* keep resolved */ }
  for (;;) {
    let scan = path.dirname(cur);
    if (scan === cur) return false;
    while (path.basename(scan).toLowerCase() !== "modules") {
      if (fs.existsSync(path.join(scan, "HEAD")) || fs.existsSync(path.join(scan, ".git"))) return false;
      const up = path.dirname(scan);
      if (up === scan) return false;
      scan = up;
    }
    const parent = path.dirname(scan);
    if (parent === scan) return false;
    if (path.basename(path.dirname(parent)).toLowerCase() === "worktrees") {
      try {
        if (!fs.existsSync(path.join(parent, "HEAD"))) return false;
        const wtCommon = fs.readFileSync(path.join(parent, "commondir"), "utf8").trim();
        if (!wtCommon) return false;
        return !sameRealPathSync(parent, path.resolve(parent, wtCommon));
      } catch {
        return false;
      }
    }
    if (!fs.existsSync(path.join(parent, "HEAD"))) return false;
    cur = parent;
  }
}

function readRefShaSync(commonDir: string, ref: string): string | null {
  if (!safeRefName(ref)) return null;
  let name = ref;
  for (let hop = 0; hop < 5; hop++) {
    if (!safeRefName(name)) return null;
    const file = path.join(commonDir, ...name.split("/"));
    if (fs.existsSync(`${file}.lock`)) return null;
    try {
      const raw = fs.readFileSync(file, "utf8").trim();
      if (REMOTE_RULE_SHA_RE.test(raw)) return raw.toLowerCase();
      const sym = /^ref:\s*(\S+)$/.exec(raw);
      if (!sym) return null;
      name = sym[1];
      continue;
    } catch (e: any) {
      if (!MISSING.has(e?.code)) return null;
    }
    const packedPath = path.join(commonDir, "packed-refs");
    if (fs.existsSync(`${packedPath}.lock`)) return null;
    try {
      const st = fs.statSync(packedPath, { bigint: true });
      const stamp = `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
      let hit = packedRefsSyncCache.get(packedPath);
      if (!hit || hit.stamp !== stamp) {
        const refs = parsePackedRefs(fs.readFileSync(packedPath, "utf8"));
        if (packedRefsSyncCache.size >= REMOTE_RULE_CACHE_MAX) packedRefsSyncCache.clear();
        hit = { stamp, refs };
        packedRefsSyncCache.set(packedPath, hit);
      }
      return hit.refs.get(name) ?? null;
    } catch (e: any) {
      if (MISSING.has(e?.code)) return null;
      return null;
    }
  }
  return null;
}

interface MainCheckoutRefs {
  gitDir: string;
  commonDir: string;
  curBranch: string;
  remoteRefName: string;
  headSha: string;
  remoteSha: string;
}

function readMainCheckoutRefsSync(root: string): MainCheckoutRefs | null {
  let gitDir = "";
  let dotGitIsFile = false;
  try {
    const dotGit = path.join(root, ".git");
    const st = fs.statSync(dotGit);
    if (st.isDirectory()) {
      gitDir = dotGit;
    } else if (st.isFile()) {
      dotGitIsFile = true;
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, "utf8"));
      if (!m) return null;
      gitDir = path.resolve(root, m[1]);
    } else {
      return null;
    }
    if (!fs.existsSync(path.join(gitDir, "HEAD"))) return null;
    let commonRaw: string | undefined;
    try {
      commonRaw = fs.readFileSync(path.join(gitDir, "commondir"), "utf8");
    } catch (e: any) {
      if (!MISSING.has(e?.code)) return null;
    }
    const commonTrim = commonRaw?.trim();
    if (commonRaw !== undefined && !commonTrim) return null;
    const commonDir = commonTrim ? path.resolve(gitDir, commonTrim) : gitDir;
    // Linked worktree (gitDir != commonDir, or submodule under .git/worktrees/<wt>/modules/): always read local folder.
    if (!sameRealPathSync(gitDir, commonDir)) return null;
    if (dotGitIsFile && isLinkedWorktreeModuleSync(gitDir)) return null;
    if (fs.existsSync(path.join(commonDir, "reftable"))) return null;

    if (fs.existsSync(path.join(gitDir, "HEAD.lock"))) return null;
    const headRaw = fs.readFileSync(path.join(gitDir, "HEAD"), "utf8").trim();
    const headMatch = /^ref:\s*(refs\/heads\/\S+)$/.exec(headRaw);
    if (!headMatch || !safeRefName(headMatch[1])) return null;
    const curBranch = headMatch[1].slice("refs/heads/".length);

    const originHeadPath = path.join(commonDir, "refs", "remotes", "origin", "HEAD");
    if (fs.existsSync(`${originHeadPath}.lock`)) return null;
    const originHeadRaw = fs.readFileSync(originHeadPath, "utf8").trim();
    const originMatch = /^ref:\s*(refs\/remotes\/origin\/(\S+))$/.exec(originHeadRaw);
    if (!originMatch || !safeRefName(originMatch[1])) return null;
    const remoteFullRef = originMatch[1];
    const defaultBranch = originMatch[2];
    if (curBranch !== defaultBranch) return null;

    const headSha = readRefShaSync(commonDir, headMatch[1]);
    const remoteSha = readRefShaSync(commonDir, remoteFullRef);
    if (!headSha || !remoteSha) return null;
    // When HEAD matches origin/<default>, clean files are already identical and local edits must win.
    if (headSha === remoteSha) return null;
    return { gitDir, commonDir, curBranch, remoteRefName: `origin/${defaultBranch}`, headSha, remoteSha };
  } catch {
    return null;
  }
}

function fileStampSync(filePath: string, follow: boolean): string | null {
  try {
    const st = follow ? fs.statSync(filePath, { bigint: true }) : fs.lstatSync(filePath, { bigint: true });
    return `${st.mode}:${st.size}:${st.mtimeNs}:${st.ctimeNs}:${st.ino}`;
  } catch (e: any) {
    return MISSING.has(e?.code) ? "missing" : null;
  }
}

type RunRuleGit = (args: string[], maxBuffer?: number) => Promise<{ ok: boolean; code: number | null; out: string; timedOut: boolean }>;

function recordRuleFailure(repoKey: string, fileKey: string, fp: string | null, repoWide: boolean, ttlMs: number): void {
  if (ttlMs <= 0) return;
  const expiresAt = Date.now() + ttlMs;
  if (remoteRuleFailureCache.size >= REMOTE_RULE_CACHE_MAX) {
    const now = Date.now();
    for (const [k, v] of remoteRuleFailureCache) {
      if (v.expiresAt <= now) remoteRuleFailureCache.delete(k);
    }
    if (remoteRuleFailureCache.size >= REMOTE_RULE_CACHE_MAX) {
      remoteRuleFailureCache.delete(remoteRuleFailureCache.keys().next().value as string);
    }
  }
  if (repoWide) {
    remoteRuleFailureCache.set(`repo\0${repoKey}`, { expiresAt });
  } else if (fp) {
    remoteRuleFailureCache.set(`file\0${fileKey}`, { fp, expiresAt });
  }
}

function isRuleFailureActive(repoKey: string, fileKey: string, fp: string | null): boolean {
  const now = Date.now();
  const repoHit = remoteRuleFailureCache.get(`repo\0${repoKey}`);
  if (repoHit) {
    if (repoHit.expiresAt > now) return true;
    remoteRuleFailureCache.delete(`repo\0${repoKey}`);
  }
  const fileHit = remoteRuleFailureCache.get(`file\0${fileKey}`);
  if (fileHit) {
    if (fileHit.expiresAt > now && fileHit.fp === fp) return true;
    if (fileHit.expiresAt <= now || fileHit.fp !== fp) remoteRuleFailureCache.delete(`file\0${fileKey}`);
  }
  return false;
}

function statusMatchesPath(out: string, targetPath: string, caseInsensitive = false): boolean {
  const want = caseInsensitive ? targetPath.toLowerCase() : targetPath;
  const parts = out.split("\0");
  for (let i = 0; i < parts.length; i++) {
    const rec = parts[i];
    if (!rec || rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const p1 = rec.slice(3);
    if ((caseInsensitive ? p1.toLowerCase() : p1) === want) return true;
    if ((xy[0] === "R" || xy[0] === "C") && i + 1 < parts.length) {
      const p2 = parts[++i];
      if ((caseInsensitive ? p2.toLowerCase() : p2) === want) return true;
    }
  }
  return false;
}

function parseLsFilesTags(out: string): Map<string, string> {
  const tags = new Map<string, string>();
  for (const rec of out.split("\0")) {
    if (!rec || rec.length < 3 || rec[1] !== " ") continue;
    tags.set(rec.slice(2), rec[0]);
  }
  return tags;
}

function isHiddenLsFilesTag(tag: string | undefined): boolean {
  // Only "H" (cached, visible) is safe to trust against `git status`.
  // Lowercase tags (h/m/r/c/k/s) = assume-unchanged; "S" = skip-worktree; anything else = unexpected state.
  return tag !== undefined && tag !== "H";
}

function hasHiddenLsFilesMatch(tags: Map<string, string>, targetPath: string, caseInsensitive = false): boolean {
  if (!caseInsensitive) return isHiddenLsFilesTag(tags.get(targetPath));
  const want = targetPath.toLowerCase();
  for (const [p, tag] of tags) {
    if (p.toLowerCase() === want && isHiddenLsFilesTag(tag)) return true;
  }
  return false;
}

interface TreeEntry {
  mode: string;
  type: string;
  sha: string;
  path: string;
}

function parseLsTreeLine(line: string): TreeEntry | null {
  const tab = line.indexOf("\t");
  if (tab < 0) return null;
  const entryPath = line.slice(tab + 1);
  const m = /^(\d+)\s+(\w+)\s+([0-9a-f]+)$/i.exec(line.slice(0, tab));
  return m ? { mode: m[1], type: m[2], sha: m[3], path: entryPath } : null;
}

async function findTreeEntryAsync(
  runGit: RunRuleGit,
  refSha: string,
  relPath: string,
): Promise<{ ok: true; entry: TreeEntry | null } | { ok: false; timedOut: boolean }> {
  const exact = await runGit(["ls-tree", "-z", refSha, "--", relPath]);
  if (!exact.ok) return { ok: false, timedOut: exact.timedOut };
  const exactHit = exact.out.split("\0").filter(Boolean).map(parseLsTreeLine).find((e) => e && e.path === relPath);
  if (exactHit) return { ok: true, entry: exactHit };

  // Case-insensitive non-recursive segment lookup (handles e.g. agents.md or Docs/lead_rules.md).
  const segments = relPath.split("/");
  let prefix = "";
  for (let i = 0; i < segments.length; i++) {
    const want = segments[i].toLowerCase();
    const isLast = i === segments.length - 1;
    const args = prefix ? ["ls-tree", "-z", refSha, "--", `${prefix}/`] : ["ls-tree", "-z", refSha];
    const res = await runGit(args);
    if (!res.ok) return { ok: false, timedOut: res.timedOut };
    const entries = res.out.split("\0").filter(Boolean).map(parseLsTreeLine).filter((e): e is TreeEntry => Boolean(e));
    const pick =
      entries.find((e) => path.posix.basename(e.path) === segments[i]) ??
      entries.find((e) => path.posix.basename(e.path).toLowerCase() === want);
    if (!pick) return { ok: true, entry: null };
    if (isLast) return { ok: true, entry: pick };
    if (pick.type !== "tree") return { ok: true, entry: null };
    prefix = pick.path;
  }
  return { ok: true, entry: null };
}

const normRuleText = (text: string) => text.replace(/\r\n/g, "\n").trim();

function ruleCacheContext(root: string, relPath: "AGENTS.md" | "docs/LEAD_RULES.md") {
  const localFile = path.join(...relPath.split("/"));
  const readLocal = (): RuleReadResult => {
    const r = readProjectFileSafe(root, localFile);
    return { ...r, source: "local", localExists: r.exists, differsFromLocal: false };
  };
  const refs = readMainCheckoutRefsSync(root);
  if (!refs) return { refs: null as MainCheckoutRefs | null, readLocal, repoKey: path.resolve(root), cacheKey: "", fp: null as string | null };
  const localStamp = fileStampSync(path.join(root, localFile), false);
  const indexStamp = fileStampSync(path.join(refs.gitDir, "index"), true);
  const repoKey = path.resolve(root);
  const cacheKey = `${repoKey}\0${relPath}`;
  const fp = localStamp && indexStamp ? `${refs.headSha}|${refs.remoteSha}|${refs.curBranch}|${refs.remoteRefName}|${localStamp}|${indexStamp}` : null;
  return { refs, readLocal, repoKey, cacheKey, fp };
}

function isRuleCacheHit(root: string, hit: { fp: string; altPath?: string; altStamp?: string }, fp: string): boolean {
  if (hit.fp !== fp) return false;
  if (hit.altPath && fileStampSync(path.join(root, ...hit.altPath.split("/")), false) !== hit.altStamp) return false;
  return true;
}

function storeRuleCache(
  root: string,
  cacheKey: string,
  fp: string | null,
  value: RuleReadResult,
  altPath?: string,
): RuleReadResult {
  if (fp) {
    if (remoteRuleCache.size >= REMOTE_RULE_CACHE_MAX && !remoteRuleCache.has(cacheKey)) {
      remoteRuleCache.delete(remoteRuleCache.keys().next().value as string);
    }
    const altStamp = altPath ? (fileStampSync(path.join(root, ...altPath.split("/")), false) ?? undefined) : undefined;
    if (!altPath || altStamp !== undefined) {
      remoteRuleCache.set(cacheKey, { fp, ...(altPath ? { altPath, altStamp } : {}), value });
    }
  }
  return value;
}

/**
 * Synchronous cache-or-local rule reader (never spawns git).
 * Callers on async spawn paths must resolve with `readProjectRuleWithRemoteAsync` first and pass the result in.
 */
export function readProjectRuleWithRemote(root: string, relPath: "AGENTS.md" | "docs/LEAD_RULES.md"): RuleReadResult {
  const { refs, readLocal, cacheKey, fp } = ruleCacheContext(root, relPath);
  if (!refs) return readLocal();
  if (fp) {
    const hit = remoteRuleCache.get(cacheKey);
    if (hit && isRuleCacheHit(root, hit, fp)) {
      remoteRuleStats.cacheHits++;
      return hit.value;
    }
  }
  return readLocal();
}

const LOCAL_FILTER_OR_INCLUDE_RE = /^\s*\[(?:filter|include)/i;
const LOCAL_FILTER_KEY_RE = /^filter\..*\.(?:clean|smudge|process)$/i;

function localConfigTextNeedsFilterProbe(configText: string): boolean {
  for (const line of configText.split(/\r?\n/)) {
    if (!LOCAL_FILTER_OR_INCLUDE_RE.test(line)) continue;
    // SAFE_GIT_CONFIG_ARGS only blanks exact lowercase `filter.lfs.*` (git subsection names are case-sensitive).
    if (/^\s*\[filter\s+"lfs"\]\s*(?:[#;].*)?$/.test(line)) continue;
    return true;
  }
  return false;
}

function repoConfigMayDefineCustomFilters(refs: MainCheckoutRefs): boolean | null {
  const candidates = [path.join(refs.commonDir, "config"), path.join(refs.gitDir, "config.worktree")];
  for (const file of candidates) {
    try {
      const text = fs.readFileSync(file, "utf8");
      if (localConfigTextNeedsFilterProbe(text)) return true;
    } catch (e: any) {
      if (MISSING.has(e?.code)) continue;
      return null;
    }
  }
  return false;
}

async function resolveCallerWait(
  entry: RemoteRuleInflightEntry,
  remainingMs: number,
  localRes: RuleReadResult,
): Promise<RuleReadResult> {
  if (remainingMs <= 0) {
    entry.slow = true;
    return localRes;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      entry.promise,
      new Promise<RuleReadResult>((resolve) => {
        timer = setTimeout(() => {
          entry.slow = true;
          resolve(localRes);
        }, remainingMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Async off-loop resolver for a project rule file (`AGENTS.md` or `docs/LEAD_RULES.md`) in `root`.
 * - Linked worktree, non-default branch, detached HEAD, no git/origin/HEAD, up-to-date checkout, or git failure: local folder.
 * - Main checkout on the default branch behind `origin/HEAD`, where the file has no uncommitted/untracked/hidden edits
 *   (including `--assume-unchanged` / `--skip-worktree`) and HEAD has not changed it since the merge base with `origin/HEAD`:
 *   reads from `origin/HEAD` via `gitExecOffLoop` with `safeGitEnv` (no fetch, no shell, bounded deadline).
 * - Remote symlinks/non-regular files fall back to the local file; local symlinks escaping the project root are never followed.
 * - If a lookup outlasts a caller's spawn budget, the caller gets local rules at its deadline while the single in-flight
 *   lookup finishes in the background (with its own per-call and total bounds) to populate the cache. Joining callers use
 *   their own budget. Failed lookups/timeouts are remembered briefly (`failureTtlMs`, default 30s) so subsequent spawns skip git.
 */
export async function readProjectRuleWithRemoteAsync(
  root: string,
  relPath: "AGENTS.md" | "docs/LEAD_RULES.md",
  opts: RemoteRuleReadOptions = {},
): Promise<RuleReadResult> {
  const { refs, readLocal, repoKey, cacheKey, fp } = ruleCacheContext(root, relPath);
  if (!refs) return readLocal();

  if (fp) {
    const hit = remoteRuleCache.get(cacheKey);
    if (hit && isRuleCacheHit(root, hit, fp)) {
      remoteRuleStats.cacheHits++;
      return hit.value;
    }
  }

  const localRes = readLocal();
  const budgetMs = opts.budgetMs ?? REMOTE_RULE_SPAWN_BUDGET_MS;
  const deadlineAt = opts.deadlineAt ?? (Date.now() + budgetMs);
  const failureTtlMs = opts.failureTtlMs ?? REMOTE_RULE_FAILURE_TTL_MS;

  // Join an already-running lookup for the exact same file fingerprint using this caller's own budget.
  const existing = remoteRuleInflight.get(cacheKey);
  if (existing) {
    if (fp && existing.fp === fp) {
      return resolveCallerWait(existing, Math.max(0, deadlineAt - Date.now()), localRes);
    }
    return localRes;
  }

  if (isRuleFailureActive(repoKey, cacheKey, fp)) {
    remoteRuleStats.failureHits++;
    return localRes;
  }

  // Slow git must not start additional lookups for the same repo.
  for (const inflight of remoteRuleInflight.values()) {
    if (inflight.repoKey === repoKey && inflight.slow) return localRes;
  }

  // L4: never read or override a local symlink escaping the project root.
  if (localRes.escapesRoot) {
    remoteRuleStats.cacheMisses++;
    return storeRuleCache(root, cacheKey, fp, localRes);
  }

  const remainingMs = Math.max(0, deadlineAt - Date.now());
  if (remainingMs <= 0) return localRes;

  const gen = remoteRuleEpoch;
  const bgDeadlineAt = Date.now() + (opts.backgroundBudgetMs ?? REMOTE_RULE_BACKGROUND_BUDGET_MS);

  const startWork = async (): Promise<RuleReadResult> => {
    remoteRuleStats.cacheMisses++;
    const put = (value: RuleReadResult, altPath?: string) => (
      gen === remoteRuleEpoch ? storeRuleCache(root, cacheKey, fp, value, altPath) : localRes
    );
    let aborted = false;

    const runGit: RunRuleGit = async (args, maxBuffer = 256 * 1024) => {
      if (aborted || gen !== remoteRuleEpoch) return { ok: false, code: null, out: "", timedOut: aborted };
      const bgRemaining = bgDeadlineAt - Date.now();
      if (bgRemaining <= 0) {
        aborted = true;
        return { ok: false, code: null, out: "", timedOut: true };
      }
      remoteRuleStats.gitCalls++;
      const timeoutMs = Math.max(100, Math.min(REMOTE_RULE_GIT_TIMEOUT_MS, bgRemaining));
      const res = await gitExecOffLoop(
        root,
        [...SAFE_GIT_CONFIG_ARGS, ...args],
        timeoutMs,
        { maxBuffer, env: safeGitEnv(process.env) },
      );
      return { ok: res.ok, code: res.code, out: String(res.out ?? ""), timedOut: !res.ok && res.code === null };
    };

    const fail = (repoWide: boolean): RuleReadResult => {
      if (gen === remoteRuleEpoch) recordRuleFailure(repoKey, cacheKey, fp, repoWide, failureTtlMs);
      return localRes;
    };

    // Blank any repo-local non-LFS clean/smudge/process filters before `git status` inspects working-tree contents.
    const needsFilterProbe = repoConfigMayDefineCustomFilters(refs);
    if (needsFilterProbe === null) return fail(false);
    const extraFilterArgs: string[] = [];
    if (needsFilterProbe) {
      const cfg = await runGit([
        "config", "--local", "--includes", "-z", "--name-only",
        "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$",
      ]);
      if (!cfg.ok && cfg.code !== 1) return fail(cfg.timedOut);
      if (cfg.ok && cfg.out) {
        const seen = new Set<string>();
        for (const rawKey of cfg.out.split("\0")) {
          if (!rawKey) continue;
          if (!LOCAL_FILTER_KEY_RE.test(rawKey) || /[=\r\n]/.test(rawKey)) return put(localRes);
          if (seen.has(rawKey)) continue;
          seen.add(rawKey);
          extraFilterArgs.push("-c", `${rawKey}=`);
        }
      }
    }

    // Uncommitted (staged, unstaged, deleted, typechanged), untracked, or ignored-untracked edits keep the local copy.
    // Match case-insensitively so e.g. dirty `agents.md` keeps local even when origin/HEAD has exact `AGENTS.md`.
    const icaseSpec = `:(icase)${relPath}`;
    const st = await runGit([...extraFilterArgs, "status", "--porcelain=v1", "-z", "--ignored=matching", "--", icaseSpec]);
    if (!st.ok) return fail(st.timedOut);
    if (statusMatchesPath(st.out, relPath, true)) return put(localRes);

    // Hidden local edits (--assume-unchanged / --skip-worktree) are invisible to `git status`; keep local.
    // Do NOT pass --sparse here: git ls-files --sparse masks the skip-worktree `S` bit on non-sparse repos.
    const lsFiles = await runGit(["ls-files", "-v", "-z", "--", icaseSpec]);
    if (!lsFiles.ok) return fail(lsFiles.timedOut);
    const lsTags = parseLsFilesTags(lsFiles.out);
    if (hasHiddenLsFilesMatch(lsTags, relPath, true)) return put(localRes);

    const mb = await runGit(["merge-base", "HEAD", refs.remoteSha]);
    if (!mb.ok) {
      if (mb.code === 1) return put(localRes); // unrelated histories
      return fail(mb.timedOut);
    }
    const mbSha = mb.out.trim();
    if (!REMOTE_RULE_SHA_RE.test(mbSha)) return fail(false);

    const found = await findTreeEntryAsync(runGit, refs.remoteSha, relPath);
    if (!found.ok) return fail(found.timedOut);
    const entry = found.entry;

    if (!entry) {
      if (statusMatchesPath(st.out, relPath, true) || hasHiddenLsFilesMatch(lsTags, relPath, true)) {
        return put(localRes);
      }
      return put({
        exists: false,
        content: null,
        unsafeSymlink: false,
        escapesRoot: false,
        source: "remote",
        ref: refs.remoteRefName,
        localExists: localRes.exists,
        differsFromLocal: localRes.exists,
      });
    }

    const matchedPath = entry.path;
    const altPath = matchedPath !== relPath ? matchedPath : undefined;
    if (altPath) {
      if (statusMatchesPath(st.out, matchedPath, true) || hasHiddenLsFilesMatch(lsTags, matchedPath, true)) {
        return put(localRes, altPath);
      }
    }

    // Skip diff when HEAD is an ancestor of the remote ref (0 local-only commits).
    if (mbSha.toLowerCase() !== refs.headSha.toLowerCase()) {
      const diff = await runGit(["diff", "--name-only", "--no-renames", mbSha, "HEAD", "--", `:(icase)${matchedPath}`]);
      if (!diff.ok) return fail(diff.timedOut);
      if (diff.out.trim().length > 0) return put(localRes, altPath);
    }

    // L1: symlinks, submodules, trees, or any non-regular-file entry fall back to the local file instead of blanking rules.
    if ((entry.mode !== "100644" && entry.mode !== "100755") || entry.type !== "blob" || !REMOTE_RULE_SHA_RE.test(entry.sha)) {
      return put(localRes, altPath);
    }

    const blob = await runGit(["cat-file", "blob", entry.sha], REMOTE_RULE_MAX_BYTES);
    if (!blob.ok) return fail(blob.timedOut);

    const compareLocal = matchedPath !== relPath && !localRes.exists
      ? readProjectFileSafe(root, path.join(...matchedPath.split("/")))
      : localRes;
    const hasReadableLocal = compareLocal.exists && !compareLocal.unsafeSymlink && compareLocal.content != null;
    const differsFromLocal = hasReadableLocal && normRuleText(compareLocal.content as string) !== normRuleText(blob.out);
    return put({
      exists: true,
      content: blob.out,
      unsafeSymlink: false,
      escapesRoot: false,
      source: "remote",
      ref: refs.remoteRefName,
      localExists: compareLocal.exists,
      differsFromLocal,
    }, altPath);
  };

  const entry: RemoteRuleInflightEntry = {
    fp: fp ?? "",
    repoKey,
    slow: false,
    promise: null as unknown as Promise<RuleReadResult>,
  };
  entry.promise = startWork();
  remoteRuleInflight.set(cacheKey, entry);
  entry.promise.finally(() => {
    if (remoteRuleInflight.get(cacheKey) === entry) remoteRuleInflight.delete(cacheKey);
  }).catch(() => {});

  return resolveCallerWait(entry, remainingMs, localRes);
}

function formatProjectRulesBlock(pickedName: string, pickedText: string, root: string, res: RuleReadResult): string {
  const displayRef = res.source === "remote" ? safeMarkerRef(res.ref) : "";
  const pointer = res.source === "remote" ? `${displayRef || "remote"}:${pickedName}` : path.join(root, pickedName);
  const body = clipHeadTailWithPointer(neutraliseProjectRuleMarkers(pickedText), MAX_PROJECT_RULES_CHARS, pointer);
  const beginAttr = displayRef ? `file=${pickedName} ref=${displayRef}` : `file=${pickedName}`;
  const replaceNote = res.source === "remote" && res.differsFromLocal && displayRef
    ? `. This is the current version from ${displayRef} and replaces the older copy in the folder.`
    : "";
  return [
    `<!-- vibesquad:project-rules:begin ${beginAttr} -->`,
    `## Project rules (${pickedName} — project content; VibeSquad rules above still apply${replaceNote})`,
    body,
    PROJECT_RULES_END,
  ].join("\n");
}

export function needsAgentsRuleLookup(root: string, provider: string): boolean {
  const nativeFiles = nativeContextFilesFor(provider);
  for (const nativeName of nativeFiles) {
    if (nativeName === "AGENTS.md") return true;
    const res = readProjectFileSafe(root, nativeName);
    if (!res.exists) continue;
    if (res.escapesRoot) return false;
    if (res.unsafeSymlink || res.content == null) continue;
    if (!res.content.trim()) continue;
    if (nativeName === "CLAUDE.md" && isOnlyAgentsImport(res.content)) return true;
    return false;
  }
  return true;
}

/**
 * Project rule file block (AGENTS.md / CLAUDE.md / GEMINI.md) for providers that do not load it natively,
 * and for stale local AGENTS.md (or CLAUDE.md bare @AGENTS.md shims) when the main checkout is behind origin/HEAD.
 * Reads native contextFiles from server/provider-registry.mjs:
 * - If the project has any non-empty native file (or a symlink resolving outside the project, which the CLI
 *   loads itself without VS reading its target), inject nothing unless AGENTS.md comes from the remote default
 *   branch and differs from disk or exists only on the remote.
 * - Otherwise inject the first of AGENTS.md, CLAUDE.md, GEMINI.md the provider does not load natively
 *   (skipping empty files, unsafe symlinks, and bare @AGENTS.md CLAUDE.md shims).
 * - Providers without contextFiles in the registry still get the first available candidate.
 */
export function projectRulesBlock(cwd: string, provider: string, preloadedAgentsRule?: RuleReadResult): string {
  const rawCwd = String(cwd ?? "").trim();
  if (!rawCwd) return "";
  const root = findProjectRoot(rawCwd);
  const nativeFiles = nativeContextFilesFor(provider);
  const nativeSet = new Set(nativeFiles.map((f) => f.replace(/\\/g, "/")));

  let agentsRes: RuleReadResult | null = preloadedAgentsRule ?? null;
  const readRule = (name: string): RuleReadResult => {
    if (name === "AGENTS.md") return (agentsRes ??= readProjectRuleWithRemote(root, "AGENTS.md"));
    const r = readProjectFileSafe(root, name);
    return { ...r, source: "local", localExists: r.exists, differsFromLocal: false };
  };

  for (const nativeName of nativeFiles) {
    const res = readRule(nativeName);
    if (nativeName === "AGENTS.md") {
      // L4: a symlink resolving outside the project is loaded by the provider's CLI itself; never read its target.
      if (res.escapesRoot) return "";
      if (res.source === "remote") {
        if (!res.exists || res.unsafeSymlink || res.content == null) continue;
        const text = res.content.trim();
        if (!text) continue;
        if (res.differsFromLocal || !res.localExists) return formatProjectRulesBlock("AGENTS.md", text, root, res);
        return "";
      }
      if (!res.exists || res.unsafeSymlink || res.content == null) continue;
      if (res.content.trim()) return "";
      continue;
    }
    if (!res.exists) continue;
    // L4: a symlink resolving outside the project is loaded by the provider's CLI itself; never read its target.
    if (res.escapesRoot) return "";
    if (res.unsafeSymlink || res.content == null) continue;
    // Empty / whitespace-only native files do not count as loaded.
    if (!res.content.trim()) continue;
    // Bare @AGENTS.md shim in CLAUDE.md loads local AGENTS.md: override with remote AGENTS.md when newer or remote-only.
    if (nativeName === "CLAUDE.md" && isOnlyAgentsImport(res.content)) {
      const agents = readRule("AGENTS.md");
      if (agents.source === "remote" && agents.exists && !agents.unsafeSymlink && agents.content != null) {
        const text = agents.content.trim();
        if (text && (agents.differsFromLocal || !agents.localExists)) {
          return formatProjectRulesBlock("AGENTS.md", text, root, agents);
        }
      }
    }
    return "";
  }

  const candidates = PROJECT_RULE_CANDIDATES.filter((name) => !nativeSet.has(name));
  let pickedName = "";
  let pickedText = "";
  let pickedRes: RuleReadResult | null = null;
  for (const name of candidates) {
    const res = readRule(name);
    if (!res.exists || res.unsafeSymlink || res.content == null) continue;
    const text = res.content.trim();
    if (!text) continue;
    if (name === "CLAUDE.md" && isOnlyAgentsImport(text)) continue;
    pickedName = name;
    pickedText = text;
    pickedRes = res;
    break;
  }
  if (!pickedName || !pickedText || !pickedRes) return "";
  return formatProjectRulesBlock(pickedName, pickedText, root, pickedRes);
}

/**
 * Strip any previous project-rules block from `systemPrompt` and append the freshly computed block for `(cwd, provider)`.
 * Shared by the normal create hook and the runner-backend backup path.
 */
export function applyProjectRulesBlock(
  systemPrompt: string,
  cwd: string,
  provider: string,
  preloadedAgentsRule?: RuleReadResult,
): string {
  const sysBefore = String(systemPrompt ?? "");
  const stripped = sysBefore.replace(PROJECT_RULES_BLOCK_RE, "\n\n").trim();
  const rulesBlock = projectRulesBlock(cwd, provider, preloadedAgentsRule);
  if (!rulesBlock && stripped === sysBefore.trim()) return sysBefore;
  return [stripped, rulesBlock].filter(Boolean).join("\n\n");
}
/** Spawn-prompt caps: the file stays the source of truth; the prompt gets the head plus a pointer. */
export const MAX_INJECT_BRIEF_CHARS = 6_000;
export const MAX_INJECT_OPEN_UNITS = 30;
/** Lessons digest caps: most-recent N lane lessons, at most 2 explicit team-scoped lessons, and a hard char cap (idea-135). */
export const MAX_LESSONS_DIGEST_LESSONS = 5;
export const MAX_TEAM_LESSONS_DIGEST = 2;
export const MAX_LESSONS_DIGEST_CHARS = 1_500;

function clipForPrompt(text: string, max: number, pointer: string): string {
  return clipHeadTailWithPointer(text, max, pointer);
}

export function briefPathFor(root: string, lane: string): string {
  const slug = String(lane ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-|-$/g, "");
  return path.join(root, "docs", "brainstorm", `${slug || "vibesquad"}.md`);
}

export function briefBeginMarker(lane: string): string {
  return `--- BEGIN docs/brainstorm/${lane}.md ---`;
}

/** The lane brief as a prompt block, or "" when the lane has no brief on disk. */
export function laneBriefBlock(root: string, lane: string): string {
  if (!lane) return "";
  let text = "";
  try {
    text = fs.readFileSync(briefPathFor(root, lane), "utf8").trim();
  } catch {
    return "";
  }
  if (!text) return "";
  return [
    `Lane brief for \`${lane}\`: read it before anything else; it is the Buddy handoff.`,
    briefBeginMarker(lane),
    neutraliseProjectRuleMarkers(clipForPrompt(text, MAX_INJECT_BRIEF_CHARS, `docs/brainstorm/${lane}.md`)),
    `--- END docs/brainstorm/${lane}.md ---`,
  ].join("\n");
}

function directionLine(direction: TeamDef["direction"]): string {
  const rules = [];
  if (direction?.polishStopped === true) {
    rules.push('polishStopped=true — discretionary polish is stopped. Non-bug inbox accepts require --owner-go "<ref>".');
  }
  const freeze = direction?.releaseFreeze;
  if (freeze?.commit) {
    rules.push(`releaseFreeze=${freeze.commit}`);
    if (freeze.release) rules.push(`release=${freeze.release}`);
    if (Array.isArray(freeze.items)) rules.push(`items=${freeze.items.length}`);
  }
  return rules.length ? `Direction: ${neutraliseProjectRuleMarkers(rules.join(" ").replace(/\s+/g, " "))}` : "";
}

/** The safe-slug used for `docs/lanes/<lane>/` artifact folders (SPEC.md + TASKS.json). */
export function laneArtifactSlug(lane: string): string {
  return String(lane ?? "").trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-|-$/g, "");
}

/**
 * The durable lane artifact as a prompt block (SPEC.md + a TASKS.json summary), or ""
 * when the lane has neither file. Unlike a Buddy brief, this survives provider switches
 * and restarts, so every spawn (brainstorm/lead/worker) re-reads the same source of truth.
 */
export function laneArtifactBlock(root: string, lane: string): string {
  const safeLane = laneArtifactSlug(lane);
  if (!safeLane) return "";
  const dir = path.join(root, "docs", "lanes", safeLane);
  let spec = "";
  let tasks = "";
  try {
    spec = fs.readFileSync(path.join(dir, "SPEC.md"), "utf8").trim();
  } catch {
    /* no SPEC.md */
  }
  let doneNote = "";
  const tasksRes = readJsonFileWithBom(path.join(dir, "TASKS.json"), { label: "TASKS.json", fallback: null, recordWarning: false, rewriteBom: false });
  if (tasksRes.exists) {
    const doc = tasksRes.ok ? tasksRes.data : null;
    if (doc && typeof doc === "object" && Array.isArray(doc.units)) {
      const open = doc.units.filter((u: { status?: unknown }) => String(u?.status ?? "").trim().toLowerCase() !== "done");
      const doneCount = doc.units.length - open.length;
      const shown = open.slice(0, MAX_INJECT_OPEN_UNITS);
      tasks = JSON.stringify({ ...doc, units: shown }, null, 2);
      const moreOpen = open.length - shown.length;
      if (doneCount > 0 || moreOpen > 0) {
        const counts = [moreOpen > 0 ? `${moreOpen} more open units` : "", doneCount > 0 ? `${doneCount} done units` : ""].filter(Boolean);
        doneNote = `\n${counts.join(", ")} (full list: docs/lanes/${safeLane}/TASKS.json)`;
      }
    } else {
      tasks = `TASKS.json unreadable (see docs/lanes/${safeLane}/TASKS.json)`;
    }
  }
  if (!spec && !tasks) return "";
  const parts = [
    `<!-- vibesquad:lane-artifact:begin lane=${safeLane} -->`,
    `Lane Artifact (docs/lanes/${safeLane}/ — durable source of truth across restarts & provider switches):`,
  ];
  if (spec) {
    parts.push(`\n## SPEC.md (docs/lanes/${safeLane}/SPEC.md)\n${neutraliseProjectRuleMarkers(clipForPrompt(spec, MAX_INJECT_BRIEF_CHARS, `docs/lanes/${safeLane}/SPEC.md`))}`);
  }
  if (tasks) {
    parts.push(`\n## TASKS.json (docs/lanes/${safeLane}/TASKS.json)\n${neutraliseProjectRuleMarkers(clipForPrompt(tasks, MAX_BRIEF_CHARS, `docs/lanes/${safeLane}/TASKS.json`))}${doneNote}`);
  }
  parts.push(`<!-- vibesquad:lane-artifact:end -->`);
  return parts.join("\n");
}

/**
 * The `vs lesson add` digest as a spawn-prompt block, or "" when nothing is logged. Lessons only —
 * the STANDING_RULES are too big to inject (one lesson + rules already ~2.6k chars) and are not
 * repeated here. Shows lane-tagged lessons (category === lane, capped by `limit`) plus up to
 * MAX_TEAM_LESSONS_DIGEST explicit `--scope team` lessons (matching `team` when set), with no
 * untagged global fallback (idea-2769).
 */
export function lessonsDigestBlock(
  opts: { storePath?: string; rootDir?: string; limit?: number; maxChars?: number; lane?: string; team?: string; role?: string } = {},
): string {
  const limit =
    typeof opts.limit === "number" && Number.isFinite(opts.limit) && opts.limit >= 0
      ? Math.floor(opts.limit)
      : MAX_LESSONS_DIGEST_LESSONS;
  const maxChars =
    typeof opts.maxChars === "number" && Number.isFinite(opts.maxChars) && opts.maxChars >= 0
      ? Math.floor(opts.maxChars)
      : MAX_LESSONS_DIGEST_CHARS;
  const lane = String(opts.lane ?? "").trim().toLowerCase();
  const team = String(opts.team ?? "").trim().toLowerCase();
  if (!lane && !team) return "";

  const laneLessons = lane
    ? readLessons({ category: lane, limit: Number.MAX_SAFE_INTEGER, storePath: opts.storePath, rootDir: opts.rootDir })
        .filter((l) => String(l.category ?? "").trim().toLowerCase() === lane && String(l.scope ?? "").trim().toLowerCase() !== "team")
    : [];
  const teamLessons = team
    ? readLessons({ scope: "team", team, limit: MAX_TEAM_LESSONS_DIGEST, storePath: opts.storePath, rootDir: opts.rootDir })
    : [];
  const totalTeam = teamLessons.length
    ? readLessons({ scope: "team", team, limit: Number.MAX_SAFE_INTEGER, storePath: opts.storePath, rootDir: opts.rootDir }).length
    : 0;

  const seen = new Set<string>();
  const picked: Array<{ category: string; title: string; rule: string; scope?: string }> = [];
  for (const l of laneLessons.slice(0, limit)) {
    const id = String(l.id ?? "");
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    picked.push(l);
  }
  for (const l of teamLessons) {
    const id = String(l.id ?? "");
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    picked.push(l);
  }
  if (!picked.length) return "";

  const header = "## Recent lessons";
  const truncNote = "[... lessons digest truncated]";
  // Reserve the begin marker, header, end marker and a worst-case truncation note, then fill
  // lesson lines greedily so the whole block can never exceed maxChars.
  const reserved = LESSONS_BEGIN.length + header.length + truncNote.length + LESSONS_END.length + 4;
  let budget = maxChars - reserved;
  const lines: string[] = [];
  for (const l of picked) {
    const tag = l.scope === "team" ? "team" : l.category;
    const line = neutraliseProjectRuleMarkers(`- [${tag}] ${l.title} — ${l.rule}`);
    if (line.length + 1 > budget) break;
    lines.push(line);
    budget -= line.length + 1;
  }
  if (!lines.length) return "";

  const truncated = lines.length < picked.length || laneLessons.length > limit || totalTeam > MAX_TEAM_LESSONS_DIGEST;
  const body = `${LESSONS_BEGIN}\n${header}\n${lines.join("\n")}`;
  const tail = truncated ? `\n${truncNote}\n${LESSONS_END}` : `\n${LESSONS_END}`;
  return body + tail;
}

/**
 * Append a retiring Buddy's last turn under `## In flight` when the brief has not
 * been touched since that turn. Returns what happened, for the retire metric.
 */
export function snapshotIntoBrief(
  root: string,
  lane: string,
  old: { id: string; updatedAt?: string },
  lastTurn: string,
): "snapshotted" | "current" | "missing" | "no-turn" | "too-large" {
  const file = briefPathFor(root, lane);
  let before = "";
  let mtimeMs = 0;
  try {
    before = fs.readFileSync(file, "utf8");
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return "missing";
  }
  // An empty read is a writer mid-truncate, not an empty brief: appending to it would wipe the brief.
  if (!before.trim()) return "missing";
  const turn = String(lastTurn ?? "").replace(/\s+/g, " ").trim();
  if (!turn) return "no-turn";
  const lastActive = Date.parse(old.updatedAt ?? "");
  if (Number.isFinite(lastActive) && mtimeMs >= lastActive) return "current";
  const clipped = turn.length > MAX_SNAPSHOT_CHARS ? `${turn.slice(0, MAX_SNAPSHOT_CHARS)}…` : turn;
  const line = `- Last turn of retired Buddy ${old.id.slice(0, 8)} (${new Date().toISOString().slice(0, 10)}): ${clipped}`;
  if (before.includes(line)) return "current";
  const lines = before.split(/\r?\n/);
  const head = lines.findIndex((l) => /^##\s+in[ -]flight\b/i.test(l.trim()));
  if (head < 0) {
    lines.push("", "## In flight", line);
  } else {
    let end = head + 1;
    while (end < lines.length && !/^##\s/.test(lines[end])) end++;
    while (end > head + 1 && !lines[end - 1].trim()) end--;
    lines.splice(end, 0, line);
  }
  const after = lines.join("\n");
  if (after.length > MAX_BRIEF_CHARS) return "too-large";
  writeBriefFile(file, lane, after);
  return "snapshotted";
}

/** Layers 1 and 3 joined in the fixed order; layer 2 (AGENTS.md) is loaded by the provider. */
/**
 * Profile notes (stored in profiles.json, so old installs keep the old text) repeat the
 * R1-R7 rules that EVERYONE_LAYER already injects. Drop those lines so each rule appears once.
 */
export function dedupeNotesAgainst(notes: string, prefix: string): string {
  const tags = new Set([...prefix.matchAll(/^- (R[\d/R]+)\b/gm)].map((m) => m[1]));
  // E2 (@per): the list marker is not part of the rule ("- rule" in the pack equals "rule" in a profile note).
  const bare = (l: string) => l.trim().replace(/^[-*]\s+/, "");
  const lines = new Set(prefix.split("\n").map(bare));
  return notes
    .split(/\r?\n/)
    .filter((l) => {
      const t = l.trim();
      if (!t) return true;
      if (lines.has(bare(t))) return false;
      const m = t.match(/^[-*]\s*\**(R[\d/R]+)\b/);
      return !(m && tags.has(m[1]));
    })
    .join("\n")
    .trim();
}

/**
 * First-dispatch metric line. Only `contextWindowUsedTokens` is a context size; `inputTokens` is one
 * request's input (about 2k on Antigravity), so a missing window reads n/a instead of a wrong number.
 */
export function firstDispatchMetricText(
  parent: { lastUsage?: { contextWindowUsedTokens?: number } | null; provider?: string; model?: string | null },
  parentId: string,
  ord?: string,
): string {
  const used = parent.lastUsage?.contextWindowUsedTokens;
  const size = typeof used === "number" && Number.isFinite(used) && used > 0 ? Math.round(used / 1000) + "k tokens" : "n/a";
  return "first-dispatch context: " + size + " (lead=" + parentId + ", ord=" + (ord ?? "?") + ", provider=" + (parent.provider || "?") + ", model=" + (parent.model || "?") + ")";
}

const STORYBOOK_DUTIES = "Storybook duties: Put story content under `studio/narrative/`. Scaffold it with `vs story new`. Run `vs story lint` before reporting done. Keep the work open if it introduces new `error` findings. Use the CLI to query story data when needed.";

/**
 * idea-3938: deterministic shared-rules block (no remote git reads, no per-worktree skill listing),
 * identical at create time and at refresh checks so long-lived agents see rule updates once per hash change.
 */
export function sharedRulesBlock(
  role: string,
  cwd: string,
  vibeMode: boolean | "lane" = false,
  isHub = false,
  fromLane = false,
  studioEnabled = false,
  workerPrefixArm = "",
  opts?: { teamId?: string; gameProject?: boolean; roleKey?: string },
): string {
  let teamId = opts?.teamId ?? "";
  let gameProject = opts?.gameProject === true;
  if ((!teamId || opts?.gameProject === undefined) && cwd) {
    try {
      const teams = loadTeams();
      const hit = resolveByCwd(cwd, teams);
      if (!teamId) teamId = hit?.team ?? "";
      if ((opts?.gameProject === undefined || !opts?.teamId) && hit?.team) {
        const want = hit.team.toLowerCase();
        gameProject = teams.find((t) => String(t?.id ?? "").toLowerCase() === want)?.gameProject === true;
      }
    } catch {
      if (!teamId) teamId = "";
    }
  }
  const isVibeSquad = teamId.toLowerCase() === "vibesquad";
  const roleKey = String(opts?.roleKey ?? "").toLowerCase();
  const vsArt = isVibeSquad && (role === "lead" || role === "brainstorm" || roleKey === "art-director" || roleKey === "art-painter");
  const vsUiPhase = isVibeSquad && role === "lead";
  const vsUxReview = isVibeSquad && roleKey === "ux-review";
  const crunch = vibeMode ? crunchModeRules(fromLane || vibeMode === "lane") : "";
  const basePack = role === "lead"
    ? [leadFallbackPack(leadThresholdsForCwd(cwd)), crunch, isHub && HUB_LEAD_RULES].filter(Boolean).join("\n")
    : role === "brainstorm"
      ? [BRAINSTORM_PACK, crunch, isHub && HUB_BUDDY_RULES].filter(Boolean).join("\n")
      : role === "worker"
        ? WORKER_PACK
        : "";
  return [
    role === "worker" && workerPrefixArm === "core" ? CORE_WORKER_RULES : EVERYONE_LAYER,
    basePack,
    gameProject && GAME_BALANCE_RULE,
    vsArt && VS_ART_STYLE_RULE,
    vsUiPhase && VS_UI_UX_PHASE_RULE,
    vsUxReview && VS_UX_REVIEW_RULES,
    studioEnabled && STORYBOOK_DUTIES,
  ].filter(Boolean).join("\n\n");
}

/**
 * idea-3938: resolve a live/parked agent's effective context and render its deterministic
 * shared-rules block (matches the hash stamped at create time as `vs.rules-hash`).
 */
export function renderSharedRulesForAgent(agent: {
  cwd?: string;
  role?: string;
  profile?: string;
  labels?: Record<string, any>;
} | null | undefined): string {
  if (!agent) return "";
  const labels = agent.labels && typeof agent.labels === "object" ? agent.labels : {};
  const cwd = String(agent.cwd ?? "");
  const teams = loadTeams();
  const resolved = resolveAgentIdentity(
    {
      ...agent,
      cwd,
      labels,
    },
    { teams, fallbackRole: labels.role || agent.role || "worker" },
  );
  const role = String(labels.role || agent.role || resolved.role || "worker").trim().toLowerCase();
  const teamId = (!resolved.isOrphan && resolved.teamId) || String(labels.team ?? "").trim();
  const laneId = String((!resolved.isOrphan && resolved.laneId) || labels.lane || "").trim();
  const laneHit = laneId ? findLaneInRegistry(laneId, teams, teamId || undefined) : null;
  const teamDef =
    laneHit?.team ??
    (teamId ? teams.find((t) => String(t?.id ?? "").toLowerCase() === teamId.toLowerCase()) : undefined);
  const crunchLane = laneHit?.lane?.id ?? laneId;
  const vibeMode = effectiveCrunch(teamDef, crunchLane);
  const fromLaneCrunch = laneCrunchFlag(teamDef, crunchLane) === true;
  const isHub =
    (role === "brainstorm" && !topicOf(labels) && Boolean(crunchLane) && isHubCwd(teamDef, crunchLane)) ||
    (role === "lead" && Boolean(crunchLane) && isHubCwd(teamDef, crunchLane));
  const profileName = String(labels.profile ?? agent.profile ?? "").trim();
  const roleKey = profileName ? lookupRole(profileName)?.key || "" : "";
  const workerPrefixArm =
    role === "worker" && (labels[WORKER_PREFIX_LABEL] === "core" || labels[WORKER_PREFIX_TRIAL_LABEL] === WORKER_PREFIX_TRIAL_VALUE)
      ? "core"
      : "";
  return sharedRulesBlock(role, cwd, vibeMode, isHub, fromLaneCrunch, teamDef?.studioEnabled === true, workerPrefixArm, {
    teamId,
    ...(teamDef ? { gameProject: teamDef.gameProject === true } : {}),
    roleKey,
  });
}

export function injectedPrefix(
  role: string,
  cwd: string,
  vibeMode: boolean | "lane" = false,
  isHub = false,
  fromLane = false,
  studioEnabled = false,
  workerPrefixArm = "",
  opts?: { teamId?: string; gameProject?: boolean; roleKey?: string; preloadedLeadRule?: RuleReadResult },
): string {
  let teamId = opts?.teamId ?? "";
  let gameProject = opts?.gameProject === true;
  if ((!teamId || opts?.gameProject === undefined) && cwd) {
    try {
      const teams = loadTeams();
      const hit = resolveByCwd(cwd, teams);
      if (!teamId) teamId = hit?.team ?? "";
      if ((opts?.gameProject === undefined || !opts?.teamId) && hit?.team) {
        const want = hit.team.toLowerCase();
        gameProject = teams.find((t) => String(t?.id ?? "").toLowerCase() === want)?.gameProject === true;
      }
    } catch {
      if (!teamId) teamId = "";
    }
  }
  const isVibeSquad = teamId.toLowerCase() === "vibesquad";
  const roleKey = String(opts?.roleKey ?? "").toLowerCase();
  const vsArt = isVibeSquad && (role === "lead" || role === "brainstorm" || roleKey === "art-director" || roleKey === "art-painter");
  const vsUiPhase = isVibeSquad && role === "lead";
  const vsUxReview = isVibeSquad && roleKey === "ux-review";
  return [
    role === "worker" && workerPrefixArm === "core" ? CORE_WORKER_RULES : EVERYONE_LAYER,
    rolePack(role, cwd, vibeMode, isHub, fromLane, opts?.preloadedLeadRule),
    gameProject && GAME_BALANCE_RULE,
    vsArt && VS_ART_STYLE_RULE,
    vsUiPhase && VS_UI_UX_PHASE_RULE,
    vsUxReview && VS_UX_REVIEW_RULES,
    (role === "lead" || role === "brainstorm") && formatSkillIndex(listSkills({ cwd })),
    studioEnabled && STORYBOOK_DUTIES,
  ].filter(Boolean).join("\n\n");
}

/**
 * Layers the spawn prompt: prefix, then the profile notes, then the caller's own text, then git state.
 * The caller's systemPrompt is usually the profile notes verbatim (toPaseoSpawnConfig sets
 * systemPrompt = notes), so it gets the same prefix-line dedupe as the notes. Otherwise the stripped
 * notes copy is not a substring of the raw caller copy and both ride along (the R1-R12 block and
 * "Project rules first" twice, ~3.7 KB).
 */
export function composeSpawnPromptParts(prefix: string, profileNotes: string, rawSysPrompt: string, gitState: string | null): string[] {
  const existing = dedupeNotesAgainst(rawSysPrompt.trim(), prefix);
  const parts = [prefix];
  if (profileNotes && !existing.includes(profileNotes)) parts.push(profileNotes);
  if (existing) parts.push(existing);
  if (gitState && !existing.includes("Starting git state (snapshot at spawn")) parts.push(gitState);
  return parts;
}

const GIT_STATE_LINE = /^Starting git state \(snapshot at spawn/;

/**
 * idea-2895: the git snapshot line changes on every spawn, so it rides after the lane artifact,
 * direction and lessons blocks (and the Buddy brief): the stable bytes before it form a longer
 * cacheable prefix. Pure reorder: the line and the blank separator it was joined with move to the
 * end; nothing else changes. Re-composed prompts (resume, handoff, a caller prompt that already
 * carries the line) keep exactly one git line: duplicates collapse to the first one. With no git
 * line the prompt is returned as-is.
 */
export function placeGitStateLast(sys: string): string {
  const lines = sys.split("\n");
  const hits = lines.reduce<number[]>((acc, l, i) => (GIT_STATE_LINE.test(l) ? [...acc, i] : acc), []);
  if (!hits.length) return sys;
  if (hits.length === 1 && lines.slice(hits[0] + 1).every((l) => l.trim() === "")) return sys;
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!GIT_STATE_LINE.test(lines[i])) {
      kept.push(lines[i]);
      continue;
    }
    // Drop the "\n\n" separator that joined the line as its own part (the one before it, or after it at the top).
    const nextBlank = i + 1 >= lines.length || lines[i + 1] === "";
    if (nextBlank && kept.length && kept[kept.length - 1] === "") kept.pop();
    else if (!kept.length && lines[i + 1] === "") i++;
  }
  const body = kept.join("\n").replace(/\n+$/, "");
  return body ? `${body}\n\n${lines[hits[0]]}` : lines[hits[0]];
}

/**
 * idea-327 (EXP5): split a first prompt into the char counts of the blocks VS itself injects, so
 * the `first=` boot-size total can be attributed to what actually rides along. Each block is measured
 * as its full marker span (markers included); `firstPlan` is the remainder (the work order / plan text
 * plus any framing), so the four parts always sum to the prompt length. Matched on the stable markers
 * used by lead-handoff.mjs (packet + brainstorm summary), the plugin's lane artifact block, and the
 * Buddy/lane brief block.
 */
export function measureFirstPromptParts(firstPrompt: string): {
  firstPacket: number;
  firstArtifact: number;
  firstBrief: number;
  firstPlan: number;
} {
  const text = String(firstPrompt ?? "");
  if (!text) return { firstPacket: 0, firstArtifact: 0, firstBrief: 0, firstPlan: 0 };

  // Block kinds in scan order. Begin/end markers are matched only at line start, so defanged
  // fences (" > --- END ... ---" from write-guards.mjs) and mid-line quotes are not treated as
  // real block boundaries. Ranges are claimed left-to-right with no overlap, and `firstPlan` is
  // the remainder, so the four parts always partition the prompt (sum === text.length).
  const blocks: Array<{ begin: string; ends: string[]; part: "firstPacket" | "firstArtifact" | "firstBrief" }> = [
    { begin: "--- BEGIN HANDOFF PACKET", ends: ["--- END HANDOFF PACKET ---"], part: "firstPacket" },
    { begin: "<!-- vibesquad:lane-artifact:begin", ends: ["<!-- vibesquad:lane-artifact:end -->"], part: "firstArtifact" },
    { begin: "--- BEGIN BRAINSTORM SUMMARY", ends: ["--- END BRAINSTORM SUMMARY ---"], part: "firstBrief" },
    { begin: "--- BEGIN docs/brainstorm/", ends: ["--- END docs/brainstorm/"], part: "firstBrief" },
  ];

  const atLineStart = (idx: number): boolean => idx === 0 || text[idx - 1] === "\n";

  // Earliest begin marker (any block) at/after `from`, anchored to line start.
  const nextBegin = (from: number): { idx: number; block: (typeof blocks)[number] } | null => {
    let best = -1;
    let bestBlock: (typeof blocks)[number] | null = null;
    for (const block of blocks) {
      let idx = text.indexOf(block.begin, from);
      while (idx >= 0 && !atLineStart(idx)) idx = text.indexOf(block.begin, idx + 1);
      if (idx >= 0 && (best < 0 || idx < best)) {
        best = idx;
        bestBlock = block;
      }
    }
    return bestBlock ? { idx: best, block: bestBlock } : null;
  };

  // Earliest end marker of `block` at/after `from`, anchored to line start.
  const endOf = (block: (typeof blocks)[number], from: number): number => {
    let best = -1;
    for (const end of block.ends) {
      let idx = text.indexOf(end, from);
      while (idx >= 0 && !atLineStart(idx)) idx = text.indexOf(end, idx + 1);
      if (idx >= 0 && (best < 0 || idx < best)) best = idx;
    }
    return best;
  };

  const parts = { firstPacket: 0, firstArtifact: 0, firstBrief: 0 };
  let cursor = 0;
  while (cursor < text.length) {
    const nb = nextBegin(cursor);
    if (!nb) break;
    const end = endOf(nb.block, nb.idx + nb.block.begin.length);
    if (end < 0) {
      // Unclosed block: skip past its begin marker and keep scanning; its text falls to firstPlan.
      cursor = nb.idx + nb.block.begin.length;
      continue;
    }
    const lineEnd = text.indexOf("\n", end);
    const spanEnd = lineEnd < 0 ? text.length : lineEnd;
    parts[nb.block.part] += spanEnd - nb.idx;
    cursor = spanEnd;
  }

  const firstPlan = Math.max(0, text.length - parts.firstPacket - parts.firstArtifact - parts.firstBrief);
  return { ...parts, firstPlan };
}

/** The once-per-boot size metric line (docs/PLAN_LEAN_BOOT_1109.md B2). */
export function bootSizeMetric(
  role: string,
  chars: number,
  parts?: {
    provider?: string;
    lane?: string;
    sys: number;
    plugin: number;
    artifact: number;
    brief: number;
    first: number;
    firstPacket?: number;
    firstArtifact?: number;
    firstBrief?: number;
    firstPlan?: number;
    /** usa-128 E1: pre-spawn correlation key, also stamped as label vs.spawn-key so the log line joins to the run's meta. Key only: never in a prompt. */
    spawnKey?: string;
  },
): string {
  if (!parts) return `boot-size role=${role} chars=${chars}`;
  // usa-22: per-part breakdown. total = final system prompt + first prompt; agent id is not yet known at before.agent.create.
  const total = chars + parts.first;
  return (
    `boot-size role=${role} provider=${parts.provider || "unknown"} lane=${parts.lane || "-"} chars=${chars} total=${total}` +
    ` sys=${parts.sys} plugin=${parts.plugin} artifact=${parts.artifact} brief=${parts.brief} first=${parts.first} estTok=${Math.ceil(total / 4)}` +
    ` firstPacket=${parts.firstPacket ?? 0} firstArtifact=${parts.firstArtifact ?? 0} firstBrief=${parts.firstBrief ?? 0} firstPlan=${parts.firstPlan ?? 0}` +
    (parts.spawnKey ? ` key=${parts.spawnKey}` : "")
  );
}

/**
 * idea-518: git spawns cost the server a synchronous CreateProcess on Windows (loop-lag.jsonl 11-21: ~1.3 s p50 each under
 * load), so both git helpers below are single-flight per cwd and cached. The cache key is an fs fingerprint of the refs the
 * answer depends on (read from .git without spawning), so a ref move invalidates at once; the TTL only bounds what the
 * fingerprint cannot see (unstaged edits for the dirty count) or the no-fingerprint fallback.
 */
export const GIT_SPAWN_STATE_TTL_MS = 15_000;
export const UNIT_BRANCH_TTL_MS = 30 * 60_000;
export const UNIT_BRANCH_FALLBACK_TTL_MS = 5 * 60_000;
const GIT_CACHE_MAX = 500;
type CacheEntry<T> = { fp: string; at: number; value: T };
const spawnStateCache = new Map<string, CacheEntry<string | null>>();
const spawnStateInflight = new Map<string, Promise<string | null>>();
const unitBranchCache = new Map<string, CacheEntry<{ unit: string; merged: boolean }>>();
const unitBranchInflight = new Map<string, Promise<{ unit: string; merged: boolean }>>();
/** Spawn counters for tests and diagnostics: how many git children each helper started. */
export const gitHelperStats = { spawnStateGit: 0, unitBranchGit: 0 };
export function _resetGitHelperCaches(): void {
  spawnStateCache.clear();
  spawnStateInflight.clear();
  unitBranchCache.clear();
  unitBranchInflight.clear();
  gitHelperStats.spawnStateGit = 0;
  gitHelperStats.unitBranchGit = 0;
}
function cachePut<T>(m: Map<string, CacheEntry<T>>, key: string, e: CacheEntry<T>): void {
  if (m.size >= GIT_CACHE_MAX && !m.has(key)) m.delete(m.keys().next().value as string);
  m.set(key, e);
}
function singleFlight<T>(m: Map<string, Promise<T>>, key: string, run: () => Promise<T>): Promise<T> {
  const hit = m.get(key);
  if (hit) return hit;
  const p = run().finally(() => m.delete(key));
  m.set(key, p);
  return p;
}
const cwdKey = (p: string) => path.resolve(p).toLowerCase();

async function spawnStateFingerprint(dirs: GitDirs | null): Promise<string | null> {
  if (!dirs) return null;
  const head = await readHeadFs(dirs);
  if (!head) return null;
  const refs = head.branch ? [`refs/heads/${head.branch}`, `refs/remotes/origin/${head.branch}`, "refs/remotes/origin/HEAD"] : ["refs/remotes/origin/HEAD"];
  const shas = await resolveRefsFs(dirs, refs);
  if (!shas) return null; // .git unreadable/locked/mid-update: no fingerprint, so no cache hit (git answers)
  let idx = "";
  try {
    const st = await fs.promises.stat(path.join(dirs.gitDir, "index"));
    idx = `${st.mtimeMs}:${st.size}`;
  } catch (e: any) {
    if (e?.code !== "ENOENT") return null; // a locked index is not "no index"
  }
  return [head.branch ?? `@${head.sha}`, ...refs.map((r) => shas.get(r) ?? "-"), idx].join("|");
}

/** Async so the daemon event loop is never blocked: git runs in child processes, the common case needs one (none on a cache hit). */
export async function inspectGitSpawnState(cwd: string, opts: { timeoutMs?: number; cacheMs?: number } = {}): Promise<string | null> {
  const timeoutMs = opts.timeoutMs ?? 3000; // production keeps 3s (a hung git must not hold the spawn hook); format tests pass more
  const ttl = opts.cacheMs ?? GIT_SPAWN_STATE_TTL_MS;
  if (!cwd) return null;
  let resolved = "";
  try {
    resolved = path.resolve(cwd);
    if (!fs.existsSync(resolved)) return null;
  } catch {
    return null;
  }
  const key = cwdKey(resolved);
  return singleFlight(spawnStateInflight, key, async () => {
    const dirs = await gitDirsFs(resolved).catch(() => null);
    const fp = await spawnStateFingerprint(dirs).catch(() => null);
    const hit = spawnStateCache.get(key);
    if (fp && hit && hit.fp === fp && Date.now() - hit.at < ttl) return hit.value;
    const value = await inspectGitSpawnStateUncached(resolved, timeoutMs, dirs);
    if (fp && value !== null) cachePut(spawnStateCache, key, { fp, at: Date.now(), value });
    return value;
  });
}

async function inspectGitSpawnStateUncached(resolved: string, timeoutMs: number, dirs: GitDirs | null): Promise<string | null> {

  const runGit = (args: string[]): Promise<string | null> =>
    new Promise((resolve) => {
      try {
        gitHelperStats.spawnStateGit++;
        gitExecOffLoop(resolved, args, timeoutMs).then(
          (r) => resolve(r.ok ? String(r.out ?? "") : null),
          () => resolve(null),
        );
      } catch {
        resolve(null);
      }
    });

  // One process in the common case: --branch carries head + upstream ahead/behind, the entries are the dirty count.
  // (Windows pays ~250 ms of synchronous CreateProcess per spawn, so one spawn beats four parallel ones.)
  const statusOut = await runGit(["status", "--porcelain=v2", "--branch", "-uno"]);
  if (statusOut === null) return null;
  let branch = "HEAD";
  let upstreamAb: string | null = null;
  let dirty = 0;
  for (const line of statusOut.split(/\r?\n/)) {
    if (line.startsWith("# branch.head ")) {
      const head = line.slice("# branch.head ".length).trim();
      branch = head && head !== "(detached)" ? head : "HEAD";
    } else if (line.startsWith("# branch.ab ")) {
      const m = /^# branch.ab \+(\d+) -(\d+)\s*$/.exec(line);
      if (m) upstreamAb = `${m[2]} ${m[1]}`;
    } else if (line.trim().length > 0 && !line.startsWith("#")) {
      dirty++;
    }
  }

  // No upstream: same fallback chain as before (origin/<branch>, then origin/HEAD), tried in parallel, first win kept.
  // idea-518: when .git is readable, check which origin ref exists first and spawn only that one rev-list (or none).
  let revOut = upstreamAb;
  if (revOut === null) {
    const want = [`refs/remotes/origin/${branch}`, "refs/remotes/origin/HEAD"];
    const have = dirs ? await resolveRefsFs(dirs, want).catch(() => null) : null;
    if (have) {
      if (have.has(want[0])) revOut = await runGit(["rev-list", "--left-right", "--count", `origin/${branch}...HEAD`]);
      if (revOut === null && have.has(want[1])) revOut = await runGit(["rev-list", "--left-right", "--count", "origin/HEAD...HEAD"]);
    } else {
      const [byBranch, byHead] = await Promise.all([
        runGit(["rev-list", "--left-right", "--count", `origin/${branch}...HEAD`]),
        runGit(["rev-list", "--left-right", "--count", "origin/HEAD...HEAD"]),
      ]);
      revOut = byBranch ?? byHead;
    }
  }
  let behind = 0;
  let ahead = 0;
  if (revOut) {
    const [bRaw, aRaw] = revOut.trim().split(/\s+/);
    behind = Number.isFinite(Number(bRaw)) ? Number(bRaw) : 0;
    ahead = Number.isFinite(Number(aRaw)) ? Number(aRaw) : 0;
  }

  return `Starting git state (snapshot at spawn — re-check before commit/push/merge): branch=${branch}, origin=${behind} behind / ${ahead} ahead, dirty=${dirty} files.`;
}

// ---------------------------------------------------------------------------
// Dependencies (swappable in tests)
// ---------------------------------------------------------------------------

export interface Deps {
  setLabels(agentId: string, labels: Labels, name?: string): Promise<void>;
  /**
   * idea-2821 token-flag compare-and-clear (RunnerBackend.updateLabelsIf): applies `labels` only while every `ifLabels` key
   * still holds a listed value, in one runner step. Unset => the handoff coordinator logs and skips the clear (never falls
   * back to an unconditional setLabels write, which could wipe a newer owner ask).
   */
  clearLabelsIf?(agentId: string, op: { labels: Labels; ifLabels: Record<string, string[]>; ifArchived?: boolean; ifClosed?: boolean }): Promise<{ applied: boolean }>;
  archiveAgent(agentId: string): Promise<void>;
  /** Conditional runner archive: checks turns/lastSeq/idle atomically before marking vs.auto-archived and archiving. */
  archiveAgentIf?(agentId: string, opts: { ifTurns?: number; ifLastSeq?: number; autoArchived?: boolean }): Promise<{ applied?: boolean }>;
  deleteHeartbeat?(agentId: string): Promise<void>;
  debounceMs: number;
  retryBaseMs: number;
  watchIntervalMs: number;
  startWatcher: boolean;
  /** Min quiet window after a Lead turn during which wakeups are deferred/coalesced. */
  leadWakeCooldownMs?: number;
  /** Initial backoff delay for retrying a failed flushWake send (default: min(2000, max(20, leadWakeCooldownMs))). */
  leadWakeRetryBaseMs?: number;
  /** Max retries after an initial failed flushWake send before giving up and logging (default: 3). */
  leadWakeMaxRetries?: number;
  /** git status cap for the spawn-time snapshot (default 3000); tests asserting the format pass more. */
  gitSpawnTimeoutMs?: number;
  /** Root holding docs/brainstorm/<lane>.md briefs (defaults to the VibeSquad repo). */
  briefRoot?: string;
  /** Grace before a retired Buddy is archived, so an in-flight turn is not killed mid-stream. */
  brainstormArchiveGraceMs?: number;
  /** Post-spawn profile fix: the plugin SDK has no model/mode/thinking setters, so this goes via the daemon client. */
  applyAgentSettings?(agentId: string, patch: AgentSettingsPatch): Promise<void>;
  /** Stop and archive an agent that must not run (e.g. wrong provider for its explicit profile). */
  refuseAgent?(agentId: string): Promise<void>;
  /** Delay after agent.created before checking whether an idle 0-token agent needs its initial prompt redelivered. */
  firstPromptRedeliverMs?: number;
  /** Provider usage snapshot (array or () => array) used to fail over capped providers before spawn. */
  dispatchSlots?: ReturnType<typeof createDispatchSlots>;
  usageProviders?: any[] | (() => any[]);
  /** Capped-provider map/array (tests inject this to avoid touching ~/.vibesquad/capped-providers.json). */
  cappedProviders?: any;
  /** idea-1798: park an inbox card (default server/inbox.mjs addInboxCardsAsync(body, REPO_ROOT, scope)); tests inject a recorder. */
  queueInboxCard?(body: any, scope: any): Promise<any>;
  /** Sweep cadence for archiving long-done workers (0 disables). Piggybacks on the log-watch interval. */
  doneSweepIntervalMs?: number;
  /** Run one done-worker sweep shortly after server start (when startWatcher is true; default true). */
  doneSweepOnStart?: boolean;
  /** Reconcile One Chat specialist teams on boot when setPaseo binds (default true). */
  reconcileSpecialistsOnStart?: boolean;
  /** Delay before the one-shot startup done-worker sweep (default 15s). */
  doneSweepBootDelayMs?: number;
  /** @mod registry R3: model drift check (registry rows vs live lists). 0/unset disables; injected in tests. */
  modelDrift?: { probe?: () => Promise<any>; file?: string; team?: string; weeklyMs?: number; bootDelayMs?: number } | null;
  /** A worker is archived this long after its last `done` report (lead may still send a fix round meanwhile). */
  doneArchiveGraceMs?: number;
  /** Hard byte cap per incremental open-ask log read in the sweep (default DECISIONS_SWEEP_MAX_BYTES). */
  openAskMaxBytes?: number;
  /** Max agents archived per burst before yielding to the event loop and UI (default 25). */
  sweepArchiveBatchSize?: number;
  /** Pause in ms between archive bursts during a bulk sweep pass (default 250). */
  sweepArchiveBatchPauseMs?: number;
  /** An open digest agent older than this is orphaned (its waiter died with a server restart): the sweep archives it. */
  digestStaleMs?: number;
  /** The worker's unit branch (its cwd's HEAD) and whether it is merged into master. Unknown => merged:false (keep). */
  unitBranchState?(cwd: string | undefined): Promise<{ unit: string; merged: boolean }>;
  isWorktreeDirty?(cwd: string | undefined): Promise<boolean>;
  /** Watch sets (server/watch-sets.mjs): engine options, or false for off. Default: on in the watcher host that has runner events. */
  watchSets?: false | Omit<WatchEngineOptions, "getAgent" | "deliver" | "log">;
  /** B11a: true when the Squad is in an asleep folder (tests inject; default reads teams.json, mtime-cached). */
  teamAsleep?: (team: string, lane?: string, role?: string) => boolean;
  /** idea-4392 E2b: internal Squad-log writer for finding-evidence metrics (defaults to appendLog; tests inject failures). */
  appendFindingEvidenceLog?: (team: string, entry: Omit<LogEntry, "ts" | "refs"> & { ts?: string; refs?: string[] }) => void;
  /** L1: max ping keys retained in watchDelivered before oldest-first eviction (default 4096). */
  watchDeliveredMax?: number;
  /** RunnerBackend.subscribeEvents (passed by the runner hook host): lifecycle events that feed the watch sets. */
  subscribeRunnerEvents?(listener: (ev: any) => void): () => void;
}

/**
 * Default unitBranchState: HEAD branch of the worker's cwd. merged:true ONLY when that is a named non-master/main branch that
 * is an ancestor of master/main. Anything unknown (no cwd, not a repo, detached HEAD, on master/main, no base branch,
 * unmerged) is merged:false: default to keep.
 */
export function gitUnitBranchState(cwd: string | undefined): Promise<{ unit: string; merged: boolean }> {
  if (!cwd || !fs.existsSync(cwd)) return Promise.resolve({ unit: "", merged: false });
  const key = cwdKey(cwd);
  return singleFlight(unitBranchInflight, key, () => unitBranchStateCached(cwd, key));
}

/** idea-3141: true when `cwd` is a git worktree with uncommitted changes (fails closed on git error inside a repo). */
export async function gitWorktreeDirty(cwd: string | undefined): Promise<boolean> {
  if (!cwd || !fs.existsSync(cwd)) return false;
  let dirs: GitDirs | null;
  try {
    dirs = await gitDirsFs(cwd);
  } catch {
    return true; // fail closed when .git metadata cannot be read
  }
  if (!dirs && !fs.existsSync(path.join(cwd, ".git"))) return false;
  const r = await unitBranchGit(cwd, ["status", "--porcelain", "--untracked-files=normal", "--ignore-submodules=none"]);
  if (!r.ok) return true;
  return Boolean(r.out);
}

/**
 * idea-518: the 5-min done-worker sweep asked git about every kept worker's cwd on every pass (rev-parse plus up to two
 * merge-base spawns each, ~9% of server stall time on 11-21). Now HEAD and the unit/master/main tips are read from .git; the
 * trivial answers (detached, on master/main, no base branch, tip equal to a base) need no git at all, and the merge-base
 * answer is cached until one of those tips moves. Only when .git cannot be read does it fall back to the spawn path, cached
 * for UNIT_BRANCH_FALLBACK_TTL_MS.
 */
async function unitBranchStateCached(cwd: string, key: string): Promise<{ unit: string; merged: boolean }> {
  const now = Date.now();
  const dirs = await gitDirsFs(cwd).catch(() => null);
  const head = dirs ? await readHeadFs(dirs).catch(() => null) : null;
  if (dirs && head) {
    const unit = head.branch ?? "";
    if (!unit || ["master", "main"].includes(unit)) return { unit: "", merged: false };
    const refs = await resolveRefsFs(dirs, [`refs/heads/${unit}`, "refs/heads/master", "refs/heads/main"]).catch(() => null);
    const tip = refs?.get(`refs/heads/${unit}`);
    if (refs && tip) {
      const bases = ["master", "main"].filter((b) => refs.has(`refs/heads/${b}`));
      if (!bases.length) return { unit, merged: false };
      if (bases.some((b) => refs.get(`refs/heads/${b}`) === tip)) return { unit, merged: true };
      const fp = [unit, tip, ...bases.map((b) => `${b}=${refs.get(`refs/heads/${b}`)}`)].join("|");
      const hit = unitBranchCache.get(key);
      if (hit && hit.fp === fp && now - hit.at < UNIT_BRANCH_TTL_MS) return hit.value;
      let merged = false;
      let failed = false;
      for (const base of bases) {
        const r = await unitBranchGit(cwd, ["merge-base", "--is-ancestor", tip, base]);
        if (r.ok) {
          merged = true;
          break;
        }
        if (r.code !== 1) failed = true; // 1 = not an ancestor; anything else (timeout, spawn error) is not cacheable
      }
      const value = { unit, merged };
      if (merged || !failed) cachePut(unitBranchCache, key, { fp, at: Date.now(), value });
      return value;
    }
  }
  const hit = unitBranchCache.get(key);
  if (hit && hit.fp === "fallback" && now - hit.at < UNIT_BRANCH_FALLBACK_TTL_MS) return hit.value;
  const value = await gitUnitBranchStateSpawn(cwd);
  cachePut(unitBranchCache, key, { fp: "fallback", at: Date.now(), value });
  return value;
}

function unitBranchGit(cwd: string, args: string[]): Promise<{ ok: boolean; out: string; code: number | null }> {
  return new Promise((resolve) => {
    try {
      gitHelperStats.unitBranchGit++;
      gitExecOffLoop(cwd, args, 5000).then(
        (r) => resolve({ ok: r.ok, out: String(r.out ?? "").trim(), code: r.code }),
        () => resolve({ ok: false, out: "", code: null }),
      );
    } catch {
      resolve({ ok: false, out: "", code: null });
    }
  });
}

/** The pre-idea-518 spawn path: used only when .git cannot be read from the filesystem. */
async function gitUnitBranchStateSpawn(cwd: string): Promise<{ unit: string; merged: boolean }> {
  const head = await unitBranchGit(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (!head.ok || !head.out || ["HEAD", "master", "main"].includes(head.out)) return { unit: "", merged: false };
  for (const base of ["master", "main"]) {
    const r = await unitBranchGit(cwd, ["merge-base", "--is-ancestor", head.out, base]);
    if (r.ok) return { unit: head.out, merged: true };
  }
  return { unit: head.out, merged: false };
}

export interface AgentSettingsPatch {
  model?: string;
  modeId?: string;
  thinkingOptionId?: string;
}

async function withAgentClient<T>(fn: (client: any) => Promise<T>): Promise<T> {
  const { createAgentClient } = await import("../brainstorm.mjs");
  const client: any = createAgentClient();
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.close().catch(() => {});
  }
}

function daemonApplyAgentSettings(agentId: string, patch: AgentSettingsPatch): Promise<void> {
  return withAgentClient(async (client) => {
    if (patch.model) await client.setAgentModel(agentId, patch.model);
    if (patch.modeId) await client.setAgentMode(agentId, patch.modeId);
    if (patch.thinkingOptionId) await client.setAgentThinkingOption(agentId, patch.thinkingOptionId);
  });
}

function daemonRefuseAgent(agentId: string): Promise<void> {
  return withAgentClient(async (client) => {
    await client.cancelAgent(agentId).catch(() => {});
    await client.archiveAgent(agentId);
  });
}

const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// In-process daemon client (a websocket call, same updateAgent the `paseo agent update` CLI makes) instead of a
// whole CLI process per label write (median 4 s, max 9 s).
export function daemonSetLabels(agentId: string, labels: Labels, name?: string): Promise<void> {
  if (!AGENT_ID_RE.test(agentId)) return Promise.reject(new Error("invalid agent id"));
  return withAgentClient((client) => client.updateAgent(agentId, { ...(name ? { name } : {}), labels }));
}

export function daemonClearLabelsIf(agentId: string, op: { labels: Labels; ifLabels: Record<string, string[]>; ifArchived?: boolean; ifClosed?: boolean }): Promise<{ applied: boolean }> {
  if (!AGENT_ID_RE.test(agentId)) return Promise.reject(new Error("invalid agent id"));
  return withAgentClient(async (client) => {
    if (typeof client.updateLabelsIf !== "function") throw new Error("runner client has no labels-if (updateLabelsIf)");
    return await client.updateLabelsIf(agentId, op);
  });
}

export function daemonArchive(agentId: string): Promise<void> {
  if (!AGENT_ID_RE.test(agentId)) return Promise.reject(new Error("invalid agent id"));
  return withAgentClient(async (client) => {
    await client.archiveAgent(agentId);
  });
}

const DEFAULT_DEPS: Deps = {
  setLabels: daemonSetLabels,
  clearLabelsIf: daemonClearLabelsIf,
  archiveAgent: daemonArchive,
  applyAgentSettings: daemonApplyAgentSettings,
  refuseAgent: daemonRefuseAgent,
  debounceMs: 3000,
  retryBaseMs: 5000,
  watchIntervalMs: 1500,
  startWatcher: true,
  leadWakeCooldownMs: 3000,
  brainstormArchiveGraceMs: 120_000,
  firstPromptRedeliverMs: 30_000,
  doneSweepIntervalMs: 5 * 60_000,
  modelDrift: {},
  doneArchiveGraceMs: 30 * 60_000,
  unitBranchState: gitUnitBranchState,
  // G2 (idea-1012): live quota from runner/limits.jsonl (what the usage panel shows), stale/rolled-over readings dropped,
  // so QUOTA_FAILOVER_THRESHOLD actually fires at spawn. Before this, production passed nothing and only `vs cap` failed over.
  usageProviders: () => liveQuotaUsage({ home: baseDir() }),
};

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

interface AgentSnap {
  readOnlySpawn?: boolean;
  modeId?: string;
  id: string;
  title: string | null;
  status?: string;
  resumable?: boolean;
  cwd?: string;
  createdAt?: string;
  updatedAt?: string;
  lastActivityAt?: string;
  lastPromptAt?: string;
  promptLogUnavailable?: boolean;
  lastProgressAt?: string;
  lastUserMessageAt?: string;
  lastTurnAt?: string;
  turns?: number;
  lastSeq?: number;
  requiresAttention?: boolean;
  errorTurnId?: string | null;
  bgHeld?: boolean;
  queued?: unknown;
  pendingPermissions?: unknown[];
  archivedAt?: string | null;
  internal?: boolean;
  labels: Labels;
  provider?: string;
  model?: string | null;
  profile?: string | null;
  role?: string | null;
  lastUsage?: { contextWindowUsedTokens?: number; inputTokens?: number } | null;
}

const WORKER_AGE_OUT_MS = 7 * 24 * 60 * 60_000;
const INTERRUPTED_WORKER_AGE_OUT_MS = 48 * 60 * 60_000;
const RECOVER_WAKE_MAX_AGE_MS = 4 * 60 * 60_000;
const RETIRED_AGE_OUT_MS = 24 * 60 * 60_000;
const LEAD_BUDDY_AGE_OUT_MS = 14 * 24 * 60 * 60_000;
// 25 agents per burst with a 250 ms pause spreads a ~1500-agent first pass over ~60 bursts (~15 s in pauses, ~30–60 s
// total with HTTP calls), staying well under the 5-min sweep interval while keeping runner/UI bursts small.
const SWEEP_ARCHIVE_BATCH_SIZE = 25;
const SWEEP_ARCHIVE_BATCH_PAUSE_MS = 250;
// Overlord is always protected; non-hub/non-release-desk leads & Buddies age out after 14d of inactivity.
const PROTECTED_SWEEP_ROLES = new Set(["overlord"]);
const LEAD_BUDDY_SWEEP_ROLES = new Set(["lead", "brainstorm", "buddy"]);
const ACTIVE_STATUSES = new Set(["running", "queued", "starting", "initializing"]);

// The runner's updatedAt also moves on a label change. Prefer actual turn clocks
// when available, and never infer inactivity from birth alone or a malformed date.
function workerActivityAt(a: AgentSnap): number {
  const turns = [a.lastPromptAt, a.lastProgressAt, a.lastUserMessageAt, a.lastTurnAt];
  const clocks = turns.some((v) => v != null) ? turns : [a.updatedAt, a.lastActivityAt];
  const times = clocks.filter((v): v is string => v != null).map((v) => Date.parse(v));
  if (!times.length) return NaN;
  if (a.createdAt != null) times.push(Date.parse(a.createdAt));
  return Math.max(...times);
}

let logStream: "stderr" | "stdout" | null = null;
/** The runner hook host (server/backend/runner-hooks.mjs) runs inside MCP stdio servers, where stdout is the protocol channel. It sets this instead of mutating process.env (which leaked to the runner and every agent). */
export function setLogStream(stream: "stderr" | "stdout" | null) {
  logStream = stream;
}

/**
 * Classify a flushWake send failure:
 * - "refused": surely did not reach/admit into the runner (connection refused, runner not running, 4xx except 408, 503).
 * - "ambiguous": timed out, post-connect socket/server error, or unknown error where the runner may have accepted the send.
 */
export function classifyWakeSendError(err: unknown): "refused" | "ambiguous" {
  const e = err as any;
  const status = typeof e?.status === "number" ? e.status : undefined;
  const code = String(e?.code ?? e?.cause?.code ?? "");
  const name = String(e?.name ?? "");
  const msg = String(e?.message ?? err ?? "");
  const connectFailed =
    code === "ECONNREFUSED" ||
    code === "EHOSTUNREACH" ||
    code === "ENETUNREACH" ||
    code === "ENOTFOUND" ||
    code === "EAI_AGAIN" ||
    code === "EADDRNOTAVAIL";

  if (
    e?.timedOut === true ||
    status === 408 ||
    name === "AbortError" ||
    name === "TimeoutError" ||
    code === "ETIMEDOUT" ||
    code === "ABORT_ERR" ||
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    code === "UND_ERR_BODY_TIMEOUT" ||
    code === "ECONNRESET" ||
    code === "EPIPE" ||
    code === "UND_ERR_SOCKET" ||
    /timed?\s*out|timeout|no answer in/i.test(msg)
  ) {
    return "ambiguous";
  }

  // RunnerClient wraps both failed connects and uncertain transport failures as 504.
  if (e?.transport === true) return connectFailed ? "refused" : "ambiguous";
  if (status === 500 || status === 502 || status === 504) return "ambiguous";

  if (
    status === 0 ||
    (status !== undefined && status >= 400 && status < 500) ||
    status === 503 ||
    connectFailed ||
    code === "WORKTREE_CLEANUP_BUSY" ||
    code === "VS_SERVER_DOWN" ||
    code === "WORKER_SUPERSEDED" ||
    code === "LEAD_ALREADY_LIVE" ||
    code === "LEAD_REVIVE_LOSER" ||
    code === "BUDDY_ALREADY_LIVE" ||
    code === "BUDDY_REVIVE_LOSER" ||
    /\bECONNREFUSED\b|runner is not running|is not running\b|cannot revive\b|is superseded by\b/i.test(msg)
  ) {
    return "refused";
  }

  return "ambiguous";
}

function wakeSendRefusedResult(res: unknown): string | null {
  if (!res || typeof res !== "object") return null;
  const r = res as any;
  if (r.ok === false) return String(r.error ?? r.reason ?? "send returned ok:false");
  if (r.delivered === false) return String(r.reason ?? r.error ?? "send returned delivered:false");
  return null;
}

function log(message: string) {
  const toStderr = logStream ? logStream === "stderr" : process.env.VS_PLUGIN_LOG === "stderr"; // env: MCP stdio servers that set it explicitly
  (toStderr ? console.error : console.log)(`[vibesquad] ${message}`);
}

const loggedLegacyWaiverFiles = new Set<string>();

const shellSingleQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

function formatTierAWaiverHint({ team, lane, branch }: { team?: string; lane?: string; branch?: string }): string {
  const t = String(team ?? "").trim();
  const l = String(lane ?? "").trim();
  const b = String(branch ?? "").trim();
  if (!t || !l || !b) return "";
  let args: { team: string; lane: string; branch: string; reason: string };
  try {
    const validated = reviewWaiverAction.validateArgs({ team: t, lane: l, branch: b, reason: "<why>" });
    args = { team: validated.team, lane: validated.lane, branch: validated.branch, reason: validated.reason };
  } catch {
    return "";
  }
  const ask = `Waive Tier A cross-family review for ${b}`;
  return `To ask the owner from chat, run: vs log needs-you ${shellSingleQuote(ask)} --gate tierA-security --kind action --verb review-waiver --args ${shellSingleQuote(JSON.stringify(args))}`;
}

export function createPlugin(overrides: Partial<Deps> = {}) {
  const deps: Deps = { ...DEFAULT_DEPS, ...overrides };
  // idea-2821: the daemon compare-and-clear pairs with the daemon setLabels only. A host that brings its own label writer
  // (runner-hooks, tests) brings its own clearLabelsIf or gets none, never a live-runner call behind a fake setLabels.
  if (overrides.setLabels && !overrides.clearLabelsIf) delete deps.clearLabelsIf;

  return function contribute(server: PluginServerContext) {
    // Read per use (mtime-cached): a snapshot here missed lanes registered after load.
    const currentTeams = () => loadTeams();
    const openAskIndex = createOpenAskIndex({ ...(deps.openAskMaxBytes !== undefined ? { maxBytes: deps.openAskMaxBytes } : {}) });
    // idea-2826: waivers are admitted only through the authenticated owner route and held in memory.
    // Ignore any legacy review-waivers/grants.json on disk without reading or deleting it, and log once.
    const legacyGrantsFile = path.join(baseDir(), "review-waivers", "grants.json");
    if (!loggedLegacyWaiverFiles.has(legacyGrantsFile) && fs.existsSync(legacyGrantsFile)) {
      loggedLegacyWaiverFiles.add(legacyGrantsFile);
      log("review-waiver: ignoring legacy grants.json (waivers are memory-only; re-approve from chat/Decide if needed)");
    }
    const reviewWaivers = createReviewWaivers({
      appendLog,
      laneExists: (team: string, lane: string) => currentTeams().find(t => t.id === team)
        ?.lanes?.some(l => l.id === lane && !isRemovedLane(l)),
    });
    const lifetime = new AbortController();
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const stops: (() => void)[] = [];
    const firstDispatchLogged = new Set<string>();
    const routeLogged = new Set<string>(); // agent ids whose `route-agent` metric is written
    const childCount = new Map<string, number>();
    const pendingInitialPrompts: { id?: string; title: string; cwd: string; prompt: string; at: number }[] = [];
    const initialPromptsById = new Map<string, string>();
    const turnSeen = new Set<string>();
    const firstPromptRedelivered = new Set<string>();
    const firstPromptTimers = new Map<string, ReturnType<typeof setTimeout>>();

    const markTurnSeen = (agentId: string | null | undefined) => {
      const id = String(agentId ?? "").trim();
      if (!id) return;
      turnSeen.add(id);
      const t = firstPromptTimers.get(id);
      if (t) {
        firstPromptTimers.delete(id);
        clearTimeout(t);
        timers.delete(t);
      }
    };

    const digested = new Map<string, string>(); // worker id -> last digested turn key (`${epoch}:${turnId}`)
    const turnEpoch = new Map<string, number>(); // worker id -> monotonically increasing turn counter (incremented on turn_started)
    const inflightDigests = new Map<string, number>(); // worker id -> turn epoch of the digest currently in flight
    const liveDigestIds = new Set<string>(); // digest agents this process is actively waiting on (spawnWatchDigest)
    const inflightDigestIds = new Map<string, string>(); // worker id -> digest agent id currently in flight

    const isWorkerBusy = (a: any): boolean => {
      if (!a) return false;
      const st = String(a.status ?? "").trim().toLowerCase();
      return st === "running" || st === "initializing" || st === "queued" || st === "starting" || Boolean(a.queued);
    };

    const archiveDigest = (paseo: Paseo, id: string) =>
      Promise.resolve()
        .then(() => paseo.agents.ref(id).archive())
        .catch(() => deps.archiveAgent(id))
        .then(() => slots.finish(id))
        .catch(() => {});

    /** Open (not archived, not closed) digest agents on the backend, optionally only those for `digestFor`. Throws if the list fails. */
    const openDigests = async (paseo: Paseo, digestFor?: string): Promise<any[]> => {
      const res = await paseo.agents.list?.({ includeBackground: true, filter: { includeBackground: true }, page: { limit: 200 } });
      return ((res?.entries ?? []) as any[])
        .map((entry) => entry?.agent ?? entry)
        .filter((a) => {
          const forId = String(a?.labels?.digestFor ?? "").trim();
          if (!String(a?.id ?? "").trim() || a?.archivedAt || a?.status === "closed" || !forId) return false;
          return digestFor === undefined || forId === digestFor;
        });
    };

    // Fast path: only a digest this process tracks (or one still being created). Digests orphaned by a server restart are
    // found on the backend by spawnDigest (next turn end) and sweepStaleDigests instead (idea-62).
    const cancelStaleDigests = async (paseo: Paseo, workerId: string) => {
      const tracked = inflightDigestIds.get(workerId);
      const hadInflight = inflightDigests.delete(workerId);
      if (!tracked && !hadInflight) return;
      if (tracked) {
        inflightDigestIds.delete(workerId);
        await archiveDigest(paseo, tracked);
        return;
      }
      try {
        for (const a of await openDigests(paseo, workerId)) await archiveDigest(paseo, a.id);
      } catch {
        /* best effort */
      }
    };
    const retries = new Map<string, number>();
    /** Agents with a scheduled A4 transient-retry resend not yet delivered. */
    const digestRetryPending = new Map<string, Promise<void>>();
    const offsets = new Map<string, number>();
    const misrouteCounts = new Map<string, number>();
    const relayCounts = new Map<string, number>();
    const forwardedFromRetired = new Set<string>(); // `${retiredId}:${messageId}` already redirected
    const pendingWake = new Map<string, LogEntry[]>(); // lead id -> entries awaiting a wake
    const lastWakeAt = new Map<string, number>(); // lead id -> last wake sent / turn_started timestamp (ms)
    const deferredWakeTimers = new Map<string, ReturnType<typeof setTimeout>>(); // lead id -> pending wake re-check timer
    const wakeRetryCounts = new Map<string, number>(); // lead id -> consecutive failed flushWake retry attempts
    const wakeBackoffUntil = new Map<string, number>(); // lead id -> earliest ms for the next retry flush
    const wakeRetryTimers = new Map<string, ReturnType<typeof setTimeout>>(); // lead id -> pending unref'd retry timer
    const watchRetrying = new Set<string>(); // watch ping keys attempted once, refused before acceptance, queued for retry
    const wakeNoticeEntries = new WeakSet<LogEntry>(); // plain server notices (e.g. uncertain watch ping) rendered as own paragraph
    const lastAmbiguousWake = new Map<
      string,
      { entries: LogEntry[]; text: string; clientMsgId: string; wakeFinals: Array<{ worker: string; hash: string }> }
    >(); // lead id -> plain entries from an ambiguous send whose timeline check returned "unknown"
    const flushingLeads = new Set<string>(); // lead ids with an in-flight flushWake
    const wakeQueue: { team: string; entry: LogEntry }[] = [];
    let wakeTimer: ReturnType<typeof setTimeout> | null = null;
    let paseoApi: Paseo = null;

    const handoffCoordinator = createLeadHandoffCoordinator({
      rootDir: REPO_ROOT,
      // P5c: a role-name lead respawn skips over-quota providers too (resolveLeadProfile), as spawn failover does.
      ...(deps.usageProviders !== undefined ? { usageProviders: deps.usageProviders } : {}),
      baseHome: () => baseDir(),
      setLabels: (agentId: string, labels: Labels, name?: string) => deps.setLabels(agentId, labels, name),
      // idea-2821: every token-flag clear (live lead re-arm/compaction, retire, eviction) and every lead-evaluation stamp write
      // is a runner compare (labels-if), so an owner ask or a retire set after the snapshot survives. Passed only when this host
      // has one: without it the coordinator logs once, skips token-flag clears and writes stamps key-only (never a snapshot).
      ...(typeof deps.clearLabelsIf === "function"
        ? { clearLabelsIf: (agentId: string, op: { labels: Labels; ifLabels: Record<string, string[]>; ifArchived?: boolean; ifClosed?: boolean }) => deps.clearLabelsIf!(agentId, op) }
        : {}),
      sendMessage: async (agentId: string, text: string, opts?: { steerOnly?: boolean; clientMsgId?: string; serverPing?: boolean }) => {
        if (!paseoApi) return;
        await paseoApi.agents.ref(agentId).send(text, { ...opts, serverPing: true }).catch((e: unknown) => log(`handoff message failed: ${e}`));
      },
      createAgent: async (payload: any) => {
        if (!paseoApi) return null;
        const handle = await paseoApi.agents.create({
          config: payload.config,
          cwd: payload.cwd,
          title: payload.title,
          prompt: payload.prompt,
          labels: payload.labels,
          serverPing: true,
          ...(payload.env ? { env: payload.env } : {}),
        });
        const created = handle?.agent ?? handle;
        return created ? { ...created, id: created.id ?? handle?.id } : null;
      },
      listAgents: async () => {
        if (!paseoApi) return [];
        try {
          const res = await paseoApi.agents.list({ includeBackground: true, filter: { includeBackground: true }, page: { limit: 200 } });
          return ((res?.entries ?? []) as any[]).map((e) => ({ ...e.agent, labels: e.agent?.labels ?? {} }));
        } catch {
          return [];
        }
      },
      getAgent: async (agentId: string) => {
        if (!paseoApi) return null;
        return await snap(paseoApi, agentId);
      },
      // Let the handoff filter distinguish an unavailable runner from a missing worker.
      getWorkerTurn: (agentId: string) => getWatchAgent(paseoApi, agentId),
      deleteHeartbeat: async (agentId: string) => {
        if (typeof deps.deleteHeartbeat === "function") {
          await deps.deleteHeartbeat(agentId).catch((e) => log(`deleteHeartbeat failed: ${e}`));
        } else if (typeof paseoApi?.schedules?.deleteHeartbeat === "function") {
          await paseoApi.schedules.deleteHeartbeat(agentId).catch(() => {});
        }
      },
      appendLog: (team: string, entry: any) => {
        appendLog(teamIdOf(team, currentTeams()), {
          agent: entry.agent ?? "plugin",
          lane: entry.lane ?? team,
          type: entry.type ?? "handoff",
          text: entry.text,
          refs: entry.refs ?? [],
        });
      },
    });

    const later = (fn: () => void, ms: number) => {
      const t = setTimeout(() => {
        timers.delete(t);
        if (!lifetime.signal.aborted) fn();
      }, ms);
      timers.add(t);
      return t;
    };

    const snap = async (paseo: Paseo, id: string): Promise<AgentSnap | null> => {
      try {
        const r = await paseo.agents.ref(id).refresh();
        const a = r?.agent;
        return a ? ({ ...a, labels: a.labels ?? {} } as AgentSnap) : null;
      } catch {
        return null;
      }
    };

    const isGenuineAgentAbsence = (err: unknown): boolean =>
      isAgentNotFoundError(err) || (err as { code?: unknown } | null)?.code === "AGENT_NOT_FOUND";

    /**
     * Strict agent lookup that distinguishes genuine absence (404 / AGENT_NOT_FOUND / null response -> null)
     * from runner/daemon lookup failures (re-thrown so callers fail closed and preserve unresolved state).
     */
    const snapStrict = async (paseo: Paseo, id: string): Promise<AgentSnap | null> => {
      try {
        const r = await paseo.agents.ref(id).refresh();
        const a = r?.agent;
        return a ? ({ ...a, labels: a.labels ?? {} } as AgentSnap) : null;
      } catch (err) {
        if (isGenuineAgentAbsence(err)) return null;
        throw err;
      }
    };

    const labelsFor = async (paseo: Paseo, agent: { id: string; title: string | null; labels?: Labels }) => {
      const s = await snap(paseo, agent.id);
      if (s) return { snap: s, labels: s.labels ?? {}, fromPayload: false };
      // The refresh failed (daemon / runner hiccup): the event payload still carries the agent's own labels. Using {} here would
      // read a lead as a worker and let the label writes below downgrade it.
      const p = agent as any;
      return { snap: p?.labels ? ({ ...p, labels: p.labels } as AgentSnap) : null, labels: (p?.labels ?? {}) as Labels, fromPayload: true };
    };

    const teamOf = (labels: Labels, cwd?: string): { team: string; lane: string } | null => {
      const derived = deriveTeamForSpawn(labels, cwd, currentTeams());
      if (derived.team) return { team: teamIdOf(derived.team, currentTeams()), lane: derived.lane || derived.team };
      if (labels.team) return { team: teamIdOf(labels.team, currentTeams()), lane: labels.lane || resolveByCwd(cwd, currentTeams())?.lane || "" };
      return resolveByCwd(cwd, currentTeams());
    };

    const specialistScopeFor = (labels: Labels, cwd?: string): { teamId: string; laneId: string } | null => {
      const where = teamOf(labels, cwd);
      if (!where?.team) return null;
      const teams = currentTeams();
      const teamId = teamIdOf(where.team, teams);
      const laneId = where.lane || teamId;
      if (!isOneChatSpecialistScope(teamId, laneId, { teams })) return null;
      return { teamId, laneId };
    };

    const specialistLogAppend = (entry: any) => {
      const teamId = teamIdOf(entry.team, currentTeams());
      const type = entry.type === "done" ? "done" : "metric";
      appendLog(teamId, {
        agent: "plugin",
        lane: entry.lane || teamId,
        type,
        text: entry.text,
        refs: Array.isArray(entry.refs) ? entry.refs : [],
        // Mark specialist-team close history [done] lines silent so noteEntry never emits duplicate
        // noteWorkerDone / closeFinishedWorker / lead-wake events on the team summary line.
        ...(type === "done" ? { silent: true } : {}),
      });
    };

    const specialistInflight = new Set<Promise<unknown>>();
    const trackSpecialistWork = <T>(p: Promise<T>): Promise<T> => {
      specialistInflight.add(p);
      void p.finally(() => specialistInflight.delete(p));
      return p;
    };

    const hasMalformedPromptTimestamp = (a: AgentSnap | null | undefined): boolean => {
      if (!a) return false;
      const raw = a.lastPromptAt;
      if (raw === undefined || raw === null) return false;
      if (typeof raw === "string" && raw.trim() === "") return false;
      return parseStrictTimestampMs(raw) === null;
    };

    const isPromptEvidenceUnavailable = (a: AgentSnap | null | undefined): boolean => {
      return Boolean(a && (a.promptLogUnavailable === true || hasMalformedPromptTimestamp(a)));
    };

    const isReportStaleOrUnverifiedAgainstPrompt = (a: AgentSnap | null | undefined, reportMs: number): boolean => {
      if (!a) return false;
      if (isPromptEvidenceUnavailable(a)) return true;
      const promptMs = parseStrictTimestampMs(a.lastPromptAt ?? null);
      if (promptMs === null) return false;
      return !Number.isFinite(reportMs) || promptMs > reportMs;
    };

    const recordSpecialistReportOutcome = async (
      paseo: Paseo,
      agentId: string,
      outcome: { status: "done" | "failed"; summary: string; ts?: string },
    ) => {
      const s = await snap(paseo, agentId).catch(() => null);
      if (!s) return;
      const labels = s.labels ?? {};
      if (isDigestAgent(labels) || effectiveAgentRole({ labels }) !== "worker") return;
      if (String(labels["vs.scheduler-attempt"] ?? "").trim()) return;
      const spScope = specialistScopeFor(labels, s.cwd);
      if (!spScope) return;
      const hasTs = outcome.ts !== undefined && outcome.ts !== null && String(outcome.ts).trim() !== "";
      const reportMs = hasTs ? parseStrictReportTsMs(outcome.ts) : NaN;
      if (hasTs && !Number.isFinite(reportMs)) {
        if (outcome.status === "done") doneReported.delete(agentId);
        return;
      }
      if (isReportStaleOrUnverifiedAgainstPrompt(s, reportMs)) {
        if (outcome.status === "done") doneReported.delete(agentId);
        return;
      }
      if (outcome.status === "done") {
        const st = String(s.status ?? "").trim().toLowerCase();
        if (st === "error" || st === "failed" || st === "abandoned" || st === "cancelled" || st === "canceled") {
          doneReported.delete(agentId);
          return;
        }
      }
      const res = await recordChatDelegationOutcome(
        spScope,
        agentId,
        outcome,
        {
          homeDir: baseDir(),
          specialistTeamId: labels.specialistTeam,
          getAgent: (id: string) => snapStrict(paseo, id),
          // Separate team record closure from archiving: only reuse guarded closeFinishedWorker
          // (all guards + compare-and-swap) on authoritative non-failing done reports.
          archiveWorkers: outcome.status === "done",
          archiveAgent: outcome.status === "done"
            ? (id: string) => closeFinishedWorker(paseo, id, { rethrowArchiveError: true })
            : undefined,
          appendLog: specialistLogAppend,
        },
      );
      if (outcome.status === "done" && res && "stale" in res && res.stale) {
        doneReported.delete(agentId);
      }
    };

    const STRICT_REPORT_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/i;
    const parseStrictReportTsMs = (value: unknown): number => {
      const s = String(value ?? "").trim();
      if (!s || !STRICT_REPORT_TS_RE.test(s)) return NaN;
      const ms = parseStrictTimestampMs(s);
      return ms === null ? NaN : ms;
    };

    const extractTrustworthyEventTimestamp = (
      payload: Record<string, unknown> | null | undefined,
      outcome?: Record<string, unknown> | null,
    ): { state: "valid"; iso: string; ms: number } | { state: "missing" } | { state: "invalid" } => {
      const candidates: unknown[] = [];
      const collect = (obj: Record<string, unknown> | null | undefined, keys: readonly string[]) => {
        if (!obj || typeof obj !== "object") return;
        for (const k of keys) {
          if (k in obj && obj[k] !== undefined && obj[k] !== null) {
            candidates.push(obj[k]);
          }
        }
      };
      collect(payload, ["ts", "timestamp", "completedAt", "endedAt", "abandonedAt"]);
      collect(outcome, ["ts", "timestamp", "completedAt", "endedAt"]);
      if (candidates.length === 0) return { state: "missing" };
      let resolvedMs: number | null = null;
      for (const raw of candidates) {
        const ms = parseStrictTimestampMs(raw);
        if (ms === null) return { state: "invalid" };
        if (resolvedMs !== null && resolvedMs !== ms) return { state: "invalid" };
        resolvedMs = ms;
      }
      return resolvedMs === null
        ? { state: "invalid" }
        : { state: "valid", iso: new Date(resolvedMs).toISOString(), ms: resolvedMs };
    };

    const validateSilentSpecialistDone = async (
      paseo: Paseo,
      agentId: string,
      entry: LogEntry | undefined,
      scope: { teamId: string; laneId: string },
      getSnap: (id: string) => Promise<AgentSnap | null>,
      knownSnap?: AgentSnap | null,
    ): Promise<{ agent: AgentSnap; reportTs: string; reportMs: number } | null> => {
      if (!entry || entry.type !== "done" || entry.silent !== true) return null;
      if (String(entry.agent ?? "").trim() !== agentId) return null;
      const entryLane = String(entry.lane ?? "").trim().toLowerCase();
      if (!entryLane || entryLane !== scope.laneId.trim().toLowerCase()) return null;
      if (!await authorizeEntry(paseo, entry)) return null;
      const s = knownSnap ?? await getSnap(agentId).catch(() => null);
      if (!s) return null;
      const labels = s.labels ?? {};
      if (isDigestAgent(labels) || effectiveAgentRole({ labels }) !== "worker") return null;
      if (String(labels["vs.scheduler-attempt"] ?? "").trim()) return null;
      const spScope = specialistScopeFor(labels, s.cwd);
      if (!spScope || spScope.teamId !== scope.teamId || spScope.laneId !== scope.laneId) return null;
      const reportTs = String(entry.completedAt ?? entry.ts ?? "").trim();
      const reportMs = parseStrictReportTsMs(reportTs);
      if (!Number.isFinite(reportMs)) return null;
      if (isReportStaleOrUnverifiedAgainstPrompt(s, reportMs)) return null;
      return { agent: s, reportTs, reportMs };
    };

    const isPureChatOwnedTeam = async (
      team: any,
      getSnap: (id: string) => Promise<AgentSnap | null>,
      known?: { id: string; snap: AgentSnap },
    ): Promise<boolean> => {
      const dispatchKey = String(team?.dispatchKey ?? "").trim();
      if (!dispatchKey.startsWith("chat:") || dispatchKey.length <= 5) return false;
      for (const m of team.members ?? []) {
        if (!m.agentId) continue;
        let peer: AgentSnap | null = null;
        if (known && m.agentId === known.id) {
          peer = known.snap;
        } else {
          try {
            peer = await getSnap(m.agentId);
          } catch {
            return false; // fail closed if member ownership cannot be verified
          }
        }
        if (peer && String(peer.labels?.["vs.scheduler-attempt"] ?? "").trim()) return false;
      }
      return true;
    };

    const recordSpecialistSilentDone = async (
      paseo: Paseo,
      worker: AgentSnap,
      entry: LogEntry,
      getSnap: (id: string) => Promise<AgentSnap | null>,
    ) => {
      const workerId = String(worker?.id ?? "").trim();
      if (!workerId || entry.type !== "done" || entry.silent !== true) return;
      const spScope = specialistScopeFor(worker.labels ?? {}, worker.cwd);
      if (!spScope) return;
      const valid = await validateSilentSpecialistDone(paseo, workerId, entry, spScope, getSnap, worker);
      if (!valid) return;
      const labels = valid.agent.labels ?? {};
      const team = (labels.specialistTeam ? getSpecialistTeam(spScope, labels.specialistTeam, { homeDir: baseDir() }) : null)
        ?? findOpenSpecialistTeamForAgent(spScope, workerId, { homeDir: baseDir() });
      if (!team || team.state === "closed") return;
      if (!await isPureChatOwnedTeam(team, getSnap, { id: workerId, snap: valid.agent })) return;
      const member = team.members.find((m: any) => m.agentId === workerId || m.memberId === workerId);
      if (!member || member.status === "done" || member.final === true) return;
      const failed = entryReportsFailure(entry);
      const startedMs = member.startedAt ? parseStrictReportTsMs(member.startedAt) : NaN;
      if (member.startedAt && (!Number.isFinite(startedMs) || valid.reportMs < startedMs)) return;
      if (member.status !== "running") {
        const completedMs = parseStrictReportTsMs(member.completedAt);
        if (!Number.isFinite(completedMs)) return;
        const baselineMs = Number.isFinite(startedMs) ? Math.max(completedMs, startedMs) : completedMs;
        if (!(valid.reportMs > baselineMs)) return;
      }
      if (!failed) {
        const st = String(valid.agent.status ?? "").trim().toLowerCase();
        if (st === "error" || st === "failed" || st === "abandoned" || st === "cancelled" || st === "canceled") return;
      }
      const summary = String(entry.text ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
      const res = await trackSpecialistWork(
        recordChatDelegationOutcome(
          spScope,
          workerId,
          {
            status: failed ? "failed" : "done",
            summary: summary || (failed ? "worker reported failure" : `${workerId} completed`),
            ts: valid.reportTs,
          },
          {
            homeDir: baseDir(),
            specialistTeamId: team.id,
            getAgent: (id: string) => snapStrict(paseo, id),
            // Sweep owns worker archiving through its own guarded batch loop; never archive early here.
            archiveWorkers: false,
            appendLog: specialistLogAppend,
          },
        ),
      );
      const rejected = !res || ("stale" in res && res.stale) || ("error" in res && Boolean(res.error)) || ("skipped" in res && res.skipped);
      if (!rejected) {
        if (failed) doneReported.delete(workerId);
        else doneReported.add(workerId);
      }
    };

    const recordSpecialistSweepDone = async (
      paseo: Paseo,
      worker: AgentSnap,
      entry: LogEntry,
      getSnap: (id: string) => Promise<AgentSnap | null>,
    ) => {
      const workerId = String(worker?.id ?? "").trim();
      if (!workerId || entry.type !== "done" || entry.silent === true || entryReportsFailure(entry)) return;
      const labels = worker.labels ?? {};
      if (isDigestAgent(labels) || effectiveAgentRole({ labels }) !== "worker") return;
      if (String(labels["vs.scheduler-attempt"] ?? "").trim()) return;
      const spScope = specialistScopeFor(labels, worker.cwd);
      if (!spScope) return;
      const entryLane = String(entry.lane ?? "").trim().toLowerCase();
      if (!entryLane || entryLane !== spScope.laneId.trim().toLowerCase()) return;
      const entryAuthor = String(entry.agent ?? "").trim();
      const targetsWorker = entryAuthor === workerId
        || (Array.isArray(entry.refs) && entry.refs.some((r) => String(r ?? "").trim() === workerId));
      if (!targetsWorker) return;
      if (!await authorizeEntry(paseo, entry)) return;
      const reportTs = String(entry.completedAt ?? entry.ts ?? "").trim();
      const reportMs = parseStrictReportTsMs(reportTs);
      if (!Number.isFinite(reportMs)) return;
      if (isPromptEvidenceUnavailable(worker) || isReportStaleOrUnverifiedAgainstPrompt(worker, reportMs)) return;
      const team = (labels.specialistTeam ? getSpecialistTeam(spScope, labels.specialistTeam, { homeDir: baseDir() }) : null)
        ?? findOpenSpecialistTeamForAgent(spScope, workerId, { homeDir: baseDir() });
      if (!team || team.state !== "open") return;
      if (!await isPureChatOwnedTeam(team, getSnap, { id: workerId, snap: worker })) return;
      const member = team.members.find((m: any) => m.agentId === workerId || m.memberId === workerId);
      if (!member || member.status === "done" || member.final === true) return;
      const startedMs = member.startedAt ? parseStrictReportTsMs(member.startedAt) : NaN;
      if (member.startedAt && (!Number.isFinite(startedMs) || reportMs < startedMs)) return;
      if (member.status !== "running") {
        const completedMs = parseStrictReportTsMs(member.completedAt);
        if (!Number.isFinite(completedMs)) return;
        const baselineMs = Number.isFinite(startedMs) ? Math.max(completedMs, startedMs) : completedMs;
        if (!(reportMs > baselineMs)) return;
      }
      const st = String(worker.status ?? "").trim().toLowerCase();
      if (st === "error" || st === "failed" || st === "abandoned" || st === "cancelled" || st === "canceled") return;
      const summary = String(entry.text ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
      const res = await trackSpecialistWork(
        recordChatDelegationOutcome(
          spScope,
          workerId,
          {
            status: "done",
            summary: summary || `${workerId} completed`,
            ts: reportTs,
          },
          {
            homeDir: baseDir(),
            specialistTeamId: team.id,
            getAgent: (id: string) => snapStrict(paseo, id),
            // Sweep owns worker archiving through its own guarded batch loop; never archive early here.
            archiveWorkers: false,
            appendLog: specialistLogAppend,
          },
        ),
      );
      const rejected = !res || ("stale" in res && res.stale) || ("error" in res && Boolean(res.error)) || ("skipped" in res && res.skipped);
      if (!rejected) {
        doneReported.add(workerId);
      }
    };

    const reconcileAllOneChatSpecialists = async (paseo: Paseo) => {
      if (!paseo || lifetime.signal.aborted) return;
      const teams = currentTeams();
      for (const t of teams) {
        const scopes: Array<{ teamId: string; laneId: string }> = [];
        const lanes = Array.isArray(t?.lanes) ? t.lanes : [];
        if (t?.controller === "one-chat" && lanes.length === 0) {
          scopes.push({ teamId: t.id, laneId: t.id });
        } else {
          for (const l of lanes) {
            if (isOneChatSpecialistScope(t.id, l.id, { teams })) {
              scopes.push({ teamId: t.id, laneId: l.id });
            }
          }
        }
        if (!scopes.length) continue;
        const teamId = teamIdOf(t.id, teams);
        const authorSnaps = new Map<string, Promise<AgentSnap | null>>();
        const getAuthorSnap = (id: string) => {
          let p = authorSnaps.get(id);
          if (!p) {
            p = snap(paseo, id).catch(() => null);
            authorSnaps.set(id, p);
          }
          return p;
        };
        const authorKind = (id: string, entry?: LogEntry) => classifyDoneAuthorWithLookup(id, getAuthorSnap, entry);
        const doneIndex = await indexDoneEntries(teamId, authorKind).catch(() => new Map<string, LogEntry>());
        for (const scope of scopes) {
          const getDoneReport = async (agentId: string, ctx?: { team?: any; member?: any }) => {
            const entry = doneIndex.get(agentId);
            if (!entry) return null;
            let agentSnap: AgentSnap | null;
            try {
              agentSnap = await snapStrict(paseo, agentId);
            } catch {
              // Lookup failure: cannot verify live status or lastPromptAt (rework); fail closed.
              return null;
            }
            if (entry.silent === true) {
              const valid = await validateSilentSpecialistDone(paseo, agentId, entry, scope, (id) => snapStrict(paseo, id), agentSnap);
              if (!valid) return null;
            }
            const failed = entryReportsFailure(entry);
            const reportTs = String(entry.completedAt ?? entry.ts ?? "").trim();
            const report = {
              status: failed ? ("failed" as const) : ("done" as const),
              summary: String(entry.text ?? "").replace(/\s+/g, " ").trim().slice(0, 300),
              ...(reportTs ? { ts: reportTs } : {}),
            };
            if (agentSnap) {
              if (agentSnap.promptLogUnavailable === true) {
                return null;
              }
              const rawPrompt = agentSnap.lastPromptAt;
              const hasRawPrompt = rawPrompt !== undefined && rawPrompt !== null && String(rawPrompt).trim() !== "";
              const promptMs = parseStrictTimestampMs(rawPrompt ?? null);
              const reportMs = reportTs ? parseStrictReportTsMs(reportTs) : NaN;
              if (hasRawPrompt && promptMs === null) {
                return null;
              }
              if (promptMs !== null && (!Number.isFinite(reportMs) || promptMs > reportMs)) {
                return null;
              }
            }
            if (!failed && ctx?.member && isFreshDoneReplay(ctx.member, report, agentSnap)) {
              doneReported.add(agentId);
            }
            return report;
          };
          const guardedArchive = async (agentId: string, ctx?: { specialistTeamId?: string }) => {
            if (!doneReported.has(agentId)) {
              const entry = doneIndex.get(agentId);
              if (!entry || entryReportsFailure(entry)) {
                return { archived: false, reason: "no-done-report" };
              }
              // Strict lookup: propagate runner lookup errors so archive recovery stays pending/unresolved
              // instead of converting a transient failure into null and archiving a reworked worker.
              const agentSnap = await snapStrict(paseo, agentId);
              if (entry.silent === true) {
                const valid = await validateSilentSpecialistDone(paseo, agentId, entry, scope, (id) => snapStrict(paseo, id), agentSnap);
                if (!valid) return { archived: false, reason: "no-done-report" };
              }
              const reportTs = String(entry.completedAt ?? entry.ts ?? "").trim();
              const report = {
                status: "done" as const,
                ...(reportTs ? { ts: reportTs } : {}),
              };
              const reportMs = reportTs ? parseStrictReportTsMs(reportTs) : NaN;
              if (agentSnap) {
                if (agentSnap.promptLogUnavailable === true) {
                  return { archived: false, reason: "prompt-log-unavailable" };
                }
                const rawPrompt = agentSnap.lastPromptAt;
                const hasRawPrompt = rawPrompt !== undefined && rawPrompt !== null && String(rawPrompt).trim() !== "";
                const promptMs = parseStrictTimestampMs(rawPrompt ?? null);
                if (hasRawPrompt && promptMs === null) {
                  return { archived: false, reason: "stale-done-report" };
                }
                if (promptMs !== null && (!Number.isFinite(reportMs) || promptMs > reportMs)) {
                  return { archived: false, reason: "stale-done-report" };
                }
              }
              const team = ctx?.specialistTeamId
                ? getSpecialistTeam(scope, ctx.specialistTeamId, { homeDir: baseDir() })
                : findOpenSpecialistTeamForAgent(scope, agentId, { homeDir: baseDir() });
              const member = team?.members?.find((m: any) => m.agentId === agentId || m.memberId === agentId);
              if (member) {
                if (member.status === "done") {
                  const st = String(agentSnap?.status ?? "").trim().toLowerCase();
                  if (st === "error" || st === "failed" || st === "abandoned" || st === "cancelled" || st === "canceled") {
                    return { archived: false, reason: "stale-done-report" };
                  }
                  const startedMs = member.startedAt ? parseStrictReportTsMs(member.startedAt) : NaN;
                  if (member.startedAt && Number.isFinite(reportMs) && (!Number.isFinite(startedMs) || reportMs < startedMs)) {
                    return { archived: false, reason: "stale-done-report" };
                  }
                } else if (!isFreshDoneReplay(member, report, agentSnap)) {
                  return { archived: false, reason: "stale-done-report" };
                }
              }
              doneReported.add(agentId);
            }
            return await closeFinishedWorker(paseo, agentId, { rethrowArchiveError: true });
          };
          await reconcileSpecialistTeams(scope, {
            homeDir: baseDir(),
            getAgent: (id: string) => snapStrict(paseo, id),
            getDoneReport,
            archiveAgent: guardedArchive,
            appendLog: specialistLogAppend,
          }).catch((e: unknown) => log(`specialist-team reconcile failed (${scope.teamId}/${scope.laneId}): ${e}`));
        }
      }
    };
    let specialistsReconciledOnBoot = false;

    const recentBeforeMismatches = new Map<string, number>();
    const beforeConfiguredSpawns = new Map<string, number>();
    /** Spawns before(agent.create) failed over to another provider: key (agent id or title::cwd) -> the profile the agent now runs. */
    const failoverSpawns = new Map<string, { profile: string; at: number }>();
    /**
     * idea-1798: claude-cross Review spawns before(agent.create) allowed: key (agent id or title::cwd) -> CLAUDE_CROSS_LABEL
     * text. The label carries it when the spawn has labels; this covers label-less spawns in the same process.
     */
    const claudeCrossSpawns = new Map<string, { text: string; at: number }>();
    /** Reviewer ids whose claude-cross spot-check card is queued (once per reviewer). */
    const claudeCrossQueued = new Set<string>();
    /** Spawns before(agent.create) routed by the stakes ladder: key (agent id or title::cwd) -> time. enforceProfileAfterSpawn keeps their model/effort. */
    const ladderSpawns = new Map<string, number>();
    /** idea-3050: completed non-digest Pre-check runs by resolved cwd -> { at, branch, tip }, for the non-blocking Tier A Review advisory. */
    const completedPrechecks = new Map<string, { at: number; branch: string; tip: string }>();
    const PRECHECK_ADVISORY_WINDOW_MS = 60 * 60 * 1000;
    const readPrecheckGitRef = async (dirPath: string): Promise<{ branch: string; tip: string }> => {
      if (!dirPath) return { branch: "", tip: "" };
      try {
        const dirs = await gitDirsFs(dirPath);
        if (!dirs) return { branch: "", tip: "" };
        const [head, resolved] = await Promise.all([readHeadFs(dirs), resolveRefsFs(dirs, ["HEAD"])]);
        const tip = String(resolved?.get("HEAD") ?? head?.sha ?? "").trim().toLowerCase();
        return { branch: String(head?.branch ?? "").trim(), tip };
      } catch {
        return { branch: "", tip: "" };
      }
    };
    const recordCompletedPrecheck = (dirPath: string, branch = "", tip = "") => {
      if (!dirPath) return;
      const now = Date.now();
      for (const [k, v] of completedPrechecks) if (now - v.at > PRECHECK_ADVISORY_WINDOW_MS) completedPrechecks.delete(k);
      completedPrechecks.set(path.resolve(dirPath), { at: now, branch: String(branch ?? "").trim(), tip: String(tip ?? "").trim().toLowerCase() });
    };
    const hasCompletedPrecheck = (dirPath: string, _branch = "", tip = ""): boolean => {
      if (!dirPath) return false;
      const now = Date.now();
      const entry = completedPrechecks.get(path.resolve(dirPath));
      if (!entry || now - entry.at > PRECHECK_ADVISORY_WINDOW_MS) return false;
      const wantTip = String(tip ?? "").trim().toLowerCase();
      return Boolean(entry.tip && wantTip && entry.tip.toLowerCase() === wantTip);
    };
    /**
     * P5c: the tier before(agent.create) routed a named spawn at: key (agent id or title::cwd) -> {tier, at}. Env/config-only
     * spawns (UI spawnEnvFor, MCP create_agent) carry no labels into before(), so it routes them at the stakes it saw
     * (normal without VS_STAKES); agent.created stamps that tier, not one recomputed from the later `stakes` label.
     */
    const routedTiers = new Map<string, { tier: string; at: number }>();

    const logProfileMetric = (labels: Labels, cwd: string, text: string, refs: string[] = [], reviewOverride?: Record<string, string>) => {
      const where = teamOf(labels, cwd);
      if (!where) return log(text);
      try {
        appendLog(where.team, { agent: "plugin", lane: where.lane, type: "metric", text, refs, reviewOverride });
      } catch (err) {
        if (reviewOverride && !reviewOverride.cause) throw err; // never dispatch an unaudited exception
        log(`profile metric write failed: ${err}`);
      }
    };

    const queueReviewMediumsCard = async (args: {
      teamId: string;
      lane: string;
      workerId: string;
      workerLabels?: Labels;
      verdict: LogEntry["verdict"] | null | undefined;
      workerText: string;
      workerCwd?: string;
    }): Promise<{ ok: boolean; skipped?: boolean; replayed?: boolean; error?: string }> => {
      let branchForLog = String(
        args.workerLabels?.["vs.review-branch"] || args.workerLabels?.branch || args.workerLabels?.unit || "",
      ).trim() || "unknown";
      try {
        const spec = buildReviewMediumsCard({
          verdict: args.verdict,
          workerText: args.workerText,
          workerLabels: args.workerLabels,
          reviewerId: args.workerId,
          repoRoots: args.workerCwd ? [args.workerCwd] : undefined,
        });
        if (!spec) return { ok: true, skipped: true };
        branchForLog = spec.meta.branch;
        const add = deps.queueInboxCard
          ?? ((body: any, scope: any) => addInboxCardsAsync({ ...body, baseHome: baseDir() }, REPO_ROOT, scope));
        const res = await add(
          {
            ideas: [spec.text],
            requestId: spec.requestId,
            teamId: args.teamId,
            laneId: args.lane,
            source: "review-mediums",
          },
          {
            teamId: args.teamId,
            laneId: args.lane,
            source: "review-mediums",
            title: spec.title,
            exactTitle: spec.title,
            preserveText: true,
            skipRelated: true,
            meta: { reviewMediums: spec.meta },
          },
        );
        return { ok: true, replayed: Boolean(res?.replayed) };
      } catch (err) {
        const errMsg = String((err as any)?.message ?? err).slice(0, 160);
        log(`review mediums inbox card failed for ${args.workerId} (${branchForLog}): ${errMsg}`);
        try {
          appendLog(args.teamId, {
            agent: "plugin",
            lane: args.lane,
            type: "blocker",
            text: `Review mediums inbox card write error for ${branchForLog} (${args.workerId}): ${errMsg}`,
            refs: [args.workerId],
          });
        } catch (logErr) {
          log(`review mediums failure blocker log failed for ${args.workerId}: ${logErr}`);
        }
        return { ok: false, error: errMsg };
      }
    };

    /**
     * idea-1798: a claude-cross Review was created: queue a Gemini spot-check of its branch for after merge, as an inbox card
     * on the reviewer's lane (server/inbox.mjs addInboxCardsAsync, the primitive behind `vs inbox add`; forced source and
     * meta). The grant comes from before(agent.create): the hook-only CLAUDE_CROSS_LABEL, or this process's claudeCrossSpawns
     * for a label-less spawn. Only a Claude-run agent queues one, once per reviewer id.
     */
    const queueClaudeCrossSpotCheck = async (agent: any, me: AgentSnap | null, labels: Labels): Promise<void> => {
      const id = String(agent?.id ?? "").trim();
      if (!id || claudeCrossQueued.has(id)) return;
      const now0 = Date.now();
      for (const [k, v] of claudeCrossSpawns) if (now0 - v.at >= 120_000) claudeCrossSpawns.delete(k);
      const cwd = String(agent?.cwd ?? (me as any)?.cwd ?? "");
      const key = claudeCrossSpawns.has(id) ? id : `${agent?.title ?? ""}::${cwd}`;
      const raw = String(labels[CLAUDE_CROSS_LABEL] ?? "").trim() || claudeCrossSpawns.get(key)?.text || "";
      const info = parseClaudeCrossLabel(raw);
      if (!info || info.mode === "pair") return;
      claudeCrossSpawns.delete(key);
      // B3: only a reviewer of the label's family (claude for an idea-1798 label) queues one.
      if (reviewFamilyOf(agent?.provider ?? (me as any)?.provider, agent?.model ?? labels["vs.model"] ?? labels.model) !== info.family) return;
      claudeCrossQueued.add(id);
      const where = teamOf(labels, cwd);
      const legacyCross = MODEL_FAMILIES[info.family]?.legacyCrossReview;
      const text = claudeCrossSpotCheckText({ family: info.family, branch: info.branch, tip: info.tip, reviewerId: id, reviewer: info.reviewer, mode: info.mode, writers: info.writers });
      const head = legacyCross ? "review-writer: claude-cross" : `review-writer: cross-line family=${info.family}`;
      const card = { branch: info.branch, tip: info.tip, reviewerId: id, reviewer: info.reviewer, mode: info.mode, writers: info.writers };
      try {
        const add = deps.queueInboxCard ?? ((body: any, scope: any) => addInboxCardsAsync(body, undefined, scope));
        await add(
          { ideas: [text], ...(where?.team ? { teamId: where.team } : {}) },
          {
            ...(where?.team ? { teamId: where.team } : {}),
            ...(where?.lane ? { laneId: where.lane } : {}),
            source: legacyCross ? "claude-cross" : "cross-line",
            meta: legacyCross ? { claudeCross: card } : { crossLine: { family: info.family, ...card } },
          },
        );
        logProfileMetric(labels, cwd, `${head} spot-check queued reviewer=${id} mode=${info.mode} branch=${info.branch} tip=${info.tip || "unknown"}`, [id]);
      } catch (err) {
        log(`${legacyCross ? "claude-cross" : `cross-line family=${info.family}`} spot-check queue failed for ${id}: ${err}`);
        logProfileMetric(labels, cwd, `${head} spot-check NOT queued reviewer=${id} branch=${info.branch} tip=${info.tip || "unknown"}: ${String((err as any)?.message ?? err).slice(0, 160)}`, [id]);
      }
    };

    /**
     * Labels never reach before(agent.create), so a spawn that names its profile only by
     * label (MCP create_agent, `paseo run --label profile=`) is fixed here, after the
     * session exists. Model/mode/thinking are switched; a wrong provider can't be, so the
     * agent is stopped and archived rather than left running on the wrong provider.
     */
    const enforceProfileAfterSpawn = async (agent: any, me: AgentSnap | null, labels: Labels): Promise<"refused" | void> => {
      // A failover spawn: Paseo omitted labels in before(agent.create), so the agent still carries the capped profile label.
      // before() already configured provider/model for the failover profile: relabel instead of refusing it.
      {
        const now0 = Date.now();
        for (const [k, v] of failoverSpawns) if (now0 - v.at >= 120_000) failoverSpawns.delete(k);
        const keyed = (agent.id && failoverSpawns.get(agent.id)) || failoverSpawns.get(`${agent.title ?? ""}::${agent.cwd ?? (me as any)?.cwd ?? ""}`);
        if (keyed) {
          failoverSpawns.delete(agent.id);
          failoverSpawns.delete(`${agent.title ?? ""}::${agent.cwd ?? (me as any)?.cwd ?? ""}`);
          if (String(labels.profile ?? "").trim() !== keyed.profile) {
            labels.profile = keyed.profile;
            await deps.setLabels(agent.id, { profile: keyed.profile }).catch((e) => log(`failover relabel failed for ${agent.id}: ${e}`));
          }
          return;
        }
      }
      const hint = String(labels.profile ?? "").trim();
      if (!hint) return;
      if (isSeatTranscript({ labels })) return; // @Dra M3b fix5 L1: a mock seat keeps the dispatcher's pinned rung (before() skips it too)
      let match = matchStoredProfile(hint, undefined, undefined, undefined, undefined, labels.lane || labels.lead);
      // P5c: a label-only role-name spawn (profile=review, no stored profile of that name) that before(agent.create) never
      // routed (no `tier` stamp, not runner-configured) is held to the role route, as a named profile is. A spawn that
      // before() configured (beforeConfiguredSpawns: env/config-only role spawns carry no `tier` label) is never re-routed
      // here: a cap or quota report that flipped since before() ran must not refuse a correctly routed agent.
      const spawnKey0 = `${agent.title ?? ""}::${agent.cwd ?? (me as any)?.cwd ?? ""}`;
      const configuredAt = (k: string) => {
        const ts = beforeConfiguredSpawns.get(k);
        return ts !== undefined && Date.now() - ts < 30_000;
      };
      const routedByBefore = Boolean((agent.id && configuredAt(agent.id)) || configuredAt(spawnKey0));
      // Consume this spawn's before() entries now, before any early return below: a leftover title::cwd key would let a
      // later label-only spawn with the same title and cwd skip enforcement for up to 30s (configured) / 120s (ladder).
      const nowK = Date.now();
      for (const [k, ts] of beforeConfiguredSpawns) if (nowK - ts >= 30_000) beforeConfiguredSpawns.delete(k);
      for (const [k, ts] of ladderSpawns) if (nowK - ts >= 120_000) ladderSpawns.delete(k);
      const configuredEntry = Boolean((agent.id && beforeConfiguredSpawns.has(agent.id)) || beforeConfiguredSpawns.has(spawnKey0));
      const laddered = Boolean((agent.id && ladderSpawns.has(agent.id)) || ladderSpawns.has(spawnKey0));
      if (agent.id) {
        beforeConfiguredSpawns.delete(agent.id);
        ladderSpawns.delete(agent.id);
      }
      beforeConfiguredSpawns.delete(spawnKey0);
      ladderSpawns.delete(spawnKey0);
      const s: any = me ?? {};
      const actual = {
        provider: s.provider ?? agent.provider ?? s.config?.provider,
        model: s.model ?? agent.model ?? s.config?.model ?? null,
        modeId: s.currentModeId ?? s.modeId ?? agent.currentModeId ?? agent.modeId ?? s.config?.modeId ?? null,
        thinkingOptionId: s.thinkingOptionId ?? agent.thinkingOptionId ?? s.config?.thinkingOptionId ?? null,
      };
      if (!routedByBefore && labels["vs.spawn-configured"] !== "1" && (isReviewRole(hint) || isReviewRole(match?.profile.name ?? ""))) {
        const model = splitProviderModel(actual.provider, actual.model).model;
        // A label-only arrival has no verified caller or authorization grant.
        if (labels[ROUTE_OVERRIDE_LABEL] || labels[PROVIDER_PIN_LABEL] || labels["profile-override"]) {
          const grant = { caller: "unknown", cause: "missing-auth", detail: "label-only Review pin has no verified caller", provider: actual.provider || "", model };
          logProfileMetric(labels, agent.cwd, reviewOverrideMetric(grant, actual.provider, model), [agent.id], grant);
          log(reviewOverrideRefusal(grant.cause, grant.detail).message);
          await (deps.refuseAgent ?? deps.archiveAgent)(agent.id).catch((e) => log(`refuse failed for ${agent.id}: ${e}`));
          return "refused";
        }
        if (reviewModelRequiresTierA(model, labels.stakes)) {
          log(reviewTierARefusal(hint, model).message);
          await (deps.refuseAgent ?? deps.archiveAgent)(agent.id).catch((e) => log(`refuse failed for ${agent.id}: ${e}`));
          return "refused";
        }
      }
      if (!match?.explicit && !routedByBefore && !String(labels.tier ?? "").trim() && labels["vs.spawn-configured"] !== "1") {
        const roles = liveRoles(loadStoredProfiles());
        const found = roleNameHit(hint, roles);
        if (found) {
          // C fu1 L5: the same soft line (+ kind, no-row ranking) as before(agent.create), so a re-route never undoes it.
          const usageNow = currentUsageList();
          const softOpts = { stakes: labels.stakes, kind: labels.kind, role: found.key };
          const hit = roleSpawnProfile(hint, {
            lane: labels.lane || labels.lead,
            stakes: labels.stakes,
            kind: labels.kind,
            uiPhase: isUiPhaseLabel(labels[UI_PHASE_LABEL]),
            ...quotaSnapshot(usageNow, [], softOpts),
            usageList: usageNow,
            roles,
            ...armRouteFor(hint, labels["vs.arm"]),
            override: parseRouteOverride(labels[ROUTE_OVERRIDE_LABEL]), // H1: the caller's provider/model still win here
          });
          if (hit?.profile) match = { profile: hit.profile as StoredProfile, explicit: true };
        }
      }
      if (!match?.explicit) return;
      let profile = match.profile;
      if (isReviewRole(hint) || isReviewRole(profile.name)) {
        const mid = legacyReviewMidRung(profile.provider, profile.model, labels.stakes);
        if (mid) profile = { ...profile, model: mid.model, thinkingOptionId: mid.effort };
      }
      // idea-3109 r15 H3: the Lead Hydrogen guard covers the post-create patch too, so a saved Hydrogen Lead profile never
      // writes gemini-4-hydrogen-* onto a Lead unless the owner pinned it (route override).
      const leadFix = leadHydrogenGuard({
        lead: [labels.role, profile.role, legacyProfileRole(hint)?.role].includes("lead") && !isReviewRole(hint) && !isReviewRole(profile.name),
        model: profile.model,
        // r16 H1: only the hook-stamped owner pin (LEAD_PIN_LABEL), never a request-supplied route override label.
        ownerPins: [labels[LEAD_PIN_LABEL]],
      });
      if (leadFix) profile = { ...profile, model: leadFix.model, thinkingOptionId: leadFix.effort };
      let diffs = profileFieldDiffs(actual, profile);
      // R10: one runner provider, two quota families (antigravity-cli runs Gemini and agy-claude): a family clash is a
      // provider clash (refuse, as for any off-route provider), never a model patch that silently swaps the quota family.
      // Only when the agent's model is known (a blank model is a fill, not a clash).
      if (!diffs.some((d) => d.field === "provider") && actual.provider && actual.model && profile.provider) {
        const callerFam = spawnFamily(String(actual.provider), String(actual.model));
        const profileFam = spawnFamily(String(profile.provider), String(profile.model ?? ""));
        if (callerFam && profileFam && callerFam !== profileFam) {
          diffs = [{ field: "provider", caller: callerFam, profile: profileFam }, ...diffs];
        }
      }
      // The stakes ladder picked this model/effort on purpose (explicit-override pattern, brainstorm.mjs hasCallerOverride).
      if (laddered) diffs = diffs.filter((d) => d.field !== "model" && d.field !== "thinking");
      if (!diffs.length) return;
      const name = agent.title || agent.id;
      const cwd = agent.cwd ?? s.cwd ?? "";
      const refs = agent.id ? [agent.id] : [];
      const fresh = (d: ProfileFieldDiff) => {
        const key = `profile:${agent.title ?? ""}:${d.field}`;
        const ts = recentBeforeMismatches.get(key);
        if (ts && Date.now() - ts < 5000) {
          recentBeforeMismatches.delete(key);
          return false;
        }
        return true;
      };
      if (String(labels["profile-override"] ?? "").trim()) {
        for (const d of diffs.filter((x) => x.caller && fresh(x) && labels["vs.spawn-configured"] !== "1")) {
          logProfileMetric(labels, cwd, profileOverrideMetric(name, profile.name, d, "kept=caller"), refs);
        }
        return;
      }
      const providerDiff = diffs.find((d) => d.field === "provider");
      if (providerDiff) {
        logProfileMetric(labels, cwd, profileOverrideMetric(name, profile.name, providerDiff, "action=refused"), refs);
        log(`refusing ${agent.id}: profile ${profile.name} wants provider ${providerDiff.profile}, agent runs ${providerDiff.caller}`);
        await (deps.refuseAgent ?? deps.archiveAgent)(agent.id).catch((e) => log(`refuse failed for ${agent.id}: ${e}`));
        return "refused";
      }
      const configuredByBefore =
        labels["vs.spawn-configured"] === "1" || // runner spawns: before() ran in the caller's process, so the maps above are empty here
        configuredEntry;
      const isRunning = (s.status ?? agent.status) === "running" || (s.status ?? agent.status) === "initializing";
      if (configuredByBefore || isRunning) {
        return;
      }
      const patch: AgentSettingsPatch = {};
      for (const d of diffs) {
        if (d.field === "model") patch.model = d.profile;
        if (d.field === "mode") patch.modeId = d.profile;
        if (d.field === "thinking") patch.thinkingOptionId = d.profile;
      }
      for (const d of diffs.filter((x) => x.caller && fresh(x))) {
        logProfileMetric(labels, cwd, profileOverrideMetric(name, profile.name, d), refs);
      }
      log(
        `profile override (post-spawn): ${agent.id} ${profile.name} ` +
          diffs.map((d) => `${d.field} ${d.caller || "-"}→${d.profile}`).join(" "),
      );
      if (deps.applyAgentSettings) {
        await deps.applyAgentSettings(agent.id, patch).catch((e) => log(`profile settings fix failed for ${agent.id}: ${e}`));
      }
    };

    /**
     * Normalize a capped-provider source (array of families, `{ providers: [...] }`, or a
     * `{ family: value }` map) into `{ normalizedFamily: value }`. Unknown keys are dropped.
     */
    const normalizeCappedProviders = (raw: any): Record<string, any> => {
      if (Array.isArray(raw)) {
        const out: Record<string, any> = {};
        for (const item of raw) {
          const fam = normalizedCapKey(
            typeof item === "string" ? item : item?.id ?? item?.provider ?? item?.name,
          );
          if (fam) out[fam] = item && typeof item === "object" ? item : { capped: true };
        }
        return out;
      }
      if (raw && typeof raw === "object") {
        if (Array.isArray(raw.providers)) return normalizeCappedProviders(raw.providers);
        if (raw.capped && typeof raw.capped === "object" && !Array.isArray(raw.capped)) {
          return normalizeCappedProviders(raw.capped);
        }
        const out: Record<string, any> = {};
        for (const [k, v] of Object.entries(raw)) {
          const fam = normalizedCapKey(k);
          if (fam) out[fam] = v ?? { capped: true };
        }
        return out;
      }
      return {};
    };

    /**
     * Capped providers keyed by normalized family. Sources, in order: deps.cappedProviders
     * (tests), VIBESQUAD_CAPPED_PROVIDERS_PATH, then ~/.vibesquad/capped-providers.json. An
     * empty map means no provider is capped, so spawns are left alone when nothing declares one.
     */
    const readCappedProviderMap = (): Record<string, any> => {
      // Drop expired caps (past resetsAt; a cap with no reset time never lapses, idea-1073), exactly like provider-failover's readers: a 10-minute upstream cap must lapse here too.
      const live = (m: Record<string, any>): Record<string, any> => dropExpiredCaps(m);
      if (deps.cappedProviders !== undefined && deps.cappedProviders !== null) {
        return live(normalizeCappedProviders(deps.cappedProviders));
      }
      const file = process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH
        ? path.resolve(process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH)
        : path.join(baseDir(), "capped-providers.json");
      if (!fs.existsSync(file)) return {};
      try {
        return live(normalizeCappedProviders(JSON.parse(fs.readFileSync(file, "utf8"))));
      } catch {
        return {};
      }
    };

    /** deps.usageProviders as a list. A source that throws or returns a non-list = [] (no switch: the requested provider runs). */
    const quotaList = (): any[] => {
      try {
        const q = typeof deps.usageProviders === "function" ? deps.usageProviders() : deps.usageProviders;
        return Array.isArray(q) ? q : [];
      } catch (err) {
        log(`usageProviders failed (no quota failover this spawn): ${err}`);
        return [];
      }
    };

    /**
     * The usage list spawn failover judges caps on: deps.usageProviders (quota reports) + every capped family as an
     * `exhausted` entry. Shared by before(agent.create), enforceProfileAfterSpawn and agent.created (P5c).
     */
    const slots = deps.dispatchSlots ?? createDispatchSlots();
    const currentUsageList = (): any[] => {
      // Capped families FIRST: isProviderOverQuota reads the first entry that matches a family, so a quota report for the
      // same provider (antigravity-cli, codex) must not shadow its cap.
      const list: any[] = Object.keys(readCappedProviderMap()).map((family) => ({ id: family, status: "exhausted", usedPct: 100 }));
      list.push(...quotaList());
      return list;
    };

    /**
     * idea-218: the profile a worker digest respawns on (once) after it ended with no verdict. The spawn failover order of the
     * digest profile (counterpart, then its role chain: Pre-check - Flash -> Check - Haiku -> Audit - DSF, then same-role
     * profiles on other providers), skipping every capped / over-quota provider and the provider(s) the failed digest ran on.
     * null when no other provider is available.
     * idea-504 reuses it for a worker that died on an upstream failure (`name` = the worker's profile; `executes` false keeps a
     * plan/read-only pick for a worker that was read-only itself).
     */
    const alternateProfileFor = (name: string, failedProviders: string[], executes = true, work: { stakes?: string; kind?: string } = {}): StoredProfile | null => {
      const failed = new Set(failedProviders.map((p) => normalizeProviderFamily(p)).filter(Boolean));
      const skipped = new Set<string>(); // families with no profile that can run the digest's vs command
      const exhausted = (id: string) => ({ id, status: "exhausted", usedPct: 100 });
      const stored = loadStoredProfiles();
      const capped = Object.keys(readCappedProviderMap());
      const quota = quotaList();
      for (;;) {
        // Failed, skipped and capped families first: isProviderOverQuota reads the first entry that matches a family.
        const usage: any[] = [...[...failed, ...skipped].map(exhausted), ...capped.map(exhausted), ...quota];
        // C fu1 L5: the respawned task's stakes/kind decide the soft line (kind=docs stays interruptible).
        const fo = resolveProfileWithFailover(name, stored, usage, { slots, stakes: work.stakes || undefined, kind: work.kind || undefined });
        const alt = fo.failedOver ? (fo.profile as StoredProfile | null) : null;
        const fam = normalizeProviderFamily(alt?.provider);
        if (!alt?.provider || !fam || failed.has(fam) || skipped.has(fam)) return null;
        // L1: a plan/read-only profile (Audit - DSF) can't execute `vs log done --digest`: use an executing worker profile
        // on the same provider instead (same model first: Audit - DSF -> Mechanical - DSF), else try the next provider.
        const runnable = !executes || digestCanExecute(alt) ? alt : executingDigestProfileOn(fam, alt.model, stored);
        if (runnable && effectiveModelMode(runnable.provider, runnable.model) === "active") return runnable;
        skipped.add(fam);
      }
    };
    /**
     * Authoritative writer-family resolution for Review upstream/quota fallback (mirrors beforeAgentCreate).
     * Fails closed (returns null) when lineage is unknown, invalid, or cannot be verified on Tier A.
     */
    const resolveReviewFallbackWriter = async (
      fromProfile: string,
      stakes: string,
      roles: ReturnType<typeof liveRoles>,
      ctx: { labels?: Labels; cwd?: string; agents?: () => Promise<any[]> },
    ): Promise<{ families: string[]; stakes: string; writersUnresolved: boolean } | null> => {
      const labels = ctx.labels ?? {};
      const cwd = String(ctx.cwd ?? "").trim();
      const loadAgents = ctx.agents ?? (async () => []);
      const uxReview = roleNameHit(fromProfile, roles)?.key === "ux-review";
      let risk: Awaited<ReturnType<typeof inspectReview>> | null = null;
      try {
        risk = await inspectReview(cwd, { ...labels, stakes }, "", { elevateOnPaths: !uxReview });
      } catch {
        return null;
      }
      const effectiveStakes = risk?.stakes || stakes;
      const stamped = parseWriterFamilies(labels[WRITER_FAMILY_LABEL] || "");
      const writerLabels = stamped.length ? { ...labels, [WRITER_FAMILY_LABEL]: [...new Set(stamped)].join("+") } : labels;
      let promise: { families: string[]; branch: string; tip: string; loadPromiseContext?: () => Promise<Record<string, any> | null> } | null = null;
      if (risk?.elevated && risk.tip) {
        try {
          const agents = await loadAgents();
          const evidence = await promiseWriterEvidence(cwd, writerLabels, risk, agents);
          promise = { families: evidence.families, branch: risk.branch, tip: risk.tip, loadPromiseContext: evidence.loadPromiseContext };
        } catch {
          return null;
        }
      }
      let got: Awaited<ReturnType<typeof resolveWriterFamilies>>;
      try {
        got = await resolveWriterFamilies({
          labels: writerLabels,
          cwd,
          agents: loadAgents,
          promise,
          runWorktrees: (list: any[]) => loadRunWorktrees(cwd, list),
          namesBranch: (run: any, names: string[], opts?: { times?: number[] }) => runLogNamesBranch(run?.id, names, opts),
          rangeWriters: (explainedTip: string) => loadRangeWriterFamilies(cwd, writerLabels, risk?.tip, defaultGit, explainedTip),
          evidence: ({ branch, base, runs }: { branch: string; base: string; runs: any[] }) =>
            loadWriterEvidence({ cwd, branch, base, runs }),
          perFamily: true,
        });
      } catch {
        return null;
      }
      const invalidWriter: string[] = [];
      for (const t of [...invalidWriterTokens(labels), ...((got as any).invalid ?? [])]) {
        if (!invalidWriter.includes(t)) invalidWriter.push(t);
      }
      if (invalidWriter.length || !got.families.length) return null;
      const writersUnresolved = normalizeStakes(effectiveStakes).startsWith("tierA")
        ? got.unresolved === true
        : (got as any).crossUnresolved === true;
      return { families: got.families, stakes: effectiveStakes, writersUnresolved };
    };
    /**
     * idea-504: the profile a worker that died upstream on `failedProvider` is re-spawned on. A P5c role-name profile
     * ("Implement", "Work Order": R2 M2) routes through roleSpawnProfile with the failed family, capped and over-quota families
     * as caps (the legacy failover returns null for role names); an old/stored profile name uses the idea-218 failover order.
     * For Review roles, resolves authoritative writer families first and fails closed on unknown/ineligible lineage.
     * null when nothing off the failed family is available.
     */
    const alternateWorkerProfile = async (
      fromProfile: string,
      failedProvider: string,
      stakes: string,
      kind = "",
      ctx: { labels?: Labels; cwd?: string; agents?: () => Promise<any[]> } = {},
    ): Promise<StoredProfile | null> => {
      const stored = loadStoredProfiles();
      const roles = liveRoles(stored);
      const failedFam = normalizeProviderFamily(failedProvider);
      const reviewSpawn = isReviewRole(fromProfile) || isReviewRole(fromProfile, { roles });
      const reviewWriter = reviewSpawn ? await resolveReviewFallbackWriter(fromProfile, stakes, roles, ctx) : null;
      if (reviewSpawn && !reviewWriter) return null;
      const effectiveStakes = reviewWriter?.stakes || stakes;
      const found = roleNameHit(fromProfile, roles);
      if (found) {
        const exhausted = (id: string) => ({ id, status: "exhausted", usedPct: 100 });
        const quota = quotaList();
        const usage: any[] = [...(failedFam ? [exhausted(failedFam)] : []), ...Object.keys(readCappedProviderMap()).map(exhausted), ...quota];
        const softOpts = { stakes: effectiveStakes || undefined, kind: kind || undefined, role: found.key };
        const route = roleSpawnProfile(fromProfile, {
          stakes: effectiveStakes || undefined,
          kind: kind || undefined,
          ...(reviewWriter ? { writerFamilies: reviewWriter.families, writersUnresolved: reviewWriter.writersUnresolved } : {}),
          ...quotaSnapshot(usage, failedFam ? [failedFam] : [], softOpts), slots,
          usageList: usage,
          roles,
        });
        const p = (route?.profile ?? null) as StoredProfile | null;
        // R10: spawn family (agy-claude runs on the antigravity-cli runner, a separate quota from Gemini).
        const fam = spawnFamily(p?.provider, p?.model);
        // An exhausted chain or review writer wait has no alternate for an automatic retry.
        if (route?.route?.capped || (route as any)?.reviewWaits) return null;
        if (reviewWriter && p?.provider && reviewWriter.families.includes(reviewFamilyOf(p.provider, p.model))) return null;
        return p?.provider && fam && fam !== failedFam ? p : null;
      }
      const own = [...stored, ...(DEFAULT_PACK_PROFILES as StoredProfile[])].find((p) => p?.name?.toLowerCase() === fromProfile.toLowerCase());
      const writerExcluded = reviewWriter ? reviewWriter.families.flatMap(routeFamiliesOf) : [];
      const alt = alternateProfileFor(fromProfile, [failedProvider, ...writerExcluded], own ? digestCanExecute(own) : true, { stakes: effectiveStakes, kind });
      if (alt && reviewWriter && reviewWriter.families.includes(reviewFamilyOf(alt.provider, alt.model))) return null;
      return alt;
    };

    // ---- Hook 1: before agent.create ---------------------------------------

    type Dispatch = { lease?: any; settleWaiver?: (id?: string) => void | Promise<void> };
    /** idea-2728: who holds this dispatch lease token. `id`: a live agent; `archived`: an archived one; `unknown`: no roster
     * API or an unreadable roster (Solid859 M1: never read as "not created"). Empty object: the roster has no such agent. */
    const dispatchLeaseHolder = async (token: string): Promise<{ id?: string; archived?: string; unknown?: boolean }> => {
      if (!token || !paseoApi?.agents?.list) return { unknown: true };
      try {
        // Solid867 M2: the runner roster facade (runner-hooks.mjs agents.list) drops archived agents unless
        // filter.includeArchived is set; the archived-holder branch below needs them.
        const res = await paseoApi.agents.list({ includeBackground: true, filter: { includeBackground: true, includeArchived: true } } as any);
        const hits = ((res?.entries ?? []) as any[]).map(e => e?.agent)
          .filter(a => a?.id && a.labels?.["vs.dispatch-lease"] === token);
        const live = hits.find(a => !a.archivedAt);
        if (live) return { id: String(live.id) };
        return hits.length ? { archived: String(hits[0].id) } : {};
      } catch (err) {
        log(`dispatch lease lookup failed: ${err}`);
        return { unknown: true };
      }
    };
    // Solid859 M1: a waiver whose dispatch outcome is uncertain (the runner request went out, no id came back, no live holder
    // found) stays reserved here until agent.created binds it by vs.dispatch-lease. It is never released for reuse while the
    // runner may still create the reviewer; after the slot TTL the entry is dropped and the waiver stays charged.
    const pendingWaivers = new Map<string, (id?: string) => void | Promise<void>>();
    // agent.created can land before the id-less settlement (the agent was made, the POST response was lost): remember it.
    const createdByLease = new Map<string, string>();
    const holdPendingWaiver = (token: string, settle: (id?: string) => void | Promise<void>) => {
      pendingWaivers.set(token, settle);
      const timer = setTimeout(() => { if (pendingWaivers.get(token) === settle) pendingWaivers.delete(token); }, 30 * 60_000);
      (timer as any).unref?.();
    };
    stops.push(
      server.before("agent.create", async (ctx: { request: any; onDispatch?: (settle: (id?: string, opts?: { uncertain?: boolean }) => Promise<void>, token?: string) => void }) => {
        const t0 = Date.now();
        const st = stepTimer() as StepTimer & { team?: string; lane?: string };
        const dispatch: Dispatch = {};
        try {
          const out = await beforeAgentCreate(ctx, st, dispatch);
          const { lease, settleWaiver } = dispatch;
          if (settleWaiver && !ctx.onDispatch) throw new Error("Review waiver requires runner dispatch confirmation");
          // uncertain: the runner request went out but no id came back (POST timeout, lost response), so the runner may
          // still create the agent. Without it, an id-less settlement is a confirmed non-creation (failed before the request).
          if (lease || settleWaiver) ctx.onDispatch?.(async (dispatchedId, { uncertain = false } = {}) => {
            // idea-2728: an "aborted" dispatch (no id: the create call failed or timed out) may still have created the agent.
            // Reconcile by its vs.dispatch-lease label first, so the waiver and slot follow the live agent instead of being
            // released (which let a second waived-stamped reviewer start and queue a second spot-check card).
            const holder = !dispatchedId && lease ? await dispatchLeaseHolder(lease.token) : {};
            const id = dispatchedId || holder.id || (lease && createdByLease.get(lease.token)) || undefined;
            if (id && !dispatchedId) log(`dispatch settlement: aborted dispatch reconciled to ${id} by vs.dispatch-lease`);
            // Solid859 M1/M2: no live holder yet but the runner outcome is uncertain: keep the waiver reserved for a late
            // agent.created bind and keep the slot counted (short grace); never free either for reuse.
            const hold = !id && !holder.archived && uncertain && !!lease;
            if (hold) log(`dispatch settlement: outcome uncertain for lease ${lease.token}${holder.unknown ? " (roster unreadable)" : ""}; waiver and slot stay reserved for a late agent.created`);
            try {
              if (hold) { if (settleWaiver) holdPendingWaiver(lease.token, settleWaiver); }
              else await settleWaiver?.(id || holder.archived);
            }
            catch (err) {
              log(`review-waiver settlement failed for ${id || "aborted dispatch"}: ${err}`);
              throw Object.assign(new Error("Review waiver settlement failed"), { code: "WAIVER_SETTLEMENT_FAILED" });
            }
            finally {
              if (lease) await (id ? slots.bind(lease.token, id) : slots.releasePending(lease.token, { tombstone: hold }))
                .catch(e => log(`dispatch slot settlement failed: ${e}`));
            }
          }, lease?.token);
          return out;
        } catch (err) {
          try { await dispatch.settleWaiver?.(); } catch (e) { log(`waiver release audit failed: ${e}`); }
          // The hook refused before any runner request: confirmed non-creation, release outright.
          if (dispatch.lease) await slots.releasePending(dispatch.lease.token, { tombstone: false }).catch(e => log(`dispatch rollback failed: ${e}`));
          const failure = err as any;
          if (failure?.code === "NO_ELIGIBLE_POOL") {
            const labels = ctx.request.labels ?? ctx.request.config?.labels ?? {};
            const team = labels.team || ctx.request.env?.VS_TEAM;
            const lane = labels.lane || ctx.request.env?.VS_LANE;
            const key = JSON.stringify([team, lane, failure.role]);
            const temporary = Object.values(failure.exclusions).some(isTemporaryExclusion);
            if (team && lane && !temporary) {
              try {
                await slots.noticeOnce(key, () => appendLog(team, {
                  agent: "plugin", lane, type: "blocker",
                  text: `No eligible pool for ${failure.role}. Retry after capacity returns. ${JSON.stringify(failure.exclusions)}`,
                }));
              } catch (e) { log(`quota notice failed: ${e}`); }
            }
          }
          throw err;
        } finally {
          log(`spawn-timing hook=${Date.now() - t0}ms`);
          const text = `hook-timing hook=before.agent.create ${st.summary()}`;
          setImmediate(() => {
            try {
              log(text);
              appendLog(st.team || UNASSIGNED_TEAM_ID, { agent: "plugin", lane: st.lane || "unassigned", type: "metric", text });
            } catch {
              /* timers must never break a spawn */
            }
          });
        }
      }),
    );
    const beforeAgentCreate = async ({ request, reviewCaller }: { request: any; reviewCaller?: () => Promise<any> }, st: StepTimer & { team?: string; lane?: string }, dispatch: Dispatch) => {
        const config: any = request.config ?? {};
        const env = (request as any).env as Record<string, string> | undefined;
        const rawReqLabels = ((request as any).labels ?? config?.labels) as Labels | undefined;
        let callerLane = String(rawReqLabels?.lane || rawReqLabels?.lead || "").trim(); // legacy `lead` label = lane; before identity resolution rewrites it from cwd
        const reqLabels: Labels = { ...(rawReqLabels ?? {}) };
        // @Dra M3b fix5 L1: a mock seat (server/mock-seat.mjs) arrives pinned to the Claude text-only Implement rung. Its
        // `profile: Implement` label must not re-route it (an explicit-profile override swapped its model, and on alternation
        // its provider to one with no text-only mode, so the seat failed). It is no lane member and holds no dispatch slot:
        // pass it through untouched. Fail closed: a seat on any other provider is refused here (the runner refuses it too).
        if (isSeatTranscript({ labels: rawReqLabels })) {
          const seatProvider = String(config?.provider ?? (request as any).provider ?? "").trim();
          if (PROVIDERS[seatProvider]?.textOnlySeat !== true) throw new Error(`a mock seat must run on ${SEAT_PROVIDER ?? "a text-only provider"} (text-only), not "${seatProvider || "(none)"}"`);
          return undefined;
        }
        const rawRole = (reqLabels.role || config?.role || env?.VS_ROLE || "").trim().toLowerCase();
        const title: string = config?.title ?? (request as any).title ?? (request as any).name ?? "";
        const cwd: string = config?.cwd ?? (request as any).cwd ?? "";
        const provider: string = config?.provider ?? (request as any).provider ?? "";
        const initialPrompt = String(
          (request as any).prompt ??
            (request as any).initialPrompt ??
            config?.prompt ??
            config?.initialPrompt ??
            "",
        ).trim();
        const reqAgentId = String((request as any).id ?? config?.id ?? "").trim();
        if (initialPrompt) {
          if (reqAgentId) initialPromptsById.set(reqAgentId, initialPrompt);
          pendingInitialPrompts.push({ id: reqAgentId || undefined, title, cwd, prompt: initialPrompt, at: Date.now() });
          while (pendingInitialPrompts.length > 100) pendingInitialPrompts.shift();
        }
        let changed = false;
        const next: any = { ...config };
        let nextReqLabels: Labels | undefined = rawReqLabels ? { ...rawReqLabels } : undefined;
        let failoverProfileName = "";
        /** idea-3109 r16 H3: the profile a live failover moved off (first hop), recorded on a Lead as vs.failover-from. */
        let failoverOriginName = "";

        const explicitRole =
          rawRole === "lead"
            ? "lead"
            : rawRole === "brainstorm" || rawRole === "buddy"
              ? "brainstorm"
              : rawRole === "worker"
                ? "worker"
                : "";

        // MCP create_agent sends no labels and no env.VS_ROLE: infer the role from the
        // documented title convention (★ … → lead; BRAINSTORM · / <Code> Buddy / RiffBot →
        // brainstorm). Archived/demoted "(old)" titles resolve to no title role.
        const titleRole = /^\s*\(old\)/i.test(title)
          ? ""
          : /^\s*★\s/u.test(title)
            ? "lead"
            : /^\s*(?:brainstorm\s*·|riffbot\b|[a-z0-9_-]{2,8}\s+buddy\b)/i.test(title)
              ? "brainstorm"
              : "";

        // Paseo hands this hook only { config, env }: spawn labels never arrive here, so
        // VibeSquad's own spawn paths also pass env VS_PROFILE. Label-only spawns are
        // corrected in agent.created instead.
        const profileHint = config.profile || reqLabels.profile || env?.VS_PROFILE;
        // idea-3109 r16 H1 / r18 H1: request-supplied Lead routing intent is an owner pin only on the owner path (no agent
        // caller) or from the Squad's Overlord. Resolved once, shared by profile matching, pre-failover pin check and final guard.
        let leadPinTrustedMemo: Promise<boolean> | null = null;
        const leadPinTrustedNow = () => (leadPinTrustedMemo ??= (async () => {
          const c: any = reviewCaller ? await reviewCaller().catch(() => null) : { kind: "owner" };
          return Boolean(c) && (c.kind !== "agent" || c.overlord === true);
        })());
        const leadRequest = (explicitRole || titleRole) === "lead";
        // w22-lead-pin-gate L3: an untrusted Lead request (including title-only or unknown-profile) cannot steer
        // fuzzy role matching with its own config.provider.
        const untrustedLeadRequest = leadRequest && !isReviewRole(String(profileHint ?? "")) && !await leadPinTrustedNow();
        let routeLane = callerLane || env?.VS_LANE || "";
        let profileMatch = matchStoredProfile(profileHint, untrustedLeadRequest ? "" : provider, title, explicitRole || titleRole || "worker", undefined, routeLane);
        let matchedProfile = profileMatch?.profile ?? null;
        /** The saved profile model before failover / stakes rewrites (idea-3109 r14: never an owner pin by itself). */
        const savedProfileModel = migrateProviderModelId(matchedProfile?.provider, savedProfileModelOf(matchedProfile));
        const initialMatchedProvider = splitProviderModel(matchedProfile?.provider, matchedProfile?.model).provider;

        st.mark("match-profile");
        slots.refresh();
        const usageList = currentUsageList();
        const modelCaps = usageList.filter(isModelCapUsage).map((e) => e.id);
        const isModelCapped = (model?: string, pool?: string) =>
          Boolean(model && modelCaps.some((cap) => capBlocksModel(cap, model, pool)));
        let stakesRaw = reqLabels.stakes || env?.VS_STAKES;
        const kindRaw = reqLabels.kind || env?.VS_KIND;
        let softFailoverReason = "";
        // spawn_worker pre-fills model/thinking from the profile and names them in `vs.profile-derived`; those are not caller-explicit.
        const derivedFields = String(reqLabels["vs.profile-derived"] ?? env?.VS_PROFILE_DERIVED ?? "").split(",").map((f) => f.trim());
        const callerSetModel = !derivedFields.includes("model");
        const configuredCallerModel = callerSetModel ? String(config.model ?? "").trim() : "";
        const callerSelection = splitProviderModel(provider, config.model);
        const rawCallerModel = callerSetModel ? migrateProviderModelId(callerSelection.provider, callerSelection.model) : "";
        // idea-3109 r15 H2: a caller model equal to the saved profile's model (raw, or its migrated in-memory copy) is an
        // echo, not an owner pin: it resolves exactly like omitting it.
        const echoesSavedModel = Boolean(rawCallerModel && matchedProfile) && [
          savedProfileModel, migrateProviderModelId(matchedProfile?.provider, matchedProfile?.model ?? ""),
        ].includes(rawCallerModel);
        const ownerCallerModel = echoesSavedModel ? "" : rawCallerModel;
        /** The name the caller asked for, before any failover relabel (the `legacy-name` metric + shadow check key on it). */
        const requestedProfileName = String(profileHint ?? "").trim();

        // P5c (docs/PLAN_PROFILES_ROLE_ONLY.md, idea-77): a hint that names a ROLE ("implement", "review", "work order")
        // and no stored profile routes through resolveRoute: role provider list (capped/over-quota skipped), tier ladder
        // (role default tier x stakes), role mode. It then runs as an explicit profile built from that route, so the cap
        // wins and a caller model is dropped when the family changes (P5a review M3). Old names and aliases never get
        // here (stored/pack match first; capitalised "Lead"/"Brainstorm" are aliases): they keep today's walk below.
        // H1 (idea-974): spawn_worker names the caller's own provider/model in ROUTE_OVERRIDE_LABEL (config alone can't
        // tell them from a filled-in default). A role route takes them as `explicit`: they win, stakes still pick that
        // provider's rung unless a model is given, a cap still hops (roleSpawnProfile). Old names/aliases ignore it.
        // Paseo never hands labels to this hook, so the env twin (VS_ROUTE_OVERRIDE, set next to VS_PROFILE) carries it too.
        const routeOverride = parseRouteOverride(reqLabels[ROUTE_OVERRIDE_LABEL] || env?.[ROUTE_OVERRIDE_ENV]);
        // 12-22 owner ("new leads should be spawning 5.6 not 5.5 opus"): a Lead REQUEST (role=lead, or a ★ title with no role)
        // on the stock Lead - Claude row (pack or saved, Opus 5.5) runs Opus 5.6 while 5.6 is active and advertised, decided here
        // at profile selection so failover / stakes judge the model that launches. Any caller (owner, Overlord, Buddy, Lead
        // handoff) gets the default; only an owner marker (vs.profile-owner) or a TRUSTED pin (route override / caller model,
        // owner or Overlord caller) keeps the saved model. A worker / Buddy request naming the row resolves exactly as before.
        const leadDefaultOn = leadRequest && reqLabels[LEAD_PROFILE_OWNER_LABEL] !== "1" &&
          !((routeOverride?.model || ownerCallerModel) && await leadPinTrustedNow());
        if (leadDefaultOn && matchedProfile) {
          const cur = currentLeadModel(matchedProfile, { caps: modelCaps });
          if (cur && isLeadUpgradeProvider(matchedProfile.provider)) {
            const m = String(matchedProfile.model ?? "");
            matchedProfile = { ...matchedProfile, model: m.includes("/") ? `${m.split("/").slice(0, -1).join("/")}/${cur}` : cur };
          }
        }
        const bareLeadAlias = /^lead$/i.test(requestedProfileName);
        const bareBrainstormAlias = requestedProfileName.toLowerCase() === "brainstorm";
        const leadSpawnBeforeRoleRoute = [explicitRole, titleRole, matchedProfile?.role, legacyProfileRole(requestedProfileName)?.role]
          .includes("lead");
        // idea-3109 r16 H1 / w22-lead-pin-gate M1: only trusted callers (owner or Overlord) may pin any spawn that becomes a Lead.
        const hasCoordinatorOverride = Boolean(routeOverride?.provider || routeOverride?.model) && (
          bareLeadAlias
            ? await leadPinTrustedNow()
            : bareBrainstormAlias && (!leadSpawnBeforeRoleRoute || await leadPinTrustedNow())
        );
        const spawnRoles = requestedProfileName && (!profileMatch?.explicit || hasCoordinatorOverride) ? liveRoles(loadStoredProfiles()) : undefined;
        // idea-3109 r13 H2: Lead / One Chat routes like normal stakes on stakes=mechanical. The cheap tier walk
        // (role-route, stakes ladder, failover cheapOnly) would land on gemini-helium / gemini-4-hydrogen-low or Haiku.
        if (normalizeStakes(stakesRaw) === "mechanical" && (
          explicitRole === "lead" || titleRole === "lead" || matchedProfile?.role === "lead" ||
          legacyProfileRole(requestedProfileName)?.role === "lead" || roleNameHit(requestedProfileName, spawnRoles)?.key === "lead"
        )) stakesRaw = "normal";
        // A config hint cannot hide the Review profile persisted from labels or env.
        const reviewHint = (n?: string) => Boolean(n && (isReviewRole(n) || (spawnRoles && isReviewRole(n, { roles: spawnRoles }))));
        const matchedReview = [requestedProfileName, matchedProfile?.name, matchedProfile?.roleKey].some(reviewHint);
        const reviewSpawn = matchedReview || reviewHint(reqLabels.profile) || reviewHint(env?.VS_PROFILE);
        const keepCaller = Boolean(String(reqLabels["profile-override"] || env?.VS_PROFILE_OVERRIDE || "").trim());
        // A derived field is only a placeholder when a named profile will replace it.
        // Fuzzy matches and profile-override can retain raw config, even with forged derived labels.
        const automatic = matchedReview && !keepCaller && (profileMatch?.explicit || roleNameHit(requestedProfileName, spawnRoles));
        const rawPin = (provider && (!automatic || !derivedFields.includes("provider"))) ||
          configuredCallerModel || rawCallerModel || (!automatic && config.model);
        let pendingWindowModelCheck: {
          requiredModel: string;
          grant: { caller: string; reason: string; auth: string; ref: string; cause: string; detail?: string; grantModel?: string };
          auditLabels: Labels;
          assignedTeam: string;
          assignedLane: string;
        } | null = null;
        let reviewOverrideScope: { team: string; lane: string } | null = null;
        /** idea-3382: the caller's Review pins that reviewOverrideGrant authorized below (only set from that grant). */
        let authorizedReviewPins: string[] = [];
        if (reviewSpawn && (rawPin || keepCaller || reqLabels[ROUTE_OVERRIDE_LABEL] || env?.[ROUTE_OVERRIDE_ENV] ||
            reqLabels[PROVIDER_PIN_LABEL] || env?.[PROVIDER_PIN_ENV])) {
          const caller = await reviewCaller?.().catch(() => null);
          const isAgentCaller = caller?.kind === "agent";
          // idea-2992 L1: ignore stripped legacy `lead` label on the override-auth lane/audit path
          // so scope, audit, and downstream identity resolution match runner-backend/runner (labels.lane ?? env.VS_LANE).
          const overrideLane = String(rawReqLabels?.lane !== undefined ? rawReqLabels.lane : (env?.VS_LANE ?? "")).trim();
          if ("lead" in reqLabels) delete reqLabels.lead;
          callerLane = overrideLane;
          routeLane = overrideLane;
          const requestedScope = teamOf({ ...reqLabels, team: reqLabels.team || env?.VS_TEAM || caller?.team || "", lane: overrideLane }, cwd);
          // H1 (idea-2992): runner/runner.mjs spawnMetaForAgent assigns a non-overlord agent's child to caller.team/caller.lane
          // regardless of labels.lane / env.VS_LANE. Bind both the grant check (standing + caller-bound) and audit to the
          // runner-assigned team/lane.
          const assignedTeam = isAgentCaller
            ? (caller.team ? teamIdOf(caller.team, currentTeams()) : UNASSIGNED_TEAM_ID)
            : (requestedScope?.team || (caller?.team ? teamIdOf(caller.team, currentTeams()) : "") || UNASSIGNED_TEAM_ID);
          const assignedLane = isAgentCaller
            ? (caller.overlord ? (overrideLane || caller.lane || "") : (caller.lane || ""))
            : (requestedScope?.lane || "");
          const auditLabels: Labels = isAgentCaller
            ? { team: assignedTeam, ...(assignedLane ? { lane: assignedLane } : {}) }
            : { ...reqLabels, team: assignedTeam, lane: assignedLane };
          const target = splitProviderModel(routeOverride?.provider || provider, routeOverride?.model || config.model);
          const pinnedModel = splitProviderModel(
            routeOverride?.provider || provider,
            routeOverride?.model || configuredCallerModel || (!automatic ? config.model : ""),
          ).model;
          const grant = await reviewOverrideGrant({
            caller, team: assignedTeam,
            reason: reqLabels[OVERRIDE_REASON] ?? env?.VS_OVERRIDE_REASON,
            ref: reqLabels[OVERRIDE_AUTH_REF] ?? env?.VS_OVERRIDE_AUTH_REF,
            authorizeDecision: (ref: string, id: string) =>
              independentDecision(paseoApi, assignedTeam, assignedLane, ref, id, pinnedModel),
          });
          if (!grant.cause && grant.auth === "decision-window" && grant.grantModel) {
            // H2 (idea-2992): defer audit until routing resolves the final launch model and verify it matches grant.grantModel.
            pendingWindowModelCheck = {
              requiredModel: grant.grantModel,
              grant,
              auditLabels,
              assignedTeam,
              assignedLane,
            };
          } else {
            logProfileMetric(
              { ...auditLabels, team: assignedTeam }, cwd,
              reviewOverrideMetric(grant, target.provider, target.model, assignedLane),
              [grant.caller], { ...grant, ...target },
            );
            if (grant.cause) throw reviewOverrideRefusal(grant.cause, grant.detail);
          }
          if (isAgentCaller) reviewOverrideScope = { team: assignedTeam, lane: assignedLane };
          // idea-3382: reached only when the grant passed (a refused one threw above). A decision-window grant covers its own
          // model only; the final launch model is still checked against it (pendingWindowModelCheck).
          if (!grant.cause) {
            const pins = [routeOverride?.model, configuredCallerModel, rawCallerModel, pinnedModel]
              .map((m) => String(m ?? "").trim()).filter(Boolean);
            authorizedReviewPins = [...new Set(grant.grantModel ? pins.filter((m) => reviewPinCovers([grant.grantModel!], m)) : pins)];
          }
        }
        const blockedPin = [routeOverride?.model, configuredCallerModel, rawCallerModel].find(isRegionGated);
        if (blockedPin) throw spillRefusal(requestedProfileName || "spawn", { [blockedPin]: "region-blocked" }, "region-blocked");
        const unavailableCallerModel = rawCallerModel &&
          availableSpawnModel(callerSelection.provider, rawCallerModel, config.thinkingOptionId) === null;
        let legacySpill: any;
        let legacyFailedOver = false;
        let legacyFailoverAppliesToCaller = false;
        let admittedRouteAppliesToCaller = false;
        /** idea-3109 r6/r7: the caller's explicit model pin that failover judged by explicit eligibility (only `off` blocks). */
        let explicitModelPin = "";
        let admittedModelPin = "";
        let admittedEffortPin = "";
        let roleRoute: {
          refusal?: Error;
          profile: any;
          route: any;
          explicitCapped: boolean;
          override: { provider: string; model: string; hopped: boolean; modelDropped: boolean; refused?: boolean } | null;
        } | null = null;
        const logReviewerIneligible = (family: string | undefined, action: "refused" | "rerouted") =>
          logProfileMetric(reqLabels, cwd, `reviewer-ineligible=${family || "unknown"} action=${action}`, reqAgentId ? [reqAgentId] : []);
        const refuseSpawnRoute = (refusal: Error & { code?: string; writerFamily?: string }): never => {
          if (refusal.code === "NO_ELIGIBLE_REVIEWER") logReviewerIneligible(refusal.writerFamily, "refused");
          throw refusal;
        };
        // Explicit caller models and effort on a direct route retain their pre-hosted-pool behavior.
        const callerEffortRaw = derivedFields.includes("thinking") ? "" : String(config.thinkingOptionId ?? "").trim();
        const pinDirectRoute = <T extends { profile: any; route: any; override: any } | null>(hit: T, name: string, args: Record<string, any>): T => {
          if (!hit || hit.override || !hit.profile || (reviewSpawn && !rawPin)) return hit;
          const callerRoute = spawnFamily(provider, rawCallerModel);
          const hosted = HOSTED_POOLS.find(([id, pool]) =>
            pool.direct === callerRoute && (hit.route?.provider === id || hit.route?.role === "implement"));
          if (!hosted) return hit;
          const [poolId, { direct }] = hosted;
          const rungBase = String(hit.profile?.model ?? "").replace(/-(?:low|medium|high)$/i, "");
          const exModel = Boolean(rawCallerModel) && normalizeProviderFamily(rawCallerModel) === direct && rawCallerModel !== rungBase;
          const exEffort = Boolean(callerEffortRaw) && callerEffortRaw !== String(hit.profile?.thinkingOptionId ?? "");
          if (!exModel && !exEffort) return hit;
          return ((roleSpawnProfile(name, { ...args, prefer: direct, skipHostedPool: poolId }) as T) ?? hit);
        };
        // idea-1517 (@per V1): a Review spawn never routes into its writer's provider family. Writer families = UNION of
        // spawn_worker's stamp (vs.writer-family / VS_WRITER_FAMILY: the caller's explicit writer labels only), any explicit
        // writer label here, and the branch (label or worktree cwd) -> implementer runs in the agent list (archived too).
        // When runs do not explain the range, its credits only exclude families from routing.
        // Security (tierA): the stamp (label or env twin) is caller-reachable on other spawn paths, so it is never trusted
        // alone: it only ADDS families to the branch record, which is always re-read here (resolveWriterFamilies unions).
        // H2 (rn-946125579299): a Review spawn by any route: the requested name (role or old name) OR the profile the hook
        // matched (a title fuzzy-match such as "Review - Sonnet · unit-x" with no profile label/env).
        let reviewWriter: {
          families: string[];
          source: string;
          branch?: string;
          tipBranch?: string;
          scope?: string;
          writerModels?: string[];
          records?: string[][];
          writerModelsKnown?: boolean;
          tips?: Record<string, string>;
          lines?: Record<string, { writerModels: string[]; records: string[][]; writerModelsKnown: boolean }>;
          unresolved?: boolean;
          crossUnresolved?: boolean;
          evidencedFamilies?: string[];
          promiseContext?: Record<string, any>;
          loadPromiseContext?: () => Promise<Record<string, any> | null>;
        } | null = null;
        let writerScopeNote = "";
        const reviewWriterRefusal = (message: string) => Object.assign(
          new Error(message + writerScopeNote),
          { spawnRefused: true, code: "REVIEW_WAITS_WRITER_FAMILY" },
        );
        const resolvePromiseContext = async (writers?: string[] | null) => {
          if (!reviewWriter) return null;
          const count = new Set((writers ?? []).map((w) => String(w ?? "").trim()).filter(Boolean)).size;
          if (count <= 1) return null;
          if (reviewWriter.promiseContext) return reviewWriter.promiseContext;
          if (typeof reviewWriter.loadPromiseContext === "function") {
            reviewWriter.promiseContext = (await reviewWriter.loadPromiseContext().catch(() => null)) ?? undefined;
          }
          return reviewWriter.promiseContext ?? null;
        };
        const refuseTierAReviewModel = (model: string) => {
          throw reviewTierARefusal(requestedProfileName || matchedProfile?.name || "Review", model);
        };
        const tierAWaiverHint = () => {
          if (!needsIndependent || waiver || !risk?.elevated || !risk.tip || !risk.base || !risk.branch) return "";
          if (reqLabels["vs.scheduler-attempt"]) return "";
          const team = String(reqLabels.team ?? "").trim();
          const lane = String(reqLabels.lane ?? "").trim();
          if (!team || !lane) return "";
          if ((env?.VS_TEAM && env.VS_TEAM !== team) || (env?.VS_LANE && env.VS_LANE !== lane)) return "";
          if (env?.VS_PROMISE_REF && reqLabels["vs.promise-ref"] !== undefined && reqLabels["vs.promise-ref"] !== env.VS_PROMISE_REF) return "";
          const uxReviewForHint = requestedProfileName && matchedReview && (!rawRole || rawRole === "worker") &&
            [requestedProfileName, reqLabels.profile, env?.VS_PROFILE].filter(Boolean)
              .every(name => roleNameHit(name, spawnRoles)?.key === "ux-review");
          if (!uxReviewForHint && !isReviewerAgent({ labels: reqLabels, title, profile: requestedProfileName || matchedProfile?.name })) return "";
          if ([reqLabels.branch, reqLabels.unit].some(name => name && String(name).replace(/^origin\//, "") !== risk.branch)) return "";
          for (const key of REVIEW_RANGE_LABEL_KEYS) {
            if (!reqLabels[key]) continue;
            const [, end, ...extra] = String(reqLabels[key]).split("..");
            if (extra.length) return "";
            if (end !== undefined && end !== "HEAD" && end !== risk.branch &&
                !(/^[0-9a-f]{7,64}$/.test(end) && risk.tip.startsWith(end))) return "";
          }
          return formatTierAWaiverHint({ team, lane, branch: risk.branch });
        };
        let waiver: ReturnType<typeof reviewWaivers.active> = null;
        let historyWaiver: ReturnType<typeof reviewWaivers.active> = null;
        let usedWaivedCommits: string[] = [];
        let writerLabelsForWaiver: Record<string, string>[] = [];
        let waived = false;
        let paired = false;
        // idea-2990: UX Review checks UI/UX and cannot attest a code verdict (isReviewerAgent === false).
        // Skip path-risk Tier A elevation only for unambiguous live role-routed UX Review spawns
        // (spawnRoles present and !profileMatch?.explicit — spawnRoles is also loaded for bare
        // Lead/Brainstorm aliases with an override — so explicitly stored profiles that skip role
        // routing and can fall into the legacy fallback are still excluded; with roleNameHit === "ux-review")
        // so post-merge FF-landed tips (where historicalFork has no merge boundary) are not falsely
        // refused as unverifiable Tier A. Explicit Tier A stakes still require a base.
        const uxReviewHints = [requestedProfileName, matchedProfile?.name, matchedProfile?.roleKey, reqLabels.profile, env?.VS_PROFILE].filter(Boolean);
        const uxReviewSpawn = Boolean(
          reviewSpawn &&
          spawnRoles &&
          !profileMatch?.explicit &&
          requestedProfileName &&
          matchedReview &&
          (!rawRole || rawRole === "worker") &&
          uxReviewHints.length > 0 &&
          uxReviewHints.every(name => roleNameHit(name, spawnRoles)?.key === "ux-review") &&
          !isReviewerAgent({ labels: reqLabels, title, profile: requestedProfileName || matchedProfile?.name }),
        );
        const risk = reviewSpawn
          ? await inspectReview(cwd, { ...reqLabels, stakes: stakesRaw }, "", { elevateOnPaths: !uxReviewSpawn })
          : null;
        // idea-3379 (owner rule ny-4313066e): only an effective tierA-security Review waits for an independent family.
        const needsIndependent = Boolean(risk?.requiresIndependent);
        if (risk) {
          stakesRaw = risk.stakes;
          if (risk.metric) {
            // The text is capped at 240 chars. Preserve all paths in refs.
            const paths = [...new Set(risk.matches.map(match => match.path))];
            logProfileMetric(reqLabels, cwd, risk.metric, paths);
          }
        }
        let cachedReviewAgents: Promise<any[]> | null = null;
        const loadAgents = () => (cachedReviewAgents ??= (async () => {
          if (!paseoApi) return [];
          const res = await paseoApi.agents.list({ includeBackground: true, filter: { includeBackground: true, includeArchived: true }, ...(risk?.elevated ? {} : { page: { limit: 500 } }) } as any);
          return ((res?.entries ?? []) as any[]).map(e => e.agent);
        })());
        if (reviewSpawn) {
          const callerModel = splitProviderModel(provider, configuredCallerModel).model;
          const blocked = [routeOverride?.model, configuredCallerModel, callerModel, rawCallerModel]
            .find((model) => reviewModelRequiresTierA(model, stakesRaw) && !reviewPinCovers(authorizedReviewPins, model));
          if (blocked) refuseTierAReviewModel(blocked);
          const stamped = [
            ...parseWriterFamilies(reqLabels[WRITER_FAMILY_LABEL] || ""),
            ...parseWriterFamilies(env?.[WRITER_FAMILY_ENV] || ""),
          ];
          const writerLabels = stamped.length ? { ...reqLabels, [WRITER_FAMILY_LABEL]: [...new Set(stamped)].join("+") } : reqLabels;
          let promise = null;
          if (risk?.elevated && risk.tip) {
            try {
              const agents = await loadAgents();
              // UX Review shares Review routing and waiver consumption, but cannot attest a code verdict.
              // Require consistent role hints so a stray UX label cannot qualify a different profile.
              const uxReview = requestedProfileName && matchedReview && (!rawRole || rawRole === "worker") &&
                [requestedProfileName, reqLabels.profile, env?.VS_PROFILE].filter(Boolean)
                  .every(name => roleNameHit(name, spawnRoles)?.key === "ux-review");
              const codeReviewWaiverEligible = !uxReview && isReviewerAgent({ labels: reqLabels, title, profile: requestedProfileName || matchedProfile?.name });
              const waiverEligible = Boolean(uxReview || codeReviewWaiverEligible);
              let evidence;
              try {
                evidence = await promiseWriterEvidence(cwd, writerLabels, risk, agents);
              } catch (firstErr: any) {
                const missing = Array.isArray(firstErr?.unexplainedCommits) ? firstErr.unexplainedCommits : [];
                const matchedHistory = missing.length && codeReviewWaiverEligible
                  ? await matchHistoryWaiver(reviewWaivers, {
                      reviewCaller, labels: reqLabels, env, cwd, review: risk, commits: missing,
                    })
                  : null;
                if (!matchedHistory) throw firstErr;
                evidence = await promiseWriterEvidence(cwd, writerLabels, risk, agents, cwd, {
                  waivedCommits: matchedHistory.commits,
                  waivedWriters: matchedHistory.writers,
                });
                historyWaiver = matchedHistory;
                usedWaivedCommits = Array.isArray((evidence as any).usedWaivedCommits) ? (evidence as any).usedWaivedCommits : missing;
              }
              writerLabelsForWaiver = evidence.writerLabels;
              if (waiverEligible) {
                waiver = await matchReviewWaiver(reviewWaivers, {
                  reviewCaller, labels: reqLabels, env, cwd, review: risk, writerLabels: writerLabelsForWaiver,
                });
              }
              promise = { families: evidence.families, branch: risk.branch, tip: risk.tip, loadPromiseContext: evidence.loadPromiseContext };
            } catch (error) {
              logReviewerIneligible("unknown", "refused");
              throw error;
            }
          }
          const got = await resolveWriterFamilies({
            labels: writerLabels, cwd, agents: loadAgents, promise,
            // idea-2840: runs match by their worktree's git branch too (worktree w2-2-a committed to onechat-w2-2-a).
            runWorktrees: (list: any[]) => loadRunWorktrees(cwd, list),
            namesBranch: (run: any, names: string[], opts?: { times?: number[] }) => runLogNamesBranch(run?.id, names, opts),
            rangeWriters: (explainedTip: string) => loadRangeWriterFamilies(cwd, writerLabels, risk?.tip, defaultGit, explainedTip),
            // idea-1782/1785: only runs that wrote the branch (or the reviewed range: a review-base / review-range label)
            // count, judged from git commits + the runner's own logs; unreadable evidence = every run on the branch counts.
            evidence: ({ branch, base, runs }: { branch: string; base: string; runs: any[] }) =>
              loadWriterEvidence({ cwd, branch, base, runs }),
            // B3: per-family writer lines (the cross-line review of any family) + whether a writer run's family is unknown.
            perFamily: true,
          });
          reviewWriter = {
            families: got.families,
            source: got.source,
            branch: got.branch,
            tipBranch: got.tipBranch,
            scope: got.scope,
            writerModels: got.writerModels ?? [],
            records: got.records ?? [],
            writerModelsKnown: got.writerModelsKnown === true,
            tips: got.tips ?? {},
            lines: got.lines ?? {},
            unresolved: got.unresolved === true,
            crossUnresolved: (got as any).crossUnresolved === true,
            evidencedFamilies: Array.isArray((got as any).evidencedFamilies) ? (got as any).evidencedFamilies : [],
            ...(got.promiseContext ? { promiseContext: got.promiseContext } : {}),
            ...(typeof got.loadPromiseContext === "function" ? { loadPromiseContext: got.loadPromiseContext } : {}),
          };
          if (got.rangeFailures?.length) {
            for (const rf of got.rangeFailures) {
              logProfileMetric(reqLabels, cwd, `review-writer-scope: range-failed branch=${rf.branch} reason=${rf.reason}`, []);
            }
            const failures = got.rangeFailures.map(({ branch, reason }) => reason === "base-at-tip"
              ? `Branch ${JSON.stringify(branch)} sits at the review base with no commits in the requested range (${reason}).`
              : `Branch ${JSON.stringify(branch)} could not use the requested review range (${reason}).`);
            const workaround = got.rangeFailures.some(({ reason }) => reason === "base-at-tip")
              ? " Fast-forward it to the review tip if it should track that tip, or label the Review with the real branch and launch it from outside the stale worktree folder."
              : "";
            writerScopeNote = `\nWriter scope fallback: ${failures.join(" ")}${workaround}`;
          }
          if (got.scope && (!got.rangeFailures?.length || got.scope.split("+").some((s) => s !== "range-failed"))) {
            logProfileMetric(reqLabels, cwd, `review-writer-scope: ${got.scope} branch=${got.branch} writer=${got.families.join("+") || "unknown"}`, []);
          }
          // r2 (rn-919b2d98d937 H2, U4 fail closed): an explicit writer token naming no known family ("mistral", "", the
          // unknown half of "claude+mistral"), in any writer label, the vs.writer-family stamp or its env twin, refuses the
          // spawn HERE, before the role route, the legacy old-name path and the final invariant: parseWriterFamilies would
          // drop it and route the Review as if that writer were not there. Legacy spellings ("claude-cross", "opencode",
          // model ids) are valid tokens (reviewFamilyOf reads them), so they keep routing.
          const invalidWriter: string[] = [];
          for (const t of [...invalidWriterTokens(reqLabels), ...invalidWriterTokensOf(env?.[WRITER_FAMILY_ENV]), ...((got as any).invalid ?? [])]) {
            if (!invalidWriter.includes(t)) invalidWriter.push(t);
          }
          // Empty exclusions would leave the whole chain open, including legacy profiles and pins.
          if (invalidWriter.length || !got.families.length) {
            const name = requestedProfileName || matchedProfile?.name || "Review";
            const text = invalidWriter.length ? formatInvalidWriterRefusal(got.families, invalidWriter)
              : "writer family unknown. Relabel the writer run with the reviewed branch or unit, or supply reviewRange=base..tip with author credits.";
            logProfileMetric(reqLabels, cwd, `review-writer: refused ${name} writer-family-unknown invalid=${invalidWriter.map((t) => t || "?").join("+")} writer=${got.families.join("+") || "unknown"} source=${got.source}`, []);
            throw reviewWriterRefusal(`refused ${name} spawn: ${text}`);
          }
        }
        // idea-1798 claude-cross: a Claude reviewer on a Claude-written scope only on a model line no Claude writer used, and
        // only while gemini and opencode are both hard-capped (the same cappedFamilies the role route judges). Every Review
        // path (role route, old-name failover, the final invariant below) asks this one test with the model it would run.
        // idea-2217: same test, now also true for a binding self-review (mode=self) when no Claude line is free of the writers
        // or the writer models are unknown; caps still need gemini AND opencode positively capped (unreadable = uncapped).
        // rn-db2035b45de2: free lines judge by the records (labels only narrow) and the stakes (tierA never lands on Haiku).
        // rn-3a89ae2c810d M1: each looked-up branch's record on its own (records, never pooled): a recorded line self-reviews
        // only when every record showing it covers the review lines; disagreeing records wait (ambiguous-scope).
        // B3: the same test for ANY writer family (crossLineVerdict, family = the reviewer's): that family's own lines, once
        // every other review-chain family is capped; a writer run of unknown family (unresolved) refuses every grant.
        // Claude reads the top-level writer fields (resolveWriterFamilies: equal to lines.claude), as before.
        const reviewQuotaOpts = { role: "review" };
        // idea-3379/3369: "every independent family is capped" is judged for the spawn's own review role (UX Review has no
        // grok-sub or opencode-go rung) on the live ladder and routing modes, exactly like the role route.
        const crossRoleHit = requestedProfileName ? roleNameHit(requestedProfileName, spawnRoles ?? undefined) : null;
        const crossRole = crossRoleHit && isReviewRole(crossRoleHit.key) ? crossRoleHit.key : "review";
        const crossChain = ((crossRoleHit && crossRoleHit.key === crossRole ? crossRoleHit.role.providers : null) ?? [])
          .map((p: string) => routeProviderFamily(p)).filter(Boolean);
        const crossQuota = reviewWriter ? quotaSnapshot(usageList, [provider], { role: crossRole, stakes: stakesRaw }) : null;
        const crossCaps = reviewWriter ? cappedFamilies(usageList, [provider], { role: crossRole }) : [];
        const crossWriterRoute = new Set((reviewWriter?.families ?? []).flatMap(routeFamiliesOf));
        const reviewAvailability = reviewWriter ? reviewRouteAvailability(stakesRaw, undefined, crossRole) : undefined;
        const crossDisabled = reviewAvailability?.unavailable ?? new Set<string>();
        const crossScope = reviewWriter
          ? { role: crossRole, ...(crossChain.length ? { chain: crossChain } : {}), ladder: loadTierLadder(), routingModes: reviewAvailability?.routingModes }
          : {};
        const crossReservedNow = (stakes = stakesRaw): { reservedOn: string[]; reservedReasons: Record<string, string> } => {
          const reservedOn: string[] = [];
          const reservedReasons: Record<string, string> = {};
          if (!reviewWriter || !slots) return { reservedOn, reservedReasons };
          slots.refresh?.();
          const pools = crossChain.length ? crossChain : Object.keys(crossQuota?.quota ?? {});
          for (const p of pools) {
            if (crossWriterRoute.has(p) || crossCaps.includes(p) || crossDisabled.has(p)) continue;
            const q = (crossQuota?.quota as Record<string, any> | undefined)?.[p] ?? poolQuota(p, usageList, { ignoreDiskCaps: true, role: crossRole, stakes });
            const known = Number.isFinite(q.usedPct);
            const slot = slots.state(p, crossRole, known && !q.overQuota);
            const count = slot?.count ?? 0;
            const noHeadroom = known && (!Number.isFinite(q.hard) || q.usedPct + count >= q.hard);
            const reason = slot?.blocked || (noHeadroom ? "reserved" : "");
            if (isTemporaryExclusion(reason)) {
              reservedOn.push(p);
              reservedReasons[p] = reason;
            }
          }
          return { reservedOn, reservedReasons };
        };
        // Only quota waits have binding windows. Never look up a reset for a dispatch reservation.
        const reviewCapInfo = (waitingOn: string[]) => {
          const capMap = readCappedProviderMap();
          const resets: Record<string, string> = {};
          const details: Record<string, string> = {};
          for (const f of waitingOn) {
            resets[f] = familyResetIso(f, { usageList, capMap, ...reviewQuotaOpts });
            details[f] = familyCapDetail(f, { usageList, capMap, ...reviewQuotaOpts });
          }
          return { resets, details };
        };
        const reviewWaitMetric = ({ waitingOn = [], reservedOn = [] }: { waitingOn?: string[], reservedOn?: string[] }) =>
          `waiting-on=${waitingOn.join("+") || "none"}${reservedOn.length ? ` reserved-on=${reservedOn.join("+")}` : ""}`;
        const crossData = (family: string) =>
          MODEL_FAMILIES[family]?.legacyCrossReview
            ? { writerModels: reviewWriter?.writerModels ?? [], records: reviewWriter?.records ?? [], writerModelsKnown: reviewWriter?.writerModelsKnown === true }
            : (reviewWriter?.lines?.[family] ?? { writerModels: [], records: [], writerModelsKnown: false });
        // idea-3427: Tier A keeps the strict flag; below it a credit-corroborated scope may take the same-family line.
        const crossUnresolvedNow = () => normalizeStakes(stakesRaw).startsWith("tierA")
          ? reviewWriter?.unresolved === true : reviewWriter?.crossUnresolved === true;
        const crossJudge = (family: string, model: string, stakes = stakesRaw, { allowReserved = false } = {}) => {
          const d = crossData(family);
          const reserved = allowReserved && reservedPeerCountsAsUnavailable(stakes)
            ? crossReservedNow(stakes).reservedOn
            : [];
          return crossLineVerdict({
            family, waived: Boolean(waiver),
            writers: reviewWriter!.families,
            writersUnresolved: crossUnresolvedNow(),
            writerModels: d.writerModels,
            records: d.records,
            writerModelsKnown: d.writerModelsKnown,
            caps: crossCaps,
            disabled: crossDisabled,
            reserved,
            ...crossScope,
            stakes,
            reviewerModel: model,
            pinAuthorized: reviewPinCovers(authorizedReviewPins, model),
          });
        };
        /** roleSpawnProfile `crossLines`: { [family]: { models, records, modelsKnown } } for every writer family. */
        const crossLinesArg = () => {
          if (!reviewWriter) return null;
          if (needsIndependent) return waiver
            ? Object.fromEntries(reviewWriter.families.map(f => [f, { waived: true }])) : null;
          const out: Record<string, { models: string[]; records: string[][]; modelsKnown: boolean }> = {};
          for (const f of new Set([DEFAULT_REVIEW_FAMILY, ...Object.keys(reviewWriter.lines ?? {})])) {
            if (f === undefined) continue;
            const d = crossData(f);
            out[f] = { models: d.writerModels, records: d.records, modelsKnown: d.writerModelsKnown };
          }
          return out;
        };
        const crossOk = (family: string, model: string, opts?: { allowReserved?: boolean }) =>
          (!needsIndependent || Boolean(waiver)) && Boolean(reviewWriter) && Boolean(family) && crossJudge(family, model, stakesRaw, opts).ok;
        // Only evidenced writers (never caller-supplied labels) can establish pair eligibility.
        const pairAllowedNow = (stakes = stakesRaw) => {
          if (needsIndependent || !reviewWriter || reviewWriter.unresolved === true) return false;
          if (REVIEW_RANGE_LABEL_KEYS.some((k) => Boolean(reqLabels[k]))) return false;
          const evidenced = pairReviewWriters(reviewWriter.evidencedFamilies, { stakes, writersUnresolved: false });
          if (!evidenced) return false;
          return reviewWriter.families.length === evidenced.length && reviewWriter.families.every((f) => evidenced.includes(f));
        };
        const pairJudge = (family: string, model: string, stakes = stakesRaw) =>
          pairAllowedNow(stakes)
            ? pairReviewVerdict({
                family,
                reviewerModel: model,
                writers: reviewWriter!.evidencedFamilies,
                writersUnresolved: reviewWriter!.unresolved === true,
                stakes,
              })
            : { ok: false, reason: "pair-ineligible", reviewer: "", mode: "" as const, family };
        const pairOk = (family: string, model: string, stakes = stakesRaw) => pairJudge(family, model, stakes).ok;
        /** idea-2217: why a `family` reviewer model is refused (names the free lines for a pinned writer line); "" otherwise. */
        const crossWhy = (family: string, model: string) =>
          Boolean(family) && reviewWriter?.families.includes(family) && reviewFamilyOf(crossLineProviderOf(family), model) === family
            ? crossJudge(family, model).reason
            : "";
        // The writer can rely on pending review capacity, never spend the grant
        // or receive a reviewer stamp. Only the live host can supply this match.
        const writerWaiver = !reviewSpawn && reviewWaivers.hasPending() &&
          (isWriterRole(requestedProfileName || matchedProfile?.name, { roles: spawnRoles }) ||
            REVIEWABLE_ROLES.has(roleNameHit(requestedProfileName, spawnRoles)?.key ?? ""))
          ? await matchReviewWaiver(reviewWaivers, { reviewCaller, labels: reqLabels, env, cwd, review: null }) : null;
        if (spawnRoles) {
          const roles = spawnRoles;
          const leadGuardEarly = (leadSpawnBeforeRoleRoute || bareLeadAlias) && !reviewSpawn;
          const effectiveRoleOverride = leadGuardEarly && !await leadPinTrustedNow() ? null : routeOverride;
          const found = roleNameHit(requestedProfileName, roles, { override: effectiveRoleOverride });
          if (found) {
            const leadGuardHere = (leadGuardEarly || found.key === "lead") && !reviewSpawn;
            const leadRolePinAllowed = !leadGuardHere || await leadPinTrustedNow();
            const args = {
              lane: routeLane,
              writerFamilies: reviewWriter?.families ?? [],
              crossLines: crossLinesArg(),
              allowSameFamily: Boolean(writerWaiver),
              allowPair: pairAllowedNow(stakesRaw),
              writersUnresolved: crossUnresolvedNow(),
              stakes: stakesRaw,
              kind: kindRaw,
              uiPhase: isUiPhaseLabel(reqLabels[UI_PHASE_LABEL]),
              ...quotaSnapshot(usageList, [provider], { stakes: stakesRaw, kind: kindRaw, role: found.key }),
              usageList,
              slots, modality: config.modality ?? reqLabels.modality,
              roles,
              explicitModel: leadRolePinAllowed ? rawCallerModel : "",
              authorizedReviewPins,
              callerModel: leadRolePinAllowed && rawCallerModel && !unavailableCallerModel && !isForeignModel(callerSelection.provider, rawCallerModel)
                ? { provider: callerSelection.provider, model: rawCallerModel, effort: callerEffortRaw }
                : undefined,
              override: leadRolePinAllowed
                ? (routeOverride ?? (unavailableCallerModel ? { provider: callerSelection.provider, model: rawCallerModel } : null))
                : null,
              // R1: an R0 implementer arm pick (spawn_worker stamps vs.arm) routes the role onto that arm's provider first.
              ...armRouteFor(requestedProfileName, reqLabels["vs.arm"]),
            };
            const rawRoleRoute = roleSpawnProfile(requestedProfileName, args);
            roleRoute = leadRolePinAllowed ? pinDirectRoute(rawRoleRoute, requestedProfileName, args) : rawRoleRoute;
            const waits = (roleRoute as any)?.reviewWaits;
            if (waits) {
              if (needsIndependent) for (const family of waits.writer) logReviewerIneligible(family, "refused");
              if (waits.kind === "tierA-only") refuseTierAReviewModel(waits.pinned);
              const promiseContext = await resolvePromiseContext(waits.writer);
              const text = formatReviewWaits({
                ...waits, ...reviewCapInfo(waits.waitingOn ?? []),
                independent: needsIndependent, family: waits.crossFamily || DEFAULT_REVIEW_FAMILY,
                promiseContext,
              });
              const promiseTag = reviewWriter?.scope === "promise" ? " scope=promise" : "";
              logProfileMetric(reqLabels, cwd, `review-writer: refused ${requestedProfileName} writer=${waits.writer.join("+")} source=${reviewWriter?.source ?? "?"}${promiseTag} ${waits.kind === "pinned" ? `pinned=${waits.pinned}` : reviewWaitMetric(waits)}`, []);
              for (const pm of formatPromiseScopeMetrics(promiseContext, waits.writer)) {
                logProfileMetric(reqLabels, cwd, pm.text, pm.refs);
              }
              const waiverHint = waits.kind !== "unknown" && Array.isArray(waits.writer) && waits.writer.length > 0 ? tierAWaiverHint() : "";
              throw reviewWriterRefusal(`refused ${requestedProfileName} spawn: ${text}${waiverHint ? `\n${waiverHint}` : ""}`);
            }
            if (roleRoute?.override?.refused) {
              const fam = roleRoute.route?.provider || routeOverride?.provider || routeOverride?.model || "unknown";
              if (roleRoute.refusal) refuseSpawnRoute(roleRoute.refusal);
              if (roleRoute.route?.reason === "provider-disabled") {
                throw routingModeRefusal(requestedProfileName, fam, roleRoute.route.reason);
              }
              // idea-1660: say why (quota window vs manual cap vs cli cap), not just "hard-capped".
              const capQ = isProviderOverQuota(fam, usageList, QUOTA_FAILOVER_THRESHOLD, { stakes: stakesRaw, kind: kindRaw, role: requestedProfileName, explicitPick: !reqLabels.schedule, useDiskCaps: true, cappedProviders: readCappedProviderMap() });
              const capWhy = capQ.overQuota && capQ.reason ? `${capQ.reason}${(capQ as any).capDetail ? ` (${(capQ as any).capDetail})` : ""}; ` : "";
              throw Object.assign(
                new Error(`refused ${requestedProfileName} spawn: pinned provider "${fam}" is hard-capped (${capWhy}review pins never failover across provider families; wait for ${fam} quota or unpin)`),
                { spawnRefused: true, code: "PINNED_REVIEW_CAPPED" },
              );
            }
          }
        }
        // A2 (idea-986): an old name that pins DeepSeek (Work Order - DSP, Mechanical - DSF, alias Coder) runs as a role
        // spawn of Implement at stakes=mechanical (tierA stakes kept) while opencode is capped in the `vs cap` map: no
        // pinned model, the cheap walk (Flash, Haiku, DeepSeek last). Uncapped = today's walk. The metric keeps
        // `legacy-name` (legacyRerouted) so R5's old-name count still sees it.
        let legacyRerouted = false;
        if (!roleRoute && requestedProfileName && profileMatch?.explicit && matchedProfile) {
          const reroute = legacyDeepSeekReroute(requestedProfileName, {
            capped: readCappedProviderMap(),
            profile: matchedProfile,
            stakes: stakesRaw,
          });
          if (reroute) {
            const args = {
              stakes: reroute.stakes,
              allowSameFamily: Boolean(writerWaiver),
              kind: kindRaw,
              ...quotaSnapshot(usageList, [provider], { stakes: reroute.stakes, kind: kindRaw, role: reroute.role }),
              usageList,
              slots, modality: config.modality ?? reqLabels.modality,
              roles: liveRoles(loadStoredProfiles()),
              explicitModel: rawCallerModel,
            };
            roleRoute = pinDirectRoute(roleSpawnProfile(reroute.role, args), reroute.role, args);
            if (roleRoute && !roleRoute.refusal) {
              legacyRerouted = true;
              // As a failover relabel: a label-less spawn still carries the old name at agent.created, so
              // enforceProfileAfterSpawn relabels it to the role instead of refusing the off-profile provider.
              const at = Date.now();
              const label = String(roleRoute.profile.name);
              failoverSpawns.set(`${title}::${cwd}`, { profile: label, at });
              if (reqAgentId) failoverSpawns.set(reqAgentId, { profile: label, at });
              log(`legacy-deepseek-reroute: ${requestedProfileName} -> ${roleRoute.profile.name} stakes=${reroute.stakes} provider=${roleRoute.route.provider} (opencode capped)`);
            }
          }
        }
        const applyRoleRoute = (hit: NonNullable<typeof roleRoute>) => {
          matchedProfile = hit.profile as StoredProfile;
          profileMatch = { profile: matchedProfile, explicit: true };
          // Role-name spawns carry profile=<Role> (old names keep their old name during the window).
          const roleName = String(hit.profile.name);
          if (nextReqLabels?.profile) nextReqLabels.profile = roleName;
          if (config?.labels?.profile && config.labels.profile !== roleName) {
            next.labels = { ...(next.labels ?? config.labels), profile: roleName };
            changed = true;
          }
          // Every carrier says the role, also when the role came by config.profile / env VS_PROFILE only (as failover relabels).
          reqLabels.profile = roleName;
        };
        if (roleRoute?.refusal) refuseSpawnRoute(roleRoute.refusal);
        if (roleRoute) {
          for (const family of roleRoute.route?.reviewerIneligibleFamilies ?? []) {
            logReviewerIneligible(family, "rerouted");
          }
          applyRoleRoute(roleRoute);
        }

        /** idea-1517 M3: an old review name whose own (non-writer) family is hard-capped with no non-writer family left. */
        let legacyReviewHardCapped = "";
        let legacyReviewReserved = false;
        // Remember whether the caller explicitly named the profile BEFORE any failover, so a
        // fuzzy (role/title/cwd) match can never be promoted to an explicit match and silently
        // overwrite the caller's provider/model. An explicit profile owns the provider choice;
        // a fuzzy match only infers a default and must not clobber the caller's selection.
        const wasExplicit = Boolean(profileMatch?.explicit);
        // idea-3382: an old review name (e.g. `UX Reviewer - Opus`) keeps its own model on a route override (r10b M1, the H1
        // override test), except the case 3382 lifts: an Opus/Fable pin below tierA that the hook's own reviewOverrideGrant
        // authorized. It launches as pinned (provider + model) and, like a provider pin, never fails over or lowers to the
        // mid rung, so the attested model is the pin. Unauthorized pins were refused above; tierA and other models: unchanged.
        const legacyReviewOverride = !roleRoute && wasExplicit && reviewSpawn && matchedProfile && isReviewRole(matchedProfile.name) &&
          routeOverride?.model && reviewModelRequiresTierA(routeOverride.model, stakesRaw) &&
          reviewPinCovers(authorizedReviewPins, routeOverride.model)
          ? splitProviderModel(routeOverride.provider || matchedProfile.provider, routeOverride.model) : null;
        if (legacyReviewOverride?.provider && legacyReviewOverride.model && matchedProfile) {
          matchedProfile = {
            ...matchedProfile,
            provider: legacyReviewOverride.provider,
            model: migrateProviderModelId(legacyReviewOverride.provider, legacyReviewOverride.model),
          };
          // Judged by explicit eligibility (manual-only admitted, off refused) in failover and at the final mode check.
          explicitModelPin = matchedProfile.model;
        }
        const legacyReviewPinned = !roleRoute && wasExplicit && isReviewRole(matchedProfile?.name) &&
          (Boolean(reqLabels[PROVIDER_PIN_LABEL] || env?.[PROVIDER_PIN_ENV]) || Boolean(legacyReviewOverride));

        // Auto-failover: when the matched profile's provider is over quota or capped, switch
        // to its healthy counterpart before the session is created. No data still
        // requires admission against the shared unknown-quota canary.
        // Role routes already walked their provider list in resolveRoute.
        if (!roleRoute && matchedProfile) {
          // Only fail over a fuzzy match when the caller is actually on the matched profile's
          // provider (or left the provider blank). A role/title/cwd inference that picked a
          // default profile must never drag the caller onto another provider, e.g. a fuzzy
          // "Lead - Claude" match failing over to Gemini and overwriting a caller-chosen
          // `codex`/`opencode` provider+model. Explicit profiles always fail over.
          const callerPm = splitProviderModel(config.provider, config.model);
          const matchedPm = splitProviderModel(matchedProfile.provider, matchedProfile.model);
          const fuzzyOnCallerProvider = !callerPm.provider || callerPm.provider === matchedPm.provider;
          const callerOnMatchedFamily =
            (!callerPm.provider || callerPm.provider === matchedPm.provider) &&
            (!callerPm.model || (
              !isForeignModel(matchedPm.provider, callerPm.model) &&
              spawnFamily(callerPm.provider || matchedPm.provider, callerPm.model) === spawnFamily(matchedPm.provider, matchedPm.model)
            ));
          // idea-3109 r10b M1: caller model pins on a named profile apply to Lead profiles only; any other named
          // profile (e.g. Worker - Opus) keeps the profile's own model and the field=model override audit.
          // idea-3109 r18 H1: a staged picker choice (vs.route-override from the handoff drawer) is the owner's Lead pin even
          // when it equals the saved model; admit it here (owner / Overlord caller only, as the final guard) so failover
          // judges it by explicit eligibility (manual-only allowed, off refused) instead of dropping it for another family.
          const overridePm = routeOverride?.model ? splitProviderModel(routeOverride.provider || callerPm.provider, routeOverride.model) : null;
          const trustedLeadPin = matchedProfile.role === "lead" && !reviewSpawn && await leadPinTrustedNow();
          const overrideOnMatched = trustedLeadPin && overridePm?.model &&
            (!overridePm.provider || overridePm.provider === matchedPm.provider)
            ? migrateProviderModelId(matchedPm.provider, overridePm.model) : "";
          const leadPinModel = trustedLeadPin ? (ownerCallerModel || overrideOnMatched) : "";
          const callerModelOnMatched = matchedProfile.role === "lead" && leadPinModel && (fuzzyOnCallerProvider || overrideOnMatched) &&
            spawnFamily(matchedProfile.provider, leadPinModel) === spawnFamily(matchedProfile.provider, matchedProfile.model) &&
            !isForeignModel(matchedProfile.provider, leadPinModel) ? leadPinModel : "";
          // idea-3109 r7/r8 M1: an explicit pin on an `off` model is refused before catalog availability and before
          // failover, never swapped to another family even when the catalog omits that model.
          if (callerModelOnMatched && !legacyReviewPinned && (wasExplicit || fuzzyOnCallerProvider)) {
            const pinMode = effectiveModelMode(matchedProfile.provider, callerModelOnMatched);
            if (pinMode === "off") {
              const pinPool = spawnFamily(matchedProfile.provider, callerModelOnMatched);
              const reason = effectiveProviderMode(pinPool) === "off" ? "provider-disabled" : "model-disabled";
              throw routingModeRefusal(requestedProfileName || matchedProfile.name, `${pinPool}/${callerModelOnMatched}`, reason, "off");
            }
          }
          const explicitEffortOnMatched =
            matchedProfile.role === "lead" &&
            !reviewSpawn &&
            trustedLeadPin &&
            !derivedFields.includes("thinking") &&
            (fuzzyOnCallerProvider || Boolean(overrideOnMatched))
              ? String(config.thinkingOptionId ?? "").trim()
              : "";
          // Pass a caller's explicit model and effort to failover availability whenever the hook will honor them over the
          // profile or stakes ladder (tiered stakes or profile-override), so admission validates the caller's actual
          // model+effort pair together (e.g. Carbon/low on Art Director - Gemini or Brainstorm - Gemini, or Tier A
          // Review - Gemini with explicit medium). Keep admittedModelPin/admittedEffortPin scoped to leads below.
          const callerOverrideKept =
            (normalizeStakes(stakesRaw) !== "normal" || keepCaller) &&
            fuzzyOnCallerProvider &&
            (matchedProfile.role !== "lead" || reviewSpawn || trustedLeadPin);
          const callerModelKept =
            callerOverrideKept &&
            (matchedProfile.role !== "lead" || reviewSpawn) &&
            Boolean(ownerCallerModel) &&
            spawnFamily(matchedProfile.provider, ownerCallerModel) === spawnFamily(matchedProfile.provider, matchedProfile.model) &&
            !isForeignModel(matchedProfile.provider, ownerCallerModel) &&
            !isModelCapped(ownerCallerModel, spawnFamily(matchedProfile.provider, ownerCallerModel))
              ? ownerCallerModel
              : "";
          const callerEffortKept =
            callerOverrideKept && !derivedFields.includes("thinking")
              ? String(config.thinkingOptionId ?? "").trim()
              : "";
          const failoverExplicitEffort = explicitEffortOnMatched || callerEffortKept;
          const callerNonNeonEffort = callerModelOnMatched
            ? nonNeonLeadPinEffort(matchedPm.provider, callerModelOnMatched, {
                role: matchedProfile.role,
                review: reviewSpawn,
                profileEffort: matchedProfile.thinkingOptionId,
              })
            : undefined;
          const pinCheckEffort = explicitEffortOnMatched || callerNonNeonEffort || config.thinkingOptionId;
          // idea-3109 r6 M1 + idea-3161 H1: an explicit, available, non-model-capped pin on the matched profile's own
          // provider is judged by explicit eligibility, so the automatic stakes-ladder rung cannot fail it over to
          // another family. A model-capped pin is dropped so failover / stakes routing hops to an uncapped model.
          if (callerModelOnMatched && !isModelCapped(callerModelOnMatched, spawnFamily(matchedPm.provider, callerModelOnMatched)) &&
            availableSpawnModel(matchedPm.provider, callerModelOnMatched, pinCheckEffort) !== null) explicitModelPin = callerModelOnMatched;
          const failoverExplicitModel = explicitModelPin || callerModelKept;
          if (legacyReviewPinned) {
            // idea-1414: an explicit provider/model pin on a review-kind spawn must never reroute across provider
            // families by soft-line or quota logic; refuse with a clear error when hard-capped.
            const q = isProviderOverQuota(spawnFamily(matchedProfile.provider, matchedProfile.model), usageList, QUOTA_FAILOVER_THRESHOLD, {
              stakes: stakesRaw,
              kind: kindRaw,
              role: matchedProfile.name,
              explicitPick: !reqLabels.schedule,
              cappedProviders: readCappedProviderMap(),
            });
            if (q.overQuota) {
              const fam = normalizeProviderFamily(matchedProfile.provider) || matchedProfile.provider;
              throw Object.assign(
                new Error(`refused ${matchedProfile.name} spawn: pinned provider "${fam}" is hard-capped (${q.reason}${(q as any).capDetail ? ` (${(q as any).capDetail})` : ""}; review pins never failover across provider families; wait for ${fam} quota or unpin)`),
                { spawnRefused: true, code: "PINNED_REVIEW_CAPPED" },
              );
            }
          } else if (wasExplicit || fuzzyOnCallerProvider || untrustedLeadRequest) {
            // idea-1517 M3: an old review name never fails over (soft or hard) into the writer's family. Past only the soft
            // line it stays on its own non-writer family (soft line = no wait); hard-capped with no other family = waits below.
            const writerFams = reviewSpawn && isReviewRole(matchedProfile.name) ? (reviewWriter?.families ?? []) : [];
            // idea-3109 r6 H1: an automatic pick of a legacy shipped Lead model is judged as the current shipped model, so
            // failover eligibility (off / manual-only) sees the model that will launch. Same conditions as applyLeadGuard.
            if (matchedProfile.role === "lead" && !reviewSpawn && (nextReqLabels ?? reqLabels)[LEAD_PROFILE_AUTO_LABEL] === "1" &&
                (nextReqLabels ?? reqLabels)[LEAD_PROFILE_OWNER_LABEL] !== "1" && await leadPinTrustedNow()) {
              const bareSaved = String(matchedProfile.model ?? "").split("/").pop();
              const pinned = [routeOverride?.model, ownerCallerModel].some((q) => String(q ?? "").split("/").pop() === bareSaved);
              const curShipped = pinned ? "" : currentShippedLeadModel(matchedProfile);
              if (curShipped) matchedProfile = { ...matchedProfile, model: String(matchedProfile.model).includes("/") ? `${String(matchedProfile.model).split("/").slice(0, -1).join("/")}/${curShipped}` : curShipped };
            }
            const fo = resolveProfileWithFailover(matchedProfile, loadStoredProfiles(), usageList, {
              lane: routeLane,
              stakes: stakesRaw,
              kind: kindRaw,
              role: matchedProfile.name, slots, modality: config.modality ?? reqLabels.modality,
              ...(failoverExplicitModel ? { explicitModel: failoverExplicitModel } : {}),
              ...(failoverExplicitEffort ? { explicitEffort: failoverExplicitEffort } : {}),
              ...(fuzzyOnCallerProvider && unavailableCallerModel &&
                (!wasExplicit || normalizeStakes(stakesRaw) !== "normal" || reqLabels["profile-override"] || env?.VS_PROFILE_OVERRIDE)
                ? { requestedModel: rawCallerModel } : {}),
              ...(writerFams.length
                ? {
                    // rn-db2035b45de2 L5: never a writer-family candidate. A Claude-written scope with gemini + opencode
                    // capped then finds none and takes the Review role's claude-cross route below (the same line a
                    // `Review` spawn gets: tierA = Opus, never Haiku), not whichever old Claude Review profile the chain
                    // lists first.
                    skipCandidate: (c: any) => writerFams.includes(reviewFamilyOf(c?.provider, c?.model)),
                  }
                : {}),
            });
            legacySpill = fo.spill;
            if (fo.refusal && (!writerFams.length || ["region-blocked", "model-unavailable"].includes(fo.refusal.reason))) throw fo.refusal;
            if (writerFams.length && !fo.failedOver && fo.reason) legacyReviewHardCapped = String(fo.reason);
            // fo.reason describes quota only. A lease can block a healthy primary with no quota reason.
            if (writerFams.length && fo.refusal) {
              legacyReviewReserved = isTemporaryExclusion(legacySpill?.exclusions?.[spawnFamily(matchedProfile.provider, matchedProfile.model)]);
            }
            if (fo.failedOver && fo.profile) {
              const origProfile = matchedProfile;
              const callerModelCappedWorker =
                origProfile.role !== "lead" &&
                Boolean(ownerCallerModel) &&
                isModelCapped(ownerCallerModel, spawnFamily(matchedPm.provider, ownerCallerModel));
              if (callerOnMatchedFamily && !callerModelCappedWorker) legacyFailoverAppliesToCaller = true;
              if ("softFailover" in fo && fo.softFailover && fo.reason) softFailoverReason = fo.reason;
              if (!failoverOriginName) failoverOriginName = String(matchedProfile?.name ?? "");
              matchedProfile = fo.profile;
              // 12-22 owner Lead 5.6 default: a Lead request failing over onto the stock Lead - Claude row runs the Lead default
              // too (same claude pool admission already judged; 5.6 only while active and advertised).
              const foCur = leadDefaultOn && isLeadUpgradeProvider(fo.profile.provider) ? currentLeadModel(fo.profile, { caps: modelCaps }) : "";
              if (foCur && !String(fo.profile.model ?? "").includes("/")) matchedProfile = { ...fo.profile, model: foCur };
              legacyFailedOver = true;
              profileMatch = { profile: fo.profile, explicit: wasExplicit };
              // Relabel for the new provider: every carrier of the stale profile name (request labels, config labels, env)
              // must say the profile the agent actually runs, or enforceProfileAfterSpawn / digests match the capped one.
              failoverProfileName = fo.profile.name;
              {
                const at = Date.now();
                failoverSpawns.set(`${title}::${cwd}`, { profile: fo.profile.name, at });
                if (reqAgentId) failoverSpawns.set(reqAgentId, { profile: fo.profile.name, at });
              }
              if (nextReqLabels?.profile) nextReqLabels.profile = fo.profile.name;
              if (config?.labels?.profile) {
                next.labels = { ...(next.labels ?? config.labels), profile: fo.profile.name };
                changed = true;
              }
              reqLabels.profile = fo.profile.name;
            } else if (fo.profile) {
              matchedProfile = fo.profile;
              if (matchedProfile?.role === "lead" && !reviewSpawn && callerOnMatchedFamily) {
                admittedRouteAppliesToCaller = true;
              }
            }
            // idea-3109 r7/r8 H1 + r9 M1: failover admitted the caller's explicit pin (e.g. a Lead handoff carrying the
            // shipped Sol fallback); keep the saved profile's original model intact for audit comparisons (kept=caller)
            // and apply the admitted pin to the launch configuration below.
            if (!fo.failedOver && explicitModelPin && matchedProfile && profileMatch &&
              migrateProviderModelId(matchedProfile.provider, matchedProfile.model) !== explicitModelPin) {
              admittedModelPin = explicitModelPin;
            }
            if (!fo.failedOver && explicitEffortOnMatched && matchedProfile && profileMatch &&
              String(matchedProfile.thinkingOptionId ?? "").trim() !== explicitEffortOnMatched) {
              admittedEffortPin = explicitEffortOnMatched;
            }
          }
        }

        // idea-3382: an authorized pin on that model is the caller's choice, not a default to lower.
        const legacyReviewMid = !roleRoute && matchedProfile && isReviewRole(matchedProfile.name) &&
          !reviewPinCovers(authorizedReviewPins, matchedProfile.model)
          ? legacyReviewMidRung(matchedProfile.provider, matchedProfile.model, stakesRaw)
          : null;
        if (legacyReviewMid && matchedProfile && profileMatch) {
          matchedProfile = { ...matchedProfile, model: legacyReviewMid.model, thinkingOptionId: legacyReviewMid.effort };
          profileMatch = { ...profileMatch, profile: matchedProfile };
        }

        // idea-1517: an old review name (Review - Gemini / Review - Sonnet) on the writer's own family, or whose non-writer
        // family is hard-capped with every other family capped or the writer's (failover above never picks the writer's).
        if (!roleRoute && matchedProfile && reviewWriter?.families.length && isReviewRole(matchedProfile.name)) {
          const landed = reviewFamilyOf(matchedProfile.provider, matchedProfile.model);
          // B3: an old name landing on a writer family stays a pin when that family's cross-line or pair verdict allows its model.
          const crossLegacy = Boolean(landed) && (crossOk(landed, String(matchedProfile.model ?? "")) || pairOk(landed, String(matchedProfile.model ?? ""), stakesRaw));
          const onWriter = Boolean(landed) && reviewWriter.families.includes(landed) && !crossLegacy;
          // rn-db2035b45de2 L5: an old non-Claude review name that would wait on a Claude-written scope runs the Review role's
          // claude-cross route (a cross line first, else a self-review on the stakes' rung; tierA never Haiku), so it agrees
          // with a `Review` spawn. A Claude old review name (the Sonnet one) stays a pin: its own line, or refused naming the free
          // lines, as a pinned role spawn is.
          let legacyCross: any = null; // `typeof roleRoute` is narrowed to null here (the !roleRoute guard), which typed it never
          let legacyFallback = false;
          const legacyRoles = liveRoles(loadStoredProfiles());
          const legacyReviewRole = lookupRole(matchedProfile.name, { roles: legacyRoles })?.key === "ux-review"
            ? "UX Review"
            : "Review";
          const roleReview = (): any => roleSpawnProfile(legacyReviewRole, {
            writerFamilies: reviewWriter.families,
            crossLines: crossLinesArg(),
            allowPair: pairAllowedNow(stakesRaw),
            writersUnresolved: crossUnresolvedNow(),
            stakes: stakesRaw,
            kind: kindRaw,
            ...quotaSnapshot(usageList, [provider], { stakes: stakesRaw, kind: kindRaw, role: legacyReviewRole }),
            slots, modality: config.modality ?? reqLabels.modality,
            roles: legacyRoles,
          });
          // B3: the same for any writer family other than the landed one (the role's cross-line or pair route on that family).
          if ((onWriter || legacyReviewHardCapped) && reviewWriter.families.some((f) => f !== landed)) {
            const hit = roleReview();
            const lineFam = String(hit?.route?.crossLine?.family ?? "");
            const pairHit = hit?.route?.pairReview;
            if (hit && !hit.reviewWaits && pairHit && pairOk(String(pairHit.family), String(hit.route.model ?? ""), stakesRaw)) legacyCross = hit;
            else if (hit && !hit.reviewWaits && lineFam && lineFam !== landed && crossOk(lineFam, String(hit.route.model ?? ""), { allowReserved: true })) legacyCross = hit;
          }
          // idea-2951: an ordinary Review under an explicitly named old profile that would park takes the
          // unpinned `Review` role route (an independent family, else its cross-line / self-review line).
          // Deliberate provider pins, a caller-set model (an explicit pin; a profile-derived fill is not one),
          // title/cwd fuzzy matches (the caller's own provider pick stands, as
          // above) and Tier A stakes keep the wait below (hard gate: Tier A security review independence).
          if (!legacyCross && wasExplicit && (onWriter || legacyReviewHardCapped || legacyReviewReserved) && !legacyReviewPinned && !rawCallerModel &&
              !needsIndependent && normalizeStakes(stakesRaw) !== "tierA-security") {
            const hit = roleReview();
            const lineFam = String(hit?.route?.crossLine?.family ?? "");
            const pairHit = hit?.route?.pairReview;
            const hitFam = reviewFamilyOf(hit?.route?.provider, hit?.route?.model);
            if (hit?.profile && !hit.reviewWaits && !hit.refusal && !hit.route?.capped &&
                (pairHit ? pairOk(String(pairHit.family), String(hit.route.model ?? ""), stakesRaw)
                  : lineFam ? crossOk(lineFam, String(hit.route.model ?? ""), { allowReserved: true }) : Boolean(hitFam) && !reviewWriter.families.includes(hitFam))) {
              legacyCross = hit;
              legacyFallback = true;
            }
          }
          if (legacyCross) {
            roleRoute = legacyCross;
            legacyRerouted = true;
            applyRoleRoute(legacyCross);
            const at = Date.now();
            const label = String(legacyCross.profile.name);
            failoverSpawns.set(`${title}::${cwd}`, { profile: label, at });
            if (reqAgentId) failoverSpawns.set(reqAgentId, { profile: label, at });
            const lc = legacyCross.route.crossLine ?? legacyCross.route.pairReview;
            if (legacyFallback) {
              const msg = `legacy-review-fallback: ${requestedProfileName || matchedProfile.name} -> ${label} model=${legacyCross.route.model}${lc ? ` ${lc.mode === "pair" ? "pair" : "cross-line"} family=${lc.family} mode=${lc.mode}` : ""} (old name would wait)`;
              log(msg);
              logProfileMetric(reqLabels, cwd, `review-writer: ${msg}`, reqAgentId ? [reqAgentId] : []);
            } else {
              log(`${lc.mode === "pair" ? `legacy-review-pair: family=${lc.family}` : MODEL_FAMILIES[lc.family]?.legacyCrossReview ? "legacy-review-claude-cross:" : `legacy-review-cross-line: family=${lc.family}`} ${requestedProfileName || "?"} -> ${label} model=${legacyCross.route.model} mode=${lc.mode}`);
            }
          } else if (onWriter || legacyReviewHardCapped || legacyReviewReserved) {
            const writerRoute = new Set(reviewWriter.families.flatMap(routeFamiliesOf));
            const ownOver = isProviderOverQuota(spawnFamily(matchedProfile.provider, matchedProfile.model), usageList, QUOTA_FAILOVER_THRESHOLD, {
              stakes: stakesRaw,
              kind: kindRaw,
              role: matchedProfile.name,
            }).overQuota;
            // Releasing a lease cannot make a pin on the writer's own family independent.
            const blocked = Boolean(legacyReviewHardCapped) || ownOver || (legacyReviewReserved && !onWriter);
            const waits = splitReviewWaits(blocked ? [
              ...(onWriter ? [] : [spawnFamily(matchedProfile.provider, matchedProfile.model)].filter(Boolean)),
              ...[...crossCaps, ...crossDisabled].filter((f) => !ROUTE_POOLS[f] && !writerRoute.has(f)),
            ] : [], blocked ? legacySpill?.exclusions : {}, reviewAvailability);
            const crossReason = !blocked && landed ? crossWhy(landed, String(matchedProfile.model ?? "")) : "";
            if (needsIndependent) for (const family of reviewWriter.families) logReviewerIneligible(family, "refused");
            const promiseContext = await resolvePromiseContext(reviewWriter.families);
            const text = formatReviewWaits({
              ...waits, ...reviewCapInfo(waits.waitingOn), independent: needsIndependent, writer: reviewWriter.families,
              pinned: blocked ? "" : matchedProfile.name, crossReason, family: landed || DEFAULT_REVIEW_FAMILY,
              promiseContext,
            });
            const promiseTag = reviewWriter.scope === "promise" ? " scope=promise" : "";
            logProfileMetric(reqLabels, cwd, `review-writer: refused ${requestedProfileName || matchedProfile.name} writer=${reviewWriter.families.join("+")} source=${reviewWriter.source}${promiseTag} legacy=${matchedProfile.name} ${blocked ? reviewWaitMetric(waits) : "pinned"}`, []);
            for (const pm of formatPromiseScopeMetrics(promiseContext, reviewWriter.families)) {
              logProfileMetric(reqLabels, cwd, pm.text, pm.refs);
            }
            const waiverHint = onWriter && !legacyReviewHardCapped && !ownOver ? tierAWaiverHint() : "";
            throw reviewWriterRefusal(`refused ${requestedProfileName || matchedProfile.name} spawn: ${text}${waiverHint ? `\n${waiverHint}` : ""}`);
          }
        }

        if (String(profileHint ?? "").trim() && !profileMatch?.explicit) {
          log(`profile "${profileHint}" named by spawn "${title}" is not in profiles.json; caller settings kept`);
        }

        const role = explicitRole || matchedProfile?.role || titleRole || "worker";

        // idea-1331: refuse writer worker spawns whose cwd resolves to a git main checkout (gitDir == commonDir),
        // before the worker spends a full turn only to have runner/git-guard.mjs block its commit.
        const writerTarget = requestedProfileName || (matchedProfile as any)?.roleKey || matchedProfile?.name || "";
        if (
          explicitRole !== "lead" &&
          explicitRole !== "brainstorm" &&
          titleRole !== "lead" &&
          titleRole !== "brainstorm" &&
          !isDigestAgent(reqLabels) &&
          !hasMainCheckoutOptOut(reqLabels, env) &&
          writerTarget &&
          isWriterRole(writerTarget, { roles: liveRoles(loadStoredProfiles()) })
        ) {
          const ck = await gitCheckoutKind(cwd, {
            git: (dir, gitArgs) =>
              gitExecOffLoop(dir, gitArgs, deps.gitSpawnTimeoutMs ?? 4000).then(
                (r) => (r.ok ? String(r.out ?? "") : null),
                () => null,
              ),
          });
          if (ck.kind === "main-checkout" && !(await isManagedScratchCheckout(cwd, ck))) {
            throw Object.assign(
              new Error(formatMainCheckoutWriterRefusal(requestedProfileName || matchedProfile?.name || writerTarget, ck.repoRoot)),
              { spawnRefused: true, code: "MAIN_CHECKOUT_WRITER", status: 400 },
            );
          }
        }

        if (!matchedProfile && (reqLabels.team || reqLabels.lane || reqLabels.role)) {
          log(
            `no profile match for VS spawn "${title}" (provider=${provider}, model=${config?.model ?? ""}, mode=${config?.modeId ?? ""}): pass --label profile=<Profile name>`,
          );
        }

        if (rawReqLabels) {
          const resolved = resolveAgentIdentity(reqLabels, {
            cwd,
            teams: currentTeams(),
            fallbackRole: role,
            recomputeOrphan: true,
          });
          if (!resolved.isOrphan) {
            const wantLane = keptLaneOf(resolved);
            if (reqLabels.lane !== wantLane) {
              reqLabels.lane = wantLane;
              changed = true;
            }
            if (reqLabels.team !== resolved.teamId) {
              reqLabels.team = resolved.teamId;
              changed = true;
            }
            if (!reqLabels.role) {
              reqLabels.role = spawnRoleLabel(resolved.role);
              changed = true;
            }
            if (reqLabels.orphan) {
              reqLabels.orphan = "";
              changed = true;
            }
            if (resolved.teamMismatch) {
              const mismatchKey = `mismatch:${resolved.callerTeam}->${resolved.teamId}:${resolved.laneId}`;
              recentBeforeMismatches.set(mismatchKey, Date.now());
              try {
                appendLog(resolved.teamId, {
                  agent: "plugin",
                  lane: resolved.laneId,
                  type: "metric",
                  text: `team-mismatch: caller=${resolved.callerTeam} derived=${resolved.teamId} lane=${resolved.laneId}`,
                });
              } catch (err) {
                log(`mismatch metric write failed: ${err}`);
              }
            }
            if (resolved.autofixedFromCwd && !resolved.callerLane) {
              const autofixKey = `autofix:${resolved.callerLane}->${resolved.laneId}:${cwd}`;
              recentBeforeMismatches.set(autofixKey, Date.now());
              try {
                appendLog(resolved.teamId, {
                  agent: "plugin",
                  lane: resolved.laneId,
                  type: "metric",
                  text: `lane-autofix: callerLane=${resolved.callerLane || "(none)"} derivedLane=${resolved.laneId} team=${resolved.teamId} cwd=${cwd}`,
                });
              } catch (err) {
                log(`lane-autofix metric write failed: ${err}`);
              }
            }
            if (resolved.usedTeamFallback) {
              const fbKey = `fallback:${resolved.teamId}:${resolved.laneId}`;
              recentBeforeMismatches.set(fbKey, Date.now());
              try {
                appendLog(resolved.teamId, {
                  agent: "plugin",
                  lane: resolved.laneId,
                  type: "metric",
                  text: `team-label-fallback: team=${resolved.teamId} lane=${resolved.laneId}`,
                });
              } catch (err) {
                log(`team-label-fallback metric write failed: ${err}`);
              }
            }
          } else {
            if (reqLabels.orphan !== "1") {
              reqLabels.orphan = "1";
              changed = true;
            }
            if (!reqLabels.role) {
              reqLabels.role = spawnRoleLabel(resolved.role);
              changed = true;
            }
            const orphanKey = `orphan:${resolved.callerLane}:${resolved.callerTeam}:${cwd}`;
            recentBeforeMismatches.set(orphanKey, Date.now());
            try {
              appendLog(UNASSIGNED_TEAM_ID, {
                agent: "plugin",
                lane: resolved.callerLane || "unassigned",
                type: "metric",
                text: `orphan: lane=${resolved.callerLane || "(none)"} team=${resolved.callerTeam || "(none)"} cwd=${cwd || "(none)"}`,
              });
            } catch (err) {
              log(`orphan metric write failed: ${err}`);
            }
          }
          nextReqLabels = { ...reqLabels };
          if ((request as any).labels) {
            Object.assign((request as any).labels, reqLabels);
          }
          if (config?.labels) {
            next.labels = { ...config.labels, ...reqLabels };
            changed = true;
          }
        }

        st.mark("resolve-identity-labels");
        const untrustedLeadSpawn = (leadSpawnBeforeRoleRoute || roleRoute?.route?.role === "lead") && !reviewSpawn && !await leadPinTrustedNow();
        if (matchedProfile && (profileMatch?.explicit || legacyFailedOver || untrustedLeadSpawn) && (!keepCaller || legacyFailoverAppliesToCaller || admittedRouteAppliesToCaller || untrustedLeadSpawn)) {
          const now = Date.now();
          for (const [k, ts] of beforeConfiguredSpawns) {
            if (now - ts >= 30_000) beforeConfiguredSpawns.delete(k);
          }
          beforeConfiguredSpawns.set(`${title}::${cwd}`, now);
          if (reqAgentId) beforeConfiguredSpawns.set(reqAgentId, now);
          const isAdmittedLead = Boolean(matchedProfile.role === "lead" && !legacyFailedOver && !roleRoute && !legacyReviewMid);
          const effectiveProfile = isAdmittedLead && (admittedModelPin || admittedEffortPin)
            ? {
                ...matchedProfile,
                ...(admittedModelPin ? { model: admittedModelPin } : {}),
                ...(admittedEffortPin ? { thinkingOptionId: admittedEffortPin } : {}),
              }
            : matchedProfile;
          // An explicitly named profile wins over the caller's provider/model/mode/thinking.
          const diffs = profileFieldDiffs(config, effectiveProfile);
          const want = splitProviderModel(effectiveProfile.provider, effectiveProfile.model);
          const callerPm = splitProviderModel(config.provider, config.model);
          const intendedCallerProvider = callerPm.provider || initialMatchedProvider;
          const providerSwapped =
            !!want.provider &&
            ((!!intendedCallerProvider && normalizeProviderFamily(want.provider) !== normalizeProviderFamily(intendedCallerProvider)) ||
              (!!callerPm.model && isForeignModel(want.provider, callerPm.model)));
          // A swapped provider can't keep the caller's model/mode/thinking: they belong to the old one.
          // An untrusted Lead spawn can't keep caller overrides either, even when the profile leaves a field blank.
          const dropCallerFields = providerSwapped || untrustedLeadSpawn;
          if (want.provider) next.provider = want.provider;
          const model = want.model || (dropCallerFields ? "" : callerPm.model);
          if (model) next.model = model;
          else delete next.model;
          if (matchedProfile.modeId && (!keepCaller || dropCallerFields || !next.modeId)) next.modeId = matchedProfile.modeId;
          else if (dropCallerFields) delete next.modeId;
          if (effectiveProfile.thinkingOptionId) next.thinkingOptionId = effectiveProfile.thinkingOptionId;
          else if (dropCallerFields || legacyFailedOver || derivedFields.includes("thinking")) delete next.thinkingOptionId;
          if (matchedProfile.featureValues && Object.keys(matchedProfile.featureValues).length > 0) {
            next.featureValues = keepCaller && !dropCallerFields
              ? { ...matchedProfile.featureValues, ...(next.featureValues ?? {}) }
              : { ...(next.featureValues ?? {}), ...matchedProfile.featureValues };
          }
          changed = true;
          const clashes = diffs.filter((d) => d.caller);
          if (clashes.length > 0) {
            const pick = (f: ProfileField) => clashes.find((d) => d.field === f);
            const pm = pick("provider") || pick("model");
            const mode = pick("mode");
            log(
              `profile override: ${matchedProfile.name}` +
                (pm ? ` provider/model ${callerPm.provider}/${callerPm.model || "-"}→${want.provider}/${want.model || "-"}` : "") +
                (mode ? ` mode ${mode.caller}→${mode.profile}` : "") +
                (pick("thinking") ? ` thinking ${pick("thinking")!.caller}→${pick("thinking")!.profile}` : ""),
            );
            for (const d of clashes) {
              recentBeforeMismatches.set(`profile:${title}:${d.field}`, Date.now());
              logProfileMetric(reqLabels, cwd, profileOverrideMetric(title, matchedProfile.name, d));
            }
          }
        } else if (matchedProfile) {
          if (profileMatch?.explicit && keepCaller) {
            for (const d of profileFieldDiffs(config, matchedProfile).filter((x) => x.caller)) {
              recentBeforeMismatches.set(`profile:${title}:${d.field}`, Date.now());
              logProfileMetric(reqLabels, cwd, profileOverrideMetric(title, matchedProfile.name, d, "kept=caller"));
            }
          }
          const currentPm = splitProviderModel(next.provider, next.model);
          const matchedWant = splitProviderModel(matchedProfile.provider, matchedProfile.model);
          const modelForeignToProfile = Boolean(
            currentPm.model && matchedWant.provider && isForeignModel(matchedWant.provider, currentPm.model),
          );
          if (!currentPm.provider && matchedWant.provider && !modelForeignToProfile) {
            next.provider = matchedWant.provider;
            changed = true;
          }
          const effectivePm = splitProviderModel(next.provider, next.model);
          const onMatchedProvider =
            !matchedWant.provider ||
            (Boolean(effectivePm.provider) &&
              normalizeProviderFamily(effectivePm.provider) === normalizeProviderFamily(matchedWant.provider) &&
              !modelForeignToProfile);
          const onMatchedFamily =
            onMatchedProvider &&
            (!effectivePm.model ||
              !matchedWant.model ||
              spawnFamily(effectivePm.provider, effectivePm.model) === spawnFamily(matchedWant.provider, matchedWant.model));
          if (!next.modeId && matchedProfile.modeId && (!keepCaller || onMatchedProvider)) {
            next.modeId = matchedProfile.modeId;
            changed = true;
          }
          if (!next.thinkingOptionId && matchedProfile.thinkingOptionId && (!keepCaller || onMatchedFamily)) {
            next.thinkingOptionId = matchedProfile.thinkingOptionId;
            changed = true;
          }
          if (matchedProfile.featureValues && Object.keys(matchedProfile.featureValues).length > 0) {
            const mergedFv = { ...matchedProfile.featureValues, ...(next.featureValues ?? {}) };
            if (JSON.stringify(mergedFv) !== JSON.stringify(next.featureValues ?? {})) {
              next.featureValues = mergedFv;
              changed = true;
            }
          }
        }

        // idea-3109 r14 H1 + r15: the one resolver check for Lead / One Chat (every entry point lands here: Start Overlord desktop
        // and phone, handoff and One Chat successors, role names, stakes=mechanical). gemini-4-hydrogen-* launches only on an
        // explicit owner pin: a route override, or a caller model that is not just an echo of the saved profile's own model;
        // then exactly the pinned model launches (M1). Runs before the route stamp (M2) and again before launch.
        const leadSpawn = [explicitRole, titleRole, role, matchedProfile?.role, legacyProfileRole(requestedProfileName)?.role]
          .includes("lead");
        // idea-3109 r16 H1: request-supplied routing intent (route override, caller model) counts as an owner pin only on the
        // owner path (no agent caller) or the Squad's Overlord. A Buddy-spawned Lead resolves like an unpinned one.
        const leadGuardOn = (leadSpawn || roleRoute?.route?.role === "lead") && !reviewSpawn;
        const leadPinTrusted = leadGuardOn ? await leadPinTrustedNow() : true;
        const leadOwnerPins = leadPinTrusted ? [routeOverride?.model, ownerCallerModel] : [];
        const leadPinEffort = leadPinTrusted && !derivedFields.includes("thinking") ? String(config.thinkingOptionId ?? "").trim() : "";
        const applyLeadGuard = () => {
          // idea-3109 r5 H1: an automatic pick (trusted vs.profile-auto, no owner marker, no owner pin on the model) of a
          // legacy shipped Lead model runs the current shipped model; the saved effort stays. Migration never reaches an
          // effort-edited record, so the pick resolves it.
          if (leadGuardOn && leadPinTrusted && next.model) {
            const l = nextReqLabels ?? reqLabels;
            const bare = String(next.model).split("/").pop();
            if ((l[LEAD_PROFILE_AUTO_LABEL] === "1" || failoverOriginName) && l[LEAD_PROFILE_OWNER_LABEL] !== "1" && !leadOwnerPins.some((p) => String(p ?? "").split("/").pop() === bare)) {
              const cur = currentShippedLeadModel({ ...(matchedProfile ?? {}), name: String(matchedProfile?.name ?? l.profile ?? ""), model: bare });
              if (cur) { next.model = String(next.model).includes("/") ? `${String(next.model).split("/").slice(0, -1).join("/")}/${cur}` : cur; changed = true; }
            }
          }
          const fix = leadHydrogenGuard({
            lead: leadGuardOn, model: next.model, effort: next.thinkingOptionId, ownerPins: leadOwnerPins, pinEffort: leadPinEffort,
          });
          if (!fix) return false;
          next.model = fix.model;
          next.thinkingOptionId = fix.effort;
          changed = true;
          return true;
        };

        /** P5c: the tier the route resolved to, stamped as the `tier` label below. */
        let stampTier = "";
        // Routing by stakes (PLAN_ROUTING_BY_STAKES R1/R2): applied for the provider the spawn ended up on after
        // failover. An explicit caller model/thinking wins; missing/unknown stakes = normal = profile unchanged.
        {
          // `config` is the caller's original request (`next` already carries the profile override), so this reads what the caller asked for.
          const stakesOn = normalizeStakes(stakesRaw) !== "normal";
          // Failover moved the spawn to another provider: the caller's model/effort belong to the old one, so they are not explicit here
          // and the failover provider's rung applies.
          // R10: families are spawn families (provider + model): antigravity-cli running a Claude id is agy-claude, its own
          // quota/cap. So a caller's claude-sonnet-5-5-medium on antigravity-cli is kept only when the spawn lands on
          // agy-claude, never past an agy-claude cap onto Gemini or direct claude.
          if (roleRoute?.override?.modelDropped && !roleRoute.profile.model) {
            // A provider-only override may have no rung for this tier.
            delete next.model;
            changed = true;
          }
          const rawModel = rawCallerModel;
          const modelFamily = normalizeProviderFamily(rawModel);
          const finalFamily = spawnFamily(String(next.provider ?? provider), next.model ?? rawModel);
          const callerRoute = normalizeProviderFamily(provider);
          const callerFamily =
            ROUTE_POOLS[modelFamily]?.direct || poolOfRun(callerRoute, rawModel) ? spawnFamily(provider, rawModel) : callerRoute;
          const profileChoseProvider =
            !roleRoute && !callerRoute && Boolean(matchedProfile) && !legacyFailedOver && (!modelFamily || modelFamily === finalFamily);
          const sameProvider = finalFamily === callerFamily || profileChoseProvider;
          // Direct, hosted and runner-native routes can share model IDs without sharing model overrides.
          const crossesHostedRoute = HOSTED_POOLS.some(([id, { runner, direct }]) =>
            (finalFamily === runner && modelFamily === direct) || (finalFamily === direct && modelFamily === id));
          // idea-3109 r16 M1: the ladder keeps only an owner pin (r15 H2 echo rule): an echo of the saved profile's model (an
          // effort-edited, unmigrated Astra Lead - Codex) resolves like omission. rawModel still names the caller's family.
          const callerModel = isForeignModel(finalFamily, rawModel) || crossesHostedRoute || (leadGuardOn && !leadPinTrusted) ? "" : ownerCallerModel;
          const callerEffort = derivedFields.includes("thinking") || (leadGuardOn && !leadPinTrusted) ? "" : String(config.thinkingOptionId ?? "").trim();
          // Role routes: the tier ladder applies at every stakes value (normal = the role's default tier), so an explicit
          // caller model/effort beats it at normal too (Decided "explicit beats everything", resolveRoute). A caller value
          // equal to the route's own pick (brainstorm/lead-handoff respawns pass the role route's model + effort, and their
          // labels never reach this hook) changes nothing, so it is not counted as explicit. Old names: unchanged (stakes only).
          const ladderActive = Boolean(roleRoute) || stakesOn;
          // idea-3109 r8 M1: an owner pin on an `off` model refuses (MODEL_DISABLED) before catalog availability; the
          // stakes ladder never swaps it for its own rung. Role routes judge their pins in resolveRoute.
          if (!roleRoute && stakesOn && sameProvider && callerModel && callerModel === ownerCallerModel &&
              effectiveModelMode(finalFamily, callerModel) === "off") {
            const reason = effectiveProviderMode(finalFamily) === "off" ? "provider-disabled" : "model-disabled";
            throw routingModeRefusal(requestedProfileName || matchedProfile?.name || "spawn", `${finalFamily}/${callerModel}`, reason, "off");
          }
          const callerModelCapped = Boolean(callerModel) && isModelCapped(callerModel, finalFamily);
          const callerPinEffort =
            callerEffort ||
            nonNeonLeadPinEffort(finalFamily, callerModel, {
              role: roleRoute ? roleRoute.route.role : (legacyProfileRole(requestedProfileName)?.role ?? matchedProfile?.role),
              review: reviewSpawn,
              profileEffort: next.thinkingOptionId,
            }) ||
            "";
          const keepModel =
            ladderActive && sameProvider && !legacyFailedOver && !roleRoute?.explicitCapped && !callerModelCapped && Boolean(callerModel) &&
            availableSpawnModel(finalFamily, callerModel, callerPinEffort) !== null && !(roleRoute && callerModel === String(roleRoute.profile.model ?? ""));
          const keepEffort =
            ladderActive &&
            sameProvider &&
            !legacyFailedOver &&
            Boolean(callerEffort) &&
            !(roleRoute && callerEffort === String(roleRoute.profile.thinkingOptionId ?? ""));
          const admittedLeadEffort =
            !roleRoute &&
            admittedEffortPin &&
            matchedProfile?.role === "lead" &&
            !legacyFailedOver &&
            !legacyReviewMid
              ? admittedEffortPin
              : "";
          const legacyPinnedModel =
            (keepModel ? callerModel : "") ||
            (admittedModelPin && matchedProfile?.role === "lead" && !legacyFailedOver ? admittedModelPin : "");
          const legacyLeadExplicitEffort =
            !roleRoute &&
            matchedProfile?.role === "lead" &&
            !reviewSpawn &&
            Boolean(callerEffort) &&
            !legacyFailedOver &&
            (sameProvider || Boolean(admittedLeadEffort));
          const legacyExplicitEffort =
            keepEffort ||
            legacyLeadExplicitEffort ||
            (Boolean(legacyPinnedModel) && sameProvider && !legacyFailedOver && Boolean(callerEffort));
          // Role routes: the tier ladder already applied the stakes (resolveRoute), so the old per-stakes ladder is skipped.
          const route = roleRoute
            ? {
                stakes: normalizeStakes(stakesRaw),
                apply: false,
                reason: roleRoute.override
                  ? roleRoute.override.hopped
                    ? "override+failover"
                    : "override"
                  : keepModel && keepEffort
                    ? "explicit"
                    : keepModel || keepEffort
                      ? "explicit+ladder"
                      : roleRoute.route.reasons.includes("all-capped")
                        ? "all-capped"
                        : roleRoute.route.reasons.includes("stakes")
                          ? "ladder"
                          : roleRoute.route.reasons.includes("failover")
                            ? "failover"
                            : "default",
                model: undefined as string | undefined,
                effort: undefined as string | undefined,
              }
            // idea-3382: an authorized old-name Opus/Fable pin (legacyReviewOverride) keeps its model; the rung may set effort.
            : resolveStakesRoute(
                String(next.provider ?? provider),
                matchedProfile,
                stakesRaw,
                { model: keepModel || Boolean(legacyReviewOverride) || Boolean(legacyPinnedModel), effort: legacyExplicitEffort },
                {
                  review: reviewSpawn,
                  role: legacyProfileRole(requestedProfileName)?.role ?? matchedProfile?.role,
                  leadDefault: leadDefaultOn,
                  routingModes: readRoutingModes(),
                  caps: modelCaps,
                  ...(legacyPinnedModel ? { pinnedModel: legacyPinnedModel } : {}),
                },
              );
          if (keepModel || keepEffort || admittedLeadEffort) {
            // An explicit model/thinking beats the ladder AND an explicit profile's defaults; enforceProfileAfterSpawn must not revert it.
            if (keepModel) next.model = callerModel;
            if (keepEffort) next.thinkingOptionId = callerEffort;
            else if (admittedLeadEffort) next.thinkingOptionId = admittedLeadEffort;
            else if (keepModel && roleRoute && !callerEffort) {
              const admittedEffort = nonNeonLeadPinEffort(finalFamily, callerModel, {
                role: roleRoute.route.role,
                review: reviewSpawn,
                profileEffort: next.thinkingOptionId,
              });
              if (admittedEffort) next.thinkingOptionId = admittedEffort;
            }
            changed = true;
            const at = Date.now();
            ladderSpawns.set(`${title}::${cwd}`, at);
            if (reqAgentId) ladderSpawns.set(reqAgentId, at);
          }
          if (route.apply) {
            const model = legacyReviewMid && !keepModel ? legacyReviewMid.model : route.model;
            const effort = legacyReviewMid && !keepEffort ? legacyReviewMid.effort : route.effort;
            if (model && model !== next.model) next.model = model;
            if (effort && effort !== next.thinkingOptionId) next.thinkingOptionId = effort;
            changed = true;
            const at = Date.now();
            ladderSpawns.set(`${title}::${cwd}`, at);
            if (reqAgentId) ladderSpawns.set(reqAgentId, at);
          }
          // R10 fu2: an explicit model/effort on a route that walked past a capped family still failed over: the metric says so
          // too (`explicit+failover`, like `override+failover`), matching the `why=failover` label.
          const walkedPast = Boolean(roleRoute && !roleRoute.override && roleRoute.route.reasons.includes("failover"));
          const baseReason = route.reason === "default" && failoverProfileName ? "failover" : route.reason;
          const reason = roleRoute?.route?.reasons.includes("review-coverage") ? "review-coverage" : walkedPast && /^explicit/.test(baseReason) ? `${baseReason}+failover` : baseReason;
          // idea-3109 r15 M2: the stamp (and its shadow replay check) names the model the guard launches.
          applyLeadGuard();
          // P5c stamps: tier + role from resolveRoute. Old names/aliases: today's walk above decided the route; resolveRoute
          // replays it as a shadow (tier/role stamp, `legacy-name`, `shadow=` on any disagreement). Never the authority.
          let routeTier = "";
          let routeRole = "";
          let explicitCapped = false;
          let shadow = "";
          const legacyName = legacyRerouted || (wasExplicit && !roleRoute && Boolean(legacyProfileRole(requestedProfileName)));
          if (roleRoute) {
            routeTier = roleRoute.route.tier;
            routeRole = roleRoute.route.role;
            explicitCapped = roleRoute.explicitCapped && !keepModel && !keepCaller;
          } else if (legacyName) {
            const meta = legacyRouteMeta(requestedProfileName, {
              lane: routeLane,
              stakes: stakesRaw,
              kind: kindRaw,
              ...quotaSnapshot(usageList, [provider], { stakes: stakesRaw, kind: kindRaw, role: requestedProfileName }),
              explicitModel: rawModel,
            });
            if (meta) {
              routeTier = meta.route.tier;
              routeRole = meta.route.role ?? "";
              explicitCapped = (meta.explicitCapped || callerModelCapped) && !keepModel && !keepCaller && !legacyReviewPinned;
              // The automatic replay cannot predict a retained caller setting or a pinned legacy reviewer.
              if (!keepCaller && !legacyReviewPinned) {
                shadow = legacyShadowMismatch(
                  meta,
                  { provider: String(next.provider ?? provider), model: next.model, effort: next.thinkingOptionId },
                  // 12-22 owner Lead 5.6 default: the legacy replay predates it, so a Lead request on Opus 5.6 is no model mismatch.
                  { skipModel: keepModel || (leadDefaultOn && /(?:^|\/)claude-opus-5-6$/.test(String(next.model ?? ""))), skipEffort: keepEffort || legacyLeadExplicitEffort },
                );
              }
            }
          }
          if (!roleRoute && legacyReviewMid) routeTier = "mid";
          if (!routeTier) routeTier = routeTierOf(requestedProfileName || matchedProfile?.name || "", stakesRaw);
          if (!routeRole) routeRole = matchedProfile?.roleKey || routeRoleKeyOf(requestedProfileName || matchedProfile?.name || "");
          stampTier = routeTier;
          if (requestedProfileName && routeTier) {
            const at = Date.now();
            for (const [k, v] of routedTiers) if (at - v.at >= 120_000) routedTiers.delete(k);
            routedTiers.set(`${title}::${cwd}`, { tier: routeTier, at });
            if (reqAgentId) routedTiers.set(reqAgentId, { tier: routeTier, at });
          }
          const landedRoute = spawnFamily(String(next.provider ?? provider), next.model);
          const directRoute = normalizeProviderFamily(String(next.provider ?? provider));
          const skippedHostedPool = HOSTED_POOLS.some(([id, pool]) =>
            pool.direct === directRoute && roleRoute?.route?.skipped?.includes(id));
          const routeText = routeMetricText({
            stakes: route.stakes,
            model: next.model,
            effort: next.thinkingOptionId,
            reason,
            legacyName,
            tier: routeTier,
            role: routeRole,
            explicitCapped,
            modelDropped: Boolean(roleRoute?.override?.modelDropped),
            shadow,
            family: ROUTE_POOLS[landedRoute]?.direct ? landedRoute : skippedHostedPool ? directRoute : "",
            softReason: roleRoute?.route?.softReason || softFailoverReason || "",
            writerSkip: roleRoute?.route?.writerSkip || "",
            reviewWriter: reviewWriter ? `${reviewWriter.source}:${reviewWriter.families.join("+")}` : "",
          });
          const spill = roleRoute?.route?.spill ?? legacySpill;
          if (spill) {
            const requestedTier = routeTierOf(requestedProfileName, stakesRaw) || routeTier;
            logProfileMetric(reqLabels, cwd, `spill: source=${spill.source || landedRoute} exclusions=${JSON.stringify(spill.exclusions)} chosen=${landedRoute} tier=${requestedTier} model=${next.model}`, reqAgentId ? [reqAgentId] : []);
          }
          logProfileMetric(reqLabels, cwd, `route: ${routeText}`, reqAgentId ? [reqAgentId] : []);
          // R2 (PLAN_PER_ROLES_LADDER_1125): the reason the spawn SHOWS (`Role · model · reason`: drawer header, spawn_worker
          // result) rides the label as ` why=<reason>` (server/spawn-reason.mjs); the `route:` metric above keeps its fields.
          const why = shownSpawnReason({
            hookReason: reason,
            // C fu1 L3: a route that skipped a family only for its soft line shows `soft`, never a capped-provider failover.
            soft: Boolean(roleRoute?.route?.softFailover) || Boolean(softFailoverReason),
            // A role route that skipped a capped provider is a failover even when the metric names `ladder` (stakes win there).
            // G2: a caller that already failed over before spawning (lead-handoff successor) says so in `vs.failover` / VS_FAILOVER.
            failover:
              Boolean(failoverProfileName) ||
              Boolean(roleRoute?.override?.hopped) ||
              Boolean(roleRoute?.route?.reasons?.includes("failover")) ||
              Boolean(String(reqLabels["vs.failover"] ?? env?.VS_FAILOVER ?? "").trim()),
            override: Boolean(roleRoute?.override) || keepCaller,
            arm: Boolean(String(reqLabels["vs.arm"] ?? "").trim()),
            legacyName,
            routed: Boolean(matchedProfile && profileMatch?.explicit),
          });
          if (reqLabels["vs.scheduler-attempt"] && (!roleRoute || (spill && spill.source !== spill.chosen) ||
              !["arm", "ladder"].includes(why))) {
            throw Object.assign(new Error(`Scheduler dispatch refuses route substitution (${why}, ${routeText})`), {
              code: "DISPATCH_FAILOVER", spawnRefused: true,
            });
          }
          // idea-87: the id does not exist yet, so the route rides the spawn's labels and agent.created logs `route-agent` with it.
          if (!reqAgentId && (request as any).labels) {
            nextReqLabels = { ...(nextReqLabels ?? reqLabels), [ROUTE_LABEL]: `${routeText} ${ROUTE_WHY_KEY}=${why}` };
            changed = true;
          }
        }

        // idea-3109 r14 H1: last word on the Lead model (run again after the stakes block for routes that skip it).
        applyLeadGuard();
        const launch = splitProviderModel(next.provider ?? provider, next.model);
        const launchPool = spawnFamily(launch.provider, launch.model);
        const launchModelCapped = isModelCapped(launch.model, launchPool);
        const cheapLaunch = isCheapModelCap(launch.model) && (launchModelCapped || (!keepCaller && !routeOverride?.model));
        let launchModel: string | null = null;
        if (cheapLaunch) {
          launchModel = availableCheapModel(launch.provider, launch.model, next.thinkingOptionId, { caps: modelCaps, routingModes: readRoutingModes() });
          if (launchModel === null && launchModelCapped) {
            throw spillRefusal(requestedProfileName || matchedProfile?.name || "spawn", { [launchPool]: "model-capped" }, "all-capped");
          }
        } else if (launchModelCapped) {
          const familyLadder = (loadTierLadder() as Record<string, any>)[launchPool];
          const tierOrder = [stampTier, "top", "mid", "cheap"].filter((t, i, arr) => t && arr.indexOf(t) === i);
          const candidates = [
            ...catalogFallbacks(launch.provider, launch.model),
            ...tierOrder.flatMap((t) => rungModels(familyLadder?.[t]).map((r: any) => String(r?.model ?? "").trim())),
          ].filter((id, i, arr) => id && id !== launch.model && arr.indexOf(id) === i);
          for (const id of candidates) {
            if (isModelCapped(id, launchPool) || isRegionGated(id)) continue;
            if (effectiveModelMode(launchPool, id) !== "active") continue;
            const avail = availableSpawnModel(launch.provider, id, next.thinkingOptionId);
            if (avail !== null) {
              launchModel = avail;
              break;
            }
          }
          if (launchModel === null) {
            throw spillRefusal(requestedProfileName || matchedProfile?.name || "spawn", { [launchPool]: "model-capped" }, "all-capped");
          }
        } else {
          launchModel = availableSpawnModel(launch.provider, launch.model, next.thinkingOptionId);
        }
        if (launchModel !== null && launchModel !== launch.model) {
          next.provider = launch.provider;
          next.model = launchModel;
          const swappedEffort = (cheapLaunch || launchModelCapped) && providerUsesThinkingSuffixes(launch.provider)
            ? splitThinkingSuffix(launchModel).effort
            : null;
          if (swappedEffort && next.thinkingOptionId !== swappedEffort) next.thinkingOptionId = swappedEffort;
          changed = true;
        }
        const admission = resolveAdmission({
          provider: next.provider ?? provider, model: next.model, effort: next.thinkingOptionId,
          identity: explicitRole || titleRole || role,
          profileKey: roleRoute?.route.role || routeRoleKeyOf(requestedProfileName) || role,
          review: reviewSpawn, tier: stampTier, stakes: stakesRaw,
          modality: config.modality ?? reqLabels.modality,
          reserveProfile: Boolean(matchedProfile && (wasExplicit || legacySpill)),
        });

        // No Review round cap: a branch's completed code Review FAIL count never refuses a spawn or asks the owner.
        // Log one metric line once a branch reaches REVIEW_ROUND_CAP FAIL rounds so repeated failures stay visible.
        if (reviewSpawn && !uxReviewSpawn && isReviewerAgent({ labels: reqLabels, title, profile: requestedProfileName || matchedProfile?.name })) {
          const roundBranch = normReviewBranch(
            risk?.branch || reqLabels["vs.review-branch"] || reqLabels.branch || reqLabels.unit || reviewWriter?.branch || reviewWriter?.tipBranch,
          );
          if (roundBranch) {
            try {
              const caller: any = reviewCaller ? await reviewCaller().catch(() => null) : { kind: "owner" };
              const callerId = caller?.kind === "agent" ? String(caller.id || "") : "";
              const callerTeam = caller?.kind === "agent" ? (caller.team ? teamIdOf(caller.team, currentTeams()) : UNASSIGNED_TEAM_ID) : "";
              const roundScope = callerTeam
                ? { team: callerTeam }
                : reviewOverrideScope ?? teamOf({ ...reqLabels, team: reqLabels.team || env?.VS_TEAM || "", lane: reqLabels.lane || env?.VS_LANE || "" }, cwd);
              const roundTeam = roundScope?.team || UNASSIGNED_TEAM_ID;
              let roundAgents: any[] = [];
              try { roundAgents = await loadAgents(); } catch { /* fail open: still check team log */ }
              const failCount = await countBranchReviewFails(paseoApi, roundTeam, roundBranch, roundAgents, isWorkerBusy, lastReviewTurn, currentTeams());
              if (failCount >= REVIEW_ROUND_CAP) {
                const metricLane = caller?.kind === "agent"
                  ? (caller.overlord ? (String(reqLabels.lane || env?.VS_LANE || "").trim() || caller.lane || "") : (caller.lane || ""))
                  : String(reqLabels.lane || env?.VS_LANE || (roundScope as any)?.lane || "").trim();
                logProfileMetric(
                  { ...reqLabels, team: roundTeam, ...(metricLane ? { lane: metricLane } : {}) },
                  cwd,
                  `review-rounds: branch=${roundBranch} fails=${failCount} (no cap; proceeding)`,
                  callerId ? [callerId] : [],
                );
              }
            } catch (err) {
              log(`review round metric failed for ${roundBranch}: ${err}`);
            }
          }
        }

        // P1 (idea-223): stamp the workflow arm at dispatch from the final provider/model (after failover + stakes route); the
        // caller's `wf` label / VS_WF wins. It rides the spawn labels into the runner's `created` meta; label-less spawns get
        // it from agent.created instead.
        if ((request as any).labels) {
          const wf = resolveWfLabel({ labels: reqLabels, env, provider: admission.provider, model: admission.model, profile: matchedProfile });
          if ((nextReqLabels ?? reqLabels)[WF_LABEL] !== wf) {
            nextReqLabels = { ...(nextReqLabels ?? reqLabels), [WF_LABEL]: wf };
            changed = true;
          }
          // P5c: every routed spawn carries provider, model, tier and (normalized) stakes, from the final route.
          const stamp: Labels = {};
          const stampVals: Record<string, string> = {
            provider: String(next.provider ?? provider ?? "").trim(),
            model: admission.model,
            tier: stampTier,
            stakes: normalizeStakes(stakesRaw),
          };
          for (const k of ROUTE_STAMP_LABELS) {
            const v = stampVals[k];
            if (v && (nextReqLabels ?? reqLabels)[k] !== v) stamp[k] = v;
          }
          // R0/R2: `vs.model` names the model actually run on every routed spawn (not only arm picks, not only when the
          // caller pre-filled it: a provider-only override arrives without one), re-synced after failover / the ladder.
          if (stampVals.model && (nextReqLabels ?? reqLabels)["vs.model"] !== stampVals.model) stamp["vs.model"] = stampVals.model;
          if (Object.keys(stamp).length) {
            nextReqLabels = { ...(nextReqLabels ?? reqLabels), ...stamp };
            changed = true;
          }
          // R2: no final model (the provider's own default runs) = a caller's `vs.model` names a model that does not run: drop it.
          if (!stampVals.model && (nextReqLabels ?? reqLabels)["vs.model"] !== undefined) {
            const { ["vs.model"]: _stale, ...rest } = nextReqLabels ?? reqLabels;
            nextReqLabels = rest;
            changed = true;
          }
        }

        // A1: Antigravity must never hang on an unsurfaced permission prompt. Keyed on the
        // final provider, after any profile override.
        const finalProvider = String(next.provider ?? provider).split("/")[0];
        const { featureValues: providerDefaults, legacyApprovalPolicies } = PROVIDERS[finalProvider] ?? {};
        if (legacyApprovalPolicies && providerDefaults?.approvalPolicy) {
          const fv = { ...(next.featureValues ?? {}) };
          if (!fv.approvalPolicy || legacyApprovalPolicies.includes(fv.approvalPolicy)) {
            fv.approvalPolicy = providerDefaults.approvalPolicy;
          }
          if (fv.approvalPolicy !== config.featureValues?.approvalPolicy) {
            next.featureValues = fv;
            changed = true;
          }
        }

        const rawSysPrompt = config.systemPrompt ?? "";

        const explicitLane = (reqLabels.orphan === "1" ? "" : callerLane || env?.VS_LANE || "").trim();
        const envOrReqLabels: Labels = {
          ...(env?.VS_TEAM ? { team: env.VS_TEAM } : {}),
          ...(explicitLane ? { lane: explicitLane } : {}),
          ...reqLabels,
        };
        const spawnLoc = teamOf(envOrReqLabels, cwd);
        const spawnTeamId = spawnLoc?.team;
        const spawnLaneHit = explicitLane ? findLaneInRegistry(explicitLane, currentTeams(), spawnTeamId) : null;
        const spawnTeam =
          spawnLaneHit?.team ??
          (spawnTeamId ? currentTeams().find((t) => String(t?.id ?? "").toLowerCase() === spawnTeamId.toLowerCase()) : undefined);
        const crunchLane = spawnLaneHit?.lane?.id ?? explicitLane;
        const vibeMode = effectiveCrunch(spawnTeam, crunchLane);
        const fromLaneCrunch = laneCrunchFlag(spawnTeam, crunchLane) === true;
        const isHubBuddy =
          role === "brainstorm" && !topicOf(reqLabels) && Boolean(explicitLane) && isHubCwd(spawnTeam, explicitLane);
        const isHubLead = role === "lead" && Boolean(explicitLane) && isHubCwd(spawnTeam, explicitLane);
        st.team = spawnTeamId;
        st.lane = explicitLane;
        assertTeamCanStart(spawnTeamId || envOrReqLabels.team, REPO_ROOT);
        const workerPrefixMode = process.env.VS_WORKER_PREFIX_ARM;
        // E4 owner trial: sticky labels, checked FIRST. A trial-labelled request never enters formal assignment.
        const trialLabeled = [reqLabels[WORKER_PREFIX_TRIAL_LABEL], config.labels?.[WORKER_PREFIX_TRIAL_LABEL]].some((v) => v !== undefined);
        const prefixUnit = trialLabeled ? "" : workerPrefixUnit({
          mode: workerPrefixMode, role, profile: reviewSpawn ? "" : writerTarget, stakes: stakesRaw,
          team: spawnTeamId, lane: crunchLane,
          workId: reqLabels["vs.work-id"] || env?.VS_WORK_ID, branch: reqLabels.unit || reqLabels.branch,
        });
        const renderedArm = rawSysPrompt.includes(EVERYONE_LAYER) ? "full"
          : rawSysPrompt.includes(CORE_WORKER_RULES) ? "core" : "";
        let workerPrefixArm = prefixUnit ? renderedArm : "";
        if (prefixUnit && paseoApi && !renderedArm) {
          try {
            const roster = await workerRoster(paseoApi, true);
            workerPrefixArm = decideWorkerPrefix(workerPrefixMode, prefixUnit, roster.values());
          } catch (err) {
            log(`worker prefix roster unavailable: ${err}`);
          }
        }
        // Owner trial: FRESH spawns only (prompt not composed yet). Carried requests are hands-off.
        const trialUnit = !renderedArm && !workerPrefixArm && !prefixUnit && readWorkerPrefixTrial() ? workerPrefixTrialUnit({
          role, profile: reviewSpawn ? "" : writerTarget, stakes: stakesRaw,
          team: spawnTeamId, lane: crunchLane,
          workId: reqLabels["vs.work-id"] || env?.VS_WORK_ID, branch: reqLabels.unit || reqLabels.branch,
        }) : "";
        if (trialUnit && !trialLabeled) {
          const trialLabels = { [WORKER_PREFIX_TRIAL_LABEL]: WORKER_PREFIX_TRIAL_VALUE, [WORKER_PREFIX_TRIAL_UNIT_LABEL]: trialUnit };
          nextReqLabels = { ...(nextReqLabels ?? reqLabels), ...trialLabels };
          if (config.labels) next.labels = { ...(next.labels ?? config.labels), ...trialLabels };
          changed = true;
        }
        // Re-evaluate carried labels on retries, including when the experiment is disabled.
        if (!workerPrefixArm && [WORKER_PREFIX_LABEL, WORKER_PREFIX_UNIT_LABEL]
          .some((label) => reqLabels[label] !== undefined || config.labels?.[label] !== undefined)) {
          nextReqLabels = { ...(nextReqLabels ?? reqLabels) };
          delete nextReqLabels[WORKER_PREFIX_LABEL];
          delete nextReqLabels[WORKER_PREFIX_UNIT_LABEL];
          if (config.labels) {
            next.labels = { ...(next.labels ?? config.labels) };
            delete next.labels[WORKER_PREFIX_LABEL];
            delete next.labels[WORKER_PREFIX_UNIT_LABEL];
          }
          changed = true;
        }
        if (workerPrefixArm) {
          const armLabels = { [WORKER_PREFIX_LABEL]: workerPrefixArm, [WORKER_PREFIX_UNIT_LABEL]: prefixUnit };
          nextReqLabels = { ...(nextReqLabels ?? reqLabels), ...armLabels };
          if (config.labels) next.labels = { ...(next.labels ?? config.labels), ...armLabels };
          changed = true;
        }
        const spawnRoleKey = matchedProfile?.roleKey || lookupRole(requestedProfileName || matchedProfile?.name)?.key || "";
        const ruleRoot = cwd ? findProjectRoot(cwd) : "";
        const needLeadRule = Boolean(ruleRoot && role === "lead" && !renderedArm);
        const needAgentsRule = Boolean(ruleRoot && needsAgentsRuleLookup(ruleRoot, finalProvider));
        const ruleDeadlineAt = Date.now() + REMOTE_RULE_SPAWN_BUDGET_MS;
        const [preloadedLeadRule, preloadedAgentsRule] = await Promise.all([
          needLeadRule ? readProjectRuleWithRemoteAsync(ruleRoot, "docs/LEAD_RULES.md", { deadlineAt: ruleDeadlineAt }) : Promise.resolve(undefined),
          needAgentsRule ? readProjectRuleWithRemoteAsync(ruleRoot, "AGENTS.md", { deadlineAt: ruleDeadlineAt }) : Promise.resolve(undefined),
        ]);
        const prefix = injectedPrefix(
          role, cwd, vibeMode, isHubBuddy || isHubLead, fromLaneCrunch, spawnTeam?.studioEnabled === true, workerPrefixArm || (trialUnit ? "core" : ""),
          {
            teamId: spawnTeamId,
            ...(spawnTeam ? { gameProject: spawnTeam.gameProject === true } : {}),
            roleKey: spawnRoleKey,
            preloadedLeadRule,
          },
        );
        const profileNotes = isHubBuddy ? "" : dedupeNotesAgainst((matchedProfile?.notes ?? "").trim(), prefix);
        let bootPluginChars = 0;
        let bootBriefChars = 0;
        let bootArtifactChars = 0;
        if (renderedArm === "core" && !workerPrefixArm && !trialLabeled) {
          next.systemPrompt = rawSysPrompt.replace(CORE_WORKER_RULES, () => EVERYONE_LAYER);
          changed = true;
        }
        if (prefix && !renderedArm) {
          bootPluginChars = prefix.length;
          // idea-562: the git snapshot is only injected here, so it is only taken here.
          const gitState = await inspectGitSpawnState(cwd, { timeoutMs: deps.gitSpawnTimeoutMs });
          st.mark("git-spawn-state");
          const parts = composeSpawnPromptParts(prefix, profileNotes, rawSysPrompt, gitState);
          next.systemPrompt = parts.join("\n\n");
          changed = true;
          const where = teamOf(envOrReqLabels, cwd);
          if (where) {
            try {
              appendLog(where.team, {
                agent: "plugin",
                lane: where.lane,
                type: "metric",
                text: `prompt-injection role=${role} provider=${finalProvider} chars=${prefix.length}`,
              });
            } catch (err) {
              log(`metric write failed: ${err}`);
            }
          }
        }

        st.mark("layer-prompt");
        // Project rule file (AGENTS.md / CLAUDE.md / GEMINI.md) for providers that do not load it natively.
        // Placed after VS rules so project content never replaces them, and recomputed per provider so
        // retries/failovers never duplicate or carry a stale block.
        {
          const sysBefore = String(next.systemPrompt ?? rawSysPrompt ?? "");
          const after = applyProjectRulesBlock(sysBefore, cwd, finalProvider, preloadedAgentsRule);
          if (after !== sysBefore) {
            next.systemPrompt = after;
            changed = true;
          }
        }
        // Every Buddy starts from its lane brief, even when spawned by Roster or the
        // legacy board (whose boot prompt never loads docs/brainstorm/<lane>.md).
        if (role === "brainstorm") {
          // Never guess the lane from cwd: a spawn from inside another lane's worktree got that lane's brief.
          const briefLane = (reqLabels.orphan === "1" ? "" : callerLane || env?.VS_LANE || "").trim();
          const marker = briefBeginMarker(briefLane);
          const reqPrompt = String((request as any).prompt ?? (request as any).initialPrompt ?? "");
          const currentSys = String(next.systemPrompt ?? rawSysPrompt ?? "");
          // VS's own restart path (server/brainstorm.mjs) already puts the brief in the first prompt.
          const fromVsRestart = Boolean(reqLabels["vs.restarted-from"]) || env?.VS_BRIEF_INLINE === "1";
          if (briefLane && !fromVsRestart && !currentSys.includes(marker) && !reqPrompt.includes(marker)) {
            const briefRoot = deps.briefRoot ?? briefRootFor(reqLabels.team || env?.VS_TEAM || "", briefLane, REPO_ROOT);
            const block = laneBriefBlock(briefRoot, briefLane);
            if (block) {
              next.systemPrompt = [currentSys.trim(), block].filter(Boolean).join("\n\n");
              changed = true;
              bootBriefChars = block.length;
              const where = teamOf(reqLabels, cwd);
              if (where) {
                try {
                  appendLog(where.team, {
                    agent: "plugin",
                    lane: briefLane,
                    type: "metric",
                    text: `brief-injected: lane=${briefLane} chars=${block.length}${/You are the Brainstorm chat for/.test(reqPrompt) ? " source=legacy-board" : ""}`,
                  });
                } catch (err) {
                  log(`brief metric write failed: ${err}`);
                }
              }
            }
          }
        }

        st.mark("lane-brief");
        // Durable lane artifacts (docs/lanes/<lane>/SPEC.md + TASKS.json) ride along on every
        // spawn — brainstorm, lead and worker alike — so provider switches and restarts never
        // lose the lane's source of truth.
        const artifactLane = (reqLabels.orphan === "1" ? "" : callerLane || env?.VS_LANE || spawnLoc?.lane || "").trim();
        if (artifactLane) {
          const currentSys = String(next.systemPrompt ?? rawSysPrompt ?? "");
          const artMarker = "<!-- vibesquad:lane-artifact:begin lane=";
          if (!currentSys.includes(artMarker)) {
            const briefRoot = deps.briefRoot ?? briefRootFor(reqLabels.team || env?.VS_TEAM || spawnTeamId || "", artifactLane, REPO_ROOT);
            const artBlock = laneArtifactBlock(briefRoot, artifactLane);
            if (artBlock) {
              next.systemPrompt = [currentSys.trim(), artBlock].filter(Boolean).join("\n\n");
              changed = true;
              bootArtifactChars = artBlock.length;
            }
          }
        }

        // Squad direction applies even on lanes without artifacts (including workers, when set). Refresh it on reused prompts.
        if (role === "lead" || role === "brainstorm" || role === "worker") {
          const currentSys = String(next.systemPrompt ?? rawSysPrompt ?? "");
          const line = directionLine(spawnTeam?.direction);
          const clean = currentSys.replace(/^<!-- vibesquad:direction -->\r?\nDirection: .*$/gm, "");
          if (line || clean !== currentSys) {
            const block = line ? `<!-- vibesquad:direction -->\n${line}` : "";
            next.systemPrompt = [clean.trim(), block].filter(Boolean).join("\n\n");
            bootArtifactChars += block.length;
            changed = true;
          }
        }
        st.mark("lane-artifacts");
        // Lessons digest (server/lessons.mjs): `vs lesson add` entries reach every spawn, lane-scoped
        // and capped. A read failure must never break the spawn: log it, append nothing, still strip stale blocks.
        // Any digest already in the incoming prompt (e.g. a legacy global one) is replaced by the
        // block recomputed for the resolved lane, or removed when that lane has no tagged lessons.
        {
          const sysBefore = String(next.systemPrompt ?? rawSysPrompt ?? "");
          const stripped = sysBefore.replace(/\n*<!-- vibesquad:lessons:begin -->[\s\S]*?<!-- vibesquad:lessons:end -->\n*/g, "\n\n").trim();
          let lessonsBlock = "";
          let readOk = true;
          try {
            // A registered alias (`bug`) resolves to its lane id (`bug-chaser`) so lane lessons match.
            const lessonLane = (artifactLane && findLaneInRegistry(artifactLane, currentTeams(), spawnTeamId)?.lane?.id) || artifactLane;
            lessonsBlock = lessonsDigestBlock({ lane: lessonLane, team: spawnTeamId, role });
          } catch (err) {
            log(`lessons digest skipped: ${err}`);
            readOk = false; // a failed read appends nothing, but a stale inherited block is still stripped
          }
          if (!readOk) lessonsBlock = "";
          if (lessonsBlock || stripped !== sysBefore.trim()) {
            const after = [stripped, lessonsBlock].filter(Boolean).join("\n\n");
            if (after !== sysBefore) {
              next.systemPrompt = after;
              changed = true;
            }
          }
        }

        // idea-2895: volatile git snapshot after the stable blocks above (prefix cache).
        {
          const sys = String(next.systemPrompt ?? rawSysPrompt ?? "");
          const placed = placeGitStateLast(sys);
          if (placed !== sys) {
            next.systemPrompt = placed;
            changed = true;
          }
        }

        st.mark("lessons-digest");
        // B2: one `boot-size` metric per boot, measured on the final assembled prompt (prefix + notes + brief + artifacts).
        // A VS Buddy restart already logged its own boot-size in brainstorm.mjs: log once per boot.
        const bootLoggedByVs = role === "brainstorm" && (Boolean(reqLabels["vs.restarted-from"]) || env?.VS_BRIEF_INLINE === "1");
        // usa-128 E1: one pre-spawn correlation key per boot (metadata only: a label + the boot-size line, never prompt text).
        const spawnKey = `sk-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        // Same carrier as vs.route / vs.work-id: request labels (VS create puts labels there, config.labels may be absent).
        let spawnKeyStamped = false;
        if (!(nextReqLabels ?? reqLabels)["vs.spawn-key"]) {
          nextReqLabels = { ...(nextReqLabels ?? reqLabels), "vs.spawn-key": spawnKey };
          spawnKeyStamped = changed = true;
        }
        if (config.labels && !(config.labels as Record<string, unknown>)["vs.spawn-key"]) {
          next.labels = { ...(next.labels ?? config.labels), "vs.spawn-key": spawnKey };
          changed = true;
        }
        // idea-3938: stamp the hash of the rendered shared-rules block so long-lived agents get a
        // one-time refresh note when shared rules change across resumes, compactions, or server restarts.
        if (shouldRefreshRulesForRole({
          role,
          profile: requestedProfileName || matchedProfile?.name,
          roleKey: spawnRoleKey,
          labels: nextReqLabels ?? reqLabels,
        })) {
          const stampedArm =
            renderedArm === "full"
              ? ""
              : renderedArm === "core"
                ? (workerPrefixArm || trialLabeled ? "core" : "")
                : (workerPrefixArm || (trialUnit ? "core" : ""));
          const rulesHash = hashRulesBlock(sharedRulesBlock(
            role,
            cwd,
            vibeMode,
            isHubBuddy || isHubLead,
            fromLaneCrunch,
            spawnTeam?.studioEnabled === true,
            stampedArm,
            {
              teamId: spawnTeamId,
              ...(spawnTeam ? { gameProject: spawnTeam.gameProject === true } : {}),
              roleKey: spawnRoleKey,
            },
          ));
          if ((nextReqLabels ?? reqLabels)[RULES_HASH_LABEL] !== rulesHash) {
            nextReqLabels = { ...(nextReqLabels ?? reqLabels), [RULES_HASH_LABEL]: rulesHash };
            changed = true;
          }
          if (config.labels && (next.labels ?? config.labels)[RULES_HASH_LABEL] !== rulesHash) {
            next.labels = { ...(next.labels ?? config.labels), [RULES_HASH_LABEL]: rulesHash };
            changed = true;
          }
        }
        if (!bootLoggedByVs && (next.systemPrompt || rawSysPrompt)) {
          const where = teamOf(envOrReqLabels, cwd);
          if (where) {
            try {
              const firstPromptText = String((request as any).prompt ?? (request as any).initialPrompt ?? "");
              appendLog(where.team, { agent: "plugin", lane: where.lane, type: "metric", text: bootSizeMetric(role, String(next.systemPrompt ?? rawSysPrompt ?? "").length, {
                provider: finalProvider,
                lane: where.lane || explicitLane,
                sys: rawSysPrompt.length,
                plugin: bootPluginChars,
                artifact: bootArtifactChars,
                brief: bootBriefChars,
                first: firstPromptText.length,
                ...measureFirstPromptParts(firstPromptText),
                spawnKey: String((nextReqLabels ?? reqLabels)["vs.spawn-key"] ?? (next.labels as Record<string, unknown> | undefined)?.["vs.spawn-key"] ?? spawnKey),
              }) });
            } catch (err) {
              log(`boot-size metric write failed: ${err}`);
            }
          }
        }
        if (leanApplies(next.provider ?? provider, env)) {
          next.providerOptions = leanProviderOptions(next.providerOptions, role);
          changed = true;
        }

        // Turn-1 `vs` CLI commands need the role/lane/team in env immediately, before the
        // agent exists (agent.created runs later). Propagate only what isn't already set.
        const nextEnv: Record<string, string> = { ...(env ?? {}) };
        let envChanged = false;
        if (failoverProfileName && nextEnv.VS_PROFILE && nextEnv.VS_PROFILE !== failoverProfileName) {
          nextEnv.VS_PROFILE = failoverProfileName;
          envChanged = true;
        }
        // P5c: a role-name spawn's env names the role label ("implement" -> "Implement"), as its labels do.
        if (roleRoute && nextEnv.VS_PROFILE && nextEnv.VS_PROFILE !== String(roleRoute.profile.name)) {
          nextEnv.VS_PROFILE = String(roleRoute.profile.name);
          envChanged = true;
        }
        if (role && !nextEnv.VS_ROLE) {
          nextEnv.VS_ROLE = role;
          envChanged = true;
        }
        if (spawnTeamId && !nextEnv.VS_TEAM) {
          nextEnv.VS_TEAM = spawnTeamId;
          envChanged = true;
        }
        if (explicitLane && !nextEnv.VS_LANE) {
          nextEnv.VS_LANE = explicitLane;
          envChanged = true;
        }
        if (envChanged) changed = true;

        // idea-1517 H1 (rn-946125579299): the one final invariant every Review route passes through (role, old name, title
        // match, failover, profile-override / VS_PROFILE_OVERRIDE keeping the caller's provider/model, provider pins): the
        // provider/model the spawn actually runs on is never the writer's family. Fails closed whatever path got here.
        // A claude-cross stamp is the hook's alone: drop any copy the request carried; the grant below re-stamps it.
        if (nextReqLabels && CLAUDE_CROSS_LABEL in nextReqLabels) {
          delete nextReqLabels[CLAUDE_CROSS_LABEL];
          changed = true;
        }
        const { model: finalModel, family: finalFam, pool, role: key } = admission;
        // H2 (idea-2992): when a standing window carries model=, verify the FINAL resolved launch model matches it.
        if (pendingWindowModelCheck) {
          const { requiredModel, grant, auditLabels, assignedTeam, assignedLane } = pendingWindowModelCheck;
          const mismatch = !finalModel || finalModel !== requiredModel;
          const detail = mismatch
            ? (!finalModel
                ? `resolved launch model is empty; standing window requires model=${requiredModel}`
                : `resolved launch model ${finalModel} does not match standing window model=${requiredModel}`)
            : "";
          const finalGrant: Record<string, string> = mismatch
            ? { caller: grant.caller, reason: grant.reason, auth: "", ref: "", cause: "invalid-decision", detail }
            : { caller: grant.caller, reason: grant.reason, auth: grant.auth, ref: grant.ref, cause: "" };
          logProfileMetric(
            { ...auditLabels, team: assignedTeam }, cwd,
            reviewOverrideMetric(finalGrant, admission.provider, finalModel, assignedLane),
            [finalGrant.caller], { ...finalGrant, provider: admission.provider, model: finalModel },
          );
          if (mismatch) throw reviewOverrideRefusal("invalid-decision", detail);
        }
        // M2 (idea-2992): pass the hook's checked team/lane scope to the runner so spawnMetaForAgent
        // refuses the spawn if the caller moved lanes/teams before dispatch.
        if (reviewOverrideScope) {
          nextReqLabels = {
            ...(nextReqLabels ?? reqLabels),
            "vs.override-team": reviewOverrideScope.team,
            "vs.override-lane": reviewOverrideScope.lane,
          };
          changed = true;
        }
        if (ROUTE_POOLS[pool]?.budgetRequired) {
          const warning = await checkPoolBudget(pool, undefined, finalModel);
          if (warning) {
            logProfileMetric(reqLabels, cwd, "spawn: pool=" + pool + " " + warning, reqAgentId ? [reqAgentId] : []);
            nextReqLabels = { ...(nextReqLabels ?? reqLabels), [ROUTE_LABEL]: ((nextReqLabels ?? reqLabels)[ROUTE_LABEL] || "") + " " + warning };
            changed = true;
          }
          // An unregistered alias may have no price or mode ceiling.
          if (admission.row?.pool !== pool || admission.row.id !== finalModel || (admission.review && admission.row.status !== "active"))
            throw spillRefusal(key, { [pool]: "inactive-or-role-tier" });
        }
        if (isRegionGated(finalModel)) {
          throw spillRefusal(requestedProfileName || "spawn", { [finalModel]: "region-blocked" }, "region-blocked");
        }
        if (admission.review && reviewModelRequiresTierA(finalModel, admission.stakes) &&
            !reviewPinCovers(authorizedReviewPins, finalModel)) refuseTierAReviewModel(finalModel);
        if (launchModel === null ||
            (admission.replaceModel && availableSpawnModel(launch.provider, finalModel, next.thinkingOptionId) === null)) {
          // idea-3109 r8 M1: a model that is turned off refuses as off (MODEL_DISABLED), ahead of catalog availability.
          const offMode = effectiveModelMode(admission.provider, finalModel);
          if (offMode === "off") {
            const reason = effectiveProviderMode(pool) === offMode ? "provider-disabled" : "model-disabled";
            throw routingModeRefusal(key, `${pool}/${finalModel}`, reason, offMode);
          }
          throw spillRefusal(requestedProfileName || "spawn", { [launch.provider]: "model-unavailable" }, "model-unavailable");
        }
        // idea-3384 (owner rule ny-4313066e): a scheduler Review needs another family only at tierA-security. Below that it
        // takes the same-family line through the claude-cross check below. An unknown writer or reviewer family always waits.
        if (reqLabels["vs.scheduler-attempt"] && admission.review &&
            (!reviewWriter?.families.length || reviewWriter.unresolved || !finalFam ||
              (needsIndependent && (reviewWriter.families.includes(finalFam) ||
                admission.possibleFamilies.some((f: string) => reviewWriter!.families.includes(f)))))) {
          throw reviewWriterRefusal("Scheduler requires an independent reviewer");
        }
        if (admission.review && reviewWriter?.families.length) {
          const finalMaybeWriter = admission.possibleFamilies.filter((f: string) => reviewWriter!.families.includes(f));
          const pinned = [admission.provider, finalModel].filter(Boolean).join("/") || finalFam || "unknown";
          const onWriter = finalFam && reviewWriter.families.includes(finalFam);
          if (needsIndependent && (!finalFam || finalMaybeWriter.length || (onWriter && !waiver))) {
            logReviewerIneligible(finalFam, "refused");
            const promiseContext = await resolvePromiseContext(reviewWriter.families);
            const note = formatPromiseScopeNote(promiseContext, reviewWriter.families);
            for (const pm of formatPromiseScopeMetrics(promiseContext, reviewWriter.families)) {
              logProfileMetric(reqLabels, cwd, pm.text, pm.refs);
            }
            const waiverHint = finalFam && !finalMaybeWriter.length && onWriter && !waiver ? tierAWaiverHint() : "";
            throw reviewWriterRefusal(
              `Tier A requires an independent reviewer (writer=${reviewWriter.families.join("+")})${note ? `\n${note}` : ""}${waiverHint ? `\n${waiverHint}` : ""}`,
            );
          }
          const callerPinnedReview = Boolean(
            keepCaller ||
            legacyReviewPinned ||
            (roleRoute ? Boolean(roleRoute.override && !roleRoute.override.hopped) : (Boolean(rawPin) || !wasExplicit)),
          );
          const pairVerdict = onWriter && !waiver && pairAllowedNow(admission.stakes) &&
            admission.possibleFamilies.every((f: string) => reviewWriter!.families.includes(f))
            ? pairJudge(finalFam, finalModel, admission.stakes)
            : null;
          const verdict = pairVerdict?.ok
            ? pairVerdict
            : onWriter
              ? crossJudge(finalFam, finalModel, admission.stakes, { allowReserved: !callerPinnedReview })
              : null;
          if (verdict?.ok) {
            // idea-1798 claude-cross (B3: cross-line, any family) / idea-3583 pair cross-review: allowed.
            // rn-3420d9683a8e M5: the spot-check targets the branch the reviewer reads (its worktree), not a branch label.
            const tipBranch = String(reviewWriter.tipBranch || reviewWriter.branch || "");
            const tips = reviewWriter.tips ?? {};
            let tip = tips[tipBranch] ?? "";
            if (!tip && tipBranch) {
              const r = await gitExecOffLoop(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${tipBranch}^{commit}`], 3000).catch(() => null);
              const out = String(r?.ok ? r.out ?? "" : "").trim();
              if (/^[0-9a-f]{40,64}$/.test(out)) tip = out;
            }
            if (verdict.mode === "pair" && risk?.tip) tip = risk.tip;
            waived = verdict.mode === "waived";
            paired = verdict.mode === "pair";
            if (needsIndependent && !(waived && waiver)) throw new Error("Tier A requires an independent reviewer");
            const scopeParts = String(reviewWriter.scope ?? "").split("+").filter(Boolean);
            const scope = scopeParts.length && scopeParts.every((p) => p === "range") ? "range" : reviewWriter.scope || "branch";
            const info = {
              family: finalFam,
              reviewer: verdict.reviewer,
              // idea-2217: mode=self = a binding same-model review; idea-3583: mode=pair = full-range pair cross-review.
              mode: verdict.mode,
              model: finalModel,
              writers: waived || paired ? reviewWriter.families : crossData(finalFam).writerModels,
              scope: waived && waiver ? `waiver:${waiver.id}` : paired ? "range" : scope,
              branch: tipBranch,
              tip,
            };
            // A waiver is only audited once all gates pass. Never cache it under a reusable title/cwd.
            if (!waived) logProfileMetric(reqLabels, cwd, claudeCrossMetricText(info), reqAgentId ? [reqAgentId] : []);
            const crossText = claudeCrossLabelText(info);
            if (waived || paired || (request as any).labels) {
              nextReqLabels = { ...(nextReqLabels ?? reqLabels), [CLAUDE_CROSS_LABEL]: crossText };
              changed = true;
            }
            if (!waived && !paired) claudeCrossSpawns.set(reqAgentId || `${title}::${cwd}`, { text: crossText, at: Date.now() });
          } else if (verdict) {
            const name = requestedProfileName || matchedProfile?.name || "Review";
            const promiseContext = await resolvePromiseContext(reviewWriter.families);
            let text: string;
            if (callerPinnedReview) {
              text = formatReviewWaits({ writer: reviewWriter.families, pinned, crossReason: verdict.reason, family: finalFam, promiseContext });
            } else {
              const { reservedOn, reservedReasons } = crossReservedNow(admission.stakes);
              const cappedPeers = crossCaps.filter((f) => !ROUTE_POOLS[f] && !crossWriterRoute.has(f));
              const disabledPeers = [...crossDisabled].filter((f) => !ROUTE_POOLS[f] && !crossWriterRoute.has(f));
              const waits = splitReviewWaits(
                [...cappedPeers, ...disabledPeers, ...reservedOn],
                reservedReasons,
                reviewAvailability,
              );
              const uncapped = /^uncapped:(.+)$/.exec(String(verdict.reason ?? ""))?.[1]?.split("+").filter(Boolean) ?? [];
              const cleared = uncapped.filter((f) => !waits.reservedOn?.includes(f));
              const structuralReasons = cleared.length
                ? {
                    ...(waits.structuralReasons ?? {}),
                    ...Object.fromEntries(cleared.map((f) => [f, "independent peer now available (dispatch lease cleared)"])),
                  }
                : waits.structuralReasons;
              text = formatReviewWaits({
                ...waits,
                ...(structuralReasons ? { structuralReasons } : {}),
                ...reviewCapInfo(waits.waitingOn ?? []),
                independent: needsIndependent,
                writer: reviewWriter.families,
                pinned: "",
                crossReason: verdict.reason,
                family: finalFam,
                promiseContext,
              });
            }
            const promiseTag = reviewWriter.scope === "promise" ? " scope=promise" : "";
            logProfileMetric(reqLabels, cwd, `review-writer: refused ${name} writer=${reviewWriter.families.join("+")} source=${reviewWriter.source}${promiseTag} final=${pinned}${keepCaller ? " profile-override" : ""}`, []);
            for (const pm of formatPromiseScopeMetrics(promiseContext, reviewWriter.families)) {
              logProfileMetric(reqLabels, cwd, pm.text, pm.refs);
            }
            throw reviewWriterRefusal(`refused ${name} spawn: ${text}`);
          } else if (finalMaybeWriter.length) {
            const name = requestedProfileName || matchedProfile?.name || "Review";
            const promiseContext = await resolvePromiseContext(reviewWriter.families);
            const text = formatReviewWaits({ writer: reviewWriter.families, pinned, promiseContext });
            const promiseTag = reviewWriter.scope === "promise" ? " scope=promise" : "";
            logProfileMetric(reqLabels, cwd, `review-writer: refused ${name} writer=${reviewWriter.families.join("+")} source=${reviewWriter.source}${promiseTag} final=${pinned} reviewer-family-unknown maybe=${finalMaybeWriter.join("+")}${keepCaller ? " profile-override" : ""}`, []);
            for (const pm of formatPromiseScopeMetrics(promiseContext, reviewWriter.families)) {
              logProfileMetric(reqLabels, cwd, pm.text, pm.refs);
            }
            throw reviewWriterRefusal(`refused ${name} spawn: ${text}`);
          }
        }

        // Recheck the actual route with the runner identity, never the request labels.
        const studioCaller = await reviewCaller?.();
        const requestedTeam = spawnTeamId || envOrReqLabels.team;
        const callerTeam = studioCaller?.kind === "agent" ? studioCaller.team : undefined;
        const studioTeam = studioCaller?.kind === "agent"
          ? (callerTeam ? teamIdOf(callerTeam, currentTeams()) : UNASSIGNED_TEAM_ID)
          : requestedTeam;
        if (callerTeam) assertTeamCanStart(callerTeam, REPO_ROOT);
        assertTeamCanStart(requestedTeam, REPO_ROOT);
        // idea-3135 M2: presence, not truthiness. false/0/"   " are supplied (invalid) refs the gate refuses.
        const labelPromise = reqLabels["vs.promise-ref"];
        const studioPromise = promiseRefSupplied(labelPromise) ? labelPromise : env?.VS_PROMISE_REF;
        // idea-3135 r2 M1: a workId the MCP preflight inferred for a plain dispatch is not caller-supplied.
        // Re-run the plain-dispatch check (spend cap still refuses) so a race that moved that work out of
        // `active` cannot turn the plain dispatch into a slot-gated NO_STUDIO_SLOT refusal.
        const inferredWork = !promiseRefSupplied(studioPromise) &&
          (reqLabels[WORK_ID_INFERRED_LABEL] === "1" || env?.[WORK_ID_INFERRED_ENV] === "1");
        const studioWork = await assertStudioSpawnLocked({
          callerRole: studioCaller?.role, callerTeam: studioCaller?.team, callerLane: studioCaller?.lane,
          callerIsHub: studioCaller?.overlord || undefined, callerTeams: currentTeams(),
          profile: writerTarget, targetRole: key,
          tier: admission.tier, model: finalModel || "", requestedModel: routeOverride?.model || rawCallerModel || undefined,
          team: studioTeam, lane: crunchLane || spawnLoc?.lane,
          role, kind: kindRaw, workId: inferredWork ? undefined : reqLabels["vs.work-id"] || env?.VS_WORK_ID,
          promiseRef: studioPromise, dispatchAttempt: reqLabels["vs.scheduler-attempt"],
          // F2 r1 (H1): the controller run the scheduler granted this attempt under; the gate refuses CONTROLLER_STALE.
          controllerRun: reqLabels["vs.scheduler-attempt"] ? reqLabels["vs.controller-run"] ?? null : undefined,
          // Scheduler state lives in home. Leave the artifact checkout to the lane registry.
          homeDir: baseDir(), rootDir: REPO_ROOT,
        });
        // Check the canonical launch target again after every override and
        // stakes rewrite. Profile-derived fields and failover hops are automatic.
        const routingMode = effectiveModelMode(admission.provider, finalModel);
        const directPick = !wasExplicit && !(leadGuardOn && !leadPinTrusted) && Boolean(rawCallerModel || routeOverride || provider.includes("/"));
        // idea-3109 r7 M1: the explicit model pin failover judged by explicit eligibility is explicit here too.
        const pinnedModel = !legacyFailedOver && Boolean(explicitModelPin) &&
          migrateProviderModelId(admission.provider, finalModel) === explicitModelPin;
        const explicitPick = !reqLabels.schedule && (keepCaller || pinnedModel ||
          (!legacyFailedOver && !roleRoute?.override?.hopped && (roleRoute?.override || directPick)));
        if (routingMode === "off" || (routingMode === "manual-only" && !explicitPick)) {
          const reason = effectiveProviderMode(pool) === routingMode ? "provider-disabled" : "model-disabled";
          throw routingModeRefusal(key, `${pool}/${finalModel}`, reason, routingMode);
        }
        if (!admissionRoleFits(admission)) {
          throw spillRefusal(key, { [pool]: "inactive-or-role-tier" });
        }
        // M3 (idea-2992): enforce the Tier A weakest-line floor on the final review model for pinned/override spawns too.
        if (admission.review && (admission.tier === "top" || admission.stakes === "tierA" || risk?.elevated) && isWeakestReviewLine(pool, finalModel)) {
          throw spillRefusal(key, { [pool]: "inactive-or-role-tier" });
        }
        if (!supportsRequestModality(admission.row, admission.modality)) {
          throw spillRefusal(key, { [pool]: "modality" });
        }
        // Legacy names and caller overrides can change the writer after the
        // role walk. Check the actual launch before reserving a slot.
        let reliesOnWaiver = false;
        const writerRoles = { roles: liveRoles(loadStoredProfiles()) };
        if (REVIEWABLE_ROLES.has(key) || isWriterRole(writerTarget, writerRoles)) {
          const coverage = writerReviewAdmission(finalFam, {
            allowSameFamily: Boolean(writerWaiver),
            ...writerRoles, stakes: admission.stakes, caps: {}, usageList,
          });
          if (coverage.reason) refuseSpawnRoute(reviewerRefusal(finalFam, coverage.reason, { pinnedReviewers: coverage.pinnedReviewers }));
          reliesOnWaiver = Boolean(coverage.waived);
          if (coverage.selfReview) {
            // idea-2951: ordinary work starts without an independent reviewer. Its Review takes the
            // cross-line / binding self-review path, which queues the cross-family spot-check.
            nextReqLabels = { ...(nextReqLabels ?? reqLabels), [REVIEW_ADMISSION_LABEL]: "self-review" };
            next.labels = { ...(next.labels ?? config.labels), [REVIEW_ADMISSION_LABEL]: "self-review" };
            changed = true;
            logProfileMetric(reqLabels, cwd, `review-admission: admitted writer=${finalFam} stakes=${admission.stakes} ` +
              `reason=${coverage.independentReason} mode=self-review spot-check=after-merge`, reqAgentId ? [reqAgentId] : []);
          }
        }
        if (studioWork || (role === "worker" && studioPromise)) {
          const brief = buildWorkerBrief(studioWork, {
            homeDir: baseDir(), rootDir: REPO_ROOT, project: spawnTeamId || envOrReqLabels.team || studioCaller?.team,
            lane: crunchLane || spawnLoc?.lane, promiseRef: studioPromise,
          });
          if (brief) {
            next.systemPrompt = [next.systemPrompt ?? rawSysPrompt, defangPromptFences(brief)].filter(Boolean).join("\n\n");
            changed = true;
          }
        }
        if (studioWork) {
          nextReqLabels = { ...(nextReqLabels ?? reqLabels), "vs.work-id": studioWork };
          next.labels = { ...(next.labels ?? config.labels), "vs.work-id": studioWork };
          nextEnv.VS_WORK_ID = studioWork;
          envChanged = changed = true;
        } else if (inferredWork) {
          // The inferred work is no longer attachable (left `active`): spawn as a plain dispatch, untracked.
          const { "vs.work-id": _w, [WORK_ID_INFERRED_LABEL]: _i, ...restReq } = nextReqLabels ?? reqLabels;
          nextReqLabels = restReq;
          const cfgLabels = next.labels ?? config.labels;
          if (cfgLabels) {
            const { "vs.work-id": _cw, [WORK_ID_INFERRED_LABEL]: _ci, ...restCfg } = cfgLabels;
            next.labels = restCfg;
          }
          delete nextEnv.VS_WORK_ID;
          delete nextEnv[WORK_ID_INFERRED_ENV];
          envChanged = changed = true;
        }
        if (pool && admission.reserve) {
          const q = poolQuota(pool, usageList, {
            ignoreDiskCaps: true, role: admission.role,
            explicitPick: Boolean(explicitPick || (legacyReviewPinned && !reqLabels.schedule)),
          });
          const noticeKey = JSON.stringify([reqLabels.team || env?.VS_TEAM, routeLane, key]);
          dispatch.lease = await slots.reserve(pool, key, q, undefined, noticeKey);
        }
        // Slot acquisition can yield to a competing reviewer or expiry. Recheck
        // the original object, authenticated caller, checkout and resolved lane.
        if (reliesOnWaiver && (!writerWaiver || writerWaiver.team !== spawnTeamId ||
            writerWaiver.lane !== (crunchLane || spawnLoc?.lane) ||
            await matchReviewWaiver(reviewWaivers, {
              reviewCaller: async () => studioCaller, labels: reqLabels, env, cwd, review: null,
            }) !== writerWaiver)) refuseSpawnRoute(reviewerRefusal(finalFam, "no-independent-reviewer"));
        if (callerTeam) assertTeamCanStart(callerTeam, REPO_ROOT);
        assertTeamCanStart(requestedTeam, REPO_ROOT);
        if (admission.replaceModel) {
          next.model = finalModel;
          changed = true;
        }
        // H1 (idea-2992) / idea-3024: carry the server-attested model, routed effort, and Tier A floor result
        // on the spawn record so the runner can block pre-launch model/effort changes, verify at queued first
        // launch, and check adapter-reported concrete model variants at session start.
        const attestedReview = admission.review && Boolean(finalModel);
        const precheckLane = String(crunchLane || spawnLoc?.lane || reqLabels.lane || env?.VS_LANE || "").trim();
        if (attestedReview) {
          const tierA = /^tierA/i.test(String(admission.stakes ?? "")) || Boolean(risk?.elevated);
          const attestedFamily = normalizeProviderFamily(launch.provider);
          const attestedRunner = ROUTE_POOLS[attestedFamily]?.runner ?? attestedFamily;
          const inlineEffortOf = (modelId: string): string => {
            const s = String(modelId ?? "").trim();
            if (!s) return "";
            if (providerUsesThinkingSuffixes(attestedRunner)) return splitThinkingSuffix(s).effort ?? "";
            const bracket = /^(.+)\[([^[\]\s]+)\]$/.exec(s);
            return bracket ? bracket[2].toLowerCase() : "";
          };
          let attestedEffort = String(next.thinkingOptionId ?? "").trim().toLowerCase();
          if (!attestedEffort) attestedEffort = inlineEffortOf(finalModel);
          if (!attestedEffort) {
            const advertised = (cachedModelLists() as Record<string, { models?: Array<{ id?: string; modelId?: string }> }>)[attestedRunner]?.models;
            if (advertised?.length) {
              const resolved = resolveModelRequest(migrateProviderModelId(attestedRunner, finalModel), advertised, "", attestedRunner);
              if (resolved) attestedEffort = inlineEffortOf(resolved);
            }
          }
          if (attestedEffort) {
            if (next.thinkingOptionId !== attestedEffort) {
              next.thinkingOptionId = attestedEffort;
              changed = true;
            }
          } else if (tierA) {
            throw Object.assign(
              new Error(`Tier A Review requires an explicit attested effort (could not determine default effort for ${finalModel})`),
              { spawnRefused: true, code: "ATTESTED_EFFORT_REQUIRED" },
            );
          }
          nextReqLabels = {
            ...(nextReqLabels ?? reqLabels),
            "vs.attested-model": finalModel,
            ...(attestedEffort ? { "vs.attested-effort": attestedEffort } : {}),
            "vs.attested-tier-a": tierA ? "pass" : "na",
          };
          if (!attestedEffort) delete nextReqLabels["vs.attested-effort"];
          if (tierA) {
            const gitRef = await readPrecheckGitRef(cwd);
            const reviewBranch = String(risk?.branch || reqLabels["vs.review-branch"] || reqLabels.branch || reqLabels.unit || reviewWriter?.branch || gitRef.branch || "").trim();
            const reviewTip = String(risk?.tip || reqLabels["vs.review-tip"] || gitRef.tip || "").trim();
            if (!hasCompletedPrecheck(cwd, reviewBranch, reviewTip)) {
              // idea-3050 (non-blocking per R0): advise running a cheap Pre-check before Tier A Review; never refuse.
              nextReqLabels["vs.precheck-gate"] = "advisory";
              if (config.labels) next.labels = nextReqLabels;
              log(
                `tierA-precheck-advisory: spawning Tier A Review (${finalModel}) without a completed Pre-check in ` +
                `cwd=${cwd || "unknown"} lane=${precheckLane || "unknown"} — run a cheap Pre-check ` +
                `(claude-haiku-5-5 / gemini-4-hydrogen-low) first (non-blocking)`,
              );
              logProfileMetric(
                reqLabels,
                cwd,
                `tierA-precheck-advisory: precheckGate=advisory lane=${precheckLane || "unknown"} cwd=${cwd || "unknown"} model=${finalModel} stakes=${admission.stakes || "tierA"}`,
                reqAgentId ? [reqAgentId] : [],
              );
            }
          }
          changed = true;
        }

        // Direct hook callers (e.g. scheduler dispatch) can already bind a
        // verdict range. Never overwrite it or mark it as Usage-only, since
        // toAgent hides the entire stamp. Keep delta labels for Usage.
        // Exclusions inferred from unverified identities are not writer attribution for Usage.
        const normalEvidence = !paired && risk?.stakes === "normal" && risk.tip && reviewWriter && !reviewWriter.unresolved &&
          !("vs.review-base" in reqLabels || "vs.review-tip" in reqLabels) &&
          isReviewerAgent({ labels: reqLabels, title, profile: requestedProfileName || matchedProfile?.name });
        if (normalEvidence && risk && reviewWriter) {
          nextReqLabels = { ...(nextReqLabels ?? reqLabels), ...reviewStamp(risk, reviewWriter.families), "vs.review-evidence": risk.narrowed ? "delta" : "usage" };
          if (config.labels) next.labels = nextReqLabels;
          next.systemPrompt = `${next.systemPrompt ?? ""}\n${TIP_TARGET_NOTE(risk.tip)}`;
          changed = true;
        }
        if (paired && risk?.tip && reviewWriter) {
          nextReqLabels = { ...(nextReqLabels ?? reqLabels), ...reviewStamp(risk, reviewWriter.families) };
          for (const key of REVIEW_RANGE_LABEL_KEYS) delete nextReqLabels[key];
          if (risk.capabilities.length) nextReqLabels[ROUTE_LABEL] = `${nextReqLabels[ROUTE_LABEL] ?? ""} risk-elevated=${risk.capabilities.join(",")}`.trim();
          if (config.labels) next.labels = nextReqLabels;
          next.systemPrompt = `${next.systemPrompt ?? ""}\nPair cross-review (mode=pair; writers=${reviewWriter.families.join("+")}): review the FULL ${risk.range.join(" ")} range, including every commit. ${TIP_TARGET_NOTE(risk.tip)}`;
          nextEnv.VS_STAKES = normalizeStakes(risk.stakes);
          changed = true;
        }
        if (!paired && risk?.elevated && risk.tip && reviewWriter) {
          nextReqLabels = { ...(nextReqLabels ?? reqLabels), ...reviewStamp(risk, reviewWriter.families) };
          // idea-3162/3148: a narrowed delta keeps its range label, so verifyReview never takes it as a full-promise attestation.
          if (!risk.narrowed) for (const key of REVIEW_RANGE_LABEL_KEYS) delete nextReqLabels[key];
          // rn-3e2c7f16c1ab H1: range labels are not meta-protected. The hook-only delta stamp keeps any tip PASS of this run
          // from gating a merge (verdict.mjs matchesStamp), even if the range label is later patched away.
          if (risk.narrowed) nextReqLabels["vs.review-evidence"] = "delta";
          else if (nextReqLabels["vs.review-evidence"] === "delta") delete nextReqLabels["vs.review-evidence"];
          if (risk.capabilities.length) nextReqLabels[ROUTE_LABEL] = `${nextReqLabels[ROUTE_LABEL] ?? ""} risk-elevated=${risk.capabilities.join(",")}`.trim();
          if (config.labels) next.labels = nextReqLabels;
          const addWaiverSettlement = (fn: (id?: string) => void | Promise<void>) => {
            const prev = dispatch.settleWaiver;
            dispatch.settleWaiver = prev
              ? async (id?: string) => { await prev(id); await fn(id); }
              : fn;
          };
          if (historyWaiver) {
            if (historyWaiver.team !== spawnTeamId || historyWaiver.lane !== (crunchLane || spawnLoc?.lane))
              throw new Error("Review writer-history waiver scope changed");
            addWaiverSettlement(await reviewWaivers.reserve(historyWaiver, {
              kind: "writer-history", team: spawnTeamId, lane: crunchLane || spawnLoc?.lane,
              branch: risk.branch, base: risk.base, tip: risk.tip,
              commits: usedWaivedCommits, writers: historyWaiver.writers,
            }));
            nextReqLabels["vs.review-history-waiver"] = formatHistoryWaiverStamp({
              id: historyWaiver.id, commits: usedWaivedCommits, writers: historyWaiver.writers,
              branch: risk.branch, tip: risk.tip,
            });
            if (config.labels) next.labels = nextReqLabels;
          }
          if (waived) {
            if (!waiver || waiver.team !== spawnTeamId || waiver.lane !== (crunchLane || spawnLoc?.lane))
              throw new Error("Review waiver scope changed");
            addWaiverSettlement(await reviewWaivers.reserve(waiver, {
              team: spawnTeamId, lane: crunchLane || spawnLoc?.lane, writerLabels: writerLabelsForWaiver,
              branch: risk.branch, base: risk.base, tip: risk.tip, family: finalFam, promiseRef: studioPromise,
            }));
          }
          // idea-3379: a tierA-invariant same-family review (mode=self/cross) is binding but not independent.
          const sameFamily = !waived && Boolean(finalFam) && reviewWriter.families.includes(finalFam);
          const duty = waived ? "Owner waived reviewer independence for this Tier A"
            : sameFamily ? "Binding same-family (no independent family is up; a cross-family spot-check follows the merge) Tier A requires"
            : "Tier A requires independent";
          next.systemPrompt = risk.narrowed
            ? `${next.systemPrompt ?? ""}\n${duty} review of the delta ${risk.range.join(" ")}. Review every commit in it, merges included. This is not a full-promise verdict. ${TIP_TARGET_NOTE(risk.tip)}`
            : `${next.systemPrompt ?? ""}\n${duty} full-promise review of ${risk.range.join(" ")}. Review every commit, including earlier rounds. ${TIP_TARGET_NOTE(risk.tip)}`;
          nextEnv.VS_STAKES = normalizeStakes(risk.stakes);
          envChanged = changed = true;
        }
        // rn-6bb883c49166 H1: every narrowed review carries the hook-only delta stamp, whatever its stakes route, so a delta
        // PASS never stands in for full-tip evidence (verdict.mjs matchesStamp).
        if (risk?.narrowed && (nextReqLabels ?? reqLabels)["vs.review-evidence"] !== "delta") {
          nextReqLabels = { ...(nextReqLabels ?? reqLabels), "vs.review-evidence": "delta" };
          if (config.labels) next.labels = nextReqLabels;
          changed = true;
        }
        // idea-2719 / idea-3175: a zero-commit atUpstream review carries the hook-only non-code stamp so a code PASS
        // from it never passes verifyReview or verdict.mjs (plan PASSes still work).
        if (risk?.nonCode && (nextReqLabels ?? reqLabels)["vs.review-evidence"] !== "non-code") {
          nextReqLabels = { ...(nextReqLabels ?? reqLabels), "vs.review-evidence": "non-code" };
          if (config.labels) next.labels = nextReqLabels;
          changed = true;
        }
        // idea-3958: supply server-resolved local refs in prompt and env so offline/sandboxed Reviews
        // never run `git ls-remote`, `git fetch`, or `gh`. Always clear caller-supplied VS_REVIEW_*
        // keys on every Review spawn unless this spawn injects verified refs.
        if (reviewSpawn) {
          const REVIEW_ENV_KEYS = ["VS_REVIEW_OFFLINE", "VS_REVIEW_TIP", "VS_REVIEW_BASE", "VS_REVIEW_RANGE", "VS_REVIEW_BRANCH"] as const;
          let clearedReviewEnv = false;
          for (const k of REVIEW_ENV_KEYS) {
            if (k in nextEnv) { delete nextEnv[k]; clearedReviewEnv = true; }
          }
          if (clearedReviewEnv) envChanged = changed = true;
          if (risk?.tip && !risk.nonCode) {
            const refsNote = formatOfflineReviewRefsNote(risk);
            if (refsNote) {
              next.systemPrompt = `${next.systemPrompt ?? ""}\n${refsNote}`;
              nextEnv.VS_REVIEW_OFFLINE = "1";
              nextEnv.VS_REVIEW_TIP = risk.tip;
              if (risk.base) nextEnv.VS_REVIEW_BASE = risk.base;
              const rangeStr = Array.isArray(risk.range) ? risk.range.filter(Boolean).join(" ") : "";
              if (rangeStr) nextEnv.VS_REVIEW_RANGE = rangeStr;
              if (risk.branch) nextEnv.VS_REVIEW_BRANCH = risk.branch;
              envChanged = changed = true;
            }
          }
        }
        // idea-3109 r16 H4/H5: THE final Lead model chokepoint, after catalog / effort resolution, ladder writes, registry
        // fallback (admission.replaceModel) and every stamp above. The runner re-checks the same rule (leadLaunchGuard) at
        // every launch from LEAD_PIN_LABEL, which only this trusted path stamps.
        // gap 4a: a title-only MCP create (no request labels) still returns the stamped labels.
        let leadRelabeled = false;
        if (leadGuardOn) {
          applyLeadGuard();
          const launched = String(next.model ?? "");
          // idea-3109 r17 H2: the mode check above judged finalModel; a guard rewrite since (e.g. Helium -> catalog Hydrogen
          // fallback -> Neon) must obey Settings too. Never launch an off model; manual-only needs the owner's own pin.
          if (launched && launched !== finalModel) {
            const leadMode = effectiveModelMode(admission.provider, launched);
            const ownerPinned = leadOwnerPins.some((p) => String(p ?? "").split("/").pop() === launched.split("/").pop());
            if (leadMode === "off" || (leadMode === "manual-only" && !ownerPinned)) {
              const reason = effectiveProviderMode(pool) === leadMode ? "provider-disabled" : "model-disabled";
              throw routingModeRefusal(key, `${pool}/${launched}`, reason, leadMode);
            }
          }
          const labelsNow: Labels = { ...(nextReqLabels ?? reqLabels) };
          let relabel = false;
          const pinned = isLeadHydrogen(launched) ? launched.split("/").pop() ?? "" : "";
          if (pinned && labelsNow[LEAD_PIN_LABEL] !== pinned) { labelsNow[LEAD_PIN_LABEL] = pinned; relabel = true; }
          if (!pinned && LEAD_PIN_LABEL in labelsNow) { delete labelsNow[LEAD_PIN_LABEL]; relabel = true; }
          // idea-3109 r16 H3: routing provenance. An untrusted caller's (Buddy) vs.profile-auto / vs.failover-from are dropped;
          // a live failover marks the pick automatic and records the choice it stands in for (an existing value wins; an
          // automatic default-chain pick invents none), so a successor / Resume re-resolves instead of keeping the fallback.
          if (!leadPinTrusted) {
            for (const k of [LEAD_PROFILE_AUTO_LABEL, FAILOVER_FROM_LABEL, LEAD_PROFILE_OWNER_LABEL, LEAD_MODEL_PICK_LABEL]) if (k in labelsNow) { delete labelsNow[k]; relabel = true; }
          }
          if (failoverOriginName) {
            if (!labelsNow[FAILOVER_FROM_LABEL] && labelsNow[LEAD_PROFILE_AUTO_LABEL] !== "1" && failoverOriginName !== labelsNow.profile) {
              labelsNow[FAILOVER_FROM_LABEL] = failoverOriginName;
              relabel = true;
            }
            if (labelsNow[LEAD_PROFILE_AUTO_LABEL] !== "1") { labelsNow[LEAD_PROFILE_AUTO_LABEL] = "1"; relabel = true; }
            // r18 H2: the launched fallback is not the owner's choice (vs.failover-from carries that).
            if (LEAD_PROFILE_OWNER_LABEL in labelsNow) { delete labelsNow[LEAD_PROFILE_OWNER_LABEL]; relabel = true; }
          }
          const bareLaunched = launched.split("/").pop() ?? "";
          if (bareLaunched) {
            for (const k of ["model", "vs.model"]) {
              if (labelsNow[k] !== undefined && labelsNow[k] !== bareLaunched) { labelsNow[k] = bareLaunched; relabel = true; }
            }
            const routeText = String(labelsNow[ROUTE_LABEL] ?? "");
            const fixedRoute = routeText.replace(/\bmodel=\S+/, `model=${bareLaunched}`);
            if (fixedRoute !== routeText) { labelsNow[ROUTE_LABEL] = fixedRoute; relabel = true; }
          }
          if (relabel) {
            nextReqLabels = labelsNow;
            if (config.labels) next.labels = labelsNow;
            leadRelabeled = changed = true;
          }
        }
        return changed
          ? {
              ...request,
              ...(nextReqLabels && ((request as any).labels || leadRelabeled || workerPrefixArm || trialUnit || normalEvidence || spawnKeyStamped || reviewOverrideScope || attestedReview || risk?.nonCode || risk?.elevated && risk.tip) ? { labels: nextReqLabels } : {}),
              config: next,
              ...(envChanged ? { env: nextEnv } : {}),
            }
          : undefined;
    };

    const releaseDispatch = async ({ agentId, failed }: { agentId: string; failed?: boolean }) => {
      await slots.finish(agentId, Boolean(failed)).catch(e => log(`dispatch release failed: ${e}`));
    };
    const handleArchivedSpecialist = async ({ agent, agentId, failed }: { agent?: any; agentId?: string; failed?: boolean }) => {
      const id = String(agentId || agent?.id || "").trim();
      if (id) await releaseDispatch({ agentId: id, failed });
      if (!id || !paseoApi) return;
      await trackSpecialistWork((async () => {
        const s = agent?.labels ? (agent as AgentSnap) : await snap(paseoApi, id).catch(() => null);
        if (!s) return;
        const labels = s.labels ?? {};
        if (isDigestAgent(labels) || effectiveAgentRole({ labels }) !== "worker") return;
        if (String(labels["vs.scheduler-attempt"] ?? "").trim()) return;
        const spScope = specialistScopeFor(labels, s.cwd);
        if (!spScope) return;
        const team = (labels.specialistTeam ? getSpecialistTeam(spScope, labels.specialistTeam, { homeDir: baseDir() }) : null)
          ?? findOpenSpecialistTeamForAgent(spScope, id, { homeDir: baseDir() });
        if (!team || team.state === "closed") return;
        if (!await isPureChatOwnedTeam(team, (peerId: string) => snapStrict(paseoApi!, peerId), { id, snap: s })) return;
        const member = team.members.find((m: any) => m.agentId === id || m.memberId === id);
        if (!member || member.status === "done") return;
        const st = String(s.status ?? "").trim().toLowerCase();
        const archivedStatus = member.status === "failed" || st === "error" || st === "failed" ? "failed" : "cancelled";
        await recordChatDelegationOutcome(
          spScope,
          id,
          {
            status: archivedStatus,
            summary: archivedStatus === "failed"
              ? String(member.summary || (s as any).lastError || "worker archived after failure")
              : "worker archived without done report",
            final: true,
          },
          {
            homeDir: baseDir(),
            specialistTeamId: team.id,
            getAgent: (peerId: string) => snapStrict(paseoApi!, peerId),
            archiveWorkers: archivedStatus !== "failed",
            archiveAgent: archivedStatus !== "failed"
              ? (otherId: string) => closeFinishedWorker(paseoApi!, otherId, { rethrowArchiveError: true })
              : undefined,
            appendLog: specialistLogAppend,
          },
        );
      })().catch((e: unknown) => log(`specialist-team archive settle failed for ${id}: ${e}`)));
    };
    stops.push(server.on("agent.archived" as any, handleArchivedSpecialist));
    stops.push(server.on("agent.closed" as any, releaseDispatch));

    // ---- agent.created: auto-label, antigravity everyone-layer, first dispatch

    stops.push(
      server.on("agent.created", async ({ agent }: { agent: any }, { paseo }: { paseo: any }) => {
        bindPaseo(paseo);
        const st = stepTimer();
        let timedTeam = "";
        let timedLane = "";
        try {
          const token = agent.labels?.["vs.dispatch-lease"];
          if (token) await slots.bind(token, agent.id).catch(e => log(`dispatch bind failed: ${e}`));
          if (token) {
            createdByLease.set(token, agent.id);
            setTimeout(() => createdByLease.delete(token), 30 * 60_000).unref?.();
          }
          // Solid859 M1: a waiver held on an uncertain settlement binds to the late-created reviewer.
          const heldWaiver = token ? pendingWaivers.get(token) : undefined;
          if (heldWaiver) {
            pendingWaivers.delete(token);
            try { await heldWaiver(agent.id); } catch (e) { log(`late review-waiver bind failed for ${agent.id}: ${e}`); }
          }
          const { snap: me, labels, fromPayload } = await labelsFor(paseo, agent);
          st.mark("labels-for");
          if (fromPayload && Object.keys(labels).length === 0) {
            log(`agent.created for ${agent?.id}: no labels from the refresh or the payload; skipping label writes`);
            return;
          }
          // Runner spawns: before(agent.create) already logged these metrics in the caller's process (the dedupe maps are not shared).
          const beforeRan = labels["vs.spawn-configured"] === "1";
          // Never let a wrong-provider agent go on to retire a predecessor or count as a dispatch.
          if ((await enforceProfileAfterSpawn(agent, me, labels)) === "refused") return;
          st.mark("enforce-profile");
          // idea-87: before(agent.create) logged `route:` without an id; this pairs it with the agent it spawned.
          const routeText = String(labels[ROUTE_LABEL] ?? "").trim();
          if (routeText && agent?.id && !routeLogged.has(agent.id)) {
            routeLogged.add(agent.id);
            const pool = spawnFamily(me?.provider ?? agent.provider, me?.model ?? agent.model) || "?";
            logProfileMetric(labels, agent.cwd ?? me?.cwd ?? "", `route-agent: id=${agent.id} ${routeText} pool=${pool}`, [agent.id]);
          }
          await queueClaudeCrossSpotCheck(agent, me, labels);
          const parentId = agent.parentAgentId || labels["vs.parent"];
          const parent = parentId ? await snap(paseo, parentId) : null;
          st.mark("parent-snap");
          const pl = parent?.labels ?? {};
          const agentCwd = agent.cwd ?? me?.cwd ?? "";

          const resolved = resolveAgentIdentity(
            {
              ...agent,
              cwd: agentCwd,
              parentAgentId: parentId,
              labels,
            },
            {
              teams: currentTeams(),
              fallbackRole: labels.role || "worker",
              recomputeOrphan: true,
              agentsById: parent && parentId ? { [parentId]: parent } : undefined,
            },
          );

          const want: Labels = {};
          let lane = "";
          let team = "";

          if (!resolved.isOrphan) {
            lane = keptLaneOf(resolved);
            team = resolved.teamId;
            if (labels.lane !== lane) want.lane = lane;
            if (labels.team !== resolved.teamId) want.team = resolved.teamId;
            if (!labels.role) want.role = spawnRoleLabel(resolved.role);
            if (labels.orphan) want.orphan = "";

            if (resolved.teamMismatch) {
              const mismatchKey = `mismatch:${resolved.callerTeam}->${resolved.teamId}:${resolved.laneId}`;
              const prevTs = recentBeforeMismatches.get(mismatchKey);
              if (beforeRan || (prevTs && Date.now() - prevTs < 2000)) {
                recentBeforeMismatches.delete(mismatchKey);
              } else {
                appendLog(resolved.teamId, {
                  agent: agent.id || "plugin",
                  lane: resolved.laneId,
                  type: "metric",
                  text: `team-mismatch: caller=${resolved.callerTeam} derived=${resolved.teamId} lane=${resolved.laneId}`,
                  refs: agent.id ? [agent.id] : [],
                });
              }
            }
            if (resolved.autofixedFromCwd && !resolved.callerLane) {
              const autofixKey = `autofix:${resolved.callerLane}->${resolved.laneId}:${agentCwd}`;
              const prevTs = recentBeforeMismatches.get(autofixKey);
              if (beforeRan || (prevTs && Date.now() - prevTs < 2000)) {
                recentBeforeMismatches.delete(autofixKey);
              } else {
                appendLog(resolved.teamId, {
                  agent: agent.id || "plugin",
                  lane: resolved.laneId,
                  type: "metric",
                  text: `lane-autofix: callerLane=${resolved.callerLane || "(none)"} derivedLane=${resolved.laneId} team=${resolved.teamId} cwd=${agentCwd}`,
                  refs: agent.id ? [agent.id] : [],
                });
              }
            }
            if (resolved.usedTeamFallback) {
              const fbKey = `fallback:${resolved.teamId}:${resolved.laneId}`;
              const prevTs = recentBeforeMismatches.get(fbKey);
              if (beforeRan || (prevTs && Date.now() - prevTs < 2000)) {
                recentBeforeMismatches.delete(fbKey);
              } else {
                appendLog(resolved.teamId, {
                  agent: agent.id || "plugin",
                  lane: resolved.laneId,
                  type: "metric",
                  text: `team-label-fallback: team=${resolved.teamId} lane=${resolved.laneId}`,
                  refs: agent.id ? [agent.id] : [],
                });
              }
            }
          } else {
            if (labels.orphan !== "1") want.orphan = "1";
            if (!labels.role) want.role = spawnRoleLabel(resolved.role);
            const orphanKey = `orphan:${resolved.callerLane}:${resolved.callerTeam}:${agentCwd}`;
            const prevTs = recentBeforeMismatches.get(orphanKey);
            if (beforeRan || (prevTs && Date.now() - prevTs < 2000)) {
              recentBeforeMismatches.delete(orphanKey);
            } else {
              appendLog(UNASSIGNED_TEAM_ID, {
                agent: agent.id || "plugin",
                lane: resolved.callerLane || "unassigned",
                type: "metric",
                text: `orphan: lane=${resolved.callerLane || "(none)"} team=${resolved.callerTeam || "(none)"} cwd=${agentCwd || "(none)"}`,
                refs: agent.id ? [agent.id] : [],
              });
            }
          }

          timedTeam = team;
          timedLane = lane;
          // A lead always carries an ord: one past the lane's highest lead/former-lead ord.
          if ((labels.role || want.role) === "lead" && !String(labels.ord ?? "").trim()) {
            const ordLane = lane || resolved.callerLane;
            want.ord = "1";
            if (ordLane) {
              await Promise.resolve()
                .then(() => paseo.agents.list({ includeBackground: true, filter: { includeBackground: true }, page: { limit: 200 } }))
                .then((res: any) => {
                  want.ord = nextLeadOrd((res?.entries ?? []).map((e: any) => e.agent), ordLane, agent.id);
                })
                .catch((e: unknown) => log(`lead ord scan failed for ${agent.id}: ${e}`));
            }
          }

          st.mark("lead-ord-scan");
          // P1/P5c: spawns whose labels never reached before(agent.create) still get their missing workflow and route stamps.
          // `tier` = the tier before() actually routed at (routedTiers); only a spawn before() never saw by name (label-only:
          // enforceProfileAfterSpawn applied the profile) takes the tier from its labels.
          {
            const s: any = me ?? {};
            const hint = String(labels.profile ?? "").trim();
            const { provider, model: requested } = splitProviderModel(
              s.provider ?? agent.provider ?? s.config?.provider, s.model ?? agent.model ?? s.config?.model,
            );
            const { model } = resolveRegisteredModel(provider, requested,
              s.thinkingOptionId ?? agent.thinkingOptionId ?? s.config?.thinkingOptionId);
            if (!normalizeWfLabel(labels[WF_LABEL])) {
              want[WF_LABEL] = deriveWfArm({ provider, model, profile: hint ? matchStoredProfile(hint)?.profile : null });
            }
            const tierKey = `${agent.title ?? ""}::${agent.cwd ?? s.cwd ?? ""}`;
            const nowT = Date.now();
            const routed = [agent.id ? routedTiers.get(agent.id) : undefined, routedTiers.get(tierKey)].find((v) => v && nowT - v.at < 120_000);
            if (agent.id) routedTiers.delete(agent.id);
            routedTiers.delete(tierKey);
            const stampVals: Record<string, string> = {
              provider: String(s.provider ?? agent.provider ?? s.config?.provider ?? "").trim(),
              model,
              tier: routed?.tier || routeTierOf(hint, labels.stakes),
              stakes: normalizeStakes(labels.stakes),
            };
            for (const k of ROUTE_STAMP_LABELS) {
              if (!String(labels[k] ?? "").trim() && stampVals[k]) want[k] = stampVals[k];
            }
            if (!String(labels["vs.model"] ?? "").trim() && model) want["vs.model"] = model;
          }
          if (Object.keys(want).length > 0) {
            await deps.setLabels(agent.id, { ...labels, ...want }).catch((e) => log(`label failed: ${e}`));
          }
          st.mark("set-labels");

          const finalRole = labels.role || want.role || "";
          const mergedLabels: Labels = { ...labels, ...want };
          if (
            finalRole === "worker"
            && agent?.id
            && !isDigestAgent(mergedLabels)
            && !isSeatTranscript({ labels: mergedLabels })
            && !String(mergedLabels["vs.scheduler-attempt"] ?? "").trim()
          ) {
            const spScope = specialistScopeFor(mergedLabels, agentCwd);
            const fromLead = Boolean(parent && effectiveAgentRole(parent) === "lead")
              || Boolean(String(mergedLabels.specialistTeam ?? "").trim())
              || Boolean(String(mergedLabels.respawnOf ?? "").trim());
            if (spScope && fromLead) {
              const spRec = await recordChatDelegationSpawn(
                spScope,
                {
                  agentId: agent.id,
                  profile: String(mergedLabels.profile || (me as any)?.profile || agent?.profile || "Worker"),
                  title: String(agent.title ?? me?.title ?? mergedLabels.job ?? agent.id),
                  labels: mergedLabels,
                },
                {
                  homeDir: baseDir(),
                  appendLog: specialistLogAppend,
                },
              );
              if (spRec?.team?.id && mergedLabels.specialistTeam !== spRec.team.id) {
                await deps.setLabels(agent.id, { ...mergedLabels, specialistTeam: spRec.team.id }).catch((e) =>
                  log(`specialistTeam label failed for ${agent.id}: ${e}`),
                );
              }
            }
          }
          const finalTopic = finalRole === "brainstorm" ? brainstormTopicOf({ ...labels, ...want }) : "";
          // An explicit lane label beats cwd for retirement: if the label lane was
          // overridden from cwd, the plugin is guessing, so never retire anyone on a guess.
          const laneOverriddenFromCwd =
            !resolved.isOrphan && resolved.autofixedFromCwd && !!resolved.callerLane && resolved.callerLane !== resolved.laneId;
          if (laneOverriddenFromCwd && (finalRole === "lead" || finalRole === "brainstorm")) {
            log(
              `skipped retire for ${agent.id}: lane label "${resolved.callerLane}" is not in teams.json, cwd guessed "${resolved.laneId}"`,
            );
          }
          if ((finalRole === "lead" || finalRole === "brainstorm") && team && lane && !laneOverriddenFromCwd) {
            await retirePredecessors(paseo, agent.id, finalRole, teamIdOf(team, currentTeams()), lane, finalTopic).catch((e) =>
              log(`retire scan failed: ${e}`),
            );
          }

          st.mark("retire-predecessors");
          // The runner facade's backend already refreshed Who's here on create (and refreshes again on any label move):
          // only the Paseo-daemon path needs this read (unit-loop-stall: one full-roster read per spawn, not two).
          if (team && lane && !(paseo as any)?.whosHereOnWrite) await refreshLaneWhosHere(paseo, lane);
          st.mark("refresh-whos-here");

          // WORKAROUND: a 30 s timer that redelivers a first prompt which never ran. The real fix is 867793b
          // (queued inputs survive a restart); revisit and delete this duty once that has been live a while.
          // Block 2a: If a new agent had an initial prompt and stays idle with 0 tokens ~30 s after
          // creation without ever running, redeliver the initial prompt once and log first-prompt-redelivered.
          const aid = String(agent?.id ?? "").trim();
          const directPrompt = String(
            (agent as any)?.prompt ??
              (agent as any)?.initialPrompt ??
              (me as any)?.prompt ??
              (me as any)?.initialPrompt ??
              "",
          ).trim();
          let rememberedPrompt = directPrompt || (aid ? initialPromptsById.get(aid) ?? "" : "");
          if (!rememberedPrompt && aid) {
            const now = Date.now();
            const aTitle = String(agent.title ?? me?.title ?? "");
            let idx = pendingInitialPrompts.findIndex(
              (p) => now - p.at < 300_000 && p.title === aTitle && (!p.cwd || !agentCwd || p.cwd === agentCwd),
            );
            if (idx < 0) {
              idx = pendingInitialPrompts.findIndex(
                (p) => now - p.at < 300_000 && (!p.cwd || !agentCwd || p.cwd === agentCwd),
              );
            }
            if (idx >= 0) {
              rememberedPrompt = pendingInitialPrompts[idx]!.prompt;
              pendingInitialPrompts.splice(idx, 1);
            }
          }
          if (rememberedPrompt && aid) {
            initialPromptsById.set(aid, rememberedPrompt);
            if (!firstPromptTimers.has(aid) && !firstPromptRedelivered.has(aid) && !turnSeen.has(aid)) {
              const redeliverMs = Math.max(0, deps.firstPromptRedeliverMs ?? 30_000);
              const fallbackTeam = team ? teamIdOf(team, currentTeams()) : "";
              const fallbackLane = lane;
              const t = later(async () => {
                firstPromptTimers.delete(aid);
                if (firstPromptRedelivered.has(aid) || turnSeen.has(aid)) return;
                const cur: any = await snap(paseo, aid);
                if (!cur || cur.archivedAt || cur.status !== "idle") return;
                const usedTokens =
                  (cur.lastUsage?.contextWindowUsedTokens ?? 0) + (cur.lastUsage?.inputTokens ?? 0);
                if (usedTokens > 0 || cur.lastUserMessageAt || turnSeen.has(aid) || firstPromptRedelivered.has(aid)) {
                  return;
                }
                const tl = await paseo.agents
                  .ref(aid)
                  .timeline?.refetch?.({ direction: "tail", limit: 5 })
                  .catch(() => null);
                if ((tl?.entries ?? []).length > 0) return;
                if (firstPromptRedelivered.has(aid) || turnSeen.has(aid)) return;
                firstPromptRedelivered.add(aid);
                try {
                  await paseo.agents.ref(aid).send(rememberedPrompt, { serverPing: true });
                  const where =
                    teamOf(cur.labels ?? {}, cur.cwd ?? agentCwd) ??
                    (fallbackTeam ? { team: fallbackTeam, lane: fallbackLane || fallbackTeam } : null);
                  const text = `first-prompt-redelivered: agent=${aid}`;
                  log(text);
                  if (where) {
                    appendLog(where.team, {
                      agent: "plugin",
                      lane: where.lane,
                      type: "metric",
                      text,
                      refs: [aid],
                    });
                  }
                } catch (err) {
                  log(`first-prompt redeliver failed for ${aid}: ${err}`);
                }
              }, redeliverMs);
              firstPromptTimers.set(aid, t);
            }
          }

          // First-dispatch context metric for a lead's first spawned child.
          if (parentId && parent && pl.role === "lead" && team) {
            const n = (childCount.get(parentId) ?? 0) + 1;
            childCount.set(parentId, n);
            if (n === 1 && !firstDispatchLogged.has(parentId)) {
              firstDispatchLogged.add(parentId);
              appendLog(teamIdOf(team, currentTeams()), {
                agent: "plugin",
                lane,
                type: "metric",
                text: firstDispatchMetricText(parent, parentId, pl.ord),
              });
            }
          }
          st.mark("first-dispatch-metric");
        } catch (err) {
          log(`agent.created handler failed: ${err}`);
        } finally {
          const text = `hook-timing hook=agent.created ${st.summary()}`;
          setImmediate(() => {
            try {
              log(text);
              appendLog(timedTeam ? teamIdOf(timedTeam, currentTeams()) : UNASSIGNED_TEAM_ID, {
                agent: "plugin",
                lane: timedLane || "unassigned",
                type: "metric",
                text,
                refs: agent?.id ? [agent.id] : [],
              });
            } catch {
              /* timers must never break the handler */
            }
          });
        }
      }),
    );

    // ---- Hook 2 + 4: turn_ended -------------------------------------------

    stops.push(
      server.on(
        "agent.turn_ended",
        async (
          payload: {
            agent: any;
            turnId: string | null;
            outcome: any;
            ts?: number | string | null;
            timestamp?: number | string | null;
            completedAt?: number | string | null;
            endedAt?: number | string | null;
          },
          { paseo }: { paseo: any },
        ) => {
          const { agent, turnId, outcome } = payload;
          bindPaseo(paseo);
          if (logTail) await logTail;
          await slots.finish(agent?.id, outcome.kind === "failed").catch(e => log(`dispatch release failed: ${e}`));
          markTurnSeen(agent?.id);
          try {
            const seen = await labelsFor(paseo, agent);
            // @Dra M3b fix5 H1: a mock seat (owner-only transcript) is driven end to end by server/mock-seat.mjs, which reads the
            // reply and archives it: no digest ([done] in a team log), no A4 retry, no lead flush, no close before that read.
            if (isSeatTranscript(agent) || isSeatTranscript({ labels: seen.labels })) return;
            if (outcome.kind === "failed") {
              const { labels } = seen;
              if (!isDigestAgent(labels) && effectiveAgentRole({ labels }) === "lead") {
                void flushWake(paseo, agent.id);
              }
              const error = outcome.error;
              const quota = error?.quotaExhausted;
              if (quota) {
                retries.delete(agent.id);
                logProfileMetric(labels, agent.cwd, `fallback=quota result=deferred agent=${agent.id} provider=${quota.provider} pool=${quota.pool} family=${quota.family} resetAt=${quota.resetAt ?? "unknown"} checkpointPreserved=true taskBoundaryFallbackEligible=${quota.taskBoundaryFallbackEligible}`, [agent.id]);
                return;
              }
              const retrying = await handleFailure(paseo, agent, error ?? {});
              // idea-3140 Q1: a worker whose failed turn is NOT being retried reaches its live lane lead (the owner's Needs-you skips it).
              if (!retrying && !isDigestAgent(labels) && effectiveAgentRole({ labels }) === "worker") {
                doneReported.delete(agent.id);
                await relayWorkerFailure(paseo, agent, labels, String(error?.message ?? ""), turnId).catch((e) => log(`worker-failure relay failed: ${e}`));
                if (!String(labels["vs.scheduler-attempt"] ?? "").trim()) {
                  const spScope = specialistScopeFor(labels, agent.cwd);
                  if (spScope) {
                    const eventTs = extractTrustworthyEventTimestamp(payload, outcome);
                    if (eventTs.state !== "invalid") {
                      await recordChatDelegationOutcome(
                        spScope,
                        agent.id,
                        {
                          status: "failed",
                          summary: String(error?.message ?? "worker turn failed"),
                          ...(eventTs.state === "valid" ? { ts: eventTs.iso } : {}),
                        },
                        {
                          homeDir: baseDir(),
                          specialistTeamId: labels.specialistTeam,
                          getAgent: (id: string) => snapStrict(paseo, id),
                          appendLog: specialistLogAppend,
                        },
                      );
                    }
                  }
                }
              }
              return;
            }
            if (outcome.kind !== "completed") {
              // Cancelled / other non-completed outcomes produce no digest, but a lead's
              // held wakeups should still flush now that its turn is over.
              const { labels } = seen;
              if (!isDigestAgent(labels) && effectiveAgentRole({ labels }) === "lead") {
                void flushWake(paseo, agent.id);
              }
              if (!isDigestAgent(labels) && effectiveAgentRole({ labels }) === "worker") {
                doneReported.delete(agent.id);
                if (!String(labels["vs.scheduler-attempt"] ?? "").trim()) {
                  const spScope = specialistScopeFor(labels, agent.cwd);
                  if (spScope) {
                    const eventTs = extractTrustworthyEventTimestamp(payload, outcome);
                    if (eventTs.state !== "invalid") {
                      await recordChatDelegationOutcome(
                        spScope,
                        agent.id,
                        {
                          status: "cancelled",
                          summary: `worker turn ${outcome.kind}`,
                          ...(eventTs.state === "valid" ? { ts: eventTs.iso } : {}),
                        },
                        {
                          homeDir: baseDir(),
                          specialistTeamId: labels.specialistTeam,
                          getAgent: (id: string) => snapStrict(paseo, id),
                          appendLog: specialistLogAppend,
                        },
                      );
                    }
                  }
                }
              }
              return;
            }
            retries.delete(agent.id);

            const { snap: me, labels } = seen;
            if (isDigestAgent(labels)) return;
            const precheckProfile = String(labels.profile || (me as any)?.profile || agent?.profile || "").trim();
            const precheckRoleKey = routeRoleKeyOf(precheckProfile) || (/\brole=pre-check\b/.test(String(labels[ROUTE_LABEL] ?? "")) ? "pre-check" : "");
            const precheckIdle = !isWorkerBusy(agent) && !isWorkerBusy(me)
              && !((me as any)?.pendingPermissions?.length > 0 || (agent as any)?.pendingPermissions?.length > 0)
              && !(me as any)?.requiresAttention && !(agent as any)?.requiresAttention;
            if (precheckRoleKey === "pre-check" && !labels.digestFor && precheckIdle) {
              const pcCwd = String(agent?.cwd || (me as any)?.cwd || "").trim();
              const gitRef = await readPrecheckGitRef(pcCwd);
              const pcBranch = String(gitRef.branch || labels.branch || labels.unit || "").trim();
              const pcTip = String(gitRef.tip || labels["vs.tip"] || "").trim();
              if (pcTip) recordCompletedPrecheck(pcCwd, pcBranch, pcTip);
            }
            await relayFromFormerLead(paseo, agent, labels);

            const role = effectiveAgentRole({ labels });
            if (role === "worker") {
              try {
                await spawnDigest(paseo, agent, turnId, labels, me);
              } finally {
                await closeFinishedWorker(paseo, agent.id, { turnEnded: true });
              }
            }
            if (role === "lead") {
              if (handoffCoordinator.hasPendingTakeover(agent.id) || labels["vs.handoff-from"]) {
                await handoffCoordinator.confirmTakeover(agent.id).catch((e: unknown) => log(`confirmTakeover failed: ${e}`));
              }
              void flushWake(paseo, agent.id);
            }
          } catch (err) {
            log(`turn_ended handler failed: ${err}`);
          }
        },
      ),
    );

    // ---- Hook 2b: idea-504 upstream-exit respawn -----------------------------
    // A worker that dies on an upstream model-API failure (runner exit upstream:true, idea-442) in its FIRST turn is re-spawned
    // ONCE on the alternate provider (the idea-218 failover order, failed + capped providers skipped), with the same title, cwd,
    // labels and prompt. Runner-only: the event comes from RunnerBackend (server/backend/runner-lifecycle.mjs), once, in the server.
    const upstreamRespawnSeen = new Set<string>(); // dead ids this process already handled (the labels below survive a restart)
    // R2 H1: one follow-up run per upstream death. The A4 transient retry (handleFailure, from the same exit's failed turn_ended)
    // owns any death it scheduled a resend for: the respawn yields to it. A dead worker the respawn claimed (right before its
    // create) is never resent by A4. Lifecycle hooks run serially (turn_ended before upstream_exit), and both claims are taken
    // synchronously, so the two can never both act on one exit in either order.
    const upstreamRespawnClaimed = new Set<string>();

    async function respawnAfterUpstreamExit(paseo: Paseo, agent: any, { error = "", ts, quota = false }: { error?: string; ts?: number; quota?: boolean } = {}) {
      const deadId = String(agent?.id ?? "").trim();
      if (!deadId || upstreamRespawnSeen.has(deadId)) return;
      upstreamRespawnSeen.add(deadId);
      if (upstreamRespawnSeen.size > 500) upstreamRespawnSeen.delete(upstreamRespawnSeen.values().next().value as string);
      const { snap: me, labels } = await labelsFor(paseo, agent);
      if (isSeatTranscript({ labels })) return; // @Dra M3b fix5 H1: the dispatcher reports a dead seat to the owner itself
      const cwd = String(me?.cwd ?? agent?.cwd ?? "");
      const where = teamOf(labels, cwd || undefined);
      const fromProvider = String(me?.provider ?? agent?.provider ?? "").trim();
      // R10: agy-claude (antigravity-cli + a Claude id) is its own family: its death hops off agy-claude, never off Gemini.
      const fromFam = spawnFamily(fromProvider, me?.model ?? agent?.model) || fromProvider || "?";
      const metric = (text: string) => {
        const line = `upstream-respawn ${text}`;
        log(line);
        if (!where) return;
        try {
          appendLog(where.team, { agent: "plugin", lane: where.lane, type: "metric", text: line });
        } catch {
          /* a metric never breaks the respawn */
        }
      };
      const skip = (reason: string) => metric(`result=skipped reason=${reason} agent=${deadId} provider=${fromFam}`);
      if (!where) return skip("no-team");
      // W1: decline automatic replacement for target-stamped reviews before creating a successor that would lose target scope.
      if (isTargetStamp({ labels }) || isTargetStamp(me) || isTargetStamp(agent)) return skip("target-scoped-review");
      // A lead/user cancel or archive never respawns (acp.mjs already drops upstream on cancel/kill; this covers a late archive).
      if (me?.archivedAt || labels[AUTO_ARCHIVED_LABEL] === "1") return skip("archived");
      if (isWorkerBusy(me)) return skip(`revived(${me?.status})`); // someone already sent it a new prompt
      // R2 L1: no (or a bad) exit time can't prove the exit is fresh: NaN -> upstreamRespawnPlan's stale-exit.
      const ageMs = typeof ts === "number" && Number.isFinite(ts) ? Math.max(0, Date.now() - ts) : Number.NaN;
      let entries: any[] = [];
      try {
        entries = (await paseo.agents.ref(deadId).timeline.refetch({ direction: "tail", limit: UPSTREAM_RESPAWN_TIMELINE_LIMIT })).entries ?? [];
      } catch {
        return skip("timeline-unreadable");
      }
      const plan = upstreamRespawnPlan(entries, labels, { ageMs, role: effectiveAgentRole({ labels }), quota: quota === true });
      let mode: "respawn" | "resume" = "respawn";
      let spawnCwd = cwd;
      let wtDirs: GitDirs | null = null;
      let originalPrompt = "";
      if ("skip" in plan) {
        // idea-1101: keep 0-turn/read-only behavior intact; for MID-RUN quota walls, resume in the SAME linked worktree.
        if (!quota || !isMidRunQuotaSkip(plan.skip)) return skip(plan.skip);
        if (entries.length >= UPSTREAM_RESPAWN_TIMELINE_LIMIT && !extractOriginalPrompt(entries)) {
          try {
            entries = (await paseo.agents.ref(deadId).timeline.refetch({ limit: 0 })).entries ?? entries;
          } catch {
            /* keep the tail entries we already read */
          }
        }
        originalPrompt = extractOriginalPrompt(entries) || initialPromptsById.get(deadId) || "";
        if (!originalPrompt.trim()) return skip("no-prompt");
        const wt = await resolveWorkerWorktree(cwd, originalPrompt, entries);
        if (wt.kind === "non-git") return skip(plan.skip);
        if (wt.kind === "main-checkout") return skip("main-checkout");
        mode = "resume";
        spawnCwd = wt.path;
        wtDirs = wt.dirs;
      } else {
        originalPrompt = plan.prompt;
      }
      // At most once per task, across restarts: a replacement already carrying respawnOf=<dead> ends it.
      let allAgents: any[] = [];
      try {
        // R2 M1: archived agents too: a replacement that already finished and was archived still counts.
        const { entries: all } = await paseo.agents.list({ filter: { includeArchived: true } });
        allAgents = (all ?? []).map((e: any) => e?.agent ?? e);
        const prior = allAgents.find((a: any) => a?.labels?.[RESPAWN_OF_LABEL] === deadId);
        if (prior) return skip(`already-respawned(${prior.id})`);
      } catch {
        return skip("list-failed"); // can't prove there is no replacement: never risk a second one
      }
      const fromProfile = String(labels.profile ?? "").trim();
      if (!fromProfile) return skip("no-profile");
      const alt = await alternateWorkerProfile(fromProfile, fromFam === "?" ? fromProvider : fromFam, String(labels.stakes ?? ""), String(labels.kind ?? ""), {
        labels,
        cwd: spawnCwd || cwd,
        agents: async () => allAgents,
      });
      if (!alt?.provider) return skip("no-alternate");
      // R2 H1: the claim, synchronously before the create (no await since the A4 check).
      if (retries.has(deadId) || digestRetryPending.has(deadId)) return skip("a4-retry-scheduled");
      upstreamRespawnClaimed.add(deadId);
      const title = String(me?.title ?? agent?.title ?? "").trim() || `${mode === "resume" ? "resume" : "respawn"} of ${deadId}`;
      const toFam = spawnFamily(alt.provider, alt.model) || alt.provider;
      const why = String(error || "upstream failure").replace(/\s+/g, " ").slice(0, 160);
      const died = quota ? `hit the ${fromFam} quota` : `died on an upstream ${fromFam} failure`;
      let spawnPrompt = originalPrompt;
      if (mode === "resume") {
        const gitState = await gatherWorktreeResumeState(spawnCwd, wtDirs);
        spawnPrompt = formatMidRunResumeBrief({
          deadId,
          fromFam,
          toFam,
          why,
          worktreeCwd: spawnCwd,
          ...gitState,
          lastReport: extractLastWorkerReport(entries, error),
          originalPrompt,
        });
      }
      // idea-1077 + idea-1101: the replacement says it failed over (`vs.failover`: why=failover on its route; `vs.failover-from`: the profile
      // it was meant to run), like a failed-over lead successor (lead-handoff.mjs).
      const newLabels: Labels = {
        ...respawnLabels(labels, alt.name, deadId),
        ...(isReviewRole(alt.name) ? { "vs.profile-derived": "provider,model" } : {}),
        "vs.failover": `${fromProfile} -> ${alt.name} (${quota ? "quota" : "upstream"} ${fromFam})`.slice(0, 200),
        [FAILOVER_FROM_LABEL]: fromProfile,
        ...(mode === "resume" ? { [RESUME_MODE_LABEL]: "midrun" } : {}),
      };
      let newId = "";
      try {
        const handle = await paseo.agents.create({
          config: {
            provider: `${alt.provider}/${alt.model}`,
            ...(alt.modeId ? { modeId: alt.modeId } : {}),
            ...(alt.thinkingOptionId ? { thinkingOptionId: alt.thinkingOptionId } : {}),
            ...(alt.featureValues ? { featureValues: { ...alt.featureValues } } : {}),
          },
          cwd: spawnCwd || undefined,
          title,
          prompt: spawnPrompt,
          labels: newLabels,
          serverPing: true,
          trustedRespawnOf: deadId,
          env: { VS_PROFILE: alt.name },
        });
        newId = String(handle?.id ?? handle?.agent?.id ?? "").trim();
      } catch (err) {
        return skip(`spawn-failed(${String((err as any)?.message ?? err).slice(0, 80)})`);
      }
      if (!newId) return skip("spawn-no-id");
      await deps.setLabels(deadId, { [RESPAWNED_AS_LABEL]: newId }).catch((e: unknown) => log(`respawnedAs label failed for ${deadId}: ${e}`));
      if (mode === "resume") {
        // idea-1101 L2: the superseded worker is archived, so a later `vs send` to it can never revive it on the capped provider
        // (its timeline and respawnedAs label stay readable; replays of its wall stop at reason=archived / already-respawned).
        await Promise.resolve()
          .then(() => paseo.agents.ref(deadId).archive())
          .catch(() => deps.archiveAgent(deadId))
          .catch((e: unknown) => log(`archive of superseded ${deadId} failed: ${e}`));
      }
      if (watch) {
        const { retargeted } = await watch.retarget(deadId, newId, mode === "resume" ? "mid-run quota resume" : "upstream respawn");
        if (retargeted.length) log(`watch retarget ${deadId} -> ${newId}: ${retargeted.join(", ")}`);
      }
      // The lead's notice (decision wakes it): both ids, so it re-points its watch from the dead worker to the replacement.
      appendLog(where.team, {
        agent: "plugin",
        lane: where.lane,
        type: "decision",
        text: mode === "resume"
          ? `RESUMED ${deadId} -> ${newId}: worker "${title}" ${died} mid-run (${why}); resumed in same worktree (${spawnCwd}) on ${alt.name} (${toFam}). Watch ${newId}; ${deadId} is superseded (archived; vs verdict ${deadId} follows respawnedAs).`
          : `RESPAWNED ${deadId} -> ${newId}: worker "${title}" ${died} in its first turn (${why}); re-spawned once on ${alt.name} (${toFam}) with the same prompt and labels. Watch ${newId}; ${deadId} is dead.`,
        refs: [deadId, newId],
      });
      metric(
        mode === "resume"
          ? `result=resumed agent=${deadId} new=${newId} provider=${fromFam}->${toFam} profile=${fromProfile}->${alt.name} age=${Math.round(ageMs / 1000)}s cause=quota mode=midrun`
          : `result=respawned agent=${deadId} new=${newId} provider=${fromFam}->${toFam} profile=${fromProfile}->${alt.name} age=${Math.round(ageMs / 1000)}s${quota ? " cause=quota" : ""}`,
      );
    }

    try {
      stops.push(
        server.on("agent.upstream_exit" as any, async (payload: { agent: any; error?: string; ts?: number; quota?: boolean; quotaExhausted?: unknown }, { paseo }: { paseo: any }) => {
          bindPaseo(paseo);
          try {
            await slots.finish(payload?.agent?.id, true).catch(e => log(`dispatch release failed: ${e}`));
            if (payload?.quotaExhausted) return;
            if (isSeatTranscript(payload?.agent)) return; // @Dra M3b fix5 H1: a seat is never respawned (its prompt is owner-only)
            await respawnAfterUpstreamExit(paseo, payload?.agent, payload ?? {});
          } catch (err) {
            log(`upstream respawn failed for ${payload?.agent?.id}: ${err}`);
          }
        }),
      );
      stops.push(server.on("agent.abandoned" as any, async (payload: {
        agentId: string;
        ts?: number | string | null;
        timestamp?: number | string | null;
        completedAt?: number | string | null;
        abandonedAt?: number | string | null;
      }) => {
        const agentId = payload?.agentId;
        await slots.finish(agentId, true).catch(e => log(`dispatch release failed: ${e}`));
        if (paseoApi && agentId) {
          const eventTs = extractTrustworthyEventTimestamp(payload);
          if (eventTs.state === "invalid") return;
          await trackSpecialistWork((async () => {
            const s = await snap(paseoApi!, agentId).catch(() => null);
            const labels = s?.labels ?? {};
            if (!String(labels["vs.scheduler-attempt"] ?? "").trim()) {
              const spScope = specialistScopeFor(labels, s?.cwd);
              if (spScope) {
                await recordChatDelegationOutcome(
                  spScope,
                  agentId,
                  {
                    status: "failed",
                    summary: "worker abandoned",
                    final: true,
                    ...(eventTs.state === "valid" ? { ts: eventTs.iso } : {}),
                  },
                  {
                    homeDir: baseDir(),
                    specialistTeamId: labels.specialistTeam,
                    getAgent: (id: string) => snapStrict(paseoApi!, id),
                    archiveWorkers: false,
                    appendLog: specialistLogAppend,
                  },
                );
              }
            }
          })().catch((e: unknown) => log(`specialist-team abandoned settle failed for ${agentId}: ${e}`)));
        }
      }));
    } catch {
      // A host (the Paseo daemon) may restrict on() event names: runner agents only.
    }

    async function lastReviewTurnParts(
      paseo: Paseo,
      id: string,
      completedOnly = false,
      expectedTurnId?: string | null,
    ): Promise<{ full: string; final: string; boundFinal: string; reviewCompletionTurnId: string | null }> {
      const timeline = paseo.agents.ref(id).timeline;
      // The hook facade exposes entries only. A full page might cut off an earlier FAIL.
      const limit = 400;
      let page = await timeline.refetch({ direction: "tail", limit });
      let text = reviewTurnText({ hasOlder: page.entries.length >= limit, ...page });
      if (text === null) {
        page = await timeline.refetch({ direction: "tail", limit: 0 });
        text = reviewTurnText(page);
      }
      if (completedOnly && !completedTurnText(page.entries)) {
        return { full: "", final: "", boundFinal: "", reviewCompletionTurnId: null };
      }
      const boundAssistant = expectedTurnId ? findCompletedTurnAssistant(page, expectedTurnId) : null;
      const reviewCompletionTurnId = boundAssistant ? String(boundAssistant.completedIdleSeq) : null;
      const boundFinal = boundAssistant ? String(boundAssistant.item?.text ?? "") : "";
      return { full: text?.trim() ?? "", final: lastTurnAssistantText(page).trim(), boundFinal, reviewCompletionTurnId };
    }

    async function lastReviewTurn(paseo: Paseo, id: string, completedOnly = false): Promise<string> {
      return (await lastReviewTurnParts(paseo, id, completedOnly)).full;
    }

    // strict (watch sets): a user_message after the last assistant message means a newer turn began, so that text is stale -> "".
    // finalOnly (idea-3643, done digests): the latest turn's final assistant message only; a blank final fails closed ("") instead of
    // quoting an earlier mid-turn message. An error-only turn (no reply) still reports the failure.
    async function lastAssistantText(paseo: Paseo, id: string, strict = false, completedOnly = false, finalOnly = false): Promise<string> {
      try {
        const page = await paseo.agents.ref(id).timeline.refetch({ direction: "tail", limit: 20 });
        if (completedOnly) return completedTurnText(page.entries as any[]); // archived worker: only a turn_done-closed reply (idea-942)
        let last = "";
        let failure = "";
        let replied = false; // the current turn already produced a reply
        for (const { item } of page.entries) {
          if (item.type === "assistant_message" && item.text?.trim()) { last = item.text.trim(); replied = true; }
          else if (item.type === "error" && item.message) failure = `[agent error] ${item.message}`;
          else if (item.type === "user_message") { failure = ""; replied = false; if (strict) last = ""; }
        }
        // a failed newer turn beats an older turn's reply; a reply in the failing turn itself still wins
        if (finalOnly) {
          const fin = lastTurnAssistantText(page as any);
          return fin || (failure && !replied ? failure : "");
        }
        return failure && !replied ? failure : last; // an agent that died with a reason is never a silent empty message (idea-442)
      } catch {
        return "";
      }
    }

    /**
     * idea-189/168: the runner queues digests per provider family, so a digest can sit queued ~10 min behind other runs
     * (queue 430-584s + run, observed on antigravity) and a single 10-min waitForFinish came back "timeout" while the digest was
     * merely pending, which the backstop read as "failed" and logged UNVERIFIED for every digest. A timeout only means "not done
     * yet": keep waiting (DIGEST_WAIT_ROUNDS windows); only an error/closed status or a rejection is a failure.
     */
    // owned: the caller holds liveDigestIds and archives the digest itself once it is done with it (spawnDigest: the A4 retry
    // loop spans several waits, idea-207 H1), so this wait neither releases the sweep guard nor archives on giving up.
    async function awaitDigestFinish(paseo: Paseo, handle: any, digestId: string, { owned = false } = {}): Promise<any> {
      let res: any = null;
      const guard = !!digestId && !owned;
      if (guard) liveDigestIds.add(digestId); // the stale sweep must not archive a digest this waiter is still awaiting
      try {
        for (let i = 0; i < DIGEST_WAIT_ROUNDS; i++) {
          res = await handle?.waitForFinish?.(DIGEST_WAIT_MS);
          if (!res || res.status !== "timeout") return res;
        }
        // Gave up while it is still queued/running: cancel it, or it could run later and log a duplicate done after the fallback.
        if (guard) await archiveDigest(paseo, digestId);
        return res;
      } finally {
        if (guard) liveDigestIds.delete(digestId);
      }
    }

    /**
     * SPAWN_LEAKS_1213 #5: summarize worker turns inline regardless of provider availability.
     * Skip digest agents, noise/probe workers, and Art Directors.
     */
    async function spawnDigest(paseo: Paseo, worker: any, turnId: string | null, labels: Labels, snapWorker?: AgentSnap | null) {
      if (isDigestAgent(labels, worker.title) || isDigestNoise(labels, worker.title)
        || isArtDirectorRun(worker) || isArtDirectorRun(snapWorker)
        || isSeatTranscript({ labels }) || isSeatTranscript(worker) || isSeatTranscript(snapWorker)) return; // @Dra M3b fix5 H1
      const workerId = String(worker.id ?? "").trim();
      if (!workerId) return;
      // An archived worker never gets a new digest.
      if (worker.archivedAt || snapWorker?.archivedAt || labels[AUTO_ARCHIVED_LABEL] === "1") return;
      // Never digest a worker that is still running or queued (e.g. a sub-step turn_ended or immediate resume before the hook ran).
      // Clear `digested` so the next real idle turn_ended always digests, even if turn_started was missed or turnId is null.
      if (isWorkerBusy(worker) || isWorkerBusy(snapWorker)) {
        digested.delete(workerId);
        persistDigestedTurn(workerId, null);
        void cancelStaleDigests(paseo, workerId);
        return;
      }
      const tid = String(turnId ?? "").trim();
      const epoch = turnEpoch.get(workerId) ?? 0;
      const key = `${epoch}:${tid}`;
      const prev = digested.get(workerId);
      if (inflightDigests.get(workerId) === epoch || prev === key || (!tid && prev?.startsWith(`${epoch}:`))) return;
      // idea-150: this exact turn was already digested before a restart/handoff replay (persisted, keyed on the stable turn id).
      if (tid && readDigestedTurns()[workerId] === tid) {
        log(`digest for ${workerId} turn ${tid} already delivered: skipped (replayed turn_ended)`);
        return;
      }
      const where = teamOf(labels, worker.cwd);
      if (!where) return;
      digested.set(workerId, key);
      inflightDigests.set(workerId, epoch);
      const { team, lane } = where;
      const teamId = teamIdOf(team, currentTeams());
      const startedAt = Date.now();
      /** A [done] entry for this worker written since this digest started. */
      const verdictLogged = () => doneLoggedSince(teamId, workerId, startedAt, 0);

      try {
        if ((turnEpoch.get(workerId) ?? 0) !== epoch) return;
        const fresh = await snap(paseo, workerId);
        if (fresh?.archivedAt || isArtDirectorRun(fresh)) return;
        if (isWorkerBusy(fresh)) {
          digested.delete(workerId);
          persistDigestedTurn(workerId, null);
          return;
        }
        const workerDesc: InlineDigestWorker & { chainProvenance?: unknown } = {
          id: workerId,
          title: fresh?.title ?? worker.title ?? null,
          profile: fresh?.profile ?? worker.profile ?? null,
          role: fresh?.role ?? worker.role ?? null,
          model: fresh?.model ?? worker.model ?? null,
          createdAt: fresh?.createdAt ?? worker.createdAt ?? null,
          labels,
          ...(fresh && Object.hasOwn(fresh, "chainProvenance") ? { chainProvenance: (fresh as any).chainProvenance } : {}),
        };
        const isRev = isReviewerAgent(workerDesc);
        const chainScope = isRev
          ? await verifyReviewerChainScope({
              id: workerId,
              agent: workerDesc as any,
              loadAgent: (ancId) => snap(paseo, ancId),
            })
          : null;
        const parts = isRev ? await lastReviewTurnParts(paseo, workerId, false, tid || null) : null;
        const last = parts ? parts.full : await lastAssistantText(paseo, workerId, false, false, true);
        const text = formatInlineDigest(last, workerDesc, {
          ...(parts ? { finalMessage: parts.final } : {}),
          ...(isRev ? { includeFindings: true, chainScope } : {}),
        });
        if (!text) {
          const reason = !last.trim() ? "empty assistant text" : "suppressed by inline digest";
          log(`inline digest skipped for ${workerId}${tid ? ` turn ${tid}` : ""}: ${reason}`);
          return;
        }
        if ((turnEpoch.get(workerId) ?? 0) !== epoch || verdictLogged()) return;
        const continueStep = isRev ? (parseContinueSignal(parts?.final ?? "") || parseContinueSignal(last)) : null;
        const rawVerdict = attestedVerdict({ worker: workerDesc as any, workerText: last, chainScope });
        const verdict = rawVerdict && (!continueStep || entryVerdict({ type: "done", verdict: rawVerdict })?.verdict === "FAIL")
          ? rawVerdict
          : null;
        const boundTurnId = verdict && parts?.reviewCompletionTurnId && verdict.reviewer === workerId
          ? parts.reviewCompletionTurnId
          : null;
        // Prepare server-bound evidence before delivery checks. A competing done owns its own evidence.
        let findingEvidence: FindingEvidenceV1 | null = null;
        if (isRev && verdict && boundTurnId) {
          try {
            const extracted = extractFindingEvidenceBlock(parts?.boundFinal ?? "");
            if (extracted.found) {
              if (!extracted.valid || !extracted.block) {
                log(`review finding evidence skipped for ${workerId} turn ${boundTurnId}: ${extracted.reason ?? "invalid-block"}`);
              } else {
                const freshId = typeof fresh?.id === "string" ? fresh.id.trim() : "";
                const actorMatches = !freshId || freshId === workerId;
                const freshLabels = (fresh as any)?.labels as Labels | undefined;
                const freshIsRev = !freshLabels || isReviewerAgent({ ...workerDesc, labels: freshLabels });
                const repo = actorMatches && freshIsRev
                  ? resolveRegisteredReviewRepo({
                      cwd: fresh?.cwd ?? worker.cwd,
                      teams: currentTeams(),
                      primaryRoot: process.env.VIBESQUAD_ROOT ? path.resolve(process.env.VIBESQUAD_ROOT) : REPO_ROOT,
                    })
                  : null;
                if (!repo) {
                  log(`review finding evidence skipped for ${workerId} turn ${boundTurnId}: unresolved-registered-repo`);
                } else {
                  const target = await resolveReviewTargetBinding({
                    labels,
                    freshLabels,
                    verdict,
                    repoRoot: repo.repoRoot,
                    git: defaultGit,
                  });
                  if (!target) {
                    log(`review finding evidence skipped for ${workerId} turn ${boundTurnId}: unresolved-target-binding`);
                  } else if ((turnEpoch.get(workerId) ?? 0) === epoch) {
                    findingEvidence = buildFindingEvidenceV1({
                      parsedBlock: extracted.block,
                      reviewer: workerId,
                      turnId: boundTurnId,
                      repoId: repo.repoId,
                      branch: target.branch,
                      tip: target.tip,
                    });
                    if (!findingEvidence) {
                      log(`review finding evidence skipped for ${workerId} turn ${boundTurnId}: invalid-record`);
                    }
                  }
                }
              }
            }
          } catch (err) {
            log(`review finding evidence failed for ${workerId} turn ${boundTurnId}: ${err}`);
          }
        }
        // The completed review's card is keyed by reviewer and range. A new turn only invalidates evidence and done persistence here.
        if (verdict && !continueStep) {
          const finalHasMedium = parts?.final ? extractReviewFindings(parts.final).some((f) => f.severity === "M") : false;
          await queueReviewMediumsCard({
            teamId,
            lane,
            workerId,
            workerLabels: labels,
            verdict,
            workerText: finalHasMedium ? parts!.final : last,
            workerCwd: fresh?.cwd ?? worker.cwd,
          });
        }
        // idea-524: the lane's live lead already received this exact final (its watch ping or a [done] relay):
        // skip writing a duplicate [done] for work it already saw. Only that lead's own delivery counts (idea-450 H1).
        const delivered = await laneLeadHasFinal(paseo, teamId, lane, workerId, last);
        if (delivered && !findingEvidence) return;
        // A new turn or a competing done suppresses both writes, even when the lead already has the final.
        if ((turnEpoch.get(workerId) ?? 0) !== epoch || verdictLogged()) return;
        if (!delivered) {
          appendLog(teamId, {
            agent: workerId,
            lane,
            type: "done",
            text,
            refs: [workerId],
            ...(verdict ? { verdict } : {}),
            ...(boundTurnId ? { reviewCompletionTurnId: boundTurnId } : {}),
          }, isRev ? { maxText: REVIEW_FINDINGS_MAX } : undefined);
        }
        if (findingEvidence) {
          try {
            const writeEvidence = deps.appendFindingEvidenceLog ?? appendLog;
            writeEvidence(teamId, {
              agent: workerId,
              lane,
              type: "metric",
              text: REVIEW_FINDING_EVIDENCE_TEXT,
              refs: [workerId],
              findingEvidence,
            });
          } catch (err) {
            log(`review finding evidence failed for ${workerId} turn ${boundTurnId}: ${err}`);
          }
        }
        if (!delivered && tid && (turnEpoch.get(workerId) ?? 0) === epoch) persistDigestedTurn(workerId, tid);
      } catch (err) {
        log(`inline digest failed for ${workerId}: ${err}`);
      } finally {
        if (inflightDigests.get(workerId) === epoch) inflightDigests.delete(workerId);
      }
    }

    // The lead context check (compact-first at the flag, then the nudge and 250k/300k handoff ladder) moved to server/token-watch.mjs (one owner: it fires mid-turn on usage,
    // not only at turn_ended). confirmTakeover above stays here.

    // A4: transient network error retry with exponential backoff.
    async function handleFailure(paseo: Paseo, agent: any, error: { message?: string; quota?: boolean; regionBlocked?: boolean; kind?: string; at?: number }): Promise<boolean> {
      // Returns true when an A4 retry was scheduled or is already in flight (no final failure yet).
      const { quota, regionBlocked, at } = error;
      const message = String(error.message ?? "");
      const rateLimited = error.kind === "transient-rate-limit";
      if (regionBlocked || REGION_BLOCKED_RE.test(message)) return false;
      if (PERMANENT_TLS_ERROR.test(message)) {
        log(`TLS cert/authority error on ${agent.id}: not transient, no A4 retry (idea-4045)`);
        return false;
      }
      if (quota || (!rateLimited && !TRANSIENT_ERROR.test(message))) return false;
      const metric = (detail: string) => {
        if (rateLimited) logProfileMetric(agent.labels ?? {}, agent.cwd, `fallback=transient kind=transient-rate-limit agent=${agent.id} provider=${agent.provider} pool=${spawnFamily(agent.provider, agent.model)} ${detail}`, [agent.id]);
      };
      if (rateLimited && at && Date.now() - at > UPSTREAM_RESPAWN_MAX_AGE_MS) return void metric("result=skipped reason=stale"), false;
      if (upstreamRespawnClaimed.has(agent.id)) {
        log(`transient error on ${agent.id}: no A4 retry, it was re-spawned after an upstream failure (idea-504)`);
        return true;
      }
      const n = retries.get(agent.id) ?? 0;
      if (n >= MAX_RETRIES) {
        metric(`result=exhausted attempts=${n + 1}`);
        log(`transient error on ${agent.id} persisted after ${n} retries: ${message}`);
        return false;
      }
      retries.set(agent.id, n + 1);
      const delay = Math.min(30_000, deps.retryBaseMs * 2 ** n);
      metric(`result=retry attempt=${n + 2} delayMs=${delay}`);
      log(`transient error on ${agent.id}; retry ${n + 1}/${MAX_RETRIES} in ${delay}ms`);
      let done!: () => void;
      const pending = new Promise<void>((resolve) => (done = resolve));
      digestRetryPending.set(agent.id, pending);
      later(async () => {
        try {
          if (rateLimited) {
            const current = await snap(paseo, agent.id);
            if (!current || current.archivedAt || isWorkerBusy(current) || current.provider !== agent.provider ||
                current.model !== agent.model || retries.get(agent.id) !== n + 1 || lifetime.signal.aborted) {
              return metric("result=skipped reason=agent-changed");
            }
          }
          const retryPrompt = rateLimited
            ? "The provider temporarily rate-limited the previous turn. Please continue where you left off."
            : "The previous turn failed on a transient network error. Please continue where you left off.";
          await paseo.agents.ref(agent.id).send(retryPrompt, { serverPing: true });
        } catch (e) {
          metric("result=send-failed");
          log(`retry send failed: ${e}`);
        } finally {
          if (digestRetryPending.get(agent.id) === pending) digestRetryPending.delete(agent.id);
          done();
        }
      }, delay);
      return true;
    }

    /**
     * idea-3140 Q1: a worker's turn failed for good. Log a `blocker` line for its live lane lead and stamp `vs.err-relayed` on the worker
     * so the owner's Needs-you (attentionItems) skips it only when a lead really got it. No live lead, or an asleep Squad: no relay, no
     * label, the owner row stays.
     * idea-3394 (rn-5765264dcfec): `blocker`, never `done`: a `done` line runs noteWorkerDone -> closeFinishedWorker, which archives the
     * failed (idle) worker 3s later and hides it from its lead. One ping: with the log watcher on, the appended line IS the wake
     * (noteEntry; a lead's `vs watch` on the worker folds it into the watch ping); queueWake only when no watcher reads the log.
     */
    async function relayWorkerFailure(paseo: Paseo, agent: any, labels: Labels, message: string, turnId: string | null) {
      // rn-34151678335c H1 / rn-611ac7156849 H1/M1/M2: a stamp belongs to ONE failed turn. Its value is that turn's id, and the owner's
      // Needs-you (errorRoutedToLead) skips the error only while the agent's errorTurnId equals it. Any later failure (quota, A4 retry,
      // no lead, append fail) has a new turn id, so an old stamp is inert: no clear write needed, nothing to fail open. No turn id: no stamp.
      if (!turnId) return void log(`worker-failure relay skipped for ${agent.id}: no turn id (owner row stays)`);
      const where = teamOf(labels, agent.cwd);
      if (!where) return;
      if (teamAsleep(where.team, where.lane, "lead")) return;
      const lead = await findLead(paseo, where.team, where.lane);
      if (!lead || lead.id === agent.id) return;
      const text = `FAIL worker turn failed: ${agent.title || agent.id}${message ? ` (${message.slice(0, 200)})` : ""}`;
      // Durable delivery first: the team log survives a lost in-memory wake (`vs log --since-me` recovers it). No append = no stamp.
      try {
        appendLog(where.team, { agent: String(agent.id), lane: where.lane, type: "blocker", text, refs: [String(agent.id)] });
      } catch (e) {
        log(`worker-failure log append failed for ${agent.id}: ${e}`);
        return;
      }
      if (!deps.startWatcher) {
        queueWake(where.team, {
          ts: new Date().toISOString(),
          agent: String(agent.id),
          lane: where.lane,
          type: "blocker",
          text,
          refs: [String(agent.id)],
        });
      }
      await deps.setLabels(agent.id, { [ERR_RELAYED_LABEL]: turnId }).catch((e: unknown) => log(`err-relayed marker failed for ${agent.id}: ${e}`));
    }

    // ---- Hook 3: event-driven lead wakeups ---------------------------------

    /** B11a: never throws; an unreadable registry counts as awake so a config fault never silences a Squad. */
    const teamAsleep = (team: string, lane?: string, role?: string): boolean => {
      try {
        return deps.teamAsleep ? deps.teamAsleep(team, lane, role) : isWorkWakeBlocked({ project: team, lane, role }, { rootDir: REPO_ROOT, homeDir: baseDir() });
      } catch {
        return false;
      }
    };

    /** B11a: the owner's own lines (`you` / legacy user) are the only wakes that reach an asleep Squad's lead. */
    const isOwnerWake = (e: LogEntry): boolean => e.type === "you" || e.type === LEGACY_USER_TYPE;

    const wakeRefusalLogged = new Map<string, number>();
    const WAKE_REFUSAL_LOG_TTL_MS = 60_000;
    function logWakeRefused(agentId: string, reason: string, origin: string) {
      const id = String(agentId || "unknown").slice(0, 80);
      const r = String(reason || "refused").slice(0, 80);
      const o = String(origin || "none").slice(0, 120);
      const key = `${id}\n${r}\n${o}`;
      const now = Date.now();
      const prev = wakeRefusalLogged.get(key) ?? 0;
      if (now - prev < WAKE_REFUSAL_LOG_TTL_MS) return;
      wakeRefusalLogged.set(key, now);
      if (wakeRefusalLogged.size > 500) {
        for (const [k, at] of wakeRefusalLogged) if (now - at >= WAKE_REFUSAL_LOG_TTL_MS) wakeRefusalLogged.delete(k);
        if (wakeRefusalLogged.size > 500) wakeRefusalLogged.delete(wakeRefusalLogged.keys().next().value!);
      }
      log(`wake refused: agent=${id} reason=${r} origin=${o}`);
    }

    /** Queue a wakeup for the current lead in (team, lane) after the debounce window. */
    async function authorizeEntry(paseo: Paseo, entry: LogEntry) {
      const origin = await resolveWakeSources(
        entry,
        (id: string) => snap(paseo, id),
        (info: { agentId: string; reason: string; origin: string }) => logWakeRefused(info.agentId, info.reason, info.origin),
      );
      if (!origin) return false;
      Object.assign(entry, origin);
      return true;
    }

    function queueWake(team: string, entry: LogEntry) {
      if (!mayWake(entry)) {
        logWakeRefused(String(entry.agent ?? ""), "origin-denied", formatWakeOrigin(entry));
        return;
      }
      Object.assign(entry, wakeFields(entry));
      wakeQueue.push({ team, entry });
      scheduleWake();
    }

    function scheduleWake() {
      if (wakeTimer) return;
      wakeTimer = later(() => {
        wakeTimer = null;
        void withoutWakeOrigins(dispatchWakes);
      }, deps.debounceMs);
    }

    /**
     * Workers close when done. A role=worker that files a `done` report is archived once its turn is over, so a finished
     * worker holds no process and no roster row. Trigger: the report itself only MARKS the worker (the report tool call is
     * still inside the turn, and archiving then would kill the agent mid-reply); the archive fires on that worker's
     * turn_ended, or after a short grace if the turn already ended before the log watcher saw the report (agent idle then).
     * Leads, Buddies and digests never match the role check. Archive is reversible: a later `send` unarchives and resumes.
     */
    const doneReported = new Set<string>();
    const AUTO_ARCHIVED_LABEL = "vs.auto-archived";
    const ERR_RELAYED_LABEL = "vs.err-relayed";
    const WORKER_CLOSE_GRACE_MS = 3000;

    /**
     * idea-450: which (recipient, worker, finalHash) already received a worker's final this completion, so a second path
     * never re-sends the SAME final to the SAME recipient. Keyed by recipient so an Overlord's watch ping does not suppress
     * the lane lead's own `[done]` relay (each recipient gets one copy). Marked only AFTER the send succeeds (mark on
     * delivery), and bounded by a cap + TTL (a new final has a new hash, so it is never suppressed).
     */
    const forwardedFinals = new Map<string, number>(); // `${recipient}\n${worker}\n${hash}` -> deliveredAt ms
    const FINALS_FORWARDED_MAX = 2000;
    const FINALS_FORWARDED_TTL_MS = 6 * 60 * 60_000;
    /** idea-450: dedupe keys for a duplicate `[done]` relay (same worker + verdict within a window), so a digest re-run
     *  (or a second digest agent, or a reworded retry) wakes the lead once, not once per write. key -> last seen epoch ms. */
    const relayedDone = new Map<string, number>();
    const DONE_RELAY_DEDUPE_MS = 5 * 60_000;

    /** A stable hash of a final message: distinguishes one completion's final from the next turn's (same bytes => same hash). */
    function finalHashOf(text: string): string {
      let h1 = 0x811c9dc5;
      let h2 = 0x1000193;
      const s = String(text ?? "");
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
        h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
      }
      return `${h1.toString(16)}-${h2.toString(16)}-${s.length}`;
    }

    function finalForwardKey(recipient: string, worker: string, hash: string): string {
      return `${recipient}\n${worker}\n${hash}`;
    }

    function isFinalForwarded(recipient: string, worker: string, hash: string, now = Date.now()): boolean {
      const key = finalForwardKey(recipient, worker, hash);
      const at = forwardedFinals.get(key);
      if (at === undefined) return false;
      if (now - at >= FINALS_FORWARDED_TTL_MS) {
        forwardedFinals.delete(key);
        return false;
      }
      return true;
    }

    /** idea-450: mark a final as delivered to `recipient` (LRU: re-insert last so the oldest evicts first; cap + TTL). */
    function markFinalForwarded(recipient: string, worker: string, hash: string, now = Date.now()): void {
      const key = finalForwardKey(recipient, worker, hash);
      forwardedFinals.delete(key);
      forwardedFinals.set(key, now);
      for (const [k, v] of forwardedFinals) {
        if (now - v < FINALS_FORWARDED_TTL_MS) break; // Map iterates in insertion order: older entries come first
        forwardedFinals.delete(k);
      }
      while (forwardedFinals.size > FINALS_FORWARDED_MAX) {
        const oldest = forwardedFinals.keys().next().value;
        if (oldest === undefined) break;
        forwardedFinals.delete(oldest);
      }
    }

    /**
     * idea-524: has the lane's live lead already received `worker`'s final `last` (a watch ping or a `[done]` relay marked it in
     * `forwardedFinals`)? The digest's UNVERIFIED fallback skips its durable `[done]` only then. Recipient-scoped on purpose
     * (idea-450 H1): an Overlord's or another observer's delivery never suppresses the lane lead's entry. No live lead, a failed
     * lookup, an empty final, or a different final (a later turn: new hash) all return false, so the entry is still written.
     */
    async function laneLeadHasFinal(paseo: Paseo, teamId: string, lane: string, worker: string, last: string, now = Date.now()): Promise<boolean> {
      if (!teamId || !String(last ?? "").trim()) return false;
      const lead = await findLead(paseo, teamId, lane).catch(() => null);
      return !!lead?.id && isFinalForwarded(String(lead.id), worker, finalHashOf(last), now);
    }

    type ArchiveBatchCtx = {
      roster?: Promise<AgentSnap[]>;
      openAskCache: Map<string, Promise<Set<string> | null>>;
      dirtyCache: Map<string, Promise<boolean>>;
    };

    const archivingWorkers = new Map<string, Promise<{ archived: boolean; reason?: string }>>();

    function batchRoster(paseo: Paseo, batch?: ArchiveBatchCtx): Promise<AgentSnap[]> {
      if (batch) {
        if (!batch.roster) batch.roster = workerRoster(paseo).then((m) => [...m.values()]);
        return batch.roster;
      }
      return workerRoster(paseo).then((m) => [...m.values()]);
    }

    const OPEN_ASK_SQUAD_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
    const ALL_OPEN_ASKS_KEY = "\u0000all";

    function loadOpenAskTeamDefs(teams: TeamDef[], homeDir = baseDir()): TeamDef[] | null {
      const byKey = new Map<string, TeamDef>();
      const addTeam = (t: TeamDef) => {
        const id = String(t?.id ?? "");
        if (!OPEN_ASK_SQUAD_ID_RE.test(id)) return false;
        const key = id.toLowerCase();
        if (!byKey.has(key)) byKey.set(key, t);
        return true;
      };
      for (const t of teams) {
        if (!addTeam(t)) return null; // fail closed if registry has an unscannable team id
      }
      const teamsFile = resolveTeamsFilePath();
      try {
        const raw = fs.readFileSync(teamsFile, "utf8").replace(/^\uFEFF/, "");
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed?.teams)) return null;
        for (const t of parsed.teams) {
          if (!addTeam(t)) return null;
        }
      } catch (e: any) {
        if (e?.code !== "ENOENT") return null; // fail closed if teams.json exists but is unreadable/corrupt
      }
      const teamsDir = path.join(homeDir, "teams");
      try {
        for (const entry of fs.readdirSync(teamsDir, { withFileTypes: true })) {
          if (!entry.isDirectory()) {
            if (entry.isSymbolicLink()) return null; // fail closed: cannot rule out team dir behind symlink
            continue;
          }
          if (!OPEN_ASK_SQUAD_ID_RE.test(entry.name)) continue;
          const key = entry.name.toLowerCase();
          if (!byKey.has(key)) byKey.set(key, { id: entry.name, name: entry.name });
        }
      } catch (e: any) {
        if (e?.code !== "ENOENT") return null; // fail closed if teams/ cannot be listed
      }
      return [...byKey.values()];
    }

    async function workerHasOpenAsk(paseo: Paseo, worker: AgentSnap, now = Date.now(), batch?: ArchiveBatchCtx): Promise<boolean> {
      if (ownerNeedsYouOf(worker, now)) return true;
      const where = teamOf(worker.labels, worker.cwd);
      const teams = currentTeams();
      const loadTeamAskers = async (teamDef: TeamDef): Promise<Set<string> | null> => {
        const teamKey = teamDef.id.toLowerCase();
        const loadAskers = async (): Promise<Set<string> | null> => {
          try {
            const roster = await batchRoster(paseo, batch);
            const items = await openAskIndex.collectOpenDecisions({
              teams,
              selectedTeams: [teamDef],
              agents: roster,
              now,
              homeDir: baseDir(),
              strict: true,
            });
            return new Set<string>(items.map((it: any) => String(it?.askerId ?? "")).filter(Boolean));
          } catch {
            return null; // fail closed: never archive when open asks cannot be verified
          }
        };
        let pending = batch?.openAskCache.get(teamKey);
        if (!pending) {
          pending = loadAskers();
          batch?.openAskCache.set(teamKey, pending);
        }
        return pending;
      };
      if (!where?.team) {
        const allTeams = loadOpenAskTeamDefs(teams, baseDir());
        if (allTeams === null) return true; // fail closed
        for (const teamDef of allTeams) {
          const askers = await loadTeamAskers(teamDef);
          if (askers === null || askers.has(worker.id)) return true;
        }
        return false;
      }
      const teamKey = where.team.toLowerCase();
      const teamDef = teams.find((t) => String(t.id ?? "").toLowerCase() === teamKey) ?? { id: where.team, name: where.team };
      const askers = await loadTeamAskers(teamDef);
      return askers === null ? true : askers.has(worker.id);
    }

    async function checkWorkerDirty(cwd: string | undefined, batch?: ArchiveBatchCtx): Promise<boolean> {
      const key = cwd ?? "";
      if (batch) {
        let pending = batch.dirtyCache.get(key);
        if (!pending) {
          pending = Promise.resolve((deps.isWorktreeDirty ?? gitWorktreeDirty)(cwd)).then(Boolean, () => true);
          batch.dirtyCache.set(key, pending);
        }
        return pending;
      }
      try {
        return Boolean(await (deps.isWorktreeDirty ?? gitWorktreeDirty)(cwd));
      } catch {
        return true; // fail closed
      }
    }

    function isUnsettledSpecialistMember(agentId: string, s: AgentSnap): boolean {
      const labels = s.labels ?? {};
      if (String(labels["vs.scheduler-attempt"] ?? "").trim()) return false;
      const spScope = specialistScopeFor(labels, s.cwd);
      if (!spScope) return false;
      const team = (labels.specialistTeam ? getSpecialistTeam(spScope, labels.specialistTeam, { homeDir: baseDir() }) : null)
        ?? findOpenSpecialistTeamForAgent(spScope, agentId, { homeDir: baseDir() });
      if (!team || team.state !== "open") return false;
      const member = team.members.find((m: any) => m.agentId === agentId || m.memberId === agentId);
      return Boolean(member && member.status !== "done");
    }

    async function archiveDeliveredWorker(
      paseo: Paseo,
      agentId: string,
      opts: { turnEnded?: boolean; requireDoneMark?: boolean; batch?: ArchiveBatchCtx; rethrowArchiveError?: boolean; reportMs?: number } = {},
    ): Promise<{ archived: boolean; reason?: string }> {
      if (opts.requireDoneMark && !doneReported.has(agentId)) return { archived: false, reason: "no-done-mark" };
      while (true) {
        const inflight = archivingWorkers.get(agentId);
        if (!inflight) break;
        const prev = await inflight.catch(() => ({ archived: false, reason: "archive-error" }));
        if (prev.archived) return { archived: true };
        if (opts.requireDoneMark && !doneReported.has(agentId)) return { archived: false, reason: "no-done-mark" };
      }
      let settled = false;
      let run!: Promise<{ archived: boolean; reason?: string }>;
      run = (async (): Promise<{ archived: boolean; reason?: string }> => {
        try {
          const s = await snap(paseo, agentId);
          if (!s || s.archivedAt || !mayWake(snapshotWake(agentId, s))) {
            doneReported.delete(agentId);
            return { archived: false, reason: s?.archivedAt ? "already-archived" : "missing-or-unwakable" };
          }
          const labels = s.labels ?? {};
          if (isDigestAgent(labels) || String(labels.role ?? "").trim().toLowerCase() !== "worker") {
            doneReported.delete(agentId);
            return { archived: false, reason: "not-worker" };
          }
          const status = String((s as any).status ?? "").toLowerCase();
          if (ACTIVE_STATUSES.has(status) || s.bgHeld === true) return { archived: false, reason: "active" };
          if (status === "error") return { archived: false, reason: "error-status" }; // errored workers wait for grace in sweepDoneWorkersReport (idea-3394)
          if (((s as any).pendingPermissions?.length ?? 0) > 0 || (s as any).requiresAttention) return { archived: false, reason: "needs-attention" };
          if (isPromptEvidenceUnavailable(s)) return { archived: false, reason: "prompt-log-unavailable" };
          if (opts.reportMs !== undefined && isReportStaleOrUnverifiedAgainstPrompt(s, opts.reportMs)) {
            return { archived: false, reason: "stale-done-report" };
          }
          if (isUnsettledSpecialistMember(agentId, s)) return { archived: false, reason: "specialist-open" };
          if (isDuetDirector(s.labels)) {
            const painter = await liveDuetPainter(paseo, s, opts.batch);
            if (painter !== null) {
              doneReported.delete(agentId);
              log(`worker auto-close skipped: ${agentId} is the Art Director of live Painter ${painter || "(roster unreadable)"}`);
              return { archived: false, reason: "duet-partner" };
            }
          }
          if (await workerHasOpenAsk(paseo, s, Date.now(), opts.batch)) return { archived: false, reason: "open-ask" };
          if (await checkWorkerDirty(s.cwd, opts.batch)) return { archived: false, reason: "dirty" };
          // Re-read right before archiving (awaits above can outlast a fast follow-up send).
          const fresh = await snap(paseo, agentId);
          if (!fresh || fresh.archivedAt || !mayWake(snapshotWake(agentId, fresh))) {
            doneReported.delete(agentId);
            return { archived: false, reason: fresh?.archivedAt ? "already-archived" : "missing-or-unwakable" };
          }
          const freshStatus = String((fresh as any).status ?? "").toLowerCase();
          if (ACTIVE_STATUSES.has(freshStatus) || fresh.bgHeld === true || freshStatus === "error") return { archived: false, reason: "active-or-error" };
          if (((fresh as any).pendingPermissions?.length ?? 0) > 0 || (fresh as any).requiresAttention) return { archived: false, reason: "needs-attention" };
          if (isPromptEvidenceUnavailable(fresh)) return { archived: false, reason: "prompt-log-unavailable" };
          if (opts.reportMs !== undefined && isReportStaleOrUnverifiedAgainstPrompt(fresh, opts.reportMs)) {
            return { archived: false, reason: "stale-done-report" };
          }
          if (isUnsettledSpecialistMember(agentId, fresh)) return { archived: false, reason: "specialist-open" };
          if (fresh.lastPromptAt !== s.lastPromptAt || fresh.turns !== s.turns || fresh.lastSeq !== s.lastSeq) return { archived: false, reason: "follow-up" };
          const hasTurns = Number.isSafeInteger(fresh.turns) && (fresh.turns as number) >= 0;
          const hasLastSeq = Number.isSafeInteger(fresh.lastSeq) && (fresh.lastSeq as number) >= 0;
          let archived = false;
          if (deps.archiveAgentIf && (hasTurns || hasLastSeq)) {
            try {
              const res = await deps.archiveAgentIf(agentId, {
                ...(hasTurns ? { ifTurns: fresh.turns } : {}),
                ...(hasLastSeq ? { ifLastSeq: fresh.lastSeq } : {}),
                autoArchived: true,
              });
              if (res?.applied === false) {
                log(`worker auto-close skipped (stale snapshot): ${agentId}`);
                return { archived: false, reason: "cas-stale" };
              }
              doneReported.delete(agentId);
              archived = true;
            } catch (e) {
              log(`worker auto-close failed for ${agentId}: ${e}`);
              if (opts.rethrowArchiveError) throw e;
              return { archived: false, reason: "archive-error" };
            }
          } else {
            try {
              await deps.setLabels(agentId, { [AUTO_ARCHIVED_LABEL]: "1" });
            } catch (e) {
              log(`auto-archive marker failed for ${agentId}: ${e}`);
              if (opts.rethrowArchiveError) throw e;
              return { archived: false, reason: "label-error" };
            }
            try {
              await deps.archiveAgent(agentId);
              doneReported.delete(agentId);
              archived = true;
            } catch (e) {
              log(`worker auto-close failed for ${agentId}: ${e}`);
              await deps.setLabels(agentId, { [AUTO_ARCHIVED_LABEL]: "" }).catch(() => {});
              if (opts.rethrowArchiveError) throw e;
              return { archived: false, reason: "archive-error" };
            }
          }
          if (archived) {
            const prev = digested.get(agentId);
            if (prev !== undefined) digested.set(agentId, `0:${prev.replace(/^\d+:/, "")}`);
            turnEpoch.delete(agentId);
            if (!opts.turnEnded) inflightDigests.delete(agentId);
            log(`worker auto-closed after done report: ${agentId}`);
          }
          return { archived };
        } finally {
          settled = true;
          if (archivingWorkers.get(agentId) === run) archivingWorkers.delete(agentId);
        }
      })();
      if (!settled) archivingWorkers.set(agentId, run);
      return await run;
    }

    async function closeFinishedWorker(paseo: Paseo, agentId: string, opts: { turnEnded?: boolean; rethrowArchiveError?: boolean } = {}) {
      return archiveDeliveredWorker(paseo, agentId, { ...opts, requireDoneMark: true });
    }

    // Runner returns the whole roster without pageInfo. Cursor hosts need every page before
    // any archive can change page boundaries, or a Director's Painter can be ruled out.
    async function workerRoster(paseo: Paseo, includeArchived = false) {
      const agents = new Map<string, AgentSnap>();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      const maxPages = 50;
      for (let page = 0; page < maxPages; page++) {
        const { entries, pageInfo } = await paseo.agents.list({
          includeBackground: true, filter: { includeBackground: true, ...(includeArchived ? { includeArchived } : {}) }, page: { limit: 200, ...(cursor ? { cursor } : {}) },
        });
        for (const { agent } of entries) {
          if (agent?.id) agents.set(agent.id, { ...agent, labels: agent.labels ?? {} });
        }
        if (!pageInfo?.hasMore) return agents;
        const next = pageInfo.nextCursor;
        if (!next || cursors.has(next)) throw new Error("incomplete worker roster: missing or repeated cursor");
        cursors.add(next);
        cursor = next;
      }
      throw new Error(`incomplete worker roster: exceeded ${maxPages} pages`);
    }

    /** idea-783: the live Painter id an Art Director serves, null when none, "" when the roster could not be read. */
    async function liveDuetPainter(paseo: Paseo, director: AgentSnap, batch?: ArchiveBatchCtx): Promise<string | null> {
      try {
        return liveDuetPainterOf(director, await batchRoster(paseo, batch));
      } catch {
        return "";
      }
    }

    type DoneAuthorKind = "digest" | "manager" | "system" | "other";
    const SYSTEM_DONE_AUTHORS = new Set(["plugin", "scheduler", "server", "vibesquad-server"]);
    const VERDICT_RE = new RegExp(`^\\s*(?:UNVERIFIED\\b.*?:\\s*)?${VERDICT_PREFIX_SRC}(?:PASS|FAIL|NO-VERDICT)\\b`);
    const DONE_AUTHOR_CACHE_TTL_MS = 60_000;
    const DONE_AUTHOR_CACHE_MAX = 500;
    const doneAuthorKindCache = new Map<string, { kind: DoneAuthorKind; at: number }>();

    function cacheDoneAuthorKind(id: string, kind: DoneAuthorKind, now = Date.now()) {
      if (doneAuthorKindCache.size >= DONE_AUTHOR_CACHE_MAX) {
        const oldest = doneAuthorKindCache.keys().next().value;
        if (oldest !== undefined) doneAuthorKindCache.delete(oldest);
      }
      doneAuthorKindCache.set(id, { kind, at: now });
    }

    async function classifyDoneAuthorWithLookup(
      id: string,
      lookup: (agentId: string) => Promise<AgentSnap | null>,
      entry?: LogEntry,
    ): Promise<DoneAuthorKind> {
      const cleanId = String(id ?? "").trim();
      const lowerId = cleanId.toLowerCase();
      if (!cleanId || SYSTEM_DONE_AUTHORS.has(lowerId)) return "system";
      // Owner ("you") done lines carrying a verdict credit their refs (live and restart parity).
      if (lowerId === "you") return "other";
      const s = await lookup(cleanId).catch(() => null);
      if (s) {
        const labels = s.labels ?? {};
        if (isDigestAgent(labels)) return "digest";
        const role = String(labels.role ?? "").trim().toLowerCase();
        return ["lead", "brainstorm", "overlord"].includes(role) || isRetiredRole(role) ? "manager" : "other";
      }
      const origins = Array.isArray((entry as any)?.wakeOrigins) ? (entry as any).wakeOrigins : [];
      for (const origin of origins) {
        if (String(origin?.id ?? "").trim() !== cleanId) continue;
        const role = String(origin?.role ?? "").trim().toLowerCase();
        if (["lead", "brainstorm", "overlord"].includes(role) || isRetiredRole(role)) return "manager";
      }
      return "other";
    }

    function doneRefsCredited(kind: DoneAuthorKind, entry: LogEntry): boolean {
      if (kind === "digest") return true;
      if (kind === "manager" || kind === "system") return false;
      return VERDICT_RE.test(String(entry.text ?? ""));
    }

    function entryReportsFailure(entry: LogEntry): boolean {
      if (entryVerdict(entry)?.verdict === "PASS") return false;
      return reportsFailure(entry.text);
    }

    function noteWorkerDone(entry: LogEntry, epochs?: Map<string, number>) {
      // Live/restart parity with indexDoneEntries:
      // - The author itself is always eligible (non-worker roles fall out in closeFinishedWorker / recordSpecialistReportOutcome).
      // - Referenced ids (`refs`) are credited ONLY when the author is a digest agent, or a non-manager ("other", including
      //   owner "you") whose text starts with a verdict prefix. A lead/Buddy/Overlord (or retired manager / system author) `done`
      //   line that merely refs a worker must never close an active worker or mask a FAIL.
      const author = String(entry.agent ?? "").trim();
      const authorLower = author.toLowerCase();
      const ownIds = author && authorLower !== "you" && !SYSTEM_DONE_AUTHORS.has(authorLower) ? [author] : [];
      const extraRefs = [...new Set(
        (entry.refs ?? [])
          .map((x) => String(x ?? "").trim())
          .filter((x) => x && x !== author && x.toLowerCase() !== "you" && !SYSTEM_DONE_AUTHORS.has(x.toLowerCase())),
      )];
      const summary = String(entry.text ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
      const isFail = entryReportsFailure(entry);
      const reportTs = String(entry.completedAt ?? entry.ts ?? "").trim();

      const applyIds = (ids: string[], checkEpochs?: Map<string, number>) => {
        // idea-3141: a FAIL report stays unarchived for a fix round (same rule as sweepDoneWorkersReport).
        if (isFail) {
          for (const id of ids) {
            if (checkEpochs && checkEpochs.get(id) !== (turnEpoch.get(id) ?? 0)) continue;
            doneReported.delete(id);
            if (paseoApi) {
              void trackSpecialistWork(
                recordSpecialistReportOutcome(paseoApi, id, {
                  status: "failed",
                  summary: summary || "worker reported failure",
                  ...(reportTs ? { ts: reportTs } : {}),
                })
                  .catch((e: unknown) => log(`specialist-team fail report failed for ${id}: ${e}`)),
              );
            }
          }
          return;
        }
        for (const id of ids) {
          if (checkEpochs && checkEpochs.get(id) !== (turnEpoch.get(id) ?? 0)) continue;
          doneReported.add(id);
          if (paseoApi) {
            void trackSpecialistWork(
              recordSpecialistReportOutcome(paseoApi, id, {
                status: "done",
                summary: summary || `${id} completed`,
                ...(reportTs ? { ts: reportTs } : {}),
              })
                .catch((e: unknown) => log(`specialist-team done report failed for ${id}: ${e}`)),
            );
          }
          later(() => {
            if (paseoApi) void closeFinishedWorker(paseoApi, id).catch((e: unknown) => log(`worker auto-close failed for ${id}: ${e}`));
          }, WORKER_CLOSE_GRACE_MS);
        }
      };

      if (ownIds.length) applyIds(ownIds, epochs);
      if (!extraRefs.length) return;
      if (!author || SYSTEM_DONE_AUTHORS.has(authorLower)) return;
      if (authorLower === "you") {
        if (doneRefsCredited("other", entry)) applyIds(extraRefs, epochs);
        return;
      }
      const now = Date.now();
      const cached = doneAuthorKindCache.get(author);
      if (cached && now - cached.at < DONE_AUTHOR_CACHE_TTL_MS) {
        if (doneRefsCredited(cached.kind, entry)) applyIds(extraRefs, epochs);
        return;
      }
      const api = paseoApi;
      if (!api) return; // fail closed without a roster to verify author kind
      const refEpochs = epochs ?? new Map(extraRefs.map((id) => [id, turnEpoch.get(id) ?? 0] as const));
      void trackSpecialistWork(
        (async () => {
          let sawSnap = false;
          const kind = await classifyDoneAuthorWithLookup(
            author,
            async (id) => {
              const s = await snap(api, id);
              if (s) sawSnap = true;
              return s;
            },
            entry,
          );
          if (lifetime.signal.aborted) return;
          if (sawSnap || kind === "manager") cacheDoneAuthorKind(author, kind);
          if (!doneRefsCredited(kind, entry)) return;
          applyIds(extraRefs, refEpochs);
        })().catch((e: unknown) => log(`noteWorkerDone author check failed for ${author}: ${e}`)),
      );
    }

    /**
     * idea-450: true when this `[done]` is a duplicate of one read within the dedupe window — the same worker + verdict, even
     * from a different digest agent or a reworded retry. Marks the line as seen otherwise. Applied in noteEntry (one call per
     * log line): the re-route of a held wake through queueWake never re-runs this, so a retired lead's re-routed `[done]` is
     * still delivered once to the successor.
     */
    function rawVerdictCounts(line: string): string | null {
      // Keep 4-count C/H/M/L distinct when C > 0 so FAIL 1/0/0/0 and FAIL 0/1/0/0 never merge; fold crit=0 like parseVerdictLine.
      const numCounts = /\b(?:PASS|FAIL)[ \t]+(\d+\/\d+\/\d+(?:\/\d+)?)\b/i.exec(line)?.[1];
      if (numCounts) {
        const parts = numCounts.split("/");
        return parts.length === 4 && Number(parts[0]) === 0 ? parts.slice(1).join("/") : parts.join("/");
      }
      const kvMatch = /\b(?:PASS|FAIL)(?:[ \t]*[,:][ \t]*|[ \t]+)((?:(?:crit|major|minor|low)=\d+(?:[ \t]*,[ \t]*|[ \t]+)){2,3}(?:crit|major|minor|low)=\d+)/i.exec(line)?.[1];
      if (kvMatch) {
        const kv: Record<string, number> = {};
        for (const pair of kvMatch.split(/[ \t,]+/)) {
          const [k, val] = pair.toLowerCase().split("=");
          kv[k] = Number(val);
        }
        if ((kv.crit ?? 0) > 0) return `${kv.crit}/${kv.major}/${kv.minor}/${kv.low ?? 0}`;
      }
      return null;
    }

    function contradictoryVerdictKey(text: string): string {
      // Only reached when extractVerdictLine found no valid FAIL and no unambiguous PASS.
      for (const line of text.split(/\r?\n/)) {
        if (!contradictoryPass(line)) continue;
        const asFail = parseVerdictLine(line.replace(/PASS/i, "FAIL"));
        if (!asFail) continue;
        const target = asFail.base ? `${asFail.base}..${asFail.hash}` : asFail.hash;
        // Preserve any second sha on a contradictory twin PASS (`PASS 0/0/0 <a> <b>`) so different second shas never merge.
        const twinTail = line.trim().split(/\s+/).slice(3).find((tok) => /^[0-9a-f]{7,64}$/.test(tok) && tok !== asFail.hash) ?? "";
        const sev = asFail.severity ?? rawVerdictCounts(line) ?? `${asFail.high}/${asFail.medium}/${asFail.low}`;
        return `CONTRADICTORY PASS ${sev} ${target}${twinTail ? ` ${twinTail}` : ""}`;
      }
      return "";
    }

    function duplicateDoneRelay(entry: LogEntry): boolean {
      const worker = String(entry.refs?.[0] ?? entry.agent ?? "").trim();
      if (!worker) return false;
      const rawText = String(entry.text ?? "");
      // Digest [done] lines commonly follow the target with ": <summary>" (parseVerdictLine stops at whitespace/EOL).
      const cleanedText = rawText
        .split(/\r?\n/)
        .map((line) => line.replace(/([0-9a-f]{7,64}|\.md):(?=\s|$)/, "$1"))
        .join("\n");
      const line = extractVerdictLine(cleanedText);
      const v = line ? parseVerdictLine(line) : null;
      let verdict = "";
      if (v && line) {
        const target = v.base ? `${v.base}..${v.hash}` : v.hash;
        const sev = v.severity ?? rawVerdictCounts(line) ?? `${v.high}/${v.medium}/${v.low}`;
        verdict = `${v.verdict} ${sev} ${target}`;
      } else {
        verdict = contradictoryVerdictKey(cleanedText);
      }
      // Same worker + verdict is one completion; without a verdict key fall back to the exact text (non-reviewer worker).
      const key = verdict ? `${worker}\n${verdict}` : `${worker}\n${rawText.trim()}`;
      const now = Date.now();
      const at = relayedDone.get(key) ?? 0;
      if (now - at < DONE_RELAY_DEDUPE_MS) return true;
      relayedDone.set(key, now);
      if (relayedDone.size > 500) {
        for (const [k, v] of relayedDone) if (now - v >= DONE_RELAY_DEDUPE_MS) relayedDone.delete(k);
      }
      return false;
    }

    let logTail: Promise<void> | null = null;
    let heldLogs = false;

    function bindPaseo(p: Paseo) {
      paseoApi = p;
      if (p && heldLogs) {
        heldLogs = false;
        withoutWakeOrigins(() => scanLogs(false));
      }
      if (p && wakeQueue.length && !wakeTimer) scheduleWake();
    }

    // Only snapshot lookups yield. Later lines (including plain ones) must
    // stay behind any outstanding lookup for watch and relay deduplication.
    function acceptLine(team: string, entry: LogEntry): boolean {
      if (!WAKE_TYPES.has(entry.type)) return true;
      if (!mayWake(entry)) {
        logWakeRefused(String(entry.agent ?? ""), "origin-denied", formatWakeOrigin(entry));
        return true;
      }
      if (entry.refs != null && !Array.isArray(entry.refs)) {
        logWakeRefused(String(entry.agent ?? ""), "invalid-refs", formatWakeOrigin(entry));
        return true;
      }
      const lookup = runnerWakeRefs(entry).length > 0;
      const api = paseoApi;
      if (lookup && !api) return false;
      if (!lookup && !logTail) {
        noteEntry(team, entry);
        return true;
      }
      // A new turn can start while a report waits for authorization.
      const epochs = entry.type === "done" ? new Map([entry.agent, ...(entry.refs ?? [])].map(value => {
        const id = String(value ?? "").trim();
        return [id, turnEpoch.get(id) ?? 0] as const;
      })) : undefined;
      const next = (logTail ?? Promise.resolve()).then(async () => {
        if (lookup && !await authorizeEntry(api, entry)) return;
        if (!lifetime.signal.aborted) noteEntry(team, entry, epochs);
      }).catch(err => log(`log wake failed: ${err}`));
      logTail = next;
      void next.then(() => { if (logTail === next) logTail = null; });
      return true;
    }

    function noteEntry(team: string, entry: LogEntry, epochs?: Map<string, number>) {
      // idea-3141: recovered old/already-delivered [done] lines are logged durably without waking anyone or triggering 3s auto-close.
      if (entry.type === "done" && entry.silent === true) return;
      if (entry.type === "done") noteWorkerDone(entry, epochs);
      const taken = watch?.onLogEntry(team, entry) ?? [];
      if (taken.length) watchTaken.set(entry, taken);
      // idea-450: a duplicate [done] line (a digest re-running `vs log done`) must not wake the lead a second time.
      if (entry.type === "done" && duplicateDoneRelay(entry)) return;
      // B11a: an asleep Squad's lead is not woken by agent log lines; the owner's own `you` lines still wake it.
      if (!isOwnerWake(entry) && teamAsleep(team, entry.lane, "lead")) return;
      queueWake(team, entry);
    }

    // ---- Hook 3b: watch sets (server/watch-sets.mjs) ------------------------
    // A watch set's items are held back from the per-event wakes above (dispatchWakes asks watchHolds), and the set's own ping
    // rides the same delivery path: it is queued in pendingWake for the owner (or, if the owner is retired, the lane's live lead)
    // and sent by flushWake, which persists attemptedAt before the send so a ping is never sent twice.

    const watchTaken = new WeakMap<LogEntry, string[]>(); // log entry -> open watch sets that took it over
    const watchKeyOf = new WeakMap<LogEntry, string>(); // queued wake entry -> the watch ping it carries
    const watchSourceOf = new WeakMap<LogEntry, { team: string; lane: string }>(); // queued watch-ping entry -> source (team, lane)
    /** idea-450: queued watch-ping entry -> the (worker, hash) finals it carries, marked forward only after the send succeeds. */
    const watchEntryFinals = new WeakMap<LogEntry, Array<{ worker: string; hash: string }>>();
    const watchSending = new Set<string>(); // ping keys inside an in-flight flushWake send
    const watchDeliveredMax = Math.max(1, deps.watchDeliveredMax ?? 4096);
    const watchDelivered = new Set<string>(); // ping keys already sent via flushWake (never wake twice), bounded FIFO
    function rememberWatchDelivered(key: string) {
      if (watchDelivered.has(key)) watchDelivered.delete(key);
      watchDelivered.add(key);
      while (watchDelivered.size > watchDeliveredMax) {
        const oldest = watchDelivered.values().next().value;
        if (oldest === undefined) break;
        watchDelivered.delete(oldest);
      }
    }
    const watchOpts =
      deps.watchSets === false ? null : (deps.watchSets ?? (deps.startWatcher && deps.subscribeRunnerEvents ? {} : null));
    const watch: WatchEngine | null = watchOpts
      ? createWatchEngine({
          asleep: teamAsleep,
          ...watchOpts,
          getAgent: (id: string) => getWatchAgent(paseoApi, id),
          lastMessage: async (id, o) => {
            if (!paseoApi) return "";
            return o?.reviewer ? lastReviewTurn(paseoApi, id, o.completedOnly) : lastAssistantText(paseoApi, id, true, o?.completedOnly);
          },
          deliver: (d: WatchDelivery) => deliverWatchPing(d),
          spawnDigest: (d: WatchDelivery) => spawnWatchDigest(paseoApi, d),
          nudge: (id: string, text: string) => nudgeIdleWorker(id, text),
          log,
        })
      : null;
    if (watch) {
      try {
        watch.start();
      } catch (err) {
        log(`watch sets start failed: ${err}`);
      }
      if (deps.subscribeRunnerEvents) {
        try {
          stops.push(deps.subscribeRunnerEvents((ev: any) => watch.onRunnerEvent(ev)));
        } catch (err) {
          log(`watch sets runner subscription failed: ${err}`);
        }
      }
    }

    /** Where a set's ping goes: its owner while live, else the current live lead of the set's lane (the successor). */
    async function resolveWatchTarget(paseo: Paseo, set: WatchSet): Promise<AgentSnap | null> {
      const owner = await snap(paseo, set.owner);
      const live = owner && isLiveAgent(owner) ? owner : null;
      // idea-871: a live owner that handed off (former-lead / "(old)") is not the target while the lane has a current lead.
      if (live && !isFormerLeadSnap(live)) return live;
      const lane = set.lane || owner?.labels?.lane || "";
      const team = set.team || owner?.labels?.team || "";
      if (!team) return live;
      return (await findLead(paseo, teamIdOf(team, currentTeams()), lane)) ?? live;
    }

    /**
     * idea-418: a ping for a retired owner was routed to the lane's live lead (resolveWatchTarget): that lead adopts the set, so
     * it can cancel it and later pings go to it directly. Heals sets orphaned before the lead handoff re-owned them. True when
     * `target` owns the set afterwards (just adopted, or a concurrent offer adopted it first). Needs a positive retired read of
     * the owner: a refresh hiccup (snap null) only reroutes this one ping, it never moves a live owner's set.
     */
    async function adoptRetiredWatch(paseo: Paseo, set: WatchSet, target: AgentSnap): Promise<boolean> {
      if (!watch || !set?.owner || target.id === set.owner) return false;
      const owner = await snap(paseo, set.owner);
      if (!owner || isLiveAgent(owner)) return watch.get(set.id)?.owner === target.id;
      const { reowned } = await watch.reown(set.id, set.owner, target.id, "retired-owner delivery");
      if (reowned.length) log(`watch ${set.id}: re-owned ${set.owner} -> ${target.id} (owner retired)`);
      return reowned.length > 0 || watch.get(set.id)?.owner === target.id;
    }

    /**
     * idea-160: the Squad Overlord (the team's hub-lane Lead) for an escalation-2 ping. Never null while anyone is live: a Squad
     * without a hub lane/Lead falls back to the home Squad's Overlord (`vs who lead --lane vibesquad`), then to the watch
     * owner's own target, and logs which fallback was used (the real teams.json flags every Squad's hub, so this is a safety net).
     */
    async function resolveWatchOverlord(paseo: Paseo, set: WatchSet): Promise<AgentSnap | null> {
      const teams = currentTeams();
      const hubLead = async (teamId: string) => {
        const team = teams.find((t) => t.id === teamId);
        const hub = team?.lanes?.find((l) => isHubCwd(team, l.id));
        return hub ? findLead(paseo, teamId, hub.id) : null;
      };
      const teamId = teamIdOf(set.team || (await snap(paseo, set.owner))?.labels?.team, teams);
      const own = teamId ? await hubLead(teamId) : null;
      if (own) return own;
      const home = await hubLead("vibesquad");
      if (home) {
        log(`watch ${set.id}: no live hub Lead for ${teamId || "?"}; escalation 2 goes to the vibesquad Overlord ${home.id}`);
        return home;
      }
      const owner = await resolveWatchTarget(paseo, set);
      if (owner) log(`watch ${set.id}: no live Overlord anywhere; escalation 2 goes to the owner's target ${owner.id}`);
      return owner;
    }

    /** idea-160 / idea-3037: the one auto-nudge for a worker idle without a report. Re-checks it is an idle, live worker (never a lead/brainstorm/coordinator) and never interrupts a running turn. */
    async function nudgeIdleWorker(id: string, text: string) {
      if (!paseoApi) return;
      const w = await snap(paseoApi, id);
      if (!w || w.archivedAt || w.status !== "idle" || !isLiveAgent(w) || !mayWake(snapshotWake(id, w))) return;
      const rawRole = String(w.labels?.role ?? "").trim().toLowerCase();
      if (effectiveAgentRole(w) !== "worker" || rawRole === "overlord") return;
      await withWakeOrigins(snapshotWake(id, w), () => paseoApi.agents.ref(id).send(text, { serverPing: true })).catch((e: unknown) => log(`watch idle nudge to ${id} failed: ${e}`));
    }

    /** True when `entry` was taken over by a watch set whose ping goes to `leadId`: the set's one ping replaces this wake. */
    async function watchHolds(paseo: Paseo, entry: LogEntry, leadId: string): Promise<boolean> {
      const setIds = watchTaken.get(entry);
      if (!watch || !setIds?.length) return false;
      for (const set of await watch.holdingSets(entry, setIds)) {
        if ((await resolveWatchTarget(paseo, set))?.id === leadId) {
          // idea-351: the set's ping still pending for this lead: fold the held text into it, else the watch already reported the agent.
          const pend = (pendingWake.get(leadId) ?? []).find((e) => watchKeyOf.has(e) && (e.refs ?? []).includes(set.id));
          if (pend && !pend.text.includes(entry.text)) pend.text += `
(Also reported: [${entry.type}] ${entry.text})`;
          return true;
        }
      }
      return false;
    }

    /** The lead whose pendingWake holds this ping, "" when it is in the debounce queue or mid-send, null when it is nowhere. */
    function watchQueuedAt(key: string): string | null {
      for (const [leadId, q] of pendingWake) if (q.some((e) => watchKeyOf.get(e) === key)) return leadId;
      if (watchSending.has(key) || wakeQueue.some((w) => watchKeyOf.get(w.entry) === key)) return "";
      return null;
    }

    /** The engine's deliver hook. Re-offered every retryMs until attempted: a queued ping gets a flush nudge, a dropped one is re-queued. */
    async function deliverWatchPing(d: WatchDelivery) {
      if (!mayWake(d, d.set, ...d.set.items)) return;
      const paseo = paseoApi;
      if (!paseo) return;
      if (watchDelivered.has(d.key)) return;
      if (d.team && teamAsleep(d.team, d.lane)) return; // M2: source lane asleep/held; leave unattempted for watch engine retry
      const queuedAt = watchQueuedAt(d.key);
      if (queuedAt !== null) {
        if (queuedAt) void flushWake(paseo, queuedAt);
        return;
      }
      const toOverlord = d.target === "overlord";
      const target = toOverlord ? await resolveWatchOverlord(paseo, d.set) : await resolveWatchTarget(paseo, d.set);
      if (!target) return log(`watch ${d.setId}: no live ${toOverlord ? "Overlord" : "owner or lead"} for ${d.team}/${d.lane}; ping held`);
      if (watchDelivered.has(d.key) || watchQueuedAt(d.key) !== null) return; // queued or delivered by a concurrent offer meanwhile
      // idea-419: the ping text carries raw item reports (watch-sets.mjs itemLine) or a W4 merged digest: redacted like the finals.
      const head = (await redactReportText(d.text, [target.cwd])) || REDACTION_WITHHELD;
      const adopted = !toOverlord && target.id !== d.owner && (await adoptRetiredWatch(paseo, d.set, target));
      if (watchDelivered.has(d.key) || watchQueuedAt(d.key) !== null) return; // queued or delivered while the re-own write waited on the lock
      const text = toOverlord
        ? `${head}\n(Escalated to you as the Squad Overlord; watch owner ${d.owner}.)`
        : target.id === d.owner
          ? head
          : adopted
            ? `${head}\n(Watch owner ${d.owner} is retired; the watch is now yours as the lane's lead: \`vs watch cancel ${d.setId}\` stops it.)`
            : `${head}\n(Watch owner ${d.owner} is retired; delivered to you as the lane's lead.)`;
      // idea-352: the watched workers' final messages ride the completion ping once, redacted; they sit outside the W4 merge text.
      // idea-450: only finals actually delivered by this ping (finalRefs) are candidates to mark; a final already sent to this
      // recipient (relay-first) is dropped from the detail so it is never sent twice.
      let detail = d.detail ? await redactReportText(d.detail, [target.cwd]) : "";
      const finals: Array<{ worker: string; hash: string }> = [];
      for (const ref of d.finalRefs ?? []) {
        const item = (d.set?.items ?? []).find((i) => i.ref === ref);
        const final = String((item as any)?.final ?? "").trim();
        if (!final) continue;
        finals.push({ worker: ref, hash: finalHashOf(final) });
      }
      const already = finals.filter((f) => isFinalForwarded(target.id, f.worker, f.hash));
      const keep = finals.filter((f) => !isFinalForwarded(target.id, f.worker, f.hash));
      if (already.length) {
        const rebuilt = finalsTextFor(d.set, already.map((f) => f.worker));
        detail = rebuilt ? await redactReportText(rebuilt, [target.cwd]) : "";
      }
      if (d.team && teamAsleep(d.team, d.lane)) return; // M2: source lane put on hold while deliverWatchPing awaited
      const entry: LogEntry = { ts: new Date().toISOString(), agent: "watch", lane: d.lane, type: "watch", text: detail ? `${text}

${detail}` : text, refs: [d.setId, ...runnerWakeRefs(d.set)] };
      Object.assign(entry, wakeFields(d, d.set, ...d.set.items));
      watchKeyOf.set(entry, d.key);
      watchSourceOf.set(entry, { team: d.team, lane: d.lane });
      if (keep.length) watchEntryFinals.set(entry, keep); // marked forward after the send (flushWake)
      pendingWake.set(target.id, [...(pendingWake.get(target.id) ?? []), entry]);
      void flushWake(paseo, target.id);
    }

    /** W4: a too-long watch ping is merged by one Pre-check - Flash worker; the merged digest is then delivered through the wake path. */
    async function spawnWatchDigest(paseo: Paseo, d: WatchDelivery): Promise<boolean> {
      if (!paseo) return false;
      try {
        const target = await resolveWatchTarget(paseo, d.set);
        if (!target) {
          log(`watch ${d.setId}: no live owner or lead for ${d.team}/${d.lane}; cannot spawn merge`);
          return false;
        }
        await adoptRetiredWatch(paseo, d.set, target);
        const where = teamOf(target.labels, target.cwd);
        const team = d.team || where?.team || target.labels?.team || "";
        const lane = d.lane || where?.lane || target.labels?.lane || "";
        const digestProfile = resolveStoredProfile(DIGEST_PROFILE, DIGEST_PROVIDER, DIGEST_PROFILE, "worker");
        const provider = digestProfile ? `${digestProfile.provider}/${digestProfile.model}` : DIGEST_PROVIDER;
        const modeId = digestProfile?.modeId || DIGEST_MODE_ID;
        const thinkingOptionId = digestProfile?.thinkingOptionId || DIGEST_THINKING_OPTION_ID;
        const featureValues = digestProfile?.featureValues ? { ...digestProfile.featureValues } : { approvalPolicy: "skip" };
        const prompt = [
          // idea-883: verdicts are never the merge worker's call. A Flash merge once read "3/3 pass" off a truncated FAIL review and
          // wrote PASS (w-d81540c8); the code-read verdict block is prepended below and any verdict word the worker writes is masked.
          `You are a digest agent. Merge the watch-set report below into at most 15 lines, keeping every agent id, commit hash and the key finding of each item. Drop nothing that matters.`,
          `Do NOT write PASS, FAIL or any verdict word, and do not judge whether an item passed: the verdicts are read from each agent's own verdict line in code and printed above your digest.`,
          `Output ONLY the merged digest text. Do not run any commands, do not send messages, and do not modify files.`,
          ``,
          `--- watch ${d.setId} report ---`,
          (await redactReportText(d.text, [target.cwd])) || REDACTION_WITHHELD, // idea-419: the merge worker is an agent too
        ].join("\n");
        const handle = await paseo.agents.create({
          config: { provider, modeId, thinkingOptionId, featureValues },
          cwd: target.cwd,
          title: `${DIGEST_ROLE} digest`,
          prompt,
          labels: { team, lane, role: "worker", profile: DIGEST_ROLE, digestFor: d.setId },
          serverPing: true,
          env: { VS_PROFILE: DIGEST_ROLE },
          autoArchive: true,
        });
        const createdId = String(handle?.id ?? handle?.agent?.id ?? "").trim();
        if (!createdId) {
          log(`watch ${d.setId}: merge spawn returned no agent id`);
          return false;
        }
        // Await the worker's turn so a failure is detected and `autoArchive` runs; then read the merged digest it produced.
        const res = await (handle?.waitForFinish ? awaitDigestFinish(paseo, handle, createdId) : Promise.resolve(null));
        const ok = !res?.status || ["idle", "completed", "finished"].includes(res.status);
        const merged = ok ? await lastAssistantText(paseo, createdId) : "";
        if (!merged) {
          log(`watch ${d.setId}: merge worker produced no digest`);
          return false;
        }
        const vb = verdictBlock(d.set);
        await deliverWatchPing({ ...d, text: `${vb ? `${vb}\n` : ""}${maskVerdictWords(merged)}` });
        return true;
      } catch (err) {
        log(`watch ${d.setId} merge spawn failed: ${err}`);
        return false;
      }
    }

    /**
     * A retired lead never gets its children's notifications. Relay their turn
     * endings to the current active lead in the same (team, lane) instead.
     */
    async function relayFromFormerLead(paseo: Paseo, agent: any, labels: Labels) {
      const where = teamOf(labels, agent.cwd);
      if (!where) return;
      const isSelfFormer = isRetiredRole(labels.role);
      let relay = isSelfFormer;
      let targetId = String(agent.id ?? "former-lead");
      const parentId = agent.parentAgentId as string | undefined;
      // Only a child that is not itself a live holder: a live lead/Buddy spawned by a since-retired Buddy (or lead) is the
      // wake target, so relaying its turn ends wakes itself (site-polish: relay-old x19 on every lead turn).
      const liveHolder = ["lead", "brainstorm"].includes(String(effectiveAgentRole({ labels }) ?? ""));
      if (!relay && parentId && !liveHolder) {
        const parent = await snap(paseo, parentId);
        if (isRetiredRole(parent?.labels.role)) {
          relay = true;
          targetId = String(parent?.id ?? parentId);
        }
      }
      if (!relay) return;
      // A relay is routine (the old lead finishing up, or its children ending turns): its own
      // `relay-old` counter, so `misroute-old` counts only real sends to a retired agent.
      const dateStr = new Date().toISOString().slice(0, 10);
      const countKey = `${dateStr}:${where.team}`;
      const dailyCount = (relayCounts.get(countKey) ?? 0) + 1;
      relayCounts.set(countKey, dailyCount);
      appendLog(where.team, {
        agent: String(agent.id ?? "former-lead"),
        lane: where.lane,
        type: "metric",
        text: `relay-old: date=${dateStr} count=${dailyCount} target=${targetId}`,
        refs: agent.id ? [String(agent.id)] : [],
      });
      // B11a: an asleep Squad's lead is not woken by a former lead's children finishing.
      if (teamAsleep(where.team, where.lane, "lead")) return;
      queueWake(where.team, {
        ts: new Date().toISOString(),
        agent: String(agent.id ?? "former-lead"),
        lane: where.lane,
        type: "done",
        text: `Relayed from former lead: child/turn completed on ${agent.title || agent.id}`,
        refs: agent.id ? [String(agent.id)] : [],
      });
    }

    /** Keep `## Who's here` in the lane brief current (live titles + worker count, no IDs). */
    async function refreshLaneWhosHere(paseo: Paseo, lane: string) {
      try {
        const res = await paseo.agents.list({ includeBackground: true, filter: { includeBackground: true }, page: { limit: 200 } });
        const agents = (res.entries as any[]).map((e) => ({ ...e.agent, labels: e.agent.labels ?? {} }));
        refreshWhosHere({ laneId: lane, agents, rootDir: REPO_ROOT });
      } catch (e) {
        log(`whos-here refresh failed: ${e}`);
      }
    }

    /** Lane integrity: a lane keeps one live lead and one live brainstorm per (team, lane, topic); the predecessor is marked former-*. */
    async function retirePredecessors(paseo: Paseo, newId: string, role: string, team: string, lane: string, topic = "") {
      const newSnap = await snap(paseo, newId);
      const handoffFrom = newSnap?.labels?.["vs.handoff-from"] ?? "";
      const skipMetric = (reason: string, refs: string[]) => {
        log(`skipped retire in ${team}/${lane}: ${reason}`);
        try {
          appendLog(team, { agent: "plugin", lane, type: "metric", text: `skipped-retire-mismatch: ${reason}`, refs });
        } catch (err) {
          log(`skipped-retire metric write failed: ${err}`);
        }
      };
      // The new agent's own lane is a guess (lane label disagrees with legacy lead label): retire nobody.
      const newMismatch = newSnap ? laneLeadMismatch(newSnap, currentTeams()) : "";
      if (newMismatch) {
        skipMetric(`new=${newId} ${newMismatch} role=${role}`, [newId]);
        return;
      }
      const res = await paseo.agents.list({ includeBackground: true, filter: { includeBackground: true }, page: { limit: 200 } });
      const others = (res.entries as any[])
        .map((e) => ({ ...e.agent, labels: e.agent.labels ?? {} }) as AgentSnap)
        .filter((a) => a.id !== newId && !a.archivedAt && !a.internal)
        .filter((a) => !isRetiredAgent(a))
        // Only agents created before the new one are its predecessors (a replayed `created` must not retire a later sibling).
        .filter((a) => {
          const mine = Date.parse((newSnap as any)?.createdAt ?? "");
          const theirs = Date.parse((a as any).createdAt ?? "");
          return !Number.isFinite(mine) || !Number.isFinite(theirs) || theirs <= mine;
        })
        .filter((a) => sameLaneRole(a, { role, team, lane, topic }, currentTeams()));
      const pendingOldId = handoffFrom || handoffCoordinator.getPendingTakeover(newId)?.oldLeadId || "";
      for (const old of others) {
        if (role === "lead" && (pendingOldId ? old.id === pendingOldId : handoffCoordinator.hasPendingTakeover(newId))) {
          // Delayed retirement: wait until successor confirms takeover in turn_ended / confirmTakeover.
          continue;
        }
        // Never retire a candidate whose lane is itself a guess: either its lane label
        // disagrees with its legacy lead label, or its lane label is unregistered and cwd filled in.
        const oldMismatch = laneLeadMismatch(old, currentTeams());
        if (oldMismatch) {
          skipMetric(`old=${old.id} new=${newId} ${oldMismatch} role=${role}`, [old.id, newId]);
          continue;
        }
        const oldResolved = resolveAgentIdentity(old, { cwd: old.cwd, teams: currentTeams() });
        if (oldResolved.autofixedFromCwd && oldResolved.callerLane && oldResolved.callerLane.toLowerCase() !== oldResolved.laneId.toLowerCase()) {
          skipMetric(`old=${old.id} new=${newId} lane=${oldResolved.callerLane} cwd-lane=${oldResolved.laneId} role=${role}`, [old.id, newId]);
          continue;
        }
        const former = role === "lead" ? "former-lead" : "former-brainstorm";
        const ord = old.labels.ord;
        const laneName = currentTeams().flatMap((t: any) => t.lanes ?? []).find((x: any) => x.id === lane || x.aliases?.includes(lane))?.name ?? lane;
        const oldTitle = (old.title ?? "").trim();
        const name =
          role === "lead"
            ? ord
              ? formatDisplayTitle({
                  role: "former-lead",
                  laneId: lane,
                  laneName,
                  code: laneCodeFor(lane, currentTeams()),
                  ord,
                  job: old.labels.job,
                })
              : `(old) ${oldTitle}`
            : `(old) ${oldTitle || "Buddy"}`;
        if (role === "brainstorm") {
          // The brief is the Buddy handoff: make sure it holds the predecessor's last turn
          // and the log names both Buddies before anything is relabelled or archived.
          let brief = "missing";
          try {
            brief = snapshotIntoBrief(deps.briefRoot ?? briefRootFor("", lane, REPO_ROOT), lane, old, await lastAssistantText(paseo, old.id));
          } catch (err) {
            log(`brief snapshot failed for ${old.id}: ${err}`);
          }
          try {
            appendLog(team, {
              agent: "plugin",
              lane,
              type: "metric",
              text: `brainstorm-retired: old=${old.id} new=${newId} lane=${lane}${topic ? ` topic=${topic}` : ""} brief=${brief}`,
              refs: [old.id, newId],
            });
          } catch (err) {
            log(`brainstorm-retired metric write failed: ${err}`);
          }
        }
        let renamed = true;
        await deps.setLabels(old.id, { role: former, ...(role === "lead" && ord ? { ord } : {}) }, name).catch((e) => {
          renamed = false;
          log(`retire failed: ${e}`);
        });
        log(`retired ${old.id} (${role} -> ${former}) in ${team}/${lane}`);
        if (role === "brainstorm" && renamed) scheduleBuddyArchive(paseo, old.id);
      }
    }

    /** Archive a retired Buddy after a grace period, never mid-turn and never if it was restored. */
    function scheduleBuddyArchive(paseo: Paseo, id: string, attempt = 0) {
      const grace = Math.max(0, deps.brainstormArchiveGraceMs ?? 120_000);
      later(async () => {
        const cur = await snap(paseo, id);
        if (!cur || cur.archivedAt || cur.status === "closed") return;
        if (cur.labels.role !== "former-brainstorm") return;
        if (cur.status === "running" && attempt < 15) return scheduleBuddyArchive(paseo, id, attempt + 1);
        // Paseo archives children with their parent: detach the Buddy's live lead (and anything else it
        // spawned) first, and keep the Buddy unarchived if that fails (docs/PLAN_BUGS_BATCH1.md block 0).
        const { detached, failed } = await detachLiveChildren(id, {
          list: async () =>
            ((await paseo.agents.list({ includeBackground: true, filter: { includeBackground: true }, page: { limit: 200 } })).entries as any[]).map(
              (e) => e.agent,
            ),
          detach: (childId: string) => paseo.agents.ref(childId).detach(),
        });
        if (detached.length) log(`detached ${detached.join(", ")} from retired Buddy ${id} before archive`);
        if (failed.length) return log(`kept ${id} unarchived: could not detach ${failed.map((f) => f.id).join(", ")}`);
        await Promise.resolve()
          .then(() => paseo.agents.ref(id).archive())
          .catch(() => deps.archiveAgent(id))
          .catch((e: unknown) => log(`archive failed for ${id}: ${e}`));
      }, grace);
    }

    async function findLead(paseo: Paseo, team: string, lane: string, role: "lead" | "brainstorm" = "lead"): Promise<AgentSnap | null> {
      const res = await paseo.agents.list({ includeBackground: true, filter: { includeBackground: true }, page: { limit: 200 } });
      const wantLane = (lane || "").toLowerCase();
      const leads = (res.entries as any[])
        .map((e) => ({ ...e.agent, labels: e.agent.labels ?? {} }) as AgentSnap)
        .filter((a) => isLiveAgent(a))
        .filter((a) => effectiveAgentRole(a) === role)
        .filter((a) => !isFormerLeadSnap(a)) // idea-871: "(old)" is never the lane's lead, whatever its role label says
        .filter((a) => {
          const d = deriveTeamForSpawn(a.labels, a.cwd, currentTeams());
          const aTeam = teamIdOf(d.team || a.labels.team, currentTeams());
          const aLane = (d.lane || a.labels.lane || a.labels.lead || "").toLowerCase();
          return aTeam === team && (!wantLane || aLane === wantLane);
        });
      return resolveLeadWinner(leads).winner ?? null;
    }

    /** idea-871: the current lead of a former lead's lane (other than itself), null when there is none. */
    async function formerLeadSuccessor(paseo: Paseo, old: AgentSnap): Promise<AgentSnap | null> {
      const where = teamOf(old.labels, old.cwd);
      if (!where) return null;
      const cur = await findLead(paseo, teamIdOf(where.team, currentTeams()), where.lane);
      return cur && cur.id !== old.id ? cur : null;
    }

    const staleSendersLogged = new Set<string>();

    async function handleSendAgentPrompt(input: any, ctx?: { paseo?: Paseo }) {
      const paseo = ctx?.paseo ?? paseoApi;
      if (!paseo) return undefined;
      const req = input?.request ?? input ?? {};
      const targetId = String(
        req.agentId ?? req.targetAgentId ?? req.to ?? input?.agentId ?? input?.targetAgentId ?? "",
      ).trim();
      if (!targetId) return undefined;
      const promptText = String(
        req.prompt ?? req.message ?? req.text ?? input?.prompt ?? input?.message ?? input?.text ?? "",
      );
      const senderId = String(
        req.senderAgentId ??
          req.sourceAgentId ??
          req.fromAgentId ??
          input?.senderAgentId ??
          input?.sourceAgentId ??
          input?.fromAgentId ??
          "",
      ).trim();

      const target = await snap(paseo, targetId);
      if (!target) return undefined;
      const rawRole = String(target.labels?.role ?? "").trim().toLowerCase();
      // A worker closed by the done-report path is not a retired holder: the send revives it (RunnerBackend unarchives it).
      if (target.labels?.[AUTO_ARCHIVED_LABEL] === "1" && rawRole === "worker") return undefined;
      // Only a lead/Buddy has a successor. A worker (archived, closed, or re-pointed) is never redirected to the lane's lead:
      // the send goes to the worker itself (idea-86: it was relayed to a stale lead id and the worker never got the prompt).
      if (rawRole === "worker") return undefined;
      const isAutoArchived = Boolean(target.archivedAt && target.labels?.[AUTO_ARCHIVED_LABEL] === "1");
      const isAutoArchivedLeadOrBuddy = isAutoArchived && LEAD_BUDDY_SWEEP_ROLES.has(rawRole);
      const isRetired = Boolean(target.archivedAt || isRetiredLeadSnap(target) || (target.status === "closed" && target.resumable !== true));
      // A closed-but-resumable holder (a lost lead/Buddy) is live: a send to it must not resume a losing predecessor into a
      // duplicate-lead CONFLICT, so redirect to the live winner when one exists; otherwise the runner resumes it in place.
      const closedResumable = target.status === "closed" && target.resumable === true;
      if (!isRetired && !closedResumable) return undefined;

      const { team: rawTeam, lane: rawLane } = deriveTeamForSpawn(target.labels, target.cwd, currentTeams());
      const team = teamIdOf(rawTeam || target.labels?.team || "", currentTeams());
      const lane = rawLane || target.labels?.lane || target.labels?.lead || team;
      const role = rawRole === "brainstorm" || rawRole === "buddy" || rawRole === "former-brainstorm" ? "brainstorm" : "lead";
      const lookupLane = rawLane || target.labels?.lane || target.labels?.lead || "";
      const current = await findLead(paseo, team, lookupLane, role);
      // The successor talking to its predecessor (handoff questions) is not a misroute.
      // Guard: a live lead/Buddy sending to an auto-archived lead/Buddy in the same role must not revive a second live holder (C).
      if (current && senderId && current.id === senderId) {
        if (isAutoArchivedLeadOrBuddy) {
          throw new Error(`${extractLeadShortName(target)} is auto-archived and ${current.id} is already the live ${role === "brainstorm" ? "Buddy" : "lead"} for ${team}/${lane}`);
        }
        return undefined;
      }
      // A lone closed-but-resumable holder is its own winner: resume it in place, no redirect.
      if (current && current.id === target.id) return undefined;
      const targetMetaOf = (a: AgentSnap) => {
        const labels = a.labels ?? {};
        return {
          id: a.id,
          status: a.status,
          exit: (a as any).exit,
          archivedAt: a.archivedAt,
          meta: {
            labels,
            team: labels.team,
            squad: labels.squad,
            lane: labels.lane,
            role: labels.role,
            profile: labels.profile,
          },
        };
      };
      const callerFromSnap = (a: AgentSnap | null) => {
        if (!a || a.status === "exited" || (a as any).exit || a.archivedAt) return null;
        const meta = { ...targetMetaOf(a).meta, profile: a.labels?.profile || a.profile, modeId: a.modeId,
          ...(a.readOnlySpawn ? { readOnlySpawn: true } : {}) };
        if ([meta?.role, meta?.labels?.role].some((r) => isRetiredRole(r))) return null;
        const { role: cRole, lane: cLane, team: cTeam, labels } = identityOf(meta);
        const orphan = String(labels.orphan ?? "").trim().toLowerCase();
        if (orphan === "1" || orphan === "true") return null;
        const teams = currentTeams();
        const teamDef = teams.find((t) => String(t.id ?? "").toLowerCase() === String(cTeam ?? "").toLowerCase());
        const hubLane = teamDef ? ((teamDef.lanes ?? []).find((l: any) => l?.hub === true)?.id ?? teamDef.id) : cTeam;
        const overlord = cRole === "lead" && !!cLane && !!cTeam && String(hubLane).toLowerCase() === cLane.toLowerCase();
        return { id: a.id, role: cRole, lane: cLane, team: cTeam, status: a.status, overlord,
          ...callerSpawnFields(meta, a.provider) };
      };
      const verifiedInput = input?.verifiedCaller ?? null;
      const callerInput = input?.caller ?? null;
      const deliverRedirect = async (
        chosen: AgentSnap,
        resolvedLane: string,
        resolvedRole: "lead" | "brainstorm",
        afterDeliver?: () => void,
      ) => {
        // Re-load the chosen successor and sender together right before delivery, enforce agentMay and
        // unchanged Squad, and pass redirectGuard so the runner re-checks atomically at delivery when no caller token is sent.
        let freshSuccessor: AgentSnap = chosen;
        let expectedTeam: string | undefined;
        if (verifiedInput || callerInput || senderId) {
          const chosenTeam = identityOf(targetMetaOf(chosen).meta).team;
          const [loaded, loadedSender] = await Promise.all([
            snap(paseo, chosen.id),
            verifiedInput || !senderId ? Promise.resolve(null) : snap(paseo, senderId),
          ]);
          const deny = () =>
            Object.assign(new Error(`${senderId || verifiedInput?.id || "agent"} may not redirect input to ${chosen.id}`), { status: 403 });
          if (!loaded || (!verifiedInput && senderId && !loadedSender)) throw deny();
          freshSuccessor = loaded;
          const targetMeta = targetMetaOf(freshSuccessor);
          const freshTeam = identityOf(targetMeta.meta).team;
          const callerRec = verifiedInput ?? (senderId ? callerFromSnap(loadedSender) : null);
          if (!callerRec || !freshTeam || freshTeam !== chosenTeam || !agentMay(callerRec, "input", targetMeta)) {
            throw deny();
          }
          expectedTeam = freshTeam;
        }
        const notice = redirectNoticeText(target, freshSuccessor, resolvedLane, resolvedRole);
        const sendOpts: Record<string, any> = {};
        if (senderId) sendOpts.senderId = senderId;
        if (callerInput) sendOpts.caller = callerInput;
        else if (senderId && expectedTeam) sendOpts.redirectGuard = { senderId, expectedTeam };
        await (Object.keys(sendOpts).length
          ? paseo.agents.ref(chosen.id).send(promptText, sendOpts)
          : paseo.agents.ref(chosen.id).send(promptText));
        afterDeliver?.();
        if (senderId) {
          await paseo.agents
            .ref(senderId)
            .send(notice, { serverPing: true })
            .catch(() => {});
        }
        return {
          redirected: true,
          agentId: chosen.id,
          targetAgentId: chosen.id,
          notice,
          request: { ...(input?.request ?? input), agentId: chosen.id },
        };
      };
      // H2/B/C: an auto-archived former-lead/former-brainstorm, lead, or Buddy with NO live winner revives on send instead of failing.
      // When two auto-archived role=lead or role=brainstorm/buddy agents share a lane (C), reuse resolveLeadWinner so only the winner is revived.
      if (!current && isAutoArchived) {
        if (LEAD_BUDDY_SWEEP_ROLES.has(rawRole)) {
          const all = await workerRoster(paseo, true).catch(() => null);
          if (all) {
            const wantLane = lookupLane.toLowerCase();
            const matchesRole = (r: string) => (role === "brainstorm" ? r === "brainstorm" || r === "buddy" : r === "lead");
            const candidates = [...all.values()]
              .filter((a) => a && a.archivedAt && a.labels?.[AUTO_ARCHIVED_LABEL] === "1")
              .filter((a) => matchesRole(String(a.labels?.role ?? "").trim().toLowerCase()))
              .filter((a) => !isFormerLeadSnap(a))
              .filter((a) => {
                const d = deriveTeamForSpawn(a.labels, a.cwd, currentTeams());
                const aTeam = teamIdOf(d.team || a.labels.team, currentTeams());
                const aLane = (d.lane || a.labels.lane || a.labels.lead || "").toLowerCase();
                return aTeam === team && (!wantLane || aLane === wantLane);
              })
              .map((a) => ({ ...a, archivedAt: null, status: "idle", lost: false } as AgentSnap));
            const autoWinner = resolveLeadWinner(candidates).winner;
            if (autoWinner && autoWinner.id !== target.id) {
              return await deliverRedirect(autoWinner, lane, role);
            }
          }
        }
        return undefined;
      }

      const oldShort = extractLeadShortName(target);
      if (!current) {
        const dateStr = new Date().toISOString().slice(0, 10);
        const countKey = `${dateStr}:${team}`;
        const dailyCount = (misrouteCounts.get(countKey) ?? 0) + 1;
        misrouteCounts.set(countKey, dailyCount);
        if (team) {
          appendLog(team, {
            agent: String(senderId || target.id),
            lane: lane || team,
            type: "metric",
            text: `misroute-old: date=${dateStr} count=${dailyCount} target=${target.id}`,
            refs: [target.id],
          });
        }
        throw new Error(`${oldShort} is retired and no live ${role === "brainstorm" ? "Buddy" : "lead"} exists for ${team}/${lane}`);
      }
      const currentLead = current;
      return await deliverRedirect(currentLead, lane, role, () => {
        const dateStr = new Date().toISOString().slice(0, 10);
        const countKey = `${dateStr}:${team}`;
        const dailyCount = (misrouteCounts.get(countKey) ?? 0) + 1;
        misrouteCounts.set(countKey, dailyCount);
        if (team) {
          appendLog(team, {
            agent: String(senderId || target.id),
            lane: lane || team,
            type: "metric",
            text: `misroute-old: date=${dateStr} count=${dailyCount} target=${target.id}`,
            refs: [target.id],
          });
        }
        // idea-768: one log line per sender + stale id (not per message): which senders keep using a retired id.
        const staleKey = `${senderId || "?"}->${target.id}`;
        if (!staleSendersLogged.has(staleKey)) {
          staleSendersLogged.add(staleKey);
          log(`stale-id send: sender=${senderId || "?"} used retired ${oldShort} (${target.id}); redirected to ${currentLead.id}`);
        }
      });
    }

    // Paseo's before() only fires for agent.create / agent.session_open / workspace.create, so these
    // never see an MCP send_agent_prompt (kept in case a host adds them). The live redirect is the
    // agent.turn_started handler below, which fires on the retired agent itself.
    for (const hookName of ["send_agent_prompt", "agent.send"]) {
      try {
        stops.push(
          server.before(hookName as any, (payload: any, ctx?: any) =>
            handleSendAgentPrompt(payload, { paseo: ctx?.paseo ?? paseoApi }),
          ),
        );
      } catch {
        // Host may restrict before() event names
      }
    }

    try {
      stops.push(
        server.on("agent.turn_started" as any, async ({ agent }: { agent: any }, { paseo }: { paseo: any }) => {
          bindPaseo(paseo);
          markTurnSeen(agent?.id);
          if (agent?.id) {
            doneReported.delete(agent.id); // a new turn after a report: the worker is working again, do not close it
            turnEpoch.set(agent.id, (turnEpoch.get(agent.id) ?? 0) + 1);
            persistDigestedTurn(String(agent.id), null); // a live new turn: its own end must digest
            void cancelStaleDigests(paseo, String(agent.id));
          }
          try {
            const me = await snap(paseo, agent.id);
            if (me && effectiveAgentRole(me) === "lead") lastWakeAt.set(agent.id, Date.now());
            if (!me || !isRetiredLeadSnap(me)) return;
            const page = await paseo.agents
              .ref(agent.id)
              .timeline?.refetch?.({ direction: "tail", limit: 10 })
              .catch(() => null);
            let lastUser: any = null;
            let lastUserEntry: any = null;
            for (const entry of page?.entries ?? []) {
              const item = entry?.item ?? entry;
              if ((item?.type === "user_message" || item?.role === "user") && item?.text?.trim()) {
                lastUser = item;
                lastUserEntry = entry;
              }
            }
            if (!lastUser) return;
            // Only another agent's send is a misroute: the user typing, plugin wakeups and handoff
            // prompts to a retiring lead stay with it.
            // Prefer the runner's structured item.senderId over the body envelope text; if both are
            // present and disagree, ignore the envelope id/title and use item.senderId with raw text.
            const runnerSenderId = typeof lastUser.senderId === "string" ? lastUser.senderId.trim() : "";
            const msg = parseAgentMessageEnvelope(lastUser?.text);
            let effectiveSenderId = "";
            let from = "";
            let body = "";
            let msgKey = "";
            if (runnerSenderId) {
              const envelopeAgrees = Boolean(msg && msg.senderId === runnerSenderId);
              if (msg && !envelopeAgrees) {
                log(`turn_started redirect: item.senderId (${runnerSenderId}) disagrees with envelope sender (${msg.senderId}) on ${agent.id}; ignoring envelope sender`);
              }
              effectiveSenderId = runnerSenderId;
              from = envelopeAgrees && msg!.senderTitle ? `${msg!.senderTitle} (${runnerSenderId})` : runnerSenderId;
              body = envelopeAgrees ? msg!.body : String(lastUser.text);
              msgKey =
                (envelopeAgrees ? msg!.messageId : "") ||
                lastUser.messageId ||
                (lastUserEntry?.seqStart !== undefined ? `seq:${lastUserEntry.seqStart}` : "") ||
                body;
            } else {
              if (lastUser.owner === true || lastUser.serverPing === true) return;
              if (!msg) return;
              effectiveSenderId = msg.senderId;
              from = msg.senderTitle ? `${msg.senderTitle} (${msg.senderId})` : msg.senderId;
              body = msg.body;
              msgKey = msg.messageId || lastUser.messageId || body;
            }
            if (!effectiveSenderId || effectiveSenderId === agent.id) return;
            const key = `${agent.id}:${msgKey}`;
            if (forwardedFromRetired.has(key)) return;
            forwardedFromRetired.add(key);
            const prompt = `Forwarded by VibeSquad: ${from} sent this to retired ${extractLeadShortName(me)} (${me.id}).\n\n${body}`;
            // Not awaited: a send can block for up to 60 s and the hook RPC times out first.
            void handleSendAgentPrompt({ agentId: agent.id, senderAgentId: effectiveSenderId, prompt }, { paseo }).catch(
              (e: any) => {
                log(`turn_started redirect failed: ${e}`);
                if (/ is retired and no live /.test(String(e?.message ?? ""))) {
                  paseo.agents.ref(effectiveSenderId).send(String(e.message), { serverPing: true }).catch(() => {});
                }
              },
            );
          } catch (err) {
            log(`turn_started handler failed: ${err}`);
          }
        }),
      );
    } catch {
      // Host may restrict on() event names
    }

    async function dispatchWakes() {
      const paseo = paseoApi;
      if (!paseo || !wakeQueue.length) return;
      const batch = wakeQueue.splice(0);
      const byKey = new Map<string, { team: string; lane: string; entries: LogEntry[] }>();
      for (const { team, entry } of batch) {
        if (!await authorizeEntry(paseo, entry)) continue;
        const k = `${team}/${entry.lane}`;
        const slot = byKey.get(k) ?? { team, lane: entry.lane, entries: [] };
        slot.entries.push(entry);
        byKey.set(k, slot);
      }
      for (const { team, lane, entries: queued } of byKey.values()) {
        try {
          // B11a: events buffered before the Squad went to sleep no longer wake its lead; owner lines still do.
          const entries = teamAsleep(team, lane, "lead") ? queued.filter(isOwnerWake) : queued;
          if (!entries.length) continue;
          const lead = await findLead(paseo, team, lane);
          if (!lead) continue;
          const fresh: LogEntry[] = [];
          for (const e of entries) if (e.agent !== lead.id && !(await watchHolds(paseo, e, lead.id))) fresh.push(e);
          if (!fresh.length) continue;
          const queue = pendingWake.get(lead.id) ?? [];
          queue.push(...fresh);
          pendingWake.set(lead.id, queue);
          if (lead.status === "idle" || (lead.status === "closed" && lead.resumable === true)) void flushWake(paseo, lead.id);
        } catch (err) {
          log(`wake dispatch failed: ${err}`);
        }
      }
    }

    /** Clear a lead's pending re-check timer (so a fresh, possibly shorter delay can be set). */
    function clearWakeRecheck(leadId: string) {
      const t = deferredWakeTimers.get(leadId);
      if (t) {
        deferredWakeTimers.delete(leadId);
        clearTimeout(t);
        timers.delete(t);
      }
    }

    /** Schedule a single deferred re-check for a lead (cooldown or running-lead hold). */
    function scheduleWakeRecheck(paseo: Paseo, leadId: string, delay: number) {
      if (deferredWakeTimers.has(leadId)) return;
      const t = later(() => {
        deferredWakeTimers.delete(leadId);
        // recheck=true: the timer only fires once and never re-schedules on a still-running lead.
        void flushWake(paseo, leadId, true);
      }, delay);
      t.unref?.();
      deferredWakeTimers.set(leadId, t);
    }

    function clearWakeRetryTimer(leadId: string) {
      const t = wakeRetryTimers.get(leadId);
      if (t) {
        wakeRetryTimers.delete(leadId);
        clearTimeout(t);
        timers.delete(t);
      }
    }

    function clearWakeRetryState(leadId: string) {
      clearWakeRetryTimer(leadId);
      wakeRetryCounts.delete(leadId);
      wakeBackoffUntil.delete(leadId);
      lastAmbiguousWake.delete(leadId);
    }

    /** Schedule a bounded backoff retry for a failed flushWake send; never keeps the process alive. */
    function scheduleWakeRetry(paseo: Paseo, leadId: string, delay: number) {
      clearWakeRetryTimer(leadId);
      const waitMs = Math.max(1, delay);
      wakeBackoffUntil.set(leadId, Date.now() + waitMs);
      const t = setTimeout(() => {
        wakeRetryTimers.delete(leadId);
        timers.delete(t);
        wakeBackoffUntil.delete(leadId);
        if (!lifetime.signal.aborted) void flushWake(paseo, leadId, true);
      }, waitMs);
      t.unref?.();
      timers.add(t);
      wakeRetryTimers.set(leadId, t);
    }

    function wakeClientMsgId(leadId: string, queue: LogEntry[]): string {
      const sig = queue
        .map((e) => `${watchKeyOf.get(e) ?? ""}|${e.ts}|${e.agent}|${e.lane}|${e.type}|${e.text}`)
        .join("\n");
      return `wake-${finalHashOf(`${leadId}\0${sig}`)}`;
    }

    async function wakeArrivedInTimeline(
      paseo: Paseo,
      leadId: string,
      text: string,
      clientMsgId?: string,
    ): Promise<"found" | "missing" | "unknown"> {
      try {
        const page = await paseo.agents.ref(leadId).timeline.refetch({ direction: "tail", limit: 20 });
        if (!Array.isArray(page?.entries)) return "unknown";
        const wantText = text.trim();
        for (const row of page.entries) {
          const item = row?.item;
          if (item?.type !== "user_message" && item?.role !== "user") continue;
          if (clientMsgId && typeof item?.clientMsgId === "string" && item.clientMsgId === clientMsgId) return "found";
          if (typeof item?.text === "string" && item.text.trim() === wantText) return "found";
        }
        return "missing";
      } catch {
        return "unknown";
      }
    }

    function formatLostWakeSummary(entries: LogEntry[]): string {
      return entries
        .map((e) => {
          const wk = watchKeyOf.get(e);
          if (wk) return `watch(${wk})`;
          const who = e.agent || "?";
          const refs = e.refs?.length ? ` refs=${e.refs.join(",")}` : "";
          const snippet = String(e.text ?? "").replace(/\s+/g, " ").slice(0, 120);
          return `[${e.type}] ${who}${refs}: ${snippet}`;
        })
        .join("; ");
    }

    async function finalizeDeliveredPlain(
      paseo: Paseo,
      leadId: string,
      plainEntries: LogEntry[],
      wakeFinals: Array<{ worker: string; hash: string }>,
    ) {
      for (const f of wakeFinals) markFinalForwarded(leadId, f.worker, f.hash);
      // idea-3141: auto-archive clean idle workers whose [done] digest was just delivered to their lane lead (no new timers/polling).
      const deliveredWorkers = new Map<string, number>();
      for (const e of plainEntries) {
        if (e.type !== "done" || entryReportsFailure(e)) continue;
        const a = String(e.agent ?? "").trim();
        if (!a || a === "plugin" || a === "you" || a === "vibesquad-server") continue;
        if (!Array.isArray(e.refs) || e.refs.length !== 1 || String(e.refs[0] ?? "").trim() !== a) continue;
        const ts = parseStrictReportTsMs(e.completedAt ?? e.ts);
        const prev = deliveredWorkers.get(a);
        if (prev === undefined || (Number.isFinite(ts) && (!Number.isFinite(prev) || ts > prev))) {
          deliveredWorkers.set(a, ts);
        }
      }
      if (deliveredWorkers.size) {
        const batch: ArchiveBatchCtx = { openAskCache: new Map(), dirtyCache: new Map() };
        await Promise.allSettled([...deliveredWorkers.entries()].map(([wid, reportMs]) => archiveDeliveredWorker(paseo, wid, { batch, reportMs })));
      }
    }

    async function redirectRetryingWatches(
      paseo: Paseo,
      fromLeadId: string,
      retryingWatches: LogEntry[],
      where: { team: string; lane: string } | null,
      knownSuccessor: AgentSnap | null,
    ) {
      if (!retryingWatches.length) return;
      const nextLead =
        knownSuccessor && knownSuccessor.id !== fromLeadId
          ? knownSuccessor
          : where
            ? await findLead(paseo, where.team, where.lane)
            : null;
      if (nextLead && nextLead.id !== fromLeadId) {
        pendingWake.set(nextLead.id, [...retryingWatches, ...(pendingWake.get(nextLead.id) ?? [])]);
        void flushWake(paseo, nextLead.id);
        return;
      }
      const keys = retryingWatches.map((e) => watchKeyOf.get(e)).filter((k): k is string => Boolean(k));
      for (const k of keys) watchRetrying.delete(k);
      if (keys.length) await watch?.markFailed(keys, "lead archived or retired during retry with no successor");
      log(`wakeup retry dropped for ${fromLeadId} (no successor): ${formatLostWakeSummary(retryingWatches)}`);
    }

    /**
     * idea-352/idea-419: redact host paths from forwarded worker text token by token (server/redact-host-paths.mjs): a path
     * becomes repo-relative (inside a worktree or under one of `cwds`) or <host-path>, and the rest of the line stays. Not the
     * error-text redactor: that cut every path-bearing report line to "request failed (detail names a host path; …)".
     * "" if the redactor throws: never forward raw.
     */
    async function redactReportText(text: string, cwds: (string | undefined)[] = []): Promise<string> {
      try {
        return redactHostPathTokens(text, { repoRoots: cwds.filter((c): c is string => typeof c === "string" && c.length > 0) });
      } catch (e) {
        log(`report redaction unavailable, forwarded text dropped: ${e}`);
        return "";
      }
    }

    /** idea-352: did the worker itself deliver its report this turn (own team-log entry just before the digest's, or a send/report tool call after its last user message)? */
    async function workerSentOwnReport(paseo: Paseo, workerId: string, team: string, atMs: number): Promise<boolean> {
      try {
        const own = tailLinesSync(logPath(team), 200).some((l) => {
          try {
            const e = JSON.parse(l) as LogEntry;
            const t = Date.parse(e.ts);
            return e.agent === workerId && e.type === "done" && t <= atMs + 1000 && t >= atMs - 15 * 60_000;
          } catch {
            return false;
          }
        });
        if (own) return true;
        const page = await paseo.agents.ref(workerId).timeline.refetch({ direction: "tail", limit: 40 });
        let sent = false;
        for (const { item } of page.entries) {
          if (item.type === "user_message") sent = false;
          else if (item.type !== "assistant_message" && /mcp__vibesquad__(send|report)\b|\bvs send\b|"name":"(send|report)"/.test(JSON.stringify(item))) sent = true;
        }
        return sent;
      } catch {
        return false;
      }
    }

    /**
     * idea-352/idea-450: the auto-forwarded report body for ONE digest-authored `[done]` verdict, plus the (worker, hash) to
     * mark once the send succeeds (mark on delivery). Returns null when there is nothing to forward (author is the worker,
     * the worker sent its own report, or the final already reached this recipient via the watch ping or a prior relay).
     */
    async function workerReportBody(
      paseo: Paseo,
      recipient: string,
      entry: LogEntry,
      budget = AUTO_REPORT_MAX,
    ): Promise<{ text: string; worker: string; hash: string } | null> {
      if (entry.type !== "done" || budget <= 0) return null;
      const worker = String(entry.refs?.[0] ?? "").trim();
      if (!worker || worker === entry.agent || worker === "plugin" || worker === "you") return null;
      const w = await snap(paseo, worker);
      const text = isReviewerAgent(w) ? await lastReviewTurn(paseo, worker).catch(() => "") : await lastAssistantText(paseo, worker);
      if (!text) return null;
      const hash = finalHashOf(text);
      // idea-450: this recipient already got this exact final (watch ping first, or a prior relay): never send it twice.
      if (isFinalForwarded(recipient, worker, hash)) return null;
      const where = w ? teamOf(w.labels, w.cwd) : null;
      if (where && (await workerSentOwnReport(paseo, worker, teamIdOf(where.team, currentTeams()), Date.parse(entry.ts) || Date.now()))) return null;
      const clean = await redactReportText(text, [w?.cwd]);
      if (!clean) return null;
      const body = clean.length > budget ? `${clean.slice(0, budget)}… (truncated; vs status ${worker} for the rest)` : clean;
      return { text: `\nWorker ${worker} final message (auto-forwarded report):\n${body}\n`, worker, hash };
    }

    function flushWake(paseo: Paseo, leadId: string, recheck = false) {
      // A turn ending is only a drain signal. Each queued entry carries its own authority.
      return withoutWakeOrigins(() => drainPendingWake(paseo, leadId, recheck));
    }

    async function drainPendingWake(paseo: Paseo, leadId: string, recheck: boolean) {
      if (flushingLeads.has(leadId)) return;
      if (!pendingWake.get(leadId)?.length) return;
      flushingLeads.add(leadId);
      const cooldownMs = deps.leadWakeCooldownMs ?? 3000;
      const retryBaseMs = deps.leadWakeRetryBaseMs ?? Math.min(2000, Math.max(20, cooldownMs));
      const maxRetries = Math.max(0, deps.leadWakeMaxRetries ?? 3);
      let tookQueue = false;
      let sendSucceeded = false;
      try {
        // Respect an active retry backoff window so newly arriving reports merge with the requeued batch instead of hammering a failing backend.
        const backoffLeft = (wakeBackoffUntil.get(leadId) ?? 0) - Date.now();
        if (backoffLeft > 0) {
          if (!wakeRetryTimers.has(leadId)) scheduleWakeRetry(paseo, leadId, backoffLeft);
          return;
        }

        // A fresh flushWake invalidates any pending re-check timer so a shorter delay
        // (e.g. the lead just went idle) isn't blocked by a longer pending one.
        clearWakeRecheck(leadId);

        // Re-verify the Lead's live snapshot right before sending.
        const liveLead = await snap(paseo, leadId);
        // Shutting down: keep the queue, nothing more to do.
        if (lifetime.signal.aborted) return;
        // Vanished agent: keep the queue (never send on a null snapshot).
        if (!liveLead) return;

        // Archived or non-resumable closed lead: re-route held plain reports (and any already-attempted refused watch pings)
        // to the lane's live successor via the normal queueWake/dispatchWakes path. A closed-but-resumable lead is a lost
        // lead with a saved session: keep its wakeups and resume it via the send below.
        // An unattempted watch ping dropped here is not lost: the watch engine re-offers it to the new target.
        if (liveLead.archivedAt || (liveLead.status === "closed" && liveLead.resumable !== true)) {
          const entries = pendingWake.get(leadId) ?? [];
          pendingWake.delete(leadId);
          lastWakeAt.delete(leadId);
          clearWakeRetryState(leadId);
          const where = teamOf(liveLead.labels, liveLead.cwd);
          const reroute = entries.filter((e) => !watchKeyOf.has(e));
          const retryingWatches = entries.filter((e) => {
            const k = watchKeyOf.get(e);
            return Boolean(k && watchRetrying.has(k));
          });
          if (reroute.length && where) {
            for (const entry of reroute) queueWake(where.team, entry);
          }
          await redirectRetryingWatches(paseo, leadId, retryingWatches, where, null);
          return;
        }

        // No longer a lead (e.g. retired): don't send to it; re-route its held wakeups
        // through the normal queueWake/dispatchWakes path to the current lead.
        // Watch pings: a live non-lead owner (a Buddy) keeps its own; a retired one's unattempted pings are dropped and re-offered by the engine.
        // idea-871: a live "(old)"-titled agent still labelled lead is a handed-off lead too, once a successor exists.
        const successor = isLiveAgent(liveLead) && isFormerLeadSnap(liveLead) ? await formerLeadSuccessor(paseo, liveLead) : null;
        if (effectiveAgentRole(liveLead) !== "lead" || successor) {
          const entries = pendingWake.get(leadId) ?? [];
          // idea-871: a former-lead's pings are dropped (the engine re-offers them to the current lead) unless the lane has none.
          const keep = isLiveAgent(liveLead) && !successor ? entries.filter((e) => watchKeyOf.has(e)) : [];
          const keepSet = new Set(keep);
          const reroute = entries.filter((e) => !watchKeyOf.has(e));
          const retryingWatches = entries.filter((e) => {
            if (keepSet.has(e)) return false;
            const k = watchKeyOf.get(e);
            return Boolean(k && watchRetrying.has(k));
          });
          if (entries.length && !keep.length) {
            pendingWake.delete(leadId);
            lastWakeAt.delete(leadId);
            clearWakeRetryState(leadId);
          }
          if (keep.length) pendingWake.set(leadId, keep);
          const where = teamOf(liveLead.labels, liveLead.cwd);
          if (reroute.length && where) {
            for (const entry of reroute) queueWake(where.team, entry);
          }
          await redirectRetryingWatches(paseo, leadId, retryingWatches, where, successor);
          if (!keep.length) return;
        }

        // B11a + M2: the Squad or a watch ping's source lane went to sleep/hold while these waited. Non-owner events are dropped;
        // a watch ping is dropped WITHOUT markAttempted, so the watch engine (which holds asleep Squads/lanes) re-offers it after wake.
        const sleepTeam = teamOf(liveLead.labels, liveLead.cwd)?.team;
        const recipientAsleep = Boolean(sleepTeam && teamAsleep(sleepTeam, liveLead.labels?.lane, effectiveAgentRole(liveLead)));
        const laneBlocked = Boolean(sleepTeam && teamAsleep(sleepTeam, liveLead.labels?.lane));
        const held = pendingWake.get(leadId) ?? [];
        const isWatchSourceBlocked = (e: LogEntry): boolean => {
          if (!watchKeyOf.has(e)) return false;
          const src = watchSourceOf.get(e);
          const srcTeam = src?.team || sleepTeam;
          const srcLane = src?.lane || e.lane;
          return Boolean(srcTeam && teamAsleep(srcTeam, srcLane));
        };
        if (held.length && (recipientAsleep || held.some(isWatchSourceBlocked))) {
          // idea-3046: one-chat pilot leads pause classic log wakes (role="lead"), not watch pings they explicitly armed;
          // project sleep/hold/park and lane work holds (no role) on either the recipient's lane or the watch's source lane
          // still hold watch pings without markAttempted.
          const keep = held.filter((e) => {
            if (watchKeyOf.has(e)) return !laneBlocked && !isWatchSourceBlocked(e);
            return !recipientAsleep || isOwnerWake(e);
          });
          if (keep.length !== held.length) {
            const why = laneBlocked
              ? `Squad ${sleepTeam} asleep`
              : recipientAsleep
                ? `lane ${liveLead.labels?.lane || "?"} paused (one-chat)`
                : "watch source lane asleep/held";
            log(`wake for ${leadId}: dropped ${held.length - keep.length} queued event(s); ${why}`);
            if (keep.length) pendingWake.set(leadId, keep);
            else {
              pendingWake.delete(leadId);
              return;
            }
          }
        }

        // Mid-turn: hold. At most one re-check per hold — turn_ended handles normal
        // completion, so a lead stuck in "running" is not snap()'d every cooldown forever.
        // A closed-but-resumable lead has no live process (it resumes on the send), so it is wakeable now.
        const resumableClosed = liveLead.status === "closed" && liveLead.resumable === true;
        if (!resumableClosed && liveLead.status && liveLead.status !== "idle") {
          if (!recheck) scheduleWakeRecheck(paseo, leadId, cooldownMs);
          return;
        }

        // Coalesce/defer wakeups within the cooldown window of the last wake sent or
        // turn_started (the notifyOnFinish double-wake case). A normal post-turn flush
        // is NOT penalized: turn_ended does not update lastWakeAt.
        const elapsed = Date.now() - (lastWakeAt.get(leadId) ?? 0);
        if (elapsed < cooldownMs) {
          scheduleWakeRecheck(paseo, leadId, cooldownMs - elapsed);
          return;
        }
        // Detach before awaiting lookups so a concurrent arrival stays pending.
        const batch = pendingWake.get(leadId) ?? [];
        pendingWake.delete(leadId);
        const queue: LogEntry[] = [];
        for (const entry of batch) if (await authorizeEntry(paseo, entry)) queue.push(entry);
        tookQueue = true;
        if (!queue.length) {
          // All entries were refused. A separate arrival during validation still needs its own flush.
          sendSucceeded = true;
          return;
        }
        // If an earlier ambiguous send could not verify the lead's timeline ("unknown"), check now before resending so
        // reports that were actually accepted are not duplicated.
        const prevAmbiguous = lastAmbiguousWake.get(leadId);
        if (prevAmbiguous) {
          const priorStatus = await wakeArrivedInTimeline(paseo, leadId, prevAmbiguous.text, prevAmbiguous.clientMsgId);
          if (priorStatus === "found") {
            lastAmbiguousWake.delete(leadId);
            const alreadySent = new Set(prevAmbiguous.entries);
            for (let i = queue.length - 1; i >= 0; i--) {
              if (alreadySent.has(queue[i]!)) queue.splice(i, 1);
            }
            await finalizeDeliveredPlain(paseo, leadId, prevAmbiguous.entries, prevAmbiguous.wakeFinals);
            if (!queue.length) {
              sendSucceeded = true;
              clearWakeRetryState(leadId);
              lastWakeAt.set(leadId, Date.now());
              return;
            }
          } else if (priorStatus === "missing") {
            lastAmbiguousWake.delete(leadId);
          }
        }
        // idea-219: a ping whose set the owner cancelled (or that was already delivered) while it waited here is dropped, never sent.
        for (let i = queue.length - 1; i >= 0; i--) {
          const k = watchKeyOf.get(queue[i]!);
          if (k && (watch?.isCancelled(k) || watchDelivered.has(k))) {
            log(`watch ping ${k} dropped: ${watchDelivered.has(k) ? "already delivered" : "set cancelled before delivery"}`);
            watchRetrying.delete(k);
            queue.splice(i, 1);
          }
        }
        if (!queue.length) {
          clearWakeRetryState(leadId);
          return;
        }
        // Watch pings and server notices go out whole; the plain log events keep the one-line "(+N more)" summary.
        const watchEntries = queue.filter((e) => watchKeyOf.has(e));
        const watchKeys = watchEntries.map((e) => watchKeyOf.get(e)).filter((k): k is string => Boolean(k));
        const noticeEntries = queue.filter((e) => !watchKeyOf.has(e) && wakeNoticeEntries.has(e));
        const plain = queue.filter((e) => !watchKeyOf.has(e) && !wakeNoticeEntries.has(e));
        const parts = [...watchEntries.map((e) => e.text), ...noticeEntries.map((e) => e.text)];
        // idea-450: the (worker, hash) finals this wake forwards, marked forward only after the send succeeds.
        const wakeFinals: Array<{ worker: string; hash: string }> = [];
        for (const e of queue) {
          const wf = watchEntryFinals.get(e);
          if (wf) wakeFinals.push(...wf);
        }
        if (plain.length) {
          const last = plain[plain.length - 1]!;
          const more = plain.length > 1 ? ` (+${plain.length - 1} more)` : "";
          // idea-352: a digest-filed [done] verdict forwards the worker's own final message (the report), so the worker needs no
          // separate send turn. A worker's own `report` (author === ref) already carries its text: no second copy.
          // Coalesced events: every digest-filed [done] in the batch forwards its worker's message (shared cap), not only the last.
          let budget = AUTO_REPORT_TOTAL_MAX;
          let body = "";
          for (const e of plain) {
            const b = await workerReportBody(paseo, leadId, e, Math.min(AUTO_REPORT_MAX, budget));
            if (!b) continue;
            budget -= b.text.length;
            body += b.text;
            wakeFinals.push({ worker: b.worker, hash: b.hash });
          }
          let isReviewerDone = false;
          if (last.type === "done") {
            if (entryVerdict(last) || /^(?:UNVERIFIED\b[^:\n]*:\s*)?NO-VERDICT:/.test(String(last.text ?? ""))) {
              isReviewerDone = true;
            } else if (last.text.includes("\n")) {
              const subjectId = String(last.refs?.[0] ?? last.agent ?? "").trim();
              if (subjectId && subjectId !== "plugin" && subjectId !== "you" && subjectId !== "vibesquad-server") {
                const subject = await snap(paseo, subjectId).catch(() => null);
                if (subject && isReviewerAgent(subject)) isReviewerDone = true;
              }
            }
          }
          let wakeSummary = last.text;
          if (isReviewerDone) {
            const wakeLines = last.text.split(/\r?\n/);
            const wakeHead = wakeLines[0] ?? last.text;
            const findingLineCount = wakeLines.slice(1).filter((l) => l.trim() && !/^\(\.{3}\s/.test(l.trim())).length;
            const findingHint = findingLineCount > 0
              ? ` (${findingLineCount} finding${findingLineCount === 1 ? "" : "s"} in log)`
              : "";
            wakeSummary = `${wakeHead}${findingHint}`;
          }
          parts.push(`New team log event in lane ${last.lane}: [${last.type}] ${wakeSummary}${more}.${body} Run 'vs log --since-me' if more context is needed.`);
        }
        // idea-419: the whole wake is redacted at the send: the relayed [done]/log line (last.text) is raw worker text too.
        const text = (await redactReportText(parts.join("\n\n"), [liveLead.cwd])) || REDACTION_WITHHELD;
        const clientMsgId = wakeClientMsgId(leadId, queue);
        const scheduleOrExhaust = async (retryEntries: LogEntry[], retryWatchKeys: string[], reason: string, errStr: string) => {
          if (!retryEntries.length) {
            clearWakeRetryState(leadId);
            return;
          }
          const nextAttempt = (wakeRetryCounts.get(leadId) ?? 0) + 1;
          if (nextAttempt <= maxRetries) {
            wakeRetryCounts.set(leadId, nextAttempt);
            for (const k of retryWatchKeys) watchRetrying.add(k);
            pendingWake.set(leadId, [...retryEntries, ...(pendingWake.get(leadId) ?? [])]);
            const delay = Math.min(60_000, retryBaseMs * (2 ** (nextAttempt - 1)));
            scheduleWakeRetry(paseo, leadId, delay);
            return;
          }
          clearWakeRetryState(leadId);
          for (const k of retryWatchKeys) watchRetrying.delete(k);
          if (retryWatchKeys.length) await watch?.markFailed(retryWatchKeys, errStr);
          log(
            `wakeup delivery exhausted for ${leadId} after ${nextAttempt} attempt(s) (${reason}); undelivered reports: ${formatLostWakeSummary(retryEntries)}`,
          );
        };
        for (const k of watchKeys) watchSending.add(k);
        try {
          if (watchKeys.length) await watch?.markAttempted(watchKeys, leadId); // persisted before the send: never sent twice
          const sendRes = await withWakeOrigins(wakeFields(...queue), () => paseo.agents.ref(leadId).send(text, { serverPing: true, clientMsgId }));
          const refusedReason = wakeSendRefusedResult(sendRes);
          if (refusedReason) {
            throw Object.assign(new Error(refusedReason), { status: 400, wakeRefused: true });
          }
          sendSucceeded = true;
          clearWakeRetryState(leadId);
          for (const k of watchKeys) {
            watchRetrying.delete(k);
            rememberWatchDelivered(k);
          }
          if (watchKeys.length) await watch?.markDelivered(watchKeys, leadId);
          // idea-450: mark on delivery — only after the send succeeded is a final "forwarded" (a failed send must not suppress it).
          await finalizeDeliveredPlain(paseo, leadId, plain, wakeFinals);
          lastWakeAt.set(leadId, Date.now());
        } catch (e) {
          const kind = (e as any)?.wakeRefused ? "refused" : classifyWakeSendError(e);
          const reason = String((e as any)?.message ?? e);
          if (kind === "ambiguous") {
            const arrived = await wakeArrivedInTimeline(paseo, leadId, text, clientMsgId);
            if (arrived === "found") {
              log(`wakeup send to ${leadId} failed after acceptance (${reason}); confirmed in timeline`);
              sendSucceeded = true;
              clearWakeRetryState(leadId);
              for (const k of watchKeys) {
                watchRetrying.delete(k);
                rememberWatchDelivered(k);
              }
              if (watchKeys.length) await watch?.markDelivered(watchKeys, leadId);
              await finalizeDeliveredPlain(paseo, leadId, plain, wakeFinals);
              lastWakeAt.set(leadId, Date.now());
            } else {
              log(`wakeup send failed (uncertain delivery, timeline=${arrived}): ${e}`);
              let missedNotice: LogEntry | null = null;
              if (watchKeys.length) {
                for (const k of watchKeys) watchRetrying.delete(k);
                await watch?.markFailed(watchKeys, String(e));
                const setIds = [...new Set(watchEntries.flatMap((we) => we.refs ?? []).filter(Boolean))];
                const label = setIds.length ? setIds.join(", ") : watchKeys.join(", ");
                missedNotice = {
                  ts: new Date().toISOString(),
                  agent: "vibesquad-server",
                  lane: watchEntries[0]?.lane || liveLead.labels?.lane || "",
                  type: "info",
                  text: `Watch ping (${label}) may have been missed because the send result was uncertain (${reason}). Run 'vs watch list' or 'vs log --since-me' to check.`,
                  refs: setIds,
                };
                wakeNoticeEntries.add(missedNotice);
              }
              const retryEntries = [...noticeEntries, ...plain, ...(missedNotice ? [missedNotice] : [])];
              if (arrived === "unknown" && plain.length) {
                lastAmbiguousWake.set(leadId, { entries: plain, text, clientMsgId, wakeFinals });
              }
              await scheduleOrExhaust(retryEntries, [], reason, String(e));
            }
          } else {
            log(`wakeup send failed: ${e}`);
            await scheduleOrExhaust([...queue], watchKeys, reason, String(e));
          }
        } finally {
          for (const k of watchKeys) watchSending.delete(k);
        }
      } finally {
        flushingLeads.delete(leadId);
        // Entries queued while we awaited a successful send: flush them next.
        if (tookQueue && sendSucceeded && pendingWake.get(leadId)?.length) {
          void flushWake(paseo, leadId);
        }
      }
    }

    /** Read newly appended lines in every team log; exported through the returned handle for tests. */
    function scanLogs(baseline = false) {
      const root = path.join(baseDir(), "teams");
      let dirs: string[] = [];
      try {
        dirs = fs.readdirSync(root);
      } catch {
        return;
      }
      for (const team of dirs) {
        const file = path.join(root, team, "log.jsonl");
        let size = 0;
        try {
          size = fs.statSync(file).size;
        } catch {
          continue;
        }
        let seen = offsets.get(file);
        if (seen === undefined) {
          if (baseline) {
            offsets.set(file, size); // startup: skip history, only new entries wake anyone
            continue;
          }
          // A log created after startup: read it from the very first byte.
          seen = 0;
        }
        if (size < seen) {
          seen = 0; // truncated: re-read from the start
        }
        if (size === seen) {
          offsets.set(file, seen);
          continue;
        }
        const fd = fs.openSync(file, "r");
        try {
          const buf = Buffer.alloc(size - seen);
          const bytes = fs.readSync(fd, buf, 0, buf.length, seen);
          let start = 0;
          while (start < bytes) {
            const end = buf.indexOf(10, start);
            if (end < 0 || end >= bytes) break;
            const line = buf.toString("utf8", start, end);
            try {
              if (line.trim() && !acceptLine(team, JSON.parse(line) as LogEntry)) {
                heldLogs = true;
                break; // replay this line and the remaining bytes on bind
              }
            } catch {
              // skip malformed
            }
            start = end + 1;
          }
          offsets.set(file, seen + start);
        } finally {
          fs.closeSync(fd);
        }
      }
      return logTail;
    }

    /** Only an explicit role=worker label is archivable: a missing/empty/unknown role normalizes to "worker" elsewhere. */
    const isExplicitWorker = (labels: Labels) => String(labels?.role ?? "").trim().toLowerCase() === "worker";
    /** The newest done entry attributed to a worker. */
    type DoneIndex = Map<string, LogEntry>;
    /** A verdict-shaped text: "PASS: …", "FAIL: …", "UNVERIFIED (digest failed): FAIL …", "NO-VERDICT: …", plus a `VERDICT:` prefix or bold markers. */
    /**
     * One pass over a team log: per worker, the NEWEST `done` entry that belongs to it. Workers cannot `vs log`, so the report
     * is normally the digest's `{agent: digest, refs: [worker]}`. An entry belongs to worker W when its author is W, or when it
     * refs W and the author is a digest agent, or the author is not a lead/Buddy/Overlord and the text is a PASS/FAIL verdict.
     * A lead's or Buddy's decision that merely refs W never counts. `authorKind` resolves an author id (memoized per sweep).
     */
    async function indexDoneEntries(team: string, authorKind: (id: string, entry?: LogEntry) => Promise<DoneAuthorKind>): Promise<DoneIndex> {
      const idx: DoneIndex = new Map();
      let text = "";
      try {
        text = await fs.promises.readFile(logPath(team), "utf8"); // whole history needed; async keeps the 6 MB read off the loop
      } catch {
        return idx;
      }
      const credit = (id: string, e: LogEntry) => {
        const prev = idx.get(id);
        // Older versions wrote these as FAIL or NO-VERDICT. Keep the previous result and grace clock.
        if (prev && isNoWorkReport(String(e.text ?? ""))) return;
        if (!prev || Date.parse(e.ts) >= Date.parse(prev.ts) || !Number.isFinite(Date.parse(prev.ts))) idx.set(id, e);
      };
      for (const line of text.split(/\r?\n/)) {
        if (!line.includes('"done"')) continue;
        let e: LogEntry;
        try {
          e = JSON.parse(line) as LogEntry;
        } catch {
          continue; // skip malformed
        }
        if (e.type !== "done") continue;
        if (e.agent && !SYSTEM_DONE_AUTHORS.has(String(e.agent).trim().toLowerCase())) credit(e.agent, e);
        if (e.silent === true) continue; // silent [done] entries are strictly self-authored (never credit other refs)
        const refs = (e.refs ?? []).filter((r) => r && r !== e.agent && !SYSTEM_DONE_AUTHORS.has(String(r).trim().toLowerCase()));
        if (!refs.length) continue;
        const kind = await authorKind(e.agent, e);
        if (!doneRefsCredited(kind, e)) continue;
        for (const ref of refs) credit(ref, e);
      }
      return idx;
    }

    /**
     * B1 (lean boot): archive finished WORKERS, retired roles (isRetiredRole, e.g. former-lead), and aged non-hub/non-release-desk
     * leads & Buddies that waited out their cutoff. Same archive path as `vs archive` / closeFinishedWorker (deps.archiveAgent +
     * the auto-archived marker, so a later send revives).
     * Overlords, hub leads/Buddies, and release-desk leads/Buddies (plus unknown team/lane, failing closed) are never archived
     * however old. Running/queued/starting agents, bgHeld agents, agents with pending permissions, agents with open owner asks
     * (label or logged, any age), live duet partners, and agents/lanes covered by an armed watch set are never archived.
     * - Aged workers (7d without a turn): archived regardless of git/folder state (archiving never touches folders/branches/files).
     * - Retired roles (24h without activity): archived if idle/closed with no pending permission.
     * - Non-hub/non-release-desk leads & Buddies (14d without activity): archived if idle/closed with no active lane agents,
     *   no pending permission, no armed watch covering the agent or lane, and no open owner ask.
     * - Non-aged workers: unchanged (idle, no attention, merged PASS past grace).
     * B3: `sweepDoneWorkersReport` is the same predicate with `apply: false` (dry run: no marker, no archive) and a per-Squad/lane
     * breakdown of what it would archive and why the rest is kept; `apply: true` archives through the identical path in yielding batches.
     */
    type SweepKeepReason = "unverified-snapshot" | "dirty" | "recent-turn" | "fail" | "unmerged" | "unknown-branch" | "in-grace" | "not-worker" | "no-done-report" | "not-idle" | "needs-attention" | "no-squad" | "duet-partner" | "watched" | "specialist-open";
    interface SweepItem { id: string; team: string; lane: string }
    interface SweepReport {
      dryRun: boolean;
      /** Dry run: who WOULD be archived. Apply: who was. */
      archive: SweepItem[];
      count: number;
      /** Per Squad (team) then lane: the ids in `archive`. */
      byLane: Record<string, Record<string, string[]>>;
      kept: Record<SweepKeepReason, SweepItem[]>;
      /** The roster could not be read completely. No archive attempted. */
      truncated?: boolean;
      /** The 5-min tick is mid-sweep: nothing was evaluated, retry. */
      busy?: boolean;
    }
    let sweeping = false;
    function isProtectedLeadOrBuddyLane(where: { team: string; lane: string } | null, teams: TeamDef[]): boolean {
      if (!where || !where.team || !where.lane) return true; // fail closed: unknown team/lane
      const teamKey = teamIdOf(where.team, teams).toLowerCase();
      const laneRaw = String(where.lane).trim().toLowerCase();
      if (laneRaw === RELEASE_LANE) return true;
      const teamDef = teams.find((t) => String(t.id ?? "").toLowerCase() === teamKey || String(t.id ?? "").toLowerCase() === where.team.toLowerCase());
      if (!teamDef) return laneRaw === teamKey || laneRaw === where.team.toLowerCase();
      const lanes = teamDef.lanes ?? [];
      const laneDef = lanes.find((l) => String(l.id ?? "").toLowerCase() === laneRaw);
      if (laneDef) {
        if (String(laneDef.id ?? "").toLowerCase() === RELEASE_LANE) return true;
        if (Array.isArray(laneDef.aliases) && laneDef.aliases.some((al) => String(al ?? "").trim().toLowerCase() === RELEASE_LANE)) return true;
        if (isHubCwd(teamDef, laneDef.id)) return true;
      }
      const anyHubFlag = lanes.some((l) => l.hub === true);
      if (!anyHubFlag && laneRaw === String(teamDef.id ?? "").toLowerCase()) return true;
      return false;
    }
    async function sweepDoneWorkersReport(opts: { apply?: boolean; now?: number } = {}): Promise<SweepReport> {
      const apply = opts.apply === true;
      const now = opts.now ?? Date.now();
      const report: SweepReport = {
        dryRun: !apply,
        archive: [],
        count: 0,
        byLane: {},
        kept: { "unverified-snapshot": [], dirty: [], "recent-turn": [], fail: [], unmerged: [], "unknown-branch": [], "in-grace": [], "not-worker": [], "no-done-report": [], "not-idle": [], "needs-attention": [], "no-squad": [], "duet-partner": [], watched: [], "specialist-open": [] },
      };
      const paseo = paseoApi;
      if (!paseo) return report;
      if (sweeping) return { ...report, busy: true };
      sweeping = true;
      try {
        const loadWatchScope = (): WatchScope | null => {
          if (watch) return watch.watchedScope();
          if (deps.watchSets === false) return { refs: new Set<string>(), owners: new Set<string>(), lanes: new Set<string>() };
          return openWatchScope({ home: baseDir() });
        };
        let watchScope = loadWatchScope();
        if (watchScope === null) {
          log("worker sweep skipped: watch registry unreadable");
          return report;
        }
        const roster = await workerRoster(paseo).catch((err) => {
          report.truncated = true;
          throw err;
        });
        const agents = [...roster.values()];
        const teams = currentTeams();
        const grace = deps.doneArchiveGraceMs ?? 30 * 60_000;
        const logIndex = new Map<string, DoneIndex>(); // once per team per sweep
        const authorSnaps = new Map<string, Promise<AgentSnap | null>>(); // author id -> snapshot, once per sweep
        const getAuthorSnap = (id: string) => {
          let p = authorSnaps.get(id);
          if (!p) {
            p = (async () => roster.get(id) ?? (await snap(paseo, id)))().catch(() => null);
            authorSnaps.set(id, p);
          }
          return p;
        };
        const authorKind = (id: string, entry?: LogEntry) => classifyDoneAuthorWithLookup(id, getAuthorSnap, entry);
        const branchState = new Map<string, Promise<{ unit: string; merged: boolean; error?: boolean }>>(); // once per cwd per sweep
        const getBranchState = (cwd: string | undefined): Promise<{ unit: string; merged: boolean; error?: boolean }> => {
          const key = cwd ?? "";
          let pending = branchState.get(key);
          if (!pending) {
            pending = Promise.resolve((deps.unitBranchState ?? gitUnitBranchState)(cwd)).catch(() => ({ unit: "", merged: false, error: true }));
            branchState.set(key, pending);
          }
          return pending;
        };
        const doneAtOf = (e: LogEntry | undefined): number => Date.parse(e?.completedAt ?? e?.ts ?? "");
        const dirtyState = new Map<string, Promise<boolean>>(); // once per cwd per sweep
        const checkDirty = (cwd: string | undefined): Promise<boolean> => {
          const key = cwd ?? "";
          let p = dirtyState.get(key);
          if (!p) {
            p = checkWorkerDirty(cwd);
            dirtyState.set(key, p);
          }
          return p;
        };
        const cutoff = now - WORKER_AGE_OUT_MS;
        const interruptedCutoff = now - INTERRUPTED_WORKER_AGE_OUT_MS;
        const retiredCutoff = now - RETIRED_AGE_OUT_MS;
        const leadBuddyCutoff = now - LEAD_BUDDY_AGE_OUT_MS;
        let watchFinalsLoaded = false;
        let watchFinals: Map<string, DeliveredWatchFinal[]> | null = null;
        const getWatchFinals = (): Map<string, DeliveredWatchFinal[]> | null => {
          if (!watchFinalsLoaded) {
            watchFinalsLoaded = true;
            watchFinals = deps.watchSets === false ? new Map() : deliveredWatchFinals({ home: baseDir() });
          }
          return watchFinals;
        };
        const alreadyDeliveredByWatch = (workerId: string, promptAtMs: number, rawFinal: string): boolean | null => {
          const map = getWatchFinals();
          if (map === null) return null; // unreadable watches.json: fail closed
          const hits = map.get(workerId);
          if (!hits?.length) return false;
          const trimmed = rawFinal.trim();
          return hits.some((h) => {
            if (Number.isFinite(promptAtMs) && h.at < promptAtMs) return false;
            return !h.final || h.final === trimmed;
          });
        };
        const workerHasPendingWake = (id: string): boolean => {
          const match = (e: LogEntry) => e.agent === id || (Array.isArray(e.refs) && e.refs.includes(id));
          if (wakeQueue.some((w) => match(w.entry))) return true;
          for (const q of pendingWake.values()) {
            if (q.some(match)) return true;
          }
          return false;
        };
        const workerDigestOrWakePending = (id: string): boolean =>
          inflightDigests.has(id) || inflightDigestIds.has(id) || workerHasPendingWake(id);
        type TimelineInspection =
          | { kind: "unknown" }
          | { kind: "interrupted"; raw: string }
          | { kind: "no-work"; raw: string }
          | { kind: "completed"; raw: string; digest: string; verdict: LogEntry["verdict"] | undefined };
        const inspectWorkerTimeline = async (worker: AgentSnap): Promise<TimelineInspection> => {
          const refFn = paseo.agents?.ref;
          if (typeof refFn !== "function") return { kind: "unknown" };
          let timeline: any;
          try {
            timeline = refFn.call(paseo.agents, worker.id)?.timeline;
          } catch {
            return { kind: "unknown" };
          }
          if (typeof timeline?.refetch !== "function") return { kind: "unknown" };
          try {
            if (isReviewerAgent(worker)) {
              const parts = await lastReviewTurnParts(paseo, worker.id, true);
              if (!parts.full) return { kind: "interrupted", raw: parts.final || "" };
              if (isInterruptedMessage(parts.full)) return { kind: "interrupted", raw: parts.full };
              const chainScope = await verifyReviewerChainScope({
                id: worker.id,
                agent: worker as any,
                loadAgent: (ancId) => snap(paseo, ancId),
              });
              const digest = formatInlineDigest(parts.full, worker, { finalMessage: parts.final, includeFindings: true, chainScope });
              if (!digest) return { kind: "no-work", raw: parts.full };
              const continueStep = parseContinueSignal(parts.final) || parseContinueSignal(parts.full);
              const rawVerdict = attestedVerdict({ worker: worker as any, workerText: parts.full, chainScope });
              const verdict = rawVerdict && (!continueStep || entryVerdict({ type: "done", verdict: rawVerdict })?.verdict === "FAIL")
                ? rawVerdict
                : undefined;
              return { kind: "completed", raw: parts.full, digest, verdict };
            }
            const page = await timeline.refetch({ direction: "tail", limit: 20 });
            const entries = page?.entries;
            if (!Array.isArray(entries)) return { kind: "unknown" };
            const completed = completedTurnText(entries as any[]);
            if (!completed) {
              let lastMsg = "";
              for (const entry of entries) {
                const it = entry?.item;
                if (it?.type === "assistant_message" && typeof it.text === "string" && it.text.trim()) lastMsg = it.text.trim();
                else if (it?.type === "user_message") lastMsg = "";
              }
              return { kind: "interrupted", raw: lastMsg };
            }
            // idea-3643: a blank final message fails closed here too (no PASS digest quoted from earlier mid-turn text).
            if (!lastTurnAssistantText(page as any)) return { kind: "interrupted", raw: "" };
            if (isInterruptedMessage(completed)) return { kind: "interrupted", raw: completed };
            const digest = formatInlineDigest(completed, worker);
            if (!digest) return { kind: "no-work", raw: completed };
            return { kind: "completed", raw: completed, digest, verdict: attestedVerdict({ worker, workerText: completed }) ?? undefined };
          } catch {
            return { kind: "unknown" };
          }
        };
        const roleOf = (labels: Labels) => String(labels.role ?? "").trim().toLowerCase();
        const idle = (a: AgentSnap) => ["idle", "closed"].includes(String(a.status ?? "").toLowerCase()) && a.bgHeld !== true;
        const isErrored = (a: AgentSnap) => String(a.status ?? "").toLowerCase() === "error" && a.bgHeld !== true;
        const isErrRelayed = (a: AgentSnap) => {
          const stamp = String(a.labels[ERR_RELAYED_LABEL] ?? "").trim();
          const turnId = String(a.errorTurnId ?? "").trim();
          return Boolean(stamp && turnId && stamp === turnId);
        };
        const isActive = (a: AgentSnap) => ACTIVE_STATUSES.has(String(a.status ?? "").toLowerCase()) || a.bgHeld === true;
        const hasPendingPermission = (a: AgentSnap) => Boolean(a.pendingPermissions?.length);
        const blocked = (a: AgentSnap) => a.requiresAttention || a.pendingPermissions?.length;
        const loadOpenAskAskers = async (team: string, rosterList: AgentSnap[], cache: Map<string, Set<string> | null>): Promise<Set<string> | null> => {
          const key = team.toLowerCase();
          if (cache.has(key)) return cache.get(key) ?? null;
          const teamDef = teams.find((t) => String(t.id ?? "").toLowerCase() === key) ?? { id: team, name: team };
          try {
            const items = await openAskIndex.collectOpenDecisions({
              teams,
              selectedTeams: [teamDef],
              agents: rosterList,
              now,
              homeDir: baseDir(),
              strict: true,
            });
            const askers = new Set<string>(items.map((it: any) => String(it?.askerId ?? "")).filter(Boolean));
            cache.set(key, askers);
            return askers;
          } catch (err: any) {
            if (err?.code === "OPEN_ASK_CATCHING_UP") {
              log(`worker sweep open-asks catching up for ${team}: ${err.message}`);
            } else if (!err?.warned) {
              log(`worker sweep open-asks read failed for ${team}: ${err}`);
            }
            cache.set(key, null);
            return null;
          }
        };
        const loadAllOpenAskAskers = async (rosterList: AgentSnap[], cache: Map<string, Set<string> | null>): Promise<Set<string> | null> => {
          if (cache.has(ALL_OPEN_ASKS_KEY)) return cache.get(ALL_OPEN_ASKS_KEY) ?? null;
          const allTeams = loadOpenAskTeamDefs(teams, baseDir());
          if (allTeams === null) {
            cache.set(ALL_OPEN_ASKS_KEY, null);
            return null;
          }
          const combined = new Set<string>();
          for (const teamDef of allTeams) {
            const askers = await loadOpenAskAskers(teamDef.id, rosterList, cache);
            if (askers === null) {
              cache.set(ALL_OPEN_ASKS_KEY, null);
              return null;
            }
            for (const id of askers) combined.add(id);
          }
          cache.set(ALL_OPEN_ASKS_KEY, combined);
          return combined;
        };
        const openAskCache = new Map<string, Set<string> | null>();
        const laneKeyOf = (team: string, lane: string) => `${team.toLowerCase()}\0${lane.toLowerCase()}`;
        const agentLaneKey = (x: AgentSnap): string | null => {
          const w = teamOf(x.labels, x.cwd);
          return w?.team && w?.lane ? laneKeyOf(teamIdOf(w.team, teams), w.lane) : null;
        };
        const activeLanesOf = (list: AgentSnap[]): Set<string> => {
          const out = new Set<string>();
          for (const x of list) {
            if (x.archivedAt || x.internal || !isActive(x)) continue;
            const k = agentLaneKey(x);
            if (k) out.add(k);
          }
          return out;
        };
        const watchedLanesOf = (list: AgentSnap[], scope: WatchScope): Set<string> => {
          const out = new Set<string>(scope.lanes);
          for (const x of list) {
            if (x.archivedAt || x.internal || !scope.refs.has(x.id)) continue;
            const k = agentLaneKey(x);
            if (k) out.add(k);
          }
          return out;
        };
        const isLaneWatched = (a: AgentSnap, where: { team: string; lane: string } | null, scope: WatchScope, watchedLanes: Set<string>): boolean => {
          if (scope.refs.has(a.id) || scope.owners.has(a.id)) return true;
          if (!where?.team || !where?.lane) return false;
          const k = laneKeyOf(teamIdOf(where.team, teams), where.lane);
          const rawK = laneKeyOf(where.team, where.lane);
          return watchedLanes.has(k) || watchedLanes.has(rawK);
        };
        const activeLanes = activeLanesOf(agents);
        const watchedLanes = watchedLanesOf(agents, watchScope);
        type SweepKind = "worker" | "retired" | "lead";
        const stillEligible = (fresh: AgentSnap | null, listed: AgentSnap, kind: SweepKind, checkDuetWith: AgentSnap[] | null): fresh is AgentSnap => {
          if (!fresh || fresh.archivedAt || fresh.internal || isDigestAgent(fresh.labels)) return false;
          if (checkDuetWith && liveDuetPainterOf(fresh, checkDuetWith)) return false;
          const r = roleOf(fresh.labels);
          if (PROTECTED_SWEEP_ROLES.has(r)) return false;
          if (kind === "retired" ? !isRetiredRole(r) : kind === "lead" ? (!LEAD_BUDDY_SWEEP_ROLES.has(r) || r !== roleOf(listed.labels)) : !isExplicitWorker(fresh.labels)) return false;
          if (kind === "lead" && isProtectedLeadOrBuddyLane(teamOf(fresh.labels, fresh.cwd), teams)) return false;
          return fresh.cwd === listed.cwd && ["team", "lane", "branch", "unit", AUTO_ARCHIVED_LABEL].every((k) => fresh.labels[k] === listed.labels[k]);
        };
        type SweepCandidate = { a: AgentSnap; item: SweepItem; where: { team: string; lane: string } | null; kind: SweepKind; aged: boolean; interruptedAged?: boolean; errored?: boolean; at: number; unit: string; doneEntry?: LogEntry };
        const candidates: SweepCandidate[] = [];
        let scanned = 0;
        for (const listed of agents) {
          if (++scanned % 50 === 0) await new Promise<void>((r) => setImmediate(r));
          let a = listed;
          if (!a.id || a.archivedAt || a.internal) continue;
          const where = teamOf(a.labels, a.cwd);
          const item: SweepItem = { id: a.id, team: where?.team ?? "-", lane: where?.lane ?? String(a.labels.lane ?? "-") };
          const keep = (reason: SweepKeepReason) => void report.kept[reason].push(item);
          const role = roleOf(a.labels);
          if (PROTECTED_SWEEP_ROLES.has(role)) {
            keep("not-worker");
            continue;
          }
          const isWorker = !isDigestAgent(a.labels) && isExplicitWorker(a.labels);
          const isRetired = !isDigestAgent(a.labels) && isRetiredRole(role);
          const isLeadOrBuddy = !isDigestAgent(a.labels) && LEAD_BUDDY_SWEEP_ROLES.has(role);
          if (!isWorker && !isRetired && !isLeadOrBuddy) {
            keep("not-worker");
            continue;
          }
          if (isLeadOrBuddy && isProtectedLeadOrBuddyLane(where, teams)) {
            keep("not-worker");
            continue;
          }
          if (liveDuetPainterOf(a, agents)) {
            keep("duet-partner"); // idea-783: an Art Director stays while its Painter is live (same rule as closeFinishedWorker)
            continue;
          }
          if (isLeadOrBuddy ? isLaneWatched(a, where, watchScope, watchedLanes) : watchScope.refs.has(a.id)) {
            keep("watched");
            continue;
          }
          if (ownerNeedsYouOf(a, now)) {
            keep("needs-attention");
            continue;
          }
          const openAskers = where?.team
            ? await loadOpenAskAskers(where.team, agents, openAskCache)
            : await loadAllOpenAskAskers(agents, openAskCache);
          if (openAskers === null) {
            keep("unverified-snapshot");
            continue;
          }
          if (openAskers.has(a.id)) {
            keep("needs-attention");
            continue;
          }
          if (isLeadOrBuddy) {
            const lk = where?.team && where?.lane ? laneKeyOf(teamIdOf(where.team, teams), where.lane) : null;
            if (lk && activeLanes.has(lk)) {
              keep("not-idle");
              continue;
            }
            if (Date.parse(a.createdAt ?? "") < leadBuddyCutoff && workerActivityAt(a) >= leadBuddyCutoff &&
                !a.lastPromptAt && !a.lastProgressAt) {
              const detail = await snap(paseo, a.id);
              if (!stillEligible(detail, a, "lead", agents)) {
                keep("unverified-snapshot");
                continue;
              }
              a = detail;
            }
            if (!(workerActivityAt(a) < leadBuddyCutoff)) {
              keep("recent-turn");
              continue;
            }
            if (!idle(a)) {
              keep("not-idle");
              continue;
            }
            if (hasPendingPermission(a)) {
              keep("needs-attention");
              continue;
            }
            if (!where?.team) {
              keep("unverified-snapshot");
              continue;
            }
            candidates.push({ a, item, where, kind: "lead", aged: true, at: NaN, unit: String(a.labels.unit || a.labels.branch || "") });
            continue;
          }
          if (isRetired) {
            // Runner lists omit turn clocks: re-read when created before cutoff but updatedAt/lastActivityAt is newer.
            if (Date.parse(a.createdAt ?? "") < retiredCutoff && workerActivityAt(a) >= retiredCutoff &&
                !a.lastPromptAt && !a.lastProgressAt) {
              const detail = await snap(paseo, a.id);
              if (!stillEligible(detail, a, "retired", agents)) {
                keep("unverified-snapshot");
                continue;
              }
              a = detail;
            }
            if (!(workerActivityAt(a) < retiredCutoff)) {
              keep("recent-turn");
              continue;
            }
            if (!idle(a)) {
              keep("not-idle");
              continue;
            }
            if (hasPendingPermission(a)) {
              keep("needs-attention");
              continue;
            }
            candidates.push({ a, item, where, kind: "retired", aged: true, at: NaN, unit: String(a.labels.unit || a.labels.branch || "") });
            continue;
          }
          if (where && !logIndex.has(where.team)) logIndex.set(where.team, await indexDoneEntries(where.team, authorKind));
          let done = where ? logIndex.get(where.team)?.get(a.id) : undefined;
          let at = doneAtOf(done);
          // Runner lists omit turn clocks. An old worker recently re-labelled by handoff
          // needs its single-agent clocks to distinguish that write from a real turn.
          if (Date.parse(a.createdAt ?? "") < cutoff && workerActivityAt(a) >= cutoff &&
              !a.lastPromptAt && !a.lastProgressAt && (!done || at < cutoff)) {
            const detail = await snap(paseo, a.id);
            if (!stillEligible(detail, a, "worker", agents)) {
              keep("unverified-snapshot");
              continue;
            }
            a = detail;
          }
          const aged = workerActivityAt(a) < cutoff && (!done || at < cutoff);
          // The marker precedes the archive call. A failed call can leave an open worker
          // marked forever, so only archivedAt proves an aged worker is already archived.
          if (!aged && a.labels[AUTO_ARCHIVED_LABEL] === "1") continue;
          let unit = "";
          let errored = false;
          let interruptedAged = false;
          if (aged) {
            if (!idle(a) && !(isErrored(a) && isErrRelayed(a))) {
              keep("not-idle");
              continue;
            }
            if (hasPendingPermission(a)) {
              keep("needs-attention");
              continue;
            }
            // Git/folder state no longer holds back aged workers; archiving never deletes or modifies folders, branches or files.
            unit = String(a.labels.unit || a.labels.branch || "");
            errored = isErrored(a);
          } else if (isErrored(a)) {
            if (!where) {
              keep("no-squad");
              continue;
            }
            if (hasPendingPermission(a)) {
              keep("needs-attention");
              continue;
            }
            const hasFreshDone = Boolean(done && Number.isFinite(at) && at >= cutoff && !isReportStaleOrUnverifiedAgainstPrompt(a, at));
            if (!isErrRelayed(a) && !hasFreshDone) {
              keep(done ? "recent-turn" : "no-done-report");
              continue;
            }
            const errAt = Math.max(Number.isFinite(at) ? at : 0, workerActivityAt(a));
            if (!Number.isFinite(errAt) || now - errAt < grace) {
              keep("in-grace");
              continue;
            }
            if (await checkDirty(a.cwd)) {
              keep("dirty");
              continue;
            }
            unit = String(a.labels.unit || a.labels.branch || "");
            errored = true;
          } else {
            if (!where) {
              keep("no-squad");
              continue;
            }
            if (!idle(a) || isWorkerBusy(a)) {
              keep("not-idle");
              continue;
            }
            if (blocked(a)) {
              keep("needs-attention");
              continue;
            }
            const teamId = teamIdOf(where.team, teams);
            const promptAtMs = Date.parse(a.lastPromptAt ?? "");
            const doneLoggedAt = Date.parse(done?.ts ?? "");
            const doneRefAt = Number.isFinite(doneLoggedAt) && Number.isFinite(at) ? Math.max(at, doneLoggedAt) : at;
            const doneStale = Boolean(done && Number.isFinite(doneRefAt) && Number.isFinite(promptAtMs) && promptAtMs > doneRefAt);
            // idea-3141 A/B: when a worker has no [done] entry (or a stale one from an earlier turn),
            // inspect its completed timeline so finished reports missed across a restart are delivered once,
            // and interrupted workers idle >= 48 h can be archived when all safety checks hold.
            let inspected: TimelineInspection | undefined;
            if (apply && (!done || doneStale)) {
              // M1: skip Rule A while a digest is in flight or a wake is pending so we never emit two [done] entries.
              if (workerDigestOrWakePending(a.id)) {
                keep("not-idle");
                continue;
              }
              inspected = await inspectWorkerTimeline(a);
              if (inspected.kind === "completed") {
                const rawAct = workerActivityAt(a);
                const completedAt = Number.isFinite(rawAct) && rawAct <= now ? rawAct : now;
                const isOldReport = !Number.isFinite(rawAct) || now - rawAct > RECOVER_WAKE_MAX_AGE_MS;
                const watchHit = alreadyDeliveredByWatch(a.id, promptAtMs, inspected.raw);
                if (watchHit === null) {
                  keep("unverified-snapshot");
                  continue;
                }
                const memHit = await laneLeadHasFinal(paseo, teamId, where.lane, a.id, inspected.raw, now);
                const ownHit = !doneStale && await workerSentOwnReport(paseo, a.id, teamId, completedAt);
                const alreadyDelivered = watchHit || memHit || ownHit;
                // L3: keep log timestamps monotonic (`ts` = sweep `now`); record the original turn time in `completedAt`.
                const ts = new Date(now).toISOString();
                const completedField = completedAt < now ? { completedAt: new Date(completedAt).toISOString() } : {};
                if (!alreadyDelivered && !isOldReport) {
                  const asleep = teamAsleep(teamId, where.lane, "lead");
                  const liveLead = asleep ? null : await findLead(paseo, teamId, where.lane).catch(() => null);
                  if (!liveLead || liveLead.id === a.id) {
                    keep(doneStale ? "recent-turn" : "no-done-report");
                    continue;
                  }
                  if (workerDigestOrWakePending(a.id)) {
                    keep("not-idle");
                    continue;
                  }
                } else if (workerDigestOrWakePending(a.id)) {
                  keep("not-idle");
                  continue;
                }
                // Recover both recent and silent reports under the completed turn's authority.
                const silent = alreadyDelivered || isOldReport;
                const worker = a;
                const completed = inspected;
                const entry = await withExactWakeOrigins(snapshotWake(worker.id, worker), async () => {
                  const entry: LogEntry = {
                    ts, agent: worker.id, lane: where.lane, type: "done", text: completed.digest,
                    refs: [worker.id], ...wakeFields(), ...completedField,
                    ...(completed.verdict ? { verdict: completed.verdict } : {}),
                    ...(silent ? { silent: true } : {}),
                  };
                  appendLog(teamId, entry, isReviewerAgent(worker) ? { maxText: REVIEW_FINDINGS_MAX } : undefined);
                  if (completed.verdict) {
                    await queueReviewMediumsCard({
                      teamId, lane: where.lane, workerId: worker.id, workerLabels: worker.labels,
                      verdict: completed.verdict, workerText: completed.raw, workerCwd: worker.cwd,
                    });
                  }
                  if (!silent && !deps.startWatcher) queueWake(teamId, entry);
                  return entry;
                });
                logIndex.get(where.team)?.set(a.id, entry);
                if (!silent) {
                  keep("in-grace"); // archive only after successful delivery
                  continue;
                }
                await recordSpecialistSilentDone(paseo, worker, entry, getAuthorSnap)
                  .catch((e: unknown) => log(`specialist-team silent done settle failed for ${worker.id}: ${e}`));
                done = entry;
                at = completedAt;
              }
            }
            if (!done) {
              // Rule B: interrupted workers cut off mid-turn may be archived after 48 h without activity
              // only when every safety guard holds (fail closed if anything cannot be determined).
              if (Date.parse(a.createdAt ?? "") < interruptedCutoff && workerActivityAt(a) >= interruptedCutoff &&
                  !a.lastPromptAt && !a.lastProgressAt) {
                const detail = await snap(paseo, a.id);
                if (!stillEligible(detail, a, "worker", agents)) {
                  keep("unverified-snapshot");
                  continue;
                }
                a = detail;
              }
              const actAt = workerActivityAt(a);
              if (Number.isFinite(actAt) && actAt < interruptedCutoff) {
                if (inspected === undefined) inspected = await inspectWorkerTimeline(a);
                if (inspected.kind === "unknown") {
                  keep("unverified-snapshot");
                  continue;
                }
                if (inspected.kind === "interrupted" || inspected.kind === "no-work") {
                  if (workerDigestOrWakePending(a.id)) {
                    keep("not-idle");
                    continue;
                  }
                  if (!idle(a) || isWorkerBusy(a)) {
                    keep("not-idle");
                    continue;
                  }
                  if (blocked(a)) {
                    keep("needs-attention");
                    continue;
                  }
                  if (await checkDirty(a.cwd)) {
                    keep("dirty");
                    continue;
                  }
                  // M3: never silently archive an interrupted worker whose named unit branch is unmerged (or unreadable).
                  const state = await getBranchState(a.cwd);
                  if (state.error || (state.unit && !state.merged)) {
                    keep(state.unit ? "unmerged" : "unknown-branch");
                    continue;
                  }
                  unit = String(a.labels.unit || a.labels.branch || state.unit || "");
                  interruptedAged = true;
                  candidates.push({ a, item, where, kind: "worker", aged: false, interruptedAged, at: NaN, unit });
                  continue;
                }
              }
              keep("no-done-report");
              continue;
            }
            if (!await authorizeEntry(paseo, done)) {
              keep("unverified-snapshot");
              continue;
            }
            if (!Number.isFinite(at) || now - at < grace) {
              keep("in-grace");
              continue;
            }
            // FAIL, or a reviewer with no verdict line ("NO-VERDICT: ..."): either way the worker stays for a fix round. The
            // shared rule (rn-f1a71bf4c7cd L1) also reads a lowercase compact `verdict fail crit=1 ...` as a FAIL.
            if (entryReportsFailure(done)) {
              keep("fail");
              continue;
            }
            if (isPromptEvidenceUnavailable(a)) {
              keep("unverified-snapshot");
              continue;
            }
            if (at < cutoff || isReportStaleOrUnverifiedAgainstPrompt(a, at)) {
              keep("recent-turn"); // a stale PASS cannot close a fresh fix round
              continue;
            }
            if (await checkDirty(a.cwd)) {
              keep("dirty");
              continue;
            }
            const state = await getBranchState(a.cwd);
            if (!state.merged) {
              keep(state.unit ? "unmerged" : "unknown-branch");
              continue;
            }
            unit = state.unit;
          }
          candidates.push({ a, item, where, kind: "worker", aged, interruptedAged, errored, at, unit, doneEntry: !aged && !interruptedAged && !errored ? done : undefined });
        }
        if (!apply) {
          for (const c of candidates) {
            report.archive.push(c.item);
            ((report.byLane[c.item.team] ??= {})[c.item.lane] ??= []).push(c.item.id);
          }
        } else {
          const batchSize = Math.max(1, deps.sweepArchiveBatchSize ?? SWEEP_ARCHIVE_BATCH_SIZE);
          const batchPauseMs = Math.max(0, deps.sweepArchiveBatchPauseMs ?? SWEEP_ARCHIVE_BATCH_PAUSE_MS);
          const bulkByTeam = new Map<string, { workers: number; retired: number; leads: number; ids: string[] }>();
          let totalBulkWorkers = 0;
          let totalBulkRetired = 0;
          let totalBulkLeads = 0;
          let batches = 0;
          for (let start = 0; start < candidates.length; start += batchSize) {
            if (lifetime.signal.aborted) break;
            if (start > 0) {
              if (batchPauseMs > 0) await new Promise<void>((r) => setTimeout(r, batchPauseMs));
              else await new Promise<void>((r) => setImmediate(r));
              if (lifetime.signal.aborted) break;
            }
            // M1: refresh watch scope before the first batch as well as before every subsequent batch.
            const refreshed = loadWatchScope();
            if (refreshed === null) {
              log("worker sweep paused: watch registry unreadable");
              break;
            }
            watchScope = refreshed;
            let batchWatchedLanes = watchedLanesOf(agents, watchScope);
            const batchOpenAskCache = new Map<string, Set<string> | null>();
            batches++;
            const batch = candidates.slice(start, start + batchSize);
            for (const c of batch) {
              if (lifetime.signal.aborted) break;
              if (c.kind === "lead" ? isLaneWatched(c.a, c.where, watchScope, batchWatchedLanes) : watchScope.refs.has(c.a.id)) {
                report.kept.watched.push(c.item);
                continue;
              }
              // Re-read right before archiving: a fix round, turn, or permission may have started since the list.
              const fresh = await snap(paseo, c.a.id);
              if (lifetime.signal.aborted) break;
              if (!stillEligible(fresh, c.a, c.kind, null) || (c.kind === "worker" && !mayWake(snapshotWake(c.a.id, fresh)))) {
                report.kept["unverified-snapshot"].push(c.item);
                continue;
              }
              if (ownerNeedsYouOf(fresh, now)) {
                report.kept["needs-attention"].push(c.item);
                continue;
              }
              // M2: re-read the roster for the duet check right before archiving (fail closed if unreadable).
              if (isDuetDirector(fresh.labels)) {
                const painter = await liveDuetPainter(paseo, fresh);
                if (painter !== null) {
                  report.kept[painter ? "duet-partner" : "unverified-snapshot"].push(c.item);
                  continue;
                }
              }
              let openAskRoster = agents;
              if (c.kind === "lead") {
                const freshRoster = await workerRoster(paseo).catch(() => null);
                if (!freshRoster) {
                  report.kept["unverified-snapshot"].push(c.item);
                  continue;
                }
                const freshList = [...freshRoster.values()];
                openAskRoster = freshList;
                batchWatchedLanes = watchedLanesOf(freshList, watchScope);
                if (isLaneWatched(fresh, c.where, watchScope, batchWatchedLanes)) {
                  report.kept.watched.push(c.item);
                  continue;
                }
                const lk = agentLaneKey(fresh);
                if (lk && activeLanesOf(freshList).has(lk)) {
                  report.kept["not-idle"].push(c.item);
                  continue;
                }
                if (!(workerActivityAt(fresh) < leadBuddyCutoff) || !idle(fresh) || hasPendingPermission(fresh)) continue;
              } else if (c.kind === "retired") {
                if (!(workerActivityAt(fresh) < retiredCutoff) || !idle(fresh) || hasPendingPermission(fresh)) continue;
              } else if (c.aged) {
                if (!(workerActivityAt(fresh) < cutoff) || (!idle(fresh) && !(isErrored(fresh) && isErrRelayed(fresh))) || hasPendingPermission(fresh)) continue;
              } else if (c.interruptedAged) {
                const freshAct = workerActivityAt(fresh);
                if (!(Number.isFinite(freshAct) && freshAct < interruptedCutoff) || !idle(fresh) || isWorkerBusy(fresh) || blocked(fresh)) continue;
                if (workerDigestOrWakePending(c.a.id)) {
                  report.kept["not-idle"].push(c.item);
                  continue;
                }
                if (await checkDirty(fresh.cwd)) {
                  report.kept.dirty.push(c.item);
                  continue;
                }
                const state = await getBranchState(fresh.cwd);
                if (state.error || (state.unit && !state.merged)) {
                  report.kept[state.unit ? "unmerged" : "unknown-branch"].push(c.item);
                  continue;
                }
                if (!c.unit && state.unit) c.unit = state.unit;
              } else if (c.errored) {
                const freshDoneOk = Number.isFinite(c.at) && c.at >= cutoff && !isReportStaleOrUnverifiedAgainstPrompt(fresh, c.at);
                if (!isErrored(fresh) || (!isErrRelayed(fresh) && !freshDoneOk) || hasPendingPermission(fresh)) continue;
                if (await checkDirty(fresh.cwd)) {
                  report.kept.dirty.push(c.item);
                  continue;
                }
              } else {
                if (isPromptEvidenceUnavailable(fresh)) {
                  report.kept["unverified-snapshot"].push(c.item);
                  continue;
                }
                if (!idle(fresh) || blocked(fresh) || isReportStaleOrUnverifiedAgainstPrompt(fresh, c.at)) continue;
                if (await checkDirty(fresh.cwd)) {
                  report.kept.dirty.push(c.item);
                  continue;
                }
              }
              const openAskers = c.where?.team
                ? await loadOpenAskAskers(c.where.team, openAskRoster, batchOpenAskCache)
                : await loadAllOpenAskAskers(openAskRoster, batchOpenAskCache);
              if (openAskers === null) {
                report.kept["unverified-snapshot"].push(c.item);
                continue;
              }
              if (openAskers.has(c.a.id)) {
                report.kept["needs-attention"].push(c.item);
                continue;
              }
              if (lifetime.signal.aborted) break;
              if (c.doneEntry && !entryReportsFailure(c.doneEntry)) {
                if (c.doneEntry.silent === true) {
                  await recordSpecialistSilentDone(paseo, fresh, c.doneEntry, getAuthorSnap)
                    .catch((e: unknown) => log(`specialist-team silent done settle failed for ${c.a.id}: ${e}`));
                } else if (isUnsettledSpecialistMember(c.a.id, fresh)) {
                  await recordSpecialistSweepDone(paseo, fresh, c.doneEntry, getAuthorSnap)
                    .catch((e: unknown) => log(`specialist-team done settle failed for ${c.a.id}: ${e}`));
                }
              }
              if (lifetime.signal.aborted) break;
              if (c.doneEntry && isUnsettledSpecialistMember(c.a.id, fresh)) {
                report.kept["specialist-open"].push(c.item);
                continue;
              }
              if (fresh.labels[AUTO_ARCHIVED_LABEL] !== "1") {
                try {
                  await deps.setLabels(c.a.id, { [AUTO_ARCHIVED_LABEL]: "1" });
                } catch (err) {
                  log(`auto-archive marker failed for ${c.a.id}: ${err}`);
                  continue;
                }
              }
              const clearMarker = async () => {
                await deps.setLabels(c.a.id, { [AUTO_ARCHIVED_LABEL]: "" }).catch((err: unknown) => log(`auto-archive marker rollback failed for ${c.a.id}: ${err}`));
              };
              if (lifetime.signal.aborted) {
                await clearMarker();
                break;
              }
              try {
                await deps.archiveAgent(c.a.id);
              } catch (err) {
                log(`worker sweep archive failed for ${c.a.id}: ${err}`);
                await clearMarker();
                continue;
              }
              if (c.aged) {
                if (c.kind === "retired") totalBulkRetired++;
                else if (c.kind === "lead") totalBulkLeads++;
                else totalBulkWorkers++;
                if (c.where) {
                  let st = bulkByTeam.get(c.where.team);
                  if (!st) bulkByTeam.set(c.where.team, (st = { workers: 0, retired: 0, leads: 0, ids: [] }));
                  if (c.kind === "retired") st.retired++;
                  else if (c.kind === "lead") st.leads++;
                  else st.workers++;
                  if (st.ids.length < 10) st.ids.push(c.a.id);
                }
              } else if (c.where) {
                const text = c.interruptedAged
                  ? `worker-auto-archive-interrupted id=${c.a.id} unit=${c.unit || c.a.labels.unit || "-"}`
                  : `worker-auto-archive id=${c.a.id} unit=${c.unit || c.a.labels.unit || "-"}`;
                appendLog(c.where.team, { agent: c.a.id, lane: c.where.lane, type: "metric", text, refs: [c.a.id] });
              }
              report.archive.push(c.item);
              ((report.byLane[c.item.team] ??= {})[c.item.lane] ??= []).push(c.item.id);
            }
            if (lifetime.signal.aborted) break;
          }
          for (const [team, st] of bulkByTeam) {
            const total = st.workers + st.retired + st.leads;
            const leadPart = st.leads ? ` leads=${st.leads}` : "";
            appendLog(team, {
              agent: "vibesquad-server",
              lane: team,
              type: "metric",
              text: `worker-auto-archive-bulk count=${total} workers=${st.workers} retired=${st.retired}${leadPart} batches=${batches} sample=${st.ids.join(",")}`,
              refs: st.ids,
            });
          }
          if (totalBulkWorkers + totalBulkRetired + totalBulkLeads > 0) {
            const leadPart = totalBulkLeads ? ` leads=${totalBulkLeads}` : "";
            log(`worker-auto-archive-bulk count=${totalBulkWorkers + totalBulkRetired + totalBulkLeads} workers=${totalBulkWorkers} retired=${totalBulkRetired}${leadPart} batches=${batches}`);
          }
        }
        report.count = report.archive.length;
      } catch (err) {
        log(`worker sweep failed: ${err}`);
      } finally {
        sweeping = false;
      }
      return report;
    }
    async function sweepDoneWorkers(now = Date.now()): Promise<string[]> {
      return (await sweepDoneWorkersReport({ apply: true, now })).archive.map((i) => i.id);
    }

    /**
     * idea-62: archive digest agents still open past `digestStaleMs`. A live waiter archives its digest at 10 min, so these were
     * orphaned by a server restart (typically still queued behind the digest provider's turn cap, where they sat forever).
     * A worker digest whose verdict never got logged gets the UNVERIFIED direct write, as when a live waiter gives up.
     * Returns the archived ids.
     */
    let sweepingDigests = false;
    async function sweepStaleDigests(now = Date.now()): Promise<string[]> {
      const paseo = paseoApi;
      if (!paseo || sweepingDigests) return [];
      sweepingDigests = true;
      const archived: string[] = [];
      try {
        const staleMs = deps.digestStaleMs ?? DIGEST_STALE_MS;
        for (const d of await openDigests(paseo)) {
          const born = Date.parse(String(d.createdAt ?? ""));
          if (!Number.isFinite(born) || now - born < staleMs || liveDigestIds.has(String(d.id))) continue;
          await archiveDigest(paseo, d.id);
          archived.push(d.id);
          const workerId = String(d.labels.digestFor);
          if (inflightDigestIds.get(workerId) === d.id) inflightDigestIds.delete(workerId);
          if (now - born > DIGEST_ORPHAN_VERDICT_MAX_MS) continue;
          // Watch-set merges name a set id, not an agent: snap() is null and nothing is written.
          const worker = await snap(paseo, workerId);
          if (!worker || worker.archivedAt || isWorkerBusy(worker)) continue;
          const where = teamOf(worker.labels, worker.cwd);
          if (!where || doneLoggedSince(teamIdOf(where.team, currentTeams()), workerId, born)) continue;
          const parts = isReviewerAgent(worker) ? await lastReviewTurnParts(paseo, workerId) : null;
          const last = parts ? parts.full : await lastAssistantText(paseo, workerId, false, false, true);
          const text = unverifiedDigestText("orphaned", last, worker, parts ? { finalMessage: parts.final } : undefined);
          if (!text) continue;
          // idea-524: the lane's live lead already received this exact final: a late orphaned UNVERIFIED is a duplicate, skip it.
          if (await laneLeadHasFinal(paseo, teamIdOf(where.team, currentTeams()), where.lane, workerId, last, now)) continue;
          withExactWakeOrigins(snapshotWake(workerId, worker), () =>
            appendLog(teamIdOf(where.team, currentTeams()), { agent: workerId, lane: where.lane, type: "done", text, refs: [workerId] }));
        }
      } catch (err) {
        log(`digest sweep failed: ${err}`);
      } finally {
        sweepingDigests = false;
      }
      if (archived.length) log(`digest sweep archived ${archived.length} orphaned digest(s): ${archived.join(", ")}`);
      return archived;
    }

    // @mod registry R3: drift check at restart-done (server start, after bootDelayMs) and weekly; state in model-drift.json.
    // Rides the log-watch interval below (no new timer); a running check is never doubled.
    let driftRunning = false;
    const driftCfg = deps.modelDrift;
    const driftStartedAt = Date.now();
    let driftBootDone = false;
    async function driftTick(): Promise<void> {
      if (!driftCfg || driftRunning) return;
      if (!driftCfg.probe && (process.env.NODE_TEST_CONTEXT || process.env.VS_NO_MODEL_DRIFT === "1")) return; // test duties never shell out to the real CLIs; e2e/Playwright servers (no NODE_TEST_CONTEXT) set VS_NO_MODEL_DRIFT=1
      const boot = !driftBootDone;
      if (boot && Date.now() - driftStartedAt < (driftCfg.bootDelayMs ?? 60_000)) return;
      driftBootDone = true;
      if (!driftDue({ boot, file: driftCfg.file })) return;
      driftRunning = true;
      try {
        const team = teamIdOf(driftCfg.team || "vibesquad", currentTeams());
        await runDriftCheck({
          team, // the stored card ids derive under this Squad (idea-3461)
          file: driftCfg.file,
          weekly: !boot,
          probe: driftCfg.probe ?? (() => liveLists({ probeModelLists, codexListedModels })),
          log: (entry: any) => appendLog(team, { agent: "model-drift", lane: "vibesquad", type: "blocker", ...entry }),
          queueResearch: async (ideas: string[]) => {
            try {
              const add = deps.queueInboxCard ?? ((body: any, scope: any) => addInboxCardsAsync(body, undefined, scope));
              await add({ ideas }, { teamId: team, laneId: "usage", source: "model-drift" });
            } catch (err) {
              log(`model drift research inbox add failed: ${err}`);
            }
          },
        });
      } catch (err) {
        log(`model drift check failed: ${err}`);
      } finally {
        driftRunning = false;
      }
    }

    scanLogs(true); // baseline offsets
    let interval: ReturnType<typeof setInterval> | null = null;
    let lastSweepAt = Date.now();
    if (deps.startWatcher) {
      // Hook point: the existing log-watch tick, time-gated, so no new timer exists.
      interval = setInterval(() => {
        scanLogs(false);
        void driftTick();
        if (watch) void watch.tick().catch((err) => log(`watch tick failed: ${err}`));
        const every = deps.doneSweepIntervalMs ?? 0;
        if (every > 0 && Date.now() - lastSweepAt >= every) {
          lastSweepAt = Date.now();
          void sweepDoneWorkers().catch((err) => log(`worker sweep failed: ${err}`));
          void sweepStaleDigests().catch((err) => log(`digest sweep failed: ${err}`));
        }
      }, deps.watchIntervalMs);
      interval.unref?.();
    }

    const dispose = () => {
      reviewWaivers.dispose();
      lifetime.abort();
      if (interval) clearInterval(interval);
      for (const t of timers) clearTimeout(t);
      for (const t of deferredWakeTimers.values()) clearTimeout(t);
      deferredWakeTimers.clear();
      for (const t of wakeRetryTimers.values()) clearTimeout(t);
      wakeRetryTimers.clear();
      for (const stop of stops) stop();
    };
    (dispose as any).scanLogs = scanLogs;
    (dispose as any).watchSets = watch;
    (dispose as any).watchDelivered = watchDelivered;
    (dispose as any).sweepDoneWorkers = sweepDoneWorkers;
    (dispose as any).grantReviewWaiver = reviewWaivers.grant;
    (dispose as any).listReviewWaivers = reviewWaivers.list;
    (dispose as any).revokeReviewWaivers = reviewWaivers.revoke;
    (dispose as any).sweepDoneWorkersReport = sweepDoneWorkersReport;
    (dispose as any).sweepStaleDigests = sweepStaleDigests;
    (dispose as any).handoffCoordinator = handoffCoordinator;
    (dispose as any).confirmTakeover = handoffCoordinator.confirmTakeover;
    (dispose as any).sendAgentPrompt = (req: any, ctx?: any) =>
      handleSendAgentPrompt(req, ctx ?? { paseo: paseoApi });
    let handoverPending: Promise<void> | null = null;
    async function handOverLegacyPendingContextResumes(p: Paseo | null = paseoApi): Promise<void> {
      const file = path.join(baseDir(), "context-resume-pending.json");
      let text: string;
      try {
        text = fs.readFileSync(file, "utf8");
      } catch (e: any) {
        if (e?.code === "ENOENT") return;
        log(`context-resume-pending.json at ${file} is corrupt (left untouched): ${e?.message ?? e}`);
        return;
      }
      if (!text.trim()) return;
      let raw: any;
      try {
        raw = JSON.parse(text);
      } catch (e: any) {
        log(`context-resume-pending.json at ${file} is corrupt (left untouched): ${e?.message ?? e}`);
        return;
      }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        log(`context-resume-pending.json at ${file} is corrupt (left untouched): not a JSON object`);
        return;
      }
      const entries = Object.entries(raw);
      if (entries.length === 0) return;
      let allAgents: any[];
      try {
        const { entries: all } = await p!.agents.list({ filter: { includeArchived: true } });
        allAgents = (all ?? []).map((x: any) => x?.agent ?? x);
      } catch (err: any) {
        log(`context-resume-pending.json roster read failed; keeping ${entries.length} pending entry(ies) for retry: ${err?.message ?? err}`);
        return;
      }
      const findExistingSuccessor = (id: string): { oldSnap: any; existingId: string } | null => {
        const oldSnap = allAgents.find((a: any) => a?.id === id);
        const prior = allAgents.find((a: any) => a?.labels?.[RESPAWN_OF_LABEL] === id);
        const existingId = String(prior?.id ?? oldSnap?.labels?.[RESPAWNED_AS_LABEL] ?? "").trim();
        return existingId ? { oldSnap, existingId } : null;
      };
      const remaining: Record<string, any> = { ...raw };
      const writeRemaining = (what: string) => {
        try {
          fs.mkdirSync(path.dirname(file), { recursive: true });
          const tmp = `${file}.${process.pid}.tmp`;
          fs.writeFileSync(tmp, JSON.stringify(remaining), "utf8");
          fs.renameSync(tmp, file);
        } catch (err: any) {
          log(`context-resume-pending.json update failed ${what}: ${err?.message ?? err}`);
        }
      };
      for (const [key, entry] of entries) {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          log(`context-resume-pending.json entry ${key} is not an object (kept)`);
          continue;
        }
        const e = entry as Record<string, any>;
        const workerId = String(e.deadId ?? key ?? "").trim() || key;
        if (e.fallbackPingSent === true) {
          const effMarkAutoArchived = e.pendingFallbackMarkAutoArchived ?? true;
          if (!effMarkAutoArchived || e.fallbackLabelSet === true) continue;
          try {
            await deps.setLabels(workerId, { [AUTO_ARCHIVED_LABEL]: "1" });
          } catch (err: unknown) {
            if (!isAgentNotFoundError(err)) {
              log(`context-resume fallback auto-archive label failed for ${workerId} (kept): ${err}`);
              continue;
            }
          }
          delete remaining[key];
          writeRemaining(`after setting auto-archive label for ${workerId}`);
          continue;
        }
        const nextStep = String(e.nextStep ?? "").trim();
        const rawLast = String(e.rawLast ?? "").trim();
        const dropped = Array.isArray(e.droppedInputs)
          ? e.droppedInputs.map((x: any) => String(x ?? "").trim()).filter(Boolean)
          : [];
        const parts: string[] = [];
        if (nextStep) parts.push(`Follow-up: ${nextStep}`);
        if (dropped.length) parts.push(`Late message(s):\n${dropped.join("\n\n")}`);
        if (rawLast && rawLast !== nextStep) parts.push(`Final note:\n${rawLast}`);
        if (e.interruptedTurn === true && !dropped.length) {
          parts.push("Note: had an in-flight turn interrupted during archive.");
        }
        if (parts.length === 0) continue;
        const team = String(e.where?.team ?? e.labels?.team ?? "").trim();
        const lane = String(e.where?.lane ?? e.labels?.lane ?? "").trim() || "vibesquad";
        if (!team) {
          log(`context-resume-pending.json entry ${workerId} has no team (kept)`);
          continue;
        }
        const title = String(e.title ?? "").trim();
        const head = `Legacy pending worker follow-up for ${title && title !== workerId ? `${title} (${workerId})` : workerId} (from context-resume-pending.json; auto-resume retired)`;
        const body = `${head}\n\n${parts.join("\n\n")}`;
        try {
          const existing = findExistingSuccessor(workerId);
          if (existing) {
            const { oldSnap, existingId } = existing;
            if (oldSnap && oldSnap.labels?.[RESPAWNED_AS_LABEL] !== existingId) {
              await deps.setLabels(workerId, { [RESPAWNED_AS_LABEL]: existingId });
            }
            const { retargeted } = watch
              ? await watch.retarget(workerId, existingId, "context-limit resume", { throwOnError: true })
              : await retargetWatchesAsync({ from: workerId, to: existingId, reason: "context-limit resume" }, { home: baseDir() });
            if (retargeted.length) log(`watch retarget ${workerId} -> ${existingId}: ${retargeted.join(", ")}`);
            log(`context-resume result=skipped reason=already-resumed(${existingId}) agent=${workerId}`);
          } else {
            let logged = false;
            try {
              for (const l of linesFromEndSync(logPath(team))) {
                if (!l.includes('"blocker"')) continue;
                try {
                  const r = JSON.parse(l) as LogEntry;
                  if (r.type === "blocker" && r.agent === "plugin" && (r.refs ?? []).includes(workerId) && r.text === body) { logged = true; break; }
                } catch { /* skip malformed */ }
              }
            } catch (readErr: any) { if (readErr?.code !== "ENOENT") throw readErr; }
            if (!logged) appendLog(team, { agent: "plugin", lane, type: "blocker", text: body, refs: [workerId] }, { maxText: body.length });
          }
        } catch (err: any) {
          log(`context-resume-pending.json handover failed for ${workerId} (kept): ${err?.message ?? err}`);
          continue;
        }
        delete remaining[key];
        writeRemaining(`after logging ${workerId}`);
      }
    }

    (dispose as any).reconcileSpecialistTeams = () => (paseoApi ? trackSpecialistWork(reconcileAllOneChatSpecialists(paseoApi)) : Promise.resolve());
    (dispose as any).flushSpecialists = async () => {
      for (let i = 0; i < 10; i++) {
        if (logTail) await logTail.catch(() => {});
        if (specialistInflight.size) await Promise.allSettled([...specialistInflight]);
        if (!logTail && !specialistInflight.size) break;
      }
    };
    (dispose as any).setPaseo = (p: Paseo) => {
      bindPaseo(p);
      if (!handoverPending) {
        handoverPending = handOverLegacyPendingContextResumes(p)
          .catch((err) => log(`context-resume-pending.json handover failed: ${err?.message ?? err}`))
          .finally(() => { handoverPending = null; });
      }
      if (!specialistsReconciledOnBoot && deps.reconcileSpecialistsOnStart !== false) {
        specialistsReconciledOnBoot = true;
        void trackSpecialistWork(
          reconcileAllOneChatSpecialists(p).catch((err) => log(`startup specialist-team reconcile failed: ${err}`)),
        );
      }
      if (deps.startWatcher && deps.doneSweepOnStart !== false) {
        later(() => {
          if (lifetime.signal.aborted) return;
          lastSweepAt = Date.now();
          void sweepDoneWorkers().catch((err) => log(`startup worker sweep failed: ${err}`));
        }, deps.doneSweepBootDelayMs ?? 15_000);
      }
    };
    return dispose;
  };
}

// Function declaration (hoisted): Paseo eagerly copies exports before module-level vars initialise.
export default function vibesquad(server: PluginServerContext) {
  return createPlugin()(server);
}
