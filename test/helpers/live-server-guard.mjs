// Live-server socket guard primitives (idea-1380): pure exports with no top-level side effects so
// child processes can preload only the socket guard (live-server-guard-preload.mjs) without scrubbing
// test-supplied VIBESQUAD_*/VS_* env vars, while default-test-isolation.mjs runs both.
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const LIVE_SERVER_DEFAULT_PORT = 4180;
export const LIVE_SERVER_BLOCKED_CODE = "ERR_TEST_LIVE_SERVER_BLOCKED";

const GUARD_SYM = Symbol.for("vibesquad.test.liveServerGuard");
const CHILD_PRELOAD_URL = new URL("./live-server-guard-preload.mjs", import.meta.url).href;

/** Strip surrounding IPv6 brackets, trailing `%zone`, whitespace, and lowercase. */
function cleanHost(host) {
  return String(host).trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/%[^%]*$/, "");
}

function parseIpv4Octets(str) {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(str);
  if (!m) return null;
  const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  return octets.every((n) => n >= 0 && n <= 255) ? octets : null;
}

/** Expand a valid IPv6 literal (with optional dotted-quad IPv4 tail) to 8 zero-padded 4-hex groups, or null. */
function expandIpv6(str) {
  if (!str.includes(":")) return null;
  let s = str;
  const v4Tail = /:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(s);
  if (v4Tail) {
    const octets = parseIpv4Octets(v4Tail[1]);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    s = `${s.slice(0, v4Tail.index)}:${hi}:${lo}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  let groups;
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - (left.length + right.length);
    if (missing <= 0) return null;
    groups = [...left, ...Array(missing).fill("0"), ...right];
  } else {
    groups = s.split(":");
    if (groups.length !== 8) return null;
  }
  const out = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    out.push(g.padStart(4, "0"));
  }
  return out;
}

/** If `groups` is an IPv4-mapped IPv6 address (::ffff:0:0/96), return its dotted-quad IPv4 string, else null. */
function ipv4FromExpandedIpv6(groups) {
  if (
    groups[0] === "0000" &&
    groups[1] === "0000" &&
    groups[2] === "0000" &&
    groups[3] === "0000" &&
    groups[4] === "0000" &&
    groups[5] === "ffff"
  ) {
    const hi = parseInt(groups[6], 16);
    const lo = parseInt(groups[7], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

function normalizeAddress(raw) {
  const h = cleanHost(raw);
  if (!h) return null;
  const v4 = parseIpv4Octets(h);
  if (v4) return v4.join(".");
  const v6 = expandIpv6(h);
  if (v6) {
    const mapped = ipv4FromExpandedIpv6(v6);
    return mapped || v6.join(":");
  }
  return h;
}

function isLoopbackIpv4(str) {
  const octets = parseIpv4Octets(str);
  if (!octets) return false;
  return octets[0] === 127 || (octets[0] === 0 && octets[1] === 0 && octets[2] === 0 && octets[3] === 0);
}

/** True when `host` resolves to loopback/unspecified (including empty/omitted, ::ffff:7f00:1, ::ffff:0:0, 0.0.0.0, ::). */
export function isLoopbackHost(host) {
  if (host === undefined || host === null || host === "") return true;
  const h = cleanHost(host);
  if (!h || h === "localhost" || h === "localhost.") return true;
  if (isLoopbackIpv4(h)) return true;
  const v6 = expandIpv6(h);
  if (v6) {
    const mapped = ipv4FromExpandedIpv6(v6);
    if (mapped) return isLoopbackIpv4(mapped);
    const joined = v6.join(":");
    if (joined === "0000:0000:0000:0000:0000:0000:0000:0001" || joined === "0000:0000:0000:0000:0000:0000:0000:0000") {
      return true;
    }
  }
  return false;
}

/** Normalized set of all addresses currently assigned to this machine's network interfaces. */
export function getLocalInterfaceAddresses(networkInterfaces = os.networkInterfaces) {
  const addrs = new Set();
  let ifaces;
  try {
    ifaces = networkInterfaces();
  } catch {
    return addrs;
  }
  if (!ifaces || typeof ifaces !== "object") return addrs;
  for (const entries of Object.values(ifaces)) {
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      if (!entry || !entry.address) continue;
      const norm = normalizeAddress(entry.address);
      if (norm) addrs.add(norm);
    }
  }
  return addrs;
}

/** True when `host` is loopback/unspecified OR matches any local interface address (LAN/meshnet IPv4/IPv6). */
export function isLocalHost(host, { networkInterfaces = os.networkInterfaces } = {}) {
  if (isLoopbackHost(host)) return true;
  const norm = normalizeAddress(host);
  if (!norm) return false;
  return getLocalInterfaceAddresses(networkInterfaces).has(norm);
}

/** Extracts `{ host, port }` from any `net.Socket.prototype.connect` call form, or `null` for IPC/path sockets. */
export function extractConnectTarget(args) {
  if (!args || !args.length) return null;
  let first = args[0];
  // Node's net.connect / http.Agent / undici pass normalized `[options, cb]` as args[0].
  if (Array.isArray(first)) first = first[0];
  if (first && typeof first === "object") {
    if (first.path) return null;
    const port = Number(first.port);
    if (!Number.isInteger(port) || port <= 0) return null;
    return { port, host: first.host ?? first.hostname ?? "" };
  }
  if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first.trim()))) {
    const port = Number(first);
    if (!Number.isInteger(port) || port <= 0) return null;
    const host = typeof args[1] === "string" ? args[1] : "";
    return { port, host };
  }
  return null;
}

/**
 * Ensures `env.NODE_OPTIONS` includes `--import=<file URL>` for the child-process socket guard preload,
 * without adding duplicate entries. Uses a percent-encoded `file://` URL so spaces in paths need no quoting.
 */
export function ensureChildGuardNodeOptions(env = process.env, preloadTarget = CHILD_PRELOAD_URL) {
  const url = String(preloadTarget).startsWith("file://")
    ? String(preloadTarget)
    : pathToFileURL(path.resolve(String(preloadTarget))).href;
  const flag = `--import=${url}`;
  const current = typeof env.NODE_OPTIONS === "string" ? env.NODE_OPTIONS.trim() : "";
  if (current.includes(flag)) return env.NODE_OPTIONS;
  env.NODE_OPTIONS = current ? `${current} ${flag}` : flag;
  return env.NODE_OPTIONS;
}

function makeBlockedError(target) {
  const host = target.host || "localhost";
  return Object.assign(
    new Error(
      `TEST GUARD (idea-1380): blocked connection to live VibeSquad server ${host}:${target.port}. ` +
      `Bind an ephemeral server on port 0 in your test, or set VS_ALLOW_LIVE_SERVER=1 for an intentional live check.`,
    ),
    { code: LIVE_SERVER_BLOCKED_CODE, host, port: target.port },
  );
}

/**
 * Idempotently guards `net.Socket.prototype.connect` against local connections (loopback + local interface IPs)
 * to `blockedPorts` (default: [4180]). Intercepts `fetch`, `http`/`https`, `net`, `tls`, and `WebSocket` before
 * any TCP SYN is sent. Opt-out for deliberate live checks: `VS_ALLOW_LIVE_SERVER=1` or `VS_ALLOW_REAL_HOME=1`.
 */
export function installLiveServerGuard({
  blockedPorts = [LIVE_SERVER_DEFAULT_PORT],
  env = process.env,
  networkInterfaces = os.networkInterfaces,
} = {}) {
  const ports = new Set(blockedPorts.map(Number).filter((p) => Number.isInteger(p) && p > 0));
  const existing = net.Socket.prototype[GUARD_SYM];
  const origConnect = existing ? existing.origConnect : net.Socket.prototype.connect;
  const prevState = existing
    ? { ports: existing.ports, env: existing.env, networkInterfaces: existing.networkInterfaces }
    : null;

  const state = { origConnect, ports, env, networkInterfaces };
  net.Socket.prototype[GUARD_SYM] = state;

  if (!existing) {
    net.Socket.prototype.connect = function guardedConnect(...args) {
      const cur = net.Socket.prototype[GUARD_SYM];
      if (cur && cur.env?.VS_ALLOW_LIVE_SERVER !== "1" && cur.env?.VS_ALLOW_REAL_HOME !== "1") {
        const target = extractConnectTarget(args);
        if (target && cur.ports.has(target.port) && isLocalHost(target.host, { networkInterfaces: cur.networkInterfaces })) {
          const err = makeBlockedError(target);
          // Destroy on nextTick so http.ClientRequest / undici attach their error listeners before emission.
          process.nextTick(() => this.destroy(err));
          return this;
        }
      }
      return origConnect.apply(this, args);
    };
  }

  return {
    uninstall() {
      if (prevState) {
        net.Socket.prototype[GUARD_SYM] = { origConnect, ...prevState };
      } else {
        net.Socket.prototype.connect = origConnect;
        delete net.Socket.prototype[GUARD_SYM];
      }
    },
  };
}
