// "Try a branch" deploy card inside the Phone play station side panel (@and P5b, idea-2868).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  buildDeployStatusAnnouncement,
  buildDeploySteps,
  buildDeployTopSummary,
  classifyDeployPollResponse,
  classifyDeployReconcileResponse,
  DEPLOY_POLL_INTERVAL_MS,
  describeCancelFailure,
  describeDeployFailure,
  describeDeployPhase,
  formatBuildSource,
  formatElapsedMs,
  formatShortCommit,
  isActiveDeployPhase,
  nextDeployPollDelayMs,
  parseBranchSuggestionsResponse,
  parseDeployJob,
  parseDeployJobResponse,
  parseDeployStatusResponse,
  shouldAcceptDeployResponse,
  shouldAdoptPeerFinishedJob,
  shouldPollDeploy,
  type BranchSuggestion,
  type DeployErrorView,
  type DeployJob,
  type DeployTopSummary,
} from "./phoneDeployLogic";
import { DEVICE_API_PREFIX, isValidDeviceId, sanitizePlainText } from "./phonePaneLogic";

const HTTP_TIMEOUT_MS = 10_000;
// Clearance in px inside .shell-v2-cockpit-center when scrolling the phone pane into view:
// start scrolling once an edge comes within 4px of the dock/top edge, and land 6px clear so focus rings/borders stay unclipped.
const CENTER_SCROLL_EDGE_TRIGGER_PX = 4;
const CENTER_SCROLL_CLEARANCE_PX = 6;
// Extra breathing room below the sticky card heading so focus rings stay clear when scrolled into view.
const STICKY_HEAD_SCROLL_BUFFER_PX = 4;
const USER_SCROLL_GESTURE_WINDOW_MS = 500;
const SCROLL_KEYS = new Set(["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "]);

/** Finds the element that actually scrolls the phone pane controls (.pp-panel on wide, .pp-body on <= 680px). */
export function getActivePhoneScroller(el: HTMLElement | null): HTMLElement | null {
  if (!el) return null;
  const panel = (el.classList.contains("pp-panel") ? el : el.closest(".pp-panel")) as HTMLElement | null;
  if (panel) {
    const panelStyle = window.getComputedStyle(panel);
    if (
      (panelStyle.overflowY === "auto" || panelStyle.overflowY === "scroll") &&
      panel.clientHeight > 0
    ) {
      return panel;
    }
  }
  const body = el.closest(".pp-body") as HTMLElement | null;
  if (body) {
    const bodyStyle = window.getComputedStyle(body);
    if (bodyStyle.overflowY === "auto" || bodyStyle.overflowY === "scroll") {
      return body;
    }
  }
  return panel ?? body;
}

const PHONE_PICTURE_SELECTOR = ".pp-canvas, .pp-device-frame";
const PRIMARY_RESULT_BTN_SELECTOR =
  '[data-testid="phone-deploy-cancel-btn"], [data-testid="phone-deploy-copy-missing-btn"], [data-testid="phone-deploy-details-btn"]';
const CANCEL_REASON_ID = "pp-deploy-cancel-reason";
const ERROR_NEXT_ID = "pp-deploy-error-next";
const CANCEL_STARTING_REASON = "You can cancel in a moment.";

function deployLiveResultKey(
  job: DeployJob | null,
  requestError: DeployErrorView | null,
  otherServerBusy: boolean,
  isStarting: boolean,
): string | null {
  if (otherServerBusy || isStarting) return null;
  if (requestError) return `err:${requestError.title}:${requestError.nextStep}`;
  if (!job || isActiveDeployPhase(job.phase)) return null;
  return `job:${job.jobId}:${job.phase}:${job.code ?? ""}`;
}

function isOnPhonePicture(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(PHONE_PICTURE_SELECTOR) !== null;
}

function measureTopObstruction(
  scroller: HTMLElement,
  heading?: HTMLElement | null,
): { barOverlap: number; stickyHeadHeight: number; headingIsSticky: boolean; stickyTop: number; stickyOverlapIfPinned: number } {
  const scrollerRect = scroller.getBoundingClientRect();
  let barOverlap = 0;
  const bar = scroller.closest(".pp-root")?.querySelector(".pp-bar") as HTMLElement | null;
  if (bar) {
    const barRect = bar.getBoundingClientRect();
    const barInScroller = scroller.contains(bar);
    const barPos = barInScroller ? window.getComputedStyle(bar).position : "";
    const barCanCover = !barInScroller || barPos === "sticky" || barPos === "-webkit-sticky";
    if (
      barCanCover &&
      barRect.top <= scrollerRect.top &&
      barRect.bottom > scrollerRect.top &&
      barRect.bottom < scrollerRect.bottom
    ) {
      barOverlap = barRect.bottom - scrollerRect.top;
    }
  }
  const topEdge = scrollerRect.top + barOverlap;
  let stickyHeadHeight = 0;
  let headingIsSticky = false;
  let stickyTop = topEdge;
  let stickyOverlapIfPinned = 0;
  if (heading && scroller.contains(heading)) {
    const headStyle = window.getComputedStyle(heading);
    const pos = headStyle.position;
    if (pos === "sticky" || pos === "-webkit-sticky") {
      headingIsSticky = true;
      const headRect = heading.getBoundingClientRect();
      const paddingTop = Number.parseFloat(window.getComputedStyle(scroller).paddingTop) || 0;
      const cssTop = Number.parseFloat(headStyle.top);
      stickyTop = Number.isFinite(cssTop) ? scrollerRect.top + paddingTop + cssTop : topEdge;
      stickyOverlapIfPinned = Math.max(0, Math.min(headRect.height, stickyTop + headRect.height - topEdge));
      // Count the sticky heading only when it is actually pinned and covering content at the top of the scroller.
      if (
        headRect.top <= Math.max(topEdge, stickyTop) + 1 &&
        headRect.bottom > topEdge &&
        headRect.bottom < scrollerRect.bottom
      ) {
        stickyHeadHeight = headRect.bottom - topEdge;
      }
    }
  }
  return { barOverlap, stickyHeadHeight, headingIsSticky, stickyTop, stickyOverlapIfPinned };
}

function scrollTargetIntoScroller(
  scroller: HTMLElement,
  target: HTMLElement,
  margin = 12,
  heading?: HTMLElement | null,
): number {
  if (scroller.scrollHeight <= scroller.clientHeight + 1) return 0;
  const scrollerRect = scroller.getBoundingClientRect();
  const { barOverlap, stickyHeadHeight, headingIsSticky, stickyTop, stickyOverlapIfPinned } = measureTopObstruction(
    scroller,
    heading,
  );
  const visibleTop = scrollerRect.top + barOverlap + stickyHeadHeight;
  const visibleBottom = scrollerRect.bottom;
  const targetRect = target.getBoundingClientRect();
  const maxInner = visibleBottom - visibleTop - 2 * margin;
  let nextTop: number | null = null;

  if (heading && heading !== target && !headingIsSticky) {
    const headRect = heading.getBoundingClientRect();
    const combinedTop = Math.min(headRect.top, targetRect.top);
    const combinedBottom = Math.max(headRect.bottom, targetRect.bottom);
    if (combinedBottom - combinedTop <= maxInner) {
      if (combinedBottom > visibleBottom - margin) {
        nextTop = scroller.scrollTop + (combinedBottom - visibleBottom) + margin;
        const maxTopForHead = scroller.scrollTop + (combinedTop - visibleTop) - margin;
        if (nextTop > maxTopForHead) nextTop = maxTopForHead;
      } else if (combinedTop < visibleTop + margin) {
        nextTop = scroller.scrollTop + (combinedTop - visibleTop) - margin;
      }
      if (nextTop !== null) {
        const reduced =
          typeof window.matchMedia === "function" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        scroller.scrollTo({
          top: Math.max(0, nextTop),
          behavior: reduced ? "auto" : "smooth",
        });
        return reduced ? 120 : 600;
      }
      return 0;
    }
  }

  // Either no heading was provided, heading is sticky above the target, or heading + target cannot both fit:
  // result and its main button win.
  if (targetRect.height > maxInner) {
    let tallVisibleTop = visibleTop;
    if (headingIsSticky && stickyHeadHeight === 0 && heading && stickyOverlapIfPinned > 0) {
      const headRect = heading.getBoundingClientRect();
      const unadjustedTop = scroller.scrollTop + (targetRect.top - visibleTop) - margin;
      if (headRect.top - (unadjustedTop - scroller.scrollTop) <= stickyTop + 1) {
        tallVisibleTop = visibleTop + stickyOverlapIfPinned;
      }
    }
    const mainBtn = target.querySelector(PRIMARY_RESULT_BTN_SELECTOR) as HTMLElement | null;
    if (mainBtn) {
      const btnRect = mainBtn.getBoundingClientRect();
      const targetTopScroll = scroller.scrollTop + (targetRect.top - tallVisibleTop) - margin;
      const btnBottomAtTargetTop = btnRect.bottom - (targetRect.top - tallVisibleTop - margin);
      if (btnBottomAtTargetTop <= visibleBottom - margin) {
        nextTop = targetTopScroll;
      } else {
        nextTop = scroller.scrollTop + (btnRect.bottom - visibleBottom) + margin;
      }
    } else {
      nextTop = scroller.scrollTop + (targetRect.top - tallVisibleTop) - margin;
    }
  } else if (targetRect.bottom > visibleBottom - margin) {
    nextTop = scroller.scrollTop + (targetRect.bottom - visibleBottom) + margin;
  } else if (targetRect.top < visibleTop + margin) {
    nextTop = scroller.scrollTop + (targetRect.top - visibleTop) - margin;
  }
  if (nextTop === null) return 0;
  const reduced =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  scroller.scrollTo({
    top: Math.max(0, nextTop),
    behavior: reduced ? "auto" : "smooth",
  });
  return reduced ? 120 : 600;
}

async function fetchJson(
  url: string,
  init: { method?: "GET" | "POST"; body?: Record<string, unknown>; signal?: AbortSignal } = {},
): Promise<{ status: number; ok: boolean; body: Record<string, unknown> | null }> {
  const ctl = new AbortController();
  const onOuterAbort = () => ctl.abort();
  if (init.signal) {
    if (init.signal.aborted) ctl.abort();
    else init.signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const timer = window.setTimeout(() => ctl.abort(), HTTP_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: init.method ?? "GET",
      credentials: "same-origin",
      cache: "no-store",
      signal: ctl.signal,
      ...(init.body !== undefined
        ? {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(init.body),
          }
        : {}),
    });
    let body: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = await res.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      // Non-JSON response
    }
    return { status: res.status, ok: res.ok, body };
  } finally {
    window.clearTimeout(timer);
    init.signal?.removeEventListener("abort", onOuterAbort);
  }
}

async function copyPlainText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to execCommand fallback
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    ta.style.pointerEvents = "none";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

export function PhoneDeployCard(props: {
  deviceId: string;
  project?: string;
  onStatusSummaryChange?: (summary: DeployTopSummary | null) => void;
  scrollRequestTick?: number;
}) {
  const { deviceId, onStatusSummaryChange, scrollRequestTick = 0 } = props;

  const [branchDraft, setBranchDraft] = useState<string>("");
  const [appName, setAppName] = useState<string>("VibeSquad");
  const [repoName, setRepoName] = useState<string>("VibeSquad");
  const [suggestions, setSuggestions] = useState<BranchSuggestion[]>([]);
  const [job, setJob] = useState<DeployJob | null>(null);
  const [otherServerBusy, setOtherServerBusy] = useState<boolean>(false);
  const [otherServerBusyNotice, setOtherServerBusyNotice] = useState<string | null>(null);
  const [busyConflictRef, setBusyConflictRef] = useState<string | null>(null);
  const [requestError, setRequestError] = useState<DeployErrorView | null>(null);
  const [cancelError, setCancelError] = useState<DeployErrorView | null>(null);
  const [pollConnectionLost, setPollConnectionLost] = useState<boolean>(false);
  const [pollRestartTick, setPollRestartTick] = useState<number>(0);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [pendingRef, setPendingRef] = useState<string | null>(null);
  const [pendingStartedAt, setPendingStartedAt] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<boolean>(false);
  const [showDetails, setShowDetails] = useState<boolean>(false);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle");
  const [quietAnnouncementKey, setQuietAnnouncementKey] = useState<string | null>(null);
  const [isVisible, setIsVisible] = useState<boolean>(() =>
    typeof document !== "undefined" ? !document.hidden : true,
  );
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const cardRef = useRef<HTMLElement | null>(null);
  const branchInputRef = useRef<HTMLInputElement | null>(null);
  const errorTitleRef = useRef<HTMLHeadingElement | null>(null);
  const progressRef = useRef<HTMLDivElement | null>(null);
  const doneRef = useRef<HTMLDivElement | null>(null);
  const errorRef = useRef<HTMLDivElement | null>(null);
  const prevActiveJobIdRef = useRef<string | null>(null);
  const startedLocallyRef = useRef<boolean>(false);
  const startScrollCompletedRef = useRef<boolean>(false);
  const lastScrolledOutcomeKeyRef = useRef<string | null>(null);
  const userScrolledSinceStartRef = useRef<boolean>(false);
  const lastUserScrollGestureAtRef = useRef<number>(0);
  const programmaticScrollUntilRef = useRef<number>(0);
  const programmaticCenterScrollUntilRef = useRef<number>(0);
  const cancelRestoreFocusRef = useRef<{ active: boolean; deviceId: string; btn: HTMLElement | null } | null>(null);
  const cancelFocusCleanupRef = useRef<(() => void) | null>(null);
  const pendingCancelFocusRef = useRef<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  const mountedRef = useRef<boolean>(true);
  const deviceIdRef = useRef<string>(deviceId);
  deviceIdRef.current = deviceId;
  const jobRef = useRef<DeployJob | null>(null);
  jobRef.current = job;
  const prePeerJobRef = useRef<DeployJob | null>(null);
  const requestSeqRef = useRef<number>(0);
  const submittingRef = useRef<boolean>(false);
  const cancellingRef = useRef<boolean>(false);
  const pollAbortRef = useRef<AbortController | null>(null);
  const actionAbortRef = useRef<AbortController | null>(null);
  const initRetryTimerRef = useRef<number | null>(null);
  const initRetryCountRef = useRef<number>(0);

  const clearInitRetryTimer = useCallback(() => {
    if (initRetryTimerRef.current !== null) {
      window.clearTimeout(initRetryTimerRef.current);
      initRetryTimerRef.current = null;
    }
  }, []);

  const clearPendingCancelFocus = useCallback(() => {
    pendingCancelFocusRef.current = null;
    cancelRestoreFocusRef.current = null;
    setQuietAnnouncementKey(null);
  }, []);

  // Track page visibility so polling pauses when hidden and resumes on return.
  useEffect(() => {
    mountedRef.current = true;
    const onVisibility = () => {
      if (mountedRef.current) setIsVisible(!document.hidden);
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      mountedRef.current = false;
      requestSeqRef.current++;
      clearInitRetryTimer();
      pollAbortRef.current?.abort();
      actionAbortRef.current?.abort();
      cancelFocusCleanupRef.current?.();
      cancelFocusCleanupRef.current = null;
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [clearInitRetryTimer]);

  // Load branch suggestions from the exact same repo that deploy builds (M2).
  useEffect(() => {
    const ctl = new AbortController();
    void (async () => {
      try {
        const resp = await fetchJson(`${DEVICE_API_PREFIX}/deploy/refs`, {
          method: "GET",
          signal: ctl.signal,
        });
        if (!mountedRef.current || ctl.signal.aborted || !resp.ok) return;
        const parsed = parseBranchSuggestionsResponse(resp.body);
        setAppName(parsed.app);
        setRepoName(parsed.repo);
        setSuggestions(parsed.options);
      } catch {
        // Silently degrade to plain text field when suggestions are unavailable.
      }
    })();
    return () => ctl.abort();
  }, []);

  const fetchLatestForDevice = useCallback(async (
    targetDeviceId: string,
    seq: number,
    opts: { preserveErrorOnEmpty?: boolean } = {},
  ) => {
    clearInitRetryTimer();
    pollAbortRef.current?.abort();
    const ctl = new AbortController();
    pollAbortRef.current = ctl;

    const scheduleRetry = () => {
      if (
        !mountedRef.current ||
        deviceIdRef.current !== targetDeviceId ||
        requestSeqRef.current !== seq
      ) {
        return;
      }
      initRetryCountRef.current += 1;
      setPollConnectionLost(true);
      const delay = nextDeployPollDelayMs(initRetryCountRef.current);
      clearInitRetryTimer();
      initRetryTimerRef.current = window.setTimeout(() => {
        initRetryTimerRef.current = null;
        if (
          mountedRef.current &&
          deviceIdRef.current === targetDeviceId &&
          requestSeqRef.current === seq
        ) {
          void fetchLatestForDevice(targetDeviceId, seq, opts);
        }
      }, delay);
    };

    try {
      const resp = await fetchJson(`${DEVICE_API_PREFIX}/${encodeURIComponent(targetDeviceId)}/deploy`, {
        method: "GET",
        signal: ctl.signal,
      });
      if (!mountedRef.current || ctl.signal.aborted) return;
      if (
        !shouldAcceptDeployResponse({
          responseDeviceId: targetDeviceId,
          currentDeviceId: deviceIdRef.current,
          requestSeq: seq,
          currentSeq: requestSeqRef.current,
        })
      ) {
        return;
      }
      if (!resp.ok) {
        const code = typeof resp.body?.code === "string" ? resp.body.code : null;
        const error = typeof resp.body?.error === "string" ? resp.body.error : null;
        if (resp.status === 401 || resp.status === 403) {
          // L2: Surface auth failures immediately and do not retry.
          setPollConnectionLost(false);
          setOtherServerBusy(false);
          setOtherServerBusyNotice(null);
          setRequestError(describeDeployFailure({ code, error, status: resp.status }));
          return;
        }
        // L2: Retry transient/server failures on initial GET /deploy.
        scheduleRetry();
        return;
      }
      const parsed = parseDeployStatusResponse(resp.body);
      if (!parsed) {
        scheduleRetry();
        return;
      }
      if (
        parsed.job &&
        !shouldAcceptDeployResponse({
          responseDeviceId: targetDeviceId,
          currentDeviceId: deviceIdRef.current,
          requestSeq: seq,
          currentSeq: requestSeqRef.current,
          job: parsed.job,
        })
      ) {
        return;
      }
      initRetryCountRef.current = 0;
      setPollConnectionLost(false);
      if (parsed.otherServer && parsed.busy) {
        if (jobRef.current && !isActiveDeployPhase(jobRef.current.phase)) {
          prePeerJobRef.current = jobRef.current;
        }
        clearPendingCancelFocus();
        setOtherServerBusy(true);
        setJob(parsed.job && parsed.job.deviceId === targetDeviceId ? parsed.job : null);
        setRequestError(null);
        setCancelError(null);
        setNowMs(Date.now());
        return;
      }
      prePeerJobRef.current = null;
      setOtherServerBusy(false);
      setOtherServerBusyNotice(null);
      if (parsed.job && isActiveDeployPhase(parsed.job.phase)) {
        // Clearing cancelRestoreFocusRef during an in-flight cancel is safe because armPostCancelFocus uses its local restoreState.
        clearPendingCancelFocus();
      } else if (
        parsed.job &&
        (parsed.job.phase === "failed" || parsed.job.phase === "cancelled") &&
        pendingCancelFocusRef.current === targetDeviceId &&
        cancelRestoreFocusRef.current?.active !== false
      ) {
        const cur = document.activeElement;
        if (!cur || cur === document.body || cur === document.documentElement || cur === cancelRestoreFocusRef.current?.btn) {
          setQuietAnnouncementKey(deployLiveResultKey(parsed.job, null, false, false));
        }
      }
      setJob(parsed.job);
      if (parsed.job) {
        if (!opts.preserveErrorOnEmpty || parsed.busy || isActiveDeployPhase(parsed.job.phase)) {
          setRequestError(null);
        }
        setCancelError(null);
        setNowMs(Date.now());
      }
    } catch {
      if (!mountedRef.current || ctl.signal.aborted) return;
      scheduleRetry();
    } finally {
      if (pollAbortRef.current === ctl) pollAbortRef.current = null;
    }
  }, [clearInitRetryTimer, clearPendingCancelFocus]);

  // On mount and device change: drop stale state, stop old polls, and pick up any running/latest job.
  useEffect(() => {
    const seq = ++requestSeqRef.current;
    clearInitRetryTimer();
    initRetryCountRef.current = 0;
    pollAbortRef.current?.abort();
    actionAbortRef.current?.abort();
    submittingRef.current = false;
    cancellingRef.current = false;
    prevActiveJobIdRef.current = null;
    startedLocallyRef.current = false;
    startScrollCompletedRef.current = false;
    lastScrolledOutcomeKeyRef.current = null;
    userScrolledSinceStartRef.current = false;
    lastUserScrollGestureAtRef.current = 0;
    programmaticScrollUntilRef.current = 0;
    programmaticCenterScrollUntilRef.current = 0;
    cancelFocusCleanupRef.current?.();
    cancelFocusCleanupRef.current = null;
    clearPendingCancelFocus();
    prePeerJobRef.current = null;
    setSubmitting(false);
    setPendingRef(null);
    setPendingStartedAt(null);
    setCancelling(false);
    setJob(null);
    setOtherServerBusy(false);
    setOtherServerBusyNotice(null);
    setBusyConflictRef(null);
    setRequestError(null);
    setCancelError(null);
    setPollConnectionLost(false);
    setShowDetails(false);
    setCopyState("idle");
    setQuietAnnouncementKey(null);

    if (isValidDeviceId(deviceId)) {
      void fetchLatestForDevice(deviceId, seq);
    }
  }, [deviceId, fetchLatestForDevice, clearInitRetryTimer, clearPendingCancelFocus]);

  const pollingActive =
    shouldPollDeploy({
      job,
      selectedDeviceId: deviceId,
      isVisible,
      isMounted: mountedRef.current,
    }) ||
    Boolean(otherServerBusy && isVisible && mountedRef.current && isValidDeviceId(deviceId));

  // Poll GET /deploy/<jobId> (or GET /deploy when a peer holds the lock without a readable job record)
  // only while a job is active or another server holds the phone lock, and the pane is visible.
  useEffect(() => {
    if (!pollingActive) return;
    const targetDeviceId = deviceId;
    const targetJobId = job?.jobId ?? null;
    const pollByStatusOnly = !targetJobId;
    const seq = requestSeqRef.current;
    let timerId: number | null = null;
    let cancelled = false;
    let consecutiveFailures = 0;

    const reconcileAfterNotFound = async (): Promise<"done" | "retry_backoff"> => {
      if (cancelled || !mountedRef.current) return "done";
      const ctl = new AbortController();
      pollAbortRef.current = ctl;
      try {
        const latestResp = await fetchJson(
          `${DEVICE_API_PREFIX}/${encodeURIComponent(targetDeviceId)}/deploy`,
          { method: "GET", signal: ctl.signal },
        );
        if (cancelled || !mountedRef.current || ctl.signal.aborted) return "done";
        if (
          !shouldAcceptDeployResponse({
            responseDeviceId: targetDeviceId,
            currentDeviceId: deviceIdRef.current,
            requestSeq: seq,
            currentSeq: requestSeqRef.current,
          })
        ) {
          return "done";
        }

        const code = typeof latestResp.body?.code === "string" ? latestResp.body.code : null;
        const error = typeof latestResp.body?.error === "string" ? latestResp.body.error : null;
        const recOutcome = classifyDeployReconcileResponse({
          ok: latestResp.ok,
          status: latestResp.status,
          code,
          error,
        });

        if (recOutcome.action === "retry_backoff") {
          consecutiveFailures++;
          setPollConnectionLost(true);
          return "retry_backoff";
        }

        if (recOutcome.action === "stop_error") {
          setJob(null);
          setOtherServerBusy(false);
          setOtherServerBusyNotice(null);
          setBusyConflictRef(null);
          setCancelError(null);
          setPollConnectionLost(false);
          setRequestError(recOutcome.error);
          return "done";
        }

        const status = parseDeployStatusResponse(latestResp.body);
        const latestJob = status?.job && status.job.deviceId === targetDeviceId ? status.job : null;

        // H1: While another server still holds the lock, stay busy and never show an older job.
        if (status?.otherServer && status.busy) {
          if (jobRef.current && !isActiveDeployPhase(jobRef.current.phase)) {
            prePeerJobRef.current = jobRef.current;
          }
          setOtherServerBusy(true);
          setJob(latestJob);
          setRequestError(null);
          setCancelError(null);
          setPollConnectionLost(false);
          setNowMs(Date.now());
          return "retry_backoff";
        }

        // L4: If GET returns the same job still active (or still holding the lock), resume polling.
        if (
          latestJob &&
          targetJobId &&
          latestJob.jobId === targetJobId &&
          (isActiveDeployPhase(latestJob.phase) || latestJob.busy)
        ) {
          setJob(latestJob);
          setOtherServerBusy(Boolean(latestJob.otherServer && latestJob.busy));
          setRequestError(null);
          setCancelError(null);
          setPollConnectionLost(true);
          setNowMs(Date.now());
          return "retry_backoff";
        }

        // Same job reached a terminal phase with lock released.
        if (latestJob && targetJobId && latestJob.jobId === targetJobId && !isActiveDeployPhase(latestJob.phase)) {
          setJob(latestJob);
          setOtherServerBusy(false);
          setOtherServerBusyNotice(null);
          setBusyConflictRef(null);
          setRequestError(null);
          setCancelError(null);
          setPollConnectionLost(false);
          setNowMs(Date.now());
          return "done";
        }

        // A different ACTIVE job replaced the tracked job.
        if (latestJob && latestJob.jobId !== targetJobId && (isActiveDeployPhase(latestJob.phase) || status?.busy)) {
          setJob(latestJob);
          setOtherServerBusy(Boolean(status?.otherServer && status?.busy));
          setRequestError(null);
          setCancelError(null);
          setPollConnectionLost(false);
          setNowMs(Date.now());
          return "done";
        }

        // H1: NEVER adopt a different/older finished job after 404. Clear and say NOT_FOUND plainly.
        setJob(null);
        setOtherServerBusy(false);
        setOtherServerBusyNotice(null);
        setBusyConflictRef(null);
        setCancelError(null);
        setPollConnectionLost(false);
        setRequestError(describeDeployFailure({ code: "NOT_FOUND", status: 404 }));
        return "done";
      } catch {
        if (cancelled || !mountedRef.current || ctl.signal.aborted) return "done";
        if (
          !shouldAcceptDeployResponse({
            responseDeviceId: targetDeviceId,
            currentDeviceId: deviceIdRef.current,
            requestSeq: seq,
            currentSeq: requestSeqRef.current,
          })
        ) {
          return "done";
        }
        consecutiveFailures++;
        setPollConnectionLost(true);
        return "retry_backoff";
      } finally {
        if (pollAbortRef.current === ctl) pollAbortRef.current = null;
      }
    };

    const scheduleNext = (delayMs: number) => {
      if (
        !cancelled &&
        mountedRef.current &&
        deviceIdRef.current === targetDeviceId &&
        requestSeqRef.current === seq
      ) {
        timerId = window.setTimeout(() => void pollOnce(), delayMs);
      }
    };

    const pollOnce = async () => {
      if (cancelled || !mountedRef.current) return;
      pollAbortRef.current?.abort();
      const ctl = new AbortController();
      pollAbortRef.current = ctl;
      let outcomeAction: "accept" | "reconcile_not_found" | "stop_error" | "retry_backoff" = "accept";
      try {
        const url = pollByStatusOnly
          ? `${DEVICE_API_PREFIX}/${encodeURIComponent(targetDeviceId)}/deploy`
          : `${DEVICE_API_PREFIX}/${encodeURIComponent(targetDeviceId)}/deploy/${encodeURIComponent(targetJobId)}`;
        const resp = await fetchJson(url, { method: "GET", signal: ctl.signal });
        if (cancelled || !mountedRef.current || ctl.signal.aborted) return;
        if (
          !shouldAcceptDeployResponse({
            responseDeviceId: targetDeviceId,
            currentDeviceId: deviceIdRef.current,
            requestSeq: seq,
            currentSeq: requestSeqRef.current,
          })
        ) {
          return;
        }

        const code = typeof resp.body?.code === "string" ? resp.body.code : null;
        const error = typeof resp.body?.error === "string" ? resp.body.error : null;
        const outcome = classifyDeployPollResponse({
          ok: resp.ok,
          status: resp.status,
          code,
          error,
        });
        outcomeAction = outcome.action;

        if (outcome.action === "accept") {
          consecutiveFailures = 0;
          setPollConnectionLost(false);
          if (pollByStatusOnly) {
            const status = parseDeployStatusResponse(resp.body);
            if (!status) {
              consecutiveFailures++;
              setPollConnectionLost(true);
              outcomeAction = "retry_backoff";
            } else if (status.otherServer && status.busy) {
              setOtherServerBusy(true);
              if (status.job && status.job.deviceId === targetDeviceId) {
                setJob(status.job);
              }
              setRequestError(null);
              setNowMs(Date.now());
            } else {
              setOtherServerBusy(false);
              setOtherServerBusyNotice(null);
              setBusyConflictRef(null);
              if (
                status.job &&
                status.job.deviceId === targetDeviceId &&
                shouldAdoptPeerFinishedJob({
                  candidate: status.job,
                  current: jobRef.current,
                  prePeerJob: prePeerJobRef.current,
                })
              ) {
                setJob(status.job);
                setRequestError(null);
                setCancelError(null);
                setNowMs(Date.now());
              }
              prePeerJobRef.current = null;
              return; // Peer lock released.
            }
          } else {
            const parsed = parseDeployJobResponse(resp.body);
            if (
              parsed?.job &&
              shouldAcceptDeployResponse({
                responseDeviceId: targetDeviceId,
                currentDeviceId: deviceIdRef.current,
                requestSeq: seq,
                currentSeq: requestSeqRef.current,
                job: parsed.job,
              })
            ) {
              const peerStillBusy = Boolean(parsed.job.otherServer && parsed.job.busy);
              setOtherServerBusy(peerStillBusy);
              if (!peerStillBusy) setOtherServerBusyNotice(null);
              setJob(parsed.job);
              setRequestError(null);
              setNowMs(Date.now());
              if (!peerStillBusy && (!isActiveDeployPhase(parsed.job.phase) || parsed.job.jobId !== targetJobId)) {
                setCancelError(null);
              }
              if (!peerStillBusy && !isActiveDeployPhase(parsed.job.phase)) {
                prePeerJobRef.current = null;
                setBusyConflictRef(null);
                return; // Terminal phase reached and lock released: stop polling.
              }
            }
          }
        } else if (outcome.action === "reconcile_not_found") {
          const recResult = await reconcileAfterNotFound();
          if (recResult !== "retry_backoff") return;
          outcomeAction = "retry_backoff";
        } else if (outcome.action === "stop_error") {
          setJob(null);
          setOtherServerBusy(false);
          setOtherServerBusyNotice(null);
          setBusyConflictRef(null);
          setCancelError(null);
          setPollConnectionLost(false);
          setRequestError(outcome.error);
          return;
        } else {
          consecutiveFailures++;
          setPollConnectionLost(true);
        }
      } catch {
        if (cancelled || !mountedRef.current || ctl.signal.aborted) return;
        if (
          !shouldAcceptDeployResponse({
            responseDeviceId: targetDeviceId,
            currentDeviceId: deviceIdRef.current,
            requestSeq: seq,
            currentSeq: requestSeqRef.current,
          })
        ) {
          return;
        }
        outcomeAction = "retry_backoff";
        consecutiveFailures++;
        setPollConnectionLost(true);
      } finally {
        if (pollAbortRef.current === ctl) pollAbortRef.current = null;
      }

      const delay = outcomeAction === "retry_backoff"
        ? nextDeployPollDelayMs(consecutiveFailures)
        : DEPLOY_POLL_INTERVAL_MS;
      scheduleNext(delay);
    };

    timerId = window.setTimeout(() => void pollOnce(), DEPLOY_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
      pollAbortRef.current?.abort();
    };
  }, [pollingActive, job?.jobId, job?.phase, otherServerBusy, deviceId, pollRestartTick]);

  // Live elapsed timer only while active and visible.
  useEffect(() => {
    if (!pollingActive) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      if (mountedRef.current) setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [pollingActive]);

  // If POST /deploy stays pending while the server is still reserving the phone (e.g. slow listDevices),
  // probe GET /deploy so the pane shows the reserving job and a working Cancel button.
  useEffect(() => {
    if (!submitting || (job && isActiveDeployPhase(job.phase)) || otherServerBusy || !isVisible || !isValidDeviceId(deviceId)) {
      return;
    }
    const targetDeviceId = deviceId;
    const seq = requestSeqRef.current;
    let cancelled = false;
    let timerId: number | null = null;
    let probeCtl: AbortController | null = null;

    const schedule = (delayMs: number) => {
      if (cancelled || !mountedRef.current) return;
      timerId = window.setTimeout(() => void probeOnce(), delayMs);
    };

    const probeOnce = async () => {
      if (
        cancelled ||
        !mountedRef.current ||
        !submittingRef.current ||
        (jobRef.current && isActiveDeployPhase(jobRef.current.phase)) ||
        deviceIdRef.current !== targetDeviceId ||
        requestSeqRef.current !== seq
      ) {
        return;
      }
      const ctl = new AbortController();
      probeCtl = ctl;
      try {
        const resp = await fetchJson(
          `${DEVICE_API_PREFIX}/${encodeURIComponent(targetDeviceId)}/deploy`,
          { method: "GET", signal: ctl.signal },
        );
        if (cancelled || !mountedRef.current || ctl.signal.aborted) return;
        if (!submittingRef.current || (jobRef.current && isActiveDeployPhase(jobRef.current.phase))) return;
        if (
          !shouldAcceptDeployResponse({
            responseDeviceId: targetDeviceId,
            currentDeviceId: deviceIdRef.current,
            requestSeq: seq,
            currentSeq: requestSeqRef.current,
          })
        ) {
          return;
        }
        if (resp.ok) {
          const parsed = parseDeployStatusResponse(resp.body);
          if (
            parsed?.job &&
            !parsed.otherServer &&
            isActiveDeployPhase(parsed.job.phase) &&
            shouldAcceptDeployResponse({
              responseDeviceId: targetDeviceId,
              currentDeviceId: deviceIdRef.current,
              requestSeq: seq,
              currentSeq: requestSeqRef.current,
              job: parsed.job,
            })
          ) {
            setJob(parsed.job);
            setNowMs(Date.now());
            return;
          }
        }
      } catch {
        // Ignore transient probe errors; the pending POST /deploy remains authoritative.
      } finally {
        if (probeCtl === ctl) probeCtl = null;
      }
      schedule(500);
    };

    schedule(200);
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
      probeCtl?.abort();
    };
  }, [submitting, job, otherServerBusy, isVisible, deviceId]);

  const jobIsActive = job !== null && isActiveDeployPhase(job.phase);
  const isStarting = submitting && !jobIsActive && !otherServerBusy && !requestError && pendingRef !== null;
  const scrollTrackingActive = jobIsActive || isStarting;

  // Track user-initiated scrolls on the active scroller and outer cockpit centre while a job is starting or running
  // so we never yank the person back on completion. Use useLayoutEffect so listeners attach in the same commit as
  // Start before the first auto-scroll or first-frame scroll key/drag can fire.
  useLayoutEffect(() => {
    if (!scrollTrackingActive) return;
    const card = cardRef.current;
    if (!card) return;
    const panel = card.closest(".pp-panel") as HTMLElement | null;
    const body = card.closest(".pp-body") as HTMLElement | null;
    const center = card.closest(".shell-v2-cockpit-center") as HTMLElement | null;
    const targets = [panel, body, center].filter((el): el is HTMLElement => el !== null);
    if (targets.length === 0) return;

    let touchStartedOnPicture = false;
    const onWheel = (ev: WheelEvent) => {
      if (isOnPhonePicture(ev.target)) return;
      userScrolledSinceStartRef.current = true;
    };
    const onTouchStart = (ev: TouchEvent) => {
      touchStartedOnPicture = isOnPhonePicture(ev.target);
    };
    const onTouchMove = (ev: TouchEvent) => {
      if (touchStartedOnPicture || isOnPhonePicture(ev.target)) return;
      userScrolledSinceStartRef.current = true;
    };
    const onTouchEnd = () => {
      touchStartedOnPicture = false;
    };
    const OVERLAY_SCROLLBAR_PX = 14;
    const isPointerOnScrollbar = (el: HTMLElement, ev: PointerEvent): boolean => {
      if (ev.target !== el) return false;
      const rect = el.getBoundingClientRect();
      const style = window.getComputedStyle(el);
      const bLeft = parseFloat(style.borderLeftWidth) || 0;
      const bRight = parseFloat(style.borderRightWidth) || 0;
      const bTop = parseFloat(style.borderTopWidth) || 0;
      const bBottom = parseFloat(style.borderBottomWidth) || 0;
      const innerLeft = rect.left + el.clientLeft;
      const innerRight = innerLeft + el.clientWidth;
      const innerBottom = rect.top + el.clientTop + el.clientHeight;
      const vBar = el.offsetWidth - bLeft - bRight - el.clientWidth;
      const hBar = el.offsetHeight - bTop - bBottom - el.clientHeight;
      if (el.scrollHeight > el.clientHeight + 1) {
        if (vBar > 1) {
          if (style.direction === "rtl") {
            if (ev.clientX >= rect.left + bLeft && ev.clientX < innerLeft) return true;
          } else if (ev.clientX >= innerRight && ev.clientX <= rect.right - bRight) {
            return true;
          }
        } else {
          // Overlay scrollbars occupy no gutter width (vBar <= 1); detect drags along the inner edge strip.
          if (style.direction === "rtl") {
            if (ev.clientX >= innerLeft && ev.clientX <= innerLeft + OVERLAY_SCROLLBAR_PX) return true;
          } else if (ev.clientX >= innerRight - OVERLAY_SCROLLBAR_PX && ev.clientX <= innerRight) {
            return true;
          }
        }
      }
      if (el.scrollWidth > el.clientWidth + 1) {
        if (hBar > 1) {
          if (ev.clientY >= innerBottom && ev.clientY <= rect.bottom - bBottom) return true;
        } else if (ev.clientY >= innerBottom - OVERLAY_SCROLLBAR_PX && ev.clientY <= innerBottom) {
          return true;
        }
      }
      return false;
    };
    const onPointerDown = (ev: PointerEvent) => {
      // Only a pointerdown on the scrollbar track/thumb counts as a user scroll gesture, not padding or empty space.
      const el = ev.currentTarget instanceof HTMLElement ? ev.currentTarget : null;
      if (el && isPointerOnScrollbar(el, ev)) {
        lastUserScrollGestureAtRef.current = Date.now();
      }
    };
    const keyScope = center ?? body ?? panel;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (!SCROLL_KEYS.has(ev.key) || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      const t = ev.target instanceof Element ? ev.target : null;
      if (!t || !keyScope || !keyScope.contains(t)) return;
      if (t.closest('input, textarea, select, [contenteditable="true"], [data-testid="phone-screen-frame"]')) {
        return;
      }
      if (ev.key === " " && t.closest('button, a[href], [role="button"], summary')) {
        return;
      }
      lastUserScrollGestureAtRef.current = Date.now();
    };
    const prevScrollHeights = new Map<HTMLElement, number>();
    const prevClientHeights = new Map<HTMLElement, number>();
    const scrollHandlers = new Map<HTMLElement, () => void>();
    const syncSizes = (el: HTMLElement) => {
      prevScrollHeights.set(el, el.scrollHeight);
      prevClientHeights.set(el, el.clientHeight);
    };
    const syncAllSizes = () => {
      for (const el of targets) syncSizes(el);
    };
    let disposed = false;
    const observed = new Set<Element>();
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => {
            if (!disposed) syncAllSizes();
          })
        : null;
    const observeEl = (node: Element | null) => {
      if (!ro || !node || observed.has(node)) return;
      observed.add(node);
      ro.observe(node);
    };
    const mo =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver((records) => {
            let sawRemoval = false;
            for (const rec of records) {
              for (const added of rec.addedNodes) {
                if (added instanceof Element) observeEl(added);
              }
              for (const removed of rec.removedNodes) {
                if (removed instanceof Element && observed.delete(removed)) {
                  ro?.unobserve(removed);
                }
                if (removed instanceof Element) sawRemoval = true;
              }
            }
            if (sawRemoval) {
              window.requestAnimationFrame(() => {
                window.requestAnimationFrame(() => {
                  if (!disposed) syncAllSizes();
                });
              });
            }
          })
        : null;
    observeEl(card);
    for (const el of targets) {
      syncSizes(el);
      observeEl(el);
      for (const child of el.children) observeEl(child);
      mo?.observe(el, { childList: true });
      const onScroll = () => {
        const until =
          el === center ? programmaticCenterScrollUntilRef.current : programmaticScrollUntilRef.current;
        const sh = el.scrollHeight;
        const ch = el.clientHeight;
        const prevSh = prevScrollHeights.get(el) ?? sh;
        const prevCh = prevClientHeights.get(el) ?? ch;
        prevScrollHeights.set(el, sh);
        prevClientHeights.set(el, ch);
        const recentUserGesture = Date.now() - lastUserScrollGestureAtRef.current <= USER_SCROLL_GESTURE_WINDOW_MS;
        if (Date.now() <= until && !recentUserGesture) return;
        // Browser scroll-anchoring or container resize fires scroll when scrollHeight/clientHeight changes without user input.
        if (sh !== prevSh || ch !== prevCh) return;
        userScrolledSinceStartRef.current = true;
      };
      scrollHandlers.set(el, onScroll);
      el.addEventListener("wheel", onWheel, { passive: true });
      el.addEventListener("touchstart", onTouchStart, { passive: true });
      el.addEventListener("touchmove", onTouchMove, { passive: true });
      el.addEventListener("touchend", onTouchEnd, { passive: true });
      el.addEventListener("touchcancel", onTouchEnd, { passive: true });
      el.addEventListener("pointerdown", onPointerDown, { passive: true });
      el.addEventListener("scroll", onScroll, { passive: true });
    }
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      disposed = true;
      ro?.disconnect();
      mo?.disconnect();
      document.removeEventListener("keydown", onKeyDown, true);
      for (const el of targets) {
        const onScroll = scrollHandlers.get(el);
        el.removeEventListener("wheel", onWheel);
        el.removeEventListener("touchstart", onTouchStart);
        el.removeEventListener("touchmove", onTouchMove);
        el.removeEventListener("touchend", onTouchEnd);
        el.removeEventListener("touchcancel", onTouchEnd);
        el.removeEventListener("pointerdown", onPointerDown);
        if (onScroll) el.removeEventListener("scroll", onScroll);
      }
    };
  }, [scrollTrackingActive]);

  const scrollIntoActiveScroller = useCallback((target: HTMLElement | null, margin = 16) => {
    const card = cardRef.current;
    const scroller = getActivePhoneScroller(card);
    if (!scroller || !target) return;
    const heading = card?.querySelector(".pp-card-head") as HTMLElement | null;
    const guardMs = scrollTargetIntoScroller(scroller, target, margin, heading);
    if (guardMs > 0) {
      programmaticScrollUntilRef.current = Date.now() + guardMs;
    }
    // In short stacked windows the outer cockpit centre scrolls so the phone pane and its cue stay clear of the dock.
    const center = scroller.closest(".shell-v2-cockpit-center") as HTMLElement | null;
    if (center && center.scrollHeight > center.clientHeight + 1) {
      const wrap = scroller.closest(".pp-panel-wrap") as HTMLElement | null;
      const box =
        wrap && wrap.getBoundingClientRect().height <= center.clientHeight - CENTER_SCROLL_EDGE_TRIGGER_PX
          ? wrap
          : scroller;
      const centerRect = center.getBoundingClientRect();
      const boxRect = box.getBoundingClientRect();
      let nextCenterTop: number | null = null;
      if (boxRect.bottom > centerRect.bottom - CENTER_SCROLL_EDGE_TRIGGER_PX) {
        nextCenterTop = center.scrollTop + (boxRect.bottom - centerRect.bottom) + CENTER_SCROLL_CLEARANCE_PX;
      } else if (boxRect.top < centerRect.top + CENTER_SCROLL_EDGE_TRIGGER_PX) {
        nextCenterTop = center.scrollTop + (boxRect.top - centerRect.top) - CENTER_SCROLL_CLEARANCE_PX;
      }
      if (nextCenterTop !== null) {
        const clampedNext = Math.max(0, nextCenterTop);
        if (Math.abs(clampedNext - center.scrollTop) >= 1) {
          const reduced =
            typeof window.matchMedia === "function" &&
            window.matchMedia("(prefers-reduced-motion: reduce)").matches;
          programmaticCenterScrollUntilRef.current = Date.now() + (reduced ? 120 : 600);
          center.scrollTo({
            top: clampedNext,
            behavior: reduced ? "auto" : "smooth",
          });
        }
      }
    }
  }, []);

  // Keep .pp-body's scroll-padding-top matched to the sticky deploy heading's real height (idea-3699).
  useEffect(() => {
    const card = cardRef.current;
    const head = card?.querySelector(".pp-card-head") as HTMLElement | null;
    const body = card?.closest(".pp-body") as HTMLElement | null;
    if (!head || !body) return;
    const syncHeadHeight = () => {
      const h = head.getBoundingClientRect().height;
      if (h > 0) {
        body.style.setProperty("--pp-deploy-head-h", `${Math.ceil(h + STICKY_HEAD_SCROLL_BUFFER_PX)}px`);
      }
    };
    syncHeadHeight();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(syncHeadHeight) : null;
    ro?.observe(head);
    return () => {
      ro?.disconnect();
      body.style.removeProperty("--pp-deploy-head-h");
    };
  }, []);

  // Bring the optimistic reserving progress box into view immediately when starting.
  useEffect(() => {
    if (!isStarting || startScrollCompletedRef.current || userScrolledSinceStartRef.current) return;
    let raf1 = 0;
    let raf2 = 0;
    raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        if (userScrolledSinceStartRef.current) return;
        startScrollCompletedRef.current = true;
        scrollIntoActiveScroller(progressRef.current, 16);
      });
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
    };
  }, [isStarting, scrollIntoActiveScroller]);

  // When a job starts, bring progress and Cancel into view inside whichever element actually scrolls.
  // Never scrolls the page or steals focus, and respects reduced motion.
  useEffect(() => {
    if (!job || !jobIsActive) {
      prevActiveJobIdRef.current = null;
      return;
    }
    if (prevActiveJobIdRef.current === job.jobId) return;
    prevActiveJobIdRef.current = job.jobId;
    const cameFromLocalStart = startedLocallyRef.current;
    const alreadyScrolledStart = startScrollCompletedRef.current;
    startedLocallyRef.current = false;
    startScrollCompletedRef.current = false;
    if (!cameFromLocalStart) {
      userScrolledSinceStartRef.current = false;
    }
    const isOtherBranch = Boolean(busyConflictRef && job.ref !== busyConflictRef);
    if (cameFromLocalStart && alreadyScrolledStart && !isOtherBranch) {
      return;
    }
    if (cameFromLocalStart && userScrolledSinceStartRef.current) {
      return;
    }

    let raf1 = 0;
    let raf2 = 0;
    raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        scrollIntoActiveScroller(progressRef.current, 16);
      });
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
    };
  }, [job, jobIsActive, busyConflictRef, scrollIntoActiveScroller]);

  // Also bring done, failed, cancelled, and missing-tools/error results into view when a job ends,
  // unless the user scrolled the panel themselves since the job started.
  const outcomeScrollKey = requestError
    ? `err:${requestError.title}:${requestError.missingItems.length}`
    : job && !jobIsActive
      ? `job:${job.jobId}:${job.phase}`
      : null;

  useEffect(() => {
    if (!outcomeScrollKey) {
      lastScrolledOutcomeKeyRef.current = null;
      return;
    }
    if (lastScrolledOutcomeKeyRef.current === outcomeScrollKey) return;
    lastScrolledOutcomeKeyRef.current = outcomeScrollKey;
    if (userScrolledSinceStartRef.current) return;

    let raf1 = 0;
    let raf2 = 0;
    raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(() => {
        const target = doneRef.current ?? errorRef.current ?? cardRef.current;
        scrollIntoActiveScroller(target, 16);
      });
    });
    return () => {
      window.cancelAnimationFrame(raf1);
      window.cancelAnimationFrame(raf2);
    };
  }, [outcomeScrollKey, scrollIntoActiveScroller]);

  // Explicit user click on the top-of-pane status button always scrolls to the card/status box.
  const lastScrollTickRef = useRef<number>(scrollRequestTick);
  useEffect(() => {
    if (scrollRequestTick === lastScrollTickRef.current) return;
    lastScrollTickRef.current = scrollRequestTick;
    const target = progressRef.current ?? doneRef.current ?? errorRef.current ?? cardRef.current;
    scrollIntoActiveScroller(target, 16);
  }, [scrollRequestTick, scrollIntoActiveScroller]);

  const handleStart = async (ev: FormEvent) => {
    ev.preventDefault();
    const ref = branchDraft.trim();
    if (!ref || !isValidDeviceId(deviceId) || submittingRef.current || jobIsActive || otherServerBusy) return;

    const prevTerminalJob = jobRef.current && !isActiveDeployPhase(jobRef.current.phase) ? jobRef.current : null;
    const settleUntil = Date.now() + 120;
    submittingRef.current = true;
    userScrolledSinceStartRef.current = false;
    startedLocallyRef.current = true;
    startScrollCompletedRef.current = false;
    // Ignore synthetic scroll-anchoring / click-settle events right as the progress box replaces the old result.
    // Real user wheel/touchmove gestures bypass this guard immediately.
    programmaticScrollUntilRef.current = Math.max(programmaticScrollUntilRef.current, settleUntil);
    programmaticCenterScrollUntilRef.current = Math.max(programmaticCenterScrollUntilRef.current, settleUntil);
    setSubmitting(true);
    setPendingRef(ref);
    setPendingStartedAt(new Date().toISOString());
    setJob(null);
    setRequestError(null);
    setCancelError(null);
    setBusyConflictRef(null);
    setPollConnectionLost(false);
    setShowDetails(false);
    setCopyState("idle");
    setQuietAnnouncementKey(null);

    const targetDeviceId = deviceId;
    const seq = ++requestSeqRef.current;
    clearInitRetryTimer();
    pollAbortRef.current?.abort();
    actionAbortRef.current?.abort();
    const ctl = new AbortController();
    actionAbortRef.current = ctl;

    try {
      const resp = await fetchJson(`${DEVICE_API_PREFIX}/${encodeURIComponent(targetDeviceId)}/deploy`, {
        method: "POST",
        body: { ref },
        signal: ctl.signal,
      });
      if (!mountedRef.current || ctl.signal.aborted) return;
      if (
        !shouldAcceptDeployResponse({
          responseDeviceId: targetDeviceId,
          currentDeviceId: deviceIdRef.current,
          requestSeq: seq,
          currentSeq: requestSeqRef.current,
        })
      ) {
        return;
      }

      if (resp.ok) {
        const parsed = parseDeployJobResponse(resp.body);
        if (
          parsed?.job &&
          shouldAcceptDeployResponse({
            responseDeviceId: targetDeviceId,
            currentDeviceId: deviceIdRef.current,
            requestSeq: seq,
            currentSeq: requestSeqRef.current,
            job: parsed.job,
          })
        ) {
          setOtherServerBusy(false);
          setOtherServerBusyNotice(null);
          const startedJob = parsed.job;
          setJob((prev) => {
            if (
              prev &&
              prev.jobId === startedJob.jobId &&
              isActiveDeployPhase(prev.phase) &&
              prev.phase !== "queued" &&
              startedJob.phase === "queued"
            ) {
              return prev;
            }
            return startedJob;
          });
          setBusyConflictRef(null);
          setRequestError(null);
          setNowMs(Date.now());
          return;
        }
        // L1: A 202 with an unreadable or mismatched job must show an error and re-check GET /deploy.
        startedLocallyRef.current = false;
        startScrollCompletedRef.current = false;
        setOtherServerBusy(false);
        setOtherServerBusyNotice(null);
        setRequestError(
          describeDeployFailure({
            code: "BAD_RESPONSE",
            error: "Server returned 202 with an unreadable deploy job reply.",
          }),
        );
        void fetchLatestForDevice(targetDeviceId, seq, { preserveErrorOnEmpty: true });
        return;
      }

      const code = typeof resp.body?.code === "string" ? resp.body.code : undefined;
      if (resp.status === 409 && code === "DEPLOY_BUSY") {
        const busyJob = parseDeployJob(resp.body?.job);
        const isPeer = resp.body?.otherServer === true || busyJob?.otherServer === true;
        if (isPeer) {
          // H1: Never drop into an older finished job when another server owns the phone lock.
          setOtherServerBusy(true);
          setOtherServerBusyNotice(sanitizePlainText(resp.body?.error, 200) || null);
          if (busyJob && busyJob.deviceId === targetDeviceId) {
            if (prevTerminalJob) {
              prePeerJobRef.current = prevTerminalJob;
            }
            setJob(busyJob);
            setBusyConflictRef(busyJob.ref !== ref ? ref : null);
          } else {
            startedLocallyRef.current = false;
            startScrollCompletedRef.current = false;
            if (prevTerminalJob) {
              prePeerJobRef.current = prevTerminalJob;
            }
            setJob(null);
            setBusyConflictRef(ref);
          }
          setRequestError(null);
          setCancelError(null);
          setNowMs(Date.now());
          return;
        }
        if (busyJob && busyJob.deviceId === targetDeviceId) {
          setOtherServerBusy(false);
          setOtherServerBusyNotice(null);
          setJob(busyJob);
          setBusyConflictRef(busyJob.ref !== ref ? ref : null);
          setRequestError(null);
          setNowMs(Date.now());
        } else {
          startedLocallyRef.current = false;
          startScrollCompletedRef.current = false;
          void fetchLatestForDevice(targetDeviceId, seq);
        }
        return;
      }

      startedLocallyRef.current = false;
      startScrollCompletedRef.current = false;
      setJob(null);
      setOtherServerBusy(false);
      setOtherServerBusyNotice(null);
      setBusyConflictRef(null);
      setRequestError(
        describeDeployFailure({
          code,
          error: typeof resp.body?.error === "string" ? resp.body.error : null,
          status: resp.status,
          missing: resp.body?.missing,
        }),
      );
    } catch {
      if (!mountedRef.current || ctl.signal.aborted) return;
      if (
        shouldAcceptDeployResponse({
          responseDeviceId: targetDeviceId,
          currentDeviceId: deviceIdRef.current,
          requestSeq: seq,
          currentSeq: requestSeqRef.current,
        })
      ) {
        startedLocallyRef.current = false;
        startScrollCompletedRef.current = false;
        setJob(null);
        setOtherServerBusy(false);
        setOtherServerBusyNotice(null);
        setBusyConflictRef(null);
        setRequestError(describeDeployFailure({ code: "HOST_ERROR", error: "Could not reach the VibeSquad server." }));
      }
    } finally {
      if (actionAbortRef.current === ctl) {
        actionAbortRef.current = null;
        submittingRef.current = false;
        if (mountedRef.current) {
          setSubmitting(false);
          setPendingRef(null);
          setPendingStartedAt(null);
        }
      }
    }
  };

  const handleCancel = async () => {
    if (
      !isValidDeviceId(deviceId) ||
      !job ||
      otherServerBusy ||
      !isActiveDeployPhase(job.phase) ||
      cancellingRef.current
    ) {
      return;
    }
    const targetDeviceId = deviceId;
    const requestedJobId = job.jobId;
    const cancelBtn = cardRef.current?.querySelector('[data-testid="phone-deploy-cancel-btn"]') as HTMLElement | null;
    const activeAtClick = document.activeElement;
    const shouldTrackFocus =
      !activeAtClick ||
      activeAtClick === document.body ||
      activeAtClick === document.documentElement ||
      activeAtClick === cancelBtn;
    cancelFocusCleanupRef.current?.();
    const restoreState = { active: shouldTrackFocus, deviceId: targetDeviceId, btn: cancelBtn };
    cancelRestoreFocusRef.current = restoreState;
    pendingCancelFocusRef.current = null;
    setQuietAnnouncementKey(null);
    const onFocusIn = (ev: FocusEvent) => {
      if (ev.target !== restoreState.btn) {
        restoreState.active = false;
      }
    };
    const onPointerDown = (ev: PointerEvent) => {
      if (!(ev.target instanceof Node) || !restoreState.btn?.contains(ev.target)) {
        restoreState.active = false;
      }
    };
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    const cleanupFocusListeners = () => {
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      if (cancelFocusCleanupRef.current === cleanupFocusListeners) {
        cancelFocusCleanupRef.current = null;
      }
    };
    cancelFocusCleanupRef.current = cleanupFocusListeners;

    const armPostCancelFocus = (nextJob: DeployJob | null) => {
      const cur = document.activeElement;
      const focusStillUnclaimed =
        !cur || cur === document.body || cur === document.documentElement || cur === restoreState.btn;
      if (restoreState.active && focusStillUnclaimed) {
        pendingCancelFocusRef.current = targetDeviceId;
        if (nextJob && (nextJob.phase === "failed" || nextJob.phase === "cancelled")) {
          setQuietAnnouncementKey(deployLiveResultKey(nextJob, null, false, false));
        } else {
          setQuietAnnouncementKey(null);
        }
      } else {
        pendingCancelFocusRef.current = null;
        setQuietAnnouncementKey(null);
      }
    };

    cancellingRef.current = true;
    setCancelling(true);
    setCancelError(null);
    // Invalidate any in-flight poll or reserving start started before Cancel so a late response cannot flash back or show a second error.
    const seq = ++requestSeqRef.current;
    clearInitRetryTimer();
    pollAbortRef.current?.abort();
    actionAbortRef.current?.abort();
    if (submittingRef.current) {
      submittingRef.current = false;
      startedLocallyRef.current = false;
      startScrollCompletedRef.current = false;
      setSubmitting(false);
      setPendingRef(null);
      setPendingStartedAt(null);
    }
    const ctl = new AbortController();
    actionAbortRef.current = ctl;

    try {
      const resp = await fetchJson(`${DEVICE_API_PREFIX}/${encodeURIComponent(targetDeviceId)}/deploy/cancel`, {
        method: "POST",
        body: { jobId: requestedJobId },
        signal: ctl.signal,
      });
      if (!mountedRef.current || ctl.signal.aborted) return;
      if (
        !shouldAcceptDeployResponse({
          responseDeviceId: targetDeviceId,
          currentDeviceId: deviceIdRef.current,
          requestSeq: seq,
          currentSeq: requestSeqRef.current,
        })
      ) {
        return;
      }

      const code = typeof resp.body?.code === "string" ? resp.body.code : undefined;
      const errText = typeof resp.body?.error === "string" ? resp.body.error : null;
      const returnedJob = parseDeployJob(resp.body?.job);
      if (resp.ok) {
        setBusyConflictRef(null);
        setCancelError(null);
        setPollConnectionLost(false);
        setOtherServerBusy(false);
        setOtherServerBusyNotice(null);
        if (returnedJob && returnedJob.deviceId === targetDeviceId && returnedJob.jobId === requestedJobId) {
          if (!isActiveDeployPhase(returnedJob.phase) && !returnedJob.busy) {
            armPostCancelFocus(returnedJob);
          } else {
            clearPendingCancelFocus();
            setPollRestartTick((t) => t + 1);
          }
          setJob(returnedJob);
          setRequestError(null);
          setNowMs(Date.now());
        } else {
          armPostCancelFocus(null);
          void fetchLatestForDevice(targetDeviceId, seq, { preserveErrorOnEmpty: true });
        }
        return;
      }

      // H1: Never report a 409 NO_ACTIVE_DEPLOY (or DEPLOY_BUSY) cancel as success.
      const isPeer = resp.body?.otherServer === true || returnedJob?.otherServer === true;
      if (isPeer) {
        clearPendingCancelFocus();
        setOtherServerBusy(true);
        setOtherServerBusyNotice(sanitizePlainText(errText, 200) || null);
        if (returnedJob && returnedJob.deviceId === targetDeviceId) {
          setJob(returnedJob);
        }
        setCancelError(
          describeCancelFailure({
            code: "DEPLOY_BUSY",
            error: errText,
            status: resp.status,
            otherServer: true,
          }),
        );
        setPollRestartTick((t) => t + 1);
        return;
      }

      // 409 JOB_MISMATCH: a newer build is now running and was not cancelled. Adopt it and explain plainly.
      if (resp.status === 409 && code === "JOB_MISMATCH") {
        clearPendingCancelFocus();
        setOtherServerBusy(false);
        setOtherServerBusyNotice(null);
        setBusyConflictRef(null);
        setPollConnectionLost(false);
        setRequestError(null);
        if (returnedJob && returnedJob.deviceId === targetDeviceId) {
          setJob(returnedJob);
          setNowMs(Date.now());
        } else {
          void fetchLatestForDevice(targetDeviceId, seq, { preserveErrorOnEmpty: true });
        }
        setCancelError(
          describeCancelFailure({
            code: "JOB_MISMATCH",
            error: errText,
            status: resp.status,
          }),
        );
        setPollRestartTick((t) => t + 1);
        return;
      }

      if (
        resp.status === 409 &&
        code === "NO_ACTIVE_DEPLOY" &&
        returnedJob &&
        returnedJob.deviceId === targetDeviceId &&
        returnedJob.jobId === requestedJobId &&
        !isActiveDeployPhase(returnedJob.phase) &&
        !returnedJob.busy
      ) {
        // Truthfully, this exact job already reached a terminal state before cancel arrived.
        armPostCancelFocus(returnedJob);
        setBusyConflictRef(null);
        setCancelError(null);
        setPollConnectionLost(false);
        setOtherServerBusy(false);
        setOtherServerBusyNotice(null);
        setJob(returnedJob);
        setRequestError(null);
        setNowMs(Date.now());
        return;
      }

      clearPendingCancelFocus();
      setCancelError(
        describeCancelFailure({
          code,
          error: errText,
          status: resp.status,
          otherServer: isPeer,
        }),
      );
      setPollRestartTick((t) => t + 1);
    } catch {
      if (!mountedRef.current || ctl.signal.aborted) return;
      clearPendingCancelFocus();
      setCancelError(describeCancelFailure({ code: "HOST_ERROR", error: "Cancel request failed." }));
      setPollRestartTick((t) => t + 1);
    } finally {
      cleanupFocusListeners();
      if (actionAbortRef.current === ctl) {
        actionAbortRef.current = null;
        cancellingRef.current = false;
        if (mountedRef.current) setCancelling(false);
      }
    }
  };

  const handleCopyMissing = async (items: string[]) => {
    const ok = await copyPlainText(items.join("\n"));
    if (!mountedRef.current) return;
    setCopyState(ok ? "copied" : "failed");
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      if (mountedRef.current) setCopyState("idle");
    }, 2000);
  };

  const failureView: DeployErrorView | null = useMemo(() => {
    if (requestError) return requestError;
    if (!otherServerBusy && job && (job.phase === "failed" || job.phase === "cancelled")) {
      return describeDeployFailure({ code: job.code, error: job.error });
    }
    return null;
  }, [requestError, otherServerBusy, job]);

  // Move focus into the card after Cancel succeeds so it does not drop to document.body.
  // Never steals focus if the person moved it elsewhere, and uses preventScroll so the card is not jumped.
  useEffect(() => {
    const targetDeviceId = pendingCancelFocusRef.current;
    if (!targetDeviceId || jobIsActive || otherServerBusy || isStarting) return;
    if (targetDeviceId !== deviceIdRef.current) {
      clearPendingCancelFocus();
      return;
    }
    const restore = cancelRestoreFocusRef.current;
    pendingCancelFocusRef.current = null;
    cancelRestoreFocusRef.current = null;
    if (restore && !restore.active) {
      setQuietAnnouncementKey(null);
      return;
    }
    const active = document.activeElement;
    if (active && active !== document.body && active !== document.documentElement && active.isConnected) {
      setQuietAnnouncementKey(null);
      return;
    }
    const fallbackInput = branchInputRef.current && !branchInputRef.current.disabled ? branchInputRef.current : null;
    const focusTarget = errorTitleRef.current ?? fallbackInput;
    focusTarget?.focus({ preventScroll: true });
    if (!errorTitleRef.current || document.activeElement !== errorTitleRef.current) {
      setQuietAnnouncementKey(null);
    }
  }, [job?.jobId, job?.phase, requestError, otherServerBusy, jobIsActive, isStarting, deviceId, clearPendingCancelFocus]);

  const liveResultKey = deployLiveResultKey(job, requestError, otherServerBusy, isStarting);
  const announcement = useMemo(
    () =>
      otherServerBusy
        ? job?.ref
          ? `Another VibeSquad server is using this phone for ${job.ref}. Cancel it from that server if needed.`
          : "Another VibeSquad server is using this phone right now."
        : isStarting && pendingRef
          ? `${describeDeployPhase("queued")} (${pendingRef})`
          : liveResultKey !== null && quietAnnouncementKey === liveResultKey
            ? ""
            : buildDeployStatusAnnouncement(job, requestError ?? (jobIsActive ? cancelError : null)),
    [otherServerBusy, job, jobIsActive, isStarting, pendingRef, requestError, cancelError, liveResultKey, quietAnnouncementKey],
  );

  const isBusyOtherBranch = Boolean(busyConflictRef && job && jobIsActive && job.ref !== busyConflictRef);
  const topSummary = useMemo(
    () =>
      isStarting && pendingRef
        ? { text: `Preparing ${pendingRef}…`, actionLabel: "Show progress", tone: "active" as const }
        : buildDeployTopSummary({ job, requestError, isBusyOtherBranch, isOtherServerBusy: otherServerBusy }),
    [isStarting, pendingRef, job, requestError, isBusyOtherBranch, otherServerBusy],
  );

  useEffect(() => {
    onStatusSummaryChange?.(topSummary);
  }, [onStatusSummaryChange, topSummary]);

  useEffect(() => {
    return () => {
      onStatusSummaryChange?.(null);
    };
  }, [onStatusSummaryChange]);
  const shortCommit = job ? formatShortCommit(job.sha) : null;
  const elapsed = job
    ? formatElapsedMs(job.startedAt, nowMs, job.finishedAt)
    : isStarting && pendingStartedAt
      ? formatElapsedMs(pendingStartedAt, nowMs)
      : null;
  const steps =
    job && jobIsActive
      ? buildDeploySteps(job.phase, job.reusedApk)
      : isStarting
        ? buildDeploySteps("queued", false)
        : null;
  const deployState = requestError
    ? "error"
    : otherServerBusy
      ? "busy-other-server"
      : job
        ? job.phase
        : isStarting
          ? "queued"
          : "idle";
  const formDisabled = !isValidDeviceId(deviceId) || submitting || jobIsActive || otherServerBusy;
  const showProgress = otherServerBusy || (job !== null && jobIsActive) || isStarting;
  const cancelDisabledReason = !otherServerBusy && !job && !cancelling ? CANCEL_STARTING_REASON : undefined;
  const errorNextId = failureView?.nextStep?.trim() ? ERROR_NEXT_ID : undefined;

  return (
    <section
      ref={cardRef}
      className="pp-card"
      data-testid="phone-deploy-card"
      data-deploy-state={deployState}
      data-deploy-busy-other={isBusyOtherBranch ? "1" : undefined}
      data-deploy-other-server={otherServerBusy ? "1" : undefined}
      aria-label="Try a branch"
    >
      <header className="pp-card-head">
        <span>Try a branch</span>
        {(jobIsActive || otherServerBusy || isStarting) && elapsed && (
          <span className="pp-meta" data-testid="phone-deploy-elapsed">
            {elapsed}
          </span>
        )}
      </header>

      <div className="pp-card-body">
        <p className="pp-deploy-desc" data-testid="phone-deploy-desc">
          Builds this branch from the <strong>{repoName}</strong> repo, replaces the {appName} Android app on this phone, and opens it. This can take several minutes.
        </p>

        <form className="pp-deploy-form" onSubmit={(e) => void handleStart(e)}>
          <label className="pp-sr-only" htmlFor="pp-deploy-branch">
            Branch name
          </label>
          <input
            ref={branchInputRef}
            id="pp-deploy-branch"
            type="text"
            className="pp-input"
            data-testid="phone-deploy-branch-input"
            list={suggestions.length > 0 ? "pp-deploy-branches" : undefined}
            placeholder="Branch (e.g. master)"
            autoComplete="off"
            spellCheck={false}
            disabled={formDisabled}
            value={branchDraft}
            onChange={(e) => setBranchDraft(e.target.value)}
          />
          {suggestions.length > 0 && (
            <datalist id="pp-deploy-branches" data-testid="phone-deploy-branch-list">
              {suggestions.map((s) => (
                <option key={s.ref} value={s.ref}>
                  {s.title}
                </option>
              ))}
            </datalist>
          )}
          <button
            type="submit"
            className="pp-btn pp-btn-primary"
            data-testid="phone-deploy-start-btn"
            disabled={formDisabled || branchDraft.trim().length === 0}
          >
            {submitting ? "Starting…" : "Build & open"}
          </button>
        </form>

        {suggestions.length > 0 && (
          <div className="pp-deploy-picks" data-testid="phone-deploy-suggestions" aria-label="Recent branches">
            <span className="pp-deploy-picks-label">Recent:</span>
            {suggestions.slice(0, 4).map((s) => (
              <button
                key={s.ref}
                type="button"
                className="pp-deploy-pick"
                data-testid="phone-deploy-suggestion-btn"
                title={s.title}
                disabled={formDisabled}
                onClick={() => setBranchDraft(s.ref)}
              >
                {s.ref}
              </button>
            ))}
          </div>
        )}

        {showProgress && (
          <div
            ref={progressRef}
            className={`pp-deploy-box${isBusyOtherBranch || otherServerBusy ? " pp-deploy-box-warn" : ""}`}
            data-testid="phone-deploy-progress"
          >
            {otherServerBusy ? (
              <p className="pp-deploy-busy-msg" data-testid="phone-deploy-busy-notice">
                {job?.code === "CANCELLED_INSTALL_IN_FLIGHT" ? (
                  "Another VibeSquad server is finishing an install on this phone. Wait for it to finish before starting a build here."
                ) : job?.ref ? (
                  <>
                    Another VibeSquad server is using this phone for <strong className="pp-deploy-branch-strong">{job.ref}</strong>. Wait for it to finish, or cancel it from that server.
                  </>
                ) : (
                  otherServerBusyNotice || "Another VibeSquad server is using this phone right now. Wait for it to finish before starting a build here."
                )}
              </p>
            ) : isBusyOtherBranch && job ? (
              <p className="pp-deploy-busy-msg" data-testid="phone-deploy-busy-notice">
                Another branch (<strong className="pp-deploy-branch-strong">{job.ref}</strong>) is already building. Yours hasn't started.
              </p>
            ) : null}
            <div className="pp-deploy-row">
              <strong className="pp-deploy-status" data-testid="phone-deploy-status">
                {otherServerBusy
                  ? job?.code === "CANCELLED_INSTALL_IN_FLIGHT"
                    ? "Another server is finishing an install…"
                    : job
                      ? describeDeployPhase(job.phase, {
                          reusedApk: job.reusedApk,
                          code: job.code,
                          otherBranch: true,
                        })
                      : "Another server is using this phone…"
                  : job
                    ? describeDeployPhase(job.phase, {
                        reusedApk: job.reusedApk,
                        code: job.code,
                        otherBranch: isBusyOtherBranch,
                      })
                    : isStarting
                      ? describeDeployPhase("queued")
                      : ""}
              </strong>
              {otherServerBusy ? (
                <button
                  type="button"
                  className="pp-btn pp-btn-sm pp-deploy-action-btn"
                  data-testid="phone-deploy-cancel-btn"
                  disabled
                  aria-disabled="true"
                >
                  Cancel on other server
                </button>
              ) : (
                <button
                  type="button"
                  className="pp-btn pp-btn-danger pp-btn-sm pp-deploy-action-btn"
                  data-testid="phone-deploy-cancel-btn"
                  disabled={cancelling || !job}
                  aria-disabled={cancelling || !job ? "true" : undefined}
                  aria-describedby={cancelDisabledReason ? CANCEL_REASON_ID : undefined}
                  style={
                    cancelling || !job
                      ? {
                          background: "transparent",
                          borderStyle: "dashed",
                          borderColor: "var(--pp-line)",
                          color: "var(--pp-tx3)",
                          boxShadow: "none",
                        }
                      : undefined
                  }
                  onClick={() => void handleCancel()}
                >
                  {cancelling ? "Cancelling…" : isBusyOtherBranch ? "Cancel that build" : "Cancel"}
                </button>
              )}
            </div>
            {(job?.ref || (isStarting ? pendingRef : null) || cancelDisabledReason) && (
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", justifyContent: "space-between", gap: "2px 8px", minWidth: 0 }}>
                <div
                  className="pp-deploy-branch-meta"
                  data-testid="phone-deploy-job-branch"
                  title={job?.ref || pendingRef || undefined}
                  style={{ minWidth: 0, maxWidth: "100%", flex: "1 0 auto" }}
                >
                  {job?.ref || pendingRef}
                </div>
                {cancelDisabledReason && (
                  <span
                    id={CANCEL_REASON_ID}
                    className="pp-hint"
                    data-testid="phone-deploy-cancel-reason"
                    style={{
                      flex: "0 0 auto",
                      maxWidth: "100%",
                      marginLeft: "auto",
                      fontSize: 11.5,
                      lineHeight: "16px",
                      color: "var(--pp-tx2)",
                      whiteSpace: "normal",
                    }}
                  >
                    {cancelDisabledReason}
                  </span>
                )}
              </div>
            )}
            {pollConnectionLost && (
              <p className="pp-deploy-conn-lost" role="status" data-testid="phone-deploy-conn-lost">
                Connection lost — retrying…
              </p>
            )}
            {cancelError && (
              <p className="pp-deploy-cancel-err" role="alert" data-testid="phone-deploy-cancel-error">
                <strong>{cancelError.title}.</strong> {cancelError.nextStep}
              </p>
            )}
            {steps && (
              <ol className="pp-deploy-steps" aria-label="Build progress">
                {steps.map((step) => (
                  <li
                    key={step.id}
                    className={`pp-deploy-step is-${step.state}`}
                    aria-current={step.state === "active" ? "step" : undefined}
                  >
                    {step.state === "done" && (
                      <>
                        <span className="pp-deploy-step-mark" aria-hidden="true">✓</span>
                        <span className="pp-sr-only">Done: </span>
                      </>
                    )}
                    {step.state === "active" && (
                      <>
                        <span className="pp-deploy-step-mark" aria-hidden="true">●</span>
                        <span className="pp-sr-only">Now: </span>
                      </>
                    )}
                    <span>{step.label}</span>
                  </li>
                ))}
              </ol>
            )}
          </div>
        )}

        {pollConnectionLost && !otherServerBusy && !(job && jobIsActive) && !requestError && (
          <p className="pp-deploy-conn-lost" role="status" data-testid="phone-deploy-conn-lost">
            Connection lost — retrying…
          </p>
        )}

        {job && job.phase === "done" && !requestError && !otherServerBusy && (
          <div ref={doneRef} className="pp-deploy-box pp-deploy-box-ok" data-testid="phone-deploy-done">
            <div className="pp-deploy-row">
              <strong className="pp-deploy-status" data-testid="phone-deploy-status">
                {describeDeployPhase("done")}
              </strong>
              {elapsed && (
                <span className="pp-meta" data-testid="phone-deploy-elapsed">
                  {elapsed}
                </span>
              )}
            </div>
            <div className="pp-facts">
              <div className="pp-tile pp-tile-wide">
                <i>Branch</i>
                <b data-testid="phone-deploy-result-branch">{job.ref}</b>
              </div>
              {shortCommit && (
                <div className="pp-tile">
                  <i>Commit</i>
                  <b data-testid="phone-deploy-result-commit">{shortCommit}</b>
                </div>
              )}
              <div className="pp-tile">
                <i>Build</i>
                <b data-testid="phone-deploy-result-source">{formatBuildSource(job.reusedApk)}</b>
              </div>
            </div>
          </div>
        )}

        {failureView && (
          <div
            ref={errorRef}
            className={`pp-deploy-box ${failureView.tone === "warn" ? "pp-deploy-box-warn" : "pp-deploy-box-err"}`}
            data-testid="phone-deploy-error"
          >
            <h2
              ref={errorTitleRef}
              tabIndex={-1}
              className="pp-deploy-status"
              style={{ margin: 0 }}
              data-testid="phone-deploy-error-title"
              aria-describedby={errorNextId}
            >
              {failureView.title}
            </h2>
            <p
              id={errorNextId}
              className="pp-deploy-msg"
              data-testid="phone-deploy-error-next"
            >
              {failureView.nextStep}
            </p>
            {failureView.missingItems.length > 0 && (
              <>
                <ul className="pp-deploy-missing" data-testid="phone-deploy-missing-list">
                  {failureView.missingItems.map((item) => (
                    <li key={item}>{item}</li>
                  ))}
                </ul>
                <div className="pp-deploy-actions-row">
                  <button
                    type="button"
                    className="pp-btn pp-btn-sm pp-deploy-action-btn"
                    data-testid="phone-deploy-copy-missing-btn"
                    onClick={() => void handleCopyMissing(failureView.missingItems)}
                  >
                    {copyState === "copied"
                      ? "Copied"
                      : copyState === "failed"
                        ? "Could not copy"
                        : "Copy list"}
                  </button>
                </div>
              </>
            )}
            {failureView.details && (
              <div className="pp-deploy-details-wrap">
                <button
                  type="button"
                  className="pp-btn pp-btn-sm pp-deploy-action-btn"
                  data-testid="phone-deploy-details-btn"
                  aria-expanded={showDetails}
                  onClick={() => setShowDetails((v) => !v)}
                >
                  {showDetails ? "Hide details" : "Details"}
                </button>
                {showDetails && (
                  <pre className="pp-deploy-details" data-testid="phone-deploy-details">
                    {failureView.details}
                  </pre>
                )}
              </div>
            )}
          </div>
        )}

        <div
          className="pp-sr-only"
          role="status"
          aria-live="polite"
          aria-atomic="true"
          data-testid="phone-deploy-live"
        >
          {announcement}
        </div>
      </div>
    </section>
  );
}

export default PhoneDeployCard;
