import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { Worker } from "node:worker_threads";
import { ensureMainNodeModules, installedLockMatches } from "../server/deps-sync.mjs";

const read = (path) => readFileSync(path, "utf8");
function put(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof data === "string" ? data : JSON.stringify(data));
}

function fixture() {
  const base = mkdtempSync(join(tmpdir(), "deps-"));
  const repoRoot = join(base, "repo");
  const dir = join(repoRoot, "node_modules");
  const sourceDir = join(base, "source");
  const lockDir = join(base, "cache");
  const stamp = join(dir, ".vs-lock-sha256");
  const packages = {
    "": { version: "2" }, "node_modules/foo": { version: "2" }, "node_modules/@scope/pkg": { version: "1" },
    "node_modules/@scope/server": { link: true, resolved: "server" }, server: { version: "1" },
  };
  const text = JSON.stringify({ lockfileVersion: 3, packages }) + "\n";
  put(join(sourceDir, "package-lock.json"), text);
  put(join(sourceDir, "package.json"), { version: "2" });
  put(join(sourceDir, "server/package.json"), packages.server);
  put(join(repoRoot, "server/package.json"), packages.server);
  put(join(dir, "@scope/sibling/sentinel"), "live");
  function install(stage) {
    assert.equal(read(join(stage, "package-lock.json")), text);
    assert.equal(read(join(stage, "package.json")), '{"version":"2"}');
    assert.equal(read(join(stage, "server/package.json")), '{"version":"1"}');
    const modules = join(stage, "node_modules");
    put(join(modules, ".package-lock.json"), text);
    put(join(modules, "foo/package.json"), packages["node_modules/foo"]);
    put(join(modules, "foo/bin.js"), "new");
    put(join(modules, "@scope/pkg/package.json"), packages["node_modules/@scope/pkg"]);
    symlinkSync(join(stage, "server"), join(modules, "@scope/server"), "junction");
    if (process.platform === "win32") put(join(modules, ".bin/foo"), "new");
    else {
      mkdirSync(join(modules, ".bin"));
      symlinkSync("../foo/bin.js", join(modules, ".bin/foo"));
    }
  }
  return { repoRoot, sourceDir, dir, lockDir, stamp, text, install };
}

test("stages exact commit manifests, preserves checkout and siblings, then takes the stamp fast path", () => {
  const f = fixture();
  const { repoRoot, dir, text, stamp } = f;
  const git = (...args) => execFileSync("git", ["-C", repoRoot, ...args], { encoding: "utf8" }).trim();
  git("init", "-q");
  put(join(repoRoot, ".gitignore"), "node_modules/\n");
  const commit = () => {
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "fixture");
    return git("rev-parse", "HEAD");
  };
  for (const path of ["package.json", "package-lock.json"]) put(join(repoRoot, path), read(join(f.sourceDir, path)));
  const target = commit();
  for (const path of ["package.json", "package-lock.json", "server/package.json"]) put(join(repoRoot, path), "{}");
  commit();
  let calls = 0;
  const options = { repoRoot, commit: target, lockDir: f.lockDir, install(stage) { calls++; f.install(stage); } };
  assert.equal(ensureMainNodeModules(options).status, "synced");
  assert.equal(read(join(dir, ".bin/foo")), "new");
  assert.equal(read(join(dir, "@scope/pkg/package.json")), '{"version":"1"}');
  assert.equal(realpathSync(join(dir, "@scope/server")), realpathSync(join(repoRoot, "server")));
  assert.equal(read(join(dir, "@scope/sibling/sentinel")), "live");
  assert.equal(read(stamp), createHash("sha256").update(text).digest("hex"));
  assert.equal(ensureMainNodeModules(options).status, "up-to-date");
  assert.equal(calls, 1);
  assert.equal(git("status", "--porcelain"), "");
  for (const path of ["package.json", "package-lock.json", "server/package.json"]) assert.equal(read(join(repoRoot, path)), "{}");
  assert.deepEqual(readdirSync(f.lockDir), []);
});

test("no lockfile skips install", () => {
  const f = fixture();
  assert.deepEqual(ensureMainNodeModules({ ...f, sourceDir: f.repoRoot, install: assert.fail }), { status: "no-lockfile" });
});

test("adopts an unstamped install only when versions and directories match", () => {
  const f = fixture();
  put(join(f.dir, ".package-lock.json"), f.text);
  const matches = () => installedLockMatches({ repoRoot: f.repoRoot, lockfileText: f.text });
  assert.equal(matches(), false);
  mkdirSync(join(f.dir, "foo"));
  mkdirSync(join(f.dir, "@scope/pkg"));
  assert.equal(matches(), true);
  assert.equal(ensureMainNodeModules({ ...f, install: assert.fail }).status, "up-to-date");
  assert.ok(existsSync(f.stamp));
});

test("failed install leaves shared files intact and releases the lock and stage", () => {
  const f = fixture();
  assert.throws(() => ensureMainNodeModules({ ...f, install() { throw new Error("offline"); } }), /offline/);
  assert.equal(read(join(f.dir, "@scope/sibling/sentinel")), "live");
  assert.deepEqual(readdirSync(f.dir), ["@scope"]);
  assert.deepEqual(readdirSync(f.lockDir), []);
});

test("replaces changed versions in place and preserves identical package directories", () => {
  const f = fixture();
  put(join(f.dir, "foo/package.json"), { version: "1" });
  put(join(f.dir, "@scope/pkg/package.json"), { version: "1" });
  put(join(f.dir, "@scope/pkg/live"), "yes");
  put(join(f.dir, ".bin/other"), "keep");
  put(join(f.dir, ".vs-old-crash/live"), "stale");
  const inode = statSync(f.dir).ino;
  ensureMainNodeModules(f);
  assert.equal(statSync(f.dir).ino, inode);
  assert.equal(read(join(f.dir, "foo/package.json")), '{"version":"2"}');
  assert.equal(read(join(f.dir, "@scope/pkg/live")), "yes");
  assert.equal(read(join(f.dir, ".bin/other")), "keep");
  assert.ok(!readdirSync(f.dir).some((name) => /^\.vs-(new|old)-/.test(name)));
});

test("a blocked scope merge warns and never leaves a usable stamp", () => {
  const f = fixture();
  put(f.stamp, "previous");
  put(join(f.dir, ".bin"), "blocked");
  const warnings = [];
  assert.throws(() => ensureMainNodeModules({ ...f, logger: (line) => warnings.push(line) }), /EEXIST|ENOTDIR|EPERM/);
  assert.equal(warnings.length, 1);
  assert.equal(existsSync(f.stamp), false);
  assert.equal(installedLockMatches({ repoRoot: f.repoRoot, lockfileText: f.text }), false);
});

test("EPERM publishing a replacement restores the previous package, warns, and retries cleanly", (t) => {
  const f = fixture();
  const foo = join(f.dir, "foo");
  put(join(foo, "package.json"), { version: "1" });
  const warnings = [];
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, "renameSync", (from, to) => {
    if (from.startsWith(join(f.dir, ".vs-new-")) && to === foo) {
      assert.equal(existsSync(foo), false);
      throw Object.assign(new Error("EPERM sharing violation"), { code: "EPERM" });
    }
    return rename(from, to);
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => ensureMainNodeModules({ ...f, logger: (msg) => warnings.push(msg) }), { code: "EPERM" });
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.match(warnings[0], /sharing violation/);
  assert.equal(read(join(foo, "package.json")), '{"version":"1"}');
  assert.equal(existsSync(f.stamp), false);
  assert.equal(ensureMainNodeModules(f).status, "synced");
  assert.equal(read(join(foo, "package.json")), '{"version":"2"}');
  assert.ok(existsSync(f.stamp));
});

test("workspace manifest paths cannot escape staging", () => {
  const f = fixture();
  put(join(f.sourceDir, "package-lock.json"), { packages: { "node_modules/link": { link: true, resolved: "../outside" } } });
  assert.throws(() => ensureMainNodeModules({ ...f, install: assert.fail }), /Invalid dependency path/);
  assert.deepEqual(readdirSync(f.lockDir), []);
  assert.equal(existsSync(f.stamp), false);
});

test("two concurrent callers serialize and install once without replacing the shared root", async () => {
  const { dir, repoRoot, sourceDir, lockDir } = fixture();
  const text = JSON.stringify({ packages: { "node_modules/foo": { version: "1" } } });
  put(join(sourceDir, "package-lock.json"), text);
  const inode = statSync(dir).ino;
  const barrier = new SharedArrayBuffer(8);
  const url = new URL("../server/deps-sync.mjs", import.meta.url).href;
  const run = () => new Promise((done, reject) => {
    const worker = new Worker(`
      const { workerData: data } = require("node:worker_threads");
      const { join } = require("node:path");
      const { mkdirSync, writeFileSync } = require("node:fs");
      const counter = new Int32Array(data.barrier);
      import(data.url).then(({ ensureMainNodeModules }) => {
        if (Atomics.add(counter, 0, 1) === 0) Atomics.wait(counter, 0, 1, 5000);
        else Atomics.notify(counter, 0);
        ensureMainNodeModules({ ...data, install(stage) {
          Atomics.add(counter, 1, 1);
          const dir = join(stage, "node_modules");
          mkdirSync(join(dir, "foo"), { recursive: true });
          writeFileSync(join(dir, "foo/package.json"), JSON.stringify({ version: "1" }));
          writeFileSync(join(dir, ".package-lock.json"), data.text);
        }});
      });
    `, { eval: true, workerData: { repoRoot, sourceDir, lockDir, barrier, url, text } });
    worker.on("error", reject);
    worker.on("exit", (code) => code ? reject(new Error("worker exit " + code)) : done());
  });
  await Promise.all([run(), run()]);
  assert.equal(new Int32Array(barrier)[1], 1);
  assert.equal(statSync(dir).ino, inode);
});
