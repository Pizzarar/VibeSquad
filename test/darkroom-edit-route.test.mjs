import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync,
  statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import pngjs from "pngjs";
import { getLocalToken, LOCAL_COOKIE } from "../server/auth.mjs";
import { getDarkroomQueueStats, handleDarkroomEdit, MAX_CONCURRENT_WORKERS } from "../server/darkroom-edit.mjs";

const { PNG } = pngjs;

const cacheTmpRoot = process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(cacheTmpRoot, { recursive: true });
const temp = mkdtempSync(join(cacheTmpRoot, "darkroom-edit-"));
process.env.VIBESQUAD_HOME = temp;
test.after(() => rmSync(temp, { recursive: true, force: true }));

const prefix = "/__vibesquad/darkroom/";

function makePng(width, height, fillFn) {
  const png = new PNG({ width, height });
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b, a] = fillFn(x, y);
      const off = (y * width + x) * 4;
      png.data[off] = r;
      png.data[off + 1] = g;
      png.data[off + 2] = b;
      png.data[off + 3] = a;
    }
  }
  return PNG.sync.write(png);
}

function readPixel(buf, x, y) {
  const png = PNG.sync.read(buf);
  const off = (y * png.width + x) * 4;
  return [png.data[off], png.data[off + 1], png.data[off + 2], png.data[off + 3]];
}

function put(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return file;
}

const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));

async function serve(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = "http://127.0.0.1:" + server.address().port + prefix;
  return (path, options) => fetch(base + path, options);
}

async function middlewareFixture(t) {
  const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
  const { ownerHeaders } = await import("./helpers/local-owner.mjs");
  const cwd = mkdtempSync(join(temp, "proj-"));
  const project = cwd.split(/[/\\]/).at(-1);
  const generated = join(temp, "generated", project);
  const scratch = join(temp, "scratch", project);
  const repoScratch = join(cwd, "scratch");
  const req = await serve(t, createVibesquadMiddleware(cwd));
  const headers = ownerHeaders({ "content-type": "application/json" });
  const post = (route, body, { owner = true, extraHeaders = {} } = {}) => req(route, {
    method: "POST",
    headers: owner ? { ...headers, ...extraHeaders } : { "content-type": "application/json", ...extraHeaders },
    body: typeof body === "string" ? body : JSON.stringify({ cwd, project, ...body }),
  });
  const index = async (extra) => {
    const response = await req("generated?" + new URLSearchParams({ cwd, project, ...extra }), { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  return { cwd, project, generated, scratch, repoScratch, req, post, index, headers };
}

async function directFixture(t, editOptions = {}) {
  const home = mkdtempSync(join(temp, "direct-"));
  const cwd = join(home, "repo");
  mkdirSync(cwd);
  const project = "SampleApp";
  const generated = join(home, "generated", project);
  const scratch = join(home, "scratch", project);
  const sendJson = (res, status, value) => {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
  const req = await serve(t, (r, res) =>
    handleDarkroomEdit(r, res, [cwd], sendJson, readBody, true, { vibesquadHome: home, ...editOptions }),
  );
  const post = (route, body) => req(route, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cwd, project, ...body }),
  });
  return { home, cwd, project, generated, scratch, post };
}

test("edit and slice require POST, owner proof, same-origin, and enforce body size limit", async (t) => {
  const { post, req, headers } = await middlewareFixture(t);
  const ownerCookie = `${LOCAL_COOKIE}=${createHash("sha256").update(`vs_local-cookie:${getLocalToken()}`).digest("hex")}`;
  for (const route of ["edit", "slice"]) {
    const anon = await post(route, {}, { owner: false });
    assert.equal(anon.status, 403);
    assert.equal((await anon.json()).readOnly, true);

    assert.equal((await req(route, { headers })).status, 405);
    assert.equal((await req(route, { headers, method: "PUT" })).status, 405);

    // Cross-site Origin header without valid same-origin proof is refused.
    const crossSite = await req(route, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://evil.example" },
      body: "{}",
    });
    assert.equal(crossSite.status, 403);

    // L1: Sanity-check owner cookie authenticates on its own (passes 403 auth, reaches 400 validation),
    // then prove that owner cookie + foreign Origin is refused with 403 cross-site.
    const cookieAuthed = await req(route, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: ownerCookie },
      body: "{}",
    });
    assert.equal(cookieAuthed.status, 400);

    const crossSiteWithCookie = await req(route, {
      method: "POST",
      headers: { "content-type": "application/json", cookie: ownerCookie, origin: "http://evil.example" },
      body: "{}",
    });
    assert.equal(crossSiteWithCookie.status, 403);

    // Oversized JSON body hits the existing MAX_BODY_BYTES 413 limit.
    const huge = JSON.stringify({ pad: "x".repeat(6 * 1024 * 1024) });
    const tooBig = await post(route, huge);
    assert.equal(tooBig.status, 413);
  }
});

test("crop, resize and cutout preserve original bytes/inode, write new take in generated, and group under same subject", async (t) => {
  const { generated, post, index } = await middlewareFixture(t);
  // 4x4 PNG: magenta border, green interior at (1..2, 1..2)
  const srcBytes = makePng(4, 4, (x, y) =>
    x >= 1 && x <= 2 && y >= 1 && y <= 2 ? [10, 200, 30, 255] : [255, 0, 255, 255],
  );
  const srcPath = "art/hero/r1/knight.png";
  const srcFile = put(join(generated, srcPath), srcBytes);
  put(join(generated, "art/hero/manifest.json"), JSON.stringify({
    lane: "art",
    unit: "hero",
    entries: [{ file: "r1/knight.png", kind: "sprite", verdict: "PASS", ts: "2026-01-01T00:00:00.000Z" }],
  }));
  const origStat = statSync(srcFile);

  // 1. Cutout magenta background
  const cutoutRes = await post("edit", {
    source: "generated",
    path: srcPath,
    op: "cutout",
    params: { color: "#ff00ff", tolerance: 0, edgeFlood: true },
  });
  assert.equal(cutoutRes.status, 200);
  const cutoutJson = await cutoutRes.json();
  assert.equal(cutoutJson.ok, true);
  assert.equal(cutoutJson.take.path, "art/hero/r1/knight_v2.png");
  assert.equal(cutoutJson.take.parentTake, "generated:art/hero/r1/knight.png");
  assert.equal(cutoutJson.take.verdict, "NEEDS_REVIEW");
  assert.deepEqual(cutoutJson.take.editOp, { op: "cutout", color: "#ff00ff", tolerance: 0, edgeFlood: true });
  assert.equal(cutoutJson.take.width, 4);
  assert.equal(cutoutJson.take.height, 4);

  // Original bytes and inode completely unchanged
  assert.equal(statSync(srcFile).ino, origStat.ino);
  assert.deepEqual(readFileSync(srcFile), srcBytes);

  // Check cutout pixels: border cleared, interior intact
  const v2Buf = readFileSync(join(generated, "art/hero/r1/knight_v2.png"));
  assert.deepEqual(readPixel(v2Buf, 0, 0), [0, 0, 0, 0]);
  assert.deepEqual(readPixel(v2Buf, 1, 1), [10, 200, 30, 255]);

  // 2. Crop the v2 take -> should produce v3
  const cropRes = await post("edit", {
    source: "generated",
    path: "art/hero/r1/knight_v2.png",
    op: "crop",
    params: { x: 1, y: 1, width: 2, height: 2 },
  });
  assert.equal(cropRes.status, 200);
  const cropJson = await cropRes.json();
  assert.equal(cropJson.take.path, "art/hero/r1/knight_v3.png");
  assert.equal(cropJson.take.width, 2);
  assert.equal(cropJson.take.height, 2);
  assert.equal(cropJson.take.parentTake, "generated:art/hero/r1/knight_v2.png");

  // 3. Resize v3 by 2x -> should produce v4 (4x4)
  const resizeRes = await post("edit", {
    source: "generated",
    path: "art/hero/r1/knight_v3.png",
    op: "resize",
    params: { scale: 2 },
  });
  assert.equal(resizeRes.status, 200);
  const resizeJson = await resizeRes.json();
  assert.equal(resizeJson.take.path, "art/hero/r1/knight_v4.png");
  assert.equal(resizeJson.take.width, 4);
  assert.equal(resizeJson.take.height, 4);

  // Check manifest preserves original entry and recorded all 3 new takes
  const manifest = readJson(join(generated, "art/hero/manifest.json"));
  assert.equal(manifest.entries.length, 4);
  assert.equal(manifest.entries[1].parentTake, "generated:art/hero/r1/knight.png");
  assert.equal(manifest.entries[1].verdict, "NEEDS_REVIEW");
  assert.equal(manifest.entries[1].kind, "sprite");
  assert.equal(manifest.entries[1].editOp.op, "cutout");

  // Check Darkroom index sees all 4 takes under unit "hero", newest first, same subject stem
  const idx = await index();
  const heroTakes = idx.items.filter((it) => it.unit === "hero");
  assert.equal(heroTakes.length, 4);
  assert.equal(heroTakes.find((it) => it.path === "art/hero/r1/knight_v2.png").verdict, "NEEDS_REVIEW");
  // Verify same subject grouping via subjectStem logic: knight.png and knight_v2..4.png all share stem "knight"
  const stems = new Set(heroTakes.map((it) => it.name.replace(/\.png$/i, "").replace(/_v\d+$/i, "")));
  assert.deepEqual([...stems], ["knight"]);
});

test("project and scratch sources write only into generated folder, never into project or scratch", async (t) => {
  const { cwd, generated, scratch, repoScratch, post } = await middlewareFixture(t);
  const img = makePng(4, 4, () => [80, 90, 100, 255]);
  const projFile = put(join(cwd, "assets/prop.png"), img);
  const scratchFile = put(join(scratch, "draft/prop.png"), img);
  const repoScratchFile = put(join(repoScratch, "shot/prop.png"), img);

  for (const [source, path, origFile] of [
    ["project", "assets/prop.png", projFile],
    ["scratch", "draft/prop.png", scratchFile],
    ["repo-scratch", "shot/prop.png", repoScratchFile],
  ]) {
    const beforeIno = statSync(origFile).ino;
    const res = await post("edit", {
      source,
      path,
      op: "crop",
      params: { x: 0, y: 0, width: 2, height: 2 },
    });
    assert.equal(res.status, 200, source);
    const body = await res.json();
    assert.equal(body.take.source, "generated");
    assert.equal(body.take.lane, "darkroom");
    assert.equal(body.take.unit, "edits");
    assert.equal(body.take.parentTake, `${source}:${path}`);
    assert.ok(existsSync(join(generated, body.take.path)));
    assert.equal(statSync(origFile).ino, beforeIno);
    assert.deepEqual(readFileSync(origFile), img);
  }

  // Nothing new created inside project assets/, scratch/draft/, or repo scratch/shot/
  assert.deepEqual(readdirSync(join(cwd, "assets")), ["prop.png"]);
  assert.deepEqual(readdirSync(join(scratch, "draft")), ["prop.png"]);
  assert.deepEqual(readdirSync(join(repoScratch, "shot")), ["prop.png"]);
});

test("refuses symlinks, traversal, .git, blocked segments, and redirected roots", async (t) => {
  const { cwd, generated, scratch, post } = await middlewareFixture(t);
  const img = makePng(2, 2, () => [1, 2, 3, 255]);
  const outside = put(join(temp, "outside-secret.png"), img);
  put(join(cwd, ".git/hook.png"), img);
  put(join(generated, "art/unit/ok.png"), img);
  symlinkSync(outside, join(generated, "art/unit/link.png"));
  symlinkSync(temp, join(generated, "alias"), "dir");
  symlinkSync(outside, join(cwd, "link-in-proj.png"));

  const badCases = [
    { source: "generated", path: "art/unit/link.png" },
    { source: "generated", path: "alias/outside-secret.png" },
    { source: "project", path: "link-in-proj.png" },
    { source: "project", path: ".git/hook.png" },
    { source: "project", path: "../outside-secret.png" },
    { source: "generated", path: "art/../outside-secret.png" },
    { source: "generated", path: "/etc/passwd.png" },
    { source: "generated", path: "art\\unit\\ok.png" },
    { source: "generated", path: ".trash/ok.png" },
    { source: "generated", path: ".registry/ok.png" },
    { source: "generated", path: "art/unit/manifest.json" },
    { source: "generated", path: "art/unit/ok.png", cwd: temp },
  ];

  for (const c of badCases) {
    const res = await post("edit", {
      op: "crop",
      params: { x: 0, y: 0, width: 1, height: 1 },
      ...c,
    });
    assert.ok([400, 403].includes(res.status), `expected 400/403 for ${JSON.stringify(c)}, got ${res.status}`);
  }

  // Redirected scratch root is refused
  mkdirSync(scratch, { recursive: true });
  renameSync(scratch, scratch + "-real");
  symlinkSync(cwd, scratch, "dir");
  const redirRes = await post("edit", {
    source: "scratch",
    path: "link-in-proj.png",
    op: "crop",
    params: { x: 0, y: 0, width: 1, height: 1 },
  });
  assert.equal(redirRes.status, 403);
});

test("concurrent edits on the same source never overwrite each other and both land in manifest", async (t) => {
  const { generated, post } = await middlewareFixture(t);
  const img = makePng(4, 4, (x, y) => [x * 50, y * 50, 100, 255]);
  put(join(generated, "art/duel/hero.png"), img);
  // Pre-seed hero_v2.png to also prove pre-existing files are never overwritten
  const sentinel = Buffer.from("sentinel-v2-untouched");
  put(join(generated, "art/duel/hero_v2.png"), sentinel);

  const [r1, r2] = await Promise.all([
    post("edit", { source: "generated", path: "art/duel/hero.png", op: "crop", params: { x: 0, y: 0, width: 2, height: 2 } }),
    post("edit", { source: "generated", path: "art/duel/hero.png", op: "crop", params: { x: 2, y: 2, width: 2, height: 2 } }),
  ]);
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  const j1 = await r1.json();
  const j2 = await r2.json();

  assert.notEqual(j1.take.path, j2.take.path);
  assert.deepEqual([j1.take.name, j2.take.name].sort(), ["hero_v3.png", "hero_v4.png"]);
  assert.deepEqual(readFileSync(join(generated, "art/duel/hero_v2.png")), sentinel);

  const manifest = readJson(join(generated, "art/duel/manifest.json"));
  assert.equal(manifest.entries.length, 2);
  assert.deepEqual(manifest.entries.map((e) => e.file).sort(), ["hero_v3.png", "hero_v4.png"]);
});

test("sprite sheet slice writes all non-empty cells and manifest entries atomically, and re-slicing uses a fresh batch", async (t) => {
  const { generated, post } = await middlewareFixture(t);
  // 4x4 sheet with 2x2 cells: cell (0,0)=red, (1,0)=empty, (0,1)=green, (1,1)=blue
  const sheet = makePng(4, 4, (x, y) => {
    if (x < 2 && y < 2) return [255, 0, 0, 255];
    if (x >= 2 && y < 2) return [0, 0, 0, 0];
    if (x < 2 && y >= 2) return [0, 255, 0, 255];
    return [0, 0, 255, 255];
  });
  const sheetFile = put(join(generated, "art/tiles/sheet.png"), sheet);
  const sheetIno = statSync(sheetFile).ino;

  const res = await post("slice", {
    source: "generated",
    path: "art/tiles/sheet.png",
    cols: 2,
    rows: 2,
    skipEmpty: true,
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.count, 3);
  assert.deepEqual(body.takes.map((tk) => tk.name), ["sheet_slice_01.png", "sheet_slice_02.png", "sheet_slice_03.png"]);
  assert.deepEqual(body.takes.map((tk) => [tk.row, tk.col]), [[0, 0], [1, 0], [1, 1]]);
  assert.equal(statSync(sheetFile).ino, sheetIno);
  assert.deepEqual(readFileSync(sheetFile), sheet);

  // Verify pixel colors of each slice
  assert.deepEqual(readPixel(readFileSync(join(generated, "art/tiles/sheet_slice_01.png")), 0, 0), [255, 0, 0, 255]);
  assert.deepEqual(readPixel(readFileSync(join(generated, "art/tiles/sheet_slice_02.png")), 0, 0), [0, 255, 0, 255]);
  assert.deepEqual(readPixel(readFileSync(join(generated, "art/tiles/sheet_slice_03.png")), 0, 0), [0, 0, 255, 255]);

  // Re-slicing allocates a fresh batch without overwriting the first batch
  const res2 = await post("slice", {
    source: "generated",
    path: "art/tiles/sheet.png",
    cellWidth: 2,
    cellHeight: 2,
    skipEmpty: false,
  });
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.equal(body2.count, 4);
  assert.deepEqual(body2.takes.map((tk) => tk.name), [
    "sheet_v2_slice_01.png", "sheet_v2_slice_02.png", "sheet_v2_slice_03.png", "sheet_v2_slice_04.png",
  ]);

  const manifest = readJson(join(generated, "art/tiles/manifest.json"));
  assert.equal(manifest.entries.length, 7);
});

test("slice failure halfway through writing or during manifest commit leaves zero stray files and intact manifest", async (t) => {
  // 1. Mid-write failure via injected hook
  const fx1 = await directFixture(t, {
    _onBeforeSliceWrite(index) {
      if (index === 2) throw new Error("simulated disk full");
    },
  });
  const sheet = makePng(4, 4, () => [200, 100, 50, 255]);
  put(join(fx1.generated, "art/fail/sheet.png"), sheet);
  const res1 = await fx1.post("slice", { source: "generated", path: "art/fail/sheet.png", cols: 2, rows: 2 });
  assert.equal(res1.status, 400);
  assert.deepEqual(readdirSync(join(fx1.generated, "art/fail")), ["sheet.png"]);

  // 2. Manifest commit failure (existing manifest near 4 MiB cap) rolls back all written slices
  const fx2 = await directFixture(t);
  put(join(fx2.generated, "art/bigm/sheet.png"), sheet);
  const hugeManifest = { lane: "art", unit: "bigm", entries: [], pad: "" };
  hugeManifest.pad = "x".repeat(4 * 1024 * 1024 - JSON.stringify(hugeManifest).length - 10);
  const manifestPath = put(join(fx2.generated, "art/bigm/manifest.json"), JSON.stringify(hugeManifest));
  const manifestBefore = readFileSync(manifestPath, "utf8");

  const res2 = await fx2.post("slice", { source: "generated", path: "art/bigm/sheet.png", cols: 2, rows: 2 });
  assert.equal(res2.status, 400);
  assert.deepEqual(readdirSync(join(fx2.generated, "art/bigm")).sort(), ["manifest.json", "sheet.png"]);
  assert.equal(readFileSync(manifestPath, "utf8"), manifestBefore);
});

test("enforces input size cap before decode, slice count cap, and total output size cap", async (t) => {
  // 1. Input size cap refused BEFORE decoding (non-PNG garbage > maxInputBytes returns 413, not 400)
  const fxInput = await directFixture(t, { maxInputBytes: 64 });
  put(join(fxInput.generated, "art/caps/big.png"), Buffer.alloc(128, 0x41));
  const rInput = await fxInput.post("edit", {
    source: "generated", path: "art/caps/big.png", op: "crop", params: { x: 0, y: 0, width: 1, height: 1 },
  });
  assert.equal(rInput.status, 413);
  assert.match((await rInput.json()).error, /maximum input size/i);

  // 2. Slice count cap (both skipEmpty=false and skipEmpty=true early-stop inside loop)
  const fxSlices = await directFixture(t, { maxSlices: 3 });
  put(join(fxSlices.generated, "art/caps/sheet.png"), makePng(4, 4, () => [10, 20, 30, 255]));
  const rSlices = await fxSlices.post("slice", {
    source: "generated", path: "art/caps/sheet.png", cols: 2, rows: 2,
  });
  assert.equal(rSlices.status, 400);
  assert.match((await rSlices.json()).error, /max 3/i);
  assert.deepEqual(readdirSync(join(fxSlices.generated, "art/caps")), ["sheet.png"]);

  // M1: skipEmpty=true with 4096 non-empty cells stops as soon as maxSlices is passed
  put(join(fxSlices.generated, "art/caps/grid4096.png"), makePng(64, 64, () => [10, 20, 30, 255]));
  const t0 = performance.now();
  const rSkipCap = await fxSlices.post("slice", {
    source: "generated", path: "art/caps/grid4096.png", cols: 64, rows: 64, skipEmpty: true,
  });
  assert.equal(rSkipCap.status, 400);
  assert.match((await rSkipCap.json()).error, /max 3/i);
  assert.ok(performance.now() - t0 < 2000, "skipEmpty slice cap should stop before encoding 4096 cells");
  assert.deepEqual(readdirSync(join(fxSlices.generated, "art/caps")).sort(), ["grid4096.png", "sheet.png"]);

  // 3. Total output size cap
  const fxOut = await directFixture(t, { maxTotalOutputBytes: 100 });
  put(join(fxOut.generated, "art/caps/sheet.png"), makePng(4, 4, () => [10, 20, 30, 255]));
  const rOut = await fxOut.post("slice", {
    source: "generated", path: "art/caps/sheet.png", cols: 2, rows: 2,
  });
  assert.equal(rOut.status, 413);
  assert.match((await rOut.json()).error, /maximum size/i);
  assert.deepEqual(readdirSync(join(fxOut.generated, "art/caps")), ["sheet.png"]);
});

test("bad pictures return plain error messages without crashing, and worker timeout returns 504", async (t) => {
  const { generated, post } = await middlewareFixture(t);

  // Corrupt / non-PNG / empty / oversized-IHDR PNGs
  put(join(generated, "art/bad/text.png"), Buffer.from("not a png at all"));
  put(join(generated, "art/bad/empty.png"), Buffer.alloc(0));
  // Valid PNG signature + IHDR claiming 9000x9000
  const oversizedHeader = makePng(2, 2, () => [0, 0, 0, 255]);
  oversizedHeader.writeUInt32BE(9000, 16);
  oversizedHeader.writeUInt32BE(9000, 20);
  put(join(generated, "art/bad/huge-dim.png"), oversizedHeader);

  for (const name of ["text.png", "empty.png", "huge-dim.png"]) {
    const res = await post("edit", {
      source: "generated",
      path: `art/bad/${name}`,
      op: "cutout",
      params: {},
    });
    assert.equal(res.status, 400, name);
    const body = await res.json();
    assert.equal(body.ok, false);
    assert.equal(typeof body.error, "string");
    assert.ok(body.error.length > 0 && !body.error.includes("\n"));
  }

  // Missing file returns 404
  const missing = await post("edit", {
    source: "generated",
    path: "art/bad/does-not-exist.png",
    op: "cutout",
    params: {},
  });
  assert.equal(missing.status, 404);

  // Worker timeout returns 504 cleanly and releases queue/worker slots after worker.terminate() (L2)
  const fxTimeout = await directFixture(t, { workerTimeoutMs: 1 });
  put(join(fxTimeout.generated, "art/slow/img.png"), makePng(64, 64, () => [255, 0, 255, 255]));
  const slowRes = await fxTimeout.post("edit", {
    source: "generated",
    path: "art/slow/img.png",
    op: "cutout",
    params: { color: "#ff00ff" },
  });
  assert.equal(slowRes.status, 504);
  assert.match((await slowRes.json()).error, /timed out/i);
  assert.deepEqual(getDarkroomQueueStats(), { activeWorkers: 0, waitingWorkers: 0, queuedProjects: 0 });
});

test("M2/L2: enforces process-wide worker cap (2), per-project 429 queue depth cap, and zero leaks on throw or timeout", async (t) => {
  assert.equal(MAX_CONCURRENT_WORKERS, 2);

  // 1. Process-wide worker cap (2) across 4 distinct projects running concurrently
  let maxObservedActive = 0;
  const home = mkdtempSync(join(temp, "workers-"));
  const cwd = join(home, "repo");
  mkdirSync(cwd);
  const sendJson = (res, status, value) => {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
  const req = await serve(t, (r, res) =>
    handleDarkroomEdit(r, res, [cwd], sendJson, readBody, true, {
      vibesquadHome: home,
      _onWorkerState({ phase, activeWorkers }) {
        if (phase === "start" && activeWorkers > maxObservedActive) {
          maxObservedActive = activeWorkers;
        }
      },
    }),
  );

  const img = makePng(32, 32, () => [255, 0, 255, 255]);
  const projects = ["ProjA", "ProjB", "ProjC", "ProjD"];
  for (const project of projects) {
    put(join(home, "generated", project, "art/w/img.png"), img);
  }
  const parallelResponses = await Promise.all(
    projects.map((project) =>
      req("edit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cwd,
          project,
          source: "generated",
          path: "art/w/img.png",
          op: "cutout",
          params: { color: "#ff00ff" },
        }),
      }),
    ),
  );
  for (const r of parallelResponses) assert.equal(r.status, 200);
  assert.ok(maxObservedActive >= 1 && maxObservedActive <= 2, `expected active workers <= 2, saw ${maxObservedActive}`);
  assert.deepEqual(getDarkroomQueueStats(), { activeWorkers: 0, waitingWorkers: 0, queuedProjects: 0 });

  // 2. Per-project queue depth limit returns 429 with a plain message
  const fxCap = await directFixture(t, { maxProjectQueueDepth: 2 });
  put(join(fxCap.generated, "art/q/img.png"), img);
  const burst = await Promise.all(
    Array.from({ length: 5 }, () =>
      fxCap.post("edit", {
        source: "generated",
        path: "art/q/img.png",
        op: "cutout",
        params: { color: "#ff00ff" },
      }),
    ),
  );
  const statuses = burst.map((r) => r.status);
  const rejected429 = burst.filter((r) => r.status === 429);
  assert.ok(rejected429.length >= 1, `expected at least one 429, got statuses ${JSON.stringify(statuses)}`);
  for (const r of rejected429) {
    const body = await r.json();
    assert.equal(body.ok, false);
    assert.match(body.error, /too many|queued/i);
    assert.ok(!body.error.includes("\n"));
  }
  assert.ok(statuses.includes(200), `expected queued requests to succeed, got ${JSON.stringify(statuses)}`);
  assert.deepEqual(getDarkroomQueueStats(), { activeWorkers: 0, waitingWorkers: 0, queuedProjects: 0 });

  // 3. No leak on throw: failing request does not block or leak the next queued request
  const [badRes, goodRes] = await Promise.all([
    fxCap.post("edit", {
      source: "generated",
      path: "art/q/img.png",
      op: "crop",
      params: { x: 999, y: 0, width: 1, height: 1 },
    }),
    fxCap.post("edit", {
      source: "generated",
      path: "art/q/img.png",
      op: "crop",
      params: { x: 0, y: 0, width: 4, height: 4 },
    }),
  ]);
  assert.equal(badRes.status, 400);
  assert.equal(goodRes.status, 200);
  assert.deepEqual(getDarkroomQueueStats(), { activeWorkers: 0, waitingWorkers: 0, queuedProjects: 0 });

  // 4. No leak on timeout: timed-out request awaits worker.terminate() and allows a follow-up request
  let timeoutMs = 1;
  const reqToggle = await serve(t, (r, res) =>
    handleDarkroomEdit(r, res, [cwd], sendJson, readBody, true, {
      vibesquadHome: home,
      workerTimeoutMs: timeoutMs,
      maxProjectQueueDepth: 2,
    }),
  );
  const timedOut = await reqToggle("edit", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      cwd,
      project: "ProjA",
      source: "generated",
      path: "art/w/img.png",
      op: "cutout",
      params: { color: "#ff00ff" },
    }),
  });
  assert.equal(timedOut.status, 504);
  assert.deepEqual(getDarkroomQueueStats(), { activeWorkers: 0, waitingWorkers: 0, queuedProjects: 0 });

  timeoutMs = 30_000;
  const recovered = await reqToggle("edit", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      cwd,
      project: "ProjA",
      source: "generated",
      path: "art/w/img.png",
      op: "crop",
      params: { x: 0, y: 0, width: 4, height: 4 },
    }),
  });
  assert.equal(recovered.status, 200);
  assert.deepEqual(getDarkroomQueueStats(), { activeWorkers: 0, waitingWorkers: 0, queuedProjects: 0 });
});
