import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { appendPathEntry, detachUpdaterKeyPassword, updaterKeyChildEnvs, withoutUpdaterKeyPassword } from "../server/secrets.mjs";
import { displayBuildPath } from "../server/build-desktop.mjs";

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
      assert.doesNotMatch(line, /\$\{(srcCa|destCa|signingKeyPath|srcInstaller|destInstaller|nsisDir|rootDir|certsDir|runtimeDir|distDesktopDir)\}/, `raw path logged: ${line.trim()}`);
    }
    assert.match(src, /displayBuildPath\(srcCa\)/);
    assert.match(src, /displayBuildPath\(destCa\)/);
    assert.match(src, /displayBuildPath\(signingKeyPath\)/);
    assert.match(src, /displayBuildPath\(srcInstaller\)/);
    assert.match(src, /displayBuildPath\(destInstaller\)/);
  });
});
