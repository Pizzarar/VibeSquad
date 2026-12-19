import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import test from "node:test";
import { getEvidence } from "../server/evidence.mjs";
import {
  MAX_MOCK_BYTES, addMockVersion, createMock, getMock, isValidMockId, listMockVersions,
} from "../server/mock-artifacts.mjs";

const tmpRoot = process.env.VS_TEST_TMPDIR || path.join(homedir(), ".cache", "vs-test-tmp");
function setup() {
  mkdirSync(tmpRoot, { recursive: true });
  const homeDir = mkdtempSync(path.join(tmpRoot, "mock-artifacts-"));
  return { project: "demo", opts: { homeDir }, homeDir };
}
const rejects = (p, code) => assert.rejects(p, e => e.code === code);

test("create v1 registers evidence and stores under scratch", async () => {
  const { project, opts, homeDir } = setup();
  const v1 = await createMock(project, "<h1>one</h1>", { title: "T" }, opts);
  assert.equal(v1.version, 1);
  assert.ok(isValidMockId(v1.artifactId));
  assert.ok(v1.file.startsWith(path.join(homeDir, "scratch", project, "mock-artifacts", v1.artifactId)));
  const ev = getEvidence(project, v1.evidenceId, opts);
  assert.equal(ev.objectRef, `mock:${v1.artifactId}`);
  assert.equal(ev.kind, "playable");
  assert.equal(getMock(project, v1.artifactId, 1, opts).html, "<h1>one</h1>");
});

test("v2, list order, get old and latest version", async () => {
  const { project, opts } = setup();
  const v1 = await createMock(project, "<p>a</p>", {}, opts);
  const v2 = await addMockVersion(project, v1.artifactId, "<p>b</p>", {}, opts);
  const v3 = await addMockVersion(project, v1.artifactId, "<p>c</p>", {}, opts);
  assert.deepEqual([v2.version, v3.version], [2, 3]);
  assert.deepEqual(listMockVersions(project, v1.artifactId, opts).map(v => v.version), [1, 2, 3]);
  assert.equal(getMock(project, v1.artifactId, 1, opts).html, "<p>a</p>");
  assert.equal(getMock(project, v1.artifactId, undefined, opts).html, "<p>c</p>");
  assert.equal(getMock(project, v1.artifactId, 9, opts), null);
});

test("concurrent adds get distinct versions", async () => {
  const { project, opts } = setup();
  const v1 = await createMock(project, "<p>a</p>", {}, opts);
  const rs = await Promise.all([1, 2, 3, 4].map(i => addMockVersion(project, v1.artifactId, `<p>${i}</p>`, {}, opts)));
  assert.deepEqual(rs.map(r => r.version).sort(), [2, 3, 4, 5]);
});

test("oversize, binary, non-string and empty are rejected and leave nothing", async () => {
  const { project, opts, homeDir } = setup();
  await rejects(createMock(project, "x".repeat(MAX_MOCK_BYTES + 1), {}, opts), "MOCK_TOO_LARGE");
  await rejects(createMock(project, "<p>\0</p>", {}, opts), "BINARY_CONTENT");
  await rejects(createMock(project, Buffer.from("<p>"), {}, opts), "INVALID_CONTENT");
  await rejects(createMock(project, null, {}, opts), "INVALID_CONTENT");
  await rejects(createMock(project, "", {}, opts), "INVALID_CONTENT");
  const ok = await createMock(project, "x".repeat(MAX_MOCK_BYTES), {}, opts);
  assert.equal(ok.bytes, MAX_MOCK_BYTES);
  await rejects(addMockVersion(project, ok.artifactId, "y".repeat(MAX_MOCK_BYTES + 1), {}, opts), "MOCK_TOO_LARGE");
  assert.equal(listMockVersions(project, ok.artifactId, opts).length, 1);
  assert.equal(readdirSync(path.join(homeDir, "scratch", project, "mock-artifacts")).length, 1);
});

test("bad ids and path traversal rejected", async () => {
  const { project, opts } = setup();
  for (const bad of ["", "x", "../etc", "mock_abc123_aaaaaa/../x", "mock_../../_aaaaaa", "..", "mock_abc123_AAAAAA", 5, null]) {
    await rejects(addMockVersion(project, bad, "<p>", {}, opts), "INVALID_MOCK_ID");
    assert.throws(() => getMock(project, bad, 1, opts), e => e.code === "INVALID_MOCK_ID");
    assert.throws(() => listMockVersions(project, bad, opts), e => e.code === "INVALID_MOCK_ID");
  }
  for (const bad of ["../x", "a/b", "", "..", null]) {
    await rejects(createMock(bad, "<p>", {}, opts), "INVALID_PROJECT");
  }
  await rejects(addMockVersion(project, "mock_abc123_aaaaaa", "<p>", {}, opts), "MOCK_NOT_FOUND");
  const made = await createMock(project, "<p>", {}, opts);
  assert.throws(() => getMock(project, made.artifactId, 1.5, opts), e => e.code === "INVALID_VERSION");
});
