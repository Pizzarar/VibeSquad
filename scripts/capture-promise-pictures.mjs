// Retakes all 15 Timeline promise part pictures into public/ui/promise/<part>.webp (1600x900, 16:9, dark final-mock skin).
// Uses 100% synthetic sample fixtures adapted from existing browser tests; never touches the live server on 4180.
// Note: runs ensureDist(), which rebuilds dist/ if missing, stale, or UI_OVERLAP_REBUILD is set.
// Run: node scripts/capture-promise-pictures.mjs [--only=part1,part2]
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PNG } from "pngjs";
import { buildGraph } from "../server/blueprint/schema.mjs";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { PROVIDERS } from "../server/provider-registry.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(REPO_ROOT, "public", "ui", "promise");
const DIST_DIR = path.join(REPO_ROOT, "dist");
const DIST_FONTS_DIR = path.join(DIST_DIR, "fonts");
const ENV_MODULE = path.join(REPO_ROOT, "scripts", "ui-overlap", "env.mjs");
const { ensureDist, findBrowser, resolvePlaywright, withBrowserSession } = await import(pathToFileURL(ENV_MODULE).href);

const TMP_BASE = process.env.VS_TEST_TMPDIR || path.join(os.homedir(), ".cache", "vs-test-tmp", "promise-pics");
const ONLY = new Set(
  process.argv
    .filter((a) => a.startsWith("--only="))
    .flatMap((a) => a.slice("--only=".length).split(","))
    .map((s) => s.trim())
    .filter(Boolean),
);

const WIDTH = 1600;
const HEIGHT = 900;
const MAX_SINGLE_BYTES = 150 * 1024;
const MAX_TOTAL_BYTES = 1500 * 1024;
const REQUIRED_FONTS = ["Plus Jakarta Sans", "DotGothic16"];
const FIXED_NOW = Date.parse("2026-12-23T20:36:00Z"); // 3:36 PM ET
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".webmanifest": "application/manifest+json",
};

function isWithinRoot(rootPath, candidatePath) {
  const rel = path.relative(rootPath, candidatePath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function hasUnsafeRequestPath(rawPath) {
  if (rawPath.includes("\0") || rawPath.includes("\\")) return true;
  return rawPath.split("/").some((seg) => seg === "..");
}

function ancestorEscapesRoot(rootResolved, rootReal, candidate) {
  let cur = candidate;
  while (cur !== rootResolved && cur !== path.dirname(cur)) {
    try {
      const realCur = fs.realpathSync(cur);
      return !isWithinRoot(rootReal, realCur);
    } catch (err) {
      if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
        cur = path.dirname(cur);
        continue;
      }
      return true;
    }
  }
  return false;
}

export function resolveContainedFile(rootDir, pathname) {
  if (hasUnsafeRequestPath(pathname)) return { ok: false, status: 403 };
  const rootResolved = path.resolve(rootDir);
  let rootReal;
  try {
    rootReal = fs.realpathSync(rootResolved);
  } catch {
    return { ok: false, status: 404 };
  }
  const rel = pathname.replace(/^\/+/, "");
  const candidate = path.resolve(rootResolved, rel);
  if (!isWithinRoot(rootResolved, candidate)) return { ok: false, status: 403 };
  let stat;
  try {
    stat = fs.lstatSync(candidate);
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return ancestorEscapesRoot(rootResolved, rootReal, candidate)
        ? { ok: false, status: 403 }
        : { ok: false, status: 404 };
    }
    return { ok: false, status: 403 };
  }
  let realCandidate;
  try {
    realCandidate = fs.realpathSync(candidate);
  } catch {
    return { ok: false, status: stat.isSymbolicLink() ? 403 : 404 };
  }
  if (!isWithinRoot(rootReal, realCandidate)) return { ok: false, status: 403 };
  let realStat;
  try {
    realStat = fs.statSync(realCandidate);
  } catch {
    return { ok: false, status: 404 };
  }
  if (!realStat.isFile()) return { ok: false, status: 404 };
  return { ok: true, filePath: realCandidate };
}

function sendError(res, status, message) {
  res.statusCode = status;
  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.end(message);
}

// Serve dist/ with real MIME types; prefer freshly written public/ui/promise/*.webp so Timeline Map shows new thumbnails.
// Fails closed: refuses any path that contains traversal/null/backslash sequences or resolves (including symlinks) outside public/ or dist/.
export async function serveDistWithPromiseWebp({ publicDir = path.join(REPO_ROOT, "public"), distDir = DIST_DIR } = {}) {
  const server = createServer((req, res) => {
    const rawPath = (req.url ?? "/").split(/[?#]/, 1)[0] || "/";
    if (hasUnsafeRequestPath(rawPath)) {
      sendError(res, 403, "Forbidden");
      return;
    }
    let pathname;
    try {
      pathname = decodeURIComponent(rawPath);
    } catch {
      sendError(res, 400, "Bad request");
      return;
    }
    if (hasUnsafeRequestPath(pathname)) {
      sendError(res, 403, "Forbidden");
      return;
    }

    let filePath = null;
    if (pathname.startsWith("/ui/promise/") && pathname.toLowerCase().endsWith(".webp")) {
      const fromPublic = resolveContainedFile(publicDir, pathname);
      if (fromPublic.ok) {
        filePath = fromPublic.filePath;
      } else if (fromPublic.status === 403) {
        sendError(res, 403, "Forbidden");
        return;
      }
    }
    if (!filePath) {
      const target = pathname === "/" ? "/index.html" : pathname;
      const fromDist = resolveContainedFile(distDir, target);
      if (fromDist.ok) {
        filePath = fromDist.filePath;
      } else if (fromDist.status === 403) {
        sendError(res, 403, "Forbidden");
        return;
      } else {
        const fallback = resolveContainedFile(distDir, "/index.html");
        if (!fallback.ok) {
          sendError(res, fallback.status, fallback.status === 403 ? "Forbidden" : "Not found");
          return;
        }
        filePath = fallback.filePath;
      }
    }

    const stream = fs.createReadStream(filePath);
    stream.on("error", () => {
      if (!res.headersSent) {
        sendError(res, 404, "Not found");
      } else {
        res.destroy();
      }
    });
    res.setHeader("content-type", MIME[path.extname(filePath).toLowerCase()] ?? "application/octet-stream");
    stream.pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    server,
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => server.close(() => r())),
  };
}

// --- Synthetic sample artwork (generated via pngjs, never external assets) ---

function makePixelArtPng(width, height, drawFn) {
  const png = new PNG({ width, height });
  const set = (x, y, r, g, b, a = 255) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const i = (width * y + x) << 2;
    png.data[i] = r;
    png.data[i + 1] = g;
    png.data[i + 2] = b;
    png.data[i + 3] = a;
  };
  const rect = (x0, y0, w, h, c) => {
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) set(x, y, c[0], c[1], c[2], c[3] ?? 255);
    }
  };
  drawFn({ set, rect, width, height });
  return PNG.sync.write(png);
}

function makeSpriteArt(kind, bodyHex, accentHex, trimHex) {
  const hex = (h) => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16), 255];
  const B = hex(bodyHex);
  const A = hex(accentHex);
  const T = hex(trimHex);
  const O = [14, 10, 26, 255];
  const D = [Math.max(0, B[0] - 42), Math.max(0, B[1] - 36), Math.max(0, B[2] - 44), 255];
  if (kind === "cast") {
    return makePixelArtPng(64, 96, ({ rect }) => {
      // Soft transparent background with crisp character silhouette
      rect(20, 10, 24, 24, O);
      rect(22, 12, 20, 20, T);
      rect(22, 12, 20, 7, B); // cap/hair
      rect(26, 21, 3, 4, O); // left eye
      rect(35, 21, 3, 4, O); // right eye
      rect(28, 28, 8, 2, D);
      // coat / torso
      rect(16, 34, 32, 34, O);
      rect(18, 36, 28, 30, B);
      rect(20, 36, 24, 6, A); // collar/scarf
      rect(26, 46, 12, 20, D); // vest shadow
      rect(31, 46, 2, 18, A); // zip
      // boots
      rect(18, 68, 12, 18, O);
      rect(20, 70, 8, 14, D);
      rect(34, 68, 12, 18, O);
      rect(36, 70, 8, 14, D);
      // held badge / lamp
      rect(44, 46, 10, 10, O);
      rect(46, 48, 6, 6, A);
    });
  }
  if (kind === "building") {
    return makePixelArtPng(128, 96, ({ rect }) => {
      rect(10, 24, 108, 64, O);
      rect(14, 28, 100, 56, B);
      rect(6, 16, 116, 14, O);
      rect(10, 18, 108, 10, D); // pitched roof band
      rect(10, 18, 108, 3, A); // neon trim
      // windows
      for (const wx of [24, 52, 80]) {
        rect(wx, 38, 20, 18, O);
        rect(wx + 2, 40, 16, 14, T);
        rect(wx + 9, 40, 2, 14, O);
        rect(wx + 2, 46, 16, 2, O);
      }
      // door
      rect(54, 62, 20, 22, O);
      rect(56, 64, 16, 20, A);
      rect(67, 73, 3, 3, O);
      // chimney / antenna
      rect(94, 4, 10, 16, O);
      rect(96, 6, 6, 12, T);
      rect(10, 84, 108, 6, D);
    });
  }
  if (kind === "prop") {
    return makePixelArtPng(64, 64, ({ rect }) => {
      rect(10, 14, 44, 38, O);
      rect(12, 16, 40, 34, B);
      rect(12, 16, 40, 6, A);
      rect(12, 31, 40, 4, D);
      rect(28, 16, 8, 34, D);
      rect(26, 28, 12, 8, T);
      rect(29, 30, 6, 4, O);
    });
  }
  return makePixelArtPng(96, 64, ({ rect }) => {
    rect(6, 8, 84, 48, O);
    rect(8, 10, 80, 44, B);
    rect(12, 14, 72, 10, A);
    rect(12, 30, 34, 18, D);
    rect(50, 30, 34, 18, T);
  });
}

function makePreviewCardPng() {
  return makePixelArtPng(320, 180, ({ rect }) => {
    rect(0, 0, 320, 180, [20, 12, 38]);
    rect(0, 0, 320, 28, [51, 37, 92]);
    rect(14, 9, 96, 10, [155, 114, 232]);
    rect(240, 9, 66, 10, [79, 214, 207]);
    // Mini arena scene
    rect(20, 44, 280, 116, [33, 22, 61]);
    rect(20, 132, 280, 28, [54, 40, 96]);
    // Two fighters + parry flash
    rect(78, 82, 30, 50, [155, 114, 232]);
    rect(84, 88, 18, 14, [247, 240, 255]);
    rect(198, 78, 34, 54, [255, 104, 168]);
    rect(204, 86, 18, 12, [247, 240, 255]);
    // Spark ring
    rect(142, 86, 22, 22, [255, 196, 108]);
    rect(148, 92, 10, 10, [247, 240, 255]);
    // Bars
    rect(30, 54, 94, 8, [121, 223, 168]);
    rect(196, 54, 72, 8, [255, 104, 168]);
  });
}

// --- Shared synthetic teams, agents, chat ---

const SAMPLE_TEAMS = [
  {
    id: "vibesquad",
    name: "VibeSquad",
    color: "#9b72e8",
    paths: ["VibeSquad"],
    lanes: [
      { id: "hub", name: "Hub", hub: true, paths: ["VibeSquad"] },
      { id: "ui", name: "UI Layout", paths: ["VibeSquad"] },
      { id: "api", name: "API", paths: ["VibeSquad"] },
      { id: "rel", name: "Release", paths: ["VibeSquad"] },
    ],
  },
  {
    id: "pixelforge",
    name: "PixelForge",
    folder: "Games",
    color: "#4fd6cf",
    paths: ["PixelForge"],
    lanes: [
      { id: "hub", name: "Hub", hub: true, paths: ["PixelForge"] },
      { id: "combat", name: "Combat", paths: ["PixelForge"] },
    ],
  },
  {
    id: "starlight",
    name: "Starlight",
    folder: "Games",
    color: "#ffc46c",
    paths: ["Starlight"],
    lanes: [{ id: "hub", name: "Hub", hub: true, paths: ["Starlight"] }],
  },
];
const SAMPLE_FOLDERS = [{ name: "Games", asleep: false }];

const REGISTRY_PROVIDERS = Object.entries(PROVIDERS);
const [SAMPLE_P0, SAMPLE_M0] = REGISTRY_PROVIDERS[0];
const [SAMPLE_P1] = REGISTRY_PROVIDERS[1] ?? REGISTRY_PROVIDERS[0];
const [SAMPLE_P2, SAMPLE_M2] = REGISTRY_PROVIDERS[2] ?? REGISTRY_PROVIDERS[0];

const OVERLORD_ID = "rn-overlord";
const BASE_AGENTS = [
  {
    id: OVERLORD_ID,
    provider: SAMPLE_M2.family,
    model: "gemini-2.5-pro",
    title: "Overlord",
    status: "running",
    cwd: "/workspace/project",
    updatedAt: iso(FIXED_NOW - MIN),
    labels: { team: "vibesquad", lane: "hub", role: "lead" },
  },
  {
    id: "rn-ui-lead",
    provider: SAMPLE_P0,
    model: "claude-sonnet",
    title: "UI Lead",
    status: "idle",
    cwd: "/workspace/project",
    updatedAt: iso(FIXED_NOW - 4 * MIN),
    labels: { team: "vibesquad", lane: "ui", role: "lead" },
  },
  {
    id: "rn-builder-1",
    provider: SAMPLE_P0,
    model: "claude-sonnet",
    title: "Hub UI builder",
    status: "running",
    cwd: "/workspace/project",
    updatedAt: iso(FIXED_NOW - MIN),
    lastActivityAt: iso(FIXED_NOW - MIN),
    labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Implement", part: "vibesquad-ui/timeline" },
  },
  {
    id: "rn-rev-1",
    provider: SAMPLE_M2.family,
    model: "gemini-2.5-pro",
    title: "Rev1 · Layout check",
    status: "running",
    cwd: "/workspace/project",
    updatedAt: iso(FIXED_NOW - 2 * MIN),
    lastActivityAt: iso(FIXED_NOW - 2 * MIN),
    labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Review" },
  },
  {
    id: "rn-pf-lead",
    provider: SAMPLE_M2.family,
    title: "Overlord",
    status: "idle",
    cwd: "/workspace/pixelforge",
    updatedAt: iso(FIXED_NOW - 12 * MIN),
    labels: { team: "pixelforge", lane: "hub", role: "lead" },
  },
];

const stampEvents = (events, start = FIXED_NOW - 24 * MIN) =>
  events.map((ev, seq) => ({ ...ev, seq, ts: start + seq * 22_000 }));

const toolPair = (id, name, input, result) => [
  { type: "tool", phase: "call", id, name, input },
  ...(result ? [{ type: "tool", phase: "result", id, ...result }] : []),
];

const SIDE_CHAT_EVENTS = stampEvents([
  { type: "input", owner: true, text: "How is the UI promise looking today?" },
  { type: "output", text: "13 of 15 parts are ready. Wireframe accept/undo, Blueprint Open screen, Gallery role picker, and the Feature plan picture just landed." },
  { type: "turn_done" },
  { type: "input", owner: true, text: "Great — refresh the screenshots next." },
  { type: "thought", text: "Check existing capture fixtures and verify web fonts." },
  ...toolPair("s1", "Read", { path: "docs/promises/vibesquad-ui.json" }, {}),
  ...toolPair("s2", "Bash", { command: "npm run typecheck" }, {}),
  { type: "output", text: "All 15 parts are mapped and typecheck is clean. Capturing at 1600x900 with final-mock dark skin." },
  { type: "turn_done" },
]);

const FULL_CHAT_EVENTS = stampEvents([
  { type: "input", owner: true, text: "Can you check the Timeline preview and the new plan picture before we wrap?" },
  { type: "thought", text: "Inspect the promise image sizes and run the affected browser checks." },
  ...toolPair("c1", "Read", { path: "docs/promises/vibesquad-ui.json" }, {}),
  ...toolPair("c2", "Bash", { command: "node --test test/timeline-promises.test.mjs" }, { isError: true, content: "1 check needs attention" }),
  ...toolPair("c3", "Read", { path: "src/TimelinePromiseViews.tsx" }, {}),
  { type: "output", text: "All 15 pictures are retaken at 1600x900. Text stays crisp when opened full size, and every screen uses believable sample data.\n\nRechecking msg:-1 above; idea-729 covers the preview size budget." },
  { type: "turn_done" },
  { type: "input", text: "UI review finished — contrast passed on dark and light.", senderId: "rn-ui-lead" },
  { type: "output", text: "UI Lead confirmed contrast passes. One quick call before wrapping:\n\n```vs:decision\nsummary: Default the Timeline view to Map or Donut?\ndecides: Which picture opens first when you click Timeline\ndo: Keep Map as default\nalt: Open Donut first\n```" },
  { type: "turn_done" },
  { type: "input", owner: true, text: "Also attach the latest combat mock frame and check the parry notes." },
  { type: "thought", text: "Staged notes and checking the preview screenshot." },
  ...toolPair("c4", "Read", { path: "notes/parry-timing.md" }, {}),
  ...toolPair("c5", "Bash", { command: "npm run build" }),
]);

function makeInitScript({ theme = "dark", extra = "", agents = BASE_AGENTS, freezeDate = true } = {}) {
  const datePatch = freezeDate
    ? `const __OrigDate = Date;
    const __fixed = ${FIXED_NOW};
    class FixedDate extends __OrigDate {
      constructor(...a) { if (a.length === 0) super(__fixed); else super(...a); }
      static now() { return __fixed; }
    }
    window.Date = FixedDate;`
    : "";
  return `if (window.top === window) {
    localStorage.setItem("vs.vibeMigratedNormal", "1");
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.skin", "final-mock");
    localStorage.setItem("vs.theme", ${JSON.stringify(theme)});
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": ${JSON.stringify(theme)} }));
    ${datePatch}
    window.EventSource = class {
      constructor() {
        setTimeout(() => {
          this.onopen && this.onopen();
          this.onmessage && this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
          this.onmessage && this.onmessage({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(agents)} }) });
        }, 0);
      }
      close() {}
    };
    ${extra}
  }`;
}

function baseRoutes({
  teams = SAMPLE_TEAMS,
  folders = SAMPLE_FOLDERS,
  agents = BASE_AGENTS,
  chatEvents = SIDE_CHAT_EVENTS,
  decisions = [],
  promises = [],
  extra = [],
  health = { ok: true, role: "owner", localAccess: "owner", lanEnabled: false, exposedIps: [], configWarnings: [], allowedTeams: teams.map((t) => t.id) },
} = {}) {
  return [
    // Always serve real bundled fonts — never stub them!
    ["**/fonts/*.woff2", (r) => {
      const fname = path.basename(new URL(r.request().url()).pathname);
      const fpath = path.join(DIST_FONTS_DIR, fname);
      if (fs.existsSync(fpath)) {
        return r.fulfill({ status: 200, contentType: "font/woff2", body: fs.readFileSync(fpath) });
      }
      return r.continue();
    }],
    ...extra,
    ["**/api/teams", (r) => r.fulfill({ json: { ok: true, revision: "promise-pics-1", teams, folders } })],
    ["**/__vibesquad/health", (r) => r.fulfill({ json: health })],
    ["**/__vibesquad/runner/status", (r) => r.fulfill({ json: { enabled: true } })],
    ["**/__vibesquad/runner/events", (r) => r.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "roster", agents })}\n\n` })],
    ["**/__vibesquad/first-run/status", (r) => r.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
    [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: [] })],
    [/\/__vibesquad\/decisions(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, items: decisions, agentsOk: true } })],
    [/\/__vibesquad\/proposals\/find(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, items: [] } })],
    [/\/__vibesquad\/proposals\/stages(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, stages: {} } })],
    [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, items: [], proposals: [] } })],
    [/\/__vibesquad\/leave(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, projects: teams.map((t) => ({ id: t.id, keepBuilding: false })) } })],
    [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards: [] } })],
    [/\/__vibesquad\/bugs\/hits(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, hits: [], more: 0 } })],
    [/\/__vibesquad\/timeline-promises(?:\?|$)/, (r) => r.fulfill({ json: { promises } })],
    [/\/__vibesquad\/agents\/[^/]+\/timeline/, (r) => {
      const p = new URL(r.request().url()).pathname;
      if (p.includes(`/agents/${OVERLORD_ID}/timeline`)) {
        return r.fulfill({ json: { entries: toTimeline(chatEvents), hasOlder: false } });
      }
      return r.fulfill({ json: { entries: [], hasOlder: false } });
    }],
    [/\/runner\/agents\/[^/]+\/timeline/, (r) => {
      const p = new URL(r.request().url()).pathname;
      if (p.includes(`/agents/${OVERLORD_ID}/timeline`)) {
        return r.fulfill({ json: { entries: toTimeline(chatEvents), hasOlder: false } });
      }
      return r.fulfill({ json: { entries: [], hasOlder: false } });
    }],
    ["**/__vibesquad/scheduler/**", (r) => r.fulfill({
      json: {
        ok: true,
        projects: {
          vibesquad: { project: "vibesquad", held: false, waveNumber: 4 },
          pixelforge: { project: "pixelforge", held: false, waveNumber: 2 },
        },
        work: [],
        laneNext: {},
        promises: [],
        events: [],
        pending: {},
        history: { units: [], total: 0 },
      },
    })],
    ["**/__vibesquad/return*", (r) => r.fulfill({
      json: { since: iso(FIXED_NOW - 3600_000), generatedAt: iso(FIXED_NOW), studioBudget: null, projects: [] },
    })],
    ["**/__vibesquad/providers/usage*", (r) => r.fulfill({ json: { providers: [] } })],
    ["**/__vibesquad/**", (r) => r.fulfill({ json: { ok: true } })],
  ].reverse(); // Playwright evaluates context.route handlers LIFO (last registered wins).
}

async function verifyFontsLoaded(page, label) {
  await page.evaluate(() => document.fonts.ready);
  const { loaded, errored } = await page.evaluate(() => ({
    loaded: [...new Set([...document.fonts].filter((f) => f.status === "loaded").map((f) => f.family.replace(/^["']|["']$/g, "")))],
    errored: [...new Set([...document.fonts].filter((f) => f.status === "error").map((f) => f.family.replace(/^["']|["']$/g, "")))],
  }));
  if (errored.length) {
    throw new Error(`[${label}] Font(s) failed to load: ${errored.join(", ")}`);
  }
  const missing = REQUIRED_FONTS.filter((name) => !loaded.some((f) => f.toLowerCase().includes(name.toLowerCase())));
  if (missing.length) {
    throw new Error(`[${label}] Required web font(s) did not load: ${missing.join(", ")} (loaded: ${loaded.join(", ")})`);
  }
  return loaded;
}

// --- Shared rich fixtures for individual screens ---

function homeData() {
  const decisions = [
    {
      id: "dec-alpha-1", squad: "vibesquad", squadName: "VibeSquad", lane: "ui", kind: "yesno",
      ask: "Enable background indexing for the next preview build?",
      decides: "Changes tonight's preview build.", lean: "Yes", alts: ["No"], ts: FIXED_NOW - 35 * MIN, source: "log",
    },
    {
      id: "dec-beta-1", squad: "pixelforge", squadName: "PixelForge", lane: "combat", kind: "answer",
      ask: "Use 120ms parry buffer in the next test build?",
      decides: "Sets combat forgiveness window.", lean: "120ms", alts: ["80ms strict"], ts: FIXED_NOW - 14 * MIN, source: "log",
    },
  ];
  const scheduler = {
    projects: {
      vibesquad: { project: "vibesquad", held: false, waveNumber: 4 },
      pixelforge: { project: "pixelforge", held: false, waveNumber: 2 },
      starlight: { project: "starlight", held: false, waveNumber: 1 },
    },
    work: [
      { workId: "w-1", project: "vibesquad", lane: "api", state: "done", spend: { usd: 2.4 } },
      { workId: "w-2", project: "vibesquad", lane: "ui", state: "active", nextAction: "Build card grid layout", spend: { usd: 3.15 } },
      { workId: "w-a-check", project: "vibesquad", lane: "ui", state: "evidence-ready", nextAction: "Verify keyboard focus ring" },
      { workId: "w-a-queue", project: "vibesquad", lane: "rel", state: "queued", nextAction: "Write release checklist notes" },
      { workId: "w-3", project: "pixelforge", lane: "combat", state: "active", nextAction: "Tune parry timing feedback", spend: { usd: 1.25 } },
      { workId: "w-4", project: "starlight", lane: "hub", state: "done", nextAction: "Scene lighting pass", spend: { usd: 0.9 } },
    ],
    promises: [
      { project: "vibesquad", lane: "ui", proposalId: "pr-1", landing: "landed", title: "Project shell header" },
      { project: "vibesquad", lane: "ui", proposalId: "pr-2", workIds: ["w-2"], title: "Card grid layout" },
      { project: "vibesquad", lane: "rel", proposalId: "pr-5", state: "awaiting-start", title: "Export diagnostic bundle" },
      { project: "pixelforge", lane: "combat", proposalId: "pr-3", workIds: ["w-3"], title: "Parry feedback loop" },
    ],
    history: { units: [], total: 0 },
  };
  const digest = {
    since: iso(FIXED_NOW - 3 * 3600_000),
    generatedAt: iso(FIXED_NOW),
    studioBudget: null,
    projects: [
      {
        projectId: "vibesquad", name: "VibeSquad",
        status: { posture: "push", asleep: false, held: false, blockedCount: 0, running: true, budgetTracked: true, budget: "$5.55", stoppedAtBudget: false },
        playable: [{ kind: "version", versionId: "v-a1", label: "Timeline promise map", status: "ready", createdAt: iso(FIXED_NOW - 35 * MIN), href: "about:blank", contextRefs: [], evidence: [], verdicts: [], noteCount: 1 }],
        changes: [{ plan: null, entries: [
          { kind: "merge", at: iso(FIXED_NOW - 18 * MIN), text: "Feature plan picture landed" },
          { kind: "merge", at: iso(FIXED_NOW - 48 * MIN), text: "Gallery role look picker landed" },
        ] }],
        decisions: { openCount: 1, recentCount: 0 },
      },
      {
        projectId: "pixelforge", name: "PixelForge",
        status: { posture: "maintain", asleep: false, held: false, blockedCount: 0, running: true, budgetTracked: true, budget: "$1.25", stoppedAtBudget: false },
        playable: [{ kind: "version", versionId: "v-b1", label: "Parry test build 4", status: "ready", createdAt: iso(FIXED_NOW - 90 * MIN), href: "about:blank", contextRefs: [], evidence: [], verdicts: [], noteCount: 2 }],
        changes: [{ plan: null, entries: [
          { kind: "merge", at: iso(FIXED_NOW - 72 * MIN), text: "Hitstop flash added to heavy attacks" },
        ] }],
        decisions: { openCount: 1, recentCount: 0 },
      },
    ],
  };
  const usage = {
    providers: [
      { id: "prov-a", agents: { live: 2, running: 2, total: 2 }, label: "AlphaAI", status: "near cap", limits: [{ provider: "prov-a", window: "5h", usedPct: 84, resetsAt: iso(FIXED_NOW + 2 * 3600_000), checkedAt: iso(FIXED_NOW) }] },
      { id: "prov-b", agents: { live: 1, running: 1, total: 1 }, label: "BetaLLM", status: "ok", limits: [{ provider: "prov-b", window: "weekly", usedPct: 58, resetsAt: iso(FIXED_NOW + 4 * 86_400_000), checkedAt: iso(FIXED_NOW) }] },
      { id: "prov-c", agents: { live: 0, running: 0, total: 0 }, label: "GammaGPT", status: "ok", limits: [{ provider: "prov-c", window: "weekly", usedPct: 22, resetsAt: iso(FIXED_NOW + 6 * 86_400_000), checkedAt: iso(FIXED_NOW) }] },
    ],
  };
  return { decisions, scheduler, digest, usage };
}

function decideData() {
  const previewDataUrl = `data:image/png;base64,${makePreviewCardPng().toString("base64")}`;
  const decisions = [
    {
      id: "ny-att-1", squad: "pixelforge", squadName: "PixelForge", lane: "combat",
      ask: "Enable the 120ms parry buffer in playtest builds?",
      decides: "Updates the combat build used for the next test session.",
      lean: "Enable 120ms buffer", alts: ["Enable 120ms buffer", "Keep 80ms strict window"],
      kind: "yesno", ts: FIXED_NOW - 45 * MIN,
      payload: {
        workId: "w-combat-loop",
        rationale: "Playtesters found the 80ms window punishing during fast combo chains.",
        ifWait: "Tests continue on the existing strict window.",
        attachment: { url: previewDataUrl, caption: "Captured combat build frame", label: "Open" },
      },
    },
    {
      id: "ny-plain-2", squad: "vibesquad", squadName: "VibeSquad", lane: "ui",
      ask: "Default the Timeline view to Map or Donut?",
      decides: "Sets which view opens first on Timeline.",
      lean: "Map", alts: ["Map: all parts in rows", "Donut: ring + still-open list"],
      kind: "yesno", ts: FIXED_NOW - 24 * MIN,
    },
    {
      id: "ny-offscreen-3", squad: "pixelforge", squadName: "PixelForge", lane: "combat",
      ask: "Verify audio mix on headphones before next demo",
      decides: "Manual listening check before sharing build.",
      kind: "offscreen", ts: FIXED_NOW - 10 * MIN,
    },
  ];
  const logs = [
    { ts: iso(FIXED_NOW - 6 * MIN), type: "done", agent: "desk", lane: "rel", text: "release 0.4.1 beta 1 published for Windows" },
    { ts: iso(FIXED_NOW - 16 * MIN), type: "you", agent: "owner", lane: "ui", refs: ["decision:old-1"], text: 'Decision Desk: Keep pixel bevels re "Which border style should the toolbar use?"' },
    { ts: iso(FIXED_NOW - 38 * MIN), type: "you", agent: "owner", lane: "ui", refs: ["decision:old-2"], text: 'Decision Desk: Yes, show a count re "Remove the questions block above chat?"' },
  ];
  return { decisions, logs };
}

function featurePlanData() {
  const baseWork = {
    project: "vibesquad", lane: "ui", kind: "ui", waveNumber: 4,
    spend: { usd: 1.35, tokens: 42000 },
    updatedAt: iso(FIXED_NOW - 5 * MIN),
    checkpoints: [
      { id: "cp-1", ts: iso(FIXED_NOW - 22 * MIN), summary: "Tests passed", actor: "worker" },
      { id: "cp-2", ts: iso(FIXED_NOW - 110 * MIN), summary: "Plan written", actor: "lead" },
    ],
  };
  const work5 = [
    { ...baseWork, state: "done", workId: "p-1", nextAction: "Map recorded steps from the feed", promiseRef: "prop-pic", createdAt: iso(FIXED_NOW - 120 * MIN) },
    { ...baseWork, state: "review", workId: "p-2", nextAction: "Draw state tiles with words and icons", promiseRef: "prop-pic", dependencies: ["p-1"], createdAt: iso(FIXED_NOW - 110 * MIN) },
    { ...baseWork, state: "active", workId: "p-3", nextAction: "Connect real dependency links only", promiseRef: "prop-pic", dependencies: ["p-1"], createdAt: iso(FIXED_NOW - 100 * MIN), dispatch: { status: "running", attempts: [{ agentId: "rn-builder-1", outcome: "started", ts: iso(FIXED_NOW - 10 * MIN), family: SAMPLE_M0.family }] } },
    { ...baseWork, state: "blocked", workId: "p-4", nextAction: "Jump clicked piece to its plan line", promiseRef: "prop-pic", dependencies: ["p-2", "p-3"], createdAt: iso(FIXED_NOW - 90 * MIN) },
    { ...baseWork, state: "queued", workId: "p-5", nextAction: "Check desktop and phone width", promiseRef: "prop-pic", dependencies: ["p-4", "p-1"], createdAt: iso(FIXED_NOW - 80 * MIN) },
  ];
  const promise = { project: "vibesquad", lane: "ui", proposalId: "prop-pic", title: "Feature plan picture", workIds: work5.map((w) => w.workId) };
  const proposal = {
    id: "prop-pic",
    title: "Feature plan picture",
    promise: {
      kind: "deliver",
      direction: "Show the real pieces in order and connect only recorded links.\nDraw state tiles with words and icons.",
      completionCondition: "Every tile shows its state in words and symbols.\nClicking a tile jumps to and focuses its plan line.",
      spendingLimit: { maxUsd: 5 },
    },
  };
  return { work5, promise, proposal };
}

function conferenceData() {
  const lineup = [
    { provider: SAMPLE_P0, family: SAMPLE_M0.family, model: "claude-opus-a", label: "Model Alpha" },
    { provider: SAMPLE_P2, family: SAMPLE_M2.family, model: "gemini-web-c", label: "Model Gamma", toolsAllowed: ["search_web"] },
    { provider: SAMPLE_P1, family: "openai", model: "codex-d", label: "Model Delta" },
  ];
  const seats = [
    ...lineup.map((s) => ({ ...s, available: true, images: s.family === SAMPLE_M0.family })),
    { provider: SAMPLE_P0, family: SAMPLE_M0.family, model: "claude-sonnet-b", label: "Model Beta", available: true, images: true },
  ];
  const room = {
    id: "room-1",
    title: "Premise Review",
    archived: false,
    lineup,
    finalizer: 2,
    finalizerPinned: true,
    slate: "Harbor Loop: refined direction\nDesign direction for owner consideration. No build or team decisions.\n\nKeep the core loop focused on one repair pass per turn.",
    slateFlagged: false,
    docs: [
      { id: "doc-1", name: "brief.md", chars: 2400, addedAt: iso(FIXED_NOW - 50 * MIN), enabled: true, pinned: true, sentInRound: "round-1" },
      { id: "doc-2", name: "combat-notes.md", chars: 1850, addedAt: iso(FIXED_NOW - 30 * MIN), enabled: true, pinned: false, sentInRound: "round-1" },
    ],
    rounds: [
      {
        roundId: "round-1",
        ts: iso(FIXED_NOW - 28 * MIN),
        status: "done",
        owner: "Review the opening premise draft and sharpen what makes each round tense and memorable. Build on each other's ideas and bring concrete moments of play.",
        replies: [
          {
            seatIndex: 0, seat: lineup[0], status: "ok",
            text: "The crew copies your earlier habits.\n\nIf you skip a step once, they repeat it later when stakes are higher.",
            usage: { inputTokens: 120, outputTokens: 48, costUsd: 0.008 },
          },
          {
            seatIndex: 1, seat: lineup[1], toolsAllowed: ["search_web"], status: "ok",
            text: "Make later phases physically cut open your old builds.\n\nHidden shortcuts become visible cross-sections.",
            usage: { inputTokens: 160, outputTokens: 64, costUsd: 0.011 },
          },
          {
            seatIndex: 2, seat: lineup[2], status: "ok",
            text: "Let the player trade a finished item while keeping its warranty.\n\nThat creates long-tail risk without punishing curiosity.",
            usage: { inputTokens: 180, outputTokens: 70, costUsd: 0.012 },
          },
        ],
      },
    ],
    pendingImages: [],
  };
  return { seats, room };
}

function blueprintGraph(cwd) {
  const src = { file: "src/App.tsx", line: 10 };
  const n = (id, label, status = "ok", file = "src/App.tsx", line = 10) => ({
    id, kind: "screen", label, status, adapter: "react", file, line,
  });
  const nodes = [
    n("home", "Home", "ok", "src/Home.tsx", 12),
    n("decide", "Decide", "ok", "src/Decide.tsx", 20),
    n("timeline", "Timeline", "ok", "src/Timeline.tsx", 30),
    n("conference", "Conference", "ok", "src/Conference.tsx", 40),
    n("feature", "Feature", "ok", "src/Feature.tsx", 50),
    n("try", "Try", "ok", "src/Try.tsx", 60),
    n("darkroom", "Darkroom", "ok", "src/Darkroom.tsx", 70),
    n("gallery", "Gallery", "ok", "src/Gallery.tsx", 80),
    n("playtest", "Playtest", "dead", "src/Playtest.tsx", 14),
    n("dials", "Dial Room", "dead", "src/DialRoom.tsx", 18),
    { id: "open-settings", kind: "control", label: "Open Settings", status: "unwired", adapter: "react", parentId: "home", ...src },
  ];
  const edges = [
    { id: "home-decide", from: "home", to: "decide", kind: "nav", ...src },
    { id: "home-timeline", from: "home", to: "timeline", kind: "nav", ...src },
    { id: "home-conference", from: "home", to: "conference", kind: "nav", ...src },
    { id: "decide-timeline", from: "decide", to: "timeline", kind: "nav", ...src },
    { id: "timeline-conference", from: "timeline", to: "conference", kind: "nav", ...src },
    { id: "timeline-feature", from: "timeline", to: "feature", kind: "nav", ...src },
    { id: "feature-try", from: "feature", to: "try", kind: "nav", ...src },
    { id: "feature-darkroom", from: "feature", to: "darkroom", kind: "nav", ...src },
    { id: "feature-gallery", from: "feature", to: "gallery", kind: "nav", ...src },
  ];
  const issues = [
    { id: "dead-playtest", nodeId: "playtest", kind: "dead-screen", label: "Playtest", message: "No incoming screen references found in scan.", severity: "warn", suggestedAction: "remove-dead", file: "src/Playtest.tsx", line: 14 },
    { id: "dead-dials", nodeId: "dials", kind: "dead-screen", label: "Dial Room", message: "No incoming screen references found in scan.", severity: "warn", suggestedAction: "remove-dead", file: "src/DialRoom.tsx", line: 18 },
    { id: "unwired-settings", nodeId: "open-settings", kind: "unwired-control", label: "Open Settings", message: "No working handler.", severity: "warn", suggestedAction: "wire", ...src },
  ];
  return buildGraph({ root: cwd, scannedAt: iso(FIXED_NOW), limits: {}, truncated: false, results: [{ adapter: "react", nodes, edges, issues }] });
}

function darkroomData() {
  const palette = "#33255c #9b72e8 #4fd6cf #ff68a8 #ffc46c #d9cde9";
  const items = [
    { path: "art/harbor/guide_clerk.png", name: "guide_clerk.png", unit: "Harbor", kind: "cast", verdict: "PASS", palette, anchorRef: "art/harbor/guide_clerk.png", png: makeSpriteArt("cast", "#9b72e8", "#4fd6cf", "#f0d4ff") },
    { path: "art/harbor/dock_runner.png", name: "dock_runner.png", unit: "Harbor", kind: "cast", verdict: "PASS", palette, png: makeSpriteArt("cast", "#4fd6cf", "#ffc46c", "#e8fbfa") },
    { path: "art/harbor/deck_watch.png", name: "deck_watch.png", unit: "Harbor", kind: "cast", verdict: "PASS", palette, png: makeSpriteArt("cast", "#ff68a8", "#f7f0ff", "#ffe2ee") },
    { path: "art/harbor/radio_tech.png", name: "radio_tech.png", unit: "Harbor", kind: "cast", verdict: "NEEDS_REVIEW", palette, png: makeSpriteArt("cast", "#54428a", "#ffc46c", "#dfd7f5") },
    { path: "art/harbor/signal_shed_v1.png", name: "signal_shed_v1.png", unit: "Harbor", kind: "building", verdict: "PASS", takeLabel: "Keeping", palette, png: makeSpriteArt("building", "#54428a", "#ff68a8", "#ffc46c") },
    { path: "art/harbor/signal_shed_v2.png", name: "signal_shed_v2.png", unit: "Harbor", kind: "building", verdict: "NEEDS_REVIEW", takeLabel: "Take 2", palette, png: makeSpriteArt("building", "#3f306f", "#4fd6cf", "#d9f7f6") },
    { path: "art/harbor/storage_bay.png", name: "storage_bay.png", unit: "Harbor", kind: "building", verdict: "PASS", palette, png: makeSpriteArt("building", "#655099", "#ffc46c", "#e9e0ff") },
    { path: "art/harbor/cargo_box.png", name: "cargo_box.png", unit: "Harbor", kind: "prop", verdict: "PASS", palette, png: makeSpriteArt("prop", "#79dfa8", "#ffc46c", "#f7f0ff") },
    { path: "art/harbor/winch_coil.png", name: "winch_coil.png", unit: "Harbor", kind: "prop", verdict: "PASS", palette, png: makeSpriteArt("prop", "#ffc46c", "#ff68a8", "#33255c") },
    { path: "art/harbor/gate_panel.png", name: "gate_panel.png", unit: "Harbor", kind: "ui", verdict: "NEEDS_REVIEW", palette, png: makeSpriteArt("ui", "#33255c", "#9b72e8", "#4fd6cf") },
  ].map(({ png, ...meta }, idx) => ({
    payload: { source: "generated", ext: "png", size: png.length, modifiedAt: iso(FIXED_NOW - (idx + 1) * 20 * MIN), ...meta },
    png,
  }));
  const pngByPath = new Map(items.map((x) => [x.payload.path, x.png]));
  const slots = [
    { id: "slot-1", title: "Night Pilot", kind: "cast", unit: "Harbor", brief: "Pilot wearing reflective deck coat." },
    { id: "slot-2", title: "North Gate", kind: "building", unit: "Harbor", brief: "Steel harbor gate with amber beacon." },
    { id: "slot-3", title: "Signal Flag", kind: "prop", unit: "Harbor", brief: "Weathered pennant for pier rail." },
  ];
  return { items: items.map((x) => x.payload), pngByPath, slots };
}

function storybookSnapshot() {
  return {
    schemaVersion: 1,
    project: "vibesquad",
    ref: "main",
    sha: "1234567890abcdef",
    generatedAt: iso(FIXED_NOW),
    warnings: [],
    entities: [
      {
        id: "dock", kind: "scene", display: "Night arrival", aliases: [], source: { path: "story/harbor.json", line: 4 }, links: [], production: "draft",
        data: {
          start: true, when: "Pier, Dusk", minutes: 3,
          lines: [
            { speaker: "Keeper", speakerId: "keeper", text: "Tie the bow line before the tide turns." },
            { speaker: "Runner", speakerId: "runner", text: "Do we bring the ledger ashore?" },
            { speaker: "Keeper", speakerId: "keeper", text: "Only if you plan to answer for it." },
          ],
          choices: [
            { label: "Carry the ledger", to: "office", sets: "Carried the ledger" },
            { label: "Stow it aboard", to: "bilge", sets: "Hid the ledger" },
          ],
        },
      },
      {
        id: "office", kind: "scene", display: "Customs desk", aliases: [], source: { path: "story/harbor.json", line: 28 }, links: [], production: "draft",
        data: {
          when: "Warehouse, 1948", minutes: 2,
          lines: [
            { speaker: "Clerk", speakerId: "clerk", text: "Two names on the manifest, one crate missing." },
            { speaker: "Runner", speakerId: "runner", text: "Check the second stamp." },
          ],
          choices: [
            { label: "Show the quay stamp", to: "vault", sets: "Stamped manifest" },
            { label: "Wait for the inspector", to: "walkout" },
          ],
        },
      },
      {
        id: "bilge", kind: "scene", display: "Loose plank", aliases: [], source: { path: "story/harbor.json", line: 54 }, links: [], production: "draft",
        data: {
          when: "Hold, Dusk",
          lines: [
            { speaker: "Watch", speakerId: "watch", text: "Water is rising fast under the tarp." },
            { speaker: "Keeper", speakerId: "keeper", text: "Tie the hatch and head for the pier." },
          ],
          choices: [{ label: "Move it back up", to: "office" }],
        },
      },
      {
        id: "vault", kind: "scene", display: "Locked archive", aliases: [], source: { path: "story/harbor.json", line: 72 }, links: [], production: "draft",
        data: {
          when: "Cellar, Night",
          lines: [
            { speaker: "Archivist", speakerId: "archivist", text: "The seal holds." },
            { speaker: "Courier", speakerId: "courier", text: "Nobody signed for the crate." },
          ],
          choices: [{ label: "Inspect the side door", to: "walkout" }],
        },
      },
      {
        id: "walkout", kind: "scene", display: "Empty berth", aliases: [], source: { path: "story/harbor.json", line: 94 }, links: [], production: "draft",
        data: { when: "Slip 4", lines: [{ speaker: "Clerk", speakerId: "clerk", text: "The boat left without a receipt." }], choices: [] },
      },
    ],
  };
}

function usageData() {
  const fresh = iso(FIXED_NOW - 5 * MIN);
  const stale = iso(FIXED_NOW - 48 * 3600_000);
  return {
    usage: {
      squad: null,
      squads: ["vibesquad", "pixelforge", "starlight"],
      creditThresholdUsd: 10,
      limits: [], lanes: [], byRole: [],
      providers: [
        { id: "alpha", label: "Alpha", status: "ok", limits: [{ provider: "alpha", window: "weekly", usedPct: 86, resetsAt: iso(FIXED_NOW + 4 * 86_400_000), checkedAt: fresh }, { provider: "alpha", window: "5h", usedPct: 41, resetsAt: iso(FIXED_NOW + 2 * 3600_000), checkedAt: fresh }], agents: { live: 2, byRole: { worker: 2 } }, spendTodayUsd: 2.1, spend7dUsd: 11.4, spendUsd: 11.4, costPerUnit: null, firstTryPassRate: null },
        { id: "beta", label: "Beta", status: "ok", limits: [{ provider: "beta", window: "weekly", usedPct: 63, resetsAt: iso(FIXED_NOW + 2 * 86_400_000), checkedAt: fresh }], agents: { live: 1, byRole: { worker: 1 } }, spendTodayUsd: 1.2, spend7dUsd: 5.5, spendUsd: 5.5, costPerUnit: null, firstTryPassRate: null },
        { id: "gamma", label: "Gamma", status: "ok", limits: [{ provider: "gamma", window: "monthly", usedPct: 14, resetsAt: iso(FIXED_NOW + 12 * 86_400_000), checkedAt: fresh }], agents: { live: 0, byRole: {} }, spendTodayUsd: 0.4, spend7dUsd: 2.2, spendUsd: 2.2, costPerUnit: null, firstTryPassRate: null },
        { id: "delta", label: "Delta", status: "stale", limits: [{ provider: "delta", window: "weekly", usedPct: 50, resetsAt: iso(FIXED_NOW - 6 * 3600_000), checkedAt: stale }], agents: { live: 0, byRole: {} }, spendTodayUsd: 0, spend7dUsd: 0.5, spendUsd: 0.5, costPerUnit: null, firstTryPassRate: null },
      ],
      routing: { routeChangedAt: null, roleProvider7d: [{ role: "worker", provider: "alpha", runs: 5, costUsd: 2.1, turns: 18 }], failovers: [], reviewMatrix: { alpha: { beta: 8, alpha: 1 } } },
    },
    scheduler: {
      projects: {
        vibesquad: { project: "vibesquad", held: false, waveNumber: 4, spendingLimit: { maxUsd: 500, maxTokens: 1_000_000, maxTier: "mid" }, spend: { usd: 4.85, tokens: 54_000, units: 4, minutes: 90 } },
        pixelforge: { project: "pixelforge", held: false, waveNumber: 2, spend: { usd: 1.25, tokens: 12_000, units: 2, minutes: 35 } },
        starlight: { project: "starlight", held: false, waveNumber: 1, spend: { usd: 0.65, tokens: 7_000, units: 1, minutes: 20 } },
      },
      work: [
        { workId: "w-1", project: "vibesquad", lane: "ui", state: "active", nextAction: "Usage overview layout", spend: { usd: 2.15, tokens: 24000 } },
        { workId: "w-2", project: "vibesquad", lane: "api", state: "active", nextAction: "Provider probe retries", spend: { usd: 1.4, tokens: 16000 } },
        { workId: "w-3", project: "vibesquad", lane: "ui", state: "done", nextAction: "Modal focus fix", spend: { usd: 0.85, tokens: 9000 } },
        { workId: "w-4", project: "vibesquad", lane: "rel", state: "done", nextAction: "Folder collapse state", spend: { usd: 0.45, tokens: 5000 } },
        { workId: "w-5", project: "pixelforge", lane: "combat", state: "active", nextAction: "Sprite sheet export", spend: { usd: 1.25, tokens: 12000 } },
        { workId: "w-6", project: "starlight", lane: "hub", state: "done", nextAction: "Lighting pass", spend: { usd: 0.65, tokens: 7000 } },
      ],
    },
  };
}

function releaseData() {
  const teams = [
    {
      ...SAMPLE_TEAMS[0],
      direction: {
        releaseFreeze: {
          commit: "a1b2c3d4e5f6",
          at: iso(FIXED_NOW - 2 * 3600_000),
          release: "0.5.0 beta 1",
          items: [
            "Project rail folder grouping",
            "Timeline Map and Donut views",
            "Wireframe accept and undo strip",
          ],
        },
      },
    },
    ...SAMPLE_TEAMS.slice(1),
  ];
  const records = {
    "vibesquad-0.5.0-beta.1.md": `# VibeSquad 0.5.0-beta.1 release record

| Field | Value |
| --- | --- |
| Channel | _pending_ |
| Release URL | _pending_ |

## Changelog

### Your projects, in folders
Group projects in the left rail and put quiet ones to sleep.

### Every tool in one strip
- The build page has a single row along the top.
- Timeline now shows Map and Donut promise views.

## Audit
| Tests | _pending_ | |
`,
    "vibesquad-0.4.1-beta.1.md": `# Release record

| Field | Value |
| --- | --- |
| Channel | beta (prerelease) |
| Release URL | https://example.com/releases/tag/0.4.1-beta.1 |

## Changes since v0.4.0
- Idle terminals stay open.

## Publish
- Published: 2026-12-22T21:10:00Z from a clean worktree.
`,
  };
  const logEntries = [
    { ts: "2026-12-22T21:10:00Z", agent: "desk", lane: "rel", type: "done", text: "release 0.4.1 beta 1 published for Windows" },
    { ts: "2026-12-18T19:00:00Z", agent: "desk", lane: "rel", type: "done", text: "release 0.4.0 stable published for Windows" },
    { ts: "2026-12-10T17:30:00Z", agent: "desk", lane: "rel", type: "done", text: "release 0.3.0 published" },
  ];
  const decisions = [
    {
      id: "ny-channel-1", source: "log", squad: "vibesquad", squadName: "VibeSquad", lane: "release-desk",
      ask: "Which channel should release 0.5.0 go to?", decides: "Who gets the next version",
      lean: "beta", alts: ["stable"], kind: "answer", structured: true, ts: FIXED_NOW - 10 * MIN,
    },
  ];
  return { teams, records, logEntries, decisions };
}

function tryPreviewHtml() {
  return `<!doctype html><html><head><meta charset="utf-8"><style>
    html,body{margin:0;height:100%;overflow:hidden;background:#18102d;color:#f7f0ff;font-family:"Plus Jakarta Sans",system-ui,sans-serif}
    .hud{display:flex;justify-content:space-between;align-items:center;padding:18px 24px;background:rgba(33,22,61,.92);border-bottom:2px solid #54428a}
    .bars{display:flex;gap:14px;align-items:center;font-size:13px;font-weight:600}
    .bar{width:150px;height:12px;background:#0e0a1a;border:2px solid #54428a;position:relative}
    .bar>i{display:block;height:100%;background:#79dfa8}
    .bar.b>i{background:#ff68a8;width:68%}
    .arena{position:relative;height:calc(100% - 62px);background:radial-gradient(circle at 50% 62%,rgba(155,114,232,.25),transparent 52%),linear-gradient(#1b1233 0%,#261a47 72%,#120b24 72%)}
    .grid{position:absolute;inset:72% 0 0;background-image:linear-gradient(90deg,rgba(79,214,207,.16) 1px,transparent 1px),linear-gradient(rgba(79,214,207,.16) 1px,transparent 1px);background-size:48px 28px}
    .f{position:absolute;bottom:28%;width:76px;height:132px;border:3px solid #0b0616}
    .p1{left:28%;background:#9b72e8}
    .p1::before{content:"";position:absolute;top:14px;left:18px;width:40px;height:30px;background:#f7f0ff}
    .p2{right:28%;background:#ff68a8}
    .p2::before{content:"";position:absolute;top:14px;left:16px;width:42px;height:30px;background:#ffe3ef}
    .spark{position:absolute;left:46%;top:34%;width:68px;height:68px;border:4px solid #ffc46c;transform:rotate(45deg);box-shadow:0 0 28px rgba(255,196,108,.65);background:rgba(255,244,210,.2)}
    .tag{position:absolute;left:50%;bottom:12px;transform:translateX(-50%);font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#d9cde9;background:#140c26;border:1px solid #54428a;padding:6px 12px}
  </style></head><body>
    <div class="hud">
      <div class="bars"><span>PLAYER</span><div class="bar"><i style="width:82%"></i></div></div>
      <div style="font-size:18px;font-weight:700;color:#ffc46c">01:24</div>
      <div class="bars"><div class="bar b"><i></i></div><span>RIVAL</span></div>
    </div>
    <div class="arena"><div class="grid"></div><div class="f p1"></div><div class="f p2"></div><div class="spark"></div><div class="tag">Parry build 42 · 120ms window</div></div>
  </body></html>`;
}

function loadPromisePayload() {
  const raw = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "docs", "promises", "vibesquad-ui.json"), "utf8"));
  const freshlyDone = new Set([
    "shows-a-promise-and-all-its-parts",
    "the-picture-of-the-plan",
    "accept-or-undo-after-build",
    "opening-a-screen-from-the-map",
    "picking-which-look-a-role-uses",
  ]);
  return {
    promises: [
      {
        ...raw,
        updatedAt: iso(FIXED_NOW - 2 * MIN),
        parts: raw.parts.map((p) => {
          const pieces = p.pieces.map((pc) => (freshlyDone.has(pc.id) ? { ...pc, done: true } : pc));
          return {
            ...p,
            pieces,
            ready: pieces.length > 0 && pieces.every((pc) => pc.done),
            working: p.id === "timeline" ? [{ agentId: "rn-builder-1", title: "Hub UI builder" }] : [],
          };
        }),
      },
      {
        id: "one-chat-solid",
        title: "One chat holds everything, and nothing gets lost",
        detail: "Every reply, link and draft stays put across restarts.",
        order: 2,
        updatedAt: iso(FIXED_NOW - 45 * MIN),
        groups: [{ id: "chat", title: "Chat guarantees" }],
        parts: Array.from({ length: 6 }, (_, i) => ({
          id: `chat-${i + 1}`,
          title: `Guarantee ${i + 1}`,
          groupId: "chat",
          image: null,
          pieces: [{ id: `c-${i + 1}`, text: "Verified", done: i < 5 }],
          ready: i < 5,
          working: [],
        })),
      },
    ],
  };
}

// --- Define all 15 capture recipes (timeline LAST so it displays the fresh WebP thumbnails!) ---

const CAPTURE_ORDER = [
  "top-bar-and-rail",
  "one-chat",
  "home",
  "decide",
  "feature-page",
  "conference",
  "wireframe",
  "blueprint",
  "darkroom",
  "gallery",
  "storybook",
  "try",
  "usage",
  "release",
  "timeline",
];

function makeRecipes(cwd, tmpDir) {
  const sampleAttachmentPng = path.join(tmpDir, "combat-frame.png");
  const sampleAttachmentMd = path.join(tmpDir, "parry-notes.md");
  fs.writeFileSync(sampleAttachmentPng, makePreviewCardPng());
  fs.writeFileSync(sampleAttachmentMd, "# Parry Timing Notes\n- 120ms buffer feels responsive.\n- Check sparks contrast.\n", "utf8");

  return {
    "top-bar-and-rail": async (openPage, baseUrl) => {
      const h = homeData();
      const { context, page } = await openPage({
        label: "top-bar-and-rail",
        contextOptions: { viewport: { width: WIDTH, height: HEIGHT }, colorScheme: "dark" },
        initScript: makeInitScript(),
        routeHandlers: baseRoutes({
          decisions: h.decisions,
          extra: [
            [/\/__vibesquad\/scheduler\//, (r) => r.fulfill({ json: { ok: true, ...h.scheduler, events: [], pending: {} } })],
            [/\/__vibesquad\/return(?:\?|$)/, (r) => r.fulfill({ json: h.digest })],
            [/\/__vibesquad\/providers\/usage(?:\?|$)/, (r) => r.fulfill({ json: h.usage })],
          ],
        }),
        url: `${baseUrl}/?team=vibesquad&view=home`,
      });
      await page.getByText("Timeline promise map").first().waitFor({ state: "visible", timeout: 20_000 });
      await page.getByTestId("shell-v2-mock-more-trigger").waitFor({ state: "visible", timeout: 20_000 });
      await page.getByTestId("shell-v2-mock-more-trigger").click();
      await page.getByTestId("shell-v2-mock-more-menu").waitFor({ state: "visible" });
      await page.waitForTimeout(350);
      return { context, page };
    },

    "one-chat": async (openPage, baseUrl) => {
      const { context, page } = await openPage({
        label: "one-chat",
        contextOptions: { viewport: { width: WIDTH, height: HEIGHT }, colorScheme: "dark" },
        initScript: makeInitScript(),
        routeHandlers: baseRoutes({ chatEvents: FULL_CHAT_EVENTS }),
        url: `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`,
      });
      const chat = page.locator("#shell-v2-overlord-chat");
      await chat.locator(".timeline").waitFor({ state: "visible", timeout: 20_000 });
      await page.getByRole("button", { name: "Full size", exact: true }).click();
      await page.getByRole("button", { name: "Back to side", exact: true }).waitFor({ state: "visible" });
      await chat.getByText("All 15 pictures are retaken").waitFor({ state: "visible" });
      // Stage both an image attachment and a text file attachment in the composer
      const fileInput = chat.locator('.composer input[type="file"]').first();
      await fileInput.setInputFiles([
        { name: "combat-frame.png", mimeType: "image/png", buffer: fs.readFileSync(sampleAttachmentPng) },
        { name: "parry-notes.md", mimeType: "text/markdown", buffer: fs.readFileSync(sampleAttachmentMd) },
      ]);
      await chat.locator(".composer-thumb").waitFor({ state: "visible", timeout: 10_000 });
      await chat.locator(".composer-files").waitFor({ state: "visible", timeout: 10_000 });
      // Put a realistic unsent draft line in the textarea
      await chat.locator(".composer textarea").fill("Looks sharp — compare this combat frame with the parry timing notes.");
      // Scroll timeline to bottom so the latest replies and inline decision card are clearly visible
      await chat.locator(".timeline").evaluate((el) => { el.scrollTop = el.scrollHeight; });
      await page.waitForTimeout(350);
      return { context, page };
    },

    home: async (openPage, baseUrl) => {
      const h = homeData();
      const { context, page } = await openPage({
        label: "home",
        contextOptions: { viewport: { width: WIDTH, height: HEIGHT }, colorScheme: "dark" },
        initScript: makeInitScript(),
        routeHandlers: baseRoutes({
          decisions: h.decisions,
          extra: [
            [/\/__vibesquad\/scheduler\//, (r) => r.fulfill({ json: { ok: true, ...h.scheduler, events: [], pending: {} } })],
            [/\/__vibesquad\/return(?:\?|$)/, (r) => r.fulfill({ json: h.digest })],
            [/\/__vibesquad\/providers\/usage(?:\?|$)/, (r) => r.fulfill({ json: h.usage })],
          ],
        }),
        url: `${baseUrl}/?view=home`,
      });
      await page.getByText("Timeline promise map").first().waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(450);
      return { context, page };
    },

    decide: async (openPage, baseUrl) => {
      const d = decideData();
      const { context, page } = await openPage({
        label: "decide",
        contextOptions: { viewport: { width: WIDTH, height: HEIGHT }, colorScheme: "dark" },
        initScript: makeInitScript(),
        routeHandlers: baseRoutes({
          decisions: d.decisions,
          extra: [
            [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: d.logs })],
            [/\/__vibesquad\/proposals(?:\/pending)?(?:\?|$)/, (r) => r.fulfill({
              json: {
                ok: true,
                items: [{
                  teamId: "vibesquad", laneId: "ui", authorizationState: "none",
                  proposal: { id: "prop-1", title: "Compact Timeline Cards", summary: "Tighter feature rows on Timeline.", status: "open", revision: 1, promise: { kind: "explore", curiosity: "Tighter feature rows on Timeline.", spendingLimit: { maxUsd: 4 } } },
                }],
              },
            })],
          ],
        }),
        url: `${baseUrl}/?team=vibesquad&view=decisions`,
      });
      await page.getByText("Enable the 120ms parry buffer").first().waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(450);
      return { context, page };
    },

    "feature-page": async (openPage, baseUrl) => {
      const fp = featurePlanData();
      const { context, page } = await openPage({
        label: "feature-page",
        contextOptions: { viewport: { width: WIDTH, height: HEIGHT }, colorScheme: "dark", reducedMotion: "reduce" },
        initScript: makeInitScript(),
        routeHandlers: baseRoutes({
          extra: [
            [/\/__vibesquad\/proposals\/find(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, laneId: "ui", authorizationState: "authorized", proposal: fp.proposal } })],
            [/\/__vibesquad\/scheduler\/status(?:\?|$)/, (r) => r.fulfill({
              json: {
                ok: true,
                projects: { vibesquad: { waveNumber: 4 } },
                work: fp.work5,
                laneNext: {},
                promises: [fp.promise],
                history: { units: [], total: 0 },
              },
            })],
          ],
        }),
        url: `${baseUrl}/?team=vibesquad&focus=1&agent=${encodeURIComponent("feature:work:p-1")}`,
      });
      const pic = page.getByTestId("fd-plan-picture");
      await pic.waitFor({ state: "visible", timeout: 20_000 });
      // Select piece 4 to highlight its links and plan line
      await pic.getByTestId("fd-plan-node-3").click();
      await page.waitForTimeout(350);
      return { context, page };
    },

    conference: async (openPage, baseUrl) => {
      const conf = conferenceData();
      const { context, page } = await openPage({
        label: "conference",
        contextOptions: { viewport: { width: WIDTH, height: HEIGHT }, colorScheme: "dark" },
        initScript: makeInitScript(),
        routeHandlers: baseRoutes({
          extra: [
            [/\/__vibesquad\/council\/seats/, (r) => r.fulfill({ json: { ok: true, seats: conf.seats } })],
            [/\/__vibesquad\/conference\/rooms/, (r) => {
              const pathname = new URL(r.request().url()).pathname;
              if (pathname.endsWith("/conference/rooms")) {
                return r.fulfill({ json: { ok: true, rooms: [{ id: conf.room.id, title: conf.room.title }] } });
              }
              return r.fulfill({ json: { ok: true, room: conf.room } });
            }],
          ],
        }),
        url: `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Aconference`,
      });
      await page.getByText("Harbor Loop").first().waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(450);
      return { context, page };
    },

    wireframe: async (openPage, baseUrl) => {
      const u = usageData();
      const artifacts = new Map();
      const { context, page } = await openPage({
        label: "wireframe",
        contextOptions: { viewport: { width: WIDTH, height: HEIGHT }, colorScheme: "dark" },
        initScript: makeInitScript({ freezeDate: false }), // wireframeLiveCapture.settled() polls real Date.now()
        routeHandlers: baseRoutes({
          extra: [
            [/\/__vibesquad\/providers\/usage/, (r) => r.fulfill({ json: u.usage })],
            [/\/__vibesquad\/scheduler\//, (r) => r.fulfill({ json: { ok: true, ...u.scheduler, events: [], pending: {} } })],
            [/\/__vibesquad\/mock-artifacts/, (route) => {
              const url = new URL(route.request().url());
              const method = route.request().method();
              const rest = url.pathname.slice("/__vibesquad/mock-artifacts".length);
              if (rest === "/screens") return route.fulfill({ json: { ok: true, screens: [] } });
              if (rest === "" && method === "POST") {
                const body = route.request().postDataJSON();
                const id = `ma_usage_${artifacts.size + 1}`;
                const row = { version: 1, title: body.title ?? null, createdAt: new Date().toISOString(), createdBy: "import", note: null, file: `/data/mock-artifacts/${id}/v1.html`, html: body.html };
                artifacts.set(id, row);
                return route.fulfill({ json: { ok: true, artifactId: id, version: 1 } });
              }
              const listMatch = /^\/([^/]+)\/versions$/.exec(rest);
              if (listMatch && artifacts.has(listMatch[1])) {
                const { html: _h, ...meta } = artifacts.get(listMatch[1]);
                return route.fulfill({ json: { ok: true, versions: [meta] } });
              }
              const itemMatch = /^\/([^/]+)$/.exec(rest);
              if (itemMatch && artifacts.has(itemMatch[1])) {
                return route.fulfill({ json: { ok: true, ...artifacts.get(itemMatch[1]) } });
              }
              return route.fulfill({ status: 404, json: { ok: false } });
            }],
          ],
        }),
        url: `${baseUrl}/?team=vibesquad`,
      });
      const strip = page.getByTestId("shell-v2-station-strip");
      await strip.locator('[data-station-id="wireframe"]').first().click();
      await page.getByTestId("wireframe-unified").waitFor({ state: "visible", timeout: 20_000 });
      await page.getByTestId("wfl-live-usage").waitFor({ state: "visible", timeout: 20_000 });
      await page.getByTestId("wfl-live-usage").click();
      await page.getByTestId("wfl-riff").filter({ visible: true }).waitFor({ timeout: 25_000 });
      await page.getByTestId("wfl-to-make").click();
      await page.getByTestId("wfl-pick-1").click();
      await page.getByTestId("wfl-to-implement").click();
      await page.getByTestId("wfl-implement").filter({ visible: true }).waitFor({ timeout: 15_000 });
      await page.getByTestId("wfl-build").click();
      await page.getByText("The build request is in the chat box.", { exact: false }).waitFor({ timeout: 10_000 });
      await page.getByTestId("wfl-recapture").click();
      await page.waitForFunction(() => !document.querySelector(".wfl-capturing") && Boolean(document.querySelector('[data-testid="wfl-review"]')), null, { timeout: 25_000 });
      await page.getByTestId("wfl-review").waitFor({ state: "visible" });
      await page.waitForTimeout(350);
      return { context, page };
    },

    blueprint: async (openPage, baseUrl) => {
      const graph = blueprintGraph(cwd);
      const { context, page } = await openPage({
        label: "blueprint",
        contextOptions: { viewport: { width: WIDTH, height: HEIGHT }, colorScheme: "dark" },
        initScript: makeInitScript(),
        routeHandlers: baseRoutes({
          extra: [
            [/\/__vibesquad\/blueprint\/graph/, (r) => r.fulfill({ json: graph })],
            [/\/__vibesquad\/mock-artifacts\/screens/, (r) => r.fulfill({ json: { ok: true, screens: [] } })],
            [/\/__vibesquad\/files(?:\?|$)/, (r) => r.fulfill({ json: { cwd, files: [], truncated: false } })],
          ],
        }),
        url: `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Ablueprint`,
      });
      const root = page.getByTestId("blueprint-view");
      const darkroomNode = root.locator(".bp-node").filter({ has: page.locator("strong", { hasText: /^Darkroom$/ }) });
      await darkroomNode.waitFor({ state: "visible", timeout: 20_000 });
      await darkroomNode.click();
      await root.locator(".bp-mock-inspector").getByRole("button", { name: "Open screen", exact: true }).waitFor({ state: "visible" });
      await page.waitForTimeout(350);
      return { context, page };
    },

    darkroom: async (openPage, baseUrl) => {
      const dr = darkroomData();
      const { context, page } = await openPage({
        label: "darkroom",
        contextOptions: { viewport: { width: WIDTH, height: HEIGHT }, colorScheme: "dark" },
        initScript: makeInitScript(),
        routeHandlers: baseRoutes({
          extra: [
            [/\/__vibesquad\/files(?:\?|$)/, (r) => r.fulfill({ json: { cwd: "/workspace/project", files: [], truncated: false } })],
            [/\/__vibesquad\/darkroom\/generated/, (r) => r.fulfill({ json: { items: dr.items, counts: { generated: dr.items.length, scratch: 0, repoScratch: 0 }, truncated: false } })],
            [/\/__vibesquad\/fs\/read/, (r) => {
              const p = new URL(r.request().url()).searchParams.get("path");
              if (p === "art/darkroom-board.json") return r.fulfill({ json: { slots: dr.slots } });
              return r.fulfill({ status: 404, json: { error: "not found" } });
            }],
            [/\/__vibesquad\/darkroom\/asset/, (r) => {
              const p = new URL(r.request().url()).searchParams.get("path");
              const body = dr.pngByPath.get(p) ?? dr.pngByPath.get("art/harbor/guide_clerk.png");
              return r.fulfill({ contentType: "image/png", body });
            }],
          ],
        }),
        url: `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Adarkroom`,
      });
      await page.locator(".dr-mock-root").waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForFunction(() => [...document.querySelectorAll(".dr-mock-tile-stage img, .dr-mock-take img")].every((img) => img.complete && img.naturalWidth > 0));
      const places = page.getByRole("toolbar", { name: "Places" });
      await places.getByRole("button", { name: "Harbor", exact: true }).click();
      const shed = page.locator(".dr-mock-tile", { hasText: "Signal Shed" });
      await shed.waitFor({ state: "visible", timeout: 20_000 });
      await shed.click();
      await page.waitForTimeout(450);
      return { context, page };
    },

    gallery: async (openPage, baseUrl) => {
      const dr = darkroomData();
      const kept = dr.items.filter((i) => i.verdict === "PASS").slice(0, 4);
      const { context, page } = await openPage({
        label: "gallery",
        contextOptions: { viewport: { width: WIDTH, height: HEIGHT }, colorScheme: "dark" },
        initScript: makeInitScript(),
        routeHandlers: baseRoutes({
          extra: [
            [/\/__vibesquad\/darkroom\/generated/, (r) => r.fulfill({ json: { items: kept, counts: { generated: kept.length, scratch: 0, repoScratch: 0 }, truncated: false } })],
            [/\/__vibesquad\/darkroom\/asset/, (r) => {
              const p = new URL(r.request().url()).searchParams.get("path");
              const body = dr.pngByPath.get(p) ?? dr.pngByPath.get("art/harbor/guide_clerk.png");
              return r.fulfill({ contentType: "image/png", body });
            }],
          ],
        }),
        url: `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Agallery`,
      });
      const body = page.getByTestId("station-gallery-body");
      await body.locator(".sg-mock-cast-item").first().waitFor({ state: "visible", timeout: 20_000 });
      const leadCard = body.locator('.sg-mock-cast-item[data-tag="Mascot: Lead"]');
      await leadCard.locator(".sg-mock-cast-btn").click();
      const picker = page.getByTestId("gallery-role-picker");
      await picker.waitFor({ state: "visible" });
      await picker.getByRole("radio", { name: /Look 3/ }).click();
      await page.waitForTimeout(350);
      return { context, page };
    },

    storybook: async (openPage, baseUrl) => {
      const snapshot = storybookSnapshot();
      const { context, page } = await openPage({
        label: "storybook",
        contextOptions: { viewport: { width: WIDTH, height: HEIGHT }, colorScheme: "dark" },
        initScript: makeInitScript(),
        routeHandlers: baseRoutes({
          extra: [
            [/\/api\/storybook\/[^/]+\/changes/, (r) => r.fulfill({ json: { available: false, count: 0, entries: [], truncated: false } })],
            [/\/api\/storybook\/[^/]+\/suggestions/, (r) => r.fulfill({ json: { exists: false, suggestions: [], dismissed: [] } })],
            [/\/api\/storybook\/[^/]+\/marks/, (r) => r.fulfill({ json: { exists: false, marks: {} } })],
            [/\/api\/storybook\/[^/]+$/, (r) => r.fulfill({ json: snapshot })],
          ],
        }),
        url: `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Astorybook`,
      });
      await page.getByText("Night arrival").first().waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(450);
      return { context, page };
    },

    try: async (openPage, baseUrl) => {
      const builds = [
        { kind: "version", versionId: "pv_trybuild42", label: "Parry build 42", status: "ready", createdAt: iso(FIXED_NOW - 12 * MIN), href: `${baseUrl}/try-preview-42`, verdicts: [] },
        { kind: "version", versionId: "pv_trybuild41", label: "Parry build 41", status: "ready", createdAt: iso(FIXED_NOW - 5 * 3600_000), href: `${baseUrl}/try-preview-41`, verdicts: [] },
      ];
      const cards = [
        {
          id: "ib-m1", teamId: "vibesquad", source: "owner-playtest", intent: "apply", status: "inbox",
          text: "[Owner playtest]\nSpark glow reads great during the parry window.\n\n**Telemetry**\n{}",
          createdAt: iso(FIXED_NOW - 5 * MIN),
          telemetry: { versionId: "pv_trybuild42", bucket: "keep", mark: { shape: "circle", from: { x: 0.42, y: 0.31 }, to: { x: 0.58, y: 0.54 }, at: 26, session: "cur", versionId: "pv_trybuild42" } },
        },
        {
          id: "ib-m2", teamId: "vibesquad", source: "owner-playtest", intent: "note", status: "inbox",
          text: "[Owner playtest]\nRaise the rival health bar contrast slightly.\n\n**Telemetry**\n{}",
          createdAt: iso(FIXED_NOW - 2 * MIN),
          telemetry: { versionId: "pv_trybuild42", bucket: "change", mark: { shape: "arrow", from: { x: 0.68, y: 0.14 }, to: { x: 0.78, y: 0.06 }, at: 38, session: "cur", versionId: "pv_trybuild42" } },
        },
      ];
      const { context, page } = await openPage({
        label: "try",
        contextOptions: { viewport: { width: WIDTH, height: HEIGHT }, colorScheme: "dark" },
        initScript: makeInitScript(),
        routeHandlers: baseRoutes({
          extra: [
            [/\/try-preview-\d+$/, (r) => r.fulfill({ contentType: "text/html", body: tryPreviewHtml() })],
            [/\/__vibesquad\/return(?:\?|$)/, (r) => r.fulfill({
              json: {
                projects: [{
                  projectId: "vibesquad",
                  playable: builds,
                  changes: [{ label: "Try", entries: [
                    { kind: "merge", at: iso(FIXED_NOW - 25 * MIN), text: "Longer parry window" },
                    { kind: "merge", at: iso(FIXED_NOW - 55 * MIN), text: "Softer landing sound" },
                  ] }],
                }],
              },
            })],
            [/\/__vibesquad\/inbox(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cards } })],
          ],
        }),
        url: `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atry`,
      });
      const monitor = page.getByTestId("shell-v2-try-monitor");
      await monitor.waitFor({ state: "visible", timeout: 20_000 });
      await monitor.locator("iframe").first().waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(550);
      return { context, page };
    },

    usage: async (openPage, baseUrl) => {
      const u = usageData();
      const { context, page } = await openPage({
        label: "usage",
        contextOptions: { viewport: { width: WIDTH, height: HEIGHT }, colorScheme: "dark" },
        initScript: makeInitScript(),
        routeHandlers: baseRoutes({
          extra: [
            [/\/__vibesquad\/providers\/usage/, (r) => r.fulfill({ json: u.usage })],
            [/\/__vibesquad\/scheduler\//, (r) => r.fulfill({ json: { ok: true, ...u.scheduler, events: [], pending: {} } })],
          ],
        }),
        url: `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Ausage`,
      });
      await page.getByText("Alpha").first().waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(450);
      return { context, page };
    },

    release: async (openPage, baseUrl) => {
      const rel = releaseData();
      const { context, page } = await openPage({
        label: "release",
        contextOptions: { viewport: { width: WIDTH, height: HEIGHT }, colorScheme: "dark" },
        initScript: makeInitScript(),
        routeHandlers: baseRoutes({
          teams: rel.teams,
          decisions: rel.decisions,
          extra: [
            [/\/__vibesquad\/log(?:\?|$)/, (r) => r.fulfill({ json: rel.logEntries })],
            [/\/__vibesquad\/git\//, (r) => r.fulfill({ json: { baseRef: "origin/master", commit: "a1b2c3d4e5f6" } })],
            [/\/__vibesquad\/brainstorm-summary/, (r) => r.fulfill({ json: { cwd: "/workspace/project" } })],
            [/\/__vibesquad\/files(?:\?|$)/, (r) => r.fulfill({ json: { ok: true, cwd: "/workspace/project", files: [], truncated: false } })],
            [/\/__vibesquad\/fs\/list/, (r) => r.fulfill({
              json: { ok: true, entries: Object.keys(rel.records).map((name) => ({ name, path: `docs/releases/${name}`, kind: "file" })) },
            })],
            [/\/__vibesquad\/fs\/read/, (r) => {
              const name = path.basename(new URL(r.request().url()).searchParams.get("path") ?? "");
              return rel.records[name]
                ? r.fulfill({ contentType: "text/markdown", body: rel.records[name] })
                : r.fulfill({ status: 404, json: { ok: false, error: "not found" } });
            }],
          ],
        }),
        url: `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Arelease`,
      });
      await page.getByTestId("release-station").waitFor({ state: "visible", timeout: 20_000 });
      await page.getByText("0.5.0 beta 1").first().waitFor({ state: "visible", timeout: 20_000 });
      await page.waitForTimeout(450);
      return { context, page };
    },

    timeline: async (openPage, baseUrl) => {
      const payload = loadPromisePayload();
      const { context, page } = await openPage({
        label: "timeline",
        contextOptions: { viewport: { width: WIDTH, height: HEIGHT }, colorScheme: "dark" },
        initScript: makeInitScript({ extra: `localStorage.setItem("vs.timeline.promiseView.v1", "map");` }),
        routeHandlers: baseRoutes({
          extra: [
            [/\/__vibesquad\/timeline-promises(?:\?|$)/, (r) => r.fulfill({ json: payload })],
          ],
        }),
        url: `${baseUrl}/?team=vibesquad&focus=1&agent=station%3Atimeline`,
      });
      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      // Wait for all thumbnail images inside the Map to finish decoding
      await page.evaluate(async () => {
        const imgs = [...document.querySelectorAll(".pv-map-view img")];
        await Promise.all(imgs.map((img) => (img.complete ? null : new Promise((res) => { img.onload = img.onerror = res; }))));
      });
      await page.waitForTimeout(400);
      return { context, page };
    },
  };
}

function encodeWebpUnderBudget(pngPath, webpPath, maxBytes = MAX_SINGLE_BYTES) {
  const py = `
import os, sys
from PIL import Image
src, dst, max_b = sys.argv[1], sys.argv[2], int(sys.argv[3])
im = Image.open(src).convert("RGB")
assert im.size == (${WIDTH}, ${HEIGHT}), f"unexpected size {im.size}"
for q in (74, 68, 62, 56, 50, 44, 38):
    im.save(dst, "WEBP", quality=q, method=6)
    size = os.path.getsize(dst)
    if size <= max_b:
        print(f"{q} {size}")
        break
else:
    print(f"38 {os.path.getsize(dst)}")
`;
  const res = spawnSync("python3", ["-c", py, pngPath, webpPath, String(maxBytes)], { encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`WebP encode failed for ${path.basename(webpPath)}: ${res.stderr || res.stdout}`);
  }
  const [quality, size] = res.stdout.trim().split(/\s+/).map(Number);
  return { quality, size };
}

async function main() {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(
      "Usage: node scripts/capture-promise-pictures.mjs [--only=part1,part2]\n" +
      "Retakes Timeline promise part pictures into public/ui/promise/<part>.webp (1600x900).\n" +
      "Note: calls ensureDist(), which rebuilds dist/ if missing, stale, or UI_OVERLAP_REBUILD is set.",
    );
    return;
  }

  const pw = resolvePlaywright({ npx: true });
  const exe = findBrowser();
  if (!pw || !exe) {
    console.error("Missing Playwright or Chromium browser:", { pw: Boolean(pw), exe });
    process.exit(1);
  }

  const targets = ONLY.size ? CAPTURE_ORDER.filter((id) => ONLY.has(id)) : CAPTURE_ORDER;
  if (!targets.length) {
    console.error("No matching targets for --only=", [...ONLY].join(","));
    process.exit(1);
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.mkdirSync(TMP_BASE, { recursive: true });
  const tmpDir = fs.mkdtempSync(path.join(TMP_BASE, "run-"));

  const results = [];
  try {
    console.log("Ensuring dist/ is up to date (rebuilds dist/ if missing, stale, or UI_OVERLAP_REBUILD is set)...");
    await ensureDist();
    const recipes = makeRecipes(tmpDir, tmpDir);
    await withBrowserSession({ chromium: pw.chromium, exe, serve: serveDistWithPromiseWebp }, async ({ baseUrl, openPage }) => {
      const openCleanPage = (opts) => openPage({ routes: null, ...opts });
      for (const partId of targets) {
        const { context, page } = await recipes[partId](openCleanPage, baseUrl);
        const fonts = await verifyFontsLoaded(page, partId);
        const pngPath = path.join(tmpDir, `${partId}.png`);
        const webpPath = path.join(OUT_DIR, `${partId}.webp`);
        await page.screenshot({ path: pngPath, fullPage: false, animations: "disabled" });
        await context.close();
        const { quality, size } = encodeWebpUnderBudget(pngPath, webpPath);
        results.push({ partId, quality, size, fonts });
        console.log(`Captured ${partId}.webp  ${WIDTH}x${HEIGHT}  q=${quality}  ${(size / 1024).toFixed(1)} KB  fonts=[${fonts.join(", ")}]`);
      }
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  const totalBytes = fs.readdirSync(OUT_DIR)
    .filter((f) => f.endsWith(".webp"))
    .reduce((sum, f) => sum + fs.statSync(path.join(OUT_DIR, f)).size, 0);
  console.log(`Total across public/ui/promise/*.webp: ${(totalBytes / 1024).toFixed(1)} KB (${(totalBytes / (1024 * 1024)).toFixed(2)} MB)`);
  if (totalBytes > MAX_TOTAL_BYTES) {
    console.warn(`WARNING: total exceeds ${(MAX_TOTAL_BYTES / (1024 * 1024)).toFixed(2)} MB target`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
