// "Try a branch" deploy card inside the Phone play station side panel (@and P5b, idea-2868).
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  buildDeployStatusAnnouncement,
  buildDeploySteps,
  DEPLOY_POLL_INTERVAL_MS,
  describeDeployFailure,
  describeDeployPhase,
  formatBuildSource,
  formatElapsedMs,
  formatShortCommit,
  isActiveDeployPhase,
  isValidProjectSlug,
  parseBranchSuggestions,
  parseDeployJob,
  parseDeployJobResponse,
  shouldAcceptDeployResponse,
  shouldPollDeploy,
  type BranchSuggestion,
  type DeployErrorView,
  type DeployJob,
} from "./phoneDeployLogic";
import { DEVICE_API_PREFIX, isValidDeviceId } from "./phonePaneLogic";

const HTTP_TIMEOUT_MS = 10_000;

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

export function PhoneDeployCard(props: { deviceId: string; project?: string }) {
  const { deviceId, project } = props;

  const [branchDraft, setBranchDraft] = useState<string>("");
  const [suggestions, setSuggestions] = useState<BranchSuggestion[]>([]);
  const [job, setJob] = useState<DeployJob | null>(null);
  const [requestError, setRequestError] = useState<DeployErrorView | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [cancelling, setCancelling] = useState<boolean>(false);
  const [showDetails, setShowDetails] = useState<boolean>(false);
  const [isVisible, setIsVisible] = useState<boolean>(() =>
    typeof document !== "undefined" ? !document.hidden : true,
  );
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const mountedRef = useRef<boolean>(true);
  const deviceIdRef = useRef<string>(deviceId);
  deviceIdRef.current = deviceId;
  const requestSeqRef = useRef<number>(0);
  const submittingRef = useRef<boolean>(false);
  const cancellingRef = useRef<boolean>(false);
  const pollAbortRef = useRef<AbortController | null>(null);
  const actionAbortRef = useRef<AbortController | null>(null);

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
      pollAbortRef.current?.abort();
      actionAbortRef.current?.abort();
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  // Optionally load recent branch suggestions from the existing Try builds endpoint.
  useEffect(() => {
    if (!isValidProjectSlug(project)) {
      setSuggestions([]);
      return;
    }
    const ctl = new AbortController();
    const slug = project.trim().toLowerCase();
    void (async () => {
      try {
        const resp = await fetchJson(`/__vibesquad/try-builds?${new URLSearchParams({ project: slug })}`, {
          method: "GET",
          signal: ctl.signal,
        });
        if (!mountedRef.current || ctl.signal.aborted || !resp.ok) return;
        setSuggestions(parseBranchSuggestions(resp.body));
      } catch {
        // Silently degrade to plain text field when suggestions are unavailable.
      }
    })();
    return () => ctl.abort();
  }, [project]);

  const fetchLatestForDevice = useCallback(async (targetDeviceId: string, seq: number) => {
    pollAbortRef.current?.abort();
    const ctl = new AbortController();
    pollAbortRef.current = ctl;
    try {
      const resp = await fetchJson(`${DEVICE_API_PREFIX}/${encodeURIComponent(targetDeviceId)}/deploy`, {
        method: "GET",
        signal: ctl.signal,
      });
      if (!mountedRef.current || ctl.signal.aborted) return;
      if (!resp.ok) return;
      const parsed = parseDeployJobResponse(resp.body);
      if (!parsed) return;
      if (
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
      setJob(parsed.job);
      if (parsed.job) {
        setRequestError(null);
        setNowMs(Date.now());
      }
    } catch {
      // Ignore transient initial load failures.
    } finally {
      if (pollAbortRef.current === ctl) pollAbortRef.current = null;
    }
  }, []);

  // On mount and device change: drop stale state, stop old polls, and pick up any running/latest job.
  useEffect(() => {
    const seq = ++requestSeqRef.current;
    pollAbortRef.current?.abort();
    actionAbortRef.current?.abort();
    submittingRef.current = false;
    cancellingRef.current = false;
    setSubmitting(false);
    setCancelling(false);
    setJob(null);
    setRequestError(null);
    setShowDetails(false);

    if (isValidDeviceId(deviceId)) {
      void fetchLatestForDevice(deviceId, seq);
    }
  }, [deviceId, fetchLatestForDevice]);

  const pollingActive = shouldPollDeploy({
    job,
    selectedDeviceId: deviceId,
    isVisible,
    isMounted: mountedRef.current,
  });

  // Poll GET /deploy/<jobId> only while a job is active and the pane is visible.
  useEffect(() => {
    if (!pollingActive || !job) return;
    const targetDeviceId = deviceId;
    const targetJobId = job.jobId;
    const seq = requestSeqRef.current;
    let timerId: number | null = null;
    let cancelled = false;

    const pollOnce = async () => {
      if (cancelled || !mountedRef.current) return;
      pollAbortRef.current?.abort();
      const ctl = new AbortController();
      pollAbortRef.current = ctl;
      try {
        const resp = await fetchJson(
          `${DEVICE_API_PREFIX}/${encodeURIComponent(targetDeviceId)}/deploy/${encodeURIComponent(targetJobId)}`,
          { method: "GET", signal: ctl.signal },
        );
        if (cancelled || !mountedRef.current || ctl.signal.aborted) return;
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
            setJob(parsed.job);
            setNowMs(Date.now());
            if (!isActiveDeployPhase(parsed.job.phase)) {
              return; // Terminal phase reached: stop polling.
            }
          }
        }
      } catch {
        // Keep polling on transient network blips while job is active.
      } finally {
        if (pollAbortRef.current === ctl) pollAbortRef.current = null;
      }
      if (!cancelled && mountedRef.current && deviceIdRef.current === targetDeviceId && requestSeqRef.current === seq) {
        timerId = window.setTimeout(() => void pollOnce(), DEPLOY_POLL_INTERVAL_MS);
      }
    };

    timerId = window.setTimeout(() => void pollOnce(), DEPLOY_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      if (timerId !== null) window.clearTimeout(timerId);
      pollAbortRef.current?.abort();
    };
  }, [pollingActive, job?.jobId, job?.phase, deviceId]);

  // Live elapsed timer only while active and visible.
  useEffect(() => {
    if (!pollingActive) return;
    setNowMs(Date.now());
    const id = window.setInterval(() => {
      if (mountedRef.current) setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [pollingActive]);

  const jobIsActive = job !== null && isActiveDeployPhase(job.phase);

  const handleStart = async (ev: FormEvent) => {
    ev.preventDefault();
    const ref = branchDraft.trim();
    if (!ref || !isValidDeviceId(deviceId) || submittingRef.current || jobIsActive) return;

    submittingRef.current = true;
    setSubmitting(true);
    setRequestError(null);
    setShowDetails(false);

    const targetDeviceId = deviceId;
    const seq = ++requestSeqRef.current;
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
          setJob(parsed.job);
          setRequestError(null);
          setNowMs(Date.now());
        }
        return;
      }

      const code = typeof resp.body?.code === "string" ? resp.body.code : undefined;
      if (resp.status === 409 && code === "DEPLOY_BUSY") {
        const busyJob = parseDeployJob(resp.body?.job);
        if (busyJob && busyJob.deviceId === targetDeviceId) {
          setJob(busyJob);
          setRequestError(null);
          setNowMs(Date.now());
        } else {
          void fetchLatestForDevice(targetDeviceId, seq);
        }
        return;
      }

      setJob(null);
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
        setJob(null);
        setRequestError(describeDeployFailure({ code: "HOST_ERROR", error: "Could not reach the VibeSquad server." }));
      }
    } finally {
      if (actionAbortRef.current === ctl) actionAbortRef.current = null;
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  };

  const handleCancel = async () => {
    if (!isValidDeviceId(deviceId) || !job || !isActiveDeployPhase(job.phase) || cancellingRef.current) return;
    cancellingRef.current = true;
    setCancelling(true);
    const targetDeviceId = deviceId;
    const seq = requestSeqRef.current;
    actionAbortRef.current?.abort();
    const ctl = new AbortController();
    actionAbortRef.current = ctl;

    try {
      const resp = await fetchJson(`${DEVICE_API_PREFIX}/${encodeURIComponent(targetDeviceId)}/deploy/cancel`, {
        method: "POST",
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
      if (resp.ok || (resp.status === 409 && code === "NO_ACTIVE_DEPLOY")) {
        const returnedJob = parseDeployJob(resp.body?.job);
        if (returnedJob && returnedJob.deviceId === targetDeviceId) {
          setJob(returnedJob);
          setRequestError(null);
          setNowMs(Date.now());
        } else {
          void fetchLatestForDevice(targetDeviceId, seq);
        }
        return;
      }

      setRequestError(
        describeDeployFailure({
          code,
          error: typeof resp.body?.error === "string" ? resp.body.error : null,
          status: resp.status,
        }),
      );
    } catch {
      if (!mountedRef.current || ctl.signal.aborted) return;
      setRequestError(describeDeployFailure({ code: "HOST_ERROR", error: "Cancel request failed." }));
    } finally {
      if (actionAbortRef.current === ctl) actionAbortRef.current = null;
      cancellingRef.current = false;
      if (mountedRef.current) setCancelling(false);
    }
  };

  const failureView: DeployErrorView | null = useMemo(() => {
    if (requestError) return requestError;
    if (job && (job.phase === "failed" || job.phase === "cancelled")) {
      return describeDeployFailure({ code: job.code, error: job.error });
    }
    return null;
  }, [requestError, job]);

  const announcement = useMemo(
    () => buildDeployStatusAnnouncement(job, requestError),
    [job, requestError],
  );

  const shortCommit = job ? formatShortCommit(job.sha) : null;
  const elapsed = job ? formatElapsedMs(job.startedAt, nowMs, job.finishedAt) : null;
  const steps = job && jobIsActive ? buildDeploySteps(job.phase, job.reusedApk) : null;
  const deployState = requestError
    ? "error"
    : job
      ? job.phase
      : "idle";

  return (
    <section
      className="pp-card"
      data-testid="phone-deploy-card"
      data-deploy-state={deployState}
      aria-label="Try a branch"
    >
      <header className="pp-card-head">
        <span>Try a branch</span>
        {jobIsActive && elapsed && (
          <span className="pp-meta" data-testid="phone-deploy-elapsed">
            {elapsed}
          </span>
        )}
      </header>

      <div className="pp-card-body">
        <form className="pp-deploy-form" onSubmit={(e) => void handleStart(e)}>
          <label className="pp-sr-only" htmlFor="pp-deploy-branch">
            Branch name
          </label>
          <input
            id="pp-deploy-branch"
            type="text"
            className="pp-input"
            data-testid="phone-deploy-branch-input"
            list={suggestions.length > 0 ? "pp-deploy-branches" : undefined}
            placeholder="Branch (e.g. master)"
            autoComplete="off"
            spellCheck={false}
            disabled={!isValidDeviceId(deviceId) || submitting || jobIsActive}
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
            disabled={!isValidDeviceId(deviceId) || branchDraft.trim().length === 0 || submitting || jobIsActive}
          >
            {submitting ? "Starting…" : "Build & open"}
          </button>
        </form>

        {job && jobIsActive && (
          <div className="pp-deploy-box" data-testid="phone-deploy-progress">
            <div className="pp-deploy-row">
              <strong className="pp-deploy-status" data-testid="phone-deploy-status">
                {describeDeployPhase(job.phase, { reusedApk: job.reusedApk, code: job.code })}
              </strong>
              <button
                type="button"
                className="pp-btn pp-btn-danger pp-btn-sm"
                data-testid="phone-deploy-cancel-btn"
                disabled={cancelling}
                onClick={() => void handleCancel()}
              >
                {cancelling ? "Cancelling…" : "Cancel"}
              </button>
            </div>
            <div className="pp-deploy-branch-meta" data-testid="phone-deploy-job-branch">
              {job.ref}
            </div>
            {steps && (
              <ol className="pp-deploy-steps" aria-label="Build progress">
                {steps.map((step) => (
                  <li key={step.id} className={`pp-deploy-step is-${step.state}`}>
                    {step.label}
                  </li>
                ))}
              </ol>
            )}
          </div>
        )}

        {job && job.phase === "done" && !requestError && (
          <div className="pp-deploy-box pp-deploy-box-ok" data-testid="phone-deploy-done">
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
            className={`pp-deploy-box ${failureView.tone === "warn" ? "pp-deploy-box-warn" : "pp-deploy-box-err"}`}
            data-testid="phone-deploy-error"
          >
            <strong className="pp-deploy-status" data-testid="phone-deploy-error-title">
              {failureView.title}
            </strong>
            <p className="pp-deploy-msg" data-testid="phone-deploy-error-next">
              {failureView.nextStep}
            </p>
            {failureView.missingItems.length > 0 && (
              <ul className="pp-deploy-missing" data-testid="phone-deploy-missing-list">
                {failureView.missingItems.map((item) => (
                  <li key={item}>{item}</li>
                ))}
              </ul>
            )}
            {failureView.details && (
              <div className="pp-deploy-details-wrap">
                <button
                  type="button"
                  className="pp-btn pp-btn-sm"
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
