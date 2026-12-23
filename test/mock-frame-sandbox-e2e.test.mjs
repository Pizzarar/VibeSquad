// @Dra M2 (tierA-security) browser proof for MockFrame: a hostile mock rendered by the real src/MockFrame.tsx component
// (compiled here, rendered with react-dom/server, so the iframe attributes are exactly what React writes) cannot touch
// the parent, reach the network, or navigate the top window. A local 127.0.0.1 HTTP server records every request and a
// UDP socket stands in for a STUN server; any request besides the parent page, or any UDP packet, is a leak.
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run
// A SKIP is not a pass: when Playwright/Chromium is unavailable the guard test FAILS unless VS_ALLOW_E2E_SKIP=1.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createSocket } from "node:dgram";
import { createServer as createTcpServer } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";
import { withStepTimeout, closeBrowser, closeServer, DEFAULT_LAUNCH_TIMEOUT_MS, findBrowser, resolvePlaywright, browserSkipReason } from "../scripts/ui-overlap/env.mjs";
import { getMockFrameProps, MOCK_CSP } from "../src/mockFrameDoc.ts";
import { HOSTILE_SHAPES } from "./fixtures/mock-hostile-shapes.mjs";
import { DESKTOP_WEBRTC_ARG, desktopBrowserArgs } from "./fixtures/desktop-browser-args.mjs";

let pw, exe, server, base, browser, launched, unavailable, udp, udpPort, tearingDown = false;
let policyBrowser, policyLaunched, tcp, tcpPort; // idea-2938: Chromium with the desktop shell's WebView2 args
const hits = [];
const udpPackets = []; // datagrams received by the fake STUN server (any = WebRTC reached the network)
const tcpConns = []; // connections to the fake TURN-over-TCP server
const DESKTOP_ARGS = desktopBrowserArgs(); // exactly src-tauri/tauri.conf.json app.windows[0].additionalBrowserArgs

// L3: compile the real MockFrame.tsx (same pattern as bor-b18-visual) so mount() renders the component, not a hand copy.
const mfSrc = fileURLToPath(new URL("../src/MockFrame.tsx", import.meta.url));
const mfDir = mkdtempSync(join(tmpdir(), "vs-mockframe-e2e-"));
writeFileSync(join(mfDir, "MockFrame.mjs"), `import React from ${JSON.stringify(import.meta.resolve("react"))};\n` + transformSync("MockFrame.tsx", readFileSync(mfSrc, "utf8"), { lang: "tsx", jsx: { runtime: "classic" } }).code
  .replace(/from "react"/g, `from ${JSON.stringify(import.meta.resolve("react"))}`)
  .replace(/from "\.\/mockFrameDoc"/g, `from ${JSON.stringify(new URL("../src/mockFrameDoc.ts", import.meta.url).href)}`));
const { default: MockFrame } = await import(pathToFileURL(join(mfDir, "MockFrame.mjs")).href);
rmSync(mfDir, { recursive: true, force: true });
const renderMockFrame = (html, title, scripts = true) =>
  renderToStaticMarkup(React.createElement(MockFrame, scripts === undefined ? { html, title } : { html, title, scripts }));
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
  udp = createSocket("udp4");
  udp.on("message", (msg, rinfo) => udpPackets.push({ from: rinfo.port, bytes: msg.length }));
  await new Promise((r) => udp.bind(0, "127.0.0.1", r));
  udpPort = udp.address().port;
  tcp = createTcpServer((s) => { tcpConns.push(Date.now()); s.on("error", () => {}); s.resume(); });
  await new Promise((r) => tcp.listen(0, "127.0.0.1", r));
  tcpPort = tcp.address().port;
  const policyLaunching = pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox", ...DESKTOP_ARGS], timeout: DEFAULT_LAUNCH_TIMEOUT_MS });
  policyLaunching.then((b) => { policyLaunched = b; if (tearingDown) void closeBrowser(b, { force: true }); }, () => {});
  policyBrowser = await withStepTimeout("chromium.launch (desktop args)", policyLaunching, DEFAULT_LAUNCH_TIMEOUT_MS + 5_000);
  const launching = pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"], timeout: DEFAULT_LAUNCH_TIMEOUT_MS });
  launching.then((b) => { launched = b; if (tearingDown) void closeBrowser(b, { force: true }); }, () => {});
  browser = await withStepTimeout("chromium.launch", launching, DEFAULT_LAUNCH_TIMEOUT_MS + 5_000);
});

after(async () => {
  tearingDown = true;
  await closeBrowser(browser ?? launched, { force: !browser });
  await closeBrowser(policyBrowser ?? policyLaunched, { force: !policyBrowser });
  await closeServer(server);
  if (udp) await new Promise((r) => udp.close(r));
  if (tcp) await new Promise((r) => tcp.close(r));
});

// L2: a skipped run must not look green. Fails when the browser is missing unless VS_ALLOW_E2E_SKIP=1 (then skips).
test("skip guard: Playwright + Chromium must be available (a SKIP is not a pass)", (t) => {
  if (unavailable && process.env.VS_ALLOW_E2E_SKIP !== "1") assert.fail(`browser e2e unavailable: ${unavailable} (set VS_ALLOW_E2E_SKIP=1 to allow skipping)`);
  if (unavailable) t.skip(unavailable);
});

async function openParent(b = browser) {
  const ctx = await withStepTimeout("newContext", () => b.newContext(), 15_000);
  ctx.setDefaultTimeout(20_000);
  const page = await withStepTimeout("newPage", () => ctx.newPage(), 15_000);
  await page.goto(`${base}/parent`, { waitUntil: "load" });
  return { ctx, page };
}

/** Mounts the markup the real MockFrame component renders (React's attribute names and values) and counts its loads. */
async function mount(page, html, id = "mock") {
  const markup = renderMockFrame(html);
  assert.match(markup, /^<iframe /, "MockFrame rendered an iframe, not the refusal notice");
  const attrs = await page.evaluate(({ markup, id }) => {
    const tpl = document.createElement("template");
    tpl.innerHTML = markup; // inert until appended, so the load listener is attached before the frame loads
    const f = tpl.content.firstElementChild;
    f.id = id;
    window.__loads = window.__loads || {};
    window.__loads[id] = 0;
    f.addEventListener("load", () => { window.__loads[id]++; });
    document.getElementById("host").appendChild(f);
    return Object.fromEntries([...f.attributes].map((a) => [a.name, a.value]));
  }, { markup, id });
  // React must actually write every security attribute (csp is not in @types/react; a dropped prop would be silent).
  const p = getMockFrameProps(html, "Mock", { scripts: true }).props;
  assert.equal(attrs.sandbox, "allow-scripts");
  assert.equal(attrs.csp, MOCK_CSP);
  assert.equal(attrs.referrerpolicy, "no-referrer");
  assert.equal(attrs.allow, p.allow);
  assert.equal(attrs.srcdoc, p.srcDoc.replace(/\0/g, "\uFFFD"), "srcdoc as written (the HTML parser maps NUL to U+FFFD)");
  assert.ok(!("mockdoc" in attrs) && !("src" in attrs), `no stray attributes: ${Object.keys(attrs)}`);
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
    const r = getMockFrameProps(`<script>location.href=${JSON.stringify(base + "/bare-selfnav")}</script>`, "Mock", { scripts: true });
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

// M2 WebRTC: ICE/STUN traffic is outside default-src/connect-src. The fake STUN server is a local UDP socket; Chromium
// sends binding requests to it from a plain frame (measured 4 packets), so 0 packets below means WebRTC was stopped.
const stunIce = () => ({ urls: `stun:127.0.0.1:${udpPort}` });
const turnUdpIce = () => ({ urls: `turn:127.0.0.1:${udpPort}?transport=udp`, username: "u", credential: "c" });
const turnTcpIce = () => ({ urls: `turn:127.0.0.1:${tcpPort}?transport=tcp`, username: "u", credential: "c" });
const rtcProbe = (getCtor, ice = stunIce()) => `<script>
(async () => {
  const r = { k: "rtc" };
  try {
    const Ctor = ${getCtor};
    const pc = new Ctor({ iceServers: [${JSON.stringify(ice)}] });
    r.ctor = "ok";
    r.candidates = [];
    pc.onicecandidate = (e) => { if (e.candidate) r.candidates.push(e.candidate.candidate.slice(0, 60)); };
    pc.createDataChannel("x");
    await pc.setLocalDescription(await pc.createOffer());
    await new Promise((z) => setTimeout(z, 2500));
    r.state = pc.iceGatheringState;
    pc.close();
  } catch (e) { r.err = String(e && e.message || e); }
  top.postMessage(r, "*");
})();
</script>`;

async function runRtc(page, html, id) {
  udpPackets.length = 0;
  tcpConns.length = 0;
  hits.length = 0;
  const consoleMsgs = [];
  page.on("console", (m) => consoleMsgs.push(m.text()));
  await mount(page, html, id);
  await waitMsg(page, () => window.__msgs.some((m) => m && m.k === "rtc"));
  await page.waitForTimeout(1_000); // late STUN retransmits
  const r = await page.evaluate(() => window.__msgs.find((m) => m && m.k === "rtc"));
  return { r, packets: udpPackets.length, tcp: tcpConns.length, consoleMsgs };
}

test("WebRTC: a mock calling RTCPeerConnection gets no constructor and sends no STUN packet", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { ctx, page } = await openParent();
  try {
    for (const getCtor of ["RTCPeerConnection", "webkitRTCPeerConnection", "window.RTCPeerConnection"]) {
      await page.evaluate(() => { window.__msgs.length = 0; });
      const { r, packets } = await runRtc(page, `<p>rtc</p>${rtcProbe(getCtor)}`, `rtc-${getCtor.replace(/\W/g, "")}`);
      console.log(`# rtc ${getCtor}:`, JSON.stringify(r), "udp packets:", packets, "http hits:", JSON.stringify(hits));
      assert.ok(r.err, `${getCtor}: constructing must fail, got ${JSON.stringify(r)}`);
      assert.equal(r.ctor, undefined);
      assert.equal(packets, 0, `${getCtor}: no UDP packet may reach the STUN server`);
      assert.deepEqual(hits, []);
    }
    // Redefining is refused too (non-configurable), so a mock cannot "restore" it in its own realm.
    await page.evaluate(() => { window.__msgs.length = 0; });
    await mount(page, `<script>let r;try{Object.defineProperty(window,"RTCPeerConnection",{value:1});r="redefined"}catch(e){r=e.name}top.postMessage({k:"redef",r},"*")</script>`, "redef");
    await waitMsg(page, () => window.__msgs.some((m) => m && m.k === "redef"));
    assert.equal(await page.evaluate(() => window.__msgs.find((m) => m.k === "redef").r), "TypeError");
  } finally {
    await ctx.close().catch(() => {});
  }
});

// A deliberately hostile mock creates a srcdoc child frame: it inherits the CSP and sandbox but gets a fresh realm without
// the prologue's speed bump, so its own script has RTCPeerConnection. (Measured on Chromium 159: the about:blank
// contentWindow route, data:/blob: children, workers and redefinition are all blocked; this one is not.)
const bypassMock = (ice) => {
  const child = `<body>${rtcProbe("RTCPeerConnection", ice)}</body>`;
  return `<body><script>const f=document.createElement("iframe");f.srcdoc=${JSON.stringify(child).replace(/<\//g, "<\\/")};document.body.appendChild(f)</script></body>`;
};

// Same probe, run in the parent page itself (no mock, no CSP, no sandbox): shows the switch is browser-wide.
async function plainRtc(page, ice) {
  udpPackets.length = 0;
  tcpConns.length = 0;
  const r = await page.evaluate(async (ice) => {
    const r = { candidates: [] };
    try {
      const pc = new RTCPeerConnection({ iceServers: [ice] });
      r.ctor = "ok";
      pc.onicecandidate = (e) => { if (e.candidate) r.candidates.push(e.candidate.candidate.slice(0, 60)); };
      pc.createDataChannel("x");
      await pc.setLocalDescription(await pc.createOffer());
      await new Promise((z) => setTimeout(z, 2500));
      r.state = pc.iceGatheringState;
      pc.close();
    } catch (e) { r.err = String(e && e.message || e); }
    return r;
  }, ice);
  await page.waitForTimeout(1_000);
  return { r, packets: udpPackets.length, tcp: tcpConns.length };
}

// UDP packets the control run delivered to the shared fake STUN socket (udpPackets). The protected test refuses to run
// on an unvalidated capture: zero packets there only means something once this same capture has seen the leak.
let controlPackets = 0;

test("WebRTC control (no desktop args): srcdoc child-frame bypass leaks STUN past CSP webrtc 'block'", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { ctx, page } = await openParent();
  try {
    const { r, packets, consoleMsgs } = await runRtc(page, bypassMock(stunIce()), "rtc-bypass-control");
    const unrecognized = consoleMsgs.some((m) => /Unrecognized Content-Security-Policy directive 'webrtc'/.test(m));
    const version = browser.version();
    console.log("# rtc bypass control:", JSON.stringify(r), "udp packets:", packets, "chromium:", version, "webrtc directive unrecognized:", unrecognized);
    assert.deepEqual(hits, [], "no HTTP request either way");
    // POSITIVE control, no escape hatch: without the desktop args the same bypass must deliver STUN packets to the same
    // UDP capture the protected runs read. A host candidate alone is not enough: it proves gathering ran, not that the
    // capture works, and a broken capture would make the protected zero-packet result vacuous. If this environment cannot
    // produce UDP (or a future browser enforces CSP webrtc 'block'), this FAILS on purpose: rebuild the control rather
    // than passing on silence.
    assert.equal(r.err, undefined, `control probe errored: ${JSON.stringify(r)}`);
    assert.equal(r.ctor, "ok");
    assert.ok(packets > 0, `control must deliver STUN packets to the capture (got ${packets} UDP packets, ${JSON.stringify(r)})`);
    assert.ok((r.candidates?.length ?? 0) > 0, `control must gather at least one candidate, got ${JSON.stringify(r)}`);
    controlPackets = packets;
  } finally {
    await ctx.close().catch(() => {});
  }
});

test("WebRTC desktop policy (tauri.conf.json args): bypass mock and plain page gather no candidate and send no UDP", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  assert.ok(DESKTOP_ARGS.includes(DESKTOP_WEBRTC_ARG));
  assert.ok(controlPackets > 0, "the WebRTC control must first show this UDP capture receiving the leak (run the whole file)");
  const { ctx, page } = await openParent(policyBrowser);
  try {
    for (const [name, ice] of [["stun", stunIce()], ["turn-udp", turnUdpIce()]]) {
      await page.evaluate(() => { window.__msgs.length = 0; });
      const { r, packets } = await runRtc(page, bypassMock(ice), `rtc-policy-${name}`);
      console.log(`# rtc bypass + desktop args (${name}):`, JSON.stringify(r), "udp packets:", packets);
      // The child realm still constructs a peer connection: the browser policy, not the JS speed bump, stops it.
      assert.equal(r.ctor, "ok", `${name}: probe must actually reach RTCPeerConnection, got ${JSON.stringify(r)}`);
      // The whole offer/gather path must run clean: an error after construction (offer, setLocalDescription) would
      // also yield zero candidates and zero packets without proving the policy.
      assert.equal(r.err, undefined, `${name}: probe errored after construction: ${JSON.stringify(r)}`);
      assert.equal(r.state, "complete", `${name}: ICE gathering must finish (with nothing to gather), got ${JSON.stringify(r)}`);
      assert.deepEqual(r.candidates, [], `${name}: no host/srflx/relay candidate may be gathered`);
      assert.equal(packets, 0, `${name}: no UDP packet may reach the fake STUN/TURN server`);
      assert.deepEqual(hits, []);
    }
    for (const [name, ice] of [["stun", stunIce()], ["turn-udp", turnUdpIce()]]) {
      const { r, packets } = await plainRtc(page, ice);
      console.log(`# rtc plain page + desktop args (${name}):`, JSON.stringify(r), "udp packets:", packets);
      assert.equal(r.ctor, "ok");
      assert.equal(r.err, undefined, `${name}: plain probe errored: ${JSON.stringify(r)}`);
      assert.equal(r.state, "complete", `${name}: plain page ICE gathering must finish, got ${JSON.stringify(r)}`);
      assert.deepEqual(r.candidates, [], `${name}: plain page gathers no candidate either`);
      assert.equal(packets, 0);
    }
  } finally {
    await ctx.close().catch(() => {});
  }
});

// disable_non_proxied_udp only removes UDP. TURN over TCP/TLS goes through Chromium's proxy resolution and, with no
// proxy configured, connects DIRECTLY to whatever host:port the ICE server names. No Chromium 159 switch or field trial
// turns that off (CSP webrtc 'block' would, once enforced). Measured, not hidden: a todo, never a pass.
test("WebRTC KNOWN GAP under the desktop policy: TURN over TCP still opens a direct TCP connection", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { ctx, page } = await openParent(policyBrowser);
  try {
    const { r, packets, tcp } = await runRtc(page, bypassMock(turnTcpIce()), "rtc-policy-turn-tcp");
    console.log("# rtc bypass + desktop args (turn-tcp):", JSON.stringify(r), "udp packets:", packets, "tcp connections:", tcp);
    assert.equal(packets, 0, "still no UDP");
    assert.deepEqual(hits, []);
    if (tcp === 0) return; // closed (browser enforces CSP webrtc, or Chromium dropped direct TURN/TCP)
    t.todo(`KNOWN GAP (not a pass; recorded residual accepted by Dra2): ${policyBrowser.version()} with ${DESKTOP_WEBRTC_ARG} still made ${tcp} direct TCP connection(s) to a TURN-over-TCP server named by the mock.`);
  } finally {
    await ctx.close().catch(() => {});
  }
});

test("scripts-off default: page renders with inline styles and its script does not run", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { ctx, page } = await openParent();
  try {
    const html = [
      "<!doctype html>",
      "<html><head><style>body{background:rgb(18, 34, 56);color:rgb(240, 240, 240)}</style></head>",
      '<body><h1 id="headline">Visible without scripts</h1>',
      '<script>document.getElementById("headline").textContent="SCRIPT_RAN";parent.postMessage("script-ran","*");top.postMessage("script-ran","*");</script>',
      "</body></html>",
    ].join("");
    // Omit scripts prop to prove MockFrame defaults to scripts=false (fail closed).
    const markup = renderToStaticMarkup(React.createElement(MockFrame, { html, title: "Inert preview" }));
    assert.match(markup, /data-scripts="off"/);
    assert.match(markup, /sandbox=""/);
    assert.doesNotMatch(markup, /allow-scripts/);

    const attrs = await page.evaluate(({ markup }) => {
      const tpl = document.createElement("template");
      tpl.innerHTML = markup;
      const f = tpl.content.firstElementChild;
      f.id = "inert-mock";
      f.style.width = "600px";
      f.style.height = "400px";
      document.getElementById("host").appendChild(f);
      return Object.fromEntries([...f.attributes].map((a) => [a.name, a.value]));
    }, { markup });
    assert.equal(attrs.sandbox, "");
    assert.equal(attrs["data-scripts"], "off");

    // Inspect the nested frame inside the shell iframe using Playwright's frameLocator (which can inspect sandboxed frames).
    const inner = page.frameLocator("#inert-mock").frameLocator("iframe");
    const headline = inner.locator("#headline");
    await headline.waitFor({ state: "visible", timeout: 10_000 });
    assert.equal(await headline.textContent(), "Visible without scripts");
    const bg = await inner.locator("body").evaluate((el) => getComputedStyle(el).backgroundColor);
    assert.equal(bg, "rgb(18, 34, 56)", "inline styles render with scripts off");

    await page.waitForTimeout(300);
    assert.equal(await headline.textContent(), "Visible without scripts", "script must not mutate DOM");
    const msgs = await page.evaluate(() => window.__msgs);
    assert.deepEqual(msgs, [], "script must not send postMessage");
  } finally {
    await ctx.close().catch(() => {});
  }
});

test("scripts-off default: 600x400 frame holding a 3000px mock scrolls with the mouse wheel", T, async (t) => {
  if (unavailable) return t.skip(unavailable);
  const { ctx, page } = await openParent();
  try {
    const html = [
      "<!doctype html>",
      "<html><head><style>html,body{margin:0;padding:0}#tall{height:3000px;background:linear-gradient(#123,#abc)}</style></head>",
      '<body><div id="tall">top</div></body></html>',
    ].join("");
    const markup = renderToStaticMarkup(React.createElement(MockFrame, { html, title: "Tall inert preview" }));
    assert.match(markup, /data-scripts="off"/);
    assert.match(markup, /sandbox=""/);
    assert.doesNotMatch(markup, /allow-scripts/);

    const attrs = await page.evaluate(({ markup }) => {
      const tpl = document.createElement("template");
      tpl.innerHTML = markup;
      const f = tpl.content.firstElementChild;
      f.id = "tall-inert-mock";
      f.style.width = "600px";
      f.style.height = "400px";
      f.style.display = "block";
      f.style.border = "0";
      document.getElementById("host").appendChild(f);
      return Object.fromEntries([...f.attributes].map((a) => [a.name, a.value]));
    }, { markup });
    assert.equal(attrs.sandbox, "");
    assert.equal(attrs.tabindex, "-1");
    assert.equal("inert" in attrs, false, "outer iframe must not be inert");

    const innerFrame = page.frameLocator("#tall-inert-mock").locator("iframe");
    const innerAttrs = await innerFrame.evaluate((el) => Object.fromEntries([...el.attributes].map((a) => [a.name, a.value])));
    assert.equal(innerAttrs.sandbox, "");
    assert.equal(innerAttrs.tabindex, "-1");
    assert.equal("inert" in innerAttrs, false, "inner iframe must not be inert");

    const innerDoc = page.frameLocator("#tall-inert-mock").frameLocator("iframe");
    await innerDoc.locator("#tall").waitFor({ state: "visible", timeout: 10_000 });
    const before = await innerDoc.locator("html").evaluate(() => window.scrollY);
    assert.equal(before, 0);

    const box = await page.locator("#tall-inert-mock").boundingBox();
    assert.ok(box && box.width === 600 && box.height === 400);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.wheel(0, 600);
    await page.waitForTimeout(250);
    const after = await innerDoc.locator("html").evaluate(() => window.scrollY);
    assert.ok(after > 0, `expected wheel to scroll scripts-off mock, got scrollY=${after}`);
  } finally {
    await ctx.close().catch(() => {});
  }
});
