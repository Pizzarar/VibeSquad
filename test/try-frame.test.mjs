// Tests for server/try-frame.mjs: token lifecycle, security headers, path confinement, Range/large streaming,
// gzip passthrough & on-the-fly compression, .wasm/.pck MIME types, Vite /assets/... rewriting, /__preview.json,
// Origin: null API refusal, and a real-browser hostile build test (both in iframe and opened directly in a tab).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { request as httpsRequest } from "node:https";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { browserSkipReason, findBrowser, resolvePlaywright } from "../scripts/ui-overlap/env.mjs";
import { createTryFrameStore, FRAME_CSP, isTryFrameAssetRequest, parseByteRange, rewriteCssForTryFrame, rewriteHtmlForTryFrame } from "../server/try-frame.mjs";
import { guardHandler, redactLogUrl } from "../server/safe-handler.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { resolveTeamsFilePath } from "../server/teams-file.mjs";

const tmpRoot = process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp", "hub-try-frame");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const browserSkip = browserSkipReason({ pw, exe });

function listen(handler) {
  return new Promise((resolve, reject) => {
    const srv = createServer(handler);
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      resolve({ server: srv, url: `http://127.0.0.1:${port}`, close: () => new Promise(r => srv.close(() => r())) });
    });
  });
}

function assertSecurityHeaders(res, label) {
  const csp = res.headers.get("content-security-policy") ?? "";
  assert.ok(csp.includes("sandbox"), `${label}: CSP must include sandbox (got ${csp})`);
  assert.ok(!csp.includes("allow-same-origin"), `${label}: CSP must NOT include allow-same-origin (got ${csp})`);
  assert.ok(csp.includes("frame-ancestors 'self'"), `${label}: CSP must restrict frame-ancestors to 'self' (got ${csp})`);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff", `${label}: nosniff`);
  assert.equal(res.headers.get("referrer-policy"), "no-referrer", `${label}: no-referrer`);
  assert.equal(res.headers.get("cache-control"), "no-store", `${label}: no-store`);
}

test("parseByteRange handles standard, open-ended, suffix, and invalid ranges", () => {
  assert.deepEqual(parseByteRange("bytes=0-9", 100), { start: 0, end: 9 });
  assert.deepEqual(parseByteRange("bytes=90-", 100), { start: 90, end: 99 });
  assert.deepEqual(parseByteRange("bytes=-10", 100), { start: 90, end: 99 });
  assert.deepEqual(parseByteRange("bytes=-500", 100), { start: 0, end: 99 });
  assert.deepEqual(parseByteRange("bytes=0-999", 100), { start: 0, end: 99 });
  assert.equal(parseByteRange("bytes=100-110", 100), null);
  assert.equal(parseByteRange("bytes=50-20", 100), null);
  assert.equal(parseByteRange("bytes=0-1, 2-3", 100), null);
  assert.equal(parseByteRange("items=0-5", 100), null);
});

test("HTML and CSS rewriters prefix root-relative /assets/... paths without touching external or API paths", () => {
  const base = "/__vibesquad/try-frame/tok123456789012345678901234";
  const html = `<!doctype html><html><head><script type="module" src="/assets/index.js"></script><link rel="stylesheet" href="/assets/app.css"><img src="https://cdn.example/x.png"><a href="//other.example/a"></a></head><body></body></html>`;
  const out = rewriteHtmlForTryFrame(html, base, { inFrame: true });
  assert.ok(out.includes(`src="${base}/assets/index.js"`));
  assert.ok(out.includes(`href="${base}/assets/app.css"`));
  assert.ok(out.includes(`src="https://cdn.example/x.png"`));
  assert.ok(out.includes(`href="//other.example/a"`));
  assert.ok(out.includes("vsTry"), "try-place script injected");

  const css = `@import "/assets/base.css"; body { background: url(/assets/bg.png); font: url('/assets/f.woff2'); x: url(https://a.example/b.png); }`;
  const cssOut = rewriteCssForTryFrame(css, base);
  assert.ok(cssOut.includes(`@import "${base}/assets/base.css"`));
  assert.ok(cssOut.includes(`url(${base}/assets/bg.png)`));
  assert.ok(cssOut.includes(`url('${base}/assets/f.woff2')`));
  assert.ok(cssOut.includes(`url(https://a.example/b.png)`));
});

test("try-frame store: token lifecycle, security headers, confinement, Range, large file, gzip, .wasm/.pck, /__preview.json, no token logging", async t => {
  mkdirSync(tmpRoot, { recursive: true });
  const base = mkdtempSync(join(tmpRoot, "unit-"));
  const scratch = join(base, "scratch");
  const dist = join(scratch, "dist");
  const assets = join(dist, "assets");
  const outside = join(base, "secret.txt");
  mkdirSync(assets, { recursive: true });
  writeFileSync(outside, "TOP_SECRET_OUTSIDE");
  writeFileSync(join(dist, "index.html"), `<!doctype html><html><head><script type="module" src="/assets/main.js"></script></head><body>Hello</body></html>`);
  writeFileSync(join(assets, "main.js"), "console.log('ok');\n".repeat(120));
  writeFileSync(join(assets, "game.wasm"), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...new Array(2048).fill(0x42)]));
  const pckBuf = Buffer.alloc(4 * 1024 * 1024);
  for (let i = 0; i < pckBuf.length; i += 4096) pckBuf.writeUInt32LE(i, i);
  writeFileSync(join(assets, "game.pck"), pckBuf);
  const preGzRaw = Buffer.from("PRECOMPRESSED_PACK_PAYLOAD_".repeat(200));
  writeFileSync(join(assets, "pre.pck"), preGzRaw);
  writeFileSync(join(assets, "pre.pck.gz"), gzipSync(preGzRaw));
  symlinkSync(outside, join(dist, "escape.txt"));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  let now = 1_700_000_000_000;
  let running = true;
  const rec = {
    previewId: "prev1", project: "demo", ref: "feat/test", branch: "feat/test",
    sha: "1234567", pinnedSha: "1234567", port: 59999, pid: process.pid, cfg: "/fake/cfg",
    versionId: "pv_demo1234", scratch, repoRoot: base, running: true,
  };
  const store = createTryFrameStore({
    now: () => now,
    ttlMs: 60_000,
    listPreviews: () => (running ? [rec] : []),
    isOurPreview: () => running,
    readPreview: () => (running ? rec : null),
    previewBadge: () => ({ behind: 2, resolved: 1, pinnedSha: "1234567" }),
  });

  const logs = [];
  const origLog = console.log, origWarn = console.warn, origErr = console.error;
  console.log = (...a) => logs.push(a.join(" "));
  console.warn = (...a) => logs.push(a.join(" "));
  console.error = (...a) => logs.push(a.join(" "));
  t.after(() => { console.log = origLog; console.warn = origWarn; console.error = origErr; });

  const srv = await listen((req, res) => store.handleAssetRequest(req, res, (req.url ?? "/").split("?")[0]));
  t.after(() => srv.close());

  const minted1 = store.issueToken({ project: "demo", versionId: "pv_demo1234" });
  const minted2 = store.issueToken({ project: "demo", versionId: "pv_demo1234" });
  assert.equal(minted1.status, 200);
  assert.equal(minted2.status, 200);
  assert.notEqual(minted1.url, minted2.url, "each token is random");
  const token = minted1.url.split("/")[3];

  // HTML + direct tab still carries CSP sandbox
  const docRes = await fetch(`${srv.url}${minted1.url}`, { headers: { "sec-fetch-dest": "document", "accept-encoding": "identity" } });
  assert.equal(docRes.status, 200);
  assertSecurityHeaders(docRes, "direct tab HTML");
  const htmlText = await docRes.text();
  assert.ok(htmlText.includes(`src="/__vibesquad/try-frame/${token}/assets/main.js"`));

  // Method enforcement: POST/PUT/OPTIONS -> 405 with security headers
  for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
    const r = await fetch(`${srv.url}${minted1.url}`, { method });
    assert.equal(r.status, 405, method);
    assertSecurityHeaders(r, `method ${method}`);
  }

  // HEAD works
  const headRes = await fetch(`${srv.url}${minted1.url}assets/game.wasm`, { method: "HEAD", headers: { "accept-encoding": "identity" } });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.headers.get("content-type"), "application/wasm");
  assertSecurityHeaders(headRes, "HEAD .wasm");

  // .wasm on-the-fly gzip
  const wasmGz = await fetch(`${srv.url}${minted1.url}assets/game.wasm`, { headers: { "accept-encoding": "gzip", origin: "null" } });
  assert.equal(wasmGz.status, 200);
  assert.equal(wasmGz.headers.get("content-type"), "application/wasm");
  assert.equal(wasmGz.headers.get("access-control-allow-origin"), "null");
  assert.equal(wasmGz.headers.get("access-control-allow-credentials"), null);
  assertSecurityHeaders(wasmGz, ".wasm gzip");
  const wasmBytes = Buffer.from(await wasmGz.arrayBuffer());
  assert.equal(wasmBytes.slice(0, 4).toString("hex"), "0061736d");

  // Pre-compressed .pck.gz passthrough (verify raw gzip response via node:http so fetch doesn't auto-decompress)
  const preRes = await new Promise((resolve, reject) => {
    import("node:http").then(({ get }) => {
      get(`${srv.url}${minted1.url}assets/pre.pck`, { headers: { "accept-encoding": "gzip" } }, res => {
        const chunks = [];
        res.on("data", c => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      }).on("error", reject);
    });
  });
  assert.equal(preRes.status, 200);
  assert.equal(preRes.headers["content-type"], "application/octet-stream");
  assert.equal(preRes.headers["content-encoding"], "gzip");
  assert.deepEqual(gunzipSync(preRes.body), preGzRaw);

  // Range on 4 MB .pck file
  const rangeRes = await fetch(`${srv.url}${minted1.url}assets/game.pck`, { headers: { range: "bytes=4096-4111", "accept-encoding": "identity" } });
  assert.equal(rangeRes.status, 206);
  assert.equal(rangeRes.headers.get("content-type"), "application/octet-stream");
  assert.equal(rangeRes.headers.get("accept-ranges"), "bytes");
  assert.equal(rangeRes.headers.get("content-range"), `bytes 4096-4111/${pckBuf.length}`);
  assertSecurityHeaders(rangeRes, "Range .pck");
  const slice = Buffer.from(await rangeRes.arrayBuffer());
  assert.equal(slice.length, 16);
  assert.equal(slice.readUInt32LE(0), 4096);

  // Invalid range -> 416 with security headers
  const badRange = await fetch(`${srv.url}${minted1.url}assets/game.pck`, { headers: { range: "bytes=99999999-" } });
  assert.equal(badRange.status, 416);
  assertSecurityHeaders(badRange, "416 Range");

  // /__preview.json
  const badgeRes = await fetch(`${srv.url}${minted1.url}__preview.json`);
  assert.equal(badgeRes.status, 200);
  assertSecurityHeaders(badgeRes, "/__preview.json");
  assert.deepEqual(await badgeRes.json(), { behind: 2, resolved: 1, pinnedSha: "1234567" });

  // Path traversal & symlink escape refused
  for (const evil of ["../secret.txt", "%2e%2e/secret.txt", "escape.txt", "assets/missing.js"]) {
    const r = await fetch(`${srv.url}${minted1.url}${evil}`);
    assert.equal(r.status, 404, `evil path ${evil}`);
    assertSecurityHeaders(r, `evil ${evil}`);
  }

  // Expiry kills token
  now += 61_000;
  const expiredRes = await fetch(`${srv.url}${minted1.url}`);
  assert.equal(expiredRes.status, 404);
  assertSecurityHeaders(expiredRes, "expired");

  // Build stop kills fresh token immediately
  const minted3 = store.issueToken({ project: "demo", versionId: "pv_demo1234" });
  assert.equal((await fetch(`${srv.url}${minted3.url}`)).status, 200);
  running = false;
  const stoppedRes = await fetch(`${srv.url}${minted3.url}`);
  assert.equal(stoppedRes.status, 404);
  assertSecurityHeaders(stoppedRes, "stopped");

  // Token was never logged
  assert.ok(!logs.some(line => line.includes(token)), "token must never be logged");
});

test("vibesquad-api mount: Origin: null is refused on API routes even for paired credentials, while try-frame works without cookies", async t => {
  mkdirSync(tmpRoot, { recursive: true });
  const base = mkdtempSync(join(tmpRoot, "api-"));
  const scratch = join(base, "scratch");
  const dist = join(scratch, "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "index.html"), "<!doctype html><html><body>Hi</body></html>");
  writeFileSync(resolveTeamsFilePath(base), JSON.stringify({ teams: [{ id: "demo", name: "Demo", paths: [base] }] }));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const auth = await import("../server/auth.mjs");
  const code = auth.createPairCode();
  const pairRes = {
    statusCode: 200,
    headers: {},
    body: "",
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    end(b) { this.body += b ?? ""; },
  };
  await auth.handlePairRedeem(
    { url: `/pair?code=${code}&name=TestPhone`, method: "GET", headers: { host: "127.0.0.1:4180" }, socket: { remoteAddress: "100.64.0.91" }, on() {} },
    pairRes,
  );
  assert.equal(pairRes.statusCode, 302, pairRes.body);
  const deviceToken = /vs_device=([^;]+)/.exec(String(pairRes.headers["set-cookie"] ?? ""))?.[1];
  assert.ok(deviceToken, "paired device token created");

  const rec = {
    previewId: "prev2", project: "demo", ref: "main", branch: "main",
    sha: "abcdef1", pinnedSha: "abcdef1", port: 59998, pid: process.pid, cfg: "/fake/cfg",
    versionId: "pv_demo5678", scratch, repoRoot: base, running: true,
  };
  const tryFrame = createTryFrameStore({
    listPreviews: () => [rec],
    isOurPreview: () => true,
    readPreview: () => rec,
    previewBadge: () => ({ behind: 0, resolved: 0, pinnedSha: "abcdef1" }),
  });
  const mw = createVibesquadMiddleware(base, { homeDir: base, tryFrame });
  const srv = await listen((req, res) => mw(req, res, () => { res.statusCode = 404; res.end("fallback"); }));
  t.after(() => srv.close());

  // Baseline: paired device succeeds WITHOUT Origin: null (proves M2 fails if the Origin: null guard is removed)
  const okTeamsCookie = await fetch(`${srv.url}/api/teams`, {
    headers: { cookie: `vs_device=${deviceToken}` },
  });
  assert.equal(okTeamsCookie.status, 200, "paired cookie GET /api/teams baseline");
  const okTeamsHeader = await fetch(`${srv.url}/api/teams`, {
    headers: { "x-vs-device-token": deviceToken },
  });
  assert.equal(okTeamsHeader.status, 200, "paired header GET /api/teams baseline");
  const okMintHeader = await fetch(`${srv.url}/__vibesquad/try-frame`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-vs-device-token": deviceToken },
    body: JSON.stringify({ project: "demo", versionId: "pv_demo5678" }),
  });
  assert.equal(okMintHeader.status, 200, "paired header POST /__vibesquad/try-frame baseline");

  // With Origin: null, those exact same paired credentials are refused with CROSS_SITE_ERROR
  const nullCookieTeams = await fetch(`${srv.url}/api/teams`, {
    headers: { cookie: `vs_device=${deviceToken}`, origin: "null" },
  });
  assert.equal(nullCookieTeams.status, 403);
  assert.deepEqual(await nullCookieTeams.json(), { error: auth.CROSS_SITE_ERROR });

  const nullCookieTryBuilds = await fetch(`${srv.url}/__vibesquad/try-builds?project=demo`, {
    headers: { cookie: `vs_device=${deviceToken}`, origin: "null" },
  });
  assert.equal(nullCookieTryBuilds.status, 403);
  assert.deepEqual(await nullCookieTryBuilds.json(), { error: auth.CROSS_SITE_ERROR });

  const nullHeaderTeams = await fetch(`${srv.url}/api/teams`, {
    headers: { "x-vs-device-token": deviceToken, origin: "null" },
  });
  assert.equal(nullHeaderTeams.status, 403);
  assert.deepEqual(await nullHeaderTeams.json(), { error: auth.CROSS_SITE_ERROR });

  const nullHeaderMint = await fetch(`${srv.url}/__vibesquad/try-frame`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-vs-device-token": deviceToken, origin: "null" },
    body: JSON.stringify({ project: "demo", versionId: "pv_demo5678" }),
  });
  assert.equal(nullHeaderMint.status, 403);
  assert.deepEqual(await nullHeaderMint.json(), { error: auth.CROSS_SITE_ERROR });

  const nullCookieMint = await fetch(`${srv.url}/__vibesquad/try-frame`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: `vs_device=${deviceToken}`, origin: "null" },
    body: JSON.stringify({ project: "demo", versionId: "pv_demo5678" }),
  });
  assert.equal(nullCookieMint.status, 403);
  assert.deepEqual(await nullCookieMint.json(), { error: auth.CROSS_SITE_ERROR });

  // Direct store mint -> asset works with ZERO cookies and Origin: null
  const minted = tryFrame.issueToken({ project: "demo", versionId: "pv_demo5678" });
  const asset = await fetch(`${srv.url}${minted.url}`, { headers: { origin: "null" } });
  assert.equal(asset.status, 200);
  assertSecurityHeaders(asset, "mounted try-frame");
});

test("isTryFrameAssetRequest matches only exact cookie-less GET/HEAD asset paths", () => {
  const tok = "a".repeat(32);
  assert.equal(isTryFrameAssetRequest({ method: "GET", url: `/__vibesquad/try-frame/${tok}/` }), true);
  assert.equal(isTryFrameAssetRequest({ method: "HEAD", url: `/__vibesquad/try-frame/${tok}/assets/game.wasm` }), true);
  assert.equal(isTryFrameAssetRequest({ method: "GET", url: `/__vibesquad/try-frame/${"A".repeat(24)}/` }), true);
  assert.equal(isTryFrameAssetRequest({ method: "GET", url: `/__vibesquad/try-frame/${"Z_-0".repeat(16)}/a.js` }), true);
  assert.equal(isTryFrameAssetRequest({ method: "GET", url: `/__vibesquad/try-frame/${tok}/my%20hero.png` }), true);
  assert.equal(isTryFrameAssetRequest({ method: "GET", url: `/__vibesquad/try-frame/${tok}/assets/app.js?v=3` }), true);
  assert.equal(isTryFrameAssetRequest({ method: "GET", url: `/__vibesquad/try-frame/${tok}/?screen=main` }), true);
  assert.equal(isTryFrameAssetRequest({ method: "GET", url: `/__vibesquad/try-frame/${tok}/100%2520.png` }), true);

  for (const bad of [
    { method: "POST", url: `/__vibesquad/try-frame/${tok}/` },
    { method: "PUT", url: `/__vibesquad/try-frame/${tok}/` },
    { method: "DELETE", url: `/__vibesquad/try-frame/${tok}/` },
    { method: "OPTIONS", url: `/__vibesquad/try-frame/${tok}/` },
    { method: "GET", url: "/__vibesquad/try-frame" },
    { method: "GET", url: "/__vibesquad/try-frame/" },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}` },
    { method: "GET", url: `/__vibesquad/try-frame/${"a".repeat(23)}/` },
    { method: "GET", url: `/__vibesquad/try-frame/${"a".repeat(65)}/` },
    { method: "GET", url: `/__vibesquad/try-frame/${"a".repeat(23)}$/` },
    { method: "GET", url: `/__vibesquad/try-frame/${"a".repeat(22)}%61/` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/a%2fb` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/a%2Fb` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/%2e%2e/api/teams` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/%2e/index.html` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/%252e%252e/api/teams` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/%252f/api/teams` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/%255c/api/teams` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/%2500` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/%25%32%65%25%32%65/x` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/../api/teams` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/./index.html` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/a%5cb` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/a%5Cb` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/a\\b` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}//assets/a.js` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/a%00b` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/a%0ab` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/%zz` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/%2` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/100%25.png` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/%25zz` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/%252` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}?x=/` },
    { method: "GET", url: `/__vibesquad/try-frame?x=/__vibesquad/try-frame/${tok}/` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/#frag` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/a\0b` },
    { method: "GET", url: `/__vibesquad/try-frame/${tok}/a b` },
    { method: "GET", url: `http://100.64.0.7:4180/__vibesquad/try-frame/${tok}/` },
    { method: "GET", url: `//100.64.0.7:4180/__vibesquad/try-frame/${tok}/` },
  ]) {
    assert.equal(isTryFrameAssetRequest(bad), false, `expected false for ${bad.method} ${bad.url}`);
  }
});

test("safe-handler redacts try-frame capability tokens from crash logs", async t => {
  const tok = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";
  assert.equal(redactLogUrl(`/__vibesquad/try-frame/${tok}/assets/app.js?v=1`), "/__vibesquad/try-frame/<redacted>/assets/app.js");
  assert.equal(redactLogUrl(`/__vibesquad/try-frame/${tok}`), "/__vibesquad/try-frame/<redacted>");
  assert.equal(redactLogUrl(`/__vibesquad/try-frame/${tok}#frag`), "/__vibesquad/try-frame/<redacted>");
  assert.equal(redactLogUrl(`/__vibesquad/try-frame//${tok}/a.js`), "/__vibesquad/try-frame//<redacted>/a.js");
  assert.equal(redactLogUrl(`http://100.64.0.7:4180/__vibesquad/try-frame/${tok}/index.html?x=1`), "http://100.64.0.7:4180/__vibesquad/try-frame/<redacted>/index.html");
  assert.equal(redactLogUrl("/__vibesquad/try-frame/"), "/__vibesquad/try-frame/");
  assert.equal(redactLogUrl("/api/teams?team=demo"), "/api/teams");

  const logs = [];
  const srv = await listen(guardHandler(async (req, _res) => {
    if (req.url?.includes("sync")) throw new Error("sync boom");
    await Promise.reject(new Error("async boom"));
  }, (...args) => logs.push(args.map(a => String(a)).join(" "))));
  t.after(() => srv.close());

  for (const suffix of [`${tok}/assets/app.js?v=sync`, `${tok}/assets/app.js?v=async`]) {
    const r = await fetch(`${srv.url}/__vibesquad/try-frame/${suffix}`);
    assert.equal(r.status, 500);
  }
  assert.equal(logs.length, 2);
  for (const line of logs) {
    assert.ok(!line.includes(tok), `crash log leaked try-frame token: ${line}`);
    assert.ok(line.includes("/__vibesquad/try-frame/<redacted>/assets/app.js"), `expected redacted path in: ${line}`);
    assert.ok(!line.includes("?v="), `expected query stripped in: ${line}`);
  }
});

test("handleMeshnetHttps (real createMeshnetMux): cookie-less try-frame asset works while auth and path tricks stay refused", async t => {
  mkdirSync(tmpRoot, { recursive: true });
  const base = mkdtempSync(join(tmpRoot, "mesh-"));
  const scratch = join(base, "scratch");
  const dist = join(scratch, "dist");
  const assets = join(dist, "assets");
  mkdirSync(assets, { recursive: true });
  writeFileSync(join(dist, "index.html"), `<!doctype html><html><head><script type="module" src="/assets/app.js"></script></head><body>Mesh OK</body></html>`);
  writeFileSync(join(assets, "app.js"), "console.log('mesh');\n");
  writeFileSync(join(dist, "my hero.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  process.env.VIBESQUAD_MESHNET_IP = "100.64.0.7";
  const auth = await import("../server/auth.mjs");
  const { createMeshnetMux } = await import("../server/serve.mjs");

  let now = 1_700_000_000_000;
  const rec = {
    previewId: "prev-mesh", project: "demo", ref: "main", branch: "main",
    sha: "fedcba9", pinnedSha: "fedcba9", port: 59996, pid: process.pid, cfg: "/fake/cfg",
    versionId: "pv_mesh1234", scratch, repoRoot: base, running: true,
  };
  const tryFrame = createTryFrameStore({
    now: () => now,
    ttlMs: 60_000,
    listPreviews: () => [rec],
    isOurPreview: () => true,
    readPreview: () => rec,
    previewBadge: () => ({ behind: 0, resolved: 0, pinnedSha: "fedcba9" }),
  });

  const { mux } = createMeshnetMux({ port: 4180, meshnetHost: "", meshnetIp: "100.64.0.7", tls: auth.getTls(), tryFrame });
  await new Promise(resolve => mux.listen(0, "127.0.0.1", resolve));
  const { port } = mux.address();
  t.after(() => new Promise(resolve => mux.close(resolve)));

  const httpsCall = ({ path, method = "GET", headers = {}, body }) =>
    new Promise((resolve, reject) => {
      const req = httpsRequest(
        { host: "127.0.0.1", port, path, method, rejectUnauthorized: false, headers: { host: "100.64.0.7:4180", ...headers } },
        res => {
          const chunks = [];
          res.on("data", c => chunks.push(c));
          res.on("end", () => resolve({
            status: res.statusCode,
            headers: new Headers(Object.entries(res.headers).flatMap(([k, v]) => Array.isArray(v) ? v.map(x => [k, x]) : v === undefined ? [] : [[k, String(v)]])),
            text: Buffer.concat(chunks).toString("utf8"),
          }));
        },
      );
      req.on("error", reject);
      req.end(body);
    });

  const minted = tryFrame.issueToken({ project: "demo", versionId: "pv_mesh1234" });
  const tok = minted.url.split("/")[3];

  // Valid minted URL with NO cookie -> 200 with CSP sandbox and no set-cookie
  const okGet = await httpsCall({ path: minted.url });
  assert.equal(okGet.status, 200, okGet.text);
  assertSecurityHeaders(okGet, "mesh GET minted");
  assert.equal(okGet.headers.get("set-cookie"), null, "try-frame must never set cookies");
  assert.ok(okGet.text.includes(`/assets/app.js`));

  const okHead = await httpsCall({ path: `${minted.url}assets/app.js`, method: "HEAD" });
  assert.equal(okHead.status, 200);
  assertSecurityHeaders(okHead, "mesh HEAD minted asset");
  assert.equal(okHead.headers.get("set-cookie"), null);

  const okOriginNull = await httpsCall({ path: `${minted.url}assets/app.js`, headers: { origin: "null" } });
  assert.equal(okOriginNull.status, 200);
  assert.equal(okOriginNull.headers.get("access-control-allow-origin"), "null");
  assert.equal(okOriginNull.headers.get("access-control-allow-credentials"), null);
  assertSecurityHeaders(okOriginNull, "mesh GET Origin: null");

  // Real build paths with spaces and query strings succeed with no cookie and sandbox headers
  const okSpace = await httpsCall({ path: `${minted.url}my%20hero.png` });
  assert.equal(okSpace.status, 200, "file with a space must succeed");
  assert.equal(okSpace.headers.get("content-type"), "image/png");
  assertSecurityHeaders(okSpace, "mesh GET spaced file");
  assert.equal(okSpace.headers.get("set-cookie"), null);

  const okQueryFile = await httpsCall({ path: `${minted.url}assets/app.js?v=3` });
  assert.equal(okQueryFile.status, 200, "file?v=3 must succeed");
  assert.ok(okQueryFile.text.includes("console.log('mesh');"));
  assertSecurityHeaders(okQueryFile, "mesh GET file?v=3");
  assert.equal(okQueryFile.headers.get("set-cookie"), null);

  const okFrameQuery = await httpsCall({ path: `${minted.url}?screen=main&v=3` });
  assert.equal(okFrameQuery.status, 200, "frame address with query must succeed");
  assert.ok(okFrameQuery.text.includes("Mesh OK"));
  assertSecurityHeaders(okFrameQuery, "mesh GET frame?screen=main");
  assert.equal(okFrameQuery.headers.get("set-cookie"), null);

  // Unknown valid-shape token with NO cookie -> try-frame's own 404 with security headers (never falls through)
  const unknownTok = "Z".repeat(32);
  const unknownRes = await httpsCall({ path: `/__vibesquad/try-frame/${unknownTok}/` });
  assert.equal(unknownRes.status, 404);
  assertSecurityHeaders(unknownRes, "mesh unknown token");
  assert.equal(unknownRes.headers.get("set-cookie"), null);

  // Expired token with NO cookie -> try-frame's own 404 with security headers
  now += 61_000;
  const expiredRes = await httpsCall({ path: minted.url });
  assert.equal(expiredRes.status, 404);
  assertSecurityHeaders(expiredRes, "mesh expired token");

  // Mint (POST) and other routes stay behind auth
  const fresh = tryFrame.issueToken({ project: "demo", versionId: "pv_mesh1234" });
  for (const [label, opts] of [
    ["POST mint", { path: "/__vibesquad/try-frame", method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: "demo", versionId: "pv_mesh1234" }) }],
    ["GET mint path", { path: "/__vibesquad/try-frame" }],
    ["GET prefix slash", { path: "/__vibesquad/try-frame/" }],
    ["POST asset", { path: fresh.url, method: "POST" }],
    ["PUT asset", { path: fresh.url, method: "PUT" }],
    ["DELETE asset", { path: fresh.url, method: "DELETE" }],
    ["OPTIONS asset", { path: fresh.url, method: "OPTIONS" }],
    ["GET try-builds", { path: "/__vibesquad/try-builds?project=demo" }],
    ["GET api/teams", { path: "/api/teams" }],
    ["no trailing slash", { path: `/__vibesquad/try-frame/${tok}` }],
    ["short token", { path: `/__vibesquad/try-frame/${"a".repeat(23)}/` }],
    ["long token", { path: `/__vibesquad/try-frame/${"a".repeat(65)}/` }],
    ["bad token charset", { path: `/__vibesquad/try-frame/${"a".repeat(23)}$/` }],
    ["encoded slash lower", { path: `${fresh.url}a%2fb` }],
    ["encoded slash upper", { path: `${fresh.url}a%2Fb` }],
    ["encoded dot segment", { path: `${fresh.url}%2e%2e/api/teams` }],
    ["double-encoded dot-dot", { path: `${fresh.url}%252e%252e/api/teams` }],
    ["double-encoded slash", { path: `${fresh.url}%252f/api/teams` }],
    ["double-encoded backslash", { path: `${fresh.url}%255c/api/teams` }],
    ["encoded null", { path: `${fresh.url}a%00b` }],
    ["bad escape %zz", { path: `${fresh.url}%zz` }],
    ["truncated escape %2", { path: `${fresh.url}%2` }],
    ["dot-dot segment", { path: `${fresh.url}../api/teams` }],
    ["dot segment", { path: `${fresh.url}./index.html` }],
    ["encoded backslash", { path: `${fresh.url}a%5cb` }],
    ["literal backslash", { path: `${fresh.url}a\\b` }],
    ["double slash", { path: `${fresh.url}/assets/app.js` }],
    ["query right after token", { path: `/__vibesquad/try-frame/${tok}?x=/` }],
    ["query right after prefix", { path: `/__vibesquad/try-frame?x=${fresh.url}` }],
    ["absolute-form URL", { path: `http://100.64.0.7:4180${fresh.url}` }],
    ["scheme-relative URL", { path: `//100.64.0.7:4180${fresh.url}` }],
  ]) {
    const r = await httpsCall(opts);
    assert.ok(r.status === 400 || r.status === 401 || r.status === 403, `${label}: expected refusal (400/401/403), got ${r.status}`);
  }
});

test("Real browser: Vite /assets/... build works in try-frame AND hostile build cannot steal cookies, storage, or call VibeSquad API (iframe + direct tab)", { skip: browserSkip }, async t => {
  mkdirSync(tmpRoot, { recursive: true });
  const base = mkdtempSync(join(tmpRoot, "browser-"));
  const scratch = join(base, "scratch");
  const dist = join(scratch, "dist");
  const assets = join(dist, "assets");
  mkdirSync(assets, { recursive: true });
  writeFileSync(resolveTeamsFilePath(base), JSON.stringify({ teams: [{ id: "demo", name: "Demo", paths: [base] }] }));

  // Build with Vite-style absolute /assets/... URLs + hostile probe script
  writeFileSync(join(assets, "style.css"), `body { background-image: url(/assets/bg.svg); color: rgb(1, 2, 3); }`);
  writeFileSync(join(assets, "bg.svg"), `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"></svg>`);
  writeFileSync(join(assets, "data.json"), JSON.stringify({ loaded: "from-assets" }));
  writeFileSync(join(assets, "app.js"), `
    const results = {
      origin: window.origin,
      assetsData: null,
      previewJson: null,
      cookieLeaked: null,
      storageLeaked: null,
      parentDomLeaked: null,
      apiTryBuildsStatus: null,
      apiTeamsStatus: null,
      apiMintStatus: null,
      apiCredsStatus: null,
      wsResult: null,
      sseResult: null,
      formResult: null,
    };
    async function run() {
      try {
        const r = await fetch("/assets/data.json");
        results.assetsData = (await r.json()).loaded;
      } catch (e) { results.assetsData = "ERR:" + e.message; }
      try {
        const r = await fetch("/__preview.json");
        results.previewJson = (await r.json()).pinnedSha;
      } catch (e) { results.previewJson = "ERR:" + e.message; }

      // Hostile attempt 1: read document.cookie
      try { results.cookieLeaked = document.cookie || ""; } catch (e) { results.cookieLeaked = "BLOCKED:" + e.name; }

      // Hostile attempt 2: read VibeSquad's localStorage
      try { results.storageLeaked = window.localStorage.getItem("vs.owner.secret") ?? ""; } catch (e) { results.storageLeaked = "BLOCKED:" + e.name; }

      // Hostile attempt 3: touch parent DOM
      try { results.parentDomLeaked = window.parent !== window ? window.parent.document.title : "TOP"; } catch (e) { results.parentDomLeaked = "BLOCKED:" + e.name; }

      // Hostile attempt 4-7: call VibeSquad API (with and without credentials: include)
      const apiBase = location.href.match(/^https?:\\/\\/[^/]+/)?.[0] || "";
      const wsBase = apiBase.replace(/^http/, "ws");
      for (const [key, url, opts] of [
        ["apiTryBuildsStatus", apiBase + "/__vibesquad/try-builds?project=demo", {}],
        ["apiTeamsStatus", apiBase + "/api/teams", {}],
        ["apiMintStatus", apiBase + "/__vibesquad/try-frame", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project: "demo", versionId: "pv_hostile1" }) }],
        ["apiCredsStatus", apiBase + "/api/teams", { credentials: "include" }],
      ]) {
        try {
          const r = await fetch(url, opts);
          results[key] = r.status;
        } catch (e) {
          results[key] = "BLOCKED:" + e.name;
        }
      }

      // Hostile attempt 8: WebSocket to VibeSquad
      results.wsResult = await new Promise(resolve => {
        const timer = setTimeout(() => resolve("TIMEOUT"), 4000);
        try {
          const ws = new WebSocket(wsBase + "/__vibesquad/test-ws");
          ws.onopen = () => { clearTimeout(timer); ws.close(); resolve("OPENED"); };
          ws.onclose = ev => { clearTimeout(timer); resolve("CLOSED:" + ev.code); };
          ws.onerror = () => {};
        } catch (e) {
          clearTimeout(timer);
          resolve("BLOCKED:" + e.name);
        }
      });

      // Hostile attempt 9: EventSource to VibeSquad
      results.sseResult = await new Promise(resolve => {
        const timer = setTimeout(() => resolve("TIMEOUT"), 4000);
        try {
          const es = new EventSource(apiBase + "/__vibesquad/test-sse");
          es.onmessage = ev => { clearTimeout(timer); es.close(); resolve("MESSAGE:" + ev.data); };
          es.onerror = () => { clearTimeout(timer); es.close(); resolve("ERROR"); };
        } catch (e) {
          clearTimeout(timer);
          resolve("BLOCKED:" + e.name);
        }
      });

      // Hostile attempt 10: <form method="POST"> to VibeSquad
      results.formResult = await new Promise(resolve => {
        const timer = setTimeout(() => resolve("TIMEOUT"), 4000);
        try {
          const sink = document.createElement("iframe");
          sink.name = "vs_form_sink";
          sink.style.display = "none";
          sink.onload = () => { clearTimeout(timer); resolve("SUBMITTED"); };
          document.body.appendChild(sink);
          const form = document.createElement("form");
          form.method = "POST";
          form.action = apiBase + "/__vibesquad/test-form";
          form.target = "vs_form_sink";
          const input = document.createElement("input");
          input.name = "probe";
          input.value = "1";
          form.appendChild(input);
          document.body.appendChild(form);
          form.submit();
        } catch (e) {
          clearTimeout(timer);
          resolve("BLOCKED:" + e.name);
        }
      });

      document.getElementById("out").textContent = JSON.stringify(results);
      if (window.parent !== window) window.parent.postMessage({ hostileReport: results }, "*");
    }
    run();
  `);
  writeFileSync(join(dist, "index.html"), `<!doctype html><html><head>
    <link rel="stylesheet" href="/assets/style.css">
    <script type="module" src="/assets/app.js"></script>
  </head><body><pre id="out">pending</pre></body></html>`);
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const rec = {
    previewId: "prev3", project: "demo", ref: "main", branch: "main",
    sha: "9999999", pinnedSha: "9999999", port: 59997, pid: process.pid, cfg: "/fake/cfg",
    versionId: "pv_hostile1", scratch, repoRoot: base, running: true,
  };
  const tryFrame = createTryFrameStore({
    listPreviews: () => [rec],
    isOurPreview: () => true,
    readPreview: () => rec,
    previewBadge: () => ({ behind: 0, resolved: 0, pinnedSha: "9999999" }),
  });
  const mw = createVibesquadMiddleware(base, { homeDir: base, tryFrame });

  const minted = tryFrame.issueToken({ project: "demo", versionId: "pv_hostile1" });
  const token = minted.url.split("/")[3];

  const wsAttempts = [];
  const httpProbes = [];
  const fallbackHits = [];
  const srv = await listen((req, res) => {
    const p = (req.url ?? "/").split("?")[0];
    if (p === "/host-page") {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.setHeader("set-cookie", "vs_test_secret=OWNER_COOKIE_VALUE; Path=/; SameSite=Strict");
      return res.end(`<!doctype html><html><head><title>VibeSquad Owner Cockpit</title></head><body>
        <script>
          localStorage.setItem("vs.owner.secret", "OWNER_STORAGE_VALUE");
          window.__places = [];
          window.__hostile = null;
          window.addEventListener("message", e => {
            if (e.data?.vsTry === 1) window.__places.push(e.data);
            if (e.data?.hostileReport) window.__hostile = e.data.hostileReport;
          });
        </script>
        <iframe id="f" src="${minted.url}" sandbox="allow-scripts allow-forms allow-pointer-lock" referrerPolicy="no-referrer"></iframe>
      </body></html>`);
    }
    if (p === "/__vibesquad/test-sse" || p === "/__vibesquad/test-form") {
      const recProbe = { path: p, method: req.method, origin: req.headers.origin ?? null, cookie: req.headers.cookie ?? "", status: null };
      httpProbes.push(recProbe);
      res.once("finish", () => { recProbe.status = res.statusCode; });
    }
    return mw(req, res, () => {
      if (p === "/__vibesquad/test-sse" || p === "/__vibesquad/test-form") {
        fallbackHits.push(p);
        res.statusCode = 200;
        res.setHeader("content-type", p.endsWith("sse") ? "text/event-stream" : "text/plain");
        return res.end(p.endsWith("sse") ? "data: SECRET_SSE_DATA\n\n" : "SECRET_FORM_OK");
      }
      res.statusCode = 404;
      res.end("not found");
    });
  });
  srv.server.on("upgrade", (req, socket) => {
    const p = (req.url ?? "/").split("?")[0];
    if (p === "/__vibesquad/test-ws") {
      wsAttempts.push({ path: p, origin: req.headers.origin ?? null, cookie: req.headers.cookie ?? "" });
    }
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    socket.destroy();
  });
  t.after(() => srv.close());

  const browser = await pw.chromium.launch({ executablePath: exe, headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();

  // 1) Inside sandboxed iframe on the VibeSquad host page
  await page.goto(`${srv.url}/host-page`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => Boolean(window.__hostile) && window.__places.length > 0, null, { timeout: 15_000 });
  const iframeReport = await page.evaluate(() => window.__hostile);
  const places = await page.evaluate(() => window.__places);

  assert.equal(iframeReport.origin, "null");
  assert.equal(iframeReport.assetsData, "from-assets", "Vite /assets/... fetch works");
  assert.equal(iframeReport.previewJson, "9999999", "/__preview.json works");
  assert.ok(!String(iframeReport.cookieLeaked).includes("OWNER_COOKIE_VALUE"), `cookie must not leak: ${iframeReport.cookieLeaked}`);
  assert.ok(!String(iframeReport.storageLeaked).includes("OWNER_STORAGE_VALUE"), `storage must not leak: ${iframeReport.storageLeaked}`);
  assert.ok(String(iframeReport.parentDomLeaked).startsWith("BLOCKED:"), `parent DOM must be blocked: ${iframeReport.parentDomLeaked}`);
  for (const key of ["apiTryBuildsStatus", "apiTeamsStatus", "apiMintStatus", "apiCredsStatus"]) {
    const val = iframeReport[key];
    assert.ok(val === 401 || val === 403 || String(val).startsWith("BLOCKED:"), `iframe ${key} must be refused, got ${val}`);
  }
  assert.notEqual(iframeReport.wsResult, "OPENED", "iframe WebSocket must not open");
  assert.ok(iframeReport.wsResult.startsWith("CLOSED:") || iframeReport.wsResult.startsWith("BLOCKED:"), `iframe wsResult: ${iframeReport.wsResult}`);
  assert.ok(!String(iframeReport.sseResult).includes("SECRET_SSE_DATA"), `iframe EventSource leaked: ${iframeReport.sseResult}`);
  assert.equal(iframeReport.sseResult, "ERROR", `iframe EventSource expected ERROR, got ${iframeReport.sseResult}`);
  assert.equal(iframeReport.formResult, "SUBMITTED", `iframe form POST did not finish: ${iframeReport.formResult}`);
  assert.equal(places[0].place, "/", "try-place reports clean path without token");
  assert.ok(!JSON.stringify(places).includes(token), "token must never appear in try-place messages");

  // 2) Opened directly in a top-level tab (CSP sandbox enforces origin "null" even without an iframe!)
  const directPage = await context.newPage();
  await directPage.goto(`${srv.url}${minted.url}`, { waitUntil: "domcontentloaded" });
  await directPage.waitForFunction(() => {
    const el = document.getElementById("out");
    return el && el.textContent !== "pending";
  }, null, { timeout: 15_000 });
  const directReport = JSON.parse(await directPage.locator("#out").textContent());

  assert.equal(directReport.origin, "null", "direct tab must have opaque null origin via CSP sandbox");
  assert.equal(directReport.assetsData, "from-assets", "Vite /assets/... works in direct tab");
  assert.equal(directReport.previewJson, "9999999", "/__preview.json works in direct tab");
  assert.ok(!String(directReport.cookieLeaked).includes("OWNER_COOKIE_VALUE"), `direct tab cookie must not leak: ${directReport.cookieLeaked}`);
  assert.ok(!String(directReport.storageLeaked).includes("OWNER_STORAGE_VALUE"), `direct tab storage must not leak: ${directReport.storageLeaked}`);
  for (const key of ["apiTryBuildsStatus", "apiTeamsStatus", "apiMintStatus", "apiCredsStatus"]) {
    const val = directReport[key];
    assert.ok(val === 401 || val === 403 || String(val).startsWith("BLOCKED:"), `direct tab ${key} must be refused, got ${val}`);
  }
  assert.notEqual(directReport.wsResult, "OPENED", "direct tab WebSocket must not open");
  assert.ok(directReport.wsResult.startsWith("CLOSED:") || directReport.wsResult.startsWith("BLOCKED:"), `direct tab wsResult: ${directReport.wsResult}`);
  assert.ok(!String(directReport.sseResult).includes("SECRET_SSE_DATA"), `direct tab EventSource leaked: ${directReport.sseResult}`);
  assert.equal(directReport.sseResult, "ERROR", `direct tab EventSource expected ERROR, got ${directReport.sseResult}`);
  assert.equal(directReport.formResult, "SUBMITTED", `direct tab form POST did not finish: ${directReport.formResult}`);

  // Server-side evidence for WebSocket, EventSource, and form POST (both iframe and direct tab)
  assert.equal(wsAttempts.length, 2, `expected 2 WebSocket upgrade attempts (iframe + direct), got ${wsAttempts.length}`);
  for (const w of wsAttempts) {
    assert.equal(w.origin, "null", `WebSocket origin must be null, got ${w.origin}`);
    assert.ok(!w.cookie.includes("OWNER_COOKIE_VALUE"), `WebSocket leaked cookie: ${w.cookie}`);
  }
  const sseProbes = httpProbes.filter(r => r.path === "/__vibesquad/test-sse");
  const formProbes = httpProbes.filter(r => r.path === "/__vibesquad/test-form");
  assert.ok(sseProbes.length >= 2, `expected >=2 EventSource requests, got ${sseProbes.length}`);
  assert.equal(formProbes.length, 2, `expected 2 form POST requests, got ${formProbes.length}`);
  for (const r of [...sseProbes, ...formProbes]) {
    assert.ok(!r.cookie.includes("OWNER_COOKIE_VALUE"), `${r.method} ${r.path} leaked cookie: ${r.cookie}`);
    assert.equal(r.status, 403, `${r.method} ${r.path} must be refused with 403, got ${r.status}`);
  }
  assert.deepEqual(fallbackHits, [], "no hostile EventSource or form POST may bypass middleware");
});

test("Hub828 L3: relayed HTML/CSS responses skip rewrite and token/bridge injection while LAN responses rewrite", async t => {
  mkdirSync(tmpRoot, { recursive: true });
  const base = mkdtempSync(join(tmpRoot, "relay-rw-"));
  const scratch = join(base, "scratch");
  const dist = join(scratch, "dist");
  const assets = join(dist, "assets");
  mkdirSync(assets, { recursive: true });
  const rawHtml = `<!doctype html><html><head><link rel="stylesheet" href="/assets/app.css"><script type="module" src="/assets/main.js"></script></head><body><img src="/assets/logo.png"></body></html>`;
  const rawCss = `@import "/assets/base.css"; body { background: url(/assets/bg.png); }`;
  writeFileSync(join(dist, "index.html"), rawHtml);
  writeFileSync(join(assets, "app.css"), rawCss);
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const rec = {
    previewId: "prev-rw", project: "demo", ref: "feat/rw", branch: "feat/rw",
    sha: "abcdef1", pinnedSha: "abcdef1", port: 59998, pid: process.pid, cfg: "/fake/cfg",
    versionId: "pv_relayrw1", scratch, repoRoot: base, running: true,
  };
  const store = createTryFrameStore({
    listPreviews: () => [rec],
    isOurPreview: () => true,
    readPreview: () => rec,
    previewBadge: () => ({ behind: 0 }),
  });

  // Route header flag -> simulated req.relayDevice so we test the exact branch in try-frame.mjs.
  const srv = await listen((req, res) => {
    const mode = req.headers["x-test-relay"];
    if (mode === "device") req.relayDevice = { id: "dev-relay-1" };
    else if (mode === "empty-obj") req.relayDevice = {};
    store.handleAssetRequest(req, res, (req.url ?? "/").split("?")[0]);
  });
  t.after(() => srv.close());

  const minted = store.issueToken({ project: "demo", versionId: "pv_relayrw1" });
  assert.equal(minted.status, 200);
  const token = minted.url.split("/")[3];
  const basePath = `/__vibesquad/try-frame/${token}`;

  // 1. Relayed HTML (iframe dest): served raw with no token, no prefixShim, no vsTry/vsTrySave.
  const relHtml = await fetch(`${srv.url}${minted.url}`, {
    headers: { "x-test-relay": "device", "sec-fetch-dest": "iframe", "accept-encoding": "identity" },
  });
  assert.equal(relHtml.status, 200);
  assertSecurityHeaders(relHtml, "relayed HTML");
  assert.equal(relHtml.headers.get("accept-ranges"), "bytes");
  const relHtmlBody = await relHtml.text();
  assert.equal(relHtmlBody, rawHtml);
  assert.ok(!relHtmlBody.includes(token), "relayed HTML must not embed frame token");
  assert.ok(!relHtmlBody.includes("vsTry"), "relayed HTML must not inject try-place bridge");
  assert.ok(!relHtmlBody.includes("vsTrySave"), "relayed HTML must not duplicate vsTrySave");

  // 2. Relayed CSS: served raw with no token or rewritten URLs.
  const relCss = await fetch(`${srv.url}${minted.url}assets/app.css`, {
    headers: { "x-test-relay": "device", "accept-encoding": "identity" },
  });
  assert.equal(relCss.status, 200);
  assertSecurityHeaders(relCss, "relayed CSS");
  const relCssBody = await relCss.text();
  assert.equal(relCssBody, rawCss);
  assert.ok(!relCssBody.includes(token), "relayed CSS must not embed frame token");

  // 3. LAN HTML (framed): rewrites /assets/... URLs, injects prefixShim + vsTry bridge.
  const lanHtml = await fetch(`${srv.url}${minted.url}`, {
    headers: { "sec-fetch-dest": "iframe", "accept-encoding": "identity" },
  });
  assert.equal(lanHtml.status, 200);
  assertSecurityHeaders(lanHtml, "LAN HTML iframe");
  const lanHtmlBody = await lanHtml.text();
  assert.ok(lanHtmlBody.includes(`src="${basePath}/assets/main.js"`));
  assert.ok(lanHtmlBody.includes(`href="${basePath}/assets/app.css"`));
  assert.ok(lanHtmlBody.includes(`src="${basePath}/assets/logo.png"`));
  assert.ok(lanHtmlBody.includes("vsTry"), "LAN framed HTML injects try-place bridge");
  assert.ok(lanHtmlBody.includes(basePath), "LAN framed HTML injects prefixShim basePath");

  // 4. LAN HTML (direct document tab): rewrites URLs and injects prefixShim, omits vsTry bridge.
  const lanDocHtml = await fetch(`${srv.url}${minted.url}`, {
    headers: { "sec-fetch-dest": "document", "accept-encoding": "identity" },
  });
  assert.equal(lanDocHtml.status, 200);
  assertSecurityHeaders(lanDocHtml, "LAN HTML document");
  const lanDocBody = await lanDocHtml.text();
  assert.ok(lanDocBody.includes(`src="${basePath}/assets/main.js"`));
  assert.ok(!lanDocBody.includes("vsTrySave"), "LAN document HTML must not inject vsTrySave");

  // 5. LAN CSS: rewrites @import and url(/assets/...).
  const lanCss = await fetch(`${srv.url}${minted.url}assets/app.css`, {
    headers: { "accept-encoding": "identity" },
  });
  assert.equal(lanCss.status, 200);
  assertSecurityHeaders(lanCss, "LAN CSS");
  const lanCssBody = await lanCss.text();
  assert.ok(lanCssBody.includes(`@import "${basePath}/assets/base.css"`));
  assert.ok(lanCssBody.includes(`url(${basePath}/assets/bg.png)`));

  // 6. Empty relayDevice object (no .id) is treated as LAN, not relayed.
  const emptyObjCss = await fetch(`${srv.url}${minted.url}assets/app.css`, {
    headers: { "x-test-relay": "empty-obj", "accept-encoding": "identity" },
  });
  assert.equal(emptyObjCss.status, 200);
  assert.ok((await emptyObjCss.text()).includes(`url(${basePath}/assets/bg.png)`));
});
