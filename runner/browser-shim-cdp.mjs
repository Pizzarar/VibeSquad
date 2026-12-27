#!/usr/bin/env node
// Lightweight CLI bridge for runner/browser-shim/chromium-browser CDP pipe mode so snap detection,
// home-containment validation, identity-bound directory creation/removal, and stale-dir sweeping
// reuse runner/browser-env.mjs directly with zero drift.
import fs from "node:fs";
import path from "node:path";
import {
  captureDirIdentity,
  createBoundDir,
  ensureSnapCommonDir,
  isSnapBrowser,
  isSnapVisibleTmpdir,
  needsSnapUserDataDirRewrite,
  removeBoundDir,
  resolveInstalledSnapName,
  resolveSnapLaunch,
  SNAP_CDP_PREFIX,
  snapCommonDir,
  snapSafeTmpdir,
  sweepStaleSnapRunDirs,
} from "./browser-env.mjs";

const ISO_SUBDIRS = ["home", "config", "cache", "data", "user-data"];

const [, , cmd, ...args] = process.argv;

if (cmd === "is-snap") {
  const exe = args[0] || "";
  process.exit(isSnapBrowser(exe) ? 0 : 1);
}

if (cmd === "snap-name") {
  const exe = args[0] || "";
  const name = resolveInstalledSnapName(exe, {
    exists: process.env.VS_TEST_SNAP_BIN ? undefined : fs.existsSync,
  });
  if (!name) process.exit(1);
  process.stdout.write(name);
  process.exit(0);
}

if (cmd === "snap-launch-info") {
  const exe = args[0] || "";
  const info = resolveSnapLaunch(exe, { env: process.env });
  if (!info) process.exit(1);
  process.stdout.write(`${info.snapBin}\n${info.snapName}`);
  process.exit(0);
}

if (cmd === "safe-tmpdir") {
  const [home = "", rawTmpdir = "", stageDir = "", snapName = "chromium"] = args;
  const curTmp = rawTmpdir || "/tmp";
  const snapCommon = stageDir || snapCommonDir({ home, snapName }) || undefined;
  const safe = snapSafeTmpdir({ tmpdir: curTmp, home, snap: true, snapCommon, snapName });
  const visible = isSnapVisibleTmpdir(curTmp, { home });
  if (safe !== null || !visible) {
    if (stageDir) process.stdout.write(stageDir);
    else if (safe) process.stdout.write(safe);
  }
  process.exit(0);
}

if (cmd === "needs-udd-rewrite") {
  const [home = "", rawDir = ""] = args;
  process.exit(needsSnapUserDataDirRewrite(rawDir, { home, cwd: process.cwd() }) ? 0 : 1);
}

if (cmd === "snap-common") {
  const [home = "", snapName = "chromium"] = args;
  const common = home ? ensureSnapCommonDir({ home, snapName }) : null;
  if (!common) process.exit(1);
  process.stdout.write(common);
  process.exit(0);
}

if (cmd === "sweep-cdp") {
  const [home = "", snapName = "chromium"] = args;
  const common = home ? snapCommonDir({ home, snapName }) : null;
  if (!common) process.exit(0);
  const baseId = captureDirIdentity(common, { home });
  if (!baseId) process.exit(0);
  sweepStaleSnapRunDirs(baseId, { home, prefix: SNAP_CDP_PREFIX, maxAgeMs: -1 });
  process.exit(0);
}

if (cmd === "create-bound") {
  const [baseDir = "", prefix = SNAP_CDP_PREFIX, ownerPidRaw = "", home = "", createSubdirs = "0"] = args;
  const ownerPid = Number.parseInt(ownerPidRaw, 10);
  if (!baseDir || !prefix || !Number.isInteger(ownerPid) || ownerPid <= 0) {
    process.exit(1);
  }
  let baseId = null;
  if (home) {
    baseId = captureDirIdentity(baseDir, { home });
  } else {
    try { fs.mkdirSync(baseDir, { recursive: true }); } catch {}
    baseId = captureDirIdentity(baseDir);
  }
  if (!baseId) process.exit(1);
  const subdirs = createSubdirs === "1" ? ISO_SUBDIRS : [];
  const created = createBoundDir(baseId, prefix, {
    ownerPid,
    ...(home ? { home } : {}),
    subdirs,
  });
  const token = JSON.stringify({
    target: created.identity,
    parent: created.baseIdentity,
    home: home || null,
  });
  // Line 1 is a single-line JSON identity token; everything after the first newline is the exact path.
  process.stdout.write(`${token}\n${created.path}`);
  process.exit(0);
}

if (cmd === "remove-bound") {
  const raw = args[0] || "";
  if (!raw) process.exit(1);
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    process.exit(1);
  }
  const { target, parent, home } = parsed || {};
  const ok = removeBoundDir(target, parent ?? null, home ? { home } : {});
  process.exit(ok ? 0 : 1);
}

process.exit(2);
