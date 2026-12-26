import { useCallback, useEffect, useMemo, useState, type ReactEventHandler, type RefObject } from "react";
import { isRelaySessionActive } from "./relayFetchShim";
import {
  isLoopbackHref,
  isTryFrameEntryValid,
  nextTryFrameCacheState,
  resolveTryFrameLink,
  shouldFetchTryFrame,
  type TryBuild,
  type TryFrameCacheEntry,
} from "./shellV2TryMonitorLogic";
import { createIndexedDbTrySaveStore, createTrySaveHandler } from "./trySaveVault";

/** Fixed opaque-origin iframe sandbox for all Try builds (never add allow-same-origin). */
export const TRY_FRAME_SANDBOX = "allow-scripts allow-forms allow-pointer-lock";

/** Resolves a VibeSquad-served try-frame URL for loopback previews so Try works on every device (remote PC, desktop app, phone). */
export function useTryFrameHref(
  projectId: string,
  build: TryBuild | null | undefined,
  enabled = true,
  refreshKey = 0,
): { href: string | null; pending: boolean; relay: boolean; retry: () => void } {
  const versionId = build?.versionId ?? "";
  const rawHref = build?.href ?? "";
  const relay = Boolean(enabled && build && isLoopbackHref(rawHref) && isRelaySessionActive());
  const needsFrame = Boolean(enabled && build && isLoopbackHref(rawHref) && !relay);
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
    void resolveTryFrameLink(projectId, { versionId, label: "", href: rawHref }, window.location.hostname, abort.signal).then(result => {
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
  }, [needsFrame, projectId, versionId, rawHref, key, attemptKey, resolved, failed?.attemptKey]);

  if (!enabled || !build) return { href: null, pending: false, relay: false, retry };
  if (relay) return { href: null, pending: false, relay: true, retry };
  if (!needsFrame) return { href: rawHref, pending: false, relay: false, retry };
  if (admitted?.attemptKey === attemptKey) return { href: admitted.href, pending: false, relay: false, retry };
  if (isTryFrameEntryValid(resolved, key)) return { href: resolved.href, pending: false, relay: false, retry };
  if (failed?.attemptKey === attemptKey) return { href: null, pending: false, relay: false, retry };
  return { href: null, pending: true, relay: false, retry };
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

/** Shared sandboxed iframe used by both desktop and phone Try views. */
export function TrySandboxedFrame({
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
