import { createHash } from "node:crypto";
import { execFile, spawn, spawnSync } from "node:child_process";
import { closeSync, constants, copyFileSync, cpSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, read as readFd, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { lstat, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { isMediaNoise } from "./media-noise.mjs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";

const readAsync = promisify(readFd);

export { isMediaNoise };

// Quick open (GET /__vibesquad/files) and find in files (GET /__vibesquad/search) for the Files dock.
// The Paseo daemon has no content-search RPC, so both run here: `git ls-files` / `git grep` (git is always
// installed), or `rg --json` when ripgrep is on PATH. Args are arrays, never a shell string.

// These GETs expose file names / contents: owner-gated reads. Wire into isGatedRead (security S3) in one line.
export const ADE_GATED_READ_PATHS = [
  "/__vibesquad/files", "/__vibesquad/search", "/__vibesquad/fs/list", "/__vibesquad/fs/read",
  "/__vibesquad/blueprint/graph",
  "/__vibesquad/fs/resolve", "/__vibesquad/fs/watch", "/__vibesquad/darkroom/generated", "/__vibesquad/darkroom/asset",
];

export const SEARCH_MAX_MATCHES = 500;
export const SEARCH_MAX_LINE = 200;
export const SEARCH_TIMEOUT_MS = 10_000;
export const FILES_MAX = 20_000;
const MEDIA_FILES_MAX = 200_000;
export const isMediaPath = (path) => /\.(png|jpe?g|gif|webp|svg|bmp|ico|mp3|wav|ogg|m4a|flac|aac|mp4|webm|mov)$/i.test(path);
const FILES_TTL_MS = 30_000;
const FINGERPRINT_REFRESH_COOLDOWN_MS = 5_000;
const SKIP_DIRS = new Set([".git", "node_modules", ".worktrees", "dist", "build", "target", ".next", ".venv", "__pycache__"]);

const normPath = (x) => (process.platform === "win32" ? x.toLowerCase() : x);
const insideDir = (child, root) => {
  const c = normPath(child);
  const r = normPath(root);
  return c === r || c.startsWith(r.endsWith(sep) ? r : r + sep);
};

/** Real path of cwd if it is an absolute existing directory under one of `roots`, else an error string. */
export function confineCwd(cwd, roots) {
  if (typeof cwd !== "string" || !cwd.trim()) return { error: "cwd is required" };
  // UNC / network paths (\\host\share, //host) would make stat/realpath reach out over SMB: refuse first.
  if (/^[\\/]{2}/.test(cwd)) return { error: "network (UNC) paths are not allowed" };
  if (cwd.split(/[\\/]/).includes("..")) return { error: "cwd must not contain .." };
  if (!isAbsolute(cwd)) return { error: "cwd must be absolute" };
  // Lexical roots check before any stat/realpath, so a path outside every root never touches the disk.
  const lexical = resolve(cwd);
  if (!roots.some((r) => insideDir(lexical, r) || insideDir(lexical, resolve(r)))) {
    return { error: "cwd is not a known agent or team path", status: 403 };
  }
  let real;
  try {
    if (!statSync(cwd).isDirectory()) return { error: "cwd is not a directory" };
    real = realpathSync(cwd);
  } catch {
    return { error: "cwd is not a directory" };
  }
  if (!roots.some((r) => insideDir(real, r))) return { error: "cwd is not a known agent or team path", status: 403 };
  return { cwd: real };
}

/** Normalized query options; null when there is nothing to search for. */
export function searchOptions(params) {
  const q = String(params.get?.("q") ?? params.q ?? "");
  if (!q || q.length > 500) return null;
  const flag = (k) => ["1", "true"].includes(String(params.get?.(k) ?? params[k] ?? ""));
  return { q, regex: flag("regex"), caseSensitive: flag("case") };
}

export function gitGrepArgs({ q, regex, caseSensitive }, { noIndex = false, includeIgnored = false, text = false, excludeDirs = [] } = {}) {
  const args = ["-c", "core.quotepath=off", "grep", "-n", text ? "-a" : "-I", "--column", "-z", "--no-color"];
  args.push(noIndex ? "--no-index" : "--untracked");
  if (noIndex && !includeIgnored) args.push("--exclude-standard");
  if (!caseSensitive) args.push("-i");
  args.push(regex ? "-E" : "-F", "-e", q, "--");
  if (excludeDirs.length > 0) {
    args.push(".");
    for (const dir of excludeDirs) {
      args.push(`:(exclude)${dir}`, `:(exclude,glob)**/${dir}/**`);
    }
  }
  return args;
}

export function rgArgs({ q, regex, caseSensitive }) {
  const args = ["--json", "--no-config", "--line-number", "--column", caseSensitive ? "--case-sensitive" : "--ignore-case"];
  if (!regex) args.push("--fixed-strings");
  args.push("--max-columns", "2000", "-e", q, "--", ".");
  return args;
}

const clip = (text) => {
  const t = text.replace(/\r$/, "");
  return t.length > SEARCH_MAX_LINE ? `${t.slice(0, SEARCH_MAX_LINE)}…` : t;
};
// grep/rg output: Windows-origin paths use backslashes, normalise to "/" (platform-independent, as before).
const slash = (p) => p.replace(/\\/g, "/").replace(/^\.\//, "");
// File list (git ls-files): backslash is a separator only on Windows; on POSIX it is a literal file-name character (rewriting it invents paths).
const slashFile = (p) => (process.platform === "win32" ? p.replace(/\\/g, "/") : p).replace(/^\.\//, "");

/** One `git grep -z --column` line: file\0line\0col\0text. */
export function parseGitGrepLine(line) {
  const a = line.indexOf("\0");
  const b = a < 0 ? -1 : line.indexOf("\0", a + 1);
  const c = b < 0 ? -1 : line.indexOf("\0", b + 1);
  if (c < 0) return null;
  const lineNo = Number(line.slice(a + 1, b));
  const col = Number(line.slice(b + 1, c));
  if (!Number.isInteger(lineNo) || lineNo < 1) return null;
  return { path: slash(line.slice(0, a)), line: lineNo, col: Number.isInteger(col) && col > 0 ? col : 1, text: clip(line.slice(c + 1)) };
}

/** One `rg --json` line; only "match" events count. */
export function parseRgLine(line) {
  let j;
  try {
    j = JSON.parse(line);
  } catch {
    return null;
  }
  if (j?.type !== "match") return null;
  const d = j.data ?? {};
  const path = d.path?.text;
  const lineNo = d.line_number;
  const text = d.lines?.text;
  if (typeof path !== "string" || !Number.isInteger(lineNo) || typeof text !== "string") return null;
  const start = d.submatches?.[0]?.start;
  return { path: slash(path), line: lineNo, col: Number.isInteger(start) ? start + 1 : 1, text: clip(text.replace(/\n$/, "")) };
}

let rgCache;
/** Absolute rg path when ripgrep is on PATH (not shipped with VibeSquad). */
export function findRg(env = process.env) {
  if (rgCache !== undefined && env === process.env) return rgCache;
  const exts = process.platform === "win32" ? [".exe"] : [""]; // .cmd shims would need a shell
  let found = null;
  for (const dir of String(env.PATH ?? env.Path ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const p = join(dir, `rg${ext}`);
      if (existsSync(p)) {
        found = p;
        break;
      }
    }
    if (found) break;
  }
  if (env === process.env) rgCache = found;
  return found;
}

// idea-518: async (was a spawnSync on the server loop for every search when ripgrep is missing).
const isGitRepo = (cwd) => new Promise((ok) => {
  try {
    execFile("git", ["rev-parse", "--is-inside-work-tree"], { cwd, windowsHide: true, timeout: 5000, encoding: "utf8" }, (err, out) => ok(!err && String(out).trim() === "true"));
  } catch { ok(false); }
});

/** Streams matches; resolves { matches, truncated, engine }. `signal` kills the child (client abort). */
export async function runSearch(cwd, opts, { signal, timeoutMs = SEARCH_TIMEOUT_MS, max = SEARCH_MAX_MATCHES, rg = findRg() } = {}) {
  const engine = rg ? "rg" : "git";
  const cmd = rg ?? "git";
  if (signal?.aborted) return { matches: [], truncated: false, timedOut: false, engine };
  const args = rg ? rgArgs(opts) : gitGrepArgs(opts, { noIndex: !(await isGitRepo(cwd)) });
  const parse = rg ? parseRgLine : parseGitGrepLine;
  if (signal?.aborted) return { matches: [], truncated: false, timedOut: false, engine };
  return new Promise((done) => {
    const matches = [];
    let truncated = false;
    let timedOut = false;
    let buf = "";
    let settled = false;
    const child = spawn(cmd, args, { cwd, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    const stop = () => {
      try {
        child.kill();
      } catch {}
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    const onAbort = () => stop();
    signal?.addEventListener("abort", onAbort);
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      done({ matches, truncated: truncated || timedOut, timedOut, engine, ...(error ? { error } : {}) });
    };
    let stderr = "";
    child.stderr.on("data", (d) => (stderr = (stderr + d).slice(-500)));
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
    child.on("error", (e) => finish(String(e?.message ?? e)));
    child.on("close", (code) => {
      if (buf && matches.length < max) {
        const m = parse(buf);
        if (m) matches.push(m);
      }
      // git grep / rg exit 1 = no matches; 2+ is a real error (bad regex) unless we killed it.
      finish(code > 1 && !truncated && !timedOut && !signal?.aborted ? stderr.trim() || `exit ${code}` : undefined);
    });
  });
}

// ---- quick open file list -----------------------------------------------------------------

/** `git ls-files -co --exclude-standard -z` output → relative paths with forward slashes. */
export function parseLsFiles(out, max = FILES_MAX, accepts = () => true) {
  const files = [];
  const seen = new Set();
  for (const p of out.split("\0")) {
    if (!p || seen.has(p) || !accepts(p)) continue;
    seen.add(p);
    files.push(slashFile(p));
    if (files.length >= max) return { files, truncated: true };
  }
  return { files, truncated: false };
}

/** Bounded walk for non-git folders: skips SKIP_DIRS and dot-dirs. */
export function walkFiles(root, max = FILES_MAX, accepts = () => true) {
  const files = [];
  const stack = [""];
  while (stack.length) {
    const rel = stack.pop();
    let entries;
    try {
      entries = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name) && !e.name.startsWith(".")) stack.push(p);
      } else if (e.isFile() && accepts(p)) {
        files.push(p);
        if (files.length >= max) return { files, truncated: true };
      }
    }
  }
  return { files: files.sort(), truncated: false };
}

const fileCache = new Map();
export function listFiles(rawCwd, { refresh = false, now = Date.now() } = {}) {
  const cwd = realOr(rawCwd); // one cache entry per real directory, however it was spelled
  const hit = fileCache.get(cwd);
  if (hit && !refresh && now - hit.at < FILES_TTL_MS) return hit.value;
  let value;
  const r = spawnSync("git", LS_FILES_ARGS, { cwd, windowsHide: true, timeout: SEARCH_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 });
  if (r.status === 0) value = { ...parseLsFiles(r.stdout.toString("utf8")), source: "git" };
  else value = { ...walkFiles(cwd), source: "walk" };
  fileCache.set(cwd, { at: now, value });
  if (fileCache.size > 32) fileCache.delete(fileCache.keys().next().value);
  return value;
}

const LS_FILES_ARGS = ["-c", "core.quotepath=off", "ls-files", "-co", "--exclude-standard", "-z"];
const fileInflight = new Map(); // real cwd -> in-flight listFilesAsync (single-flight per directory)

/** listFiles() for the request handlers (idea-518): same cache and result, but `git ls-files` runs async (it was a
 * spawnSync on the server loop, up to SEARCH_TIMEOUT_MS per cold call). Concurrent cold calls for one dir share a spawn. */
const MEDIA_HASH_MAX_BYTES = 32 * 1024 * 1024;
const MEDIA_HASH_BUDGET = 256 * 1024 * 1024;

export async function hashRegularFileAsync(cwd, rel, expectedReal, expectedStat) {
  const expectedSize = expectedStat?.size;
  if (!expectedSize || expectedSize <= 0 || expectedSize > MEDIA_HASH_MAX_BYTES) return;
  let fd;
  try {
    const before = resolveInCwd(cwd, rel);
    if (before.error || before.real !== expectedReal) return;
    if (realpathSync(expectedReal) !== expectedReal) return;
    if (!insideDir(expectedReal, cwd) || isSensitivePath(expectedReal, cwd)) return;
    fd = openSync(expectedReal, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size !== expectedSize) return;
    if (opened.dev !== expectedStat.dev || opened.ino !== expectedStat.ino) return;
    const after = resolveInCwd(cwd, rel);
    if (after.error || after.real !== expectedReal) return;
    if (realpathSync(expectedReal) !== expectedReal) return;
    if (!insideDir(expectedReal, cwd) || isSensitivePath(expectedReal, cwd)) return;
    const limit = Math.min(opened.size, MEDIA_HASH_MAX_BYTES);
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, limit)));
    let pos = 0;
    while (pos < limit) {
      const { bytesRead } = await readAsync(fd, buf, 0, Math.min(buf.length, limit - pos), pos);
      if (!bytesRead) break;
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
    return hash.digest("hex");
  } catch {
    return;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

async function readMediaTimes(cwd, files, fingerprints = false) {
  const modifiedAt = Object.create(null);
  const sizes = fingerprints ? Object.create(null) : null;
  const bySize = fingerprints ? new Map() : null;
  for (let i = 0; i < files.length; i += 32) {
    await Promise.all(files.slice(i, i + 32).map(async (path) => {
      const target = resolveInCwd(cwd, path);
      if (target.error) return;
      try {
        const info = await lstat(target.real);
        if (!info.isFile()) return;
        modifiedAt[path] = info.mtime.toISOString();
        if (sizes && bySize) {
          sizes[path] = info.size;
          if (info.size > 0 && info.size <= MEDIA_HASH_MAX_BYTES) {
            const entry = { path, rel: target.rel, real: target.real, stat: { size: info.size, dev: info.dev, ino: info.ino } };
            const list = bySize.get(info.size);
            if (list) list.push(entry);
            else bySize.set(info.size, [entry]);
          }
        }
      } catch { /* The index can contain recently removed files. */ }
    }));
  }
  if (!fingerprints || !sizes || !bySize) return { modifiedAt };
  const hashes = Object.create(null);
  let remaining = MEDIA_HASH_BUDGET;
  for (const [size, group] of bySize) {
    if (group.length < 2) continue;
    for (const { path, rel, real, stat: expectedStat } of group) {
      if (remaining < size) return { modifiedAt, sizes, hashes };
      const digest = await hashRegularFileAsync(cwd, rel, real, expectedStat);
      if (digest) {
        hashes[path] = digest;
        remaining -= size;
      }
    }
  }
  return { modifiedAt, sizes, hashes };
}

export function listFilesAsync(rawCwd, { refresh = false, now = Date.now(), media = false, includeNoise = false, timestamps = false, fingerprints = false } = {}) {
  const cwd = realOr(rawCwd);
  const key = media ? `media:${includeNoise}:${timestamps}:${fingerprints}:${cwd}` : cwd;
  const accepts = media ? (path) => isMediaPath(path) && (includeNoise || !isMediaNoise(slashFile(path))) : undefined;
  const hit = fileCache.get(key);
  if (hit && !refresh && now - hit.at < FILES_TTL_MS) return Promise.resolve(hit.value);
  if (hit && refresh && fingerprints && now - hit.at < FINGERPRINT_REFRESH_COOLDOWN_MS) return Promise.resolve(hit.value);
  const inflight = fileInflight.get(key);
  if (inflight) return inflight;
  const p = new Promise((ok) => {
    try {
      execFile("git", LS_FILES_ARGS, { cwd, windowsHide: true, timeout: SEARCH_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, encoding: "buffer" }, (err, stdout) => ok(err ? null : stdout));
    } catch { ok(null); }
  }).then(async (out) => {
    const limit = media ? MEDIA_FILES_MAX : FILES_MAX;
    const value = out ? { ...parseLsFiles(out.toString("utf8"), limit, accepts), source: "git" } : { ...walkFiles(cwd, limit, accepts), source: "walk" };
    if (media && (timestamps || fingerprints)) Object.assign(value, await readMediaTimes(cwd, value.files, fingerprints));
    fileCache.set(key, { at: now, value });
    if (fileCache.size > 32) fileCache.delete(fileCache.keys().next().value);
    return value;
  }).finally(() => fileInflight.delete(key));
  fileInflight.set(key, p);
  return p;
}

// ---- HTTP ---------------------------------------------------------------------------------

/** `roots` is a list or a (fresh) => list getter; a cached miss is retried once with a fresh list. */
const RESCAN_COOLDOWN_MS = 5000;
let lastRescanAt = 0;
export const _resetRescan = () => { lastRescanAt = 0; };
export function confineReq(cwd, roots, now = Date.now()) {
  if (typeof roots !== "function") return confineCwd(cwd, roots);
  const c = confineCwd(cwd, roots(false));
  // A 403 may just mean a new agent worktree: rescan once, but never more than every 5s (a probe loop must not hammer the disk).
  if (c.status !== 403 || now - lastRescanAt < RESCAN_COOLDOWN_MS) return c;
  lastRescanAt = now;
  const fresh = roots(true); // the getter may rescan asynchronously: then the answer is a promise
  return typeof fresh?.then === "function" ? fresh.then((list) => confineCwd(cwd, list)) : confineCwd(cwd, fresh);
}

/** confineReq, then `next(confined)`: stays synchronous unless a 403 miss had to wait for a fresh rescan. */
function confined(cwd, roots, next) {
  const c = confineReq(cwd, roots);
  return typeof c?.then === "function" ? c.then(next) : next(c);
}

/** GET ?cwd=&refresh=1 → { ok, files, truncated, source }. `roots` = allowed cwd roots (real paths). */
export function handleFileList(req, res, roots, sendJson, projectCwd) {
  if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
  const params = new URL(req.url, "http://x").searchParams;
  const media = params.get("media") === "1";
  const project = media ? params.get("project") : null;
  const cwd = project ? projectCwd?.(project) : params.get("cwd");
  if (project && !cwd) return sendJson(res, 404, { ok: false, error: "No project folder is configured." });
  return confined(cwd ?? "", roots, (c) => {
    if (c.error) return sendJson(res, c.status ?? 400, { ok: false, error: c.error });
    return listFilesAsync(c.cwd, { refresh: params.get("refresh") === "1", media, includeNoise: params.get("includeNoise") === "1",
      timestamps: params.get("timestamps") === "1",
      fingerprints: params.get("fingerprints") === "1",
    }).then(
      (v) => sendJson(res, 200, { ok: true, ...v, ...(media ? { cwd: c.cwd } : {}) }),
      (e) => sendJson(res, 500, { ok: false, error: String(e?.message ?? e) }),
    );
  });
}

/** GET ?cwd=&q=&regex=1&case=1 → { ok, matches[{path,line,col,text}], truncated, engine }. */
export function handleSearch(req, res, roots, sendJson) {
  if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
  const params = new URL(req.url, "http://x").searchParams;
  return confined(params.get("cwd") ?? "", roots, (c) => {
    if (c.error) return sendJson(res, c.status ?? 400, { ok: false, error: c.error });
    const opts = searchOptions(params);
    if (!opts) return sendJson(res, 400, { ok: false, error: "q is required (max 500 chars)" });
    const ac = new AbortController();
    res.on("close", () => !res.writableFinished && ac.abort());
    return runSearch(c.cwd, opts, { signal: ac.signal }).then((r) => {
      if (ac.signal.aborted) return;
      if (r.error) return sendJson(res, 400, { ok: false, error: r.error, engine: r.engine });
      return sendJson(res, 200, { ok: true, ...r });
    });
  });
}

// ---- Files dock tree + read without the Paseo daemon -----------------------------------------
// GET /__vibesquad/fs/list?cwd=&path= → { ok, entries[{name,path,kind,size?}] }
// GET /__vibesquad/fs/read?cwd=&path=&max= → raw bytes (content-type by extension; x-vs-modified header)
// Both are confined to the agent/team cwd: no absolute paths, no `..`, symlinks must resolve inside cwd.

export const FS_READ_MAX = 25 * 1024 * 1024;
const FS_MIME = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
  ico: "image/x-icon", bmp: "image/bmp", pdf: "application/pdf", mp3: "audio/mpeg", wav: "audio/wav", ogg: "audio/ogg",
  m4a: "audio/mp4", flac: "audio/flac", aac: "audio/aac", mov: "video/quicktime", mp4: "video/mp4", webm: "video/webm", json: "application/json", html: "text/html", md: "text/markdown",
};
export const fsMime = (p) => FS_MIME[(p.split(".").pop() ?? "").toLowerCase()] ?? "application/octet-stream";

/** Repo-relative path → { rel } or { error, status }. Mirrors src/fileLinks.ts normalizeRepoPath. */
export function normalizeRel(raw) {
  const p = String(raw ?? "").replaceAll("\\", "/").replace(/^(\.\/)+/, "").replace(/\/+$/, "");
  if (p.includes("\0")) return { error: "invalid path", status: 400 };
  if (p.startsWith("/") || p.startsWith("~") || /^[A-Za-z]:/.test(p)) return { error: "path must be relative to the workspace", status: 400 };
  if (p.split("/").some((s) => s === "..")) return { error: "path must not contain ..", status: 400 };
  return { rel: p };
}

const realOr = (p) => { try { return realpathSync(p); } catch { return p; } };
const SENSITIVE_HOME_DIRS = [".vibesquad", ".paseo", ".ssh"];

/** Never a browsable workspace root: the home dir itself, or a drive / filesystem root. */
export function isUnsafeRoot(p) {
  if (typeof p !== "string" || !p) return true;
  const r = resolve(p);
  return parse(r).root === r || normPath(realOr(r)) === normPath(realOr(homedir()));
}

/** `real` sits in ~/.vibesquad, ~/.paseo or ~/.ssh (or a .git dir) and the workspace `cwd` is not itself inside that dir. */
export function isSensitivePath(real, cwd) {
  const home = realOr(homedir());
  const hit = SENSITIVE_HOME_DIRS.map((d) => realOr(join(home, d))).some((b) => insideDir(real, b) && !insideDir(cwd, b));
  return hit || real.split(/[\\/]/).some((seg) => seg.toLowerCase() === ".git");
}

/** Real path of cwd/rel, only if it stays inside cwd (symlink-safe) and avoids .git and credential dirs. */
export function resolveInCwd(cwd, rel) {
  const n = normalizeRel(rel);
  if (n.error) return n;
  if (n.rel.split("/").some((s) => s.toLowerCase() === ".git")) return { error: "not found", status: 404 };
  let real;
  try {
    real = realpathSync(join(cwd, n.rel));
  } catch {
    return { error: "not found", status: 404 };
  }
  if (!insideDir(real, cwd)) return { error: "path is outside the workspace", status: 403 };
  if (isSensitivePath(real, cwd)) return { error: "not found", status: 404 };
  return { rel: n.rel, real };
}

export function fsList(cwd, rel) {
  const r = resolveInCwd(cwd, rel);
  if (r.error) return r;
  try {
    if (!statSync(r.real).isDirectory()) return { error: "not a directory", status: 400 };
    const entries = readdirSync(r.real, { withFileTypes: true })
      .filter((d) => d.name.toLowerCase() !== ".git")
      .map((d) => {
        const path = r.rel ? `${r.rel}/${d.name}` : d.name;
        let kind = d.isDirectory() ? "directory" : "file";
        let size;
        try {
          const st = statSync(join(r.real, d.name));
          if (st.isDirectory()) kind = "directory";
          else size = st.size;
        } catch { /* dangling link: list as file */ }
        return { name: d.name, path, kind, ...(size !== undefined ? { size } : {}) };
      })
      .sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "directory" ? -1 : 1));
    return { entries };
  } catch (e) {
    return { error: String(e?.message ?? e), status: 500 };
  }
}

const isHiddenSeg = (s) => s.startsWith(".") && s !== "." && s !== "..";
const extOf = (p) => (/\.([^./\\]+)$/.exec(p)?.[1] ?? "").toLowerCase();

/**
 * Chat file actions (guard = "attach" | "download"): the requested path AND the symlink-resolved target (relative to the
 * workspace) must be visible (no dot segment), and the target's extension must be allowed: attach = md/markdown/txt on
 * both; download = the target keeps the extension of the requested link. Returns an error object or null.
 */
function guardRead(cwd, rel, real, guard) {
  const target = relative(realOr(cwd), real).split(sep).filter(Boolean);
  if (rel.split("/").some(isHiddenSeg) || target.some(isHiddenSeg)) return { error: "not found", status: 404 };
  const want = extOf(rel);
  const got = extOf(target.at(-1) ?? "");
  if (guard === "attach" ? !(ATTACH_EXT.has(want) && ATTACH_EXT.has(got)) : want !== got) return { error: "file type not allowed", status: 403 };
  return null;
}
const ATTACH_EXT = new Set(["md", "markdown", "txt"]);

/** Guarded reads on POSIX: a backslash is a literal filename char, never a separator, so normalizeRel's rewrite would open a different file. */
export const guardedBackslashRefused = (rel, platform = process.platform) => platform !== "win32" && String(rel ?? "").includes("\\");

export function fsRead(cwd, rel, max = FS_READ_MAX, guard = "", platform = process.platform) {
  if (guard && guardedBackslashRefused(rel, platform)) return { error: "not found", status: 404 };
  const r = resolveInCwd(cwd, rel);
  if (r.error) return r;
  if (guard) {
    const bad = guardRead(cwd, r.rel, r.real, guard);
    if (bad) return bad;
  }
  try {
    const st = statSync(r.real);
    if (!st.isFile()) return { error: "not a file", status: 400 };
    if (st.size > max) return { error: `file too large (${st.size} bytes)`, status: 413, size: st.size };
    return { bytes: readFileSync(r.real), size: st.size, modifiedAt: st.mtime.toISOString(), mime: fsMime(r.rel) };
  } catch (e) {
    return { error: String(e?.message ?? e), status: 500 };
  }
}

export function handleFsList(req, res, roots, sendJson) {
  if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
  const params = new URL(req.url, "http://x").searchParams;
  return confined(params.get("cwd") ?? "", roots, (c) => {
    if (c.error) return sendJson(res, c.status ?? 400, { ok: false, error: c.error });
    const r = fsList(c.cwd, params.get("path") ?? "");
    if (r.error) return sendJson(res, r.status ?? 400, { ok: false, error: r.error });
    return sendJson(res, 200, { ok: true, entries: r.entries });
  });
}

/**
 * A relative path that is missing under `cwd` may live in a sibling worktree of the same lane (an Art Lead in the main
 * repo linking a file only its worktree has). `candidates` are already-vetted dirs; one direct existence check each,
 * no scans. Returns { found: {cwd, rel} } for a unique hit, { ambiguous: [cwd...] } for several, else {}.
 */
export function findInWorktrees(cwd, rel, candidates) {
  const own = normPath(realOr(cwd));
  const hits = new Map();
  const n = normalizeRel(rel);
  if (n.error) return {};
  const segs = n.rel.split("/");
  for (const cand of candidates ?? []) {
    const dir = realOr(cand);
    if (normPath(dir) === own || isUnsafeRoot(dir)) continue;
    // A link may carry the sanctuary prefix (`worktrees/<repo>/<unit>/`, `<repo>/<unit>/`, `<unit>/`) where <unit> is this
    // candidate's folder; try the link as-is plus each prefix-stripped form. Every form still goes through resolveInCwd.
    const unit = basename(dir).toLowerCase();
    const forms = [n.rel];
    for (const at of [0, 1, 2]) {
      if (segs.length > at + 1 && segs[at].toLowerCase() === unit && (at < 2 || segs[0].toLowerCase() === "worktrees")) {
        forms.push(segs.slice(at + 1).join("/"));
      }
    }
    for (const form of forms) {
      const r = resolveInCwd(dir, form);
      if (r.error) continue;
      try { if (!statSync(r.real).isFile()) continue; } catch { continue; }
      hits.set(normPath(r.real), { cwd: dir, rel: r.rel });
    }
  }
  const all = [...hits.values()];
  if (all.length === 1) return { found: all[0] };
  return all.length ? { ambiguous: all.map((h) => h.cwd) } : {};
}

export function setFileReadHeaders(res, { mime, modifiedAt, size }) {
  res.statusCode = 200;
  res.setHeader("content-type", mime);
  res.setHeader("x-content-type-options", "nosniff");
  // SVG/HTML served from our origin must not run script if opened directly.
  res.setHeader("content-security-policy", "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'");
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-vs-modified", modifiedAt);
  res.setHeader("x-vs-size", String(size));
}

/** `worktreesFor(cwd)` (optional) lists the lane's other worktrees to try when the file is missing under cwd. */
export function handleFsRead(req, res, roots, sendJson, worktreesFor, labelFor = (d) => basename(d), cwdFor) {
  if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
  const params = new URL(req.url, "http://x").searchParams;
  const guard0 = ["attach", "download"].includes(params.get("guard"));
  return confined(params.get("cwd") ?? "", roots, async (c) => {
    if (c.error) return sendJson(res, c.status ?? 400, { ok: false, error: c.error });
    // Chat file actions are bound to their SOURCE AGENT: the server's own cwd for that agent must be the cwd the browser expects.
    if (guard0 && cwdFor) {
      if (!params.get("agentId")) return sendJson(res, 400, { ok: false, error: "agentId is required for a guarded read" });
      try {
        const raw = await cwdFor(params.get("agentId"));
        const auth = raw ? await confineReq(raw, roots) : { error: "unknown agent" };
        if (auth.error || auth.cwd !== c.cwd) return sendJson(res, 409, { ok: false, error: auth.error ? `source agent workspace unavailable: ${auth.error}` : "source agent workspace changed" });
      } catch (e) {
        return sendJson(res, 500, { ok: false, error: String(e?.message ?? e) });
      }
    }
    const asked = Number(params.get("max"));
    const max = Number.isFinite(asked) && asked > 0 ? Math.min(asked, FS_READ_MAX) : FS_READ_MAX;
    // guard=attach|download: chat file actions. Cwd-only (never a sibling worktree) and symlink-target checked.
    const guard = ["attach", "download"].includes(params.get("guard")) ? params.get("guard") : "";
    let r = fsRead(c.cwd, params.get("path") ?? "", max, guard);
    if (r.error && r.status === 404 && worktreesFor && !guard) {
      const alt = findInWorktrees(c.cwd, params.get("path") ?? "", worktreesFor(c.cwd));
      if (alt.ambiguous) {
        const rel = normalizeRel(params.get("path") ?? "").rel;
        const matches = alt.ambiguous.map((d) => `${labelFor(d)}/${rel}`); // never raw host paths
        return sendJson(res, 409, { ok: false, error: `ambiguous: ${matches.length} worktrees have this file (${matches.join(", ")})`, matches });
      }
      if (alt.found) r = fsRead(alt.found.cwd, alt.found.rel, max);
    }
    if (r.error) return sendJson(res, r.status ?? 400, { ok: false, error: r.error, size: r.size });
    setFileReadHeaders(res, r);
    res.end(r.bytes);
  });
}

// ---- Files dock writes + watch without the Paseo daemon (N2) ---------------------------------------
// POST /__vibesquad/fs/{write,create,rename,delete,duplicate} (owner-only: the caller gates every non-GET) and
// GET /__vibesquad/fs/watch?cwd=&path=&since= (long-poll; follows the read gate). Same confinement as read:
// relative paths only, realpath inside the cwd root, no .git / credential dirs, symlinks never followed out.

export const FS_WRITE_MAX = 900 * 1024; // under the 1 MiB request-body cap

const badName = (name) => typeof name !== "string" || !name || name === "." || name === ".." || /[\\/\0]/.test(name) || name.toLowerCase() === ".git" || name.length > 255;

/** New-or-existing target under cwd: the parent must resolve inside cwd; the leaf is never resolved (no symlink follow). */
function resolveNewIn(cwd, parentRel, name) {
  if (badName(name)) return { error: "invalid name", status: 400 };
  const parent = parentRel ? resolveInCwd(cwd, parentRel) : { rel: "", real: realOr(cwd) };
  if (parent.error) return parent;
  try { if (!statSync(parent.real).isDirectory()) return { error: "parent is not a directory", status: 400 }; } catch { return { error: "not found", status: 404 }; }
  const real = join(parent.real, name);
  if (!insideDir(real, realOr(cwd))) return { error: "path is outside the workspace", status: 403 };
  return { rel: parent.rel ? `${parent.rel}/${name}` : name, real, parentReal: parent.real };
}

const lexists = (p) => { try { lstatSync(p); return true; } catch { return false; } };

/** Temp file next to the target, then rename over it: a crash never leaves a half-written file. */
function atomicWrite(real, content, mode) {
  const tmp = join(dirname(real), `.${basename(real)}.vs-${process.pid}-${Date.now()}.tmp`);
  try {
    writeFileSync(tmp, content, { mode });
    renameSync(tmp, real);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
}

/** Overwrites an existing file. `expectedModifiedAt` (ISO from fs/read) guards a stale editor: mismatch => 409 conflict. */
export function fsWrite(cwd, rel, content, expectedModifiedAt) {
  if (typeof content !== "string") return { error: "content must be a string", status: 400 };
  if (Buffer.byteLength(content) > FS_WRITE_MAX) return { error: `content too large (max ${FS_WRITE_MAX} bytes)`, status: 413 };
  const r = resolveInCwd(cwd, rel);
  if (r.error) return r;
  try {
    const st = statSync(r.real);
    if (!st.isFile()) return { error: "not a file", status: 400 };
    if (expectedModifiedAt && st.mtime.toISOString() !== expectedModifiedAt) return { error: "file changed on disk", status: 409, conflict: true };
    atomicWrite(r.real, content, st.mode & 0o777);
    return { entryPath: r.rel, modifiedAt: statSync(r.real).mtime.toISOString(), size: Buffer.byteLength(content) };
  } catch (e) {
    return { error: String(e?.message ?? e), status: 500 };
  }
}

export function fsCreate(cwd, parentRel, name, kind) {
  if (kind !== "file" && kind !== "directory") return { error: "kind must be file or directory", status: 400 };
  const n = normalizeRel(parentRel ?? "");
  if (n.error) return n;
  const t = resolveNewIn(cwd, n.rel, name);
  if (t.error) return t;
  if (isSensitivePath(t.real, cwd)) return { error: "not found", status: 404 };
  if (lexists(t.real)) return { error: "already exists", status: 409 };
  try {
    if (kind === "directory") mkdirSync(t.real);
    else writeFileSync(t.real, "", { flag: "wx" });
    return { entryPath: t.rel };
  } catch (e) {
    return { error: String(e?.message ?? e), status: 500 };
  }
}

const splitRel = (rel) => { const i = rel.lastIndexOf("/"); return i < 0 ? { dir: "", leaf: rel } : { dir: rel.slice(0, i), leaf: rel.slice(i + 1) }; };

/** An existing entry (file, dir or link) other than the root; a link is the entry itself, never its target. */
function entryIn(cwd, rel) {
  const n = normalizeRel(rel);
  if (n.error) return n;
  if (!n.rel) return { error: "refusing to modify the workspace root", status: 400 };
  if (n.rel.split("/").some((s) => s.toLowerCase() === ".git")) return { error: "not found", status: 404 };
  const { dir, leaf } = splitRel(n.rel);
  const t = resolveNewIn(cwd, dir, leaf);
  if (t.error) return t;
  if (!lexists(t.real)) return { error: "not found", status: 404 };
  if (isSensitivePath(t.real, cwd)) return { error: "not found", status: 404 };
  return { ...t, dir, leaf };
}

export function fsRename(cwd, rel, name) {
  const e = entryIn(cwd, rel);
  if (e.error) return e;
  if (badName(name)) return { error: "invalid name", status: 400 };
  const dest = join(e.parentReal, name);
  if (isSensitivePath(dest, cwd)) return { error: "not found", status: 404 };
  if (lexists(dest)) return { error: "already exists", status: 409 };
  try {
    renameSync(e.real, dest);
    return { entryPath: e.dir ? `${e.dir}/${name}` : name };
  } catch (err) {
    return { error: String(err?.message ?? err), status: 500 };
  }
}

export function fsDelete(cwd, rel) {
  const e = entryIn(cwd, rel);
  if (e.error) return e;
  try {
    if (lstatSync(e.real).isDirectory()) rmSync(e.real, { recursive: true });
    else unlinkSync(e.real); // a symlink: removes the link, not its target
    return { entryPath: e.rel };
  } catch (err) {
    return { error: String(err?.message ?? err), status: 500 };
  }
}

export function fsDuplicate(cwd, rel) {
  const e = entryIn(cwd, rel);
  if (e.error) return e;
  const dot = e.leaf.lastIndexOf(".");
  const ext = dot > 0 ? e.leaf.slice(dot) : "";
  const stem = ext ? e.leaf.slice(0, dot) : e.leaf;
  let name = "";
  for (let i = 1; i < 1000 && !name; i++) {
    const cand = `${stem} copy${i > 1 ? ` ${i}` : ""}${ext}`;
    if (!lexists(join(e.parentReal, cand))) name = cand;
  }
  if (!name) return { error: "no free name for the copy", status: 409 };
  const dest = join(e.parentReal, name);
  try {
    const st = lstatSync(e.real);
    if (st.isDirectory()) cpSync(e.real, dest, { recursive: true, dereference: false, verbatimSymlinks: true });
    else if (st.isFile()) copyFileSync(e.real, dest);
    else return { error: "not a file or directory", status: 400 };
    return { entryPath: e.dir ? `${e.dir}/${name}` : name };
  } catch (err) {
    return { error: String(err?.message ?? err), status: 500 };
  }
}

// ---- watch: one fs.watch per path, shared by every waiting long-poll, closed when the last one leaves ----
// The cursor is the file's own signature (mtime:size, or "gone"), not a counter: it survives a watcher being closed
// between two polls, and a change that lands in the gap between polls still shows up as a different signature.
export const WATCH_HOLD_MS = 25_000; // client re-polls at once; keeps each request well under proxy idle limits
const WATCH_DEBOUNCE_MS = 120;
const watchers = new Map(); // normPath(real) -> { w, waiters:Set<fn>, timer }
export const _watcherCount = () => watchers.size;

const sigOf = (real) => { try { const st = statSync(real); return `${st.mtimeMs}:${st.size}`; } catch { return "gone"; } };

function watcherFor(real) {
  const key = normPath(real);
  let e = watchers.get(key);
  if (e) return e;
  e = { w: null, waiters: new Set(), timer: null };
  const bump = () => {
    clearTimeout(e.timer);
    e.timer = setTimeout(() => { for (const fn of [...e.waiters]) fn(); }, WATCH_DEBOUNCE_MS);
    e.timer.unref?.();
  };
  // Watch the parent dir, not the file: atomic saves (temp + rename) replace the inode a file watch would hold.
  const leaf = basename(real);
  e.w = watch(dirname(real), { persistent: false }, (_ev, f) => { if (!f || String(f) === leaf) bump(); });
  e.w.on("error", bump);
  watchers.set(key, e);
  return e;
}

function releaseWatcher(real, fn) {
  const key = normPath(real);
  const e = watchers.get(key);
  if (!e) return;
  if (fn) e.waiters.delete(fn);
  if (e.waiters.size) return;
  clearTimeout(e.timer);
  try { e.w?.close(); } catch { /* already closed */ }
  watchers.delete(key);
}

/**
 * Resolves { seq, changed }. `since` undefined = baseline: answers at once with the current signature. Otherwise answers
 * at once if the signature already differs, else waits until it does (changed true) or `holdMs` passes (changed false).
 * Aborting `signal` (client gone) releases the watcher.
 */
export function fsWatch(cwd, rel, since, { holdMs = WATCH_HOLD_MS, signal } = {}) {
  const n = normalizeRel(rel);
  if (n.error) return Promise.resolve(n);
  if (!n.rel) return Promise.resolve({ error: "path is required", status: 400 });
  if (n.rel.split("/").some((s) => s.toLowerCase() === ".git")) return Promise.resolve({ error: "not found", status: 404 });
  const { dir, leaf } = splitRel(n.rel);
  const t = resolveNewIn(cwd, dir, leaf);
  if (t.error) return Promise.resolve(t);
  if (isSensitivePath(t.real, cwd)) return Promise.resolve({ error: "not found", status: 404 });
  // The leaf itself may be a symlink pointing outside the workspace: don't report on it.
  if (lexists(t.real) && !insideDir(realOr(t.real), realOr(cwd))) return Promise.resolve({ error: "path is outside the workspace", status: 403 });
  const cur = sigOf(t.real);
  if (typeof since !== "string" || !since) return Promise.resolve({ seq: cur, changed: false });
  if (cur !== since) return Promise.resolve({ seq: cur, changed: true });
  let e;
  try { e = watcherFor(t.real); } catch (err) { return Promise.resolve({ error: String(err?.message ?? err), status: 500 }); }
  return new Promise((done) => {
    const finish = (changed) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      releaseWatcher(t.real, wake);
      done({ seq: sigOf(t.real), changed });
    };
    const wake = () => { if (sigOf(t.real) !== since) finish(true); };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(false), holdMs);
    e.waiters.add(wake);
    if (signal?.aborted) onAbort(); else signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** POST handlers share one shape: JSON body { cwd, path, ... } -> { ok, ...result } or { ok:false, error }. `readBody` must keep `cwd`. */
export async function handleFsMutation(op, req, res, roots, sendJson, readBody) {
  if (req.method !== "POST") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  let body;
  try { body = await readBody(req); } catch (e) { return sendJson(res, 400, { ok: false, error: String(e?.message ?? e) }); }
  const c = await confineReq(String(body?.cwd ?? ""), roots);
  if (c.error) return sendJson(res, c.status ?? 400, { ok: false, error: c.error });
  const path = String(body?.path ?? "");
  const r =
    op === "write" ? fsWrite(c.cwd, path, body?.content, typeof body?.expectedModifiedAt === "string" ? body.expectedModifiedAt : undefined)
    : op === "create" ? fsCreate(c.cwd, String(body?.parentPath ?? ""), body?.name, body?.kind)
    : op === "rename" ? fsRename(c.cwd, path, body?.name)
    : op === "delete" ? fsDelete(c.cwd, path)
    : op === "duplicate" ? fsDuplicate(c.cwd, path)
    : { error: "unknown op", status: 404 };
  if (r.error) return sendJson(res, r.status ?? 400, { ok: false, error: r.error, ...(r.conflict ? { conflict: true } : {}) });
  return sendJson(res, 200, { ok: true, ...r });
}

export function handleFsWatch(req, res, roots, sendJson) {
  if (req.method !== "GET") return sendJson(res, 405, { ok: false, error: "method not allowed" });
  const params = new URL(req.url, "http://x").searchParams;
  return confined(params.get("cwd") ?? "", roots, (c) => {
    if (c.error) return sendJson(res, c.status ?? 400, { ok: false, error: c.error });
    const since = params.get("since") || undefined;
    const ac = new AbortController();
    res.on("close", () => !res.writableFinished && ac.abort());
    return fsWatch(c.cwd, params.get("path") ?? "", since, { signal: ac.signal }).then((r) => {
      if (ac.signal.aborted) return;
      if (r.error) return sendJson(res, r.status ?? 400, { ok: false, error: r.error });
      return sendJson(res, 200, { ok: true, seq: r.seq, changed: r.changed });
    });
  });
}

/** Repo paths whose basename equals `name`; only an unambiguous single hit resolves. */
export function resolveBareName(files, name) {
  const want = String(name ?? "");
  if (!want || /[\/]/.test(want) || (process.platform === "win32" && want.includes("\\"))) return { path: null, count: 0 };
  const hits = files.filter((f) => f === want || f.endsWith(`/${want}`));
  return { path: hits.length === 1 ? hits[0] : null, count: hits.length };
}

/** GET ?agentId=&name= → { ok, path|null, count }. `cwdFor(agentId)` is the server-side agent cwd lookup. */
export async function handleFsResolve(req, res, cwdFor, sendJson, roots) {
  if (req.method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
  const params = new URL(req.url, "http://x").searchParams;
  try {
    const raw = await cwdFor(params.get("agentId") ?? "");
    if (!raw) return sendJson(res, 404, { ok: false, error: "unknown agent" });
    const c = await confineReq(raw, roots ?? []); // same realpath + roots check as list/read
    if (c.error) return sendJson(res, c.status ?? 400, { ok: false, error: c.error });
    // `cwd` = the workspace this answer was resolved in; the browser rejects an answer for any other one.
    return sendJson(res, 200, { ok: true, cwd: raw, ...resolveBareName((await listFilesAsync(c.cwd)).files, params.get("name") ?? "") });
  } catch (e) {
    return sendJson(res, 500, { ok: false, error: String(e?.message ?? e) });
  }
}
