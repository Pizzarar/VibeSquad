import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { handleDarkroomAssets, resetDarkroomCache } from "../server/darkroom-assets.mjs";
import { ADE_GATED_READ_PATHS } from "../server/file-search.mjs";

const temp = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "darkroom-"));
process.env.VIBESQUAD_HOME = temp;
test.after(() => rmSync(temp, { recursive: true, force: true }));

const prefix = "/__vibesquad/darkroom/";
const project = "Game-2.0";
const bytes = Buffer.from([0x89, 0x50, 0, 255, 0x47]);
function put(file, data = bytes) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return file;
}

async function serve(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return (path, options) => fetch("http://127.0.0.1:" + server.address().port + prefix + path, options);
}

async function fixture(t) {
  const home = mkdtempSync(join(temp, "home-"));
  const cwd = join(home, "repo");
  mkdirSync(cwd);
  const generated = join(home, "generated", project);
  const scratch = join(home, "scratch", project);
  const repo = join(cwd, "scratch");
  const sendJson = (res, status, value) => res.writeHead(status).end(JSON.stringify(value));
  const get = await serve(t, (req, res) => handleDarkroomAssets(req, res, [cwd], sendJson, { vibesquadHome: home }));
  const query = (extra) => new URLSearchParams({ project, cwd, ...extra });
  const index = async (extra) => {
    const response = await get("generated?" + query(extra));
    assert.equal(response.status, 200);
    return response.json();
  };
  const asset = (path, source = "generated", extra) => get("asset?" + query({ path, source, ...extra }));
  return { home, cwd, generated, scratch, repo, get, query, index, asset };
}

test("middleware gates both routes, and owner requests reach the Darkroom handlers", async (t) => {
  const { createVibesquadMiddleware, isGatedRead } = await import("../server/vibesquad-api.mjs");
  const { ownerHeaders } = await import("./helpers/local-owner.mjs");
  const cwd = join(import.meta.dirname, "..");
  const get = await serve(t, createVibesquadMiddleware(cwd));
  put(join(temp, "generated", project, "test.png"));
  for (const endpoint of ["generated", "asset"]) {
    const path = prefix + endpoint;
    assert.ok(ADE_GATED_READ_PATHS.includes(path));
    assert.equal(isGatedRead(path, path), true);
    const url = endpoint + "?" + new URLSearchParams({ cwd, project, source: "generated", path: "test.png" });
    const anon = await get(url);
    assert.equal(anon.status, 403);
    assert.equal((await anon.json()).readOnly, true);
    const owner = await get(url, { headers: ownerHeaders() });
    assert.equal(owner.status, 200);
    if (endpoint === "generated") assert.equal((await owner.json()).counts.generated, 1);
    else assert.deepEqual(Buffer.from(await owner.arrayBuffer()), bytes);
  }
});

test("manifest entries match the full unit-relative path, last duplicate wins, gallery stays separate", async (t) => {
  const { generated, index } = await fixture(t);
  const dir = join(generated, "art", "cast");
  for (const file of ["r1/a.png", "r2/a.png", "gallery.png", "loose.png"]) put(join(dir, file));
  const second = {
    round: 2, kind: "cast", tags: ["eye"], prompt: "blue", agent: "rn-1", provider: "artist",
    model: "ink", verdict: "PASS", palette: "ocean", promotedTo: "art/a.png", ts: "2026-01-02T00:00:00Z",
  };
  put(join(dir, "manifest.json"), JSON.stringify({
    unit: "cast", lane: "art", kind: "other", extra: true,
    entries: [
      null, { file: 12 }, { file: "r1/a.png", round: 1, verdict: "FAIL", canonPath: "old.png", kind: null },
      { file: "r2/a.png", verdict: "WIP", old: true },
      { file: "./r2\\a.png", ...second, canonPath: "ignored", unknown: true },
      { file: "gallery.png", prompt: "ignore me" },
    ],
  }));
  put(join(generated, "art", "bad", "manifest.json"), "{");
  put(join(generated, "art", "bad", "r1", "a.png"));
  const { items, counts, truncated } = await index();
  assert.deepEqual(counts, { generated: 5, scratch: 0, repoScratch: 0 });
  assert.equal(truncated, false);
  const find = (path) => items.find((item) => item.path === "art/" + path);
  const first = find("cast/r1/a.png");
  assert.equal(first.verdict, "FAIL");
  assert.equal(first.round, 1);
  assert.equal(first.kind, "other");
  assert.equal(first.promotedTo, "old.png");
  assert.equal(first.prompt, undefined);
  const r2 = find("cast/r2/a.png");
  assert.deepEqual(r2, {
    source: "generated", lane: "art", unit: "cast", path: "art/cast/r2/a.png", file: "r2/a.png",
    name: "a.png", ext: "png", size: bytes.length, modifiedAt: r2.modifiedAt, ...second,
  });
  for (const path of ["cast/gallery.png", "cast/loose.png", "bad/r1/a.png"]) {
    const item = find(path);
    assert.equal(item.lane, "art");
    assert.equal(item.unit, path.split("/")[0]);
    assert.equal(item.prompt, undefined);
    assert.equal(item.round, undefined);
  }
});

test("scratch sources backfill by unit, sorted across roots, with scoped cache and reset", async (t) => {
  const { index, generated, scratch, repo, asset } = await fixture(t);
  assert.deepEqual((await index()).items, []);
  utimesSync(put(join(generated, "a.png")), 1, 1);
  utimesSync(put(join(scratch, "draft", "r1", "b.JPG")), 2, 2);
  utimesSync(put(join(repo, "shots", "c.mp4")), 3, 3);
  assert.deepEqual((await index()).items, []);
  assert.equal((await index({ project: "other" })).counts.repoScratch, 1);
  resetDarkroomCache();
  const { items, counts } = await index();
  assert.deepEqual(counts, { generated: 1, scratch: 1, repoScratch: 1 });
  assert.deepEqual(items.map(({ source, unit, ext }) => [source, unit, ext]), [
    ["repo-scratch", "shots", "mp4"], ["scratch", "draft", "jpg"], ["generated", undefined, "png"],
  ]);
  for (const item of items) {
    const response = await asset(item.path, item.source);
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
});

test("cached results expire after 30 seconds", async (t) => {
  const { generated, index } = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  assert.deepEqual((await index()).items, []);
  put(join(generated, "new.png"));
  now += 29_999;
  assert.deepEqual((await index()).items, []);
  now++;
  assert.equal((await index()).items[0].path, "new.png");
});

test("both routes reject invalid project, cwd, method and unrecognized source", async (t) => {
  const { get, query, home, asset, index } = await fixture(t);
  await index();
  for (const route of ["generated", "asset"]) {
    const request = (extra, method) => get(route + "?" + query({ source: "scratch", path: "a.png", ...extra }), { method });
    for (const value of ["", " ", ".", "..", ".trash", ".registry", ".hidden", "../other", "a/b", "a\\b", "x\0", "a\nb", "C:"]) {
      assert.equal((await request({ project: value })).status, 400, JSON.stringify(value));
    }
    assert.equal((await request({ cwd: home })).status, 403);
    assert.equal((await request({ cwd: "" })).status, 400);
    assert.equal((await request({}, "POST")).status, 405);
  }
  for (const source of ["", "other", "constructor", "__proto__", "../scratch"]) {
    assert.equal((await asset("a.png", source)).status, 400);
  }
});

test("walk and read exclude private directories, traversal, non-media and directories named like files", async (t) => {
  const { generated, index, asset, get, query } = await fixture(t);
  const denied = [".env", "token.txt", "data.json", "manifest.json", "a.html", "doc.pdf", "a.png.json",
    ".registry/a.png", "x/.trash/a.png", "x/.git/a.png", "node_modules/a.png"];
  for (const file of denied) put(join(generated, file));
  mkdirSync(join(generated, "dir.png"));
  assert.deepEqual((await index()).items, []);
  for (const file of [...denied, "dir.png", "../a.png", "x/../a.png", "..\\a.png", "x\\a.png", "/a.png", "C:/a.png", "x\0.png"]) {
    assert.equal((await asset(file)).status, 403, file);
  }
  assert.equal((await get("asset?" + query({ source: "generated" }) + "&path=%2e%2e%2fa.png")).status, 403);
  assert.equal((await asset("missing.png")).status, 404);
});

test("symlinks cannot redirect media, manifests, directories or source roots, even after indexing", async (t) => {
  const { home, generated, repo, index, asset } = await fixture(t);
  const sibling = generated + "2";
  const outside = put(join(sibling, "private.png"));
  const dir = join(generated, "lane", "unit");
  const valid = put(join(dir, "ok.png"));
  symlinkSync(outside, join(dir, "link.png"));
  symlinkSync(sibling, join(generated, "alias"), "dir");
  symlinkSync(sibling, join(home, "generated", "redirect"), "dir");
  symlinkSync(sibling, repo, "dir");
  symlinkSync(put(join(home, "outside.json"), '{"entries":[{"file":"ok.png","prompt":"private"}]}'), join(dir, "manifest.json"));
  const { items } = await index();
  assert.deepEqual(items.map((item) => item.path), ["lane/unit/ok.png"]);
  assert.equal(items[0].prompt, undefined);
  assert.equal((await asset("lane/unit/link.png")).status, 403);
  assert.equal((await asset("alias/private.png")).status, 403);
  assert.equal((await asset("private.png", "repo-scratch")).status, 403);
  assert.deepEqual((await index({ project: "redirect" })).items, []);
  assert.equal((await asset("private.png", "generated", { project: "redirect" })).status, 403);
  renameSync(valid, valid + ".old");
  symlinkSync(outside, valid);
  assert.equal((await asset(items[0].path)).status, 403);
});

test("media streams preserve bytes, MIME, size, timestamp and SVG sandbox headers", async (t) => {
  const { generated, asset, index } = await fixture(t);
  const types = {
    PNG: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
    svg: "image/svg+xml", ico: "image/x-icon", bmp: "image/bmp", mp3: "audio/mpeg", wav: "audio/wav",
    ogg: "audio/ogg", m4a: "audio/mp4", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
  };
  for (const [ext, mime] of Object.entries(types)) {
    const file = "preview." + ext;
    utimesSync(put(join(generated, file)), 1, 1);
    const response = await asset(file);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), mime);
    assert.equal(response.headers.get("x-vs-size"), String(bytes.length));
    assert.equal(response.headers.get("x-vs-modified"), "1970-01-01T00:00:01.000Z");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.match(response.headers.get("content-security-policy"), /sandbox; default-src 'none'/);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  }
  assert.equal((await index()).items.length, Object.keys(types).length);
});

test("oversized manifests report truncation without hiding the unit's media", async (t) => {
  const { generated, index } = await fixture(t);
  const dir = join(generated, "art", "large");
  put(join(dir, "manifest.json"), Buffer.alloc(4 * 1024 * 1024 + 1));
  put(join(dir, "a.png"));
  const result = await index();
  assert.equal(result.truncated, true);
  assert.equal(result.items[0].path, "art/large/a.png");
});

test("walk caps the combined index and reports truncation", async (t) => {
  const { generated, index } = await fixture(t);
  mkdirSync(generated, { recursive: true });
  for (let i = 0; i < 2001; i++) writeFileSync(join(generated, i + ".png"), "");
  const result = await index();
  assert.equal(result.truncated, true);
  assert.equal(result.items.length, 2000);
  assert.equal(result.counts.generated, 2000);
});
