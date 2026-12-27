#!/usr/bin/env node
// Snap-safe Chromium runner for worker CLI invocations (idea-3031): stages snap-blocked paths under hidden $HOME dirs
// (e.g. ~/.vibesquad worktrees/scratch or ~/.cache) into ~/snap/chromium/common/vs-pw-XXXXXX, runs the real browser,
// safely publishes requested --screenshot / --print-to-pdf files back on exit 0, and removes the stage dir.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  captureDirIdentity,
  createBoundDir,
  ensureSnapCommonDir,
  findRealBrowser,
  hasExplicitUserDataDirArg,
  isBrowserShim,
  isExecutableFile,
  isOtherSnapCommonTmpdir,
  isSnapBrowser,
  removeBoundDir,
  resolveInstalledSnapName,
  resolveSnapLaunch,
  SNAP_RUN_PREFIX,
  snapSafeTmpdir,
  stageSnapArgs,
  sweepStaleSnapRunDirs,
  validateSnapDirInsideHome,
} from "./browser-env.mjs";

/**
 * Walk every path component of `destDir` under `home` (or filesystem root if outside `home`), refusing symlinks and
 * non-directories. When `create` is true, creates missing directories safely one segment at a time.
 */
function walkVerifyDestDir(destDir, { home, create = false } = {}) {
  const absDest = path.resolve(destDir);
  let anchor = path.parse(absDest).root;
  let rel = path.relative(anchor, absDest);
  if (home) {
    const absHome = path.resolve(home);
    const relFromHome = path.relative(absHome, absDest);
    if (relFromHome !== ".." && !relFromHome.startsWith(".." + path.sep) && !path.isAbsolute(relFromHome)) {
      try {
        anchor = fs.realpathSync(absHome);
        rel = relFromHome;
      } catch (err) {
        return { ok: false, reason: `cannot resolve home directory (${err?.code || err?.message})` };
      }
    }
  }
  const segments = rel ? rel.split(path.sep).filter(Boolean) : [];
  let cur = anchor;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st = null;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err?.code === "ENOENT" && create) {
        try {
          fs.mkdirSync(cur);
        } catch (mkErr) {
          if (mkErr?.code !== "EEXIST") {
            return { ok: false, reason: `cannot create destination parent (${mkErr?.code || mkErr?.message})` };
          }
        }
        try {
          st = fs.lstatSync(cur);
        } catch (stErr) {
          return { ok: false, reason: `cannot stat destination parent (${stErr?.code || stErr?.message})` };
        }
      } else {
        return { ok: false, reason: `destination parent unavailable (${err?.code || err?.message})` };
      }
    }
    if (st.isSymbolicLink()) return { ok: false, reason: "destination parent contains a symlink" };
    if (!st.isDirectory()) return { ok: false, reason: "destination parent is not a directory" };
  }
  try {
    const realDir = fs.realpathSync(cur);
    const st = fs.lstatSync(realDir);
    if (!st.isDirectory()) return { ok: false, reason: "destination parent is not a directory" };
    return { ok: true, realDir, dev: st.dev, ino: st.ino };
  } catch (err) {
    return { ok: false, reason: `cannot resolve destination parent (${err?.code || err?.message})` };
  }
}

/** Bind and verify the destination parent directory BEFORE launching Chromium. */
function bindDestDir(dest, { home } = {}) {
  const destName = path.basename(dest);
  if (!destName || destName === "." || destName === "..") {
    return { ok: false, reason: "invalid destination filename" };
  }
  const destDir = path.dirname(dest);
  const res = walkVerifyDestDir(destDir, { home, create: true });
  if (!res.ok) return res;
  return { ok: true, destDir, destName, realDir: res.realDir, dev: res.dev, ino: res.ino };
}

/** Re-verify that the destination parent still has no symlink components and matches the pre-launch bound (realDir, dev, ino). */
function verifyBoundDestDir(bound, { home } = {}) {
  if (!bound?.ok) return bound?.reason || "destination parent was not bound";
  const cur = walkVerifyDestDir(bound.destDir, { home, create: false });
  if (!cur.ok) return cur.reason;
  let directReal = null;
  try {
    directReal = fs.realpathSync(bound.destDir);
  } catch (err) {
    return `destination parent unavailable (${err?.code || err?.message})`;
  }
  if (directReal !== bound.realDir || cur.realDir !== bound.realDir || cur.dev !== bound.dev || cur.ino !== bound.ino) {
    return "destination parent changed during execution";
  }
  return null;
}

/**
 * Safely publish a staged output file back to `dest`:
 * - Opens `staged` with O_NOFOLLOW | O_NONBLOCK and verifies it is a regular file (never follows symlinks or blocks on FIFOs).
 * - Re-verifies the destination parent against the pre-launch bound `(realDir, dev, ino)` with no symlink components.
 * - Refuses symlink or directory targets.
 * - Writes via an exclusive temp file (`O_CREAT | O_EXCL | O_NOFOLLOW`) in the bound destination dir, re-verifies parent + target, then atomically renames.
 */
function publishStagedOutput(staged, dest, bound, { home } = {}) {
  const noFollow = fs.constants.O_NOFOLLOW ?? 0;
  const nonBlock = fs.constants.O_NONBLOCK ?? 0;
  let srcFd = null;
  let tmpFd = null;
  let tmpPath = null;
  try {
    try {
      srcFd = fs.openSync(staged, fs.constants.O_RDONLY | noFollow | nonBlock);
    } catch (err) {
      if (err?.code === "ENOENT") return { status: "missing" };
      if (err?.code === "ELOOP") return { status: "refused", reason: "staged output is a symlink" };
      return { status: "refused", reason: `cannot open staged output (${err?.code || err?.message})` };
    }
    const srcStat = fs.fstatSync(srcFd);
    if (!srcStat.isFile()) {
      return { status: "refused", reason: "staged output is not a regular file" };
    }

    const preParentErr = verifyBoundDestDir(bound, { home });
    if (preParentErr) return { status: "refused", reason: preParentErr };

    const realDestDir = bound.realDir;
    const destName = bound.destName;
    const anchoredDest = path.join(realDestDir, destName);

    const checkTarget = () => {
      try {
        const st = fs.lstatSync(anchoredDest);
        if (st.isSymbolicLink()) return "destination is a symlink";
        if (st.isDirectory()) return "destination is a directory";
      } catch (err) {
        if (err?.code !== "ENOENT") return `cannot stat destination (${err?.code || err?.message})`;
      }
      return null;
    };
    const preErr = checkTarget();
    if (preErr) return { status: "refused", reason: preErr };

    const token = crypto.randomBytes(6).toString("hex");
    tmpPath = path.join(realDestDir, `.${destName}.vs-tmp-${process.pid}-${token}`);
    tmpFd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | noFollow, 0o644);
    const buf = Buffer.allocUnsafe(65536);
    for (;;) {
      const n = fs.readSync(srcFd, buf, 0, buf.length, null);
      if (n <= 0) break;
      let off = 0;
      while (off < n) off += fs.writeSync(tmpFd, buf, off, n - off);
    }
    fs.closeSync(tmpFd);
    tmpFd = null;

    const postParentErr = verifyBoundDestDir(bound, { home });
    if (postParentErr) return { status: "refused", reason: postParentErr };

    const postErr = checkTarget();
    if (postErr) return { status: "refused", reason: postErr };

    fs.renameSync(tmpPath, anchoredDest);
    tmpPath = null;
    return { status: "ok" };
  } finally {
    if (srcFd !== null) { try { fs.closeSync(srcFd); } catch {} }
    if (tmpFd !== null) { try { fs.closeSync(tmpFd); } catch {} }
    if (tmpPath !== null) { try { fs.unlinkSync(tmpPath); } catch {} }
  }
}

const argv = process.argv.slice(2);
const home = process.env.HOME || os.homedir();
const cwd = process.cwd();
const preferName = process.env.VS_BROWSER_SHIM_CMD || "";
const runEnv = { ...process.env };
delete runEnv.VS_BROWSER_SHIM_CMD;
const carriedReal = runEnv.VS_BROWSER_SHIM_REAL || "";
delete runEnv.VS_BROWSER_SHIM_REAL;
const testSnapBin = runEnv.VS_TEST_SNAP_BIN || "";
delete runEnv.VS_TEST_SNAP_BIN;
const alreadyIsolated = runEnv.VS_BROWSER_ISOLATED === "1";

const override = runEnv.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || "";
const useCarried = Boolean(
  carriedReal &&
  (!override || isBrowserShim(override)) &&
  isExecutableFile(carriedReal) &&
  !isBrowserShim(carriedReal),
);
const real = useCarried ? carriedReal : findRealBrowser({ env: runEnv, preferName });
if (!real) {
  process.stderr.write("vs browser-shim: no real Chromium/Chrome executable found on PATH or standard install dirs\n");
  process.exit(127);
}

const ISO_SUBDIRS = ["home", "config", "cache", "data", "user-data"];

function applyIsolatedEnv(env, isoDir, args = []) {
  env.HOME = path.join(isoDir, "home");
  env.XDG_CONFIG_HOME = path.join(isoDir, "config");
  env.XDG_CACHE_HOME = path.join(isoDir, "cache");
  env.XDG_DATA_HOME = path.join(isoDir, "data");
  env.CHROME_CONFIG_HOME = path.join(isoDir, "config");
  if (hasExplicitUserDataDirArg(args)) {
    delete env.CHROME_USER_DATA_DIR;
  } else {
    env.CHROME_USER_DATA_DIR = path.join(isoDir, "user-data");
  }
  env.VS_BROWSER_ISOLATED = "1";
}

const SNAP_ISOLATION_SHELL = [
  'export HOME="$VS_ISO_DIR/home"',
  'export XDG_DATA_HOME="$VS_ISO_DIR/data"',
  'export XDG_CONFIG_HOME="$VS_ISO_DIR/config"',
  'export XDG_CACHE_HOME="$VS_ISO_DIR/cache"',
  'export CHROME_CONFIG_HOME="$VS_ISO_DIR/config"',
  'if [ "${VS_CLEAR_CHROME_USER_DATA_DIR:-}" = "1" ]; then',
  '  unset CHROME_USER_DATA_DIR',
  'else',
  '  export CHROME_USER_DATA_DIR="$VS_ISO_DIR/user-data"',
  'fi',
  'unset VS_CLEAR_CHROME_USER_DATA_DIR',
  'export VS_BROWSER_ISOLATED=1',
  'mkdir -p -m 700 "$HOME" "$XDG_DATA_HOME" "$XDG_CONFIG_HOME" "$XDG_CACHE_HOME" "$VS_ISO_DIR/user-data"',
  'exec "$SNAP/bin/chromium.launcher" "$@"',
].join("\n");

const snap = process.platform === "linux" && isSnapBrowser(real);
if (!snap) {
  let isoBaseId = null;
  let isoDirId = null;
  if (!alreadyIsolated) {
    const isoBase = runEnv.VS_TEST_TMPDIR || runEnv.TMPDIR || runEnv.TMP || runEnv.TEMP || os.tmpdir();
    fs.mkdirSync(isoBase, { recursive: true });
    isoBaseId = captureDirIdentity(isoBase);
    if (!isoBaseId) {
      process.stderr.write(`vs browser-shim: refusing unisolated browser launch (invalid temp base: ${isoBase})\n`);
      process.exit(1);
    }
    const createdIso = createBoundDir(isoBaseId, "vs-b-", { ownerPid: process.pid, subdirs: ISO_SUBDIRS });
    isoDirId = createdIso.identity;
    applyIsolatedEnv(runEnv, createdIso.path, argv);
  }
  let res;
  try {
    res = spawnSync(real, argv, { stdio: "inherit", env: runEnv });
  } finally {
    if (isoDirId) removeBoundDir(isoDirId, isoBaseId);
  }
  if (res.signal) { process.kill(process.pid, res.signal); }
  process.exit(res.status ?? 1);
}

const snapLaunch = !alreadyIsolated
  ? resolveSnapLaunch(real, { env: testSnapBin ? { VS_TEST_SNAP_BIN: testSnapBin } : {} })
  : null;
if (!alreadyIsolated && !snapLaunch) {
  process.stderr.write(`vs browser-shim: refusing unisolated snap Chromium launch (snap launcher unavailable or snap name unresolved for ${real})\n`);
  process.exit(1);
}
const snapName = snapLaunch?.snapName ?? resolveInstalledSnapName(real, {
  exists: testSnapBin ? undefined : fs.existsSync,
});
const curTmp = runEnv.TMPDIR || runEnv.TMP || runEnv.TEMP || os.tmpdir();
const common = snapName ? ensureSnapCommonDir({ home, snapName }) : null;
const commonId = common ? captureDirIdentity(common, { home }) : null;
const safeTmp = snapSafeTmpdir({
  exe: real,
  tmpdir: curTmp,
  home,
  snap: true,
  ...(snapName ? { snapName } : {}),
  snapCommon: common ?? null,
});
const needsArgStaging = stageSnapArgs(argv, { stageDir: "/vs-probe", home, cwd }).rewritten;

// Choose a snap-visible staging base independently of whether TMPDIR itself needs relocation.
let stageBase = null;
if (safeTmp && safeTmp !== "/tmp") {
  stageBase = safeTmp;
} else if (needsArgStaging || !alreadyIsolated) {
  if (common) {
    stageBase = common;
  } else if (
    curTmp &&
    safeTmp !== "/tmp" &&
    path.relative("/tmp", curTmp).startsWith("..") &&
    !isOtherSnapCommonTmpdir(curTmp, { home, snapName })
  ) {
    stageBase = validateSnapDirInsideHome(curTmp, { home });
  }
}

if (!stageBase && (needsArgStaging || !alreadyIsolated)) {
  const msg = !alreadyIsolated
    ? "vs browser-shim: refusing unisolated snap Chromium launch (no snap-visible staging directory available)\n"
    : "vs browser-shim: refusing snap Chromium launch (argument staging required, but no snap-visible staging directory available)\n";
  process.stderr.write(msg);
  process.exit(1);
}

let stageDir = null;
let stageBaseId = null;
let stageDirId = null;
let runArgs = argv;
let outputs = [];

if (stageBase) {
  stageBaseId = captureDirIdentity(stageBase, { home });
  if (!stageBaseId) {
    throw new Error(`[browser-env] Refusing to sweep or create snap stage dir outside home: ${stageBase}`);
  }
  // Only sweep the verified snapCommonDir; never sweep a caller-selected visible TMPDIR.
  if (
    commonId &&
    stageBaseId.realPath === commonId.realPath &&
    stageBaseId.dev === commonId.dev &&
    stageBaseId.ino === commonId.ino
  ) {
    sweepStaleSnapRunDirs(stageBaseId, { home });
  }
  const createdStage = createBoundDir(stageBaseId, SNAP_RUN_PREFIX, {
    ownerPid: process.pid,
    home,
    subdirs: alreadyIsolated ? [] : ISO_SUBDIRS,
  });
  stageDir = createdStage.path;
  stageDirId = createdStage.identity;
  if (safeTmp && safeTmp !== "/tmp") runEnv.TMPDIR = stageDir;
  if (needsArgStaging) {
    const staged = stageSnapArgs(argv, { stageDir, home, cwd });
    runArgs = staged.args;
    outputs = staged.outputs.map((out) => ({ ...out, bound: bindDestDir(out.dest, { home }) }));
  }
  if (!alreadyIsolated) {
    applyIsolatedEnv(runEnv, stageDir, runArgs);
  }
} else if (safeTmp) {
  runEnv.TMPDIR = safeTmp;
}

const cleanupStageDir = () => {
  if (stageDirId) {
    removeBoundDir(stageDirId, stageBaseId, { home });
  }
};

const preRefused = outputs.filter((out) => !out.bound?.ok);
if (preRefused.length > 0) {
  cleanupStageDir();
  for (const r of preRefused) {
    process.stderr.write(`vs browser-shim: refused to publish ${r.flag} output to ${r.dest}: ${r.bound?.reason || "invalid destination"}\n`);
  }
  process.exit(1);
}

let status = 1;
let signal = null;
const missingOutputs = [];
const refusedOutputs = [];
try {
  if (!alreadyIsolated && !snapLaunch) {
    process.stderr.write(`vs browser-shim: refusing unisolated snap Chromium launch (snap launcher unavailable or snap name unresolved for ${real})\n`);
    status = 1;
  } else {
    const snapExecEnv = snapLaunch
      ? {
        ...runEnv,
        VS_ISO_DIR: stageDir,
        ...(hasExplicitUserDataDirArg(runArgs) ? { VS_CLEAR_CHROME_USER_DATA_DIR: "1" } : {}),
      }
      : runEnv;
    if (snapLaunch && !hasExplicitUserDataDirArg(runArgs)) delete snapExecEnv.VS_CLEAR_CHROME_USER_DATA_DIR;
    const res = snapLaunch
      ? spawnSync(snapLaunch.snapBin, ["run", "--shell", snapLaunch.snapName, "-c", SNAP_ISOLATION_SHELL, "--", ...runArgs], {
        stdio: "inherit",
        env: snapExecEnv,
      })
      : spawnSync(real, runArgs, { stdio: "inherit", env: runEnv });
    status = res.status ?? 1;
    signal = res.signal ?? null;
    if (!signal && status === 0) {
      for (const out of outputs) {
        const pub = publishStagedOutput(out.staged, out.dest, out.bound, { home });
        if (pub.status === "missing") missingOutputs.push(out);
        else if (pub.status === "refused") refusedOutputs.push({ ...out, reason: pub.reason });
      }
    }
  }
} finally {
  cleanupStageDir();
}

if (signal) process.kill(process.pid, signal);
if (status === 0 && (missingOutputs.length > 0 || refusedOutputs.length > 0)) {
  for (const m of missingOutputs) {
    process.stderr.write(`vs browser-shim: ${m.flag} did not produce output file for ${m.dest}\n`);
  }
  for (const r of refusedOutputs) {
    process.stderr.write(`vs browser-shim: refused to publish ${r.flag} output to ${r.dest}: ${r.reason}\n`);
  }
  process.exit(1);
}
process.exit(status);
