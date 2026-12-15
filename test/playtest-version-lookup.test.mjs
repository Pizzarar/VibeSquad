import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveVersionIdByCommit } from "../server/playtest-version-lookup.mjs";

const tempRoot = join(homedir(), ".cache", "vs-test-tmp", "pto-u1");
const commit = "abcdef0123456789abcdef0123456789abcdef01";
const ready = { versionId: "pv_first_abcdef", commit, status: "ready", createdAt: "2026-12-14T00:00:00Z" };

function fixture(t) {
  mkdirSync(tempRoot, { recursive: true });
  const home = mkdtempSync(join(tempRoot, "version-lookup-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const projectDir = join(home, "playable-versions", "test-project");
  mkdirSync(projectDir, { recursive: true });
  const file = join(projectDir, "versions.json");
  return {
    home,
    file,
    writeVersions: (versions) => writeFileSync(file, JSON.stringify({ schemaVersion: 1, versions })),
    resolve: (hash = commit) => resolveVersionIdByCommit(home, "test-project", hash),
  };
}

test("matches a full commit or a lowercase commit prefix", async (t) => {
  const { writeVersions, resolve } = fixture(t);
  writeVersions([ready]);
  assert.equal(await resolve(), ready.versionId);
  assert.equal(await resolve(commit.slice(0, 7)), ready.versionId);
  assert.equal(await resolve("1111111"), null);
});

test("picks the newest ready match with a valid version ID", async (t) => {
  const { writeVersions, resolve } = fixture(t);
  const newest = { ...ready, versionId: "pv_newest_abcdef", createdAt: "2026-12-14T01:00:00Z" };
  writeVersions([
    { ...newest, versionId: "pv_pruned_abcdef", createdAt: "2026-12-15T00:00:00Z", status: "pruned" },
    newest,
    ready,
    { ...newest, versionId: "bad-id", createdAt: "2026-12-16T00:00:00Z" },
  ]);
  assert.equal(await resolve(), newest.versionId);
});

test("rejects unsafe project slugs and invalid hashes", async (t) => {
  const { home, writeVersions, resolve } = fixture(t);
  writeVersions([ready]);
  for (const project of ["", ".", "..", "../test-project", "./test-project", "test-project/.", "a\\b"]) {
    assert.equal(await resolveVersionIdByCommit(home, project, commit), null, project);
  }
  for (const hash of [null, 1234567, "abcdef", commit + "0", "ABCDEF0", "abcdefg"]) {
    assert.equal(await resolve(hash), null, String(hash));
  }
});

test("returns null for missing, malformed, or unreadable version data", async (t) => {
  const { file, resolve } = fixture(t);
  assert.equal(await resolve(), null);
  writeFileSync(file, "{broken");
  assert.equal(await resolve(), null);
  writeFileSync(file, JSON.stringify({ schemaVersion: 2, versions: [ready] }));
  assert.equal(await resolve(), null);
  rmSync(file);
  mkdirSync(file);
  assert.equal(await resolve(), null);
});
