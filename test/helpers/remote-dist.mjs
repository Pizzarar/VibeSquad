import { execFileSync } from "node:child_process";
import { cpSync, existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { newestMtime } from "../../scripts/ui-overlap/env.mjs";

const REQUIRED_DIST_FILES = ["index.html", "try-sandbox.html", "sri-manifest.json"];

/**
 * True when `remoteDist` contains the required remote build artifacts and every one of them
 * is newer than the remote client sources under `root`.
 */
export function isRemoteDistFresh(remoteDist, { root } = {}) {
  if (!remoteDist || !root) return false;
  let distMtime = Infinity;
  for (const name of REQUIRED_DIST_FILES) {
    try {
      const mtime = statSync(join(remoteDist, name)).mtimeMs;
      if (mtime < distMtime) distMtime = mtime;
    } catch {
      return false;
    }
  }
  const srcMtime = newestMtime([
    join(root, "index.html"),
    join(root, "try-sandbox.html"),
    join(root, "src"),
    join(root, "public"),
    join(root, "vite.config.ts"),
    join(root, "package.json"),
  ]);
  return srcMtime > 0 && distMtime > srcMtime;
}

/**
 * Populate `staticDir` with a fresh remote build: copy `remoteDist` when it is up to date,
 * otherwise run `vite build --mode remote --outDir <staticDir>` into the caller's isolated dir.
 * Throws an actionable error mentioning `npm run build:remote` if Vite is missing or fails.
 */
export function prepareRemoteDist({ root, remoteDist = join(root, "dist-remote"), staticDir, exec = execFileSync }) {
  if (isRemoteDistFresh(remoteDist, { root })) {
    try {
      cpSync(remoteDist, staticDir, { recursive: true });
      return { source: "copied", staticDir };
    } catch (err) {
      if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") throw err;
      rmSync(staticDir, { recursive: true, force: true });
    }
  }

  const viteBin = join(root, "node_modules", "vite", "bin", "vite.js");
  if (!existsSync(viteBin)) {
    throw new Error(
      `dist-remote is missing or stale and ${viteBin} was not found; run "npm run build:remote" (or install dependencies) first.`,
    );
  }

  try {
    exec(process.execPath, [viteBin, "build", "--mode", "remote", "--outDir", staticDir], {
      cwd: root,
      stdio: "pipe",
    });
  } catch (err) {
    const output = [err?.stderr, err?.stdout]
      .map((buf) => (buf ? String(buf).trim() : ""))
      .filter(Boolean)
      .join("\n")
      .slice(-1000);
    const detail = output || err?.message || String(err);
    throw new Error(
      `Failed to build remote client into ${staticDir} (run "npm run build:remote" to build it manually): ${detail}`,
      { cause: err },
    );
  }

  if (!existsSync(join(staticDir, "try-sandbox.html"))) {
    throw new Error(
      `Remote build completed without try-sandbox.html in ${staticDir}; run "npm run build:remote" and verify try-sandbox.html is included.`,
    );
  }

  return { source: "built", staticDir };
}
