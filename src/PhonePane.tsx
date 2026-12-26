// Live Android phone screen with touch, pinch, keyboard, and role control (@and P4, idea-2868).
// Implemented live Android device streaming with touch and keyboard control — Thanks to scrcpy by Genymobile (Romain Vimont).
// Implemented the browser decode and input bridge protocol for device streaming — Thanks to ws-scrcpy by NetrisTV.
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import {
  buildStreamWsUrl,
  buildWsProtocols,
  checkWebCodecsSupport,
  classifyHttpFailure,
  classifyListFailure,
  decideVideoFrameDecode,
  DEFAULT_MAX_TEXT_BYTES,
  describeNoOnlineDevice,
  DEVICE_API_PREFIX,
  formatDeviceLabel,
  formatEndedReason,
  formatPracticeElapsed,
  formatPracticeError,
  formatServerError,
  isValidDeviceId,
  mapClientPointToNormalized,
  mapKeyboardEventToInput,
  nextReconnectDelayMs,
  parseDeviceListResponse,
  parsePracticeStatusResponse,
  parseServerMessage,
  parseSessionResponse,
  parseVideoFrame,
  PointerSlotTracker,
  PRACTICE_POLL_INTERVAL_MS,
  describePracticeNotSetUp,
  sanitizePlainText,
  SDK_MISSING_MESSAGE,
  shouldAutoReconnect,
  shouldPollPractice,
  shouldShowPracticeCancel,
  shouldShowPracticeStart,
  shouldShowPracticeStop,
  splitTextChunks,
  type ClientInputMessage,
  type DeviceInfo,
  type PanePhase,
  type PracticePhoneStatus,
} from "./phonePaneLogic";
import { getActivePhoneScroller, PhoneDeployCard } from "./PhoneDeployCard";
import type { DeployTopSummary } from "./phoneDeployLogic";
import "./phone-pane.css";

const HTTP_TIMEOUT_MS = 10_000;
const PING_INTERVAL_MS = 20_000;
const PANEL_SCROLL_CUE_THRESHOLD_PX = 8;
const OVERLAY_SCROLL_CUE_THRESHOLD_PX = 4;

async function deviceFetch(
  path: string,
  init: { method?: "GET" | "POST"; signal?: AbortSignal } = {},
): Promise<{ status: number; ok: boolean; body: Record<string, unknown> | null }> {
  const ctl = new AbortController();
  const onOuterAbort = () => ctl.abort();
  if (init.signal) {
    if (init.signal.aborted) ctl.abort();
    else init.signal.addEventListener("abort", onOuterAbort, { once: true });
  }
  const timer = window.setTimeout(() => ctl.abort(), HTTP_TIMEOUT_MS);
  try {
    const res = await fetch(`${DEVICE_API_PREFIX}${path}`, {
      method: init.method ?? "GET",
      credentials: "same-origin",
      cache: "no-store",
      signal: ctl.signal,
    });
    let body: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = await res.json();
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        body = parsed as Record<string, unknown>;
      }
    } catch {
      // Non-JSON error response
    }
    return { status: res.status, ok: res.ok, body };
  } finally {
    window.clearTimeout(timer);
    init.signal?.removeEventListener("abort", onOuterAbort);
  }
}

function statusPillInfo(phase: PanePhase): { text: string; tone: "live" | "warn" | "err" | "idle" } {
  switch (phase) {
    case "live": return { text: "Live · In control", tone: "live" };
    case "view_only": return { text: "Live · View only", tone: "warn" };
    case "connecting": return { text: "Connecting…", tone: "idle" };
    case "reconnecting": return { text: "Reconnecting…", tone: "warn" };
    case "loading": return { text: "Loading…", tone: "idle" };
    case "stuck": return { text: "Reset needed", tone: "err" };
    case "auth_refused": return { text: "Access refused", tone: "err" };
    case "tools_missing": return { text: "Android SDK missing", tone: "err" };
    case "unsupported": return { text: "Unsupported", tone: "err" };
    case "no_device": return { text: "No device", tone: "idle" };
    case "ended": return { text: "Disconnected", tone: "idle" };
    case "ready": return { text: "Ready", tone: "idle" };
  }
}

function guidanceForPhase(
  phase: PanePhase,
  practiceState?: PracticePhoneStatus["state"] | null,
  hasPracticeStopError = false,
): { title: string; lead?: string; steps?: string[] } | null {
  switch (phase) {
    case "tools_missing":
      return {
        title: "What you need",
        steps: [
          "Ask in chat to have the Android tools installed on this computer.",
          "If you already have the Android SDK, set VS_DEVICE_SDK_ROOT to its folder for VibeSquad.",
        ],
      };
    case "loading":
      return {
        title: "Getting ready",
        lead: "Looking for an Android phone or a running emulator.",
      };
    case "connecting":
      return {
        title: "Starting up",
        lead: "Once video arrives, you can watch the screen, and with control you can tap, drag, scroll, and type on it.",
      };
    case "reconnecting":
      return {
        title: "While it retries",
        lead: "VibeSquad retries automatically a few times. Press Disconnect above to stop retrying.",
      };
    case "ended":
      if (practiceState === "stop_failed") {
        if (hasPracticeStopError) return null;
        return {
          title: "Next steps",
          lead: "Press Stop practice phone to try again.",
        };
      }
      return {
        title: "Next steps",
        lead: "Pick another device from the menu above, or reconnect to continue.",
      };
    case "stuck":
      return {
        title: "Why a reset helps",
        lead: "Reset retries closing the previous stream on this device so a new one can start.",
      };
    case "no_device":
    case "ready":
    case "auth_refused":
    case "unsupported":
    default:
      return null;
  }
}

function useShortWindow(maxHeightPx = 520): boolean {
  const [matches, setMatches] = useState<boolean>(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
    return window.matchMedia(`(max-height: ${maxHeightPx}px)`).matches;
  });
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const mql = window.matchMedia(`(max-height: ${maxHeightPx}px)`);
    const update = () => setMatches(mql.matches);
    update();
    if (typeof mql.addEventListener === "function") {
      mql.addEventListener("change", update);
      return () => mql.removeEventListener("change", update);
    }
    mql.addListener(update);
    return () => mql.removeListener(update);
  }, [maxHeightPx]);
  return matches;
}

export function PhonePane(props: { project?: string; screenId?: string; artifactId?: string }) {
  const isShortWindow = useShortWindow(520);
  const codecsSupport = useMemo(
    () =>
      checkWebCodecsSupport({
        isSecureContext: typeof window !== "undefined" ? window.isSecureContext : true,
        VideoDecoder: typeof VideoDecoder !== "undefined" ? VideoDecoder : undefined,
        EncodedVideoChunk: typeof EncodedVideoChunk !== "undefined" ? EncodedVideoChunk : undefined,
      }),
    [],
  );

  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [selectedId, setSelectedId] = useState<string>("");
  const [isFake, setIsFake] = useState<boolean>(false);
  const [phase, setPhase] = useState<PanePhase>(() => (codecsSupport.supported ? "loading" : "unsupported"));
  const [statusMessage, setStatusMessage] = useState<string>(() =>
    codecsSupport.supported ? "Looking for connected Android devices…" : codecsSupport.reason,
  );
  const [errorNotice, setErrorNotice] = useState<string | null>(null);
  const [role, setRole] = useState<"controller" | "viewer" | null>(null);
  const [controllerState, setControllerState] = useState<{ held: boolean; you: boolean }>({ held: false, you: false });
  const [streamName, setStreamName] = useState<string | null>(null);
  const [videoSize, setVideoSize] = useState<{ width: number; height: number } | null>(null);
  const [frameCount, setFrameCount] = useState<number>(0);
  const [maxTextBytes, setMaxTextBytes] = useState<number>(DEFAULT_MAX_TEXT_BYTES);
  const [screenFocused, setScreenFocused] = useState<boolean>(false);
  const [textDraft, setTextDraft] = useState<string>("");
  const [resetting, setResetting] = useState<boolean>(false);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [reconnectAttempt, setReconnectAttempt] = useState<number>(0);
  const [scrollCueMode, setScrollCueMode] = useState<"none" | "panel" | "body">("none");
  const [guideScrollable, setGuideScrollable] = useState<boolean>(false);
  const [bodyScrollable, setBodyScrollable] = useState<boolean>(false);
  const [overlayHasMore, setOverlayHasMore] = useState<boolean>(false);
  const [overlayScrollable, setOverlayScrollable] = useState<boolean>(false);
  const [hasContentBelow, setHasContentBelow] = useState<boolean>(false);
  const [deploySummary, setDeploySummary] = useState<DeployTopSummary | null>(null);
  const [deployScrollTick, setDeployScrollTick] = useState<number>(0);
  const [practice, setPractice] = useState<PracticePhoneStatus | null>(null);
  const [practiceBusyAction, setPracticeBusyAction] = useState<"start" | "stop" | "cancel" | null>(null);
  const [practiceActionError, setPracticeActionError] = useState<string | null>(null);
  const [practiceClockMs, setPracticeClockMs] = useState<number>(() => Date.now());
  const practiceBaselineRef = useRef<{ at: number; elapsedMs: number } | null>(null);
  const practiceStoppingBaselineRef = useRef<number | null>(null);
  const stopFocusGuardUntilRef = useRef<number>(0);
  const stopGuardTimerRef = useRef<number | null>(null);
  const stopGuardNoticeTimerRef = useRef<number | null>(null);
  const [stopGuardActive, setStopGuardActive] = useState<boolean>(false);
  const [stopGuardNotice, setStopGuardNotice] = useState<boolean>(false);
  const prevPracticeStateRef = useRef<PracticePhoneStatus["state"] | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const screenRef = useRef<HTMLDivElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const overlayTitleRef = useRef<HTMLParagraphElement | null>(null);
  const practiceStartBtnRef = useRef<HTMLButtonElement | null>(null);
  const practiceCancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const practiceStopBtnRef = useRef<HTMLButtonElement | null>(null);
  const connectBtnRef = useRef<HTMLButtonElement | null>(null);
  const disconnectBtnRef = useRef<HTMLButtonElement | null>(null);
  const leaveFocusRef = useRef<HTMLButtonElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const practiceFocusIntentRef = useRef<{
    kind: "start" | "stop" | "cancel" | "connect" | "disconnect";
    active: boolean;
    pressedEl: HTMLElement | null;
  } | null>(null);
  const startAutoConnectPendingRef = useRef(false);
  const practiceFocusCleanupRef = useRef<(() => void) | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const decoderRef = useRef<VideoDecoder | null>(null);
  const waitingKeyRef = useRef<boolean>(true);
  const videoSizeRef = useRef<{ width: number; height: number } | null>(null);
  const pointersRef = useRef<PointerSlotTracker>(new PointerSlotTracker());
  const roleRef = useRef<"controller" | "viewer" | null>(null);
  const phaseRef = useRef<PanePhase>(codecsSupport.supported ? "loading" : "unsupported");
  phaseRef.current = phase;
  const unmountedRef = useRef<boolean>(false);
  const userDisconnectedRef = useRef<boolean>(false);
  const connectSeqRef = useRef<number>(0);
  const reconnectTimerRef = useRef<number | null>(null);
  const pingTimerRef = useRef<number | null>(null);
  const pingIdRef = useRef<number>(1);
  const activeAbortRef = useRef<AbortController | null>(null);
  const endedReasonRef = useRef<string | null>(null);

  const sendJson = useCallback((msg: ClientInputMessage | { t: "ping"; id: number } | { t: "claim" } | { t: "release" }): boolean => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    try {
      ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }, []);

  const releaseAllPointers = useCallback(() => {
    const active = pointersRef.current.releaseAll();
    for (const pt of active) {
      sendJson({ t: "touch", a: "up", p: pt.p, x: pt.x, y: pt.y, pressure: 0 });
    }
  }, [sendJson]);

  const clearTimers = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    if (pingTimerRef.current !== null) {
      window.clearInterval(pingTimerRef.current);
      pingTimerRef.current = null;
    }
  }, []);

  const closeDecoder = useCallback(() => {
    const dec = decoderRef.current;
    decoderRef.current = null;
    waitingKeyRef.current = true;
    if (dec && dec.state !== "closed") {
      try {
        dec.close();
      } catch {
        // Already closed
      }
    }
  }, []);

  const hasActiveStream = useCallback((): boolean => {
    if (activeAbortRef.current !== null) return true;
    const ws = wsRef.current;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return true;
    if (reconnectTimerRef.current !== null) return true;
    return false;
  }, []);

  const closeActiveConnection = useCallback((sendPointerUps = true) => {
    clearTimers();
    if (activeAbortRef.current) {
      activeAbortRef.current.abort();
      activeAbortRef.current = null;
    }
    // Always clear tracked pointers on teardown; send "up" only if the old socket is still open.
    const activePointers = pointersRef.current.releaseAll();
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      if (sendPointerUps && ws.readyState === WebSocket.OPEN) {
        for (const pt of activePointers) {
          try {
            ws.send(JSON.stringify({ t: "touch", a: "up", p: pt.p, x: pt.x, y: pt.y, pressure: 0 }));
          } catch {
            // Ignore send errors on teardown
          }
        }
      }
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        try {
          ws.close(1000, "client disconnect");
        } catch {
          // Ignore close errors
        }
      }
    }
    closeDecoder();
  }, [clearTimers, closeDecoder]);

  const configureDecoder = useCallback((codec: string, width: number, height: number) => {
    closeDecoder();
    const canvas = canvasRef.current;
    if (canvas) {
      canvas.width = width;
      canvas.height = height;
    }
    videoSizeRef.current = { width, height };
    setVideoSize({ width, height });
    waitingKeyRef.current = true;

    if (typeof VideoDecoder !== "function") return;
    let dec: VideoDecoder | null = null;
    try {
      dec = new VideoDecoder({
        output: (frame: VideoFrame) => {
          try {
            const c = canvasRef.current;
            if (!c) return;
            if (c.width !== frame.displayWidth && frame.displayWidth > 0) c.width = frame.displayWidth;
            if (c.height !== frame.displayHeight && frame.displayHeight > 0) c.height = frame.displayHeight;
            const ctx = c.getContext("2d");
            if (ctx) {
              ctx.drawImage(frame, 0, 0, c.width, c.height);
            }
            if (!unmountedRef.current) {
              setFrameCount((n) => n + 1);
            }
          } finally {
            frame.close();
          }
        },
        error: () => {
          if (unmountedRef.current) return;
          waitingKeyRef.current = true;
          setErrorNotice("The phone video paused due to a playback error. Waiting for the next frame…");
        },
      });
      dec.configure({ codec, optimizeForLatency: true });
      decoderRef.current = dec;
    } catch {
      if (dec && dec.state !== "closed") {
        try {
          dec.close();
        } catch {
          // Ignore close errors
        }
      }
      setErrorNotice("Could not start phone video playback in this browser.");
    }
  }, [closeDecoder]);

  const decodeVideoFrame = useCallback((buf: ArrayBuffer) => {
    const parsed = parseVideoFrame(buf);
    if (!parsed) return;
    const dec = decoderRef.current;
    if (!dec || dec.state !== "configured") return;
    const decision = decideVideoFrameDecode({
      keyframe: parsed.keyframe,
      waitingForKey: waitingKeyRef.current,
      decodeQueueSize: dec.decodeQueueSize,
    });
    waitingKeyRef.current = decision.nextWaitingKey;
    if (decision.action !== "decode") return;
    try {
      const chunk = new EncodedVideoChunk({
        type: decision.chunkType,
        timestamp: parsed.pts,
        data: parsed.data,
      });
      dec.decode(chunk);
    } catch {
      waitingKeyRef.current = true;
      setErrorNotice("Could not decode a video frame. Waiting for the next keyframe…");
    }
  }, []);

  const connectToDevice = useCallback(async (deviceId: string, attempt = 0) => {
    if (!codecsSupport.supported || unmountedRef.current || !isValidDeviceId(deviceId)) return;
    userDisconnectedRef.current = false;
    endedReasonRef.current = null;
    const seq = ++connectSeqRef.current;
    closeActiveConnection(true);

    setPhase(attempt > 0 ? "reconnecting" : "connecting");
    setReconnectAttempt(attempt);
    setStatusMessage(attempt > 0 ? `Reconnecting (attempt ${attempt + 1})…` : "Starting phone stream…");
    setErrorNotice(null);
    setRole(null);
    roleRef.current = null;
    setControllerState({ held: false, you: false });
    setFrameCount(0);

    const ctl = new AbortController();
    activeAbortRef.current = ctl;

    const scheduleRetry = (opts: { httpStatus?: number; errorCode?: string; endedReason?: string; wsCloseCode?: number; message?: string }) => {
      if (unmountedRef.current || seq !== connectSeqRef.current) return;
      const canRetry = shouldAutoReconnect({
        stationClosed: unmountedRef.current,
        userDisconnected: userDisconnectedRef.current,
        httpStatus: opts.httpStatus,
        errorCode: opts.errorCode,
        endedReason: opts.endedReason,
        wsCloseCode: opts.wsCloseCode,
        attempt,
      });
      if (!canRetry) {
        if (opts.httpStatus) {
          const info = classifyHttpFailure(opts.httpStatus, opts.errorCode);
          setPhase(info.phase);
          setStatusMessage(opts.message || info.label);
        } else if (opts.errorCode === "TEARDOWN_FAILED") {
          setPhase("stuck");
          setStatusMessage("The previous phone stream did not finish closing. Reset it to reconnect.");
        } else {
          setPhase("ended");
          setStatusMessage(opts.message || "Stream ended.");
        }
        return;
      }
      const delay = nextReconnectDelayMs(attempt);
      if (delay === null) {
        setPhase("ended");
        setStatusMessage("Could not reconnect to the device. Try connecting again.");
        return;
      }
      setPhase("reconnecting");
      setStatusMessage(`${opts.message || "Connection lost."} Retrying in ${Math.round(delay / 1000)}s…`);
      reconnectTimerRef.current = window.setTimeout(() => {
        if (!unmountedRef.current && seq === connectSeqRef.current && !userDisconnectedRef.current) {
          void connectToDevice(deviceId, attempt + 1);
        }
      }, delay);
    };

    // Mint a fresh single-use stream token for EVERY connection attempt.
    let sessionResp: { status: number; ok: boolean; body: Record<string, unknown> | null };
    try {
      sessionResp = await deviceFetch(`/${encodeURIComponent(deviceId)}/session`, { method: "POST", signal: ctl.signal });
    } catch {
      if (activeAbortRef.current === ctl) activeAbortRef.current = null;
      if (unmountedRef.current || seq !== connectSeqRef.current || userDisconnectedRef.current) return;
      scheduleRetry({ message: "Could not reach the VibeSquad server." });
      return;
    } finally {
      if (activeAbortRef.current === ctl) activeAbortRef.current = null;
    }

    if (unmountedRef.current || seq !== connectSeqRef.current || userDisconnectedRef.current) return;

    if (!sessionResp.ok) {
      const code = sanitizePlainText(sessionResp.body?.code, 64) || undefined;
      const serverMsg = sanitizePlainText(sessionResp.body?.error, 200) || undefined;
      const info = classifyHttpFailure(sessionResp.status, code);
      if (!info.reconnectable) {
        setPhase(info.phase);
        setStatusMessage(info.label);
        if (serverMsg && info.phase !== "stuck") setErrorNotice(serverMsg);
        return;
      }
      scheduleRetry({ httpStatus: sessionResp.status, errorCode: code, message: info.label });
      return;
    }

    const session = parseSessionResponse(sessionResp.body);
    if (!session) {
      scheduleRetry({ message: "Server returned an invalid stream session." });
      return;
    }

    let wsUrl: string;
    let protocols: [string, string];
    try {
      wsUrl = buildStreamWsUrl(window.location, deviceId);
      protocols = buildWsProtocols(session.token, session.protocol);
    } catch (err) {
      setPhase("ended");
      setStatusMessage(err instanceof Error ? err.message : "Invalid stream address.");
      return;
    }

    // Token is passed strictly via Sec-WebSocket-Protocol and never stored in state, DOM, logs, or URL.
    const ws = new WebSocket(wsUrl, protocols);
    ws.binaryType = "arraybuffer";
    wsRef.current = ws;

    ws.onopen = () => {
      if (unmountedRef.current || seq !== connectSeqRef.current) {
        ws.close(1000, "stale");
        return;
      }
      setReconnectAttempt(0);
      setStatusMessage("Connected. Waiting for video…");
      pingTimerRef.current = window.setInterval(() => {
        sendJson({ t: "ping", id: pingIdRef.current++ });
      }, PING_INTERVAL_MS);
    };

    ws.onmessage = (ev: MessageEvent) => {
      if (unmountedRef.current || seq !== connectSeqRef.current) return;
      if (ev.data instanceof ArrayBuffer) {
        decodeVideoFrame(ev.data);
        return;
      }
      if (typeof ev.data !== "string") return;
      const msg = parseServerMessage(ev.data);
      if (!msg) return;
      switch (msg.t) {
        case "hello":
          setMaxTextBytes(msg.maxTextBytes);
          break;
        case "config":
          if (msg.name) setStreamName(msg.name);
          configureDecoder(msg.codec, msg.width, msg.height);
          setPhase(roleRef.current === "viewer" ? "view_only" : "live");
          setStatusMessage(roleRef.current === "viewer" ? "View-only stream active." : "Streaming live.");
          break;
        case "role": {
          const prevRole = roleRef.current;
          if (prevRole === "controller" && msg.role !== "controller") {
            releaseAllPointers();
          }
          roleRef.current = msg.role;
          setRole(msg.role);
          setPhase((cur) => (cur === "live" || cur === "view_only" ? (msg.role === "controller" ? "live" : "view_only") : cur));
          break;
        }
        case "controller":
          setControllerState({ held: msg.held, you: msg.you });
          break;
        case "error":
          setErrorNotice(formatServerError(msg.code, msg.message));
          if (msg.code === "TEARDOWN_FAILED") {
            endedReasonRef.current = "TEARDOWN_FAILED";
          }
          break;
        case "ended":
          endedReasonRef.current = msg.reason;
          setStatusMessage(formatEndedReason(msg.reason));
          break;
        case "pong":
          break;
      }
    };

    ws.onerror = () => {
      // onclose handles cleanup and reconnect
    };

    ws.onclose = (ev: CloseEvent) => {
      if (seq !== connectSeqRef.current) return;
      clearTimers();
      pointersRef.current.releaseAll();
      closeDecoder();
      wsRef.current = null;
      if (unmountedRef.current) return;
      if (userDisconnectedRef.current) {
        setPhase("ended");
        setStatusMessage("Press Connect to start streaming again.");
        return;
      }
      const endedReason = endedReasonRef.current ?? undefined;
      if (endedReason === "TEARDOWN_FAILED") {
        setPhase("stuck");
        setStatusMessage("The phone stream did not finish closing. Reset it to reconnect.");
        return;
      }
      if (endedReason === "SDK_NOT_INSTALLED" || endedReason === "SCRCPY_NOT_INSTALLED" || endedReason === "ADB_NOT_FOUND") {
        setPhase("tools_missing");
        setStatusMessage(SDK_MISSING_MESSAGE);
        return;
      }
      scheduleRetry({
        endedReason,
        wsCloseCode: ev.code,
        message: endedReason ? formatEndedReason(endedReason) : "Stream disconnected.",
      });
    };
  }, [clearTimers, closeActiveConnection, closeDecoder, codecsSupport.supported, configureDecoder, decodeVideoFrame, releaseAllPointers, sendJson]);

  const applyPracticeStatus = useCallback((next: PracticePhoneStatus) => {
    const prevState = prevPracticeStateRef.current;
    prevPracticeStateRef.current = next.state;
    if (next.state === "starting") {
      const baseElapsed = next.elapsedMs ?? (next.startedAt !== null ? Math.max(0, Date.now() - next.startedAt) : 0);
      practiceBaselineRef.current = { at: Date.now(), elapsedMs: baseElapsed };
      practiceStoppingBaselineRef.current = null;
      setPracticeClockMs(Date.now());
    } else if (next.state === "stopping") {
      practiceBaselineRef.current = null;
      if (practiceStoppingBaselineRef.current === null) {
        practiceStoppingBaselineRef.current = Date.now();
        setPracticeClockMs(Date.now());
      }
    } else {
      practiceBaselineRef.current = null;
      practiceStoppingBaselineRef.current = null;
    }
    setPractice(next);
    return prevState;
  }, []);

  const fetchPracticeStatus = useCallback(async (signal?: AbortSignal): Promise<PracticePhoneStatus | null> => {
    try {
      const resp = await deviceFetch("/practice", { method: "GET", signal });
      if (unmountedRef.current || !resp.ok) return null;
      const parsed = parsePracticeStatusResponse(resp.body);
      if (!parsed) return null;
      applyPracticeStatus(parsed);
      return parsed;
    } catch {
      return null;
    }
  }, [applyPracticeStatus]);

  const loadDevices = useCallback(async (opts: { autoConnect?: boolean; preferId?: string } = {}) => {
    if (!codecsSupport.supported || unmountedRef.current) return;
    const streamOpen = hasActiveStream();

    // While a stream is open, Refresh updates the device list only and leaves the stream and phase alone.
    if (streamOpen) {
      setRefreshing(true);
      try {
        const resp = await deviceFetch("/list");
        if (unmountedRef.current || !resp.ok) return;
        const parsed = parseDeviceListResponse(resp.body);
        if (!parsed) return;
        setDevices(parsed.devices);
        setIsFake(parsed.fake);
        // Fetch practice status AFTER /list returns so server-side exit detection is reflected immediately.
        void fetchPracticeStatus();
      } catch {
        // Leave active stream and phase untouched on refresh failure.
      } finally {
        if (!unmountedRef.current) setRefreshing(false);
      }
      return;
    }

    setRefreshing(true);
    setPhase("loading");
    setStatusMessage("Checking for connected Android devices…");
    setErrorNotice(null);

    let resp: { status: number; ok: boolean; body: Record<string, unknown> | null };
    try {
      resp = await deviceFetch("/list");
    } catch {
      if (unmountedRef.current || hasActiveStream()) return;
      setPhase("ended");
      setStatusMessage("Could not reach the device service. Press Check again.");
      setRefreshing(false);
      return;
    }

    if (unmountedRef.current) return;
    if (hasActiveStream()) {
      setRefreshing(false);
      return;
    }

    if (!resp.ok) {
      setRefreshing(false);
      const code = sanitizePlainText(resp.body?.code, 64) || undefined;
      const info = classifyListFailure(resp.status, code);
      setPhase(info.phase);
      setStatusMessage(info.label);
      void fetchPracticeStatus();
      return;
    }

    const parsed = parseDeviceListResponse(resp.body);
    if (!parsed) {
      setRefreshing(false);
      setPhase("ended");
      setStatusMessage("Server returned an unexpected device list. Press Check again.");
      return;
    }

    // Fetch practice status strictly AFTER /list returns so self-exit (lastEvent: "exited") is fresh on the first Refresh/Check again.
    const nextPractice = await fetchPracticeStatus();
    if (unmountedRef.current) return;
    setRefreshing(false);
    if (hasActiveStream()) return;

    setDevices(parsed.devices);
    setIsFake(parsed.fake);
    const online = parsed.devices.filter((d) => d.state === "device");
    if (online.length === 0) {
      setSelectedId("");
      setPhase("no_device");
      setStatusMessage(describeNoOnlineDevice(parsed.devices, nextPractice));
      return;
    }

    const chosen =
      (opts.preferId && online.find((d) => d.id === opts.preferId)?.id) ||
      (selectedId && online.find((d) => d.id === selectedId)?.id) ||
      online[0].id;
    setSelectedId(chosen);
    if (opts.autoConnect) {
      void connectToDevice(chosen, 0);
    } else {
      setPhase("ready");
      setStatusMessage("Press Connect to start streaming.");
    }
  }, [codecsSupport.supported, connectToDevice, fetchPracticeStatus, hasActiveStream, selectedId]);

  const clearFocusIntent = useCallback(() => {
    practiceFocusCleanupRef.current?.();
    practiceFocusCleanupRef.current = null;
    practiceFocusIntentRef.current = null;
  }, []);

  const beginFocusIntent = useCallback((
    kind: "start" | "stop" | "cancel" | "connect" | "disconnect",
    pressedEl: HTMLElement | null,
  ) => {
    clearFocusIntent();
    const activeEl = document.activeElement;
    const eligible =
      !activeEl ||
      activeEl === document.body ||
      activeEl === document.documentElement ||
      activeEl === pressedEl;
    if (!eligible) return;
    const intent = { kind, active: true, pressedEl };
    practiceFocusIntentRef.current = intent;
    const onFocusIn = (ev: FocusEvent) => {
      if (
        ev.target !== intent.pressedEl &&
        ev.target !== overlayTitleRef.current &&
        !(intent.kind === "start" && ev.target === practiceCancelBtnRef.current)
      ) {
        intent.active = false;
      }
    };
    const onPointerDown = (ev: PointerEvent) => {
      if (!(ev.target instanceof Node) || !intent.pressedEl?.contains(ev.target)) {
        intent.active = false;
      }
    };
    document.addEventListener("focusin", onFocusIn, true);
    document.addEventListener("pointerdown", onPointerDown, true);
    const cleanup = () => {
      document.removeEventListener("focusin", onFocusIn, true);
      document.removeEventListener("pointerdown", onPointerDown, true);
      if (practiceFocusCleanupRef.current === cleanup) {
        practiceFocusCleanupRef.current = null;
      }
    };
    practiceFocusCleanupRef.current = cleanup;
  }, [clearFocusIntent]);

  const handleStartPractice = useCallback(async () => {
    if (practiceBusyAction) return;
    beginFocusIntent("start", practiceStartBtnRef.current);
    setPracticeBusyAction("start");
    setPracticeActionError(null);
    setErrorNotice(null);
    try {
      const resp = await deviceFetch("/practice/start", { method: "POST" });
      if (unmountedRef.current) return;
      const parsed = parsePracticeStatusResponse(resp.body);
      if (parsed) applyPracticeStatus(parsed);
      if (resp.ok && parsed?.state === "running" && parsed.deviceId) {
        startAutoConnectPendingRef.current = true;
        void loadDevices({ autoConnect: true, preferId: parsed.deviceId }).finally(() => {
          startAutoConnectPendingRef.current = false;
        });
      }
      if (!resp.ok) {
        const msg = sanitizePlainText(resp.body?.error, 240) || "The practice phone couldn't be started. Try again.";
        setPracticeActionError(msg);
      }
    } catch {
      if (!unmountedRef.current) {
        setPracticeActionError("Couldn't reach the server to start the practice phone. Try again.");
      }
    } finally {
      if (!unmountedRef.current) setPracticeBusyAction(null);
    }
  }, [applyPracticeStatus, beginFocusIntent, loadDevices, practiceBusyAction]);

  const handleCancelPractice = useCallback(async () => {
    if (practiceBusyAction) return;
    beginFocusIntent("cancel", practiceCancelBtnRef.current);
    setPracticeBusyAction("cancel");
    if (practiceStoppingBaselineRef.current === null) {
      practiceStoppingBaselineRef.current = Date.now();
      setPracticeClockMs(Date.now());
    }
    setPracticeActionError(null);
    try {
      const resp = await deviceFetch("/practice/cancel", { method: "POST" });
      if (unmountedRef.current) return;
      const parsed = parsePracticeStatusResponse(resp.body);
      if (parsed) applyPracticeStatus(parsed);
      if (!resp.ok) {
        const msg = sanitizePlainText(resp.body?.error, 240) || "Couldn't cancel starting the practice phone. Try again.";
        setPracticeActionError(msg);
      }
    } catch {
      if (!unmountedRef.current) {
        setPracticeActionError("Couldn't reach the server to cancel starting the practice phone. Try again.");
      }
    } finally {
      if (!unmountedRef.current) setPracticeBusyAction(null);
    }
  }, [applyPracticeStatus, beginFocusIntent, practiceBusyAction]);

  const armStopFocusGuard = useCallback((ms = 400) => {
    stopFocusGuardUntilRef.current = Date.now() + ms;
    setStopGuardActive(true);
    if (stopGuardTimerRef.current !== null) window.clearTimeout(stopGuardTimerRef.current);
    stopGuardTimerRef.current = window.setTimeout(() => {
      stopGuardTimerRef.current = null;
      if (!unmountedRef.current) setStopGuardActive(false);
    }, ms);
  }, []);

  const clearStopGuardTimers = useCallback(() => {
    if (stopGuardTimerRef.current !== null) {
      window.clearTimeout(stopGuardTimerRef.current);
      stopGuardTimerRef.current = null;
    }
    if (stopGuardNoticeTimerRef.current !== null) {
      window.clearTimeout(stopGuardNoticeTimerRef.current);
      stopGuardNoticeTimerRef.current = null;
    }
  }, []);

  const onStopKeyDown = useCallback((ev: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (ev.repeat && (ev.key === "Enter" || ev.key === " ")) {
      ev.preventDefault();
    }
  }, []);

  const handleStopPractice = useCallback(async () => {
    if (practiceBusyAction) return;
    if (Date.now() < stopFocusGuardUntilRef.current) {
      setStopGuardNotice(true);
      if (stopGuardNoticeTimerRef.current !== null) window.clearTimeout(stopGuardNoticeTimerRef.current);
      stopGuardNoticeTimerRef.current = window.setTimeout(() => {
        stopGuardNoticeTimerRef.current = null;
        if (!unmountedRef.current) setStopGuardNotice(false);
      }, 1500);
      return;
    }
    setStopGuardNotice(false);
    if (stopGuardNoticeTimerRef.current !== null) {
      window.clearTimeout(stopGuardNoticeTimerRef.current);
      stopGuardNoticeTimerRef.current = null;
    }
    beginFocusIntent("stop", practiceStopBtnRef.current);
    setPracticeBusyAction("stop");
    if (practiceStoppingBaselineRef.current === null) {
      practiceStoppingBaselineRef.current = Date.now();
      setPracticeClockMs(Date.now());
    }
    setPracticeActionError(null);
    try {
      const resp = await deviceFetch("/practice/stop", { method: "POST" });
      if (unmountedRef.current) return;
      const parsed = parsePracticeStatusResponse(resp.body);
      if (parsed) applyPracticeStatus(parsed);
      if (resp.ok) {
        userDisconnectedRef.current = true;
        connectSeqRef.current++;
        closeActiveConnection(false);
        setRole(null);
        roleRef.current = null;
        setControllerState({ held: false, you: false });
        void loadDevices({ autoConnect: false });
        return;
      }
      const msg = sanitizePlainText(resp.body?.error, 240) || "The practice phone couldn't be confirmed stopped yet. Press Stop to try again.";
      setPracticeActionError(msg);
    } catch {
      if (!unmountedRef.current) {
        setPracticeActionError("Couldn't reach the server to stop the practice phone. Press Stop to try again.");
      }
    } finally {
      if (!unmountedRef.current) setPracticeBusyAction(null);
    }
  }, [applyPracticeStatus, beginFocusIntent, closeActiveConnection, loadDevices, practiceBusyAction]);

  // Poll /practice while starting or stopping, and auto-connect once ready without a reload.
  useEffect(() => {
    if (!codecsSupport.supported || !shouldPollPractice(practice)) return;
    const ctl = new AbortController();
    let cancelled = false;
    let timerId: number | null = null;

    const tick = async () => {
      if (cancelled || unmountedRef.current) return;
      try {
        const resp = await deviceFetch("/practice", { method: "GET", signal: ctl.signal });
        if (cancelled || unmountedRef.current || ctl.signal.aborted) return;
        if (resp.ok) {
          const parsed = parsePracticeStatusResponse(resp.body);
          if (parsed) {
            const prevState = applyPracticeStatus(parsed);
            if (prevState === "starting" && parsed.state === "running" && parsed.deviceId) {
              setPracticeActionError(null);
              void loadDevices({ autoConnect: true, preferId: parsed.deviceId });
              return;
            }
            if (prevState === "stopping" && parsed.state === "idle") {
              setPracticeActionError(null);
              void loadDevices({ autoConnect: false });
              return;
            }
            if (!shouldPollPractice(parsed)) return;
          }
        }
      } catch {
        // Keep polling while server briefly restarts or drops a request
      }
      if (!cancelled && !unmountedRef.current) {
        timerId = window.setTimeout(() => void tick(), PRACTICE_POLL_INTERVAL_MS);
      }
    };

    timerId = window.setTimeout(() => void tick(), PRACTICE_POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      ctl.abort();
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [applyPracticeStatus, codecsSupport.supported, loadDevices, practice?.state]);

  // Tick elapsed timer smoothly while practice phone is starting or stopping.
  useEffect(() => {
    const active = practice?.state === "starting" || practice?.state === "stopping" || practiceBusyAction === "stop";
    if (!active) return;
    setPracticeClockMs(Date.now());
    const id = window.setInterval(() => {
      if (!unmountedRef.current) setPracticeClockMs(Date.now());
    }, 1000);
    return () => window.clearInterval(id);
  }, [practice?.state, practiceBusyAction]);

  // Initial load + cleanup on unmount (never reconnect when station is closed)
  useEffect(() => {
    unmountedRef.current = false;
    if (codecsSupport.supported) {
      void loadDevices({ autoConnect: true });
    }
    return () => {
      unmountedRef.current = true;
      connectSeqRef.current++;
      clearFocusIntent();
      clearStopGuardTimers();
      closeActiveConnection(true);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Release any held fingers if window loses focus or tab becomes hidden
  useEffect(() => {
    const onBlur = () => releaseAllPointers();
    const onVisibility = () => {
      if (document.hidden) releaseAllPointers();
    };
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [releaseAllPointers]);

  const handleDisconnect = useCallback(() => {
    beginFocusIntent("disconnect", disconnectBtnRef.current);
    userDisconnectedRef.current = true;
    connectSeqRef.current++;
    closeActiveConnection(true);
    setRole(null);
    roleRef.current = null;
    setControllerState({ held: false, you: false });
    setPhase("ended");
    setStatusMessage("Press Connect to start streaming again.");
  }, [beginFocusIntent, closeActiveConnection]);

  const handleReset = useCallback(async () => {
    if (!isValidDeviceId(selectedId) || resetting) return;
    setResetting(true);
    setErrorNotice(null);
    setStatusMessage("Resetting stuck device stream…");
    try {
      const resp = await deviceFetch(`/${encodeURIComponent(selectedId)}/reset`, { method: "POST" });
      if (unmountedRef.current) return;
      if (resp.ok || resp.status === 409) {
        void connectToDevice(selectedId, 0);
        return;
      }
      const code = sanitizePlainText(resp.body?.code, 64) || undefined;
      const serverMsg = sanitizePlainText(resp.body?.error, 200) || undefined;
      const info = classifyHttpFailure(resp.status, code);
      setPhase(info.phase);
      setStatusMessage(info.label);
      if (serverMsg) setErrorNotice(serverMsg);
    } catch {
      if (!unmountedRef.current) {
        setErrorNotice("Reset request failed. Check the server connection.");
      }
    } finally {
      if (!unmountedRef.current) setResetting(false);
    }
  }, [connectToDevice, resetting, selectedId]);

  const handleSelectDevice = (nextId: string) => {
    setSelectedId(nextId);
    setStreamName(null);
    if (isValidDeviceId(nextId)) {
      void connectToDevice(nextId, 0);
    }
  };

  // ---- Pointer -> touch (single touch, swipe, and 2-finger pinch) -----------------------------------------------

  const canControl = (phase === "live" || phase === "view_only") && role === "controller";

  const mapPointer = (ev: { clientX: number; clientY: number }) => {
    const canvas = canvasRef.current;
    const size = videoSizeRef.current;
    if (!canvas || !size) return null;
    return mapClientPointToNormalized(ev.clientX, ev.clientY, canvas.getBoundingClientRect(), size.width, size.height);
  };

  const onPointerDown = (ev: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!canControl) return;
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    const pt = mapPointer(ev);
    if (!pt || !pt.inside) return;
    ev.preventDefault();
    screenRef.current?.focus({ preventScroll: true });
    try {
      ev.currentTarget.setPointerCapture(ev.pointerId);
    } catch {
      // Synthetic pointer events in tests may not support capture
    }
    const slot = pointersRef.current.down(ev.pointerId, pt.x, pt.y);
    if (!slot) return;
    const pressure = ev.pressure > 0 && ev.pressure <= 1 ? ev.pressure : 1;
    sendJson({ t: "touch", a: "down", p: slot.p, x: slot.x, y: slot.y, pressure });
  };

  const onPointerMove = (ev: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!canControl || !pointersRef.current.has(ev.pointerId)) return;
    const pt = mapPointer(ev);
    if (!pt) return;
    ev.preventDefault();
    const slot = pointersRef.current.move(ev.pointerId, pt.x, pt.y);
    if (!slot) return;
    const pressure = ev.pressure > 0 && ev.pressure <= 1 ? ev.pressure : 1;
    sendJson({ t: "touch", a: "move", p: slot.p, x: slot.x, y: slot.y, pressure });
  };

  const onPointerUp = (ev: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!pointersRef.current.has(ev.pointerId)) return;
    const pt = mapPointer(ev);
    ev.preventDefault();
    try {
      if (ev.currentTarget.hasPointerCapture(ev.pointerId)) {
        ev.currentTarget.releasePointerCapture(ev.pointerId);
      }
    } catch {
      // Ignore
    }
    const slot = pointersRef.current.up(ev.pointerId, pt?.x, pt?.y);
    if (!slot) return;
    sendJson({ t: "touch", a: "up", p: slot.p, x: slot.x, y: slot.y, pressure: 0 });
  };

  const onPointerCancel = (ev: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!pointersRef.current.has(ev.pointerId)) return;
    const pt = mapPointer(ev);
    const slot = pointersRef.current.up(ev.pointerId, pt?.x, pt?.y);
    if (!slot) return;
    // Send cancel then up so scrcpy retires the finger slot cleanly.
    sendJson({ t: "touch", a: "cancel", p: slot.p, x: slot.x, y: slot.y, pressure: 0 });
    sendJson({ t: "touch", a: "up", p: slot.p, x: slot.x, y: slot.y, pressure: 0 });
  };

  const onLostPointerCapture = (ev: ReactPointerEvent<HTMLCanvasElement>) => {
    if (!pointersRef.current.has(ev.pointerId)) return;
    const slot = pointersRef.current.up(ev.pointerId);
    if (!slot) return;
    sendJson({ t: "touch", a: "up", p: slot.p, x: slot.x, y: slot.y, pressure: 0 });
  };

  // Native non-passive wheel listener so preventDefault works without browser warnings or pane scrolling (N3).
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const handleWheel = (ev: WheelEvent) => {
      const p = phaseRef.current;
      if ((p !== "live" && p !== "view_only") || roleRef.current !== "controller") return;
      const size = videoSizeRef.current;
      if (!size) return;
      const pt = mapClientPointToNormalized(ev.clientX, ev.clientY, canvas.getBoundingClientRect(), size.width, size.height);
      if (!pt || !pt.inside) return;
      ev.preventDefault();
      const dx = Math.max(-1, Math.min(1, -ev.deltaX / 120));
      const dy = Math.max(-1, Math.min(1, -ev.deltaY / 120));
      if (dx !== 0 || dy !== 0) {
        sendJson({ t: "scroll", x: pt.x, y: pt.y, dx, dy });
      }
    };
    canvas.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      canvas.removeEventListener("wheel", handleWheel);
    };
  }, [sendJson]);

  // ---- Keyboard capture on the screen (Tab never trapped; Escape exits cleanly) ---------------------------------

  const leaveScreenFocus = useCallback(() => {
    setScreenFocused(false);
    screenRef.current?.blur();
    leaveFocusRef.current?.focus();
  }, []);

  const onScreenKeyDown = (ev: ReactKeyboardEvent<HTMLDivElement>) => {
    const decision = mapKeyboardEventToInput({
      key: ev.key,
      ctrlKey: ev.ctrlKey,
      altKey: ev.altKey,
      metaKey: ev.metaKey,
      shiftKey: ev.shiftKey,
      isComposing: ev.nativeEvent.isComposing,
    });
    if (decision.action === "passthrough") return;
    if (decision.action === "exit_focus") {
      ev.preventDefault();
      ev.stopPropagation();
      leaveScreenFocus();
      return;
    }
    if (!canControl) return;
    ev.preventDefault();
    ev.stopPropagation();
    sendJson(decision.msg);
  };

  const onSubmitText = (ev: FormEvent) => {
    ev.preventDefault();
    if (!canControl) return;
    const chunks = splitTextChunks(textDraft, maxTextBytes);
    for (const chunk of chunks) {
      sendJson({ t: "text", s: chunk });
    }
    setTextDraft("");
  };

  const sendKey = (key: string) => {
    if (!canControl) return;
    sendJson({ t: "key", key });
  };

  const sendRotate = () => {
    if (!canControl) return;
    sendJson({ t: "rotate" });
  };

  const pill = statusPillInfo(phase);
  const isStreaming = phase === "live" || phase === "view_only";
  const isLandscape = videoSize !== null && videoSize.width > videoSize.height;
  const onlineDevices = devices.filter((d) => d.state === "device");
  const activeDevice = devices.find((d) => d.id === selectedId) ?? null;
  const selectedOnlineDevice = onlineDevices.find((d) => d.id === selectedId) ?? null;
  const selectedDeviceLabel = selectedOnlineDevice
    ? formatDeviceLabel(selectedOnlineDevice, streamName)
    : "No online device";
  const practiceElapsedMs = practice?.state === "starting" && practiceBaselineRef.current
    ? practiceBaselineRef.current.elapsedMs + Math.max(0, practiceClockMs - practiceBaselineRef.current.at)
    : (practice?.elapsedMs ?? 0);
  const practiceStarting = practice?.state === "starting";
  const practiceStopping = practice?.state === "stopping" || practiceBusyAction === "stop";
  const practiceStoppingElapsedMs = practiceStopping && practiceStoppingBaselineRef.current !== null
    ? Math.max(0, practiceClockMs - practiceStoppingBaselineRef.current)
    : 0;
  const showPracticeStart = shouldShowPracticeStart(practice, onlineDevices.length, phase);
  const canRenderPracticeStart = showPracticeStart && !practiceStarting && !practiceStopping;
  const showPracticeStartInHeader = isShortWindow && canRenderPracticeStart;
  const showPracticeStartInOverlay = !isShortWindow && canRenderPracticeStart;
  const showPracticeCancel = shouldShowPracticeCancel(practice, onlineDevices.length, phase) && !practiceStopping;
  const showPracticeCancelInHeader = isShortWindow && showPracticeCancel;
  const showPracticeCancelInOverlay = !isShortWindow && showPracticeCancel;
  const overlayNeedsStop =
    !isStreaming &&
    practice !== null &&
    ((practice.state === "stop_failed" && practice.canStop) ||
      ((practice.canStop || practice.state === "stopping") && !isValidDeviceId(selectedId)));
  const showPracticeStopInOverlay = !isShortWindow && overlayNeedsStop;
  const showPracticeStopInHeader =
    (isShortWindow && overlayNeedsStop) ||
    (!overlayNeedsStop && shouldShowPracticeStop(practice, selectedId) && isValidDeviceId(selectedId));
  const visibleStopLabel: "Stop practice phone" | "Stop phone" = overlayNeedsStop ? "Stop practice phone" : "Stop phone";
  const headerStopLabel = practiceStopping ? "Stopping…" : visibleStopLabel;
  const showPracticeCard =
    shouldShowPracticeStop(practice, selectedId) && isValidDeviceId(selectedId);
  const rawPracticeOverlayError =
    practiceActionError ||
    (practice && (practice.state === "failed" || practice.state === "stop_failed" || practice.lastEvent === "exited")
      ? practice.error
      : null);
  const practiceOverlayError = rawPracticeOverlayError ? formatPracticeError(rawPracticeOverlayError) : null;
  const practiceNotSetUp = phase === "no_device" && practice !== null && !practice.configured;

  let overlayTitle = pill.text;
  let overlayLiveMessage = statusMessage;
  let overlayElapsedText: string | null = null;
  let overlayIsAlert = false;

  if (practiceStarting && (phase === "no_device" || (phase === "ended" && !isValidDeviceId(selectedId)))) {
    overlayTitle = "Starting practice phone";
    overlayLiveMessage = "This can take a few minutes. Press Cancel to stop starting.";
    overlayElapsedText = `(${formatPracticeElapsed(practiceElapsedMs)})`;
  } else if (practiceStopping && (phase === "no_device" || phase === "ended" || showPracticeStopInOverlay)) {
    overlayTitle = "Stopping practice phone";
    overlayLiveMessage = "Stopping…";
    overlayElapsedText = `(${formatPracticeElapsed(practiceStoppingElapsedMs)})`;
  } else if (
    practiceOverlayError &&
    (phase === "no_device" ||
      (phase === "ended" && (practice?.state === "stop_failed" || practice?.lastEvent === "exited")) ||
      (practice?.state === "stop_failed" && showPracticeStopInOverlay))
  ) {
    if (practice?.state === "stop_failed") {
      overlayTitle = "Stop not confirmed";
      overlayIsAlert = true;
    }
    overlayLiveMessage = practiceOverlayError;
  } else if (practiceNotSetUp) {
    overlayLiveMessage = describePracticeNotSetUp(practice);
  } else if (practice?.lastEvent === "stopped" && phase === "no_device") {
    overlayLiveMessage = "Practice phone stopped.";
  } else if (phase === "no_device") {
    overlayLiveMessage = describeNoOnlineDevice(devices, practice);
  }

  // Track whether the active scroller (.pp-panel/.pp-guide-with-deploy on wide, .pp-body on <= 680px) has more content below.
  useEffect(() => {
    if (!isStreaming) {
      setDeploySummary(null);
    }
    const panelEl = panelRef.current;
    const bodyEl = bodyRef.current;
    if (!panelEl && !bodyEl) {
      setScrollCueMode("none");
      setGuideScrollable(false);
      setBodyScrollable(false);
      return;
    }
    const isScrollableY = (el: HTMLElement | null): el is HTMLElement => {
      if (!el || el.clientHeight <= 0) return false;
      const ov = window.getComputedStyle(el).overflowY;
      return ov === "auto" || ov === "scroll";
    };
    const update = () => {
      let scroller: HTMLElement | null = getActivePhoneScroller(panelEl ?? bodyEl);
      if (panelEl && !isStreaming && isScrollableY(panelEl)) {
        scroller = panelEl;
      }
      if (!isScrollableY(scroller)) {
        scroller = null;
      }
      if (!scroller) {
        setScrollCueMode("none");
        setGuideScrollable(false);
        setBodyScrollable(false);
        return;
      }
      const overflows = scroller.scrollHeight - scroller.clientHeight > 1;
      setGuideScrollable(!isStreaming && scroller === panelEl && overflows);
      setBodyScrollable(!isStreaming && scroller === bodyEl && overflows);
      const hasMore = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop > PANEL_SCROLL_CUE_THRESHOLD_PX;
      if (!hasMore) {
        setScrollCueMode("none");
      } else {
        setScrollCueMode(scroller === bodyEl ? "body" : "panel");
      }
    };
    update();
    panelEl?.addEventListener("scroll", update, { passive: true });
    bodyEl?.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    const observed = new Set<Element>();
    const observeEl = (node: Element | null) => {
      if (!ro || !node || observed.has(node)) return;
      observed.add(node);
      ro.observe(node);
    };
    observeEl(panelEl);
    observeEl(bodyEl);
    if (panelEl) {
      for (const child of panelEl.children) observeEl(child);
    }
    if (bodyEl) {
      for (const child of bodyEl.children) observeEl(child);
    }
    const mo =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver((records) => {
            for (const rec of records) {
              for (const added of rec.addedNodes) {
                if (added instanceof Element && added.parentElement === panelEl) {
                  observeEl(added);
                }
              }
              for (const removed of rec.removedNodes) {
                if (removed instanceof Element && observed.delete(removed)) {
                  ro?.unobserve(removed);
                }
              }
            }
            update();
          })
        : null;
    if (panelEl) mo?.observe(panelEl, { childList: true, subtree: true, attributes: true });
    return () => {
      panelEl?.removeEventListener("scroll", update);
      bodyEl?.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      ro?.disconnect();
      mo?.disconnect();
    };
  }, [isStreaming, canControl, selectedId, phase, practice?.state, showPracticeCard]);

  // Track whether the non-live state overlay overflows so short windows always show a scroll cue until the bottom is reached.
  useEffect(() => {
    if (isStreaming) {
      setOverlayHasMore(false);
      setOverlayScrollable(false);
      return;
    }
    const ovEl = overlayRef.current;
    if (!ovEl) {
      setOverlayHasMore(false);
      setOverlayScrollable(false);
      return;
    }
    const update = () => {
      setOverlayScrollable(ovEl.scrollHeight - ovEl.clientHeight > 1);
      setOverlayHasMore(ovEl.scrollHeight - ovEl.clientHeight - ovEl.scrollTop > OVERLAY_SCROLL_CUE_THRESHOLD_PX);
    };
    update();
    ovEl.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    ro?.observe(ovEl);
    for (const child of ovEl.children) ro?.observe(child);
    return () => {
      ovEl.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      ro?.disconnect();
    };
  }, [isStreaming, phase, statusMessage, practice?.state, overlayLiveMessage]);

  // Track whether anything below the header bar is genuinely out of view (clipped by container/viewport or scrollable overflow).
  useEffect(() => {
    const bodyEl = bodyRef.current;
    const panelEl = panelRef.current;
    const ovEl = overlayRef.current;
    const centerEl = bodyEl?.closest(".shell-v2-cockpit-center") as HTMLElement | null;
    if (!bodyEl) {
      setHasContentBelow(false);
      return;
    }
    const update = () => {
      if (scrollCueMode !== "none" || (!isStreaming && overlayHasMore)) {
        setHasContentBelow(true);
        return;
      }
      let clipBottom = window.innerHeight;
      let cur: HTMLElement | null = bodyEl.parentElement;
      while (cur) {
        const ov = window.getComputedStyle(cur).overflowY;
        if (ov === "hidden" || ov === "clip" || ov === "auto" || ov === "scroll") {
          clipBottom = Math.min(clipBottom, cur.getBoundingClientRect().bottom);
        }
        cur = cur.parentElement;
      }
      const bodyRect = bodyEl.getBoundingClientRect();
      const bodyOverflowBelow = bodyEl.scrollHeight - bodyEl.clientHeight - bodyEl.scrollTop > PANEL_SCROLL_CUE_THRESHOLD_PX;
      const bodyClippedBelow = bodyEl.scrollHeight > 4 && bodyRect.bottom > clipBottom + 4;
      const overlayClippedBelow = Boolean(!isStreaming && ovEl && ovEl.scrollHeight > 4 && ovEl.getBoundingClientRect().bottom > clipBottom + 4);
      setHasContentBelow(bodyOverflowBelow || bodyClippedBelow || overlayClippedBelow);
    };
    update();
    window.addEventListener("resize", update);
    bodyEl.addEventListener("scroll", update, { passive: true });
    panelEl?.addEventListener("scroll", update, { passive: true });
    ovEl?.addEventListener("scroll", update, { passive: true });
    centerEl?.addEventListener("scroll", update, { passive: true });
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    ro?.observe(bodyEl);
    if (panelEl) ro?.observe(panelEl);
    if (ovEl) ro?.observe(ovEl);
    if (centerEl) ro?.observe(centerEl);
    return () => {
      window.removeEventListener("resize", update);
      bodyEl.removeEventListener("scroll", update);
      panelEl?.removeEventListener("scroll", update);
      ovEl?.removeEventListener("scroll", update);
      centerEl?.removeEventListener("scroll", update);
      ro?.disconnect();
    };
  }, [isShortWindow, isStreaming, phase, selectedId, practice?.state, scrollCueMode, overlayHasMore, deploySummary, statusMessage, overlayLiveMessage]);

  // Keep focus on the replacement control after Start/Stop/Connect/Disconnect unless the user moved focus elsewhere.
  // End the intent immediately whenever its action settles in any state that isn't its in-flight progress or success.
  useEffect(() => {
    const intent = practiceFocusIntentRef.current;
    if (!intent) return;
    if (!intent.active) {
      clearFocusIntent();
      return;
    }
    const cur = document.activeElement;
    const focusUnclaimed =
      !cur ||
      cur === document.body ||
      cur === document.documentElement ||
      !cur.isConnected ||
      cur === intent.pressedEl ||
      cur === overlayTitleRef.current ||
      (intent.kind === "start" && cur === practiceCancelBtnRef.current);
    if (!focusUnclaimed) {
      clearFocusIntent();
      return;
    }

    const focusEl = (el: HTMLElement | null) => {
      if (!el || el.hasAttribute("disabled")) return false;
      el.focus({ preventScroll: true });
      return document.activeElement === el;
    };

    if (intent.kind === "start") {
      if (isStreaming && showPracticeStopInHeader && !practiceStarting && !practiceStopping) {
        startAutoConnectPendingRef.current = false;
        if (focusEl(practiceStopBtnRef.current)) {
          armStopFocusGuard(400);
        }
        clearFocusIntent();
        return;
      }
      const inFlight =
        practiceBusyAction === "start" ||
        practiceStarting ||
        (practice?.state === "running" && (startAutoConnectPendingRef.current || phase === "loading" || phase === "connecting"));
      if (inFlight) {
        if (practiceStarting && !isStreaming && (showPracticeCancelInHeader || showPracticeCancelInOverlay)) {
          if (cur !== practiceCancelBtnRef.current) {
            focusEl(practiceCancelBtnRef.current);
          }
          return;
        }
        if (
          (practiceStarting || practice?.state === "running") &&
          !isStreaming &&
          overlayTitleRef.current &&
          cur !== overlayTitleRef.current
        ) {
          overlayTitleRef.current.focus({ preventScroll: true });
        }
        return;
      }
      // Settled without streaming: hand focus to the visible retry/start button if one exists, then end intent.
      if (overlayNeedsStop && (showPracticeStopInOverlay || showPracticeStopInHeader)) {
        focusEl(practiceStopBtnRef.current);
      } else if (showPracticeStartInHeader || showPracticeStartInOverlay) {
        focusEl(practiceStartBtnRef.current);
      }
      clearFocusIntent();
      return;
    }

    if (intent.kind === "cancel") {
      if (showPracticeStart && !practiceStarting && !practiceStopping) {
        focusEl(practiceStartBtnRef.current);
        clearFocusIntent();
        return;
      }
      const inFlight =
        practiceBusyAction === "cancel" ||
        practiceStarting ||
        practiceStopping ||
        (practice?.state === "idle" && phase === "loading");
      if (inFlight) {
        if (!isStreaming && overlayTitleRef.current && cur !== overlayTitleRef.current) {
          overlayTitleRef.current.focus({ preventScroll: true });
        }
        return;
      }
      if (overlayNeedsStop && (showPracticeStopInOverlay || showPracticeStopInHeader)) {
        focusEl(practiceStopBtnRef.current);
      }
      clearFocusIntent();
      return;
    }

    if (intent.kind === "stop") {
      if (showPracticeStart && !practiceStopping && !practiceStarting) {
        focusEl(practiceStartBtnRef.current);
        clearFocusIntent();
        return;
      }
      const inFlight =
        practiceBusyAction === "stop" ||
        practiceStopping ||
        (practice?.state === "idle" && phase === "loading");
      if (inFlight) {
        if (practiceStopping && !isStreaming && overlayTitleRef.current && cur !== overlayTitleRef.current) {
          overlayTitleRef.current.focus({ preventScroll: true });
        }
        return;
      }
      // Settled without returning to idle start: hand focus to visible retry Stop if present, then end intent.
      if (overlayNeedsStop && (showPracticeStopInOverlay || showPracticeStopInHeader)) {
        focusEl(practiceStopBtnRef.current);
      }
      clearFocusIntent();
      return;
    }

    if (intent.kind === "connect") {
      if (isStreaming) {
        focusEl(disconnectBtnRef.current);
        clearFocusIntent();
        return;
      }
      if (phase !== "connecting") {
        clearFocusIntent();
      }
      return;
    }

    if (intent.kind === "disconnect") {
      if (phase === "ended") {
        focusEl(connectBtnRef.current);
      }
      clearFocusIntent();
    }
  }, [
    clearFocusIntent,
    isStreaming,
    overlayNeedsStop,
    phase,
    practice?.state,
    practiceActionError,
    practiceBusyAction,
    practiceStarting,
    practiceStopping,
    showPracticeCancelInHeader,
    showPracticeCancelInOverlay,
    showPracticeStart,
    showPracticeStartInHeader,
    showPracticeStartInOverlay,
    showPracticeStopInHeader,
    showPracticeStopInOverlay,
  ]);

  // One-line header status chip for short windows (e.g. 900x420) where controls or details sit below the fold.
  const headerStatusChip: { text: string; tone: "idle" | "warn" | "err"; title?: string } | null = (() => {
    if (practiceStarting) {
      return { text: `Starting phone (${formatPracticeElapsed(practiceElapsedMs)})`, tone: "idle" };
    }
    if (practiceStopping) {
      return { text: `Stopping phone (${formatPracticeElapsed(practiceStoppingElapsedMs)})`, tone: "warn" };
    }
    if (practice?.state === "stop_failed" && practice?.lastEvent === "exited") {
      return {
        text: "Exited · stop failed",
        tone: "err",
        title: practiceOverlayError || undefined,
      };
    }
    if (practice?.state === "stop_failed") {
      return {
        text: "Stop failed, retry",
        tone: "err",
        title: practiceOverlayError || undefined,
      };
    }
    if (practice?.lastEvent === "exited" && phase === "no_device") {
      return {
        text: "Phone exited",
        tone: "warn",
        title: practiceOverlayError || undefined,
      };
    }
    if (!hasContentBelow) {
      return null;
    }
    if (isStreaming && !deploySummary) {
      return { text: "Controls below ↓", tone: "idle" };
    }
    if (!isStreaming && isValidDeviceId(selectedId)) {
      return { text: "More below ↓", tone: "idle" };
    }
    if (!isStreaming) {
      return { text: "Details below ↓", tone: "idle" };
    }
    return null;
  })();

  const controllerLabel = !isStreaming
    ? "Not connected"
    : controllerState.you || role === "controller"
      ? "You have control"
      : controllerState.held
        ? "Another viewer has control"
        : "No one has control";

  return (
    <div
      className="pp-root"
      data-testid="phone-pane"
      data-phase={phase}
      data-fake={isFake ? "1" : "0"}
      data-frame-count={frameCount}
    >
      <div className="pp-bar">
        <label className="pp-sr-only" htmlFor="pp-device-select">Android device</label>
        <select
          id="pp-device-select"
          className="pp-select"
          data-testid="phone-device-select"
          title={selectedDeviceLabel}
          value={selectedId}
          disabled={phase === "unsupported" || phase === "loading" || onlineDevices.length === 0}
          onChange={(e) => handleSelectDevice(e.target.value)}
        >
          {onlineDevices.length === 0 ? (
            <option value="">No online device</option>
          ) : (
            onlineDevices.map((d) => (
              <option key={d.id} value={d.id}>
                {formatDeviceLabel(d, d.id === selectedId ? streamName : null)}
              </option>
            ))
          )}
        </select>

        {!(practice?.state === "stop_failed" || (phase === "ready" && practice?.lastEvent === "exited")) && (
          <span className={`pp-pill pp-pill-${pill.tone}`} data-testid="phone-status-pill">
            {pill.text}
          </span>
        )}

        {isFake && (
          <span className="pp-pill pp-pill-fake" data-testid="phone-fake-badge">
            Test screen
          </span>
        )}

        <div className="pp-bar-actions">
          {headerStatusChip && (
            <span
              className={`pp-header-chip is-${headerStatusChip.tone}`}
              data-testid="phone-header-status-chip"
              title={headerStatusChip.title}
            >
              {headerStatusChip.text}
            </span>
          )}
          {isStreaming && deploySummary && (
            <button
              type="button"
              className={`pp-deploy-top-btn is-${deploySummary.tone}`}
              data-testid="phone-deploy-top-status"
              title={`${deploySummary.text} ${deploySummary.actionLabel}`}
              aria-label={`${deploySummary.text} ${deploySummary.actionLabel}`}
              onClick={() => setDeployScrollTick((t) => t + 1)}
            >
              <span className="pp-deploy-top-text">{deploySummary.text}</span>
              <span className="pp-deploy-top-action">{deploySummary.actionLabel}</span>
            </button>
          )}
          {isStreaming || phase === "connecting" || phase === "reconnecting" ? (
            <button
              ref={disconnectBtnRef}
              type="button"
              className="pp-btn"
              data-testid="phone-disconnect-btn"
              onClick={handleDisconnect}
            >
              Disconnect
            </button>
          ) : (
            <span className="pp-btn pp-btn-spacer" aria-hidden="true">
              Disconnect
            </span>
          )}
          {showPracticeStartInHeader && (
            <button
              ref={practiceStartBtnRef}
              type="button"
              className="pp-btn pp-btn-primary pp-practice-btn pp-practice-header-start"
              data-testid="phone-practice-start-btn"
              disabled={practiceBusyAction === "start"}
              onClick={() => void handleStartPractice()}
            >
              {practiceBusyAction === "start" ? "Starting…" : "Start practice phone"}
            </button>
          )}
          {showPracticeCancelInHeader && (
            <button
              ref={practiceCancelBtnRef}
              type="button"
              className="pp-btn pp-practice-btn pp-practice-header-start"
              data-testid="phone-practice-cancel-btn"
              disabled={practiceBusyAction === "cancel"}
              onClick={() => void handleCancelPractice()}
            >
              {practiceBusyAction === "cancel" ? "Cancelling…" : "Cancel"}
            </button>
          )}
          {showPracticeStopInHeader && (
            <button
              ref={practiceStopBtnRef}
              type="button"
              className={`pp-btn pp-btn-danger pp-practice-header-stop${stopGuardActive && !practiceStopping ? " is-guard" : ""}`}
              data-testid="phone-practice-stop-btn"
              aria-label={overlayNeedsStop ? undefined : (practiceStopping ? "Stopping phone" : "Stop phone")}
              aria-disabled={stopGuardActive && !practiceStopping ? true : undefined}
              title={stopGuardActive && !practiceStopping ? "Just connected — Stop is ready in a moment" : undefined}
              disabled={practiceStopping}
              onKeyDown={onStopKeyDown}
              onClick={() => void handleStopPractice()}
            >
              {headerStopLabel}
            </button>
          )}
          <button
            ref={leaveFocusRef}
            type="button"
            className="pp-btn"
            data-testid="phone-refresh-btn"
            disabled={phase === "unsupported" || phase === "loading" || refreshing}
            onClick={() => void loadDevices({ autoConnect: false, preferId: selectedId })}
          >
            Refresh
          </button>
        </div>
      </div>

      {errorNotice && (
        <div className="pp-banner pp-banner-err" role="alert" data-testid="phone-error-banner">
          <span>{errorNotice}</span>
          <button type="button" className="pp-btn pp-btn-sm" onClick={() => setErrorNotice(null)}>
            Dismiss
          </button>
        </div>
      )}

      {stopGuardNotice && (
        <div className="pp-banner pp-banner-warn" role="status" data-testid="phone-stop-guard-note">
          <span>Just connected — Stop is ready in a moment. Press Stop again to stop the phone.</span>
        </div>
      )}

      <div
        ref={bodyRef}
        className="pp-body"
        tabIndex={!isStreaming && bodyScrollable ? 0 : undefined}
      >
        <div className={`pp-stage${isStreaming ? " is-live" : ""}`} data-testid="phone-stage">
          <div className="pp-frame-wrap">
            <div
              ref={screenRef}
              className={`pp-device-frame${screenFocused ? " is-focused" : ""}${isStreaming ? " is-live" : ""}${isLandscape ? " is-landscape" : ""}`}
              data-testid="phone-screen-frame"
              data-owns-escape={screenFocused ? "1" : undefined}
              tabIndex={isStreaming ? 0 : -1}
              role="application"
              aria-label={isFake ? "Android test screen" : "Live Android screen"}
              onFocus={() => setScreenFocused(true)}
              onBlur={() => setScreenFocused(false)}
              onKeyDown={onScreenKeyDown}
              style={
                isStreaming && videoSize
                  ? ({
                      aspectRatio: `${videoSize.width} / ${videoSize.height}`,
                      "--pp-ar": String(videoSize.width / videoSize.height),
                    } as CSSProperties)
                  : undefined
              }
            >
              <canvas
                ref={canvasRef}
                className="pp-canvas"
                data-testid="phone-canvas"
                width={videoSize?.width ?? 144}
                height={videoSize?.height ?? 256}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={onPointerUp}
                onPointerCancel={onPointerCancel}
                onLostPointerCapture={onLostPointerCapture}
              />

              {!isStreaming && (
                <div
                  ref={overlayRef}
                  className="pp-overlay"
                  data-testid="phone-state-overlay"
                  tabIndex={overlayScrollable ? 0 : undefined}
                >
                  <div className="pp-overlay-copy">
                    <p
                      ref={overlayTitleRef}
                      tabIndex={-1}
                      className="pp-overlay-title"
                      data-testid="phone-overlay-title"
                    >
                      {overlayTitle}
                    </p>
                    <p className="pp-overlay-msg" data-testid="phone-overlay-msg">
                      <span
                        aria-live={overlayIsAlert ? "assertive" : "polite"}
                        role={overlayIsAlert ? "alert" : undefined}
                        data-testid="phone-overlay-live"
                      >
                        {overlayLiveMessage}
                      </span>
                      {overlayElapsedText && (
                        <>
                          {" "}
                          <span
                            className="pp-practice-elapsed"
                            aria-live="off"
                            data-testid="phone-practice-elapsed"
                          >
                            {overlayElapsedText}
                          </span>
                        </>
                      )}
                    </p>
                  </div>
                  {phase === "stuck" && (
                    <button
                      type="button"
                      className="pp-btn pp-btn-danger"
                      data-testid="phone-reset-btn"
                      disabled={resetting}
                      onClick={() => void handleReset()}
                    >
                      {resetting ? "Resetting…" : "Reset stream"}
                    </button>
                  )}
                  {(phase === "ended" || phase === "ready") && isValidDeviceId(selectedId) && !practiceStopping && practice?.state !== "stop_failed" && (
                    <button
                      ref={connectBtnRef}
                      type="button"
                      className="pp-btn pp-btn-primary"
                      data-testid="phone-connect-btn"
                      onClick={() => {
                        beginFocusIntent("connect", connectBtnRef.current);
                        void connectToDevice(selectedId, 0);
                      }}
                    >
                      Connect
                    </button>
                  )}
                  {showPracticeStartInOverlay && (
                    <button
                      ref={practiceStartBtnRef}
                      type="button"
                      className="pp-btn pp-btn-primary pp-practice-btn"
                      data-testid="phone-practice-start-btn"
                      disabled={practiceBusyAction === "start"}
                      onClick={() => void handleStartPractice()}
                    >
                      {practiceBusyAction === "start" ? "Starting…" : "Start practice phone"}
                    </button>
                  )}
                  {showPracticeCancelInOverlay && (
                    <button
                      ref={practiceCancelBtnRef}
                      type="button"
                      className="pp-btn pp-practice-btn"
                      data-testid="phone-practice-cancel-btn"
                      disabled={practiceBusyAction === "cancel"}
                      onClick={() => void handleCancelPractice()}
                    >
                      {practiceBusyAction === "cancel" ? "Cancelling…" : "Cancel"}
                    </button>
                  )}
                  {showPracticeStopInOverlay && (
                    <button
                      ref={practiceStopBtnRef}
                      type="button"
                      className={`pp-btn pp-btn-danger pp-practice-btn${stopGuardActive && !practiceStopping ? " is-guard" : ""}`}
                      data-testid="phone-practice-stop-btn"
                      aria-disabled={stopGuardActive && !practiceStopping ? true : undefined}
                      title={stopGuardActive && !practiceStopping ? "Just connected — Stop is ready in a moment" : undefined}
                      disabled={practiceStopping}
                      onKeyDown={onStopKeyDown}
                      onClick={() => void handleStopPractice()}
                    >
                      {practiceStopping ? "Stopping…" : "Stop practice phone"}
                    </button>
                  )}
                  {(phase === "no_device" || phase === "tools_missing" || (phase === "ended" && !isValidDeviceId(selectedId))) && !practiceStarting && (
                    <button
                      type="button"
                      className="pp-btn pp-practice-btn"
                      onClick={() => void loadDevices({ autoConnect: true })}
                    >
                      Check again
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
          {!isStreaming && overlayHasMore && (
            <div className="pp-overlay-scroll-cue" data-testid="phone-overlay-scroll-cue" aria-hidden="true">
              <span className="pp-panel-scroll-pill">More below ↓</span>
            </div>
          )}

          <div className="pp-focus-slot" aria-live="polite">
            {screenFocused && isStreaming && (
              <div className="pp-focus-bar" data-testid="phone-focus-bar">
                <span className="pp-focus-text">Typing to phone · Esc or Tab</span>
                <button
                  type="button"
                  tabIndex={-1}
                  className="pp-btn pp-btn-sm"
                  data-testid="phone-leave-screen-btn"
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={leaveScreenFocus}
                >
                  Leave
                </button>
              </div>
            )}
          </div>
        </div>

        {isValidDeviceId(selectedId) ? (
          <div className="pp-panel-wrap">
            <aside
              ref={panelRef}
              className={isStreaming ? "pp-panel" : "pp-guide pp-guide-with-deploy"}
              data-testid={isStreaming ? "phone-panel" : "phone-guide-panel"}
              aria-label={isStreaming ? "Phone controls" : "Phone setup guidance"}
              tabIndex={!isStreaming && guideScrollable ? 0 : undefined}
            >
              <PhoneDeployCard
                deviceId={selectedId}
                project={props.project}
                onStatusSummaryChange={setDeploySummary}
                scrollRequestTick={deployScrollTick}
              />

              {showPracticeCard && (
                <section className="pp-card" data-testid="phone-practice-card" aria-label="Practice phone">
                  <header className="pp-card-head">
                    <span>Practice phone</span>
                    <span className="pp-meta" data-testid="phone-practice-card-meta">
                      {practiceStopping ? (
                        <>
                          <span>Stopping…</span>{" "}
                          <span className="pp-practice-elapsed" aria-live="off" data-testid="phone-practice-elapsed">
                            ({formatPracticeElapsed(practiceStoppingElapsedMs)})
                          </span>
                        </>
                      ) : practice?.state === "stop_failed" ? (
                        "Stop failed"
                      ) : (
                        "Started by VibeSquad"
                      )}
                    </span>
                  </header>
                  {!showPracticeStopInOverlay && (practiceActionError || (practice?.state === "stop_failed" && practice.error)) && (
                    <div className="pp-card-body">
                      <p className="pp-deploy-cancel-err" role="alert" data-testid="phone-practice-error">
                        {formatPracticeError(practiceActionError || practice?.error || "", visibleStopLabel)}
                      </p>
                    </div>
                  )}
                </section>
              )}

              {isStreaming ? (
                <>
                  <section className="pp-card">
                <header className="pp-card-head">
                  <span>Control</span>
                  <span className="pp-meta" data-testid="phone-controller-label">{controllerLabel}</span>
                </header>
                <div className="pp-card-body">
                  <div className="pp-row">
                    {role === "controller" ? (
                      <button
                        type="button"
                        className="pp-btn"
                        data-testid="phone-release-btn"
                        onClick={() => {
                          releaseAllPointers();
                          sendJson({ t: "release" });
                        }}
                      >
                        Release control
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="pp-btn pp-btn-primary"
                        data-testid="phone-claim-btn"
                        disabled={!isStreaming || (controllerState.held && !controllerState.you)}
                        onClick={() => sendJson({ t: "claim" })}
                      >
                        Claim control
                      </button>
                    )}
                    {canControl && (
                      <button
                        type="button"
                        className="pp-btn"
                        data-testid="phone-rotate-btn"
                        onClick={sendRotate}
                      >
                        Rotate
                      </button>
                    )}
                  </div>
                  {canControl && (
                    <div className="pp-hw-grid" role="group" aria-label="Device buttons">
                      <button type="button" className="pp-btn" data-testid="phone-key-back" onClick={() => sendKey("back")}>
                        Back
                      </button>
                      <button type="button" className="pp-btn" data-testid="phone-key-home" onClick={() => sendKey("home")}>
                        Home
                      </button>
                      <button type="button" className="pp-btn" data-testid="phone-key-recents" onClick={() => sendKey("recents")}>
                        Recents
                      </button>
                      <button type="button" className="pp-btn" data-testid="phone-key-power" onClick={() => sendKey("power")}>
                        Power
                      </button>
                    </div>
                  )}
                </div>
              </section>

              {canControl && (
                <section className="pp-card">
                  <header className="pp-card-head">
                    <span>Type text</span>
                  </header>
                  <div className="pp-card-body">
                    <form className="pp-text-form" onSubmit={onSubmitText}>
                      <label className="pp-sr-only" htmlFor="pp-text-input">Type text to phone</label>
                      <input
                        id="pp-text-input"
                        type="text"
                        className="pp-input"
                        data-testid="phone-text-input"
                        placeholder="Type and press Send…"
                        value={textDraft}
                        onChange={(e) => setTextDraft(e.target.value)}
                      />
                      <button
                        type="submit"
                        className="pp-btn pp-btn-primary"
                        data-testid="phone-text-send-btn"
                        disabled={textDraft.length === 0}
                      >
                        Send
                      </button>
                    </form>
                    <p className="pp-hint">
                      Click the screen to type directly. Press Esc or Tab to leave screen focus.
                    </p>
                  </div>
                </section>
              )}

              <section className="pp-card">
                <header className="pp-card-head">
                  <span>Stream</span>
                </header>
                <div className="pp-card-body">
                  <div className="pp-facts">
                    <div className="pp-tile pp-tile-wide">
                      <i>Device</i>
                      <b data-testid="phone-device-name">
                        {streamName || (activeDevice ? formatDeviceLabel(activeDevice) : "None")}
                      </b>
                    </div>
                    <div className="pp-tile">
                      <i>Resolution</i>
                      <b data-testid="phone-resolution">
                        {videoSize ? `${videoSize.width}×${videoSize.height}` : "—"}
                      </b>
                    </div>
                    <div className="pp-tile">
                      <i>State</i>
                      <b>{reconnectAttempt > 0 ? `Retry #${reconnectAttempt}` : pill.text}</b>
                    </div>
                  </div>
                </div>
              </section>
                </>
              ) : (
                (() => {
                  const guide = guidanceForPhase(phase, practice?.state, Boolean(practiceOverlayError));
                  if (!guide) return null;
                  return (
                    <section className="pp-guide-card" data-testid="phone-guidance" aria-label="Phone setup guidance">
                      <header className="pp-guide-head">{guide.title}</header>
                      <div className="pp-guide-body">
                        {guide.lead && <p className="pp-guide-text">{guide.lead}</p>}
                        {guide.steps && (
                          <ul className="pp-guide-list">
                            {guide.steps.map((step) => (
                              <li key={step}>{step}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </section>
                  );
                })()
              )}
            </aside>
            {scrollCueMode === "panel" && (
              <div className="pp-panel-scroll-cue" data-testid="phone-panel-scroll-cue" aria-hidden="true">
                <span className="pp-panel-scroll-pill">More below ↓</span>
              </div>
            )}
          </div>
        ) : (
          (() => {
            const guide = guidanceForPhase(phase, practice?.state, Boolean(practiceOverlayError));
            if (!guide) return null;
            return (
              <aside className="pp-guide" data-testid="phone-guidance" aria-label="Phone setup guidance">
                <section className="pp-guide-card">
                  <header className="pp-guide-head">{guide.title}</header>
                  <div className="pp-guide-body">
                    {guide.lead && <p className="pp-guide-text">{guide.lead}</p>}
                    {guide.steps && (
                      <ul className="pp-guide-list">
                        {guide.steps.map((step) => (
                          <li key={step}>{step}</li>
                        ))}
                      </ul>
                    )}
                  </div>
                </section>
              </aside>
            );
          })()
        )}
      </div>
      {scrollCueMode === "body" && (
        <div className="pp-panel-scroll-cue is-body" data-testid="phone-panel-scroll-cue" aria-hidden="true">
          <span className="pp-panel-scroll-pill">More below ↓</span>
        </div>
      )}
    </div>
  );
}

export default PhonePane;
