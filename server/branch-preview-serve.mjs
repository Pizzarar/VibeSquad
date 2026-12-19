// TS2 (docs/PLAN_ONE_CHAT_TRY_SHIP.md): static server for ONE built branch dist, spawned detached by branch-preview.mjs.
// Usage: node branch-preview-serve.mjs <distDir> <port>. Binds 127.0.0.1 only; never reads ~/.vibesquad.
import { createServer } from "node:http";
import { createReadStream, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".webp": "image/webp", ".ico": "image/x-icon", ".woff2": "font/woff2", ".woff": "font/woff", ".map": "application/json", ".txt": "text/plain" };

export function resolveInside(dir, urlPath) {
  let p;
  try { p = normalize(join(dir, decodeURIComponent(urlPath))); } catch { return null; }
  if (p !== dir && !p.startsWith(dir + sep)) return null;
  try { return statSync(p).isFile() ? p : null; } catch { return null; }
}

export function createPreviewServer(distDir) {
  const dir = resolve(distDir);
  return createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") { res.statusCode = 405; return res.end("read-only preview"); }
    const urlPath = (req.url ?? "/").split("?")[0];
    const file = resolveInside(dir, urlPath === "/" ? "/index.html" : urlPath) ?? resolveInside(dir, "/index.html");
    if (!file) { res.statusCode = 404; return res.end("not found"); }
    res.setHeader("content-type", MIME[extname(file).toLowerCase()] ?? "application/octet-stream");
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-frame-options", "DENY");
    createReadStream(file).on("error", () => res.destroy()).pipe(res);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const [dist, port] = process.argv.slice(2);
  createPreviewServer(dist).listen(Number(port), "127.0.0.1", () => console.log(`preview ${dist} on ${port}`));
}
