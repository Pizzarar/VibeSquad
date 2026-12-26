// Default test isolation (idea-1380): preloaded by `npm test` (via test/setup/hermetic.mjs) and imported by
// test/helpers/clean-env.mjs. Ensures a test that sets nothing cannot inherit live VIBESQUAD_*/VS_*/PASEO_*
// credentials/URLs/ports OR open a loopback TCP connection to the live VibeSquad server on :4180, while still
// allowing tests to spin up and talk to their own ephemeral localhost servers (port 0).
import net from "node:net";
import { hermeticizeEnv } from "../../scripts/test-child-env.mjs";

export const LIVE_SERVER_DEFAULT_PORT = 4180;
export const LIVE_SERVER_BLOCKED_CODE = "ERR_TEST_LIVE_SERVER_BLOCKED";

const GUARD_SYM = Symbol.for("vibesquad.test.liveServerGuard");

/** True when `host` resolves to the local machine (including empty/omitted, which Node defaults to localhost). */
export function isLoopbackHost(host) {
  if (host === undefined || host === null || host === "") return true;
  const h = String(host).trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h || h === "localhost" || h === "localhost.") return true;
  if (h === "::1" || h === "0:0:0:0:0:0:0:1" || h === "0.0.0.0" || h === "::") return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  return false;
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
 * Idempotently guards `net.Socket.prototype.connect` against loopback connections to `blockedPorts` (default: [4180]).
 * Intercepts `fetch`, `http`/`https`, `net`, `tls`, and `WebSocket` before any TCP SYN is sent.
 * Opt-out for deliberate live checks: `VS_ALLOW_LIVE_SERVER=1` or `VS_ALLOW_REAL_HOME=1`.
 */
export function installLiveServerGuard({ blockedPorts = [LIVE_SERVER_DEFAULT_PORT], env = process.env } = {}) {
  const ports = new Set(blockedPorts.map(Number).filter((p) => Number.isInteger(p) && p > 0));
  const existing = net.Socket.prototype[GUARD_SYM];
  const origConnect = existing ? existing.origConnect : net.Socket.prototype.connect;
  const prevState = existing ? { ports: existing.ports, env: existing.env } : null;

  const state = { origConnect, ports, env };
  net.Socket.prototype[GUARD_SYM] = state;

  if (!existing) {
    net.Socket.prototype.connect = function guardedConnect(...args) {
      const cur = net.Socket.prototype[GUARD_SYM];
      if (cur && cur.env?.VS_ALLOW_LIVE_SERVER !== "1" && cur.env?.VS_ALLOW_REAL_HOME !== "1") {
        const target = extractConnectTarget(args);
        if (target && cur.ports.has(target.port) && isLoopbackHost(target.host)) {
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

// Default preload behavior: scrub inherited live env, disable CLI model-drift probes, and block loopback :4180.
hermeticizeEnv(process.env);
process.env.VS_NO_MODEL_DRIFT = "1";
installLiveServerGuard();
