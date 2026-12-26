// Unit 1 (hub-try-relay-transport): relayed try-frame owner gate, relay-server /try-sandbox CSP + CORS,
// remoteSriPlugin multi-entry support, tryRelayFetch Range-sliced streaming client, and real-Chromium sandbox check.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { findBrowser, resolvePlaywright } from "../scripts/ui-overlap/env.mjs";
import { resetDevicesForTest } from "../server/auth.mjs";
import { createRelayServer, CSP, TRY_SANDBOX_CSP, TRY_SANDBOX_HEADERS } from "../server/relay-server.mjs";
import { createInProcessDispatcher } from "../server/relay-tunnel.mjs";
import { createTryFrameStore, TRY_FRAME_PREFIX } from "../server/try-frame.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import {
  createTryRelayFetch,
  createTryRelayRequestQueue,
  DEFAULT_MAX_RELAY_REQUESTS,
  DEFAULT_SLICE_BYTES,
} from "../src/tryRelayFetch.ts";

const tmpRoot = process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp", "hub681");
mkdirSync(tmpRoot, { recursive: true });
const tmp = mkdtempSync(join(tmpRoot, "try-relay-transport-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const PLAN_CSP =
  "default-src 'self'; connect-src 'self' wss:; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'";

const sha384 = (s) => `sha384-${createHash("sha384").update(s).digest("base64")}`;

function httpReq(port, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, method, path, headers }, (res) => {
      const chunks = [];
      res.on("data", (d) => chunks.push(d));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", reject);
    req.end();
  });
}

function makeBytes(len, seed = 17) {
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = (i * 31 + seed) & 0xff;
  return out;
}

function streamOf(chunks, { onCancel } = {}) {
  let i = 0;
  return new ReadableStream({
    pull(ctrl) {
      if (i >= chunks.length) return ctrl.close();
      ctrl.enqueue(chunks[i++]);
    },
    cancel(reason) {
      onCancel?.(reason);
    },
  });
}

async function readAll(body) {
  if (!body) return new Uint8Array(0);
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------

describe("relayed try-frame owner gate (server/vibesquad-api.mjs)", () => {
  test("relayed non-owner/revoked/agent callers get 403 before handleAssetRequest; owner gets 200/206; LAN unchanged", async () => {
    const home = join(tmp, "api-home");
    const rootDir = join(tmp, "api-root");
    mkdirSync(join(home, ".vibesquad"), { recursive: true });
    mkdirSync(rootDir, { recursive: true });

    const vsHome = process.env.VIBESQUAD_HOME || join(process.env.HOME, ".vibesquad");
    mkdirSync(vsHome, { recursive: true });
    const realDevFile = join(vsHome, "devices.json");
    const savedDevices = (() => {
      try { return readFileSync(realDevFile, "utf8"); } catch { return null; }
    })();
    const tokenHash = (s) => createHash("sha256").update(s).digest("hex");
    const nowIso = new Date().toISOString();
    writeFileSync(
      realDevFile,
      JSON.stringify({
        devices: [
          { id: "owner-1", name: "Owner Phone", role: "owner", tokenHash: tokenHash("tok-owner-1"), createdAt: nowIso, lastSeenAt: nowIso },
          { id: "tester-1", name: "Tester", role: "bug-tester", allowedTeams: ["demo"], tokenHash: tokenHash("tok-tester-1"), createdAt: nowIso, lastSeenAt: nowIso },
          { id: "playtest-1", name: "Playtester", role: "owner-playtest", tokenHash: tokenHash("tok-playtest-1"), createdAt: nowIso, lastSeenAt: nowIso },
        ],
      }),
    );
    chmodSync(realDevFile, 0o600);
    resetDevicesForTest();

    const payload = Buffer.from("0123456789abcdefghijklmnopqrstuvwxyz");
    let assetCalls = 0;
    const fakeTryFrame = {
      issueToken: () => ({ status: 200, url: `${TRY_FRAME_PREFIX}/abcdefghijklmnopqrstuvwx/`, expiresAt: new Date(Date.now() + 60_000).toISOString() }),
      handleAssetRequest: (req, res) => {
        assetCalls++;
        if (req.headers.range === "bytes=0-9") {
          res.statusCode = 206;
          res.setHeader("content-type", "application/octet-stream");
          res.setHeader("content-range", `bytes 0-9/${payload.length}`);
          res.setHeader("content-length", "10");
          res.end(req.method === "HEAD" ? undefined : payload.subarray(0, 10));
          return;
        }
        res.statusCode = 200;
        res.setHeader("content-type", "text/html; charset=utf-8");
        res.setHeader("content-length", String(payload.length));
        res.end(req.method === "HEAD" ? undefined : payload);
      },
    };

    try {
      const mw = createVibesquadMiddleware(rootDir, { homeDir: home, tryFrame: fakeTryFrame });
      const dispatch = createInProcessDispatcher((req, res) => mw(req, res, () => {
        res.statusCode = 404;
        res.end("unhandled");
      }));
      const assetPath = `${TRY_FRAME_PREFIX}/abcdefghijklmnopqrstuvwx/index.html`;

      // Non-owner, playtest, unknown/revoked devices all get 403 BEFORE handleAssetRequest runs.
      for (const deviceId of ["tester-1", "playtest-1", "revoked-999"]) {
        for (const method of ["GET", "HEAD"]) {
          const r = await dispatch({ method, path: assetPath, headers: {}, deviceId });
          assert.equal(r.status, 403, `${deviceId} ${method}`);
          assert.equal(assetCalls, 0, `${deviceId} ${method} must not reach handleAssetRequest`);
        }
      }

      // Relayed request carrying agent headers must also be refused.
      const agentRes = await dispatch({
        method: "GET",
        path: assetPath,
        headers: { "x-vs-agent-id": "agent-1", "x-vs-agent-token": "fake" },
        deviceId: "owner-1",
      });
      assert.equal(agentRes.status, 403);
      assert.equal(assetCalls, 0);

      // Relayed owner gets 200 and 206.
      const ownerFull = await dispatch({ method: "GET", path: assetPath, headers: {}, deviceId: "owner-1" });
      assert.equal(ownerFull.status, 200);
      assert.equal(ownerFull.body.toString("utf8"), payload.toString("utf8"));
      const ownerRange = await dispatch({ method: "GET", path: assetPath, headers: { range: "bytes=0-9" }, deviceId: "owner-1" });
      assert.equal(ownerRange.status, 206);
      assert.equal(ownerRange.headers["content-range"], `bytes 0-9/${payload.length}`);
      assert.equal(ownerRange.body.toString("utf8"), "0123456789");
      assert.equal(assetCalls, 2);

      // Direct LAN/desktop request (no relayDevice) still works without device auth.
      const lanSrv = createServer((req, res) => mw(req, res, () => {
        res.statusCode = 404;
        res.end("unhandled");
      }));
      await new Promise((r) => lanSrv.listen(0, "127.0.0.1", r));
      try {
        const lanRes = await httpReq(lanSrv.address().port, "GET", assetPath);
        assert.equal(lanRes.status, 200);
        assert.equal(lanRes.body.toString("utf8"), payload.toString("utf8"));
        assert.equal(assetCalls, 3);
      } finally {
        await new Promise((r) => lanSrv.close(r));
      }
    } finally {
      if (savedDevices === null) rmSync(realDevFile, { force: true });
      else writeFileSync(realDevFile, savedDevices);
      resetDevicesForTest();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe("relay-server /try-sandbox route and /assets CORS", () => {
  const staticDir = join(tmp, "dist-remote");
  mkdirSync(join(staticDir, "assets"), { recursive: true });
  mkdirSync(join(staticDir, "fonts"), { recursive: true });
  mkdirSync(join(staticDir, "ui"), { recursive: true });
  const scriptSrc = "console.log('sandbox ok');";
  const scriptHash = sha384(scriptSrc);
  writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>VS main</title>");
  writeFileSync(
    join(staticDir, "try-sandbox.html"),
    `<!doctype html><meta charset="utf-8"><script type="module" src="./assets/try-sandbox-abc12345.js" integrity="${scriptHash}" crossorigin="anonymous"></script>`,
  );
  writeFileSync(join(staticDir, "assets", "try-sandbox-abc12345.js"), scriptSrc);
  writeFileSync(join(staticDir, "assets", "app-abc123.js"), "console.log('app');");
  writeFileSync(join(staticDir, "assets", "inline-0123456789.js"), "window.__x=1;");
  writeFileSync(join(staticDir, "assets", "style-AbC12345.css"), "body{}");
  writeFileSync(join(staticDir, "assets", "unhashed.js"), "console.log('nohash');");
  writeFileSync(join(staticDir, "assets", "data-123456.json"), "{}");
  writeFileSync(join(staticDir, "assets", "page-123456.html"), "<p>no</p>");
  writeFileSync(join(staticDir, "assets", "manifest-123456.webmanifest"), "{}");
  writeFileSync(join(staticDir, "fonts", "mono.woff2"), "wOF2");
  writeFileSync(join(staticDir, "ui", "a.png"), "PNG");
  writeFileSync(join(staticDir, "manifest.webmanifest"), '{"name":"VS"}');
  writeFileSync(join(staticDir, "sw.js"), "self.addEventListener('fetch',()=>{})");

  test("serves /try-sandbox with strict sandbox CSP; main CSP byte-identical; sw.js 404; ACAO:* only on hashed assets", async () => {
    const relay = createRelayServer({ port: 0, staticDir });
    const { port } = await relay.listen();
    try {
      // Main page headers byte-identical (must never gain 'unsafe-eval')
      assert.equal(CSP, PLAN_CSP);
      assert.doesNotMatch(CSP, /unsafe-eval/i);
      for (const p of ["/", "/pair"]) {
        const r = await httpReq(port, "GET", p);
        assert.equal(r.status, 200, p);
        assert.equal(r.headers["content-security-policy"], PLAN_CSP);
        assert.equal(r.headers["x-content-type-options"], "nosniff");
        assert.equal(r.headers["referrer-policy"], "no-referrer");
        assert.equal(r.headers["cross-origin-opener-policy"], "same-origin");
        assert.equal(r.headers["cache-control"], "no-store");
        assert.equal(r.headers["access-control-allow-origin"], undefined, `${p} must not set ACAO`);
      }

      // /try-sandbox strict headers
      for (const p of ["/try-sandbox", "/try-sandbox?t=1"]) {
        const r = await httpReq(port, "GET", p);
        assert.equal(r.status, 200, p);
        assert.match(r.headers["content-type"], /^text\/html/);
        const csp = r.headers["content-security-policy"];
        assert.equal(csp, TRY_SANDBOX_CSP);
        assert.match(csp, /(?:^|;\s*)sandbox allow-scripts allow-forms allow-pointer-lock(?:;|$)/);
        assert.doesNotMatch(csp, /allow-same-origin|allow-top-navigation|allow-popups/i);
        assert.match(csp, /(?:^|;\s*)script-src [^;]*'unsafe-eval'[^;]*(?:;|$)/, "sandbox script-src must allow 'unsafe-eval' for Godot JavaScriptBridge.eval");
        assert.match(csp, /(?:^|;\s*)connect-src blob: data:(?:;|$)/);
        assert.match(csp, /(?:^|;\s*)frame-ancestors 'self'(?:;|$)/);
        assert.doesNotMatch(csp, /https?:|wss?:|\*/i, "no external hosts or wildcards in sandbox CSP");
        assert.equal(r.headers["cache-control"], "no-store");
        assert.equal(r.headers["x-content-type-options"], "nosniff");
        assert.equal(r.headers["referrer-policy"], "no-referrer");
        assert.equal(r.headers["access-control-allow-origin"], undefined);
        assert.equal(r.headers["cross-origin-opener-policy"], undefined);
      }

      const head = await httpReq(port, "HEAD", "/try-sandbox");
      assert.equal(head.status, 200);
      assert.equal(head.body.length, 0);
      assert.equal(head.headers["content-security-policy"], TRY_SANDBOX_HEADERS["Content-Security-Policy"]);

      // Direct /try-sandbox.html and /sw.js stay 404; /favicon.ico returns 204 (no console 404 spam)
      assert.equal((await httpReq(port, "GET", "/try-sandbox.html")).status, 404);
      assert.equal((await httpReq(port, "GET", "/sw.js")).status, 404);
      const fav = await httpReq(port, "GET", "/favicon.ico");
      assert.equal(fav.status, 204);
      assert.equal(fav.body.length, 0);
      assert.equal(fav.headers["content-security-policy"], PLAN_CSP);

      // Missing try-sandbox.html -> 503 with sandbox headers
      const emptyDir = mkdtempSync(join(tmp, "empty-dist-"));
      const r2 = createRelayServer({ port: 0, staticDir: emptyDir });
      const { port: p2 } = await r2.listen();
      try {
        const miss = await httpReq(p2, "GET", "/try-sandbox");
        assert.equal(miss.status, 503);
        assert.equal(miss.headers["content-security-policy"], TRY_SANDBOX_CSP);
        assert.equal(miss.headers["access-control-allow-origin"], undefined);
      } finally {
        await r2.close();
      }

      // ACAO:* ONLY on immutable public hashed /assets files
      for (const p of [
        "/assets/try-sandbox-abc12345.js",
        "/assets/app-abc123.js",
        "/assets/inline-0123456789.js",
        "/assets/style-AbC12345.css",
      ]) {
        const r = await httpReq(port, "GET", p);
        assert.equal(r.status, 200, p);
        assert.equal(r.headers["cache-control"], "public, max-age=31536000, immutable", p);
        assert.equal(r.headers["access-control-allow-origin"], "*", p);
      }
      for (const p of [
        "/assets/unhashed.js",
        "/assets/data-123456.json",
        "/assets/page-123456.html",
        "/assets/manifest-123456.webmanifest",
        "/fonts/mono.woff2",
        "/ui/a.png",
        "/manifest.webmanifest",
        "/assets/missing-123456.js",
      ]) {
        const r = await httpReq(port, "GET", p);
        assert.equal(r.headers["access-control-allow-origin"], undefined, `${p} must not set ACAO`);
      }
    } finally {
      await relay.close();
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe("vite.config.ts remoteSriPlugin multi-entry", () => {
  test("tags both index.html and try-sandbox.html when present, records both in sri-manifest.json", async () => {
    const { remoteSriPlugin, sriIntegrity } = await import("../vite.config.ts");
    const out = join(tmp, "dist-sri-multi");
    mkdirSync(join(out, "assets"), { recursive: true });
    const files = {
      "assets/index-a.js": "console.log('main')",
      "assets/try-sandbox-b.js": "console.log('sandbox')",
    };
    for (const [f, c] of Object.entries(files)) writeFileSync(join(out, f), c);
    writeFileSync(join(out, "index.html"), `<!doctype html><script type="module" crossorigin src="./assets/index-a.js"></script>`);
    writeFileSync(
      join(out, "try-sandbox.html"),
      `<!doctype html><script>window.__boot=1;</script><script type="module" crossorigin src="./assets/try-sandbox-b.js"></script>`,
    );

    const p = remoteSriPlugin();
    p.configResolved({ root: tmp, base: "./", build: { outDir: "dist-sri-multi" } });
    p.writeBundle({}, Object.fromEntries(Object.keys(files).map((f) => [f, { type: "chunk" }])));

    const sandboxHtml = readFileSync(join(out, "try-sandbox.html"), "utf8");
    assert.doesNotMatch(sandboxHtml, /<script>[^<]/, "inline classic script extracted");
    assert.ok(sandboxHtml.includes(`integrity="${sriIntegrity(files["assets/try-sandbox-b.js"])}" crossorigin="anonymous"`));
    const manifest = JSON.parse(readFileSync(join(out, "sri-manifest.json"), "utf8"));
    assert.equal(manifest.algorithm, "sha384");
    assert.equal(manifest.files["index.html"], sriIntegrity(readFileSync(join(out, "index.html"), "utf8")));
    assert.equal(manifest.files["try-sandbox.html"], sriIntegrity(sandboxHtml));
    assert.equal(manifest.files["assets/try-sandbox-b.js"], sriIntegrity(files["assets/try-sandbox-b.js"]));
    assert.equal(Object.keys(manifest.files).some((k) => /^assets\/inline-[0-9a-f]+\.js$/.test(k)), true);

    // Inline module script inside try-sandbox.html fails the build.
    writeFileSync(join(out, "try-sandbox.html"), `<script type="module">import "x"</script><script src="./assets/try-sandbox-b.js"></script>`);
    assert.throws(() => p.writeBundle({}, {}), /cannot run under the relay CSP/);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe("createTryRelayFetch", () => {
  const SECRET_TOKEN = "SECRET_FRAME_TOKEN_9876543210";
  const BASE = `${TRY_FRAME_PREFIX}/${SECRET_TOKEN}`;

  test("rejects invalid paths with TypeError before calling fetch and never echoes the frame token", async () => {
    let calls = 0;
    const f = createTryRelayFetch({
      basePath: BASE,
      fetch: async () => {
        calls++;
        throw new Error("fetch must not be called");
      },
    });
    const badPaths = [
      "..",
      "../secret",
      "a/../b",
      "a/..",
      ".",
      "./index.html",
      "%2e%2e/x",
      "%2E%2E/x",
      "a/%2e%2e/b",
      ".%2e/x",
      "%252e%252e/x",
      "a\\b",
      "a%5cb",
      "a//b",
      "/index.html",
      "/api/teams",
      "/__vibesquad/health",
      "https://evil.example/x",
      "http://127.0.0.1:4180/x",
      "//evil.example/x",
      "data:text/html,hi",
      "blob:https://example.com/uuid",
      "javascript:alert(1)",
      "a\x00b",
      "a\nb",
      "a\rb",
      "a%00b",
      "a%2fb",
      "a?x=1",
      "a#frag",
      "a/",
      "%E0%A4%A",
    ];
    for (const p of badPaths) {
      await assert.rejects(
        () => f(p),
        (err) => err instanceof TypeError && !String(err.message).includes(SECRET_TOKEN),
        `expected TypeError without token for ${JSON.stringify(p)}`,
      );
    }
    assert.equal(calls, 0);

    // Invalid basePaths also fail without echoing the token (only /__vibesquad/try-frame/<token> is allowed).
    for (const b of [
      "",
      "/",
      "//evil/x",
      "/a/../b",
      `/a\\b/${SECRET_TOKEN}`,
      `/a?${SECRET_TOKEN}`,
      "/api/projects",
      "/__vibesquad/try-frame",
      "/__vibesquad/try-frame/",
      "/__vibesquad/try-frame/too-short",
      `${BASE}/extra`,
      `${BASE}//`,
      `${BASE}?x=1`,
      `${BASE}#hash`,
      `/__vibesquad/try-frame/%41${"A".repeat(28)}`,
    ]) {
      assert.throws(
        () => createTryRelayFetch({ basePath: b, fetch: async () => new Response() }),
        (err) => err instanceof TypeError && !String(err.message).includes(SECRET_TOKEN),
        `expected TypeError for basePath=${JSON.stringify(b)}`,
      );
    }
    // Already-aborted signal rejects before calling fetch.
    const ac = new AbortController();
    ac.abort(new Error("cancelled"));
    await assert.rejects(() => f("index.html", { signal: ac.signal }), /cancelled/);
    assert.equal(calls, 0);
  });

  test("passes HEAD through without a Range GET, drops content-encoding, and caps real requests via shared queue", async () => {
    const seen = [];
    const queue = createTryRelayRequestQueue(DEFAULT_MAX_RELAY_REQUESTS);
    assert.equal(DEFAULT_MAX_RELAY_REQUESTS, 6);

    const f = createTryRelayFetch({
      basePath: BASE,
      requestQueue: queue,
      fetch: async (url, init) => {
        seen.push({ url, method: init?.method, range: init?.headers?.range ?? null });
        if (init?.method === "HEAD") {
          return new Response(null, {
            status: 200,
            headers: { "content-length": "1234567", "content-encoding": "gzip", "content-type": "application/wasm" },
          });
        }
        await new Promise((r) => setTimeout(r, 8));
        return new Response("ok", {
          status: 200,
          headers: { "content-length": "2", "content-encoding": "gzip", "content-type": "text/plain" },
        });
      },
    });

    const head = await f("game.wasm", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.body, null);
    assert.equal(head.headers["content-length"], "1234567");
    assert.equal(head.headers["content-encoding"], undefined, "content-encoding must be dropped");
    assert.deepEqual(seen[0], { url: `${BASE}/game.wasm`, method: "HEAD", range: null });

    // 40 small files concurrently: max active never exceeds 6, zero errors
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, i) => f(`f${i}.txt`).then(async (r) => ({ status: r.status, enc: r.headers["content-encoding"], text: new TextDecoder().decode(await readAll(r.body)) }))),
    );
    assert.equal(results.length, 40);
    assert.ok(results.every((r) => r.status === 200 && r.enc === undefined && r.text === "ok"));
    assert.ok(queue.getStats().maxObservedActive <= 6, `expected <= 6 active, got ${queue.getStats().maxObservedActive}`);
    assert.equal(queue.getStats().active, 0);
    assert.equal(queue.getStats().queued, 0);

    // Round-robin fairness: stream A queues 3 slices, stream B queues 1; B runs before A's 3rd slice.
    const fairQ = createTryRelayRequestQueue(1);
    const order = [];
    const r0 = await fairQ.acquire("hold");
    const pA1 = fairQ.run("A", undefined, async () => { order.push("A1"); });
    const pA2 = fairQ.run("A", undefined, async () => { order.push("A2"); });
    const pA3 = fairQ.run("A", undefined, async () => { order.push("A3"); });
    const pB1 = fairQ.run("B", undefined, async () => { order.push("B1"); });
    const abortC = new AbortController();
    const pC1 = fairQ.run("C", abortC.signal, async () => { order.push("C1"); });
    abortC.abort(new Error("stop"));
    await assert.rejects(() => pC1, /stop/);
    r0();
    await Promise.all([pA1, pA2, pA3, pB1]);
    assert.deepEqual(order, ["A1", "B1", "A2", "A3"]);
  });

  test("maps empty path to index.html and streams multi-MiB file in paced 512 KiB slices (max 2 in flight)", async () => {
    const total = DEFAULT_SLICE_BYTES * 4 + 1234; // > 2 MiB
    const data = makeBytes(total, 5);
    const seen = [];
    let active = 0;
    let maxActive = 0;

    const fakeFetch = async (url, init) => {
      assert.equal(url, `${BASE}/index.html`);
      const m = /^bytes=(\d+)-(\d+)$/.exec(init.headers.range);
      assert.ok(m, `expected Range header, got ${init.headers.range}`);
      const start = Number(m[1]);
      const reqEnd = Number(m[2]);
      assert.ok(reqEnd - start + 1 <= DEFAULT_SLICE_BYTES, `slice exceeded 512 KiB: ${reqEnd - start + 1}`);
      assert.ok(reqEnd - start + 1 <= 1024 * 1024, "slice never exceeds 1 MiB");
      const end = Math.min(reqEnd, total - 1);
      seen.push({ start, end });
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
      const slice = data.subarray(start, end + 1);
      return new Response(slice, {
        status: 206,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-range": `bytes ${start}-${end}/${total}`,
          "content-length": String(slice.byteLength),
          etag: '"v1"',
        },
      });
    };

    const progress = [];
    const f = createTryRelayFetch({ fetch: fakeFetch, basePath: `${BASE}/` });
    const res = await f("", { onProgress: (l, t) => progress.push([l, t]) });
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-range"], undefined);
    assert.equal(res.headers["content-length"], String(total));
    assert.equal(seen.length, 1, "only initial probe issued before consumer reads");

    const out = await readAll(res.body);
    assert.equal(out.byteLength, total);
    assert.deepEqual(out, data);
    assert.equal(seen.length, 5);
    assert.ok(maxActive <= 2, `maxActive=${maxActive} exceeded 2`);
    assert.deepEqual(progress[progress.length - 1], [total, total]);
    for (let i = 1; i < progress.length; i++) {
      assert.ok(progress[i][0] >= progress[i - 1][0], "progress must be monotonic");
    }
  });

  test("pull-driven backpressure stops fetching when consumer cancels; abort cancels in-flight slice", async () => {
    const sliceBytes = 64;
    const data = makeBytes(sliceBytes * 10, 9);
    let fetches = 0;
    let aborted = 0;

    const fakeFetch = async (_url, init) => {
      fetches++;
      const m = /^bytes=(\d+)-(\d+)$/.exec(init.headers.range);
      const start = Number(m[1]);
      const end = Math.min(Number(m[2]), data.byteLength - 1);
      if (fetches === 2) {
        return await new Promise((_res, rej) => {
          init.signal.addEventListener("abort", () => {
            aborted++;
            rej(new DOMException("aborted", "AbortError"));
          }, { once: true });
        });
      }
      return new Response(data.subarray(start, end + 1), {
        status: 206,
        headers: {
          "content-range": `bytes ${start}-${end}/${data.byteLength}`,
          "content-length": String(end - start + 1),
        },
      });
    };

    const f = createTryRelayFetch({ fetch: fakeFetch, basePath: BASE, sliceBytes });
    const res = await f("game.pck");
    const reader = res.body.getReader();
    const first = await reader.read();
    assert.equal(first.value.byteLength, sliceBytes);
    await reader.cancel("done");
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(aborted, 1, "in-flight slice aborted on cancel");
    assert.equal(fetches, 2, "must not fetch slices 3..10 after cancel");

    // External AbortController also aborts cleanly.
    const ac = new AbortController();
    fetches = 0;
    aborted = 0;
    const res2 = await f("game.pck", { signal: ac.signal });
    const reader2 = res2.body.getReader();
    await reader2.read();
    ac.abort(new Error("user stopped"));
    await assert.rejects(() => reader2.read());
    assert.equal(aborted, 1);
  });

  test("handles explicit range spanning multiple slices, server ignoring Range (200), short 206, and empty files", async () => {
    const sliceBytes = 64;
    const data = makeBytes(250, 3);

    // 1. Explicit range spanning multiple slices
    const f1 = createTryRelayFetch({
      basePath: BASE,
      sliceBytes,
      fetch: async (_url, init) => {
        const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.range);
        const start = Number(s);
        const end = Math.min(Number(e), data.byteLength - 1);
        return new Response(data.subarray(start, end + 1), {
          status: 206,
          headers: { "content-range": `bytes ${start}-${end}/${data.byteLength}`, "content-length": String(end - start + 1) },
        });
      },
    });
    const sub = await f1("game.wasm", { range: { start: 10, end: 180 } });
    assert.equal(sub.status, 206);
    assert.equal(sub.headers["content-range"], `bytes 10-180/${data.byteLength}`);
    assert.equal(sub.headers["content-length"], "171");
    assert.deepEqual(await readAll(sub.body), data.subarray(10, 181));

    // 2. Server ignores Range and returns 200
    const progress200 = [];
    const f2 = createTryRelayFetch({
      basePath: BASE,
      sliceBytes,
      fetch: async () => new Response(data, { status: 200, headers: { "content-length": String(data.byteLength), "content-type": "application/wasm" } }),
    });
    const r200 = await f2("game.wasm", { onProgress: (l, t) => progress200.push([l, t]) });
    assert.equal(r200.status, 200);
    assert.deepEqual(await readAll(r200.body), data);
    assert.deepEqual(progress200[progress200.length - 1], [data.byteLength, data.byteLength]);

    // 3. Short 206 (server caps each slice to 37 bytes)
    const f3 = createTryRelayFetch({
      basePath: BASE,
      sliceBytes,
      fetch: async (_url, init) => {
        const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.range);
        const start = Number(s);
        const end = Math.min(Number(e), start + 36, data.byteLength - 1);
        return new Response(data.subarray(start, end + 1), {
          status: 206,
          headers: { "content-range": `bytes ${start}-${end}/${data.byteLength}`, "content-length": String(end - start + 1) },
        });
      },
    });
    const rShort = await f3("game.pck");
    assert.equal(rShort.status, 200);
    assert.deepEqual(await readAll(rShort.body), data);

    // 4. Empty file: 416 bytes */0 followed by plain GET 200
    let emptyCalls = 0;
    const f4 = createTryRelayFetch({
      basePath: BASE,
      sliceBytes,
      fetch: async (_url, init) => {
        emptyCalls++;
        if (init.headers?.range) {
          return new Response("Range not satisfiable", { status: 416, headers: { "content-range": "bytes */0", "content-type": "text/plain" } });
        }
        return new Response(new Uint8Array(0), { status: 200, headers: { "content-length": "0", "content-type": "text/javascript" } });
      },
    });
    const rEmpty = await f4("empty.js");
    assert.equal(emptyCalls, 2);
    assert.equal(rEmpty.status, 200);
    assert.equal(rEmpty.headers["content-type"], "text/javascript");
    assert.equal((await readAll(rEmpty.body)).byteLength, 0);

    // 5. Empty file returning 200 directly
    const f5 = createTryRelayFetch({
      basePath: BASE,
      sliceBytes,
      fetch: async () => new Response(new Uint8Array(0), { status: 200, headers: { "content-length": "0" } }),
    });
    const rEmpty2 = await f5("empty2.js");
    assert.equal(rEmpty2.status, 200);
    assert.equal((await readAll(rEmpty2.body)).byteLength, 0);
  });

  test("errors on truncated/oversized/mismatched 206 and file changes between slices (ETag, length, Last-Modified, 200)", async () => {
    const sliceBytes = 32;
    const data = makeBytes(96, 11);

    // Truncated body
    const fTrunc = createTryRelayFetch({
      basePath: BASE,
      sliceBytes,
      fetch: async () => new Response(data.subarray(0, 10), {
        status: 206,
        headers: { "content-range": "bytes 0-31/96" },
      }),
    });
    await assert.rejects(() => fTrunc("a.bin").then((r) => readAll(r.body)), /truncated/i);

    // Oversized body
    const fOver = createTryRelayFetch({
      basePath: BASE,
      sliceBytes,
      fetch: async () => new Response(data.subarray(0, 50), {
        status: 206,
        headers: { "content-range": "bytes 0-31/96" },
      }),
    });
    await assert.rejects(() => fOver("a.bin").then((r) => readAll(r.body)), /exceeded/i);

    // Mismatched headers on initial 206
    for (const [label, headers] of [
      ["missing Content-Range", {}],
      ["unknown total", { "content-range": "bytes 0-31/*" }],
      ["wrong start", { "content-range": "bytes 5-31/96" }],
      ["end exceeds requested", { "content-range": "bytes 0-63/96" }],
      ["content-length mismatch", { "content-range": "bytes 0-31/96", "content-length": "10" }],
    ]) {
      const fBad = createTryRelayFetch({
        basePath: BASE,
        sliceBytes,
        fetch: async () => new Response(data.subarray(0, 32), { status: 206, headers }),
      });
      await assert.rejects(() => fBad("a.bin"), label);
    }

    // ETag changed between slices
    let n = 0;
    const fEtag = createTryRelayFetch({
      basePath: BASE,
      sliceBytes,
      fetch: async (_url, init) => {
        const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.range);
        n++;
        return new Response(data.subarray(Number(s), Number(e) + 1), {
          status: 206,
          headers: { "content-range": `bytes ${s}-${e}/96`, etag: n === 1 ? '"v1"' : '"v2"' },
        });
      },
    });
    await assert.rejects(() => fEtag("a.bin").then((r) => readAll(r.body)), /etag/i);

    // Length changed between slices (no ETag)
    n = 0;
    const fLen = createTryRelayFetch({
      basePath: BASE,
      sliceBytes,
      fetch: async (_url, init) => {
        const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.range);
        n++;
        return new Response(data.subarray(Number(s), Number(e) + 1), {
          status: 206,
          headers: { "content-range": `bytes ${s}-${e}/${n === 1 ? 96 : 120}` },
        });
      },
    });
    await assert.rejects(() => fLen("a.bin").then((r) => readAll(r.body)), /length/i);

    // Last-Modified changed between slices
    n = 0;
    const fLm = createTryRelayFetch({
      basePath: BASE,
      sliceBytes,
      fetch: async (_url, init) => {
        const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.range);
        n++;
        return new Response(data.subarray(Number(s), Number(e) + 1), {
          status: 206,
          headers: { "content-range": `bytes ${s}-${e}/96`, "last-modified": n === 1 ? "Mon, 01 Jan 2026 00:00:00 GMT" : "Tue, 02 Jan 2026 00:00:00 GMT" },
        });
      },
    });
    await assert.rejects(() => fLm("a.bin").then((r) => readAll(r.body)), /last-modified/i);

    // Slice 2 returns 200 instead of 206
    n = 0;
    const fMix = createTryRelayFetch({
      basePath: BASE,
      sliceBytes,
      fetch: async (_url, init) => {
        n++;
        if (n === 1) {
          const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.range);
          return new Response(data.subarray(Number(s), Number(e) + 1), {
            status: 206,
            headers: { "content-range": `bytes ${s}-${e}/96` },
          });
        }
        return new Response(data, { status: 200, headers: { "content-length": "96" } });
      },
    });
    await assert.rejects(() => fMix("a.bin").then((r) => readAll(r.body)), /expected 206/i);

    // Stream-level cancellation cleans up cleanly.
    const fCancel = createTryRelayFetch({
      basePath: BASE,
      sliceBytes,
      fetch: async () => new Response(streamOf([data.subarray(0, 16), data.subarray(16, 32)]), {
        status: 206,
        headers: { "content-range": "bytes 0-31/96" },
      }),
    });
    const rc = await fCancel("a.bin");
    await rc.body.cancel("stop");
  });

  test("end-to-end against real try-frame.mjs serving multi-slice file, empty file, and 404", async () => {
    const distDir = join(tmp, "dist-live");
    mkdirSync(distDir, { recursive: true });
    const big = makeBytes(DEFAULT_SLICE_BYTES * 2 + 777, 23);
    writeFileSync(join(distDir, "index.html"), "<!doctype html><title>live</title>");
    writeFileSync(join(distDir, "big.pck"), big);
    writeFileSync(join(distDir, "empty.txt"), "");

    const rec = {
      project: "demo",
      versionId: "pv_123456",
      ref: "main",
      pid: process.pid,
      port: 1234,
      scratch: distDir,
      repoRoot: distDir,
      sha: "abc",
      running: true,
    };
    const store = createTryFrameStore({
      listPreviews: () => [rec],
      isOurPreview: () => true,
      readPreview: () => rec,
      distDirForPreview: () => distDir,
    });
    const minted = store.issueToken({ project: "demo", versionId: "pv_123456" });
    assert.equal(minted.status, 200);

    const srv = createServer((req, res) => store.handleAssetRequest(req, res, (req.url ?? "/").split("?")[0]));
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    try {
      const f = createTryRelayFetch({
        basePath: minted.url,
        fetch: (url, init) => fetch(`http://127.0.0.1:${port}${url}`, init),
      });
      const rBig = await f("big.pck");
      assert.equal(rBig.status, 200);
      assert.deepEqual(await readAll(rBig.body), big);

      const rEmpty = await f("empty.txt");
      assert.equal(rEmpty.status, 200);
      assert.equal((await readAll(rEmpty.body)).byteLength, 0);

      const rMiss = await f("missing.wasm");
      assert.equal(rMiss.status, 404);
    } finally {
      await new Promise((r) => srv.close(r));
    }
  });
});

// ---------------------------------------------------------------------------------------------------------------------

describe("real Chromium opaque-origin /try-sandbox SRI + isolation", () => {
  test("loads SRI-checked script from relay server and blocks network + parent localStorage", async () => {
    const pw = resolvePlaywright({ npx: false });
    const exe = findBrowser();
    assert.ok(pw && exe, "Playwright and Chromium must be installed (skip is not a pass)");

    const staticDir = join(tmp, "dist-chromium");
    mkdirSync(join(staticDir, "assets"), { recursive: true });
    const goodScript = `
      (async () => {
        const report = {
          loaded: true,
          origin: window.origin,
          localStorageBlocked: false,
          parentStorageBlocked: false,
          parentDocBlocked: false,
          sameOriginFetchBlocked: false,
          apiFetchBlocked: false,
          dataFetchOk: false,
          blobFetchOk: false,
        };
        try { localStorage.getItem("vs.remote.session"); } catch (e) { report.localStorageBlocked = true; }
        try { void window.parent.localStorage.getItem("vs.remote.session"); } catch (e) { report.parentStorageBlocked = true; }
        try { void window.parent.document.body; } catch (e) { report.parentDocBlocked = true; }
        try { await fetch("/manifest.webmanifest"); } catch (e) { report.sameOriginFetchBlocked = true; }
        try { await fetch(location.origin + "/api/secret"); } catch (e) { report.apiFetchBlocked = true; }
        try { const r = await fetch("data:text/plain,ok-data"); report.dataFetchOk = (await r.text()) === "ok-data"; } catch {}
        try {
          const u = URL.createObjectURL(new Blob(["ok-blob"], { type: "text/plain" }));
          const r = await fetch(u);
          report.blobFetchOk = (await r.text()) === "ok-blob";
          URL.revokeObjectURL(u);
        } catch {}
        window.parent.postMessage({ type: "sandbox-report", report }, "*");
      })();
    `;
    const badScript = `window.parent.postMessage({ type: "bad-sri-ran" }, "*");`;
    writeFileSync(join(staticDir, "assets", "try-sandbox-good1234.js"), goodScript);
    writeFileSync(join(staticDir, "assets", "try-sandbox-bad12345.js"), badScript);
    writeFileSync(join(staticDir, "manifest.webmanifest"), '{"name":"VS"}');
    writeFileSync(
      join(staticDir, "index.html"),
      `<!doctype html><title>parent</title><body><div id="p">parent</div></body>`,
    );
    writeFileSync(
      join(staticDir, "try-sandbox.html"),
      `<!doctype html><meta charset="utf-8">` +
        `<script type="module" src="./assets/try-sandbox-good1234.js" integrity="${sha384(goodScript)}" crossorigin="anonymous"></script>` +
        `<script type="module" src="./assets/try-sandbox-bad12345.js" integrity="${sha384("WRONG_CONTENT")}" crossorigin="anonymous"></script>`,
    );

    const relay = createRelayServer({ port: 0, staticDir });
    const { port } = await relay.listen();
    const browser = await pw.chromium.launch({ executablePath: exe, headless: true });
    try {
      const context = await browser.newContext();
      const page = await context.newPage();
      const baseUrl = `http://127.0.0.1:${port}`;
      await page.goto(`${baseUrl}/`, { waitUntil: "domcontentloaded" });
      await page.evaluate(() => {
        localStorage.setItem("vs.remote.session", "SECRET_SESSION_TOKEN");
        window.__report = null;
        window.__badSriRan = false;
        window.addEventListener("message", (ev) => {
          if (ev.data?.type === "sandbox-report") window.__report = ev.data.report;
          if (ev.data?.type === "bad-sri-ran") window.__badSriRan = true;
        });
        const f = document.createElement("iframe");
        f.setAttribute("sandbox", "allow-scripts allow-forms allow-pointer-lock");
        f.setAttribute("referrerpolicy", "no-referrer");
        f.src = "/try-sandbox";
        document.body.appendChild(f);
      });
      await page.waitForFunction(() => window.__report !== null, null, { timeout: 15_000 });
      const { report, badSriRan } = await page.evaluate(() => ({ report: window.__report, badSriRan: window.__badSriRan }));
      assert.equal(badSriRan, false, "script with bad SRI hash must be refused");
      assert.equal(report.loaded, true, "SRI-checked script must load and execute in opaque sandbox");
      assert.equal(report.origin, "null");
      assert.equal(report.localStorageBlocked, true);
      assert.equal(report.parentStorageBlocked, true);
      assert.equal(report.parentDocBlocked, true);
      assert.equal(report.sameOriginFetchBlocked, true);
      assert.equal(report.apiFetchBlocked, true);
      assert.equal(report.dataFetchOk, true);
      assert.equal(report.blobFetchOk, true);
    } finally {
      await browser.close();
      await relay.close();
    }
  });
});
