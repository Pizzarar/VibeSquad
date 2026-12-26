import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildStreamWsUrl,
  buildWsProtocols,
  checkWebCodecsSupport,
  classifyHttpFailure,
  classifyListFailure,
  computeFittedRect,
  decideVideoFrameDecode,
  describeNoOnlineDevice,
  FLAG_KEYFRAME,
  formatDeviceLabel,
  formatEndedReason,
  formatPracticeError,
  formatServerError,
  isValidDeviceId,
  mapClientPointToNormalized,
  mapKeyboardEventToInput,
  MAX_DECODE_QUEUE_SIZE,
  MAX_RECONNECT_ATTEMPTS,
  nextReconnectDelayMs,
  parseDeviceListResponse,
  parseServerMessage,
  parseSessionResponse,
  parseVideoFrame,
  PointerSlotTracker,
  SDK_MISSING_MESSAGE,
  shouldAutoReconnect,
  splitTextChunks,
  VIDEO_FRAME_KIND,
  WS_PROTOCOL,
} from "../src/phonePaneLogic.ts";

test("buildStreamWsUrl uses same-origin ws/wss, no query string, and validates device id", () => {
  assert.equal(
    buildStreamWsUrl({ protocol: "http:", host: "127.0.0.1:4180" }, "dev_fakeemulator01"),
    "ws://127.0.0.1:4180/__vibesquad/device/dev_fakeemulator01/stream",
  );
  assert.equal(
    buildStreamWsUrl({ protocol: "https:", host: "forge.tailnet:4180" }, "dev_abc12345"),
    "wss://forge.tailnet:4180/__vibesquad/device/dev_abc12345/stream",
  );
  assert.throws(() => buildStreamWsUrl({ protocol: "http:", host: "127.0.0.1:4180" }, "../etc/passwd"));
  assert.throws(() => buildStreamWsUrl({ protocol: "http:", host: "127.0.0.1:4180" }, "dev_abc?token=123"));
  assert.throws(() => buildStreamWsUrl({ protocol: "file:", host: "localhost" }, "dev_fakeemulator01"));
  assert.equal(isValidDeviceId("dev_fakeemulator01"), true);
  assert.equal(isValidDeviceId("bad_id"), false);
});

test("buildWsProtocols encodes single-use token in Sec-WebSocket-Protocol only", () => {
  const token = "AbCdEf0123456789_abcdefghijklmno"; // gitleaks:allow
  assert.deepEqual(buildWsProtocols(token), [WS_PROTOCOL, `vs-token.${token}`]);
  assert.throws(() => buildWsProtocols("short"));
  assert.throws(() => buildWsProtocols("bad token with spaces 0123456789"));
  assert.throws(() => buildWsProtocols(token, "wrong.v1"));
});

test("parseVideoFrame validates header, kind, keyframe flag, big-endian pts, and payload", () => {
  const payload = new Uint8Array([0, 0, 0, 1, 0x65, 0x88]);
  const buf = new Uint8Array(10 + payload.length);
  buf[0] = VIDEO_FRAME_KIND;
  buf[1] = FLAG_KEYFRAME;
  new DataView(buf.buffer).setBigUint64(2, 123_456_789n, false);
  buf.set(payload, 10);

  const parsed = parseVideoFrame(buf.buffer);
  assert.ok(parsed);
  assert.equal(parsed.kind, 1);
  assert.equal(parsed.keyframe, true);
  assert.equal(parsed.pts, 123_456_789);
  assert.deepEqual([...parsed.data], [...payload]);

  // Delta frame
  buf[1] = 0;
  assert.equal(parseVideoFrame(buf)?.keyframe, false);

  // Wrong kind, truncated, empty payload
  buf[0] = 2;
  assert.equal(parseVideoFrame(buf), null);
  assert.equal(parseVideoFrame(new Uint8Array(10)), null);
  assert.equal(parseVideoFrame(new Uint8Array(4)), null);
});

test("parseServerMessage validates all protocol v1 message types and rejects malformed/hostile input", () => {
  assert.deepEqual(
    parseServerMessage(JSON.stringify({ t: "hello", v: 1, deviceId: "dev_fake01", viewer: "v1", maxTextBytes: 300, inputRate: 300 })),
    { t: "hello", v: 1, deviceId: "dev_fake01", viewer: "v1", maxTextBytes: 300, inputRate: 300 },
  );
  assert.deepEqual(
    parseServerMessage(JSON.stringify({ t: "config", codec: "avc1.42C01E", width: 144, height: 256, name: "VS Fake\x00Phone" })),
    { t: "config", codec: "avc1.42C01E", width: 144, height: 256, name: "VS Fake Phone" },
  );
  assert.deepEqual(parseServerMessage(JSON.stringify({ t: "role", role: "controller" })), { t: "role", role: "controller" });
  assert.deepEqual(parseServerMessage(JSON.stringify({ t: "controller", held: true, you: false })), { t: "controller", held: true, you: false });
  assert.deepEqual(parseServerMessage(JSON.stringify({ t: "error", code: "VIEW_ONLY", message: "claim control first" })), { t: "error", code: "VIEW_ONLY", message: "claim control first" });
  assert.deepEqual(parseServerMessage(JSON.stringify({ t: "ended", reason: "VIDEO_CLOSED" })), { t: "ended", reason: "VIDEO_CLOSED" });
  assert.deepEqual(parseServerMessage(JSON.stringify({ t: "pong", id: 7 })), { t: "pong", id: 7 });

  // Rejects bad codecs, out-of-bounds dimensions, bad roles, non-objects, bad JSON
  assert.equal(parseServerMessage(JSON.stringify({ t: "config", codec: "vp8", width: 144, height: 256 })), null);
  assert.equal(parseServerMessage(JSON.stringify({ t: "config", codec: "avc1.42C01E", width: 99999, height: 256 })), null);
  assert.equal(parseServerMessage(JSON.stringify({ t: "config", codec: "avc1.42C01E", width: 4, height: 256 })), null);
  assert.equal(parseServerMessage(JSON.stringify({ t: "role", role: "admin" })), null);
  assert.equal(parseServerMessage(JSON.stringify({ t: "hello", v: 2, deviceId: "dev_fake01" })), null);
  assert.equal(parseServerMessage("not-json"), null);
  assert.equal(parseServerMessage("[]"), null);
  assert.equal(parseServerMessage(JSON.stringify({ t: "unknown" })), null);
});

test("parseDeviceListResponse and parseSessionResponse filter untrusted shapes", () => {
  const list = parseDeviceListResponse({
    devices: [
      { id: "dev_fakeemulator01", kind: "emulator", state: "device" },
      { id: "bad-id", kind: "phone", state: "device" },
      { id: "dev_phone02", kind: "phone\n<script>", state: "offline" },
    ],
    fake: true,
  });
  assert.deepEqual(list, {
    devices: [
      { id: "dev_fakeemulator01", kind: "emulator", state: "device" },
      { id: "dev_phone02", kind: "phone <script>", state: "offline" },
    ],
    fake: true,
  });
  assert.equal(parseDeviceListResponse({ devices: "nope" }), null);

  const sess = parseSessionResponse({ token: "AbCdEf0123456789_abcdefghijklmno", protocol: WS_PROTOCOL, expiresInMs: 30000 }); // gitleaks:allow
  assert.equal(sess?.token, "AbCdEf0123456789_abcdefghijklmno"); // gitleaks:allow
  assert.equal(parseSessionResponse({ token: "bad", protocol: WS_PROTOCOL }), null);
});

test("computeFittedRect and mapClientPointToNormalized handle pillarbox, letterbox, and rotation", () => {
  // Portrait video (144x256, aspect 0.5625) inside square 400x400 container -> pillarboxed
  const fittedPillar = computeFittedRect(400, 400, 144, 256);
  assert.equal(fittedPillar.height, 400);
  assert.equal(fittedPillar.width, 225);
  assert.equal(fittedPillar.x, 87.5);
  assert.equal(fittedPillar.y, 0);

  const rect = { left: 100, top: 50, width: 400, height: 400 };
  // Center of video
  const center = mapClientPointToNormalized(100 + 200, 50 + 200, rect, 144, 256);
  assert.deepEqual(center, { x: 0.5, y: 0.5, inside: true });
  // Left pillarbox bar (outside video -> clamped to x=0, inside=false)
  const leftBar = mapClientPointToNormalized(100 + 10, 50 + 200, rect, 144, 256);
  assert.equal(leftBar?.x, 0);
  assert.equal(leftBar?.inside, false);

  // Rotated to landscape (256x144) inside square 400x400 -> letterboxed
  const fittedLetter = computeFittedRect(400, 400, 256, 144);
  assert.equal(fittedLetter.width, 400);
  assert.equal(fittedLetter.height, 225);
  assert.equal(fittedLetter.x, 0);
  assert.equal(fittedLetter.y, 87.5);

  const topEdge = mapClientPointToNormalized(100 + 400, 50 + 87.5, rect, 256, 144);
  assert.deepEqual(topEdge, { x: 1, y: 0, inside: true });
});

test("PointerSlotTracker maps multitouch pinch pointers to slots 0..9 and releases all cleanly", () => {
  const tracker = new PointerSlotTracker();
  const p1 = tracker.down(42, 0.2, 0.3);
  const p2 = tracker.down(99, 0.8, 0.7);
  assert.deepEqual(p1, { p: 0, x: 0.2, y: 0.3 });
  assert.deepEqual(p2, { p: 1, x: 0.8, y: 0.7 });
  assert.equal(tracker.size, 2);

  assert.deepEqual(tracker.move(42, 0.3, 0.4), { p: 0, x: 0.3, y: 0.4 });
  const released = tracker.releaseAll();
  assert.deepEqual(released, [
    { p: 0, x: 0.3, y: 0.4 },
    { p: 1, x: 0.8, y: 0.7 },
  ]);
  assert.equal(tracker.size, 0);

  // Slot 0 is reusable after release
  assert.equal(tracker.down(77, 0.5, 0.5)?.p, 0);
  assert.deepEqual(tracker.up(77, 0.6, 0.6), { p: 0, x: 0.6, y: 0.6 });
  assert.equal(tracker.up(77), null);
});

test("mapKeyboardEventToInput never traps Tab/Escape and maps typing, nav keys, and Ctrl shortcuts", () => {
  assert.deepEqual(mapKeyboardEventToInput({ key: "Tab" }), { action: "passthrough" });
  assert.deepEqual(mapKeyboardEventToInput({ key: "Escape" }), { action: "exit_focus" });
  assert.deepEqual(mapKeyboardEventToInput({ key: "r", metaKey: true }), { action: "passthrough" });
  assert.deepEqual(mapKeyboardEventToInput({ key: "a" }), { action: "send", msg: { t: "text", s: "a" } });
  assert.deepEqual(mapKeyboardEventToInput({ key: "Enter" }), { action: "send", msg: { t: "key", key: "enter" } });
  assert.deepEqual(mapKeyboardEventToInput({ key: "Backspace" }), { action: "send", msg: { t: "key", key: "del" } });
  assert.deepEqual(mapKeyboardEventToInput({ key: "ArrowLeft" }), { action: "send", msg: { t: "key", key: "dpad_left" } });
  assert.deepEqual(mapKeyboardEventToInput({ key: "a", ctrlKey: true }), { action: "send", msg: { t: "key", code: 29, meta: 4096 } });
  assert.deepEqual(mapKeyboardEventToInput({ key: "Process", isComposing: true }), { action: "passthrough" });
});

test("splitTextChunks strips control chars and splits multi-byte UTF-8 without breaking code points", () => {
  assert.deepEqual(splitTextChunks("hello\x00world", 300), ["helloworld"]);
  assert.deepEqual(splitTextChunks("😀😀😀", 8), ["😀😀", "😀"]);
  assert.deepEqual(splitTextChunks("", 300), []);
});

test("reconnect backoff and failure classification stop on auth refusals, stuck leases, and closed station", () => {
  assert.equal(nextReconnectDelayMs(0), 1000);
  assert.equal(nextReconnectDelayMs(4), 15_000);
  assert.equal(nextReconnectDelayMs(5), 15_000);
  assert.equal(nextReconnectDelayMs(MAX_RECONNECT_ATTEMPTS), null);

  assert.equal(classifyHttpFailure(401).phase, "auth_refused");
  assert.equal(classifyHttpFailure(403).phase, "auth_refused");
  assert.equal(classifyHttpFailure(503, "TEARDOWN_FAILED").phase, "stuck");
  assert.equal(classifyHttpFailure(503, "ADB_NOT_FOUND").phase, "tools_missing");
  assert.equal(classifyHttpFailure(503, "SDK_NOT_INSTALLED").phase, "tools_missing");
  assert.equal(classifyHttpFailure(503, "SDK_NOT_INSTALLED").label, SDK_MISSING_MESSAGE);
  assert.equal(classifyHttpFailure(404).phase, "no_device");

  // U-M1: failed /list must never return reconnecting
  assert.equal(classifyListFailure(503, "SDK_NOT_INSTALLED").phase, "tools_missing");
  assert.equal(classifyListFailure(503, "SDK_NOT_INSTALLED").label, SDK_MISSING_MESSAGE);
  assert.equal(classifyListFailure(503, "HOST_ERROR").phase, "ended");
  assert.equal(classifyListFailure(500).phase, "ended");
  assert.equal(classifyListFailure(409).phase, "ended");
  assert.equal(classifyListFailure(401).phase, "auth_refused");

  assert.equal(shouldAutoReconnect({ stationClosed: true, userDisconnected: false, attempt: 0 }), false);
  assert.equal(shouldAutoReconnect({ stationClosed: false, userDisconnected: true, attempt: 0 }), false);
  assert.equal(shouldAutoReconnect({ stationClosed: false, userDisconnected: false, httpStatus: 401, attempt: 0 }), false);
  assert.equal(shouldAutoReconnect({ stationClosed: false, userDisconnected: false, httpStatus: 403, attempt: 0 }), false);
  assert.equal(shouldAutoReconnect({ stationClosed: false, userDisconnected: false, errorCode: "TEARDOWN_FAILED", attempt: 0 }), false);
  assert.equal(shouldAutoReconnect({ stationClosed: false, userDisconnected: false, wsCloseCode: 1008, attempt: 0 }), false);
  assert.equal(shouldAutoReconnect({ stationClosed: false, userDisconnected: false, attempt: 0 }), true);
  assert.equal(shouldAutoReconnect({ stationClosed: false, userDisconnected: false, attempt: MAX_RECONNECT_ATTEMPTS }), false);
});

test("checkWebCodecsSupport and formatDeviceLabel report plain messages", () => {
  assert.equal(checkWebCodecsSupport({ isSecureContext: false, VideoDecoder: () => {}, EncodedVideoChunk: () => {} }).supported, false);
  assert.equal(checkWebCodecsSupport({ isSecureContext: true }).supported, false);
  assert.equal(checkWebCodecsSupport({ isSecureContext: true, VideoDecoder: () => {}, EncodedVideoChunk: () => {} }).supported, true);
  assert.equal(formatDeviceLabel({ id: "dev_fakeemulator01", kind: "emulator", state: "device" }, "VS Fake Phone"), "VS Fake Phone (Emulator)");
  assert.equal(formatDeviceLabel({ id: "dev_fakeemulator01", kind: "emulator", state: "device" }), "Emulator · ator01");
});

test("R-L1: decideVideoFrameDecode gates deltas on keyframes and drops deltas under queue pressure until next keyframe", () => {
  // 1. Delta before a keyframe is dropped
  const beforeKey = decideVideoFrameDecode({ keyframe: false, waitingForKey: true, decodeQueueSize: 0 });
  assert.deepEqual(beforeKey, { action: "drop", nextWaitingKey: true });

  // 2. First keyframe is decoded as "key" and clears waitingForKey
  const firstKey = decideVideoFrameDecode({ keyframe: true, waitingForKey: beforeKey.nextWaitingKey, decodeQueueSize: 0 });
  assert.deepEqual(firstKey, { action: "decode", chunkType: "key", nextWaitingKey: false });

  // 3. Delta after a keyframe is submitted as "delta"
  const afterKey = decideVideoFrameDecode({ keyframe: false, waitingForKey: firstKey.nextWaitingKey, decodeQueueSize: 0 });
  assert.deepEqual(afterKey, { action: "decode", chunkType: "delta", nextWaitingKey: false });

  // 4. Under queue pressure, delta is dropped and waitingForKey becomes true
  const pressuredDelta = decideVideoFrameDecode({
    keyframe: false,
    waitingForKey: afterKey.nextWaitingKey,
    decodeQueueSize: MAX_DECODE_QUEUE_SIZE,
  });
  assert.deepEqual(pressuredDelta, { action: "drop", nextWaitingKey: true });

  // 5. Subsequent delta even after queue drains stays dropped until a keyframe arrives
  const deltaWhileRecovering = decideVideoFrameDecode({
    keyframe: false,
    waitingForKey: pressuredDelta.nextWaitingKey,
    decodeQueueSize: 0,
  });
  assert.deepEqual(deltaWhileRecovering, { action: "drop", nextWaitingKey: true });

  // 6. Keyframe resumes decoding and allows subsequent deltas again
  const recoveryKey = decideVideoFrameDecode({
    keyframe: true,
    waitingForKey: deltaWhileRecovering.nextWaitingKey,
    decodeQueueSize: MAX_DECODE_QUEUE_SIZE,
  });
  assert.deepEqual(recoveryKey, { action: "decode", chunkType: "key", nextWaitingKey: false });
  const resumedDelta = decideVideoFrameDecode({
    keyframe: false,
    waitingForKey: recoveryKey.nextWaitingKey,
    decodeQueueSize: 0,
  });
  assert.deepEqual(resumedDelta, { action: "decode", chunkType: "delta", nextWaitingKey: false });

  // 7. Extreme queue pressure drops even keyframes and sets nextWaitingKey=true even when previously decoded (S-L2)
  const extremeKeyWhileWaiting = decideVideoFrameDecode({
    keyframe: true,
    waitingForKey: true,
    decodeQueueSize: MAX_DECODE_QUEUE_SIZE * 2,
  });
  assert.deepEqual(extremeKeyWhileWaiting, { action: "drop", nextWaitingKey: true });
  const extremeKeyWhileStreaming = decideVideoFrameDecode({
    keyframe: true,
    waitingForKey: false,
    decodeQueueSize: MAX_DECODE_QUEUE_SIZE * 2,
  });
  assert.deepEqual(extremeKeyWhileStreaming, { action: "drop", nextWaitingKey: true });
});

test("U-m1 & U-m5: plain no-device guidance and no raw error/ended codes in visible strings", () => {
  const emptyMsg = describeNoOnlineDevice([]);
  assert.equal(emptyMsg, "No phone is running. Plug in a phone.");
  const startMsg = describeNoOnlineDevice([], {
    configured: true, state: "idle", deviceId: null, startedAt: null, elapsedMs: null,
    canStart: true, canStop: false, stopUnavailableReason: null, error: null, errorCode: null,
    unconfirmed: false, lastEvent: null, notSetUpReason: null,
  });
  assert.equal(startMsg, "No phone is running. Press Start practice phone (takes a few minutes), or plug in a phone.");
  const unauthMsg = describeNoOnlineDevice([{ id: "dev_phone01", kind: "phone", state: "unauthorized" }]);
  const offlineMsg = describeNoOnlineDevice([{ id: "dev_phone01", kind: "phone", state: "offline" }]);
  assert.notEqual(unauthMsg, emptyMsg);
  assert.notEqual(offlineMsg, emptyMsg);
  assert.notEqual(unauthMsg, offlineMsg);

  assert.equal(formatServerError("VIEW_ONLY", "claim control first").includes("VIEW_ONLY"), false);
  assert.equal(formatServerError("SOME_CODE", "SOME_CODE: something broke"), "something broke");
  assert.equal(formatEndedReason("STOPPED").includes("STOPPED"), false);
  assert.equal(formatEndedReason("SDK_NOT_INSTALLED"), SDK_MISSING_MESSAGE);
});

test("formatPracticeError aligns Press Stop prompts with Stop practice phone button label", () => {
  assert.equal(
    formatPracticeError("The practice phone couldn't be confirmed stopped yet. Press Stop to try again."),
    "The practice phone couldn't be confirmed stopped yet. Press Stop practice phone to try again.",
  );
  assert.equal(
    formatPracticeError("Reset the stream or press Stop to try again."),
    "Reset the stream or press Stop practice phone to try again.",
  );
  assert.equal(
    formatPracticeError("The practice phone went offline. Press Stop to clear it before starting a new one."),
    "The practice phone went offline. Press Stop practice phone to clear it before starting a new one.",
  );
  assert.equal(
    formatPracticeError("The practice phone couldn't be confirmed stopped yet. Press Stop practice phone to try again."),
    "The practice phone couldn't be confirmed stopped yet. Press Stop practice phone to try again.",
  );
  assert.equal(
    formatPracticeError("The practice phone couldn't be confirmed stopped yet. Press Stop to try again.", "Stop phone"),
    "The practice phone couldn't be confirmed stopped yet. Press Stop phone to try again.",
  );
  assert.equal(
    formatPracticeError("The practice phone couldn't be confirmed stopped yet. Press Stop practice phone to try again.", "Stop phone"),
    "The practice phone couldn't be confirmed stopped yet. Press Stop phone to try again.",
  );
});
