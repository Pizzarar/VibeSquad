import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  getJudgingSession, getVersion, isProtectedVersion, isValidVersionId, listVersions, markVersionPlayed,
  pinJudgingSession, protectVersion, pruneVersions, registerVersion, unpinJudgingSession, unprotectVersion,
} from "../server/playable-versions.mjs";
import { withFileLock } from "../server/file-lock.mjs";

const project = "Game_1.demo-2";
const build = { project, commit: "ABCdef0", kind: "worktree", runnablePath: "build/one" };
const moduleUrl = new URL("../server/playable-versions.mjs", import.meta.url).href;

function setup(t) {
  const homeDir = mkdtempSync(path.join(process.env.VS_TEST_TMPDIR || tmpdir(), "vs-playable-"));
  t.after(() => rmSync(homeDir, { recursive: true, force: true }));
  const opts = { homeDir };
  const file = path.join(homeDir, "playable-versions", project, "versions.json");
  const register = async overrides => (await registerVersion({ ...build, ...overrides }, opts)).versionId;
  return { opts, file, register };
}

test("new builds queue in order without changing any field of the judged version", async t => {
  const { opts, register, file } = setup(t);
  const first = await registerVersion({ ...build, meta: { stage: 2 }, branch: "main" }, opts);
  assert.match(first.versionId, /^pv_[a-z0-9]+_[0-9a-f]{6}$/);
  assert.equal(first.commit, "abcdef0");
  const pinned = await pinJudgingSession(project, first.versionId, opts);
  assert.ok(pinned.pinnedAt);
  const second = await register({ kind: "artifact", runnablePath: "build/two" });
  const third = await register({ kind: "ref", versionId: "pv_custom" });
  assert.equal(third, "pv_custom");
  await assert.rejects(register({ versionId: first.versionId, runnablePath: "changed" }), { code: "DUPLICATE_VERSION_ID" });
  const expected = { ...pinned, pinnedVersionId: first.versionId, incomingVersionIds: [second, third] };
  assert.deepEqual(getJudgingSession(project, opts), expected);
  assert.deepEqual(getVersion(project, first.versionId, opts), first);

  const disk = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(disk.schemaVersion, 1);
  assert.equal(disk.project, project);
  assert.deepEqual(disk.session, expected);
  const fresh = await import(moduleUrl + "?reload");
  assert.deepEqual(fresh.listVersions(project, { baseDir: opts.homeDir }), disk.versions.reverse());
  assert.deepEqual(fresh.getJudgingSession(project, opts), expected);
  assert.deepEqual(fresh.listVersions("other", opts), []);
});

test("advance, play, re-pin and unpin preserve unacknowledged incoming builds", async t => {
  const { opts, register } = setup(t);
  const first = await register();
  await pinJudgingSession(project, first, opts);
  const second = await register();
  const third = await register();
  const fourth = await register();
  const advanced = await pinJudgingSession(project, second, opts);
  assert.equal(advanced.pinnedVersionId, second);
  assert.equal(advanced.lastPlayedVersionId, first);
  assert.ok(advanced.lastPlayedAt);
  assert.equal(getVersion(project, first, opts).lastPlayedAt, advanced.lastPlayedAt);
  assert.deepEqual(advanced.incomingVersionIds, [third, fourth]);
  assert.deepEqual(await pinJudgingSession(project, second, opts), advanced);

  const played = await markVersionPlayed(project, third, opts);
  assert.equal(played.lastPlayedVersionId, third);
  assert.ok(played.lastPlayedAt);
  assert.equal(getVersion(project, third, opts).lastPlayedAt, played.lastPlayedAt);
  assert.equal(played.pinnedVersionId, second);
  assert.equal(played.pinnedAt, advanced.pinnedAt);

  const unpinned = await unpinJudgingSession(project, opts);
  assert.equal(unpinned.lastPlayedVersionId, second);
  assert.ok(unpinned.lastPlayedAt);
  assert.equal(unpinned.lastPlayedAt, getVersion(project, second, opts).lastPlayedAt);
  assert.equal(unpinned.pinnedVersionId, null);
  assert.equal(unpinned.pinnedAt, null);
  assert.deepEqual(unpinned.incomingVersionIds, [third, fourth]);
  assert.deepEqual(await unpinJudgingSession(project, opts), unpinned);
  assert.deepEqual((await pinJudgingSession(project, first, opts)).incomingVersionIds, [third, fourth]);
  assert.deepEqual((await pinJudgingSession(project, fourth, opts)).incomingVersionIds, []);
});

test("refs are idempotent and retention excludes all three forms of protection", async t => {
  const { opts, file, register } = setup(t);
  const explicit = await register();
  const played = await register();
  const pinned = await register();
  await pinJudgingSession(project, pinned, opts);
  const old = await register();
  const latest = await register();
  const session = await markVersionPlayed(project, played, opts);
  for (const ref of ["proposal:1", "proposal:1", "owner:pin"]) {
    await protectVersion(project, explicit, ref, opts);
  }
  assert.deepEqual(getVersion(project, explicit, opts).protectedBy, ["proposal:1", "owner:pin"]);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual((await unprotectVersion(project, explicit, "owner:pin", opts)).protectedBy, ["proposal:1"]);
  }
  for (const id of [explicit, played, pinned]) assert.ok(isProtectedVersion(getVersion(project, id, opts), session));
  const before = readFileSync(file, "utf8");
  const preview = await pruneVersions(project, { keepUnprotected: 1 }, opts);
  assert.deepEqual(preview, {
    applied: false, keepUnprotected: 1, pruned: [old], keptUnprotected: [latest],
    keptProtected: [pinned, played, explicit],
  });
  assert.equal(readFileSync(file, "utf8"), before);
  assert.deepEqual(await pruneVersions(project, { keepUnprotected: 1, apply: true }, opts), { ...preview, applied: true });
  assert.equal(getVersion(project, old, opts).status, "pruned");
  assert.deepEqual(getJudgingSession(project, opts).incomingVersionIds, [latest]);
  for (const id of [explicit, played, pinned, latest]) assert.equal(getVersion(project, id, opts).status, "ready");
  assert.deepEqual((await pruneVersions(project, { keepUnprotected: 0 }, opts)).pruned, [latest]);
  for (const fn of [pinJudgingSession, markVersionPlayed]) {
    await assert.rejects(fn(project, old, opts), { code: "VERSION_NOT_READY" });
  }
  await assert.rejects(register({ versionId: old }), { code: "DUPLICATE_VERSION_ID" });
  assert.equal(getJudgingSession(project, opts).pinnedVersionId, pinned);
});

test("default retention keeps ten and applied pruning checks protection under lock", async t => {
  const { opts, file, register } = setup(t);
  const first = await register();
  for (let i = 0; i < 10; i++) await register();
  assert.deepEqual((await pruneVersions(project, {}, opts)).pruned, [first]);
  let pending;
  await withFileLock(file, () => {
    pending = pruneVersions(project, { apply: true }, opts);
    const disk = JSON.parse(readFileSync(file, "utf8"));
    disk.versions[0].protectedBy.push("proposal:late");
    writeFileSync(file, JSON.stringify(disk));
  });
  assert.deepEqual((await pending).pruned, []);
  assert.equal(getVersion(project, first, opts).status, "ready");
});

test("independent processes registering against one pin lose no versions or queue entries", async t => {
  const { opts, register } = setup(t);
  const pinned = await register();
  await pinJudgingSession(project, pinned, opts);
  const code = `
    import { registerVersion } from "${moduleUrl}";
    for (let i = 0; i < 8; i++) await registerVersion(${JSON.stringify(build)});
  `;
  const run = promisify(execFile);
  await Promise.all(Array.from({ length: 3 }, () => run(process.execPath, ["--input-type=module", "-e", code], {
    env: { ...process.env, VIBESQUAD_HOME: opts.homeDir },
  })));
  const ids = listVersions(project, opts).reverse().map(v => v.versionId);
  assert.equal(new Set(ids).size, 25);
  assert.equal(ids.shift(), pinned);
  assert.deepEqual(getJudgingSession(project, opts).incomingVersionIds, ids);
});

test("rejects unsafe slugs, IDs, commits, kinds, refs and prune options", async t => {
  const { opts, register } = setup(t);
  for (const slug of ["", "..", ".", "a..b", "/abs", "a/b", "a\\b", "a\0b", "a".repeat(65), null]) {
    await assert.rejects(register({ project: slug }), { code: "INVALID_PROJECT" });
    assert.throws(() => listVersions(slug, opts), { code: "INVALID_PROJECT" });
  }
  for (const versionId of ["", "pv_short", "pv_ABC123", "pv_aaaa/a", "pv_" + "a".repeat(33), null, ["pv_abcdef"]]) {
    assert.equal(isValidVersionId(versionId), false);
    await assert.rejects(register({ versionId }), { code: "INVALID_VERSION_ID" });
    await assert.rejects(pinJudgingSession(project, versionId, opts), { code: "INVALID_VERSION_ID" });
  }
  for (const commit of ["", "abcdef", "g123456", "1".repeat(41), 1234567]) {
    await assert.rejects(register({ commit }), { code: "INVALID_COMMIT" });
  }
  for (const kind of [null, "file", ""]) await assert.rejects(register({ kind }), { code: "INVALID_KIND" });
  const id = await register({ commit: "F".repeat(40) });
  for (const ref of ["", "  ", null, 1]) {
    await assert.rejects(protectVersion(project, id, ref, opts), { code: "INVALID_REF" });
    await assert.rejects(unprotectVersion(project, id, ref, opts), { code: "INVALID_REF" });
  }
  for (const keepUnprotected of [-1, 0.5, "0", null]) {
    await assert.rejects(pruneVersions(project, { keepUnprotected }, opts), { code: "INVALID_KEEP" });
  }
  await assert.rejects(pruneVersions(project, { apply: "false" }, opts), { code: "INVALID_APPLY" });
});

test("unknown and missing builds cannot be pinned or played, corrupt storage is preserved", async t => {
  const { opts, file, register } = setup(t);
  const id = await register();
  const disk = JSON.parse(readFileSync(file, "utf8"));
  disk.versions[0].status = "missing";
  writeFileSync(file, JSON.stringify(disk));
  for (const fn of [pinJudgingSession, markVersionPlayed]) {
    await assert.rejects(fn(project, "pv_absent", opts), { code: "VERSION_NOT_FOUND" });
    await assert.rejects(fn(project, id, opts), { code: "VERSION_NOT_READY" });
  }
  assert.deepEqual((await pruneVersions(project, { keepUnprotected: 0 }, opts)).pruned, []);
  writeFileSync(file, "{");
  await assert.rejects(register(), SyntaxError);
  assert.equal(readFileSync(file, "utf8"), "{");
});

test("missing builds can shed stale refs but cannot gain new ones", async t => {
  const { opts, file, register } = setup(t);
  const id = await register();
  await protectVersion(project, id, "proposal:old", opts);
  const disk = JSON.parse(readFileSync(file, "utf8"));
  disk.versions[0].status = "missing";
  writeFileSync(file, JSON.stringify(disk));
  await assert.rejects(protectVersion(project, id, "proposal:new", opts), { code: "VERSION_NOT_READY" });
  await unprotectVersion(project, id, "proposal:old", opts);
  assert.deepEqual(getVersion(project, id, opts).protectedBy, []);
});

test("a build that went missing after pinning can still be unpinned", async t => {
  const { opts, file, register } = setup(t);
  const id = await register();
  await pinJudgingSession(project, id, opts);
  const disk = JSON.parse(readFileSync(file, "utf8"));
  disk.versions[0].status = "missing";
  writeFileSync(file, JSON.stringify(disk));
  const session = await unpinJudgingSession(project, opts);
  assert.equal(session.pinnedVersionId, null);
  assert.equal(session.lastPlayedVersionId, id);
  assert.equal(getVersion(project, id, opts).lastPlayedAt, session.lastPlayedAt);
});

test("a project symlink cannot redirect storage outside the registry", async t => {
  const { opts, file, register } = setup(t);
  mkdirSync(path.dirname(path.dirname(file)));
  symlinkSync(opts.homeDir, path.dirname(file), "junction");
  await assert.rejects(register(), { code: "INVALID_STORE_PATH" });
});
