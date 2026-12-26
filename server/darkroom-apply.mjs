import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, posix, resolve } from "node:path";
import {
  darkroomHome, openFile, recordGeneratedPromotion, resetDarkroomCache, safeMedia, safeProject, sourceRoot,
} from "./darkroom-assets.mjs";
import { confineReq } from "./file-search.mjs";
import { defaultGit, resolveWorktreeBase } from "./team-worktrees.mjs";

const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const DEFAULT_GIT_TIMEOUT_MS = 15_000;
const PICTURE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg"]);
const BLOCKED_TARGET_SEGMENTS = new Set([".git", ".gitmodules", ".trash", ".registry"]);

const GIT_ENV_ALLOWLIST = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "TZ",
  "XDG_CONFIG_HOME",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMDATA",
]);

const SAFE_GIT_ENV = Object.freeze({
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  SSH_ASKPASS: "",
  GCM_INTERACTIVE: "never",
  GIT_NO_LAZY_FETCH: "1",
  GIT_NO_REPLACE_OBJECTS: "1",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_ALLOW_PROTOCOL: "",
  LC_ALL: "C",
});

const MIN_GIT_VERSION = [2, 40];

function buildSafeGitEnv(sourceEnv = process.env, extraEnv = {}) {
  const out = {};
  if (sourceEnv && typeof sourceEnv === "object") {
    for (const [key, value] of Object.entries(sourceEnv)) {
      if (value === undefined) continue;
      if (GIT_ENV_ALLOWLIST.has(key.toUpperCase())) {
        out[key] = value;
      }
    }
  }
  return { ...out, ...SAFE_GIT_ENV, ...extraEnv };
}

const inflight = new Map();

class ApplyError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function isPicturePath(path) {
  return typeof path === "string" && PICTURE_EXTS.has(extname(path).toLowerCase());
}

export function validateTargetPath(targetPath) {
  if (typeof targetPath !== "string" || !targetPath) {
    throw new ApplyError(400, "targetPath is required");
  }
  if (targetPath.includes("\\") || targetPath.startsWith("/") || targetPath.endsWith("/")) {
    throw new ApplyError(400, "Invalid targetPath");
  }
  const segments = targetPath.split("/");
  if (!segments.length) throw new ApplyError(400, "Invalid targetPath");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") throw new ApplyError(400, "Invalid targetPath segment");
    if (/[/\\:\p{Cc}]/u.test(seg) || /[. ]$/.test(seg)) throw new ApplyError(400, "Invalid targetPath segment");
    if (BLOCKED_TARGET_SEGMENTS.has(seg.toLowerCase())) {
      throw new ApplyError(403, `Target path segment '${seg}' is not allowed`);
    }
  }
  if (!isPicturePath(targetPath)) {
    throw new ApplyError(400, "Target path must be a supported picture file type");
  }
  return segments;
}

function isSvgBuffer(buf) {
  if (!buf.length || buf.includes(0x00)) return false;
  const text = buf.subarray(0, Math.min(buf.length, 64 * 1024)).toString("utf8");
  // Strip UTF-8 BOM, whitespace, XML prolog, comments, and DOCTYPE declarations.
  let s = text.replace(/^\uFEFF/, "").trimStart();
  let changed = true;
  while (changed) {
    changed = false;
    if (s.startsWith("<?")) {
      const end = s.indexOf("?>");
      if (end < 0) return false;
      s = s.slice(end + 2).trimStart();
      changed = true;
    } else if (s.startsWith("<!--")) {
      const end = s.indexOf("-->");
      if (end < 0) return false;
      s = s.slice(end + 3).trimStart();
      changed = true;
    } else if (/^<!doctype\b/i.test(s)) {
      const end = s.indexOf(">");
      if (end < 0) return false;
      s = s.slice(end + 1).trimStart();
      changed = true;
    }
  }
  return /^<svg(?=[\s>/])/i.test(s);
}

/** Verify that raw file bytes match the magic signature for the given picture extension. */
export function matchesPictureBytes(buf, ext) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  const e = ext.toLowerCase();
  switch (e) {
    case ".png":
      return (
        buf.length >= 24 &&
        buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
        buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a &&
        buf.subarray(12, 16).toString("ascii") === "IHDR" &&
        buf.readUInt32BE(16) > 0 && buf.readUInt32BE(20) > 0
      );
    case ".jpg":
    case ".jpeg":
      return buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    case ".gif": {
      if (buf.length < 10) return false;
      const hdr = buf.subarray(0, 6).toString("ascii");
      return hdr === "GIF87a" || hdr === "GIF89a";
    }
    case ".webp":
      return (
        buf.length >= 16 &&
        buf.subarray(0, 4).toString("ascii") === "RIFF" &&
        buf.subarray(8, 12).toString("ascii") === "WEBP"
      );
    case ".bmp":
      return buf.length >= 26 && buf[0] === 0x42 && buf[1] === 0x4d;
    case ".ico":
      return (
        buf.length >= 22 &&
        buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00 &&
        buf.readUInt16LE(4) >= 1
      );
    case ".svg":
      return isSvgBuffer(buf);
    default:
      return false;
  }
}

function parseJpegDimensions(buf) {
  let offset = 2;
  while (offset + 4 <= buf.length) {
    if (buf[offset] !== 0xff) return null;
    while (offset < buf.length && buf[offset] === 0xff) offset++;
    if (offset >= buf.length) return null;
    const marker = buf[offset++];
    if (marker === 0xd9 || marker === 0xda) return null; // EOI or SOS
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
    if (offset + 2 > buf.length) return null;
    const len = buf.readUInt16BE(offset);
    if (len < 2 || offset + len > buf.length) return null;
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && len >= 7) {
      const height = buf.readUInt16BE(offset + 3);
      const width = buf.readUInt16BE(offset + 5);
      return width > 0 && height > 0 ? { width, height } : null;
    }
    offset += len;
  }
  return null;
}

function parseWebpDimensions(buf) {
  if (buf.length < 30) return null;
  const chunk = buf.subarray(12, 16).toString("ascii");
  if (chunk === "VP8 " && buf.length >= 30 && buf[23] === 0x9d && buf[24] === 0x01 && buf[25] === 0x2a) {
    const width = buf.readUInt16LE(26) & 0x3fff;
    const height = buf.readUInt16LE(28) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  if (chunk === "VP8L" && buf.length >= 25 && buf[20] === 0x2f) {
    const bits = buf.readUInt32LE(21);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  if (chunk === "VP8X" && buf.length >= 30) {
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return { width, height };
  }
  return null;
}

function parseSvgDimensions(buf) {
  const head = buf.subarray(0, Math.min(buf.length, 16 * 1024)).toString("utf8");
  const tag = head.match(/<svg\b[^>]*>/i)?.[0];
  if (!tag) return null;
  const wAttr = tag.match(/\bwidth\s*=\s*["']\s*([0-9]+(?:\.[0-9]+)?)(?:px)?\s*["']/i)?.[1];
  const hAttr = tag.match(/\bheight\s*=\s*["']\s*([0-9]+(?:\.[0-9]+)?)(?:px)?\s*["']/i)?.[1];
  if (wAttr && hAttr) {
    const width = Math.round(Number(wAttr));
    const height = Math.round(Number(hAttr));
    if (width > 0 && height > 0) return { width, height };
  }
  const vb = tag.match(/\bviewBox\s*=\s*["']\s*[-0-9.]+\s+[-0-9.]+\s+([0-9]+(?:\.[0-9]+)?)\s+([0-9]+(?:\.[0-9]+)?)\s*["']/i);
  if (vb) {
    const width = Math.round(Number(vb[1]));
    const height = Math.round(Number(vb[2]));
    if (width > 0 && height > 0) return { width, height };
  }
  return null;
}

/** Parse { width, height } in pixels from picture bytes, or null if unavailable. */
export function parseImageDimensions(buf, ext) {
  if (!Buffer.isBuffer(buf) || !buf.length) return null;
  switch (ext.toLowerCase()) {
    case ".png":
      if (buf.length < 24 || buf.subarray(12, 16).toString("ascii") !== "IHDR") return null;
      return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    case ".gif":
      if (buf.length < 10) return null;
      return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    case ".bmp": {
      if (buf.length < 26) return null;
      const dibSize = buf.readUInt32LE(14);
      if (dibSize === 12 && buf.length >= 22) {
        return { width: buf.readUInt16LE(18), height: buf.readUInt16LE(20) };
      }
      const width = buf.readInt32LE(18);
      const height = Math.abs(buf.readInt32LE(22));
      return width > 0 && height > 0 ? { width, height } : null;
    }
    case ".jpg":
    case ".jpeg":
      return parseJpegDimensions(buf);
    case ".webp":
      return parseWebpDimensions(buf);
    case ".ico": {
      if (buf.length < 22) return null;
      const count = buf.readUInt16LE(4);
      let best = null;
      for (let i = 0; i < count && 6 + (i + 1) * 16 <= buf.length; i++) {
        const off = 6 + i * 16;
        const width = buf[off] || 256;
        const height = buf[off + 1] || 256;
        if (!best || width * height > best.width * best.height) best = { width, height };
      }
      return best;
    }
    case ".svg":
      return parseSvgDimensions(buf);
    default:
      return null;
  }
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function makeSafeGit(git, defaultTimeoutMs, sourceEnv) {
  const nullDev = process.platform === "win32" ? "NUL" : "/dev/null";
  // Command-line -c overrides take precedence over repo config, include.path/includeIf.*, and config.worktree.
  // Remaining keys cannot run a program or redirect writes here:
  // - core.worktree: plumbing never reads/writes the working tree, and resolveAndVerifyRepo asserts toplevel === repoRoot.
  // - filter.*: hash-object --no-filters, read-tree (no checkout), update-index --cacheinfo, write-tree, commit-tree,
  //   and update-ref never invoke filter drivers; check-attr --source=<commit> refuses filtered target paths.
  // - gpg.* / diff.textconv / alias.*: commit.gpgsign=false and tag.gpgsign=false (no -S), diff-tree uses --name-only,
  //   and only built-in plumbing subcommands are called (aliases never expand over builtins).
  // - commit.template / commit.cleanup: commit-tree takes -m directly and never opens an editor.
  // - core.sharedRepository / core.*LockTimeout: only affect permissions or lock waits inside the verified git dir.
  // - include.path / extensions.worktreeConfig: cannot override the -c keys below; user.name/email are read as strings only.
  const prefixArgs = [
    "-c", `core.hooksPath=${nullDev}`,
    "-c", `core.attributesFile=${nullDev}`,
    "-c", `core.excludesFile=${nullDev}`,
    "-c", "core.logAllRefUpdates=false",
    "-c", "core.pager=",
    "-c", "core.editor=false",
    "-c", "commit.gpgsign=false",
    "-c", "tag.gpgsign=false",
    "-c", "credential.helper=",
    "-c", "core.autocrlf=false",
    "-c", "core.fsmonitor=false",
    "-c", "core.sshCommand=",
    "-c", "protocol.allow=never",
    "-c", "gc.auto=0",
    "-c", "maintenance.auto=false",
    "-c", "diff.external=",
  ];
  return (args, cwd, opts = {}) =>
    git([...prefixArgs, ...args], cwd, {
      ...opts,
      timeoutMs: opts.timeoutMs ?? defaultTimeoutMs,
      replaceEnv: true,
      env: buildSafeGitEnv(sourceEnv, opts.env),
    });
}

function tryGit(safeGit, args, cwd, opts) {
  try {
    return safeGit(args, cwd, opts);
  } catch {
    return null;
  }
}

function parseLsTreeZ(out) {
  const entries = [];
  if (!out) return entries;
  for (const record of out.split("\0")) {
    if (!record) continue;
    const tab = record.indexOf("\t");
    if (tab < 0) continue;
    const [mode, type, sha] = record.slice(0, tab).split(" ");
    const path = record.slice(tab + 1);
    entries.push({ mode, type, sha, path });
  }
  return entries;
}

function isMissingObjectError(error) {
  const msg = String(error?.stderr ?? error?.message ?? "");
  return /missing (blob|tree|commit|object)|bad (tree |commit |blob )?object|not a tree object|could not (read|fetch) [0-9a-f]{40,}|unable to read (tree|blob|object)|promisor|lazy fetch|not a valid object name/i.test(msg);
}

function isRefClashError(error) {
  const msg = String(error?.stderr ?? error?.message ?? "");
  return /cannot lock ref|cannot create 'refs\/|'refs\/[^']+' exists|file exists|directory not empty/i.test(msg);
}

function assertSupportedGitVersion(safeGit, repoRoot) {
  let out = "";
  try {
    out = safeGit(["--version"], repoRoot);
  } catch {
    throw new ApplyError(500, "git is too old or unavailable: Git 2.40 or newer is required");
  }
  const m = /git version (\d+)\.(\d+)/i.exec(String(out ?? ""));
  if (!m) {
    throw new ApplyError(500, "git is too old or unavailable: Git 2.40 or newer is required");
  }
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major < MIN_GIT_VERSION[0] || (major === MIN_GIT_VERSION[0] && minor < MIN_GIT_VERSION[1])) {
    throw new ApplyError(500, `git is too old (${major}.${minor}): Git 2.40 or newer is required`);
  }
}

function assertNotSymlinkFile(filePath, message) {
  const st = lstatSync(filePath, { throwIfNoEntry: false });
  if (!st) return;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ApplyError(403, message);
  }
}

function assertNoSymlinkPath(baseDir, relParts, label) {
  for (let i = 0; i < relParts.length; i++) {
    const cur = join(baseDir, ...relParts.slice(0, i + 1));
    const isLast = i === relParts.length - 1;
    // Check lock files at each component (including when the ref itself does not exist yet).
    assertNotSymlinkFile(`${cur}.lock`, `Repository ${label} lock file is a symlink or invalid`);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw new ApplyError(403, `Repository ${label} path contains a symlink and cannot be written safely`);
    }
    if (st.isDirectory()) {
      if (realpathSync(cur) !== cur) {
        throw new ApplyError(403, `Repository ${label} directory escapes the repository`);
      }
      continue;
    }
    if (!st.isFile()) {
      throw new ApplyError(403, `Repository ${label} path contains an invalid entry`);
    }
    // A regular file at an intermediate segment (e.g. refs/heads/art) cannot redirect writes;
    // let the ref-clash check return 409 for it.
    if (!isLast) break;
  }
}

function assertNoGitRedirections(gitDirReal, commonDirReal, refName = null) {
  const dirs = gitDirReal === commonDirReal ? [commonDirReal] : [commonDirReal, gitDirReal];
  for (const dir of dirs) {
    const dirSt = lstatSync(dir, { throwIfNoEntry: false });
    if (!dirSt || dirSt.isSymbolicLink() || !dirSt.isDirectory() || realpathSync(dir) !== dir) {
      throw new ApplyError(403, "Repository git directory escapes the repository");
    }
    const objectsPath = join(dir, "objects");
    const objSt = lstatSync(objectsPath, { throwIfNoEntry: false });
    if (objSt) {
      if (objSt.isSymbolicLink() || !objSt.isDirectory() || realpathSync(objectsPath) !== objectsPath) {
        throw new ApplyError(403, "Repository objects directory escapes the repository");
      }
      // Reject symlinks on every direct entry under objects/ (fan-out folders, pack, info).
      for (const name of readdirSync(objectsPath)) {
        const entryPath = join(objectsPath, name);
        const entrySt = lstatSync(entryPath, { throwIfNoEntry: false });
        if (!entrySt) continue;
        if (entrySt.isSymbolicLink()) {
          throw new ApplyError(403, "Repository objects directory contains a symlink and cannot be written safely");
        }
        if (entrySt.isDirectory() && realpathSync(entryPath) !== entryPath) {
          throw new ApplyError(403, "Repository objects subdirectory escapes the repository");
        }
      }
      const objInfoPath = join(objectsPath, "info");
      const objInfoSt = lstatSync(objInfoPath, { throwIfNoEntry: false });
      if (objInfoSt) {
        if (objInfoSt.isSymbolicLink() || !objInfoSt.isDirectory() || realpathSync(objInfoPath) !== objInfoPath) {
          throw new ApplyError(403, "Repository objects/info directory escapes the repository");
        }
        if (
          lstatSync(join(objInfoPath, "alternates"), { throwIfNoEntry: false }) ||
          lstatSync(join(objInfoPath, "http-alternates"), { throwIfNoEntry: false })
        ) {
          throw new ApplyError(403, "Repository object alternates are not allowed");
        }
      }
    }
    const infoPath = join(dir, "info");
    const infoSt = lstatSync(infoPath, { throwIfNoEntry: false });
    if (infoSt && (infoSt.isSymbolicLink() || !infoSt.isDirectory() || realpathSync(infoPath) !== infoPath)) {
      throw new ApplyError(403, "Repository info directory is not allowed");
    }
    if (lstatSync(join(infoPath, "grafts"), { throwIfNoEntry: false })) {
      throw new ApplyError(403, "Repository grafts file is not allowed");
    }
    const shallowSt = lstatSync(join(dir, "shallow"), { throwIfNoEntry: false });
    if (shallowSt?.isSymbolicLink()) {
      throw new ApplyError(403, "Repository shallow file symlink is not allowed");
    }
    assertNotSymlinkFile(join(dir, "packed-refs"), "Repository packed-refs file is a symlink or invalid");
    assertNotSymlinkFile(join(dir, "packed-refs.lock"), "Repository packed-refs lock file is a symlink or invalid");
    const refsPath = join(dir, "refs");
    const refsSt = lstatSync(refsPath, { throwIfNoEntry: false });
    if (refsSt && (refsSt.isSymbolicLink() || !refsSt.isDirectory() || realpathSync(refsPath) !== refsPath)) {
      throw new ApplyError(403, "Repository refs directory is not allowed");
    }
    const logsPath = join(dir, "logs");
    const logsSt = lstatSync(logsPath, { throwIfNoEntry: false });
    if (logsSt && (logsSt.isSymbolicLink() || !logsSt.isDirectory() || realpathSync(logsPath) !== logsPath)) {
      throw new ApplyError(403, "Repository logs directory is not allowed");
    }
    const reftablePath = join(dir, "reftable");
    const reftableSt = lstatSync(reftablePath, { throwIfNoEntry: false });
    if (reftableSt && (reftableSt.isSymbolicLink() || !reftableSt.isDirectory() || realpathSync(reftablePath) !== reftablePath)) {
      throw new ApplyError(403, "Repository reftable directory is not allowed");
    }
  }
  const refParts = refName ? refName.split("/").filter(Boolean) : ["refs", "heads"];
  assertNoSymlinkPath(commonDirReal, refParts, "refs");
  assertNoSymlinkPath(commonDirReal, ["logs", ...refParts], "logs");
}

function assertSupportedRefFormat(safeGit, repoRoot) {
  let refFormat = "files";
  try {
    const raw = safeGit(["rev-parse", "--show-ref-format"], repoRoot).trim().toLowerCase();
    // Git < 2.45 echoes unknown flags literally with exit 0 and only supports "files".
    if (raw && raw !== "--show-ref-format") refFormat = raw;
  } catch (error) {
    const msg = String(error?.stderr ?? error?.message ?? "");
    if (!/unknown option|ambiguous argument.*--show-ref-format|usage:/i.test(msg)) {
      throw error;
    }
  }
  if (refFormat !== "files") {
    throw new ApplyError(400, `Unsupported git ref storage format '${refFormat}'; only 'files' is supported`);
  }
}

function snapshotDirIdentity(path, message) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory() || realpathSync(path) !== path) {
    throw new ApplyError(403, message);
  }
  return { dev: st.dev, ino: st.ino };
}

function assertDirIdentity(path, expected, message) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (
    !st ||
    st.isSymbolicLink() ||
    !st.isDirectory() ||
    st.dev !== expected.dev ||
    st.ino !== expected.ino ||
    realpathSync(path) !== path
  ) {
    throw new ApplyError(403, message);
  }
}

function assertRepoPinnedAndSafe(repoInfo, refName = null) {
  const dotGitSt = lstatSync(repoInfo.dotGitPath, { throwIfNoEntry: false });
  if (
    !dotGitSt ||
    dotGitSt.isSymbolicLink() ||
    dotGitSt.isDirectory() !== repoInfo.dotGitIsDir ||
    (!repoInfo.dotGitIsDir && !dotGitSt.isFile()) ||
    dotGitSt.dev !== repoInfo.dotGitId.dev ||
    dotGitSt.ino !== repoInfo.dotGitId.ino
  ) {
    throw new ApplyError(403, "Repository .git entry changed during apply and was refused");
  }
  assertDirIdentity(repoInfo.gitDirReal, repoInfo.gitDirId, "Repository git directory changed during apply and was refused");
  assertDirIdentity(repoInfo.commonDirReal, repoInfo.commonDirId, "Repository common git directory changed during apply and was refused");
  assertNoGitRedirections(repoInfo.gitDirReal, repoInfo.commonDirReal, refName);
}

function pinSafeGit(safeGit, repoInfo) {
  const pinArgs = ["--git-dir", repoInfo.gitDirReal];
  const pinEnv = {
    GIT_DIR: repoInfo.gitDirReal,
    GIT_COMMON_DIR: repoInfo.commonDirReal,
    GIT_OBJECT_DIRECTORY: join(repoInfo.commonDirReal, "objects"),
  };
  return (args, cwd, opts = {}) =>
    safeGit([...pinArgs, ...args], cwd, {
      ...opts,
      env: { ...pinEnv, ...opts.env },
    });
}

async function resolveAndVerifyRepo(safeGit, cwd, roots) {
  const repoRoot = realpathSync(cwd);
  const expectedDotGit = join(repoRoot, ".git");
  const dotGitStat = lstatSync(expectedDotGit, { throwIfNoEntry: false });
  if (!dotGitStat) {
    throw new ApplyError(400, "Project directory is not a git repository");
  }
  if (dotGitStat.isSymbolicLink()) {
    throw new ApplyError(403, "Symlinked .git entries are not allowed");
  }

  let revOut;
  try {
    revOut = safeGit(["rev-parse", "--show-toplevel", "--absolute-git-dir", "--git-common-dir"], repoRoot);
  } catch {
    throw new ApplyError(400, "Project directory is not a git repository");
  }
  const lines = String(revOut ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length < 3) {
    throw new ApplyError(400, "Project directory is not a git repository");
  }
  const [toplevelRaw, absGitDirRaw, commonDirRaw] = lines;
  let toplevelReal;
  let gitDirReal;
  let commonDirReal;
  try {
    toplevelReal = realpathSync(toplevelRaw);
    gitDirReal = realpathSync(resolve(repoRoot, absGitDirRaw));
    commonDirReal = realpathSync(resolve(repoRoot, commonDirRaw));
  } catch {
    throw new ApplyError(403, "Repository git directory is inaccessible");
  }
  if (toplevelReal !== repoRoot) {
    throw new ApplyError(400, "cwd must be the root of a git repository");
  }

  if (dotGitStat.isDirectory()) {
    if (realpathSync(expectedDotGit) !== expectedDotGit) {
      throw new ApplyError(403, "Repository .git directory escapes project folder");
    }
    if (gitDirReal !== expectedDotGit || commonDirReal !== expectedDotGit) {
      throw new ApplyError(403, "Repository git directory redirects outside project folder");
    }
    if (lstatSync(join(gitDirReal, "commondir"), { throwIfNoEntry: false })) {
      throw new ApplyError(403, "Repository commondir redirection is not allowed");
    }
    assertNoGitRedirections(gitDirReal, commonDirReal);
    assertSupportedRefFormat(safeGit, repoRoot);
    const gitDirId = snapshotDirIdentity(gitDirReal, "Repository .git directory escapes project folder");
    return {
      repoRoot,
      dotGitPath: expectedDotGit,
      dotGitIsDir: true,
      dotGitId: { dev: dotGitStat.dev, ino: dotGitStat.ino },
      gitDirReal,
      gitDirId,
      commonDirReal,
      commonDirId: gitDirId,
    };
  }

  if (!dotGitStat.isFile()) {
    throw new ApplyError(403, "Unsupported .git entry type");
  }

  const dotGitText = readFileSync(expectedDotGit, "utf8").trim();
  const gitdirMatch = /^gitdir:\s*([^\r\n]+)$/.exec(dotGitText);
  if (!gitdirMatch) {
    throw new ApplyError(403, "Invalid .git file");
  }
  let pointerTargetReal;
  try {
    pointerTargetReal = realpathSync(resolve(repoRoot, gitdirMatch[1]));
  } catch {
    throw new ApplyError(403, "Linked worktree gitdir is inaccessible");
  }
  if (pointerTargetReal !== gitDirReal) {
    throw new ApplyError(403, "Linked worktree gitdir mismatch");
  }
  const worktreesDir = join(commonDirReal, "worktrees");
  const worktreesDirSt = lstatSync(worktreesDir, { throwIfNoEntry: false });
  if (!worktreesDirSt || worktreesDirSt.isSymbolicLink() || !worktreesDirSt.isDirectory()) {
    throw new ApplyError(403, "Git file does not point to a valid linked worktree");
  }
  if (gitDirReal === commonDirReal || dirname(gitDirReal) !== worktreesDir) {
    throw new ApplyError(403, "Git file does not point to a valid linked worktree");
  }
  const commonDirFile = join(gitDirReal, "commondir");
  const commonDirFileStat = lstatSync(commonDirFile, { throwIfNoEntry: false });
  if (!commonDirFileStat || commonDirFileStat.isSymbolicLink() || !commonDirFileStat.isFile()) {
    throw new ApplyError(403, "Linked worktree commondir is invalid");
  }
  let resolvedCommonFromFile;
  try {
    resolvedCommonFromFile = realpathSync(resolve(gitDirReal, readFileSync(commonDirFile, "utf8").trim()));
  } catch {
    throw new ApplyError(403, "Linked worktree commondir is inaccessible");
  }
  if (resolvedCommonFromFile !== commonDirReal) {
    throw new ApplyError(403, "Linked worktree commondir mismatch");
  }

  const backPointerFile = join(gitDirReal, "gitdir");
  const backPointerStat = lstatSync(backPointerFile, { throwIfNoEntry: false });
  if (!backPointerStat || backPointerStat.isSymbolicLink() || !backPointerStat.isFile()) {
    throw new ApplyError(403, "Linked worktree entry is missing a valid gitdir back-pointer");
  }
  let backPointerReal;
  try {
    backPointerReal = realpathSync(resolve(gitDirReal, readFileSync(backPointerFile, "utf8").trim()));
  } catch {
    throw new ApplyError(403, "Linked worktree back-pointer is inaccessible");
  }
  if (backPointerReal !== expectedDotGit) {
    throw new ApplyError(403, "Linked worktree back-pointer does not match this folder");
  }

  const mainRepoRoot = basename(commonDirReal).toLowerCase() === ".git"
    ? dirname(commonDirReal)
    : commonDirReal;
  if (!roots) {
    throw new ApplyError(403, "Linked worktree main repository is not an allowed project root");
  }
  const mainConfined = await confineReq(mainRepoRoot, roots);
  if (mainConfined.error) {
    throw new ApplyError(403, "Linked worktree main repository is not an allowed project root");
  }
  if (basename(commonDirReal).toLowerCase() === ".git") {
    const mainDotGit = join(mainConfined.cwd, ".git");
    const mainDotGitStat = lstatSync(mainDotGit, { throwIfNoEntry: false });
    if (!mainDotGitStat || mainDotGitStat.isSymbolicLink() || !mainDotGitStat.isDirectory() || realpathSync(mainDotGit) !== commonDirReal) {
      throw new ApplyError(403, "Linked worktree main repository .git directory is invalid");
    }
  }

  assertNoGitRedirections(gitDirReal, commonDirReal);
  assertSupportedRefFormat(safeGit, repoRoot);
  const gitDirId = snapshotDirIdentity(gitDirReal, "Linked worktree git directory is invalid");
  const commonDirId = snapshotDirIdentity(commonDirReal, "Linked worktree common git directory is invalid");
  return {
    repoRoot,
    dotGitPath: expectedDotGit,
    dotGitIsDir: false,
    dotGitId: { dev: dotGitStat.dev, ino: dotGitStat.ino },
    gitDirReal,
    gitDirId,
    commonDirReal,
    commonDirId,
  };
}

/**
 * Inspect the git tree at baseCommit along targetPath to reject submodules,
 * symlinks, file/dir type conflicts, and case-only collisions, and capture
 * the existing blob SHA and file mode when replacing.
 */
function preflightGitTree(safeGit, repoRoot, baseCommit, segments) {
  let existsAtBase = false;
  let baseBlobSha = null;
  let baseMode = "100644";
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const dirPrefix = segments.slice(0, i).join("/");
    const lsArgs = dirPrefix
      ? ["ls-tree", "-z", baseCommit, "--", `${dirPrefix}/`]
      : ["ls-tree", "-z", baseCommit];
    let out;
    try {
      out = safeGit(lsArgs, repoRoot);
    } catch (error) {
      if (isMissingObjectError(error)) {
        throw new ApplyError(409, "Repository is missing a required git object; cannot apply without network access");
      }
      throw error;
    }
    const entries = parseLsTreeZ(out);
    let exact = null;
    for (const entry of entries) {
      const name = dirPrefix ? entry.path.slice(dirPrefix.length + 1) : entry.path;
      if (name === seg) {
        exact = entry;
      } else if (name.toLowerCase() === seg.toLowerCase()) {
        throw new ApplyError(409, `Target path collides by case with existing '${entry.path}'`);
      }
    }
    if (!exact) break;
    if (exact.mode === "160000") {
      throw new ApplyError(403, `Target path '${exact.path}' is inside a git submodule`);
    }
    if (exact.mode === "120000") {
      throw new ApplyError(403, `Target path '${exact.path}' traverses or targets a symlink`);
    }
    const isLast = i === segments.length - 1;
    if (!isLast && exact.type !== "tree") {
      throw new ApplyError(400, `Target parent '${exact.path}' is not a directory`);
    }
    if (isLast) {
      if (exact.type !== "blob") {
        throw new ApplyError(400, `Target path '${exact.path}' is a directory`);
      }
      if (exact.mode !== "100644" && exact.mode !== "100755") {
        throw new ApplyError(403, `Target path '${exact.path}' has unsupported git mode '${exact.mode}'`);
      }
      existsAtBase = true;
      baseBlobSha = exact.sha;
      baseMode = exact.mode;
    }
  }
  return { existsAtBase, baseBlobSha, baseMode };
}

/**
 * Check .gitattributes on baseCommit for a filter attribute on targetPath.
 * Because we commit raw bytes via plumbing without running repo filters,
 * refuse filtered paths (e.g., Git LFS) instead of committing raw bytes where
 * the repository expects filtered/pointer content.
 */
function assertNoGitFilter(safeGit, repoRoot, baseCommit, targetPath) {
  let out;
  try {
    out = safeGit(["check-attr", "-z", `--source=${baseCommit}`, "filter", "--", targetPath], repoRoot);
  } catch (error) {
    const msg = String(error?.stderr ?? error?.message ?? "");
    if (/unknown option.*source|usage:\s*git check-attr/i.test(msg)) {
      throw new ApplyError(500, "git is too old: Git 2.40 or newer is required");
    }
    if (isMissingObjectError(error)) {
      throw new ApplyError(409, "Repository is missing a required git object; cannot apply without network access");
    }
    throw error;
  }
  const parts = out.split("\0");
  const value = parts[2];
  if (value && value !== "unspecified" && value !== "unset") {
    throw new ApplyError(
      409,
      `Target path '${targetPath}' uses git filter '${value}' and cannot be applied automatically`,
    );
  }
}

/**
 * Verify that an existing branch tip is an exact, single-parent commit on baseCommit
 * whose tree diff against baseCommit touches ONLY targetPath with matching mode and bytes.
 */
function isExactAppliedCommit(safeGit, repoRoot, existingTip, baseCommit, targetPath, sourceSha, expectedMode) {
  const parentsLine = tryGit(safeGit, ["rev-list", "--parents", "-n", "1", existingTip], repoRoot)?.trim();
  if (parentsLine !== `${existingTip} ${baseCommit}`) return false;

  const diffOut = tryGit(
    safeGit,
    ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", baseCommit, existingTip],
    repoRoot,
  );
  if (diffOut === null) return false;
  const changedPaths = diffOut.split("\0").filter(Boolean);
  if (changedPaths.length !== 1 || changedPaths[0] !== targetPath) return false;

  const treeEntryOut = tryGit(safeGit, ["ls-tree", "-z", existingTip, "--", targetPath], repoRoot);
  const entries = parseLsTreeZ(treeEntryOut);
  if (entries.length !== 1 || entries[0].type !== "blob" || entries[0].mode !== expectedMode) return false;

  const existingBlob = tryGit(safeGit, ["cat-file", "blob", entries[0].sha], repoRoot, { buffer: true });
  return Boolean(existingBlob && sha256Hex(existingBlob) === sourceSha);
}

function makeApplyBranch(targetPath, baseCommit, sourceSha) {
  const stem = posix.basename(targetPath, extname(targetPath))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32) || "asset";
  const fp = createHash("sha256")
    .update(`${baseCommit}\0${targetPath}\0${sourceSha}`)
    .digest("hex")
    .slice(0, 10);
  return `art/${stem}-${fp}`;
}

/**
 * Read source image bytes from an allowed Darkroom source root.
 * Note: `project` intentionally reads any picture under the confined `cwd` so owners can
 * promote or copy art from arbitrary asset folders in their repo. Confinement is enforced by
 * `confineReq` on `cwd`, `safeMedia` (blocking `.git`, `node_modules`, `.trash`, `.registry`,
 * `manifest.json`, and traversal), `isPicturePath`, `openFile` (`O_NOFOLLOW` + dev/ino check),
 * and `matchesPictureBytes` magic-byte verification.
 */
function readSourceImage(home, cwd, project, source, sourcePath, targetExt) {
  const sourceParts = {
    generated: [home, "generated", project],
    scratch: [home, "scratch", project],
    "repo-scratch": [cwd, "scratch"],
    project: [cwd],
  }[source];
  if (!sourceParts) throw new ApplyError(400, "Invalid source");
  if (!safeMedia(sourcePath) || !isPicturePath(sourcePath)) {
    throw new ApplyError(403, "Invalid source picture path");
  }
  let opened;
  try {
    const root = sourceRoot(sourceParts);
    opened = root && openFile(root, sourcePath);
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") {
      throw new ApplyError(404, "Source picture not found");
    }
    throw new ApplyError(403, "Source picture is not accessible");
  }
  if (!opened) throw new ApplyError(403, "Source picture is not allowed");
  let bytes;
  try {
    if (opened.stat.size <= 0) throw new ApplyError(400, "Source picture is empty");
    if (opened.stat.size > MAX_IMAGE_BYTES) throw new ApplyError(413, "Source picture exceeds size limit");
    bytes = readFileSync(opened.fd);
  } finally {
    closeSync(opened.fd);
  }
  const sourceExt = extname(sourcePath).toLowerCase();
  if (!matchesPictureBytes(bytes, sourceExt) || !matchesPictureBytes(bytes, targetExt)) {
    throw new ApplyError(400, "Picture bytes do not match file extension");
  }
  return bytes;
}

function sanitizeCommitMessage(raw, targetPath) {
  if (typeof raw === "string") {
    const clean = raw.replace(/[\r\n\p{Cc}]+/gu, " ").trim().slice(0, 120);
    if (clean) return clean;
  }
  return `art: apply ${targetPath}`;
}

export async function applyDarkroomAsset({
  cwd,
  roots,
  mainRepoRoots = roots,
  project,
  source,
  path: sourcePath,
  targetPath,
  commitMessage,
  home = darkroomHome(),
  env = process.env,
  git = defaultGit,
  gitTimeoutMs = DEFAULT_GIT_TIMEOUT_MS,
  beforeUpdateRef,
}) {
  if (!safeProject(project)) throw new ApplyError(400, "Invalid project");
  const segments = validateTargetPath(targetPath);
  const targetExt = extname(targetPath).toLowerCase();
  const bytes = readSourceImage(home, cwd, project, source, sourcePath, targetExt);
  const sourceSha = sha256Hex(bytes);
  const newDimensions = parseImageDimensions(bytes, targetExt);

  const safeGit = makeSafeGit(git, gitTimeoutMs, env);
  const repoInfo = await resolveAndVerifyRepo(safeGit, cwd, mainRepoRoots);
  const { repoRoot } = repoInfo;
  const pinnedGit = pinSafeGit(safeGit, repoInfo);
  assertSupportedGitVersion(pinnedGit, repoRoot);

  const base = resolveWorktreeBase(repoRoot, { git: pinnedGit, fetch: false });
  const baseCommit = tryGit(pinnedGit, ["rev-parse", "--verify", "--quiet", `${base.baseRef}^{commit}`], repoRoot)?.trim();
  if (!baseCommit) {
    const rawBase = tryGit(pinnedGit, ["rev-parse", "--verify", "--quiet", base.baseRef], repoRoot)?.trim();
    if (rawBase) {
      throw new ApplyError(409, "Repository is missing a required git object; cannot apply without network access");
    }
    throw new ApplyError(400, "Repository has no commits on its default branch");
  }

  const { existsAtBase, baseBlobSha, baseMode } = preflightGitTree(pinnedGit, repoRoot, baseCommit, segments);
  assertNoGitFilter(pinnedGit, repoRoot, baseCommit, targetPath);

  // Read existing blob at baseCommit (if any) for idempotency & summary.
  let baseBlob = null;
  if (existsAtBase && baseBlobSha) {
    baseBlob = tryGit(pinnedGit, ["cat-file", "blob", baseBlobSha], repoRoot, { buffer: true });
    if (!baseBlob) {
      throw new ApplyError(409, "Repository is missing a required git object; cannot apply without network access");
    }
    if (sha256Hex(baseBlob) === sourceSha) {
      throw new ApplyError(409, "Target already has identical bytes on the default branch");
    }
  }
  const oldDimensions = baseBlob ? parseImageDimensions(baseBlob, targetExt) : null;
  const baseHasImport = Boolean(
    tryGit(pinnedGit, ["cat-file", "-e", `${baseCommit}:${targetPath}.import`], repoRoot) !== null,
  );
  const summary = {
    action: existsAtBase ? "replaced" : "new",
    oldDimensions,
    newDimensions,
    oldBytes: baseBlob ? baseBlob.length : null,
    newBytes: bytes.length,
    sha256: sourceSha,
    preservedImport: baseHasImport,
  };

  const branch = makeApplyBranch(targetPath, baseCommit, sourceSha);
  const refName = `refs/heads/${branch}`;
  const lockKey = `${repoRoot}\0${branch}`;

  const finishResult = async (commit, alreadyApplied) => {
    let manifestUpdated = false;
    let manifestWarning;
    if (source === "generated") {
      try {
        ({ manifestUpdated } = await recordGeneratedPromotion(home, project, sourcePath, {
          targetPath,
          branch,
          commit,
        }));
      } catch (error) {
        const prefix = alreadyApplied ? "Branch already exists" : `Committed to ${branch}`;
        manifestWarning = `${prefix}, but failed to update Darkroom manifest: ${error?.message ?? error}`;
      }
    }
    return {
      ok: true,
      branch,
      commit,
      baseBranch: base.defaultBranch,
      baseRef: base.baseRef,
      baseCommit,
      targetPath,
      alreadyApplied,
      summary,
      manifestUpdated,
      ...(manifestWarning ? { manifestWarning } : {}),
    };
  };

  const run = async () => {
    // Idempotency: if our deterministic branch already exists with the exact single-file commit & bytes, return it.
    const existingTip = tryGit(pinnedGit, ["rev-parse", "--verify", "--quiet", `${refName}^{commit}`], repoRoot)?.trim();
    if (existingTip) {
      if (isExactAppliedCommit(pinnedGit, repoRoot, existingTip, baseCommit, targetPath, sourceSha, baseMode)) {
        return await finishResult(existingTip, true);
      }
      throw new ApplyError(409, `Branch '${branch}' already exists with different content`);
    }

    // Refuse cleanly if a parent ref name already exists as a branch (e.g. refs/heads/art).
    const branchParts = branch.split("/");
    for (let i = 1; i < branchParts.length; i++) {
      const prefixBranch = branchParts.slice(0, i).join("/");
      if (tryGit(pinnedGit, ["show-ref", "--verify", "--quiet", `refs/heads/${prefixBranch}`], repoRoot) !== null) {
        throw new ApplyError(409, `Cannot create branch '${branch}' because branch '${prefixBranch}' already exists`);
      }
    }

    // Build the commit purely with git plumbing + a private temporary index.
    // No working tree is checked out, no filter.* clean/smudge/process commands run,
    // and the branch ref is created atomically only after the commit object is complete.
    const tmpDir = mkdtempSync(join(tmpdir(), "vs-darkroom-idx-"));
    const tmpIndex = join(tmpDir, "index");
    let commit = null;
    try {
      // Re-verify pinned git directories and symlink checks right before the first object write.
      assertRepoPinnedAndSafe(repoInfo, refName);
      const blobSha = pinnedGit(["hash-object", "-w", "--no-filters", "--stdin"], repoRoot, { input: bytes }).trim();
      const indexEnv = { GIT_INDEX_FILE: tmpIndex };
      pinnedGit(["read-tree", baseCommit], repoRoot, { env: indexEnv });
      pinnedGit(["update-index", "--add", "--cacheinfo", baseMode, blobSha, targetPath], repoRoot, { env: indexEnv });
      const treeSha = pinnedGit(["write-tree"], repoRoot, { env: indexEnv }).trim();

      const hasName = Boolean(tryGit(pinnedGit, ["config", "--get", "user.name"], repoRoot)?.trim());
      const hasEmail = Boolean(tryGit(pinnedGit, ["config", "--get", "user.email"], repoRoot)?.trim());
      const commitArgs = [
        ...(hasName ? [] : ["-c", "user.name=VibeSquad Darkroom"]),
        ...(hasEmail ? [] : ["-c", "user.email=darkroom@vibesquad.local"]),
        "commit-tree",
        treeSha,
        "-p",
        baseCommit,
        "-m",
        sanitizeCommitMessage(commitMessage, targetPath),
      ];
      commit = pinnedGit(commitArgs, repoRoot).trim();

      if (beforeUpdateRef) {
        await beforeUpdateRef({
          repoRoot,
          gitDir: repoInfo.gitDirReal,
          commonDir: repoInfo.commonDirReal,
          branch,
          refName,
        });
      }

      // Limit: we do not defend against another program running as the same user winning a
      // microsecond race after this last check before git update-ref writes the ref.
      assertRepoPinnedAndSafe(repoInfo, refName);
      assertSupportedRefFormat(pinnedGit, repoRoot);

      const zeroOid = "0".repeat(commit.length);
      try {
        pinnedGit(["update-ref", refName, commit, zeroOid], repoRoot);
      } catch (refError) {
        // Handle a concurrent creator racing on the same deterministic branch ref.
        const racedTip = tryGit(pinnedGit, ["rev-parse", "--verify", "--quiet", `${refName}^{commit}`], repoRoot)?.trim();
        if (racedTip) {
          if (isExactAppliedCommit(pinnedGit, repoRoot, racedTip, baseCommit, targetPath, sourceSha, baseMode)) {
            return await finishResult(racedTip, true);
          }
          throw new ApplyError(409, `Branch '${branch}' already exists with different content`);
        }
        if (isRefClashError(refError)) {
          throw new ApplyError(409, `Cannot create branch '${branch}' because a conflicting git ref already exists`);
        }
        throw refError;
      }
    } catch (error) {
      if (error instanceof ApplyError) throw error;
      if (error?.code === "ETIMEDOUT") throw new ApplyError(504, "Git operation timed out");
      if (isMissingObjectError(error)) {
        throw new ApplyError(409, "Repository is missing a required git object; cannot apply without network access");
      }
      throw new ApplyError(500, "Failed to apply picture to branch");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }

    return await finishResult(commit, false);
  };

  const existing = inflight.get(lockKey);
  if (existing) return existing;
  const promise = run().finally(() => {
    if (inflight.get(lockKey) === promise) inflight.delete(lockKey);
  });
  inflight.set(lockKey, promise);
  return promise;
}

export async function handleDarkroomApply(req, res, roots, sendJson, readBody, owner, opts = {}) {
  const fail = (status, error) => sendJson(res, status, { ok: false, error });
  if (req.method !== "POST") return fail(405, "method not allowed");
  if (!owner) return fail(403, "owner-only");
  let manifestChanged = false;
  try {
    const body = await readBody(req);
    const c = await confineReq(body?.cwd, roots);
    if (c.error) return fail(c.status ?? 400, c.error);
    const result = await applyDarkroomAsset({
      cwd: c.cwd,
      roots,
      mainRepoRoots: opts.mainRepoRoots ?? roots,
      project: body?.project,
      source: body?.source,
      path: body?.path,
      targetPath: body?.targetPath ?? body?.target,
      commitMessage: body?.commitMessage,
      home: opts.vibesquadHome ?? darkroomHome(),
      env: opts.env ?? process.env,
      git: opts.git ?? defaultGit,
      gitTimeoutMs: opts.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    });
    manifestChanged = result.manifestUpdated;
    return sendJson(res, 200, result);
  } catch (error) {
    if (error instanceof ApplyError) return fail(error.status, error.message);
    if (error?.status === 413) return fail(413, "payload too large");
    return fail(400, "Invalid Darkroom apply request");
  } finally {
    if (manifestChanged) resetDarkroomCache();
  }
}
