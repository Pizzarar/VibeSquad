// Single-file HTML mock artifacts: versioned, stored in a per-artifact scratch dir,
// each version registered through the evidence API (server/evidence.mjs).
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { listEvidence, registerEvidence } from "./evidence.mjs";
import { isValidProjectSlug } from "./playable-store.mjs";
import { validateWireframeSpec } from "./wireframe-spec.ts";
import { resolveManagedScratchRoot } from "./scratch-paths.mjs";

export const MAX_MOCK_BYTES = 512 * 1024;
const ID_RE = /^mock_[a-z0-9]{6,12}_[a-f0-9]{6}$/;

export class MockArtifactError extends Error {
  constructor(code, message) { super(message); this.code = code; this.name = "MockArtifactError"; }
}
const fail = (code, msg) => { throw new MockArtifactError(code, msg); };

export const isValidMockId = id => typeof id === "string" && ID_RE.test(id);

// Managed scratch root (R19): <scratch>/<project>/mock-artifacts/<id>/vN.html
function scratchRoot(options) {
  if (options?.scratchDir) return path.resolve(options.scratchDir);
  const home = options?.homeDir || options?.baseDir;
  return home ? path.resolve(home, "scratch") : resolveManagedScratchRoot();
}
function artifactPaths(project, id, options) {
  if (!isValidProjectSlug(project)) fail("INVALID_PROJECT", "Invalid project slug");
  if (!isValidMockId(id)) fail("INVALID_MOCK_ID", "Invalid mock artifact id");
  const projectDir = path.resolve(scratchRoot(options), project);
  const base = path.join(projectDir, "mock-artifacts");
  const dir = path.resolve(base, id);
  if (path.dirname(dir) !== base) fail("INVALID_MOCK_ID", "Artifact escapes scratch root");
  return { projectDir, base, dir };
}
const versionFile = (dir, version) => path.join(dir, `v${version}.html`);
function refuseSymlinks(entries) {
  for (const entry of entries) {
    if (lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) fail("INVALID_STORE_PATH", "Unexpected symlink in mock store");
  }
}
function artifactDir(project, id, options) {
  const { projectDir, base, dir } = artifactPaths(project, id, options);
  refuseSymlinks([projectDir, base, dir]);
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
  sha256: e.meta.sha256, title: e.meta.title ?? null, createdAt: e.createdAt, createdBy: e.createdBy ?? null, file: e.uri,
  note: typeof e.meta.note === "string" ? e.meta.note : null,
});

// Only rows whose uri is exactly the computed <artifactDir>/vN.html are trusted.
function versionsOf(project, id, options) {
  const dir = artifactDir(project, id, options);
  return listEvidence(project, { objectRef: `mock:${id}` }, options)
    .filter(e => e.meta?.mockArtifact === true && e.meta.artifactId === id
      && Number.isInteger(e.meta.version) && e.meta.version >= 1
      && typeof e.uri === "string" && e.uri === versionFile(dir, e.meta.version))
    .map(toSummary).sort((a, b) => a.version - b.version);
}

const chains = new Map();
function serialize(key, fn) {
  const next = (chains.get(key) ?? Promise.resolve()).then(fn, fn);
  chains.set(key, next.catch(() => {}));
  return next;
}

// @Dra L2: pasted/imported HTML defaults to "import", and no new version may be minted as legacy "owner".
const normalizeCreatedBy = (createdBy) => (createdBy === null || createdBy === undefined || createdBy === "owner" ? "import" : createdBy);

const MAX_NOTE = 140;
/** One short plain-text line saying what a version changed (the owner's riff). Control and bidi characters go, spaces collapse, long text is cut. null = no note. */
export function shortNote(note) {
  if (typeof note !== "string") return null;
  const line = note.slice(0, 2000).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
  if (!line) return null;
  const chars = [...line];
  return chars.length > MAX_NOTE ? `${chars.slice(0, MAX_NOTE - 1).join("").trimEnd()}…` : line;
}

// @Dra seat fix M3: `cancelled` (seat riffs only): () => true once the owner's request closed. Checked before the HTML is
// staged and again at the evidence commit boundary (inside the store lock, which a riff can wait on); an abort there commits
// no row and removes the staged file, so a closed request never saves a version.
const cancelledError = () => new MockArtifactError("SEAT_CANCELLED", "Request closed; nothing saved");
async function addVersion(project, id, html, { title = null, createdBy = "import", cancelled = null, note = null } = {}, options) {
  const origin = normalizeCreatedBy(createdBy);
  const bytes = checkHtml(html);
  const caption = shortNote(note);
  if (title !== null && (typeof title !== "string" || title.length > 200 || title.includes("\0"))) fail("INVALID_TITLE", "Invalid title");
  const dir = artifactDir(project, id, options);
  const isCancelled = () => typeof cancelled === "function" && cancelled() === true;
  return serialize(`${project}/${id}`, async () => {
    if (isCancelled()) throw cancelledError();
    const existing = versionsOf(project, id, options);
    let version = (existing.at(-1)?.version ?? 0) + 1;
    const dirExisted = lstatSync(dir, { throwIfNoEntry: false }) !== undefined;
    mkdirSync(dir, { recursive: true });
    refuseSymlinks([dir]);
    const cleanupDir = () => { if (!dirExisted) { try { rmdirSync(dir); } catch { /* not empty or gone */ } } };
    let file;
    for (;;) {
      file = versionFile(dir, version);
      refuseSymlinks([file]);
      try {
        writeFileSync(file, html, { encoding: "utf8", flag: "wx" });
        break;
      } catch (err) {
        if (err.code === "EEXIST") { version += 1; continue; } // leftover with no evidence row: take next free
        cleanupDir();
        throw err;
      }
    }
    const sha256 = createHash("sha256").update(html).digest("hex");
    try {
      const rec = await registerEvidence({
        project, kind: "playable", domain: "interaction", objectRef: `mock:${id}`, uri: file,
        summary: `Mock ${id} v${version}`, createdBy: origin,
        meta: { mockArtifact: true, artifactId: id, version, bytes, sha256, title, ...(caption ? { note: caption } : {}) },
      }, cancelled === null ? options : { ...options, beforeCommit: () => { if (isCancelled()) throw cancelledError(); } });
      return toSummary(rec);
    } catch (err) {
      rmSync(file, { force: true });
      cleanupDir();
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
  const file = versionFile(artifactDir(project, id, options), found.version);
  refuseSymlinks([file]);
  return { ...found, html: readFileSync(file, "utf8") };
}

export const MAX_PIN_BYTES = 64 * 1024;
/** M3b1: write a pinned layout-spec stub next to the versions as pin-v<N>.json. Returns { file, version }. */
export function writeMockPin(project, id, version, spec, options) {
  const dir = artifactDir(project, id, options);
  if (!Number.isInteger(version) || version < 1) fail("INVALID_VERSION", "Version must be a positive integer");
  if (!versionsOf(project, id, options).some(v => v.version === version)) fail("MOCK_NOT_FOUND", "Unknown mock artifact or version");
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) fail("INVALID_CONTENT", "Pin spec must be an object");
  // Size cap first: never walk an oversized object with the validator.
  const text = JSON.stringify(spec, null, 2);
  if (Buffer.byteLength(text, "utf8") > MAX_PIN_BYTES) fail("MOCK_TOO_LARGE", "Pin spec too large");
  const check = validateWireframeSpec(spec);
  if (!check.ok) fail("INVALID_SPEC", `Pin spec is not a valid wireframeSpec: ${check.errors.slice(0, 5).join("; ")}`);
  const file = path.join(dir, `pin-v${version}.json`);
  refuseSymlinks([file]);
  // @Dra M3b fix L3: never write through the pin path. Exclusive-create a temp file in the verified dir ("wx" fails on any
  // existing entry, a planted symlink included), then rename it over the pin: rename replaces a symlink swapped in after the
  // check instead of following it, so the write cannot land outside the store.
  // @Dra M3b fix2 L2, accepted residual (review rn-f617906de6c8 L2, not fixed): refuseSymlinks([dir]) and the writeFileSync /
  // renameSync below each resolve `dir` by PATH, not by an open directory handle. A local process running as the same uid
  // with write access to the store's parent directories (<scratch>/<project>/mock-artifacts/<id>, see artifactPaths) can
  // swap `dir` (or a parent) for a symlink between the check and the write, so the temp file and the pin land wherever that
  // link points. Node has no openat/renameat, and such a process can already write any file this uid owns (same-user is
  // the accepted limit, SECURITY.md), so the race adds no new capability. The final filename itself is covered: "wx" + rename never follows a link.
  refuseSymlinks([dir]);
  const tmp = path.join(dir, `.pin-v${version}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, text, { encoding: "utf8", flag: "wx" });
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  return { file, version };
}
