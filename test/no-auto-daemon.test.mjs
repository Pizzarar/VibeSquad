// P5: VibeSquad never starts, probes or proxies to a Paseo daemon. These were the VIBESQUAD_NO_DAEMON gate tests; the gate is gone with the daemon.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

// Every `<recv>.<on|once|addListener|prependListener|prependOnceListener>(<'|"|`>upgrade<same quote>, <handler>)` in src.
// Starts are found loosely (any whitespace, any quote); the handler is everything after the comma up to the first `)`
// (an unclosed call has closed=false and is never allowed).
const UPGRADE_START = /([A-Za-z_$][\w$]*)?\s*\.\s*(on|once|addListener|prependListener|prependOnceListener)\s*\(\s*(['"`])upgrade\3\s*,/g;
export function upgradeListeners(src) {
  const out = [];
  for (const m of src.matchAll(UPGRADE_START)) {
    const rest = src.slice(m.index + m[0].length);
    const close = rest.indexOf(")");
    const args = close < 0 ? rest : rest.slice(0, close);
    out.push({ receiver: m[1] ?? "", method: m[2], quote: m[3], handler: args.trim(), call: m[0] + args, closed: close >= 0 });
  }
  return out;
}
// serve.mjs: exactly `httpsServer.on("upgrade", deviceRoutes.upgradeListener)` and `server.on("upgrade", deviceRoutes.upgradeListener)`
// (double quotes, one space after the comma, optional spaces before the `)`).
const SERVE_ALLOWED = (l) => l.closed && /^(httpsServer|server)\.on\("upgrade", deviceRoutes\.upgradeListener *$/.test(l.call);
export function badUpgradeListeners(src, allowed) { return upgradeListeners(src).filter((l) => !allowed(l)); }
// Other server/*.mjs files that legitimately register an upgrade listener today (one-line reason each).
const OTHER_ALLOWED = {
  // E5 standalone relay server (its own process/listener, not serve.mjs); routes its own E2EE relay WebSocket.
  "relay-server.mjs": (l) => l.closed && l.receiver === "server" && l.method === "on" && l.handler === "onUpgrade",
};

describe("no Paseo daemon is ever started or reached", () => {
  test("serve.mjs has no daemon autostart, listen-exposure check or /ws proxy", async () => {
    const s = read("server/serve.mjs");
    assert.doesNotMatch(s, /ensurePaseoDaemon|shouldAutoStartPaseoDaemon|checkDaemonListenExposure|proxyUpgrade|readPaseo/);
    // The only allowed upgrade listeners are the owner-gated device stream (server/device-ws.mjs), on these two servers.
    assert.deepEqual(badUpgradeListeners(s, SERVE_ALLOWED), []);
    assert.deepEqual(upgradeListeners(s).map((l) => l.receiver).sort(), ["httpsServer", "server"]);
    const mod = await import("../server/serve.mjs");
    assert.equal("shouldAutoStartPaseoDaemon" in mod, false);
  });

  test("upgrade-listener guard accepts only the two real serve.mjs lines and flags every other form", () => {
    for (const ok of ['httpsServer.on("upgrade", deviceRoutes.upgradeListener);', 'server.on("upgrade", deviceRoutes.upgradeListener);', 'server.on("upgrade", deviceRoutes.upgradeListener  );']) {
      assert.deepEqual(badUpgradeListeners(ok, SERVE_ALLOWED), [], ok);
      assert.equal(upgradeListeners(ok).length, 1, ok);
    }
    const bad = [
      "server.on('upgrade', deviceRoutes.upgradeListener);",
      "server.on(`upgrade`, deviceRoutes.upgradeListener);",
      'server.on("upgrade" , deviceRoutes.upgradeListener);',
      'server.on ( "upgrade",deviceRoutes.upgradeListener);',
      'server . on("upgrade", deviceRoutes.upgradeListener);',
      'server.once("upgrade", deviceRoutes.upgradeListener);',
      'server.addListener("upgrade", deviceRoutes.upgradeListener);',
      'server.prependListener("upgrade", deviceRoutes.upgradeListener);',
      'server.prependOnceListener("upgrade", deviceRoutes.upgradeListener);',
      'server.on("upgrade", deviceRoutes.upgradeListener.bind(this));',
      'server.on("upgrade", deviceRoutes.upgradeListenerX);',
      'server.on("upgrade", deviceRoutes.upgradeListener X);',
      'server.on("upgrade", deviceRoutes.upgradeListener(proxy));',
      'server.on("upgrade", proxyUpgrade);',
      "server.on('upgrade', () => {});",
      'server.on("upgrade", (req, sock) => proxy(req, sock));',
      'server.on("upgrade", deviceRoutes.upgradeListener',
      'meshHttpServer.on("upgrade", deviceRoutes.upgradeListener);',
    ];
    for (const b of bad) assert.equal(badUpgradeListeners(b, SERVE_ALLOWED).length, 1, b);
  });

  test("no other server/*.mjs registers an upgrade listener beyond the allowlist", () => {
    const seen = [];
    for (const f of readdirSync(new URL("../server/", import.meta.url)).filter((n) => n.endsWith(".mjs") && n !== "serve.mjs")) {
      const ls = upgradeListeners(read(`server/${f}`));
      if (!ls.length) continue;
      seen.push(f);
      const allowed = OTHER_ALLOWED[f];
      assert.ok(allowed, `${f} registers an upgrade listener and is not allowlisted`);
      assert.deepEqual(ls.filter((l) => !allowed(l)), [], f);
      assert.equal(ls.length, 1, `${f}: exactly one allowed upgrade listener`);
    }
    assert.deepEqual(seen.sort(), Object.keys(OTHER_ALLOWED).sort(), "allowlist entries must still be live");
  });

  test("the push watcher watches the runner only (no DaemonClient)", async () => {
    const s = read("server/push.mjs");
    assert.doesNotMatch(s, /DaemonClient|attachPaseo|paseoDaemonAlive|syncRunnerPushWatch/);
  });

  test("the Paseo backend, lane routing, daemon control and password modules are deleted", async () => {
    for (const f of ["server/backend/paseo-backend.mjs", "server/backend/paseo-cli.mjs", "server/backend/lane-routing.mjs", "server/paseo-control.mjs", "server/daemon-password.mjs", "plugin/index.ts", "plugin-screens/index.server.ts"]) {
      await assert.rejects(() => import(`../${f}`), /Cannot find module|ERR_MODULE_NOT_FOUND/, f);
    }
  });

  test("no package.json depends on @getpaseo", () => {
    for (const f of ["package.json", "server/package.json"]) assert.doesNotMatch(read(f), /@getpaseo/, f);
  });
});
