// Pure logic for the Phone play station (@and P4, idea-2868).
// Implemented live Android device streaming with touch and keyboard control — Thanks to scrcpy by Genymobile (Romain Vimont).
// Implemented the browser decode and input bridge protocol for device streaming — Thanks to ws-scrcpy by NetrisTV.
// Zero DOM/React dependencies so every parser, mapper, and state transition is covered by node tests.

export const DEVICE_API_PREFIX = "/__vibesquad/device";
export const WS_PROTOCOL = "vs-device.v1";
export const TOKEN_PROTOCOL_PREFIX = "vs-token.";
export const VIDEO_FRAME_KIND = 1;
export const FLAG_KEYFRAME = 0x01;
export const MAX_VIDEO_FRAME_BYTES = 16 * 1024 * 1024;
export const MAX_SERVER_JSON_BYTES = 64 * 1024;
export const MAX_DECODE_QUEUE_SIZE = 4;
export const DEFAULT_MAX_TEXT_BYTES = 300;
export const MAX_POINTER_SLOTS = 10;

const DEVICE_ID_RE = /^dev_[A-Za-z0-9_-]{4,64}$/;
const STREAM_TOKEN_RE = /^[A-Za-z0-9_-]{16,128}$/;
const AVC_CODEC_RE = /^avc1\.[0-9A-Fa-f]{6}$/;
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/g;

export type DeviceInfo = {
  id: string;
  kind: string;
  state: string;
};

export type DeviceListResult = {
  devices: DeviceInfo[];
  fake: boolean;
};

export type ParsedVideoFrame = {
  kind: typeof VIDEO_FRAME_KIND;
  keyframe: boolean;
  pts: number;
  data: Uint8Array;
};

export type ServerMessage =
  | { t: "hello"; v: 1; deviceId: string; viewer: string; maxTextBytes: number; inputRate: number }
  | { t: "config"; codec: string; width: number; height: number; name: string | null }
  | { t: "role"; role: "controller" | "viewer" }
  | { t: "controller"; held: boolean; you: boolean }
  | { t: "error"; code: string; message: string }
  | { t: "ended"; reason: string }
  | { t: "pong"; id: number | null };

export type PanePhase =
  | "unsupported"
  | "loading"
  | "no_device"
  | "tools_missing"
  | "ready"
  | "connecting"
  | "live"
  | "view_only"
  | "reconnecting"
  | "ended"
  | "stuck"
  | "auth_refused";

export type ClientInputMessage =
  | { t: "touch"; a: "down" | "move" | "up" | "cancel"; p: number; x: number; y: number; pressure?: number }
  | { t: "tap"; x: number; y: number }
  | { t: "scroll"; x: number; y: number; dx: number; dy: number }
  | { t: "key"; key: string; a?: "press" | "down" | "up"; meta?: number }
  | { t: "key"; code: number; a?: "press" | "down" | "up"; meta?: number }
  | { t: "text"; s: string }
  | { t: "rotate" };

export function isValidDeviceId(id: unknown): id is string {
  return typeof id === "string" && DEVICE_ID_RE.test(id);
}

export function isValidStreamToken(token: unknown): token is string {
  return typeof token === "string" && STREAM_TOKEN_RE.test(token);
}

/** Strips control characters and caps length so device names/errors are always safe plain text. */
export function sanitizePlainText(value: unknown, maxLen = 128): string {
  if (typeof value !== "string") return "";
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

/**
 * Same-origin WebSocket URL for a device stream. Never accepts a token or query string;
 * the token travels only in Sec-WebSocket-Protocol.
 */
export function buildStreamWsUrl(
  loc: { protocol: string; host: string },
  deviceId: string,
): string {
  if (!isValidDeviceId(deviceId)) throw new Error("Invalid device id");
  if (!loc.host || /[/?#@\s]/.test(loc.host)) throw new Error("Invalid host");
  const wsProto = loc.protocol === "https:" ? "wss:" : loc.protocol === "http:" ? "ws:" : null;
  if (!wsProto) throw new Error(`Unsupported page protocol: ${loc.protocol}`);
  return `${wsProto}//${loc.host}${DEVICE_API_PREFIX}/${deviceId}/stream`;
}

/** Subprotocol list for the stream WebSocket: [vs-device.v1, vs-token.<token>]. */
export function buildWsProtocols(token: string, protocol: string = WS_PROTOCOL): [string, string] {
  if (protocol !== WS_PROTOCOL) throw new Error("Unsupported stream protocol");
  if (!isValidStreamToken(token)) throw new Error("Invalid stream token");
  return [protocol, `${TOKEN_PROTOCOL_PREFIX}${token}`];
}

/** Validates GET /__vibesquad/device/list response as untrusted JSON. */
export function parseDeviceListResponse(raw: unknown): DeviceListResult | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.devices)) return null;
  const devices: DeviceInfo[] = [];
  for (const item of obj.devices) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const d = item as Record<string, unknown>;
    if (!isValidDeviceId(d.id)) continue;
    const kind = sanitizePlainText(d.kind, 32) || "device";
    const state = sanitizePlainText(d.state, 32) || "unknown";
    devices.push({ id: d.id, kind, state });
  }
  return { devices, fake: obj.fake === true };
}

/** Validates POST /__vibesquad/device/<id>/session response. */
export function parseSessionResponse(raw: unknown): { token: string; protocol: string; expiresInMs: number } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!isValidStreamToken(obj.token)) return null;
  if (obj.protocol !== WS_PROTOCOL) return null;
  const expiresInMs = typeof obj.expiresInMs === "number" && Number.isFinite(obj.expiresInMs) && obj.expiresInMs > 0
    ? obj.expiresInMs
    : 30_000;
  return { token: obj.token, protocol: obj.protocol, expiresInMs };
}

/**
 * Parses a binary server->client video frame:
 * [u8 kind=1][u8 flags: 0x01=keyframe][u64 BE pts in µs][Annex-B H.264 AU]
 */
export function parseVideoFrame(input: ArrayBuffer | Uint8Array): ParsedVideoFrame | null {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength <= 10 || bytes.byteLength > MAX_VIDEO_FRAME_BYTES) return null;
  const kind = bytes[0];
  if (kind !== VIDEO_FRAME_KIND) return null;
  const flags = bytes[1];
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ptsBig = view.getBigUint64(2, false);
  const pts = ptsBig > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(ptsBig);
  const data = bytes.subarray(10);
  if (data.byteLength === 0) return null;
  return {
    kind: VIDEO_FRAME_KIND,
    keyframe: (flags & FLAG_KEYFRAME) !== 0,
    pts,
    data,
  };
}

const isValidDim = (n: unknown): n is number =>
  typeof n === "number" && Number.isInteger(n) && n >= 8 && n <= 8192;

/** Parses and validates a server->client JSON text frame as untrusted input. */
export function parseServerMessage(raw: string): ServerMessage | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_SERVER_JSON_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const m = parsed as Record<string, unknown>;
  switch (m.t) {
    case "hello": {
      if (m.v !== 1 || !isValidDeviceId(m.deviceId)) return null;
      const viewer = sanitizePlainText(m.viewer, 64);
      const maxTextBytes =
        typeof m.maxTextBytes === "number" && Number.isInteger(m.maxTextBytes) && m.maxTextBytes >= 1 && m.maxTextBytes <= 10_000
          ? m.maxTextBytes
          : DEFAULT_MAX_TEXT_BYTES;
      const inputRate =
        typeof m.inputRate === "number" && Number.isFinite(m.inputRate) && m.inputRate > 0
          ? m.inputRate
          : 300;
      return { t: "hello", v: 1, deviceId: m.deviceId, viewer, maxTextBytes, inputRate };
    }
    case "config": {
      if (typeof m.codec !== "string" || !AVC_CODEC_RE.test(m.codec)) return null;
      if (!isValidDim(m.width) || !isValidDim(m.height)) return null;
      const name = typeof m.name === "string" ? sanitizePlainText(m.name, 96) || null : null;
      return { t: "config", codec: m.codec, width: m.width, height: m.height, name };
    }
    case "role": {
      if (m.role !== "controller" && m.role !== "viewer") return null;
      return { t: "role", role: m.role };
    }
    case "controller": {
      if (typeof m.held !== "boolean" || typeof m.you !== "boolean") return null;
      return { t: "controller", held: m.held, you: m.you };
    }
    case "error": {
      const code = sanitizePlainText(m.code, 64) || "ERROR";
      const message = sanitizePlainText(m.message, 240) || code;
      return { t: "error", code, message };
    }
    case "ended": {
      const reason = sanitizePlainText(m.reason, 64) || "ENDED";
      return { t: "ended", reason };
    }
    case "pong": {
      const id = typeof m.id === "number" && Number.isFinite(m.id) ? m.id : null;
      return { t: "pong", id };
    }
    default:
      return null;
  }
}

// ---- WebCodecs & secure context capability check ----------------------------------------------------------------

export function checkWebCodecsSupport(env: {
  isSecureContext?: boolean;
  VideoDecoder?: unknown;
  EncodedVideoChunk?: unknown;
}): { supported: true } | { supported: false; reason: string } {
  if (env.isSecureContext === false) {
    return {
      supported: false,
      reason: "Live phone video needs a secure connection (HTTPS or localhost).",
    };
  }
  if (typeof env.VideoDecoder !== "function" || typeof env.EncodedVideoChunk !== "function") {
    return {
      supported: false,
      reason: "This browser does not support WebCodecs H.264 video decoding.",
    };
  }
  return { supported: true };
}

// ---- Coordinate mapping (handles letterboxing, pillarboxing, and scaling) ---------------------------------------

export type Rect = { left: number; top: number; width: number; height: number };
export type FittedRect = { x: number; y: number; width: number; height: number };

/** Computes the aspect-preserved content rectangle inside a container (like object-fit: contain). */
export function computeFittedRect(
  containerWidth: number,
  containerHeight: number,
  videoWidth: number,
  videoHeight: number,
): FittedRect {
  if (containerWidth <= 0 || containerHeight <= 0 || videoWidth <= 0 || videoHeight <= 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  const containerAspect = containerWidth / containerHeight;
  const videoAspect = videoWidth / videoHeight;
  if (videoAspect > containerAspect) {
    // Letterboxed (bars top & bottom)
    const width = containerWidth;
    const height = containerWidth / videoAspect;
    return { x: 0, y: (containerHeight - height) / 2, width, height };
  }
  // Pillarboxed (bars left & right)
  const height = containerHeight;
  const width = containerHeight * videoAspect;
  return { x: (containerWidth - width) / 2, y: 0, width, height };
}

const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);

/**
 * Maps browser clientX/clientY over a canvas element's bounding rect to normalized [0,1] video coordinates,
 * accounting for letterboxing/pillarboxing and CSS scaling.
 */
export function mapClientPointToNormalized(
  clientX: number,
  clientY: number,
  rect: Rect,
  videoWidth: number,
  videoHeight: number,
): { x: number; y: number; inside: boolean } | null {
  const fitted = computeFittedRect(rect.width, rect.height, videoWidth, videoHeight);
  if (fitted.width <= 0 || fitted.height <= 0) return null;
  const rawX = (clientX - rect.left - fitted.x) / fitted.width;
  const rawY = (clientY - rect.top - fitted.y) / fitted.height;
  const inside = rawX >= 0 && rawX <= 1 && rawY >= 0 && rawY <= 1;
  return { x: clamp01(rawX), y: clamp01(rawY), inside };
}

// ---- Multi-touch pointer slot tracker (browser pointerId -> protocol slot 0..9) --------------------------------

export type ActivePointer = {
  p: number;
  x: number;
  y: number;
};

export class PointerSlotTracker {
  #byBrowserId = new Map<number, ActivePointer>();
  #usedSlots = new Set<number>();

  get size(): number {
    return this.#byBrowserId.size;
  }

  has(browserPointerId: number): boolean {
    return this.#byBrowserId.has(browserPointerId);
  }

  down(browserPointerId: number, x: number, y: number): ActivePointer | null {
    const existing = this.#byBrowserId.get(browserPointerId);
    if (existing) {
      existing.x = clamp01(x);
      existing.y = clamp01(y);
      return { ...existing };
    }
    let slot = -1;
    for (let i = 0; i < MAX_POINTER_SLOTS; i++) {
      if (!this.#usedSlots.has(i)) {
        slot = i;
        break;
      }
    }
    if (slot < 0) return null;
    const entry: ActivePointer = { p: slot, x: clamp01(x), y: clamp01(y) };
    this.#byBrowserId.set(browserPointerId, entry);
    this.#usedSlots.add(slot);
    return { ...entry };
  }

  move(browserPointerId: number, x: number, y: number): ActivePointer | null {
    const entry = this.#byBrowserId.get(browserPointerId);
    if (!entry) return null;
    entry.x = clamp01(x);
    entry.y = clamp01(y);
    return { ...entry };
  }

  up(browserPointerId: number, x?: number, y?: number): ActivePointer | null {
    const entry = this.#byBrowserId.get(browserPointerId);
    if (!entry) return null;
    if (typeof x === "number" && Number.isFinite(x)) entry.x = clamp01(x);
    if (typeof y === "number" && Number.isFinite(y)) entry.y = clamp01(y);
    this.#byBrowserId.delete(browserPointerId);
    this.#usedSlots.delete(entry.p);
    return { ...entry };
  }

  releaseAll(): ActivePointer[] {
    const out = [...this.#byBrowserId.values()].map((e) => ({ ...e }));
    this.#byBrowserId.clear();
    this.#usedSlots.clear();
    return out;
  }
}

// ---- Keyboard mapping & text chunking ---------------------------------------------------------------------------

const META_SHIFT_ON = 1;
const META_ALT_ON = 2;
const META_CTRL_ON = 4096;

const SPECIAL_KEY_MAP: Readonly<Record<string, string>> = {
  Enter: "enter",
  Backspace: "del",
  Delete: "forward_del",
  ArrowUp: "dpad_up",
  ArrowDown: "dpad_down",
  ArrowLeft: "dpad_left",
  ArrowRight: "dpad_right",
  Home: "move_home",
  End: "move_end",
  PageUp: "page_up",
  PageDown: "page_down",
  " ": "space",
};

export type KeyDecision =
  | { action: "exit_focus" }
  | { action: "passthrough" }
  | { action: "send"; msg: ClientInputMessage };

/**
 * Maps a DOM keyboard event while the phone screen has focus.
 * - Tab ALWAYS passes through so keyboard focus is never trapped.
 * - Escape ALWAYS exits screen focus so the user has an immediate keyboard exit.
 */
export function mapKeyboardEventToInput(ev: {
  key: string;
  ctrlKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
}): KeyDecision {
  if (ev.isComposing) return { action: "passthrough" };
  if (ev.key === "Tab") return { action: "passthrough" };
  if (ev.key === "Escape") return { action: "exit_focus" };

  // Never hijack OS/browser Meta shortcuts (Cmd+R, Cmd+L, etc.)
  if (ev.metaKey) return { action: "passthrough" };

  const meta =
    (ev.shiftKey ? META_SHIFT_ON : 0) |
    (ev.altKey ? META_ALT_ON : 0) |
    (ev.ctrlKey ? META_CTRL_ON : 0);

  const named = SPECIAL_KEY_MAP[ev.key];
  if (named) {
    return {
      action: "send",
      msg: meta ? { t: "key", key: named, meta } : { t: "key", key: named },
    };
  }

  // Ctrl+<letter> (e.g. Ctrl+A, Ctrl+C, Ctrl+V, Ctrl+Z) -> Android KEYCODE_A(29)..KEYCODE_Z(54)
  if (ev.ctrlKey && !ev.altKey && ev.key.length === 1) {
    const lower = ev.key.toLowerCase();
    const code = lower.charCodeAt(0);
    if (code >= 97 && code <= 122) {
      return {
        action: "send",
        msg: { t: "key", code: 29 + (code - 97), meta },
      };
    }
  }

  // Single printable character without Ctrl/Alt -> inject text
  if (!ev.ctrlKey && !ev.altKey && ev.key.length === 1) {
    const cleaned = ev.key.replace(CONTROL_CHARS_RE, "");
    if (cleaned.length > 0) {
      return { action: "send", msg: { t: "text", s: cleaned } };
    }
  }

  return { action: "passthrough" };
}

const utf8Encoder = new TextEncoder();

/**
 * Strips disallowed control characters and splits text into UTF-8 chunks <= maxBytes
 * without splitting multi-byte code points or surrogate pairs.
 */
export function splitTextChunks(text: string, maxBytes: number = DEFAULT_MAX_TEXT_BYTES): string[] {
  const limit = Math.max(4, Math.min(10_000, Math.floor(maxBytes)));
  const cleaned = text.replace(CONTROL_CHARS_RE, "");
  if (!cleaned) return [];
  const chunks: string[] = [];
  let current = "";
  let currentBytes = 0;
  for (const ch of cleaned) {
    const chBytes = utf8Encoder.encode(ch).byteLength;
    if (chBytes > limit) continue;
    if (currentBytes + chBytes > limit) {
      if (current) chunks.push(current);
      current = ch;
      currentBytes = chBytes;
    } else {
      current += ch;
      currentBytes += chBytes;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

// ---- Video frame decode decision (keyframe gating & queue pressure) ---------------------------------------------

export type DecodeDecision =
  | { action: "decode"; chunkType: "key" | "delta"; nextWaitingKey: boolean }
  | { action: "drop"; nextWaitingKey: boolean };

/**
 * Decides whether an incoming H.264 access unit should be submitted to WebCodecs VideoDecoder.
 * - Drops delta frames until a keyframe arrives.
 * - Under decode queue pressure, drops deltas and waits for the next keyframe before resuming.
 */
export function decideVideoFrameDecode(opts: {
  keyframe: boolean;
  waitingForKey: boolean;
  decodeQueueSize: number;
  maxQueueSize?: number;
}): DecodeDecision {
  const maxQueue = opts.maxQueueSize ?? MAX_DECODE_QUEUE_SIZE;
  if (opts.waitingForKey && !opts.keyframe) {
    return { action: "drop", nextWaitingKey: true };
  }
  if (opts.decodeQueueSize >= maxQueue) {
    if (!opts.keyframe) {
      return { action: "drop", nextWaitingKey: true };
    }
    if (opts.decodeQueueSize >= maxQueue * 2) {
      return { action: "drop", nextWaitingKey: true };
    }
  }
  return {
    action: "decode",
    chunkType: opts.keyframe ? "key" : "delta",
    nextWaitingKey: opts.keyframe ? false : opts.waitingForKey,
  };
}

// ---- Reconnect backoff & error classification -------------------------------------------------------------------

export const RECONNECT_BACKOFF_MS = [1000, 2000, 4000, 8000, 15_000] as const;
export const MAX_RECONNECT_ATTEMPTS = 6;

export const SDK_MISSING_MESSAGE =
  "The Android SDK isn't installed on this computer yet. VibeSquad needs it to run an emulator or talk to a phone. Install it, then press Check again.";

const TOOLS_MISSING_CODES = new Set([
  "SDK_NOT_INSTALLED",
  "ADB_NOT_FOUND",
  "SCRCPY_NOT_INSTALLED",
  "NO_ADB",
  "NO_SDK",
  "HOST_UNAVAILABLE",
]);

const PERMANENT_ENDED_REASONS = new Set([
  "SDK_NOT_INSTALLED",
  "SCRCPY_NOT_INSTALLED",
  "ADB_NOT_FOUND",
  "BAD_STREAM",
  "NO_VIEWERS",
  "STOPPED",
  "EMULATOR_STOPPING",
]);

export function nextReconnectDelayMs(attempt: number): number | null {
  if (!Number.isInteger(attempt) || attempt < 0 || attempt >= MAX_RECONNECT_ATTEMPTS) return null;
  const idx = Math.min(attempt, RECONNECT_BACKOFF_MS.length - 1);
  return RECONNECT_BACKOFF_MS[idx];
}

export function classifyHttpFailure(status: number, code?: string): {
  phase: PanePhase;
  reconnectable: boolean;
  label: string;
} {
  if (status === 401 || status === 403) {
    return {
      phase: "auth_refused",
      reconnectable: false,
      label: status === 401 ? "Sign in on this PC or pair an owner device to view the phone." : "Device control is owner-only and unavailable over the relay.",
    };
  }
  if (status === 503 && code === "TEARDOWN_FAILED") {
    return {
      phase: "stuck",
      reconnectable: false,
      label: "The previous phone stream did not finish closing. Reset it to reconnect.",
    };
  }
  if (code && TOOLS_MISSING_CODES.has(code)) {
    return {
      phase: "tools_missing",
      reconnectable: false,
      label: SDK_MISSING_MESSAGE,
    };
  }
  if (status === 404) {
    return {
      phase: "no_device",
      reconnectable: false,
      label: "That device is no longer online.",
    };
  }
  if (status === 409) {
    return {
      phase: "reconnecting",
      reconnectable: true,
      label: "Device is busy or still shutting down the previous stream.",
    };
  }
  return {
    phase: "reconnecting",
    reconnectable: true,
    label: status >= 500 ? "Device host is temporarily unavailable." : `Could not start stream (HTTP ${status}).`,
  };
}

/**
 * Classifies a failed GET /list response. Never returns a reconnecting phase because /list has no retry timer.
 */
export function classifyListFailure(status: number, code?: string): {
  phase: PanePhase;
  reconnectable: false;
  label: string;
} {
  const info = classifyHttpFailure(status, code);
  if (info.phase === "reconnecting") {
    return {
      phase: "ended",
      reconnectable: false,
      label: status >= 500
        ? "Could not reach the device service. Press Check again."
        : "Could not load the device list. Press Check again.",
    };
  }
  return {
    phase: info.phase,
    reconnectable: false,
    label: info.label,
  };
}

/** Plain-language guidance when /list returns no online devices. */
export function describeNoOnlineDevice(devices: DeviceInfo[], practice?: PracticePhoneStatus | null): string {
  if (devices.some((d) => d.state === "unauthorized")) {
    return "A phone is connected, but USB debugging isn't authorized yet. Unlock the phone, accept the prompt, then press Check again.";
  }
  if (devices.length > 0) {
    return "A device is listed, but it is offline. Reconnect the cable or restart the emulator, then press Check again.";
  }
  if (practice?.configured && practice?.canStart) {
    return "No phone is running. Press Start practice phone (takes a few minutes), or plug in a phone.";
  }
  return "No phone is running. Plug in a phone.";
}

const RAW_CODE_PREFIX_RE = /^[A-Z][A-Z0-9_]{2,}:\s*/;
const RAW_CODE_ONLY_RE = /^[A-Z][A-Z0-9_]{2,}$/;

/** Formats a server protocol error for display without exposing raw internal error codes. */
export function formatServerError(code: string, message: string): string {
  switch (code) {
    case "VIEW_ONLY":
      return "Claim control before sending input.";
    case "TEARDOWN_FAILED":
      return "The previous phone stream did not finish closing. Reset it to reconnect.";
    case "RATE_LIMITED":
      return "Input was sent too fast. Try again in a moment.";
    case "BAD_INPUT":
      return "That input could not be sent to the device.";
    case "CONTROL_HELD":
      return "Another viewer currently has control.";
    default: {
      const cleaned = sanitizePlainText(message, 200).replace(RAW_CODE_PREFIX_RE, "").trim();
      if (!cleaned || RAW_CODE_ONLY_RE.test(cleaned)) {
        return "The phone stream reported an error.";
      }
      return cleaned;
    }
  }
}

/** Formats a stream-ended reason as plain English without raw codes. */
export function formatEndedReason(reason?: string | null): string {
  switch (reason) {
    case "SDK_NOT_INSTALLED":
    case "ADB_NOT_FOUND":
    case "SCRCPY_NOT_INSTALLED":
      return SDK_MISSING_MESSAGE;
    case "TEARDOWN_FAILED":
      return "The phone stream did not finish closing. Reset it to reconnect.";
    case "STOPPED":
      return "The stream was stopped.";
    case "EMULATOR_STOPPING":
      return "The practice phone is stopping.";
    case "VIDEO_CLOSED":
      return "The video feed closed.";
    case "NO_VIEWERS":
      return "The stream closed because no viewers remained.";
    case "BAD_STREAM":
      return "The video stream ended unexpectedly.";
    default:
      return "The phone stream ended.";
  }
}

export function shouldAutoReconnect(opts: {
  stationClosed: boolean;
  userDisconnected: boolean;
  httpStatus?: number;
  errorCode?: string;
  endedReason?: string;
  wsCloseCode?: number;
  attempt: number;
}): boolean {
  if (opts.stationClosed || opts.userDisconnected) return false;
  if (opts.httpStatus === 401 || opts.httpStatus === 403 || opts.httpStatus === 404) return false;
  if (opts.errorCode === "TEARDOWN_FAILED") return false;
  if (opts.errorCode && TOOLS_MISSING_CODES.has(opts.errorCode)) return false;
  if (opts.endedReason && PERMANENT_ENDED_REASONS.has(opts.endedReason)) return false;
  if (opts.wsCloseCode === 1008 || opts.wsCloseCode === 4001 || opts.wsCloseCode === 4003) return false;
  return nextReconnectDelayMs(opts.attempt) !== null;
}

/** Human-readable device label (plain text only, never raw HTML). */
export function formatDeviceLabel(device: DeviceInfo, streamName?: string | null): string {
  const kind = device.kind === "emulator" ? "Emulator" : device.kind === "phone" ? "Phone" : device.kind;
  const suffix = device.id.slice(-6);
  if (streamName) return `${streamName} (${kind})`;
  return `${kind} · ${suffix}`;
}

// ---- Practice phone start/stop state & formatting ---------------------------------------------------------------

export const PRACTICE_POLL_INTERVAL_MS = 1000;

export type PracticePhoneState = "idle" | "starting" | "running" | "stopping" | "stop_failed" | "failed";

export type PracticePhoneStatus = {
  configured: boolean;
  state: PracticePhoneState;
  deviceId: string | null;
  startedAt: number | null;
  elapsedMs: number | null;
  canStart: boolean;
  canCancel?: boolean;
  canStop: boolean;
  stopUnavailableReason: string | null;
  error: string | null;
  errorCode: string | null;
  unconfirmed: boolean;
  lastEvent: "stopped" | "exited" | null;
  notSetUpReason: string | null;
};

const PRACTICE_STATES = new Set<PracticePhoneState>(["idle", "starting", "running", "stopping", "stop_failed", "failed"]);

/** Validates GET/POST /__vibesquad/device/practice* responses as untrusted JSON. */
export function parsePracticeStatusResponse(raw: unknown): PracticePhoneStatus | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.configured !== "boolean") return null;
  if (typeof o.state !== "string" || !PRACTICE_STATES.has(o.state as PracticePhoneState)) return null;
  const state = o.state as PracticePhoneState;
  const deviceId = isValidDeviceId(o.deviceId) ? o.deviceId : null;
  const startedAt = typeof o.startedAt === "number" && Number.isFinite(o.startedAt) ? o.startedAt : null;
  const elapsedMs = typeof o.elapsedMs === "number" && Number.isFinite(o.elapsedMs) && o.elapsedMs >= 0 ? o.elapsedMs : null;
  const stopUnavailableReason = typeof o.stopUnavailableReason === "string" ? sanitizePlainText(o.stopUnavailableReason, 200) || null : null;
  const error = typeof o.error === "string" ? sanitizePlainText(o.error, 240) || null : null;
  const errorCode = typeof o.errorCode === "string" ? sanitizePlainText(o.errorCode, 48) || null : null;
  const lastEvent = o.lastEvent === "stopped" || o.lastEvent === "exited" ? o.lastEvent : null;
  const notSetUpReason = typeof o.notSetUpReason === "string" ? sanitizePlainText(o.notSetUpReason, 48) || null : null;
  return {
    configured: o.configured,
    state,
    deviceId,
    startedAt,
    elapsedMs,
    canStart: o.canStart === true,
    canCancel: typeof o.canCancel === "boolean" ? o.canCancel : state === "starting",
    canStop: o.canStop === true,
    stopUnavailableReason,
    error,
    errorCode,
    unconfirmed: o.unconfirmed === true,
    lastEvent,
    notSetUpReason,
  };
}

export function shouldPollPractice(status: PracticePhoneStatus | null): boolean {
  return status?.state === "starting" || status?.state === "stopping";
}

export function formatPracticeElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor((Number.isFinite(ms) ? ms : 0) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${min}m ${String(sec).padStart(2, "0")}s`;
}

export function shouldShowPracticeStart(
  status: PracticePhoneStatus | null,
  onlineCount: number,
  panePhase: PanePhase,
): boolean {
  if (!status || !status.configured || !status.canStart) return false;
  if (onlineCount > 0) return false;
  return panePhase === "no_device" || panePhase === "ended";
}

export function shouldShowPracticeCancel(
  status: PracticePhoneStatus | null,
  onlineCount: number,
  panePhase: PanePhase,
): boolean {
  if (!status || !status.configured || status.state !== "starting" || status.canCancel === false) return false;
  if (onlineCount > 0) return false;
  return panePhase === "no_device" || panePhase === "ended";
}

export function shouldShowPracticeStop(
  status: PracticePhoneStatus | null,
  selectedId: string,
): boolean {
  if (!status) return false;
  if (!status.canStop && status.state !== "stopping" && status.state !== "stop_failed") return false;
  if (!selectedId) return true;
  return status.deviceId !== null && status.deviceId === selectedId;
}

export function describePracticeNotSetUp(_status: PracticePhoneStatus): string {
  return "The practice phone isn't set up on this server yet. Ask the coordinator in chat to set it up.";
}

/** Normalizes server error text so "Press Stop ..." matches the visible Stop button label. */
export function formatPracticeError(message: string, stopLabel: "Stop practice phone" | "Stop phone" = "Stop practice phone"): string {
  return message.replace(/\b([Pp])ress Stop(?:\s+practice\s+phone|\s+phone)?(?=\s+to\s+(?:try again|clear it)\b)/g, `$1ress ${stopLabel}`);
}
