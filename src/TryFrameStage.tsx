import { useCallback, useEffect, useMemo, useRef, useState, type ReactEventHandler, type RefObject } from "react";
import { isRelaySessionActive } from "./relayFetchShim";
import {
  extractTryFrameBasePath,
  formatRelayMegabytes,
  formatRelayProgress,
  isLoopbackHref,
  isRelayConnectionError,
  isTryFrameEntryValid,
  nextTryFrameCacheState,
  probeTryBuildSize,
  probeTrySandboxAvailable,
  resolveTryFrameLink,
  shouldFetchTryFrame,
  TRY_RELAY_LARGE_BUILD_BYTES,
  TRY_RELAY_UNAVAILABLE_MESSAGE,
  type TryBuild,
  type TryFrameCacheEntry,
} from "./shellV2TryMonitorLogic";
import { createTryRelayBridge, type TryRelayAssetFetcher, type TryRelayBridge } from "./tryRelayBridge";
import { createTryRelayFetch, createTryRelayRequestQueue, DEFAULT_MAX_RELAY_REQUESTS } from "./tryRelayFetch";
import { createIndexedDbTrySaveStore, createTrySaveHandler } from "./trySaveVault";
import "./tryFrameStage.css";

/** Fixed opaque-origin iframe sandbox for all Try builds (never add allow-same-origin). */
export const TRY_FRAME_SANDBOX = "allow-scripts allow-forms allow-pointer-lock";
const TRY_SANDBOX_URL = "/try-sandbox";
const MAX_TIMER_MS = 0x7fffffff;
const PLAY_SETTLE_MS = 250;
const PLAY_IDLE_FALLBACK_MS = 650;

// Per-window save gate for relay sandbox iframes: immediately blocks save reads/writes on teardown,
// build switch, or self-navigation/reload, and requires a per-mount saveToken on relay writes so
// trailing messages from an unloading build can never land in the next build's save slot.
const relayManagedWindows = new WeakSet<object>();
const relaySaveAllowed = new WeakMap<object, boolean>();

function isRelaySaveWindow(source: unknown): boolean {
  return Boolean(source && typeof source === "object" && relayManagedWindows.has(source));
}

function isRelaySaveWindowAllowed(source: unknown): boolean {
  if (!source || typeof source !== "object") return true;
  if (!relayManagedWindows.has(source)) return true;
  return relaySaveAllowed.get(source) === true;
}

function setRelaySaveWindowState(win: Window | null | undefined, allowed: boolean): void {
  if (!win || typeof win !== "object") return;
  relayManagedWindows.add(win);
  relaySaveAllowed.set(win, allowed);
}

/** Resolves a VibeSquad-served try-frame URL for loopback previews so Try works on every device (remote PC, desktop app, phone). */
export function useTryFrameHref(
  projectId: string,
  build: TryBuild | null | undefined,
  enabled = true,
  refreshKey = 0,
): { href: string | null; pending: boolean; relay: boolean; expiresAt: number | null; retry: () => void } {
  const versionId = build?.versionId ?? "";
  const rawHref = build?.href ?? "";
  const relay = Boolean(enabled && build && isLoopbackHref(rawHref) && isRelaySessionActive());
  const needsFrame = Boolean(enabled && build && isLoopbackHref(rawHref));
  const [resolved, setResolved] = useState<TryFrameCacheEntry | null>(null);
  const [admitted, setAdmitted] = useState<{ attemptKey: string; href: string } | null>(null);
  const [failed, setFailed] = useState<{ attemptKey: string } | null>(null);
  const [retryCount, setRetryCount] = useState(0);
  const key = `${projectId}:${versionId}:${rawHref}`;
  const attemptKey = `${key}:${refreshKey}:${retryCount}`;

  const retry = useCallback(() => {
    setFailed(null);
    setResolved(current => (current?.key === key ? null : current));
    setAdmitted(null);
    setRetryCount(count => count + 1);
  }, [key]);

  useEffect(() => {
    if (!needsFrame) {
      setFailed(null);
      setAdmitted(null);
      return;
    }
    if (!shouldFetchTryFrame(resolved, failed?.attemptKey, key, attemptKey, Date.now())) {
      if (resolved?.key === key && failed?.attemptKey !== attemptKey) {
        setAdmitted(current =>
          current?.attemptKey === attemptKey && current.href === resolved.href
            ? current
            : { attemptKey, href: resolved.href },
        );
      }
      return;
    }
    const abort = new AbortController();
    void resolveTryFrameLink(projectId, { versionId, label: "", href: rawHref }, window.location.hostname, abort.signal, { relay }).then(result => {
      if (abort.signal.aborted) return;
      const next = nextTryFrameCacheState(key, attemptKey, result, Date.now());
      if (next.resolved) {
        setResolved(next.resolved);
        setAdmitted({ attemptKey, href: next.resolved.href });
        setFailed(null);
      } else {
        setResolved(current => (current?.key === key ? null : current));
        setAdmitted(current => (current?.attemptKey === attemptKey ? null : current));
        setFailed(next.failedAttemptKey ? { attemptKey: next.failedAttemptKey } : null);
      }
    });
    return () => abort.abort();
  }, [needsFrame, relay, projectId, versionId, rawHref, key, attemptKey, resolved, failed?.attemptKey]);

  const activeExpiresAt = resolved?.key === key ? resolved.expiresAt : null;
  if (!enabled || !build) return { href: null, pending: false, relay: false, expiresAt: null, retry };
  if (!needsFrame) return { href: rawHref, pending: false, relay: false, expiresAt: null, retry };
  if (admitted?.attemptKey === attemptKey) return { href: admitted.href, pending: false, relay, expiresAt: activeExpiresAt, retry };
  if (isTryFrameEntryValid(resolved, key)) return { href: resolved.href, pending: false, relay, expiresAt: resolved.expiresAt, retry };
  if (failed?.attemptKey === attemptKey) return { href: null, pending: false, relay, expiresAt: null, retry };
  return { href: null, pending: true, relay, expiresAt: null, retry };
}

/** Wires the parent-mediated per-project save vault (`vsTrySave: 1`) for one Try stage. */
export function useTrySaveVault({
  projectId,
  getMainWindow,
  getCompareWindow,
  onMessage,
}: {
  projectId: string | null | undefined;
  getMainWindow: () => Window | null | undefined;
  getCompareWindow?: () => Window | null | undefined;
  onMessage?: (event: MessageEvent) => void;
}) {
  const saveStore = useMemo(() => createIndexedDbTrySaveStore(), []);
  const normalizedProject = projectId ?? "";
  const saveHandler = useMemo(() => (
    normalizedProject
      ? createTrySaveHandler({
          projectId: normalizedProject,
          store: saveStore,
          getMainWindow,
          getCompareWindow,
          isSaveAllowed: isRelaySaveWindowAllowed,
          requireSaveToken: isRelaySaveWindow,
        })
      : null
  ), [normalizedProject, saveStore, getMainWindow, getCompareWindow]);

  useEffect(() => {
    const listen = (event: MessageEvent) => {
      if (event.data?.vsTrySave === 1) {
        if (saveHandler) void saveHandler.handleMessage(event);
        return;
      }
      onMessage?.(event);
    };
    window.addEventListener("message", listen);
    return () => window.removeEventListener("message", listen);
  }, [saveHandler, onMessage]);

  const resetProjectSave = useCallback(async () => {
    if (!normalizedProject || !saveHandler) return;
    await saveStore.delete(normalizedProject.toLowerCase());
    saveHandler.resetRateLimit();
  }, [normalizedProject, saveHandler, saveStore]);

  return { resetProjectSave };
}

type RelayPhase =
  | "checking"
  | "confirm-size"
  | "loading"
  | "playing"
  | "reloaded"
  | "cancelled"
  | "lost"
  | "expired"
  | "unavailable";

function RelayTrySandboxedFrame({
  frameRef,
  basePath,
  title,
  inert,
  expiresAt,
  onLoad,
  onRetry,
}: {
  frameRef?: RefObject<HTMLIFrameElement | null>;
  basePath: string;
  title: string;
  inert?: boolean;
  expiresAt?: number | null;
  onLoad?: ReactEventHandler<HTMLIFrameElement>;
  onRetry?: () => void;
}) {
  const localFrameRef = useRef<HTMLIFrameElement | null>(null);
  const bridgeRef = useRef<TryRelayBridge | null>(null);
  const bridgeWindowRef = useRef<Window | null>(null);
  const bridgeMountKeyRef = useRef<string | null>(null);
  const ignoringTeardownLoadRef = useRef(false);
  const abortRef = useRef<AbortController | null>(null);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const confirmedRef = useRef(false);
  const probedTotalRef = useRef<number | null>(null);
  const runIdRef = useRef(0);

  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<RelayPhase>("checking");
  const [sizeBytes, setSizeBytes] = useState<number | null>(null);
  const [loadedBytes, setLoadedBytes] = useState(0);
  const [totalBytes, setTotalBytes] = useState<number | null>(null);
  const mountKey = `${basePath}:${attempt}`;

  const setFrameNode = useCallback((node: HTMLIFrameElement | null) => {
    localFrameRef.current = node;
    if (frameRef) frameRef.current = node;
  }, [frameRef]);

  const clearTimers = useCallback(() => {
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    if (idleTimerRef.current !== null) {
      clearTimeout(idleTimerRef.current);
      idleTimerRef.current = null;
    }
  }, []);

  const teardownBridge = useCallback((blankFrame = true) => {
    clearTimers();
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    if (bridgeWindowRef.current) {
      setRelaySaveWindowState(bridgeWindowRef.current, false);
      bridgeWindowRef.current = null;
    }
    if (localFrameRef.current?.contentWindow) {
      setRelaySaveWindowState(localFrameRef.current.contentWindow, false);
    }
    if (bridgeRef.current) {
      bridgeRef.current.destroy();
      bridgeRef.current = null;
    }
    if (blankFrame && localFrameRef.current) {
      ignoringTeardownLoadRef.current = true;
      try {
        localFrameRef.current.src = "about:blank";
      } catch {
        // Ignore detached frame.
      }
    }
  }, [clearTimers]);

  // Reset confirmation and bridge mount tracking when the build token changes.
  useEffect(() => {
    confirmedRef.current = false;
    probedTotalRef.current = null;
    bridgeMountKeyRef.current = null;
    ignoringTeardownLoadRef.current = false;
    setSizeBytes(null);
    setLoadedBytes(0);
    setTotalBytes(null);
    setPhase("checking");
    setAttempt(0);
  }, [basePath]);

  // Preflight check: verify /try-sandbox is deployed (404/503 -> unavailable message) and probe build size.
  useEffect(() => {
    if (phase !== "checking") return;
    const runId = ++runIdRef.current;
    const abort = new AbortController();
    abortRef.current = abort;

    void (async () => {
      const sandbox = await probeTrySandboxAvailable(abort.signal);
      if (abort.signal.aborted || runId !== runIdRef.current) return;
      if (sandbox === "unavailable") {
        setPhase("unavailable");
        return;
      }
      if (sandbox === "error") {
        setPhase("lost");
        return;
      }

      const probed = await probeTryBuildSize(basePath, abort.signal);
      if (abort.signal.aborted || runId !== runIdRef.current) return;
      if (probed.status !== "ok") {
        setPhase(probed.status === "expired" ? "expired" : "lost");
        return;
      }

      probedTotalRef.current = probed.totalBytes;
      setSizeBytes(probed.totalBytes);
      setTotalBytes(probed.totalBytes);
      if (!confirmedRef.current && probed.totalBytes !== null && probed.totalBytes > TRY_RELAY_LARGE_BUILD_BYTES) {
        setPhase("confirm-size");
        return;
      }
      setPhase("loading");
    })();

    return () => {
      if (abortRef.current === abort) abortRef.current = null;
      abort.abort();
    };
  }, [basePath, phase, attempt]);

  // Expiry timer: tear down the bridge immediately when the minted try-frame token expires.
  useEffect(() => {
    if (expiresAt === null || expiresAt === undefined) return;
    if (phase !== "loading" && phase !== "playing" && phase !== "confirm-size") return;
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) {
      teardownBridge(true);
      setPhase("expired");
      return;
    }
    const timer = setTimeout(() => {
      teardownBridge(true);
      setPhase("expired");
    }, Math.min(remaining, MAX_TIMER_MS));
    return () => clearTimeout(timer);
  }, [expiresAt, phase, teardownBridge]);

  // Unmount / basePath change teardown.
  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      teardownBridge(true);
    };
  }, [basePath, teardownBridge]);

  const handleFrameLoad: ReactEventHandler<HTMLIFrameElement> = useCallback((event) => {
    const iframe = event.currentTarget;
    // Ignore our own about:blank teardown navigations.
    if (ignoringTeardownLoadRef.current) return;
    if (phase !== "loading" && phase !== "playing") return;
    if (!iframe.contentWindow) return;

    // One bridge per mount: any later load on this same frame means the build navigated or reloaded itself.
    if (bridgeMountKeyRef.current === mountKey) {
      runIdRef.current += 1;
      teardownBridge(true);
      setPhase("reloaded");
      return;
    }

    teardownBridge(false);
    ignoringTeardownLoadRef.current = false;
    bridgeMountKeyRef.current = mountKey;
    bridgeWindowRef.current = iframe.contentWindow;
    setRelaySaveWindowState(iframe.contentWindow, true);

    const runId = ++runIdRef.current;
    const abort = new AbortController();
    abortRef.current = abort;
    let sawBytes = false;
    let knownTotalFromStreams = 0;

    // Share one fair 6-request budget across all streams and Range slices for this build.
    const requestQueue = createTryRelayRequestQueue(DEFAULT_MAX_RELAY_REQUESTS);
    const rawFetcher = createTryRelayFetch({ fetch: window.fetch.bind(window), basePath, requestQueue });
    const wrappedFetcher: TryRelayAssetFetcher = async (path, opts) => {
      if (abort.signal.aborted || runId !== runIdRef.current) {
        throw new DOMException("Aborted", "AbortError");
      }
      const linked = new AbortController();
      const onParentAbort = () => linked.abort(abort.signal.reason);
      const onChildAbort = () => linked.abort(opts?.signal?.reason);
      abort.signal.addEventListener("abort", onParentAbort, { once: true });
      opts?.signal?.addEventListener("abort", onChildAbort, { once: true });
      try {
        const res = await rawFetcher(path, { ...opts, signal: linked.signal });
        const clHeader = res.headers["content-length"];
        const cl = clHeader && /^\d+$/.test(clHeader) ? Number(clHeader) : 0;
        const crHeader = res.headers["content-range"];
        const crMatch = crHeader ? /^bytes\s+\d+-\d+\/(\d+)$/i.exec(crHeader.trim()) : null;
        const crTotal = crMatch ? Number(crMatch[1]) : 0;
        const assetSize = !opts?.range ? cl : crTotal;
        if (assetSize > 0) {
          if (!opts?.range) knownTotalFromStreams += assetSize;
          if (!confirmedRef.current && Math.max(assetSize, knownTotalFromStreams) > TRY_RELAY_LARGE_BUILD_BYTES) {
            const discovered = Math.max(assetSize, knownTotalFromStreams, probedTotalRef.current ?? 0);
            void res.body?.cancel().catch(() => {});
            teardownBridge(true);
            probedTotalRef.current = discovered;
            setSizeBytes(discovered);
            setTotalBytes(discovered);
            setPhase("confirm-size");
            throw new DOMException("Waiting for size confirmation", "AbortError");
          }
        }
        const isRootDoc = path === "" || path === "index.html";
        if (res.status === 401 || res.status === 403 || (isRootDoc && res.status === 404)) {
          teardownBridge(true);
          setPhase("expired");
        } else if (isRootDoc && res.status >= 502 && res.status <= 504) {
          teardownBridge(true);
          setPhase("lost");
        }
        return res;
      } catch (err) {
        if (!abort.signal.aborted && runId === runIdRef.current && isRelayConnectionError(err)) {
          teardownBridge(true);
          setPhase("lost");
        }
        throw err;
      } finally {
        abort.signal.removeEventListener("abort", onParentAbort);
        opts?.signal?.removeEventListener("abort", onChildAbort);
      }
    };

    const bridge = createTryRelayBridge({
      targetWindow: iframe.contentWindow,
      fetcher: wrappedFetcher,
      requestQueue,
      onProgress: (progress) => {
        if (abort.signal.aborted || runId !== runIdRef.current) return;
        const nextTotal = Math.max(progress.totalBytes ?? 0, probedTotalRef.current ?? 0) || null;
        if (progress.loadedBytes > 0) sawBytes = true;
        setLoadedBytes(progress.loadedBytes);
        setTotalBytes(nextTotal);

        if (settleTimerRef.current !== null) {
          clearTimeout(settleTimerRef.current);
          settleTimerRef.current = null;
        }
        if (idleTimerRef.current !== null) {
          clearTimeout(idleTimerRef.current);
          idleTimerRef.current = null;
        }

        // Godot loads its two small AudioWorklet scripts asynchronously right around VSDEMO_READY
        // (openStreams is briefly 2 until they finish). Keep the 99% / 650 ms settle fallback so the
        // loading overlay clears promptly once the main bundle is ready.
        const nearlyDone = nextTotal !== null && nextTotal > 0 && progress.loadedBytes >= nextTotal * 0.99;
        if (sawBytes && progress.activeRequests === 0 && (progress.openStreams === 0 || nearlyDone)) {
          settleTimerRef.current = setTimeout(() => {
            if (abort.signal.aborted || runId !== runIdRef.current) return;
            setPhase(current => (current === "loading" ? "playing" : current));
          }, PLAY_SETTLE_MS);
        } else if (sawBytes && progress.activeRequests === 0) {
          idleTimerRef.current = setTimeout(() => {
            if (abort.signal.aborted || runId !== runIdRef.current) return;
            setPhase(current => (current === "loading" ? "playing" : current));
          }, PLAY_IDLE_FALLBACK_MS);
        }
      },
    });
    bridgeRef.current = bridge;
    onLoad?.(event);
  }, [basePath, mountKey, onLoad, phase, teardownBridge]);

  const handleCancel = useCallback(() => {
    runIdRef.current += 1;
    confirmedRef.current = false;
    teardownBridge(true);
    setPhase("cancelled");
  }, [teardownBridge]);

  const handleConfirmDownload = useCallback(() => {
    ignoringTeardownLoadRef.current = false;
    confirmedRef.current = true;
    setLoadedBytes(0);
    setAttempt(count => count + 1);
    setPhase("loading");
  }, []);

  const handleRetry = useCallback(() => {
    runIdRef.current += 1;
    ignoringTeardownLoadRef.current = false;
    teardownBridge(true);
    setLoadedBytes(0);
    if (phase === "expired" && onRetry) {
      onRetry();
      return;
    }
    setAttempt(count => count + 1);
    setPhase("checking");
  }, [onRetry, phase, teardownBridge]);

  const handleReload = useCallback(() => {
    runIdRef.current += 1;
    ignoringTeardownLoadRef.current = false;
    teardownBridge(true);
    setLoadedBytes(0);
    setAttempt(count => count + 1);
    setPhase("loading");
  }, [teardownBridge]);

  const showIframe = phase === "loading" || phase === "playing";
  const pct = totalBytes && totalBytes > 0 ? Math.min(100, Math.max(0, Math.round((loadedBytes / totalBytes) * 100))) : null;
  const progressText = loadedBytes > 0
    ? formatRelayProgress(loadedBytes, totalBytes)
    : totalBytes
      ? `0 of ${formatRelayMegabytes(totalBytes)}`
      : "Starting…";

  return (
    <div className="vs-try-relay-wrap" data-relay-state={phase}>
      {showIframe && (
        <iframe
          key={mountKey}
          ref={setFrameNode}
          src={TRY_SANDBOX_URL}
          title={title}
          sandbox={TRY_FRAME_SANDBOX}
          referrerPolicy="no-referrer"
          inert={inert || phase === "loading"}
          onLoad={handleFrameLoad}
        />
      )}
      {phase === "checking" && (
        <div className="vs-try-relay-overlay" role="status">
          <div className="vs-try-relay-card">
            <p className="vs-try-relay-title">Opening build…</p>
            <p className="vs-try-relay-text">Checking the build over the relay.</p>
            <div className="vs-try-relay-actions">
              <button type="button" className="vs-try-relay-btn" onClick={handleCancel}>Cancel</button>
            </div>
          </div>
        </div>
      )}
      {phase === "confirm-size" && (
        <div className="vs-try-relay-overlay" role="dialog" aria-label="Large build download">
          <div className="vs-try-relay-card">
            <p className="vs-try-relay-title">
              {sizeBytes ? `This build is ${formatRelayMegabytes(sizeBytes)} to download` : "This is a large build download"}
            </p>
            <p className="vs-try-relay-text">
              If you are on mobile data, wait for Wi-Fi or continue now.
            </p>
            <div className="vs-try-relay-actions">
              <button type="button" className="vs-try-relay-btn vs-try-relay-btn-primary" onClick={handleConfirmDownload}>
                {sizeBytes ? `Download & play (${formatRelayMegabytes(sizeBytes)})` : "Download & play"}
              </button>
              <button type="button" className="vs-try-relay-btn" onClick={handleCancel}>Cancel</button>
            </div>
          </div>
        </div>
      )}
      {phase === "loading" && (
        <div className="vs-try-relay-overlay" role="status" aria-live="polite">
          <div className="vs-try-relay-card">
            <p className="vs-try-relay-title">Loading build…</p>
            <div className="vs-try-relay-progress" aria-hidden="true">
              <div
                className="vs-try-relay-progress-fill"
                data-indeterminate={pct === null || undefined}
                style={pct !== null ? { width: `${pct}%` } : undefined}
              />
            </div>
            <p className="vs-try-relay-bytes">{progressText}</p>
            <div className="vs-try-relay-actions">
              <button type="button" className="vs-try-relay-btn" onClick={handleCancel}>Cancel</button>
            </div>
          </div>
        </div>
      )}
      {phase === "reloaded" && (
        <div className="vs-try-relay-overlay" role="alert">
          <div className="vs-try-relay-card">
            <p className="vs-try-relay-title">Build reloaded itself</p>
            <p className="vs-try-relay-text">The connection and saves were stopped so it cannot reset its own sandbox. Reload to start fresh.</p>
            <div className="vs-try-relay-actions">
              <button type="button" className="vs-try-relay-btn vs-try-relay-btn-primary" onClick={handleReload}>Reload</button>
            </div>
          </div>
        </div>
      )}
      {phase === "cancelled" && (
        <div className="vs-try-relay-overlay" role="status">
          <div className="vs-try-relay-card">
            <p className="vs-try-relay-title">Download cancelled</p>
            <p className="vs-try-relay-text">Nothing else is being downloaded.</p>
            <div className="vs-try-relay-actions">
              <button type="button" className="vs-try-relay-btn vs-try-relay-btn-primary" onClick={handleRetry}>Try again</button>
            </div>
          </div>
        </div>
      )}
      {phase === "lost" && (
        <div className="vs-try-relay-overlay" role="alert">
          <div className="vs-try-relay-card">
            <p className="vs-try-relay-title">Relay connection lost</p>
            <p className="vs-try-relay-text">Could not reach your computer. Check your connection and try again.</p>
            <div className="vs-try-relay-actions">
              <button type="button" className="vs-try-relay-btn vs-try-relay-btn-primary" onClick={handleRetry}>Try again</button>
            </div>
          </div>
        </div>
      )}
      {phase === "expired" && (
        <div className="vs-try-relay-overlay" role="alert">
          <div className="vs-try-relay-card">
            <p className="vs-try-relay-title">This preview link expired</p>
            <p className="vs-try-relay-text">Try again to open a fresh copy of the build.</p>
            <div className="vs-try-relay-actions">
              <button type="button" className="vs-try-relay-btn vs-try-relay-btn-primary" onClick={handleRetry}>Try again</button>
            </div>
          </div>
        </div>
      )}
      {phase === "unavailable" && (
        <div className="vs-try-relay-overlay" role="status">
          <div className="vs-try-relay-card">
            <p className="vs-try-relay-text">{TRY_RELAY_UNAVAILABLE_MESSAGE}</p>
          </div>
        </div>
      )}
    </div>
  );
}

/** Shared sandboxed iframe used by both desktop and phone Try views. */
export function TrySandboxedFrame({
  frameRef,
  src,
  title,
  inert,
  expiresAt,
  onLoad,
  onRetry,
}: {
  frameRef?: RefObject<HTMLIFrameElement | null>;
  src: string;
  title: string;
  inert?: boolean;
  expiresAt?: number | null;
  onLoad?: ReactEventHandler<HTMLIFrameElement>;
  onRetry?: () => void;
}) {
  const relayBasePath = isRelaySessionActive() ? extractTryFrameBasePath(src) : null;
  if (relayBasePath) {
    return (
      <RelayTrySandboxedFrame
        frameRef={frameRef}
        basePath={relayBasePath}
        title={title}
        inert={inert}
        expiresAt={expiresAt}
        onLoad={onLoad}
        onRetry={onRetry}
      />
    );
  }
  return (
    <iframe
      ref={frameRef}
      src={src}
      title={title}
      sandbox={TRY_FRAME_SANDBOX}
      referrerPolicy="no-referrer"
      inert={inert}
      onLoad={onLoad}
    />
  );
}
