import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import test from "node:test";
import { getEvidence, registerEvidence } from "../server/evidence.mjs";
import { pinMockAsSpec } from "../src/mockPin.ts";
import {
  MAX_MOCK_BYTES, addMockVersion, createMock, getMock, isValidMockId, listMockVersions, writeMockPin,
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

test("addMockVersion rejects binary, empty, non-string content and bad title", async () => {
  const { project, opts } = setup();
  const v1 = await createMock(project, "<p>a</p>", {}, opts);
  await rejects(addMockVersion(project, v1.artifactId, "<p>\0</p>", {}, opts), "BINARY_CONTENT");
  await rejects(addMockVersion(project, v1.artifactId, "", {}, opts), "INVALID_CONTENT");
  await rejects(addMockVersion(project, v1.artifactId, Buffer.from("x"), {}, opts), "INVALID_CONTENT");
  await rejects(addMockVersion(project, v1.artifactId, "<p>", { title: 5 }, opts), "INVALID_TITLE");
  await rejects(addMockVersion(project, v1.artifactId, "<p>", { title: "t".repeat(201) }, opts), "INVALID_TITLE");
  assert.equal(listMockVersions(project, v1.artifactId, opts).length, 1);
});

test("trailing-dot project rejected; failed create leaves no empty dir", async () => {
  const { project, opts, homeDir } = setup();
  await rejects(createMock("demo.", "<p>", {}, opts), "INVALID_PROJECT");
  await rejects(createMock(project, "<p>", { title: 5 }, opts), "INVALID_TITLE");
  assert.ok(!existsSync(path.join(homeDir, "scratch", project, "mock-artifacts")) ||
    readdirSync(path.join(homeDir, "scratch", project, "mock-artifacts")).length === 0);
});

test("forged evidence row with ../ uri is ignored on get/list", async () => {
  const { project, opts, homeDir } = setup();
  const v1 = await createMock(project, "<p>real</p>", {}, opts);
  const secret = path.join(homeDir, "secret.html");
  writeFileSync(secret, "SECRET");
  const evil = path.join(homeDir, "scratch", project, "mock-artifacts", v1.artifactId, "..", "..", "..", "..", "secret.html");
  await registerEvidence({
    project, kind: "playable", domain: "interaction", objectRef: `mock:${v1.artifactId}`, uri: evil,
    summary: "forged", meta: { mockArtifact: true, artifactId: v1.artifactId, version: 2, bytes: 6, sha256: "x", title: null },
  }, opts);
  assert.deepEqual(listMockVersions(project, v1.artifactId, opts).map(v => v.version), [1]);
  assert.equal(getMock(project, v1.artifactId, 2, opts), null);
  assert.equal(getMock(project, v1.artifactId, undefined, opts).html, "<p>real</p>");
});

test("symlinked store paths are refused", async () => {
  const { project, opts, homeDir } = setup();
  const outside = mkdtempSync(path.join(tmpRoot, "mock-outside-"));
  mkdirSync(path.join(homeDir, "scratch", project), { recursive: true });
  symlinkSync(outside, path.join(homeDir, "scratch", project, "mock-artifacts"));
  await rejects(createMock(project, "<p>", {}, opts), "INVALID_STORE_PATH");
  assert.deepEqual(readdirSync(outside), []);
  // symlinked version file
  const s2 = setup();
  const v1 = await createMock(s2.project, "<p>a</p>", {}, s2.opts);
  const f = path.join(s2.homeDir, "scratch", s2.project, "mock-artifacts", v1.artifactId, "v1.html");
  const target = path.join(outside, "t.html");
  writeFileSync(target, "OUT");
  const { rmSync } = await import("node:fs");
  rmSync(f); symlinkSync(target, f);
  assert.throws(() => getMock(s2.project, v1.artifactId, 1, s2.opts), e => e.code === "INVALID_STORE_PATH");
});

test("leftover vN.html with no evidence row is skipped to next free version", async () => {
  const { project, opts, homeDir } = setup();
  const v1 = await createMock(project, "<p>a</p>", {}, opts);
  writeFileSync(path.join(homeDir, "scratch", project, "mock-artifacts", v1.artifactId, "v2.html"), "orphan");
  const v = await addMockVersion(project, v1.artifactId, "<p>b</p>", {}, opts);
  assert.equal(v.version, 3);
  assert.equal(getMock(project, v1.artifactId, 3, opts).html, "<p>b</p>");
});

test("L3: a symlinked pin is refused and the pin write never follows a symlink", async () => {
  const { project, opts, homeDir } = setup();
  const outside = mkdtempSync(path.join(tmpRoot, "mock-pin-outside-"));
  const target = path.join(outside, "victim.json");
  writeFileSync(target, "ORIGINAL");
  const v1 = await createMock(project, "<p>a</p>", {}, opts);
  const dir = path.join(homeDir, "scratch", project, "mock-artifacts", v1.artifactId);
  const pin = path.join(dir, "pin-v1.json");
  symlinkSync(target, pin);
  assert.throws(() => writeMockPin(project, v1.artifactId, 1, pinMockAsSpec({ artifactId: v1.artifactId, version: 1, title: "X" }), opts), e => e.code === "INVALID_STORE_PATH");
  assert.equal(readFileSync(target, "utf8"), "ORIGINAL");
  // a normal pin rewrites in place (temp + rename) and leaves no temp files behind
  rmSync(pin);
  writeMockPin(project, v1.artifactId, 1, pinMockAsSpec({ artifactId: v1.artifactId, version: 1, title: "A" }), opts);
  const r = writeMockPin(project, v1.artifactId, 1, pinMockAsSpec({ artifactId: v1.artifactId, version: 1, title: "B" }), opts);
  assert.equal(JSON.parse(readFileSync(r.file, "utf8")).root.text, "B");
  assert.equal(lstatSync(r.file).isSymbolicLink(), false);
  assert.deepEqual(readdirSync(dir).filter(f => f.endsWith(".tmp")), []);
  assert.equal(readFileSync(target, "utf8"), "ORIGINAL");
});

test("L2: createMock and addMockVersion default to createdBy import and never mint owner", async () => {
  const { project, opts } = setup();
  const v1 = await createMock(project, "<!doctype html><html><body>pasted</body></html>", {}, opts);
  assert.equal(v1.createdBy, "import");
  const v2 = await addMockVersion(project, v1.artifactId, "<p>v2</p>", { createdBy: "owner" }, opts);
  assert.equal(v2.createdBy, "import");
  const v3 = await addMockVersion(project, v1.artifactId, "<p>v3</p>", { createdBy: "seat" }, opts);
  assert.equal(v3.createdBy, "seat");
  const v4 = await createMock(project, "<p>claimed</p>", { createdBy: "owner" }, opts);
  assert.equal(v4.createdBy, "import");
  assert.deepEqual(listMockVersions(project, v1.artifactId, opts).map(v => v.createdBy), ["import", "import", "seat"]);
  // Legacy "owner" records already in evidence are still readable as-is (and fail closed in scriptsAllowed).
  const legacyFile = path.join(opts.homeDir, "scratch", project, "mock-artifacts", v1.artifactId, "v4.html");
  writeFileSync(legacyFile, "<p>legacy</p>");
  await registerEvidence({
    project, kind: "playable", domain: "interaction", objectRef: `mock:${v1.artifactId}`, uri: legacyFile,
    summary: `Mock ${v1.artifactId} v4`, createdBy: "owner",
    meta: { mockArtifact: true, artifactId: v1.artifactId, version: 4, bytes: 13, sha256: "x", title: null },
  }, opts);
  assert.equal(getMock(project, v1.artifactId, 4, opts).createdBy, "owner");
});
