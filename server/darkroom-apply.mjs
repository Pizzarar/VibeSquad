import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync,
  renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname, extname, join, posix, sep } from "node:path";
import {
  commitJson, confinedStat, darkroomHome, discardTemp, manifestFor, openFile, resetDarkroomCache,
  safeMedia, safeProject, sourceRoot, stageJson,
} from "./darkroom-assets.mjs";
import { confineReq } from "./file-search.mjs";
import { defaultGit, resolveManagedWorktreePath, resolveWorktreeBase } from "./team-worktrees.mjs";

const MAX_IMAGE_BYTES = 50 * 1024 * 1024;
const DEFAULT_GIT_TIMEOUT_MS = 15_000;
const PICTURE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg"]);
const BLOCKED_TARGET_SEGMENTS = new Set([".git", ".gitmodules", ".trash", ".registry"]);

const SAFE_GIT_ENV = Object.freeze({
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "",
  SSH_ASKPASS: "",
  GCM_INTERACTIVE: "never",
  LC_ALL: "C",
});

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

function makeSafeGit(git, defaultTimeoutMs) {
  const hooksNull = process.platform === "win32" ? "NUL" : "/dev/null";
  const prefixArgs = [
    "-c", `core.hooksPath=${hooksNull}`,
    "-c", "commit.gpgsign=false",
    "-c", "tag.gpgsign=false",
    "-c", "credential.helper=",
    "-c", "core.autocrlf=false",
    "-c", "core.fsmonitor=false",
  ];
  return (args, cwd, opts = {}) =>
    git([...prefixArgs, ...args], cwd, {
      ...opts,
      timeoutMs: opts.timeoutMs ?? defaultTimeoutMs,
      env: { ...SAFE_GIT_ENV, ...(opts.env ?? {}) },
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

/**
 * Inspect the git tree at baseCommit along targetPath to reject submodules,
 * symlinks, file/dir type conflicts, and case-only collisions before creating a worktree.
 */
function preflightGitTree(safeGit, repoRoot, baseCommit, segments) {
  let existsAtBase = false;
  let baseBlobSha = null;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const dirPrefix = segments.slice(0, i).join("/");
    const lsArgs = dirPrefix
      ? ["ls-tree", "-z", baseCommit, "--", `${dirPrefix}/`]
      : ["ls-tree", "-z", baseCommit];
    const out = safeGit(lsArgs, repoRoot);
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
      existsAtBase = true;
      baseBlobSha = exact.sha;
    }
  }
  return { existsAtBase, baseBlobSha };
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

function assertNoCaseCollisionInDir(dir, segment) {
  for (const name of readdirSync(dir)) {
    if (name !== segment && name.toLowerCase() === segment.toLowerCase()) {
      throw new ApplyError(409, `Target path collides by case with existing '${name}'`);
    }
  }
}

function writeTargetInWorktree(wtReal, segments, bytes) {
  let cur = wtReal;
  for (const seg of segments.slice(0, -1)) {
    assertNoCaseCollisionInDir(cur, seg);
    const next = join(cur, seg);
    const st = lstatSync(next, { throwIfNoEntry: false });
    if (!st) {
      mkdirSync(next);
    } else {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new ApplyError(403, "Target parent path is not a safe directory");
      }
    }
    const real = realpathSync(next);
    if (real !== next || !real.startsWith(wtReal + sep)) {
      throw new ApplyError(403, "Target parent escapes worktree");
    }
    if (lstatSync(join(next, ".git"), { throwIfNoEntry: false })) {
      throw new ApplyError(403, "Target path is inside a nested repository or submodule");
    }
    cur = next;
  }

  const fileName = segments.at(-1);
  assertNoCaseCollisionInDir(cur, fileName);
  const targetFile = join(cur, fileName);
  const existing = lstatSync(targetFile, { throwIfNoEntry: false });
  let oldBytes = null;
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new ApplyError(403, "Target file is not a regular file");
    }
    if (realpathSync(targetFile) !== targetFile) {
      throw new ApplyError(403, "Target file escapes worktree");
    }
    oldBytes = readFileSync(targetFile);
  }

  const importSt = lstatSync(`${targetFile}.import`, { throwIfNoEntry: false });
  const preservedImport = Boolean(importSt && !importSt.isSymbolicLink() && importSt.isFile());

  // Atomic write in the same directory so partial writes never leave corrupt files.
  const tmp = `${targetFile}.${randomUUID()}.tmp`;
  const fd = openSync(tmp, "wx", 0o644);
  try {
    try {
      writeFileSync(fd, bytes);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, targetFile);
  } catch (error) {
    discardTemp(tmp);
    throw error;
  }

  return { oldBytes, preservedImport };
}

function updateGeneratedManifest(home, project, sourcePath, { targetPath, branch, commit }) {
  const root = sourceRoot([home, "generated", project]);
  if (!root) throw new Error("Generated root is inaccessible");
  const [lane, unit, ...rest] = sourcePath.split("/");
  if (!lane || !unit || !rest.length) {
    return { manifestUpdated: false };
  }
  const dir = `${lane}/${unit}`;
  const file = rest.join("/");
  if (!confinedStat(root, dir)?.isDirectory()) {
    throw new Error("Unit directory is inaccessible");
  }
  let manifest = manifestFor(root, dir);
  const nowIso = new Date().toISOString();
  if (!manifest) {
    manifest = {
      data: {
        unit,
        lane,
        entries: [{ file, promotedTo: targetPath, promotedBranch: branch, promotedCommit: commit, promotedAt: nowIso }],
      },
    };
  } else {
    let entry = manifest.entries.get(file);
    if (!entry) {
      entry = { file };
      manifest.data.entries.push(entry);
    }
    entry.promotedTo = targetPath;
    entry.promotedBranch = branch;
    entry.promotedCommit = commit;
    entry.promotedAt = nowIso;
  }
  commitJson(stageJson(root, `${dir}/manifest.json`, manifest.data));
  return { manifestUpdated: true };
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
  project,
  source,
  path: sourcePath,
  targetPath,
  commitMessage,
  home = darkroomHome(),
  env = process.env,
  git = defaultGit,
  gitTimeoutMs = DEFAULT_GIT_TIMEOUT_MS,
}) {
  if (!safeProject(project)) throw new ApplyError(400, "Invalid project");
  const segments = validateTargetPath(targetPath);
  const targetExt = extname(targetPath).toLowerCase();
  const bytes = readSourceImage(home, cwd, project, source, sourcePath, targetExt);
  const sourceSha = sha256Hex(bytes);
  const newDimensions = parseImageDimensions(bytes, targetExt);

  const safeGit = makeSafeGit(git, gitTimeoutMs);

  let toplevel;
  try {
    toplevel = safeGit(["rev-parse", "--show-toplevel"], cwd);
  } catch {
    throw new ApplyError(400, "Project directory is not a git repository");
  }
  const repoRoot = realpathSync(cwd);
  if (!toplevel || realpathSync(toplevel) !== repoRoot) {
    throw new ApplyError(400, "cwd must be the root of a git repository");
  }

  const base = resolveWorktreeBase(repoRoot, { git: safeGit, fetch: false });
  const baseCommit = tryGit(safeGit, ["rev-parse", "--verify", "--quiet", `${base.baseRef}^{commit}`], repoRoot)?.trim();
  if (!baseCommit) {
    throw new ApplyError(400, "Repository has no commits on its default branch");
  }

  const { existsAtBase } = preflightGitTree(safeGit, repoRoot, baseCommit, segments);

  // Read existing blob at baseCommit (if any) for idempotency & summary.
  let baseBlob = null;
  if (existsAtBase) {
    baseBlob = tryGit(safeGit, ["show", `${baseCommit}:${targetPath}`], repoRoot, { buffer: true });
    if (baseBlob && sha256Hex(baseBlob) === sourceSha) {
      throw new ApplyError(409, "Target already has identical bytes on the default branch");
    }
  }
  const oldDimensions = baseBlob ? parseImageDimensions(baseBlob, targetExt) : null;
  const baseHasImport = Boolean(
    tryGit(safeGit, ["cat-file", "-e", `${baseCommit}:${targetPath}.import`], repoRoot) !== null,
  );

  const branch = makeApplyBranch(targetPath, baseCommit, sourceSha);
  const lockKey = `${repoRoot}\0${branch}`;

  const run = async () => {
    // Idempotency: if our deterministic branch already exists with the exact commit & bytes, return it.
    const existingTip = tryGit(safeGit, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], repoRoot)?.trim();
    if (existingTip) {
      const parent = tryGit(safeGit, ["rev-parse", "--verify", "--quiet", `${existingTip}^1`], repoRoot)?.trim();
      const existingBlob = tryGit(safeGit, ["show", `${existingTip}:${targetPath}`], repoRoot, { buffer: true });
      if (parent === baseCommit && existingBlob && sha256Hex(existingBlob) === sourceSha) {
        const summary = {
          action: existsAtBase ? "replaced" : "new",
          oldDimensions,
          newDimensions,
          oldBytes: baseBlob ? baseBlob.length : null,
          newBytes: bytes.length,
          sha256: sourceSha,
          preservedImport: baseHasImport,
        };
        let manifestUpdated = false;
        let manifestWarning;
        if (source === "generated") {
          try {
            ({ manifestUpdated } = updateGeneratedManifest(home, project, sourcePath, {
              targetPath,
              branch,
              commit: existingTip,
            }));
          } catch (error) {
            manifestWarning = `Branch already exists, but failed to update Darkroom manifest: ${error?.message ?? error}`;
          }
        }
        return {
          ok: true,
          branch,
          commit: existingTip,
          baseBranch: base.defaultBranch,
          baseRef: base.baseRef,
          baseCommit,
          targetPath,
          alreadyApplied: true,
          summary,
          manifestUpdated,
          ...(manifestWarning ? { manifestWarning } : {}),
        };
      }
      throw new ApplyError(409, `Branch '${branch}' already exists with different content`);
    }

    const wtPath = resolveManagedWorktreePath(repoRoot, `${branch}-${randomUUID().slice(0, 6)}`, env);
    let createdWorktree = false;
    let createdBranch = false;
    let committed = false;
    let commit = null;
    let summary = null;

    try {
      mkdirSync(dirname(wtPath), { recursive: true });
      safeGit(["worktree", "add", "--no-track", "-b", branch, wtPath, baseCommit], repoRoot);
      createdWorktree = true;
      createdBranch = true;

      const wtReal = realpathSync(wtPath);
      const { oldBytes, preservedImport } = writeTargetInWorktree(wtReal, segments, bytes);

      safeGit(["add", "--", targetPath], wtReal);

      const hasName = Boolean(tryGit(safeGit, ["config", "--get", "user.name"], wtReal)?.trim());
      const hasEmail = Boolean(tryGit(safeGit, ["config", "--get", "user.email"], wtReal)?.trim());
      const commitArgs = [
        ...(hasName ? [] : ["-c", "user.name=VibeSquad Darkroom"]),
        ...(hasEmail ? [] : ["-c", "user.email=darkroom@vibesquad.local"]),
        "commit",
        "--no-verify",
        "-m",
        sanitizeCommitMessage(commitMessage, targetPath),
        "--",
        targetPath,
      ];
      safeGit(commitArgs, wtReal);
      commit = safeGit(["rev-parse", "HEAD"], wtReal).trim();
      committed = true;

      summary = {
        action: oldBytes !== null ? "replaced" : "new",
        oldDimensions: oldBytes ? parseImageDimensions(oldBytes, targetExt) : null,
        newDimensions,
        oldBytes: oldBytes !== null ? oldBytes.length : null,
        newBytes: bytes.length,
        sha256: sourceSha,
        preservedImport,
      };
    } catch (error) {
      // If `git worktree add` failed partway, detect whether it created the branch or dir before failing.
      if (!createdBranch && tryGit(safeGit, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], repoRoot)?.trim()) {
        createdBranch = true;
      }
      if (!createdWorktree && existsSync(wtPath)) {
        createdWorktree = true;
      }
      if (error instanceof ApplyError) throw error;
      if (error?.code === "ETIMEDOUT") throw new ApplyError(504, "Git operation timed out");
      throw new ApplyError(500, "Failed to apply picture to branch");
    } finally {
      if (createdWorktree) {
        if (tryGit(safeGit, ["worktree", "remove", "--force", wtPath], repoRoot) === null) {
          try { rmSync(wtPath, { recursive: true, force: true }); } catch { /* best effort */ }
          tryGit(safeGit, ["worktree", "prune"], repoRoot);
        }
      }
      if (!committed && createdBranch) {
        tryGit(safeGit, ["branch", "-D", branch], repoRoot);
      }
    }

    let manifestUpdated = false;
    let manifestWarning;
    if (source === "generated") {
      try {
        ({ manifestUpdated } = updateGeneratedManifest(home, project, sourcePath, {
          targetPath,
          branch,
          commit,
        }));
      } catch (error) {
        manifestWarning = `Committed to ${branch}, but failed to update Darkroom manifest: ${error?.message ?? error}`;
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
      alreadyApplied: false,
      summary,
      manifestUpdated,
      ...(manifestWarning ? { manifestWarning } : {}),
    };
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
