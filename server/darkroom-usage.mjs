import { spawn, execFile } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { extname, join, posix, sep } from "node:path";
import { confineReq, findRg, gitGrepArgs, SEARCH_MAX_LINE, SEARCH_MAX_MATCHES, SEARCH_TIMEOUT_MS } from "./file-search.mjs";

const MAX_IMPORT_BYTES = 256 * 1024;
// Full hit lines are verified up to MAX_LINE_CHARS before giving up as incomplete (never silently sliced).
const MAX_LINE_CHARS = 512 * 1024;
const MAX_STDOUT_BUF = 2 * 1024 * 1024;
// Separate total-output byte budget for streaming searches (keeps busy-folder scans bounded).
const MAX_STDOUT_BYTES = 64 * 1024 * 1024;
const BLOCKED_SEGMENTS = new Set([".git", ".trash", ".registry", "node_modules"]);
const SKIP_MATCH_DIRS = new Set([".git", ".trash", ".registry", ".godot", ".vibesquad", "node_modules"]);

const CREDENTIAL_DIRS = new Set([".ssh", ".gnupg", ".aws", ".kube", "credentials"]);
const CREDENTIAL_EXTS = new Set([".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx", ".ppk", ".ovpn"]);
const CREDENTIAL_NAMES = new Set([
  ".npmrc", ".pypirc", ".netrc", ".pgpass", ".htpasswd", ".git-credentials",
  ".dockercfg", "shadow", "master.key", "secret.key", "private.key",
  "credentials", "secrets", ".secret", ".secrets",
]);
const CREDENTIAL_DATA_NAME_RE = /^(?:credentials|secrets?|auth|tokens?)\.(?:json|ya?ml|toml|ini|cfg|conf|env|txt|xml|properties)$/i;
const CREDENTIAL_PREFIX_RE = /^(?:service[-_]?account|client[-_]?secret).*\.(?:json|ya?ml|toml|ini|cfg|conf|env)$/i;
const SSH_KEY_RE = /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\..+)?$/i;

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
  if (base === ".env" || base.startsWith(".env.") || base.startsWith(".env-")) return true;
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

/** Read a confined non-symlink UTF-8 file up to `maxBytes`; returns null if missing or unsafe. */
function readConfinedText(realCwd, absPath, maxBytes = MAX_IMPORT_BYTES) {
  const st = lstatSync(absPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null;
  let real;
  try {
    real = realpathSync(absPath);
  } catch {
    return null;
  }
  if (!insideDir(real, realCwd) || normPath(real) !== normPath(absPath)) return null;
  let fd;
  try {
    fd = openSync(absPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== st.dev || opened.ino !== st.ino || opened.size > maxBytes) {
      return null;
    }
    return readFileSync(fd, "utf8");
  } catch {
    return null;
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

const isGitRepo = (cwd) => new Promise((ok) => {
  try {
    execFile("git", ["rev-parse", "--is-inside-work-tree"], { cwd, windowsHide: true, timeout: 5000, encoding: "utf8" }, (err, out) =>
      ok(!err && String(out).trim() === "true"),
    );
  } catch {
    ok(false);
  }
});

function usageRgArgs(literal) {
  // Omit --max-columns so long lines are verified in full; include --hidden (minus SKIP_MATCH_DIRS)
  // so unignored dotfiles like .env are still scanned (and counted without preview).
  const args = [
    "--json", "--no-config", "--line-number", "--column",
    "--case-sensitive", "--fixed-strings", "--hidden",
  ];
  for (const dir of SKIP_MATCH_DIRS) {
    args.push("--glob", `!${dir}`, "--glob", `!${dir}/**`);
  }
  args.push("-e", literal, "--", ".");
  return args;
}

function parseGitGrepRaw(line) {
  const a = line.indexOf("\0");
  const b = a < 0 ? -1 : line.indexOf("\0", a + 1);
  const c = b < 0 ? -1 : line.indexOf("\0", b + 1);
  if (c < 0) return null;
  const lineNo = Number(line.slice(a + 1, b));
  const col = Number(line.slice(b + 1, c));
  if (!Number.isInteger(lineNo) || lineNo < 1) return null;
  const text = line.slice(c + 1).replace(/\r$/, "");
  return { file: slash(line.slice(0, a)), line: lineNo, col: Number.isInteger(col) && col > 0 ? col : 1, text };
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
  const text = d.lines?.text;
  if (typeof file !== "string" || !Number.isInteger(lineNo) || typeof text !== "string") {
    return { unparseable: true };
  }
  const start = d.submatches?.[0]?.start;
  return {
    file: slash(file),
    line: lineNo,
    col: Number.isInteger(start) ? start + 1 : 1,
    text: text.replace(/\r?\n$/, ""),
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
  inGit,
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
  const opts = { q: literal, regex: false, caseSensitive: true };
  const args = rg ? usageRgArgs(literal) : gitGrepArgs(opts, { noIndex: !inGit });
  const parse = rg ? parseRgRaw : parseGitGrepRaw;

  return new Promise((done) => {
    const matches = [];
    const reasons = new Set();
    let truncated = false;
    let incomplete = false;
    let timedOut = false;
    let stopped = false;
    let buf = "";
    let bytesRead = 0;
    let settled = false;
    let killTimer = null;
    const addIncomplete = (reason) => {
      truncated = true;
      incomplete = true;
      if (reason) reasons.add(reason);
    };
    const child = spawn(cmd, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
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
    child.stderr.on("data", () => {});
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
        const m = parse(rawLine);
        if (!m) continue;
        if (m.unparseable) {
          addIncomplete("unreadable-match");
          continue;
        }
        if (filter && !filter(m)) continue;
        if (matches.length >= max) {
          addIncomplete("cap");
          buf = "";
          stop();
          return;
        }
        matches.push(m);
        if (stopAfterMatch && matches.length >= max) {
          buf = "";
          stop();
          return;
        }
      }
      if (buf.length > maxStdoutBuf || buf.length > maxLineChars) {
        addIncomplete(buf.length > maxLineChars ? "line-too-long" : "overflow");
        buf = "";
        stop();
      }
    });
    child.on("error", () => {
      addIncomplete("search-error");
      finish();
    });
    child.on("close", (code) => {
      if (!stopped && buf) {
        if (buf.length > maxLineChars) {
          addIncomplete("line-too-long");
        } else {
          const m = parse(buf);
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
      // exit 0 = matches, exit 1 = no matches; exit > 1 or signal = failed/incomplete
      if ((code === null || code > 1) && !stopped && !timedOut) {
        addIncomplete("search-error");
      }
      finish();
    });
  });
}

const isBoundaryAfter = (ch) =>
  ch === undefined || /[\s"'`)\]}?,;>]/u.test(ch);

const isBoundaryBeforeFileName = (ch) =>
  ch === undefined || /[\s"'`()[\]{},;=<>:/\\+$%]/u.test(ch);

function hasBoundedFileName(text, fileName) {
  let pos = 0;
  while (pos <= text.length - fileName.length) {
    const idx = text.indexOf(fileName, pos);
    if (idx < 0) return false;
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
  if (!file || file === relPath || file === `${relPath}.import`) return true;
  if (file.endsWith(".import")) return true;
  const segs = file.split("/");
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

/**
 * Extract candidate path tokens ending in `base` from `lineText` using indexOf (no regex on user input).
 */
function extractPathCandidates(lineText, base) {
  const out = [];
  let pos = 0;
  while (pos <= lineText.length - base.length) {
    const idx = lineText.indexOf(base, pos);
    if (idx < 0) break;
    pos = idx + base.length;
    const after = lineText[idx + base.length];
    if (!isBoundaryAfter(after)) continue;

    // If closed by a quote (possibly after ?query or #hash), scan back to the matching quote.
    let endIdx = idx + base.length;
    let quote = null;
    let scan = endIdx;
    while (scan < lineText.length && !/[\s"'`)\]}]/u.test(lineText[scan])) scan++;
    if (scan < lineText.length && (lineText[scan] === '"' || lineText[scan] === "'" || lineText[scan] === "`")) {
      quote = lineText[scan];
    }

    let start = idx;
    if (quote) {
      while (start > 0 && lineText[start - 1] !== quote) start--;
      if (start === 0 || lineText[start - 1] !== quote) {
        // Unmatched quote: fall back to delimiter scan.
        start = idx;
        while (start > 0 && !/[\s"'`()[\]{},;=<>]/u.test(lineText[start - 1])) start--;
      }
    } else {
      while (start > 0 && !/[\s"'`()[\]{},;=<>]/u.test(lineText[start - 1])) start--;
    }

    let token = lineText.slice(start, endIdx).trim();
    if (token.startsWith("url(")) token = token.slice(4).trim();
    token = token.replace(/^["'`]+/, "");
    // In checksum lines ("<hex> *path/to/file.png"), treat "*" as a binary-mode delimiter
    // without stripping "*" from unrelated globs like "*hero.png".
    if (token.startsWith("*") && /^[0-9a-f]{32,128}[ \t]+$/i.test(lineText.slice(0, start).trimStart())) {
      token = token.slice(1);
    }
    if (token) out.push(token);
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

function verifyLineForTarget(matchFile, lineText, relPath, base, resPath) {
  const candidates = extractPathCandidates(lineText, base);
  for (const cand of candidates) {
    const resolvedType = candidateMatchesTarget(cand, matchFile, relPath, resPath);
    if (resolvedType) return classifyMatchKind(matchFile, lineText, resolvedType);
  }
  return null;
}

function hasBoundedLiteral(text, literal) {
  let pos = 0;
  while (pos <= text.length - literal.length) {
    const idx = text.indexOf(literal, pos);
    if (idx < 0) return false;
    if (isBoundaryAfter(text[idx + literal.length])) return true;
    pos = idx + literal.length;
  }
  return false;
}

const isFolderPrefixBoundary = (ch) =>
  ch === undefined || /[\s"'`()[\]{},;=<>:]/u.test(ch);

const isFolderAfterSlash = (ch) =>
  ch === undefined || /[\s"'`()[\]{},;>*<$%+]/u.test(ch);

function hasValidFolderPrefix(lineText, idx, isResPath) {
  const before = lineText.slice(0, idx);
  if (isResPath) {
    if (!before.endsWith("res://")) return false;
    return isFolderPrefixBoundary(before[before.length - 7]);
  }
  if (isFolderPrefixBoundary(lineText[idx - 1])) return true;
  if (before.endsWith("res://")) return isFolderPrefixBoundary(before[before.length - 7]);
  if (before.endsWith("@/") || before.endsWith("~/") || before.endsWith("./")) {
    return isFolderPrefixBoundary(before[before.length - 3]);
  }
  if (before.endsWith("../")) {
    let p = before.length;
    while (p >= 3 && before.slice(p - 3, p) === "../") p -= 3;
    return isFolderPrefixBoundary(before[p - 1]);
  }
  if (before.endsWith("/")) {
    return isFolderPrefixBoundary(before[before.length - 2]);
  }
  return false;
}

/**
 * True when `lineText` mentions `folder` as a directory (no trailing slash or a trailing slash
 * followed by a delimiter or template/wildcard marker), rather than a concrete sibling file like
 * `docs/art_templates/other.png`.
 */
function lineMentionsFolder(lineText, folder, isResPath) {
  let pos = 0;
  while (pos <= lineText.length - folder.length) {
    const idx = lineText.indexOf(folder, pos);
    if (idx < 0) return false;
    pos = idx + folder.length;
    if (!hasValidFolderPrefix(lineText, idx, isResPath)) continue;
    const after = lineText[idx + folder.length];
    if (isBoundaryAfter(after)) return true;
    if (after === "/" && isFolderAfterSlash(lineText[idx + folder.length + 1])) return true;
  }
  return false;
}

/**
 * Build ancestor folder paths to check for folder-only / runtime-built references.
 *
 * Depth rule: check every ancestor folder at depth >= 2, ordered deepest first
 * (for example, "docs/art_templates/boards/customs_depot/ground_template.png" checks
 * "docs/art_templates/boards/customs_depot", "docs/art_templates/boards", and
 * "docs/art_templates"). Skip depth 1 (for example, "art/", "assets/", "docs/", "src/")
 * because broad top-level folders are mentioned routinely and would falsely mark nearly
 * every picture in a project as possibly used.
 */
function getSearchableParentFolders(relPath, resRelPath) {
  const seen = new Set();
  const out = [];
  const addAncestors = (p, isResPath) => {
    const dir = posix.dirname(p);
    if (!dir || dir === ".") return;
    const parts = dir.split("/").filter(Boolean);
    for (let d = parts.length; d >= 2; d--) {
      const folder = parts.slice(0, d).join("/");
      const key = `${isResPath ? "res:" : "rel:"}${folder}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ folder, isResPath });
    }
  };
  addAncestors(relPath, false);
  if (resRelPath && resRelPath !== relPath) {
    addAncestors(resRelPath, true);
  }
  return out;
}

function buildUsageNote(state, incompleteReasons) {
  if (state === "used") {
    if (incompleteReasons.length) {
      return `Direct use found, but the scan did not finish completely (${incompleteReasons.join(", ")}); the reference list may be incomplete.`;
    }
    return 'Static scan of direct references only; names built at runtime (for example, "res://art/" + name) cannot be found by a scan.';
  }
  if (state === "incomplete") {
    const detail = incompleteReasons.length ? ` (${incompleteReasons.join(", ")})` : "";
    return `Scan was truncated or did not finish completely${detail}; cannot confirm whether this asset is unused.`;
  }
  if (state === "maybe") {
    return "No direct file reference found, but a parent folder of this asset is mentioned; treat it as possibly used.";
  }
  return 'No direct use or parent-folder mention found. Names built at runtime from top-level folders (for example, "res://art/" + name) cannot be found by a static scan.';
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
  maxStdoutBuf = MAX_STDOUT_BUF,
  maxStdoutBytes = MAX_STDOUT_BYTES,
  onBeforeFinalCheck,
} = {}) {
  const confined = confineAssetPath(cwd, rawPath);
  if (confined.error) return confined;
  const { relPath, absPath, realCwd, stat: initialStat } = confined;

  const base = posix.basename(relPath);
  const godotRootRel = findGodotRootRel(realCwd, relPath);
  const resRelPath = godotRootRel === null || godotRootRel === ""
    ? relPath
    : relPath.slice(godotRootRel.length + 1);
  const resPath = `res://${resRelPath}`;

  const importText = readConfinedText(realCwd, `${absPath}.import`);
  const uid = parseGodotImportUid(importText);

  const inGit = rg ? false : await isGitRepo(realCwd);
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(0, deadline - Date.now());

  const byKey = new Map();
  const possibleByKey = new Map();
  const fileSafetyCache = new Map();
  const dataLookupCache = new Map();
  const incompleteReasonsSet = new Set();
  let truncated = false;
  let incomplete = false;

  const markIncomplete = (reason) => {
    truncated = true;
    incomplete = true;
    if (reason) incompleteReasonsSet.add(reason);
  };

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
    return {
      file,
      line,
      matchKind,
      ...extra,
      preview: redacted ? null : clipPreview(text),
      ...(redacted ? { redacted: true } : {}),
    };
  };

  const addMatch = (file, line, matchKind, text) => {
    if (isSkippedMatchFile(file, relPath)) return;
    if (!isSafeMatchFile(realCwd, file, fileSafetyCache)) return;
    const key = `${file}:${line}`;
    possibleByKey.delete(key);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, formatEntry(file, line, matchKind, text));
    } else if (matchKind === "godot-uid" && existing.matchKind !== "godot-uid") {
      existing.matchKind = "godot-uid";
    }
  };

  const addPossible = (file, line, folder, text) => {
    if (isSkippedMatchFile(file, relPath)) return;
    if (!isSafeMatchFile(realCwd, file, fileSafetyCache)) return;
    const key = `${file}:${line}`;
    if (byKey.has(key) || possibleByKey.has(key)) return;
    possibleByKey.set(key, formatEntry(file, line, "folder", text, { folder }));
  };

  const runSearch = async (literal, { filter } = {}) => {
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
      inGit,
      maxLineChars,
      maxStdoutBuf,
      maxStdoutBytes,
      filter,
    });
    absorbSearchMeta(r);
    return r.matches;
  };

  // 1. Godot uid:// references (if .import sidecar declares one)
  if (uid) {
    const matches = await runSearch(uid);
    for (const m of matches) {
      if (hasBoundedLiteral(m.text, uid)) {
        addMatch(m.file, m.line, "godot-uid", m.text);
      }
    }
  }

  // 2. Direct Godot res:// path search when in a subdirectory (avoids drowning under common basenames)
  if (relPath.includes("/") && !signal?.aborted) {
    const matches = await runSearch(resPath);
    for (const m of matches) {
      if (hasBoundedLiteral(m.text, resPath)) {
        addMatch(m.file, m.line, "godot-res", m.text);
      }
    }
  }

  // 3. Basename search + path resolution against relPath (catches relative, root-relative, alias, CSS, HTML, JSON, Godot)
  if (!signal?.aborted) {
    const matches = await runSearch(base);
    for (const m of matches) {
      if (isSkippedMatchFile(m.file, relPath)) continue;
      const kind = verifyLineForTarget(m.file, m.text, relPath, base, resPath);
      if (kind) addMatch(m.file, m.line, kind, m.text);
    }
  } else {
    markIncomplete("aborted");
  }

  // 4. Parent-folder mention search (depth >= 2) to flag folder-only / runtime-built loads as possible uses.
  // Filter while streaming so concrete sibling paths do not consume the match cap.
  if (!signal?.aborted) {
    const parentFolders = getSearchableParentFolders(relPath, resRelPath);
    for (const { folder, isResPath } of parentFolders) {
      if (signal?.aborted) {
        markIncomplete("aborted");
        break;
      }
      const matches = await runSearch(isResPath ? `res://${folder}` : folder, {
        filter: (m) => !isSkippedMatchFile(m.file, relPath) && lineMentionsFolder(m.text, folder, isResPath),
      });
      for (const m of matches) {
        addPossible(m.file, m.line, isResPath ? `res://${folder}` : folder, m.text);
      }
    }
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
      inGit,
      maxLineChars,
      maxStdoutBuf,
      maxStdoutBytes,
      stopAfterMatch: true,
      filter: (m) =>
        m.file !== dataFile &&
        !isSkippedMatchFile(m.file, dataFile) &&
        classifyFileRole(m.file) === "game" &&
        hasBoundedFileName(m.text, dataBase),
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
    uid: uid ?? null,
    state,
    inGame,
    usedBy,
    possibleUses,
    unused,
    truncated,
    incomplete,
    incompleteReasons,
    note: buildUsageNote(state, incompleteReasons),
  };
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
