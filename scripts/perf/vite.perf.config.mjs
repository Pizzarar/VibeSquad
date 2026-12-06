// E1 (bug-1206e): unminified, sourcemapped, React-profiling build for client perf traces. Output goes under ~/.cache.
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
export default defineConfig({
  root,
  base: "/",
  cacheDir: path.join(os.homedir(), ".cache", "bug-1206e-work", "vite-cache"),
  plugins: [react()],
  define: { __VS_APP_VERSION__: JSON.stringify(pkg.version || "0.2.0") },
  resolve: { alias: [{ find: /^react-dom\/client$/, replacement: "react-dom/profiling" }] },
  build: { outDir: path.join(os.homedir(), ".cache", "bug-1206e-work", "dist"), emptyOutDir: true, minify: false, sourcemap: true },
});
