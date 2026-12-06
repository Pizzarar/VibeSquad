// E1 (bug-1206e): serves the profiling build from ~/.cache/bug-1206e-work/dist and proxies everything else to the live server.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const DIST = path.join(os.homedir(), ".cache", "bug-1206e-work", "dist");
const PORT = Number(process.env.PERF_PORT || 5291);
const UP = Number(process.env.VIBESQUAD_PORT || 4180);
const MIME = { ".js": "text/javascript", ".css": "text/css", ".html": "text/html", ".woff2": "font/woff2", ".woff": "font/woff", ".png": "image/png", ".ico": "image/x-icon", ".map": "application/json", ".webmanifest": "application/json", ".svg": "image/svg+xml" };
http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  const api = u.pathname.startsWith("/__vibesquad") || u.pathname.startsWith("/api/");
  if (!api) {
    let f = path.join(DIST, path.normalize(u.pathname).replace(/^(\.\.[/\\])+/, ""));
    if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(DIST, "index.html");
    res.writeHead(200, { "content-type": MIME[path.extname(f)] || "application/octet-stream" });
    return fs.createReadStream(f).pipe(res);
  }
  const headers = { ...req.headers, host: `127.0.0.1:${UP}` };
  delete headers.origin; delete headers.referer;
  const p = http.request({ host: "127.0.0.1", port: UP, path: req.url, method: req.method, headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  p.on("error", () => { res.writeHead(502); res.end(); });
  req.pipe(p);
}).listen(PORT, "127.0.0.1", () => console.log("perf proxy on", PORT));
