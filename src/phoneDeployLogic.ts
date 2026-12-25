// Pure logic for the Phone play station "Try a branch" deploy section (@and P5b, idea-2868).
// Zero DOM/React dependencies so every parser, formatter, error mapper, and polling decision is covered by node tests.
import { isValidDeviceId, sanitizePlainText } from "./phonePaneLogic.ts";

export const DEPLOY_PHASES = [
  "queued",
  "preparing",
  "building",
  "installing",
  "launching",
  "done",
  "failed",
  "cancelled",
] as const;

export type DeployPhase = (typeof DEPLOY_PHASES)[number];

export const DEPLOY_POLL_INTERVAL_MS = 1000;
export const DEPLOY_POLL_BACKOFF_MS = [1000, 2000, 4000, 8000, 15000] as const;

/** Returns the next polling delay in ms based on consecutive transient failures (0 = normal interval). */
export function nextDeployPollDelayMs(consecutiveFailures: number): number {
  if (!Number.isFinite(consecutiveFailures) || consecutiveFailures <= 0) {
    return DEPLOY_POLL_INTERVAL_MS;
  }
  const idx = Math.min(Math.floor(consecutiveFailures), DEPLOY_POLL_BACKOFF_MS.length - 1);
  return DEPLOY_POLL_BACKOFF_MS[idx];
}

export type DeployPollOutcome =
  | { action: "accept" }
  | { action: "reconcile_not_found" }
  | { action: "stop_error"; error: DeployErrorView }
  | { action: "retry_backoff" };

/** Classifies a GET /deploy/<jobId> poll response status so 404/401/403 stop cleanly and only 5xx/network retry. */
export function classifyDeployPollResponse(opts: {
  ok: boolean;
  status?: number;
  networkError?: boolean;
  code?: string | null;
  error?: string | null;
}): DeployPollOutcome {
  if (opts.networkError) return { action: "retry_backoff" };
  if (opts.ok) return { action: "accept" };
  const status = opts.status ?? 0;
  if (status === 404) return { action: "reconcile_not_found" };
  if (status === 401 || status === 403) {
    return {
      action: "stop_error",
      error: describeDeployFailure({ code: opts.code, error: opts.error, status }),
    };
  }
  if (status >= 500 || status === 0) {
    return { action: "retry_backoff" };
  }
  return {
    action: "stop_error",
    error: describeDeployFailure({ code: opts.code, error: opts.error, status }),
  };
}
export type DeployReconcileOutcome =
  | { action: "reconcile" }
  | { action: "stop_error"; error: DeployErrorView }
  | { action: "retry_backoff" };

/** Classifies a GET /deploy reconcile response after a 404 poll so network/5xx retry and 401/403 show access errors. */
export function classifyDeployReconcileResponse(opts: {
  ok: boolean;
  status?: number;
  networkError?: boolean;
  code?: string | null;
  error?: string | null;
}): DeployReconcileOutcome {
  if (opts.networkError) return { action: "retry_backoff" };
  if (opts.ok) return { action: "reconcile" };
  const status = opts.status ?? 0;
  if (status === 401 || status === 403) {
    return {
      action: "stop_error",
      error: describeDeployFailure({ code: opts.code, error: opts.error, status }),
    };
  }
  if (status >= 500 || status === 0) {
    return { action: "retry_backoff" };
  }
  return {
    action: "stop_error",
    error: describeDeployFailure({ code: opts.code || "NOT_FOUND", error: opts.error, status }),
  };
}

export type DeployTopSummary = {
  text: string;
  actionLabel: string;
  tone: "active" | "ok" | "warn" | "err";
};

/** One-line top-of-pane status summary while a job is active or has just ended. */
export function buildDeployTopSummary(opts: {
  job: DeployJob | null;
  requestError: DeployErrorView | null;
  isBusyOtherBranch?: boolean;
  isOtherServerBusy?: boolean;
}): DeployTopSummary | null {
  const { job, requestError, isBusyOtherBranch, isOtherServerBusy } = opts;
  if (isOtherServerBusy) {
    if (job?.code === "CANCELLED_INSTALL_IN_FLIGHT") {
      return {
        text: "Another server is finishing an install…",
        actionLabel: "Show progress",
        tone: "warn",
      };
    }
    return {
      text: job ? `Other server busy (${job.ref})` : "Other server busy",
      actionLabel: "Show progress",
      tone: "warn",
    };
  }
  if (job && isActiveDeployPhase(job.phase)) {
    if (isBusyOtherBranch) {
      return {
        text: `Another build (${job.ref}) running…`,
        actionLabel: "Show progress",
        tone: "warn",
      };
    }
    let verb = "Building";
    if (job.phase === "queued" || job.phase === "preparing") verb = "Preparing";
    else if (job.phase === "installing") verb = "Installing";
    else if (job.phase === "launching") verb = "Opening";
    return {
      text: `${verb} ${job.ref}…`,
      actionLabel: "Show progress",
      tone: "active",
    };
  }
  if (requestError) {
    return {
      text: `${requestError.title}.`,
      actionLabel: "Show details",
      tone: requestError.tone,
    };
  }
  if (job) {
    if (job.phase === "done") {
      return {
        text: `Opened ${job.ref}.`,
        actionLabel: "Show result",
        tone: "ok",
      };
    }
    if (job.phase === "failed") {
      if (job.code === "RESULT_UNKNOWN") {
        return {
          text: "Build ended, result unknown.",
          actionLabel: "Show details",
          tone: "warn",
        };
      }
      return {
        text: job.code === "INTERRUPTED" ? "Stopped during restart." : "Build failed.",
        actionLabel: "Show details",
        tone: job.code === "INTERRUPTED" ? "warn" : "err",
      };
    }
    if (job.phase === "cancelled") {
      return {
        text: "Build cancelled.",
        actionLabel: "Show details",
        tone: "warn",
      };
    }
  }
  return null;
}

/** Plain-language error view when a Cancel request itself fails while the build keeps running. */
export function describeCancelFailure(opts: {
  code?: string | null;
  error?: string | null;
  status?: number;
  otherServer?: boolean;
}): DeployErrorView {
  if (opts.status === 401 || opts.status === 403) {
    return describeDeployFailure(opts);
  }
  const details = typeof opts.error === "string" ? sanitizeErrorDetails(opts.error) || null : null;
  if (opts.otherServer || opts.code === "DEPLOY_BUSY") {
    return {
      title: "Cancel from the other server",
      nextStep: "Another VibeSquad server is running this build on this phone, so it cannot be cancelled here.",
      missingItems: [],
      details,
      tone: "warn",
    };
  }
  if (opts.code === "JOB_MISMATCH") {
    return {
      title: "A newer build is now running",
      nextStep: "A newer build is now running and was not cancelled. You are now viewing the newer build.",
      missingItems: [],
      details,
      tone: "warn",
    };
  }
  if (opts.code === "NO_ACTIVE_DEPLOY") {
    return {
      title: "Build was not cancelled here",
      nextStep: "This server is not running that build right now. Check the status before starting another one.",
      missingItems: [],
      details,
      tone: "warn",
    };
  }
  if (opts.code === "BAD_JOB_ID") {
    return {
      title: "Could not confirm which build to cancel",
      nextStep: "Refresh the phone pane and try cancelling again.",
      missingItems: [],
      details,
      tone: "warn",
    };
  }
  return {
    title: "Could not cancel the build",
    nextStep: "The build is still running. You can try cancelling again.",
    missingItems: [],
    details,
    tone: "err",
  };
}

const JOB_ID_RE = /^dep_[A-Za-z0-9_-]{4,64}$/;
const HEX_COMMIT_RE = /^[0-9a-f]{7,40}$/i;
const PROJECT_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const ACTIVE_PHASES = new Set<DeployPhase>(["queued", "preparing", "building", "installing", "launching"]);
const TERMINAL_PHASES = new Set<DeployPhase>(["done", "failed", "cancelled"]);

export type DeployJob = {
  jobId: string;
  deviceId: string;
  ref: string;
  sha: string;
  phase: DeployPhase;
  reusedApk: boolean;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  code: string | null;
  error: string | null;
  otherServer?: boolean;
  busy?: boolean;
};

export type DeployStatusResponse = {
  job: DeployJob | null;
  busy: boolean;
  otherServer: boolean;
};

export type BranchSuggestionsResponse = {
  app: string;
  repo: string;
  options: BranchSuggestion[];
};

export type BranchSuggestion = {
  ref: string;
  title: string;
  landed: boolean;
};

export type DeployErrorView = {
  title: string;
  nextStep: string;
  missingItems: string[];
  details: string | null;
  tone: "err" | "warn";
};

export type DeployStageStep = {
  id: "prepare" | "build" | "install" | "open";
  label: string;
  state: "done" | "active" | "pending" | "failed" | "cancelled";
};

export function isValidJobId(id: unknown): id is string {
  return typeof id === "string" && JOB_ID_RE.test(id);
}

export function isValidProjectSlug(project: unknown): project is string {
  return typeof project === "string" && PROJECT_SLUG_RE.test(project.trim());
}

export function isDeployPhase(value: unknown): value is DeployPhase {
  return typeof value === "string" && (DEPLOY_PHASES as readonly string[]).includes(value);
}

export function isActiveDeployPhase(phase: DeployPhase): boolean {
  return ACTIVE_PHASES.has(phase);
}

export function isTerminalDeployPhase(phase: DeployPhase): boolean {
  return TERMINAL_PHASES.has(phase);
}

/** Sanitizes multi-line server error text line-by-line via sanitizePlainText so control chars are stripped safely. */
export function sanitizeErrorDetails(value: unknown, maxBytes = 4096, maxLines = 40): string {
  if (typeof value !== "string") return "";
  const rawLines = value.replace(/\r\n?/g, "\n").split("\n");
  const cleanedLines: string[] = [];
  for (const line of rawLines) {
    const clean = sanitizePlainText(line, 400);
    if (clean) cleanedLines.push(clean);
    if (cleanedLines.length >= maxLines) break;
  }
  const joined = cleanedLines.join("\n").trim();
  return joined.length > maxBytes ? `${joined.slice(0, maxBytes - 1)}…` : joined;
}

/** Parses an untrusted DeployJob JSON object from the server. */
export function parseDeployJob(raw: unknown): DeployJob | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!isValidJobId(obj.jobId)) return null;
  if (!isValidDeviceId(obj.deviceId)) return null;
  if (!isDeployPhase(obj.phase)) return null;

  const ref = sanitizePlainText(obj.ref, 200);
  if (!ref) return null;

  const rawSha = typeof obj.sha === "string" ? obj.sha.trim() : "";
  const sha = HEX_COMMIT_RE.test(rawSha) ? rawSha.toLowerCase() : "";
  const startedAt = typeof obj.startedAt === "string" ? sanitizePlainText(obj.startedAt, 64) : "";
  const updatedAt = typeof obj.updatedAt === "string" ? sanitizePlainText(obj.updatedAt, 64) : startedAt;
  const finishedAt = typeof obj.finishedAt === "string" ? sanitizePlainText(obj.finishedAt, 64) || null : null;
  const code = typeof obj.code === "string" ? sanitizePlainText(obj.code, 64) || null : null;
  const error = typeof obj.error === "string" ? sanitizeErrorDetails(obj.error) || null : null;

  return {
    jobId: obj.jobId,
    deviceId: obj.deviceId,
    ref,
    sha,
    phase: obj.phase,
    reusedApk: obj.reusedApk === true,
    startedAt,
    updatedAt,
    finishedAt,
    code,
    error,
    ...(obj.otherServer === true ? { otherServer: true } : {}),
    ...(obj.busy === true ? { busy: true } : {}),
  };
}

/** Parses GET /deploy, POST /deploy, or POST /deploy/cancel responses: { job: DeployJob | null }. */
export function parseDeployJobResponse(raw: unknown): { job: DeployJob | null } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj.job === null) return { job: null };
  const job = parseDeployJob(obj.job);
  if (!job) return null;
  return { job };
}

/** Parses GET /deploy including cross-server lock flags (busy, otherServer). */
export function parseDeployStatusResponse(raw: unknown): DeployStatusResponse | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const busy = obj.busy === true;
  const otherServer = obj.otherServer === true;
  if (obj.job === null || obj.job === undefined) {
    if (!Object.prototype.hasOwnProperty.call(obj, "job") && !busy && !otherServer) return null;
    return { job: null, busy, otherServer };
  }
  const job = parseDeployJob(obj.job);
  if (!job) return null;
  return {
    job,
    busy: busy || job.busy === true,
    otherServer: otherServer || job.otherServer === true,
  };
}

/** Parses GET /__vibesquad/device/deploy/refs (or legacy try-builds options) into branch suggestions. */
export function parseBranchSuggestions(raw: unknown): BranchSuggestion[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.options)) return [];
  const seen = new Set<string>();
  const out: BranchSuggestion[] = [];
  for (const item of obj.options) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const ref = sanitizePlainText(rec.ref, 160);
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    const title = sanitizePlainText(rec.title, 120) || ref;
    out.push({ ref, title, landed: rec.landed === true });
  }
  return out;
}

/** Parses app/repo metadata and branch suggestions from GET /__vibesquad/device/deploy/refs. */
export function parseBranchSuggestionsResponse(raw: unknown): BranchSuggestionsResponse {
  const obj = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const app = sanitizePlainText(obj.app, 80) || "VibeSquad";
  const repo = sanitizePlainText(obj.repo, 80) || app;
  return { app, repo, options: parseBranchSuggestions(raw) };
}

/** Returns a short 7-character version label from a commit hash, or null if absent. */
export function formatShortCommit(sha: string | null | undefined): string | null {
  if (typeof sha !== "string") return null;
  const trimmed = sha.trim().toLowerCase();
  if (!HEX_COMMIT_RE.test(trimmed)) return null;
  return trimmed.slice(0, 7);
}

export function formatBuildSource(reusedApk: boolean): string {
  return reusedApk ? "Reused saved build" : "New build";
}

/** Formats elapsed time as e.g. "0s", "14s", "2m 05s". */
export function formatElapsedMs(
  startedAt: string | null | undefined,
  nowMs: number,
  finishedAt?: string | null,
): string {
  const start = startedAt ? Date.parse(startedAt) : Number.NaN;
  if (!Number.isFinite(start)) return "0s";
  const endParsed = finishedAt ? Date.parse(finishedAt) : Number.NaN;
  const end = Number.isFinite(endParsed) ? endParsed : nowMs;
  const totalSec = Math.max(0, Math.floor((end - start) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}m ${String(secs).padStart(2, "0")}s`;
}

/** Plain-words summary for the current deploy stage (no internal phase names). */
export function describeDeployPhase(
  phase: DeployPhase,
  opts: { reusedApk?: boolean; code?: string | null; otherBranch?: boolean } = {},
): string {
  if (opts.otherBranch) {
    switch (phase) {
      case "queued":
        return "Another build is getting the phone ready…";
      case "preparing":
        return "Another build is getting ready…";
      case "building":
        return "Another build is running…";
      case "installing":
        return "Another build is installing…";
      case "launching":
        return "Another build is opening…";
      default:
        break;
    }
  }
  switch (phase) {
    case "queued":
      return "Getting the phone ready…";
    case "preparing":
      return "Getting branch ready…";
    case "building":
      return "Building the app…";
    case "installing":
      return "Installing on the phone…";
    case "launching":
      return "Opening on the phone…";
    case "done":
      return "Opened on the phone";
    case "cancelled":
      return opts.code === "CANCELLED_INSTALL_IN_FLIGHT"
        ? "Cancelled while installing"
        : "Build cancelled";
    case "failed":
      if (opts.code === "RESULT_UNKNOWN") return "Build ended, result unknown";
      return opts.code === "INTERRUPTED"
        ? "Stopped during restart"
        : "Could not open branch";
  }
}

/** Maps a deploy phase to the four user-facing progress stages. */
export function buildDeploySteps(phase: DeployPhase, reusedApk = false): DeployStageStep[] {
  const labels: Array<{ id: DeployStageStep["id"]; label: string }> = [
    { id: "prepare", label: "Prepare" },
    { id: "build", label: reusedApk ? "Saved" : "Build" },
    { id: "install", label: "Install" },
    { id: "open", label: "Open" },
  ];

  const activeIndex: Record<DeployPhase, number> = {
    queued: 0,
    preparing: 0,
    building: 1,
    installing: 2,
    launching: 3,
    done: 4,
    failed: -1,
    cancelled: -1,
  };

  const idx = activeIndex[phase];
  if (phase === "done") {
    return labels.map((s) => ({ ...s, state: "done" }));
  }
  if (phase === "failed" || phase === "cancelled") {
    return labels.map((s) => ({ ...s, state: phase === "failed" ? "failed" : "cancelled" }));
  }
  return labels.map((s, i) => ({
    ...s,
    state: i < idx ? "done" : i === idx ? "active" : "pending",
  }));
}

function extractMissingItems(missing: unknown, errorText: string | null): string[] {
  const items: string[] = [];
  if (Array.isArray(missing)) {
    for (const entry of missing) {
      const clean = sanitizePlainText(entry, 200);
      if (clean) items.push(clean);
    }
  }
  if (items.length > 0) return items;
  if (errorText) {
    const idx = errorText.toLowerCase().indexOf("missing ");
    if (idx >= 0) {
      const tail = errorText.slice(idx + "missing ".length);
      for (const part of tail.split(";")) {
        const clean = sanitizePlainText(part, 200);
        if (clean) items.push(clean);
      }
    }
  }
  return items;
}

/**
 * Turns a deploy error code / HTTP status / server error message into plain-language guidance
 * for a non-developer owner, keeping raw sanitized server text behind the Details toggle.
 */
export function describeDeployFailure(opts: {
  code?: string | null;
  error?: string | null;
  status?: number;
  missing?: unknown;
}): DeployErrorView {
  const code = typeof opts.code === "string" ? sanitizePlainText(opts.code, 64) : "";
  const details = typeof opts.error === "string" ? sanitizeErrorDetails(opts.error) || null : null;

  if (code === "MISSING_TOOLCHAIN") {
    const missingItems = extractMissingItems(opts.missing, details);
    return {
      title: "This computer can't build Android apps yet",
      nextStep: missingItems.length > 0
        ? "Copy this list and share it in chat or with whoever set up this computer, then try again once the tools are installed."
        : "Ask in chat to have the Android SDK, NDK, Java, and Rust Android build tools installed on this computer, then try again.",
      missingItems,
      details,
      tone: "err",
    };
  }

  if (code === "CANCELLED_INSTALL_IN_FLIGHT") {
    return {
      title: "Cancelled while installing",
      nextStep: "The app was already installing on the phone and may still finish. Wait a moment before starting another build.",
      missingItems: [],
      details,
      tone: "warn",
    };
  }

  if (code === "RESULT_UNKNOWN") {
    return {
      title: "Build ended, result unknown",
      nextStep: "Its result could not be saved. Check the phone, or build again.",
      missingItems: [],
      details,
      tone: "warn",
    };
  }

  if (code === "INTERRUPTED") {
    return {
      title: "Stopped when VibeSquad restarted",
      nextStep: "The build did not finish before VibeSquad stopped. Start it again when you're ready.",
      missingItems: [],
      details,
      tone: "warn",
    };
  }

  if (code === "CANCELLED") {
    return {
      title: "Build cancelled",
      nextStep: "Start another build whenever you're ready.",
      missingItems: [],
      details: null,
      tone: "warn",
    };
  }

  if (opts.status === 401) {
    return {
      title: "Sign in to continue",
      nextStep: "Sign in on this computer or re-open VibeSquad, then try again.",
      missingItems: [],
      details,
      tone: "err",
    };
  }

  if (opts.status === 403) {
    return {
      title: "Access refused",
      nextStep: "Only the owner on this computer can build and install branches on a phone.",
      missingItems: [],
      details,
      tone: "err",
    };
  }

  if (code === "NOT_FOUND" || (opts.status === 404 && !code)) {
    return {
      title: "Build is no longer known",
      nextStep: "The server no longer has a record of this build. Start it again when you're ready.",
      missingItems: [],
      details,
      tone: "warn",
    };
  }

  switch (code) {
    case "BAD_RESPONSE":
      return {
        title: "Could not read the server's reply",
        nextStep: "Checking the latest build status now. Wait a moment before starting another build.",
        missingItems: [],
        details,
        tone: "warn",
      };
    case "BAD_REF":
      return {
        title: "Branch not found",
        nextStep: "Check the branch name and try again.",
        missingItems: [],
        details,
        tone: "err",
      };
    case "BAD_TARGET":
      return {
        title: "Phone type not supported",
        nextStep: "Pick another connected phone or emulator and try again.",
        missingItems: [],
        details,
        tone: "err",
      };
    case "UNKNOWN_DEVICE":
      return {
        title: "Phone is no longer connected",
        nextStep: "Reconnect the phone or pick another device above, then try again.",
        missingItems: [],
        details,
        tone: "err",
      };
    case "HOST_ERROR":
      return {
        title: "Could not reach the phone",
        nextStep: "Make sure your phone or emulator is running, then try again.",
        missingItems: [],
        details,
        tone: "err",
      };
    case "PREPARE_FAILED":
      return {
        title: "Could not get that branch ready",
        nextStep: "Check that the branch exists and try again.",
        missingItems: [],
        details,
        tone: "err",
      };
    case "BUILD_TIMEOUT":
      return {
        title: "Build took too long",
        nextStep: "The build was stopped after timing out. Try again or check details.",
        missingItems: [],
        details,
        tone: "err",
      };
    case "BUILD_FAILED":
      return {
        title: "The app could not be built",
        nextStep: "Try another branch, or open details to see what went wrong.",
        missingItems: [],
        details,
        tone: "err",
      };
    case "INSTALL_FAILED":
      return {
        title: "Could not install on the phone",
        nextStep: "Check that the phone is unlocked and has free space, then try again.",
        missingItems: [],
        details,
        tone: "err",
      };
    case "LAUNCH_FAILED":
      return {
        title: "Installed, but could not open the app",
        nextStep: "Try opening VibeSquad directly on the phone screen.",
        missingItems: [],
        details,
        tone: "err",
      };
    case "BAD_BODY":
    case "BODY_TOO_LARGE":
    case "BODY_TIMEOUT":
      return {
        title: "Could not send that request",
        nextStep: "Check the branch name and try again.",
        missingItems: [],
        details,
        tone: "err",
      };
    default:
      return {
        title: "Could not open branch on the phone",
        nextStep: "Try again, or open details for more information.",
        missingItems: [],
        details,
        tone: "err",
      };
  }
}

/** Pure decision: should the GET poll loop run right now? */
export function shouldPollDeploy(opts: {
  job: DeployJob | null;
  selectedDeviceId: string;
  isVisible: boolean;
  isMounted: boolean;
}): boolean {
  if (!opts.isMounted || !opts.isVisible) return false;
  if (!isValidDeviceId(opts.selectedDeviceId)) return false;
  if (!opts.job) return false;
  if (opts.job.deviceId !== opts.selectedDeviceId) return false;
  return isActiveDeployPhase(opts.job.phase);
}

/** Timestamp (ms) representing a job's recency for ordering comparisons. */
function deployJobTimestampMs(job: DeployJob | null | undefined): number {
  if (!job) return Number.NaN;
  const raw = job.finishedAt || job.updatedAt || job.startedAt || "";
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

/** True when `candidate` is strictly older than `reference` by timestamp. */
export function isDeployJobOlderThan(
  candidate: DeployJob,
  reference: DeployJob | null | undefined,
): boolean {
  if (!reference) return false;
  const candMs = deployJobTimestampMs(candidate);
  const refMs = deployJobTimestampMs(reference);
  if (Number.isFinite(candMs) && Number.isFinite(refMs)) {
    return candMs < refMs;
  }
  return false;
}

/** Decides whether a terminal job returned after a peer lock clears should be shown (never surfaces an older result over a newer one). */
export function shouldAdoptPeerFinishedJob(opts: {
  candidate: DeployJob;
  current: DeployJob | null;
  prePeerJob?: DeployJob | null;
}): boolean {
  const { candidate, current, prePeerJob = null } = opts;
  if (isActiveDeployPhase(candidate.phase)) return true;
  if (current && current.jobId !== candidate.jobId && isDeployJobOlderThan(candidate, current)) {
    return false;
  }
  if (prePeerJob) {
    if (candidate.jobId === prePeerJob.jobId && !isActiveDeployPhase(prePeerJob.phase)) {
      return false;
    }
    if (isDeployJobOlderThan(candidate, prePeerJob)) {
      return false;
    }
  }
  return true;
}

/** Pure decision: is a network response still fresh for the currently selected device? */
export function shouldAcceptDeployResponse(opts: {
  responseDeviceId: string;
  currentDeviceId: string;
  requestSeq: number;
  currentSeq: number;
  job?: DeployJob | null;
}): boolean {
  if (opts.requestSeq !== opts.currentSeq) return false;
  if (!opts.currentDeviceId || opts.responseDeviceId !== opts.currentDeviceId) return false;
  if (opts.job && opts.job.deviceId !== opts.currentDeviceId) return false;
  return true;
}

/** Concise polite screen-reader announcement for deploy status changes. */
export function buildDeployStatusAnnouncement(
  job: DeployJob | null,
  errorView: DeployErrorView | null,
): string {
  if (errorView) {
    return `${errorView.title}. ${errorView.nextStep}`;
  }
  if (!job) return "";
  if (job.phase === "done") {
    return `Opened ${job.ref} on the phone. ${formatBuildSource(job.reusedApk)}.`;
  }
  if (job.phase === "failed" || job.phase === "cancelled") {
    const view = describeDeployFailure({ code: job.code, error: job.error });
    return `${view.title}. ${view.nextStep}`;
  }
  return `${describeDeployPhase(job.phase, { reusedApk: job.reusedApk, code: job.code })} (${job.ref})`;
}
