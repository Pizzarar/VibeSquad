// Per-project UI pack store: reads captured screen manifests, HTML snapshots, and PNG thumbnails
// from <scratch>/.ui-pack/<project>/ outside git, treating all manifest entries as untrusted paths.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { MAX_MOCK_BYTES, MockArtifactError } from "./mock-artifacts.mjs";
import { isValidProjectSlug } from "./playable-store.mjs";
import { resolveManagedScratchRoot } from "./scratch-paths.mjs";

export const UI_PACK_DIR = ".ui-pack";
export const MAX_MANIFEST_BYTES = 256 * 1024;
export const MAX_PNG_BYTES = 8 * 1024 * 1024;
const ENTRY_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
const SCREEN_ID_RE = /^[a-z][a-z0-9-]{0,63}$/;

const fail = (code, msg) => { throw new MockArtifactError(code, msg); };

export function uiPackScratchRoot(options) {
  if (options?.scratchDir) return path.resolve(options.scratchDir);
  const home = options?.homeDir || options?.baseDir;
  if (home) return path.resolve(home, "scratch");
  if (process.env.VIBESQUAD_SCRATCH_DIR) return resolveManagedScratchRoot();
  if (process.env.VIBESQUAD_HOME) return path.resolve(process.env.VIBESQUAD_HOME, "scratch");
  return resolveManagedScratchRoot();
}

function refuseSymlinks(entries) {
  for (const entry of entries) {
    if (lstatSync(entry, { throwIfNoEntry: false })?.isSymbolicLink()) {
      fail("INVALID_STORE_PATH", "Unexpected symlink in ui-pack store");
    }
  }
}

export function uiPackDir(project, options) {
  if (!isValidProjectSlug(project)) fail("INVALID_PROJECT", "Invalid project slug");
  const root = uiPackScratchRoot(options);
  const base = path.join(root, UI_PACK_DIR);
  const dir = path.resolve(base, project);
  if (path.dirname(dir) !== base) fail("INVALID_PROJECT", "Invalid project slug");
  refuseSymlinks([root, base, dir]);
  return dir;
}

function assertInsideRealDir(dir, target) {
  const realDir = realpathSync(dir);
  const realTarget = realpathSync(target);
  if (realTarget !== realDir && !realTarget.startsWith(realDir + path.sep)) {
    fail("INVALID_STORE_PATH", "Path escapes ui-pack directory");
  }
}

function resolveSafePackFile(dir, relPath, { maxBytes, kind }) {
  if (typeof relPath !== "string" || !relPath.length || relPath.includes("\0")) {
    fail("INVALID_STORE_PATH", `Invalid ${kind} file path`);
  }
  if (path.isAbsolute(relPath) || relPath.startsWith("\\")) {
    fail("INVALID_STORE_PATH", `Absolute ${kind} path is not allowed`);
  }
  const parts = relPath.split(/[/\\]/);
  if (parts.some(p => !p || p === "." || p === "..")) {
    fail("INVALID_STORE_PATH", `Path traversal in ${kind} path is not allowed`);
  }
  const resolved = path.resolve(dir, ...parts);
  if (!resolved.startsWith(dir + path.sep)) {
    fail("INVALID_STORE_PATH", `Path escapes ui-pack directory`);
  }
  let cur = dir;
  for (const part of parts) {
    cur = path.join(cur, part);
    refuseSymlinks([cur]);
  }
  const st = lstatSync(resolved, { throwIfNoEntry: false });
  if (!st) fail("SCREEN_NOT_FOUND", `Missing ${kind} file`);
  if (st.isSymbolicLink() || !st.isFile()) fail("INVALID_STORE_PATH", `Invalid ${kind} file`);
  if (st.size > maxBytes) fail("MOCK_TOO_LARGE", `${kind} file exceeds size cap (${st.size} > ${maxBytes})`);
  assertInsideRealDir(dir, resolved);
  return resolved;
}

function validateEntry(raw) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    fail("INVALID_MANIFEST", "Invalid ui-pack screen entry");
  }
  const { id, screenId, name, theme, capturedAt, htmlFile, pngFile } = raw;
  if (typeof id !== "string" || !ENTRY_ID_RE.test(id)) fail("INVALID_MANIFEST", "Invalid screen entry id");
  const resolvedScreenId = screenId ?? id.toLowerCase().replace(/[^a-z0-9-]/g, "-");
  if (typeof resolvedScreenId !== "string" || !SCREEN_ID_RE.test(resolvedScreenId)) {
    fail("INVALID_MANIFEST", "Invalid screenId in manifest");
  }
  if (typeof name !== "string" || !name.trim() || name.length > 120 || name.includes("\0")) {
    fail("INVALID_MANIFEST", "Invalid screen name in manifest");
  }
  if (theme !== "dark" && theme !== "light") fail("INVALID_MANIFEST", "Invalid screen theme in manifest");
  if (typeof capturedAt !== "string" || !capturedAt.trim() || capturedAt.length > 64 || Number.isNaN(Date.parse(capturedAt))) {
    fail("INVALID_MANIFEST", "Invalid capturedAt in manifest");
  }
  if (typeof htmlFile !== "string" || !htmlFile.trim() || typeof pngFile !== "string" || !pngFile.trim()) {
    fail("INVALID_MANIFEST", "Missing htmlFile or pngFile in manifest");
  }
  return { id, screenId: resolvedScreenId, name: name.trim(), theme, capturedAt, htmlFile, pngFile };
}

function readManifest(project, options) {
  const dir = uiPackDir(project, options);
  const manifestPath = path.join(dir, "manifest.json");
  const st = lstatSync(manifestPath, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isFile()) fail("INVALID_STORE_PATH", "Invalid ui-pack manifest path");
  if (st.size > MAX_MANIFEST_BYTES) fail("MOCK_TOO_LARGE", "Manifest exceeds size cap");
  assertInsideRealDir(dir, manifestPath);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch {
    fail("INVALID_MANIFEST", "Malformed ui-pack manifest JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || !Array.isArray(parsed.screens)) {
    fail("INVALID_MANIFEST", "Invalid ui-pack manifest structure");
  }
  return { dir, screens: parsed.screens.map(validateEntry) };
}

export function listUiPackScreens(project, options) {
  const manifest = readManifest(project, options);
  if (!manifest) return [];
  return manifest.screens.map(({ id, screenId, name, theme, capturedAt }) => ({
    id, screenId, name, theme, capturedAt,
  }));
}

function findScreenEntry(project, id, options) {
  if (typeof id !== "string" || !ENTRY_ID_RE.test(id)) fail("INVALID_SCREEN_ID", "Invalid screen id");
  const manifest = readManifest(project, options);
  if (!manifest) fail("SCREEN_NOT_FOUND", "No captured screens found");
  const entry = manifest.screens.find(s => s.id === id);
  if (!entry) fail("SCREEN_NOT_FOUND", "Unknown captured screen");
  return { dir: manifest.dir, entry };
}

export function readUiPackScreenHtml(project, id, options) {
  const { dir, entry } = findScreenEntry(project, id, options);
  const file = resolveSafePackFile(dir, entry.htmlFile, { maxBytes: MAX_MOCK_BYTES, kind: "html" });
  const html = readFileSync(file, "utf8");
  if (!html.length || html.includes("\0")) fail("INVALID_CONTENT", "Invalid screen HTML");
  if (Buffer.byteLength(html, "utf8") > MAX_MOCK_BYTES) fail("MOCK_TOO_LARGE", "Screen HTML exceeds size cap");
  return { entry, html };
}

export function readUiPackScreenPng(project, id, options) {
  const { dir, entry } = findScreenEntry(project, id, options);
  const file = resolveSafePackFile(dir, entry.pngFile, { maxBytes: MAX_PNG_BYTES, kind: "png" });
  return { entry, buffer: readFileSync(file) };
}
