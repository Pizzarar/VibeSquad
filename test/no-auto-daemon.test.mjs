// P5: VibeSquad never starts, probes or proxies to a Paseo daemon. These were the VIBESQUAD_NO_DAEMON gate tests; the gate is gone with the daemon.
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const SERVER_DIR = fileURLToPath(new URL("../server/", import.meta.url));
const SERVER_SOURCE_RE = /\.(?:[cm]?js|[cm]?ts)$/;
const SERVER_DECL_RE = /\.d\.[cm]?ts$/;

// Walk a directory recursively for JS/TS source files (excluding .d.{ts,mts,cts} declaration files),
// returning POSIX-style paths relative to `dir`.
export function listServerSources(dir = SERVER_DIR, prefix = "") {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listServerSources(join(dir, entry.name), rel));
    else if (entry.isFile() && SERVER_SOURCE_RE.test(entry.name) && !SERVER_DECL_RE.test(entry.name)) out.push(rel);
  }
  return out;
}

// Inspect what immediately precedes a matched receiver name so `evil.server`, `evil?.server`,
// `evil["x"].server`, `evil . server`, `evil\n.server`, `evil. /* c */ server`, `evil.\n// c\nserver`,
// `#server`, `this.#server`, and Unicode-prefixed identifiers are not misread as bare `server`.
function receiverPrefix(src, index) {
  if (index > 0) {
    const adj = src[index - 1];
    if (adj === "#") return "#";
    if (/[\p{ID_Continue}$]/u.test(adj)) return adj;
  }
  let i = index;
  while (i > 0) {
    const ch = src[i - 1];
    if (ch === "\n" || ch === "\r") {
      const prevEnd = i - 1;
      const lineStart = Math.max(src.lastIndexOf("\n", prevEnd - 1), src.lastIndexOf("\r", prevEnd - 1)) + 1;
      const line = src.slice(lineStart, prevEnd);
      if (!line.trimEnd().endsWith("*/")) {
        const slash = line.indexOf("//");
        if (slash >= 0) {
          i = lineStart + slash;
          continue;
        }
      }
      i--;
      continue;
    }
    if (/\s/.test(ch)) {
      i--;
      continue;
    }
    if (i >= 2 && src[i - 2] === "*" && src[i - 1] === "/") {
      const open = src.lastIndexOf("/*", i - 2);
      if (open < 0) break;
      i = open;
      continue;
    }
    break;
  }
  if (i > 0 && src[i - 1] === ".") return i >= 2 && src[i - 2] === "?" ? "?." : ".";
  return "";
}

// Every `<recv>.<on|once|addListener|prependListener|prependOnceListener>(<'|"|`>upgrade<same quote>, <handler>)` in src.
// Starts are found loosely (any whitespace, any quote); the handler is everything after the comma up to the first `)`
// (an unclosed call has closed=false and is never allowed).
const UPGRADE_START = /([A-Za-z_$][\w$]*)?\s*\.\s*(on|once|addListener|prependListener|prependOnceListener)\s*\(\s*(['"`])upgrade\3\s*,/g;
export function upgradeListeners(src) {
  const out = [];
  for (const m of src.matchAll(UPGRADE_START)) {
    const prefix = m[1] ? receiverPrefix(src, m.index) : "";
    const rest = src.slice(m.index + m[0].length);
    const close = rest.indexOf(")");
    const args = close < 0 ? rest : rest.slice(0, close);
    out.push({ receiver: prefix + (m[1] ?? ""), method: m[2], quote: m[3], handler: args.trim(), call: prefix + m[0] + args, closed: close >= 0 });
  }
  return out;
}
// serve.mjs: exactly `httpsServer.on("upgrade", deviceRoutes.upgradeListener)` and `server.on("upgrade", deviceRoutes.upgradeListener)`
// (double quotes, one space after the comma, optional spaces before the `)`).
const SERVE_ALLOWED = (l) => l.closed && /^(httpsServer|server)\.on\("upgrade", deviceRoutes\.upgradeListener *$/.test(l.call);
export function badUpgradeListeners(src, allowed) { return upgradeListeners(src).filter((l) => !allowed(l)); }
// Other server source files that legitimately register an upgrade listener today (one-line reason each).
const OTHER_ALLOWED = {
  // E5 standalone relay server (its own process/listener, not serve.mjs); routes its own E2EE relay WebSocket.
  "relay-server.mjs": (l) => l.closed && l.receiver === "server" && l.method === "on" && l.handler === "onUpgrade",
};

function scanOtherServerSources(dir = SERVER_DIR, allowlist = OTHER_ALLOWED) {
  const seen = [];
  for (const f of listServerSources(dir)) {
    if (f === "serve.mjs") continue;
    const ls = upgradeListeners(readFileSync(join(dir, f), "utf8"));
    if (!ls.length) continue;
    seen.push(f);
    const allowed = allowlist[f];
    assert.ok(allowed, `${f} registers an upgrade listener and is not allowlisted`);
    assert.deepEqual(ls.filter((l) => !allowed(l)), [], f);
    assert.equal(ls.length, 1, `${f}: exactly one allowed upgrade listener`);
  }
  assert.deepEqual(seen.sort(), Object.keys(allowlist).sort(), "allowlist entries must still be live");
}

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
    for (const ok of [
      'httpsServer.on("upgrade", deviceRoutes.upgradeListener);',
      'server.on("upgrade", deviceRoutes.upgradeListener);',
      'server.on("upgrade", deviceRoutes.upgradeListener  );',
      '// comment\nserver.on("upgrade", deviceRoutes.upgradeListener);',
      'const r = cond ? server.on("upgrade", deviceRoutes.upgradeListener) : null;',
    ]) {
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
      'evil.server.on("upgrade", deviceRoutes.upgradeListener);',
      'evil?.server.on("upgrade", deviceRoutes.upgradeListener);',
      'evil["x"].server.on("upgrade", deviceRoutes.upgradeListener);',
      'evil . server.on("upgrade", deviceRoutes.upgradeListener);',
      'evil\n  .server.on("upgrade", deviceRoutes.upgradeListener);',
      'evil.\n  server.on("upgrade", deviceRoutes.upgradeListener);',
      'evil. /* c */ server.on("upgrade", deviceRoutes.upgradeListener);',
      'evil.\n// c\nserver.on("upgrade", deviceRoutes.upgradeListener);',
      'evil. // c\nserver.on("upgrade", deviceRoutes.upgradeListener);',
      'this.#server.on("upgrade", deviceRoutes.upgradeListener);',
      '#server.on("upgrade", deviceRoutes.upgradeListener);',
      '$server.on("upgrade", deviceRoutes.upgradeListener);',
      'evil.httpsServer.on("upgrade", deviceRoutes.upgradeListener);',
      'evil?.httpsServer.on("upgrade", deviceRoutes.upgradeListener);',
      'éserver.on("upgrade", deviceRoutes.upgradeListener);',
    ];
    for (const b of bad) assert.equal(badUpgradeListeners(b, SERVE_ALLOWED).length, 1, b);
    assert.equal(badUpgradeListeners('evil.server.on("upgrade", onUpgrade);', OTHER_ALLOWED["relay-server.mjs"]).length, 1);
  });

  test("no other server source file registers an upgrade listener beyond the allowlist", () => {
    scanOtherServerSources();
  });

  test("server source scan recurses into subfolders and covers .mjs, .cjs, .js, .ts, .mts, .cts", () => {
    const tmp = mkdtempSync(join(tmpdir(), "vs-upgrade-guard-"));
    try {
      mkdirSync(join(tmp, "registry/nested"), { recursive: true });
      mkdirSync(join(tmp, "hooks"), { recursive: true });
      mkdirSync(join(tmp, "storybook"), { recursive: true });
      writeFileSync(join(tmp, "serve.mjs"), 'server.on("upgrade", deviceRoutes.upgradeListener);');
      writeFileSync(join(tmp, "relay-server.mjs"), 'server.on("upgrade", onUpgrade);');
      writeFileSync(join(tmp, "types.d.mts"), 'server.on("upgrade", onUpgrade);');
      writeFileSync(join(tmp, "types.d.ts"), 'server.on("upgrade", onUpgrade);');
      writeFileSync(join(tmp, "README.md"), 'server.on("upgrade", onUpgrade);');
      assert.deepEqual(listServerSources(tmp), ["relay-server.mjs", "serve.mjs"]);
      scanOtherServerSources(tmp);

      const samples = [
        ["registry/nested/bad.mjs", 'evil.on("upgrade", proxy);'],
        ["hooks/bad.ts", 'evil.on("upgrade", proxy);'],
        ["storybook/bad.js", 'evil.on("upgrade", proxy);'],
        ["bad.cjs", 'evil.on("upgrade", proxy);'],
        ["bad.mts", 'evil.on("upgrade", proxy);'],
        ["bad.cts", 'evil.on("upgrade", proxy);'],
      ];
      for (const [rel, body] of samples) {
        const p = join(tmp, rel);
        writeFileSync(p, body);
        assert.throws(() => scanOtherServerSources(tmp), new RegExp(rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), rel);
        rmSync(p);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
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
