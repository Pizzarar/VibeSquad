import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import pngjs from "pngjs";
import { renderArtGallery } from "../server/art-gallery.mjs";
import { handleMessage } from "../server/mcp/server.mjs";
import { createContext } from "../server/mcp/tools.mjs";
import { ART_PAINTER_NOTE_BODY } from "../server/profiles.mjs";
import { ROLE_TABLE } from "../server/role-route.mjs";

const { PNG } = pngjs;
const CLI = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));
const RED = [255, 0, 0, 255];
const GREEN = [0, 255, 0, 128];

function sprite(cwd, name, width, row) {
  writeFileSync(join(cwd, name), PNG.sync.write({ width, height: 1, data: Buffer.from(row) }));
  return name;
}

function artCli(cwd, args, env = {}) {
  return spawnSync(process.execPath, [CLI, "art", "gallery", ...args], {
    cwd, encoding: "utf8", env: { ...process.env, VS_LANE: "", ...env },
  });
}

function mcpGallery(ctx, args) {
  return handleMessage(ctx, { id: 1, method: "tools/call", params: { name: "art_gallery", arguments: args } });
}

test("gallery helper doubles pixels and preserves alpha and sprite order", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "gallery-"));
  const a = sprite(cwd, "red.PNG", 1, RED);
  const b = sprite(cwd, "green with spaces.png", 1, GREEN);
  const gallery = await renderArtGallery({ unit: "faces", sprites: [a, b], cwd });
  assert.deepEqual(gallery, { path: join(cwd, "gallery-faces.png"), width: 4, height: 2 });
  const row = [...RED, ...RED, ...GREEN, ...GREEN];
  assert.deepEqual(PNG.sync.read(readFileSync(gallery.path)).data, Buffer.from([...row, ...row]));
  await assert.rejects(renderArtGallery({ unit: "faces", sprites: [], cwd }), /requires 1–3 sprite PNGs/);
});

test("CLI caps gallery width, replaces the same PNG next round and refuses four inputs", () => {
  const cwd = mkdtempSync(join(tmpdir(), "gallery-cli-"));
  const wide = sprite(cwd, "wide.png", 600, Buffer.alloc(600 * 4).fill(Buffer.from(RED)));
  const small = sprite(cwd, "small.png", 1, GREEN);
  const first = artCli(cwd, ["faces", wide, "--out-dir", cwd]);
  assert.equal(first.status, 0, first.stderr);
  const output = join(cwd, "gallery-faces.png");
  assert.equal(first.stdout.trim(), output);
  assert.equal(PNG.sync.read(readFileSync(output)).width, 1024);

  const second = artCli(cwd, ["faces", small, "--json"]);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout), { path: output, width: 2, height: 2 });
  assert.deepEqual([...PNG.sync.read(readFileSync(output)).data.subarray(0, 4)], GREEN);
  assert.deepEqual(readdirSync(cwd).sort(), ["gallery-faces.png", small, wide].sort());

  const refused = artCli(cwd, ["faces", wide, small, wide, small]);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /batches of ≤3/);
  assert.equal(PNG.sync.read(readFileSync(output)).width, 2);
});

test("CLI and MCP default to the same managed gallery and honor explicit output", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "gallery-project-"));
  const home = mkdtempSync(join(tmpdir(), "gallery-home-"));
  // Model a linked checkout whose directory name differs from its project.
  const gitDir = join(cwd, "ExampleProject", ".git", "worktrees", "painter");
  const worktree = join(cwd, "painter");
  mkdirSync(gitDir, { recursive: true });
  mkdirSync(worktree);
  writeFileSync(join(gitDir, "HEAD"), "ref: refs/heads/painter\n");
  writeFileSync(join(gitDir, "commondir"), "../..\n");
  writeFileSync(join(worktree, ".git"), `gitdir: ${gitDir}\n`);
  const env = { VS_LANE: "art-direction", VIBESQUAD_HOME: home };
  const a = sprite(worktree, "red.png", 1, RED);
  const b = sprite(worktree, "green.png", 1, GREEN);
  const output = join(home, "generated", "ExampleProject", "art-direction", "faces", "gallery.png");

  const first = artCli(worktree, ["faces", a], env);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(first.stdout.trim(), output);
  assert.deepEqual([...PNG.sync.read(readFileSync(output)).data.subarray(0, 4)], RED);

  const ctx = createContext({ cwd: worktree, env });
  const second = await mcpGallery(ctx, { unit: "faces", sprites: [b] });
  assert.deepEqual(JSON.parse(second.result.content[0].text), { path: output, width: 2, height: 2 });
  assert.deepEqual([...PNG.sync.read(readFileSync(output)).data.subarray(0, 4)], GREEN);

  const explicit = artCli(worktree, ["faces", a, "--out", "custom.png"], env);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.equal(explicit.stdout.trim(), join(worktree, "custom.png"));
  const custom = await mcpGallery(ctx, { unit: "faces", sprites: [a], out: "mcp.png" });
  assert.equal(JSON.parse(custom.result.content[0].text).path, join(worktree, "mcp.png"));
  const noLaneCtx = createContext({ cwd: worktree, env: { VIBESQUAD_HOME: home } });
  const noLane = await mcpGallery(noLaneCtx, { unit: "faces", sprites: [a] });
  assert.equal(JSON.parse(noLane.result.content[0].text).path, join(worktree, "gallery-faces.png"));
});

test("MCP art_gallery supports custom output and returns batch errors", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "gallery-mcp-"));
  const ctx = createContext({ cwd });
  const a = sprite(cwd, "red.png", 1, RED);
  const good = await mcpGallery(ctx, { unit: "faces", sprites: [a, a, a], out: "round.png" });
  assert.deepEqual(JSON.parse(good.result.content[0].text), { path: join(cwd, "round.png"), width: 6, height: 2 });
  assert.equal(PNG.sync.read(readFileSync(join(cwd, "round.png"))).width, 6);

  const bad = await mcpGallery(ctx, { unit: "faces", sprites: [a, a, a, a] });
  assert.equal(bad.result.isError, true);
  assert.match(bad.result.content[0].text, /batches of ≤3/);
});

test("rejected MCP sprite inputs leave the managed gallery directory absent", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "gallery-invalid-project-"));
  const home = mkdtempSync(join(tmpdir(), "gallery-invalid-home-"));
  const ctx = createContext({ cwd, env: { VS_LANE: "art-direction", VIBESQUAD_HOME: home } });
  const valid = sprite(cwd, "red.png", 1, RED);
  writeFileSync(join(cwd, "corrupt.png"), "invalid PNG");

  for (const [sprites, error] of [
    [[], /requires 1–3 sprite PNGs/],
    [Array(4).fill(valid), /batches of ≤3/],
    [[" "], /Each sprite must be a PNG file path/],
    [["missing.png"], /ENOENT/],
    [["corrupt.png"], /Cannot read sprite/],
  ]) {
    const result = await mcpGallery(ctx, { unit: "faces", sprites });
    assert.equal(result.result.isError, true);
    assert.match(result.result.content[0].text, error);
    assert.equal(existsSync(join(home, "generated")), false);
  }
});

test("routine Painter routes at mid tier and the note documents the batch and round limits", () => {
  assert.equal(ROLE_TABLE["art-painter"].tier, "mid");
  assert.match(ART_PAINTER_NOTE_BODY, /at most 3 sprites per spawn/);
  assert.match(ART_PAINTER_NOTE_BODY, /2x gallery of this batch only \(max 1024px wide\)/);
  assert.match(ART_PAINTER_NOTE_BODY, /`vs art gallery <unit> <sprite\.\.\.>` or the `art_gallery` MCP tool/);
  assert.match(ART_PAINTER_NOTE_BODY, /~\/\.vibesquad\/generated\/<project>\/<lane>\/<unit>\//);
  assert.match(ART_PAINTER_NOTE_BODY, /overwrite `gallery\.png`\. Never re-open old round PNGs/);
  assert.match(ART_PAINTER_NOTE_BODY, /r<N>\/<sprite>\.png.*manifest\.json entries\[\].*Append only/);
  assert.match(ART_PAINTER_NOTE_BODY, /promotedTo.*pinned: true.*manifest\.json/);
  assert.doesNotMatch(ART_PAINTER_NOTE_BODY, /\.vs-keep/);
});
