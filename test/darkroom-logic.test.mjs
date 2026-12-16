import assert from "node:assert/strict";
import { test } from "node:test";
import {
  assetKey, centerImage, darkroomCloseAction, darkroomUrl, filterMedia, generatedMediaUrl, groupMedia, imageToStage, indexGeneratedMedia, indexMedia, initialMediaPages,
  GROUP_PAGE_SIZE, INITIAL_VISIBLE_ASSETS, panStage, readDarkroomProject, resolvePromotedAsset, sliceMediaPage, stageToImage, zoomStage,
} from "../src/darkroomLogic.ts";
import { listFilesAsync, handleFileList } from "../server/file-search.mjs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("indexes supported media case-insensitively and filters against relative paths", () => {
  const paths = ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "mp3", "wav", "ogg", "m4a", "mp4", "webm", "mov"];
  const assets = indexMedia([...paths.map((ext) => `Art/final.${ext.toUpperCase()}`), "Art/source.aseprite", "poster.png"]);
  assert.equal(assets.length, 16);
  assert.equal(filterMedia(assets, "  aRt/ ", "image").length, 8);
  assert.equal(filterMedia(assets, "", "audio").length, 4);
  assert.equal(filterMedia(assets, "final", "video").length, 3);
  assert.equal(groupMedia(assets, true).get("Art").length, 15);
  assert.deepEqual(groupMedia(assets, true).get("").map(({ name }) => name), ["poster.png"]);
  assert.deepEqual(groupMedia(assets, false).get(""), assets);
});

test("opens small folder groups in order and reserves room for a selection past the browse budget", () => {
  const small = groupMedia(indexMedia(["a/one.png", "b/two.png"]), true);
  assert.deepEqual([...initialMediaPages(small, "")], [["a", 1], ["b", 1]]);

  const paths = [...Array.from({ length: 40 }, (_, i) => `a/${i}.png`),
    ...Array.from({ length: 30 }, (_, i) => `b/${i}.png`), "c/selected.png"];
  const groups = groupMedia(indexMedia(paths), true);
  assert.deepEqual([...initialMediaPages(groups, "   ")], [["a", 40]]);
  assert.deepEqual([...initialMediaPages(groups, " png ")], [["a", 40], ["b", 30], ["c", 1]]);
  assert.deepEqual([...initialMediaPages(groups, "", "project:c/selected.png")], [["a", 40], ["c", 1]]);

  const large = groupMedia(indexMedia([...Array.from({ length: 120 }, (_, i) => `a/${i}.png`), "b/selected.png"]), true);
  assert.deepEqual([...initialMediaPages(large, "")], [["a", INITIAL_VISIBLE_ASSETS]]);
  assert.deepEqual([...initialMediaPages(large, "", "project:b/selected.png")], [["a", INITIAL_VISIBLE_ASSETS - 1], ["b", 1]]);
  assert.deepEqual([...initialMediaPages(large, "png")], [["a", GROUP_PAGE_SIZE], ["b", 1]]);
});

test("slices the first page, grows in batches, and includes a selection beyond the page", () => {
  const entries = indexMedia(Array.from({ length: 140 }, (_, i) => `a/${String(i).padStart(3, "0")}.png`));
  assert.deepEqual(sliceMediaPage(entries, GROUP_PAGE_SIZE), entries.slice(0, 60));
  assert.deepEqual(sliceMediaPage(entries, GROUP_PAGE_SIZE * 2), entries.slice(0, 120));
  assert.deepEqual(sliceMediaPage(entries, GROUP_PAGE_SIZE * 3), entries);
  const selected = assetKey(entries[130]);
  assert.deepEqual(sliceMediaPage(entries, GROUP_PAGE_SIZE, selected), [...entries.slice(0, 59), entries[130]]);
  assert.deepEqual(sliceMediaPage(entries, GROUP_PAGE_SIZE * 3, selected), entries);
});

test("creates an exclusive ?dr= takeover and preserves the underlying URL on close", () => {
  const location = { pathname: "/desk", search: "?team=one&agent=two&sb=one", hash: "#keep" };
  const target = "Art + music";
  const open = new URL(darkroomUrl(location, target), "https://example.test");
  assert.equal(readDarkroomProject(open.search), target);
  assert.equal(open.searchParams.has("sb"), false);
  assert.equal(darkroomUrl(open, null), "/desk?team=one&agent=two#keep");
  assert.equal(readDarkroomProject("?dr="), null);
  assert.equal(darkroomCloseAction(target, target, false), "back");
  assert.equal(darkroomCloseAction(target, undefined, false), "replace");
  assert.equal(darkroomCloseAction(target, target, true), "replace");
});

test("centers, zooms around the cursor, and pans in CSS pixels", () => {
  const fit = centerImage({ width: 600, height: 350 }, { width: 200, height: 100 });
  assert.deepEqual(fit, { x: 0, y: 25, scale: 3 });
  const cursor = { x: 120, y: 85 };
  const imagePosition = stageToImage(fit, cursor);
  const zoomed = zoomStage(fit, cursor, 2);
  assert.deepEqual(imageToStage(zoomed, imagePosition), cursor);
  assert.deepEqual(imageToStage(panStage(zoomed, { x: -12, y: 40 }), imagePosition), { x: 108, y: 125 });
  assert.equal(zoomStage(zoomed, cursor, 100).scale, 32);
  assert.equal(zoomStage(zoomed, cursor, 0).scale, .01);
});

test("media mode filters the project index independently of quick-open", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "vs-darkroom-index-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, "art"));
  await Promise.all(["readme.md", "art/frame.BMP", "art/demo.MOV"].map((file) => writeFile(join(cwd, file), "")));
  const full = await listFilesAsync(cwd);
  assert.deepEqual(full.files, ["art/demo.MOV", "art/frame.BMP", "readme.md"]);
  const getMedia = (roots) => handleFileList(
    { method: "GET", url: "/__vibesquad/files?media=1&project=sample" }, {}, roots,
    (_res, status, body) => ({ status, body }), (project) => project === "sample" ? cwd : undefined,
  );
  const { status, body } = await getMedia([cwd]);
  assert.equal(status, 200);
  assert.equal(body.cwd, cwd);
  assert.deepEqual(body.files, ["art/demo.MOV", "art/frame.BMP"]);
  assert.deepEqual(await listFilesAsync(cwd), full);
  assert.equal((await getMedia([])).status, 403);
});

const generatedItem = {
  source: "generated", path: "art/frame.png", name: "frame.png", ext: "png", size: 170, modifiedAt: "",
  unit: "D4b", lane: "lighttable", round: 2, kind: "cast", tags: ["warm lighting"],
  prompt: "A silhouette on frosted glass", verdict: "PASS", palette: "navy", provider: "fixture",
  model: "painter-v3", agent: "Scout", promotedTo: "art/canon.png",
};

test("filters project and generated sources, including both legacy sources, by manifest kind", () => {
  const project = indexMedia([generatedItem.path]);
  const generated = indexGeneratedMedia([
    generatedItem, { ...generatedItem, source: "scratch", kind: "ui" },
    { ...generatedItem, source: "repo-scratch", kind: undefined },
  ]);
  const assets = [...project, ...generated];
  assert.equal(new Set(assets.map(assetKey)).size, 4);
  assert.deepEqual(filterMedia(assets, "", "all", "generated"), generated);
  assert.deepEqual(filterMedia(assets, "", "all", "project", "cast"), project);
  assert.deepEqual(filterMedia(assets, "", "all", "all", "cast"), [generated[0]]);
  assert.deepEqual(filterMedia(assets, "", "audio", "generated", "cast"), []);
});

test("matches every manifest search field and exact round tokens", () => {
  const [first, second, tenth] = indexGeneratedMedia([
    { ...generatedItem, path: "a.png", round: 1 }, { ...generatedItem, path: "b.png" },
    { ...generatedItem, path: "c.png", round: 10 },
  ]);
  const assets = [first, second, tenth];
  for (const query of ["D4B", "lighttable", "cast", "warm lighting", "frosted glass", "pass", "navy",
    "fixture", "painter-v3", "scout", "art/canon.png", "frame.png"]) {
    assert.deepEqual(filterMedia([second], query, "all"), [second], query);
  }
  assert.deepEqual(filterMedia(assets, " R1 ", "all"), [first]);
  assert.deepEqual(filterMedia(assets, "r2", "all"), [second]);
  assert.deepEqual(filterMedia(assets, "r3", "all"), []);
});

test("encodes generated routes and resolves promotions only to indexed canon assets", () => {
  const cwd = "/work/My Art/";
  const path = "art/a+b?#.png";
  assert.equal(generatedMediaUrl(cwd, { source: "repo-scratch", path }),
    "/__vibesquad/darkroom/asset?project=My%20Art&cwd=%2Fwork%2FMy%20Art%2F&source=repo-scratch&path=art%2Fa%2Bb%3F%23.png");
  const [canon] = indexMedia([path]);
  const assets = [...indexGeneratedMedia([{ ...generatedItem, path }]), canon];
  for (const target of [path, "./art\\a+b?#.png", cwd + path]) {
    assert.equal(resolvePromotedAsset(assets, cwd, target), canon);
  }
  for (const target of ["art/missing.png", "../" + path, "/elsewhere/" + path, undefined]) {
    assert.equal(resolvePromotedAsset(assets, cwd, target), undefined);
  }
});

test("media noise opt-in is isolated from the default index and quick open", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "vs-darkroom-noise-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const art = ["art", "assets", "public", "AI_GENERATED", "docs/art", "assets/docs/shots"];
  const noise = ["docs/ux-review-r2", "docs/shots", "docs/lanes/game/ux-abc", "playtest/screenshots2",
    "tools/visual_goldens-test", "src-tauri/icons", "scratch/shots-old"];
  for (const dir of [...art, ...noise]) {
    await mkdir(join(cwd, dir), { recursive: true });
    await writeFile(join(cwd, dir, "a.png"), "");
  }
  const list = (query) => handleFileList(
    { method: "GET", url: "/__vibesquad/files?media=1&project=test" + query }, {}, [cwd],
    (_res, _status, body) => body.files, () => cwd,
  );
  const expected = art.map((dir) => dir + "/a.png").sort();
  assert.deepEqual(await list(""), expected);
  assert.deepEqual(await list("&includeNoise=1"), (await listFilesAsync(cwd)).files);
  assert.deepEqual(await list(""), expected);
});

test("the art board can request confined project media timestamps", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "vs-darkroom-times-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, "art.png"), "");
  const list = (query) => handleFileList(
    { method: "GET", url: "/__vibesquad/files?project=test&media=1" + query }, {}, [cwd],
    (_res, _status, body) => body, () => cwd,
  );
  const result = await list("&timestamps=1");
  assert.deepEqual(result.files, ["art.png"]);
  assert.ok(Number.isFinite(Date.parse(result.modifiedAt["art.png"])));
  assert.equal((await list("")).modifiedAt, undefined);
});

test("pruned takes retain searchable art metadata", () => {
  const assets = indexGeneratedMedia([{ ...generatedItem, pruned: true, pinned: false, takeLabel: "Moon", layer: "fog", anchorRef: "ref42" }]);
  assert.equal(assets[0].manifest.pruned, true);
  for (const query of ["moon", "fog", "ref42"]) assert.deepEqual(filterMedia(assets, query, "all"), assets);
});
