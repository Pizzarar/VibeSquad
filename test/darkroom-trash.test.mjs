import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  renameSync, rmSync, symlinkSync, truncateSync, unlinkSync, utimesSync, write as fsWrite,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { resetDarkroomCache, setCommitRenameForTest } from "../server/darkroom-assets.mjs";
import {
  cleanupCreatedDirs, emptyTrash, handleDarkroomTrash, listTrashEntries, moveToTrash,
  restoreFromTrash, setTrashFsOpsForTest,
} from "../server/darkroom-trash.mjs";
import { LOCK_LOST, LOCK_TIMEOUT } from "../server/file-lock.mjs";

const writeAsyncReal = promisify(fsWrite);
const makeFsErr = (code, msg = code) => Object.assign(new Error(msg), { code });

const tmpRoot = process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp");
mkdirSync(tmpRoot, { recursive: true });
const temp = mkdtempSync(join(tmpRoot, "darkroom-trash-"));
process.env.VIBESQUAD_HOME = temp;
test.after(() => rmSync(temp, { recursive: true, force: true }));

const prefix = "/__vibesquad/darkroom/";
const project = "Sample-App";
const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

function put(file, data = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])) {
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

async function middlewareFixture(t) {
  const { createVibesquadMiddleware, isGatedRead } = await import("../server/vibesquad-api.mjs");
  const { ownerHeaders } = await import("./helpers/local-owner.mjs");
  const cwd = mkdtempSync(join(temp, "proj-"));
  const projName = cwd.split(/[/\\]/).at(-1);
  const generated = join(temp, "generated", projName);
  const scratch = join(temp, "scratch", projName);
  const repoScratch = join(cwd, "scratch");
  mkdirSync(join(cwd, ".git"), { recursive: true });
  const reqFn = await serve(t, createVibesquadMiddleware(cwd));
  const jsonHeaders = ownerHeaders({ "content-type": "application/json" });
  const headers = ownerHeaders();
  const post = (route, body, owner = true) => reqFn(route, {
    method: "POST",
    headers: owner ? jsonHeaders : { "content-type": "application/json" },
    body: JSON.stringify({ cwd, project: projName, ...body }),
  });
  const get = (route, extra = {}, owner = true) => reqFn(
    route + "?" + new URLSearchParams({ cwd, project: projName, ...extra }),
    { headers: owner ? headers : {} },
  );
  return { cwd, project: projName, generated, scratch, repoScratch, post, get, reqFn, isGatedRead, headers };
}

test("all trash endpoints are owner-only (non-owner gets 403) and reject bad methods", async (t) => {
  const { post, get, reqFn, isGatedRead, headers } = await middlewareFixture(t);

  assert.equal(isGatedRead("/__vibesquad/darkroom/trash", "/__vibesquad/darkroom/trash"), true);

  // Non-owner calls through middleware all return 403.
  assert.equal((await get("trash", {}, false)).status, 403);
  assert.equal((await post("trash", { source: "project", path: "a.png" }, false)).status, 403);
  assert.equal((await post("restore", { source: "project", id: "abc" }, false)).status, 403);
  assert.equal((await post("empty-trash", {}, false)).status, 403);

  // Wrong methods return 405 for owner.
  assert.equal((await reqFn("restore", { method: "GET", headers })).status, 405);
  assert.equal((await reqFn("empty-trash", { method: "GET", headers })).status, 405);
  assert.equal((await reqFn("trash", { method: "DELETE", headers })).status, 405);

  // Direct handler invocation with owner=false also enforces 403 on all 4 routes.
  for (const [method, url] of [
    ["GET", "/__vibesquad/darkroom/trash?project=a&cwd=/x"],
    ["POST", "/__vibesquad/darkroom/trash"],
    ["POST", "/__vibesquad/darkroom/restore"],
    ["POST", "/__vibesquad/darkroom/empty-trash"],
  ]) {
    let status = 0;
    let payload = null;
    await handleDarkroomTrash(
      { method, url },
      {},
      ["/x"],
      (_res, s, body) => { status = s; payload = body; },
      async () => ({}),
      false,
    );
    assert.equal(status, 403, `${method} ${url}`);
    assert.equal(payload?.ok, false);
  }
});

test("trash -> list (newest-first) -> restore round-trip preserves exact bytes and sha256 across project, generated, and scratch", async (t) => {
  const { cwd, generated, scratch, repoScratch, post, get } = await middlewareFixture(t);

  const projectBytes = Buffer.from("PROJECT-IMAGE-BYTES-AAA");
  const genBytes = Buffer.from("GENERATED-TAKE-BYTES-BBBB");
  const scratchBytes = Buffer.from("SCRATCH-DRAFT-BYTES-CCCCC");
  const repoScratchBytes = Buffer.from("REPO-SCRATCH-BYTES-DDDDDD");

  const projectFile = put(join(cwd, "art/hero.png"), projectBytes);
  const genFile = put(join(generated, "art/unit1/take_v1.png"), genBytes);
  const scratchFile = put(join(scratch, "drafts/sketch.png"), scratchBytes);
  const repoScratchFile = put(join(repoScratch, "shots/cap.png"), repoScratchBytes);

  const r1 = await post("trash", { source: "project", path: "art/hero.png" });
  assert.equal(r1.status, 200);
  const m1 = (await r1.json()).item;
  await new Promise((r) => setTimeout(r, 10));

  const r2 = await post("trash", { source: "generated", path: "art/unit1/take_v1.png" });
  assert.equal(r2.status, 200);
  const m2 = (await r2.json()).item;
  await new Promise((r) => setTimeout(r, 10));

  const r3 = await post("trash", { source: "scratch", path: "drafts/sketch.png" });
  assert.equal(r3.status, 200);
  const m3 = (await r3.json()).item;
  await new Promise((r) => setTimeout(r, 10));

  const r4 = await post("trash", { source: "repo-scratch", path: "shots/cap.png" });
  assert.equal(r4.status, 200);
  const m4 = (await r4.json()).item;

  // Originals are gone; .trash/<id>/meta.json exists with exact metadata.
  assert.equal(existsSync(projectFile), false);
  assert.equal(existsSync(genFile), false);
  assert.equal(existsSync(scratchFile), false);
  assert.equal(existsSync(repoScratchFile), false);

  const diskMeta = JSON.parse(readFileSync(join(cwd, ".trash", m1.id, "meta.json"), "utf8"));
  assert.deepEqual(diskMeta, {
    id: m1.id,
    originalRelPath: "art/hero.png",
    source: "project",
    sha256: sha256(projectBytes),
    bytes: projectBytes.length,
    deletedAt: m1.deletedAt,
  });
  assert.equal(m2.sha256, sha256(genBytes));
  assert.equal(m3.sha256, sha256(scratchBytes));
  assert.equal(m4.sha256, sha256(repoScratchBytes));

  // List returns newest-first across all sources.
  const listRes = await get("trash");
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(listBody.ok, true);
  assert.equal(listBody.count, 4);
  assert.equal(listBody.totalBytes, projectBytes.length + genBytes.length + scratchBytes.length + repoScratchBytes.length);
  assert.deepEqual(listBody.items.map((x) => x.id), [m4.id, m3.id, m2.id, m1.id]);

  // Filtered list by source.
  const genList = await (await get("trash", { source: "generated" })).json();
  assert.deepEqual(genList.items.map((x) => x.id), [m2.id]);

  // Trashed files remain excluded from darkroom media scans.
  resetDarkroomCache();
  const scan = await (await get("generated", { includeNoise: "1" })).json();
  assert.deepEqual(scan.items, []);

  // Restore all four and verify exact bytes + sha256.
  for (const [meta, filePath, expectedBytes] of [
    [m1, projectFile, projectBytes],
    [m2, genFile, genBytes],
    [m3, scratchFile, scratchBytes],
    [m4, repoScratchFile, repoScratchBytes],
  ]) {
    const res = await post("restore", { source: meta.source, id: meta.id });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.originalRelPath, meta.originalRelPath);
    assert.equal(body.sha256, sha256(expectedBytes));
    assert.deepEqual(readFileSync(filePath), expectedBytes);
  }

  // Trash is now empty.
  const afterList = await (await get("trash")).json();
  assert.equal(afterList.count, 0);
  assert.equal(afterList.totalBytes, 0);
});

test("restore refuses collision without overwriting existing file or symlink", async (t) => {
  const { cwd, post, get } = await middlewareFixture(t);
  const original = Buffer.from("ORIGINAL-BYTES-111");
  const replacement = Buffer.from("REPLACEMENT-DO-NOT-CLOBBER");
  const filePath = put(join(cwd, "art/icon.png"), original);

  const trashBody = await (await post("trash", { source: "project", path: "art/icon.png" })).json();
  const id = trashBody.item.id;

  // Collision with regular file -> 409, replacement untouched, trash entry preserved.
  put(filePath, replacement);
  const collide = await post("restore", { source: "project", id });
  assert.equal(collide.status, 409);
  assert.deepEqual(readFileSync(filePath), replacement);
  assert.equal((await (await get("trash")).json()).count, 1);

  // Collision with dangling symlink -> 403, symlink untouched, trash entry preserved.
  rmSync(filePath);
  symlinkSync(join(cwd, "nonexistent-target.png"), filePath);
  const symCollide = await post("restore", { source: "project", id });
  assert.equal(symCollide.status, 403);
  assert.equal((await (await get("trash")).json()).count, 1);

  // Removing the collider allows restore to succeed with exact original bytes.
  rmSync(filePath);
  const ok = await post("restore", { source: "project", id });
  assert.equal(ok.status, 200);
  assert.deepEqual(readFileSync(filePath), original);
});

test("refuses path traversal, .git paths, nested git repos, and symlinks everywhere", async (t) => {
  const { cwd, scratch, post } = await middlewareFixture(t);
  const outside = put(join(temp, "outside-secret.png"), Buffer.from("SECRET"));
  put(join(cwd, ".git/hook.png"), Buffer.from("GIT"));
  put(join(cwd, "nested-repo/.git"), "gitdir: ../.git/modules/nested");
  put(join(cwd, "nested-repo/art.png"), Buffer.from("NESTED"));
  symlinkSync(outside, join(cwd, "sym.png"));
  symlinkSync(dirname(outside), join(cwd, "sym-dir"), "dir");
  put(join(scratch, "git-root/.git"), "gitdir: elsewhere");
  put(join(scratch, "clone/.git/HEAD"), "ref: refs/heads/main");
  put(join(scratch, "clone/img.png"), Buffer.from("CLONE"));

  for (const badPath of [
    "../outside-secret.png",
    "art/../outside-secret.png",
    "/etc/passwd.png",
    "art\\icon.png",
    "art/x\0.png",
    ".git/hook.png",
    "nested-repo/art.png",
    "sym.png",
    "sym-dir/outside-secret.png",
    ".trash/fake/a.png",
    ".registry/a.png",
    "node_modules/a.png",
    "not-media.txt",
    "manifest.json",
  ]) {
    const res = await post("trash", { source: "project", path: badPath });
    assert.ok([400, 403].includes(res.status), `expected refusal for ${JSON.stringify(badPath)}, got ${res.status}`);
  }

  // Nested git repository under scratch is also refused.
  assert.equal((await post("trash", { source: "scratch", path: "clone/img.png" })).status, 403);

  // Symlinked .trash directory is refused on trash and empty-trash.
  const trashLinkTarget = mkdtempSync(join(temp, "fake-trash-"));
  const victim = put(join(trashLinkTarget, "victim.png"), Buffer.from("KEEP"));
  symlinkSync(trashLinkTarget, join(cwd, ".trash"), "dir");
  put(join(cwd, "ok.png"), Buffer.from("OK"));
  assert.equal((await post("trash", { source: "project", path: "ok.png" })).status, 403);
  assert.equal((await post("empty-trash", { source: "project" })).status, 403);
  assert.deepEqual(readFileSync(victim), Buffer.from("KEEP"));
  assert.deepEqual(readFileSync(outside), Buffer.from("SECRET"));
  assert.equal(existsSync(join(cwd, "ok.png")), true);
  rmSync(join(cwd, ".trash"));

  // Redirected source root is refused.
  renameSync(scratch, scratch + "-orig");
  symlinkSync(cwd, scratch, "dir");
  assert.equal((await post("trash", { source: "scratch", path: "ok.png" })).status, 403);
  rmSync(scratch);
  renameSync(scratch + "-orig", scratch);

  // Invalid trash IDs refused on restore and empty-trash.
  for (const badId of ["../etc", "a/b", "a\\b", ".hidden", "..", "x.y", ""]) {
    assert.ok([400, 403].includes((await post("restore", { source: "project", id: badId })).status), badId);
    assert.ok([400, 403].includes((await post("empty-trash", { source: "project", ids: [badId] })).status), badId);
  }
});

test("empty-trash unlinks only verified .trash entries, refuses symlinks inside .trash, and reclaims exact bytes", async (t) => {
  const { cwd, scratch, post, get } = await middlewareFixture(t);
  const b1 = Buffer.alloc(1024, 0x11);
  const b2 = Buffer.alloc(2048, 0x22);
  const bKeep = Buffer.from("LIVE-FILE-MUST-SURVIVE");

  const live = put(join(cwd, "art/keep.png"), bKeep);
  put(join(cwd, "art/a.png"), b1);
  put(join(scratch, "b.png"), b2);

  const m1 = (await (await post("trash", { source: "project", path: "art/a.png" })).json()).item;
  const m2 = (await (await post("trash", { source: "scratch", path: "b.png" })).json()).item;

  // Inject a symlink inside .trash pointing outside; empty-trash must refuse and touch nothing.
  const outsideFile = put(join(temp, "outside-keep.png"), Buffer.from("OUTSIDE-KEEP"));
  const symlinkEntry = join(cwd, ".trash", "evil-link");
  symlinkSync(outsideFile, symlinkEntry);

  const blocked = await post("empty-trash", {});
  assert.equal(blocked.status, 403);
  assert.deepEqual(readFileSync(outsideFile), Buffer.from("OUTSIDE-KEEP"));
  assert.deepEqual(readFileSync(live), bKeep);
  assert.equal(existsSync(join(cwd, ".trash", m1.id)), true);
  assert.equal(existsSync(join(scratch, ".trash", m2.id)), true);

  // Remove the injected symlink entry directory entry, then empty-trash succeeds and reclaims exact bytes.
  rmSync(symlinkEntry);

  // Inject a symlink as a payload inside a valid entry directory: refused without deleting outside target.
  const payloadFile = join(cwd, ".trash", m1.id, "a.png");
  const savedPayload = readFileSync(payloadFile);
  rmSync(payloadFile);
  symlinkSync(outsideFile, payloadFile);
  const blockedPayload = await post("empty-trash", { source: "project", ids: [m1.id] });
  assert.equal(blockedPayload.status, 403);
  assert.deepEqual(readFileSync(outsideFile), Buffer.from("OUTSIDE-KEEP"));
  rmSync(payloadFile);
  writeFileSync(payloadFile, savedPayload);

  // Also test selective empty of one entry.
  const selective = await post("empty-trash", { source: "project", ids: [m1.id] });
  assert.equal(selective.status, 200);
  assert.deepEqual(await selective.json(), { ok: true, reclaimedCount: 1, reclaimedBytes: b1.length });
  assert.equal(existsSync(join(cwd, ".trash", m1.id)), false);
  assert.equal(existsSync(join(scratch, ".trash", m2.id)), true);

  // Empty remaining trash.
  const emptied = await post("empty-trash", {});
  assert.equal(emptied.status, 200);
  assert.deepEqual(await emptied.json(), { ok: true, reclaimedCount: 1, reclaimedBytes: b2.length });
  assert.equal((await (await get("trash")).json()).count, 0);
  assert.deepEqual(readFileSync(live), bKeep);
  assert.deepEqual(readFileSync(outsideFile), Buffer.from("OUTSIDE-KEEP"));
});

test("prune routes removed generated and scratch files into .trash and restore clears pruned flag", async (t) => {
  const { generated, scratch, post, get } = await middlewareFixture(t);
  const genBytes = Buffer.from("GEN-PRUNE-BYTES");
  const scratchBytes = Buffer.from("SCRATCH-PRUNE-BYTES");
  const genFile = put(join(generated, "lane/unit/r1/shot.png"), genBytes);
  const scratchFile = put(join(scratch, "tmp/draft.png"), scratchBytes);
  const manifestPath = put(
    join(generated, "lane/unit/manifest.json"),
    JSON.stringify({ lane: "lane", unit: "unit", entries: [{ file: "r1/shot.png", takeLabel: "First" }] }),
  );

  const pruneRes = await post("prune", {
    items: [
      { source: "generated", path: "lane/unit/r1/shot.png" },
      { source: "scratch", path: "tmp/draft.png" },
    ],
  });
  assert.equal(pruneRes.status, 200);
  assert.deepEqual(await pruneRes.json(), {
    ok: true,
    prunedCount: 2,
    trashedBytes: genBytes.length + scratchBytes.length,
  });
  assert.equal(existsSync(genFile), false);
  assert.equal(existsSync(scratchFile), false);

  // Both pruned files are safely in .trash with matching sha256.
  const trashed = await (await get("trash")).json();
  assert.equal(trashed.count, 2);
  const genEntry = trashed.items.find((x) => x.source === "generated");
  const scratchEntry = trashed.items.find((x) => x.source === "scratch");
  assert.ok(genEntry && scratchEntry);
  assert.equal(genEntry.sha256, sha256(genBytes));
  assert.equal(scratchEntry.sha256, sha256(scratchBytes));
  assert.equal(JSON.parse(readFileSync(manifestPath, "utf8")).entries[0].pruned, true);

  // Restoring the pruned generated take puts the bytes back and clears entry.pruned.
  const restoreRes = await post("restore", { source: "generated", id: genEntry.id });
  assert.equal(restoreRes.status, 200);
  assert.deepEqual(readFileSync(genFile), genBytes);
  assert.equal(JSON.parse(readFileSync(manifestPath, "utf8")).entries[0].pruned, undefined);

  // Index now sees the restored take as live again.
  resetDarkroomCache();
  const scan = await (await get("generated")).json();
  const liveItem = scan.items.find((i) => i.path === "lane/unit/r1/shot.png");
  assert.ok(liveItem);
  assert.equal(liveItem.size, genBytes.length);
  assert.equal(liveItem.pruned, undefined);
});

test("restore refuses tampered payload (sha256 mismatch) and direct helper API works", async () => {
  const cwd = mkdtempSync(join(temp, "direct-"));
  const home = mkdtempSync(join(temp, "direct-home-"));
  const data = Buffer.from("DIRECT-API-BYTES");
  put(join(cwd, "img.png"), data);

  const meta = await moveToTrash({ home, cwd, project, source: "project", path: "img.png" });
  assert.equal(listTrashEntries({ home, cwd, project }).count, 1);

  // Corrupt the payload inside .trash.
  const payloadPath = join(cwd, ".trash", meta.id, "img.png");
  writeFileSync(payloadPath, Buffer.from("TAMPERED-PAYLOAD"));
  await assert.rejects(
    () => restoreFromTrash({ home, cwd, project, source: "project", id: meta.id }),
    /integrity check/i,
  );
  assert.equal(existsSync(join(cwd, "img.png")), false);

  // Empty trash still clears the corrupt entry? Only payload bytes match metadata; restore stays refused.
  assert.equal(readdirSync(join(cwd, ".trash")).filter((n) => n !== ".gitignore").length, 1);
  const res = await emptyTrash({ home, cwd, project });
  assert.equal(res.reclaimedCount, 1);
  assert.equal(listTrashEntries({ home, cwd, project }).count, 0);
});

test("F1: async streaming hash keeps event loop timers firing on large sparse files", async () => {
  const cwd = mkdtempSync(join(temp, "large-"));
  const home = mkdtempSync(join(temp, "large-home-"));
  const largePath = join(cwd, "video.mp4");
  const size = 128 * 1024 * 1024;
  writeFileSync(largePath, Buffer.alloc(0));
  truncateSync(largePath, size);

  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 1);
  let meta;
  try {
    meta = await moveToTrash({ home, cwd, project, source: "project", path: "video.mp4" });
  } finally {
    clearInterval(timer);
  }
  assert.equal(meta.bytes, size);
  assert.ok(ticks > 0, `expected event loop timer ticks during trash hash, got ${ticks}`);
  assert.equal(existsSync(largePath), false);

  ticks = 0;
  const restoreTimer = setInterval(() => { ticks += 1; }, 1);
  let restored;
  try {
    restored = await restoreFromTrash({ home, cwd, project, source: "project", id: meta.id });
  } finally {
    clearInterval(restoreTimer);
  }
  assert.equal(restored.bytes, size);
  assert.ok(ticks > 0, `expected event loop timer ticks during restore hash, got ${ticks}`);
  assert.equal(existsSync(largePath), true);
});

test("F1: concurrent trash of the same file serializes cleanly under the lock", async () => {
  const cwd = mkdtempSync(join(temp, "race-"));
  const home = mkdtempSync(join(temp, "race-home-"));
  const filePath = join(cwd, "big.mp4");
  writeFileSync(filePath, Buffer.alloc(0));
  truncateSync(filePath, 32 * 1024 * 1024);

  const results = await Promise.allSettled([
    moveToTrash({ home, cwd, project, source: "project", path: "big.mp4" }),
    moveToTrash({ home, cwd, project, source: "project", path: "big.mp4" }),
  ]);
  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason?.status, 404);
  assert.equal(listTrashEntries({ home, cwd, project }).count, 1);
});

test("F2: list and empty-trash report missing meta, stray meta tmp, and unexpected files while processing valid entries", async (t) => {
  const { cwd, post, get } = await middlewareFixture(t);
  const validBytes = Buffer.from("VALID-IMAGE-BYTES");
  const otherBytes = Buffer.from("OTHER-IMAGE-BYTES");
  put(join(cwd, "valid.png"), validBytes);
  put(join(cwd, "other.png"), otherBytes);

  const mValid = (await (await post("trash", { source: "project", path: "valid.png" })).json()).item;
  const mOther = (await (await post("trash", { source: "project", path: "other.png" })).json()).item;

  // No stray .tmp files left after moveToTrash completes.
  const validEntryFiles = readdirSync(join(cwd, ".trash", mValid.id)).sort();
  assert.deepEqual(validEntryFiles, ["meta.json", "valid.png"]);

  // Case 1: entry directory with missing meta.json.
  const missingMetaDir = join(cwd, ".trash", "missing-meta-entry");
  const missingMetaPayload = put(join(missingMetaDir, "orphan.png"), Buffer.from("ORPHAN"));

  // Case 2: stray meta.json.<uuid>.tmp both directly in .trash/ and inside an entry directory.
  const strayTopTmp = put(
    join(cwd, ".trash", "meta.json.11111111-2222-3333-4444-555555555555.tmp"),
    JSON.stringify({ id: "stray" }),
  );
  const strayEntryTmp = put(
    join(cwd, ".trash", mOther.id, "meta.json.aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.tmp"),
    JSON.stringify({ id: mOther.id }),
  );

  // Case 3: unexpected regular file directly in .trash/ and inside an entry directory.
  const unexpectedTop = put(join(cwd, ".trash", "unexpected.txt"), "STRAY");
  const unexpectedDir = join(cwd, ".trash", "unexpected-entry");
  put(join(unexpectedDir, "extra.bin"), "EXTRA");

  // List still returns the one valid entry and reports every unreadable entry.
  const listed = await (await get("trash")).json();
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.items.map((x) => x.id), [mValid.id]);
  assert.ok(Array.isArray(listed.unreadable) && listed.unreadable.length === 5);
  const listedReasons = new Map(listed.unreadable.map((u) => [u.id, u.reason]));
  assert.equal(listedReasons.get("missing-meta-entry"), "missing metadata");
  assert.equal(listedReasons.get("meta.json.11111111-2222-3333-4444-555555555555.tmp"), "unexpected file");
  assert.equal(listedReasons.get(mOther.id), "unexpected file in entry");
  assert.equal(listedReasons.get("unexpected.txt"), "unexpected file");
  assert.equal(listedReasons.get("unexpected-entry"), "missing metadata");

  // Empty-trash deletes ONLY the valid entry, reports all unreadable entries, and leaves unverified files untouched.
  const emptied = await (await post("empty-trash", { source: "project" })).json();
  assert.equal(emptied.ok, true);
  assert.equal(emptied.reclaimedCount, 1);
  assert.equal(emptied.reclaimedBytes, validBytes.length);
  assert.ok(Array.isArray(emptied.unreadable) && emptied.unreadable.length === 5);
  assert.equal(existsSync(join(cwd, ".trash", mValid.id)), false);
  assert.equal(existsSync(missingMetaPayload), true);
  assert.equal(existsSync(strayTopTmp), true);
  assert.equal(existsSync(strayEntryTmp), true);
  assert.equal(existsSync(unexpectedTop), true);
  assert.equal(existsSync(unexpectedDir), true);
});

test("F3: project .trash creates .gitignore ignoring itself so git add -A does not stage it", async (t) => {
  const { cwd, post, get } = await middlewareFixture(t);
  execFileSync("git", ["init"], { cwd, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd, stdio: "ignore" });

  put(join(cwd, "art/hero.png"), Buffer.from("PROJECT-GIT-TEST"));
  const res = await post("trash", { source: "project", path: "art/hero.png" });
  assert.equal(res.status, 200);

  const ignorePath = join(cwd, ".trash", ".gitignore");
  assert.equal(existsSync(ignorePath), true);
  assert.equal(readFileSync(ignorePath, "utf8"), "*\n");

  const status = execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8" });
  assert.equal(status.includes(".trash"), false, `expected .trash ignored by git status, got: ${status}`);

  execFileSync("git", ["add", "-A"], { cwd, stdio: "ignore" });
  const staged = execFileSync("git", ["diff", "--cached", "--name-only"], { cwd, encoding: "utf8" });
  assert.equal(staged.includes(".trash"), false, `expected .trash excluded by git add -A, got: ${staged}`);

  // Listing and empty-trash accept .gitignore cleanly (not unreadable, not deleted).
  const listed = await (await get("trash", { source: "project" })).json();
  assert.equal(listed.count, 1);
  assert.equal(listed.unreadable, undefined);

  const emptied = await (await post("empty-trash", { source: "project" })).json();
  assert.equal(emptied.reclaimedCount, 1);
  assert.equal(emptied.unreadable, undefined);
  assert.equal(existsSync(ignorePath), true);
});

test("F4: trashing generated files via trash route (single and batch) sets manifest pruned flag and restore clears it", async (t) => {
  const { generated, scratch, post, get } = await middlewareFixture(t);
  const b1 = Buffer.from("GEN-TRASH-SINGLE");
  const b2 = Buffer.from("GEN-TRASH-BATCH");
  const b3 = Buffer.from("SCRATCH-TRASH-BATCH");
  put(join(generated, "lane/unit/r1/one.png"), b1);
  put(join(generated, "lane/unit/r2/two.png"), b2);
  put(join(scratch, "tmp/three.png"), b3);
  const manifestPath = put(
    join(generated, "lane/unit/manifest.json"),
    JSON.stringify({
      lane: "lane",
      unit: "unit",
      entries: [
        { file: "r1/one.png", takeLabel: "One" },
        { file: "r2/two.png", takeLabel: "Two" },
      ],
    }),
  );

  // Single trash sets pruned flag for r1/one.png.
  const singleRes = await post("trash", { source: "generated", path: "lane/unit/r1/one.png" });
  assert.equal(singleRes.status, 200);
  const singleId = (await singleRes.json()).item.id;
  let manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.entries.find((e) => e.file === "r1/one.png").pruned, true);
  assert.equal(manifest.entries.find((e) => e.file === "r2/two.png").pruned, undefined);

  // Restore clears pruned flag for r1/one.png.
  const restoreSingle = await post("restore", { source: "generated", id: singleId });
  assert.equal(restoreSingle.status, 200);
  manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.entries.find((e) => e.file === "r1/one.png").pruned, undefined);

  // Batch trash sets pruned flag for r2/two.png too.
  const batchRes = await post("trash", {
    items: [
      { source: "generated", path: "lane/unit/r2/two.png" },
      { source: "scratch", path: "tmp/three.png" },
    ],
  });
  assert.equal(batchRes.status, 200);
  const batchBody = await batchRes.json();
  assert.equal(batchBody.count, 2);
  const genItem = batchBody.items.find((x) => x.source === "generated");
  manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.entries.find((e) => e.file === "r2/two.png").pruned, true);

  // Index reports r2/two.png as pruned.
  resetDarkroomCache();
  const scan = await (await get("generated")).json();
  const prunedItem = scan.items.find((i) => i.path === "lane/unit/r2/two.png");
  assert.ok(prunedItem);
  assert.equal(prunedItem.pruned, true);

  // Restore clears pruned flag for r2/two.png.
  const restoreBatch = await post("restore", { source: "generated", id: genItem.id });
  assert.equal(restoreBatch.status, 200);
  manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.equal(manifest.entries.find((e) => e.file === "r2/two.png").pruned, undefined);
});

test("F4: cleanupCreatedDirs removes only empty parent folders created under root", () => {
  const root = mkdtempSync(join(temp, "cleanup-"));
  const existing = join(root, "existing");
  const created1 = join(existing, "new1");
  const created2 = join(created1, "new2");
  mkdirSync(created2, { recursive: true });

  // Empty created dirs are removed; pre-existing dir stays intact.
  cleanupCreatedDirs(root, [created1, created2]);
  assert.equal(existsSync(created2), false);
  assert.equal(existsSync(created1), false);
  assert.equal(existsSync(existing), true);

  // Non-empty created dir (and its parent) are preserved.
  mkdirSync(created2, { recursive: true });
  put(join(created2, "keep.png"), Buffer.from("KEEP"));
  cleanupCreatedDirs(root, [created1, created2]);
  assert.equal(existsSync(created2), true);
  assert.equal(existsSync(created1), true);
  assert.equal(existsSync(join(created2, "keep.png")), true);

  // Symlink or outside directory is never removed.
  const outside = mkdtempSync(join(temp, "cleanup-out-"));
  const linkDir = join(root, "link-dir");
  symlinkSync(outside, linkDir, "dir");
  cleanupCreatedDirs(root, [outside, linkDir]);
  assert.equal(existsSync(outside), true);
  assert.equal(existsSync(linkDir), true);
});

test("M1: cross-device move and restore use temp + fsync + sha256 + linkSync (never overwriting rename)", async (t) => {
  const { cwd, post } = await middlewareFixture(t);
  t.after(() => setTrashFsOpsForTest(null));

  const bytes = Buffer.from("CROSS-DEVICE-PAYLOAD-DATA-123456");
  const filePath = put(join(cwd, "art/cross.png"), bytes);
  const renameCalls = [];
  const linkCalls = [];

  setTrashFsOpsForTest({
    renameSync(from, to) {
      renameCalls.push([from, to]);
      // Allow metadata/gitignore atomic renames; force EXDEV on media payload moves.
      if (from === filePath) throw makeFsErr("EXDEV");
      return renameSync(from, to);
    },
    linkSync(from, to) {
      linkCalls.push([from, to]);
      // Force EXDEV for direct src->dest hard link; allow temp->dest hard link inside target dir.
      if (!from.includes(".vs-copy-")) throw makeFsErr("EXDEV");
      return linkSync(from, to);
    },
  });

  const trashRes = await post("trash", { source: "project", path: "art/cross.png" });
  assert.equal(trashRes.status, 200);
  const meta = (await trashRes.json()).item;
  assert.equal(existsSync(filePath), false);
  const entryDir = join(cwd, ".trash", meta.id);
  assert.deepEqual(readdirSync(entryDir).sort(), ["cross.png", "meta.json"]);
  assert.deepEqual(readFileSync(join(entryDir, "cross.png")), bytes);
  assert.ok(linkCalls.some(([from, to]) => from.includes(".vs-copy-") && to === join(entryDir, "cross.png")));

  // Cross-device restore must never call renameSync for the payload.
  renameCalls.length = 0;
  linkCalls.length = 0;
  const restoreRes = await post("restore", { source: "project", id: meta.id });
  assert.equal(restoreRes.status, 200);
  assert.deepEqual(readFileSync(filePath), bytes);
  assert.equal(existsSync(entryDir), false);
  assert.equal(renameCalls.length, 0, "restore must not use renameSync");
  assert.ok(linkCalls.some(([from, to]) => from.includes(".vs-copy-") && to === filePath));
  assert.deepEqual(readdirSync(join(cwd, "art")), ["cross.png"]);
});

test("M1: cross-device restore handles crash mid-copy, existing target, hash mismatch, and unsupported hard links safely", async (t) => {
  const { cwd, post, get } = await middlewareFixture(t);
  t.after(() => setTrashFsOpsForTest(null));

  const bytes = Buffer.from("PROTECTED-TRASH-COPY-DATA-ABCDEF");
  const filePath = put(join(cwd, "art/safe.png"), bytes);
  const meta = (await (await post("trash", { source: "project", path: "art/safe.png" })).json()).item;
  const entryDir = join(cwd, ".trash", meta.id);
  const payloadPath = join(entryDir, "safe.png");

  // 1. Crash mid-copy: final target never created, temp cleaned up, trash copy intact.
  setTrashFsOpsForTest({
    linkSync(from, to) {
      if (!from.includes(".vs-copy-")) throw makeFsErr("EXDEV");
      return linkSync(from, to);
    },
    async writeAsync() {
      throw makeFsErr("EIO", "simulated crash mid-copy");
    },
  });
  const crashRes = await post("restore", { source: "project", id: meta.id });
  assert.ok(crashRes.status >= 400);
  assert.equal(existsSync(filePath), false);
  assert.deepEqual(readdirSync(join(cwd, "art")), []);
  assert.deepEqual(readFileSync(payloadPath), bytes);
  assert.equal((await (await get("trash")).json()).count, 1);

  // 2. Target appears before linkSync(tmp, dest): returns 409, keeps existing file & trash copy.
  const existing = Buffer.from("EXISTING-DO-NOT-CLOBBER");
  setTrashFsOpsForTest({
    linkSync(from, to) {
      if (!from.includes(".vs-copy-")) throw makeFsErr("EXDEV");
      put(to, existing);
      throw makeFsErr("EEXIST");
    },
  });
  const existRes = await post("restore", { source: "project", id: meta.id });
  assert.equal(existRes.status, 409);
  assert.deepEqual(readFileSync(filePath), existing);
  assert.deepEqual(readdirSync(join(cwd, "art")), ["safe.png"]);
  assert.deepEqual(readFileSync(payloadPath), bytes);
  rmSync(filePath);

  // 3. Hash mismatch during copy: refuses to link, leaves target absent & trash copy intact.
  setTrashFsOpsForTest({
    linkSync(from, to) {
      if (!from.includes(".vs-copy-")) throw makeFsErr("EXDEV");
      return linkSync(from, to);
    },
    async writeAsync(fd, buffer, offset, length) {
      const corrupted = Buffer.from(buffer.subarray(offset, offset + length));
      corrupted[0] ^= 0xff;
      return writeAsyncReal(fd, corrupted, 0, corrupted.length);
    },
  });
  const hashRes = await post("restore", { source: "project", id: meta.id });
  assert.equal(hashRes.status, 403);
  assert.match((await hashRes.json()).error, /integrity/i);
  assert.equal(existsSync(filePath), false);
  assert.deepEqual(readdirSync(join(cwd, "art")), []);
  assert.deepEqual(readFileSync(payloadPath), bytes);

  // 4. Target filesystem does not support hard links: fails safely (501), never calls renameSync.
  let renameCalled = false;
  setTrashFsOpsForTest({
    renameSync() {
      renameCalled = true;
      throw makeFsErr("EACCES", "must never overwrite with rename");
    },
    linkSync(from) {
      if (!from.includes(".vs-copy-")) throw makeFsErr("EXDEV");
      throw makeFsErr("ENOTSUP");
    },
  });
  const noLinkRes = await post("restore", { source: "project", id: meta.id });
  assert.equal(noLinkRes.status, 501);
  assert.match((await noLinkRes.json()).error, /hard links/i);
  assert.equal(renameCalled, false);
  assert.equal(existsSync(filePath), false);
  assert.deepEqual(readdirSync(join(cwd, "art")), []);
  assert.deepEqual(readFileSync(payloadPath), bytes);

  // After clearing the seam, restore succeeds cleanly.
  setTrashFsOpsForTest(null);
  const okRes = await post("restore", { source: "project", id: meta.id });
  assert.equal(okRes.status, 200);
  assert.deepEqual(readFileSync(filePath), bytes);
});

test("L1: restore manifest failure reports error clearly and index stays truthful for files on disk", async (t) => {
  const { generated, post, get } = await middlewareFixture(t);
  t.after(() => setTrashFsOpsForTest(null));

  const bytes = Buffer.from("L1-RESTORE-MANIFEST-FAIL");
  const genFile = put(join(generated, "lane/unit/r1/shot.png"), bytes);
  const manifestPath = put(
    join(generated, "lane/unit/manifest.json"),
    JSON.stringify({ lane: "lane", unit: "unit", entries: [{ file: "r1/shot.png", takeLabel: "First" }] }),
  );

  const trashed = (await (await post("trash", { source: "generated", path: "lane/unit/r1/shot.png" })).json()).item;
  assert.equal(existsSync(genFile), false);
  assert.equal(JSON.parse(readFileSync(manifestPath, "utf8")).entries[0].pruned, true);

  setTrashFsOpsForTest({
    commitJson() {
      throw makeFsErr("EIO", "manifest commit failed");
    },
  });
  const restoreRes = await post("restore", { source: "generated", id: trashed.id });
  assert.equal(restoreRes.status, 500);
  const restoreBody = await restoreRes.json();
  assert.equal(restoreBody.ok, false);
  assert.match(restoreBody.error, /manifest/i);
  // Payload is restored on disk; manifest still has stale pruned:true due to commit failure.
  assert.deepEqual(readFileSync(genFile), bytes);
  assert.equal(JSON.parse(readFileSync(manifestPath, "utf8")).entries[0].pruned, true);

  // Listing MUST be truthful: show the file as live with its real size, not pruned:true.
  resetDarkroomCache();
  const scan = await (await get("generated")).json();
  const item = scan.items.find((i) => i.path === "lane/unit/r1/shot.png");
  assert.ok(item);
  assert.equal(item.size, bytes.length);
  assert.equal(item.pruned, undefined);
});

test("L1: batch trash and pruneAssets roll back already-committed manifests on partial commitJson failure", async (t) => {
  const { generated, post } = await middlewareFixture(t);
  t.after(() => {
    setTrashFsOpsForTest(null);
    setCommitRenameForTest(null);
  });

  const b1 = Buffer.from("UNIT-ONE-BYTES");
  const b2 = Buffer.from("UNIT-TWO-BYTES");
  const f1 = put(join(generated, "lane/u1/a.png"), b1);
  const f2 = put(join(generated, "lane/u2/b.png"), b2);
  const m1 = put(
    join(generated, "lane/u1/manifest.json"),
    JSON.stringify({ lane: "lane", unit: "u1", entries: [{ file: "a.png" }] }),
  );
  const m2 = put(
    join(generated, "lane/u2/manifest.json"),
    JSON.stringify({ lane: "lane", unit: "u2", entries: [{ file: "b.png" }] }),
  );

  // 1. Batch /trash partial commitJson failure rolls back the committed manifest AND moved files.
  let trashCommits = 0;
  setTrashFsOpsForTest({
    commitJson(staged) {
      trashCommits += 1;
      if (trashCommits === 2) throw makeFsErr("EIO", "second commit failed");
      return renameSync(staged.tmp, staged.target);
    },
  });
  const batchRes = await post("trash", {
    items: [
      { source: "generated", path: "lane/u1/a.png" },
      { source: "generated", path: "lane/u2/b.png" },
    ],
  });
  assert.ok(batchRes.status >= 400);
  assert.equal((await batchRes.json()).ok, false);
  assert.deepEqual(readFileSync(f1), b1);
  assert.deepEqual(readFileSync(f2), b2);
  assert.equal(JSON.parse(readFileSync(m1, "utf8")).entries[0].pruned, undefined);
  assert.equal(JSON.parse(readFileSync(m2, "utf8")).entries[0].pruned, undefined);
  setTrashFsOpsForTest(null);

  // 2. pruneAssets partial commitJson failure rolls back the committed manifest AND trashed files.
  let pruneCommits = 0;
  setCommitRenameForTest((from, to) => {
    pruneCommits += 1;
    if (pruneCommits === 2) throw makeFsErr("EIO", "second prune commit failed");
    return renameSync(from, to);
  });
  const pruneRes = await post("prune", {
    items: [
      { source: "generated", path: "lane/u1/a.png" },
      { source: "generated", path: "lane/u2/b.png" },
    ],
  });
  assert.ok(pruneRes.status >= 400);
  assert.equal((await pruneRes.json()).ok, false);
  assert.deepEqual(readFileSync(f1), b1);
  assert.deepEqual(readFileSync(f2), b2);
  assert.equal(JSON.parse(readFileSync(m1, "utf8")).entries[0].pruned, undefined);
  assert.equal(JSON.parse(readFileSync(m2, "utf8")).entries[0].pruned, undefined);
});

test("L2: EPERM on source unlink after link or copy undoes new link and keeps trash meta.json when payload remains", async (t) => {
  const { cwd, post } = await middlewareFixture(t);
  t.after(() => setTrashFsOpsForTest(null));

  const bytes = Buffer.from("L2-UNLINK-EPERM-DATA");
  const filePath = put(join(cwd, "art/keepme.png"), bytes);
  const meta = (await (await post("trash", { source: "project", path: "art/keepme.png" })).json()).item;
  const entryDir = join(cwd, ".trash", meta.id);
  const payloadPath = join(entryDir, "keepme.png");

  // 1. Same-device fast path: link succeeds, unlink of source fails with EPERM.
  //    Must NOT fall back to copy; must undo dest link and keep trash payload + meta.json intact.
  let writeCalled = false;
  setTrashFsOpsForTest({
    unlinkSync(target) {
      if (target === payloadPath) throw makeFsErr("EPERM", "cannot unlink source");
      return unlinkSync(target);
    },
    async writeAsync(...args) {
      writeCalled = true;
      return writeAsyncReal(...args);
    },
  });
  const r1 = await post("restore", { source: "project", id: meta.id });
  assert.equal(r1.status, 500);
  assert.equal(writeCalled, false, "EPERM from unlink must not trigger copy fallback");
  assert.equal(existsSync(filePath), false);
  assert.deepEqual(readFileSync(payloadPath), bytes);
  assert.equal(existsSync(join(entryDir, "meta.json")), true);

  // 2. Cross-device copy path: copy + link succeeds, unlink of source fails with EPERM.
  //    Must undo dest link, clean up temp, and keep trash payload + meta.json intact.
  setTrashFsOpsForTest({
    linkSync(from, to) {
      if (!from.includes(".vs-copy-")) throw makeFsErr("EXDEV");
      return linkSync(from, to);
    },
    unlinkSync(target) {
      if (target === payloadPath) throw makeFsErr("EPERM", "cannot unlink source");
      return unlinkSync(target);
    },
  });
  const r2 = await post("restore", { source: "project", id: meta.id });
  assert.equal(r2.status, 500);
  assert.equal(existsSync(filePath), false);
  assert.deepEqual(readdirSync(join(cwd, "art")), []);
  assert.deepEqual(readFileSync(payloadPath), bytes);
  assert.equal(existsSync(join(entryDir, "meta.json")), true);

  // 3. Move into trash where payload stays behind after unlink failure: meta.json MUST be kept.
  setTrashFsOpsForTest(null);
  const stuckFile = put(join(cwd, "art/stuck.png"), bytes);
  setTrashFsOpsForTest({
    renameSync() {
      throw makeFsErr("EXDEV");
    },
    unlinkSync(target) {
      // Fail unlinking both source AND undo of the linked payload inside .trash.
      if (target === stuckFile || (target.includes(".trash") && target.endsWith("stuck.png"))) {
        throw makeFsErr("EPERM");
      }
      return unlinkSync(target);
    },
  });
  const r3 = await post("trash", { source: "project", path: "art/stuck.png" });
  assert.equal(r3.status, 500);
  const trashDirs = readdirSync(join(cwd, ".trash")).filter((n) => n !== ".gitignore" && n !== meta.id);
  assert.equal(trashDirs.length, 1);
  const stuckEntryDir = join(cwd, ".trash", trashDirs[0]);
  assert.equal(existsSync(join(stuckEntryDir, "stuck.png")), true);
  assert.equal(existsSync(join(stuckEntryDir, "meta.json")), true);
});

test("L3: .trash/.gitignore is written via temp + rename, notes when reset/recreated, repairs empty or wrong content, and refuses symlinks", async (t) => {
  const { cwd, post } = await middlewareFixture(t);
  t.after(() => setTrashFsOpsForTest(null));

  const gitignorePath = join(cwd, ".trash", ".gitignore");
  const gitignoreRenames = [];
  const warnings = [];
  setTrashFsOpsForTest({
    renameSync(from, to) {
      if (to === gitignorePath) gitignoreRenames.push([from, to]);
      return renameSync(from, to);
    },
    warn(msg) {
      warnings.push(msg);
    },
  });

  // Initial creation uses temp + rename and does NOT warn.
  put(join(cwd, "a.png"), Buffer.from("A"));
  const rInit = await post("trash", { source: "project", path: "a.png" });
  assert.equal(rInit.status, 200);
  assert.equal((await rInit.json()).warnings, undefined);
  assert.equal(warnings.length, 0);
  assert.equal(gitignoreRenames.length, 1);
  assert.ok(gitignoreRenames[0][0].includes(".gitignore."));
  assert.ok(gitignoreRenames[0][0].endsWith(".tmp"));
  assert.equal(readFileSync(gitignorePath, "utf8"), "*\n");

  // Empty .gitignore is repaired via temp + rename and reports a reset warning.
  writeFileSync(gitignorePath, "");
  put(join(cwd, "b.png"), Buffer.from("B"));
  const rEmpty = await post("trash", { source: "project", path: "b.png" });
  assert.equal(rEmpty.status, 200);
  const emptyBody = await rEmpty.json();
  assert.ok(Array.isArray(emptyBody.warnings) && emptyBody.warnings.length === 1);
  assert.match(emptyBody.warnings[0], /Reset \.trash\/\.gitignore/i);
  assert.equal(warnings.length, 1);
  assert.equal(gitignoreRenames.length, 2);
  assert.equal(readFileSync(gitignorePath, "utf8"), "*\n");

  // Wrong .gitignore is repaired via temp + rename and reports a reset warning.
  writeFileSync(gitignorePath, "*.jpg\n");
  put(join(cwd, "c.png"), Buffer.from("C"));
  const rWrong = await post("trash", { source: "project", path: "c.png" });
  assert.equal(rWrong.status, 200);
  const wrongBody = await rWrong.json();
  assert.ok(Array.isArray(wrongBody.warnings) && wrongBody.warnings.length === 1);
  assert.match(wrongBody.warnings[0], /Reset \.trash\/\.gitignore/i);
  assert.equal(warnings.length, 2);
  assert.equal(gitignoreRenames.length, 3);
  assert.equal(readFileSync(gitignorePath, "utf8"), "*\n");

  // Deleted .gitignore in an existing .trash directory is recreated with a warning.
  rmSync(gitignorePath);
  put(join(cwd, "c2.png"), Buffer.from("C2"));
  const rMissing = await post("trash", { source: "project", path: "c2.png" });
  assert.equal(rMissing.status, 200);
  const missingBody = await rMissing.json();
  assert.ok(Array.isArray(missingBody.warnings) && missingBody.warnings.length === 1);
  assert.match(missingBody.warnings[0], /Recreated missing \.trash\/\.gitignore/i);
  assert.equal(warnings.length, 3);
  assert.equal(gitignoreRenames.length, 4);
  assert.equal(readFileSync(gitignorePath, "utf8"), "*\n");

  // Symlink .gitignore is refused with 403.
  const victim = put(join(temp, "gitignore-victim.txt"), "KEEP");
  rmSync(gitignorePath);
  symlinkSync(victim, gitignorePath);
  put(join(cwd, "d.png"), Buffer.from("D"));
  assert.equal((await post("trash", { source: "project", path: "d.png" })).status, 403);
  assert.equal(readFileSync(victim, "utf8"), "KEEP");
});

test("L4: lock timeouts return 503 with plain message and concurrent .trash EEXIST keeps symlink refusal", async (t) => {
  const { cwd, post } = await middlewareFixture(t);
  t.after(() => setTrashFsOpsForTest(null));

  put(join(cwd, "x.png"), Buffer.from("X"));

  // 1. Concurrent mkdirSync EEXIST when a real .trash directory wins the race succeeds.
  setTrashFsOpsForTest({
    mkdirSync(target, opts) {
      if (target === join(cwd, ".trash")) {
        mkdirSync(target, opts);
        throw makeFsErr("EEXIST");
      }
      return mkdirSync(target, opts);
    },
  });
  const okRace = await post("trash", { source: "project", path: "x.png" });
  assert.equal(okRace.status, 200);
  const meta = (await okRace.json()).item;
  assert.equal((await post("restore", { source: "project", id: meta.id })).status, 200);

  // 2. Concurrent mkdirSync EEXIST when a symlink wins the race is still refused with 403.
  rmSync(join(cwd, ".trash"), { recursive: true, force: true });
  const fakeDir = mkdtempSync(join(temp, "race-sym-"));
  setTrashFsOpsForTest({
    mkdirSync(target, opts) {
      if (target === join(cwd, ".trash")) {
        symlinkSync(fakeDir, target, "dir");
        throw makeFsErr("EEXIST");
      }
      return mkdirSync(target, opts);
    },
  });
  const symRace = await post("trash", { source: "project", path: "x.png" });
  assert.equal(symRace.status, 403);
  assert.equal(existsSync(join(cwd, "x.png")), true);
  rmSync(join(cwd, ".trash"));

  // 3. ELOCKTIMEOUT and ELOCKLOST return 503 with plain message (no lock path or pid leaked).
  for (const code of [LOCK_TIMEOUT, LOCK_LOST]) {
    setTrashFsOpsForTest({
      async withFileLock() {
        throw makeFsErr(code, `Timed out waiting for /secret/path/.op.lock (held by pid 99999)`);
      },
    });
    const busyRes = await post("trash", { source: "project", path: "x.png" });
    assert.equal(busyRes.status, 503, code);
    const body = await busyRes.json();
    assert.equal(body.ok, false);
    assert.equal(body.error.includes("/secret/path"), false);
    assert.equal(body.error.includes("99999"), false);
    assert.match(body.error, /busy|try again/i);
  }
});

test("L5: restored file preserves permissions (masked to 0o777, no setuid/setgid) and modified time", async (t) => {
  const { cwd, post } = await middlewareFixture(t);
  t.after(() => setTrashFsOpsForTest(null));

  const bytes = Buffer.from("L5-METADATA-PRESERVE");
  const targetTime = new Date("2024-06-15T10:30:00.000Z");

  // 1. Cross-device move + restore preserves 0o640 and mtime.
  const crossFile = put(join(cwd, "art/meta-cross.png"), bytes);
  chmodSync(crossFile, 0o640);
  utimesSync(crossFile, targetTime, targetTime);
  setTrashFsOpsForTest({
    renameSync(from, to) {
      if (from === crossFile) throw makeFsErr("EXDEV");
      return renameSync(from, to);
    },
    linkSync(from, to) {
      if (!from.includes(".vs-copy-")) throw makeFsErr("EXDEV");
      return linkSync(from, to);
    },
  });
  const mCross = (await (await post("trash", { source: "project", path: "art/meta-cross.png" })).json()).item;
  assert.equal((await post("restore", { source: "project", id: mCross.id })).status, 200);
  const crossStat = lstatSync(crossFile);
  assert.equal(crossStat.mode & 0o777, 0o640);
  assert.equal(crossStat.mode & 0o7000, 0);
  assert.ok(Math.abs(crossStat.mtimeMs - targetTime.getTime()) < 2000);

  // 2. Same-device restore strips special bits (setuid/setgid/sticky) if set and preserves mtime.
  setTrashFsOpsForTest(null);
  const sameFile = put(join(cwd, "art/meta-same.png"), bytes);
  chmodSync(sameFile, 0o751);
  utimesSync(sameFile, targetTime, targetTime);
  const mSame = (await (await post("trash", { source: "project", path: "art/meta-same.png" })).json()).item;
  const trashPayload = join(cwd, ".trash", mSame.id, "meta-same.png");
  // Best-effort set sticky/setgid/setuid bit on payload inside .trash.
  try {
    chmodSync(trashPayload, 0o1751);
    utimesSync(trashPayload, targetTime, targetTime);
  } catch { /* ignore if filesystem forbids special bits */ }
  assert.equal((await post("restore", { source: "project", id: mSame.id })).status, 200);
  const sameStat = lstatSync(sameFile);
  assert.equal(sameStat.mode & 0o777, 0o751);
  assert.equal(sameStat.mode & 0o7000, 0);
  assert.ok(Math.abs(sameStat.mtimeMs - targetTime.getTime()) < 2000);
});

test("trash-thumb is owner-only, rejects path param/non-GET/non-images/symlinks, and serves exact image bytes", async (t) => {
  const { cwd, post, get, reqFn, isGatedRead, headers } = await middlewareFixture(t);

  assert.equal(isGatedRead("/__vibesquad/darkroom/trash-thumb", "/__vibesquad/darkroom/trash-thumb"), true);

  // Non-owner gets 403
  assert.equal((await get("trash-thumb", { id: "abc" }, false)).status, 403);
  // Non-GET gets 405
  assert.equal((await reqFn("trash-thumb", { method: "POST", headers })).status, 405);
  // Path parameter is never accepted
  assert.equal((await get("trash-thumb", { id: "abc", path: "art/hero.png" })).status, 400);
  // Bad id rejected
  assert.equal((await get("trash-thumb", { id: "../secret" })).status, 400);
  // Missing entry returns 404
  assert.equal((await get("trash-thumb", { source: "project", id: "missing-id" })).status, 404);

  // Valid PNG trash entry serves exact bytes with safe headers
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 8, 7, 6]);
  put(join(cwd, "art/thumb_ok.png"), pngBytes);
  const trashedPng = (await (await post("trash", { source: "project", path: "art/thumb_ok.png" })).json()).item;
  const thumbRes = await get("trash-thumb", { source: "project", id: trashedPng.id });
  assert.equal(thumbRes.status, 200);
  assert.equal(thumbRes.headers.get("content-type"), "image/png");
  assert.equal(thumbRes.headers.get("x-content-type-options"), "nosniff");
  assert.equal(thumbRes.headers.get("cache-control"), "no-store");
  assert.match(thumbRes.headers.get("content-security-policy") ?? "", /sandbox/);
  assert.deepEqual(Buffer.from(await thumbRes.arrayBuffer()), pngBytes);

  // Non-image trashed entry returns 415
  const audioBytes = Buffer.from("ID3fakeaudio");
  put(join(cwd, "audio/clip.mp3"), audioBytes);
  const trashedAudio = (await (await post("trash", { source: "project", path: "audio/clip.mp3" })).json()).item;
  assert.equal((await get("trash-thumb", { source: "project", id: trashedAudio.id })).status, 415);

  // Symlinked trash payload is refused with 403
  const outsideFile = put(join(temp, "outside-secret.png"), pngBytes);
  const symPayload = join(cwd, ".trash", trashedPng.id, "thumb_ok.png");
  unlinkSync(symPayload);
  symlinkSync(outsideFile, symPayload);
  assert.equal((await get("trash-thumb", { source: "project", id: trashedPng.id })).status, 403);

  // Symlinked trash entry directory is refused with 403
  const outsideDir = mkdtempSync(join(temp, "outside-entry-"));
  const symEntry = join(cwd, ".trash", "sym-entry-1");
  symlinkSync(outsideDir, symEntry);
  assert.equal((await get("trash-thumb", { source: "project", id: "sym-entry-1" })).status, 403);

  // Oversized image (> 5 MiB) returns 413 instead of streaming a huge thumbnail
  const bigBytes = Buffer.alloc(5 * 1024 * 1024 + 1, 0x42);
  put(join(cwd, "art/huge_thumb.png"), bigBytes);
  const trashedBig = (await (await post("trash", { source: "project", path: "art/huge_thumb.png" })).json()).item;
  const bigRes = await get("trash-thumb", { source: "project", id: trashedBig.id });
  assert.equal(bigRes.status, 413);
});

test("mid-mutation failures return 500 with stateUnknown instead of 400/403", async (t) => {
  const { cwd, post } = await middlewareFixture(t);
  t.after(() => setTrashFsOpsForTest(null));

  const bytes = Buffer.from("STATE-UNKNOWN-PAYLOAD");

  // 1. Injected fsyncDirAsync failure after payload moved in moveToTrashEntry (line 865, 2nd fsyncDirAsync call) -> 500 stateUnknown: true
  put(join(cwd, "art/fsync_fail.png"), bytes);
  let fsyncDirCalls = 0;
  setTrashFsOpsForTest({
    async fsyncDirAsync(dir) {
      if (dir.includes(".trash")) {
        fsyncDirCalls += 1;
        if (fsyncDirCalls === 2) throw makeFsErr("EIO", "injected fsync error");
      }
    },
  });
  const fsyncRes = await post("trash", { source: "project", path: "art/fsync_fail.png" });
  const fsyncJson = await fsyncRes.json();
  assert.equal(fsyncRes.status, 500);
  assert.equal(fsyncJson.stateUnknown, true);
  assert.equal(fsyncDirCalls, 2);
  assert.equal(existsSync(join(cwd, "art/fsync_fail.png")), false, "payload actually moved before fsync failure");
  setTrashFsOpsForTest(null);

  // 2. Injected unlinkSync failure on meta.json after payload unlinked in unlinkEntryContents -> 500 stateUnknown: true
  put(join(cwd, "art/meta_unlink_fail.png"), bytes);
  const m1 = (await (await post("trash", { source: "project", path: "art/meta_unlink_fail.png" })).json()).item;
  setTrashFsOpsForTest({
    unlinkSync(target) {
      if (target.includes(m1.id) && target.endsWith("meta.json")) {
        throw makeFsErr("EIO", "injected meta unlink failure");
      }
      return unlinkSync(target);
    },
  });
  const metaUnlinkRes = await post("empty-trash", { source: "project", ids: [m1.id] });
  const metaUnlinkJson = await metaUnlinkRes.json();
  assert.equal(metaUnlinkRes.status, 500);
  assert.equal(metaUnlinkJson.stateUnknown, true);
  assert.equal(existsSync(join(cwd, ".trash", m1.id, "meta_unlink_fail.png")), false, "payload already unlinked");
  setTrashFsOpsForTest(null);

  // 3. Unexpected file added part-way through empty-trash (after entry 1 is deleted) -> 500 stateUnknown: true (not 403)
  put(join(cwd, "art/first_ok.png"), bytes);
  put(join(cwd, "art/second_sneaky.png"), bytes);
  const e1 = (await (await post("trash", { source: "project", path: "art/first_ok.png" })).json()).item;
  const e2 = (await (await post("trash", { source: "project", path: "art/second_sneaky.png" })).json()).item;
  setTrashFsOpsForTest({
    unlinkSync(target) {
      const res = unlinkSync(target);
      if (target.includes(e1.id) && target.endsWith("meta.json")) {
        put(join(cwd, ".trash", e2.id, "extra.txt"), "injected-mid-sweep");
      }
      return res;
    },
  });
  const midRes = await post("empty-trash", { source: "project", ids: [e1.id, e2.id] });
  const midJson = await midRes.json();
  assert.equal(midRes.status, 500);
  assert.equal(midJson.stateUnknown, true);
  assert.equal(existsSync(join(cwd, ".trash", e1.id)), false, "first entry was already deleted");
  assert.equal(existsSync(join(cwd, ".trash", e2.id, "second_sneaky.png")), true, "second entry stayed intact");
  setTrashFsOpsForTest(null);

  // 4. Unexpected file on the ONLY entry before any delete stays 403 without stateUnknown
  put(join(cwd, "art/pre_unexpected.png"), bytes);
  const e3 = (await (await post("trash", { source: "project", path: "art/pre_unexpected.png" })).json()).item;
  put(join(cwd, ".trash", e3.id, "stray.txt"), "before-delete");
  const preRes = await post("empty-trash", { source: "project", ids: [e3.id] });
  const preJson = await preRes.json();
  assert.equal(preRes.status, 403);
  assert.equal(preJson.stateUnknown, undefined);
});

test("Hub795: cross-disk move syncs target folder before unlinking source and undoes dest link if sync fails", async (t) => {
  const { cwd, post, get } = await middlewareFixture(t);
  t.after(() => setTrashFsOpsForTest(null));

  const bytes = Buffer.from("FSYNC-BEFORE-UNLINK-DATA");
  const filePath = put(join(cwd, "art/sync-order.png"), bytes);
  const events = [];

  setTrashFsOpsForTest({
    renameSync(from, to) {
      if (from === filePath) throw makeFsErr("EXDEV");
      return renameSync(from, to);
    },
    linkSync(from, to) {
      if (!from.includes(".vs-copy-")) throw makeFsErr("EXDEV");
      events.push("link-dest");
      return linkSync(from, to);
    },
    async fsyncDirAsync(dir) {
      if (dir.includes(".trash")) events.push("fsync-dest");
    },
    unlinkSync(target) {
      if (target === filePath) events.push("unlink-src");
      return unlinkSync(target);
    },
  });

  const okRes = await post("trash", { source: "project", path: "art/sync-order.png" });
  assert.equal(okRes.status, 200);
  const linkIdx = events.indexOf("link-dest");
  const firstSyncAfterLink = events.indexOf("fsync-dest", linkIdx + 1);
  const unlinkIdx = events.indexOf("unlink-src");
  assert.ok(linkIdx >= 0, `expected link-dest event in ${JSON.stringify(events)}`);
  assert.ok(firstSyncAfterLink > linkIdx, `expected fsync-dest after link-dest in ${JSON.stringify(events)}`);
  assert.ok(unlinkIdx > firstSyncAfterLink, `expected unlink-src after fsync-dest in ${JSON.stringify(events)}`);

  // If the pre-unlink destination dir fsync throws, source is NOT unlinked and dest link is undone.
  const failFile = put(join(cwd, "art/sync-fail.png"), bytes);
  let sawLink = false;
  let unlinkedSource = false;
  setTrashFsOpsForTest({
    renameSync(from, to) {
      if (from === failFile) throw makeFsErr("EXDEV");
      return renameSync(from, to);
    },
    linkSync(from, to) {
      if (!from.includes(".vs-copy-")) throw makeFsErr("EXDEV");
      sawLink = true;
      return linkSync(from, to);
    },
    async fsyncDirAsync(dir) {
      if (sawLink && dir.includes(".trash")) {
        throw makeFsErr("EIO", "pre-unlink dest fsync failed");
      }
    },
    unlinkSync(target) {
      if (target === failFile) unlinkedSource = true;
      return unlinkSync(target);
    },
  });

  const failRes = await post("trash", { source: "project", path: "art/sync-fail.png" });
  assert.ok(failRes.status >= 500);
  assert.equal(unlinkedSource, false, "source must not be unlinked when dest fsync fails");
  assert.deepEqual(readFileSync(failFile), bytes);
  assert.equal((await (await get("trash")).json()).count, 1, "only sync-order.png should be in trash");
});

test("Hub795: cross-disk move refuses cleanly when source is replaced mid-move without removing replacement", async (t) => {
  const { cwd, post, get } = await middlewareFixture(t);
  t.after(() => setTrashFsOpsForTest(null));

  const original = Buffer.from("ORIGINAL-MID-MOVE-111111");
  const replacement = Buffer.from("REPLACEMENT-KEEP-INTACT!");

  // 1. Source replaced during writeAsync (mid-copy inside copyFileExclusiveAsync).
  const file1 = put(join(cwd, "art/replaced-copy.png"), original);
  let copyStarted1 = false;
  let replaced1 = false;
  setTrashFsOpsForTest({
    renameSync(from, to) {
      if (from === file1) {
        copyStarted1 = true;
        throw makeFsErr("EXDEV");
      }
      return renameSync(from, to);
    },
    linkSync(from, to) {
      if (!from.includes(".vs-copy-")) throw makeFsErr("EXDEV");
      return linkSync(from, to);
    },
    async writeAsync(fd, buffer, offset, length) {
      const res = await writeAsyncReal(fd, buffer, offset, length);
      if (copyStarted1 && !replaced1) {
        replaced1 = true;
        const swap = join(cwd, "art/.swap-copy.png");
        writeFileSync(swap, replacement);
        renameSync(swap, file1);
      }
      return res;
    },
  });
  const r1 = await post("trash", { source: "project", path: "art/replaced-copy.png" });
  assert.equal(r1.status, 403);
  assert.equal(replaced1, true, "expected replacement to happen during copyFileExclusiveAsync");
  assert.match((await r1.json()).error, /changed during move/i);
  assert.deepEqual(readFileSync(file1), replacement);
  assert.equal((await (await get("trash")).json()).count, 0);

  // 2. Source replaced between linkSync(tmp, dest) and unlinkSync(src) (during dest fsync).
  const file2 = put(join(cwd, "art/replaced-sync.png"), original);
  let linked2 = false;
  let replaced2 = false;
  setTrashFsOpsForTest({
    renameSync(from, to) {
      if (from === file2) throw makeFsErr("EXDEV");
      return renameSync(from, to);
    },
    linkSync(from, to) {
      if (!from.includes(".vs-copy-")) throw makeFsErr("EXDEV");
      linked2 = true;
      return linkSync(from, to);
    },
    async fsyncDirAsync(dir) {
      if (linked2 && !replaced2 && dir.includes(".trash")) {
        replaced2 = true;
        const swap = join(cwd, "art/.swap-sync.png");
        writeFileSync(swap, replacement);
        renameSync(swap, file2);
      }
    },
  });
  const r2 = await post("trash", { source: "project", path: "art/replaced-sync.png" });
  assert.equal(r2.status, 403);
  assert.match((await r2.json()).error, /changed during move/i);
  assert.deepEqual(readFileSync(file2), replacement);
  assert.equal((await (await get("trash")).json()).count, 0);
  // Temp and destination links were cleaned up; no stray trash entry directory remains.
  assert.deepEqual(readdirSync(join(cwd, ".trash")).filter((n) => n !== ".gitignore" && n !== ".op.lock"), []);
});

test("Hub795: batch trash drops duplicate paths and moves each unique file once", async (t) => {
  const { cwd, post, get } = await middlewareFixture(t);
  const bytesA = Buffer.from("DUP-BATCH-AAA");
  const bytesB = Buffer.from("DUP-BATCH-BBBB");
  const fileA = put(join(cwd, "art/dup-a.png"), bytesA);
  const fileB = put(join(cwd, "art/dup-b.png"), bytesB);

  const res = await post("trash", {
    items: [
      { source: "project", path: "art/dup-a.png" },
      { source: "project", path: "art/dup-a.png" },
      { source: "project", path: "art/dup-b.png" },
      { source: "project", path: "art/dup-b.png" },
    ],
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(body.count, 2);
  assert.equal(body.totalBytes, bytesA.length + bytesB.length);
  assert.deepEqual(body.items.map((x) => x.originalRelPath), ["art/dup-a.png", "art/dup-b.png"]);
  assert.equal(existsSync(fileA), false);
  assert.equal(existsSync(fileB), false);
  assert.equal((await (await get("trash")).json()).count, 2);
});

test("Hub825 M1: listTrashEntries sets liveExists: true only when a regular file exists at originalRelPath", async (t) => {
  const { cwd, post, get } = await middlewareFixture(t);
  const original = Buffer.from("OLD-TRASHED-IMG");
  const liveReplacement = Buffer.from("NEW-LIVE-IMG");
  const outside = put(join(temp, "outside-live-exists.png"), Buffer.from("OUTSIDE"));

  const p1 = put(join(cwd, "art/recreated.png"), original);
  const p2 = put(join(cwd, "art/still-gone.png"), original);
  const p3 = put(join(cwd, "art/symlinked.png"), original);

  const m1 = (await (await post("trash", { source: "project", path: "art/recreated.png" })).json()).item;
  const m2 = (await (await post("trash", { source: "project", path: "art/still-gone.png" })).json()).item;
  const m3 = (await (await post("trash", { source: "project", path: "art/symlinked.png" })).json()).item;

  // Recreate a live regular file at art/recreated.png and place a symlink at art/symlinked.png.
  put(p1, liveReplacement);
  symlinkSync(outside, p3);
  assert.equal(existsSync(p2), false);

  const listed = await (await get("trash")).json();
  assert.equal(listed.count, 3);
  const byId = new Map(listed.items.map((item) => [item.id, item]));
  assert.equal(byId.get(m1.id)?.liveExists, true);
  assert.equal(byId.get(m2.id)?.liveExists, undefined);
  assert.equal(byId.get(m3.id)?.liveExists, undefined);
});

test("Hub825 L4: cross-disk copy fallback fs-injection covers EEXIST, ENOTSUP, fchmod failure, and post-unlink fsyncDir failure", async (t) => {
  const { cwd, post, get } = await middlewareFixture(t);
  t.after(() => setTrashFsOpsForTest(null));

  // 1. Dest linkSync returns EEXIST during EXDEV fallback -> 409, destination untouched, source kept intact.
  const bytes = Buffer.from("CROSS-DISK-EDGE-DATA");
  const f1 = put(join(cwd, "art/edge-eexist.png"), bytes);
  const preExisting = Buffer.from("DEST-KEEP");
  let preExistingDest = "";
  setTrashFsOpsForTest({
    renameSync(from, to) {
      if (from === f1) throw makeFsErr("EXDEV");
      return renameSync(from, to);
    },
    linkSync(from, to) {
      if (!from.includes(".vs-copy-")) throw makeFsErr("EXDEV");
      preExistingDest = to;
      writeFileSync(to, preExisting);
      throw makeFsErr("EEXIST");
    },
  });
  const r1 = await post("trash", { source: "project", path: "art/edge-eexist.png" });
  assert.equal(r1.status, 409);
  assert.deepEqual(readFileSync(f1), bytes);
  assert.deepEqual(readFileSync(preExistingDest), preExisting);
  // Remove synthetic colliding entry created inside .trash so subtest 2 starts clean.
  rmSync(dirname(preExistingDest), { recursive: true, force: true });
  setTrashFsOpsForTest(null);

  // 2. Dest linkSync returns ENOTSUP during EXDEV fallback -> 501, source kept intact.
  const f2 = put(join(cwd, "art/edge-enotsup.png"), bytes);
  setTrashFsOpsForTest({
    renameSync(from, to) {
      if (from === f2) throw makeFsErr("EXDEV");
      return renameSync(from, to);
    },
    linkSync() {
      throw makeFsErr("ENOTSUP");
    },
  });
  const r2 = await post("trash", { source: "project", path: "art/edge-enotsup.png" });
  assert.equal(r2.status, 501);
  assert.match((await r2.json()).error, /does not support hard links/i);
  assert.deepEqual(readFileSync(f2), bytes);
  assert.equal((await (await get("trash")).json()).count, 0);
  setTrashFsOpsForTest(null);

  // 3. fchmodSync fails mid-copy -> cleans up temp and keeps source intact.
  const f3 = put(join(cwd, "art/edge-fchmod.png"), bytes);
  setTrashFsOpsForTest({
    renameSync(from, to) {
      if (from === f3) throw makeFsErr("EXDEV");
      return renameSync(from, to);
    },
    linkSync(from, to) {
      if (!from.includes(".vs-copy-")) throw makeFsErr("EXDEV");
      return linkSync(from, to);
    },
    fchmodSync() {
      throw makeFsErr("EPERM");
    },
  });
  const r3 = await post("trash", { source: "project", path: "art/edge-fchmod.png" });
  assert.equal(r3.status, 500);
  assert.equal((await r3.json()).stateUnknown, true);
  assert.deepEqual(readFileSync(f3), bytes);
  assert.equal((await (await get("trash")).json()).count, 0);
  setTrashFsOpsForTest(null);

  // 4. fsyncDirAsync fails AFTER unlinkSync(src) -> 500 with stateUnknown: true.
  const f4 = put(join(cwd, "art/edge-post-fsync.png"), bytes);
  let unlinked4 = false;
  setTrashFsOpsForTest({
    renameSync(from, to) {
      if (from === f4) throw makeFsErr("EXDEV");
      return renameSync(from, to);
    },
    linkSync(from, to) {
      if (!from.includes(".vs-copy-")) throw makeFsErr("EXDEV");
      return linkSync(from, to);
    },
    unlinkSync(target) {
      if (target === f4) unlinked4 = true;
      return unlinkSync(target);
    },
    async fsyncDirAsync() {
      if (unlinked4) throw makeFsErr("EIO");
    },
  });
  const r4 = await post("trash", { source: "project", path: "art/edge-post-fsync.png" });
  assert.equal(r4.status, 500);
  assert.equal((await r4.json()).stateUnknown, true);
  assert.equal(existsSync(f4), false);
});

test("Hub825 L4: writeAsync failure in meta.json and partial emptyTrash unlink failure", async (t) => {
  const { cwd, post, get } = await middlewareFixture(t);
  t.after(() => setTrashFsOpsForTest(null));

  // 1. writeAsync returns error during writeMetaDurable -> no stray entry dir, source intact.
  const f1 = put(join(cwd, "art/meta-write-fail.png"), Buffer.from("META-FAIL"));
  setTrashFsOpsForTest({
    async writeAsync() {
      throw makeFsErr("ENOSPC");
    },
  });
  const r1 = await post("trash", { source: "project", path: "art/meta-write-fail.png" });
  assert.equal(r1.status, 500);
  assert.deepEqual(readFileSync(f1), Buffer.from("META-FAIL"));
  assert.deepEqual(readdirSync(join(cwd, ".trash")).filter((n) => n !== ".gitignore" && n !== ".op.lock"), []);
  setTrashFsOpsForTest(null);

  // 2. emptyTrash unlinkSync fails after deleting first entry -> 500 with stateUnknown: true.
  const pA = put(join(cwd, "art/empty-a.png"), Buffer.from("EMPTY-AAA"));
  const pB = put(join(cwd, "art/empty-b.png"), Buffer.from("EMPTY-BBB"));
  const mA = (await (await post("trash", { source: "project", path: "art/empty-a.png" })).json()).item;
  const mB = (await (await post("trash", { source: "project", path: "art/empty-b.png" })).json()).item;
  assert.equal(existsSync(pA), false);
  assert.equal(existsSync(pB), false);

  let unlinks = 0;
  setTrashFsOpsForTest({
    unlinkSync(target) {
      unlinks += 1;
      if (unlinks === 3) throw makeFsErr("EIO");
      return unlinkSync(target);
    },
  });
  const emptyRes = await post("empty-trash", { ids: [mA.id, mB.id] });
  assert.equal(emptyRes.status, 500);
  const emptyBody = await emptyRes.json();
  assert.equal(emptyBody.stateUnknown, true);
  assert.ok((await (await get("trash")).json()).count <= 1);
});
