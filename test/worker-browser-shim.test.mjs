import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BROWSER_SHIM_MARKER,
  findRealBrowser,
  isBrowserShim,
  isSnapHiddenPath,
  stageSnapArgs,
  workerBrowserEnv,
} from "../runner/browser-env.mjs";
import { GIT_SHIM_DIR } from "../runner/git-guard.mjs";
import { agentEnv } from "../runner/runner.mjs";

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

test("workerBrowserEnv sets durable PLAYWRIGHT_DIR and snap-safe shim without overwriting caller values", () => {
  const home = mkTmp("vs-wbe-");
  const durable = path.join(home, ".vibesquad", "tools", "playwright", "node_modules");
  fs.mkdirSync(path.join(durable, "playwright-core"), { recursive: true });
  fs.writeFileSync(path.join(durable, "playwright-core", "package.json"), "{}");
  const shimDir = path.join(home, "git-shim");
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

  // Non-snap browser returns the real executable directly.
  const elfBin = path.join(home, "elf-bin");
  fs.mkdirSync(elfBin, { recursive: true });
  const chrome = path.join(elfBin, "google-chrome");
  fs.writeFileSync(chrome, "\x7fELF", { mode: 0o755 });
  const nonSnap = workerBrowserEnv({ HOME: home, PATH: elfBin }, { home, platform: "linux", shimDir });
  assert.equal(nonSnap.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, chrome);

  // Caller overrides are never overwritten.
  const custom = workerBrowserEnv(
    { HOME: home, PATH: realBin, PLAYWRIGHT_DIR: "/custom/pw", PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: "/custom/chrome" },
    { home, platform: "linux", shimDir },
  );
  assert.deepEqual(custom, {});
});

test("browser shim CLI mode stages --screenshot under ~/.vibesquad, copies back, and cleans up", { skip: process.platform !== "linux" }, () => {
  // Keep fake home short so <home>/snap/chromium/common stays within SNAP_COMMON_MAX_LEN (49 bytes).
  const fakeHome = fs.mkdtempSync("/tmp/vsh-");
  tmpDirs.push(fakeHome);
  const common = path.join(fakeHome, "snap", "chromium", "common");
  const realBin = path.join(fakeHome, "bin");
  const workDir = path.join(fakeHome, ".vibesquad", "worktrees", "u1");
  fs.mkdirSync(common, { recursive: true });
  fs.mkdirSync(realBin, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  // Fake snap browser: asserts TMPDIR & --screenshot & --user-data-dir are NOT under hidden $HOME, then writes the PNG.
  const fakeSnap = path.join(realBin, "chromium-browser");
  fs.writeFileSync(fakeSnap, `#!/bin/sh
# marker for isSnapBrowser: /snap/bin/chromium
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
if [ -n "$shot" ] && [ -z "$FAIL_EMPTY_SHOT" ]; then
  printf 'PNGDATA' > "$shot"
fi
exit 0
`, { mode: 0o755 });

  const shimExe = path.join(GIT_SHIM_DIR, "chromium-browser");
  const destShot = path.join(workDir, "shots", "ui.png");
  const baseEnv = {
    ...process.env,
    HOME: fakeHome,
    TMPDIR: path.join(fakeHome, ".cache", "vibesquad-tmp"),
    PATH: `${GIT_SHIM_DIR}:${realBin}:/usr/bin:/bin`,
    VS_GIT_GUARD_NODE: process.execPath,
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
});

test("browser shim CDP pipe mode rewrites hidden --user-data-dir and TMPDIR and preserves spaces", { skip: process.platform !== "linux" }, () => {
  const fakeHome = fs.mkdtempSync("/tmp/vsp-");
  tmpDirs.push(fakeHome);
  const common = path.join(fakeHome, "snap", "chromium", "common");
  const realBin = path.join(fakeHome, "bin");
  fs.mkdirSync(common, { recursive: true });
  fs.mkdirSync(realBin, { recursive: true });

  const fakeSnap = path.join(realBin, "chromium-browser");
  fs.writeFileSync(fakeSnap, `#!/bin/sh
# marker for isSnapBrowser: /snap/bin/chromium
printf 'TMPDIR=%s\\n' "$TMPDIR"
for a in "$@"; do
  printf 'ARG=%s\\n' "$a"
done
`, { mode: 0o755 });

  const shimExe = path.join(GIT_SHIM_DIR, "chromium-browser");
  const env = {
    ...process.env,
    HOME: fakeHome,
    TMPDIR: path.join(fakeHome, ".cache", "vibesquad-tmp"),
    PATH: `${GIT_SHIM_DIR}:${realBin}:/usr/bin:/bin`,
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
  const uddLine = lines.find((l) => l.startsWith("ARG=--user-data-dir="));
  assert.ok(tmpLine.startsWith(`TMPDIR=${common}/vs-pw-`), tmpLine);
  assert.ok(uddLine.startsWith(`ARG=--user-data-dir=${common}/vs-pw-`), uddLine);
  assert.ok(lines.includes("ARG=--window-name=hello world"), "argument with spaces preserved");
});

test("agentEnv provides worker browser defaults without affecting leads", { skip: process.platform !== "linux" }, () => {
  const fakeHome = mkTmp("vs-ae-");
  const realBin = path.join(fakeHome, "bin");
  fs.mkdirSync(realBin, { recursive: true });
  fs.writeFileSync(path.join(realBin, "chromium-browser"), "#!/bin/sh\nexec /snap/bin/chromium \"$@\"\n", { mode: 0o755 });
  const base = { HOME: fakeHome, PATH: realBin };
  const w = agentEnv("rn-w1", { role: "worker" }, base);
  assert.equal(w.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, path.join(GIT_SHIM_DIR, "chromium-browser"));
  const l = agentEnv("rn-l1", { role: "lead" }, base);
  assert.equal(l.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH, undefined);
});
