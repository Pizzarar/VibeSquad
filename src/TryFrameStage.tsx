import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactEventHandler, type RefObject } from "react";
import { hadRelaySession, isRelaySessionActive, isTryFrameUrl } from "./relayFetchShim";
import { isRemote } from "./remoteSession";
import {
  decideRelayPlayTransition,
  extractTryFrameBasePath,
  formatRelayMegabytes,
  formatRelayProgress,
  isLoopbackHref,
  isRelayConnectionHttpStatus,
  isRelayTransferFailure,
  isTryFrameEntryValid,
  nextTryFrameCacheState,
  probeTryBuildSize,
  probeTrySandboxAvailable,
  resolveTryFrameLink,
  shouldFetchTryFrame,
  TRY_RELAY_LARGE_BUILD_BYTES,
  TRY_RELAY_STALL_MS,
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

// Per-window save gate for Try sandbox iframes (both relay and direct): immediately blocks save
// reads/writes on teardown, build switch, pagehide/unload, duplicate load request, or
// self-navigation/reload. Relay windows additionally require a per-mount saveToken on writes.
interface SaveWindowState {
  allowed: boolean;
  epoch: number;
  loaded: boolean;
  onSelfReload: (() => void) | null;
}

const relayManagedWindows = new WeakSet<object>();
const managedSaveWindows = new WeakSet<object>();
const saveWindowStates = new WeakMap<object, SaveWindowState>();

function isRelaySaveWindow(source: unknown): boolean {
  return Boolean(source && typeof source === "object" && relayManagedWindows.has(source));
}

function isSaveWindowAllowed(source: unknown): boolean {
  if (!source || typeof source !== "object") return true;
  if (!managedSaveWindows.has(source)) return true;
  return saveWindowStates.get(source)?.allowed === true;
}

function getSaveWindowEpoch(source: unknown): number | null {
  if (!source || typeof source !== "object") return null;
  if (!managedSaveWindows.has(source)) return null;
  return saveWindowStates.get(source)?.epoch ?? null;
}

function authorizeSaveWindow(win: Window | null | undefined, { relay, onSelfReload }: { relay: boolean; onSelfReload?: () => void }): void {
  if (!win || typeof win !== "object") return;
  managedSaveWindows.add(win);
  if (relay) relayManagedWindows.add(win);
  const prev = saveWindowStates.get(win);
  saveWindowStates.set(win, {
    allowed: true,
    epoch: (prev?.epoch ?? 0) + 1,
    loaded: false,
    onSelfReload: onSelfReload ?? null,
  });
}

function authorizeRelaySaveWindow(win: Window | null | undefined, onSelfReload: () => void): void {
  authorizeSaveWindow(win, { relay: true, onSelfReload });
}

function revokeRelaySaveWindow(win: Window | null | undefined): void {
  if (!win || typeof win !== "object") return;
  managedSaveWindows.add(win);
  const prev = saveWindowStates.get(win);
  saveWindowStates.set(win, {
    allowed: false,
    epoch: (prev?.epoch ?? 0) + 1,
    loaded: prev?.loaded ?? false,
    onSelfReload: null,
  });
}

function revokeRelaySaveWindowAndNotify(source: unknown): void {
  if (!source || typeof source !== "object") return;
  if (!managedSaveWindows.has(source)) return;
  const prev = saveWindowStates.get(source);
  const notify = prev?.onSelfReload ?? null;
  saveWindowStates.set(source, {
    allowed: false,
    epoch: (prev?.epoch ?? 0) + 1,
    loaded: prev?.loaded ?? false,
    onSelfReload: null,
  });
  notify?.();
}

function claimSaveWindowLoad(source: unknown): boolean {
  if (!source || typeof source !== "object") return true;
  if (!managedSaveWindows.has(source)) return true;
  const state = saveWindowStates.get(source);
  if (!state || !state.allowed) return false;
  if (state.loaded) {
    // A second load request on the same mount means the document navigated or reloaded itself (or is hostile).
    revokeRelaySaveWindowAndNotify(source);
    return false;
  }
  state.loaded = true;
  return true;
}

/**
 * Fail-closed check for TrySandboxedFrame: never mount a direct try-frame iframe when on a relay
 * page origin (remote build or window that ran a relay session) or when the relay shim is active
 * without a valid minted relay base path.
 */
export function shouldFailClosedTryFrame({
  src,
  relayActive,
  isRemoteBuild,
  relaySessionSeen,
  pageHref,
}: {
  src: string;
  relayActive: boolean;
  isRemoteBuild: boolean;
  relaySessionSeen: boolean;
  pageHref?: string;
}): boolean {
  const isTryFramePath = Boolean(extractTryFrameBasePath(src)) || (pageHref ? isTryFrameUrl(src, pageHref) : false);
  if (!isTryFramePath) return false;
  if (relayActive) return !extractTryFrameBasePath(src);
  return isRemoteBuild || relaySessionSeen;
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
          isSaveAllowed: isSaveWindowAllowed,
          requireSaveToken: isRelaySaveWindow,
          claimLoadSlot: claimSaveWindowLoad,
          getSaveEpoch: getSaveWindowEpoch,
          onWindowUnload: revokeRelaySaveWindowAndNotify,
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
    // Block save reads/writes immediately during delete and keep writes blocked until the reset frame loads.
    const reset = saveHandler.beginReset();
    try {
      await saveStore.delete(normalizedProject.toLowerCase());
      reset.commit();
    } catch (err) {
      reset.rollback();
      throw err;
    }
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
  const teardownFrameRef = useRef<HTMLIFrameElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stallTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const confirmedRef = useRef(false);
  const probedTotalRef = useRef<number | null>(null);
  const lastLoadedBytesRef = useRef(0);
  const hasTransferErrorRef = useRef(false);
  const phaseRef = useRef<RelayPhase>("checking");
  const runIdRef = useRef(0);

  const [attempt, setAttempt] = useState(0);
  const [phase, setPhase] = useState<RelayPhase>("checking");
  const [sizeBytes, setSizeBytes] = useState<number | null>(null);
  const [loadedBytes, setLoadedBytes] = useState(0);
  const [totalBytes, setTotalBytes] = useState<number | null>(null);
  const [stalled, setStalled] = useState(false);
  const [connectionNotice, setConnectionNotice] = useState(false);
  const mountKey = `${basePath}:${attempt}`;

  const setPhaseNow = useCallback((next: RelayPhase) => {
    phaseRef.current = next;
    setPhase(next);
  }, []);

  const setFrameNode = useCallback((node: HTMLIFrameElement | null) => {
    localFrameRef.current = node;
    if (frameRef) frameRef.current = node;
    if (node?.contentWindow && bridgeWindowRef.current !== node.contentWindow) {
      revokeRelaySaveWindow(node.contentWindow);
    }
  }, [frameRef]);

  const clearStallTimer = useCallback(() => {
    if (stallTimerRef.current !== null) {
      clearTimeout(stallTimerRef.current);
      stallTimerRef.current = null;
    }
  }, []);

  const clearTimers = useCallback(() => {
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
    clearStallTimer();
  }, [clearStallTimer]);

  const scheduleStallTimer = useCallback(() => {
    clearStallTimer();
    if (phaseRef.current !== "loading") return;
    const expectedRun = runIdRef.current;
    stallTimerRef.current = setTimeout(() => {
      stallTimerRef.current = null;
      if (phaseRef.current !== "loading" || runIdRef.current !== expectedRun) return;
      setStalled(true);
    }, TRY_RELAY_STALL_MS);
  }, [clearStallTimer]);

  const teardownBridge = useCallback((blankFrame = true) => {
    clearTimers();
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    if (bridgeWindowRef.current) {
      revokeRelaySaveWindow(bridgeWindowRef.current);
      bridgeWindowRef.current = null;
    }
    if (localFrameRef.current?.contentWindow) {
      revokeRelaySaveWindow(localFrameRef.current.contentWindow);
    }
    if (bridgeRef.current) {
      bridgeRef.current.destroy();
      bridgeRef.current = null;
    }
    if (blankFrame && localFrameRef.current) {
      teardownFrameRef.current = localFrameRef.current;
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
    teardownFrameRef.current = null;
    lastLoadedBytesRef.current = 0;
    hasTransferErrorRef.current = false;
    setSizeBytes(null);
    setLoadedBytes(0);
    setTotalBytes(null);
    setStalled(false);
    setConnectionNotice(false);
    setPhaseNow("checking");
    setAttempt(0);
  }, [basePath, setPhaseNow]);

  // Keep the 20 s stall timer armed while loading (covers the initial "Starting…" state before onLoad too).
  useEffect(() => {
    if (phase !== "loading") {
      clearStallTimer();
      setStalled(false);
      return;
    }
    scheduleStallTimer();
    return () => clearStallTimer();
  }, [phase, attempt, clearStallTimer, scheduleStallTimer]);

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
        setPhaseNow("unavailable");
        return;
      }
      if (sandbox === "error") {
        setPhaseNow("lost");
        return;
      }

      const probed = await probeTryBuildSize(basePath, abort.signal);
      if (abort.signal.aborted || runId !== runIdRef.current) return;
      if (probed.status !== "ok") {
        setPhaseNow(probed.status === "expired" ? "expired" : "lost");
        return;
      }

      probedTotalRef.current = probed.totalBytes;
      setSizeBytes(probed.totalBytes);
      setTotalBytes(probed.totalBytes);
      if (!confirmedRef.current && probed.totalBytes !== null && probed.totalBytes > TRY_RELAY_LARGE_BUILD_BYTES) {
        setPhaseNow("confirm-size");
        return;
      }
      setPhaseNow("loading");
    })();

    return () => {
      if (abortRef.current === abort) abortRef.current = null;
      abort.abort();
    };
  }, [basePath, phase, attempt, setPhaseNow]);

  // Expiry timer: tear down the bridge immediately when the minted try-frame token expires.
  useEffect(() => {
    if (expiresAt === null || expiresAt === undefined) return;
    if (phase !== "loading" && phase !== "playing" && phase !== "confirm-size") return;
    const remaining = expiresAt - Date.now();
    if (remaining <= 0) {
      teardownBridge(true);
      setPhaseNow("expired");
      return;
    }
    const timer = setTimeout(() => {
      teardownBridge(true);
      setPhaseNow("expired");
    }, Math.min(remaining, MAX_TIMER_MS));
    return () => clearTimeout(timer);
  }, [expiresAt, phase, teardownBridge, setPhaseNow]);

  // Unmount / basePath change teardown.
  useEffect(() => {
    return () => {
      runIdRef.current += 1;
      teardownBridge(true);
    };
  }, [basePath, teardownBridge]);

  const handleFrameLoad: ReactEventHandler<HTMLIFrameElement> = useCallback((event) => {
    const iframe = event.currentTarget;
    // Ignore our own about:blank teardown navigations on a retired iframe element.
    if (teardownFrameRef.current === iframe) return;
    if (localFrameRef.current && iframe !== localFrameRef.current) return;
    if (phaseRef.current !== "loading" && phaseRef.current !== "playing") return;
    if (!iframe.contentWindow) return;

    // One bridge per mount: any later load on this same frame means the build navigated or reloaded itself.
    if (bridgeMountKeyRef.current === mountKey) {
      runIdRef.current += 1;
      teardownBridge(true);
      setPhaseNow("reloaded");
      return;
    }

    teardownBridge(false);
    const runId = ++runIdRef.current;
    bridgeMountKeyRef.current = mountKey;
    bridgeWindowRef.current = iframe.contentWindow;
    authorizeRelaySaveWindow(iframe.contentWindow, () => {
      if (runIdRef.current !== runId) return;
      runIdRef.current += 1;
      teardownBridge(true);
      setStalled(false);
      setPhaseNow("reloaded");
    });

    const abort = new AbortController();
    abortRef.current = abort;
    let sawBytes = false;
    let knownTotalFromStreams = 0;
    lastLoadedBytesRef.current = 0;
    hasTransferErrorRef.current = false;
    setStalled(false);
    setConnectionNotice(false);
    scheduleStallTimer();

    const reportTransferFailure = () => {
      if (abort.signal.aborted || runId !== runIdRef.current) return;
      if (phaseRef.current === "playing") {
        setConnectionNotice(true);
        return;
      }
      if (phaseRef.current === "loading") {
        hasTransferErrorRef.current = true;
        teardownBridge(true);
        setStalled(false);
        setPhaseNow("lost");
      }
    };

    // Share one fair 6-request budget across all streams and Range slices for this build.
    const requestQueue = createTryRelayRequestQueue(DEFAULT_MAX_RELAY_REQUESTS);
    const rawFetcher = createTryRelayFetch({ fetch: window.fetch.bind(window), basePath, requestQueue });
    const wrappedFetcher: TryRelayAssetFetcher = async (path, opts) => {
      if (abort.signal.aborted || runId !== runIdRef.current) {
        throw new DOMException("Aborted", "AbortError");
      }
      if (!isRelaySessionActive()) {
        throw new TypeError("Failed to fetch (relay: session ended)");
      }
      let sizeConfirmAbort = false;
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
        if (assetSize > 0 && (res.status === 200 || res.status === 206)) {
          if (!opts?.range) knownTotalFromStreams += assetSize;
          if (!confirmedRef.current && Math.max(assetSize, knownTotalFromStreams) > TRY_RELAY_LARGE_BUILD_BYTES) {
            const discovered = Math.max(assetSize, knownTotalFromStreams, probedTotalRef.current ?? 0);
            sizeConfirmAbort = true;
            void res.body?.cancel().catch(() => {});
            teardownBridge(true);
            probedTotalRef.current = discovered;
            setSizeBytes(discovered);
            setTotalBytes(discovered);
            setStalled(false);
            setPhaseNow("confirm-size");
            throw new DOMException("Waiting for size confirmation", "AbortError");
          }
        }
        const isRootDoc = path === "" || path === "index.html";
        if (res.status === 401 || res.status === 403 || (isRootDoc && res.status === 404)) {
          teardownBridge(true);
          setStalled(false);
          setPhaseNow("expired");
        } else if (isRelayConnectionHttpStatus(res.status)) {
          reportTransferFailure();
        }
        return res;
      } catch (err) {
        if (
          runId === runIdRef.current &&
          isRelayTransferFailure(err, {
            parentAborted: abort.signal.aborted,
            requestAborted: Boolean(opts?.signal?.aborted),
            sizeConfirmAbort,
          })
        ) {
          reportTransferFailure();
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
      buildSizeBytes: probedTotalRef.current,
      onError: () => {
        reportTransferFailure();
      },
      onProgress: (progress) => {
        if (abort.signal.aborted || runId !== runIdRef.current) return;
        const nextTotal = Math.max(progress.totalBytes ?? 0, probedTotalRef.current ?? 0) || null;
        if (progress.loadedBytes > 0) sawBytes = true;
        if (progress.loadedBytes > lastLoadedBytesRef.current) {
          lastLoadedBytesRef.current = progress.loadedBytes;
          setStalled(false);
          if (phaseRef.current === "loading") scheduleStallTimer();
        }
        setLoadedBytes(progress.loadedBytes);
        setTotalBytes(nextTotal);

        if (settleTimerRef.current !== null) {
          clearTimeout(settleTimerRef.current);
          settleTimerRef.current = null;
        }

        const decision = decideRelayPlayTransition({
          sawBytes,
          loadedBytes: progress.loadedBytes,
          bridgeTotalBytes: progress.totalBytes,
          probedTotalBytes: probedTotalRef.current,
          activeRequests: progress.activeRequests,
          openStreams: progress.openStreams,
          pendingRequests: progress.pendingRequests,
          hasTransferError: hasTransferErrorRef.current,
        });
        if (decision === "settle" && phaseRef.current === "loading") {
          settleTimerRef.current = setTimeout(() => {
            if (abort.signal.aborted || runId !== runIdRef.current) return;
            if (phaseRef.current === "loading" && !hasTransferErrorRef.current) {
              clearStallTimer();
              setStalled(false);
              setPhaseNow("playing");
            }
          }, PLAY_SETTLE_MS);
        }
      },
    });
    bridgeRef.current = bridge;
    onLoad?.(event);
  }, [basePath, mountKey, onLoad, teardownBridge, scheduleStallTimer, clearStallTimer, setPhaseNow]);

  const handleCancel = useCallback(() => {
    runIdRef.current += 1;
    confirmedRef.current = false;
    hasTransferErrorRef.current = false;
    lastLoadedBytesRef.current = 0;
    teardownBridge(true);
    setStalled(false);
    setConnectionNotice(false);
    setPhaseNow("cancelled");
  }, [teardownBridge, setPhaseNow]);

  const handleConfirmDownload = useCallback(() => {
    confirmedRef.current = true;
    hasTransferErrorRef.current = false;
    lastLoadedBytesRef.current = 0;
    setLoadedBytes(0);
    setStalled(false);
    setConnectionNotice(false);
    setAttempt(count => count + 1);
    setPhaseNow("loading");
  }, [setPhaseNow]);

  const handleRetry = useCallback(() => {
    runIdRef.current += 1;
    teardownBridge(true);
    hasTransferErrorRef.current = false;
    lastLoadedBytesRef.current = 0;
    setLoadedBytes(0);
    setTotalBytes(null);
    setStalled(false);
    setConnectionNotice(false);
    if (phaseRef.current === "expired" && onRetry) {
      onRetry();
      return;
    }
    setAttempt(count => count + 1);
    setPhaseNow("checking");
  }, [onRetry, teardownBridge, setPhaseNow]);

  const handleReload = useCallback(() => {
    runIdRef.current += 1;
    teardownBridge(true);
    hasTransferErrorRef.current = false;
    lastLoadedBytesRef.current = 0;
    setLoadedBytes(0);
    setStalled(false);
    setConnectionNotice(false);
    setAttempt(count => count + 1);
    setPhaseNow("loading");
  }, [teardownBridge, setPhaseNow]);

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
      {phase === "playing" && (
        <div className="vs-try-relay-bar" data-notice={connectionNotice || undefined}>
          {connectionNotice && (
            <span className="vs-try-relay-notice" role="status">
              Connection lost — some files couldn&apos;t load.
            </span>
          )}
          <button type="button" className="vs-try-relay-btn vs-try-relay-bar-btn" onClick={handleReload}>Reload</button>
        </div>
      )}
      {phase === "checking" && (
        <div className="vs-try-relay-overlay" role="status">
          <div className="vs-try-relay-card">
            <p className="vs-try-relay-title">Opening build…</p>
            <p className="vs-try-relay-text">Checking the build…</p>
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
        <div className="vs-try-relay-overlay" role="status" aria-live="polite" data-stalled={stalled || undefined}>
          <div className="vs-try-relay-card">
            <p className="vs-try-relay-title">{stalled ? "The connection is slow" : "Loading build…"}</p>
            <div className="vs-try-relay-progress" aria-hidden="true">
              <div
                className="vs-try-relay-progress-fill"
                data-indeterminate={pct === null || undefined}
                style={pct !== null ? { width: `${pct}%` } : undefined}
              />
            </div>
            <p className="vs-try-relay-bytes">{progressText}</p>
            <div className="vs-try-relay-actions">
              {stalled && (
                <button type="button" className="vs-try-relay-btn vs-try-relay-btn-primary" onClick={handleRetry}>Try again</button>
              )}
              <button type="button" className="vs-try-relay-btn" onClick={handleCancel}>Cancel</button>
            </div>
          </div>
        </div>
      )}
      {phase === "reloaded" && (
        <div className="vs-try-relay-overlay" role="alert">
          <div className="vs-try-relay-card">
            <p className="vs-try-relay-title">Build reloaded itself</p>
            <p className="vs-try-relay-text">This build restarted itself, so saving was paused. Reload to start fresh.</p>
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
            <p className="vs-try-relay-title">Lost the connection to your computer</p>
            <p className="vs-try-relay-text">Check your connection and try again.</p>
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

function DirectTrySandboxedFrame({
  frameRef,
  src,
  title,
  inert,
  onLoad,
}: {
  frameRef?: RefObject<HTMLIFrameElement | null>;
  src: string;
  title: string;
  inert?: boolean;
  onLoad?: ReactEventHandler<HTMLIFrameElement>;
}) {
  const localFrameRef = useRef<HTMLIFrameElement | null>(null);
  const authorizedWinRef = useRef<Window | null>(null);
  const loadedOnceRef = useRef(false);

  const setFrameNode = useCallback((node: HTMLIFrameElement | null) => {
    if (authorizedWinRef.current && authorizedWinRef.current !== node?.contentWindow) {
      revokeRelaySaveWindow(authorizedWinRef.current);
      authorizedWinRef.current = null;
    }
    localFrameRef.current = node;
    if (frameRef) frameRef.current = node;
    if (node?.contentWindow && node.contentWindow !== authorizedWinRef.current) {
      loadedOnceRef.current = false;
      authorizedWinRef.current = node.contentWindow;
      authorizeSaveWindow(node.contentWindow, { relay: false });
    }
  }, [frameRef]);

  // Parent-driven src changes (e.g. token refresh) re-arm the single-load gate for the new document.
  useLayoutEffect(() => {
    loadedOnceRef.current = false;
    const win = localFrameRef.current?.contentWindow;
    if (win) {
      authorizedWinRef.current = win;
      authorizeSaveWindow(win, { relay: false });
    }
  }, [src]);

  useEffect(() => () => {
    if (authorizedWinRef.current) {
      revokeRelaySaveWindow(authorizedWinRef.current);
      authorizedWinRef.current = null;
    }
    if (localFrameRef.current?.contentWindow) {
      revokeRelaySaveWindow(localFrameRef.current.contentWindow);
    }
  }, []);

  const handleLoad: ReactEventHandler<HTMLIFrameElement> = useCallback((event) => {
    const iframe = event.currentTarget;
    if (loadedOnceRef.current) {
      // A subsequent load on the same mount means the iframe navigated off its initial try-frame URL.
      if (iframe.contentWindow) revokeRelaySaveWindow(iframe.contentWindow);
      return;
    }
    loadedOnceRef.current = true;
    onLoad?.(event);
  }, [onLoad]);

  return (
    <iframe
      ref={setFrameNode}
      src={src}
      title={title}
      sandbox={TRY_FRAME_SANDBOX}
      referrerPolicy="no-referrer"
      inert={inert}
      onLoad={handleLoad}
    />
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
  const relayActive = isRelaySessionActive();
  const relayBasePath = relayActive ? extractTryFrameBasePath(src) : null;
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
  const pageHref = typeof window !== "undefined" ? window.location?.href : undefined;
  if (shouldFailClosedTryFrame({
    src,
    relayActive,
    isRemoteBuild: isRemote(),
    relaySessionSeen: hadRelaySession(),
    pageHref,
  })) {
    return (
      <div className="vs-try-relay-wrap" data-relay-state="unavailable">
        <div className="vs-try-relay-overlay" role="alert">
          <div className="vs-try-relay-card">
            <p className="vs-try-relay-text">{TRY_RELAY_UNAVAILABLE_MESSAGE}</p>
          </div>
        </div>
      </div>
    );
  }
  return (
    <DirectTrySandboxedFrame
      frameRef={frameRef}
      src={src}
      title={title}
      inert={inert}
      onLoad={onLoad}
    />
  );
}
