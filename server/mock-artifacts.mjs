// Single-file HTML mock artifacts: versioned, stored in a per-artifact scratch dir,
// each version registered through the evidence API (server/evidence.mjs).
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { getEvidence, listEvidence, registerEvidence } from "./evidence.mjs";

export const MAX_MOCK_BYTES = 512 * 1024;
const ID_RE = /^mock_[a-z0-9]{6,12}_[a-f0-9]{6}$/;
const PROJECT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export class MockArtifactError extends Error {
  constructor(code, message) { super(message); this.code = code; this.name = "MockArtifactError"; }
}
const fail = (code, msg) => { throw new MockArtifactError(code, msg); };

export const isValidMockId = id => typeof id === "string" && ID_RE.test(id);

function homeOf(options) {
  return path.resolve(options?.homeDir || options?.baseDir || process.env.VIBESQUAD_HOME || path.join(homedir(), ".vibesquad"));
}
// Managed scratch root (R19): <home>/scratch/<project>/mock-artifacts/<id>/
function artifactDir(project, id, options) {
  if (typeof project !== "string" || !PROJECT_RE.test(project) || project.includes("..")) fail("INVALID_PROJECT", "Invalid project slug");
  if (!isValidMockId(id)) fail("INVALID_MOCK_ID", "Invalid mock artifact id");
  const base = path.resolve(options?.scratchDir || path.join(homeOf(options), "scratch", project, "mock-artifacts"));
  const dir = path.resolve(base, id);
  if (path.dirname(dir) !== base) fail("INVALID_MOCK_ID", "Artifact escapes scratch root");
  return dir;
}

function checkHtml(html) {
  if (typeof html !== "string") fail("INVALID_CONTENT", "Mock content must be a string");
  if (!html.length) fail("INVALID_CONTENT", "Mock content is empty");
  if (html.includes("\0")) fail("BINARY_CONTENT", "Mock content must be text (NUL byte found)");
  const bytes = Buffer.byteLength(html, "utf8");
  if (bytes > MAX_MOCK_BYTES) fail("MOCK_TOO_LARGE", `Mock is ${bytes} bytes; cap is ${MAX_MOCK_BYTES}`);
  return bytes;
}

const toSummary = e => ({
  artifactId: e.meta.artifactId, version: e.meta.version, evidenceId: e.evidenceId, bytes: e.meta.bytes,
  sha256: e.meta.sha256, title: e.meta.title ?? null, createdAt: e.createdAt, file: e.uri,
});

function versionsOf(project, id, options) {
  return listEvidence(project, { objectRef: `mock:${id}` }, options)
    .filter(e => e.meta?.mockArtifact === true).map(toSummary).sort((a, b) => a.version - b.version);
}

const chains = new Map();
function serialize(key, fn) {
  const next = (chains.get(key) ?? Promise.resolve()).then(fn, fn);
  chains.set(key, next.catch(() => {}));
  return next;
}

async function addVersion(project, id, html, { title = null, createdBy = null } = {}, options) {
  const bytes = checkHtml(html);
  if (title !== null && (typeof title !== "string" || title.length > 200)) fail("INVALID_TITLE", "Invalid title");
  const dir = artifactDir(project, id, options);
  return serialize(`${project}/${id}`, async () => {
    const existing = versionsOf(project, id, options);
    const version = (existing.at(-1)?.version ?? 0) + 1;
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `v${version}.html`);
    writeFileSync(file, html, { encoding: "utf8", flag: "wx" });
    const sha256 = createHash("sha256").update(html).digest("hex");
    try {
      const rec = await registerEvidence({
        project, kind: "playable", domain: "interaction", objectRef: `mock:${id}`, uri: file,
        summary: `Mock ${id} v${version}`, createdBy,
        meta: { mockArtifact: true, artifactId: id, version, bytes, sha256, title },
      }, options);
      return toSummary(rec);
    } catch (err) {
      rmSync(file, { force: true });
      throw err;
    }
  });
}

export async function createMock(project, html, meta, options) {
  const id = `mock_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
  return addVersion(project, id, html, meta, options);
}

export async function addMockVersion(project, id, html, meta, options) {
  artifactDir(project, id, options);
  if (!versionsOf(project, id, options).length) fail("MOCK_NOT_FOUND", "Unknown mock artifact");
  return addVersion(project, id, html, meta, options);
}

/** Versions of one artifact, oldest first (v1, v2, ...). */
export function listMockVersions(project, id, options) {
  artifactDir(project, id, options);
  return versionsOf(project, id, options);
}

/** Get one version (default latest) with its HTML. Returns null when unknown. */
export function getMock(project, id, version, options) {
  artifactDir(project, id, options);
  const all = versionsOf(project, id, options);
  const found = version === undefined || version === null ? all.at(-1) : all.find(v => v.version === version);
  if (version !== undefined && version !== null && !Number.isInteger(version)) fail("INVALID_VERSION", "Version must be an integer");
  if (!found) return null;
  const evidence = getEvidence(project, found.evidenceId, options);
  return { ...found, html: readFileSync(evidence.uri, "utf8") };
}
