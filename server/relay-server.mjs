// E5-R1 standalone zero-knowledge relay (idea-1460, docs/PLAN_E5_RELAY_FINISH_1460.md, E5_THREAT_MODEL.md §3 T8/T9/T16,
// §7 items 7 and 10). Runs on Forge behind Tailscale Funnel: Funnel is the only TLS listener and proxies to this process
// on loopback. The Home PC (createRelayHost in server/relay-tunnel.mjs) dials /ws?hostId=<id>&role=host, browsers and the
// APK dial /ws?hostId=<id>&role=client. Every byte that matters is inside the E2EE channel; this process only routes
// opaque base64 frames. It never reads ~/.vibesquad, host-keypair.json, devices.json, local-token or the local VS API,
// and never logs payloads, `b`, query strings or tokens (events carry a type and a role only).
//
// Relay framing (the contract is test/helpers/fake-relay.mjs; JSON text frames, b = base64):
//   host   <-> relay : {t:"open",cid} | {t:"msg",cid,b} | {t:"close",cid}
//   client <-> relay : {t:"msg",b}     | {t:"close"}
// role=host proof of possession (T16 / §7 item 7), before the host slot is activated:
//   relay -> host : {t:"host-challenge", pub: b64(relay ephemeral X25519), nonce: b64(32 random bytes)}
//   host  -> relay: {t:"host-auth", pub: b64(host static X25519), proof: b64(HMAC-SHA256(DH(host, relayEph),
//                    "vs-relay-host-auth-v1" || hostId || nonce))}
//   relay -> host : {t:"host-ok"}   only if base64url(SHA-256(pub)) === hostId, the DH is non-zero and the proof matches
//                    (timingSafeEqual). Then any prior host for that hostId (and its clients) is closed.
// WebSocket: a minimal RFC 6455 server (text frames only, no extensions) because the repo has no ws dependency.
import { createHash, createHmac, createPublicKey, diffieHellman, generateKeyPairSync, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Same bound as server/relay-tunnel.mjs and src/remoteRelayTransport.ts: one sealed 1 MiB record, base64, plus JSON slack.
const MAX_RECORD_BYTES = 1024 * 1024;
export const MAX_WIRE_CHARS = Math.ceil(((MAX_RECORD_BYTES + 8 + 16) * 4) / 3) + 512;
export const HOST_AUTH_LABEL = "vs-relay-host-auth-v1";
export const DEFAULT_PORT = 4185;
export const CSP =
  "default-src 'self'; connect-src 'self' wss:; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'";
const SECURITY_HEADERS = {
  "Content-Security-Policy": CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
};
export const TRY_SANDBOX_CSP =
  "sandbox allow-scripts allow-forms allow-pointer-lock; default-src 'none'; script-src 'self' blob: 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; style-src 'self' blob: 'unsafe-inline'; img-src blob: data:; media-src blob: data:; font-src blob: data:; worker-src blob:; child-src blob:; connect-src blob: data:; object-src 'none'; frame-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'";
export const TRY_SANDBOX_HEADERS = {
  "Content-Security-Policy": TRY_SANDBOX_CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};
const HASHED_ASSET_RE = /-[A-Za-z0-9_-]{6,}\.[a-z0-9]+$/i;
const NO_CORS_EXTS = new Set([".html", ".htm", ".json", ".webmanifest"]);
const isCorsPublicAsset = (dir, name) => dir === "assets" && HASHED_ASSET_RE.test(name) && !NO_CORS_EXTS.has(extname(name).toLowerCase());
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const HOST_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const SEGMENT_RE = /^[A-Za-z0-9_-][A-Za-z0-9.@_-]{0,199}$/;
const MIME = {
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
};
const LOOPBACK_BIND = new Set(["127.0.0.1", "::1", "localhost"]);

/** Self-certifying host id: base64url(SHA-256(host public key)). Same as relay-tunnel.mjs (kept local: no host-side import). */
export const selfCertifyingHostId = (pubRaw) => createHash("sha256").update(pubRaw).digest("base64url");

const pubFromRaw = (raw) => createPublicKey({ key: { kty: "OKP", crv: "X25519", x: Buffer.from(raw).toString("base64url") }, format: "jwk" });
const hostAuthMac = (shared, hostId, nonce) =>
  createHmac("sha256", shared).update(Buffer.concat([Buffer.from(HOST_AUTH_LABEL), Buffer.from(hostId), nonce])).digest();
const decodeB64 = (s, len) => {
  if (typeof s !== "string" || s.length > 64 || !B64_RE.test(s)) return null;
  const b = Buffer.from(s, "base64");
  return b.length === len ? b : null;
};

/** Verifies a host-auth frame against the challenge sent on that socket. Pure; returns true only for a valid proof. */
export function verifyHostAuth({ hostId, ephPrivateKey, nonce, frame }) {
  const pub = decodeB64(frame?.pub, 32);
  const proof = decodeB64(frame?.proof, 32);
  if (!pub || !proof) return false;
  if (selfCertifyingHostId(pub) !== hostId) return false;
  let shared;
  try {
    shared = diffieHellman({ privateKey: ephPrivateKey, publicKey: pubFromRaw(pub) });
  } catch {
    return false; // low-order points make OpenSSL refuse the derive
  }
  if (shared.length !== 32 || shared.every((x) => x === 0)) return false;
  return timingSafeEqual(hostAuthMac(shared, hostId, nonce), proof);
}

// ---- client IP -------------------------------------------------------------------------------------------------------

const isLoopback = (ip) => {
  const a = String(ip || "").replace(/^::ffff:/i, "");
  return a === "::1" || /^127\./.test(a);
};
/**
 * Client IP for the per-IP caps. Behind Funnel every TCP peer is loopback; the proxy APPENDS the real peer to
 * X-Forwarded-For, so the rightmost non-loopback hop is the one an attacker cannot choose (anything to its left can be
 * forged). Without trustProxy, or when the TCP peer is not loopback, the socket address is used and XFF is ignored.
 */
export function clientIp(req, trustProxy) {
  const remote = String(req.socket?.remoteAddress || "unknown").replace(/^::ffff:/i, "");
  if (!trustProxy || !isLoopback(remote)) return remote;
  const xff = req.headers["x-forwarded-for"];
  const hops = (Array.isArray(xff) ? xff.join(",") : String(xff || "")).split(",");
  for (let i = hops.length - 1; i >= 0; i--) {
    const h = hops[i].trim().replace(/^::ffff:/i, "");
    if (!h || isLoopback(h)) continue;
    return isIP(h) ? h : remote; // a malformed hop from the proxy itself: never let it pick a bucket
  }
  return remote;
}

// ---- minimal RFC 6455 server connection ---------------------------------------------------------------------------

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.alloc(2);
    head[1] = len;
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  head[0] = 0x80 | opcode;
  return [head, payload];
}

const EMPTY = Buffer.alloc(0);
/** Bytes of a frame header (base + extended length + mask key) once its first two bytes are known. */
const headerSize = (b1) => 2 + ((b1 & 0x7f) === 126 ? 2 : (b1 & 0x7f) === 127 ? 8 : 0) + 4;

/**
 * Per-socket state an attacker can influence is fixed-size or bounded by bytes it really sent (E5-R1 Tier A R1):
 *   - the frame header (<= 14 bytes) lives in one fixed buffer, so a header split into 1-byte TCP reads grows nothing;
 *   - a payload is copied into one buffer that grows geometrically up to the length the header announced (which T9
 *     already capped), never a list of incoming chunks (no per-chunk object overhead, no retained read buffers);
 *   - a fragmented message keeps at most maxFragments frames (0-byte ones count) and never stores empty payloads;
 *   - every control-frame write (pong, ping) checks the write queue first: a peer that floods pings and never reads is
 *     terminated at maxBufferedBytes instead of growing socket.writableLength.
 */
class WsConn {
  constructor(socket, { maxMessageBytes, maxFragments = 128, maxBufferedBytes = 8 * 1024 * 1024, closeGraceMs = 1000 }) {
    this.socket = socket;
    this.maxMessageBytes = maxMessageBytes;
    this.maxFragments = maxFragments;
    this.maxBufferedBytes = maxBufferedBytes;
    this.closeGraceMs = closeGraceMs;
    this.hdr = Buffer.alloc(14);
    this.hdrLen = 0;
    this.cur = null; // frame being received: { fin, opcode, len, mask, buf, got }
    this.frag = null; // message being received: { bytes, count, parts }
    this.closing = false;
    this.alive = true;
    this.onText = () => {};
    this.onClose = () => {};
    this.onOverflow = () => {};
    this.decoder = new TextDecoder("utf-8", { fatal: true });
    socket.on("data", (c) => this.onData(c));
    socket.on("close", () => this.finish());
    socket.on("error", () => this.finish());
    socket.on("end", () => this.close(1000));
  }
  get bufferedAmount() {
    return this.socket.writableLength;
  }
  /** Control-frame write behind the backpressure cap: over it, the peer is not reading, so drop it. */
  writeControl(opcode, payload) {
    if (this.closing) return false;
    if (this.socket.writableLength > this.maxBufferedBytes) {
      this.onOverflow();
      this.terminate();
      return false;
    }
    const [h, p] = encodeFrame(opcode, payload);
    this.socket.write(Buffer.concat([h, p]));
    return true;
  }
  sendText(str) {
    if (this.closing) return false;
    const [h, p] = encodeFrame(0x1, Buffer.from(str, "utf8"));
    this.socket.cork();
    this.socket.write(h);
    this.socket.write(p);
    this.socket.uncork();
    return true;
  }
  sendJson(obj) {
    return this.sendText(JSON.stringify(obj));
  }
  ping() {
    return this.writeControl(0x9, EMPTY);
  }
  /** Starts the closing handshake; the application stops using this connection immediately (onClose fires now). */
  close(code = 1000, reason = "") {
    if (this.closing) return;
    this.closing = true;
    try {
      const r = Buffer.from(String(reason).slice(0, 100), "utf8");
      const body = Buffer.alloc(2 + r.length);
      body.writeUInt16BE(code, 0);
      r.copy(body, 2);
      const [h, p] = encodeFrame(0x8, body);
      this.socket.write(Buffer.concat([h, p]));
      this.socket.end();
    } catch {}
    const t = setTimeout(() => this.socket.destroy(), this.closeGraceMs);
    t.unref?.();
    this.fire(code);
  }
  terminate() {
    this.closing = true;
    this.socket.destroy();
    this.fire(1006);
  }
  finish() {
    this.closing = true;
    this.fire(1006);
  }
  fire(code) {
    if (this.fired) return;
    this.fired = true;
    this.cur = null;
    this.frag = null;
    try {
      this.onClose(code);
    } catch {}
  }
  onData(chunk) {
    if (this.closing) return;
    this.alive = true;
    let i = 0;
    while (i < chunk.length && !this.closing) {
      if (!this.cur) {
        const need = this.hdrLen < 2 ? 2 : headerSize(this.hdr[1]);
        const k = Math.min(need - this.hdrLen, chunk.length - i);
        chunk.copy(this.hdr, this.hdrLen, i, i + k);
        this.hdrLen += k;
        i += k;
        if (this.hdrLen < need) continue;
        if (need === 2) this.checkHead();
        else this.startFrame(need);
        continue;
      }
      const cur = this.cur;
      const k = Math.min(cur.len - cur.got, chunk.length - i);
      if (cur.buf.length < cur.got + k) {
        const grown = Buffer.allocUnsafe(Math.min(cur.len, Math.max(cur.got + k, cur.buf.length * 2, 16 * 1024)));
        cur.buf.copy(grown, 0, 0, cur.got);
        cur.buf = grown;
      }
      const { buf, mask } = cur;
      for (let j = 0; j < k; j++) buf[cur.got + j] = chunk[i + j] ^ mask[(cur.got + j) & 3];
      cur.got += k;
      i += k;
      if (cur.got === cur.len) this.endFrame();
    }
  }
  /** First two header bytes: everything except the extended length is checked before more is read. */
  checkHead() {
    const [b0, b1] = this.hdr;
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    if (b0 & 0x70) return this.close(1002, "rsv");
    if (!(b1 & 0x80)) return this.close(1002, "unmasked");
    if (opcode & 0x8) {
      // control frames may sit between the fragments of a message (RFC 6455 §5.4); they never touch this.frag
      if (!fin || (b1 & 0x7f) > 125 || (opcode !== 0x8 && opcode !== 0x9 && opcode !== 0xa)) return this.close(1002, "bad control");
      return;
    }
    if (opcode === 0x2) return this.close(1003, "text only");
    if (opcode !== 0x0 && opcode !== 0x1) return this.close(1002, "opcode");
    if ((opcode === 0x0) !== Boolean(this.frag)) return this.close(1002, "fragment");
    // every data frame counts, 0-byte continuations included: a message is at most maxFragments frames
    if (this.frag && this.frag.count >= this.maxFragments) return this.close(1009, "too many fragments");
  }
  /** Whole header in: T9 caps the size from the HEADER, before any payload is buffered, decoded or JSON-parsed. */
  startFrame(size) {
    const h = this.hdr;
    let len = h[1] & 0x7f;
    if (len === 126) len = h.readUInt16BE(2);
    else if (len === 127) {
      const hi = h.readUInt32BE(2);
      len = hi >= 0x200000 ? Infinity : hi * 2 ** 32 + h.readUInt32BE(6);
    }
    const opcode = h[0] & 0x0f;
    if (!(opcode & 0x8) && (this.frag?.bytes ?? 0) + len > this.maxMessageBytes) return this.close(1009, "too big");
    this.cur = { fin: (h[0] & 0x80) !== 0, opcode, len, mask: Buffer.from(h.subarray(size - 4, size)), buf: EMPTY, got: 0 };
    this.hdrLen = 0;
    if (len === 0) this.endFrame();
  }
  endFrame() {
    const { fin, opcode, buf } = this.cur;
    this.cur = null;
    if (opcode === 0x9) return void this.writeControl(0xa, buf);
    if (opcode === 0x8) {
      const code = buf.length >= 2 ? buf.readUInt16BE(0) : 1000;
      return this.close(code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1000);
    }
    if (opcode === 0xa) return;
    if (!this.frag) this.frag = { bytes: 0, count: 0, parts: [] };
    this.frag.count++;
    if (buf.length) {
      this.frag.parts.push(buf);
      this.frag.bytes += buf.length;
    }
    if (!fin) return;
    const { parts } = this.frag;
    this.frag = null;
    const whole = parts.length === 1 ? parts[0] : Buffer.concat(parts);
    let text;
    try {
      text = this.decoder.decode(whole);
    } catch {
      return this.close(1007, "utf8");
    }
    try {
      this.onText(text);
    } catch {
      this.close(1011);
    }
  }
}

// ---- static client (dist-remote/) ------------------------------------------------------------------------------------

// Non-executable types the remote app loads by absolute path from public/ (icons, ui/ and office/ art, fonts, manifest).
// Never .js/.html/.json/.txt outside assets/: sw.js, how-it-works.html and every other public/ file stay 404.
const PUBLIC_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".ico", ".woff", ".woff2", ".webmanifest"]);
const DAY = "public, max-age=86400";
// Served directories: caching, how many path segments below the dir, and the extension allowlist (null = any).
// assets/ names are content-hashed by vite (immutable); the rest come from public/ unhashed, so they get a day.
const STATIC_DIRS = {
  assets: { cache: "public, max-age=31536000, immutable", depth: 1, exts: null },
  fonts: { cache: DAY, depth: 1, exts: PUBLIC_EXTS },
  office: { cache: DAY, depth: 1, exts: PUBLIC_EXTS },
  ui: { cache: DAY, depth: 2, exts: PUBLIC_EXTS }, // ui/*.png plus ui/u3/*.png and ui/busts/*.png
};
// Top-level files besides index.html: one segment with a PUBLIC_EXTS extension (vibesquad.ico, vibesquad-192/512.png,
// vibesquad-mark-*.png, cast.png, manifest.webmanifest). Never sw.js (lead decision, E5-R1): a service worker sits outside
// SRI and survives updates, so it would outlive any fix to the pinned client.
const ROOT_CACHE = { "manifest.webmanifest": "no-store" };

/** Splits `rest` into at most `depth` percent-decoded plain segments, or returns a status. */
function staticSegments(rest, depth) {
  if (rest.includes("\\") || rest.includes("\0")) return { status: 400 };
  const raw = rest.split("/");
  if (raw.length > depth) return { status: 404 };
  const names = [];
  for (const seg of raw) {
    let name;
    try {
      name = decodeURIComponent(seg);
    } catch {
      return { status: 400 };
    }
    if (name.includes("\0") || name.includes("\\")) return { status: 400 };
    // Plain characters, no leading dot: rules out "", ".", "..", "%2e%2e", "%2f", "%5c", "%00" and dotfiles at once.
    if (!SEGMENT_RE.test(name)) return { status: 404 };
    names.push(name);
  }
  return { names };
}

/** Maps a raw request target to a file under staticDir, or a status. Never follows `..`, encoded or not, or symlinks out. */
export function resolveStaticTarget(rawUrl, staticDir) {
  const raw = String(rawUrl ?? "");
  if (!raw.startsWith("/") || raw.startsWith("//")) return { status: 400 };
  const path = raw.split(/[?#]/, 1)[0];
  if (path === "/" || path === "/pair") return { file: join(staticDir, "index.html"), html: true };
  if (path === "/try-sandbox") return { file: join(staticDir, "try-sandbox.html"), html: true, sandbox: true };
  const dir = /^\/([a-z]+)\//.exec(path)?.[1];
  const cfg = dir === undefined ? { cache: DAY, depth: 1, exts: PUBLIC_EXTS } : Object.hasOwn(STATIC_DIRS, dir) ? STATIC_DIRS[dir] : null;
  if (!cfg) return { status: 404 };
  const seg = staticSegments(dir === undefined ? path.slice(1) : path.slice(dir.length + 2), cfg.depth);
  if (seg.status) return seg;
  const last = seg.names[seg.names.length - 1];
  if (cfg.exts && !cfg.exts.has(extname(last))) return { status: 404 }; // case-sensitive: public/ is all lowercase
  const root = dir === undefined ? resolve(staticDir) : resolve(staticDir, dir);
  const file = resolve(root, ...seg.names);
  if (!file.startsWith(root + sep)) return { status: 404 };
  return {
    file,
    root,
    cache: dir === undefined ? (Object.hasOwn(ROOT_CACHE, last) ? ROOT_CACHE[last] : DAY) : cfg.cache,
    cors: isCorsPublicAsset(dir, last),
  };
}

function readContained(file, root) {
  try {
    const real = realpathSync(file);
    const realRoot = realpathSync(root);
    if (!real.startsWith(realRoot + sep)) return null; // a symlink pointing out of the static dir
    if (!statSync(real).isFile()) return null;
    return readFileSync(real);
  } catch {
    return null;
  }
}

// ---- the relay -------------------------------------------------------------------------------------------------------

/**
 * createRelayServer({ host, port, staticDir, allowedHostId, trustProxy, ... }) -> { server, listen(), close(), stats() }
 * host must be loopback (Funnel is the only external listener). Limits are injectable for tests.
 */
export function createRelayServer(opts = {}) {
  const {
    host = "127.0.0.1",
    port = DEFAULT_PORT,
    staticDir = resolve(dirname(fileURLToPath(import.meta.url)), "..", "dist-remote"),
    allowedHostId = "",
    trustProxy = true,
    maxConnsPerIp = 8,
    maxConnectsPerIpPerMin = 30,
    rateWindowMs = 60_000,
    maxClientsPerHost = 64,
    maxSockets = 2048,
    maxTrackedIps = 50_000,
    hostAuthTimeoutMs = 10_000,
    pingIntervalMs = 30_000,
    maxBufferedBytes = 8 * 1024 * 1024,
    maxMessageBytes = MAX_WIRE_CHARS,
    maxFragments = 128,
    clientHelloTimeoutMs = 10_000,
    maxConnections = maxSockets + 256,
    headersTimeoutMs = 10_000,
    requestTimeoutMs = 15_000,
    httpIdleTimeoutMs = 30_000,
    now = Date.now,
    onEvent = () => {},
  } = opts;
  if (!LOOPBACK_BIND.has(String(host))) throw new Error(`relay-server binds loopback only (Funnel terminates TLS); refusing host ${host}`);
  if (allowedHostId && !HOST_ID_RE.test(allowedHostId)) throw new Error("relay-server: VS_RELAY_ALLOWED_HOST_ID is not a valid hostId");
  const staticRoot = resolve(staticDir);
  const event = (e) => {
    try {
      onEvent(e);
    } catch {}
  };

  const slots = new Map(); // hostId -> { host: Conn|null, clients: Map<cid, Conn> }
  const ipConns = new Map(); // ip -> open socket count
  const ipHits = new Map(); // ip -> connect timestamps inside the window
  const conns = new Set();
  let pendingHosts = 0;

  const slotFor = (hostId) => {
    let s = slots.get(hostId);
    if (!s) slots.set(hostId, (s = { host: null, clients: new Map() }));
    return s;
  };
  const dropSlotIfEmpty = (hostId) => {
    const s = slots.get(hostId);
    if (s && !s.host && s.clients.size === 0) slots.delete(hostId);
  };
  function sweepIps() {
    const t = now();
    for (const [ip, hits] of ipHits) {
      const live = hits.filter((x) => t - x < rateWindowMs);
      if (live.length) ipHits.set(ip, live);
      else ipHits.delete(ip);
    }
  }

  function headerLines(status, extra = {}) {
    const text = { 400: "Bad Request", 403: "Forbidden", 404: "Not Found", 426: "Upgrade Required", 429: "Too Many Requests", 503: "Service Unavailable" }[status] ?? "Error";
    const h = { ...SECURITY_HEADERS, "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8", Connection: "close", ...extra };
    const body = `${text}\n`;
    h["Content-Length"] = String(Buffer.byteLength(body));
    return `HTTP/1.1 ${status} ${text}\r\n${Object.entries(h).map(([k, v]) => `${k}: ${v}`).join("\r\n")}\r\n\r\n${body}`;
  }
  function rejectUpgrade(socket, status, reason, role) {
    event({ type: "ws-rejected", status, reason, role });
    try {
      socket.end(headerLines(status));
    } catch {}
    const t = setTimeout(() => socket.destroy(), 1000);
    t.unref?.();
  }

  function onUpgrade(req, socket, head) {
    socket.on("error", () => {});
    const raw = String(req.url ?? "");
    const q = raw.indexOf("?");
    const path = q < 0 ? raw : raw.slice(0, q);
    if (req.method !== "GET" || path !== "/ws") return rejectUpgrade(socket, 404, "path");
    const ip = clientIp(req, trustProxy);
    // T8/T9 rate cap: every upgrade attempt from this IP counts, valid or not.
    const t = now();
    let hits = ipHits.get(ip);
    if (!hits && ipHits.size >= maxTrackedIps) {
      sweepIps();
      if (ipHits.size >= maxTrackedIps) return rejectUpgrade(socket, 503, "ip-table-full");
    }
    hits = (hits ?? []).filter((x) => t - x < rateWindowMs);
    if (hits.length >= maxConnectsPerIpPerMin) {
      ipHits.set(ip, hits);
      return rejectUpgrade(socket, 429, "ip-rate");
    }
    hits.push(t);
    ipHits.set(ip, hits);

    const params = new URLSearchParams(q < 0 ? "" : raw.slice(q + 1));
    const ids = params.getAll("hostId");
    const roles = params.getAll("role");
    const hostId = ids[0] ?? "";
    const role = roles[0] ?? "";
    if (ids.length !== 1 || roles.length !== 1 || !HOST_ID_RE.test(hostId) || (role !== "host" && role !== "client")) {
      return rejectUpgrade(socket, 400, "query");
    }
    if (allowedHostId && hostId !== allowedHostId) return rejectUpgrade(socket, 403, "host-not-allowed", role);
    const key = String(req.headers["sec-websocket-key"] ?? "");
    // RFC 6455 §4.2.1: Connection must carry the Upgrade token (it may list others, e.g. "keep-alive, Upgrade").
    const connTokens = String(req.headers.connection ?? "").split(",").map((x) => x.trim().toLowerCase());
    if (
      !connTokens.includes("upgrade") ||
      String(req.headers.upgrade ?? "").toLowerCase() !== "websocket" ||
      String(req.headers["sec-websocket-version"] ?? "") !== "13" ||
      decodeB64(key, 16) === null
    ) {
      return rejectUpgrade(socket, 400, "handshake", role);
    }
    if ((ipConns.get(ip) ?? 0) >= maxConnsPerIp) return rejectUpgrade(socket, 429, "ip-concurrent", role);
    if (conns.size >= maxSockets) return rejectUpgrade(socket, 503, "server-full", role);
    if (role === "client" && (slots.get(hostId)?.clients.size ?? 0) >= maxClientsPerHost) return rejectUpgrade(socket, 503, "host-full", role);

    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.setNoDelay(true);
    socket.setKeepAlive(true, pingIntervalMs);
    socket.setTimeout(0); // the HTTP idle timeout is for requests; WsConn has its own liveness sweep
    const conn = new WsConn(socket, { maxMessageBytes, maxFragments, maxBufferedBytes });
    conn.onOverflow = () => event({ type: "write-backpressure", role });
    conn.ip = ip;
    conn.role = role;
    conn.hostId = hostId;
    conns.add(conn);
    ipConns.set(ip, (ipConns.get(ip) ?? 0) + 1);
    const release = () => {
      conns.delete(conn);
      const n = (ipConns.get(ip) ?? 1) - 1;
      if (n > 0) ipConns.set(ip, n);
      else ipConns.delete(ip);
    };
    if (role === "host") startHost(conn, release);
    else startClient(conn, release);
    if (head?.length) conn.onData(head);
  }

  // role=host: challenge first; the slot is only touched once the proof verifies (a squatter never displaces a live host).
  function startHost(conn, release) {
    const { hostId } = conn;
    const eph = generateKeyPairSync("x25519");
    const nonce = randomBytes(32);
    const ephPubRaw = Buffer.from(eph.publicKey.export({ format: "jwk" }).x, "base64url");
    let authed = false;
    pendingHosts++;
    const timer = setTimeout(() => {
      event({ type: "host-auth-timeout", role: "host" });
      conn.close(1008, "auth timeout");
    }, hostAuthTimeoutMs);
    timer.unref?.();
    conn.onClose = () => {
      clearTimeout(timer);
      release();
      if (!authed) {
        pendingHosts--;
        return;
      }
      const slot = slots.get(hostId);
      if (slot?.host !== conn) return; // already replaced: the new host owns the slot
      slot.host = null;
      for (const c of [...slot.clients.values()]) closeClient(c, 1001, "host gone");
      event({ type: "host-down", role: "host" });
      dropSlotIfEmpty(hostId);
    };
    conn.onText = (text) => {
      let m;
      try {
        m = JSON.parse(text);
      } catch {
        return conn.close(1008, "bad frame");
      }
      if (!authed) {
        if (m?.t !== "host-auth" || !verifyHostAuth({ hostId, ephPrivateKey: eph.privateKey, nonce, frame: m })) {
          event({ type: "host-auth-failed", role: "host" });
          return conn.close(1008, "host proof failed");
        }
        authed = true;
        pendingHosts--;
        clearTimeout(timer);
        const slot = slotFor(hostId);
        const prior = slot.host;
        slot.host = conn;
        if (prior) {
          event({ type: "host-replaced", role: "host" });
          for (const c of [...slot.clients.values()]) closeClient(c, 1012, "host replaced");
          prior.close(1008, "replaced");
        }
        conn.sendJson({ t: "host-ok" });
        event({ type: "host-up", role: "host" });
        return;
      }
      const slot = slots.get(hostId);
      if (slot?.host !== conn || !m || typeof m !== "object") return;
      const cid = typeof m.cid === "string" ? m.cid : "";
      const client = slot.clients.get(cid);
      if (!client || client.host !== conn) return;
      if (m.t === "msg" && typeof m.b === "string") {
        if (client.bufferedAmount > maxBufferedBytes) {
          event({ type: "client-backpressure", role: "client" });
          closeClient(client, 1013, "slow client");
          return conn.sendJson({ t: "close", cid });
        }
        client.sendJson({ t: "msg", b: m.b });
      } else if (m.t === "close") {
        closeClient(client, 1000, "");
      }
    };
    conn.sendJson({ t: "host-challenge", pub: ephPubRaw.toString("base64"), nonce: nonce.toString("base64") });
  }

  // Relay- or host-initiated close of a client: the host is told separately where it needs to be (never echoed back).
  function closeClient(client, code, reason) {
    client.closedByHost = true;
    client.sendJson({ t: "close" });
    client.close(code, reason);
  }

  function startClient(conn, release) {
    const { hostId } = conn;
    const slot = slots.get(hostId);
    if (!slot?.host) {
      // No proven host: tell the client plainly (it shows "host offline?") instead of holding a socket nobody serves.
      conn.onClose = release;
      conn.sendJson({ t: "close" });
      return conn.close(1013, "host offline");
    }
    const cid = randomBytes(12).toString("base64url");
    conn.cid = cid;
    conn.host = slot.host;
    slot.clients.set(cid, conn);
    // A real client sends its E2EE handshake (msg1) as soon as the socket opens. One that sends no msg at all (only
    // pings/pongs, or nothing) would otherwise hold a per-host client slot forever, so it gets the same bound as an
    // unproven host. After the first msg, idleness is the E2EE session's business (the host closes a cid it rejects).
    let helloed = false;
    const hello = setTimeout(() => {
      event({ type: "client-hello-timeout", role: "client" });
      conn.close(1008, "no handshake");
    }, clientHelloTimeoutMs);
    hello.unref?.();
    conn.onClose = () => {
      clearTimeout(hello);
      release();
      const s = slots.get(hostId);
      if (s?.clients.get(cid) === conn) s.clients.delete(cid);
      if (!conn.closedByHost && s?.host === conn.host) conn.host.sendJson({ t: "close", cid });
      dropSlotIfEmpty(hostId);
    };
    conn.onText = (text) => {
      let m;
      try {
        m = JSON.parse(text);
      } catch {
        return conn.close(1008, "bad frame");
      }
      if (m?.t === "msg" && typeof m.b === "string" && B64_RE.test(m.b)) {
        const h = conn.host;
        if (slots.get(hostId)?.host !== h) return closeClient(conn, 1001, "host gone");
        if (h.bufferedAmount > maxBufferedBytes) {
          event({ type: "host-backpressure", role: "client" });
          return conn.close(1013, "host busy"); // onClose tells the host
        }
        if (!helloed) {
          helloed = true;
          clearTimeout(hello);
        }
        h.sendJson({ t: "msg", cid, b: m.b });
        return;
      }
      if (m?.t === "close") return conn.close(1000);
      conn.close(1008, "bad frame");
    };
    conn.host.sendJson({ t: "open", cid });
  }

  function onRequest(req, res) {
    const send = (status, body, extra = {}, baseHeaders = SECURITY_HEADERS) => {
      const h = { ...baseHeaders, "Cache-Control": "no-store", "Content-Type": "text/plain; charset=utf-8", ...extra };
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
      h["Content-Length"] = String(buf.length);
      res.writeHead(status, h);
      res.end(req.method === "HEAD" ? undefined : buf);
    };
    if (req.method !== "GET" && req.method !== "HEAD") return send(405, "Method Not Allowed\n", { Allow: "GET, HEAD" });
    const raw = String(req.url ?? "");
    if (raw.split("?", 1)[0] === "/ws") return send(426, "Upgrade Required\n", { Upgrade: "websocket" });
    if (raw.split("?", 1)[0] === "/favicon.ico") {
      res.writeHead(204, { ...SECURITY_HEADERS, "Cache-Control": DAY });
      return res.end();
    }
    const target = resolveStaticTarget(raw, staticRoot);
    if (target.status) return send(target.status, target.status === 400 ? "Bad Request\n" : "Not Found\n");
    if (target.sandbox) {
      const body = readContained(target.file, staticRoot);
      if (!body) return send(503, "Try sandbox is not built (npx vite build --mode remote)\n", {}, TRY_SANDBOX_HEADERS);
      return send(200, body, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" }, TRY_SANDBOX_HEADERS);
    }
    if (target.html) {
      const body = readContained(target.file, staticRoot);
      if (!body) return send(503, "Relay client is not built (npx vite build --mode remote)\n");
      return send(200, body, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    }
    const body = readContained(target.file, target.root);
    if (!body) return send(404, "Not Found\n");
    send(200, body, {
      "Content-Type": MIME[extname(target.file).toLowerCase()] ?? "application/octet-stream",
      "Cache-Control": target.cache,
      ...(target.cors ? { "Access-Control-Allow-Origin": "*" } : {}),
    });
  }

  // Raw TCP sockets are bounded before any HTTP parsing (Funnel peers are all loopback, so no per-IP cap applies here):
  // maxConnections counts pre-upgrade, plain HTTP and upgraded sockets alike; a socket that never finishes its headers
  // is dropped at headersTimeoutMs (checked every second, not Node's default 30 s), and an idle HTTP socket (including a
  // slow reader stalling a static response) at httpIdleTimeoutMs.
  const server = createServer(
    {
      requestTimeout: requestTimeoutMs,
      headersTimeout: headersTimeoutMs,
      keepAliveTimeout: 5_000,
      connectionsCheckingInterval: Math.min(1_000, headersTimeoutMs),
    },
    onRequest,
  );
  server.maxConnections = maxConnections;
  server.setTimeout(httpIdleTimeoutMs);
  server.on("drop", () => event({ type: "tcp-dropped", reason: "max-connections" }));
  server.on("upgrade", onUpgrade);
  server.on("clientError", (_e, socket) => {
    try {
      if (socket.writable) socket.end(headerLines(400));
    } catch {}
    // end() only half-closes: a peer that never sends its FIN must not keep counting against maxConnections
    const t = setTimeout(() => socket.destroy(), 1000);
    t.unref?.();
  });

  // Liveness (half-open sockets): ping every interval; a socket that sent nothing at all (not even a pong) since the
  // previous ping is destroyed. Sweeps the per-IP rate table on the same tick.
  let ticker = null;
  const tick = () => {
    for (const c of [...conns]) {
      if (!c.alive) {
        event({ type: "idle-timeout", role: c.role });
        c.terminate();
        continue;
      }
      c.alive = false;
      c.ping();
    }
    sweepIps();
  };

  return {
    server,
    listen() {
      return new Promise((res, rej) => {
        server.once("error", rej);
        server.listen(port, host, () => {
          server.off("error", rej);
          ticker = setInterval(tick, pingIntervalMs);
          ticker.unref?.();
          const a = server.address();
          res({ host: a.address, port: a.port });
        });
      });
    },
    close() {
      clearInterval(ticker);
      for (const c of [...conns]) c.terminate();
      return new Promise((res) => server.close(() => res()));
    },
    stats: () => ({
      hosts: [...slots.values()].filter((s) => s.host).length,
      pendingHosts,
      clients: [...slots.values()].reduce((n, s) => n + s.clients.size, 0),
      sockets: conns.size,
      trackedIps: ipHits.size,
    }),
    hasActiveHost: (hostId) => Boolean(slots.get(hostId)?.host),
  };
}

/** CLI config from env (VS_RELAY_*). Only these variables are read; nothing under ~/.vibesquad. */
export function relayConfigFromEnv(env = process.env) {
  const port = env.VS_RELAY_PORT ? Number(env.VS_RELAY_PORT) : DEFAULT_PORT;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("VS_RELAY_PORT must be a port number");
  return {
    port,
    host: env.VS_RELAY_HOST || "127.0.0.1",
    allowedHostId: env.VS_RELAY_ALLOWED_HOST_ID || "",
    staticDir: env.VS_RELAY_STATIC_DIR ? resolve(env.VS_RELAY_STATIC_DIR) : undefined,
    trustProxy: !/^(0|false|no|off)$/i.test(String(env.VS_RELAY_TRUST_PROXY ?? "1")),
  };
}

const isMain = (() => {
  try {
    return Boolean(process.argv[1]) && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (isMain) {
  const cfg = relayConfigFromEnv();
  const relay = createRelayServer({
    ...cfg,
    onEvent: (e) => console.log(`[relay] ${e.type}${e.role ? ` role=${e.role}` : ""}${e.status ? ` status=${e.status}` : ""}${e.reason ? ` reason=${e.reason}` : ""}`),
  });
  const a = await relay.listen();
  console.log(`[relay] listening on http://${a.host}:${a.port} (allowlist ${cfg.allowedHostId ? "on" : "OFF: any hostId"}, trustProxy ${cfg.trustProxy ? "on" : "off"})`);
  const stop = () => relay.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
