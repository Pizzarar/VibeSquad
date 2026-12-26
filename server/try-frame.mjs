// Serves a running branch-preview build's output files directly under VibeSquad's own address
// (`/__vibesquad/try-frame/<token>/…`), so Try opens on the owner's other computers, desktop app, and phone.
// Every response carries a CSP sandbox (no allow-same-origin), nosniff, no-referrer, and frame-ancestors 'self',
// so unreviewed build code can never read VibeSquad's cookies, storage, or API — even when opened directly in a tab.
import { randomBytes } from "node:crypto";
import { createReadStream, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { createGzip, gzipSync } from "node:zlib";
import { isOurPreview, listPreviews, previewBadge, readPreview } from "./branch-preview.mjs";
import { resolveInside } from "./branch-preview-serve.mjs";
import { isValidProjectSlug } from "./playable-versions.mjs";
import { withTryPlace } from "./try-place.mjs";

export const TRY_FRAME_PREFIX = "/__vibesquad/try-frame";
const TOKEN_PATH_RE = /^\/__vibesquad\/try-frame\/([A-Za-z0-9_-]{24,64})(\/.*)?$/;
const TRY_FRAME_ASSET_URL_RE = /^\/__vibesquad\/try-frame\/([A-Za-z0-9_-]{24,64})(\/.*)$/;
const UNSAFE_PERCENT_ESCAPE_RE = /%(?:2f|5c|2e|0[0-9a-f]|1[0-9a-f]|7f)/i;

function hasUnsafeSubPath(s) {
  return /[\u0000-\u001f\u007f\\]/.test(s)
    || s.includes("//")
    || s.split("/").some(seg => seg === "." || seg === "..");
}
const VERSION_ID_RE = /^pv_[a-z0-9_-]{6,32}$/;

const DEFAULT_TTL_MS = 2 * 60 * 60_000; // 2 hours
const MAX_TOKENS = 256;
const MAX_REWRITE_CSS_BYTES = 10 * 1024 * 1024;
const MAX_REWRITE_HTML_BYTES = 10 * 1024 * 1024;
const GZIP_MIN_BYTES = 1024;

export const FRAME_CSP = "sandbox allow-scripts allow-forms allow-pointer-lock; frame-ancestors 'self'";

export const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".pck": "application/octet-stream",
  ".data": "application/octet-stream",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml",
};

const COMPRESSIBLE_EXT = new Set([
  ".html", ".js", ".mjs", ".css", ".json", ".svg", ".wasm", ".pck", ".data", ".txt", ".xml", ".map",
]);

function insideReal(root, target) {
  try {
    const r = realpathSync(root);
    const t = realpathSync(target);
    return t === r || t.startsWith(r + sep);
  } catch {
    return false;
  }
}

/** Find the running preview's output directory, strictly contained inside its scratch worktree. */
function distDirForPreview(rec) {
  if (!rec || typeof rec.scratch !== "string" || !rec.scratch) return null;
  const candidates = [];
  if (typeof rec.dist === "string" && rec.dist.trim()) candidates.push(rec.dist);
  if (typeof rec.distDir === "string" && rec.distDir.trim()) candidates.push(rec.distDir);
  if (Number.isInteger(rec.pid) && rec.pid > 1) {
    try {
      const args = readFileSync(`/proc/${rec.pid}/cmdline`, "utf8").split("\0").filter(Boolean);
      const idx = args.findIndex(a => a.endsWith("branch-preview-serve.mjs"));
      if (idx >= 0 && args[idx + 1]) candidates.push(args[idx + 1]);
    } catch { /* non-Linux or exited */ }
  }
  candidates.push(join(rec.scratch, "dist"));
  for (const cand of candidates) {
    const abs = resolve(rec.scratch, cand);
    if (existsSync(abs) && insideReal(rec.scratch, abs) && resolveInside(abs, "/index.html")) {
      return realpathSync(abs);
    }
  }
  return null;
}

function appendVary(res, value) {
  const cur = res.getHeader("vary");
  if (!cur) return void res.setHeader("vary", value);
  const parts = String(cur).split(",").map(s => s.trim()).filter(Boolean);
  if (!parts.some(p => p.toLowerCase() === value.toLowerCase())) {
    res.setHeader("vary", [...parts, value].join(", "));
  }
}

function setSecurityHeaders(res, req) {
  res.setHeader("content-security-policy", FRAME_CSP);
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
  res.setHeader("cache-control", "no-store");
  // Sandboxed frames (and sandboxed direct tabs) have opaque origin "null", so module scripts, fonts, and
  // fetch() for the build's own assets arrive with Origin: null. Never set Access-Control-Allow-Credentials.
  if (req?.headers?.origin === "null") {
    res.setHeader("access-control-allow-origin", "null");
    appendVary(res, "Origin");
  }
}

/** Parse a single HTTP byte range (`bytes=start-end`, `bytes=start-`, `bytes=-suffix`). Returns `{ start, end }` or `null`. */
export function parseByteRange(header, size) {
  if (typeof header !== "string" || !Number.isInteger(size) || size <= 0) return null;
  const m = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!m) return null;
  const [, rawStart, rawEnd] = m;
  if (!rawStart && !rawEnd) return null;
  let start, end;
  if (!rawStart) {
    const suffix = Number(rawEnd);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return null;
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd ? Number(rawEnd) : size - 1;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= size) return null;
    end = Math.min(end, size - 1);
    if (end < start) return null;
  }
  return { start, end };
}

function shouldRewritePath(p, basePath) {
  if (!p.startsWith("/") || p.startsWith("//")) return false;
  if (p === basePath || p.startsWith(basePath + "/")) return false;
  if (p.startsWith("/__vibesquad/") || p.startsWith("/api/")) return false;
  return true;
}

/** In-page shim so root-relative `/assets/...` fetches, XHRs, workers, images, and history calls stay inside the token prefix. */
function prefixShim(base) {
  const rw = u => {
    if (typeof u !== "string" || !u.startsWith("/") || u.startsWith("//")) return u;
    if (u === base || u.startsWith(base + "/") || u.startsWith("/__vibesquad/") || u.startsWith("/api/")) return u;
    return base + u;
  };
  const rwUrl = input => {
    if (typeof input === "string") return rw(input);
    if (input instanceof URL && input.origin === location.origin) {
      const next = rw(input.pathname);
      return next === input.pathname ? input : new URL(next + input.search + input.hash, input.origin);
    }
    return input;
  };
  if (typeof window.fetch === "function") {
    const origFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      if (typeof input === "string" || input instanceof URL) return origFetch(rwUrl(input), init);
      return origFetch(input, init);
    };
  }
  if (typeof XMLHttpRequest !== "undefined" && XMLHttpRequest.prototype?.open) {
    const origOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function open(method, url, ...rest) {
      return origOpen.call(this, method, rwUrl(url), ...rest);
    };
  }
  if (typeof window.Worker === "function") {
    const OrigWorker = window.Worker;
    window.Worker = function Worker(url, opts) { return new OrigWorker(rwUrl(url), opts); };
    window.Worker.prototype = OrigWorker.prototype;
  }
  if (typeof window.Audio === "function") {
    const OrigAudio = window.Audio;
    window.Audio = function Audio(src) { return src === undefined ? new OrigAudio() : new OrigAudio(rw(src)); };
    window.Audio.prototype = OrigAudio.prototype;
  }
  if (typeof Element !== "undefined" && Element.prototype?.setAttribute) {
    const origSetAttr = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function setAttribute(name, value) {
      const low = String(name).toLowerCase();
      if ((low === "src" || low === "href" || low === "poster" || low === "data") && typeof value === "string") {
        return origSetAttr.call(this, name, rw(value));
      }
      return origSetAttr.call(this, name, value);
    };
  }
  for (const [Ctor, prop] of [
    [typeof HTMLImageElement !== "undefined" && HTMLImageElement, "src"],
    [typeof HTMLScriptElement !== "undefined" && HTMLScriptElement, "src"],
    [typeof HTMLLinkElement !== "undefined" && HTMLLinkElement, "href"],
    [typeof HTMLSourceElement !== "undefined" && HTMLSourceElement, "src"],
    [typeof HTMLMediaElement !== "undefined" && HTMLMediaElement, "src"],
  ]) {
    if (!Ctor?.prototype) continue;
    const desc = Object.getOwnPropertyDescriptor(Ctor.prototype, prop);
    if (desc?.set && desc.configurable) {
      Object.defineProperty(Ctor.prototype, prop, {
        ...desc,
        set(v) { desc.set.call(this, typeof v === "string" ? rw(v) : v); },
      });
    }
  }
  if (typeof history !== "undefined") {
    for (const fn of ["pushState", "replaceState"]) {
      const orig = history[fn]?.bind(history);
      if (!orig) continue;
      history[fn] = (state, unused, url) => orig(state, unused, typeof url === "string" ? rw(url) : url);
    }
  }
}

/** Rewrite root-relative HTML asset URLs (e.g. Vite's `/assets/...`) and inject the prefix shim (+ try-place in frames). */
export function rewriteHtmlForTryFrame(html, basePath, { inFrame = true } = {}) {
  const base = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  let out = html.replace(
    /(\b(?:src|href|poster|action|data)\s*=\s*)(["'])(\/(?!\/)[^"']*)\2/gi,
    (full, prefix, quote, val) => (shouldRewritePath(val, base) ? `${prefix}${quote}${base}${val}${quote}` : full),
  );
  out = out.replace(
    /(\bsrcset\s*=\s*)(["'])([^"']+)\2/gi,
    (full, prefix, quote, val) => {
      const rewritten = val.replace(/(^|,\s*)(\/(?!\/)[^\s,]+)/g, (m, lead, path) =>
        (shouldRewritePath(path, base) ? `${lead}${base}${path}` : m));
      return `${prefix}${quote}${rewritten}${quote}`;
    },
  );
  const shim = `<script>(${prefixShim})(${JSON.stringify(base)})</script>`;
  const head = /<head[^>]*>/i.exec(out) ?? /<!doctype[^>]*>/i.exec(out);
  out = head ? out.slice(0, head.index + head[0].length) + shim + out.slice(head.index + head[0].length) : shim + out;
  if (inFrame) out = withTryPlace(out, { basePath: base });
  return out;
}

/** Rewrite root-relative `url(/...)` and `@import "/..."` references in CSS files. */
export function rewriteCssForTryFrame(css, basePath) {
  const base = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  let out = css.replace(
    /url\(\s*(["']?)(\/(?!\/)[^)"'\s]+)\1\s*\)/gi,
    (full, quote, val) => (shouldRewritePath(val, base) ? `url(${quote}${base}${val}${quote})` : full),
  );
  out = out.replace(
    /(@import\s+)(["'])(\/(?!\/)[^"']+)\2/gi,
    (full, lead, quote, val) => (shouldRewritePath(val, base) ? `${lead}${quote}${base}${val}${quote}` : full),
  );
  return out;
}

export function isTryFrameAssetPath(path) {
  return typeof path === "string" && path.startsWith(TRY_FRAME_PREFIX + "/");
}

/**
 * Strict pre-auth matcher for cookie-less try-frame asset requests.
 * Allows ONLY GET/HEAD whose raw path (before the first `?`) has a literal `/__vibesquad/try-frame/<24..64 base64url chars>/`
 * prefix/token. Percent escapes are allowed only AFTER the token segment when one decode succeeds and neither the decoded path
 * nor any nested decode contains control chars, backslashes, encoded slashes, dot segments, or double slashes.
 */
export function isTryFrameAssetRequest(req) {
  if (!req || (req.method !== "GET" && req.method !== "HEAD")) return false;
  const raw = req.url;
  if (typeof raw !== "string" || /[\u0000-\u0020\u007f#]/.test(raw)) return false;
  const qIdx = raw.indexOf("?");
  const rawPath = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
  const match = TRY_FRAME_ASSET_URL_RE.exec(rawPath);
  if (!match) return false;
  const subPath = match[2];
  if (hasUnsafeSubPath(subPath) || /%(?:2f|5c)/i.test(subPath)) return false;

  let decoded;
  try {
    decoded = decodeURIComponent(subPath);
  } catch {
    return false;
  }
  if (hasUnsafeSubPath(decoded) || decoded.split("/").length !== subPath.split("/").length) return false;

  let cur = decoded;
  for (let i = 0; i < 8 && cur.includes("%"); i += 1) {
    if (UNSAFE_PERCENT_ESCAPE_RE.test(cur)) return false;
    let next;
    try {
      next = decodeURIComponent(cur);
    } catch {
      return false;
    }
    if (next === cur) return true;
    if (hasUnsafeSubPath(next) || next.split("/").length !== cur.split("/").length) return false;
    cur = next;
  }
  return !cur.includes("%") || !UNSAFE_PERCENT_ESCAPE_RE.test(cur);
}

function acceptsGzip(req) {
  return /\bgzip\b/i.test(String(req.headers?.["accept-encoding"] ?? ""));
}

/**
 * Stateful try-frame token registry + HTTP handlers.
 * Options allow tests to inject `now`, `ttlMs`, `listPreviews`, `isOurPreview`, `readPreview`, `previewBadge`, `distDirForPreview`.
 */
export function createTryFrameStore(deps = {}) {
  const tokens = new Map();
  const nowFn = deps.now ?? (() => Date.now());
  const ttlMs = deps.ttlMs ?? DEFAULT_TTL_MS;
  const listPreviewsFn = deps.listPreviews ?? listPreviews;
  const isOurPreviewFn = deps.isOurPreview ?? isOurPreview;
  const readPreviewFn = deps.readPreview ?? readPreview;
  const previewBadgeFn = deps.previewBadge ?? previewBadge;
  const distDirFn = deps.distDirForPreview ?? distDirForPreview;

  function pruneExpired(now) {
    for (const [k, v] of tokens) {
      if (now >= v.expiresAt) tokens.delete(k);
    }
  }

  function isEntryAlive(entry) {
    if (!isOurPreviewFn(entry)) return false;
    if (entry.project && entry.ref) {
      const current = readPreviewFn(entry.project, entry.ref, { home: entry.home ?? undefined });
      if (!current || current.pid !== entry.pid) return false;
      if (entry.previewId && current.previewId && current.previewId !== entry.previewId) return false;
    }
    return true;
  }

  function issueToken({ project, versionId, homeDir } = {}) {
    const slug = typeof project === "string" ? project.toLowerCase() : "";
    if (!isValidProjectSlug(slug)) return { status: 400, error: "Invalid project slug" };
    if (typeof versionId !== "string" || !VERSION_ID_RE.test(versionId)) return { status: 400, error: "Invalid versionId" };

    const previews = listPreviewsFn(slug, { home: homeDir });
    const rec = previews.find(p => p.versionId === versionId && (p.running === true || isOurPreviewFn(p)));
    if (!rec || !isOurPreviewFn(rec)) return { status: 404, error: "Build is not running" };

    const distDir = distDirFn(rec);
    if (!distDir) return { status: 404, error: "Build output directory is not available" };

    const now = nowFn();
    pruneExpired(now);
    while (tokens.size >= MAX_TOKENS) {
      const oldest = tokens.keys().next().value;
      if (!oldest) break;
      tokens.delete(oldest);
    }

    const token = randomBytes(24).toString("base64url");
    const expiresAt = now + ttlMs;
    tokens.set(token, {
      token,
      project: slug,
      versionId,
      ref: rec.ref,
      previewId: rec.previewId ?? null,
      pid: rec.pid,
      port: rec.port,
      cfg: rec.cfg,
      distDir,
      scratch: rec.scratch,
      repoRoot: rec.repoRoot,
      pinnedSha: rec.pinnedSha ?? rec.sha,
      home: homeDir ?? null,
      expiresAt,
    });
    return {
      status: 200,
      url: `${TRY_FRAME_PREFIX}/${token}/`,
      expiresAt: new Date(expiresAt).toISOString(),
    };
  }

  function sendError(req, res, status, message, extraHeaders) {
    setSecurityHeaders(res, req);
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
    }
    res.statusCode = status;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end(req.method === "HEAD" ? undefined : message);
  }

  function handleAssetRequest(req, res, path) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return sendError(req, res, 405, "Method not allowed", { allow: "GET, HEAD" });
    }
    const match = TOKEN_PATH_RE.exec(path);
    if (!match) return sendError(req, res, 404, "Not found");

    const token = match[1];
    const subPath = match[2];
    const entry = tokens.get(token);
    if (!entry) return sendError(req, res, 404, "Not found");

    if (nowFn() >= entry.expiresAt) {
      tokens.delete(token);
      return sendError(req, res, 404, "Not found");
    }
    if (!isEntryAlive(entry)) {
      tokens.delete(token);
      return sendError(req, res, 404, "Not found");
    }

    const basePath = `${TRY_FRAME_PREFIX}/${token}`;
    if (!subPath) {
      setSecurityHeaders(res, req);
      res.statusCode = 302;
      res.setHeader("location", `${basePath}/`);
      return res.end();
    }
    if (subPath.includes("\0")) return sendError(req, res, 400, "Bad path");

    // /__preview.json badge endpoint
    if (subPath === "/__preview.json") {
      try {
        const badge = previewBadgeFn({
          project: entry.project,
          ref: entry.ref,
          repoRoot: entry.repoRoot,
          pinnedSha: entry.pinnedSha,
          home: entry.home ?? undefined,
        });
        const body = JSON.stringify(badge);
        setSecurityHeaders(res, req);
        res.statusCode = 200;
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.setHeader("content-length", Buffer.byteLength(body));
        return res.end(req.method === "HEAD" ? undefined : body);
      } catch {
        return sendError(req, res, 500, "Preview metadata unavailable");
      }
    }

    const target = subPath === "/" ? "/index.html" : subPath;
    let file = resolveInside(entry.distDir, target);
    if (!file) {
      if (extname(target)) return sendError(req, res, 404, "Not found");
      file = resolveInside(entry.distDir, "/index.html");
      if (!file) return sendError(req, res, 404, "Not found");
    }

    let st;
    try { st = statSync(file); } catch { return sendError(req, res, 404, "Not found"); }
    if (!st.isFile()) return sendError(req, res, 404, "Not found");

    const ext = extname(file).toLowerCase();
    const contentType = MIME[ext] ?? "application/octet-stream";
    const wantGzip = acceptsGzip(req);
    const rangeHeader = req.headers?.range;
    // Relay requests run inside /try-sandbox, which owns virtual routing and vsTrySave itself;
    // never inject prefixShim (which embeds the frame token) or withTryPlace (which duplicates vsTrySave).
    const isRelayed = Boolean(req?.relayDevice?.id);

    // HTML rewriting (prefix shim + try-place)
    if (ext === ".html" && !rangeHeader && !isRelayed && st.size <= MAX_REWRITE_HTML_BYTES) {
      let html;
      try { html = readFileSync(file, "utf8"); } catch { return sendError(req, res, 500, "Read failed"); }
      const inFrame = req.headers?.["sec-fetch-dest"] !== "document";
      const rewritten = rewriteHtmlForTryFrame(html, basePath, { inFrame });
      let buf = Buffer.from(rewritten, "utf8");
      setSecurityHeaders(res, req);
      res.setHeader("content-type", contentType);
      if (wantGzip && buf.length >= GZIP_MIN_BYTES) {
        buf = gzipSync(buf, { level: 1 });
        res.setHeader("content-encoding", "gzip");
        appendVary(res, "Accept-Encoding");
      }
      res.statusCode = 200;
      res.setHeader("content-length", buf.length);
      return res.end(req.method === "HEAD" ? undefined : buf);
    }

    // CSS rewriting for root-relative url(/...) and @import "/..."
    if (ext === ".css" && !rangeHeader && !isRelayed && st.size <= MAX_REWRITE_CSS_BYTES) {
      let css;
      try { css = readFileSync(file, "utf8"); } catch { return sendError(req, res, 500, "Read failed"); }
      const rewritten = rewriteCssForTryFrame(css, basePath);
      let buf = Buffer.from(rewritten, "utf8");
      setSecurityHeaders(res, req);
      res.setHeader("content-type", contentType);
      if (wantGzip && buf.length >= GZIP_MIN_BYTES) {
        buf = gzipSync(buf, { level: 1 });
        res.setHeader("content-encoding", "gzip");
        appendVary(res, "Accept-Encoding");
      }
      res.statusCode = 200;
      res.setHeader("content-length", buf.length);
      return res.end(req.method === "HEAD" ? undefined : buf);
    }

    // Range requests: stream exact slice directly from disk (never buffer into memory).
    if (rangeHeader) {
      const parsed = parseByteRange(rangeHeader, st.size);
      if (!parsed) {
        return sendError(req, res, 416, "Range not satisfiable", {
          "content-range": `bytes */${st.size}`,
          "accept-ranges": "bytes",
        });
      }
      const { start, end } = parsed;
      const chunkLen = end - start + 1;
      setSecurityHeaders(res, req);
      res.statusCode = 206;
      res.setHeader("content-type", contentType);
      res.setHeader("accept-ranges", "bytes");
      res.setHeader("content-range", `bytes ${start}-${end}/${st.size}`);
      res.setHeader("content-length", chunkLen);
      if (req.method === "HEAD") return res.end();
      const stream = createReadStream(file, { start, end });
      stream.on("error", () => res.destroy());
      res.on("close", () => stream.destroy());
      return stream.pipe(res);
    }

    // Pre-compressed `.gz` passthrough (e.g. large pre-gzipped .pck.gz / .wasm.gz)
    if (wantGzip && ext !== ".gz") {
      const gzFile = resolveInside(entry.distDir, `${target}.gz`);
      if (gzFile) {
        let gzSt;
        try { gzSt = statSync(gzFile); } catch { gzSt = null; }
        if (gzSt?.isFile()) {
          setSecurityHeaders(res, req);
          res.statusCode = 200;
          res.setHeader("content-type", contentType);
          res.setHeader("content-encoding", "gzip");
          res.setHeader("content-length", gzSt.size);
          appendVary(res, "Accept-Encoding");
          if (req.method === "HEAD") return res.end();
          const stream = createReadStream(gzFile);
          stream.on("error", () => res.destroy());
          res.on("close", () => stream.destroy());
          return stream.pipe(res);
        }
      }
    }

    // Streaming on-the-fly gzip for compressible files >= 1 KiB
    if (wantGzip && COMPRESSIBLE_EXT.has(ext) && st.size >= GZIP_MIN_BYTES) {
      setSecurityHeaders(res, req);
      res.statusCode = 200;
      res.setHeader("content-type", contentType);
      res.setHeader("content-encoding", "gzip");
      appendVary(res, "Accept-Encoding");
      if (req.method === "HEAD") return res.end();
      const raw = createReadStream(file);
      const gz = createGzip({ level: 1 });
      raw.on("error", () => { gz.destroy(); res.destroy(); });
      gz.on("error", () => { raw.destroy(); res.destroy(); });
      res.on("close", () => { raw.destroy(); gz.destroy(); });
      return raw.pipe(gz).pipe(res);
    }

    // Uncompressed streaming (zero memory buffering even for 86 MB+ game files)
    setSecurityHeaders(res, req);
    res.statusCode = 200;
    res.setHeader("content-type", contentType);
    res.setHeader("accept-ranges", "bytes");
    res.setHeader("content-length", st.size);
    if (req.method === "HEAD") return res.end();
    const stream = createReadStream(file);
    stream.on("error", () => res.destroy());
    res.on("close", () => stream.destroy());
    return stream.pipe(res);
  }

  return {
    issueToken,
    handleAssetRequest,
    clear: () => tokens.clear(),
    size: () => tokens.size,
  };
}
