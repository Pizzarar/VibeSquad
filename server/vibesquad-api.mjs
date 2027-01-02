import { agentWakeFields, withWakeOrigins } from "./wake-origin.mjs";
import { verifiedReadOnlySpawnCaller, READ_ONLY_SPAWN_ERROR } from "./spawn-caller.mjs";
import { appendFileSync, copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { COORDINATOR_PROVIDERS } from "./coordinator-profiles.mjs";
import { isProfileDisabled } from "./provider-failover.mjs";
import { reviewCoverageWarnings } from "./review-eligibility.mjs";
import { PROVIDER_IDS, modeRow, providerModeKey, providerSwitchIds } from "./provider-registry.mjs";
import { handleStorybookAuthorRoute, handleStorybookMarksRoute, handleStorybookRoute, handleStorybookVaultRoute, STUDIO_ROUTE } from "./storybook/api.mjs";
import { loopLagStats } from "../runner/loop-lag.mjs";
import { fetchTesterTimeline, handleRunnerApi, sanitizeTesterInput, sendTesterInput, stampTesterText, testerTeamRecords } from "./runner-api.mjs";
import { appendTesterThreadLine, isOwnerPlaytestCard, isTesterCard, OWNER_PLAYTEST_SOURCE, readTesterThread, testerThreadLines } from "./tester-thread.mjs";
import { resolveVersionIdByCommit } from "./playtest-version-lookup.mjs";
import { fileRiffHit, sanitizeBucket, sanitizeBuildId, versionCommit } from "./riff-hit.mjs";
import { reopenCardHits } from "./preview-hits.mjs";
import { listTryOptions, startTryBuild, stopTryBuild } from "./try-builds.mjs";
import { TRY_FRAME_PREFIX, createTryFrameStore, isTryFrameAssetPath } from "./try-frame.mjs";
import { forceRestartRunner, unstick } from "./unstick.mjs";
import { linesFromEnd, tailLines } from "./log-tail.mjs";
import { handleSchedulesApi } from "./schedules.mjs";
import { sharedRunnerBackend, isRunnerId, listRunnerAgents, readRunnerCwd, readRunnerCwdSync } from "./backend/index.mjs";
import { readDiscovery, runnerHome } from "./backend/runner-client.mjs";
import { bootingHolder } from "../runner/lock.mjs";
import { lastAssistantText } from "./mcp/tools.mjs";
import { attestedVerdict, digestVerdictText, formatIsolatedReviewerDigest, isReviewerAgent, isTargetStamp, reviewTurnText, VERDICT_WRITER_CAPABILITY, verifyReviewerChainScope } from "./verdict.mjs";
import { drainedLogRefusal, isDrainedFeedback } from "./restart-coord.mjs";
import { abortRestartRequest, createRestartRequest, formatRequestStatus, readRestartRequest, syncRepoRoot } from "./restart-request.mjs";
import { isHubLane } from "./lane-pure.mjs";
import { loadRegistry, resolveTeam as resolveRegistryTeam } from "./registry-resolve.mjs";
import { handleTerminalsApi, isTerminalsPath } from "./terminals-api.mjs";
import { handleGitApi, isGitPath } from "./git-api.mjs";
import { handleProvidersApi, reconcilePoolSpend } from "./providers-catalog.mjs";
import { assertLegacyProfilesWritable, handleRolesApi, saveProviderBudget, saveProviderChain } from "./roles-api.mjs";
import { peekStale, readBuildStamp, refreshStale } from "./stale-runtime.mjs";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { validateNeedsYouSlot } from "./needs-you-fields.mjs";
import { findBuiltApk } from "./android-apk-paths.mjs";
import { fetchGithubAndroidRelease } from "./android-release.mjs";
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { redactErrorSecrets, redactHostPathTokens, redactHostPaths } from "./redact-host-paths.mjs";
import { isRelayRequest } from "./relay-tunnel.mjs";
import { inspectFirstRunStatus } from "./first-run.mjs";
import { prepareQuietHoursExemption } from "./quiet-hours.mjs";
import { withKeepBuildingTeam, foldersOf, patchTeamsRegistryAsync, readTeamsConfig, resolveTeamsFilePath, resolveTeamsRegistry, resolveTeamsWritePath, teamsRevision, validateFoldersBody, validateLeadTurnHandoff, validateTeamsBody, writeTeamsRegistry, writeTeamsRegistryAsync } from "./teams-file.mjs";
import { seedHubBriefs } from "./hub-seed.mjs";
import { createCrunchToggle } from "./crunch-toggle.mjs";
import { TIMELINE_PROMISES_PATH, isValidTeamId, listTimelinePromisesWithGitStatus } from "./timeline-promises.mjs";
import { resolveScope as resolveTimelineScope } from "./timeline-history.mjs";
import * as evidence from "./evidence.mjs";
import * as judgments from "./judgments.mjs";
import * as playable from "./playable-versions.mjs";
import * as mockRoutes from "./mock-artifacts-routes.mjs";
import * as wireframeRoutes from "./wireframe-store-routes.mjs";
import { createSeatDispatch } from "./mock-seat.mjs";
import { vsHome } from "./schedules.mjs";
import { readLeaveDigest } from "./leave-digest.mjs";
import * as scheduler from "./studio-scheduler.mjs";
import * as allocator from "./studio-allocator.mjs";
import * as waveLoop from "./wave-loop.mjs";
import {
  PreviewError,
  flipBackCommitment,
  proposeCommitmentForMaster,
  useCommitmentForMe,
  withPreviewLock,
} from "./branch-preview.mjs";
import {
  CommitmentError,
  addCommitment,
  adoptCommitment,
  answerCommitment,
  holdCommitment,
  listCommitments,
  markReady,
  releaseCommitment,
  reviseCommitment,
  setCommitment,
  splitCommitment,
  supersedeCommitment,
  transitionCommitment,
} from "./commitments.mjs";
import { buildReturnDigest } from "./return-digest.mjs";
import { isServerSideFsError, withFileLock } from "./file-lock.mjs";
import { briefRootFor, primaryProjectsDir, projectWorkingDir, resolveProjectPath } from "./brief-path.mjs";
import { contentRevision, createWindowLimiter, defangPromptFences } from "./write-guards.mjs";
import { createScratchDownloadRoute, SCRATCH_DOWNLOAD_PATH, SCRATCH_ROOT_PATH } from "./scratch-download.mjs";
import { ADE_GATED_READ_PATHS, isUnsafeRoot, handleFileList, handleFsList, handleFsMutation, handleFsWatch, handleFsRead, handleFsResolve, handleSearch } from "./file-search.mjs";
import { handleBlueprintApi } from "./blueprint/api.mjs";
import { handleDarkroomAssets, handleDarkroomMutation } from "./darkroom-assets.mjs";
import { handleDarkroomEdit } from "./darkroom-edit.mjs";
import { handleDarkroomUsage } from "./darkroom-usage.mjs";
import { handleDarkroomApply } from "./darkroom-apply.mjs";
import { handleDarkroomTrash } from "./darkroom-trash.mjs";
import { handleSecretInputRequest } from "./secret-input.mjs";
import {
  LEGACY_NEEDS_LABEL,
  LEGACY_USER_TYPE,
  clearConfigWarning,
  getConfigWarnings,
  loadUserSettings,
  parseJsonWithBom,
  readJsonFileWithBom,
  saveRemoteAccess,
  saveUserSettings,
  stripBom,
} from "./user-settings.mjs";
import { getHostId } from "./host-id.mjs";
import { diffSinceRead, markDocRead, readDocWatermark, validateDocTarget } from "./doc-reads.mjs";
import { readLessons } from "./lessons.mjs";
import { readLaneSpec } from "./lane-spec.mjs";
import {
  OWNER_ONLY_DISSENT_STATUSES, OWNER_ONLY_PROPOSAL_STATUSES, readLaneProposals, findProposals,
  applyToProposal, authorizeProposalBuild, revokeProposalBuild, landProposal, unlandProposal, proposalBuildAuthState, summarizeLaneProposalStage, laneHasAuthorizedPromise,
  PROPOSAL_ID_RE, assertAuthorizedPromise, recordProposalChoice, setProposalPromise,
  upsertAssumption, upsertComparison, upsertDissent, upsertProposal,
} from "./proposals.mjs";
import {
  readPreferences, resolveEffectivePreferences, setPreference, promotePreferenceToStudio, recordPreferenceFeedback,
} from "./preferences.mjs";
import { addSlotPredecessor, claimDecision, collectOpenDecisions, DECISION_ID_RE, DECISION_REF_PREFIX, handleDecisionsAnswer, handleDecisionsList, LOG_CLOSE_NOT_OPEN, logItemId, recordDecisionSupersession, resolveLogClose, validateDuplicateOf } from "./decisions.mjs";
import { NEEDS_YOU_NO_CARD_NOTICE, needsYouWarnings } from "./needs-you-fields.mjs";
import { handlePushAct, handlePushPending } from "./push-actions.mjs";
import { nativePushEnabled } from "./push-flag.mjs";
import { prepareOwnerAction, validateOwnerActionApproval } from "./owner-actions.mjs";
import { handleConference } from "./conference-room.mjs";
import { collectSupersededDecisions, resolveSupersededTarget } from "./decisions.mjs";
import { CONFERENCE_IMAGE_MAX_BYTES } from "./conference-attachments.mjs";
import { readRawBody, refuseBody } from "./request-body.mjs";
import { handleCouncilAsk, handleCouncilAsks, handleCouncilSeats, warmGuestSeats } from "./council-ask.mjs";
import { handleRemoteGui } from "./remote-gui-approvals.mjs";
import { authenticate, playtestCaller, callerFromRequest, callerOf, getAuthStatus, handleCaCrt, handleDevices, handleLocalLogin, handleLocalLoginNonce, handleLocalProof, extractDeviceToken, handleEnter, handlePairApprove, handlePairPending, handlePairRedeem, handlePairStart, handlePairStatus, handleRevoke, hasAgentHeaders, hasDistIndex, hasLocalTokenHeader, isIpListening, isLanDisabled, isLocal, isLocalBrowserSafe, isLocalOwner, isOwnerDevice, isServedCaCurrent, isTlsRefused, lanCertCoverage, meshnetCertCoverage, netConfig, OWNER_PLAYTEST_ROLE, originRefusal, ownerProof, READ_ONLY_ERROR, resolveNonAgentCaller, sendCrossSiteRefused, setRelayStatusProvider, useReadOnlyAuth } from "./auth.mjs";
import {
  appendVsLogEntry,
  authorizeBuddyRestartRequest,
  createAgentClient,
  findExistingLaneBrainstorm,
  laneWorkingDir,
  performBrainstormRestart,
  readBrainstormSummary,
  resetBrainstormRestartState,
  writeBrainstormSummary,
} from "./brainstorm.mjs";
import {
  addInboxCards,
  addInboxCardsAsync,
  attachInboxMedia,
  INBOX_MEDIA_MAX_BYTES,
  getInboxPath,
  listInboxCards,
  loadTeamsForInbox,
  pickBugIntakeAgent,
  readInboxCards,
  resolveBugLaneId,
  sendInboxCard,
  sortIdeaCard,
  assertInboxTriageCaller,
  assertInboxTriageRole,
  triageCardIds,
  triageInboxCards,
  triageInboxCardsAsync,
  writeInboxCards,
  pickLiveAgent,
} from "./inbox.mjs";
import { handleInboxMove } from "./inbox-move.mjs";
import {
  broadcastWebPush,
  buildVapidHeaders,
  decryptWebPushPayload,
  encryptWebPushPayload,
  evaluateAgentTransition,
  getOrCreateVapidKeys,
  getPushSubsPath,
  getVapidPath,
  readPushSubscriptions,
  removePushSubscription,
  restartPushWatcher,
  savePushSubscription,
  sendTestPush,
  sendWebPushToSubscription,
  startPushWatcher,
  stopPushWatcher,
  toBase64Url,
  fromBase64Url,
  writePushSubscriptions,
} from "./push.mjs";
import { clearNativePushEndpoint, getNativePushConfig, setNativePushEndpoint } from "./push-native.mjs";
import { removeTeamWorktrees, resolveManagedWorktreeRoot } from "./team-worktrees.mjs";
import { extractManagedWorktreeRepoName, findLaneInRegistry, hubLeadSeat, isLiveOverlordWinner, isRemovedLane, loadTeamsRegistry } from "./identity.mjs";
import {
  DEFAULT_PACK_PROFILES,
  DEFAULT_PROFILES,
  LEGACY_PROFILE_ALIASES,
  SHARED_NOTE_PREFIX,
  buildDefaultPackNotesMap,
  deriveRole,
  detectNoteWarnings,
  diffProfiles,
  findProfile,
  getPaseoConfigPath,
  getProfilesPath,
  importPaseoProfiles,
  loadProfiles,
  normalizeProfile,
  providerModesView,
  readDisabledProviders,
  readProviderModes,
  readPaseoConfig,
  saveProfiles,
  seedDefaultPack,
  syncProfilesToPaseo,
  toPaseoProfileShape,
  toPaseoSpawnConfig,
  writeDisabledProviders,
  writeProviderModes,
} from "./profiles.mjs";
import {
  LEAD_AUTO_HANDOFF_DEFAULT,
  LEAD_FLAG_DEFAULT,
  LEAD_HARD_CAP_DEFAULT,
  SOFT_FLAG_REASON,
  TAKEOVER_CONFIRM_INSTRUCTION,
  WRITE_HANDOFF_PROMPT,
  buildSuccessorPrompt,
  createLeadHandoffCoordinator,
  findOpenWorkersForLead,
  AGENT_HANDOFF_TRIGGERS,
  getHandoffPacketPath,
  leadUsedTokens,
  listDaemonAgents,
  loadLeadThresholds,
  parseLeadOrd,
  performLeadHandoffHttp,
  readLaneLogEntries,
  resolveLeadProfile,
  resolveTeamAndLane,
  synthesizeHandoffPacket,
} from "./lead-handoff.mjs";

export {
  appendVsLogEntry,
  authorizeBuddyRestartRequest,
  createAgentClient,
  findExistingLaneBrainstorm,
  performBrainstormRestart,
  readBrainstormSummary,
  resetBrainstormRestartState,
  writeBrainstormSummary,
  addInboxCards,
  getInboxPath,
  listInboxCards,
  readInboxCards,
  sendInboxCard,
  sortIdeaCard,
  triageInboxCards,
  writeInboxCards,
  broadcastWebPush,
  buildVapidHeaders,
  decryptWebPushPayload,
  encryptWebPushPayload,
  evaluateAgentTransition,
  getOrCreateVapidKeys,
  getPushSubsPath,
  getVapidPath,
  readPushSubscriptions,
  removePushSubscription,
  restartPushWatcher,
  savePushSubscription,
  sendTestPush,
  sendWebPushToSubscription,
  startPushWatcher,
  stopPushWatcher,
  toBase64Url,
  fromBase64Url,
  writePushSubscriptions,
  DEFAULT_PACK_PROFILES,
  DEFAULT_PROFILES,
  LEGACY_PROFILE_ALIASES,
  SHARED_NOTE_PREFIX,
  buildDefaultPackNotesMap,
  deriveRole,
  detectNoteWarnings,
  diffProfiles,
  findProfile,
  getPaseoConfigPath,
  getProfilesPath,
  importPaseoProfiles,
  loadProfiles,
  normalizeProfile,
  readPaseoConfig,
  saveProfiles,
  seedDefaultPack,
  syncProfilesToPaseo,
  toPaseoProfileShape,
  toPaseoSpawnConfig,
  LEAD_AUTO_HANDOFF_DEFAULT,
  LEAD_FLAG_DEFAULT,
  LEAD_HARD_CAP_DEFAULT,
  SOFT_FLAG_REASON,
  TAKEOVER_CONFIRM_INSTRUCTION,
  WRITE_HANDOFF_PROMPT,
  buildSuccessorPrompt,
  createLeadHandoffCoordinator,
  findOpenWorkersForLead,
  AGENT_HANDOFF_TRIGGERS,
  getHandoffPacketPath,
  leadUsedTokens,
  listDaemonAgents,
  loadLeadThresholds,
  parseLeadOrd,
  performLeadHandoffHttp,
  readLaneLogEntries,
  resolveLeadProfile,
  resolveTeamAndLane,
  synthesizeHandoffPacket,
};

const REPO_ROOT = resolve(import.meta.dirname, "..");

const TEAM_ID = /^[A-Za-z0-9_-]+$/;
const teamDir = (team) => join(process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad"), "teams", team);
const LOG_TYPES = new Set(["done", "decision", "blocker", "needs-you", "handoff", "you", "metric", LEGACY_NEEDS_LABEL, LEGACY_USER_TYPE]);
const UI_LOG_TYPES = new Set(["you", "needs-you", "handoff", "metric", "decision", LEGACY_USER_TYPE, LEGACY_NEEDS_LABEL]);

const MAX_BODY_BYTES = 1024 * 1024;
const CONFERENCE_ATTACHMENT_RE = /^\/__vibesquad\/conference\/rooms\/[\w-]+\/attachments$/; // idea-2700: raw image upload, own cap
const RUNNER_INPUT_RE = /^\/__vibesquad\/runner\/agents\/[^/]+\/input$/;
const MAX_RUNNER_INPUT_BYTES = 24 * 1024 * 1024; // composer image attachments (base64) ride this one route
const AGENT_ID_STRICT = /^[A-Za-z0-9_-]{1,64}$/;
// Test/DI hooks and server-derived values that must never be taken from an HTTP body. `cwd` and `labels`
// are derived from the lane or the daemon's own agent record; the timing knobs would skip cooldowns.
export const INTERNAL_BODY_KEYS = [
  "baseHome", "readCompactOutcome", "agentsForTest", "profilesPath", "agentClient", "clientFactory", "oldAgent", "oldLead", "execSpawn", "teamsFilePath",
  "skipBackend", "agents", "cwd", "labels", "title", "forceNew", "cooldownMs", "emptyRetryMs", "backstopDelayMs",
  "sharedSlots",
];

export function sanitizeBody(body) {
  const out = { ...(body && typeof body === "object" ? body : {}) };
  for (const k of INTERNAL_BODY_KEYS) delete out[k];
  return out;
}

/** readBody + sanitizeBody: what every write handler that hands its body to a helper must use. */
const readCleanBody = async (req) => sanitizeBody(await readBody(req));

// Agent archives reachable over HTTP (brainstorm-restart) share one budget, so a
// loop over agent ids can't retire every Buddy at once.
export const ARCHIVE_BUDGET_PER_MIN = 10;
export const archiveBudget = createWindowLimiter({ max: ARCHIVE_BUDGET_PER_MIN });
const overArchiveBudget = (res) => {
  if (archiveBudget.take()) return false;
  sendJson(res, 429, { ok: false, error: `too many agent restarts/archives: ${ARCHIVE_BUDGET_PER_MIN} per minute` });
  return true;
};

// Agent spawns reachable over HTTP (brainstorm-restart start + restart) get their own budget, so a remote
// loop can't flood the host with Buddies even within the proxy's per-endpoint limit.
export const SPAWN_BUDGET_PER_MIN = 10;
export const spawnBudget = createWindowLimiter({ max: SPAWN_BUDGET_PER_MIN });
const overSpawnBudget = (res) => {
  if (spawnBudget.take()) return false;
  sendJson(res, 429, { ok: false, error: `too many agent spawns: ${SPAWN_BUDGET_PER_MIN} per minute` });
  return true;
};

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((ok, fail) => {
    let body = "";
    const decoder = new StringDecoder("utf8");
    let size = 0;
    let done = false;
    req.on("data", (c) => {
      if (done) return;
      size += Buffer.byteLength(c);
      if (size > limit) {
        done = true;
        fail(Object.assign(new Error("payload too large"), { status: 413 }));
        return;
      }
      body += typeof c === "string" ? c : decoder.write(c);
    });
    req.on("end", () => {
      if (done) return;
      try {
        body += decoder.end();
        ok(parseJsonWithBom(body || "{}"));
      } catch (e) {
        fail(e);
      }
    });
    req.on("error", fail);
  });
}

function sendJson(res, code, data) {
  res.statusCode = code;
  res.setHeader("content-type", "application/json");
  res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
  res.end(JSON.stringify(data));
}

let exposure = { lanEnabled: false, exposedIps: [], toggleHandler: null };
export function setExposure(lanEnabled, exposedIps, toggleHandler = exposure.toggleHandler) {
  exposure = {
    lanEnabled: Boolean(lanEnabled),
    exposedIps: lanEnabled ? [...(exposedIps ?? [])] : [],
    toggleHandler: typeof toggleHandler === "function" ? toggleHandler : exposure.toggleHandler,
  };
}

// Trusted = may read. Owner = may also change things: a paired device, or a loopback caller with the local token.
// X1c: a request that names an agent (x-vs-agent-id) is never the owner, whatever else it carries (auth.mjs ownerProof).
// E6a: a paired device is trusted only as an owner device or a bug-tester; a bug-tester is then held to TESTER_ROUTE_ALLOWLIST
// by gated() (never the read-only all-GET view), and a record with any other role is not trusted at all (fail closed).
// PTO v1.1: an owner-playtest device is trusted only so gated() can hold it to PLAYTEST_ROUTE_ALLOWLIST (playtestGated).
const isTrusted = (req) => isLocalBrowserSafe(req) || trustedDevice(authenticate(req));
// PTO R1 L1: an owner-playtest record is trusted only with an id (an id-less one is still caught by the playtest gate first).
const trustedDevice = (dev) => isOwnerDevice(dev) || dev?.role === "bug-tester" || (dev?.role === OWNER_PLAYTEST_ROLE && Boolean(dev.id));
const isOwner = (req) => ownerProof(req);
/** E6a: the bug-tester device record behind `req` (header token, cookie or relay channel), or null. Owner proof wins. */
const testerDeviceOf = (req) => {
  if (isOwner(req)) return null;
  const dev = authenticate(req);
  return dev?.role === "bug-tester" ? dev : null;
};
/**
 * PTO v1.1: the owner-playtest device record behind `req` (header token, cookie or relay channel), or null. Only the local
 * owner (loopback + local token, no agent headers) wins over it. Agent headers never hide it (PTO R1 M1): an unverified
 * x-vs-agent-id must not turn a playtest credential into an "unknown" caller. Same answer as `isOwner ? null : ...`, one
 * authenticate() pass (an owner-playtest record is never an owner device).
 */
const playtestDeviceOf = (req) => {
  if (!hasAgentHeaders(req) && isLocalOwner(req)) return null;
  const dev = authenticate(req);
  return dev?.role === OWNER_PLAYTEST_ROLE ? dev : null;
};
const localAccess = (req) => (isOwner(req) ? "owner" : testerDeviceOf(req) ? "bug-tester" : playtestDeviceOf(req) ? OWNER_PLAYTEST_ROLE : "read-only");
/** E6a: { role, allowedTeams, deviceName } for /health and /auth/status (role null for a non-device read-only caller). */
function deviceFields(req) {
  const tester = testerDeviceOf(req);
  if (tester) return { role: "bug-tester", allowedTeams: testerAllowedTeams(tester), deviceName: String(tester.name ?? "") };
  const playtest = playtestDeviceOf(req);
  if (playtest) return { role: OWNER_PLAYTEST_ROLE, allowedTeams: null, deviceName: String(playtest.name ?? "") };
  if (!isOwner(req)) return { role: null, allowedTeams: null, deviceName: null };
  const dev = authenticate(req);
  return { role: "owner", allowedTeams: null, deviceName: dev ? String(dev.name ?? "") : null };
}
const TEAM_ID_OK = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const testerAllowedTeams = (dev) => (Array.isArray(dev?.allowedTeams) ? dev.allowedTeams : []).map((t) => String(t ?? "").trim().toLowerCase()).filter((t) => TEAM_ID_OK.test(t));

// ---- X1c: what a verified agent may write (docs/PLAN_X1_IDENTITY.md "Server middleware is default-deny") ----
// Every non-GET/HEAD and every gated read needs the owner, except these routes for a verified agent; each handler then
// re-checks the agent's role for what it asks (attribution on the logs, lane roles on the brief/handoff/triage routes, the
// runner's own scope rules on the forwarded runner calls). Everything else is owner-only by construction: no list to maintain.
const EVIDENCE_PATH = "/__vibesquad/evidence";
const JUDGMENTS_PATH = "/__vibesquad/judgments";
const VERSIONS_PATH = "/__vibesquad/versions";
const VERSION_REF_PATH = /^\/__vibesquad\/versions\/([^/]+)\/(protect|unprotect)$/;
const PROVIDER_SWITCH_PATHS = [
  "/__vibesquad/providers/disabled",
  "/__vibesquad/providers/modes",
  "/__vibesquad/providers/chain",
  "/__vibesquad/providers/budget",
];
export const AGENT_WRITE_ALLOWLIST = Object.freeze([
  EVIDENCE_PATH, // shared evidence only, checked after reading the body
  EVIDENCE_PATH + "/prune", // preview only
  VERSIONS_PATH,
  VERSIONS_PATH + "/prune", // preview only, checked after reading the body
  VERSION_REF_PATH,
  ...PROVIDER_SWITCH_PATHS,
  "/__vibesquad/log",
  "/__vibesquad/vs-log",
  "/__vibesquad/inbox",
  "/__vibesquad/inbox/triage",
  "/__vibesquad/inbox/reply",
  "/__vibesquad/inbox/move",
  "/__vibesquad/handoff",
  "/__vibesquad/lead-handoff",
  "/__vibesquad/lead-handoff/confirm",
  "/__vibesquad/brainstorm-restart",
  "/__vibesquad/brainstorm-summary",
  "/__vibesquad/proposals",
  "/__vibesquad/runner/spawn",
  /^\/__vibesquad\/runner\/agents\/[^/]+\/(input|cancel|meta|archive|unarchive|resume)$/,
  /^\/api\/storybook\/[A-Za-z0-9._-]{1,64}\/suggestions\/?$/,
  // idea-1395 B4: a verified agent asks for / polls / consumes / cancels its own `vs remote --gui` card. Never an answer:
  // only the owner's Decision Desk answer (decisions/answer, not in this list) approves it.
  /^\/__vibesquad\/remote-gui\/(request|poll|consume|cancel)$/,
  // One Chat K2: coordinator/lead commitment ledger writes (handler enforces owner or lane lead/brainstorm/overlord).
  "/api/commitments",
  "/api/commitments/try",
]);
// ---- E6a: what a bug-tester device may reach (deny-by-default; docs/PLAN_E6_TESTER_ROLES.md) ----
// A tester is never the owner and never gets the read-only all-GET view: only these method + path pairs, on a canonical
// path, reach a handler, and every handler re-scopes to the caller's allowedTeams (runner-api.mjs handleTesterRunnerApi,
// handleTester* below). Anything else is 403 before routing.
const TESTER_RUNNER_AGENT_RE = /^\/__vibesquad\/runner\/agents\/rn-[A-Za-z0-9_-]{1,64}(\/timeline)?$/;
const TESTER_RUNNER_INPUT_RE = /^\/__vibesquad\/runner\/agents\/rn-[A-Za-z0-9_-]{1,64}\/input$/;
export const TESTER_ROUTE_ALLOWLIST = Object.freeze([
  Object.freeze({ methods: Object.freeze(["GET", "HEAD"]), path: "/api/auth/status" }),
  Object.freeze({ methods: Object.freeze(["GET", "HEAD"]), path: "/__vibesquad/auth/status" }),
  Object.freeze({ methods: Object.freeze(["GET"]), path: "/api/teams" }),
  Object.freeze({ methods: Object.freeze(["GET"]), path: "/__vibesquad/teams" }),
  Object.freeze({ methods: Object.freeze(["GET"]), path: "/__vibesquad/runner/status" }),
  Object.freeze({ methods: Object.freeze(["GET"]), path: "/__vibesquad/runner/events" }),
  Object.freeze({ methods: Object.freeze(["GET"]), path: "/__vibesquad/runner/agents" }),
  Object.freeze({ methods: Object.freeze(["GET"]), path: TESTER_RUNNER_AGENT_RE }),
  Object.freeze({ methods: Object.freeze(["POST"]), path: TESTER_RUNNER_INPUT_RE }),
  Object.freeze({ methods: Object.freeze(["POST"]), path: "/__vibesquad/tester/report" }),
  Object.freeze({ methods: Object.freeze(["GET", "POST"]), path: "/__vibesquad/tester/thread" }),
  Object.freeze({ methods: Object.freeze(["GET", "POST"]), path: "/__vibesquad/inbox" }),
  Object.freeze({ methods: Object.freeze(["POST"]), path: "/__vibesquad/inbox/attachment" }),
  Object.freeze({ methods: Object.freeze(["POST"]), path: "/__vibesquad/inbox/send" }),
]);
// ---- PTO v1.1: what an owner-playtest device (the Godot playtest addon) may reach (deny-by-default) ----
// docs/lanes/playtest-overlay/PLAN_V1_1_ROLE.md. Never the owner, never the read-only all-GET view, never a static file:
// only these method + path pairs, on a canonical path, reach a handler. Report/thread and judgment creation then still need a header token
// (ownerPlaytestPrincipal: no cookie, no relay, no agent headers). Anything else is 403 before routing.
export const PLAYTEST_ROUTE_ALLOWLIST = Object.freeze([
  Object.freeze({ methods: Object.freeze(["GET", "HEAD"]), path: "/api/auth/status" }),
  Object.freeze({ methods: Object.freeze(["GET", "HEAD"]), path: "/__vibesquad/auth/status" }),
  Object.freeze({ methods: Object.freeze(["POST"]), path: "/__vibesquad/tester/report" }),
  Object.freeze({ methods: Object.freeze(["GET", "POST"]), path: "/__vibesquad/tester/thread" }),
  Object.freeze({ methods: Object.freeze(["POST"]), path: "/__vibesquad/judgments" }),
]);
export const playtestRouteAllowed = (method, path) =>
  PLAYTEST_ROUTE_ALLOWLIST.some((r) => r.methods.includes(String(method ?? "").toUpperCase()) && r.path === path);
export const testerRouteAllowed = (method, path) =>
  TESTER_ROUTE_ALLOWLIST.some((r) => r.methods.includes(String(method ?? "").toUpperCase()) && (r.path instanceof RegExp ? r.path.test(path) : r.path === path));
/** A path a tester route may be matched against: plain ASCII segments, no dot segments, encoding, doubled or back slashes, NUL. */
export const isCanonicalTesterPath = (path) =>
  typeof path === "string" &&
  /^\/[A-Za-z0-9\/_.-]*$/.test(path) &&
  !path.includes("//") &&
  !path.split("/").some((seg) => seg === "." || seg === "..") &&
  !/[%\\\u0000]/.test(path);

/** A path shape no tester route ever has: doubled or back slashes, %-encoding, NUL or a dot segment. */
const isSuspectPath = (path) => typeof path === "string" && (path.includes("//") || /[%\\\u0000]/.test(path) || path.split("/").some((seg) => seg === "." || seg === ".."));

export const agentWriteAllowed = (path) => AGENT_WRITE_ALLOWLIST.some((r) => (r instanceof RegExp ? r.test(path) : r === path));

const forbidden = (why) => Object.assign(new Error(why), { status: 403 });
const PLAYTEST_FORBIDDEN = "forbidden: owner-playtest device can only file playtest reports, use the reply thread and submit judgments";
const sameId = (a, b) => String(a ?? "").trim().toLowerCase() === String(b ?? "").trim().toLowerCase();
/** The verified agent caller of a request, or null for the owner (handlers treat null as today's owner path). */
const agentCaller = (req) => { const c = callerOf(req); return c?.kind === "agent" ? c : null; };

/**
 * X1c log attribution for a verified agent (`/log`, `/vs-log`; X1b routes the MCP `report` tool and `vs log` here):
 * `you` is the owner's. A lead/Buddy keeps today's types; `agent` is always the verified id. A plain worker logs only
 * `metric`, and `done`/`blocker` with refs forced to itself (noteWorkerDone then only ever closes the author); it never refs
 * another agent. A digest worker logs `done`/`metric` only, refs forced to the worker it digests (`digestFor`).
 */
export function agentLogFields(caller, { type, refs, closes }) {
  const list = Array.isArray(refs) ? refs.map(String) : [];
  if (type === "you" || type === LEGACY_USER_TYPE) throw forbidden(`log type "${type}" is the owner's; an agent cannot write it`);
  if (caller.role === "lead" || caller.role === "brainstorm") {
    return { agent: caller.id, type, refs: list };
  }
  if (caller.digest) {
    if (type !== "done" && type !== "metric") throw forbidden(`a digest worker may only log done or metric, not ${type}`);
    return { agent: caller.id, type, refs: [String(caller.digestFor)] };
  }
  if (type === "done" || type === "blocker") return { agent: caller.id, type, refs: [caller.id] };
  if (type === "metric") return { agent: caller.id, type, refs: list.filter((r) => !isRunnerId(r) || r === caller.id) };
  // idea-629: a schedule-spawned worker has no lead to relay to, so it may raise needs-you itself. `caller.schedule` is the
  // runner's verified record (protected `schedule` label, runner/runner.mjs scheduleOf), never the body or env. Attributed
  // to the worker; refs keep itself first plus non-agent refs (files, plans), never another agent.
  if (type === "needs-you" && caller.schedule) return { agent: caller.id, type, refs: [caller.id, ...list.filter((r) => !isRunnerId(r) && r !== caller.id)] };
  // G2: the same schedule-spawned worker may close its own needs-you (`vs log decision "<why>" --closes`); refs = itself.
  if (type === "decision" && caller.schedule && closes != null && closes !== "") return { agent: caller.id, type, refs: [caller.id] };
  throw forbidden(`a worker may only log done, blocker or metric, not ${type}; put it in your final message for your lead`);
}

/**
 * idea-2992 M1: stamp `reviewOverrideAuthority` at log write time using the exact same unique
 * live-winner Overlord check (`isLiveOverlordWinner` / `resolveLeadWinner`) enforced at redemption.
 * Pending handoff successors and leads in a roster conflict do not receive the stamp; roster lookup
 * failures fail closed.
 */
export async function resolveReviewOverrideAuthority(caller, req, { type, teamId, backend, teams, rootDir } = {}) {
  if (type !== "decision") return undefined;
  if (!caller) return callerOf(req)?.kind === "owner" ? "owner" : undefined;
  if (caller.role !== "lead" || caller.overlord !== true) return undefined;
  let agents;
  try {
    agents = await (backend ?? sharedRunnerBackend()).listAgents();
  } catch {
    return undefined;
  }
  const teamList = teams ?? loadTeamsRegistry(rootDir);
  return isLiveOverlordWinner(agents, teamList, String(teamId ?? caller.team ?? ""), caller.id) ? "overlord" : undefined;
}

/**
 * idea-476 (2): an agent's 'drained restart' (vs log restart-feedback, the MCP report tool) is refused with 409 while the
 * runner still holds background work in its lane (restart-coord drainedLogRefusal names each holder and pid), so a lead's
 * drain means drained. The held list and the roster come from the runner; either unreadable refuses too (fail closed:
 * nothing is recorded as drained on a guess). Any other entry, and the owner's shell, pass untouched.
 */
export async function drainedFeedbackGate(caller, type, text, backend, teams = null) {
  if (!caller || type !== "metric" || !isDrainedFeedback(text)) return;
  const b = backend ?? sharedRunnerBackend();
  let held = null;
  let agents = null;
  try {
    const h = await b.rc.request("GET", "/health", undefined, { restartWait: false });
    held = Array.isArray(h?.heldAgents) ? { ids: h.heldAgents, work: h.heldWork && typeof h.heldWork === "object" ? h.heldWork : {} } : null;
  } catch (e) { console.warn(`[vibesquad] drained gate: runner /health failed: ${e?.message ?? e}`); }
  if (held?.ids?.length) {
    // idea-475 R2: archived records too, so an archived holder's shell reads as a gone owner (ownerGone), not a live blocker.
    // Fetch unarchived first + only the missing held IDs to avoid pulling the entire archived roster on every drain check.
    try {
      if (typeof b.fetchAgent === "function") {
        const live = await b.listAgents();
        const have = new Set(live.map((a) => a?.id));
        const missing = held.ids.filter((id) => !have.has(id));
        if (missing.length) {
          const extra = await Promise.all(missing.map((id) => b.fetchAgent(id).then((r) => r?.agent ?? r ?? null)));
          agents = [...live, ...extra.filter(Boolean)];
        } else {
          agents = live;
        }
      } else {
        agents = await b.listAgents({ filter: { includeArchived: true } });
      }
    } catch (e) { console.warn(`[vibesquad] drained gate: agent list failed: ${e?.message ?? e}`); }
  }
  const why = drainedLogRefusal(caller.id, { held, agents, teams: teams ?? loadTeamsRegistry(), callerTeam: caller.team ?? null, callerLane: caller.lane ?? null });
  if (why) throw Object.assign(new Error(why), { status: 409 });
}

/**
 * idea-175: a digest's `done` entry starts with the digested worker's own verdict line (`PASS|FAIL H/M/L <hash>`), copied
 * byte-for-byte here in code, never the model's paraphrase; a disagreeing digest word is marked VERDICT-MISMATCH, and a
 * reviewer with no verdict line logs NO-VERDICT. Any other entry is unchanged. An unreadable worker report is marked UNVERIFIED.
 */
export async function verbatimDigestText(caller, type, text, backend) {
  return (await digestLogRecord(caller, type, text, backend)).text;
}

/** Safe structured cause for UNVERIFIED digest failures (no raw message text, no colon inside parens). */
function unreadableCause(err) {
  if (typeof err?.status === "number") return err.status === 0 ? "runner not running" : `runner HTTP ${err.status}`;
  if (typeof err?.code === "string" && /^[A-Z0-9_]{2,32}$/.test(err.code)) return err.code;
  if (err?.name === "RunnerDownError") return "runner down";
  if (err?.name && err.name !== "Error" && /^[A-Za-z][A-Za-z0-9_]{1,32}$/.test(err.name)) return err.name;
  return "";
}

/**
 * idea-883: verbatimDigestText's text plus the server-attested `verdict` with review evidence a digest's `done` entry
 * stores when the digested worker is a reviewer with a verdict line (attestedVerdict). The merge/push verdict gate trusts only
 * that field; it is set here, never read from a request body, so a non-reviewer's report(done) cannot produce one.
 */
export async function digestLogRecord(caller, type, text, backend) {
  if (!caller?.digest || type !== "done" || !caller.digestFor) return { text, verdict: null };
  const id = String(caller.digestFor);
  try {
    const b = backend ?? sharedRunnerBackend();
    // A review needs the entire turn, even when the 400-row tail already contains a PASS.
    const [rec, tail] = await Promise.all([b.fetchAgent(id), b.fetchAgentTimeline(id, { direction: "tail", limit: 400 })]);
    const worker = rec?.agent ?? rec;
    const reviewer = isReviewerAgent(worker);
    const read = (page) => reviewer ? reviewTurnText(page) : lastAssistantText(page, Infinity);
    let workerText = read(tail);
    if (tail?.hasOlder && (reviewer ? workerText === null : !workerText)) {
      workerText = read(await b.fetchAgentTimeline(id, { direction: "tail" })) ?? "";
    }
    const profile = String(worker?.labels?.profile ?? worker?.profile ?? "").trim() || null;
    // R2 (PLAN_PER_ROLES_LADDER_1125): the stamp names the model that actually reviewed (`reviewer=Review · gemini-4-pro`), so a
    // role-name reviewer is not ambiguous; it sits after the verdict prefix (the gate parser never reads it). The attested
    // verdict below keeps the bare profile. The agent's live model wins (a mid-run model switch reviews on the new one); the
    // spawn-time `vs.model` label is only the fallback for a record that carries no model.
    const actualModel = [worker?.model, worker?.labels?.["vs.model"], worker?.labels?.model].map((v) => String(v ?? "").trim()).find(Boolean) ?? "";
    const stamp = profile && actualModel ? `${profile} · ${actualModel}` : profile;
    const chainScope = reviewer
      ? await verifyReviewerChainScope({
          id: worker?.id ?? id,
          agent: worker,
          loadAgent: async (ancId) => {
            const r = await (b.fetchAgent ?? b.getAgent).call(b, ancId);
            return r?.agent ?? r;
          },
        })
      : { ok: true, reason: "ordinary" };
    const verdict = attestedVerdict({ worker: { ...worker, id: worker?.id ?? id }, workerText, chainScope });
    const out = digestVerdictText({ workerText, digestText: text, reviewer, profile: stamp }).text;
    const isolatedText = reviewer ? formatIsolatedReviewerDigest(verdict ? out : text, { agent: worker, chainScope }) : null;
    if (isolatedText) {
      return { text: isolatedText, verdict, isolated: !verdict };
    }
    return { text: out, verdict };
  } catch (err) {
    const why = unreadableCause(err);
    return { text: `UNVERIFIED (worker report unreadable${why ? ` - ${why}` : ""}): ${text}`, verdict: null };
  }
}

/**
 * X1c lane role check: the agent must be one of `roles` on exactly (team, lane), or the Squad's Overlord for any lane of its
 * Squad. The lane is resolved through the registry (id / alias / name / code) so an alias cannot name another Squad's lane.
 */
function assertAgentOnLane(caller, { teamId, lane }, rootDir, roles, what) {
  const teams = loadTeamsRegistry(rootDir);
  const hit = findLaneInRegistry(String(lane ?? ""), teams, String(teamId ?? "")) ?? null;
  const wantTeam = hit ? hit.team.id : String(teamId ?? "");
  const wantLane = hit ? hit.lane.id : String(lane ?? "");
  if (!wantTeam || !sameId(caller.team, wantTeam)) throw forbidden(`${what}: ${caller.id} is not in Squad "${wantTeam || teamId || "?"}"`);
  if (caller.overlord) return "overlord";
  if (!roles.includes(caller.role) || !sameId(caller.lane, wantLane)) {
    throw forbidden(`${what}: only the ${roles.join("/")} of lane "${wantLane}" (or the Squad's Overlord, or the owner) may do this; ${caller.id} is the ${caller.role ?? "worker"} of "${caller.lane ?? "?"}"`);
  }
  return "lane";
}

/**
 * idea-176: an agent's /log, /vs-log and /inbox write is bound to its own Squad (caller.team). The body's team, when given,
 * must be that Squad (any case); a missing one becomes the caller's. No grant widens this: the Overlord's one cross-Squad
 * grant is runner input to another Squad's live lead (runner/runner.mjs crossSquadInput), never a log or inbox write here.
 * The owner (caller null: app, phone, owner shell) keeps the body's team. Returns the team to write, or `bodyTeam` as given.
 */
function bindAgentTeam(caller, bodyTeam, what) {
  if (!caller) return bodyTeam;
  const own = String(caller.team ?? "").trim();
  if (!own) throw forbidden(`${what}: ${caller.id} has no Squad; an agent writes only its own Squad's ${what}`);
  const want = String(bodyTeam ?? "").trim();
  if (want && !sameId(want, own)) throw forbidden(`${what}: ${caller.id} is in Squad "${own}", not "${want}"; an agent writes only its own Squad's ${what}`);
  return own;
}
// A worker report may wake the destination lead. Only coordinators and owners choose that lane.
function logLane(caller, requested, type) {
  if (!caller) return requested;
  if (verifiedReadOnlySpawnCaller(caller)) {
    // A verified digest may record completion. Its restricted stamp prevents an admin wake.
    if (type !== "metric" && type !== "handoff" && !(caller.digest && caller.digestFor && type === "done")) {
      throw forbidden(READ_ONLY_SPAWN_ERROR);
    }
  } else if (caller.role === "lead" || caller.role === "brainstorm") return requested;
  const lane = String(caller.lane ?? "").trim();
  if (!lane || !TEAM_ID.test(lane)) throw forbidden("worker log requires a verified lane");
  return lane;
}


/** X1c: an agent's `callerId` must be the verified id (missing → filled in); never another agent's. */
function bindCallerId(caller, body, what) {
  if (!caller) return body;
  if (body.callerId != null && body.callerId !== "" && String(body.callerId) !== caller.id) throw forbidden(`${what}: callerId "${body.callerId}" is not the verified caller ${caller.id}`);
  return { ...body, callerId: caller.id };
}

// GETs a read-only loopback caller still can't make: they hand out a credential, write a key, or launch provider CLIs.
const RETURN_PATH = "/__vibesquad/return";
const SCHEDULER_PATH = "/__vibesquad/scheduler";
const isSchedulerPath = path => path === SCHEDULER_PATH || String(path).startsWith(SCHEDULER_PATH + "/");
// Explicit read-only scheduler endpoints verified agents may GET (idea-2978, idea-3170).
const SCHEDULER_AGENT_READ_RE = /^\/__vibesquad\/scheduler\/(?:status|slots|work|work\/wrk_[a-z0-9]+_[a-f0-9]{6})$/;
const isSchedulerAgentReadPath = path => SCHEDULER_AGENT_READ_RE.test(String(path ?? ""));

export function isGatedRead(pathOrMethod, urlOrPath = "") {
  const path =
    typeof urlOrPath === "string" && urlOrPath.startsWith("/") && !String(pathOrMethod ?? "").startsWith("/")
      ? urlOrPath.split("?")[0]
      : pathOrMethod;
  const url =
    typeof urlOrPath === "string" && urlOrPath.startsWith("/") && !String(pathOrMethod ?? "").startsWith("/")
      ? urlOrPath
      : urlOrPath;
  if (path === "/__vibesquad/runner/undelivered-owner-inputs") return true;
  if (STUDIO_ROUTE.test(path)) return true; // Studio working-tree content, including paired owner devices
  if (path === RETURN_PATH || path === "/__vibesquad/leave" || isSchedulerPath(path)) return true;
  if (path === TIMELINE_PROMISES_PATH) return true; // timeline promises: same owner-only access rule as existing Timeline read routes
  if (path === "/__vibesquad/push/vapid-public-key") return true; // creates and writes vapid.json on first call
  if (path === "/__vibesquad/push/native/config") return true; // U2 Addendum A: returns configured ntfyBase for paired owner devices
  if (path === "/__vibesquad/push/native/endpoint") return true; // U2 Addendum A: stores/clears per-device UnifiedPush endpoint (POST/DELETE)
  if (path === "/__vibesquad/push/pending") return true; // native push (unit-and-push-act-api): owner-only open cards + nonces
  if (path === "/__vibesquad/devices" || path === "/__vibesquad/pair/pending") return true; // X1 E4a M3: device inventory, pending pairings
  if (path === "/__vibesquad/providers" || String(path).startsWith("/__vibesquad/providers/")) {
    return new URL(url, "http://x").searchParams.get("refresh") === "1"; // bypasses the probe TTL: spawns the provider CLIs
  }
  if (path === "/__vibesquad/preferences" || path === "/__vibesquad/proposals/stages") return true;
  if (path === "/__vibesquad/doc-diff" || path === "/__vibesquad/doc-diff/mark-read" || path === "/__vibesquad/lessons") return true;
  if (path === "/api/commitments" || path === "/api/commitments/try") return true; // One Chat K2/K5: commitment ledgers require owner or verified lane agent
  if (path === "/__vibesquad/local-image") return true; // file contents
  if (path === "/__vibesquad/mock-artifacts" || String(path).startsWith("/__vibesquad/mock-artifacts/")) return true; // @Dra M3b fix L1: owner-only mock HTML
  if (path === "/__vibesquad/wireframes" || String(path).startsWith("/__vibesquad/wireframes/")) return true; // @Dra wireframe-store: owner-only wireframe grids
  if (path === "/__vibesquad/restart-host") return true; // H2 (idea-74): restart request state is owner-only, GET included
  if (path === "/__vibesquad/decisions" || String(path).startsWith("/__vibesquad/decisions/")) return true; // @desk D2: owner-only feed (agent asks + owner answers)
  if (path.startsWith("/__vibesquad/owner-actions/")) return true;
  if (String(path).startsWith("/__vibesquad/conference/")) return true;
  if (String(path).startsWith("/__vibesquad/council/")) return true; // Conference B1: owner-only seat list + ask history (every council read route)
  if (path === "/__vibesquad/schedules" || path.startsWith("/__vibesquad/schedules/")) return true; // prompts, target configs, run logs
  if (String(path).startsWith("/__vibesquad/remote-gui/")) return true; // idea-1395 B4: approval state is POST-only, never an open GET
  if (isTerminalsPath(path)) return true; // live shells and script logs
  if (isGitPath(path)) return true; // diffs are file contents (writes are owner-gated as non-GET)
  if (ADE_GATED_READ_PATHS.includes(path)) return true; // quick open / find in files: workspace file names and contents
  if (path === "/__vibesquad/darkroom/usage") return true; // Darkroom asset usage scan reads project references
  if (path === "/__vibesquad/darkroom/trash") return true; // Darkroom trash listing exposes deleted file metadata
  if (path === "/__vibesquad/darkroom/trash-thumb") return true; // Darkroom trash thumbnails are owner-only deleted file previews
  return false;
}

const READ_ONLY_CACHE_MS = 30_000;

/**
 * Ungated GETs that shell out (`--version`s): a read-only caller shares one in-flight run and
 * reuses its result for READ_ONLY_CACHE_MS, so it can't make the server spawn more than one process per route per
 * window. Owners always run fresh (and refresh the cache); `.clear()` drops it after an owner write.
 */
export function createReadOnlyCache(ttlMs = READ_ONLY_CACHE_MS, now = () => Date.now()) {
  const entries = new Map(); // key -> { at, promise }
  const cached = (key, owner, run) => {
    const hit = entries.get(key);
    if (!owner && hit && (hit.at === null || now() - hit.at < ttlMs)) return hit.promise;
    const entry = { at: null, promise: null };
    entry.promise = Promise.resolve()
      .then(run)
      .finally(() => {
        entry.at = now();
      });
    entries.set(key, entry);
    return entry.promise;
  };
  cached.clear = () => entries.clear();
  return cached;
}

/** WebPush endpoints are capability URLs (whoever has one can push to that device): only the push service origin leaves. */
export function redactPushEndpoint(endpoint) {
  try {
    const u = new URL(String(endpoint));
    return u.protocol === "https:" || u.protocol === "http:" ? `${u.origin}/…` : `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

export function handleHealth(req, res, rootDir = REPO_ROOT) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    return res.end();
  }
  const distReady = hasDistIndex(rootDir);
  if (!isTrusted(req)) return sendJson(res, distReady ? 200 : 503, { ok: distReady, distReady });
  // E6a: a bug-tester gets liveness and its own scope only: no port, LAN IPs, loop stats, stale paths or config warnings.
  if (testerDeviceOf(req)) return sendJson(res, distReady ? 200 : 503, { ok: distReady, distReady, localAccess: "bug-tester", ...deviceFields(req) });
  // PTO v1.1: an owner-playtest device likewise gets liveness and its own role only.
  if (playtestDeviceOf(req)) return sendJson(res, distReady ? 200 : 503, { ok: distReady, distReady, localAccess: OWNER_PLAYTEST_ROLE, ...deviceFields(req) });
  const { port } = netConfig();
  const warnings = getConfigWarnings();
  const send = (stale) => {
    const extra = {
      localAccess: localAccess(req),
      ...deviceFields(req),
      port,
      lanEnabled: exposure.lanEnabled,
      exposedIps: exposure.exposedIps,
      ...loopLagStats(),
      capabilities: [VERDICT_WRITER_CAPABILITY],
      stale,
      ...(warnings.length ? { configWarnings: warnings } : {}),
    };
    if (!distReady) return sendJson(res, 503, { ok: false, distReady: false, error: "dist/index.html missing", ...extra });
    return sendJson(res, 200, { ok: true, distReady: true, ...extra });
  };
  // Read-only callers (incl. the remote proxy) get the cached value: git + stale.json stay with the owner and startup.
  if (!isOwner(req)) return send(peekStale(rootDir));
  // Owner: await the async, single-flight refresh (idea-225: git runs off the loop, never execFileSync on the request
  // path) so the reply and stale.json are current. refreshStale is cached 60s, so most polls resolve at once.
  return refreshStale({ rootDir })
    .catch(() => peekStale(rootDir))
    .then((stale) => send(stale))
    .catch(() => {});
}

// E5: the relay host's status() for the Host pill (serve.mjs registers it; null = no relay configured). Trusted callers only.
let relayStatus = null;
export function setRelayStatus(fn) {
  relayStatus = typeof fn === "function" ? fn : null;
  setRelayStatusProvider(relayStatus); // pair/start relay links (auth.mjs relayPairingFor) read the same status
}

export function handleAuthStatus(req, res, rootDir = REPO_ROOT) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    return res.end();
  }
  const full = getAuthStatus(rootDir);
  if (!isTrusted(req)) return sendJson(res, 200, { ok: true, paired: false, hostId: full.hostId, distReady: full.distReady, caFingerprint: full.caFingerprint });
  // E6a: a bug-tester sees that it is paired and its scope; never the LAN / Meshnet addresses, installer links or relay detail.
  if (testerDeviceOf(req)) {
    return sendJson(res, 200, { ok: true, paired: true, hostId: full.hostId, distReady: full.distReady, caFingerprint: full.caFingerprint, localAccess: "bug-tester", ...deviceFields(req) });
  }
  // PTO v1.1: an owner-playtest device sees the same minimal shape (the addon reads `role` to warn on a full owner token).
  if (playtestDeviceOf(req)) {
    return sendJson(res, 200, { ok: true, paired: true, hostId: full.hostId, distReady: full.distReady, caFingerprint: full.caFingerprint, localAccess: OWNER_PLAYTEST_ROLE, ...deviceFields(req) });
  }
  let relay = null;
  try {
    relay = relayStatus?.() ?? null;
  } catch {}
  // idea-3772: over the relay, /api/auth/status must keep returning ONLY the primary caFingerprint (never lanCaFingerprint),
  // preserving foldOverChannel / foldRelayHost identity checks.
  const payload = isRelayRequest(req)
    ? (({ lanCaFingerprint: _lfp, lanCaMode: _lm, ...rest }) => rest)(full)
    : full;
  return sendJson(res, 200, { ...payload, paired: true, localAccess: localAccess(req), ...deviceFields(req), relay });
}

export { teamsRevision, validateTeamsBody, writeTeamsRegistry };

// The teams registry the CLI and plugin read (see teams-file.mjs). Writes keep the other top-level keys.
// GET adds `revision`; a write that sends one must still match the file, or it gets 409 with the current registry.
function handleTeams(req, res, rootDir, opts = {}) {
  if (req.method === "GET") {
    const { file, example } = resolveTeamsRegistry(rootDir);
    const r = readJsonFileWithBom(file, { label: "teams.json", fallback: null, recordWarning: true });
    if (r.ok && r.data) {
      // hostId rides on the envelope only (never inside the lane/agent records; Overlord decision, E4a).
      return sendJson(res, 200, { ...r.data, folders: foldersOf(r.data), revision: teamsRevision(file), hostId: getHostId(), example });
    }
    // idea-242 L1: the read/parse detail (Node's fs message names the path) goes to the server log only.
    console.warn(`[vibesquad] GET teams: ${file}: ${r.detail || r.error || "no registry data"}`);
    return sendJson(res, 500, { error: "teams.json is unreadable or invalid; see the server log" });
  }
  if (req.method === "PATCH") return handleTeamsPatch(req, res, rootDir, undefined, opts);
  if (req.method !== "POST" && req.method !== "PUT") {
    res.statusCode = 405;
    return res.end();
  }
  readBody(req).then(async (parsed) => {
    try {
      validateTeamsBody(Array.isArray(parsed) ? parsed : parsed?.teams); // the caller's fault: 400 with the reason
      if (!Array.isArray(parsed)) validateLeadTurnHandoff(parsed?.leadTurnHandoff);
      if (!Array.isArray(parsed) && parsed?.folders !== undefined) validateFoldersBody(parsed.folders); // B11a
    } catch (e) {
      res.statusCode = 400;
      return res.end(String(e));
    }
    let result;
    try {
      result = await writeTeamsRegistryAsync(parsed, rootDir);
    } catch (e) {
      // idea-232 L3 (X1 E4a R2 L3 parity): a lock timeout or write failure is a generic retryable 503. file-lock's
      // message carries the lock path and holder pid, so the detail goes to the server log only.
      console.warn(`[vibesquad] teams.json write failed: ${e?.message ?? e}`);
      return sendJson(res, 503, { error: "teams registry busy or unwritable; retry", retryable: true });
    }
    if (result.status === 200) {
      try {
        seedHubBriefs(result.prevTeams, result.body.teams, rootDir, undefined, result.seedPitches);
      } catch (e) {
        console.warn(`[vibesquad] hub brief seed failed after a teams write: ${e?.message ?? e}`); // the write landed
      }
      // C2: live wake on a per-Squad vibeMode flip. Fire-and-forget; a toggle failure never fails or delays the save.
      try {
        const backend = opts.backend ?? sharedRunnerBackend();
        createCrunchToggle({
          rootDir,
          baseHome: opts.baseHome,
          listAgents: () => backend.listAgents(),
          send: (id, text, o) => backend.sendAgentPrompt(id, text, { ...o, serverPing: true }),
          ...opts.crunchToggle,
        })
          .onTeamsSave(result.prevTeams, result.body.teams)
          .catch((e) => console.warn(`[vibesquad] crunch-toggle: ${e?.message ?? e}`));
      } catch (e) {
        console.warn(`[vibesquad] crunch-toggle setup failed after a teams write: ${e?.message ?? e}`); // the write landed
      }
    }
    sendJson(res, result.status, result.body);
  }, (e) => {
    res.statusCode = e?.status === 413 ? 413 : 400;
    res.end(String(e?.message ?? e));
  });
}

// B11a: PATCH /api/teams — one folder op (createFolder | renameFolder | deleteFolder | setFolderAsleep | setTeamFolder | groupProjects),
// a controller op (setLaneController | setProjectController {teamId, controller}: One Chat W2-2 project default, lane
// overrides win | revertAllControllers {teamId}: One Chat W2-1/W2-2, every lane effectively classic in one write),
// applied to the current registry under the teams.json lock. A faulted registry (case-colliding ids) refuses every op
// with 409 REGISTRY_AMBIGUOUS. Owner-only like PUT (not in AGENT_WRITE_ALLOWLIST; testers GET only).
function handleTeamsPatch(req, res, rootDir, directionTeamId, opts = {}) {
  readBody(req).then(async (op) => {
    // r1 L1 (idea-3408): setLaneController open/close create, reopen and retire lane rows; only the wave loop sends them.
    if (!directionTeamId && op && typeof op === "object" && (op.open !== undefined || op.close !== undefined))
      return sendJson(res, 400, { error: "open/close are server-only (feature waves); use controller alone" });
    let result;
    try {
      // Owner PUT replaces the full direction. Validate the unfiltered body under the
      // registry lock so unknown fields are rejected and hold: null survives a clear.
      const edit = directionTeamId
        ? { op: "setDirection", teamId: directionTeamId, direction: op, revision: req.headers["if-match"] }
        : op;
      // F2: controller flips mint / revert-all clears the project's controller-run id in scheduler state. r1 (M2): the
      // same scheduler home the dispatch path reads (opts.homeDir, as handleScheduler), never VIBESQUAD_HOME alone.
      result = await patchTeamsRegistryAsync(edit, rootDir, undefined, {
        controllerRun: (action, teamId) => scheduler.setControllerRun(teamId, action, { rootDir, homeDir: opts.homeDir }) });
    } catch (e) {
      console.warn(`[vibesquad] teams.json patch failed: ${e?.message ?? e}`);
      return sendJson(res, 503, { error: "teams registry busy or unwritable; retry", retryable: true });
    }
    sendJson(res, result.status, result.body);
  }, (e) => {
    res.statusCode = e?.status === 413 ? 413 : 400;
    res.end(String(e?.message ?? e));
  });
}

// GET ?team=<id>: recent log.jsonl entries. POST {team,type,text,refs?}: append (240-char limit).
async function handleSettings(req, res) {
  if (req.method === "GET") {
    const current = loadUserSettings();
    const warnings = getConfigWarnings();
    return sendJson(res, 200, {
      ok: true,
      ...current,
      activeLanEnabled: exposure.lanEnabled,
      exposedIps: exposure.exposedIps,
      ...(warnings.length ? { configWarnings: warnings } : {}),
    });
  }
  if (req.method === "POST" || req.method === "PUT") {
   try {
    const body = await readCleanBody(req);
    const patch = {};
    if (body && "userName" in body) patch.userName = body.userName;
    if (body && "lanEnabled" in body) patch.lanEnabled = Boolean(body.lanEnabled);
    if (body && "pushEvents" in body) patch.pushEvents = body.pushEvents;
    if (body && Array.isArray(body.dismissedCards)) patch.dismissedCards = body.dismissedCards;
    let saved = saveUserSettings(patch);
    if (
      body &&
      (typeof body.remoteEnabled === "boolean" ||
        (body.remote && typeof body.remote === "object" && typeof body.remote.enabled === "boolean"))
    ) {
      const wantRemote =
        typeof body.remoteEnabled === "boolean" ? body.remoteEnabled : Boolean(body.remote.enabled);
      saved = saveRemoteAccess(wantRemote);
    }
    if ("lanEnabled" in patch && typeof exposure.toggleHandler === "function") {
      try {
        const resToggle = await exposure.toggleHandler(saved.lanEnabled);
        if (resToggle && typeof resToggle === "object") {
          if ("lanEnabled" in resToggle) exposure.lanEnabled = Boolean(resToggle.lanEnabled);
          if (Array.isArray(resToggle.exposedIps)) exposure.exposedIps = resToggle.exposedIps.filter(Boolean);
        }
      } catch {}
    }
    const warnings = getConfigWarnings();
    return sendJson(res, 200, {
      ok: true,
      ...saved,
      activeLanEnabled: exposure.lanEnabled,
      exposedIps: exposure.exposedIps,
      ...(warnings.length ? { configWarnings: warnings } : {}),
    });
   } catch (e) {
    // A refused save (unreadable settings.json) is a conflict the owner must fix; anything else is a server fault.
    const status = e?.code === "SETTINGS_UNREADABLE" ? 409 : e?.status === 413 ? 413 : 500;
    // idea-242 L1: a 500 is an fs fault whose message names the path (rename/write of settings.json): log it, answer generic.
    // The 409/413 messages are ours and path-free (readJsonFileWithBom's `error` carries no path).
    if (status === 500) {
      console.warn(`[vibesquad] settings save failed: ${e?.message ?? e}`);
      return sendJson(res, 500, { ok: false, error: "settings save failed; see the server log" });
    }
    return sendJson(res, status, { ok: false, error: String(e?.message ?? e) });
   }
  }
  return sendJson(res, 405, { error: "method not allowed" });
}

async function handleLog(req, res, opts = {}) {
  try {
    if (req.method === "GET") {
      const query = new URL(req.url, "http://x").searchParams;
      const team = query.get("team") ?? "";
      const lane = query.get("lane")?.toLowerCase() || undefined;
      const excludeMetrics = query.get("excludeMetrics") === "1";
      if (!TEAM_ID.test(team)) return sendJson(res, 400, { error: "bad team" });
      if (lane !== undefined && !TEAM_ID.test(lane)) return sendJson(res, 400, { error: "bad lane" });
      const file = join(teamDir(team), "log.jsonl");
      if (!existsSync(file)) return sendJson(res, 200, []);
      if (lane !== undefined || excludeMetrics) {
        const matches = [];
        const limit = lane !== undefined ? 40 : 100;
        // Count matches so busy lanes or metrics cannot crowd out matching events.
        for await (const line of linesFromEnd(file)) {
          let entry;
          try { entry = JSON.parse(line); } catch { continue; }
          if (excludeMetrics && entry?.type === "metric") continue;
          // Scoped reads require a lane match, including when metrics are shown.
          if (lane !== undefined && (typeof entry?.lane !== "string" || entry.lane.toLowerCase() !== lane)) continue;
          matches.push(entry);
          if (matches.length === limit) break;
        }
        return sendJson(res, 200, matches.reverse());
      }
      // Tail from EOF, async (unit-loop-stall): the UI polls this, and reading the whole multi-MB log stalled the loop.
      const lines = await tailLines(file, 100);
      const out = [];
      for (const l of lines) {
        try {
          out.push(JSON.parse(l));
        } catch {}
      }
      return sendJson(res, 200, out);
    }
    if (req.method === "POST") {
      const { team: bodyTeam, type = "you", text, refs, agent = loadUserSettings().userName, lane = "", plan, pass, summary, decides, do: leanDo, alt, kind, gate } = await readCleanBody(req);
      // X1c: a verified agent is attributed by the server (never the body), with the worker/digest/lead rules.
      const caller = agentCaller(req);
      const team = bindAgentTeam(caller, bodyTeam, "log"); // idea-176
      if (!TEAM_ID.test(String(team))) return sendJson(res, 400, { error: "bad team" });
      if (!LOG_TYPES.has(type) || !UI_LOG_TYPES.has(type)) return sendJson(res, 400, { error: `type ${type} not allowed from the UI` });
      const t = String(text ?? (type === "needs-you" ? summary : "") ?? "").trim();
      if (!t) return sendJson(res, 400, { error: "empty text" });
      if (t.length > 240) return sendJson(res, 400, { error: `text is ${t.length} chars, limit 240` });
      const who = caller ? agentLogFields(caller, { type, refs }) : { agent: String(agent), type, refs: Array.isArray(refs) ? refs.map(String) : [] };
      const reviewOverrideAuthority = await resolveReviewOverrideAuthority(caller, req, { type: who.type, teamId: String(team), backend: opts.backend });
      await drainedFeedbackGate(caller, who.type, t, opts.backend); // idea-476: a drain is only logged once the lane holds nothing
      const rec = await digestLogRecord(caller, who.type, t, opts.backend); // idea-883: text + server-attested reviewer verdict
      const { entry } = appendVsLogEntry({
        teamId: String(team),
        laneId: logLane(caller, String(lane || team), who.type),
        agent: who.agent,
        type: who.type,
        text: rec.text,
        verdict: rec.verdict,
        refs: who.refs,
        plan, // idea-454: validated + auto-filled in appendVsLogEntry (handoff/done only)
        pass: rec.isolated ? false : pass === true,
        summary,
        decides,
        do: leanDo,
        alt,
        kind,
        gate,
        reviewOverrideAuthority,
      });
      const warning = needsYouWarnings(entry.type, entry.text, entry).join("; ");
      return sendJson(res, 200, { ...entry, ...(entry.chatFyi ? { note: NEEDS_YOU_NO_CARD_NOTICE } : {}), ...(warning ? { warning } : {}) });
    }
    res.statusCode = 405;
    res.end();
  } catch (e) {
    if (sendServerFsError(res, e, "log")) return; // idea-249: an fs fault names the host path; log it, answer generic
    sendJson(res, e?.status === 403 || e?.status === 409 ? e.status : 400, { error: String(e?.message ?? e) });
  }
}

const realOrNull = (p) => {
  try {
    return realpathSync(resolve(String(p)));
  } catch {
    return null;
  }
};
const normPath = (x) => (process.platform === "win32" ? x.toLowerCase() : x);
const insideDir = (child, root) => {
  const c = normPath(child);
  const r = normPath(root);
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
};

// UNC and device paths (\\host\share, //host/share, \\?\UNC\..., \\.\pipe) make Windows contact another
// machine (and send NTLM credentials) on a mere stat. Refuse them before any fs call.
export const isUncLikePath = (p) => /^[\\/]{2}/.test(String(p ?? ""));

/** Lexical allowlist check on the resolved path, before anything touches the disk. Roots count in both forms. */
const lexicallyInside = (p, roots) => {
  const r = resolve(String(p));
  return roots.some((root) => insideDir(r, root) || insideDir(r, resolve(root)));
};

function allowedAttachRoots(rootDir, opts) {
  const roots = [rootDir, ...(opts.allowedCwdRoots ?? [])];
  try {
    const teams = JSON.parse(stripBom(readFileSync(resolveTeamsFilePath(rootDir), "utf8"))).teams ?? [];
    // Same confinement as lane working dirs: a registry path outside the project roots widens nothing.
    for (const t of teams) {
      for (const p of t.paths ?? []) {
        const full = resolveProjectPath(p, rootDir);
        if (full) roots.push(full);
      }
    }
  } catch {}
  return [...new Set(roots)].map(realOrNull).filter(Boolean);
}

/** A terminal / script cwd must sit inside a team path or a runner agent cwd (never an arbitrary path). Returns its real path or null. */
async function resolveShellCwd(cwd, rootDir, opts) {
  if (!cwd || isUncLikePath(cwd)) return null;
  let roots = allowedAttachRoots(rootDir, opts);
  try {
    const agents = await sharedRunnerBackend().listAgents();
    roots = [...new Set([...roots, ...agents.map((a) => realOrNull(a.cwd)).filter(Boolean)])];
  } catch {}
  if (!lexicallyInside(cwd, roots)) return null;
  const real = realOrNull(cwd);
  try {
    if (!real || !statSync(real).isDirectory()) return null;
  } catch {
    return null;
  }
  return roots.some((r) => insideDir(real, r)) ? real : null;
}

// Runner roster for the sync root getters below. Callers read the last completed scan; one scan feeds navRoots and
// liveRunnerAgents. unit-roster-no-refold: at most ONE scan runs at a time and later callers share it. A fresh request (a 403
// retry: a scan already in flight listed the dir before the new agent existed) gets one follow-up scan after the current one,
// shared by every fresh caller that arrived meanwhile. A scan asks the live runner (it holds every agent folded); while the runner
// is booting it folds nothing (that fold competed with the runner's own boot fold) and the last roster stands; only with the
// runner down does it fold the logs, and then only the bytes appended since the last read (roster-index.mjs).
let runnerRoster = { at: 0, agents: [] };
let rosterInflight = null;
let rosterFollowUp = null;
let rosterEpoch = 0;
const rosterDeps = { runner: () => sharedRunnerBackend(), home: () => runnerHome(), discovery: readDiscovery, booting: (home) => bootingHolder(home), fold: () => listRunnerAgents() };
let rosterScans = { runner: 0, fold: 0, skippedBooting: 0 };
/** The runner's roster, null while it boots (keep the last one), else the index fold. */
async function scanRunnerRoster() {
  const home = rosterDeps.home();
  if (rosterDeps.discovery(home)) {
    try {
      const agents = await rosterDeps.runner().listAgents();
      rosterScans.runner++;
      return agents;
    } catch { /* stale runner.json (a new runner is booting), hung or refused: judged below */ }
  }
  if (rosterDeps.booting(home)) { rosterScans.skippedBooting++; return null; }
  rosterScans.fold++;
  return rosterDeps.fold();
}
function refreshRunnerRoster(fresh = false) {
  if (rosterInflight && fresh) {
    rosterFollowUp ??= rosterInflight.then(() => { rosterFollowUp = null; return refreshRunnerRoster(); });
    return rosterFollowUp;
  }
  if (rosterInflight) return rosterInflight;
  const epoch = rosterEpoch;
  const p = scanRunnerRoster()
    .then((agents) => {
      if (epoch !== rosterEpoch || !agents) return;
      runnerRoster = { at: Date.now(), agents: agents.filter((a) => !a.archivedAt) };
      navRootsCache.clear();
    })
    .catch(() => {})
    .finally(() => { if (rosterInflight === p) rosterInflight = null; });
  rosterInflight = p;
  return p;
}
/** Live (non-archived) runner agents; kicks a background rescan when older than 30s (the stale list is served meanwhile). */
function runnerRosterNow(now = Date.now()) {
  if (now - runnerRoster.at >= 30_000) refreshRunnerRoster();
  return runnerRoster.agents;
}
export const _runnerRosterReady = (fresh = false) => refreshRunnerRoster(fresh);

// Quick open / find in files call per keystroke: reuse the roots for 30s. getter(true) (a 403 miss, file-search.mjs) awaits a
// brand-new scan, so a worktree created a moment ago is allowed on the retry.
const navRootsCache = new Map();
function buildNavRoots(rootDir, opts) {
  // Runner (rn-) agents are the default and often sit in worktrees outside the project roots.
  let runnerCwds = [];
  try { runnerCwds = [...new Set(runnerRosterNow().map((a) => a.cwd))].map(realOrNull).filter(Boolean); } catch {}
  // A home dir or drive root as a browse root would expose everything under it.
  const roots = [...new Set([...allowedAttachRoots(rootDir, opts), ...runnerCwds])].filter((r) => !isUnsafeRoot(r));
  navRootsCache.set(rootDir, { at: Date.now(), roots });
  return roots;
}
const navRoots = (rootDir, opts) => (fresh) => {
  if (fresh) return refreshRunnerRoster(true).then(() => buildNavRoots(rootDir, opts));
  const hit = navRootsCache.get(rootDir);
  if (hit && Date.now() - hit.at < 30_000) return hit.roots;
  return buildNavRoots(rootDir, opts);
};
export const _navRootsForTest = (rootDir, opts) => navRoots(rootDir, opts);
export const _liveRunnerAgentsForTest = (now) => liveRunnerAgents(now);

/**
 * Other worktrees a relative file link may point into when the file is missing under `cwd`: the managed sanctuary
 * dirs for the same repo, plus cwds of live agents in the same team + lane. Lane cwds must already be allowed roots.
 */
function liveRunnerAgents(now = Date.now()) {
  return runnerRosterNow(now);
}
export const _resetLaneAgentsCache = () => { rosterEpoch++; rosterInflight = null; rosterFollowUp = null; rosterScans = { runner: 0, fold: 0, skippedBooting: 0 }; runnerRoster = { at: 0, agents: [] }; navRootsCache.clear(); };
/** Test seam: override how a roster scan reaches the runner / judges boot / folds (unset keys keep production), and its counters. */
export const _rosterDepsForTest = (over = {}) => { const prev = { ...rosterDeps }; Object.assign(rosterDeps, over); return () => Object.assign(rosterDeps, prev); };
export const _rosterScansForTest = () => ({ ...rosterScans });

export function laneWorktreeCandidates(cwd, roots, { sanctuary = resolveManagedWorktreeRoot(), agents } = {}) {
  const out = [];
  const repo = extractManagedWorktreeRepoName(cwd) ?? basename(String(cwd).replace(/[\\/]+$/, ""));
  try {
    const base = join(sanctuary, repo);
    const realBase = realOrNull(base);
    for (const d of readdirSync(base, { withFileTypes: true })) {
      if (!d.isDirectory()) continue;
      // A unit entry that is a junction out of the sanctuary must not widen the search.
      const real = realOrNull(join(base, d.name));
      if (real && realBase && insideDir(real, realBase)) out.push(real);
    }
  } catch {}
  try {
    const live = (agents ?? liveRunnerAgents()).filter((a) => !a.archivedAt);
    const here = realOrNull(cwd);
    const mine = live.filter((a) => here && insideDir(realOrNull(a.cwd) ?? "", here) && insideDir(here, realOrNull(a.cwd) ?? "") && a.labels?.team && a.labels?.lane);
    const allowed = typeof roots === "function" ? roots(false) : roots ?? [];
    for (const a of live) {
      if (!mine.some((m) => m.labels.team === a.labels?.team && m.labels.lane === a.labels?.lane)) continue;
      const real = realOrNull(a.cwd);
      if (real && allowed.some((r) => insideDir(real, r))) out.push(real);
    }
  } catch {}
  return [...new Set(out)];
}

/** Host-path-free name for a worktree in a 409 reply: relative to the sanctuary, else just the folder name. */
export function worktreeLabel(dir, sanctuary = resolveManagedWorktreeRoot()) {
  const real = realOrNull(sanctuary);
  const d = realOrNull(dir) ?? dir;
  if (real && insideDir(d, real)) return d.slice(real.length).replace(/^[\\/]+/, "").replace(/\\/g, "/").split("/").slice(1).join("/") || basename(d);
  return basename(d);
}

/** STRICT source resolver: the agent's own cwd, or null (invalid/unknown id, no cwd, lookup failure). Never the repo root. */
export async function agentCwdStrict(agentId, { runner } = {}) {
  const id = String(agentId ?? "");
  if (!AGENT_ID_STRICT.test(id) || !isRunnerId(id)) return null;
  try { const cwd = await readRunnerCwd(id); if (cwd) return cwd; } catch {} // on-disk record: no HTTP round trip
  try {
    const cwd = (await (runner ?? sharedRunnerBackend()).fetchAgent(id)).agent?.cwd;
    if (cwd) return cwd;
  } catch {}
  return null;
}

/** Agent id -> cwd, server-side only: runner record (on-disk log, then the live API), then the repo root (generic Files reads only). */
export async function agentCwdFor(agentId, rootDir, opts = {}) {
  return (await agentCwdStrict(agentId, opts)) ?? rootDir;
}

function isSensitiveSource(real) {
  const home = homedir();
  const blocked = [".vibesquad", ".paseo", ".ssh"].map((d) => realOrNull(join(home, d)) ?? join(home, d));
  if (blocked.some((b) => insideDir(real, b))) return true;
  return real.split(/[\\/]/).some((seg) => seg.toLowerCase() === ".git");
}

// POST {cwd, files[]}: copy into <cwd>/scratch/inputs (A5 workspace read block workaround).
async function handleAttach(req, res, rootDir, opts = {}) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    return res.end();
  }
  try {
    // The one body that carries a cwd on purpose: it is confined right below (roots + UNC + realpath).
    const { cwd, files } = await readBody(req);
    if (typeof cwd !== "string" || isUncLikePath(cwd)) return sendJson(res, 400, { error: "cwd is not a directory" });
    const roots = allowedAttachRoots(rootDir, opts);
    if (!lexicallyInside(cwd, roots)) return sendJson(res, 403, { error: "cwd is not a known agent or team path" });
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) return sendJson(res, 400, { error: "cwd is not a directory" });
    const realCwd = realpathSync(resolve(cwd));
    if (!roots.some((root) => insideDir(realCwd, root))) return sendJson(res, 403, { error: "cwd is not a known agent or team path" });
    if (!Array.isArray(files) || !files.length) return sendJson(res, 400, { error: "no files given" });
    if (files.some((f) => isUncLikePath(f))) return sendJson(res, 403, { error: "source path is not allowed" });
    const dest = join(realCwd, "scratch", "inputs");
    mkdirSync(dest, { recursive: true });
    const copied = [];
    for (const f of files) {
      const src = resolve(String(f));
      if (!existsSync(src) || !statSync(src).isFile()) return sendJson(res, 400, { error: `not a file: ${src}` });
      if (isSensitiveSource(realpathSync(src))) return sendJson(res, 403, { error: "source path is not allowed" });
      const to = join(dest, basename(src));
      copyFileSync(src, to);
      copied.push(to);
    }
    sendJson(res, 200, { dest, copied });
  } catch (e) {
    sendJson(res, e?.status === 413 ? 413 : 400, { error: String(e) });
  }
}

// `vs handoff` runs async (it used to execFileSync for up to 60 s and stall every request), one at a time.
// POST waits at most HANDOFF_HTTP_WAIT_MS, then answers 202 and the run finishes in the background; the UI
// polls GET (running/exists/error). That keeps it well under the 10 s remote proxy timeout.
export const HANDOFF_TIMEOUT_MS = 60_000;
export const HANDOFF_HTTP_WAIT_MS = 2000;
let handoffRunning = false;
let lastHandoffError = null;
const runVsHandoff = (cli, rootDir, env) =>
  new Promise((ok, fail) => {
    execFile(process.execPath, [cli, "handoff"], { cwd: rootDir, env, timeout: HANDOFF_TIMEOUT_MS, windowsHide: true }, (err) =>
      err ? fail(err) : ok(),
    );
  });

// GET ?team&lane: does the successor packet exist? POST {team,lane,agentId}: run `vs handoff` to make it.
async function handleHandoff(req, res, rootDir) {
  try {
    const q = req.method === "GET" ? new URL(req.url, "http://x").searchParams : null;
    const body = req.method === "POST" ? await readCleanBody(req) : {};
    const team = String(q?.get("team") ?? body.team ?? "");
    const lane = String(q?.get("lane") ?? body.lane ?? "");
    if (!TEAM_ID.test(team) || !TEAM_ID.test(lane)) return sendJson(res, 400, { error: "bad team/lane" });
    const packet = join(teamDir(team), `packet-${lane}.md`);
    if (req.method === "GET") {
      return sendFor(req, res, 200, { // idea-249 M1: the packet path is the owner's HandoffModal only
        exists: existsSync(packet),
        path: packet,
        running: handoffRunning,
        ...(lastHandoffError ? { error: lastHandoffError } : {}),
      });
    }
    if (req.method !== "POST") {
      res.statusCode = 405;
      return res.end();
    }
    if (body.agentId !== undefined && !AGENT_ID_STRICT.test(String(body.agentId))) return sendJson(res, 400, { error: "bad agentId" });
    // X1c: the owner, that lane's lead (for itself), or the Squad's Overlord (for the lane's lead) may run the handoff.
    const caller = agentCaller(req);
    if (caller) {
      if (caller.role !== "lead" || !sameId(caller.team, team)) throw forbidden(`handoff: only the lead of ${team}/${lane}, the Squad's Overlord, or the owner may run it; ${caller.id} is the ${caller.role ?? "worker"} of ${caller.team ?? "?"}/${caller.lane ?? "?"}`);
      if (!caller.overlord) {
        if (!sameId(caller.lane, lane)) throw forbidden(`handoff: ${caller.id} leads ${caller.lane ?? "?"}, not ${lane}`);
        if (body.agentId !== undefined && String(body.agentId) !== caller.id) throw forbidden("handoff: a lead hands off itself only");
        body.agentId = caller.id;
      }
    }
    const cli = join(rootDir, "cli", "vs.mjs");
    if (!existsSync(cli)) return sendFor(req, res, 200, { exists: existsSync(packet), path: packet, ran: false, note: "cli/vs.mjs not found" });
    if (handoffRunning) return sendJson(res, 429, { error: "a handoff is already running; try again when it finishes" });
    handoffRunning = true;
    lastHandoffError = null;
    const run = runVsHandoff(cli, rootDir, { ...process.env, ...(body.agentId ? { PASEO_AGENT_ID: String(body.agentId) } : {}) })
      .then(
        () => ({ done: true }),
        (err) => {
          // idea-249: execFile's message is "Command failed: <node path> <cli path> handoff" plus stderr: log it, keep the exit only.
          console.warn(`[vibesquad] vs handoff failed: ${err?.message ?? err}`);
          lastHandoffError = `vs handoff ${err?.killed ? "timed out" : `exited ${err?.code ?? "with an error"}`}; see the server log`;
          return { done: true, error: lastHandoffError };
        },
      )
      .finally(() => {
        handoffRunning = false;
      });
    let timer;
    const outcome = await Promise.race([
      run,
      new Promise((ok) => {
        timer = setTimeout(() => ok({ done: false }), HANDOFF_HTTP_WAIT_MS);
      }),
    ]);
    clearTimeout(timer);
    if (!outcome.done) return sendFor(req, res, 202, { exists: existsSync(packet), path: packet, accepted: true, running: true });
    if (outcome.error) return sendJson(res, 500, { error: outcome.error });
    sendFor(req, res, 200, { exists: existsSync(packet), path: packet, ran: true });
  } catch (e) {
    sendCaughtError(req, res, e, "handoff"); // idea-249 L2: a 403 or a bad/oversized body keeps its status; the rest is generic
  }
}

function proposalStage(doc, teamId, rootDir, baseDir) {
  const hasSpec = !doc.proposals.length && !!readLaneSpec(teamId, doc.laneId, rootDir, baseDir).content.trim();
  return summarizeLaneProposalStage(doc, { hasSpec });
}

function handleProposalStages(req, res, rootDir) {
  if (req.method !== "GET") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  try {
    const teams = loadTeamsRegistry(rootDir, { rewriteBom: false });
    const lanesByTeam = new Map(teams.map(team => [
      team.id,
      new Map((team.lanes ?? []).filter(lane => lane.id).map(lane => [lane.id, !isRemovedLane(lane)])),
    ]));
    // Legacy inbox lanes can exist without a registry entry. Retain registry removals.
    const laneIdPattern = /^[A-Za-z0-9_-]+$/;
    for (const card of readInboxCards(undefined, { rewriteBom: false })) {
      const { teamId, laneId } = card ?? {};
      if (typeof teamId !== "string" || !teamId.trim() ||
          typeof laneId !== "string" || !laneIdPattern.test(laneId)) continue;
      if (!lanesByTeam.has(teamId)) lanesByTeam.set(teamId, new Map());
      const lanes = lanesByTeam.get(teamId);
      if (!lanes.has(laneId)) lanes.set(laneId, true);
    }

    const stages = Object.fromEntries(Array.from(lanesByTeam, ([teamId, lanes]) => {
      const summaries = [];
      for (const [laneId, include] of lanes) {
        if (!include) continue;
        const baseDir = briefRootFor(teamId, laneId, rootDir, teams);
        const doc = readLaneProposals(teamId, laneId, rootDir, baseDir);
        if (doc.unreadable) continue;
        const authorizationStates = [...new Set(doc.proposals.map(proposalBuildAuthState))];
        summaries.push([laneId, {
          stage: proposalStage(doc, teamId, rootDir, baseDir), authorizationStates, hasAuthorizedPromise: laneHasAuthorizedPromise(doc),
        }]);
      }
      return [teamId, Object.fromEntries(summaries)];
    }));
    return sendJson(res, 200, { stages });
  } catch (e) {
    return sendCaughtError(req, res, e, "proposal stages", { rootDir });
  }
}

async function handlePreferences(req, res, caller, rootDir, operation) {
  const read = req.method === "GET" && !operation;
  if (caller.kind !== "owner" && (!read || caller.kind !== "agent" || caller.role === "tester" || testerDeviceOf(req))) {
    return sendJson(res, 403, { ok: false, error: "forbidden" });
  }
  if (!read && req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  try {
    const body = read ? Object.fromEntries(new URL(req.url, "http://x").searchParams) : await readBody(req, 128 * 1024);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return sendJson(res, 400, { ok: false, error: "Expected a JSON object" });
    }
    let team = body.team ?? body.teamId;
    if (caller.kind === "agent") team = bindAgentTeam(caller, team, "preferences");
    if (read) {
      const scope = body.scope ?? "effective";
      const doc = scope === "effective" ? resolveEffectivePreferences(team) : readPreferences(scope, team);
      if (doc.unreadable) return sendJson(res, 409, { ok: false, error: doc.error, code: "PREFERENCES_UNREADABLE" });
      return sendFor(req, res, 200, { ok: true, ...doc }, rootDir);
    }
    const actor = { kind: "owner", id: "owner" };
    let result;
    if (operation === "promote") result = promotePreferenceToStudio(team, body.key, { force: body.force }, actor);
    else if (operation === "feedback") result = recordPreferenceFeedback(team, body, actor);
    else result = setPreference(body.scope ?? "project", body, actor, team);
    return sendFor(req, res, 200, result, rootDir);
  } catch (e) {
    if (sendServerFsError(res, e, "preferences", { status: 503, retryable: true })) return;
    if ([400, 403, 404, 409].includes(e?.statusCode)) {
      return sendFor(req, res, e.statusCode, { ok: false, error: e.message, code: e.code, conflicts: e.conflicts }, rootDir);
    }
    return sendCaughtError(req, res, e, "preferences", { rootDir });
  }
}

function handleProposalFind(req, res, caller, rootDir) {
  if (req.method !== "GET") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  const owner = caller.kind === "owner";
  if (!owner && (caller.kind !== "agent" || !["lead", "brainstorm"].includes(caller.role) ||
      !caller.team || !caller.lane || testerDeviceOf(req))) {
    return sendJson(res, 403, { ok: false, error: "forbidden" });
  }
  try {
    const query = new URL(req.url, "http://x").searchParams;
    const teamId = query.get("teamId");
    const proposalId = query.get("proposalId");
    // Count repetitions too. No lane, team alias or checkout override.
    const validSelector = proposalId === null ? query.get("pending") === "1" : PROPOSAL_ID_RE.test(proposalId);
    if (query.size !== 2 || !teamId || !/^[A-Za-z0-9_-]+$/.test(teamId) || !validSelector) {
      return sendJson(res, 400, { ok: false, error: "Expected teamId and either proposalId or pending=1" });
    }
    if (!owner && caller.team !== teamId) return sendJson(res, 403, { ok: false, error: "forbidden" });

    const teams = loadTeamsRegistry(rootDir, { rewriteBom: false }).filter(team => team.id === teamId);
    if (!teams.length) return sendJson(res, 404, { ok: false, error: "Unknown Squad" });
    if (teams.length !== 1) return sendJson(res, 409, { ok: false, error: "Ambiguous Squad" });
    const [team] = teams;
    const visible = (team.lanes ?? []).filter(lane => !isRemovedLane(lane) && (owner || lane.id === caller.lane));
    if (!owner && visible.length !== 1) return sendJson(res, 403, { ok: false, error: "forbidden" });

    const lanes = [];
    const skippedLanes = [];
    const pendingList = owner && proposalId === null;
    for (const lane of visible) {
      if (typeof lane.id !== "string" || !/^[A-Za-z0-9_-]+$/.test(lane.id)) {
        return sendJson(res, 409, { ok: false, error: "Cannot resolve proposal lane", code: "PROPOSALS_UNREADABLE" });
      }
    }
    for (const lane of visible) {
      // Give the resolver only this exact lane. Never substitute the team checkout
      // for an unavailable lane checkout, or the dev root for a configured project.
      const hasLanePath = lane.path || lane.paths?.length;
      const scopedTeam = { id: teamId, lanes: [lane], paths: hasLanePath ? [] : team.paths };
      const registered = Boolean(hasLanePath || team.paths?.length);
      const baseDir = registered ? laneWorkingDir(teamId, lane.id, rootDir, [scopedTeam]) : rootDir;
      if (!baseDir) {
        // For owner pending=1 listings, skip missing/offline lane checkouts so one bad lane
        // doesn't hide pending promises from healthy lanes.
        if (pendingList) {
          skippedLanes.push(lane.id);
          continue;
        }
        return sendJson(res, 409, { ok: false, error: "Cannot resolve proposal lane", code: "PROPOSALS_UNREADABLE" });
      }
      lanes.push({ laneId: lane.id, baseDir, registered });
    }
    if (skippedLanes.length && !lanes.length) {
      return sendJson(res, 409, { ok: false, error: "Cannot resolve proposal lane", code: "PROPOSALS_UNREADABLE" });
    }
    const result = findProposals(teamId, lanes, proposalId, rootDir, { skipMissingBase: pendingList });
    const allSkipped = [...skippedLanes, ...(result.skippedLanes ?? [])];
    if (allSkipped.length && allSkipped.length >= visible.length) {
      return sendJson(res, 409, { ok: false, error: "Cannot resolve proposal lane", code: "PROPOSALS_UNREADABLE" });
    }
    const payload = pendingList
      ? allSkipped.length
        ? { ok: true, items: result.items, complete: false, skippedLanes: allSkipped }
        : { ok: true, items: result.items, complete: true }
      : { ok: true, ...result };
    return sendFor(req, res, 200, payload, rootDir);
  } catch (e) {
    if ([404, 409].includes(e?.statusCode)) return sendJson(res, e.statusCode, { ok: false, error: e.message, code: e.code });
    return sendCaughtError(req, res, e, "proposal lookup", { rootDir });
  }
}

function withAuthorizationState(proposal) {
  return { ...proposal, authorizationState: proposalBuildAuthState(proposal) };
}

function listTeamProposals(req, res, team, laneId, rootDir) {
  const lanes = new Map((team.lanes ?? []).filter(lane => !isRemovedLane(lane)).map(lane => [lane.id, lane]));
  if (!lanes.has(laneId)) lanes.set(laneId, { id: laneId });

  const proposals = [];
  const unreadableLanes = [];
  for (const [id, lane] of lanes) {
    if (typeof id !== "string" || !TEAM_ID.test(id)) continue;
    // Resolve each lane against its own project checkout, with the same lane-then-team
    // path precedence used by the single-lane store. A configured checkout may be offline.
    const hasPaths = lane.path || lane.paths?.length || team.paths?.length;
    const baseDir = hasPaths ? laneWorkingDir(team.id, id, rootDir, [{ ...team, lanes: [lane] }]) : rootDir;
    const doc = baseDir && readLaneProposals(team.id, id, rootDir, baseDir);
    if (!doc || doc.unreadable) unreadableLanes.push(id);
    else for (const proposal of doc.proposals) proposals.push({ ...withAuthorizationState(proposal), laneId: id });
  }
  return sendFor(req, res, 200, { ok: true, scope: "team", teamId: team.id, laneId, proposals, unreadableLanes }, rootDir);
}

export async function handleProposals(req, res, caller, rootDir, operation, opts = {}) {
  const dispatchCheck = operation === "dispatch-check";
  const apply = operation === "apply";
  const authAction = dispatchCheck || apply ? undefined : operation;
  if (dispatchCheck && req.method !== "GET") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  const owner = caller.kind === "owner";
  if (apply || authAction) {
    if (!owner) return sendJson(res, 403, { ok: false, error: apply ? "Only the owner may apply a source" : "Only the owner may change build authorization", code: "PROPOSAL_OWNER_ONLY" });
    if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  }
  // GET also reaches this handler from read-only sessions. Only verified identities may read.
  if (!owner && (caller.kind !== "agent" || !caller.lane || testerDeviceOf(req))) {
    return sendJson(res, 403, { ok: false, error: "forbidden" });
  }
  if (req.method !== "GET" && req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  try {
    const read = req.method === "GET";
    const body = read ? Object.fromEntries(new URL(req.url, "http://x").searchParams) : await readBody(req, 128 * 1024);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return sendJson(res, 400, { ok: false, error: "Expected a JSON object" });
    }
    let teamId = body.teamId ?? body.team ?? "";
    if (apply && (body.lane !== undefined || ![body.teamId, body.laneId].every(
      (id) => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(id)))) {
      return sendJson(res, 400, { ok: false, error: "Expected valid teamId and laneId" });
    }
    if (dispatchCheck && (!body.lane || !/^@?[a-zA-Z0-9_-]+$/.test(body.lane) ||
        !body.proposalId || !PROPOSAL_ID_RE.test(body.proposalId))) {
      return sendJson(res, 400, { ok: false, error: "Expected a valid lane and proposalId" });
    }
    let lane = body.lane ?? body.laneId ?? (owner ? "vibesquad" : caller.lane);
    if (typeof teamId !== "string" || typeof lane !== "string" || !lane.trim()) {
      return sendJson(res, 400, { ok: false, error: "Invalid team or lane" });
    }
    const teamScope = body.scope === "team";
    if (teamScope && !owner) return sendJson(res, 403, { ok: false, error: "forbidden" });
    if (teamScope && (!read || dispatchCheck || body.id !== undefined || !TEAM_ID.test(teamId))) {
      return sendJson(res, 400, { ok: false, error: "Expected a team proposal list request" });
    }
    if (!owner) {
      // Registry lookup treats team as a preference. Bind it first, then allow the lane's Buddy/lead or the Squad's Overlord.
      teamId = bindAgentTeam(caller, teamId, "proposals");
      assertAgentOnLane(caller, { teamId, lane }, rootDir, ["brainstorm", "lead"], "proposals");
      if (caller.overlord === true) {
        const teams = loadTeamsRegistry(rootDir, { rewriteBom: false });
        const hit = findLaneInRegistry(lane, teams, teamId);
        if (hit && sameId(hit.team.id, teamId)) {
          lane = hit.lane.id;
        } else if (sameId(lane, caller.lane)) {
          lane = caller.lane;
        } else {
          return sendJson(res, 403, { ok: false, error: `proposals: unknown lane "${lane}" in Squad "${teamId}"` });
        }
      } else {
        lane = caller.lane; // Never use an alias or the request's spelling as an artifact directory.
      }
      if (!TEAM_ID.test(teamId) || !TEAM_ID.test(lane)) {
        return sendJson(res, 400, { ok: false, error: "Invalid team or lane" });
      }
    } else {
      const teams = loadTeamsRegistry(rootDir, { rewriteBom: false });
      const registry = loadRegistry(teams);
      const resolved = resolveRegistryTeam(registry, teamId);
      const scopedTeam = resolved.kind === "found" ? resolved.team : undefined;
      const list = read && !dispatchCheck && body.id === undefined;
      const deskAlias = list && scopedTeam && (lane === "_desk" || sameId(lane, scopedTeam.id)) &&
        !scopedTeam.lanes?.some(item => sameId(item.id, lane));
      const hit = teamScope || deskAlias ? null : findLaneInRegistry(lane, teams, teamId);
      if (hit && teamId && !sameId(teamId, hit.team.id) && !sameId(teamId, hit.team.name)) {
        return sendJson(res, 400, { ok: false, error: "Lane belongs to another Squad" });
      }
      if (hit) {
        teamId = hit.team.id;
        lane = hit.lane.id;
      }
      if ((teamId && !TEAM_ID.test(teamId)) || (!TEAM_ID.test(lane) && !(dispatchCheck && lane.startsWith("@")))) {
        return sendJson(res, 400, { ok: false, error: "Invalid team or lane" });
      }
      if (teamScope || deskAlias) {
        if (registry.faulted) return sendJson(res, 409, { ok: false, error: "Ambiguous registry" });
        if (!scopedTeam) return sendJson(res, 404, { ok: false, error: "Unknown Squad" });
        const hub = scopedTeam.lanes?.find(item => !isRemovedLane(item) && isHubLane(scopedTeam, item));
        const hubId = hub?.id ?? scopedTeam.id;
        if (teamScope) return listTeamProposals(req, res, scopedTeam, hubId, rootDir);
        teamId = scopedTeam.id;
        lane = hubId;
      }
    }

    // Only the registry selects the checkout. No request-supplied baseDir.
    if (dispatchCheck) {
      if (lane.startsWith("@")) return sendJson(res, 400, { ok: false, error: "Unknown lane handle" });
      const result = assertAuthorizedPromise(teamId, lane, body.proposalId, rootDir);
      return sendFor(req, res, 200, { ok: true, ...result }, rootDir);
    }
    if (read) {
      const doc = readLaneProposals(teamId, lane, rootDir);
      if (doc.unreadable) return sendJson(res, 409, { ok: false, error: doc.error, code: "PROPOSALS_UNREADABLE", unreadable: true });
      const stage = proposalStage(doc, teamId, rootDir);
      if (body.id === undefined) {
        return sendFor(req, res, 200, { ok: true, ...doc, stage, proposals: doc.proposals.map(withAuthorizationState) }, rootDir);
      }
      const proposal = doc.proposals.find((record) => record.id === body.id);
      if (!proposal) return sendJson(res, 404, { ok: false, error: "Unknown proposal id", code: "PROPOSAL_NOT_FOUND" });
      return sendFor(req, res, 200, { ok: true, laneId: doc.laneId, stage, proposal: withAuthorizationState(proposal) }, rootDir);
    }

    const { action, proposalId, patch } = body;
    const actor = owner ? { kind: "owner", id: "owner" } : { kind: "agent", id: caller.id, role: caller.role };
    const reconcile = proposal => scheduler.reconcilePromiseWork(teamId, lane, proposal, {
      rootDir, homeDir: opts.homeDir, appendLog: opts.appendLog, releaseWorkersFn: opts.releaseWorkersFn,
      backend: opts.backend ?? sharedRunnerBackend(),
    });
    if (apply) {
      const { proposal, receipt, doc } = applyToProposal(teamId, lane, body, actor, rootDir);
      if (body.correction) await reconcile(proposal);
      return sendJson(res, 200, { ok: true, proposalId: proposal.id,
        stage: body.correction ? proposalStage(doc, teamId, rootDir) : "captured",
        ...(body.revision !== undefined || body.targetSha ? { receipt } : {}) });
    }
    if (authAction) {
      const change = authAction === "authorize" ? authorizeProposalBuild : revokeProposalBuild;
      const { proposal, authorizationState, doc } = change(teamId, lane, body, actor, rootDir);
      appendVsLogEntry({
        teamId, laneId: doc.laneId, agent: "you", type: "you",
        text: `Proposal ${proposal.id} ${authAction} revision ${proposal.buildAuthorization.revision} in ${doc.laneId}`,
        refs: [`proposal:${proposal.id}`],
      });
      return sendFor(req, res, 200, {
        ok: true, proposal: { ...proposal, authorizationState }, authorizationState, stage: proposalStage(doc, teamId, rootDir), doc,
      }, rootDir);
    }
    if (!owner && ((action === "upsert-proposal" && OWNER_ONLY_PROPOSAL_STATUSES.includes(patch?.status)) ||
                   (action === "upsert-dissent" && OWNER_ONLY_DISSENT_STATUSES.includes(patch?.status)))) {
      return sendJson(res, 403, { ok: false, error: "Only the owner may set this status", code: "PROPOSAL_OWNER_ONLY" });
    }
    let result;
    switch (action) {
      case "upsert-proposal":
        result = upsertProposal(teamId, lane, patch, actor, rootDir);
        break;
      case "set-promise":
        result = setProposalPromise(teamId, lane, proposalId, patch ?? body.promise, actor, rootDir);
        break;
      case "record-choice":
        result = recordProposalChoice(teamId, lane, proposalId, patch ?? body.choice, actor, rootDir);
        break;
      case "upsert-comparison":
        result = upsertComparison(teamId, lane, proposalId, patch, actor, rootDir);
        break;
      case "upsert-assumption":
        result = upsertAssumption(teamId, lane, proposalId, patch, actor, rootDir);
        break;
      case "upsert-dissent":
        result = upsertDissent(teamId, lane, proposalId, patch, actor, rootDir);
        break;
      case "land-promise":
      case "unland-promise": {
        // idea-3479: lane lead, the Squad's Overlord (role lead) or the owner; a Buddy or worker is refused.
        if (!owner && caller.role !== "lead") {
          return sendJson(res, 403, { ok: false, error: "Only a lane lead, the Overlord or the owner may stamp a Promise landed", code: "PROPOSAL_LANDING_FORBIDDEN" });
        }
        const input = { proposalId, ...(action === "land-promise" && { sha: body.sha, ...(body.part !== undefined && { part: body.part }) }) };
        result = action === "land-promise"
          ? landProposal(teamId, lane, input, actor, rootDir, undefined, opts.landingOpts)
          : unlandProposal(teamId, lane, input, actor, rootDir);
        const l = result.landing;
        (opts.appendLog ?? appendVsLogEntry)({
          teamId, laneId: result.doc.laneId, agent: owner ? "you" : caller.id, type: owner ? "you" : "metric",
          text: l
            ? `Proposal ${result.proposal.id} stamped ${l.kind} at ${l.sha.slice(0, 12)} (revision ${l.revision}) in ${result.doc.laneId}`
            : `Proposal ${result.proposal.id} unland in ${result.doc.laneId}`,
          refs: [`proposal:${result.proposal.id}`],
        }, opts.homeDir ? { homeDir: opts.homeDir } : undefined);
        return sendFor(req, res, 200, { ok: true, proposal: withAuthorizationState(result.proposal), landing: result.landing }, rootDir);
      }
      default:
        return sendJson(res, 400, { ok: false, error: "Unknown proposal action" });
    }
    if (action !== "record-choice" && (result.proposal.status === "superseded" ||
        proposalBuildAuthState(result.proposal) === "stale")) await reconcile(result.proposal);
    return sendFor(req, res, 200, { ok: true, ...result }, rootDir);
  } catch (e) {
    if (sendServerFsError(res, e, "proposals", { status: 503, retryable: true })) return;
    if ([400, 403, 404, 409].includes(e?.statusCode)) {
      return sendJson(res, e.statusCode, { ok: false, error: e.message, code: e.code });
    }
    if (e?.status === 413) return sendJson(res, 400, { ok: false, error: "Proposal payload exceeds 128 KiB" });
    return sendCaughtError(req, res, e, "proposals", { rootDir });
  }
}

async function handleDocDiff(req, res, caller, rootDir, mark) {
  if (caller.kind !== "owner") return sendJson(res, 403, { ok: false, error: "Owner only" });
  if (req.method !== (mark ? "POST" : "GET")) return sendJson(res, 405, { ok: false, error: "Method not allowed" });
  try {
    const input = mark ? await readBody(req) : Object.fromEntries(new URL(req.url, "http://x").searchParams);
    const { lane, team = "", doc } = input ?? {};
    if (typeof lane !== "string" || !lane.trim() || typeof team !== "string") {
      return sendJson(res, 400, { ok: false, error: "Invalid team, lane or document" });
    }
    const hit = findLaneInRegistry(lane, loadTeamsRegistry(rootDir), team);
    if (hit && team && !sameId(team, hit.team.id) && !sameId(team, hit.team.name)) {
      return sendJson(res, 400, { ok: false, error: "Lane belongs to another Squad" });
    }
    // As on /proposals, owners can open documents before the lane is registered.
    const teamId = hit?.team.id ?? (team || "vibesquad");
    const laneId = hit?.lane.id ?? lane;
    validateDocTarget(teamId, laneId, doc);
    const result = { ok: true, teamId, laneId, doc };
    let content;
    if (doc === "brief") content = readBrainstormSummary(laneId, rootDir, { teamId }).content;
    else if (doc === "spec") content = readLaneSpec(teamId, laneId, rootDir).content;
    else {
      content = readLaneProposals(teamId, laneId, rootDir);
      if (content.unreadable) return sendJson(res, 409, { ok: false, error: content.error, code: "PROPOSALS_UNREADABLE" });
    }
    if (mark) {
      const { readAt, contentHash, truncated } = markDocRead(teamId, laneId, doc, content);
      return sendJson(res, 200, { ...result, readAt, contentHash, truncated });
    }
    const watermark = readDocWatermark(teamId, laneId, doc);
    return sendJson(res, 200, { ...result, ...diffSinceRead(doc, content, watermark) });
  } catch (e) {
    return sendCaughtError(req, res, e, "doc-diff", { rootDir });
  }
}

function handleLessons(req, res, caller, rootDir) {
  if (caller.kind !== "owner" && (caller.kind !== "agent" || testerDeviceOf(req))) {
    return sendJson(res, 403, { ok: false, error: "Forbidden" });
  }
  if (req.method !== "GET") return sendJson(res, 405, { ok: false, error: "Method not allowed" });
  try {
    const q = new URL(req.url, "http://x").searchParams;
    const limit = q.has("limit") ? Number(q.get("limit")) : undefined;
    const lessons = readLessons({ category: q.get("category"), query: q.get("query"), limit });
    return sendFor(req, res, 200, { ok: true, lessons }, rootDir);
  } catch (e) {
    return sendCaughtError(req, res, e, "lessons", { rootDir });
  }
}

async function handleBrainstormSummary(req, res, rootDir) {
  try {
    if (req.method === "GET") {
      const q = new URL(req.url, "http://x").searchParams;
      const lane = q.get("lane") || q.get("laneId") || "vibesquad";
      const teamId = q.get("teamId") || q.get("team") || "";
      const s = readBrainstormSummary(lane, rootDir, { teamId });
      // A named project only ever gets its own folder, even when the lane id belongs to another one.
      // Pass the lane as asked: s.laneId was looked up across all projects and may be another project's.
      const cwd = teamId ? projectWorkingDir(teamId, lane, rootDir) : laneWorkingDir("", s.laneId, rootDir);
      // cwd: the folder a never-spawned lane (a Squad hub with no agents yet) starts in; null when the registry names none that exists.
      // idea-249 M2: the lane cwd is a host path: the owner's UI only (s.path is repo-relative and stays).
      return sendFor(req, res, 200, { ok: true, laneId: s.laneId, path: s.path, content: s.content, revision: contentRevision(s.content), cwd }, rootDir);
    }
    if (req.method === "POST" || req.method === "PUT") {
      const body = await readCleanBody(req);
      const lane = body.laneId || body.lane || "vibesquad";
      const teamId = String(body.teamId || body.team || "");
      const content = String(body.content ?? "");
      // X1c: an agent writes only its own lane's brief (as its Buddy or lead), or any lane of its Squad as the Overlord.
      const caller = agentCaller(req);
      if (caller) assertAgentOnLane(caller, { teamId, lane }, rootDir, ["brainstorm", "lead"], "brainstorm-summary");
      if (content.length >= 20_000) {
        return sendJson(res, 400, { ok: false, error: `Summary is ${content.length} chars; must be < 20000 chars (~5k tokens)` });
      }
      // Like teams.json: a write that sends the revision it read gets 409 if the brief changed since.
      if (body.revision !== undefined) {
        const cur = readBrainstormSummary(lane, rootDir, { teamId });
        const revision = contentRevision(cur.content);
        if (body.revision !== revision) return sendJson(res, 409, { ok: false, error: "brief changed", content: cur.content, revision });
      }
      const s = writeBrainstormSummary(lane, content, rootDir, { teamId });
      return sendFor(req, res, 200, { ok: true, laneId: s.laneId, path: s.path, content: s.content, revision: contentRevision(s.content), ...(s.fallback ? { fallback: true } : {}) }, rootDir);
    }
    res.statusCode = 405;
    res.end();
  } catch (e) {
    if (sendServerFsError(res, e, "brainstorm-summary")) return; // idea-249: an fs fault names the host path; log it, answer generic
    sendJson(res, e?.status === 403 ? 403 : 400, { ok: false, error: String(e?.message ?? e) });
  }
}

function logCloseFields(close, dupOf) {
  return close?.closed ? { closes: [close.id], ...(dupOf ? { duplicateOf: dupOf } : {}) } : {};
}

const supersessionQueues = new Map();

async function queueLogSupersession(input) {
  const key = `${input.homeDir ?? ""}\0${String(input.teamId).toLowerCase()}`;
  // Appends enter this queue in log order, so overlapping asks cannot compete to withdraw the same priors.
  const prev = supersessionQueues.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => supersedeLogAsks(input));
  supersessionQueues.set(key, next);
  try {
    return await next;
  } finally {
    if (supersessionQueues.get(key) === next) supersessionQueues.delete(key);
  }
}

async function supersedeLogAsks({ entry, decisionId, replaces, caller, owner, teamId, homeDir, backend, teams, appendLog = appendVsLogEntry }) {
  const slotPriors = new Map();
  const warnings = [];
  let slotUpdate;
  if (entry.slot) {
    try {
      const selectedTeams = teams.filter((team) => sameId(team.id, teamId));
      const items = await collectOpenDecisions({ teams, selectedTeams, agents: await backend.listAgents(), homeDir, maxItems: Infinity });
      const current = items.findIndex((item) => item.id === decisionId);
      if (current < 0) throw new Error("new ask is no longer open");
      // Open items follow log order for equal timestamps. Stop at the new ask so a concurrent ask is never a prior.
      for (const item of items.slice(0, current)) {
        if (item.slot === entry.slot) slotPriors.set(item.id, item);
      }
    } catch {
      warnings.push(`slot "${entry.slot}": could not find prior open asks`);
    }
  }
  const priorIds = new Set(slotPriors.keys());
  if (replaces) priorIds.add(replaces);
  for (const id of priorIds) {
    const release = claimDecision(id);
    if (!release) {
      warnings.push(`${id} stayed open: the card is being handled on the Decision Desk`);
      continue;
    }
    try {
      const close = await resolveLogClose({ caller, owner, type: "decision", closes: id, dupOf: decisionId, teamId, homeDir, backend, teams });
      if (close.closed) {
        await recordDecisionSupersession({
          teamId,
          homeDir,
          closedId: close.id,
          supersededBy: decisionId,
          agent: entry.agent,
          as: close.as,
        });
        appendLog({
          teamId, laneId: entry.lane, agent: entry.agent, type: "decision", text: `duplicate of ${decisionId}`,
          supersededBy: decisionId,
          ...logCloseFields(close, decisionId),
        }, { homeDir });
        if (slotPriors.has(id)) slotUpdate = addSlotPredecessor(slotUpdate, slotPriors.get(id));
      } else if (close.reason !== LOG_CLOSE_NOT_OPEN) {
        warnings.push(`${id} stayed open: ${close.reason}`);
      }
    } catch {
      warnings.push(`${id} stayed open: the server could not complete the duplicate withdrawal`);
    } finally {
      release();
    }
  }
  return { warnings, slotUpdate };
}

async function handleVsLog(req, res, opts = {}, rootDir) {
  try {
    if (req.method === "GET") {
      const q = new URL(req.url, "http://x").searchParams;
      const team = q.get("team") || q.get("teamId") || "vibesquad";
      const lane = q.get("lane") || q.get("laneId") || team;
      if (!TEAM_ID.test(team) || !TEAM_ID.test(lane)) return sendJson(res, 400, { ok: false, error: "bad team/lane" });
      const baseHome = process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
      const file = join(baseHome, "logs", `${team}--${lane}.jsonl`);
      if (!existsSync(file)) return sendJson(res, 200, { ok: true, entries: [] });
      const entries = (await tailLines(file, 100))
        .map((l) => {
          try {
            return JSON.parse(l);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
      return sendJson(res, 200, { ok: true, entries });
    }
    if (req.method === "POST") {
      const body = await readCleanBody(req);
      // X1c: a verified agent is attributed by the server (never the body), with the worker/digest/lead rules.
      const caller = agentCaller(req);
      const requestedTeam = (caller ? bindAgentTeam(caller, body.teamId || body.team, "vs-log") : body.teamId || body.team) || "vibesquad"; // idea-176
      const laneId = logLane(caller, body.laneId || body.lane || requestedTeam, body.type || "metric");
      if (body.reviewOverrideAsk === true) {
        return sendJson(res, 400, { ok: false, error: "Reviews never need the owner; fix and spawn the next Review instead of setting reviewOverrideAsk." });
      }
      if (!TEAM_ID.test(String(requestedTeam)) || !TEAM_ID.test(String(laneId))) return sendJson(res, 400, { ok: false, error: "bad team/lane" });
      const type = body.type || "metric";
      const slot = validateNeedsYouSlot(body.slot);
      const replaces = typeof body.replaces === "string" ? body.replaces.trim() : "";
      if (body.replaces !== undefined && !DECISION_ID_RE.test(replaces)) throw new Error("replaces must be a Decision Desk id");
      const supersedes = Boolean(slot || replaces);
      if (supersedes && type !== "needs-you") throw new Error("slot and replaces apply to needs-you entries only");
      const teams = supersedes ? loadTeamsRegistry(rootDir) : undefined;
      const teamId = teams?.find((team) => sameId(team.id, requestedTeam))?.id ?? requestedTeam;
      const hasCloses = body.closes != null && body.closes !== "";
      const rawDupOf = body.duplicateOf ?? body.dupOf;
      const dupOf = rawDupOf != null && rawDupOf !== "" ? validateDuplicateOf(rawDupOf, body.closes) : "";
      if (dupOf && (type !== "decision" || !hasCloses)) {
        return sendJson(res, 400, { ok: false, error: "duplicateOf applies to decision entries with closes only" });
      }
      const text = String(body.text ?? (type === "needs-you" ? body.summary : "") ?? "").trim()
        || (type === "decision" && hasCloses ? (dupOf ? `duplicate of ${dupOf}` : "withdrawn") : "");
      if (!text) return sendJson(res, 400, { ok: false, error: "empty text" });
      const isVerifiedOwner = caller === null && callerOf(req)?.kind === "owner";
      const ownerCloseAgent = () => {
        const name = String(loadUserSettings(opts.homeDir).userName ?? "").trim();
        return name && !isRunnerId(name) ? name : "you";
      };
      const who = caller
        ? agentLogFields(caller, { type, refs: body.refs, closes: body.closes })
        : { agent: ((hasCloses || supersedes) && isVerifiedOwner) ? ownerCloseAgent() : (body.agent || body.agentId || loadUserSettings().userName), type, refs: body.refs };
      if (supersedes && !caller && !isVerifiedOwner) throw forbidden("superseding asks requires a verified agent or owner");
      const reviewOverrideAuthority = await resolveReviewOverrideAuthority(caller, req, { type: who.type, teamId, backend: opts.backend, rootDir });
      // G2 / idea-1674: `closes` (decision only; verified agent or verified owner) is checked against the open items before anything is written.
      const close = hasCloses
        ? await resolveLogClose({ caller, owner: isVerifiedOwner, type: who.type, closes: body.closes, dupOf, teamId, homeDir: opts.homeDir, backend: opts.backend ?? sharedRunnerBackend(), teams: loadTeamsRegistry(rootDir) })
        : null;
      await drainedFeedbackGate(caller, who.type, text, opts.backend); // idea-476: a drain is only logged once the lane holds nothing
      const rec = await digestLogRecord(caller, who.type, text, opts.backend); // idea-883: text + server-attested reviewer verdict
      // A close takes the card's Desk claim (the owner's Answer holds it while running), so a close cannot race an
      // in-flight Desk answer. Taken after the last await before the append, so append runs with no interleaving.
      const releaseClose = close?.closed ? claimDecision(close.id) : () => {};
      if (!releaseClose) return sendJson(res, 409, { ok: false, error: `the owner is answering ${close.id} on the Decision Desk right now; nothing was logged, retry in a moment` });
      const appendLog = opts.appendLog ?? appendVsLogEntry;
      let resEntry;
      try {
        resEntry = appendLog({
          teamId,
          laneId,
          agent: who.agent,
          type: who.type,
          text: rec.text,
          verdict: rec.verdict,
          refs: who.refs,
          plan: body.plan, // idea-454: validated + auto-filled in appendVsLogEntry (handoff/done only)
          pass: rec.isolated ? false : body.pass === true,
          summary: body.summary,
          decides: body.decides,
          do: body.do,
          alt: body.alt,
          kind: body.kind,
          gate: body.gate,
          action: body.action,
          slot,
          replaces: replaces || undefined,
          // Two identical asks logged in the same millisecond still need different Desk IDs.
          askNonce: supersedes ? randomUUID() : undefined,
          ...logCloseFields(close, dupOf),
          reviewOverrideAuthority,
        }, { homeDir: opts.homeDir });
      } finally {
        releaseClose();
      }
      // G2: a needs-you answer names its Decision Desk id (so the asker can close it); a close says what it did.
      const decisionId = resEntry.entry?.type === "needs-you" ? logItemId(teamId, resEntry.entry) : undefined;
      const { warnings, slotUpdate } = supersedes && decisionId
        ? await queueLogSupersession({ entry: resEntry.entry, decisionId, replaces, caller, owner: isVerifiedOwner, teamId, homeDir: opts.homeDir, backend: opts.backend ?? sharedRunnerBackend(), teams, appendLog })
        : {};
      const entry = slotUpdate ? { ...resEntry.entry, slotUpdate } : resEntry.entry;
      const warning = needsYouWarnings(resEntry.entry?.type, resEntry.entry?.text, resEntry.entry).join("; ");
      return sendJson(res, 200, { ok: true, entry, ...(decisionId ? { decisionId } : {}), ...(entry?.chatFyi ? { note: NEEDS_YOU_NO_CARD_NOTICE } : {}), ...(warning ? { warning } : {}), ...(close ? { close } : {}), ...(warnings?.length ? { warnings } : {}) }); // idea-242 L1: no host log path in the answer
    }
    res.statusCode = 405;
    res.end();
  } catch (e) {
    if (sendServerFsError(res, e, "vs-log")) return; // idea-249: an fs fault names the host path; log it, answer generic
    sendJson(res, e?.status === 403 || e?.status === 409 || e?.status === 503 ? e.status : 400, { ok: false, error: String(e?.message ?? e) });
  }
}

const ownerActionForbiddenMetrics = createWindowLimiter({ max: 10 });
const ownerActionStaleMetrics = createWindowLimiter({ max: 10 });
const isOwnerActionCardId = (id) => typeof id === "string" && id.startsWith("ny-") && DECISION_ID_RE.test(id);

function logOwnerActionRefusal({ teamId, laneId, homeDir }, { verb, cardId, code, caller }) {
  try {
    appendVsLogEntry({
      teamId, laneId, type: "metric", agent: caller,
      text: `Owner action refused (${code})`,
      actionRefusal: { verb, cardId, code, caller },
    }, { homeDir });
  } catch (error) {
    console.warn("[vibesquad] owner action refusal log failed:", error);
  }
}

async function handleOwnerAction(req, res, caller, rootDir, opts, run) {
  // Like proposal authorization, this uses the verified caller from the common auth gate.
  if (caller.kind !== "owner") {
    const code = "OWNER_ACTION_FORBIDDEN";
    if (caller.kind === "agent" && ownerActionForbiddenMetrics.take()) {
      const input = run
        ? await readBody(req, 4096).catch(() => null)
        : { cardId: new URL(req.url, "http://x").searchParams.get("cardId") };
      logOwnerActionRefusal({ teamId: caller.team, laneId: caller.lane, homeDir: opts.homeDir }, {
        verb: typeof input?.verb === "string" && /^[a-zA-Z0-9_-]{1,64}$/.test(input.verb) ? input.verb : null,
        cardId: isOwnerActionCardId(input?.cardId) ? input.cardId : null,
        code, caller: caller.id,
      });
    }
    return sendJson(res, 403, { ok: false, code, error: "owner action requires the owner" });
  }
  if (req.method !== (run ? "POST" : "GET")) return sendJson(res, 405, { ok: false, error: "method not allowed" });
  if (run && !/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
    return sendJson(res, 415, { ok: false, error: "content-type must be application/json" });
  }

  let release;
  try {
    const input = run
      ? validateOwnerActionApproval(await readBody(req, 4096))
      : { cardId: new URL(req.url, "http://x").searchParams.get("cardId") };
    const { cardId } = input;
    if (!isOwnerActionCardId(cardId)) {
      return sendJson(res, 400, { ok: false, error: "expected a log decision cardId" });
    }
    if (run) {
      release = claimDecision(cardId);
      if (!release) return sendJson(res, 409, { ok: false, error: "owner action in progress" });
    }
    const teams = loadTeamsRegistry(rootDir);
    const backend = opts.backend ?? sharedRunnerBackend();
    const agents = await backend.listAgents();
    const items = await collectOpenDecisions({ teams, agents, homeDir: opts.homeDir, maxItems: Infinity });
    const card = items.find((item) => item.id === cardId && item.source === "log" && item.action);
    if (!card) {
      const supersededMap = await collectSupersededDecisions({ teams, agents, homeDir: opts.homeDir });
      const supTarget = resolveSupersededTarget(cardId, supersededMap);
      if (supTarget) {
        const targetOpen = items.some((item) => item.id === supTarget && item.source === "log" && Boolean(item.action));
        const targetExistsOpen = targetOpen || items.some((item) => item.id === supTarget);
        return sendJson(res, 409, {
          ok: false,
          code: "DECISION_SUPERSEDED",
          superseded: true,
          supersededBy: supTarget,
          ...(targetOpen ? { currentReplacement: supTarget } : {}),
          error: targetOpen
            ? `decision ${cardId} was superseded by ${supTarget}; answer ${supTarget} instead`
            : targetExistsOpen
              ? `decision ${cardId} was superseded by ${supTarget} (which is not an open owner action card)`
              : `decision ${cardId} was superseded by ${supTarget} (which is already closed)`,
        });
      }
      return sendJson(res, 404, { ok: false, error: "unknown or closed owner action card" });
    }
    if (card.actionFailed) {
      return sendJson(res, 409, { ok: false, code: "OWNER_ACTION_FAILED", error: "Action failed. Dismiss this card and ask the lead to post a new one." });
    }
    if (card.actionStarted) {
      return sendJson(res, 409, { ok: false, code: "OWNER_ACTION_OUTCOME_UNKNOWN", error: "Owner action outcome unknown. Investigate the action or dismiss the card." });
    }
    if (run && input.verb !== card.action.verb) return sendJson(res, 400, { ok: false, error: "verb does not match the card" });

    const prepared = await prepareOwnerAction(card, {
      rootDir, caller, backend, fixtureTargets: opts.ownerActionFixtureTargets, fixtureRun: opts.ownerActionFixtureRun,
    });
    const { preview } = prepared;
    if (!run) return sendJson(res, 200, { ok: true, preview });
    const { verb, targets, previewHash: hash } = preview;
    const logLocation = { teamId: card.squad, laneId: card.lane };
    const storage = { homeDir: opts.homeDir };
    if (input.previewHash !== preview.previewHash) {
      const code = "OWNER_ACTION_STALE";
      if (ownerActionStaleMetrics.take()) {
        logOwnerActionRefusal({ ...logLocation, ...storage }, { verb, cardId, code, caller: "owner" });
      }
      return sendJson(res, 409, { ok: false, code, error: "the live preview changed", preview });
    }

    if (verb === "sweep-apply" && targets.length === 0) {
      return sendJson(res, 409, { ok: false, code: "OWNER_ACTION_NO_TARGETS", error: "There are no eligible paths to delete.", preview });
    }
    prepared.assertRunnable();

    const audit = { verb, targets, hash };
    const auditEntry = {
      ...logLocation,
      agent: String(loadUserSettings(opts.homeDir).userName || "you"),
      refs: [`${DECISION_REF_PREFIX}${cardId}`],
    };
    try {
      appendVsLogEntry({ ...auditEntry, type: "metric", text: `Owner action ${verb} started`, actionAudit: { ...audit, status: "started" } }, storage);
    } catch (error) {
      return sendServerError(res, error, "owner action start audit", { error: "Could not record the owner action start. The action did not run." });
    }

    let result;
    let succeeded = false;
    try {
      result = await prepared.run();
      succeeded = !result?.error;
    } catch (error) {
      console.warn("[vibesquad] owner action execution failed:", error);
      result = { error: "owner action execution failed" };
    }
    let retryReason = succeeded ? prepared.retryReason?.(result) : null;
    if (succeeded && verb === "sweep-apply") {
      const reason = result.outcomes[0]?.reason;
      if ((reason === "live-cwd-unknown" || reason === "sweep-lock-busy") &&
          result.outcomes.every((row) => row.action === "kept" && row.reason === reason)) retryReason = reason;
    }
    const retryable = Boolean(retryReason);
    const status = retryable ? "retryable" : succeeded ? "completed" : "failed";
    let auditWarning;
    try {
      // Only a completed run closes the card through the Decision Desk's decision ref.
      appendVsLogEntry({
        ...auditEntry, type: status === "completed" ? "you" : "metric",
        text: `Owner action ${verb} ${status}`, actionAudit: { ...audit, status, result },
      }, storage);
    } catch (error) {
      console.warn("[vibesquad] owner action result audit failed:", error);
      auditWarning = "Could not record the owner action result. The card cannot be run again.";
    }
    return sendJson(res, succeeded ? 200 : 500, {
      ok: succeeded, result,
      ...(succeeded ? {} : { code: "OWNER_ACTION_FAILED", error: "Action failed. Dismiss this card and ask the lead to post a new one." }),
      ...(auditWarning ? { auditWarning } : {}),
      ...(retryable && !auditWarning ? { retryReason } : {}),
    });
  } catch (error) {
    if (String(error?.code ?? "").startsWith("OWNER_ACTION_")) {
      return sendJson(res, error.status, { ok: false, code: error.code, error: error.message });
    }
    return sendCaughtError(req, res, error, "owner action", { rootDir });
  } finally {
    release?.();
  }
}

async function handleBrainstormRestart(req, res, rootDir) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    return res.end();
  }
  try {
    // X1c: an agent's callerId is the verified id (a lead's own record then decides, as before); the owner keeps today's path.
    const body = bindCallerId(agentCaller(req), await readCleanBody(req), "buddy restart");
    if (body?.agentId != null && body.agentId !== "" && !AGENT_ID_STRICT.test(String(body.agentId))) {
      return sendJson(res, 400, { ok: false, error: "bad agentId" });
    }
    // O5: a denied callerId must not spend a budget slot (a worker could otherwise exhaust it and block real restarts).
    await authorizeBuddyRestartRequest(body, rootDir);
    if (body.reason === "start-brainstorm" || body.agentId === "start-brainstorm") {
      if (overSpawnBudget(res)) return;
    } else {
      // A restart archives the old Buddy and spawns a new one: it spends from both budgets.
      if (overArchiveBudget(res)) return;
      if (overSpawnBudget(res)) return;
    }
    const result = await performBrainstormRestart(body, rootDir);
    // ok:false (e.g. agent-list-unavailable) must not look like success to the UI.
    return sendFor(req, res, result?.ok === false ? 503 : 200, result, rootDir); // idea-249 M3: no host path to an agent
  } catch (e) {
    return sendCaughtError(req, res, e, "buddy restart", { fallback: 400, rootDir }); // idea-249 M3/L2
  }
}

async function handleLeadHandoff(req, res, rootDir, actionOverride) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    return res.end();
  }
  try {
    // Bind the verified caller before performLeadHandoffHttp validates the effective action and checks the caller.
    const body = bindCallerId(agentCaller(req), await readCleanBody(req), "lead-handoff");
    const result = await performLeadHandoffHttp(
      actionOverride ? { ...body, action: actionOverride } : { httpWaitMs: 2000, ...body },
      rootDir,
    );
    const status = result?.status || (result?.accepted ? 202 : 200);
    return sendFor(req, res, status, result, rootDir); // idea-249 M3: packetPath, the successor's cwd/prompt: owner only
  } catch (e) {
    return sendCaughtError(req, res, e, "lead-handoff", { fallback: 400, rootDir }); // idea-249 M3/L2: a 409 floor refusal stays 409
  }
}

/**
 * idea-235 (idea-232 parity) / idea-249: a server-side fault is the server's problem, not the caller's. Node's fs messages
 * (and file-lock's) carry the host path and holder pid, so the detail goes to the server log and the caller gets a generic
 * answer. sendServerError always sends; sendServerFsError sends only for an fs/lock fault (isServerSideFsError) and leaves
 * the handler's own path-free validation text (a 400/403/404 about the caller's input) to the caller. Both return true when
 * they sent the response.
 */
function sendServerError(res, e, what, { status = 500, error = `${what} failed; see the server log`, retryable = false } = {}) {
  console.warn(`[vibesquad] ${what} failed: ${e?.message ?? e}`);
  if (!res.headersSent) sendJson(res, status, { ok: false, error, ...(retryable ? { retryable: true } : {}) });
  return true;
}
function sendServerFsError(res, e, what, opts) {
  return isServerSideFsError(e) ? sendServerError(res, e, what, opts) : false;
}
const INBOX_BUSY = { status: 503, error: "inbox busy or unwritable; retry", retryable: true };

/**
 * idea-249 (fix round): a handler's catch-all that keeps the status of the caller's own mistake. An fs/lock fault is a
 * generic 500 (sendServerError). An error that carries a 4xx status (403 forbidden, 404, 409 refusal, 413 body, a runner's
 * 4xx answer) or a bad JSON body (SyntaxError → 400) keeps its status and text; a plain Error of ours keeps its text at
 * `fallback` when that is a 4xx (the handler's validation). Anything else (system, programming, 5xx runner error) is logged
 * and answered generically. A non-owner caller's text still passes redactHostPaths.
 */
export function sendCaughtError(req, res, e, what, { fallback = 500, rootDir = REPO_ROOT } = {}) {
  if (isServerSideFsError(e)) return sendServerError(res, e, what);
  const st = Number(e?.status);
  const ours = e?.constructor === Error && e.code === undefined;
  const refused = e?.spawnRefused === true;
  const status = st >= 400 && st < 500 ? st : refused ? 409 : e instanceof SyntaxError ? 400 : ours && fallback < 500 ? fallback : 0;
  if (!status) return sendServerError(res, e, what, st >= 500 && st < 600 ? { status: st } : undefined);
  const body = { ok: false, error: redactErrorSecrets(String(e?.message ?? e)) };
  if (status === 409 && ((refused && typeof e?.code === "string") || ["IDEMPOTENCY_CONFLICT", "PROMISE_NOT_AUTHORIZED", "PROMISE_STALE", "TEAM_ASLEEP", "HOLD_CHANGED", "NOT_HELD", "WORK_RUNNING"].includes(e?.code))) {
    body.code = e.code;
    if (e.hold) body.hold = e.hold; // the hold as it is now, so a refused Resume can show it
  }
  if (!res.headersSent) sendFor(req, res, status, body, rootDir);
  return true;
}

const COMMITMENT_WRITER_ROLES = Object.freeze(["lead", "brainstorm"]);

function pickCommitmentPatch(body, { includeRevisionFields = false } = {}) {
  const patch = {};
  const fields = includeRevisionFields
    ? ["title", "kind", "waitReason", "waitNext", "workId", "ref", "sha", "previewRef", "expectedRevision"]
    : ["waitReason", "waitNext", "workId", "ref", "sha", "previewRef", "expectedRevision"];
  for (const field of fields) {
    if (Object.hasOwn(body, field) && body[field] !== undefined) patch[field] = body[field];
  }
  return patch;
}

function canonicalCommitmentLane(teamId, laneId, rootDir) {
  const teams = loadTeamsRegistry(rootDir);
  const hit = findLaneInRegistry(String(laneId ?? ""), teams, String(teamId ?? "")) ?? null;
  if (hit && sameId(hit.team.id, teamId)) return hit.lane.id;
  return String(laneId ?? "").trim();
}

function parseListFilterValues(params, key) {
  const raw = params.getAll(key)
    .flatMap((v) => String(v).split(","))
    .map((v) => v.trim())
    .filter(Boolean);
  if (!raw.length) return undefined;
  return raw.length === 1 ? raw[0] : raw;
}

async function handleCommitments(req, res, caller, rootDir, opts) {
  const agent = caller?.kind === "agent" ? caller : null;
  // Never accept rootDir or baseHome from the HTTP request; ledger root always comes from server opts.homeDir.
  const ledgerOpts = opts?.homeDir ? { rootDir: opts.homeDir } : {};
  // Tier A H1: runtime build stamp is always server-verified, never trusted from HTTP request body.
  const resolveCurrentStampCommit = () => (
    typeof opts?.getCurrentStampCommit === "function"
      ? opts.getCurrentStampCommit()
      : (readBuildStamp(rootDir)?.commit ?? null)
  );
  const resolvePreviewRepoRoot = () => {
    if (opts?.repoRoot) return opts.repoRoot;
    if (existsSync(join(rootDir, ".git"))) return rootDir;
    const stamp = readBuildStamp(rootDir);
    if (typeof stamp?.repo === "string" && stamp.repo.trim()) {
      const repoPath = resolve(stamp.repo.trim());
      return basename(repoPath).toLowerCase() === ".git" ? dirname(repoPath) : repoPath;
    }
    return rootDir;
  };
  try {
    if (req.method === "GET") {
      if (caller?.kind !== "owner" && !agent) {
        return sendJson(res, 403, { ok: false, error: "commitments read requires owner or verified agent" });
      }
      const params = new URL(req.url, "http://x").searchParams;
      let teamId = (params.get("teamId") ?? params.get("team") ?? "").trim();
      let laneId = (params.get("laneId") ?? params.get("lane") ?? "").trim();
      if (agent) {
        teamId = bindAgentTeam(agent, teamId, "commitments");
        laneId = laneId || String(agent.lane ?? "").trim();
        if (!laneId) throw forbidden("commitments: lane is required");
        assertAgentOnLane(agent, { teamId, lane: laneId }, rootDir, ["lead", "brainstorm", "worker"], "commitments");
      }
      laneId = canonicalCommitmentLane(teamId, laneId, rootDir);
      const filter = {};
      const state = parseListFilterValues(params, "state");
      if (state !== undefined) filter.state = state;
      const kind = parseListFilterValues(params, "kind");
      if (kind !== undefined) filter.kind = kind;
      const sourceMsgId = params.get("sourceMsgId");
      if (sourceMsgId !== null && sourceMsgId !== "") filter.sourceMsgId = sourceMsgId;
      const workId = params.get("workId");
      if (workId !== null && workId !== "") filter.workId = workId;
      const openParam = params.get("open");
      if (openParam !== null && openParam !== "") {
        if (openParam === "true" || openParam === "1") filter.open = true;
        else if (openParam === "false" || openParam === "0") filter.open = false;
        else return sendJson(res, 400, { ok: false, code: "COMMITMENT_INVALID", error: "Invalid open filter (use true or false)" });
      }
      const limitParam = params.get("limit");
      if (limitParam !== null && limitParam !== "") {
        const limit = Number(limitParam);
        if (!/^\d+$/.test(limitParam) || !Number.isSafeInteger(limit)) {
          return sendJson(res, 400, { ok: false, code: "COMMITMENT_INVALID", error: "Invalid list limit" });
        }
        filter.limit = limit;
      }
      const commitments = listCommitments({ teamId, laneId }, filter, ledgerOpts);
      return sendJson(res, 200, { ok: true, teamId: teamId.toLowerCase(), laneId: laneId.toLowerCase(), commitments });
    }

    if (req.method === "POST") {
      // Tier A fail-closed role gate BEFORE parsing body so workers/non-coordinators always get 403.
      if (caller?.kind !== "owner") {
        if (!agent) return sendJson(res, 403, { ok: false, error: "commitments write requires owner or lane coordinator" });
        if (!agent.overlord && !COMMITMENT_WRITER_ROLES.includes(agent.role)) {
          return sendJson(res, 403, {
            ok: false,
            error: `commitments: ${agent.id} (${agent.role ?? "worker"}) may not write commitments; coordinator/lead or owner only`,
          });
        }
      }

      const body = await readBody(req);
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return sendJson(res, 400, { ok: false, code: "COMMITMENT_INVALID", error: "Expected JSON object body" });
      }

      let teamId = String(body.teamId ?? body.team ?? (agent ? agent.team : "") ?? "").trim();
      let laneId = String(body.laneId ?? body.lane ?? (agent ? agent.lane : "") ?? "").trim();
      if (agent) {
        teamId = bindAgentTeam(agent, teamId, "commitments");
        if (!laneId) throw forbidden("commitments: lane is required");
        assertAgentOnLane(agent, { teamId, lane: laneId }, rootDir, COMMITMENT_WRITER_ROLES, "commitments");
      }
      laneId = canonicalCommitmentLane(teamId, laneId, rootDir);
      const scope = { teamId, laneId };
      const action = String(body.action ?? "").trim();

      if (action === "add") {
        if (String(body.kind ?? "").trim() === "ask") {
          return sendJson(res, 400, {
            ok: false,
            code: "COMMITMENT_INVALID",
            error: "kind=ask is reserved for owner intake and cannot be created via add",
          });
        }
        const input = {
          kind: body.kind,
          title: body.title,
          sourceMsgId: body.sourceMsgId,
          sourceIndex: body.sourceIndex,
          ...pickCommitmentPatch(body),
        };
        const result = await addCommitment(scope, input, ledgerOpts);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (action === "revise") {
        const result = await reviseCommitment(scope, body.id, pickCommitmentPatch(body, { includeRevisionFields: true }), ledgerOpts);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (action === "transition") {
        const nextState = body.state ?? body.nextState;
        const result = await transitionCommitment(scope, body.id, nextState, pickCommitmentPatch(body), ledgerOpts);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (action === "set") {
        const nextState = body.state ?? body.nextState;
        if (nextState === "ready_to_try") {
          // M2 (idea-3093): reject incompatible title/kind edits when transitioning to ready_to_try.
          if (body.title !== undefined || body.kind !== undefined) {
            return sendJson(res, 400, {
              ok: false,
              code: "COMMITMENT_INVALID",
              error: "Cannot combine title or kind edits with state ready_to_try",
            });
          }
          const readyOpts = {
            ...ledgerOpts,
            getCurrentStampCommit: resolveCurrentStampCommit,
            ...(body.expectedRevision !== undefined ? { expectedRevision: body.expectedRevision } : {}),
          };
          const result = await markReady(scope, body.id, {
            buildRevision: body.buildRevision,
            sha: body.sha,
            previewRef: body.previewRef,
            buildSource: "runtime",
          }, readyOpts);
          return sendJson(res, 200, { ok: true, ...result });
        }
        if (nextState === "superseded") {
          // M2 (idea-3093): reject incompatible title/kind edits when transitioning to superseded.
          if (body.title !== undefined || body.kind !== undefined) {
            return sendJson(res, 400, {
              ok: false,
              code: "COMMITMENT_INVALID",
              error: "Cannot combine title or kind edits with state superseded",
            });
          }
          const supOpts = body.expectedRevision !== undefined
            ? { ...ledgerOpts, expectedRevision: body.expectedRevision }
            : ledgerOpts;
          const result = await supersedeCommitment(scope, body.id, body.supersededBy ?? body.byId, supOpts);
          return sendJson(res, 200, { ok: true, ...result });
        }
        if (nextState === "answered") {
          if (body.title !== undefined || body.kind !== undefined) {
            return sendJson(res, 400, {
              ok: false,
              code: "COMMITMENT_INVALID",
              error: "Cannot combine title or kind edits with state answered",
            });
          }
          const patch = {};
          if (body.note !== undefined) patch.note = body.note;
          if (body.expectedRevision !== undefined) patch.expectedRevision = body.expectedRevision;
          const result = await answerCommitment(scope, body.id, patch, ledgerOpts);
          return sendJson(res, 200, { ok: true, ...result });
        }
        const patch = pickCommitmentPatch(body, { includeRevisionFields: true });
        if (nextState !== undefined) patch.state = nextState;
        const result = await setCommitment(scope, body.id, patch, ledgerOpts);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (action === "hold") {
        const result = await holdCommitment(scope, body.id, pickCommitmentPatch(body), ledgerOpts);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (action === "release") {
        const patch = pickCommitmentPatch(body);
        if (body.state !== undefined) patch.state = body.state;
        const result = await releaseCommitment(scope, body.id, patch, {
          ...ledgerOpts,
          getCurrentStampCommit: resolveCurrentStampCommit,
        });
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (action === "supersede") {
        const supOpts = body.expectedRevision !== undefined
          ? { ...ledgerOpts, expectedRevision: body.expectedRevision }
          : ledgerOpts;
        const result = await supersedeCommitment(scope, body.id, body.byId ?? body.supersededBy, supOpts);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (action === "split") {
        if (
          Array.isArray(body.children)
          && body.children.some(
            (child) => child && typeof child === "object" && !Array.isArray(child) && String(child.kind ?? "").trim() === "ask",
          )
        ) {
          return sendJson(res, 400, {
            ok: false,
            code: "COMMITMENT_INVALID",
            error: "kind=ask is reserved for owner intake and cannot be created via split",
          });
        }
        const splitOpts = body.expectedRevision !== undefined
          ? { ...ledgerOpts, expectedRevision: body.expectedRevision }
          : ledgerOpts;
        const children = Array.isArray(body.children)
          ? body.children.map((child) => (
              child && typeof child === "object" && !Array.isArray(child)
                ? { kind: child.kind, title: child.title, ...pickCommitmentPatch(child) }
                : child
            ))
          : body.children;
        const result = await splitCommitment(scope, body.id, children, splitOpts);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (action === "markReady" || action === "mark-ready" || action === "mark_ready") {
        const readyOpts = {
          ...ledgerOpts,
          getCurrentStampCommit: resolveCurrentStampCommit,
          ...(body.expectedRevision !== undefined ? { expectedRevision: body.expectedRevision } : {}),
        };
        const result = await markReady(scope, body.id, {
          buildRevision: body.buildRevision,
          sha: body.sha,
          previewRef: body.previewRef,
          buildSource: "runtime",
        }, readyOpts);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (action === "adopt") {
        const adoptOpts = body.expectedRevision !== undefined
          ? { ...ledgerOpts, expectedRevision: body.expectedRevision }
          : ledgerOpts;
        const result = await adoptCommitment(scope, body.id, adoptOpts);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (action === "answered") {
        const patch = {};
        if (body.note !== undefined) patch.note = body.note;
        if (body.expectedRevision !== undefined) patch.expectedRevision = body.expectedRevision;
        const result = await answerCommitment(scope, body.id, patch, ledgerOpts);
        return sendJson(res, 200, { ok: true, ...result });
      }
      if (action === "use_for_me" || action === "useForMe") {
        if (caller?.kind !== "owner") {
          return sendJson(res, 403, { ok: false, error: "use_for_me requires the owner" });
        }
        const project = typeof body.project === "string" && body.project.trim() ? body.project.trim() : teamId;
        if (!playable.isValidProjectSlug(project)) {
          return sendJson(res, 400, { ok: false, code: "INVALID_PROJECT", error: "Invalid project slug" });
        }
        const result = await useCommitmentForMe({
          teamId,
          laneId,
          commitmentId: body.id,
          project,
          repoRoot: resolvePreviewRepoRoot(),
          root: opts?.scratchRoot,
          home: opts?.homeDir,
          build: opts?.previewBuild,
          startPreviewFn: opts?.startPreview,
          versionId: body.versionId,
        });
        return sendJson(res, 200, result);
      }
      if (action === "flip_back" || action === "flipBack") {
        if (caller?.kind !== "owner") {
          return sendJson(res, 403, { ok: false, error: "flip_back requires the owner" });
        }
        const project = typeof body.project === "string" && body.project.trim() ? body.project.trim() : teamId;
        if (!playable.isValidProjectSlug(project)) {
          return sendJson(res, 400, { ok: false, code: "INVALID_PROJECT", error: "Invalid project slug" });
        }
        const expectedTryOpId = typeof body.tryOpId === "string" && body.tryOpId.trim()
          ? body.tryOpId.trim()
          : (typeof body.expectedTryOpId === "string" && body.expectedTryOpId.trim() ? body.expectedTryOpId.trim() : null);
        const expectedPreviewId = typeof body.previewId === "string" && body.previewId.trim()
          ? body.previewId.trim()
          : (typeof body.expectedPreviewId === "string" && body.expectedPreviewId.trim() ? body.expectedPreviewId.trim() : null);
        if (!expectedTryOpId) {
          return sendJson(res, 400, { ok: false, code: "MISSING_TRY_OP_ID", error: "flip_back requires tryOpId" });
        }
        const result = await flipBackCommitment({
          teamId,
          laneId,
          commitmentId: body.id,
          project,
          previousVersionId: body.previousVersionId ?? null,
          expectedVersionId: body.versionId ?? body.expectedVersionId ?? body.installedVersionId ?? null,
          expectedTryOpId,
          expectedPreviewId,
          stopPreview: body.stopPreview !== false,
          repoRoot: resolvePreviewRepoRoot(),
          root: opts?.scratchRoot,
          home: opts?.homeDir,
        });
        return sendJson(res, 200, result);
      }
      if (action === "propose_for_master" || action === "proposeForMaster") {
        const actor = caller?.kind === "owner"
          ? { kind: "owner", id: "owner" }
          : { kind: "agent", id: agent.id, role: agent.role };
        const result = proposeCommitmentForMaster({
          teamId,
          laneId,
          commitmentId: body.id,
          actor,
          rootDir,
          home: opts?.homeDir,
          proposalId: body.proposalId,
          summary: body.summary,
        });
        if (result.proposal.status === "superseded" || proposalBuildAuthState(result.proposal) === "stale") {
          await scheduler.reconcilePromiseWork(teamId, laneId, result.proposal, {
            rootDir,
            homeDir: opts?.homeDir,
            appendLog: opts?.appendLog,
            releaseWorkersFn: opts?.releaseWorkersFn,
            backend: opts?.backend ?? sharedRunnerBackend(),
          });
        }
        return sendJson(res, 200, result);
      }
      return sendJson(res, 400, { ok: false, code: "COMMITMENT_INVALID", error: `Unknown commitment action: ${action || "(missing)"}` });
    }

    return sendJson(res, 405, { ok: false, error: "method not allowed" });
  } catch (e) {
    if (e instanceof CommitmentError) {
      return sendJson(res, e.statusCode || 400, {
        ok: false,
        code: e.code,
        error: e.message,
        ...(e.details !== undefined ? { details: e.details } : {}),
      });
    }
    if (e instanceof PreviewError) {
      const status = e.code === "NO_PREVIEW" || e.code === "SHA_MISMATCH" ? 409 : 400;
      return sendJson(res, status, { ok: false, code: e.code, error: e.message });
    }
    if (e?.status === 403 || e?.status === 400 || e?.status === 404 || e?.status === 409 || e?.status === 413) {
      return sendJson(res, e.status, { ok: false, error: String(e.message ?? e) });
    }
    return sendCaughtError(req, res, e, "commitments", { rootDir });
  }
}

function loadPromiseTeamsConfig(rootDir, opts) {
  if (opts.teamsConfig && typeof opts.teamsConfig === "object") return opts.teamsConfig;
  if (opts.homeDir) {
    const candidate = join(opts.homeDir, "teams.json");
    if (existsSync(candidate)) {
      const res = readJsonFileWithBom(candidate, { label: "teams.json", fallback: null, recordWarning: true });
      return res.ok && res.data && typeof res.data === "object" ? res.data : { teams: [] };
    }
  }
  return readTeamsConfig(rootDir);
}

async function handleTimelinePromises(req, res, caller, rootDir, opts) {
  if (caller.kind !== "owner") return sendJson(res, 403, { error: "timeline promises require owner" });
  if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
  const team = String(new URL(req.url, "http://x").searchParams.get("team") ?? "").trim();
  if (!team) return sendJson(res, 400, { error: "team query parameter is required" });
  if (!isValidTeamId(team)) return sendJson(res, 400, { error: "invalid team" });
  try {
    const backend = opts.backend ?? sharedRunnerBackend();
    let agents = [];
    let workingUnavailable = false;
    try {
      const list = await backend.listAgents();
      if (Array.isArray(list)) agents = list;
      else workingUnavailable = true;
    } catch {
      workingUnavailable = true;
    }
    const teamsConfig = loadPromiseTeamsConfig(rootDir, opts);
    const scope = resolveTimelineScope({
      project: team,
      rootDir,
      homeDir: opts.homeDir,
      repoDir: opts.repoDir,
      teamsConfig,
    });
    const { promises, gitStatus } = await listTimelinePromisesWithGitStatus(team, {
      homeDir: opts.homeDir,
      agents,
      repoDir: scope?.repoDir ?? null,
      backgroundFetch: true,
      ...(opts.gitFn ? { gitFn: opts.gitFn } : {}),
      ...(opts.gitCache ? { gitCache: opts.gitCache } : {}),
      ...(opts.gitFetchFn ? { fetchFn: opts.gitFetchFn } : {}),
      ...(opts.gitNow ? { now: opts.gitNow } : {}),
      ...(opts.gitStaleAfterMs !== undefined ? { staleAfterMs: opts.gitStaleAfterMs } : {}),
      ...(opts.gitFetchIntervalMs !== undefined ? { fetchIntervalMs: opts.gitFetchIntervalMs } : {}),
    });
    return sendFor(req, res, 200, {
      promises,
      ...(workingUnavailable ? { workingUnavailable: true } : {}),
      ...(gitStatus ? { gitStatus } : {}),
    }, rootDir);
  } catch (error) {
    if (error?.code === "TIMELINE_PROMISES_CORRUPT") {
      return sendJson(res, 500, { error: error.message, code: error.code });
    }
    if (error?.status >= 400 && error?.status < 500) {
      return sendJson(res, error.status, { error: error.message, ...(error.code ? { code: error.code } : {}) });
    }
    return sendServerError(res, error, "timeline promises");
  }
}

async function handleScheduler(req, res, path, caller, rootDir, opts) {
  const agentRead = caller.kind === "agent" && req.method === "GET" && isSchedulerAgentReadPath(path);
  if (caller.kind !== "owner" && !agentRead) return sendJson(res, 403, { error: "scheduler requires owner" });
  const route = path.slice(SCHEDULER_PATH.length);
  const ok = data => sendFor(req, res, 200, { ok: true, ...data }, rootDir);
  const storage = { rootDir, homeDir: opts.homeDir };
  try {
    if (route === "/waves" || route.startsWith("/waves/")) {
      const mig = scheduler.getWaveMigrationStatus(storage);
      if (!mig.ok) {
        return sendJson(res, 503, { ok: false, code: mig.code ?? "WAVE_MIGRATION_FAILED", error: mig.error ?? "Wave state migration failed" });
      }
      const m = route.match(/^\/waves\/([^/]+)/);
      const projectKey = m ? decodeURIComponent(m[1]).toLowerCase() : null;
      if (projectKey && mig.conflicts?.[projectKey]) {
        const c = mig.conflicts[projectKey];
        return sendJson(res, 409, { ok: false, code: c.code ?? "WAVE_STORE_CONFLICT", error: c.message ?? "Wave store conflict" });
      }
      if (projectKey && mig.pending?.[projectKey]) {
        return sendJson(res, 409, { ok: false, code: "WAVE_MIGRATION_REQUIRED", error: `Legacy wave file for ${projectKey} has not been migrated yet` });
      }
    }
    const makeServerSpawnWorker = (backend) => opts.spawnWorker ?? (async (args) => {
      const { VS_TOOLS, createContext } = await import("./mcp/tools.mjs");
      const env = opts.homeDir ? { ...process.env, VIBESQUAD_HOME: opts.homeDir } : process.env;
      const ctx = createContext({
        env,
        rootDir,
        cwd: args.cwd ?? rootDir,
        identity: { team: args.labels?.team, lane: args.labels?.lane },
        withBackend: (_, fn) => fn(backend),
      });
      return VS_TOOLS.spawn_worker.run(ctx, args);
    });
    const resolvedBootId = typeof opts.getBootId === "function" ? opts.getBootId() : opts.bootId;
    const waveOpts = {
      ...storage,
      env: {},
      ...(opts.teamsConfig ? { teamsConfig: opts.teamsConfig } : {}),
      ...(opts.authorizePromiseFn ? { authorizePromiseFn: opts.authorizePromiseFn } : {}),
      ...(opts.waveBackend ? { waveBackend: opts.waveBackend } : {}),
      ...(resolvedBootId ? { bootId: resolvedBootId } : {}),
      appendLog: opts.appendLog ?? appendVsLogEntry,
    };
    if (req.method === "GET") {
      const params = new URL(req.url, "http://x").searchParams;
      const requestedProject = String(params.get("project") ?? "").trim();
      const isAgent = caller.kind === "agent";
      const callerTeam = isAgent ? String(caller.team ?? "").trim() : "";
      const isOverlord = isAgent && caller.overlord === true && (!caller.role || caller.role === "lead");
      if (isAgent && !callerTeam) {
        return sendJson(res, 403, { error: `scheduler: ${caller.id} has no Squad; refusing` });
      }
      if (isAgent && !isOverlord && requestedProject && !sameId(requestedProject, callerTeam)) {
        return sendJson(res, 403, { error: `scheduler: ${caller.id} is in Squad "${callerTeam}", not "${requestedProject}"; an agent reads only its own Squad` });
      }
      const scopedProject = isAgent && !isOverlord ? callerTeam : (requestedProject || null);
      const rawVerdictsRev = params.get("verdictsRev");
      const filter = {
        ...storage,
        project: scopedProject,
        lane: params.get("lane"),
        ...(rawVerdictsRev !== null ? { verdictsRev: rawVerdictsRev } : {}),
      };
      if (route === "/slots") return ok(allocator.studioSlots(filter));
      if (route === "/status") return ok(scheduler.schedulerStatus(filter));
      if (route === "/lane-blocked") return ok(scheduler.listLaneBlocked(filter));
      if (route === "/work") return ok({ work: scheduler.listWork(filter) });
      const waveStatusMatch = route.match(/^\/waves\/([^/]+)$/);
      if (waveStatusMatch) {
        const project = decodeURIComponent(waveStatusMatch[1]);
        const st = waveLoop.waveStatus(project, waveOpts) ?? { project, wave: null };
        return sendFor(req, res, 200, st, rootDir);
      }
      const match = route.match(/^\/work\/([^/]+)$/);
      if (match) {
        const work = scheduler.getWork(match[1], storage);
        if (isAgent && !isOverlord && !sameId(work.project, callerTeam)) {
          return sendJson(res, 403, { error: `scheduler: ${caller.id} is in Squad "${callerTeam}", not "${work.project}"; an agent reads only its own Squad` });
        }
        return ok({ work });
      }
    } else if (req.method === "POST") {
      const rawBody = await readBody(req);
      const body = sanitizeBody(rawBody);
      if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) return sendJson(res, 400, { error: "expected object" });
      const backend = opts.backend ?? sharedRunnerBackend();
      const deps = { ...storage, manageSlots: true, authorizePromiseFn: opts.authorizePromiseFn, backend, releaseWorkersFn: opts.releaseWorkersFn,
        appendLog: opts.appendLog ?? appendVsLogEntry };
      const waveUnitAddMatch = route.match(/^\/waves\/([^/]+)\/units\/add$/);
      if (waveUnitAddMatch) {
        const project = decodeURIComponent(waveUnitAddMatch[1]);
        const r = await waveLoop.addWaveUnit(project, body, waveOpts);
        return sendFor(req, res, 200, r, rootDir);
      }
      const waveUnitMatch = route.match(/^\/waves\/([^/]+)\/units\/([^/]+)\/(ok|unok|reset|edit)$/);
      if (waveUnitMatch) {
        const project = decodeURIComponent(waveUnitMatch[1]);
        const unit = decodeURIComponent(waveUnitMatch[2]);
        const action = waveUnitMatch[3];
        if (action === "ok") {
          const r = await waveLoop.setUnitOwnerOk(project, unit, { by: body.by ?? "owner", quote: body.quote, ...(body.at ? { at: body.at } : {}) }, waveOpts);
          return sendFor(req, res, 200, r, rootDir);
        }
        if (action === "unok") {
          const r = await waveLoop.setUnitOwnerOk(project, unit, null, waveOpts);
          return sendFor(req, res, 200, r, rootDir);
        }
        if (action === "reset") {
          const r = await waveLoop.resetWaveUnit(project, unit, { ...waveOpts, branch: body.branch });
          return sendFor(req, res, 200, r, rootDir);
        }
        if (action === "edit") {
          const r = await waveLoop.editWaveUnit(project, unit, body, waveOpts);
          return sendFor(req, res, 200, r, rootDir);
        }
      }
      const waveActionMatch = route.match(/^\/waves\/([^/]+)\/(create|start|remove|tick)$/);
      if (waveActionMatch) {
        const project = decodeURIComponent(waveActionMatch[1]);
        const action = waveActionMatch[2];
        if (action === "create") {
          const r = await waveLoop.createWave({ ...body, project }, waveOpts);
          return sendFor(req, res, 200, r, rootDir);
        }
        if (action === "start") {
          const r = await waveLoop.startWave(project, waveOpts);
          return sendFor(req, res, 200, r, rootDir);
        }
        if (action === "remove") {
          const r = await waveLoop.removeWave(project, { ...waveOpts, backend });
          return sendFor(req, res, 200, r, rootDir);
        }
        if (action === "tick") {
          if (!opts.waveBackend?.dispatch && typeof backend?.hookHost === "function" && !(await backend.hookHost())) {
            return sendJson(res, 409, { ok: false, code: "HOOK_HOST_REQUIRED", error: "scheduler wave tick requires runner spawn guards" });
          }
          const r = await waveLoop.tick(project, {
            ...waveOpts,
            backend,
            spawnWorker: makeServerSpawnWorker(backend),
            ...(body.maxUnits != null ? { maxUnits: body.maxUnits } : {}),
          });
          return sendFor(req, res, 200, r, rootDir);
        }
      }
      const workDispatchMatch = route.match(/^\/work\/([^/]+)\/(dispatch|reset-dispatch)$/);
      if (workDispatchMatch) {
        const workId = decodeURIComponent(workDispatchMatch[1]);
        const action = workDispatchMatch[2];
        if (action === "reset-dispatch") {
          if (!body.attempt) return sendJson(res, 400, { ok: false, error: "attempt is required" });
          const work = scheduler.getWork(workId, storage);
          const d = work?.dispatch;
          if (!d && work?.dispatchReset?.attempt === body.attempt) {
            return sendFor(req, res, 200, { workId, attempt: body.attempt }, rootDir);
          }
          if (d?.attempts?.at(-1)?.id !== body.attempt) {
            return sendJson(res, 409, { ok: false, code: "DISPATCH_STALE", error: "DISPATCH_STALE" });
          }
          try {
            const r = await scheduler.resetDispatch(workId, body.attempt, {
              ...deps,
              manageSlots: false,
              ...(opts.teamsConfig ? { teamsConfig: opts.teamsConfig } : {}),
            });
            return sendFor(req, res, 200, r, rootDir);
          } catch (e) {
            if (e?.status === 409 && e?.spawnRefused && typeof e?.code === "string") {
              return sendJson(res, 409, { ok: false, code: e.code, error: String(e.message ?? e.code) });
            }
            throw e;
          }
        }
        if (body.model || body.provider) return sendJson(res, 400, { ok: false, error: "scheduler dispatch does not accept routing overrides" });
        const cwd = typeof rawBody.cwd === "string" ? rawBody.cwd : "";
        if (!cwd || !body.targetBranch) return sendJson(res, 400, { ok: false, error: "cwd and targetBranch are required" });
        if (typeof backend?.hookHost === "function" && !(await backend.hookHost())) {
          return sendJson(res, 409, { ok: false, code: "HOOK_HOST_REQUIRED", error: "scheduler dispatch requires runner spawn guards" });
        }
        const input = {
          cwd,
          targetBranch: body.targetBranch,
          action: body.action,
          kind: body.kind,
          retryCap: Number(body.retryCap ?? 1),
          stakes: body.stakes,
          stakesReason: body.stakesReason,
          ...(body.runId !== undefined ? { runId: String(body.runId) } : {}),
          ...(resolvedBootId ? { bootId: resolvedBootId } : {}),
        };
        try {
          const r = await scheduler.dispatchUnit(workId, input, {
            ...deps,
            manageSlots: false,
            ...(opts.teamsConfig ? { teamsConfig: opts.teamsConfig } : {}),
            withWaveMutex: waveLoop.withWaveMutex,
            spawnWorker: makeServerSpawnWorker(backend),
          });
          return sendFor(req, res, 200, r, rootDir);
        } catch (e) {
          if (e?.status === 409 && e?.spawnRefused && typeof e?.code === "string") {
            return sendJson(res, 409, { ok: false, code: e.code, error: String(e.message ?? e.code) });
          }
          throw e;
        }
      }
      if (route === "/allocate") return ok(await allocator.allocateSlots(body, deps));
      if (route === "/caps") return ok(await allocator.setStudioCaps(body, deps));
      if (route === "/work") return ok({ work: await scheduler.createWork(body, deps) });
      const workAction = route.match(/^\/work\/([^/]+)\/(block|unblock|evidence-ready|reaction|spend)$/);
      if (workAction) {
        const handlers = { block: allocator.markWorkBlocked, unblock: allocator.unblockWork,
          "evidence-ready": allocator.markExploreEvidenceReady, reaction: allocator.recordOwnerReaction,
          spend: allocator.recordWorkSpend };
        return ok({ work: await handlers[workAction[2]](workAction[1], body, deps) });
      }
      const match = route.match(/^\/work\/([^/]+)\/checkpoint$/);
      if (match) return ok({ work: await scheduler.checkpointWork(match[1], body, deps) });
      const closeMatch = route.match(/^\/work\/([^/]+)\/close$/);
      if (closeMatch) return ok({ work: await scheduler.closeWork(decodeURIComponent(closeMatch[1]), body, deps) });
      const actions = { "/posture": scheduler.setProjectPosture, "/hold": scheduler.holdHere,
        "/unhold": scheduler.unhold, "/resume": scheduler.resumeProject };
      if (Object.hasOwn(actions, route)) {
        const result = await actions[route](body, deps);
        return ok(result.workId ? { work: result } : { project: result });
      }
    } else return sendJson(res, 405, { error: "method not allowed" });
    return sendJson(res, 404, { error: "unknown scheduler route" });
  } catch (e) {
    return sendCaughtError(req, res, e, "scheduler", { rootDir });
  }
}

function sendReviewError(req, res, e, what, rootDir) {
  const code = e?.code;
  const status = ["JUDGMENT_NOT_FOUND", "VERSION_NOT_FOUND", "EVIDENCE_NOT_FOUND"].includes(code) ? 404
    : ["JUDGMENT_NOT_ACTIVE", "VERSION_NOT_READY", "DUPLICATE_VERSION_ID", "VERSION_EXISTS",
      "EVIDENCE_NOT_ACTIVE", "DUPLICATE_EVIDENCE_ID"].includes(code) ? 409
    : (code?.startsWith("INVALID_") && code !== "INVALID_STORE")
      || ["EVIDENCE_DOMAIN_MISMATCH", "DUAL_BUILD_UNAUTHORIZED", "DUAL_BUILD_COST_EXCEEDED"].includes(code) ? 400 : 0;
  if (status) return sendJson(res, status, { ok: false, code, error: e.message });
  return sendCaughtError(req, res, e, what, { rootDir });
}

async function handleEvidence(req, res, path, caller, rootDir, opts) {
  const agent = caller.kind === "agent" ? caller : null;
  if (caller.kind !== "owner" && (!agent || testerDeviceOf(req))) {
    return sendJson(res, 403, { ok: false, error: "evidence requires the owner or a Squad agent" });
  }
  const route = path.slice(EVIDENCE_PATH.length);
  const change = /^\/([^/]+)\/(protect|unprotect)$/.exec(route);
  const single = route !== "/prune" && /^\/[^/]+$/.test(route);
  const read = req.method === "GET";
  if (route && !single && !change && route !== "/prune") return sendJson(res, 404, { ok: false, error: "unknown evidence route" });
  if (read ? change || route === "/prune" : req.method !== "POST" || single) {
    return sendJson(res, 405, { ok: false, error: "method not allowed" });
  }
  const invalid = (code, error) => sendJson(res, 400, { ok: false, code, error });
  try {
    const params = new URL(req.url, "http://x").searchParams;
    const body = read ? Object.fromEntries(params) : await readCleanBody(req);
    if (agent && !read && (change || body.apply === true || body.alternativeMode === "dual-build" || body.dualBuildAuth != null)) {
      return sendJson(res, 403, { ok: false, error: "owner-only" });
    }
    if (!playable.isValidProjectSlug(body.project)) return invalid("INVALID_PROJECT", "Invalid project slug");
    const project = bindAgentTeam(agent, body.project, "evidence");
    const ok = data => sendFor(req, res, 200, { ok: true, project, ...data }, rootDir);
    if (read) {
      const allowed = single ? ["project"] : ["project", "kind", "domain", "objectRef", "versionId", "promiseRef", "fidelity", "status", "protectedOnly"];
      if (params.size !== Object.keys(body).length || Object.keys(body).some(key => !allowed.includes(key))
        || ![undefined, "true", "false"].includes(body.protectedOnly)) {
        return invalid("INVALID_QUERY", "Invalid or repeated evidence parameter");
      }
      if (!single) return ok({ evidence: evidence.listEvidence(project, { ...body, protectedOnly: body.protectedOnly === "true" }, opts) });
    } else if (!route) {
      const input = { ...body, project, createdBy: agent?.id ?? body.createdBy ?? "owner" };
      return ok({ evidence: await evidence.registerEvidence(input, opts) });
    }
    if (route === "/prune") return ok(await evidence.pruneEvidence(project, body, opts));
    let id;
    try { id = decodeURIComponent(single ? route.slice(1) : change[1]); } catch { return invalid("INVALID_EVIDENCE_ID", "Invalid evidenceId"); }
    if (!evidence.isValidEvidenceId(id)) return invalid("INVALID_EVIDENCE_ID", "Invalid evidenceId");
    if (single) {
      const record = evidence.getEvidence(project, id, opts);
      if (!record) return sendJson(res, 404, { ok: false, code: "EVIDENCE_NOT_FOUND", error: "Unknown evidenceId" });
      return ok({ evidence: record });
    }
    const update = change[2] === "protect" ? evidence.protectEvidence : evidence.unprotectEvidence;
    return ok({ evidence: await update(project, id, body.ref, opts) });
  } catch (e) {
    return sendReviewError(req, res, e, "evidence", rootDir);
  }
}

/** GET ?project= -> what the owner can try. POST { project, ref, refresh? } -> build it on its own port;
 * POST { project, stillOff: cardId } -> its recorded fix did not work. Owner only: it runs branch code. */
async function handleTryBuilds(req, res, caller, rootDir, opts) {
  if (caller.kind !== "owner") return sendJson(res, 403, { ok: false, error: "owner-only" });
  const read = req.method === "GET";
  if (!read && req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  try {
    const params = read ? new URL(req.url, "http://x").searchParams : null;
    const body = read ? { project: params.get("project"), q: params.get("q") } : await readCleanBody(req);
    const project = typeof body.project === "string" ? body.project.toLowerCase() : null;
    if (!playable.isValidProjectSlug(project)) return sendJson(res, 400, { ok: false, error: "Invalid project slug" });
    const repoRoot = opts.repoRoot ?? laneWorkingDir(project, project, rootDir);
    if (!repoRoot) return sendJson(res, 404, { ok: false, error: "This project has no folder on this computer." });
    const scope = { project, repoRoot, home: opts.homeDir };
    if (read) return sendJson(res, 200, { ok: true, options: await listTryOptions({ ...scope, query: typeof body.q === "string" ? body.q : "" }) });
    if (typeof body.stillOff === "string") return sendJson(res, 200, { ok: true, reopened: await reopenCardHits(project, body.stillOff, { home: opts.homeDir }) });
    if (body.stop === true) {
      const stopped = await stopTryBuild({ ...scope, ref: body.ref, ...opts.tryPreview });
      return sendJson(res, 200, { ok: true, ...stopped });
    }
    const { state } = await startTryBuild({ ...scope, ref: body.ref, refresh: body.refresh === true, createdBy: "owner", ...opts.tryPreview });
    return sendJson(res, 202, { ok: true, state });
  } catch (e) {
    const status = e?.code === "BAD_REF" ? 400 : [400, 404, 413, 429].includes(e?.status) ? e.status : null;
    return status ? sendJson(res, status, { ok: false, error: e.message }) : sendServerError(res, e, "try builds");
  }
}

async function handleJudgments(req, res, path, caller, rootDir, opts, principal = null) {
  const create = req.method === "POST" && path === JUDGMENTS_PATH;
  const playtest = create && caller.kind === "playtest" && Boolean(principal);
  const read = req.method === "GET";
  const agent = caller.kind === "agent" ? caller : null;
  if (!playtest && caller.kind !== "owner" && (!read || !agent || testerDeviceOf(req))) {
    return sendJson(res, 403, { ok: false, error: read ? "judgments require the owner or a Squad agent" : "owner-only" });
  }
  const route = path.slice(JUDGMENTS_PATH.length);
  const change = /^\/([^/]+)\/(revoke|scope)$/.exec(route);
  if (route && route !== "/summary" && !change) return sendJson(res, 404, { ok: false, error: "unknown judgments route" });
  if (read ? change : req.method !== "POST" || route === "/summary") {
    return sendJson(res, 405, { ok: false, error: "method not allowed" });
  }
  const invalid = (code, error) => sendJson(res, 400, { ok: false, code, error });
  const ok = data => sendFor(req, res, 200, { ok: true, ...data }, rootDir);
  try {
    const params = new URL(req.url, "http://x").searchParams;
    const body = read ? Object.fromEntries(params) : await readCleanBody(req);
    // Dock writes use the resolved Squad and principal. Never spread device-supplied
    // metadata into the ledger or admit a device to the owner's project-only API.
    if (playtest || (create && Object.hasOwn(body, "teamId"))) {
      // isLocalOwner also accepts vs_local. The game must prove possession of the header token.
      if (!principal || !body.teamId || (principal === OWNER_PLAYTEST_LOCAL && !hasLocalTokenHeader(req))) {
        return sendJson(res, 403, { ok: false, error: "Playtest owner access and teamId are required. Open VibeSquad from its launcher or desktop app, or run `vs open`. Agents should use the vs CLI or VibeSquad MCP tools and must not use the owner's token." });
      }
      const { team } = ownerPlaytestTeamFor(body.teamId, rootDir);
      const project = String(team.id).toLowerCase();
      if (body.project !== undefined && body.project !== project) return invalid("INVALID_PROJECT", "Project must match teamId");
      const { objectRef, versionId, kind } = body;
      if (!["keep", "prefer", "protect"].includes(kind)) return invalid("INVALID_KIND", "Invalid playtest judgment");
      if (Object.keys(body).some(k => !["teamId", "project", "objectRef", "versionId", "kind"].includes(k))) {
        return invalid("INVALID_FIELD", "Unknown playtest judgment field");
      }
      const judgment = await judgments.recordJudgment({ project, objectRef, versionId, kind, createdBy: principal }, opts);
      return ok({ judgment });
    }
    if (!playable.isValidProjectSlug(body.project)) return invalid("INVALID_PROJECT", "Invalid project slug");
    const project = bindAgentTeam(agent, body.project, "judgments");
    if (read) {
      const allowed = route ? ["project", "objectRef"] : ["project", "objectRef", "versionId", "kind", "status"];
      if (params.size !== Object.keys(body).length || Object.keys(body).some(key => !allowed.includes(key))) {
        return invalid("INVALID_QUERY", "Unknown or repeated judgment parameter");
      }
      if (route) return ok({ project, ...judgments.getObjectJudgmentSummary(project, body.objectRef, opts) });
      return ok({ project, judgments: judgments.listJudgments(project, body, opts) });
    }
    if (!change) return ok({ judgment: await judgments.recordJudgment({ createdBy: "owner", ...body, project }, opts) });
    let id;
    try { id = decodeURIComponent(change[1]); } catch { return invalid("INVALID_JUDGMENT_ID", "Invalid judgmentId"); }
    if (!judgments.isValidJudgmentId(id)) return invalid("INVALID_JUDGMENT_ID", "Invalid judgmentId");
    const judgment = change[2] === "revoke"
      ? await judgments.revokeJudgment(project, id, opts)
      : await judgments.setJudgmentScope(project, id, body.scope, opts);
    return ok({ judgment });
  } catch (e) {
    return sendReviewError(req, res, e, "judgments", rootDir);
  }
}

// M3b1 (@Dra): owner-only mock artifact routes over server/mock-artifacts-routes.mjs. Body capped at ~600KB (512KB mock + JSON slack).
let mockSeatDispatch = null;
const MOCK_ARTIFACTS_PATH = "/__vibesquad/mock-artifacts";
const MOCK_BODY_BYTES = 600 * 1024;
async function handleMockArtifacts(req, res, path, caller, rootDir, opts) {
  if (caller.kind !== "owner") return sendJson(res, 403, { ok: false, error: "mock artifacts require the owner" });
  const route = path.slice(MOCK_ARTIFACTS_PATH.length);
  const m = /^\/([^/]+)(?:\/(versions|pin|riff))?$/.exec(route);
  const read = req.method === "GET";
  if (!read && req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  const send = r => sendJson(res, r.status, r.status < 400 ? { ok: true, ...r.body } : { ok: false, ...r.body });
  try {
    const q = new URL(req.url, "http://x").searchParams;
    const raw = read ? {} : await readBody(req, MOCK_BODY_BYTES);
    const body = sanitizeBody(raw);
    const project = read ? q.get("project") : body.project;
    if (!playable.isValidProjectSlug(project)) return sendJson(res, 400, { ok: false, error: "INVALID_PROJECT", message: "Invalid project slug" });
    const o = { homeDir: opts.homeDir };
    // sanitizeBody strips `title` (an internal lane key), so take the mock title from the raw body; addVersion validates it.
    // @Dra L2: pasted/imported HTML is always createdBy "import" on the server; never accept createdBy from the client.
    const meta = { title: raw?.title, createdBy: "import" };
    // @Dra M3b fix2 L1: the owner closing the request (tab closed, fetch aborted) cancels the riff: the seat is cancelled and
    // archived, and nothing is saved. `close` on the response before it ended = the connection went away.
    const ctl = new AbortController();
    const onClose = () => { if (!res.writableEnded) ctl.abort(); };
    res.once("close", onClose);
    req.once("aborted", onClose);
    const seat = { ...o, signal: ctl.signal, dispatch: opts.mockDispatch ?? (mockSeatDispatch ??= createSeatDispatch({ home: opts.homeDir || vsHome() })) };
    if (route === "/screens" && read) return send(await mockRoutes.listScreensHandler(project, o));
    const sm = /^\/screens\/([^/]+)\/png$/.exec(route);
    if (sm && read) {
      const r = await mockRoutes.getScreenPngHandler(project, decodeURIComponent(sm[1]), o);
      if (r.status !== 200) return send(r);
      res.writeHead(200, {
        "content-type": "image/png",
        "x-content-type-options": "nosniff",
        "cache-control": "private, max-age=60",
      });
      return res.end(r.body);
    }
    if (route === "/from-screen" && !read) return send(await mockRoutes.createFromScreenHandler(project, { screenId: body.screenId ?? body.id }, o));
    if (route === "/from-spec" && !read) return send(await mockRoutes.createFromSpecHandler(project, { spec: body.spec, title: raw?.title }, seat));
    if (!route && !read) return send(await mockRoutes.createMockHandler(project, { ...meta, html: body.html }, o));
    if (!m) return sendJson(res, 404, { ok: false, error: "not found" });
    const id = decodeURIComponent(m[1]);
    if (m[2] === "riff" && !read) return send(await mockRoutes.riffHandler(project, id, { instruction: body.instruction, spec: body.spec, version: body.version }, seat));
    if (m[2] === "versions" && !read) return send(await mockRoutes.addVersionHandler(project, id, { ...meta, html: body.html }, o));
    if (m[2] === "versions") return send(await mockRoutes.listVersionsHandler(project, id, o));
    if (m[2] === "pin" && !read) return send(await mockRoutes.pinMockHandler(project, id, { version: body.version, spec: body.spec }, o));
    if (!m[2] && read) return send(await mockRoutes.getMockHandler(project, id, q.get("version") ?? undefined, o));
    return sendJson(res, 405, { ok: false, error: "method not allowed" });
  } catch (e) {
    return sendJson(res, e?.status === 413 ? 413 : 400, { ok: false, error: e?.status === 413 ? "payload too large" : "invalid request" });
  }
}

// @Dra wireframe-store: owner-only wireframe grid routes over server/wireframe-store-routes.mjs.
const WIREFRAMES_PATH = "/__vibesquad/wireframes";
const WIREFRAME_BODY_BYTES = 320 * 1024;
async function handleWireframes(req, res, path, caller, rootDir, opts) {
  if (caller.kind !== "owner") return sendJson(res, 403, { ok: false, error: "wireframes require the owner" });
  const route = path.slice(WIREFRAMES_PATH.length);
  const m = /^\/([^/]+)$/.exec(route);
  const read = req.method === "GET";
  if (!read && req.method !== "PUT") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  const send = r => {
    if (r.headers?.etag) res.setHeader("etag", r.headers.etag);
    return sendJson(res, r.status, r.status < 400 ? { ok: true, ...r.body } : { ok: false, ...r.body });
  };
  try {
    const q = new URL(req.url, "http://x").searchParams;
    const raw = read ? {} : parseJsonWithBom((await readRawBody(req, WIREFRAME_BODY_BYTES, "payload too large")).toString("utf8") || "{}");
    const body = sanitizeBody(raw);
    const project = read ? q.get("project") : body.project;
    if (!playable.isValidProjectSlug(project)) return sendJson(res, 400, { ok: false, error: "INVALID_PROJECT", message: "Invalid project slug" });
    const o = { homeDir: opts.homeDir };
    if (!route && read) return send(await wireframeRoutes.listWireframesHandler(project, o));
    if (!m) return sendJson(res, read ? 404 : 405, { ok: false, error: read ? "not found" : "method not allowed" });
    const screenId = decodeURIComponent(m[1]);
    if (read) return send(await wireframeRoutes.getWireframeHandler(project, screenId, o));
    const rawIfMatch = req.headers["if-match"];
    if (Array.isArray(rawIfMatch)) return sendJson(res, 400, { ok: false, error: "INVALID_VERSION", message: "Duplicate If-Match header" });
    const ifMatch = typeof rawIfMatch === "string" ? rawIfMatch.trim() : undefined;
    return send(await wireframeRoutes.putWireframeHandler(project, screenId, {
      data: body.data,
      expectedVersion: body.expectedVersion,
      expectedEtag: body.expectedEtag,
      ifMatch,
    }, o));
  } catch (e) {
    return sendJson(res, e?.status === 413 ? 413 : 400, { ok: false, error: e?.status === 413 ? "payload too large" : "invalid request" });
  }
}

async function handleVersions(req, res, path, caller, rootDir, opts) {
  const agent = caller.kind === "agent" ? caller : null;
  // Ordinary loopback reads are open elsewhere. Version history requires a verified principal.
  if (caller.kind !== "owner" && (!agent || !["lead", "brainstorm"].includes(agent.role) || testerDeviceOf(req))) {
    return sendJson(res, 403, { ok: false, error: "versions require the owner or a Squad lead or Buddy" });
  }
  const route = path.slice(VERSIONS_PATH.length);
  const read = req.method === "GET";
  if (!read && req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  try {
    const body = read ? { project: new URL(req.url, "http://x").searchParams.get("project") } : await readCleanBody(req);
    if (!playable.isValidProjectSlug(body.project)) {
      return sendJson(res, 400, { ok: false, code: "INVALID_PROJECT", error: "Invalid project slug" });
    }
    const project = bindAgentTeam(agent, body.project, "versions");
    const ok = data => sendFor(req, res, 200, { ok: true, project, ...data }, rootDir);
    if (read) {
      if (!route) return ok(playable.getVersionHistory(project, opts));
      if (route === "/session") return ok({ session: playable.getJudgingSession(project, opts) });
    } else {
      if (!route) {
        const { artifactHash: _callerHash, ...fields } = body; // C1 H3: the digest is derived from artifact bytes, never taken from a request
        const input = { kind: "ref", ...fields, project };
        if (agent) input.createdBy = agent.id;
        return ok({ version: await playable.registerVersion(input, opts) });
      }
      const ref = VERSION_REF_PATH.exec(path);
      if (ref) {
        if (agent && typeof body.ref === "string" && body.ref.trim().startsWith("judgment:")) {
          throw forbidden("only the owner can manage judgment protection refs");
        }
        if (agent && typeof body.ref === "string" && /^(evidence:|session:park$)/.test(body.ref.trim())) {
          throw forbidden("only the owner can manage evidence and parked session protection refs");
        }
        const change = ref[2] === "protect" ? playable.protectVersion : playable.unprotectVersion;
        return ok({ version: await change(project, ref[1], body.ref, opts) });
      }
      if (route === "/prune") {
        if (agent && body.apply === true) throw forbidden("only the owner can apply pruning");
        return ok(await playable.pruneVersions(project, body, opts));
      }
      // Session writes are also excluded from AGENT_WRITE_ALLOWLIST.
      if (agent) throw forbidden("only the owner can change a judging session");
      if (route === "/session/position") return ok({ session: await playable.updateReviewPosition(project, body, opts) });
      if (route === "/session/park") return ok({ session: await playable.parkJudgingSession(project, body, opts) });
      if (route === "/session/resume") return ok({ session: await playable.resumeJudgingSession(project, opts) });
      if (route === "/session/pin") {
        const version = typeof body.versionId === "string" && playable.isValidVersionId(body.versionId)
          ? playable.getVersion(project, body.versionId, opts)
          : null;
        if (version?.branch && version?.meta?.preview) {
          return ok({
            session: await withPreviewLock(
              project,
              version.branch,
              opts?.homeDir,
              () => playable.pinJudgingSession(project, body.versionId, opts),
            ),
          });
        }
        return ok({ session: await playable.pinJudgingSession(project, body.versionId, opts) });
      }
      if (route === "/session/unpin") return ok({ session: await playable.unpinJudgingSession(project, opts) });
      if (route === "/session/played") return ok({ session: await playable.markVersionPlayed(project, body.versionId, opts) });
    }
    return sendJson(res, 404, { ok: false, error: "unknown versions route" });
  } catch (e) {
    return sendReviewError(req, res, e, "versions", rootDir);
  }
}

// ---- H2 (idea-74, docs/PLAN_HEADLESS_HOST_74.md): phone "Restart Host (Server & Runner)" -------------------------------
export const RESTART_HOST_REASON_MAX = 200;
const RESTART_HOST_DEFAULT_REASON = "phone cockpit restart";
/** The tip a phone restart asks for: the short HEAD of the checkout the runtime syncs from (what runtimeLagAsync compares), else "HEAD". */
export function resolveRestartTip({ repoRoot = syncRepoRoot(), timeoutMs = 5000 } = {}) {
  if (!repoRoot) return Promise.resolve("HEAD");
  return new Promise((resolve) => {
    execFile("git", ["-C", repoRoot, "rev-parse", "--short", "HEAD"], { windowsHide: true, timeout: timeoutMs }, (err, out) => {
      const sha = String(out ?? "").trim();
      resolve(!err && /^[0-9a-f]{7,40}$/i.test(sha) ? sha : "HEAD");
    });
  });
}
/** Where restart-feedback lines for an owner request are logged: the vibesquad Squad's hub lane, else the first hub lane (cli ownerHubLane). */
function ownerHubLaneOf(rootDirOrTeams) {
  let teams = [];
  try { teams = loadTeamsRegistry(rootDirOrTeams); } catch { teams = []; }
  const order = [...(Array.isArray(teams) ? teams : [])].sort((a, b) => (a.id === "vibesquad" ? -1 : b.id === "vibesquad" ? 1 : 0));
  for (const t of order) {
    const hub = (t.lanes ?? []).find((l) => isHubLane(t, l));
    if (hub) return { team: t.id, lane: hub.id };
  }
  return { team: "", lane: "" };
}
/** 400 for a POST body the phone never sends: { mode?: "urgent" | "window", reason?: string } only. */
function restartHostBody(body) {
  const bad = (m) => Object.assign(new Error(m), { status: 400 });
  if (!body || typeof body !== "object" || Array.isArray(body)) throw bad("body must be a JSON object");
  for (const k of Object.keys(body)) if (k !== "mode" && k !== "reason" && k !== "forceFull") throw bad(`unknown field: ${k}`);
  const mode = body.mode === undefined ? "urgent" : body.mode;
  if (mode !== "urgent" && mode !== "window") throw bad('mode must be "urgent" or "window"');
  if (body.reason !== undefined && typeof body.reason !== "string") throw bad("reason must be a string");
  if (body.forceFull !== undefined && typeof body.forceFull !== "boolean") throw bad("forceFull must be a boolean");
  const reason = String(body.reason ?? "").trim();
  if (reason.length > RESTART_HOST_REASON_MAX) throw bad(`reason is at most ${RESTART_HOST_REASON_MAX} characters`);
  return { mode, reason, forceFull: Boolean(body.forceFull) };
}
/**
 * GET/POST/DELETE /__vibesquad/restart-host. Owner only for every method: the route is a gated read (isGatedRead) and every
 * write is owner-gated in gated(), and this re-checks so no future gate change opens it. POST only ever records a request
 * through createRestartRequest (the coordinated drain: the server loop asks leads, waits, then fires vs restart once); it
 * never restarts anything itself. DELETE aborts an open, not yet fired request.
 */
async function handleRestartHost(req, res, { owner, rootDir, home = undefined, resolveTip = resolveRestartTip } = {}) {
  if (!owner) return sendJson(res, 403, { ok: false, error: "forbidden: restart-host is owner-only" });
  try {
    if (req.method === "GET") {
      const request = readRestartRequest(home);
      return sendJson(res, 200, { ok: true, request, status: formatRequestStatus(request) });
    }
    if (req.method === "POST") {
      const { mode, reason, forceFull } = restartHostBody(await readBody(req));
      const tip = await resolveTip();
      const request = createRestartRequest(home, { tip, requestedBy: "owner", ...ownerHubLaneOf(rootDir), window: mode === "window", urgent: mode === "urgent", forceFull, reason: reason || RESTART_HOST_DEFAULT_REASON });
      console.warn(`[vibesquad] restart-host: owner ${mode === "window" ? "window" : "immediate"} request ${request.id} (tip ${request.tip}) is ${request.state}`);
      return sendJson(res, 200, { ok: true, request, status: formatRequestStatus(request) });
    }
    if (req.method === "DELETE") {
      const qId = new URL(req.url, "http://x").searchParams.get("id");
      const body = await readBody(req);
      const rawId = qId !== null ? qId : body?.id;
      const id = typeof rawId === "string" ? rawId.trim() : "";
      if (!id) return sendJson(res, 400, { ok: false, error: "restart-host DELETE requires request id" });
      if (qId !== null && typeof body?.id === "string" && body.id.trim() && body.id.trim() !== id) {
        return sendJson(res, 400, { ok: false, error: "restart-host DELETE request id mismatch" });
      }
      const request = abortRestartRequest(home, { by: "owner", reason: "phone cockpit cancel", id });
      console.warn(`[vibesquad] restart-host: owner aborted ${request.id}`);
      return sendJson(res, 200, { ok: true, request, status: formatRequestStatus(request) });
    }
    return sendJson(res, 405, { ok: false, error: "method not allowed" });
  } catch (e) {
    return sendCaughtError(req, res, e, "restart-host", { fallback: 409, rootDir }); // an open request / nothing to abort is 409
  }
}

// ---- idea-249 (fix round): a non-owner caller (agent, read-only device) never gets a host path ----
/** The owner (app, phone, owner shell) per the resolved caller; an agent, a read-only device or an unresolved request is not. */
const ownerRequest = (req) => callerOf(req)?.kind === "owner";
export { redactHostPaths };
/** sendJson that keeps host-path fields for the owner only (idea-249: settings path, packet path, lane cwd are owner UI). */
function sendFor(req, res, status, data, rootDir = REPO_ROOT) {
  return sendJson(res, status, ownerRequest(req) ? data : redactHostPaths(data, rootDir));
}

async function handleInbox(req, res, rootDir) {
  try {
    if (req.method === "GET") {
      const q = new URL(req.url, "http://x").searchParams;
      const cards = listInboxCards(
        {
          teamId: q.get("teamId") || q.get("team") || "",
          laneId: q.get("laneId") || q.get("lane") || "",
          status: q.get("status") || "",
          cardType: q.get("cardType") || "",
        },
        rootDir,
      );
      return sendJson(res, 200, { ok: true, cards });
    }
    if (req.method === "POST") {
      const body = await readCleanBody(req);
      // idea-176: a verified agent parks ideas in its own Squad only (body team checked, lanes resolved in that Squad).
      const caller = agentCaller(req);
      const scope = caller ? { teamId: bindAgentTeam(caller, body.teamId, "inbox") } : {};
      const result = await addInboxCardsAsync(body, rootDir, scope);
      return sendJson(res, 200, result);
    }
    res.statusCode = 405;
    res.end();
  } catch (e) {
    if (sendServerFsError(res, e, `inbox ${req.method === "GET" ? "list" : "add"}`, INBOX_BUSY)) return;
    return sendJson(res, e?.status === 403 ? 403 : e?.status === 500 ? 500 : 400, { ok: false, error: String(e?.message ?? e) });
  }
}

async function handleInboxTriage(req, res, rootDir) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    return res.end();
  }
  try {
    // X1c: an agent triages only as a lead/Buddy of the cards' Squad; delete is the owner's. idea-137: the role check
    // comes first, before the body is parsed and before any action/card validation can answer a worker with a 400/404.
    const caller = agentCaller(req);
    if (caller) assertInboxTriageRole(caller);
    const body = await readCleanBody(req);
    if (caller) {
      if (String(body.action || "").trim() === "delete") throw forbidden("inbox delete is owner-only; archive it instead");
      assertInboxTriageCaller(caller, triageCardIds(body));
    }
    const result = await triageInboxCardsAsync(body, rootDir);
    return sendJson(res, 200, result);
  } catch (e) {
    if (sendServerFsError(res, e, "inbox triage", INBOX_BUSY)) return;
    return sendJson(res, e?.status === 403 ? 403 : e?.status === 404 ? 404 : e?.status === 500 ? 500 : 400, { ok: false, error: String(e?.message ?? e) });
  }
}

/**
 * PTO v1.2 T: POST /__vibesquad/inbox/reply { cardId, text } (`vs inbox reply <cardId> "<text>"`): the bug-intake agent's
 * answer to an alpha tester, the only agent output a tester ever reads (GET /tester/thread). Verified agents only (the owner,
 * testers and owner-playtest devices are 403: not in their route sets / refused here), a lead or Buddy of the card's own
 * Squad, and the card must be an alpha-tester card. The line is stored under that card's tester device, nowhere else.
 */
async function handleInboxReply(req, res) {
  if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  try {
    const caller = agentCaller(req);
    if (!caller) throw forbidden("inbox reply is for the Squad's bug-intake agent (vs inbox reply); the owner answers in the app");
    if (caller.role !== "lead" && caller.role !== "brainstorm") throw forbidden(`inbox reply is for leads and Buddies of the card's Squad; ${caller.id} is a ${caller.role || "worker"}`);
    const body = await readCleanBody(req);
    const cardId = typeof body?.cardId === "string" ? body.cardId.trim() : "";
    if (!TESTER_CARD_ID_RE.test(cardId)) throw testerStatus("cardId must be an inbox card id (idea-<n>)", 400);
    if (typeof body.text !== "string") throw testerStatus("text must be a string", 400);
    const text = sanitizeTesterInput(body.text);
    if (!text) throw testerStatus("text is required", 400);
    if (text.length > TESTER_TEXT_MAX_CHARS) throw testerStatus(`text too long (${TESTER_TEXT_MAX_CHARS} chars max)`, 413);
    const card = readInboxCards().find((c) => c?.id === cardId);
    if (!card) throw testerStatus(`Card not found: ${cardId}`, 404);
    if (!sameId(card.teamId, caller.team) || !String(caller.team ?? "").trim()) throw forbidden(`card ${cardId} is not in your Squad`);
    if (!isTesterCard(card)) throw forbidden(`card ${cardId} is not an alpha-tester card; only tester cards take a reply`);
    const line = await appendTesterThreadLine(card.testerDeviceId, { role: "assistant", kind: "reply", teamId: card.teamId, cardId: card.id, text, agentId: caller.id });
    return sendJson(res, 200, { ok: true, cardId: card.id, seq: line.seq });
  } catch (e) {
    if (sendServerFsError(res, e, "inbox reply", INBOX_BUSY)) return;
    const status = [400, 403, 404, 413, 500].includes(e?.status) ? e.status : 400;
    return sendJson(res, status, { ok: false, error: String(e?.message ?? e) });
  }
}

async function handleInboxSend(req, res, rootDir) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    return res.end();
  }
  try {
    const body = await readCleanBody(req);
    const result = await sendInboxCard(body, rootDir);
    return sendJson(res, 200, result);
  } catch (e) {
    if (sendServerFsError(res, e, "inbox send", INBOX_BUSY)) return;
    return sendJson(res, e?.status === 500 ? 500 : 400, { ok: false, error: String(e?.message ?? e) });
  }
}

async function handleInboxAttachment(req, res) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    return res.end();
  }
  try {
    const mime = String(req.headers["content-type"] || "");
    const cardId = new URL(req.url, "http://x").searchParams.get("cardId") || "";
    const bytes = await readRawBody(req, INBOX_MEDIA_MAX_BYTES, "attachment too large (8 MB max)");
    return sendJson(res, 200, await attachInboxMedia({ cardId, mime, bytes }));
  } catch (e) {
    if (sendServerFsError(res, e, "inbox attachment", INBOX_BUSY)) return;
    return sendJson(res, e?.status === 413 ? 413 : 400, { ok: false, error: String(e?.message ?? e) });
  }
}

function handlePushVapidPublicKey(req, res) {
  if (req.method !== "GET") {
    res.statusCode = 405;
    return res.end();
  }
  try {
    const vapid = getOrCreateVapidKeys();
    const subs = readPushSubscriptions();
    return sendJson(res, 200, { ok: true, publicKey: vapid.publicKey, subCount: subs.length });
  } catch (e) {
    return sendServerError(res, e, "push vapid key"); // idea-249
  }
}

async function handlePushSubscribe(req, res) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    return res.end();
  }
  try {
    const body = await readCleanBody(req);
    const result = savePushSubscription(body);
    return sendJson(res, 200, result);
  } catch (e) {
    if (sendServerFsError(res, e, "push subscribe")) return; // idea-249: an fs fault names the host path; log it, answer generic
    return sendJson(res, 400, { ok: false, error: String(e?.message ?? e) });
  }
}

async function handlePushUnsubscribe(req, res) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    return res.end();
  }
  try {
    const body = await readCleanBody(req);
    const result = removePushSubscription(body);
    return sendJson(res, 200, result);
  } catch (e) {
    if (sendServerFsError(res, e, "push unsubscribe")) return; // idea-249: an fs fault names the host path; log it, answer generic
    return sendJson(res, 400, { ok: false, error: String(e?.message ?? e) });
  }
}

function handlePushStatus(req, res) {
  if (req.method !== "GET") {
    res.statusCode = 405;
    return res.end();
  }
  const subs = readPushSubscriptions();
  const desktopCount = subs.filter((s) => s.type === "desktop").length;
  return sendJson(res, 200, {
    ok: true,
    count: subs.length,
    webPushCount: subs.length - desktopCount,
    desktopCount,
    subscriptions: subs.map((s) => ({
      type: s.type || "webpush",
      endpoint: redactPushEndpoint(s.endpoint),
      deviceName: s.deviceName || null,
      updatedAt: s.updatedAt || null,
    })),
  });
}

async function handlePushTest(req, res) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    return res.end();
  }
  try {
    const body = await readCleanBody(req);
    const result = await sendTestPush(body);
    return sendJson(res, 200, result);
  } catch (e) {
    return sendCaughtError(req, res, e, "push test"); // idea-249 L2
  }
}

function handlePushNativeConfig(req, res) {
  if (req.method !== "GET") {
    res.statusCode = 405;
    return res.end();
  }
  if (!nativePushEnabled()) {
    return sendJson(res, 404, { error: "NATIVE_PUSH_OFF" });
  }
  const dev = authenticate(req);
  if (!dev?.id || !isOwnerDevice(dev)) {
    return sendJson(res, 403, { error: "paired owner device required" });
  }
  try {
    const config = getNativePushConfig();
    if (!config.configured) {
      return sendJson(res, 503, { error: config.error || "NATIVE_PUSH_UNCONFIGURED" });
    }
    return sendJson(res, 200, {
      enabled: true,
      ntfyBase: config.ntfyBase,
    });
  } catch (e) {
    return sendServerError(res, e, "push native config");
  }
}

async function handlePushNativeEndpoint(req, res) {
  if (req.method !== "POST" && req.method !== "DELETE") {
    res.statusCode = 405;
    return res.end();
  }
  if (!nativePushEnabled()) {
    return sendJson(res, 404, { error: "NATIVE_PUSH_OFF" });
  }
  const dev = authenticate(req);
  if (!dev?.id || !isOwnerDevice(dev)) {
    return sendJson(res, 403, { error: "paired owner device required" });
  }
  try {
    if (req.method === "DELETE") {
      const result = clearNativePushEndpoint(dev.id);
      if (!result.ok) return sendJson(res, result.status || 400, { error: result.error });
      return sendJson(res, 200, { ok: true, cleared: result.cleared });
    }
    let body;
    try {
      body = sanitizeBody(await readBody(req, 4096));
    } catch {
      return sendJson(res, 400, { error: "invalid JSON body" });
    }
    if (!body || typeof body !== "object" || Array.isArray(body) || !Object.prototype.hasOwnProperty.call(body, "endpoint")) {
      return sendJson(res, 400, { error: "INVALID_ENDPOINT" });
    }
    const result = setNativePushEndpoint(dev.id, body.endpoint);
    if (!result.ok) return sendJson(res, result.status || 400, { error: result.error });
    if (body.endpoint === null) return sendJson(res, 200, { ok: true, cleared: result.cleared });
    return sendJson(res, 200, { ok: true });
  } catch (e) {
    if (e?.code === "PUSH_NATIVE_STATE_UNREADABLE") {
      return sendJson(res, 503, { error: "NATIVE_PUSH_STATE_UNREADABLE" });
    }
    return sendServerError(res, e, "push native endpoint");
  }
}

function providerSwitchActor(caller, rootDir) {
  if (caller.kind === "owner") return { who: "owner" };
  if (verifiedReadOnlySpawnCaller(caller)) return null;
  const teams = loadTeamsRegistry(rootDir);
  const seat = caller.kind === "agent" && hubLeadSeat(caller, teams);
  const hub = ownerHubLaneOf(teams);
  return seat && seat.team.id === hub.team && seat.lane.id === hub.lane ? { who: caller.id, hub } : null;
}

function auditProviderSwitch(actor, rootDir, metric, before, after) {
  if (JSON.stringify(before) === JSON.stringify(after)) return;
  const { who, hub = ownerHubLaneOf(rootDir) } = actor;
  const text = `${metric} ${JSON.stringify({ who, before, after })}`;
  try {
    appendVsLogEntry({ teamId: hub.team, laneId: hub.lane, agent: who, type: "metric", text });
  } catch (err) {
    console.warn("[vibesquad] audit log write failed", text, err);
  }
}

function checkReviewCoverage(actor, rootDir) {
  const warnings = reviewCoverageWarnings({ profilesPath: getProfilesPath() });
  if (warnings.length) {
    const families = new Set(warnings.map(({ writerFamily }) => writerFamily || "unknown"));
    const tokens = [...families].map(family => `reviewer-ineligible=${family}`);
    auditProviderSwitch(actor, rootDir, ["reviewCoverageWarnings", ...tokens].join(" "), [], warnings);
  }
  return warnings;
}

async function handleProviderReconciliation(req, res, caller, rootDir) {
  if (caller.kind !== "owner") return sendJson(res, 403, { error: "only the owner may reconcile spend" });
  if (req.method !== "POST") return sendJson(res, 405, { error: "use POST" });
  try {
    const result = await reconcilePoolSpend(await readCleanBody(req));
    auditProviderSwitch({ who: "owner" }, rootDir, "providers.reconcile", null, result);
    return sendFor(req, res, 200, result);
  } catch (e) {
    return sendCaughtError(req, res, e, "providers.reconcile", { rootDir });
  }
}

async function handleProviderSetting(req, res, caller, rootDir, save) {
  const budget = save === saveProviderBudget;
  const metric = budget ? "providers.budget" : "providers.chain";
  try {
    if (req.method !== "POST") return sendJson(res, 405, { error: "use POST" });
    const actor = providerSwitchActor(caller, rootDir);
    if (!actor) return sendJson(res, 403, { error: "only the owner or Overlord may change provider chains or budgets" });
    const body = await readCleanBody(req);
    const profilesPath = getProfilesPath();
    const result = await withFileLock(profilesPath, lock => {
      const { before, after } = save(body, profilesPath, lock);
      auditProviderSwitch(actor, rootDir, metric, before, after);
      return budget ? { budgets: after } : { chains: after, reviewCoverageWarnings: checkReviewCoverage(actor, rootDir) };
    });
    return sendFor(req, res, 200, result);
  } catch (e) {
    return sendCaughtError(req, res, e, metric, { rootDir });
  }
}

async function handleProviderModes(req, res, caller, rootDir) {
  try {
    if (req.method === "GET") return sendFor(req, res, 200, providerModesView());
    const actor = providerSwitchActor(caller, rootDir);
    if (!actor) return sendJson(res, 403, { error: "only the owner or Overlord may change routing modes" });
    if (req.method !== "POST" && req.method !== "PUT") return sendJson(res, 405, { error: "method not allowed" });
    const body = await readCleanBody(req);
    const single = ["target", "id", "mode"].some(key => Object.hasOwn(body, key));
    const bulk = ["modes", "modelModes"].some(key => Object.hasOwn(body, key));
    if (single === bulk) {
      return sendJson(res, 400, { error: "Supply a single target, id and mode or at least one routing mode map" });
    }
    let key, id;
    if (single) {
      const target = body.target;
      if (target !== "provider" && target !== "model") return sendJson(res, 400, { error: "target must be provider or model" });
      const rawId = typeof body.id === "string" ? body.id.trim() : "";
      id = target === "provider" ? providerModeKey(rawId) : modeRow(rawId)?.id;
      if (!id) return sendJson(res, 400, { error: target === "provider" ? "Unknown provider or route pool" : "Unknown model" });
      key = target === "provider" ? "modes" : "modelModes";
    }
    const profilesPath = getProfilesPath();
    const after = await withFileLock(profilesPath, () => {
      const before = readProviderModes(profilesPath);
      const patch = single ? { [key]: { ...before[key], [id]: body.mode } } : body;
      const updated = writeProviderModes(patch, profilesPath);
      auditProviderSwitch(actor, rootDir, "providers.modes", before, updated);
      return { ...providerModesView(updated), reviewCoverageWarnings: checkReviewCoverage(actor, rootDir) };
    });
    return sendFor(req, res, 200, after);
  } catch (e) {
    return sendCaughtError(req, res, e, "providers.modes", { rootDir });
  }
}

async function handleProvidersDisabled(req, res, caller, rootDir) {
  try {
    if (req.method === "GET") return sendFor(req, res, 200, { ok: true, disabled: readDisabledProviders() });
    const actor = providerSwitchActor(caller, rootDir);
    if (!actor) return sendJson(res, 403, { error: "only the owner or Overlord may change disabled providers" });
    if (req.method !== "POST" && req.method !== "PUT") return sendJson(res, 405, { error: "method not allowed" });
    const body = await readCleanBody(req);
    const patch = body.disabled === undefined && ["disable", "enable"].includes(body.action);
    const patchId = typeof body.id === "string" ? body.id.trim().toLowerCase() : "";
    if (patch && !providerSwitchIds().includes(patchId)) return sendJson(res, 400, { error: "unknown provider or route pool" });
    if (!patch && !Array.isArray(body.disabled)) return sendJson(res, 400, { error: "disabled must be an array of provider ids" });
    const result = await withFileLock(getProfilesPath(), () => {
      const before = readDisabledProviders();
      const wanted = new Set((patch ? before : body.disabled).map((x) => String(x ?? "").trim().toLowerCase()));
      if (patch) {
        if (body.action === "disable") wanted.add(patchId);
        else wanted.delete(patchId);
      }
      if (PROVIDER_IDS.length && PROVIDER_IDS.every((id) => wanted.has(id))) return null;
      const after = writeDisabledProviders([...wanted]);
      auditProviderSwitch(actor, rootDir, "providers.disabled", before, after);
      return { ok: true, disabled: after, reviewCoverageWarnings: checkReviewCoverage(actor, rootDir) };
    });
    if (!result) return sendJson(res, 400, { error: "cannot disable every provider: nothing would be left to route to; leave at least one enabled" });
    return sendFor(req, res, 200, result);
  } catch (e) {
    return sendCaughtError(req, res, e, "providers.disabled", { rootDir });
  }
}

async function handleProfiles(req, res, owner) {
  try {
    if (req.method === "GET") {
      const state = loadProfiles(undefined, { autoImportPaseo: owner, autoSeed: owner, readOnly: !owner, listBuiltins: true }); // idea-274
      const disabledProviders = readDisabledProviders();
      const diff = diffProfiles(state.profiles, state.paseoProfiles);
      const warningsByProfile = { ...(state.warningsByProfile ?? {}) };
      for (const d of diff) {
        if (d.warnings?.length) warningsByProfile[d.name] = d.warnings;
      }
      return sendFor(req, res, 200, { // idea-249 M2: the profiles path is the owner's settings screen only
        ok: true,
        exists: state.exists,
        needsSetup: state.needsSetup,
        source: state.source,
        path: state.path,
        profiles: state.profiles,
        paseoProfiles: state.paseoProfiles,
        providerOverrides: state.providerOverrides ?? {},
        diff,
        warningsByProfile,
        providers: COORDINATOR_PROVIDERS.map(p => ({
          ...p, disabled: isProfileDisabled({ provider: p.id, model: p.model }, { disabledProviders }),
        })),
        installedProviders: state.installedProviders,
      });
    }
    if (req.method === "POST" || req.method === "PUT") {
      const body = await readCleanBody(req);
      // P5d: same lock as the roles editor's profiles.json writes; once migrated a write that changes a role is a 409.
      const saved = await withFileLock(getProfilesPath(), () => saveProfiles(body, undefined, { beforeWrite: assertLegacyProfilesWritable }));
      syncProfilesToPaseo(saved.profiles);
      return sendFor(req, res, 200, { // idea-249 M2: the profiles path is the owner's settings screen only
        ok: true,
        path: saved.path,
        profiles: saved.profiles,
      });
    }
    res.statusCode = 405;
    return res.end();
  } catch (e) {
    if (sendServerFsError(res, e, "profiles")) return; // idea-249: an fs fault names the host path; log it, answer generic
    if (e?.status === 409) return sendJson(res, 409, { ok: false, error: String(e.message) }); // P5d legacy read-only
    return sendJson(res, 400, { ok: false, error: String(e?.message ?? e) });
  }
}

async function handleProfilesImport(req, res) {
  if (req.method !== "POST") {
    res.statusCode = 405;
    return res.end();
  }
  try {
    const body = await readCleanBody(req);
    if (body.mode === "default") {
      const seeded = await withFileLock(getProfilesPath(), () => seedDefaultPack(undefined, { beforeWrite: assertLegacyProfilesWritable }));
      syncProfilesToPaseo(seeded.profiles);
      return sendFor(req, res, 200, { // idea-249 M2: the profiles path is the owner's settings screen only
        ok: true,
        mode: "default",
        path: seeded.path,
        profiles: seeded.profiles,
        warningsByProfile: {},
      });
    }
    const rawSource = Array.isArray(body.profiles)
      ? body.profiles
      : readPaseoConfig().agentProfiles;
    const imported = importPaseoProfiles(rawSource, {
      selectedNames: Array.isArray(body.selectedNames) ? body.selectedNames : undefined,
    });
    let finalProfiles = imported.profiles;
    if (body.merge && existsSync(getProfilesPath())) {
      const existing = [...loadProfiles().profiles];
      for (const p of imported.profiles) {
        const idx = existing.findIndex(
          (e) =>
            (p.id && e.id === p.id) ||
            e.name === p.name ||
            LEGACY_PROFILE_ALIASES[e.name] === p.name,
        );
        if (idx >= 0) existing[idx] = p;
        else existing.push(p);
      }
      finalProfiles = existing;
    }
    if (!finalProfiles.length) {
      const seeded = await withFileLock(getProfilesPath(), () => seedDefaultPack(undefined, { beforeWrite: assertLegacyProfilesWritable }));
      return sendFor(req, res, 200, { // idea-249 M2: the profiles path is the owner's settings screen only
        ok: true,
        mode: "default",
        path: seeded.path,
        profiles: seeded.profiles,
        warningsByProfile: {},
      });
    }
    const saved = await withFileLock(getProfilesPath(), () => saveProfiles({ profiles: finalProfiles }, undefined, { beforeWrite: assertLegacyProfilesWritable }));
    return sendFor(req, res, 200, { // idea-249 M2: the profiles path is the owner's settings screen only
      ok: true,
      mode: "paseo",
      path: saved.path,
      profiles: saved.profiles,
      warningsByProfile: imported.warningsByProfile,
    });
  } catch (e) {
    if (sendServerFsError(res, e, "profiles import")) return; // idea-249: an fs fault names the host path; log it, answer generic
    if (e?.status === 409) return sendJson(res, 409, { ok: false, error: String(e.message) }); // P5d legacy read-only
    return sendJson(res, 400, { ok: false, error: String(e?.message ?? e) });
  }
}

function handleProfilesDiff(req, res) {
  if (req.method !== "GET") {
    res.statusCode = 405;
    return res.end();
  }
  try {
    const state = loadProfiles(undefined, { autoSeed: false, readOnly: true });
    const diff = diffProfiles(state.profiles, state.paseoProfiles);
    const warningsByProfile = {};
    for (const d of diff) {
      if (d.warnings?.length) warningsByProfile[d.name] = d.warnings;
    }
    return sendJson(res, 200, {
      ok: true,
      diff,
      warningsByProfile,
    });
  } catch (e) {
    if (sendServerFsError(res, e, "profiles diff")) return; // idea-249: an fs fault names the host path; log it, answer generic
    return sendJson(res, 400, { ok: false, error: String(e?.message ?? e) });
  }
}

function resolveDesktopInstallerPath(rootDir = REPO_ROOT) {
  const candidates = [rootDir];
  if (rootDir.includes(".worktrees")) {
    candidates.push(resolve(rootDir, "../.."));
  }
  const stamp = readBuildStamp(rootDir);
  if (stamp?.repo) {
    const repoRoot = stamp.repo.replace(/[\\/]\.git[\\/]?$/, "");
    if (repoRoot && !candidates.includes(repoRoot)) candidates.push(repoRoot);
  }
  for (const base of candidates) {
    const distInstaller = join(base, "dist-desktop", "VibeSquad-setup.exe");
    if (existsSync(distInstaller)) return distInstaller;
    const nsisDir = join(base, "src-tauri", "target", "release", "bundle", "nsis");
    if (existsSync(nsisDir)) {
      try {
        const exe = readdirSync(nsisDir).find((f) => f.endsWith("-setup.exe") || f.endsWith(".exe"));
        if (exe) return join(nsisDir, exe);
      } catch {}
    }
  }
  return join(rootDir, "dist-desktop", "VibeSquad-setup.exe");
}

export function resolveAndroidApkPath(rootDir = REPO_ROOT) {
  const primary = join(rootDir, "dist-desktop", "VibeSquad.apk");
  if (existsSync(primary)) return primary;
  const built = findBuiltApk(rootDir);
  if (built) return built;
  return primary;
}

function readDesktopVersion(rootDir = REPO_ROOT) {
  const conf = readJsonFileWithBom(join(rootDir, "src-tauri", "tauri.conf.json"), {
    label: "tauri.conf.json",
    fallback: null,
    recordWarning: false,
    rewriteBom: false,
  }).data;
  if (conf?.version) return String(conf.version);
  const pkg = readJsonFileWithBom(join(rootDir, "package.json"), {
    label: "package.json",
    fallback: null,
    recordWarning: false,
    rewriteBom: false,
  }).data;
  if (pkg?.version) return String(pkg.version);
  return "0.1.0";
}

export function handleDesktopInstaller(req, res, rootDir = REPO_ROOT) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    return res.end();
  }
  const file = resolveDesktopInstallerPath(rootDir);
  if (!existsSync(file)) {
    return sendJson(res, 404, { error: "Desktop installer not built yet (run npm run build:desktop)" });
  }
  const stat = statSync(file);
  res.statusCode = 200;
  res.setHeader("content-type", "application/vnd.microsoft.portable-executable");
  res.setHeader("content-length", String(stat.size));
  res.setHeader("content-disposition", 'attachment; filename="VibeSquad-setup.exe"');
  res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
  const sha = artifactSha256(file, stat);
  if (sha) res.setHeader("x-vibesquad-sha256", sha);
  if (req.method === "HEAD") return res.end();
  createReadStream(file).on("error", () => res.destroy()).pipe(res);
}

/** The APK download path, case-insensitive (phones lowercase typed URLs: /vibesquad.apk). */
export const isAndroidApkPath = (path) => /^\/(?:__vibesquad\/android\/)?vibesquad\.apk$/i.test(path);

// sha256 of a served download artifact (APK, desktop installer): x-vibesquad-apk-sha256 and the pair dialog's
// per-artifact SHA-256 (idea-384). Never hashes on the request path: trust the build sidecar (<file>.sha256) when it is
// at least as new as the file, else hash by stream in the background (header / field omitted until ready).
// Cache is keyed by path+mtime+size so the hash always matches the bytes served.
const artifactHashCache = new Map();
const artifactHashPending = new Map(); // `${file}|${key}` -> Promise<string> ("" on read error)
function cachedArtifactSha256(file, stat) {
  const key = `${stat.mtimeMs}:${stat.size}`;
  const hit = artifactHashCache.get(file);
  if (hit?.key === key) return { key, hash: hit.hash };
  try {
    const side = `${file}.sha256`;
    if (existsSync(side) && statSync(side).mtimeMs >= stat.mtimeMs) {
      const hash = readFileSync(side, "utf8").trim().split(/\s+/)[0].toLowerCase();
      if (/^[0-9a-f]{64}$/.test(hash)) {
        artifactHashCache.set(file, { key, hash });
        return { key, hash };
      }
    }
  } catch {}
  return { key, hash: "" };
}
function hashArtifactInBackground(file, key) {
  const pend = `${file}|${key}`;
  let p = artifactHashPending.get(pend);
  if (p) return p;
  p = new Promise((done) => {
    const h = createHash("sha256");
    createReadStream(file)
      .on("data", (c) => h.update(c))
      .on("end", () => {
        const hash = h.digest("hex");
        artifactHashCache.set(file, { key, hash });
        artifactHashPending.delete(pend);
        done(hash);
      })
      .on("error", () => {
        artifactHashPending.delete(pend);
        done("");
      });
  });
  artifactHashPending.set(pend, p);
  return p;
}
/** Lowercase hex SHA-256 of `file` if known now, else "" (and a background hash starts). */
function artifactSha256(file, stat) {
  const { key, hash } = cachedArtifactSha256(file, stat);
  if (hash) return hash;
  void hashArtifactInBackground(file, key);
  return "";
}
/** Lowercase hex SHA-256 of `file`, waiting for the stream hash when not cached; "" when missing/unreadable. */
async function artifactSha256Async(file) {
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return "";
  }
  const { key, hash } = cachedArtifactSha256(file, stat);
  return hash || hashArtifactInBackground(file, key);
}

/** idea-384: SHA-256 (lowercase hex) of the files /VibeSquad-setup.exe and /VibeSquad.apk serve, for the pair dialog. */
export function downloadArtifactSha256s(rootDir = REPO_ROOT) {
  const one = (file) => {
    try {
      return existsSync(file) ? artifactSha256(file, statSync(file)) || null : null;
    } catch {
      return null;
    }
  };
  return { desktopInstaller: one(resolveDesktopInstallerPath(rootDir)), androidApk: one(resolveAndroidApkPath(rootDir)) };
}
/** Same, waiting for any in-flight hash (bounded by `timeoutMs`; a slow disk yields null, never a stale hash). */
export async function downloadArtifactSha256sAsync(rootDir = REPO_ROOT, { timeoutMs = 10_000 } = {}) {
  const one = async (file) => {
    if (!existsSync(file)) return null;
    let timer;
    const timeout = new Promise((done) => (timer = setTimeout(() => done(""), timeoutMs)));
    try {
      return (await Promise.race([artifactSha256Async(file), timeout])) || null;
    } finally {
      clearTimeout(timer);
    }
  };
  const [desktopInstaller, androidApk] = await Promise.all([one(resolveDesktopInstallerPath(rootDir)), one(resolveAndroidApkPath(rootDir))]);
  return { desktopInstaller, androidApk };
}

export async function handleAndroidRelease(req, res, rootDir = REPO_ROOT, opts = {}) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    return res.end();
  }
  res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
  if (req.method === "HEAD") {
    res.statusCode = 200;
    return res.end();
  }
  const info = await fetchGithubAndroidRelease({ currentVersion: readDesktopVersion(rootDir), ...opts });
  return sendJson(res, 200, info);
}

export function handleAndroidApk(req, res, rootDir = REPO_ROOT) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    return res.end();
  }
  const file = resolveAndroidApkPath(rootDir);
  if (!existsSync(file)) {
    return sendJson(res, 404, { error: "Android APK not built yet (run npm run build:android)" });
  }
  const stat = statSync(file);
  res.statusCode = 200;
  res.setHeader("content-type", "application/vnd.android.package-archive");
  res.setHeader("content-length", String(stat.size));
  res.setHeader("content-disposition", 'attachment; filename="VibeSquad.apk"');
  res.setHeader("cache-control", "no-store, no-cache, must-revalidate");
  const sha = artifactSha256(file, stat);
  if (sha) res.setHeader("x-vibesquad-apk-sha256", sha);
  if (req.method === "HEAD") return res.end();
  createReadStream(file).on("error", () => res.destroy()).pipe(res);
}

export function handleDesktopUpdateJson(req, res, rootDir = REPO_ROOT) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    return res.end();
  }
  const { port, meshnetIp, lanIp } = netConfig();
  const blocked = isTlsRefused() || isLanDisabled() || !isServedCaCurrent();
  const lanUsableIp =
    !blocked && lanIp && lanCertCoverage(lanIp, meshnetIp, { includeOldIp: false }).covered && isIpListening(lanIp)
      ? lanIp
      : null;
  const meshnetUsableIp =
    !blocked && meshnetIp && meshnetCertCoverage(meshnetIp, { includeOldIp: false }).covered && isIpListening(meshnetIp)
      ? meshnetIp
      : null;
  const reqHost = String(req.headers.host || "").split(":")[0];
  const remoteHost = reqHost && (reqHost === lanUsableIp || reqHost === meshnetUsableIp) ? reqHost : lanUsableIp || meshnetUsableIp || null;
  const version = readDesktopVersion(rootDir);
  if (!remoteHost && !(req?.socket && isLocal(req))) {
    return sendJson(res, 200, {
      version,
      notes: "VibeSquad Desktop App (Tauri 2)",
      pub_date: new Date().toISOString(),
      available: false,
      size: 0,
      url: null,
      platforms: {},
    });
  }
  const ip = remoteHost || "127.0.0.1";
  const file = resolveDesktopInstallerPath(rootDir);
  const exists = existsSync(file);
  const stat = exists ? statSync(file) : null;
  // idea-384: https off-loopback; the LAN/Meshnet plain-http listener no longer serves the installer (it 301s to https).
  const downloadUrl = `${ip === "127.0.0.1" ? "http" : "https"}://${ip}:${port}/__vibesquad/desktop/VibeSquad-setup.exe`;
  let signature = "";
  const sigFile = `${file}.sig`;
  if (existsSync(sigFile)) {
    try {
      signature = readFileSync(sigFile, "utf8").trim();
    } catch {}
  }
  return sendJson(res, 200, {
    version,
    notes: "VibeSquad Desktop App (Tauri 2)",
    pub_date: stat ? stat.mtime.toISOString() : new Date().toISOString(),
    available: exists,
    size: stat ? stat.size : 0,
    url: downloadUrl,
    platforms: {
      "windows-x86_64": {
        signature,
        url: downloadUrl,
      },
    },
  });
}

// ---- Local image proxy: chat messages reference file:// images a browser can't load. ----
const IMAGE_MIME = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp" };
const AGENT_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;

/** A runner agent's cwd from its on-disk record (sync: the image proxy reads it per request); null for any other id. */
export function lookupAgentCwd(agentId) {
  const id = String(agentId ?? "").trim();
  if (!AGENT_ID_RE.test(id) || !isRunnerId(id)) return null;
  try {
    const cwd = readRunnerCwdSync(id);
    return typeof cwd === "string" && cwd.trim() ? cwd.trim() : null;
  } catch {
    return null;
  }
}

function imageAllowedRoots() {
  const roots = [];
  for (const extra of String(process.env.VIBESQUAD_IMAGE_ROOTS ?? "").split(";")) if (extra.trim()) roots.push(extra.trim());
  const out = [];
  for (const r of roots) {
    try {
      out.push(realpathSync(r));
    } catch {}
  }
  return out;
}

/** Resolves `raw` (file:// URL or absolute path) to a real image file inside the allowlist, else null. */
export function resolveAllowedImage(raw, roots = imageAllowedRoots(), extraCwd = null) {
  try {
    let p = String(raw ?? "");
    if (!p || p.includes("\0")) return null;
    if (/^file:/i.test(p)) p = fileURLToPath(p);
    if (isUncLikePath(p)) return null;
    if (!IMAGE_MIME[extname(p).toLowerCase()]) return null;
    const allRoots = Array.isArray(roots) ? [...roots] : imageAllowedRoots();
    let resolvedExtra = null;
    if (typeof extraCwd === "string" && extraCwd.trim()) {
      resolvedExtra = extraCwd.trim();
    } else if (extraCwd && typeof extraCwd === "object") {
      resolvedExtra = extraCwd.extraCwd || (extraCwd.agentId ? lookupAgentCwd(extraCwd.agentId) : null);
    }
    if (resolvedExtra && !isUncLikePath(resolvedExtra)) {
      try {
        allRoots.push(realpathSync(resolve(resolvedExtra)));
      } catch {}
    }
    if (!lexicallyInside(p, allRoots.filter((r) => !isUncLikePath(r)))) return null;
    const real = realpathSync(resolve(p));
    if (!statSync(real).isFile()) return null;
    const norm = (x) => (process.platform === "win32" ? x.toLowerCase() : x);
    const r = norm(real);
    return allRoots.some((root) => {
      try {
        const realRoot = norm(realpathSync(resolve(root)));
        return r.startsWith(realRoot + sep);
      } catch {
        return r.startsWith(norm(root) + sep);
      }
    })
      ? real
      : null;
  } catch {
    return null;
  }
}

export function handleLocalImage(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.statusCode = 405;
    return res.end();
  }
  const sp = new URL(req.url ?? "", "http://x").searchParams;
  const q = sp.get("path");
  // Never trust a client-sent `cwd` query param; look up cwd server-side by agentId only.
  const agentId = sp.get("agentId") || sp.get("agent") || "";
  const agentCwd = agentId ? lookupAgentCwd(agentId) : null;
  const file = resolveAllowedImage(q, imageAllowedRoots(), agentCwd);
  if (!file) return sendJson(res, 404, { error: "not found" });
  res.statusCode = 200;
  res.setHeader("content-type", IMAGE_MIME[extname(file).toLowerCase()]);
  res.setHeader("content-length", String(statSync(file).size));
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("cache-control", "private, max-age=3600");
  if (req.method === "HEAD") return res.end();
  createReadStream(file).on("error", () => res.destroy()).pipe(res);
}

// GET ?cwd=<path>: reads package.json scripts from the given workspace directory.
// Only allows directories that are trusted agent/team cwd paths.
async function handleWorkspacePackageScripts(req, res, rootDir, opts = {}) {
  if (req.method !== "GET") {
    res.statusCode = 405;
    return res.end();
  }
  try {
    const cwd = new URL(req.url, "http://x").searchParams.get("cwd") ?? "";
    if (!cwd || isUncLikePath(cwd)) return sendJson(res, 400, { ok: false, scripts: {} });
    const allowed = allowedAttachRoots(rootDir, opts);
    if (!lexicallyInside(cwd, allowed)) return sendJson(res, 403, { ok: false, error: "cwd not in allowed roots" });
    if (!existsSync(cwd) || !statSync(cwd).isDirectory()) {
      return sendJson(res, 400, { ok: false, scripts: {} });
    }
    const realCwd = realpathSync(resolve(cwd));
    if (!allowed.some((root) => insideDir(realCwd, root))) {
      return sendJson(res, 403, { ok: false, error: "cwd not in allowed roots" });
    }
    const pkgPath = join(realCwd, "package.json");
    if (!existsSync(pkgPath)) return sendJson(res, 200, { ok: true, scripts: {} });
    let pkgScripts = {};
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (pkg && typeof pkg.scripts === "object" && pkg.scripts !== null) {
        pkgScripts = pkg.scripts;
      }
    } catch {
      // invalid package.json – return empty
    }
    return sendJson(res, 200, { ok: true, scripts: pkgScripts });
  } catch (e) {
    if (sendServerFsError(res, e, "scripts")) return; // idea-249: an fs fault names the host path; log it, answer generic
    return sendJson(res, 400, { ok: false, error: String(e?.message ?? e) });
  }
}

// ---- E6a: bug-tester handlers (docs/PLAN_E6_TESTER_ROLES.md) ----
// Reached only through testerGated (TESTER_ROUTE_ALLOWLIST). Every one re-scopes to caller.allowedTeams and the Squad's bug
// lane, stamps the tester server-side, and answers with the tester's own data only (never the owner's inbox, registry
// paths, other Squads' cards or agent internals); free text going back out is host-path redacted.
const TESTER_REPORT_MAX_BYTES = Math.ceil(INBOX_MEDIA_MAX_BYTES / 3) * 4 + MAX_BODY_BYTES; // base64 screenshot + the JSON around it
const TESTER_TEXT_MAX_CHARS = 8000;
const TESTER_SOURCE = "alpha-tester";
const TESTER_THREAD_DEFAULT = 50;
const TESTER_THREAD_MAX = 200;
const TESTER_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
const testerStatus = (msg, status) => Object.assign(new Error(msg), { status });
const redactTester = (t) => redactHostPathTokens(String(t ?? ""));
const isPlainObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const testerName = (caller) => String(caller?.name ?? "").replace(/[\r\n\]]/g, " ").trim() || "tester";
/** The card header every tester card starts with (server-stamped). */
const testerStamp = (caller) => `[Alpha Tester: ${testerName(caller)}]`;

// ---- PTO-B1: the local owner on the same report/thread handlers (docs/lanes/playtest-overlay/PLAN_V1.md) ----
// The owner's in-game playtest dock (loopback + the per-install local token, auth.mjs isLocalOwner; PTO-B1b: or a paired
// owner device that authenticated with a header token) files reports and reads the reply thread through the handlers below
// with a synthetic caller that carries only its principal ("local-owner" or "device:<id>", never a secret). Differences from a tester: `teamId` is required
// (400 missing, 404 unknown; no default Squad), the card is stamped `[Owner playtest]` with source `owner-playtest` and the
// server-only meta `ownerPlaytest: true` + `ownerPlaytestBy: <principal>` (never testerDeviceId), clientReportId dedupes per
// (owner principal, Squad), a thread POST
// may tag only an owner-playtest card of that Squad and is sent as an owner line `[Owner playtest(· card:<id>)] `.
const OWNER_PLAYTEST_STAMP = "[Owner playtest]";
const OWNER_PLAYTEST_LOCAL = "local-owner";
/** The synthetic handler caller for one owner principal: OWNER_PLAYTEST_LOCAL or `device:<device id>`. */
const ownerPlaytestCaller = (principal) => Object.freeze({ kind: "owner-playtest", principal });
/** The principal that filed an owner-playtest card. A B1 card (before ownerPlaytestBy existed) was the local owner's. */
const ownerPlaytestByOf = (c) => (typeof c?.ownerPlaytestBy === "string" ? c.ownerPlaytestBy : OWNER_PLAYTEST_LOCAL);
const isOwnerPlaytest = (caller) => caller?.kind === "owner-playtest";
const ownerPlaytestChatPrefix = (cardId = null) => (cardId ? `[Owner playtest · card:${cardId}] ` : "[Owner playtest] ");
/** The card id an owner-playtest chat line carries (`[Owner playtest · card:<id>] ...`), or null. */
const ownerPlaytestChatCardId = (text) => /^\[Owner playtest · card:(idea-\d{1,12})\] /.exec(String(text ?? ""))?.[1] ?? null;

/** The registry records of the caller's allowedTeams (runner-api testerTeamRecords over teams.json). */
function testerTeamsOf(caller, rootDir) {
  return testerTeamRecords(caller, loadTeamsForInbox(rootDir));
}

/** The allowed Squad a tester request names (`teamId`, default its first): 403 outside allowedTeams, 404 gone, 409 no bug lane. */
function testerTeamFor(caller, teamId, rootDir) {
  if (isOwnerPlaytest(caller)) return ownerPlaytestTeamFor(teamId, rootDir);
  const allowed = (caller?.allowedTeams ?? []).map((t) => String(t).trim().toLowerCase());
  const want = typeof teamId === "string" && teamId.trim() ? teamId.trim().toLowerCase() : allowed[0] ?? "";
  if (!want || !allowed.includes(want)) throw testerStatus("forbidden: that Squad is not on this tester's invite", 403);
  const team = testerTeamsOf(caller, rootDir).find((t) => String(t.id).trim().toLowerCase() === want);
  if (!team) throw testerStatus(`Squad "${want}" not found`, 404);
  const laneId = resolveBugLaneId(team);
  if (!laneId) throw testerStatus(`Squad "${team.id}" has no bug lane`, 409);
  return { team, laneId };
}

/** PTO-B1: the Squad an owner playtest request names. `teamId` is required: 400 missing, 404 unknown, 409 no bug lane. */
function ownerPlaytestTeamFor(teamId, rootDir) {
  if (typeof teamId !== "string" || !teamId.trim()) throw testerStatus("teamId is required", 400);
  const want = teamId.trim().toLowerCase();
  const team = TEAM_ID_OK.test(want) ? loadTeamsForInbox(rootDir).find((t) => t && String(t.id ?? "").trim().toLowerCase() === want) : null;
  if (!team) throw testerStatus(`Squad "${redactTester(want.slice(0, 64))}" not found`, 404);
  const laneId = resolveBugLaneId(team);
  if (!laneId) throw testerStatus(`Squad "${team.id}" has no bug lane`, 409);
  return { team, laneId };
}

/** The live bug-intake agent of `team` (bug lane Buddy, else its Lead), or null. Never creates one. */
async function testerIntakeAgentFor(backend, team) {
  const agents = await backend.listAgents().catch(() => []);
  const a = pickBugIntakeAgent(Array.isArray(agents) ? agents : [], team);
  return a && !a.archivedAt ? a : null;
}

function sendTesterError(res, e, what) {
  const status = [400, 403, 404, 405, 409, 413, 429].includes(e?.status) ? e.status : null;
  if (status) return sendJson(res, status, { ok: false, error: redactTester(e?.message ?? e) });
  if (sendServerFsError(res, e, what, INBOX_BUSY)) return;
  return sendServerError(res, e, what); // idea-249: detail to the log only
}

/** readBody for a tester route: a JSON object or a 400 (a bad body is the client's fault, never a 500). */
async function readTesterBody(req, limit = MAX_BODY_BYTES) {
  let body;
  try {
    body = await readBody(req, limit);
  } catch (e) {
    throw e?.status ? e : testerStatus("invalid JSON body", 400);
  }
  if (!isPlainObj(body)) throw testerStatus("body must be a JSON object", 400);
  return body;
}

/** The tester's free text: non-empty, at most TESTER_TEXT_MAX_CHARS, control characters and prompt fences defanged. */
function testerText(v) {
  const t = stripControl(String(typeof v === "string" ? v : "")).trim();
  if (!t) throw testerStatus("text is required", 400);
  if (t.length > TESTER_TEXT_MAX_CHARS) throw testerStatus(`text too long (${TESTER_TEXT_MAX_CHARS} chars max)`, 413);
  return defangPromptFences(t);
}
const stripControl = (s) => s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ""); // keeps \t and \n
/** One telemetry value: control chars out, capped, prompt fences defanged, code fences broken, one line. */
function clipTelemetry(v, max) {
  let t = stripControl(String(v)).replace(/\s*\n\s*/g, " ⏎ ").trim();
  if (t.length > max) t = `${t.slice(0, max)}…`;
  return defangPromptFences(t).replace(/`{3,}/g, (m) => "ʼ".repeat(m.length));
}
function safeJsonText(v) {
  try {
    return JSON.stringify(v) ?? "";
  } catch {
    return "";
  }
}

// Telemetry contract (locked with @playtest-overlay): the known fields below are sanitized and rendered into the card; any other
// key inside `telemetry` is kept on the stored card (forward-compat) as cleaned JSON, never rendered. Prototype keys are
// dropped at every depth, logLines is trimmed server-side to its last TESTER_LOG_LINES_MAX lines (never a reject) before it is
// defanged, and the stored telemetry must serialize to at most TESTER_TELEMETRY_MAX_BYTES UTF-8 bytes (413 otherwise).
export const TESTER_TELEMETRY_MAX_BYTES = 65536;
export const TESTER_LOG_LINES_MAX = 200;
const TESTER_TELEMETRY_MAX_DEPTH = 16;
const TESTER_RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const TESTER_TELEMETRY_KNOWN = new Set(["clickedPoint", "cursorNode", "scene", "state", "buildHash", "versionId", "logLines", "seed", "adapter", "viewport", "engine", "platform", "intent", "recentActions", "lastFocusedNode", "bucket", "buildId"]);

/** A forward-compat telemetry value as clean JSON: prototype keys dropped at every depth, control chars out, no non-finite numbers. */
function cleanTelemetryJson(v, depth = 0) {
  if (v === null || typeof v === "boolean") return v;
  if (typeof v === "string") return stripControl(v);
  if (typeof v === "number") return Number.isFinite(v) ? v : undefined;
  if (depth >= TESTER_TELEMETRY_MAX_DEPTH) return undefined;
  if (Array.isArray(v)) return v.map((x) => cleanTelemetryJson(x, depth + 1)).map((x) => (x === undefined ? null : x));
  if (isPlainObj(v)) {
    const out = {};
    for (const k of Object.keys(v)) {
      if (TESTER_RESERVED_KEYS.has(k)) continue;
      const c = cleanTelemetryJson(v[k], depth + 1);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  return undefined;
}

/**
 * The telemetry a report may carry, sanitized and capped: clickedPoint {x,y}, cursorNode, scene, state, buildHash, logLines,
 * seed, adapter {name,version}, viewport {w,h}, engine, platform, intent, recentActions {action,t}[], lastFocusedNode;
 * plus unknown keys when `keepUnknown` is enabled.
 * Throws 413 when the result serializes past TESTER_TELEMETRY_MAX_BYTES.
 */
export function sanitizeTesterTelemetry(src, { keepUnknown = false } = {}) {
  const t = isPlainObj(src) ? src : {};
  const out = {};
  const num = (v) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
  const str = (v) => typeof v === "string" && v.trim() !== "";
  if (isPlainObj(t.clickedPoint)) {
    const x = num(t.clickedPoint.x);
    const y = num(t.clickedPoint.y);
    if (x !== null && y !== null) out.clickedPoint = { x, y };
  }
  for (const [k, max] of [["cursorNode", 300], ["scene", 300], ["buildHash", 120], ["seed", 200], ["engine", 120], ["platform", 120]]) {
    if (str(t[k])) out[k] = clipTelemetry(t[k], max);
  }
  if (isPlainObj(t.adapter) && (str(t.adapter.name) || str(t.adapter.version))) {
    out.adapter = {
      ...(str(t.adapter.name) ? { name: clipTelemetry(t.adapter.name, 120) } : {}),
      ...(str(t.adapter.version) ? { version: clipTelemetry(t.adapter.version, 120) } : {}),
    };
  }
  if (isPlainObj(t.viewport)) {
    const w = num(t.viewport.w);
    const h = num(t.viewport.h);
    if (w !== null && h !== null) out.viewport = { w, h };
  }
  if (t.state !== undefined && t.state !== null) {
    const raw = typeof t.state === "string" ? t.state : safeJsonText(cleanTelemetryJson(t.state)).slice(0, 4000);
    if (raw.trim()) out.state = clipTelemetry(raw, 2000);
  }
  if (Array.isArray(t.logLines)) {
    // trim to the newest lines first (never a reject), then clip + defang each
    const lines = t.logLines.filter((l) => typeof l === "string").slice(-TESTER_LOG_LINES_MAX).map((l) => clipTelemetry(l, 500));
    if (lines.length) out.logLines = lines;
  }
  if (t.intent === "note" || t.intent === "apply") out.intent = t.intent;
  const bucket = sanitizeBucket(t.bucket);
  if (bucket) out.bucket = bucket;
  const buildId = sanitizeBuildId(t.buildId);
  if (buildId) out.buildId = buildId;
  if (str(t.lastFocusedNode)) {
    const path = clipTelemetry(t.lastFocusedNode, 300).slice(0, 300);
    if (path) out.lastFocusedNode = path;
  }
  if (Array.isArray(t.recentActions)) {
    const actions = [];
    for (let i = t.recentActions.length - 1; i >= 0 && actions.length < 10; i--) {
      const item = t.recentActions[i];
      if (!isPlainObj(item) || !str(item.action) || item.action.length > 64 || !Number.isFinite(item.t)) continue;
      const action = clipTelemetry(item.action, 64);
      if (action && action.length <= 64) actions.push({ action, t: item.t });
    }
    if (actions.length) out.recentActions = actions.reverse();
  }
  if (keepUnknown) {
    for (const k of Object.keys(t)) {
      if (TESTER_TELEMETRY_KNOWN.has(k) || TESTER_RESERVED_KEYS.has(k) || !k.trim() || k.length > 128) continue;
      const c = cleanTelemetryJson(t[k], 1);
      if (c !== undefined) out[k] = c;
    }
  }
  if (Buffer.byteLength(safeJsonText(out), "utf8") > TESTER_TELEMETRY_MAX_BYTES) {
    throw testerStatus(`telemetry too large (${TESTER_TELEMETRY_MAX_BYTES} bytes of JSON max after logLines trimming)`, 413);
  }
  return out;
}

/** The card text of a tester report: the server stamp, the tester's words, then the telemetry as a fixed markdown block. */
function testerReportMarkdown(caller, text, tel) {
  const facts = [tel.intent === "note" ? "- Intent: note (inert)" : "- Intent: apply"];
  if (tel.scene) facts.push(`- Scene: ${tel.scene}`);
  if (tel.state) facts.push(`- State: ${tel.state}`);
  if (tel.buildHash) facts.push(`- Build: ${tel.buildHash}`);
  if (tel.versionId) facts.push(`- Version: ${tel.versionId}`);
  if (tel.bucket) facts.push(`- Bucket: ${tel.bucket}`);
  if (tel.buildId) facts.push(`- BuildId: ${tel.buildId}`);
  if (tel.seed) facts.push(`- Seed: ${tel.seed}`);
  if (tel.engine) facts.push(`- Engine: ${tel.engine}`);
  if (tel.platform) facts.push(`- Platform: ${tel.platform}`);
  if (tel.adapter) facts.push(`- Adapter: ${[tel.adapter.name, tel.adapter.version].filter(Boolean).join(" ")}`);
  if (tel.viewport) facts.push(`- Viewport: ${tel.viewport.w}x${tel.viewport.h}`);
  if (tel.clickedPoint) facts.push(`- Clicked point: x=${tel.clickedPoint.x}, y=${tel.clickedPoint.y}`);
  if (tel.cursorNode) facts.push(`- Cursor node: ${tel.cursorNode}`);
  if (tel.lastFocusedNode) facts.push(`- Last focused: ${tel.lastFocusedNode}`);
  if (tel.recentActions?.length) facts.push(`- Recent actions: ${tel.recentActions.map(({ action, t }) => `${action} (${t})`).join(", ")}`);
  if (tel.logLines?.length) facts.push(`- Log (last ${tel.logLines.length} lines):`, "```text", ...tel.logLines, "```");
  return [isOwnerPlaytest(caller) ? OWNER_PLAYTEST_STAMP : testerStamp(caller), text, "", "**Telemetry**", ...facts].join("\n");
}

/** Same magic-byte check as server/inbox.mjs sniffImage (which attachInboxMedia enforces): full 8-byte PNG signature. */
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
function sniffTesterImage(b) {
  if (b.length > 8 && b.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length > 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") return "image/webp";
  return "";
}

/** body.screenshotBase64 (plain or a data: URL; optional screenshotMime) -> { mime, bytes }, or null when absent. */
function decodeTesterScreenshot(body) {
  let b64 = typeof body.screenshotBase64 === "string" ? body.screenshotBase64.trim() : "";
  if (!b64) return null;
  let mime = typeof body.screenshotMime === "string" ? body.screenshotMime.split(";")[0].trim().toLowerCase() : "";
  const m = /^data:([a-z0-9.+/-]{1,64});base64,/i.exec(b64);
  if (m) {
    mime = m[1].toLowerCase();
    b64 = b64.slice(m[0].length);
  }
  b64 = b64.replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(b64)) throw testerStatus("screenshotBase64 is not base64", 400);
  if (Math.floor((b64.length * 3) / 4) > INBOX_MEDIA_MAX_BYTES + 2) throw testerStatus("screenshot too large (8 MB max)", 413);
  const bytes = Buffer.from(b64, /[-_]/.test(b64) ? "base64url" : "base64");
  if (!bytes.length) throw testerStatus("empty screenshot", 400);
  if (bytes.length > INBOX_MEDIA_MAX_BYTES) throw testerStatus("screenshot too large (8 MB max)", 413);
  // Always sniff the bytes, even with a client-declared mime: a mismatch fails here, before any card is parked, instead
  // of parking a card whose attachInboxMedia then fails (and whose clientReportId would then dedupe the valid resend).
  const sniffed = sniffTesterImage(bytes);
  if (!sniffed || (mime && mime !== sniffed)) throw testerStatus("screenshot must be png, jpeg or webp, and match its declared type", 400);
  return { mime: sniffed, bytes };
}

/** Park one tester card on `team`'s bug lane: forced source, lane and tester meta (addInboxCardsAsync scope). */
async function parkTesterCard(caller, team, laneId, text, rootDir, telemetry = null, clientReportId = null) {
  const owner = isOwnerPlaytest(caller);
  const who = owner ? { ownerPlaytest: true, ownerPlaytestBy: caller.principal } : { testerDeviceId: String(caller.id), testerDeviceName: testerName(caller) };
  const meta = { ...who, ...(telemetry ? { telemetry, intent: telemetry.intent } : {}), ...(clientReportId ? { clientReportId } : {}) };
  // `ideas: [text]`: one card whatever the line count (a plain multi-line `text` would be split into one card per line).
  const r = await addInboxCardsAsync({ ideas: [text], teamId: team.id }, rootDir, { teamId: team.id, laneId, source: owner ? OWNER_PLAYTEST_SOURCE : TESTER_SOURCE, meta });
  const card = r?.added?.[0];
  if (!card) throw new Error("tester card was not parked");
  return card;
}

const TESTER_CLIENT_REPORT_ID_MAX = 128;
/** body.clientReportId: absent -> null; else a 1..128 char string without control characters, or a 400. */
function testerClientReportId(v) {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !v.length || v.length > TESTER_CLIENT_REPORT_ID_MAX || /[\u0000-\u001f\u007f]/.test(v)) {
    throw testerStatus(`clientReportId must be a string of 1-${TESTER_CLIENT_REPORT_ID_MAX} characters`, 400);
  }
  return v;
}
/** The card this caller already filed for (team, clientReportId), or null. Scoped to the caller: another tester's id never matches. */
function findTesterReport(caller, teamId, clientReportId) {
  if (isOwnerPlaytest(caller)) {
    return readInboxCards().find((c) => isOwnerPlaytestCard(c) && ownerPlaytestByOf(c) === caller.principal && sameId(c.teamId, teamId) && c.clientReportId === clientReportId) ?? null;
  }
  return readInboxCards().find((c) => c?.testerDeviceId === caller.id && sameId(c.teamId, teamId) && c.clientReportId === clientReportId) ?? null;
}
/** In-flight reports keyed by (caller.id, teamId, clientReportId): a concurrent resend waits for the first instead of parking twice. */
const testerReportsInFlight = new Map();

/** A card as its tester sees it: no attachment paths, delivery target or other owner-side fields; text redacted. */
function testerCardView(c) {
  return {
    id: c.id,
    text: redactTester(c.text),
    teamId: c.teamId ?? null,
    laneId: c.laneId ?? null,
    status: c.status ?? "parked",
    source: c.source ?? TESTER_SOURCE,
    createdAt: c.createdAt ?? null,
    updatedAt: c.updatedAt ?? null,
    delivered: Boolean(c.deliveredAt),
    deliveredAt: c.deliveredAt ?? null,
    attachments: Array.isArray(c.attachments) ? c.attachments.length : 0,
  };
}

const TESTER_CARD_ID_RE = /^idea-\d{1,12}$/;
/** The caller's own card `cardId` (testerDeviceId === caller.id, on an allowed Squad), else 403 (also for a missing card). */
function ownTesterCard(caller, cardId) {
  const id = String(cardId ?? "").trim();
  const allowed = (caller?.allowedTeams ?? []).map((t) => String(t).toLowerCase());
  const card = /^idea-\d+$/.test(id) ? readInboxCards().find((c) => c?.id === id) : null;
  if (!card || card.testerDeviceId !== caller.id || !allowed.includes(String(card.teamId ?? "").toLowerCase())) {
    throw testerStatus("forbidden: not one of this tester's cards", 403);
  }
  return card;
}

/** PTO-B1: an owner-playtest report card `cardId` on `team`, else 403 (also for a missing card or a tester's card). */
function ownerPlaytestCard(cardId, team) {
  const id = String(cardId ?? "").trim();
  const card = /^idea-\d+$/.test(id) ? readInboxCards().find((c) => c?.id === id) : null;
  if (!card || !isOwnerPlaytestCard(card) || !sameId(card.teamId, team.id)) throw testerStatus("forbidden: not an owner playtest card of that Squad", 403);
  return card;
}

/**
 * Deliver a tester card to its bug lane: { delivered, deliveryError?, agentId }. A delivery failure is not a request error.
 * `agentClient`: the injected backend (createVibesquadMiddleware opts.backend, tests); null = sendInboxCard's own runner client.
 */
async function deliverTesterCard(cardId, rootDir, agentClient = null, { teamId = null, ownerPlaytest = false } = {}) {
  // B11a: a tester card for an asleep Squad stays parked (undelivered) until the owner wakes the folder or sends it by hand.
  // The owner's own playtest report is owner-typed and always goes through.
  if (!ownerPlaytest && teamId && scheduler.isWorkWakeBlocked({ project: String(teamId) }, { rootDir })) {
    return { delivered: false, reason: "Squad asleep", agentId: null };
  }
  try {
    const r = await sendInboxCard({ cardId, ...(agentClient ? { agentClient } : {}) }, rootDir);
    return { delivered: true, agentId: r?.agentId ?? r?.card?.deliveredTo ?? null };
  } catch (e) {
    return { delivered: false, deliveryError: redactTester(e?.message ?? e), agentId: null };
  }
}

/** Test hook (B11a): the tester-card delivery gate. */
export const _deliverTesterCardForTest = (...a) => deliverTesterCard(...a);

/** GET /api/teams, /__vibesquad/teams for a tester: its Squads only, each with just its bug lane; no paths, no other lanes. */
function handleTesterTeams(req, res, { rootDir, caller }) {
  if (req.method !== "GET") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  try {
    const str = (v) => (typeof v === "string" && v.trim() ? redactTester(v) : undefined);
    const teams = testerTeamsOf(caller, rootDir).map((team) => {
      const laneId = resolveBugLaneId(team);
      const lane = (Array.isArray(team.lanes) ? team.lanes : []).find((l) => l?.id === laneId);
      const pick = (o, keys) => Object.fromEntries(keys.map((k) => [k, str(o?.[k])]).filter(([, v]) => v !== undefined));
      return { id: String(team.id), ...pick(team, ["name", "title"]), lanes: laneId ? [{ id: laneId, ...pick(lane, ["name", "title", "code"]), kind: "bug" }] : [] };
    });
    return sendJson(res, 200, { teams, hostId: getHostId() });
  } catch (e) {
    return sendTesterError(res, e, "tester teams");
  }
}

// Owner principals have their own note thread, disjoint from alpha tester device ids.
const testerNoteThreadId = (caller) => isOwnerPlaytest(caller) ? `owner-playtest:${caller.principal}` : String(caller.id);
const testerStoredLineView = (l) => ({
  id: `tt:${l.seq}`,
  role: l.role,
  text: redactTester(l.text),
  ts: l.ts ?? null,
  ...(l.cardId ? { cardId: l.cardId } : {}),
  ...(l.kind === "note" ? { kind: "note" } : {}),
});
function appendTesterNote(caller, card) {
  // Recover the original report prose from the parked card, including on retries.
  const end = card.text.lastIndexOf("\n\n**Telemetry**\n");
  const text = card.text.slice(card.text.indexOf("\n") + 1, end < 0 ? undefined : end);
  return appendTesterThreadLine(testerNoteThreadId(caller), {
    role: "user", kind: "note", teamId: card.teamId, cardId: card.id, text: `[NOTE · inert · ${card.id}] ${text}`,
  });
}

/**
 * POST /__vibesquad/tester/report: { teamId?, text, telemetry? | clickedPoint/cursorNode/scene/state/buildHash/logLines,
 * screenshotBase64?, screenshotMime? } -> one card on the Squad's bug lane (source alpha-tester, tester meta), its screenshot
 * attached, delivered to the bug-intake agent for apply, or stored in the thread for note.
 * Answers { ok, cardId, intent, delivered, deliveryError?, laneId, threadAgentId }.
 */
async function handleTesterReport(req, res, { rootDir, caller, backend, deliveryClient = null }) {
  if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  try {
    const body = await readTesterBody(req, TESTER_REPORT_MAX_BYTES);
    const { team, laneId } = testerTeamFor(caller, body.teamId, rootDir);
    const clientReportId = testerClientReportId(body.clientReportId);
    const text = testerText(body.text);
    const fromTelemetry = isPlainObj(body.telemetry);
    const submittedTelemetry = fromTelemetry ? body.telemetry : body;
    const requestedIntent = Object.hasOwn(body, "intent") ? body.intent : submittedTelemetry.intent;
    const intent = requestedIntent == null || requestedIntent === "" ? "apply" : requestedIntent;
    if (intent !== "note" && intent !== "apply") throw testerStatus("intent must be note or apply", 400);
    const telemetry = sanitizeTesterTelemetry({ ...submittedTelemetry, intent }, { keepUnknown: fromTelemetry });
    const shot = decodeTesterScreenshot(body); // validated before the card exists: a bad screenshot parks nothing
    const home = process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
    const versionId = await resolveVersionIdByCommit(home, String(team.id).toLowerCase(), telemetry.buildHash, submittedTelemetry.versionId);
    if (versionId) telemetry.versionId = versionId;
    else delete telemetry.versionId; // only a server-resolved ready version may supply the hit sha
    if (!clientReportId) return sendJson(res, 200, await fileTesterReport({ caller, team, laneId, text, telemetry, shot, rootDir, backend, deliveryClient, submittedVersionId: submittedTelemetry.versionId }));
    // Idempotent resend: scoped to (caller.id, teamId, clientReportId), so one tester can never probe another's ids.
    // PTO-B1: the owner's key has another shape (4 items), so it can never collide with a tester device's key; PTO-B1b: it
    // carries the owner principal, so the local owner and each owner device dedupe only their own retries.
    const key = JSON.stringify(isOwnerPlaytest(caller) ? [OWNER_PLAYTEST_SOURCE, String(caller.principal), String(team.id).toLowerCase(), clientReportId] : [String(caller.id), String(team.id).toLowerCase(), clientReportId]);
    for (let pending = testerReportsInFlight.get(key); pending; pending = testerReportsInFlight.get(key)) await pending.catch(() => {});
    const prior = findTesterReport(caller, team.id, clientReportId);
    if (prior) {
      // resend reconcile deferred until @sch TS7b persists meta.reportId
      if (prior.intent === "note") {
        // Reconcile a retry if the card was persisted before its thread append completed.
        await appendTesterNote(caller, prior);
        return sendJson(res, 200, { ok: true, cardId: prior.id, delivered: false, intent: "note", laneId: prior.laneId ?? laneId, threadAgentId: null, deduplicated: true });
      }
      const threadAgentId = prior.deliveredTo ?? (await testerIntakeAgentFor(backend, team))?.id ?? null;
      return sendJson(res, 200, { ok: true, cardId: prior.id, delivered: Boolean(prior.deliveredAt), intent: "apply", laneId: prior.laneId ?? laneId, threadAgentId, deduplicated: true });
    }
    const run = fileTesterReport({ caller, team, laneId, text, telemetry, shot, rootDir, backend, deliveryClient, clientReportId, submittedVersionId: submittedTelemetry.versionId });
    testerReportsInFlight.set(key, run);
    try {
      return sendJson(res, 200, await run);
    } finally {
      testerReportsInFlight.delete(key);
    }
  } catch (e) {
    return sendTesterError(res, e, "tester report");
  }
}

/** The agent still working in the branch's own folder hears about the mark too. Bugs keeps the card, so nobody fixes it twice. */
async function tellBuilder(backend, team, branch, card, text, alreadyTold) {
  try {
    const agents = await backend.listAgents();
    const builder = agents.filter(a => !a.archivedAt && a.id !== alreadyTold && a.labels?.role !== "review" && !["closed", "error"].includes(a.status)
      && sameId(a.labels?.team, team.id) && typeof a.cwd === "string" && basename(a.cwd) === branch)
      .sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")))[0];
    if (!builder) return false;
    await backend.sendAgentPrompt(builder.id, `The owner tried your build of ${branch} and marked it (card:${card.id}, with the Bugs agent):\n${sanitizeTesterInput(text)}\n`
      + `If you are still working on this branch, agree with the Bugs agent who fixes it. Once the fix is committed: vs version preview ${branch} --fixed ${card.id}`, { serverPing: true });
    return true;
  } catch {
    return false;
  }
}

/** Park, attach and deliver one validated tester report; resolves to the POST /tester/report answer body. */
async function fileTesterReport({ caller, team, laneId, text, telemetry, shot, rootDir, backend, deliveryClient = null, clientReportId = null, submittedVersionId = null }) {
  const build = await versionCommit(process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad"), String(team.id).toLowerCase(), telemetry.versionId ?? submittedVersionId, { anyStatus: true });
  // Whoever picks this up needs the branch it was seen on, and how to tell the Try page that it is fixed.
  const buildFacts = build?.branch && isOwnerPlaytest(caller) && telemetry.intent === "apply"
    ? `\n- Seen on: branch ${build.branch} at ${build.commit.slice(0, 10)}\n- When fixed on that branch: vs version preview ${build.branch} --fixed <this card's id>` : "";
  const card = await parkTesterCard(caller, team, laneId, testerReportMarkdown(caller, text, telemetry) + buildFacts, rootDir, telemetry, clientReportId);
  const out = { ok: true, cardId: card.id, laneId, intent: card.intent };
  if (shot) {
    try {
      await attachInboxMedia({ cardId: card.id, mime: shot.mime, bytes: shot.bytes });
      out.screenshotAttached = true;
    } catch (e) {
      out.screenshotAttached = false;
      out.screenshotError = redactTester(e?.message ?? e);
    }
  }
  // Riff-and-Return R1: also an open preview hit (sha from versionId->commit, else buildHash; none when unknown). Never fails the
  // report; the screenshot is referenced only once its attachment succeeded.
  await fileRiffHit({ home: process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad"), project: String(team.id).toLowerCase(), text, tel: telemetry, card, shot: out.screenshotAttached ? shot : null, submittedVersionId });
  if (card.intent === "note") {
    await appendTesterNote(caller, card);
    return { ...out, delivered: false, threadAgentId: null };
  }
  const d = await deliverTesterCard(card.id, rootDir, deliveryClient, { teamId: team.id, ownerPlaytest: isOwnerPlaytest(caller) });
  out.delivered = d.delivered;
  if (d.deliveryError) out.deliveryError = d.deliveryError;
  if (d.reason) out.reason = d.reason;
  if (build?.branch && isOwnerPlaytest(caller)) out.toldBuilder = await tellBuilder(backend, team, build.branch, card, text, d.agentId);
  out.threadAgentId = d.agentId ?? (await testerIntakeAgentFor(backend, team))?.id ?? null;
  return out;
}

/**
 * GET /__vibesquad/tester/thread?teamId=&limit=&after= -> { ok, teamId, laneId, agent: { id, title, status } | null, messages,
 * cursor }; `after` (a message id) returns only the messages strictly after it when it is still in the window; `cursor` is the
 * last returned id (or `after` when nothing is newer, or null). messages[] carry `cardId` when the line was card-tagged.
 * PTO v1.2 T: a bug-tester gets its own per-device thread (ids `tt:<seq>`): the lines it posted (delivered report cards,
 * notes, thread / runner input lines) and agent replies addressed to its cards (`vs inbox reply`). The owner-playtest caller
 * (local owner / owner device) sees its own notes alongside the intake agent's timeline.
 * POST { teamId?, text, cardId? } -> the line goes to the bug-intake agent, prefixed (with `card:<cardId>` for one of the
 * caller's own cards on that Squad) and non-owner -> { ok, agentId }.
 */
async function handleTesterThread(req, res, { rootDir, caller, backend, homeDir }) {
  try {
    if (req.method === "GET") {
      const q = new URL(req.url, "http://x").searchParams;
      const { team, laneId } = testerTeamFor(caller, q.get("teamId") || q.get("team") || "", rootDir);
      const limit = Math.min(Math.max(Number(q.get("limit")) || TESTER_THREAD_DEFAULT, 1), TESTER_THREAD_MAX);
      const after = (q.get("after") ?? "").trim();
      const a = await testerIntakeAgentFor(backend, team);
      const agentView = a ? { id: a.id, title: redactTester(a.title ?? ""), status: String(a.status ?? "unknown") } : null;
      if (!isOwnerPlaytest(caller)) {
        // PTO v1.2 T: a bug-tester never gets the intake agent's raw timeline (owner chat, lane work, other testers). Only its
        // own stored lines and the replies addressed to its own cards (server/tester-thread.mjs), paged the same way.
        const all = testerThreadLines(String(caller.id), team.id, readInboxCards()).map(testerStoredLineView);
        const at = after ? all.findIndex((m) => m.id === after) : -1;
        const messages = at >= 0 ? all.slice(at + 1, at + 1 + limit) : all.slice(-limit);
        const cursor = messages.length ? messages[messages.length - 1].id : at >= 0 ? after : null;
        return sendJson(res, 200, { ok: true, teamId: String(team.id), laneId, agent: agentView, messages, cursor });
      }
      const notes = readTesterThread(testerNoteThreadId(caller), { teamId: team.id }).map(testerStoredLineView);
      const t = a ? await fetchTesterTimeline(backend, a.id, { limit: after ? TESTER_THREAD_MAX : limit }) : { entries: [] };
      const all = t.entries.map((e) => {
        const role = e.item.type === "user_message" ? "user" : "assistant";
        const cardId = role === "user" ? ownerPlaytestChatCardId(e.item.text) : null;
        return { id: `${a.id}:${e.seqStart ?? ""}`, role, text: e.item.text, ts: e.timestamp ?? null, ...(cardId ? { cardId } : {}) };
      });
      if (notes.length) {
        all.push(...notes);
        all.sort((left, right) => String(left.ts ?? "").localeCompare(String(right.ts ?? "")));
      }
      const at = after ? all.findIndex((m) => m.id === after) : -1;
      const messages = at >= 0 ? all.slice(at + 1, at + 1 + limit) : all.slice(-limit);
      const cursor = messages.length ? messages[messages.length - 1].id : at >= 0 ? after : null;
      // Resolve the running build before the first report. Never expose version history to the dock.
      const build = {};
      if (q.has("buildHash")) {
        const home = homeDir || process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
        build.versionId = await resolveVersionIdByCommit(home, String(team.id).toLowerCase(), q.get("buildHash"));
      }
      return sendJson(res, 200, { ok: true, teamId: String(team.id), laneId, agent: agentView, messages, cursor, ...build });
    }
    if (req.method === "POST") {
      const body = await readTesterBody(req);
      const { team } = testerTeamFor(caller, body.teamId, rootDir);
      const text = testerText(body.text);
      let cardId = null;
      if (body.cardId !== undefined && body.cardId !== null) {
        if (typeof body.cardId !== "string" || !TESTER_CARD_ID_RE.test(body.cardId.trim())) throw testerStatus("cardId must be an inbox card id (idea-<n>)", 400);
        const card = isOwnerPlaytest(caller) ? ownerPlaytestCard(body.cardId, team) : ownTesterCard(caller, body.cardId);
        if (!sameId(card.teamId, team.id)) throw testerStatus("forbidden: not one of this tester's cards", 403);
        cardId = card.id;
      }
      const a = await testerIntakeAgentFor(backend, team);
      if (!a) throw testerStatus(`no live bug-intake agent in Squad "${team.id}"; your report is parked in the inbox`, 409);
      if (isOwnerPlaytest(caller)) await backend.sendAgentPrompt(a.id, `${ownerPlaytestChatPrefix(cardId)}${sanitizeTesterInput(text)}`, { owner: true });
      else {
        await sendTesterInput(backend, caller, a.id, text, { cardId });
        // PTO v1.2 T: the caller's own line, as the agent got it, in its own thread.
        await appendTesterThreadLine(String(caller.id), { role: "user", kind: "chat", teamId: team.id, cardId, text: stampTesterText(caller, sanitizeTesterInput(text), { cardId }) });
      }
      return sendJson(res, 200, { ok: true, agentId: a.id });
    }
    return sendJson(res, 405, { ok: false, error: "method not allowed" });
  } catch (e) {
    return sendTesterError(res, e, "tester thread");
  }
}

/** GET/POST /__vibesquad/inbox for a tester: list its own cards; park a plain text card on an allowed Squad's bug lane. */
async function handleTesterInbox(req, res, { rootDir, caller }) {
  try {
    if (req.method === "GET") {
      const q = new URL(req.url, "http://x").searchParams;
      const want = (q.get("teamId") || q.get("team") || "").trim().toLowerCase();
      const allowed = (caller.allowedTeams ?? []).map((t) => String(t).toLowerCase());
      if (want && want !== "all" && !allowed.includes(want)) throw testerStatus("forbidden: that Squad is not on this tester's invite", 403);
      const cards = readInboxCards()
        .filter((c) => c?.testerDeviceId === caller.id && allowed.includes(String(c.teamId ?? "").toLowerCase()))
        .filter((c) => !want || want === "all" || String(c.teamId).toLowerCase() === want)
        .filter((c) => c.status !== "archived")
        .map(testerCardView);
      return sendJson(res, 200, { ok: true, cards });
    }
    if (req.method === "POST") {
      const body = await readTesterBody(req);
      const { team, laneId } = testerTeamFor(caller, body.teamId, rootDir);
      const card = await parkTesterCard(caller, team, laneId, `${testerStamp(caller)}\n${testerText(body.text)}`, rootDir);
      return sendJson(res, 200, { ok: true, cardId: card.id, laneId, card: testerCardView(card) });
    }
    return sendJson(res, 405, { ok: false, error: "method not allowed" });
  } catch (e) {
    return sendTesterError(res, e, `tester inbox ${req.method === "GET" ? "list" : "add"}`);
  }
}

/** POST /__vibesquad/inbox/attachment?cardId= for a tester: raw image body onto one of its own undelivered cards. */
async function handleTesterInboxAttachment(req, res, { caller }) {
  if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  try {
    const card = ownTesterCard(caller, new URL(req.url, "http://x").searchParams.get("cardId"));
    const mime = String(req.headers["content-type"] || "");
    const bytes = await readRawBody(req, INBOX_MEDIA_MAX_BYTES, "attachment too large (8 MB max)");
    const r = await attachInboxMedia({ cardId: card.id, mime, bytes });
    return sendJson(res, 200, { ok: true, cardId: card.id, attachment: { mime: r?.attachment?.mime ?? null, bytes: r?.attachment?.bytes ?? bytes.length } });
  } catch (e) {
    if (!e?.status && e instanceof Error && !isServerSideFsError(e)) e.status = 400; // attachInboxMedia's validation errors
    return sendTesterError(res, e, "tester inbox attachment");
  }
}

/** POST /__vibesquad/inbox/send { cardId } for a tester: deliver one of its own cards to its bug lane. */
async function handleTesterInboxSend(req, res, { rootDir, caller, deliveryClient = null }) {
  if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  try {
    const body = await readTesterBody(req);
    const card = ownTesterCard(caller, body.cardId);
    if (card.deliveredAt) return sendJson(res, 200, { ok: true, cardId: card.id, delivered: true, already: true });
    const d = await deliverTesterCard(card.id, rootDir, deliveryClient, { teamId: card.teamId });
    return sendJson(res, 200, { ok: true, cardId: card.id, delivered: d.delivered, ...(d.deliveryError ? { deliveryError: d.deliveryError } : {}), ...(d.reason ? { reason: d.reason } : {}), agentId: d.agentId });
  } catch (e) {
    return sendTesterError(res, e, "tester inbox send");
  }
}

// Connect-style middleware: handles /__vibesquad/* and /api/*, calls next() for everything else.
// Everything except health, /ca.crt, /pair and /__vibesquad/local-login needs a paired device or a same-origin loopback
// caller. The caller is resolved once per request (auth.mjs callerFromRequest: owner | agent | unknown); every write and
// every gated read needs the owner, except AGENT_WRITE_ALLOWLIST for a verified agent (default-deny, X1c). A caller with
// neither proof is read-only (GET/HEAD, minus isGatedRead). opts.backend: the runner backend (tests); default shared.
export function createVibesquadMiddleware(rootDir = REPO_ROOT, opts = {}) {
  const readOnlyCache = createReadOnlyCache(opts.readOnlyCacheMs);
  const resolveSquadRoot = (id) => {
    const project = readTeamsConfig(rootDir).teams.find((team) => team.id === id);
    return project?.paths?.map((path) => resolveProjectPath(path, rootDir)).find(Boolean);
  };
  const verifyAgent = opts.verifyAgent ?? ((c) => (opts.backend ?? sharedRunnerBackend()).verifyAgent(c));
  const tryFrame = opts.tryFrame ?? createTryFrameStore();
  const scratchDownload = createScratchDownloadRoute({ secretsDir: opts.secretsDir });
  refreshRunnerRoster(); // background scan so the first file request already knows the runner worktrees
  // idea-2923 round 4 M1: start the guest CLI version probes now (async, bounded, never throws), so the first seat list
  // already has a verdict instead of `pending` seats.
  void warmGuestSeats(opts.councilCapOpts ?? {});
  return (req, res, next) => {
    const path = (req.url ?? "").split("?")[0];
    // Sandboxed try-frame assets carry no cookies and authenticate solely by their random per-build path token.
    // Over the relay, require an authenticated owner device before any file read.
    if (isTryFrameAssetPath(path)) {
      if (isRelayRequest(req) && resolveNonAgentCaller(req).kind !== "owner") {
        return sendJson(res, 403, { ok: false, error: "owner-only" });
      }
      return tryFrame.handleAssetRequest(req, res, path);
    }
    const isApi = path.startsWith("/__vibesquad/") || path.startsWith("/api/");
    // Sandboxed builds (iframe or direct tab) have opaque origin "null" and must never call VibeSquad's API.
    if (isApi && String(req.headers?.origin ?? "").trim().toLowerCase() === "null") {
      return sendCrossSiteRefused(req, res);
    }
    if (req.url === SCRATCH_DOWNLOAD_PATH || req.url === SCRATCH_ROOT_PATH) return scratchDownload(req, res);
    if (path === "/__vibesquad/proposals/stages" && req.method === "GET") useReadOnlyAuth(req);
    if (path === "/__vibesquad/proposals/find") useReadOnlyAuth(req);
    if (path === "/api/health" || path === "/__vibesquad/health") return handleHealth(req, res, rootDir);
    if (path === "/ca.crt") return handleCaCrt(req, res);
    if (path === "/pair") return handlePairRedeem(req, res);
    if (path === "/pair/status") return handlePairStatus(req, res); // E4b: cookie-scoped pending/approved/gone, nothing else
    if (path === "/__vibesquad/enter") return handleEnter(req, res);
    if (path === "/__vibesquad/local-login") return handleLocalLogin(req, res);
    if (path === "/__vibesquad/local-login/nonce") return handleLocalLoginNonce(req, res);
    if (path === "/__vibesquad/local-proof") return handleLocalProof(req, res); // X1 L3: server proves the token before `vs pair` sends it
    // E6a: a bug-tester never reaches anything through a doubled slash, backslash, %-encoding or dot segment (e.g. //api/settings,
    // which is not an API path and would otherwise fall through to next()). Checked only for such paths, so plain static
    // requests pay nothing.
    if (isSuspectPath(path) && testerDeviceOf(req)) return sendJson(res, 403, { error: "forbidden: bug-tester device cannot access this route" });
    // PTO R1 M1: an owner-playtest device credential is gated on EVERY path (API, static/SPA, suspect spellings), before the
    // trust check, the agent-header branch and caller resolution, so nothing (an x-vs-agent-id, a non-API path) can route it
    // around PLAYTEST_ROUTE_ALLOWLIST. Report/thread and judgment creation still refuse agent headers, cookies and relay in ownerPlaytestPrincipal.
    const playtestDev = playtestDeviceOf(req);
    if (playtestDev) return playtestGated(req, res, path, playtestCaller(playtestDev));
    if (isApi && !isTrusted(req)) {
      if (originRefusal(req)) return sendCrossSiteRefused(req, res); // X1-E4b L4: a cookie write that failed the same-origin proof
      if (isLocal(req)) return sendJson(res, 403, { error: "forbidden" });
      return sendJson(res, 401, { error: "unpaired device" });
    }
    // Agent headers need the runner (one GET /verify-agent per request); everything else resolves synchronously as before.
    if (isApi && req.headers?.["x-vs-agent-token"] != null && !hasAgentHeaders(req)) {
      return sendJson(res, 403, { error: "agent token requires an agent id" });
    }
    if (isApi && hasAgentHeaders(req)) {
      return callerFromRequest(req, { verifyAgent }).then(
        (caller) => withWakeOrigins(agentWakeFields(caller), () => gated(req, res, next, path, isApi, caller)),
        (e) => sendServerError(res, e, "agent caller check"), // idea-249
      );
    }
    return gated(req, res, next, path, isApi, isApi ? resolveNonAgentCaller(req) : { kind: ownerProof(req) ? "owner" : "unknown" });
  };

  function gated(req, res, next, path, isApi, caller) {
    if (caller.kind === "tester") return testerGated(req, res, path, caller); // E6a: first, before any owner/read-only rule
    if (caller.kind === "playtest") return playtestGated(req, res, path, caller); // PTO v1.1: defence in depth (the middleware gates it first)
    const owner = caller.kind === "owner";
    const write = req.method !== "GET" && req.method !== "HEAD";
    if (caller.kind === "denied") return sendJson(res, caller.status, { error: caller.error });
    const ownerActionPath = path === "/__vibesquad/owner-actions/preview" || path === "/__vibesquad/owner-actions/run";
    // Verified agents reach the refusal logger. The handler rejects them before preparing an action.
    if (ownerActionPath && caller.kind === "agent") return handleOwnerAction(req, res, caller, rootDir, opts, path.endsWith("/run"));
    if (path === "/__vibesquad/tester/report" || path === "/__vibesquad/tester/thread") return ownerPlaytestGated(req, res, path, caller);
    if (
      (path === "/__vibesquad/push/pending"
        || path === "/__vibesquad/push/act"
        || path === "/__vibesquad/push/native/config"
        || path === "/__vibesquad/push/native/endpoint")
      && !nativePushEnabled()
    ) {
      return sendJson(res, 404, { error: "NATIVE_PUSH_OFF" });
    }
    if (isApi && !owner && (write || isGatedRead(path, req.url))) {
      if (caller.kind !== "agent" && originRefusal(req)) return sendCrossSiteRefused(req, res); // X1-E4b L4 (never for an agent caller)
      if (write && (/^\/__vibesquad\/evidence\/[^/]+\/(protect|unprotect)$/.test(path)
        || /^\/__vibesquad\/versions\/session\/(position|park|resume)$/.test(path))) {
        return sendJson(res, 403, { ok: false, error: "owner-only" });
      }
      if (caller.kind !== "agent") return sendJson(res, 403, { error: READ_ONLY_ERROR, readOnly: true });
      if (req.method === "GET" && path === "/__vibesquad/preferences") return handlePreferences(req, res, caller, rootDir);
      if (req.method === "GET" && path === "/__vibesquad/lessons") return handleLessons(req, res, caller, rootDir);
      if (req.method === "GET" && path === "/api/commitments") return handleCommitments(req, res, caller, rootDir, opts);
      if (req.method === "GET" && isSchedulerAgentReadPath(path)) return handleScheduler(req, res, path, caller, rootDir, opts);
      if (!write || !agentWriteAllowed(path)) return sendJson(res, 403, { error: `agent ${caller.id} may not ${req.method} ${path} (owner-only route)` });
      // Successor creation and durable work consumed by the idle kicker require wake authority.
      if ([...PROVIDER_SWITCH_PATHS, "/__vibesquad/handoff", "/__vibesquad/lead-handoff", "/__vibesquad/lead-handoff/confirm", "/__vibesquad/brainstorm-restart",
        "/__vibesquad/inbox", "/__vibesquad/inbox/triage", "/__vibesquad/inbox/move", "/__vibesquad/brainstorm-summary",
        "/__vibesquad/proposals", "/api/commitments", "/api/commitments/try"].includes(path)
        && verifiedReadOnlySpawnCaller(caller)) return sendJson(res, 403, { error: READ_ONLY_SPAWN_ERROR });
    }
    const cachedRead = (run) => readOnlyCache(path, owner, run);
    // An owner write (install, toggle) can change what those reads return.
    if (write && owner) readOnlyCache.clear();
    if (path === "/__vibesquad/preferences") return handlePreferences(req, res, caller, rootDir);
    if (path === "/__vibesquad/preferences/promote") return handlePreferences(req, res, caller, rootDir, "promote");
    if (path === "/__vibesquad/preferences/feedback") return handlePreferences(req, res, caller, rootDir, "feedback");
    // The proposal endpoint applies its own 128 KiB limit (400) before the general size check.
    if (path === "/__vibesquad/proposals/stages") return handleProposalStages(req, res, rootDir);
    if (path === "/__vibesquad/proposals/find") return handleProposalFind(req, res, caller, rootDir);
    if (path === "/__vibesquad/proposals") return handleProposals(req, res, caller, rootDir, undefined, opts);
    if (path === "/__vibesquad/proposals/dispatch-check") return handleProposals(req, res, caller, rootDir, "dispatch-check");
    if (path === "/__vibesquad/proposals/apply") return handleProposals(req, res, caller, rootDir, "apply", opts);
    if (path === "/__vibesquad/proposals/authorize") return handleProposals(req, res, caller, rootDir, "authorize");
    if (path === "/__vibesquad/proposals/revoke-authorization") return handleProposals(req, res, caller, rootDir, "revoke-authorization");
    if (ownerActionPath) {
      return handleOwnerAction(req, res, caller, rootDir, opts, path.endsWith("/run"));
    }
    const bodyLimit = RUNNER_INPUT_RE.test(path) ? MAX_RUNNER_INPUT_BYTES : path === "/__vibesquad/inbox/attachment" ? INBOX_MEDIA_MAX_BYTES
      : CONFERENCE_ATTACHMENT_RE.test(path) ? CONFERENCE_IMAGE_MAX_BYTES
      : path === MOCK_ARTIFACTS_PATH || path.startsWith(MOCK_ARTIFACTS_PATH + "/") ? MOCK_BODY_BYTES
      : path === WIREFRAMES_PATH || path.startsWith(WIREFRAMES_PATH + "/") ? WIREFRAME_BODY_BYTES : MAX_BODY_BYTES; // @Dra M3b fix L2
    if (Number(req.headers["content-length"] ?? 0) > bodyLimit) {
      sendJson(res, 413, { error: "payload too large" });
      return refuseBody(req, bodyLimit); // bounded: never read a declared-oversize body to its end
    }
    if (path === "/api/auth/status" || path === "/__vibesquad/auth/status") return handleAuthStatus(req, res, rootDir);
    if (isSchedulerPath(path)) return handleScheduler(req, res, path, caller, rootDir, opts);
    if (path === TIMELINE_PROMISES_PATH) return handleTimelinePromises(req, res, caller, rootDir, opts);
    if (path === "/__vibesquad/leave") {
      if (caller.kind !== "owner") return sendJson(res, 403, { error: "leave digest requires owner" });
      if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
      const project = new URL(req.url, "http://x").searchParams.get("project");
      if (project !== null && !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(project)) {
        return sendJson(res, 400, { error: "invalid project" });
      }
      return readLeaveDigest({ project, rootDir, homeDir: opts.homeDir, backend: opts.backend ?? sharedRunnerBackend() })
        .then(data => sendJson(res, 200, data), error => sendServerError(res, error, "leave digest"));
    }
    if (path === EVIDENCE_PATH || path.startsWith(EVIDENCE_PATH + "/")) {
      return handleEvidence(req, res, path, caller, rootDir, { homeDir: opts.homeDir });
    }
    if (path === JUDGMENTS_PATH || path.startsWith(JUDGMENTS_PATH + "/")) {
      const principal = path === JUDGMENTS_PATH && req.method === "POST" ? ownerPlaytestPrincipal(req, caller) : null;
      return handleJudgments(req, res, path, caller, rootDir, { homeDir: opts.homeDir }, principal);
    }
    if (path === "/__vibesquad/try-builds") {
      return handleTryBuilds(req, res, caller, rootDir, { homeDir: opts.homeDir, repoRoot: opts.repoRoot, tryPreview: opts.tryPreview });
    }
    if (path === TRY_FRAME_PREFIX) {
      if (caller.kind !== "owner") return sendJson(res, 403, { ok: false, error: "owner-only" });
      if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
      return readCleanBody(req).then(
        body => {
          const result = tryFrame.issueToken({ project: body.project, versionId: body.versionId, homeDir: opts.homeDir });
          return sendJson(res, result.status, result.status === 200
            ? { ok: true, url: result.url, expiresAt: result.expiresAt }
            : { ok: false, error: result.error });
        },
        e => sendJson(res, e?.status === 413 ? 413 : 400, { ok: false, error: "Invalid request" }),
      );
    }
    if (path === VERSIONS_PATH || path.startsWith(VERSIONS_PATH + "/")) {
      return handleVersions(req, res, path, caller, rootDir, { homeDir: opts.homeDir });
    }
    if (path === MOCK_ARTIFACTS_PATH || path.startsWith(MOCK_ARTIFACTS_PATH + "/")) {
      return handleMockArtifacts(req, res, path, caller, rootDir, { homeDir: opts.homeDir, mockDispatch: opts.mockDispatch });
    }
    if (path === WIREFRAMES_PATH || path.startsWith(WIREFRAMES_PATH + "/")) {
      return handleWireframes(req, res, path, caller, rootDir, { homeDir: opts.homeDir });
    }
    if (path === "/__vibesquad/doc-diff") return handleDocDiff(req, res, caller, rootDir, false);
    if (path === "/__vibesquad/doc-diff/mark-read") return handleDocDiff(req, res, caller, rootDir, true);
    if (path === "/__vibesquad/lessons") return handleLessons(req, res, caller, rootDir);
    const keepBuilding = /^\/__vibesquad\/teams\/([A-Za-z0-9_-]+)\/keep-building$/.exec(path);
    if (keepBuilding) {
      if (caller.kind !== "owner") return sendJson(res, 403, { error: "Owner only" });
      if (req.method !== "PUT") return sendJson(res, 405, { error: "Use PUT" });
      const teamId = keepBuilding[1];
      return readBody(req, 1024).then(async body => {
        if (typeof body?.enabled !== "boolean" || Object.keys(body).length !== 1) {
          return sendJson(res, 400, { error: "Expected only a boolean enabled" });
        }
        const settings = opts.homeDir ? { file: join(opts.homeDir, "settings.json") } : {};
        const result = await withKeepBuildingTeam(rootDir, teamId, body.enabled,
          () => prepareQuietHoursExemption(teamId, body.enabled, settings));
        if (result.changed) {
          try {
            appendVsLogEntry({ teamId, type: "metric", agent: "desk", text: body.enabled ? "keep-building:on" : "keep-building:off" },
              { homeDir: opts.homeDir });
          } catch { console.warn("[desk] Could not record overnight setting for Return"); }
        }
        sendJson(res, result.status, result.body);
      }, e => sendJson(res, e?.status === 413 ? 413 : 400, { error: "Invalid request" }))
        .catch(() => sendJson(res, 503, { error: "Could not save the overnight setting. Check project and quiet hours settings." }));
    }
    const directionRoute = /^\/__vibesquad\/teams\/([A-Za-z0-9_-]+)\/direction$/.exec(path);
    if (directionRoute) {
      if (req.method !== "PUT") return sendJson(res, 405, { error: "use PUT" });
      return handleTeamsPatch(req, res, rootDir, directionRoute[1], opts);
    }
    if (path === "/api/teams") return handleTeams(req, res, rootDir, opts);
    if (path === "/api/profiles") return handleProfiles(req, res, owner);
    if (path === "/api/commitments" || path === "/api/commitments/try") return handleCommitments(req, res, caller, rootDir, opts);
    if (path === "/__vibesquad/providers/modes") return handleProviderModes(req, res, caller, rootDir);
    if (path === "/__vibesquad/providers/reconcile") return handleProviderReconciliation(req, res, caller, rootDir);
    if (path === "/__vibesquad/providers/budget") return handleProviderSetting(req, res, caller, rootDir, saveProviderBudget);
    if (path === "/__vibesquad/providers/chain") return handleProviderSetting(req, res, caller, rootDir, saveProviderChain);
    if (path === "/__vibesquad/providers/disabled") return handleProvidersDisabled(req, res, caller, rootDir);
    if (path.startsWith("/api/storybook/") && handleStorybookVaultRoute(req, res, { rootDir, caller, ...opts.storybook })) return; // Obsidian vault round trip (writes owner-only)
    if (path.startsWith("/api/storybook/") && handleStorybookAuthorRoute(req, res, { rootDir, caller, ...opts.storybook })) return; // owner-only authoring on review branch
    if (path.startsWith("/api/storybook/") && handleStorybookMarksRoute(req, res, { rootDir, ...opts.storybook })) return; // V6 owner marks (POST = owner write, same guard)
    if (path.startsWith("/api/storybook/") && handleStorybookRoute(req, res, { rootDir, caller, ...opts.storybook })) return; // SB4; behind the same guard as /api/teams (POST refresh = owner write)
    if (path === "/__vibesquad/local-image") return handleLocalImage(req, res);
    if (path === "/VibeSquad-setup.exe" || path === "/__vibesquad/desktop/VibeSquad-setup.exe") {
      return handleDesktopInstaller(req, res, rootDir);
    }
    if (path === "/__vibesquad/android/release") {
      return handleAndroidRelease(req, res, rootDir);
    }
    if (isAndroidApkPath(path)) {
      return handleAndroidApk(req, res, rootDir);
    }
    if (path === "/__vibesquad/desktop/update.json") {
      return handleDesktopUpdateJson(req, res, rootDir);
    }
    if (!path.startsWith("/__vibesquad/")) return next?.();
    if (path.startsWith("/__vibesquad/runner/")) return handleRunnerApi(req, res, { readBody: (r) => readBody(r, bodyLimit), sendJson, caller, rootDir, testerTeams: null, appendLog: appendVsLogEntry, ...(opts.homeDir ? { homeDir: opts.homeDir } : {}), ...(opts.backend ? { backend: opts.backend } : {}), ...(opts.suiteProgressReader ? { suiteProgressReader: opts.suiteProgressReader } : {}), ...(opts.teamsRegistryReader ? { teamsRegistryReader: opts.teamsRegistryReader } : {}) });
    if (path === "/__vibesquad/schedules" || path.startsWith("/__vibesquad/schedules/")) return handleSchedulesApi(req, res, { readBody, sendJson });
    // idea-343: gh-repos / gh-clone (git-api NO_CWD_ACTIONS) need the owner, by the same gate as every git route and as runner
    // spawn above: GET gh-repos is a gated read (isGatedRead -> isGitPath), POST gh-clone a write, so a local-token owner,
    // a paired LAN device or a relay owner device reaches them; a read-only loopback caller gets 403; an agent caller gets
    // 403 too (neither route is in AGENT_WRITE_ALLOWLIST, and a gated GET is never open to agents). No host-only gate: an
    // owner remote session can already spawn agents that run shell, so a loopback-only clone protected nothing.
    if (isGitPath(path)) return handleGitApi(req, res, { readBody, sendJson, resolveCwd: (cwd) => resolveShellCwd(cwd, rootDir, opts), projectsDir: () => primaryProjectsDir(rootDir) });
    if (isTerminalsPath(path)) return handleTerminalsApi(req, res, { readBody, sendJson, resolveCwd: (cwd) => resolveShellCwd(cwd, rootDir, opts) });
    if (path.startsWith("/__vibesquad/conference/")) {
      // Room titles are owner input. Preserve only that exception to the internal body key filter.
      const readRoomBody = async (r) => {
        // Leave room for JSON escaping so field validation can report the character limit.
        const body = await readBody(r, 2 * 1024 * 1024);
        if (!body || typeof body !== "object" || Array.isArray(body)) return null;
        return { ...sanitizeBody(body), title: body.title };
      };
      return handleConference(req, res, { owner, resolveSquadRoot, backend: opts.backend ?? sharedRunnerBackend(), rootDir, sendJson, readBody: readRoomBody, readRawBody, service: opts.conferenceRoom, capOpts: opts.councilCapOpts });
    }
    if (path === "/__vibesquad/providers" || path.startsWith("/__vibesquad/providers/")) return handleProvidersApi(req, res, { sendJson: (r, status, data) => sendFor(req, r, status, data, rootDir), readBody: readCleanBody });
    switch (path) {
      case "/__vibesquad/pair/start":
        return handlePairStart(req, res, readBody);
      case "/__vibesquad/pair/pending": // E4b: tickets waiting on this paired device's Approve
        return handlePairPending(req, res);
      case "/__vibesquad/pair/approve": // E4b: minting device only (owner-gated as non-GET above, re-checked inside)
        return handlePairApprove(req, res, readBody);
      case "/__vibesquad/devices":
        return handleDevices(req, res);
      case "/__vibesquad/devices/revoke":
        return handleRevoke(req, res, readBody);
      case "/__vibesquad/teams":
        return handleTeams(req, res, rootDir, opts);
      case "/__vibesquad/first-run/status":
        if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
        return cachedRead(() => inspectFirstRunStatus(opts.firstRun)).then((st) => sendJson(res, 200, st), (e) => sendServerError(res, e, "first-run status")); // idea-249
      case "/__vibesquad/settings":
        return handleSettings(req, res).catch((e) => {
          console.warn(`[vibesquad] settings request failed: ${e?.message ?? e}`); // idea-242 L1: detail to the log only
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: "settings request failed; see the server log" });
        });
      case "/__vibesquad/log":
        return handleLog(req, res, opts);
      case "/__vibesquad/attach":
      case "/__vibesquad/attach-files":
        return handleAttach(req, res, rootDir, opts);
      case "/__vibesquad/handoff":
        return handleHandoff(req, res, rootDir);
      case "/__vibesquad/brainstorm-summary":
        return handleBrainstormSummary(req, res, rootDir);
      case "/__vibesquad/vs-log":
        return handleVsLog(req, res, opts, rootDir);
      // The page calls /unstick/ask: a server from before the list existed does not know that path, so it cannot close everything unasked.
      case "/__vibesquad/unstick/ask":
      case "/__vibesquad/unstick": // owner-only: POST is gated above (isOwner for every non-GET)
        if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
        return readBody(req).then((body) => unstick({ close: body?.close, confirmRestart: body?.confirmRestart === true })).then((r) => sendJson(res, 200, r), (e) => sendCaughtError(req, res, e, "unstick")); // idea-249 L2: a bad body stays 400
      case "/__vibesquad/restart-runner": // owner-only (same guard as Unstick): park live turns cleanly, then restart the runner
        if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
        return forceRestartRunner().then((r) => sendJson(res, 200, r), (e) => sendServerError(res, e, "restart-runner")); // idea-249
      case "/__vibesquad/restart-host": // H2 (idea-74): owner-only coordinated server+runner restart (gated read + in-handler check)
        return handleRestartHost(req, res, { owner, rootDir });
      // @desk D2 (tierA-security): Decision Desk feed + batch answer. Owner-only twice: a gated read / a write that is not in
      // AGENT_WRITE_ALLOWLIST (so an agent caller is 403 above and can never answer a needs-you), then the in-handler check.
      case RETURN_PATH: {
        if (caller.kind !== "owner") return sendJson(res, 403, { error: "return digest requires owner" });
        if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
        const params = new URL(req.url, "http://x").searchParams;
        res.setHeader("cache-control", "no-store");
        return buildReturnDigest({
          since: params.get("since"), project: params.get("project"), portfolio: params.get("portfolio") === "1", rootDir, homeDir: opts.homeDir,
          backend: opts.backend ?? sharedRunnerBackend(),
        }).then(data => sendFor(req, res, 200, { ok: true, ...data }, rootDir),
          error => sendCaughtError(req, res, error, "return digest", { rootDir }));
      }
      case "/__vibesquad/decisions":
      case "/__vibesquad/decisions/answer": {
        const dctx = { owner, sendJson, readBody: async (r) => sanitizeBody(await readBody(r, 128 * 1024)), backend: opts.backend ?? sharedRunnerBackend(), rootDir, appendLog: appendVsLogEntry, pickLiveAgent };
        return path === "/__vibesquad/decisions" ? handleDecisionsList(req, res, dctx) : handleDecisionsAnswer(req, res, dctx);
      }
      // Conference Ask2 B1 (tierA-security): the owner asks one guest model from the RiffBot. Owner-only like the Desk: gated reads +
      // a write that is not in AGENT_WRITE_ALLOWLIST, then the in-handler check.
      case "/__vibesquad/council/seats":
      case "/__vibesquad/council/asks":
      case "/__vibesquad/council/ask": {
        const cctx = { owner, sendJson, readBody: async (r) => sanitizeBody(await readBody(r, 128 * 1024)), backend: opts.backend ?? sharedRunnerBackend(), rootDir, ...(opts.councilAsk ? { service: opts.councilAsk } : {}), ...(opts.councilCapOpts ? { capOpts: opts.councilCapOpts } : {}) };
        return path === "/__vibesquad/council/seats" ? handleCouncilSeats(req, res, cctx) : path === "/__vibesquad/council/asks" ? handleCouncilAsks(req, res, cctx) : handleCouncilAsk(req, res, cctx);
      }
      // idea-1395 B4 (tierA-security): `vs remote --gui` approval cards. Agent callers only (re-checked in the handler).
      case "/__vibesquad/remote-gui/request":
      case "/__vibesquad/remote-gui/poll":
      case "/__vibesquad/remote-gui/consume":
      case "/__vibesquad/remote-gui/cancel":
        return handleRemoteGui(req, res, { caller, sendJson, readBody: async (r) => sanitizeBody(await readBody(r, 32 * 1024)), appendLog: appendVsLogEntry });
      case "/__vibesquad/brainstorm-restart":
        return handleBrainstormRestart(req, res, rootDir);
      case "/__vibesquad/lead-handoff":
        return handleLeadHandoff(req, res, rootDir);
      case "/__vibesquad/lead-handoff/confirm":
        return handleLeadHandoff(req, res, rootDir, "confirm");
      case "/__vibesquad/inbox":
        return handleInbox(req, res, rootDir);
      case "/__vibesquad/inbox/triage":
        return handleInboxTriage(req, res, rootDir);
      case "/__vibesquad/inbox/send":
        return handleInboxSend(req, res, rootDir);
      case "/__vibesquad/inbox/reply":
        return handleInboxReply(req, res);
      case "/__vibesquad/inbox/move":
        return handleInboxMove(req, res, {
          caller: callerOf(req),
          readBody: readCleanBody,
          sendJson,
          sendServerFsError: (r, e, label) => sendServerFsError(r, e, label, INBOX_BUSY),
          backend: opts.backend ?? sharedRunnerBackend(),
          rootDir,
          ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
        });
      case "/__vibesquad/inbox/attachment": // owner-only (non-GET gate above): raw image body, ?cardId=
        return handleInboxAttachment(req, res);
      case "/__vibesquad/push/vapid-public-key":
        return handlePushVapidPublicKey(req, res);
      case "/__vibesquad/push/subscribe":
        return handlePushSubscribe(req, res);
      case "/__vibesquad/push/unsubscribe":
        return handlePushUnsubscribe(req, res);
      case "/__vibesquad/push/status":
        return handlePushStatus(req, res);
      case "/__vibesquad/push/test":
        return handlePushTest(req, res);
      case "/__vibesquad/push/native/config":
        return handlePushNativeConfig(req, res);
      case "/__vibesquad/push/native/endpoint":
        return handlePushNativeEndpoint(req, res);
      case "/__vibesquad/push/pending":
      case "/__vibesquad/push/act": {
        const pctx = { owner, req, sendJson, readBody: async (r) => sanitizeBody(await readBody(r, 16 * 1024)), backend: opts.backend ?? sharedRunnerBackend(), rootDir, homeDir: opts.homeDir, appendLog: appendVsLogEntry, pickLiveAgent };
        return path === "/__vibesquad/push/pending" ? handlePushPending(req, res, pctx) : handlePushAct(req, res, pctx);
      }
      case "/__vibesquad/profiles":
        return handleProfiles(req, res, owner);
      case "/__vibesquad/roles":
        return handleRolesApi(req, res, {
          sendJson: (r, status, data) => sendFor(req, r, status, data, rootDir),
          readBody: readCleanBody,
          serverError: (r, e) => sendServerFsError(r, e, "roles") || sendServerError(r, e, "roles"),
        });
      case "/__vibesquad/profiles/import":
        return handleProfilesImport(req, res);
      case "/__vibesquad/profiles/diff":
        return handleProfilesDiff(req, res);
      case "/__vibesquad/workspace-package-scripts":
        return handleWorkspacePackageScripts(req, res, rootDir, opts);
      case "/__vibesquad/files":
        return handleFileList(req, res, navRoots(rootDir, opts), sendJson, resolveSquadRoot);
      case "/__vibesquad/darkroom/pin":
      case "/__vibesquad/darkroom/status":
      case "/__vibesquad/darkroom/prune":
        // cwd is a request field here, confined like the media reads before any filesystem mutation.
        return handleDarkroomMutation(req, res, navRoots(rootDir, opts), sendJson, readBody, owner);
      case "/__vibesquad/darkroom/edit":
      case "/__vibesquad/darkroom/slice":
        return handleDarkroomEdit(req, res, navRoots(rootDir, opts), sendJson, readBody, owner);
      case "/__vibesquad/darkroom/apply":
        // Linked worktrees may target only attached project roots as their main repo (never arbitrary runner cwds from navRoots).
        return handleDarkroomApply(req, res, navRoots(rootDir, opts), sendJson, readBody, owner, {
          mainRepoRoots: allowedAttachRoots(rootDir, opts).filter((r) => !isUnsafeRoot(r)),
        });
      case "/__vibesquad/darkroom/generated":
      case "/__vibesquad/darkroom/asset":
        return handleDarkroomAssets(req, res, navRoots(rootDir, opts), sendJson);
      case "/__vibesquad/darkroom/usage":
        return handleDarkroomUsage(req, res, navRoots(rootDir, opts), sendJson);
      case "/__vibesquad/darkroom/trash":
      case "/__vibesquad/darkroom/trash-thumb":
      case "/__vibesquad/darkroom/restore":
      case "/__vibesquad/darkroom/empty-trash":
        return handleDarkroomTrash(req, res, navRoots(rootDir, opts), sendJson, readBody, owner);
      case "/__vibesquad/blueprint/graph":
        return handleBlueprintApi(req, res, navRoots(rootDir, opts), sendJson);
      case "/__vibesquad/fs/list":
        return handleFsList(req, res, navRoots(rootDir, opts), sendJson);
      case "/__vibesquad/fs/resolve":
        return handleFsResolve(req, res, (id) => agentCwdStrict(id), sendJson, navRoots(rootDir, opts));
      case "/__vibesquad/fs/read": {
        const roots = navRoots(rootDir, opts);
        // Cross-worktree lookup is an owner read like the rest of fs/*; a read-only caller gets the plain cwd-only answer.
        return handleFsRead(req, res, roots, sendJson, isOwner(req) ? (cwd) => laneWorktreeCandidates(cwd, roots) : undefined, worktreeLabel, (id) => agentCwdStrict(id));
      }
      case "/__vibesquad/fs/write":
      case "/__vibesquad/fs/create":
      case "/__vibesquad/fs/rename":
      case "/__vibesquad/fs/delete":
      case "/__vibesquad/fs/duplicate": // owner-only: every non-GET is gated above (isOwner)
        return handleFsMutation(path.slice("/__vibesquad/fs/".length), req, res, navRoots(rootDir, opts), sendJson, readBody);
      case "/__vibesquad/fs/watch":
        return handleFsWatch(req, res, navRoots(rootDir, opts), sendJson);
      case "/__vibesquad/search":
        return handleSearch(req, res, navRoots(rootDir, opts), sendJson);
      case "/__vibesquad/secret-input":
        return handleSecretInputRequest(req, res, { readBody: readCleanBody, sendJson, isOwner, secretsDir: opts.secretsDir });
      case "/__vibesquad/remove-team-worktrees":
        if (req.method !== "POST") return sendJson(res, 405, { error: "method not allowed" });
        return readBody(req)
          .then((body) => sendJson(res, 200, { ok: true, results: removeTeamWorktrees(body?.worktrees) }))
          .catch((e) => sendServerFsError(res, e, "remove-team-worktrees") || sendJson(res, 400, { ok: false, error: String(e?.message ?? e) }));
      default:
        return next?.();
    }
  }

  /**
   * PTO-B1 / B1b: the owner principal allowed on the E6a report/thread routes, or null. Never with agent headers. Either
   *  - the local owner (auth.mjs isLocalOwner: loopback socket + loopback Host/Origin + the per-install local token), or
   *  - B1b: a paired device with role owner that authenticated by a HEADER token (x-vs-device-token / Authorization:
   *    Bearer; extractDeviceToken fromHeader). A cookie-only owner device is refused: the cookie is the browser's ambient
   *    credential, so these game-facing routes stay closed to CSRF; a header can't be attached cross-site without a CORS
   *    preflight this server never grants. Revoked/unknown tokens never get here (isTrusted: 401 remote, 403 loopback).
   *  - An E5 relay request is refused: its only credential is the channel identity (auth.mjs authenticate ignores any
   *    header on it) and relay-tunnel.mjs drops authorization / x-vs-device-token before dispatch, so it is never a
   *    header-token caller; the game talks plain HTTP to the server's Tailscale address instead (PLAN_V1: relay out of scope).
   */
  function ownerPlaytestPrincipal(req, caller) {
    if ((caller.kind !== "owner" && caller.kind !== "playtest") || hasAgentHeaders(req)) return null;
    if (caller.kind === "owner" && isLocalOwner(req)) return OWNER_PLAYTEST_LOCAL;
    if (isRelayRequest(req)) return null;
    const { token, fromHeader } = extractDeviceToken(req);
    if (!token || !fromHeader) return null;
    const dev = authenticate(req); // header path: the same lookup isTrusted / resolveNonAgentCaller already passed
    if (!dev?.id) return null;
    // PTO v1.1: an owner-playtest device (header token) files as `device:<id>`, the same principal shape as an owner device,
    // so its cards stay owner-source `[Owner playtest]` and dedupe per device. The record must match the resolved caller.
    if (caller.kind === "playtest") return dev.role === OWNER_PLAYTEST_ROLE && dev.id === caller.id ? `device:${dev.id}` : null;
    return isOwnerDevice(dev) ? `device:${dev.id}` : null;
  }

  /**
   * PTO-B1: the E6a report/thread routes for a non-tester caller. Only an owner principal (ownerPlaytestPrincipal above)
   * reaches them. A cookie-only or relayed owner device, an agent and a read-only caller get 403 here.
   */
  function ownerPlaytestGated(req, res, path, caller) {
    const principal = ownerPlaytestPrincipal(req, caller);
    if (!principal) {
      if (caller.kind !== "agent" && originRefusal(req)) return sendCrossSiteRefused(req, res); // X1-E4b L4, as gated()
      return sendJson(res, 403, { ok: false, error: "forbidden: the playtest report/thread routes are only available to a bug-tester device, an owner / owner-playtest paired device, or the owner opening VibeSquad from its launcher or desktop app (or running `vs open`). Agents should use the vs CLI or VibeSquad MCP tools and must not use the owner's token." });
    }
    if (path === "/__vibesquad/tester/report" ? req.method !== "POST" : req.method !== "GET" && req.method !== "POST") {
      return sendJson(res, 405, { ok: false, error: "method not allowed" });
    }
    const limit = path === "/__vibesquad/tester/report" ? TESTER_REPORT_MAX_BYTES : MAX_BODY_BYTES;
    if (Number(req.headers["content-length"] ?? 0) > limit) return sendJson(res, 413, { error: "payload too large" });
    const backend = opts.backend ?? sharedRunnerBackend();
    const ctx = { rootDir, homeDir: opts.homeDir, caller: ownerPlaytestCaller(principal), backend, deliveryClient: opts.backend ?? null };
    return path === "/__vibesquad/tester/report" ? handleTesterReport(req, res, ctx) : handleTesterThread(req, res, ctx);
  }

  /**
   * PTO v1.1: the whole route table for an owner-playtest device (deny-by-default: PLAYTEST_ROUTE_ALLOWLIST on a canonical
   * path, API or not). Both write handlers require a header token via ownerPlaytestPrincipal.
   */
  function playtestGated(req, res, path, caller) {
    if (!isCanonicalTesterPath(path) || !playtestRouteAllowed(req.method, path)) return sendJson(res, 403, { error: PLAYTEST_FORBIDDEN });
    if (path === "/api/auth/status" || path === "/__vibesquad/auth/status") return handleAuthStatus(req, res, rootDir);
    if (path === JUDGMENTS_PATH) {
      const principal = ownerPlaytestPrincipal(req, caller);
      if (!principal) return sendJson(res, 403, { error: PLAYTEST_FORBIDDEN });
      return handleJudgments(req, res, path, caller, rootDir, { homeDir: opts.homeDir }, principal);
    }
    if (path === "/__vibesquad/tester/report" || path === "/__vibesquad/tester/thread") return ownerPlaytestGated(req, res, path, caller);
    return sendJson(res, 403, { error: PLAYTEST_FORBIDDEN }); // unreachable: allowlist above
  }

  /** E6a: the whole route table for a bug-tester device (deny-by-default: TESTER_ROUTE_ALLOWLIST on a canonical path). */
  function testerGated(req, res, path, caller) {
    if (!isCanonicalTesterPath(path) || !testerRouteAllowed(req.method, path)) {
      return sendJson(res, 403, { error: "forbidden: bug-tester device cannot access this route" });
    }
    const limit = path === "/__vibesquad/tester/report" ? TESTER_REPORT_MAX_BYTES : path === "/__vibesquad/inbox/attachment" ? INBOX_MEDIA_MAX_BYTES : MAX_BODY_BYTES;
    if (Number(req.headers["content-length"] ?? 0) > limit) return sendJson(res, 413, { error: "payload too large" });
    const backend = opts.backend ?? sharedRunnerBackend();
    const ctx = { rootDir, caller, backend, deliveryClient: opts.backend ?? null };
    if (path === "/api/auth/status" || path === "/__vibesquad/auth/status") return handleAuthStatus(req, res, rootDir);
    if (path === "/api/teams" || path === "/__vibesquad/teams") return handleTesterTeams(req, res, ctx);
    if (path.startsWith("/__vibesquad/runner/")) {
      return handleRunnerApi(req, res, { readBody: (r) => readBody(r, MAX_BODY_BYTES), sendJson, caller, backend, rootDir, testerTeams: () => testerTeamsOf(caller, rootDir) });
    }
    if (path === "/__vibesquad/tester/report") return handleTesterReport(req, res, ctx);
    if (path === "/__vibesquad/tester/thread") return handleTesterThread(req, res, ctx);
    if (path === "/__vibesquad/inbox") return handleTesterInbox(req, res, ctx);
    if (path === "/__vibesquad/inbox/attachment") return handleTesterInboxAttachment(req, res, ctx);
    if (path === "/__vibesquad/inbox/send") return handleTesterInboxSend(req, res, ctx);
    return sendJson(res, 403, { error: "forbidden: bug-tester device cannot access this route" }); // unreachable: allowlist above
  }
}
