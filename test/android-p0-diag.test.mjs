// unit-and-p0-white: blank white screen after pairing (BUG_INVENTORY theme 6). Diagnostics + the enter hop page.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { handleEnter } from "../server/auth.mjs";
import { buildAndroidApk, ensureAndroidBuildTaskCli, ensureAndroidTrustKotlin } from "../server/build-android.mjs";
import { diagError, diagLines, installDiagOverlay } from "../src/diagOverlay.ts";
import { isAndroidApkPath } from "../server/vibesquad-api.mjs";

const tmpDirs = [];
after(() => { for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); } catch {} } });

function enter(url, method = "GET") {
  const out = { headers: {}, body: "" };
  const res = {
    statusCode: 0,
    setHeader: (k, v) => (out.headers[k.toLowerCase()] = v),
    getHeader: (k) => out.headers[k.toLowerCase()],
    end: (b) => (out.body = b ?? ""),
  };
  handleEnter({ method, url, headers: {} }, res);
  return { ...out, status: res.statusCode };
}

describe("enter hop page", () => {
  test("is styled (never a bare white page) and still has the Continue link, meta refresh and script hop to /", () => {
    const r = enter("/__vibesquad/enter?vs_app=http%3A%2F%2Ftauri.localhost");
    assert.equal(r.status, 200);
    assert.match(r.body, /background:#070710/);
    assert.match(r.body, /<a id="go" href="\/\?vs_app=http%3A%2F%2Ftauri\.localhost">Continue<\/a>/);
    assert.match(r.body, /http-equiv="refresh"/);
    assert.doesNotMatch(r.body, /tauri\.localhost\/(?!")/);
  });

  test("its script parses, hops to the fixed target and prints a trace if it is still showing", () => {
    const r = enter("/__vibesquad/enter?vs_app=http%3A%2F%2Ftauri.localhost");
    const script = r.body.match(/<script>([\s\S]*)<\/script>/)[1];
    const calls = [];
    let timer;
    const el = { textContent: "" };
    new Function("location", "document", "navigator", "setTimeout", script)(
      { replace: (u) => calls.push(u) },
      { getElementById: () => el, referrer: "ref" },
      { cookieEnabled: true, userAgent: "UA-x" },
      (fn) => (timer = fn),
    );
    assert.deepEqual(calls, ["/?vs_app=http%3A%2F%2Ftauri.localhost"]);
    timer();
    assert.match(el.textContent, /did not leave this page/);
    assert.match(el.textContent, /UA-x/);
  });

  test("HEAD has no body", () => assert.equal(enter("/__vibesquad/enter", "HEAD").body, ""));
});

describe("diagnostics overlay", () => {
  const win = (ua) => {
    const handlers = {};
    return {
      handlers,
      navigator: { userAgent: ua },
      location: { href: "https://pc:4180/?vs_app=x&code=123456" },
      addEventListener: (t, f) => (handlers[t] = f),
      document: { body: null },
    };
  };

  test("diagError mounts no box before an Android install (desktop render errors)", () => {
    let created = 0;
    diagError("render", "x", { body: {}, createElement: () => (created++, {}) });
    assert.equal(created, 0);
  });

  test("installs only on Android and redacts pairing codes from the boot breadcrumb", () => {
    assert.equal(installDiagOverlay(win("Mozilla Windows")), false);
    const w = win("Mozilla Linux; Android 14");
    assert.equal(installDiagOverlay(w), true);
    assert.ok(w.handlers.error && w.handlers.unhandledrejection);
    assert.ok(diagLines().some((l) => /boot https:\/\/pc:4180\/\?vs_app=x&code=…/.test(l)));
  });

  test("records errors and rejections", () => {
    const w = win("Android");
    installDiagOverlay(w);
    w.handlers.error({ message: "boom", filename: "a.js", lineno: 3, colno: 4 });
    w.handlers.unhandledrejection({ reason: new Error("nope") });
    const all = diagLines().join("\n");
    assert.match(all, /error: boom @ a\.js:3:4/);
    assert.match(all, /unhandledrejection: Error: nope/);
  });
});

describe("WebView remote debugging", () => {
  const src = readFileSync(new URL("../src-tauri/android/VsTrust.kt", import.meta.url), "utf8");

  test("source keeps it off and gates the call on the flag", () => {
    assert.match(src, /private const val WEB_DEBUG = false/);
    assert.match(src, /if \(WEB_DEBUG\) WebView\.setWebContentsDebuggingEnabled\(true\)/);
  });

  test("only a sideload/debug build flips the flag in the generated copy", () => {
    const dir = mkdtempSync(join(tmpdir(), "vs-webdebug-")); tmpDirs.push(dir);
    const from = join(dir, "VsTrust.kt");
    writeFileSync(from, src);
    const plain = mkdtempSync(join(tmpdir(), "vs-webdebug-a-")); tmpDirs.push(plain);
    const dbg = mkdtempSync(join(tmpdir(), "vs-webdebug-b-")); tmpDirs.push(dbg);
    ensureAndroidTrustKotlin(plain, from);
    ensureAndroidTrustKotlin(dbg, from, { webDebug: true });
    assert.match(readFileSync(join(plain, "VsTrust.kt"), "utf8"), /WEB_DEBUG = false/);
    assert.match(readFileSync(join(dbg, "VsTrust.kt"), "utf8"), /WEB_DEBUG = true/);
  });
});

describe("idea-82 /vibesquad.apk", () => {
  test("route matcher is case-insensitive (query string is stripped by the callers)", () => {
    for (const p of ["/vibesquad.apk", "/VibeSquad.apk", "/VIBESQUAD.APK"]) assert.ok(isAndroidApkPath(p), p);
  });
});

function makeTestApk(entryName, payload) {
  const name = Buffer.from(entryName, "utf8");
  const raw = Buffer.from(payload);
  const comp = deflateRawSync(raw);
  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(8, 8);
  lfh.writeUInt32LE(comp.length, 18);
  lfh.writeUInt32LE(raw.length, 22);
  lfh.writeUInt16LE(name.length, 26);
  const cdh = Buffer.alloc(46);
  cdh.writeUInt32LE(0x02014b50, 0);
  cdh.writeUInt16LE(20, 4);
  cdh.writeUInt16LE(20, 6);
  cdh.writeUInt16LE(8, 10);
  cdh.writeUInt32LE(comp.length, 20);
  cdh.writeUInt32LE(raw.length, 24);
  cdh.writeUInt16LE(name.length, 28);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdh.length + name.length, 12);
  eocd.writeUInt32LE(lfh.length + name.length + comp.length, 16);
  return Buffer.concat([lfh, name, comp, cdh, name, eocd]);
}

describe("idea-3769 BuildTask.kt patch on win32", () => {
  const sampleWin = (exe) => [
    `        val executable = """${exe}""";`,
    `        val args = listOf("tauri", "android", "android-studio-script");`,
  ].join("\r\n");

  test("patches win32 node.exe, node.cmd, and node.bat shims with escaped backslashes and '$', preserving CRLF and idempotency", () => {
    const cliPath = "C:\\Program Files\\$VS\\node_modules\\@tauri-apps\\cli\\tauri.js";
    for (const exe of [
      "C:\\Program Files\\nodejs\\node.exe",
      "C:\\Users\\faketestuser\\AppData\\Roaming\\nvm\\node.cmd",
      "C:\\Users\\faketestuser\\scoop\\shims\\node.bat",
      "C:/Program Files/nodejs/NODE.EXE",
    ]) {
      const dir = mkdtempSync(join(tmpdir(), "vs-bt-win-"));
      tmpDirs.push(dir);
      const p = join(dir, "BuildTask.kt");
      writeFileSync(p, sampleWin(exe), "utf8");
      assert.equal(ensureAndroidBuildTaskCli(p, cliPath), true, exe);
      const patched = readFileSync(p, "utf8");
      assert.ok(patched.includes('val args = listOf("C:\\\\Program Files\\\\\\$VS\\\\node_modules\\\\@tauri-apps\\\\cli\\\\tauri.js", "android", "android-studio-script");'), exe);
      assert.ok(patched.includes("\r\n"), exe);
      assert.equal(ensureAndroidBuildTaskCli(p, cliPath), false, exe);
    }
  });

  test("leaves non-node Windows shims (tauri.cmd, npx.cmd) untouched", () => {
    for (const exe of ["C:\\Users\\faketestuser\\AppData\\Roaming\\npm\\tauri.cmd", "npx.cmd", "npm.bat"]) {
      const dir = mkdtempSync(join(tmpdir(), "vs-bt-skip-"));
      tmpDirs.push(dir);
      const p = join(dir, "BuildTask.kt");
      const src = sampleWin(exe);
      writeFileSync(p, src, "utf8");
      assert.equal(ensureAndroidBuildTaskCli(p, "C:\\repo\\node_modules\\@tauri-apps\\cli\\tauri.js"), false, exe);
      assert.equal(readFileSync(p, "utf8"), src, exe);
    }
  });

  test("buildAndroidApk patches BuildTask.kt even when platform is win32", () => {
    const root = mkdtempSync(join(tmpdir(), "vs-bt-e2e-"));
    tmpDirs.push(root);
    const sdk = join(root, "sdk");
    mkdirSync(join(sdk, "build-tools", "1.0.0"), { recursive: true });
    const buildTask = join(root, "src-tauri", "gen", "android", "buildSrc", "src", "main", "java", "com", "vibesquad", "desktop", "kotlin", "BuildTask.kt");
    mkdirSync(dirname(buildTask), { recursive: true });
    writeFileSync(buildTask, sampleWin("C:\\Program Files\\nodejs\\node.exe"), "utf8");
    const apkPath = join(root, "src-tauri", "gen", "android", "app", "build", "outputs", "apk", "universal", "release", "app-universal-release-unsigned.apk");
    mkdirSync(dirname(apkPath), { recursive: true });
    writeFileSync(apkPath, makeTestApk("lib/arm64-v8a/libvibesquad_desktop_lib.so", "/cargo/clean.rs"));
    const origLog = console.log;
    console.log = () => {};
    try {
      buildAndroidApk({
        rootDir: root,
        platform: "win32",
        home: "C:\\Users\\faketestuser",
        env: { PATH: "p", ANDROID_HOME: sdk },
        unsigned: true,
        exec: () => {},
      });
    } finally {
      console.log = origLog;
    }
    const out = readFileSync(buildTask, "utf8");
    assert.ok(!out.includes('listOf("tauri", "android"'));
    assert.ok(out.includes("tauri.js"));
  });
});
