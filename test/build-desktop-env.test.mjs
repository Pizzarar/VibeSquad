import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { appendPathEntry, detachUpdaterKeyPassword, updaterKeyChildEnvs, withoutUpdaterKeyPassword } from "../server/secrets.mjs";
import { TRACKED_ENTRIES } from "../server/sync-runtime.mjs";
import {
  desktopBuildPaths,
  displayBuildPath,
  formatCopiedInstallerLog,
  formatPinnedCaLog,
  formatSigningKeyLog,
  isMainModule,
  killTargetVibeSquadProcesses,
  listTargetVibeSquadPids,
  resolveCargoTargetDir,
  selectTargetVibeSquadPids,
  stageBuiltinSkills,
  stageRuntimeScripts,
} from "../server/build-desktop.mjs";

// Regression from bf4633ad: build-desktop's env snapshot is a plain object, so on win32 `env.PATH` missed the OS "Path"
// key and children got Path (real) + PATH (";<cargo bin>"): `spawnSync cmd.exe ENOENT` at step 1/4.
const PW = "TAURI_SIGNING_PRIVATE_KEY_PASSWORD";
const CARGO = "C:\\Users\\me\\.cargo\\bin";
const pathKeys = (env) => Object.keys(env).filter((k) => k.toUpperCase() === "PATH");
const pwKeys = (env) => Object.keys(env).filter((k) => k.toUpperCase() === PW);

describe("build-desktop child env PATH (win32 Path survives the updater-key detach)", () => {
  test("win32-shaped env: one PATH key with original + cargo bin, no password key in the child env", () => {
    const live = { Path: "C:\\a;C:\\Windows\\System32", ComSpec: "C:\\Windows\\system32\\cmd.exe", [PW]: "pw" };
    const inherited = detachUpdaterKeyPassword(live);
    const baseEnv = appendPathEntry(inherited, CARGO, { platform: "win32" });
    const env = withoutUpdaterKeyPassword(baseEnv);
    assert.deepEqual(pathKeys(env), ["PATH"]);
    assert.equal(env.PATH, `C:\\a;C:\\Windows\\System32;${CARGO}`);
    assert.deepEqual(pwKeys(env), []);
    assert.equal(env.ComSpec, live.ComSpec);
    // baseEnv still holds the password (only tauri build / signer get it), and those children see the same single PATH
    assert.equal(baseEnv[PW], "pw");
    const { tauri, signer } = updaterKeyChildEnvs(baseEnv, { keyPath: "C:\\k\\key", read: () => null });
    for (const child of [tauri, signer]) {
      assert.deepEqual(pathKeys(child), ["PATH"]);
      assert.equal(child.PATH, env.PATH);
      assert.deepEqual(pwKeys(child), [PW]);
    }
  });

  test("win32: every case variant goes; the first non-empty one is the original; input untouched", () => {
    const input = { Path: "C:\\a", path: "C:\\b", PATH: "" };
    const out = appendPathEntry(input, CARGO, { platform: "win32" });
    assert.deepEqual(pathKeys(out), ["PATH"]);
    assert.equal(out.PATH, `C:\\a;${CARGO}`);
    assert.deepEqual(input, { Path: "C:\\a", path: "C:\\b", PATH: "" });
    assert.deepEqual(appendPathEntry({}, CARGO, { platform: "win32" }), { PATH: CARGO });
  });

  test("POSIX: exact PATH key only, joined with ':' (path.delimiter), other keys untouched", () => {
    const out = appendPathEntry({ PATH: "/usr/local/bin:/usr/bin", Path: "odd", HOME: "/h" }, "/h/.cargo/bin", { platform: "linux" });
    assert.equal(out.PATH, "/usr/local/bin:/usr/bin:/h/.cargo/bin");
    assert.equal(out.Path, "odd");
    assert.equal(out.HOME, "/h");
    assert.deepEqual(appendPathEntry({}, "/c", { platform: "darwin" }), { PATH: "/c" });
  });

  test("idea-1236 win32: no empty segment from a trailing ';', and no duplicate when the dir is already on Path", () => {
    assert.equal(appendPathEntry({ Path: "C:\\a;C:\\b;" }, CARGO, { platform: "win32" }).PATH, `C:\\a;C:\\b;${CARGO}`);
    assert.equal(appendPathEntry({ Path: "C:\\a;;;" }, CARGO, { platform: "win32" }).PATH, `C:\\a;${CARGO}`);
    assert.equal(appendPathEntry({ Path: ";" }, CARGO, { platform: "win32" }).PATH, CARGO);
    // already present: case-insensitive, trailing backslash ignored; Path keeps its order, still folded to one PATH key
    for (const seg of [CARGO, CARGO.toUpperCase(), CARGO.toLowerCase(), `${CARGO}\\`, CARGO.replace("C:", "c:")]) {
      const out = appendPathEntry({ Path: `C:\\a;${seg};C:\\b;` }, CARGO, { platform: "win32" });
      assert.deepEqual(pathKeys(out), ["PATH"]);
      assert.equal(out.PATH, `C:\\a;${seg};C:\\b`);
    }
    // an empty dir appends nothing (no trailing ';')
    assert.equal(appendPathEntry({ Path: "C:\\a" }, "", { platform: "win32" }).PATH, "C:\\a");
    for (const p of ["C:\\a;C:\\b;", "C:\\a;;", ";"]) assert.ok(!appendPathEntry({ Path: p }, CARGO, { platform: "win32" }).PATH.split(";").includes(""), p);
  });

  test("idea-1236 POSIX: same rules, case-sensitive", () => {
    assert.equal(appendPathEntry({ PATH: "/usr/bin:" }, "/c", { platform: "linux" }).PATH, "/usr/bin:/c");
    assert.equal(appendPathEntry({ PATH: "/usr/bin:/c/:/bin" }, "/c", { platform: "linux" }).PATH, "/usr/bin:/c/:/bin");
    assert.equal(appendPathEntry({ PATH: "/usr/bin:/C" }, "/c", { platform: "linux" }).PATH, "/usr/bin:/C:/c");
  });

  test("build-desktop.mjs builds baseEnv with appendPathEntry, not a literal PATH override", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "server", "build-desktop.mjs"), "utf8");
    assert.match(src, /const baseEnv = appendPathEntry\(inheritedEnv, cargoBin\);/);
    assert.doesNotMatch(src, /\bPATH:\s*`/);
  });
});

describe("build-desktop.mjs path logging (idea-1240: no absolute host paths in logs)", () => {
  test("displayBuildPath returns repo-relative path inside root and basename outside root (win32 + POSIX)", () => {
    const winRoot = "C:\\Users\\tester\\projects\\VibeSquad";
    assert.equal(displayBuildPath("C:\\Users\\tester\\projects\\VibeSquad\\src-tauri\\certs\\vibesquad-ca.crt", winRoot, { platform: "win32" }), "src-tauri/certs/vibesquad-ca.crt");
    assert.equal(displayBuildPath("C:\\Users\\tester\\projects\\VibeSquad\\dist-desktop\\VibeSquad-setup.exe", winRoot, { platform: "win32" }), "dist-desktop/VibeSquad-setup.exe");
    assert.equal(displayBuildPath("C:\\Users\\tester\\.tauri\\vibesquad-updater.key", winRoot, { platform: "win32" }), "vibesquad-updater.key");
    assert.equal(displayBuildPath("C:\\Users\\tester\\.vibesquad\\tls\\ca.crt", winRoot, { platform: "win32" }), "ca.crt");
    assert.equal(displayBuildPath("D:\\keys\\vibesquad-updater.key", winRoot, { platform: "win32" }), "vibesquad-updater.key");
    assert.equal(displayBuildPath("C:\\Users\\tester\\projects\\VibeSquad-other\\file.txt", winRoot, { platform: "win32" }), "file.txt");

    const posixRoot = "/home/tester/projects/VibeSquad";
    assert.equal(displayBuildPath("/home/tester/projects/VibeSquad/dist-desktop/VibeSquad-setup.exe", posixRoot, { platform: "linux" }), "dist-desktop/VibeSquad-setup.exe");
    assert.equal(displayBuildPath("/home/tester/.vibesquad/tls/ca.crt", posixRoot, { platform: "linux" }), "ca.crt");
    assert.equal(displayBuildPath("", posixRoot, { platform: "linux" }), "");
  });

  test("build-desktop.mjs never logs raw absolute path variables (CA, signing key, installer)", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "server", "build-desktop.mjs"), "utf8");
    const logLines = src.split("\n").filter((l) => /console\.(log|warn|error)\(/.test(l));
    assert.ok(logLines.length >= 10, "expected console.log lines in build-desktop.mjs");
    for (const line of logLines) {
      assert.doesNotMatch(
        line,
        /\$\{[^}]*(?:Path|Dir|Ca|Installer|Src|File|Exe|Root|homedir|tlsDir|(?<!\.)\b(?:join|resolve)\()[^}]*\}/,
        `raw path expression logged: ${line.trim()}`,
      );
    }
    assert.match(src, /console\.log\(formatPinnedCaLog\(srcCa, destCa\)\)/);
    assert.match(src, /console\.log\(formatSigningKeyLog\(signingKeyPath\)\)/);
    assert.match(src, /console\.log\(formatCopiedInstallerLog\(srcInstaller, destInstaller, sizeMb\)\)/);
    assert.match(src, /Node's bundled npm not found at \$\{displayBuildPath\(npmSrc\)\}/);
  });

  test("log capture harness: emitted CA, signing-key, and installer copy log lines contain 0 absolute paths", () => {
    const absPathRe = /(?:[A-Za-z]:[\\/]|\\\\|(?:^|\s)\/(?:home|Users|tmp|var|etc|opt|mnt)\b|tester)/i;
    const winRoot = "C:\\Users\\tester\\projects\\VibeSquad";
    const posixRoot = "/home/tester/projects/VibeSquad";
    const captured = [];
    const origLog = console.log;
    console.log = (...args) => captured.push(args.join(" "));
    try {
      console.log(formatPinnedCaLog("C:\\Users\\tester\\.vibesquad\\tls\\ca.crt", `${winRoot}\\src-tauri\\certs\\vibesquad-ca.crt`, winRoot, { platform: "win32" }));
      console.log(formatSigningKeyLog("C:\\Users\\tester\\.tauri\\vibesquad-updater.key", winRoot, { platform: "win32" }));
      console.log(formatSigningKeyLog("D:\\vault\\vibesquad-updater.key", winRoot, { platform: "win32" }));
      console.log(
        formatCopiedInstallerLog(
          `${winRoot}\\src-tauri\\target\\release\\bundle\\nsis\\VibeSquad_0.4.0_x64-setup.exe`,
          `${winRoot}\\dist-desktop\\VibeSquad-setup.exe`,
          "33.82",
          winRoot,
          { platform: "win32" },
        ),
      );
      console.log(formatPinnedCaLog("/home/tester/.vibesquad/tls/ca.crt", `${posixRoot}/src-tauri/certs/vibesquad-ca.crt`, posixRoot, { platform: "linux" }));
      console.log(formatSigningKeyLog("/home/tester/.tauri/vibesquad-updater.key", posixRoot, { platform: "linux" }));
      console.log(
        formatCopiedInstallerLog(
          `${posixRoot}/src-tauri/target/release/bundle/nsis/VibeSquad_0.4.0_x64-setup.exe`,
          `${posixRoot}/dist-desktop/VibeSquad-setup.exe`,
          "33.82",
          posixRoot,
          { platform: "linux" },
        ),
      );
    } finally {
      console.log = origLog;
    }
    assert.equal(captured.length, 7);
    const hits = captured.filter((line) => absPathRe.test(line));
    assert.deepEqual(hits, []);
    assert.equal(captured[0], "[build:desktop] 0/3 Synced pinned Root CA ca.crt -> src-tauri/certs/vibesquad-ca.crt");
    assert.equal(captured[1], "[build:desktop] Using Tauri updater signing key vibesquad-updater.key");
    assert.equal(captured[3], "[build:desktop] 4/4 Copied src-tauri/target/release/bundle/nsis/VibeSquad_0.4.0_x64-setup.exe -> dist-desktop/VibeSquad-setup.exe (33.82 MB)");
  });

  test("isMainModule: resolves symlinks/junctions so a symlinked invocation executes instead of exiting silently", () => {
    const tmp = mkdtempSync(join(tmpdir(), "vs-build-desktop-symlink-"));
    try {
      const repoRoot = join(import.meta.dirname, "..");
      const realBuildDesktop = join(repoRoot, "server", "build-desktop.mjs");
      const linkRepo = join(tmp, "repo-link");
      symlinkSync(repoRoot, linkRepo, process.platform === "win32" ? "junction" : "dir");
      const linkedBuildDesktop = join(linkRepo, "server", "build-desktop.mjs");
      assert.equal(isMainModule(linkedBuildDesktop, pathToFileURL(realBuildDesktop).href), true);
      assert.equal(isMainModule(join(repoRoot, "server", "secrets.mjs"), pathToFileURL(realBuildDesktop).href), false);
      assert.equal(isMainModule(undefined, pathToFileURL(realBuildDesktop).href), false);

      // Run a real child Node process via a symlinked directory path to confirm process.argv[1] matches import.meta.url
      const realProbeDir = join(tmp, "real-probe");
      const linkProbeDir = join(tmp, "link-probe");
      mkdirSync(realProbeDir, { recursive: true });
      const probePath = join(realProbeDir, "probe.mjs");
      writeFileSync(
        probePath,
        `import { isMainModule } from ${JSON.stringify(pathToFileURL(realBuildDesktop).href)};\nconsole.log(JSON.stringify({ isMain: isMainModule(process.argv[1], import.meta.url) }));\n`,
      );
      symlinkSync(realProbeDir, linkProbeDir, process.platform === "win32" ? "junction" : "dir");
      const out = execFileSync(process.execPath, [join(linkProbeDir, "probe.mjs")], { encoding: "utf8" }).trim();
      assert.deepEqual(JSON.parse(out), { isMain: true });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("build-desktop.mjs scoped taskkill guard (idea-1245)", () => {
  const TARGET = "C:\\Users\\tester\\projects\\VibeSquad\\src-tauri\\target";

  test("selectTargetVibeSquadPids picks only executables strictly under this checkout's src-tauri/target", () => {
    const procs = [
      { ProcessId: 101, ExecutablePath: "C:\\Users\\tester\\AppData\\Local\\VibeSquad\\VibeSquad.exe" },
      { ProcessId: 102, ExecutablePath: "C:\\Program Files\\VibeSquad\\VibeSquad.exe" },
      { ProcessId: 103, ExecutablePath: "C:\\Users\\tester\\projects\\VibeSquad\\src-tauri\\target-other\\VibeSquad.exe" },
      { ProcessId: 104, ExecutablePath: "C:\\Users\\tester\\projects\\OtherCheckout\\src-tauri\\target\\release\\VibeSquad.exe" },
      { ProcessId: 105, ExecutablePath: null },
      { ProcessId: 201, ExecutablePath: "C:\\Users\\tester\\projects\\VibeSquad\\src-tauri\\target\\release\\VibeSquad.exe" },
      { ProcessId: 202, ExecutablePath: "c:/users/tester/projects/vibesquad/src-tauri/target/debug/VibeSquad.exe" },
      { ProcessId: 203, ExecutablePath: "\\\\?\\C:\\Users\\tester\\projects\\VibeSquad\\src-tauri\\target\\release\\VibeSquad.exe" },
      { ProcessId: 201, ExecutablePath: "C:\\Users\\tester\\projects\\VibeSquad\\src-tauri\\target\\release\\VibeSquad.exe" }, // dup
      { ProcessId: 0, ExecutablePath: "C:\\Users\\tester\\projects\\VibeSquad\\src-tauri\\target\\release\\VibeSquad.exe" },
    ];
    assert.deepEqual(selectTargetVibeSquadPids(procs, TARGET), [201, 202, 203]);
    // bare drive root is refused so a misconfigured targetDir can never match everything on C:\
    assert.deepEqual(selectTargetVibeSquadPids(procs, "C:\\"), []);
  });

  test("killTargetVibeSquadProcesses kills only target-dir PIDs via /PID (never /IM), and does nothing when none match", () => {
    const calls = [];
    const env = { PATH: "C:\\Windows" };
    const run = (file, args, opts) => {
      calls.push({ file, args, env: opts.env });
      if (file === "powershell.exe") {
        return JSON.stringify([
          { ProcessId: 101, ExecutablePath: "C:\\Users\\tester\\AppData\\Local\\VibeSquad\\VibeSquad.exe" },
          { ProcessId: 301, ExecutablePath: `${TARGET}\\release\\VibeSquad.exe` },
        ]);
      }
      return "";
    };
    const killed = killTargetVibeSquadProcesses(TARGET, { env, run, platform: "win32" });
    assert.deepEqual(killed, [301]);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].file, "powershell.exe");
    assert.equal(calls[1].file, "taskkill");
    assert.deepEqual(calls[1].args, ["/F", "/PID", "301"]);
    assert.equal(calls[1].env, env);

    // Installed-only process: no taskkill invoked at all
    const installedOnlyCalls = [];
    const installedKilled = killTargetVibeSquadProcesses(TARGET, {
      env,
      platform: "win32",
      run: (file, args) => {
        installedOnlyCalls.push({ file, args });
        return JSON.stringify({ ProcessId: 101, ExecutablePath: "C:\\Users\\tester\\AppData\\Local\\VibeSquad\\VibeSquad.exe" }); // PS 5.1 single-object JSON
      },
    });
    assert.deepEqual(installedKilled, []);
    assert.equal(installedOnlyCalls.length, 1);
    assert.equal(installedOnlyCalls[0].file, "powershell.exe");
  });

  test("listTargetVibeSquadPids handles PS 5.1 single-object JSON, empty/null output, errors, and non-win32", () => {
    const single = listTargetVibeSquadPids(TARGET, {
      platform: "win32",
      run: () => JSON.stringify({ ProcessId: 404, ExecutablePath: `${TARGET}\\release\\VibeSquad.exe` }),
    });
    assert.deepEqual(single, [404]);
    assert.deepEqual(listTargetVibeSquadPids(TARGET, { platform: "win32", run: () => "" }), []);
    assert.deepEqual(listTargetVibeSquadPids(TARGET, { platform: "win32", run: () => "null" }), []);
    assert.deepEqual(listTargetVibeSquadPids(TARGET, { platform: "win32", run: () => "not-json" }), []);
    assert.deepEqual(
      listTargetVibeSquadPids(TARGET, {
        platform: "win32",
        run: () => {
          throw new Error("cim unavailable");
        },
      }),
      [],
    );
    let ranOnLinux = false;
    assert.deepEqual(
      killTargetVibeSquadProcesses(TARGET, {
        platform: "linux",
        run: () => {
          ranOnLinux = true;
          return "";
        },
      }),
      [],
    );
    assert.equal(ranOnLinux, false);
  });

  test("build-desktop.mjs never runs blanket taskkill /IM VibeSquad.exe", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "server", "build-desktop.mjs"), "utf8");
    assert.doesNotMatch(src, /"\/IM",\s*"VibeSquad\.exe"/);
    assert.match(src, /killTargetVibeSquadProcesses\(targetDirs,\s*\{\s*env\s*\}\)/);
  });
});

describe("build-desktop.mjs runtime scripts staging (idea-3760)", () => {
  test("stageRuntimeScripts copies every scripts/ entry in TRACKED_ENTRIES including scripts/remote/gui-wrapper.ps1", () => {
    const repoRoot = join(import.meta.dirname, "..");
    const dest = mkdtempSync(join(tmpdir(), "vs-build-desktop-scripts-"));
    try {
      const staged = stageRuntimeScripts(repoRoot, dest);
      const expected = TRACKED_ENTRIES.filter((e) => e.startsWith("scripts/"));
      assert.deepEqual(staged, expected);
      assert.ok(staged.includes("scripts/remote/gui-wrapper.ps1"));
      for (const rel of expected) {
        assert.equal(existsSync(join(dest, rel)), true, `expected ${rel} in staged runtime`);
      }
      assert.equal(
        readFileSync(join(dest, "scripts", "remote", "gui-wrapper.ps1"), "utf8"),
        readFileSync(join(repoRoot, "scripts", "remote", "gui-wrapper.ps1"), "utf8"),
      );
    } finally {
      rmSync(dest, { recursive: true, force: true });
    }
    const src = readFileSync(join(repoRoot, "server", "build-desktop.mjs"), "utf8");
    assert.match(src, /\bstageRuntimeScripts\(rootDir,\s*runtimeDir\)/);
  });
});

describe("build-desktop.mjs CARGO_TARGET_DIR support (idea-3755)", () => {
  test("resolveCargoTargetDir and desktopBuildPaths honor CARGO_TARGET_DIR (win32 case-insensitive, relative to src-tauri)", () => {
    const winRoot = "C:\\Users\\tester\\vs-cache\\proj\\clone";
    const winDefault = desktopBuildPaths(winRoot, {}, { platform: "win32" });
    assert.equal(winDefault.targetDir, "C:\\Users\\tester\\vs-cache\\proj\\clone\\src-tauri\\target");
    assert.equal(winDefault.appExe, "C:\\Users\\tester\\vs-cache\\proj\\clone\\src-tauri\\target\\release\\VibeSquad.exe");
    assert.equal(winDefault.nsisDir, "C:\\Users\\tester\\vs-cache\\proj\\clone\\src-tauri\\target\\release\\bundle\\nsis");

    const winCustom = desktopBuildPaths(winRoot, { cargo_target_dir: "C:\\Users\\tester\\vs-cache\\proj\\cargo-target" }, { platform: "win32" });
    assert.equal(winCustom.targetDir, "C:\\Users\\tester\\vs-cache\\proj\\cargo-target");
    assert.equal(winCustom.appExe, "C:\\Users\\tester\\vs-cache\\proj\\cargo-target\\release\\VibeSquad.exe");
    assert.equal(winCustom.nsisDir, "C:\\Users\\tester\\vs-cache\\proj\\cargo-target\\release\\bundle\\nsis");

    const posixRoot = "/home/tester/vs-cache/proj/clone";
    assert.equal(resolveCargoTargetDir(posixRoot, { CARGO_TARGET_DIR: "/home/tester/shared-target" }, { platform: "linux" }), "/home/tester/shared-target");
    assert.equal(resolveCargoTargetDir(posixRoot, { CARGO_TARGET_DIR: "custom-target" }, { platform: "linux" }), "/home/tester/vs-cache/proj/clone/src-tauri/custom-target");
    assert.equal(resolveCargoTargetDir(posixRoot, { cargo_target_dir: "/ignored-on-posix" }, { platform: "linux" }), "/home/tester/vs-cache/proj/clone/src-tauri/target");
    assert.equal(resolveCargoTargetDir(posixRoot, { CARGO_TARGET_DIR: "   " }, { platform: "linux" }), "/home/tester/vs-cache/proj/clone/src-tauri/target");
  });

  test("build-desktop.mjs derives targetDirs, appExe, and nsisDir from resolveCargoTargetDir / desktopBuildPaths", () => {
    const src = readFileSync(join(import.meta.dirname, "..", "server", "build-desktop.mjs"), "utf8");
    assert.match(src, /const cargoTargetDir = resolveCargoTargetDir\(rootDir, baseEnv\);/);
    assert.match(src, /const \{ appExe, nsisDir \} = desktopBuildPaths\(rootDir, env\);/);
    assert.doesNotMatch(src, /join\(rootDir,\s*"src-tauri",\s*"target",\s*"release"/);
  });
});

describe("build-desktop.mjs stageBuiltinSkills non-git / git-failure fallback (idea-3099)", () => {
  test("falls back to confined .md files without throwing when .git exists but git ls-files fails", () => {
    const tmp = mkdtempSync(join(tmpdir(), "vs-skills-gitfail-"));
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...args) => warns.push(args.join(" "));
    try {
      const srcRoot = join(tmp, "src");
      const destRuntime = join(tmp, "runtime");
      mkdirSync(join(srcRoot, "docs", "skills"), { recursive: true });
      writeFileSync(join(srcRoot, ".git"), "gitdir: /nonexistent/broken-gitdir\n");
      writeFileSync(join(srcRoot, "docs", "skills", "fallback.md"), "# Fallback\n");
      writeFileSync(join(srcRoot, "docs", "skills", "ignore.txt"), "not md\n");
      const staged = stageBuiltinSkills(srcRoot, destRuntime);
      assert.deepEqual(staged, ["fallback.md"]);
      assert.equal(existsSync(join(destRuntime, "docs", "skills", "fallback.md")), true);
      assert.equal(existsSync(join(destRuntime, "docs", "skills", "ignore.txt")), false);
      assert.ok(warns.some((w) => /git ls-files failed/i.test(w)), `expected fallback warning, got: ${JSON.stringify(warns)}`);
    } finally {
      console.warn = origWarn;
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
