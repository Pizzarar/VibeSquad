import assert from "node:assert/strict";
import { test } from "node:test";
import {
  centerImage, darkroomCloseAction, darkroomUrl, filterMedia, groupMedia, imageToStage, indexMedia,
  panStage, readDarkroomProject, stageToImage, zoomStage,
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
