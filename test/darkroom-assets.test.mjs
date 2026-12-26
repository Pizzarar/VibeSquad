import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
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
  assert.match(r2.contentHash, /^[0-9a-f]{64}$/);
  assert.equal(r2.parentTake, undefined);
  assert.deepEqual(r2, {
    source: "generated", lane: "art", unit: "cast", path: "art/cast/r2/a.png", file: "r2/a.png",
    name: "a.png", ext: "png", size: bytes.length, modifiedAt: r2.modifiedAt, contentHash: r2.contentHash, ...second,
  });
  for (const path of ["cast/gallery.png", "cast/loose.png", "bad/r1/a.png"]) {
    const item = find(path);
    assert.equal(item.lane, "art");
    assert.equal(item.unit, path.split("/")[0]);
    assert.equal(item.prompt, undefined);
    assert.equal(item.round, undefined);
  }
});

test("manifest parentTake is surfaced in generated asset metadata and empty values are omitted", async (t) => {
  const { generated, index } = await fixture(t);
  const dir = join(generated, "art", "hero");
  for (const file of ["knight.png", "knight_v2.png", "knight_v3.png", "knight_v4.png"]) put(join(dir, file));
  put(join(dir, "manifest.json"), JSON.stringify({
    unit: "hero",
    lane: "art",
    entries: [
      { file: "knight.png" },
      { file: "knight_v2.png", parentTake: "generated:art/hero/knight.png" },
      { file: "knight_v3.png", parentTake: "" },
      { file: "knight_v4.png", parentTake: 42 },
    ],
  }));
  const { items } = await index();
  const byPath = new Map(items.map((item) => [item.path, item]));
  assert.equal(byPath.get("art/hero/knight.png").parentTake, undefined);
  assert.equal(byPath.get("art/hero/knight_v2.png").parentTake, "generated:art/hero/knight.png");
  assert.equal(Object.hasOwn(byPath.get("art/hero/knight_v3.png"), "parentTake"), false);
  assert.equal(Object.hasOwn(byPath.get("art/hero/knight_v4.png"), "parentTake"), false);
});

test("scratch sources backfill by unit, sorted across roots, with scoped cache and reset", async (t) => {
  const { index, generated, scratch, repo, asset } = await fixture(t);
  assert.deepEqual((await index()).items, []);
  utimesSync(put(join(generated, "a.png")), 1, 1);
  utimesSync(put(join(scratch, "draft", "r1", "b.JPG")), 2, 2);
  utimesSync(put(join(repo, "shots", "c.mp4")), 3, 3);
  assert.deepEqual((await index()).items, []);
  assert.equal((await index({ project: "other" })).counts.repoScratch, 0);
  assert.equal((await index({ includeNoise: "1" })).counts.repoScratch, 1);
  assert.deepEqual((await index()).items, []);
  resetDarkroomCache();
  assert.equal((await index()).counts.repoScratch, 0);
  const { items, counts } = await index({ includeNoise: "1" });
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
    ogg: "audio/ogg", m4a: "audio/mp4", flac: "audio/flac", aac: "audio/aac", mp4: "video/mp4", webm: "video/webm", mov: "video/quicktime",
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

async function mutationFixture(t) {
  const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
  const { ownerHeaders } = await import("./helpers/local-owner.mjs");
  const cwd = mkdtempSync(join(temp, "project-"));
  const project = cwd.split(/[/\\]/).at(-1);
  const generated = join(temp, "generated", project);
  const scratch = join(temp, "scratch", project);
  const get = await serve(t, createVibesquadMiddleware(cwd));
  const headers = ownerHeaders({ "content-type": "application/json" });
  const post = (route, body, owner = true) => get(route, {
    method: "POST", headers: owner ? headers : {}, body: JSON.stringify({ cwd, project, ...body }),
  });
  const index = async (extra) => {
    const response = await get("generated?" + new URLSearchParams({ cwd, project, ...extra }), { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  return { cwd, generated, scratch, post, index, get, headers };
}

const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const take = { source: "generated", path: "lane/unit/r1/a.png" };

test("Darkroom writes require POST and owner proof", async (t) => {
  const { post, get, headers } = await mutationFixture(t);
  for (const route of ["pin", "status", "prune"]) {
    assert.equal((await post(route, {}, false)).status, 403);
    assert.equal((await get(route, { headers })).status, 405);
    assert.equal((await get(route, { headers, method: "PUT" })).status, 405);
  }
});

test("atomic generated edits preserve unknown fields, prune counts unique bytes and retains metadata", async (t) => {
  const { generated, scratch, post, index } = await mutationFixture(t);
  const target = put(join(generated, take.path));
  const other = { source: "scratch", path: "shots-v2/b.mp4" };
  const draft = put(join(scratch, other.path), "123");
  const entry = { file: "./r1\\a.png", takeLabel: "Rain", layer: "sky", anchorRef: "a1", unknown: { x: 1 } };
  const data = { future: true, entries: [{ file: "r1/a.png", old: true }, entry, { file: "gone.png", pruned: true }] };
  const file = put(join(generated, "lane/unit/manifest.json"), JSON.stringify(data));
  const initial = await index();
  assert.equal(initial.counts.scratch, 0);
  assert.equal(initial.items.find((item) => item.path === take.path).size, bytes.length);
  assert.equal((await index({ includeNoise: "1" })).counts.scratch, 1);
  for (const [action, fields] of [["pin", { pinned: true }], ["status", { verdict: "PASS" }], ["pin", { pinned: false }]]) {
    const ino = statSync(file).ino;
    assert.equal((await post(action, { ...take, ...fields })).status, 200);
    assert.notEqual(statSync(file).ino, ino);
    Object.assign(entry, fields);
    assert.deepEqual(json(file), data);
    if (fields.pinned === true) {
      assert.equal((await post("prune", { items: [other, take] })).status, 400);
      assert.ok(existsSync(target) && existsSync(draft));
      assert.deepEqual(json(file), data);
    }
    const item = (await index()).items.find((item) => item.path === take.path);
    for (const [key, value] of Object.entries(fields)) assert.equal(item[key], value);
  }
  const response = await post("prune", { items: [take, other, take] });
  assert.deepEqual(await response.json(), { ok: true, prunedCount: 2, trashedBytes: bytes.length + 3 });
  assert.equal(existsSync(target) || existsSync(draft), false);
  entry.pruned = true;
  assert.deepEqual(json(file), data);
  const { items, counts } = await index({ includeNoise: "1" });
  assert.deepEqual(counts, { generated: 2, scratch: 0, repoScratch: 0 });
  assert.ok(items.every((item) => item.pruned && item.size === 0));
  const item = items.find((item) => item.path === take.path);
  assert.deepEqual([item.takeLabel, item.layer, item.anchorRef, item.verdict, item.pinned], ["Rain", "sky", "a1", "PASS", false]);
  assert.deepEqual(await (await post("prune", { items: [take] })).json(), { ok: true, prunedCount: 0, trashedBytes: 0 });
  const missingLane = { source: "generated", path: "no-such-lane/no-such-unit/r1/a.png" };
  const missingUnit = { source: "generated", path: "lane/no-such-unit/r1/a.png" };
  assert.deepEqual(await (await post("prune", { items: [missingLane, missingUnit] })).json(), { ok: true, prunedCount: 0, trashedBytes: 0 });
  const live = { source: "generated", path: "lane/unit/r1/b.png" };
  put(join(generated, live.path));
  assert.deepEqual(await (await post("prune", { items: [missingUnit, live] })).json(), { ok: true, prunedCount: 1, trashedBytes: bytes.length });
  symlinkSync(join(generated, "lane/unit"), join(generated, "lane/sym-unit"), "dir");
  assert.equal((await post("prune", { items: [{ source: "generated", path: "lane/sym-unit/r1/a.png" }] })).status, 400);
});

test("project and scratch verdicts survive cache reset without editing the project", async (t) => {
  const { generated, scratch, cwd, post, index } = await mutationFixture(t);
  const path = "art/a.png";
  const file = put(join(cwd, path));
  put(join(scratch, path));
  await index();
  const state = join(generated, ".darkroom-state.json");
  assert.equal((await post("status", { source: "project", path, verdict: "NEEDS_REVIEW" })).status, 200);
  const ino = statSync(state).ino;
  assert.equal((await post("status", { source: "scratch", path, verdict: "REJECTED" })).status, 200);
  assert.notEqual(statSync(state).ino, ino);
  resetDarkroomCache();
  const { items, verdicts } = await index();
  assert.deepEqual(verdicts, { "project:art/a.png": "NEEDS_REVIEW", "scratch:art/a.png": "REJECTED" });
  assert.deepEqual(json(state), verdicts);
  assert.equal(items[0].verdict, "REJECTED");
  assert.deepEqual(readFileSync(file), bytes);
  assert.equal(existsSync(join(cwd, ".darkroom-state.json")), false);
});

test("prune rejects the whole batch for unsafe paths, repositories, redirected roots and metadata", async (t) => {
  const { generated, scratch, cwd, post } = await mutationFixture(t);
  const outside = put(join(cwd, "git.png"));
  put(join(scratch, "valid.png"));
  const link = { source: "scratch", path: "valid.png" };
  const image = put(join(generated, take.path));
  put(join(scratch, "clone/.git"), "gitdir: elsewhere");
  put(join(scratch, "clone/a.png"));
  symlinkSync(outside, join(scratch, "link.png"));
  symlinkSync(cwd, join(scratch, "alias"), "dir");
  const metadata = put(join(cwd, "other.json"), '{"entries":[{"file":"r1/a.png"}]}');
  symlinkSync(metadata, join(generated, "lane/unit/manifest.json"));
  symlinkSync(metadata, join(generated, ".darkroom-state.json"));
  for (const path of ["../git.png", "a/../git.png", "/abs.png", "d\\a.png", "alias/git.png", "link.png",
    ".registry/a.png", "dir/.trash/a.png", ".git/x.png", "clone/a.png", "data.txt", "manifest.json",
    ".darkroom-state.json", "manifest.json/a.png", ".darkroom-state.json/a.png", null, 1]) {
    const response = await post("prune", { items: [link, { source: "scratch", path }] });
    assert.ok([400, 403].includes(response.status), String(path));
  }
  for (const source of ["project", "repo-scratch", "__proto__"]) {
    assert.equal((await post("prune", { items: [link, { source, path: "git.png" }] })).status, 400);
  }
  for (const [route, body] of [
    ["pin", { ...link, pinned: true }], ["pin", { ...take, pinned: "yes" }], ["pin", { ...take, pinned: true }],
    ["status", { ...take, verdict: "PASS" }], ["status", { ...link, verdict: "FAILED" }],
    ["status", { source: "project", path: "git.png", verdict: "PASS" }],
    ["prune", { items: [link, take] }], ["prune", { project: "../other", items: [link] }],
    ["prune", { cwd: temp, items: [link] }],
  ]) assert.ok([400, 403].includes((await post(route, body)).status), route);
  renameSync(scratch, scratch + "-before");
  symlinkSync(cwd, scratch, "dir");
  assert.equal((await post("prune", { items: [{ source: "scratch", path: "git.png" }] })).status, 400);
  assert.deepEqual(readFileSync(join(scratch + "-before", "valid.png")), bytes);
  assert.deepEqual(readFileSync(outside), bytes);
  assert.deepEqual(readFileSync(image), bytes);
  assert.deepEqual(json(metadata), { entries: [{ file: "r1/a.png" }] });
});

test("a manifest too large to save after pruning leaves the entire batch intact", async (t) => {
  const { generated, scratch, post } = await mutationFixture(t);
  const target = put(join(generated, take.path));
  const draft = put(join(scratch, "draft.png"));
  const data = { entries: [{ file: "r1/a.png" }], padding: "" };
  data.padding = "x".repeat(4 * 1024 * 1024 - JSON.stringify(data).length);
  const manifest = put(join(generated, "lane/unit/manifest.json"), JSON.stringify(data));
  const response = await post("prune", { items: [{ source: "scratch", path: "draft.png" }, take] });
  assert.equal(response.status, 400);
  assert.deepEqual(readFileSync(target), bytes);
  assert.deepEqual(readFileSync(draft), bytes);
  assert.equal(json(manifest).entries[0].pruned, undefined);
});

test("prune and pin respect unit manifest lock and fail fast on symlink locks", async (t) => {
  const { generated, post } = await mutationFixture(t);
  const target = put(join(generated, take.path));
  const manifest = put(join(generated, "lane/unit/manifest.json"), JSON.stringify({ entries: [{ file: "r1/a.png" }] }));
  const lockPath = join(generated, "lane/unit/.manifest.lock");

  // Symlink lock fails fast on prune and leaves target + manifest untouched.
  const other = put(join(generated, "keep.txt"), "safe");
  symlinkSync(other, lockPath);
  const start = Date.now();
  assert.equal((await post("prune", { items: [take] })).status, 400);
  assert.ok(Date.now() - start < 1000);
  assert.equal(existsSync(target), true);
  assert.equal(readFileSync(other, "utf8"), "safe");
  rmSync(lockPath);

  // Holding the lock delays prune until released, then prune succeeds cleanly.
  put(lockPath, "4242\n");
  const prunePromise = post("prune", { items: [take] });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(existsSync(target), true, "prune must wait for .manifest.lock");
  assert.equal(json(manifest).entries[0].pruned, undefined);
  rmSync(lockPath);
  const res = await prunePromise;
  assert.equal(res.status, 200);
  assert.equal(existsSync(target), false);
  assert.equal(json(manifest).entries[0].pruned, true);
});

test("L3: unit manifest lock keeps old lock of a proven-live process and reaps dead or mismatched processStart locks", async () => {
  const { spawn } = await import("node:child_process");
  const { recordGeneratedPromotion } = await import("../server/darkroom-assets.mjs");
  const { processStart } = await import("../server/file-lock.mjs");

  const home = mkdtempSync(join(temp, "l3-home-"));
  const relPath = "art/live-unit/r1/a.png";
  const unitDir = join(home, "generated", project, "art/live-unit");
  put(join(home, "generated", project, relPath));
  const manifestPath = put(join(unitDir, "manifest.json"), JSON.stringify({ entries: [{ file: "r1/a.png" }] }));
  const lockPath = join(unitDir, ".manifest.lock");

  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  const childStart = processStart(child.pid);
  assert.ok(childStart, "processStart should resolve for live child");
  try {
    // 1) Old lock (60s) held by a proven-live process MUST NOT be stolen.
    put(lockPath, JSON.stringify({ pid: child.pid, processStart: childStart, startedAt: Date.now() - 60_000, token: "t1" }));
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(lockPath, oldTime, oldTime);

    const promotePromise = recordGeneratedPromotion(home, project, relPath, {
      targetPath: "art/a.png",
      branch: "art/a-1111111111",
      commit: "a".repeat(40),
    });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(json(manifestPath).entries[0].promotedTo, undefined, "live holder lock >30s old must not be stolen");
    assert.equal(existsSync(lockPath), true);

    // Once the holder exits, the lock is reclaimed and the write completes.
    child.kill("SIGKILL");
    await new Promise((resolve) => child.once("exit", resolve));
    const res = await promotePromise;
    assert.equal(res.manifestUpdated, true);
    assert.equal(json(manifestPath).entries[0].promotedTo, "art/a.png");
    assert.equal(existsSync(lockPath), false);

    // 2) Fresh lock with mismatched processStart (PID reuse) is reclaimed immediately.
    put(lockPath, JSON.stringify({ pid: process.pid, processStart: "stale-boot/999", startedAt: Date.now(), token: "t2" }));
    const startReuse = Date.now();
    const resReuse = await recordGeneratedPromotion(home, project, relPath, {
      targetPath: "art/b.png",
      branch: "art/b-2222222222",
      commit: "b".repeat(40),
    });
    assert.equal(resReuse.manifestUpdated, true);
    assert.ok(Date.now() - startReuse < 1000, "mismatched processStart lock must be reclaimed immediately");
    assert.equal(json(manifestPath).entries[0].promotedTo, "art/b.png");

    // 3) Fresh lock held by a dead PID is reclaimed immediately.
    put(lockPath, JSON.stringify({ pid: child.pid, processStart: childStart, startedAt: Date.now(), token: "t3" }));
    const startDead = Date.now();
    const resDead = await recordGeneratedPromotion(home, project, relPath, {
      targetPath: "art/c.png",
      branch: "art/c-3333333333",
      commit: "c".repeat(40),
    });
    assert.equal(resDead.manifestUpdated, true);
    assert.ok(Date.now() - startDead < 1000, "dead pid lock must be reclaimed immediately");
    assert.equal(json(manifestPath).entries[0].promotedTo, "art/c.png");
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
  }
});

test("paging reaches every item past 2,000, validates paging params, and reports skipped folders", async (t) => {
  const { generated, index, get, query } = await fixture(t);
  mkdirSync(generated, { recursive: true });
  for (let i = 0; i < 2505; i++) writeFileSync(join(generated, `${String(i).padStart(4, "0")}.png`), "");

  const p0 = await index({ offset: "0", limit: "1000" });
  assert.equal(p0.items.length, 1000);
  assert.equal(p0.total, 2505);
  assert.equal(p0.hasMore, true);
  assert.equal(p0.nextOffset, 1000);
  assert.equal(p0.truncated, false);

  const p1 = await index({ offset: "1000", limit: "1000" });
  assert.equal(p1.items.length, 1000);
  assert.equal(p1.nextOffset, 2000);

  const p2 = await index({ offset: "2000", limit: "1000" });
  assert.equal(p2.items.length, 505);
  assert.equal(p2.hasMore, false);
  assert.equal(p2.nextOffset, null);

  const unique = new Set([...p0.items, ...p1.items, ...p2.items].map((item) => item.path));
  assert.equal(unique.size, 2505);

  assert.equal((await get("generated?" + query({ offset: "-1", limit: "10" }))).status, 400);
  assert.equal((await get("generated?" + query({ offset: "0", limit: "0" }))).status, 400);
  assert.equal((await get("generated?" + query({ offset: "abc", limit: "10" }))).status, 400);
});

test("contentHash is attached only to size-colliding exact duplicates and symlink dirs appear in skippedFolders", async (t) => {
  const { home, generated, index } = await fixture(t);
  const contentA = Buffer.from("EXACT-DUPE-PAYLOAD-12345");
  const contentB = Buffer.from("DIFFERENT-SAME-SIZE-9999");
  const contentC = Buffer.from("UNIQUE-LENGTH-FILE");
  put(join(generated, "a/one.png"), contentA);
  put(join(generated, "b/two.png"), contentA);
  put(join(generated, "c/diff.png"), contentB);
  put(join(generated, "d/uniq.png"), contentC);
  symlinkSync(join(home, "nowhere"), join(generated, "bad-link"), "dir");

  const result = await index();
  const byPath = new Map(result.items.map((item) => [item.path, item]));
  assert.ok(byPath.get("a/one.png").contentHash);
  assert.equal(byPath.get("a/one.png").contentHash, byPath.get("b/two.png").contentHash);
  assert.notEqual(byPath.get("a/one.png").contentHash, byPath.get("c/diff.png").contentHash);
  assert.equal(byPath.get("d/uniq.png").contentHash, undefined);
  assert.ok(result.skippedFolders.some((s) => s.folder === "bad-link" && s.reason === "symlink skipped"));
});

test("batch status updates persist REMOVED, clear verdicts with null for undo, and fail closed on unsafe paths", async (t) => {
  const { generated, cwd, post, index } = await mutationFixture(t);
  const p1 = put(join(cwd, "art/p1.png"));
  put(join(cwd, "art/p2.png"));
  put(join(generated, "lane/unit/r1/g1.png"));
  put(join(generated, "lane/unit/manifest.json"), JSON.stringify({ entries: [{ file: "r1/g1.png", verdict: "NEEDS_REVIEW" }] }));

  // Batch remove across project + generated in one atomic request
  const res = await post("status", {
    items: [
      { source: "project", path: "art/p1.png", verdict: "REMOVED" },
      { source: "project", path: "art/p2.png", verdict: "PASS" },
      { source: "generated", path: "lane/unit/r1/g1.png", verdict: "REMOVED" },
    ],
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).updatedCount, 3);
  // Files must NEVER be deleted by status REMOVED
  assert.ok(existsSync(p1));

  resetDarkroomCache();
  const after = await index();
  assert.equal(after.verdicts["project:art/p1.png"], "REMOVED");
  assert.equal(after.verdicts["project:art/p2.png"], "PASS");
  assert.equal(after.items.find((i) => i.path === "lane/unit/r1/g1.png").verdict, "REMOVED");

  // Mixed batch applies valid items and reports unsafe/missing items in failed
  const partial = await post("status", {
    items: [
      { source: "project", path: "art/p1.png", verdict: "REDO" },
      { source: "project", path: "../secret.png", verdict: "PASS" },
      { source: "project", path: "art/missing.png", verdict: "PASS" },
    ],
  });
  assert.equal(partial.status, 200);
  const partialBody = await partial.json();
  assert.equal(partialBody.updatedCount, 1);
  assert.equal(partialBody.failed.length, 2);
  assert.deepEqual(partialBody.failed.map((f) => f.path).sort(), ["../secret.png", "art/missing.png"]);
  resetDarkroomCache();
  assert.equal((await index()).verdicts["project:art/p1.png"], "REDO");

  // All-failing batch (only unsafe path) returns 400 with structured failed list
  const allBad = await post("status", {
    items: [
      { source: "project", path: "../secret.png", verdict: "PASS" },
    ],
  });
  assert.equal(allBad.status, 400);
  const allBadBody = await allBad.json();
  assert.equal(allBadBody.ok, false);
  assert.equal(allBadBody.failed.length, 1);
  assert.equal(allBadBody.failed[0].path, "../secret.png");

  // Null verdict clears saved state cleanly for exact Undo
  const undo = await post("status", {
    items: [
      { source: "project", path: "art/p1.png", verdict: null },
      { source: "generated", path: "lane/unit/r1/g1.png", verdict: "NEEDS_REVIEW" },
    ],
  });
  assert.equal(undo.status, 200);
  resetDarkroomCache();
  const undone = await index();
  assert.equal(undone.verdicts["project:art/p1.png"], undefined);
  assert.equal(undone.items.find((i) => i.path === "lane/unit/r1/g1.png").verdict, "NEEDS_REVIEW");
});

test("directory scan continues past the old 20,000 visit limit", async (t) => {
  const { generated, index } = await fixture(t);
  mkdirSync(generated, { recursive: true });
  for (let i = 0; i < 20_050; i++) writeFileSync(join(generated, `f_${i}.txt`), "");
  writeFileSync(join(generated, "zzz_last.png"), "");

  const result = await index({ offset: "0", limit: "100" });
  assert.equal(result.truncated, false);
  assert.equal(result.skippedFolders.length, 0);
  assert.ok(result.items.some((item) => item.name === "zzz_last.png"));
});

test("manifest-less generated files can be sorted safely via manifest writer or sidecar state, while bad manifests fail closed", async (t) => {
  const { generated, post, index } = await mutationFixture(t);
  put(join(generated, "art/nomanifest/first.png"));
  put(join(generated, "art/withmanifest/listed.png"));
  put(join(generated, "art/withmanifest/unlisted.png"));
  put(join(generated, "art/withmanifest/gallery.png"));
  put(join(generated, "art/withmanifest/manifest.json"), JSON.stringify({
    lane: "art", unit: "withmanifest", entries: [{ file: "listed.png", verdict: "PASS" }],
  }));
  put(join(generated, "loose.png"));
  put(join(generated, "art/corrupt/manifest.json"), "{not-json");
  put(join(generated, "art/corrupt/pic.png"));

  // Single status on folder with no manifest creates manifest.json safely
  const r1 = await post("status", { source: "generated", path: "art/nomanifest/first.png", verdict: "PASS" });
  assert.equal(r1.status, 200);
  assert.deepEqual(json(join(generated, "art/nomanifest/manifest.json")), {
    lane: "art", unit: "nomanifest", entries: [{ file: "first.png", verdict: "PASS" }],
  });

  // Batch status appends unlisted entry, preserves existing entry, stores gallery.png & loose.png in sidecar
  const r2 = await post("status", {
    items: [
      { source: "generated", path: "art/withmanifest/unlisted.png", verdict: "REMOVED" },
      { source: "generated", path: "art/withmanifest/gallery.png", verdict: "PASS" },
      { source: "generated", path: "loose.png", verdict: "REDO" },
    ],
  });
  assert.equal(r2.status, 200);
  assert.equal((await r2.json()).updatedCount, 3);
  const wm = json(join(generated, "art/withmanifest/manifest.json"));
  assert.equal(wm.entries.find((e) => e.file === "listed.png").verdict, "PASS");
  assert.equal(wm.entries.find((e) => e.file === "unlisted.png").verdict, "REMOVED");

  resetDarkroomCache();
  const after = await index();
  assert.equal(after.items.find((i) => i.path === "art/nomanifest/first.png").verdict, "PASS");
  assert.equal(after.items.find((i) => i.path === "art/withmanifest/unlisted.png").verdict, "REMOVED");
  assert.equal(after.items.find((i) => i.path === "art/withmanifest/gallery.png").verdict, "PASS");
  assert.equal(after.items.find((i) => i.path === "loose.png").verdict, "REDO");

  // Corrupt manifest still fails closed and reports metadata unreadable
  const bad = await post("status", {
    items: [{ source: "generated", path: "art/corrupt/pic.png", verdict: "PASS" }],
  });
  assert.equal(bad.status, 400);
  const badBody = await bad.json();
  assert.equal(badBody.ok, false);
  assert.equal(badBody.failed[0].error, "metadata unreadable");
});

test("async content hashing stays accurate and bounded across duplicate files", async (t) => {
  const { generated, index } = await fixture(t);
  const payload = Buffer.alloc(192 * 1024, 0x42);
  put(join(generated, "d1/a.png"), payload);
  put(join(generated, "d2/b.png"), payload);
  const { items } = await index();
  const a = items.find((i) => i.path === "d1/a.png");
  const b = items.find((i) => i.path === "d2/b.png");
  assert.match(a.contentHash, /^[0-9a-f]{64}$/);
  assert.equal(a.contentHash, b.contentHash);
});

test("M1: listVersion stays stable across pages of one snapshot and changes after cache reset", async (t) => {
  const { generated, index } = await fixture(t);
  put(join(generated, "a.png"));
  put(join(generated, "b.png"));
  const p0 = await index({ offset: "0", limit: "1" });
  const p1 = await index({ offset: "1", limit: "1" });
  assert.equal(typeof p0.listVersion, "string");
  assert.ok(p0.listVersion.length > 0);
  assert.equal(p0.listVersion, p1.listVersion);

  resetDarkroomCache();
  const after = await index({ offset: "0", limit: "1" });
  assert.equal(typeof after.listVersion, "string");
  assert.notEqual(after.listVersion, p0.listVersion);
});

test("L1: undo accepts legacy WIP, APPROVED, and FAIL manifest statuses while still rejecting invalid statuses with 400", async (t) => {
  const { generated, post, index } = await mutationFixture(t);
  for (const name of ["w.png", "a.png", "f.png"]) put(join(generated, "art/legacy", name));
  put(join(generated, "art/legacy/manifest.json"), JSON.stringify({
    lane: "art",
    unit: "legacy",
    entries: [
      { file: "w.png", verdict: "WIP" },
      { file: "a.png", verdict: "APPROVED" },
      { file: "f.png", verdict: "FAIL" },
    ],
  }));

  // Overwrite all three with REMOVED
  const sorted = await post("status", {
    items: [
      { source: "generated", path: "art/legacy/w.png", verdict: "REMOVED" },
      { source: "generated", path: "art/legacy/a.png", verdict: "REMOVED" },
      { source: "generated", path: "art/legacy/f.png", verdict: "REMOVED" },
    ],
  });
  assert.equal(sorted.status, 200);
  assert.equal((await sorted.json()).updatedCount, 3);

  // Undo restores each exact legacy status
  const undone = await post("status", {
    items: [
      { source: "generated", path: "art/legacy/w.png", verdict: "WIP" },
      { source: "generated", path: "art/legacy/a.png", verdict: "APPROVED" },
      { source: "generated", path: "art/legacy/f.png", verdict: "FAIL" },
    ],
  });
  assert.equal(undone.status, 200);
  assert.equal((await undone.json()).updatedCount, 3);

  resetDarkroomCache();
  const after = await index();
  const byPath = new Map(after.items.map((item) => [item.path, item]));
  assert.equal(byPath.get("art/legacy/w.png").verdict, "WIP");
  assert.equal(byPath.get("art/legacy/a.png").verdict, "APPROVED");
  assert.equal(byPath.get("art/legacy/f.png").verdict, "FAIL");

  // Single-item undo also accepts legacy values
  assert.equal((await post("status", { source: "generated", path: "art/legacy/w.png", verdict: "PASS" })).status, 200);
  assert.equal((await post("status", { source: "generated", path: "art/legacy/w.png", verdict: "WIP" })).status, 200);

  // Invalid statuses are still rejected with 400
  for (const invalid of ["FAILED", "BOGUS", "wip", ""]) {
    const singleBad = await post("status", { source: "generated", path: "art/legacy/w.png", verdict: invalid });
    assert.equal(singleBad.status, 400, `single invalid=${JSON.stringify(invalid)}`);
    const batchBad = await post("status", {
      items: [{ source: "generated", path: "art/legacy/w.png", verdict: invalid }],
    });
    assert.equal(batchBad.status, 400, `batch invalid=${JSON.stringify(invalid)}`);
    const batchBody = await batchBad.json();
    assert.equal(batchBody.failed[0].error, "invalid status");
  }
});

test("L2: corrupt .darkroom-state.json reports metadata unreadable for every affected picture in a batch", async (t) => {
  const { generated, scratch, cwd, post } = await mutationFixture(t);
  put(join(cwd, "art/p1.png"));
  put(join(cwd, "art/p2.png"));
  put(join(scratch, "draft/s1.png"));
  put(join(generated, "loose.png"));
  const statePath = put(join(generated, ".darkroom-state.json"), "{corrupt-json");

  const res = await post("status", {
    items: [
      { source: "project", path: "art/p1.png", verdict: "PASS" },
      { source: "project", path: "art/p2.png", verdict: "REMOVED" },
      { source: "scratch", path: "draft/s1.png", verdict: "REDO" },
      { source: "generated", path: "loose.png", verdict: "PASS" },
    ],
  });
  assert.equal(res.status, 400);
  const body = await res.json();
  assert.equal(body.ok, false);
  assert.equal(body.failed.length, 4);
  assert.deepEqual(body.failed.map((f) => f.index), [0, 1, 2, 3]);
  for (const failure of body.failed) {
    assert.equal(failure.error, "metadata unreadable");
  }
  assert.equal(readFileSync(statePath, "utf8"), "{corrupt-json");
});

test("L3: failing batch item with >300-char path returns bounded path plus exact index", async (t) => {
  const { cwd, post } = await mutationFixture(t);
  put(join(cwd, "art/ok.png"));
  const longDir = Array.from({ length: 12 }, (_, i) => `nested_folder_${String(i).padStart(2, "0")}_segment`).join("/");
  const longPath = `${longDir}/missing_picture_very_end.png`;
  assert.ok(longPath.length > 300);

  const res = await post("status", {
    items: [
      { source: "project", path: "art/ok.png", verdict: "PASS" },
      { source: "project", path: longPath, verdict: "REMOVED" },
    ],
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.updatedCount, 1);
  assert.equal(body.failed.length, 1);
  assert.equal(body.failed[0].index, 1);
  assert.equal(body.failed[0].source, "project");
  assert.equal(body.failed[0].path.length, 300);
  assert.equal(body.failed[0].error, "file not found");
});
