// Device stream (@and phone pane, P3 + idea-2868 L2): scrcpy session client, H.264 framing and control-message encoding.
// Implemented live Android device streaming with touch and keyboard control — Thanks to scrcpy by Genymobile (Romain Vimont).
// Implemented the browser decode and input bridge protocol for device streaming — Thanks to ws-scrcpy by NetrisTV.
// Protocol notes are from the scrcpy sources (app/src/demuxer.c, control_msg.c; server DesktopConnection/Streamer), pinned
// to SCRCPY_VERSION. ws-scrcpy was used as a protocol reference only; nothing is vendored.
//
// Device ownership (docs/PLAN_PHONE_STREAM_LEASE_1224.md): the DeviceHost's per-device StreamLease owns the scrcpy server
// child, every adb forward and every socket. DeviceStream is a thin client: host.acquireStreamLease(id) -> lease.start()
// -> {video, control}; lease.stop() is the only teardown. This module never runs adb, never spawns or kills anything,
// never opens a listener and never sees a raw serial.
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const SCRCPY_VERSION = "3.3.1";
export const DEVICE_JAR = "/data/local/tmp/vs-scrcpy-server.jar";
export const defaultScrcpyServerPath = (env = process.env) => env.VS_SCRCPY_SERVER || join(homedir(), ".vibesquad", "tools", "scrcpy", "scrcpy-server");

export class DeviceStreamError extends Error {
  constructor(code, message) { super(message); this.name = "DeviceStreamError"; this.code = code; }
}

// ---- scrcpy video socket demuxer ----------------------------------------------------------------------------------
// Video socket after the dummy byte (read during connect): device meta (64 bytes, NUL-padded UTF-8 name), codec meta
// (u32 codec id, u32 width, u32 height, big-endian), then packets: u64 pts_and_flags (bit 63 = config, bit 62 = key frame,
// low 62 bits = pts in µs) + u32 size + size bytes of Annex-B H.264.
const DEVICE_NAME_LEN = 64;
const CODEC_H264 = 0x68323634; // "h264"
const PACKET_FLAG_CONFIG = 1n << 63n;
const PACKET_FLAG_KEY = 1n << 62n;
const PTS_MASK = PACKET_FLAG_KEY - 1n;
export const MAX_PACKET_BYTES = 16 * 1024 * 1024;
// A config packet is SPS + PPS (tens of bytes in practice). It is parsed (Annex-B split, SPS bit reads) and prepended to
// every keyframe, so it gets a much tighter cap than media packets, checked on the header before the payload is buffered.
export const MAX_CONFIG_BYTES = 64 * 1024;
export const MAX_CONFIG_NALS = 32; // Annex-B NAL units accepted in one config packet
export const MAX_SPS_BYTES = 2048; // SPS bytes read by parseSps (scaling lists included, real SPS are < 100 bytes)
// Sane video dimensions (codec meta and SPS): anything outside is a hostile or broken stream. 8192 keeps the pixel
// coordinates inside the u16 width/height fields of the control messages and the browser decoder's limits.
export const MIN_VIDEO_DIM = 8;
export const MAX_VIDEO_DIM = 8192;
const saneDim = (n) => Number.isInteger(n) && n >= MIN_VIDEO_DIM && n <= MAX_VIDEO_DIM;

export class ScrcpyDemuxer {
  #chunks = []; #len = 0; #stage = "meta"; #need = DEVICE_NAME_LEN; #hdr = null;
  constructor({ maxPacketBytes = MAX_PACKET_BYTES, maxConfigBytes = MAX_CONFIG_BYTES } = {}) { this.maxPacketBytes = maxPacketBytes; this.maxConfigBytes = maxConfigBytes; }
  #take(n) {
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    while (off < n) {
      const c = this.#chunks[0];
      const k = Math.min(c.length, n - off);
      c.copy(out, off, 0, k);
      off += k;
      if (k === c.length) this.#chunks.shift(); else this.#chunks[0] = c.subarray(k);
    }
    this.#len -= n;
    return out;
  }
  /** Feed bytes; returns the events they complete: {type:'meta',name} | {type:'codec',codec,width,height} | {type:'packet',config,key,pts,data}. Throws on a bad stream. */
  push(chunk) {
    if (chunk.length) { this.#chunks.push(chunk); this.#len += chunk.length; }
    const events = [];
    while (this.#len >= this.#need) {
      const b = this.#take(this.#need);
      if (this.#stage === "meta") {
        const z = b.indexOf(0);
        events.push({ type: "meta", name: b.subarray(0, z < 0 ? b.length : z).toString("utf8") });
        this.#stage = "codec"; this.#need = 12;
      } else if (this.#stage === "codec") {
        const id = b.readUInt32BE(0);
        if (id !== CODEC_H264) throw new DeviceStreamError("BAD_STREAM", `unsupported codec id 0x${id.toString(16)}`);
        const width = b.readUInt32BE(4), height = b.readUInt32BE(8);
        if (!saneDim(width) || !saneDim(height)) throw new DeviceStreamError("BAD_STREAM", `bad codec size ${width}x${height}`);
        events.push({ type: "codec", codec: "h264", width, height });
        this.#stage = "header"; this.#need = 12;
      } else if (this.#stage === "header") {
        const ptsFlags = b.readBigUInt64BE(0);
        const size = b.readUInt32BE(8);
        const config = (ptsFlags & PACKET_FLAG_CONFIG) !== 0n;
        if (size === 0 || size > this.maxPacketBytes) throw new DeviceStreamError("BAD_STREAM", `bad packet size ${size}`);
        if (config && size > this.maxConfigBytes) throw new DeviceStreamError("BAD_STREAM", `config packet too big (${size})`);
        this.#hdr = { config, key: (ptsFlags & PACKET_FLAG_KEY) !== 0n, pts: Number(ptsFlags & PTS_MASK) };
        this.#stage = "payload"; this.#need = size;
      } else {
        events.push({ type: "packet", ...this.#hdr, data: b });
        this.#hdr = null; this.#stage = "header"; this.#need = 12;
      }
    }
    return events;
  }
}

/** Inverse of the demuxer, for fakes and tests: one scrcpy media packet. */
export function encodeScrcpyPacket({ config = false, key = false, pts = 0, data }) {
  const h = Buffer.alloc(12);
  let v = BigInt(pts) & PTS_MASK;
  if (config) v |= PACKET_FLAG_CONFIG;
  if (key) v |= PACKET_FLAG_KEY;
  h.writeBigUInt64BE(v, 0);
  h.writeUInt32BE(data.length, 8);
  return Buffer.concat([h, data]);
}
export function encodeScrcpyHeader({ name, width, height }) {
  const meta = Buffer.alloc(DEVICE_NAME_LEN);
  meta.write(String(name).slice(0, DEVICE_NAME_LEN - 1), "utf8");
  const c = Buffer.alloc(12);
  c.writeUInt32BE(CODEC_H264, 0); c.writeUInt32BE(width, 4); c.writeUInt32BE(height, 8);
  return Buffer.concat([meta, c]);
}

// ---- H.264 Annex-B NAL helpers ----------------------------------------------------------------------------------
/**
 * NAL units of an Annex-B buffer: [{type, ref, data}] (data excludes the start code). More than `maxNals` start codes is
 * BAD_STREAM, detected while scanning (before the result array grows past the cap).
 */
export function splitAnnexB(buf, { maxNals = Infinity } = {}) {
  const out = [];
  for (const nal of iterAnnexB(buf)) {
    if (out.length >= maxNals) throw new DeviceStreamError("BAD_STREAM", `more than ${maxNals} NAL units`);
    out.push(nal);
  }
  return out;
}
/** Lazy form of splitAnnexB: yields each NAL as its end is found, keeping no list (a media packet may hold many slices). */
export function* iterAnnexB(buf) {
  let prev = -1; // payload start of the NAL waiting for its end
  const emit = (from, code) => {
    let end = code;
    while (end > from && buf[end - 1] === 0) end--; // the leading 0 of a 4-byte start code / trailing_zero_8bits
    const data = buf.subarray(from, end);
    return { type: (data[0] ?? 0) & 0x1f, ref: ((data[0] ?? 0) >> 5) & 3, data };
  };
  for (let i = 0; i + 2 < buf.length; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      if (prev >= 0) yield emit(prev, i);
      prev = i + 3; i += 2;
    }
  }
  if (prev >= 0) yield emit(prev, buf.length);
}
/** Strip emulation-prevention bytes (00 00 03 -> 00 00) from at most `maxBytes` bytes of the NAL (no full copy). */
export function nalToRbsp(nal, maxBytes = Infinity) {
  const end = Math.min(nal.length, maxBytes === Infinity ? nal.length : maxBytes + 1);
  const out = Buffer.allocUnsafe(Math.max(0, end - 1));
  let n = 0, zeros = 0;
  for (let i = 1; i < end; i++) { // skip the 1-byte NAL header
    const b = nal[i];
    if (zeros >= 2 && b === 3) { zeros = 0; continue; }
    zeros = b === 0 ? zeros + 1 : 0;
    out[n++] = b;
  }
  return out.subarray(0, n);
}
class BitReader {
  constructor(buf) { this.buf = buf; this.pos = 0; }
  u(n) { let v = 0; for (let i = 0; i < n; i++) { const byte = this.buf[this.pos >> 3]; if (byte === undefined) throw new DeviceStreamError("BAD_SPS", "truncated SPS"); v = v * 2 + ((byte >> (7 - (this.pos & 7))) & 1); this.pos++; } return v; }
  ue() { let z = 0; while (this.u(1) === 0) { if (++z > 31) throw new DeviceStreamError("BAD_SPS", "bad exp-golomb"); } return 2 ** z - 1 + (z ? this.u(z) : 0); }
  se() { const k = this.ue(); return k & 1 ? (k + 1) / 2 : -(k / 2); }
}
/**
 * Minimal SPS parse: profile/constraints/level and cropped picture size (enough for the WebCodecs codec string and canvas
 * size). Reads at most MAX_SPS_BYTES of the NAL, so a huge or hostile NAL costs bounded work.
 */
export function parseSps(nal, { maxBytes = MAX_SPS_BYTES } = {}) {
  const r = new BitReader(nalToRbsp(nal, maxBytes));
  const profile = r.u(8), constraints = r.u(8), level = r.u(8);
  const spsId = r.ue(); // seq_parameter_set_id
  if (spsId > 31) throw new DeviceStreamError("BAD_SPS", "bad seq_parameter_set_id");
  let chroma = 1;
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profile)) {
    chroma = r.ue();
    if (chroma === 3) r.u(1);
    r.ue(); r.ue(); r.u(1);
    if (r.u(1)) for (let i = 0; i < (chroma !== 3 ? 8 : 12); i++) if (r.u(1)) { let last = 8, next = 8; for (let j = 0; j < (i < 6 ? 16 : 64); j++) { if (next !== 0) next = (last + r.se() + 256) % 256; last = next === 0 ? last : next; } }
  }
  r.ue(); // log2_max_frame_num_minus4
  const pocType = r.ue();
  if (pocType === 0) r.ue();
  else if (pocType === 1) { r.u(1); r.se(); r.se(); const n = r.ue(); if (n > 255) throw new DeviceStreamError("BAD_SPS", "bad poc cycle"); for (let i = 0; i < n; i++) r.se(); }
  r.ue(); r.u(1);
  const wMbs = r.ue() + 1, hMap = r.ue() + 1;
  const frameMbsOnly = r.u(1);
  if (!frameMbsOnly) r.u(1);
  r.u(1);
  let cl = 0, cr = 0, ct = 0, cb = 0;
  if (r.u(1)) { cl = r.ue(); cr = r.ue(); ct = r.ue(); cb = r.ue(); }
  const subW = chroma === 1 || chroma === 2 ? 2 : 1, subH = chroma === 1 ? 2 : 1;
  // Coded size = what the decoder allocates (whole macroblocks); width/height = the cropped display size. Both matter:
  // a huge coded frame cropped down to a sane size would still make the viewer's decoder allocate the huge one.
  const codedWidth = wMbs * 16, codedHeight = (2 - frameMbsOnly) * hMap * 16;
  const width = codedWidth - (cl + cr) * subW;
  const height = codedHeight - (ct + cb) * subH * (2 - frameMbsOnly);
  return { profile, constraints, level, width, height, codedWidth, codedHeight, spsId };
}
export const MAX_PPS_BYTES = 64; // a PPS without scaling lists is a few bytes; ours never carries scaling lists
/**
 * Full PPS parse (H.264 7.3.2.2) down to rbsp_trailing_bits, with range checks on every field, so a truncated or padded
 * PPS is refused instead of forwarded. Refused as unsupported (never forwarded): slice groups (FMO) and PPS scaling
 * matrices, which Android encoders do not emit. Returns { ppsId (0-255), spsId (0-31) }. Throws BAD_SPS.
 */
export function parsePps(nal) {
  const fail = (m) => { throw new DeviceStreamError("BAD_SPS", m); };
  if (nal.length > MAX_PPS_BYTES + 1) fail("PPS too long");
  const rbsp = nalToRbsp(nal);
  const r = new BitReader(rbsp);
  const range = (v, lo, hi, name) => { if (v < lo || v > hi) fail(`bad PPS ${name}`); return v; };
  const ppsId = range(r.ue(), 0, 255, "pic_parameter_set_id");
  const spsId = range(r.ue(), 0, 31, "seq_parameter_set_id");
  r.u(1); r.u(1); // entropy_coding_mode_flag, bottom_field_pic_order_in_frame_present_flag
  if (r.ue() !== 0) fail("PPS slice groups (FMO) not supported");
  range(r.ue(), 0, 31, "num_ref_idx_l0_default_active_minus1");
  range(r.ue(), 0, 31, "num_ref_idx_l1_default_active_minus1");
  r.u(1); range(r.u(2), 0, 2, "weighted_bipred_idc");
  range(r.se(), -26, 25, "pic_init_qp_minus26");
  range(r.se(), -26, 25, "pic_init_qs_minus26");
  range(r.se(), -12, 12, "chroma_qp_index_offset");
  r.u(1); r.u(1); r.u(1); // deblocking_filter_control_present, constrained_intra_pred, redundant_pic_cnt_present
  // more_rbsp_data(): anything before the final 1 bit (the rbsp_stop_one_bit) is the optional High-profile tail.
  let last = rbsp.length - 1;
  while (last >= 0 && rbsp[last] === 0) last--;
  if (last < 0) fail("PPS has no rbsp_stop_one_bit");
  const stopBit = last * 8 + (7 - Math.log2(rbsp[last] & -rbsp[last]));
  if (r.pos < stopBit) {
    r.u(1); // transform_8x8_mode_flag
    if (r.u(1)) fail("PPS scaling matrix not supported");
    range(r.se(), -12, 12, "second_chroma_qp_index_offset");
  }
  if (r.pos !== stopBit) fail(r.pos > stopBit ? "truncated PPS" : "PPS has trailing data");
  return { ppsId, spsId };
}

/**
 * Validates EVERY parameter set (SPS type 7, PPS type 8) in an Annex-B buffer: each SPS must parse, have a sane cropped AND coded size and
 * the same size as every other SPS here (and as `expectSize` when given); each PPS must parse and refer to an SPS seen
 * here or listed in `knownSpsIds`. Any failure is BAD_STREAM: there is no fallback, so nothing unvalidated reaches a viewer.
 * At most `maxParamSets` parameter sets; `maxNals` caps the NAL count (config packets). Returns {sps: [info], pps: n}.
 */
export function validateParamSets(buf, { maxNals = Infinity, maxParamSets = MAX_CONFIG_NALS, expectSize = null, knownSpsIds = null } = {}) {
  const sps = [], ppsRefs = [];
  let n = 0, sets = 0;
  for (const nal of iterAnnexB(buf)) {
    if (++n > maxNals) throw new DeviceStreamError("BAD_STREAM", `more than ${maxNals} NAL units`);
    if (nal.type !== 7 && nal.type !== 8) continue;
    if (++sets > maxParamSets) throw new DeviceStreamError("BAD_STREAM", `more than ${maxParamSets} parameter sets`);
    let info;
    try { info = nal.type === 7 ? parseSps(nal.data) : parsePps(nal.data); } catch (e) { throw new DeviceStreamError("BAD_STREAM", `unparsable ${nal.type === 7 ? "SPS" : "PPS"}: ${e?.message ?? e}`); }
    if (nal.type === 8) { ppsRefs.push(info.spsId); continue; }
    if (!saneDim(info.width) || !saneDim(info.height)) throw new DeviceStreamError("BAD_STREAM", `bad SPS size ${info.width}x${info.height}`);
    if (!saneDim(info.codedWidth) || !saneDim(info.codedHeight)) throw new DeviceStreamError("BAD_STREAM", `bad SPS coded size ${info.codedWidth}x${info.codedHeight}`);
    const ref = expectSize ?? sps[0];
    if (ref && (info.width !== ref.width || info.height !== ref.height)) throw new DeviceStreamError("BAD_STREAM", `SPS size ${info.width}x${info.height} != ${ref.width}x${ref.height}`);
    sps.push(info);
  }
  const ids = new Set([...sps.map((x) => x.spsId), ...(knownSpsIds ?? [])]);
  for (const id of ppsRefs) if (!ids.has(id)) throw new DeviceStreamError("BAD_STREAM", `PPS refers to unknown SPS ${id}`);
  return { sps, pps: ppsRefs.length };
}
const hex2 = (n) => n.toString(16).toUpperCase().padStart(2, "0");
/** WebCodecs / RFC 6381 codec string, e.g. avc1.42C01E. */
export const avcCodecString = ({ profile, constraints, level }) => `avc1.${hex2(profile)}${hex2(constraints)}${hex2(level)}`;

// ---- control messages (client -> device) ---------------------------------------------------------------------------
export const CONTROL = Object.freeze({ INJECT_KEYCODE: 0, INJECT_TEXT: 1, INJECT_TOUCH: 2, INJECT_SCROLL: 3, BACK_OR_SCREEN_ON: 4, ROTATE_DEVICE: 11, RESET_VIDEO: 17 });
export const MOTION = Object.freeze({ down: 0, up: 1, move: 2, cancel: 3 });
export const KEY_ACTION = Object.freeze({ down: 0, up: 1 });
export const MAX_TEXT_BYTES = 300; // scrcpy SC_CONTROL_MSG_INJECT_TEXT_MAX_LENGTH
export const NAMED_KEYS = Object.freeze({ home: 3, back: 4, call: 5, endcall: 6, dpad_up: 19, dpad_down: 20, dpad_left: 21, dpad_right: 22, dpad_center: 23,
  volume_up: 24, volume_down: 25, power: 26, camera: 27, tab: 61, space: 62, enter: 66, del: 67, escape: 111, forward_del: 112, move_home: 122,
  move_end: 123, page_up: 92, page_down: 93, menu: 82, recents: 187, app_switch: 187, wakeup: 224, sleep: 223 });
export const MAX_KEYCODE = 316;

/** u16 fixed point in [0,1] -> 0..0xffff, truncating and clamped like scrcpy sc_float_to_u16fp (rounding could reach 0x10000). */
export const u16fp = (f) => Math.min(0xffff, Math.max(0, Math.trunc(f * 65536)));
/** i16 fixed point in [-1,1] -> -0x8000..0x7fff, truncating and clamped like scrcpy sc_float_to_i16fp. */
export const i16fp = (f) => Math.min(0x7fff, Math.max(-0x8000, Math.trunc(Math.max(-1, Math.min(1, f)) * 32768)));

export function encodeTouch({ action, pointerId, x, y, width, height, pressure = 1, actionButton = 0, buttons = 0 }) {
  const b = Buffer.alloc(32);
  b[0] = CONTROL.INJECT_TOUCH; b[1] = action;
  b.writeBigInt64BE(BigInt(pointerId), 2);
  b.writeInt32BE(x, 10); b.writeInt32BE(y, 14); b.writeUInt16BE(width, 18); b.writeUInt16BE(height, 20);
  b.writeUInt16BE(u16fp(pressure), 22); b.writeInt32BE(actionButton, 24); b.writeInt32BE(buttons, 28);
  return b;
}
export function encodeKey({ action, keycode, repeat = 0, metaState = 0 }) {
  const b = Buffer.alloc(14);
  b[0] = CONTROL.INJECT_KEYCODE; b[1] = action;
  b.writeInt32BE(keycode, 2); b.writeInt32BE(repeat, 6); b.writeInt32BE(metaState, 10);
  return b;
}
export function encodeText(text) {
  const t = Buffer.from(text, "utf8");
  if (t.length > MAX_TEXT_BYTES) throw new DeviceStreamError("BAD_INPUT", `text over ${MAX_TEXT_BYTES} bytes`);
  const b = Buffer.alloc(5 + t.length);
  b[0] = CONTROL.INJECT_TEXT; b.writeUInt32BE(t.length, 1); t.copy(b, 5);
  return b;
}
export function encodeScroll({ x, y, width, height, hscroll, vscroll, buttons = 0 }) {
  const b = Buffer.alloc(21);
  b[0] = CONTROL.INJECT_SCROLL;
  b.writeInt32BE(x, 1); b.writeInt32BE(y, 5); b.writeUInt16BE(width, 9); b.writeUInt16BE(height, 11);
  b.writeInt16BE(i16fp(hscroll), 13); b.writeInt16BE(i16fp(vscroll), 15); b.writeInt32BE(buttons, 17);
  return b;
}
export const encodeRotate = () => Buffer.from([CONTROL.ROTATE_DEVICE]);
export const encodeResetVideo = () => Buffer.from([CONTROL.RESET_VIDEO]);

// ---- client input (WS JSON, protocol v1) -> control messages ------------------------------------------------------
// Coordinates from the browser are normalized to [0,1] over the current video frame; the server converts them to the
// frame's pixel space, which is what scrcpy checks against (it drops events whose screen size is stale after a rotation).
const isUnit = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
const bad = (msg) => new DeviceStreamError("BAD_INPUT", msg);
const px = (f, size) => Math.min(size - 1, Math.max(0, Math.round(f * (size - 1))));

/**
 * Rate-limit cost of one client message (a long text or a swipe weighs more than a pointer move). Runs BEFORE validation,
 * so it never coerces a field: only a real string is measured (String() of a JSON object like {"toString":1} throws).
 */
export function inputCost(msg) {
  if (!msg || typeof msg !== "object") return 1;
  if (msg.t === "text") return 1 + (typeof msg.s === "string" ? Math.ceil(Buffer.byteLength(msg.s, "utf8") / 32) : 0);
  if (msg?.t === "swipe") return 8;
  if (msg?.t === "tap" || msg?.t === "key") return 2;
  return 1;
}

/** One touch control message plus its decoded pointer state (the routes track live pointers to end a gesture on handover). */
const touchStep = (action, pointerId, p, pressure, delayMs) => ({
  buf: encodeTouch({ action, pointerId, x: p.x, y: p.y, width: p.width, height: p.height, pressure }), delayMs,
  touch: { action, pointerId, x: p.x, y: p.y, width: p.width, height: p.height, pressure },
});
/**
 * A touch point re-targeted to the current video size. scrcpy drops a touch whose width/height differ from its current
 * screen size BEFORE it updates its pointer state, so after a rotation a touch (an up in particular) built for the old
 * size would be ignored and leave the finger slot held. Pixels scale proportionally and stay inside the new frame.
 */
export function retargetTouch(t, size) {
  if (!size || (t.width === size.width && t.height === size.height)) return t;
  const scale = (v, from, to) => Math.min(to - 1, Math.max(0, Math.round(from > 1 ? (v * (to - 1)) / (from - 1) : 0)));
  return { ...t, x: scale(t.x, t.width, size.width), y: scale(t.y, t.height, size.height), width: size.width, height: size.height };
}

/**
 * Validates one client input message and returns [{buf, delayMs, touch?, key?}] to write to the control socket in order. `size`
 * is the current video {width, height}; touch/tap/swipe/scroll need it (NO_VIDEO until the first config). Throws BAD_INPUT.
 */
export function translateInput(msg, size) {
  if (!msg || typeof msg !== "object" || Array.isArray(msg)) throw bad("message must be an object");
  const needSize = () => { if (!size?.width || !size?.height) throw new DeviceStreamError("NO_VIDEO", "no video size yet"); return size; };
  const pt = (x, y) => { if (!isUnit(x) || !isUnit(y)) throw bad("x/y must be numbers in [0,1]"); const s = needSize(); return { x: px(x, s.width), y: px(y, s.height), width: s.width, height: s.height }; };
  switch (msg.t) {
    case "touch": {
      if (typeof msg.a !== "string" || !Object.hasOwn(MOTION, msg.a)) throw bad("touch a must be down|move|up|cancel");
      const action = MOTION[msg.a];
      if (!Number.isInteger(msg.p) || msg.p < 0 || msg.p > 9) throw bad("touch p must be an integer pointer id 0-9");
      const pressure = msg.pressure === undefined ? (msg.a === "up" ? 0 : 1) : msg.pressure;
      if (!isUnit(pressure)) throw bad("pressure must be in [0,1]");
      return [touchStep(action, msg.p, pt(msg.x, msg.y), pressure, 0)];
    }
    case "tap": {
      const p = pt(msg.x, msg.y);
      return [touchStep(MOTION.down, 0, p, 1, 0), touchStep(MOTION.up, 0, p, 0, 40)];
    }
    case "swipe": {
      const a = pt(msg.x1, msg.y1), b = pt(msg.x2, msg.y2);
      const ms = msg.ms === undefined ? 300 : msg.ms;
      if (!Number.isInteger(ms) || ms < 50 || ms > 3000) throw bad("swipe ms must be an integer 50-3000");
      const steps = Math.max(2, Math.min(30, Math.round(ms / 16)));
      const out = [touchStep(MOTION.down, 0, a, 1, 0)];
      for (let i = 1; i <= steps; i++) {
        const f = i / steps;
        out.push(touchStep(MOTION.move, 0, { width: a.width, height: a.height, x: Math.round(a.x + (b.x - a.x) * f), y: Math.round(a.y + (b.y - a.y) * f) }, 1, ms / steps));
      }
      out.push(touchStep(MOTION.up, 0, b, 0, 0));
      return out;
    }
    case "scroll": {
      const p = pt(msg.x, msg.y);
      const ok = (v) => typeof v === "number" && Number.isFinite(v) && v >= -1 && v <= 1;
      if (!ok(msg.dx ?? 0) || !ok(msg.dy ?? 0)) throw bad("scroll dx/dy must be in [-1,1]");
      return [{ buf: encodeScroll({ ...p, hscroll: msg.dx ?? 0, vscroll: msg.dy ?? 0 }), delayMs: 0 }];
    }
    case "key": {
      let keycode;
      if (typeof msg.key === "string") { if (!Object.hasOwn(NAMED_KEYS, msg.key)) throw bad("unknown key name"); keycode = NAMED_KEYS[msg.key]; }
      else if (Number.isInteger(msg.code) && msg.code >= 0 && msg.code <= MAX_KEYCODE) keycode = msg.code;
      else throw bad(`key needs a known name or an integer code 0-${MAX_KEYCODE}`);
      const meta = msg.meta ?? 0;
      if (!Number.isInteger(meta) || meta < 0 || meta > 0x7fffffff) throw bad("meta must be a non-negative integer");
      const a = msg.a ?? "press";
      // `key` = decoded held-key state, so the routes can release a key a former controller left down.
      const step = (action) => ({ buf: encodeKey({ action, keycode, metaState: meta }), delayMs: 0, key: { action, keycode, metaState: meta } });
      if (a === "down" || a === "up") return [step(KEY_ACTION[a])];
      if (a !== "press") throw bad("key a must be press|down|up");
      return [step(KEY_ACTION.down), step(KEY_ACTION.up)];
    }
    case "text": {
      if (typeof msg.s !== "string" || msg.s.length === 0) throw bad("text s must be a non-empty string");
      if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(msg.s)) throw bad("text has control characters");
      return [{ buf: encodeText(msg.s), delayMs: 0 }];
    }
    case "rotate": return [{ buf: encodeRotate(), delayMs: 0 }];
    default: throw bad("unknown input type");
  }
}


// ---- session client -----------------------------------------------------------------------------------------------
/**
 * One scrcpy session on one device, as a client of the host's StreamLease. The lease does push, spawn (tunnel_forward),
 * the verified-loopback forward, the connect handshake (video dummy byte, then control accepted = device meta readable),
 * and the post-connect forward drop; it hands back {video, control}. This class demuxes video and writes control.
 *
 * Events: 'meta' {name}, 'config' {codec, width, height}, 'packet' {key, pts, data} (keyframes carry SPS/PPS prepended),
 * 'closed' {reason} (once). Anything going wrong tears the whole session down; there is no silent partial state.
 * stop() may run while start() is still waiting: the lease fences every step, so nothing acquired after it survives,
 * and the promise stop() returns settles only when the lease is closed (resolves) or stuck (rejects TEARDOWN_FAILED,
 * the device then needs POST /__vibesquad/device/<id>/reset).
 */
export class DeviceStream extends EventEmitter {
  #host; #id; #opts; #lease = null; #video = null; #control = null;
  #closed = false; #starting = null; #stopping = null; #config = null; #size = null; #spsIds = new Set();
  constructor(host, id, opts = {}) {
    super();
    this.#host = host; this.#id = id;
    this.#opts = { version: SCRCPY_VERSION, serverPath: defaultScrcpyServerPath(), maxSize: 1280, bitRate: 6_000_000, maxFps: 60, connectTimeoutMs: 15_000, attemptTimeoutMs: 3000, retryMs: 150, ...opts };
  }
  get size() { return this.#size; }
  get config() { return this.#config; }
  get closed() { return this.#closed; }
  /** What the lease still holds on the device host ([] once closed or never acquired). */
  get held() { return this.#lease?.held ?? []; }
  /** The lease state: none (never acquired / closed) | starting | active | stopping | stuck. */
  get leaseState() { const s = this.#lease?.state ?? "none"; return s === "closed" ? "none" : s; }

  start() {
    this.#starting ??= this.#run();
    return this.#starting;
  }
  #checkOpen() { if (this.#closed) throw new DeviceStreamError("CLOSED", "stopped while starting"); }
  async #run() {
    const o = this.#opts;
    try {
      this.#checkOpen();
      if (!o.skipPush && !existsSync(o.serverPath)) throw new DeviceStreamError("SCRCPY_NOT_INSTALLED", "scrcpy server jar not found; set VS_SCRCPY_SERVER or install it under ~/.vibesquad/tools/scrcpy (P1b)");
      // Synchronous: from here on the lease (not this object) owns everything on the device host, and stop() reaches it.
      this.#lease = this.#host.acquireStreamLease(this.#id, {
        version: o.version, serverPath: o.serverPath, skipPush: !!o.skipPush,
        connectTimeoutMs: o.connectTimeoutMs, attemptTimeoutMs: o.attemptTimeoutMs, retryMs: o.retryMs,
        options: { log_level: "info", control: "true", max_size: String(o.maxSize), video_bit_rate: String(o.bitRate), max_fps: String(o.maxFps), cleanup: "true",
          send_device_meta: "true", send_frame_meta: "true", send_dummy_byte: "true", send_codec_meta: "true" },
      });
      const { video, control } = await this.#lease.start();
      this.#checkOpen(); // a stop() that raced the last step: the lease is already stopping and owns these sockets
      this.#video = video; this.#control = control;
      this.#wire();
      return this;
    } catch (e) {
      // TEARDOWN_FAILED (the lease ended stuck) is kept as is: the caller must learn the device needs a reset.
      const err = this.#closed && e?.code !== "TEARDOWN_FAILED" && !(e instanceof DeviceStreamError) ? new DeviceStreamError("CLOSED", "stopped while starting") : e;
      this.stop(err?.code ?? "START_FAILED");
      throw err;
    }
  }
  #wire() {
    const demux = new ScrcpyDemuxer();
    const onData = (c) => {
      if (this.#closed) return;
      let events;
      try { events = demux.push(c); } catch (e) { return this.stop(e.code ?? "BAD_STREAM"); }
      for (const ev of events) { if (this.#closed) return; this.#onEvent(ev); }
    };
    this.#video.on("data", onData);
    this.#video.on("close", () => this.stop("VIDEO_CLOSED"));
    this.#video.on("end", () => this.stop("VIDEO_CLOSED"));
    this.#control.on("data", () => {}); // device messages (clipboard, acks) are drained and ignored
    this.#control.on("close", () => this.stop("CONTROL_CLOSED"));
    // No manual read() here: attaching 'data' resumes the stream and flushes what the handshake left buffered. A read()
    // in flowing mode would ALSO emit that chunk as 'data', feeding the demuxer twice (BAD_STREAM).
  }
  #onEvent(ev) {
    if (ev.type === "meta") return this.emit("meta", { name: ev.name });
    if (ev.type === "codec") { this.#size = { width: ev.width, height: ev.height }; return; }
    if (ev.config) {
      // Every SPS and PPS is validated (no fallback to the codec-meta size): this buffer is sent to viewers and prepended
      // to every keyframe, so nothing in it may be unchecked.
      if (!this.#size) return this.stop("BAD_STREAM"); // config before codec meta
      let v;
      try { v = validateParamSets(ev.data, { maxNals: MAX_CONFIG_NALS }); } catch (e) { return this.stop(e.code ?? "BAD_STREAM"); }
      if (!v.sps.length || !v.pps) return this.stop("BAD_STREAM"); // an H.264 config is SPS + PPS
      const info = v.sps[0];
      this.#size = { width: info.width, height: info.height };
      this.#spsIds = new Set(v.sps.map((x) => x.spsId));
      this.#config = { data: ev.data, codec: avcCodecString(info), ...this.#size };
      return this.emit("config", { codec: this.#config.codec, width: this.#size.width, height: this.#size.height });
    }
    if (!this.#config) return this.stop("BAD_STREAM"); // media before any validated config
    // In-band parameter sets (some encoders repeat SPS/PPS before IDR frames) get the same checks, pinned to the current size.
    try {
      const v = validateParamSets(ev.data, { expectSize: this.#size, knownSpsIds: this.#spsIds });
      for (const x of v.sps) this.#spsIds.add(x.spsId);
    } catch (e) { return this.stop(e.code ?? "BAD_STREAM"); }
    const data = ev.key ? Buffer.concat([this.#config.data, ev.data]) : ev.data;
    this.emit("packet", { key: ev.key, pts: ev.pts, data });
  }
  /**
   * Write one control message (already validated/encoded). False when closed or the device is not reading. `force` skips
   * the 256 KiB backlog check: only for the few bytes that release held state on a control handoff (bounded: at most 10
   * pointers and MAX_KEYCODE+1 keys), which must not be lost to a busy queue.
   */
  sendControl(buf, { force = false } = {}) {
    if (this.#closed || !this.#control || this.#control.destroyed) return false;
    if (!force && this.#control.writableLength > 256 * 1024) return false;
    this.#control.write(buf);
    return true;
  }
  /**
   * Tear the session down. Emits 'closed' once (synchronously, the first time). Returns ONE promise (repeat calls get the
   * same one) that settles with the lease: resolves once it is closed (child settled, forwards confirmed gone), rejects
   * TEARDOWN_FAILED (`held`) when it ended stuck. Retries live in the host (3 bounded tries); a stuck device is retried
   * only by host.retryLeaseStop (POST /reset) or host.shutdown().
   */
  stop(reason = "STOPPED") {
    if (this.#closed) return this.#stopping;
    this.#closed = true;
    for (const s of [this.#video, this.#control]) { try { s?.destroy(); } catch { /* already gone */ } }
    const lease = this.#lease;
    // Settles only after start() has also finished unwinding (it may still be awaiting the lease's own stop pass), so a
    // caller that awaits stop() never sees a start() rejection arrive afterwards. #run never awaits this: no cycle.
    const unwound = () => this.#starting?.then(() => {}, () => {});
    this.#stopping = Promise.resolve().then(() => lease?.stop())
      .then(async () => { await unwound(); }, async (e) => { await unwound(); throw e; });
    this.#stopping.catch(() => {}); // internal stop() calls do not await it; callers that do still see the rejection
    this.emit("closed", { reason });
    return this.#stopping;
  }
}
