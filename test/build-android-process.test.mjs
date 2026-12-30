import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { buildAndroidApk, redactBuildOutput } from "../server/build-android.mjs";
import { hostPathPrefixes } from "../server/rust-path-remap.mjs";

const script = new URL("../server/build-android.mjs", import.meta.url);

function runHarness(source) {
  return spawnSync(process.execPath, ["--input-type=module", "-e",
    `import { runRedactedCommand } from ${JSON.stringify(script.href)};\n${source}`,
  ], { encoding: "utf8", timeout: 10000 });
}

test("build streams directly from npm and forwards spawn options to it", { skip: process.platform === "win32" }, async (t) => {
  const rootDir = mkdtempSync(join(tmpdir(), "android-process-"));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  writeFileSync(join(rootDir, "npm"), `#!/bin/sh\nprintf '%s %s\\n' "$PPID" "$BUILD_MARKER" >&3\nprintf '%s\\n' "$HOME/private" >&2\nexit 17\n`, { mode: 0o755 });
  const marker = join(rootDir, "marker");
  const markerFd = openSync(marker, "w");
  let output = "";
  try {
    const result = buildAndroidApk({
      rootDir,
      env: { ...process.env, PATH: `${rootDir}${delimiter}${process.env.PATH}`, BUILD_MARKER: "direct" },
      spawnOpts: { stdio: ["ignore", "pipe", "pipe", markerFd] },
      stderrWrite: (chunk) => { output += chunk; },
    });
    assert.ok(result instanceof Promise);
    await assert.rejects(result, { status: 17 });
  } finally {
    closeSync(markerFd);
  }
  assert.equal(readFileSync(marker, "utf8"), `${process.pid} direct\n`);
  assert.equal(output, "/home/private\n");
});

test("Android build has no redaction re-exec bridge or replay files", () => {
  assert.doesNotMatch(readFileSync(script, "utf8"), /--__vs-redact-exec|stream\.jsonl|runRedactedCommandSync/);
});

test("CLI redacts a host path in a caught error printed to stderr", () => {
  const result = spawnSync(process.execPath, [fileURLToPath(script), "--target", join(homedir(), "private")], { encoding: "utf8" });
  assert.ifError(result.error);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--target must be .*\(got \/home[\\/]private\)/);
  assert.ok(!result.stderr.includes(homedir()));
});

test("an output writer crash rejects with a redacted stack", () => {
  const result = runHarness(`
    try {
      await runRedactedCommand(process.execPath, ["-e", "console.log('ready')"], {
        redactPrefixes: [{ from: "/home/SyntheticOwner", to: "/home" }],
        stdoutWrite() { throw new Error("writer failed in /home/SyntheticOwner/log"); },
      });
    } catch (err) {
      console.error(err.stack);
    }
  `);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /writer failed in \/home\/log/);
  assert.doesNotMatch(result.stderr, /SyntheticOwner/);
});

test("SIGTERM stops the build command and its grandchild", { skip: process.platform === "win32" }, () => {
  const grandchild = "console.log('ready'); setTimeout(() => console.log('grandchild survived'), 2000);";
  const child = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'inherit' });`;
  const result = runHarness(`
    try {
      await runRedactedCommand(process.execPath, ['-e', ${JSON.stringify(child)}], {
        stdoutWrite(chunk) {
          process.stdout.write(chunk);
          if (chunk.includes('ready')) process.kill(process.pid, 'SIGTERM');
        },
      });
    } catch (err) {
      console.log(err.signal);
    }
  `);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "ready\nSIGTERM\n");
});

test("redacts Windows short home names in raw, escaped, slash and verbatim paths", () => {
  const prefixes = hostPathPrefixes({ home: "C:\\Users\\Synthetic Builder", platform: "win32" });
  for (const path of [String.raw`C:\Users\SYNTHE~1\log`, String.raw`C:\\Users\\SY1234~2\\log`, "c:/users/synthe~12/log", String.raw`\\?\C:\Users\SYNTHE~1\log`]) {
    assert.match(redactBuildOutput(path, prefixes), /^\/home[\\/]+log$/);
  }
  assert.equal(redactBuildOutput("C:/other/SYNTHE~1/log", prefixes), "C:/other/SYNTHE~1/log");
});
