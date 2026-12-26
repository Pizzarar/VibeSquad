import { spawn, execFile } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { extname, join, posix, sep } from "node:path";
import { confineReq, findRg, gitGrepArgs, rgArgs, SEARCH_MAX_LINE, SEARCH_MAX_MATCHES, SEARCH_TIMEOUT_MS } from "./file-search.mjs";

const MAX_IMPORT_BYTES = 256 * 1024;
const MAX_LINE_PARSE = 4096;
const BLOCKED_SEGMENTS = new Set([".git", ".trash", ".registry", "node_modules"]);
const SKIP_MATCH_DIRS = new Set([".git", ".trash", ".registry", ".godot", ".vibesquad", "node_modules"]);

const CODE_EXTS = new Set([".js", ".jsx", ".ts", ".tsx", ".mjs", ".cjs", ".vue", ".svelte", ".astro"]);
const CSS_EXTS = new Set([".css", ".scss", ".sass", ".less"]);
const HTML_EXTS = new Set([".html", ".htm", ".xml", ".svg"]);
const GODOT_EXTS = new Set([".tscn", ".tres", ".gd", ".cs", ".godot", ".cfg", ".gdshader", ".shader"]);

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

const safeProject = (s) =>
  safeSegment(s) && !s.startsWith(".") && !/[. ]$/.test(s) && s === s.trim();

const slash = (p) => p.replace(/\\/g, "/").replace(/^\.\//, "");
const clipPreview = (text) => {
  const t = text.replace(/\r$/, "").trim();
  return t.length > SEARCH_MAX_LINE ? `${t.slice(0, SEARCH_MAX_LINE)}…` : t;
};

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
  }

  return { relPath: segments.join("/"), absPath: cur, realCwd };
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

function parseGitGrepRaw(line) {
  const a = line.indexOf("\0");
  const b = a < 0 ? -1 : line.indexOf("\0", a + 1);
  const c = b < 0 ? -1 : line.indexOf("\0", b + 1);
  if (c < 0) return null;
  const lineNo = Number(line.slice(a + 1, b));
  const col = Number(line.slice(b + 1, c));
  if (!Number.isInteger(lineNo) || lineNo < 1) return null;
  const text = line.slice(c + 1).replace(/\r$/, "").slice(0, MAX_LINE_PARSE);
  return { file: slash(line.slice(0, a)), line: lineNo, col: Number.isInteger(col) && col > 0 ? col : 1, text };
}

function parseRgRaw(line) {
  let j;
  try {
    j = JSON.parse(line);
  } catch {
    return null;
  }
  if (j?.type !== "match") return null;
  const d = j.data ?? {};
  const file = d.path?.text;
  const lineNo = d.line_number;
  const text = d.lines?.text;
  if (typeof file !== "string" || !Number.isInteger(lineNo) || typeof text !== "string") return null;
  const start = d.submatches?.[0]?.start;
  return {
    file: slash(file),
    line: lineNo,
    col: Number.isInteger(start) ? start + 1 : 1,
    text: text.replace(/\r?\n$/, "").slice(0, MAX_LINE_PARSE),
  };
}

/**
 * Literal fixed-string search using `rg` or `git grep`.
 * Never invokes a shell; passes `-F`/`--fixed-strings`, `-e <literal>`, and `--`.
 */
async function runLiteralSearch(cwd, literal, { signal, timeoutMs, max, rg, inGit }) {
  if (!literal || signal?.aborted) {
    return { matches: [], truncated: Boolean(signal?.aborted), engine: rg ? "rg" : "git" };
  }
  const engine = rg ? "rg" : "git";
  const cmd = rg ?? "git";
  const opts = { q: literal, regex: false, caseSensitive: true };
  const args = rg ? rgArgs(opts) : gitGrepArgs(opts, { noIndex: !inGit });
  const parse = rg ? parseRgRaw : parseGitGrepRaw;

  return new Promise((done) => {
    const matches = [];
    let truncated = false;
    let timedOut = false;
    let buf = "";
    let settled = false;
    const child = spawn(cmd, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const stop = () => {
      try { child.kill(); } catch {}
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, Math.max(1, timeoutMs));
    const onAbort = () => {
      truncated = true;
      stop();
    };
    signal?.addEventListener("abort", onAbort);
    const finish = (failed = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      done({ matches, truncated: truncated || timedOut || failed, timedOut, engine });
    };
    child.stderr.on("data", () => {});
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const m = parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (!m) continue;
        if (matches.length >= max) {
          truncated = true;
          stop();
          return;
        }
        matches.push(m);
      }
    });
    child.on("error", () => finish(true));
    child.on("close", (code) => {
      if (buf && matches.length < max) {
        const m = parse(buf);
        if (m) matches.push(m);
      }
      // exit 0 = matches, exit 1 = no matches; exit > 1 or signal = failed/truncated
      const failed = (code === null || code > 1) && !truncated && !timedOut;
      finish(failed);
    });
  });
}

const isBoundaryAfter = (ch) =>
  ch === undefined || /[\s"'`)\]}?,;>]/u.test(ch);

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

function buildUsageNote(usedByCount, truncated) {
  if (truncated) {
    return "Scan was truncated before finishing; cannot confirm whether this asset is unused.";
  }
  if (usedByCount === 0) {
    return 'No direct use found. Names built at runtime (for example, "res://art/" + name) cannot be found by a static scan.';
  }
  return 'Static scan of direct references only; names built at runtime (for example, "res://art/" + name) cannot be found by a scan.';
}

/**
 * Bounded, read-only scan of direct references to `rawPath` inside `cwd`.
 */
export async function scanDarkroomUsage(cwd, rawPath, {
  signal,
  timeoutMs = SEARCH_TIMEOUT_MS,
  max = SEARCH_MAX_MATCHES,
  rg = findRg(),
} = {}) {
  const confined = confineAssetPath(cwd, rawPath);
  if (confined.error) return confined;
  const { relPath, absPath, realCwd } = confined;

  const base = posix.basename(relPath);
  const godotRootRel = findGodotRootRel(realCwd, relPath);
  const resPath = godotRootRel === null
    ? `res://${relPath}`
    : (godotRootRel === "" ? `res://${relPath}` : `res://${relPath.slice(godotRootRel.length + 1)}`);

  const importText = readConfinedText(realCwd, `${absPath}.import`);
  const uid = parseGodotImportUid(importText);

  const inGit = rg ? false : await isGitRepo(realCwd);
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(0, deadline - Date.now());

  const byKey = new Map();
  const fileSafetyCache = new Map();
  let truncated = false;

  const addMatch = (file, line, matchKind, text) => {
    if (isSkippedMatchFile(file, relPath)) return;
    if (!isSafeMatchFile(realCwd, file, fileSafetyCache)) return;
    const key = `${file}:${line}`;
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, { file, line, matchKind, preview: clipPreview(text) });
    } else if (matchKind === "godot-uid" && existing.matchKind !== "godot-uid") {
      existing.matchKind = "godot-uid";
    }
  };

  // 1. Godot uid:// references (if .import sidecar declares one)
  if (uid) {
    const left = remaining();
    if (left <= 0) {
      truncated = true;
    } else {
      const r = await runLiteralSearch(realCwd, uid, { signal, timeoutMs: left, max, rg, inGit });
      if (r.truncated) truncated = true;
      for (const m of r.matches) {
        if (hasBoundedLiteral(m.text, uid)) {
          addMatch(m.file, m.line, "godot-uid", m.text);
        }
      }
    }
  }

  // 2. Direct Godot res:// path search when in a subdirectory (avoids drowning under common basenames)
  if (relPath.includes("/") && !signal?.aborted) {
    const left = remaining();
    if (left <= 0) {
      truncated = true;
    } else {
      const r = await runLiteralSearch(realCwd, resPath, { signal, timeoutMs: left, max, rg, inGit });
      if (r.truncated) truncated = true;
      for (const m of r.matches) {
        if (hasBoundedLiteral(m.text, resPath)) {
          addMatch(m.file, m.line, "godot-res", m.text);
        }
      }
    }
  }

  // 3. Basename search + path resolution against relPath (catches relative, root-relative, alias, CSS, HTML, JSON, Godot)
  if (!signal?.aborted) {
    const left = remaining();
    if (left <= 0) {
      truncated = true;
    } else {
      const r = await runLiteralSearch(realCwd, base, { signal, timeoutMs: left, max, rg, inGit });
      if (r.truncated) truncated = true;
      for (const m of r.matches) {
        if (isSkippedMatchFile(m.file, relPath)) continue;
        const kind = verifyLineForTarget(m.file, m.text, relPath, base, resPath);
        if (kind) addMatch(m.file, m.line, kind, m.text);
      }
    }
  } else {
    truncated = true;
  }

  let usedBy = Array.from(byKey.values()).sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  if (usedBy.length > max) {
    usedBy = usedBy.slice(0, max);
    truncated = true;
  }

  const unused = !truncated && usedBy.length === 0;
  return {
    ok: true,
    path: relPath,
    uid: uid ?? null,
    usedBy,
    unused,
    truncated,
    note: buildUsageNote(usedBy.length, truncated),
  };
}

/** GET /__vibesquad/darkroom/usage?project=&cwd=&path= */
export async function handleDarkroomUsage(req, res, roots, sendJson) {
  const fail = (status, error) => sendJson(res, status, { ok: false, error });
  if (req.method !== "GET") return fail(405, "method not allowed");
  const params = new URL(req.url, "http://x").searchParams;
  const project = params.get("project");
  if (project !== null && project !== "" && !safeProject(project)) {
    return fail(400, "invalid project");
  }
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
