import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Linux browser names, looked up on PATH and in the standard install dirs (forge audit R8).
const LINUX_BROWSER_NAMES = ["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "microsoft-edge"];
const LINUX_BROWSER_DIRS = ["/usr/bin", "/snap/bin", "/usr/local/bin", "/opt/google/chrome", "/opt/microsoft/msedge"];

/** First existing browser executable. Windows candidates are unchanged; off win32 the Linux list is tried instead. */
export function findBrowser({ platform = process.platform, env = process.env, exists } = {}) {
  const has = exists ?? ((p) => { try { return fs.existsSync(p); } catch { return false; } });
  const override = env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  if (platform === "win32") {
    const l = env.LOCALAPPDATA;
    return [
      override,
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
      "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
      l && `${l}/Microsoft/Edge/Application/msedge.exe`,
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
      l && `${l}/Google/Chrome/Application/chrome.exe`,
    ].filter(Boolean).find(has) ?? null;
  }
  const pathDirs = (env.PATH || "").split(":").filter(Boolean);
  const dirs = [...pathDirs, ...LINUX_BROWSER_DIRS.filter((d) => !pathDirs.includes(d))];
  const names = platform === "darwin" ? ["Google Chrome", "chromium", "microsoft-edge"] : LINUX_BROWSER_NAMES;
  const found = [];
  for (const d of dirs) for (const n of names) found.push(`${d}/${n}`);
  if (platform === "darwin") found.push("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge");
  return [override, ...found].filter(Boolean).find(has) ?? null;
}

/** True when `exe` is a snap Chromium: it lives under /snap, or it is the /usr/bin wrapper script that execs /snap/bin/chromium. */
function readFileHead(p, n = 4096) {
  const fd = fs.openSync(p, "r");
  try {
    const buf = Buffer.alloc(n);
    const got = fs.readSync(fd, buf, 0, n, 0);
    return buf.subarray(0, got).toString("latin1");
  } finally { fs.closeSync(fd); }
}

export function isSnapBrowser(exe, { readHead = readFileHead } = {}) {
  if (!exe) return false;
  if (exe.startsWith("/snap/")) return true;
  try { return readHead(exe).includes("/snap/bin/"); } catch { return false; }
}

// Snap Chromium sees its own private /tmp and cannot write under a hidden $HOME dir. ~/snap/chromium/common is the one place it and
// the host see identically, so Playwright can delete what the browser wrote there (idea-1834/1840).
// Chromium binds a unix socket under TMPDIR (107 bytes max): <common>/vs-pw-XXXXXX/org.chromium.Chromium.XXXXXX/SingletonSocket.
const SNAP_COMMON_MAX_LEN = 107 - 13 - 45;

/**
 * Where a snap browser's temp files must go, or null to leave TMPDIR alone. Playwright makes its temp profile and artifacts
 * dirs under os.tmpdir() at launch. Two tmpdirs break that for a snap: a hidden dir under $HOME (the forge service's
 * ~/.cache/vibesquad-tmp), where the profile (SingletonLock) cannot be created, and /tmp, where the browser writes into the
 * snap's private /tmp, so the host dir stays empty and the real profile is never removed. Both move to ~/snap/chromium/common;
 * without that dir (or with a too-long path) a hidden tmpdir falls back to /tmp and a /tmp one stays.
 */
export function snapSafeTmpdir({ exe, tmpdir = os.tmpdir(), home = os.homedir(), platform = process.platform, snap, readHead, exists = fs.existsSync } = {}) {
  if (platform !== "linux") return null; // never touch the browser file off Linux
  if (!(snap ?? isSnapBrowser(exe, readHead ? { readHead } : undefined))) return null;
  const rel = path.relative(home, tmpdir);
  const underHome = !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
  const hidden = underHome && rel.split(path.sep).some((seg) => seg.startsWith("."));
  const privateTmp = !underHome && !path.relative("/tmp", tmpdir).startsWith("..");
  if (!hidden && !privateTmp) return null; // a visible dir: snap and host agree on it
  const common = path.join(home, "snap", "chromium", "common");
  if (common.length <= SNAP_COMMON_MAX_LEN && exists(common)) return common;
  return hidden ? "/tmp" : null;
}
