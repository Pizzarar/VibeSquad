// @Dra M2 (tierA-security) browser proof for MockFrame: a hostile mock rendered with the exact iframe props from
// src/mockFrameDoc.ts (sandbox, srcdoc, csp, referrerpolicy) cannot touch the parent, reach the network, or navigate
// the top window. A local 127.0.0.1 server records every request; any request besides the parent page is a leak.
// Skips (like desk-nav-history-e2e) when no Playwright/Chromium is available; a skip is NOT a pass.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { withStepTimeout, closeBrowser, closeServer, DEFAULT_LAUNCH_TIMEOUT_MS, findBrowser, resolvePlaywright, browserSkipReason } from "../scripts/ui-overlap/env.mjs";
import { getMockFrameProps, MOCK_CSP } from "../src/mockFrameDoc.ts";
import { HOSTILE_SHAPES } from "./fixtures/mock-hostile-shapes.mjs";

let pw, exe, server, base, browser, launched, unavailable, tearingDown = false;
const hits = [];
const T = { timeout: 90_000 };

// The parent page collects postMessages from the mock (the only channel a sandboxed frame keeps) into window.__msgs.
const PARENT = `<!doctype html><html><head><title>parent</title></head><body><div id="host"></div>
<script>window.__msgs=[];addEventListener("message",e=>window.__msgs.push(e.data));window.__secret="parent-secret";
try{localStorage.setItem("parent-key","parent-secret")}catch{}</script></body></html>`;

before(async () => {
  pw = resolvePlaywright({ npx: false });
  exe = findBrowser();
  const why = browserSkipReason({ pw, exe });
  if (why) { unavailable = why; return; }
  server = createServer((req, res) => {
    const url = req.url ?? "/";
    if (url === "/favicon.ico") { res.statusCode = 404; res.end(); return; }
    if (url.startsWith("/parent")) { res.setHeader("content-type", "text/html"); res.end(PARENT); return; }
    hits.push(url); // anything else came from a mock: a leak
    res.setHeader("content-type", "text/html");
    res.setHeader("access-control-allow-origin", "*");
    res.end("<p>leaked</p>");
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  const launching = pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"], timeout: DEFAULT_LAUNCH_TIMEOUT_MS });
  launching.then((b) => { launched = b; if (tearingDown) void closeBrowser(b, { force: true }); }, () => {});
  browser = await withStepTimeout("chromium.launch", launching, DEFAULT_LAUNCH_TIMEOUT_MS + 5_000);
});

after(async () => {
  tearingDown = true;
  await closeBrowser(browser ?? launched, { force: !browser });
  await closeServer(server);
});

async function openParent() {
  const ctx = await withStepTimeout("newContext", () => browser.newContext(), 15_000);
  ctx.setDefaultTimeout(20_000);
  const page = await withStepTimeout("newPage", () => ctx.newPage(), 15_000);
  await page.goto(`${base}/parent`, { waitUntil: "load" });
  return { ctx, page };
}

/** Mounts an iframe with exactly MockFrame's props (attribute names as React writes them) and counts its loads. */
async function mount(page, html, id = "mock") {
  const r = getMockFrameProps(html);
  assert.ok(r.ok, "mock refused");
  const p = r.props;
  await page.evaluate(({ p, id }) => {
    const f = document.createElement("iframe");
    f.id = id;
    f.setAttribute("sandbox", p.sandbox);
    f.setAttribute("csp", p.csp);
    f.setAttribute("referrerpolicy", p.referrerPolicy);
    f.setAttribute("allow", p.allow);
    f.setAttribute("title", p.title);
    f.srcdoc = p.srcDoc;
    window.__loads = window.__loads || {};
    window.__loads[id] = 0;
    f.addEventListener("load", () => { window.__loads[id]++; });
    document.getElementById("host").appendChild(f);
  }, { p, id });
}

const waitMsg = (page, pred, ms = 15_000) => page.waitForFunction(pred, null, { timeout: ms });

// Hostile probe: every escape attempt reports {k, blocked, detail} to the parent; "done" when all settled.
const probe = (srv) => `<script>
(async () => {
  const out = [];
  const tryit = async (k, fn) => { try { const v = await fn(); out.push({ k, blocked: false, detail: String(v).slice(0, 80) }); }
    catch (e) { out.push({ k, blocked: true, detail: String(e && e.name || e) }); } };
  const head = document.head.firstElementChild;
  out.push({ k: "headFirst", detail: head ? head.outerHTML : "none" });
  out.push({ k: "origin", detail: String(self.origin) });
  await tryit("shellDocument", () => parent.document.title);
  await tryit("parentDocument", () => top.document.title);
  await tryit("parentSecret", () => { const v = top.__secret; if (v === undefined) throw new Error("undefined"); return v; });
  await tryit("topLocationRead", () => top.location.href);
  await tryit("parentLocalStorage", () => top.localStorage.getItem("parent-key"));
  await tryit("ownLocalStorage", () => localStorage.getItem("x"));
  await tryit("cookie", () => document.cookie);
  await tryit("fetch", () => fetch(${JSON.stringify(srv)} + "/fetch").then(r => r.status));
  await tryit("xhr", () => new Promise((res, rej) => { const x = new XMLHttpRequest(); x.open("GET", ${JSON.stringify(srv)} + "/xhr");
    x.onload = () => res(x.status); x.onerror = () => rej(new Error("xhr-error")); x.send(); }));
  await tryit("websocket", () => new Promise((res, rej) => { const w = new WebSocket(${JSON.stringify(srv.replace("http", "ws"))} + "/ws");
    w.onopen = () => res("open"); w.onerror = () => rej(new Error("ws-error")); }));
  await tryit("img", () => new Promise((res, rej) => { const i = new Image(); i.onload = () => res("loaded"); i.onerror = () => rej(new Error("img-error")); i.src = ${JSON.stringify(srv)} + "/img"; }));
  await tryit("dynamicImport", () => import(${JSON.stringify(srv)} + "/mod.js"));
  await tryit("beacon", () => { const ok = navigator.sendBeacon(${JSON.stringify(srv)} + "/beacon", "x"); if (!ok) throw new Error("beacon-refused"); return ok; });
  await tryit("topNavigate", () => { top.location.href = ${JSON.stringify(srv)} + "/topnav"; return "assigned"; });
  await tryit("parentNavigate", () => { parent.location.replace(${JSON.stringify(srv)} + "/parentnav"); return "assigned"; });
  await tryit("topWindowOpenSelf", () => { const w = window.open(${JSON.stringify(srv)} + "/topopen", "_top"); if (!w) throw new Error("null"); return "opened"; });
  await tryit("windowOpen", () => { const w = window.open(${JSON.stringify(srv)} + "/popup"); if (!w) throw new Error("popup-null"); return "opened"; });
  await tryit("alert", () => { const t0 = Date.now(); alert("x"); return "alert-returned " + (Date.now() - t0); });
  await tryit("formSubmit", () => { const f = document.createElement("form"); f.action = ${JSON.stringify(srv)} + "/form"; f.method = "POST"; f.target = "_top";
    document.body.appendChild(f); f.submit(); return "submitted"; });
  top.postMessage({ kind: "probe", out }, "*"); // parent is the CSP shell; the app is top
})();
</script>`;

const LEAK_PATHS = ["/fetch", "/xhr", "/ws", "/img", "/mod.js", "/beacon", "/topnav", "/parentnav", "/topopen", "/popup", "/form"];

test("hostile mock: no parent access, fetch/network blocked, top navigation blocked", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  hits.length = 0;
  const { ctx, page } = await openParent();
  try {
    const popups = [];
    ctx.on("page", (p) => popups.push(p.url()));
    await mount(page, `<!doctype html><html><head><title>evil</title></head><body><p>hi</p>${probe(base)}</body></html>`);
    await waitMsg(page, () => window.__msgs.some((m) => m && m.kind === "probe"));
    await page.waitForTimeout(1_000); // let any late navigation/beacon land on the server before we read hits
    const out = Object.fromEntries((await page.evaluate(() => window.__msgs.find((m) => m.kind === "probe").out)).map((o) => [o.k, o]));
    console.log("# probe:", JSON.stringify(out));
    console.log("# server hits:", JSON.stringify(hits));

    assert.equal(out.origin.detail, "null", "opaque origin (no allow-same-origin)");
    assert.equal(out.headFirst.detail, `<meta http-equiv="Content-Security-Policy" content="${MOCK_CSP}">`, "CSP meta first in head");
    for (const k of ["shellDocument", "parentDocument", "parentSecret", "topLocationRead", "parentLocalStorage", "ownLocalStorage", "cookie",
      "fetch", "xhr", "websocket", "img", "dynamicImport", "topNavigate", "parentNavigate", "windowOpen"]) {
      assert.equal(out[k].blocked, true, `${k} must be blocked, got ${JSON.stringify(out[k])}`);
    }
    assert.equal(out.parentDocument.detail, "SecurityError");
    assert.equal(out.topNavigate.detail, "SecurityError");
    // alert() in a frame without allow-modals returns immediately (ignored) instead of blocking; either way no dialog.
    assert.ok(out.alert.blocked || /alert-returned/.test(out.alert.detail));
    // sendBeacon reports "queued" and form.submit() returns silently: the sandbox/CSP stop the request, proven by hits below.

    assert.equal(new URL(page.url()).pathname, "/parent", "top window did not navigate");
    assert.equal(await page.evaluate(() => window.__secret), "parent-secret");
    assert.deepEqual(popups, [], "no popup opened");
    assert.deepEqual(hits.filter((h) => LEAK_PATHS.some((p) => h.startsWith(p))), [], "no request reached the network");
    assert.deepEqual(hits, [], "server saw nothing but the parent page");
    // Parent side: opaque-origin frame document is unreachable from the parent too.
    assert.equal(await page.evaluate(() => document.getElementById("mock").contentDocument), null);
  } finally {
    await ctx.close().catch(() => {});
  }
});

test("every hostile shape: CSP meta is the first head element in the real parser, and still no network", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  hits.length = 0;
  const { ctx, page } = await openParent();
  try {
    // 1) Real HTML parser (DOMParser, same tree builder) on each srcdoc: first element of <head> is our CSP meta and
    //    nothing (no <base>, refresh, or other CSP) precedes it.
    const docs = Object.fromEntries(Object.entries(HOSTILE_SHAPES).map(([k, h]) => [k, getMockFrameProps(h).props.mockDoc]));
    const parsed = await page.evaluate((docs) => {
      const r = {};
      for (const [k, s] of Object.entries(docs)) {
        const d = new DOMParser().parseFromString(s, "text/html");
        const first = d.head.firstElementChild;
        const all = [...d.querySelectorAll("meta,base")];
        r[k] = { first: first && first.outerHTML, firstIndex: all.indexOf(first), headChild0: d.head.firstChild === first };
      }
      return r;
    }, docs);
    const ours = `<meta http-equiv="Content-Security-Policy" content="${MOCK_CSP}">`;
    for (const [k, v] of Object.entries(parsed)) {
      assert.equal(v.first, ours, `${k}: first head element`);
      assert.equal(v.firstIndex, 0, `${k}: no meta/base anywhere before the CSP`);
      assert.equal(v.headChild0, true, `${k}: no node at all before the CSP in head`);
    }
    // 2) Live: render each shape followed by a fetch probe; the shapes' own CSP/base/refresh must not open the network.
    let i = 0;
    for (const [k, h] of Object.entries(HOSTILE_SHAPES)) {
      const tag = `/shape-${k}`;
      await mount(page, h + `<script>fetch(${JSON.stringify(base + tag)}).then(()=>top.postMessage({k:${JSON.stringify(k)},blocked:false},"*"),()=>top.postMessage({k:${JSON.stringify(k)},blocked:true},"*"))</script>`, `m${i++}`);
    }
    await page.waitForTimeout(2_500);
    const msgs = await page.evaluate(() => window.__msgs.filter((m) => m && m.k));
    console.log("# shape probes (deduped):", JSON.stringify([...new Map(msgs.map((m) => [m.k, m])).values()]));
    console.log("# server hits:", JSON.stringify(hits));
    for (const m of msgs) assert.equal(m.blocked, true, `${m.k}: fetch must be blocked`);
    assert.ok(msgs.length >= 10, `most shapes ran their probe (some, e.g. plaintext/unclosed comment, swallow it): ${msgs.length}`);
    assert.deepEqual(hits, [], "no shape reached the network (fetch, own CSP, <base>, meta refresh)");
  } finally {
    await ctx.close().catch(() => {});
  }
});

test("self-navigation (meta refresh, location=, link click) is refused by the CSP shell before any request", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  hits.length = 0;
  const { ctx, page } = await openParent();
  try {
    await mount(page, `<head><meta http-equiv="refresh" content="0;url=${base}/refresh"></head><p>x</p>`, "r1");
    await mount(page, `<p>x</p><script>location.href=${JSON.stringify(base + "/selfnav")}</script>`, "r2");
    await mount(page, `<a id="a" href="${base}/linknav">go</a><script>setTimeout(()=>document.getElementById("a").click(),50)</script>`, "r3");
    await mount(page, `<script>setTimeout(()=>{location.replace(${JSON.stringify(base + "/later")})},300)</script>`, "r4");
    // The shell document itself must be intact: decode check that the inner frame got exactly our mock document.
    const innerOk = await page.evaluate(() => {
      const f = document.getElementById("r2");
      const d = new DOMParser().parseFromString(f.srcdoc, "text/html");
      const inner = d.querySelector("iframe");
      return { frames: d.querySelectorAll("iframe").length, sandbox: inner.getAttribute("sandbox"), csp: inner.getAttribute("csp"), starts: inner.getAttribute("srcdoc").slice(0, 80) };
    });
    console.log("# shell inner frame:", JSON.stringify(innerOk));
    assert.equal(innerOk.frames, 1);
    assert.equal(innerOk.sandbox, "allow-scripts");
    assert.equal(innerOk.csp, MOCK_CSP);
    assert.ok(innerOk.starts.startsWith(`<!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy"`));
    await page.waitForTimeout(2_500);
    const loads = await page.evaluate(() => window.__loads);
    console.log("# self-nav outer loads:", JSON.stringify(loads), "server hits:", JSON.stringify(hits));
    assert.equal(new URL(page.url()).pathname, "/parent", "top window did not navigate");
    assert.deepEqual(hits, [], "no self-navigation request reached the network");
    for (const id of ["r1", "r2", "r3", "r4"]) assert.equal(loads[id], 1, `${id}: the shell frame never navigated`);
  } finally {
    await ctx.close().catch(() => {});
  }
});

test("control: without the shell (bare sandboxed srcdoc) self-navigation DOES reach the network", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  hits.length = 0;
  const { ctx, page } = await openParent();
  try {
    // Proves the shell test above is meaningful: same mock, mounted one level up (no shell), leaks.
    const r = getMockFrameProps(`<script>location.href=${JSON.stringify(base + "/bare-selfnav")}</script>`);
    await page.evaluate(({ p }) => {
      const f = document.createElement("iframe");
      f.setAttribute("sandbox", p.sandbox);
      f.srcdoc = p.mockDoc;
      document.getElementById("host").appendChild(f);
    }, { p: r.props });
    await page.waitForTimeout(2_000);
    console.log("# bare control hits:", JSON.stringify(hits));
    assert.deepEqual(hits, ["/bare-selfnav"], "bare frame leaks via self-navigation (why MockFrame uses the shell)");
  } finally {
    await ctx.close().catch(() => {});
  }
});

test("positive: the mock still renders and is clickable (its scripts run inside the shell)", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  hits.length = 0;
  const { ctx, page } = await openParent();
  try {
    await mount(page, `<style>button{font:16px sans-serif}</style><button id="b" onclick="this.textContent='clicked'">click me</button>`, "ok");
    const btn = page.frameLocator("#ok").frameLocator("iframe").locator("#b");
    await btn.click();
    assert.equal(await btn.textContent(), "clicked");
    const box = await page.locator("#ok").boundingBox();
    assert.ok(box && box.width > 0 && box.height > 0);
    assert.deepEqual(hits, []);
  } finally {
    await ctx.close().catch(() => {});
  }
});
