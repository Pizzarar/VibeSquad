// TS2 (docs/PLAN_ONE_CHAT_TRY_SHIP.md): static server for ONE built branch dist, spawned detached by branch-preview.mjs.
// Usage: node branch-preview-serve.mjs <distDir> <port>. Binds 127.0.0.1 only; never reads ~/.vibesquad.
import { createServer } from "node:http";
import { createReadStream, fstatSync, readFileSync, realpathSync, statSync } from "node:fs";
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

function etagMatches(header, etag) {
  if (!header) return false;
  return String(header).split(",").some((part) => {
    const token = part.trim().replace(/^W\//, "");
    return token === "*" || token === etag;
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

/** `cfg` = { project, ref, repoRoot, pinnedSha, home }: enables GET /__preview.json (pinned sha, tip sha, behind, resolved). */
export function createPreviewServer(distDir, cfg = null) {
  const dir = resolve(distDir);
  return createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") { res.statusCode = 405; return res.end("read-only preview"); }
    const urlPath = (req.url ?? "/").split("?")[0];
    if (cfg && urlPath === "/__preview.json") {
      return import("./branch-preview.mjs").then(({ previewBadge }) => {
        res.setHeader("content-type", "application/json"); res.setHeader("cache-control", "no-store");
        res.end(JSON.stringify(previewBadge({ ...cfg, home: cfg.home ?? undefined })));
      }).catch(() => { res.statusCode = 500; res.end("{}"); });
    }
    const file = resolveInside(dir, urlPath === "/" ? "/index.html" : urlPath) ?? resolveInside(dir, "/index.html");
    if (!file) { res.statusCode = 404; return res.end("not found"); }
    const ext = extname(file).toLowerCase();
    const st = statSync(file);
    const isFramedHtml = ext === ".html" && req.headers["sec-fetch-dest"] === "iframe";
    const compressible = !isFramedHtml && COMPRESSIBLE.has(ext);
    const acceptsGzip = compressible && /\bgzip\b/i.test(String(req.headers["accept-encoding"] ?? ""));
    let gzFile = null, gzStat = null;
    if (acceptsGzip) {
      const rel = "/" + relative(realpathSync(dir), file).split(sep).join("/");
      const candidate = resolveInside(dir, `${rel}.gz`);
      if (candidate) {
        try {
          const gst = statSync(candidate);
          if (gst.isFile() && gst.mtimeMs >= st.mtimeMs) { gzFile = candidate; gzStat = gst; }
        } catch { /* fall back to dynamic gzip */ }
      }
    }
    const shaTag = cfg?.pinnedSha ? `${String(cfg.pinnedSha).slice(0, 12)}-` : "";
    const variant = isFramedHtml ? "-framed" : (gzFile ? "-gzf" : (acceptsGzip ? "-gz" : ""));
    const etag = `"${shaTag}${st.size.toString(36)}-${Math.trunc(st.mtimeMs).toString(36)}${variant}"`;
    res.setHeader("content-type", MIME[ext] ?? "application/octet-stream");
    res.setHeader("cache-control", "no-cache");
    res.setHeader("etag", etag);
    if (ext === ".html") res.setHeader("vary", "Accept-Encoding, Sec-Fetch-Dest");
    else if (compressible) res.setHeader("vary", "Accept-Encoding");
    res.setHeader("content-security-policy", FRAME_RULE);
    // The Try page frames a build with no origin of its own, so the build's own module scripts and fonts arrive as origin "null".
    if (req.headers.origin === "null") res.setHeader("access-control-allow-origin", "null");
    if (etagMatches(req.headers["if-none-match"], etag)) {
      res.statusCode = 304;
      return res.end();
    }
    if (isFramedHtml) {
      try {
        const html = withTryPlace(readFileSync(file, "utf8"));
        res.setHeader("content-length", String(Buffer.byteLength(html)));
        return req.method === "HEAD" ? res.end() : res.end(html);
      } catch { return res.destroy(); }
    }
    if (gzFile && gzStat) {
      res.setHeader("content-encoding", "gzip");
      res.setHeader("content-length", String(gzStat.size));
      if (req.method === "HEAD") return res.end();
      return createReadStream(gzFile).on("error", () => res.destroy()).pipe(res);
    }
    if (acceptsGzip) {
      res.setHeader("content-encoding", "gzip");
      if (req.method === "HEAD") return res.end();
      return createReadStream(file).on("error", () => res.destroy()).pipe(createGzip({ level: ext === ".pck" ? 1 : 6 })).on("error", () => res.destroy()).pipe(res);
    }
    res.setHeader("content-length", String(st.size));
    if (req.method === "HEAD") return res.end();
    createReadStream(file).on("error", () => res.destroy()).pipe(res);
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
