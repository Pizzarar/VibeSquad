// TS2 (docs/PLAN_ONE_CHAT_TRY_SHIP.md): static server for ONE built branch dist, spawned detached by branch-preview.mjs.
// Usage: node branch-preview-serve.mjs <distDir> <port>. Binds 127.0.0.1 only; never reads ~/.vibesquad.
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { closeSync, constants as FS, createReadStream, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, join, normalize, relative, resolve, sep } from "node:path";
import { createGzip } from "node:zlib";
import { withTryPlace } from "./try-place.mjs";

/** Only a cockpit on this computer may show a build in a frame. */
const FRAME_RULE = "frame-ancestors http://127.0.0.1:* http://localhost:* https://127.0.0.1:* https://localhost:*";

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".webp": "image/webp", ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff", ".map": "application/json", ".txt": "text/plain",
  ".wasm": "application/wasm", ".pck": "application/octet-stream" };

const COMPRESSIBLE = new Set([".wasm", ".pck", ".js", ".mjs", ".css", ".json", ".svg", ".txt", ".map", ".html"]);
const DEFAULT_MAX_DYNAMIC_GZIP_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_DYNAMIC_GZIP_STREAMS = 4;

function etagMatches(header, etag) {
  if (!header) return false;
  return String(header).split(",").some((part) => {
    const token = part.trim().replace(/^W\//, "");
    return token === "*" || token === etag;
  });
}

function hashFile(filePath) {
  return new Promise((ok) => {
    let fd;
    try {
      fd = openSync(filePath, FS.O_RDONLY | (FS.O_NOFOLLOW ?? 0));
      const st = fstatSync(fd);
      if (!st.isFile()) { closeSync(fd); return ok(null); }
    } catch {
      return ok(null);
    }
    const hash = createHash("sha256");
    let size = 0;
    const stream = createReadStream("", { fd, autoClose: true });
    stream.on("data", (chunk) => { size += chunk.length; hash.update(chunk); });
    stream.once("error", () => ok(null));
    stream.once("end", () => ok({ size, sha256: hash.digest("hex") }));
  });
}

/** Realpath containment of BOTH the dist root and the requested file: a symlink inside dist that points outside is refused. */
export function resolveInside(dir, urlPath) {
  let p, root, real;
  try { root = realpathSync(dir); p = normalize(join(root, decodeURIComponent(urlPath))); } catch { return null; }
  if (p !== root && !p.startsWith(root + sep)) return null;
  try { real = realpathSync(p); } catch { return null; }
  if (real !== root && !real.startsWith(root + sep)) return null;
  try { return statSync(real).isFile() ? real : null; } catch { return null; }
}

/** `cfg` = { project, ref, repoRoot, pinnedSha, home, isGodot?, gzManifest?, maxDynamicGzipBytes?, maxDynamicGzipStreams? }. */
export function createPreviewServer(distDir, cfg = null) {
  const dir = resolve(distDir);
  const useEtagCaching = Boolean(cfg?.isGodot || cfg?.gzManifest);
  const gzManifest = cfg?.gzManifest && typeof cfg.gzManifest === "object" ? cfg.gzManifest : null;
  const maxDynamicGzipBytes = Number.isFinite(cfg?.maxDynamicGzipBytes) && cfg.maxDynamicGzipBytes >= 0
    ? cfg.maxDynamicGzipBytes
    : DEFAULT_MAX_DYNAMIC_GZIP_BYTES;
  const maxDynamicGzipStreams = Number.isInteger(cfg?.maxDynamicGzipStreams) && cfg.maxDynamicGzipStreams >= 0
    ? cfg.maxDynamicGzipStreams
    : DEFAULT_MAX_DYNAMIC_GZIP_STREAMS;
  let activeDynamicGzipStreams = 0;

  return createServer((req, res) => {
    void (async () => {
      if (req.method !== "GET" && req.method !== "HEAD") { res.statusCode = 405; return res.end("read-only preview"); }
      const urlPath = (req.url ?? "/").split("?")[0];
      if (cfg && urlPath === "/__preview.json") {
        try {
          const { previewBadge } = await import("./branch-preview.mjs");
          res.setHeader("content-type", "application/json");
          res.setHeader("cache-control", "no-store");
          res.end(JSON.stringify(previewBadge({ ...cfg, home: cfg.home ?? undefined })));
        } catch {
          res.statusCode = 500;
          res.end("{}");
        }
        return;
      }
      const file = resolveInside(dir, urlPath === "/" ? "/index.html" : urlPath) ?? resolveInside(dir, "/index.html");
      if (!file) { res.statusCode = 404; return res.end("not found"); }
      const ext = extname(file).toLowerCase();
      let st;
      try { st = statSync(file); } catch { res.statusCode = 404; return res.end("not found"); }
      const isFramedHtml = ext === ".html" && req.headers["sec-fetch-dest"] === "iframe";
      const compressible = !isFramedHtml && COMPRESSIBLE.has(ext);
      const acceptsGzip = compressible && /\bgzip\b/i.test(String(req.headers["accept-encoding"] ?? ""));

      let gzFile = null;
      let gzSize = 0;
      let gzSha256 = null;
      let srcInfo = null;

      if (acceptsGzip && gzManifest) {
        const rel = "/" + relative(realpathSync(dir), file).split(sep).join("/");
        const entry = Object.hasOwn(gzManifest, rel) ? gzManifest[rel] : null;
        if (entry && typeof entry.srcSha256 === "string" && typeof entry.gzSha256 === "string"
            && Number.isInteger(entry.srcSize) && Number.isInteger(entry.gzSize)) {
          const candidate = resolveInside(dir, `${rel}.gz`);
          if (candidate) {
            try {
              const gst = lstatSync(candidate);
              if (gst.isFile() && !gst.isSymbolicLink() && gst.size === entry.gzSize && st.size === entry.srcSize) {
                srcInfo = await hashFile(file);
                const gzInfo = srcInfo && srcInfo.size === entry.srcSize && srcInfo.sha256 === entry.srcSha256
                  ? await hashFile(candidate)
                  : null;
                if (gzInfo && gzInfo.size === entry.gzSize && gzInfo.sha256 === entry.gzSha256) {
                  gzFile = candidate;
                  gzSize = gzInfo.size;
                  gzSha256 = gzInfo.sha256;
                }
              }
            } catch { /* manifest mismatch or unreadable: do not serve .gz */ }
          }
        }
      }

      let framedBuf = null;
      if (isFramedHtml) {
        try {
          framedBuf = Buffer.from(withTryPlace(readFileSync(file, "utf8")), "utf8");
        } catch {
          return res.destroy();
        }
      }

      const canDynamicGzip = !isFramedHtml && !gzFile && acceptsGzip
        && st.size <= maxDynamicGzipBytes
        && activeDynamicGzipStreams < maxDynamicGzipStreams;

      const shaTag = cfg?.pinnedSha ? `${String(cfg.pinnedSha).slice(0, 12)}-` : "";
      let etag = null;
      if (useEtagCaching) {
        if (isFramedHtml && framedBuf) {
          const framedHash = createHash("sha256").update(framedBuf).digest("hex").slice(0, 24);
          etag = `"${shaTag}${framedHash}-framed"`;
        } else if (gzFile && gzSha256) {
          etag = `"${shaTag}${gzSha256.slice(0, 24)}-gzf"`;
        } else {
          if (!srcInfo) srcInfo = await hashFile(file);
          if (srcInfo) {
            etag = `"${shaTag}${srcInfo.sha256.slice(0, 24)}${canDynamicGzip ? "-gz" : ""}"`;
          }
        }
      }

      res.setHeader("content-type", MIME[ext] ?? "application/octet-stream");
      res.setHeader("cache-control", useEtagCaching && etag ? "no-cache" : "no-store");
      if (useEtagCaching && etag) res.setHeader("etag", etag);
      if (ext === ".html") res.setHeader("vary", "Accept-Encoding, Sec-Fetch-Dest");
      else if (compressible) res.setHeader("vary", "Accept-Encoding");
      res.setHeader("content-security-policy", FRAME_RULE);
      // The Try page frames a build with no origin of its own, so the build's own module scripts and fonts arrive as origin "null".
      if (req.headers.origin === "null") res.setHeader("access-control-allow-origin", "null");
      if (useEtagCaching && etag && etagMatches(req.headers["if-none-match"], etag)) {
        res.statusCode = 304;
        return res.end();
      }
      if (isFramedHtml && framedBuf) {
        res.setHeader("content-length", String(framedBuf.length));
        return req.method === "HEAD" ? res.end() : res.end(framedBuf);
      }
      if (gzFile) {
        res.setHeader("content-encoding", "gzip");
        res.setHeader("content-length", String(gzSize));
        if (req.method === "HEAD") return res.end();
        return createReadStream(gzFile).on("error", () => res.destroy()).pipe(res);
      }
      if (canDynamicGzip) {
        res.setHeader("content-encoding", "gzip");
        if (req.method === "HEAD") return res.end();
        activeDynamicGzipStreams++;
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          activeDynamicGzipStreams = Math.max(0, activeDynamicGzipStreams - 1);
        };
        res.once("close", release);
        res.once("finish", release);
        const srcStream = createReadStream(file);
        const gzStream = createGzip({ level: ext === ".pck" ? 1 : 6 });
        srcStream.on("error", () => { release(); res.destroy(); });
        gzStream.on("error", () => { release(); res.destroy(); });
        return srcStream.pipe(gzStream).pipe(res);
      }
      res.setHeader("content-length", String(st.size));
      if (req.method === "HEAD") return res.end();
      createReadStream(file).on("error", () => res.destroy()).pipe(res);
    })().catch(() => { if (!res.headersSent) { res.statusCode = 500; res.end("error"); } else res.destroy(); });
  });
}

function isPipedStdin() {
  try {
    const st = fstatSync(0);
    return st.isFIFO() || st.isSocket();
  } catch {
    return false;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const [dist, port, cfgPath] = process.argv.slice(2);
  let cfg = null;
  try { cfg = cfgPath ? JSON.parse(readFileSync(cfgPath, "utf8")) : null; } catch { /* serve without the badge */ }
  const srv = createPreviewServer(dist, cfg);
  let closing = false;
  let parentTimer = null;
  const shutdown = () => {
    if (closing) return;
    closing = true;
    if (parentTimer) { clearInterval(parentTimer); parentTimer = null; }
    try { process.stdin.destroy(); } catch {}
    srv.close(() => process.exit(0));
    srv.closeAllConnections?.();
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  if (isPipedStdin()) {
    process.stdin.resume();
    process.stdin.once("end", shutdown);
    process.stdin.once("close", shutdown);
    process.stdin.once("error", shutdown);
  }
  const parentPid = Number(process.env.VS_PREVIEW_PARENT_PID);
  if (Number.isInteger(parentPid) && parentPid > 1) {
    const directParent = process.platform !== "win32" && process.ppid === parentPid;
    const pollMs = Math.max(50, Number(process.env.VS_PREVIEW_PARENT_POLL_MS) || 250);
    const checkParent = () => {
      if (directParent && process.ppid !== parentPid) return shutdown();
      try { process.kill(parentPid, 0); } catch (e) { if (e?.code === "ESRCH") shutdown(); }
    };
    parentTimer = setInterval(checkParent, pollMs);
    parentTimer.unref();
    checkParent();
  }
  srv.once("error", (e) => { console.error(`preview server failed: ${e.message}`); process.exit(1); });
  srv.listen(Number(port), "127.0.0.1", () => console.log(`preview ${dist} on ${port}`));
}
