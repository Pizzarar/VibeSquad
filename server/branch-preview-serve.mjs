// TS2 (docs/PLAN_ONE_CHAT_TRY_SHIP.md): static server for ONE built branch dist, spawned detached by branch-preview.mjs.
// Usage: node branch-preview-serve.mjs <distDir> <port>. Binds 127.0.0.1 only; never reads ~/.vibesquad.
import { createServer } from "node:http";
import { createReadStream, readFileSync, statSync } from "node:fs";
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
    res.setHeader("content-type", MIME[extname(file).toLowerCase()] ?? "application/octet-stream");
    res.setHeader("cache-control", "no-store");
    res.setHeader("x-frame-options", "DENY");
    createReadStream(file).on("error", () => res.destroy()).pipe(res);
  });
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  const [dist, port, cfgPath] = process.argv.slice(2);
  let cfg = null;
  try { cfg = cfgPath ? JSON.parse(readFileSync(cfgPath, "utf8")) : null; } catch { /* serve without the badge */ }
  createPreviewServer(dist, cfg).listen(Number(port), "127.0.0.1", () => console.log(`preview ${dist} on ${port}`));
}
