// Tests for server/try-frame.mjs: token lifecycle, security headers, path confinement, Range/large streaming,
// gzip passthrough & on-the-fly compression, .wasm/.pck MIME types, Vite /assets/... rewriting, /__preview.json,
// Origin: null API refusal, and a real-browser hostile build test (both in iframe and opened directly in a tab).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { browserSkipReason, findBrowser, resolvePlaywright } from "../scripts/ui-overlap/env.mjs";
import { createTryFrameStore, FRAME_CSP, parseByteRange, rewriteCssForTryFrame, rewriteHtmlForTryFrame } from "../server/try-frame.mjs";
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

test("vibesquad-api mount: Origin: null is refused on API routes while try-frame works without cookies", async t => {
  mkdirSync(tmpRoot, { recursive: true });
  const base = mkdtempSync(join(tmpRoot, "api-"));
  const scratch = join(base, "scratch");
  const dist = join(scratch, "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "index.html"), "<!doctype html><html><body>Hi</body></html>");
  writeFileSync(resolveTeamsFilePath(base), JSON.stringify({ teams: [{ id: "demo", name: "Demo", paths: [base] }] }));
  t.after(() => rmSync(base, { recursive: true, force: true }));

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

  // Unauthenticated / Origin: null caller cannot mint a token or call API
  const nullMint = await fetch(`${srv.url}/__vibesquad/try-frame`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "null" },
    body: JSON.stringify({ project: "demo", versionId: "pv_demo5678" }),
  });
  assert.equal(nullMint.status, 403);

  const nullGet = await fetch(`${srv.url}/__vibesquad/try-builds?project=demo`, {
    headers: { origin: "null" },
  });
  assert.equal(nullGet.status, 403);

  const nullTeams = await fetch(`${srv.url}/api/teams`, {
    headers: { origin: "null" },
  });
  assert.equal(nullTeams.status, 403);

  // Direct store mint -> asset works with ZERO cookies and Origin: null
  const minted = tryFrame.issueToken({ project: "demo", versionId: "pv_demo5678" });
  const asset = await fetch(`${srv.url}${minted.url}`, { headers: { origin: "null" } });
  assert.equal(asset.status, 200);
  assertSecurityHeaders(asset, "mounted try-frame");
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

  const srv = await listen((req, res) => {
    const p = (req.url ?? "/").split("?")[0];
    if (p === "/host-page") {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.setHeader("set-cookie", "vs_test_secret=OWNER_COOKIE_VALUE; Path=/");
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
    return mw(req, res, () => { res.statusCode = 404; res.end("not found"); });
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
});
