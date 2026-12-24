// L1 tests: real-screen ui-pack store, routes, security guards, UI picker/empty state, and reload-surviving link.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import path, { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

const testTmpBase = path.join(homedir(), ".cache", "vs-test-tmp", "wire-l1");
mkdirSync(testTmpBase, { recursive: true });
const home = mkdtempSync(join(testTmpBase, "home-"));
process.env.VIBESQUAD_HOME = home;
process.env.VIBESQUAD_TEAMS_FILE = join(home, "teams.json");
for (const key of ["VS_AGENT_ID", "VS_AGENT_TOKEN", "PASEO_AGENT_ID", "VS_TEAM", "VS_LANE", "VS_ROLE", "VIBESQUAD_IGNORE_HOME_TEAMS", "VIBESQUAD_SCRATCH_DIR"]) {
  delete process.env[key];
}
writeFileSync(join(home, "teams.json"), JSON.stringify({ teams: [{ id: "game", name: "Game", paths: [], lanes: [] }] }));

const { createVibesquadMiddleware, isGatedRead } = await import("../server/vibesquad-api.mjs");
const { getLocalToken } = await import("../server/auth.mjs");
const { MAX_MOCK_BYTES } = await import("../server/mock-artifacts.mjs");
const { MAX_MANIFEST_BYTES, MAX_PNG_BYTES, MAX_PNG_DIMENSION, MAX_VIEWPORT_DIMENSION, uiPackDir } = await import("../server/ui-pack.mjs");

const owner = { "x-vibesquad-token": getLocalToken() };
const agent = { "x-vs-agent-id": "lead1", "x-vs-agent-token": "token-lead1" };
const verifyAgent = async ({ id, token }) => (token === "token-" + id ? { id, team: "game", role: "lead" } : null);
const api = createVibesquadMiddleware(home, { verifyAgent });
const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
server.listen(0, "127.0.0.1");
await once(server, "listening");
const base = "http://127.0.0.1:" + server.address().port + "/__vibesquad/mock-artifacts";

const TINY_PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082", "hex");

async function reqJson(headers, route, body) {
  const r = await fetch(base + route, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, data: await r.json() };
}

function writePack(project, screens, files = {}) {
  const dir = uiPackDir(project, { homeDir: home });
  mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ version: 1, project, screens }));
  return dir;
}

function cleanPack(project) {
  const dir = uiPackDir(project, { homeDir: home });
  rmSync(dir, { recursive: true, force: true });
}

test("missing manifest returns empty list and 404 on pick/png", async () => {
  cleanPack("game");
  const l = await reqJson(owner, "/screens?project=game");
  assert.equal(l.status, 200);
  assert.deepEqual(l.data.screens, []);
  const p = await reqJson(owner, "/from-screen", { project: "game", screenId: "home-dark" });
  assert.equal(p.status, 404);
  const img = await fetch(`${base}/screens/home-dark/png?project=game`, { headers: owner });
  assert.equal(img.status, 404);
});

test("listing, png serving, and picking create v1 with createdBy snapshot (client cannot override)", async () => {
  cleanPack("game");
  writePack("game", [
    {
      id: "home-dark",
      screenId: "home",
      name: "Home",
      theme: "dark",
      capturedAt: "2026-12-23T01:00:00.000Z",
      htmlFile: "home-dark.html",
      pngFile: "home-dark.png",
    },
  ], {
    "home-dark.html": "<!doctype html><html><body><h1>Home Screen</h1><script>evil()</script></body></html>",
    "home-dark.png": TINY_PNG,
  });

  const l = await reqJson(owner, "/screens?project=game");
  assert.equal(l.status, 200);
  assert.equal(l.data.screens.length, 1);
  assert.equal(l.data.screens[0].name, "Home");
  assert.equal(l.data.screens[0].theme, "dark");
  assert.match(l.data.screens[0].pngUrl, /\/screens\/home-dark\/png\?project=game/);

  const img = await fetch(`http://127.0.0.1:${server.address().port}${l.data.screens[0].pngUrl}`, { headers: owner });
  assert.equal(img.status, 200);
  assert.equal(img.headers.get("content-type"), "image/png");
  assert.equal(img.headers.get("x-content-type-options"), "nosniff");
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), TINY_PNG);

  // Client attempts to spoof createdBy: "owner" — server must force "snapshot".
  const picked = await reqJson(owner, "/from-screen", { project: "game", screenId: "home-dark", createdBy: "owner" });
  assert.equal(picked.status, 201, JSON.stringify(picked.data));
  assert.equal(picked.data.version, 1);
  assert.equal(picked.data.createdBy, "snapshot");
  assert.equal(picked.data.title, "Home");

  const got = await reqJson(owner, `/${picked.data.artifactId}?project=game&version=1`);
  assert.equal(got.status, 200);
  assert.equal(got.data.createdBy, "snapshot");
  assert.match(got.data.html, /Home Screen/);
});

test("auth: non-owner and unauthenticated callers are refused on screen routes", async () => {
  assert.equal(isGatedRead("/__vibesquad/mock-artifacts/screens", "/__vibesquad/mock-artifacts/screens?project=game"), true);
  assert.equal((await reqJson(agent, "/screens?project=game")).status, 403);
  assert.equal((await reqJson(agent, "/from-screen", { project: "game", screenId: "home-dark" })).status, 403);
  assert.equal((await reqJson({}, "/screens?project=game")).status, 403);
});

test("png route refuses non-.png extensions and non-PNG magic bytes", async () => {
  cleanPack("game");
  writePack("game", [
    {
      id: "svg-spoof",
      screenId: "home",
      name: "Home",
      theme: "dark",
      capturedAt: "2026-12-23T01:00:00.000Z",
      htmlFile: "home-dark.html",
      pngFile: "home-dark.svg",
    },
    {
      id: "bad-magic",
      screenId: "home",
      name: "Home",
      theme: "dark",
      capturedAt: "2026-12-23T01:00:00.000Z",
      htmlFile: "home-dark.html",
      pngFile: "fake.png",
    },
  ], {
    "home-dark.html": "<!doctype html><html><body>Hi</body></html>",
    "home-dark.svg": "<svg xmlns='http://www.w3.org/2000/svg'/>",
    "fake.png": "not-a-png",
  });
  const r1 = await fetch(`${base}/screens/svg-spoof/png?project=game`, { headers: owner });
  assert.equal(r1.status, 400);
  const r2 = await fetch(`${base}/screens/bad-magic/png?project=game`, { headers: owner });
  assert.equal(r2.status, 400);
});

test("L1: png route validates IHDR dimensions and manifest enforces viewport upper limit", async () => {
  const makePngHeader = (w, h, len = 13, type = "IHDR") => {
    const buf = Buffer.alloc(24);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
    buf.writeUInt32BE(len, 8);
    buf.write(type, 12, "ascii");
    buf.writeUInt32BE(w, 16);
    buf.writeUInt32BE(h, 20);
    return buf;
  };
  cleanPack("game");
  writePack("game", [
    { id: "trunc", screenId: "home", name: "Trunc", theme: "dark", capturedAt: "2026-12-23T01:00:00.000Z", htmlFile: "h.html", pngFile: "trunc.png" },
    { id: "bad-ihdr", screenId: "home", name: "BadIhdr", theme: "dark", capturedAt: "2026-12-23T01:00:00.000Z", htmlFile: "h.html", pngFile: "bad-ihdr.png" },
    { id: "zero-w", screenId: "home", name: "ZeroW", theme: "dark", capturedAt: "2026-12-23T01:00:00.000Z", htmlFile: "h.html", pngFile: "zero-w.png" },
    { id: "zero-h", screenId: "home", name: "ZeroH", theme: "dark", capturedAt: "2026-12-23T01:00:00.000Z", htmlFile: "h.html", pngFile: "zero-h.png" },
    { id: "huge-w", screenId: "home", name: "HugeW", theme: "dark", capturedAt: "2026-12-23T01:00:00.000Z", htmlFile: "h.html", pngFile: "huge-w.png" },
    { id: "huge-h", screenId: "home", name: "HugeH", theme: "dark", capturedAt: "2026-12-23T01:00:00.000Z", htmlFile: "h.html", pngFile: "huge-h.png" },
    { id: "ok-edge", screenId: "home", name: "OkEdge", theme: "dark", capturedAt: "2026-12-23T01:00:00.000Z", htmlFile: "h.html", pngFile: "ok-edge.png", viewport: { width: MAX_VIEWPORT_DIMENSION, height: MAX_VIEWPORT_DIMENSION } },
  ], {
    "h.html": "<!doctype html><html><body>Hi</body></html>",
    "trunc.png": Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]),
    "bad-ihdr.png": makePngHeader(10, 10, 13, "NOPE"),
    "zero-w.png": makePngHeader(0, 10),
    "zero-h.png": makePngHeader(10, 0),
    "huge-w.png": makePngHeader(MAX_PNG_DIMENSION + 1, 10),
    "huge-h.png": makePngHeader(10, MAX_PNG_DIMENSION + 1),
    "ok-edge.png": makePngHeader(MAX_PNG_DIMENSION, MAX_PNG_DIMENSION),
  });
  for (const id of ["trunc", "bad-ihdr", "zero-w", "zero-h", "huge-w", "huge-h"]) {
    const r = await fetch(`${base}/screens/${id}/png?project=game`, { headers: owner });
    assert.equal(r.status, 400, `${id} should be rejected`);
  }
  const ok = await fetch(`${base}/screens/ok-edge/png?project=game`, { headers: owner });
  assert.equal(ok.status, 200, "edge PNG dimension at cap should pass");

  // Manifest viewport above upper limit is refused with 422.
  for (const badVp of [
    { width: MAX_VIEWPORT_DIMENSION + 1, height: 900 },
    { width: 1440, height: MAX_VIEWPORT_DIMENSION + 1 },
    { width: 1e9, height: 900 },
  ]) {
    writePack("game", [
      { id: "vp-bad", screenId: "home", name: "VpBad", theme: "dark", capturedAt: "2026-12-23T01:00:00.000Z", htmlFile: "h.html", pngFile: "ok-edge.png", viewport: badVp },
    ], { "h.html": "<!doctype html><html><body>Hi</body></html>", "ok-edge.png": TINY_PNG });
    assert.equal((await reqJson(owner, "/screens?project=game")).status, 422, `viewport ${JSON.stringify(badVp)} should be rejected`);
  }
});

test("bad manifest is refused with 422 INVALID_MANIFEST", async () => {
  cleanPack("game");
  const dir = uiPackDir("game", { homeDir: home });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.json"), "{not json");
  assert.equal((await reqJson(owner, "/screens?project=game")).status, 422);

  writeFileSync(join(dir, "manifest.json"), JSON.stringify({ screens: [{ id: "bad", name: "X", theme: "neon" }] }));
  assert.equal((await reqJson(owner, "/screens?project=game")).status, 422);
});

test("traversal and symlink escapes are refused", async () => {
  cleanPack("game");
  const outsideHtml = join(testTmpBase, "secret.html");
  writeFileSync(outsideHtml, "<!doctype html><html><body>SECRET</body></html>");
  const outsidePng = join(testTmpBase, "secret.png");
  writeFileSync(outsidePng, TINY_PNG);

  // 1. Path traversal in manifest entry
  writePack("game", [
    { id: "trav", screenId: "trav", name: "Trav", theme: "dark", capturedAt: "2026-12-23T01:00:00.000Z", htmlFile: "../secret.html", pngFile: "../secret.png" },
  ]);
  assert.equal((await reqJson(owner, "/from-screen", { project: "game", screenId: "trav" })).status, 400);
  assert.equal((await fetch(`${base}/screens/trav/png?project=game`, { headers: owner })).status, 400);

  // 2. Symlink escape in htmlFile and pngFile
  const dir = writePack("game", [
    { id: "sym", screenId: "sym", name: "Sym", theme: "light", capturedAt: "2026-12-23T01:00:00.000Z", htmlFile: "sym.html", pngFile: "sym.png" },
  ]);
  symlinkSync(outsideHtml, join(dir, "sym.html"));
  symlinkSync(outsidePng, join(dir, "sym.png"));
  assert.equal((await reqJson(owner, "/from-screen", { project: "game", screenId: "sym" })).status, 400);
  assert.equal((await fetch(`${base}/screens/sym/png?project=game`, { headers: owner })).status, 400);

  // 3. Symlinked manifest.json
  cleanPack("game");
  const d2 = uiPackDir("game", { homeDir: home });
  mkdirSync(d2, { recursive: true });
  const outsideManifest = join(testTmpBase, "outside-manifest.json");
  writeFileSync(outsideManifest, JSON.stringify({ screens: [] }));
  symlinkSync(outsideManifest, join(d2, "manifest.json"));
  assert.equal((await reqJson(owner, "/screens?project=game")).status, 400);
});

test("too-large html, png, and manifest files are refused with 413", async () => {
  cleanPack("game");
  const bigHtml = "<!doctype html><html><body>" + "a".repeat(MAX_MOCK_BYTES + 100) + "</body></html>";
  const bigPng = Buffer.alloc(MAX_PNG_BYTES + 16, 0);
  writePack("game", [
    { id: "big", screenId: "big", name: "Big", theme: "dark", capturedAt: "2026-12-23T01:00:00.000Z", htmlFile: "big.html", pngFile: "big.png" },
  ], {
    "big.html": bigHtml,
    "big.png": bigPng,
  });
  assert.equal((await reqJson(owner, "/from-screen", { project: "game", screenId: "big" })).status, 413);
  assert.equal((await fetch(`${base}/screens/big/png?project=game`, { headers: owner })).status, 413);

  cleanPack("game");
  const d2 = uiPackDir("game", { homeDir: home });
  mkdirSync(d2, { recursive: true });
  writeFileSync(join(d2, "manifest.json"), " ".repeat(MAX_MANIFEST_BYTES + 10));
  assert.equal((await reqJson(owner, "/screens?project=game")).status, 413);
});

test("UI: MockArtifactPane renders empty state, picker cards, snapshot inert banner; WireframeBody links onArtifactId across reload", async (t) => {
  const compileDir = mkdtempSync(join(testTmpBase, "ui-compile-"));
  t.after(() => rmSync(compileDir, { recursive: true, force: true }));

  const src = (n) => fileURLToPath(new URL(`../src/${n}`, import.meta.url));
  const reactUrl = JSON.stringify(import.meta.resolve("react"));
  const MODS = [
    ["wireframeGrid", "../server/wireframe-grid.ts", "ts"],
    ["wireframeSamples", "wireframeSamples.ts", "ts"],
    ["wireframeStationLogic", "wireframeStationLogic.ts", "ts"],
    ["wireframeApi", "wireframeApi.ts", "ts"],
    ["wireframeDiff", "wireframeDiff.ts", "ts"],
    ["WireframeCanvas", "WireframeCanvas.tsx", "tsx"],
    ["WireframeStation", "WireframeStation.tsx", "tsx"],
    ["mockStationLogic", "mockStationLogic.ts", "ts"],
    ["mockArtifactView", "mockArtifactView.ts", "ts"],
    ["mockApi", "mockApi.ts", "ts"],
    ["mockPin", "mockPin.ts", "ts"],
    ["mockFrameDoc", "mockFrameDoc.ts", "ts"],
    ["MockFrame", "MockFrame.tsx", "tsx"],
    ["oneChatPrefill", "oneChatPrefill.ts", "ts"],
    ["mockRiffChip", "mockRiffChip.ts", "ts"],
    ["MockArtifactPane", "MockArtifactPane.tsx", "tsx"],
    ["WireframeLoopPane", "WireframeLoopPane.tsx", "tsx"],
    ["MockStation", "MockStation.tsx", "tsx"],
    ["wireframeRoute", "stations/wireframeRoute.ts", "ts"],
    ["wireframeMockTab", "stations/wireframeMockTab.ts", "ts"],
    ["WireframeBody", "stations/WireframeBody.tsx", "tsx"],
  ];

  for (const [name, rel, lang] of MODS) {
    const full = rel.startsWith("..") ? fileURLToPath(new URL(rel, import.meta.url)) : src(rel);
    let code = transformSync(rel, readFileSync(full, "utf8"), { lang, jsx: { runtime: "classic" } }).code;
    code = `import React from ${reactUrl};\n`
      + code.replace(/import "\.\/wireframeStation\.css";\n?/, "").replace(/from "react"/g, `from ${reactUrl}`);
    for (const [dep] of MODS) {
      code = code.replace(new RegExp(`from "(?:\\.\\.?/)+(?:stations/)?${dep}(?:\\.ts)?"`, "g"), `from "./${dep}.mjs"`);
    }
    code = code
      .replace(/from "\.\.\/ShellV2StationFrame"/g, 'from "data:text/javascript,export const useStationMockFrame=()=>false;export const useStationFrameTitle=()=>{};export const StationSubbar=()=>null"')
      .replace(/from "\.\.\/panes"/g, 'from "data:text/javascript,export const openAgent=()=>{}"')
      .replace(/from "\.\/drafts"/g, 'from "data:text/javascript,export const getDraft=()=>String()"')
      .replace(/from "\.\/prefillOverlordChat"/g, 'from "data:text/javascript,export const focusOneChat=()=>{};export const prefillOverlordChat=()=>{}"')
      .replace(/from "\.\/openOneChat"/g, 'from "data:text/javascript,export const openOneChat=async()=>null"');
    // Taking a picture needs a real browser (test/wireframe-mock-browser.test.mjs); server rendering never does it.
    code = code.replace(/from "\.\/wireframeLiveCapture"/g, `from "data:text/javascript,${encodeURIComponent('export const APP_PROJECT="vibesquad";export const liveScreens=()=>[];export const captureLiveScreen=async()=>{};')}"`);
    writeFileSync(join(compileDir, `${name}.mjs`), code);
  }

  const Pane = (await import(pathToFileURL(join(compileDir, "MockArtifactPane.mjs")).href)).default;
  const noop = () => {};

  // Empty state: plain words + capture instructions beside Paste a design
  const emptyHtml = renderToStaticMarkup(React.createElement(Pane, {
    versions: [], selectedVersion: null, screens: [], onCreate: noop, onRiff: noop, onPin: noop, onSelect: noop,
  }));
  assert.match(emptyHtml, /Start from a real screen/);
  assert.match(emptyHtml, /No screens are captured yet/);
  assert.match(emptyHtml, /capture-ui-pack\.mjs/);
  assert.match(emptyHtml, /Paste a design/);
  assert.match(emptyHtml, /data-testid="mock-spec-input"/);

  // Picker with screens
  const pickerHtml = renderToStaticMarkup(React.createElement(Pane, {
    versions: [], selectedVersion: null,
    screens: [{ id: "home-dark", screenId: "home", name: "Home", theme: "dark", capturedAt: "2026-12-23T01:00:00.000Z", pngUrl: "/p.png" }],
    onCreate: noop, onRiff: noop, onPin: noop, onSelect: noop, onPickScreen: noop,
  }));
  assert.match(pickerHtml, /data-testid="mock-screen-home-dark"/);
  assert.match(pickerHtml, /<img[^>]*src="\/p\.png"/);
  assert.match(pickerHtml, /Home/);
  assert.match(pickerHtml, /Dark/);

  // Snapshot version keeps scripts off until Run scripts
  const snapHtml = renderToStaticMarkup(React.createElement(Pane, {
    versions: [{ version: 1, createdBy: "snapshot", html: "<p>snap</p><script>x()</script>" }],
    selectedVersion: 1, scriptsAllowed: false, onRunScripts: noop,
    onCreate: noop, onRiff: noop, onPin: noop, onSelect: noop,
  }));
  assert.match(snapHtml, /Screen capture \(v1\) — scripts paused\./);
  assert.match(snapHtml, /data-scripts="off"/);
  assert.match(snapHtml, /data-testid="mock-run-scripts"/);

  // WireframeBody -> MockStation onArtifactId link survives reload (via localStorage)
  const storeMap = new Map();
  const store = { getItem: (k) => (storeMap.has(k) ? storeMap.get(k) : null), setItem: (k, v) => storeMap.set(k, String(v)) };
  const desc = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: store });
  t.after(() => {
    if (desc) Object.defineProperty(globalThis, "localStorage", desc);
    else delete globalThis.localStorage;
  });

  // Verify WireframeBody passes onArtifactId to MockStation and linking persists across fresh render
  const bodySource = readFileSync(src("stations/WireframeBody.tsx"), "utf8");
  assert.match(bodySource, /onArtifactId=\{handleArtifactId\}/);
  const L = await import(pathToFileURL(join(compileDir, "wireframeStationLogic.mjs")).href);
  const Body = (await import(pathToFileURL(join(compileDir, "WireframeBody.mjs")).href)).default;
  L.linkScreenMock("p1", "decide", "mock_snap_123");
  const reloaded = renderToStaticMarkup(React.createElement(Body, { project: "p1", screenId: "decide" }));
  assert.match(reloaded, /data-screen="decide"/);
  assert.match(reloaded, /data-artifact="mock_snap_123"/);
  assert.match(reloaded, /data-view="mock"/);
});

after(async () => {
  await new Promise((d) => server.close(d));
  rmSync(home, { recursive: true, force: true });
});
