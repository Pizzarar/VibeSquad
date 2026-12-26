import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync,
  rmSync, symlinkSync, truncateSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { resetDarkroomCache } from "../server/darkroom-assets.mjs";
import {
  cleanupCreatedDirs, emptyTrash, handleDarkroomTrash, listTrashEntries, moveToTrash,
  restoreFromTrash,
} from "../server/darkroom-trash.mjs";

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
    reclaimedBytes: genBytes.length + scratchBytes.length,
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
