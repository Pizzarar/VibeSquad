import { spawn, execFile } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { lstat as lstatAsync, open as openAsync, readdir as readdirAsync, realpath as realpathAsync, stat as statAsync } from "node:fs/promises";
import { extname, join, posix, sep } from "node:path";
import { confineReq, findRg, gitGrepArgs, SEARCH_MAX_LINE, SEARCH_MAX_MATCHES, SEARCH_TIMEOUT_MS } from "./file-search.mjs";

const MAX_IMPORT_BYTES = 256 * 1024;
// Full hit lines are verified up to MAX_LINE_CHARS before giving up as incomplete (never silently sliced).
const MAX_LINE_CHARS = 512 * 1024;
// Per-line match/scan cap to bound crafted lines with thousands of repeated tokens.
export const MAX_LINE_MATCHES = 2048;
// Per-candidate and total per-line candidate character budgets to bound long delimiter-free tokens.
export const MAX_CANDIDATE_CHARS = 4096;
export const MAX_LINE_CANDIDATE_CHARS = 65536;
const MAX_PLUS_PERCENT_WS = 4096;
const MAX_STDOUT_BUF = 2 * 1024 * 1024;
// Separate total-output byte budget for streaming searches (keeps busy-folder scans bounded).
const MAX_STDOUT_BYTES = 64 * 1024 * 1024;
// Small concurrency cap for scans (2 running, short queue, then 429).
export const MAX_ACTIVE_SCANS = 2;
export const MAX_QUEUED_SCANS = 4;
const BLOCKED_SEGMENTS = new Set([".git", ".trash", ".registry", "node_modules"]);
// Explicit short list of regenerated folders skipped without marking the scan incomplete.
const SKIP_MATCH_DIRS = new Set([".git", ".godot", ".import", "node_modules"]);
// Exported game packs (.pck anywhere) and root-level build output folders are never proof of source use.
const SKIP_EXPORT_EXTS = new Set([".pck"]);
const SKIP_BUILD_DIRS = new Set(["build", "dist", "export"]);
const BINARY_RESOURCE_EXTS = new Set([".scn", ".res"]);
const RSCC_MAGIC = Buffer.from("RSCC", "ascii");
const NULL_DEVICE = process.platform === "win32" ? "NUL" : "/dev/null";
const GIT_ENV_ALLOWLIST = [
  "PATH", "Path",
  "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH",
  "SystemRoot", "SYSTEMROOT", "WINDIR", "ComSpec", "COMSPEC",
  "TMPDIR", "TMP", "TEMP",
  "LANG", "LC_ALL", "LC_CTYPE",
];

/** Allowlisted env for git child processes: passes no GIT_* variables from the server env. */
export function safeGitEnv(baseEnv = process.env) {
  const env = {};
  for (const key of GIT_ENV_ALLOWLIST) {
    if (baseEnv[key] !== undefined) env[key] = baseEnv[key];
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = NULL_DEVICE;
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_OPTIONAL_LOCKS = "0";
  env.GIT_NO_LAZY_FETCH = "1";
  return env;
}

/**
 * Safe git -c overrides disabling hooks, fsmonitor, pagers, external diff, global attributes, and LFS filters.
 * Note: `core.attributesFile=` only clears the user's global attributes file, and only `filter.lfs.*` is blanked.
 * Repo-local `filter.<name>.{clean,smudge,process}` entries in `.git/config` (via `.gitattributes` or `.git/info/attributes`)
 * can still run during commands that inspect working-tree contents (e.g. `git status`) unless the caller also blanks them.
 */
export const SAFE_GIT_CONFIG_ARGS = [
  "-c", "core.quotepath=off",
  "-c", "core.fsmonitor=false",
  "-c", `core.hooksPath=${NULL_DEVICE}`,
  "-c", "core.pager=cat",
  "-c", "diff.external=",
  "-c", "core.attributesFile=",
  "-c", "filter.lfs.smudge=",
  "-c", "filter.lfs.clean=",
  "-c", "filter.lfs.process=",
];

const FATAL_UTF8 = new TextDecoder("utf-8", { fatal: true });
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const BINARY_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f]/;

function hasBinaryBytes(buf) {
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 0 || (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d)) return true;
  }
  try {
    FATAL_UTF8.decode(buf);
    return false;
  } catch {
    return true;
  }
}

let activeScans = 0;
const scanWaitQueue = [];

function makeSlotRelease() {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeScans = Math.max(0, activeScans - 1);
    while (scanWaitQueue.length > 0 && activeScans < scanWaitQueue[0].maxActive) {
      const next = scanWaitQueue.shift();
      if (next.signal) next.signal.removeEventListener("abort", next.onAbort);
      if (next.signal?.aborted) {
        next.resolve({ ok: false, aborted: true });
        continue;
      }
      activeScans++;
      next.resolve({ ok: true, release: makeSlotRelease() });
    }
  };
}

function acquireScanSlot(signal, { maxActive = MAX_ACTIVE_SCANS, maxQueued = MAX_QUEUED_SCANS } = {}) {
  if (signal?.aborted) return Promise.resolve({ ok: false, aborted: true });
  if (activeScans < maxActive) {
    activeScans++;
    return Promise.resolve({ ok: true, release: makeSlotRelease() });
  }
  if (scanWaitQueue.length >= maxQueued) {
    return Promise.resolve({
      ok: false,
      status: 429,
      error: "Too many usage scans in flight; try again shortly.",
    });
  }
  return new Promise((resolve) => {
    const entry = { resolve, signal, maxActive, onAbort: null };
    entry.onAbort = () => {
      const idx = scanWaitQueue.indexOf(entry);
      if (idx >= 0) scanWaitQueue.splice(idx, 1);
      resolve({ ok: false, aborted: true });
    };
    scanWaitQueue.push(entry);
    signal?.addEventListener("abort", entry.onAbort, { once: true });
  });
}

export function _getScanQueueState() {
  return { active: activeScans, queued: scanWaitQueue.length };
}

const CREDENTIAL_DIRS = new Set([".ssh", ".gnupg", ".aws", ".kube", "credentials"]);
const CREDENTIAL_EXTS = new Set([".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx", ".ppk", ".ovpn"]);
const CREDENTIAL_NAMES = new Set([
  ".envrc", ".npmrc", ".pypirc", ".netrc", "_netrc", ".pgpass", ".htpasswd", ".git-credentials", ".git_credentials",
  ".dockercfg", ".s3cfg", ".boto", ".vault-token", ".curlrc", ".wgetrc", ".my.cnf", ".pg_service.conf", ".yarnrc",
  "shadow", "master.key", "secret.key", "private.key",
  "credentials", "secrets", ".secret", ".secrets",
]);
const CREDENTIAL_DATA_NAME_RE = /(?:^|[._-])(?:credentials?|secrets?|apikeys?|api[-_]?keys?|auth|tokens?|passwd|passwords?)(?:\.(?:json|ya?ml|toml|ini|cfg|conf|env|txt|xml|properties|bak|old|local|enc|gpg|age))+$/i;
const CREDENTIAL_PREFIX_RE = /^(?:service[-_]?account|client[-_]?secret|aws[-_]?credentials|gcp[-_]?credentials).*\.(?:json|ya?ml|toml|ini|cfg|conf|env)(?:\.(?:bak|old|local|enc|gpg|age))?$/i;
const SSH_KEY_RE = /^id_(?:rsa|dsa|ecdsa|ed25519|ecdsa_sk|ed25519_sk)(?:[._-].+)?$/i;

const CODE_EXTS = new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".vue", ".svelte", ".astro"]);
const CSS_EXTS = new Set([".css", ".scss", ".sass", ".less"]);
const HTML_EXTS = new Set([".html", ".htm", ".xml", ".svg"]);
const GODOT_EXTS = new Set([".tscn", ".tres", ".gd", ".cs", ".godot", ".cfg", ".gdshader", ".shader"]);

// Game runtime file classification (general, project-agnostic).
const GAME_SCRIPT_EXTS = new Set([
  ".gd", ".cs",
  ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".vue", ".svelte", ".astro",
]);
const GAME_EXTS = new Set([
  ".tscn", ".scn", ".tres", ".res", ".gd", ".cs", ".gdshader", ".shader", ".gdextension",
  ".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".vue", ".svelte", ".astro",
  ".css", ".scss", ".sass", ".less",
  ".html", ".htm", ".svg",
]);
const DATA_EXTS = new Set([
  ".json", ".jsonl", ".jsonc", ".json5",
  ".csv", ".tsv",
  ".cfg", ".ini", ".conf", ".toml",
  ".yaml", ".yml",
  ".xml", ".properties", ".plist",
]);
const TOOL_SCRIPT_EXTS = new Set([".py", ".sh", ".bash", ".zsh", ".ps1", ".bat", ".cmd"]);
const LISTED_EXTS = new Set([
  ".md", ".markdown", ".mdx", ".rst", ".adoc",
  ".txt", ".log",
  ".sum", ".sums", ".sha256", ".sha512", ".sha1", ".md5",
  ".import", ".uid",
  ".lock", ".patch", ".diff",
  ".gdignore", ".gitignore", ".gitattributes", ".editorconfig",
  ".code-workspace", ".blend", ".gpl",
]);
const TEST_OR_TOOL_ROOT_DIRS = new Set([
  "test", "tests", "__tests__", "spec", "specs", "e2e",
  "tools", "tool", "benchmarks", "benches",
]);
const TEST_OR_TOOL_ANY_DIRS = new Set([
  "tests", "__tests__", "e2e", "fixtures", "benchmarks", "benches",
]);
const TEST_SCRIPT_NAME_RE = /(?:^test_[^/]+\.[^.]+$|\.(?:test|spec|e2e)\.[^.]+$|_(?:test|tests|spec|specs)\.[^.]+$)/i;
const CHECKSUM_NAME_RE = /^(?:sha(?:1|256|512)?sums?|md5sums?|checksums?)(?:\..+)?$/i;
const LISTED_BASENAMES = new Set([
  "readme", "license", "licence", "notice", "notices",
  "changelog", "contributing", "authors", "credits",
  "third_party_notices", "makefile", "dockerfile", "codeowners",
]);

const normPath = (p) => (process.platform === "win32" ? p.toLowerCase() : p);
const insideDir = (child, root) => {
  const c = normPath(child);
  const r = normPath(root);
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
};

const safeSegment = (s) =>
  typeof s === "string" &&
  s.length > 0 &&
  s !== "." &&
  s !== ".." &&
  !/[/\\:\p{Cc}]/u.test(s) &&
  !BLOCKED_SEGMENTS.has(s.toLowerCase());

// Match server/darkroom-assets.mjs safeProject so missing/empty/".." project names are rejected.
const safeProject = (s) =>
  safeSegment(s) && !s.startsWith(".") && !s.includes("..") && !/[. ]$/.test(s) && s === s.trim();

const slash = (p) => p.replace(/\\/g, "/").replace(/^\.\//, "");
const clipPreview = (text) => {
  const t = text.replace(/\r$/, "").trim();
  return t.length > SEARCH_MAX_LINE ? `${t.slice(0, SEARCH_MAX_LINE)}…` : t;
};

/** True for files that may hold secrets/credentials; matches are still counted, never previewed. */
export function isCredentialFile(relPath) {
  if (typeof relPath !== "string" || !relPath) return false;
  const parts = slash(relPath).toLowerCase().split("/").filter(Boolean);
  if (!parts.length) return false;
  if (parts.slice(0, -1).some((seg) => CREDENTIAL_DIRS.has(seg))) return true;
  const base = parts[parts.length - 1];
  if (base === ".env" || base === ".envrc" || /^\.env(?:rc)?[._-]/.test(base) || base.endsWith(".env")) return true;
  if (CREDENTIAL_NAMES.has(base)) return true;
  if (base.startsWith("credentials.") || base.endsWith(".credentials")) return true;
  if (base.endsWith(".secret") || base.endsWith(".secrets")) return true;
  if (CREDENTIAL_EXTS.has(posix.extname(base))) return true;
  if (CREDENTIAL_DATA_NAME_RE.test(base) || CREDENTIAL_PREFIX_RE.test(base) || SSH_KEY_RE.test(base)) return true;
  return false;
}

/**
 * Validate and confine a repo-relative asset path inside `cwd`.
 * Refuses absolute paths, traversal, `.git`, and any symlink along the path.
 */
export function confineAssetPath(cwd, rawPath) {
  if (typeof rawPath !== "string" || !rawPath.trim()) {
    return { error: "path is required", status: 400 };
  }
  if (/[\p{Cc}]/u.test(rawPath) || rawPath.includes("\\")) {
    return { error: "invalid asset path", status: 403 };
  }
  if (rawPath.startsWith("/") || rawPath.startsWith("~") || /^[A-Za-z]:/.test(rawPath)) {
    return { error: "path must be relative to the project", status: 403 };
  }
  const segments = rawPath.split("/");
  if (!segments.length || !segments.every(safeSegment)) {
    return { error: "asset path is not allowed", status: 403 };
  }

  let realCwd;
  try {
    realCwd = realpathSync(cwd);
  } catch {
    return { error: "cwd is not a directory", status: 400 };
  }

  let cur = realCwd;
  let finalStat = null;
  for (let i = 0; i < segments.length; i++) {
    cur = join(cur, segments[i]);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st) return { error: "asset not found", status: 404 };
    if (st.isSymbolicLink()) return { error: "symlinks are not allowed", status: 403 };
    if (i < segments.length - 1) {
      if (!st.isDirectory()) return { error: "asset not found", status: 404 };
    } else if (!st.isFile()) {
      return { error: "path must be a file", status: 400 };
    }
    let real;
    try {
      real = realpathSync(cur);
    } catch {
      return { error: "asset not found", status: 404 };
    }
    if (!insideDir(real, realCwd) || normPath(real) !== normPath(cur)) {
      return { error: "path is outside the project", status: 403 };
    }
    finalStat = st;
  }

  return { relPath: segments.join("/"), absPath: cur, realCwd, stat: finalStat };
}

/** Re-check that the target picture is still a non-symlink regular file with the same identity and metadata. */
function isSameAssetFile(realCwd, relPath, expectedStat) {
  if (!expectedStat) return false;
  const check = confineAssetPath(realCwd, relPath);
  if (check.error || !check.stat) return false;
  const s = check.stat;
  return (
    s.dev === expectedStat.dev &&
    s.ino === expectedStat.ino &&
    s.size === expectedStat.size &&
    s.mtimeMs === expectedStat.mtimeMs &&
    s.ctimeMs === expectedStat.ctimeMs
  );
}

/** Read a confined non-symlink UTF-8 file up to `maxBytes`; distinguishes missing from error/unsafe. */
function readConfinedTextState(realCwd, absPath, maxBytes = MAX_IMPORT_BYTES) {
  let st;
  try {
    st = lstatSync(absPath, { throwIfNoEntry: false });
  } catch {
    return { status: "error", reason: "unreadable" };
  }
  if (!st) return { status: "missing" };
  if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) {
    return { status: "error", reason: st.isSymbolicLink() ? "symlink" : st.size > maxBytes ? "too-large" : "not-file" };
  }
  let real;
  try {
    real = realpathSync(absPath);
  } catch {
    return { status: "error", reason: "unreadable" };
  }
  if (!insideDir(real, realCwd) || normPath(real) !== normPath(absPath)) {
    return { status: "error", reason: "outside" };
  }
  let fd;
  try {
    fd = openSync(absPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino || opened.size > maxBytes) {
      return { status: "error", reason: "changed" };
    }
    return { status: "ok", text: readFileSync(fd, "utf8") };
  } catch {
    return { status: "error", reason: "unreadable" };
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

/** Parse `uid="uid://..."` from a Godot `.import` file. */
export function parseGodotImportUid(text) {
  if (typeof text !== "string") return null;
  const match = text.match(/^\s*uid\s*=\s*"(uid:\/\/[A-Za-z0-9_-]{3,128})"/m);
  return match ? match[1] : null;
}

/** True when a Godot `.import` file contains an explicit `uid=` key line (absent in Godot 3). */
function hasGodotImportUidLine(text) {
  return typeof text === "string" && /^\s*uid\s*=/m.test(text);
}

/** Parse `uid://...` from a Godot `.uid` sidecar file. */
export function parseGodotUidSidecar(text) {
  if (typeof text !== "string") return null;
  const match = text.match(/^\s*(uid:\/\/[A-Za-z0-9_-]{3,128})\s*$/m);
  return match ? match[1] : null;
}

/** Parse submodule `path = ...` entries from `.gitmodules`. */
function parseGitmodulesPaths(text) {
  const paths = [];
  if (typeof text !== "string") return paths;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^\s*path\s*=\s*(.+?)\s*$/);
    if (m && m[1]) paths.push(m[1].replaceAll("\\", "/"));
  }
  return paths;
}

/** Read the first 4 bytes of a confined non-symlink file to check for compressed RSCC header. */
async function isCompressedResourceHeader(realCwd, absPath) {
  let st;
  try {
    st = await lstatAsync(absPath);
  } catch {
    return "unreadable-resource";
  }
  if (!st || st.isSymbolicLink() || !st.isFile()) return "unreadable-resource";
  let real;
  try {
    real = await realpathAsync(absPath);
  } catch {
    return "unreadable-resource";
  }
  if (!insideDir(real, realCwd) || normPath(real) !== normPath(absPath)) return "unreadable-resource";
  let fh;
  try {
    fh = await openAsync(absPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = await fh.stat();
    if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino) return "unreadable-resource";
    const buf = Buffer.alloc(4);
    const { bytesRead } = await fh.read(buf, 0, 4, 0);
    if (bytesRead === 4 && buf.equals(RSCC_MAGIC)) return "compressed-resource";
    return null;
  } catch {
    return "unreadable-resource";
  } finally {
    if (fh !== undefined) {
      await fh.close().catch(() => {});
    }
  }
}

const yieldEventLoop = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Walk `realCwd` asynchronously (skipping only regenerated SKIP_MATCH_DIRS) to detect:
 * - compressed (.scn/.res with RSCC header) or unreadable binary resources
 * - nested .gitmodules files
 * - unreadable dirs, unreadable/special entries, and symlinked dirs or files
 * - skipped node_modules folders (recorded via `recordSkipped` without marking incomplete)
 */
export async function inspectProjectGuards(realCwd, markIncomplete, { deadline = Infinity, signal, recordSkipped } = {}) {
  const checkBudget = () => {
    if (signal?.aborted) {
      markIncomplete("aborted");
      return false;
    }
    if (Date.now() >= deadline) {
      markIncomplete("timeout");
      return false;
    }
    return true;
  };
  const checkSymlinkEntry = async (childAbs, rel, lower) => {
    if (rel !== "" && lower === ".gitmodules") {
      markIncomplete("submodule");
      return;
    }
    if (BINARY_RESOURCE_EXTS.has(posix.extname(lower))) {
      markIncomplete("unreadable-resource");
      return;
    }
    // Symlinked directories and files cannot be safely followed; record each distinctly.
    let targetStat = null;
    try {
      targetStat = await statAsync(childAbs);
    } catch {
      targetStat = null;
    }
    markIncomplete(targetStat?.isDirectory() ? "symlink-dir" : "symlink-file");
  };

  const stack = [""];
  let dirsVisited = 0;
  let entriesVisited = 0;
  while (stack.length > 0) {
    if (!checkBudget()) return;
    if (dirsVisited > 0 && (dirsVisited & 15) === 0) {
      await yieldEventLoop();
      if (!checkBudget()) return;
    }
    dirsVisited++;
    const rel = stack.pop();
    const absDir = rel ? join(realCwd, ...rel.split("/")) : realCwd;
    let entries;
    try {
      entries = await readdirAsync(absDir, { withFileTypes: true });
    } catch {
      markIncomplete("unreadable-dir");
      continue;
    }
    for (let i = 0; i < entries.length; i++) {
      if (i > 0 && (i & 63) === 0) {
        if (!checkBudget()) return;
        await yieldEventLoop();
        if (!checkBudget()) return;
      }
      entriesVisited++;
      if ((entriesVisited & 255) === 0) {
        await yieldEventLoop();
        if (!checkBudget()) return;
      }
      const entry = entries[i];
      const name = entry.name;
      const lower = name.toLowerCase();
      const childRel = rel ? `${rel}/${name}` : name;
      if (SKIP_MATCH_DIRS.has(lower)) {
        if (lower === "node_modules") recordSkipped?.(childRel);
        continue;
      }
      if (rel === "" && SKIP_BUILD_DIRS.has(lower) && entry.isDirectory()) {
        recordSkipped?.(childRel);
        continue;
      }
      const childAbs = join(absDir, name);
      if (entry.isSymbolicLink()) {
        await checkSymlinkEntry(childAbs, rel, lower);
        continue;
      }
      if (entry.isDirectory()) {
        stack.push(childRel);
        continue;
      }
      if (!entry.isFile()) {
        // Resolve DT_UNKNOWN / special filesystem entries explicitly instead of skipping silently.
        let lst;
        try {
          lst = await lstatAsync(childAbs);
        } catch {
          markIncomplete("unreadable-entry");
          continue;
        }
        if (lst.isSymbolicLink()) {
          await checkSymlinkEntry(childAbs, rel, lower);
          continue;
        }
        if (lst.isDirectory()) {
          stack.push(childRel);
          continue;
        }
        if (!lst.isFile()) {
          markIncomplete("unreadable-entry");
          continue;
        }
      }
      if (rel !== "" && lower === ".gitmodules") {
        markIncomplete("submodule");
        continue;
      }
      const ext = posix.extname(lower);
      if (BINARY_RESOURCE_EXTS.has(ext)) {
        const issue = await isCompressedResourceHeader(realCwd, childAbs);
        if (issue) markIncomplete(issue);
      }
    }
  }
  checkBudget();
}

/** Check submodule status via .gitmodules and git ls-files (mode 160000). */
async function inspectSubmodules(realCwd, inGit, env, markIncomplete, { deadline = Infinity, signal } = {}) {
  if (signal?.aborted) {
    markIncomplete("aborted");
    return;
  }
  if (Date.now() >= deadline) {
    markIncomplete("timeout");
    return;
  }
  const subPaths = new Set();
  const gmState = readConfinedTextState(realCwd, join(realCwd, ".gitmodules"));
  if (gmState.status === "error") {
    markIncomplete("submodule");
    return;
  }
  if (gmState.status === "ok") {
    for (const p of parseGitmodulesPaths(gmState.text)) subPaths.add(p);
  }
  if (inGit) {
    const left = Math.max(1, Math.min(5000, deadline - Date.now()));
    const gitlinks = await new Promise((ok) => {
      try {
        execFile("git", [...SAFE_GIT_CONFIG_ARGS, "ls-files", "-s", "-z"], {
          cwd: realCwd,
          env,
          windowsHide: true,
          timeout: left,
          encoding: "utf8",
          maxBuffer: 8 * 1024 * 1024,
        }, (err, out) => {
          if (err) return ok(null);
          const found = [];
          for (const rec of String(out ?? "").split("\0")) {
            if (!rec.startsWith("160000 ")) continue;
            const tab = rec.indexOf("\t");
            if (tab > 0) found.push(rec.slice(tab + 1).replaceAll("\\", "/"));
          }
          ok(found);
        });
      } catch {
        ok(null);
      }
    });
    if (Date.now() >= deadline) {
      markIncomplete("timeout");
      return;
    }
    if (gitlinks === null) {
      markIncomplete("submodule");
      return;
    }
    for (const p of gitlinks) subPaths.add(p);
  }
  for (const subRel of subPaths) {
    const segs = subRel.split("/");
    if (!segs.length || !segs.every(safeSegment)) {
      markIncomplete("submodule");
      continue;
    }
    let cur = realCwd;
    let valid = true;
    for (const seg of segs) {
      cur = join(cur, seg);
      const st = lstatSync(cur, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isDirectory()) {
        valid = false;
        break;
      }
    }
    if (!valid) {
      markIncomplete("submodule");
      continue;
    }
    try {
      const real = realpathSync(cur);
      if (!insideDir(real, realCwd) || normPath(real) !== normPath(cur)) {
        markIncomplete("submodule");
        continue;
      }
      const entries = readdirSync(cur).filter((n) => n !== ".git");
      if (entries.length === 0) {
        // Uninitialized submodule directory.
        markIncomplete("submodule");
      }
    } catch {
      markIncomplete("submodule");
    }
  }
}

/** Find the nearest ancestor (within `realCwd`) containing `project.godot`. Returns repo-relative dir or null. */
function findGodotRootRel(realCwd, relPath) {
  const parts = relPath.split("/").slice(0, -1);
  for (let i = parts.length; i >= 0; i--) {
    const dirParts = parts.slice(0, i);
    const candidate = join(realCwd, ...dirParts, "project.godot");
    const st = lstatSync(candidate, { throwIfNoEntry: false });
    if (st && !st.isSymbolicLink() && st.isFile()) {
      return dirParts.join("/");
    }
  }
  return null;
}

const isGitRepo = (cwd, env = safeGitEnv(), timeoutMs = 5000) => new Promise((ok) => {
  try {
    execFile("git", [...SAFE_GIT_CONFIG_ARGS, "rev-parse", "--is-inside-work-tree"], {
      cwd,
      env,
      windowsHide: true,
      timeout: Math.max(1, Math.min(5000, timeoutMs)),
      encoding: "utf8",
    }, (err, out, stderr) => {
      if (!err && String(out).trim() === "true") return ok({ inGit: true, error: false });
      const notRepo = err && /not a git repository/i.test(String(stderr ?? ""));
      return ok({ inGit: false, error: Boolean(err && !notRepo) });
    });
  } catch {
    ok({ inGit: false, error: true });
  }
});

function usageRgArgs(literal, { caseSensitive = true } = {}) {
  // Omit --max-columns so long lines are verified in full; include --hidden, --no-ignore, and --text
  // (minus the explicit short regenerated SKIP_MATCH_DIRS list) so ignored, hidden, and binary files
  // (.scn, .res, .env) are still scanned.
  const args = [
    "--json", "--no-config", "--line-number", "--column",
    caseSensitive ? "--case-sensitive" : "--ignore-case",
    "--fixed-strings", "--hidden", "--no-ignore", "--text",
  ];
  for (const dir of SKIP_MATCH_DIRS) {
    args.push("--glob", `!${dir}`, "--glob", `!${dir}/**`);
  }
  for (const ext of SKIP_EXPORT_EXTS) {
    args.push("--iglob", `!*${ext}`, "--iglob", `!**/*${ext}`);
  }
  for (const dir of SKIP_BUILD_DIRS) {
    args.push("--iglob", `!/${dir}/**`);
  }
  args.push("-e", literal, "--", ".");
  return args;
}

function parseGitGrepRawBuffer(lineBuf) {
  if (!lineBuf || lineBuf.length === 0) return null;
  const a = lineBuf.indexOf(0x00);
  const b = a < 0 ? -1 : lineBuf.indexOf(0x00, a + 1);
  const c = b < 0 ? -1 : lineBuf.indexOf(0x00, b + 1);
  if (c < 0) return { unparseable: true };
  let file;
  try {
    file = slash(FATAL_UTF8.decode(lineBuf.subarray(0, a)));
  } catch {
    return { unparseable: true };
  }
  const lineNo = Number(lineBuf.subarray(a + 1, b).toString("ascii"));
  const col = Number(lineBuf.subarray(b + 1, c).toString("ascii"));
  if (!Number.isInteger(lineNo) || lineNo < 1) return { unparseable: true };
  let rest = lineBuf.subarray(c + 1);
  if (rest.length > 0 && rest[rest.length - 1] === 0x0d) {
    rest = rest.subarray(0, rest.length - 1);
  }
  const binary = hasBinaryBytes(rest);
  const text = rest.toString("utf8");
  return { file, line: lineNo, col: Number.isInteger(col) && col > 0 ? col : 1, text, binary };
}

function parseRgRaw(line) {
  if (!line || !line.trim()) return null;
  let j;
  try {
    j = JSON.parse(line);
  } catch {
    return { unparseable: true };
  }
  if (j?.type !== "match") return null;
  const d = j.data ?? {};
  const file = d.path?.text;
  const lineNo = d.line_number;
  if (typeof file !== "string" || !Number.isInteger(lineNo)) {
    return { unparseable: true };
  }
  let text;
  let binary = false;
  if (typeof d.lines?.text === "string") {
    text = d.lines.text.replace(/\r?\n$/, "");
    binary = BINARY_CTRL_RE.test(text);
  } else if (typeof d.lines?.bytes === "string") {
    const b64 = d.lines.bytes;
    if (!b64 || b64.length % 4 !== 0 || !BASE64_RE.test(b64)) {
      return { unparseable: true };
    }
    const buf = Buffer.from(b64, "base64");
    text = buf.toString("utf8").replace(/\r?\n$/, "");
    binary = true;
  } else {
    return { unparseable: true };
  }
  const start = d.submatches?.[0]?.start;
  return {
    file: slash(file),
    line: lineNo,
    col: Number.isInteger(start) ? start + 1 : 1,
    text,
    binary,
  };
}

/**
 * Literal fixed-string search using `rg` or `git grep`.
 * Never invokes a shell; passes `-F`/`--fixed-strings`, `-e <literal>`, and `--`.
 */
async function runLiteralSearch(cwd, literal, {
  signal,
  timeoutMs,
  max,
  rg,
  gitEnv,
  caseSensitive = true,
  maxLineChars = MAX_LINE_CHARS,
  maxStdoutBuf = MAX_STDOUT_BUF,
  maxStdoutBytes = MAX_STDOUT_BYTES,
  filter,
  stopAfterMatch = false,
}) {
  const engine = rg ? "rg" : "git";
  if (!literal || signal?.aborted) {
    const aborted = Boolean(signal?.aborted);
    return {
      matches: [],
      truncated: aborted,
      incomplete: aborted,
      timedOut: false,
      reasons: aborted ? ["aborted"] : [],
      engine,
    };
  }
  const cmd = rg ?? "git";
  const opts = { q: literal, regex: false, caseSensitive };
  const args = rg
    ? usageRgArgs(literal, { caseSensitive })
    : [
        ...SAFE_GIT_CONFIG_ARGS,
        ...gitGrepArgs(opts, {
          noIndex: true,
          includeIgnored: true,
          text: true,
          excludeDirs: [...SKIP_MATCH_DIRS],
        }),
        ...[...SKIP_EXPORT_EXTS].flatMap((ext) => [`:(exclude,icase)*${ext}`, `:(exclude,icase,glob)**/*${ext}`]),
        ...[...SKIP_BUILD_DIRS].map((dir) => `:(exclude,top,icase)${dir}/**`),
      ];

  return new Promise((done) => {
    const matches = [];
    const reasons = new Set();
    let truncated = false;
    let incomplete = false;
    let timedOut = false;
    let stopped = false;
    let buf = rg ? "" : Buffer.alloc(0);
    let bytesRead = 0;
    let hasStderr = false;
    let stderrPermission = false;
    let stderrSample = "";
    let settled = false;
    let killTimer = null;
    const addIncomplete = (reason) => {
      truncated = true;
      incomplete = true;
      if (reason) reasons.add(reason);
    };
    const spawnOpts = { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] };
    if (!rg) spawnOpts.env = gitEnv ?? safeGitEnv();
    const child = spawn(cmd, args, spawnOpts);
    const stop = () => {
      stopped = true;
      try { child.kill(); } catch {}
      if (!killTimer) {
        killTimer = setTimeout(() => {
          try { child.kill("SIGKILL"); } catch {}
        }, 250);
        killTimer.unref?.();
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      addIncomplete("timeout");
      stop();
    }, Math.max(1, timeoutMs));
    const onAbort = () => {
      addIncomplete("aborted");
      stop();
    };
    signal?.addEventListener("abort", onAbort);
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
      done({ matches, truncated, incomplete, timedOut, reasons: Array.from(reasons), engine });
    };
    const handleParsed = (m) => {
      if (!m) return true;
      if (m.unparseable) {
        addIncomplete("unreadable-match");
        return true;
      }
      if (filter && !filter(m)) return true;
      if (matches.length >= max) {
        addIncomplete("cap");
        buf = rg ? "" : Buffer.alloc(0);
        stop();
        return false;
      }
      matches.push(m);
      if (stopAfterMatch && matches.length >= max) {
        buf = rg ? "" : Buffer.alloc(0);
        stop();
        return false;
      }
      return true;
    };
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      if (!hasStderr && text.trim().length > 0) hasStderr = true;
      if (!stderrPermission && stderrSample.length < 2048) {
        stderrSample += text.slice(0, 2048 - stderrSample.length);
        if (/permission denied|failed to (?:stat|open|read)|eacces|eperm|os error 13/i.test(stderrSample)) {
          stderrPermission = true;
        }
      }
    });
    if (rg) {
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        if (stopped) return;
        bytesRead += Buffer.byteLength(chunk, "utf8");
        if (bytesRead > maxStdoutBytes) {
          addIncomplete("bytes-limit");
          buf = "";
          stop();
          return;
        }
        if (!chunk.includes("\n") && buf.length + chunk.length > maxStdoutBuf) {
          addIncomplete("overflow");
          buf = "";
          stop();
          return;
        }
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const rawLine = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (rawLine.length > maxLineChars) {
            addIncomplete("line-too-long");
            buf = "";
            stop();
            return;
          }
          if (!handleParsed(parseRgRaw(rawLine))) return;
        }
        if (buf.length > maxStdoutBuf || buf.length > maxLineChars) {
          addIncomplete(buf.length > maxLineChars ? "line-too-long" : "overflow");
          buf = "";
          stop();
        }
      });
    } else {
      child.stdout.on("data", (chunk) => {
        if (stopped) return;
        bytesRead += chunk.length;
        if (bytesRead > maxStdoutBytes) {
          addIncomplete("bytes-limit");
          buf = Buffer.alloc(0);
          stop();
          return;
        }
        const firstNl = chunk.indexOf(0x0a);
        if (firstNl < 0 && buf.length + chunk.length > maxStdoutBuf) {
          addIncomplete("overflow");
          buf = Buffer.alloc(0);
          stop();
          return;
        }
        buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
        let nl;
        while ((nl = buf.indexOf(0x0a)) >= 0) {
          const rawLine = buf.subarray(0, nl);
          buf = buf.subarray(nl + 1);
          if (rawLine.length > maxLineChars) {
            addIncomplete("line-too-long");
            buf = Buffer.alloc(0);
            stop();
            return;
          }
          if (!handleParsed(parseGitGrepRawBuffer(rawLine))) return;
        }
        if (buf.length > maxStdoutBuf || buf.length > maxLineChars) {
          addIncomplete(buf.length > maxLineChars ? "line-too-long" : "overflow");
          buf = Buffer.alloc(0);
          stop();
        }
      });
    }
    child.on("error", () => {
      addIncomplete("search-error");
      finish();
    });
    child.on("close", (code) => {
      if (!stopped && buf.length > 0) {
        if (buf.length > maxLineChars) {
          addIncomplete("line-too-long");
        } else {
          const m = rg ? parseRgRaw(buf) : parseGitGrepRawBuffer(buf);
          if (m?.unparseable) {
            addIncomplete("unreadable-match");
          } else if (m && (!filter || filter(m))) {
            if (matches.length >= max) {
              addIncomplete("cap");
            } else {
              matches.push(m);
            }
          }
        }
      }
      // exit 0 = matches, exit 1 = no matches; exit > 1, signal, or non-empty stderr = failed/incomplete.
      // (git grep exits 0/1 even when skipping an unreadable file after writing to stderr.)
      if (!stopped && !timedOut) {
        if (code === null || code > 1) {
          addIncomplete(stderrPermission ? "unreadable-file" : "search-error");
        } else if (hasStderr) {
          addIncomplete(stderrPermission ? "unreadable-file" : "search-error");
        }
      }
      finish();
    });
  });
}

const isBoundaryAfter = (ch) =>
  ch === undefined || /[\s"'`)\]}?,;>\x00-\x1f\ufffd]/u.test(ch);

const isBoundaryBeforeFileName = (ch) =>
  ch === undefined || /[\s"'`()[\]{},;=<>:/\\+$%\x00-\x1f\ufffd]/u.test(ch);

function hasBoundedFileName(text, fileName, { deadline = Infinity, maxLineMatches = MAX_LINE_MATCHES, onIncomplete = null } = {}) {
  let pos = 0;
  let seen = 0;
  while (pos <= text.length - fileName.length) {
    const idx = text.indexOf(fileName, pos);
    if (idx < 0) return false;
    seen++;
    if (seen > maxLineMatches) {
      onIncomplete?.("line-too-complex");
      return false;
    }
    if ((seen & 127) === 0 && Date.now() >= deadline) {
      onIncomplete?.("timeout");
      return false;
    }
    if (isBoundaryBeforeFileName(text[idx - 1]) && isBoundaryAfter(text[idx + fileName.length])) {
      return true;
    }
    pos = idx + fileName.length;
  }
  return false;
}

function isTestOrToolPath(relPath, ext) {
  const segs = slash(relPath).toLowerCase().split("/").filter(Boolean);
  if (!segs.length) return false;
  const dirs = segs.slice(0, -1);
  if (dirs.length > 0 && TEST_OR_TOOL_ROOT_DIRS.has(dirs[0])) return true;
  if (dirs.some((d) => TEST_OR_TOOL_ANY_DIRS.has(d))) return true;
  const base = segs[segs.length - 1];
  if (GAME_SCRIPT_EXTS.has(ext) && TEST_SCRIPT_NAME_RE.test(base)) return true;
  return false;
}

/**
 * Classify a repo-relative file as:
 * - "game": runtime scene, script, resource, shader, project settings, or unknown type (cautious default)
 * - "data": data/config file (.json, .csv, .cfg, .yaml, etc.) — "game" only if game code mentions it
 * - "listed": docs, checksum lists, catalogues, sidecars, tool scripts, or clearly test/tool code
 */
export function classifyFileRole(relPath) {
  if (typeof relPath !== "string" || !relPath) return "game";
  const normalized = slash(relPath);
  const base = posix.basename(normalized).toLowerCase();
  const ext = posix.extname(base);

  if (base === "project.godot") {
    return isTestOrToolPath(normalized, ext) ? "listed" : "game";
  }
  if (LISTED_EXTS.has(ext) || TOOL_SCRIPT_EXTS.has(ext) || CHECKSUM_NAME_RE.test(base) || LISTED_BASENAMES.has(base)) {
    return "listed";
  }
  if (DATA_EXTS.has(ext)) {
    return isTestOrToolPath(normalized, ext) ? "listed" : "data";
  }
  if (GAME_EXTS.has(ext)) {
    return isTestOrToolPath(normalized, ext) ? "listed" : "game";
  }
  // Unsure means game (cautious default).
  return "game";
}

function isSkippedMatchFile(file, relPath) {
  if (!file || file === relPath || file === `${relPath}.import` || file === `${relPath}.uid`) return true;
  const lower = file.toLowerCase();
  if (lower.endsWith(".import") || SKIP_EXPORT_EXTS.has(posix.extname(lower))) return true;
  const segs = file.split("/");
  if (segs.length > 1 && SKIP_BUILD_DIRS.has(segs[0].toLowerCase())) return true;
  return segs.some((s) => SKIP_MATCH_DIRS.has(s.toLowerCase()));
}

/** Verify a matched file stays inside `realCwd` and is not a symlink (cached per scan). */
function isSafeMatchFile(realCwd, file, cache) {
  if (cache.has(file)) return cache.get(file);
  const segs = file.split("/");
  if (!segs.every(safeSegment)) {
    cache.set(file, false);
    return false;
  }
  let cur = realCwd;
  for (const seg of segs) {
    cur = join(cur, seg);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) {
      cache.set(file, false);
      return false;
    }
  }
  try {
    const ok = insideDir(realpathSync(cur), realCwd);
    cache.set(file, ok);
    return ok;
  } catch {
    cache.set(file, false);
    return false;
  }
}

function toAsciiLower(str) {
  let out = null;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    if (c >= 65 && c <= 90) {
      if (out === null) out = str.slice(0, i);
      out += String.fromCharCode(c + 32);
    } else if (out !== null) {
      out += str[i];
    }
  }
  return out ?? str;
}

const isCandidateDelim = (ch) => /[\s"'`()[\]{},;=<>]/u.test(ch);
const isCandidateEndStop = (ch) => /[\s"'`)\]}\x00-\x1f\ufffd]/u.test(ch);
const isUnquotedRestStop = (ch) => ch === undefined || /[\s"'`)\],;><\x00-\x1f\ufffd]/u.test(ch);

/**
 * Extract candidate path tokens ending in `base` from `lineText` using linear rolling cursors
 * (no regex on user input, no quadratic backward scans).
 */
function extractPathCandidates(lineText, base, {
  caseInsensitive = false,
  deadline = Infinity,
  maxLineMatches = MAX_LINE_MATCHES,
  maxCandidateChars = MAX_CANDIDATE_CHARS,
  maxLineCandidateChars = MAX_LINE_CANDIDATE_CHARS,
  onIncomplete = null,
} = {}) {
  const out = [];
  if (!base) return out;
  if (Date.now() >= deadline) {
    onIncomplete?.("timeout");
    return out;
  }
  const haystack = caseInsensitive ? toAsciiLower(lineText) : lineText;
  const needle = caseInsensitive ? toAsciiLower(base) : base;
  const checksumPrefix = /^\s*[0-9a-f]{32,128}[ \t]+/i.exec(lineText);
  const checksumEnd = checksumPrefix ? checksumPrefix[0].length : -1;

  let pos = 0;
  let scannedTo = 0;
  let lastDelim = -1;
  const lastQuote = { '"': -1, "'": -1, "`": -1 };
  let lastScanEnd = -1;
  let lastScanQuote = null;
  let matchesSeen = 0;
  let candidateChars = 0;

  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx < 0) break;
    pos = idx + needle.length;
    matchesSeen++;
    if (matchesSeen > maxLineMatches) {
      onIncomplete?.("line-too-complex");
      break;
    }
    if ((matchesSeen & 127) === 0 && Date.now() >= deadline) {
      onIncomplete?.("timeout");
      break;
    }
    const endIdx = idx + needle.length;
    const after = lineText[endIdx];
    if (!isBoundaryAfter(after)) continue;

    // Advance rolling backward-delimiter state monotonically up to idx.
    while (scannedTo < idx) {
      if ((scannedTo & 4095) === 0 && Date.now() >= deadline) {
        onIncomplete?.("timeout");
        return out;
      }
      const ch = lineText[scannedTo];
      if (isQuote(ch)) {
        lastQuote[ch] = scannedTo;
        lastDelim = scannedTo;
      } else if (isCandidateDelim(ch)) {
        lastDelim = scannedTo;
      }
      scannedTo++;
    }

    // If closed by a quote (possibly after ?query or #hash), find the matching opening quote in O(1).
    let quote = null;
    if (endIdx <= lastScanEnd) {
      quote = lastScanQuote;
    } else {
      let scan = endIdx;
      while (scan < lineText.length && !isCandidateEndStop(lineText[scan])) {
        if ((scan & 4095) === 0 && Date.now() >= deadline) {
          onIncomplete?.("timeout");
          return out;
        }
        scan++;
      }
      lastScanEnd = scan;
      lastScanQuote = scan < lineText.length && isQuote(lineText[scan]) ? lineText[scan] : null;
      quote = lastScanQuote;
    }

    const start = quote && lastQuote[quote] >= 0 ? lastQuote[quote] + 1 : lastDelim + 1;
    const rawLen = endIdx - start;
    if (rawLen > maxCandidateChars) {
      onIncomplete?.("line-too-complex");
      continue;
    }

    let token = lineText.slice(start, endIdx).trim();
    if (token.startsWith("url(")) token = token.slice(4).trim();
    token = token.replace(/^["'`]+/, "");
    // In checksum lines ("<hex> *path/to/file.png"), treat "*" as a binary-mode delimiter
    // without stripping "*" from unrelated globs like "*hero.png".
    if (token.startsWith("*") && checksumEnd === start) {
      token = token.slice(1);
    }
    if (!token) continue;
    candidateChars += token.length;
    if (candidateChars > maxLineCandidateChars) {
      onIncomplete?.("line-too-complex");
      break;
    }
    out.push(token);
  }
  return out;
}

function candidateMatchesTarget(raw, matchFile, relPath, resPath) {
  const token = raw.replaceAll("\\", "/");
  if (resPath && token === resPath) return "godot-res";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(token) || token.startsWith("data:")) return null;

  const matchDir = posix.dirname(matchFile);
  const dirPrefix = matchDir === "." ? "" : matchDir;

  // Bundler aliases (@/..., ~/...)
  if (token.startsWith("@/") || token.startsWith("~/")) {
    const stripped = posix.normalize(token.slice(2));
    if (stripped === relPath || `src/${stripped}` === relPath) return "alias";
    return null;
  }

  // Root-relative (/assets/hero.png or /images/hero.png for public/images/hero.png)
  if (token.startsWith("/")) {
    const stripped = posix.normalize(token.slice(1));
    if (stripped === relPath || `public/${stripped}` === relPath || `static/${stripped}` === relPath) {
      return "root";
    }
    return null;
  }

  // Relative to matching file's directory (./hero.png, ../assets/hero.png, hero.png)
  const fromFile = posix.normalize(dirPrefix ? posix.join(dirPrefix, token) : token);
  if (fromFile === relPath) return "relative";

  // Repo-root or public/static root relative without leading slash
  if (!token.startsWith("./") && !token.startsWith("../")) {
    const normalized = posix.normalize(token);
    if (normalized === relPath || `public/${normalized}` === relPath || `static/${normalized}` === relPath) {
      return "root";
    }
  }

  return null;
}

function classifyMatchKind(matchFile, lineText, resolvedType) {
  if (resolvedType === "godot-res") return "godot-res";
  const ext = extname(matchFile).toLowerCase();
  if (CSS_EXTS.has(ext) || /\burl\s*\(/i.test(lineText)) return "css-url";
  if (HTML_EXTS.has(ext)) return "html-attr";
  if (ext === ".json") return "json";
  if (CODE_EXTS.has(ext)) {
    if (/\b(import|export|require)\b/.test(lineText)) return "import";
    return "path";
  }
  if (GODOT_EXTS.has(ext)) return "godot-res";
  return "path";
}

// Decodes a candidate path for string-only comparison (never opened on disk).
// Encoded slashes/backslashes remain rejected; %2e/%2e%2e decode to "."/".." so posix.normalize resolves them like a browser.
function safeDecodePathToken(token) {
  if (/%2f|%5c/i.test(token)) return null;
  const segs = token.split("/");
  const out = [];
  for (const seg of segs) {
    try {
      const dec = decodeURIComponent(seg);
      if (dec.includes("/") || dec.includes("\\")) return null;
      out.push(dec);
    } catch {
      return null;
    }
  }
  return out.join("/");
}

function verifyLineForTarget(matchFile, lineText, relPath, base, resPath, {
  decodeToken = false,
  tryDecode = false,
  caseInsensitive = false,
  deadline = Infinity,
  maxLineMatches = MAX_LINE_MATCHES,
  maxCandidateChars = MAX_CANDIDATE_CHARS,
  maxLineCandidateChars = MAX_LINE_CANDIDATE_CHARS,
  onIncomplete = null,
} = {}) {
  const candidates = extractPathCandidates(lineText, base, {
    caseInsensitive,
    deadline,
    maxLineMatches,
    maxCandidateChars,
    maxLineCandidateChars,
    onIncomplete,
  });
  for (let i = 0; i < candidates.length; i++) {
    if ((i & 15) === 0 && Date.now() >= deadline) {
      onIncomplete?.("timeout");
      return null;
    }
    const cand = candidates[i];
    if (!decodeToken) {
      const resolvedType = candidateMatchesTarget(cand, matchFile, relPath, resPath);
      if (resolvedType) return classifyMatchKind(matchFile, lineText, resolvedType);
      if (tryDecode && cand.includes("%")) {
        const decoded = safeDecodePathToken(cand);
        if (decoded) {
          const decodedType = candidateMatchesTarget(decoded, matchFile, relPath, resPath);
          if (decodedType) return classifyMatchKind(matchFile, lineText, decodedType);
        }
      }
    } else {
      const token = safeDecodePathToken(cand);
      if (!token) continue;
      const resolvedType = candidateMatchesTarget(token, matchFile, relPath, resPath);
      if (resolvedType) return classifyMatchKind(matchFile, lineText, resolvedType);
    }
  }
  return null;
}

function hasBoundedLiteral(text, literal, { deadline = Infinity, maxLineMatches = MAX_LINE_MATCHES, onIncomplete = null } = {}) {
  let pos = 0;
  let seen = 0;
  while (pos <= text.length - literal.length) {
    const idx = text.indexOf(literal, pos);
    if (idx < 0) return false;
    seen++;
    if (seen > maxLineMatches) {
      onIncomplete?.("line-too-complex");
      return false;
    }
    if ((seen & 127) === 0 && Date.now() >= deadline) {
      onIncomplete?.("timeout");
      return false;
    }
    if (isBoundaryAfter(text[idx + literal.length])) return true;
    pos = idx + literal.length;
  }
  return false;
}

const isFolderPrefixBoundary = (ch) =>
  ch === undefined || /[\s"'`()[\]{},;=<>:\x00-\x1f\ufffd]/u.test(ch);

const isQuote = (ch) => ch === '"' || ch === "'" || ch === "`";

const isFolderAfterSlash = (ch) =>
  ch === undefined || /[\s"'`()[\]{},;>*<$%+\x00-\x1f\ufffd]/u.test(ch);

const endsWithAt = (text, suffix, endIdx) =>
  endIdx >= suffix.length && text.startsWith(suffix, endIdx - suffix.length);

function skipParentDirsBack(lineText, endIdx) {
  let p = endIdx;
  while (p >= 3 && lineText.startsWith("../", p - 3)) p -= 3;
  return p;
}

function hasValidQuotedPathStart(lineText, idx) {
  if (idx > 0 && isQuote(lineText[idx - 1])) return true;
  if (endsWithAt(lineText, "res://", idx) && isQuote(lineText[idx - 7])) return true;
  if ((endsWithAt(lineText, "@/", idx) || endsWithAt(lineText, "~/", idx) || endsWithAt(lineText, "./", idx)) && isQuote(lineText[idx - 3])) {
    return true;
  }
  if (endsWithAt(lineText, "../", idx)) {
    const p = skipParentDirsBack(lineText, idx);
    return p > 0 && isQuote(lineText[p - 1]);
  }
  if (endsWithAt(lineText, "/", idx) && idx >= 2 && isQuote(lineText[idx - 2])) return true;
  return false;
}

function hasValidFolderPrefix(lineText, idx, isResPath) {
  if (isResPath) {
    if (!endsWithAt(lineText, "res://", idx)) return false;
    return isFolderPrefixBoundary(lineText[idx - 7]);
  }
  if (isFolderPrefixBoundary(lineText[idx - 1])) return true;
  if (endsWithAt(lineText, "res://", idx)) return isFolderPrefixBoundary(lineText[idx - 7]);
  if (endsWithAt(lineText, "@/", idx) || endsWithAt(lineText, "~/", idx) || endsWithAt(lineText, "./", idx)) {
    return isFolderPrefixBoundary(lineText[idx - 3]);
  }
  if (endsWithAt(lineText, "../", idx)) {
    const p = skipParentDirsBack(lineText, idx);
    return isFolderPrefixBoundary(lineText[p - 1]);
  }
  if (endsWithAt(lineText, "/", idx)) {
    return isFolderPrefixBoundary(lineText[idx - 2]);
  }
  return false;
}

function createLineScanState() {
  return {
    openScannedTo: 0,
    lastOpenBreak: -1,
    closeByOpen: new Map(),
    noQuoteAfter: {},
    nextCharByOpen: new Map(),
    plusOrPercentByClose: new Map(),
    lastUnquotedEnd: -1,
    unquotedNextSlash: -1,
    unquotedNextPercent: -1,
    unquotedNextBrace: -1,
  };
}

function findOpeningQuote(lineText, idx, scanState) {
  if (!scanState) {
    for (let i = idx - 1; i >= 0; i--) {
      const ch = lineText[i];
      if (isQuote(ch)) return { quote: ch, index: i };
      if (/[\s()[\]{},;=<>]/u.test(ch)) return null;
    }
    return null;
  }
  while (scanState.openScannedTo < idx) {
    const ch = lineText[scanState.openScannedTo];
    if (isQuote(ch) || /[\s()[\]{},;=<>]/u.test(ch)) {
      scanState.lastOpenBreak = scanState.openScannedTo;
    }
    scanState.openScannedTo++;
  }
  if (scanState.lastOpenBreak >= 0 && isQuote(lineText[scanState.lastOpenBreak])) {
    return { quote: lineText[scanState.lastOpenBreak], index: scanState.lastOpenBreak };
  }
  return null;
}

const PREFIX_CHECK_BEFORE_RE = /(?:\?\.|\.)(?:begins_with|starts_with|startsWith|StartsWith|startswith|ends_with|endsWith|EndsWith|endswith|includes|contains|Contains|indexOf|IndexOf|lastIndexOf|LastIndexOf|find|rfind|findn|rfindn|match|matchn|trim_prefix|strip_prefix|removeprefix)\s*\(\s*$/;
const EQUALITY_CHECK_BEFORE_RE = /(?:===?|!==?)\s*$/;
const GUARD_CHECK_AFTER_RE = /^\s*(?:(?:not\s+)?in\b|===?|!==?)/;

function findClosingQuote(lineText, open, startIdx, scanState, { deadline = Infinity, onIncomplete = null } = {}) {
  const cached = scanState?.closeByOpen.get(open.index);
  if (cached && startIdx >= cached.start) {
    if (cached.close >= startIdx) return cached.close;
    if (cached.close === -1 && startIdx <= cached.end) return -1;
  }
  const noAfter = scanState?.noQuoteAfter[open.quote];
  if (noAfter !== undefined && startIdx >= noAfter) return -1;

  const openEscaped = open.index > 0 && lineText[open.index - 1] === "\\";
  let result = -1;
  let sawQuote = false;
  let hitNewline = false;
  let end = lineText.length;
  for (let j = startIdx; j < lineText.length; j++) {
    if ((j & 4095) === 0 && Date.now() >= deadline) {
      onIncomplete?.("timeout");
      return -1;
    }
    const ch = lineText[j];
    if (ch === "\n" || ch === "\r") {
      hitNewline = true;
      end = j;
      break;
    }
    if (ch === open.quote) sawQuote = true;
    if (openEscaped) {
      if (ch === open.quote && lineText[j - 1] === "\\") {
        result = j;
        end = j;
        break;
      }
      continue;
    }
    if (ch === "\\") {
      if (lineText[j + 1] === open.quote) sawQuote = true;
      j++;
      continue;
    }
    if (ch === open.quote) {
      result = j;
      end = j;
      break;
    }
  }
  if (scanState) {
    scanState.closeByOpen.set(open.index, { start: startIdx, close: result, end });
    if (result === -1 && !sawQuote && !hitNewline) {
      const prev = scanState.noQuoteAfter[open.quote];
      if (prev === undefined || startIdx < prev) scanState.noQuoteAfter[open.quote] = startIdx;
    }
  }
  return result;
}

function isFollowedByPlusOrPercent(lineText, fromIdx, scanState, { deadline = Infinity, onIncomplete = null } = {}) {
  const cached = scanState?.plusOrPercentByClose.get(fromIdx);
  if (cached !== undefined) return cached;
  const limit = Math.min(lineText.length, fromIdx + MAX_PLUS_PERCENT_WS);
  let j = fromIdx;
  while (j < limit && /\s/.test(lineText[j])) {
    if ((j & 4095) === 0 && Date.now() >= deadline) {
      onIncomplete?.("timeout");
      return false;
    }
    j++;
  }
  if (j === limit && j < lineText.length && /\s/.test(lineText[j])) {
    onIncomplete?.("line-too-complex");
    scanState?.plusOrPercentByClose.set(fromIdx, false);
    return false;
  }
  const res = lineText[j] === "+" || lineText[j] === "%";
  scanState?.plusOrPercentByClose.set(fromIdx, res);
  return res;
}

function indexOfInRange(text, ch, fromIdx, endIdx) {
  const code = ch.charCodeAt(0);
  const limit = Math.min(text.length, endIdx);
  for (let i = fromIdx; i < limit; i++) {
    if (text.charCodeAt(i) === code) return i;
  }
  return -1;
}

function nextCharInRange(lineText, ch, fromIdx, endIdx, cache, key) {
  let entry = cache?.get(key);
  if (!entry) {
    entry = {};
    cache?.set(key, entry);
  }
  let pos = entry[ch];
  if (pos === undefined || (pos !== -1 && pos < fromIdx)) {
    pos = indexOfInRange(lineText, ch, fromIdx, endIdx);
    entry[ch] = pos;
  }
  return pos >= fromIdx && pos < endIdx ? pos : -1;
}

/**
 * True when the quoted folder occurrence at `idx` is used purely in a string/path prefix,
 * substring, membership, or equality guard check (e.g. `path.begins_with("res://assets/")`,
 * `path.startsWith("assets/")`, `path.trim_prefix("res://assets/")`, `"res://assets/" in path`,
 * `path === "assets/"`) rather than a dynamic load or directory traversal.
 */
function isPrefixOrGuardCheck(lineText, idx, afterFolderIdx, scanState, opts) {
  const open = findOpeningQuote(lineText, idx, scanState);
  if (!open) return false;
  const beforeOpen = lineText.slice(Math.max(0, open.index - 64), open.index);
  if (PREFIX_CHECK_BEFORE_RE.test(beforeOpen) || EQUALITY_CHECK_BEFORE_RE.test(beforeOpen)) {
    return true;
  }
  const closeIdx = findClosingQuote(lineText, open, afterFolderIdx, scanState, opts);
  if (closeIdx < 0) return false;
  const afterClose = lineText.slice(closeIdx + 1, closeIdx + 24);
  return GUARD_CHECK_AFTER_RE.test(afterClose);
}

/**
 * True when text after `folder/` on the same line represents a dynamic/partial filename load:
 * immediately a delimiter/template/wildcard marker, OR up to the closing quote (or unquoted
 * token end, e.g. `path=res://art/chars/hero_` in `.cfg`/`.ini`) contains `%`/`{`, OR the closing
 * quote is followed by `+`/`%` (allowing whitespace), OR it is a strict prefix of `targetBase`
 * (e.g. `"hero_"` or `hero_` for `hero_1.png`). Subfolder literals like `"art/sub/"` only count
 * when the immediate child segment itself contains `%` or `{`.
 */
function isDynamicAfterSlash(lineText, idx, afterSlashIdx, targetBase, scanState, opts) {
  if (isFolderAfterSlash(lineText[afterSlashIdx])) return true;

  const open = findOpeningQuote(lineText, idx, scanState);
  if (!open) {
    // Unquoted partial prefix / dynamic token (e.g. `path=res://art/chars/hero_` in .cfg/.ini).
    let endIdx;
    if (scanState && afterSlashIdx <= scanState.lastUnquotedEnd) {
      endIdx = scanState.lastUnquotedEnd;
    } else {
      endIdx = afterSlashIdx;
      while (endIdx < lineText.length && !isUnquotedRestStop(lineText[endIdx])) {
        if ((endIdx & 4095) === 0 && opts?.deadline && Date.now() >= opts.deadline) {
          opts.onIncomplete?.("timeout");
          return false;
        }
        endIdx++;
      }
      if (scanState) {
        scanState.lastUnquotedEnd = endIdx;
        scanState.unquotedNextSlash = -1;
        scanState.unquotedNextPercent = -1;
        scanState.unquotedNextBrace = -1;
      }
    }
    const restLen = endIdx - afterSlashIdx;
    if (restLen <= 0) return true;

    let slashPos = -1;
    let pctPos = -1;
    let bracePos = -1;
    if (scanState) {
      if (scanState.unquotedNextSlash < afterSlashIdx) {
        const f = indexOfInRange(lineText, "/", afterSlashIdx, endIdx);
        scanState.unquotedNextSlash = f >= 0 ? f : endIdx;
      }
      if (scanState.unquotedNextPercent < afterSlashIdx) {
        const f = indexOfInRange(lineText, "%", afterSlashIdx, endIdx);
        scanState.unquotedNextPercent = f >= 0 ? f : endIdx;
      }
      if (scanState.unquotedNextBrace < afterSlashIdx) {
        const f = indexOfInRange(lineText, "{", afterSlashIdx, endIdx);
        scanState.unquotedNextBrace = f >= 0 ? f : endIdx;
      }
      slashPos = scanState.unquotedNextSlash < endIdx ? scanState.unquotedNextSlash : -1;
      pctPos = scanState.unquotedNextPercent < endIdx ? scanState.unquotedNextPercent : -1;
      bracePos = scanState.unquotedNextBrace < endIdx ? scanState.unquotedNextBrace : -1;
    } else {
      slashPos = indexOfInRange(lineText, "/", afterSlashIdx, endIdx);
      pctPos = indexOfInRange(lineText, "%", afterSlashIdx, endIdx);
      bracePos = indexOfInRange(lineText, "{", afterSlashIdx, endIdx);
    }

    if (slashPos >= 0) {
      return (pctPos >= 0 && pctPos < slashPos) || (bracePos >= 0 && bracePos < slashPos);
    }
    if (pctPos >= 0 || bracePos >= 0) return true;
    if (targetBase && restLen < targetBase.length && targetBase.startsWith(lineText.slice(afterSlashIdx, endIdx))) {
      return true;
    }
    return false;
  }

  const closeIdx = findClosingQuote(lineText, open, afterSlashIdx, scanState, opts);
  if (closeIdx < 0) return false;

  const restLen = closeIdx - afterSlashIdx;
  if (restLen <= 0) return true;

  const cache = scanState?.nextCharByOpen;
  const slashPos = nextCharInRange(lineText, "/", afterSlashIdx, closeIdx, cache, open.index);
  const pctPos = nextCharInRange(lineText, "%", afterSlashIdx, closeIdx, cache, open.index);
  const bracePos = nextCharInRange(lineText, "{", afterSlashIdx, closeIdx, cache, open.index);

  if (slashPos >= 0) {
    return (pctPos >= 0 && pctPos < slashPos) || (bracePos >= 0 && bracePos < slashPos);
  }

  if (pctPos >= 0 || bracePos >= 0) return true;
  if (isFollowedByPlusOrPercent(lineText, closeIdx + 1, scanState, opts)) return true;
  if (targetBase && restLen < targetBase.length && targetBase.startsWith(lineText.slice(afterSlashIdx, closeIdx))) {
    return true;
  }

  return false;
}

function extractRelativePrefix(lineText, idx) {
  if (endsWithAt(lineText, "./", idx) && !endsWithAt(lineText, "../", idx)) {
    const p = idx - 2;
    return p > 0 && isQuote(lineText[p - 1]) ? "./" : null;
  }
  if (endsWithAt(lineText, "../", idx)) {
    const p = skipParentDirsBack(lineText, idx);
    return p > 0 && isQuote(lineText[p - 1]) ? lineText.slice(p, idx) : null;
  }
  return null;
}

/**
 * Find the resolved repo-relative ancestor folder when `lineText` references `folder`
 * via a quote-anchored `./` or `../` relative path resolved against `matchFile`.
 */
function findRelativeFolderMatch(lineText, folder, targetBase, matchFile, targetAncestors, {
  deadline = Infinity,
  maxLineMatches = MAX_LINE_MATCHES,
  onIncomplete = null,
} = {}) {
  const matchDir = matchFile ? posix.dirname(matchFile) : ".";
  const dirPrefix = matchDir === "." ? "" : matchDir;
  const scanState = createLineScanState();
  const scanOpts = { deadline, onIncomplete };
  let pos = 0;
  let seen = 0;
  while (pos <= lineText.length - folder.length) {
    const idx = lineText.indexOf(folder, pos);
    if (idx < 0) return null;
    pos = idx + folder.length;
    seen++;
    if (seen > maxLineMatches) {
      onIncomplete?.("line-too-complex");
      return null;
    }
    if ((seen & 127) === 0 && Date.now() >= deadline) {
      onIncomplete?.("timeout");
      return null;
    }
    const prefix = extractRelativePrefix(lineText, idx);
    if (!prefix) continue;
    if (lineText[idx + folder.length] !== "/") continue;
    if (isPrefixOrGuardCheck(lineText, idx, idx + folder.length + 1, scanState, scanOpts)) continue;
    if (!isDynamicAfterSlash(lineText, idx, idx + folder.length + 1, targetBase, scanState, scanOpts)) continue;
    const resolved = posix.normalize(dirPrefix ? posix.join(dirPrefix, `${prefix}${folder}`) : `${prefix}${folder}`);
    if (matchFile && targetAncestors && !targetAncestors.has(resolved)) continue;
    return resolved;
  }
  return null;
}

/**
 * True when `lineText` mentions `folder` as a directory (no trailing slash or a trailing slash
 * followed by a delimiter, template/wildcard marker, or dynamic/partial filename), rather than
 * a concrete sibling file like `docs/art_templates/other.png`.
 * When `quotedPathStart` is true (depth-1 non-res:// folders), require a quote-anchored path start
 * and a trailing `/` so ordinary prose mentions of words like "art" do not trigger maybe/unsure.
 * When `relativePrefix` is set, require a quote-anchored `./` or `../` prefix that resolves to
 * an ancestor directory of the target asset relative to `matchFile`.
 */
function lineMentionsFolder(
  lineText,
  folder,
  isResPath,
  {
    quotedPathStart = false,
    targetBase = null,
    matchFile = null,
    targetAncestors = null,
    relativePrefix = null,
    deadline = Infinity,
    maxLineMatches = MAX_LINE_MATCHES,
    onIncomplete = null,
  } = {},
) {
  if (relativePrefix) {
    return findRelativeFolderMatch(lineText, folder, targetBase, matchFile, targetAncestors, {
      deadline,
      maxLineMatches,
      onIncomplete,
    }) !== null;
  }
  const scanState = createLineScanState();
  const scanOpts = { deadline, onIncomplete };
  let pos = 0;
  let seen = 0;
  while (pos <= lineText.length - folder.length) {
    const idx = lineText.indexOf(folder, pos);
    if (idx < 0) return false;
    pos = idx + folder.length;
    seen++;
    if (seen > maxLineMatches) {
      onIncomplete?.("line-too-complex");
      return false;
    }
    if ((seen & 127) === 0 && Date.now() >= deadline) {
      onIncomplete?.("timeout");
      return false;
    }
    const after = lineText[idx + folder.length];
    if (quotedPathStart) {
      if (!hasValidQuotedPathStart(lineText, idx)) continue;
      if (
        after === "/" &&
        !isPrefixOrGuardCheck(lineText, idx, idx + folder.length + 1, scanState, scanOpts) &&
        isDynamicAfterSlash(lineText, idx, idx + folder.length + 1, targetBase, scanState, scanOpts)
      ) {
        return true;
      }
      continue;
    }
    if (!hasValidFolderPrefix(lineText, idx, isResPath)) continue;
    if (isBoundaryAfter(after)) {
      if (isPrefixOrGuardCheck(lineText, idx, idx + folder.length, scanState, scanOpts)) continue;
      return true;
    }
    if (
      after === "/" &&
      !isPrefixOrGuardCheck(lineText, idx, idx + folder.length + 1, scanState, scanOpts) &&
      isDynamicAfterSlash(lineText, idx, idx + folder.length + 1, targetBase, scanState, scanOpts)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Build ancestor folder paths to check for folder-only / runtime-built references.
 *
 * Depth rule: check every ancestor folder at depth >= 2, ordered deepest first
 * (for example, "docs/art_templates/boards/customs_depot/ground_template.png" checks
 * "docs/art_templates/boards/customs_depot", "docs/art_templates/boards", and
 * "docs/art_templates"). For depth 1 (for example, "art/", "assets/"), check both
 * `res://<top>/` and quote-anchored `<top>/` (such as `"art/" + name` or `'assets/' + file`)
 * without matching ordinary prose words. Also check `public/` and `static/` stripped folders
 * (matching direct-reference rules) and `./<subpath>/` or `../<subpath>/` relative folder literals.
 */
function getSearchableParentFolders(relPath, resRelPath, { onTruncated = null } = {}) {
  const seen = new Set();
  const out = [];
  const addAncestors = (p, isResPath, minDepth) => {
    const dir = posix.dirname(p);
    if (!dir || dir === ".") return;
    const parts = dir.split("/").filter(Boolean);
    for (let d = parts.length; d >= minDepth; d--) {
      const folder = parts.slice(0, d).join("/");
      const key = `${isResPath ? "res:" : "rel:"}${folder}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ folder, isResPath, quotedPathStart: false });
    }
  };
  const addDepthOne = (p, { includeRes = true } = {}) => {
    const dir = posix.dirname(p);
    if (!dir || dir === ".") return;
    const top = dir.split("/").filter(Boolean)[0];
    if (!top) return;
    if (includeRes) {
      const resKey = `res:${top}`;
      if (!seen.has(resKey)) {
        seen.add(resKey);
        out.push({ folder: top, isResPath: true, quotedPathStart: false });
      }
    }
    const quotedKey = `quoted:${top}`;
    if (!seen.has(quotedKey)) {
      seen.add(quotedKey);
      out.push({ folder: top, isResPath: false, quotedPathStart: true });
    }
  };
  addAncestors(relPath, false, 2);
  if (resRelPath && resRelPath !== relPath) {
    addAncestors(resRelPath, true, 2);
  }
  // Depth-1 folder checks: res://<top>/ and quoted path start "<top>/" (no bare word matching).
  addDepthOne(resRelPath || relPath, { includeRes: true });

  // Web-root stripped folders (public/, static/) match direct-reference rules.
  for (const webRoot of ["public/", "static/"]) {
    if (relPath.startsWith(webRoot)) {
      const stripped = relPath.slice(webRoot.length);
      if (stripped.includes("/")) {
        addAncestors(stripped, false, 2);
        addDepthOne(stripped, { includeRes: false });
      }
    }
  }

  // Relative subpath folder literals (./<subpath>/ and ../<subpath>/) verified against matchFile's dir.
  const dir = posix.dirname(relPath);
  if (dir && dir !== ".") {
    const parts = dir.split("/").filter(Boolean);
    if (parts.length >= 2) {
      const MAX_REL_SUBPATHS = 12;
      let added = 0;
      outer: for (let end = parts.length; end >= 2; end--) {
        for (let start = 1; start < end; start++) {
          const folder = parts.slice(start, end).join("/");
          const missingPrefixes = ["./", "../"].filter((p) => !seen.has(`relpfx:${p}${folder}`));
          if (missingPrefixes.length === 0) continue;
          if (added >= MAX_REL_SUBPATHS) {
            onTruncated?.("deep-folder-subpaths");
            break outer;
          }
          for (const relativePrefix of missingPrefixes) {
            seen.add(`relpfx:${relativePrefix}${folder}`);
            out.push({ folder, isResPath: false, quotedPathStart: false, relativePrefix });
          }
          added++;
        }
      }
    }
  }

  return out;
}

const USAGE_REASON_LABELS = {
  "line-too-complex": "a line was too complex to check fully",
  "deep-folder-subpaths": "folder nesting was too deep to check every relative path",
};

function formatUsageReason(reason) {
  return USAGE_REASON_LABELS[reason] ?? reason;
}

function buildUsageNote(state, incompleteReasons, skipped = []) {
  const formattedReasons = incompleteReasons.map(formatUsageReason);
  if (state === "used") {
    if (formattedReasons.length) {
      return `Direct use found, but the scan did not finish completely (${formattedReasons.join(", ")}); the reference list may be incomplete.`;
    }
    return "Static scan of direct references and folder mentions (including top-level res:// and quoted folder paths).";
  }
  if (state === "incomplete") {
    const detail = formattedReasons.length ? ` (${formattedReasons.join(", ")})` : "";
    return `Scan was truncated or did not finish completely${detail}; cannot confirm whether this asset is unused.`;
  }
  if (state === "maybe") {
    return "No direct file reference found, but a parent folder of this asset is mentioned; treat it as possibly used.";
  }
  const skippedNote = skipped.length ? ` (Skipped: ${skipped.join(", ")}.)` : "";
  return `No direct use or parent-folder mention found. Runtime names built without a folder literal cannot be found by a static scan.${skippedNote}`;
}

/**
 * Bounded, read-only scan of direct and parent-folder references to `rawPath` inside `cwd`.
 */
export async function scanDarkroomUsage(cwd, rawPath, {
  signal,
  timeoutMs = SEARCH_TIMEOUT_MS,
  max = SEARCH_MAX_MATCHES,
  rg = findRg(),
  maxLineChars = MAX_LINE_CHARS,
  maxLineMatches = MAX_LINE_MATCHES,
  maxStdoutBuf = MAX_STDOUT_BUF,
  maxStdoutBytes = MAX_STDOUT_BYTES,
  onBeforeFinalCheck,
  maxActive = MAX_ACTIVE_SCANS,
  maxQueued = MAX_QUEUED_SCANS,
  gitEnv: customGitEnv,
} = {}) {
  const confined = confineAssetPath(cwd, rawPath);
  if (confined.error) return confined;
  const { relPath, absPath, realCwd, stat: initialStat } = confined;

  const slot = await acquireScanSlot(signal, { maxActive, maxQueued });
  if (!slot.ok) {
    if (slot.aborted) {
      return {
        ok: true,
        path: relPath,
        uid: null,
        state: "incomplete",
        inGame: "unsure",
        usedBy: [],
        possibleUses: [],
        unused: false,
        truncated: true,
        incomplete: true,
        incompleteReasons: ["aborted"],
        skipped: [],
        note: buildUsageNote("incomplete", ["aborted"], []),
      };
    }
    return { error: slot.error, status: slot.status };
  }

  try {
    const base = posix.basename(relPath);
    const godotRootRel = findGodotRootRel(realCwd, relPath);
    const resRelPath = godotRootRel === null || godotRootRel === ""
      ? relPath
      : relPath.slice(godotRootRel.length + 1);
    const resPath = `res://${resRelPath}`;

    const byKey = new Map();
    const possibleByKey = new Map();
    const fileSafetyCache = new Map();
    const dataLookupCache = new Map();
    const incompleteReasonsSet = new Set();
    const skippedSet = new Set();
    let truncated = false;
    let incomplete = false;

    const markIncomplete = (reason) => {
      truncated = true;
      incomplete = true;
      if (reason) incompleteReasonsSet.add(reason);
    };

    const deadline = Date.now() + timeoutMs;
    const remaining = () => Math.max(0, deadline - Date.now());

    const importRes = readConfinedTextState(realCwd, `${absPath}.import`);
    let importUid = null;
    if (importRes.status === "ok") {
      importUid = parseGodotImportUid(importRes.text);
      if (!importUid && hasGodotImportUidLine(importRes.text)) {
        markIncomplete("uid-unresolved");
      }
    } else if (importRes.status === "error") {
      markIncomplete("unreadable-sidecar");
    }

    const uidRes = readConfinedTextState(realCwd, `${absPath}.uid`);
    let sidecarUid = null;
    if (uidRes.status === "ok") {
      sidecarUid = parseGodotUidSidecar(uidRes.text);
      if (!sidecarUid) markIncomplete("uid-unresolved");
    } else if (uidRes.status === "error") {
      markIncomplete("uid-unresolved");
    }

    const uids = [...new Set([importUid, sidecarUid].filter(Boolean))];
    const uid = uids[0] ?? null;

    const gitEnv = customGitEnv ?? safeGitEnv();
    let inGit = false;
    if (signal?.aborted) {
      markIncomplete("aborted");
    } else if (remaining() <= 0) {
      markIncomplete("timeout");
    } else {
      const gitProbe = await isGitRepo(realCwd, gitEnv, remaining());
      inGit = gitProbe.inGit;
      if (gitProbe.error && lstatSync(join(realCwd, ".git"), { throwIfNoEntry: false })) {
        markIncomplete(remaining() <= 0 ? "timeout" : "submodule");
      }
    }
    await inspectProjectGuards(realCwd, markIncomplete, {
      deadline,
      signal,
      recordSkipped: (dir) => skippedSet.add(dir),
    });
    await inspectSubmodules(realCwd, inGit, gitEnv, markIncomplete, { deadline, signal });

    const absorbSearchMeta = (r) => {
      if (r.incomplete || r.truncated) {
        truncated = true;
        incomplete = true;
        for (const reason of r.reasons ?? []) incompleteReasonsSet.add(reason);
        if (!(r.reasons?.length)) incompleteReasonsSet.add("truncated");
      }
    };

    const formatEntry = (file, line, matchKind, text, extra = {}) => {
      const redacted = isCredentialFile(file);
      const binary = Boolean(extra.binary) || BINARY_RESOURCE_EXTS.has(posix.extname(file.toLowerCase()));
      const rest = { ...extra };
      delete rest.binary;
      return {
        file,
        line,
        matchKind,
        ...rest,
        preview: redacted || binary ? null : clipPreview(text),
        ...(redacted ? { redacted: true } : {}),
        ...(binary ? { binary: true } : {}),
      };
    };

    const addMatch = (file, line, matchKind, text, binary = false) => {
      if (isSkippedMatchFile(file, relPath)) return;
      if (!isSafeMatchFile(realCwd, file, fileSafetyCache)) {
        markIncomplete("unsafe-match-file");
        return;
      }
      const key = `${file}:${line}`;
      possibleByKey.delete(key);
      const existing = byKey.get(key);
      if (!existing) {
        byKey.set(key, formatEntry(file, line, matchKind, text, { binary }));
      } else if (matchKind === "godot-uid" && existing.matchKind !== "godot-uid") {
        existing.matchKind = "godot-uid";
      }
    };

    const addPossible = (file, line, folder, text, binary = false) => {
      if (isSkippedMatchFile(file, relPath)) return;
      if (!isSafeMatchFile(realCwd, file, fileSafetyCache)) {
        markIncomplete("unsafe-match-file");
        return;
      }
      const key = `${file}:${line}`;
      if (byKey.has(key) || possibleByKey.has(key)) return;
      possibleByKey.set(key, formatEntry(file, line, "folder", text, { folder, binary }));
    };

    const runSearch = async (literal, { filter, caseSensitive = true } = {}) => {
      if (signal?.aborted) {
        markIncomplete("aborted");
        return [];
      }
      const left = remaining();
      if (left <= 0) {
        markIncomplete("timeout");
        return [];
      }
      const r = await runLiteralSearch(realCwd, literal, {
        signal,
        timeoutMs: left,
        max,
        rg,
        gitEnv,
        caseSensitive,
        maxLineChars,
        maxStdoutBuf,
        maxStdoutBytes,
        filter,
      });
      absorbSearchMeta(r);
      return r.matches;
    };

    // 1. Godot uid:// references (from .import and/or .uid sidecars)
    for (const targetUid of uids) {
      if (signal?.aborted) {
        markIncomplete("aborted");
        break;
      }
      if (Date.now() >= deadline) {
        markIncomplete("timeout");
        break;
      }
      const matches = await runSearch(targetUid);
      for (const m of matches) {
        if (Date.now() >= deadline) {
          markIncomplete("timeout");
          break;
        }
        if (hasBoundedLiteral(m.text, targetUid, { deadline, maxLineMatches, onIncomplete: markIncomplete })) {
          addMatch(m.file, m.line, "godot-uid", m.text, m.binary);
        }
      }
    }

    // 2. Direct Godot res:// path search when in a subdirectory (avoids drowning under common basenames)
    if (relPath.includes("/") && !signal?.aborted) {
      const matches = await runSearch(resPath);
      for (const m of matches) {
        if (Date.now() >= deadline) {
          markIncomplete("timeout");
          break;
        }
        if (hasBoundedLiteral(m.text, resPath, { deadline, maxLineMatches, onIncomplete: markIncomplete })) {
          addMatch(m.file, m.line, "godot-res", m.text, m.binary);
        }
      }
    } else if (signal?.aborted) {
      markIncomplete("aborted");
    }

    // 3. Basename search + path resolution against relPath (catches relative, root-relative, alias, CSS, HTML, JSON, Godot,
    // and percent-encoded parent folder names such as `my%20art/hero.png`).
    if (!signal?.aborted) {
      const matches = await runSearch(base);
      for (const m of matches) {
        if (Date.now() >= deadline) {
          markIncomplete("timeout");
          break;
        }
        if (isSkippedMatchFile(m.file, relPath)) continue;
        const kind = verifyLineForTarget(m.file, m.text, relPath, base, resPath, {
          tryDecode: true,
          deadline,
          maxLineMatches,
          onIncomplete: markIncomplete,
        });
        if (kind) addMatch(m.file, m.line, kind, m.text, m.binary);
      }
    } else {
      markIncomplete("aborted");
    }

    // 3b. URL-encoded basename search (case-insensitive to catch lowercase/mixed-case %c3%a9 escapes;
    // decoded strings are compared strictly case-sensitively and never opened).
    const encodedBase = encodeURIComponent(base);
    if (encodedBase !== base && !signal?.aborted) {
      const matches = await runSearch(encodedBase, { caseSensitive: false });
      for (const m of matches) {
        if (Date.now() >= deadline) {
          markIncomplete("timeout");
          break;
        }
        if (isSkippedMatchFile(m.file, relPath)) continue;
        const kind = verifyLineForTarget(m.file, m.text, relPath, encodedBase, resPath, {
          decodeToken: true,
          caseInsensitive: true,
          deadline,
          maxLineMatches,
          onIncomplete: markIncomplete,
        });
        if (kind) addMatch(m.file, m.line, kind, m.text, m.binary);
      }
    }

    // 4. Parent-folder mention search (depth >= 2, depth 1 res:// and quoted path starts,
    // public/static stripped folders, and ./ or ../ relative subpaths) to flag folder-only /
    // runtime-built loads. Filter while streaming so concrete sibling paths do not consume the match cap.
    if (!signal?.aborted) {
      const targetAncestors = new Set();
      const targetDir = posix.dirname(relPath);
      if (targetDir && targetDir !== ".") {
        const dirParts = targetDir.split("/").filter(Boolean);
        for (let d = dirParts.length; d >= 1; d--) {
          targetAncestors.add(dirParts.slice(0, d).join("/"));
        }
      }
      const parentFolders = getSearchableParentFolders(relPath, resRelPath, {
        onTruncated: (reason) => markIncomplete(reason),
      });
      for (const { folder, isResPath, quotedPathStart, relativePrefix = null } of parentFolders) {
        if (signal?.aborted) {
          markIncomplete("aborted");
          break;
        }
        if (Date.now() >= deadline) {
          markIncomplete("timeout");
          break;
        }
        const literal = isResPath
          ? `res://${folder}`
          : relativePrefix
            ? `${relativePrefix}${folder}/`
            : quotedPathStart
              ? `${folder}/`
              : folder;
        const matches = await runSearch(literal, {
          filter: (m) =>
            !isSkippedMatchFile(m.file, relPath) &&
            lineMentionsFolder(m.text, folder, isResPath, {
              quotedPathStart,
              targetBase: base,
              matchFile: m.file,
              targetAncestors,
              relativePrefix,
              deadline,
              maxLineMatches,
              onIncomplete: markIncomplete,
            }),
        });
        for (const m of matches) {
          if (Date.now() >= deadline) {
            markIncomplete("timeout");
            break;
          }
          const folderLabel = isResPath
            ? `res://${folder}`
            : relativePrefix
              ? findRelativeFolderMatch(m.text, folder, base, m.file, targetAncestors, {
                  deadline,
                  maxLineMatches,
                  onIncomplete: markIncomplete,
                }) ?? folder
              : folder;
          addPossible(m.file, m.line, folderLabel, m.text, m.binary);
        }
      }
    } else {
      markIncomplete("aborted");
    }

    let usedBy = Array.from(byKey.values()).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    if (usedBy.length > max) {
      usedBy = usedBy.slice(0, max);
      markIncomplete("cap");
    }

    let possibleUses = Array.from(possibleByKey.values()).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
    if (possibleUses.length > max) {
      possibleUses = possibleUses.slice(0, max);
      markIncomplete("cap");
    }

    // One-step lookup: a data file counts as "game" only when game code mentions it by path or name.
    // Cached per scan; if the lookup is cut short, treat the entry as "game" (cautious side).
    const isDataFileReferencedByGame = async (dataFile) => {
      if (dataLookupCache.has(dataFile)) return dataLookupCache.get(dataFile);
      if (signal?.aborted) {
        markIncomplete("aborted");
        const res = { kind: "game", confirmed: false, incomplete: true };
        dataLookupCache.set(dataFile, res);
        return res;
      }
      const left = remaining();
      if (left <= 0) {
        markIncomplete("timeout");
        const res = { kind: "game", confirmed: false, incomplete: true };
        dataLookupCache.set(dataFile, res);
        return res;
      }
      const dataBase = posix.basename(dataFile);
      const r = await runLiteralSearch(realCwd, dataBase, {
        signal,
        timeoutMs: left,
        max: 1,
        rg,
        gitEnv,
        maxLineChars,
        maxStdoutBuf,
        maxStdoutBytes,
        stopAfterMatch: true,
        filter: (m) =>
          m.file !== dataFile &&
          !isSkippedMatchFile(m.file, dataFile) &&
          classifyFileRole(m.file) === "game" &&
          hasBoundedFileName(m.text, dataBase, { deadline, maxLineMatches, onIncomplete: markIncomplete }),
      });
      if (r.matches.length > 0) {
        const res = { kind: "game", confirmed: true, incomplete: false };
        dataLookupCache.set(dataFile, res);
        return res;
      }
      if (r.incomplete || r.truncated) {
        absorbSearchMeta(r);
        const res = { kind: "game", confirmed: false, incomplete: true };
        dataLookupCache.set(dataFile, res);
        return res;
      }
      const res = { kind: "listed", confirmed: true, incomplete: false };
      dataLookupCache.set(dataFile, res);
      return res;
    };

    let hasConfirmedGameUse = false;
    let hasUnconfirmedGameUse = false;
    for (const entry of usedBy) {
      const role = classifyFileRole(entry.file);
      if (role === "game") {
        entry.kind = "game";
        hasConfirmedGameUse = true;
      } else if (role === "listed") {
        entry.kind = "listed";
      } else {
        const lookup = await isDataFileReferencedByGame(entry.file);
        entry.kind = lookup.kind;
        if (lookup.kind === "game") {
          if (lookup.confirmed) hasConfirmedGameUse = true;
          else hasUnconfirmedGameUse = true;
        }
      }
    }

    let hasGameMaybe = false;
    if (!hasConfirmedGameUse && !hasUnconfirmedGameUse && !incomplete) {
      const possibleDataFiles = [];
      for (const entry of possibleUses) {
        const role = classifyFileRole(entry.file);
        if (role === "game") {
          hasGameMaybe = true;
          break;
        }
        if (role === "data") possibleDataFiles.push(entry.file);
      }
      if (!hasGameMaybe) {
        for (const dataFile of possibleDataFiles) {
          const lookup = await isDataFileReferencedByGame(dataFile);
          if (lookup.kind === "game") {
            hasGameMaybe = true;
            break;
          }
        }
      }
    }

    // L3: Re-check target picture just before returning unused: true.
    if (onBeforeFinalCheck) {
      await onBeforeFinalCheck({ absPath, relPath, realCwd });
    }
    if (!isSameAssetFile(realCwd, relPath, initialStat)) {
      markIncomplete("asset-changed");
    }

    const incompleteReasons = Array.from(incompleteReasonsSet);
    const skipped = Array.from(skippedSet).sort();
    const state = usedBy.length > 0
      ? "used"
      : incomplete
        ? "incomplete"
        : possibleUses.length > 0
          ? "maybe"
          : "none-found";
    const unused = !incomplete && usedBy.length === 0 && possibleUses.length === 0;
    const inGame = hasConfirmedGameUse
      ? "yes"
      : (incomplete || hasUnconfirmedGameUse || hasGameMaybe)
        ? "unsure"
        : "no";

    return {
      ok: true,
      path: relPath,
      uid,
      state,
      inGame,
      usedBy,
      possibleUses,
      unused,
      truncated,
      incomplete,
      incompleteReasons,
      skipped,
      note: buildUsageNote(state, incompleteReasons, skipped),
    };
  } finally {
    slot.release();
  }
}

/** GET /__vibesquad/darkroom/usage?project=&cwd=&path= */
export async function handleDarkroomUsage(req, res, roots, sendJson) {
  const fail = (status, error) => sendJson(res, status, { ok: false, error });
  if (req.method !== "GET") return fail(405, "method not allowed");
  const params = new URL(req.url, "http://x").searchParams;
  const project = params.get("project");
  if (!safeProject(project)) return fail(400, "invalid project");
  const c = await confineReq(params.get("cwd"), roots);
  if (c.error) return fail(c.status ?? 400, c.error);

  const ac = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) ac.abort();
  });

  const result = await scanDarkroomUsage(c.cwd, params.get("path"), { signal: ac.signal });
  if (ac.signal.aborted) return;
  if (result.error) return fail(result.status ?? 400, result.error);
  return sendJson(res, 200, result);
}
