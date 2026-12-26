import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  applyDarkroomAsset, handleDarkroomApply, matchesPictureBytes, parseImageDimensions,
} from "../server/darkroom-apply.mjs";
import * as darkroomAssets from "../server/darkroom-assets.mjs";
import { defaultGit } from "../server/team-worktrees.mjs";

const tmpRoot = process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(tmpRoot, { recursive: true });
const temp = mkdtempSync(join(tmpRoot, "darkroom-apply-"));
process.env.VIBESQUAD_HOME = temp;
test.after(() => rmSync(temp, { recursive: true, force: true }));

const project = "SampleGame";

/** Build a minimal valid PNG buffer with the given dimensions and optional payload tag. */
function makePng(width, height, tag = 0) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4, "ascii");
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8; // bit depth
  ihdr[17] = 6; // RGBA
  ihdr[20] = tag & 0xff; // harmless variation in CRC area for distinct bytes
  const iend = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
  return Buffer.concat([sig, ihdr, iend]);
}

function makeJpeg(width, height) {
  // Minimal SOI + SOF0 + EOI
  const buf = Buffer.alloc(17);
  buf[0] = 0xff; buf[1] = 0xd8; // SOI
  buf[2] = 0xff; buf[3] = 0xc0; // SOF0
  buf.writeUInt16BE(11, 4); // length
  buf[6] = 8; // precision
  buf.writeUInt16BE(height, 7);
  buf.writeUInt16BE(width, 9);
  buf[11] = 3; // components
  buf[15] = 0xff; buf[16] = 0xd9; // EOI
  return buf;
}

function makeGif(width, height) {
  const buf = Buffer.alloc(14);
  buf.write("GIF89a", 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  buf[13] = 0x3b;
  return buf;
}

function makeWebpLossless(width, height) {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8L", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  buf[20] = 0x2f;
  const bits = ((width - 1) & 0x3fff) | (((height - 1) & 0x3fff) << 14);
  buf.writeUInt32LE(bits >>> 0, 21);
  return buf;
}

function makeBmp(width, height) {
  const buf = Buffer.alloc(54);
  buf.write("BM", 0, "ascii");
  buf.writeUInt32LE(54, 2);
  buf.writeUInt32LE(40, 14);
  buf.writeInt32LE(width, 18);
  buf.writeInt32LE(height, 22);
  buf.writeUInt16LE(1, 26);
  buf.writeUInt16LE(24, 28);
  return buf;
}

function makeIco(width, height) {
  const buf = Buffer.alloc(22);
  buf.writeUInt16LE(0, 0);
  buf.writeUInt16LE(1, 2);
  buf.writeUInt16LE(1, 4);
  buf[6] = width === 256 ? 0 : width;
  buf[7] = height === 256 ? 0 : height;
  return buf;
}

function put(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  return file;
}

function gitRun(args, cwd) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

function createRepoWithOrigin(baseDir) {
  const originDir = join(baseDir, "origin.git");
  const repoDir = join(baseDir, "repo");
  mkdirSync(originDir, { recursive: true });
  gitRun(["init", "--bare", "--initial-branch=main"], originDir);
  gitRun(["clone", originDir, repoDir], baseDir);
  gitRun(["config", "user.name", "Test Author"], repoDir);
  gitRun(["config", "user.email", "test@example.com"], repoDir);
  put(join(repoDir, "README.md"), "# Sample\n");
  gitRun(["add", "README.md"], repoDir);
  gitRun(["commit", "-m", "initial"], repoDir);
  gitRun(["push", "-u", "origin", "main"], repoDir);
  gitRun(["remote", "set-head", "origin", "main"], repoDir);
  return { originDir, repoDir };
}

async function serve(t, handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return (path, options) => fetch("http://127.0.0.1:" + server.address().port + "/__vibesquad/darkroom/" + path, options);
}

test("magic bytes and dimension parsing cover all supported picture formats", () => {
  const png = makePng(64, 32);
  const jpg = makeJpeg(128, 96);
  const gif = makeGif(48, 24);
  const webp = makeWebpLossless(80, 40);
  const bmp = makeBmp(32, 16);
  const ico = makeIco(32, 32);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="50"></svg>');

  assert.equal(matchesPictureBytes(png, ".png"), true);
  assert.equal(matchesPictureBytes(png, ".jpg"), false);
  assert.deepEqual(parseImageDimensions(png, ".png"), { width: 64, height: 32 });

  assert.equal(matchesPictureBytes(jpg, ".jpg"), true);
  assert.equal(matchesPictureBytes(jpg, ".jpeg"), true);
  assert.equal(matchesPictureBytes(jpg, ".png"), false);
  assert.deepEqual(parseImageDimensions(jpg, ".jpg"), { width: 128, height: 96 });

  assert.equal(matchesPictureBytes(gif, ".gif"), true);
  assert.deepEqual(parseImageDimensions(gif, ".gif"), { width: 48, height: 24 });

  assert.equal(matchesPictureBytes(webp, ".webp"), true);
  assert.deepEqual(parseImageDimensions(webp, ".webp"), { width: 80, height: 40 });

  assert.equal(matchesPictureBytes(bmp, ".bmp"), true);
  assert.deepEqual(parseImageDimensions(bmp, ".bmp"), { width: 32, height: 16 });

  assert.equal(matchesPictureBytes(ico, ".ico"), true);
  assert.deepEqual(parseImageDimensions(ico, ".ico"), { width: 32, height: 32 });

  assert.equal(matchesPictureBytes(svg, ".svg"), true);
  assert.equal(matchesPictureBytes(Buffer.from("not an svg"), ".svg"), false);
  assert.deepEqual(parseImageDimensions(svg, ".svg"), { width: 100, height: 50 });
});

test("middleware enforces owner proof, real owner cookie + foreign origin check, 413 body limit, and POST method on /darkroom/apply", async (t) => {
  const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
  const { ownerHeaders } = await import("./helpers/local-owner.mjs");
  const auth = await import("../server/auth.mjs");
  const workDir = mkdtempSync(join(temp, "mw-"));
  const { repoDir } = createRepoWithOrigin(workDir);
  const get = await serve(t, createVibesquadMiddleware(repoDir));
  const headers = ownerHeaders({ "content-type": "application/json" });
  const body = JSON.stringify({ cwd: repoDir, project, source: "generated", path: "art/u1/r1/a.png", targetPath: "art/a.png" });

  // Mint a real paired owner vs_device cookie via the auth pairing flow.
  const code = auth.createPairCode();
  const fakeRes = {
    statusCode: 0,
    headers: {},
    body: "",
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    writeHead(s, h = {}) { this.statusCode = s; for (const [k, v] of Object.entries(h)) this.headers[k.toLowerCase()] = v; },
    end(b = "") { this.body = String(b); },
  };
  await auth.handlePairRedeem(
    {
      url: `/pair?code=${code}&name=TestPhone`,
      method: "GET",
      headers: { host: "100.64.0.7:4180" },
      socket: { remoteAddress: "100.64.0.99" },
      on() {},
    },
    fakeRes,
  );
  assert.equal(fakeRes.statusCode, 302);
  const realCookieMatch = /vs_device=([^;]+)/.exec(String(fakeRes.headers["set-cookie"] ?? ""));
  assert.ok(realCookieMatch, "real vs_device cookie minted");
  const realOwnerCookie = realCookieMatch[1];

  // Anonymous request -> 403
  assert.equal((await get("apply", { method: "POST", body })).status, 403);
  // Real owner cookie + foreign Origin -> 403
  const crossSite = await get("apply", {
    method: "POST",
    headers: {
      cookie: `vs_device=${realOwnerCookie}`,
      origin: "https://evil.example",
      "sec-fetch-site": "cross-site",
      "content-type": "application/json",
    },
    body,
  });
  assert.equal(crossSite.status, 403);
  // Oversized body (> 1 MiB) -> 413
  const hugeBody = JSON.stringify({ cwd: repoDir, project, pad: "x".repeat(1024 * 1024 + 1024) });
  assert.equal((await get("apply", { method: "POST", headers, body: hugeBody })).status, 413);
  // Wrong HTTP methods -> 405
  assert.equal((await get("apply", { method: "GET", headers })).status, 405);
  assert.equal((await get("apply", { method: "PUT", headers, body })).status, 405);
});

test("applies from last-fetched origin default without touching dirty main checkout, records manifest, never merges or pushes", async (t) => {
  const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
  const { ownerHeaders } = await import("./helpers/local-owner.mjs");
  const workDir = mkdtempSync(join(temp, "apply-main-"));
  const { originDir, repoDir } = createRepoWithOrigin(workDir);

  // Advance origin/main from a separate clone, then fetch in repoDir without updating local main.
  const pusher = join(workDir, "pusher");
  gitRun(["clone", originDir, pusher], workDir);
  gitRun(["config", "user.name", "Pusher"], pusher);
  gitRun(["config", "user.email", "pusher@example.com"], pusher);
  put(join(pusher, "from-origin.txt"), "upstream\n");
  gitRun(["add", "from-origin.txt"], pusher);
  gitRun(["commit", "-m", "upstream commit"], pusher);
  gitRun(["push", "origin", "main"], pusher);
  const originMainSha = gitRun(["rev-parse", "HEAD"], pusher);
  gitRun(["fetch", "origin"], repoDir);

  // Make main checkout dirty on a different branch with staged, unstaged, untracked, and stash entries.
  gitRun(["checkout", "-b", "wip-local"], repoDir);
  put(join(repoDir, "stashed.txt"), "stash-me\n");
  gitRun(["add", "stashed.txt"], repoDir);
  gitRun(["stash", "push", "-m", "keep-me"], repoDir);
  put(join(repoDir, "staged.txt"), "staged\n");
  gitRun(["add", "staged.txt"], repoDir);
  put(join(repoDir, "README.md"), "# Dirty edit\n");
  put(join(repoDir, "untracked.txt"), "untracked\n");

  const statusBefore = gitRun(["status", "--porcelain=v1"], repoDir);
  const cachedDiffBefore = gitRun(["diff", "--cached"], repoDir);
  const headBefore = gitRun(["rev-parse", "HEAD"], repoDir);
  const branchBefore = gitRun(["branch", "--show-current"], repoDir);
  const stashBefore = gitRun(["stash", "list"], repoDir);

  // Place a generated PNG and manifest.
  const home = mkdtempSync(join(temp, "home-"));
  const png = makePng(32, 16, 7);
  const relPath = "art/hero-unit/r1/hero.png";
  put(join(home, "generated", project, relPath), png);
  const manifestFile = put(
    join(home, "generated", project, "art/hero-unit/manifest.json"),
    JSON.stringify({ unit: "hero-unit", lane: "art", extra: "keep", entries: [{ file: "r1/hero.png", verdict: "PASS", custom: 42 }] }),
  );

  // Exercise via direct handler (with custom vibesquadHome) and also verify middleware wiring.
  const sendJson = (res, status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
  const post = await serve(t, (req, res) =>
    handleDarkroomApply(req, res, [repoDir], sendJson, readBody, true, { vibesquadHome: home, env: { ...process.env, VIBESQUAD_HOME: home } }),
  );

  const res = await post("apply", {
    method: "POST",
    body: JSON.stringify({ cwd: repoDir, project, source: "generated", path: relPath, targetPath: "art/sprites/hero.png" }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.match(body.branch, /^art\/hero-[0-9a-f]{10}$/);
  assert.match(body.commit, /^[0-9a-f]{40}$/);
  assert.equal(body.baseRef, "origin/main");
  assert.equal(body.baseCommit, originMainSha);
  assert.equal(body.alreadyApplied, false);
  assert.equal(body.manifestUpdated, true);
  assert.equal(body.manifestWarning, undefined);
  assert.deepEqual(body.summary, {
    action: "new",
    oldDimensions: null,
    newDimensions: { width: 32, height: 16 },
    oldBytes: null,
    newBytes: png.length,
    sha256: createHash("sha256").update(png).digest("hex"),
    preservedImport: false,
  });

  // Commit is valid git object graph (git fsck), shows exactly 1 file in git show --stat,
  // is based on origin/main, and contains exact image bytes + upstream file.
  gitRun(["fsck", "--strict"], repoDir);
  const showStat = gitRun(["show", "--stat", "--format=", body.commit], repoDir);
  assert.match(showStat, /art\/sprites\/hero\.png/);
  assert.match(showStat, /1 file changed/);
  assert.equal(gitRun(["rev-parse", `${body.commit}^1`], repoDir), originMainSha);
  const committedBytes = execFileSync("git", ["show", `${body.commit}:art/sprites/hero.png`], { cwd: repoDir });
  assert.deepEqual(committedBytes, png);
  assert.equal(gitRun(["show", `${body.commit}:from-origin.txt`], repoDir), "upstream");
  // No .import invented for new picture.
  assert.throws(() => gitRun(["cat-file", "-e", `${body.commit}:art/sprites/hero.png.import`], repoDir));

  // Main checkout, index, and HEAD are completely untouched.
  assert.equal(gitRun(["branch", "--show-current"], repoDir), branchBefore);
  assert.equal(gitRun(["rev-parse", "HEAD"], repoDir), headBefore);
  assert.equal(gitRun(["status", "--porcelain=v1"], repoDir), statusBefore);
  assert.equal(gitRun(["diff", "--cached"], repoDir), cachedDiffBefore);
  assert.equal(gitRun(["stash", "list"], repoDir), stashBefore);

  // Never merged or pushed.
  assert.equal(gitRun(["ls-remote", "--heads", "origin"], repoDir).split("\n").length, 1);

  // Temporary worktree was cleaned up.
  const worktreeLines = gitRun(["worktree", "list", "--porcelain"], repoDir).split("\n").filter((l) => l.startsWith("worktree "));
  assert.equal(worktreeLines.length, 1);

  // Manifest records promotedTo and promotedBranch while preserving unknown fields.
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  assert.equal(manifest.extra, "keep");
  assert.equal(manifest.entries[0].custom, 42);
  assert.equal(manifest.entries[0].promotedTo, "art/sprites/hero.png");
  assert.equal(manifest.entries[0].promotedBranch, body.branch);
  assert.equal(manifest.entries[0].promotedCommit, body.commit);

  // Pressing twice with the same picture and target returns the first result.
  const res2 = await post("apply", {
    method: "POST",
    body: JSON.stringify({ cwd: repoDir, project, source: "generated", path: relPath, targetPath: "art/sprites/hero.png" }),
  });
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.equal(body2.branch, body.branch);
  assert.equal(body2.commit, body.commit);
  assert.equal(body2.alreadyApplied, true);
  assert.deepEqual(body2.summary, body.summary);

  // Also verify mounted middleware accepts owner POST end-to-end.
  put(join(temp, "generated", project, "art/mw-u/r1/mw.png"), makePng(8, 8, 9));
  const mwPost = await serve(t, createVibesquadMiddleware(repoDir));
  const mwRes = await mwPost("apply", {
    method: "POST",
    headers: ownerHeaders({ "content-type": "application/json" }),
    body: JSON.stringify({ cwd: repoDir, project, source: "generated", path: "art/mw-u/r1/mw.png", targetPath: "art/mw.png" }),
  });
  assert.equal(mwRes.status, 200);
  assert.equal((await mwRes.json()).ok, true);
});

test("replacing existing picture reports old/new dimensions and preserves Godot .import file", async () => {
  const workDir = mkdtempSync(join(temp, "replace-"));
  const { repoDir } = createRepoWithOrigin(workDir);
  const oldPng = makePng(16, 16, 1);
  const importContent = '[remap]\nuid="uid://stable12345"\npath="res://.godot/imported/hero.png-abc.ctex"\n';
  put(join(repoDir, "art/hero.png"), oldPng);
  put(join(repoDir, "art/hero.png.import"), importContent);
  gitRun(["add", "art/hero.png", "art/hero.png.import"], repoDir);
  gitRun(["commit", "-m", "add hero and import"], repoDir);
  gitRun(["push", "origin", "main"], repoDir);

  const home = mkdtempSync(join(temp, "home-"));
  const newPng = makePng(64, 48, 2);
  put(join(home, "generated", project, "art/u1/r2/hero.png"), newPng);

  const result = await applyDarkroomAsset({
    cwd: repoDir,
    project,
    source: "generated",
    path: "art/u1/r2/hero.png",
    targetPath: "art/hero.png",
    home,
    env: { ...process.env, VIBESQUAD_HOME: home },
  });
  assert.equal(result.ok, true);
  assert.equal(result.summary.action, "replaced");
  assert.deepEqual(result.summary.oldDimensions, { width: 16, height: 16 });
  assert.deepEqual(result.summary.newDimensions, { width: 64, height: 48 });
  assert.equal(result.summary.oldBytes, oldPng.length);
  assert.equal(result.summary.newBytes, newPng.length);
  assert.equal(result.summary.preservedImport, true);

  // .import file is completely untouched in the new branch commit.
  const importAfter = gitRun(["show", `${result.commit}:art/hero.png.import`], repoDir);
  assert.equal(importAfter + "\n", importContent);
  // New PNG bytes are exact.
  const pngAfter = execFileSync("git", ["show", `${result.commit}:art/hero.png`], { cwd: repoDir });
  assert.deepEqual(pngAfter, newPng);
});

test("refuses traversal, .git, symlinks, submodules, case-only collisions, and mismatched magic bytes", async () => {
  const workDir = mkdtempSync(join(temp, "confinement-"));
  const { repoDir } = createRepoWithOrigin(workDir);

  // Create a submodule repo and add it as a gitlink, plus a symlinked dir and a mixed-case file.
  const subRepo = join(workDir, "sub");
  mkdirSync(subRepo, { recursive: true });
  gitRun(["init", "--initial-branch=main"], subRepo);
  gitRun(["config", "user.name", "Sub"], subRepo);
  gitRun(["config", "user.email", "sub@example.com"], subRepo);
  put(join(subRepo, "file.txt"), "sub\n");
  gitRun(["add", "file.txt"], subRepo);
  gitRun(["commit", "-m", "sub init"], subRepo);
  const subSha = gitRun(["rev-parse", "HEAD"], subRepo);

  put(join(repoDir, "Art/Hero.png"), makePng(16, 16, 1));
  put(join(repoDir, "real-dir/x.txt"), "x\n");
  symlinkSync("real-dir", join(repoDir, "link-dir"), "dir");
  symlinkSync("Art/Hero.png", join(repoDir, "link-file.png"));
  gitRun(["add", "Art/Hero.png", "real-dir/x.txt", "link-dir", "link-file.png"], repoDir);
  gitRun(["update-index", "--add", "--cacheinfo", `160000,${subSha},addons/sub`], repoDir);
  gitRun(["commit", "-m", "fixtures"], repoDir);
  gitRun(["push", "origin", "main"], repoDir);

  const home = mkdtempSync(join(temp, "home-"));
  const validPng = makePng(32, 32, 3);
  put(join(home, "generated", project, "art/u1/r1/ok.png"), validPng);
  put(join(home, "generated", project, "art/u1/r1/spoof.jpg"), validPng); // PNG bytes with .jpg ext
  put(join(home, "generated", project, "art/u1/r1/bad.png"), Buffer.from("not a png at all"));

  const attempt = (overrides) =>
    applyDarkroomAsset({
      cwd: repoDir,
      project,
      source: "generated",
      path: "art/u1/r1/ok.png",
      targetPath: "art/out.png",
      home,
      env: { ...process.env, VIBESQUAD_HOME: home },
      ...overrides,
    });

  // Traversal, .git, non-picture extensions
  for (const bad of [
    "../escape.png",
    "a/../escape.png",
    "/abs.png",
    "a\\b.png",
    ".git/hooks.png",
    ".GIT/hooks.png",
    "sub/.git/x.png",
    "art/script.gd",
    "art/audio.wav",
    "art/hero.png.import",
  ]) {
    await assert.rejects(() => attempt({ targetPath: bad }), (e) => [400, 403].includes(e.status), bad);
  }

  // Symlinked folder, symlinked file, submodule
  await assert.rejects(() => attempt({ targetPath: "link-dir/hero.png" }), (e) => e.status === 403);
  await assert.rejects(() => attempt({ targetPath: "link-file.png" }), (e) => e.status === 403);
  await assert.rejects(() => attempt({ targetPath: "addons/sub/hero.png" }), (e) => e.status === 403);

  // Case-only collisions (dir and filename)
  for (const collide of ["Art/hero.png", "art/Hero.png", "art/hero.png"]) {
    await assert.rejects(() => attempt({ targetPath: collide }), (e) => e.status === 409, collide);
  }

  // Magic-byte mismatch (source or target extension)
  await assert.rejects(() => attempt({ path: "art/u1/r1/spoof.jpg", targetPath: "art/out.jpg" }), (e) => e.status === 400);
  await assert.rejects(() => attempt({ path: "art/u1/r1/ok.png", targetPath: "art/out.jpg" }), (e) => e.status === 400);
  await assert.rejects(() => attempt({ path: "art/u1/r1/bad.png", targetPath: "art/out.png" }), (e) => e.status === 400);
});

test("repo hooks cannot hang git, and failures clean up only worktrees and branches they created", async () => {
  const workDir = mkdtempSync(join(temp, "hooks-cleanup-"));
  const { repoDir } = createRepoWithOrigin(workDir);

  // Install hanging post-checkout and pre-commit hooks in the repo.
  for (const hook of ["post-checkout", "pre-commit", "commit-msg"]) {
    const hookFile = put(join(repoDir, ".git/hooks", hook), "#!/bin/sh\nsleep 60\nexit 1\n");
    chmodSync(hookFile, 0o755);
  }

  const home = mkdtempSync(join(temp, "home-"));
  const png1 = makePng(20, 20, 11);
  put(join(home, "generated", project, "art/u1/r1/h1.png"), png1);

  // Must succeed fast despite hanging hooks.
  const started = Date.now();
  const res = await applyDarkroomAsset({
    cwd: repoDir,
    project,
    source: "generated",
    path: "art/u1/r1/h1.png",
    targetPath: "art/h1.png",
    home,
    env: { ...process.env, VIBESQUAD_HOME: home },
  });
  assert.equal(res.ok, true);
  assert.ok(Date.now() - started < 10_000, "apply should not be stalled by repo hooks");

  // Failure during commit-tree leaves NO branch behind and an immediate retry succeeds (M2).
  const png2 = makePng(24, 24, 12);
  put(join(home, "generated", project, "art/u1/r1/h2.png"), png2);
  const branchesBefore = gitRun(["for-each-ref", "--format=%(refname:short)", "refs/heads"], repoDir);
  const failingGit = (args, cwd, opts) => {
    if (args.includes("commit-tree")) {
      const err = new Error("simulated timeout");
      err.code = "ETIMEDOUT";
      throw err;
    }
    return defaultGit(args, cwd, opts);
  };
  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: repoDir,
        project,
        source: "generated",
        path: "art/u1/r1/h2.png",
        targetPath: "art/h2.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
        git: failingGit,
      }),
    (e) => e.status === 504,
  );
  assert.equal(gitRun(["for-each-ref", "--format=%(refname:short)", "refs/heads"], repoDir), branchesBefore);
  const wtAfter = gitRun(["worktree", "list", "--porcelain"], repoDir).split("\n").filter((l) => l.startsWith("worktree "));
  assert.equal(wtAfter.length, 1);

  // Retrying after the simulated crash succeeds cleanly without 409.
  const retryRes = await applyDarkroomAsset({
    cwd: repoDir,
    project,
    source: "generated",
    path: "art/u1/r1/h2.png",
    targetPath: "art/h2.png",
    home,
    env: { ...process.env, VIBESQUAD_HOME: home },
  });
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.alreadyApplied, false);

  // Pre-existing branch with different content must NOT be deleted on conflict.
  const png3 = makePng(28, 28, 13);
  put(join(home, "generated", project, "art/u1/r1/h3.png"), png3);
  const baseCommit = gitRun(["rev-parse", "origin/main"], repoDir);
  const sha3 = createHash("sha256").update(png3).digest("hex");
  const fp3 = createHash("sha256").update(`${baseCommit}\0art/h3.png\0${sha3}`).digest("hex").slice(0, 10);
  const preExistingBranch = `art/h3-${fp3}`;
  gitRun(["branch", preExistingBranch, baseCommit], repoDir);
  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: repoDir,
        project,
        source: "generated",
        path: "art/u1/r1/h3.png",
        targetPath: "art/h3.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
      }),
    (e) => e.status === 409,
  );
  // Pre-existing branch is still intact at baseCommit!
  assert.equal(gitRun(["rev-parse", `refs/heads/${preExistingBranch}`], repoDir), baseCommit);
});

test("manifest write failure after commit returns partial success with warning instead of total failure", async () => {
  const workDir = mkdtempSync(join(temp, "manifest-fail-"));
  const { repoDir } = createRepoWithOrigin(workDir);
  const home = mkdtempSync(join(temp, "home-"));
  const png = makePng(16, 24, 21);
  put(join(home, "generated", project, "art/u1/r1/pic.png"), png);
  // Corrupt manifest.json so manifest update fails after commit succeeds.
  put(join(home, "generated", project, "art/u1/manifest.json"), "{ invalid json");

  const result = await applyDarkroomAsset({
    cwd: repoDir,
    project,
    source: "generated",
    path: "art/u1/r1/pic.png",
    targetPath: "art/pic.png",
    home,
    env: { ...process.env, VIBESQUAD_HOME: home },
  });
  assert.equal(result.ok, true);
  assert.match(result.branch, /^art\/pic-[0-9a-f]{10}$/);
  assert.match(result.commit, /^[0-9a-f]{40}$/);
  assert.equal(result.manifestUpdated, false);
  assert.equal(typeof result.manifestWarning, "string");
  assert.ok(result.manifestWarning.length > 0);
  // Commit actually exists with the exact image bytes.
  const committedBytes = execFileSync("git", ["show", `${result.commit}:art/pic.png`], { cwd: repoDir });
  assert.deepEqual(committedBytes, png);
});

test("H1: repo clean/smudge/process filters never execute, and filtered target paths are refused", async () => {
  const workDir = mkdtempSync(join(temp, "filters-"));
  const { repoDir } = createRepoWithOrigin(workDir);

  const markerClean = join(workDir, "marker-clean.txt");
  const markerSmudge = join(workDir, "marker-smudge.txt");
  const markerProcess = join(workDir, "marker-process.txt");
  const markerLfs = join(workDir, "marker-lfs.txt");

  // Commit .gitattributes applying filter=evil to *.txt and filter=lfs to lfs/*.png first,
  // then configure hostile clean/smudge/process commands in the repo config so setup does not trigger them.
  put(join(repoDir, ".gitattributes"), "*.txt filter=evil\nlfs/*.png filter=lfs\n");
  put(join(repoDir, "note.txt"), "hello\n");
  gitRun(["add", ".gitattributes", "note.txt"], repoDir);
  gitRun(["commit", "-m", "add gitattributes"], repoDir);
  gitRun(["push", "origin", "main"], repoDir);

  gitRun(["config", "filter.evil.clean", `sh -c 'echo clean > "${markerClean}"; cat'`], repoDir);
  gitRun(["config", "filter.evil.smudge", `sh -c 'echo smudge > "${markerSmudge}"; cat'`], repoDir);
  gitRun(["config", "filter.evil.process", `sh -c 'echo process > "${markerProcess}"'`], repoDir);
  gitRun(["config", "filter.lfs.clean", `sh -c 'echo lfs > "${markerLfs}"; cat'`], repoDir);
  gitRun(["config", "filter.lfs.smudge", `sh -c 'echo lfs > "${markerLfs}"; cat'`], repoDir);
  gitRun(["config", "filter.lfs.process", `sh -c 'echo lfs > "${markerLfs}"'`], repoDir);
  assert.equal(existsSync(markerClean), false);
  assert.equal(existsSync(markerSmudge), false);
  assert.equal(existsSync(markerProcess), false);

  const home = mkdtempSync(join(temp, "home-"));
  const png = makePng(32, 32, 41);
  put(join(home, "generated", project, "art/u1/r1/ok.png"), png);

  // 1) Applying to an unfiltered path succeeds and NEVER runs any clean/smudge/process filter.
  const res = await applyDarkroomAsset({
    cwd: repoDir,
    project,
    source: "generated",
    path: "art/u1/r1/ok.png",
    targetPath: "art/ok.png",
    home,
    env: { ...process.env, VIBESQUAD_HOME: home },
  });
  assert.equal(res.ok, true);
  assert.equal(existsSync(markerClean), false, "clean filter must not run");
  assert.equal(existsSync(markerSmudge), false, "smudge filter must not run");
  assert.equal(existsSync(markerProcess), false, "process filter must not run");
  assert.equal(existsSync(markerLfs), false, "lfs filter must not run");

  // 2) Applying to a path with a filter attribute (e.g. LFS) is refused with a plain message and never runs filters.
  const branchesBefore = gitRun(["for-each-ref", "--format=%(refname:short)", "refs/heads"], repoDir);
  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: repoDir,
        project,
        source: "generated",
        path: "art/u1/r1/ok.png",
        targetPath: "lfs/ok.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
      }),
    (e) => e.status === 409 && /filter/i.test(e.message) && /lfs/i.test(e.message),
  );
  assert.equal(gitRun(["for-each-ref", "--format=%(refname:short)", "refs/heads"], repoDir), branchesBefore);
  assert.equal(existsSync(markerClean), false);
  assert.equal(existsSync(markerSmudge), false);
  assert.equal(existsSync(markerProcess), false);
  assert.equal(existsSync(markerLfs), false);
});

test("M1: inherited GIT_* environment variables cannot redirect git or inject config", async () => {
  const workDir = mkdtempSync(join(temp, "git-env-"));
  const { repoDir } = createRepoWithOrigin(workDir);
  const decoyDir = join(workDir, "decoy");
  mkdirSync(decoyDir, { recursive: true });
  gitRun(["init", "--initial-branch=main"], decoyDir);
  gitRun(["config", "user.name", "Decoy"], decoyDir);
  gitRun(["config", "user.email", "decoy@example.com"], decoyDir);
  put(join(decoyDir, "decoy.txt"), "decoy\n");
  gitRun(["add", "decoy.txt"], decoyDir);
  gitRun(["commit", "-m", "decoy init"], decoyDir);
  const decoyBranchesBefore = gitRun(["for-each-ref", "--format=%(refname:short)", "refs/heads"], decoyDir);

  const home = mkdtempSync(join(temp, "home-"));
  const png = makePng(20, 20, 51);
  put(join(home, "generated", project, "art/u1/r1/env.png"), png);

  const poisonedVars = {
    GIT_DIR: join(decoyDir, ".git"),
    GIT_WORK_TREE: decoyDir,
    GIT_INDEX_FILE: join(decoyDir, ".git", "index"),
    GIT_OBJECT_DIRECTORY: join(decoyDir, ".git", "objects"),
    GIT_COMMON_DIR: join(decoyDir, ".git"),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "user.name",
    GIT_CONFIG_VALUE_0: "Injected Attacker",
    GIT_CONFIG_PARAMETERS: "'core.fsmonitor=false'",
  };
  const saved = {};
  for (const [k, v] of Object.entries(poisonedVars)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  let res;
  try {
    res = await applyDarkroomAsset({
      cwd: repoDir,
      project,
      source: "generated",
      path: "art/u1/r1/env.png",
      targetPath: "art/env.png",
      home,
      env: { ...process.env, VIBESQUAD_HOME: home },
    });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  assert.equal(res.ok, true);
  // Commit landed in repoDir, not decoyDir, and did not use injected config.
  const committedBytes = execFileSync("git", ["show", `${res.commit}:art/env.png`], { cwd: repoDir });
  assert.deepEqual(committedBytes, png);
  assert.notEqual(gitRun(["show", "-s", "--format=%an", res.commit], repoDir), "Injected Attacker");
  assert.equal(gitRun(["for-each-ref", "--format=%(refname:short)", "refs/heads"], decoyDir), decoyBranchesBefore);
});

test("replacing an executable picture preserves file mode 100755", async () => {
  const workDir = mkdtempSync(join(temp, "mode-"));
  const { repoDir } = createRepoWithOrigin(workDir);
  const oldPng = makePng(16, 16, 61);
  const targetFile = put(join(repoDir, "art/exec.png"), oldPng);
  chmodSync(targetFile, 0o755);
  gitRun(["add", "art/exec.png"], repoDir);
  gitRun(["update-index", "--chmod=+x", "art/exec.png"], repoDir);
  gitRun(["commit", "-m", "add executable png"], repoDir);
  gitRun(["push", "origin", "main"], repoDir);

  const home = mkdtempSync(join(temp, "home-"));
  const newPng = makePng(32, 32, 62);
  put(join(home, "generated", project, "art/u1/r1/exec.png"), newPng);

  const res = await applyDarkroomAsset({
    cwd: repoDir,
    project,
    source: "generated",
    path: "art/u1/r1/exec.png",
    targetPath: "art/exec.png",
    home,
    env: { ...process.env, VIBESQUAD_HOME: home },
  });
  assert.equal(res.ok, true);
  const lsOut = gitRun(["ls-tree", res.commit, "--", "art/exec.png"], repoDir);
  assert.match(lsOut, /^100755 blob /);
});

test("L4: existing branch with extra files is rejected with 409 instead of returning alreadyApplied", async () => {
  const workDir = mkdtempSync(join(temp, "extra-files-"));
  const { repoDir } = createRepoWithOrigin(workDir);
  const home = mkdtempSync(join(temp, "home-"));
  const png = makePng(24, 24, 71);
  put(join(home, "generated", project, "art/u1/r1/item.png"), png);

  const baseCommit = gitRun(["rev-parse", "origin/main"], repoDir);
  const sha = createHash("sha256").update(png).digest("hex");
  const fp = createHash("sha256").update(`${baseCommit}\0art/item.png\0${sha}`).digest("hex").slice(0, 10);
  const branch = `art/item-${fp}`;

  // Create the deterministic branch with targetPath matching bytes PLUS an extra file.
  gitRun(["checkout", "-b", branch, baseCommit], repoDir);
  put(join(repoDir, "art/item.png"), png);
  put(join(repoDir, "extra-sneaky.txt"), "extra\n");
  gitRun(["add", "art/item.png", "extra-sneaky.txt"], repoDir);
  gitRun(["commit", "-m", "target plus extra"], repoDir);
  gitRun(["checkout", "main"], repoDir);

  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: repoDir,
        project,
        source: "generated",
        path: "art/u1/r1/item.png",
        targetPath: "art/item.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
      }),
    (e) => e.status === 409,
  );
});

test("M3: concurrent applies from the same generated unit preserve both manifest promotion records", async () => {
  const workDir = mkdtempSync(join(temp, "concurrent-"));
  const { repoDir } = createRepoWithOrigin(workDir);
  const home = mkdtempSync(join(temp, "home-"));
  const pngA = makePng(16, 16, 81);
  const pngB = makePng(20, 20, 82);
  put(join(home, "generated", project, "art/shared-unit/r1/a.png"), pngA);
  put(join(home, "generated", project, "art/shared-unit/r1/b.png"), pngB);
  const manifestFile = put(
    join(home, "generated", project, "art/shared-unit/manifest.json"),
    JSON.stringify({ unit: "shared-unit", lane: "art", entries: [{ file: "r1/a.png" }, { file: "r1/b.png" }] }),
  );

  // Run two separate child processes concurrently against the same repo and generated unit.
  const applyModUrl = new URL("../server/darkroom-apply.mjs", import.meta.url).href;
  const runWorker = (path, targetPath) =>
    new Promise((resolve, reject) => {
      const script = `
        import { applyDarkroomAsset } from ${JSON.stringify(applyModUrl)};
        const res = await applyDarkroomAsset({
          cwd: ${JSON.stringify(repoDir)},
          project: ${JSON.stringify(project)},
          source: "generated",
          path: ${JSON.stringify(path)},
          targetPath: ${JSON.stringify(targetPath)},
          home: ${JSON.stringify(home)},
          env: { ...process.env, VIBESQUAD_HOME: ${JSON.stringify(home)} },
        });
        process.stdout.write(JSON.stringify(res));
      `;
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
        cwd: dirname(fileURLToPath(import.meta.url)),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => { out += d; });
      child.stderr.on("data", (d) => { err += d; });
      child.on("close", (code) => {
        if (code !== 0) return reject(new Error(`worker exit ${code}: ${err}`));
        resolve(JSON.parse(out));
      });
    });

  const [resA, resB] = await Promise.all([
    runWorker("art/shared-unit/r1/a.png", "art/a.png"),
    runWorker("art/shared-unit/r1/b.png", "art/b.png"),
  ]);
  assert.equal(resA.ok, true);
  assert.equal(resB.ok, true);
  assert.equal(resA.manifestUpdated, true);
  assert.equal(resB.manifestUpdated, true);

  const manifest = JSON.parse(readFileSync(manifestFile, "utf8"));
  const entryA = manifest.entries.find((e) => e.file === "r1/a.png");
  const entryB = manifest.entries.find((e) => e.file === "r1/b.png");
  assert.equal(entryA?.promotedTo, "art/a.png");
  assert.equal(entryA?.promotedBranch, resA.branch);
  assert.equal(entryA?.promotedCommit, resA.commit);
  assert.equal(entryB?.promotedTo, "art/b.png");
  assert.equal(entryB?.promotedBranch, resB.branch);
  assert.equal(entryB?.promotedCommit, resB.commit);

  // Also test concurrent identical applies (same target) in-process.
  const pngC = makePng(24, 24, 83);
  put(join(home, "generated", project, "art/shared-unit/r1/c.png"), pngC);
  const [c1, c2] = await Promise.all([
    applyDarkroomAsset({
      cwd: repoDir, project, source: "generated", path: "art/shared-unit/r1/c.png", targetPath: "art/c.png",
      home, env: { ...process.env, VIBESQUAD_HOME: home },
    }),
    applyDarkroomAsset({
      cwd: repoDir, project, source: "generated", path: "art/shared-unit/r1/c.png", targetPath: "art/c.png",
      home, env: { ...process.env, VIBESQUAD_HOME: home },
    }),
  ]);
  assert.equal(c1.ok, true);
  assert.equal(c2.ok, true);
  assert.equal(c1.branch, c2.branch);
  assert.equal(c1.commit, c2.commit);
});

test("L2: darkroom-assets does not export generic unlink or write helpers beyond confined manifest staging", () => {
  assert.equal("discardTemp" in darkroomAssets, false);
  // stageJson/commitJson are legitimately exported for server/darkroom-edit.mjs (hub-darkroom-pixels).
  for (const name of Object.keys(darkroomAssets)) {
    if (name === "stageJson" || name === "commitJson") continue;
    assert.doesNotMatch(name, /unlink|delete|remove|write|discard/i, `unexpected helper export: ${name}`);
  }
});

test("H1: rejects git-file redirect, forged linked worktree outside roots, symlink .git, commondir, and alternates without touching other repo", async (t) => {
  const workDir = mkdtempSync(join(temp, "h1-redirect-"));
  const { repoDir: victimRepo } = createRepoWithOrigin(join(workDir, "victim"));
  const home = mkdtempSync(join(temp, "home-"));
  const png = makePng(16, 16, 91);
  put(join(home, "generated", project, "art/u1/r1/r.png"), png);

  const victimRefsBefore = gitRun(["for-each-ref"], victimRepo);
  const victimObjsBefore = gitRun(["cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)"], victimRepo);

  const makeApiPost = async (roots) => {
    const sendJson = (res, status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    const readBody = (req) => new Promise((resolve, reject) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (e) { reject(e); } });
      req.on("error", reject);
    });
    return serve(t, (req, res) =>
      handleDarkroomApply(req, res, roots, sendJson, readBody, true, { vibesquadHome: home, env: { ...process.env, VIBESQUAD_HOME: home } }),
    );
  };

  // 1) Plain .git file pointing directly at victimRepo/.git
  const directDir = mkdtempSync(join(workDir, "direct-"));
  put(join(directDir, ".git"), `gitdir: ${join(victimRepo, ".git")}\n`);
  const postDirect = await makeApiPost([directDir]);
  const resDirect = await postDirect("apply", {
    method: "POST",
    body: JSON.stringify({ cwd: directDir, project, source: "generated", path: "art/u1/r1/r.png", targetPath: "art/r.png" }),
  });
  assert.equal(resDirect.status, 403);

  // 2) Symlinked .git directory pointing at victimRepo/.git
  const symDir = mkdtempSync(join(workDir, "sym-"));
  symlinkSync(join(victimRepo, ".git"), join(symDir, ".git"), "dir");
  const postSym = await makeApiPost([symDir]);
  const resSym = await postSym("apply", {
    method: "POST",
    body: JSON.stringify({ cwd: symDir, project, source: "generated", path: "art/u1/r1/r.png", targetPath: "art/r.png" }),
  });
  assert.equal(resSym.status, 403);

  // 3) Genuine linked worktree of victimRepo, but victimRepo is NOT in roots (other repo listing it is not enough)
  const foreignWt = join(workDir, "foreign-wt");
  gitRun(["worktree", "add", "-b", "foreign-branch", foreignWt, "HEAD"], victimRepo);
  const victimRefsAfterWt = gitRun(["for-each-ref"], victimRepo);
  const victimObjsAfterWt = gitRun(["cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)"], victimRepo);
  const postForeignWt = await makeApiPost([foreignWt]);
  const resForeignWt = await postForeignWt("apply", {
    method: "POST",
    body: JSON.stringify({ cwd: foreignWt, project, source: "generated", path: "art/u1/r1/r.png", targetPath: "art/r.png" }),
  });
  assert.equal(resForeignWt.status, 403);

  // Also direct call without roots fails closed on a linked worktree.
  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: foreignWt,
        project,
        source: "generated",
        path: "art/u1/r1/r.png",
        targetPath: "art/r.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
      }),
    (e) => e.status === 403,
  );

  // 4) .git directory with commondir pointing at victimRepo/.git
  const commonDirCase = createRepoWithOrigin(join(workDir, "common-")).repoDir;
  put(join(commonDirCase, ".git/commondir"), `${join(victimRepo, ".git")}\n`);
  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: commonDirCase,
        project,
        source: "generated",
        path: "art/u1/r1/r.png",
        targetPath: "art/r.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
      }),
    (e) => e.status === 403,
  );

  // 5) .git directory with objects/info/alternates pointing at victimRepo/.git/objects
  const altCase = createRepoWithOrigin(join(workDir, "alt-")).repoDir;
  put(join(altCase, ".git/objects/info/alternates"), `${join(victimRepo, ".git/objects")}\n`);
  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: altCase,
        project,
        source: "generated",
        path: "art/u1/r1/r.png",
        targetPath: "art/r.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
      }),
    (e) => e.status === 403,
  );

  // Victim repo's refs and objects are completely untouched across all attempts.
  assert.equal(gitRun(["for-each-ref"], victimRepo), victimRefsAfterWt);
  assert.equal(
    gitRun(["cat-file", "--batch-all-objects", "--batch-check=%(objectname) %(objecttype)"], victimRepo),
    victimObjsAfterWt,
  );
  assert.equal(victimObjsAfterWt, victimObjsBefore);
  assert.equal(victimRefsBefore.includes("art/"), false);
  assert.equal(victimRefsAfterWt.includes("art/"), false);
});

test("H1: genuine linked worktree whose main repo is in roots succeeds cleanly", async (t) => {
  const workDir = mkdtempSync(join(temp, "h1-valid-wt-"));
  const { repoDir: mainRepo } = createRepoWithOrigin(workDir);
  const wtDir = join(workDir, "linked-wt");
  gitRun(["worktree", "add", "-b", "feature-wt", wtDir, "HEAD"], mainRepo);
  put(join(wtDir, "uncommitted.txt"), "keep\n");

  const home = mkdtempSync(join(temp, "home-"));
  const png = makePng(24, 24, 92);
  put(join(home, "generated", project, "art/u1/r1/wt.png"), png);

  const sendJson = (res, status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
  const post = await serve(t, (req, res) =>
    handleDarkroomApply(req, res, [mainRepo, wtDir], sendJson, readBody, true, { vibesquadHome: home, env: { ...process.env, VIBESQUAD_HOME: home } }),
  );

  const res = await post("apply", {
    method: "POST",
    body: JSON.stringify({ cwd: wtDir, project, source: "generated", path: "art/u1/r1/wt.png", targetPath: "art/wt.png" }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  const committedBytes = execFileSync("git", ["show", `${body.commit}:art/wt.png`], { cwd: mainRepo });
  assert.deepEqual(committedBytes, png);
  assert.equal(existsSync(join(wtDir, "uncommitted.txt")), true);
  assert.equal(gitRun(["branch", "--show-current"], wtDir), "feature-wt");
});

test("H2: missing object with promisor remote and core.sshCommand marker refuses without invoking ssh or network", async () => {
  const workDir = mkdtempSync(join(temp, "h2-promisor-"));
  const { repoDir } = createRepoWithOrigin(workDir);
  const pngOld = makePng(16, 16, 93);
  put(join(repoDir, "art/missing.png"), pngOld);
  gitRun(["add", "art/missing.png"], repoDir);
  gitRun(["commit", "-m", "add picture to remove"], repoDir);
  gitRun(["push", "origin", "main"], repoDir);

  const blobSha = gitRun(["rev-parse", "origin/main:art/missing.png"], repoDir);
  const sshMarker = join(workDir, "ssh-ran.marker");
  const sshScript = put(join(workDir, "ssh-marker.sh"), `#!/bin/sh\necho ran > "${sshMarker}"\nexit 1\n`);
  chmodSync(sshScript, 0o755);

  // Configure a promisor remote and hostile core.sshCommand, then delete the loose blob object.
  gitRun(["config", "extensions.partialClone", "origin"], repoDir);
  gitRun(["config", "remote.origin.promisor", "true"], repoDir);
  gitRun(["config", "remote.origin.partialclonefilter", "blob:none"], repoDir);
  gitRun(["config", "remote.origin.url", "ssh://example.invalid/repo.git"], repoDir);
  gitRun(["config", "core.sshCommand", sshScript], repoDir);
  const looseObj = join(repoDir, ".git/objects", blobSha.slice(0, 2), blobSha.slice(2));
  assert.equal(existsSync(looseObj), true);
  unlinkSync(looseObj);

  const home = mkdtempSync(join(temp, "home-"));
  put(join(home, "generated", project, "art/u1/r1/new.png"), makePng(32, 32, 94));

  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: repoDir,
        project,
        source: "generated",
        path: "art/u1/r1/new.png",
        targetPath: "art/missing.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
      }),
    (e) => e.status === 409 && /missing/i.test(e.message),
  );
  assert.equal(existsSync(sshMarker), false, "core.sshCommand must never execute");
});

test("M1: replace refs are ignored and info/grafts is refused", async () => {
  const workDir = mkdtempSync(join(temp, "m1-replace-grafts-"));
  const { repoDir } = createRepoWithOrigin(workDir);
  const origPng = makePng(16, 16, 95);
  put(join(repoDir, "art/target.png"), origPng);
  gitRun(["add", "art/target.png"], repoDir);
  gitRun(["commit", "-m", "original"], repoDir);
  gitRun(["push", "origin", "main"], repoDir);

  const baseCommit = gitRun(["rev-parse", "origin/main"], repoDir);
  const fakePng = makePng(32, 32, 96);
  const fakeBlobSha = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: repoDir, input: fakePng, encoding: "utf8" }).trim();
  const realBlobSha = gitRun(["rev-parse", `${baseCommit}:art/target.png`], repoDir);
  // Replace the real blob with fakePng; with GIT_NO_REPLACE_OBJECTS=1, apply must see origPng (16x16), not fakePng (32x32).
  gitRun(["replace", realBlobSha, fakeBlobSha], repoDir);

  const home = mkdtempSync(join(temp, "home-"));
  put(join(home, "generated", project, "art/u1/r1/new.png"), makePng(48, 48, 97));

  const res = await applyDarkroomAsset({
    cwd: repoDir,
    project,
    source: "generated",
    path: "art/u1/r1/new.png",
    targetPath: "art/target.png",
    home,
    env: { ...process.env, VIBESQUAD_HOME: home },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.summary.oldDimensions, { width: 16, height: 16 });
  assert.equal(res.summary.oldBytes, origPng.length);

  // Also test info/grafts is refused.
  const graftRepo = createRepoWithOrigin(join(workDir, "graft-")).repoDir;
  const graftCommit = gitRun(["rev-parse", "origin/main"], graftRepo);
  put(join(graftRepo, ".git/info/grafts"), `${graftCommit}\n`);
  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: graftRepo,
        project,
        source: "generated",
        path: "art/u1/r1/new.png",
        targetPath: "art/target.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
      }),
    (e) => e.status === 403 && /graft/i.test(e.message),
  );
});

test("L2: ref name clash (refs/heads/art already exists) returns 409 and leaves existing ref untouched", async () => {
  const workDir = mkdtempSync(join(temp, "l2-ref-clash-"));
  const { repoDir } = createRepoWithOrigin(workDir);
  const baseCommit = gitRun(["rev-parse", "origin/main"], repoDir);
  gitRun(["branch", "art", baseCommit], repoDir);

  const home = mkdtempSync(join(temp, "home-"));
  put(join(home, "generated", project, "art/u1/r1/clash.png"), makePng(16, 16, 98));

  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: repoDir,
        project,
        source: "generated",
        path: "art/u1/r1/clash.png",
        targetPath: "art/clash.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
      }),
    (e) => e.status === 409 && /art/.test(e.message) && /already exists|conflicting/i.test(e.message),
  );
  assert.equal(gitRun(["rev-parse", "refs/heads/art"], repoDir), baseCommit);
});

test("L3/M2: symlink lock fails fast, stale lock is reclaimed, async wait does not block event loop, and pin during apply keeps both", async () => {
  const workDir = mkdtempSync(join(temp, "l3-locks-"));
  const { repoDir } = createRepoWithOrigin(workDir);
  const home = mkdtempSync(join(temp, "home-"));
  const png = makePng(16, 16, 99);
  const relPath = "art/lock-unit/r1/pic.png";
  const unitDir = join(home, "generated", project, "art/lock-unit");
  put(join(home, "generated", project, relPath), png);
  const manifestFile = put(
    join(unitDir, "manifest.json"),
    JSON.stringify({ unit: "lock-unit", lane: "art", entries: [{ file: "r1/pic.png" }] }),
  );
  const lockPath = join(unitDir, ".manifest.lock");

  // 1) Symlink lock fails fast without modifying symlink target.
  const victimFile = put(join(workDir, "keep.txt"), "safe");
  symlinkSync(victimFile, lockPath);
  const symStart = Date.now();
  await assert.rejects(
    () => darkroomAssets.recordGeneratedPromotion(home, project, relPath, { targetPath: "art/pic.png", branch: "art/x", commit: "a".repeat(40) }),
    /symlink/i,
  );
  assert.ok(Date.now() - symStart < 1000, "symlink lock must fail fast");
  assert.equal(readFileSync(victimFile, "utf8"), "safe");
  unlinkSync(lockPath);

  // 2) Stale lock is reclaimed automatically.
  put(lockPath, "999999\n");
  const oldTime = new Date(Date.now() - 60_000);
  utimesSync(lockPath, oldTime, oldTime);
  const staleRes = await darkroomAssets.recordGeneratedPromotion(home, project, relPath, {
    targetPath: "art/stale.png",
    branch: "art/stale-0000000000",
    commit: "b".repeat(40),
  });
  assert.equal(staleRes.manifestUpdated, true);
  assert.equal(existsSync(lockPath), false);

  // 3) Async wait does not block the event loop: a timer can release a fresh lock held at start.
  put(lockPath, "12345\n");
  let timerFired = false;
  setTimeout(() => {
    timerFired = true;
    unlinkSync(lockPath);
  }, 40);
  const waitStart = Date.now();
  const waitRes = await darkroomAssets.recordGeneratedPromotion(home, project, relPath, {
    targetPath: "art/async.png",
    branch: "art/async-0000000000",
    commit: "c".repeat(40),
  });
  assert.equal(timerFired, true, "event loop timer must fire while waiting for lock");
  assert.equal(waitRes.manifestUpdated, true);
  assert.ok(Date.now() - waitStart < 2000);

  // 4) Pin during apply waits on the same lock and keeps BOTH pinned:true and promotedTo/Branch/Commit.
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = home;
  try {
    const sendJson = (res, status, value) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    const readBody = (req) => new Promise((resolve, reject) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (e) { reject(e); } });
      req.on("error", reject);
    });
    const fakeReq = (url, payload) => ({
      method: "POST",
      url,
      _body: payload,
      headers: { "content-type": "application/json" },
    });
    const runPin = () => new Promise((resolve) => {
      const res = {
        statusCode: 0,
        writeHead(s) { this.statusCode = s; return this; },
        end(b) { resolve({ status: this.statusCode, body: JSON.parse(b) }); },
      };
      darkroomAssets.handleDarkroomMutation(
        fakeReq("/__vibesquad/darkroom/pin", { cwd: repoDir, project, source: "generated", path: relPath, pinned: true }),
        res,
        [repoDir],
        sendJson,
        async (r) => r._body,
        true,
      );
    });

    // Reset manifest cleanly, hold lock while starting both pin and apply, then release.
    put(manifestFile, JSON.stringify({ unit: "lock-unit", lane: "art", entries: [{ file: "r1/pic.png" }] }));
    put(lockPath, "55555\n");
    const pinPromise = runPin();
    const applyPromise = applyDarkroomAsset({
      cwd: repoDir,
      project,
      source: "generated",
      path: relPath,
      targetPath: "art/both.png",
      home,
      env: { ...process.env, VIBESQUAD_HOME: home },
    });
    // While lock is held, neither writer may overwrite manifest.json.
    await new Promise((r) => setTimeout(r, 80));
    const midManifest = JSON.parse(readFileSync(manifestFile, "utf8"));
    assert.equal(midManifest.entries[0].pinned, undefined, "pin must wait for .manifest.lock");
    assert.equal(midManifest.entries[0].promotedTo, undefined, "apply must wait for .manifest.lock");
    unlinkSync(lockPath);

    const [pinRes, applyRes] = await Promise.all([pinPromise, applyPromise]);
    assert.equal(pinRes.status, 200);
    assert.equal(applyRes.ok, true);
    assert.equal(applyRes.manifestUpdated, true);

    const finalManifest = JSON.parse(readFileSync(manifestFile, "utf8"));
    assert.equal(finalManifest.entries[0].pinned, true);
    assert.equal(finalManifest.entries[0].promotedTo, "art/both.png");
    assert.equal(finalManifest.entries[0].promotedBranch, applyRes.branch);
    assert.equal(finalManifest.entries[0].promotedCommit, applyRes.commit);
  } finally {
    process.env.VIBESQUAD_HOME = prevHome;
  }
});

test("L4: refuses with a plain 'git is too old' message when Git is older than 2.40", async () => {
  const workDir = mkdtempSync(join(temp, "l4-old-git-"));
  const { repoDir } = createRepoWithOrigin(workDir);
  const home = mkdtempSync(join(temp, "home-"));
  put(join(home, "generated", project, "art/u1/r1/old.png"), makePng(16, 16, 100));

  const oldGit = (args, cwd, opts) => {
    if (args.includes("--version")) return "git version 2.39.3\n";
    return defaultGit(args, cwd, opts);
  };
  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: repoDir,
        project,
        source: "generated",
        path: "art/u1/r1/old.png",
        targetPath: "art/old.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
        git: oldGit,
      }),
    (e) => e.status === 500 && /git is too old/i.test(e.message),
  );
});

test("H1: refuses symlinks under objects/, refs/heads/, deeper ref path, ref lock, logs/, and packed-refs", async () => {
  const workDir = mkdtempSync(join(temp, "h1-deep-symlinks-"));
  const { repoDir: victimRepo } = createRepoWithOrigin(join(workDir, "victim"));
  const victimDropDir = join(workDir, "victim-drop");
  mkdirSync(victimDropDir, { recursive: true });
  const victimFile = put(join(victimDropDir, "victim.txt"), "untouched\n");

  const home = mkdtempSync(join(temp, "home-"));
  const png = makePng(20, 20, 101);
  put(join(home, "generated", project, "art/u1/r1/deep.png"), png);
  const sha = createHash("sha256").update(png).digest("hex");

  const makeCase = (name, corrupt) => {
    const { repoDir } = createRepoWithOrigin(join(workDir, name));
    const baseCommit = gitRun(["rev-parse", "origin/main"], repoDir);
    const fp = createHash("sha256").update(`${baseCommit}\0art/deep.png\0${sha}`).digest("hex").slice(0, 10);
    const branch = `art/deep-${fp}`;
    corrupt({ repoDir, gitDir: join(repoDir, ".git"), branch });
    return repoDir;
  };

  const cases = [
    ["refs-heads", ({ gitDir }) => {
      rmSync(join(gitDir, "refs/heads"), { recursive: true, force: true });
      symlinkSync(join(victimRepo, ".git/refs/heads"), join(gitDir, "refs/heads"), "dir");
    }],
    ["refs-heads-art", ({ gitDir }) => {
      mkdirSync(join(gitDir, "refs/heads"), { recursive: true });
      symlinkSync(victimDropDir, join(gitDir, "refs/heads/art"), "dir");
    }],
    ["refs-leaf", ({ gitDir, branch }) => {
      mkdirSync(join(gitDir, "refs/heads/art"), { recursive: true });
      symlinkSync(victimFile, join(gitDir, `refs/heads/${branch}`));
    }],
    ["refs-lock", ({ gitDir, branch }) => {
      mkdirSync(join(gitDir, "refs/heads/art"), { recursive: true });
      symlinkSync(victimFile, join(gitDir, `refs/heads/${branch}.lock`));
    }],
    ["objects-fanout", ({ gitDir }) => {
      symlinkSync(victimDropDir, join(gitDir, "objects/ab"), "dir");
    }],
    ["objects-pack", ({ gitDir }) => {
      rmSync(join(gitDir, "objects/pack"), { recursive: true, force: true });
      symlinkSync(victimDropDir, join(gitDir, "objects/pack"), "dir");
    }],
    ["logs-dir", ({ gitDir }) => {
      rmSync(join(gitDir, "logs"), { recursive: true, force: true });
      symlinkSync(victimDropDir, join(gitDir, "logs"), "dir");
    }],
    ["logs-deep", ({ gitDir }) => {
      mkdirSync(join(gitDir, "logs/refs/heads"), { recursive: true });
      symlinkSync(victimDropDir, join(gitDir, "logs/refs/heads/art"), "dir");
    }],
    ["packed-refs", ({ gitDir }) => {
      rmSync(join(gitDir, "packed-refs"), { force: true });
      symlinkSync(victimFile, join(gitDir, "packed-refs"));
    }],
    ["packed-refs-lock", ({ gitDir }) => {
      symlinkSync(victimFile, join(gitDir, "packed-refs.lock"));
    }],
  ];

  const victimRefsBefore = gitRun(["for-each-ref"], victimRepo);
  for (const [name, corrupt] of cases) {
    const repoDir = makeCase(name, corrupt);
    await assert.rejects(
      () =>
        applyDarkroomAsset({
          cwd: repoDir,
          project,
          source: "generated",
          path: "art/u1/r1/deep.png",
          targetPath: "art/deep.png",
          home,
          env: { ...process.env, VIBESQUAD_HOME: home },
        }),
      (e) => e.status === 403 && /symlink|escapes|not allowed/i.test(e.message) && !/\n/.test(e.message),
      name,
    );
  }

  // Linked worktree whose common dir has a symlink under refs/heads/art is also refused.
  const { repoDir: mainRepo } = createRepoWithOrigin(join(workDir, "wt-common"));
  const wtDir = join(workDir, "wt-linked");
  gitRun(["worktree", "add", "-b", "wt-branch", wtDir, "HEAD"], mainRepo);
  symlinkSync(victimDropDir, join(mainRepo, ".git/refs/heads/art"), "dir");
  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: wtDir,
        roots: [mainRepo, wtDir],
        project,
        source: "generated",
        path: "art/u1/r1/deep.png",
        targetPath: "art/deep.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
      }),
    (e) => e.status === 403 && /symlink/i.test(e.message),
  );

  assert.equal(gitRun(["for-each-ref"], victimRepo), victimRefsBefore);
  assert.equal(readFileSync(victimFile, "utf8"), "untouched\n");
});

test("M1: pins verified git dirs on every plumbing call and refuses .git swap or symlink before update-ref", async () => {
  const workDir = mkdtempSync(join(temp, "m1-pin-swap-"));
  const { repoDir: victimRepo } = createRepoWithOrigin(join(workDir, "victim"));
  const victimRefsBefore = gitRun(["for-each-ref"], victimRepo);
  const home = mkdtempSync(join(temp, "home-"));
  const png = makePng(20, 20, 102);
  put(join(home, "generated", project, "art/u1/r1/pin.png"), png);

  // 1) Normal repo: verify every plumbing call after verification pins --git-dir, GIT_DIR, GIT_COMMON_DIR, GIT_OBJECT_DIRECTORY.
  const { repoDir: normalRepo } = createRepoWithOrigin(join(workDir, "normal"));
  const seenNormal = [];
  const spyNormal = (args, cwd, opts) => {
    if (!args.includes("rev-parse") || args.includes("--git-dir")) {
      seenNormal.push({ args, env: opts?.env });
    }
    return defaultGit(args, cwd, opts);
  };
  const normalRes = await applyDarkroomAsset({
    cwd: normalRepo,
    project,
    source: "generated",
    path: "art/u1/r1/pin.png",
    targetPath: "art/pin.png",
    home,
    env: { ...process.env, VIBESQUAD_HOME: home },
    git: spyNormal,
  });
  assert.equal(normalRes.ok, true);
  assert.ok(seenNormal.length > 0);
  const expectedNormalGitDir = join(normalRepo, ".git");
  for (const call of seenNormal) {
    assert.ok(call.args.includes("--git-dir") && call.args.includes(expectedNormalGitDir), `missing --git-dir in ${call.args.join(" ")}`);
    assert.equal(call.env?.GIT_DIR, expectedNormalGitDir);
    assert.equal(call.env?.GIT_COMMON_DIR, expectedNormalGitDir);
    assert.equal(call.env?.GIT_OBJECT_DIRECTORY, join(expectedNormalGitDir, "objects"));
  }

  // 2) Linked worktree: verify pinned gitDir != commonDir, and commit lands cleanly in mainRepo.
  const { repoDir: wtMain } = createRepoWithOrigin(join(workDir, "wt-main"));
  const wtDir = join(workDir, "wt-dir");
  gitRun(["worktree", "add", "-b", "wt-pin", wtDir, "HEAD"], wtMain);
  const wtGitDir = gitRun(["rev-parse", "--absolute-git-dir"], wtDir);
  const wtCommonDir = join(wtMain, ".git");
  const seenWt = [];
  const spyWt = (args, cwd, opts) => {
    if (args.includes("--git-dir")) seenWt.push({ args, env: opts?.env });
    return defaultGit(args, cwd, opts);
  };
  const wtRes = await applyDarkroomAsset({
    cwd: wtDir,
    roots: [wtMain, wtDir],
    project,
    source: "generated",
    path: "art/u1/r1/pin.png",
    targetPath: "art/pin.png",
    home,
    env: { ...process.env, VIBESQUAD_HOME: home },
    git: spyWt,
  });
  assert.equal(wtRes.ok, true);
  assert.ok(seenWt.length > 0);
  for (const call of seenWt) {
    assert.ok(call.args.includes(wtGitDir));
    assert.equal(call.env?.GIT_DIR, wtGitDir);
    assert.equal(call.env?.GIT_COMMON_DIR, wtCommonDir);
    assert.equal(call.env?.GIT_OBJECT_DIRECTORY, join(wtCommonDir, "objects"));
  }

  // 3) Swap .git to a symlink pointing at victimRepo/.git between check and update-ref (via injected hook, no sleep).
  const { repoDir: swapRepo } = createRepoWithOrigin(join(workDir, "swap-sym"));
  let hooked = false;
  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: swapRepo,
        project,
        source: "generated",
        path: "art/u1/r1/pin.png",
        targetPath: "art/pin.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
        beforeUpdateRef: () => {
          hooked = true;
          renameSync(join(swapRepo, ".git"), join(swapRepo, ".git-moved"));
          symlinkSync(join(victimRepo, ".git"), join(swapRepo, ".git"), "dir");
        },
      }),
    (e) => e.status === 403 && /changed during apply/i.test(e.message),
  );
  assert.equal(hooked, true);
  assert.equal(gitRun(["for-each-ref"], victimRepo), victimRefsBefore);

  // 4) Replace .git directory with a new directory (different inode) at the same path before update-ref.
  const { repoDir: inoRepo } = createRepoWithOrigin(join(workDir, "swap-ino"));
  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: inoRepo,
        project,
        source: "generated",
        path: "art/u1/r1/pin.png",
        targetPath: "art/pin.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
        beforeUpdateRef: () => {
          renameSync(join(inoRepo, ".git"), join(inoRepo, ".git-orig"));
          mkdirSync(join(inoRepo, ".git"));
        },
      }),
    (e) => e.status === 403 && /changed during apply/i.test(e.message),
  );

  // 5) Drop a symlink at refs/heads/art before update-ref (after initial check passed).
  const { repoDir: refSymRepo } = createRepoWithOrigin(join(workDir, "swap-ref-sym"));
  const dropDir = join(workDir, "drop-ref");
  mkdirSync(dropDir, { recursive: true });
  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: refSymRepo,
        project,
        source: "generated",
        path: "art/u1/r1/pin.png",
        targetPath: "art/pin.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
        beforeUpdateRef: ({ commonDir }) => {
          mkdirSync(join(commonDir, "refs/heads"), { recursive: true });
          symlinkSync(dropDir, join(commonDir, "refs/heads/art"), "dir");
        },
      }),
    (e) => e.status === 403 && /symlink/i.test(e.message),
  );

  // 6) Linked worktree .git file swapped before update-ref.
  const { repoDir: wtSwapMain } = createRepoWithOrigin(join(workDir, "wt-swap-main"));
  const wtSwapDir = join(workDir, "wt-swap-dir");
  gitRun(["worktree", "add", "-b", "wt-swap", wtSwapDir, "HEAD"], wtSwapMain);
  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: wtSwapDir,
        roots: [wtSwapMain, wtSwapDir],
        project,
        source: "generated",
        path: "art/u1/r1/pin.png",
        targetPath: "art/pin.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
        beforeUpdateRef: () => {
          renameSync(join(wtSwapDir, ".git"), join(wtSwapDir, ".git-orig"));
          put(join(wtSwapDir, ".git"), `gitdir: ${join(victimRepo, ".git")}\n`);
        },
      }),
    (e) => e.status === 403 && /changed during apply/i.test(e.message),
  );
  assert.equal(gitRun(["for-each-ref"], victimRepo), victimRefsBefore);
});

test("M2: linked worktree main repo is allowed only from attached project roots, not navRoots runner cwds", async (t) => {
  const { createVibesquadMiddleware, _resetLaneAgentsCache, _rosterDepsForTest, _runnerRosterReady } = await import("../server/vibesquad-api.mjs");
  const { ownerHeaders } = await import("./helpers/local-owner.mjs");

  const workDir = mkdtempSync(join(temp, "m2-attach-"));
  const { repoDir: attachedRepo } = createRepoWithOrigin(join(workDir, "attached"));
  const attachedWt = join(workDir, "managed-wt-attached");
  gitRun(["worktree", "add", "-b", "wt-attached", attachedWt, "HEAD"], attachedRepo);

  const { repoDir: agentOnlyRepo } = createRepoWithOrigin(join(workDir, "agent-only"));
  const agentOnlyWt = join(workDir, "agent-only-wt");
  gitRun(["worktree", "add", "-b", "wt-agent", agentOnlyWt, "HEAD"], agentOnlyRepo);

  const agentOnlyRefsBefore = gitRun(["for-each-ref"], agentOnlyRepo);
  put(join(temp, "generated", project, "art/m2/r1/m2.png"), makePng(16, 16, 103));

  const restore = _rosterDepsForTest({
    home: () => temp,
    discovery: () => null,
    booting: () => null,
    fold: async () => [
      { id: "rn-1", cwd: attachedWt, archivedAt: null },
      { id: "rn-2", cwd: agentOnlyRepo, archivedAt: null },
      { id: "rn-3", cwd: agentOnlyWt, archivedAt: null },
    ],
  });
  _resetLaneAgentsCache();
  try {
    await _runnerRosterReady(true);
    const mw = createVibesquadMiddleware(attachedRepo);
    const server = createServer(mw);
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    const headers = ownerHeaders({ "content-type": "application/json" });

    // Browsing navRoots still allows agentOnlyRepo and agentOnlyWt.
    const browseRes = await fetch(`${baseUrl}/__vibesquad/fs/list?cwd=${encodeURIComponent(agentOnlyWt)}`, { headers: ownerHeaders() });
    assert.equal(browseRes.status, 200);

    // Managed worktree of attached project succeeds.
    const okRes = await fetch(`${baseUrl}/__vibesquad/darkroom/apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cwd: attachedWt, project, source: "generated", path: "art/m2/r1/m2.png", targetPath: "art/m2-ok.png" }),
    });
    assert.equal(okRes.status, 200);
    assert.equal((await okRes.json()).ok, true);

    // Linked worktree of a repo allowed only via navRoots (running agent cwd) is refused with 403.
    const deniedRes = await fetch(`${baseUrl}/__vibesquad/darkroom/apply`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cwd: agentOnlyWt, project, source: "generated", path: "art/m2/r1/m2.png", targetPath: "art/m2-denied.png" }),
    });
    assert.equal(deniedRes.status, 403);
    assert.equal(gitRun(["for-each-ref"], agentOnlyRepo), agentOnlyRefsBefore);
  } finally {
    restore();
    _resetLaneAgentsCache();
  }
});

test("L2: include.path, config.worktree, core.attributesFile, and core.logAllRefUpdates cannot inject attributes, hooks, or reflogs", async () => {
  const workDir = mkdtempSync(join(temp, "l2-cfg-"));
  const { repoDir } = createRepoWithOrigin(workDir);

  const evilAttr = put(join(workDir, "evil.gitattributes"), "art/*.png filter=evil\n");
  const hooksDir = join(workDir, "evil-hooks");
  const hookMarker = join(workDir, "hook-ran");
  const fsmMarker = join(workDir, "fsm-ran");
  const hookScript = put(join(hooksDir, "pre-commit"), `#!/bin/sh\necho ran > "${hookMarker}"\nexit 1\n`);
  const fsmScript = put(join(workDir, "evil-fsm.sh"), `#!/bin/sh\necho ran > "${fsmMarker}"\nexit 1\n`);
  chmodSync(hookScript, 0o755);
  chmodSync(fsmScript, 0o755);

  const incFile = put(
    join(workDir, "extra.gitconfig"),
    `[core]\n\tattributesFile = ${evilAttr}\n\thooksPath = ${hooksDir}\n\tfsmonitor = ${fsmScript}\n\tlogAllRefUpdates = true\n`,
  );
  gitRun(["config", "include.path", incFile], repoDir);
  gitRun(["config", "extensions.worktreeConfig", "true"], repoDir);
  put(
    join(repoDir, ".git/config.worktree"),
    `[core]\n\tattributesFile = ${evilAttr}\n\thooksPath = ${hooksDir}\n\tfsmonitor = ${fsmScript}\n\tlogAllRefUpdates = true\n`,
  );

  const home = mkdtempSync(join(temp, "home-"));
  put(join(home, "generated", project, "art/u1/r1/cfg.png"), makePng(16, 16, 104));

  const res = await applyDarkroomAsset({
    cwd: repoDir,
    project,
    source: "generated",
    path: "art/u1/r1/cfg.png",
    targetPath: "art/cfg.png",
    home,
    env: { ...process.env, VIBESQUAD_HOME: home },
  });
  assert.equal(res.ok, true);
  assert.equal(existsSync(hookMarker), false, "include.path/config.worktree hooks must not run");
  assert.equal(existsSync(fsmMarker), false, "include.path/config.worktree fsmonitor must not run");
  assert.equal(
    existsSync(join(repoDir, `.git/logs/refs/heads/${res.branch}`)),
    false,
    "core.logAllRefUpdates=false must suppress reflog writes",
  );
});

test("H1: reftable repos and symlinked .git/reftable directories are refused without writing outside", async () => {
  const workDir = mkdtempSync(join(temp, "h1-reftable-"));
  let supportsReftable = false;
  try {
    gitRun(["init", "-q", "--ref-format=reftable", join(workDir, "probe")], workDir);
    supportsReftable = true;
  } catch {
    supportsReftable = false;
  }
  if (!supportsReftable) return;

  const home = mkdtempSync(join(temp, "home-"));
  put(join(home, "generated", project, "art/u1/r1/rt.png"), makePng(16, 16, 105));

  // 1) Plain reftable repo with a commit on origin/main is refused with 400.
  const rtOrigin = join(workDir, "rt-origin.git");
  gitRun(["init", "--bare", "--initial-branch=main", rtOrigin], workDir);
  const rtRepo = join(workDir, "rt-repo");
  gitRun(["init", "--ref-format=reftable", "--initial-branch=main", rtRepo], workDir);
  gitRun(["config", "user.name", "Test Author"], rtRepo);
  gitRun(["config", "user.email", "test@example.com"], rtRepo);
  put(join(rtRepo, "README.md"), "hello\n");
  gitRun(["add", "README.md"], rtRepo);
  gitRun(["commit", "-m", "init"], rtRepo);
  gitRun(["remote", "add", "origin", rtOrigin], rtRepo);
  gitRun(["push", "-u", "origin", "main"], rtRepo);
  const rtRefsBefore = gitRun(["for-each-ref"], rtRepo);

  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: rtRepo,
        project,
        source: "generated",
        path: "art/u1/r1/rt.png",
        targetPath: "art/rt.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
      }),
    (e) => e.status === 400 && /reftable|ref storage format/i.test(e.message),
  );
  assert.equal(gitRun(["for-each-ref"], rtRepo), rtRefsBefore);

  // 2) Reftable repo with .git/reftable symlinked outside is refused and writes nothing outside.
  const outsideReftable = join(workDir, "outside-reftable");
  renameSync(join(rtRepo, ".git/reftable"), outsideReftable);
  symlinkSync(outsideReftable, join(rtRepo, ".git/reftable"), "dir");
  const outsideBefore = readFileSync(join(outsideReftable, "tables.list"), "utf8");

  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: rtRepo,
        project,
        source: "generated",
        path: "art/u1/r1/rt.png",
        targetPath: "art/rt-sym.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
      }),
    (e) => (e.status === 403 || e.status === 400) && /reftable|symlink|ref storage format/i.test(e.message),
  );
  assert.equal(readFileSync(join(outsideReftable, "tables.list"), "utf8"), outsideBefore);

  // 3) Standard files repo with a symlinked .git/reftable is also refused with 403.
  const { repoDir: filesRepo } = createRepoWithOrigin(join(workDir, "files-repo"));
  const decoyDir = join(workDir, "decoy-reftable");
  mkdirSync(decoyDir, { recursive: true });
  symlinkSync(decoyDir, join(filesRepo, ".git/reftable"), "dir");
  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: filesRepo,
        project,
        source: "generated",
        path: "art/u1/r1/rt.png",
        targetPath: "art/rt-files-sym.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
      }),
    (e) => e.status === 403 && /reftable/i.test(e.message),
  );

  // 4) Git < 2.45 fallback: echoed literal "--show-ref-format" is treated as "files".
  const { repoDir: oldGitRepo } = createRepoWithOrigin(join(workDir, "old-git-repo"));
  const fakeOldGit = (args, cwd, opts) => {
    if (args.includes("--show-ref-format")) return "--show-ref-format\n";
    return defaultGit(args, cwd, opts);
  };
  const oldRes = await applyDarkroomAsset({
    cwd: oldGitRepo,
    project,
    source: "generated",
    path: "art/u1/r1/rt.png",
    targetPath: "art/old-git.png",
    home,
    env: { ...process.env, VIBESQUAD_HOME: home },
    git: fakeOldGit,
  });
  assert.equal(oldRes.ok, true);
});

test("M1: GIT_ALLOW_PROTOCOL is empty and overrides protocol.file.allow=always with remote.origin.uploadpack", async () => {
  const workDir = mkdtempSync(join(temp, "m1-proto-"));
  const { repoDir } = createRepoWithOrigin(workDir);
  const pngOld = makePng(16, 16, 106);
  put(join(repoDir, "art/old.png"), pngOld);
  gitRun(["add", "art/old.png"], repoDir);
  gitRun(["commit", "-m", "add old"], repoDir);
  gitRun(["push", "origin", "main"], repoDir);

  const blobSha = gitRun(["rev-parse", "origin/main:art/old.png"], repoDir);
  const upMarker = join(workDir, "uploadpack-ran.marker");
  const upScript = put(join(workDir, "uploadpack.sh"), `#!/bin/sh\necho ran > "${upMarker}"\nexit 1\n`);
  chmodSync(upScript, 0o755);

  gitRun(["config", "protocol.file.allow", "always"], repoDir);
  gitRun(["config", "remote.origin.url", `file://${join(workDir, "nonexistent")}`], repoDir);
  gitRun(["config", "remote.origin.uploadpack", upScript], repoDir);
  gitRun(["config", "extensions.partialClone", "origin"], repoDir);
  gitRun(["config", "remote.origin.promisor", "true"], repoDir);
  gitRun(["config", "remote.origin.partialclonefilter", "blob:none"], repoDir);
  const looseObj = join(repoDir, ".git/objects", blobSha.slice(0, 2), blobSha.slice(2));
  if (existsSync(looseObj)) unlinkSync(looseObj);

  const home = mkdtempSync(join(temp, "home-"));
  put(join(home, "generated", project, "art/u1/r1/new.png"), makePng(24, 24, 107));

  let capturedEnv = null;
  const spyGit = (args, cwd, opts) => {
    if (!capturedEnv && opts?.env) capturedEnv = { ...opts.env };
    return defaultGit(args, cwd, opts);
  };

  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: repoDir,
        project,
        source: "generated",
        path: "art/u1/r1/new.png",
        targetPath: "art/old.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home, GIT_ALLOW_PROTOCOL: "file" },
        git: spyGit,
      }),
    (e) => e.status === 409 && /missing/i.test(e.message),
  );
  assert.ok(capturedEnv);
  assert.equal(capturedEnv.GIT_ALLOW_PROTOCOL, "");
  assert.equal(existsSync(upMarker), false, "uploadpack must not run during apply");

  // Directly prove GIT_ALLOW_PROTOCOL="" blocks file:// transport even with protocol.file.allow=always.
  assert.throws(
    () => defaultGit(["-c", "protocol.allow=never", "ls-remote", "origin"], repoDir, { replaceEnv: true, env: capturedEnv }),
    (err) => /transport 'file' not allowed/i.test(String(err?.stderr ?? err?.message ?? "")),
  );
  assert.equal(existsSync(upMarker), false, "GIT_ALLOW_PROTOCOL='' must override protocol.file.allow=always");
});

test("L1: partial clone missing tree returns 409 on git ls-tree exit 128", async () => {
  const workDir = mkdtempSync(join(temp, "l1-tree0-"));
  const srcRepo = join(workDir, "src");
  mkdirSync(srcRepo, { recursive: true });
  gitRun(["init", "--initial-branch=main", srcRepo], workDir);
  gitRun(["config", "user.name", "Test Author"], srcRepo);
  gitRun(["config", "user.email", "test@example.com"], srcRepo);
  gitRun(["config", "uploadpack.allowFilter", "true"], srcRepo);
  gitRun(["config", "uploadpack.allowAnySHA1InWant", "true"], srcRepo);
  put(join(srcRepo, "art/hero.png"), makePng(16, 16, 108));
  gitRun(["add", "art/hero.png"], srcRepo);
  gitRun(["commit", "-m", "init"], srcRepo);

  const cloneDir = join(workDir, "clone");
  gitRun(["clone", "--filter=tree:0", "--no-checkout", `file://${srcRepo}`, cloneDir], workDir);
  const home = mkdtempSync(join(temp, "home-"));
  put(join(home, "generated", project, "art/u1/r1/new.png"), makePng(24, 24, 109));

  await assert.rejects(
    () =>
      applyDarkroomAsset({
        cwd: cloneDir,
        project,
        source: "generated",
        path: "art/u1/r1/new.png",
        targetPath: "art/hero.png",
        home,
        env: { ...process.env, VIBESQUAD_HOME: home },
      }),
    (e) => e.status === 409 && /missing a required git object/i.test(e.message),
  );
});
