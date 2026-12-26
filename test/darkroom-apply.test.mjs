import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  applyDarkroomAsset, handleDarkroomApply, matchesPictureBytes, parseImageDimensions,
} from "../server/darkroom-apply.mjs";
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

test("middleware enforces owner proof, origin check, and POST method on /darkroom/apply", async (t) => {
  const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
  const { ownerHeaders } = await import("./helpers/local-owner.mjs");
  const workDir = mkdtempSync(join(temp, "mw-"));
  const { repoDir } = createRepoWithOrigin(workDir);
  const get = await serve(t, createVibesquadMiddleware(repoDir));
  const headers = ownerHeaders({ "content-type": "application/json" });
  const body = JSON.stringify({ cwd: repoDir, project, source: "generated", path: "art/u1/r1/a.png", targetPath: "art/a.png" });

  // Anonymous request -> 403
  assert.equal((await get("apply", { method: "POST", body })).status, 403);
  // Cross-site cookie write -> 403
  const crossSite = await get("apply", {
    method: "POST",
    headers: {
      cookie: "vs_device=fake-cookie-token",
      origin: "https://evil.example",
      "content-type": "application/json",
    },
    body,
  });
  assert.equal(crossSite.status, 403);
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

  // Commit is based on origin/main and contains exact image bytes + upstream file.
  assert.equal(gitRun(["rev-parse", `${body.commit}^1`], repoDir), originMainSha);
  const committedBytes = execFileSync("git", ["show", `${body.commit}:art/sprites/hero.png`], { cwd: repoDir });
  assert.deepEqual(committedBytes, png);
  assert.equal(gitRun(["show", `${body.commit}:from-origin.txt`], repoDir), "upstream");
  // No .import invented for new picture.
  assert.throws(() => gitRun(["cat-file", "-e", `${body.commit}:art/sprites/hero.png.import`], repoDir));

  // Main checkout is completely untouched.
  assert.equal(gitRun(["branch", "--show-current"], repoDir), branchBefore);
  assert.equal(gitRun(["rev-parse", "HEAD"], repoDir), headBefore);
  assert.equal(gitRun(["status", "--porcelain=v1"], repoDir), statusBefore);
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

  // Failure during commit cleans up BOTH the worktree AND the branch it created.
  const png2 = makePng(24, 24, 12);
  put(join(home, "generated", project, "art/u1/r1/h2.png"), png2);
  const branchesBefore = gitRun(["for-each-ref", "--format=%(refname:short)", "refs/heads"], repoDir);
  const failingGit = (args, cwd, opts) => {
    if (args.includes("commit")) {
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
