import { HERMETIC_ENV } from "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  applyBrowserShim,
  BROWSER_SHIM_DIR,
  BROWSER_SHIM_MARKER,
  captureDirIdentity,
  createSnapStageDir,
  findBrowser,
  findRealBrowser,
  isBrowserShim,
  isExecutableFile,
  isSnapBrowser,
  isSnapHiddenPath,
  isStageDirOwnerAlive,
  readStageDirOwnerPid,
  resolveSnapNameFromBinary,
  SNAP_CDP_PREFIX,
  SNAP_COMMON_MAX_LEN,
  SNAP_OWNER_PID_FILE,
  SNAP_RUN_MAX_AGE_MS,
  SNAP_RUN_PREFIX,
  stageSnapArgs,
  sweepStaleSnapRunDirs,
  workerBrowserEnv,
} from "../runner/browser-env.mjs";
import { applyGitShim, GIT_SHIM_DIR } from "../runner/git-guard.mjs";
import { agentEnv } from "../runner/runner.mjs";
import { acquireBrowserSlot } from "../scripts/ui-overlap/browser-slots.mjs";
import {
  closeBrowser,
  resolvePlaywright,
  withDefaultBrowserExecutable,
} from "../scripts/ui-overlap/env.mjs";

const INITIAL_HOME = os.homedir();
const INITIAL_TMPDIR = os.tmpdir();
const tmpDirs = [];
test.after(() => {
  for (const d of tmpDirs) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); } catch {}
  }
});
function mkTmp(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

function mkShortSnapHome(prefix) {
  const preferred = process.env.VS_TEST_TMPDIR || os.tmpdir();
  const fits = (dir) =>
    Buffer.byteLength(path.join(dir, `${prefix}XXXXXX`, "snap", "chromium", "common"), "utf8") <= SNAP_COMMON_MAX_LEN;
  let base = preferred;
  if (!fits(base)) {
    const fallback = os.tmpdir();
    base = fits(fallback) ? fallback : "/tmp";
  }
  const d = fs.mkdtempSync(path.join(base, prefix));
  tmpDirs.push(d);
  return d;
}

/**
 * Create a simulated `snap` launcher binary and `$SNAP/bin/chromium.launcher` script so unit tests
 * exercise the real `snap run --shell <name> -c '...' -- ...` confinement path without touching the
 * real system snap. Uses `exec` throughout so PID ownership checks match production behavior.
 */
function mkFakeSnapBin(dir, launcherBody, { recordArgsFile = null } = {}) {
  const fakeSnapRoot = path.join(dir, "fake-snap-root");
  const launcherDir = path.join(fakeSnapRoot, "bin");
  fs.mkdirSync(launcherDir, { recursive: true });
  const launcher = path.join(launcherDir, "chromium.launcher");
  fs.writeFileSync(launcher, launcherBody, { mode: 0o755 });
  const fakeSnap = path.join(dir, "fake-snap");
  const recordLine = recordArgsFile
    ? `printf '%s\\n' "$1" "$2" "$3" > ${JSON.stringify(recordArgsFile)}\n`
    : "";
  fs.writeFileSync(fakeSnap, `#!/bin/sh
${recordLine}[ "$1" = "run" ] && [ "$2" = "--shell" ] || { echo "unexpected snap args: $*" >&2; exit 99; }
snap_name=$3
shift 3
[ "$1" = "-c" ] || { echo "expected -c, got $1" >&2; exit 99; }
script=$2
shift 2
[ "$1" = "--" ] && shift
export SNAP=${JSON.stringify(fakeSnapRoot)}
export FAKE_SNAP_NAME="$snap_name"
exec /bin/sh -c "$script" -- "$@"
`, { mode: 0o755 });
  return { fakeSnap, fakeSnapRoot, launcher };
}

test("isSnapHiddenPath: detects hidden dirs under $HOME on Linux only", () => {
  const home = "/home/u";
  assert.equal(isSnapHiddenPath("/home/u/.vibesquad/worktrees/a/shot.png", { home, platform: "linux" }), true);
  assert.equal(isSnapHiddenPath("/home/u/.cache/vibesquad-tmp", { home, platform: "linux" }), true);
  assert.equal(isSnapHiddenPath("/home/u/..foo/bar.png", { home, platform: "linux" }), true);
  assert.equal(isSnapHiddenPath("shot.png", { home, cwd: "/home/u/.vibesquad/scratch/u1", platform: "linux" }), true);
  assert.equal(isSnapHiddenPath("/home/u/visible/shot.png", { home, platform: "linux" }), false);
  assert.equal(isSnapHiddenPath("/home/u2/.vibesquad/shot.png", { home, platform: "linux" }), false);
  assert.equal(isSnapHiddenPath("/tmp/shot.png", { home, platform: "linux" }), false);
  assert.equal(isSnapHiddenPath("/home/u/.vibesquad/shot.png", { home, platform: "win32" }), false);
  assert.equal(isSnapHiddenPath("/home/u/.vibesquad/shot.png", { home, platform: "darwin" }), false);
});

test("stageSnapArgs: rewrites hidden $HOME screenshot, pdf, and user-data-dir flags", () => {
  const home = "/home/u";
  const cwd = "/home/u/.vibesquad/worktrees/VibeSquad/unit";
  const stageDir = "/home/u/snap/chromium/common/vs-pw-abc123";
  const res = stageSnapArgs(
    [
      "--headless",
      "--screenshot=shots/out.png",
      "--print-to-pdf",
      "--user-data-dir=/home/u/.cache/prof",
      "--user-data-dir", "/home/u/.vibesquad/prof2",
      "--",
      "--screenshot=/home/u/.vibesquad/literal-after-dash.png",
    ],
    { stageDir, home, cwd, platform: "linux" },
  );
  assert.equal(res.rewritten, true);
  assert.deepEqual(res.args, [
    "--headless",
    `--screenshot=${path.join(stageDir, "shot-0.png")}`,
    `--print-to-pdf=${path.join(stageDir, "print-1.pdf")}`,
    `--user-data-dir=${path.join(stageDir, "profile")}`,
    "--user-data-dir", path.join(stageDir, "profile"),
    "--",
    "--screenshot=/home/u/.vibesquad/literal-after-dash.png",
  ]);
  assert.deepEqual(res.outputs, [
    { staged: path.join(stageDir, "shot-0.png"), dest: path.join(cwd, "shots", "out.png"), flag: "--screenshot" },
    { staged: path.join(stageDir, "print-1.pdf"), dest: path.join(cwd, "output.pdf"), flag: "--print-to-pdf" },
  ]);

  // Visible paths and non-Linux stay untouched.
  const visible = stageSnapArgs(
    ["--headless", "--screenshot=/home/u/shots/ok.png", "--user-data-dir=/home/u/prof"],
    { stageDir, home, cwd: "/home/u/shots", platform: "linux" },
  );
  assert.equal(visible.rewritten, false);
  assert.deepEqual(visible.outputs, []);
  const win = stageSnapArgs(["--screenshot=/home/u/.vibesquad/a.png"], { stageDir, home, cwd, platform: "win32" });
  assert.equal(win.rewritten, false);
});

test("findRealBrowser skips vibesquad-browser-shim and finds the underlying browser", () => {
  const dir = mkTmp("vs-benv-");
  const shim = path.join(dir, "shim-chromium");
  const real = path.join(dir, "real-bin", "chromium-browser");
  fs.mkdirSync(path.dirname(real), { recursive: true });
  fs.writeFileSync(shim, `#!/bin/sh\n${BROWSER_SHIM_MARKER}\n`, { mode: 0o755 });
  fs.writeFileSync(real, "#!/bin/sh\nexec /snap/bin/chromium \"$@\"\n", { mode: 0o755 });

  assert.equal(isBrowserShim(shim), true);
  assert.equal(isBrowserShim(real), false);
  const found = findRealBrowser({
    platform: "linux",
    env: { PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: shim, PATH: path.dirname(real) },
  });
  assert.equal(found, real);
});

test("M4: browser probing never blocks on a FIFO and skips non-executable files and directories", { skip: process.platform !== "linux" }, () => {
  const dir = mkTmp("vs-m4-");
  const badBin = path.join(dir, "bad-bin");
  const goodBin = path.join(dir, "good-bin");
  fs.mkdirSync(badBin, { recursive: true });
  fs.mkdirSync(goodBin, { recursive: true });

  const fifoPath = path.join(badBin, "chromium");
  const mk = spawnSync("mkfifo", [fifoPath], { encoding: "utf8" });
  assert.equal(mk.status, 0, mk.stderr);
  fs.chmodSync(fifoPath, 0o755);

  const nonExec = path.join(badBin, "chromium-browser");
  fs.writeFileSync(nonExec, "#!/bin/sh\necho nope\n", { mode: 0o644 });

  const dirCand = path.join(badBin, "google-chrome");
  fs.mkdirSync(dirCand);

  const realChrome = path.join(goodBin, "google-chrome");
  fs.writeFileSync(realChrome, "\x7fELF", { mode: 0o755 });

  assert.equal(isExecutableFile(fifoPath, "linux"), false);
  assert.equal(isExecutableFile(nonExec, "linux"), false);
  assert.equal(isExecutableFile(dirCand, "linux"), false);
  assert.equal(isExecutableFile(realChrome, "linux"), true);

  // Direct header probes on the FIFO must return false immediately without blocking.
  assert.equal(isBrowserShim(fifoPath), false);
  assert.equal(isSnapBrowser(fifoPath), false);

  const env = { PATH: `${badBin}:${goodBin}` };
  assert.equal(findBrowser({ platform: "linux", env }), realChrome);
  assert.equal(findRealBrowser({ platform: "linux", env }), realChrome);
  const wbe = workerBrowserEnv({ HOME: dir, PATH: env.PATH }, { home: dir, platform: "linux", shimDir: BROWSER_SHIM_DIR });
  assert.equal(wbe.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, path.join(BROWSER_SHIM_DIR, "chromium-browser"));
  const wbeNoShim = workerBrowserEnv({ HOME: dir, PATH: env.PATH }, { home: dir, platform: "linux", shimDir: null });
  assert.equal(wbeNoShim.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, realChrome);
});

test("workerBrowserEnv sets durable PLAYWRIGHT_DIR and routes both snap and non-snap browsers through shim without overwriting caller values", () => {
  const home = mkTmp("vs-wbe-");
  const durable = path.join(home, ".vibesquad", "tools", "playwright", "node_modules");
  fs.mkdirSync(path.join(durable, "playwright-core"), { recursive: true });
  fs.writeFileSync(path.join(durable, "playwright-core", "package.json"), "{}");
  const shimDir = path.join(home, "browser-shim");
  fs.mkdirSync(shimDir, { recursive: true });
  const shimExe = path.join(shimDir, "chromium-browser");
  fs.writeFileSync(shimExe, `#!/bin/sh\n${BROWSER_SHIM_MARKER}\n`, { mode: 0o755 });
  const realBin = path.join(home, "bin");
  fs.mkdirSync(realBin, { recursive: true });
  const snapExe = path.join(realBin, "chromium-browser");
  fs.writeFileSync(snapExe, "#!/bin/sh\nexec /snap/bin/chromium \"$@\"\n", { mode: 0o755 });

  const env = workerBrowserEnv({ HOME: home, PATH: realBin }, { home, platform: "linux", shimDir });
  assert.equal(env.PLAYWRIGHT_DIR, durable);
  assert.equal(env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, shimExe);

  // M3 (Solid570): Non-snap browser also routes through the worker shim when available so direct Playwright launches stay isolated.
  const elfBin = path.join(home, "elf-bin");
  fs.mkdirSync(elfBin, { recursive: true });
  const chrome = path.join(elfBin, "google-chrome");
  fs.writeFileSync(chrome, "\x7fELF", { mode: 0o755 });
  const nonSnap = workerBrowserEnv({ HOME: home, PATH: elfBin }, { home, platform: "linux", shimDir });
  assert.equal(nonSnap.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, shimExe);

  // When shim is disabled (shimDir: null) or missing, non-snap falls back to the raw executable.
  const noShim = workerBrowserEnv({ HOME: home, PATH: elfBin }, { home, platform: "linux", shimDir: null });
  assert.equal(noShim.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, chrome);
  const missingShim = workerBrowserEnv({ HOME: home, PATH: elfBin }, { home, platform: "linux", shimDir: path.join(home, "no-such-shim") });
  assert.equal(missingShim.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, chrome);

  // Caller overrides are never overwritten.
  const custom = workerBrowserEnv(
    { HOME: home, PATH: realBin, PLAYWRIGHT_DIR: "/custom/pw", PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: "/custom/chrome" },
    { home, platform: "linux", shimDir },
  );
  assert.deepEqual(custom, {});
});

test("M1 & M2: browser shim CLI mode safely publishes outputs on exit 0, refuses symlinks/failures, and stages even when TMPDIR is visible", { skip: process.platform !== "linux" }, () => {
  // Keep fake home short so <home>/snap/chromium/common stays within SNAP_COMMON_MAX_LEN (49 bytes).
  const fakeHome = fs.mkdtempSync("/tmp/vsh-");
  tmpDirs.push(fakeHome);
  const common = path.join(fakeHome, "snap", "chromium", "common");
  const realBin = path.join(fakeHome, "bin");
  const workDir = path.join(fakeHome, ".vibesquad", "worktrees", "u1");
  const visibleTmp = path.join(fakeHome, "visible-tmp");
  fs.mkdirSync(common, { recursive: true });
  fs.mkdirSync(realBin, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(visibleTmp, { recursive: true });

  // Fake snap browser: wrapper triggers snap detection; simulated snap launcher runs the body under `snap run --shell`.
  const fakeSnap = path.join(realBin, "chromium-browser");
  const fakeLauncherBody = `#!/bin/sh
shot=
udd=
for a in "$@"; do
  case "$a" in
    --screenshot=*) shot=\${a#--screenshot=} ;;
    --user-data-dir=*) udd=\${a#--user-data-dir=} ;;
  esac
done
case "$TMPDIR:$shot:$udd" in
  *"/.vibesquad/"*|*"/.cache/"*) echo "APPARMOR_BLOCKED:$TMPDIR:$shot:$udd" >&2; exit 13 ;;
esac
if [ -n "$PRINT_TMPDIR" ]; then
  printf 'SEEN_TMPDIR=%s\\n' "$TMPDIR"
fi
if [ -n "$SWAP_DIR" ] && [ -n "$SWAP_TARGET" ]; then
  mv "$SWAP_DIR" "\${SWAP_DIR}.moved"
  if [ "$SWAP_MODE" = "dir" ]; then
    mkdir -p "$SWAP_DIR"
  else
    ln -s "$SWAP_TARGET" "$SWAP_DIR"
  fi
fi
if [ -n "$SYMLINK_STAGED_TO" ] && [ -n "$shot" ]; then
  ln -s "$SYMLINK_STAGED_TO" "$shot"
elif [ -n "$shot" ] && [ -z "$FAIL_EMPTY_SHOT" ]; then
  printf 'PNGDATA' > "$shot"
fi
exit "\${FAKE_EXIT:-0}"
`;
  fs.writeFileSync(fakeSnap, "#!/bin/sh\necho DIRECT_EXEC_BYPASS >&2\nexit 98\nexec /snap/bin/chromium \"$@\"\n", { mode: 0o755 });
  const { fakeSnap: fakeSnapLauncher } = mkFakeSnapBin(fakeHome, fakeLauncherBody);

  const shimExe = path.join(BROWSER_SHIM_DIR, "chromium-browser");
  const destShot = path.join(workDir, "shots", "ui.png");
  const baseEnv = {
    ...process.env,
    HOME: fakeHome,
    TMPDIR: path.join(fakeHome, ".cache", "vibesquad-tmp"),
    PATH: `${BROWSER_SHIM_DIR}:${realBin}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
    VS_TEST_SNAP_BIN: fakeSnapLauncher,
  };
  delete baseEnv.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;

  const ok = spawnSync(shimExe, [
    "--headless",
    `--screenshot=${destShot}`,
    `--user-data-dir=${path.join(fakeHome, ".cache", "prof")}`,
    "about:blank",
  ], { cwd: workDir, env: baseEnv, encoding: "utf8" });
  assert.equal(ok.status, 0, `stderr=${ok.stderr}`);
  assert.equal(fs.readFileSync(destShot, "utf8"), "PNGDATA");
  assert.deepEqual(fs.readdirSync(common), [], "stage dir cleaned up after exit");
  assert.deepEqual(fs.readdirSync(path.dirname(destShot)), ["ui.png"], "no leftover temp files in destination dir");

  // Silent exit-0 without producing the staged screenshot must fail loudly (exit 1).
  const missingDest = path.join(workDir, "shots", "missing.png");
  const fail = spawnSync(shimExe, [
    "--headless",
    `--screenshot=${missingDest}`,
    "about:blank",
  ], { cwd: workDir, env: { ...baseEnv, FAIL_EMPTY_SHOT: "1" }, encoding: "utf8" });
  assert.equal(fail.status, 1);
  assert.match(fail.stderr, /did not produce output file/);
  assert.equal(fs.existsSync(missingDest), false);

  // M1: Non-zero exit must NOT publish/overwrite the destination even if Chromium wrote to the staged path.
  const failDest = path.join(workDir, "shots", "on-fail.png");
  fs.writeFileSync(failDest, "ORIGINAL");
  const nonZero = spawnSync(shimExe, [
    "--headless",
    `--screenshot=${failDest}`,
    "about:blank",
  ], { cwd: workDir, env: { ...baseEnv, FAKE_EXIT: "2" }, encoding: "utf8" });
  assert.equal(nonZero.status, 2);
  assert.equal(fs.readFileSync(failDest, "utf8"), "ORIGINAL", "failed exit must not overwrite destination");

  // M1: Staged source that is a symlink must be refused (O_NOFOLLOW).
  const secretFile = path.join(fakeHome, "secret.txt");
  fs.writeFileSync(secretFile, "TOP_SECRET");
  const symSrcDest = path.join(workDir, "shots", "from-sym.png");
  const symSrc = spawnSync(shimExe, [
    "--headless",
    `--screenshot=${symSrcDest}`,
    "about:blank",
  ], { cwd: workDir, env: { ...baseEnv, SYMLINK_STAGED_TO: secretFile }, encoding: "utf8" });
  assert.equal(symSrc.status, 1);
  assert.match(symSrc.stderr, /refused to publish.*symlink/);
  assert.equal(fs.existsSync(symSrcDest), false);

  // M1: Destination that is a symlink must be refused and its target outside the output dir must stay untouched.
  const outsideFile = path.join(fakeHome, "outside.txt");
  fs.writeFileSync(outsideFile, "KEEP_ME");
  const symDstPath = path.join(workDir, "shots", "dst-link.png");
  fs.symlinkSync(outsideFile, symDstPath);
  const symDst = spawnSync(shimExe, [
    "--headless",
    `--screenshot=${symDstPath}`,
    "about:blank",
  ], { cwd: workDir, env: baseEnv, encoding: "utf8" });
  assert.equal(symDst.status, 1);
  assert.match(symDst.stderr, /refused to publish.*destination is a symlink/);
  assert.equal(fs.readFileSync(outsideFile, "utf8"), "KEEP_ME");

  // M2: When TMPDIR is already snap-visible, hidden --screenshot paths must STILL be staged and published back,
  // while leaving the caller's snap-visible TMPDIR intact.
  const visDest = path.join(workDir, "shots", "visible-tmp.png");
  const m2 = spawnSync(shimExe, [
    "--headless",
    `--screenshot=${visDest}`,
    "about:blank",
  ], {
    cwd: workDir,
    env: { ...baseEnv, TMPDIR: visibleTmp, PRINT_TMPDIR: "1" },
    encoding: "utf8",
  });
  assert.equal(m2.status, 0, `stderr=${m2.stderr}`);
  assert.equal(fs.readFileSync(visDest, "utf8"), "PNGDATA");
  assert.match(m2.stdout, new RegExp(`SEEN_TMPDIR=${visibleTmp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.deepEqual(fs.readdirSync(common), [], "M2 stage dir cleaned up after exit");

  // r2 M1: Pre-launch symlink in destination parent directory must be refused without touching outside dir.
  const outsidePre = path.join(fakeHome, "outside-pre");
  fs.mkdirSync(outsidePre, { recursive: true });
  const symParent = path.join(workDir, "sym-parent");
  fs.symlinkSync(outsidePre, symParent);
  const preSymRes = spawnSync(shimExe, [
    "--headless",
    `--screenshot=${path.join(symParent, "nested", "shot.png")}`,
    "about:blank",
  ], { cwd: workDir, env: baseEnv, encoding: "utf8" });
  assert.equal(preSymRes.status, 1);
  assert.match(preSymRes.stderr, /refused to publish.*destination parent contains a symlink/);
  assert.deepEqual(fs.readdirSync(outsidePre), [], "pre-launch symlink parent must never be written to");

  // r2 M1: Mid-run swap of destination parent directory to a symlink during Chromium execution must be refused.
  const outsideSwap = path.join(fakeHome, "outside-swap");
  fs.mkdirSync(outsideSwap, { recursive: true });
  const swapDir = path.join(workDir, "swap-shots");
  fs.mkdirSync(swapDir, { recursive: true });
  const swapSymRes = spawnSync(shimExe, [
    "--headless",
    `--screenshot=${path.join(swapDir, "swapped.png")}`,
    "about:blank",
  ], {
    cwd: workDir,
    env: { ...baseEnv, SWAP_DIR: swapDir, SWAP_TARGET: outsideSwap },
    encoding: "utf8",
  });
  assert.equal(swapSymRes.status, 1);
  assert.match(swapSymRes.stderr, /refused to publish.*destination parent contains a symlink/);
  assert.deepEqual(fs.readdirSync(outsideSwap), [], "mid-run symlink parent swap must never redirect publication");

  // r2 M1: Mid-run replacement of destination parent directory with a different directory (changed dev/ino) must be refused.
  const replaceDir = path.join(workDir, "replace-shots");
  fs.mkdirSync(replaceDir, { recursive: true });
  const replaceRes = spawnSync(shimExe, [
    "--headless",
    `--screenshot=${path.join(replaceDir, "replaced.png")}`,
    "about:blank",
  ], {
    cwd: workDir,
    env: { ...baseEnv, SWAP_DIR: replaceDir, SWAP_TARGET: "unused", SWAP_MODE: "dir" },
    encoding: "utf8",
  });
  assert.equal(replaceRes.status, 1);
  assert.match(replaceRes.stderr, /refused to publish.*destination parent changed during execution/);
  assert.deepEqual(fs.readdirSync(replaceDir), [], "replaced parent directory must not receive published output");
});

test("r2 M2: stage cleanup never blocks on a FIFO or symlink .vs-owner-pid marker", { skip: process.platform !== "linux" }, () => {
  const base = mkTmp("vs-r2m2-");
  const fifoStage = path.join(base, `${SNAP_RUN_PREFIX}fifo01`);
  fs.mkdirSync(fifoStage);
  const fifoPid = path.join(fifoStage, SNAP_OWNER_PID_FILE);
  const mk = spawnSync("mkfifo", [fifoPid], { encoding: "utf8" });
  assert.equal(mk.status, 0, mk.stderr);

  const symTarget = path.join(base, "live-pid.txt");
  fs.writeFileSync(symTarget, `${process.pid}\n`);
  const symStage = path.join(base, `${SNAP_RUN_PREFIX}sym01`);
  fs.mkdirSync(symStage);
  fs.symlinkSync(symTarget, path.join(symStage, SNAP_OWNER_PID_FILE));

  // Direct owner-alive checks must return false immediately without blocking or following symlinks.
  assert.equal(isStageDirOwnerAlive(fifoStage), false);
  assert.equal(isStageDirOwnerAlive(symStage), false);

  // Unexpired stage dirs are skipped without opening their markers; expired ones with FIFO/symlink markers are ALSO skipped (H2).
  createSnapStageDir(base, { now: Date.now() });
  assert.equal(fs.existsSync(fifoStage), true, "unexpired stage dir kept");
  assert.equal(fs.existsSync(symStage), true, "unexpired stage dir kept");

  createSnapStageDir(base, { now: Date.now() + 10 * 3_600_000 });
  assert.equal(fs.existsSync(fifoStage), true, "expired FIFO-marker stage dir skipped without hanging or deleting");
  assert.equal(fs.existsSync(symStage), true, "expired symlink-marker stage dir skipped without following symlink or deleting");
  assert.equal(fs.readFileSync(symTarget, "utf8"), `${process.pid}\n`);
});

test("M5: browser shim CDP pipe mode uses separate vs-c- prefix + live owner PID so CLI sweeper never removes an active profile", { skip: process.platform !== "linux" }, () => {
  const fakeHome = fs.mkdtempSync("/tmp/vsp-");
  tmpDirs.push(fakeHome);
  const common = path.join(fakeHome, "snap", "chromium", "common");
  const realBin = path.join(fakeHome, "bin");
  fs.mkdirSync(common, { recursive: true });
  fs.mkdirSync(realBin, { recursive: true });

  const fakeSnap = path.join(realBin, "chromium-browser");
  fs.writeFileSync(fakeSnap, "#!/bin/sh\necho DIRECT_EXEC_BYPASS >&2\nexit 98\nexec /snap/bin/chromium \"$@\"\n", { mode: 0o755 });
  const { fakeSnap: fakeSnapLauncher } = mkFakeSnapBin(fakeHome, `#!/bin/sh
printf 'TMPDIR=%s\\n' "$TMPDIR"
printf 'PID=%s\\n' "$$"
if [ -f "$TMPDIR/.vs-owner-pid" ]; then
  printf 'OWNER_PID=%s\\n' "$(cat "$TMPDIR/.vs-owner-pid")"
fi
for a in "$@"; do
  printf 'ARG=%s\\n' "$a"
done
`);

  // Pre-seed a dead CDP dir and a live CDP dir (owned by this test process).
  const deadCdp = path.join(common, `${SNAP_CDP_PREFIX}dead01`);
  fs.mkdirSync(deadCdp);
  fs.writeFileSync(path.join(deadCdp, SNAP_OWNER_PID_FILE), "99999999\n");

  const liveCdp = path.join(common, `${SNAP_CDP_PREFIX}live01`);
  fs.mkdirSync(liveCdp);
  fs.writeFileSync(path.join(liveCdp, SNAP_OWNER_PID_FILE), `${process.pid}\n`);

  const shimExe = path.join(BROWSER_SHIM_DIR, "chromium-browser");
  const env = {
    ...process.env,
    HOME: fakeHome,
    TMPDIR: path.join(fakeHome, ".cache", "vibesquad-tmp"),
    PATH: `${BROWSER_SHIM_DIR}:${realBin}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
    VS_TEST_SNAP_BIN: fakeSnapLauncher,
  };
  delete env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;

  const res = spawnSync(shimExe, [
    "--remote-debugging-pipe",
    `--user-data-dir=${path.join(fakeHome, ".cache", "vibesquad-tmp", "pw-prof")}`,
    "--window-name=hello world",
  ], { env, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const lines = res.stdout.trim().split("\n");
  const tmpLine = lines.find((l) => l.startsWith("TMPDIR="));
  const pidLine = lines.find((l) => l.startsWith("PID="));
  const ownerLine = lines.find((l) => l.startsWith("OWNER_PID="));
  const uddLine = lines.find((l) => l.startsWith("ARG=--user-data-dir="));
  assert.ok(tmpLine.startsWith(`TMPDIR=${common}/${SNAP_CDP_PREFIX}`), tmpLine);
  assert.ok(uddLine.startsWith(`ARG=--user-data-dir=${common}/${SNAP_CDP_PREFIX}`), uddLine);
  assert.equal(ownerLine.slice("OWNER_PID=".length), pidLine.slice("PID=".length), "exec preserves owner PID");
  assert.ok(lines.includes("ARG=--window-name=hello world"), "argument with spaces preserved");
  assert.equal(fs.existsSync(deadCdp), false, "dead CDP dir swept on next CDP launch");
  assert.equal(fs.existsSync(liveCdp), true, "live CDP dir preserved on next CDP launch");

  // CLI sweeper (createSnapStageDir) with far-future `now` must NEVER delete live CDP or live CLI dirs,
  // but MUST sweep an expired dead-PID CLI dir.
  const liveCli = path.join(common, `${SNAP_RUN_PREFIX}live01`);
  fs.mkdirSync(liveCli);
  fs.writeFileSync(path.join(liveCli, SNAP_OWNER_PID_FILE), `${process.pid}\n`);

  const deadCli = path.join(common, `${SNAP_RUN_PREFIX}dead01`);
  fs.mkdirSync(deadCli);
  fs.writeFileSync(path.join(deadCli, SNAP_OWNER_PID_FILE), "99999999\n");

  const freshCli = createSnapStageDir(common, { now: Date.now() + 10 * 3_600_000 });
  assert.equal(fs.existsSync(liveCdp), true, "CLI sweeper never touches vs-c-* CDP profile");
  assert.equal(fs.existsSync(liveCli), true, "CLI sweeper skips vs-pw-* dir with live owner PID");
  assert.equal(fs.existsSync(deadCli), false, "CLI sweeper removes expired dead-PID vs-pw-* dir");
  assert.equal(fs.readFileSync(path.join(freshCli, SNAP_OWNER_PID_FILE), "utf8").trim(), String(process.pid));
});

test("L1: browser shim only shadows on Linux workers and prefers invoked command name over alternate alias", { skip: process.platform !== "linux" }, () => {
  // Never in GIT_SHIM_DIR; macOS workers never get BROWSER_SHIM_DIR on PATH.
  assert.equal(fs.existsSync(path.join(GIT_SHIM_DIR, "chromium")), false);
  assert.equal(fs.existsSync(path.join(GIT_SHIM_DIR, "chromium-browser")), false);

  const macWorker = applyBrowserShim({ PATH: `${BROWSER_SHIM_DIR}:/usr/bin` }, { worker: true, platform: "darwin" });
  assert.equal(macWorker.PATH, "/usr/bin", "macOS worker must not shadow Chromium");
  const macGit = applyGitShim({ PATH: "/usr/bin" }, { worker: true, platform: "darwin" });
  assert.equal(macGit.PATH, `${GIT_SHIM_DIR}:/usr/bin`);

  const linuxWorker = applyBrowserShim({ PATH: "/usr/bin" }, { worker: true, platform: "linux" });
  assert.equal(linuxWorker.PATH, `${BROWSER_SHIM_DIR}:/usr/bin`);
  const linuxLead = applyBrowserShim({ PATH: `${BROWSER_SHIM_DIR}:/usr/bin` }, { worker: false, platform: "linux" });
  assert.equal(linuxLead.PATH, "/usr/bin", "leads strip inherited browser-shim");

  // Both `chromium` and `chromium-browser` installed: each shim alias must launch its matching real binary
  // WITH agentEnv intact (including agentEnv's PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH override).
  const fakeHome = mkTmp("vs-l1-");
  const binDir = path.join(fakeHome, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "chromium"), "#!/bin/sh\necho REAL=chromium\n", { mode: 0o755 });
  fs.writeFileSync(path.join(binDir, "chromium-browser"), "#!/bin/sh\necho REAL=chromium-browser\n", { mode: 0o755 });
  const customChrome = path.join(binDir, "custom-chrome");
  fs.writeFileSync(customChrome, "#!/bin/sh\necho REAL=custom-chrome\n", { mode: 0o755 });

  const baseForAgent = {
    ...process.env,
    HOME: fakeHome,
    PATH: `${binDir}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
  };
  delete baseForAgent.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  const workerEnv = agentEnv("rn-l1", { role: "worker" }, baseForAgent);
  assert.equal(workerEnv.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, path.join(BROWSER_SHIM_DIR, "chromium-browser"));
  assert.equal(workerEnv.VS_BROWSER_SHIM_REAL, path.join(binDir, "chromium"));

  // With VS_BROWSER_SHIM_REAL intact, the shim honors the exact binary workerBrowserEnv selected (M3 Solid573).
  const cliWorker = spawnSync(workerEnv.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, ["--version"], { env: workerEnv, encoding: "utf8" });
  assert.equal(cliWorker.status, 0, cliWorker.stderr);
  assert.equal(cliWorker.stdout.trim(), "REAL=chromium");

  const cdpWorker = spawnSync(workerEnv.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, ["--remote-debugging-pipe"], { env: workerEnv, encoding: "utf8" });
  assert.equal(cdpWorker.status, 0, cdpWorker.stderr);
  assert.equal(cdpWorker.stdout.trim(), "REAL=chromium");

  // Without VS_BROWSER_SHIM_REAL, each shim alias prefers its matching real binary (CLI and CDP pipe modes).
  const aliasEnv = { ...workerEnv };
  delete aliasEnv.VS_BROWSER_SHIM_REAL;

  const cliC = spawnSync(path.join(BROWSER_SHIM_DIR, "chromium"), ["--version"], { env: aliasEnv, encoding: "utf8" });
  assert.equal(cliC.status, 0, cliC.stderr);
  assert.equal(cliC.stdout.trim(), "REAL=chromium");

  const cliCb = spawnSync(path.join(BROWSER_SHIM_DIR, "chromium-browser"), ["--version"], { env: aliasEnv, encoding: "utf8" });
  assert.equal(cliCb.status, 0, cliCb.stderr);
  assert.equal(cliCb.stdout.trim(), "REAL=chromium-browser");

  const cdpC = spawnSync(path.join(BROWSER_SHIM_DIR, "chromium"), ["--remote-debugging-pipe"], { env: aliasEnv, encoding: "utf8" });
  assert.equal(cdpC.status, 0, cdpC.stderr);
  assert.equal(cdpC.stdout.trim(), "REAL=chromium");

  const cdpCb = spawnSync(path.join(BROWSER_SHIM_DIR, "chromium-browser"), ["--remote-debugging-pipe"], { env: aliasEnv, encoding: "utf8" });
  assert.equal(cdpCb.status, 0, cdpCb.stderr);
  assert.equal(cdpCb.stdout.trim(), "REAL=chromium-browser");

  // Explicit user-pinned custom browser outside the chromium/chromium-browser alias pair is still honored
  // even when VS_BROWSER_SHIM_REAL from workerEnv is still present (both CLI and CDP modes — M2 Solid577).
  const pinnedEnv = { ...workerEnv, PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: customChrome };
  const cliPinned = spawnSync(path.join(BROWSER_SHIM_DIR, "chromium-browser"), ["--version"], { env: pinnedEnv, encoding: "utf8" });
  assert.equal(cliPinned.status, 0, cliPinned.stderr);
  assert.equal(cliPinned.stdout.trim(), "REAL=custom-chrome");
  const cdpPinned = spawnSync(path.join(BROWSER_SHIM_DIR, "chromium-browser"), ["--remote-debugging-pipe"], { env: pinnedEnv, encoding: "utf8" });
  assert.equal(cdpPinned.status, 0, cdpPinned.stderr);
  assert.equal(cdpPinned.stdout.trim(), "REAL=custom-chrome");

  const pinnedNoCarried = { ...pinnedEnv };
  delete pinnedNoCarried.VS_BROWSER_SHIM_REAL;
  const cdpPinnedNoCarried = spawnSync(path.join(BROWSER_SHIM_DIR, "chromium-browser"), ["--remote-debugging-pipe"], { env: pinnedNoCarried, encoding: "utf8" });
  assert.equal(cdpPinnedNoCarried.status, 0, cdpPinnedNoCarried.stderr);
  assert.equal(cdpPinnedNoCarried.stdout.trim(), "REAL=custom-chrome");
});

test("M3: withDefaultBrowserExecutable wires resolved executable into plain chromium.launch() and executablePath()", async () => {
  const calls = [];
  const fakeMod = {
    chromium: {
      executablePath: () => "/home/u/.cache/ms-playwright/chromium-1255/chrome-linux64/chrome",
      launch: async (opts) => { calls.push(["launch", opts]); return { ok: true }; },
      launchPersistentContext: async (dir, opts) => { calls.push(["persistent", dir, opts]); return { ok: true }; },
      launchServer: async (opts) => { calls.push(["server", opts]); return { ok: true }; },
    },
  };
  const wrapped = withDefaultBrowserExecutable(fakeMod, { exe: "/snap/safe/chromium-browser", applyTmpdir: () => {} });
  assert.equal(wrapped.chromium.executablePath(), "/snap/safe/chromium-browser");
  await wrapped.chromium.launch();
  await wrapped.chromium.launch({ headless: true });
  await wrapped.chromium.launch({ executablePath: "/explicit/chrome" });
  await wrapped.chromium.launch({ channel: "msedge" });
  await wrapped.chromium.launchPersistentContext("/tmp/prof");
  await wrapped.chromium.launchServer();

  assert.deepEqual(calls, [
    ["launch", { executablePath: "/snap/safe/chromium-browser", args: ["--disable-gpu"] }],
    ["launch", { headless: true, executablePath: "/snap/safe/chromium-browser", args: ["--disable-gpu"] }],
    ["launch", { executablePath: "/explicit/chrome", args: ["--disable-gpu"] }],
    ["launch", { channel: "msedge", args: ["--disable-gpu"] }],
    ["persistent", "/tmp/prof", { executablePath: "/snap/safe/chromium-browser", args: ["--disable-gpu"] }],
    ["server", { executablePath: "/snap/safe/chromium-browser", args: ["--disable-gpu"] }],
  ]);
});

test("M3: resolvePlaywright plain chromium.launch() uses host/snap-safe browser instead of ~/.cache/ms-playwright", async () => {
  const pw = resolvePlaywright({ npx: false });
  const exe = findBrowser();
  if (!pw || !exe) return; // skip when host lacks Playwright or browser
  assert.equal(pw.chromium.executablePath(), exe);
  assert.ok(!pw.chromium.executablePath().includes("ms-playwright"), `unexpected cached path: ${pw.chromium.executablePath()}`);
  const browser = await pw.chromium.launch({ headless: true, args: ["--no-sandbox"], timeout: 30_000 });
  try {
    assert.ok(browser.isConnected());
  } finally {
    await closeBrowser(browser);
  }
});

test("agentEnv provides worker browser defaults and Linux browser-shim without affecting leads", { skip: process.platform !== "linux" }, () => {
  const fakeHome = mkTmp("vs-ae-");
  const realBin = path.join(fakeHome, "bin");
  fs.mkdirSync(realBin, { recursive: true });
  fs.writeFileSync(path.join(realBin, "chromium-browser"), "#!/bin/sh\nexec /snap/bin/chromium \"$@\"\n", { mode: 0o755 });
  const base = { HOME: fakeHome, PATH: realBin };
  const w = agentEnv("rn-w1", { role: "worker" }, base);
  assert.equal(w.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, path.join(BROWSER_SHIM_DIR, "chromium-browser"));
  assert.ok(w.PATH.split(":").includes(BROWSER_SHIM_DIR), "Linux worker PATH includes browser-shim");
  const l = agentEnv("rn-l1", { role: "lead" }, { ...base, PATH: `${BROWSER_SHIM_DIR}:${realBin}` });
  assert.equal(l.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, undefined);
  assert.ok(!l.PATH.split(":").includes(BROWSER_SHIM_DIR), "lead PATH strips browser-shim");
});

test("H1 (Solid564): browser shim isolates HOME and XDG_* per launch for CLI and CDP pipe modes (non-snap and snap)", { skip: process.platform !== "linux" }, () => {
  const shimExe = path.join(BROWSER_SHIM_DIR, "chromium-browser");
  const parseEnvOutput = (stdout) => Object.fromEntries(
    stdout.trim().split("\n").filter(Boolean).map((line) => {
      const idx = line.indexOf("=");
      return [line.slice(0, idx), line.slice(idx + 1)];
    }),
  );

  // 1. Non-snap CLI + CDP pipe: distinct HOME & XDG_DATA_HOME, never shared account HOME, cleaned up after exit.
  const nonSnapRoot = mkTmp("vs-h1-nonsnap-");
  const nonSnapHome = path.join(nonSnapRoot, "shared-home");
  const nonSnapBin = path.join(nonSnapRoot, "bin");
  const nonSnapTmp = path.join(nonSnapRoot, "tmp");
  fs.mkdirSync(nonSnapHome, { recursive: true });
  fs.mkdirSync(nonSnapBin, { recursive: true });
  fs.mkdirSync(nonSnapTmp, { recursive: true });
  fs.writeFileSync(path.join(nonSnapBin, "chromium-browser"), `#!/bin/sh
printf 'HOME=%s\\n' "$HOME"
printf 'XDG_DATA_HOME=%s\\n' "$XDG_DATA_HOME"
printf 'XDG_CONFIG_HOME=%s\\n' "$XDG_CONFIG_HOME"
printf 'XDG_CACHE_HOME=%s\\n' "$XDG_CACHE_HOME"
printf 'VS_BROWSER_ISOLATED=%s\\n' "$VS_BROWSER_ISOLATED"
`, { mode: 0o755 });

  const nonSnapEnv = {
    ...process.env,
    HOME: nonSnapHome,
    XDG_DATA_HOME: path.join(nonSnapHome, ".local", "share"),
    TMPDIR: nonSnapTmp,
    VS_TEST_TMPDIR: nonSnapTmp,
    PATH: `${BROWSER_SHIM_DIR}:${nonSnapBin}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
  };
  delete nonSnapEnv.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  delete nonSnapEnv.VS_BROWSER_ISOLATED;

  const cli1 = spawnSync(shimExe, ["--version"], { env: nonSnapEnv, encoding: "utf8" });
  const cli2 = spawnSync(shimExe, ["--version"], { env: nonSnapEnv, encoding: "utf8" });
  assert.equal(cli1.status, 0, cli1.stderr);
  assert.equal(cli2.status, 0, cli2.stderr);
  const c1 = parseEnvOutput(cli1.stdout);
  const c2 = parseEnvOutput(cli2.stdout);
  assert.notEqual(c1.HOME, nonSnapHome);
  assert.notEqual(c2.HOME, nonSnapHome);
  assert.notEqual(c1.HOME, c2.HOME, "consecutive non-snap CLI launches must get distinct HOME");
  assert.notEqual(c1.XDG_DATA_HOME, c2.XDG_DATA_HOME, "consecutive non-snap CLI launches must get distinct XDG_DATA_HOME");
  assert.notEqual(c1.XDG_DATA_HOME, nonSnapEnv.XDG_DATA_HOME);
  assert.equal(c1.VS_BROWSER_ISOLATED, "1");
  assert.deepEqual(fs.readdirSync(nonSnapTmp), [], "non-snap CLI isolation dirs cleaned up");

  const cdp1 = spawnSync(shimExe, ["--remote-debugging-pipe"], { env: nonSnapEnv, encoding: "utf8" });
  const cdp2 = spawnSync(shimExe, ["--remote-debugging-pipe"], { env: nonSnapEnv, encoding: "utf8" });
  assert.equal(cdp1.status, 0, cdp1.stderr);
  assert.equal(cdp2.status, 0, cdp2.stderr);
  const p1 = parseEnvOutput(cdp1.stdout);
  const p2 = parseEnvOutput(cdp2.stdout);
  assert.notEqual(p1.HOME, nonSnapHome);
  assert.notEqual(p2.HOME, nonSnapHome);
  assert.notEqual(p1.HOME, p2.HOME, "consecutive non-snap CDP launches must get distinct HOME");
  assert.notEqual(p1.XDG_DATA_HOME, p2.XDG_DATA_HOME, "consecutive non-snap CDP launches must get distinct XDG_DATA_HOME");
  assert.notEqual(p1.XDG_DATA_HOME, nonSnapEnv.XDG_DATA_HOME);
  assert.equal(p1.VS_BROWSER_ISOLATED, "1");
  assert.deepEqual(fs.readdirSync(nonSnapTmp), [], "non-snap CDP isolation dirs cleaned up");

  // Already-isolated caller env (VS_BROWSER_ISOLATED=1) must not be overwritten.
  const preIsoHome = path.join(nonSnapRoot, "pre-iso-home");
  const preIsoData = path.join(nonSnapRoot, "pre-iso-data");
  const preIsoEnv = { ...nonSnapEnv, HOME: preIsoHome, XDG_DATA_HOME: preIsoData, VS_BROWSER_ISOLATED: "1" };
  const preCli = parseEnvOutput(spawnSync(shimExe, ["--version"], { env: preIsoEnv, encoding: "utf8" }).stdout);
  const preCdp = parseEnvOutput(spawnSync(shimExe, ["--remote-debugging-pipe"], { env: preIsoEnv, encoding: "utf8" }).stdout);
  assert.equal(preCli.HOME, preIsoHome);
  assert.equal(preCli.XDG_DATA_HOME, preIsoData);
  assert.equal(preCdp.HOME, preIsoHome);
  assert.equal(preCdp.XDG_DATA_HOME, preIsoData);

  // 2. Snap CLI + CDP pipe: distinct HOME & XDG_DATA_HOME under snap common, never shared account HOME.
  const snapHome = mkShortSnapHome("vsi-");
  const common = path.join(snapHome, "snap", "chromium", "common");
  const snapBin = path.join(snapHome, "bin");
  fs.mkdirSync(common, { recursive: true });
  fs.mkdirSync(snapBin, { recursive: true });
  fs.writeFileSync(path.join(snapBin, "chromium-browser"), "#!/bin/sh\necho DIRECT_EXEC_BYPASS >&2\nexit 98\nexec /snap/bin/chromium \"$@\"\n", { mode: 0o755 });
  const { fakeSnap: snapLauncher } = mkFakeSnapBin(snapHome, `#!/bin/sh
printf 'HOME=%s\\n' "$HOME"
printf 'XDG_DATA_HOME=%s\\n' "$XDG_DATA_HOME"
printf 'XDG_CONFIG_HOME=%s\\n' "$XDG_CONFIG_HOME"
printf 'XDG_CACHE_HOME=%s\\n' "$XDG_CACHE_HOME"
printf 'VS_BROWSER_ISOLATED=%s\\n' "$VS_BROWSER_ISOLATED"
`);

  const snapEnv = {
    ...process.env,
    HOME: snapHome,
    XDG_DATA_HOME: path.join(snapHome, ".local", "share"),
    TMPDIR: path.join(snapHome, ".cache", "vibesquad-tmp"),
    PATH: `${BROWSER_SHIM_DIR}:${snapBin}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
    VS_TEST_SNAP_BIN: snapLauncher,
  };
  delete snapEnv.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  delete snapEnv.VS_BROWSER_ISOLATED;

  const sCli1 = spawnSync(shimExe, ["--version"], { env: snapEnv, encoding: "utf8" });
  const sCli2 = spawnSync(shimExe, ["--version"], { env: snapEnv, encoding: "utf8" });
  assert.equal(sCli1.status, 0, sCli1.stderr);
  assert.equal(sCli2.status, 0, sCli2.stderr);
  const sc1 = parseEnvOutput(sCli1.stdout);
  const sc2 = parseEnvOutput(sCli2.stdout);
  assert.ok(sc1.HOME.startsWith(`${common}/${SNAP_RUN_PREFIX}`), sc1.HOME);
  assert.ok(sc2.HOME.startsWith(`${common}/${SNAP_RUN_PREFIX}`), sc2.HOME);
  assert.notEqual(sc1.HOME, sc2.HOME, "consecutive snap CLI launches must get distinct HOME");
  assert.notEqual(sc1.XDG_DATA_HOME, sc2.XDG_DATA_HOME, "consecutive snap CLI launches must get distinct XDG_DATA_HOME");
  assert.equal(sc1.VS_BROWSER_ISOLATED, "1");
  assert.deepEqual(fs.readdirSync(common), [], "snap CLI stage/isolation dirs cleaned up");

  const sCdp1 = spawnSync(shimExe, ["--remote-debugging-pipe"], { env: snapEnv, encoding: "utf8" });
  const sCdp2 = spawnSync(shimExe, ["--remote-debugging-pipe"], { env: snapEnv, encoding: "utf8" });
  assert.equal(sCdp1.status, 0, sCdp1.stderr);
  assert.equal(sCdp2.status, 0, sCdp2.stderr);
  const sp1 = parseEnvOutput(sCdp1.stdout);
  const sp2 = parseEnvOutput(sCdp2.stdout);
  assert.ok(sp1.HOME.startsWith(`${common}/${SNAP_CDP_PREFIX}`), sp1.HOME);
  assert.ok(sp2.HOME.startsWith(`${common}/${SNAP_CDP_PREFIX}`), sp2.HOME);
  assert.notEqual(sp1.HOME, sp2.HOME, "consecutive snap CDP launches must get distinct HOME");
  assert.notEqual(sp1.XDG_DATA_HOME, sp2.XDG_DATA_HOME, "consecutive snap CDP launches must get distinct XDG_DATA_HOME");
  assert.equal(sp1.VS_BROWSER_ISOLATED, "1");
});

test("H1 (Solid567): CDP shim detects symlinks to /usr/bin/snap and wrapper scripts invoking snap run", { skip: process.platform !== "linux" }, () => {
  const shimExe = path.join(BROWSER_SHIM_DIR, "chromium-browser");
  const cdpHelper = path.join(path.dirname(BROWSER_SHIM_DIR), "browser-shim-cdp.mjs");
  const fakeHome = mkShortSnapHome("vsh1-");
  const common = path.join(fakeHome, "snap", "chromium", "common");
  const realBin = path.join(fakeHome, "bin");
  fs.mkdirSync(realBin, { recursive: true });

  // 1. Symlink outside /snap/ resolving to /usr/bin/snap: must be detected as snap, provision
  //    ~/snap/chromium/common on a fresh home when launcher is available, and fail closed when missing.
  if (fs.existsSync("/usr/bin/snap")) {
    const snapLink = path.join(realBin, "chromium-browser");
    fs.symlinkSync("/usr/bin/snap", snapLink);
    assert.equal(isSnapBrowser(snapLink), true);
    const helperRes = spawnSync(process.execPath, [cdpHelper, "is-snap", snapLink], { encoding: "utf8" });
    assert.equal(helperRes.status, 0);

    const { fakeSnap: linkSnapLauncher } = mkFakeSnapBin(fakeHome, "#!/bin/sh\nprintf 'SNAP_NAME=%s\\n' \"$FAKE_SNAP_NAME\"\nprintf 'HOME=%s\\n' \"$HOME\"\n");
    const env = {
      ...process.env,
      HOME: fakeHome,
      TMPDIR: path.join(fakeHome, ".cache", "tmp"),
      PATH: `${BROWSER_SHIM_DIR}:${realBin}:/usr/bin:/bin`,
      VS_GIT_GUARD_NODE: process.execPath,
      VS_TEST_SNAP_BIN: linkSnapLauncher,
    };
    delete env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
    delete env.VS_BROWSER_ISOLATED;
    const res = spawnSync(shimExe, ["--remote-debugging-pipe"], { env, encoding: "utf8" });
    assert.equal(res.status, 0, `expected fresh-home snap launch to provision common dir, stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stdout, /SNAP_NAME=chromium/);
    assert.match(res.stdout, new RegExp(`HOME=${common.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/${SNAP_CDP_PREFIX}`));
    assert.equal(fs.lstatSync(common).isSymbolicLink(), false);
    assert.equal(fs.lstatSync(common).isDirectory(), true);

    const missingLauncherRes = spawnSync(shimExe, ["--remote-debugging-pipe"], {
      env: { ...env, VS_TEST_SNAP_BIN: path.join(fakeHome, "missing-snap") },
      encoding: "utf8",
    });
    assert.equal(missingLauncherRes.status, 1, `expected fail-closed when snap launcher missing, stderr=${missingLauncherRes.stderr}`);
    assert.match(missingLauncherRes.stderr, /refusing unisolated snap Chromium launch/);
    fs.unlinkSync(snapLink);
  }

  // 2. Wrapper script outside /snap/ and /usr/bin/ invoking `snap run chromium-alt`:
  //    MUST execute via `snap run --shell chromium-alt` (never execute the wrapper directly),
  //    stage under ~/snap/chromium-alt/common (M1), and fail closed when snap launcher is unavailable.
  const altCommon = path.join(fakeHome, "snap", "chromium-alt", "common");
  fs.mkdirSync(altCommon, { recursive: true });
  const wrapper = path.join(realBin, "chromium-browser");
  fs.writeFileSync(wrapper, `#!/bin/sh
echo "DIRECT_WRAPPER_BYPASS" >&2
exit 42
exec snap run chromium-alt "$@"
`, { mode: 0o755 });
  assert.equal(isSnapBrowser(wrapper), true);
  const recordFile = path.join(fakeHome, "snap-args.txt");
  const { fakeSnap: snapLauncher } = mkFakeSnapBin(fakeHome, `#!/bin/sh
printf 'SNAP_NAME=%s\\n' "$FAKE_SNAP_NAME"
printf 'HOME=%s\\n' "$HOME"
printf 'TMPDIR=%s\\n' "$TMPDIR"
`, { recordArgsFile: recordFile });

  const env2 = {
    ...process.env,
    HOME: fakeHome,
    TMPDIR: path.join(fakeHome, ".cache", "tmp"),
    PATH: `${BROWSER_SHIM_DIR}:${realBin}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
    VS_TEST_SNAP_BIN: snapLauncher,
  };
  delete env2.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  delete env2.VS_BROWSER_ISOLATED;

  for (const modeArgs of [["--version"], ["--remote-debugging-pipe"]]) {
    const prefix = modeArgs[0] === "--remote-debugging-pipe" ? SNAP_CDP_PREFIX : SNAP_RUN_PREFIX;
    const res2 = spawnSync(shimExe, modeArgs, { env: env2, encoding: "utf8" });
    assert.equal(res2.status, 0, res2.stderr);
    assert.ok(!res2.stderr.includes("DIRECT_WRAPPER_BYPASS"), "wrapper must never execute directly");
    assert.match(res2.stdout, /SNAP_NAME=chromium-alt/);
    assert.match(res2.stdout, new RegExp(`HOME=${altCommon.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/${prefix}`));
    assert.match(res2.stdout, new RegExp(`TMPDIR=${altCommon.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/${prefix}`));
    assert.equal(fs.readFileSync(recordFile, "utf8").trim(), "run\n--shell\nchromium-alt");

    // Missing snap launcher fails closed instead of executing wrapper directly.
    const failEnv = { ...env2, VS_TEST_SNAP_BIN: path.join(fakeHome, "missing-snap") };
    const failRes = spawnSync(shimExe, modeArgs, { env: failEnv, encoding: "utf8" });
    assert.equal(failRes.status, 1, `expected fail-closed exit 1 for ${modeArgs[0]}, stdout=${failRes.stdout} stderr=${failRes.stderr}`);
    assert.ok(!failRes.stderr.includes("DIRECT_WRAPPER_BYPASS"), "wrapper must never execute directly on missing snap launcher");
    assert.match(failRes.stderr, /refusing unisolated snap Chromium launch/);
  }

  // 3. Real snap mode with non-existent app name outside system paths fails closed (never runs wrapper directly).
  const realFailEnv = { ...env2 };
  delete realFailEnv.VS_TEST_SNAP_BIN;
  for (const modeArgs of [["--version"], ["--remote-debugging-pipe"]]) {
    const rf = spawnSync(shimExe, modeArgs, { env: realFailEnv, encoding: "utf8" });
    assert.equal(rf.status, 1, `expected fail-closed for unresolvable snap app, stderr=${rf.stderr}`);
    assert.ok(!rf.stderr.includes("DIRECT_WRAPPER_BYPASS"));
    assert.match(rf.stderr, /refusing unisolated snap Chromium launch/);
  }

  // 4. Wrapper with unresolvable dynamic snap name fails closed even with VS_TEST_SNAP_BIN (both CLI and CDP).
  const dynBin = path.join(fakeHome, "dyn-bin");
  fs.mkdirSync(dynBin, { recursive: true });
  const dynWrapper = path.join(dynBin, "chromium-browser");
  fs.writeFileSync(dynWrapper, `#!/bin/sh
snap run "$TARGET_SNAP" "$@"
echo "DIRECT_WRAPPER_BYPASS" >&2
exit 42
`, { mode: 0o755 });
  const dynEnv = { ...env2, PATH: `${BROWSER_SHIM_DIR}:${dynBin}:/usr/bin:/bin` };
  for (const modeArgs of [["--version"], ["--remote-debugging-pipe"]]) {
    const dr = spawnSync(shimExe, modeArgs, { env: dynEnv, encoding: "utf8" });
    assert.equal(dr.status, 1, `expected fail-closed for dynamic snap name (${modeArgs[0]}), stderr=${dr.stderr}`);
    assert.ok(!dr.stderr.includes("DIRECT_WRAPPER_BYPASS"));
    assert.match(dr.stderr, /refusing unisolated snap Chromium launch/);
  }
});

test("H2 (Solid567): sweepStaleSnapRunDirs requires valid .vs-owner-pid and CLI shim never sweeps caller-selected TMPDIR", { skip: process.platform !== "linux" }, () => {
  const base = mkTmp("vs-s567-h2-");
  const old = new Date(Date.now() - SNAP_RUN_MAX_AGE_MS - 60_000);

  const missingPid = path.join(base, `${SNAP_RUN_PREFIX}missing`);
  const emptyPid = path.join(base, `${SNAP_RUN_PREFIX}empty`);
  const badPid = path.join(base, `${SNAP_RUN_PREFIX}bad`);
  const bigPid = path.join(base, `${SNAP_RUN_PREFIX}big`);
  const hardlinkPid = path.join(base, `${SNAP_RUN_PREFIX}hard`);
  const symPid = path.join(base, `${SNAP_RUN_PREFIX}sym`);
  const fifoPid = path.join(base, `${SNAP_RUN_PREFIX}fifo`);
  const validDead = path.join(base, `${SNAP_RUN_PREFIX}dead`);
  const validLive = path.join(base, `${SNAP_RUN_PREFIX}live`);
  for (const d of [missingPid, emptyPid, badPid, bigPid, hardlinkPid, symPid, fifoPid, validDead, validLive]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const externalPid = path.join(base, "external-pid.txt");
  fs.writeFileSync(externalPid, "99999999\n");

  fs.writeFileSync(path.join(emptyPid, SNAP_OWNER_PID_FILE), "   \n");
  fs.writeFileSync(path.join(badPid, SNAP_OWNER_PID_FILE), "not-a-pid\n");
  fs.writeFileSync(path.join(bigPid, SNAP_OWNER_PID_FILE), `99999999${" ".repeat(30)}\n`);
  fs.linkSync(externalPid, path.join(hardlinkPid, SNAP_OWNER_PID_FILE));
  fs.symlinkSync(externalPid, path.join(symPid, SNAP_OWNER_PID_FILE));
  assert.equal(spawnSync("mkfifo", [path.join(fifoPid, SNAP_OWNER_PID_FILE)]).status, 0);
  fs.writeFileSync(path.join(validDead, SNAP_OWNER_PID_FILE), "99999999\n");
  fs.writeFileSync(path.join(validLive, SNAP_OWNER_PID_FILE), `${process.pid}\n`);

  for (const d of [missingPid, emptyPid, badPid, bigPid, hardlinkPid, symPid, fifoPid, validDead, validLive]) {
    fs.utimesSync(d, old, old);
  }

  assert.equal(readStageDirOwnerPid(missingPid), null);
  assert.equal(readStageDirOwnerPid(emptyPid), null);
  assert.equal(readStageDirOwnerPid(badPid), null);
  assert.equal(readStageDirOwnerPid(bigPid), null);
  assert.equal(readStageDirOwnerPid(hardlinkPid), null);
  assert.equal(readStageDirOwnerPid(symPid), null);
  assert.equal(readStageDirOwnerPid(fifoPid), null);
  assert.equal(readStageDirOwnerPid(validDead), 99999999);
  assert.equal(readStageDirOwnerPid(validLive), process.pid);

  const baseId = captureDirIdentity(base);
  const res = sweepStaleSnapRunDirs(baseId, { now: Date.now() });
  assert.equal(res.removed, 1);
  assert.equal(fs.existsSync(validDead), false, "only old dir with valid dead .vs-owner-pid is removed");
  for (const kept of [missingPid, emptyPid, badPid, bigPid, hardlinkPid, symPid, fifoPid, validLive]) {
    assert.equal(fs.existsSync(kept), true, `expected ${path.basename(kept)} to be skipped`);
  }

  // CLI shim must NEVER sweep a caller-selected visible TMPDIR when snapCommonDir is unavailable.
  const fakeHome = mkTmp("vs-s567-h2-home-");
  const visibleTmp = path.join(fakeHome, "caller-tmp");
  const realBin = path.join(fakeHome, "bin");
  fs.mkdirSync(visibleTmp, { recursive: true });
  fs.mkdirSync(realBin, { recursive: true });
  const callerStale = path.join(visibleTmp, `${SNAP_RUN_PREFIX}caller`);
  fs.mkdirSync(callerStale, { recursive: true });
  fs.writeFileSync(path.join(callerStale, SNAP_OWNER_PID_FILE), "99999999\n");
  fs.utimesSync(callerStale, old, old);

  fs.writeFileSync(path.join(realBin, "chromium-browser"), `#!/bin/sh
exit 0
exec /snap/bin/chromium "$@"
`, { mode: 0o755 });
  const { fakeSnap: snapLauncher } = mkFakeSnapBin(fakeHome, "#!/bin/sh\nexit 0\n");

  const cliEnv = {
    ...process.env,
    HOME: fakeHome,
    TMPDIR: visibleTmp,
    PATH: `${BROWSER_SHIM_DIR}:${realBin}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
    VS_TEST_SNAP_BIN: snapLauncher,
  };
  delete cliEnv.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  delete cliEnv.VS_BROWSER_ISOLATED;

  const cliRes = spawnSync(path.join(BROWSER_SHIM_DIR, "chromium-browser"), ["--version"], { env: cliEnv, encoding: "utf8" });
  assert.equal(cliRes.status, 0, cliRes.stderr);
  assert.equal(fs.existsSync(callerStale), true, "caller-selected TMPDIR must never be swept");
});

test("H3 (Solid567): CDP shim resists ancestor symlink snap sweep and replaced non-snap exit cleanup", { skip: process.platform !== "linux" }, () => {
  const shimExe = path.join(BROWSER_SHIM_DIR, "chromium-browser");

  // 1. Ancestor symlink under HOME (`<home>/snap -> outsideDir`) must prevent snap sweep from deleting outside HOME.
  const root = mkTmp("vs-s567-h3-");
  const fakeHome = mkShortSnapHome("vsh3-");
  const outsideSnap = path.join(root, "outside-snap");
  const outsideCommon = path.join(outsideSnap, "chromium", "common");
  const outsideDeadCdp = path.join(outsideCommon, `${SNAP_CDP_PREFIX}dead01`);
  const realBin = path.join(fakeHome, "bin");
  fs.mkdirSync(outsideDeadCdp, { recursive: true });
  fs.writeFileSync(path.join(outsideDeadCdp, SNAP_OWNER_PID_FILE), "99999999\n");
  fs.writeFileSync(path.join(outsideDeadCdp, "keep.txt"), "do-not-delete");
  fs.symlinkSync(outsideSnap, path.join(fakeHome, "snap"));
  fs.mkdirSync(realBin, { recursive: true });
  fs.writeFileSync(path.join(realBin, "chromium-browser"), `#!/bin/sh
exit 0
exec /snap/bin/chromium "$@"
`, { mode: 0o755 });

  const snapEnv = {
    ...process.env,
    HOME: fakeHome,
    TMPDIR: path.join(fakeHome, ".cache", "tmp"),
    PATH: `${BROWSER_SHIM_DIR}:${realBin}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
  };
  delete snapEnv.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  delete snapEnv.VS_BROWSER_ISOLATED;

  const snapRes = spawnSync(shimExe, ["--remote-debugging-pipe"], { env: snapEnv, encoding: "utf8" });
  assert.equal(snapRes.status, 1, `expected refusal for symlinked snap ancestor, stdout=${snapRes.stdout} stderr=${snapRes.stderr}`);
  assert.equal(fs.existsSync(path.join(outsideDeadCdp, "keep.txt")), true, "outside dir must not be swept via ancestor symlink");

  // 2. Replaced non-snap isolation dir (different inode) must NOT be deleted by exit trap.
  const nsRoot = mkTmp("vs-s567-h3-ns-");
  const nsHome = path.join(nsRoot, "home");
  const nsTmp = path.join(nsRoot, "tmp");
  const nsBin = path.join(nsRoot, "bin");
  const movedOut = path.join(nsRoot, "moved-orig");
  fs.mkdirSync(nsHome, { recursive: true });
  fs.mkdirSync(nsTmp, { recursive: true });
  fs.mkdirSync(nsBin, { recursive: true });
  fs.writeFileSync(path.join(nsBin, "chromium-browser"), `#!/bin/sh
iso="\${HOME%/home}"
mv "$iso" "${movedOut}"
mkdir -p "$iso"
printf 'KEEP_REPLACED' > "$iso/sentinel.txt"
exit 0
`, { mode: 0o755 });

  const nsEnv = {
    ...process.env,
    HOME: nsHome,
    TMPDIR: nsTmp,
    VS_TEST_TMPDIR: nsTmp,
    PATH: `${BROWSER_SHIM_DIR}:${nsBin}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
  };
  delete nsEnv.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  delete nsEnv.VS_BROWSER_ISOLATED;

  const nsRes = spawnSync(shimExe, ["--remote-debugging-pipe"], { env: nsEnv, encoding: "utf8" });
  assert.equal(nsRes.status, 0, nsRes.stderr);
  const entries = fs.readdirSync(nsTmp).filter((n) => n.startsWith(SNAP_CDP_PREFIX));
  assert.equal(entries.length, 1, "replaced dir must not be removed by exit trap");
  assert.equal(fs.readFileSync(path.join(nsTmp, entries[0], "sentinel.txt"), "utf8"), "KEEP_REPLACED");
});

test("M2 (Solid567): inherited CHROME_CONFIG_HOME and CHROME_USER_DATA_DIR are overridden on CLI and CDP launches", { skip: process.platform !== "linux" }, () => {
  const shimExe = path.join(BROWSER_SHIM_DIR, "chromium-browser");
  const parseEnvOutput = (stdout) => Object.fromEntries(
    stdout.trim().split("\n").filter(Boolean).map((line) => {
      const idx = line.indexOf("=");
      return [line.slice(0, idx), line.slice(idx + 1)];
    }),
  );

  const printScript = (isSnap) => `#!/bin/sh
printf 'HOME=%s\\n' "$HOME"
printf 'CHROME_CONFIG_HOME=%s\\n' "$CHROME_CONFIG_HOME"
if [ -n "\${CHROME_USER_DATA_DIR+x}" ]; then
  printf 'CHROME_USER_DATA_DIR=%s\\n' "$CHROME_USER_DATA_DIR"
else
  printf 'CHROME_USER_DATA_DIR=<UNSET>\\n'
fi
${isSnap ? 'exit 0\nexec /snap/bin/chromium "$@"' : ""}
`;

  // Non-snap CLI & CDP
  const nsRoot = mkTmp("vs-s567-m2-ns-");
  const nsHome = path.join(nsRoot, "home");
  const nsTmp = path.join(nsRoot, "tmp");
  const nsBin = path.join(nsRoot, "bin");
  fs.mkdirSync(nsHome, { recursive: true });
  fs.mkdirSync(nsTmp, { recursive: true });
  fs.mkdirSync(nsBin, { recursive: true });
  fs.writeFileSync(path.join(nsBin, "chromium-browser"), printScript(false), { mode: 0o755 });

  const sharedConfig = path.join(nsRoot, "shared-config");
  const sharedUdd = path.join(nsRoot, "shared-udd");
  const nsEnv = {
    ...process.env,
    HOME: nsHome,
    TMPDIR: nsTmp,
    VS_TEST_TMPDIR: nsTmp,
    CHROME_CONFIG_HOME: sharedConfig,
    CHROME_USER_DATA_DIR: sharedUdd,
    PATH: `${BROWSER_SHIM_DIR}:${nsBin}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
  };
  delete nsEnv.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  delete nsEnv.VS_BROWSER_ISOLATED;

  for (const args of [["--version"], ["--remote-debugging-pipe"]]) {
    const out = parseEnvOutput(spawnSync(shimExe, args, { env: nsEnv, encoding: "utf8" }).stdout);
    const iso = path.dirname(out.HOME);
    assert.equal(out.CHROME_CONFIG_HOME, path.join(iso, "config"));
    assert.equal(out.CHROME_USER_DATA_DIR, path.join(iso, "user-data"));
    assert.notEqual(out.CHROME_CONFIG_HOME, sharedConfig);
    assert.notEqual(out.CHROME_USER_DATA_DIR, sharedUdd);

    const outWithUdd = parseEnvOutput(spawnSync(shimExe, [...args, `--user-data-dir=${path.join(nsRoot, "explicit")}`], { env: nsEnv, encoding: "utf8" }).stdout);
    const isoWithUdd = path.dirname(outWithUdd.HOME);
    assert.equal(outWithUdd.CHROME_CONFIG_HOME, path.join(isoWithUdd, "config"));
    assert.equal(outWithUdd.CHROME_USER_DATA_DIR, "<UNSET>");
  }

  // Snap CLI & CDP
  const snapHome = mkShortSnapHome("vsm2-");
  const common = path.join(snapHome, "snap", "chromium", "common");
  const snapBin = path.join(snapHome, "bin");
  fs.mkdirSync(common, { recursive: true });
  fs.mkdirSync(snapBin, { recursive: true });
  fs.writeFileSync(path.join(snapBin, "chromium-browser"), "#!/bin/sh\necho DIRECT_EXEC_BYPASS >&2\nexit 98\nexec /snap/bin/chromium \"$@\"\n", { mode: 0o755 });
  const { fakeSnap: snapLauncher } = mkFakeSnapBin(snapHome, `#!/bin/sh
printf 'HOME=%s\\n' "$HOME"
printf 'CHROME_CONFIG_HOME=%s\\n' "$CHROME_CONFIG_HOME"
if [ -n "\${CHROME_USER_DATA_DIR+x}" ]; then
  printf 'CHROME_USER_DATA_DIR=%s\\n' "$CHROME_USER_DATA_DIR"
else
  printf 'CHROME_USER_DATA_DIR=<UNSET>\\n'
fi
`);

  const snapEnv = {
    ...process.env,
    HOME: snapHome,
    TMPDIR: path.join(snapHome, ".cache", "tmp"),
    CHROME_CONFIG_HOME: sharedConfig,
    CHROME_USER_DATA_DIR: sharedUdd,
    PATH: `${BROWSER_SHIM_DIR}:${snapBin}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
    VS_TEST_SNAP_BIN: snapLauncher,
  };
  delete snapEnv.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  delete snapEnv.VS_BROWSER_ISOLATED;

  for (const args of [["--version"], ["--remote-debugging-pipe"]]) {
    const out = parseEnvOutput(spawnSync(shimExe, args, { env: snapEnv, encoding: "utf8" }).stdout);
    const iso = path.dirname(out.HOME);
    assert.ok(iso.startsWith(common + path.sep), iso);
    assert.equal(out.CHROME_CONFIG_HOME, path.join(iso, "config"));
    assert.equal(out.CHROME_USER_DATA_DIR, path.join(iso, "user-data"));

    const outWithUdd = parseEnvOutput(spawnSync(shimExe, [...args, `--user-data-dir=${path.join(snapHome, "explicit")}`], { env: snapEnv, encoding: "utf8" }).stdout);
    const isoWithUdd = path.dirname(outWithUdd.HOME);
    assert.equal(outWithUdd.CHROME_CONFIG_HOME, path.join(isoWithUdd, "config"));
    assert.equal(outWithUdd.CHROME_USER_DATA_DIR, "<UNSET>");
  }
});

test("M2 (Solid570): CDP snap shim redirects TMPDIR=/var/tmp and rewrites /tmp and /var/tmp --user-data-dir into snap stage dir", { skip: process.platform !== "linux" }, () => {
  const shimExe = path.join(BROWSER_SHIM_DIR, "chromium-browser");
  const snapHome = mkShortSnapHome("vs570m2-");
  const common = path.join(snapHome, "snap", "chromium", "common");
  const snapBin = path.join(snapHome, "bin");
  const visibleProfile = path.join(snapHome, "visible-profile");
  const linkToTmp = path.join(snapHome, "link-to-tmp");
  fs.mkdirSync(common, { recursive: true });
  fs.mkdirSync(snapBin, { recursive: true });
  fs.mkdirSync(visibleProfile, { recursive: true });
  fs.symlinkSync("/tmp", linkToTmp);
  fs.writeFileSync(path.join(snapBin, "chromium-browser"), "#!/bin/sh\necho DIRECT_EXEC_BYPASS >&2\nexit 98\nexec /snap/bin/chromium \"$@\"\n", { mode: 0o755 });
  const { fakeSnap: snapLauncher } = mkFakeSnapBin(snapHome, `#!/bin/sh
printf 'TMPDIR=%s\\n' "$TMPDIR"
for a in "$@"; do
  printf 'ARG=%s\\n' "$a"
done
`);

  const baseEnv = {
    ...process.env,
    HOME: snapHome,
    TMPDIR: "/var/tmp",
    PATH: `${BROWSER_SHIM_DIR}:${snapBin}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
    VS_TEST_SNAP_BIN: snapLauncher,
  };
  delete baseEnv.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  delete baseEnv.VS_BROWSER_ISOLATED;

  const res = spawnSync(shimExe, [
    "--remote-debugging-pipe",
    "--user-data-dir=/tmp/pw-private-prof",
    "--user-data-dir", "/var/tmp/pw-vartmp-prof",
    `--user-data-dir=${path.join(linkToTmp, "linked-prof")}`,
    `--user-data-dir=${visibleProfile}`,
    "--",
    "--user-data-dir=/tmp/after-dash",
  ], { env: baseEnv, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const lines = res.stdout.trim().split("\n");
  const tmpLine = lines.find((l) => l.startsWith("TMPDIR="));
  assert.ok(tmpLine && tmpLine.startsWith(`TMPDIR=${common}/${SNAP_CDP_PREFIX}`), `expected redirected TMPDIR, got ${tmpLine}`);
  const stageDir = tmpLine.slice("TMPDIR=".length);
  const args = lines.filter((l) => l.startsWith("ARG=")).map((l) => l.slice("ARG=".length));
  assert.deepEqual(args, [
    "--remote-debugging-pipe",
    `--user-data-dir=${stageDir}/profile`,
    "--user-data-dir", `${stageDir}/profile`,
    `--user-data-dir=${stageDir}/profile`,
    `--user-data-dir=${visibleProfile}`,
    "--",
    "--user-data-dir=/tmp/after-dash",
  ]);
});

test("H1 (Solid573): quoted snap wrappers are detected and routed through snap run --shell while comments are ignored", { skip: process.platform !== "linux" }, () => {
  const shimExe = path.join(BROWSER_SHIM_DIR, "chromium-browser");
  const fakeHome = mkShortSnapHome("vs573h1-");
  const common = path.join(fakeHome, "snap", "chromium", "common");
  const realBin = path.join(fakeHome, "bin");
  fs.mkdirSync(common, { recursive: true });
  fs.mkdirSync(realBin, { recursive: true });

  // Comment-only snap reference must NOT trigger snap classification.
  assert.equal(isSnapBrowser("/custom/bin/my-browser", { readHead: () => "#!/bin/sh\n# snap run chromium\necho hi\n" }), false);
  assert.equal(isSnapBrowser("/custom/bin/my-browser", { readHead: () => "#!/bin/sh\n# /snap/bin/chromium\necho hi\n" }), false);

  // Quoted snap / /usr/bin/snap / run / name forms are detected consistently by both helpers.
  const cases = [
    ['#!/bin/sh\nexec "snap" run chromium "$@"\n', "chromium"],
    ["#!/bin/sh\nexec 'snap' run chromium \"$@\"\n", "chromium"],
    ['#!/bin/sh\nexec "/usr/bin/snap" run chromium "$@"\n', "chromium"],
    ["#!/bin/sh\nexec '/usr/bin/snap' 'run' 'chromium-alt' \"$@\"\n", "chromium-alt"],
    ['#!/bin/sh\nexec "snap" "run" "chromium-alt" "$@"\n', "chromium-alt"],
  ];
  for (const [body, expectedName] of cases) {
    assert.equal(isSnapBrowser("/custom/bin/my-browser", { readHead: () => body }), true, `expected isSnapBrowser=true for ${body}`);
    assert.equal(resolveSnapNameFromBinary("/custom/bin/my-browser", { readHead: () => body }), expectedName, `expected snap name ${expectedName} for ${body}`);
  }

  // Real wrapper using `exec "snap" run chromium "$@"` (not in a comment) routes via snap run --shell in both CLI & CDP.
  const wrapper = path.join(realBin, "chromium-browser");
  fs.writeFileSync(wrapper, '#!/bin/sh\necho "DIRECT_QUOTED_BYPASS" >&2\nexit 43\nexec "snap" run chromium "$@"\n', { mode: 0o755 });
  assert.equal(isSnapBrowser(wrapper), true);
  assert.equal(resolveSnapNameFromBinary(wrapper), "chromium");

  const recordFile = path.join(fakeHome, "snap-args.txt");
  const { fakeSnap: snapLauncher } = mkFakeSnapBin(fakeHome, `#!/bin/sh
printf 'SNAP_NAME=%s\\n' "$FAKE_SNAP_NAME"
printf 'HOME=%s\\n' "$HOME"
`, { recordArgsFile: recordFile });

  const env = {
    ...process.env,
    HOME: fakeHome,
    TMPDIR: path.join(fakeHome, ".cache", "tmp"),
    PATH: `${BROWSER_SHIM_DIR}:${realBin}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
    VS_TEST_SNAP_BIN: snapLauncher,
  };
  delete env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  delete env.VS_BROWSER_ISOLATED;

  for (const modeArgs of [["--version"], ["--remote-debugging-pipe"]]) {
    const res = spawnSync(shimExe, modeArgs, { env, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(!res.stderr.includes("DIRECT_QUOTED_BYPASS"), "quoted snap wrapper must never execute directly");
    assert.match(res.stdout, /SNAP_NAME=chromium/);
    assert.equal(fs.readFileSync(recordFile, "utf8").trim(), "run\n--shell\nchromium");
  }
});

test("M2 (Solid573): CLI snap shim rewrites /tmp and /var/tmp --user-data-dir into stage dir", { skip: process.platform !== "linux" }, () => {
  const stageDir = "/home/u/snap/chromium/common/vs-pw-abc123";
  const staged = stageSnapArgs([
    "--headless",
    "--user-data-dir=/tmp/cli-tmp-prof",
    "--user-data-dir", "/var/tmp/cli-vartmp-prof",
    "--user-data-dir=/home/u/visible-prof",
    "--",
    "--user-data-dir=/tmp/after-dash",
  ], { stageDir, home: "/home/u", cwd: "/home/u", platform: "linux" });
  assert.equal(staged.rewritten, true);
  assert.deepEqual(staged.args, [
    "--headless",
    `--user-data-dir=${stageDir}/profile`,
    "--user-data-dir", `${stageDir}/profile`,
    "--user-data-dir=/home/u/visible-prof",
    "--",
    "--user-data-dir=/tmp/after-dash",
  ]);

  const shimExe = path.join(BROWSER_SHIM_DIR, "chromium-browser");
  const snapHome = mkShortSnapHome("vs573m2-");
  const common = path.join(snapHome, "snap", "chromium", "common");
  const snapBin = path.join(snapHome, "bin");
  const visibleProfile = path.join(snapHome, "visible-profile");
  fs.mkdirSync(common, { recursive: true });
  fs.mkdirSync(snapBin, { recursive: true });
  fs.mkdirSync(visibleProfile, { recursive: true });
  fs.writeFileSync(path.join(snapBin, "chromium-browser"), '#!/bin/sh\necho DIRECT_EXEC_BYPASS >&2\nexit 98\nexec /snap/bin/chromium "$@"\n', { mode: 0o755 });
  const { fakeSnap: snapLauncher } = mkFakeSnapBin(snapHome, `#!/bin/sh
printf 'TMPDIR=%s\\n' "$TMPDIR"
for a in "$@"; do
  printf 'ARG=%s\\n' "$a"
done
`);

  const env = {
    ...process.env,
    HOME: snapHome,
    TMPDIR: visibleProfile,
    PATH: `${BROWSER_SHIM_DIR}:${snapBin}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
    VS_TEST_SNAP_BIN: snapLauncher,
  };
  delete env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  delete env.VS_BROWSER_ISOLATED;

  const res = spawnSync(shimExe, [
    "--version",
    "--user-data-dir=/tmp/cli-snap-tmp",
    "--user-data-dir", "/var/tmp/cli-snap-vartmp",
    `--user-data-dir=${visibleProfile}`,
    "--",
    "--user-data-dir=/tmp/after-dash",
  ], { env, encoding: "utf8" });
  assert.equal(res.status, 0, res.stderr);
  const lines = res.stdout.trim().split("\n");
  const args = lines.filter((l) => l.startsWith("ARG=")).map((l) => l.slice("ARG=".length));
  assert.equal(args[0], "--version");
  assert.match(args[1], new RegExp(`^--user-data-dir=${common.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/${SNAP_RUN_PREFIX}[^/]+/profile$`));
  const rewrittenProfile = args[1].slice("--user-data-dir=".length);
  assert.equal(args[2], "--user-data-dir");
  assert.equal(args[3], rewrittenProfile);
  assert.equal(args[4], `--user-data-dir=${visibleProfile}`);
  assert.equal(args[5], "--");
  assert.equal(args[6], "--user-data-dir=/tmp/after-dash");
});

test("M3 (Solid573): shim executes the exact real binary selected by workerBrowserEnv", { skip: process.platform !== "linux" }, () => {
  const root = mkTmp("vs-s573-m3-");
  const preferredBin = path.join(root, "preferred", "bin");
  const secondaryBin = path.join(root, "secondary", "bin");
  const home = path.join(root, "home");
  const tmpDir = path.join(root, "tmp");
  fs.mkdirSync(preferredBin, { recursive: true });
  fs.mkdirSync(secondaryBin, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });

  const preferredChromium = path.join(preferredBin, "chromium");
  const secondaryBrowser = path.join(secondaryBin, "chromium-browser");
  fs.writeFileSync(preferredChromium, "#!/bin/sh\necho EXEC=PREFERRED\n", { mode: 0o755 });
  fs.writeFileSync(secondaryBrowser, "#!/bin/sh\necho EXEC=SECONDARY\n", { mode: 0o755 });

  const basePath = `${preferredBin}:${secondaryBin}`;
  const defaults = workerBrowserEnv({ HOME: home, PATH: basePath }, { home, platform: "linux", shimDir: BROWSER_SHIM_DIR });
  assert.equal(defaults.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, path.join(BROWSER_SHIM_DIR, "chromium-browser"));
  assert.equal(defaults.VS_BROWSER_SHIM_REAL, preferredChromium);

  const runEnv = {
    ...process.env,
    HOME: home,
    TMPDIR: tmpDir,
    VS_TEST_TMPDIR: tmpDir,
    PATH: `${BROWSER_SHIM_DIR}:${basePath}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
    ...defaults,
  };
  delete runEnv.VS_BROWSER_ISOLATED;

  for (const modeArgs of [["--version"], ["--remote-debugging-pipe"]]) {
    const res = spawnSync(defaults.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, modeArgs, { env: runEnv, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), "EXEC=PREFERRED", `mode=${modeArgs[0]} must run preferred binary selected by workerBrowserEnv`);
  }

  // A carried path pointing at a browser shim itself is rejected safely (no recursion).
  const badCarriedEnv = { ...runEnv, VS_BROWSER_SHIM_REAL: path.join(BROWSER_SHIM_DIR, "chromium") };
  for (const modeArgs of [["--version"], ["--remote-debugging-pipe"]]) {
    const res = spawnSync(defaults.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, modeArgs, { env: badCarriedEnv, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), "EXEC=SECONDARY");
  }
});

test("H1 (Solid577): backslash-newline snap wrappers are detected and routed through snap run --shell", { skip: process.platform !== "linux" }, () => {
  const shimExe = path.join(BROWSER_SHIM_DIR, "chromium-browser");
  const fakeHome = mkShortSnapHome("vs577h1-");
  const common = path.join(fakeHome, "snap", "chromium", "common");
  const realBin = path.join(fakeHome, "bin");
  fs.mkdirSync(common, { recursive: true });
  fs.mkdirSync(realBin, { recursive: true });

  const cases = [
    ['#!/bin/sh\nexec snap \\\n  run chromium "$@"\n', "chromium"],
    ['#!/bin/sh\nexec sn\\\nap run chromium "$@"\n', "chromium"],
    ['#!/bin/sh\nexec /usr/bin/sn\\\nap run chromium "$@"\n', "chromium"],
    ['#!/bin/sh\nexec snap \\\r\n\trun \tchromium-alt "$@"\n', "chromium-alt"],
    ['#!/bin/sh\nexec "snap" \\\n  "run" \\\n  "chromium-beta" "$@"\n', "chromium-beta"],
    ['#!/bin/sh\n# harmless comment \\\nexec snap \\\n  run chromium "$@"\n', "chromium"],
  ];
  for (const [body, expectedName] of cases) {
    assert.equal(isSnapBrowser("/custom/bin/my-browser", { readHead: () => body }), true, `expected isSnapBrowser=true for ${body}`);
    assert.equal(resolveSnapNameFromBinary("/custom/bin/my-browser", { readHead: () => body }), expectedName, `expected snap name ${expectedName} for ${body}`);
  }

  // Comment-only snap reference split across lines must NOT trigger snap classification.
  assert.equal(isSnapBrowser("/custom/bin/my-browser", { readHead: () => "#!/bin/sh\n# snap \\\nrun chromium \"$@\"\n" }), false);

  const wrapper = path.join(realBin, "chromium-browser");
  fs.writeFileSync(wrapper, '#!/bin/sh\necho "DIRECT_CONT_BYPASS" >&2\nexit 44\nexec snap \\\n  run chromium "$@"\n', { mode: 0o755 });
  assert.equal(isSnapBrowser(wrapper), true);
  assert.equal(resolveSnapNameFromBinary(wrapper), "chromium");

  const recordFile = path.join(fakeHome, "snap-args.txt");
  const { fakeSnap: snapLauncher } = mkFakeSnapBin(fakeHome, `#!/bin/sh
printf 'SNAP_NAME=%s\\n' "$FAKE_SNAP_NAME"
`, { recordArgsFile: recordFile });

  const env = {
    ...process.env,
    HOME: fakeHome,
    TMPDIR: path.join(fakeHome, ".cache", "tmp"),
    PATH: `${BROWSER_SHIM_DIR}:${realBin}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
    VS_TEST_SNAP_BIN: snapLauncher,
  };
  delete env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  delete env.VS_BROWSER_ISOLATED;

  for (const modeArgs of [["--version"], ["--remote-debugging-pipe"]]) {
    const res = spawnSync(shimExe, modeArgs, { env, encoding: "utf8" });
    assert.equal(res.status, 0, res.stderr);
    assert.ok(!res.stderr.includes("DIRECT_CONT_BYPASS"), "continued snap wrapper must never execute directly");
    assert.match(res.stdout, /SNAP_NAME=chromium/);
    assert.equal(fs.readFileSync(recordFile, "utf8").trim(), "run\n--shell\nchromium");
  }
});

test("M1 & M2 (Solid582): worker shim provisions fresh ~/snap/<snapName>/common for alternate snaps and rejects symlinked ancestors", { skip: process.platform !== "linux" }, () => {
  const shimExe = path.join(BROWSER_SHIM_DIR, "chromium-browser");
  const parseEnvOutput = (stdout) => Object.fromEntries(
    stdout.trim().split("\n").filter(Boolean).map((line) => {
      const idx = line.indexOf("=");
      return [line.slice(0, idx), line.slice(idx + 1)];
    }),
  );

  // 1. Fresh home without ~/snap/chromium_alt/common succeeds on BOTH CDP and CLI modes by provisioning it.
  const freshHome = mkShortSnapHome("vm12-");
  const altCommon = path.join(freshHome, "snap", "chromium_alt", "common");
  const binDir = path.join(freshHome, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  fs.writeFileSync(path.join(binDir, "chromium-browser"), '#!/bin/sh\necho "DIRECT_BYPASS" >&2\nexit 97\nexec snap run chromium_alt "$@"\n', { mode: 0o755 });
  const { fakeSnap } = mkFakeSnapBin(freshHome, `#!/bin/sh
printf 'SNAP_NAME=%s\\n' "$FAKE_SNAP_NAME"
printf 'HOME=%s\\n' "$HOME"
printf 'TMPDIR=%s\\n' "$TMPDIR"
`);
  const env = {
    ...process.env,
    HOME: freshHome,
    TMPDIR: path.join(freshHome, ".cache", "tmp"),
    PATH: `${BROWSER_SHIM_DIR}:${binDir}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
    VS_TEST_SNAP_BIN: fakeSnap,
  };
  delete env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  delete env.VS_BROWSER_ISOLATED;

  assert.equal(fs.existsSync(path.join(freshHome, "snap")), false);
  for (const [modeArgs, prefix] of [[["--remote-debugging-pipe"], SNAP_CDP_PREFIX], [["--version"], SNAP_RUN_PREFIX]]) {
    // Each mode gets its own fresh home so CLI provisioning is not satisfied by the dir CDP created.
    const modeHome = modeArgs[0] === "--remote-debugging-pipe" ? freshHome : mkShortSnapHome("vm12c-");
    const modeCommon = path.join(modeHome, "snap", "chromium_alt", "common");
    let modeEnv = env;
    if (modeHome !== freshHome) {
      const modeBin = path.join(modeHome, "bin");
      fs.mkdirSync(modeBin, { recursive: true });
      fs.writeFileSync(path.join(modeBin, "chromium-browser"), '#!/bin/sh\necho "DIRECT_BYPASS" >&2\nexit 97\nexec snap run chromium_alt "$@"\n', { mode: 0o755 });
      const { fakeSnap: modeSnap } = mkFakeSnapBin(modeHome, `#!/bin/sh
printf 'SNAP_NAME=%s\\n' "$FAKE_SNAP_NAME"
printf 'HOME=%s\\n' "$HOME"
printf 'TMPDIR=%s\\n' "$TMPDIR"
`);
      modeEnv = { ...env, HOME: modeHome, TMPDIR: path.join(modeHome, ".cache", "tmp"), PATH: `${BROWSER_SHIM_DIR}:${modeBin}:/usr/bin:/bin`, VS_TEST_SNAP_BIN: modeSnap };
      assert.equal(fs.existsSync(path.join(modeHome, "snap")), false, "CLI home must start fresh");
    }
    const altCommon = modeCommon;
    const res = spawnSync(shimExe, modeArgs, { env: modeEnv, encoding: "utf8" });
    assert.equal(res.status, 0, `expected fresh-home launch to succeed for ${modeArgs[0]}: ${res.stderr}`);
    assert.ok(!res.stderr.includes("DIRECT_BYPASS"));
    const out = parseEnvOutput(res.stdout);
    assert.equal(out.SNAP_NAME, "chromium_alt");
    assert.ok(out.HOME.startsWith(`${altCommon}/${prefix}`), `expected HOME under ${altCommon}/${prefix}, got ${out.HOME}`);
    assert.ok(out.TMPDIR.startsWith(`${altCommon}/${prefix}`), `expected TMPDIR under ${altCommon}/${prefix}, got ${out.TMPDIR}`);
    assert.equal(fs.lstatSync(altCommon).isSymbolicLink(), false);
    assert.equal(fs.lstatSync(altCommon).isDirectory(), true);
  }
  assert.equal(fs.existsSync(path.join(freshHome, "snap", "chromium")), false, "must NOT stage alternate snap under ~/snap/chromium");

  // 2. Symlinked ~/snap, ~/snap/<snapName>, or ~/snap/<snapName>/common must still fail closed on CDP launch.
  const outsideTarget = mkTmp("vs-s582-shim-out-");
  const symlinkCases = [
    ["symlinked ~/snap", (h) => fs.symlinkSync(outsideTarget, path.join(h, "snap"))],
    ["symlinked ~/snap/chromium_alt", (h) => {
      fs.mkdirSync(path.join(h, "snap"), { recursive: true });
      fs.symlinkSync(outsideTarget, path.join(h, "snap", "chromium_alt"));
    }],
    ["symlinked ~/snap/chromium_alt/common", (h) => {
      fs.mkdirSync(path.join(h, "snap", "chromium_alt"), { recursive: true });
      fs.symlinkSync(outsideTarget, path.join(h, "snap", "chromium_alt", "common"));
    }],
  ];
  for (const [label, setup] of symlinkCases) {
    const symHome = mkShortSnapHome("vsym-");
    const symBin = path.join(symHome, "bin");
    fs.mkdirSync(symBin, { recursive: true });
    fs.writeFileSync(path.join(symBin, "chromium-browser"), '#!/bin/sh\necho "DIRECT_BYPASS" >&2\nexit 97\nexec snap run chromium_alt "$@"\n', { mode: 0o755 });
    setup(symHome);
    const symEnv = {
      ...env,
      HOME: symHome,
      TMPDIR: path.join(symHome, ".cache", "tmp"),
      PATH: `${BROWSER_SHIM_DIR}:${symBin}:/usr/bin:/bin`,
    };
    const res = spawnSync(shimExe, ["--remote-debugging-pipe"], { env: symEnv, encoding: "utf8" });
    assert.equal(res.status, 1, `expected fail-closed for ${label}, stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stderr, /refusing unisolated snap Chromium launch/);
    assert.ok(!res.stderr.includes("DIRECT_BYPASS"));
    assert.deepEqual(fs.readdirSync(outsideTarget), [], `${label}: outside target must remain untouched`);
  }
});

test("M2 (Solid693): CLI shim never falls back to another snap's TMPDIR when own common dir provisioning fails", { skip: process.platform !== "linux" }, () => {
  const shimExe = path.join(BROWSER_SHIM_DIR, "chromium-browser");
  // Use INITIAL_TMPDIR when it sits outside /tmp (so an earlier resolvePlaywright() test mutating
  // process.env.TMPDIR into ~/snap/chromium/common/vs-pw-* cannot contaminate this fixture). When
  // hermetic.mjs places INITIAL_TMPDIR under /tmp, fall back to an existing directory outside /tmp
  // so the control case still exercises the non-/tmp fallback branch in browser-shim-run.mjs.
  const r19Root = path.join(INITIAL_HOME, ".cache", "vs-test-tmp");
  fs.mkdirSync(r19Root, { recursive: true });
  assert.ok(!fs.lstatSync(r19Root).isSymbolicLink(), "R19 root must not be a symlink");
  const r19Real = fs.realpathSync(r19Root);
  for (const bad of ["/tmp", "/var/tmp"]) {
    let badReal;
    try { badReal = fs.realpathSync(bad); } catch (e) { if (e?.code === "ENOENT") continue; throw e; } // image without this dir: nothing to be inside
    const rel = path.relative(badReal, r19Real);
    assert.ok(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel), `R19 root must not resolve inside ${bad}: ${r19Real}`);
  }
  const nonTmpBase = (INITIAL_TMPDIR && fs.existsSync(INITIAL_TMPDIR) && path.relative(r19Real, fs.realpathSync(INITIAL_TMPDIR)).split(path.sep)[0] !== ".." && !path.isAbsolute(path.relative(r19Real, fs.realpathSync(INITIAL_TMPDIR))))
    ? INITIAL_TMPDIR
    : r19Root;
  const baseRel = path.relative(r19Real, fs.realpathSync(nonTmpBase));
  assert.ok(!baseRel.startsWith("..") && !path.isAbsolute(baseRel), `fixture base must sit inside the R19 root, got ${nonTmpBase}`);
  const fakeHome = fs.mkdtempSync(path.join(nonTmpBase, "vs693-"));
  tmpDirs.push(fakeHome);
  const binDir = path.join(fakeHome, "bin");
  const chromRun = path.join(fakeHome, "snap", "chromium", "common", "vs-pw-other");
  const linkToChromRun = path.join(fakeHome, "link-to-chrom-run");
  const visibleTmp = path.join(fakeHome, "visible-tmp");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(chromRun, { recursive: true });
  fs.mkdirSync(visibleTmp, { recursive: true });
  fs.symlinkSync(chromRun, linkToChromRun);
  // Ensure the fixture exercises the non-/tmp fallback branch in browser-shim-run.mjs.
  assert.ok(path.relative("/tmp", visibleTmp).startsWith(".."), "fixture home must be outside /tmp");
  // Break chromium_alt common dir provisioning with a regular file at ~/snap/chromium_alt/common.
  fs.mkdirSync(path.join(fakeHome, "snap", "chromium_alt"), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, "snap", "chromium_alt", "common"), "not-a-dir");

  fs.writeFileSync(path.join(binDir, "chromium-browser"), '#!/bin/sh\necho "DIRECT_BYPASS" >&2\nexit 97\nexec snap run chromium_alt "$@"\n', { mode: 0o755 });
  const { fakeSnap } = mkFakeSnapBin(fakeHome, '#!/bin/sh\nprintf "SNAP_NAME=%s\\nHOME=%s\\nTMPDIR=%s\\n" "$FAKE_SNAP_NAME" "$HOME" "$TMPDIR"\n');
  const baseEnv = {
    ...process.env,
    HOME: fakeHome,
    PATH: `${BROWSER_SHIM_DIR}:${binDir}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
    VS_TEST_SNAP_BIN: fakeSnap,
  };
  delete baseEnv.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
  delete baseEnv.VS_BROWSER_ISOLATED;

  for (const [label, tmpdir] of [["lexical other snap common", chromRun], ["symlink to other snap common", linkToChromRun]]) {
    const res = spawnSync(shimExe, ["--version"], { env: { ...baseEnv, TMPDIR: tmpdir }, encoding: "utf8" });
    assert.equal(res.status, 1, `expected fail-closed for ${label}, stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stderr, /no snap-visible staging directory available/);
    assert.ok(!res.stderr.includes("DIRECT_BYPASS"));
    assert.deepEqual(fs.readdirSync(chromRun), [], `${label}: must not create a stage dir in another snap's common`);
  }

  // Control: a genuine visible dir inside home (not inside another snap's common) still works as fallback staging.
  const ok = spawnSync(shimExe, ["--version"], { env: { ...baseEnv, TMPDIR: visibleTmp }, encoding: "utf8" });
  assert.equal(ok.status, 0, `expected visible TMPDIR fallback to succeed: stderr=${ok.stderr}`);
  const out = Object.fromEntries(ok.stdout.trim().split("\n").map((line) => {
    const idx = line.indexOf("=");
    return [line.slice(0, idx), line.slice(idx + 1)];
  }));
  assert.equal(out.SNAP_NAME, "chromium_alt");
  assert.ok(out.HOME.startsWith(`${visibleTmp}/vs-pw-`), `expected stage dir under ${visibleTmp}, got HOME=${out.HOME}`);
  assert.equal(out.TMPDIR, visibleTmp);
  assert.deepEqual(fs.readdirSync(chromRun), [], "other snap's common remains untouched");
});

test("resolveSnapNameFromBinary uses the wrapper header under a nested snap directory", { skip: process.platform !== "linux" }, () => {
  const fixture = mkTmp("snap-name-");
  const bin = path.join(fixture, "snap", "other-browser", "common", "bin");
  fs.mkdirSync(bin, { recursive: true });
  const wrapper = path.join(bin, "chromium-browser");
  fs.writeFileSync(wrapper, '#!/bin/sh\nexec snap run chromium_alt "$@"\n');
  const symlink = path.join(fixture, "chromium-browser");
  fs.symlinkSync(wrapper, symlink);

  assert.equal(resolveSnapNameFromBinary(wrapper), "chromium_alt");
  assert.equal(resolveSnapNameFromBinary(symlink), "chromium_alt");
});

test("M1 (Solid726): already-isolated CLI shim refuses launch when argument staging is required and no safe staging dir exists", { skip: process.platform !== "linux" }, async (t) => {
  const shimExe = path.join(BROWSER_SHIM_DIR, "chromium-browser");
  // Browser admission can move TMPDIR into a real snap's common dir after hermetic setup.
  const fakeHome = fs.mkdtempSync(path.join(path.dirname(HERMETIC_ENV.VIBESQUAD_HOME), "vs726m1-"));
  tmpDirs.push(fakeHome);
  const binDir = path.join(fakeHome, "bin");
  const chromRun = path.join(fakeHome, "snap", "chromium", "common", "vs-pw-other");
  const linkToChromRun = path.join(fakeHome, "link-to-chrom-run");
  const hiddenProfile = path.join(fakeHome, ".cache", "profile");
  const startedFile = path.join(fakeHome, "browser-started");
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(chromRun, { recursive: true });
  fs.symlinkSync(chromRun, linkToChromRun);
  // Make chromium_alt's own common dir unavailable (regular file instead of dir).
  fs.mkdirSync(path.join(fakeHome, "snap", "chromium_alt"), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, "snap", "chromium_alt", "common"), "not-a-dir");

  fs.writeFileSync(
    path.join(binDir, "chromium-browser"),
    `#!/bin/sh
echo "started:$*" > ${JSON.stringify(startedFile)}
exit 0
exec snap run chromium_alt "$@"
`,
    { mode: 0o755 },
  );
  const { fakeSnap } = mkFakeSnapBin(fakeHome, '#!/bin/sh\necho "SNAP_STARTED" >&2\nexit 0\n');
  const env = {
    ...process.env,
    HOME: fakeHome,
    TMPDIR: linkToChromRun,
    PATH: `${BROWSER_SHIM_DIR}:${binDir}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
    VS_TEST_SNAP_BIN: fakeSnap,
    VS_BROWSER_ISOLATED: "1",
  };
  delete env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;

  const slotsDir = path.join(fakeHome, "browser-slots");
  const slotOptions = {
    env: { VS_BROWSER_SLOTS: "1", VS_BROWSER_SLOTS_DIR: slotsDir },
    waitMs: 0,
    throwOnTimeout: true,
  };
  const slot = await acquireBrowserSlot(slotOptions);
  t.after(() => {
    slot.release();
    assert.deepEqual(fs.readdirSync(slotsDir), [], "admission must leave no locks behind");
  });
  assert.equal(slot.slot, 0);
  await assert.rejects(acquireBrowserSlot(slotOptions), /timed out.*browser slot|browser slot.*timed out/i);

  const res = spawnSync(shimExe, [`--user-data-dir=${hiddenProfile}`], { env, encoding: "utf8" });
  assert.equal(res.status, 1, `expected staging refusal with a slot held, stdout=${res.stdout} stderr=${res.stderr}`);
  assert.match(res.stderr, /no snap-visible staging directory available/);
  assert.equal(fs.existsSync(startedFile), false, "browser must not start when argument staging cannot be done");
  assert.deepEqual(fs.readdirSync(chromRun), [], "must not create a stage dir in another snap's common");

  // Control: already-isolated launch requiring no argument staging behaves as before.
  const noStage = spawnSync(shimExe, ["--version"], { env, encoding: "utf8" });
  assert.equal(noStage.status, 0, `expected no-staging isolated launch to succeed: stderr=${noStage.stderr}`);
  assert.equal(fs.existsSync(startedFile), true, "no-staging isolated launch should invoke the browser");
  assert.deepEqual(fs.readdirSync(chromRun), [], "other snap's common remains untouched");
  assert.deepEqual(fs.readdirSync(slotsDir), ["slot-0.lock"], "the original admission remains held");
});
