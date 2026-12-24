// Minimal RFC 6455 server side for the phone pane stream (@and P3, server/device-routes.mjs). Deliberately small:
//  - client frames must be masked, carry no RSV bits (no extension is ever negotiated) and be single-frame messages
//    (browsers send a text message as one frame; fragmentation is refused, so per-socket state stays fixed-size);
//  - the payload cap (default 8 KB) is checked on the header, before any payload byte is buffered;
//  - only text arrives from the client (binary is refused with 1003); text must be valid UTF-8;
//  - out: text and binary; binary sends can be "droppable": over the soft write-queue cap they are skipped, and over the
//    hard cap the peer is terminated (a viewer that never reads cannot grow server memory);
//  - ping keepalive: a peer that sends nothing (not even a pong) for two ping intervals is terminated.
// Shape borrowed from server/relay-server.mjs WsConn (E5-R1), trimmed to what the device stream needs.
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const DEFAULT_MAX_PAYLOAD = 8 * 1024;

export const acceptKey = (key) => createHash("sha1").update(key + WS_GUID).digest("base64");

/** One unmasked server frame. */
export function encodeFrame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) { head = Buffer.alloc(2); head[1] = len; }
  else if (len < 65536) { head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  head[0] = 0x80 | opcode;
  return Buffer.concat([head, payload]);
}

/** Masked client frame (tests and the fake client). */
export function encodeClientFrame(opcode, payload, { fin = true, mask = Buffer.from([1, 2, 3, 4]), rsv = 0 } = {}) {
  const len = payload.length;
  let head;
  if (len < 126) { head = Buffer.alloc(2); head[1] = 0x80 | len; }
  else if (len < 65536) { head = Buffer.alloc(4); head[1] = 0x80 | 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(len), 2); }
  head[0] = (fin ? 0x80 : 0) | (rsv << 4) | opcode;
  const body = Buffer.from(payload);
  for (let i = 0; i < body.length; i++) body[i] ^= mask[i & 3];
  return Buffer.concat([head, mask, body]);
}

export class WsProtocolError extends Error {
  constructor(closeCode, message) { super(message); this.name = "WsProtocolError"; this.closeCode = closeCode; }
}

/**
 * Incremental parser for masked client frames. push(chunk) -> [{opcode, payload}]; throws WsProtocolError. Memory: one
 * 14-byte header buffer plus one payload buffer of at most maxPayload bytes (allocated after the length is checked).
 */
export class ClientFrameParser {
  #hdr = Buffer.alloc(14); #hdrLen = 0; #cur = null;
  constructor({ maxPayload = DEFAULT_MAX_PAYLOAD } = {}) { this.maxPayload = maxPayload; }
  push(chunk) {
    const out = [];
    let i = 0;
    while (i < chunk.length) {
      if (!this.#cur) {
        if (this.#hdrLen < 2) {
          const k = Math.min(2 - this.#hdrLen, chunk.length - i);
          chunk.copy(this.#hdr, this.#hdrLen, i, i + k);
          this.#hdrLen += k; i += k;
          if (this.#hdrLen < 2) continue;
          checkFirstBytes(this.#hdr[0], this.#hdr[1]);
        }
        const b1 = this.#hdr[1];
        const need = 2 + extLen(b1) + 4; // extended length + mask key
        const k = Math.min(need - this.#hdrLen, chunk.length - i);
        chunk.copy(this.#hdr, this.#hdrLen, i, i + k);
        this.#hdrLen += k; i += k;
        if (this.#hdrLen < need) continue;
        const lenField = b1 & 0x7f;
        let len = lenField;
        // RFC 6455 5.2: the minimal number of bytes MUST be used, and a 64-bit length has its top bit clear.
        if (lenField === 126) { len = this.#hdr.readUInt16BE(2); if (len < 126) throw new WsProtocolError(1002, "non-minimal length"); }
        else if (lenField === 127) {
          const big = this.#hdr.readBigUInt64BE(2);
          if (big < 65536n || big >> 63n) throw new WsProtocolError(1002, "non-minimal or invalid length");
          len = big > BigInt(this.maxPayload) ? Infinity : Number(big);
        }
        if (len > this.maxPayload) throw new WsProtocolError(1009, "message too big");
        const maskAt = 2 + extLen(b1);
        this.#cur = { opcode: this.#hdr[0] & 0x0f, mask: Buffer.from(this.#hdr.subarray(maskAt, maskAt + 4)), payload: Buffer.alloc(len), got: 0 };
        this.#hdrLen = 0;
      }
      const c = this.#cur;
      const k = Math.min(c.payload.length - c.got, chunk.length - i);
      chunk.copy(c.payload, c.got, i, i + k);
      c.got += k; i += k;
      if (c.got === c.payload.length) {
        for (let j = 0; j < c.payload.length; j++) c.payload[j] ^= c.mask[j & 3];
        out.push({ opcode: c.opcode, payload: c.payload });
        this.#cur = null;
      }
    }
    return out;
  }
}
/** Close codes a peer may send (RFC 6455 7.4.1 + IANA registry): never 1004-1006, 1015, other 1xxx or < 1000. */
export const isValidCloseCode = (c) => (c >= 1000 && c <= 1003) || (c >= 1007 && c <= 1014) || (c >= 3000 && c <= 4999);
const extLen = (b1) => ((b1 & 0x7f) === 126 ? 2 : (b1 & 0x7f) === 127 ? 8 : 0);
function checkFirstBytes(b0, b1) {
  if (b0 & 0x70) throw new WsProtocolError(1002, "RSV bits set");
  if (!(b1 & 0x80)) throw new WsProtocolError(1002, "client frame not masked");
  const op = b0 & 0x0f;
  if (![0x0, 0x1, 0x2, 0x8, 0x9, 0xa].includes(op)) throw new WsProtocolError(1002, `bad opcode ${op}`);
  if (op >= 0x8) {
    if (!(b0 & 0x80)) throw new WsProtocolError(1002, "fragmented control frame");
    if ((b1 & 0x7f) > 125) throw new WsProtocolError(1002, "control frame too long");
  } else if (!(b0 & 0x80) || op === 0x0) throw new WsProtocolError(1003, "fragmented messages are not accepted");
}

/**
 * Server side of one upgraded socket. Events: 'text' (string), 'close' ({code, reason}) once.
 * sendBinary(buf, {droppable}) returns false when the frame was not queued (closed, or dropped over the soft cap).
 */
export class DeviceWsConn extends EventEmitter {
  #socket; #parser; #decoder = new TextDecoder("utf-8", { fatal: true }); #closed = false; #closing = false; #heard = true; #timer = null;
  #closeTimeoutMs; #deadline = null;
  constructor(socket, { maxPayload = DEFAULT_MAX_PAYLOAD, softBufferedBytes = 2 * 1024 * 1024, hardBufferedBytes = 8 * 1024 * 1024, pingMs = 20_000, closeTimeoutMs = 1000 } = {}) {
    super();
    this.#socket = socket;
    this.#parser = new ClientFrameParser({ maxPayload });
    this.softBufferedBytes = softBufferedBytes;
    this.hardBufferedBytes = hardBufferedBytes;
    this.#closeTimeoutMs = closeTimeoutMs;
    if (socket.destroyed) { this.#closing = true; this.#closed = true; return; } // gone before the upgrade finished: never live
    socket.setNoDelay?.(true);
    socket.setTimeout?.(0);
    socket.on("data", (c) => this.#onData(c));
    socket.on("close", () => this.#finish(1006, "socket closed"));
    socket.on("error", () => this.#finish(1006, "socket error"));
    socket.on("end", () => this.#finish(1006, "peer ended"));
    if (pingMs > 0) {
      this.#timer = setInterval(() => {
        if (!this.#heard) return this.terminate(1001, "ping timeout");
        this.#heard = false;
        this.#write(0x9, Buffer.alloc(0));
      }, pingMs);
      this.#timer.unref?.();
    }
  }
  get closed() { return this.#closed || this.#closing; }
  get bufferedAmount() { return this.#socket.writableLength ?? 0; }
  /** Feed bytes that arrived with the upgrade request (the `head` buffer). */
  feed(buf) { if (buf?.length) this.#onData(buf); }
  #onData(chunk) {
    if (this.#closed) return;
    this.#heard = true;
    let frames;
    try { frames = this.#parser.push(chunk); } catch (e) { return this.close(e.closeCode ?? 1002, e.message); }
    for (const f of frames) {
      if (this.#closed || this.#closing) return;
      if (f.opcode === 0x1) {
        let text;
        try { text = this.#decoder.decode(f.payload); } catch { return this.close(1007, "invalid UTF-8"); }
        this.emit("text", text);
      } else if (f.opcode === 0x2) return this.close(1003, "binary messages are not accepted");
      else if (f.opcode === 0x9) this.#write(0xa, f.payload);
      else if (f.opcode === 0x8) return this.#peerClose(f.payload);
    }
  }
  /**
   * Close frame from the peer: the payload is empty or a valid status code plus a UTF-8 reason (RFC 6455 5.5.1, 7.4). A
   * valid code is echoed; an invalid one is never echoed: we answer 1002 (bad length/code) or 1007 (bad reason) instead.
   */
  #peerClose(p) {
    let code = 1005, reply = Buffer.alloc(0), reason = "peer closed";
    const answer = (c) => { const b = Buffer.alloc(2); b.writeUInt16BE(c, 0); return b; };
    if (p.length === 1) { code = 1002; reply = answer(1002); reason = "bad close payload"; }
    else if (p.length >= 2) {
      const c = p.readUInt16BE(0);
      if (!isValidCloseCode(c)) { code = 1002; reply = answer(1002); reason = "invalid close code"; }
      else {
        try { new TextDecoder("utf-8", { fatal: true }).decode(p.subarray(2)); code = c; reply = answer(c); } catch { code = 1007; reply = answer(1007); reason = "invalid close reason"; }
      }
    }
    this.#write(0x8, reply);
    this.#closing = true;
    try { this.#socket.end(); } catch {}
    this.#finish(code, reason);
  }
  #write(opcode, payload) {
    if (this.#closed || this.#closing) return false;
    const frame = encodeFrame(opcode, payload);
    // The cap is on the queue AFTER this frame (one big frame must not overshoot it).
    if (this.bufferedAmount + frame.length > this.hardBufferedBytes) { this.terminate(1008, "peer not reading"); return false; }
    this.#socket.write(frame);
    return true;
  }
  sendText(str) { return this.#write(0x1, Buffer.from(str, "utf8")); }
  sendJson(obj) { return this.sendText(JSON.stringify(obj)); }
  sendBinary(buf, { droppable = false } = {}) {
    if (droppable && this.bufferedAmount > 0 && this.bufferedAmount + buf.length + 10 > this.softBufferedBytes) return false;
    return this.#write(0x2, buf);
  }
  close(code = 1000, reason = "") {
    if (this.#closed || this.#closing) return;
    const r = Buffer.from(String(reason).slice(0, 100), "utf8").subarray(0, 120);
    const p = Buffer.alloc(2 + r.length); p.writeUInt16BE(code, 0); r.copy(p, 2);
    this.#write(0x8, p);
    this.#closing = true;
    this.#finish(code, String(reason)); // before end(): a socket 'close' it triggers must not report 1006 instead
    try { this.#socket.end(); } catch {}
  }
  terminate(code = 1006, reason = "terminated") {
    this.#closing = true;
    this.#finish(code, reason);
    try { this.#socket.destroy(); } catch {}
  }
  #finish(code, reason) {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#timer);
    // Every way out (our close, the peer's close frame, a half-close 'end') gets a bounded deadline: a peer that never
    // finishes the closing handshake cannot hold the socket open. Unref'd: it never keeps the process alive by itself.
    if (!this.#socket.destroyed) { this.#deadline = setTimeout(() => { try { this.#socket.destroy(); } catch {} }, this.#closeTimeoutMs); this.#deadline.unref?.(); }
    this.emit("close", { code, reason });
  }
}

/** Answers an upgrade request with a plain HTTP error and closes the socket (no WebSocket was established). */
export function rejectUpgrade(socket, status, error, extra = {}) {
  const body = JSON.stringify({ ...extra, error }); // `extra` = structured fields such as { code }
  const text = { 400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 409: "Conflict", 426: "Upgrade Required", 429: "Too Many Requests", 503: "Service Unavailable" }[status] ?? "Error";
  try {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  } catch {}
  const t = setTimeout(() => socket.destroy(), 1000); t.unref?.();
}

/** Valid RFC 6455 upgrade request headers (method checked by the caller). Returns the Sec-WebSocket-Key or null. */
export function handshakeKey(req) {
  const h = req.headers ?? {};
  const conn = String(h.connection ?? "").split(",").map((x) => x.trim().toLowerCase());
  if (!conn.includes("upgrade") || String(h.upgrade ?? "").toLowerCase() !== "websocket" || String(h["sec-websocket-version"] ?? "") !== "13") return null;
  const key = String(h["sec-websocket-key"] ?? "");
  if (!/^[A-Za-z0-9+/]{22}==$/.test(key)) return null;
  return key;
}

/**
 * Writes the 101 response selecting `protocol` and returns a DeviceWsConn over the socket. The bytes that arrived with the
 * upgrade (`head`) are NOT fed here: the caller attaches its 'close'/'text' listeners first, then calls conn.feed(head),
 * so a close frame already in `head` is seen by the caller instead of firing before anyone listens.
 */
export function acceptUpgrade(socket, key, protocol, opts = {}) {
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(key)}\r\nSec-WebSocket-Protocol: ${protocol}\r\n\r\n`);
  return new DeviceWsConn(socket, opts);
}
