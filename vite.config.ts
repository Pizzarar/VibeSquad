import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { createVibesquadMiddleware } from "./server/vibesquad-api.mjs";
import { viteFsAllow } from "./server/vite-fs-allow.mjs";
import "./server/brainstorm.mjs";
import "./server/inbox.mjs";
import { getLocalToken, lockDownVibesquadHome } from "./server/auth.mjs";
import "./server/qr.mjs";
import "./server/push.mjs";

const pkg = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));

// The config dir is the workspace root. In a linked git worktree (vs worktree create)
// node_modules is a junction to the main checkout's, so Vite's default fs.allow (the
// workspace root alone) would 403 every `/@fs/` asset that realpaths through the link.
const rootDir = realpathSync(fileURLToPath(new URL(".", import.meta.url)));

// Dev server mounts the same middleware the production server (server/serve.mjs) uses
// (/__vibesquad/inbox, /__vibesquad/brainstorm-summary, /__vibesquad/vs-log, /__vibesquad/brainstorm-restart, /api/teams, etc.).
function vibesquadApi() {
  return {
    name: "vibesquad-api",
    configureServer(server: any) {
      // Same order as serve.mjs: lock ~/.vibesquad, then create the local token the middleware checks.
      lockDownVibesquadHome();
      getLocalToken();
      server.middlewares.use(createVibesquadMiddleware());
    },
  };
}

// E5-R2 (idea-1460, E5_THREAT_MODEL.md §2 H3 / §7 item 6): the remote build (dist-remote/) is served by the relay host
// under CSP `default-src 'self'` (no inline script, no eval). After the bundle is on disk this plugin
//  1. moves every inline classic <script> in index.html (the theme-before-first-paint snippet) into its own
//     assets/inline-<sha>.js file, so it still runs before first paint without needing 'unsafe-inline';
//  2. adds integrity="sha384-…" crossorigin="anonymous" to every <script src>, <link rel=stylesheet> and
//     <link rel=modulepreload> that points into the build, hashing the bytes as written;
//  3. writes sri-manifest.json with the sha384 of EVERY emitted .js/.css (lazy chunks included) for release notes.
// Desktop / dev builds never load it.
export function sriIntegrity(b: Buffer | string): string {
  return `sha384-${createHash("sha384").update(b).digest("base64")}`;
}

export function remoteSriPlugin() {
  let outDir = "";
  let base = "./";
  return {
    name: "vibesquad-remote-sri",
    apply: "build" as const,
    enforce: "post" as const,
    configResolved(c: { root: string; base: string; build: { outDir: string } }) {
      outDir = resolve(c.root, c.build.outDir);
      base = c.base || "./";
    },
    writeBundle(_opts: unknown, bundle: Record<string, { type: string }>) {
      const fileFor = (url: string): string | null => {
        if (/^[a-z][a-z0-9+.-]*:|^\/\//i.test(url)) return null; // absolute URL: not ours
        let rel = url.split(/[?#]/)[0];
        if (base !== "./" && base !== "" && rel.startsWith(base)) rel = rel.slice(base.length);
        rel = rel.replace(/^\.?\//, "");
        const abs = resolve(outDir, rel);
        return abs.startsWith(outDir + sep) ? abs : null;
      };
      const hashed = (tag: string, url: string, htmlName: string): string => {
        const f = fileFor(url);
        if (!f) throw new Error(`remote build: ${url} in ${htmlName} is not a build asset (SRI needs one)`);
        const integrity = sriIntegrity(readFileSync(f));
        const t = tag.replace(/\s(integrity|crossorigin)(\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?(?=[\s>/])/gi, "");
        return t.replace(/\s*\/?>$/, (end) => ` integrity="${integrity}" crossorigin="anonymous"${end.includes("/") ? " />" : ">"}`);
      };
      const htmlPages = ["index.html"];
      if (existsSync(join(outDir, "try-sandbox.html"))) htmlPages.push("try-sandbox.html");
      const files = new Set(Object.keys(bundle).filter((f) => /\.(m?js|css)$/i.test(f)));
      const manifest: Record<string, string> = {};
      for (const htmlName of htmlPages) {
        const htmlPath = join(outDir, htmlName);
        let html = readFileSync(htmlPath, "utf8");
        // 1. inline classic scripts -> files (a module or JSON-typed inline script would be a build error under the CSP).
        html = html.replace(/<script(\s[^>]*)?>([\s\S]*?)<\/script>/gi, (tag, attrs = "", body: string) => {
          if (/\ssrc\s*=/i.test(attrs) || !body.trim()) return tag;
          if (/\stype\s*=\s*["']?(?!text\/javascript)/i.test(attrs)) throw new Error(`remote build: inline <script${attrs}> in ${htmlName} cannot run under the relay CSP`);
          const code = `${body.trim()}\n`;
          const name = `assets/inline-${createHash("sha256").update(code).digest("hex").slice(0, 10)}.js`;
          writeFileSync(join(outDir, name), code);
          return `<script src="${base}${name}"></script>`;
        });
        // 2. SRI on every build-local script / stylesheet / modulepreload tag.
        let tagged = 0;
        html = html.replace(/<script\b[^>]*\ssrc\s*=\s*["']([^"']+)["'][^>]*>/gi, (tag, url: string) => (tagged++, hashed(tag, url, htmlName)));
        html = html.replace(/<link\b[^>]*>/gi, (tag) => {
          const rel = /\srel\s*=\s*["']?([^"'\s>]+)/i.exec(tag)?.[1]?.toLowerCase() ?? "";
          if (rel !== "stylesheet" && rel !== "modulepreload") return tag;
          const href = /\shref\s*=\s*["']([^"']+)["']/i.exec(tag)?.[1];
          if (!href) return tag;
          tagged++;
          return hashed(tag, href, htmlName);
        });
        if (!tagged) throw new Error(`remote build: no script/stylesheet tags found in ${htmlName}`);
        writeFileSync(htmlPath, html);
        for (const m of html.matchAll(/\ssrc="[^"]*?(assets\/inline-[0-9a-f]+\.js)"/g)) files.add(m[1]);
        manifest[htmlName] = sriIntegrity(html);
      }
      // 3. Manifest of every emitted JS/CSS file (the inline-* files are written above, not part of `bundle`).
      const sorted: Record<string, string> = {};
      for (const f of [...files].sort()) sorted[f] = sriIntegrity(readFileSync(join(outDir, f)));
      for (const htmlName of htmlPages) sorted[htmlName] = manifest[htmlName];
      writeFileSync(join(outDir, "sri-manifest.json"), `${JSON.stringify({ algorithm: "sha384", files: sorted }, null, 2)}\n`);
    },
  };
}

export default defineConfig(({ mode }) => {
  const isRemoteBuild = mode === "remote" || process.env.VITE_VS_REMOTE === "1";
  if (isRemoteBuild) process.env.VITE_VS_REMOTE = "1";
  const trySandboxEntry = join(rootDir, "try-sandbox.html");
  const hasTrySandbox = isRemoteBuild && existsSync(trySandboxEntry);
  const floorPreviewEntry = join(rootDir, "floor-supervision-preview.html");
  const hasFloorPreview = !isRemoteBuild && existsSync(floorPreviewEntry);
  const buildInput: Record<string, string> | undefined = hasTrySandbox
    ? { index: join(rootDir, "index.html"), "try-sandbox": trySandboxEntry }
    : hasFloorPreview
      ? { index: join(rootDir, "index.html"), "floor-supervision-preview": floorPreviewEntry }
      : undefined;

  return {
    base: isRemoteBuild ? process.env.VITE_BASE_PATH || "./" : "/",
    plugins: isRemoteBuild ? [react(), remoteSriPlugin()] : [react(), vibesquadApi()],
    // Keep the dep-optimizer cache per checkout: the default (node_modules/.vite) is the
    // junction target in a linked worktree, so a worktree dev server would read/write the
    // main checkout's cache (re-optimizing on every checkout switch).
    cacheDir: ".vite",
    define: {
      __VS_APP_VERSION__: JSON.stringify(pkg.version || "0.2.0"),
      ...(isRemoteBuild ? { "import.meta.env.VITE_VS_REMOTE": JSON.stringify("1") } : {}),
    },
    build: {
      outDir: isRemoteBuild ? "dist-remote" : "dist",
      emptyOutDir: true,
      ...(buildInput ? { rollupOptions: { input: buildInput } } : {}),
    },
    server: {
      port: 5180,
      fs: {
        allow: viteFsAllow(rootDir),
      },
    },
  };
});
