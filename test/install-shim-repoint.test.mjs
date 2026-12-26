import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, describe, it } from "node:test";

import { installVsShim, resolveMainCheckout } from "../cli/vs.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
function detachLinks(root) {
  const links = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      const st = lstatSync(p);
      if (st.isSymbolicLink()) links.push(p);
      else if (st.isDirectory()) walk(p);
    }
  };
  walk(root);
  for (const p of links) {
    try { unlinkSync(p); } catch { rmdirSync(p); }
    let still = true;
    try { lstatSync(p); } catch (e) { if (e?.code === "ENOENT") still = false; }
    if (still) return false;
  }
  return true;
}

const dirs = [];
after(() => {
  for (const d of dirs) {
    try {
      if (!detachLinks(d)) continue;
      rmSync(d, { recursive: true, force: true });
    } catch {}
  }
});

function makeTemp(prefix = "vs-shim-repoint-") {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function makeFakeCheckout(root, name) {
  const dir = join(root, name);
  const script = join(dir, "cli", "vs.mjs");
  mkdirSync(join(dir, "cli"), { recursive: true });
  writeFileSync(script, "// fake vs cli\n", "utf8");
  return { dir, script };
}

function makeSandbox() {
  const root = makeTemp();
  const home = join(root, "home");
  const baseHome = join(home, ".vibesquad");
  const binDir = join(home, ".local", "bin");
  mkdirSync(binDir, { recursive: true });
  mkdirSync(baseHome, { recursive: true });
  return { root, home, baseHome, binDir };
}

function withEnv(overrides, fn) {
  const saved = {};
  for (const k of Object.keys(overrides)) {
    saved[k] = process.env[k];
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(overrides)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

describe("installVsShim startup repoint guard (idea-3890)", () => {
  it("clone start-up (repoint: false) leaves a working POSIX shim pointing elsewhere untouched byte-for-byte", () => {
    const sb = makeSandbox();
    const live = makeFakeCheckout(sb.root, "live-runtime");
    const clone = makeFakeCheckout(sb.root, "other-clone");
    const shPath = join(sb.binDir, "vs");
    const original = [
      "#!/bin/sh",
      `if [ -f "${live.script}" ]; then`,
      `  exec node "${live.script}" "$@"`,
      "else",
      '  exec node "$HOME/.vibesquad/runtime/cli/vs.mjs" "$@"',
      "fi",
      "",
    ].join("\n");
    writeFileSync(shPath, original, { encoding: "utf8", mode: 0o755 });

    const res = withEnv({ HOME: sb.home, USERPROFILE: sb.home, VIBESQUAD_HOME: sb.baseHome }, () =>
      installVsShim({
        binDirs: [sb.binDir],
        baseHome: sb.baseHome,
        targetScript: clone.script,
        repoint: false,
        platform: "linux",
      }),
    );

    assert.equal(readFileSync(shPath, "utf8"), original, "working shim must stay byte-for-byte identical");
    assert.deepEqual(res.files, [], "must not report rewritten files");
    assert.equal(res.skipped?.length, 1, "must report the skipped bin dir");
    assert.match(res.skipped[0].reason, /leaving existing/i);
    assert.equal(existsSync(join(sb.baseHome, "runtime", "cli", "vs.mjs")), false, "must not populate runtimeDir when skipping");
  });

  it("clone start-up (repoint: false) leaves a working symlink pointing elsewhere untouched", () => {
    const sb = makeSandbox();
    const other = makeFakeCheckout(sb.root, "other-install");
    const clone = makeFakeCheckout(sb.root, "other-clone");
    const shPath = join(sb.binDir, "vs");
    symlinkSync(other.script, shPath);

    const res = withEnv({ HOME: sb.home, USERPROFILE: sb.home, VIBESQUAD_HOME: sb.baseHome }, () =>
      installVsShim({
        binDirs: [sb.binDir],
        baseHome: sb.baseHome,
        targetScript: clone.script,
        repoint: false,
        platform: "linux",
      }),
    );

    assert.equal(res.skipped?.length, 1);
    assert.deepEqual(res.files, []);
    assert.equal(readFileSync(shPath, "utf8"), "// fake vs cli\n");
  });

  it("clone start-up (repoint: false) leaves an unrecognized custom wrapper untouched", () => {
    const sb = makeSandbox();
    const clone = makeFakeCheckout(sb.root, "other-clone");
    const shPath = join(sb.binDir, "vs");
    const custom = "#!/bin/sh\necho custom-wrapper\n";
    writeFileSync(shPath, custom, { encoding: "utf8", mode: 0o755 });

    const res = withEnv({ HOME: sb.home, USERPROFILE: sb.home, VIBESQUAD_HOME: sb.baseHome }, () =>
      installVsShim({
        binDirs: [sb.binDir],
        baseHome: sb.baseHome,
        targetScript: clone.script,
        repoint: false,
        platform: "linux",
      }),
    );

    assert.equal(readFileSync(shPath, "utf8"), custom);
    assert.equal(res.skipped?.length, 1);
    assert.deepEqual(res.files, []);
  });

  it("same install (repoint: false) refreshes its own POSIX shim and writes each path once", () => {
    const sb = makeSandbox();
    const runtimeScript = join(sb.baseHome, "runtime", "cli", "vs.mjs");
    mkdirSync(join(sb.baseHome, "runtime", "cli"), { recursive: true });
    writeFileSync(runtimeScript, "// live runtime\n", "utf8");
    const shPath = join(sb.binDir, "vs");
    const repeated = [
      "#!/bin/sh",
      `if [ -f "${runtimeScript}" ]; then`,
      `  exec node "${runtimeScript}" "$@"`,
      `elif [ -f "${runtimeScript}" ]; then`,
      `  exec node "${runtimeScript}" "$@"`,
      `elif [ -f "${runtimeScript}" ]; then`,
      `  exec node "${runtimeScript}" "$@"`,
      "else",
      '  exec node "$HOME/.vibesquad/runtime/cli/vs.mjs" "$@"',
      "fi",
      "",
    ].join("\n");
    writeFileSync(shPath, repeated, { encoding: "utf8", mode: 0o755 });

    const res = withEnv({ HOME: sb.home, USERPROFILE: sb.home, VIBESQUAD_HOME: sb.baseHome }, () =>
      installVsShim({
        binDirs: [sb.binDir],
        baseHome: sb.baseHome,
        targetScript: runtimeScript,
        repoint: false,
        platform: "linux",
      }),
    );

    assert.deepEqual(res.skipped ?? [], []);
    assert.equal(res.files.length, 1);
    const updated = readFileSync(shPath, "utf8");
    assert.ok(updated.includes(`if [ -f "${runtimeScript}" ]; then`));
    // runtimeScript is both primaryScript and fallbackScript here; it must only be emitted once (mainRepoScript is distinct in this worktree).
    assert.equal(updated.split(`"${runtimeScript}"`).length - 1, 2, `expected runtime path in 1 condition + 1 exec line, got:\n${updated}`);
    const branchMatches = updated.match(/(?:^|\n)(?:if|elif) \[ -f /g) ?? [];
    assert.equal(branchMatches.length, 2, `expected unique paths only (runtime + main checkout), got:\n${updated}`);
  });

  it("missing shim (repoint: false) is created for fresh installs on linux, darwin, and win32", () => {
    for (const platform of ["linux", "darwin", "win32"]) {
      const sb = makeSandbox();
      const res = withEnv({ HOME: sb.home, USERPROFILE: sb.home, VIBESQUAD_HOME: sb.baseHome }, () =>
        installVsShim({
          binDirs: [sb.binDir],
          baseHome: sb.baseHome,
          repoint: false,
          force: false,
          platform,
        }),
      );
      assert.deepEqual(res.skipped ?? [], []);
      assert.ok(existsSync(join(sb.binDir, "vs")), `${platform}: vs must be created`);
      if (platform === "win32") {
        assert.ok(existsSync(join(sb.binDir, "vs.cmd")), "win32: vs.cmd must be created");
        assert.ok(existsSync(join(sb.binDir, "vs.ps1")), "win32: vs.ps1 must be created");
      } else {
        assert.equal(existsSync(join(sb.binDir, "vs.cmd")), false);
        assert.equal(existsSync(join(sb.binDir, "vs.ps1")), false);
      }
    }
  });

  it("broken target (repoint: false) is repaired", () => {
    const sb = makeSandbox();
    const deadScript = join(sb.root, "deleted", "cli", "vs.mjs");
    const clone = makeFakeCheckout(sb.root, "new-install");
    const shPath = join(sb.binDir, "vs");
    writeFileSync(
      shPath,
      [
        "#!/bin/sh",
        `if [ -f "${deadScript}" ]; then`,
        `  exec node "${deadScript}" "$@"`,
        "else",
        '  exec node "$HOME/.vibesquad/runtime/cli/vs.mjs" "$@"',
        "fi",
        "",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );

    const res = withEnv({ HOME: sb.home, USERPROFILE: sb.home, VIBESQUAD_HOME: sb.baseHome }, () =>
      installVsShim({
        binDirs: [sb.binDir],
        baseHome: sb.baseHome,
        targetScript: clone.script,
        repoint: false,
        platform: "linux",
      }),
    );

    assert.deepEqual(res.skipped ?? [], []);
    const repaired = readFileSync(shPath, "utf8");
    assert.ok(repaired.includes(`if [ -f "${clone.script}" ]; then`), repaired);
    assert.ok(!repaired.includes(deadScript), repaired);
  });

  it("explicit manual install (default repoint: true) repoints a working shim", () => {
    const sb = makeSandbox();
    const live = makeFakeCheckout(sb.root, "live-runtime");
    const chosen = makeFakeCheckout(sb.root, "chosen-checkout");
    const shPath = join(sb.binDir, "vs");
    writeFileSync(
      shPath,
      [
        "#!/bin/sh",
        `if [ -f "${live.script}" ]; then`,
        `  exec node "${live.script}" "$@"`,
        "fi",
        "",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );

    const res = withEnv({ HOME: sb.home, USERPROFILE: sb.home, VIBESQUAD_HOME: sb.baseHome }, () =>
      installVsShim({
        binDirs: [sb.binDir],
        baseHome: sb.baseHome,
        targetScript: chosen.script,
        platform: "linux",
      }),
    );

    assert.deepEqual(res.skipped ?? [], []);
    const updated = readFileSync(shPath, "utf8");
    assert.ok(updated.includes(`if [ -f "${chosen.script}" ]; then`), updated);
    assert.ok(!updated.includes(live.script), updated);
  });

  it("Windows vs.cmd and vs.ps1: leaves working other install untouched, repairs broken, refreshes same, and deduplicates paths", () => {
    const sb = makeSandbox();
    const live = makeFakeCheckout(sb.root, "win-live");
    const clone = makeFakeCheckout(sb.root, "win-clone");
    const cmdPath = join(sb.binDir, "vs.cmd");
    const ps1Path = join(sb.binDir, "vs.ps1");

    const origCmd = [
      "@echo off",
      "@chcp 65001 >nul 2>nul",
      `if exist "${live.script}" (`,
      `  node "${live.script}" %*`,
      ") else (",
      '  node "%USERPROFILE%\\.vibesquad\\runtime\\cli\\vs.mjs" %*',
      ")",
      "",
    ].join("\r\n");
    const origPs1 = [
      "#!/usr/bin/env pwsh",
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      "$OutputEncoding = [System.Text.Encoding]::UTF8",
      `$primary = "${live.script}"`,
      "if (Test-Path -LiteralPath $primary) {",
      "  & node $primary @args",
      "  exit $LASTEXITCODE",
      "} else {",
      '  & node "$HOME\\.vibesquad\\runtime\\cli\\vs.mjs" @args',
      "  exit $LASTEXITCODE",
      "}",
      "",
    ].join("\n");
    writeFileSync(cmdPath, origCmd, "utf8");
    writeFileSync(ps1Path, origPs1, "utf8");

    // 1. Different clone leaves both untouched byte-for-byte (even though POSIX `vs` is absent, matching NSIS installs).
    const skipRes = withEnv({ HOME: sb.home, USERPROFILE: sb.home, VIBESQUAD_HOME: sb.baseHome }, () =>
      installVsShim({
        binDirs: [sb.binDir],
        baseHome: sb.baseHome,
        targetScript: clone.script,
        repoint: false,
        platform: "win32",
      }),
    );
    assert.equal(skipRes.skipped?.length, 1);
    assert.equal(readFileSync(cmdPath, "utf8"), origCmd);
    assert.equal(readFileSync(ps1Path, "utf8"), origPs1);
    assert.equal(existsSync(join(sb.binDir, "vs")), false, "must not create sibling vs when existing vs.cmd/vs.ps1 point elsewhere");

    // 2. Same install refreshes and keeps UTF-8 preambles and valid syntax without duplicate path branches.
    const sameRes = withEnv({ HOME: sb.home, USERPROFILE: sb.home, VIBESQUAD_HOME: sb.baseHome }, () =>
      installVsShim({
        binDirs: [sb.binDir],
        baseHome: sb.baseHome,
        targetScript: live.script,
        repoint: false,
        platform: "win32",
      }),
    );
    assert.deepEqual(sameRes.skipped ?? [], []);
    const newCmd = readFileSync(cmdPath, "utf8");
    const newPs1 = readFileSync(ps1Path, "utf8");
    assert.ok(newCmd.includes("@chcp 65001"));
    assert.ok(newCmd.includes(`if exist "${live.script}" (`));
    assert.ok(newPs1.includes("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8"));
    assert.ok(newPs1.includes("$OutputEncoding = [System.Text.Encoding]::UTF8"));
    assert.ok(newPs1.includes(`$primary = "${live.script}"`));

    // Deduplication check when primary == main (2-way dedup when fallback differs).
    const mainScript = join(resolveMainCheckout(REPO_ROOT), "cli", "vs.mjs");
    const dedupSb = makeSandbox();
    const fakeRuntime = join(dedupSb.baseHome, "runtime", "cli", "vs.mjs");
    mkdirSync(join(dedupSb.baseHome, "runtime", "cli"), { recursive: true });
    writeFileSync(fakeRuntime, "// rt\n", "utf8");
    const dedupRes = withEnv({ HOME: dedupSb.home, USERPROFILE: dedupSb.home, VIBESQUAD_HOME: dedupSb.baseHome }, () =>
      installVsShim({
        binDirs: [dedupSb.binDir],
        baseHome: dedupSb.baseHome,
        targetScript: mainScript,
        repoint: true,
        platform: "win32",
      }),
    );
    assert.equal(dedupRes.files.length, 3);
    const dedupCmd = readFileSync(join(dedupSb.binDir, "vs.cmd"), "utf8");
    const dedupPs1 = readFileSync(join(dedupSb.binDir, "vs.ps1"), "utf8");
    const dedupSh = readFileSync(join(dedupSb.binDir, "vs"), "utf8");
    const mainPosix = mainScript.replace(/\\/g, "/");
    assert.equal(dedupSh.split(`"${mainPosix}"`).length - 1, 2, `expected main path in 1 condition + 1 exec line, got:\n${dedupSh}`);
    assert.equal(dedupCmd.split(`"${mainScript}"`).length - 1, 2, `expected main path in 1 condition + 1 node line, got:\n${dedupCmd}`);
    assert.equal(dedupPs1.split(`"${mainScript}"`).length - 1, 1, `expected main path assigned once in ps1, got:\n${dedupPs1}`);

    // 3. Broken vs.cmd and vs.ps1 are repaired.
    const brokenSb = makeSandbox();
    const dead = join(brokenSb.root, "gone", "cli", "vs.mjs");
    writeFileSync(join(brokenSb.binDir, "vs.cmd"), `@echo off\r\nif exist "${dead}" (\r\n  node "${dead}" %*\r\n)\r\n`, "utf8");
    writeFileSync(join(brokenSb.binDir, "vs.ps1"), `$primary = "${dead}"\nif (Test-Path -LiteralPath $primary) {\n  & node $primary @args\n}\n`, "utf8");
    const repRes = withEnv({ HOME: brokenSb.home, USERPROFILE: brokenSb.home, VIBESQUAD_HOME: brokenSb.baseHome }, () =>
      installVsShim({
        binDirs: [brokenSb.binDir],
        baseHome: brokenSb.baseHome,
        targetScript: clone.script,
        repoint: false,
        platform: "win32",
      }),
    );
    assert.deepEqual(repRes.skipped ?? [], []);
    assert.ok(readFileSync(join(brokenSb.binDir, "vs.cmd"), "utf8").includes(clone.script));
    assert.ok(readFileSync(join(brokenSb.binDir, "vs.ps1"), "utf8").includes(clone.script));
  });

  it("Windows vs.cmd/vs.ps1 from NSIS installer (with literal Test-Path and chained if exist) are respected", () => {
    const sb = makeSandbox();
    const nsis = makeFakeCheckout(sb.root, "nsis-runtime");
    const clone = makeFakeCheckout(sb.root, "other-clone");
    const cmdPath = join(sb.binDir, "vs.cmd");
    const ps1Path = join(sb.binDir, "vs.ps1");
    const origCmd = [
      "@chcp 65001 >nul 2>nul",
      "@echo off",
      `if exist "${nsis.script}" (`,
      `  node "${nsis.script}" %*`,
      ") else (",
      '  node "%USERPROFILE%\\.vibesquad\\runtime\\cli\\vs.mjs" %*',
      ")",
      "",
    ].join("\r\n");
    const origPs1 = [
      "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
      "$OutputEncoding = [System.Text.Encoding]::UTF8",
      `if (Test-Path -LiteralPath "${nsis.script}") {`,
      `  & node "${nsis.script}" @args`,
      "} else {",
      '  & node "$USERPROFILE\\.vibesquad\\runtime\\cli\\vs.mjs" @args',
      "}",
      "exit $LASTEXITCODE",
      "",
    ].join("\n");
    writeFileSync(cmdPath, origCmd, "utf8");
    writeFileSync(ps1Path, origPs1, "utf8");

    const res = withEnv({ HOME: sb.home, USERPROFILE: sb.home, VIBESQUAD_HOME: sb.baseHome }, () =>
      installVsShim({
        binDirs: [sb.binDir],
        baseHome: sb.baseHome,
        targetScript: clone.script,
        repoint: false,
        platform: "win32",
      }),
    );

    assert.equal(res.skipped?.length, 1);
    assert.equal(readFileSync(cmdPath, "utf8"), origCmd);
    assert.equal(readFileSync(ps1Path, "utf8"), origPs1);
  });

  it("Windows chained 'if exist node.exe if exist cli/vs.mjs' is broken when node.exe is gone and no fallback exists", () => {
    const sb = makeSandbox();
    const nsis = makeFakeCheckout(sb.root, "nsis-runtime");
    const missingNode = join(nsis.dir, "node.exe");
    const clone = makeFakeCheckout(sb.root, "other-clone");
    const cmdPath = join(sb.binDir, "vs.cmd");
    writeFileSync(
      cmdPath,
      [
        "@echo off",
        `if exist "${missingNode}" if exist "${nsis.script}" (`,
        `  "${missingNode}" "${nsis.script}" %*`,
        "  exit /b %ERRORLEVEL%",
        ")",
        "",
      ].join("\r\n"),
      "utf8",
    );

    const res = withEnv({ HOME: sb.home, USERPROFILE: sb.home, VIBESQUAD_HOME: sb.baseHome }, () =>
      installVsShim({
        binDirs: [sb.binDir],
        baseHome: sb.baseHome,
        targetScript: clone.script,
        repoint: false,
        platform: "win32",
      }),
    );

    assert.deepEqual(res.skipped ?? [], []);
    assert.ok(readFileSync(cmdPath, "utf8").includes(clone.script));
  });

  it("live runtime (ownRoot == mainRoot == runtimeDir) refreshes default ~/.local/bin/vs and writes runtime path once", () => {
    const sb = makeSandbox();
    const fakeTmp = join(sb.root, "os-tmp");
    const rt = join(sb.baseHome, "runtime");
    mkdirSync(fakeTmp, { recursive: true });
    mkdirSync(rt, { recursive: true });
    for (const d of ["cli", "server", "runner", "docs/profiles"]) {
      cpSync(join(REPO_ROOT, d), join(rt, d), { recursive: true });
    }
    cpSync(join(REPO_ROOT, "package.json"), join(rt, "package.json"));
    const nm = [join(REPO_ROOT, "node_modules"), join(resolveMainCheckout(REPO_ROOT), "node_modules")].find((d) => existsSync(d));
    if (nm) symlinkSync(nm, join(rt, "node_modules"), "junction");

    const rtScript = join(rt, "cli", "vs.mjs");
    const shPath = join(sb.binDir, "vs");
    writeFileSync(
      shPath,
      [
        "#!/bin/sh",
        `if [ -f "${rtScript}" ]; then`,
        `  exec node "${rtScript}" "$@"`,
        `elif [ -f "${rtScript}" ]; then`,
        `  exec node "${rtScript}" "$@"`,
        `elif [ -f "${rtScript}" ]; then`,
        `  exec node "${rtScript}" "$@"`,
        "else",
        '  exec node "$HOME/.vibesquad/runtime/cli/vs.mjs" "$@"',
        "fi",
        "",
      ].join("\n"),
      { encoding: "utf8", mode: 0o755 },
    );

    const env = {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(PASEO_(AGENT_|CLI)|VS_)/.test(k))),
      HOME: sb.home,
      USERPROFILE: sb.home,
      VIBESQUAD_HOME: sb.baseHome,
      PATH: `${sb.binDir}:${process.env.PATH || ""}`,
      TMPDIR: fakeTmp,
      TEMP: fakeTmp,
      TMP: fakeTmp,
    };
    const rtUrl = `file://${realpathSync(rtScript)}`;
    const r = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `import { installVsShim } from ${JSON.stringify(rtUrl)}; console.log(JSON.stringify(installVsShim({ repoint: false, platform: "linux" })));`],
      { cwd: rt, env, encoding: "utf8" },
    );
    assert.equal(r.status, 0, r.stderr);
    const out = JSON.parse(r.stdout.trim());
    assert.deepEqual(out.skipped, []);
    assert.deepEqual(out.files, [shPath]);
    const content = readFileSync(shPath, "utf8");
    const branches = content.match(/(?:^|\n)(?:if|elif) \[ -f /g) ?? [];
    assert.equal(branches.length, 1, `expected runtime path written once, got:\n${content}`);
    assert.ok(content.includes(`"${rtScript}"`), content);

    // Also verify a separate non-worktree clone leaves that working runtime shim untouched and does NOT overwrite runtime/cli/vs.mjs.
    const clone = join(sb.root, "separate-clone");
    mkdirSync(clone, { recursive: true });
    for (const d of ["cli", "server", "runner", "docs/profiles"]) {
      cpSync(join(REPO_ROOT, d), join(clone, d), { recursive: true });
    }
    cpSync(join(REPO_ROOT, "package.json"), join(clone, "package.json"));
    if (nm) symlinkSync(nm, join(clone, "node_modules"), "junction");
    const sentinel = "\n// LIVE_RUNTIME_SENTINEL\n";
    writeFileSync(rtScript, readFileSync(rtScript, "utf8") + sentinel, "utf8");

    const cloneUrl = `file://${realpathSync(join(clone, "cli", "vs.mjs"))}`;
    const r2 = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `import { installVsShim } from ${JSON.stringify(cloneUrl)}; console.log(JSON.stringify(installVsShim({ repoint: false, platform: "linux" })));`],
      { cwd: clone, env, encoding: "utf8" },
    );
    assert.equal(r2.status, 0, r2.stderr);
    const out2 = JSON.parse(r2.stdout.trim());
    assert.deepEqual(out2.files, []);
    assert.equal(out2.skipped.length, 1);
    assert.match(out2.skipped[0].reason, /leaving existing vs command/i);
    assert.equal(readFileSync(shPath, "utf8"), content, "live shim must stay byte-for-byte unchanged");
    assert.ok(readFileSync(rtScript, "utf8").endsWith(sentinel), "live runtime cli/vs.mjs must not be overwritten by clone");
  });

  it("server/serve.mjs calls installVsShim with repoint: false and logs skipped entries", () => {
    const serveSrc = readFileSync(join(REPO_ROOT, "server", "serve.mjs"), "utf8");
    assert.match(serveSrc, /installVsShim\(\{\s*repoint:\s*false\s*\}\)/);
    assert.match(serveSrc, /skipped/);
  });
});
