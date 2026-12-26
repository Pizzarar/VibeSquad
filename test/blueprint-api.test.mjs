import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { handleBlueprintApi } from "../server/blueprint/api.mjs";
import { ADE_GATED_READ_PATHS } from "../server/file-search.mjs";

const endpoint = "/__vibesquad/blueprint/graph";

async function serve(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return (query, options) => fetch("http://127.0.0.1:" + server.address().port + endpoint + "?" +
    new URLSearchParams(query), options);
}

test("Blueprint graph API confines roots, serves the cache, and honors refresh and GET", async (t) => {
  const temp = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "blueprint-api-"));
  const cwd = join(temp, "repo");
  const outside = join(temp, "outside");
  mkdirSync(cwd);
  mkdirSync(outside);
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  writeFileSync(join(cwd, "App.tsx"), "export const App = () => <main />;");
  symlinkSync(outside, join(cwd, "escape"), "junction");
  const sendJson = (res, status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  const get = await serve(t, (req, res) => handleBlueprintApi(req, res, [cwd], sendJson));
  const query = { project: "Game-2.0", cwd };
  const valid = await get(query);
  assert.equal(valid.status, 200);
  assert.equal((await valid.json()).summary.screens, 1);
  writeFileSync(join(cwd, "NewView.tsx"), "export const NewView = () => <main />;");
  assert.equal((await (await get(query)).json()).cached, true);
  const refresh = await (await get({ ...query, refresh: "1" })).json();
  assert.equal(refresh.summary.screens, 2);
  assert.equal(refresh.cached, false);

  for (const [path, status, error] of [
    [cwd + "/../repo", 400, "cwd must not contain .."],
    [join(cwd, "escape"), 403, "cwd is not a known agent or team path"],
    [outside, 403, "cwd is not a known agent or team path"],
  ]) {
    const response = await get({ ...query, cwd: path });
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { ok: false, error });
  }
  const post = await get(query, { method: "POST" });
  assert.equal(post.status, 405);
  assert.deepEqual(await post.json(), { ok: false, error: "method not allowed" });
});

test("Blueprint graph API supports confined folder-scoped scans and rejects unsafe folders", async (t) => {
  const temp = mkdtempSync(join(process.env.VS_TEST_TMPDIR || tmpdir(), "blueprint-api-folder-"));
  const cwd = join(temp, "repo");
  const outside = join(temp, "outside");
  mkdirSync(join(cwd, "menus"), { recursive: true });
  mkdirSync(join(cwd, "levels"), { recursive: true });
  mkdirSync(outside);
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  writeFileSync(join(cwd, "menus/TitleScreen.tsx"), "export const TitleScreen = () => <main />;");
  writeFileSync(join(cwd, "levels/StageScreen.tsx"), "export const StageScreen = () => <main />;");
  symlinkSync(outside, join(cwd, "escape"), "junction");
  const sendJson = (res, status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  const get = await serve(t, (req, res) => handleBlueprintApi(req, res, [cwd], sendJson));

  const scoped = await get({ project: "SampleGame", cwd, folder: "menus" });
  assert.equal(scoped.status, 200);
  const body = await scoped.json();
  assert.equal(body.scopedFolder, "menus");
  assert.equal(body.summary.screens, 1);
  assert.equal(body.nodes[0].file, "menus/TitleScreen.tsx");

  for (const [folder, status] of [
    ["../outside", 400],
    ["/etc", 400],
    ["escape", 403],
    ["menus/TitleScreen.tsx", 400],
    ["missing", 404],
  ]) {
    const res = await get({ project: "SampleGame", cwd, folder });
    assert.equal(res.status, status, folder);
    assert.equal((await res.json()).ok, false);
  }
});

test("middleware owner gate and mount use navRoots", async (t) => {
  const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
  const { ownerHeaders } = await import("./helpers/local-owner.mjs");
  const cwd = join(import.meta.dirname, "..");
  const get = await serve(t, createVibesquadMiddleware(cwd));
  assert.ok(ADE_GATED_READ_PATHS.includes(endpoint));
  const query = { project: "VibeSquad", cwd };
  const anonymous = await get(query);
  assert.equal(anonymous.status, 403);
  assert.equal((await anonymous.json()).readOnly, true);
  const owner = await get(query, { headers: ownerHeaders() });
  assert.equal(owner.status, 200);
  assert.equal((await owner.json()).root, cwd);
});
